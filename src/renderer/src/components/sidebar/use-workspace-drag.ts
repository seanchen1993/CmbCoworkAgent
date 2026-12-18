import { useCallback, useLayoutEffect, useRef } from "react"
import {
  hasOpenModalDialog,
  hasOpenWorkflowInspectorPopup,
  MODAL_DIALOG_CHANGE_EVENT
} from "@/lib/modal-dialog"

interface WorkspaceDragOptions {
  scrollRef: React.RefObject<HTMLDivElement | null>
  enabled: boolean
  snapshot: symbol
  pauseCapture: (paused: boolean) => void
  onMove: (source: string, target: string, side: "before" | "after") => void
}

type Point = Pick<PointerEvent, "clientX" | "clientY">

function blocked(): boolean {
  return (
    hasOpenModalDialog() ||
    hasOpenWorkflowInspectorPopup() ||
    Boolean(
      document.querySelector(
        ':popover-open, dialog[open], [role="menu"][data-state="open"], ' +
          '[role="alertdialog"]:not([data-state="closed"]), [aria-hidden="false"] > [data-overlay-drawer-panel]'
      )
    )
  )
}

export function workspaceScrollStep(view: DOMRect, point: Point): number {
  const { clientX: x, clientY: y } = point
  if (x < view.left || x >= view.right || y < view.top || y >= view.bottom) return 0
  const edge = Math.min(40, view.height / 3)
  if (y < view.top + edge) return -Math.ceil((1 - (y - view.top) / edge) * 14)
  if (y > view.bottom - edge) return Math.ceil((1 - (view.bottom - y) / edge) * 14)
  return 0
}

// Pointer capture keeps event.target on the handle. Hit-test the current layout,
// including when the list scrolled since the last pointermove.
export function workspaceDropAt(viewport: HTMLElement, source: HTMLElement, point: Point) {
  const hit = document.elementFromPoint(point.clientX, point.clientY)
  if (
    !hit ||
    !viewport.contains(hit) ||
    hit.closest("[data-workspace-ignore-drop], [data-sidebar-thread-id] button, input")
  )
    return
  const group = hit.closest<HTMLElement>("[data-workspace-group]")
  if (!group || group === source || !group.dataset.workspaceGroup) return
  if (group.dataset.workspacePartition !== source.dataset.workspacePartition) {
    return "请通过菜单置顶或取消置顶"
  }
  if (group.dataset.workspaceSortable !== "true") return "请先展开更多工作区"
  const header = group
    .querySelector<HTMLElement>("[data-workspace-header]")
    ?.getBoundingClientRect()
  if (!header) return
  const side = point.clientY < header.top + header.height / 2 ? "before" : "after"
  const rect = group.getBoundingClientRect()
  return { target: group.dataset.workspaceGroup, side, rect } as const
}

function createFeedback() {
  const label = document.createElement("div")
  label.dataset.workspacePreview = ""
  label.className =
    "pointer-events-none fixed left-0 top-0 z-[100] max-w-56 truncate rounded-md border bg-popover px-3 py-1.5 text-xs font-medium text-popover-foreground shadow-md"
  const line = document.createElement("div")
  line.className = "pointer-events-none fixed left-0 top-0 z-[99] h-0.5 rounded-full bg-primary"
  line.hidden = true
  label.setAttribute("aria-hidden", "true")
  line.setAttribute("aria-hidden", "true")
  document.body.append(line, label)
  return { label, line }
}

