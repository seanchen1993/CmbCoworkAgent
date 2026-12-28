import { app, session, WebContentsView, type BrowserWindow, type Session } from "electron"
import { extname, resolve, relative, join, isAbsolute } from "node:path"
import fs from "node:fs"
import { isSafeCanvasPluginRelativePath } from "../../../../shared/design-canvas-plugin"

const SCHEME = "design-canvas-plugin"
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf"
}
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ")

// The plugin document runs in Chromium's main world. The preload bridge is exposed through
// contextBridge, so this small bootstrap is injected into HTML responses to adapt Pixso/Figma's
// window APIs without patching the isolated preload world or creating a self-echoing message.
const MAIN_WORLD_BOOTSTRAP = `
<script>
(() => {
  const bridge = window.canvasPluginUi;
  if (!bridge || window.__cmbCanvasPluginBootstrapped) return;
  window.__cmbCanvasPluginBootstrapped = true;
  const nativePostMessage = window.postMessage.bind(window);
  const routePostMessage = (message, targetOrigin, transfer) => {
    if (message && typeof message === "object" && "pluginMessage" in message) {
      bridge.postMessage(message.pluginMessage);
      return;
    }
    return nativePostMessage(message, targetOrigin || "*", transfer || []);
  };
  window.postMessage = routePostMessage;
  if (window.parent === window) window.parent.postMessage = routePostMessage;
  window.fetch = (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const options = init || request || {};
    const headers = {};
    new Headers(options.headers || {}).forEach((value, key) => { headers[key] = value; });
    const body = typeof options.body === "string" ? options.body : undefined;
    return bridge.fetch({ url, method: options.method || "GET", headers, body }).then((result) =>
      new Response(new Uint8Array(result.body), { status: result.status, headers: result.headers })
    );
  };
  bridge.onMessage((value) => {
    window.dispatchEvent(new MessageEvent("message", { data: { pluginMessage: value }, source: null }));
  });
})();
</script>`

function injectMainWorldBootstrap(source: string): string {
  const doctype = source.match(/^\s*<!doctype[^>]*>/i)
  if (!doctype || doctype.index === undefined) return `${MAIN_WORLD_BOOTSTRAP}${source}`
  const end = doctype.index + doctype[0].length
  return `${source.slice(0, end)}${MAIN_WORLD_BOOTSTRAP}${source.slice(end)}`
}

function safeFile(root: string, requested: string): string | null {
  let clean: string
  try { clean = decodeURIComponent(requested).replace(/^\/+/, "") }
  catch { return null }
  if (!isSafeCanvasPluginRelativePath(clean)) return null
  const target = resolve(root, clean)
  const rel = relative(resolve(root), target)
  if (!rel || rel.startsWith("..") || rel.includes("\0")) return null
  try {
    const realRoot = fs.realpathSync(root)
    const realTarget = fs.realpathSync(target)
    const realRelative = relative(realRoot, realTarget)
    if (!realRelative || realRelative.startsWith("..") || isAbsolute(realRelative)) return null
    return realTarget
  } catch {
    return null
  }
}

export class CanvasPluginProtocol {
  readonly session: Session
  private readonly preloadPath: string
  private readonly roots = new Map<string, string>()
  private readonly views = new Map<string, { parent: BrowserWindow; view: WebContentsView; uiPath: string }>()
  private readonly modalWindows = new WeakMap<BrowserWindow, boolean>()

