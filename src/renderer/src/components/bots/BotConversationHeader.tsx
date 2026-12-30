import { useId, useRef, useState, type ReactNode, type Ref } from "react"
import { createPortal } from "react-dom"
import { FolderOpen, Info, MessageCircle, PanelRight, UsersRound } from "lucide-react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import { BotAvatar } from "./BotAvatar"
import { BotExecutionDetailsToggle } from "./BotExecutionDetailsToggle"
import { BotProjectGuide } from "./BotProjectGuide"

type TitleChannels = {
  dm?: { connected: boolean }
  group?: { connected: boolean; state?: "active" | "revoked" }
}

function titleConnections(channels?: TitleChannels) {
  if (channels?.group?.state === "revoked")
    return [{ kind: "group", state: "revoked", label: "已解除接入", status: "招乎群聊已解除接入" }]
  const both = !!channels?.dm && !!channels.group
  return (["dm", "group"] as const).flatMap(kind => {
    const channel = channels?.[kind]
    if (!channel) return []
    const name = kind === "dm" ? "私聊" : "群聊"
    return [{
      kind,
      state: channel.connected ? "online" : "offline",
      label: channel.connected ? (both ? name : "招乎" + name) : name + "离线",
      status: "招乎" + name + (channel.connected ? "在线" : "离线")
    }]
  })
}

export function BotConversationTitle({
  title, label, open, onToggle, channels, children
}: {
  title: string
  label: string
  open: boolean
  onToggle(): void
  channels?: TitleChannels
  children: ReactNode
}) {
  const statusId = useId()
  const connections = titleConnections(channels)
  const status = connections.map(connection => connection.status).join("，")
  return (
    <>
      <button type="button" className="bot-title-pill" title={status ? `${title} · ${status}` : title}
        aria-label={label} aria-describedby={status ? statusId : undefined} aria-expanded={open} onClick={onToggle}>
        {children}
        {connections.map(connection => (
          <span key={connection.kind} className="bot-title-connection" data-channel={connection.kind}
            data-connection={connection.state} aria-hidden="true">
            <span className="bot-title-connection-label">{connection.label}</span>
            {connection.kind === "dm" ? <MessageCircle size={13} /> : <UsersRound size={13} />}
          </span>
        ))}
      </button>
      {status && <span id={statusId} className="sr-only" role="status">{status}</span>}
    </>
  )
}

export function ProjectConversationHint({ className = "" }: { className?: string }) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <Tooltip>
      <TooltipTrigger
        ref={trigger}
        type="button"
        aria-label="项目对话说明"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={`grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-inherit ${className}`}
      >
        <Info size={15} aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="bottom" className="bot-control-tooltip max-w-[18em]">
        当前项目的对话上下文、任务和工作区独立于 Bot 的其他对话。
        <span className="mt-1 block font-medium">点击查看 Bot 与项目的关系</span>
      </TooltipContent>
      <BotProjectGuide open={open} onClose={() => setOpen(false)} returnFocus={trigger} />
    </Tooltip>
  )
}

export function BotConversationHeader({
  bot, hostId, projectTitle, actionsContainer, channels, heading, actions, children, open, onToggle, triggerRef
}: {
  bot: BotDefinition
  hostId: string
  projectTitle?: string
  actionsContainer?: HTMLDivElement | null
  channels?: TitleChannels
  heading?: ReactNode
  actions?: ReactNode
  children?: ReactNode
  open: boolean
  onToggle(): void
  triggerRef: Ref<HTMLButtonElement>
}) {
  const controls = (
    <div className="bot-personal-header-actions">
      {actions ?? <BotExecutionDetailsToggle hostId={hostId} compact />}
      {children}
      <button type="button" className="bot-icon-button" ref={triggerRef}
        aria-label={open ? "关闭详情" : "打开详情"} aria-expanded={open} onClick={onToggle}>
        <PanelRight size={19} />
      </button>
    </div>
  )
  // The board passes null until its toolbar mounts. Only standalone chats own a header.
  if (actionsContainer !== undefined) return actionsContainer && createPortal(controls, actionsContainer)

  const title = (
    <BotConversationTitle
      channels={channels}
      title={projectTitle ? `${projectTitle} · 负责 Bot：${bot.name}` : bot.name}
      label={open ? "关闭 Bot 详情" : "查看 Bot 详情"} open={open} onToggle={onToggle}>
      {projectTitle && <>
        <FolderOpen size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="bot-project-title">{projectTitle}</span>
      </>}
      <BotAvatar animated={false} color={bot.color} shape={bot.shape} size={28} />
      <span>{bot.name}</span>
    </BotConversationTitle>
  )
  return (
    <header className="bot-chat-header bot-personal-header" data-task={Boolean(heading) || undefined}>
      {heading ?? (projectTitle ? (
        <div className="col-start-2 flex min-w-0 max-w-full items-center gap-1 justify-self-center [&>.bot-title-pill]:min-w-0">
          {title}
          <ProjectConversationHint />
        </div>
      ) : title)}
      {controls}
    </header>
  )
}
