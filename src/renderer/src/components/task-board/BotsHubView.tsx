import { lazy, Suspense, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { botErrorMessage } from "@/lib/bot-error-message"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardScope } from "../../../../shared/bots/work"
import { localBotClient } from "../bots/client"
import { useLocalBotsUnread } from "../bots/use-bots"
import { BoardBotConversation } from "../bots/BoardBotConversation"
import { ProjectConversationHint } from "../bots/BotConversationHeader"
import {
  DEFAULT_BOT_VIEW, boardPreferences, boardPreferencesPatch, boardReturnTarget, boardWorkConversation, botHubSurface, clampBotPanelWidth, restoreBoardReturn, switchBotSurface,
  useBotViewStore, type BotViewState, type HarnessBoardReturn
} from "../bots/view-store"
import { BotSurfaceSwitcher } from "./BotSurfaceSwitcher"
import { ProjectTaskBoard } from "./ProjectTaskBoard"
import { BotAvatar } from "../bots/BotAvatar"
import { BotPicker } from "./ProjectBotBindingSection"
import { ProjectChannelMenu } from "./ProjectZhaohuBadge"
import { TaskAttentionInbox } from "./TaskAttentionInbox"
import { TaskBoardSidebar } from "./TaskBoardSidebar"
import { useBoardAttention, useBoardBots, useBoardSidebar, useProjectActiveCount, useProjectBotConfig } from "./use-task-board"

const BotsWorkspace = lazy(() => import("../bots/BotsWorkspace").then(module => ({ default: module.BotsWorkspace })))

function ProjectNavigation({
  client,
  projectId,
  projectName,
  tab,
  count,
  onActionsContainer,
  onSelect
}: {
  client: BotClient
  projectId: string
  projectName?: string
  tab: BotViewState["boardProjectTab"]
  count?: number | string
  onActionsContainer(container: HTMLDivElement | null): void
  onSelect(tab: BotViewState["boardProjectTab"]): void
}) {
  const config = useProjectBotConfig(client, projectId)
  const { value: bots, error } = useBoardBots(client)
  const bot = bots?.find((item) => item.id === config.value?.defaultBotId)
  const [saving, setSaving] = useState(false)
  const id = useId()
  const bind = async (botId: string) => {
    if (!client.projectConfig || config.value !== null || saving) return
    setSaving(true)
    try {
      await client.projectConfig.set(projectId, botId)
    } catch (cause) {
      toast.error(botErrorMessage(cause, "保存负责 Bot 失败。"))
    } finally {
      config.refresh()
      setSaving(false)
    }
  }
  return (
    <>
      <Tabs
        value={tab}
        onValueChange={(next) => {
          if (next === "tasks" || next === "chat") onSelect(next)
        }}
        className="relative flex items-center rounded-lg bg-muted"
      >
        <TabsList aria-label="项目视图">
          <TabsTrigger value="tasks" className="@max-[500px]:px-1.5">任务{count === undefined ? "" : ` ${count}`}</TabsTrigger>
          {config.value && (
            <TabsTrigger value="chat" title={bot?.name}
              className="max-w-52 gap-1.5 pr-8 @max-[750px]:max-w-40 @max-[500px]:max-w-28 @max-[500px]:pl-1.5">
              {bot && <BotAvatar color={bot.color} shape={bot.shape} size={18} animated={false} />}
              <span className="truncate">{bot?.name ?? "负责 Bot"}</span>
            </TabsTrigger>
          )}
        </TabsList>
        {config.value && (
          <TooltipProvider delayDuration={250}>
            <ProjectConversationHint className="absolute right-1.5" />
          </TooltipProvider>
        )}
        {config.value === null && client.projectConfig && (
          <BotPicker
            id={id}
            bots={bots ?? []}
            value=""
            placeholder="绑定 Bot"
            onChange={(botId) => void bind(botId)}
            disabled={saving || !bots}
            triggerClassName="mr-1 h-7 w-auto gap-1 border-0 bg-transparent px-2 text-muted-foreground shadow-none hover:text-foreground"
          />
        )}
      </Tabs>
      {config.value && (
        <div className="flex items-center justify-self-end">
          <ProjectChannelMenu
            client={client}
            config={config.value}
            refresh={config.refresh}
            projectName={projectName}
            className="@max-[750px]:gap-1.5 @max-[750px]:px-2 @max-[650px]:px-1.5"
          />
          {tab === "chat" && <div ref={onActionsContainer} data-project-chat-actions="" />}
        </div>
      )}
      {error && (
        <span role="alert" className="col-span-full text-xs text-destructive">
          {error}
        </span>
      )}
    </>
  )
}

