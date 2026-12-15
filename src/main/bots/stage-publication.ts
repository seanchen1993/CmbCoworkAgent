import { createHash } from "node:crypto"
import { BotError } from "../../shared/bots/contracts"
import { isBotGroupPass } from "../../shared/bots/group-discussion"
import { isBotRoutineSilent } from "../../shared/bots/routine-silence"
import { projectCoordinatorTranscriptNoise } from "../../shared/internal-notification-turn"
import { isVisibleTranscriptMessage } from "../../shared/transcript-visibility"
import { stripThinkBlocksForDisplay } from "../../shared/think-block-display"
import { getDb, getThreadMessagesByIds } from "../db"
import { botImReplyText } from "../services/im/bot-reply-text"

/** Pick one persisted assistant reply and the user turn it belongs to, including older transcripts. */
export function readStageReply(threadId: string, messageId: string, workspace?: string) {
  const db = getDb()
  return db.withReadSnapshot(() => {
    // Standalone publications have no user row. Their ID is also the host's
    // request ID, which the store verifies against the publication receipt.
    let requestId: string | undefined
    if (messageId.startsWith("work-result-publication-")) {
      requestId = messageId
    } else {
      const stmt = db.prepare(`SELECT message_id FROM thread_messages
        WHERE thread_id=? AND role='user' AND ordinal < (
          SELECT ordinal FROM thread_messages WHERE thread_id=? AND message_id=? AND role='assistant'
        ) ORDER BY ordinal DESC,created_at DESC,message_id DESC LIMIT 1`)
      try {
        stmt.bind([threadId, threadId, messageId])
        if (stmt.step()) requestId = String(stmt.getAsObject().message_id)
      } finally { stmt.free() }
    }
    const [message] = requestId ? getThreadMessagesByIds(threadId, [messageId]) : []
    if (!requestId || message?.role !== "assistant" || message.is_error ||
        ("subagent_tool_call_id" in message && message.subagent_tool_call_id))
      throw new BotError("CONFLICT", "请选择一条已经保存的 Bot 文字回复。")
    const content = typeof message.content === "string" ? message.content
      : message.content.filter(part => part.type === "text").map(part => part.text).join("\n")
    const visible = projectCoordinatorTranscriptNoise("assistant", stripThinkBlocksForDisplay(content), message.tool_calls)
    const summary = botImReplyText(visible.contentText.trim(), [], workspace ? [workspace] : [])
    if (visible.hidden || !summary || !isVisibleTranscriptMessage("assistant", summary) || isBotRoutineSilent(summary) || isBotGroupPass(summary))
      throw new BotError("CONFLICT", "这条消息没有可以发到群里的正文。")
    if (summary.length > 60000)
      throw new BotError("CONFLICT", "这条回复超过招乎的字数上限，请选择较短的回复或分享报告附件。")
    return { requestId, summary, fingerprint: createHash("sha256").update(summary).digest("hex") }
  })
}
