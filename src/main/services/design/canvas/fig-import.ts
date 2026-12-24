import { designCreationKey } from "../../../../shared/managed-design-session"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { Readable } from "node:stream"
import { createInflateRaw, createZstdDecompress, constants } from "node:zlib"
import { dialog, type BrowserWindow } from "electron"
import {
  type CanvasDecodeResult,
  type CanvasFigImportCommit,
  type CanvasImportStageSummary
} from "../../../../shared/design-canvas"
import { visitZipStreaming } from "../streaming-zip"
import { canvasHash } from "./document-store"
import { defaultImportTitle, validateDesignTitle } from "../../../../shared/design-title"
import type { CanvasDocumentService } from "./document-service"
import { decodeCanvasInView, type CanvasDecoderOptions } from "./decoder-host"

const MiB = 1024 * 1024
const jobLifetime = 15 * 60_000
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

export function decodeFigInView(
  bytes: Buffer,
  signal: AbortSignal,
  options: CanvasDecoderOptions = {}
): Promise<CanvasDecodeResult> {
  return decodeCanvasInView({ kind: "fig", bytes: Uint8Array.from(bytes) }, signal, options)
}

interface ImportJob {
  owner: number
  abort: AbortController
  expiry: ReturnType<typeof setTimeout>
  workspace: string
  decoded?: CanvasDecodeResult
  defaultTitle?: string
  completed?: boolean
  committing?: ReturnType<CanvasDocumentService["create"]>
  fingerprint?: string
}

export class CanvasFigImporter {
  private readonly jobs = new Map<string, ImportJob>()
  constructor(
    private readonly documents: CanvasDocumentService,
    private readonly decoderOptions?: Parameters<typeof decodeFigInView>[2],
    private readonly resolveDesignSystem?: (id: string) => import("../../../../shared/design-system").DesignSystemInfo | undefined
  ) {}

  async stageFigImport(
    owner: BrowserWindow,
    jobId: string,
    workspace: string,
    progress: (phase: "choosing" | "decoding" | "ready") => void
  ): Promise<CanvasImportStageSummary | null> {
    if (typeof jobId !== "string" || !/^[\w-]{1,128}$/.test(jobId)) throw new Error("无效导入任务")
    if (this.jobs.has(jobId) || [...this.jobs.values()].some(
      (job) => job.owner === owner.webContents.id && !job.completed
    )) throw new Error("请先完成或取消其他画布导入")
    if (this.jobs.size >= 8) {
      const completed = [...this.jobs].find(([, job]) => job.completed)
      if (!completed) throw new Error("请先完成或取消其他画布导入")
      this.discard(completed[0], completed[1])
    }
    const ownerId = owner.webContents.id
    const job: ImportJob = {
      owner: ownerId,
      abort: new AbortController(),
      workspace,
      expiry: setTimeout(() => this.cancelJob(ownerId, jobId, true), jobLifetime).unref()
    }
    this.jobs.set(jobId, job)
    progress("choosing")
    try {
      const picked = await dialog.showOpenDialog(owner, {
        properties: ["openFile"],
        filters: [{ name: "Figma", extensions: ["fig"] }]
      })
      if (picked.canceled || !picked.filePaths[0] || job.abort.signal.aborted) {
        this.discard(jobId, job)
        return null
      }
      progress("decoding")
      const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(FIG_LIMITS.timeout)])
      const file = picked.filePaths[0]
      const bytes = await preflightFig(file, signal)
      const decoded = await decodeFigInView(bytes, signal, this.decoderOptions)
      signal.throwIfAborted()
      job.decoded = decoded
      const fileName = basename(file)
      const defaultTitle = defaultImportTitle(fileName, "Figma 设计")
      job.defaultTitle = defaultTitle
      progress("ready")
      return { jobId, fileName, defaultTitle, pages: decoded.pages.map(({ id, name }) => ({ id, name })) }
    } catch (error) {
      const cancelled = job.abort.signal.aborted
      this.discard(jobId, job)
      if (cancelled) return null
      throw error
    }
  }

  async commitFigImport(owner: number, request: CanvasFigImportCommit) {
    const { jobId, commandId, preferredModelId } = request ?? {}
    const job = this.jobs.get(jobId)
    if (!job || job.owner !== owner || job.abort.signal.aborted)
      throw new Error("导入任务已失效")
    if (typeof commandId !== "string" || !/^[\w-]{1,128}$/.test(commandId))
      throw new Error("无效的导入命令")
    if (!job.defaultTitle) throw new Error("导入任务尚未解码")
    const title = request.title === undefined ? job.defaultTitle : validateDesignTitle(request.title)
    const model = typeof preferredModelId === "string" ? preferredModelId : undefined
    const fingerprint = JSON.stringify([commandId, title, designCreationKey(request)])
    if (job.fingerprint && job.fingerprint !== fingerprint)
      throw new Error("导入命令已绑定，设计稿名称或导入参数不同")
    if (job.committing) return job.committing
    if (!job.decoded) throw new Error("导入任务尚未解码")
    const designSystem = request.designSystemId ? this.resolveDesignSystem?.(request.designSystemId) : undefined
    if (request.designSystemId && !designSystem) throw new Error("设计系统不可用")
    job.fingerprint = fingerprint
    job.committing = this.documents
      .create({
        requestId: "fig_" + canvasHash(jobId + ":" + commandId),
        preferredModelId: model,
        designSystem, groupId: request.groupId, initialSettings: request.initialSettings,
        workspace: job.workspace,
        workspaceParentPath: job.workspace,
        source: "fig",
        scene: { json: job.decoded.scene, images: job.decoded.images },
        title,
        preview: job.decoded.preview,
        diagnostics: job.decoded.diagnostics,
        signal: job.abort.signal
      })
      .then((snapshot) => {
        job.completed = true
        job.decoded = undefined
        return snapshot
      })
      .catch((error) => {
        job.committing = undefined
        throw error
      })
    return job.committing
  }

  private discard(id: string, job: ImportJob) {
    clearTimeout(job.expiry)
    job.abort.abort()
    if (this.jobs.get(id) === job) this.jobs.delete(id)
  }

  cancelJob(owner: number, jobId: string, includeCompleted = false) {
    const job = this.jobs.get(jobId)
    if (!job || job.owner !== owner || (job.completed && !includeCompleted)) return
    this.discard(jobId, job)
  }

  cancelOwner(owner: number) {
    for (const [id, job] of this.jobs) if (job.owner === owner) this.discard(id, job)
  }
}
