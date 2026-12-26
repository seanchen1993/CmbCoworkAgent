import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { DESIGN_CANVAS_ORIGIN } from "../../../../shared/design-canvas"
import {
  CANVAS_PREVIEW,
  type CanvasInteractivePreviewArtifact,
  type CanvasInteractivePreviewRequest
} from "../../../../shared/design-canvas-preview-ipc"
import { CanvasFontCatalog } from "./font-catalog"
import { installCanvasEditorProtocol } from "./editor-protocol"
import { abortableCapture } from "../page-capture"

export async function runInteractivePreview(
  request: CanvasInteractivePreviewRequest,
  signal: AbortSignal,
  options: { resourcesDir?: string; preloadPath?: string } = {}
): Promise<CanvasInteractivePreviewArtifact> {
  if (!request.sceneJson) throw new Error("缺少画布场景")
  const epoch = randomUUID()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const protocol = installCanvasEditorProtocol(options.resourcesDir, "canvas-preview-" + epoch, true)
  const fonts = new CanvasFontCatalog()
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      session: protocol.session,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      preload: options.preloadPath ?? join(__dirname, "../preload/design-canvas-preview.js")
    }
  })
  const contents = window.webContents
  const url = DESIGN_CANVAS_ORIGIN + "/interactive-preview.html?epoch=" + epoch
  const pending = Promise.withResolvers<CanvasInteractivePreviewArtifact>()
  const accept = (event: IpcMainEvent | IpcMainInvokeEvent, claimed: unknown) =>
    claimed === epoch && event.sender === contents && event.senderFrame === contents.mainFrame && event.senderFrame?.url === url
  const ready = (event: IpcMainEvent, payload?: { epoch?: string }) => {
    if (!accept(event, payload?.epoch)) return
    contents.send(CANVAS_PREVIEW.request, request)
  }
  const result = (event: IpcMainEvent, payload?: { epoch?: string; result?: CanvasInteractivePreviewArtifact; error?: string }) => {
    if (!accept(event, payload?.epoch)) return
    if (payload?.result) pending.resolve(payload.result)
    else pending.reject(new Error(payload?.error || "画布交互预览编译失败"))
  }
  const fontChannel = `${CANVAS_PREVIEW.fontRequest}:${epoch}`
  const fontHandler = async (event: IpcMainInvokeEvent, payload?: { family?: string; style?: string }) => {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame || event.senderFrame?.url !== url)
      return { status: "invalid" }
    if (typeof payload?.family !== "string" || typeof payload.style !== "string") return { status: "invalid" }
    return fonts.request(payload.family, payload.style)
  }
  const gone = () => pending.reject(new Error("交互预览编译窗口已关闭"))
  contents.once("render-process-gone", gone)
  contents.once("destroyed", gone)
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-frame-navigate", (event) => event.preventDefault())
  ipcMain.on(CANVAS_PREVIEW.ready, ready)
  ipcMain.on(CANVAS_PREVIEW.result, result)
  ipcMain.handle(fontChannel, fontHandler)
  try {
    void contents.loadURL(url).catch(pending.reject)
    const artifact = await abortableCapture(pending.promise, deadline)
    if (protocol.attemptedExternalUrls.length) throw new Error("交互预览编译器尝试访问外部资源")
    return artifact
  } finally {
    ipcMain.removeListener(CANVAS_PREVIEW.ready, ready)
    ipcMain.removeListener(CANVAS_PREVIEW.result, result)
    ipcMain.removeHandler(fontChannel)
    if (!contents.isDestroyed()) {
      contents.removeListener("render-process-gone", gone)
      contents.removeListener("destroyed", gone)
    }
    if (!window.isDestroyed()) window.destroy()
    protocol.dispose()
  }
}
