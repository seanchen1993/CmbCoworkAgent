import { memo } from "react"
import { Briefcase, Eye, GitBranch, Globe2 } from "lucide-react"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { useAppStore, type RightModule } from "@/lib/store"
import { openResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"

interface RightPanelModuleSelectProps {
  value: RightModule
  activeThreadId: string | null
}

export const RightPanelModuleSelect = memo(function RightPanelModuleSelect({
  value,
  activeThreadId
}: RightPanelModuleSelectProps): React.JSX.Element {
  const hasPendingGitDiff = useAppStore((state) =>
    Boolean(
      activeThreadId &&
      state.gitWorkspaceByThread[activeThreadId] &&
      state.gitChangeNoticePendingByThread[activeThreadId]
    )
  )
  return (
    <Select
      value={value === "preview" || value === "git" || value === "browser" ? value : "work"}
      onValueChange={(module) => {
        if (module === "preview" || module === "git" || module === "browser") {
          if (module === "git" && activeThreadId) {
            useAppStore.getState().setGitChangeNoticePending(activeThreadId, false)
          }
          openResourcePanelOverlay(module)
        } else {
          useAppStore.getState().setRightModule("work")
        }
      }}
    >
      <SelectTrigger
        aria-label="右侧面板"
        data-turn-file-focus-fallback
        className={`h-7 w-auto min-w-28 gap-2 px-2 py-0 text-[11px] font-medium shadow-none ${hasPendingGitDiff ? "border-status-warning/40" : "border-transparent"}`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="work">
          <Briefcase size={16} className="mr-2 inline-block" />
          工作目录
        </SelectItem>
        <SelectItem value="preview">
          <Eye size={16} className="mr-2 inline-block" />
          文件预览
        </SelectItem>
        <SelectItem value="git">
          <GitBranch size={16} className="mr-2 inline-block" />
          Git 面板
        </SelectItem>
        <SelectItem value="browser">
          <Globe2 size={16} className="mr-2 inline-block" />
          浏览器
        </SelectItem>
      </SelectContent>
    </Select>
  )
})
