import { useDeferredValue, useEffect, useMemo, useState } from "react"
import { Command, Plus, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { RemoteRequirementList } from "./RemoteRequirementList"
import { RequirementHistoryList } from "./RequirementHistoryList"
import type { RequirementRecord, RequirementUser } from "./requirement-data"
import { useRequirementStore } from "./requirement-store"
import { filterRequirements, type RequirementSourceFilter } from "./requirement-history-filter"
import { REQUIREMENT_SPACE_LIST_QUERY_KEY } from "./requirement-navigation"

const sourceFilters: Array<{ value: RequirementSourceFilter; label: string }> = [
  { value: "local", label: "本地" },
  { value: "remote", label: "远端" },
  { value: "space", label: "需求空间3.0" }
]

function takeSpaceListQuery(): string {
  const query = window.sessionStorage.getItem(REQUIREMENT_SPACE_LIST_QUERY_KEY) || ""
  window.sessionStorage.removeItem(REQUIREMENT_SPACE_LIST_QUERY_KEY)
  return query
}

export function RequirementHistoryView({
  requirements,
  currentUser,
  sourceFilter,
  requirementSpaceLoading,
  requirementSpaceTotal,
  requirementSpacePage,
  activeRequirementId,
  activeLocalRequirementId,
  activeSpaceRequirementId,
  initialLocalPage,
  onActivateRequirement,
  pageSize,
  onPageSizeChange,
  onRequirementSpacePageChange,
  onSourceFilterChange,
  onNew,
  onOpenRequirement,
  onDeleteRequirement,
  onChangeRequirementSystem,
  onCreateRemote,
  onRemoteAction,
  onResetRemote,
  activeRemoteFeatureId,
  onActivateRemoteFeature,
  remotePage,
  onRemotePageChange
}: {
  requirements: RequirementRecord[]
  currentUser: RequirementUser | null
  sourceFilter: RequirementSourceFilter
  requirementSpaceLoading: boolean
  requirementSpaceTotal: number
  requirementSpacePage: number
  activeRequirementId?: string | null
  activeLocalRequirementId: string | null
  activeSpaceRequirementId: string | null
  initialLocalPage: number
  onActivateRequirement: (requirement: RequirementRecord, page: number) => void
  pageSize: number
  onPageSizeChange: (size: number) => void
  onRequirementSpacePageChange: (page: number) => void
  onSourceFilterChange: (filter: RequirementSourceFilter) => void
  onNew: () => void
  onOpenRequirement: (requirement: RequirementRecord) => void
  onDeleteRequirement: (requirement: RequirementRecord) => Promise<void>
  onChangeRequirementSystem: (requirement: RequirementRecord) => void
  onCreateRemote: (feature: import("./RemoteRequirementList").RemoteFeature) => Promise<void>
  onRemoteAction: (
    feature: import("./RemoteRequirementList").RemoteFeature,
    target: "design" | "development"
  ) => Promise<void>
  onResetRemote: (
    feature: import("./RemoteRequirementList").RemoteFeature,
    target: import("./RemoteRequirementList").RemoteResetTarget
  ) => Promise<void>
  activeRemoteFeatureId: string | null
  onActivateRemoteFeature: (id: string) => void
  remotePage: number
  onRemotePageChange: (page: number) => void
}): React.JSX.Element {
  const [initialQuery] = useState(takeSpaceListQuery)
  const [searchInput, setSearchInput] = useState(initialQuery)
  const [query, setQuery] = useState(initialQuery)
  const [mineOnly, setMineOnly] = useState(false)
  const [remoteTotal, setRemoteTotal] = useState(0)
  const deferredQuery = useDeferredValue(query)
  const listSystemFilterId = useRequirementStore((state) => state.listSystemFilterId)
  const systemList = useRequirementStore((state) => state.systemList)
  const requirementSystemOptions = useRequirementStore((state) => state.requirementSystemOptions)
  const setRequirementSystemOptions = useRequirementStore(
    (state) => state.setRequirementSystemOptions
  )

  useEffect(() => {
    const systems = new Map<string, string>()
    for (const requirement of requirements) {
      if (!systems.has(requirement.systemId)) systems.set(requirement.systemId, requirement.system)
    }
    if (![...systems.values()].some((name) => name.toLocaleLowerCase() === "市场w+")) {
      const marketSystem = systemList.find((system) => system.name.toLocaleLowerCase() === "市场w+")
      systems.set(marketSystem?.id ?? "remote:market-w-plus", "市场W+")
    }
    setRequirementSystemOptions(
      Array.from(systems, ([id, name]) => ({ id, name })).sort((a, b) =>
        a.name.localeCompare(b.name, "zh-CN")
      )
    )
  }, [requirements, systemList, setRequirementSystemOptions])

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        document.getElementById("requirement-search")?.focus()
      }
    }
    window.addEventListener("keydown", handleShortcut)
    return () => window.removeEventListener("keydown", handleShortcut)
  }, [])

  const selectedSystemName = requirementSystemOptions.find(
    (system) => system.id === listSystemFilterId
  )?.name
  const remoteEnabled = !listSystemFilterId || selectedSystemName?.toLocaleLowerCase() === "市场w+"
  const visibleRequirements = useMemo(
    () =>
      sourceFilter === "remote"
        ? []
        : filterRequirements(requirements, {
            currentUser,
            mineOnly,
            query: deferredQuery,
            sourceFilter,
            systemId: listSystemFilterId
          }),
    [requirements, currentUser, mineOnly, deferredQuery, sourceFilter, listSystemFilterId]
  )

  return (
    <TooltipProvider delayDuration={180}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-grid-subtle">
        <div className="min-h-0 flex-1 overflow-hidden px-5 py-4 lg:px-7">
          <div className="mx-auto flex h-full min-h-0 w-full max-w-[2200px] flex-col">
            <header className="mb-4 flex flex-wrap items-center gap-3">
              <div className="mr-2 flex items-center gap-2.5">
                <h1 className="text-[16px] font-bold tracking-tight text-foreground">
                  全部需求/特性
                </h1>
                <span className="rounded-md bg-muted px-2 py-1 text-xs font-semibold tabular-nums text-muted-foreground">
                  {sourceFilter === "remote" && !query.trim() && !mineOnly
                    ? remoteTotal
                    : sourceFilter === "space" && !query.trim() && !mineOnly
                      ? requirementSpaceTotal
                      : visibleRequirements.length}
                </span>
              </div>
              <div
                className="flex h-9 items-center rounded-lg bg-background-interactive p-1"
                aria-label="需求来源筛选"
              >
                {sourceFilters.map((filter) => {
                  return (
                    <button
                      key={filter.value}
                      type="button"
                      aria-pressed={sourceFilter === filter.value}
                      onClick={() => onSourceFilterChange(filter.value)}
                      className={cn(
                        "h-7 rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        sourceFilter === filter.value
                          ? "bg-background-elevated text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {filter.label}
                    </button>
                  )
                })}
              </div>
              <div
                className="flex h-9 items-center rounded-lg bg-background-interactive p-1"
                aria-label="需求归属筛选"
              >
                <button
                  type="button"
                  aria-pressed={mineOnly}
                  onClick={() => setMineOnly(true)}
                  className={cn(
                    "h-7 rounded-md px-3 text-xs font-medium",
                    mineOnly
                      ? "bg-background-elevated text-foreground shadow-sm"
                      : "text-muted-foreground"
                  )}
                >
                  我的
                </button>
                <button
                  type="button"
                  aria-pressed={!mineOnly}
                  onClick={() => setMineOnly(false)}
                  className={cn(
                    "h-7 rounded-md px-3 text-xs font-medium",
                    !mineOnly
                      ? "bg-background-elevated text-foreground shadow-sm"
                      : "text-muted-foreground"
                  )}
                >
                  全部
                </button>
              </div>
              <form
                className="relative min-w-[240px] flex-1 xl:max-w-[420px]"
                onSubmit={(event) => {
                  event.preventDefault()
                  setQuery(searchInput)
                }}
              >
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="requirement-search"
                  type="search"
                  value={searchInput}
                  onChange={(event) => {
                    setSearchInput(event.target.value)
                    setQuery(event.target.value)
                  }}
                  placeholder="搜索 系统 / 需求 / 用户"
                  aria-label="搜索系统、需求或用户"
                  className="h-9 rounded-lg border-0 bg-background-interactive pl-9 pr-12 text-xs shadow-none"
                />
                <span className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-0.5 text-[11px] text-muted-foreground">
                  <Command className="size-3" />K
                </span>
              </form>
              {sourceFilter === "local" && (
                <div className="ml-auto flex items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        onClick={onNew}
                        className="h-9 rounded-lg px-3.5 text-xs"
                      >
                        <Plus className="size-4" />
                        新增需求
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      新增/导入需求，快速分析、澄清并拆解。
                    </TooltipContent>
                  </Tooltip>
                </div>
              )}
            </header>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {sourceFilter === "remote" ? (
                <RemoteRequirementList
                  requirements={requirements}
                  pageSize={pageSize}
                  onPageSizeChange={onPageSizeChange}
                  onCreate={onCreateRemote}
                  onAction={onRemoteAction}
                  onReset={onResetRemote}
                  onOpen={onOpenRequirement}
                  query={deferredQuery}
                  mineOnly={mineOnly}
                  currentUser={currentUser}
                  onTotalChange={setRemoteTotal}
                  activeFeatureId={activeRemoteFeatureId}
                  onActivateFeature={onActivateRemoteFeature}
                  page={remotePage}
                  onPageChange={onRemotePageChange}
                  enabled={remoteEnabled}
                  systemId={
                    requirementSystemOptions.find(
                      (system) => system.name.toLocaleLowerCase() === "市场w+"
                    )?.id ?? "remote:market-w-plus"
                  }
                />
              ) : (
                <RequirementHistoryList
                  requirements={requirements}
                  visibleItems={visibleRequirements}
                  currentUser={currentUser}
                  query={deferredQuery}
                  sourceFilter={sourceFilter}
                  loading={sourceFilter === "space" && requirementSpaceLoading}
                  serverTotal={
                    sourceFilter === "space" && !deferredQuery.trim() && !mineOnly
                      ? requirementSpaceTotal
                      : undefined
                  }
                  serverPage={sourceFilter === "space" ? requirementSpacePage : undefined}
                  activeRequirementId={
                    sourceFilter === "space"
                      ? activeSpaceRequirementId || activeRequirementId
                      : activeLocalRequirementId
                  }
                  initialLocalPage={initialLocalPage}
                  onActivate={onActivateRequirement}
                  pageSize={pageSize}
                  onPageSizeChange={onPageSizeChange}
                  onServerPageChange={
                    sourceFilter === "space" ? onRequirementSpacePageChange : undefined
                  }
                  mineOnly={mineOnly}
                  systemId={listSystemFilterId}
                  onCreate={onNew}
                  onOpen={onOpenRequirement}
                  onDelete={onDeleteRequirement}
                  onChangeSystem={onChangeRequirementSystem}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}
