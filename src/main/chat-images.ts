import { localFilePreview } from "./workspace-file-preview/local-file"
import { canPreviewOriginal, readPreviewOriginal, sentOrigin } from "./preview-origin"
import { createHash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { decodeChatImage, decodePreviewImage } from "./chat-image-decoder"
import { selectPreviewFigures, validatePreviewQuery, validateSentDocumentQuery, withPreviewRead } from "./attachment-preview"
import type { PreviewFigure, PreviewPixels, PreviewQuery, SentDocument, SentDocumentQuery } from "../shared/attachment-preview"
import { pendingDocumentPreviews, readDocumentSnapshot, snapshotDocuments } from "./sent-document"
import { ordinaryDocumentSeal } from "./ordinary-attachment-provenance"
import { createModelImageBlock } from "./models/image-request"
import { getCmbCoworkAgentDataRoot } from "./app-data-root"
import { captureMessageImageHistory, captureOrdinaryImageDraft } from "./workspace-chat-image"
import { getDb, getThreadCore } from "./db"
import { registerPendingChatAsset, type FileJobReceiptOwner } from "./db/file-job-receipts"
import { captureThreadIncarnation } from "./services/thread-incarnation"
import { openStableFileHandle, readStableFileHandleBounded } from "./services/stable-file-handle"
import type { AgentInvokeParams } from "./types"
import { validateOrdinaryAttachmentInputs, type OrdinaryAttachmentInputs } from "../shared/ordinary-attachment-delivery"
import { attachmentLabelRanges, orderedAttachmentFiles } from "../shared/attachment-message-v2"
import { chatImageMarker } from "../shared/attachment-message-parts"
import { normalizeGitWorkspacePathKey } from "../shared/workspace-path"
import { threadIncarnationKey, type ThreadIncarnationSnapshot } from "../shared/thread-incarnation"
import { MAX_CHAT_IMAGE_REFERENCES, type DraftAttachmentImage, type SubmittedChatImage, type ChatImageRef,
  type FileAttachment } from "../shared/file-attachment"
import { MAX_MODEL_REQUEST_IMAGE_BYTES } from "../shared/chat-image-budget"

const validId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const MAX_STAGED_CHAT_IMAGE_BYTES = 2 * 1024 * 1024

function isStagedChatImage(header: Buffer, size: number) {
  return header.length >= 12 && size <= MAX_STAGED_CHAT_IMAGE_BYTES &&
    header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP" &&
    header.readUInt32LE(4) + 8 === size
}

function imageDirectoryName(threadId: string, incarnation: ThreadIncarnationSnapshot) {
  return createHash("sha256").update(JSON.stringify([threadId, incarnation]))
    .digest("hex")
}

function scope(threadId: string) {
  if (typeof threadId !== "string" || !threadId) throw new Error("请先选择会话")
  const row = getThreadCore(threadId)
  if (!row) throw new Error("会话已关闭")
  return join(getCmbCoworkAgentDataRoot(), "chat-images", imageDirectoryName(threadId, captureThreadIncarnation(row)))
}

export function chatImageIdForKey(key: string) {
  const digest = createHash("sha256").update(key).digest("hex")
  return [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16),
    digest.slice(16, 20), digest.slice(20, 32)].join("-")
}

const publishingImages = new Set<string>()
const heldImageFiles = new Map<string, number>()

export function holdBotImageStage(threadId: string, deduplicationKey: string) {
  return holdImageFile(threadId, scope(threadId), chatImageIdForKey(deduplicationKey))
}

function holdImageFile(threadId: string, root: string, id: string) {
  const path = join(root, id + ".webp")
  heldImageFiles.set(path, (heldImageFiles.get(path) ?? 0) + 1)
  let released = false
  return async () => {
    if (released) return
    released = true
    const remaining = (heldImageFiles.get(path) ?? 1) - 1
    if (remaining) heldImageFiles.set(path, remaining)
    else {
      heldImageFiles.delete(path)
      await removeUnownedImage(threadId, root, id)
    }
  }
}

export async function stageChatImage(threadId: string, name: string, bytes: ArrayBuffer,
  options?: { deduplicationKey?: string; beforePublish?: () => void; draftWorkspace?: string; signal?: AbortSignal; fileJobToken?: string }):
Promise<FileAttachment> {
  const root = scope(threadId)
  const id = options?.deduplicationKey ? chatImageIdForKey(options.deduplicationKey) : randomUUID()
  const tempPath = join(root, (options?.fileJobToken ? id : randomUUID()) + ".tmp")
  const size = bytes.byteLength
  options?.signal?.throwIfAborted()
  // The private working and final names must be known before the decoder creates either file.
  if (options?.fileJobToken) registerPendingChatAsset(getDb(), options.fileJobToken, id)
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const result = await decodeChatImage(name, bytes, tempPath, options?.signal)
    if (scope(threadId) !== root) throw new Error("会话已变更")
    options?.signal?.throwIfAborted()
    options?.beforePublish?.()
    publishingImages.add(join(root, id + ".webp"))
    await rename(tempPath, join(root, id + ".webp"))
    try {
      options?.signal?.throwIfAborted()
      if (options?.draftWorkspace !== undefined) {
        options.beforePublish?.()
        getDb().run("INSERT INTO chat_image_input_owners VALUES (?, '', ?, ?)",
          [threadId, id, options.draftWorkspace])
      }
    } catch (error) {
      // A deduplicated Bot asset can already have a different holder. Its hold releases it.
      if (!options?.deduplicationKey) await rm(join(root, id + ".webp"), { force: true })
      throw error
    }
    const image: ChatImageRef = { id, filename: basename(name), width: result.width, height: result.height }
    return { image, filename: image.filename, filePath: "", content: "",
      size, mimeType: "image/webp", truncated: false }
  } finally {
    publishingImages.delete(join(root, id + ".webp"))
    await rm(tempPath, { force: true })
  }
}

export async function readChatImage(threadId: string, id: string) {
  if (typeof id !== "string" || !validId.test(id)) throw new Error("图片引用无效")
  return createModelImageBlock(await readPreviewImage(threadId, id))
}

/** Read trusted local size, including legacy receipts without image metadata. */
export function getChatImageSize(threadId: string, id: string): number | undefined {
  try { return imageSizeInScope(scope(threadId), id) } catch { return undefined }
}

function imageSizeInScope(root: string, id: string): number | undefined {
  if (typeof id !== "string" || !validId.test(id)) return undefined
  try {
    const info = lstatSync(join(root, id + ".webp"))
    if (info.isFile() && !info.isSymbolicLink() && info.size >= 12 &&
        info.size <= MAX_STAGED_CHAT_IMAGE_BYTES) return info.size
  } catch { /* A missing historical image is represented as unavailable by the planner. */ }
  return undefined
}

export function draftChatImageBytes(threadId: string, ids: readonly string[], messageId?: string) {
  let bytes = 0
  for (const id of ids) {
    assertImageInputOwner(threadId, id, messageId)
    const size = getChatImageSize(threadId, id)
    if (size === undefined) throw new Error("草稿图片已失效，请重新添加")
    bytes += size
  }
  if (bytes > MAX_MODEL_REQUEST_IMAGE_BYTES) throw new Error("草稿图片累计超过 24 MiB")
  return bytes
}

export async function readDraftChatImage(threadId: string, id: string, assertCurrent: () => void): Promise<string> {
  const assertOwner = () => {
    assertCurrent()
    assertImageInputOwner(threadId, id)
  }
  assertOwner()
  const url = await readPreviewImage(threadId, id)
  assertOwner()
  return url
}

async function readStagedImage(threadId: string, id: string): Promise<Buffer> {
  if (typeof id !== "string" || !validId.test(id)) throw new Error("图片引用无效")
  const threadDirectory = basename(scope(threadId))
  const imageRoot = join(await realpath(getCmbCoworkAgentDataRoot()), "chat-images")
  const anchor = await lstat(imageRoot, { bigint: true })
  const root = join(imageRoot, threadDirectory)
  const opened = await openStableFileHandle(root, join(root, id + ".webp"), {
    pinnedDirectory: { path: imageRoot, subpath: threadDirectory, device: anchor.dev, inode: anchor.ino },
    rejectLeafSymlink: true
  })
  try {
    const data = await readStableFileHandleBounded(opened, MAX_STAGED_CHAT_IMAGE_BYTES)
    if (!isStagedChatImage(data, data.length)) throw new Error("图片内容无效或超过预算")
    return data
  } finally {
    await opened.close()
  }
}

