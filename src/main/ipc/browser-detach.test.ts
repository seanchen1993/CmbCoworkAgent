import { afterEach, describe, expect, it, vi } from "vitest"
import type { BrowserService } from "../browser/core/browser-service"
import type { BrowserWindow, IpcMain } from "electron"

const f = vi.hoisted(() => ({
  cancel: vi.fn(async () => false),
  stop: vi.fn(async () => undefined),
  disposeConnection: vi.fn(async () => undefined),
  detach: vi.fn(() => ({ url: "" })),
  disposeAll: vi.fn(),
  attach: vi.fn(() => ({ url: "" })),
  order: [] as string[]
}))

vi.mock("../browser/record/common/browser-script-execution-service", () => ({
  cancelRecordingScriptExecutionInBuiltinBrowser: f.cancel,
  onBrowserScriptExecutionStateChange: vi.fn(),
  getBrowserScriptExecutionState: vi.fn()
}))
vi.mock("../browser/record/common/browser-connection-service", () => ({
  disposeSharedBrowserScriptExecutionConnection: f.disposeConnection
}))
vi.mock("../browser/record/script-record/script-recording-service", () => ({
  stopScriptRecording: f.stop,
  onScriptRecordingChange: vi.fn()
}))

describe("browser detach cleanup", () => {
  afterEach(async () => {
    const { localChrome } = await import("../browser/automation/local-chrome")
    await localChrome.disable()
  })

  it("stops playback and recording, disconnects CDP, then disposes the view", async () => {
    const { registerBrowserIpcHandlers } = await import("./browser")
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    f.order = []
    f.cancel.mockImplementation(async () => { f.order.push("cancel"); return true })
    f.stop.mockImplementation(async () => { f.order.push("stop") })
    f.disposeConnection.mockImplementation(async () => { f.order.push("disconnect") })
    f.detach.mockImplementation(() => { f.order.push("detach"); return { url: "" } })
    registerBrowserIpcHandlers({
      browserService: { detach: f.detach } as unknown as BrowserService,
      getMainWindow: () => null as BrowserWindow | null,
      ipcMain: {
        handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
        on: vi.fn()
      } as unknown as IpcMain
    })

    await handlers.get("browser:detach")?.()
    expect(f.order).toEqual(["cancel", "stop", "disconnect", "detach"])
  })

  it("cleans up automation on renderer unload before a new browser attaches", async () => {
    const { registerBrowserIpcHandlers } = await import("./browser")
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const listeners = new Map<string, (...args: unknown[]) => void>()
    f.order = []
    f.cancel.mockImplementation(async () => { f.order.push("cancel"); return true })
    f.stop.mockImplementation(async () => { f.order.push("stop") })
    f.disposeConnection.mockImplementation(async () => { f.order.push("disconnect") })
    f.disposeAll.mockImplementation(() => { f.order.push("disposeAll") })
    f.attach.mockImplementation(() => { f.order.push("attach"); return { url: "" } })
    registerBrowserIpcHandlers({
      browserService: { disposeAll: f.disposeAll, attach: f.attach } as unknown as BrowserService,
      getMainWindow: () => ({
        isDestroyed: () => false,
        webContents: { id: 7, isDestroyed: () => false, send: vi.fn() }
      }) as unknown as BrowserWindow,
      ipcMain: {
        handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
        on: (name: string, listener: (...args: unknown[]) => void) => listeners.set(name, listener)
      } as unknown as IpcMain
    })

    listeners.get("browser:disposeAllForRendererUnload")?.({ sender: { id: 7 } })
    await handlers.get("browser:attach")?.()
    expect(f.order).toEqual(["cancel", "stop", "disconnect", "disposeAll", "attach"])
  })

  it("blocks another thread from attaching, reading or controlling the occupied view", async () => {
    const { registerBrowserIpcHandlers } = await import("./browser")
    const { localChrome } = await import("../browser/automation/local-chrome")
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const state = { url: "https://owner.test" }
    const attach = vi.fn(() => state)
    const control = vi.fn(() => state)
    registerBrowserIpcHandlers({
      browserService: {
        attach, detach: control, getState: control, setBounds: control, setViewport: control,
        goBack: control, goForward: control, reload: control, stop: control, clearConsole: control,
        setZoomFactor: control, captureScreenshot: control, navigate: control
      } as unknown as BrowserService,
      getMainWindow: () => null,
      ipcMain: {
        handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
        on: vi.fn()
      } as unknown as IpcMain
    })

    await expect(handlers.get("browser:attach")?.(null, { threadId: "A" })).resolves.toBe(state)
    expect(localChrome.route("B")).toBe("chrome")
    await localChrome.run("B", "browser_close", {})
    expect(localChrome.status("B")).toBe("builtin-busy")

    const occupied = /内置浏览器被占用/
    await expect(handlers.get("browser:attach")?.(null, {
      threadId: "B", workspacePath: "/wrong-workspace", viewportId: "wrong-panel"
    })).rejects.toThrow(occupied)
    await expect(handlers.get("browser:attach")?.()).rejects.toThrow(occupied)
    await expect(handlers.get("browser:detach")?.(null, "B")).rejects.toThrow(occupied)
    await expect(handlers.get("browser:navigate")?.(null, "https://other.test", { threadId: "B" }))
      .rejects.toThrow(occupied)
    for (const method of ["goBack", "goForward", "reload", "stop", "clearConsole", "getState", "captureScreenshot"]) {
      expect(() => handlers.get(`browser:${method}`)?.(null, "B")).toThrow(occupied)
    }
    expect(() => handlers.get("browser:setZoomFactor")?.(null, 1, "B")).toThrow(occupied)
    expect(() => handlers.get("browser:setViewport")?.(null, { threadId: "B" })).toThrow(occupied)
    handlers.get("browser:setBounds")?.(null, {}, true)
    expect(control).not.toHaveBeenCalled()
    expect(attach).toHaveBeenCalledOnce()

    expect(handlers.get("browser:reload")?.(null, "A")).toBe(state)
    await handlers.get("browser:detach")?.(null, "A")
    expect(localChrome.status("B")).toBe("builtin")
    await expect(handlers.get("browser:attach")?.(null, { threadId: "B" })).resolves.toBe(state)
  })

})
