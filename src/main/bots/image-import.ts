import { displayFile } from "../sent-document"
import { botDocumentOptions, botFigureRead } from "../file-attachment-parser/protocol"
import { MAX_MODEL_REQUEST_IMAGE_BYTES } from "../../shared/chat-image-budget"
import { selectPreviewFigures, validatePreviewQuery, validateSentDocumentQuery, withPreviewRead } from "../attachment-preview"
import { AsyncSemaphore } from "../agent/async-lock"
import { AsyncKeyedLock } from "../ipc/async-keyed-lock"
import {
  botPreviewFigureId, type PreviewFigure, type PreviewQuery, type SentDocument, type SentDocumentQuery
} from "../../shared/attachment-preview"
import { attachmentDisplayName, MAX_ATTACHMENT_TOTAL_CHARS, MAX_CHAT_IMAGE_REFERENCES } from "../../shared/file-attachment"
import { botInputImageCount, isBotImageInput, storedBotFigureSizes } from "../../shared/bots/input-files"
import { BotError } from "../../shared/bots/contracts"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { basename, dirname, extname, join } from "node:path"
import type { DraftAttachmentImage, FileAttachment } from "../../shared/file-attachment"
import { isVisualDocumentPath, attachmentFileByteLimit } from "../../shared/file-attachment"
import { decodeChatImage, decodePreviewImage } from "../chat-image-decoder"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { openStableFileHandle, readStableFileHandleBounded } from "../services/stable-file-handle"
import { botImageMime, type BotInputFile } from "../../shared/bots/input-files"
import { inputFileSnapshot } from "./input-files"

export type PrivateImageInput = { attachment: FileAttachment; path: string; inputId?: string }
const active = new Set<string>()
export async function managedRoot(create: boolean): Promise<string> {
  const data = await realpath(getCmbCoworkAgentDataRoot())
  const root = join(data, "bot-image-inputs")
  if (create) await mkdir(root, { recursive: true, mode: 0o700 })
  if ((await lstat(root)).isSymbolicLink() || (await realpath(root)) !== root)
    throw new Error("图片受管目录不可用")
  return root
}

export async function readBotImageSelection(directory: string, path: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const opened = await openStableFileHandle(directory, path)
  try {
    return Uint8Array.from(await readStableFileHandleBounded(opened, attachmentFileByteLimit(path), signal)).buffer
  } finally {
    await opened.handle.close()
  }
}

// Take one slot per entire preview before opening any snapshots. Waiting IPCs hold only their IDs.
export const withBotImagePreview = withPreviewRead

export type RememberPreviewSizes = (file: BotInputFile, sizes: (number | null)[]) => void

function accountFullPreview(files: BotInputFile[], target: { file: BotInputFile; index: number },
  bytes: readonly number[], remember: RememberPreviewSizes) {
  let total = 0
  let update: (number | null)[] | undefined
  for (const file of files) {
    const sizes = Array.from({ length: botInputImageCount(file) }, (_, index) => {
      const size = file.attachment?.previewImageBytes?.[index]
      return typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= 2 * 1024 * 1024
        ? size : null
    })
    if (file.id === target.file.id) {
      for (const [offset, length] of bytes.entries()) {
        const index = target.index + offset
        if (sizes[index] !== length) {
          sizes[index] = length
          update = sizes
        }
      }
    }
    for (const size of sizes) total += size ?? 0
  }
  if (total > MAX_MODEL_REQUEST_IMAGE_BYTES) throw new PreviewBudgetError()
  // Persist the selected legacy rendition before returning it. Page changes and restarts
  // then see the same byte lengths without opening unrelated originals.
  if (update) remember(target.file, update)
}

type PreviewInput = BotInputFile & { cardPosition?: number; selectionLocation?: string }

function revalidatePreviewFiles(files: PreviewInput[], lookup: () => PreviewInput[]) {
  const identity = (items: PreviewInput[]) =>
    JSON.stringify(items.map(f => [f.id, f.botId, f.file, f.blockHash, f.workId, f.cardPosition]))
  const current = lookup()
  if (identity(current) !== identity(files)) throw new Error("消息附件授权已变更")
  return current
}

