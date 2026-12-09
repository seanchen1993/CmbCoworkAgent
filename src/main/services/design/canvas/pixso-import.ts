import { lstat, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, extname, isAbsolute, join } from "node:path"
import { dialog, type BrowserWindow } from "electron"
import type {
  CanvasAttachment,
  CanvasDecodeResult,
  CanvasDomCommitResult
} from "../../../../shared/design-canvas"
import {
  PIXSO_LIMITS,
  type CanvasPixsoImportCommit,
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

export async function readPixsoBundle(
  path: string,
  signal: AbortSignal = AbortSignal.timeout(PIXSO_LIMITS.timeout)
): Promise<PixsoDecoderInput> {
  signal.throwIfAborted()
  const extension = extname(path).toLowerCase()
  if (extension !== ".zip" && extension !== ".json")
    throw new Error("请选择 Pixso ZIP 或 JSON 文件")
  const bytes = await readInputFile(
    path,
    extension === ".zip" ? PIXSO_LIMITS.zip : PIXSO_LIMITS.json,
    signal
  )
  let jsonBytes: Buffer = bytes
  if (extension === ".zip") {
    const directory = await mkdtemp(join(tmpdir(), "cmb-pixso-"))
    try {
      const copy = join(directory, "bundle.zip")
      await writeFile(copy, bytes, { mode: 0o600, signal })
      const paths = new Set<string>()
      let declaredBytes = 0
      let candidate: Buffer | undefined
      await visitZipStreaming(
        copy,
        ZIP_LIMITS,
        async (entry) => {
          const key = entry.relativePath.normalize("NFC").toLowerCase()
          if (paths.has(key)) throw new Error("ZIP 包含重复路径")
          paths.add(key)
          declaredBytes += entry.headerSize
          if (declaredBytes > PIXSO_LIMITS.expanded) throw new Error("ZIP 声明展开体积超过 128 MiB")
          if (entry.isDirectory || shouldSkipPackageRelativePath(key)) return
          const parts = key.split("/")
          if (parts.length > 2 || parts.includes("assets") || !key.endsWith(".json")) return
          if (candidate) throw new Error("ZIP 包含多个候选 JSON，请只保留一个 Pixso 节点树")
          if (entry.headerSize > PIXSO_LIMITS.json) throw new Error("Pixso JSON 超过 8 MiB")
          candidate = await readZipEntryBounded(entry, PIXSO_LIMITS.json, signal)
        },
        { strict: true, signal }
      )
      if (!candidate) throw new Error("ZIP 根目录或一级目录中找不到 Pixso JSON")
      jsonBytes = candidate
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
  return { kind: "pixso", json, title: basename(path, extname(path)).slice(0, 255) || "Pixso 设计" }
}

export type PixsoImportTarget = { mode: "new" } | ({ mode: "insert" } & CanvasAttachment)
type CommitResult = CanvasDomCommitResult<DesignSessionSnapshot>
type Progress = (phase: "choosing" | "decoding" | "ready") => void

interface PixsoJob {
  owner: number
  target: PixsoImportTarget
  abort: AbortController
  expiry: ReturnType<typeof setTimeout>
  data?: { workspace: string; title: string; decoded: CanvasDecodeResult }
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
    assertCurrent: () => void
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
    try {
      const workspacePath = await realpath(workspace)
      if (!(await stat(workspacePath)).isDirectory()) throw new Error("画布工作目录不可用")
      job.abort.signal.throwIfAborted()
      progress("choosing")
      const selection = await dialog.showOpenDialog(owner, {
        title: "选择 Pixso 设计文件",
        properties: ["openFile"],
        filters: [{ name: "Pixso 设计（ZIP / JSON）", extensions: ["zip", "json"] }]
      })
      if (selection.canceled || !selection.filePaths[0] || job.abort.signal.aborted) {
        this.cancel(job.owner, jobId)
        return null
      }
      assertCurrent()
      progress("decoding")
      const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(PIXSO_LIMITS.timeout)])
      const filePath = selection.filePaths[0]
      const input = await readPixsoBundle(filePath, signal)
      const decoded = await decodeCanvasInView(input, signal, this.options)
      signal.throwIfAborted()
      assertCurrent()
      job.data = { workspace: workspacePath, title: input.title, decoded }
      progress("ready")
      return {
        jobId,
        fileName: basename(filePath),
        rootCount: decoded.pages[0]?.frames.length ?? 0,
        diagnostics: decoded.diagnostics,
        preview: decoded.preview
      }
    } catch (error) {
      const cancelled = job.abort.signal.aborted
      this.cancel(job.owner, jobId)
      if (cancelled) return null
      throw error
    }
  }

  commit(
    owner: number,
    request: CanvasPixsoImportCommit,
    apply: (data: NonNullable<PixsoJob["data"]>, signal: AbortSignal) => Promise<CommitResult>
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
    const fingerprint = JSON.stringify(
      request.mode === "new"
        ? [request.commandId, request.designSystemId, request.preferredModelId]
        : [request.commandId]
    )
    if (job.fingerprint && job.fingerprint !== fingerprint) throw new Error("Pixso 导入命令已绑定")
    if (job.result) return Promise.resolve(job.result)
    if (job.pending) return job.pending
    if (!job.data) throw new Error("Pixso 文件尚未解码")
    job.fingerprint = fingerprint
    job.pending = apply(job.data, job.abort.signal)
      .then((result) => {
        if (result.status === "created" || result.status === "inserted") {
          job.result = result
          job.data = undefined
        }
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
