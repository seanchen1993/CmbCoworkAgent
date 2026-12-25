import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { openConversationMode } from "@/lib/conversation-mode-navigation"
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
          if (value === "thread") leaveDesign(openConversationMode)
          else if (value === "harness") leaveDesign(() => useAppStore.getState().setMainView("harness"))
          else if (value === "product") void openProductRequirementHistory()
          else leaveDesign(() => useAppStore.getState().setMainView("design"))
        }}
      >
        <SelectTrigger
          aria-label="工作模式"
          className="h-9 min-w-0 flex-1 border-0 bg-transparent text-base font-semibold shadow-none focus:ring-0 focus-visible:ring-0"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="text-base" viewportClassName="!h-auto">
          <SelectItem value="thread" className="text-base">对话模式</SelectItem>
          <SelectItem value="harness" className="text-base">项目模式</SelectItem>
          <SelectItem value="product" className="text-base">产品模式</SelectItem>
          <SelectItem value="design" className="text-base">设计模式</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}
