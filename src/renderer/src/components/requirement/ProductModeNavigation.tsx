import { cn } from "@/lib/utils"
import { ArrowUpRight, BookOpen, Check, ChevronDown, Search, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { DesignTitlebarControls } from "@/components/design/DesignTitlebarControls"
import { useRequirementStore } from "./requirement-store"
import {
  REQUIREMENT_PERSONA_SELECT_EVENT,
  REQUIREMENT_QUICK_START_EVENT
} from "./RequirementQuickStartDialog"
import {
  readStoredRequirementPersona,
  REQUIREMENT_PERSONA_CHANGED_EVENT
} from "./requirement-persona"

const REQUIREMENT_GUIDE_URL = import.meta.env.VITE_REQUIREMENT_GUIDE_URL?.trim()

export function ProductModeNavigation({
  activeTab,
  onTabChange
}: {
  activeTab: "requirements" | "design"
  onTabChange: (tab: "requirements" | "design") => void
}): React.JSX.Element {
  const listSystemFilterId = useRequirementStore((state) => state.listSystemFilterId)
  const showSystemSelect = useRequirementStore((state) => state.listSourceFilter === "local")
  const requirementSystemOptions = useRequirementStore((state) => state.requirementSystemOptions)
  const setListSystemFilterId = useRequirementStore((state) => state.setListSystemFilterId)
  const [systemSelectOpen, setSystemSelectOpen] = useState(false)
  const [systemQuery, setSystemQuery] = useState("")
  const [persona, setPersona] = useState(readStoredRequirementPersona)

  useEffect(() => {
    const updateWelcome = (): void => {
      setPersona(readStoredRequirementPersona())
    }
    window.addEventListener(REQUIREMENT_PERSONA_CHANGED_EVENT, updateWelcome)
    return () => window.removeEventListener(REQUIREMENT_PERSONA_CHANGED_EVENT, updateWelcome)
  }, [])

  useEffect(() => {
    if (activeTab === "requirements") setListSystemFilterId(null)
  }, [activeTab, setListSystemFilterId])

  useEffect(
    () =>
      useRequirementStore.subscribe((state, previous) => {
        if (previous.listSourceFilter !== "local" || state.listSourceFilter === "local") return
        setSystemSelectOpen(false)
        setSystemQuery("")
      }),
    []
  )

  const selectedSystemName =
    requirementSystemOptions.find((system) => system.id === listSystemFilterId)?.name ?? "全部系统"
  const normalizedSystemQuery = systemQuery.trim().toLocaleLowerCase()
  const filteredSystemOptions = requirementSystemOptions.filter((system) =>
    system.name.toLocaleLowerCase().includes(normalizedSystemQuery)
  )

  const selectSystem = (systemId: string | null): void => {
    setListSystemFilterId(systemId)
    setSystemSelectOpen(false)
    setSystemQuery("")
  }

  return (
    <div data-testid="product-mode-navigation" className={cn("flex shrink-0 items-center gap-2 px-5 lg:px-7", activeTab === "design" ? "h-11 border-b" : "flex-wrap pt-3")}>
      <div className="flex h-8 items-stretch gap-5 border-b border-border/70">
        {[
          { value: "requirements" as const, label: "需求特性" },
          { value: "design" as const, label: "原型设计" }
        ].map((tab) => (
          <button
            key={tab.value}
            type="button"
            aria-pressed={activeTab === tab.value}
            onClick={() => onTabChange(tab.value)}
            className={cn(
              "relative -mb-px flex h-8 items-center border-b-2 px-0.5 text-xs font-semibold transition-colors",
              activeTab === tab.value
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activeTab === "design" && <DesignTitlebarControls className="ml-3" />}
      {activeTab === "requirements" && showSystemSelect && (
        <Popover
          open={systemSelectOpen}
          onOpenChange={(open) => {
            setSystemSelectOpen(open)
            if (!open) setSystemQuery("")
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              role="combobox"
              aria-expanded={systemSelectOpen}
              aria-controls="requirement-system-options"
              aria-label="需求列表系统筛选"
              className="ml-4 flex h-8 min-w-[116px] items-center justify-between gap-2 rounded-md border border-border bg-background-elevated px-2.5 text-xs font-medium shadow-none transition-colors hover:border-primary focus:border-primary focus:outline-none"
            >
              <span className="max-w-[180px] truncate">{selectedSystemName}</span>
              <ChevronDown className="size-3.5 shrink-0 opacity-50" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-[240px] p-1.5">
            <div className="relative mb-1.5">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                autoFocus
                type="search"
                value={systemQuery}
                onChange={(event) => setSystemQuery(event.target.value)}
                placeholder="搜索系统"
                aria-label="搜索需求系统"
                className="h-8 w-full rounded-md border bg-background pl-8 pr-2 text-xs outline-none focus:border-primary"
              />
            </div>
            <div
              id="requirement-system-options"
              role="listbox"
              className="max-h-64 overflow-y-auto"
            >
              {!normalizedSystemQuery && (
                <SystemOption
                  label="全部系统"
                  selected={listSystemFilterId === null}
                  onSelect={() => selectSystem(null)}
                />
              )}
              {filteredSystemOptions.map((system) => (
                <SystemOption
                  key={system.id}
                  label={system.name}
                  selected={listSystemFilterId === system.id}
                  onSelect={() => selectSystem(system.id)}
                />
              ))}
              {filteredSystemOptions.length === 0 && normalizedSystemQuery && (
                <div className="px-2 py-4 text-center text-xs text-muted-foreground">
                  没有匹配的系统
                </div>
              )}
            </div>
          </PopoverContent>
        </Popover>
      )}
      {activeTab === "requirements" ? (
        <div className="ml-auto flex items-center gap-3">
          {persona ? (
            <span className="text-xs font-medium text-muted-foreground">
              欢迎你，
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event(REQUIREMENT_PERSONA_SELECT_EVENT))}
                className="font-semibold text-primary underline underline-offset-2 hover:text-primary/80 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="切换角色"
              >
                {persona === "development"
                  ? "developer"
                  : persona === "design"
                    ? "UI设计师"
                    : "业务老师"}
              </button>
              ～
            </span>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => window.dispatchEvent(new Event(REQUIREMENT_QUICK_START_EVENT))}
            className="group h-8 rounded-lg border-primary/30 bg-primary/5 px-3.5 text-xs text-primary shadow-sm hover:border-primary hover:bg-primary/10 hover:text-primary"
          >
            <Sparkles className="requirement-quick-start-icon size-3.5" />
            快速开始一个新任务
          </Button>
          {REQUIREMENT_GUIDE_URL ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void window.electron.openExternal(REQUIREMENT_GUIDE_URL)}
              className="group h-8 gap-1.5 rounded-lg border-amber-300/60 bg-gradient-to-r from-amber-50 to-orange-50/70 px-2.5 text-xs font-medium text-amber-900 shadow-sm transition-all hover:border-amber-400 hover:from-amber-100 hover:to-orange-100 hover:text-amber-950 hover:shadow-md dark:border-amber-500/30 dark:from-amber-500/10 dark:to-orange-500/10 dark:text-amber-200 dark:hover:border-amber-400/50 dark:hover:from-amber-500/20 dark:hover:to-orange-500/20"
            >
              <span className="flex size-5 items-center justify-center rounded-md bg-amber-200/70 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200">
                <BookOpen className="size-3" />
              </span>
              操作指引与案例
              <ArrowUpRight className="size-3 text-amber-600/70 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 dark:text-amber-300/70" />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
function SystemOption({
  label,
  selected,
  onSelect
}: {
  label: string
  selected: boolean
  onSelect: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs outline-none hover:bg-accent focus:bg-accent"
    >
      <span className="truncate">{label}</span>
      {selected ? <Check className="size-3.5 shrink-0" /> : null}
    </button>
  )
}

import { useEffect, useState } from "react"
