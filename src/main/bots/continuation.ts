import { createHash } from "node:crypto"
import { botTaskAcceptsUserInput, botTaskAudience, isSpaceGroupRequest, type BotTask } from "../../shared/bots/contracts"
import { mentionScope } from "./zhaohu-group-context"
import { isWorkQuestion } from "./work-update-policy"
import { selectedMainBotSkill } from "../agent/bot-skill-dispatch"

export type BotStoppedTaskContext =
  | {
      taskId: string
      state: "cancelled" | "interrupted"
      source: BotTask["origin"]["kind"]
      reference?: { kind: string; key: string; runStartedAt?: string }
      messagePreview: string
    }
  | {
      commandId: string
      state: "cancelled"
      source: "background_command"
      sourceTaskId: string | null
      commandPreview: string
    }

export function botHasNarrowedInput(scope?: import("../../shared/attachment-delivery").AttachmentDeliveryScope) {
  return scope?.textPlan?.selections?.some(({ selection }) =>
    selection.text !== "auto" && selection.text !== "all") === true
}

function isNarrowedTurn(task: BotTask) {
  return "attachmentDelivery" in task.origin && botHasNarrowedInput(task.origin.attachmentDelivery)
}

export function isImWorkReply(task: BotTask): boolean {
  return Boolean(task.workId && task.origin.kind === "mock" && task.mockSource?.transport === "im")
}

export function isWorkUserRevision(task: BotTask): boolean {
  if (!task.workId) return false
  return (
    task.origin.kind === "user" ||
    isImWorkReply(task) ||
    (task.origin.kind === "work" && task.origin.dispatch === "follow_up")
  )
}

/** Only accepted user input, never collaborator feedback, owns the next group reply. */
export function isImGroupReplyInput(task: BotTask): boolean {
  return (task.origin.kind === "user" || isWorkUserRevision(task)) && !!mentionScope(task)
}

/** Separate IM events and locally selected skills normally keep their own turn. */
export function needsPendingCommitToSteer(source: BotTask, incoming: BotTask): boolean {
  return Boolean(
    (incoming.origin.kind === "user" && incoming.origin.explicitSkill) ||
    isImWorkReply(incoming) ||
    (incoming.mockSource?.transport === "im" &&
      incoming.mockSource.eventId !== source.mockSource?.eventId)
  )
}

/** A forwarded instruction carries its own IM event receipt, even in the same group. */
function sameSteeringSource(source: BotTask, incoming: BotTask): boolean {
  // Project work can receive both desktop and group instructions on the same thread.
  // A different audience must be admitted separately with its own connector grants.
  if (isSpaceGroupRequest(source) !== isSpaceGroupRequest(incoming)) return false
  // A queued private turn cannot borrow an older instruction's group after rebinding.
  const prior = source.origin.projectMentionGroup
  const nextGroup = incoming.origin.projectMentionGroup
  if (prior?.bindingId !== nextGroup?.bindingId || prior?.grantVersion !== nextGroup?.grantVersion ||
      source.origin.appGroupGrantVersion !== incoming.origin.appGroupGrantVersion) return false
  const original = source.mockSource
  const next = incoming.mockSource
  if (!original || !next) return original === next &&
    source.origin.appGroupBindingId === incoming.origin.appGroupBindingId &&
    JSON.stringify(source.origin.groupReplySource) === JSON.stringify(incoming.origin.groupReplySource)
  if (original.transport === "im" && next.transport === "im" && isWorkUserRevision(incoming)) {
    return (
      original.bindingId === next.bindingId &&
      original.grantVersion === next.grantVersion &&
      original.conversationId === next.conversationId &&
      original.audienceKey === next.audienceKey &&
      original.personal === next.personal &&
      botTaskAudience(source) === botTaskAudience(incoming)
    )
  }
  return JSON.stringify(original) === JSON.stringify(next)
}

