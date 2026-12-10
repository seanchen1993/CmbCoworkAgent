import { Fragment, useMemo, useState } from "react"
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  EllipsisVertical,
  FilePlus2,
  Loader2,
  MoreHorizontal,
  Pencil,
  Trash2
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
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
  isRequirementGenerated,
  isRequirementPublished,
  type RequirementRecord,
  type RequirementUser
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

function initials(value: string): string {
  return (value.trim().slice(0, 1) || "需").toUpperCase()
}

const AVATAR_TONE_CLASSES = [
  "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300",
  "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
  "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300",
  "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
  "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300",
  "bg-cyan-100 text-cyan-700 dark:bg-cyan-500/20 dark:text-cyan-300",
  "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300",
  "bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-500/20 dark:text-fuchsia-300",
  "bg-lime-100 text-lime-700 dark:bg-lime-500/20 dark:text-lime-300",
  "bg-teal-100 text-teal-700 dark:bg-teal-500/20 dark:text-teal-300",
  "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300",
  "bg-purple-100 text-purple-700 dark:bg-purple-500/20 dark:text-purple-300",
  "bg-pink-100 text-pink-700 dark:bg-pink-500/20 dark:text-pink-300",
  "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300",
  "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300",
  "bg-yellow-100 text-yellow-700 dark:bg-yellow-500/20 dark:text-yellow-300"
] as const

function avatarToneClass(value: string): string {
  const label = initials(value)
  let hash = 0
  for (const character of label) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0
  return AVATAR_TONE_CLASSES[hash % AVATAR_TONE_CLASSES.length]
}

