import { spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { app } from "electron"
import { connectBotBrowserProfile } from "./browser-profile"
import type { Browser, Page } from "playwright"
import type { WpsDocumentReadOptions, WpsDocumentText } from "../browser/core/wps-document"
import type { BotBrowserEngine, BotBrowserToolbarAction } from "./browser-engine"

/** Reuses this installation's Electron/Chromium. No browser download or application-wide CDP connection. */
export async function startElectronBotBrowser(profile: string): Promise<BotBrowserEngine> {
  await mkdir(profile, { recursive: true })
  const environment: NodeJS.ProcessEnv = { ...process.env, CMB_BOT_BROWSER_PROFILE: profile }
  delete environment.ELECTRON_RUN_AS_NODE
  delete environment.NODE_OPTIONS
  const child = spawn(
    process.execPath,
    [...(!app.isPackaged ? [join(__dirname, "index.js")] : []), "--cmb-bot-browser-host"],
    { env: environment, stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true }
  )
  let browser: Browser | undefined,
    sequence = 0,
    closed = false
  let disconnectProfile: (() => void) | undefined
  const pagesByTarget = new Map<string, Page>()
  let toolbarListener:
    | ((page: Page, generation: number, action: BotBrowserToolbarAction) => Promise<void>)
    | undefined
  const hiddenListeners = new Set<(page: Page, generation: number) => void>()
  const pending = new Map<
    number,
    {
      resolve(value: unknown): void
      reject(error: Error): void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const fail = (error: Error) => {
    closed = true
    disconnectProfile?.()
    disconnectProfile = undefined
    pagesByTarget.clear()
    hiddenListeners.clear()
    toolbarListener = undefined
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pending.clear()
  }
  child.on("exit", () => fail(new Error("Bot 浏览器已退出，请重新打开")))
  child.on("error", fail)
  child.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return
    const reply = message as {
      id?: number
      value?: unknown
      error?: string
      event?: unknown
      targetId?: unknown
      generation?: unknown
      requestId?: number
      action?: unknown
      url?: unknown
    }
    if (reply.event === "toolbar-action" && Number.isSafeInteger(reply.requestId)) {
      const dispatch = async () => {
        const page =
          typeof reply.targetId === "string" ? pagesByTarget.get(reply.targetId) : undefined
        if (
          !page ||
          page.isClosed() ||
          !toolbarListener ||
          typeof reply.generation !== "number" ||
          !Number.isSafeInteger(reply.generation)
        )
          throw new Error("浏览器控制权已改变，请重新接管")
        if (
          typeof reply.action !== "string" ||
          !["back", "forward", "reload", "new", "close", "navigate", "return"].includes(
            reply.action
          )
        )
          throw new Error("浏览器操作无效")
        await toolbarListener(page, reply.generation, {
          action: reply.action as BotBrowserToolbarAction["action"],
          url: typeof reply.url === "string" ? reply.url : undefined
        })
      }
      void dispatch().then(
        () => {
          if (child.connected)
            child.send({ action: "toolbar-result", requestId: reply.requestId }, () => {})
        },
        (error) => {
          if (child.connected)
            child.send(
              {
                action: "toolbar-result",
                requestId: reply.requestId,
                error: error instanceof Error ? error.message : "浏览器操作失败"
              },
              () => {}
            )
        }
      )
      return
    }
    if (reply.event === "window-hidden") {
      if (
        typeof reply.targetId === "string" &&
        typeof reply.generation === "number" &&
        Number.isSafeInteger(reply.generation) &&
        reply.generation >= 0
      ) {
        const page = pagesByTarget.get(reply.targetId)
        if (page && !page.isClosed())
          for (const listener of hiddenListeners) listener(page, reply.generation)
      }
      return
    }
    if (typeof reply.id !== "number") return
    const request = pending.get(reply.id)
    if (!request) return
    pending.delete(reply.id)
    clearTimeout(request.timer)
    if (reply.error) request.reject(new Error(reply.error))
    else request.resolve(reply.value)
  })
  const call = (
    action:
      | "read-wps-document"
      | "create"
      | "show"
      | "hide"
      | "get-title"
      | "get-state"
      | "capture-full-page-png"
      | "capture-png"
      | "capture"
      | "is-content",
    targetId?: string,
    generation?: number,
    timeoutMs = 15_000,
    instruction?: string,
    readOptions?: WpsDocumentReadOptions
  ): Promise<unknown> => {
    if (closed || !child.connected) return Promise.reject(new Error("Bot 浏览器未连接"))
    if (pending.size >= 16) return Promise.reject(new Error("浏览器请求过多，请稍候"))
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error("Bot 浏览器响应超时"))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.send({ id, action, targetId, generation, instruction, readOptions }, (error) => {
        if (error) {
          clearTimeout(timer)
          pending.delete(id)
          reject(error)
        }
      })
    })
  }
  const close = async () => {
    disconnectProfile?.()
    disconnectProfile = undefined
    if (child.connected) child.send({ id: ++sequence, action: "quit" }, () => {})
    const force = setTimeout(() => child.kill(), 4000)
    try {
      await exited
      await browser?.close().catch(() => {})
    } finally {
      clearTimeout(force)
      fail(new Error("Bot 浏览器已关闭"))
    }
  }
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let tail = "",
        ready = false,
        url: string | undefined
      const cleanup = () => {
        clearTimeout(timer)
        child.stderr?.off("data", data)
        child.off("message", message)
        child.off("exit", exit)
        child.off("error", error)
      }
      const check = () => {
        if (ready && url) {
          cleanup()
          resolve(url)
        }
      }
      const data = (chunk: Buffer) => {
        tail = (tail + chunk.toString("utf8")).slice(-4096)
        const match =
          /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-zA-Z0-9-]+)/.exec(
            tail
          )
        if (match) url = match[1]
        check()
      }
      const message = (value: unknown) => {
        if (value && typeof value === "object" && (value as { ready?: unknown }).ready === true) {
          ready = true
          check()
        }
      }
      const exit = () => {
        cleanup()
        reject(new Error("Bot 浏览器启动失败"))
      }
      const error = (cause: Error) => {
        cleanup()
        reject(cause)
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error("Bot 浏览器启动超时"))
      }, 20_000)
      child.stderr?.on("data", data)
      child.on("message", message)
      child.once("exit", exit)
      child.once("error", error)
    })
    // Keep stderr drained without retaining web contents or logs in memory.
    child.stderr?.resume()
    const { chromium } = await import("playwright")
    browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 })
    const context = browser.contexts()[0]
    if (!context) throw new Error("Bot 浏览器上下文不可用")
    try {
      disconnectProfile = await connectBotBrowserProfile(context)
      if (closed) disconnectProfile()
    } catch {
      console.warn("[BotBrowser] Login import unavailable; browser takeover remains available")
    }
    if (closed) throw new Error("Bot 浏览器未连接")
    const identities = new WeakMap<Page, string>()
    const captures = new WeakMap<Page, { format: "preview" | "png" | "fullPagePng"; promise: Promise<Buffer> }>()
    const targetOf = async (page: Page): Promise<string> => {
      const cached = identities.get(page)
      if (cached) return cached
      const session = await context.newCDPSession(page)
      try {
        const { targetInfo } = await session.send("Target.getTargetInfo")
        identities.set(page, targetInfo.targetId)
        pagesByTarget.set(targetInfo.targetId, page)
        page.once("close", () => pagesByTarget.delete(targetInfo.targetId))
        return targetInfo.targetId
      } finally {
        await session.detach()
      }
    }
    return {
      context,
      async createPage() {
        const result = (await call("create")) as { targetId: string }
        const deadline = Date.now() + 10_000
        do {
          for (const page of context.pages()) {
            if (!page.isClosed() && (await targetOf(page)) === result.targetId) return page
          }
          await new Promise((resolve) => setTimeout(resolve, 25))
        } while (!closed && Date.now() < deadline)
        throw new Error("未能绑定 Bot 浏览器页面")
      },
      async readWpsDocument(page, options) {
        return (await call(
          "read-wps-document", await targetOf(page), undefined, 15_000, undefined, options
        )) as WpsDocumentText
      },
      async getTitle(page) {
        return (await call("get-title", await targetOf(page))) as string
      },
      async getPageState(page) {
        return (await call("get-state", await targetOf(page))) as {
          title: string
          canGoBack: boolean
          canGoForward: boolean
        }
      },
      capturePage(page, format = "preview") {
        const previous = captures.get(page)
        if (previous?.format === format) return previous.promise
        const capture = (async () => {
          try {
            // Electron can capture one frame per target at a time. A preview and a file need different encodings.
            if (previous) await previous.promise.catch(() => {})
            const action = { preview: "capture", png: "capture-png", fullPagePng: "capture-full-page-png" } as const
            const value = await call(action[format], await targetOf(page), undefined, format === "fullPagePng" ? 15_000 : 5000)
            if (typeof value !== "string" || !value || value.length > 24 * 1024 * 1024)
              throw new Error("Bot 浏览器截图数据无效")
            const image = Buffer.from(value, "base64")
            if (!image.length || image.toString("base64") !== value)
              throw new Error("Bot 浏览器截图数据无效")
            return image
          } catch (error) {
            // Native failures need diagnostics, without logging URLs or page content.
            const reason =
              error instanceof Error && /Bot 浏览器(?:响应|截图)超时/.test(error.message)
                ? "timeout"
                : error instanceof Error && error.message === "Bot 浏览器截图为空"
                  ? "empty"
                  : "unavailable"
            console.warn(format !== "preview" ? "[BotBrowser] PNG capture failed:" : "[BotBrowser] Native preview capture failed:", reason)
            throw error
          }
        })()
        captures.set(page, { format, promise: capture })
        void capture.finally(() => {
          if (captures.get(page)?.promise === capture) captures.delete(page)
        }).catch(() => {})
        return capture
      },
      async show(page, generation, instruction) {
        await call("show", await targetOf(page), generation, 15_000, instruction)
      },
      async isContentPage(page) {
        return (await call("is-content", await targetOf(page))) === true
      },
      onToolbarAction(listener) {
        toolbarListener = listener
        return () => {
          if (toolbarListener === listener) toolbarListener = undefined
        }
      },
      onWindowHidden(listener) {
        hiddenListeners.add(listener)
        return () => hiddenListeners.delete(listener)
      },
      async hide() {
        await call("hide")
      },
      close
    }
  } catch (error) {
    await close()
    throw error
  }
}
