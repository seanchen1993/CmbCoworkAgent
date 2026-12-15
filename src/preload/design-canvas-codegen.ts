import { contextBridge, ipcRenderer } from "electron"
import {
  CANVAS_CODEGEN,
  type CanvasCodegenBridge,
  type CanvasCodegenRequest
} from "../shared/design-canvas-codegen-ipc"

contextBridge.exposeInMainWorld("canvasCodegen", {
  run(epoch, task) {
    if (!/^[a-f0-9-]{36}$/.test(epoch)) return
    ipcRenderer.once(CANVAS_CODEGEN.request, async (_event, request: CanvasCodegenRequest) => {
      const envelope = { epoch, jobId: request.jobId, sequence: 1 }
      try {
        const result = await task(request, (key, offset) =>
          ipcRenderer.invoke(CANVAS_CODEGEN.image + ":" + epoch, { ...envelope, key, offset })
        )
        ipcRenderer.send(CANVAS_CODEGEN.result, { ...envelope, result })
      } catch (error) {
        ipcRenderer.send(CANVAS_CODEGEN.result, { ...envelope, error: String(error) })
      }
    })
    ipcRenderer.send(CANVAS_CODEGEN.ready, { epoch })
  }
} satisfies CanvasCodegenBridge)
