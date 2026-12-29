import type { ReactNode } from "react"
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react"
import { collapseSection, labels, useCollapsedSections, type Section } from "./sidebar-sections"

export function WorkspaceRunningIndicator() {
  return (
    <Loader2
      aria-hidden="true"
      className="ml-auto size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin"
    />
  )
}

export function SectionHeading({
  section,
  pending,
  running,
  children,
  legacyCount
}: {
  section: Section
  legacyCount?: number
  pending?: boolean
  running?: boolean
  children?: ReactNode
}) {
  const folded = useCollapsedSections().has(section)
  if (legacyCount !== undefined)
    return (
      <div className="flex items-center gap-2 px-4 py-1.5 text-xs font-medium text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">工作区 {legacyCount}</span>
        {children}
      </div>
    )
  const Arrow = folded ? ChevronRight : ChevronDown
  return (
    <div className="group/section flex h-[46px] items-center px-3 text-muted-foreground">
      <button
        type="button"
        data-sidebar-section={section}
        aria-expanded={!folded}
        aria-description={folded && running ? "有会话正在运行" : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-1 text-sm font-medium hover:text-foreground"
        onClick={() => collapseSection(section, !folded)}
      >
        {labels[section]} <Arrow aria-hidden className="size-3.5" />
        {folded && pending && (
          <span className="size-2 rounded-full bg-status-info" aria-label="有待处理的会话" />
        )}
        {folded && running && <WorkspaceRunningIndicator />}
      </button>
      {children && !folded && (
        <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover/section:opacity-100 group-focus-within/section:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
          {children}
        </div>
      )}
    </div>
  )
}
