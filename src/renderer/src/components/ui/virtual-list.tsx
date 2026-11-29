import { useCallback, useMemo, useRef } from "react"
import { List, type ListImperativeAPI, type RowComponentProps } from "react-window"
import { restorePreviewScrollPosition, type PreviewScrollPosition } from "@/lib/preview-scroll-position"
import { cn } from "@/lib/utils"

export interface VirtualListProps<Item> {
  items: readonly Item[]
  itemHeight: number
  renderItem: (item: Item, index: number) => React.ReactNode
  className?: string
  listClassName?: string
  maxHeight?: number | "100%"
  initialViewportHeight?: number
  overscanCount?: number
  scrollPosition?: PreviewScrollPosition
}

interface VirtualListRowProps<Item> {
  items: readonly Item[]
  renderItem: (item: Item, index: number) => React.ReactNode
}

const DEFAULT_MAX_HEIGHT = 700
const DEFAULT_OVERSCAN_COUNT = 16

export function VirtualList<Item>({
  items,
  itemHeight,
  renderItem,
  className,
  listClassName,
  maxHeight = DEFAULT_MAX_HEIGHT,
  initialViewportHeight,
  overscanCount = DEFAULT_OVERSCAN_COUNT,
  scrollPosition
}: VirtualListProps<Item>): React.JSX.Element {
  const intrinsicHeight = items.length * itemHeight
  const fillHeight = maxHeight === "100%"
  const listHeight = fillHeight ? intrinsicHeight : Math.min(intrinsicHeight, maxHeight)
  const rowProps = useMemo(() => ({ items, renderItem }), [items, renderItem])
  const pendingHorizontal = useRef<{ row: number; restore: () => void } | undefined>(undefined)
  const listRef = useCallback((list: ListImperativeAPI | null) => {
    const viewport = list?.element
    if (!viewport || !scrollPosition) return
    const detach = restorePreviewScrollPosition(viewport, scrollPosition, {
      deferHorizontal: (restore) => {
        pendingHorizontal.current = { row: Math.floor(viewport.scrollTop / itemHeight), restore }
      }
    })
    return () => {
      pendingHorizontal.current = undefined
      detach?.()
    }
  }, [itemHeight, scrollPosition])
  const handleRowsRendered = useCallback(({ startIndex, stopIndex }: { startIndex: number; stopIndex: number }) => {
    const pending = pendingHorizontal.current
    if (!pending || pending.row < startIndex || pending.row > stopIndex) return
    pendingHorizontal.current = undefined
    pending.restore()
  }, [])

  function Row({
    ariaAttributes,
    index,
    style,
    items,
    renderItem
  }: RowComponentProps<VirtualListRowProps<Item>>): React.JSX.Element {
    return (
      <div style={style} {...ariaAttributes}>
        {renderItem(items[index], index)}
      </div>
    )
  }

  return (
    <div className={cn("flex-1 min-h-0", fillHeight && "h-full", className)}>
      <List
        listRef={scrollPosition ? listRef : undefined}
        onRowsRendered={scrollPosition ? handleRowsRendered : undefined}
        className={listClassName}
        defaultHeight={initialViewportHeight === undefined ? listHeight : Math.min(listHeight, initialViewportHeight)}
        overscanCount={overscanCount}
        rowComponent={Row}
        rowCount={items.length}
        rowHeight={itemHeight}
        rowProps={rowProps}
        style={{ height: fillHeight ? "100%" : listHeight, width: "100%", maxHeight: "100%" }}
      />
    </div>
  )
}
