import { lazy, Suspense, useEffect, useId, useRef, useState } from "react"
import {
  ArrowDown,
  BotMessageSquare,
  ChevronsDown,
  File,
  FileCode,
  FileDiff,
  FileJson,
  FileText,
  Folder,
  GitPullRequest,
  Globe,
  Search,
  Workflow,
  X
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { getFileType } from "@/lib/file-types"
import { cn } from "@/lib/utils"

interface OverviewTab {
  label: string
  path: string
  time: number
  diff?: boolean
  icon?: keyof typeof overviewIcons
}

const overviewIcons = { workflow: Workflow, agent: BotMessageSquare, browser: Globe, git: GitPullRequest, files: Folder }

interface Props {
  openTabs: readonly OverviewTab[]
  closedTabs: readonly OverviewTab[]
  active: number
  onSelect: (index: number) => void
  onReopen: (index: number) => void
  onCloseTab: (index: number) => void
  compact?: boolean
  workflowInspector?: boolean
}

const exactDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" })

const CompactFileIcon = lazy(() => import("../chat/CompactFileIcon").then(module => ({ default: module.CompactFileIcon })))

export function renderCompactPreviewFileIcon(path: string) {
  return <CompactFileIcon path={path} windowsPaths={window.electron.process.platform === "win32"} />
}

export function PreviewFileIcon({ path, compact }: { path: string; compact?: boolean }) {
  if (compact && path) {
    return <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center [&>img]:size-full">
      <Suspense fallback={null}>{renderCompactPreviewFileIcon(path)}</Suspense>
    </span>
  }
  const name = path.split(/[/\\]/).at(-1) ?? path
  const extension = name.match(/\.([^.]+)$/)?.[1].toLowerCase()
  const className = "size-3.5 shrink-0"
  const languageBadge =
    "inline-grid place-items-center rounded-[2px] text-[8px] font-bold leading-none"
  switch (extension) {
    case "ts":
    case "tsx":
    case "cts":
    case "mts":
      return (
        <span aria-hidden className={cn(className, languageBadge, "bg-blue-600 text-white")}>
          TS
        </span>
      )
    case "js":
    case "jsx":
    case "cjs":
    case "mjs":
      return (
        <span aria-hidden className={cn(className, languageBadge, "bg-yellow-400 text-black")}>
          JS
        </span>
      )
    case "md":
    case "mdx":
    case "markdown":
      return (
        <span
          aria-hidden
          className={cn(
            className,
            "inline-flex items-center font-mono text-[9px] font-bold leading-none text-blue-600 dark:text-blue-400"
          )}
        >
          M<ArrowDown className="size-1.5 shrink-0" strokeWidth={3} />
        </span>
      )
    case "json":
    case "jsonc":
      return (
        <FileJson aria-hidden className={cn(className, "text-amber-600 dark:text-amber-400")} />
      )
  }
  const type = name ? getFileType(name).type : "binary"
  const Icon = type === "code" ? FileCode : type === "text" ? FileText : File
  return (
    <Icon
      aria-hidden
      className={cn(
        className,
        type === "text" ? "text-blue-600 dark:text-blue-400" : "text-muted-foreground"
      )}
    />
  )
}

function OverviewSymbol({ icon }: { icon: keyof typeof overviewIcons }) {
  const Icon = overviewIcons[icon]
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
}

function TabTime({ value, now }: { value: number; now: number }) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null

  const minutes = Math.floor((now - value) / 60_000)
  let label = "刚刚"
  if (minutes >= 1440) label = `${Math.floor(minutes / 1440)}天`
  else if (minutes >= 60) label = `${Math.floor(minutes / 60)}小时`
  else if (minutes >= 1) label = `${minutes}分`
  return (
    <time
      dateTime={date.toISOString()}
      title={exactDate.format(date)}
      className="shrink-0 whitespace-nowrap text-sm text-muted-foreground"
    >
      {label}
    </time>
  )
}

