import { randomUUID } from "node:crypto"
import { INLINE_DOCUMENT_LOCATION } from "../shared/attachment-selection"
import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS, type FileAttachment } from "../shared/file-attachment"
import { allocateAttachmentText, fitDocumentExcerpt } from "./attachment-allocation"
import type { PendingDocumentPreviews, PreviewOwner } from "./sent-document"
import { draftSelectionPassage, projectSelection, verifySelection } from "./attachment-selection"

type Seal = (file: FileAttachment) => string
type Candidate = {
  owner: number
  draft: string
  expires: number
  file: FileAttachment
}

// Retain only a missing suffix's source, not every uploaded file. Even a draft
// of 256 maximally compressed documents fits under the per-draft text limit.
const draftUnits = MAX_ATTACHMENT_PICKER_FILES * MAX_ATTACHMENT_TOTAL_CHARS
const invalid = "附件草稿版本或来源已变化，请重新选择。"

/** Process-local and disposable. A signed preview can still be used after restart. */
export class DraftTextCandidates {
  private readonly entries = new Map<string, Candidate>()
  private units = 0

  constructor(private readonly maxUnits = draftUnits * 2, private readonly ttl = 60 * 60 * 1000) {}

  get count() { return this.entries.size }

  private drop(token: string, item: Candidate) {
    this.entries.delete(token)
    this.units -= item.file.content.length
  }

  release(owner: number, token: string) {
    const item = this.entries.get(token)
    if (item?.owner === owner) this.drop(token, item)
  }

  clearOwner(owner: number) {
    for (const [key, item] of this.entries) if (item.owner === owner) this.drop(key, item)
  }

  expire(now = Date.now()) {
    for (const [key, item] of this.entries) if (item.expires <= now) this.drop(key, item)
  }

  preview(owner: number, draft: string, file: FileAttachment, limit: number, seal: Seal) {
    const token = randomUUID()
    const preview = { ...fitDocumentExcerpt(file, limit, "preview"), fairText: true as const, draftTextToken: token }
    preview.sourceSeal = seal(preview)
    if (file.content.length <= limit) return preview
    this.expire()
    const size = file.content.length
    if (this.entries.size >= MAX_ATTACHMENT_PICKER_FILES * 2 || this.units + size > this.maxUnits)
      return preview
    let used = 0
    for (const item of this.entries.values()) if (item.draft === draft) used += item.file.content.length
    if (used + size <= draftUnits) {
      this.entries.set(token, { owner, draft, file, expires: Date.now() + this.ttl })
      this.units += size
    }
    return preview
  }

  allocate(owner: number, draft: string, files: FileAttachment[], budget: number, seal: Seal,
    previewOnly = false, textOnly = false, pending?: PendingDocumentPreviews,
    inline?: ReadonlyMap<string, string>, images?: PreviewOwner): FileAttachment[] {
    const seen = new Set<string>()
    const candidates = files.map(file => {
      if (file.inlineKey !== undefined || file.selection?.inline !== undefined) throw new Error(invalid)
      const token = file.draftTextToken
      if ((file.selectionEntry || file.selection || file.selectionLocation) &&
          (!token || file.selectionLocation !== undefined)) throw new Error(invalid)
      if (!token && !file.fairText) return file
      if (typeof token !== "string" || token.length !== 36 || seen.has(token) ||
          file.fairText !== true || !file.attachmentId || file.fileInfoOnly || file.image ||
          !file.sourceSeal || file.sourceSeal !== seal(file)) throw new Error(invalid)
      seen.add(token)
      const item = this.entries.get(token)
      if (!item) return file
      if (item.owner !== owner || item.draft !== draft ||
          item.file.attachmentId !== file.attachmentId) throw new Error(invalid)
      if (item.expires <= Date.now()) {
        this.drop(token, item)
        return file
      }
      return { ...file, ...item.file, visualNotice: item.file.visualNotice, fairText: true as const }
    })
    const selected = candidates.map(file => {
      const selection = verifySelection(file, file.selection)
      if (!selection) return file
      const passage = draftSelectionPassage({ draftTextToken: file.draftTextToken }, selection.text, owner)
      return projectSelection(file, selection, passage)
    })
    return allocateAttachmentText(selected, budget, textOnly).map((file, position) => {
      if (!file.draftTextToken) return file
      const output = { ...file }
      // Automatic delivery omits embedded images. Preserve the sealed, pre-projection
      // document for the local viewer only. Never expand an explicit selection.
      const original = candidates[position]
      const localFigures = file.selection?.text === "auto" && !file.selection.figures.length &&
        Boolean(original.embeddedImages?.length)
      delete output.draftImageOnly
      if (!previewOnly) {
        const key = inline?.get(file.draftTextToken)
        if (key && output.selection?.text === "auto" && !output.selection.figures.length) {
          output.inlineKey = key
          output.selectionLocation = INLINE_DOCUMENT_LOCATION
          output.selection = { ...output.selection, inline: true }
        }
        delete output.inlineAvailable
        delete output.draftTextToken
        delete output.fairText
        if (pending && (localFigures || (selected[position].content !== output.content &&
            (output.truncated || !output.content)))) output.previewTextKey = randomUUID()
        // textView removed parser-owned labels before budgeting. Keep their positions
        // in the admitted prefix without putting the labels back in the model input.
        const anchors = selected[position].figureAnchors
        if (textOnly && anchors?.length && !output.figureAnchors?.length) {
          const offsets: [number, number][] = []
          let removed = 0
          for (const { index, start, end } of anchors) {
            if (start - removed > output.content.length) break
            offsets.push([index, start - removed])
            removed += end - start
          }
          if (offsets.length) output.previewFigureOffsets = offsets
        }
      }
      output.sourceSeal = seal(output)
      if (output.previewTextKey) pending?.remember(owner, output, localFigures ? original : selected[position],
        localFigures ? images : undefined)
      return output
    })
  }
}
