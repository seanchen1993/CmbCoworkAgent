import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardWorkItem } from "../../../../shared/bots/work"
import { ProjectTaskBoard } from "../task-board/ProjectTaskBoard"
import { ProjectZhaohuBadge } from "../task-board/ProjectZhaohuBadge"
import { useProjectActiveCount } from "../task-board/use-task-board"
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
  const tabClass = "h-9 rounded-b-none rounded-t-lg border border-transparent px-4 data-[state=active]:border-border data-[state=active]:border-b-card data-[state=active]:bg-card data-[state=active]:shadow-none"
  if (!client.board) return <div className="flex min-h-0 flex-1 flex-col p-4">{children}</div>
  return (
    <Tabs value={tab} onValueChange={next => { if (next === "features" || next === "tasks" || next === "chat") setTab(next) }}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-border bg-muted/40 px-2 pt-2">
        <TabsList aria-label="项目详情" className="-mb-px h-auto justify-start gap-1 rounded-none bg-transparent p-0">
          <TabsTrigger className={tabClass} value="features">特性列表 ({featureCount})</TabsTrigger>
          <TabsTrigger className={tabClass} value="tasks">任务看板{count === undefined ? "" : ` (${count})`}</TabsTrigger>
          <TabsTrigger className={tabClass} value="chat">对话</TabsTrigger>
        </TabsList>
        <ProjectZhaohuBadge client={client} projectId={projectId} projectName={projectName} className="mb-1.5" />
      </div>
      <TabsContent value="features" className="mt-0 min-h-0 flex-1 p-4 data-[state=active]:flex data-[state=active]:flex-col">{children}</TabsContent>
      <TabsContent value="tasks" className="mt-0 min-h-0 min-w-0 flex-1 data-[state=active]:flex">
        <ProjectTaskBoard client={client} scope="project" projectId={projectId} preferences={preferences}
          onPreferencesChange={patch => setPreferences(current => ({ ...current, ...patch }))}
          onOpenWorkThread={(work, destination) => onOpenWork(work, returnTarget, destination)}
          onOpenProjectChat={openProjectChat} onRequestBindBot={onBindBot} />
      </TabsContent>
      <TabsContent value="chat" className="mt-0 min-h-0 min-w-0 flex-1 data-[state=active]:flex">
        <BoardBotConversation embedded projectName={projectName} client={client} destination={{ kind: "project", projectId }}
          onOpenWork={destination => { if (destination.kind === "work") void openFromChat(destination.workId, destination.botId) }}
          onRequestBindBot={onBindBot} />
      </TabsContent>
    </Tabs>
  )
}
