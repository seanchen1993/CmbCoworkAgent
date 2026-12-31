import { getUserInfo } from "../storage"
import { botDocumentOptions } from "../file-attachment-parser/protocol"
import type { BotAttachmentRecipient, BotAttachmentSubmission, BotTask } from "../../shared/bots/contracts"
import { BotError } from "../../shared/bots/contracts"
import type { BotInputFile } from "../../shared/bots/input-files"
import { excerptFile, withBotExcerpts, type BotAttachmentExcerpt } from "../../shared/bots/attachment-excerpts"
import { hasBotInputImages, isBotImageInput } from "../../shared/bots/input-files"
import { compileTextAttachmentParts, planAttachmentDelivery, summarizeAttachmentFiles, type AttachmentEndpoint,
  type AttachmentDeliveryScope } from "../../shared/attachment-delivery"
import type { AttachmentPartV2 } from "../../shared/attachment-message-v2"
import { allocateAttachmentText } from "../attachment-allocation"
import { draftSelectionPassage, projectSelection, verifySelection } from "../attachment-selection"
import { BOT_FILE_INFO_NOTICE, BOT_EXCERPT_NOTICE, buildAttachmentMessageParts, withoutOriginalReference } from "../../shared/attachment-message-parts"
import { userAttachmentSpans } from "../../shared/user-attachment-display"
import type { FileAttachment } from "../../shared/file-attachment"
import { parseBotMessageReply } from "../../shared/bots/message-reply"
import { BOT_BROWSER_PROMPT_PREFIX } from "../../shared/user-input-transport"
import { inputAttachmentHash, inputFileSnapshot, restrictBotOriginal, taskInputAttachment } from "./input-files"
import { createHash } from "node:crypto"
import { readableAttachmentName, fileInfoDescription, MAX_ATTACHMENT_DOCUMENT_BYTES, MAX_ATTACHMENT_TOTAL_CHARS, isVisualDocumentPath } from "../../shared/file-attachment"
import { DESKTOP_PROJECTION_VERSION } from "../desktop-reader/index-projection"
import { documentToolsFor } from "../models/document-tools"
import { checkDeferredOwner, deferredBotInput, invalidPlan, type DeferredPlan } from "./deferred-plans"
import { botDirectoryProjection } from "./deferred-projection"
import { openStableFileHandle, readStableFileHandleBounded } from "../services/stable-file-handle"

export { withoutOriginalReference }

/** Capture the desktop profile at import and bind its proof to one private input. */
export function botReaderOwner() {
  try {
    const user = getUserInfo()
    if (user !== null && ![user.sapId, user.ystId].some(value => typeof value === "string" && value.trim()))
      return
    const owner = JSON.stringify([user?.sapId, user?.ystId, DESKTOP_PROJECTION_VERSION])
    return (inputId: string) => createHash("sha256").update(inputId).update(owner).digest("hex")
  } catch {
    return
  }
}

function verified(file: BotInputFile): FileAttachment {
  if (!file.attachment || !file.blockHash || inputAttachmentHash(file.attachment) !== file.blockHash)
    throw new BotError("CONFLICT", "所选附件版本已变化，请重新选择")
  return file.attachment
}

type TextPlan = NonNullable<AttachmentDeliveryScope["textPlan"]>

