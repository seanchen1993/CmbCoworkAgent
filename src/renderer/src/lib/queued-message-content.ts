import type { QueuedMessage, SkillMetadata } from "@/types"
import { hasNarrowedAttachmentSelection } from "../../../shared/attachment-selection"
import { compileAttachmentMessageV2 } from "../../../shared/attachment-message-v2"
import { formatBotMessageReply } from "../../../shared/bots/message-reply"
import { userAttachmentSpans } from "../../../shared/user-attachment-display"
import { BOT_BROWSER_PROMPT_PREFIX } from "../../../shared/user-input-transport"
import { parseBotMessageMentions } from "../../../shared/bots/message-mentions"
import type { BotMessageMention } from "../../../shared/bots/contracts"
import { parseBotInputFileIds } from "../../../shared/bots/input-files"
import { appendBtwReferences, readBtwReferences } from "../../../shared/btw-references"
// Relative (not "@/") so this module stays importable from tsx unit tests, which
// don't resolve the "@/" path alias for runtime values. skill-marker has no
// imports of its own, so the chain stays alias-free.
import { formatSkillUseBlock, parseSkillUseBlock } from "../features/slash-commands/skill-marker"
import { findEnabledSkillSelection } from "./skill-ids"
import {
  formatBuiltinBrowserTranscriptMessage,
  formatBuiltinBrowserTransportMessage
} from "../features/builtin-browser/chat-integration"

// ── Queued-message content builders ───────────────────────────────────────────
// A QueuedMessage stores its parts (text / attachment XML / display prefix / skill
// block) separately so it can be edited in place. These derive the two rendered
// forms — the model payload and the user-facing bubble — matching exactly what a
// live (non-queued) send composes, so a drained draft is byte-identical to typing
// and sending it directly.

export const SELECTION_REFERENCE_ERROR = "此草稿仅发送部分附件内容，不能附带历史引用。请先移除引用。"

export function hasQueuedSelectionReferences(message: QueuedMessage): boolean {
  return Boolean((message.botReplyTo || message.attachmentSideReferences?.length) &&
    message.attachmentInputs && hasNarrowedAttachmentSelection(message.attachmentInputs.files))
}

export function getQueuedModelContent(
  message: QueuedMessage,
  browserTarget: "workbench" | "bot" = "workbench",
  verifiedBody?: string
): string {
  // These references are inserted into the current turn, beyond history filtering.
  if (browserTarget === "workbench" && hasQueuedSelectionReferences(message))
    throw new Error(SELECTION_REFERENCE_ERROR)
  const workbenchReply = browserTarget === "workbench" ? message.botReplyTo : undefined
  const inputs = message.attachmentInputs
  const compiled = verifiedBody ?? (inputs?.partsV2 ? compileAttachmentMessageV2(inputs.partsV2, inputs.files,
    message.attachmentConsent?.mode === "text").message : message.text)
  const authored = appendBtwReferences(compiled, message.attachmentSideReferences ?? [])
  const text =
    message.builtinBrowser && browserTarget === "bot"
      ? `${BOT_BROWSER_PROMPT_PREFIX}${authored}`
      : formatBuiltinBrowserTransportMessage(authored, !workbenchReply && message.builtinBrowser === true)
  const primary = `${text}${message.attachmentModelBlocks ?? ""}`.trim()
  const content = [primary, message.skillBlock].filter((part) => part && part.trim()).join("\n\n")
  if (!message.botReplyTo) return content
  // Insert a real quote before the entire authored V2 question. Inferring
  // browser selection from its first words would split a literal prefix.
  if (browserTarget === "bot" && message.botAttachmentSubmission?.parts && !message.builtinBrowser)
    return formatBotMessageReply("", message.botReplyTo) + content
  const quoted = formatBotMessageReply(content, message.botReplyTo, browserTarget)
  // The workbench browser prefix stays outermost. The quote is only model
  // context here; this path cannot issue a Bot reply receipt.
  return workbenchReply ? formatBuiltinBrowserTransportMessage(quoted, message.builtinBrowser === true) : quoted
}

