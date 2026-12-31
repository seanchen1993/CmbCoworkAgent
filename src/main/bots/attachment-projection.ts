import type { AttachmentDeliveryScope } from "../../shared/attachment-delivery"
import type { BotAttachmentRecipient, BotTask, BotTaskOrigin } from "../../shared/bots/contracts"

/** Only commitment fields cross the renderer boundary. Replay passages stay in the host. */
export function displayAttachmentScope(scope: AttachmentDeliveryScope): AttachmentDeliveryScope {
  if (!scope.textPlan) return scope
  const { chars, digest, partial } = scope.textPlan
  return { ...scope, textPlan: { chars, digest, partial,
    ...(scope.textPlan.readableRemainder ? { readableRemainder: true as const } : {}) } }
}

export function displayRecipient(recipient: BotAttachmentRecipient): BotAttachmentRecipient {
  return { ...recipient, scope: displayAttachmentScope(recipient.scope) }
}

export function displayTaskOrigin(origin: BotTaskOrigin, sendReceipt = false): BotTaskOrigin {
  if (origin.kind !== "user" && origin.kind !== "work" && origin.kind !== "group") return origin
  const view = { ...origin }
  delete view.allowedInputFileIds
  if (view.kind !== "work") delete view.documentBatchIds
  if (view.attachmentDelivery) view.attachmentDelivery = displayAttachmentScope(view.attachmentDelivery)
  if (view.kind === "user" && view.attachmentSubmission) {
    // Only the sending outbox compares the original submission for idempotency.
    if (sendReceipt) {
      const submission = view.attachmentSubmission
      view.attachmentSubmission = { ...submission, recipients: submission.recipients.map(displayRecipient) }
    } else {
      if (view.attachmentSubmission.parts) view.attachmentLayoutVersion = 2
      delete view.attachmentSubmission
    }
  }
  if ((view.kind === "group" || view.kind === "work") && view.attachmentParts) {
    view.attachmentLayoutVersion = 2
    delete view.attachmentParts
    if (view.kind === "work") delete view.inputFileIds
  }
  return view
}

export function desktopSendReceipt(task: BotTask): BotTask {
  return { ...task, origin: displayTaskOrigin(task.origin, true) }
}
