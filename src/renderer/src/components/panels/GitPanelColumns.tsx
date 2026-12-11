import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { GitCompareArrows } from "lucide-react"
import { cn } from "@/lib/utils"
import { ResizeHandle, RESIZE_HANDLE_WIDTH } from "@/components/ui/resizable"

const listWidthKey = "git-panel-file-list-width"

function readListWidth(): number | null {
  try {
    const width = Number(localStorage.getItem(listWidthKey))
    return Number.isSafeInteger(width) && width > 0 ? width : null
  } catch {
    return null
  }
}

export function GitPanelColumns({
  children,
  preview,
  listOnly,
  busy
}: {
  children: ReactNode
  preview: ReactNode
  listOnly?: boolean
  busy?: boolean
}): React.JSX.Element {
  const container = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(0)
  const [preferredWidth, setPreferredWidth] = useState(readListWidth)
  const dragStart = useRef(0)
  const dragWidth = useRef<number | null>(null)

  useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    const measure = () => setAvailable(Math.max(0, element.clientWidth - RESIZE_HANDLE_WIDTH))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const min = Math.min(144, Math.floor(available * 0.4))
  const max = available - Math.min(176, Math.ceil(available * 0.45))
  const clamp = (width: number) => Math.min(max, Math.max(min, Math.round(width)))
  const width = clamp(preferredWidth ?? Math.min(340, available * 0.42))
  const save = (next: number | null) => {
    setPreferredWidth(next)
    try {
      if (next === null) localStorage.removeItem(listWidthKey)
      else localStorage.setItem(listWidthKey, String(next))
    } catch {
      // The current view still resizes if the preference store is unavailable.
    }
  }

  return (
    <div ref={container} className="flex min-h-0 min-w-0 flex-1" aria-busy={busy}>
      <section
        aria-label="变更文件列表"
        style={listOnly ? undefined : { width }}
        className={cn(
          "flex min-h-0 min-w-0 flex-col bg-background-elevated",
          listOnly ? "flex-1" : "shrink-0"
        )}
      >
        {children}
      </section>
      {!listOnly && (
        <div className="flex shrink-0 touch-none bg-[linear-gradient(to_right,transparent_2px,var(--border)_2px,var(--border)_3px,transparent_3px)]">
          <ResizeHandle
            label="调整 Git 文件列表宽度"
            value={width}
            min={min}
            max={max}
            onDragStart={() => {
              dragStart.current = width
              dragWidth.current = null
            }}
            onDrag={(delta) => {
              const next = clamp(dragStart.current + delta)
              dragWidth.current = next
              setPreferredWidth(next)
            }}
            onDragEnd={() => {
              if (dragWidth.current !== null) save(dragWidth.current)
            }}
            onReset={() => save(null)}
            onKeyDown={(event) => {
              let next: number
              switch (event.key) {
                case "ArrowLeft":
                  next = width - 16
                  break
                case "ArrowRight":
                  next = width + 16
                  break
                case "Home":
                  next = min
                  break
                case "End":
                  next = max
                  break
                default:
                  return
              }
              event.preventDefault()
              save(clamp(next))
            }}
          />
        </div>
      )}
      {!listOnly && (
        <section
          aria-label="文件差异预览"
          className="flex min-h-0 min-w-0 flex-1 flex-col bg-background-elevated"
        >
          {preview}
        </section>
      )}
    </div>
  )
}

export function GitPanelEmptyPreview(): React.JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center">
      <div className="flex size-10 items-center justify-center rounded-full border border-border/70 bg-muted/30">
        <GitCompareArrows className="size-4.5 text-muted-foreground" />
      </div>
      <div>
        <div className="text-sm font-medium text-foreground">查看文件变更</div>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          在左侧文件列表中选择一个变更文件，这里将展示它的 diff 内容。
        </p>
      </div>
    </div>
  )
}
