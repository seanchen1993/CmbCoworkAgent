import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react"

interface Position {
  group?: string
  id?: string
  focusId?: string
  focusGroup?: string
}

/** Capture only the first visible item and its neighbour. No prefix expansion. */
export function useSidebarPosition(
  ref: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  rows: unknown,
  pins: unknown,
  explicit: boolean
) {
  const [position, setPosition] = useState<Position>({})
  const offsets = useRef<{ selector: string; offset: number }[]>([])
  const paused = useRef(false)
  const recapture = useRef<() => void>(undefined)
  const pauseCapture = useCallback((pause: boolean) => {
    if (paused.current === pause) return
    paused.current = pause
    offsets.current = []
    if (!pause) recapture.current?.()
  }, [])
  useLayoutEffect(() => {
    const viewport = ref.current?.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]")
    if (!enabled || !viewport) return
    let frame = 0
    function capture() {
      if (!viewport || paused.current) return
      const focus = document.activeElement?.closest<HTMLElement>("[data-sidebar-thread-id]")
      const next: Position = {}
      if (focus && viewport.contains(focus)) {
        next.focusId = focus.dataset.sidebarThreadId
        next.focusGroup = focus.closest<HTMLElement>("[data-sidebar-group]")?.dataset.sidebarGroup
      }
      offsets.current = []
      if (viewport.scrollTop > 0) {
        const top = viewport.getBoundingClientRect().top
        const nodes = viewport.querySelectorAll<HTMLElement>(
          "[data-sidebar-thread-id], [data-group-heading]"
        )
        for (const node of nodes) {
          const rect = node.getBoundingClientRect()
          if (rect.bottom <= top) continue
          const id = node.dataset.sidebarThreadId
          const group = node.closest<HTMLElement>("[data-sidebar-group]")?.dataset.sidebarGroup
          if (!offsets.current.length) {
            next.id = id
            next.group = group
          }
          const origin = group ? `[data-sidebar-group="${CSS.escape(group)}"]` : "section"
          const selector = id
            ? `${origin} [data-sidebar-thread-id="${CSS.escape(id)}"]`
            : `[data-group-heading="${CSS.escape(group ?? "")}"]`
          offsets.current.push({ selector, offset: rect.top - top })
          if (offsets.current.length === 2) break
        }
      }
      setPosition((old) =>
        old.id === next.id &&
        old.group === next.group &&
        old.focusId === next.focusId &&
        old.focusGroup === next.focusGroup
          ? old
          : next
      )
    }
    const schedule = () => {
      if (paused.current) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(capture)
    }
    recapture.current = schedule
    viewport.addEventListener("scroll", schedule)
    viewport.addEventListener("focusin", schedule)
    viewport.addEventListener("focusout", schedule)
    return () => {
      recapture.current = undefined
      cancelAnimationFrame(frame)
      viewport.removeEventListener("scroll", schedule)
      viewport.removeEventListener("focusin", schedule)
      viewport.removeEventListener("focusout", schedule)
    }
  }, [enabled, ref])
  useLayoutEffect(() => {
    const viewport = ref.current?.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]")
    if (!enabled || !viewport || explicit) {
      offsets.current = []
      return
    }
    for (const { selector, offset } of offsets.current) {
      const item = viewport.querySelector<HTMLElement>(selector)
      if (!item) continue
      viewport.scrollTop +=
        item.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset
      break
    }
  }, [rows, pins, enabled, ref, explicit])
  return { position, pauseCapture }
}
