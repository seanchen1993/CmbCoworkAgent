import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { BrowserWindow, ipcMain, type IpcMainEvent } from "electron"
import { DESIGN_CANVAS_ORIGIN, type CanvasDecodeResult } from "../../../../shared/design-canvas"
import {
  CANVAS_DECODER_CHANNELS,
  type CanvasDecoderRequest
} from "../../../../shared/design-canvas-decoder-ipc"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { parseCanvasScene } from "./document-store"
import { installCanvasEditorProtocol } from "./editor-protocol"

export interface CanvasDecoderOptions {
  resourcesDir?: string
  preloadPath?: string
}

export async function decodeCanvasInView(
  request: CanvasDecoderRequest,
  signal: AbortSignal,
  options: CanvasDecoderOptions = {}
): Promise<CanvasDecodeResult> {
  signal.throwIfAborted()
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
    contents.send(CANVAS_DECODER_CHANNELS.decode, request)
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
    const images = scene.graph.images as { entries?: Array<[string, { entries: number[] }]> }
    if (request.kind === "pixso" && images?.entries?.length)
      throw new Error("Pixso 场景包含未预期的图片")
    for (const [, { entries }] of images?.entries ?? [])
      checkCanvasImagePixels(Uint8Array.from(entries))
    if (protocol.attemptedExternalUrls.length) throw new Error("设计文件包含外部请求")
    return decoded
  } finally {
    ipcMain.removeListener(CANVAS_DECODER_CHANNELS.ready, ready)
    ipcMain.removeListener(CANVAS_DECODER_CHANNELS.result, result)
    signal.removeEventListener("abort", abort)
    if (!window.isDestroyed()) window.destroy()
    protocol.dispose()
  }
}
