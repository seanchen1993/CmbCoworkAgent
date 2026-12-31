import { app, session, WebContentsView, type BrowserWindow, type Session } from "electron"
import { extname, resolve, relative, join, isAbsolute } from "node:path"
import fs from "node:fs"
import { isSafeCanvasPluginRelativePath, normalizeCanvasPluginId } from "../../../../shared/design-canvas-plugin"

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
    return bridge.fetch(input, init).then((result) => {
      const noBody = result.status === 204 || result.status === 205 || result.status === 304;
      return new Response(noBody ? null : new Uint8Array(result.body), { status: result.status, headers: result.headers });
    });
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

interface CanvasPluginViewEntry {
  key: string
  pluginId: string
  parent: BrowserWindow
  view: WebContentsView
  uiPath: string
  inlineHtml?: string
  fallbackBounds: Electron.Rectangle
  requestedVisible: boolean
  requestedWidth?: number
  requestedHeight?: number
  onParentClosed?: () => void
  onParentResize?: () => void
}

interface SurfaceHostState {
  registered: boolean
  visible: boolean
  hostId?: string
  bounds?: Electron.Rectangle
  boundsPluginId?: string
}

export class CanvasPluginProtocol {
  readonly session: Session
  private readonly preloadPath: string
  private readonly roots = new Map<string, string>()
  private readonly views = new Map<string, CanvasPluginViewEntry>()
  private readonly inlineHtml = new Map<string, string>()
  private readonly modalWindows = new WeakMap<BrowserWindow, boolean>()
  private readonly surfaceHosts = new WeakMap<BrowserWindow, SurfaceHostState>()
  private readonly activeViews = new WeakMap<BrowserWindow, string>()
  private readonly parentIds = new WeakMap<object, string>()
  private nextParentId = 1
  private readonly onViewState?: (parent: BrowserWindow, state: import("../../../../shared/design-canvas-plugin").CanvasPluginViewState) => void
  private readonly nameForPlugin?: (pluginId: string) => string