async function readPreviewImage(threadId: string, id: string, thumbnail = false): Promise<string> {
  const data = await readStagedImage(threadId, id)
  if (thumbnail) {
    const result = await decodePreviewImage("preview.webp", Uint8Array.from(data).buffer,
      { thumbnail: true, maxBytes: 64 * 1024 })
    if (!result.data) throw new Error("缩略图不可用")
    return "data:image/webp;base64," + Buffer.from(result.data).toString("base64")
  }
  return "data:image/webp;base64," + data.toString("base64")
}

export async function previewDraftFigures(threadId: string, query: PreviewPixels, assertCurrent: () => void) {
  validatePreviewQuery(query)
  if ((query.kind !== "thumbnail" && query.kind !== "full") || query.ids.some(id => !validId.test(id)))
    throw new Error("无效的草稿图片分页")
  return withPreviewRead(async () => {
    const selected = query.ids.map(id => ({ id, filename: "", available: true }))
    const check = () => {
      assertCurrent()
      for (const { id } of selected) assertImageInputOwner(threadId, id)
    }
    check()
    const results = await readSelectedFigures(threadId, selected, query.kind === "thumbnail")
    check()
    return results
  })
}

async function readSelectedFigures(threadId: string, selected: PreviewFigure[], thumbnail: boolean) {
  const results: PreviewFigure[] = []
  for (const item of selected) {
    if (item.available) {
      try {
        results.push({ ...item, url: await readPreviewImage(threadId, item.id, thumbnail) })
        continue
      } catch { /* Keep the figure at its original position when a file disappears. */ }
    }
    results.push({ ...item, available: false })
  }
  return results
}

interface MessageDocuments {
  binding: string
  visual: boolean
  documents: ReturnType<typeof snapshotDocuments>
}

function boundDocuments(threadId: string, display: string, json: string) {
  const scope = currentSubmissionScope(threadId)
  if (!scope) return
  let snapshot: MessageDocuments
  try { snapshot = JSON.parse(json) } catch { return }
  if (snapshot?.binding === submissionDigest([threadId, scope, display]) &&
      typeof snapshot.visual === "boolean" && Array.isArray(snapshot.documents)) return snapshot
  return undefined
}

function writeDocuments(threadId: string, scope: SubmissionScope, messageId: string, display: string,
  snapshot: Pick<MessageDocuments, "visual" | "documents">, figures: PreviewFigure[] = []) {
  const binding = submissionDigest([threadId, scope, display])
  const json = JSON.stringify({ ...snapshot, binding })
  // Keep the small manifest separate so GC and thumbnail pages don't parse document bodies.
  const local = figures.length ? JSON.stringify({ binding, visual: snapshot.visual, figures }) : null
  getDb().run(`UPDATE thread_messages SET desktop_attachment_preview=?, desktop_preview_figures=?
    WHERE thread_id=? AND message_id=?
    AND role='user' AND content_json=? AND desktop_attachment_preview IS NULL`,
    [json, local, threadId, messageId, display])
}

/** Pin the exact V2 transcript row at admission. A renamed row carries its own snapshot. */
export function persistMessageDocuments(threadId: string, messageId: string, visible: string,
  inputs: OrdinaryAttachmentInputs, visual: boolean, owner?: number) {
  if (!inputs.partsV2 || !inputs.files.some(file => !file.image)) return
  const scope = currentSubmissionScope(threadId)
  const ranges = attachmentLabelRanges(visible, inputs)
  if (!scope || !ranges) return
  const db = getDb()
  const display = db.exec(`SELECT content_json FROM thread_messages
    WHERE thread_id=? AND message_id=? AND role='user' AND desktop_attachment_preview IS NULL
    AND json_extract(content_json,'$[0].attachmentLayoutVersion')=2
    AND json_extract(content_json,'$[0].attachmentLabelRanges')=?
    AND json_extract(content_json,'$[0].text')=?`, [threadId, messageId, JSON.stringify(ranges), visible])[0]?.values[0]?.[0]
  if (typeof display !== "string") return
  const draft = inputs.files.some(file => file.previewOrigin || (owner !== undefined && file.previewTextKey))
    ? captureOrdinaryImageDraft(threadId, undefined, () => {}) : undefined
  const figures: PreviewFigure[] = []
  const documents = snapshotDocuments(inputs, file => draft && owner !== undefined
    ? pendingDocumentPreviews.take(owner, file, input => ordinaryDocumentSeal(threadId, draft, input))
    : undefined, (cardPosition, refs) => {
      if (figures.length + refs.length > MAX_CHAT_IMAGE_REFERENCES) return
      refs.forEach(({ id, filename }, figureIndex) => {
        figures.push({ id, filename, cardPosition, figureIndex, available: true })
      })
    }, file => {
      // Plain V2 rows can be unsigned. Only a verified, finalized projection
      // can bind its exact import. Never resolve an old card to a new job.
      if (!draft || !file.previewOrigin || !file.sourceSeal || file.draftTextToken ||
          file.deferredDocument || file.sourceSeal !== ordinaryDocumentSeal(threadId, draft, file))
        return undefined
      return file.previewOrigin === sentOrigin(threadId, file.attachmentId) ? file.previewOrigin : undefined
    })
  writeDocuments(threadId, scope, messageId, display, { visual, documents }, figures)
  for (const doc of documents) {
    if (doc?.origin && !doc.originalView)
      db.run("UPDATE file_job_origins SET source=json_set(source,'$.restricted',1) WHERE id=?", [doc.origin])
  }
}

/** Only matching user rows in this fork batch inherit previews. Never copy the source scope. */
export async function copyMessageDocuments(source: string, target: string, ids: string[]) {
  if (!ids.length) return
  const scope = currentSubmissionScope(target)
  if (!scope) return
  // Validate and rebind one snapshot at a time. Release each cursor before
  // writing the target so a fork never holds a page of preview bodies in JS.
  const read = getDb().prepare(`SELECT content_json, desktop_attachment_preview, desktop_preview_figures FROM thread_messages
    WHERE thread_id=? AND message_id=? AND role='user' AND desktop_attachment_preview IS NOT NULL`)
  try {
    for (const id of new Set(ids)) {
      read.bind([source, id])
      if (!read.step()) continue
      const { content_json, desktop_attachment_preview, desktop_preview_figures } = read.getAsObject()
      read.reset()
      if (typeof content_json !== "string" || typeof desktop_attachment_preview !== "string") continue
      const snapshot = boundDocuments(source, content_json, desktop_attachment_preview)
      if (!snapshot) continue
      const local = desktop_preview_figures ? localFigures(source, id) : []
      if (!local.length) writeDocuments(target, scope, id, content_json, snapshot)
      else await copyPreviewAssets(source, target, local.map(ref => ({
        ...ref, unavailable: ref.available ? undefined : true as const
      })), () => true, copied => {
        if (JSON.stringify(local) !== JSON.stringify(localFigures(source, id)) ||
            !matchesSubmissionScope(scope, currentSubmissionScope(target))) throw new Error("分叉消息已变更")
        writeDocuments(target, scope, id, content_json, snapshot,
          copied.map(({ unavailable, ...ref }) => ({ ...ref, available: !unavailable })))
      })
    }
  } finally {
    read.free()
  }
}

// Preview-only IDs never enter submission manifests, model replay, or draft grants.
function localFigures(threadId: string, messageId: string): PreviewFigure[] {
  const row = getDb().exec(`SELECT content_json, desktop_preview_figures, length(bot_input_projection)>0
    FROM thread_messages WHERE thread_id=? AND message_id=? AND role='user'
    AND desktop_attachment_preview IS NOT NULL AND desktop_preview_figures IS NOT NULL`,
    [threadId, messageId])[0]?.values[0]
  const scope = row && currentSubmissionScope(threadId)
  if (!row || !scope) return []
  const local = JSON.parse(String(row[1]))
  if (local.binding !== submissionDigest([threadId, scope, row[0]]) ||
      !Array.isArray(local.figures) || local.figures.length > MAX_CHAT_IMAGE_REFERENCES ||
      local.figures.some((ref: PreviewFigure) => !validId.test(ref.id))) return []
  const receipt = boundChatImageReceipt(threadId, messageId)
  if (local.visual ? !receipt?.attachmentDelivery || receipt.source === "bot" : receipt || !row[2]) return []
  return local.figures
}

