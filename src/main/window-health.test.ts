import { EventEmitter } from "node:events"
import { app, type BrowserWindow } from "electron"
import { expect, it, vi } from "vitest"
import { monitorMainWindow } from "./window-health"

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return { app: Object.assign(new EventEmitter(), { getAppMetrics: vi.fn(() => []) }) }
})

it("tracks only the top frame, pauses when hidden and releases GPU and timer observers", () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const info = vi.spyOn(console, "info").mockImplementation(() => {})
  const mainFrame = {}
  const ipc = new EventEmitter()
  const contents = Object.assign(new EventEmitter(), {
    ipc,
    mainFrame,
    isDestroyed: () => false,
    getOSProcessId: () => 123
  })
  let visible = false
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    isVisible: () => visible,
    isDestroyed: () => false,
    isMinimized: () => false
  })
  try {
    monitorMainWindow(window as unknown as BrowserWindow)
    vi.advanceTimersByTime(60_000)
    expect(warn).not.toHaveBeenCalled()
    visible = true
    window.emit("show")
    vi.advanceTimersByTime(10_000)
    ipc.emit("diagnostics:heartbeat", { senderFrame: mainFrame })
    vi.advanceTimersByTime(15_000)
    ipc.emit("diagnostics:heartbeat", { senderFrame: {} })
    expect(warn).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10_000)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("[WindowHealth] heartbeat missing", {
      seen: true,
      gapMs: 20000
    })
    ipc.emit("diagnostics:heartbeat", { senderFrame: mainFrame })
    expect(info).toHaveBeenCalledWith("[WindowHealth] heartbeat resumed", { gapMs: 25000 })
    app.emit("child-process-gone", {}, { type: "GPU", reason: "crashed", exitCode: 1 })
    expect(warn).toHaveBeenCalledWith("[WindowHealth] GPU exited", {
      reason: "crashed",
      exitCode: 1
    })
    window.emit("closed")
    expect(app.listenerCount("child-process-gone")).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
