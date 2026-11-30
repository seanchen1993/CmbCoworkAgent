import type { QueuedMessage, SkillMetadata } from "@/types"
import { formatBotMessageReply } from "../../../shared/bots/message-reply"
import { BOT_BROWSER_PROMPT_PREFIX } from "../../../shared/user-input-transport"
import { parseBotMessageMentions } from "../../../shared/bots/message-mentions"
import type { BotMessageMention } from "../../../shared/bots/contracts"
import { parseBotInputFileIds } from "../../../shared/bots/input-files"
import { readBtwReferences } from "../../../shared/btw-references"
import { relocateManagedStoragePath, type RequirementStorageMove } from "../../../shared/requirement-storage-path"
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

// Only the outer, composer-generated envelopes carry operational paths. File contents
// (including examples of attachment tags), user prose and Bot receipt payloads are opaque.
function relocateQueuedBlocks(blocks: string, moves: readonly RequirementStorageMove[]): string {
  const relocateXml = (encoded: string) => {
    const path = encoded
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
    const next = relocateManagedStoragePath(path, moves)
    return next === path
      ? encoded
      : next
          .replace(/&/g, "&amp;")
          .replace(/"/g, "&quot;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
  }
  const envelope =
    /\n\n<attachment filename="[^"]*"(?: media="image" slot="\d+" \/>|(?: input_id="[^"]*")?(?: path="([^"]*)")? type="[^"]*" size="\d+"(?: truncated="true")?>\n[\s\S]*?\n<\/attachment>)/gy
  let offset = 0
  let result = ""
  while (offset < blocks.length) {
    const part = envelope.exec(blocks)
    if (!part) return blocks
    result += part[1]
      ? part[0].replace(/ path="[^"]*"/, () => ' path="' + relocateXml(part[1]) + '"')
      : part[0]
    offset = envelope.lastIndex
  }
  return result
}

function relocateQueuedSkill(block: string, moves: readonly RequirementStorageMove[]): string {
  const skill = parseSkillUseBlock(block)
  if (!skill || skill.rest) return block
  const updated = relocateManagedStoragePath(skill.skillPath, moves)
  if (updated === skill.skillPath) return block
  const encoded = updated.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  return block.replace(
    /<path>[^<>]*<\/path>(?=\s*<\/CMBDEVCLAW-SKILL-USE-V1>\s*$)/,
    () => "<path>" + encoded + "</path>"
  )
}

/** The queue key identifies a thread, not its Host. Only a known local client owns these paths. */
export function localBotStoragePatch(
  draft: QueuedMessage,
  hostId?: string
): Partial<QueuedMessage> | undefined {
  if (hostId !== "local" || draft.imageDelivery || typeof window === "undefined") return
  const moves = window.api?.storageManagement?.requirementMoves?.() ?? []
  if (!moves.length) return
  const patch: Partial<QueuedMessage> = {}
  const skill = draft.botExplicitSkill
  if (skill) {
    const path = relocateManagedStoragePath(skill.path, moves)
    if (path !== skill.path) patch.botExplicitSkill = { ...skill, path }
  }
  if (draft.skillBlock) {
    const block = relocateQueuedSkill(draft.skillBlock, moves)
    if (block !== draft.skillBlock) patch.skillBlock = block
  }
  const target = draft.botSkillTarget
  if (target?.kind === "create" && "path" in target) {
    const path = relocateManagedStoragePath(target.path, moves)
    if (path !== target.path) patch.botSkillTarget = { ...target, path }
  }
  if (draft.attachmentModelBlocks) {
    const blocks = relocateQueuedBlocks(draft.attachmentModelBlocks, moves)
    if (blocks !== draft.attachmentModelBlocks) patch.attachmentModelBlocks = blocks
  }
  return Object.keys(patch).length ? patch : undefined
}