function authorizedSnapshot(threadId: string, messageId: string, assertCurrent: () => void) {
  assertCurrent()
  const row = getDb().exec(`SELECT content_json, desktop_attachment_preview, length(bot_input_projection)>0
    FROM thread_messages WHERE thread_id=? AND message_id=? AND role='user'
    AND desktop_attachment_preview IS NOT NULL`, [threadId, messageId])[0]?.values[0]
  // A pre-snapshot V2 receipt may contain hook rewrites even between two valid image markers.
  // Never infer the document body from preparedText, a filename or a path.
  if (!row) return null
  const snapshot = boundDocuments(threadId, String(row[0]), String(row[1]))
  if (!snapshot) return null
  const receipt = boundChatImageReceipt(threadId, messageId)
  if (snapshot.visual) {
    if (!receipt?.attachmentDelivery || receipt.source === "bot") return null
  } else if (receipt || !row[2]) return null
  return { snapshot, receipt }
}

function sendingDocument(threadId: string, submission: string) {
  const key = imageSubmissionKey(threadId, submission)
  return pendingImageSubmissions.has(key) || continuingImageSubmissions.has(key)
}

export async function previewMessageDocument(threadId: string, messageId: string, query: SentDocumentQuery,
  assertCurrent: () => void): Promise<SentDocument | null> {
  validateSentDocumentQuery(query)
  const read = () => {
    const row = authorizedSnapshot(threadId, messageId, assertCurrent)
    if (!row) return
    const { snapshot, receipt } = row
    if (snapshot.visual && query.parentAttachmentId && !(receipt?.previewImages ?? receipt?.images ?? [])
      .some(ref => ref.parentAttachmentId === query.parentAttachmentId && ref.group === query.filename)) return
    const result = readDocumentSnapshot(snapshot.documents, query)
    const card = snapshot.documents[query.position]
    return result ? { result, origin: card?.origin, originalView: card?.originalView,
      submission: receipt?.submissionId } : undefined
  }
  const first = read()
  if (!first) return null
  if (first.result.file.fileInfoOnly) return first.result
  if (!await canPreviewOriginal(first.origin)) return null
  // A message or receipt can change while the filesystem request is in flight.
  const current = read()
  if (!current || current.origin !== first.origin) return null
  const { result } = current
  if (result.file.onDemand || current.originalView) {
    return withPreviewRead(async () => {
      const valid = () => {
        const latest = read()
        return latest && latest.origin === current.origin && latest.submission === current.submission &&
          latest.originalView === current.originalView && latest.result.file.onDemand === result.file.onDemand
      }
      if (!valid()) return null
      const original = () => readPreviewOriginal(current.origin)
      let bytes: Uint8Array
      let check: (() => void) | undefined
      if (result.file.onDemand) {
        const { submission } = current
        if (!submission) return null
        const { restoreSentSource } = await import("./desktop-reader/controller")
        const source = await restoreSentSource(threadId, submission, query.position + 1,
          result.file.filename, assertCurrent, original, () => sendingDocument(threadId, submission) && !!valid())
        bytes = source.bytes
        check = source.check
      } else {
        bytes = await original()
      }
      if (!valid()) return null
      const preview = await localFilePreview(result.file.filename, bytes)
      if (!await canPreviewOriginal(current.origin) || !valid()) return null
      check?.()
      result.preview = preview
      return result
    })
  }
  if (result && !query.parentAttachmentId) {
    const figures = localFigures(threadId, messageId).filter(ref => ref.cardPosition === query.position)
    if (figures.length) result.figures = figures.map(ref => ({ ...ref, id: "local:" + ref.id }))
  }
  assertCurrent()
  return result
}

