import type { BotTask, BotTaskOrigin } from "../../shared/bots/contracts"

export type CollaborationExecution = NonNullable<BotTaskOrigin["collaborationExecution"]>

/** Only App peer requests and room turns. Never reinterpret an IM grant, active Work or project. */
export function collaborationTurn(task: BotTask): "assignment" | "report" | undefined {
  const origin = task.origin
  if (task.workId || task.spaceId || task.mockSource || task.threadContext?.groupScopeId ||
      origin.collaborationExecution || origin.appGroupBindingId || origin.groupReplySource ||
      origin.traceChannel === "zhaohu_group" || origin.traceChannel === "zhaohu_private") return
  if (origin.kind === "group" || origin.kind === "discussion") return "assignment"
  if (origin.kind !== "bot" || origin.requestedRoutine || origin.feedbackForTaskId ||
      origin.returnProjectThreadId || origin.rootWorkId) return
  return origin.expectsReply ? "assignment" : "report"
}
