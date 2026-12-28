import { botChannelPolicy } from "../../../../shared/bots/channel-policy"
import { ImMentionLabels } from "./ImMentionLabels"
import { useImSpeakers } from "./use-im-speakers"
import { ImMessageSpeaker } from "./ImMessageSpeaker"
import { BotConversationTitle } from "./BotConversationHeader"
import { BotGroupPublicationNotice } from "./BotGroupPublicationNotice"
import { configurablePublicationMode, publicationModeLabels } from "@/lib/bot-group-publication"
import { BotDeliveredFile } from "./BotDeliveredFile"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  UserRound,
  ArrowLeft,
  ArrowDown,
  ArrowUpRight,
  Brain,
  ChevronDown,
  Settings2,
  Loader2,
  MoreHorizontal,
  PanelRight,
  RefreshCw,
  UsersRound,
  X
} from "lucide-react"
import { parseBotWorkHistoryHref } from "../../../../shared/bots/work-history"
import { useChatSourceNavigation } from "@/lib/chat-source-navigation"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import type {
  BotClient,
  BotTask,
  BotDefinition,
  BotSchedule,
  BotConversationActivity
} from "../../../../shared/bots/contracts"
import type { BotImConversation as Conversation } from "../../../../shared/bots/im-channel"
import type { BotMockFeedEntry } from "../../../../shared/bots/mock-channel"
import { botErrorMessage } from "@/lib/bot-error-message"
import { ImGroupQueue, useImGroupQueue } from "./ImGroupQueue"
import { ImGroupComposer } from "./ImGroupComposer"
import { GroupStopButton } from "./GroupComposerActions"
import { useImGroupExecution } from "./use-im-group-execution"
import type { ImComposerTarget } from "./use-im-group-reply"
import { refreshBotImHistory } from "@/lib/bot-im-history"
import { BotAvatar } from "./BotAvatar"
import { useBotReadState } from "./use-bot-read-state"
import type { useBotWorks } from "./use-bot-works"
import type { BotWorkItem } from "../../../../shared/bots/work"
import { BotWorkPanel } from "./BotWorkPanel"
import { BotTaskBrowser } from "./BotTaskBrowser"
import { BotWorkAttention } from "./BotWorkAttention"
import { BotGroupQuestionBody } from "./BotGroupQuestion"
import { BotWorkQuestions } from "./BotWorkQuestions"
import { botImBrowserScope, imFileScope } from "../../../../shared/bots/im-channel"
import { BotFilesPanel } from "./BotFilesPanel"
import { BotSchedulePanel } from "./BotSchedulePanel"
import { BotDetailCard, BotDetailRow, BotDetailTabs } from "./BotDetailsPane"
import { Tabs, TabsContent } from "@/components/ui/tabs"
import { BotMemoryPanel } from "./BotMemoryPanel"
import { ChatContainer } from "@/components/chat/ChatContainer"
import { BotConversationTools } from "./BotConversationTools"
import { BotMessageFilePreview } from "./BotMessageFilePreview"
import { BotExecutionDetailsToggle } from "./BotExecutionDetailsToggle"
import { useBotViewStore } from "./view-store"
import { useThreadContext, useThreadStateSelector } from "@/lib/thread-context"
import "./bot-im-conversation.css"

const stateLabels: Record<string, string> = {
  queued: "等待处理",
  running: "正在处理",
  waiting_user: "等待补充",
  failed: "处理失败",
  cancelled: "已停止",
  interrupted: "已中断",
  pending: "等待回传",
  sending: "正在回传",
  blocked: "回传已停止",
  unknown: "未能确认送达，请查看招乎会话",
  outcome_unknown: "结果待核对"
}
const imConversationStatus = (value: Conversation) =>
  value.state === "revoked" ? "已解除接入" : value.connected ? "已连接招乎" : "离线 · 保留本地记录"

function GroupAvatar({ small = false }: { small?: boolean }) {
  return (
    <span className="bot-im-avatar" data-small={small}>
      <UsersRound size={small ? 19 : 30} strokeWidth={1.6} />
    </span>
  )
}

