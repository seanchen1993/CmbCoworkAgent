import { X } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { MODAL_DIALOG_CHANGE_EVENT } from "@/lib/modal-dialog"
import {
  clampThreadPreviewRatio,
  DEFAULT_THREAD_PREVIEW_RATIO,
  getThreadPreviewWidthStyle
} from "./useRightPanelLayout"

const DEFAULT_DRAWER_WIDTH = 720
const MIN_DRAWER_WIDTH = 250
const MAX_DRAWER_WIDTH = 1600
const MAX_VIEWPORT_WIDTH_RATIO = 0.9
export interface OverlayDrawerProps {
  open: boolean
  title: string
  ariaLabel?: string
  onClose: () => void
  children: ReactNode
  defaultWidth?: number | `${number}%`
  fixedWidth?: number
  dockedSidebarWidth?: number
  matchSideChatWidth?: boolean
  maximized?: boolean
  widthRestoreEvent?: string
}

function resolveDrawerWidth(width: number | `${number}%`): number {
  if (typeof width === "number") return width
  return (window.innerWidth * Number.parseFloat(width)) / 100
}

export function OverlayDrawer({
  open,
  title,
  ariaLabel,
  onClose,
  children,
  defaultWidth = DEFAULT_DRAWER_WIDTH,
  fixedWidth,
  dockedSidebarWidth,
  matchSideChatWidth = false,
  maximized,
  widthRestoreEvent
}: OverlayDrawerProps): React.JSX.Element | null {
  const [present, setPresent] = useState(open)
  const [leaving, setLeaving] = useState(false)
  const [width, setWidth] = useState(() => resolveDrawerWidth(defaultWidth))
  const [previewRatio, setPreviewRatio] = useState(DEFAULT_THREAD_PREVIEW_RATIO)
  const lastOpenSidebarWidth = useRef(open ? dockedSidebarWidth : undefined)
  const lastOpenSideChatMatch = useRef(open && matchSideChatWidth)
  const previewSidebarWidth = open ? dockedSidebarWidth : lastOpenSidebarWidth.current
  const matchesSideChat = open ? matchSideChatWidth : lastOpenSideChatMatch.current
  const rootRef = useRef<HTMLDivElement>(null)
  const dragStartRef = useRef<{ clientX: number; width: number } | null>(null)
  const previousDefaultWidthRef = useRef(defaultWidth)

  useLayoutEffect(() => {
    if (!open) return
    lastOpenSidebarWidth.current = dockedSidebarWidth
    lastOpenSideChatMatch.current = matchSideChatWidth
  }, [dockedSidebarWidth, matchSideChatWidth, open])

  const clampWidth = useCallback((nextWidth: number): number => {
    const viewportMax = Math.max(MIN_DRAWER_WIDTH, window.innerWidth * MAX_VIEWPORT_WIDTH_RATIO)
    return Math.min(MAX_DRAWER_WIDTH, viewportMax, Math.max(MIN_DRAWER_WIDTH, nextWidth))
  }, [])

  const handleResizeStart = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      const workspace = rootRef.current?.parentElement
      const available = workspace && dockedSidebarWidth !== undefined
        ? workspace.clientWidth - dockedSidebarWidth : 0
      const startWidth = available > 0
        ? event.currentTarget.parentElement!.getBoundingClientRect().width
        : clampWidth(width)
      dragStartRef.current = { clientX: event.clientX, width: startWidth }

      let frame: number | null = null
      let latestClientX = event.clientX

      const flushResize = (): void => {
        frame = null
        const start = dragStartRef.current
        if (!start) return
        const nextWidth = start.width - (latestClientX - start.clientX)
        if (available > 0) {
          setPreviewRatio(clampThreadPreviewRatio(nextWidth, available))
        } else {
          setWidth(clampWidth(nextWidth))
        }
      }

      const handleMouseMove = (moveEvent: MouseEvent): void => {
        latestClientX = moveEvent.clientX
        if (frame === null) frame = window.requestAnimationFrame(flushResize)
      }

      const handleMouseUp = (): void => {
        if (frame !== null) {
          window.cancelAnimationFrame(frame)
          flushResize()
        }
        dragStartRef.current = null
        document.removeEventListener("mousemove", handleMouseMove)
        document.removeEventListener("mouseup", handleMouseUp)
        document.body.style.cursor = ""
        document.body.style.userSelect = ""
      }

      document.addEventListener("mousemove", handleMouseMove)
      document.addEventListener("mouseup", handleMouseUp)
      document.body.style.cursor = "col-resize"
      document.body.style.userSelect = "none"
    },
    [clampWidth, dockedSidebarWidth, width]
  )

  useEffect(() => {
    if (previousDefaultWidthRef.current === defaultWidth) return
    previousDefaultWidthRef.current = defaultWidth
    setWidth(clampWidth(resolveDrawerWidth(defaultWidth)))
  }, [clampWidth, defaultWidth])

  useEffect(() => {
    if (!widthRestoreEvent) return
    const restoreWidth = (event: Event): void => {
      const requestedWidth = (event as CustomEvent<{ panelWidth?: number }>).detail?.panelWidth
      setWidth(
        clampWidth(
          typeof requestedWidth === "number" && requestedWidth > 0
            ? requestedWidth
            : resolveDrawerWidth(defaultWidth)
        )
      )
    }
    window.addEventListener(widthRestoreEvent, restoreWidth)
    return () => window.removeEventListener(widthRestoreEvent, restoreWidth)
  }, [clampWidth, defaultWidth, widthRestoreEvent])

  useEffect(() => {
    if (open) {
      setPresent(true)
      setLeaving(false)
      return
    }
    if (!present) return
    setLeaving(true)
    const timer = window.setTimeout(() => setPresent(false), 180)
    return () => window.clearTimeout(timer)
  }, [open, present])

  useLayoutEffect(() => {
    // The native browser checks the drawer's DOM and aria-hidden state.
    if (present) window.dispatchEvent(new Event(MODAL_DIALOG_CHANGE_EVENT))
  }, [open, present])

  if (!present) return null

  return (
    <div
      ref={rootRef}
      className="pointer-events-none absolute inset-0 z-50 flex justify-end"
      data-thread-preview-width={previewSidebarWidth !== undefined ? "" : undefined}
      data-thread-preview-split={open && previewSidebarWidth !== undefined ? "" : undefined}
      data-side-chat-drawer={matchesSideChat ? "" : undefined}
      style={previewSidebarWidth === undefined ? undefined : getThreadPreviewWidthStyle(previewSidebarWidth, previewRatio)}
      role="dialog"
      aria-label={ariaLabel ?? title}
      aria-hidden={!open}
      inert={!open}
    >
      <aside
        data-overlay-drawer-panel
        data-turn-file-maximized={maximized ? "" : undefined}
        className={`group/drawer pointer-events-auto relative flex h-full min-w-0 flex-col border-l border-border bg-background-elevated shadow-[-12px_0_32px_rgba(0,0,0,0.14)] data-[turn-file-maximized]:w-full! motion-reduce:animate-none ${
          leaving
            ? "animate-out slide-out-to-right-8 duration-150"
            : "animate-in slide-in-from-right-8 duration-200"
        }`}
        style={{ width: fixedWidth === undefined
          ? (previewSidebarWidth === undefined && !matchesSideChat ? clampWidth(width) : "100%")
          : `min(${fixedWidth}px, 90vw)` }}
      >
        {fixedWidth === undefined && !matchesSideChat && <div
          role="separator"
          aria-label="调整右侧面板宽度"
          aria-orientation="vertical"
          title="拖动调整右侧面板宽度"
          onMouseDown={handleResizeStart}
          className="group absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize select-none group-data-[turn-file-maximized]/drawer:hidden"
        >
          <div className="absolute inset-y-0 left-1 w-px bg-border transition-colors group-hover:bg-border-emphasis group-active:bg-primary/70" />
        </div>}
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/70 px-3">
          <span className="text-sm font-semibold text-foreground">{title}</span>
          <button
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border"
            onClick={onClose}
            data-overlay-drawer-close
            title="关闭面板"
            aria-label="关闭面板"
          >
            <X size={15} strokeWidth={1.8} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
      </aside>
    </div>
  )
}