const manifestReads = new AsyncKeyedLock({ maxWaitersTotal: 128, label: "Bot attachment manifest" })

async function availableOriginal(path: string, expectedSize: number) {
  const stat = await lstat(path)
  return stat.isFile() && stat.size === expectedSize
}

export async function readVerifiedBotInput(file: BotInputFile, signal?: AbortSignal) {
  const { path, directory, digest } = inputFileSnapshot(file)
  if (!await availableOriginal(path, file.file.size)) throw new Error("原附件已变化")
  const bytes = await readBotImageSelection(directory, path, signal)
  if (bytes.byteLength !== file.file.size || createHash("sha256").update(Buffer.from(bytes)).digest("hex") !== digest)
    throw new Error("原附件已变化")
  return bytes
}

/** Reparse only the retained selection. Never copy model text, generated path prefixes or picker receipts. */
export async function previewBotDocument(lookup: () => PreviewInput[], query: SentDocumentQuery): Promise<SentDocument | null> {
  validateSentDocumentQuery(query)
  return withPreviewRead(async () => {
    const files = lookup()
    const file = files[query.position]
    if (!file?.attachment || !file.blockHash || isBotImageInput(file)) return null
    const { filename, size, mimeType } = file.file
    const count = botInputImageCount(file)
    if ((count ? file.id : undefined) !== query.parentAttachmentId ||
        (filename !== query.filename && attachmentDisplayName(file.attachment) !== query.filename)) return null
    if (file.attachment.fileInfoOnly)
      return { file: { filename, filePath: "", size, mimeType, fileInfoOnly: true, content: "", truncated: false } }

    let result: SentDocument | null = null
    try {
      const bytes = await readVerifiedBotInput(file)
      const { getFileAttachmentParserClient } = await import("../file-attachment-parser/client")
      const options = count ? botFigureRead(file.attachment, count).options : botDocumentOptions(file.attachment)
      const sources = file.attachment.embeddedImageSources
      const parsed = await getFileAttachmentParserClient("preview").parse({
        kind: "bytes", fileName: filename, bytes, ...options, chatFile: true, fairText: true
      }, MAX_ATTACHMENT_TOTAL_CHARS, "bot-document:" + file.id, !!sources?.length, undefined, (preview, pdf) => {
        const projected = displayFile({ ...preview, filename, size, mimeType, filePath: "",
          selectionLocation: file.selectionLocation })
        if (preview.visualNotice) projected.visualNotice = preview.visualNotice
        result = { file: projected, ...(pdf && mimeType === "application/pdf" ? { pdf } : {}) }
      })
      if (parsed.fileInfoOnly || (parsed.embeddedImageCount ?? 0) !== count ||
          (sources && (sources.length !== count ||
            sources.some((source, index) => parsed.documentImages?.[index]?.sourceIndex !== source)))) return null
    } catch {
      // A transient read or worker failure is retryable. Never expose managed paths.
      throw new Error("无法读取消息文档，请稍后重试")
    }
    revalidatePreviewFiles(files, lookup)
    return result
  })
}

