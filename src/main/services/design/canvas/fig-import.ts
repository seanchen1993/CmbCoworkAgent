import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { randomUUID } from "node:crypto"
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { Readable } from "node:stream"
import { createInflateRaw, createZstdDecompress, constants } from "node:zlib"
import { BrowserWindow, dialog, ipcMain, type IpcMainEvent } from "electron"
import {
  CANVAS_DECODER_CHANNELS,
  DESIGN_CANVAS_ORIGIN,
  type CanvasDecodeResult,
  type CanvasImportStageSummary
} from "../../../../shared/design-canvas"
import { visitZipStreaming } from "../streaming-zip"
import { parseCanvasScene } from "./document-store"
import type { CanvasDocumentService } from "./document-service"
import { installCanvasEditorProtocol } from "./editor-protocol"

const MiB = 1024 * 1024
export const FIG_LIMITS = {
  input: 32 * MiB,
  expanded: 256 * MiB,
  pixels: 40_000_000,
  timeout: 60_000
}
const ZIP_LIMITS = {
  maxZipBytes: FIG_LIMITS.input,
  maxFileBytes: FIG_LIMITS.expanded,
  maxTotalBytes: FIG_LIMITS.expanded,
  maxFiles: 4096,
  maxHtmlBytes: 0
}
const zstdMagic = 0xfd2fb528

export async function checkKiwiChunks(bytes: Buffer, limit: number, signal: AbortSignal) {
  if (!["fig-kiwi", "fig-jam."].includes(bytes.toString("ascii", 0, 8)))
    throw new Error("不支持的 .fig 文件头")
  let total = 0
  let count = 0
  for (let offset = 12; offset < bytes.length; ) {
    signal.throwIfAborted()
    if (offset + 4 > bytes.length || count >= 32) throw new Error("无效的 Kiwi 压缩块")
    const length = bytes.readUInt32LE(offset)
    offset += 4
    if (!length || offset + length > bytes.length) throw new Error("Kiwi 压缩块长度无效")
    const chunk = bytes.subarray(offset, offset + length)
    offset += length
    count++
    if (count > 2) continue
    const decompress =
      count === 2 && chunk.length >= 4 && chunk.readUInt32LE() === zstdMagic
        ? createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 27 } })
        : createInflateRaw()
    const compressed = Readable.from([chunk], { signal })
    const cancel = () => decompress.destroy()
    compressed.on("error", (error) => decompress.destroy(error))
    signal.addEventListener("abort", cancel, { once: true })
    try {
      for await (const output of compressed.pipe(decompress)) {
        signal.throwIfAborted()
        if ((total += (output as Buffer).length) > limit) throw new Error("Kiwi 解压体积超限")
      }
    } finally {
      signal.removeEventListener("abort", cancel)
      compressed.destroy()
      decompress.destroy()
    }
  }
  if (count < 2) throw new Error(".fig 文件缺少 Kiwi 消息")
  return total
}

