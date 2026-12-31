import { prepareBotBrowserDirectory } from "./browser-profile-directory"
import { app, ipcMain, session, webContents, type WebContents } from "electron"
import type { Browser, Page } from "playwright"
import { isAppQuitting } from "../app-tray"
import { documentRevision } from "../browser/core/document-revision"
import { browserResources } from "../browser/core/browser-resources"
import { ElectronPageScope } from "../browser/cdp/electron-page-scope"
import { captureFullPagePng, captureWebPage } from "../browser/core/capture-web-page"
import { readWpsDocumentText } from "../browser/core/wps-document"
import { AsyncKeyedLock } from "../ipc/async-keyed-lock"
import { waitForAbort } from "../utils/wait-for-abort"
import { BOT_PAGE_CREATION_TIMEOUT_MS, BOT_SCREENSHOT_TIMEOUT_MS, type BotBrowserEngine, type BotBrowserToolbarAction } from "./browser-engine"
import { BotBrowserWindow } from "./browser-host-window"
import { connectBotBrowserProfile } from "./browser-profile"
import { showBotBrowserWindow } from "./browser-window-focus"

const toolbarChannel = "bot-browser-toolbar-action"
let hosting = false

/** Bot views share the application browser process and retain a dedicated persistent session. */
export async function startElectronBotBrowser(profile: string): Promise<BotBrowserEngine> {
  if (hosting) throw new Error("Bot 浏览器启动失败：已有浏览器正在使用")
  hosting = true
  const windows = new Map<WebContents, { window: BotBrowserWindow; generation?: number }>()
  const nativePages = new WeakMap<Page, Promise<WebContents>>()
  const pages = new WeakMap<WebContents, Page>()
  const hidden = new Set<(page: Page, generation: number) => void>()
  let toolbar:
    | ((page: Page, generation: number, action: BotBrowserToolbarAction) => Promise<void>)
    | undefined
  let browser: Browser | undefined,
    disconnectProfile: (() => void) | undefined,
    listening = false
  let toolbarRequests = 0
  let shutdown: Promise<void> | undefined
  const close = () =>
    (shutdown ??= Promise.resolve().then(async () => {
      try {
        disconnectProfile?.()
        if (listening) ipcMain.removeHandler(toolbarChannel)
        hidden.clear()
        toolbar = undefined
        for (const { window } of windows.values()) if (!window.isDestroyed()) window.destroy()
        windows.clear()
        await browser?.close().catch(() => {})
        profileSession?.flushStorageData()
        await profileSession?.cookies.flushStore().catch(() => {})
      } finally {
        hosting = false
      }
    }))
  let profileSession: Electron.Session | undefined

  // A detached service waiter alone cannot release the native singleton.
  // Dispose late CDP connections/subscriptions without touching a newer host.
  const startup = new AbortController()
  const timeout = setTimeout(() => startup.abort(new Error("Bot 浏览器启动超时")), BOT_PAGE_CREATION_TIMEOUT_MS)
  const starting = async <T>(work: Promise<T>, dispose?: (result: T) => void | Promise<void>): Promise<T> => {
    try {
      return await waitForAbort(work, startup.signal)
    } catch (error) {
      if (startup.signal.aborted && dispose) void work.then(dispose).catch(() => {})
      throw error
    }
  }
  try {
    const directory = await starting(prepareBotBrowserDirectory(profile, app.getPath("sessionData")))
    const storage = session.fromPath(directory)
    profileSession = storage
    storage.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    storage.setPermissionCheckHandler(() => false)
    storage.webRequest.onBeforeRequest({ urls: ["file://*/*"] }, (_details, callback) =>
      callback({ cancel: true })
    )
    const allowed = (url: string) => url === "about:blank" || /^https?:\/\//i.test(url)
    const create = (
      options: Electron.WebContentsViewConstructorOptions = {},
      opener?: WebContents
    ) => {
      // The synchronous popup handler below has already checked its own admission.
      if (!opener) browserResources.checkCapacity()
      const window = new BotBrowserWindow({
        ...options,
        webPreferences: { ...options.webPreferences, session: storage }
      })
      const contents = window.webContents
      contents.once("destroyed", browserResources.trackPage())
      const owned: { window: BotBrowserWindow; generation?: number } = { window }
      windows.set(contents, owned)
      scope.add(contents, opener)
      window.on("close", (event) => {
        if (isAppQuitting()) return
        event.preventDefault()
        window.hide()
        const page = pages.get(contents)
        if (page && owned.generation !== undefined)
          for (const listener of hidden) listener(page, owned.generation)
      })
      window.once("closed", () => windows.delete(contents))
      contents.on("render-process-gone", () => {
        if (!window.isDestroyed()) window.destroy()
      })
      contents.on("will-navigate", (event, url) => {
        if (!allowed(url)) event.preventDefault()
      })
      contents.setWindowOpenHandler(({ url }) =>
        allowed(url) && browserResources.canAllocate()
          ? {
              action: "allow",
              createWindow: (options) => create(options, contents).webContents
            }
          : { action: "deny" }
      )
      return window
    }
    const scope: ElectronPageScope = new ElectronPageScope(
      () => storage,
      async (url) => {
        if (!allowed(url)) throw new Error("Bot 浏览器仅支持网页地址")
        const window = create()
        try {
          await window.loadURL(url)
          return window.webContents
        } catch (error) {
          window.destroy()
          throw error
        }
      },
      true
    )
    const { chromium } = await starting(import("playwright"))
    browser = await starting(
      chromium.connectOverCDP(scope.connect(), { isLocal: true, timeout: 15_000 }),
      late => late.close()
    )
    const context = browser.contexts()[0]
    if (!context) throw new Error("Bot 浏览器上下文不可用")
    const native = (page: Page, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      let pending = nativePages.get(page)
      if (!pending) {
        pending = (async () => {
          const channel = await context.newCDPSession(page)
          try {
            signal?.throwIfAborted()
            const { targetInfo } = await waitForAbort(channel.send("Target.getTargetInfo"), signal)
            const contents = webContents.fromDevToolsTargetId(targetInfo.targetId)
            if (!contents || !windows.has(contents) || nativePages.get(page) !== pending)
              throw new Error("Bot 浏览器页面已关闭")
            pages.set(contents, page)
            return contents
          } finally {
            await channel.detach().catch(() => {})
          }
        })()
        nativePages.set(page, pending)
        void pending.catch(() => {
          if (nativePages.get(page) === pending) nativePages.delete(page)
        })
      }
      if (!signal) return pending
      // A stale lookup (including a hung detach) must not pin a retry or evict its result.
      return waitForAbort(pending, signal).catch(error => {
        if (signal.aborted && nativePages.get(page) === pending) nativePages.delete(page)
        throw error
      })
    }
    const owner = async (page: Page) => {
      const target = windows.get(await native(page))
      if (!target || target.window.isDestroyed()) throw new Error("Bot 浏览器页面已关闭")
      return target
    }
    ipcMain.handle(
      toolbarChannel,
      async (event, input: Partial<BotBrowserToolbarAction> & { generation?: number }) => {
        const owned = [...windows.values()].find(
          (target) => target.window.toolbar?.webContents === event.sender
        )
        if (
          !owned ||
          event.senderFrame !== event.sender.mainFrame ||
          !owned.window.isVisible() ||
          owned.generation === undefined ||
          owned.generation !== input?.generation
        )
          throw new Error("浏览器控制权已改变，请重新接管")
        if (
          !input.action ||
          !["back", "forward", "reload", "new", "close", "navigate", "return"].includes(
            input.action
          ) ||
          (input.action === "navigate" &&
            (typeof input.url !== "string" || input.url.length > 8192))
        )
          throw new Error("浏览器操作无效")
        const page = pages.get(owned.window.webContents)
        if (!page || !toolbar) throw new Error("浏览器暂时不可用")
        if (toolbarRequests >= 16) throw new Error("浏览器暂时不可用，请稍后重试")
        toolbarRequests++
        try {
          await toolbar(page, owned.generation, { action: input.action, url: input.url })
        } finally {
          toolbarRequests--
        }
      }
    )
    listening = true
    disconnectProfile = await starting(connectBotBrowserProfile(context).catch(() => undefined), dispose => dispose?.())
    const captures = new WeakMap<Page, {
      queue: AsyncKeyedLock
      last?: { format: string; promise: Promise<Buffer> }
    }>()
    return {
      context,
      close,
      managesNewTabs: true,
      createPage: () => context.newPage(),
      destroyRevokedPage(page) {
        // CDP may itself be stalled. Use the exact previously established
        // association, never a fresh lookup by URL, window order or title.
        for (const [contents, target] of windows) {
          if (pages.get(contents) !== page) continue
          const { window, generation } = target
          if (generation !== undefined || window.isDestroyed() || window.isVisible()) return false
          window.destroy()
          return window.isDestroyed()
        }
        return false
      },
      async isContentPage(page) {
        return (
          !page.isClosed() &&
          (await native(page).then(
            (contents) => windows.has(contents),
            () => false
          ))
        )
      },
      async readWpsDocument(page, options) {
        return readWpsDocumentText(await native(page), options)
      },
      async documentRevision(page) {
        return documentRevision(await native(page))
      },
      async getTitle(page) {
        return (await native(page)).getTitle()
      },
      async getPageState(page) {
        const contents = await native(page)
        return {
          title: contents.getTitle(),
          canGoBack: contents.navigationHistory.canGoBack(),
          canGoForward: contents.navigationHistory.canGoForward()
        }
      },
      capturePage(page, format = "preview", signal) {
        let state = captures.get(page)
        if (!state) {
          state = { queue: new AsyncKeyedLock() }
          captures.set(page, state)
        }
        const attachment = format === "png" || format === "fullPagePng"
        if (!attachment && state.last?.format === format) return waitForAbort(state.last.promise, signal)
        // The service owns one deadline across browser and file phases. A direct
        // PNG request also needs a deadline, independent of the preview timeout.
        const captureSignal = signal ?? (attachment ? AbortSignal.timeout(BOT_SCREENSHOT_TIMEOUT_MS) : undefined)
        const promise = state.queue.withKey("frame", async () => {
          const contents = await native(page, captureSignal ?? AbortSignal.timeout(4_000))
          captureSignal?.throwIfAborted()
          if (contents.isDestroyed()) throw new Error("Bot 浏览器页面已关闭")
          let buffer: Buffer
          if (format === "fullPagePng") {
            // CDP cannot cancel an in-flight capture or scroll restoration.
            // Retire only this hidden target before admitting the next operation.
            const retire = () => {
              const target = windows.get(contents)
              if (!target || target.generation !== undefined || target.window.isDestroyed() ||
                  target.window.isVisible()) return
              target.window.destroy()
            }
            captureSignal?.addEventListener("abort", retire, { once: true })
            try {
              buffer = await captureFullPagePng(contents, undefined, captureSignal)
            } finally {
              captureSignal?.removeEventListener("abort", retire)
            }
          } else {
            const image = format === "png"
              ? await captureWebPage(contents, captureSignal)
              : await captureWebPage(contents)
            if (image.isEmpty()) throw new Error("Bot 浏览器截图为空")
            const width = format === "thumbnail" ? 640 : 1280
            buffer = format === "png"
              ? image.toPNG()
              : (image.getSize().width > width ? image.resize({ width }) : image).toJPEG(60)
          }
          captureSignal?.throwIfAborted()
          if (!buffer.length || buffer.length > 18 * 1024 * 1024)
            throw new Error("Bot 浏览器截图大小无效")
          return buffer
        }, captureSignal)
        state.last = { format, promise }
        const clear = () => {
          if (state.last?.promise === promise) state.last = undefined
        }
        void promise.then(clear, clear)
        return promise
      },
      async show(page, generation, instruction) {
        if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 0))
          throw new Error("浏览器控制版本无效")
        const target = await owner(page)
        target.generation = generation
        target.window.setControl(generation, instruction)
        showBotBrowserWindow(target.window)
        target.window.presentPendingDialog()
      },
      async hide() {
        for (const target of windows.values()) {
          target.generation = undefined
          target.window.setControl(undefined)
          target.window.hide()
        }
      },
      onToolbarAction(listener) {
        toolbar = listener
        return () => {
          if (toolbar === listener) toolbar = undefined
        }
      },
      onWindowHidden(listener) {
        hidden.add(listener)
        return () => hidden.delete(listener)
      }
    }
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
