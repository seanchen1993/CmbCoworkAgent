import { contextBridge, ipcRenderer } from "electron"
import { DESIGN_CANVAS_CHANNELS } from "../shared/design-canvas-editor-ipc"
import { DESIGN_CANVAS_HOST, DESIGN_CANVAS_SCHEME, type CanvasCommandRequest, type CanvasEditorChange, type CanvasFontResult, type DesignCanvasBridge } from "../shared/design-canvas"
import { isCanvasEditorThemeUpdate } from "../shared/design-canvas-theme"

const CANVAS_MAX_ASSETS_BYTES = 256 * 1024 * 1024
const unsafeImageKeys = new Set(["__proto__", "constructor", "prototype"])

function cloneCanvasBinaryImages(
  images: Record<string, Uint8Array> | undefined,
  maxBytes = CANVAS_MAX_ASSETS_BYTES
): Record<string, Uint8Array> {
  if (images === undefined) return {}
  if (!images || typeof images !== "object" || Array.isArray(images))
    throw new Error("Invalid canvas binary images")
  const output: Record<string, Uint8Array> = {}
  let total = 0
  for (const [key, value] of Object.entries(images)) {
    if (!key || key.length > 256 || unsafeImageKeys.has(key) ||
        [...key].some(character => character.charCodeAt(0) < 0x20) ||
        !(value instanceof Uint8Array))
      throw new Error("Invalid canvas binary image")
    total += value.byteLength
    if (!Number.isSafeInteger(total) || total > maxBytes)
      throw new Error("画布资源超过大小限制")
    output[key] = Uint8Array.from(value)
  }
  return output
}

function normalizeCommand(request: CanvasCommandRequest): CanvasCommandRequest {
  const command = request.command
  if (command.type === "load_scene_json" && command.images) {
    return { ...request, command: { ...command, images: cloneCanvasBinaryImages(command.images) } }
  }
  if (command.type === "import_fig") return { ...request, command: { ...command, bytes: Uint8Array.from(command.bytes) } }
  return request
}

function normalizeChange(payload: CanvasEditorChange & { editorEpoch: string }): CanvasEditorChange & { editorEpoch: string } {
  return payload.type === "commit" && payload.images
    ? { ...payload, images: cloneCanvasBinaryImages(payload.images) }
    : payload
}

function normalizeResult(response: import("../shared/design-canvas").CanvasCommandResponse) {
  if (!response.ok || !response.value || typeof response.value !== "object" ||
      !("json" in response.value) || !("images" in response.value) || !response.value.images)
    return response
  return {
    ...response,
    value: { ...response.value, images: cloneCanvasBinaryImages(response.value.images) }
  }
}

const fontRequests = new Map<string, {
  epoch: string
  timer: ReturnType<typeof setTimeout>
  resolve: (result: CanvasFontResult) => void
}>()

const bridge: DesignCanvasBridge = {
  change: (payload) => ipcRenderer.send(DESIGN_CANVAS_CHANNELS.change, normalizeChange(payload)),
  requestFonts: (editorEpoch, family, style) =>
    new Promise<CanvasFontResult>((resolve) => {
      const requestId = globalThis.crypto.randomUUID()
      if (fontRequests.size >= 12) return resolve({ status: "retryable", reason: "busy" })
      const timer = setTimeout(() => {
        fontRequests.delete(requestId)
        resolve({ status: "retryable", reason: "timeout" })
      }, 5000)
      fontRequests.set(requestId, { epoch: editorEpoch, timer, resolve })
      ipcRenderer.send(DESIGN_CANVAS_CHANNELS.fontRequest, {
        editorEpoch,
        requestId,
        family,
        style
      })
    }),
  ready: (payload) => ipcRenderer.send(DESIGN_CANVAS_CHANNELS.ready, payload),
  onCommand: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, request: Parameters<typeof listener>[0]) =>
      listener(normalizeCommand(request))
    ipcRenderer.on(DESIGN_CANVAS_CHANNELS.command, receive)
    return () => ipcRenderer.removeListener(DESIGN_CANVAS_CHANNELS.command, receive)
  },
  sendResult: (response) => ipcRenderer.send(DESIGN_CANVAS_CHANNELS.result, normalizeResult(response)),
  cancel: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, requestId: string) => listener(requestId)
    ipcRenderer.on(DESIGN_CANVAS_CHANNELS.cancel, receive)
    return () => ipcRenderer.removeListener(DESIGN_CANVAS_CHANNELS.cancel, receive)
  }
}
const { cancel, onCommand, ready, sendResult } = bridge
const url = new URL(location.href)
const epoch = url.searchParams.get("epoch")
const managed = url.searchParams.has("managed")
if (managed) {
  ipcRenderer.on(DESIGN_CANVAS_CHANNELS.fontResult,
    (_event, epoch: string, requestId: string, result: CanvasFontResult) => {
      const pending = fontRequests.get(requestId)
      if (!pending || pending.epoch !== epoch) return
      clearTimeout(pending.timer)
      fontRequests.delete(requestId)
      pending.resolve(result)
    })
}
if (process.isMainFrame && url.protocol === DESIGN_CANVAS_SCHEME + ":" && url.host === DESIGN_CANVAS_HOST &&
  url.pathname === "/index.html" && managed && url.searchParams.get("theme") === "1" && epoch) {
  bridge.onTheme = (listener) => {
    let sequence = -1
    const receive = (_event: Electron.IpcRendererEvent, update: unknown) => {
      if (!isCanvasEditorThemeUpdate(update) || update.editorEpoch !== epoch || update.sequence <= sequence) return
      sequence = update.sequence
      listener(update)
    }
    ipcRenderer.on(DESIGN_CANVAS_CHANNELS.themeUpdate, receive)
    ipcRenderer.send(DESIGN_CANVAS_CHANNELS.themeRequest, epoch)
    return () => ipcRenderer.removeListener(DESIGN_CANVAS_CHANNELS.themeUpdate, receive)
  }
}
contextBridge.exposeInMainWorld(
  "designCanvasBridge",
  managed ? bridge : { cancel, onCommand, ready, sendResult }
)
