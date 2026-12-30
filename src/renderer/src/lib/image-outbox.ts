import type { ThreadState } from "./thread-context"
import type { Message, QueuedMessage } from "../types"
import type { ChatImageSubmissionStatus } from "../../../shared/file-attachment"

const preparing = new Set<string>()

/** Two Enter events can reach different (live/queued) handlers for the same composer. */
export function claimImageComposer(threadId: string, workspace: string | null, source: string) {
  const key = JSON.stringify([threadId, workspace, source])
  if (preparing.has(key)) return
  preparing.add(key)
  return () => { preparing.delete(key) }
}

/** Publish the complete recovery record before any IPC that can outlive this renderer. */
export async function parkImageOutbox(operations: {
  persist: () => string | null
  pin: () => Promise<void>
  isCurrent: () => boolean
  rollback: () => void
  unpin: () => Promise<void>
  consume: () => void
}): Promise<boolean> {
  const error = operations.persist()
  if (error) throw new Error(error)
  try {
    await operations.pin()
    if (operations.isCurrent()) {
      operations.consume()
      return true
    }
  } catch (error) {
    operations.rollback()
    await operations.unpin().catch(() => undefined)
    throw error
  }
  operations.rollback()
  await operations.unpin()
  return false
}

/** Move preview ownership before publishing an editable replacement. Never replay a rejected ID. */
export async function replaceEditableImageOutbox(
  original: QueuedMessage, updated: QueuedMessage, requireRejection: boolean, operations: {
    status: () => Promise<ChatImageSubmissionStatus>
    current: () => boolean
    pin: (id: string) => Promise<void>
    unpin: (id: string) => Promise<void>
    replace: (entry: QueuedMessage) => string | null
  }
): Promise<boolean> {
  if (!original.imageDelivery) return false
  const status = await operations.status()
  if (status !== "rejected" && (requireRejection || status !== "missing"))
    throw new Error("原提交已进入处理或结果待核对，请先查看会话记录。")
  if (!operations.current()) return false
  const fresh = status === "rejected" || Boolean(original.imageDelivery.frozen)
  const id = fresh ? crypto.randomUUID() : original.id
  if (fresh) await operations.pin(id)
  let committed = false
  try {
    if (!operations.current()) return false
    const error = operations.replace({ ...updated, id, updated_at: new Date(),
      imageDelivery: { ...original.imageDelivery, frozen: undefined } })
    if (error) throw new Error(error)
    committed = true
  } finally {
    if (fresh) await operations.unpin(committed ? original.id : id)
  }
  return true
}

/** A legacy frozen request has no attachment scope, but its model and submission ID already form part of its digest. */
export function canReplayLegacyImageModel(modelId: string | undefined, alreadyAccepted: boolean,
  models: readonly { id: string; available?: boolean; inputModalities?: readonly string[] }[]): boolean {
  if (!modelId?.trim()) return false
  return alreadyAccepted || models.some(model => model.id === modelId && model.available && model.inputModalities?.includes("image"))
}

/** The durable state wins even when the renderer lost the ACK or the stream threw. */
export async function runFrozenImageOutbox(entry: QueuedMessage, operations: {
  status: () => Promise<ChatImageSubmissionStatus>
  canSend?: () => boolean
  send: (request: NonNullable<NonNullable<QueuedMessage["imageDelivery"]>["frozen"]>, id: string) => Promise<void>
  finish: (failed: boolean) => void
}) {
  const frozen = entry.imageDelivery?.frozen
  if (!frozen) throw new Error("图片消息缺少已保存的输入")
  let status = await operations.status()
  if (imageDeliveryAction(status) === "send") {
    if (operations.canSend && !operations.canSend()) return
    try {
      await operations.send(frozen, entry.id)
    } catch (error) {
      status = await operations.status()
      if (status === "unknown" || status === "rejected") return status
      if (imageDeliveryAction(status) !== "finish" && !isActiveImageReceipt(status)) throw error
    }
    if (!isActiveImageReceipt(status) && imageDeliveryAction(status) !== "finish")
      status = await operations.status()
  }
  if (imageDeliveryAction(status) === "finish") operations.finish(status === "failed")
  return status
}