export async function preflightFig(path: string, signal: AbortSignal): Promise<Buffer> {
  if (!/\.fig$/i.test(path)) throw new Error("请选择 .fig 文件")
  const original = await lstat(path)
  if (!original.isFile() || original.size < 2 || original.size > FIG_LIMITS.input)
    throw new Error(".fig 文件必须为 32 MiB 以内的普通文件")
  const handle = await open(await realpath(path), "r")
  let bytes: Buffer
  try {
    const actual = await handle.stat()
    if (
      !actual.isFile() ||
      actual.size !== original.size ||
      original.ino !== actual.ino ||
      original.dev !== actual.dev
    )
      throw new Error(".fig 文件在读取前已变更")
    bytes = Buffer.alloc(actual.size)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error(".fig 文件已截断")
      offset += bytesRead
    }
  } finally {
    await handle.close()
  }
  if (bytes.readUInt16LE(0) !== 0x4b50) {
    await checkKiwiChunks(bytes, FIG_LIMITS.expanded, signal)
    return bytes
  }

  const temp = await mkdtemp(join(tmpdir(), "cmb-fig-"))
  try {
    const copy = join(temp, "input.fig")
    await writeFile(copy, bytes, { mode: 0o600 })
    let expanded = 0
    let canvas: Buffer | undefined
    const paths = new Set<string>()
    await visitZipStreaming(
      copy,
      ZIP_LIMITS,
      async ({ relativePath, isDirectory, headerSize, openStream }) => {
        signal.throwIfAborted()
        if (isDirectory) return
        const key = relativePath.toLowerCase()
        if (
          paths.has(key) ||
          paths.size >= ZIP_LIMITS.maxFiles ||
          headerSize > FIG_LIMITS.expanded - expanded
        )
          throw new Error(".fig 压缩包条目无效或展开体积超限")
        paths.add(key)
        const stream = (await openStream()) as Readable
        const chunks: Buffer[] = []
        let count = 0
        const isCanvas = relativePath === "canvas.fig"
        const image = relativePath.startsWith("images/") || relativePath === "thumbnail.png"
        // yauzl 2.x stored entries expose a legacy stream that does not support async iteration.
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: unknown) => {
            signal.removeEventListener("abort", cancel)
            if (error) {
              stream.destroy()
              reject(error)
            } else resolve()
          }
          const cancel = () => finish(signal.reason ?? new Error("导入已取消"))
          stream.once("error", finish)
          stream.once("end", () => finish())
          stream.on("data", (chunk: Buffer) => {
            count += chunk.length
            if ((expanded += chunk.length) > FIG_LIMITS.expanded || count > headerSize)
              finish(new Error(".fig 压缩包实际展开体积超限"))
            else if (isCanvas || image) chunks.push(chunk)
          })
          signal.addEventListener("abort", cancel, { once: true })
          if (signal.aborted) cancel()
        })
        if (count !== headerSize) throw new Error(".fig 压缩包条目长度不匹配")
        if (isCanvas) canvas = Buffer.concat(chunks)
        if (image) checkCanvasImagePixels(Buffer.concat(chunks), FIG_LIMITS.pixels)
      }
    )
    if (!canvas) throw new Error(".fig 压缩包缺少 canvas.fig")
    await checkKiwiChunks(canvas, FIG_LIMITS.expanded - expanded, signal)
    return bytes
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export async function decodeFigInView(
  bytes: Buffer,
  signal: AbortSignal,
  options: {
    resourcesDir?: string
    preloadPath?: string
  } = {}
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
  const ready = (event: IpcMainEvent, payload: { epoch: string }) => {
    if (accept(event, payload?.epoch))
      contents.send(CANVAS_DECODER_CHANNELS.decode, Uint8Array.from(bytes))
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
    for (const [, { entries }] of images?.entries ?? [])
      checkCanvasImagePixels(Uint8Array.from(entries), FIG_LIMITS.pixels)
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

interface ImportJob {
  owner: number
  abort: AbortController
  expires: number
  workspace: string
  decoded?: CanvasDecodeResult
  title?: string
  committing?: ReturnType<CanvasDocumentService["create"]>
  fingerprint?: string
}

interface FigLayer {
  id: string
  parentId: string | null
  childIds: string[]
  componentId?: string
  [key: string]: unknown
}

export function selectFigLayers(result: CanvasDecodeResult, ids: string[]): string {
  const allowed = new Set(
    result.pages.flatMap((page) => [page.id, ...page.frames.map((frame) => frame.id)])
  )
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 50_000 ||
    ids.some((id) => !allowed.has(id))
  )
    throw new Error("请选择有效的设计稿页面或画板")
  const scene = parseCanvasScene(result.scene)
  const nodes = scene.graph.nodes as { entries: Array<[string, FigLayer]> }
  const map = new Map(nodes.entries)
  const keep = new Set<string>()
  const expanded = new Set<string>()
  const retain = (id: string) => {
    if (expanded.has(id) || !map.has(id)) return
    expanded.add(id)
    const node = map.get(id)!
    keep.add(id)
    let parent = node.parentId
    while (parent && !keep.has(parent)) {
      const ancestor = map.get(parent)
      if (!ancestor) break
      keep.add(parent)
      parent = ancestor.parentId
    }
    if (node.componentId) retain(node.componentId)
    for (const field of [
      "fillStyleId",
      "strokeStyleId",
      "textStyleId",
      "effectStyleId",
      "gridStyleId"
    ]) {
      if (typeof node[field] === "string") retain(node[field])
    }
    for (const child of node.childIds) retain(child)
  }
  // Expand selected pages first so selecting a frame and its page is order-independent.
  const selected = new Set(ids)
  for (const page of result.pages) if (selected.has(page.id)) retain(page.id)
  for (const id of ids) retain(id)
  const pageId = result.pages.find(
    (page) => selected.has(page.id) || page.frames.some((frame) => selected.has(frame.id))
  )!.id
  return JSON.stringify({
    ...scene,
    pageId,
    graph: {
      ...scene.graph,
      nodes: {
        ...nodes,
        entries: nodes.entries
          .filter(([id]) => keep.has(id))
          .map(([id, node]) => [
            id,
            { ...node, childIds: node.childIds.filter((child) => keep.has(child)) }
          ])
      }
    }
  })
}

export class CanvasFigImporter {
  private readonly jobs = new Map<string, ImportJob>()
  constructor(
    private readonly documents: CanvasDocumentService,
    private readonly decoderOptions?: Parameters<typeof decodeFigInView>[2]
  ) {}

  async stageFigImport(
    owner: BrowserWindow,
    jobId: string,
    workspace: string,
    progress: (phase: "choosing" | "decoding" | "ready") => void
  ): Promise<CanvasImportStageSummary | null> {
    if (typeof jobId !== "string" || !/^[\w-]{1,128}$/.test(jobId)) throw new Error("无效导入任务")
    for (const [id, job] of this.jobs) if (job.expires < Date.now()) this.jobs.delete(id)
    if (this.jobs.size >= 8 || this.jobs.has(jobId)) throw new Error("请先完成或取消其他画布导入")
    const job: ImportJob = {
      owner: owner.webContents.id,
      abort: new AbortController(),
      workspace,
      expires: Date.now() + 15 * 60_000
    }
    this.jobs.set(jobId, job)
    progress("choosing")
    try {
      const picked = await dialog.showOpenDialog(owner, {
        properties: ["openFile"],
        filters: [{ name: "Figma", extensions: ["fig"] }]
      })
      if (picked.canceled || !picked.filePaths[0] || job.abort.signal.aborted) {
        this.jobs.delete(jobId)
        return null
      }
      progress("decoding")
      const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(FIG_LIMITS.timeout)])
      const file = picked.filePaths[0]
      const bytes = await preflightFig(file, signal)
      const decoded = await decodeFigInView(bytes, signal, this.decoderOptions)
      signal.throwIfAborted()
      job.decoded = decoded
      job.title = basename(file)
      progress("ready")
      return {
        jobId,
        fileName: job.title,
        pages: decoded.pages,
        diagnostics: decoded.diagnostics,
        preview: decoded.preview
      }
    } catch (error) {
      this.jobs.delete(jobId)
      throw error
    }
  }

  async commitFigImport(owner: number, jobId: string, selectedIds: string[], commandId: string, preferredModelId?: string) {
    const job = this.jobs.get(jobId)
    if (!job || job.owner !== owner || job.expires < Date.now()) throw new Error("导入任务已失效")
    const fingerprint = JSON.stringify([commandId, selectedIds])
    if (job.committing) {
      if (job.fingerprint !== fingerprint) throw new Error("此导入任务已提交")
      return job.committing
    }
    if (!job.decoded) throw new Error("导入任务尚未解码")
    const scene = selectFigLayers(job.decoded, selectedIds)
    job.fingerprint = fingerprint
    job.committing = this.documents
      .create({
        requestId: commandId,
        preferredModelId,
        workspace: job.workspace,
        source: "fig",
        scene,
        title: job.title,
        diagnostics: job.decoded.diagnostics
      })
      .then((snapshot) => {
        job.decoded = undefined
        return snapshot
      })
      .catch((error) => {
        job.committing = undefined
        throw error
      })
    return job.committing
  }

  cancelJob(owner: number, jobId: string) {
    const job = this.jobs.get(jobId)
    if (!job || job.owner !== owner || job.committing) return
    job.abort.abort()
    this.jobs.delete(jobId)
  }

  cancelOwner(owner: number) {
    for (const [id, job] of this.jobs) if (job.owner === owner) this.cancelJob(owner, id)
  }
}
