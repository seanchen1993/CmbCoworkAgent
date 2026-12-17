import { lstat, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, extname, isAbsolute, join } from "node:path"
import { dialog, type BrowserWindow } from "electron"
import sharp from "sharp"
import type {
  CanvasAttachment,
  CanvasDecodeResult,
  CanvasDomCommitResult
} from "../../../../shared/design-canvas"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { defaultImportTitle, validateDesignTitle } from "../../../../shared/design-title"
import {
  normalizePixsoImageHash,
  PIXSO_LIMITS,
  type CanvasPixsoImportCommit,
  type CanvasPixsoImportFile,
  type CanvasPixsoImportStage,
  type PixsoDecoderInput
} from "../../../../shared/design-canvas-pixso-ipc"
import type { DesignSessionSnapshot } from "../../../../shared/managed-design-session"
import {
  readZipEntryBounded,
  shouldSkipPackageRelativePath,
  visitZipStreaming
} from "../streaming-zip"
import { decodeCanvasInView, type CanvasDecoderOptions } from "./decoder-host"

const ZIP_LIMITS = {
  maxZipBytes: PIXSO_LIMITS.zip,
  maxFiles: PIXSO_LIMITS.entries,
  maxFileBytes: PIXSO_LIMITS.json,
  maxTotalBytes: PIXSO_LIMITS.expanded,
  maxHtmlBytes: 0
}
const jobIdPattern = /^[\w-]{1,128}$/
const jobLifetime = 10 * 60_000

async function readInputFile(path: string, limit: number, signal: AbortSignal) {
  const original = await lstat(path)
  if (!original.isFile() || original.size === 0 || original.size > limit)
    throw new Error(`请选择不超过 ${limit / (1024 * 1024)} MiB 的普通 Pixso 文件`)
  const handle = await open(await realpath(path), "r")
  try {
    const current = await handle.stat()
    if (
      !current.isFile() ||
      current.size !== original.size ||
      current.dev !== original.dev ||
      current.ino !== original.ino
    )
      throw new Error("Pixso 文件已变更")
    const bytes = Buffer.alloc(current.size)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error("Pixso 文件已截断")
      offset += bytesRead
    }
    if ((await handle.stat()).mtimeMs !== original.mtimeMs) throw new Error("Pixso 文件已变更")
    return bytes
  } finally {
    await handle.close()
  }
}

const RASTER_IMAGE_EXTENSIONS = new Set(["", ".png", ".jpg", ".jpeg", ".webp", ".gif"])
const RASTER_IMAGE_FORMATS = new Set(["png", "jpeg", "webp", "gif"])
const FORBIDDEN_IMAGE_KEYS = new Set(["__proto__", "constructor", "prototype"])

function skipPixsoEntry(path: string, key: string) {
  return (
    shouldSkipPackageRelativePath(path) ||
    shouldSkipPackageRelativePath(key) ||
    key.split("/").some((part) => part === "assets" || part.startsWith("._"))
  )
}

function pixsoImageKey(fileName: string) {
  const ext = extname(fileName)
  if (!RASTER_IMAGE_EXTENSIONS.has(ext)) return null
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  if (!stem || stem.length > 256 || FORBIDDEN_IMAGE_KEYS.has(stem)) {
    throw new Error("ZIP 包含无效的图片文件名")
  }
  return stem
}

async function validatePixsoImage(data: Buffer) {
  checkCanvasImagePixels(data, PIXSO_LIMITS.imagePixels)
  try {
    const image = sharp(data, {
      animated: true,
      limitInputPixels: PIXSO_LIMITS.imagePixels,
      failOn: "warning"
    })
    const { format } = await image.metadata()
    if (!format || !RASTER_IMAGE_FORMATS.has(format)) throw new Error("Unsupported raster format")
    await image
      .raw()
      .timeout({ seconds: PIXSO_LIMITS.timeout / 1000 })
      .toBuffer()
  } catch (cause) {
    throw new Error("Pixso 图片格式无法校验或图片数据已损坏", { cause })
  }
}

