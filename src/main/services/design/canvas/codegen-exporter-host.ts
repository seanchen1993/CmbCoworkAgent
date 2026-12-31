import { z } from "zod"
import {
  codegenAssetRefSchema,
  codegenBaselineSchema,
  codegenDesignComponentSchema,
  codegenDesignNodeSchema,
  codegenDesignTokenSchema,
  codegenSummarySchema,
  validateCodegen
} from "../../../../shared/design-codegen-schema"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { open, readFile } from "node:fs/promises"
import { join } from "node:path"
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron"
import { DESIGN_CANVAS_ORIGIN } from "../../../../shared/design-canvas"
import {
  CANVAS_CODEGEN,
  CANVAS_CODEGEN_IMAGE_CHUNK,
  type CanvasCodegenOutput,
  type CanvasCodegenRequest
} from "../../../../shared/design-canvas-codegen-ipc"
import { CodegenError } from "../../../../shared/design-codegen"
import { abortableCapture } from "../page-capture"
import { canvasHash, type PinnedCodegenSnapshot } from "./document-store"
import { installCanvasEditorProtocol } from "./editor-protocol"

const outputSchema = z.object({
  summary: codegenSummarySchema,
  nodes: z.array(codegenDesignNodeSchema).max(50000),
  components: z.array(codegenDesignComponentSchema).max(50000),
  tokens: z.array(codegenDesignTokenSchema).max(50000),
  assets: z
    .array(
      z.object({
        ref: codegenAssetRefSchema,
        bytes: z.instanceof(Uint8Array)
      })
    )
    .max(50000),
  baseline: codegenBaselineSchema.optional()
})

export async function runCodegenExporter(
  pin: PinnedCodegenSnapshot,
  input: Omit<CanvasCodegenRequest, "source" | "sceneJson" | "images">,
  signal: AbortSignal,
  options: { resourcesDir?: string; preloadPath?: string } = {}
): Promise<CanvasCodegenOutput> {
  const timeout = AbortSignal.timeout(45000)
  const deadline = AbortSignal.any([signal, timeout])
  const raw = await readFile(join(pin.directory, "revision.json"), { signal: deadline })
  if (canvasHash(raw) !== pin.source.snapshotSha256) throw new Error("Pinned canvas hash mismatch")
  const scene = JSON.parse(raw.toString("utf8")).scene
  const epoch = randomUUID()
  const protocol = installCanvasEditorProtocol(options.resourcesDir, "codegen-" + epoch, true)
  let window: BrowserWindow
  try {
    window = new BrowserWindow({
      show: false,
      webPreferences: {
        session: protocol.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        preload: options.preloadPath ?? join(__dirname, "../preload/design-canvas-codegen.js")
      }
    })
  } catch (error) {
    protocol.dispose()
    throw error
  }
  const contents = window.webContents
  const url = DESIGN_CANVAS_ORIGIN + "/export-codegen.html?epoch=" + epoch
  const channel = CANVAS_CODEGEN.image + ":" + epoch
  const pending = Promise.withResolvers<CanvasCodegenOutput>()
  let started = false
  const matches = (event: IpcMainEvent | IpcMainInvokeEvent, claimed: unknown) =>
    claimed === epoch &&
    event.sender === contents &&
    event.senderFrame === contents.mainFrame &&
    event.senderFrame?.url === url
  const ready = (event: IpcMainEvent, request?: { epoch: string }) => {
    if (started || !matches(event, request?.epoch)) return
    started = true
    contents.send(CANVAS_CODEGEN.request, {
      ...input,
      source: pin.source,
      sceneJson: JSON.stringify(scene),
      images: pin.images
    } satisfies CanvasCodegenRequest)
  }
  const result = (
    event: IpcMainEvent,
    response?: {
      epoch: string
      jobId: string
      sequence: number
      result?: CanvasCodegenOutput
      error?: string
    }
  ) => {
    if (
      !started ||
      !response ||
      !matches(event, response.epoch) ||
      response.jobId !== input.jobId ||
      response.sequence !== 1
    )
      return
    if (!response.result) {
      pending.reject(new CodegenError("UNAVAILABLE", response.error || "Offline export failed"))
      return
    }
    try {
      const output = validateCodegen(outputSchema, response.result)
      const { source } = output.summary
      const expected = input.nodeIds ?? pin.source.nodeIds
      if (
        source.sessionId !== pin.source.sessionId ||
        source.pageId !== pin.source.pageId ||
        source.revision !== pin.source.revision ||
        source.snapshotSha256 !== pin.source.snapshotSha256 ||
        source.nodeIds.length !== expected.length ||
        source.nodeIds.some((id, index) => id !== expected[index])
      ) {
        throw new Error("Offline exporter returned a different canvas scope")
      }
      if (
        output.baseline &&
        (output.baseline.framework !== input.framework || output.baseline.styling !== input.styling)
      )
        throw new Error("Offline exporter returned a different format")
      pending.resolve(output)
    } catch (error) {
      pending.reject(error)
    }
  }
  const gone = () =>
    pending.reject(new CodegenError("UNAVAILABLE", "Offline exporter closed", true))
  contents.once("render-process-gone", gone)
  contents.once("destroyed", gone)
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-frame-navigate", (event) => event.preventDefault())
  ipcMain.on(CANVAS_CODEGEN.ready, ready)
  ipcMain.on(CANVAS_CODEGEN.result, result)
  ipcMain.handle(channel, async (event, request) => {
    deadline.throwIfAborted()
    if (
      !started ||
      !matches(event, request?.epoch) ||
      request.jobId !== input.jobId ||
      request.sequence !== 1 ||
      !Object.hasOwn(pin.images, request.key)
    )
      throw new Error("Invalid image request")
    const ref = pin.images[request.key]
    const offset: number = request.offset
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= ref.bytes ||
      offset % CANVAS_CODEGEN_IMAGE_CHUNK !== 0
    )
      throw new Error("Invalid image offset")
    const file = await open(
      join(pin.directory, ref.sha256 + "." + ref.ext),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    )
    try {
      const bytes = new Uint8Array(Math.min(CANVAS_CODEGEN_IMAGE_CHUNK, ref.bytes - offset))
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset)
      if (bytesRead !== bytes.length) throw new Error("Incomplete pinned image")
      return bytes
    } finally {
      await file.close()
    }
  })
  try {
    const [, output] = await abortableCapture(
      Promise.all([contents.loadURL(url), pending.promise]),
      deadline
    )
    if (protocol.attemptedExternalUrls.length)
      throw new Error("Offline exporter attempted network access")
    return output
  } catch (error) {
    if (timeout.aborted && !signal.aborted)
      throw new CodegenError("TIMEOUT", "Offline export timed out", true)
    throw error
  } finally {
    ipcMain.removeHandler(channel)
    ipcMain.removeListener(CANVAS_CODEGEN.ready, ready)
    ipcMain.removeListener(CANVAS_CODEGEN.result, result)
    if (!contents.isDestroyed()) {
      contents.removeListener("render-process-gone", gone)
      contents.removeListener("destroyed", gone)
    }
    if (!window.isDestroyed()) window.destroy()
    protocol.dispose()
  }
}
