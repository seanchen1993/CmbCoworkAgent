import { contextBridge, ipcRenderer } from "electron"
import { DESIGN_CANVAS_CHANNELS } from "../shared/design-canvas-editor-ipc"
import { DESIGN_CANVAS_HOST, DESIGN_CANVAS_SCHEME, type CanvasFontResult, type DesignCanvasBridge } from "../shared/design-canvas"
import { isCanvasEditorThemeUpdate } from "../shared/design-canvas-theme"

const fontRequests = new Map<string, {
  epoch: string
  timer: ReturnType<typeof setTimeout>
  resolve: (result: CanvasFontResult) => void
}>()

const bridge: DesignCanvasBridge = {
  change: (payload) => ipcRenderer.send(DESIGN_CANVAS_CHANNELS.change, payload),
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
      listener(request)
    ipcRenderer.on(DESIGN_CANVAS_CHANNELS.command, receive)
    return () => ipcRenderer.removeListener(DESIGN_CANVAS_CHANNELS.command, receive)
  },
  sendResult: (response) => ipcRenderer.send(DESIGN_CANVAS_CHANNELS.result, response),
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
