import { useSyncExternalStore } from "react"
import { toast } from "sonner"

export type Section = "pins" | "workspaces" | "recent"
const key = "threads:collapsedSections:v1"
export const labels = { pins: "置顶", workspaces: "工作区", recent: "最近" }
const subscribers = new Set<() => void>()

export function parseSections(raw: string | null): ReadonlySet<string> {
  try {
    const values: unknown = JSON.parse(raw ?? "[]")
    if (Array.isArray(values))
      return new Set(
        values.filter((value) => typeof value === "string" && Object.hasOwn(labels, value))
      )
  } catch {
    // A damaged preference should not hide conversations.
  }
  return new Set()
}

function readSections() {
  try {
    return parseSections(localStorage.getItem(key))
  } catch {
    return new Set<string>()
  }
}

let collapsed = readSections()
function subscribe(listener: () => void) {
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
  }
}

export function useCollapsedSections() {
  return useSyncExternalStore(subscribe, () => collapsed)
}

export function collapseSection(section: Section, value: boolean) {
  if (collapsed.has(section) === value) return
  const next = new Set(collapsed)
  if (value) next.add(section)
  else next.delete(section)
  collapsed = next
  try {
    localStorage.setItem(key, JSON.stringify([...next]))
  } catch {
    toast.error("分区展开状态仅在本次使用期间生效")
  }
  subscribers.forEach((listener) => listener())
}
