import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, Info, Plus, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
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
  {
    value: "standardized",
    label: "PRD已规范",
    description: "已通过与 Agent 对话澄清需求，并生成规范的 PRD 需求文件。"
  },
  {
    value: "prototype",
    label: "原型已生成/设计中",
    description: "已携带规范 PRD 进入设计模式，创建设计会话并开展原型设计。"
  },
  {
    value: "published",
    label: "已发布到需求空间",
    description: "已将规范 PRD 发布到需求空间 3.0，供后续查看和流转。"
  },
  {
    value: "development",
    label: "已进入开发",
    description: "已从需求进入项目模式，创建或关联开发会话，开始实现需求。"
  }
] as const
type LocalStatus = (typeof localStatuses)[number]["value"]
const spaceStatuses = Object.entries(REQUIREMENT_SPACE_STATUS_LABELS)
  // DEVELOPING is display-only: the Space API does not accept it as a filter.
  .filter(([value]) => value !== "CHECKING_SUCCESS" && value !== "DEVELOPING")
  .map(([value, label]) => ({ value, label }))

function StatusFilterRow({
  options,
  selected,
  onChange,
  label
}: {
  options: ReadonlyArray<{ value: string; label: string; description?: string }>
  selected: string
  onChange: (status: string) => void
  label: string
}): React.JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null)

  return (
    <div className="mb-3 flex shrink-0 items-center gap-2" aria-label={label}>
      <button
        type="button"
        aria-label="向左查看更多状态"
        onClick={() =>
          rowRef.current?.scrollBy({ left: -rowRef.current.clientWidth * 0.8, behavior: "smooth" })
        }
        className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background-elevated"
      >
        <ChevronLeft className="size-4" />
      </button>
      <div ref={rowRef} className="flex min-w-0 flex-1 gap-2 overflow-x-hidden whitespace-nowrap">
        {[{ value: "", label: "全部状态" }, ...options].map(
          ({ value, label: optionLabel, description }) => {
            const button = (
              <button
                type="button"
                aria-pressed={selected === value}
                onClick={() => onChange(value)}
                className={cn(
                  "shrink-0 rounded-full border px-3 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected === value
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background-elevated text-muted-foreground hover:border-primary/50 hover:text-foreground"
                )}
              >
                {optionLabel}
              </button>
            )
            return description ? (
              <Tooltip key={value}>
                <TooltipTrigger asChild>{button}</TooltipTrigger>
                <TooltipContent
                  side="bottom"
                  className="max-w-64 whitespace-normal text-xs leading-relaxed"
                >
                  {description}
                </TooltipContent>
              </Tooltip>
            ) : (
              <div key={value}>{button}</div>
            )
          }
        )}
      </div>
      <button
        type="button"
        aria-label="向右查看更多状态"
        onClick={() =>
          rowRef.current?.scrollBy({ left: rowRef.current.clientWidth * 0.8, behavior: "smooth" })
        }
        className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background-elevated"
      >
        <ChevronRight className="size-4" />
      </button>
    </div>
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
  selectedSpaceStatus,
  onSpaceStatusChange,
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
  selectedSpaceStatus: string
  onSpaceStatusChange: (status: string) => void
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
  const [selectedLocalStatus, setSelectedLocalStatus] = useState<LocalStatus | "">("")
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
    if (sourceFilter !== "local" || !selectedLocalStatus) return filtered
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
      return matches[selectedLocalStatus]
    })
  }, [
    requirements,
    currentUser,
    mineOnly,
    deferredQuery,
    sourceFilter,
    listSystemFilterId,
    selectedLocalStatus,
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
                <div className="flex min-w-0 max-w-full items-center gap-2">
                  {!spaceOrgLocked && (
                    <RequirementSpaceTreeSelect
                      namespaces={spaceNamespaces}
                      organizationTree={spaceOrganizationTree}
                      selectedOrgId={selectedSpaceOrgId}
                      loading={requirementSpaceLoading}
                      onSelect={onSelectSpaceOrgId}
                    />
                  )}
                  <div
                    className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
                    role="note"
                  >
                    <Info className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    <span>此处数据与「精益之星 → 交付规划 → 需求池」一致。</span>
                  </div>
                </div>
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
                <StatusFilterRow
                  key="space"
                  options={spaceStatuses}
                  selected={selectedSpaceStatus}
                  onChange={onSpaceStatusChange}
                  label="需求空间状态筛选"
                />
              ) : (
                <StatusFilterRow
                  key="local"
                  options={localStatuses}
                  selected={selectedLocalStatus}
                  onChange={(status) => setSelectedLocalStatus(status as LocalStatus | "")}
                  label="本地需求状态筛选"
                />
              )}
              {sourceFilter === "space" ? (
                <RequirementSpaceList
                  requirements={requirements}
                  visibleItems={visibleRequirements}
                  currentUser={currentUser}
                  query={deferredQuery}
                  statusFilterKey={selectedSpaceStatus}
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
                  statusFilterKey={selectedLocalStatus}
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
