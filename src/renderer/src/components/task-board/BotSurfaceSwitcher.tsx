import { Check, Settings2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import type { BotSurfacePreference } from "../bots/view-store"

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
    <div className={cn("inline-flex min-w-0 items-center gap-1 [-webkit-app-region:no-drag]", className)}>
      <div
        role="group"
        aria-label="视图切换"
        className="inline-flex items-center rounded-lg bg-muted p-0.5 text-xs font-medium"
      >
        <button
          type="button"
          aria-pressed={surface === "board"}
          onClick={() => onSelectSurface("board")}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors",
            surface === "board"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <span>任务视图</span>
          {hasAttention && (
            <span
              className="size-1.5 rounded-full bg-status-warning"
              aria-label="任务视图有待处理事项"
            />
          )}
        </button>
        <button
          type="button"
          aria-pressed={surface === "bots"}
          onClick={() => onSelectSurface("bots")}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors",
            surface === "bots"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <span>Bots</span>
          {hasUnread && (
            <span
              className="size-1.5 rounded-full bg-destructive"
              aria-label="Bots 有未读消息"
            />
          )}
        </button>
      </div>
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
            aria-label="视图设置"
            title="视图设置"
          >
            <Settings2 className="size-3.5" aria-hidden="true" />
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
          {onToggleClosedColumns && (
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
