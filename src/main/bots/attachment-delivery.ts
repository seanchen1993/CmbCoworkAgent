import type { BotAttachmentRecipient, BotAttachmentSubmission, BotTask } from "../../shared/bots/contracts"
import { BotError } from "../../shared/bots/contracts"
import type { BotInputFile } from "../../shared/bots/input-files"
import { excerptFile, withBotExcerpts, type BotAttachmentExcerpt } from "../../shared/bots/attachment-excerpts"
import { hasBotInputImages, isBotImageInput } from "../../shared/bots/input-files"
import { compileTextAttachmentParts, planAttachmentDelivery, summarizeAttachmentFiles, type AttachmentEndpoint } from "../../shared/attachment-delivery"
import { BOT_EXCERPT_NOTICE, buildAttachmentMessageParts } from "../../shared/attachment-message-parts"
import { userAttachmentSpans } from "../../shared/user-attachment-display"
import type { FileAttachment } from "../../shared/file-attachment"
import { parseBotMessageReply } from "../../shared/bots/message-reply"
import { BOT_BROWSER_PROMPT_PREFIX } from "../../shared/user-input-transport"
import { inputAttachmentHash, inputFileSnapshot, taskInputAttachment } from "./input-files"
import { createHash } from "node:crypto"
import { MAX_ATTACHMENT_FILE_BYTES, isVisualDocumentPath } from "../../shared/file-attachment"
import { openStableFileHandle, readStableFileHandleBounded } from "../services/stable-file-handle"

function verified(file: BotInputFile): FileAttachment {
  if (!file.attachment || !file.blockHash || inputAttachmentHash(file.attachment) !== file.blockHash)
    throw new BotError("CONFLICT", "所选附件版本已变化，请重新选择")
  return file.attachment
}

export function botDeliveryPlan(botId: string, files: readonly BotInputFile[], userText: string,
  endpoint: AttachmentEndpoint, allowTextOnly?: boolean, excerpts?: readonly BotAttachmentExcerpt[]): BotAttachmentRecipient {
  if (!files.length && !excerpts?.length) throw new BotError("CONFLICT", "此提交没有可用的原件")
  const attachments = files.map(verified).map(file => {
    // Legacy Bot picker receipts prepended a host-generated original-file reference.
    if (!file.textSource && !isVisualDocumentPath(file.filename) && !/\.xls$/i.test(file.filename)) {
      const text = withoutOriginalReference(file).content
      const offset = text.search(/\S/)
      return { ...file, textSource: { firstAuthorOffset: offset < 0 ? null : file.content.length - text.length + offset } }
    }
    return file
  })
  const ordered = withBotExcerpts(attachments.map(withoutOriginalReference), excerpts)
  const scope = planAttachmentDelivery(ordered, userText, endpoint, !!allowTextOnly)
  return { botId, scope, fileSummaries: summarizeAttachmentFiles(ordered, scope) }
}

export async function recoverBotTextSource(file: BotInputFile) {
  const attachment = verified(file)
  if (attachment.textSource || !(isVisualDocumentPath(attachment.filename) || /\.xls$/i.test(attachment.filename))) return
  const excerpt = withoutOriginalReference(attachment).content
  if (!excerpt) return { firstAuthorOffset: null }
  const { path, directory, digest } = inputFileSnapshot(file)
  const opened = await openStableFileHandle(directory, path)
  try {
    const bytes = await readStableFileHandleBounded(opened, MAX_ATTACHMENT_FILE_BYTES)
    if (bytes.length !== file.file.size || createHash("sha256").update(bytes).digest("hex") !== digest)
      throw new BotError("CONFLICT", "旧附件的保留版本已变化，请重新选择")
    const { getFileAttachmentParserClient } = await import("../file-attachment-parser/client")
    const parsed = await getFileAttachmentParserClient().parse({ kind: "bytes", fileName: attachment.filename,
      bytes: Uint8Array.from(bytes).buffer }, excerpt.length, "bot-attachment-source:" + file.id)
    if (parsed.content !== excerpt || !parsed.textSource)
      throw new BotError("CONFLICT", "旧附件正文与已选版本不一致，请重新选择")
    const offset = parsed.textSource.firstAuthorOffset
    return { firstAuthorOffset: offset == null ? null : attachment.content.length - excerpt.length + offset }
  } finally { await opened.handle.close() }
}

export function withoutOriginalReference(file: FileAttachment): FileAttachment {
  const ref = [`Original file retained in your workspace: ${JSON.stringify(file.filePath)}.`,
    `Original file retained at ${JSON.stringify(file.filePath)}.`]
    .find(text => file.content.startsWith(text) || (file.truncated && text.startsWith(file.content)))
  if (!ref) return file
  const skip = Math.min(file.content.length, ref.length + 2)
  const offset = file.textSource?.firstAuthorOffset
  return { ...file, content: file.content.slice(skip),
    ...(file.figureAnchors ? { figureAnchors: file.figureAnchors.filter(a => a.start >= skip)
      .map(a => ({ ...a, start: a.start - skip, end: a.end - skip })) } : {}),
    ...(file.textSource
    ? { textSource: { firstAuthorOffset: offset != null && offset >= skip ? offset - skip : null } } : {}) }
}

