import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ChevronDown } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { openDesignGroup } from "./use-design-workspace-controller"
import type { DesignGroupMeta } from "./types"

export function DesignImportMenu({
  disabled,
  web,
  html,
  fig,
  pixso,
  canvas
}: {
  disabled: boolean
  web: () => void
  html: () => void
  fig: () => void
  pixso: () => void
  canvas: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="design-chrome-control" disabled={disabled}>
          导入 <ChevronDown size={14} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={web}>从网页导入</DropdownMenuItem>
        <DropdownMenuItem onSelect={html}>导入 HTML / ZIP</DropdownMenuItem>
        <DropdownMenuItem onSelect={fig}>导入 Figma .fig</DropdownMenuItem>
        <DropdownMenuItem onSelect={pixso}>导入 Pixso</DropdownMenuItem>
        <DropdownMenuItem onSelect={canvas}>新建空白画布</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function CanvasInsertMenu({
  disabled,
  canInsertImage,
  canReplaceImage,
  onImage,
  onReplace,
  onWeb,
  onPixso,
  onHtml
}: {
  disabled: boolean
  canInsertImage: boolean
  canReplaceImage: boolean
  onImage: () => void
  onReplace: () => void
  onWeb: () => void
  onPixso: () => void
  onHtml: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="design-chrome-control" disabled={disabled}>
          导入 <ChevronDown size={14} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-cmb-canvas-popover>
        <DropdownMenuItem disabled={!canInsertImage} onSelect={onImage}>
          插入本地图片
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!canReplaceImage} onSelect={onReplace}>
          替换图片填充
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onWeb}>插入网页画板</DropdownMenuItem>
        <DropdownMenuItem disabled={!canInsertImage} onSelect={onPixso}>
          插入 Pixso 设计
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onHtml}>插入 HTML / ZIP 画板</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function DesignWorkspaceHeader({
  title,
  parent,
  primary,
  context,
  children,
  onLibrary,
  onMarket,
  session
}: {
  session?: boolean
  title: ReactNode
  parent?: DesignGroupMeta
  primary?: ReactNode
  context?: ReactNode
  children?: ReactNode
  onLibrary: () => void
  onMarket: () => void
}) {
  const bar = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(0)
  const compact = width < (session ? 1050 : context ? 820 : 600)
  const hideContext = width < 700
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(bar.current!)
    return () => observer.disconnect()
  }, [])
  const library = (
    <>
      <button
        type="button"
        className="design-chrome-control"
        onClick={() => {
          setOpen(false)
          onLibrary()
        }}
      >
        设计系统库
      </button>
      <button
        type="button"
        className="design-chrome-control"
        onClick={() => {
          setOpen(false)
          onMarket()
        }}
      >
        设计市场
      </button>
    </>
  )
  return (
    <header
      ref={bar}
      className="flex h-11 min-w-0 shrink-0 items-center gap-2 whitespace-nowrap border-b bg-background-secondary px-3 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap font-semibold">
        {parent && (
          <>
            <button
              className="max-w-[40%] truncate text-muted-foreground hover:text-primary"
              onClick={() => void openDesignGroup(parent.id)}
            >
              {parent.title}
            </button>
            <span>/</span>
          </>
        )}
        {title}
      </div>
      {!hideContext && context && (
        <div className="flex max-w-[34%] min-w-0 items-center gap-1">{context}</div>
      )}
      {primary}
      {compact ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button className="design-chrome-control">
              更多 <ChevronDown size={12} />
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            data-cmb-canvas-popover
            className="flex max-h-[70vh] w-72 flex-wrap gap-2 overflow-auto"
          >
            {hideContext && context}
            {children}
            {library}
          </PopoverContent>
        </Popover>
      ) : (
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          {children}
          {library}
        </div>
      )}
    </header>
  )
}
