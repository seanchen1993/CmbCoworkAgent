import { isBotMessageReply } from "../../../shared/bots/message-reply"
import type { ManagedStorageMove } from "../../../shared/managed-storage-path"
import type { QueuedMessage } from "../types"
import { relocateQueuedImageDelivery } from "./image-outbox"

function normalizeQueuedMessage(
  raw: unknown,
  moves: readonly ManagedStorageMove[]
): QueuedMessage | null {
  if (!raw || typeof raw !== "object") return null
  const item = raw as Partial<QueuedMessage>
  if (typeof item.id !== "string" || !item.id) return null
  if (typeof item.text !== "string") return null
  const createdAt = item.created_at ? new Date(item.created_at) : new Date()
  const updatedAt = item.updated_at ? new Date(item.updated_at) : createdAt
  const handoffRequestedAt = item.handoffRequestedAt ? new Date(item.handoffRequestedAt) : null
  const skillTarget = item.botSkillTarget
  const validSkillTarget =
    skillTarget &&
    (skillTarget.kind === "main" ||
      (skillTarget.kind === "work" && typeof skillTarget.workId === "string") ||
      (skillTarget.kind === "create" &&
        typeof skillTarget.title === "string" &&
        ("projectId" in skillTarget
          ? typeof skillTarget.projectId === "string" && skillTarget.projectId.trim().length > 0
          : typeof skillTarget.path === "string")))
  return {
    id: item.id,
    text: item.text,
    contextLabel: item.contextLabel === "requirement-workbench" ? item.contextLabel : undefined,
    ...(isBotMessageReply(item.botReplyTo) ? { botReplyTo: item.botReplyTo } : {}),
    // Legacy queued request identity is retained only for exact receipt reconciliation.
    // The composer no longer creates or edits private mention bindings.
    ...(item.botMentions !== undefined ? { botMentions: item.botMentions } : {}),
    // Preserve the original request identity even when a restored reference is
    // malformed; the Bot sender rejects it instead of silently dropping files.
    ...(item.botInputFileIds !== undefined ? { botInputFileIds: item.botInputFileIds } : {}),
    ...(Array.isArray(item.chatImages) ? { chatImages: item.chatImages } : {}),
    ...(item.imageDelivery &&
    typeof item.imageDelivery.workspacePath === "string" &&
    typeof item.imageDelivery.incarnation === "string" &&
    typeof item.imageDelivery.source === "string"
      ? { imageDelivery: relocateQueuedImageDelivery(item.imageDelivery, moves) }
      : {}),
    attachmentModelBlocks:
      typeof item.attachmentModelBlocks === "string" ? item.attachmentModelBlocks : undefined,
    attachmentDisplayPrefix:
      typeof item.attachmentDisplayPrefix === "string" ? item.attachmentDisplayPrefix : undefined,
    skillBlock: typeof item.skillBlock === "string" ? item.skillBlock : undefined,
    skillName: typeof item.skillName === "string" ? item.skillName : undefined,
    ...(item.botExplicitSkill &&
    typeof item.botExplicitSkill.name === "string" &&
    typeof item.botExplicitSkill.path === "string"
      ? { botExplicitSkill: item.botExplicitSkill }
      : {}),
    ...(validSkillTarget ? { botSkillTarget: skillTarget } : {}),
    builtinBrowser: item.builtinBrowser === true,
    modelId: typeof item.modelId === "string" ? item.modelId : undefined,
    parkedForConversationLink: item.parkedForConversationLink === true,
    ...(item.botHandoffTarget &&
    typeof item.botHandoffTarget.botId === "string" &&
    typeof item.botHandoffTarget.workId === "string"
      ? { botHandoffTarget: item.botHandoffTarget }
      : {}),
    handoffRequestedAt:
      handoffRequestedAt && !Number.isNaN(handoffRequestedAt.getTime())
        ? handoffRequestedAt
        : undefined,
    created_at: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
    updated_at: Number.isNaN(updatedAt.getTime()) ? new Date() : updatedAt
  }
}

export function readQueuedMessages(
  raw: string,
  moves: readonly ManagedStorageMove[],
  required = false
): QueuedMessage[] {
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error("Invalid queue format")
  const queue = parsed
    .map((item: unknown) => normalizeQueuedMessage(item, moves))
    .filter((item): item is QueuedMessage => Boolean(item))
  if (required && queue.length !== parsed.length) throw new Error("Invalid queued message")
  return queue
}
