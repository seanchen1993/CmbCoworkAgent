import { describe, expect, it, vi } from "vitest"

const electronMocks = vi.hoisted(() => {
  const workers: Array<{ on: (event: string, listener: (...args: any[]) => void) => void; emit: (event: string, ...args: any[]) => void; postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> }> = []
  const ports: Array<{ closed: boolean; start: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; on: (event: string, listener: (...args: any[]) => void) => void }> = []
  class FakePort {
    closed = false
    private listeners = new Map<string, Array<(...args: any[]) => void>>()
    start = vi.fn()
    close = vi.fn(() => { this.closed = true })
    on(event: string, listener: (...args: any[]) => void): void { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]) }
  }
  class FakeWorker {
    private listeners = new Map<string, Array<(...args: any[]) => void>>()
    postMessage = vi.fn()
    kill = vi.fn()
    on(event: string, listener: (...args: any[]) => void): void { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]) }
    emit(event: string, ...args: any[]): void { for (const listener of this.listeners.get(event) ?? []) listener(...args) }
  }
  const fork = vi.fn(() => { const worker = new FakeWorker(); workers.push(worker); return worker })
  class MessageChannelMain {
    port1: FakePort
    port2 = {}
    constructor() { this.port1 = new FakePort(); ports.push(this.port1) }
  }
  return { workers, ports, fork, MessageChannelMain }
})

vi.mock("electron", () => ({ utilityProcess: { fork: electronMocks.fork }, MessageChannelMain: electronMocks.MessageChannelMain }))
import { CanvasPluginRuntime, resolveCanvasPluginWorkerEntry } from "./plugin-runtime"
import { CanvasPluginRegistry } from "./plugin-registry"
import { CanvasPluginPackageStore } from "./plugin-package-store"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CanvasPluginRecord } from "../../../../shared/design-canvas-plugin"

describe("CanvasPluginRuntime", () => {
  it("keeps development worker paths unchanged", () => {
    const candidate = "/repo/out/main/design-canvas-plugin-worker.js"
    expect(resolveCanvasPluginWorkerEntry(candidate, () => true)).toBe(candidate)
  })

  it("resolves a POSIX app.asar worker to the unpacked file", () => {
    const candidate = "/Applications/CMBDevClaw.app/Contents/Resources/app.asar/out/main/design-canvas-plugin-worker.js"
    expect(resolveCanvasPluginWorkerEntry(candidate, (filePath) => filePath.includes("app.asar.unpacked"))).toBe(
      "/Applications/CMBDevClaw.app/Contents/Resources/app.asar.unpacked/out/main/design-canvas-plugin-worker.js"
    )
  })

  it("resolves a Windows app.asar worker to the unpacked file", () => {
    const candidate = "C:\\Program Files\\CMBDevClaw\\resources\\app.asar\\out\\main\\design-canvas-plugin-worker.js"
    expect(resolveCanvasPluginWorkerEntry(candidate, (filePath) => filePath.includes("app.asar.unpacked"))).toBe(
      "C:\\Program Files\\CMBDevClaw\\resources\\app.asar.unpacked\\out\\main\\design-canvas-plugin-worker.js"
    )
  })

  it("does not double-unpack an already unpacked path", () => {
    const candidate = "/Applications/CMBDevClaw.app/Contents/Resources/app.asar.unpacked/out/main/design-canvas-plugin-worker.js"
    expect(resolveCanvasPluginWorkerEntry(candidate, () => false)).toBe(candidate)
  })

  it("fails clearly when the unpacked worker is missing", () => {
    const candidate = "/Applications/CMBDevClaw.app/Contents/Resources/app.asar/out/main/design-canvas-plugin-worker.js"
    expect(() => resolveCanvasPluginWorkerEntry(candidate, () => false)).toThrow(/app\.asar\.unpacked/)
  })

  it("preserves an explicit workerEntry override", () => {
    const explicit = "/tmp/worker.js"
    expect(resolveCanvasPluginWorkerEntry(explicit, () => false)).toBe(explicit)
  })

  it("enforces request limits before a worker is started", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-runtime-"))
    try {
      const registry = new CanvasPluginRegistry(root, new CanvasPluginPackageStore(root))
      const runtime = new CanvasPluginRuntime(registry)
      const plugin = { id: "com.example.runtime" } as CanvasPluginRecord
      return expect(runtime.request(plugin, "figma", "createRectangle", [])).rejects.toThrow("PLUGIN_NOT_FOUND")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("ignores a stale worker exit after a restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-runtime-race-"))
    try {
      const registry = {
        get: vi.fn(() => plugin),
        setStatus: vi.fn(),
        appendLog: vi.fn()
      }
      const plugin = { id: "com.example.race", enabled: true, source: "installed", rootDir: root, manifest: { main: "main.js" } } as unknown as CanvasPluginRecord
      const runtime = new CanvasPluginRuntime(registry as never, { workerEntry: "/tmp/design-canvas-plugin-worker.js" })
      await runtime.start(plugin, "session-1", "epoch-1", 0)
      const oldWorker = electronMocks.workers[0]
      await runtime.stop(plugin.id)
      await runtime.start(plugin, "session-2", "epoch-2", 1)
      const newWorker = electronMocks.workers[1]
      const newPort = electronMocks.ports[1]

      oldWorker.emit("exit", 1)
      expect(newPort.closed).toBe(false)
      newWorker.emit("message", {
        protocol: "cmb.canvas-plugin",
        version: 1,
        sessionId: "session-2",
        editorEpoch: "epoch-2",
        incarnation: 1,
        seq: 1,
        payload: { type: "ready" }
      })
      expect(registry.setStatus).toHaveBeenLastCalledWith(plugin.id, "running")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

