import { attachmentVisualCount } from "../../../shared/attachment-delivery"
import { automaticFigureCount, type AttachmentSelection } from "../../../shared/attachment-selection"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope } from "../../../shared/file-jobs"

/** Initialize only a newly parsed receipt. Never expand or reinterpret a recovered draft. */
export function initializeDraftSelection(file: FileAttachment, scope: FileJobScope): FileAttachment {
  const entry = file.selectionEntry
  if (!entry || !scope.fairText || entry !== scope.entry || !file.fairText || file.selection ||
      file.fileInfoOnly || file.image || /^image\//.test(file.mimeType)) return file
  return { ...file, selection: automaticDraftSelection(file, entry) }
}

function embeddedCount(file: FileAttachment) {
  return file.embeddedImages?.length ?? file.embeddedImageCount ?? 0
}

/** Bot previews share a display budget. Recipient preflight reports the actual text allocation. */
export function needsTypedSelectionReview(file: FileAttachment) {
  if (!file.selection) return false
  if (attachmentVisualCount(file)) return true
  return file.truncated && !(file.botInputId && file.fairText && file.selection.text === "auto")
}

export function automaticDraftSelection(file: FileAttachment, entry: AttachmentSelection["entry"]): AttachmentSelection {
  const figures = Array.from({ length: automaticFigureCount(file) }, (_, i) => i + 1)
  return { entry, text: "auto", figures }
}

/** Clicking a figure is an explicit image-only choice. Further clicks edit that same set. */
export function toggleDraftFigure(selection: AttachmentSelection, number: number): AttachmentSelection {
  const current = selection.text === "none" ? selection.figures : []
  const figures = current.includes(number)
    ? current.filter(value => value !== number)
    : [...current, number].sort((a, b) => a - b)
  // An empty image-only request is invalid. Only the explicit reset action can
  // opt back into sending text or an entire image-only document.
  return figures.length ? { entry: selection.entry, text: "none", figures } : selection
}

export function sentPreviewHint(file?: FileAttachment) {
  if (!file) return "这条消息没有可恢复的正文。请重新添加原文件预览。"
  if (file.fileInfoOnly || (!file.truncated && !file.selectionLocation)) return
  return "这里只显示已保留的内容。要查看或发送其他段落、图片，请重新添加原文件并核对版本。"
}

export function draftSelectionLabel(file: FileAttachment) {
  if (!file.selection) return
  const { text, figures } = file.selection
  if (text === "auto") {
    if (figures.length) return `纯图文档 · 待核对 ${figures.length} 张图`
    const count = embeddedCount(file)
    return count ? `默认不发 ${count} 张内嵌图` : undefined
  }
  if (text === "all") return figures.length ? `直发正文和 ${figures.length} 张图` : "直接发送正文"
  if (text === "none") return `仅发图 ${figures.join("、")}`
  if (text === "tail") return "仅发末尾选段"
  if (text === "head") return "仅发开头选段"
  if ("sheet" in text) return `仅发第 ${text.sheet} 张表 · ${text.range}`
  if ("kind" in text) return `仅发查找选段 · ${text.end - text.start} 字符`
  return `仅发第 ${text.start + 1}–${text.end} 字符`
}

/** Intent only changes the affordance. A question never grants additional access. */
export function suggestedTailIndex(question: string, count: number) {
  const match = /^(?:请(?:问|看|告诉我)?)?\s*(?:第([一二三四五六七八九十]|[1-9]\d{0,2})[份个篇])?(?:文件|文档|报告)?的?\s*(?:最后一[段行]|末段)(?:是(?:什么|哪一段|什么内容)|写了什么|是什么内容|内容)?[？?。！!]?$/u.exec(question.trim())
  if (!match || !count) return -1
  if (!match[1]) return count === 1 ? 0 : -1
  const ordinal = Number(match[1]) || "一二三四五六七八九十".indexOf(match[1]) + 1
  return ordinal <= count ? ordinal - 1 : -1
}

export function findDraftText(text: string, query: string, start: number, end: number, backward: boolean) {
  if (!query) return
  let index = backward
    ? (start >= query.length ? text.lastIndexOf(query, start - query.length) : -1)
    : text.indexOf(query, end)
  if (index < 0) index = backward ? text.lastIndexOf(query) : text.indexOf(query)
  return index >= 0 ? { start: index, end: index + query.length } : undefined
}

/** A textarea presents CRLF as one character. Retain original UTF-16 offsets. */
export function mapDraftRange(content: string, start: number, end: number) {
  if (start < 0 || start >= end || end > content.length) return
  let from = start, to = end
  for (let pos = content.indexOf("\r\n"); pos >= 0 && pos < to; pos = content.indexOf("\r\n", pos + 2)) {
    if (pos < from) from++
    to++
  }
  if (to > content.length || !content.slice(from, to).trim() ||
      /[\uD800-\uDBFF]/.test(content.charAt(from - 1)) ||
      /[\uD800-\uDBFF]/.test(content.charAt(to - 1))) return
  return { start: from, end: to }
}
