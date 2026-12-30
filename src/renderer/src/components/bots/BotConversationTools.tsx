import { ImMentionLabels } from "./ImMentionLabels"
import { useImSpeakers } from "./use-im-speakers"
import { ImMessageSpeaker } from "./ImMessageSpeaker"
import { isBotContinuationReceipt } from "../../../../shared/bots/turn-feedback"
import { botGroupReceipt } from "@/lib/bot-group-receipt"
import { AttachmentReceipt, MessageImageGallery } from "@/components/chat/MessageImageGallery"
import { BotHistorySources } from "./BotHistorySources"
import { BotWorkInstruction } from "./BotWorkInstruction"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotGroupStageSource, BotStageShareDetails } from "../../../../shared/bots/im-channel"
import { parseBotWorkAttachmentHref, parseBotWorkHistoryHref, parseBotWorkHref } from "../../../../shared/bots/work-history"
import { parseBotThreadHistoryHref } from "../../../../shared/bots/thread-history"
import { attachmentDisplayText, cleanUserAttachmentContentForDisplay } from "../../../../shared/user-attachment-display"
import { isThreadDeletionPending, isThreadRetired, useAppStore } from "@/lib/store"
import {
  ensureBotWorkThreadSummary,
  openBotWorkThreadChat,
  resolveBotWorkThreadForNavigation
} from "@/lib/bot/work-thread-summary"
import { matchesBotThreadDraftRef, referenceBotConversationDraft } from "@/lib/bot-conversation-draft"
import { WorkReferenceAction } from "./BotWorkReference"
import { botHistoryReceipt } from "@/lib/bot-history-receipt"
import { useChatSourceNavigation } from "@/lib/chat-source-navigation"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { ChevronRight, Clock, Hand } from "lucide-react"
import type { Message, ToolCall, ToolResult } from "@/types"
import type {
  BotClient,
  BotTask,
  BotDefinition,
  BotMessageOrigin,
  BotSchedule
} from "../../../../shared/bots/contracts"
import { useThreadContext, useThreadStateSelector } from "@/lib/thread-context"
import {
  ChatHistorySourceContext,
  ChatShareBotReplyContext,
  ChatPresentationContext,
  ChatDesktopWorkIdContext,
  ChatReplySourceContext,
  ChatActivityPresentationContext,
  ChatExecutionDetailsContext,
  ChatFilePresentationContext,
  ChatMessageVisibilityContext,
  ChatMessagePresentationContext,
  ChatUserTextPresentationContext,
  ChatUserHeadingContext,
  ChatUserImagePresentationContext,
  ChatToolPresentationContext
} from "../chat/chat-presentation-context"
import { botWorkCardIds, botWorkReceipt, loadBotWorkCards, type BotWorkCard } from "@/lib/bot-work-receipt"
import { botWorkResultLabel } from "../../../../shared/bots/work-result"
import { delegatedTaskReceipt, pendingExchangeLabel } from "@/lib/bot-exchange-view"
import { BotExchangePanel } from "./BotExchangePanel"
import { mergeBotMessageOrigins, hiddenBotTaskMessageIds } from "@/lib/bot-routine-visibility"
import { BOT_ROUTINE_SILENT } from "../../../../shared/bots/routine-silence"
import { splitBotInlineReasoning } from "../../../../shared/bots/inline-reasoning"
import { BotBrowserHelpCard } from "./BotBrowserHelpCard"
import { botBrowserHelpHistory } from "@/lib/bot-browser-help-history"
import { BotDeliveredFile, BotDeliveredFiles } from "./BotDeliveredFile"
import { BotFileDeliveryPreview } from "./BotMessageFilePreview"
import { acceptPanelRequest } from "@/lib/document-preview-panel"
import { reservePreviewIntent, type OpenResourcePreviewDetail } from "@/lib/resource-preview-events"
import { botGroupBrowserScope, usesBotAttachmentLayout } from "../../../../shared/bots/contracts"
import { botImBrowserScope } from "../../../../shared/bots/im-channel"
import { botProjectBrowserScope } from "../../../../shared/bots/work"
import { visibleBotDelivery } from "@/lib/bot-execution-visibility"
import { botProfileEvent } from "@/lib/bot-profile-event"
import { botScheduleReceipt } from "@/lib/bot-schedule-view"
import { BotScheduleEditor } from "./BotScheduleEditor"
import {
  botQuestionHistory,
  stoppedBotQuestionHistory,
  type BotQuestionHistory as QuestionHistory
} from "@/lib/bot-question-history"
import { BotQuestionHistory } from "./BotQuestionHistory"
import { botAttachmentReceiptStatus, parseBotMessageReply } from "../../../../shared/bots/message-reply"
import { useImGroupReply, type ImComposerTarget } from "./use-im-group-reply"
import { botDeliveredFileReferences } from "@/lib/bot-delivered-file-references"
import { useBotViewStore } from "./view-store"
import { BotActivity } from "./BotActivity"
import { botAttachmentProgress, botConversationState } from "@/lib/bot-task-view"
import { botActiveTaskCreatedAt } from "@/lib/bot-avatar-mood"
import { projectPrivateBotMentions } from "@/lib/bot-private-mentions"
import { BotShareWorkResult } from "./BotShareWorkResult"
import type { BotImConversation, BotGroupTarget } from "../../../../shared/bots/im-channel"
import { BotMentionLabel } from "./BotMentionLabel"

