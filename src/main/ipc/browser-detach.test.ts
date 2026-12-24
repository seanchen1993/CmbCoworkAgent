import { describe, expect, it, vi } from "vitest"
import type { BrowserService } from "../browser/core/browser-service"
import type { BrowserWindow, IpcMain } from "electron"

const f = vi.hoisted(() => ({
  cancel: vi.fn(async () => false),
  stop: vi.fn(async () => undefined),
  disposeConnection: vi.fn(async () => undefined),
  releaseMcpSession: vi.fn(async () => undefined),
  closeSession: vi.fn(),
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
vi.mock("../mcp/capability-service", () => ({
  releaseGlobalBrowserMcpSession: f.releaseMcpSession
}))
vi.mock("../browser/record/script-record/script-recording-service", () => ({
  stopScriptRecording: f.stop,
  getScriptRecording: () => ({ status: "recording" }),
  onScriptRecordingChange: vi.fn()
}))

describe("browser detach cleanup", () => {
  it("releases only the closed task's MCP client after its page closes", async () => {
    const { registerBrowserIpcHandlers } = await import("./browser")
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    f.order = []
    f.cancel.mockImplementation(async () => { f.order.push("cancel"); return false })
    f.closeSession.mockImplementation(() => { f.order.push("close") })
    f.releaseMcpSession.mockImplementation(async () => { f.order.push("release") })
    f.disposeConnection.mockImplementation(async () => { f.order.push("disconnect") })
    registerBrowserIpcHandlers({
      browserService: {
        closeSession: f.closeSession,
        getSessionList: () => [],
        withSessionOperation: (_id: string, operation: () => Promise<unknown>) => operation()
      } as unknown as BrowserService,
      getMainWindow: () => null,
      ipcMain: {
        handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
        on: vi.fn()
      } as unknown as IpcMain
    })
    await handlers.get("browser:closeSession")?.(undefined, "thread-a")
    expect(f.closeSession).toHaveBeenCalledWith("thread-a")
    expect(f.releaseMcpSession).toHaveBeenCalledWith("thread-a")
    expect(f.order).toEqual(["cancel", "close", "release", "disconnect"])
  })

  it("stops automation owned by the detached session before disposing its view", async () => {
    const { registerBrowserIpcHandlers } = await import("./browser")
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    f.order = []
    f.cancel.mockImplementation(async () => { f.order.push("cancel"); return true })
    f.stop.mockImplementation(async () => { f.order.push("stop") })
    f.disposeConnection.mockImplementation(async () => { f.order.push("disconnect") })
    f.detach.mockImplementation(() => { f.order.push("detach"); return { url: "" } })
    registerBrowserIpcHandlers({
      browserService: {
        forSession: () => ({ detach: f.detach }),
        getSessionList: () => [],
        withSessionOperation: (_id: string, operation: () => Promise<unknown>) => operation()
      } as unknown as BrowserService,
      getMainWindow: () => null as BrowserWindow | null,
      ipcMain: {
        handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
        on: vi.fn()
      } as unknown as IpcMain
    })

    await handlers.get("browser:detach")?.()
    expect(f.order).toEqual(["cancel", "stop", "detach", "disconnect"])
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
      browserService: { disposeAll: f.disposeAll,
        forSession: () => ({ attach: f.attach }),
        withSessionOperation: (_id: string, operation: () => Promise<unknown>) => operation()
      } as unknown as BrowserService,
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }) as BrowserWindow,
      ipcMain: {
        handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
        on: (name: string, listener: (...args: unknown[]) => void) => listeners.set(name, listener)
      } as unknown as IpcMain
    })

    listeners.get("browser:disposeAllForRendererUnload")?.({ sender: { id: 7 } })
    await handlers.get("browser:attach")?.()
    expect(f.order).toEqual(["cancel", "stop", "disconnect", "disposeAll", "attach"])
  })

})
