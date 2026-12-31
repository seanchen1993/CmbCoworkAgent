import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { ChevronRight, CircleCheck, ClipboardCheck, Loader2, MessageCircle, MessageCircleMore, MessagesSquare, Reply } from "lucide-react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { BotWorkTimeline, type ActivityContext } from "./BotWorkTimeline"
import { canReferenceWork, type ReferenceWork } from "./BotWorkReference"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import type { Message, Thread, ToolCall, ToolCallState } from "@/types"
import { StreamingMarkdown } from "@/components/chat/StreamingMarkdown"
import { ChatPresentationContext } from "@/components/chat/chat-presentation-context"
import { matchesBotThreadDraftRef } from "@/lib/bot-conversation-draft"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import { mergeBotMessageOrigins, quietBotTurnMessageIds } from "@/lib/bot-routine-visibility"
import { matchesBoundBotWorkThreadSummary } from "@/lib/bot/work-thread-summary"
import { BOARD_LABELS, boardRuntimeLabel, canCompleteFromPreview, resolveBotWorkStatus } from "@/lib/bot/work-status"
import { botErrorMessage } from "@/lib/bot-error-message"
import { isVisibleCheckpointTranscriptMessage } from "@/lib/goal-transcript"
import { liveStreamMessageRole, type LiveStreamMessage } from "@/lib/live-stream-messages"
import { isThreadDeletionPending } from "@/lib/store"
import { useThreadContext } from "@/lib/thread-context"
import { getToolLabel } from "@/lib/tool-labels"
import { buildToolResultAssociations, getWorkerToolUiKey } from "@/lib/worker-tool-result-key"
import { parseBotHistoryFileDelivery } from "../../../../shared/bots/file-delivery"
import { parseBotMessageReply, projectBotReplyInput } from "../../../../shared/bots/message-reply"
import { BOT_ROUTINE_SILENT, isBotRoutineSilent } from "../../../../shared/bots/routine-silence"
import { botContinuationTaskId } from "../../../../shared/bots/task-continuation"
import { useBotReadState } from "./use-bot-read-state"
import { usesBotAttachmentLayout, type BotClient, type BotMessageOrigin, type BotTask } from "../../../../shared/bots/contracts"
import { nativeBotWorkAudience, nativeBotWorkSource, isLocalBotWork, type BotWorkItem } from "../../../../shared/bots/work"
import { isVisibleTranscriptMessage, mergeCheckpointAuthorityTranscriptMessages } from "../../../../shared/checkpoint-transcript"
import { projectVisibleChatSearchContent } from "../../../../shared/chat-search-visible-content"
import { projectCoordinatorTranscriptNoise } from "../../../../shared/internal-notification-turn"
import { getMessageProviderOccurrenceIdentity } from "../../../../shared/message-role-collision"
import { cleanUserAttachmentContentForDisplay } from "../../../../shared/user-attachment-display"
import { projectMarkdownVisibleText } from "../../../../shared/markdown-visible-text"
import { BotWorkStatus } from "./BotWorkStatus"

const PAGE_LIMIT = 16
const PAGE_BYTES = 96 * 1024
const REPLY_CHARS = 2400
const LIVE_TAIL_LIMIT = 24
const REQUEST_ANCHOR_LIMIT = 128

const NARROW_PREVIEW_QUERY = "(max-width: 900px)"
function subscribePreviewWidth(onChange: () => void): () => void {
  const query = window.matchMedia(NARROW_PREVIEW_QUERY)
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}
export function isBotDetailsOverlay(): boolean {
  return window.matchMedia(NARROW_PREVIEW_QUERY).matches
}

export const BOT_WORK_DELETION_PENDING_MESSAGE = "清理尚未完成，可在主对话继续删除此任务。"

export function isWorkDeletionPending(work: BotWorkItem | null): boolean {
  return work?.deletionPending === true
}

type PreviewReply = ({ text: string; partial: boolean; progress?: "recent" } | { delivered: true }) & { orderUnconfirmed?: true }
type PreviewTaskIdentity = Pick<BotTask, "id" | "requestId">
type ActivityMessage = LiveStreamMessage & { role?: Message["role"]; created_at?: Date; subagent_tool_call_id?: string }

function previewMessageRole(message: ActivityMessage): string {
  return message.role ?? liveStreamMessageRole(message.type)
}

