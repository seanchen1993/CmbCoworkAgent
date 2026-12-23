import { useId, type ReactNode, type Ref } from "react"
import { FolderOpen, PanelRight } from "lucide-react"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import { BotAvatar } from "./BotAvatar"
import { BotExecutionDetailsToggle } from "./BotExecutionDetailsToggle"

const connectionLabels = { online: "招乎", offline: "离线", revoked: "已解除接入" }

export function BotConversationTitle({
  title, label, open, onToggle, connection, children
}: {
  title: string
  label: string
  open: boolean
  onToggle(): void
  connection?: { state: keyof typeof connectionLabels; label: string }
  children: ReactNode
}) {
  const statusId = useId()
  const status = connection?.label
  return (
    <>
      <button type="button" className="bot-title-pill" title={status ? `${title} · ${status}` : title}
        aria-label={label} aria-describedby={status ? statusId : undefined} aria-expanded={open} onClick={onToggle}>
        {children}
        {connection && (
          <span className="bot-title-connection" data-connection={connection.state} aria-hidden="true">
            <span className="bot-title-connection-label">{connectionLabels[connection.state]}</span>
          </span>
        )}
      </button>
      {status && <span id={statusId} className="sr-only" role="status">{status}</span>}
    </>
  )
}

export function BotConversationHeader({
  bot, hostId, projectTitle, personalImConnected, heading, actions, children, open, onToggle, triggerRef
}: {
  bot: BotDefinition
  hostId: string
  projectTitle?: string
  personalImConnected?: boolean
  heading?: ReactNode
  actions?: ReactNode
  children?: ReactNode
  open: boolean
  onToggle(): void
  triggerRef: Ref<HTMLButtonElement>
}) {
  return (
    <header className="bot-chat-header bot-personal-header" data-task={Boolean(heading) || undefined}>
      {heading ?? (
        <BotConversationTitle
          connection={personalImConnected === undefined ? undefined : {
            state: personalImConnected ? "online" : "offline",
            label: personalImConnected ? "已连接招乎" : "招乎已离线"
          }}
          title={projectTitle ? `${projectTitle} · 负责 Bot：${bot.name}` : bot.name}
          label={open ? "关闭 Bot 详情" : "查看 Bot 详情"} open={open} onToggle={onToggle}>
          {projectTitle && <>
            <FolderOpen size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="bot-project-title">{projectTitle}</span>
          </>}
          <BotAvatar animated={false} color={bot.color} shape={bot.shape} size={28} />
          <span>{bot.name}</span>
        </BotConversationTitle>
      )}
      <div className="bot-personal-header-actions">
        {actions ?? <BotExecutionDetailsToggle hostId={hostId} compact />}
        {children}
        <button type="button" className="bot-icon-button" ref={triggerRef}
          aria-label={open ? "关闭详情" : "打开详情"} aria-expanded={open} onClick={onToggle}>
          <PanelRight size={19} />
        </button>
      </div>
    </header>
  )
}
