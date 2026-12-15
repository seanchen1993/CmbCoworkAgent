import { useEffect, useState } from "react"
import { toast } from "sonner"
import { parseHookTimestamp } from "../../../../shared/hook-time"
import type {
  HarnessProjectListItem,
  HarnessProjectOrder
} from "../../../../shared/harness-board-types"

export interface ProjectPreferences {
  view: "cards" | "list"
  mode: HarnessProjectOrder["mode"]
  ids: string[]
}

export function readPreferences(key: string): ProjectPreferences {
  const defaults: ProjectPreferences = { view: "cards", mode: "active", ids: [] }
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null")
    return {
      view: value?.view === "list" ? "list" : "cards",
      mode: value?.mode === "created" || value?.mode === "manual" ? value.mode : "active",
      ids:
        Array.isArray(value?.ids) && value.ids.every((id: unknown) => typeof id === "string")
          ? value.ids
          : []
    }
  } catch {
    return defaults
  }
}

type Sessions = ReadonlyMap<string, readonly { lastActiveAt: string }[]>

export function projectActivity(...indexes: Sessions[]): [string, number][] {
  const activity = new Map<string, number>()
  // Each index already lists the most recent session first.
  for (const index of indexes) {
    for (const [id, sessions] of index) {
      const time = Date.parse(sessions[0]?.lastActiveAt)
      if (time > (activity.get(id) ?? 0)) activity.set(id, time)
    }
  }
  return Array.from(activity)
}

export function moveProject(
  ids: string[],
  systemIds: readonly string[],
  source: string,
  target: string,
  after: boolean
): string[] {
  if (!systemIds.includes(source) || !systemIds.includes(target)) return ids
  const from = ids.indexOf(source)
  const to = ids.indexOf(target)
  if (from < 0 || to < 0 || from === to) return ids
  const insert = to + Number(after) - Number(from < to)
  if (insert === from) return ids
  const next = ids.slice()
  next.splice(from, 1)
  next.splice(insert, 0, source)
  return next
}

export function useProjectPreferences() {
  const [key, setKey] = useState("")
  const [prefs, setPrefs] = useState<ProjectPreferences>({ view: "cards", mode: "active", ids: [] })

  useEffect(() => {
    let generation = 0
    const load = async (): Promise<void> => {
      const request = ++generation
      const user = await window.api.models.getUserInfo().catch(() => null)
      if (request !== generation) return
      const id = user?.sapId?.trim() || user?.ystId?.trim()
      const storageKey = id ? `harness:projectView:${id}` : "harness:projectView:local"
      setKey(storageKey)
      setPrefs(readPreferences(storageKey))
    }
    void load()
    const unsubscribe = window.api.models.onUserInfoChanged(() => void load())
    return () => {
      generation++
      unsubscribe()
    }
  }, [])

  function save(next: ProjectPreferences): void {
    setPrefs(next)
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      toast.warning("无法保存项目视图偏好，本次调整仅在当前页面生效")
    }
  }

  return { prefs, save, ready: Boolean(key) }
}

type Slot = Pick<DOMRect, "top" | "bottom" | "left" | "right">

function sameRow(a: Slot, b: Slot): boolean {
  return Math.abs(a.top - b.top) <= 2
}

// Slots are the stationary grid cells. The animated cards inside them do not affect hit testing.
export function projectDropIndex(
  slots: Slot[],
  current: number,
  x: number,
  y: number,
  list: boolean
): number {
  if (slots.length < 2) return current
  const vertical = list || !sameRow(slots[0], slots[1])
  if (y < slots[0].top) return 0
  let hit = slots.findIndex((slot) => y <= slot.bottom)
  if (hit === -1) return slots.length - 1
  if (!vertical) {
    while (hit > 0 && sameRow(slots[hit - 1], slots[hit])) hit--
    while (slots[hit + 1] && sameRow(slots[hit + 1], slots[hit]) && x > slots[hit].right) hit++
  }
  if (hit === current) return current
  const slot = slots[hit]
  const after = vertical ? y >= (slot.top + slot.bottom) / 2 : x >= (slot.left + slot.right) / 2
  return hit + Number(after) - Number(hit > current)
}

export function projectScrollSpeed(y: number, top: number, bottom: number): number {
  const edge = Math.min(56, (bottom - top) / 2)
  if (edge <= 0) return 0
  const up = Math.max(0, edge - (y - top))
  const down = Math.max(0, edge - (bottom - y))
  return Math.max(-1, Math.min(1, (down - up) / edge)) * 900
}

export function applyProjectOrder<T extends { projectId: string }>(
  projects: T[],
  ids: string[]
): T[] {
  const byId = new Map(projects.map((project) => [project.projectId, project]))
  const ordered = ids.flatMap((id) => byId.get(id) ?? [])
  const included = new Set(ordered)
  let index = 0
  return projects.map((item) => (included.has(item) ? ordered[index++] : item))
}

export function projectOrderKey(
  order: HarnessProjectOrder,
  page: readonly Pick<HarnessProjectListItem, "projectId" | "systemId" | "lifecycle">[]
): string {
  if (order.mode === "created") return order.mode
  const times = new Map(order.activity)
  const systems = new Map<string, string>()
  for (const project of page) {
    const id = project.projectId
    if (project.lifecycle.status === "archived") {
      times.delete(id)
      continue
    }
    systems.set(id, project.systemId)
    if (!times.has(id))
      times.set(id, parseHookTimestamp(project.lifecycle.createAt)?.getTime() ?? 0)
  }
  const ranked = Array.from(times).sort(
    ([a, timeA], [b, timeB]) => timeB - timeA || a.localeCompare(b)
  )
  // Outside this page the catalog owns the system mapping. Keep those IDs distinct.
  const groups = new Map<string, string[]>()
  for (const [id] of ranked) {
    const key = systems.has(id) ? "system:" + systems.get(id) : "project:" + id
    const group = groups.get(key)
    if (group) group.push(id)
    else groups.set(key, [id])
  }
  return order.mode === "manual"
    ? JSON.stringify([order.mode, order.ids, Array.from(groups.keys())])
    : JSON.stringify([order.mode, Array.from(groups.values())])
}
