import { PanelLeftClose, PanelLeftOpen, Search } from "lucide-react"
import { useDesignWorkspaceController } from "./use-design-workspace-controller"

export function DesignTitlebarControls({ className }: { className: string }) {
  const collapsed = useDesignWorkspaceController((state) => state.designSidebarCollapsed)
  const setCollapsed = useDesignWorkspaceController((state) => state.setCollapsed)
  const search = useDesignWorkspaceController((state) => state.focusDesignSearch)
  const label = collapsed ? "展开设计侧栏" : "折叠设计侧栏"
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        className={className}
        aria-label={label}
        title={label}
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
      >
        {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
      </button>
      <button
        type="button"
        className={className}
        title="搜索设计"
        aria-label="搜索设计"
        onClick={search}
      >
        <Search size={16} />
      </button>
    </div>
  )
}
