import { useEffect, useRef, useState } from "react"
import { ChevronRight, Info, Settings2 } from "lucide-react"
import { toast } from "sonner"
import { botErrorMessage } from "@/lib/bot-error-message"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { BotImClient, BotImNotificationSettings } from "../../../../shared/bots/im-channel"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { useBotViewStore, type BotSurfacePreference } from "../bots/view-store"
import { BotProjectGuide } from "../bots/BotProjectGuide"

const SURFACES = [
  { value: "board", label: "任务视图", notice: "任务视图有待处理事项" },
  { value: "bots", label: "Bots", notice: "Bots 有未读消息" }
] as const

const PREFERENCE_OPTIONS: ReadonlyArray<{ value: BotSurfacePreference; label: string }> = [
  { value: "remember", label: "沿用上次" },
  { value: "board", label: "任务视图" },
  { value: "bots", label: "Bots" }
]

const NOTIFICATIONS = [
  {
    kind: "appChat",
    label: "Bot 对话",
    hint: "同步你在 App 主对话或项目对话中发出的消息和 Bot 的回复。开启群聊后，群成员也能看到这些内容。"
  },
  {
    section: "普通任务",
    kind: "taskProgress",
    label: "任务进展",
    hint: "任务受阻、待验收或完成时通知。群聊还会收到交期变更。已通知过进展的任务取消时也会提醒。"
  },
  {
    section: "项目模式",
    kind: "attention",
    label: "待处理事项",
    hint: "回答问题、阶段审批和托管重试确认只发往一个渠道。只接入一个渠道时发往该渠道，App 中始终可以处理。"
  },
  { kind: "featureProgress", label: "特性进展", hint: "特性完成、托管失败或停止、预约失败或错过预约时通知。" },
  { kind: "featureReply", label: "Agent 每轮回复", hint: "接收特性会话中 Agent 每轮执行结束后的最终回复。" }
] as const
const CHANNELS = { group: "群聊", dm: "本人私聊" } as const

function NotificationSettings({ im }: { im: BotImClient }) {
  const [settings, setSettings] = useState<BotImNotificationSettings>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    void im
      .getNotificationSettings()
      .then((value) => {
        if (active) setSettings(value)
      })
      .catch((cause) => {
        if (active) setError(botErrorMessage(cause, "无法读取招乎通知设置。"))
      })
    return () => {
      active = false
    }
  }, [im])
  const save = async (...args: Parameters<BotImClient["setNotification"]>) => {
    setSaving(true)
    try {
      setSettings(await im.setNotification(...args))
    } catch (cause) {
      toast.error(botErrorMessage(cause, "无法保存招乎通知设置。"))
    } finally {
      setSaving(false)
    }
  }
  if (error) return <p role="alert" className="text-xs text-destructive">{error}</p>
  if (!settings) return <p role="status" className="text-xs text-muted-foreground">正在读取…</p>
  return (
    <TooltipProvider delayDuration={200}>
      <div className="grid grid-cols-[minmax(0,1fr)_4rem_4rem] items-center text-[13px]">
        <h3 className="text-sm font-semibold">通过招乎接收</h3>
        {Object.values(CHANNELS).map((label) => (
          <span key={label} className="text-center text-xs text-muted-foreground">
            {label}
          </span>
        ))}
        {NOTIFICATIONS.map((row) => (
          <div key={row.kind} className="contents">
            {"section" in row && (
              <h4 className="col-span-full mt-3 mb-1 flex items-center gap-3 font-semibold text-foreground">
                {row.section}
                <span aria-hidden="true" className="h-px flex-1 bg-foreground/10 dark:bg-white/15" />
              </h4>
            )}
            <Tooltip>
              <TooltipTrigger className="ml-3 flex min-h-9 items-center gap-1.5 justify-self-start rounded text-left focus-visible:ring-2 focus-visible:ring-ring">
                {row.label}
                <Info className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent className="bot-control-tooltip max-w-64">{row.hint}</TooltipContent>
            </Tooltip>
            {row.kind === "attention" ? (
              <div className="col-span-2 grid grid-cols-2 rounded-lg bg-foreground/[0.06] p-0.5 dark:bg-white/10" role="group" aria-label="待处理事项优先渠道">
                {(["group", "dm"] as const).map((channel) => (
                  <button
                    type="button"
                    key={channel}
                    disabled={saving}
                    aria-pressed={settings.attention === channel}
                    className="rounded-md py-1 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-sm"
                    onClick={() => void save("attention", channel, true)}
                  >
                    {channel === "group" ? "优先群聊" : "优先私聊"}
                  </button>
                ))}
              </div>
            ) : (
              (["group", "dm"] as const).map((channel) => (
                <Switch
                  key={channel}
                  className="justify-self-center"
                  aria-label={row.label + " · " + CHANNELS[channel]}
                  checked={settings[row.kind][channel]}
                  disabled={saving}
                  onCheckedChange={(enabled) => void save(row.kind, channel, enabled)}
                />
              ))
            )}
          </div>
        ))}
      </div>
    </TooltipProvider>
  )
}

