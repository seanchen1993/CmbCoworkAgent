import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

const electronMocks = vi.hoisted(() => {
  type Listener = (...args: any[]) => void
  class FakeEmitter {
    private listeners = new Map<string, Listener[]>()
    on(event: string, listener: Listener): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
      return this
    }
    once(event: string, listener: Listener): this {
      const wrapped = (...args: any[]) => {
        this.removeListener(event, wrapped)
        listener(...args)
      }
      return this.on(event, wrapped)
    }
    removeListener(event: string, listener: Listener): this {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener))
      return this
    }
    emit(event: string, ...args: any[]): boolean {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args)
      return true
    }
  }
  class FakeWebContents extends FakeEmitter {
    destroyed = false
    lastUrl = ""
    loadURL = vi.fn(async (url: string) => { this.lastUrl = url })
    isDestroyed = () => this.destroyed
    close = vi.fn(() => { this.destroyed = true })
    setWindowOpenHandler = vi.fn()
    send = vi.fn()
  }
  class FakeWebContentsView {
    webContents = new FakeWebContents()
    setBounds = vi.fn()
    setVisible = vi.fn()
  }
  class FakeBrowserWindow extends FakeEmitter {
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
})
