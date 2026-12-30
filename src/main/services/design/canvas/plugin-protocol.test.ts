import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

const electronMocks = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  let deferNextLoad = false
  class FakeEmitter {
    private listeners = new Map<string, Listener[]>()
    on(event: string, listener: Listener): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
      return this
    }
    once(event: string, listener: Listener): this {
      const wrapped = (...args: unknown[]) => {
        this.removeListener(event, wrapped)
        listener(...args)
      }
      return this.on(event, wrapped)
    }
    removeListener(event: string, listener: Listener): this {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener))
      return this
    }
    emit(event: string, ...args: unknown[]): boolean {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args)
      return true
    }
  }
  class FakeWebContents extends FakeEmitter {
    destroyed = false
    lastUrl = ""
    resolvePendingLoad?: () => void
    loadURL = vi.fn((url: string) => {
      this.lastUrl = url
      if (!deferNextLoad) return Promise.resolve()
      deferNextLoad = false
      return new Promise<void>((resolve) => { this.resolvePendingLoad = resolve })
    })
    isDestroyed = () => this.destroyed
    close = vi.fn(() => { this.destroyed = true })
    setWindowOpenHandler = vi.fn()
    send = vi.fn()
  }
  class FakeWebContentsView {
    webContents = new FakeWebContents()
    bounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 }
    visible = false
    setBounds = vi.fn((bounds: Electron.Rectangle) => { this.bounds = bounds })
    setVisible = vi.fn((visible: boolean) => { this.visible = visible })
    getVisible = vi.fn(() => this.visible)
  }
  class FakeBrowserWindow extends FakeEmitter {
    id = 1
    contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
    isDestroyed = () => false
    getContentBounds = () => ({ x: 0, y: 0, width: 1200, height: 760 })
  }
  let handler: ((request: Request) => Promise<Response>) | undefined
  const sessionInstance = {
    protocol: {
      handle: vi.fn((_scheme: string, next: (request: Request) => Promise<Response>) => { handler = next }),
      unhandle: vi.fn()
    },
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn()
  }
  return {
    handler: () => handler,
    setDeferNextLoad: (value: boolean) => { deferNextLoad = value },
    sessionInstance,
    FakeBrowserWindow,
    FakeWebContentsView
  }
})

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  session: { fromPartition: vi.fn(() => electronMocks.sessionInstance) },
  WebContentsView: electronMocks.FakeWebContentsView
}))

import { CanvasPluginProtocol } from "./plugin-protocol"