export async function previewMessageFigures(threadId: string, messageId: string, query: PreviewQuery,
  assertCurrent: () => void) {
  validatePreviewQuery(query)
  if (query.kind !== "manifest" && query.ids.some(id => id.startsWith("local:"))) {
    if (!query.ids.every(id => id.startsWith("local:"))) throw new Error("预览来源不一致")
    const request = { ...query, ids: query.ids.map(id => id.slice(6)) }
    return withPreviewRead(async () => {
      const selected = () => {
        assertCurrent()
        return selectPreviewFigures(localFigures(threadId, messageId), request)
      }
      const refs = selected()
      const results = await readSelectedFigures(threadId, refs, query.kind === "thumbnail")
      if (JSON.stringify(refs) !== JSON.stringify(selected())) throw new Error("图片消息已变更")
      return results.map(ref => ({ ...ref, id: "local:" + ref.id }))
    })
  }
  const authorized = () => {
    assertCurrent()
    const receipt = boundChatImageReceipt(threadId, messageId)
    if (!receipt || receipt.source === "bot") return []
    const refs: ChatPreviewImage[] = receipt.previewImages ?? receipt.images
    if (refs.length > MAX_CHAT_IMAGE_REFERENCES) throw new Error("预览图片数量超过上限")
    return [...refs].sort((a, b) => a.slot - b.slot).map(ref => {
      const { id, filename, group, parentAttachmentId, figureIndex, cardPosition } = ref
      return { id, filename, group, parentAttachmentId, figureIndex, available: !ref.unavailable,
        ...(cardPosition !== undefined ? { cardPosition } : {}) }
    })
  }
  const manifest = (refs: PreviewFigure[]): PreviewFigure[] => {
    let total = 0
    const root = scope(threadId)
    const readable = [dirname(root), root].every(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
    return refs.map(ref => {
      const size = ref.available && readable ? imageSizeInScope(root, ref.id) : undefined
      total += size ?? 0
      if (total > MAX_MODEL_REQUEST_IMAGE_BYTES) throw new Error("图片预览总大小超过客户端资源上限")
      return { ...ref, available: size !== undefined }
    })
  }
  if (query.kind === "manifest") return manifest(authorized())
  return withPreviewRead(async () => {
    const before = authorized()
    // All 256 thumbnails together fit in 16 MiB. Only a full-size read needs the sum of the originals.
    const thumbnail = query.kind === "thumbnail"
    const selected = selectPreviewFigures(thumbnail ? before : manifest(before), query)
    const results = await readSelectedFigures(threadId, selected, thumbnail)
    if (JSON.stringify(before) !== JSON.stringify(authorized())) throw new Error("图片消息已变更")
    return results
  })
}

/** Only the approved receipt binds stored pixels to a sent user message. */
export async function readMessageChatImages(
  threadId: string, messageId: string, assertCurrent: () => void
): Promise<DraftAttachmentImage[]> {
  const manifest = () => {
    assertCurrent()
    const receipt = boundChatImageReceipt(threadId, messageId)
    if (!receipt || receipt.source === "bot") return []
    const refs: ChatPreviewImage[] = receipt.previewImages ?? receipt.images
    if (refs.length > MAX_CHAT_IMAGE_REFERENCES) throw new Error("图片引用超过客户端工作量上限")
    return refs.filter(ref => !ref.unavailable).sort((left, right) => left.slot - right.slot)
  }
  const refs = manifest()
  if (!refs.length) return []
  const images: DraftAttachmentImage[] = []
  let totalBytes = 0
  for (const ref of refs) {
    const size = getChatImageSize(threadId, ref.id)
    if (size === undefined) continue
    if (totalBytes + size > MAX_MODEL_REQUEST_IMAGE_BYTES)
      throw new Error("图片预览总大小超过客户端资源上限")
    try {
      const url = await readPreviewImage(threadId, ref.id)
      totalBytes += Buffer.byteLength(url.slice(url.indexOf(",") + 1), "base64")
      if (totalBytes > MAX_MODEL_REQUEST_IMAGE_BYTES)
        throw new Error("图片预览总大小超过客户端资源上限")
      images.push({ filename: ref.filename, url, group: ref.group })
    } catch (error) {
      if (totalBytes > MAX_MODEL_REQUEST_IMAGE_BYTES) throw error
      // Preserve existing partial-preview behavior for unavailable historical files.
    }
  }
  if (JSON.stringify(refs) !== JSON.stringify(manifest())) throw new Error("图片消息已变更")
  if (!images.length) throw new Error("图片文件不可用")
  return images
}


/** Match only the selected sidecar entries still present once after submit hooks. */
export async function approveChatImages(threadId: string, initial: string, prepared: string,
  images: SubmittedChatImage[] | undefined, messageId?: string, requireAll = false): Promise<SubmittedChatImage[]> {
  if (!images?.length) return []
  if (!Array.isArray(images) || images.length > MAX_CHAT_IMAGE_REFERENCES) throw new Error("图片引用超过客户端工作量上限")
  const ids = new Set<string>()
  const slots = new Set<number>()
  const approved: SubmittedChatImage[] = []
  const root = scope(threadId)
  for (const image of images) {
    if (!image || typeof image.id !== "string" || !validId.test(image.id) || ids.has(image.id) || slots.has(image.slot) ||
      !Number.isInteger(image.slot) || image.slot < 0 || image.slot >= MAX_CHAT_IMAGE_REFERENCES ||
      typeof image.filename !== "string" || image.filename.length > 512) throw new Error("图片引用无效")
    ids.add(image.id)
    slots.add(image.slot)
    const marker = chatImageMarker(image)
    if (initial.split(marker).length !== 2 || prepared.split(marker).length !== 2) {
      if (requireAll) throw new Error("输入处理改变了已确认的图片范围，请编辑后重新发送")
      continue
    }
    if (!(await stat(join(root, image.id + ".webp"))).isFile()) throw new Error("图片已失效，请重新添加")
    assertImageInputOwner(threadId, image.id, messageId)
    const group = typeof image.group === "string" && image.group.length <= 512 ? image.group : undefined
    const hasParent = group && typeof image.parentAttachmentId === "string" &&
      validId.test(image.parentAttachmentId) && Number.isInteger(image.figureIndex) &&
      image.figureIndex! >= 0 && image.figureIndex! < MAX_CHAT_IMAGE_REFERENCES
    approved.push({ id: image.id, slot: image.slot, filename: image.filename, group,
      ...(image.layoutVersion === 2 ? { layoutVersion: 2 } : {}),
      ...(hasParent ? { parentAttachmentId: image.parentAttachmentId, figureIndex: image.figureIndex } : {}) })
  }
  return approved
}

/** A fork keeps the figure's position even when it could not copy the source pixels. */
type ChatPreviewImage = SubmittedChatImage & { unavailable?: true; cardPosition?: number }

function previewManifest(inputs: OrdinaryAttachmentInputs, images: SubmittedChatImage[]): ChatPreviewImage[] {
  const positions = new Map<string, number>()
  if (inputs.partsV2) orderedAttachmentFiles(inputs.partsV2, inputs.files).forEach((file, i) => {
    const parent = file.embeddedImages?.[0]?.id
    if (parent) positions.set(parent, i)
  })
  return images.map(({ id, filename, slot, group, parentAttachmentId, figureIndex, layoutVersion }) => ({
    id, filename, slot, group, parentAttachmentId, figureIndex,
    ...(layoutVersion === 2 ? { layoutVersion } : {}),
    ...(parentAttachmentId && positions.has(parentAttachmentId) ? { cardPosition: positions.get(parentAttachmentId) } : {})
  }))
}

export interface ChatImageReceipt {
  images: SubmittedChatImage[]
  previewImages?: ChatPreviewImage[]
  deliveryStatus?: "pending" | "confirmed" | "rejected"
  attachmentDelivery?: import("../shared/attachment-delivery").AttachmentDeliveryScope
  preparedText?: string
  source?: "bot"
  /** Prior Bot submission whose approved pixels are referenced by this follow-up. */
  recalledFrom?: string
  submissionId?: string
}

function submissionDigest(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex")
}

type SubmissionScope = { workspace: string; incarnation: string }

function currentSubmissionScope(threadId: string): SubmissionScope | undefined {
  const row = getThreadCore(threadId)
  if (!row) return
  const metadata = JSON.parse(row.metadata || "{}") as { workspacePath?: string }
  return {
    workspace: normalizeGitWorkspacePathKey(metadata.workspacePath ?? ""),
    incarnation: threadIncarnationKey(captureThreadIncarnation(row))
  }
}

function matchesSubmissionScope(saved?: SubmissionScope, current?: SubmissionScope): boolean {
  return Boolean(saved && current && saved.workspace === current.workspace && saved.incarnation === current.incarnation)
}

/** The transport may replay an encoded body after backoff, without running middleware again. */
export function captureDesktopImageAccess(threadId: string) {
  const source = currentSubmissionScope(threadId)
  return () => {
    if (!matchesSubmissionScope(source, currentSubmissionScope(threadId)))
      throw new Error("图片消息所属工作区或会话已变更")
  }
}

function parseStoredReceipt(json: unknown) {
  const value = JSON.parse(String(json)) as (ChatImageReceipt & { phase?: SubmissionPhase; scope?: SubmissionScope }) | SubmittedChatImage[]
  if (Array.isArray(value)) return { receipt: { images: value } as ChatImageReceipt, phase: undefined, scope: undefined }
  const { phase, scope, ...receipt } = value
  return { receipt, phase, scope }
}

function approvedHistory(record: ReturnType<typeof parseStoredReceipt>, current: SubmissionScope | undefined) {
  if ((record.phase || record.scope) && !matchesSubmissionScope(record.scope, current)) return null
  if (record.phase === "reserved" || record.phase === "rejected" ||
      (record.phase === "cancelled" && record.receipt.preparedText === undefined)) return null
  return record.receipt
}

function storedImageSubmission(threadId: string, messageId: string, bySubmissionId = false) {
  // A display-ID rename moves the message binding. The original request still owns its receipt.
  const byRequest = bySubmissionId && getDb().exec(
    "SELECT request_digest, images_json FROM chat_image_messages WHERE thread_id=? AND json_extract(images_json, '$.submissionId')=?",
    [threadId, messageId]
  )[0]?.values[0]
  const row = byRequest || getDb().exec(
    "SELECT request_digest, images_json FROM chat_image_messages WHERE thread_id=? AND message_id=?",
    [threadId, messageId]
  )[0]?.values[0]
  if (!row) return
  return { digest: String(row[0]), ...parseStoredReceipt(row[1]) }
}

function writeImageReceipt(threadId: string, messageId: string, digest: string, receipt: ChatImageReceipt & { scope?: SubmissionScope }) {
  const prior = storedImageSubmission(threadId, messageId)
  if (prior) {
    if (prior.digest !== digest) throw new Error("同一消息已提交不同内容或图片")
    return prior.receipt
  }
  getDb().run(
    "INSERT INTO chat_image_messages (thread_id, message_id, request_digest, images_json) VALUES (?, ?, ?, ?)",
    [threadId, messageId, digest, JSON.stringify(receipt)]
  )
  return receipt
}

export function bindChatImages(threadId: string, messageId: string, original: string,
  requested: SubmittedChatImage[], approved: SubmittedChatImage[]) {
  return writeImageReceipt(threadId, messageId, submissionDigest([original, requested]), {
    images: approved, preparedText: original
  })
}

export type ChatImageSubmissionStatus = import("../shared/file-attachment").ChatImageSubmissionStatus
type SubmissionPhase = Exclude<ChatImageSubmissionStatus, "pending" | "unknown" | "missing"> | "reserved"
type ImageContinuationOutcome = "success" | "error" | "awaiting" | "cancelled"

type PendingImageSubmission = {
  digest: string
  assetIds: string[]
  threadId: string
  outcome: Promise<ChatImageReceipt | undefined>
}
const pendingImageSubmissions = new Map<string, PendingImageSubmission>()
const continuingImageSubmissions = new Map<string, symbol>()

function imageSubmissionKey(threadId: string, submissionId: string): string {
  return JSON.stringify([threadId, submissionId])
}

export function assertImageInputOwner(threadId: string, id: string, messageId?: string) {
  const row = getThreadCore(threadId)
  if (!row) throw new Error("会话已关闭")
  const workspace = (JSON.parse(row.metadata || "{}") as { workspacePath?: string }).workspacePath
  const owner = getDb().exec(
    "SELECT 1 FROM chat_image_input_owners WHERE thread_id=? AND asset_id=? AND workspace_key=? AND (message_id='' OR message_id=?) LIMIT 1",
    [threadId, id, normalizeGitWorkspacePathKey(workspace ?? ""), messageId ?? ""])[0]?.values.length
  if (!owner) throw new Error("图片已失效或不属于当前草稿，请重新添加")
}

export function pinQueuedChatImages(threadId: string, workspace: string | null, messageId: string, ids: string[], previousMessageId = "") {
  if (!validId.test(messageId) || previousMessageId === messageId ||
      (previousMessageId && !validId.test(previousMessageId)) || !Array.isArray(ids) || !ids.length || ids.length > MAX_CHAT_IMAGE_REFERENCES ||
      new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !validId.test(id)))
    throw new Error("图片队列引用无效")
  const db = getDb(), key = normalizeGitWorkspacePathKey(workspace ?? "")
  const previous = previousMessageId ? storedImageSubmission(threadId, previousMessageId, true) : undefined
  if (previous?.digest.startsWith("v4:") && (previousMessageId === messageId ||
      !matchesSubmissionScope(previous.scope, currentSubmissionScope(threadId)) ||
      getChatImageSubmissionStatus(threadId, previousMessageId) !== "rejected"))
    throw new Error("原附件提交尚不可编辑，请核对投递状态")
  if (previous?.digest.startsWith("v4:") && storedImageSubmission(threadId, messageId, true))
    throw new Error("请使用新的附件消息标识")
  const existing = db.exec("SELECT asset_id FROM chat_image_input_owners WHERE thread_id=? AND workspace_key=? AND message_id=?",
    [threadId, key, messageId])[0]?.values ?? []
  if (existing.length) {
    if (existing.length === ids.length && existing.every(([id]) => ids.includes(String(id)))) return
    throw new Error("队列消息图片已变更")
  }
  if (previousMessageId && !previous && db.exec("SELECT COUNT(*) FROM chat_image_input_owners " +
    "WHERE thread_id=? AND workspace_key=? AND message_id=?", [threadId, key, previousMessageId])[0]?.values[0][0] !== ids.length)
    throw new Error("原队列图片已变更")
  const args = [threadId, key, previousMessageId, JSON.stringify(ids)]
  const source = "FROM chat_image_input_owners WHERE thread_id=? AND workspace_key=? AND message_id=? AND asset_id IN (SELECT value FROM json_each(?))"
  if (db.exec("SELECT count(*) " + source, args)[0]?.values[0][0] !== ids.length) {
    // Admission transfers queue pins to the durable preview receipt before HTTP starts.
    const previews = previous?.receipt.previewImages
    if (!previous?.digest.startsWith("v4:") || !previous.receipt.attachmentDelivery || !previews || previews.length !== ids.length ||
        previews.some((ref, index) => ref.id !== ids[index]) || previous.scope?.workspace !== key)
      throw new Error("图片已失效，请重新添加")
    db.run("INSERT INTO chat_image_input_owners SELECT ?, ?, value, ? FROM json_each(?)",
      [threadId, messageId, key, JSON.stringify(ids)])
    return
  }
  db.run("INSERT OR IGNORE INTO chat_image_input_owners SELECT thread_id, ?, asset_id, workspace_key " +
    source, [messageId, ...args])
}

