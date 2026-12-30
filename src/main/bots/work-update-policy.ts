import { BotError, type BotTask } from "../../shared/bots/contracts"
import type { BotWorkSummary } from "../../shared/bots/work"
import { isBoardCommentTurn } from "./work-result-settlement"

/** A task detail edit overtook the parent turn while the latter was planning a dispatch. */
export class WorkInputChanged extends BotError {
  constructor() {
    super("CONFLICT", "用户已在任务中补充要求，请先核对最新消息。")
  }
}

export function isWorkQuestion(task: BotTask): boolean {
  return task.origin.kind === "user" && (task.origin.questionOnly === true || task.origin.keepBlocked === true)
}

type Board = Pick<BotWorkSummary, "id" | "botId" | "boardEpoch" | "boardStatus" | "completionPolicy" |
  "featureSlug" | "deletionPending" | "deletionCommitted">

/** A queued execution owns a particular board state, not every future state of the same task. */
export function matchesBoardExecution(task: BotTask, work: Board): boolean {
  const workId = task.workId ?? (task.origin.kind === "work_result" ? task.origin.workId : undefined)
  return work.id === workId && work.botId === task.botId && !work.deletionPending && !work.deletionCommitted &&
    task.claimedBoardEpoch != null && task.claimedBoardEpoch === work.boardEpoch &&
    task.boundBoardStatus === work.boardStatus &&
    (work.boardStatus === "in_progress" || (work.boardStatus === "in_review" && !!task.workId) ||
      (work.boardStatus === "blocked" && !!task.workId && isBoardCommentTurn(task))) &&
    (!work.featureSlug || work.completionPolicy === "auto_on_criteria")
}

/** Tool registration depends on the execution contract, never the current status or epoch. */
export function supportsWorkUpdates(task: BotTask, work: Board | undefined): boolean {
  if (!task.workId || !work?.completionPolicy || task.workId !== work.id || task.botId !== work.botId || work.featureSlug)
    return false
  const origin = task.origin
  if (origin.kind === "bot" && origin.expectsReply && origin.collaborationExecution)
    return work.completionPolicy === "review_required" || work.completionPolicy === "bot_review"
  if (origin.kind !== "user" && origin.kind !== "work" && origin.kind !== "schedule") return false
  return work.completionPolicy !== "chat_continuous" || (origin.kind === "schedule" && !!origin.taskWakeup) ||
    (!task.legacyWorkUpdates && isBoardCommentTurn(task))
}

/** Capability stays stable. Authority is rechecked against the current board on every write. */
export type WorkUpdateAccess = "none" | "comment" | "report"
export function workUpdateAccess(task: BotTask, work: Board | undefined, verifyFeature = false): WorkUpdateAccess {
  if (!work || !matchesBoardExecution(task, work)) return "none"
  if (work.featureSlug)
    return verifyFeature && task.workId && ["user", "work", "schedule"].includes(task.origin.kind) ? "report" : "none"
  if (!supportsWorkUpdates(task, work)) return "none"
  if (isWorkQuestion(task) || work.boardStatus === "blocked" ||
      (work.completionPolicy === "chat_continuous" && isBoardCommentTurn(task))) return "comment"
  return "report"
}

/** State conflicts cannot be corrected by changing tool arguments. */
export class WorkUpdateUnavailable extends BotError {
  constructor(commentOnly = false) {
    super("CONFLICT", commentOnly ? "本轮仅支持提问。单纯答疑请省略 status，直接回复即可。" : "当前任务状态已变化，本轮无法写入任务进展")
  }
}
