import { ChevronDown, ChevronRight, Folder, FolderOpen, MessageCircle, Pin } from "lucide-react"
import type { BotDefinition, BotProjectConversation } from "../../../../shared/bots/contracts"
import { BotAvatar } from "./BotAvatar"
import { SidebarTime } from "./BotImConversationRows"
import type { BotViewState } from "./view-store"

const COMPACT_LIMIT = 4
const PROJECT_SECTION_LABEL = "关联项目"
type ProjectRow = { project: BotProjectConversation; bot: BotDefinition }
type ListMode = NonNullable<BotViewState["projectListMode"]>

function unreadCount(rows: readonly ProjectRow[]) {
  return rows.reduce((count, { project }) => count + (project.unread ? 1 : 0), 0)
}

function compactRows(rows: readonly ProjectRow[], selectedProjectId?: string) {
  const visible = rows.slice(0, COMPACT_LIMIT)
  // Clearing a search or reordering pins must not hide the active project.
  const active = selectedProjectId && rows.find(row => row.project.projectId === selectedProjectId)
  if (active && !visible.includes(active)) visible[COMPACT_LIMIT - 1] = active
  return visible
}

export function BotProjectConversationRows({
  rows, pinnedIds = [], selectedProjectId, searching, mode = "compact", onModeChange, onSelect
}: {
  rows: readonly ProjectRow[]
  pinnedIds?: string[]
  selectedProjectId?: string
  searching: boolean
  mode?: ListMode
  onModeChange(mode: ListMode): void
  onSelect(projectId: string): void
}) {
  if (!rows.length) return null
  const expanded = searching || mode !== "collapsed"
  const limited = !searching && mode === "compact" && rows.length > COMPACT_LIMIT
  const visible = !expanded ? [] : limited ? compactRows(rows, selectedProjectId) : rows
  const hiddenUnread = visible === rows ? 0 : unreadCount(rows) - unreadCount(visible)
  const HeadingIcon = searching ? Folder : expanded ? ChevronDown : ChevronRight
  const heading = (
    <>
      <HeadingIcon size={14} aria-hidden="true" />
      <span className="whitespace-nowrap">{PROJECT_SECTION_LABEL}</span>
      <span className="bot-project-count">{rows.length}</span>
      {expanded && <span className="bot-project-column bot-project-wide">负责 Bot</span>}
      {!expanded && hiddenUnread > 0 && <span className="bot-unread-dot" />}
    </>
  )
  return (
    <section className="bot-project-list" aria-label={PROJECT_SECTION_LABEL}>
      {searching ? (
        <h3 className="bot-project-heading">{heading}</h3>
      ) : (
        <button type="button" className="bot-project-heading" aria-expanded={expanded}
          aria-label={`${PROJECT_SECTION_LABEL}，${rows.length} 个${!expanded && hiddenUnread ? `，${hiddenUnread} 个未读` : ""}`}
          data-bot-row-key="projects" data-bot-expand-unread={!expanded || undefined}
          data-bot-unread-count={!expanded && hiddenUnread ? hiddenUnread : undefined}
          onClick={() => onModeChange(expanded ? "collapsed" : "compact")}>
          {heading}
        </button>
      )}
      {visible.map(({ project, bot }) => {
        const selected = selectedProjectId === project.projectId
        const pinned = pinnedIds.includes(project.projectId)
        const Icon = pinned ? Pin : selected ? FolderOpen : Folder
        const summary = project.activity?.preview
        const label = `${PROJECT_SECTION_LABEL}：${project.projectName}，负责 Bot：${bot.name}` +
          (project.groupLabel ? `，已绑定招乎群「${project.groupLabel}」` : "") +
          (pinned ? "，已置顶" : "") + (project.unread ? "，未读动态" : "")
        return (
          <button key={project.projectId} type="button" className="bot-project-row"
            data-bot-row-key={`project:${project.projectId}`}
            data-bot-unread-count={project.unread ? 1 : undefined}
            data-selected={selected} aria-current={selected ? "page" : undefined}
            aria-label={label} title={label} onClick={() => onSelect(project.projectId)}>
            <span className="bot-project-icon">
              <Icon size={16} strokeWidth={1.7} aria-hidden="true" />
              {project.unread && <span className="bot-unread-dot" />}
            </span>
            <span className="bot-project-name">{project.projectName}</span>
            {project.groupLabel && <MessageCircle className="bot-project-group" size={12} aria-hidden="true" />}
            <span className="bot-project-owner">
              <BotAvatar color={bot.color} shape={bot.shape} size={18} animated={false} />
              <span className="bot-project-wide truncate">{bot.name}</span>
            </span>
            {(summary || project.activity?.updatedAt) && (
              <span className="bot-project-activity bot-project-wide">
                <span className="bot-list-preview">{summary}</span>
                <SidebarTime value={project.activity?.updatedAt} />
              </span>
            )}
          </button>
        )
      })}
      {expanded && !searching && rows.length > COMPACT_LIMIT && (
        <button type="button" className="bot-project-more"
          data-bot-row-key="projects:more" data-bot-expand-unread={limited || undefined}
          data-bot-unread-count={hiddenUnread || undefined}
          aria-expanded={!limited} onClick={() => onModeChange(limited ? "all" : "compact")}>
          {limited ? `更多项目 (${rows.length - visible.length})` : "收起"}
          {hiddenUnread > 0 && <span className="bot-unread-dot" />}
        </button>
      )}
    </section>
  )
}