/** The IM composer sends group messages; free-text answers use the original question's own field. */
function ImGroupQuestion({ task }: { task: BotTask }) {
  const context = useThreadContext()
  useEffect(() => { context.initializeThread(task.threadId) }, [context, task.threadId])
  const request = useThreadStateSelector(task.threadId, state => state.pendingUserInput)
  if (!request || request.botTaskId !== task.id || request.threadId !== task.threadId || request.kind === "bot_conversation_action") return null
  return <div className="bot-im-question"><BotGroupQuestionBody task={task} request={request} useComposerForSingleAnswer={false} /></div>
}

export function BotImConversation({
  conversation,
  bot,
  client,
  revision,
  works = [],
  tasks = [],
  backgroundThreads = [],
  collaborationPending = false,
  detailOpen,
  onDetails,
  onManage,
  onMain,
  onWork
}: {
  conversation: Conversation
  bot: BotDefinition
  client: BotClient
  revision: number
  works?: import("../../../../shared/bots/work").BotWorkSummary[]
  tasks?: BotTask[]
  backgroundThreads?: string[]
  collaborationPending?: boolean
  detailOpen: boolean
  onDetails(): void
  onManage(): void
  onMain(): void
  onWork(id: string): void
}) {
  const showExecutionDetails = useBotViewStore((state) =>
    Boolean(state.hosts[client.hostId]?.showExecutionDetails)
  )
  const writableGroup = !!client.im?.sendConversation && conversation.state === "active" &&
    !bot.archived && !bot.deleting && conversation.contextMode !== "reuse_bot_thread" && (conversation.threadId !== bot.threadId || conversation.contextMode === "connect_current")
  const publicationMode = configurablePublicationMode(conversation, !!client.im?.setPublicationMode)
  const appView = writableGroup && !!publicationMode
  const imComposer: ImComposerTarget | undefined = writableGroup ? {
    conversation, intent: appView ? botChannelPolicy(conversation.publicationMode).conversation ? "sync" : "app" : "group"
  } : undefined
  const headerMode = !appView && !detailOpen && publicationMode ? publicationModeLabels[publicationMode] : undefined
  const executionThreadId = (showExecutionDetails || appView) ? conversation.threadId : undefined
  const executionReady = useThreadStateSelector(
    executionThreadId ?? null,
    (state) =>
      !state.historyLoading && !state.dehydrated && state.historyConversationPresence !== "unknown"
  )
  const [controlError, setControlError] = useState<string | null>(null)
  const backgroundBusy = Boolean(
    collaborationPending ||
    (conversation.threadId && backgroundThreads.includes(conversation.threadId))
  )
  const { groupTasks, activeTasks, execution, stop } = useImGroupExecution(
    client, conversation, tasks, appView, backgroundBusy, setControlError
  )
  const queue = useImGroupQueue(conversation, activeTasks, executionThreadId)
  const pendingGroupTask = !executionThreadId && conversation.state === "active"
    ? activeTasks.find(task => task.state === "waiting_user" && task.threadId === conversation.threadId) : undefined
  const [entries, setEntries] = useState<BotMockFeedEntry[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [moreBusy, setMoreBusy] = useState(false)
  const [gap, setGap] = useState(false)
  const [retry, setRetry] = useState(0)
  const [retryingText, setRetryingText] = useState<string>()
  const [presented, setPresented] = useState<BotConversationActivity>()
  const [latestVisible, setLatestVisible] = useState(true)
  const windowRef = useRef<{ items: BotMockFeedEntry[]; before: string | null }>({
    items: [],
    before: null
  })
  const mounted = useRef(true),
    epoch = useRef(0)
  const retryText = async (receiptId: string) => {
    if (!writableGroup || conversation.spaceProjectId || !client.im?.retryGroupText || retryingText) return
    const current = epoch.current
    setRetryingText(receiptId)
    setControlError(null)
    try {
      await client.im.retryGroupText(bot.id, conversation.id, receiptId)
      if (mounted.current && epoch.current === current) setRetry(value => value + 1)
    } catch (error) {
      if (mounted.current && epoch.current === current) setControlError(botErrorMessage(error))
    } finally {
      if (mounted.current) setRetryingText(undefined)
    }
  }
  const openHistory = async (href: string) => {
    const source = parseBotWorkHistoryHref(href),
      currentEpoch = epoch.current
    if (!source || !client.works?.resolveSource) return
    try {
      const work = await client.works.get(bot.id, source.workId)
      if ((work.threadContext?.groupScopeId ?? work.source?.bindingId) !== (conversation.groupScopeId ?? conversation.id)) throw new Error("此来源不属于当前群聊")
      const target = await client.works.resolveSource(bot.id, source)
      if (!mounted.current || currentEpoch !== epoch.current) return
      useChatSourceNavigation.getState().request(target)
      onWork(work.id)
    } catch (cause) {
      if (mounted.current && currentEpoch === epoch.current) setError(botErrorMessage(cause))
    }
  }
  const scroll = useRef<HTMLDivElement>(null),
    atBottom = useRef(true),
    scrollTop = useRef(0)
  const anchor = useRef<{ height: number; top: number } | null>(null)
  useEffect(() => {
    mounted.current = true
    const visibilityChanged = () => {
      // Stop an in-flight history scan immediately, then refresh on returning.
      epoch.current++
      setRetry((value) => value + 1)
    }
    document.addEventListener("visibilitychange", visibilityChanged)
    return () => {
      mounted.current = false
      epoch.current++
      document.removeEventListener("visibilitychange", visibilityChanged)
    }
  }, [])
  useEffect(() => {
    const token = ++epoch.current
    if (document.hidden || executionThreadId) {
      setLoading(false)
      return
    }
    setLoading(true)
    const read = client.im?.conversationHistory
    if (!read) {
      setError("当前客户端暂不支持打开招乎群会话。")
      setLoading(false)
      return
    }
    void refreshBotImHistory(
      windowRef.current,
      (before) => read(bot.id, conversation.id, before),
      () => mounted.current && token === epoch.current && !document.hidden
    )
      .then(
        (next) => {
          if (!next || !mounted.current || token !== epoch.current) return
          windowRef.current = next
          setEntries(next.items)
          setCursor(next.before)
          setError(null)
          if (!next.overlap) {
            setGap(true)
            atBottom.current = true
            setLatestVisible(true)
          }
          setPresented(conversation.activity)
        },
        (cause) => {
          if (mounted.current && token === epoch.current) setError(botErrorMessage(cause))
        }
      )
      .finally(() => {
        if (mounted.current && token === epoch.current) setLoading(false)
      })
  }, [client, bot.id, conversation.id, revision, retry, executionThreadId])
  // Execution details use the native thread instead of loading the IM feed.
  // Acknowledge this selected group in either view, with the same focus/version guards.
  useBotReadState(
    client,
    executionThreadId ? conversation.activity : presented,
    executionThreadId ? executionReady === true && queue.presented : latestVisible
  )
  useLayoutEffect(() => {
    const node = scroll.current
    if (!node || executionThreadId) return
    if (anchor.current) {
      node.scrollTop = anchor.current.top + node.scrollHeight - anchor.current.height
      anchor.current = null
    } else node.scrollTop = atBottom.current ? node.scrollHeight : scrollTop.current
    scrollTop.current = node.scrollTop
  }, [entries, executionThreadId])
  const more = async () => {
    if (!cursor || moreBusy || loading || !client.im?.conversationHistory) return
    setMoreBusy(true)
    const token = epoch.current
    try {
      const page = await client.im.conversationHistory(bot.id, conversation.id, cursor)
      if (!mounted.current || token !== epoch.current) return
      if (page.before === cursor) throw new Error("历史记录分页没有前进，请刷新后重试。")
      if (scroll.current)
        anchor.current = { height: scroll.current.scrollHeight, top: scroll.current.scrollTop }
      const next = {
        items: [
          ...new Map(
            [...windowRef.current.items, ...page.items].map((entry) => [entry.id, entry])
          ).values()
        ],
        before: page.before
      }
      windowRef.current = next
      setEntries(next.items)
      setCursor(page.before)
      setError(null)
    } catch (cause) {
      if (mounted.current) setError(botErrorMessage(cause))
    } finally {
      if (mounted.current) setMoreBusy(false)
    }
  }
  const speakers = useImSpeakers(client, executionThreadId && !queue.tasks.length ? undefined : conversation)
  const ordered = executionThreadId ? [] : [...entries].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  return (
    <>
      <header className="bot-chat-header bot-im-header">
        <div className="bot-im-header-actions">
          <BotExecutionDetailsToggle hostId={client.hostId} compact />
          <button
            className="bot-icon-button"
            aria-label="返回 Bot 主对话"
            title="返回 Bot 主对话"
            onClick={onMain}
          >
            <ArrowLeft size={19} />
          </button>
        </div>
        <BotConversationTitle title={conversation.title} label="查看招乎群详情" open={detailOpen}
          onToggle={onDetails} connection={{
            state: conversation.state === "revoked" ? "revoked" : conversation.connected ? "online" : "offline",
            label: imConversationStatus(conversation)
          }}>
          <UsersRound size={22} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
          <span>{conversation.title}</span>
        </BotConversationTitle>
        <div className="bot-im-header-tools">
          <button type="button" onClick={onManage} aria-haspopup="dialog"
            className="bot-icon-button"
            title={headerMode ? `发群方式：${headerMode}` : "招乎群设置"}
            aria-label={headerMode ? `发群方式：${headerMode}，打开招乎群设置` : "打开招乎群设置"}>
            {headerMode && <span className="bot-im-header-mode">{headerMode}<ChevronDown size={13} aria-hidden="true" /></span>}
            <MoreHorizontal size={17} aria-hidden="true" />
          </button>
          <button type="button" className="bot-icon-button" onClick={onDetails}
            aria-label={detailOpen ? "关闭群详情" : "打开群详情"} aria-expanded={detailOpen}>
            <PanelRight size={19} />
          </button>
        </div>
      </header>
      {appView && <BotGroupPublicationNotice key={conversation.id} client={client} group={conversation} />}
      {controlError && (
        <div className="bot-notice" role="alert">
          {controlError}
        </div>
      )}
      {conversation.state === "revoked" ? <BotWorkAttention client={client} works={works} onWork={onWork} /> :
        <BotWorkQuestions client={client} botId={bot.id} groupId={conversation.id}
          tasks={tasks} works={works} onWork={onWork} />}
      {executionThreadId && (
        <div className="bot-conversation-content">
          <BotMessageFilePreview
            client={client}
            botId={bot.id}
            imConversationId={conversation.id}
            threadId={executionThreadId}
            name={conversation.title}
          />
          <BotConversationTools
            publicationGroups={[conversation]}
            executionDetails={showExecutionDetails}
            client={client}
            botId={bot.id}
            imConversationId={conversation.id}
            speakerGroup={conversation}
            conversationThreadId={executionThreadId}
            imComposer={imComposer}
            bots={[bot]}
            onOpenWork={onWork}
            tasks={groupTasks.filter((task) => task.threadId === executionThreadId)}
          >
            <ChatContainer
              key={executionThreadId}
              threadId={executionThreadId}
              surface="bot"
              readOnlyReason={appView ? "可在下方继续处理，当前审批也可在这里完成。" : "请使用群消息输入框。当前审批可在这里处理。"}
              allowUserInputInReadOnly
              managedTurn={{
                busy:
                  backgroundBusy || activeTasks.some((task) => task.threadId === executionThreadId),
                cancel: stop,
                composerReadOnlyReason: "请使用下方输入框。",
                submit: async () => {
                  throw new Error("请使用群消息输入框")
                },
                placeholder: `发到「${conversation.title}」`
              }}
            />
          </BotConversationTools>
        </div>
      )}
      <div
        hidden={Boolean(executionThreadId)}
        className="bot-im-transcript"
        ref={scroll}
        aria-label={`${conversation.title}消息记录`}
        onScroll={() => {
          const node = scroll.current
          if (node && !executionThreadId) {
            atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100
            setLatestVisible(atBottom.current)
            scrollTop.current = node.scrollTop
          }
        }}
      >
        {cursor && (
          <button
            className="bot-im-history-more"
            onClick={() => void more()}
            disabled={loading || moreBusy}
          >
            {moreBusy ? <Loader2 size={14} className="animate-spin" /> : null} 查看更早消息
          </button>
        )}
        {gap && <p className="bot-im-history-note">已更新到最近消息，可向上查看更早记录。</p>}
        {error && (
          <div className="bot-im-history-note" role="alert">
            {error}{" "}
            <button onClick={() => setRetry((v) => v + 1)}>
              <RefreshCw size={13} /> 重试
            </button>
          </div>
        )}
        {!ordered.length && !error && (
          <div className="bot-empty" role="status">
            {loading ? (
              <Loader2 size={20} className="animate-spin" />
            ) : (
              <UsersRound size={28} strokeWidth={1.4} />
            )}
            <p>{loading ? "正在读取群消息…" : "群里的交流，会显示在这里"}</p>
            {!loading && (
              <span className="bot-im-empty-hint">
                {writableGroup ? "在这里发消息，或在招乎群里 @Bot。" : "在招乎群中 @机器人发送消息后，记录会自动同步。"}
              </span>
            )}
          </div>
        )}
        {ordered.map((entry, i) => {
          let stateLabel = stateLabels[entry.state]
          if (entry.fromApp && entry.state === "pending") stateLabel = "等待发送"
          if (entry.fromApp && entry.state === "sending") stateLabel = "正在发送"
          if (entry.mentionError) stateLabel = entry.mentionError
          else if (entry.retrying) stateLabel = "正在重试发送"
          else if (entry.canRetryText === false) stateLabel = "旧记录未注明哪一段发送失败，请先在招乎群核对。"
          else if ((entry.fromApp || entry.kind === "bot") && entry.state === "failed") stateLabel = "发送失败，请检查招乎连接"
          const date = new Date(entry.createdAt).toLocaleDateString()
          const newDate =
            i === 0 || new Date(ordered[i - 1].createdAt).toLocaleDateString() !== date
          return (
            <div key={entry.id} data-im-message={entry.id}>
              {newDate && <div className="bot-message-date">{date}</div>}
              <article className="bot-im-message" data-author={entry.kind} data-from-app={entry.fromApp || undefined}>
                <div className="bot-im-message-avatar">
                  {entry.kind === "bot" ? (
                    <BotAvatar color={bot.color} shape={bot.shape} size={26} />
                  ) : entry.fromApp ? <UserRound size={19} strokeWidth={1.6} /> : !speakers && (
                    <UsersRound size={19} strokeWidth={1.6} />
                  )}
                </div>
                <div className="bot-im-message-content">
                  <div className="bot-group-author">
                    {entry.kind === "user" && !entry.fromApp && speakers
                      ? <ImMessageSpeaker feed scope={speakers} id={entry.id}
                          previousId={!newDate && ordered[i - 1].kind === "user" && !ordered[i - 1].fromApp &&
                            entry.createdAt - ordered[i - 1].createdAt < 30 * 60_000 ? ordered[i - 1].id : undefined} />
                      : <span>{entry.fromApp ? "我 · App" : entry.kind === "bot" ? bot.name : "群成员"}</span>}
                    <time dateTime={new Date(entry.createdAt).toISOString()}>
                      {new Date(entry.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit"
                      })}
                    </time>
                  </div>
                  {entry.text && (
                    <div className="bot-group-bubble bot-im-bubble">
                      <ImMentionLabels labels={entry.mentionLabels} />
                      {entry.fromApp ? <span className="bot-im-app-text">{entry.text}</span> : <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          a: ({ href, children }) =>
                            href && parseBotWorkHistoryHref(href) ? (
                              <button
                                className="bot-im-text-button"
                                onClick={() => void openHistory(href)}
                              >
                                {children}
                                <ArrowUpRight size={13} />
                              </button>
                            ) : href && /^https?:\/\//i.test(href) ? (
                              <a href={href} target="_blank" rel="noreferrer">
                                {children}
                              </a>
                            ) : (
                              <span>{children}</span>
                            ),
                          img: ({ alt }) => <span>{alt || "图片"}</span>
                        }}
                      >
                        {entry.text}
                      </ReactMarkdown>}
                    </div>
                  )}
                  {entry.files?.length && entry.threadId ? (
                    <div className="bot-delivered-files">
                      {entry.files.map((file) => (
                        <BotDeliveredFile
                          key={file.filePath}
                          client={client}
                          botId={bot.id}
                          imConversationId={conversation.id}
                          workId={entry.workId ?? undefined}
                          threadId={entry.threadId!}
                          filePath={file.filePath}
                          attachmentPath={file.attachmentPath}
                          size={file.size}
                          delivery={entry.delivery}
                        />
                      ))}
                    </div>
                  ) : null}
                  {(entry.workId || (stateLabel && !entry.files?.length)) && (
                    <div className="bot-im-message-meta">
                      {!entry.files?.length && stateLabel && (
                        <span>{stateLabel}</span>
                      )}
                      {entry.canRetryText && writableGroup && !conversation.spaceProjectId && client.im?.retryGroupText && (
                        <button type="button" disabled={!!retryingText} onClick={() => void retryText(entry.id)}>
                          重试发送 <RefreshCw size={13} />
                        </button>
                      )}
                      {entry.workId && (
                        <button onClick={() => onWork(entry.workId!)}>
                          查看独立任务 <ArrowUpRight size={13} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </article>
            </div>
          )
        })}
      </div>
      {pendingGroupTask && <ImGroupQuestion key={pendingGroupTask.id} task={pendingGroupTask} />}
      {!executionThreadId && !latestVisible && conversation.activity.unread && (
        <button
          className="bot-im-new-messages"
          onClick={() => {
            const node = scroll.current
            if (node) node.scrollTop = node.scrollHeight
            atBottom.current = true
            setLatestVisible(true)
          }}
        >
          <ArrowDown size={14} />
          查看新消息
        </button>
      )}
      {queue.tasks.length > 0 && <ImGroupQueue queue={queue} speakers={speakers} />}
      {imComposer ? <ImGroupComposer
        key={JSON.stringify([client.hostId, conversation.id, conversation.bindingVersion, appView && conversation.publicationMode])}
        client={client} botName={bot.name} execution={execution} {...imComposer}
      /> : (
      <footer className="bot-im-composer-note">
        <UsersRound size={17} strokeWidth={1.5} />
        <span>
          {conversation.state === "revoked"
            ? "接入已解除，历史消息仍可查看"
            : conversation.contextMode === "reuse_bot_thread" ? "请在招乎群设置中解除旧连接，再重新接入。"
            : bot.archived || bot.deleting ? "此 Bot 已停用，历史消息仍可查看" : "请在招乎群内 @机器人继续交流"}
        </span>
        {execution && <GroupStopButton execution={execution} />}
      </footer>)}
    </>
  )
}

export function BotImConversationDetails({
  conversation,
  bot,
  client,
  onClose,
  onManage,
  onMain,
  onWork,
  onPreview,
  onReference,
  recentActivity,
  captureWorkNavigation,
  controller,
  selectedWork,
  workOpen,
  memoryGroupLabels,
  schedules = [],
  onBack
}: {
  conversation: Conversation
  bot: BotDefinition
  client: BotClient
  revision: number
  onClose(): void
  onManage(): void
  onMain(): void
  onWork(id: string): void
  onPreview?: React.ComponentProps<typeof BotWorkPanel>["onPreview"]
  onReference?: React.ComponentProps<typeof BotWorkPanel>["onReference"]
  recentActivity?: React.ReactNode
  captureWorkNavigation?: React.ComponentProps<typeof BotWorkPanel>["captureWorkNavigation"]
  controller: ReturnType<typeof useBotWorks>
  selectedWork: BotWorkItem | null
  workOpen: boolean
  memoryGroupLabels: ReadonlyMap<string, string>
  schedules?: BotSchedule[]
  onBack(): void
}) {
  const [view, setView] = useState<"details" | "memory" | "files" | "computer">("details")
  const filesAvailable = !!client.im?.listGroupFiles && !!imFileScope(conversation) &&
    conversation.botId === bot.id && conversation.threadId !== bot.threadId && !bot.archived && !bot.deleting
  const tab = view === "memory" || (view === "files" && !filesAvailable) ? "details" : view
  const memoryTriggerRef = useRef<HTMLButtonElement>(null)
  const returnToDetails = () => {
    setView("details")
    requestAnimationFrame(() => memoryTriggerRef.current?.focus())
  }
  const mainLabel = workOpen ? "返回群主对话" : bot.threadContext?.groupScopeId ? "前往 Bot 主对话" : "前往私人主对话"
  const publicationMode = configurablePublicationMode(conversation, !!client.im?.setPublicationMode)
  const managesMembers = conversation.state === "active" && conversation.contextMode !== "reuse_bot_thread" &&
    !conversation.spaceProjectId && conversation.bindingVersion !== undefined && client.im?.searchGroupMembers && !bot.archived && !bot.deleting
  const connectionSummary = publicationMode
    ? `${conversation.connected ? "已连接招乎" : "离线"} · ${publicationModeLabels[publicationMode]}`
    : imConversationStatus(conversation)
  return (
    <>
      <div className="bot-detail-actions">
        <button className="bot-icon-button" aria-label="关闭群详情" onClick={onClose}>
          <X size={19} />
        </button>
      </div>
      <div className="bot-profile bot-im-profile">
        <GroupAvatar />
        <h2 title={conversation.title}>{conversation.title}</h2>
        <span className="bot-im-type-label">招乎群聊 · {conversation.state === "revoked" ? "已解除接入" : conversation.contextMode === "connect_current" ? "已接到 Bot 主对话" : conversation.contextMode === "reuse_bot_thread" ? "与 App 主对话共享" : "群专属对话"}</span>
      </div>
      <Tabs value={tab} onValueChange={tab => {
        if (tab === "computer" || tab === "details" || tab === "files") setView(tab)
      }}>
        <BotDetailTabs label="招乎群详情导航" tabs={filesAvailable ? ["details", "files", "computer"] : ["details", "computer"]}
          onDetails={view === "memory" ? returnToDetails : undefined} />
        <TabsContent value="details" className="mt-0">
          {view === "memory" ? (
            <BotMemoryPanel bot={bot} client={client} peers={[]} groupId={conversation.groupScopeId ?? conversation.id}
              groupLabels={memoryGroupLabels} onBack={returnToDetails} />
          ) : (
            <div className="bot-detail-cards">
              <BotDetailCard label="群聊设置">
                <BotDetailRow label={bot.name} description={mainLabel} aria-label={mainLabel}
                  title={`${mainLabel} · ${workOpen ? conversation.title : bot.name}`}
                  icon={<BotAvatar color={bot.color} shape={bot.shape} size={30} />}
                  trailing={workOpen ? <ArrowLeft size={15} aria-hidden="true" /> : <ArrowUpRight size={15} aria-hidden="true" />}
                  onClick={workOpen ? onBack : onMain} />
                <BotDetailRow ref={memoryTriggerRef} icon={<Brain size={16} aria-hidden="true" />}
                  label="管理记忆" description="Bot 共享记忆与本群记忆" onClick={() => setView("memory")} />
                <BotDetailRow label="招乎群设置" icon={<Settings2 size={16} aria-hidden="true" />}
                  description={[connectionSummary, conversation.ownerDm && "招乎私聊", managesMembers && "群成员"].filter(Boolean).join(" · ")} aria-haspopup="dialog" onClick={onManage} />
              </BotDetailCard>
              {recentActivity}
              <BotWorkPanel
                key={conversation.id}
                client={client}
                botId={bot.id}
                controller={controller}
                onPreview={onPreview}
                onReference={onReference}
                captureWorkNavigation={captureWorkNavigation}
                selected={selectedWork}
                onSelect={(id) => (id ? onWork(id) : onBack())}
                onBack={onBack}
                groupId={conversation.id}
                speakerGroup={conversation}
                readOnlyGroup={conversation.state !== "active"}
                heading="群内任务"
                backLabel="返回群聊"
                disabled={Boolean(bot.archived || bot.deleting)}
              />
              <BotSchedulePanel
                botId={bot.id}
                client={client}
                groupId={conversation.id}
                readOnly={conversation.state !== "active" || Boolean(bot.archived || bot.deleting)}
                emptyMessage={conversation.state === "active" && !bot.archived && !bot.deleting
                  ? "在群里安排一项定期工作，或点击 + 创建。" : "暂无历史例行任务"}
                schedules={schedules.filter(
                  (item) => item.botId === bot.id && item.audienceKey === `im:${conversation.groupScopeId ?? conversation.id}`
                )}
              />
            </div>
          )}
        </TabsContent>
        {filesAvailable && <TabsContent value="files" className="mt-0">
          <BotFilesPanel bot={bot} client={client} imGroup={conversation}
            refreshKey={String(conversation.activity.version)} />
        </TabsContent>}
        <TabsContent value="computer" className="mt-0">
          <BotTaskBrowser client={client} botId={bot.id}
            mainScope={botImBrowserScope(conversation.id, bot.id)}
            works={[...controller.priority, ...controller.items.filter(item => !controller.priority.some(p => p.id === item.id))]}
            selectedWork={selectedWork} onWork={onWork} />
        </TabsContent>
      </Tabs>
    </>
  )
}
