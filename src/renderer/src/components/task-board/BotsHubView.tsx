import { lazy, Suspense } from "react"
import { Loader2, MessageSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardScope, BotBoardSidebar } from "../../../../shared/bots/work"
import { localBotClient } from "../bots/client"
import { useLocalBotsUnread } from "../bots/use-bots"
import { BoardBotConversation } from "../bots/BoardBotConversation"
import {
  DEFAULT_BOT_VIEW, boardPreferences, boardPreferencesPatch, boardReturnTarget, boardWorkConversation, botHubSurface, restoreBoardReturn,
  useBotViewStore, type BotViewState, type HarnessBoardReturn
} from "../bots/view-store"
import { ProjectTaskBoard } from "./ProjectTaskBoard"
import { ProjectBotBindingSection } from "./ProjectBotBindingSection"
import { TaskBoardSidebar } from "./TaskBoardSidebar"
import { useBoardSidebar, useProjectActiveCount, useProjectBotConfig } from "./use-task-board"

const BotsWorkspace = lazy(() => import("../bots/BotsWorkspace").then(module => ({ default: module.BotsWorkspace })))

function ProjectOverview({ client, project, activeCount, onOpenChat }: {
  client: BotClient
  project: BotBoardSidebar["projects"][number] | BotBoardSidebar["historyProjects"][number]
  activeCount?: number | string
  onOpenChat(): void
}) {
  const deleted = "archived" in project && !project.archived
  const config = useProjectBotConfig(client, deleted ? undefined : project.projectId)
  return (
    <section className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
      <div className="max-w-lg space-y-5 rounded-xl border border-border bg-card p-5">
        {!deleted && <>
          <ProjectBotBindingSection client={client} mode="edit" projectId={project.projectId} projectName={project.name} />
          <Button variant="outline" disabled={!config.value} onClick={onOpenChat}>
            <MessageSquare className="size-4" />与项目 Bot 对话
          </Button>
        </>}
        {activeCount !== undefined && <p className="text-sm text-muted-foreground">活跃任务 <strong className="tabular-nums text-foreground">{activeCount}</strong></p>}
        {deleted && <p className="text-sm text-muted-foreground">项目已删除，任务历史可在任务页查看。</p>}
      </div>
    </section>
  )
}

