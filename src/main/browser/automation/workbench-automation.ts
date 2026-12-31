import type { Browser, BrowserContext, Page } from "playwright"
import { fileURLToPath } from "node:url"
import { requireBrowserControl } from "../core/browser-control"
import type { BrowserService } from "../core/browser-service"
import { getGlobalBrowserService } from "../core/browser-service-registry"
import { waitForAbort } from "../../utils/wait-for-abort"
import { connectWorkbenchBrowser } from "./workbench-connection"
import { workbenchFile } from "./workbench-files"
import { WorkbenchPage } from "./workbench-page"
import { workbenchTools, type WorkbenchAction } from "./workbench-tools"

type Tabs = Extract<WorkbenchAction, { name: "browser_tabs" }>["args"]

/** Tab selection is local to this connection. Script replay targets the panel
 * by its Electron target ID and must not change the chat's selected tab. */
class WorkbenchSession {
  private readonly pages = new Map<Page, WorkbenchPage>()
  private selected?: Page
  private readonly contexts = new Map<string, Promise<BrowserContext>>()

  constructor(
    readonly browser: Browser,
    readonly owner: BrowserService
  ) {
    const primary = browser.contexts()[0]
    if (!primary) throw new Error("内置浏览器上下文不可用。")
    this.watch(primary)
    this.contexts.set("default", Promise.resolve(primary))
  }

  private watch(context: BrowserContext) {
    const add = (page: Page) => {
      if (this.pages.has(page) || page.isClosed()) return
      this.pages.set(page, new WorkbenchPage(page))
      this.selected ??= page
      page.once("close", () => {
        this.pages.delete(page)
        if (this.selected === page) this.selected = this.pages.keys().next().value
      })
    }
    context.on("page", add)
    context.pages().forEach(add)
    return context
  }

  private context(id = "default") {
    const current = this.contexts.get(id)
    if (current) return current
    const created = this.browser
      .newContext()
      .then((context) => {
        context.once("close", () => this.contexts.delete(id))
        return this.watch(context)
      })
      .catch((error) => {
        this.contexts.delete(id)
        throw error
      })
    this.contexts.set(id, created)
    return created
  }

  private async tabs(args: Tabs, signal: AbortSignal, check: () => void) {
    if (args.action === "new") {
      const context = await this.context(args.isolatedContext)
      check()
      const page = await context.newPage()
      check()
      this.selected = page
      if (args.url) await page.goto(args.url, { waitUntil: "domcontentloaded", signal })
    } else if (args.action !== "list") {
      const page = args.index === undefined ? this.selected : [...this.pages.keys()][args.index]
      if (!page || (args.index === undefined && args.action === "select"))
        throw new Error("找不到指定的浏览器标签页，请重新列出标签页。")
      if (args.action === "close") await page.close()
      else {
        await page.bringToFront()
        this.selected = page
      }
    }
    return (
      [...this.pages.keys()]
        .map(
          (page, index) =>
            "- " + index + ": " + (page === this.selected ? "(current) " : "") + page.url()
        )
        .join("\n") || "No open tabs"
    )
  }

  async run(
    action: WorkbenchAction,
    signal: AbortSignal,
    workspace: string | undefined,
    check: () => void
  ) {
    const url =
      action.name === "browser_tabs"
        ? action.args.url
        : action.name === "browser_navigate"
          ? action.args.url
          : undefined
    if (url) {
      const address = new URL(url)
      if (address.protocol === "file:") await workbenchFile(workspace, fileURLToPath(address))
      else if (address.href !== "about:blank" && !["http:", "https:"].includes(address.protocol))
        throw new Error("不允许打开该类型的地址。")
    }
    check()
    if (action.name === "browser_tabs") return this.tabs(action.args, signal, check)
    if (action.name === "browser_resize") {
      this.owner.requestPanel(undefined, undefined, false, action.args)
      return "已调整浏览器视口。"
    }
    if (action.name === "browser_close") {
      // Release only this scoped connection. The tool bridge closes the
      // correct conversation's drawer once the operation succeeds.
      await this.browser.close()
      return "已结束当前浏览器控制会话。"
    }
    const page = this.selected && this.pages.get(this.selected)
    if (!page) throw new Error("内置浏览器没有可操作的页面，请重新打开页面。")
    return page.execute(action, signal, workspace, check)
  }
}

/** Discovery never starts a browser. Share a pending connection, not callers'
 * cancellation signals. A failed handshake releases its slot for the next call. */
export class WorkbenchAutomation {
  private session?: Promise<WorkbenchSession>
  private readonly lifetime = new AbortController()
  private timer?: ReturnType<typeof setTimeout>
  private users = 0
  private retiring?: Promise<void>

  private async connect(owner: BrowserService) {
    const browser = await connectWorkbenchBrowser(owner, () =>
      this.lifetime.signal.throwIfAborted()
    )
    try {
      const session = new WorkbenchSession(browser, owner)
      const current = this.session
      browser.once("disconnected", () => {
        if (current === this.session) this.session = undefined
      })
      return session
    } catch (error) {
      await browser.close().catch(() => {})
      throw error
    }
  }

  async invoke(
    name: string,
    args: Record<string, unknown>,
    caller: AbortSignal | undefined,
    workspace: string | undefined,
    authorize: () => void
  ) {
    const tool = workbenchTools.find((item) => item.name === name)
    if (!tool) throw new Error("不支持的浏览器操作。")
    const action = tool.parse(args)
    const owner = getGlobalBrowserService()
    if (!owner) throw new Error("内置浏览器服务暂不可用。")
    const signal = caller ? AbortSignal.any([caller, this.lifetime.signal]) : this.lifetime.signal
    const check = () => {
      signal.throwIfAborted()
      requireBrowserControl()
      if (owner !== getGlobalBrowserService()) throw new Error("内置浏览器已切换。")
      authorize()
    }
    check()
    clearTimeout(this.timer)
    this.users++
    const finish = owner.beginAutomation()
    try {
      if (this.retiring) await waitForAbort(this.retiring, signal)
      check()
      if (!this.session) {
        const opening = this.connect(owner)
        this.session = opening
        void opening.catch(() => {
          if (this.session === opening) this.session = undefined
        })
      }
      const session = await waitForAbort(this.session, signal)
      check()
      if (session.owner !== owner) {
        this.retiring = this.disconnect()
        throw new Error("内置浏览器已切换，请重新操作。")
      }
      return await waitForAbort(session.run(action, signal, workspace, check), signal)
    } finally {
      finish()
      this.users--
      this.armIdle(owner)
    }
  }

  private armIdle(owner: BrowserService) {
    if (this.users || !this.session || this.lifetime.signal.aborted) return
    this.timer = setTimeout(() => {
      if (!owner.canReleaseAutomation()) return this.armIdle(owner)
      this.retiring = this.disconnect()
    }, 60_000)
    this.timer.unref?.()
  }

  private async disconnect() {
    const current = this.session
    this.session = undefined
    const session = await current?.catch(() => undefined)
    await session?.browser.close().catch(() => {})
  }

  async close() {
    this.lifetime.abort(new Error("Browser control closed"))
    clearTimeout(this.timer)
    await this.retiring
    await this.disconnect()
  }
}
