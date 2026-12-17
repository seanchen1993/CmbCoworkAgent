import { useRef, useState } from "react"
import { Check, ChevronDown } from "lucide-react"
import type { KnowledgeBaseListItem, KnowledgeBaseType } from "../../../../shared/knowledge-base-types"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { SystemConstraintsGuideButton } from "./SystemConstraintsGuideButton"

function formatKnowledgeBaseLabel(item: KnowledgeBaseListItem): string {
  return `${item.name}（${item.gitRef}）`
}

export function KnowledgeBaseSelector({
  items,
  knowledgeType = 0,
  selectedIds,
  supportsKnowledgeBaseContext,
  disabled,
  portalContainer,
  placeholder = "请选择要使用的公共系统约束",
  onOpenSystemConstraints,
  onChange
}: {
  items: KnowledgeBaseListItem[]
  knowledgeType?: KnowledgeBaseType
  selectedIds: string[]
  supportsKnowledgeBaseContext: boolean
  disabled?: boolean
  portalContainer?: HTMLElement | null
  placeholder?: string
  onOpenSystemConstraints?: () => void
  onChange: (ids: string[]) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const optionsRef = useRef<HTMLDivElement>(null)
  const label = onOpenSystemConstraints ? "系统约束" : "归档目标知识库"
  const selectable = items.filter(
    (item) =>
      item.visibility === "visible" &&
      item.knowledgeType === knowledgeType &&
      item.workspaces.some(
        (entry) =>
          entry.role === "read" &&
          entry.localValid &&
          (knowledgeType === 0 || entry.status === "success")
      )
  )
  const selected = selectedIds.flatMap((id) => selectable.filter((item) => item.idKey === id))
  const selectedLabel =
    selected.length > 0
      ? selected.map(formatKnowledgeBaseLabel).join("、")
      : selectedIds.length > 0
        ? `已选择 ${selectedIds.length} 个知识库`
        : ""

  return (
    <div
      className={cn(
        "grid gap-1.5 text-xs font-medium text-muted-foreground",
        onOpenSystemConstraints && "mt-3"
      )}
    >
      {onOpenSystemConstraints && (
        <div className="flex items-center justify-between gap-3">
          <span>系统约束</span>
          <div className="flex items-center gap-3">
            <SystemConstraintsGuideButton disabled={disabled} />
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto px-0 py-0 text-xs"
              disabled={disabled}
              onClick={onOpenSystemConstraints}
            >
              查看系统约束
            </Button>
          </div>
        </div>
      )}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            aria-label={selectedLabel ? `选择${label}，当前：${selectedLabel}` : `选择${label}`}
            className="h-9 w-full min-w-0 justify-between gap-2 bg-background px-3 font-normal text-foreground"
          >
            <span className={cn("min-w-0 truncate", !selectedLabel && "text-muted-foreground/45")}>
              {selectedLabel || placeholder}
            </span>
            <ChevronDown className="size-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          portalContainer={portalContainer}
          aria-label={`选择${label}`}
          align="start"
          side="bottom"
          sideOffset={4}
          avoidCollisions={false}
          collisionPadding={16}
          className={cn(
            "z-[70] w-[var(--radix-popover-trigger-width)] p-0",
            "flex max-h-[min(24rem,var(--radix-popover-content-available-height))] max-w-[calc(100vw-2rem)] flex-col overflow-hidden"
          )}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            optionsRef.current?.focus()
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !["ArrowDown", "ArrowUp"].includes(event.key))
              return
            const buttons = Array.from(
              optionsRef.current?.querySelectorAll<HTMLButtonElement>("[role=option]") ?? []
            )
            const index = buttons.indexOf(event.target as HTMLButtonElement)
            if (buttons.length === 0) return
            event.preventDefault()
            const nextIndex =
              index === -1
                ? event.key === "ArrowDown"
                  ? 0
                  : buttons.length - 1
                : event.key === "ArrowDown"
                  ? index + 1
                  : index - 1
            buttons[Math.max(0, Math.min(nextIndex, buttons.length - 1))]?.focus()
          }}
        >
          <div
            ref={optionsRef}
            role="listbox"
            tabIndex={-1}
            aria-label={label}
            className="min-h-0 overflow-y-auto overscroll-y-contain p-1 outline-none"
          >
            {selectable.map((item) => (
              <button
                key={item.idKey}
                type="button"
                role="option"
                aria-selected={selectedIds.includes(item.idKey)}
                onClick={() => {
                  onChange([item.idKey])
                  setOpen(false)
                }}
                onPointerMove={(event) => {
                  if (event.pointerType !== "touch") event.currentTarget.focus()
                }}
                className="relative flex w-full min-w-0 rounded-sm py-2 pl-4 pr-10 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {selectedIds.includes(item.idKey) && (
                  <Check className="absolute right-3 top-3 size-4" />
                )}
                <span className="min-w-0 truncate">{formatKnowledgeBaseLabel(item)}</span>
              </button>
            ))}
          </div>
          {selectable.length === 0 && (
            <div role="status" className="px-3 py-6 text-center">
              {onOpenSystemConstraints ? (
                <Button
                  type="button"
                  variant="link"
                  className="h-auto whitespace-normal p-0 text-sm"
                  disabled={disabled}
                  onClick={() => {
                    setOpen(false)
                    onOpenSystemConstraints()
                  }}
                >
                  暂无可用系统约束，请联系你所在组织的管理员。
                </Button>
              ) : (
                <span className="text-sm text-muted-foreground">暂无可用的产物归档知识库</span>
              )}
            </div>
          )}
          <div className="border-t p-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full"
              disabled={selectedIds.length === 0}
              onClick={() => onChange([])}
            >
              清空选择
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      {selectedIds.length > 0 && !supportsKnowledgeBaseContext && (
        <span className="text-status-warning">
          插件尚未兼容系统约束读取，所选系统约束不会传给这个插件。
        </span>
      )}
    </div>
  )
}
