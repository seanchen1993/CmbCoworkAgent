import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { BrowserWindow, ipcMain, type IpcMainEvent } from "electron"
import { DESIGN_CANVAS_ORIGIN, type CanvasDecodeResult } from "../../../../shared/design-canvas"
import {
  CANVAS_DECODER_CHANNELS,
  type CanvasDecoderRequest
} from "../../../../shared/design-canvas-decoder-ipc"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { normalizePixsoImageHash, PIXSO_LIMITS } from "../../../../shared/design-canvas-pixso-ipc"
import { parseCanvasScene } from "./document-store"
import { assertNoMixedCanvasImageTransports, cloneCanvasBinaryImages } from "../../../../shared/design-canvas-scene"
import { installCanvasEditorProtocol } from "./editor-protocol"

export interface CanvasDecoderOptions {
  resourcesDir?: string
  preloadPath?: string
}

function normalizeDecoderRequest(request: CanvasDecoderRequest): CanvasDecoderRequest {
  if (request.kind === "fig") {
    if (!(request.bytes instanceof Uint8Array)) throw new Error("Invalid .fig file bytes")
    return { ...request, bytes: Uint8Array.from(request.bytes) }
  }
  return request.images
    ? { ...request, images: cloneCanvasBinaryImages(request.images) }
    : request
}

export async function decodeCanvasInView(
  request: CanvasDecoderRequest,
  signal: AbortSignal,
  options: CanvasDecoderOptions = {}
): Promise<CanvasDecodeResult> {
  signal.throwIfAborted()
  const safeRequest = normalizeDecoderRequest(request)
  const epoch = randomUUID()
  const protocol = installCanvasEditorProtocol(
    options.resourcesDir,
    "design-canvas-decoder-" + epoch
  )
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      session: protocol.session,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      preload: options.preloadPath ?? join(__dirname, "../preload/design-canvas-import.js")
    }
  })
  const contents = window.webContents
  const url = DESIGN_CANVAS_ORIGIN + "/decoder.html?epoch=" + epoch
  const pending = Promise.withResolvers<CanvasDecodeResult>()
  const accept = (event: IpcMainEvent, claimed: string) =>
    claimed === epoch &&
    event.sender === contents &&
    event.senderFrame === contents.mainFrame &&
    event.senderFrame?.url === url
  let sent = false
  const ready = (event: IpcMainEvent, payload: { epoch: string }) => {
    if (sent || !accept(event, payload?.epoch)) return
    sent = true
    contents.send(CANVAS_DECODER_CHANNELS.decode, safeRequest)
  }
  const result = (
    event: IpcMainEvent,
    payload: { epoch: string; result?: CanvasDecodeResult; error?: string }
  ) => {
    if (!accept(event, payload?.epoch)) return
    if (payload.error || !payload.result) pending.reject(new Error(payload.error || "解码无结果"))
    else pending.resolve(payload.result)
  }
  const abort = () => pending.reject(signal.reason ?? new Error("导入已取消"))
  const gone = () => pending.reject(new Error("设计文件解码器已退出"))
  ipcMain.on(CANVAS_DECODER_CHANNELS.ready, ready)
  ipcMain.on(CANVAS_DECODER_CHANNELS.result, result)
  signal.addEventListener("abort", abort, { once: true })
  contents.once("render-process-gone", gone)
  contents.once("destroyed", gone)
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-frame-navigate", (event) => event.preventDefault())
  try {
    signal.throwIfAborted()
    void contents.loadURL(url).catch(pending.reject)
    const decoded = await pending.promise
    const scene = parseCanvasScene(decoded.scene)
    const inline = scene.graph.images as { $canvasType?: string; entries?: unknown }
    const inlineEntries = inline?.$canvasType === "map" && Array.isArray(inline.entries) ? inline.entries : []
    const decodedImages = cloneCanvasBinaryImages(decoded.images)
    assertNoMixedCanvasImageTransports(inlineEntries.length > 0, decodedImages)
    if (safeRequest.kind === "pixso") {
      const allowed = new Map(
        Object.entries(safeRequest.images ?? {}).map(([key, bytes]) => [
          normalizePixsoImageHash(key),
          Uint8Array.from(bytes)
        ])
      )
      if (allowed.size !== Object.keys(safeRequest.images ?? {}).length)
        throw new Error("Pixso 图片资源标识重复")
      const seen = new Set<string>()
      for (const [key, bytes] of Object.entries(decodedImages)) {
        const hash = normalizePixsoImageHash(key)
        const expected = allowed.get(hash)
        if (
          !expected ||
          seen.has(hash) ||
          bytes.length !== expected.length ||
          bytes.some((byte, index) => byte !== expected[index])
        )
          throw new Error("Pixso 场景包含未预期的图片")
        seen.add(hash)
      }
    }
    for (const bytes of Object.values(decodedImages))
      checkCanvasImagePixels(bytes, safeRequest.kind === "pixso" ? PIXSO_LIMITS.imagePixels : undefined)
    if (protocol.attemptedExternalUrls.length) throw new Error("设计文件包含外部请求")
    return { ...decoded, scene: JSON.stringify(scene), images: decodedImages }
  } finally {
    ipcMain.removeListener(CANVAS_DECODER_CHANNELS.ready, ready)
    ipcMain.removeListener(CANVAS_DECODER_CHANNELS.result, result)
    signal.removeEventListener("abort", abort)
    if (!window.isDestroyed()) window.destroy()
    protocol.dispose()
  }
}
