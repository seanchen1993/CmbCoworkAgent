import type { FileAttachment } from "../../shared/file-attachment"
import { continuesRecord, type GrantedDocument } from "../attachment-reader/round"

export const unavailableText = "无法继续读取原件。如需核对全文，请重新添加文件或按章节发送。"

export function completeDirectText(file: FileAttachment) {
  return !!(file.deferredDelivery || file.botDocumentVersion === 2) && !file.fileInfoOnly &&
    !file.onDemand && !file.inlineKey && !file.truncated &&
    !!file.content.trim() && (file.selection?.text === "auto" || file.selection?.text === "all")
}

export class NoPageText extends Error {
  constructor(readonly count: number, readonly indexed: number) {
    super("已索引页面没有可提取的正文。")
  }
}

export type ReviewPage = {
  position: number
  first: number
  last: number
  total: number
  text: string
  continuation: boolean
  coverage?: { pageCount: number; indexedPageCount: number; pagesWithText: number }
}

// This is a separate, user-requested sweep. Never treat search hits, cursor
// advancement or a complete preview tail as proof that all passages were read.
export function reviewPageUnits(inputBudget: number) {
  return Math.min(16000, Math.max(512, Math.floor((inputBudget - 1024) * 0.65)))
}
const maxPages = 256
export const incompleteReview = "未能核对全部正文，请分章节上传或缩小核对范围。"

export async function collectReviewPages(
  pages: ReviewPage[],
  position: number,
  document: GrantedDocument & { textComplete: boolean },
  signal: AbortSignal,
  pageUnits = 16000
) {
  const { passages } = document
  if (!document.textComplete || !passages.length) throw new Error(incompleteReview)
  let first = 1
  let buffer = ""
  const flush = (last: number) => {
    if (!buffer || pages.length >= maxPages) throw new Error(incompleteReview)
    pages.push({
      position, first, last, total: passages.length, text: buffer,
      continuation: !!continuesRecord(passages[first - 2], passages[first - 1])
    })
    buffer = ""
    first = last + 1
  }
  for (const [index, passage] of passages.entries()) {
    if (index && index % 512 === 0) await new Promise<void>(resolve => setImmediate(resolve))
    signal.throwIfAborted()
    document.assertCurrent()
    if (passage.number !== index + 1) throw new Error(incompleteReview)
    const text = await passage.read()
    if (!text || text.length > pageUnits) throw new Error(incompleteReview)
    if (buffer && buffer.length + text.length + 1 > pageUnits) flush(index)
    buffer += (buffer && !continuesRecord(passages[index - 1], passage) ? "\n" : "") + text
  }
  signal.throwIfAborted()
  document.assertCurrent()
  flush(passages.length)
}
