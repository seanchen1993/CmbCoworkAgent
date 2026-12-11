import { useDeferredValue, useEffect, useMemo, useState } from "react"
import { Check, ChevronDown, Plus, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import type { KanbanTroopNode } from "@/api/leanstar-requirements"
import { RequirementHistoryList } from "./RequirementHistoryList"
import { RequirementSpaceList } from "./RequirementSpaceList"
import { RequirementSpaceTreeSelect } from "./RequirementSpaceTreeSelect"
import {
  isRequirementGenerated,
  isRequirementPublished,
  type RequirementRecord,
  type RequirementUser
} from "./requirement-data"
import {
  findRequirementDevelopmentAssociation,
  getRequirementDevelopmentMetadata
} from "@/lib/requirement-development"
import { useAppStore } from "@/lib/store"
import { useRequirementStore } from "./requirement-store"
import { filterRequirements, type RequirementSourceFilter } from "./requirement-history-filter"
import { REQUIREMENT_SPACE_LIST_QUERY_KEY } from "./requirement-navigation"
import { REQUIREMENT_SPACE_STATUS_LABELS } from "./requirement-space-status-labels"

const sourceFilters: Array<{ value: RequirementSourceFilter; label: string }> = [
  { value: "local", label: "本地" },
  { value: "space", label: "需求空间3.0" }
]
const localStatuses = [
  { value: "standardized", label: "PRD已规范" },
  { value: "prototype", label: "原型已生成/设计中" },
  { value: "published", label: "已发布到需求空间" },
  { value: "development", label: "已进入开发" }
] as const
type LocalStatus = (typeof localStatuses)[number]["value"]
const allLocalStatuses: LocalStatus[] = localStatuses.map(({ value }) => value)
const spaceStatuses = Object.entries(REQUIREMENT_SPACE_STATUS_LABELS)
  .filter(([value]) => value !== "CHECKING_SUCCESS")
  .map(([value, label]) => ({ value, label }))

function StatusSelect({
  options,
  selected,
  allSelected,
  onChange,
  onSelectAll,
  onConfirm,
  triggerLabel
}: {
  options: ReadonlyArray<{ value: string; label: string }>
  selected: string[]
  allSelected: boolean
  onChange: (statuses: string[]) => void
  onSelectAll?: () => void
  onConfirm?: () => void
  triggerLabel?: string
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="h-9 gap-2 rounded-lg bg-background-elevated text-xs hover:bg-background-elevated"
        >
          状态：{triggerLabel ?? (allSelected ? "全部" : `${selected.length}项`)}
          <ChevronDown className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-52 bg-background-elevated p-1">
        <div className="max-h-64 overflow-y-auto">
          {onSelectAll && (
            <button
              type="button"
              aria-pressed={allSelected}
              className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
              onClick={onSelectAll}
            >
              全部
              {allSelected && <Check className="size-3.5 shrink-0 text-primary" />}
            </button>
          )}
          {options.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={selected.includes(value)}
              className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
              onClick={() =>
                onChange(
                  selected.includes(value)
                    ? selected.filter((status) => status !== value)
                    : [...selected, value]
                )
              }
            >
              {label}
              {selected.includes(value) && <Check className="size-3.5 shrink-0 text-primary" />}
            </button>
          ))}
        </div>
        {onConfirm && (
          <div className="border-t border-border p-1 pt-2">
            <Button
              type="button"
              size="sm"
              className="w-full text-xs"
              onClick={() => {
                onConfirm()
                setOpen(false)
              }}
            >
              确定
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

function takeSpaceListQuery(): string {
  const query = window.sessionStorage.getItem(REQUIREMENT_SPACE_LIST_QUERY_KEY) || ""
  window.sessionStorage.removeItem(REQUIREMENT_SPACE_LIST_QUERY_KEY)
  return query
}

export function RequirementHistoryView({
  requirements,
  currentUser,
  mineOnly,
  onMineOnlyChange,
  sourceFilter,
  requirementSpaceLoading,
  requirementSpaceError,
  onSearchQueryChange,
  selectedSpaceStatuses,
  onSpaceStatusesChange,
  spaceOrgLocked,
  spaceNamespaces,
  spaceOrganizationTree,
  selectedSpaceOrgId,
  onSelectSpaceOrgId,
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
  onChangeRequirementSystem
}: {
  requirements: RequirementRecord[]
  currentUser: RequirementUser | null
  mineOnly: boolean
  onMineOnlyChange: (mineOnly: boolean) => void
  sourceFilter: RequirementSourceFilter
  requirementSpaceLoading: boolean
  requirementSpaceError: string | null
  onSearchQueryChange: (keywords: string) => void
  selectedSpaceStatuses: string[]
  onSpaceStatusesChange: (statuses: string[]) => void
  spaceOrgLocked: boolean
  spaceNamespaces: KanbanTroopNode[]
  spaceOrganizationTree: KanbanTroopNode[]
  selectedSpaceOrgId: string
  onSelectSpaceOrgId: (id: string) => void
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
  onCreateRemote: (feature: import("./remote-feature").RemoteFeature) => Promise<void>
  onRemoteAction: (
    feature: import("./remote-feature").RemoteFeature,
    target: "design" | "development"
  ) => Promise<void>
  onResetRemote: (
    feature: import("./remote-feature").RemoteFeature,
    target: import("./remote-feature").RemoteResetTarget
  ) => Promise<void>
  activeRemoteFeatureId: string | null
  onActivateRemoteFeature: (id: string) => void
  remotePage: number
  onRemotePageChange: (page: number) => void
}): React.JSX.Element {
  const [initialQuery] = useState(takeSpaceListQuery)
  const [searchInput, setSearchInput] = useState(initialQuery)
  const [query, setQuery] = useState(initialQuery)
  const [localPage, setLocalPage] = useState(initialLocalPage)
  const [selectedStatuses, setSelectedStatuses] = useState<LocalStatus[]>(allLocalStatuses)
  const [draftSpaceStatuses, setDraftSpaceStatuses] = useState<string[]>(selectedSpaceStatuses)
  const threads = useAppStore((state) => state.threads)
  const developingRequirementIds = useMemo(
    () =>
      new Set(
        threads
          .map((thread) => getRequirementDevelopmentMetadata(thread)?.requirementId)
          .filter(Boolean)
      ),
    [threads]
  )
  const currentUserId = currentUser?.id === "current-user" ? "" : (currentUser?.id ?? "")
  const deferredQuery = useDeferredValue(query)
  const listSystemFilterId = useRequirementStore((state) => state.listSystemFilterId)
  const systemList = useRequirementStore((state) => state.systemList)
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

  const visibleRequirements = useMemo(() => {
    const filtered = filterRequirements(requirements, {
      currentUser,
      mineOnly: sourceFilter === "space" ? false : mineOnly,
      query: sourceFilter === "space" ? "" : deferredQuery,
      sourceFilter,
      systemId: listSystemFilterId
    })
    if (sourceFilter !== "local" || selectedStatuses.length === allLocalStatuses.length)
      return filtered
    return filtered.filter((item) => {
      const matches: Record<LocalStatus, boolean> = {
        standardized: isRequirementGenerated(item),
        prototype:
          Boolean(item.prdManifest.prd.htmlFile?.trim() || item.prdManifest.prd.htmlId?.trim()) ||
          item.prdManifest.functions.some((entry) =>
            Boolean(entry.htmlFile?.trim() || entry.htmlId?.trim())
          ),
        published: isRequirementPublished(item),
        development:
          item.developmentThreadIds.length > 0 ||
          developingRequirementIds.has(item.id) ||
          Boolean(findRequirementDevelopmentAssociation(item.id))
      }
      return selectedStatuses.some((status) => matches[status])
    })
  }, [
    requirements,
    currentUser,
    mineOnly,
    deferredQuery,
    sourceFilter,
    listSystemFilterId,
    selectedStatuses,
    developingRequirementIds
  ])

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
                  {sourceFilter === "space" ? requirementSpaceTotal : visibleRequirements.length}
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
                  onClick={() => onMineOnlyChange(true)}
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
                  onClick={() => onMineOnlyChange(false)}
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
                  onSearchQueryChange(searchInput.trim())
                }}
              >
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="requirement-search"
                  type="search"
                  value={sourceFilter === "space" && mineOnly ? currentUserId : searchInput}
                  disabled={sourceFilter === "space" && mineOnly}
                  onChange={(event) => {
                    setSearchInput(event.target.value)
                  }}
                  placeholder="输入关键词后按 Enter 搜索"
                  aria-label="输入关键词后按 Enter 搜索系统、需求或用户"
                  className="h-9 rounded-lg border-0 bg-background-interactive pl-9 pr-12 text-xs shadow-none"
                />
                {!(sourceFilter === "space" && mineOnly) && (
                  <span className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-0.5 text-[11px] text-muted-foreground">
                    Enter
                  </span>
                )}
              </form>
              {sourceFilter === "space" && (
                <StatusSelect
                  options={spaceStatuses}
                  selected={draftSpaceStatuses}
                  allSelected={draftSpaceStatuses.length === 0}
                  onChange={setDraftSpaceStatuses}
                  onSelectAll={() => setDraftSpaceStatuses([])}
                  triggerLabel={
                    selectedSpaceStatuses.length ? `${selectedSpaceStatuses.length}项` : "全部"
                  }
                  onConfirm={() => {
                    setQuery(searchInput)
                    onSearchQueryChange(searchInput.trim())
                    onSpaceStatusesChange(draftSpaceStatuses)
                  }}
                />
              )}
              {sourceFilter === "space" && !spaceOrgLocked && (
                <RequirementSpaceTreeSelect
                  namespaces={spaceNamespaces}
                  organizationTree={spaceOrganizationTree}
                  selectedOrgId={selectedSpaceOrgId}
                  loading={requirementSpaceLoading}
                  onSelect={onSelectSpaceOrgId}
                />
              )}
              {sourceFilter === "local" && (
                <StatusSelect
                  options={localStatuses}
                  selected={selectedStatuses}
                  allSelected={selectedStatuses.length === allLocalStatuses.length}
                  onChange={(statuses) => setSelectedStatuses(statuses as LocalStatus[])}
                />
              )}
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
              {sourceFilter === "space" ? (
                <RequirementSpaceList
                  requirements={requirements}
                  visibleItems={visibleRequirements}
                  currentUser={currentUser}
                  query={deferredQuery}
                  loading={requirementSpaceLoading}
                  errorMessage={requirementSpaceError}
                  total={requirementSpaceTotal}
                  page={requirementSpacePage}
                  activeRequirementId={activeSpaceRequirementId || activeRequirementId}
                  onActivate={onActivateRequirement}
                  pageSize={pageSize}
                  onPageSizeChange={onPageSizeChange}
                  onPageChange={onRequirementSpacePageChange}
                  mineOnly={mineOnly}
                  onCreate={onNew}
                  onOpen={onOpenRequirement}
                  onDelete={onDeleteRequirement}
                  onChangeSystem={onChangeRequirementSystem}
                />
              ) : (
                <RequirementHistoryList
                  requirements={requirements}
                  visibleItems={visibleRequirements}
                  currentUser={currentUser}
                  query={deferredQuery}
                  sourceFilter={sourceFilter}
                  loading={false}
                  activeRequirementId={activeLocalRequirementId}
                  initialLocalPage={localPage}
                  onLocalPageChange={setLocalPage}
                  onActivate={onActivateRequirement}
                  pageSize={pageSize}
                  onPageSizeChange={onPageSizeChange}
                  mineOnly={mineOnly}
                  systemId={listSystemFilterId}
                  statusFilterKey={selectedStatuses.join(",")}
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