function TaskBoardWorkspace({ client, view, onOpenWorkbench, onCreateProject }: {
  client: BotClient
  view: BotViewState
  onOpenWorkbench(): void
  onCreateProject?(): void
}) {
  const { value: sidebar, error, refresh } = useBoardSidebar(client, view.expandedBoardProjects)
  const unread = useLocalBotsUnread()
  const update = (patch: Partial<BotViewState>) => useBotViewStore.getState().update(client.hostId, patch)
  const current = () => useBotViewStore.getState().hosts[client.hostId] ?? DEFAULT_BOT_VIEW
  const project = sidebar?.projects.find(item => item.projectId === view.boardProjectId) ??
    sidebar?.historyProjects.find(item => item.projectId === view.boardProjectId)
  const select = (scope: BotBoardScope, projectId?: string, workId: string | null = null) => update({
    boardScope: scope, boardProjectId: projectId ?? null, boardProjectTab: "tasks", selectedBoardWorkId: workId
  })
  const openProjectChat = (projectId: string) => update({
    boardScope: "project", boardProjectId: projectId, boardProjectTab: "chat", selectedBoardWorkId: null
  })
  const hasProject = Boolean(view.boardProjectId)
  const deleted = Boolean(project && "archived" in project && !project.archived)
  const historyCount = useProjectActiveCount(client, project && "archived" in project ? project.projectId : undefined)
  const activeCount = project && "activeCount" in project ? project.activeCount : historyCount
  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-background">
      <TaskBoardSidebar data={sidebar} scope={view.boardScope} projectId={view.boardProjectId}
        expanded={view.expandedBoardProjects} unread={unread} onSelect={select}
        onExpand={id => update({ expandedBoardProjects: view.expandedBoardProjects.includes(id)
          ? view.expandedBoardProjects.filter(projectId => projectId !== id) : [...view.expandedBoardProjects, id] })}
        onPreview={(id, workId) => select("project", id, workId)}
        onOpenWorkbench={onOpenWorkbench} onCreateProject={onCreateProject}
        onOpenBots={() => update({ surface: "bots", destination: null, returnTarget: boardReturnTarget(current()) })} />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="app-drag-region h-10 shrink-0" />
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-4 pb-3">
          <h2 className="min-w-0 truncate font-semibold">{project?.name ??
            ({ all: "全部活跃", running: "运行中", attention: "待我介入", unassigned: "无项目",
              project: "项目任务", archived_history: "历史项目" })[view.boardScope]}</h2>
          {hasProject && <Tabs value={view.boardProjectTab} onValueChange={tab => {
            if (tab === "overview" || tab === "tasks" || tab === "chat") update({ boardProjectTab: tab, selectedBoardWorkId: null })
          }}>
            <TabsList aria-label="项目视图">
              <TabsTrigger value="overview">概览</TabsTrigger>
              <TabsTrigger value="tasks">任务{activeCount === undefined ? "" : ` ${activeCount}`}</TabsTrigger>
              {!deleted && <TabsTrigger value="chat">对话</TabsTrigger>}
            </TabsList>
          </Tabs>}
          <Button size="sm" variant="ghost" className="ml-auto text-xs text-muted-foreground"
            onClick={() => update({ boardEnabled: false, surface: "bots", returnTarget: null, destination: null })}>切换到旧版 Bots</Button>
        </header>
        {error && <div role="alert" className="flex items-center gap-2 px-4 py-2 text-sm text-destructive">
          {error}<Button size="sm" variant="outline" onClick={refresh}>重试</Button>
        </div>}
        {hasProject && view.boardProjectTab === "overview"
          ? project
            ? <ProjectOverview key={project.projectId} client={client} project={project} activeCount={activeCount} onOpenChat={() => openProjectChat(project.projectId)} />
            : <p role="status" className="p-5 text-sm text-muted-foreground">正在读取项目概览…</p>
          : view.boardProjectId && !deleted && view.boardProjectTab === "chat"
            ? <BoardBotConversation key={view.boardProjectId} client={client} projectName={project?.name} embedded
                destination={{ kind: "project", projectId: view.boardProjectId }}
                onOpenWork={destination => {
                  if (destination.kind === "work")
                    update({ surface: "bots", destination, returnTarget: boardReturnTarget(current()) })
                }}
                onRequestBindBot={() => update({ boardProjectTab: "overview" })} />
            : <ProjectTaskBoard key={`${view.boardScope}:${view.boardProjectId ?? ""}`} client={client} scope={view.boardScope}
              projectId={view.boardProjectId ?? undefined} preferences={boardPreferences(view)}
              deletedProject={project && "archived" in project && !project.archived}
              onPreferencesChange={patch => update(boardPreferencesPatch(patch))}
              onOpenWorkThread={(work, target) => {
                const view = current()
                update(boardWorkConversation(work, target, view, boardReturnTarget(view)))
              }}
              onOpenProjectChat={openProjectChat}
              onRequestBindBot={() => update({ boardProjectTab: "overview", selectedBoardWorkId: null })} />}
      </main>
    </div>
  )
}

export function BotsHubView({ client = localBotClient(), onReturnToHarness, onOpenWorkbench, onCreateProject }: {
  client?: BotClient
  onReturnToHarness(target: HarnessBoardReturn): void
  onOpenWorkbench(): void
  onCreateProject?(): void
}) {
  const view = useBotViewStore(state => state.hosts[client.hostId] ?? DEFAULT_BOT_VIEW)
  if (botHubSurface(view) === "board" && client.board) {
    return <TaskBoardWorkspace client={client} view={view} onOpenWorkbench={onOpenWorkbench} onCreateProject={onCreateProject} />
  }
  const back = () => {
    const store = useBotViewStore.getState()
    const target = store.hosts[client.hostId]?.returnTarget ?? null
    store.update(client.hostId, {
      ...restoreBoardReturn(target),
      ...(target?.kind === "harness" ? {} : { boardEnabled: true })
    })
    if (target?.kind === "harness") onReturnToHarness(target)
  }
  return (
    <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loader2 className="size-5 animate-spin" /></div>}>
      <BotsWorkspace client={client} destination={view.destination}
        returnLabel={view.returnTarget?.kind === "harness" ? "返回项目模式"
          : view.boardEnabled === false ? "启用任务看板" : "返回任务看板"}
        onReturn={client.board || view.returnTarget ? back : undefined}
        onOpenWork={destination => useBotViewStore.getState().update(client.hostId, { destination })} />
    </Suspense>
  )
}
