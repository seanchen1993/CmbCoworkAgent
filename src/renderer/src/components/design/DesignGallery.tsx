import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import {
  Layers,
  LayoutGrid,
  Library,
  List,
  ListChecks,
  Plus,
  Search,
  SearchX,
  Store,
  Trash2,
  X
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
import { Input } from "@/components/ui/input"
import { formatBrowserPageConfirmationError } from "@/lib/browser-page-confirmation"
import { indexDesignRequirementBindings, repairLocalRequirementDesignRoots } from "@/lib/requirement-design-entry"
import { useRequirementRelations } from "@/lib/requirement-product-store"
import { compareDesignSessionOrder } from "../../../../shared/design-session-order"
import { DESIGN_TITLE_LIMIT, validateDesignTitle } from "../../../../shared/design-title"
import { getDesignSessionClient } from "./session-client"
import type { SessionMeta } from "./types"
import { DesignGalleryItem, type GalleryAction } from "./DesignGalleryItem"

type SavedRequirements = Awaited<ReturnType<typeof window.api.requirements.list>>
let cachedRequirements: SavedRequirements | undefined

type GalleryView = "grid" | "list"
type GalleryDialogAction =
  | GalleryAction
  | { type: "batchDelete"; items: SessionMeta[]; trigger: HTMLButtonElement }
const VIEW_KEY = "design_gallery_view"

export interface DesignGalleryPosition {
  query: string
  scrollTop: number
}

interface DesignGalleryProps {
  sessionIndex: SessionMeta[]
  initialPosition?: DesignGalleryPosition
  onSavePosition?: (position: DesignGalleryPosition) => void
  onOpen: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void | Promise<void>
  onBatchDeleted?: (count: number) => void
  onManageSystems: () => void
  onBrowseMarket?: () => void
}

function loadView(): GalleryView {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid"
  } catch {
    return "grid"
  }
}

function sessionTitle(meta: SessionMeta) {
  return meta.title?.trim().replace(/\s+/g, " ") || "无标题设计"
}

