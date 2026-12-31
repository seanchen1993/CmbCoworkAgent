import { useState, type JSX } from "react"
import { ChevronDown, ChevronRight, ChevronUp, Loader2, MessageSquareText } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { useThreadRemoteAccess } from "@/lib/builtin-robot-remote-access"
import { cn } from "@/lib/utils"

interface ThreadRemoteAccessSwitcherProps {
  access: NonNullable<ReturnType<typeof useThreadRemoteAccess>>
  onOpenSettings?: () => void
}

export function ThreadRemoteAccessBadge({
  collapsed = false
}: {
  collapsed?: boolean
}): JSX.Element {
  const badge = (
    <span
      role={collapsed ? undefined : "status"}
      aria-label={collapsed ? undefined : "当前会话已接入招乎"}
      className="inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full bg-status-nominal/15 px-1 text-[10px] font-normal leading-none text-status-nominal"
    >
      <MessageSquareText className="size-2.5" />
      招乎
      {collapsed && <ChevronUp className="size-2.5" />}
    </span>
  )
  if (collapsed) return badge
  return (
    <TooltipProvider delayDuration={180}>
      <Tooltip>
        <TooltipTrigger asChild>{badge}</TooltipTrigger>
        <TooltipContent side="top" sideOffset={6}>
          当前会话已接入招乎
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export function ThreadRemoteAccessSwitcher({
  access,
  onOpenSettings
}: ThreadRemoteAccessSwitcherProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const { enabled, grant, loading, pending, loadError } = access
  const triggerLabel = enabled ? "已接入招乎" : "接入招乎"
  const triggerValue = pending
    ? "处理中"
    : loading
      ? "读取中"
      : loadError
        ? "状态异常"
        : enabled
          ? "已接入"
          : "未接入"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title={`当前会话：${triggerLabel}`}
          aria-label={`当前会话：${triggerLabel}`}
          className="h-8 gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60"
        >
          <span className={cn("grid size-5 place-items-center", enabled && "text-primary")}>
            {loading || pending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <MessageSquareText className="size-3.5" />
            )}
          </span>
          <span className="font-medium text-foreground">招乎接入</span>
          <span
            className={cn(
              "ml-auto text-[11px] font-medium",
              loadError ? "text-status-warning" : enabled ? "text-primary" : "text-muted-foreground"
            )}
          >
            {triggerValue}
          </span>
          <ChevronDown className="size-3 opacity-70" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[300px] max-w-[calc(100vw-32px)] overflow-hidden rounded-xl border-border/70 bg-popover p-1.5 shadow-xl"
        align="start"
        side="left"
        sideOffset={8}
      >
        <div className="flex items-center gap-3 rounded-lg bg-background-interactive/45 px-3 py-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <MessageSquareText className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-foreground">接入当前会话</div>
            <div className="mt-0.5 text-[10px] leading-4 text-muted-foreground">
              {access.botWorkBlocked ?? "开启后，可从招乎查看并继续此会话"}
            </div>
          </div>
          <Switch
            aria-label="允许招乎访问当前会话"
            checked={enabled}
            disabled={access.toggleDisabled}
            onCheckedChange={(checked) => void access.setRemoteAccess(checked)}
            className="disabled:opacity-100"
          />
        </div>

        <div className="space-y-1.5 pt-1.5">
          {!enabled && !access.routeAvailable && (
            <div className="rounded-lg border border-status-warning/30 bg-status-warning/5 px-3 py-2 text-[10px] leading-4 text-muted-foreground">
              {loadError ?? access.routeReason ?? "正在读取招乎连接状态…"}
            </div>
          )}

          {grant && grant.state === "suspended" && grant.suspendReason && (
            <div className="rounded-lg border border-status-warning/30 bg-status-warning/5 px-3 py-2 text-[10px] leading-4 text-muted-foreground">
              当前授权已暂停：{grant.suspendReason}
            </div>
          )}
        </div>

        {onOpenSettings && (
          <button
            type="button"
            onClick={() => {
              onOpenSettings()
              setOpen(false)
            }}
            className="mt-1 flex h-8 w-full items-center rounded-lg px-3 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            招乎机器人管理
            <ChevronRight className="ml-auto size-3 opacity-70" />
          </button>
        )}
      </PopoverContent>
    </Popover>
  )
}