function sourceTagClass(origin: RequirementRecord["origin"]): string {
  if (origin === "space") {
    return "bg-primary/10 text-primary"
  }
  return "bg-status-info/10 text-status-info"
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
  currentUser,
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
  onActivate,
  mineOnly,
  systemId,
  onCreate,
  onOpen,
  onDelete,
  onChangeSystem
}: {
  requirements: RequirementRecord[]
  visibleItems: RequirementRecord[]
  currentUser: RequirementUser | null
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
  onActivate: (requirement: RequirementRecord, page: number) => void
  mineOnly: boolean
  systemId: string | null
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
  const filterKey = `${systemId ?? "all"}\u0000${sourceFilter}\u0000${mineOnly}\u0000${query}`
  const [pageState, setPageState] = useState({ filterKey, page: initialLocalPage ?? 1 })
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
  const pageItems = usesServerPagination
    ? visibleItems
    : visibleItems.slice((currentPage - 1) * pageSize, currentPage * pageSize)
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
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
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
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 xl:grid-cols-3">
              {pageItems.map((item) => {
                const owner = item.owner ?? (item.origin === "local" ? currentUser : null)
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
                const description =
                  item.prdManifest.prd.description ||
                  item.initialDescription ||
                  item.sourceName ||
                  "暂无需求描述"
                return (
                  <article
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    className={cn(
                      "group relative flex min-h-[152px] cursor-pointer flex-col rounded-xl border border-border bg-background-elevated p-3 ring-primary/20 transition-[border-color,box-shadow] duration-200 hover:border-primary/70 hover:ring-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      item.id === activeRequirementId && "border-primary ring-1 ring-primary/30"
                    )}
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("button, a, input")) return
                      onActivate(item, currentPage)
                      item.workspaceMissing ? setToOpen(item) : onOpen(item)
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.target !== event.currentTarget ||
                        (event.key !== "Enter" && event.key !== " ")
                      )
                        return
                      event.preventDefault()
                      onActivate(item, currentPage)
                      item.workspaceMissing ? setToOpen(item) : onOpen(item)
                    }}
                  >
                    <div
                      className={cn(
                        "flex min-w-0 items-start gap-2",
                        item.origin !== "space" && "pr-8"
                      )}
                    >
                      <span
                        className="mt-0.5 inline-flex max-w-[180px] shrink-0 items-center gap-1.5 rounded-md bg-muted/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground ring-1 ring-inset ring-border/60"
                        title={item.system}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            systemTagToneClass(item.systemId)
                          )}
                        />
                        <span className="min-w-0 truncate">{item.system}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          onActivate(item, currentPage)
                          item.workspaceMissing ? setToOpen(item) : onOpen(item)
                        }}
                        className="min-w-0 flex-1 truncate whitespace-nowrap text-left text-sm font-semibold text-foreground outline-none hover:text-primary focus-visible:rounded focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {item.title}
                      </button>
                      <SourceTag
                        label={item.origin === "space" ? "需求空间3.0" : "本地"}
                        hint={
                          item.origin === "space"
                            ? "此需求来自需求空间3.0，可查看需求内容和关联进度。"
                            : "此需求保存在本地工作目录，可在本机继续编辑和管理。"
                        }
                        className={sourceTagClass(item.origin)}
                      />
                      {item.origin !== "space" && isRequirementPublished(item) ? (
                        <SourceTag
                          label="需求空间3.0"
                          hint="此本地需求已发布到需求空间3.0。"
                          className={sourceTagClass("space")}
                        />
                      ) : null}
                      {item.origin === "local" && requirementRelations[item.id]?.remoteFeatureId ? (
                        <SourceTag
                          label="远端"
                          hint="此本地需求由远端特性发起，关联需求价值回检平台中的原始特性。"
                          className="bg-cyan-500/10 text-cyan-700 dark:text-cyan-300"
                        />
                      ) : null}
                    </div>
                    {item.origin !== "space" ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            className="absolute right-3 top-3 flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-background-interactive hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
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
                    ) : null}
                    <div className="mt-3 space-y-2 text-xs text-muted-foreground">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0">负责人：</span>
                        <Avatar className="size-4 shrink-0">
                          <AvatarFallback
                            className={cn(
                              "text-[9px] font-semibold",
                              avatarToneClass(owner?.name ?? "需求")
                            )}
                          >
                            {initials(owner?.name ?? "需求")}
                          </AvatarFallback>
                        </Avatar>
                        <span className="min-w-0 truncate">
                          {owner ? `${owner.name}/${owner.id}` : "用户信息暂无"}
                        </span>
                        {item.workspaceMissing ? (
                          <AlertTriangle
                            className="size-4 shrink-0 text-status-warning"
                            aria-label="工作目录已删除"
                          />
                        ) : null}
                      </div>
                      <div className="truncate tabular-nums">
                        {item.origin === "space" ? "创建时间" : "更新时间"}：
                        {item.updatedAt || "暂无"}
                      </div>
                      <div className="flex min-w-0 items-center gap-2" title={description}>
                        <span className="min-w-0 truncate">需求描述：{description}</span>
                        {item.origin === "space" ? (
                          <span className="shrink-0 whitespace-nowrap">
                            功能 {item.functionCount ?? 0}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="mt-auto flex items-end justify-between gap-2 pt-3">
                      <RequirementStatusTags
                        standardized={item.origin === "space" ? true : isRequirementGenerated(item)}
                        hasPrototype={
                          item.origin === "space"
                            ? Boolean(spaceDesign?.htmlFile?.trim())
                            : Boolean(item.prdManifest.prd.htmlFile?.trim()) ||
                              item.prdManifest.functions.some((entry) =>
                                Boolean(entry.htmlFile?.trim())
                              )
                        }
                        hasPrototypeDesignSession={
                          item.origin === "space"
                            ? Boolean(spaceDesign?.htmlId?.trim())
                            : Boolean(item.prdManifest.prd.htmlId?.trim()) ||
                              item.prdManifest.functions.some((entry) =>
                                Boolean(entry.htmlId?.trim())
                              )
                        }
                        published={item.origin === "space" || isRequirementPublished(item)}
                        developmentStatus={developmentStatus}
                      />
                      <div className="ml-auto flex shrink-0 items-center gap-2">
                        {item.origin === "space" && item.status ? (
                          <RequirementSpaceStatusTag status={item.status} />
                        ) : null}
                        {hasLoadingSession ? (
                          <span
                            className="inline-flex items-center text-primary"
                            role="status"
                            aria-label="需求会话正在运行"
                            title="需求会话正在运行"
                          >
                            <Loader2
                              className="size-4 animate-spin text-status-info drop-shadow-[0_0_4px_currentColor]"
                              aria-hidden
                            />
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </article>
                )
              })}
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
          ) : spaceListIsEmpty ? (
            <div className="flex h-full min-h-[360px] flex-col items-center justify-center px-6 text-center">
              <div className="flex size-16 items-center justify-center rounded-2xl bg-amber-500/10 text-amber-700 dark:text-amber-300">
                <AlertTriangle className="size-7" strokeWidth={1.7} />
              </div>
              <h2 className="mt-5 text-lg font-semibold tracking-tight text-foreground">
                需求空间数据异常
              </h2>
              <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
                此空间通常应包含需求数据，但当前没有返回任何记录。请联系开发人员协助排查。
              </p>
            </div>
          ) : (
            <div className="flex min-h-[300px] flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-background-elevated text-sm text-muted-foreground">
              <span className="mb-2 text-2xl">⌕</span>没有匹配的需求，试试调整筛选条件
            </div>
          )}
        </div>

        <div
          className={cn(
            "shrink-0 flex-wrap items-center justify-end gap-2 pt-5 text-xs text-muted-foreground",
            localListIsEmpty || errorMessage ? "hidden" : "flex"
          )}
        >
          <span className="mr-2">共 {serverTotal ?? visibleItems.length} 条</span>
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() =>
              usesServerPagination
                ? onServerPageChange(currentPage - 2)
                : changeLocalPage(currentPage - 1)
            }
            className="flex size-8 items-center justify-center rounded-lg border border-border bg-background-elevated disabled:opacity-40"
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
                  "size-8 rounded-lg border text-xs font-semibold",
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
            className="flex size-8 items-center justify-center rounded-lg border border-border bg-background-elevated disabled:opacity-40"
            aria-label="下一页"
          >
            <ChevronRight className="size-4" />
          </button>
          <Select value={String(pageSize)} onValueChange={changePageSize}>
            <SelectTrigger className="ml-1 h-8 w-[104px] rounded-lg text-xs" aria-label="每页条数">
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
