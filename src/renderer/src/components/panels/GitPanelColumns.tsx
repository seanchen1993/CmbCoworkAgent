import type { ReactNode } from "react"
import { GitCompareArrows } from "lucide-react"
import { cn } from "@/lib/utils"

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
  return (
    <div className="flex min-h-0 min-w-0 flex-1" aria-busy={busy}>
      <section
        aria-label="变更文件列表"
        className={cn(
          "flex min-h-0 min-w-0 flex-col bg-background-elevated",
          listOnly ? "flex-1" : "w-[min(340px,42%)] shrink-0 border-r border-border/70"
        )}
      >
        {children}
      </section>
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