export async function unpinQueuedChatImages(threadId: string, messageId: string, workspace: string | null) {
  if (!validId.test(messageId)) throw new Error("图片队列引用无效")
  const db = getDb(), root = scope(threadId)
  const args = [threadId, messageId, normalizeGitWorkspacePathKey(workspace ?? "")]
  const where = "FROM chat_image_input_owners WHERE thread_id=? AND message_id=? AND workspace_key=?"
  const ids = db.exec("SELECT asset_id " + where, args)[0]?.values ?? []
  db.run("DELETE " + where, args)
  await Promise.all(ids.map(([id]) => removeUnownedImage(threadId, root, String(id))))
}

/** Release only the old queue pin. A workspace change grants no access to its files or receipt. */
export async function abandonOldWorkspaceChatImages(threadId: string, workspace: string | null,
  incarnation: string, messageId: string) {
  if (typeof messageId !== "string" || !validId.test(messageId)) throw new Error("图片队列引用无效")
  const current = currentSubmissionScope(threadId)
  if (!current || current.incarnation !== incarnation)
    throw new Error("图片所属会话已变更")
  if (current.workspace === normalizeGitWorkspacePathKey(workspace ?? ""))
    throw new Error("请在当前工作区取消图片发送")
  const record = storedImageSubmission(threadId, messageId, true)
  const key = imageSubmissionKey(threadId, record?.receipt.submissionId ?? messageId)
  if (record?.receipt.deliveryStatus === "pending" || pendingImageSubmissions.has(key) || continuingImageSubmissions.has(key))
    throw new Error("原图片消息已进入处理，请回到原工作区查看")
  await unpinQueuedChatImages(threadId, messageId, workspace)
}

async function removeUnownedImage(threadId: string, root: string, id: string) {
  const db = getDb()
  const owners = db.exec("SELECT 1 FROM chat_image_input_owners WHERE thread_id=? AND asset_id=? LIMIT 1",
    [threadId, id])[0]?.values.length
  if (owners || pendingDocumentPreviews.holds(threadId, id) || publishingImages.has(join(root, id + ".webp")) || heldImageFiles.has(join(root, id + ".webp")) || [...pendingImageSubmissions.values()].some(item =>
    item.threadId === threadId && item.assetIds.includes(id))) return
  const bound = db.exec(`SELECT 1 FROM chat_image_messages, json_each(
    CASE WHEN json_type(images_json) = 'array' THEN images_json
      ELSE coalesce(json_extract(images_json, '$.previewImages'), json_extract(images_json, '$.images')) END
  ) AS image WHERE thread_id=? AND json_extract(image.value, '$.id')=?
    AND json_extract(image.value, '$.unavailable') IS NOT 1 LIMIT 1`, [threadId, id])[0]?.values.length
  if (bound) return
  const local = db.exec(`SELECT 1 FROM thread_messages WHERE thread_id=? AND role='user'
    AND desktop_preview_figures IS NOT NULL AND instr(desktop_preview_figures, ?) > 0 LIMIT 1`,
    [threadId, '"id":"' + id + '"'])[0]?.values.length
  if (!local) await rm(join(root, id + ".webp"), { force: true })
}

export async function discardChatDraftImage(threadId: string, workspace: string | null, id: string) {
  if (typeof id !== "string" || !validId.test(id)) throw new Error("图片引用无效")
  const db = getDb(), root = scope(threadId)
  db.run("DELETE FROM chat_image_input_owners WHERE thread_id=? AND asset_id=? AND workspace_key=? AND message_id=''",
    [threadId, id, normalizeGitWorkspacePathKey(workspace ?? "")])
  if (db.getRowsModified()) await removeUnownedImage(threadId, root, id)
}

export async function recoverPendingChatAssets(owner: FileJobReceiptOwner, ids: string[]) {
  if (!ids.length) return
  const { threadId, incarnation, workspacePath } = owner
  const root = join(getCmbCoworkAgentDataRoot(), "chat-images", imageDirectoryName(threadId, incarnation))
  const key = normalizeGitWorkspacePathKey(workspacePath ?? "")
  for (const id of ids) {
    if (!validId.test(id)) throw new Error("附件作业图片标识无效")
    for (const path of [dirname(root), root]) {
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (info && !info.isDirectory()) throw new Error("待清理图片的目录已变更")
    }
    const row = getThreadCore(threadId)
    if (row && threadIncarnationKey(captureThreadIncarnation(row)) === threadIncarnationKey(incarnation))
      getDb().run("DELETE FROM chat_image_input_owners WHERE thread_id=? AND asset_id=? AND message_id='' AND workspace_key=?",
        [threadId, id, key])
    await rm(join(root, id + ".tmp"), { force: true })
    await removeUnownedImage(threadId, root, id)
  }
}

export function getChatImageSubmissionStatus(threadId: string, messageId: string): ChatImageSubmissionStatus {
  const record = storedImageSubmission(threadId, messageId, true)
  if (!record) return "missing"
  if (record.phase && !matchesSubmissionScope(record.scope, currentSubmissionScope(threadId))) return "unknown"
  const key = imageSubmissionKey(threadId, record.receipt.submissionId ?? messageId)
  const active = pendingImageSubmissions.has(key)
  const executing = active || continuingImageSubmissions.has(key)
  // A stopped run is terminal for the outbox even if the endpoint never
  // acknowledged it. Keep the pending transport receipt for replay checks.
  if (record.receipt.deliveryStatus === "pending") {
    if (executing) return "running"
    return record.phase === "cancelled" ? "cancelled" : "unknown"
  }
  if (record.receipt.deliveryStatus === "rejected") return executing ? "running" : "rejected"
  if (record.digest.startsWith("v4:") && !record.receipt.deliveryStatus &&
      record.phase !== "awaiting" && record.phase !== "cancelled") {
    if (!executing) return "rejected"
    if (record.phase === "failed" || record.phase === "succeeded" || record.phase === "rejected") return "pending"
  }
  if (!executing) {
    // A lost final graph/renderer acknowledgement cannot invalidate the provider's durable receipt.
    if (record.receipt.deliveryStatus === "confirmed" && (record.phase === "running" || record.phase === "accepted"))
      return "succeeded"
  }
  if (record.phase === "reserved") return active ? "pending" : "unknown"
  // Acceptance can precede graph startup by asynchronous runtime setup. Only a
  // released accepted receipt is eligible for a recovery submission.
  if (record.phase === "accepted" && active) return "pending"
  if (record.phase === "awaiting" || record.phase === "running") {
    if (active || continuingImageSubmissions.has(key)) return "running"
    if (record.phase === "running") return "unknown"
  }
  return record.phase ?? "unknown"
}

