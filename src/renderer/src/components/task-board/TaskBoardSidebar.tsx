import { useState } from "react"
import { Archive, ArrowLeft, Bell, ChevronDown, ChevronRight, Circle, Folder, MessageSquare, Play, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { BotBoardScope, BotBoardSidebar } from "../../../../shared/bots/work"
import { BOARD_LABELS } from "./board-format"

export function TaskBoardSidebar({ data, scope, projectId, expanded, unread, onSelect, onExpand, onPreview, onOpenBots, onCreateProject, onOpenWorkbench }: {
  data?: BotBoardSidebar
  scope: BotBoardScope
  projectId: string | null
  expanded: string[]
  unread: boolean
  onSelect(scope: BotBoardScope, projectId?: string): void
  onExpand(projectId: string): void
  onPreview(projectId: string, workId: string): void
  onOpenBots(): void
  onCreateProject?(): void
  onOpenWorkbench(): void
}) {
  const [historyOpen, setHistoryOpen] = useState(scope === "archived_history")
  const globalItems = [
    { scope: "all", label: "全部活跃", count: data?.allActiveCount, Icon: Circle },
    { scope: "running", label: "运行中", count: data?.runningCount, Icon: Play },
    { scope: "attention", label: "待我介入", count: data?.attentionCount, Icon: Bell }
  ] as const
  const rowClass = "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-muted"
  return (
    <aside aria-label="任务看板导航" className="flex w-52 shrink-0 flex-col border-r border-border bg-background sm:w-60">
      <div className="app-drag-region h-10 shrink-0" />
      <div className="flex items-center justify-between gap-2 px-3 pb-2">
        <h1 className="text-base font-semibold">任务看板</h1>
        <Button variant="ghost" size="icon" title="返回工作台" aria-label="返回工作台" onClick={onOpenWorkbench}><ArrowLeft className="size-4" /></Button>
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {globalItems.map(({ scope: next, label, count, Icon }) => (
          <button key={next} type="button" aria-current={scope === next ? "page" : undefined}
            className={cn(rowClass, "w-full", scope === next && "bg-muted font-medium")} onClick={() => onSelect(next)}>
            <Icon className="size-4 shrink-0 text-muted-foreground" />{label}
            {count !== undefined && <span className="ml-auto tabular-nums text-muted-foreground">{count}</span>}
          </button>
        ))}
        <div className="mt-4 flex h-8 items-center justify-between px-2">
          <h2 className="text-xs font-medium text-muted-foreground">项目</h2>
          {onCreateProject && <Button size="icon" variant="ghost" className="size-7" aria-label="新建项目" onClick={onCreateProject}><Plus className="size-4" /></Button>}
        </div>
        <button type="button" aria-current={scope === "unassigned" ? "page" : undefined}
          className={cn(rowClass, "w-full", scope === "unassigned" && "bg-muted font-medium")} onClick={() => onSelect("unassigned")}>
          <Folder className="size-4 shrink-0 text-muted-foreground" />无项目
          {data && <span className="ml-auto tabular-nums text-muted-foreground">{data.unassignedCount}</span>}
        </button>
        {data?.projects.map(project => {
          const isOpen = expanded.includes(project.projectId)
          const selected = scope === "project" && projectId === project.projectId
          return (
            <div key={project.projectId}>
              <div className={cn("flex items-center rounded-md", selected && "bg-muted font-medium")}>
                <button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? "折叠" : "展开"}${project.name}的任务预览`}
                  className="shrink-0 rounded-md p-2 text-muted-foreground hover:bg-muted" onClick={() => onExpand(project.projectId)}>
                  {isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                </button>
                <button type="button" aria-current={selected ? "page" : undefined} className={cn(rowClass, "pl-0")}
                  onClick={() => onSelect("project", project.projectId)}>
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  <span className="tabular-nums text-muted-foreground">{project.activeCount}</span>
                </button>
              </div>
              {isOpen && <div className="mb-1 ml-4 border-l border-border pl-2">
                {project.preview.map(work => (
                  <button key={work.id} type="button" onClick={() => onPreview(project.projectId, work.id)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted" title={work.title}>
                    <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground" aria-label={BOARD_LABELS[work.boardStatus]} />
                    <span className="truncate">{work.title}</span>
                  </button>
                ))}
                {project.activeCount > project.preview.length && <button type="button" className="px-2 py-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => onSelect("project", project.projectId)}>
                  查看其余 {project.activeCount - project.preview.length} 项
                </button>}
              </div>}
            </div>
          )
        })}
        {Boolean(data?.historyProjects.length) && <details className="mt-4" open={historyOpen} onToggle={event => setHistoryOpen(event.currentTarget.open)}>
          <summary className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-xs font-medium text-muted-foreground hover:bg-muted">
            <Archive className="size-4" />已归档/历史项目
          </summary>
          {data?.historyProjects.map(project => {
            const selected = scope === "archived_history" && projectId === project.projectId
            return <button key={project.projectId} type="button" aria-current={selected ? "page" : undefined}
              className={cn(rowClass, "w-full pl-7", selected && "bg-muted font-medium")}
              onClick={() => onSelect("archived_history", project.projectId)}>
              <span className="truncate">{project.name}</span>
            </button>
          })}
        </details>}
      </nav>
      <button type="button" onClick={onOpenBots}
        className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-3.5 text-left text-sm font-medium hover:bg-muted">
        <MessageSquare className="size-4 text-muted-foreground" />Bot 会话与管理
        {unread && <span className="ml-auto size-2 rounded-full bg-destructive" aria-label="有未读消息" />}
        <ChevronRight className={cn("size-4 text-muted-foreground", !unread && "ml-auto")} />
      </button>
    </aside>
  )
}
