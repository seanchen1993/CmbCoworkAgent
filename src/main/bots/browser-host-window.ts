import {
  BaseWindow,
  WebContentsView,
  type WebContents,
  type WebContentsViewConstructorOptions
} from "electron"
import { join } from "node:path"

const toolbarHeight = 86
const toolbarHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'">
<title>Bot 浏览器操作栏</title><style>
*{box-sizing:border-box}body{margin:0;background:#f6f6f6;color:#222;font:13px system-ui,sans-serif}
form{display:flex;align-items:center;gap:6px;padding:9px 12px 5px}
button,input{font:inherit;border:1px solid #ddd;border-radius:8px;background:white;height:34px}
button{padding:0 10px;cursor:pointer;white-space:nowrap}button:hover:enabled{background:#e9e9e9}
button:disabled{opacity:.35;cursor:default}button:focus-visible,input:focus{outline:2px solid #287bed;outline-offset:1px}
input{flex:1;min-width:60px;padding:0 10px}#return{background:#222;color:white;border-color:#222}
#return:hover:enabled{background:#444}#status{margin:0 14px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;line-height:26px;color:#666}
#status[role=alert]{color:#b42318}
</style></head><body>
<form aria-label="浏览器操作">
<button type="button" data-action="back" title="后退" aria-label="后退">←</button>
<button type="button" data-action="forward" title="前进" aria-label="前进">→</button>
<button type="button" data-action="reload" title="刷新网页" aria-label="刷新网页">↻</button>
<input id="address" aria-label="网页地址" placeholder="输入网址" autocomplete="off" spellcheck="false">
<button type="submit" title="打开网址（Enter）" aria-label="打开网址"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle"><path d="m9 10-5 5 5 5M4 15h12a4 4 0 0 0 4-4V4"/></svg></button>
<button type="button" data-action="new" title="新建网页" aria-label="新建网页">＋</button>
<button type="button" data-action="close" title="关闭当前网页" aria-label="关闭当前网页">×</button>
<button type="button" data-action="return" id="return">归还 Bot</button>
</form><p id="status" role="status">正在读取浏览器状态…</p></body></html>`

/** Trusted chrome and untrusted web content occupy separate WebContents. */
export class BotBrowserWindow extends BaseWindow {
  readonly webContents: WebContents
  toolbar?: WebContentsView
  private readonly page: WebContentsView
  private generation?: number
  private instruction?: string
  private pendingDialog?: () => void

  constructor(options: WebContentsViewConstructorOptions = {}) {
    super({
      show: false,
      width: 1280,
      height: 860,
      minWidth: 680,
      minHeight: 320,
      title: "CMBDevClaw · Bot 浏览器"
    })
    const page = new WebContentsView({
      ...options,
      webPreferences: {
        ...options.webPreferences,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    })
    this.webContents = page.webContents
    this.page = page
    this.contentView.addChildView(page)
    this.on("resize", () => this.layout())
    this.layout()
    this.setMenuBarVisibility(false)
    this.webContents.on("before-input-event", (event, input) => {
      if (
        this.toolbar &&
        input.type === "keyDown" &&
        (input.control || input.meta) &&
        input.key.toLowerCase() === "l"
      ) {
        event.preventDefault()
        this.toolbar.webContents.focus()
        this.toolbar.webContents.send("bot-browser-toolbar-focus-address")
      }
    })
    const update = () => this.updateToolbar()
    this.webContents.on("did-navigate", update)
    this.webContents.on("did-navigate-in-page", update)
    this.webContents.on("did-start-loading", update)
    this.webContents.on("did-stop-loading", update)
    this.webContents.on("page-title-updated", update)
    this.webContents.once("destroyed", () => {
      if (!this.isDestroyed()) this.destroy()
    })
    this.once("closed", () => {
      if (this.toolbar && !this.toolbar.webContents.isDestroyed()) this.toolbar.webContents.close()
      if (!this.webContents.isDestroyed()) this.webContents.close()
    })
    this.routePageDialogs()
  }

  private routePageDialogs(): void {
    // Electron 39 also opens a native sheet for a hidden WebContentsView. Its
    // disableDialogs option would answer confirm/prompt before CDP could decide.
    // Gate only this page's built-in handler, never the application-wide dialog API.
    const events: NodeJS.EventEmitter = this.webContents
    const listeners = events.listeners("-run-dialog")
    if (listeners.length !== 1) {
      this.destroy()
      throw new Error("当前浏览器版本不支持后台弹窗处理")
    }
    const native = listeners[0] as (...args: unknown[]) => void
    const clear = () => { this.pendingDialog = undefined }
    events.removeListener("-run-dialog", native)
    events.on("-run-dialog", (...args) => {
      this.pendingDialog = () => native.apply(this.webContents, args)
      if (this.isVisible()) this.presentPendingDialog()
    })
    // CDP can settle a decision without Electron's native cancellation event.
    this.webContents.debugger.on("message", (_event, method) => {
      if (method === "Page.javascriptDialogClosed") clear()
    })
    events.on("-cancel-dialogs", clear)
    events.once("destroyed", clear)
  }

  presentPendingDialog(): void {
    if (!this.toolbar || !this.pendingDialog) return
    const show = this.pendingDialog
    this.pendingDialog = undefined
    show()
  }

  private layout(): void {
    const [width, height] = this.getContentSize()
    this.toolbar?.setBounds({ x: 0, y: 0, width, height: toolbarHeight })
    // Keep the site's viewport stable when the user takes over.
    this.page.setBounds({
      x: 0,
      y: toolbarHeight,
      width,
      height: Math.max(0, height - toolbarHeight)
    })
  }

  private createToolbar(): void {
    const toolbar = new WebContentsView({
      webPreferences: {
        partition: "bot-browser-toolbar",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        preload: join(__dirname, "bot-browser-toolbar-preload.js")
      }
    })
    this.toolbar = toolbar
    this.contentView.addChildView(toolbar)
    this.layout()
    toolbar.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    toolbar.webContents.on("will-navigate", (event) => event.preventDefault())
    toolbar.webContents.on("did-finish-load", () => this.updateToolbar())
    void toolbar.webContents
      .loadURL("data:text/html;charset=utf-8," + encodeURIComponent(toolbarHtml))
      .catch(() => {
        if (!this.isDestroyed() && this.toolbar === toolbar) this.destroy()
      })
  }

  loadURL(url: string) {
    return this.webContents.loadURL(url)
  }

  setControl(generation?: number, instruction?: string) {
    this.generation = generation
    this.instruction = instruction
    if (generation === undefined && this.toolbar) {
      const toolbar = this.toolbar
      this.toolbar = undefined
      this.contentView.removeChildView(toolbar)
      if (!toolbar.webContents.isDestroyed()) toolbar.webContents.close()
    } else if (generation !== undefined && !this.toolbar) {
      this.createToolbar()
    }
    this.updateToolbar()
  }

  private updateToolbar() {
    if (
      this.isDestroyed() ||
      this.webContents.isDestroyed() ||
      !this.toolbar ||
      this.toolbar.webContents.isDestroyed()
    )
      return
    this.setTitle(this.webContents.getTitle() || "CMBDevClaw · Bot 浏览器")
    this.toolbar.webContents.send("bot-browser-toolbar-state", {
      generation: this.generation,
      url: this.webContents.getURL(),
      canGoBack: this.webContents.navigationHistory.canGoBack(),
      canGoForward: this.webContents.navigationHistory.canGoForward(),
      loading: this.webContents.isLoading(),
      instruction: this.instruction
    })
  }
}
