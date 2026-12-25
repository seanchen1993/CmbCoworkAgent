import { Fragment, useMemo, useState } from "react"
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  EllipsisVertical,
  FilePlus2,
  Loader2,
  MoreHorizontal,
  Pencil,
  Trash2
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import {
  getRequirementPrototypeStatus,
  isRequirementGenerated,
  isRequirementPublished,
  sortRequirementsByTime,
  DEFAULT_REQUIREMENT_TIME_SORT,
  type RequirementRecord,
  type RequirementTimeSort
} from "./requirement-data"
import type { RequirementSourceFilter } from "./requirement-history-filter"
import { RequirementStatusTags } from "./RequirementStatusTags"
import { RequirementListLoading } from "./RequirementListLoading"
import { findRequirementDesignEntry } from "@/lib/requirement-design-entry"
import { useAppStore } from "@/lib/store"
import {
  findRequirementDevelopmentAssociation,
  getRequirementDevelopmentMetadata
} from "@/lib/requirement-development"
import { RequirementSpaceStatusTag } from "./RequirementSpaceStatusTag"
import { systemTagToneClass } from "@/lib/requirement-system-tag-tone"
import { useAllStreamLoadingStates, useThreadStateSummaries } from "@/lib/thread-context"
import { useRequirementProductStore } from "@/lib/requirement-product-store"

const PAGE_SIZE_OPTIONS = [15, 30, 50, 100, 200] as const
export type { RequirementSourceFilter } from "./requirement-history-filter"

function formatTableDate(value?: string): string {
  const date = value?.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T]|$)/)
  return date ? `${date[1]}-${date[2].padStart(2, "0")}-${date[3].padStart(2, "0")}` : value || "—"
}