describe("CanvasPluginProtocol", () => {
  it("serves inline HTML without requiring a file at the UI path", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-protocol-inline-"))
    const protocol = new CanvasPluginProtocol({ partition: "canvas-plugin-protocol-inline", preloadPath: "/tmp/plugin-ui-preload.js" })
    try {
      protocol.register("Mixed.Case.Plugin", root)
      const parent = new electronMocks.FakeBrowserWindow()
      await protocol.openView(parent as never, "Mixed.Case.Plugin", "__inline.html", { x: 0, y: 0, width: 360, height: 760 }, { inlineHtml: "<!doctype html><html><body>inline</body></html>" })

      const view = protocol.getView("mixed.case.plugin") as unknown as { webContents: { lastUrl: string } }
      expect(view.webContents.lastUrl).toBe("design-canvas-plugin://mixed.case.plugin/__inline.html")
      const handler = electronMocks.handler()
      expect(handler).toBeDefined()
      const response = await handler!({ url: "design-canvas-plugin://mixed.case.plugin/__inline.html", method: "GET" } as Request)
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body).toContain("inline")
      expect(body).toContain("canvasPluginUi")
      expect(response.headers.get("Content-Security-Policy")).toContain("script-src 'self'")
    } finally {
      protocol.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps surface-managed views hidden until a valid slot arrives", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-protocol-surface-"))
    const protocol = new CanvasPluginProtocol({ partition: "canvas-plugin-protocol-surface", preloadPath: "/tmp/plugin-ui-preload.js" })
    try {
      protocol.register("surface.plugin", root)
      const parent = new electronMocks.FakeBrowserWindow()
      protocol.registerSurfaceHost(parent as never, true)
      await protocol.openView(parent as never, "surface.plugin", "__inline.html", { x: 840, y: 0, width: 360, height: 760 }, { inlineHtml: "<html>surface</html>" })
      const view = protocol.getView("surface.plugin", parent as never) as unknown as { getVisible: () => boolean; bounds: unknown }
      expect(view.getVisible()).toBe(false)
      expect(protocol.setSurfaceBounds(parent as never, "surface.plugin", { x: 700, y: 40, width: 400, height: 600 })).toBe(true)
      expect(view.getVisible()).toBe(true)
      expect(view.bounds).toEqual({ x: 700, y: 40, width: 400, height: 600 })
    } finally {
      protocol.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("ignores stale host lifecycle tokens", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-protocol-host-token-"))
    const protocol = new CanvasPluginProtocol({ partition: "canvas-plugin-protocol-host-token", preloadPath: "/tmp/plugin-ui-preload.js" })
    try {
      protocol.register("token.plugin", root)
      const parent = new electronMocks.FakeBrowserWindow()
      protocol.registerSurfaceHost(parent as never, true, "host-a")
      await protocol.openView(parent as never, "token.plugin", "__inline.html", { x: 700, y: 20, width: 300, height: 600 }, { inlineHtml: "<html>token</html>" })
      protocol.registerSurfaceHost(parent as never, true, "host-b")
      expect(protocol.setSurfaceVisibility(parent as never, false, "host-a")).toBe(false)
      expect(protocol.registerSurfaceHost(parent as never, false, "host-a")).toBe(false)
      expect(protocol.disposeForCanvas(parent as never, "host-a")).toBe(false)
      expect(protocol.getView("token.plugin", parent as never)).toBeDefined()
      expect(protocol.disposeForCanvas(parent as never, "host-b")).toBe(true)
      expect(protocol.getView("token.plugin", parent as never)).toBeUndefined()
    } finally {
      protocol.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not emit an open state after a pending load is closed", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-protocol-pending-close-"))
    const states: Array<{ closed?: boolean }> = []
    const protocol = new CanvasPluginProtocol({
      partition: "canvas-plugin-protocol-pending-close",
      preloadPath: "/tmp/plugin-ui-preload.js",
      onViewState: (_parent, state) => states.push({ closed: state.closed })
    })
    try {
      protocol.register("pending.plugin", root)
      const parent = new electronMocks.FakeBrowserWindow()
      electronMocks.setDeferNextLoad(true)
      const opening = protocol.openView(parent as never, "pending.plugin", "__inline.html", { x: 700, y: 20, width: 300, height: 600 }, { inlineHtml: "<html>pending</html>" })
      const view = protocol.getView("pending.plugin", parent as never) as unknown as { webContents: { resolvePendingLoad?: () => void } }
      protocol.closeView("pending.plugin", parent as never)
      view.webContents.resolvePendingLoad?.()
      await opening
      expect(states.some((state) => state.closed !== true)).toBe(false)
    } finally {
      protocol.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not reuse surface bounds from a different plugin", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-protocol-bounds-owner-"))
    const protocol = new CanvasPluginProtocol({ partition: "canvas-plugin-protocol-bounds-owner", preloadPath: "/tmp/plugin-ui-preload.js" })
    try {
      protocol.register("plugin-a", root)
      protocol.register("plugin-b", root)
      const parent = new electronMocks.FakeBrowserWindow()
      protocol.registerSurfaceHost(parent as never, true, "host")
      await protocol.openView(parent as never, "plugin-a", "__inline.html", { x: 700, y: 20, width: 300, height: 600 }, { inlineHtml: "<html>a</html>" })
      protocol.setSurfaceBounds(parent as never, "plugin-a", { x: 700, y: 20, width: 300, height: 600 }, "host")
      await protocol.openView(parent as never, "plugin-b", "__inline.html", { x: 600, y: 20, width: 500, height: 600 }, { inlineHtml: "<html>b</html>", requestedWidth: 500 })
      const view = protocol.getView("plugin-b", parent as never) as unknown as { getVisible: () => boolean }
      expect(view.getVisible()).toBe(false)
      expect(protocol.setSurfaceBounds(parent as never, "plugin-a", { x: 700, y: 20, width: 300, height: 600 }, "host")).toBe(false)
      expect(protocol.setSurfaceBounds(parent as never, "plugin-b", { x: 600, y: 20, width: 500, height: 600 }, "host")).toBe(true)
      expect(view.getVisible()).toBe(true)
    } finally {
      protocol.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("uses bounded fallback bounds and does not reload unchanged UI during resize", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-protocol-fallback-"))
    const states: Array<{ requestedVisible: boolean; visible: boolean }> = []
    const protocol = new CanvasPluginProtocol({
      partition: "canvas-plugin-protocol-fallback",
      preloadPath: "/tmp/plugin-ui-preload.js",
      onViewState: (_parent, state) => states.push({ requestedVisible: state.requestedVisible, visible: state.visible })
    })
    try {
      protocol.register("fallback.plugin", root)
      const parent = new electronMocks.FakeBrowserWindow()
      await protocol.openView(parent as never, "fallback.plugin", "__inline.html", { x: 840, y: 10, width: 360, height: 700 }, { inlineHtml: "<html>fallback</html>" })
      const view = protocol.getView("fallback.plugin", parent as never) as unknown as { getVisible: () => boolean; bounds: unknown; webContents: { lastUrl: string } }
      expect(view.getVisible()).toBe(true)
      expect(view.bounds).toEqual({ x: 840, y: 10, width: 360, height: 700 })
      const url = view.webContents.lastUrl
      expect(protocol.setViewVisibility("fallback.plugin", false, parent as never)).toBe(true)
      expect(view.getVisible()).toBe(false)
      expect(protocol.setViewVisibility("fallback.plugin", true, parent as never)).toBe(true)
      await protocol.openView(parent as never, "fallback.plugin", "__inline.html", { x: 800, y: 20, width: 400, height: 680 }, { inlineHtml: "<html>fallback</html>", requestedWidth: 400 })
      expect(view.webContents.lastUrl).toBe(url)
      expect(view.bounds).toEqual({ x: 800, y: 20, width: 400, height: 680 })
      expect(states.at(-1)).toMatchObject({ requestedVisible: true, visible: true })
      expect(protocol.setViewVisibility("fallback.plugin", false, parent as never)).toBe(true)
      expect(states.at(-1)).toMatchObject({ requestedVisible: false, visible: false })
    } finally {
      protocol.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
