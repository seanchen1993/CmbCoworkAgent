import { contextBridge, ipcRenderer } from "electron"
import { CANVAS_DECODER_CHANNELS, type CanvasDecoderRequest } from "../shared/design-canvas-decoder-ipc"
import { CANVAS_DOM_COMPILER, type CanvasDomCompilerRequest, type CanvasDomCompilerResult } from "../shared/design-canvas-dom-ipc"
import type { CanvasDecodeResult } from "../shared/design-canvas"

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

function normalizeDecoderRequest(request: CanvasDecoderRequest): CanvasDecoderRequest {
  if (request.kind === "fig") return { ...request, bytes: Uint8Array.from(request.bytes) }
  return request.images
    ? { ...request, images: cloneCanvasBinaryImages(request.images) }
    : request
}

function normalizeCompilerRequest(request: CanvasDomCompilerRequest): CanvasDomCompilerRequest {
  if (request.type === "compile") return request
  if (request.type === "merge") {
    return {
      ...request,
      targetImages: cloneCanvasBinaryImages(request.targetImages),
      imported: {
        ...request.imported,
        images: cloneCanvasBinaryImages(request.imported.images)
      }
    }
  }
  return {
    ...request,
    targetImages: cloneCanvasBinaryImages(request.targetImages),
    imported: {
      ...request.imported,
      images: cloneCanvasBinaryImages(request.imported.images)
    }
  }
}

function normalizeDecoderResult(result: CanvasDecodeResult): CanvasDecodeResult {
  return {
    ...result,
    ...(result.images ? { images: cloneCanvasBinaryImages(result.images) } : {})
  }
}

contextBridge.exposeInMainWorld("canvasDecoder", {
  run(epoch: string, decode: (request: CanvasDecoderRequest) => Promise<CanvasDecodeResult>) {
    ipcRenderer.once(CANVAS_DECODER_CHANNELS.decode, async (_event, request: CanvasDecoderRequest) => {
      try {
        const result = await decode(normalizeDecoderRequest(request))
        ipcRenderer.send(CANVAS_DECODER_CHANNELS.result, { epoch, result: normalizeDecoderResult(result) })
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
        const result = await compile(normalizeCompilerRequest(request))
        ipcRenderer.send(CANVAS_DOM_COMPILER.result, {
          epoch,
          result: { ...result, images: cloneCanvasBinaryImages(result.images) }
        })
      } catch (error) {
        ipcRenderer.send(CANVAS_DOM_COMPILER.result, { epoch, error: String(error) })
      }
    })
    ipcRenderer.send(CANVAS_DOM_COMPILER.ready, { epoch })
  }
})
