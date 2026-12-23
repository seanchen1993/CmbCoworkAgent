import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { openConversationMode } from "@/lib/conversation-mode-navigation"
import { useAppStore } from "@/lib/store"
import { openProductRequirementHistory } from "@/components/requirement/useProductModeController"

export function ModeSelect(): React.JSX.Element {
  const mainView = useAppStore((state) => state.mainView)
  const mode = mainView === "harness" ? "harness" : mainView === "design" ? "design" : "thread"
  return (
    <div className="flex items-center gap-1 px-2 py-1">
      <Select
        value={mode}
        onValueChange={(value) => {
          if (value === "thread") openConversationMode()
          else if (value === "harness") useAppStore.getState().setMainView("harness")
          else openProductRequirementHistory()
        }}
      >
        <SelectTrigger
          aria-label="工作模式"
          className="h-9 min-w-0 flex-1 border-0 bg-transparent text-sm font-semibold shadow-none"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent viewportClassName="!h-auto">
          <SelectItem value="thread">对话模式</SelectItem>
          <SelectItem value="harness">项目模式</SelectItem>
          <SelectItem value="design">产品模式</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}