/** Resolve selections after checking the immutable input. Renderer data never supplies a passage. */
export function selectedBotFiles(files: readonly BotInputFile[], requests: TextPlan["selections"],
  replay = false, prepared?: Map<string, FileAttachment>) {
  const index = new Map(requests?.map(item => [item.inputId, item]))
  const selections: NonNullable<TextPlan["selections"]> = []
  if (index.size !== (requests?.length ?? 0))
    throw new BotError("CONFLICT", "附件选区重复")
  const projected = files.map(input => {
    const item = index.get(input.id)
    if (!item && !input.attachment?.selectionEntry) return input
    const file = verified(input)
    if (file.selection || !item || !file.selectionEntry?.startsWith("bot-"))
      throw new BotError("CONFLICT", "附件缺少已核实的选区，请重新选择")
    if (deferredBotInput(input)) {
      checkDeferredOwner(input, botReaderOwner())
      const attachment = replay ? item.deferredProjection : prepared?.get(input.id)
      const selection = attachment?.selection
      if (!attachment || !selection || attachment.botDocumentVersion !== 2 ||
          attachment.botInputId !== input.id || attachment.botInlineReader !== file.botInlineReader ||
          attachment.filename !== file.filename || attachment.size !== file.size || attachment.filePath ||
          selection.entry !== file.selectionEntry || (replay && (attachment.deferredDocument ||
            JSON.stringify(selection) !== JSON.stringify(item.selection) ||
            !!selection.inline !== !!attachment.onDemand))) throw invalidPlan()
      index.delete(input.id)
      selections.push({ inputId: input.id, selection, location: attachment.selectionLocation,
        deferredProjection: attachment })
      return { ...input, attachment, blockHash: inputAttachmentHash(attachment) }
    }
    if (item.deferredProjection || (file.botDocumentVersion !== undefined && file.botDocumentVersion !== 1))
      throw invalidPlan()
    const selection = verifySelection(file, item.selection, replay)
    if (!selection) throw new BotError("CONFLICT", "附件选区无效，请重新选择")
    if (selection.inline && (!file.botInlineReader || file.filePath || file.botDocumentVersion !== 1))
      throw new BotError("CONFLICT", "请重新添加原文件后再启用自动读取")
    index.delete(input.id)
    const passage = replay ? item.passage :
      draftSelectionPassage({ botInputId: input.id }, selection.text)
    const attachment = projectSelection(file, selection, passage)
    if (selection.figures.length && (!attachment.embeddedImageSources ||
        attachment.embeddedImageSources.some(n => !Number.isSafeInteger(n) || n < 0)))
      throw new BotError("CONFLICT", "无法核实所选图片的位置，请重新选择")
    selections.push({ inputId: input.id, selection, location: attachment.selectionLocation,
      ...(passage ? { passage } : {}) })
    return { ...input, attachment, blockHash: inputAttachmentHash(attachment) }
  })
  if (index.size) throw new BotError("CONFLICT", "附件选区不属于本次提交")
  return { files: projected, selections }
}

/** Renderer preflight is in visual order. Task storage can use the original picker order. */
function botTextProjection(files: readonly BotInputFile[], budget: number, textOnly: boolean, parts?: readonly AttachmentPartV2[]) {
  const rank = new Map(parts?.flatMap(p => p.type === "attachment" ? [p.attachmentId] : [])
    .map((id, index) => [id, index]))
  const ordered = parts ? [...files].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!) : files
  // Mixed D3/D4 drafts must pay only for the fixed excerpt, never the old host
  // path. Normalize once, after verifying its full receipt and before sealing.
  const candidates = ordered.map(input => {
    const file = verified(input)
    if (!file.filePath || file.textSource?.firstAuthorOffset === 0) return file
    const normalized = withoutOriginalReference(file)
    return normalized === file ? file : { ...normalized, filePath: "" }
  })
  const chars = Math.min(budget, candidates.reduce((sum, file) => sum + file.content.length, 0))
  const selected = allocateAttachmentText(candidates, chars, textOnly)
  const digest = createHash("sha256")
  const byId = new Map<string, FileAttachment>()
  for (const [i, file] of ordered.entries()) {
    const excerpt = selected[i]
    digest.update(JSON.stringify([file.id, file.blockHash, excerpt.content.length, inputAttachmentHash(excerpt)]))
    if (deferredBotInput(file)) digest.update(inputFileSnapshot(file).digest)
    byId.set(file.id, excerpt)
  }
  const textPlan = { chars, digest: digest.digest("hex"), partial: selected.some(file => file.truncated) }
  return { textPlan, attachments: files.map(file => byId.get(file.id)!) }
}

/** Never clip a new draft. Small auto texts which lose their fair share
 * can only switch to a directory on an already-authorized tool route. */