function findLiveRequest(messages: readonly ActivityMessage[], task?: PreviewTaskIdentity): number {
  if (!task) return -1
  const start = Math.max(0, messages.length - REQUEST_ANCHOR_LIMIT)
  for (let index = messages.length - 1; index >= start; index--) {
    const message = messages[index]
    if (previewMessageRole(message) !== "user") continue
    // Managed turns echo the Host request ID. A yielded run has its own exact continuation ID.
    return message.id && (message.id === task.requestId || botContinuationTaskId(message.id) === task.id)
      ? index : -1
  }
  return -1
}

function isSilentPreviewEnd(message: Message): boolean {
  return message.role === "assistant" && !message.subagent_tool_call_id && !message.tool_calls?.length &&
    typeof message.content === "string" && isBotRoutineSilent(message.content)
}

export function projectBotWorkPreviewReply(
  messages: readonly Message[],
  truncatedMessageIds: readonly string[] = [],
  hasOlderRows = false,
  origins: readonly BotMessageOrigin[] = []
): PreviewReply | null {
  // A stabilized current-run copy can be persisted after the guided reply.
  // Keep the original provider occurrence in its durable transcript position.
  const transcript = mergeCheckpointAuthorityTranscriptMessages(messages, [])
  const quiet = origins.length ? quietBotTurnMessageIds(transcript, mergeBotMessageOrigins(origins, [])) : undefined
  const firstUser = transcript.findIndex(message => message.role === "user")
  const leadingEnd = firstUser === -1 ? transcript.length : firstUser
  // A bounded page can cut off the source of a quiet turn. Its text cannot
  // be confirmed as visible, even if the final marker is still in the page.
  const leadingAssistant = hasOlderRows ? transcript.slice(0, leadingEnd)
    .findLast(message => message.role === "assistant" && !message.subagent_tool_call_id) : undefined
  const quietLeadingText = leadingAssistant && isSilentPreviewEnd(leadingAssistant)
  // The full task places a confirmed delivery at its assistant tool call.
  const results = buildToolResultAssociations(transcript)
  for (let index = transcript.length - 1; index >= 0; index--) {
    const message = transcript[index]
    if (message.role !== "assistant" || message.subagent_tool_call_id ||
      quiet?.has(message.id) || !isVisibleCheckpointTranscriptMessage(message)) continue
    const delivered = message.tool_calls?.some((call, callIndex) => {
      if (call.name !== "bot_deliver_files") return false
      const result = results.get(getWorkerToolUiKey(message.id, call.id, callIndex))
      return result && !result.is_error && parseBotHistoryFileDelivery(result.content, message.botHistoryDeliveryScope) !== null
    })
    const text = quietLeadingText && index < leadingEnd ? "" : visiblePreviewAssistant(message).text
    if (!delivered && !text) continue
    const identity = getMessageProviderOccurrenceIdentity(message)
    const orderUnconfirmed = hasOlderRows && Boolean(message.provider_source_id) &&
      message.provider_source_id !== message.id && !messages.some((other) =>
        other.id !== message.id && getMessageProviderOccurrenceIdentity(other) === identity
      )
    return {
      ...(delivered ? { delivered: true } : {
        text: text.slice(0, REPLY_CHARS),
        partial: text.length > REPLY_CHARS || Boolean(message.content_is_projection) ||
          truncatedMessageIds.includes(message.id),
        ...(message.tool_calls?.length ? { progress: "recent" as const } : {})
      }),
      ...(orderUnconfirmed ? { orderUnconfirmed: true } : {})
    }
  }
  return null
}

type PreviewActivity = { text: string; partial: boolean; tool: string | null }
const NO_ACTIVITY: PreviewActivity = { text: "", partial: false, tool: null }
const noActivity = () => NO_ACTIVITY
const fileTools = new Set(["read_file", "write_file", "edit_file", "grep", "glob"])

function previewToolLabel(call: ToolCall): string {
  const label = getToolLabel(call.name, { showToolName: false })
  if (!fileTools.has(call.name)) return label
  // Show a short filename for structured file tools. Commands, queries, and
  // arbitrary arguments remain in the full conversation.
  const path = call.args?.file_path ?? call.args?.path ?? (call.name === "glob" ? call.args?.pattern : undefined)
  const name = typeof path === "string" ? path.split(/[/\\]/).at(-1) : undefined
  return name && /^[\p{L}\p{N}_.-]{1,80}$/u.test(name) ? `${label} · ${name}` : label
}

