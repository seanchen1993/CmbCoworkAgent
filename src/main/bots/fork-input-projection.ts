import { getDb, getThreadCore, getThreadMessageIdentityContext } from "../db"
import { normalizeMessageContent } from "../../shared/thread-message-content"
import { attachmentDisplayBlock, attachmentDisplayText } from "../../shared/user-attachment-display"
import type { Message } from "../types"
import { getMessageProviderOccurrenceIdentity, getMessageProviderSourceId } from "../../shared/message-role-collision"
import { botHistoricalMessageReader } from "./history-input-projection"
import { isBotThreadMessageId, projectBotReplyInput, verifiedBotMessageReply, type BotHistoryInputOrigin } from "../../shared/bots/message-reply"

type Identity = Pick<Message, "id" | "role" | "provider_source_id" | "provider_occurrence">
type ReplyOrigin = NonNullable<BotHistoryInputOrigin["replyTo"]>

/** The transcript row stores display text. Reuse the model-only column for an admitted, pixel-free desktop turn. */
export function persistPlainAttachmentInput(threadId: string, messageId: string, visible: string, prepared: string) {
  const db = getDb()
  const stored = attachmentDisplayText(normalizeMessageContent([attachmentDisplayBlock(visible)]))
  if (stored === undefined) throw new Error("附件历史展示无效")
  db.run(`UPDATE thread_messages SET bot_input_projection=?
    WHERE thread_id=? AND message_id=? AND role='user'
    AND json_extract(content_json,'$[0].attachmentLayoutVersion')=2
    AND json_extract(content_json,'$[0].text')=?
    AND (bot_input_projection IS NULL OR bot_input_projection=?)`, [prepared, threadId, messageId, stored, prepared])
  if (db.getRowsModified() !== 1) throw new Error("附件历史展示已改变，请检查原消息")
}

/** Model-only metadata; the ordinary transcript and renderer write protocol do not expose it. */
export function readForkInputProjections(threadId: string, ids: readonly string[]): Map<string, string | null> {
  const result = new Map<string, string | null>()
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100)
    const placeholders = batch.map(() => "?").join(",")
    const rows = getDb().exec(`SELECT message_id, bot_input_projection FROM thread_messages
      WHERE thread_id=? AND role='user' AND message_id IN (${placeholders}) AND bot_input_projection IS NOT NULL
      UNION ALL SELECT provider_source_id, bot_input_projection FROM thread_messages
      WHERE thread_id=? AND role='user' AND provider_source_id IN (${placeholders}) AND bot_input_projection=''`,
      [threadId, ...batch, threadId, ...batch])[0]?.values ?? []
    for (const [id, text] of rows) {
      if (result.get(String(id)) !== null) result.set(String(id), typeof text === "string" && text ? text : null)
    }
  }
  return result
}

/** Static display identity of a copied quote. It grants no source navigation or execution authority. */
export function readForkReplyOrigins(threadId: string, ids: readonly string[]): Map<string, ReplyOrigin> {
  const result = new Map<string, ReplyOrigin>()
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100)
    const rows = getDb().exec(`SELECT message_id, bot_fork_reply_origin FROM thread_messages
      WHERE thread_id=? AND role='user' AND message_id IN (${batch.map(() => "?").join(",")})
        AND bot_fork_reply_origin IS NOT NULL`, [threadId, ...batch])[0]?.values ?? []
    for (const [id, stored] of rows) {
      if (typeof stored !== "string") continue
      try {
        const reply = JSON.parse(stored) as ReplyOrigin
        if (isBotThreadMessageId(reply.id) && Number.isSafeInteger(reply.ordinal) && reply.ordinal >= 0 &&
            (reply.role === "user" || reply.role === "assistant")) result.set(String(id), reply)
      } catch { /* Legacy or invalid data cannot authorize a display projection. */ }
    }
  }
  return result
}

