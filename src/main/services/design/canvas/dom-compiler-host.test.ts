import { EventEmitter } from "node:events"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  CANVAS_DOM_COMPILER,
  type CanvasDomCompilerRequest
} from "../../../../shared/design-canvas-dom-ipc"
import { runDomCompiler } from "./dom-compiler-host"

const runtime = vi.hoisted(() => ({
  createWindow: vi.fn(),
  listeners: new Map<string, (...args: unknown[]) => void>(),
  dispose: vi.fn()
}))
vi.mock("electron", () => ({
  BrowserWindow: class {
    constructor() {
      return runtime.createWindow()
    }
  },
  ipcMain: {
    on: (event: string, listener: (...args: unknown[]) => void) =>
      runtime.listeners.set(event, listener),
    removeListener: (event: string) => runtime.listeners.delete(event)
  }
}))
vi.mock("./editor-protocol", () => ({
  installCanvasEditorProtocol: () => ({
    session: {},
    attemptedExternalUrls: [],
    dispose: runtime.dispose
  })
}))

const request: CanvasDomCompilerRequest = {
  type: "compile",
  snapshot: { title: "Test", bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [] },
  assets: {}
}

function createWindow() {
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "" },
    send: vi.fn(),
    loadURL: vi.fn(async (url: string) => {
      contents.mainFrame.url = url
    }),
    setWindowOpenHandler: vi.fn(),
    isDestroyed: vi.fn(() => false)
  })
  const window = {
    webContents: contents,
    isDestroyed: contents.isDestroyed,
    destroy: vi.fn(() => {
      contents.isDestroyed.mockReturnValue(true)
      contents.emit("destroyed")
    })
  }
  runtime.createWindow.mockReturnValue(window)
  return { contents, window }
}

describe("DOM compiler IPC", () => {
  beforeEach(() => vi.clearAllMocks())

  it("accepts the preload's epoch object from the compiler main frame", async () => {
    const { contents, window } = createWindow()
    const compiling = runDomCompiler(request, new AbortController().signal)
    const epoch = new URL(contents.mainFrame.url).searchParams.get("epoch")
    const event = { sender: contents, senderFrame: contents.mainFrame }
    const ready = runtime.listeners.get(CANVAS_DOM_COMPILER.ready)!
    ready(event, undefined)
    ready(event, { epoch: "stale" })
    ready({ ...event, senderFrame: { ...contents.mainFrame } }, { epoch })
    expect(contents.send).not.toHaveBeenCalled()
    ready(event, { epoch })
    expect(contents.send).toHaveBeenCalledExactlyOnceWith(CANVAS_DOM_COMPILER.request, request)
    const result = {
      scene: { version: 1, revision: 0, pageId: "page", graph: {} },
      images: {},
      artboardId: "artboard",
      diagnostics: []
    }
    runtime.listeners.get(CANVAS_DOM_COMPILER.result)!(event, { epoch, result })
    await expect(compiling).resolves.toEqual(result)
    expect(runtime.listeners.size).toBe(0)
    expect(window.destroy).toHaveBeenCalledOnce()
    expect(runtime.dispose).toHaveBeenCalledOnce()
  })

  it("normalizes merge image requests and rejects invalid compiler image results", async () => {
    const { contents, window } = createWindow()
    const imported = { scene: { version: 1, revision: 0, pageId: "page", graph: {} }, images: { image: new Uint8Array([1]) }, artboardId: "artboard", diagnostics: [] }
    const merge = {
      type: "merge" as const,
      target: imported.scene,
      targetImages: { target: new Uint8Array([2]) },
      imported,
      commandId: "merge"
    } as CanvasDomCompilerRequest
    const compiling = runDomCompiler(merge, new AbortController().signal)
    const epoch = new URL(contents.mainFrame.url).searchParams.get("epoch")!
    const event = { sender: contents, senderFrame: contents.mainFrame }
    runtime.listeners.get(CANVAS_DOM_COMPILER.ready)!(event, { epoch })
    expect(contents.send).toHaveBeenCalledWith(CANVAS_DOM_COMPILER.request, expect.objectContaining({
      targetImages: { target: expect.any(Uint8Array) },
      imported: expect.objectContaining({ images: { image: expect.any(Uint8Array) } })
    }))
    runtime.listeners.get(CANVAS_DOM_COMPILER.result)!(event, {
      epoch,
      result: { ...imported, images: { invalid: new Uint16Array([1]) as unknown as Uint8Array } }
    })
    await expect(compiling).rejects.toThrow("Invalid canvas binary image")
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it("returns navigation errors immediately and removes its listeners", async () => {
    const { contents } = createWindow()
    contents.loadURL.mockRejectedValueOnce(new Error("load failed"))
    await expect(runDomCompiler(request, new AbortController().signal)).rejects.toThrow(
      "load failed"
    )
    expect(runtime.listeners.size).toBe(0)
    expect(runtime.dispose).toHaveBeenCalledOnce()
  })

  it("settles when the compiler web contents are destroyed", async () => {
    const { window } = createWindow()
    const compiling = runDomCompiler(request, new AbortController().signal)
    window.destroy()
    await expect(compiling).rejects.toThrow("画布编译进程已关闭")
    expect(runtime.listeners.size).toBe(0)
  })
})
