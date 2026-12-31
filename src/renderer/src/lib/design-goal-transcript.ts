import type { DesignGoalCheckpoint, DesignGoalEvent, DesignGoalProjection } from "../../../shared/design-goal"

export function isHiddenDesignGoalMessage(content: string | undefined): boolean {
  const value = content?.trim() ?? ""
  return value.startsWith("[Design Goal continuation]") || value.startsWith("[Continuing Design Goal]") || value.startsWith("<goal_continuation>")
}

export function visibleDesignGoalEvents(projection: DesignGoalProjection | null | undefined): DesignGoalEvent[] {
  return (projection?.events ?? []).filter((event) => !isHiddenDesignGoalMessage(event.message))
}

export function groupDesignGoalCheckpoints(
  projection: DesignGoalProjection | null | undefined
): DesignGoalCheckpoint[] {
  const seen = new Set<string>()
  const result: DesignGoalCheckpoint[] = []
  const latestCheckpoint = projection?.latestCheckpoint ?? null
  for (const event of visibleDesignGoalEvents(projection)) {
    const checkpoint = latestCheckpoint?.id === event.checkpointId ? latestCheckpoint : undefined
    if (!checkpoint || seen.has(checkpoint.id)) continue
    seen.add(checkpoint.id)
    result.push(checkpoint)
  }
  if (latestCheckpoint && !seen.has(latestCheckpoint.id)) result.push(latestCheckpoint)
  return result
}

export function formatDesignGoalEvent(event: DesignGoalEvent): string {
  return event.stage ? `${event.stage} · ${event.message}` : event.message
}
