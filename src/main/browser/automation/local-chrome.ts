import { randomUUID } from "node:crypto"
import type { Browser, Page } from "playwright"
import type { LocalChromeStatus } from "../../../shared/browser-types"
import { OwnedPageAutomation } from "./owned-page"

const TIMEOUT = 8_000
const HELP =
  "本机 Chrome 尚未连接。请在 Chrome 打开 chrome://inspect/#remote-debugging 并允许远程调试，再重试本次操作；不会切走其他会话的内置浏览器。"
const PAGE_TOOLS = new Set([
  "browser_click",
  "browser_type",
  "browser_hover",
  "browser_drag",
  "browser_select_option",
  "browser_fill_form",
  "browser_press_key",
  "browser_wait_for"
])
type Selection = {
  pending: Promise<unknown>
  opening?: Promise<Page>
  target?: { page: Page; automation: OwnedPageAutomation }
}
type Reply = { text: string; image?: Buffer }

export class LocalChromeSession {
  private builtinOwner?: string | null
  private readonly builtinOwnerListeners = new Set<() => void>()
  private readonly sessions = new Map<string, Selection>()
  private readonly closingTabs = new Set<Promise<void>>()
  private shutdown?: Promise<void>
  private connection?: Promise<Browser>
  private browser?: Browser
  private readonly statusListeners = new Set<
    (threadId: string, status: LocalChromeStatus, reveal: boolean) => void
  >()

  constructor(
    private readonly connect = async (): Promise<Browser> => {
      const { chromium } = await import("playwright")
      return chromium.connectOverCDP("chrome", { timeout: TIMEOUT, noDefaults: true })
    }
  ) {}

  owns(threadId?: string | null): boolean {
    return !!threadId && this.sessions.has(threadId)
  }

  hasBuiltin(threadId?: string | null): boolean {
    return !!threadId && this.builtinOwner === threadId
  }

  getBuiltinOwner(): string | null {
    return this.builtinOwner ?? null
  }

  isBuiltinOwner(threadId?: string | null): boolean {
    return this.builtinOwner === (threadId ?? null)
  }

  status(threadId?: string | null): LocalChromeStatus {
    const session = threadId ? this.sessions.get(threadId) : undefined
    if (!session) {
      return this.builtinOwner === undefined || this.builtinOwner === (threadId ?? null)
        ? "builtin"
        : "builtin-busy"
    }
    const page = session.target?.page
    return this.browser?.isConnected() && page && !page.isClosed()
      ? "chrome-ready"
      : "chrome-waiting"
  }

  onStatus(listener: (threadId: string, status: LocalChromeStatus, reveal: boolean) => void): void {
    this.statusListeners.add(listener)
  }

  onBuiltinOwnerChanged(listener: () => void): void {
    this.builtinOwnerListeners.add(listener)
  }

  private setBuiltinOwner(owner: string | null | undefined): void {
    if (this.builtinOwner === owner) return
    this.builtinOwner = owner
    for (const listener of this.builtinOwnerListeners) listener()
  }

  private notify(threadId: string, reveal = false): void {
    const status = this.status(threadId)
    for (const listener of this.statusListeners) listener(threadId, status, reveal)
  }

  async focus(threadId: string): Promise<void> {
    const selection = this.sessions.get(threadId)
    const page = selection?.target?.page
    const missing = "此会话没有可跳转的 Chrome 标签页，请先让 Agent 打开网页。"
    if (!selection || !page) throw new Error(missing)
    return this.queue(selection, async () => {
      if (
        this.status(threadId) !== "chrome-ready" ||
        page !== this.sessions.get(threadId)?.target?.page
      ) {
        throw new Error(missing)
      }
      // This is only called by the user's explicit "jump to tab" button.
      await page.bringToFront()
    })
  }

  private selectChrome(threadId: string): void {
    if (!this.sessions.has(threadId)) {
      this.sessions.set(threadId, { pending: Promise.resolve() })
      this.notify(threadId, true)
    }
  }

  // Synchronous assignment prevents concurrent first calls from sharing the built-in view.
  route(threadId: string): "builtin" | "chrome" {
    if (this.shutdown) throw new Error("浏览器正在关闭")
    if (this.owns(threadId)) return "chrome"
    if (this.builtinOwner === undefined || this.hasBuiltin(threadId)) {
      this.setBuiltinOwner(threadId)
      return "builtin"
    }
    this.selectChrome(threadId)
    return "chrome"
  }

