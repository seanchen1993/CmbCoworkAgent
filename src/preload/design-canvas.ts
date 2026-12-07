import { contextBridge, ipcRenderer } from "electron"
import { DESIGN_CANVAS_CHANNELS } from "../shared/design-canvas-editor-ipc"
import type { DesignCanvasBridge } from "../shared/design-canvas"

const bridge: DesignCanvasBridge = {
  change: (payload) => ipcRenderer.send(DESIGN_CANVAS_CHANNELS.change, payload),
  requestFonts: (editorEpoch, family, style) =>
    new Promise((resolve) => {
      const requestId = globalThis.crypto.randomUUID()
      const receive = (
        _event: Electron.IpcRendererEvent,
        epoch: string,
        id: string,
        result: Parameters<typeof resolve>[0]
      ) => {
        if (id !== requestId || epoch !== editorEpoch) return
        clearTimeout(timer)
        ipcRenderer.removeListener(DESIGN_CANVAS_CHANNELS.fontResult, receive)
        resolve(result)
      }
      const timer = setTimeout(() => {
        ipcRenderer.removeListener(DESIGN_CANVAS_CHANNELS.fontResult, receive)
        resolve({ bytes: null })
      }, 5000)
      ipcRenderer.on(DESIGN_CANVAS_CHANNELS.fontResult, receive)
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
contextBridge.exposeInMainWorld(
  "designCanvasBridge",
  new URL(location.href).searchParams.has("managed")
    ? bridge
    : { cancel, onCommand, ready, sendResult }
)
