import { EventEmitter } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CANVAS_CODEGEN } from "../../../../shared/design-canvas-codegen-ipc"
import { canvasHash, type PinnedCodegenSnapshot } from "./document-store"
import { runCodegenExporter } from "./codegen-exporter-host"

type Receiver = (...args: unknown[]) => unknown
const runtime = vi.hoisted(() => ({
  window: vi.fn(),
  dispose: vi.fn(),
  events: new Map<string, Receiver>(),
  handlers: new Map<string, Receiver>(),
  external: [] as string[]
}))
vi.mock("electron", () => ({
  BrowserWindow: class {
    constructor() {
      return runtime.window()
    }
  },
  ipcMain: {
    on: (channel: string, listener: Receiver) => runtime.events.set(channel, listener),
    removeListener: (channel: string) => runtime.events.delete(channel),
    handle: (channel: string, listener: Receiver) => runtime.handlers.set(channel, listener),
    removeHandler: (channel: string) => runtime.handlers.delete(channel)
  }
}))
vi.mock("./editor-protocol", () => ({
  installCanvasEditorProtocol: () => ({
    session: {},
    attemptedExternalUrls: runtime.external,
    dispose: runtime.dispose
  })
}))

let pin: PinnedCodegenSnapshot
beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "codegen-export-host-"))
  const revision = JSON.stringify({ scene: { graph: {}, revision: 1, pageId: "page" } })
  await writeFile(join(directory, "revision.json"), revision)
  pin = {
    directory,
    images: {},
    source: {
      sessionId: "session",
      revision: 1,
      pageId: "page",
      nodeIds: ["node"],
      snapshotSha256: canvasHash(revision)
    }
  }
  runtime.external.length = 0
  vi.clearAllMocks()
})
afterEach(async () => {
  await rm(pin.directory, { recursive: true, force: true })
})

function mockExporter() {
  const loaded = Promise.withResolvers<string>()
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "" },
    send: vi.fn(),
    loadURL: vi.fn(async (url: string) => {
      contents.mainFrame.url = url
      loaded.resolve(url)
    }),
    setWindowOpenHandler: vi.fn(),
    isDestroyed: () => false
  })
  const window = { webContents: contents, isDestroyed: () => false, destroy: vi.fn() }
  runtime.window.mockReturnValue(window)
  return { contents, window, loaded: loaded.promise }
}

it("validates sender, frame, epoch, sequence, job, and exact pinned scope", async () => {
  const { contents, window, loaded } = mockExporter()
  const pending = runCodegenExporter(pin, { jobId: "test" }, new AbortController().signal)
  const epoch = new URL(await loaded).searchParams.get("epoch")
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const ready = runtime.events.get(CANVAS_CODEGEN.ready)!
  ready({ ...event, senderFrame: { url: contents.mainFrame.url } }, { epoch })
  ready(event, { epoch: "old-epoch" })
  expect(contents.send).not.toHaveBeenCalled()
  ready(event, { epoch })
  ready(event, { epoch })
  expect(contents.send).toHaveBeenCalledOnce()
  const result = runtime.events.get(CANVAS_CODEGEN.result)!
  const output = {
    summary: { source: pin.source, pageName: "Page", diagnostics: [] },
    nodes: [],
    components: [],
    tokens: [],
    assets: []
  }
  result(event, { epoch, jobId: "other", sequence: 1, result: output })
  result(event, { epoch, jobId: "test", sequence: 2, result: output })
  result(event, { epoch, jobId: "test", sequence: 1, result: output })
  expect(await pending).toMatchObject(output)
  expect(runtime.handlers.size).toBe(0)
  expect(runtime.events.size).toBe(0)
  expect(window.destroy).toHaveBeenCalledOnce()
  expect(runtime.dispose).toHaveBeenCalledOnce()
})

it("aborts an in-flight exporter and releases all listeners", async () => {
  const { window, loaded } = mockExporter()
  const controller = new AbortController()
  const pending = runCodegenExporter(pin, { jobId: "test" }, controller.signal)
  await loaded
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  expect(window.destroy).toHaveBeenCalledOnce()
  expect(runtime.handlers.size).toBe(0)
  expect(runtime.events.size).toBe(0)
})