export function useWorkspaceDrag({
  scrollRef,
  enabled,
  snapshot,
  onMove,
  pauseCapture
}: WorkspaceDragOptions) {
  const finish = useRef<(() => void) | null>(null)
  const suppressClick = useRef(false)
  const commit = useRef(onMove)
  useLayoutEffect(() => {
    commit.current = onMove
  }, [onMove])
  const cancel = useCallback(() => finish.current?.(), [])
  useLayoutEffect(() => cancel, [cancel, enabled, snapshot, scrollRef])

  // Chromium may still dispatch click after release, even when Escape ended
  // capture early. Don't consume keyboard activation or the next fresh press.
  const onClickCapture = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (suppressClick.current && event.detail !== 0) {
      event.preventDefault()
      event.stopPropagation()
      suppressClick.current = false
    }
  }, [])

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (!event.isPrimary || event.button !== 0 || finish.current) return
      suppressClick.current = false
      const handle = event.currentTarget
      const group = handle.closest<HTMLElement>("[data-workspace-group]")
      const source = group?.dataset.workspaceGroup
      const area = scrollRef.current?.querySelector<HTMLElement>(
        "[data-radix-scroll-area-viewport]"
      )
      if (
        !enabled ||
        !area ||
        !group ||
        !source ||
        !area.contains(group) ||
        group.dataset.workspaceSortable !== "true" ||
        blocked()
      )
        return
      const viewport = area
      const origin = group
      const key = source
      const { pointerId, clientX, clientY } = event
      const moved = (next: Point) => Math.hypot(next.clientX - clientX, next.clientY - clientY) >= 5
      event.preventDefault()
      event.stopPropagation()
      try {
        handle.setPointerCapture(pointerId)
      } catch {
        // A native dialog can steal the pointer before capture is established.
        return
      }

      const controller = new AbortController()
      const { signal } = controller
      const capture = { capture: true, signal }
      let feedback: ReturnType<typeof createFeedback> | undefined
      let point: Point = { clientX, clientY }
      let frame = 0
      const resize = new ResizeObserver(schedule)
      const dialogs = new MutationObserver(checkOverlay)

      function end() {
        finish.current = null
        suppressClick.current = true
        controller.abort()
        dialogs.disconnect()
        resize.disconnect()
        cancelAnimationFrame(frame)
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
        if (feedback) {
          feedback.line.remove()
          feedback.label.remove()
          pauseCapture(false)
        }
      }

      function checkOverlay() {
        if (blocked()) end()
      }

      function schedule() {
        if (feedback && !signal.aborted && !frame) frame = requestAnimationFrame(draw)
      }

      function draw() {
        frame = 0
        if (!feedback) return
        const view = viewport.getBoundingClientRect()
        const drop = workspaceDropAt(viewport, origin, point)
        const step = workspaceScrollStep(view, point)
        const position = viewport.scrollTop + step
        const { line, label } = feedback
        const text = typeof drop === "string" ? drop : (handle.dataset.workspaceLabel ?? "工作区")
        if (text !== label.textContent) label.textContent = text
        const x = Math.max(0, Math.min(point.clientX + 12, window.innerWidth - 232))
        const y = Math.max(0, Math.min(point.clientY + 12, window.innerHeight - 40))
        label.style.transform = `translate(${x}px, ${y}px)`
        line.hidden = !drop || typeof drop === "string"
        if (drop && typeof drop !== "string") {
          const boundary = drop.side === "before" ? drop.rect.top : drop.rect.bottom
          line.hidden = boundary < view.top || boundary > view.bottom
          line.style.width = `${drop.rect.width}px`
          line.style.transform = `translate(${drop.rect.left}px, ${boundary - 1}px)`
        }
        // Scroll events schedule the next frame. At either limit they stop naturally.
        if (step) viewport.scrollTop = position
      }

      function move(next: PointerEvent) {
        if (next.pointerId !== pointerId) return
        if (!(next.buttons & 1)) return end()
        if (!feedback) {
          if (!moved(next)) return
          if (blocked()) return end()
          feedback = createFeedback()
          pauseCapture(true)
          resize.observe(viewport)
          if (origin.parentElement) resize.observe(origin.parentElement)
          viewport.addEventListener("scroll", schedule, { signal })
        }
        point = next
        schedule()
      }

      function up(next: PointerEvent) {
        if (next.pointerId !== pointerId) return
        const released =
          next.button === 0 &&
          handle.hasPointerCapture(pointerId) &&
          viewport.contains(handle) &&
          !blocked()
        const drop = feedback && released && workspaceDropAt(viewport, origin, next)
        end()
        if (!feedback && released && !moved(next)) suppressClick.current = false
        if (drop && typeof drop !== "string") commit.current(key, drop.target, drop.side)
      }

      function interrupt(next: PointerEvent) {
        if (next.pointerId === pointerId) end()
      }

      finish.current = end
      dialogs.observe(document.body, { childList: true })
      window.addEventListener("pointermove", move, capture)
      window.addEventListener("pointerup", up, capture)
      window.addEventListener("pointercancel", interrupt, capture)
      handle.addEventListener("lostpointercapture", interrupt, { signal })
      window.addEventListener("blur", end, { signal })
      document.addEventListener("visibilitychange", end, { signal })
      window.addEventListener(MODAL_DIALOG_CHANGE_EVENT, checkOverlay, { signal })
      window.addEventListener("toggle", checkOverlay, capture)
      window.addEventListener("focusin", checkOverlay, capture)
      window.addEventListener(
        "keydown",
        (key) => {
          if (key.key !== "Escape") return
          key.preventDefault()
          key.stopImmediatePropagation()
          end()
        },
        capture
      )
    },
    [enabled, scrollRef, pauseCapture]
  )

  return { onPointerDown, onClickCapture }
}
