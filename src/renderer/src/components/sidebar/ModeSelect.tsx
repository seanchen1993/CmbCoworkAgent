import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { openConversationMode } from "@/lib/conversation-mode-navigation"
import { savePreferredMode } from "@/lib/preferred-mode"
import { guardDesignNavigation } from "@/components/design/use-design-workspace-controller"
import { useAppStore } from "@/lib/store"
import { openProductRequirementHistory } from "@/components/requirement/useProductModeController"

export function ModeSelect(): React.JSX.Element {
  const mainView = useAppStore((state) => state.mainView)
  const mode = mainView === "harness" ? "harness" : mainView === "product" ? "product" : mainView === "design" ? "design" : "thread"
  return (
    <div className="flex items-center gap-1 px-2 py-1">
      <Select
        value={mode}
        onValueChange={(value) => {
          const leaveDesign = (action: () => void): void => {
            const state = useAppStore.getState()
            if (state.mainView === "design") {
              void guardDesignNavigation(action)
            } else {
              action()
            }
          }
          if (value === "product") {
            void openProductRequirementHistory().then((switched) => {
              if (switched) savePreferredMode("product")
            })
          } else if (value === "thread" || value === "harness" || value === "design") {
            leaveDesign(() => {
              if (value === "thread") openConversationMode()
              else useAppStore.getState().setMainView(value)
              savePreferredMode(value)
            })
          }
        }}
      >
        <SelectTrigger
          aria-label="工作模式"
          className="h-9 min-w-0 flex-1 border-0 bg-transparent text-base font-semibold shadow-none focus:ring-0 focus-visible:ring-0"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="min-w-64" viewportClassName="!h-auto">
          <SelectItem value="thread" itemText="对话模式" className="flex-col items-start gap-0.5 py-2 pl-3 pr-9 text-base focus:bg-foreground/5 focus:text-foreground">
            <span className="text-xs font-normal text-muted-foreground">自由对话 · 工具协作 · 日常任务</span>
          </SelectItem>
          <SelectSeparator className="mx-3 my-1.5 bg-border/50" />
          <SelectItem value="harness" itemText="项目模式" className="flex-col items-start gap-0.5 py-2 pl-3 pr-9 text-base focus:bg-foreground/5 focus:text-foreground">
            <span className="text-xs font-normal text-muted-foreground">项目管理 · 功能开发 · 工作流</span>
          </SelectItem>
          <SelectSeparator className="mx-3 my-1.5 bg-border/50" />
          <SelectItem value="product" itemText="产品模式" className="flex-col items-start gap-0.5 py-2 pl-3 pr-9 text-base focus:bg-foreground/5 focus:text-foreground">
            <span className="text-xs font-normal text-muted-foreground">需求草稿 · 规范 PRD · 研发联动</span>
          </SelectItem>
          <SelectSeparator className="mx-3 my-1.5 bg-border/50" />
          <SelectItem value="design" itemText="设计模式" className="flex-col items-start gap-0.5 py-2 pl-3 pr-9 text-base focus:bg-foreground/5 focus:text-foreground">
            <span className="text-xs font-normal text-muted-foreground">网页采集 · 可视化设计 · 原型迭代</span>
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}
