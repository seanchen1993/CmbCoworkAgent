import { randomUUID } from "node:crypto"
import { extname } from "node:path"
import { usesDraftExcerpt } from "../shared/attachment-selection"
import { MAX_ATTACHMENT_TOTAL_CHARS, readableAttachmentName, type FileAttachment } from "../shared/file-attachment"
import { draftSelectionPassage, projectSelection, verifySelection } from "./attachment-selection"
import { readChatDocument } from "./chat-document"
import { getFileAttachmentParserClient } from "./file-attachment-parser/client"
import type { DraftPreviewText } from "./file-attachment-parser/protocol"

export type ProjectionSource = {
  owner?: number
  bytes: Uint8Array
  signal: AbortSignal
  check(): void
}

export function failure(file: FileAttachment, reason: string) {
  return new Error("「" + readableAttachmentName(file.filename) + "」" + reason + "。请分批发送或更换模型。")
}

// Rebuild from a positive list. A draft seal covers the imported card, not any
// renderer hints, old preview references or new delivery metadata.
export function card(file: FileAttachment): FileAttachment {
  const { filename, size, mimeType, attachmentId, selection, selectionEntry } = file
  return {
    filename, size, mimeType, attachmentId, selection, selectionEntry, content: "",
    ...(file.previewOrigin ? { previewOrigin: file.previewOrigin } : {}),
    filePath: "", truncated: false, textSource: { firstAuthorOffset: null }
  }
}

async function searchProjection(
  file: FileAttachment, source: ProjectionSource, question: string, budget: number
) {
  if (budget < 512) throw failure(file, "正文超出当前可用额度")
  const { localDocumentSearch } = await import("./local-document-search")
  const content = await localDocumentSearch(file.filename, source, question, budget)
  source.check()
  if (!content) throw failure(file, "正文较长，请在问题中指定关键词或页码")
  return {
    ...card(file), content, fairText: true as const, truncated: true,
    selectionLocation: "本地检索的相关段落",
    textSource: { firstAuthorOffset: content.indexOf("】\n") + 2 }
  }
}

export async function smallText(
  file: FileAttachment, source: ProjectionSource, question?: string,
  budget = MAX_ATTACHMENT_TOTAL_CHARS, tools = false
) {
  // Preserve physical rows and column operations even on small delimited tables.
  if (tools && /\.(?:csv|tsv)$/i.test(file.filename)) return
  if (source.bytes.length > 16 * 1024 || /\.(?:rtf|doc[xm]?|xls[xmb]?|ppt|pp[ts][xm]|pdf|html?)$/i.test(file.filename)) return
  const bytes = Buffer.from(source.bytes.buffer, source.bytes.byteOffset, source.bytes.length)
  const content = readChatDocument(bytes, extname(file.filename).toLowerCase(), false, bytes.length)
  if (!content) return
  if (question && content.length > budget) return searchProjection(file, source, question, budget)
  return {
    ...card(file), content, fairText: true as const, selectionLocation: "已提取正文",
    textSource: { firstAuthorOffset: content.search(/\S/u) }
  }
}

function parserInput(file: FileAttachment, source: ProjectionSource) {
  source.check()
  return {
    kind: "bytes", fileName: file.filename, bytes: Uint8Array.from(source.bytes).buffer,
    chatFile: true, fairText: true, deferredPreview: true,
    ...(/\.xls[xm]?$/i.test(file.filename) ? { localExcerpt: true as const } : {})
  } as const
}

// Match DeferredPreview's UTF-16 offsets and ordinal map, even when that panel
// has since closed. Do not resolve pixels while checking the text or count.
export async function projection(file: FileAttachment, source: ProjectionSource,
  question?: string, budget = MAX_ATTACHMENT_TOTAL_CHARS) {
  const selection = file.selection!
  if (usesDraftExcerpt(selection.text)) {
    // Resolve only from the authenticated preview. A missing or expired sample
    // must never trigger a fresh parse or expand into automatic delivery.
    verifySelection(file, selection)
    const passage = draftSelectionPassage(file, selection.text, source.owner)
    return { count: 0, file: projectSelection(card(file), selection, passage) }
  }
  if (selection.text === "none" && !selection.figures.length)
    return { count: 0, file: { ...card(file), mimeType: "application/octet-stream", fileInfoOnly: true as const,
      selectionLocation: "仅文件名和大小" } }

  let view: DraftPreviewText | undefined
  const parsed = await getFileAttachmentParserClient("preview").parse(
    parserInput(file, source), undefined, randomUUID(), false, source.signal, snapshot => { view = snapshot }
  ).catch(() => null)
  source.check()
  if (!parsed || !view || parsed.fileInfoOnly)
    throw failure(file, "无法读取正文")
  const full = {
    ...card(file), content: view.content, truncated: view.truncated,
    fairText: true as const, textSource: parsed.textSource,
    embeddedImageCount: parsed.embeddedImageCount ?? 0, figureAnchors: view.figureAnchors,
    wordDrawingOrder: parsed.wordDrawingOrder
  }
  if (selection.text === "auto" && parsed.textSource?.firstAuthorOffset == null &&
      full.embeddedImageCount && !selection.figures.length)
    throw new Error("「" + readableAttachmentName(file.filename) +
      "」只有图片，没有可发送的正文。请换用能读取文档图片的模型，或直接添加所需图片。")
  verifySelection(full, selection)
  if (selection.text === "auto") {
    if (!selection.figures.length && question && (full.truncated || full.content.length > budget)) {
      return { count: 0, file: await searchProjection(file, source, question, budget) }
    }
    if (full.truncated || parsed.textSource?.firstAuthorOffset == null)
      throw failure(file, "无法完整发送正文")
  }
  const selected = projectSelection(full, selection, undefined, true)
  if (!selected.content.trim() && !selection.figures.length) throw failure(file, "没有可发送的正文")
  // The projection carries only the allowed labels. Omission reasons and
  // positions of unrelated drawings remain local to the draft.
  delete selected.wordDrawingOrder
  if (selection.text === "auto") selected.selectionLocation = full.embeddedImageCount
    ? "已提取正文 · 不含文档内图" : "已提取正文"
  return { file: selected, count: full.embeddedImageCount }
}

export async function readSelectedImages(
  file: FileAttachment, count: number, source: ProjectionSource
) {
  const indices = file.selection!.figures.map(value => value - 1)
  const page = { indices, count, sources: Array.from({ length: count }, (_, index) => index) }
  const parsed = await getFileAttachmentParserClient("preview").parse(
    parserInput(file, source), 1, randomUUID(), page, source.signal
  ).catch(() => null)
  source.check()
  const images = parsed?.documentImages
  if (!images || images.length !== indices.length ||
      images.some((image, i) => image.index !== indices[i] || image.sourceIndex !== indices[i]))
    throw failure(file, "所选的图片无法核实或已超过处理上限")
  return images
}
