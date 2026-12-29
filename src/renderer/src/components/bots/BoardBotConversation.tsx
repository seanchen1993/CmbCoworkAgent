import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { botErrorMessage } from "@/lib/bot-error-message"
import { botWorkClient } from "@/lib/bot-work-client"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotWorkItem } from "../../../../shared/bots/work"
import { ProjectBotConversation } from "./ProjectBotConversation"
import { ConversationTaskTrail, returnToBotTask } from "./ConversationTaskControls"
import { BotConversation } from "./BotConversation"
import { useBots } from "./use-bots"
import { projectConversationSelection, useBotViewStore, DEFAULT_BOT_VIEW, type BotConversationDestination } from "./view-store"
import { useBoardRead, useProjectBotConfig } from "../task-board/use-task-board"

export function BoardBotConversation({
  client, destination, onOpenWork, onOpenBot, onOpenGroup, onReturn, returnLabel, embedded, projectActionsContainer, projectName, onEditProject, onRequestBindBot = onEditProject
}: {
  client: BotClient
  destination: BotConversationDestination
  onOpenWork(destination: BotConversationDestination): void
  onOpenBot?(botId: string): void
  onOpenGroup?(groupId: string): void
  onReturn?: () => void
  returnLabel?: string
  embedded?: boolean
  projectActionsContainer?: HTMLDivElement | null
  projectName?: string
  onEditProject?: () => void
  onRequestBindBot?: () => void
}) {
  const { snapshot, error: snapshotError, retry } = useBots(client)
  const hasReturnTarget = useBotViewStore(state => Boolean(state.hosts[client.hostId]?.returnTarget))
  const projectId = destination.kind === "project" ? destination.projectId : undefined
  const workId = destination.kind === "work" ? destination.workId : undefined
  const config = useProjectBotConfig(client, projectId)
  const configuredBotId = config.value?.defaultBotId
  const projectConversation = snapshot?.projectConversations?.find(item => item.projectId === projectId)
  const projectActivity = projectConversation?.activity
  useEffect(() => {
    if (!projectActivity?.unread || !projectActivity.version) return
    void client.markRead("project", projectActivity.id, projectActivity.version).catch(() => {})
  }, [client, projectActivity?.id, projectActivity?.unread, projectActivity?.version])
  const [thread, setThread] = useState<{ projectId: string; spaceId: string; botId: string; threadId: string }>()
  const [threadError, setThreadError] = useState<{ botId: string; message: string }>()
  const [attempt, setAttempt] = useState(0)
  const workBotId = destination.kind === "work" ? destination.botId : undefined
  const workProjectId = destination.kind === "work" ? destination.projectId : undefined
  const readWork = useMemo(() => workId && workBotId && client.works ? async () => {
    const item = await client.works!.get(workBotId, workId)
    if (item.id !== workId || item.botId !== workBotId || (workProjectId && item.projectId !== workProjectId))
      throw new Error("任务会话不属于当前项目。")
    return item
  } : null, [client, workId, workBotId, workProjectId])
  const work = useBoardRead(client, readWork, "无法读取执行对话。")
  useEffect(() => {
    if (!projectId || !configuredBotId || !client.projectConfig) return
    let disposed = false
    void client.projectConfig.ensureMainThread(projectId).then(next => {
      if (disposed) return
      if (next.projectId !== projectId || next.spaceId !== config.value?.spaceId ||
          next.defaultBotId !== configuredBotId || !next.mainThreadId)
        throw new Error("项目负责 Bot 已变化，请重新打开项目对话。")
      setThread({ projectId, spaceId: next.spaceId, botId: configuredBotId, threadId: next.mainThreadId })
      setThreadError(undefined)
      const store = useBotViewStore.getState()
      store.update(client.hostId, projectConversationSelection(store.hosts[client.hostId] ?? DEFAULT_BOT_VIEW,
        projectId, next.mainThreadId))
    }).catch(cause => {
      if (!disposed) setThreadError({ botId: configuredBotId, message: botErrorMessage(cause, "无法打开项目主会话。") })
    })
    return () => { disposed = true }
  }, [client, projectId, configuredBotId, config.value?.spaceId, config.value?.mainThreadId, attempt])

  const item: BotWorkItem | undefined = work.value
  const project = projectId && thread?.projectId === projectId && thread.botId === configuredBotId &&
    thread.spaceId === config.value?.spaceId && config.value.projectId === projectId &&
    (!config.value.mainThreadId || thread.threadId === config.value.mainThreadId) ? thread : undefined
  const threadId = item?.threadId ?? project?.threadId
  const botId = item?.botId ?? project?.botId
  const bot = snapshot?.bots.find(candidate => candidate.id === botId)
  const executionThreadId = item?.threadId
  const conversationClient = useMemo(() => workId && workBotId && executionThreadId
    ? botWorkClient(client, { id: workId, botId: workBotId, threadId: executionThreadId })
    : client, [client, workId, workBotId, executionThreadId])
  const needsBot = Boolean(projectId && config.value === null)
  if (needsBot) return (
    <div className="bot-empty flex-1" role="status">
      <p>请先为项目绑定负责 Bot。</p>
      {onRequestBindBot && <Button size="sm" variant="outline" onClick={onRequestBindBot}>绑定负责 Bot</Button>}
    </div>
  )
  const error = (threadError?.botId === configuredBotId ? threadError?.message : undefined) || config.error || work.error || snapshotError ||
    (item && !item.threadInitialized ? "任务启动后可以查看执行对话。" : "") ||
    (botId && snapshot && !bot ? "负责 Bot 已不可用。" : "")
  if (error || !threadId || !bot || !snapshot) {
    return (
      <div className="bot-empty" role={error ? "alert" : "status"}>
        {onReturn ? <Button size="sm" variant="ghost" onClick={onReturn}>← {returnLabel}</Button> :
          workProjectId && <Button size="sm" variant="ghost"
            onClick={() => onOpenWork({ kind: "project", projectId: workProjectId })}>返回项目对话</Button>}
        <p>{error || "正在打开对话…"}</p>
        {error && <Button size="sm" variant="outline" onClick={() => {
          work.refresh()
          config.refresh()
          retry()
          setThreadError(undefined)
          setAttempt(value => value + 1)
        }}>重试</Button>}
      </div>
    )
  }
  if (project && config.value) return (
    <ProjectBotConversation key={JSON.stringify([client.hostId, project.spaceId, project.threadId, bot.id])}
      client={client} bot={bot} snapshot={snapshot} project={project} config={config.value}
      title={projectName || projectConversation?.projectName || "项目主会话"} projectActionsContainer={projectActionsContainer}
      onOpenBot={onOpenBot} onOpenGroup={onOpenGroup} onSettings={onEditProject} onBound={config.refresh}
      onOpenWork={id => onOpenWork({ kind: "work", workId: id, botId: bot.id, projectId: project.projectId })} />
  )
  const groupId = item?.threadContext?.groupScopeId ?? item?.source?.bindingId
  const imConversation = groupId ? snapshot.imConversations?.find(conversation =>
    conversation.groupScopeId === groupId || conversation.bindingId === groupId) : undefined
  return (
    <div className="bots-workspace flex min-h-0 min-w-0 flex-1 flex-col">
      {item && (
        <>
          {!embedded && <div className="app-drag-region h-[var(--titlebar-inset-top,0px)] shrink-0" aria-hidden="true" />}
          <div className="@container shrink-0 border-b border-border/60 text-muted-foreground" data-bot-task-header="">
            <ConversationTaskTrail work={item} bot={bot} group={Boolean(item.source)}
              originName={item.workspace?.kind === "project" ? item.workspace.projectName : bot.name}
              backLabel={hasReturnTarget && returnLabel ? returnLabel : "返回原对话"}
              onBack={(hasReturnTarget ? onReturn : undefined) ?? (() => {
                if (item.projectId) onOpenWork({ kind: "project", projectId: item.projectId })
                else returnToBotTask({ bot, work: item, workspacePath: item.workspace?.path ?? "", imConversation })
              })} />
          </div>
        </>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <BotConversation key={threadId} bot={bot} work={item}
          client={conversationClient} workRevision={snapshot.revision} bots={snapshot.bots}
          groups={snapshot.groups} imGroups={snapshot.imConversations} onOpenBot={onOpenBot} onOpenGroup={onOpenGroup}
          schedules={snapshot.schedules} tasks={snapshot.tasks.filter(task => task.threadId === threadId)}
          backgroundBusy={snapshot.backgroundThreads?.includes(threadId) === true}
          collaborationPending={snapshot.collaborationThreads?.includes(threadId) === true}
          onOpenWork={id => onOpenWork({
            kind: "work", workId: id, botId: bot.id, projectId: projectId ?? workProjectId
          })} />
      </div>
    </div>
  )
}
