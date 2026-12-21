import { useState } from "react"
import { Check, ChevronDown, GitBranch } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { GitPanelRepository } from "../../../../shared/git-panel-repository"

function repositoryName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

export function GitPanelRepositoryPicker({
  repositories,
  selected,
  onSelect,
  onOpen,
  onSelectAll,
  allSelected = false
}: {
  repositories: GitPanelRepository[]
  selected: GitPanelRepository | null
  onSelect: (repository: GitPanelRepository | null) => void
  onOpen: () => void
  onSelectAll?: () => void
  allSelected?: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const includesObserved = repositories.some((repo) => repo.source === "bot-work")
  const showSearch = includesObserved && repositories.length > 6
  const filter = showSearch ? query.trim().toLowerCase() : ""
  const visible = filter
    ? repositories.filter(
        (repo) =>
          repo.path.toLowerCase().includes(filter) || repo.branch?.toLowerCase().includes(filter)
      )
    : repositories
  const select = (repository: GitPanelRepository | null) => {
    setOpen(false)
    onSelect(repository)
  }
  const workspaceOnly =
    (Boolean(onSelectAll) || includesObserved) &&
    repositories.filter((repo) => repo.source === "workspace").length > 1
  const batchLabel = includesObserved ? "跨仓提交（仅工作区）" : "全部仓库"
  const label = allSelected
    ? batchLabel
    : (selected?.path ?? (workspaceOnly ? "全部仓库（工作区）" : "全部仓库"))
  const shortLabel = includesObserved && selected ? repositoryName(selected.path) : null
  if (shortLabel && repositories.length === 1) {
    return (
      <span className="truncate text-xs font-medium" title={label}>
        {shortLabel}
      </span>
    )
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) {
          setQuery("")
          onOpen()
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          title={includesObserved ? label : `操作仓库 ${label}`}
          aria-label={includesObserved ? `切换仓库 ${label}` : undefined}
          className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs hover:bg-muted/50"
        >
          <GitBranch className="size-3.5 shrink-0" />
          {!shortLabel && <span className="shrink-0">操作仓库</span>}
          <span className="min-w-0 truncate font-medium">{shortLabel ?? label}</span>
          {includesObserved && repositories.length > 1 && (
            <span className="shrink-0 text-muted-foreground">· {repositories.length} 个仓库</span>
          )}
          <ChevronDown className="size-3 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(440px,calc(100vw_-_2rem))] p-1">
        {showSearch && (
          <input
            type="search"
            placeholder="搜索仓库或路径"
            aria-label="搜索仓库或路径"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="w-full border-b border-border bg-transparent px-2 py-2 text-xs outline-none focus:border-ring"
          />
        )}
        <div className="max-h-72 overflow-y-auto">
          {(!includesObserved || (workspaceOnly && onSelectAll)) && !filter && (
            <button
              type="button"
              aria-pressed={allSelected || (!selected && !workspaceOnly)}
              onClick={() => {
                setOpen(false)
                if (onSelectAll) onSelectAll()
                else onSelect(null)
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-muted/50"
            >
              <span className="w-4">
                {(allSelected || (!selected && !workspaceOnly)) && <Check className="size-4" />}
              </span>
              {batchLabel}
            </button>
          )}
          {workspaceOnly && !filter && (
            <button
              type="button"
              aria-pressed={!allSelected && !selected}
              onClick={() => select(null)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-muted/50"
            >
              <span className="w-4">
                {!allSelected && !selected && <Check className="size-4" />}
              </span>
              全部仓库（工作区）
            </button>
          )}
          {!visible.length && (
            <p className="p-3 text-center text-xs text-muted-foreground">没有匹配的仓库</p>
          )}
          {visible.map((repository) => (
            <button
              key={repository.path}
              title={repository.path}
              type="button"
              aria-pressed={!allSelected && selected?.path === repository.path}
              onClick={() => select(repository)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-muted/50"
            >
              <span className="w-4 shrink-0">
                {!allSelected && selected?.path === repository.path && <Check className="size-4" />}
              </span>
              {includesObserved ? (
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate font-medium">{repositoryName(repository.path)}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                      {repository.source === "bot-work" ? "只读" : "工作区"}
                    </span>
                  </span>
                  <span
                    className="block truncate text-left text-[11px] text-muted-foreground"
                    dir="rtl"
                  >
                    <bdi dir="ltr">{repository.path}</bdi>
                  </span>
                </span>
              ) : (
                <span className="min-w-0">
                  <span className="block break-all font-mono">{repository.path}</span>
                  <span className="flex items-center gap-1 text-muted-foreground">
                    {repository.source === "authorized" ? "本任务授权" : "工作区"}
                    {repository.branch && (
                      <>
                        <GitBranch className="size-3" />
                        <span className="break-all">{repository.branch}</span>
                      </>
                    )}
                  </span>
                </span>
              )}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
