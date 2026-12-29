import { useMemo, useRef, useState, type ReactNode } from "react"
import {
  ArrowLeft, ArrowRightLeft, ArrowUpRight, Bell, ChevronDown, History, Info, LockKeyhole,
  MessageCircle, MessagesSquare, Monitor, MoreHorizontal, Plus, Search, Send, Settings2, Unlink, UsersRound
} from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotMessageChannels, MessageChannel } from "@/lib/bot-message-channels"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import type { BotProjectConfig } from "../../../../shared/bots/work"
import { BotAvatar } from "./BotAvatar"
import { BotDetailRow } from "./BotDetailsPane"
import { BotImGroupMembers } from "./BotImGroupMembers"
import { BotGroupSyncOptions } from "./BotImGroupConnection"
import "./bot-im-channel-dialog.css"
import "./bot-message-channels.css"

export function BotChannelEntry({ channels, onOpen }: { channels: BotMessageChannels; onOpen(): void }) {
  return <BotDetailRow icon={<MessagesSquare size={16} aria-hidden />} label="消息渠道" aria-haspopup="dialog"
    description={channels.summary} onClick={onOpen} />
}

type Action = { type: "settings" | "members" | "disconnect"; item: MessageChannel }
type Props = {
  client: BotClient
  bot: BotDefinition
  channels: BotMessageChannels
  project?: { config: BotProjectConfig; title: string; refresh(): void }
  onClose(): void
  onSetup(kind: "dm" | "group", groupId?: string): void
  onVisit?(groupId: string): void
}

function ChannelRow({ icon, name, online, note, children }: {
  icon: ReactNode; name: string; online?: boolean; note?: string; children: ReactNode
}) {
  return <div className="bot-channel-row">
    <span className="bot-channel-icon" aria-hidden>{icon}</span>
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-2">
        <span className="truncate text-[15px] font-medium" title={name}>{name}</span>
        {online !== undefined && <span className="bot-channel-state" data-online={online}>{online ? "在线" : "离线"}</span>}
      </div>
      {note && <p className="bot-channel-note">{note}</p>}
    </div>
    {children}
  </div>
}

function groupNotice({ group, linkedMain, independent, toGroup, toDm, unavailable, legacy }: BotMessageChannels) {
  if (legacy) return "此对话沿用旧版群接入，解除后可以恢复私聊。"
  if (unavailable) return "招乎群的接入状态正在更新，请确认连接后再发送。"
  if (toGroup && group) return `App 和接入本会话的招乎私聊消息、附件及 Bot 回复都会同步到「${group.name}」，群成员可见。`
  if (linkedMain) return "群里 @Bot 时，回复可能参考接群前的私聊记录。"
  if (independent.length) return "各群独立对话，主对话的新消息不会发到这些群。"
  if (toDm) return "Bot 回复和交付的文件会同步到本人私聊。你在 App 发送的文字和附件不会转发到私聊。"
  return "当前 App 对话不会逐条同步到招乎。"
}

