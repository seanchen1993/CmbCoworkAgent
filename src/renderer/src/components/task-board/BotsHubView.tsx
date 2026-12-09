import { lazy, Suspense, useMemo, type ReactNode } from "react"
import { Inbox, Kanban, Loader2, MessageSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardScope, BotBoardSidebar } from "../../../../shared/bots/work"
import { localBotClient } from "../bots/client"
import { useLocalBotsUnread } from "../bots/use-bots"
import { BoardBotConversation } from "../bots/BoardBotConversation"
import {
  DEFAULT_BOT_VIEW, boardPreferences, boardPreferencesPatch, boardReturnTarget, boardWorkConversation, botHubSurface, restoreBoardReturn, switchBotSurface,
  useBotViewStore, type AttentionViewMode, type BotViewState, type HarnessBoardReturn
} from "../bots/view-store"
import { BotSurfaceSwitcher } from "./BotSurfaceSwitcher"
import { ProjectTaskBoard } from "./ProjectTaskBoard"
import { ProjectBotBindingSection } from "./ProjectBotBindingSection"
import { ProjectZhaohuBadge } from "./ProjectZhaohuBadge"
import { TaskAttentionInbox } from "./TaskAttentionInbox"
import { TaskBoardSidebar } from "./TaskBoardSidebar"
import { useBoardAttention, useBoardSidebar, useProjectActiveCount, useProjectBotConfig } from "./use-task-board"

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

function TaskBoardWorkspace({ client, view, surfaceSwitcher, onOpenWorkbench, onCreateProject }: {
  client: BotClient
  view: BotViewState
  surfaceSwitcher?: ReactNode
  onOpenWorkbench(): void
  onCreateProject?(): void
}) {
  const { value: sidebar, error, refresh } = useBoardSidebar(client, view.expandedBoardProjects)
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
  const attentionViewMode: AttentionViewMode = view.attentionViewMode ?? "inbox"
  const projectNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const item of sidebar?.projects ?? []) names.set(item.projectId, item.name)
    for (const item of sidebar?.historyProjects ?? []) names.set(item.projectId, item.name)
    return names
  }, [sidebar])
  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-background">
      <TaskBoardSidebar data={sidebar} scope={view.boardScope} projectId={view.boardProjectId}
        expanded={view.expandedBoardProjects} surfaceSwitcher={surfaceSwitcher} onSelect={select}
        onExpand={id => update({ expandedBoardProjects: view.expandedBoardProjects.includes(id)
          ? view.expandedBoardProjects.filter(projectId => projectId !== id) : [...view.expandedBoardProjects, id] })}
        onPreview={(id, workId) => select("project", id, workId)}
        onOpenWorkbench={onOpenWorkbench} onCreateProject={onCreateProject} />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="app-drag-region h-10 shrink-0" />
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-4 pb-3">
          <h2 className="min-w-0 truncate font-semibold">{project?.name ??
            ({ all: "全部活跃", running: "运行中", attention: "待我介入", unassigned: "无项目",
              project: "项目任务", archived_history: "历史项目" })[view.boardScope]}</h2>
          {view.boardScope === "attention" && !hasProject && (
            <div
              role="group"
              aria-label="待我介入视图切换"
              className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5 text-xs"
            >
              {([
                { id: "inbox", label: "收件箱", icon: Inbox },
                { id: "board", label: "看板", icon: Kanban }
              ] as const).map(({ id, label, icon: Icon }) => {
                const active = attentionViewMode === id
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => update({ attentionViewMode: id })}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors",
                      active
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Icon className="size-3.5" aria-hidden="true" />
                    {label}
                  </button>
                )
              })}
            </div>
          )}
          {hasProject && <Tabs value={view.boardProjectTab} onValueChange={tab => {
            if (tab === "overview" || tab === "tasks" || tab === "chat") update({ boardProjectTab: tab, selectedBoardWorkId: null })
          }}>
            <TabsList aria-label="项目视图">
              <TabsTrigger value="overview">概览</TabsTrigger>
              <TabsTrigger value="tasks">任务{activeCount === undefined ? "" : ` ${activeCount}`}</TabsTrigger>
              {!deleted && <TabsTrigger value="chat">对话</TabsTrigger>}
            </TabsList>
          </Tabs>}
          {hasProject && !deleted && view.boardProjectId && (
            <ProjectZhaohuBadge
              client={client}
              projectId={view.boardProjectId}
              projectName={project?.name}
              onOpenOverview={() => update({ boardProjectTab: "overview", selectedBoardWorkId: null })}
            />
          )}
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
            : view.boardScope === "attention" && !hasProject && attentionViewMode === "inbox"
              ? <TaskAttentionInbox
                  client={client}
                  projectNames={projectNames}
                  initialSelectedWorkId={view.selectedBoardWorkId}
                  onSelectWork={selectedBoardWorkId => update({ selectedBoardWorkId })}
                  onOpenWorkThread={(work, target) => {
                    const snapshot = current()
                    update(boardWorkConversation(work, target, snapshot, boardReturnTarget(snapshot)))
                  }}
                  onOpenProjectChat={openProjectChat}
                  onOpenAllActive={() => select("all")}
                />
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
  const unread = useLocalBotsUnread()
  const hasAttention = useBoardAttention(client)
  const activeSurface = botHubSurface(view)
  const update = (patch: Partial<BotViewState>) => useBotViewStore.getState().update(client.hostId, patch)
  const surfaceSwitcher = client.board ? (
    <BotSurfaceSwitcher
      surface={activeSurface}
      preference={view.defaultSurfacePreference ?? "remember"}
      hasAttention={hasAttention}
      hasUnread={unread}
      onSelectSurface={surface => update(switchBotSurface(surface))}
      onChangePreference={defaultSurfacePreference => update({ defaultSurfacePreference })}
    />
  ) : undefined
  if (activeSurface === "board" && client.board) {
    return <TaskBoardWorkspace client={client} view={view} surfaceSwitcher={surfaceSwitcher} onOpenWorkbench={onOpenWorkbench} onCreateProject={onCreateProject} />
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
  const isWorkDrilldown = view.destination?.kind === "work"
  const isHarnessReturn = view.returnTarget?.kind === "harness"
  const returnLabel = isHarnessReturn
    ? "返回项目模式"
    : isWorkDrilldown
      ? "返回看板"
      : undefined
  const showReturn = Boolean(returnLabel && (isHarnessReturn || isWorkDrilldown))
  return (
    <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loader2 className="size-5 animate-spin" /></div>}>
      <BotsWorkspace
        client={client}
        destination={view.destination}
        surfaceSwitcher={!isWorkDrilldown && !isHarnessReturn ? surfaceSwitcher : undefined}
        returnLabel={returnLabel}
        onReturn={showReturn ? back : undefined}
        onOpenWork={destination => useBotViewStore.getState().update(client.hostId, { destination })}
      />
    </Suspense>
  )
}