type ImageComposer = Pick<ThreadState, "draftInput" | "draftAttachments" | "draftMentionedWorkspaceFiles" |
  "draftSkill" | "draftBuiltinBrowser" | "draftBotReplyTo">

type ComposerParts = readonly import("../../../shared/attachment-message-v2").AttachmentPartV2[]

/** Expanding a long paste is a display change, not a new submission. */
export function imageComposerSource(draft: ImageComposer, inlineParts?: ComposerParts): string {
  if (!inlineParts) return serializeComposer(draft)
  const draftInput = inlineParts.map(part => part.type === "text" ? part.text : "").join("")
  return serializeComposer({ ...draft, draftInput },
    inlineParts.some(part => part.type === "attachment") ? inlineParts : undefined)
}

function serializeComposer(draft: ImageComposer, inlineParts?: ComposerParts): string {
  return JSON.stringify([draft.draftInput, draft.draftAttachments.map(file =>
    file.image ? [file.image.id] : file.selection && file.attachmentId
      ? [file.attachmentId, (file as { draftJobAttempt?: number }).draftJobAttempt,
          file.selection.entry, file.selection.text, file.selection.figures]
      : [file.filename, file.filePath, file.size, file.content,
      ...(file.embeddedImages ?? []).map(image => image.id)]),
    draft.draftMentionedWorkspaceFiles.map(file => [file.workspaceKey, file.workspaceFilePath]),
    draft.draftSkill?.path ?? null, draft.draftBuiltinBrowser, draft.draftBotReplyTo?.id ?? null,
    ...(inlineParts ? [inlineParts] : [])])
}

export function ownsParkedImageComposer(draft: ImageComposer, queue: QueuedMessage[],
  workspacePath: string | null, incarnation: string, inlineParts?: ComposerParts): boolean {
  const source = imageComposerSource(draft, inlineParts)
  // Earlier versions stored the folded display string alongside expanded parts.
  let legacy: string | undefined
  return queue.some(item => item.imageDelivery?.workspacePath === workspacePath &&
    item.imageDelivery.incarnation === incarnation &&
    (item.imageDelivery.source === source || (inlineParts !== undefined &&
      item.imageDelivery.source === (legacy ??= serializeComposer(draft, inlineParts)))))
}

export type ImageSendPhase = "preparing" | "submitted" | "accepted"

/** A durable recovery record can coexist with the in-flight turn. */
export function imageQueuePresentation(
  entry: QueuedMessage, phase: ImageSendPhase | undefined, canSendImmediately: boolean,
  receipt?: "checking" | "review"
) {
  if (!entry.imageDelivery) return "queued"
  if (receipt === "review" || (receipt === "checking" && !phase)) return receipt
  if (phase === "accepted") return "hidden"
  if (phase === "submitted") return "sending"
  if (canSendImmediately && (phase === "preparing" || entry.imageDelivery.immediate)) return "preparing"
  return "queued"
}

/** A durable user bubble proves local admission, not receipt by the model.
 * Preserve only existing recovery records, never recreate one from history. */
export function shouldRetainImageReview(
  entry: QueuedMessage,
  durable: readonly Pick<Message, "role" | "id" | "attachmentDeliveryStatus">[]
): boolean {
  return Boolean(entry.imageDelivery?.frozen?.attachmentDelivery) &&
    durable.some(row => row.role === "user" && row.id === entry.id &&
      (row.attachmentDeliveryStatus === "unknown" || row.attachmentDeliveryStatus === "pending" ||
        row.attachmentDeliveryStatus === undefined))
}

/** Acknowledge only the local recovery item. Never replay or consume a changed receipt. */
export function canDismissImageReview(status: ChatImageSubmissionStatus): boolean {
  return status === "unknown" || status === "missing"
}

export function isActiveImageReceipt(status: ChatImageSubmissionStatus | undefined):
  status is "pending" | "running" | "awaiting" {
  return status === "pending" || status === "running" || status === "awaiting"
}

export function imageDeliveryAction(status: ChatImageSubmissionStatus) {
  switch (status) {
    case "missing": case "accepted": return "send"
    case "running": case "pending": case "awaiting": return "wait"
    case "succeeded": case "failed": case "cancelled": return "finish"
    case "rejected": case "unknown": return "review"
  }
}
