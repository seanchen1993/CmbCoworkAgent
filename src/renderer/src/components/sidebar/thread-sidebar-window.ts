export interface BoundedSidebarWindow<T> {
  items: T[]
  hiddenCount: number
  selectedOutsideWindow: boolean
}

/**
 * Keep the selected item reachable without mounting every item before it.
 * This is intentionally different from expanding a prefix to selectedIndex.
 */
export function selectBoundedSidebarWindow<T>(
  items: readonly T[],
  requestedCount: number,
  selectedIndex = -1,
  extraIndices: readonly number[] = []
): BoundedSidebarWindow<T> {
  const boundedCount = Math.max(0, Math.min(items.length, Math.floor(requestedCount)))
  const visible = items.slice(0, boundedCount)
  const selectedOutsideWindow = selectedIndex >= boundedCount && selectedIndex < items.length
  const additional = new Set([selectedIndex, ...extraIndices])
  for (const index of Array.from(additional).sort((a,b) => a - b)) {
    if (index >= boundedCount && index < items.length) visible.push(items[index])
  }
  return {
    items: visible,
    hiddenCount: Math.max(0, items.length - visible.length),
    selectedOutsideWindow
  }
}

/** Selection and scroll anchors can extend the prefix, or follow a gap in it. */
export function contiguousCount<T>(all: readonly T[], visible: readonly T[]): number {
  const gap = visible.findIndex((item, index) => item !== all[index])
  return gap < 0 ? visible.length : gap
}

type WorkspaceLabel = { name: string; path: string | null; isManagedInbox: boolean }

export function pinnedWorkspaceLabel(group: WorkspaceLabel, groups: WorkspaceLabel[]) {
  if (group.isManagedInbox || !group.path) return group.name
  const others = groups.filter(other => other.name === group.name && other.path !== group.path)
  if (!others.length) return group.name
  const parts = group.path.split(/[\\/]+/)
  let start = parts.length - 1
  for (const other of others) {
    const competing = other.path?.split(/[\\/]+/) ?? []
    let common = 0
    while (common < parts.length && parts.at(-1 - common) === competing.at(-1 - common)) common++
    start = Math.min(start, parts.length - common - 1)
  }
  return start <= 0 ? group.path : parts.slice(start).join("/")
}