export function assertBotParts(submission: BotAttachmentSubmission, files: readonly BotInputFile[], body: string) {
  const ids = submission.parts?.flatMap(p => p.type === "attachment" ? [p.attachmentId] : []) ?? []
  const question = parseBotMessageReply(body)?.message ?? body
  const plain = (question.startsWith(BOT_BROWSER_PROMPT_PREFIX) ? question.slice(BOT_BROWSER_PROMPT_PREFIX.length) : question).trim()
  const excerptIds = (submission.excerpts ?? []).map(e => "excerpt-" + e.position)
  if (plain !== (submission.userText || "📎 附件") || ids.length !== files.length + excerptIds.length ||
      excerptIds.some(id => !ids.includes(id)) ||
      new Set(ids).size !== ids.length || files.some(file => !ids.includes(file.id) || !verified(file)))
    throw new BotError("CONFLICT", "附件问题或原件已变化，请重新核对")
}

export function assertFrozenBotRecipients(submission: BotAttachmentSubmission,
  actual: BotAttachmentRecipient[], files: readonly BotInputFile[], body: string) {
  if (submission.parts) {
    assertBotParts(submission, files, body)
  } else {
  const ordered = withBotExcerpts(files.map(verified), submission.excerpts)
  const starts = ordered.map(file => body.indexOf(buildAttachmentMessageParts([file], true).attachmentModelBlocks.trim()))
  const prefix = body.slice(0, Math.min(...starts))
  const unquoted = parseBotMessageReply(prefix)?.message ?? prefix
  const question = (unquoted.startsWith(BOT_BROWSER_PROMPT_PREFIX)
    ? unquoted.slice(BOT_BROWSER_PROMPT_PREFIX.length) : unquoted).trim()
  if (submission.excerpts?.length || body.includes(BOT_EXCERPT_NOTICE)) {
    assertPreparedBotExcerpts(submission, body)
    if (submission.excerpts?.length && !body.endsWith(buildAttachmentMessageParts(ordered, true).attachmentModelBlocks.trimStart()))
      throw new BotError("CONFLICT", "仅正文附件与已声明的摘要不一致，请重新核对")
  }
  if (starts.some(start => start < 0) || (submission.userText && question !== submission.userText &&
      !question.startsWith(submission.userText + "\n\n")))
    throw new BotError("CONFLICT", "附件问题或原件已变化，请重新核对后发送")
  }
  if (actual.length !== submission.recipients.length || actual.some(({ botId, scope }) => {
    const prior = submission.recipients.find(r => r.botId === botId)?.scope
    return !prior || prior.version !== scope.version || prior.mode !== scope.mode ||
      prior.modelId !== scope.modelId || prior.capability !== scope.capability || prior.omittedImages !== scope.omittedImages
  })) throw new BotError("CONFLICT", "模型、收件人或附件发送范围已变化，请重新核对")
}

export function assertPreparedBotExcerpts(submission: BotAttachmentSubmission, body: string | null) {
  const unquoted = body ? parseBotMessageReply(body)?.message ?? body : ""
  const withoutBrowser = unquoted.startsWith(BOT_BROWSER_PROMPT_PREFIX) ? unquoted.slice(BOT_BROWSER_PROMPT_PREFIX.length) : unquoted
  const attachments = withoutBrowser.startsWith(submission.userText) ? withoutBrowser.slice(submission.userText.length) : withoutBrowser
  const observed = [...userAttachmentSpans(attachments)].filter(span => !span.selfClosing &&
    !/ (?:input_id|path)="/.test(span.attrs) && attachments.startsWith("\n" + BOT_EXCERPT_NOTICE + "\n\n", span.openingEnd + 1))
    .map(span => attachments.slice(span.start, span.end))
  const expected = (submission.excerpts ?? []).map(e => buildAttachmentMessageParts([excerptFile(e)], true).attachmentModelBlocks.trim())
  if (observed.length !== expected.length || expected.some((block, i) => observed[i] !== block))
    throw new BotError("CONFLICT", "输入处理改变了已确认的附件摘要，请重新发送")
}

/** Mentions select recipients. A standalone mention cannot replace a question for a text-only image delivery. */
export function groupAttachmentQuestion(text: string, mentions?: readonly { start: number; end: number }[]) {
  for (const mention of [...(mentions ?? [])].reverse()) text = text.slice(0, mention.start) + text.slice(mention.end)
  return text.trim()
}

export function botFrozenScope(task: Pick<BotTask, "origin">) {
  return task.origin.kind === "group" || task.origin.kind === "user" || task.origin.kind === "work" ? task.origin.attachmentDelivery : undefined
}

/** A text-only delivery cannot grant the embedded pixels through the document's original bytes. */
export function canReadGroupOriginal(task: BotTask, file: BotInputFile) {
  return task.origin.kind === "group" && !isBotImageInput(file) &&
    (!hasBotInputImages(file) || task.origin.attachmentDelivery?.mode === "images")
}

export function botSkillAttachmentLabel(file: BotInputFile) {
  return "📎 " + JSON.stringify([file.file.filename, file.id])
}

export function textBotFileBlock(file: BotInputFile, projected = verified(file)) {
  return compileTextAttachmentParts([hasBotInputImages(file) ? withoutOriginalReference(projected) : projected], true).trim()
}

export function projectTextBotAttachments(task: BotTask, files: readonly BotInputFile[], routingSkill = false): string {
  let message = task.message
  for (const file of files) {
    const original = verified(file)
    const block = buildAttachmentMessageParts([original]).attachmentModelBlocks.trim()
    const offset = message.indexOf(block)
    if (offset < 0 || message.indexOf(block, offset + block.length) >= 0)
      throw new BotError("CONFLICT", "原件与附件提交不一致，请重新核对")
    const projected = taskInputAttachment(task, file)
    const text = routingSkill ? botSkillAttachmentLabel(file) : textBotFileBlock(file, projected)
    message = message.slice(0, offset) + text + message.slice(offset + block.length)
  }
  return message
}