function SourceTag({
  label,
  hint,
  className
}: {
  label: string
  hint: string
  className: string
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${label}：${hint}`}
          onPointerEnter={() => setOpen(true)}
          onPointerLeave={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          className={cn(
            "mt-0.5 shrink-0 rounded-md px-2 py-0.5 text-[10px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className
          )}
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="center"
        className="w-64 px-3 py-2 text-xs leading-5"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        {hint}
      </PopoverContent>
    </Popover>
  )
}

export function RequirementHistoryList({
  requirements,
  visibleItems,
  query,
  sourceFilter,
  loading,
  errorMessage,
  serverTotal,
  serverPage,
  onServerPageChange,
  pageSize,
  onPageSizeChange,
  activeRequirementId,
  initialLocalPage,
  onLocalPageChange,
  localSort: sort = DEFAULT_REQUIREMENT_TIME_SORT,
  onLocalSortChange,
  onActivate,
  mineOnly,
  systemId,
  statusFilterKey = "",
  onCreate,
  onOpen,
  onDelete,
  onChangeSystem
}: {
  requirements: RequirementRecord[]
  visibleItems: RequirementRecord[]
  query: string
  sourceFilter: RequirementSourceFilter
  loading: boolean
  errorMessage?: string | null
  serverTotal?: number
  serverPage?: number
  onServerPageChange?: (page: number) => void
  pageSize: number
  onPageSizeChange: (size: number) => void
  activeRequirementId?: string | null
  initialLocalPage?: number
  onLocalPageChange?: (page: number) => void
  localSort?: RequirementTimeSort
  onLocalSortChange?: (sort: RequirementTimeSort) => void
  onActivate: (requirement: RequirementRecord, page: number) => void
  mineOnly: boolean
  systemId: string | null
  statusFilterKey?: string
  onCreate: () => void
  onOpen: (requirement: RequirementRecord) => void
  onDelete: (requirement: RequirementRecord) => Promise<void>
  onChangeSystem: (requirement: RequirementRecord) => void
}): React.JSX.Element {
  const requirementRelations = useRequirementProductStore((state) => state.relations.requirements)
  const threads = useAppStore((state) => state.threads)
  const allStreamLoadingStates = useAllStreamLoadingStates()
  const threadStateSummaries = useThreadStateSummaries()
  const loadingThreadIds = useMemo(() => {
    const ids = new Set<string>()
    for (const thread of threads) {
      const threadId = thread.thread_id
      const threadSummary = threadStateSummaries[threadId]
      const isLoading =
        Boolean(allStreamLoadingStates[threadId]) ||
        Boolean(threadSummary?.hasRunningCoordinatorWorker) ||
        Boolean(threadSummary?.workflowRunning) ||
        Boolean(threadSummary?.scheduledTaskLoading)
      if (isLoading) ids.add(threadId)
    }
    return ids
  }, [allStreamLoadingStates, threadStateSummaries, threads])
  const loadingRequirementIds = useMemo(() => {
    const ids = new Set<string>()
    for (const thread of threads) {
      if (!loadingThreadIds.has(thread.thread_id)) continue
      const requirementId = getRequirementDevelopmentMetadata(thread)?.requirementId
      if (requirementId) ids.add(requirementId)
    }
    return ids
  }, [loadingThreadIds, threads])
  const developingRequirementIds = useMemo(() => {
    const ids = new Set<string>()
    for (const thread of threads) {
      const requirementId = getRequirementDevelopmentMetadata(thread)?.requirementId
      if (requirementId) ids.add(requirementId)
    }
    return ids
  }, [threads])
  const filterKey = `${systemId ?? "all"}\u0000${sourceFilter}\u0000${mineOnly}\u0000${query}\u0000${statusFilterKey}`
  const [pageState, setPageState] = useState({ filterKey, page: initialLocalPage ?? 1 })
  const [expanded, setExpanded] = useState({ scope: "", ids: new Set<string>() })
  const [toDelete, setToDelete] = useState<RequirementRecord | null>(null)
  const [toOpen, setToOpen] = useState<RequirementRecord | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const page = pageState.filterKey === filterKey ? pageState.page : 1

  const usesServerPagination = serverPage !== undefined && onServerPageChange !== undefined
  const totalPages = Math.max(
    1,
    Math.ceil(
      (usesServerPagination ? (serverTotal ?? visibleItems.length) : visibleItems.length) / pageSize
    )
  )
  const currentPage = usesServerPagination ? serverPage + 1 : Math.min(page, totalPages)
  const pageNumbers = Array.from(
    new Set(
      [1, totalPages, currentPage - 1, currentPage, currentPage + 1].filter(
        (number) => number >= 1 && number <= totalPages
      )
    )
  ).sort((a, b) => a - b)
  const isSpace = sourceFilter === "space"
  const sortedItems = useMemo(
    () =>
      isSpace || (sort.field === "updatedAt" && sort.direction === "desc")
        ? visibleItems
        : sortRequirementsByTime(visibleItems, sort.field, sort.direction),
    [isSpace, visibleItems, sort]
  )
  const pageItems = usesServerPagination
    ? visibleItems
    : sortedItems.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  const expansionScope = `${filterKey}\u0000${currentPage}\u0000${pageSize}`
  const toggleFunctions = (id: string): void => {
    setExpanded((previous) => {
      const ids = new Set(
        previous.scope === expansionScope
          ? pageItems.filter((item) => previous.ids.has(item.id)).map((item) => item.id)
          : []
      )
      if (ids.has(id)) ids.delete(id)
      else ids.add(id)
      return { scope: expansionScope, ids }
    })
  }
  const localListIsEmpty =
    sourceFilter === "local" &&
    !query.trim() &&
    !mineOnly &&
    !requirements.some(
      (item) => item.origin === "local" && (!systemId || item.systemId === systemId)
    )
  const spaceListIsEmpty =
    sourceFilter === "space" &&
    !query.trim() &&
    !statusFilterKey &&
    !mineOnly &&
    (serverTotal ?? visibleItems.length) === 0
  const confirmDelete = async (): Promise<void> => {
    if (!toDelete) return
    setIsDeleting(true)
    setDeleteError(null)
    try {
      await onDelete(toDelete)
      setToDelete(null)
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "删除需求失败，请重试")
    } finally {
      setIsDeleting(false)
    }
  }
  const changeLocalPage = (nextPage: number): void => {
    setPageState({ filterKey, page: nextPage })
    onLocalPageChange?.(nextPage)
  }
  const renderDateHeader = (field: typeof sort.field, label: string): React.JSX.Element => {
    const active = sort.field === field
    const Icon = active ? (sort.direction === "asc" ? ArrowUp : ArrowDown) : ArrowDownUp
    return (
      <th
        scope="col"
        className="w-28"
        aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}
      >
        <button
          type="button"
          className="inline-flex items-center gap-1 hover:text-primary"
          onClick={() => {
            onLocalSortChange?.({
              field,
              direction: active && sort.direction === "desc" ? "asc" : "desc"
            })
            changeLocalPage(1)
          }}
        >
          {label}
          <Icon
            className={cn("size-3 shrink-0", active ? "text-primary" : "text-muted-foreground")}
            aria-hidden
          />
        </button>
      </th>
    )
  }
  const changePageSize = (value: string): void => {
    const size = Number(value)
    if (!Number.isFinite(size) || size === pageSize) return
    setPageState({ filterKey, page: 1 })
    onLocalPageChange?.(1)
    onPageSizeChange(size)
  }

  return (
    <>
      <section className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
        <div className="min-h-0 flex-1 overflow-auto">
          {loading ? (
            <RequirementListLoading label="正在加载需求空间3.0列表" />
          ) : errorMessage ? (
            <div
              className="flex h-full min-h-[360px] flex-col items-center justify-center px-6 text-center"
              role="alert"
            >
              <div className="flex size-16 items-center justify-center rounded-2xl bg-destructive/10 text-destructive">
                <AlertTriangle className="size-7" strokeWidth={1.7} />
              </div>
              <h2 className="mt-5 text-lg font-semibold text-foreground">无法查看需求空间数据</h2>
              <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
                {errorMessage}
              </p>
            </div>
          ) : pageItems.length ? (
            <div className="max-h-full overflow-auto rounded-lg border border-border bg-background-elevated">
              <table
                aria-label={isSpace ? "需求空间3.0" : "本地PRD需求"}
                className={cn(
                  "w-full table-fixed border-separate border-spacing-0 text-left text-xs",
                  isSpace ? "min-w-[1148px]" : "min-w-[1124px]"
                )}
              >
                <thead className="sticky top-0 z-20 bg-muted text-xs text-foreground [&_th]:border-b [&_th]:border-border [&_th]:px-3 [&_th]:py-2.5 [&_th]:font-medium">
                  <tr>
                    {!isSpace && (
                      <th scope="col" className="w-32">
                        系统
                      </th>
                    )}
                    <th scope="col">需求名称</th>
                    {!isSpace && (
                      <th scope="col" className="w-48">
                        需求描述
                      </th>
                    )}
                    {isSpace && (
                      <>
                        <th scope="col" className="w-16">
                          类型
                        </th>
                        <th scope="col" className="w-16">
                          优先级
                        </th>
                        <th scope="col" className="w-44">
                          负责人
                        </th>
                      </>
                    )}
                    {!isSpace && renderDateHeader("createdAt", "创建时间")}
                    {isSpace ? (
                      <th scope="col" className="w-28">
                        创建时间
                      </th>
                    ) : (
                      renderDateHeader("updatedAt", "更新时间")
                    )}
                    {isSpace && (
                      <th scope="col" className="w-28">
                        需求状态
                      </th>
                    )}
                    {!isSpace && (
                      <th scope="col" className="w-24">
                        规范状态
                      </th>
                    )}
                    <th
                      scope="col"
                      className={cn("w-24", isSpace && "sticky right-24 z-10 border-l bg-muted")}
                    >
                      原型状态
                    </th>
                    {!isSpace && (
                      <th scope="col" className="w-24">
                        发布状态
                      </th>
                    )}
                    <th
                      scope="col"
                      className={cn("w-24", isSpace && "sticky right-0 z-10 bg-muted")}
                    >
                      开发状态
                    </th>
                    {!isSpace && (
                      <th scope="col" className="sticky right-0 w-16 border-l bg-muted text-center">
                        操作
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className="[&_td]:border-b [&_td]:border-border [&_td]:px-3 [&_td]:py-2.5 [&_tr:last-child_td]:border-b-0">
                  {pageItems.map((item) => {
                    const owner = item.owner
                    const systemName = isSpace ? item.digitalProductName?.trim() : item.system
                    const hasLoadingSession =
                      loadingRequirementIds.has(item.id) ||
                      item.threadIds.some((threadId) => loadingThreadIds.has(threadId)) ||
                      item.developmentThreadIds.some((threadId) => loadingThreadIds.has(threadId))
                    const spaceDesign =
                      item.origin === "space" ? findRequirementDesignEntry(item.id) : null
                    const developmentStatus =
                      item.developmentThreadIds.length > 0 ||
                      developingRequirementIds.has(item.id) ||
                      Boolean(findRequirementDevelopmentAssociation(item.id))
                        ? "in-progress"
                        : "not-started"
                    const standardized = item.origin === "space" || isRequirementGenerated(item)
                    const { hasPrototype, hasPrototypeDesignSession } =
                      item.origin === "space"
                        ? {
                            hasPrototype: Boolean(spaceDesign?.htmlFile?.trim()),
                            hasPrototypeDesignSession: Boolean(spaceDesign?.htmlId?.trim())
                          }
                        : getRequirementPrototypeStatus(
                            item,
                            requirementRelations[item.id]?.designSessions
                          )
                    const published = item.origin === "space" || isRequirementPublished(item)
                    const description =
                      item.prdManifest.prd.description ||
                      item.initialDescription ||
                      item.sourceName ||
                      "暂无需求描述"
                    const functionTitles = isSpace ? item.functionTitles : undefined
                    const functionsExpanded =
                      expanded.scope === expansionScope && expanded.ids.has(item.id)
                    return (
                      <Fragment key={item.id}>
                        <tr
                          className={cn(
                            "cursor-pointer bg-background-elevated transition-colors hover:bg-muted/50 focus-within:bg-muted/50",
                            item.id === activeRequirementId && "bg-primary/10"
                          )}
                          onClick={(event) => {
                            if ((event.target as HTMLElement).closest("button, a, input")) return
                            onActivate(item, currentPage)
                            item.workspaceMissing ? setToOpen(item) : onOpen(item)
                          }}
                        >
                          {!isSpace && (
                            <td>
                              <span
                                className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
                                title={systemName}
                              >
                                <span
                                  aria-hidden
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    systemTagToneClass(item.systemId)
                                  )}
                                />
                                <span className="truncate">{systemName}</span>
                              </span>
                            </td>
                          )}
                          <td>
                            <div className="flex min-w-0 items-center gap-1.5">
                              {isSpace &&
                                (functionTitles?.length ? (
                                  <button
                                    type="button"
                                    aria-label={`${functionsExpanded ? "收起" : "展开"} ${item.title} 的功能`}
                                    aria-expanded={functionsExpanded}
                                    onClick={() => toggleFunctions(item.id)}
                                    className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                                  >
                                    {functionsExpanded ? (
                                      <ChevronDown className="size-3.5" />
                                    ) : (
                                      <ChevronRight className="size-3.5" />
                                    )}
                                  </button>
                                ) : (
                                  <span className="size-4 shrink-0" aria-hidden />
                                ))}
                              <button
                                type="button"
                                title={item.title}
                                onClick={() => {
                                  onActivate(item, currentPage)
                                  item.workspaceMissing ? setToOpen(item) : onOpen(item)
                                }}
                                className="min-w-0 truncate text-left text-xs font-medium text-foreground outline-none hover:text-primary focus-visible:rounded focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                {item.title}
                              </button>
                              {isSpace && systemName && (
                                <span
                                  className="max-w-36 shrink-0 truncate rounded border border-sky-500/20 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-700 dark:text-sky-300"
                                  title={systemName}
                                >
                                  {systemName}
                                </span>
                              )}
                              {isSpace && !!item.functionCount && (
                                <span className="shrink-0 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] text-foreground">
                                  功能:{item.functionCount}
                                </span>
                              )}
                              {!isSpace && published && (
                                <SourceTag
                                  label="需求空间3.0"
                                  hint="此本地需求已发布到需求空间3.0。"
                                  className="bg-primary/10 text-primary"
                                />
                              )}
                              {item.workspaceMissing && (
                                <AlertTriangle
                                  className="size-4 shrink-0 text-status-warning"
                                  aria-label="工作目录已删除"
                                />
                              )}
                              {hasLoadingSession && (
                                <span
                                  className="shrink-0 text-status-info"
                                  role="status"
                                  aria-label="需求会话正在运行"
                                  title="需求会话正在运行"
                                >
                                  <Loader2 className="size-4 animate-spin" aria-hidden />
                                </span>
                              )}
                            </div>
                            {!isSpace && requirementRelations[item.id]?.remoteFeatureId && (
                              <div className="mt-1 flex flex-wrap gap-1.5">
                                <SourceTag
                                  label="远端"
                                  hint="此本地需求由远端特性发起，关联需求价值回检平台中的原始特性。"
                                  className="bg-cyan-500/10 text-cyan-700 dark:text-cyan-300"
                                />
                              </div>
                            )}
                          </td>
                          {!isSpace && (
                            <td
                              className="truncate text-xs text-muted-foreground"
                              title={description}
                            >
                              {description}
                            </td>
                          )}
                          {isSpace && (
                            <td className="text-xs text-muted-foreground">
                              {item.requirementType === "TECH"
                                ? "技改"
                                : item.requirementType === "BUSINESS"
                                  ? "业务"
                                  : "其他"}
                            </td>
                          )}
                          {isSpace && (
                            <td
                              className="truncate text-xs text-muted-foreground"
                              title={item.priority}
                            >
                              {item.priority || "—"}
                            </td>
                          )}
                          {isSpace && (
                            <td>
                              <div
                                className="truncate text-xs text-muted-foreground"
                                title={owner ? `${owner.name}/${owner.id}` : "用户信息暂无"}
                              >
                                <span className="truncate">
                                  {owner ? `${owner.name}/${owner.id}` : "用户信息暂无"}
                                </span>
                              </div>
                            </td>
                          )}
                          {!isSpace && (
                            <td
                              className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
                              title={item.createdAt}
                            >
                              {formatTableDate(item.createdAt)}
                            </td>
                          )}
                          <td
                            className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
                            title={item.updatedAt}
                          >
                            {formatTableDate(item.updatedAt || "暂无")}
                          </td>
                          {isSpace && (
                            <td>
                              {item.status ? (
                                <RequirementSpaceStatusTag status={item.status} plain />
                              ) : (
                                "—"
                              )}
                            </td>
                          )}
                          <RequirementStatusTags
                            asTableCells
                            hideStandardizedAndPublished={isSpace}
                            designPageTitles={item.designSource?.pages.map((page) => page.title)}
                            standardized={standardized}
                            hasPrototype={hasPrototype}
                            hasPrototypeDesignSession={hasPrototypeDesignSession}
                            published={published}
                            developmentStatus={developmentStatus}
                          />
                          {!isSpace && (
                            <td className="sticky right-0 z-10 border-l bg-background-elevated text-center">
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-background-interactive hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                                    aria-label={`${item.title} 更多操作`}
                                  >
                                    <EllipsisVertical className="size-4" />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                  align="end"
                                  onClick={(event) => event.stopPropagation()}
                                >
                                  <DropdownMenuItem
                                    disabled={item.readOnly}
                                    onSelect={() => onChangeSystem(item)}
                                  >
                                    <Pencil />
                                    更换系统
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    variant="destructive"
                                    disabled={item.readOnly}
                                    onSelect={() => setToDelete(item)}
                                  >
                                    <Trash2 />
                                    删除
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </td>
                          )}
                        </tr>
                        {functionsExpanded &&
                          functionTitles?.map((title, index) => (
                            <tr key={index} className="bg-muted/20">
                              <td colSpan={8}>
                                <div className="flex min-w-0 items-center gap-2 pl-6 text-xs text-muted-foreground">
                                  <CornerDownRight
                                    className="size-3.5 shrink-0 text-status-warning"
                                    aria-hidden
                                  />
                                  <span className="truncate" title={title}>
                                    {title}
                                  </span>
                                </div>
                              </td>
                            </tr>
                          ))}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : localListIsEmpty ? (
            <div className="flex h-full min-h-[360px] flex-col items-center justify-center px-6 text-center">
              <div className="flex size-16 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                <FilePlus2 className="size-7" strokeWidth={1.7} />
              </div>
              <h2 className="mt-5 text-lg font-semibold tracking-tight text-foreground">
                从第一个需求特性开始
              </h2>
              <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
                归档原始需求，梳理 PRD、原型和功能清单，让后续设计与开发都有清晰的起点。
              </p>
              <Button
                type="button"
                className="mt-6 h-10 rounded-lg px-5 text-sm shadow-none"
                onClick={onCreate}
              >
                <FilePlus2 className="size-4" />
                创建第一个需求特性
              </Button>
            </div>
          ) : (
            <div className="flex min-h-[300px] flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-background-elevated text-sm text-muted-foreground">
              <span className="mb-2 text-2xl">⌕</span>
              {spaceListIsEmpty ? "暂无需求数据" : "没有匹配的需求，试试调整筛选条件"}
            </div>
          )}
        </div>

        <div
          className={cn(
            "shrink-0 flex-wrap items-center justify-end gap-2 pt-4 text-xs text-muted-foreground",
            localListIsEmpty || errorMessage ? "hidden" : "flex"
          )}
        >
          <span className="mr-auto">共 {serverTotal ?? visibleItems.length} 条</span>
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() =>
              usesServerPagination
                ? onServerPageChange(currentPage - 2)
                : changeLocalPage(currentPage - 1)
            }
            className="flex size-8 items-center justify-center rounded-md border border-border bg-background-elevated hover:bg-muted disabled:opacity-40"
            aria-label="上一页"
          >
            <ChevronLeft className="size-4" />
          </button>
          {pageNumbers.map((number, index) => (
            <Fragment key={number}>
              {index > 0 && number - pageNumbers[index - 1] > 1 ? (
                <span className="flex size-8 items-center justify-center" aria-hidden="true">
                  <MoreHorizontal className="size-4" />
                </span>
              ) : null}
              <button
                type="button"
                aria-current={number === currentPage ? "page" : undefined}
                onClick={() =>
                  usesServerPagination ? onServerPageChange(number - 1) : changeLocalPage(number)
                }
                className={cn(
                  "size-8 rounded-md border text-xs font-medium hover:bg-muted",
                  number === currentPage
                    ? "border-primary/30 bg-primary/10 text-primary"
                    : "border-border bg-background-elevated text-muted-foreground"
                )}
              >
                {number}
              </button>
            </Fragment>
          ))}
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() =>
              usesServerPagination
                ? onServerPageChange(currentPage)
                : changeLocalPage(currentPage + 1)
            }
            className="flex size-8 items-center justify-center rounded-md border border-border bg-background-elevated hover:bg-muted disabled:opacity-40"
            aria-label="下一页"
          >
            <ChevronRight className="size-4" />
          </button>
          <Select value={String(pageSize)} onValueChange={changePageSize}>
            <SelectTrigger
              className="ml-1 h-8 w-[104px] rounded-md border-border bg-background-elevated text-xs text-muted-foreground shadow-none hover:bg-muted"
              aria-label="每页条数"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PAGE_SIZE_OPTIONS.map((size) => (
                <SelectItem key={size} value={String(size)}>
                  {size} 条/页
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </section>

      <Dialog
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open && !isDeleting) {
            setToDelete(null)
            setDeleteError(null)
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>确认删除需求</DialogTitle>
            <DialogDescription className="leading-6">
              确定删除「{toDelete?.title ?? ""}」吗？相关需求文件夹也会被删除，且不可恢复。
            </DialogDescription>
          </DialogHeader>
          {deleteError ? (
            <p
              role="alert"
              className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {deleteError}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isDeleting}
              onClick={() => setToDelete(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={isDeleting}
              onClick={() => void confirmDelete()}
            >
              {isDeleting ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Trash2 className="size-4" />
              )}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!toOpen}
        onOpenChange={(open) => {
          if (!open) setToOpen(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>工作目录已删除</DialogTitle>
            <DialogDescription>
              该需求的工作目录已被删除，相关内容可能不可用。是否继续打开需求沟通？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setToOpen(null)}>
              取消
            </Button>
            <Button
              onClick={() => {
                if (toOpen) onOpen(toOpen)
                setToOpen(null)
              }}
            >
              继续打开
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