/** A continuation already owns the thread lease and proved this exact user ID in its checkpoint. */
function resumableImageReceipt(threadId: string, messageId: string) {
  const record = storedImageSubmission(threadId, messageId, true)
  if ((record?.phase !== "running" && record?.phase !== "awaiting") || !record.receipt.submissionId ||
      !matchesSubmissionScope(record.scope, currentSubmissionScope(threadId))) return
  return { id: record.receipt.submissionId, phase: record.phase }
}

/** Checkpoint continuations can finish the first provider submission only while its receipt proves no attempt. */
export function continuedChatAttachmentDelivery(threadId: string, messageId: string, selected = false) {
  const record = storedImageSubmission(threadId, messageId, true)
  const delivery = record?.receipt.attachmentDelivery
  if (selected && (!delivery?.routeFingerprint || record?.receipt.source === "bot"))
    throw new Error("无法核实选段消息的原始投递记录，请重新选择附件。")
  if (!record || !delivery || record.receipt.source === "bot") return
  if (!matchesSubmissionScope(record.scope, currentSubmissionScope(threadId))) throw new Error("附件投递归属已变更")
  const { assertCurrent } = captureOrdinaryImageDraft(threadId, undefined, () => {})
  if (record.receipt.deliveryStatus === "confirmed")
    return { attachmentDelivery: delivery, attachmentDeliveryPreviouslyConfirmed: true as const }
  if (record.receipt.deliveryStatus === "pending") throw new Error("附件请求的结果待核对，不能自动重发")
  if (record.receipt.deliveryStatus === "rejected") throw new Error("原附件投递已被拒绝，请作为新消息提交")
  const original = record.receipt.submissionId
  if (!original || record.phase !== "awaiting")
    throw new Error("原附件消息无法恢复投递")
  const update = (previous: string | null, next: NonNullable<ChatImageReceipt["deliveryStatus"]>) => {
    assertCurrent()
    if (!matchesSubmissionScope(record.scope, currentSubmissionScope(threadId))) throw new Error("附件投递归属已变更")
    const db = getDb()
    db.run(`UPDATE chat_image_messages SET images_json=json_set(images_json,'$.deliveryStatus',?)
      WHERE thread_id=? AND request_digest=? AND json_extract(images_json,'$.submissionId')=?
      AND json_extract(images_json,'$.phase') IN ('accepted','awaiting','running')
      AND json_extract(images_json,'$.deliveryStatus') IS ?`, [next, threadId, record.digest, original, previous])
    if (db.getRowsModified() !== 1) throw new Error("附件投递状态已变更，请核对原消息")
  }
  return { attachmentDelivery: delivery, attachmentDeliveryPreviouslyConfirmed: false as const,
    onAttachmentDeliveryAttempt: () => update(null, "pending"),
    onAttachmentDeliveryConfirmed: () => update("pending", "confirmed"),
    onAttachmentDeliveryRejected: (status: number) => {
      if (status >= 400 && status < 500 && status !== 408) update("pending", "rejected")
    } }
}

export function trackContinuedChatImageSubmission(threadId: string, messageId: string): (() => void) | undefined {
  const receipt = resumableImageReceipt(threadId, messageId)
  if (!receipt) return
  const key = imageSubmissionKey(threadId, receipt.id)
  const lease = Symbol()
  continuingImageSubmissions.set(key, lease)
  return () => {
    if (continuingImageSubmissions.get(key) === lease) continuingImageSubmissions.delete(key)
  }
}

export function settleContinuedChatImageSubmission(threadId: string, messageId: string,
  outcome: ImageContinuationOutcome) {
  const receipt = resumableImageReceipt(threadId, messageId)
  if (!receipt) return
  getDb().run(`UPDATE chat_image_messages SET images_json=json_set(images_json, '$.phase', ?)
    WHERE thread_id=? AND json_extract(images_json, '$.submissionId')=?
    AND json_extract(images_json, '$.phase')=?`,
    [outcome === "success" ? "succeeded" : outcome === "error" ? "failed" : outcome,
      threadId, receipt.id, receipt.phase])
}

export interface ChatImageAdmission {
  recovered?: ChatImageReceipt
  dispatching(): void
  confirmed(): void
  deliveryRejected(): void
  beginHook(): void
  reject(): void
  accept(preparedText: string, images: SubmittedChatImage[]): void
  start(): void
  finish(outcome: ImageContinuationOutcome | "unknown"): void
  release(): void
}