export function fitBotProjections(
  original: BotInputFile[], projected: ReturnType<typeof selectedBotFiles>,
  budget: number, textOnly: boolean, plan: DeferredPlan,
  parts?: readonly AttachmentPartV2[]
) {
  const { files, selections } = projected
  const trial = botTextProjection(files, budget, textOnly, parts)
  for (const [i, file] of files.entries()) {
    const candidate = file.attachment!
    if (!deferredBotInput(file)) {
      if ((candidate.selection?.inline && plan.direct) ||
          (trial.attachments[i].truncated && (!candidate.selection || candidate.selection.text === "auto")))
        throw new BotError("CONFLICT", "旧版草稿无法完整投递，请拆批或重新添加。")
      continue
    }
    if (trial.attachments[i].content === candidate.content) continue
    if (plan.direct || candidate.selection?.text !== "auto")
      throw new BotError("CONFLICT", "「" + readableAttachmentName(candidate.filename) + "」正文超出当前可用额度，请分批发送或更换模型。")
    const choice = selections.find(item => item.inputId === file.id)!
    const attachment = botDirectoryProjection(original[i], plan.choices.get(file.id)!)
    files[i] = { ...file, attachment, blockHash: inputAttachmentHash(attachment) }
    choice.selection = attachment.selection!
    choice.location = attachment.selectionLocation
    choice.deferredProjection = attachment
  }
  const ids = parts?.flatMap(part => part.type === "attachment" ? [part.attachmentId] : []) ??
    files.map(file => file.id)
  const ninth = ids.flatMap(id => files.filter(file =>
    file.id === id && file.attachment?.selection?.inline))[8]
  if (ninth)
    throw new BotError("CONFLICT", "「" + readableAttachmentName(ninth.file.filename) + "」超出每批 8 份自动读取文档的上限，请分批发送。")
}

function sameTextPlan(a?: TextPlan, b?: TextPlan) {
  return a?.digest === b?.digest && a?.chars === b?.chars && a?.partial === b?.partial
}

/** Project a fresh view only. The original blockHash and group picker record remain unchanged. */
export function frozenBotInputs(task: BotTask, files: readonly BotInputFile[]): readonly BotInputFile[] {
  const origin = task.origin
  // A work handoff creates new private inputs containing only the parent's projected text.
  if (origin.kind !== "user" && origin.kind !== "group") return files
  const expected = origin.attachmentDelivery?.textPlan
  if (!expected && !files.some(file => file.attachment?.fairText)) return files
  const parts = origin.kind === "user" ? origin.attachmentSubmission?.parts : origin.attachmentParts
  if (!expected || !parts) throw new BotError("CONFLICT", "附件正文缺少冻结范围，请重新选择")
  const projected = selectedBotFiles(files, expected.selections, true)
  const { attachments, textPlan } = botTextProjection(projected.files, expected.chars,
    origin.attachmentDelivery?.mode === "text", parts)
  if (!sameTextPlan(textPlan, expected)) throw new BotError("CONFLICT", "附件正文与已确认的投递范围不一致")
  return files.map((file, index) => {
    const attachment = attachments[index]
    return attachment === file.attachment ? file : { ...file, attachment, blockHash: inputAttachmentHash(attachment) }
  })
}

export function botDeliveryPlan(botId: string, files: readonly BotInputFile[], userText: string,
  endpoint: AttachmentEndpoint, allowTextOnly?: boolean, excerpts?: readonly BotAttachmentExcerpt[],
  textBudget?: number, parts?: readonly AttachmentPartV2[],
  selections?: TextPlan["selections"]): BotAttachmentRecipient {
  if (!files.length && !excerpts?.length) throw new BotError("CONFLICT", "此提交没有可用的原件")
  const hasCandidate = files.some(file => file.attachment?.fairText)
  const remaining = Math.min(textBudget ?? MAX_ATTACHMENT_TOTAL_CHARS, MAX_ATTACHMENT_TOTAL_CHARS)
    - (excerpts ?? []).reduce((sum, file) => sum + file.content.length, 0)
  if (remaining < 0) throw new BotError("CONFLICT", "附件摘要超过当前模型可用额度")
  const projection = hasCandidate
    ? botTextProjection(files, remaining, endpoint.capability !== "vision", parts) : undefined
  const attachments = (projection?.attachments ?? files.map(verified).map(withoutOriginalReference)).map(file => {
    // Legacy Bot picker receipts prepended a host-generated original-file reference.
    if (!file.textSource && !isVisualDocumentPath(file.filename) && !/\.xls$/i.test(file.filename)) {
      const offset = file.content.search(/\S/)
      return { ...file, textSource: { firstAuthorOffset: offset < 0 ? null : offset } }
    }
    return file
  })
  const ordered = withBotExcerpts(attachments, excerpts)
  const scope = planAttachmentDelivery(ordered, userText, endpoint, !!allowTextOnly)
  if (projection) scope.textPlan = { ...projection.textPlan,
    ...(parts && selections?.length ? { selections } : {}) }
  const fileSummaries = summarizeAttachmentFiles(ordered, scope)
  for (const [i, file] of ordered.entries()) {
    if (file.botDocumentVersion !== 2) continue
    if (file.onDemand) {
      fileSummaries[i].textCoverage = "on-demand"
      fileSummaries[i].selectionLocation = isVisualDocumentPath(file.filename) &&
        endpoint.capability === "vision" && documentToolsFor(endpoint.modelId) === "image"
        ? "按需读取正文和图片" : "按需读取正文"
    } else if (file.content && !file.truncated) {
      fileSummaries[i].textCoverage = "full"
      fileSummaries[i].selectionLocation = file.selectionLocation
    }
  }
  if (scope.textPlan?.partial && fileSummaries.some(file => file.textCoverage === "on-demand") &&
      fileSummaries.every(file => !file.excerptOnly && file.textCoverage !== "none" && file.textCoverage !== "partial"))
    scope.textPlan.readableRemainder = true
  return { botId, scope, fileSummaries }
}

