import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, Info, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import type { KanbanTroopNode } from "@/api/leanstar-requirements"
import { RequirementHistoryList } from "./RequirementHistoryList"
import { RequirementSpaceList } from "./RequirementSpaceList"
import { RequirementSpaceTreeSelect } from "./RequirementSpaceTreeSelect"
import {
  getRequirementPrototypeStatus,
  isRequirementGenerated,
  isRequirementPublished,
  type RequirementRecord,
  type RequirementTimeSort,
  type RequirementUser
} from "./requirement-data"
import {
  findRequirementDevelopmentAssociation,
  getRequirementDevelopmentMetadata
} from "@/lib/requirement-development"
import { useAppStore } from "@/lib/store"
import { useRequirementProductStore } from "@/lib/requirement-product-store"
import { useRequirementStore } from "./requirement-store"
import { filterRequirements, type RequirementSourceFilter } from "./requirement-history-filter"
import { REQUIREMENT_SPACE_LIST_QUERY_KEY } from "./requirement-navigation"
import {
  REQUIREMENT_SPACE_STATUS_GROUPS,
  REQUIREMENT_SPACE_STATUS_LABELS
} from "./requirement-space-status-labels"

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
const spaceStatuses = REQUIREMENT_SPACE_STATUS_GROUPS.map(({ value, label, statuses }) => ({
  value,
  label,
  description: statuses.map((status) => REQUIREMENT_SPACE_STATUS_LABELS[status]).join("、")
}))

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
  const statusListRef = useRef<HTMLDivElement>(null)
  const moveStatusPage = (direction: -1 | 1): void => {
    const list = statusListRef.current
    if (list) list.scrollBy({ left: direction * list.clientWidth, behavior: "smooth" })
  }
  return (
    <div className="flex min-w-[180px] flex-1 items-center gap-1" aria-label={label}>
      <button type="button" aria-label="上一组状态" onClick={() => moveStatusPage(-1)}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground">
        <ChevronLeft className="size-4" />
      </button>
      <div ref={statusListRef} className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto scrollbar-hide whitespace-nowrap py-1">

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
      <button type="button" aria-label="下一组状态" onClick={() => moveStatusPage(1)}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground">
        <ChevronRight className="size-4" />
      </button>
    </div>
  )
}