/** A persisted reservation precedes Hook execution. An abandoned reservation cannot rerun a Hook. */
export function beginChatImageSubmission(request: AgentInvokeParams):
  | { owner: ChatImageAdmission }
  | { replay: Promise<ChatImageReceipt | undefined> }
  | undefined {
  const { threadId, userMessageId, message, chatImages = [] } = request
  if (!Array.isArray(chatImages) || chatImages.length > MAX_CHAT_IMAGE_REFERENCES) throw new Error("图片引用超过客户端工作量上限")
  if (!userMessageId?.trim()) {
    if (chatImages.length || request.attachmentDelivery || request.attachmentInputs) throw new Error("图片消息缺少提交标识")
    return
  }
  const stored = storedImageSubmission(threadId, userMessageId, true)
  const key = imageSubmissionKey(threadId, userMessageId)
  const pending = pendingImageSubmissions.get(key)
  const delivery = request.attachmentDelivery
  if (Boolean(delivery) !== Boolean(request.attachmentInputs)) throw new Error("附件提交缺少冻结范围或来源")
  if (!chatImages.length && !delivery && !stored && !pending) return
  if (request.attachmentInputs) validateOrdinaryAttachmentInputs(request.attachmentInputs)
  const refs = chatImages.map(ref => {
    if (!ref || typeof ref.id !== "string" || !validId.test(ref.id) ||
      typeof ref.filename !== "string" || ref.filename.length > 512 ||
      !Number.isInteger(ref.slot) || ref.slot < 0 || ref.slot >= MAX_CHAT_IMAGE_REFERENCES) throw new Error("图片引用无效")
    return [ref.id, ref.slot, ref.filename]
  })
  const sourceScope = currentSubmissionScope(threadId)
  if (!sourceScope) throw new Error("图片消息所属会话已关闭")
  const fingerprint = [message, refs, request.modelId ?? null, request.agentMode ?? null,
    Boolean(request.managedExecution), Boolean(request.coordinatorInternalNotification)]
  const scoped = [...fingerprint, sourceScope.workspace, sourceScope.incarnation]
  const digest = delivery ? "v4:" + submissionDigest([...scoped, delivery.version, delivery.mode,
    delivery.modelId, delivery.capability, delivery.omittedImages,
    ...(delivery.routeFingerprint ? [delivery.routeFingerprint] : []), request.attachmentInputs?.userText,
    request.attachmentInputs?.allowTextOnly, request.attachmentInputs?.files.map(file => [file.filename, file.filePath,
      file.mimeType, file.size, file.truncated, file.content, file.sourceSeal, file.textSource?.firstAuthorOffset]),
    chatImages.map(ref => [ref.group, ref.parentAttachmentId, ref.figureIndex]),
    ...(request.attachmentInputs?.partsV2 ? [request.attachmentInputs.partsV2,
      request.attachmentInputs.files.map(file => file.attachmentId)] : [])])
    : "v3:" + submissionDigest(scoped)
  if (stored) {
    if (stored.scope && !matchesSubmissionScope(stored.scope, sourceScope))
      throw new Error("图片消息所属工作区或会话已变更，请回到原工作区核对")
    const expected = delivery || stored.digest.startsWith("v4:") || stored.digest.startsWith("v3:") ? digest : stored.digest.startsWith("v2:")
      ? "v2:" + submissionDigest(fingerprint) : submissionDigest([message, chatImages])
    if (stored.digest !== expected) throw new Error("同一消息已提交不同内容或图片")
  }
  if (pending) {
    if (pending.digest !== digest) throw new Error("同一消息已提交不同内容或图片")
    return { replay: pending.outcome }
  }
  if (stored && (delivery || stored.receipt.deliveryStatus || stored.phase !== "accepted" || !matchesSubmissionScope(stored.scope, sourceScope))) {
    return { replay: Promise.resolve(stored.receipt) }
  }

  const root = scope(threadId)
  const db = getDb()
  const recovered = stored?.receipt
  if (!stored) {
    if (delivery) draftChatImageBytes(threadId, chatImages.map(ref => ref.id), userMessageId)
    else for (const ref of chatImages) assertImageInputOwner(threadId, ref.id, userMessageId)
    db.run("INSERT INTO chat_image_messages (thread_id, message_id, request_digest, images_json) VALUES (?, ?, ?, ?)",
      [threadId, userMessageId, digest, JSON.stringify({ submissionId: userMessageId, phase: "reserved", scope: sourceScope, images: [] })])
  }
  let settle!: (receipt?: ChatImageReceipt) => void
  const outcome = new Promise<ChatImageReceipt | undefined>(resolve => { settle = resolve })
  pendingImageSubmissions.set(key, { digest, outcome, threadId, assetIds: chatImages.map(ref => ref.id) })
  let phase: SubmissionPhase = recovered ? "accepted" : "reserved"
  let approved = recovered
  let hookStarted = false
  function transition(next: SubmissionPhase, receipt?: ChatImageReceipt) {
    if (pendingImageSubmissions.get(key)?.outcome !== outcome ||
        !matchesSubmissionScope(sourceScope, currentSubmissionScope(threadId)))
      throw new Error("图片消息所属工作区或会话已变更")
    const payload = { ...(receipt ?? approved ?? { submissionId: userMessageId, images: [] }), scope: sourceScope, phase: next }
    db.run(`UPDATE chat_image_messages SET images_json=? WHERE thread_id=? AND request_digest=?
      AND json_extract(images_json, '$.submissionId')=? AND json_extract(images_json, '$.phase')=?
      AND json_extract(images_json, '$.deliveryStatus') IS ?`,
      [JSON.stringify(payload), threadId, digest, userMessageId!, phase, approved?.deliveryStatus ?? null])
    if (db.getRowsModified() !== 1) throw new Error("图片消息接纳状态已变更，请刷新会话")
    phase = next
  }
  function recordDelivery(next: NonNullable<ChatImageReceipt["deliveryStatus"]>) {
    if (!approved || !delivery) throw new Error("附件投递尚未接纳")
    if (next === "pending" && approved.deliveryStatus) throw new Error("附件请求已发起，请先核对原消息")
    if (next !== "pending" && approved.deliveryStatus !== "pending") throw new Error("附件投递状态已变更")
    const receipt = { ...approved, deliveryStatus: next }
    transition(phase, receipt)
    approved = receipt
  }
  return { owner: {
    recovered,
    dispatching() { recordDelivery("pending") },
    confirmed() { recordDelivery("confirmed") },
    deliveryRejected() { recordDelivery("rejected") },
    beginHook() {
      if (!matchesSubmissionScope(sourceScope, currentSubmissionScope(threadId)))
        throw new Error("图片消息所属工作区或会话已变更")
      hookStarted = true
    },
    reject() { if (phase === "reserved") transition("rejected") },
    accept(preparedText, images) {
      if (recovered) {
        if (!matchesSubmissionScope(sourceScope, currentSubmissionScope(threadId)))
          throw new Error("图片消息所属工作区或会话已变更")
        return
      }
      if (phase !== "reserved") throw new Error("图片消息所属会话已变更")
      if (delivery?.mode === "text" && images.length) throw new Error("文字投递禁止发送图片")
      if (delivery?.mode === "images" && (images.length !== chatImages.length ||
          images.some((image, i) => image.id !== chatImages[i].id || image.slot !== chatImages[i].slot)))
        throw new Error("已确认的图片范围不完整，请编辑后重新发送")
      for (const image of delivery ? chatImages : images) assertImageInputOwner(threadId, image.id, userMessageId)
      const receipt: ChatImageReceipt = { submissionId: userMessageId, preparedText, images,
        ...(delivery ? { previewImages: previewManifest(request.attachmentInputs!, chatImages),
          attachmentDelivery: delivery } : {}) }
      db.run("SAVEPOINT accept_chat_image_submission")
      try {
        transition("accepted", receipt)
        db.run("DELETE FROM chat_image_input_owners WHERE thread_id=? AND message_id=?", [threadId, userMessageId])
        db.run("DELETE FROM chat_image_input_owners WHERE thread_id=? AND message_id='' AND asset_id IN (SELECT value FROM json_each(?))",
          [threadId, JSON.stringify(chatImages.map(ref => ref.id))])
        db.run("RELEASE accept_chat_image_submission")
        approved = receipt
      } catch (error) {
        db.run("ROLLBACK TO accept_chat_image_submission")
        db.run("RELEASE accept_chat_image_submission")
        phase = "reserved"
        throw error
      }
    },
    start() {
      if (!matchesSubmissionScope(sourceScope, currentSubmissionScope(threadId)))
        throw new Error("图片消息所属工作区或会话已变更")
      if (phase === "running") return
      if (phase !== "accepted") throw new Error("图片尚未接纳，无法启动")
      transition("running")
    },
    finish(outcome) {
      if (outcome === "unknown" || !matchesSubmissionScope(sourceScope, currentSubmissionScope(threadId))) return
      if (outcome === "awaiting") {
        if (phase === "running") transition("awaiting")
        return
      }
      if (outcome === "cancelled") {
        if (phase === "reserved" || phase === "accepted" || phase === "running") {
          transition("cancelled")
          db.run("DELETE FROM chat_image_input_owners WHERE thread_id=? AND message_id=? AND workspace_key=?",
            [threadId, userMessageId, sourceScope.workspace])
        }
        return
      }
      if (phase === "reserved" && outcome === "error") transition("rejected")
      if (phase === "running" || (phase === "accepted" && outcome === "error"))
        transition(outcome === "success" ? "succeeded" : "failed")
    },
    release() {
      if (pendingImageSubmissions.get(key)?.outcome !== outcome) return
      try {
        if (phase === "reserved" && !hookStarted && matchesSubmissionScope(sourceScope, currentSubmissionScope(threadId)))
          transition("rejected")
      } finally {
        pendingImageSubmissions.delete(key)
        settle(approved)
        for (const ref of chatImages) {
          void removeUnownedImage(threadId, root, ref.id).catch(error =>
            console.warn("[ChatImages] Unable to release staged image", error?.code))
        }
      }
    }
  } }
}

export function boundChatImages(threadId: string, messageId: string): SubmittedChatImage[] {
  return boundChatImageReceipt(threadId, messageId)?.images ?? []
}

/** null denotes a durable reservation with no approved input. */
export function chatImageHistoryProjection(threadId: string, messageId: string): ChatImageReceipt | null | undefined {
  const record = storedImageSubmission(threadId, messageId)
  return record && approvedHistory(record, currentSubmissionScope(threadId))
}

type ChatImageHistoryReceipt = Omit<ChatImageReceipt, "deliveryStatus"> & {
  deliveryStatus?: import("../shared/attachment-delivery").AttachmentReceiptStatus
}

export function getChatImageHistoryProjections(threadId: string, ids: readonly string[]) {
  const results = new Map<string, ChatImageHistoryReceipt | null>()
  if (!ids.length) return results
  const rows = getDb().exec(`SELECT message_id, images_json FROM chat_image_messages
    WHERE thread_id=? AND message_id IN (SELECT value FROM json_each(?))`, [threadId, JSON.stringify(ids)])[0]?.values ?? []
  const current = rows.length ? currentSubmissionScope(threadId) : undefined
  for (const [id, json] of rows) {
    const record = parseStoredReceipt(json)
    const receipt = approvedHistory(record, current)
    let projected: ChatImageHistoryReceipt | null = receipt
    if (receipt?.attachmentDelivery && !sendingDocument(threadId, receipt.submissionId ?? String(id))) {
      if (receipt.deliveryStatus === "pending")
        projected = { ...receipt, deliveryStatus: record.phase === "cancelled" ? "stopped-unconfirmed" : "unknown" }
      else if (!receipt.deliveryStatus && record.phase !== "awaiting")
        projected = { ...receipt, deliveryStatus: record.phase === "cancelled" ? "stopped-unsent" : "not-attempted" }
    }
    results.set(String(id), projected)
  }
  return results
}

/** Submission IDs survive the renderer replacing an optimistic display message ID. */
export function chatImageSubmissionReceipt(threadId: string, submissionId: string): ChatImageReceipt | undefined {
  const record = storedImageSubmission(threadId, submissionId, true)
  return (record && approvedHistory(record, currentSubmissionScope(threadId))) ?? undefined
}

export function boundChatImageReceipt(threadId: string, messageId: string): ChatImageReceipt | undefined {
  return chatImageHistoryProjection(threadId, messageId) ?? undefined
}

