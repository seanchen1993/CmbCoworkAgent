import { rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { botDirectory } from "./paths"
import { exportBotFile } from "./file-copy"
import { isBotDeliverySnapshotPath } from "./delivery-receipt"
import { botSnapshotSourceRoot } from "./attachment-storage"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import type { BotGroupCopiedWork } from "./thread-context"
import { z } from "zod"
import { tool } from "langchain"
import { BotError, type BotDefinition } from "../../shared/bots/contracts"
import {
  botContinuationTaskId,
  isBotCommandNotificationMessageId,
  isBotReactionNotificationMessageId,
  isBotWorkReviewInput
} from "../../shared/bots/task-continuation"
import { isBotRoutineSilent } from "../../shared/bots/routine-silence"
import { isVisibleTranscriptMessage } from "../../shared/checkpoint-transcript"
import { projectCoordinatorTranscriptNoise } from "../../shared/internal-notification-turn"
import { cleanUserAttachmentContentForDisplay } from "../../shared/user-attachment-display"
import { projectVisibleChatSearchContent } from "../../shared/chat-search-visible-content"
import { stripThinkBlocksForDisplay } from "../../shared/think-block-display"
import {
  getDb,
  getThreadMessageCount,
  getThreadRowLifetime,
  getThreadCore,
  getThreadMessagesByIds,
  getThreadMessagesPage,
  getLegacyCheckpointMigrationStatus
} from "../db"
import { bootstrapLegacyCheckpointTranscriptInWorker } from "../checkpointer/runtime-projection-client"
import { getDbPath, peekThreadCheckpointPath } from "../storage"
import { withThreadRunMutationLock } from "../ipc/thread-run-mutation-lock"
import { botHistoryInputProjection } from "./history-input-projection"
import type { BotGroupChatLine } from "./thread-context"
import type { LocalBotHost } from "./host"
import type { Message } from "../types"

/** Copy chat text only. Tool calls, reasoning, transport metadata and attachment handles stay private. */
export function privateChatLine(
  message: Message,
  admitted?: string | null
): BotGroupChatLine | null {
  const role = message.role
  if (
    (role !== "user" && role !== "assistant") ||
    admitted === null ||
    !isVisibleTranscriptMessage(role, message.content)
  )
    return null
  if (
    role === "user" &&
    (isBotWorkReviewInput(message.id, message.content) ||
      botContinuationTaskId(message.id) ||
      isBotCommandNotificationMessageId(message.id) ||
      isBotReactionNotificationMessageId(message.id))
  )
    return null
  if (role === "assistant" && message.tool_calls?.length) return null
  const content = admitted ?? message.content
  const projection = projectCoordinatorTranscriptNoise(role, content, message.tool_calls)
  if (projection.hidden) return null
  const body = projection.contentChanged ? projection.contentText : content
  const parts =
    typeof body === "string"
      ? [body]
      : Array.isArray(body)
        ? body.flatMap((block) =>
            block?.type === "text" && typeof block.text === "string" ? [block.text] : []
          )
        : []
  const text = parts
    .map((part) =>
      role === "user"
        ? projectVisibleChatSearchContent("user", cleanUserAttachmentContentForDisplay(part))
        : stripThinkBlocksForDisplay(part)
    )
    .join("\n")
    .trim()
  return text && !(role === "assistant" && isBotRoutineSilent(text)) ? { role, text } : null
}

/** Old Bots can have visible history only in a checkpoint. Use the same importer as the chat UI. */
export async function preparePrivateBotHistory(bot: BotDefinition): Promise<void> {
  const threadId = bot.threadId
  const lifetime = getThreadRowLifetime(threadId)
  if (lifetime === null) return
  const status = getLegacyCheckpointMigrationStatus(threadId)
  if (status === "complete" || (status === null && getThreadMessageCount(threadId) > 0)) return
  await withThreadRunMutationLock(threadId, async () => {
    if (getThreadRowLifetime(threadId) !== lifetime)
      throw new BotError("CONFLICT", "私聊已变化，请重新打开接入设置。")
    await bootstrapLegacyCheckpointTranscriptInWorker(
      peekThreadCheckpointPath(threadId),
      getDbPath(),
      threadId
    )
  })
  if (
    getThreadRowLifetime(threadId) !== lifetime ||
    getLegacyCheckpointMigrationStatus(threadId) === "migrating"
  )
    throw new BotError("CONFLICT", "私聊记录正在载入，请稍后再生成指令。")
}

export function privateChatBoundary(bot: BotDefinition): number {
  return getThreadMessagesPage(bot.threadId, { limit: 1 }).messages.at(-1)?.ordinal ?? -1
}

export function readPrivateBotChat(
  bot: BotDefinition,
  append: (line: BotGroupChatLine) => void,
  getHost: () => LocalBotHost
): void {
  // All pages see the same committed native transcript, including if another writer appends or edits it.
  getDb().withReadSnapshot(() => {
    for (const line of privateBotMessages(bot, getHost)) append(line)
  })
}

function* privateBotMessages(
  bot: BotDefinition,
  getHost: () => LocalBotHost
): Iterable<BotGroupChatLine> {
  const row = getThreadCore(bot.threadId)
  if (!row) return // A newly created Bot can have an empty main chat.
  const metadata = JSON.parse(row.metadata || "{}")
  if (metadata.botId !== bot.id || metadata.botHostId !== "local" || metadata.botMockConversationId)
    throw new BotError("CONFLICT", "无法确认这段私聊的归属，请刷新后重试。")
  if (getLegacyCheckpointMigrationStatus(bot.threadId) === "migrating")
    throw new BotError("CONFLICT", "私聊记录正在载入，请稍后再生成指令。")
  const projectInput = botHistoryInputProjection(bot.threadId, row, { botId: bot.id })
  let before: { beforeOrdinal: number; beforeMessageId: string } | undefined
  do {
    const page = getThreadMessagesPage(bot.threadId, { ...before, limit: 64 })
    const userIds = page.messages.filter((m) => m.role === "user").map((m) => m.id)
    const admitted = projectInput?.(userIds, "reply")
    const origins = new Map(
      getHost()
        .messageOrigins(bot.id, userIds)
        .map((o) => [o.requestId, o.origin.kind])
    )
    const clipped = new Set(page.truncatedMessageIds)
    const full = new Map(
      getThreadMessagesByIds(
        bot.threadId,
        page.messages
          .filter((m) => clipped.has(m.id) && (m.role === "user" || m.role === "assistant"))
          .map((m) => m.id)
      ).map((m) => [m.id, m])
    )
    for (const message of [...page.messages].reverse()) {
      const after = bot.threadContext?.privateHistoryAfter
      if (after !== undefined && (message.ordinal ?? -1) <= after) return
      const origin = origins.get(message.id)
      if (message.role === "user" && origin && origin !== "user" && origin !== "mock") continue
      const line = privateChatLine(full.get(message.id) ?? message, admitted?.get(message.id))
      if (line) yield line
    }
    before =
      page.hasMore && page.beforeOrdinal !== null && page.beforeMessageId
        ? { beforeOrdinal: page.beforeOrdinal, beforeMessageId: page.beforeMessageId }
        : undefined
  } while (before)
}

export async function releaseUnboundGroupFiles(workId: string): Promise<void> {
  const workspace = botDirectory(
    join(getCmbCoworkAgentDataRoot(), "bots"),
    "workspaces",
    "group-copy-" + workId
  )
  await rm(workspace, { recursive: true, force: true })
}

/** Materialize only the versions selected for the confirmed private publication, before issuing the command. */
export async function prepareGroupWorkFiles(
  botId: string,
  work: BotGroupCopiedWork
): Promise<BotGroupCopiedWork> {
  const { retained, retainedWorkspace, sourceWorkspace, ...copy } = work
  if (!retained?.length) return copy
  const base = join(getCmbCoworkAgentDataRoot(), "bots")
  const workspace = botDirectory(base, "workspaces", "group-copy-" + work.id)
  const files = await copyGroupDeliverables(retained, retainedWorkspace ?? sourceWorkspace ?? botDirectory(base, "workspaces", botId), workspace)
  return { ...copy, workspace, files }
}

export async function copyGroupDeliverables(
  retained: NonNullable<BotGroupCopiedWork["retained"]>,
  sourceWorkspace: string,
  destination: string
): Promise<string[]> {
  const files: string[] = []
  for (const file of retained) {
    const root = botSnapshotSourceRoot(file, sourceWorkspace)
    const path = file.attachmentPath
    if (!path || !isBotDeliverySnapshotPath(path, root))
      throw new BotError("CONFLICT", "原任务的交付附件版本无法确认。")
    const name = basename(path)
    // Duplicate display names in a single publication represent different delivered versions.
    let target = name
    for (let n = 2; files.some((existing) => existing.toLowerCase() === target.toLowerCase()); n++)
      target = `${n}-${name}`
    await exportBotFile(root, path, join(destination, target), undefined, {
      size: file.size,
      digest: basename(dirname(path)),
      beforeCommit: () => {}
    })
    files.push(target)
  }
  return files
}

export function createCopiedChatTool(
  botId: string,
  threadId: string,
  host: () => LocalBotHost,
  signal: AbortSignal
) {
  return tool(
    async ({ ordinal, offset, query }) => {
      signal.throwIfAborted()
      return JSON.stringify(
        host().threadContexts.copiedHistory(botId, threadId, ordinal, offset, query)
      )
    },
    {
      name: "bot_group_chat_history",
      description:
        "Read earlier messages explicitly copied into this group, newest first. Optionally search by text. Use the returned cursor for the next page.",
      schema: z.object({
        ordinal: z.number().int().min(0).optional(),
        offset: z.number().int().min(0).optional(),
        query: z.string().max(256).optional()
      })
    }
  )
}
