import { Children, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ChevronDown } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { openDesignGroup, useDesignWorkspaceController } from "./use-design-workspace-controller"
import type { DesignGroupMeta } from "./types"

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
  onCanvasPlugins,
  session
}: {
  session?: boolean
  title?: ReactNode
  parent?: DesignGroupMeta
  primary?: ReactNode
  context?: ReactNode
  children?: ReactNode
  onLibrary?: () => void
  onCanvasPlugins?: () => void
}) {
  const canGoBack = useDesignWorkspaceController((state) => state.canGoBack)
  const canGoForward = useDesignWorkspaceController((state) => state.canGoForward)
  const goBack = useDesignWorkspaceController((state) => state.goBack)
  const goForward = useDesignWorkspaceController((state) => state.goForward)
  const goHome = useDesignWorkspaceController((state) => state.goHome)
  const bar = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(0)
  const hideContext = width > 0 && width < 700
  const hasChildren = Children.toArray(children).length > 0
  const hasOverflow = hasChildren || Boolean(onLibrary) || Boolean(onCanvasPlugins) || Boolean(hideContext && context)
  const compact = hasOverflow && width > 0 && width < (session ? 1050 : context ? 820 : 600)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = bar.current!
    setWidth(el.getBoundingClientRect().width)
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const library = onLibrary ? (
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
  ) : null
  const plugins = onCanvasPlugins ? (
    <button type="button" className="design-chrome-control" onClick={() => { setOpen(false); onCanvasPlugins() }}>
      画板插件
    </button>
  ) : null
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
            {title && <span>/</span>}
          </>
        )}
        {title}
      </div>
      {session && (
        <div className="flex shrink-0 items-center gap-1" aria-label="设计导航历史">
          <button
            type="button"
            className="design-chrome-control"
            aria-label="后退"
            disabled={!canGoBack}
            onClick={() => void goBack()}
          >
            后退
          </button>
          <button
            type="button"
            className="design-chrome-control"
            aria-label="前进"
            disabled={!canGoForward}
            onClick={() => void goForward()}
          >
            前进
          </button>
          <button
            type="button"
            className="design-chrome-control"
            aria-label="返回分组首页"
            onClick={() => void goHome()}
          >
            首页
          </button>
        </div>
      )}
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
            onClick={(event) => {
              if ((event.target as HTMLElement).closest("button")) setOpen(false)
            }}
          >
            {hideContext && context && <div className="contents">{context}</div>}
            {hasChildren && children}
            {library}
            {plugins}
          </PopoverContent>
        </Popover>
      ) : hasChildren || library || plugins ? (
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          {hasChildren && children}
          {library}
          {plugins}
        </div>
      ) : null}
    </header>
  )
}
