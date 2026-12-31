import { useRef, useState } from "react"
import { useAppStore } from "@/lib/store"
import { ResizeHandle } from "@/components/ui/resizable"
import { DesignSidebar } from "./DesignSidebar"
import { DesignWorkspaceShell } from "./DesignWorkspaceShell"
import { DesignCanvasCreateProvider } from "./DesignCanvasCreateContext"
import { useDesignWorkspaceShell } from "./use-design-workspace-shell"
import { useDesignWorkspaceController } from "./use-design-workspace-controller"

const MIN_SIDEBAR_WIDTH = 220
const MAX_SIDEBAR_WIDTH = 400
const DEFAULT_SIDEBAR_WIDTH = 280
const clampSidebarWidth = (value: number): number =>
  Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(value)))

export interface DesignModeEntryViewProps {
  sidebarWidth?: number
  sidebarCollapsed?: boolean
  onSidebarResize?: (delta: number) => void
  onSidebarWidthChange?: (width: number) => void
}

export function DesignModeEntryView({
  sidebarWidth,
  sidebarCollapsed,
  onSidebarResize,
  onSidebarWidthChange
}: DesignModeEntryViewProps = {}): React.JSX.Element {
  const appSidebarCollapsed = useAppStore((state) => state.sidebarCollapsed)
  const [localWidth, setLocalWidth] = useState(() => clampSidebarWidth(sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH))
  const width = sidebarWidth ?? clampSidebarWidth(localWidth)
  const collapsed = sidebarCollapsed ?? appSidebarCollapsed
  const localStartWidth = useRef(width)
  const workspace = useDesignWorkspaceShell()
  const query = useDesignWorkspaceController((state) => state.searchQuery)
  const resize = (delta: number): void => {
    if (onSidebarResize) {
      onSidebarResize(delta)
      return
    }
    const next = clampSidebarWidth(localStartWidth.current + delta)
    if (onSidebarWidthChange) onSidebarWidthChange(next)
    else setLocalWidth(next)
  }
  const setWidth = (next: number): void => {
    const clamped = clampSidebarWidth(next)
    if (onSidebarWidthChange) {
      onSidebarWidthChange(clamped)
      return
    }
    if (onSidebarResize) {
      onSidebarResize(clamped - width)
    } else {
      setLocalWidth(clamped)
    }
  }

  return (
    <DesignCanvasCreateProvider>
      <div className="relative flex min-h-0 flex-1 overflow-hidden bg-grid-subtle">
        {!collapsed && (
          <>
            <div data-app-route-control className="shrink-0" style={{ width }}>
              <DesignSidebar
                directory={workspace.directory}
                query={query}
                setQuery={(value) => useDesignWorkspaceController.setState({ searchQuery: value })}
                sidebarWidth={width}
                sidebarCollapsed={collapsed}
              />
            </div>
            <ResizeHandle
              label="调整设计侧栏宽度"
              value={width}
              min={sidebarWidth === undefined ? MIN_SIDEBAR_WIDTH : 200}
              max={MAX_SIDEBAR_WIDTH}
              onDragStart={() => {
                localStartWidth.current = width
              }}
              onDrag={resize}
              onReset={() => setWidth(DEFAULT_SIDEBAR_WIDTH)}
              onKeyDown={(event) => {
                const next = {
                  ArrowLeft: width - 20,
                  ArrowRight: width + 20,
                  Home: MIN_SIDEBAR_WIDTH,
                  End: MAX_SIDEBAR_WIDTH,
                  Enter: DEFAULT_SIDEBAR_WIDTH
                }[event.key]
                if (next === undefined) return
                event.preventDefault()
                setWidth(next)
              }}
            />
          </>
        )}
        <DesignWorkspaceShell workspace={workspace} />
      </div>
    </DesignCanvasCreateProvider>
  )
}
