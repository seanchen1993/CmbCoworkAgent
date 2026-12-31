import { runInNewContext } from "node:vm"
import type { Dialog, FileChooser, Locator, Page, Request } from "playwright"
import { executePageAction } from "./page-actions"
import { PageObservation } from "./page-observation"
import { saveWorkbenchResult, workbenchFile } from "./workbench-files"
import type { WorkbenchAction } from "./workbench-tools"

type PageAction = Exclude<
  WorkbenchAction,
  { name: "browser_tabs" | "browser_close" | "browser_resize" }
>

function findInSnapshot(
  snapshot: string,
  args: Extract<PageAction, { name: "browser_find" }>["args"]
) {
  if (!!args.text === !!args.regex) throw new Error("请提供 text 或 regex 其中一项。")
  const lines = snapshot.split("\n")
  const needle = args.text?.toLowerCase()
  // The pattern is data, never source. Limit regex work on the main thread.
  const matches: string[] = needle
    ? lines.filter((line) => line.toLowerCase().includes(needle))
    : runInNewContext(
        "const re = new RegExp(source, flags); lines.filter(line => {re.lastIndex = 0; return re.test(line)})",
        { lines, ...parsePattern(args.regex!) },
        { timeout: 100 }
      )
  return ["Matches: " + matches.length, ...matches.slice(0, args.maxResults ?? 100)].join("\n")
}

function parsePattern(value: string) {
  const end = value.lastIndexOf("/")
  return value.startsWith("/") && end > 0
    ? { source: value.slice(1, end), flags: value.slice(end + 1) }
    : { source: value, flags: "" }
}

const levels = ["error", "warning", "info", "debug"]

/** One controller per ordinary workbench page. It has no access to the Bot host. */
export class WorkbenchPage extends PageObservation {
  private dialog?: Dialog
  private chooser?: FileChooser
  private navigationStart = 0
  private requests = new Map<number, Request>()