const PAGE = 8
export function BotMessageChannelsDialog({ client, bot, channels, project, onClose, onSetup, onVisit }: Props) {
  const { dm, group, independent, linkedMain, legacy } = channels
  const [action, setAction] = useState<Action>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [query, setQuery] = useState("")
  const [limit, setLimit] = useState(PAGE)
  const title = useRef<HTMLHeadingElement>(null)
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase()
    return term ? independent.filter(item => item.name.toLowerCase().includes(term)) : independent
  }, [independent, query])
  const api = client.im!
  const disabled = !!(bot.archived || bot.deleting)
  const select = (next?: Action) => {
    setError("")
    setAction(next)
    title.current?.focus({ preventScroll: true })
  }
  const disconnect = async (item: MessageChannel) => {
    setSaving(true)
    setError("")
    try {
      const changed = "接入已变化，请返回消息渠道核对后重试。"
      if (project && client.projectConfig) {
        const { config } = project
        const latest = await client.projectConfig.get(config.projectId)
        const link = latest?.imChannels?.find(c => c.channelType === item.kind && c.state === "active")
        const original = config.imChannels?.find(c => c.channelType === item.kind)
        if (latest?.defaultBotId !== bot.id || !link?.bindingId || link.bindingId !== original?.bindingId ||
            link.updatedAt !== original.updatedAt) throw new Error(changed)
        await client.projectConfig.unbindSpaceImChannel(config.projectId, item.kind)
        project.refresh()
      } else {
        if (project || !item.bindingId || item.version === undefined) throw new Error(changed)
        await api.revoke(bot.id, item.bindingId, item.version, item.conversation?.id)
      }
      select()
    } catch (cause) {
      setError(botErrorMessage(cause, "无法解除接入，请检查招乎连接后重试。"))
    } finally { setSaving(false) }
  }
  const row = (item: MessageChannel, separate = false) => {
    const isGroup = item.kind === "group"
    const context = isGroup && !separate ? "招乎群 · " : ""
    const manage = () => {
      if (!project && item.conversation) onSetup("group", item.conversation.id)
      else if (!isGroup) onSetup("dm")
      else select({ type: "settings", item })
    }
    return <ChannelRow key={item.conversation?.id ?? item.kind} name={item.name} online={item.connected}
      icon={isGroup ? <UsersRound /> : <MessageCircle />} note={context + item.mode}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="bot-icon-button" aria-label={`管理${item.name}`}><MoreHorizontal size={19} /></button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-bot-popup data-bot-settings align="end" className="bot-workspace-menu z-[80] min-w-40 rounded-xl">
          {separate && item.conversation && onVisit &&
            <DropdownMenuItem onSelect={() => onVisit(item.conversation!.id)}><ArrowUpRight />打开群对话</DropdownMenuItem>}
          <DropdownMenuItem onSelect={manage}><Settings2 />
            {!isGroup ? "管理私聊接入" : project ? "群同步方式" : "群设置与同步方式"}
          </DropdownMenuItem>
          {project && isGroup && item.conversation && item.version !== undefined && api.searchGroupMembers &&
            <DropdownMenuItem disabled={disabled || !item.connected} onSelect={() => select({ type: "members", item })}>
              <UsersRound />群成员
            </DropdownMenuItem>}
          {project && isGroup && <DropdownMenuItem disabled={disabled || !item.bindingId} onSelect={() => onSetup("group")}>
            <ArrowRightLeft />换绑招乎群</DropdownMenuItem>}
          {(project || (item.bindingId && item.version !== undefined)) && <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-destructive" onSelect={() => select({ type: "disconnect", item })}>
              <Unlink />解除接入
            </DropdownMenuItem>
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
    </ChannelRow>
  }
  const item = action?.item
  const active = item?.kind === "dm" ? dm : item?.conversation?.id === group?.conversation?.id
    ? group : independent.find(c => c.conversation?.id === item?.conversation?.id)
  const outdated = item && (!active || item.bindingId !== active.bindingId || item.version !== active.version)
  const back = () => select()
  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose() }}>
    <DialogContent data-bot-popup data-bot-settings className="bot-channel-dialog"
      onEscapeKeyDown={event => {
        event.stopPropagation()
        if (action) { event.preventDefault(); if (!saving) back() }
      }}>
      <header>
        <DialogTitle ref={title} tabIndex={-1} className="flex items-center gap-2 text-xl outline-none">
          {action && <button type="button" className="bot-icon-button" disabled={saving} onClick={back} aria-label="返回消息渠道">
            <ArrowLeft size={17} /></button>}
          {action?.type === "disconnect" ? "解除接入" : action?.type === "members" ? "群成员" : action ? "同步方式" : "消息渠道"}
        </DialogTitle>
        <DialogDescription className="mt-2 flex min-w-0 items-center gap-2 text-[13px]">
          <BotAvatar color={bot.color} shape={bot.shape} size={19} animated={false} />
          <span className="truncate" title={bot.name}>{bot.name}</span>
          <span className="shrink-0">·</span><span className="min-w-0 truncate" title={project?.title}>{project?.title ?? "主对话"}</span>
        </DialogDescription>
      </header>
      <div className="bot-channel-body" key={action?.type ?? "list"}>
        {outdated ? <p role="alert">接入已变化，请返回消息渠道重新选择。</p> : item && action ? (
          action.type === "disconnect" ? <>
            <p className="break-words">确认解除「{item.name}」的接入？解除后将停止通过该渠道收发消息，已有聊天记录和任务会保留。</p>
            {error && <p className="mt-3 text-destructive" role="alert">{error}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button className="bot-channel-button" disabled={saving} onClick={back}>取消</button>
              <button className="bot-channel-button" data-danger disabled={saving} onClick={() => void disconnect(item)}>
                {saving ? "正在解绑…" : "确认解绑"}
              </button>
            </div>
          </> : action.type === "members" && active?.conversation && active.version !== undefined ?
            active.connected ? <BotImGroupMembers client={client} bindingId={active.conversation.id} bindingVersion={active.version} />
              : <p role="status">本群连接已断开，请重新接入后再查看成员。</p>
          : item.kind === "group" && active?.conversation && api.setPublicationMode ?
            <BotGroupSyncOptions group={active.conversation} busy={saving}
              mode={active.conversation.publicationMode ?? "key_updates"}
              saveMode={mode => api.setPublicationMode!(bot.id, active.conversation!.id, mode)} />
          : <p className="break-words">{item.name} · {active?.mode}</p>
        ) : <>
          <h3 className="bot-channel-section">当前对话</h3>
          <div className="bot-channel-list">
            <ChannelRow icon={<Monitor />} name={project ? "App 项目对话" : "App 主对话"}>
              <span className="bot-channel-local">始终可用</span>
            </ChannelRow>
            {dm ? row(dm) : <ChannelRow icon={<MessageCircle />} name="招乎私聊"
              note={linkedMain || legacy ? "主对话已接群，解除群接入后可绑定私聊" : "未接入"}>
              {!linkedMain && !legacy && <button className="bot-channel-button" disabled={disabled}
                aria-label="接入招乎私聊" onClick={() => onSetup("dm")}>接入</button>}
            </ChannelRow>}
            {group ? row(group) : (project || linkedMain || legacy) && (
              <ChannelRow icon={<UsersRound />} name="招乎群" note={project ? "未接入" : "请在接入记录中核对连接"}>
                <button className="bot-channel-button" disabled={disabled} aria-label="接入招乎群" onClick={() => onSetup("group")}>
                  {project ? "接入" : "管理"}</button>
              </ChannelRow>
            )}
          </div>
          {channels.attention && <div className="bot-channel-pref">
            <Bell size={15} />待处理事项<span>优先{channels.attention === "dm" ? "招乎私聊" : "招乎群"}</span>
          </div>}
          {!project && <section>
            <div className="bot-channel-section">独立招乎群{independent.length > 0 && " " + independent.length}
              <button disabled={disabled} onClick={() => onSetup("group")}><Plus size={15} />接入群聊</button>
            </div>
            {(independent.length > PAGE || query) && <label className="bot-channel-search">
              <Search size={15} /><input type="search" value={query} placeholder="搜索群聊" aria-label="搜索群聊"
                onChange={event => { setQuery(event.target.value); setLimit(PAGE) }} />
            </label>}
            {!!matches.length && <div className="bot-channel-list">{matches.slice(0, limit).map(c => row(c, true))}</div>}
            {!matches.length && <p className="bot-channel-note">{query ? "没有匹配的群聊" : "接入后，每个群都有独立的对话。"}</p>}
            {matches.length > limit && <button className="bot-channel-link" onClick={() => setLimit(n => n + PAGE)}>加载更多群聊</button>}
          </section>}
          <div className="bot-channel-tip">
            {channels.toGroup ? <Send /> : independent.length ? <LockKeyhole /> : <Info />}
            <span>{groupNotice(channels)}</span>
          </div>
          <div className="bot-channel-footer">
            <details>
              <summary>同步说明 <ChevronDown size={14} /></summary>
              <p className="bot-channel-note">
                {project ? "招乎群里的消息在原群回复。本人私聊与 App 共用本项目会话，是否发群取决于招乎群的同步方式。" :
                  linkedMain ? "接群前的私聊记录可能用于群内回复。解除当前群接入后，可重新绑定招乎私聊。" :
                    "招乎私聊一次只接入一个会话。可在各群的招乎群设置中切换。"}
              </p>
            </details>
            {!project && <button className="bot-channel-link" onClick={() => onSetup(linkedMain ? "group" : "dm")}>
              <History size={14} />接入记录</button>}
          </div>
        </>}
      </div>
    </DialogContent>
  </Dialog>
}
