import { useLayoutEffect, useMemo, useRef, type RefObject } from "react"
import { useWorkspaceDrag } from "./use-workspace-drag"
import type { useWorkspaceOrder } from "./use-workspace-order"

type Group = { key: string; name: string; isPinned: boolean }

export function useWorkspaceMoves({
  scrollRef,
  order,
  groups,
  prefix,
  enabled,
  pauseCapture,
  extend
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  order: ReturnType<typeof useWorkspaceOrder>
  groups: Group[]
  prefix: number
  enabled: boolean
  pauseCapture: (pause: boolean) => void
  extend: (count: (previous: number) => number) => void
}) {
  const liveRegion = useRef<HTMLSpanElement>(null)
  const focus = useRef<string | null>(null)
  // Store identity and rendered prefix, never transient row objects or activity flags.
  const snapshot = useMemo(() => Symbol(), [order.snapshot, prefix, enabled])
  const latest = useRef<symbol | null>(null)
  useLayoutEffect(() => {
    latest.current = snapshot
    return () => {
      latest.current = null
    }
  }, [snapshot])

  function move(source: string, target: string, side: "before" | "after") {
    if (latest.current !== snapshot || !enabled || !order.canMoveKey(source)) return
    const visible = groups.slice(0, prefix).map((group) => group.key)
    pauseCapture(true)
    void order
      .move(
        visible,
        source,
        target,
        side,
        () => latest.current === snapshot,
        () => {
          // Protect contiguous extras before the storage subscription changes the window.
          extend((count) => Math.max(count, prefix))
          focus.current = source
        }
      )
      .finally(() => pauseCapture(false))
  }

  const drag = useWorkspaceDrag({
    scrollRef,
    pauseCapture,
    enabled,
    snapshot,
    onMove: move
  })

  useLayoutEffect(() => {
    const key = focus.current
    if (!key) return
    focus.current = null
    if (!enabled) return
    const handle = scrollRef.current?.querySelector<HTMLButtonElement>(
      `[data-workspace-group="${CSS.escape(key)}"] [data-workspace-handle]`
    )
    if (!handle) return
    handle.focus({ preventScroll: true })
    handle.scrollIntoView({ block: "nearest", inline: "nearest" })
    const group = groups.find((item) => item.key === key)
    if (!group) return
    const partition = groups.filter((item) => item.isPinned === group.isPinned)
    if (liveRegion.current) {
      liveRegion.current.textContent = `${group.name} 已移至${group.isPinned ? "置顶" : "普通"}工作区第 ${partition.indexOf(group) + 1} 位`
    }
  }, [groups, scrollRef, enabled])

  function sortable(index: number) {
    return index >= 0 && index < prefix && enabled && order.canMoveKey(groups[index].key)
  }

  // Only the opened menu needs neighbours. Its callbacks retain this snapshot so a
  // change in membership, account or view cannot turn an old menu into a new move.
  function actions(key: string) {
    const index = groups.findIndex((group) => group.key === key)
    const neighbor = (offset: number) => {
      const target = groups[index + offset]
      if (
        !sortable(index) ||
        index + offset >= prefix ||
        target?.isPinned !== groups[index].isPinned
      )
        return
      return () => move(key, target.key, offset < 0 ? "before" : "after")
    }
    return { outside: index >= prefix, up: neighbor(-1), down: neighbor(1) }
  }

  const open = useRef(actions)
  useLayoutEffect(() => {
    open.current = actions
  })
  const { onPointerDown, onClickCapture } = drag
  const controls = useMemo(
    () => ({
      onPointerDown,
      onClickCapture,
      actions: (key: string) => open.current(key)
    }),
    [onPointerDown, onClickCapture]
  )

  return { controls, sortable, liveRegion, snapshot }
}

export type WorkspaceControls = ReturnType<typeof useWorkspaceMoves>["controls"]
