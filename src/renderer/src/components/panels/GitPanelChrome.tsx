import { GitCommit, Loader2, RefreshCw } from "lucide-react"
import { cn } from "@/lib/utils"
import type { GitPanelChangePresentation } from "@/lib/git-panel-change-presentation"
import { GitPanelChangeBadge } from "./GitPanelChangeBadge"

export const panelFrame =
  "flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-background-elevated"
export const toolbarRow =
  "mt-2 pt-2 border-t border-border/60 flex flex-wrap items-center gap-2 justify-between"
export const repositoryHeading =
  "flex items-center justify-between gap-3 border-b border-border/70 bg-blue-500/5 px-3 py-2"
export const fileRow =
  "flex min-w-0 items-center gap-1.5 border-t border-border/60 bg-background-elevated py-1.5 pr-2 text-xs transition-colors first:border-t-0"
export const previewHeading = "shrink-0 border-b border-border/70 bg-muted/20 px-3 py-2"

export function GitPreviewTitle({
  change,
  path
}: {
  change: GitPanelChangePresentation
  path: string
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <GitPanelChangeBadge change={change} />
      <span
        className="min-w-0 truncate font-mono text-xs font-semibold text-foreground"
        title={path}
      >
        {path.split(/[\\/]/).pop() || path}
      </span>
    </div>
  )
}

export function GitCommitButton({
  onClick,
  disabled,
  loading,
  label
}: {
  onClick: () => void
  disabled?: boolean
  loading?: boolean
  label: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={loading ? "准备中..." : "Commit 提交"}
      aria-label={label}
      className="inline-flex h-7 items-center justify-center gap-1 rounded-md border border-border px-2 text-[11px]  cursor-pointer  disabled:opacity-50 disabled:cursor-not-allowed hover:bg-background-interactive hover:text-foreground transition-colors"
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : <GitCommit className="size-3.5" />}
      <span>Commit</span>
    </button>
  )
}

export function GitRefreshButton({
  onClick,
  loading,
  disabled
}: {
  onClick: () => void
  loading: boolean
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      id="git-refresh-button"
      onClick={onClick}
      disabled={disabled}
      title="刷新"
      aria-label="刷新"
      className={cn(
        "group inline-flex items-center gap-1.5 rounded-xl px-3 py-1 text-[11px] font-medium",
        "border border-border/80 bg-background/60  cursor-pointer ",
        "active:scale-[0.97] transition-all duration-200",
        loading &&
          "border-blue-400/60 text-blue-600 dark:text-blue-400 bg-blue-50/50 dark:bg-blue-950/30",
        "disabled:cursor-not-allowed"
      )}
    >
      <RefreshCw
        className={cn(
          "size-3.5 transition-transform duration-300",
          loading ? "animate-spin" : "group-hover:rotate-90"
        )}
      />
      {loading ? "刷新中..." : "刷新"}
    </button>
  )
}