export function BotConversationTools({
  client,
  botId,
  groupId,
  imConversationId,
  imComposer,
  speakerGroup,
  publicationGroups,
  publicationWorkId,
  conversationThreadId,
  projectMainThreadId,
  desktopWorkId,
  workRevision = 0,
  onOpenWork,
  onPreviewWork,
  scheduleAudience = imConversationId ? `im:${imConversationId}` : "desktop",
  projectOwnerThreadId = projectMainThreadId,
  schedulesReadOnly = false,
  allowReplies = true,
  onOpenBot,
  onOpenGroup,
  groups = [],
  tasks,
  bots,
  schedules,
  executionDetails,
  children
}: {
  client: BotClient
  botId: string
  groupId?: string
  publicationWorkId?: string
  publicationGroups?: readonly BotImConversation[]
  imConversationId?: string
  imComposer?: ImComposerTarget
  speakerGroup?: BotImConversation
  projectMainThreadId?: string
  conversationThreadId?: string
  desktopWorkId?: string
  workRevision?: number
  onOpenWork?(workId: string): void
  onPreviewWork?(workId: string, trigger: HTMLButtonElement, title: string): void
  scheduleAudience?: string
  /** Project main thread for either the project chat or one of its independent tasks. */
  projectOwnerThreadId?: string
  schedulesReadOnly?: boolean
  allowReplies?: boolean
  onOpenBot?(botId: string): void
  onOpenGroup?(groupId: string): void
  groups?: readonly BotGroupTarget[]
  tasks: BotTask[]
  bots: BotDefinition[]
  schedules?: readonly BotSchedule[]
  executionDetails?: boolean
  children: ReactNode
}) {
  const [exchangeId, setExchangeId] = useState<string | null>(null)
  const [routineEditor, setRoutineEditor] = useState<{ schedule: BotSchedule; opener: HTMLButtonElement } | null>(null)
  const routinesById = useMemo(() => {
    const index = new Map<string, BotSchedule>()
    for (const schedule of schedules ?? []) {
      if (!schedule.taskWakeup && schedule.botId === botId && (schedule.audienceKey ?? "desktop") === scheduleAudience)
        index.set(schedule.id, schedule)
    }
    return index
  }, [schedules, botId, scheduleAudience])
  const bot = bots.find((item) => item.id === botId)
  const exchangeTrigger = useRef<HTMLButtonElement | null>(null)
  const threadId =
    conversationThreadId ?? (groupId ? `group-${groupId}-${botId}` : (bot?.threadId ?? null))
  const replyInComposer = useImGroupReply(client, botId, threadId, imComposer)
  const originBindingId = imConversationId ?? imComposer?.conversation.id
  const projectThread = originBindingId ? undefined : projectMainThreadId
  const conversation = speakerGroup ?? imComposer?.conversation
  const speakers = useImSpeakers(client, !groupId && !projectMainThreadId && conversation?.botId === botId
    ? conversation : undefined)
  const presentSpeaker = useMemo(() => speakers ? (id: string, previousId?: string) =>
    <ImMessageSpeaker scope={speakers} id={id} previousId={previousId} /> : null, [speakers])
  const [stageShare, setStageShare] = useState<{ botId: string; source: BotGroupStageSource; details: BotStageShareDetails } | null>(null)
  const shareRevision = useRef(0)
  const canShare = Boolean(!groupId && !projectMainThreadId && client.im?.stageDetails && client.im.shareStage &&
    publicationGroups?.some(group => group.state === "active" && group.botId === botId && !group.spaceProjectId &&
      group.contextMode !== "reuse_bot_thread"))
  const shareReply = useCallback(async (messageId: string) => {
    if (!canShare || !threadId || !client.im?.stageDetails) return
    const source = { threadId, messageId, workId: publicationWorkId }
    const revision = ++shareRevision.current
    try {
      const details = await client.im.stageDetails(botId, source)
      if (revision === shareRevision.current) setStageShare({ botId, source, details })
    } catch (cause) {
      if (revision === shareRevision.current) toast.error(botErrorMessage(cause, "无法读取这条回复，请重新打开对话。"))
    }
  }, [botId, canShare, client, threadId, publicationWorkId])
  const context = useThreadContext()
  const savedExecutionDetails = useBotViewStore((state) =>
    Boolean(state.hosts[client.hostId]?.showExecutionDetails)
  )
  const showExecutionDetails = executionDetails ?? savedExecutionDetails
  const attachmentProgress = !groupId && !imConversationId
    ? botAttachmentProgress(tasks.find(task => task.threadId === threadId && task.state === "running"))
    : undefined
  // The window identity is stable during streamed token updates; source lookups need no per-token work.
  const windowKey = useThreadStateSelector(
    threadId,
    (state) => `${state.messages.length}:${state.messages[0]?.id}:${state.messages.at(-1)?.id}`
  )
  // Observe only transitions into/out of a control token, without refetching origins per token.
  const streamingQuietMessage = useThreadStateSelector(threadId, (state) => {
    const last = state.messages.at(-1)
    if (last?.role !== "assistant" || typeof last.content !== "string") return ""
    const body = splitBotInlineReasoning(last.content).body.trim()
    return body && BOT_ROUTINE_SILENT.startsWith(body) ? last.id : ""
  })
  const [origins, setOrigins] = useState<BotMessageOrigin[]>([])
  // A completed router can leave the recent task window while its worker is still delivering.
  const pendingReceiptRevision = useMemo(() => {
    const live = new Set(tasks.map(task => task.id))
    return origins.some(origin => origin.attachmentDeliveryStatus === "pending" && !live.has(origin.id))
      ? workRevision : undefined
  }, [origins, tasks, workRevision])
  const originWindow = JSON.stringify([client.hostId, botId, groupId, originBindingId, threadId, windowKey])
  const [loadedOriginWindow, setLoadedOriginWindow] = useState<string | null>(null)
  const [originRetry, setOriginRetry] = useState(0)
  useEffect(() => {
    let disposed = false
    setLoadedOriginWindow(null)
    if (!threadId) {
      setOrigins([])
      return
    }
    const ids = context
      .getThreadState(threadId)
      .messages.filter((item) => item.role === "user")
      .map((item) => item.id)
    const visible = new Set(ids)
    setOrigins((previous) => previous.filter((item) => visible.has(item.requestId)))
    void (async () => {
      const found: BotMessageOrigin[] = []
      for (let offset = 0; offset < ids.length && !disposed; offset += 100)
        found.push(
          ...(await client.messageOrigins(botId, ids.slice(offset, offset + 100), groupId, undefined, originBindingId, projectThread))
        )
      if (!disposed) {
        setOrigins(found)
        setLoadedOriginWindow(originWindow)
      }
    })().catch((error) => {
      if (!disposed) {
        console.warn("[Bots] Message origins unavailable", error)
        if (!groupId) toast.error("暂时无法读取消息信息，编辑尚未就绪", {
          action: { label: "重试", onClick: () => {
            if (!disposed) setOriginRetry(value => value + 1)
          } }
        })
      }
    })
    return () => {
      disposed = true
    }
  }, [client, botId, groupId, originBindingId, projectThread, threadId, windowKey, context, originWindow, originRetry, pendingReceiptRevision])
  const taskByMessage = useMemo(() => mergeBotMessageOrigins(origins, tasks), [tasks, origins])
  const cardScope = JSON.stringify([client.hostId, botId, threadId])
  const [cardState, setCardState] = useState<{ scope: string; cards: Map<string, BotWorkCard> }>()
  const workCards = cardState?.scope === cardScope ? cardState.cards : undefined
  useEffect(() => {
    if (!threadId || groupId || !client.works) return
    let disposed = false
    const ids = botWorkCardIds(context.getThreadState(threadId).messages, taskByMessage, botId)
    void loadBotWorkCards(client.works, botId, ids, () => !disposed, projectMainThreadId).then(cards => {
      if (!disposed) setCardState(previous =>
        previous?.scope === cardScope && previous.cards.size === cards.size &&
        [...cards].every(([id, card]) => {
          const old = previous.cards.get(id)
          return old?.title === card.title && old.reference?.threadId === card.reference?.threadId
        }) ? previous : { scope: cardScope, cards })
    }).catch(error => {
      if (!disposed) console.warn("[Bots] Current task titles unavailable", error)
    })
    return () => { disposed = true }
  }, [client, botId, groupId, threadId, context, windowKey, taskByMessage, workRevision, cardScope, projectMainThreadId])
  const workLink = useCallback((id: string, label: string, fallback: string, result = false) => {
    const card = workCards?.get(id)
    const title = card?.title ?? fallback
    const link = (
      <button type="button" className="bot-exchange-link"
        onClick={event => onOpenWork ? onOpenWork(id) : onPreviewWork?.(id, event.currentTarget, title)}
        disabled={(!onPreviewWork && !onOpenWork) || (!!projectMainThreadId && !card)}
        aria-label={result ? label + "：" + title : undefined}>
        <span>{label} · {title}</span>
        <ChevronRight size={14} />
      </button>
    )
    const reference = card?.reference
    if (!reference || !projectThread || !allowReplies || bot?.archived || bot?.deleting) return link
    return <span className="bot-project-work-link">
      {link}
      <WorkReferenceAction title={title} onReference={() => {
        const error = referenceBotConversationDraft(context, client.hostId, reference, projectThread)
        if (error) toast.error(error)
      }} />
    </span>
  }, [workCards, onOpenWork, onPreviewWork, projectMainThreadId, projectThread, allowReplies, bot?.archived, bot?.deleting, context, client.hostId])
  const mentionProjectionWarnings = useRef(new Set<string>())
  useEffect(() => {
    mentionProjectionWarnings.current.clear()
  }, [windowKey, threadId])
  const replySource = useMemo(
    () =>
      groupId || !allowReplies
        ? null
        : {
            editReady: loadedOriginWindow === originWindow,
            replyInComposer,
            resolve: (messageId: string) => projectThread
              ? client.messageReply(botId, messageId, undefined, projectThread)
              : client.messageReply(botId, messageId),
            workTopicFor: (messageId: string) => {
              const origin = taskByMessage.get(messageId)?.origin
              const reference = origin?.kind === "user" ? origin.workReference : undefined
              if (!reference || reference.botId !== botId || reference.parentThreadId !== threadId) return
              return { reference, open(trigger: HTMLButtonElement) {
                if (onPreviewWork) onPreviewWork(reference.workId, trigger, reference.title)
                else onOpenWork?.(reference.workId)
              } }
            },
            skillFor: (messageId: string) => {
              const origin = taskByMessage.get(messageId)?.origin
              return origin?.kind === "user" ? origin.explicitSkill : undefined
            },
            quoteFor: (message: Message) => {
              const origin = taskByMessage.get(message.id)?.origin
              const text = attachmentDisplayText(message.content) ?? message.content
              if (origin?.kind !== "user" || !origin.replyTo || typeof text !== "string") return undefined
              const parsed = parseBotMessageReply(text)
              return parsed?.reply.id === origin.replyTo.id &&
                parsed.reply.ordinal === origin.replyTo.ordinal &&
                parsed.reply.role === origin.replyTo.role
                ? { ...parsed.reply, sourceThreadId: origin.replyTo.sourceThreadId }
                : undefined
            }
          },
    [allowReplies, client, botId, groupId, projectThread, replyInComposer, taskByMessage, loadedOriginWindow, originWindow, threadId, onPreviewWork, onOpenWork]
  )
  const presentUserImages = useCallback((message: Message, names?: string[], infoPositions?: number[]) => {
    const read = client.previewFigures
    if (!read || !threadId || groupId || imConversationId) return null
    const task = taskByMessage.get(message.id)
    if (task?.origin.kind !== "user" || task.origin.imageAdmission === "withdrawn") return null
    const origin = task.origin
    const ids = origin.visualInputFileIds?.length ? origin.visualInputFileIds : origin.inputFileIds
    if (!ids?.length) return null
    const key = JSON.stringify([client.hostId, botId, desktopWorkId, threadId, message.id, ids])
    return {
      receipt: origin.attachmentDelivery && <AttachmentReceipt scope={origin.attachmentDelivery}
        status={task.attachmentDeliveryStatus ?? botAttachmentReceiptStatus(origin, task.state)} />,
      gallery: <MessageImageGallery names={names} infoPositions={infoPositions} key={key} sourceKey={key}
        readDocument={client.previewDocument && (query => client.previewDocument!({ kind: "message", botId, workId: desktopWorkId, projectMainThreadId, messageId: message.id }, query))}
        read={query => read.call(client, { kind: "message", botId, workId: desktopWorkId, projectMainThreadId, messageId: message.id }, query)} />
    }
  }, [botId, client, desktopWorkId, projectMainThreadId, groupId, imConversationId, taskByMessage, threadId])
  const presentUserText = useCallback(
    (message: Message, text: string, cards?: boolean) => {
      if (groupId) return text
      const origin = taskByMessage.get(message.id)?.origin
      if ((originBindingId || projectThread) && origin?.kind === "user" && origin.mentionLabels?.length)
        return <><ImMentionLabels labels={origin.mentionLabels} />{text}</>
      if (origin?.kind !== "user" || !origin.mentions?.length) return text
      const { mentions, reason } = projectPrivateBotMentions(origin, message.content, text, cards)
      if (reason && !mentionProjectionWarnings.current.has(message.id)) {
        mentionProjectionWarnings.current.add(message.id)
        console.warn("[Bots] Private mention display unavailable:", reason)
      }
      if (!mentions.length) return text
      const nodes: ReactNode[] = []
      let offset = 0
      for (const mention of mentions) {
        nodes.push(text.slice(offset, mention.start))
        const peer =
          mention.kind === "group"
            ? undefined
            : bots.find((item) => item.id === mention.botId && !item.deleting)
        const mentionedGroup =
          mention.kind === "group"
            ? groups.find((item) => item.id === mention.groupId && item.source === (mention.groupSource ?? "app"))
            : undefined
        const label = <BotMentionLabel mention={mention} bot={peer} />
        const open =
          mentionedGroup && onOpenGroup
            ? () => onOpenGroup(mentionedGroup.id)
            : peer && onOpenBot
              ? () => onOpenBot(peer.id)
              : undefined
        const identity =
          mention.kind === "group" ? `group:${mention.groupId}` : `bot:${mention.botId}`
        nodes.push(
          open ? (
            <button
              key={`${mention.start}:${identity}`}
              type="button"
              className="bot-inline-mention"
              onClick={open}
            >
              {label}
            </button>
          ) : (
            <span key={`${mention.start}:${identity}`} className="bot-inline-mention">
              {label}
            </span>
          )
        )
        offset = mention.end
      }
      nodes.push(text.slice(offset))
      return <>{nodes}</>
    },
    [groupId, originBindingId, projectThread, taskByMessage, bots, groups, onOpenBot, onOpenGroup]
  )
  const deliveredReferences = useMemo(
    () => botDeliveredFileReferences(threadId ? context.getThreadState(threadId).messages : []),
    [context, threadId, windowKey]
  )
  const executionView = useMemo(() => {
    if (!threadId)
      return {
        quietMessages: new Set<string>(),
        stoppedQuestions: new Map<string, QuestionHistory>()
      }
    const messages = context.getThreadState(threadId).messages
    return {
      quietMessages: hiddenBotTaskMessageIds(messages, taskByMessage, showExecutionDetails),
      stoppedQuestions: showExecutionDetails
        ? new Map<string, QuestionHistory>()
        : stoppedBotQuestionHistory(messages, taskByMessage)
    }
  }, [
    threadId,
    context,
    taskByMessage,
    windowKey,
    streamingQuietMessage,
    showExecutionDetails
  ])
  useEffect(() => {
    if (!exchangeId && exchangeTrigger.current?.isConnected) exchangeTrigger.current.focus()
  }, [exchangeId])
  const historyNavigation = useRef(0)
  const [attachmentPreview, setAttachmentPreview] = useState<{
    ownerThreadId: string
    client: BotClient
    botId: string
    request: OpenResourcePreviewDetail
  } | null>(null)
  const attachmentOwner = Boolean(threadId && (threadId === bot?.threadId || threadId === projectMainThreadId))
  const closeAttachmentPreview = useCallback(() => {
    historyNavigation.current++
    setAttachmentPreview(null)
  }, [])
  useEffect(() => {
    setAttachmentPreview(null)
    const initial = useAppStore.getState()
    const unsubscribe = client.hostId === "local" && !groupId && !imConversationId && attachmentOwner
      ? useAppStore.subscribe(state => {
      if (state.mainView !== initial.mainView || state.currentThreadId !== initial.currentThreadId ||
          state.showCustomizeView) closeAttachmentPreview()
      }) : () => {}
    return () => {
      historyNavigation.current++
      unsubscribe()
    }
  }, [client, threadId, botId, attachmentOwner, groupId, imConversationId, closeAttachmentPreview])
  const openHistorySource = useCallback(
    async (href: string) => {
      const navigation = ++historyNavigation.current
      const initial = useAppStore.getState()
      let viewChanged = initial.showCustomizeView
      const unsubscribe = useAppStore.subscribe((state) => {
        if (state.mainView !== initial.mainView || state.currentThreadId !== initial.currentThreadId ||
            state.showCustomizeView) viewChanged = true
      })
      const isCurrent = () => historyNavigation.current === navigation && !viewChanged
      const unavailable = () => new Error("此历史来源暂不可用，请重新查询。")
      const sourceNavigation = useChatSourceNavigation.getState()
      let requested: typeof sourceNavigation.target = null
      const request = ({ threadId, messageId, ordinal }: NonNullable<typeof sourceNavigation.target>) => {
        requested = { threadId, messageId, ordinal }
        sourceNavigation.request(requested)
      }
      const openThread = async (target: NonNullable<typeof sourceNavigation.target>) => {
        if (!isCurrent()) return
        if (isThreadDeletionPending(target.threadId) || isThreadRetired(target.threadId)) throw unavailable()
        request(target)
        await openBotWorkThreadChat(context, target.threadId)
      }

      try {
        if (!isCurrent()) return
        if (groupId) throw unavailable()
        const attachment = parseBotWorkAttachmentHref(href)
        if (attachment) {
          if (imConversationId || client.hostId !== "local" || !threadId || !attachmentOwner ||
              !client.works?.resolveSource || !client.authorizeDeliveredFile) throw unavailable()
          const intentId = reservePreviewIntent()
          const { callId, fileIndex, ...historySource } = attachment
          const target = await client.works.resolveSource(botId, historySource, projectMainThreadId)
          if (!isCurrent()) return
          if (target.messageId !== attachment.messageId || isThreadDeletionPending(target.threadId) ||
              isThreadRetired(target.threadId)) throw unavailable()
          const source = { threadId: target.threadId, assistantMessageId: target.messageId, callId, fileIndex,
            ...(projectMainThreadId ? { projectMainThreadId } : {}) }
          const authorized = await client.authorizeDeliveredFile(source)
          if (!isCurrent()) return
          if (isThreadDeletionPending(target.threadId) || isThreadRetired(target.threadId)) throw unavailable()
          if (!acceptPanelRequest(intentId)) return
          // The main chat owns this panel. Its read-only content keeps the original
          // source thread, preserving the previewer's receipt and Markdown checks.
          setAttachmentPreview({ ownerThreadId: threadId, client, botId, request: {
            threadId: target.threadId, intentId, filePath: authorized.filePath,
            workspacePathKind: "absolute", externalPreviewGrant: authorized.grant,
            externalPreviewGrantExpiresAt: authorized.expiresAt,
            ...(authorized.markdownBasePath ? { markdownBasePath: authorized.markdownBasePath } : {}),
            botDeliverySource: source
          } })
          return
        }
        const workId = parseBotWorkHref(href)
        if (workId) {
          if (imConversationId || client.hostId !== "local" || !onOpenWork || !client.works) throw unavailable()
          const work = await client.works.get(botId, workId, ...(projectMainThreadId ? [projectMainThreadId] : []))
          if (!isCurrent()) return
          const inChat = projectMainThreadId
            ? work.parentThreadId === projectMainThreadId && work.spaceId && work.audienceKey === `space:${work.spaceId}`
            : work.audienceKey === "desktop"
          if (work.id !== workId || work.botId !== botId || !inChat ||
              work.source || (work.conversation && work.conversation.state !== "bound")) throw unavailable()
          onOpenWork(workId)
          return
        }
        const ordinary = parseBotThreadHistoryHref(href)
        if (ordinary && !projectMainThreadId && client.conversations?.resolveHistory) {
          const target = await client.conversations.resolveHistory(botId, ordinary)
          if (!isCurrent()) return
          if (target.threadId !== ordinary.conversation.threadId || target.messageId !== ordinary.messageId)
            throw unavailable()
          await ensureBotWorkThreadSummary(target.threadId, isCurrent, thread =>
            matchesBotThreadDraftRef(thread, ordinary.conversation))
          await openThread(target)
          return
        }

        const source = parseBotWorkHistoryHref(href)
        if (!source || !client.works?.resolveSource) throw unavailable()
        const target = await client.works.resolveSource(botId, source, projectMainThreadId)
        if (!isCurrent()) return
        if (target.messageId !== source.messageId) throw unavailable()
        if (target.detached) {
          // A retained delivery can outlive the work record. The Host has verified
          // its historical association and the original message without rebinding it.
          await ensureBotWorkThreadSummary(target.threadId, isCurrent)
          await openThread(target)
          return
        }

        if (client.hostId === "local" && client.conversations && !imConversationId) {
          const work = await client.works.get(botId, source.workId, ...(projectMainThreadId ? [projectMainThreadId] : []))
          if (!isCurrent()) return
          if (work.botId !== botId || work.id !== source.workId || work.threadId !== target.threadId)
            throw unavailable()
          if (!work.source && work.audienceKey === "desktop") {
            if (work.conversation && work.conversation.state !== "bound") throw unavailable()
            if (onOpenWork && initial.mainView === "bots") {
              if (isThreadDeletionPending(target.threadId) || isThreadRetired(target.threadId)) throw unavailable()
              request(target)
              onOpenWork(work.id)
              return
            }
            const threadId = await resolveBotWorkThreadForNavigation(client, work, isCurrent)
            if (threadId === target.threadId) await openThread(target)
            return
          }
        }

        // Channel and remote work still open in their own conversation surface.
        if (!onOpenWork) throw unavailable()
        request(target)
        onOpenWork(source.workId)
      } catch (error) {
        if (requested && useChatSourceNavigation.getState().target === requested) sourceNavigation.clear()
        if (isCurrent()) toast.error(error instanceof Error ? error.message : "无法定位原消息")
      } finally {
        unsubscribe()
      }
    },
    [client, botId, attachmentOwner, projectMainThreadId, threadId, onOpenWork, groupId, imConversationId, context]
  )
  const presentTool = useCallback(
    (tool: ToolCall, result?: Pick<ToolResult, "content" | "is_error">, assistantMessageId?: string,
      deliveryScope?: Message["botHistoryDeliveryScope"]) => {
      if (!result) {
        const stoppedQuestion =
          !showExecutionDetails && tool.name === "request_user_input"
            ? executionView.stoppedQuestions.get(tool.id)
            : undefined
        if (stoppedQuestion) return <BotQuestionHistory history={stoppedQuestion} />
        if (
          !(
            tool.name === "bot_request_browser_help" ||
            (tool.name === "bot_browser" && tool.args.action === "request_help")
          ) ||
          typeof tool.args.instruction !== "string" ||
          !tasks.some((task) => task.state === "waiting_user")
        )
          return null
        return (
          <BotBrowserHelpCard
            client={client}
            scopeId={
              projectMainThreadId ? botProjectBrowserScope(projectMainThreadId, botId)
                : imConversationId
                ? botImBrowserScope(imConversationId, botId)
                : groupId
                  ? botGroupBrowserScope(groupId, botId)
                  : botId
            }
            instruction={tool.args.instruction.trim()}
          />
        )
      }
      if (isBotContinuationReceipt(result))
        return showExecutionDetails ? (
          <div className="bot-profile-event" role="note" data-bot-continuation>
            正在安排后台处理。
          </div>
        ) : null
      const browserHelpHistory = !showExecutionDetails ? botBrowserHelpHistory(tool, result) : null
      if (browserHelpHistory)
        return (
          <div className="bot-browser-help" role="note" data-bot-browser-help-history>
            <Hand size={16} aria-hidden="true" />
            <span>
              电脑 · {browserHelpHistory.status === "skipped" ? "已跳过" : "协助已结束"} ·{" "}
              {browserHelpHistory.instruction}
            </span>
          </div>
        )
      const questionHistory = !showExecutionDetails ? botQuestionHistory(tool, result) : null
      if (questionHistory) return <BotQuestionHistory history={questionHistory} />
      const profileEvent = !showExecutionDetails ? botProfileEvent(tool, result) : null
      if (profileEvent)
        return (
          <div className="bot-profile-event" role="note" title={profileEvent}>
            {profileEvent}
          </div>
        )
      const groupReceipt = botGroupReceipt(tool, result)
      if (groupReceipt?.source === "app" && !groupId && !imConversationId) {
        const destination = groups.find(item => item.id === groupReceipt.groupId && item.source === groupReceipt.source)
        if (destination && onOpenGroup)
          return <button type="button" className="bot-exchange-link" onClick={() => onOpenGroup(destination.id)}>
            <span>已发送到 App 群 · {destination.name}</span>
            <ChevronRight size={14} />
          </button>
      }
      const history = botHistoryReceipt(tool, result)
      if (history?.entries.length && !groupId &&
          (!("thread" in history) || (client.hostId === "local" && !imConversationId &&
            threadId === bot?.threadId && client.conversations?.resolveHistory)))
        return (
          <BotHistorySources
            page={history}
            messageId={typeof tool.args?.messageId === "string" ? tool.args.messageId.trim() : undefined}
            onOpen={openHistorySource}
          />
        )
      const workReceipt = botWorkReceipt(tool, result, botId)
      if (workReceipt && (onPreviewWork || onOpenWork))
        return workLink(workReceipt.id, workReceipt.label, workReceipt.title)
      const scheduleReceipt = !showExecutionDetails ? botScheduleReceipt(tool, result) : null
      if (scheduleReceipt && scheduleReceipt.action !== "list") {
        if (scheduleReceipt.action === "remove")
          return (
            <div className="bot-profile-event" role="note">
              例行任务已删除
            </div>
          )
        const saved = routinesById.get(scheduleReceipt.id)
        return (
          <div className="bot-profile-event bot-schedule-event" role="note">
            <span>已{scheduleReceipt.created ? "创建" : "更新"}例行任务</span>
            {saved ? (
              <button
                type="button"
                className="bot-routine-link"
                title={scheduleReceipt.name}
                aria-label={`查看例行任务：${scheduleReceipt.name}`}
                onClick={(event) => {
                  event.stopPropagation()
                  setRoutineEditor({ schedule: saved, opener: event.currentTarget })
                }}
              >
                <Clock size={14} aria-hidden="true" />
                <span>{scheduleReceipt.name}</span>
              </button>
            ) : (
              <span className="truncate" title={scheduleReceipt.name}>
                {scheduleReceipt.name}
              </span>
            )}
          </div>
        )
      }
      if (tool.name === "bot_deliver_files" && !result.is_error && threadId) {
        const files = visibleBotDelivery(result.content, deliveryScope, desktopWorkId)
        if (!files) return null
        return (
          <BotDeliveredFiles
            key={JSON.stringify([threadId, assistantMessageId, tool.id, imConversationId, conversation?.bindingVersion])}
            files={files}
            callId={tool.id}
            client={client}
            botId={botId}
            groupId={groupId}
            imConversationId={imConversationId}
            imGroup={!groupId && !projectOwnerThreadId && !publicationWorkId &&
              conversation?.id === imConversationId && conversation?.threadId === threadId &&
              conversation?.botId === botId ? conversation : undefined}
            threadId={threadId}
            projectMainThreadId={projectOwnerThreadId}
            groupMessageId={imConversationId ? assistantMessageId : undefined}
            assistantMessageId={desktopWorkId || (projectOwnerThreadId && publicationWorkId) ? assistantMessageId : undefined}
          />
        )
      }
      const receipt = delegatedTaskReceipt(tool, result)
      if (!receipt) return null
      const peer = bots.find((bot) => bot.id === (receipt.botId ?? tool.args.botId))
      const peerName = peer?.name ?? receipt.botName
      return (
        <button
          type="button"
          className="bot-exchange-link"
          onClick={(event) => {
            exchangeTrigger.current = event.currentTarget
            setExchangeId(receipt.taskId)
          }}
        >
          <span>{peerName ? `已向 ${peerName} 发送消息` : "已发送协作消息"}</span>
          <ChevronRight size={14} />
          <span className="sr-only">查看 Bot 交流</span>
        </button>
      )
    },
    [
      groups,
      onOpenGroup,
      openHistorySource,
      bots,
      bot?.threadId,
      onOpenWork,
      onPreviewWork,
      workLink,
      routinesById,
      tasks,
      client,
      groupId,
      imConversationId,
      conversation,
      projectMainThreadId,
      projectOwnerThreadId,
      publicationWorkId,
      botId,
      threadId,
      desktopWorkId,
      showExecutionDetails,
      executionView.stoppedQuestions
    ]
  )
  const presentMessage = useCallback(
    (message: Message) => {
      if (message.role !== "user") return null
      const task = taskByMessage.get(message.id)
      if (!task) {
        const label = pendingExchangeLabel(message)
        return label ? <span className="bot-exchange-link">{label}</span> : null
      }
      if (task?.origin.kind === "work" && task.origin.dispatch) {
        const text = typeof message.content === "string"
          ? message.content
          : message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n")
        return (
          <BotWorkInstruction
            key={message.id}
            bot={bot}
            label={task.origin.dispatch === "create" ? "Bot 交办" : "Bot 补充"}
            text={attachmentDisplayText(message.content) ?? (usesBotAttachmentLayout(task.origin)
              ? text : cleanUserAttachmentContentForDisplay(text))}
          />
        )
      }
      if (task?.origin.kind === "work_result") {
        const origin = task.origin
        return (<>
          {origin.combinedCount && origin.combinedCount > 1 ? (
            <span className="bot-exchange-link">{origin.combinedCount} 项任务汇总</span>
          ) : workLink(origin.workId, botWorkResultLabel(origin.executionState), origin.workTitle, true)}
          {publicationGroups && !projectMainThreadId && task.state === "completed" && origin.review?.phase === "publish" &&
            <BotShareWorkResult key={task.requestId} client={client} work={{ id: origin.workId, botId, resultPublicationId: task.requestId,
              spaceId: null }} groups={publicationGroups} />}
        </>)
      }
      if (task?.origin.kind === "schedule") {
        return (
          <details className="bot-routine-event">
            <summary>
              <Clock size={14} aria-hidden="true" />
              <span>例行任务已触发</span>
              <ChevronRight size={14} aria-hidden="true" />
              <span className="sr-only">查看执行指令</span>
            </summary>
            <div className="bot-routine-instructions">
              {typeof message.content === "string"
                ? message.content
                : message.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join("\n")}
            </div>
          </details>
        )
      }
      if (task?.origin.kind !== "bot") return null
      const taskId = task.origin.expectsReply
        ? task.id
        : task.requestId.startsWith("reply-")
          ? task.requestId.slice(6)
          : null
      if (!taskId) return null
      return (
        <button
          type="button"
          className="bot-exchange-link"
          onClick={(event) => {
            exchangeTrigger.current = event.currentTarget
            setExchangeId(taskId)
          }}
        >
          <span>
            收到来自 {task.origin.fromBotName ?? "其他 Bot"} 的
            {task.origin.expectsReply ? "消息" : "回复"}
          </span>
          <ChevronRight size={14} />
          <span className="sr-only">查看 Bot 交流</span>
        </button>
      )
    },
    [taskByMessage, workLink, publicationGroups, projectMainThreadId, client, botId, bot]
  )
  const presentFile = useCallback(
    (file: { filePath: string; threadId: string; label: ReactNode; messageId?: string }) => {
      if (file.messageId && deliveredReferences.get(file.messageId)?.has(file.filePath)) return null
      return (
        <BotDeliveredFile
          {...file}
          client={client}
          botId={botId}
          groupId={groupId}
          imConversationId={imConversationId}
          projectMainThreadId={projectMainThreadId}
        />
      )
    },
    [client, botId, groupId, imConversationId, projectMainThreadId, deliveredReferences]
  )
  return (
    <ChatHistorySourceContext.Provider value={groupId ? null : openHistorySource}>
      <ChatShareBotReplyContext.Provider value={canShare ? shareReply : null}>
      <div className="bot-conversation-content" hidden={Boolean(exchangeId)}>
        <ChatToolPresentationContext.Provider value={presentTool}>
          <ChatMessagePresentationContext.Provider value={presentMessage}>
            <ChatMessageVisibilityContext.Provider value={executionView.quietMessages}>
              <ChatPresentationContext.Provider value="bot">
                <ChatDesktopWorkIdContext.Provider value={desktopWorkId}>
                  <ChatExecutionDetailsContext.Provider value={showExecutionDetails}>
                    <ChatFilePresentationContext.Provider value={presentFile}>
                      <ChatActivityPresentationContext.Provider
                        value={
                          (!showExecutionDetails || attachmentProgress) && bot && threadId ? (
                            <BotActivity
                              bot={bot}
                              threadId={threadId}
                              taskCreatedAt={botActiveTaskCreatedAt(tasks, threadId)}
                              attachmentProgress={attachmentProgress}
                              waiting={botConversationState(tasks) === "waiting_user"}
                            />
                          ) : null
                        }
                      >
                        <ChatReplySourceContext.Provider value={replySource}>
                          <ChatUserTextPresentationContext.Provider value={presentUserText}>
                            <ChatUserImagePresentationContext.Provider value={presentUserImages}>
                              <ChatUserHeadingContext.Provider value={presentSpeaker}>
                                {children}
                              </ChatUserHeadingContext.Provider>
                            </ChatUserImagePresentationContext.Provider>
                          </ChatUserTextPresentationContext.Provider>
                        </ChatReplySourceContext.Provider>
                      </ChatActivityPresentationContext.Provider>
                    </ChatFilePresentationContext.Provider>
                  </ChatExecutionDetailsContext.Provider>
                </ChatDesktopWorkIdContext.Provider>
              </ChatPresentationContext.Provider>
            </ChatMessageVisibilityContext.Provider>
          </ChatMessagePresentationContext.Provider>
        </ChatToolPresentationContext.Provider>
      </div>
      </ChatShareBotReplyContext.Provider>
      {stageShare?.botId === botId && stageShare.source.threadId === threadId && publicationGroups && (
        <Dialog open onOpenChange={(open) => { if (!open) setStageShare(null) }}>
          <DialogContent className="bot-dialog bot-share-dialog" data-bot-popup>
            <DialogTitle>发送到群</DialogTitle>
            <DialogDescription className="sr-only">确认接收群和要发送的内容。</DialogDescription>
            <BotShareWorkResult key={stageShare.source.messageId} client={client} stage={stageShare} groups={publicationGroups}
              onClose={() => setStageShare(current => current === stageShare ? null : current)} />
          </DialogContent>
        </Dialog>
      )}
      {attachmentPreview && attachmentPreview.ownerThreadId === threadId &&
        attachmentPreview.client === client && attachmentPreview.botId === botId && !groupId && !imConversationId && (
        <BotFileDeliveryPreview
          key={`${attachmentPreview.request.threadId}:${attachmentPreview.request.intentId}`}
          client={client}
          botId={botId}
          ownerThreadId={attachmentPreview.ownerThreadId}
          threadId={attachmentPreview.request.threadId}
          name={bot?.name ?? "Bot"}
          request={attachmentPreview.request}
          clear={closeAttachmentPreview}
        />
      )}
      {routineEditor && routinesById.has(routineEditor.schedule.id) && (
        <BotScheduleEditor target={routineEditor} client={client} botId={botId} projectMainThreadId={projectOwnerThreadId}
          readOnly={schedulesReadOnly} onClose={() => setRoutineEditor(null)} />
      )}
      {exchangeId && (
        <BotExchangePanel
          key={exchangeId}
          client={client}
          botId={botId}
          taskId={exchangeId}
          groupId={groupId}
          imConversationId={projectMainThreadId ? originBindingId : imConversationId}
          projectMainThreadId={projectThread}
          onClose={() => setExchangeId(null)}
        />
      )}
    </ChatHistorySourceContext.Provider>
  )
}
