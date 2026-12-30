import { contextBridge, ipcRenderer } from "electron"
import { DESIGN_CANVAS_CHANNELS } from "../shared/design-canvas-editor-ipc"
import { DESIGN_CANVAS_HOST, DESIGN_CANVAS_SCHEME, type CanvasCommandRequest, type CanvasEditorChange, type CanvasFontResult, type DesignCanvasBridge } from "../shared/design-canvas"
import { isCanvasEditorThemeUpdate } from "../shared/design-canvas-theme"

// Keep this preload entry self-contained. Electron sandboxed preloads cannot
// resolve Rollup shared chunks emitted for multiple preload entry points.
const CANVAS_PLUGIN_IPC_CHANNELS = {
  list: "canvas-plugin:list",
  start: "canvas-plugin:start",
  stop: "canvas-plugin:stop",
  restart: "canvas-plugin:restart",
  state: "canvas-plugin:state",
  openManager: "canvas-plugin:open-manager",
  modalVisibility: "canvas-plugin:modal-visibility",
  registerSurfaceHost: "canvas-plugin:register-surface-host",
  listViews: "canvas-plugin:list-views",
  setSurfaceBounds: "canvas-plugin:set-surface-bounds",
  setSurfaceVisibility: "canvas-plugin:set-surface-visibility",
  setViewVisibility: "canvas-plugin:set-view-visibility",
  disposeForCanvas: "canvas-plugin:dispose-for-canvas",
  openView: "canvas-plugin:open-view",
  closeView: "canvas-plugin:close-view",
  event: "canvas-plugin:event",
  storageGet: "canvas-plugin:client-storage-get",
  storageSet: "canvas-plugin:client-storage-set",
  storageDelete: "canvas-plugin:client-storage-delete",
  storageKeys: "canvas-plugin:client-storage-keys",
  uiOutbound: "canvas-plugin:ui-outbound"
  ,crashReport: "canvas-plugin:crash-report",
  log: "canvas-plugin:log"
} as const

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
const canvasUrl = new URL(location.href)
const canvasEpoch = canvasUrl.searchParams.get("epoch") ?? ""
let pluginIncarnation = 0

const bridge: DesignCanvasBridge = {
  change: (payload) => ipcRenderer.send(DESIGN_CANVAS_CHANNELS.change, normalizeChange(payload)),
  requestPreviewMode: (mode) => {
    if (mode !== "preview" && mode !== "editor") return
    ipcRenderer.send(DESIGN_CANVAS_CHANNELS.requestPreviewMode, { editorEpoch: canvasEpoch, mode })
  },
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
  },
  onPluginState: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload as Parameters<typeof listener>[0])
    ipcRenderer.on(CANVAS_PLUGIN_IPC_CHANNELS.state, receive)
    return () => ipcRenderer.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.state, receive)
  },
  listPlugins: () => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.list) as Promise<import("../shared/design-canvas-plugin").CanvasPluginRecord[]>,
  openPluginManager: () => ipcRenderer.send(CANVAS_PLUGIN_IPC_CHANNELS.openManager),
  startPlugin: (pluginId, command) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.start, { id: pluginId, command, editorEpoch: canvasEpoch, incarnation: pluginIncarnation }),
  stopPlugin: (pluginId) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.stop, pluginId),
  restartPlugin: (pluginId, command) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.restart, { id: pluginId, command, editorEpoch: canvasEpoch, incarnation: pluginIncarnation })
  ,
  setPluginModalVisibility: (visible) => ipcRenderer.send(CANVAS_PLUGIN_IPC_CHANNELS.modalVisibility, visible),
  emitPluginEvent: (event) => ipcRenderer.send(CANVAS_PLUGIN_IPC_CHANNELS.event, event),
  setPluginIncarnation: (incarnation) => {
    if (!Number.isSafeInteger(incarnation) || incarnation < 0) return
    pluginIncarnation = incarnation
    ipcRenderer.send(DESIGN_CANVAS_CHANNELS.pluginIncarnation, { editorEpoch: canvasEpoch, incarnation })
  },
  openPluginView: (pluginId, options) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.openView, { id: pluginId, ...options }),
  closePluginView: (pluginId) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.closeView, pluginId),
  setPluginViewVisibility: (pluginId, visible) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.setViewVisibility, { id: pluginId, visible }),
  pluginStorageGet: (pluginId, key) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageGet, { id: pluginId, key }),
  pluginStorageSet: (pluginId, key, value) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageSet, { id: pluginId, key, value }),
  pluginStorageDelete: (pluginId, key) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageDelete, { id: pluginId, key }),
  pluginStorageKeys: (pluginId) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageKeys, pluginId),
  emitPluginUiMessage: (pluginId, value) => ipcRenderer.send(CANVAS_PLUGIN_IPC_CHANNELS.uiOutbound, { pluginId, value })
  ,emitPluginLog: (pluginId, level, message) => ipcRenderer.send(CANVAS_PLUGIN_IPC_CHANNELS.log, { pluginId, level, message })
  ,emitPluginCrash: (pluginId, error) => ipcRenderer.send(CANVAS_PLUGIN_IPC_CHANNELS.crashReport, { pluginId, error })
}
const { cancel, onCommand, ready, sendResult } = bridge
const url = canvasUrl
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
