import { attachmentVisualCount } from "../../../shared/attachment-delivery"
import { automaticFigureCount, type AttachmentSelection } from "../../../shared/attachment-selection"
import { documentFigureNumber, type FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope } from "../../../shared/file-jobs"

/** Initialize only a newly parsed receipt. Never expand or reinterpret a recovered draft. */
export function initializeDraftSelection(file: FileAttachment, scope: FileJobScope): FileAttachment {
  const entry = file.selectionEntry
  if (!entry || !scope.fairText || entry !== scope.entry || !file.fairText || file.selection ||
      file.fileInfoOnly || file.image || /^image\//.test(file.mimeType)) return file
  return { ...file, selection: automaticDraftSelection(file, entry) }
}

/** Bot previews share a display budget. Recipient preflight reports the actual text allocation. */
export function needsTypedSelectionReview(file: FileAttachment) {
  if (!file.selection) return false
  if (attachmentVisualCount(file)) return true
  return file.truncated && !(file.botInputId && file.fairText && file.selection.text === "auto")
}

export function automaticDraftSelection(file: FileAttachment, entry: AttachmentSelection["entry"]): AttachmentSelection {
  const figures = Array.from({ length: file.deferredDocument ? 0 : automaticFigureCount(file) }, (_, i) => i + 1)
  return { entry, text: "auto", figures }
}

export function draftSelectionLabel(file: FileAttachment) {
  if (!file.selection) return
  const { text, figures } = file.selection
  if (text === "auto") {
    if (figures.length) return `纯图文档 · 待核对 ${figures.length} 张图`
    return undefined
  }
  if (text === "all") return figures.length ? `直发正文和 ${figures.length} 张图` : "直接发送正文"
  if (text === "none") {
    if (!figures.length) return "仅发文件名和大小"
    const numbers = file.deferredDocument && !file.wordDrawingOrder
      ? undefined
      : figures.map((n) => documentFigureNumber(file.wordDrawingOrder, n - 1))
    if (!numbers) return `仅发所选的 ${figures.length} 张图`
    return `仅发第 ${numbers.join("、")} 张`
  }
  if (text === "tail") return "仅发末尾部分"
  if (text === "head") return "仅发开头部分"
  if ("sheet" in text) return `仅发第 ${text.sheet} 张表 · ${text.range}`
  if ("kind" in text) return `仅发指定内容 · ${text.end - text.start} 字符`
  return `仅发第 ${text.start + 1}–${text.end} 字符`
}