  constructor(partitionOrOptions: string | { partition?: string; preloadPath?: string } = "design-canvas-plugin-ui") {
    const options = typeof partitionOrOptions === "string" ? { partition: partitionOrOptions } : partitionOrOptions
    this.preloadPath = options.preloadPath ?? join(__dirname, "../preload/design-canvas-plugin-ui.js")
    this.session = session.fromPartition(options.partition ?? "design-canvas-plugin-ui", { cache: false })
    this.session.protocol.handle(SCHEME, async (request) => {
      const url = new URL(request.url)
      if (request.method !== "GET" || url.username || url.password) return new Response(null, { status: 403 })
      const root = this.roots.get(url.host.toLowerCase())
      const requested = safeFile(root ?? "", url.pathname)
      if (!root || !requested || !fs.existsSync(requested) || !fs.statSync(requested).isFile()) return new Response(null, { status: 404 })
      const mime = MIME_TYPES[extname(requested).toLowerCase()]
      if (!mime) return new Response(null, { status: 404 })
      const content = fs.readFileSync(requested)
      const body = extname(requested).toLowerCase() === ".html"
        ? Buffer.from(injectMainWorldBootstrap(content.toString("utf8")), "utf8")
        : content
      return new Response(body, {
        headers: {
          "Content-Type": mime,
          "Content-Security-Policy": CSP,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store"
        }
      })
    })
    this.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_details, callback) => callback({ cancel: true }))
    this.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    this.session.setPermissionCheckHandler(() => false)
  }

  register(pluginId: string, rootDir: string): string {
    const normalizedId = pluginId.toLowerCase()
    this.roots.set(normalizedId, fs.realpathSync(rootDir))
    return `${SCHEME}://${normalizedId}/index.html`
  }

  async openView(parent: BrowserWindow, pluginId: string, uiPath: string, bounds: Electron.Rectangle): Promise<void> {
    const root = this.roots.get(pluginId.toLowerCase())
    const requested = root ? safeFile(root, uiPath) : null
    if (!root || !requested || !fs.existsSync(requested)) throw new Error("PLUGIN_NOT_FOUND")
    const existing = this.views.get(pluginId)
    if (existing && existing.parent === parent && existing.uiPath === uiPath && !existing.view.webContents.isDestroyed()) {
      existing.view.setBounds(bounds)
      existing.view.setVisible(!this.modalWindows.get(parent))
      return
    }
    this.closeView(pluginId)
    const view = new WebContentsView({
      webPreferences: {
        session: this.session,
        preload: this.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    })
    view.setBounds(bounds)
    view.setVisible(!this.modalWindows.get(parent))
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    view.webContents.on("will-frame-navigate", (event) => event.preventDefault())
    view.webContents.on("will-redirect", (event) => event.preventDefault())
    view.webContents.once("destroyed", () => {
      if (this.views.get(pluginId)?.view === view) this.views.delete(pluginId)
    })
    parent.contentView.addChildView(view)
    this.views.set(pluginId, { parent, view, uiPath })
    try {
      await view.webContents.loadURL(`${SCHEME}://${pluginId}/${uiPath.replace(/^\/+/, "")}`)
    } catch (error) {
      if (this.views.get(pluginId)?.view === view) this.views.delete(pluginId)
      if (!parent.isDestroyed()) parent.contentView.removeChildView(view)
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false })
      throw error
    }
  }

  setViewBounds(pluginId: string, bounds: Electron.Rectangle): void {
    this.views.get(pluginId)?.view.setBounds(bounds)
  }

  getView(pluginId: string): WebContentsView | undefined {
    return this.views.get(pluginId)?.view
  }

  setVisibleForWindow(parent: BrowserWindow, visible: boolean): void {
    for (const entry of this.views.values()) if (entry.parent === parent && !entry.view.webContents.isDestroyed()) entry.view.setVisible(visible)
  }

  setModalOpen(parent: BrowserWindow, open: boolean): void {
    this.modalWindows.set(parent, open)
    this.setVisibleForWindow(parent, !open)
  }

  closeView(pluginId: string): void {
    const entry = this.views.get(pluginId)
    if (!entry) return
    this.views.delete(pluginId)
    if (!entry.parent.isDestroyed()) entry.parent.contentView.removeChildView(entry.view)
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close({ waitForBeforeUnload: false })
  }

  closeViewsForWindow(parent: BrowserWindow): void {
    for (const [pluginId, entry] of this.views) if (entry.parent === parent) this.closeView(pluginId)
  }

  unregister(pluginId: string): void {
    this.roots.delete(pluginId.toLowerCase())
  }

  dispose(): void {
    for (const pluginId of this.views.keys()) this.closeView(pluginId)
    this.session.protocol.unhandle(SCHEME)
    this.session.webRequest.onBeforeRequest(null)
  }
}

export function defaultCanvasPluginProtocolRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, "design-canvas-plugins") : join(app.getAppPath(), "resources", "design-canvas-plugins")
}
