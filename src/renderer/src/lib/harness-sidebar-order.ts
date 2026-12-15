import { parseHookTimestamp } from "../../../shared/hook-time"
import { sortPinnedFirst } from "./sidebar-pinning"

export function sidebarFeatureTime(
  recordedTime: number | undefined,
  sessions: readonly { createdAt: string }[]
): number {
  if (recordedTime !== undefined) return recordedTime
  let earliest = Infinity
  for (const session of sessions) {
    const time = parseHookTimestamp(session.createdAt)?.getTime()
    if (time && time < earliest) earliest = time
  }
  return earliest === Infinity ? 0 : earliest
}

export function sortSidebarGroups<T extends { key: string }>(
  groups: T[],
  createdAt: (group: T) => number,
  isPinned: (group: T) => boolean
): T[] {
  const ordered = groups
    .map((group) => ({ group, time: createdAt(group) }))
    .sort((a, b) => b.time - a.time || a.group.key.localeCompare(b.group.key, "zh-CN"))
  return sortPinnedFirst(
    ordered.map(({ group }) => group),
    isPinned
  )
}