export function BotSurfaceSwitcher({
  im,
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
  im?: BotImClient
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
  const settings = useRef<HTMLButtonElement>(null)
  const [panel, setPanel] = useState<"settings" | "guide" | null>(() =>
    useBotViewStore.getState().projectGuideSeen ? null : "guide"
  )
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
      <Popover open={panel === "settings"} onOpenChange={open => setPanel(open ? "settings" : null)}>
        <PopoverTrigger asChild>
          <Button
            ref={settings}
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-lg text-muted-foreground hover:text-foreground data-[state=open]:bg-foreground/10"
            aria-label="设置"
            title="设置"
          >
            <Settings2 className="size-4" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          data-bot-settings
          data-bot-popup
          onCloseAutoFocus={event => { if (panel === "guide") event.preventDefault() }}
          align="start"
          className="bot-workspace-menu max-h-[var(--radix-popover-content-available-height)] w-[min(22.5rem,calc(100vw-1rem))] overflow-y-auto rounded-xl"
          aria-label="设置"
        >
          <fieldset className="min-w-0">
            <legend className="mb-2 text-sm font-semibold">默认进入视图</legend>
            <div className="grid grid-cols-3 rounded-[10px] bg-foreground/[0.06] p-[3px] dark:bg-white/10">
              {PREFERENCE_OPTIONS.map((option) => (
                <label key={option.value} className="cursor-pointer">
                  <input
                    type="radio"
                    name="bot-surface-preference"
                    className="peer sr-only"
                    checked={preference === option.value}
                    onChange={() => onChangePreference(option.value)}
                  />
                  <span className="flex h-7 items-center justify-center rounded-[7px] text-xs font-medium text-muted-foreground transition-colors peer-checked:bg-white peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-ring hover:text-foreground dark:peer-checked:bg-white/15">
                    {option.label}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {surface === "board" && onToggleClosedColumns && (
            <label className="mt-3 flex cursor-pointer items-center justify-between gap-2 text-[13px]">
              显示已完成和已取消的任务
              <Switch checked={showClosedColumns} onCheckedChange={onToggleClosedColumns} />
            </label>
          )}
          {im && (
            <section className="mt-4 border-t border-border pt-4">
              <NotificationSettings im={im} />
            </section>
          )}
          <div className="mt-3 border-t border-border pt-2">
            <button type="button" aria-haspopup="dialog" onClick={() => setPanel("guide")}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-[13px] hover:bg-accent focus-visible:bg-accent">
              <Info size={16} aria-hidden="true" />
              了解 Bot 与项目
              <ChevronRight size={15} className="ml-auto text-muted-foreground" aria-hidden="true" />
            </button>
          </div>
        </PopoverContent>
      </Popover>
      <BotProjectGuide open={panel === "guide"} onClose={() => setPanel(null)} returnFocus={settings} />
    </div>
  )
}
