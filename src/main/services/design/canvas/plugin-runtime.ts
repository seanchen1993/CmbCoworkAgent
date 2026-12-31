import { MessageChannelMain, utilityProcess, type MessagePortMain, type UtilityProcess } from "electron"
import { existsSync } from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import type { CanvasPluginRecord } from "../../../../shared/design-canvas-plugin"
import { CanvasPluginRegistry } from "./plugin-registry"

const MAX_MESSAGE_BYTES = 1024 * 1024
const MAX_CONCURRENT_REQUESTS = 16
const MAX_RSS_BYTES = 256 * 1024 * 1024

export function resolveCanvasPluginWorkerEntry(
  candidate: string,
  exists: (filePath: string) => boolean = existsSync
): string {
  const unpacked = candidate.replace(/([\\/])app\.asar(?=[\\/])/, "$1app.asar.unpacked")
  if (unpacked === candidate) return candidate
  if (!exists(unpacked)) {
    throw new Error(`Canvas plugin worker is missing from app.asar.unpacked: ${unpacked}`)
  }
  return unpacked
}

export interface CanvasPluginRuntimeOptions {
  workerEntry?: string
  timeoutMs?: number
}

export class CanvasPluginRuntime extends EventEmitter {
  private worker: UtilityProcess | undefined
  private port: MessagePortMain | undefined
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private sequence = 0
  private outboundSeq = 0
  private inboundSeq = 0
  private sessionId = ""
  private editorEpoch = ""
  private incarnation = 0
  private activePluginId: string | undefined
  private readonly seenInboundRequestIds = new Set<number>()

  get pluginId(): string | undefined { return this.activePluginId }

  constructor(
    private readonly registry: CanvasPluginRegistry,
    private readonly options: CanvasPluginRuntimeOptions = {}
  ) { super() }