export async function previewBotFigures(lookup: () => PreviewInput[], query: PreviewQuery,
  rememberSizes: RememberPreviewSizes, draft = false) {
  validatePreviewQuery(query)
  const perform = async () => {
    const files = lookup()
    const entries = new Map<string, { file: BotInputFile; index: number }>()
    const manifest: PreviewFigure[] = []
    for (const file of files) {
      const count = botInputImageCount(file)
      if (manifest.length + count > MAX_CHAT_IMAGE_REFERENCES) throw new Error("预览图片数量超过上限")
      if (!count) continue
      const direct = isBotImageInput(file)
      let available = true
      if (query.kind === "manifest") {
        try { available = await availableOriginal(inputFileSnapshot(file).path, file.file.size) }
        catch { available = false }
      }
      for (let index = 0; index < count; index++) {
        const id = botPreviewFigureId(file.id, index)
        entries.set(id, { file, index })
        manifest.push({ id, available, filename: direct ? file.file.filename : file.file.filename + " · 图片 " + (index + 1),
          ...(!draft && !direct && query.kind === "manifest" && file.cardPosition !== undefined
            ? { cardPosition: file.cardPosition } : {}),
          ...(direct ? {} : { parentAttachmentId: file.id, group: file.file.filename, figureIndex: index }) })
      }
    }
    const selected = selectPreviewFigures(manifest, query)
    if (query.kind === "manifest") {
      revalidatePreviewFiles(files, lookup)
      return selected
    }
    const maxBytes = query.kind === "thumbnail" ? 64 * 1024 : 2 * 1024 * 1024
    let fullSize: number | undefined
    const result = new Map<string, PreviewFigure>()
    for (const file of new Set(selected.map(item => entries.get(item.id)!.file))) {
      const items = selected.filter(item => entries.get(item.id)!.file === file)
      try {
        const bytes = await readVerifiedBotInput(file)
        const images = isBotImageInput(file) ? [{ index: 0, extension: extname(file.file.filename), bytes }]
          : (await (await import("../file-attachment-parser/client")).getFileAttachmentParserClient("preview")
            .parse({ kind: "bytes", fileName: file.file.filename, bytes,
              ...botFigureRead(file.attachment, botInputImageCount(file)).options }, 1, "bot-preview:" + file.id,
              { indices: items.map(item => entries.get(item.id)!.index), count: botInputImageCount(file),
                sources: file.attachment?.embeddedImageSources })).documentImages
        for (const item of items) {
          const image = images?.find(image => image.index === entries.get(item.id)!.index)
          if (!image || (file.attachment?.selectionEntry && (!("sourceIndex" in image) ||
              image.sourceIndex !== file.attachment.embeddedImageSources?.[image.index]))) continue
          try {
            const { data } = await decodePreviewImage("preview" + image.extension, image.bytes,
              { thumbnail: query.kind === "thumbnail", maxBytes })
            if (data && data.byteLength <= maxBytes) {
              if (query.kind === "full") fullSize = data.byteLength
              result.set(item.id, { ...item, url: "data:image/webp;base64," + Buffer.from(data).toString("base64") })
            }
          } catch { /* Report only this figure as unavailable. */ }
        }
      } catch { /* Missing or changed immutable snapshot. */ }
    }
    const current = revalidatePreviewFiles(files, lookup)
    if (fullSize !== undefined) accountFullPreview(current, entries.get(selected[0].id)!, [fullSize], rememberSizes)
    return selected.map(item => result.get(item.id) ?? { ...item, available: false })
  }
  return query.kind === "manifest" ? manifestReads.withKey("manifest", perform) : withPreviewRead(perform)
}

class PreviewBudgetError extends Error {
  constructor() { super("图片预览合计超过客户端字节上限") }
}

const jobMeasurements = new AsyncSemaphore(1)
const submissionMeasurements = new AsyncKeyedLock({ maxWaitersTotal: 128, label: "Bot submission measurement" })

/** Called only when a new upload needs the normalized lengths of authorized older originals. */
export async function measureBotDraftImages(ids: string[], lookup: (id: string) => BotInputFile,
  remember: RememberPreviewSizes, signal?: AbortSignal) {
  const measure = async () => {
    let count = 0, bytes = 0
    for (const id of ids) {
      signal?.throwIfAborted()
      const file = lookup(id)
      count += botInputImageCount(file)
      if (count > MAX_CHAT_IMAGE_REFERENCES) throw new Error("草稿图片数量超过上限")
      let sizes = storedBotFigureSizes(file)
      if (!sizes) {
        const check = () => {
          signal?.throwIfAborted()
          revalidatePreviewFiles([file], () => [lookup(id)])
        }
        sizes = []
        await readBotAttachmentImages(file, "draft-budget:" + randomUUID(),
          { remainingBytes: MAX_MODEL_REQUEST_IMAGE_BYTES - bytes, decodedSizes: sizes, metadataOnly: check, signal })
        check()
        if (sizes.length !== botInputImageCount(file)) throw new Error("无法核实草稿图片，请重新选择附件")
        remember(file, sizes)
      }
      bytes += sizes.reduce((sum, size) => sum + size, 0)
      if (bytes > MAX_MODEL_REQUEST_IMAGE_BYTES) throw new PreviewBudgetError()
    }
  }
  if (signal) await jobMeasurements.run(measure, signal)
  else await submissionMeasurements.withKey("measure", measure)
}