export function getQueuedDisplayContent(message: QueuedMessage, includeWorkbenchReply = false): string {
  const inputs = message.attachmentInputs
  const botParts = message.botAttachmentSubmission?.parts
  const primary = botParts ? botParts.map(p => p.type === "text" ? p.text : `📎 ${message.botAttachmentLabels?.[p.attachmentId] ?? "附件"}`).join("") :
    inputs?.partsV2 ? compileAttachmentMessageV2(inputs.partsV2, inputs.files).displayMessage : message.attachmentDisplayPrefix
    ? [message.attachmentDisplayPrefix, message.text.trim()].filter(Boolean).join("\n\n")
    : message.text.trim()
  const withReferences = appendBtwReferences(primary, message.attachmentSideReferences ?? [])
  const body = includeWorkbenchReply && message.botReplyTo
    ? formatBotMessageReply(withReferences, message.botReplyTo, "workbench")
    : withReferences
  const visible = formatBuiltinBrowserTranscriptMessage(body, message.builtinBrowser === true)
  const visibleSkillBlock = message.contextLabel === "requirement-workbench" ? undefined : message.skillBlock
  return [visible, visibleSkillBlock].filter((part) => part && part.trim()).join("\n\n")
}

/** Keep real attachment references separate from display text and part of request identity. */
export function getQueuedBotMessageInput(draft: QueuedMessage): {
  message: string
  mentions?: BotMessageMention[]
  inputFileIds?: string[]
  explicitSkill?: QueuedMessage["botExplicitSkill"]
  attachmentSubmission?: QueuedMessage["botAttachmentSubmission"]
} {
  const explicitSkill = draft.botExplicitSkill
  const transport = explicitSkill
    ? { ...draft, skillBlock: undefined, text: draft.text.trim() ? draft.text : `使用技能 ${explicitSkill.name}` }
    : draft
  const admitted = draft.botAttachmentSubmission?.parts ? { ...transport, attachmentModelBlocks: undefined } : transport
  const message = getQueuedModelContent(admitted, "bot").trim()
  const selected = parseBotMessageMentions(draft.text, draft.botMentions)
  const inputFileIds = parseBotInputFileIds(draft.botInputFileIds)
  const fields = {
    ...(inputFileIds.length ? { inputFileIds } : {}),
    ...(explicitSkill ? { explicitSkill } : {}),
    ...(draft.botAttachmentSubmission ? { attachmentSubmission: draft.botAttachmentSubmission } : {})
  }
  if (!selected.length) return { message, ...fields }
  const prefix = draft.builtinBrowser ? BOT_BROWSER_PROMPT_PREFIX : ""
  const primary = prefix + admitted.text + (admitted.attachmentModelBlocks ?? "")
  const leading = primary.length - primary.trimStart().length
  const unquoted = getQueuedModelContent({ ...admitted, botReplyTo: undefined }, "bot")
  const quoted = getQueuedModelContent(admitted, "bot")
  const offset = prefix.length - leading + quoted.length - unquoted.length
  const mentions = selected.map((mention) => ({
    ...mention,
    start: mention.start + offset,
    end: mention.end + offset
  }))
  return { message, mentions: parseBotMessageMentions(message, mentions), ...fields }
}

/** Work creation rebuilds attachments from Host receipts, so every original block needs one. */
export function getQueuedBotWorkCreationInput(draft: QueuedMessage): ReturnType<typeof getQueuedBotMessageInput> {
  const input = getQueuedBotMessageInput({ ...draft, attachmentModelBlocks: undefined })
  const ids = input.inputFileIds ?? []
  if (draft.botAttachmentSubmission?.parts) return input
  const source = draft.attachmentModelBlocks ?? ""
  const spans = Array.from(userAttachmentSpans(source))
  let end = 0
  const invalid = spans.some((span, i) => {
    const extra = source.slice(end, span.start).trim()
    end = span.end
    return Boolean(extra || span.incomplete || span.selfClosing ||
      /^ input_id="([^"]+)"(?=\s)/.exec(span.attrs)?.[1] !== ids[i])
  })
  if (invalid || spans.length !== ids.length || source.slice(end).trim() || (!spans.length && draft.attachmentDisplayPrefix?.trim()))
    throw new Error("原草稿已保留。请在输入框重新选择附件，再交办新任务。")
  return input
}

export function getQueuedPreview(message: QueuedMessage, sideConversation = false): string {
  const references = sideConversation ? readBtwReferences(message.text) : undefined
  const content = getQueuedDisplayContent(references?.quotes.length
    ? { ...message, text: references.body, builtinBrowser: false }
    : message)
  const display = (message.skillBlock && message.contextLabel !== "requirement-workbench"
    ? parseSkillUseBlock(content)?.rest ?? content : content).replace(/\s+/g, " ").trim()
  return display || (references?.quotes.length ? `${references.quotes.length} 条注释` : "待执行消息")
}