export async function recoverBotTextSource(file: BotInputFile) {
  const attachment = verified(file)
  if (attachment.textSource || !(isVisualDocumentPath(attachment.filename) || /\.xls$/i.test(attachment.filename))) return
  const excerpt = withoutOriginalReference(attachment).content
  if (!excerpt) return { firstAuthorOffset: null }
  const { path, directory, digest } = inputFileSnapshot(file)
  const opened = await openStableFileHandle(directory, path)
  try {
    const bytes = await readStableFileHandleBounded(opened, MAX_ATTACHMENT_DOCUMENT_BYTES)
    if (bytes.length !== file.file.size || createHash("sha256").update(bytes).digest("hex") !== digest)
      throw new BotError("CONFLICT", "旧附件的保留版本已变化，请重新选择")
    const { getFileAttachmentParserClient } = await import("../file-attachment-parser/client")
    const parsed = await getFileAttachmentParserClient().parse({ kind: "bytes", fileName: attachment.filename,
      bytes: Uint8Array.from(bytes).buffer, ...botDocumentOptions(attachment) }, excerpt.length, "bot-attachment-source:" + file.id)
    if (parsed.content !== excerpt || !parsed.textSource)
      throw new BotError("CONFLICT", "旧附件正文与已选版本不一致，请重新选择")
    const offset = parsed.textSource.firstAuthorOffset
    return { firstAuthorOffset: offset == null ? null : attachment.content.length - excerpt.length + offset }
  } finally { await opened.handle.close() }
}

export function assertBotParts(submission: BotAttachmentSubmission, files: readonly BotInputFile[], body: string) {
  const ids = submission.parts?.flatMap(p => p.type === "attachment" ? [p.attachmentId] : []) ?? []
  // An authored question can itself start with a complete browser or quote
  // example. Consume at most one outer envelope, only when the wire text needs it.
  const expected = submission.userText || "📎 附件"
  const matches = (text: string) => text.trim() === expected ||
    (text.startsWith(BOT_BROWSER_PROMPT_PREFIX) && text.slice(BOT_BROWSER_PROMPT_PREFIX.length).trim() === expected)
  const matched = matches(body) || matches(parseBotMessageReply(body)?.message ?? "")
  const excerptIds = (submission.excerpts ?? []).map(e => "excerpt-" + e.position)
  if (!matched || ids.length !== files.length + excerptIds.length ||
      excerptIds.some(id => !ids.includes(id)) ||
      new Set(ids).size !== ids.length || files.some(file => !ids.includes(file.id) || !verified(file)))
    throw new BotError("CONFLICT", "附件问题或原件已变化，请重新核对")
}

