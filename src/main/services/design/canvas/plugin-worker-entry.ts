import fs from "node:fs"
import vm from "node:vm"
import { randomUUID } from "node:crypto"

type ParentPort = {
  postMessage: (message: unknown) => void
  on: (event: "message", listener: (message: any) => void) => void
  start?: () => void
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort
if (!parentPort) throw new Error("Canvas plugin worker requires Electron utilityProcess")

type Transport = ParentPort
let transport: Transport | undefined
let transportReady = false
let outboundSeq = 0
let inboundSeq = 0
let handshakeNonce = ""
const queuedMessages: unknown[] = []

const args = new Map(process.argv.slice(2).map((value) => {
  const [key, ...rest] = value.split("=")
  return [key.replace(/^--/, ""), rest.join("=")]
}))
const mainPath = args.get("main")
if (!mainPath) throw new Error("Missing plugin main entry")

let requestSequence = 0
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
const seenReplies = new Set<number>()
const memoryReport = setInterval(() => sendPayload({ type: "memory", rss: process.memoryUsage().rss }), 1000)

function sendPayload(payload: unknown, kind: "rpc" | "event" | "reply" = "event"): void {
  const frame = {
    protocol: "cmb.canvas-plugin",
    version: 1,
    kind,
    channel: "plugin",
    pluginId: args.get("plugin-id") ?? "",
    sessionId: args.get("session-id") ?? "",
    editorEpoch: args.get("editor-epoch") ?? "",
    incarnation: Number(args.get("incarnation") ?? 0),
    seq: ++outboundSeq,
    payload
  }
  if (!transportReady || !transport) {
    queuedMessages.push(frame)
    return
  }
  transport.postMessage(frame)
}

function encode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(encode)
  if (value && typeof value === "object") {
    const handle = (value as { __canvasPluginHandle?: unknown }).__canvasPluginHandle
    if (typeof handle === "string") return { __nodeHandle: handle }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]))
  }
  return value
}

function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive)
  if (value && typeof value === "object") {
    const handle = (value as { __nodeHandle?: unknown }).__nodeHandle
    if (typeof handle === "string") return proxy(`node:${handle}`)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, revive(item)]))
  }
  return value
}

function rpc(path: string, method: string, values: unknown[]): Promise<unknown> {
  const id = ++requestSequence
  sendPayload({ type: "sdk", id, path, method, values: values.map(encode) }, "rpc")
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

function networkFetch(url: string, options?: Record<string, unknown>): Promise<unknown> {
  const id = ++requestSequence
  sendPayload({ type: "network", id, request: { url, ...(options ?? {}) } }, "rpc")
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

function proxy(path: string): any {
  return new Proxy({}, {
    get(_target, property) {
      if (property === "then") return undefined
      if (property === "toJSON") return () => ({ path })
      if (property === "__canvasPluginHandle") return path.startsWith("node:") ? path.slice(5) : undefined
      const next = `${path}.${String(property)}`
      if (property === "currentPage" || property === "selection" || property === "children" || property === "parent") return proxy(next)
      return (...values: unknown[]) => rpc(path, String(property), values).then((result) => result ?? proxy(next))
    },
    set(_target, property, value) {
      void rpc(path, "setProperty", [String(property), value]).catch(() => undefined)
      return true
    },
    deleteProperty(_target, property) {
      void rpc(path, "setProperty", [String(property), ""])
      return true
    }
  })
}

const source = fs.readFileSync(mainPath, "utf8")
const moduleValue = { exports: {} as Record<string, unknown> }
const safeConsole = {
  log: (...values: unknown[]) => sendPayload({ type: "log", level: "info", values }),
  warn: (...values: unknown[]) => sendPayload({ type: "log", level: "warn", values }),
  error: (...values: unknown[]) => sendPayload({ type: "log", level: "error", values })
}
const context = vm.createContext({
  console: safeConsole,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  crypto: { randomUUID },
  module: moduleValue,
  exports: moduleValue.exports,
  figma: proxy("figma"),
  pixso: proxy("pixso"),
  board: proxy("board")
  ,
  ui: {
    postMessage: (value: unknown) => sendPayload({ type: "ui", value: encode(value) })
  },
  fetch: networkFetch
})

try {
  vm.runInContext(`(function(module, exports) {\n${source}\n})(module, exports)`, context, { timeout: 3_000, filename: mainPath })
  sendPayload({ type: "ready" })
} catch (error) {
  sendPayload({ type: "crash", message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined })
}

async function handlePayload(message: any): Promise<void> {
  if (!message || typeof message !== "object") return
  if (message.type === "reply" && typeof message.id === "number") {
    if (seenReplies.has(message.id)) return
    seenReplies.add(message.id)
    const pendingRequest = pending.get(message.id)
    if (!pendingRequest) return
    pending.delete(message.id)
    if (message.error) pendingRequest.reject(new Error(message.error))
    else pendingRequest.resolve(revive(message.value))
    return
  }
  if (message.type === "event") {
    try {
      const handler = (moduleValue.exports as { onEvent?: (event: unknown) => unknown }).onEvent
      if (handler) {
        let timeout: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.resolve(handler(message.value)),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("TIMEOUT")), 10_000) })
        ]).finally(() => { if (timeout) clearTimeout(timeout) })
      }
      if (message.value?.type === "close") clearInterval(memoryReport)
    } catch (error) {
      sendPayload({ type: "crash", message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined })
    }
  }
}

function handleIncoming(message: any): void {
  const raw = message?.data ?? message
  if (!raw || typeof raw !== "object") return
  if (raw.type === "handshake") {
    if (transportReady || (handshakeNonce && raw.nonce === handshakeNonce) || typeof raw.sessionId !== "string" || raw.sessionId !== args.get("session-id") || typeof raw.nonce !== "string" || !raw.nonce || raw.editorEpoch !== args.get("editor-epoch") || Number(raw.incarnation) !== Number(args.get("incarnation"))) {
      sendPayload({ type: "crash", message: "INVALID_MESSAGE" })
      return
    }
    handshakeNonce = raw.nonce
    const candidate = message?.ports?.[0] ?? raw.ports?.[0]
    if (!candidate || typeof candidate.postMessage !== "function" || typeof candidate.on !== "function") {
      sendPayload({ type: "crash", message: "INVALID_MESSAGE" })
      return
    }
    transport = candidate as Transport
    transportReady = true
    transport.start?.()
    transport.on("message", (event: any) => handleIncoming(event))
    for (const queued of queuedMessages.splice(0)) transport.postMessage(queued)
    return
  }
  if (raw.protocol !== "cmb.canvas-plugin") return
  if (!transportReady || raw.version !== 1 || raw.sessionId !== args.get("session-id") || raw.editorEpoch !== args.get("editor-epoch") || Number(raw.incarnation) !== Number(args.get("incarnation")) || typeof raw.seq !== "number" || raw.seq <= inboundSeq || (raw.requestId && typeof raw.requestId !== "string")) {
    sendPayload({ type: "crash", message: "INVALID_MESSAGE" })
    return
  }
  inboundSeq = raw.seq
  void handlePayload(raw.payload)
}

parentPort.on("message", handleIncoming)
