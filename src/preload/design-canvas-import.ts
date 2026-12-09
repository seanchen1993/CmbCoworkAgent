import { contextBridge, ipcRenderer } from "electron"
import { CANVAS_DECODER_CHANNELS, type CanvasDecoderRequest } from "../shared/design-canvas-decoder-ipc"
import { CANVAS_DOM_COMPILER, type CanvasDomCompilerRequest, type CanvasDomCompilerResult } from "../shared/design-canvas-dom-ipc"
import type { CanvasDecodeResult } from "../shared/design-canvas"

contextBridge.exposeInMainWorld("canvasDecoder", {
  run(epoch: string, decode: (request: CanvasDecoderRequest) => Promise<CanvasDecodeResult>) {
    ipcRenderer.once(CANVAS_DECODER_CHANNELS.decode, async (_event, request: CanvasDecoderRequest) => {
      try {
        const result = await decode(request)
        ipcRenderer.send(CANVAS_DECODER_CHANNELS.result, { epoch, result })
      } catch (error) {
        ipcRenderer.send(CANVAS_DECODER_CHANNELS.result, { epoch, error: String(error) })
      }
    })
    ipcRenderer.send(CANVAS_DECODER_CHANNELS.ready, { epoch })
  }
})

contextBridge.exposeInMainWorld("canvasDomCompiler", {
  run(epoch: string, compile: (request: CanvasDomCompilerRequest) => Promise<CanvasDomCompilerResult>) {
    ipcRenderer.once(CANVAS_DOM_COMPILER.request, async (_event, request: CanvasDomCompilerRequest) => {
      try {
        ipcRenderer.send(CANVAS_DOM_COMPILER.result, { epoch, result: await compile(request) })
      } catch (error) {
        ipcRenderer.send(CANVAS_DOM_COMPILER.result, { epoch, error: String(error) })
      }
    })
    ipcRenderer.send(CANVAS_DOM_COMPILER.ready, { epoch })
  }
})
