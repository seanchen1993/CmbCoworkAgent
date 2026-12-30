import { isSpaceGroupRequest, type BotTask } from "../../shared/bots/contracts"
import type { BotStore } from "./store"

type ConnectorSource = Pick<BotStore, "getTask" | "getBot" | "getWork" | "spaceImTargets">

function usesGroupConnectors(store: ConnectorSource, task: BotTask): boolean {
  if (
    task.threadContext?.groupScopeId ||
    task.origin.appGroupBindingId ||
    (task.mockSource && !task.mockSource.personal) ||
    (task.origin.groupReplySource && !task.origin.groupReplySource.personal) ||
    isSpaceGroupRequest(task)
  )
    return true
  // Project work may publish to a group even when launched from the desktop.
  const workId =
    task.workId ?? (task.origin.kind === "work_result" ? task.origin.workId : undefined)
  return !!(
    task.spaceId &&
    workId &&
    store
      .spaceImTargets(task.spaceId, task.botId)
      .some((route) => route.binding.kind === "group") &&
    store.getWork(task.botId, workId).syncToGroup
  )
}

function connectorParent(origin: BotTask["origin"]): string | undefined {
  switch (origin.kind) {
    case "bot":
      // A delegated routine is always a single hop from a direct request. Its
      // receipt retains fromBotId after the original chat turn is pruned.
      if (origin.requestedRoutine) return
      return origin.upstreamTaskId ?? origin.sourceTaskId ?? origin.rootTaskId
    case "notification":
      return origin.sourceTaskId ?? origin.rootTaskId
    case "work_result":
      return origin.executionTaskId
    case "schedule":
      return origin.sourceTaskId
    case "work":
      return origin.dispatch === "repair" ? origin.sourceTaskId : undefined
    default:
      return undefined
  }
}

/** All participants in a handoff must have access, including the original requester.
 * A return turn follows the receiving Bot's upstream task, not the replying Bot's grants. */
export function botConnectorIds(store: ConnectorSource, task: BotTask): string[] | null {
  const botIds = new Set<string>()
  const seen = new Set<string>()
  let group = false
  let current = task
  try {
    for (;;) {
      if (seen.has(current.id)) return []
      seen.add(current.id)
      botIds.add(current.botId)
      group ||= usesGroupConnectors(store, current)
      const origin = current.origin
      if (origin.kind === "bot" && (origin.expectsReply || origin.feedbackForTaskId))
        botIds.add(origin.fromBotId)
      const sourceId = connectorParent(origin)
      if (!sourceId) break
      current = store.getTask(sourceId)
    }

    let allowed: string[] | null = null
    for (const id of botIds) {
      const bot = store.getBot(id)
      if (bot.archived || bot.deleting) return []
      for (const ids of [bot.allowedConnectorIds, group ? (bot.groupConnectorIds ?? []) : null]) {
        if (ids == null) continue
        const grant = new Set(ids)
        allowed = allowed === null ? ids : allowed.filter((id) => grant.has(id))
        if (!allowed.length) return []
      }
    }
    return allowed
  } catch {
    // A pruned handoff or deleted owner cannot confer the recipient's private access.
    return []
  }
}
