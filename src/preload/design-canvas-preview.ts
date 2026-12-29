import { contextBridge, ipcRenderer } from "electron"
import { CANVAS_PREVIEW } from "../shared/design-canvas-preview-ipc"
import type { CanvasInteractivePreviewRequest } from "../shared/design-canvas-preview-ipc"

let activeEpoch = ""

contextBridge.exposeInMainWorld("canvasPreview", {
  run(epoch: string, task: (request: CanvasInteractivePreviewRequest) => Promise<unknown>) {
    if (!/^[a-f0-9-]{36}$/.test(epoch)) return
    activeEpoch = epoch
    ipcRenderer.once(CANVAS_PREVIEW.request, async (_event, request: CanvasInteractivePreviewRequest) => {
      try {
        const result = await task(request)
        ipcRenderer.send(CANVAS_PREVIEW.result, { epoch, result })
      } catch (error) {
        ipcRenderer.send(CANVAS_PREVIEW.result, { epoch, error: String(error) })
      }
    })
    ipcRenderer.send(CANVAS_PREVIEW.ready, { epoch })
  },
  requestFont(family: string, style: string) {
    if (!/^[a-f0-9-]{36}$/.test(activeEpoch) || typeof family !== "string" || typeof style !== "string")
      return Promise.resolve({ status: "invalid" })
    return ipcRenderer.invoke(`${CANVAS_PREVIEW.fontRequest}:${activeEpoch}`, { family, style })
  }
})
