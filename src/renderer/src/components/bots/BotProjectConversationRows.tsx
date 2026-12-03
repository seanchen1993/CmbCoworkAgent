import { Folder, MessageCircle } from "lucide-react"
import type { BotProjectConversation } from "../../../../shared/bots/contracts"
import { SidebarTime } from "./BotImConversationRows"

export function BotProjectConversationRows({ conversations, selectedProjectId, onSelect }: {
  conversations: readonly BotProjectConversation[]
  selectedProjectId?: string
  onSelect(projectId: string): void
}) {
  return conversations.map(project => (
    <button key={project.projectId} type="button" className="bot-list-item pl-7"
      aria-label={`项目 · ${project.projectName}`}
      data-selected={selectedProjectId === project.projectId}
      onClick={() => onSelect(project.projectId)}>
      <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="bot-list-heading">
          <span className="bot-list-name">项目 · {project.projectName}</span>
          {project.groupLabel && <MessageCircle className="size-3 shrink-0 text-muted-foreground" aria-label="已绑定招乎群" />}
          <SidebarTime value={project.activity?.updatedAt} />
        </span>
        {project.activity?.preview && <span className="bot-list-preview">{project.activity.preview}</span>}
      </span>
      {project.unread && <span className="bot-unread-dot" aria-label="未读动态" />}
    </button>
  ))
}