export async function readBotAttachmentImages(
  file: BotInputFile,
  lane: string,
  budget: { remainingBytes: number; decodedSizes?: number[]; metadataOnly?: () => void; signal?: AbortSignal } = { remainingBytes: MAX_MODEL_REQUEST_IMAGE_BYTES }
): Promise<DraftAttachmentImage[]> {
  const { filename, size } = file.file
  const direct = Boolean(botImageMime(filename, size))
  if (!direct && !(file.attachment?.embeddedImageCount && isVisualDocumentPath(filename))) return []
  const { path, directory, digest } = inputFileSnapshot(file)
  const bytes = await readBotImageSelection(directory, path, budget.signal)
  budget.signal?.throwIfAborted()
  if (bytes.byteLength !== size || createHash("sha256").update(Buffer.from(bytes)).digest("hex") !== digest)
    throw new Error("所选附件的保存版本不可用或已变化，请重新选择附件")
  const images: DraftAttachmentImage[] = []
  const add = async (name: string, source: ArrayBuffer, label: string, group?: string) => {
    budget.metadataOnly?.()
    if (budget.remainingBytes <= 0) throw new PreviewBudgetError()
    const result = budget.metadataOnly
      ? await decodeChatImage(name, source, undefined, budget.signal)
      : await decodePreviewImage(name, source)
    const size = budget.metadataOnly ? result.normalizedBytes : result.data?.byteLength
    if (!size) throw new Error("图片预览不可用")
    if (size > budget.remainingBytes) throw new PreviewBudgetError()
    budget.remainingBytes -= size
    budget.decodedSizes?.push(size)
    if (result.data) images.push({ filename: label, url: "data:image/webp;base64," + Buffer.from(result.data).toString("base64"), group })
  }
  if (direct) await add(filename, bytes, filename)
  else {
    const { getFileAttachmentParserClient } = await import("../file-attachment-parser/client")
    budget.metadataOnly?.()
    const count = file.attachment!.embeddedImageCount!
    const read = botFigureRead(file.attachment, count)
    const select = budget.metadataOnly && file.attachment?.embeddedImageSources
      ? { indices: Array.from({ length: count }, (_, i) => i), count, sources: file.attachment.embeddedImageSources } : true
    const client = getFileAttachmentParserClient(budget.metadataOnly ? budget.signal ? "upload" : "submission" : "preview")
    const page = read.page
    const parsed = await client.parse({ kind: "bytes", fileName: filename, bytes,
      ...read.options }, 1, lane, page ?? select, budget.signal)
    if (parsed.documentImages?.length !== count || (page &&
        parsed.documentImages.some((image, index) =>
          image.index !== index || image.sourceIndex !== page.sources[index])))
      throw new Error("文档内嵌图片读取不完整")
    const group = filename + "（" + file.id + "）"
    for (const image of parsed.documentImages ?? [])
      await add("embedded" + image.extension, image.bytes, filename + " · 图片 " + (image.index + 1), group)
  }
  return images
}

/** A message can contain several documents; their previews share one allocation budget. */
export async function readBotMessageImages(files: readonly BotInputFile[]): Promise<DraftAttachmentImage[]> {
  const budget = { remainingBytes: MAX_MODEL_REQUEST_IMAGE_BYTES }
  const images: DraftAttachmentImage[] = []
  for (const file of files)
    images.push(...await readBotAttachmentImages(file, "bot-message-preview:" + file.id, budget))
  return images
}

/** A legacy caller requests one entire attachment. Share the same receipt byte ledger as paginated full reads. */
export async function readBotMessageAttachmentImages(lookup: () => BotInputFile[], inputId: string,
  rememberSizes: RememberPreviewSizes) {
  const files = lookup()
  const file = files.find(item => item.id === inputId)
  if (!file) throw new BotError("NOT_FOUND", "此消息没有该图片附件")
  const decodedSizes: number[] = []
  const images = await readBotAttachmentImages(file, "bot-message-preview:" + file.id,
    { remainingBytes: MAX_MODEL_REQUEST_IMAGE_BYTES, decodedSizes })
  const current = revalidatePreviewFiles(files, lookup)
  accountFullPreview(current, { file, index: 0 }, decodedSizes, rememberSizes)
  return images
}

