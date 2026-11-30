import type { QueuedMessage } from "../types"
import type { ChatImageSubmissionStatus, FileAttachment } from "../../../shared/file-attachment"
import { relocateManagedStoragePath, type RequirementStorageMove } from "../../../shared/requirement-storage-path"
import { isSameGitWorkspacePath, normalizeWorkspacePathKey } from "../../../shared/workspace-path"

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
      if (imageDeliveryAction(status) !== "finish" && !isActiveImageReceipt(status)) throw error
    }
    if (!isActiveImageReceipt(status) && imageDeliveryAction(status) !== "finish")
      status = await operations.status()
  }
  if (imageDeliveryAction(status) === "finish") operations.finish(status === "failed")
  return status
}

interface ImageComposer {
  draftInput: string
  draftAttachments: readonly FileAttachment[]
  draftMentionedWorkspaceFiles: readonly { workspaceKey: string; workspaceFilePath: string }[]
  draftSkill?: { path: string } | null
  draftBuiltinBrowser: boolean
  draftBotReplyTo?: { id: string } | null
}

/** Compare the original composer across a restart between parking and clearing it. */
export function imageComposerSource(draft: ImageComposer): string {
  return JSON.stringify([draft.draftInput, draft.draftAttachments.map(file =>
    file.image ? [file.image.id] : [file.filename, file.filePath, file.size, file.content,
      ...(file.embeddedImages ?? []).map(image => image.id)]),
    draft.draftMentionedWorkspaceFiles.map(file => [file.workspaceKey, file.workspaceFilePath]),
    draft.draftSkill?.path ?? null, draft.draftBuiltinBrowser, draft.draftBotReplyTo?.id ?? null])
}

/** Remap only the path positions in imageComposerSource. The frozen wire request and
 * message ID are authenticated by the main process and must survive a retry byte for byte. */
export function relocateQueuedImageDelivery(
  delivery: NonNullable<QueuedMessage["imageDelivery"]>,
  moves: readonly RequirementStorageMove[]
): NonNullable<QueuedMessage["imageDelivery"]> {
  if (!moves.length) return delivery
  const relocate = (path: string) => relocateManagedStoragePath(path, moves)
  const workspacePath = relocate(delivery.workspacePath)
  let source = delivery.source
  try {
    const value = JSON.parse(source)
    if (
      Array.isArray(value) &&
      value.length === 6 &&
      Array.isArray(value[1]) &&
      Array.isArray(value[2])
    ) {
      // An image has only its opaque ID. A document starts with [filename, filePath, size, content].
      for (const file of value[1])
        if (Array.isArray(file) && file.length >= 4 && typeof file[1] === "string")
          file[1] = relocate(file[1])
      for (const mention of value[2])
        if (Array.isArray(mention) && mention.length === 2 && typeof mention[0] === "string")
          mention[0] = normalizeWorkspacePathKey(relocate(mention[0]))
      if (typeof value[3] === "string") value[3] = relocate(value[3])
      source = JSON.stringify(value)
    }
  } catch {
    // Early outbox entries may have no composer identity to reconcile.
  }
  return workspacePath === delivery.workspacePath && source === delivery.source
    ? delivery
    : { ...delivery, workspacePath, source }
}

export function ownsParkedImageComposer(draft: ImageComposer, queue: QueuedMessage[],
  workspacePath: string | null, incarnation: string): boolean {
  const source = imageComposerSource(draft)
  return queue.some(item => item.imageDelivery && isSameGitWorkspacePath(item.imageDelivery.workspacePath, workspacePath) &&
    item.imageDelivery.incarnation === incarnation && item.imageDelivery.source === source)
}

export type ImageSendPhase = "preparing" | "submitted" | "accepted"

/** A durable recovery record can coexist with the in-flight turn. */
export function imageQueuePresentation(
  entry: QueuedMessage, phase: ImageSendPhase | undefined, canSendImmediately: boolean
) {
  if (!entry.imageDelivery) return "queued"
  if (phase === "accepted") return "hidden"
  if (phase === "submitted") return "sending"
  if (canSendImmediately && (phase === "preparing" || entry.imageDelivery.immediate)) return "preparing"
  return "queued"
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
