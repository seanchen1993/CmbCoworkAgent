import { useId, useMemo, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { ProjectImBindingDialog, type CreateProjectImOptions } from "./ProjectImBindingDialogs"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BoardBotProfile } from "../../../../shared/bots/work"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { BotAvatar } from "../bots/BotAvatar"
import { cn } from "@/lib/utils"
import { botErrorMessage } from "@/lib/bot-error-message"
import { useBoardBots, useBoardRead, useProjectBotConfig } from "./use-task-board"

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
  | { mode: "create"; defaultBotId: string; onChange(botId: string): void;
      imOptions: CreateProjectImOptions; onImOptionsChange(options: CreateProjectImOptions): void }
  | { mode: "edit"; projectId: string; projectName?: string }
)

export function ProjectBotBindingSection(props: BindingProps) {
  const { client, disabled, portalContainer, triggerClassName, variant = "default" } = props
  const harnessCard = variant === "harness-card"
  const { value: bots, error: botsError } = useBoardBots(client)
  const config = useProjectBotConfig(client, props.mode === "edit" ? props.projectId : undefined)
  const [saving, setSaving] = useState(false)
  const [dialog, setDialog] = useState<{ kind: "group" | "dm"; replaceBindingId?: string }>()
  const [confirmUnbind, setConfirmUnbind] = useState(false)
  const id = useId()
  const locked = config.value?.hasTaskHistory === true
  const value = props.mode === "create" ? props.defaultBotId : config.value?.defaultBotId ?? ""
  const needsImSnapshot = Boolean(props.mode === "edit" && value && client.im && client.projectConfig)
  const readImSnapshot = useMemo(() => needsImSnapshot ? () => client.snapshot() : null, [client, needsImSnapshot])
  const { value: snapshot, error: imError } = useBoardRead(client, readImSnapshot, "无法读取 Bot 招乎接入。")
  const bot = snapshot?.bots.find(candidate => candidate.id === value)
  const group = config.value?.imChannels?.find(channel => channel.channelType === "group" && channel.state === "active")
  const dm = config.value?.imChannels?.find(channel => channel.channelType === "dm")
  const dmActive = dm?.syncEnabled === true && dm.state === "active"
  const runIm = async (action: () => Promise<NonNullable<typeof config.value>>) => {
    setSaving(true)
    try {
      await action()
      config.refresh()
    } catch (cause) {
      toast.error(botErrorMessage(cause, "无法保存招乎接入。"))
    } finally {
      setSaving(false)
    }
  }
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
        {props.mode === "edit" && value && !locked &&
          <p className="text-xs text-muted-foreground">更换或解除绑定会保留原 Bot 的项目记忆，重新绑定原 Bot 后可继续管理。</p>}
        {harnessCard && locked && <p className="text-xs text-muted-foreground">该项目已有任务历史，一期暂不支持更换负责 Bot</p>}
        {(botsError || config.error || imError) && <p role="alert" className="text-xs text-destructive">{botsError || config.error || imError}</p>}
      </div>
      {value && bots?.some(candidate => candidate.id === value) && client.im && client.projectConfig && props.mode === "create" && <fieldset className="mt-4 grid gap-2 text-sm" disabled={disabled}>
        <legend className="mb-2 font-medium">招乎接入</legend>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={props.imOptions.dm}
            onChange={event => props.onImOptionsChange({ ...props.imOptions, dm: event.target.checked })} />
          开启本人招乎私聊同步
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={props.imOptions.group}
            onChange={event => props.onImOptionsChange({ ...props.imOptions, group: event.target.checked })} />
          创建后绑定项目专属招乎群
        </label>
      </fieldset>}
      {client.im && client.projectConfig && props.mode === "edit" && config.value && <div className="mt-4 space-y-3 border-t border-border pt-3">
        <h3 className="text-sm font-medium">招乎接入</h3>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm">项目专属招乎群</p>
            <p className="truncate text-xs text-muted-foreground">
              {group ? `${group.label || "已接入招乎群"} · ${group.connected ? "在线" : "离线"}` : "未接入"}
            </p>
          </div>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="outline" disabled={disabled || saving || !bot}
              onClick={() => setDialog({ kind: "group", replaceBindingId: group?.externalBindingId })}>
              {group ? "换绑" : "绑定招乎群"}
            </Button>
            {group && <Button type="button" size="sm" variant="outline" disabled={disabled || saving}
              onClick={() => setConfirmUnbind(true)}>解绑</Button>}
          </div>
        </div>
        {group && confirmUnbind && <div className="space-y-2 rounded-md border border-border p-2">
          <p className="text-xs">解绑后会保留项目记忆、项目任务和待回答的问题。</p>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="destructive" disabled={disabled || saving} onClick={() => {
              setConfirmUnbind(false)
              void runIm(() => client.projectConfig!.unbindSpaceImGroup(props.projectId))
            }}>确认解绑</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmUnbind(false)}>取消</Button>
          </div>
        </div>}
        <div className="flex items-start justify-between gap-3">
          <div>
            <label className="text-sm" htmlFor={id + "-dm"}>本人私聊同步</label>
            <p className="text-xs text-muted-foreground">开启后，任务阻塞、待验收、完成时推送带 [项目名] 前缀的卡片到本人私聊。</p>
          </div>
          <Switch id={id + "-dm"} checked={dmActive} disabled={disabled || saving || (!dmActive && !bot)}
            onCheckedChange={enabled => {
              if (enabled && !snapshot?.personalIm?.some(item => item.botId === value)) setDialog({ kind: "dm" })
              else void runIm(() => client.projectConfig!.setSpaceImDmSync(props.projectId, enabled))
            }} />
        </div>
        {dialog && bot && <ProjectImBindingDialog client={client} bot={bot} onClose={() => setDialog(undefined)}
          target={{ projectId: props.projectId, projectName: props.projectName || props.projectId,
            spaceId: config.value.spaceId, initialKind: dialog.kind, replaceBindingId: dialog.replaceBindingId,
            onBound: async () => {
              if (dialog.kind === "dm") await client.projectConfig!.setSpaceImDmSync(props.projectId, true)
              setDialog(undefined)
              config.refresh()
            } }} />}
      </div>}
    </section>
  )
}