function previewAssistantText(content: ActivityMessage["content"]): string {
  const blocks = typeof content === "string" ? [content] : (content ?? []).flatMap((block) => {
    if (!block || typeof block !== "object") return []
    const part = block as { type?: unknown; text?: unknown }
    return part.type === "text" && typeof part.text === "string" ? [part.text] : []
  })
  const text = blocks.join("\n")
  // The opening tag itself can be split across streaming frames.
  const trimmed = text.trimStart()
  if (trimmed.length <= 7 && "<think>".startsWith(trimmed.toLowerCase())) return ""
  const body = splitBotInlineReasoning(text).body
  return body === text && blocks.length > 1 ? blocks.map(block => splitBotInlineReasoning(block).body).join("\n") : body
}

function visiblePreviewAssistant(message: ActivityMessage) {
  const visible = projectCoordinatorTranscriptNoise("assistant", previewAssistantText(message.content), message.tool_calls)
  const text = visible.contentText.trim()
  const silent = isBotRoutineSilent(text)
  return {
    ...visible,
    silent,
    text: visible.hidden || !isVisibleTranscriptMessage("assistant", text) || silent
      ? "" : text
  }
}

/** Inspect only the current run's bounded tail and its latest unresolved tool batch. */
export function projectBotWorkPreviewActivity(
  messages: readonly ActivityMessage[],
  turnStart: number,
  toolStates: Readonly<Record<string, Pick<ToolCallState, "status" | "updatedAt">>>,
  showTool: boolean,
  activeTask?: PreviewTaskIdentity
): PreviewActivity {
  const requestIndex = findLiveRequest(messages, activeTask)
  const first = Math.max(requestIndex + 1, messages.length - LIVE_TAIL_LIMIT)
  const returned = new Set<string>()
  let tool: string | null = null
  let latestAssistant = true
  for (let index = messages.length - 1; index >= first; index--) {
    const message = messages[index]
    const started = new Date(message.start_at ?? message.created_at ?? NaN).getTime()
    if (requestIndex < 0 && !(started >= turnStart)) break
    if (message.subagent_tool_call_id) continue
    const role = previewMessageRole(message)
    if (role === "tool" && message.tool_call_id) {
      returned.add(message.tool_call_id)
      continue
    }
    if (role !== "assistant") break
    const visible = visiblePreviewAssistant(message)
    if (!message.tool_calls?.length && visible.silent) break
    if (latestAssistant && showTool && !visible.hidden) {
      const pending = visible.visibleToolCalls?.find((call) => {
        if (!call.id || !call.name || returned.has(call.id)) return false
        const state = toolStates[call.id]
        return !state || state.updatedAt.getTime() < started ||
          state.status === "queued" || state.status === "running"
      })
      if (pending) tool = previewToolLabel(pending)
    }
    latestAssistant = false
    const { text } = visible
    if (!text || BOT_ROUTINE_SILENT.startsWith(text)) continue
    return { text: text.slice(-REPLY_CHARS), partial: text.length > REPLY_CHARS, tool }
  }
  return tool ? { ...NO_ACTIVITY, tool } : NO_ACTIVITY
}

type ActivePreviewTask = PreviewTaskIdentity & Pick<BotTask, "threadId" | "state" | "createdAt" | "updatedAt">

// useSyncExternalStore requires the same snapshot object while the visible
// activity is unchanged, even if another tool produced a new event.
function activitySnapshot(read: () => PreviewActivity) {
  let previous = NO_ACTIVITY
  return () => {
    const next = read()
    if (next.text !== previous.text || next.partial !== previous.partial || next.tool !== previous.tool)
      previous = next
    return previous
  }
}

