import { attachmentVisualCount, hasAuthoredAttachmentText } from "../shared/attachment-delivery"
import { automaticFigureCount } from "../shared/attachment-selection"
import { MAX_ATTACHMENT_TOTAL_CHARS, type FileAttachment } from "../shared/file-attachment"

/** Keep only complete figure anchors and authored text in a shorter, pre-seal excerpt. */
export function fitDocumentExcerpt<T extends FileAttachment>(file: T, maxLength: number,
  phase: "preview" | "delivery" = "delivery"): T {
  if (file.content.length <= maxLength) return file
  const end = completePrefix(file, maxLength)
  const offset = file.textSource?.firstAuthorOffset
  return {
    ...file, content: file.content.slice(0, end), truncated: true,
    ...(phase === "preview" && file.selectionEntry && automaticFigureCount(file)
      ? { draftImageOnly: true as const } : {}),
    figureAnchors: file.figureAnchors?.filter(anchor => anchor.end <= end),
    ...(phase === "delivery" && file.figureAnchors?.some(anchor => anchor.end > end) &&
        !file.visualNotice?.includes("部分图片没有对应") ? {
      visualNotice: [file.visualNotice, "正文已截断，部分图片没有对应的正文位置。"].filter(Boolean).join(" ")
    } : {}),
    textSource: { firstAuthorOffset: offset != null && offset < end ? offset : null }
  }
}

function completePrefix(file: FileAttachment, length: number) {
  if (length >= file.content.length) return file.content.length
  const anchor = file.figureAnchors?.find(a => a.start < length && length < a.end)
  const end = anchor?.start ?? length
  return end && /[\uD800-\uDBFF]/.test(file.content[end - 1]) ? end - 1 : end
}

/** Match V2 text compilation. Remove only parser-owned markers, never literal lookalikes.
 * Keep the original candidate and all image references for re-planning and consent. */
function textView(file: FileAttachment): FileAttachment {
  if (!attachmentVisualCount(file)) return file
  if (!hasAuthoredAttachmentText(file)) {
    return { ...file, content: "", figureAnchors: [], textSource: { firstAuthorOffset: null } }
  }
  if (!file.figureAnchors?.length) return file
  let cursor = 0, content = "", removedBeforeAuthor = 0
  const first = file.textSource?.firstAuthorOffset
  for (const anchor of file.figureAnchors) {
    content += file.content.slice(cursor, anchor.start)
    if (first != null && anchor.end <= first) removedBeforeAuthor += anchor.end - anchor.start
    cursor = anchor.end
  }
  return { ...file, content: content + file.content.slice(cursor), figureAnchors: [],
    textSource: first == null ? file.textSource : { firstAuthorOffset: first - removedBeforeAuthor } }
}

/** Equalize complete prefixes, accounting for immutable old receipts first. */
export function allocateAttachmentText(files: readonly FileAttachment[], budget: number,
  textOnly = false): FileAttachment[] {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new Error("附件正文额度无效")
  let left = Math.min(budget, MAX_ATTACHMENT_TOTAL_CHARS)
  const output = files.slice()
  type Candidate = { file: FileAttachment; index: number; first: number; used: number; key: string }
  const pending: Candidate[] = []
  for (const [index, original] of files.entries()) {
    if (!original.fairText || !original.content.length || original.fileInfoOnly || original.image) {
      left -= original.content.length
      continue
    }
    const file = textOnly ? textView(original) : original
    output[index] = file
    if (!file.content.length) continue
    if (file.selection && file.selection.text !== "auto") {
      left -= file.content.length
      continue
    }
    const first = textOnly && attachmentVisualCount(file) ? file.textSource?.firstAuthorOffset ?? 0 : 0
    pending.push({ file, index, first, used: 0, key: file.botInputId ?? file.attachmentId ?? file.filename })
  }
  if (left < 0) throw new Error("已保留的附件正文超过当前模型可用额度，请调整模型或移除附件。")
  if (pending.reduce((sum, item) => sum + item.file.content.length, 0) <= left) return output

  // Find the largest common prefix limit that fits. Increasing an already rounded
  // length by a share can otherwise starve an emoji or a leading figure forever.
  const prefix = (item: Candidate, limit: number) => {
    const end = completePrefix(item.file, limit)
    return end <= item.first ? 0 : end
  }
  let low = 0, high = left
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (pending.reduce((total, item) => total + prefix(item, mid), 0) <= left) low = mid
    else high = mid - 1
  }
  for (const item of pending) {
    item.used = prefix(item, low)
    left -= item.used
  }
  while (left) {
    let best: Candidate | undefined
    let next = 0
    for (const item of pending) {
      const { file, used, first } = item
      if (used >= file.content.length) continue
      const start = used || first
      const end = file.figureAnchors?.find(a => a.start === start)?.end ??
        start + (file.content.codePointAt(start)! > 0xffff ? 2 : 1)
      if (end - used > left) continue
      if (!best || used < best.used || (used === best.used && item.key < best.key)) {
        best = item
        next = end
      }
    }
    if (!best) break
    left -= next - best.used
    best.used = next
  }
  for (const { file, index, used } of pending) output[index] = fitDocumentExcerpt(file, used)
  return output
}
