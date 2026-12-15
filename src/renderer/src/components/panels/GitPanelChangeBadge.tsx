import type { GitPanelChangePresentation } from "@/lib/git-panel-change-presentation"
import { cn } from "@/lib/utils"

const changeBadgeColors: Partial<Record<GitPanelChangePresentation["kind"], string>> = {
  added: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  untracked: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  deleted: "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  renamed: "border-blue-500/35 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  copied: "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
  conflicted: "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
}

export function GitPanelChangeBadge({
  change,
  compact = false
}: {
  change: GitPanelChangePresentation
  compact?: boolean
}): React.JSX.Element {
  return (
    <span
      className={cn(
        "inline-flex h-4 shrink-0 items-center whitespace-nowrap rounded border px-1 text-[10px] font-medium",
        changeBadgeColors[change.kind] ?? "border-border bg-muted/40 text-muted-foreground"
      )}
    >
      {compact && change.shortLabel ? (
        <>
          <span className="@min-[12rem]/file:hidden">{change.shortLabel}</span>
          <span className="hidden @min-[12rem]/file:inline">{change.label}</span>
        </>
      ) : change.label}
    </span>
  )
}

export function GitPanelFilePreviewButton({
  change,
  path,
  previousPath,
  name,
  expanded,
  onClick
}: {
  change: GitPanelChangePresentation
  path: string
  previousPath?: string
  name: string
  expanded: boolean
  onClick: () => void
}): React.JSX.Element {
  const description = [change.label, change.detail, previousPath && `${previousPath} → ${path}`]
    .filter(Boolean).join(" · ")
  return (
    <button
      type="button"
      aria-pressed={expanded}
      aria-label={`查看 ${path} 的 diff`}
      aria-description={description}
      title={previousPath ? description : `${path} · ${description}`}
      onClick={onClick}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-1 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        change.shortLabel && "@container/file",
        expanded && "bg-blue-500/10"
      )}
    >
      <span className="min-w-0 flex-1 truncate font-mono font-semibold">{name}</span>
      <GitPanelChangeBadge change={change} compact />
    </button>
  )
}