  constructor(page: Page) {
    super(page)
    page.on("dialog", (dialog) => {
      this.dialog = dialog
    })
    page.on("dialogclosed", (dialog) => {
      if (this.dialog === dialog) this.dialog = undefined
    })
    page.on("filechooser", (chooser) => {
      this.chooser = chooser
    })
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return
      this.chooser = undefined
      this.requests.clear()
      this.navigationStart = Date.now()
    })
  }

  private target(value: string): Locator {
    // Never reinterpret stale references as CSS or unqualified ARIA refs.
    if (/^[\da-f-]{36}:/i.test(value)) return this.locator(value)
    if (value.includes("aria-ref=")) throw new Error("请使用当前页面快照返回的元素引用。")
    return this.page.locator(value)
  }

  private async network(
    action: Extract<PageAction, { name: "browser_network_requests" | "browser_network_request" }>
  ) {
    if (action.name === "browser_network_requests") {
      const args = action.args
      const items = await this.page.requests()
      this.requests.clear()
      const lines: string[] = []
      for (const req of items) {
        if (
          !args.all &&
          req.timing().startTime < this.navigationStart &&
          !req.isNavigationRequest()
        )
          continue
        if (!args.static && !["fetch", "xhr"].includes(req.resourceType()) && !req.failure())
          continue
        if (args.filter && !req.url().includes(args.filter)) continue
        const index = lines.length + 1
        this.requests.set(index, req)
        lines.push("#" + index + " " + req.method() + " " + req.url())
      }
      return lines.join("\n") || "No matching requests"
    }
    const { index, part } = action.args
    const req = this.requests.get(index)
    if (!req) throw new Error("请求编号已失效，请重新列出当前页面的请求。")
    const res = await req.response()
    switch (part) {
      case "request-headers":
        return JSON.stringify(req.headers())
      case "request-body":
        return req.postDataBuffer() ?? ""
      case "response-headers":
        return JSON.stringify(res?.headers() ?? {})
      case "response-body":
        return (await res?.body()) ?? ""
      default:
        return JSON.stringify({
          url: req.url(),
          method: req.method(),
          status: res?.status(),
          failure: req.failure(),
          requestHeaders: req.headers(),
          requestBody: req.postData(),
          responseHeaders: res?.headers()
        })
    }
  }

  async execute(
    action: PageAction,
    signal: AbortSignal,
    workspace: string | undefined,
    check: () => void
  ) {
    check()
    const pending = () =>
      this.dialog
        ? "Dialog: " + this.dialog.message() + " (browser_handle_dialog)"
        : this.chooser
          ? "File chooser (browser_file_upload)"
          : undefined
    if (this.dialog && action.name !== "browser_handle_dialog") throw new Error(pending())
    if (this.chooser && action.name !== "browser_file_upload") throw new Error(pending())
    const modal = Promise.withResolvers<string>()
    const opened = () => modal.resolve(pending()!)
    this.page.on("dialog", opened)
    this.page.on("filechooser", opened)
    try {
      // A modal can block the Playwright action that opened it. Report it
      // immediately so a subsequent call can explicitly resolve it.
      return await Promise.race([this.perform(action, signal, workspace, check), modal.promise])
    } finally {
      this.page.off("dialog", opened)
      this.page.off("filechooser", opened)
    }
  }

  private async perform(
    action: PageAction,
    signal: AbortSignal,
    workspace: string | undefined,
    check: () => void
  ) {
    const page = this.page
    const snapshot = () => this.readSnapshot(page, { signal })
    const inputPaths = async (paths?: string[]) => {
      const files = await Promise.all((paths ?? []).map((path) => workbenchFile(workspace, path)))
      check()
      return files
    }
    const { name, args } = action
    let output: string | Buffer | undefined
    switch (name) {
      case "browser_navigate":
        await page.goto(args.url, { waitUntil: "domcontentloaded", signal })
        break
      case "browser_navigate_back":
        await page.goBack({ waitUntil: "domcontentloaded", signal })
        break
      case "browser_snapshot":
        output = await this.readSnapshot(args.target ? this.target(args.target) : page, {
          depth: args.depth,
          boxes: args.boxes,
          signal
        })
        break
      case "browser_find":
        output = findInSnapshot(await snapshot(), args)
        break
      case "browser_handle_dialog": {
        const dialog = this.dialog
        if (!dialog) throw new Error("当前没有待处理的对话框。")
        if (args.accept) await dialog.accept(args.promptText)
        else await dialog.dismiss()
        if (this.dialog === dialog) this.dialog = undefined
        break
      }
      case "browser_file_upload": {
        const chooser = this.chooser
        if (!chooser) throw new Error("请先在当前页面打开文件选择框。")
        const paths = await inputPaths(args.paths)
        if (chooser !== this.chooser) throw new Error("文件选择框已失效。")
        await chooser.setFiles(paths)
        if (this.chooser === chooser) this.chooser = undefined
        break
      }
      case "browser_drop": {
        const files = args.paths ? await inputPaths(args.paths) : undefined
        await this.target(args.target).drop({ files, data: args.data }, { signal })
        break
      }
      case "browser_emulate_media":
        await page.emulateMedia(args)
        break
      case "browser_console_messages": {
        const messages = await page.consoleMessages({
          filter: args.all ? "all" : "since-navigation"
        })
        output = messages
          .filter(
            (m) =>
              levels.indexOf(m.type() === "log" ? "info" : m.type()) <= levels.indexOf(args.level)
          )
          .map((m) => "[" + m.type() + "] " + m.text())
          .join("\n")
        break
      }
      case "browser_network_requests":
      case "browser_network_request":
        output = await this.network(action)
        break
      default: {
        output = await executePageAction(page, action, (value) => this.target(value), check, signal)
        break
      }
    }
    check()
    if (output !== undefined && "filename" in args && args.filename)
      return saveWorkbenchResult(workspace, args.filename, output, check)
    if (output !== undefined) return output.toString()
    // A successful action must not turn into a retryable failure just because
    // the page navigated or closed while acquiring a subsequent observation.
    if (page.isClosed()) return "Page closed"
    const observed = await snapshot().catch((error) => {
      check()
      return "操作已执行，但读取新快照失败，请重新获取快照。" + String(error)
    })
    return "Page URL: " + page.url() + "\n" + observed
  }
}