// A live tail can be replaced by tools and retries. Only subscribe inside
// the current timeline row so it cannot replace a saved reply.
function CurrentActivity({ task }: { task: ActivePreviewTask }) {
  const context = useThreadContext()
  const { threadId, id: taskId, requestId } = task
  // This row is keyed by task. Later updates must not move the turn boundary.
  const [turnStart] = useState(task.updatedAt)
  const subscribe = useCallback((listener: () => void) => {
    const state = context.subscribeToThreadState(threadId, listener)
    const stream = context.subscribeToStream(threadId, listener)
    context.initializeThread(threadId)
    return () => { state(); stream() }
  }, [context, threadId])
  const snapshot = useMemo(() => activitySnapshot(() => {
    if (!requestId || isThreadDeletionPending(threadId)) return NO_ACTIVITY
    const state = context.getThreadState(threadId)
    const stream = context.getStreamData(threadId)
    if (!state.scheduledTaskLoading && !stream.isLoading) return NO_ACTIVITY
    return projectBotWorkPreviewActivity(
      state.scheduledTaskLoading ? state.messages : stream.liveMessages,
      Math.max(turnStart, state.activeTurnStartTime ?? 0),
      state.toolCallStates,
      !state.pendingApproval && !state.pendingUserInput && !state.pendingApprovals.length,
      { id: taskId, requestId }
    )
  }), [context, threadId, taskId, requestId, turnStart])
  const activity = useSyncExternalStore(subscribe, snapshot, noActivity)
  const text = activity.text && projectMarkdownVisibleText(activity.text).text.trim()
  if (text) return <span title={text.length > 120 ? text.slice(0, 120) + "…" : text}>{text}</span>
  return activity.tool && <span className="bot-event-tool" key={activity.tool} title={activity.tool}>{activity.tool}</span>
}

function matchesPreviewThread(thread: Thread | null, work: BotWorkItem): boolean {
  if (!thread || thread.thread_id !== work.threadId) return false
  const metadata = thread.metadata
  if (!metadata || metadata.botGroupId != null || (metadata.botSpaceId ?? null) !== (work.spaceId ?? null)) return false
  const source = nativeBotWorkSource(work)
  if ((metadata.botMockBindingId ?? null) !== (source?.bindingId ?? null)) return false
  if (source && (metadata.botMockConversationId !== source.conversationId ||
      metadata.botMockGrantVersion !== source.grantVersion || metadata.botAudienceKey !== nativeBotWorkAudience(work) ||
      (metadata.botMockTransport != null && metadata.botMockTransport !== "im"))) return false
  const link = work.conversation
  if (link) {
    return link.ref.kind === "local_thread" && matchesBotThreadDraftRef(thread, link.ref) &&
      matchesBoundBotWorkThreadSummary(thread, work)
  }
  return metadata.botId === work.botId && metadata.botWorkId === work.id &&
    metadata.botHostId === "local" &&
    (metadata.botAudienceKey ?? "desktop") === nativeBotWorkAudience(work)
}

type History = {
  owner: string
  activityVersion?: number
  reply?: PreviewReply | null
  error?: boolean
}