/** Parked drafts only resume on request. A possibly accepted handoff still fences the whole queue. */
export function nextOrdinaryQueuedMessage(messages: readonly QueuedMessage[]): QueuedMessage | undefined {
  if (hasUnresolvedQueuedHandoff(messages)) return
  return messages.find(message => !message.parkedForConversationLink && !message.botExplicitSkill && !message.botWorkReference && !hasBotAttachmentInputs(message))
}

export function hasBotAttachmentInputs(message: QueuedMessage): boolean {
  return Boolean(message.botInputFileIds?.length || message.botAttachmentSubmission)
}

/** Parked originals remain bound to their work, even when a later association reuses its thread. */
export function isParkedBotAttachment(message: QueuedMessage): boolean {
  return Boolean(message.parkedForConversationLink && message.botHandoffTarget &&
    !message.handoffRequestedAt && hasBotAttachmentInputs(message))
}

export function hasUnresolvedQueuedHandoff(messages: readonly QueuedMessage[]): boolean {
  return messages.some(message => message.handoffRequestedAt || (message.botHandoffTarget && !isParkedBotAttachment(message)))
}

export function canResumeParkedQueuedMessage(message: QueuedMessage): boolean {
  return message.parkedForConversationLink === true && !message.handoffRequestedAt &&
    !message.botHandoffTarget && !message.botSkillTarget && !message.botWorkReference && !hasBotAttachmentInputs(message)
}

/** Only an explicitly resumed parked skill can leave the Bot queue with its original selection. */
export function prepareParkedSkillResume(
  message: QueuedMessage,
  skills: readonly SkillMetadata[],
  disabledSkillIds: ReadonlySet<string>
): Pick<QueuedMessage, "parkedForConversationLink" | "botExplicitSkill" | "skillBlock"> | undefined {
  if (!canResumeParkedQueuedMessage(message) || !message.botExplicitSkill) return
  const { name, path } = message.botExplicitSkill
  const marker = parseSkillUseBlock(message.skillBlock ?? "")
  if (!marker || marker.rest.trim() || marker.skillName !== name.trim() || marker.skillPath !== path.trim()) return
  const skill = findEnabledSkillSelection(message.botExplicitSkill, skills, disabledSkillIds)
  if (!skill) return
  return { parkedForConversationLink: false, botExplicitSkill: undefined, skillBlock: formatSkillUseBlock(skill) }
}

// Mirror handleSubmit's guard: if a user message literally contains a coordinator
// control marker, prefix it so it can't be mistaken for an internal notification.
const COORDINATOR_INTERNAL_MARKER_RE =
  /\[\[CMB_COORDINATOR_(?:WORKER_NOTIFICATION|INTERNAL_(?:CONTEXT|NOTIFICATION)_(?:START|END))\]\]/

export function guardCoordinatorPlainText(displayContent: string): string {
  return COORDINATOR_INTERNAL_MARKER_RE.test(displayContent)
    ? `用户输入的普通文本：\n\n${displayContent}`
    : displayContent
}

export interface QueuedMessageReconciliation {
  pendingIds: string[]
  injectedIds: string[]
  durableIds: string[]
}

export type GuidedMessageDisposition = "durable" | "owned_by_run" | "unconsumed"

/** Classify a handed-off draft. Durable wins because run cleanup may already
 * have removed its transient injected id by the time the renderer asks. */
export function classifyGuidedMessage(
  messageId: string,
  reconciliation: QueuedMessageReconciliation
): GuidedMessageDisposition {
  if (reconciliation.durableIds.includes(messageId)) return "durable"
  if (
    reconciliation.pendingIds.includes(messageId) ||
    reconciliation.injectedIds.includes(messageId)
  ) {
    return "owned_by_run"
  }
  return "unconsumed"
}

/** A pump may claim only the exact draft version it started preparing. */
export function canClaimQueuedMessage(
  expected: QueuedMessage,
  current: QueuedMessage | undefined
): boolean {
  return Boolean(
    current &&
    current.id === expected.id &&
    !current.handoffRequestedAt &&
    !current.parkedForConversationLink &&
    !current.botHandoffTarget &&
    !hasBotAttachmentInputs(current) &&
    !current.botExplicitSkill && !current.botWorkReference &&
    current.updated_at.getTime() === expected.updated_at.getTime()
  )
}

// ── Draft-queue localStorage key ──────────────────────────────────────────────
// Lives here (not thread-context.tsx, where the queue itself is persisted) so
// store.ts's deleteThread can import it to clean this up on thread deletion
// without a circular import — thread-context.tsx imports FROM store.ts.
const QUEUE_STORAGE_PREFIX = "cmbcowork:message-queue:"

export function queueStorageKey(threadId: string): string {
  return `${QUEUE_STORAGE_PREFIX}${threadId}`
}
