import { describe, expect, it, vi } from "vitest"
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
