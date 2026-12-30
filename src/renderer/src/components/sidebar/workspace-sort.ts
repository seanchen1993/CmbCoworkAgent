import type { Thread } from "@/types"

export const WORKSPACE_SORT_KEY = "threads:workspaceSort:v1"
export const workspaceSortLabels = {
  manual: "手动拖拽",
  updated: "最近更新",
  created: "最新会话创建时间",
  name: "工作区名称"
} as const
export type WorkspaceSort = keyof typeof workspaceSortLabels

export function readWorkspaceSort(): WorkspaceSort | undefined {
  try {
    const value = localStorage.getItem(WORKSPACE_SORT_KEY)
    if (value === "updated" || value === "created" || value === "name") return value
  } catch {
    return undefined
  }
  return "manual"
}

export function saveWorkspaceSort(mode: WorkspaceSort): boolean {
  try {
    if (mode === "manual") localStorage.removeItem(WORKSPACE_SORT_KEY)
    else localStorage.setItem(WORKSPACE_SORT_KEY, mode)
  } catch {
    return false
  }
  window.dispatchEvent(new Event(WORKSPACE_SORT_KEY))
  return true
}

const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" })
type Group = {
  key: string
  path: string | null
  name: string
  threads: Pick<Thread, "created_at" | "updated_at">[]
}

// Sort the newly built groups before partitioning pins. A pinned chat still belongs to its
// workspace. Never assume the first row is newest for the independently selected time field.
export function sortWorkspaceGroups(groups: Group[], mode: WorkspaceSort) {
  const times = new Map<string, number>()
  if (mode === "created" || mode === "updated") {
    const field = mode === "created" ? "created_at" : "updated_at"
    for (const group of groups) {
      let latest = -Infinity
      for (const row of group.threads) {
        const value = row[field]
        const time = value instanceof Date ? value.getTime() : +new Date(value)
        if (time > latest) latest = time
      }
      times.set(group.key, latest)
    }
  }
  groups.sort((a, b) => {
    if (!a.path || !b.path) return Number(!a.path) - Number(!b.path)
    const difference =
      mode === "name"
        ? names.compare(a.name, b.name)
        : mode === "manual"
          ? 0
          : times.get(b.key)! - times.get(a.key)!
    return difference || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  })
}
