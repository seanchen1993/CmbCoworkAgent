import { botImageMime } from "../../shared/bots/input-files"
import { attachmentLabelName, readableAttachmentName, type FileAttachment } from "../../shared/file-attachment"
import { continuesRecord, type GrantedDocument } from "../attachment-reader/round"

// textOnly limits image delivery, not access to an otherwise authorized original.
export function canProgramReview(docs: import("./inline").InlineDocuments) {
  return docs.source === "desktop" && !!docs.authorizedOriginal && !docs.incompleteBatch &&
    docs.files.length > 0 && docs.files.every(file => file.unscanned)
}

export const unavailableText = "无法继续读取原件。如需核对全文，请重新添加文件或按章节发送。"

type Target = { kind: "current" | "document" | "all" } |
  { kind: "number"; position: number } | { kind: "name"; name: string }

// Interpret the scope once. Only an affirmative whole-document command can
// trigger an automatic sweep. Other questions keep the normal bounded tools.
export function reviewTarget(question: string): Target | undefined {
  if (question.length > 512) return
  const [lead, ...rest] = question.trim().split(/[，,。！？!?；;\n]/u).map(s => s.trim())
  // Keep a closed grammar for the requested scope, even for multi-clause
  // prompts. Never discard an unknown modifier to force a full review.
  const [command, ...instructions] = lead
    .replace(/(?:我)?刚(?:才)?(?:上传|发送|发)的(?=附件|文件|文档)/, "刚才")
    .replace(/^(?:麻烦|能否|请你|能不能)(?:你)?/, "请")
    .replace(/^(请)?(帮我)?(?:把|将)(这份|整份|所有|全部)?(附件|文档|文件)(\s*\d+)?(从头到尾|逐段|逐页|全文|完整)(读一遍|看一遍|看完|阅读|检查|核对|审阅|分析)/,
      "$1$2$6$7$3$4$5")
    .replace(/^(请)?(帮我)?(?:仔细|认真|全面地|详细地)/, "$1$2")
    .split(/(?:并且|并|然后|之后|后再)(?=请|按|列出|指出|汇总|总结|给出|返回|报告|输出|检查|看看|找出|概括)/u)
  rest.push(...instructions)
  // A qualifier may narrow the request. Accept only output instructions here.
  for (const clause of rest) {
    if (!clause || /^(?:不要|无需)(?:解释|说明|赘述)$/.test(clause)) continue
    if (/^按(?:顺序|以下格式|时间顺序|章节|页码)(?:答复|回复|输出|说明|排列)$/.test(clause)) continue
    if (/^(?:请)?(?:看看|检查|核对)(?:有(?:没有|哪些|什么)问题|前后是否一致|是否存在矛盾|数字是否一致)$/.test(clause)) continue
    if (/^(?:请)?(?:按顺序)?(?:列出|指出|汇总|总结|给出|返回|报告|输出|找出|概括)(?:所有|全部|主要|每章|每段)?(?:问题|结论|要点|错别字|错误|编号|摘要|依据|差异|异常|风险|建议|矛盾|修改建议|主要内容|核心观点|不一致之处|关键数据)$/.test(clause)) continue
    return
  }
  const english = /^(?:please )?(?:review|audit|check|read|summarize|analyse|analyze) (?:the )?(entire|whole|full|all) (reports?|documents?|files?|attachments?)(?: #?(\d+))?$/i.exec(command)
  if (english) {
    if (english[1].toLowerCase() === "all") return english[3] ? undefined : { kind: "all" }
    return english[3] ? { kind: "number", position: Number(english[3]) } : { kind: "document" }
  }
  const action = /^(?:请)?(?:帮我)?(?:只|仅)?(逐[行段页字条章]|全文|完整|从头到尾|通篇)?(通读|审[查核阅]|核[对查实]|检查|查阅|校[对验]|阅读|读完|分析|读一遍|看一遍|看完|总结|概括)\s*/u.exec(command)
  if (!action) return
  const target = command.slice(action[0].length).trim()
  const explicit = !!action[1] || action[2] === "通读"
  if (explicit && /^[\p{L}\d_-]+\.[a-z][a-z\d]{0,12}$/iu.test(target))
    return { kind: "name", name: target }
  if (action[2] === "通读" &&
      /^后(?:列出|指出|汇总|报告|给出|总结)(?:错别字|错误|问题|要点|结论|主要内容|摘要)$/u.test(target))
    return { kind: "current" }
  const subject = /^(?:(?:刚才|之前|上次|上一轮|先前)(?:上传|所传|发送|发)?的?)?(?:(所有|全部|每一?份|整份|这份)?(附件|文档|文件)(?:#?(\d+))?)?(?:的?(全文|全篇|全部正文|所有段落))?$/u.exec(target.replaceAll(" ", ""))
  if (!subject) return
  const [, quantifier, noun, ordinal, whole] = subject
  const all = quantifier && /^(?:所有|全部|每一?份)$/.test(quantifier)
  if (!explicit && !whole && !all && quantifier !== "整份") return
  if (ordinal) return quantifier ? undefined : { kind: "number", position: Number(ordinal) }
  return { kind: all ? "all" : noun ? "document" : "current" }
}

// Only a temporal modifier of the document refers to an earlier upload.
// “前面的数据” or “之前的章节” can be inside the current document.
const previousDocument = /(?:先前|上次|之前|上一轮|上一批|前面)(?:我)?(?:上传|所传|发送|发)?的?(?:那份|那[个张]|所有|全部|整份|这份|第\d+份)?(?:文件|文档|附件|表格|报告)|(?:上一份|前一份)(?:文件|文档|附件|表格|报告)|\bprevious upload\b/i

// A regular follow-up should not be answered from a stale excerpt when
// the user explicitly asks for a fact in the original. Avoid matching
// generic upload help and questions about files in the workspace.
export function requiresOriginal(question: string) {
  const q = question.trim()
  if (!q || q.length > 1024 ||
      /(?:不用|不要|无需|不必|不需要|别|禁止|不得|勿)(?:再|重新|继续)?(?:查|看|读|参|打开|使用|访问|调用|依据|发送|传)|只根据|仅根据|聊天记录|只凭|不看原件|without (?:reading|using)/i.test(q))
    return false
  if (/上传失败|上传功能|附件模块|支持哪些|显示不全|为什么显示|为何显示|无法显示|工作区|预览失败|接口|报错|使用说明|README|如何(?:查看|上传|添加|打开|删除|修复)|怎么(?:上传|删除|添加|打开|修复)/i.test(q)) return false
  const current = /刚(?:才)?(?:上传|所传|发送|发)?的?(?:那份|那[个张])?(?:文件|文档|附件|表格|报告)/
  const fact = /末尾|结尾|最后|开头|第.{1,6}[页行章节段张]|内容|总结|概括|核实|核对|原文|图[片表]|多少张|写[的了]|提到|查阅|查找|数据|编号|列出/
  if (previousDocument.test(q) || current.test(q)) return fact.test(q)
  if (/代码|\.\w{1,8}\b/i.test(q)) return false
  return /^(?:请[你问]?|麻烦|我想问(?:一下)?|能否|能不能)?(?:再)?(?:帮我)?(?:再)?(?:查阅|查找|阅读|总结|概括|核对|打开|检索|看看)?(?:我上传的|这份|那个|前一份)?附件\s*#?\d*\s*(?:中|里|的|上|第|末尾|结尾|开头|最后|有|原文|内容|写|提到|[。？！?!]?\s*$)/.test(q) && fact.test(q) ||
    /\b(?:the attachment|attached (?:file|document)|previous upload)\b/i.test(q) &&
    /\b(?:end|last|first|page|tail|content|find|summari[sz]e|figure)\b/i.test(q)
}

function reviewName(file: { name: string; unscanned?: boolean }) {
  return file.unscanned ? readableAttachmentName(file.name) : file.name
}

// "之前的文件" can be a workspace file. Consult only the presence of a
// document turn, never a preview body, before claiming the original is lost.
export function activeReview(
  question: string, attached: boolean, directory?: readonly { name: string; position?: number; unscanned?: boolean; batch?: number }[],
  history?: () => boolean
) {
  // Recognize an explicit whole-file request only for a single current
  // attachment of that format. Don't sweep prior uploads or mixed batches.
  const files = directory?.filter(file => !file.batch)
  let scopeQuestion = question
  let target = reviewTarget(question)
  if (!target && attached && files?.length === 1 && files[0].unscanned) {
    const ext = /\.([a-z0-9]+)$/i.exec(reviewName(files[0]))?.[1].toLowerCase()
    const format = ext === "pdf" ? "pdf" : /^pp[ts][xm]$/.test(ext ?? "") ? "pptx?"
      : /^doc[xm]$/.test(ext ?? "") ? "word" : /^xls[xmb]$/.test(ext ?? "") ? "excel" : undefined
    if (format && question.length <= 512) {
      const noun = new RegExp("^(.*?)(这份|整份|这个)?\\s*(?:" + format + ")(?:文件|文档)?(?=\\s*(?:的?全文|[，,。！？!?；;]|$))", "i")
      const normalized = question.trim().replace(noun, (_, command: string, scope: string) =>
        command.trimEnd() + (scope === "整份" ? scope : "这份") + "附件")
      if (normalized !== question.trim()) {
        // Scope recognition and prior-batch rejection must see the SAME noun.
        scopeQuestion = normalized
        target = reviewTarget(scopeQuestion)
      }
    }
  }
  const previous = previousDocument.test(question) ||
    previousDocument.test(scopeQuestion.replace(/\s+/g, ""))
  const fact = requiresOriginal(question)
  // An earlier ordinal belongs to its original upload. Let the reader resolve
  // it against the session directory instead of sweeping the newest batch.
  if (previous && directory?.some(file => file.batch)) return
  if (attached && previous && (target || fact))
    throw new Error("本轮添加了新文件，不能用当前编号查阅上次的附件。请单独重新添加要查阅的原件。")
  if (fact && !attached && files?.length && !target) {
    const ordinal = /附件\s*#?([0-9]+)/.exec(question)
    if (ordinal && !directory?.some(file => file.position === Number(ordinal[1]))) throw new Error(unavailableText)
  }
  if (!attached && !files?.length && history && (target || fact)) {
    if (!/附件|上传|所传|\b(?:attachments?|attached|previous upload)\b/i.test(question) && !history())
      return
    if (fact) throw new Error(unavailableText)
  }
  if (!target) return
  if (attached) return target
  if (target.kind === "current") return
  if (target.kind === "name") return directory?.some(file => reviewName(file) === target.name) ? target : undefined
  // A numbered file or report can be a workspace item. An ordinal by itself
  // does not associate an otherwise unrelated request with chat history.
  if (/附件|刚才|刚上传|刚发|之前|上次|上一轮|先前|\battachments?\b/i.test(question))
    return target
  return files?.length && /文档|\bdocuments?\b/i.test(question) ? target : undefined
}

export function reviewFiles<T extends { name: string; position: number }>(
  files: readonly T[], target: Target, incompleteBatch = false
): readonly T[] {
  const clarify = "请用附件编号指定要核对的一份文档，或明确要求核对所有附件。"
  // Missing entries could share a name with a retained file.
  if (incompleteBatch && target.kind === "name") throw new Error(clarify)
  if (target.kind === "number" || target.kind === "name") {
    const matches = files.filter(f => target.kind === "number"
      ? f.position === target.position : reviewName(f) === target.name)
    if (matches.length !== 1) throw new Error(clarify)
    return matches
  }
  if (incompleteBatch || !files.length) throw new Error(unavailableText)
  if (files.length === 1 || target.kind === "all") return files
  throw new Error(clarify)
}

export function completeDirectText(file: FileAttachment) {
  return !!(file.deferredDelivery || file.botDocumentVersion === 2) && !file.fileInfoOnly &&
    !file.onDemand && !file.inlineKey && !file.truncated &&
    !!file.content.trim() && (file.selection?.text === "auto" || file.selection?.text === "all")
}

/** Resolve the question against all current document positions. A short,
 * complete document is already in the verified user message. It participates
 * in name disambiguation but must not get an original-file tool or a new grant.
 * Historical turns cannot claim the direct text is still present. */
export function reviewCurrentBatch<T extends { name: string; position: number; batch?: number }>(
  directoryFiles: readonly T[], target: Target, incomplete: boolean, current?: readonly FileAttachment[]
): readonly T[] {
  const tools = target.kind === "name" || target.kind === "number"
    ? directoryFiles : directoryFiles.filter(file => !file.batch)
  if (!current?.some(file => file.deferredDelivery || file.botDocumentVersion === 2))
    return reviewFiles(tools, target, incomplete)
  const directory = new Map(tools.map(file => [file.position, file]))
  const direct: { name: string; position: number }[] = []
  let missing = false
  current.forEach((file, i) => {
    const position = i + 1
    if (file.image || directory.has(position)) return
    if (file.botInputId && !file.fileInfoOnly && file.mimeType &&
        botImageMime(file.filename, file.size) === file.mimeType) return
    if (completeDirectText(file))
      direct.push({ position, name: attachmentLabelName(file) })
    else missing = true
  })
  const selected = reviewFiles([...tools, ...direct], target, missing)
  return selected.flatMap(file => {
    const tool = directory.get(file.position)
    return tool ? [tool] : []
  })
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