export function BotWorkPreview({
  client,
  foreground,
  projectMainThreadId,
  overlay,
  work,
  title,
  directoryError,
  activeTask,
  pendingQuestion,
  shareResult,
  timeline,
  onReference,
  onDismiss,
  onOpen,
  onOpenMain,
  onRefresh,
  readOnly
}: {
  client: Pick<BotClient, "markRead" | "im" | "board" | "works">
  foreground: boolean
  projectMainThreadId?: string
  overlay?: boolean
  work: BotWorkItem | null
  title: string
  directoryError: string | null
  activeTask?: ActivePreviewTask
  shareResult?: React.ReactNode
  timeline?: ActivityContext
  onReference?: ReferenceWork
  pendingQuestion?: React.ReactNode
  onDismiss(restoreFocus: boolean): void
  onOpen(): void
  onOpenMain?(): void
  onRefresh(): void
  readOnly?: boolean
}) {
  const [completing, setCompleting] = useState(false)
  const [completionError, setCompletionError] = useState<string>()
  const completion = useRef<{ version: number; operationId: string } | null>(null)
  const canComplete = work && (!work.spaceId || work.threadInitialized) && client.works && !readOnly && !activeTask && canCompleteFromPreview(work)
  const complete = async () => {
    if (!canComplete || !work || !client.works || completing) return
    setCompleting(true)
    setCompletionError(undefined)
    if (completion.current?.version !== work.version)
      completion.current = { version: work.version, operationId: crypto.randomUUID() }
    try {
      await client.works.lifecycle({ botId: work.botId, workId: work.id, expectedVersion: work.version,
        action: "complete", operationId: completion.current.operationId })
    } catch (error) {
      setCompletionError(botErrorMessage(error))
    } finally {
      setCompleting(false)
      onRefresh()
    }
  }
  const [selectedTab, setSelectedTab] = useState<"progress" | "reply" | undefined>(
    timeline?.startOpen ? "progress" : undefined
  )
  const floatingPreview = useRef<HTMLElement>(null)
  const narrow = useSyncExternalStore(subscribePreviewWidth, isBotDetailsOverlay, () => false) || overlay === true
  const currentWork = useRef(work)
  useLayoutEffect(() => { currentWork.current = work }, [work])
  const [history, setHistory] = useState<History | null>(null)
  const [verifiedOwner, setVerifiedOwner] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const link = work?.conversation
  const deletionPending = isWorkDeletionPending(work)
  const hasTimeline = timeline && work && !deletionPending && !work.deletionCommitted &&
    (projectMainThreadId ? !!work.spaceId && work.parentThreadId === projectMainThreadId : !work.spaceId) &&
    (!work.conversation || work.conversation.state === "bound")
  const status = work ? resolveBotWorkStatus(work) : undefined
  const approving = !!work?.pendingApprovalRequestId || work?.execution?.phase === "waiting_approval" ||
    work?.execution?.waitingFor.some(wait => wait.kind === "approval")
  const working = status?.icon === "running" || status?.icon === "queued"
  // Details may arrive after the dialog mounts. Choose once, even if the run
  // finishes while someone is reading the timeline.
  const awaitingAcceptance = work?.boardStatus === "in_review" && !!(work.resultPublicationId || work.timelinePublication)
  const tab = selectedTab ?? (working || approving || awaitingAcceptance || (work?.spaceId && !work.threadInitialized) ? "progress" : "reply")
  if (hasTimeline && !selectedTab) setSelectedTab(tab)
  const showingProgress = !!hasTimeline && tab === "progress"
  const scrollBody = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (scrollBody.current) scrollBody.current.scrollTop = 0
  }, [showingProgress, work?.id])
  const canRead = Boolean(work?.threadInitialized && isLocalBotWork(work) &&
    !deletionPending && !work.deletionCommitted && (!link || link.state === "bound"))
  const owner = canRead && work
    ? JSON.stringify([work.botId, work.id, work.threadId, work.audienceKey, work.source?.grantVersion, link?.ref])
    : null
  const visibleHistory = history?.owner === owner ? history : null
  // A newer snapshot can arrive while the previous version of the reply is still on screen.
  const contentReady = showingProgress ? verifiedOwner === owner :
    Boolean(visibleHistory && !visibleHistory.error && visibleHistory.activityVersion === work?.activity?.version)
  const previewReady = canRead
    ? contentReady
    : Boolean(work && !work.threadInitialized && isLocalBotWork(work) && (!link || link.state === "bound") &&
        !deletionPending && !work.deletionCommitted)
  useBotReadState(client, work?.activity, foreground && previewReady)
  const task = activeTask && activeTask.threadId === work?.threadId &&
    (activeTask.state === "running" || activeTask.state === "waiting_user") ? activeTask : undefined
  const runningRequest = task?.state === "running" ? task.requestId : undefined
  const requestCreatedAt = task?.createdAt
  const reply = visibleHistory?.reply
  const rawGoal = work?.goal ?? ""
  const goalKey = JSON.stringify([work?.botId, work?.id, rawGoal])
  const [goalOrigin, setGoalOrigin] = useState<{ key: string; origin?: BotMessageOrigin["origin"]; error?: true } | null>(null)
  const needsGoalOrigin = Boolean(parseBotMessageReply(rawGoal)) || /<\/?attachment\b/i.test(rawGoal)
  useEffect(() => {
    if (!work || !needsGoalOrigin) return
    let disposed = false
    void window.api.bots.messageOrigins(work.botId, [`work-start-${work.id}`], undefined, work.id)
      .then(origins => { if (!disposed) setGoalOrigin({ key: goalKey, origin: origins[0]?.origin }) })
      .catch(() => { if (!disposed) setGoalOrigin({ key: goalKey, error: true }) })
    return () => { disposed = true }
  }, [goalKey, needsGoalOrigin, retry])
  const goalReply = goalOrigin?.key === goalKey && goalOrigin.origin?.kind === "user" ? goalOrigin.origin.replyTo : undefined
  const literalGoal = goalOrigin?.key === goalKey && usesBotAttachmentLayout(goalOrigin.origin)
  const goal = useMemo(() => {
    const text = projectBotReplyInput(rawGoal, goalReply, true)
    return projectVisibleChatSearchContent("user", literalGoal ? text : cleanUserAttachmentContentForDisplay(text)).trim()
  }, [rawGoal, goalReply, literalGoal])

  useLayoutEffect(() => {
    if (narrow) return
    const preview = floatingPreview.current
    const workspace = preview?.closest<HTMLElement>(".bots-workspace")
    const conversation = workspace?.querySelector<HTMLElement>(':scope > .bots-conversation[data-bot-floating-chat="true"]')
    if (!preview || !workspace || !conversation) return

    let footer: HTMLElement | null = null
    const measure = () => {
      const rect = footer?.getBoundingClientRect()
      const bottom = rect?.height ? Math.max(24, Math.ceil(workspace.getBoundingClientRect().bottom - rect.top + 12)) : 24
      const value = `${bottom}px`
      if (preview.style.bottom !== value) preview.style.bottom = value
    }
    const resize = new ResizeObserver(measure)
    const observeFooter = () => {
      const next = conversation.querySelector<HTMLElement>(
        ':scope > .bot-conversation-content > [data-chat-surface="bot"] > [data-chat-footer]'
      )
      if (footer === next) return
      if (footer) resize.unobserve(footer)
      footer = next
      if (footer) resize.observe(footer)
      measure()
    }
    resize.observe(conversation)
    observeFooter()
    // Details can open a task before the main conversation finishes mounting.
    const children = new MutationObserver(observeFooter)
    children.observe(conversation, { childList: true })
    return () => {
      children.disconnect()
      resize.disconnect()
      preview.style.removeProperty("bottom")
    }
  }, [narrow])

  useEffect(() => {
    const work = currentWork.current
    if (!owner || !work) return
    let disposed = false
    let verified = false
    void (async () => {
      const thread = await window.api.threads.get(work.threadId)
      if (disposed) return
      if (!matchesPreviewThread(thread, work)) throw new Error("无法确认任务会话")
      verified = true
      setVerifiedOwner(owner)
      // Progress uses scoped host events. Fetch transcript pages only on the reply tab.
      if (showingProgress) return
      const options = { limit: PAGE_LIMIT, byteBudget: PAGE_BYTES }
      // Partial responses are checkpointed during streaming. Read backwards
      // from the active input, even if many pages of tool calls followed it.
      const page = await window.api.threads.getMessagesPage(work.threadId, {
        ...options, targetMessageId: runningRequest
      }).catch(error => {
        if (disposed || !runningRequest || requestCreatedAt == null ||
            !String(error).includes("target-window message was not found")) throw error
        // The input may not have landed yet, or a legacy thread may lack its ID.
        return window.api.threads.getMessagesPage(work.threadId, options)
      })
      if (disposed) return
      const cutoff = runningRequest && !page.messages.some(row => row.role === "user" && row.id === runningRequest)
        ? requestCreatedAt : undefined
      const stableRows = (rows: Message[]) => cutoff == null ? rows :
        rows.filter(row => new Date(row.created_at).getTime() < cutoff)
      let messages = stableRows(page.messages)
      let truncated = page.truncatedMessageIds
      let hasOlderRows = page.hasMore
      // Tool traffic, a provider alias, or a quiet turn's source may be one page back.
      const firstReply = messages.some(isSilentPreviewEnd) ? null :
        projectBotWorkPreviewReply(messages, truncated, hasOlderRows)
      if ((!firstReply || firstReply.orderUnconfirmed) && page.hasMore &&
          page.beforeOrdinal !== null && page.beforeMessageId !== null) {
        const previous = await window.api.threads.getMessagesPage(work.threadId, {
          ...options,
          beforeOrdinal: page.beforeOrdinal,
          beforeMessageId: page.beforeMessageId
        })
        if (disposed) return
        messages = [...stableRows(previous.messages), ...messages]
        truncated = [...(previous.truncatedMessageIds ?? []), ...(page.truncatedMessageIds ?? [])]
        hasOlderRows = previous.hasMore
      }
      const sourceIds = messages.some(isSilentPreviewEnd)
        ? messages.filter(message => message.role === "user").map(message => message.id) : []
      const origins = sourceIds.length
        ? await window.api.bots.messageOrigins(work.botId, sourceIds, undefined, work.id) : []
      if (disposed) return
      const reply = messages === page.messages && firstReply ? firstReply :
        projectBotWorkPreviewReply(messages, truncated, hasOlderRows, origins)
      setHistory({ owner, reply, activityVersion: work.activity?.version })
    })().catch(() => {
      if (disposed) return
      if (!verified) setVerifiedOwner(null)
      setHistory({ owner, error: true })
    })
    return () => { disposed = true }
  }, [owner, work?.updatedAt, work?.activity?.version, work?.executionState, task?.id, runningRequest, requestCreatedAt, retry, showingProgress])

  const workTitle = work?.title ?? title
  // Keep the header stable across tabs. The timeline has its own runtime row.
  const runtime = showingProgress && working ? boardRuntimeLabel(work) : undefined
  const headerStatus = hasTimeline && working
    ? { ...status, label: BOARD_LABELS[work.boardStatus ?? "in_progress"] }
    : status
  const reference = work && onReference && canReferenceWork(work, projectMainThreadId) ? onReference : undefined
  const conclusion = status?.summary
  const decision = work?.resultNeedsUser
  const firstLine = reply && "text" in reply && !reply.partial && !reply.progress && !reply.orderUnconfirmed
    ? reply.text.trimStart().split("\n", 1)[0].trimEnd() : undefined
  // A routine acknowledgement in the parent chat belongs on the timeline.
  // Keep decisions and explicit delivery / blocking assessments beside the reply.
  const assessment = work?.resultConclusion?.kind
  const reading = !work || (canRead && !visibleHistory)
  const showSummary = !reading && !approving && work?.state !== "completed" && conclusion && conclusion !== decision && conclusion !== firstLine &&
    (!reply || assessment === "ready" || assessment === "blocked" || status?.tone === "attention" || status?.tone === "error")
  const { icon: OpenIcon, label: openLabel } = link?.state === "detached"
    ? { icon: MessagesSquare, label: "打开原会话" }
    : approving
      ? { icon: ClipboardCheck, label: "前往审批" }
      : { icon: MessageCircle, label: "打开聊天" }
  const content = <>
      <header className="bot-work-preview-header">
        <div className="bot-preview-toolbar">
          {headerStatus && <BotWorkStatus status={headerStatus} service={!!work?.readyServiceState} />}
          <div className="bot-preview-actions" role="group" aria-label="任务操作">
            {canComplete && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" className="bot-icon-button" aria-label="标记为任务完成"
                    disabled={completing} onClick={() => void complete()}>
                    {completing ? <Loader2 size={17} className="animate-spin" aria-hidden="true" /> :
                      <CircleCheck size={17} aria-hidden="true" />}
                  </button>
                </TooltipTrigger>
                <TooltipContent className="bot-control-tooltip" side="bottom" sideOffset={6}>标记为任务完成</TooltipContent>
              </Tooltip>
            )}
            {work && reference && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" className="bot-icon-button bot-preview-quote" aria-label="引用任务" onClick={() => reference(work)}>
                    <Reply size={17} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent className="bot-control-tooltip" side="bottom" sideOffset={6}>引用到主对话</TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <button type="button" className="bot-icon-button bot-preview-open" aria-label={openLabel}
                  disabled={!work || work.deletionCommitted || deletionPending || (!!work.spaceId && !work.threadInitialized)} onClick={onOpen}>
                  <OpenIcon size={17} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent className="bot-control-tooltip" side="bottom" sideOffset={6}>{openLabel}</TooltipContent>
            </Tooltip>
          </div>
        </div>
        <DialogPrimitive.Title asChild><h2 title={workTitle}>{workTitle}</h2></DialogPrimitive.Title>
        {hasTimeline && (
          <div className="bot-preview-switch" role="group" aria-label="任务预览内容">
            <button type="button" aria-pressed={showingProgress} onClick={() => setSelectedTab("progress")}>任务进展</button>
            <button type="button" aria-pressed={!showingProgress} onClick={() => setSelectedTab("reply")}>最近回复</button>
          </div>
        )}
      </header>
      <div className="bot-work-preview-content" ref={scrollBody}>
        {completionError && canComplete && <p className="bot-work-preview-note" role="alert">{completionError}</p>}
        {work && shareResult}
        {pendingQuestion}
        {approving && !showingProgress && !deletionPending && link?.state !== "detached" && (
          <button type="button" className="bot-preview-approval" onClick={onOpen}>
            <ClipboardCheck size={16} aria-hidden="true" />
            <span>有操作等你审批</span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        )}
        {showingProgress ? (
          <BotWorkTimeline client={client} work={work} onReference={reference} runtime={runtime}
            currentActivity={owner && verifiedOwner === owner && task?.state === "running" && status?.icon === "running"
              ? <CurrentActivity key={task.id} task={task} /> : null}
            goal={needsGoalOrigin && (goalOrigin?.key !== goalKey || goalOrigin.error) ? "" : goal} context={timeline} />
        ) : <>
          {decision && (
            <p className="bot-work-preview-note">
              <span className="min-w-0 break-words">{decision}</span>
              {onOpenMain && <button type="button" className="shrink-0" onClick={onOpenMain}>前往主对话</button>}
            </p>
          )}
          {showSummary && (
            <p className="bot-work-preview-note">
              <span className="min-w-0 line-clamp-3 break-words" title={conclusion}>{conclusion}</span>
            </p>
          )}
          {!work && directoryError ? (
            <p className="bot-work-preview-note" role="alert">
              {directoryError} <button type="button" onClick={onRefresh}>重试</button>
            </p>
          ) : reading ? (
            <p className="bot-work-preview-note bot-preview-loading" role="status">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" /> 正在读取任务…
            </p>
          ) : deletionPending ? (
            <p className="bot-work-preview-note">{BOT_WORK_DELETION_PENDING_MESSAGE}</p>
          ) : visibleHistory?.error ? (
            <p className="bot-work-preview-note" role="alert">
              暂时无法读取回复。{" "}
              <button type="button" onClick={() => {
                setHistory(null)
                setRetry((value) => value + 1)
              }}>重试</button>
            </p>
          ) : reply && "delivered" in reply ? (
            <p className="bot-work-preview-note">已交付附件，打开聊天查看</p>
          ) : reply ? (
            <article className="bot-work-preview-reply" aria-label={
              reply.orderUnconfirmed ? "回复片段" :
                reply.progress === "recent" ? "最近进展" : "最近回复"
            }>
              <ChatPresentationContext.Provider value="bot">
                <StreamingMarkdown isStreaming={false} botTranscript>{reply.text}</StreamingMarkdown>
              </ChatPresentationContext.Provider>
              {reply.orderUnconfirmed ? (
                <p className="bot-work-preview-note">回复片段。打开聊天查看最近回复。</p>
              ) : reply.partial && (
                <p className="bot-work-preview-note">打开聊天查看完整回复。</p>
              )}
            </article>
          ) : link?.state !== "detached" && !decision && !showSummary && !approving && (
            <div className="bot-preview-empty" role="status">
              <MessageCircleMore size={22} strokeWidth={1.6} aria-hidden="true" />
              {status?.icon === "waiting" ? "等待你回复" : working ? "新回复会自动显示在这里" : "还没有回复"}
            </div>
          )}
          {!reading && <div className="bot-preview-context">
            {needsGoalOrigin && (goalOrigin?.key !== goalKey || goalOrigin.error) ? (
              <p className="bot-work-preview-note">
                {goalOrigin?.key === goalKey && goalOrigin.error ? <button onClick={() => setRetry(value => value + 1)}>重试读取任务要求</button> : "正在读取任务要求…"}
              </p>
            ) : goal && (
              <details className="bot-work-preview-goal">
                <summary>任务要求<ChevronRight size={13} aria-hidden="true" /></summary>
                <p>{goal}</p>
              </details>
            )}
            {conclusion && !decision && onOpenMain && <button type="button" onClick={onOpenMain}>前往主对话</button>}
          </div>}
        </>}
      </div>
  </>
  return (
    <DialogPrimitive.Root open modal={narrow} onOpenChange={open => { if (!open) onDismiss(false) }}>
      {narrow && <DialogPrimitive.Overlay className="bot-work-preview-overlay" />}
      <DialogPrimitive.Content asChild aria-describedby={undefined}
        onOpenAutoFocus={event => {
          event.preventDefault()
          floatingPreview.current?.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          event.preventDefault()
          onDismiss(true)
        }}>
        <section ref={floatingPreview} className="bot-work-preview" tabIndex={-1}
          {...(narrow ? { "data-cmb-modal-dialog": "true" } :
            { role: "region", "aria-label": "任务预览", "aria-labelledby": undefined })}>
          {content}
        </section>
      </DialogPrimitive.Content>
    </DialogPrimitive.Root>
  )
}