export async function readPixsoBundle(
  source: string | CanvasPixsoImportFile,
  signal: AbortSignal = AbortSignal.timeout(PIXSO_LIMITS.timeout)
): Promise<PixsoDecoderInput> {
  signal.throwIfAborted()
  const fileName = typeof source === "string" ? basename(source) : source?.name
  const extension = typeof fileName === "string" ? extname(fileName).toLowerCase() : ""
  if (extension !== ".zip" && extension !== ".json")
    throw new Error("请选择 Pixso ZIP 或 JSON 文件")
  const limit = extension === ".zip" ? PIXSO_LIMITS.zip : PIXSO_LIMITS.json
  let bytes: Buffer
  if (typeof source === "string") {
    bytes = await readInputFile(source, limit, signal)
  } else {
    if (!(source.bytes instanceof ArrayBuffer) || !source.bytes.byteLength || source.bytes.byteLength > limit)
      throw new Error(`请选择不超过 ${limit / (1024 * 1024)} MiB 的普通 Pixso 文件`)
    bytes = Buffer.from(source.bytes)
  }
  let jsonBytes: Buffer = bytes
  let images: Record<string, Uint8Array> | undefined
  if (extension === ".zip") {
    const directory = await mkdtemp(join(tmpdir(), "cmb-pixso-"))
    try {
      const copy = join(directory, "bundle.zip")
      await writeFile(copy, bytes, { mode: 0o600, signal })
      const paths = new Set<string>()
      let declaredBytes = 0
      let candidate: { bytes: Buffer; imageDirectory: string } | undefined
      const zipOptions = { strict: true, signal }
      await visitZipStreaming(
        copy,
        ZIP_LIMITS,
        async (entry) => {
          const key = normalizePixsoImageHash(entry.relativePath)
          if (paths.has(key)) throw new Error("ZIP 包含重复路径")
          paths.add(key)
          declaredBytes += entry.headerSize
          if (declaredBytes > PIXSO_LIMITS.expanded) throw new Error(`ZIP 声明展开体积超过 ${PIXSO_LIMITS.expanded / (1024 * 1024)} MiB`)
          if (entry.isDirectory || skipPixsoEntry(entry.relativePath, key)) return
          const parts = key.split("/")
          if (parts.length > 2 || !key.endsWith(".json")) return
          if (parts[0] === "images" && parts[1] !== "design.json") return
          if (candidate) throw new Error("ZIP 包含多个候选 JSON，请只保留一个 Pixso 节点树")
          if (entry.headerSize > PIXSO_LIMITS.json) throw new Error(`Pixso JSON 超过 ${PIXSO_LIMITS.json / (1024 * 1024)} MiB`)
          candidate = {
            bytes: await readZipEntryBounded(entry, PIXSO_LIMITS.json, signal),
            imageDirectory: parts.length === 2 ? `${parts[0]}/images/` : "images/"
          }
        },
        zipOptions
      )
      if (!candidate) throw new Error("ZIP 根目录或一级目录中找不到 Pixso JSON")
      const { imageDirectory } = candidate
      jsonBytes = candidate.bytes
      const matched = new Map<string, Uint8Array>()
      let imageBytes = 0
      await visitZipStreaming(
        copy,
        ZIP_LIMITS,
        async (entry) => {
          const key = normalizePixsoImageHash(entry.relativePath)
          if (
            entry.isDirectory ||
            !key.startsWith(imageDirectory) ||
            skipPixsoEntry(entry.relativePath, key)
          )
            return
          const fileName = key.slice(imageDirectory.length)
          if (fileName.includes("/")) return
          const hash = pixsoImageKey(fileName)
          if (!hash) return
          if (matched.has(hash)) throw new Error("ZIP 包含重复的图片资源")
          if (matched.size >= PIXSO_LIMITS.imageCount) throw new Error("Pixso 图片数量超过限制")
          if (entry.headerSize > PIXSO_LIMITS.imageBytes)
            throw new Error("单张 Pixso 图片超过 4 MiB")
          imageBytes += entry.headerSize
          if (imageBytes > PIXSO_LIMITS.imageTotalBytes)
            throw new Error("Pixso 图片总大小超过 24 MiB")
          const data = await readZipEntryBounded(entry, PIXSO_LIMITS.imageBytes, signal)
          await validatePixsoImage(data)
          signal.throwIfAborted()
          matched.set(hash, Uint8Array.from(data))
        },
        zipOptions
      )
      if (matched.size > 0) {
        images = Object.create(null) as Record<string, Uint8Array>
        for (const [hashKey, data] of matched) images[hashKey] = data
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  signal.throwIfAborted()
  let json: string
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes)
  } catch {
    throw new Error("Pixso JSON 必须采用 UTF-8 编码")
  }
  return {
    kind: "pixso",
    json,
    title: defaultImportTitle(fileName, "Pixso 设计"),
    ...(images ? { images } : {})
  }
}

export type PixsoImportTarget = { mode: "new" } | ({ mode: "insert" } & CanvasAttachment)
type CommitResult = CanvasDomCommitResult<DesignSessionSnapshot>
type Progress = (phase: "choosing" | "decoding" | "ready") => void

interface PixsoJob {
  owner: number
  target: PixsoImportTarget
  abort: AbortController
  expiry: ReturnType<typeof setTimeout>
  data?: { workspace: string; decoded: CanvasDecodeResult }
  defaultTitle?: string
  pages?: Array<{ id: string; hasRoots: boolean }>
  fingerprint?: string
  pending?: Promise<CommitResult>
  result?: CommitResult
}

export class CanvasPixsoImporter {
  private readonly jobs = new Map<string, PixsoJob>()

  constructor(private readonly options?: CanvasDecoderOptions) {}

  async stage(
    owner: BrowserWindow,
    jobId: string,
    workspace: string,
    target: PixsoImportTarget,
    progress: Progress,
    assertCurrent: () => void,
    file?: CanvasPixsoImportFile
  ): Promise<CanvasPixsoImportStage | null> {
    if (typeof jobId !== "string" || !jobIdPattern.test(jobId))
      throw new Error("无效的 Pixso 导入任务")
    if (!isAbsolute(workspace)) throw new Error("请选择画布工作目录")
    const ownerId = owner.webContents.id
    if (
      this.jobs.has(jobId) ||
      [...this.jobs.values()].some((job) => job.owner === ownerId && !job.result)
    )
      throw new Error("请先完成或取消其他 Pixso 导入")
    if (this.jobs.size >= 16) {
      const completed = [...this.jobs].find(([, job]) => job.result)
      if (!completed) throw new Error("请先完成或取消其他 Pixso 导入")
      this.cancel(completed[1].owner, completed[0])
    }
    const job: PixsoJob = {
      owner: ownerId,
      target,
      abort: new AbortController(),
      expiry: setTimeout(() => this.cancel(ownerId, jobId), jobLifetime).unref()
    }
    this.jobs.set(jobId, job)
    let signal: AbortSignal | undefined
    try {
      const workspacePath = await realpath(workspace)
      if (!(await stat(workspacePath)).isDirectory()) throw new Error("画布工作目录不可用")
      job.abort.signal.throwIfAborted()
      let source: string | CanvasPixsoImportFile
      if (file === undefined) {
        progress("choosing")
        const selection = await dialog.showOpenDialog(owner, {
          title: "选择 Pixso 设计文件",
          properties: ["openFile"],
          filters: [{ name: "Pixso 设计（ZIP / JSON）", extensions: ["zip", "json"] }]
        })
        if (selection.canceled || !selection.filePaths[0]) {
          this.cancel(job.owner, jobId)
          return null
        }
        source = selection.filePaths[0]
      } else {
        if (!file || typeof file !== "object") throw new Error("无效的 Pixso 文件")
        source = file
      }
      job.abort.signal.throwIfAborted()
      assertCurrent()
      progress("decoding")
      signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(PIXSO_LIMITS.timeout)])
      const input = await readPixsoBundle(source, signal)
      const decoded = await decodeCanvasInView(input, signal, this.options)
      signal.throwIfAborted()
      assertCurrent()
      job.data = { workspace: workspacePath, decoded }
      job.defaultTitle = input.title
      job.pages = decoded.pages.map(({ id, frames }) => ({ id, hasRoots: frames.length > 0 }))
      progress("ready")
      return {
        jobId,
        fileName: typeof source === "string" ? basename(source) : source.name,
        defaultTitle: input.title,
        pages: decoded.pages.map(({ id, name }) => ({ id, name }))
      }
    } catch (error) {
      const cancelled = job.abort.signal.aborted
      this.cancel(job.owner, jobId)
      if (cancelled) return null
      if (
        signal?.aborted &&
        signal.reason instanceof DOMException &&
        signal.reason.name === "TimeoutError"
      )
        throw new Error("读取或解码 Pixso 设计文件超时", { cause: error })
      throw error
    }
  }

  commit(
    owner: number,
    request: CanvasPixsoImportCommit,
    apply: (data: NonNullable<PixsoJob["data"]> & { title: string; sourcePageId?: string },
      signal: AbortSignal) => Promise<CommitResult>
  ): Promise<CommitResult> {
    const job = this.jobs.get(request?.jobId)
    if (!job || job.owner !== owner || job.abort.signal.aborted)
      throw new Error("Pixso 导入任务已失效")
    if (typeof request.commandId !== "string" || !jobIdPattern.test(request.commandId))
      throw new Error("无效的 Pixso 导入命令")
    if (
      request.mode !== job.target.mode ||
      (request.mode === "insert" &&
        job.target.mode === "insert" &&
        (request.sessionId !== job.target.sessionId ||
          request.attachmentId !== job.target.attachmentId))
    )
      throw new Error("Pixso 导入目标已变更")
    if (!job.defaultTitle || !job.pages?.length) throw new Error("Pixso 文件尚未解码")
    const title = request.mode === "new" && request.title !== undefined
      ? validateDesignTitle(request.title) : job.defaultTitle
    let sourcePageId: string | undefined
    if (request.mode === "insert") {
      const page = request.sourcePageId === undefined && job.pages.length === 1
        ? job.pages[0] : job.pages.find(({ id }) => id === request.sourcePageId)
      if (!page) throw new Error("请选择有效的 Pixso 来源页面")
      if (!page.hasRoots) throw new Error("所选 Pixso 页面没有可插入的图层")
      sourcePageId = page.id
    }
    const fingerprint = JSON.stringify(
      request.mode === "new"
        ? [request.commandId, title, request.designSystemId, request.preferredModelId]
        : [request.commandId, sourcePageId]
    )
    if (job.fingerprint && job.fingerprint !== fingerprint)
      throw new Error("Pixso 导入命令已绑定，设计稿名称或来源页面不同")
    if (job.result) return Promise.resolve(job.result)
    if (job.pending) return job.pending
    if (!job.data) throw new Error("Pixso 文件尚未解码")
    job.fingerprint = fingerprint
    job.pending = apply({ ...job.data, title, sourcePageId }, job.abort.signal)
      .then((result) => {
        if (result.status === "created" || result.status === "inserted") {
          job.result = result
          job.data = undefined
        }
        if (result.status === "busy" || result.status === "conflict") job.fingerprint = undefined
        return result
      })
      .finally(() => {
        job.pending = undefined
      })
    return job.pending
  }

  cancel(owner: number, jobId: string) {
    const job = this.jobs.get(jobId)
    if (!job || job.owner !== owner) return
    clearTimeout(job.expiry)
    job.abort.abort()
    this.jobs.delete(jobId)
  }

  cancelOwner(owner: number) {
    for (const [id, job] of this.jobs) if (job.owner === owner) this.cancel(owner, id)
  }

  async shutdown() {
    const pending = [...this.jobs.values()].flatMap((job) => job.pending ?? [])
    for (const [id, job] of this.jobs) this.cancel(job.owner, id)
    await Promise.allSettled(pending)
  }
}