function GalleryActionDialog({
  action,
  onClose,
  onDelete,
  onBatchResult,
  searchRef
}: {
  action: GalleryDialogAction
  onClose: () => void
  onDelete: DesignGalleryProps["onDelete"]
  onBatchResult: (failed: Set<string>) => void
  searchRef: RefObject<HTMLInputElement | null>
}) {
  const { trigger } = action
  const rename = action.type === "rename"
  const [name, setName] = useState(rename ? action.meta.title : "")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [processed, setProcessed] = useState(0)
  // Live session updates remove successful items from the gallery during deletion.
  // Keep the confirmed targets fixed and only offer failed items on a retry.
  const [batch, setBatch] = useState(action.type === "batchDelete" ? action.items : [])
  const batchLabel = saving ? `删除中 ${processed}/${batch.length}` : error ? "重试删除" : "删除"

  async function deleteBatch() {
    const failed: SessionMeta[] = []
    let reason = ""
    setProcessed(0)
    for (const item of batch) {
      try {
        await onDelete(item.id)
      } catch (cause) {
        failed.push(item)
        reason ||= formatBrowserPageConfirmationError(cause, "删除设计失败")
      }
      setProcessed((count) => count + 1)
    }
    onBatchResult(new Set(failed.map((item) => item.id)))
    if (!failed.length) {
      onClose()
      return
    }
    setBatch(failed)
    setError(`已删除 ${batch.length - failed.length} 个，${failed.length} 个删除失败。${reason}`)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent
        className="max-h-[90vh] max-w-sm overflow-y-auto rounded-xl"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const target = trigger?.isConnected && !trigger.disabled ? trigger : searchRef.current
          target?.focus({ preventScroll: true })
        }}
      >
        <form
          className="grid gap-4"
          aria-busy={saving}
          onSubmit={async (event) => {
            event.preventDefault()
            if (saving) return
            setError("")
            setSaving(true)
            try {
              if (rename) {
                await getDesignSessionClient().rename(
                  action.meta.id,
                  validateDesignTitle(name),
                  action.meta.title
                )
              } else if (action.type === "batchDelete") {
                await deleteBatch()
                return
              } else {
                await onDelete(action.meta.id)
              }
              onClose()
            } catch (cause) {
              setError(
                formatBrowserPageConfirmationError(cause, rename ? "改名失败" : "删除设计失败")
              )
            } finally {
              setSaving(false)
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {rename
                ? "重命名设计"
                : batch.length
                  ? `删除选中的 ${batch.length} 个设计？`
                  : "删除这个设计？"}
            </DialogTitle>
            <DialogDescription className={rename ? "sr-only" : "break-all"}>
              {rename
                ? "修改对话名称"
                : action.type === "batchDelete"
                  ? "删除后无法恢复，所选设计的生成任务也会停止。"
                  : `「${sessionTitle(action.meta)}」删除后无法恢复。`}
            </DialogDescription>
          </DialogHeader>
          {batch.length > 0 && (
            <ul className="max-h-[30vh] space-y-1 overflow-y-auto rounded-lg bg-background-secondary p-3 text-sm">
              {batch.map((item) => (
                <li key={item.id} className="truncate" title={sessionTitle(item)}>
                  {sessionTitle(item)}
                </li>
              ))}
            </ul>
          )}
          {rename && (
            <Input
              aria-label="设计稿名称"
              value={name}
              readOnly={saving}
              onChange={(event) => {
                setName(event.target.value)
                setError("")
              }}
            />
          )}
          {error && (
            <p role="alert" className="break-words text-sm design-chrome-error">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant={rename ? "default" : "destructive"} disabled={saving}>
              {rename ? "保存" : batch.length ? batchLabel : "删除"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DesignGallery({
  sessionIndex,
  initialPosition,
  onSavePosition,
  onOpen,
  onNew,
  onDelete,
  onBatchDeleted,
  onManageSystems,
  onBrowseMarket
}: DesignGalleryProps) {
  const relations = useRequirementRelations()
  const [requirements, setRequirements] = useState(() => cachedRequirements)
  const [bindingLoad, setBindingLoad] = useState<"loading" | "ready" | "failed">("loading")
  const bindings = useMemo(() => indexDesignRequirementBindings(relations, requirements), [relations, requirements])
  useEffect(() => {
    let active = true
    let request = 0
    const reload = () => {
      const revision = ++request
      void Promise.resolve().then(() => window.api.requirements.list()).then((list) => {
        if (!active || revision !== request) return
        cachedRequirements = list
        setRequirements(list)
        setBindingLoad("ready")
        void repairLocalRequirementDesignRoots(list).catch(console.error)
      }).catch(() => {
        if (active && revision === request) setBindingLoad("failed")
      })
    }
    reload()
    const unsubscribe = window.api.requirements?.onIndexChanged?.(reload)
    window.addEventListener("focus", reload)
    return () => {
      active = false
      unsubscribe?.()
      window.removeEventListener("focus", reload)
    }
  }, [])

  const [view, setView] = useState(loadView)
  const [query, setQuery] = useState(initialPosition?.query ?? "")
  const [action, setAction] = useState<GalleryDialogAction | null>(null)
  const [selection, setSelection] = useState<Set<string> | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const term = query.trim().replace(/\s+/g, " ")
  const match = useMemo(
    () => (term ? new RegExp("(" + term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "iu") : null),
    [term]
  )
  const ordered = useMemo(() => [...sessionIndex].sort(compareDesignSessionOrder), [sessionIndex])
  const results = match ? ordered.filter((meta) => match.test(sessionTitle(meta)) ||
    bindings.get(meta.id)?.some((binding) => match.test(binding.title) || match.test(binding.id))) : ordered
  const selected = selection ? results.filter((item) => selection.has(item.id)) : []
  const allSelected = results.length > 0 && selected.length === results.length
  const selectionLabel = selection ? "取消选择" : "批量选择"

  const toggleSelected = useCallback((id: string) => {
    setSelection((current) => {
      if (!current) return null
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // The gallery unmounts while editing. Save only on navigation, not on every keystroke or scroll.
  useLayoutEffect(() => {
    if (scrollRef.current && initialPosition)
      scrollRef.current.scrollTop = initialPosition.scrollTop
  }, [initialPosition])

  const savePosition = useCallback(() => {
    onSavePosition?.({ query, scrollTop: scrollRef.current?.scrollTop ?? 0 })
  }, [query, onSavePosition])

  const openSession = useCallback(
    (id: string) => {
      savePosition()
      onOpen(id)
    },
    [savePosition, onOpen]
  )

  function newDesign() {
    savePosition()
    onNew()
  }

  function changeQuery(value: string) {
    setQuery(value)
    if (selection) setSelection(new Set())
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }

  function clearSearch() {
    changeQuery("")
    searchRef.current?.focus()
  }

  function changeView(next: GalleryView) {
    if (next === view) return
    setView(next)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    try {
      localStorage.setItem(VIEW_KEY, next)
    } catch {
      // Storage may be unavailable. Switching views still works for this visit.
    }
  }

  return (
    <section
      className="@container flex h-full min-h-0 flex-col bg-background-secondary text-foreground"
      onKeyDown={(event) => {
        if (event.key === "Escape" && selection && !action && !event.nativeEvent.isComposing) {
          event.stopPropagation()
          setSelection(null)
        }
      }}
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-3 @min-[720px]:px-6">
        <div className="flex items-center gap-2.5">
          <h1 className="text-lg font-semibold tracking-tight">我的设计</h1>
          <span className="rounded-md bg-foreground/[0.07] px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
            {sessionIndex.length}
          </span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-muted-foreground @max-[372px]:w-full @min-[720px]:gap-2">
          {onBrowseMarket && (
            <Button
              type="button"
              variant="ghost"
              className="px-2 text-[13px] hover:text-foreground"
              title="浏览设计市场"
              aria-label="浏览设计市场"
              onClick={onBrowseMarket}
            >
              <Store className="@min-[640px]:hidden" />
              <span className="hidden @min-[640px]:inline">设计市场</span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            className="px-2 text-[13px] hover:text-foreground"
            title="设计系统库"
            aria-label="设计系统库"
            onClick={onManageSystems}
          >
            <Library className="@min-[640px]:hidden" />
            <span className="hidden @min-[640px]:inline">设计系统库</span>
          </Button>
          <Button
            type="button"
            onClick={newDesign}
            className="ml-1 gap-1.5 rounded-lg bg-foreground px-3 text-[13px] text-background hover:bg-foreground/90 @max-[372px]:ml-auto"
          >
            <Plus />
            新建设计
          </Button>
        </div>
      </header>

      <div className="flex shrink-0 flex-wrap items-center gap-3 px-4 py-4 @min-[720px]:px-6">
        <div className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border bg-background-elevated px-3 text-muted-foreground focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20 @min-[520px]:max-w-80">
          <Search size={16} className="shrink-0" />
          <input
            ref={searchRef}
            aria-label="搜索设计或需求"
            placeholder="搜索设计或需求"
            maxLength={DESIGN_TITLE_LIMIT * 2}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || selection) return
              if (event.key === "Escape" && query) {
                event.stopPropagation()
                clearSearch()
              }
              if (event.key === "Enter" && term && results.length === 1) openSession(results[0].id)
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索"
              className="rounded p-1 hover:bg-background-interactive hover:text-foreground"
              onClick={clearSearch}
            >
              <X size={14} />
            </button>
          )}
        </div>
        {term && (
          <span
            role="status"
            className="text-xs text-muted-foreground @max-[460px]:order-last @max-[460px]:w-full"
          >
            找到 {results.length} 个对话
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          className="ml-auto gap-1.5 rounded-lg px-2 text-[13px] text-muted-foreground hover:text-foreground"
          aria-label={selectionLabel}
          title={selectionLabel}
          disabled={!selection && !results.length}
          onClick={() => setSelection(selection ? null : new Set())}
        >
          {selection ? <X className="@max-[460px]:hidden" /> : <ListChecks />}
          <span className="hidden @min-[460px]:inline">{selectionLabel}</span>
          {selection && <span className="@min-[460px]:hidden">取消</span>}
        </Button>
        <div
          role="group"
          aria-label="显示方式"
          className="flex gap-0.5 rounded-lg bg-foreground/[0.055] p-0.5"
        >
          {(["grid", "list"] as const).map((mode) => {
            const Icon = mode === "grid" ? LayoutGrid : List
            const label = mode === "grid" ? "卡片视图" : "列表视图"
            return (
              <button
                key={mode}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={view === mode}
                className="flex h-8 w-9 items-center justify-center rounded-md text-muted-foreground hover:text-foreground aria-pressed:bg-background-elevated aria-pressed:text-foreground aria-pressed:shadow-sm aria-pressed:ring-1 aria-pressed:ring-foreground/10"
                onClick={() => changeView(mode)}
              >
                <Icon size={16} />
              </button>
            )
          })}
        </div>
        {selection && (
          <div className="flex w-full flex-wrap items-center gap-2 rounded-lg border bg-background-elevated px-2 py-1.5 @max-[460px]:order-last">
            <label className="flex cursor-pointer items-center gap-2 px-1 text-[13px]">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                aria-label={term ? "全选搜索结果" : "全选"}
                checked={allSelected}
                disabled={!results.length}
                ref={(input) => {
                  if (input) input.indeterminate = selected.length > 0 && !allSelected
                }}
                onChange={() =>
                  setSelection(new Set(allSelected ? [] : results.map((item) => item.id)))
                }
              />
              <span>
                全选{term && <span className="hidden @min-[380px]:inline">搜索结果</span>}
              </span>
            </label>
            <span role="status" className="text-xs tabular-nums text-muted-foreground">
              已选 {selected.length} 项
            </span>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="ml-auto rounded-md"
              disabled={!selected.length}
              onClick={(event) =>
                setAction({ type: "batchDelete", items: selected, trigger: event.currentTarget })
              }
            >
              <Trash2 />
              批量删除
            </Button>
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        role="region"
        aria-label="设计对话"
        className="min-h-0 flex-1 overflow-y-auto px-4 pt-0.5 pb-6 @min-[720px]:px-6"
      >
        {results.length ? (
          <div
            className={
              view === "grid"
                ? "grid grid-cols-[repeat(auto-fill,minmax(min(100%,244px),1fr))] gap-4"
                : "border-t"
            }
          >
            {results.map((meta) => (
              <DesignGalleryItem
                key={meta.id}
                title={sessionTitle(meta)}
                meta={meta}
                list={view === "list"}
                match={match}
                bindings={bindings.get(meta.id)}
                bindingLoad={bindingLoad}
                selected={selection?.has(meta.id)}
                onActivate={selection ? toggleSelected : openSession}
                onAction={setAction}
              />
            ))}
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
            {term ? <SearchX size={28} /> : <Layers size={28} />}
            <p className="text-sm font-medium text-foreground">
              {term ? "没有找到匹配的设计" : "还没有设计记录"}
            </p>
            <Button type="button" variant="outline" onClick={term ? clearSearch : newDesign}>
              {term ? "清空搜索" : "新建设计"}
            </Button>
          </div>
        )}
      </div>
      {action && (
        <GalleryActionDialog
          action={action}
          searchRef={searchRef}
          onClose={() => setAction(null)}
          onDelete={onDelete}
          onBatchResult={(failed) => {
            setSelection(failed.size ? failed : null)
            if (!failed.size && action.type === "batchDelete") onBatchDeleted?.(action.items.length)
          }}
        />
      )}
    </section>
  )
}
