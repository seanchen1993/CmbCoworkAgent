import { useState, type ReactNode } from "react"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardWorkItem } from "../../../../shared/bots/work"
import { ProjectTaskBoard } from "../task-board/ProjectTaskBoard"
import { useBoardSidebar, useHistoryProjectCount } from "../task-board/use-task-board"
import { BoardBotConversation } from "../bots/BoardBotConversation"
import type { HarnessBoardReturn } from "../bots/view-store"
import { EMPTY_BOARD_PREFERENCES, type OpenWorkThread } from "../task-board/board-actions"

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
  children: ReactNode | ((openBoard: (workId?: string) => void) => ReactNode)
}) {
  const initial = initialBoard?.projectId === projectId ? initialBoard : undefined
  const [tab, setTab] = useState<HarnessBoardReturn["tab"]>(initial?.tab ?? "features")
  const [preferences, setPreferences] = useState(initial?.preferences ?? EMPTY_BOARD_PREFERENCES)
  const openBoard = (workId?: string) => {
    setPreferences(current => ({ ...current, selectedWorkId: workId ?? null }))
    setTab("tasks")
  }
  const featureList = typeof children === "function" ? children(openBoard) : children
  const { value: sidebar } = useBoardSidebar(client)
  const sidebarCount = sidebar?.projects.find(project => project.projectId === projectId)?.activeCount
  const historyCount = useHistoryProjectCount(client, sidebar && sidebarCount === undefined ? projectId : undefined)
  const count = sidebarCount ?? historyCount
  const returnTarget: HarnessBoardReturn = { kind: "harness", projectId, tab, preferences }
  const openProjectChat = () => setTab("chat")
  const tabClass = "h-9 rounded-b-none rounded-t-lg border border-transparent px-4 data-[state=active]:border-border data-[state=active]:border-b-card data-[state=active]:bg-card data-[state=active]:shadow-none"
  if (!client.board) return <div className="flex min-h-0 flex-1 flex-col p-4">{featureList}</div>
  return (
    <Tabs value={tab} onValueChange={next => { if (next === "features" || next === "tasks" || next === "chat") setTab(next) }}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex shrink-0 flex-wrap items-end justify-between gap-x-2 border-b border-border bg-muted/40 px-2 pt-2">
        <TabsList aria-label="项目详情" className="-mb-px h-auto justify-start gap-1 rounded-none bg-transparent p-0">
          <TabsTrigger className={tabClass} value="features">特性列表 ({featureCount})</TabsTrigger>
          <TabsTrigger className={tabClass} value="tasks">任务看板{count === undefined ? "" : ` (${count})`}</TabsTrigger>
          <TabsTrigger className={tabClass} value="chat">对话</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="features" className="mt-0 min-h-0 flex-1 p-4 data-[state=active]:flex data-[state=active]:flex-col">{featureList}</TabsContent>
      <TabsContent value="tasks" className="mt-0 min-h-0 min-w-0 flex-1 data-[state=active]:flex">
        <ProjectTaskBoard client={client} scope="project" projectId={projectId} preferences={preferences}
          onPreferencesChange={patch => setPreferences(current => ({ ...current, ...patch }))}
          onOpenWorkThread={(work, destination) => onOpenWork(work, returnTarget, destination)}
          onOpenProjectChat={openProjectChat} onRequestBindBot={onBindBot} />
      </TabsContent>
      <TabsContent value="chat" className="mt-0 min-h-0 min-w-0 flex-1 data-[state=active]:flex">
        <BoardBotConversation embedded projectName={projectName} client={client} destination={{ kind: "project", projectId }}
          onOpenWork={destination => { if (destination.kind === "work") openBoard(destination.workId) }}
          onRequestBindBot={onBindBot} />
      </TabsContent>
    </Tabs>
  )
}
