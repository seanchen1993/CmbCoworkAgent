import {
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from "react"
import { createPortal } from "react-dom"
import { LayoutGrid, List } from "lucide-react"
import type { HarnessProjectListItem } from "../../../../shared/harness-board-types"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import {
  moveProject,
  projectDropIndex,
  projectScrollSpeed,
  type ProjectPreferences
} from "./project-arrangement"

const views = [
  { view: "cards", label: "卡片视图", Icon: LayoutGrid },
  { view: "list", label: "列表视图", Icon: List }
] as const

export function ProjectViewControls({
  prefs,
  onChange,
  allowManual
}: {
  prefs: ProjectPreferences
  onChange: (prefs: ProjectPreferences) => void
  allowManual: boolean
}): React.JSX.Element {
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
      <div className="flex rounded-lg bg-muted p-0.5">
        <TooltipProvider delayDuration={150}>
          {views.map(({ view, label, Icon }) => (
            <Tooltip key={view}>
              <TooltipTrigger
                type="button"
                aria-label={label}
                aria-pressed={prefs.view === view}
                onClick={() => onChange({ ...prefs, view })}
                className={cn(
                  "grid size-7 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                  prefs.view === view && "bg-background text-foreground shadow-sm"
                )}
              >
                <Icon className="size-4" />
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          ))}
        </TooltipProvider>
      </div>
      <Select
        value={prefs.mode}
        onValueChange={(mode: ProjectPreferences["mode"]) => onChange({ ...prefs, mode })}
      >
        <SelectTrigger aria-label="项目排序" className="h-8 w-auto gap-2">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          <SelectItem value="active">最近活跃</SelectItem>
          <SelectItem value="created">最近创建</SelectItem>
          <SelectItem value="manual" disabled={!allowManual}>
            手动排序
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

function scrollParent(node: HTMLElement): HTMLElement {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (
      parent.scrollHeight > parent.clientHeight &&
      (parent.hasAttribute("data-radix-scroll-area-viewport") ||
        /auto|scroll/.test(getComputedStyle(parent).overflowY))
    )
      return parent
  }
  return document.documentElement
}

function cells(grid: HTMLElement): HTMLElement[] {
  return Array.from(grid.children) as HTMLElement[]
}

interface DragPreview {
  source: HarnessProjectListItem
  index: number
  rect: DOMRect
  offsetX: number
  offsetY: number
}

export function ProjectItems({
  list,
  projects,
  order,
  onMove,
  onDraggingChange,
  children
}: {
  list: boolean
  projects: readonly HarnessProjectListItem[]
  order: string[]
  onMove: (ids: string[]) => void
  onDraggingChange: (active: boolean) => void
  children: (project: HarnessProjectListItem, draggable: boolean, preview: boolean) => ReactNode
}): React.JSX.Element {
  const grid = useRef<HTMLDivElement>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const overlayTransform = useRef("")
  const cleanup = useRef<(() => void) | null>(null)
  const suppressClick = useRef(false)
  const before = useRef(new Map<string, DOMRect>())
  const [drag, setDrag] = useState<DragPreview | null>(null)
  const draggable = projects.length > 1 && order.length > 0
  const visible = projects.slice()
  if (drag) {
    const sourceIndex = visible.findIndex((project) => project.projectId === drag.source.projectId)
    if (sourceIndex >= 0) {
      const [moved] = visible.splice(sourceIndex, 1)
      visible.splice(Math.min(drag.index, visible.length), 0, moved)
    }
  }

  useLayoutEffect(() => () => cleanup.current?.(), [draggable, list])

  useLayoutEffect(() => {
    if (overlay.current) overlay.current.style.transform = overlayTransform.current
    if (!grid.current || !before.current.size) return
    const positions = before.current
    before.current = new Map()
    for (const cell of cells(grid.current)) {
      const previous = positions.get(cell.dataset.id!)
      const item = cell.firstElementChild!
      if (!previous || cell.dataset.id === drag?.source.projectId) continue
      for (const animation of item.getAnimations()) animation.cancel()
      const rect = item.getBoundingClientRect()
      const dx = previous.left - rect.left
      const dy = previous.top - rect.top
      if (dx || dy) {
        item.animate(
          [{ transform: `translate3d(${dx}px,${dy}px,0)` }, { transform: "translate3d(0,0,0)" }],
          { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" }
        )
      }
    }
  }, [drag])

  function begin(event: ReactPointerEvent<HTMLDivElement>, source: HarnessProjectListItem): void {
    if (!draggable || !event.isPrimary || event.button !== 0 || cleanup.current) return
    if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return
    if (
      event.target.closest(
        'button, a, input, select, textarea, [role="menuitem"], [data-no-drag], [contenteditable="true"]'
      )
    )
      return

    const container = grid.current!
    const card = event.currentTarget
    const { pointerId, clientX: startX, clientY: startY } = event
    const from = projects.findIndex((project) => project.projectId === source.projectId)
    if (from < 0) return
    const scroller = scrollParent(container)
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    let x = startX
    let y = startY
    let preview: DragPreview | null = null
    let frame = 0
    let lastFrame = 0
    let inside = false

    function update(): void {
      if (!preview) return
      overlayTransform.current = `translate3d(${x - preview.offsetX}px,${y - preview.offsetY}px,0) scale(1.02)`
      if (overlay.current) overlay.current.style.transform = overlayTransform.current
      const bounds = container.getBoundingClientRect()
      inside =
        x >= bounds.left - 12 &&
        x <= bounds.right + 12 &&
        y >= bounds.top - 12 &&
        y <= bounds.bottom + 12
      const slots = cells(container)
      const index = inside
        ? projectDropIndex(
            slots.map((cell) => cell.getBoundingClientRect()),
            preview.index,
            x,
            y,
            list
          )
        : from
      if (index === preview.index) return
      if (!reduceMotion) {
        before.current = new Map(
          slots.map((cell) => [cell.dataset.id!, cell.firstElementChild!.getBoundingClientRect()])
        )
      }
      preview = { ...preview, index }
      setDrag(preview)
    }

    function scroll(time: number): void {
      const bounds = scroller.getBoundingClientRect()
      const viewport = scroller === document.documentElement
      const top = viewport ? 0 : Math.max(0, bounds.top)
      const bottom = viewport ? window.innerHeight : Math.min(window.innerHeight, bounds.bottom)
      const speed = projectScrollSpeed(y, top, bottom)
      if (speed) {
        scroller.scrollTop += (speed * Math.max(0, Math.min(32, time - lastFrame))) / 1000
      }
      lastFrame = time
      frame = requestAnimationFrame(scroll)
    }

    function move(e: PointerEvent): void {
      if (e.pointerId !== pointerId) return
      x = e.clientX
      y = e.clientY
      if (!preview) {
        if (Math.hypot(x - startX, y - startY) < 6) return
        const rect = card.getBoundingClientRect()
        preview = {
          source,
          index: from,
          rect,
          offsetX: startX - rect.left,
          offsetY: startY - rect.top
        }
        suppressClick.current = true
        window.getSelection()?.removeAllRanges()
        try {
          container.setPointerCapture(pointerId)
        } catch {
          // Ignore invalid/expired pointer capture errors.
        }
        window.addEventListener("scroll", update, true)
        onDraggingChange(true)
        setDrag(preview)
        lastFrame = performance.now()
        frame = requestAnimationFrame(scroll)
      }
      e.preventDefault()
      update()
    }

    function finish(): void {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", cancel)
      window.removeEventListener("keydown", key)
      window.removeEventListener("blur", finish)
      window.removeEventListener("scroll", update, true)
      cleanup.current = null
      if (!preview) return
      cancelAnimationFrame(frame)
      try {
        if (container.hasPointerCapture(pointerId)) container.releasePointerCapture(pointerId)
      } catch {
        // Ignore if capture was already released.
      }
      setDrag(null)
      onDraggingChange(false)
    }

    function up(e: PointerEvent): void {
      if (e.pointerId !== pointerId) return
      if (preview) {
        x = e.clientX
        y = e.clientY
        update()
        if (inside && preview.index !== from) {
          const ids = projects.map((project) => project.projectId)
          const next = moveProject(
            order,
            ids,
            source.projectId,
            ids[preview.index],
            preview.index > from
          )
          if (next !== order) onMove(next)
        }
      }
      finish()
    }

    function cancel(e: PointerEvent): void {
      if (e.pointerId === pointerId) finish()
    }
    function key(e: KeyboardEvent): void {
      if (e.key === "Escape") finish()
    }

    cleanup.current = finish
    window.addEventListener("pointermove", move, { passive: false })
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", cancel)
    window.addEventListener("keydown", key)
    window.addEventListener("blur", finish)
  }

  return (
    <div
      ref={grid}
      className={
        list
          ? "-my-1 grid grid-cols-1"
          : "-m-2 grid grid-cols-[repeat(auto-fill,minmax(min(100%,336px),1fr))]"
      }
      onPointerDownCapture={() => {
        suppressClick.current = false
      }}
      onClickCapture={(event) => {
        if (!suppressClick.current || event.detail === 0) return
        suppressClick.current = false
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      {visible.map((project) => (
        <div
          key={project.projectId}
          data-id={project.projectId}
          className={cn("min-w-0", list ? "py-1" : "p-2")}
        >
          <div className="relative h-full" onPointerDown={(event) => begin(event, project)}>
            {drag?.source.projectId === project.projectId ? (
              <div
                className="h-full rounded-xl border-2 border-dashed border-primary/40 bg-primary/5"
                style={{ minHeight: drag.rect.height }}
              />
            ) : (
              children(project, draggable, false)
            )}
          </div>
        </div>
      ))}
      {drag &&
        createPortal(
          <>
            <style>{`
            body, body * { cursor: grabbing !important; user-select: none !important; }
            [data-project-card] { pointer-events: none; transition: none; }
          `}</style>
            <div
              ref={overlay}
              inert
              className="pointer-events-none fixed left-0 top-0 z-[100] rounded-xl shadow-xl will-change-transform"
              style={{
                width: drag.rect.width,
                height: drag.rect.height
              }}
            >
              {children(drag.source, true, true)}
            </div>
          </>,
          document.body
        )}
    </div>
  )
}