export function assertFrozenBotRecipients(submission: BotAttachmentSubmission,
  actual: BotAttachmentRecipient[], files: readonly BotInputFile[], body: string) {
  if (actual.some(item => item.scope.capability === "catalog-unavailable"))
    throw new BotError("CONFLICT", "模型目录暂不可读，无法核实接收端，请恢复后重新发送")
  if (!submission.parts && actual.some(item => item.scope.textPlan))
    throw new BotError("CONFLICT", "当前附件需要新版发送方式，请重新选择")
  if (submission.parts) {
    assertBotParts(submission, files, body)
  } else {
  const ordered = withBotExcerpts(files.map(verified), submission.excerpts)
  const starts = ordered.map(file => body.indexOf(buildAttachmentMessageParts([file], true).attachmentModelBlocks.trim()))
  const prefix = body.slice(0, Math.min(...starts))
  const unquoted = parseBotMessageReply(prefix)?.message ?? prefix
  const question = (unquoted.startsWith(BOT_BROWSER_PROMPT_PREFIX)
    ? unquoted.slice(BOT_BROWSER_PROMPT_PREFIX.length) : unquoted).trim()
  if (submission.excerpts?.length || body.includes(BOT_EXCERPT_NOTICE) || body.includes(BOT_FILE_INFO_NOTICE)) {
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
    return !prior || !sameTextPlan(prior.textPlan, scope.textPlan) || prior.version !== scope.version || prior.mode !== scope.mode ||
      prior.routeFingerprint !== scope.routeFingerprint ||
      prior.modelId !== scope.modelId || prior.capability !== scope.capability || prior.omittedImages !== scope.omittedImages
  })) throw new BotError("CONFLICT", "模型、收件人或附件发送范围已变化，请重新核对")
}

export function assertPreparedBotExcerpts(submission: BotAttachmentSubmission, body: string | null) {
  const unquoted = body ? parseBotMessageReply(body)?.message ?? body : ""
  const withoutBrowser = unquoted.startsWith(BOT_BROWSER_PROMPT_PREFIX) ? unquoted.slice(BOT_BROWSER_PROMPT_PREFIX.length) : unquoted
  const attachments = withoutBrowser.startsWith(submission.userText) ? withoutBrowser.slice(submission.userText.length) : withoutBrowser
  const observed = [...userAttachmentSpans(attachments)].filter(span => !span.selfClosing &&
    !/ (?:input_id|path)="/.test(span.attrs) && [BOT_EXCERPT_NOTICE, BOT_FILE_INFO_NOTICE].some(
      notice => attachments.startsWith("\n" + notice + "\n\n", span.openingEnd + 1)))
    .map(span => attachments.slice(span.start, span.end))
  const expected = (submission.excerpts ?? []).map(e => buildAttachmentMessageParts([excerptFile(e)], true).attachmentModelBlocks.trim())
  if (observed.length !== expected.length || expected.some((block, i) => observed[i] !== block))
    throw new BotError("CONFLICT", "输入处理改变了已确认的附件摘要，请重新发送")
}

/** Mentions select recipients. A standalone mention cannot replace a question for a text-only image delivery. */
export function privateAttachmentQuestion(message: string, text: string,
  mentions?: readonly { start: number; end: number }[]) {
  const wire = message.trimEnd()
  if (!mentions?.length || !wire.endsWith(text)) return text
  const offset = wire.length - text.length
  return groupAttachmentQuestion(text, mentions.filter(m => m.start >= offset)
    .map(m => ({ start: m.start - offset, end: m.end - offset })))
}

export function groupAttachmentQuestion(text: string, mentions?: readonly { start: number; end: number }[]) {
  for (const mention of [...(mentions ?? [])].reverse()) text = text.slice(0, mention.start) + text.slice(mention.end)
  return text.trim()
}

export function botFrozenScope(task: Pick<BotTask, "origin">) {
  return task.origin.kind === "group" || task.origin.kind === "user" || task.origin.kind === "work" ? task.origin.attachmentDelivery : undefined
}

/** A text-only delivery cannot grant the embedded pixels through the document's original bytes. */
export function canReadGroupOriginal(task: BotTask, file: BotInputFile) {
  return task.origin.kind === "group" && !restrictBotOriginal(file) && !isBotImageInput(file) &&
    (!hasBotInputImages(file) || task.origin.attachmentDelivery?.mode === "images")
}

export function botSkillAttachmentLabel(file: BotInputFile) {
  const label = "📎 " + JSON.stringify([file.file.filename, file.id])
  return file.attachment?.fileInfoOnly ? label + " " + fileInfoDescription(file.file.size) : label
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
