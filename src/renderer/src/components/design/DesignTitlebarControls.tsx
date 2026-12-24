import { PanelLeftClose, PanelLeftOpen, Search } from "lucide-react"
import { cn } from "@/lib/utils"
import { useDesignWorkspaceController } from "./use-design-workspace-controller"

const iconButtonClass =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

export function DesignTitlebarControls({ className }: { className?: string }) {
  const collapsed = useDesignWorkspaceController((state) => state.designSidebarCollapsed)
  const setCollapsed = useDesignWorkspaceController((state) => state.setCollapsed)
  const search = useDesignWorkspaceController((state) => state.focusDesignSearch)
  const label = collapsed ? "展开设计侧栏" : "折叠设计侧栏"
  return (
    <div role="group" aria-label="设计工作区操作" className={cn("flex items-center gap-1", className)}>
      <button
        type="button"
        className={iconButtonClass}
        aria-label={label}
        title={label}
        aria-expanded={!collapsed}
        aria-controls="design-sidebar"
        onClick={() => setCollapsed(!collapsed)}
      >
        {collapsed ? (
          <PanelLeftOpen size={18} aria-hidden="true" />
        ) : (
          <PanelLeftClose size={18} aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        className={iconButtonClass}
        title="搜索设计"
        aria-label="搜索设计"
        onClick={search}
      >
        <Search size={16} aria-hidden="true" />
      </button>
    </div>
  )
}