  constructor(partitionOrOptions: string | {
    partition?: string
    preloadPath?: string
    onViewState?: (parent: BrowserWindow, state: import("../../../../shared/design-canvas-plugin").CanvasPluginViewState) => void
    nameForPlugin?: (pluginId: string) => string
  } = "design-canvas-plugin-ui") {
    const options = typeof partitionOrOptions === "string" ? { partition: partitionOrOptions } : partitionOrOptions
    this.preloadPath = options.preloadPath ?? join(__dirname, "../preload/design-canvas-plugin-ui.js")
    this.onViewState = options.onViewState
    this.nameForPlugin = options.nameForPlugin
    this.session = session.fromPartition(options.partition ?? "design-canvas-plugin-ui", { cache: false })
    this.session.protocol.handle(SCHEME, async (request) => {
      const url = new URL(request.url)
      if (request.method !== "GET" || url.username || url.password) return new Response(null, { status: 403 })
      const key = normalizeCanvasPluginId(url.host)
      const root = this.roots.get(key)
      const inline = url.pathname === "/__inline.html" ? this.inlineHtml.get(key) : undefined
      const requested = inline === undefined ? safeFile(root ?? "", url.pathname) : null
      if (inline !== undefined) return new Response(injectMainWorldBootstrap(inline), { headers: { "Content-Type": MIME_TYPES[".html"], "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } })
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

  private parentKey(parent: BrowserWindow): string {
    const object = parent as unknown as object
    const current = this.parentIds.get(object)
    if (current) return current
    const value = `${parent.id ?? "window"}-${this.nextParentId++}`
    this.parentIds.set(object, value)
    return value
  }

  private viewKey(parent: BrowserWindow, pluginId: string): string {
    return `${this.parentKey(parent)}:${normalizeCanvasPluginId(pluginId)}`
  }

  private surfaceHost(parent: BrowserWindow): SurfaceHostState {
    const current = this.surfaceHosts.get(parent)
    if (current) return current
    const value = { registered: false, visible: true }
    this.surfaceHosts.set(parent, value)
    return value
  }

  private clampBounds(parent: BrowserWindow, bounds: Electron.Rectangle): Electron.Rectangle {
    const parentBounds = parent.getContentBounds()
    const width = Math.max(1, parentBounds.width)
    const height = Math.max(1, parentBounds.height)
    const x = Math.min(Math.max(0, width - 1), Math.max(0, Math.round(Number.isFinite(bounds.x) ? bounds.x : 0)))
    const y = Math.min(Math.max(0, height - 1), Math.max(0, Math.round(Number.isFinite(bounds.y) ? bounds.y : 0)))
    const right = Math.min(width, Math.max(x, Math.round(x + Math.max(1, Number.isFinite(bounds.width) ? bounds.width : 1))))
    const bottom = Math.min(height, Math.max(y, Math.round(y + Math.max(1, Number.isFinite(bounds.height) ? bounds.height : 1))))
    return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) }
  }

  private emitState(entry: CanvasPluginViewEntry, closed = false): void {
    this.onViewState?.(entry.parent, {
      pluginId: entry.pluginId,
      name: this.nameForPlugin?.(entry.pluginId) ?? entry.pluginId,
      active: this.activeViews.get(entry.parent) === entry.key,
      visible: closed ? false : (typeof entry.view.getVisible === "function" ? entry.view.getVisible() : false),
      requestedVisible: closed ? false : entry.requestedVisible,
      closed,
      ...(entry.requestedWidth !== undefined ? { requestedWidth: entry.requestedWidth } : {}),
      ...(entry.requestedHeight !== undefined ? { requestedHeight: entry.requestedHeight } : {})
    })
  }

  private applyEntry(entry: CanvasPluginViewEntry): void {
    if (entry.view.webContents.isDestroyed() || entry.parent.isDestroyed()) return
    const host = this.surfaceHost(entry.parent)
    const bounds = host.registered
      ? host.boundsPluginId === entry.pluginId ? host.bounds : undefined
      : entry.fallbackBounds
    if (bounds) entry.view.setBounds(this.clampBounds(entry.parent, bounds))
    const visible = entry.requestedVisible && !this.modalWindows.get(entry.parent) && host.visible && Boolean(bounds)
    entry.view.setVisible(visible)
    this.emitState(entry)
  }

  async openView(parent: BrowserWindow, pluginId: string, uiPath: string, bounds: Electron.Rectangle, options: {
    inlineHtml?: string
    visible?: boolean
    requestedWidth?: number
    requestedHeight?: number
  } = {}): Promise<void> {
    const key = normalizeCanvasPluginId(pluginId)
    const root = this.roots.get(key)
    const isInline = options.inlineHtml !== undefined
    const requested = isInline ? null : root ? safeFile(root, uiPath) : null
    if (!root || (!isInline && (!requested || !fs.existsSync(requested)))) throw new Error("PLUGIN_NOT_FOUND")
    const viewKey = this.viewKey(parent, key)
    const existing = this.views.get(viewKey)
    const htmlChanged = options.inlineHtml !== undefined && existing?.inlineHtml !== options.inlineHtml
    if (existing && existing.uiPath === uiPath && !htmlChanged && !existing.view.webContents.isDestroyed()) {
      existing.fallbackBounds = this.clampBounds(parent, bounds)
      if (options.visible !== undefined) existing.requestedVisible = options.visible
      existing.requestedWidth = options.requestedWidth ?? existing.requestedWidth
      existing.requestedHeight = options.requestedHeight ?? existing.requestedHeight
      this.activateView(parent, viewKey, key)
      for (const other of this.views.values()) {
        if (other.parent === parent && other.key !== viewKey) {
          other.requestedVisible = false
          this.applyEntry(other)
        }
      }
      this.applyEntry(existing)
      return
    }
    this.closeView(key, parent)
    if (options.inlineHtml !== undefined) this.inlineHtml.set(key, options.inlineHtml)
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
    view.setBounds(this.clampBounds(parent, bounds))
    view.setVisible(false)
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    view.webContents.on("will-frame-navigate", (event) => event.preventDefault())
    view.webContents.on("will-redirect", (event) => event.preventDefault())
    view.webContents.once("destroyed", () => {
      const entry = this.views.get(viewKey)
      if (entry?.view === view) {
        this.views.delete(viewKey)
        if (this.activeViews.get(parent) === viewKey) this.activeViews.delete(parent)
        this.emitState(entry, true)
      }
    })
    parent.contentView.addChildView(view)
    const entry: CanvasPluginViewEntry = {
      key: viewKey,
      pluginId: key,
      parent,
      view,
      uiPath,
      inlineHtml: options.inlineHtml,
      fallbackBounds: this.clampBounds(parent, bounds),
      requestedVisible: options.visible !== false,
      requestedWidth: options.requestedWidth,
      requestedHeight: options.requestedHeight
    }
    this.views.set(viewKey, entry)
    this.activateView(parent, viewKey, key)
    for (const other of this.views.values()) {
      if (other.parent === parent && other.key !== viewKey) {
        other.requestedVisible = false
        this.applyEntry(other)
      }
    }
    const onParentClosed = () => this.closeView(key, parent)
    const onParentResize = () => {
      this.applyEntry(entry)
    }
    parent.once("closed", onParentClosed)
    parent.on("resize", onParentResize)
    entry.onParentClosed = onParentClosed
    entry.onParentResize = onParentResize
    try {
      await view.webContents.loadURL(`${SCHEME}://${key}/${options.inlineHtml !== undefined ? "__inline.html" : uiPath.replace(/^\/+/, "")}`)
      if (this.views.get(viewKey) !== entry || entry.view.webContents.isDestroyed() || entry.parent.isDestroyed()) return
      this.applyEntry(entry)
    } catch (error) {
      parent.removeListener("closed", onParentClosed)
      parent.removeListener("resize", onParentResize)
      if (this.views.get(viewKey)?.view === view) this.views.delete(viewKey)
      if (!parent.isDestroyed()) parent.contentView.removeChildView(view)
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false })
      throw error
    }
  }

  setViewBounds(pluginId: string, bounds: Electron.Rectangle, parent?: BrowserWindow): void {
    const entry = this.findEntry(pluginId, parent)
    if (!entry) return
    entry.fallbackBounds = this.clampBounds(entry.parent, bounds)
    this.applyEntry(entry)
  }

  private findEntry(pluginId: string, parent?: BrowserWindow): CanvasPluginViewEntry | undefined {
    const key = normalizeCanvasPluginId(pluginId)
    if (parent) return this.views.get(this.viewKey(parent, key))
    return [...this.views.values()].find((entry) => entry.pluginId === key)
  }

  getView(pluginId: string, parent?: BrowserWindow): WebContentsView | undefined {
    return this.findEntry(pluginId, parent)?.view
  }

  private activateView(parent: BrowserWindow, key: string, pluginId: string): void {
    const host = this.surfaceHost(parent)
    if (host.boundsPluginId && host.boundsPluginId !== pluginId) {
      host.bounds = undefined
      host.boundsPluginId = undefined
    }
    this.activeViews.set(parent, key)
  }

  setVisibleForWindow(parent: BrowserWindow, visible: boolean): void {
    this.surfaceHost(parent).visible = visible
    for (const entry of this.views.values()) if (entry.parent === parent) this.applyEntry(entry)
  }

  setModalOpen(parent: BrowserWindow, open: boolean): void {
    this.modalWindows.set(parent, open)
    for (const entry of this.views.values()) if (entry.parent === parent) this.applyEntry(entry)
  }

  isSurfaceHostCurrent(parent: BrowserWindow, hostId?: string): boolean {
    return hostId === undefined || this.surfaceHost(parent).hostId === hostId
  }

  registerSurfaceHost(parent: BrowserWindow, registered: boolean, hostId?: string): boolean {
    const host = this.surfaceHost(parent)
    if (!registered && hostId !== undefined && host.hostId !== hostId) return false
    host.registered = registered
    host.hostId = registered ? hostId : undefined
    host.bounds = undefined
    host.boundsPluginId = undefined
    if (!registered) {
      host.visible = false
    } else host.visible = true
    for (const entry of this.views.values()) if (entry.parent === parent) this.applyEntry(entry)
    return true
  }

  setSurfaceBounds(parent: BrowserWindow, pluginId: string, bounds: Electron.Rectangle, hostId?: string): boolean {
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0) return false
    if (!this.isSurfaceHostCurrent(parent, hostId)) return false
    const entry = this.findEntry(pluginId, parent)
    if (!entry || this.activeViews.get(parent) !== entry.key) return false
    const host = this.surfaceHost(parent)
    host.bounds = this.clampBounds(parent, bounds)
    host.boundsPluginId = entry.pluginId
    this.applyEntry(entry)
    return true
  }

  setSurfaceVisibility(parent: BrowserWindow, visible: boolean, hostId?: string): boolean {
    if (!this.isSurfaceHostCurrent(parent, hostId)) return false
    this.setVisibleForWindow(parent, visible)
    return true
  }

  setViewVisibility(pluginId: string, visible: boolean, parent?: BrowserWindow): boolean {
    const entry = this.findEntry(pluginId, parent)
    if (!entry) return false
    if (visible) {
      this.activateView(entry.parent, entry.key, entry.pluginId)
      for (const other of this.views.values()) if (other.parent === entry.parent && other.key !== entry.key) {
        other.requestedVisible = false
        this.applyEntry(other)
      }
    }
    entry.requestedVisible = visible
    this.applyEntry(entry)
    return true
  }

  listViews(parent: BrowserWindow): import("../../../../shared/design-canvas-plugin").CanvasPluginViewState[] {
    return [...this.views.values()].filter((entry) => entry.parent === parent).map((entry) => ({
      pluginId: entry.pluginId,
      name: this.nameForPlugin?.(entry.pluginId) ?? entry.pluginId,
      active: this.activeViews.get(parent) === entry.key,
      visible: typeof entry.view.getVisible === "function" ? entry.view.getVisible() : false,
      requestedVisible: entry.requestedVisible,
      ...(entry.requestedWidth !== undefined ? { requestedWidth: entry.requestedWidth } : {}),
      ...(entry.requestedHeight !== undefined ? { requestedHeight: entry.requestedHeight } : {})
    }))
  }

  closeView(pluginId: string, parent?: BrowserWindow): void {
    const entries = parent
      ? [this.findEntry(pluginId, parent)].filter((entry): entry is CanvasPluginViewEntry => Boolean(entry))
      : [...this.views.values()].filter((entry) => entry.pluginId === normalizeCanvasPluginId(pluginId))
    for (const entry of entries) this.closeEntry(entry)
  }

  private closeEntry(entry: CanvasPluginViewEntry): void {
    if (!this.views.has(entry.key)) return
    this.views.delete(entry.key)
    if (this.activeViews.get(entry.parent) === entry.key) this.activeViews.delete(entry.parent)
    const host = this.surfaceHost(entry.parent)
    if (host.boundsPluginId === entry.pluginId) {
      host.bounds = undefined
      host.boundsPluginId = undefined
    }
    this.inlineHtml.delete(entry.pluginId)
    entry.parent.removeListener("closed", entry.onParentClosed ?? (() => undefined))
    if (entry.onParentResize) entry.parent.removeListener("resize", entry.onParentResize)
    if (!entry.parent.isDestroyed()) entry.parent.contentView.removeChildView(entry.view)
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close({ waitForBeforeUnload: false })
    this.emitState(entry, true)
  }

  closeViewsForWindow(parent: BrowserWindow): void {
    for (const entry of [...this.views.values()]) if (entry.parent === parent) this.closeEntry(entry)
  }

  disposeForCanvas(parent: BrowserWindow, hostId?: string): boolean {
    if (!this.isSurfaceHostCurrent(parent, hostId)) return false
    this.closeViewsForWindow(parent)
    return true
  }

  unregister(pluginId: string): void {
    this.roots.delete(normalizeCanvasPluginId(pluginId))
    this.inlineHtml.delete(normalizeCanvasPluginId(pluginId))
  }

  dispose(): void {
    for (const entry of [...this.views.values()]) this.closeEntry(entry)
    this.session.protocol.unhandle(SCHEME)
    this.session.webRequest.onBeforeRequest(null)
  }
}

export function defaultCanvasPluginProtocolRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, "design-canvas-plugins") : join(app.getAppPath(), "resources", "design-canvas-plugins")
}
