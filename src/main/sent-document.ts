import { hasNarrowedAttachmentSelection } from "../shared/attachment-selection"
import { orderedAttachmentFiles } from "../shared/attachment-message-v2"
import {
  attachmentDisplayName,
  attachmentLabelName,
  displayedFigureNumber,
  isWordDrawingOrder,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "../shared/file-attachment"
import type { OrdinaryAttachmentInputs } from "../shared/ordinary-attachment-delivery"
import type { SentDocument, SentDocumentQuery } from "../shared/attachment-preview"

type DocumentSnapshot = { originalView?: boolean; origin?: string; parentAttachmentId?: string; label?: string; file: FileAttachment }
export type PreviewOwner = { threadId: string; check: (threadId: string, id: string) => void }
type PendingEntry = { owner: number; expires: number; preview: FileAttachment; threadId?: string }

/** Main-process handoff from budget allocation to admission. No path, bytes, or renderer lookup. */
export class PendingDocumentPreviews {
  private readonly entries = new Map<string, PendingEntry>()
  private units = 0

  constructor(private readonly limit = 64 * MAX_ATTACHMENT_TOTAL_CHARS, private readonly ttl = 30 * 60_000) {}

  private drop(key: string, entry: PendingEntry) {
    if (this.entries.delete(key)) this.units -= entry.preview.content.length
  }

  expire(now = Date.now(), owner?: number) {
    for (const [key, entry] of this.entries)
      if (entry.owner === owner || entry.expires <= now) this.drop(key, entry)
  }

  remember(owner: number, allocated: FileAttachment, source: FileAttachment, images?: PreviewOwner) {
    const key = allocated.sourceSeal
    const size = source.content.length
    if (!allocated.previewTextKey || !key || this.entries.has(key) ||
        size > this.limit || size > MAX_ATTACHMENT_TOTAL_CHARS) return
    for (const [id, entry] of this.entries) {
      if (this.units + size <= this.limit && this.entries.size < 512) break
      this.drop(id, entry)
    }
    const preview = displayFile(source)
    if (images && source.embeddedImages?.length) {
      try {
        for (const ref of source.embeddedImages) images.check(images.threadId, ref.id)
        preview.embeddedImages = source.embeddedImages
      } catch {
        // A stale draft may still have readable text. Never grant access to unowned pixels.
      }
    }
    this.entries.set(key, { owner, expires: Date.now() + this.ttl, preview, threadId: images?.threadId })
    this.units += size
  }

  // Only prevent GC between draft consumption and admission. This is not an input grant.
  holds(threadId: string, id: string) {
    const now = Date.now()
    for (const entry of this.entries.values()) {
      if (entry.threadId === threadId && entry.expires > now &&
          entry.preview.embeddedImages?.some(ref => ref.id === id)) return true
    }
    return false
  }

  take(owner: number, file: FileAttachment, seal: (file: FileAttachment) => string) {
    const key = file.sourceSeal
    if (!file.previewTextKey || !key) return
    const entry = this.entries.get(key)
    // Recompute even for text-only presentation rows, which have no image admission.
    if (!entry || entry.owner !== owner || seal(file) !== key) return
    this.drop(key, entry)
    return entry.expires > Date.now() ? entry.preview : undefined
  }
}

export const pendingDocumentPreviews = new PendingDocumentPreviews()

/** Keep the bounded selection, never the original path, parser grants or any hook output. */
export function displayFile(file: FileAttachment): FileAttachment {
  const { filename, content, mimeType, size, truncated } = file
  // A projected image may now be slot zero. Keep its original number without
  // persisting the unselected drawings or changing legacy delivery seals.
  const numbers = file.documentFigureNumbers ??
    (file.selectionLocation && !file.wordDrawingOrder ? file.selection?.figures : undefined)
  return {
    filename, filePath: "", content, mimeType, size, truncated,
    ...(file.onDemand ? { onDemand: true as const } : {}),
    ...(file.selectionLocation ? { selectionLocation: file.selectionLocation } : {}),
    ...(file.fileInfoOnly ? { fileInfoOnly: true } : {}),
    ...(Array.isArray(numbers) && numbers.length && numbers.length <= MAX_CHAT_IMAGE_REFERENCES &&
      numbers.every((n, i) => Number.isSafeInteger(n) && n > (numbers[i - 1] ?? 0) &&
        n <= MAX_CHAT_IMAGE_REFERENCES)
      ? { documentFigureNumbers: [...numbers] } : {}),
    ...(isWordDrawingOrder(file.wordDrawingOrder) && !file.selectionLocation && !numbers
      ? { wordDrawingOrder: [...file.wordDrawingOrder] } : {}),
    ...(file.figureAnchors?.length ? {
      figureAnchors: file.figureAnchors.map(({ index, start, end }) => ({ index, start, end }))
    } : {})
  }
}

function previewFile(file: FileAttachment) {
  const preview = displayFile(file)
  if (file.previewTextKey) preview.truncated = true
  if (!file.previewFigureOffsets?.length) return preview
  let cursor = 0, content = ""
  preview.figureAnchors = []
  for (const [index, offset] of file.previewFigureOffsets) {
    content += file.content.slice(cursor, offset)
    const start = content.length
    content += "【图 " + displayedFigureNumber(preview, index) + "】"
    preview.figureAnchors.push({ index, start, end: content.length })
    cursor = offset
  }
  preview.content = content + file.content.slice(cursor)
  return preview
}

/** Positions include standalone images. Their pixels remain in the existing scoped manifest. */
export function snapshotDocuments(inputs: OrdinaryAttachmentInputs,
  recover?: (file: FileAttachment) => FileAttachment | undefined,
  retain?: (position: number, refs: NonNullable<FileAttachment["embeddedImages"]>) => void,
  origin?: (file: FileAttachment) => string | undefined): (DocumentSnapshot | null)[] {
  const files = inputs.partsV2 ? orderedAttachmentFiles(inputs.partsV2, inputs.files) : inputs.files
  const documents = files.map(file => {
    if (file.image) return null
    // The direct delivery proof is stripped by displayFile. Keep only the
    // visible name when it differs from the immutable source name.
    const label = attachmentLabelName(file)
    return {
      // Automatic, unscoped and verified full-document submissions allow preview. A narrowed
      // receipt always stays limited to its committed text and selected pictures.
      originalView: !hasNarrowedAttachmentSelection([file]),
      origin: origin?.(file),
      parentAttachmentId: file.embeddedImages?.[0]?.id,
      ...(label !== file.filename ? { label } : {}),
      file: previewFile(file)
    }
  })
  // Always reserve every selected document's fallback before expanding any one file.
  let remaining = 4 * MAX_ATTACHMENT_TOTAL_CHARS -
    documents.reduce((sum, doc) => sum + (doc?.file.content.length ?? 0), 0)
  documents.forEach((doc, i) => {
    if (!doc || !files[i].previewTextKey) return
    const preview = recover?.(files[i])
    if (!preview || preview.content.length > remaining + doc.file.content.length) return
    remaining -= preview.content.length - doc.file.content.length
    if (preview.embeddedImages?.length) retain?.(i, preview.embeddedImages)
    doc.file = displayFile(preview)
  })
  return documents
}

export function readDocumentSnapshot(
  snapshots: ReturnType<typeof snapshotDocuments>, query: SentDocumentQuery
): SentDocument | null {
  const snapshot = snapshots[query.position]
  if (!snapshot || snapshot.parentAttachmentId !== query.parentAttachmentId) return null
  const { file } = snapshot
  if (file.filename !== query.filename && snapshot.label !== query.filename &&
      attachmentDisplayName(file) !== query.filename) return null
  return { file: displayFile(file) }
}