/** Each selection owns one immutable managed copy. Only its receipt carries the physical path. */
export class BotImageImportBatch {
  private readonly directories: string[] = []
  private readonly images: { index: number; input: PrivateImageInput }[] = []

  async add(index: number, name: string, bytes: ArrayBuffer, signal?: AbortSignal) {
    const filename = basename(name).replace(/[. ]+$/, "")
    const mimeType = botImageMime(filename, bytes.byteLength)
    if (!mimeType) throw new Error("请选择非空且不超过 20 MiB 的 PNG、JPEG 或 WebP 图片")
    const { normalizedBytes } = await decodeChatImage(filename, bytes.slice(0), undefined, signal)
    signal?.throwIfAborted()
    await this.addManaged(index, { filename, filePath: "", mimeType, size: bytes.byteLength,
      content: "", truncated: false, textSource: { firstAuthorOffset: null }, previewImageBytes: [normalizedBytes] }, bytes)
  }

  /** Staging and originals have the same private owner throughout an import. */
  async createSelectionDirectory() {
    const dir = join(await managedRoot(true), randomUUID())
    active.add(dir)
    this.directories.push(dir)
    await mkdir(dir, { mode: 0o700 })
    return dir
  }

  async addManaged(index: number, attachment: FileAttachment, bytes: ArrayBuffer) {
    if (bytes.byteLength !== attachment.size || bytes.byteLength > attachmentFileByteLimit(attachment.filename))
      throw new BotError("INVALID_INPUT", "原件大小已变化，请重选附件")
    const dir = await this.createSelectionDirectory()
    const digest = createHash("sha256").update(Buffer.from(bytes)).digest("hex")
    const version = join(dir, ".bot-deliveries", digest)
    await mkdir(version, { recursive: true, mode: 0o700 })
    const path = join(version, "source" + extname(attachment.filename).toLowerCase())
    await writeFile(path, Buffer.from(bytes), { flag: "wx", mode: 0o600 })
    this.addRetained(index, attachment, path)
  }

  addRetained(index: number, attachment: FileAttachment, path: string) {
    this.images.push({ index, input: { attachment, path } })
  }

  /** Used only by a file job that owns every immutable directory in this selection. */
  unpublishedCleanup(): () => Promise<void> {
    const directories = [...this.directories]
    return async () => {
      const root = await managedRoot(false)
      for (const dir of directories) {
        if (dirname(dir) !== root || (await lstat(dir)).isSymbolicLink() || await realpath(dir) !== dir)
          throw new Error("暂存原件目录已变化")
        await rm(dir, { recursive: true, force: true })
      }
    }
  }

  commit(others: FileAttachment[], retain: (inputs: PrivateImageInput[]) => FileAttachment[]) {
    if (!this.images.length) return others
    const ordered = this.images.toSorted((a, b) => a.index - b.index)
    const retained = retain(ordered.map(image => image.input))
    this.directories.forEach(dir => active.delete(dir))
    this.directories.length = 0
    const result = [...others]
    ordered.forEach(({ index }, i) => result.splice(index, 0, retained[i]))
    return result
  }

  async close() {
    await Promise.all(this.directories.map(async dir => {
      try { await rm(dir, { recursive: true, force: true }) } finally { active.delete(dir) }
    }))
  }
}

export async function sweepBotImageInputs(retainedPaths: (root: string) => string[]) {
  const root = await managedRoot(false).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined
    throw e
  })
  if (!root) return
  const folders = await readdir(root, { withFileTypes: true })
  if (!folders.length) return
  // Read the receipt index and active operations together, before awaiting individual deletions.
  const owned = new Set(active)
  for (const path of retainedPaths(root)) owned.add(dirname(dirname(dirname(path))))
  for (const folder of folders) {
    const dir = join(root, folder.name)
    if (!folder.isDirectory() || owned.has(dir) || active.has(dir)) continue
    if (folder.name.startsWith("job_"))
      await (await import("./file-job-recovery")).sweepReleasedBotJobDirectory(root, folder.name)
    else if (/^[a-f0-9-]{36}$/.test(folder.name)) await rm(dir, { recursive: true, force: true })
  }
}
