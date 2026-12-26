import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardWorkItem } from "../../../../shared/bots/work"
import { ProjectTaskBoard } from "../task-board/ProjectTaskBoard"
import { ProjectChannelMenu } from "../task-board/ProjectZhaohuBadge"
import { TooltipProvider } from "@/components/ui/tooltip"
import { BotAvatar } from "../bots/BotAvatar"
import { ProjectConversationHint } from "../bots/BotConversationHeader"
import { useBoardBots, useProjectActiveCount, useProjectBotConfig } from "../task-board/use-task-board"
import { BoardBotConversation } from "../bots/BoardBotConversation"
import type { HarnessBoardReturn } from "../bots/view-store"
import { toast } from "sonner"
import { EMPTY_BOARD_PREFERENCES, readBoardWork, type OpenWorkThread } from "../task-board/board-actions"

export function featureBoardTaskEntry(projectId: string, selectedWorkId: string): HarnessBoardReturn {
  return { kind: "harness", projectId, tab: "tasks", preferences: { ...EMPTY_BOARD_PREFERENCES, selectedWorkId } }
}

export function ProjectDetailTabs({ client, projectId, projectName, featureCount, initialBoard, onOpenWork, onBindBot, children }: {
  client: BotClient
  projectId: string
  projectName?: string
  featureCount: number
  initialBoard?: HarnessBoardReturn
  onOpenWork(work: BotBoardWorkItem, target: HarnessBoardReturn, destination: Parameters<OpenWorkThread>[1]): void
  onBindBot(): void
  children: ReactNode
}) {
  const initial = initialBoard?.projectId === projectId ? initialBoard : undefined
  const [tab, setTab] = useState<HarnessBoardReturn["tab"]>(initial?.tab ?? "features")
  const [preferences, setPreferences] = useState(initial?.preferences ?? EMPTY_BOARD_PREFERENCES)
  const navigation = useRef(0)
  useLayoutEffect(() => () => { navigation.current++ }, [client, tab, projectId])
  const openBoard = (workId?: string) => {
    setPreferences(current => ({ ...current, selectedWorkId: workId ?? null }))
    setTab("tasks")
  }
  const count = useProjectActiveCount(client, projectId)
  const config = useProjectBotConfig(client, projectId)
  const bots = useBoardBots(client)
  const bot = bots.value?.find(item => item.id === config.value?.defaultBotId)
  const [actionsContainer, setActionsContainer] = useState<HTMLDivElement | null>(null)
  const returnTarget: HarnessBoardReturn = { kind: "harness", projectId, tab, preferences }
  const openProjectChat = () => setTab("chat")
  const openFromChat = async (workId: string, botId: string) => {
    if (!client.board) return
    const intent = ++navigation.current
    try {
      const work = await readBoardWork(client.board, workId, projectId, botId)
      if (intent !== navigation.current) return
      if (work.threadInitialized) onOpenWork(work, returnTarget, "execution")
      else openBoard(workId)
    } catch {
      if (intent === navigation.current) toast.error("无法打开项目任务，请刷新后重试。")
    }
  }
  const tabClass = "h-12 min-w-0 gap-1.5 rounded-none border-b-2 border-transparent px-0 text-muted-foreground transition-colors focus-visible:ring-0 focus-visible:ring-offset-0 data-[state=active]:focus-visible:border-status-info data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:shadow-none"
  const badge = "rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground"
  if (!client.board) return <div className="flex min-h-0 flex-1 flex-col p-4">{children}</div>
  return (
    <Tabs value={tab} onValueChange={next => { if (next === "features" || next === "tasks" || next === "chat") setTab(next) }}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-background-elevated">
      <div className="@container/project-bar flex shrink-0 items-center gap-2 border-b border-border px-4">
        <TabsList aria-label="项目详情" className="-mb-px h-auto min-w-0 justify-start gap-6 bg-transparent p-0 @max-[600px]/project-bar:gap-3">
          <TabsTrigger className={tabClass} value="features">特性列表 <span className={badge}>{featureCount}</span></TabsTrigger>
          <TabsTrigger className={tabClass} value="tasks">任务看板 {count !== undefined && <span className={badge}>{count}</span>}</TabsTrigger>
          <TabsTrigger className={tabClass} value="chat" title={bot?.name}>
            {bot && <BotAvatar color={bot.color} shape={bot.shape} size={18} animated={false} />}
            <span className="max-w-48 truncate">{bot?.name ?? (config.value === null ? "绑定 Bot" : "对话")}</span>
          </TabsTrigger>
        </TabsList>
        {config.value && <TooltipProvider delayDuration={250}>
          <ProjectConversationHint className="-ml-1" />
        </TooltipProvider>}
        <div className="ml-auto flex shrink-0 items-center [--bot-hover:var(--muted)] [--bot-text:var(--foreground)] [--bot-muted:var(--muted-foreground)] [--bot-line:var(--border)]">
          {config.value && <ProjectChannelMenu client={client} config={config.value} refresh={config.refresh} projectName={projectName} />}
          {tab === "chat" && <div ref={setActionsContainer} data-project-chat-actions="" />}
        </div>
      </div>
      <TabsContent value="features" className="mt-0 min-h-0 flex-1 p-4 data-[state=active]:flex data-[state=active]:flex-col">{children}</TabsContent>
      <TabsContent value="tasks" className="mt-0 min-h-0 min-w-0 flex-1 data-[state=active]:flex">
        <ProjectTaskBoard embedded client={client} scope="project" projectId={projectId} preferences={preferences}
          onPreferencesChange={patch => setPreferences(current => ({ ...current, ...patch }))}
          onOpenWorkThread={(work, destination) => onOpenWork(work, returnTarget, destination)}
          onOpenProjectChat={openProjectChat} onRequestBindBot={onBindBot} />
      </TabsContent>
      <TabsContent value="chat" className="mt-0 min-h-0 min-w-0 flex-1 data-[state=active]:flex">
        <BoardBotConversation embedded projectActionsContainer={actionsContainer} projectName={projectName} client={client} destination={{ kind: "project", projectId }}
          onOpenWork={destination => { if (destination.kind === "work") void openFromChat(destination.workId, destination.botId) }}
          onEditProject={onBindBot} />
      </TabsContent>
    </Tabs>
  )
}
