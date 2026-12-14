import { Check, Settings2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import type { BotSurfacePreference } from "../bots/view-store"

const SURFACES = [
  { value: "board", label: "任务视图", notice: "任务视图有待处理事项" },
  { value: "bots", label: "Bots", notice: "Bots 有未读消息" }
] as const

const PREFERENCE_OPTIONS: ReadonlyArray<{ value: BotSurfacePreference; label: string }> = [
  { value: "remember", label: "记住上次使用的视图" },
  { value: "board", label: "始终默认打开任务视图" },
  { value: "bots", label: "始终默认打开 Bots" }
]

export function BotSurfaceSwitcher({
  surface,
  preference,
  hasAttention = false,
  hasUnread = false,
  showClosedColumns = false,
  onSelectSurface,
  onChangePreference,
  onToggleClosedColumns,
  className
}: {
  surface: "board" | "bots"
  preference: BotSurfacePreference
  hasAttention?: boolean
  hasUnread?: boolean
  showClosedColumns?: boolean
  onSelectSurface(surface: "board" | "bots"): void
  onChangePreference(preference: BotSurfacePreference): void
  onToggleClosedColumns?(checked: boolean): void
  className?: string
}) {
  return (
    <div className={cn("bot-surface-switcher flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]", className)}>
      <div
        role="group"
        aria-label="视图切换"
        className="bot-surface-options mx-auto grid h-8 min-w-0 max-w-60 flex-1 grid-cols-[minmax(62px,1fr)_1fr] rounded-[10px] bg-foreground/[0.06] p-[3px] text-xs font-medium dark:bg-white/10"
      >
        {SURFACES.map(({ value, label, notice }) => (
          <button
            key={value}
            type="button"
            title={label}
            aria-pressed={surface === value}
            onClick={() => onSelectSurface(value)}
            className={cn(
              "relative flex items-center justify-center rounded-[7px] whitespace-nowrap transition-colors",
              surface === value
                ? "bg-background-elevated text-foreground shadow-sm dark:bg-white/15"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <span>{label}</span>
            {(value === "board" ? hasAttention : hasUnread) && (
              <span
                className={cn("absolute top-0.5 right-0.5 size-1.5 rounded-full",
                  value === "board" ? "bg-status-warning" : "bg-destructive"
                )}
                aria-label={notice}
              />
            )}
          </button>
        ))}
      </div>
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-lg text-muted-foreground hover:text-foreground data-[state=open]:bg-foreground/10"
            aria-label="视图设置"
            title="视图设置"
          >
            <Settings2 className="size-4" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-60 rounded-xl p-1.5" aria-label="视图设置">
          <p className="px-2 py-1 text-xs font-medium text-muted-foreground">默认进入视图</p>
          <div role="radiogroup" aria-label="默认进入视图" className="space-y-0.5">
            {PREFERENCE_OPTIONS.map(option => {
              const selected = preference === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => onChangePreference(option.value)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted",
                    selected ? "font-medium text-foreground" : "text-muted-foreground"
                  )}
                >
                  <Check
                    className={cn("size-3.5 shrink-0", selected ? "opacity-100 text-primary" : "opacity-0")}
                    aria-hidden="true"
                  />
                  <span>{option.label}</span>
                </button>
              )
            })}
          </div>
          {surface === "board" && onToggleClosedColumns && (
            <div className="mt-1.5 border-t border-border pt-1.5">
              <p className="px-2 py-1 text-xs font-medium text-muted-foreground">任务列表</p>
              <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs text-foreground transition-colors hover:bg-muted">
                <span>显示已完成/已取消任务</span>
                <Switch checked={showClosedColumns} onCheckedChange={onToggleClosedColumns} />
              </label>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  )
}
