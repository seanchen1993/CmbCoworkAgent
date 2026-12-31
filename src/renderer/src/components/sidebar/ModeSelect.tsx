import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ChevronDown } from "lucide-react"
import { memo } from "react"
import { guardDesignNavigation } from "@/components/design/use-design-workspace-controller"
import { openProductRequirementHistory } from "@/components/requirement/useProductModeController"
import { openConversationMode } from "@/lib/conversation-mode-navigation"
import { useAppStore } from "@/lib/store"

type Mode = "thread" | "harness" | "product" | "design"

export const ModeSelect = memo(function ModeSelect(): React.JSX.Element {
  const mainView = useAppStore(state => state.mainView)
  const selectedMode: Mode = mainView === "harness" || mainView === "product" || mainView === "design" ? mainView : "thread"
  const selectMode = (mode: Mode): void => {
    if (mode === "product") { void openProductRequirementHistory(); return }
    const action = (): void => {
      if (mode === "thread") openConversationMode()
      else useAppStore.getState().setMainView(mode)
    }
    if (mainView === "design") void guardDesignNavigation(action)
    else action()
  }

  return (
    <Select value={selectedMode} onValueChange={(value) => selectMode(value as Mode)}>
      <SelectTrigger
        aria-label="工作模式"
        className="h-10 w-full cursor-pointer justify-start rounded-xl border-transparent bg-transparent px-3 text-base font-semibold shadow-none hover:bg-muted/40 focus:ring-1 [&>span]:!flex [&>svg]:hidden"
      >
        <span className="min-w-0 items-center gap-1.5">
          <SelectValue />
          <ChevronDown size={16} strokeWidth={1.8} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        </span>
      </SelectTrigger>
      <SelectContent className="min-w-[var(--radix-select-trigger-width)] rounded-2xl border-border/80 p-1 shadow-none" viewportClassName="!h-auto">
        <SelectItem value="thread" itemText="对话模式" className="group block rounded-xl py-2.5 pl-3 pr-9 font-medium">
          <span className="mt-0.5 block text-xs font-normal text-muted-foreground group-data-[highlighted]:text-accent-foreground/80">自由对话与探索</span>
        </SelectItem>
        <SelectItem value="harness" itemText="项目模式" className="group block rounded-xl py-2.5 pl-3 pr-9 font-medium">
          <span className="mt-0.5 block text-xs font-normal text-muted-foreground group-data-[highlighted]:text-accent-foreground/80">构建、调试和发布</span>
        </SelectItem>
        <SelectItem value="product" itemText="产品模式" className="group block rounded-xl py-2.5 pl-3 pr-9 font-medium">
          <span className="mt-0.5 block text-xs font-normal text-muted-foreground group-data-[highlighted]:text-accent-foreground/80">整理需求与设计</span>
        </SelectItem>
        <SelectItem value="design" itemText="设计模式" className="group block rounded-xl py-2.5 pl-3 pr-9 font-medium">
          <span className="mt-0.5 block text-xs font-normal text-muted-foreground">可视化设计与原型迭代</span>
        </SelectItem>
      </SelectContent>
    </Select>
  )
})
