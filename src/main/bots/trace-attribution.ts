import {
  botTaskGroupId,
  botTaskWorkFamily,
  type BotTask,
  type BotTaskOrigin
} from "../../shared/bots/contracts"
import type { BotTraceAttribution } from "../../shared/bots/telemetry"

export function botTraceParent(origin: BotTaskOrigin): string | undefined {
  if (origin.kind === "work_result") return origin.executionTaskId
  if (origin.kind === "bot")
    return origin.sourceTaskId ?? origin.upstreamTaskId ?? origin.rootTaskId
  if (origin.kind === "work" || origin.kind === "schedule" || origin.kind === "notification")
    return origin.sourceTaskId
  return origin.traceSourceTaskId
}

export function botTraceForTask(
  task: Pick<BotTask, "id" | "botId" | "workId" | "mockSource" | "origin">
): BotTraceAttribution {
  const { origin, mockSource } = task
  const botParentTaskId = botTraceParent(origin)
  const botWorkId = origin.kind === "work_result" ? origin.workId : botTaskWorkFamily(task)
  const botControlMode =
    origin.kind === "user" && origin.controlMode === "takeover" ? "takeover" : "automatic"
  let botChannel = origin.traceChannel
  if (mockSource && mockSource.transport !== "im") botChannel = "simulation"
  else if (botControlMode === "takeover") botChannel = "app_private"
  else if (!botChannel && mockSource)
    botChannel = mockSource.personal ? "zhaohu_private" : "zhaohu_group"
  else if (!botChannel && botTaskGroupId(task)) botChannel = "app_group"
  return {
    botId: task.botId,
    botTaskId: task.id,
    ...(botWorkId && { botWorkId }),
    ...(botParentTaskId && { botParentTaskId }),
    botChannel: botChannel ?? "app_private",
    botRunKind:
      origin.kind === "work_result" || origin.kind === "notification"
        ? "notification"
        : origin.kind === "bot"
          ? "collaboration"
          : origin.kind === "introduction" || origin.kind === "schedule"
            ? origin.kind
            : task.workId
              ? "work"
              : "chat",
    botControlMode
  }
}