export function getQueuedModelContent(
  message: QueuedMessage,
  browserTarget: "workbench" | "bot" = "workbench"
): string {
  const workbenchReply = browserTarget === "workbench" ? message.botReplyTo : undefined
  const text =
    message.builtinBrowser && browserTarget === "bot"
      ? `${BOT_BROWSER_PROMPT_PREFIX}${message.text}`
      : formatBuiltinBrowserTransportMessage(
          message.text,
          !workbenchReply && message.builtinBrowser === true
        )
  const moves =
    browserTarget === "workbench" &&
    !message.imageDelivery?.frozen &&
    (message.attachmentModelBlocks || message.skillBlock) &&
    typeof window !== "undefined"
      ? (window.api?.storageManagement?.requirementMoves?.() ?? [])
      : []
  const attachments = message.attachmentModelBlocks ?? ""
  const primary =
    `${text}${moves.length ? relocateQueuedBlocks(attachments, moves) : attachments}`.trim()
  const skill =
    moves.length && message.skillBlock
      ? relocateQueuedSkill(message.skillBlock, moves)
      : message.skillBlock
  const content = [primary, skill].filter((part) => part && part.trim()).join("\n\n")
  if (!message.botReplyTo) return content
  const quoted = formatBotMessageReply(content, message.botReplyTo, browserTarget)
  // The workbench browser prefix stays outermost. The quote is only model
  // context here; this path cannot issue a Bot reply receipt.
  return workbenchReply
    ? formatBuiltinBrowserTransportMessage(quoted, message.builtinBrowser === true)
    : quoted
}

export function getQueuedDisplayContent(message: QueuedMessage, includeWorkbenchReply = false): string {
  const primary = message.attachmentDisplayPrefix
    ? [message.attachmentDisplayPrefix, message.text.trim()].filter(Boolean).join("\n\n")
    : message.text.trim()
  const body = includeWorkbenchReply && message.botReplyTo
    ? formatBotMessageReply(primary, message.botReplyTo, "workbench")
    : primary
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
} {
  const explicitSkill = draft.botExplicitSkill
  const transport = explicitSkill
    ? { ...draft, skillBlock: undefined, text: draft.text.trim() ? draft.text : `使用技能 ${explicitSkill.name}` }
    : draft
  const message = getQueuedModelContent(transport, "bot").trim()
  const selected = parseBotMessageMentions(draft.text, draft.botMentions)
  const inputFileIds = parseBotInputFileIds(draft.botInputFileIds)
  const fields = {
    ...(inputFileIds.length ? { inputFileIds } : {}),
    ...(explicitSkill ? { explicitSkill } : {})
  }
  if (!selected.length) return { message, ...fields }
  const prefix = draft.builtinBrowser ? BOT_BROWSER_PROMPT_PREFIX : ""
  const primary = prefix + draft.text + (draft.attachmentModelBlocks ?? "")
  const leading = primary.length - primary.trimStart().length
  const unquoted = getQueuedModelContent({ ...transport, botReplyTo: undefined }, "bot")
  const quoted = getQueuedModelContent(transport, "bot")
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
  // The composer escapes closing tags in file contents. Only inspect each block's
  // opening header and compare it to the separate picker receipts, never derive a receipt from the text.
  const blocks = (draft.attachmentModelBlocks ?? "").trim().split("\n</attachment>")
  const trailing = blocks.pop()
  if (trailing || blocks.length !== ids.length || (!blocks.length && draft.attachmentDisplayPrefix?.trim()) ||
      blocks.some((block, i) => /^\s*<attachment filename="[^"]*" input_id="([^"]+)"(?=\s)/.exec(block)?.[1] !== ids[i]))
    throw new Error("原草稿已保留。请在输入框重新选择附件，再交办新任务。")
  return input
}

export function getQueuedPreview(message: QueuedMessage, sideConversation = false): string {
  const references = sideConversation ? readBtwReferences(message.text) : undefined
  const content = getQueuedDisplayContent(
    references?.quotes.length
      ? { ...message, text: references.body, builtinBrowser: false }
      : message
  )
  const display = (parseSkillUseBlock(content)?.rest ?? content).replace(/\s+/g, " ").trim()
  return display || (references?.quotes.length ? `${references.quotes.length} 条注释` : "待执行消息")
}

/** Parked drafts only resume on request. A possibly accepted handoff still fences the whole queue. */
export function nextOrdinaryQueuedMessage(messages: readonly QueuedMessage[]): QueuedMessage | undefined {
  if (hasUnresolvedQueuedHandoff(messages)) return
  return messages.find(message => !message.parkedForConversationLink && !message.botExplicitSkill)
}

export function hasUnresolvedQueuedHandoff(messages: readonly QueuedMessage[]): boolean {
  return messages.some(message => message.handoffRequestedAt || message.botHandoffTarget)
}

export function canResumeParkedQueuedMessage(message: QueuedMessage): boolean {
  return message.parkedForConversationLink === true && !message.handoffRequestedAt &&
    !message.botHandoffTarget && !message.botSkillTarget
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
  const selection = localBotStoragePatch(message, "local")?.botExplicitSkill ?? message.botExplicitSkill
  const skill = findEnabledSkillSelection(selection, skills, disabledSkillIds)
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
    !current.botExplicitSkill &&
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