function TaskBoardWorkspace({ client, view, surfaceSwitcher, onOpenWorkbench }: {
  client: BotClient
  view: BotViewState
  surfaceSwitcher?: ReactNode
  onOpenWorkbench(): void
}) {
  const { value: sidebar, error, refresh } = useBoardSidebar(client, view.expandedBoardProjects)
  const [projectActionsContainer, setProjectActionsContainer] = useState<HTMLDivElement | null>(null)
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
  const projectNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const item of sidebar?.projects ?? []) names.set(item.projectId, item.name)
    for (const item of sidebar?.historyProjects ?? []) names.set(item.projectId, item.name)
    return names
  }, [sidebar])
  const clampedSidebarWidth = clampBotPanelWidth("sidebar", view.sidebarWidth)
  const sidebarWidth = clampedSidebarWidth < 180 ? 264 : clampedSidebarWidth
  return (
    <div
      className="bots-workspace min-h-0 [--background:var(--bot-canvas)] [--border:var(--bot-line)] [--card:var(--bot-elevated)] [--muted:var(--bot-hover)]"
      style={{ "--bot-sidebar-width": `${sidebarWidth}px` } as CSSProperties}
    >
      <TaskBoardSidebar data={sidebar} scope={view.boardScope} projectId={view.boardProjectId}
        showClosedColumns={view.showClosedBoardColumns}
        expanded={view.expandedBoardProjects} surfaceSwitcher={surfaceSwitcher} onSelect={select}
        onExpand={id => update({ expandedBoardProjects: view.expandedBoardProjects.includes(id)
          ? view.expandedBoardProjects.filter(projectId => projectId !== id) : [...view.expandedBoardProjects, id] })}
        onPreview={(id, workId) => select("project", id, workId)}
        onOpenWorkbench={onOpenWorkbench} />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="app-drag-region bot-hub-top-inset" aria-hidden="true" />
        <header className="@container/project-bar grid shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 border-b border-border px-4 pb-3 [--foreground:var(--bot-text)]">
          <h2 title={project?.name} className="min-w-0 truncate py-1.5 font-semibold only:col-span-full">{project?.name ??
            ({ all: "全部任务", running: "会话运行中", attention: "收件箱", unassigned: "非项目任务",
              project: "项目任务", archived_history: "历史项目" })[view.boardScope]}</h2>
          {view.boardProjectId && !deleted && (
            <ProjectNavigation key={view.boardProjectId} client={client} projectId={view.boardProjectId}
              projectName={project?.name} tab={view.boardProjectTab} count={view.showClosedBoardColumns ? undefined : activeCount}
              onActionsContainer={setProjectActionsContainer}
              onSelect={boardProjectTab => update({ boardProjectTab, selectedBoardWorkId: null })} />
          )}
        </header>
        {error && <div role="alert" className="flex items-center gap-2 px-4 py-2 text-sm text-destructive">
          {error}<Button size="sm" variant="outline" onClick={refresh}>重试</Button>
        </div>}
        {view.boardProjectId && !deleted && view.boardProjectTab === "chat"
            ? <BoardBotConversation key={view.boardProjectId} client={client} embedded projectActionsContainer={projectActionsContainer}
                destination={{ kind: "project", projectId: view.boardProjectId }}
                onOpenWork={destination => {
                  if (destination.kind === "work")
                    update({ surface: "bots", destination, returnTarget: boardReturnTarget(current()) })
                }} />
            : view.boardScope === "attention" && !hasProject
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
                hideViewSettings
                deletedProject={project && "archived" in project && !project.archived}
                onPreferencesChange={patch => update(boardPreferencesPatch(patch))}
                onOpenWorkThread={(work, target) => {
                  const view = current()
                  update(boardWorkConversation(work, target, view, boardReturnTarget(view)))
                }}
                onOpenProjectChat={openProjectChat} />}
      </main>
    </div>
  )
}

export function BotsHubView({ client = localBotClient(), onReturnToHarness, onOpenWorkbench }: {
  client?: BotClient
  onReturnToHarness(target: HarnessBoardReturn): void
  onOpenWorkbench(): void
}) {
  const view = useBotViewStore(state => state.hosts[client.hostId] ?? DEFAULT_BOT_VIEW)
  const unread = useLocalBotsUnread()
  const hasAttention = useBoardAttention(client)
  const activeSurface = botHubSurface(view)
  const update = (patch: Partial<BotViewState>) => useBotViewStore.getState().update(client.hostId, patch)
  const surfaceSwitcher = client.board ? (
    <BotSurfaceSwitcher
      im={client.im}
      surface={activeSurface}
      preference={view.defaultSurfacePreference ?? "remember"}
      hasAttention={hasAttention}
      hasUnread={unread}
      showClosedColumns={Boolean(view.showClosedBoardColumns)}
      onSelectSurface={surface => update(switchBotSurface(surface))}
      onChangePreference={defaultSurfacePreference => update({ defaultSurfacePreference })}
      onToggleClosedColumns={showClosedBoardColumns => update({ showClosedBoardColumns })}
    />
  ) : undefined
  if (activeSurface === "board" && client.board) {
    return <TaskBoardWorkspace client={client} view={view} surfaceSwitcher={surfaceSwitcher} onOpenWorkbench={onOpenWorkbench} />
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
      ? "返回任务视图"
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
