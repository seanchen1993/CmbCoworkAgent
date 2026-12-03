import { useId, useState } from "react"
import { toast } from "sonner"
import type { BoardBotProfile } from "../../../../shared/bots/work"
import type { BotClient } from "../../../../shared/bots/contracts"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { BotAvatar } from "../bots/BotAvatar"
import { cn } from "@/lib/utils"
import { botErrorMessage } from "@/lib/bot-error-message"
import { useBoardBots, useProjectBotConfig } from "./use-task-board"

const EMPTY_BOT = "__no_project_bot__"

type BotPickerLayout = { portalContainer?: HTMLElement | null; triggerClassName?: string }

export function BotPicker({ bots, id, value, onChange, optional, disabled, portalContainer, triggerClassName }: BotPickerLayout & {
  bots: BoardBotProfile[]
  id: string
  value: string
  onChange(value: string): void
  optional?: boolean
  disabled?: boolean
}) {
  const available = bots.filter(bot => (!bot.archived && !bot.deleting) || bot.id === value)
  return (
    <Select value={value || (optional ? EMPTY_BOT : "")} onValueChange={next => onChange(next === EMPTY_BOT ? "" : next)} disabled={disabled}>
      <SelectTrigger id={id} className={cn("w-full bg-background text-foreground", triggerClassName)}>
        <SelectValue placeholder="选择负责 Bot">{value && !available.some(bot => bot.id === value) ? "当前负责 Bot" : undefined}</SelectValue>
      </SelectTrigger>
      <SelectContent container={portalContainer} className="z-[70]">
        {optional && <SelectItem value={EMPTY_BOT}>暂不绑定</SelectItem>}
        {available.map(bot => (
          <SelectItem key={bot.id} value={bot.id} disabled={bot.archived || bot.deleting}>
            <span className="inline-flex items-center gap-2">
              <BotAvatar color={bot.color} shape={bot.shape} size={20} animated={false} />
              {bot.name}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

type BindingProps = BotPickerLayout & {
  client: BotClient
  disabled?: boolean
  variant?: "default" | "harness-card"
} & (
  | { mode: "create"; defaultBotId: string; onChange(botId: string): void }
  | { mode: "edit"; projectId: string }
)

export function ProjectBotBindingSection(props: BindingProps) {
  const { client, disabled, portalContainer, triggerClassName, variant = "default" } = props
  const harnessCard = variant === "harness-card"
  const { value: bots, error: botsError } = useBoardBots(client)
  const config = useProjectBotConfig(client, props.mode === "edit" ? props.projectId : undefined)
  const [saving, setSaving] = useState(false)
  const id = useId()
  const locked = config.value?.hasTaskHistory === true
  const value = props.mode === "create" ? props.defaultBotId : config.value?.defaultBotId ?? ""
  const change = async (botId: string) => {
    if (props.mode === "create") {
      props.onChange(botId)
      return
    }
    if (!client.projectConfig || saving || locked || botId === value) return
    setSaving(true)
    try {
      if (botId) await client.projectConfig.set(props.projectId, botId)
      else await client.projectConfig.clear(props.projectId)
    } catch (cause) {
      toast.error(botErrorMessage(cause, "保存负责 Bot 失败。"))
    } finally {
      config.refresh()
      setSaving(false)
    }
  }
  return (
    <section className={harnessCard ? "rounded-md border border-border bg-muted/30 p-3" : undefined}>
      {harnessCard && <div className="mb-3 text-sm font-semibold">项目 Bot 配置</div>}
      <div className="grid gap-2">
        <label className={harnessCard ? "text-xs font-medium text-muted-foreground" : "text-sm font-medium"} htmlFor={id}>
          负责 Bot
        </label>
        <BotPicker id={id} bots={bots ?? []} value={value} onChange={id => void change(id)} optional
          portalContainer={portalContainer} triggerClassName={cn(harnessCard && "h-9", triggerClassName)}
          disabled={disabled || saving || locked || !bots || !client.projectConfig ||
            (props.mode === "edit" && config.value === undefined)} />
        {locked && <p className="text-xs text-muted-foreground">该项目已有任务历史，一期暂不支持更换负责 Bot</p>}
        {(botsError || config.error) && <p role="alert" className="text-xs text-destructive">{botsError || config.error}</p>}
      </div>
    </section>
  )
}
