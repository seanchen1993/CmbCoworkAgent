import type { ReactNode, Ref } from "react"
import { FolderOpen, PanelRight } from "lucide-react"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import { BotAvatar } from "./BotAvatar"
import { BotExecutionDetailsToggle } from "./BotExecutionDetailsToggle"

export function BotConversationHeader({
  bot, hostId, projectTitle, heading, actions, children, open, onToggle, triggerRef
}: {
  bot: BotDefinition
  hostId: string
  projectTitle?: string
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
        <button type="button" className="bot-title-pill"
          title={projectTitle ? `${projectTitle} · 负责 Bot：${bot.name}` : bot.name}
          aria-label={open ? "关闭 Bot 详情" : "查看 Bot 详情"} aria-expanded={open} onClick={onToggle}>
          {projectTitle && <>
            <FolderOpen size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="bot-project-title">{projectTitle}</span>
          </>}
          <BotAvatar animated={false} color={bot.color} shape={bot.shape} size={28} />
          <span>{bot.name}</span>
        </button>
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