export function TurnPreviewTabOverview({
  openTabs,
  closedTabs,
  active,
  onSelect,
  onReopen,
  onCloseTab,
  workflowInspector,
  compact = workflowInspector
}: Props) {
  const listId = useId()
  const search = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [highlight, setHighlight] = useState(0)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!open) return
    const updateTime = () => setNow(Date.now())
    const frame = window.requestAnimationFrame(updateTime)
    const timer = window.setInterval(updateTime, 60_000)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearInterval(timer)
    }
  }, [open])

  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const groups = open
    ? [
        { title: "打开的标签页", tabs: openTabs, closed: false },
        { title: "最近关闭的标签页", tabs: closedTabs, closed: true }
      ].map(({ title, tabs, closed }) => ({
        title,
        items: tabs.flatMap((tab, index) => {
          const result = { tab, index, closed }
          if (!words.length) return [result]
          const searchable =
            `${tab.label} ${tab.path} ${tab.diff ? "diff 差异" : ""}`.toLocaleLowerCase()
          return words.every((word) => searchable.includes(word)) ? [result] : []
        })
      }))
    : []
  const results = groups.flatMap((group) => group.items)
  const highlighted = Math.min(highlight, results.length - 1)

  function changeOpen(next: boolean) {
    setOpen(next)
    setQuery("")
    setHighlight(0)
  }

  function choose(result: (typeof results)[number]) {
    changeOpen(false)
    if (result.closed) onReopen(result.index)
    else onSelect(result.index)
  }

  function rowId(index: number) {
    return `${listId}-${index}`
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="标签页总览"
          title="标签页总览"
          className="size-7 rounded-md text-muted-foreground data-[state=open]:bg-background-interactive data-[state=open]:text-foreground"
        >
          <ChevronsDown aria-hidden className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="标签页总览"
        data-workflow-inspector-popup={workflowInspector ? "" : undefined}
        collisionPadding={8}
        className="z-[70] flex max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[var(--radix-popover-content-available-width)] flex-col p-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          search.current?.focus({ preventScroll: true })
        }}
        onEscapeKeyDown={(event) => {
          if (event.isComposing) event.preventDefault()
        }}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-2.5">
          <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={search}
            role="combobox"
            aria-label="搜索标签页"
            aria-haspopup="grid"
            aria-expanded={true}
            aria-controls={listId}
            aria-activedescendant={highlighted >= 0 ? rowId(highlighted) : undefined}
            placeholder="搜索标签页…"
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value)
              setHighlight(0)
              document.getElementById(listId)?.scrollTo({ top: 0 })
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || highlighted < 0) return
              if (event.key === "Enter") {
                event.preventDefault()
                choose(results[highlighted])
              } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault()
                const step = event.key === "ArrowDown" ? 1 : -1
                const next = (highlighted + step + results.length) % results.length
                setHighlight(next)
                document.getElementById(rowId(next))?.scrollIntoView({ block: "nearest" })
              }
            }}
            className="h-8 min-w-0 flex-1 bg-transparent text-sm outline-none"
          />
        </div>
        <div
          id={listId}
          role="grid"
          aria-label="标签页搜索结果"
          className="max-h-80 overflow-y-auto overscroll-contain"
        >
          {groups.map(
            ({ title, items }, groupIndex) =>
              items.length > 0 && (
                <div
                  key={title}
                  role="rowgroup"
                  aria-label={title}
                  className="border-b border-border p-1 last:border-b-0"
                >
                  <div aria-hidden className="px-2 py-2 text-sm font-medium text-muted-foreground">
                    {title}
                  </div>
                  {items.map((result, position) => {
                    const { tab, index, closed } = result
                    const resultIndex = position + (groupIndex === 0 ? 0 : groups[0].items.length)
                    const isHighlighted = resultIndex === highlighted
                    const isActive = !closed && index === active
                    return (
                      <div
                        key={index}
                        id={rowId(resultIndex)}
                        role="row"
                        aria-selected={isHighlighted}
                        onPointerMove={() => setHighlight(resultIndex)}
                        onFocus={() => setHighlight(resultIndex)}
                        className={cn(
                          "flex min-h-8 items-center gap-1 rounded-md pr-1",
                          isActive && "bg-background-interactive/60",
                          isHighlighted && "bg-background-interactive"
                        )}
                      >
                        <div role="gridcell" className="min-w-0 flex-1">
                          <button
                            type="button"
                            title={tab.path || tab.label}
                            aria-current={isActive || undefined}
                            onClick={() => choose(result)}
                            className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm focus-visible:outline-ring"
                          >
                            {tab.icon ? (
                              <OverviewSymbol icon={tab.icon} />
                            ) : tab.diff && !tab.path ? (
                              <FileDiff
                                aria-hidden
                                className="size-3.5 shrink-0 text-muted-foreground"
                              />
                            ) : (
                              <PreviewFileIcon path={tab.path} compact={compact} />
                            )}
                            <span className="min-w-0 truncate font-medium">{tab.label}</span>
                            {tab.diff && (
                              <span className="shrink-0 text-xs text-muted-foreground">Diff</span>
                            )}
                          </button>
                        </div>
                        <div role="gridcell" className="flex shrink-0 items-center gap-1.5 pr-1">
                          <TabTime value={tab.time} now={now} />
                          {!closed && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`关闭 ${tab.label}${tab.diff ? " Diff" : ""}`}
                              className="size-5 rounded text-muted-foreground hover:text-foreground"
                              onClick={() => {
                                search.current?.focus({ preventScroll: true })
                                onCloseTab(index)
                              }}
                            >
                              <X aria-hidden className="size-3" />
                            </Button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )
          )}
        </div>
        {results.length === 0 && (
          <p role="status" className="px-3 py-4 text-xs text-muted-foreground">
            {words.length > 0 ? "没有匹配的标签页" : "没有标签页"}
          </p>
        )}
      </PopoverContent>
    </Popover>
  )
}