/** Direct or host-forwarded user input may join only its own conversation Runtime. */
export function canSteerBotTask(source: BotTask, incoming: BotTask): boolean {
  // A question must not inherit another execution's ability to revise the delivery.
  if (isWorkQuestion(source) || isWorkQuestion(incoming)) return false
  // Selected skills need their own destination decision. Do not inject them into
  // an old inline run, or inject unrelated input into the short dispatch turn.
  // Independent task corrections still use the existing safe-boundary queue.
  // Incoming messages can contain room activity or historical quotes. Queue
  // them separately, including when only the active turn is narrowed.
  if (isNarrowedTurn(source) || isNarrowedTurn(incoming)) return false
  // A quoted topic belongs to exactly one parent turn. Mixing its instructions
  // with another user's prompt would lose or inherit the wrong task identity.
  if ((source.origin.kind === "user" && source.origin.workReference) ||
      (incoming.origin.kind === "user" && incoming.origin.workReference)) return false
  if (selectedMainBotSkill(source) || selectedMainBotSkill(incoming)) return false
  if (
    source.botId !== incoming.botId ||
    source.threadId !== incoming.threadId ||
    source.workId !== incoming.workId ||
    !sameSteeringSource(source, incoming) ||
    (source.workId && source.claimedBoardEpoch != null && incoming.claimedBoardEpoch != null &&
      source.claimedBoardEpoch !== incoming.claimedBoardEpoch)
  )
    return false
  if (incoming.origin.kind === "user" || (incoming.origin.kind === "work" && incoming.workId) || isImWorkReply(incoming))
    return botTaskAcceptsUserInput(source) || isImWorkReply(source)
  return (
    source.origin.kind === "group" &&
    incoming.origin.kind === "group" &&
    source.origin.groupId === incoming.origin.groupId &&
    source.threadId === `group-${source.origin.groupId}-${source.botId}`
  )
}

/** A peer feedback joins only the explicitly addressed physical task. */
export function canDeliverBotFeedback(target: BotTask, feedback: BotTask): boolean {
  if (
    isNarrowedTurn(target) ||
    feedback.origin.kind !== "bot" ||
    !feedback.origin.feedbackForTaskId ||
    feedback.origin.feedbackForTaskId !== target.id ||
    feedback.origin.expectsReply ||
    feedback.botId !== target.botId ||
    feedback.threadId !== target.threadId ||
    feedback.workId !== target.workId ||
    target.mockSource ||
    feedback.mockSource
  )
    return false
  const root = target.origin.kind === "bot" ? target.origin.rootTaskId : target.id
  return (
    feedback.origin.rootTaskId === root &&
    (target.origin.kind === "group" ||
      (target.origin.kind === "bot" && target.origin.expectsReply)) &&
    feedback.origin.groupId === target.origin.groupId
  )
}

/** Workflow receipts need their instance fence; legacy receipts and coordinator claims stay unchanged. */
export function canDeferBotTask(task: Pick<BotTask, "origin">): boolean {
  return (
    ["group", "discussion", "bot", "schedule"].includes(task.origin.kind) ||
    (task.origin.kind === "notification" &&
      (task.origin.notificationKind === "command" ||
        task.origin.notificationKind === "reaction" ||
        (task.origin.notificationKind === "workflow" && Boolean(task.origin.runStartedAt))))
  )
}

/** Stable, hidden transcript identity; the original user message is never overwritten. */
export function botContinuationMessageId(taskId: string, checkpointId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || !checkpointId.trim() || checkpointId.length > 200)
    throw new Error("Bot 续办标识无效")
  return `bot-continuation:${taskId}:${createHash("sha256").update(checkpointId).digest("hex")}`
}

/** Bot notification retry classification; policy/user stops are decisions, not transient failures. */
export function isRetryableNotificationTerminal(terminal: {
  outcome: string
  code: string
  coordinatorNotificationDelivered?: boolean
}): boolean {
  return (
    !terminal.coordinatorNotificationDelivered &&
    terminal.outcome !== "success" &&
    !["cancelled", "hook_halt", "failure_fuse", "prompt_blocked", "recovery_interrupted"].includes(
      terminal.code
    )
  )
}