function RequirementSystemFilter(): React.JSX.Element {
  const listSystemFilterId = useRequirementStore((state) => state.listSystemFilterId)
  const requirementSystemOptions = useRequirementStore((state) => state.requirementSystemOptions)
  const setListSystemFilterId = useRequirementStore((state) => state.setListSystemFilterId)
  const [systemSelectOpen, setSystemSelectOpen] = useState(false)
  const [systemQuery, setSystemQuery] = useState("")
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
          className="flex h-9 min-w-[116px] items-center justify-between gap-2 rounded-md border border-border bg-background-elevated px-2.5 text-xs font-medium shadow-none transition-colors hover:border-primary focus:border-primary focus:outline-none"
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
  localSort,
  onLocalSortChange,
  onActivateRequirement,
  pageSize,
  onPageSizeChange,
  onRequirementSpacePageChange,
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
  localSort: RequirementTimeSort
  onLocalSortChange: (sort: RequirementTimeSort) => void
  onActivateRequirement: (requirement: RequirementRecord, page: number) => void
  pageSize: number
  onPageSizeChange: (size: number) => void
  onRequirementSpacePageChange: (page: number) => void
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
  const requirementRelations = useRequirementProductStore((state) => state.relations.requirements)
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

  const historyRequirements = useMemo(() => sourceFilter === "local"
    ? requirements.filter(item => item.creationEntry !== "draft") : requirements, [requirements, sourceFilter])
  const visibleRequirements = useMemo(() => {
    const filtered = filterRequirements(historyRequirements, {
      currentUser,
      mineOnly: false,
      query: sourceFilter === "space" ? "" : deferredQuery,
      sourceFilter,
      systemId: listSystemFilterId
    })
    if (sourceFilter !== "local" || !selectedLocalStatus) return filtered
    return filtered.filter((item) => {
      const { hasPrototype, hasPrototypeDesignSession } = getRequirementPrototypeStatus(
        item, requirementRelations[item.id]?.designSessions
      )
      const matches: Record<LocalStatus, boolean> = {
        standardized: isRequirementGenerated(item),
        prototype: hasPrototype || hasPrototypeDesignSession,
        published: isRequirementPublished(item),
        development:
          item.developmentThreadIds.length > 0 ||
          developingRequirementIds.has(item.id) ||
          Boolean(findRequirementDevelopmentAssociation(item.id))
      }
      return matches[selectedLocalStatus]
    })
  }, [
    historyRequirements,
    currentUser,
    deferredQuery,
    sourceFilter,
    listSystemFilterId,
    selectedLocalStatus,
    developingRequirementIds,
    requirementRelations
  ])

  return (
    <TooltipProvider delayDuration={180}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-grid-subtle">
        <div className="min-h-0 flex-1 overflow-hidden px-3 py-3 lg:px-4">
          <div className="mx-auto flex h-full min-h-0 w-full max-w-[2200px] flex-col">
            <header className="mb-2 flex flex-wrap items-center gap-3">
              {sourceFilter === "space" && <div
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
              </div>}
              {sourceFilter === "local" && <RequirementSystemFilter />}
              <form
                className="relative w-[260px] max-w-full shrink-0"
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
                  className="h-9 rounded-lg border border-border bg-white pl-9 pr-12 text-xs shadow-none dark:bg-background-interactive"
                />
                {!(sourceFilter === "space" && mineOnly) && (
                  <span className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-0.5 text-[11px] text-muted-foreground">
                    Enter
                  </span>
                )}
              </form>
              {sourceFilter === "space" && !spaceOrgLocked && (
                <RequirementSpaceTreeSelect
                  namespaces={spaceNamespaces}
                  organizationTree={spaceOrganizationTree}
                  selectedOrgId={selectedSpaceOrgId}
                  loading={requirementSpaceLoading}
                  onSelect={onSelectSpaceOrgId}
                />
              )}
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
            </header>
            {sourceFilter === "space" && (
              <div className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Info className="size-3.5 shrink-0" aria-hidden />
                此处数据与「精益之星 → 交付规划 → 需求池」一致。
              </div>
            )}
            {sourceFilter === "local" && (
              <div className="mb-2 flex items-center gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
                  <Info className="size-4 shrink-0" aria-hidden />
                  <span>此处仅展示从本页面创建的 PRD 需求，草稿需求（含已规范）请在左侧「需求会话 → 草稿创建」中查看。</span>
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        onClick={onNew}
                        className="h-9 gap-2.5 rounded-full px-4 text-[13px] font-semibold shadow-sm"
                      >
                        已有草稿，去生成规范PRD需求
                        <ArrowRight className="size-4 motion-safe:animate-[harness-phase-arrow_1.8s_ease-in-out_infinite]" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      导入需求材料，分析澄清并生成规范 PRD。
                    </TooltipContent>
                  </Tooltip>
                </div>
              </div>
            )}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {sourceFilter === "space" ? (
                <RequirementSpaceList
                  requirements={requirements}
                  visibleItems={visibleRequirements}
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
                  requirements={historyRequirements}
                  visibleItems={visibleRequirements}
                  query={deferredQuery}
                  sourceFilter={sourceFilter}
                  loading={false}
                  activeRequirementId={activeLocalRequirementId}
                  initialLocalPage={localPage}
                  onLocalPageChange={setLocalPage}
                  localSort={localSort}
                  onLocalSortChange={onLocalSortChange}
                  onActivate={onActivateRequirement}
                  pageSize={pageSize}
                  onPageSizeChange={onPageSizeChange}
                  mineOnly={false}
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
