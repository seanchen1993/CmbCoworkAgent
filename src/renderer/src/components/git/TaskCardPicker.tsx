import { type ComponentProps, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ClipboardList,
  Columns3,
  Lightbulb,
  UserRound,
  Loader2,
  RefreshCw
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { orderTaskCardsForPicker } from "@/lib/task-card-order"
import { cn } from "@/lib/utils"
import { preferredTextMatchesTaskKey, type TaskCardItem } from "../../../../shared/task-card-types"

const EMPTY_CARDS: TaskCardItem[] = []

interface TaskCardPickerProps {
  value: string
  onValueChange: (value: string, card?: TaskCardItem | null) => void
  disabled?: boolean
  autoSelect?: boolean
  preferredText?: string
  placeholder?: string
  compact?: boolean
  popoverAlign?: ComponentProps<typeof PopoverContent>["align"]
  popoverSide?: ComponentProps<typeof PopoverContent>["side"]
  popoverWidth?: "trigger" | "panel"
  // 将卡片列表留在提交弹窗内，避免滚轮被弹窗的滚动锁拦截。
  portalContainer?: HTMLElement | null
  className?: string
}

function normalizeText(value: string | undefined): string {
  return (value || "").trim().toLowerCase()
}

function getPriorityBadge(priority?: string): { label: string; dotClass: string } | null {
  const label = priority?.trim()
  if (!label) return null
  switch (label.toUpperCase()) {
    case "HIGH":
    case "高":
    case "高优先级":
      return { label: "高优先级", dotClass: "bg-rose-500" }
    case "MEDIUM":
    case "中":
    case "中优先级":
      return { label: "中优先级", dotClass: "bg-amber-500" }
    case "LOW":
    case "低":
    case "低优先级":
      return { label: "低优先级", dotClass: "bg-muted-foreground/70" }
    default:
      return { label, dotClass: "bg-muted-foreground/40" }
  }
}

function getColumnLabel(card: TaskCardItem): string | null {
  return card.columnFullName || card.columnName || null
}

function getSecondaryLabel(card: TaskCardItem): string {
  return [card.boardName, card.taskGroupName, getColumnLabel(card)].filter(Boolean).join(" / ")
}

function TaskCardOption({
  card,
  selected,
  onSelect
}: {
  card: TaskCardItem
  selected: boolean
  onSelect: (card: TaskCardItem) => void
}): React.JSX.Element {
  const hasAssignee = Boolean(card.taskAssigneeName) || card.taskAssigneeLighted !== undefined
  const column = getColumnLabel(card)
  const priority = getPriorityBadge(card.priority)

  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect(card)}
      className={cn(
        "block w-full rounded-lg border px-3 py-2.5 text-left transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected
          ? "border-primary/35 bg-primary/5"
          : "border-border/60 hover:border-border hover:bg-muted/50"
      )}
    >
      <span className="flex items-center gap-2 text-[11px] leading-4">
        <span className="min-w-0 break-all font-mono text-secondary-foreground">
          {card.taskKey}
        </span>
        {card.taskTypeName && (
          <span className="min-w-0 rounded bg-primary/10 px-1.5 py-0.5 text-secondary-foreground [overflow-wrap:anywhere]">
            {card.taskTypeName}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-secondary-foreground">
          {card.archived !== undefined && (card.archived ? "已归档" : "未归档")}
          {selected && <Check className="size-3.5 text-primary" />}
        </span>
      </span>
      <span className="mt-1 block text-sm font-medium leading-5 [overflow-wrap:anywhere]">
        {card.taskName}
      </span>
      {column && (
        <span className="mt-1.5 flex items-start gap-1.5 text-xs leading-4 text-secondary-foreground">
          <Columns3 aria-hidden="true" className="mt-px size-3.5 shrink-0" />
          <span className="shrink-0">价值列</span>
          <span className="min-w-0 text-foreground [overflow-wrap:anywhere]">{column}</span>
        </span>
      )}
      {(hasAssignee || priority) && (
        <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-4 text-secondary-foreground">
          {hasAssignee && (
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                <UserRound aria-hidden="true" className="size-3.5" />
                经办人
              </span>
              {card.taskAssigneeName && (
                <span className="text-foreground [overflow-wrap:anywhere]">
                  {card.taskAssigneeName}
                </span>
              )}
              {card.taskAssigneeLighted !== undefined && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-1.5 text-[11px]",
                    card.taskAssigneeLighted
                      ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
                      : "bg-muted text-secondary-foreground"
                  )}
                >
                  {card.taskAssigneeLighted && <Lightbulb aria-hidden="true" className="size-3" />}
                  {card.taskAssigneeLighted ? "已点亮" : "未点亮"}
                </span>
              )}
            </span>
          )}
          {priority && (
            <span title="优先级" className="ml-auto inline-flex max-w-full items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  card.archived ? "bg-muted-foreground/30" : priority.dotClass
                )}
              />
              <span className="[overflow-wrap:anywhere]">{priority.label}</span>
            </span>
          )}
        </span>
      )}
    </button>
  )
}

