import {
  INLINE_DOCUMENT_LOCATION, attachmentSelectionSchema, automaticFigureCount, usesDraftExcerpt, type AttachmentSelection
} from "../shared/attachment-selection"
import { resolveSheetRange } from "../shared/sheet-range"
import { getDraftExcerpt, resolveDraftSearch } from "./draft-excerpts"
import { documentFigureNumber, isWordDrawingOrder, type FileAttachment } from "../shared/file-attachment"
import type { DraftExcerpt } from "../shared/file-jobs"

const invalid = "附件选区与原始版本不一致，请重新选择"

export function verifySelection(
  file: FileAttachment,
  request?: AttachmentSelection,
  replay = false
) {
  if (!file.selectionEntry && !request) return
  const parsed = attachmentSelectionSchema.safeParse(request)
  if (!parsed.success || parsed.data.entry !== file.selectionEntry || !file.fairText ||
      file.fileInfoOnly || file.image || (file.draftImageOnly && (!file.draftTextToken || file.botInputId)))
    throw new Error(invalid)
  const { entry, text, figures } = parsed.data
  const disabled = process.env.CMB_ATTACHMENT_V2_DISABLED?.split(",").map(name => name.trim())
  if (!replay && (process.env.CMB_ATTACHMENT_D41_DISABLED === "1" ||
      disabled?.includes("all") || disabled?.includes(entry)))
    throw new Error("当前入口不支持选段，请保留草稿或重新选择")
  const count = file.embeddedImageCount ?? file.embeddedImages?.length ?? 0
  if (file.documentFigureNumbers !== undefined ||
      (file.wordDrawingOrder !== undefined && (!isWordDrawingOrder(file.wordDrawingOrder) ||
        file.wordDrawingOrder.filter(reason => reason === null).length !== count)) ||
      figures.some(n => n > count) || (text === "none" && !figures.length) ||
      (text === "all" && figures.length !== count) ||
      (text === "auto" && figures.length !== automaticFigureCount(file)))
    throw new Error(invalid)
  if (typeof text === "object" && "sheet" in text && !/\.xlsx?$/i.test(file.filename))
    throw new Error(invalid)
  if (figures.length && (usesDraftExcerpt(text) ||
      (typeof text === "object" && (!("start" in text) || file.mimeType === "application/pdf" ||
        figures.some(n => !file.figureAnchors?.some(anchor => anchor.index === n - 1 &&
          anchor.start >= text.start && anchor.end <= text.end))))))
    throw new Error("无法验证所选图片是否在正文选区内，请单独选择图片")
  if (text === "all" && file.truncated)
    throw new Error("无法确认完整正文，请重新添加原文件")
  return parsed.data
}

export function draftSelectionPassage(
  file: Pick<FileAttachment, "draftTextToken" | "botInputId">,
  text: AttachmentSelection["text"],
  owner?: number
) {
  if (!usesDraftExcerpt(text)) return
  const excerpt = getDraftExcerpt(file, owner)
  if (!excerpt) throw new Error("附件选区已失效，请重新添加原文件")
  if (text === "head" || text === "tail") return excerpt[text]
  if (typeof text === "object" && "sheet" in text) return resolveSheetRange(excerpt.workbook, text)
  if (typeof text === "object" && "kind" in text) return resolveDraftSearch(excerpt, text)
  throw new Error(invalid)
}

function splitsCharacter(value: string, offset: number) {
  return offset > 0 && offset < value.length && /[\uD800-\uDBFF]/.test(value[offset - 1])
}

/** A projection is computed from the verified parser output, never from submitted excerpt text.
 * Drop generated labels by their anchor positions only, preserving author-written lookalikes. */
export function projectSelection(
  file: FileAttachment,
  selection: AttachmentSelection,
  passage?: DraftExcerpt["tail"],
  separateOmittedFigures = false
): FileAttachment {
  const { text, figures } = selection
  const indices = figures.map(n => n - 1)
  const offsets = typeof text === "object" && "start" in text && !("kind" in text) ? text : undefined
  const start = offsets?.start ?? 0
  const end = offsets?.end ?? file.content.length
  if (end > file.content.length || splitsCharacter(file.content, start) ||
      splitsCharacter(file.content, end)) throw new Error(invalid)

  let content = ""
  let location: string
  let first: number | null = null
  const anchors: NonNullable<FileAttachment["figureAnchors"]> = []
  if (usesDraftExcerpt(text)) {
    if (!passage?.text.trim()) throw new Error("该段落已失效或无法核实，请重新选择原文件")
    content = passage.text
    first = content.search(/\S/u)
    location = passage.location
  } else if (text === "none") {
    location = "不含正文"
  } else {
    location = typeof text === "object" ? `第 ${start + 1}–${end} 个字符` :
      text === "all" ? "已提取正文" : figures.length ? "纯图文档" : "按可用额度发送正文"
    const offset = file.textSource?.firstAuthorOffset
    const append = (from: number, to: number) => {
      if (offset != null && first == null && to > offset) {
        const begin = Math.max(from, offset)
        const match = file.content.slice(begin, to).search(/\S/u)
        if (match >= 0) first = content.length + begin - from + match
      }
      content += file.content.slice(from, to)
    }
    let cursor = start
    for (const anchor of file.figureAnchors ?? []) {
      if (anchor.end <= start || anchor.start >= end) continue
      if (anchor.start < cursor || anchor.end > end)
        throw new Error("选区切断了文档图片标记，请重新添加原文件")
      append(cursor, anchor.start)
      const index = indices.indexOf(anchor.index)
      if (index >= 0) {
        const at = content.length
        content += file.content.slice(anchor.start, anchor.end)
        anchors.push({ index, start: at, end: content.length })
      } else if (separateOmittedFigures && anchor.end < end &&
          /\S$/u.test(content) && /\S/u.test(file.content[anchor.end])) {
        // Never turn adjacent "3" and "2" into "32" when omitting a picture.
        // Old receipt projections retain their original byte representation.
        content += "\n"
      }
      cursor = anchor.end
    }
    append(cursor, end)
  }
  if (typeof text === "object" && !content.trim() && !figures.length)
    throw new Error("所选位置没有正文，请重新添加原文件")
  const documentFigureNumbers = file.wordDrawingOrder && indices.length
    ? indices.map(index => documentFigureNumber(file.wordDrawingOrder, index))
    : undefined
  if (figures.length) location += " · 图 " + (documentFigureNumbers ?? figures).join("、")
  else if (file.embeddedImageCount || file.embeddedImages?.length) location += " · 不含文档内图"
  return {
    ...file,
    filePath: "",
    selection,
    selectionLocation: selection.inline ? INLINE_DOCUMENT_LOCATION : location,
    content,
    textSource: { firstAuthorOffset: first },
    truncated: file.truncated || (text !== "auto" && text !== "all"),
    figureAnchors: anchors,
    ...(documentFigureNumbers ? { documentFigureNumbers } : {}),
    embeddedImageCount: indices.length,
    embeddedImages: file.embeddedImages && indices.length
      ? indices.map(i => file.embeddedImages![i]) : undefined,
    embeddedImageSources: file.embeddedImageSources && indices.map(i => file.embeddedImageSources![i]),
    previewImageBytes: file.previewImageBytes && indices.map(i => file.previewImageBytes![i])
  }
}
