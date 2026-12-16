import { BrowserWindow, ipcMain, type IpcMainEvent } from "electron"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { DESIGN_CANVAS_ORIGIN } from "../../../../shared/design-canvas"
import {
  CANVAS_DOM_COMPILER,
  type CanvasDomCompilerRequest,
  type CanvasDomCompilerResult
} from "../../../../shared/design-canvas-dom-ipc"
import { installCanvasEditorProtocol } from "./editor-protocol"
import { abortableCapture } from "../page-capture"

export async function runDomCompiler(
  request: CanvasDomCompilerRequest,
  signal: AbortSignal,
  options: { resourcesDir?: string; preloadPath?: string } = {}
): Promise<CanvasDomCompilerResult> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  deadline.throwIfAborted()
  const epoch = randomUUID()
  const protocol = installCanvasEditorProtocol(options.resourcesDir, "dom-compiler-" + epoch, true)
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
  const url = DESIGN_CANVAS_ORIGIN + "/compile-dom.html?epoch=" + epoch
  const pending = Promise.withResolvers<CanvasDomCompilerResult>()
  const accept = (event: IpcMainEvent, claimed: string) =>
    claimed === epoch &&
    event.sender === contents &&
    event.senderFrame === contents.mainFrame &&
    event.senderFrame?.url === url
  const ready = (event: IpcMainEvent, payload: { epoch?: string }) => {
    if (accept(event, payload?.epoch ?? "")) contents.send(CANVAS_DOM_COMPILER.request, request)
  }
  const result = (
    event: IpcMainEvent,
    payload: { epoch: string; result?: CanvasDomCompilerResult; error?: string }
  ) => {
    if (!accept(event, payload?.epoch)) return
    if (payload.result) pending.resolve(payload.result)
    else pending.reject(new Error(payload.error || "画布编译失败"))
  }
  const gone = () => pending.reject(new Error("画布编译进程已关闭"))
  contents.once("render-process-gone", gone)
  contents.once("destroyed", gone)
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-frame-navigate", (event) => event.preventDefault())
  ipcMain.on(CANVAS_DOM_COMPILER.ready, ready)
  ipcMain.on(CANVAS_DOM_COMPILER.result, result)
  try {
    void contents.loadURL(url).catch(pending.reject)
    const compiled = await abortableCapture(pending.promise, deadline)
    if (protocol.attemptedExternalUrls.length) throw new Error("画布编译器尝试访问外部资源")
    return compiled
  } finally {
    ipcMain.removeListener(CANVAS_DOM_COMPILER.ready, ready)
    ipcMain.removeListener(CANVAS_DOM_COMPILER.result, result)
    if (!contents.isDestroyed()) {
      contents.removeListener("render-process-gone", gone)
      contents.removeListener("destroyed", gone)
    }
    if (!window.isDestroyed()) window.destroy()
    protocol.dispose()
  }
}