export function TaskCardPicker({
  value,
  onValueChange,
  disabled = false,
  autoSelect = true,
  preferredText,
  placeholder = "选择任务卡片",
  compact = false,
  popoverAlign = "start",
  popoverSide,
  popoverWidth = "trigger",
  portalContainer,
  className
}: TaskCardPickerProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [includeArchived, setIncludeArchived] = useState(false)
  const [loadedList, setLoadedList] = useState<{
    includeArchived: boolean
    cards: TaskCardItem[]
  } | null>(null)
  const cards = loadedList?.includeArchived === includeArchived ? loadedList.cards : EMPTY_CARDS
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestIdRef = useRef(0)
  const autoSelectSuppressedRef = useRef(false)
  const selectedValue = value.trim()

  const loadCards = useCallback(
    async (options?: { forceRefresh?: boolean }) => {
      if (disabled) return
      const requestId = ++requestIdRef.current
      setLoading(true)
      setError(null)
      try {
        const result = await window.api.taskCards.list({
          includeArchived,
          pageSize: 1000,
          pageNum: 1,
          forceRefresh: options?.forceRefresh
        })
        if (requestId !== requestIdRef.current) return
        if (!result.success) {
          setLoadedList(null)
          setError(result.error || "任务卡加载失败")
          return
        }
        setLoadedList({ includeArchived, cards: result.cards })
      } catch (e) {
        if (requestId !== requestIdRef.current) return
        setLoadedList(null)
        setError(e instanceof Error ? e.message : "任务卡加载失败")
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false)
        }
      }
    },
    [disabled, includeArchived]
  )

  useEffect(() => {
    if (disabled) return
    void loadCards()
  }, [disabled, loadCards])

  const selectedCard = useMemo(
    () =>
      loadedList?.cards.find(
        (card) => normalizeText(card.taskKey) === normalizeText(selectedValue)
      ) ?? null,
    [loadedList, selectedValue]
  )
  const orderedCards = useMemo(() => orderTaskCardsForPicker(cards), [cards])

  useEffect(() => {
    if (selectedValue) {
      autoSelectSuppressedRef.current = false
    }
  }, [selectedValue])

  useEffect(() => {
    if (
      !autoSelect ||
      autoSelectSuppressedRef.current ||
      disabled ||
      loading ||
      selectedValue ||
      cards.length === 0
    ) {
      return
    }
    const preferredCard = cards.find((card) =>
      preferredTextMatchesTaskKey(preferredText, card.taskKey)
    )
    const nextCard = preferredCard || (cards.length === 1 ? cards[0] : null)
    if (nextCard) {
      onValueChange(nextCard.taskKey, nextCard)
    }
  }, [autoSelect, cards, disabled, loading, onValueChange, preferredText, selectedValue])

  const handleSelectCard = useCallback(
    (card: TaskCardItem) => {
      autoSelectSuppressedRef.current = false
      onValueChange(card.taskKey, card)
      setOpen(false)
    },
    [onValueChange]
  )

  const handleManualValueChange = useCallback(
    (nextValue: string) => {
      autoSelectSuppressedRef.current = !nextValue.trim()
      onValueChange(nextValue, null)
    },
    [onValueChange]
  )

  const manualValue = selectedValue
  const triggerTitle = selectedCard
    ? `${selectedCard.taskKey} ${selectedCard.taskName}`
    : selectedValue || placeholder
  const secondaryLabel = selectedCard ? getSecondaryLabel(selectedCard) : ""
  const triggerMainLabel = compact
    ? selectedCard
      ? `任务卡 ${selectedCard.taskKey}`
      : selectedValue
        ? `任务卡 ${selectedValue}`
        : placeholder
    : selectedCard
      ? `${selectedCard.taskKey} · ${selectedCard.taskName}`
      : selectedValue || placeholder

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          title={triggerTitle}
          className={cn(
            compact
              ? "flex h-7 max-w-[190px] items-center gap-1.5 rounded-md border border-input bg-background px-2 text-left text-xs shadow-none transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              : "flex min-h-10 w-full items-center gap-2 rounded-md border border-input bg-background px-3 py-2 text-left text-sm shadow-sm transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            className
          )}
        >
          {loading ? (
            <Loader2
              className={cn(
                "shrink-0 animate-spin text-muted-foreground",
                compact ? "size-3.5" : "size-4"
              )}
            />
          ) : (
            <ClipboardList
              className={cn("shrink-0 text-muted-foreground", compact ? "size-3.5" : "size-4")}
            />
          )}
          <span className="min-w-0 flex-1">
            <span className={cn("block truncate", !selectedValue && "text-muted-foreground")}>
              {triggerMainLabel}
            </span>
            {!compact && selectedCard && secondaryLabel && (
              <span className="mt-0.5 block truncate text-[11px] leading-4 text-muted-foreground">
                {secondaryLabel}
              </span>
            )}
          </span>
          <ChevronDown
            className={cn("shrink-0 text-muted-foreground", compact ? "size-3" : "size-4")}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        portalContainer={portalContainer}
        align={popoverAlign}
        side={popoverSide}
        sideOffset={6}
        collisionPadding={12}
        className={cn(
          popoverWidth === "panel"
            ? "w-96 max-w-[calc(100vw-32px)]"
            : "w-[var(--radix-popover-trigger-width)] min-w-[min(24rem,calc(100vw-32px))] max-w-[calc(100vw-32px)]",
          "overflow-hidden rounded-lg p-0"
        )}
      >
        {/* Header: title + count + refresh + archived toggle */}
        <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5">
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">任务卡片</div>
            <div className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
              {loading ? "正在加载" : `${cards.length} 张可选`}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 text-muted-foreground"
              disabled={loading}
              onClick={() => loadCards({ forceRefresh: true })}
              title="刷新任务卡"
            >
              {loading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>
            <button
              type="button"
              onClick={() => setIncludeArchived((current) => !current)}
              className={cn(
                "h-7 shrink-0 rounded-md border px-2.5 text-xs transition-colors",
                includeArchived
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border text-muted-foreground hover:bg-muted/50"
              )}
              aria-pressed={includeArchived}
              title="是否包含已归档任务卡"
            >
              含归档
            </button>
          </div>
        </div>

        {/* Card list */}
        <div
          className="overflow-y-auto overscroll-contain p-1.5"
          style={{
            maxHeight: "min(320px, calc(var(--radix-popover-content-available-height) - 116px))"
          }}
        >
          {error ? (
            <div className="flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2.5 text-sm text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0">
                <div className="font-medium">任务卡加载失败</div>
                <div className="mt-0.5 text-xs leading-5">{error}</div>
              </div>
            </div>
          ) : loading && cards.length === 0 ? (
            <div className="space-y-1.5 px-1 py-1">
              {[0, 1, 2].map((item) => (
                <div key={item} className="flex items-center gap-2.5 px-1.5 py-2">
                  <div className="size-2 shrink-0 rounded-full bg-muted/70" />
                  <div className="min-w-0 flex-1">
                    <div className="h-3.5 w-32 rounded bg-muted/70 animate-pulse" />
                    <div className="mt-1.5 h-3 w-full max-w-[260px] rounded bg-muted/50 animate-pulse" />
                  </div>
                </div>
              ))}
            </div>
          ) : cards.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">暂无任务卡片</div>
          ) : (
            <div className="space-y-1.5">
              {orderedCards.map((card) => (
                <TaskCardOption
                  key={card.taskKey}
                  card={card}
                  selected={normalizeText(card.taskKey) === normalizeText(selectedValue)}
                  onSelect={handleSelectCard}
                />
              ))}
            </div>
          )}
        </div>

        {/* Footer: manual entry */}
        <div className="border-t border-border/70 p-2">
          <Input
            value={manualValue}
            onChange={(event) => handleManualValueChange(event.target.value)}
            placeholder="手动输入卡号"
            disabled={disabled}
            className="h-8 w-full"
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