  async start(plugin: CanvasPluginRecord, sessionId: string, editorEpoch: string, incarnation: number): Promise<void> {
    if (this.worker) return
    if (!plugin.enabled) throw new Error("PLUGIN_DISABLED")
    this.activePluginId = plugin.id
    this.sessionId = sessionId
    this.editorEpoch = editorEpoch
    this.incarnation = incarnation
    this.outboundSeq = 0
    this.inboundSeq = 0
    this.seenInboundRequestIds.clear()
    const entry = this.options.workerEntry ?? resolveCanvasPluginWorkerEntry(path.join(__dirname, "design-canvas-plugin-worker.js"))
    const worker = utilityProcess.fork(entry, [
      `--main=${path.join(plugin.rootDir, plugin.manifest.main)}`,
      `--plugin-id=${plugin.id}`,
      `--session-id=${sessionId}`,
      `--editor-epoch=${editorEpoch}`,
      `--incarnation=${incarnation}`
    ], { serviceName: `canvas-plugin:${plugin.id}` })
    const channel = new MessageChannelMain()
    const port = channel.port1
    this.worker = worker
    this.port = port
    port.start()
    port.on("message", (event: any) => {
      if (this.worker !== worker || this.port !== port) return
      this.handleMessage(plugin, event?.data ?? event)
    })
    this.worker.postMessage({ type: "handshake", protocol: "cmb.canvas-plugin", version: 1, sessionId, nonce: `${Date.now()}-${Math.random()}`, editorEpoch, incarnation }, [channel.port2])
    // Keep the worker message listener for bootstrap/crash diagnostics sent before the port is ready.
    worker.on("message", (message) => {
      if (this.worker !== worker) return
      this.handleMessage(plugin, message?.data ?? message)
    })
    worker.on("exit", (code) => {
      if (this.worker !== worker) return
      this.worker = undefined
      if (this.port === port) {
        port.close()
        this.port = undefined
      }
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error("PLUGIN_CRASHED"))
      }
      this.pending.clear()
      if (code !== 0) {
        this.registry.setStatus(plugin.id, "crashed", { message: `退出码 ${code ?? "null"}`.trim(), at: new Date().toISOString() })
      } else if (this.registry.get(plugin.id)?.status === "running") {
        this.registry.setStatus(plugin.id, plugin.source === "dev_link" ? "dev_linked" : "installed_enabled")
      }
      this.emit("exit", { code })
    })
    this.registry.setStatus(plugin.id, "running")
  }

  async stop(pluginId: string): Promise<void> {
    const worker = this.worker
    const port = this.port
    if (!worker) return
    try { this.sendFrame({ type: "event", value: { type: "close" } }, "event") } catch { /* process may already be gone */ }
    await new Promise((resolve) => setTimeout(resolve, 50))
    if (this.worker !== worker) return
    worker.kill()
    this.worker = undefined
    if (this.port === port) {
      port?.close()
      this.port = undefined
    }
    const plugin = this.registry.get(pluginId)
    if (plugin) this.registry.setStatus(pluginId, plugin.source === "dev_link" ? "dev_linked" : "installed_enabled")
  }

  async restart(plugin: CanvasPluginRecord, sessionId: string, editorEpoch: string, incarnation: number): Promise<void> {
    await this.stop(plugin.id)
    await this.start(plugin, sessionId, editorEpoch, incarnation)
  }

  request(plugin: CanvasPluginRecord, pathName: string, method: string, values: unknown[]): Promise<unknown> {
    if (!this.worker) return Promise.reject(new Error("PLUGIN_NOT_FOUND"))
    if (!this.registry.get(plugin.id)) return Promise.reject(new Error("PLUGIN_NOT_FOUND"))
    if (this.pending.size >= MAX_CONCURRENT_REQUESTS) return Promise.reject(new Error("BUSY"))
    const payload = JSON.stringify(values)
    if (Buffer.byteLength(payload) > MAX_MESSAGE_BYTES) return Promise.reject(new Error("QUOTA_EXCEEDED"))
    const requestId = `${++this.sequence}`
    const timeoutMs = this.options.timeoutMs ?? 10_000
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error("TIMEOUT"))
      }, timeoutMs)
      this.pending.set(requestId, { resolve, reject, timer })
      this.sendFrame({ type: "request", id: Number(requestId), path: pathName, method, values }, "rpc", requestId)
    })
  }

  reply(requestId: number, value?: unknown, error?: string): void {
    if (!this.worker) return
    try { this.sendFrame({ type: "reply", id: requestId, value, error }, "reply", String(requestId)) }
    catch { /* child may have exited */ }
  }

  private handleMessage(plugin: CanvasPluginRecord, message: any): void {
    if (!message || typeof message !== "object") return
    if (message.protocol === "cmb.canvas-plugin") {
      if (message.version !== 1 || message.sessionId !== this.sessionId || message.editorEpoch !== this.editorEpoch || message.incarnation !== this.incarnation || typeof message.seq !== "number" || message.seq <= this.inboundSeq) {
        this.emit("crash", { message: "INVALID_MESSAGE" })
        return
      }
      this.inboundSeq = message.seq
      message = message.payload
    }
    if (message.type === "sdk" && typeof message.id === "number") {
      if (this.seenInboundRequestIds.has(message.id)) return
      this.seenInboundRequestIds.add(message.id)
      this.emit("sdk", { plugin, id: message.id, path: message.path, method: message.method, values: message.values, editorEpoch: this.editorEpoch, incarnation: this.incarnation })
      return
    }
    if (message.type === "network" && typeof message.id === "number") {
      if (this.seenInboundRequestIds.has(message.id)) return
      this.seenInboundRequestIds.add(message.id)
      this.emit("network", { plugin, id: message.id, request: message.request })
      return
    }
    if (message.type === "log") {
      const level = message.level === "error" ? "error" : message.level === "warn" ? "warn" : "info"
      this.registry.appendLog(plugin.id, level, (message.values ?? []).map(String).join(" "))
      return
    }
    if (message.type === "crash") {
      this.registry.setStatus(plugin.id, "crashed", { message: String(message.message), stack: message.stack, at: new Date().toISOString() })
      this.emit("crash", message)
      return
    }
    if (message.type === "ready") this.emit("ready", plugin)
    if (message.type === "ui") this.emit("ui", { pluginId: plugin.id, value: message.value })
    if (message.type === "memory" && Number(message.rss) > MAX_RSS_BYTES) {
      this.registry.setStatus(plugin.id, "crashed", { message: "插件超出内存限制", at: new Date().toISOString() })
      this.worker?.kill()
    }
  }

  sendUiEvent(value: unknown): void {
    try { this.sendFrame({ type: "event", value: { type: "message", value } }, "event") }
    catch { /* child may have exited */ }
  }

  sendPluginEvent(value: unknown): void {
    try { this.sendFrame({ type: "event", value }, "event") }
    catch { /* child may have exited */ }
  }

  private sendFrame(payload: unknown, kind: "rpc" | "event" | "reply", requestId?: string): void {
    const frame = {
      protocol: "cmb.canvas-plugin",
      version: 1,
      kind,
      channel: "plugin",
      pluginId: this.activePluginId ?? "",
      sessionId: this.sessionId,
      editorEpoch: this.editorEpoch,
      incarnation: this.incarnation,
      seq: ++this.outboundSeq,
      ...(requestId ? { requestId } : {}),
      payload
    }
    if (this.port) this.port.postMessage(frame)
    else this.worker?.postMessage(payload)
  }
}