/** Preview ownership survives rejected/ambiguous submissions. Only confirmed input enters later model history. */
export function getUnconfirmedDesktopAttachmentMessageIds(threadId: string, messageIds: readonly string[],
  activeMessageId?: string): Set<string> {
  const blocked = new Set<string>()
  if (!messageIds.length) return blocked
  const requested = new Set(messageIds)
  const rows = getDb().exec(`WITH wanted(id) AS (SELECT value FROM json_each(?))
    SELECT message_id, request_digest, images_json FROM chat_image_messages
    WHERE thread_id=? AND (message_id IN (SELECT id FROM wanted)
      OR json_extract(images_json,'$.submissionId') IN (SELECT id FROM wanted))
    AND (request_digest LIKE 'v4:%' OR request_digest LIKE 'omitted:%'
      OR json_type(images_json,'$.attachmentDelivery')='object')`,
    [JSON.stringify([...requested]), threadId])[0]?.values ?? []
  const current = rows.length ? currentSubmissionScope(threadId) : undefined
  for (const [id, , json] of rows) {
    const { receipt, phase, scope } = parseStoredReceipt(json)
    if (receipt.source === "bot") continue
    const aliases = [String(id), ...(receipt.submissionId ? [receipt.submissionId] : [])]
    const active = activeMessageId !== undefined && aliases.includes(activeMessageId)
    if (matchesSubmissionScope(scope, current) && (receipt.deliveryStatus === "confirmed" ||
        (active && receipt.deliveryStatus !== "rejected" && ["accepted", "awaiting", "running"].includes(phase ?? "")))) continue
    for (const alias of aliases) if (requested.has(alias)) blocked.add(alias)
  }
  return blocked
}

/** A stale checkpoint declaration does not require an image-capable model. */
export async function hasReadableDesktopChatImages(threadId: string, messageIds: readonly string[], activeMessageId?: string): Promise<boolean> {
  if (!messageIds.length) return false
  const root = scope(threadId)
  const blocked = getUnconfirmedDesktopAttachmentMessageIds(threadId, messageIds, activeMessageId)
  for (const messageId of messageIds) {
    if (blocked.has(messageId)) continue
    const receipt = boundChatImageReceipt(threadId, messageId)
    if (!receipt || receipt.source === "bot") continue
    for (const ref of receipt.images) {
      if (!validId.test(ref.id)) continue
      const path = join(root, ref.id + ".webp")
      try {
        const file = await open(path)
        try {
          const info = await file.stat()
          if (!info.isFile() || info.size < 12 || info.size > MAX_STAGED_CHAT_IMAGE_BYTES) continue
          const header = Buffer.alloc(12)
          const { bytesRead } = await file.read(header, 0, header.length, 0)
          if (bytesRead === header.length && isStagedChatImage(header, info.size)) return true
        } finally {
          await file.close()
        }
      } catch {
        // A separate history turn can still have valid image evidence.
      }
    }
  }
  return false
}

export function bindBotChatImages(threadId: string, messageId: string, original: string,
  preparedText: string, images: SubmittedChatImage[], recalledFrom?: string) {
  const fingerprint = submissionDigest([messageId, original, images.map(item => [item.id, item.slot, item.filename]),
    ...(recalledFrom ? [recalledFrom] : [])])
  return writeImageReceipt(threadId, messageId, "bot:" + fingerprint, {
    images, preparedText, source: "bot", ...(recalledFrom ? { recalledFrom } : {})
  })
}

export async function copyBoundChatImages(source: string, target: string, messageId: string) {
  const receipt = chatImageHistoryProjection(source, messageId)
  if (receipt === undefined || receipt?.source === "bot") return
  if (receipt === null) {
    const digest = "omitted:" + submissionDigest([source, messageId])
    const json = JSON.stringify({ phase: "rejected", images: [] })
    getDb().run("INSERT OR IGNORE INTO chat_image_messages VALUES (?, ?, ?, ?)", [target, messageId, digest, json])
    return
  }
  const refs: ChatPreviewImage[] = receipt.previewImages ?? receipt.images
  const delivered = new Set(receipt.images.map(ref => ref.id))
  await copyPreviewAssets(source, target, refs,
    ref => Boolean(receipt.attachmentDelivery && !delivered.has(ref.id)), previews => {
    if (JSON.stringify(receipt) !== JSON.stringify(chatImageHistoryProjection(source, messageId))) throw new Error("分叉消息已变更")
    writeImageReceipt(target, messageId, "fork:" + submissionDigest([source, messageId, previews, receipt.attachmentDelivery]), {
      // Keep local preview ownership, but a fork cannot inherit the prepared
      // model body of a rejected, interrupted or otherwise unconfirmed request.
      preparedText: !receipt.attachmentDelivery || receipt.deliveryStatus === "confirmed"
        ? receipt.preparedText : undefined, images: receipt.images,
      ...(receipt.attachmentDelivery ? { previewImages: previews, attachmentDelivery: receipt.attachmentDelivery,
        deliveryStatus: receipt.deliveryStatus } : {}),
      scope: currentSubmissionScope(target)
    })
  })
}

async function copyPreviewAssets<T extends { id: string; unavailable?: true }>(
  source: string, target: string, refs: T[], optional: (ref: T) => boolean, commit: (copied: T[]) => void
) {
  if (refs.some(ref => !validId.test(ref.id))) throw new Error("图片引用无效")
  const assertSource = captureMessageImageHistory(source, undefined, () => {}).assertCurrent
  const assertTarget = captureOrdinaryImageDraft(target, undefined, () => {}).assertCurrent
  const root = scope(target)
  const previews: T[] = []
  // A startup sweep may run between the first copy and committing the fork's receipt.
  const release: Array<() => Promise<void>> = []
  try {
    if (refs.length) await mkdir(root, { recursive: true, mode: 0o700 })
    for (const ref of refs) {
      assertSource()
      assertTarget()
      const previewOnly = optional(ref)
      if (previewOnly && ref.unavailable) {
        previews.push(ref)
        continue
      }
      let data: Buffer
      try {
        data = await readStagedImage(source, ref.id)
      } catch (error) {
        // A dangling symlink can also fail realpath with ENOENT. Only a genuinely absent
        // preview is optional; never grant the fork access to another file under that ID.
        if (!previewOnly || (error as NodeJS.ErrnoException).code !== "ENOENT" ||
            lstatSync(join(scope(source), ref.id + ".webp"), { throwIfNoEntry: false })) throw error
        previews.push({ ...ref, unavailable: true })
        continue
      }
      assertSource()
      assertTarget()
      if (!(await lstat(root)).isDirectory() || !(await lstat(dirname(root))).isDirectory())
        throw new Error("分叉图片目录已变更")
      release.push(holdImageFile(target, root, ref.id))
      const temporary = join(root, randomUUID() + ".tmp")
      const handle = await open(temporary, "wx", 0o600)
      try {
        try { await handle.writeFile(data) } finally { await handle.close() }
        assertSource()
        assertTarget()
        await rename(temporary, join(root, ref.id + ".webp"))
      } finally { await rm(temporary, { force: true }) }
      previews.push(ref)
    }
    assertSource()
    assertTarget()
    commit(previews)
  } finally {
    await Promise.all(release.map(finish => finish()))
  }
}

export function captureImageScopeCleanup(threadId: string) {
  const root = scope(threadId)
  return () => rm(root, { recursive: true, force: true })
}

/** Recover interrupted removal and decoder writes under the private image root. */
export async function sweepChatImageStorage() {
  const root = join(getCmbCoworkAgentDataRoot(), "chat-images")
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return
  const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const folders = entries.filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
  if (!folders.length) return
  const rows = getDb().exec("SELECT thread_id, created_at, metadata FROM threads")[0]?.values ?? []
  const live = new Map(rows.map(([id, created, metadata]) => [imageDirectoryName(String(id), captureThreadIncarnation({
    created_at: Number(created), metadata: typeof metadata === "string" ? metadata : null
  })), String(id)] as const))
  for (const folder of folders) {
    const path = join(root, folder.name)
    if (!live.has(folder.name)) {
      await rm(path, { recursive: true, force: true })
      continue
    }
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".webp") && validId.test(entry.name.slice(0, -5))) {
        const id = entry.name.slice(0, -5)
        await removeUnownedImage(live.get(folder.name)!, path, id)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(".tmp") || !validId.test(entry.name.slice(0, -4))) continue
      const file = join(path, entry.name)
      const info = await stat(file).catch(() => undefined)
      if (info && Date.now() - info.mtimeMs > 60 * 60 * 1000) await rm(file, { force: true })
    }
  }
}