  assertBuiltinAccess(threadId?: string | null): void {
    if (this.status(threadId) !== "builtin") {
      throw new Error(
        "此操作仅支持内置浏览器；内置浏览器被占用或本会话正在使用 Chrome，不能自动切换。"
      )
    }
  }

  requireBuiltin(threadId?: string | null): void {
    this.assertBuiltinAccess(threadId)
    this.setBuiltinOwner(threadId ?? null)
  }

  releaseBuiltin(threadId?: string | null): void {
    if (threadId === undefined || this.builtinOwner === threadId) this.setBuiltinOwner(undefined)
  }

  private connectBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return Promise.resolve(this.browser)
    if (this.connection) return this.connection
    this.connection = this.connect()
      .then(async (browser) => {
        if (!browser.contexts()[0]) {
          await browser.close()
          throw new Error("Chrome 没有可用的浏览器资料")
        }
        this.browser = browser
        browser.on("disconnected", () => {
          if (this.browser !== browser) return
          this.browser = undefined
          for (const threadId of this.sessions.keys()) this.notify(threadId)
        })
        return browser
      })
      .catch(() => {
        throw new Error(HELP)
      })
      .finally(() => {
        this.connection = undefined
      })
    return this.connection
  }

  private queue<T>(selection: Selection, run: () => Promise<T>): Promise<T> {
    const next = selection.pending.then(run)
    selection.pending = next.catch(() => {})
    return next
  }

  private async openInBackground(browser: Browser): Promise<Page> {
    const context = browser.contexts()[0]
    const control = await browser.newBrowserCDPSession()
    // Correlate only the new tab with a unique blank-page URL, never use the
    // active tab or match the requested site (other conversations may use it).
    const marker = `about:blank#cmb-${randomUUID()}`
    let targetId: string | undefined
    try {
      const [page] = await Promise.all([
        context.waitForEvent("page", {
          predicate: (page) => page.url() === marker,
          timeout: TIMEOUT
        }),
        control.send("Target.createTarget", { url: marker, background: true }).then((result) => {
          targetId = result.targetId
        })
      ])
      return page
    } catch (error) {
      if (targetId) await control.send("Target.closeTarget", { targetId }).catch(() => {})
      throw error
    } finally {
      await control.detach().catch(() => {})
    }
  }

  private async withPageFocus<T>(page: Page, check: () => void, run: () => Promise<T>): Promise<T> {
    check()
    // Playwright uses animation frames for actionability checks. Emulate focus
    // per tab instead of activating the tab or raising the user's Chrome window.
    const cdp = await page
      .context()
      .newCDPSession(page)
      .catch(() => undefined)
    try {
      await cdp?.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {})
      check()
      return await run()
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error(
          "Chrome 后台操作超时，没有切换前台。可点「跳转到 Chrome 标签页」检查页面后重试。"
        )
      }
      throw error
    } finally {
      await cdp?.send("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {})
      await cdp?.detach().catch(() => {})
    }
  }

  private closeSession(threadId: string): Promise<void> {
    const selection = this.sessions.get(threadId)
    if (!selection) return Promise.resolve()
    this.sessions.delete(threadId)
    this.notify(threadId)

    // Close the owned page directly: it cancels page operations already in progress.
    // If creation just started, take responsibility for closing only that pending page.
    const closing = (async () => {
      const page = selection.target?.page ?? (await selection.opening?.catch(() => undefined))
      if (page && !page.isClosed()) await page.close()
    })().finally(() => this.closingTabs.delete(closing))
    this.closingTabs.add(closing)
    return closing
  }

  disable(threadId?: string): Promise<void> {
    if (threadId !== undefined) {
      this.releaseBuiltin(threadId)
      return this.closeSession(threadId)
    }

    this.shutdown ??= Promise.resolve()
      .then(async () => {
        this.releaseBuiltin()
        const ids = [...this.sessions.keys()]
        this.sessions.clear()
        for (const id of ids) this.notify(id)
        // Leave open pages with Chrome. Only finish closes explicitly requested before exit.
        const results = await Promise.allSettled(this.closingTabs)
        const browser = this.browser ?? (await this.connection?.catch(() => undefined))
        this.browser = undefined
        await browser?.close()
        const failure = results.find((result) => result.status === "rejected")
        if (failure) throw failure.reason
      })
      .finally(() => { this.shutdown = undefined })
    return this.shutdown
  }

  run(
    threadId: string,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Reply> {
    const selection = this.sessions.get(threadId)
    if (!selection) return Promise.reject(new Error("当前会话未连接本机 Chrome"))
    if (name === "browser_close") {
      if (signal?.aborted) return Promise.reject(signal.reason)
      return this.closeSession(threadId).then(() => ({
        text: "已关闭本会话的 Chrome 标签页，未关闭 Chrome。"
      }))
    }
    return this.queue(selection, async () => {
      const check = () => {
        signal?.throwIfAborted()
        if (this.sessions.get(threadId) !== selection) throw new Error("当前会话的 Chrome 已断开")
      }
      check()
      if (name === "browser_tabs") {
        if (input.action !== "list")
          throw new Error(
            "每个会话只支持一张专属标签页，请用 browser_navigate 打开、browser_close 关闭。"
          )
        const page = selection.target?.page
        return { text: page && !page.isClosed() ? `0: ${page.url()}` : "本会话还没有标签页。" }
      }
      if (
        !PAGE_TOOLS.has(name) &&
        ![
          "browser_navigate",
          "browser_navigate_back",
          "browser_snapshot",
          "browser_take_screenshot",
          "browser_reload",
          "browser_scroll"
        ].includes(name)
      ) {
        throw new Error("本机 Chrome 不支持此工具。脚本回放仍只支持内置浏览器。")
      }
      let target = selection.target
      if (name === "browser_navigate") {
        const url = typeof input.url === "string" ? new URL(input.url) : null
        if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
          throw new Error("只支持打开不含用户名或密码的 HTTP / HTTPS 页面。")
        }
        if (!target || target.page.isClosed()) {
          const browser = await this.connectBrowser()
          check()
          const opening = (selection.opening = this.openInBackground(browser))
          try {
            const page = await opening
            // Once ownership is removed, closeSession owns cleanup of this pending page.
            if (this.sessions.get(threadId) !== selection) check()
            page.setDefaultTimeout(TIMEOUT)
            if (signal?.aborted) {
              await page.close()
              check()
            }
            page.on("download", (download) => {
              void download.cancel().catch(() => {})
            })
            // Do not adopt or operate on popups or tabs the user already had.
            target = { page, automation: new OwnedPageAutomation(page) }
            selection.target = target
            page.once("close", () => {
              if (this.sessions.get(threadId) === selection && selection.target?.page === page) {
                selection.target = undefined
                this.notify(threadId)
              }
            })
            this.notify(threadId)
          } finally {
            selection.opening = undefined
          }
        }
        check()
        await target.page.goto(url.href, { waitUntil: "domcontentloaded", timeout: TIMEOUT })
      }
      if (!target || target.page.isClosed())
        throw new Error("本会话的 Chrome 标签页未打开，请先调用 browser_navigate。")
      check()
      const { page, automation } = target
      if (!/^https?:\/\//i.test(page.url()))
        throw new Error("当前标签页不是 HTTP / HTTPS 页面，请重新打开网址。")
      const withFocus = <T>(run: () => Promise<T>) => this.withPageFocus(page, check, run)
      if (name === "browser_take_screenshot") {
        return {
          text: "本会话的 Chrome 页面截图",
          image: await withFocus(() =>
            page.screenshot({ type: "jpeg", quality: 70, timeout: TIMEOUT })
          )
        }
      }
      if (name === "browser_navigate_back")
        await page.goBack({ waitUntil: "domcontentloaded", timeout: TIMEOUT })
      if (name === "browser_reload")
        await page.reload({ waitUntil: "domcontentloaded", timeout: TIMEOUT })
      if (name === "browser_scroll")
        await withFocus(() => page.keyboard.press(input.direction === "up" ? "PageUp" : "PageDown"))
      if (PAGE_TOOLS.has(name)) {
        // The bundled MCP uses target; the existing page adapter takes a scoped ref.
        await withFocus(() =>
          automation.run(
            name,
            {
              ...input,
              ref: input.target ?? input.ref,
              startRef: input.startTarget ?? input.startRef,
              endRef: input.endTarget ?? input.endRef,
              ...(Array.isArray(input.fields) && {
                fields: input.fields.map((field) => ({ ...field, ref: field.target ?? field.ref }))
              })
            },
            check
          )
        )
      }
      check()
      if (!/^https?:\/\//i.test(page.url())) throw new Error("页面已离开 HTTP / HTTPS 范围。")
      const snapshot = await automation.observe(undefined, { firstChunkOnly: true })
      check()
      return {
        text: `当前标签页：${page.url()}\n${snapshot.content}${snapshot.truncated ? "\n（页面快照已截断）" : ""}`
      }
    })
  }
}

export const localChrome = new LocalChromeSession()