/** Called synchronously inside the existing cold Fork batch, after its transcript insert.
 * A failed copy is removed by the existing Fork rollback. Source and target retain their
 * ordinary visible text. Only exact user identities may carry a trusted admission forward.
 */
export function copyForkInputProjections(input: {
  sourceThreadId: string
  targetThreadId: string
  messages: readonly Identity[]
  persistedMessages: readonly Identity[]
  excludedInputIds?: (ids: readonly string[]) => ReadonlySet<string>
  prepared: readonly (Identity & { text: string | null })[]
}): void {
  const inherited = readForkInputProjections(input.sourceThreadId,
    input.persistedMessages.filter(message => message.role === "user").map(message => message.id))
  const decisions = new Map<string, string | null>()
  for (const message of input.prepared) {
    if (message.role === "user") decisions.set(getMessageProviderOccurrenceIdentity(message), message.text)
  }
  // A second Fork must retain the already projected body rather than replace
  // it with the original checkpoint's reference-bearing admission string.
  for (const message of input.persistedMessages) {
    if (message.role === "user" && inherited.has(message.id))
      decisions.set(getMessageProviderOccurrenceIdentity(message), inherited.get(message.id)!)
  }
  const readOrigins = botHistoricalMessageReader(input.sourceThreadId, () => getThreadCore(input.sourceThreadId))
  const userMessages = input.messages.filter(message => message.role === "user")
  const userIds = userMessages.map(message => message.id)
  // The checkpoint may already have a prepared body even though the provider rejected it.
  // Copy its omission into the new thread, which no longer owns the original Bot receipt.
  const sourceIds = [...new Set([...userIds, ...userMessages.map(getMessageProviderSourceId)])]
  const excluded = input.excludedInputIds?.(sourceIds)
  for (const message of userMessages) {
    if (excluded?.has(message.id) || excluded?.has(getMessageProviderSourceId(message)))
      decisions.set(getMessageProviderOccurrenceIdentity(message), null)
  }
  const origins = readOrigins?.(userIds)
  const forkReplies = readForkReplyOrigins(input.sourceThreadId, userIds)
  const replies = new Map(userMessages.flatMap(message => {
    const reply = origins?.get(message.id)?.replyTo ?? forkReplies.get(message.id)
    return reply ? [[getMessageProviderOccurrenceIdentity(message), reply] as const] : []
  }))
  if (!decisions.size && !replies.size) return
  const targets = getThreadMessageIdentityContext(input.targetThreadId,
    userMessages.map(message => ({
      messageId: message.id, role: message.role,
      providerSourceId: message.provider_source_id, providerOccurrence: message.provider_occurrence
    })), 1)
  for (const message of targets) {
    const identity = getMessageProviderOccurrenceIdentity(message)
    const reply = replies.get(identity)
    if (message.role !== "user" || (!decisions.has(identity) && !reply)) continue
    const visible = attachmentDisplayText(message.content) ?? message.content
    const admitted = decisions.has(identity) ? decisions.get(identity) : visible
    const text = typeof admitted === "string" ? projectBotReplyInput(admitted, reply) : null
    // Bound this sparse private column even when a Hook returns an unusually large
    // string. Omit such model excerpts instead of falling back to unapproved raw text.
    // A validated desktop input is already durable and can contain 24,000 multi-byte document characters.
    const alreadyStored = inherited.has(message.id) && inherited.get(message.id) === text
    const value = typeof text === "string" && (alreadyStored || Buffer.byteLength(text, "utf8") <= 64 * 1024) ? text : ""
    const display = typeof visible === "string" && verifiedBotMessageReply(visible, reply) && reply
      ? JSON.stringify({ id: reply.id, ordinal: reply.ordinal, role: reply.role }) : null
    if (value === message.content && admitted !== null && !display) continue
    getDb().run(`UPDATE thread_messages SET bot_input_projection=?, bot_fork_reply_origin=?
      WHERE thread_id=? AND message_id=? AND role='user'`,
      [value === message.content && admitted !== null ? null : value, display, input.targetThreadId, message.id])
  }
}
