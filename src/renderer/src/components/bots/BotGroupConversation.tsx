import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { useDraftDocumentLifetime } from "@/lib/draft-document-tickets"
import { useDocumentImports, withBotDocumentScope } from "@/lib/attachment-qa"
import { botAttachmentIdentity } from "../../../../shared/bots/input-files"
import { botAttachmentSelections } from "../../../../shared/attachment-selection"
import type { FileJobScope } from "../../../../shared/file-jobs"
import { botPreflightFiles, botSubmissionParts, loadBotEditorLayout } from "@/lib/bot-editor-layout"
import { attachmentV2WriteEnabled, botOnDemandEnabled, fairTextEnabled } from "@/lib/attachment-write-rollout"
import { FileJobChip } from "@/components/chat/FileJobChip"
import { browserFileBudgetError, canAwaitFiles, waitForComposerFiles, draftFigureBudget, fileJobId, holdsFileJob, matchesDraftJob, useComposerFileJobs, orderedComposerFileRows, type ComposerFileInput } from "@/lib/composer-file-jobs"
import { AttachmentDeliveryNotice } from "@/components/chat/AttachmentDeliveryNotice"
import { subscribeModelCatalog, readAttachmentModelPolicy } from "@/lib/model-catalog-cache"
import { assertStableAttachmentRoute, presentDraftDelivery, confirmTextDelivery, describeDelivery, hasTextGap } from "@/lib/attachment-preflight"
import { toast } from "sonner"
import { attachmentVisualCount } from "../../../../shared/attachment-delivery"
import { MessageImageGallery } from "@/components/chat/MessageImageGallery"
import { DraftAttachmentCard } from "@/components/chat/AttachmentCard"
import { type DraftFigureReader } from "@/components/chat/AttachmentImagePreview"
import { BotGroupMentionInput, type BotGroupInputControl } from "./BotGroupMentionInput"
import {
  displayedGroupMentions,
  groupCardBody,
  groupMessageRecipients,
  type BotGroupMention
} from "@/lib/bot-group-mentions"
import { BotInlineMentionsContext } from "./BotInlineMentionsContext"
import { botErrorMessage } from "@/lib/bot-error-message"
import { botGroupMessageView } from "@/lib/bot-group-message-view"
import { BotGroupAvatar } from "./BotGroupAvatar"
import { BotGroupMessageActions } from "./BotGroupMessageActions"
import { BotMessageReactionsProvider } from "./BotMessageReactions"
import { BotGroupQuestion, BotGroupQuestionBody } from "./BotGroupQuestion"
import { BotQuestionHistory } from "./BotQuestionHistory"
import { BotGroupQuestionAnswer } from "./BotGroupQuestionAnswer"
import { BotGroupSearch } from "./BotGroupSearch"
import { botGroupQuestionHistory, botGroupQuestionReplies } from "@/lib/bot-question-history"
import { GroupComposerActions, type GroupExecution } from "./GroupComposerActions"
import { botGroupActiveTasks, botGroupBackgroundMembers } from "@/lib/bot-group-question"
import { useGroupQuestions, type BotGroupPendingQuestion } from "./use-group-questions"
import { BotMentionLabel } from "./BotMentionLabel"
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react"
import { useBotMessageEntrances } from "@/lib/use-bot-message-entrances"
import { BotMessageEntrance } from "./BotMessageEntrance"
import {
  ArrowDown,
  ChevronRight,
  FolderOpen,
  Loader2,
  MessageCircle,
  Monitor,
  Plus,
  Settings2,
  X
} from "lucide-react"
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso"
import { StreamingMarkdown } from "@/components/chat/StreamingMarkdown"
import { ChatContainer } from "@/components/chat/ChatContainer"
import { ChatSearchContext } from "@/components/chat/ChatSearchContext"
import type { DurableChatSearchMatch } from "@/components/chat/ChatSearchOverlay"
import type { ChatSearchReveal } from "../../../../shared/chat-search-types"
import {
  ChatFileWorkspaceContext,
  ChatPresentationContext
} from "@/components/chat/chat-presentation-context"
import { usesBotGroupMemberThread } from "../../../../shared/bots/contracts"
import type {
  BotClient,
  BotAttachmentRecipient,
  BotDefinition,
  BotGroup,
  BotGroupMessage,
  BotTask
} from "../../../../shared/bots/contracts"
import { BotRuntimeAvatar } from "./BotRuntimeAvatar"
import { BotAvatar } from "./BotAvatar"
import { BotMessageFilePreview } from "./BotMessageFilePreview"
import { BotDeliveredFile } from "./BotDeliveredFile"
import { BotConversationTools } from "./BotConversationTools"
import { BotExchangePanel } from "./BotExchangePanel"
import {
  EMPTY_GROUP_DRAFT,
  groupDraftKey,
  sendGroupDraft,
  hasUnchangedGroupRequest,
  useBotGroupDrafts
} from "@/lib/bot-group-drafts"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import {
  EMPTY_GROUP_HISTORY,
  mergeGroupHistory,
  readGroupHistoryRefresh
} from "@/lib/bot-group-history"
import {
  attachmentSourceBudgetError,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS,

  type FileAttachment
} from "../../../../shared/file-attachment"
import { cleanUserAttachmentContentForDisplay } from "../../../../shared/user-attachment-display"

type GroupTimelineItem =
  | { kind: "message"; message: BotGroupMessage }
  | ({ kind: "question" } & BotGroupPendingQuestion)

export function BotGroupConversation({
  group,
  bots,
  userInitials,
  tasks,
  backgroundThreads = [],
  collaborationThreads = [],
  revision,
  client,
  onEdit,
  onDetails,
  detailOpen,
  detailsTriggerRef,
  onOpenBot,
  onBrowser,
  onFiles
}: {
  group: BotGroup
  bots: BotDefinition[]
  userInitials: string
  tasks: BotTask[]
  backgroundThreads?: string[]
  collaborationThreads?: string[]
  revision: number
  client: BotClient
  onEdit(): void
  onDetails(): void
  detailOpen: boolean
  detailsTriggerRef?: RefObject<HTMLButtonElement | null>
  onOpenBot(bot: BotDefinition): void
  onBrowser(): void
  onFiles(): void
}) {
  const [history, setHistory] = useState(EMPTY_GROUP_HISTORY)
  const { messages } = history
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const answerReplies = useMemo(() => botGroupQuestionReplies(messages), [messages])
  const questions = useGroupQuestions(client.hostId, group.id, tasks)
  const timeline = useMemo<GroupTimelineItem[]>(
    () => [
      ...messages.map((message) => ({ kind: "message" as const, message })),
      ...questions
        .filter(
          (question) =>
            !messages.some(
              (message) => message.question?.request.requestId === question.request.requestId
            )
        )
        .map((question) => ({ kind: "question" as const, ...question }))
    ],
    [messages, questions]
  )
  const listRef = useRef<VirtuosoHandle>(null)
  const viewportRef = useRef<HTMLElement | null>(null)
  const getViewport = useCallback(() => viewportRef.current, [])
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchReveal, setSearchReveal] = useState<ChatSearchReveal | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const [anchorId, setAnchorId] = useState<string | null>(null)
  const entranceIds = useMemo(() => messages.map((item) => item.id), [messages])
  const { entering: enteringMessages, retire: retireMessage } = useBotMessageEntrances(
    `${client.hostId}:group:${group.id}`,
    entranceIds,
    history.loaded && atBottom && !anchorId
  )
  const anchorRef = useRef<string | null>(null)
  const historyGeneration = useRef(0)
  const scrollAfterOrdinal = useRef<number | null>(null)
  const olderPending = useRef(false)
  const searchRevealOwner = useRef<number | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const draftKey = groupDraftKey(client.hostId, group.id)

  const inputRef = useRef<BotGroupInputControl>(null)
  const presentedDelivery = useRef<BotAttachmentRecipient[]>(undefined)
  const onDeliveryPresented = useCallback((recipients: BotAttachmentRecipient[] | undefined) => {
    presentedDelivery.current = recipients
  }, [])
  const editDraft = (patch: {
    text?: string
    mentions?: BotGroupMention[]
    targets?: string[] | null
    attachments?: FileAttachment[]
    replyTo?: { id: string; ordinal: number; text: string; authorBotId: string | null } | null
  }) => useBotGroupDrafts.getState().edit(draftKey, patch)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null)
  const [inspecting, setInspecting] = useState<BotTask | null>(null)
  const [exchange, setExchange] = useState<BotGroupMessage["exchange"]>()
  const exchangeTrigger = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!exchange && exchangeTrigger.current?.isConnected) exchangeTrigger.current.focus()
  }, [exchange])
  const [older, setOlder] = useState(true)
  const refreshRef = useRef<() => void>(() => {})
  const retryingDeliveries = useRef(new Set<string>())
  const members = useMemo(() => bots.filter(bot => group.memberIds.includes(bot.id)), [bots, group.memberIds])
  const attachmentBotId = members.find(bot => !bot.archived && !bot.deleting)?.id
  const readAttachmentImages = useCallback<DraftFigureReader>(async (file, query) => {
    if (!attachmentBotId || !file.botInputId) return []
    return await client.previewFigures?.({ kind: "draft", botId: attachmentBotId, groupId: group.id, inputId: file.botInputId }, query) ?? []
  }, [attachmentBotId, client, group.id])
  const filePreviewThreadId = `group-files-${group.id}`
  const [fileWorkspace, setFileWorkspace] = useState<{
    client: BotClient
    groupId: string
    path: string
  } | null>(null)
  useEffect(() => {
    let disposed = false
    void client
      .groupFileWorkspace(group.id)
      .then((path) => {
        if (!disposed) setFileWorkspace({ client, groupId: group.id, path })
      })
      .catch(() => {
        if (!disposed) setFileWorkspace(null)
      })
    return () => {
      disposed = true
    }
  }, [client, group.id])
  const markdownWorkspace = useMemo(
    () => ({
      threadId: filePreviewThreadId,
      workspacePath:
        fileWorkspace?.client === client && fileWorkspace.groupId === group.id
          ? fileWorkspace.path
          : null
    }),
    [filePreviewThreadId, fileWorkspace, client, group.id]
  )
  const jobScope = useMemo(() => client.hostId === "local" && attachmentBotId
    ? { kind: "bot" as const, botId: attachmentBotId, groupId: group.id,
      ...(fairTextEnabled("bot-group") ? { fairText: true as const, entry: "bot-group" as const } : {}) } : null,
  [client.hostId, attachmentBotId, group.id])
  const jobs = useComposerFileJobs({
    scope: jobScope,
    context: () => ({ userTextChars: useBotGroupDrafts.getState().drafts[draftKey]?.text.length ?? 0 }),
    deferRecovery: true,
    holds: ticket => holdsFileJob(useBotGroupDrafts.getState().drafts[draftKey]?.attachments ?? [], ticket),
    key: "bot-group:" + draftKey,
    budget: () => {
      const files = useBotGroupDrafts.getState().drafts[draftKey]?.attachments ?? []
      return { ...draftFigureBudget(files, true), jobIds: files.flatMap(file => fileJobId(file) ?? []),
        count: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0),
        chars: files.reduce((sum, f) => sum + f.content.length, 0),
        images: files.reduce((sum, f) => sum + attachmentVisualCount(f), 0),
        imageBytes: files.reduce((sum, f) => sum + (f.previewImageBytes?.reduce<number>((n, size) => n + (size ?? 0), 0) ?? 0), 0) }
    },
    retract: (id, attempt) => {
      const current = useBotGroupDrafts.getState().drafts[draftKey]
      if (current) editDraft({ attachments: current.attachments.filter(file =>
        !matchesDraftJob(file, id, attempt)) })
    },
    publish: (_file, insert) => {
      const current = useBotGroupDrafts.getState().drafts[draftKey]
      if (!current || current.sending) throw new Error("群聊草稿已变更，请重新选择附件")
      editDraft({ attachments: insert(current.attachments) })
      const error = useBotGroupDrafts.getState().drafts[draftKey]?.storageError
      if (error) {
        editDraft({ attachments: current.attachments })
        throw new Error(error)
      }
    }
  })
  useEffect(() => {
    useBotGroupDrafts.getState().restore(draftKey)
    void jobs.controller.recoverHandoffs()
  }, [draftKey, jobScope, jobs.controller])
  const addJobs = async (inputs: ComposerFileInput[]) => {
    if (!inputs.length || useBotGroupDrafts.getState().drafts[draftKey]?.sending) return
    try {
      if (!useBotGroupDrafts.getState().drafts[draftKey]) editDraft({ attachments: [] })
      setError(null)
      await jobs.add(inputs, undefined, ids => inputRef.current?.insertAttachments?.(ids))
    } catch (cause) { setError(botErrorMessage(cause, "添加群附件失败")) }
  }
  const pickJobs = async (replacement?: string) => {
    if (!jobScope) return
    try {
      const picked = await window.api.file.select(jobScope)
      if (picked.error) throw new Error(picked.error)
      const inputs = picked.files.map(file => ({ kind: "selected" as const, ...file }))
      if (replacement && inputs.length) await jobs.reselect(replacement, inputs[0])
      else await addJobs(inputs)
    } catch (cause) { setError(botErrorMessage(cause, "选择群附件失败")) }
  }
  const [attaching, setAttaching] = useState(false)
  const attachmentLock = useRef(false)
  const attachmentGeneration = useRef(0)
  useEffect(() => {
    attachmentGeneration.current++
    attachmentLock.current = false
    setAttaching(false)
    return () => {
      attachmentGeneration.current++
    }
  }, [client, group.id])
  const attach = async (dropped?: File[]) => {
    if (jobScope) {
      if (dropped) await addJobs(dropped.map(file => ({ kind: "file", file })))
      else await pickJobs()
      return
    }
    if (attachmentLock.current || useBotGroupDrafts.getState().drafts[draftKey]?.sending) return
    const member = members.find((bot) => !bot.archived && !bot.deleting)
    if (!member) {
      setError("没有可用于添加附件的群成员")
      return
    }
    const currentDraft = useBotGroupDrafts.getState().drafts[draftKey] ?? EMPTY_GROUP_DRAFT
    const count = MAX_ATTACHMENT_PICKER_FILES - currentDraft.attachments.length
    const chars = Math.max(
      0, MAX_ATTACHMENT_TOTAL_CHARS - currentDraft.attachments.reduce((sum, file) => sum + file.content.length, 0)
    )
    if (count < 1) {
      setError(`附件超过客户端处理上限（${MAX_ATTACHMENT_PICKER_FILES} 个）。`)
      return
    }
    const generation = attachmentGeneration.current
    const current = () => mounted.current && attachmentGeneration.current === generation
    attachmentLock.current = true
    // Establish the draft before awaiting; group pruning must make late results inert.
    if (!useBotGroupDrafts.getState().drafts[draftKey]) editDraft({ attachments: [] })
    setAttaching(true)
    setError(null)
    try {
      if (dropped && dropped.length > count) throw new Error(`一次最多再添加 ${count} 个附件。`)
      const budgetError = dropped && browserFileBudgetError(dropped,
        currentDraft.attachments.reduce((total, file) => total + file.size, 0))
      if (budgetError) throw new Error(budgetError)
      const added = dropped
        ? await client.attachFileBytes(
            member.id,
            await (async () => {
              const payload: Array<{ fileName: string; bytes: ArrayBuffer }> = []
              for (const file of dropped) payload.push({ fileName: file.name, bytes: await file.arrayBuffer() })
              return payload
            })(),
            chars,
            group.id
          )
        : await client.attachFiles(member.id, count, chars, group.id)
      if (!current()) return
      const latest = useBotGroupDrafts.getState().drafts[draftKey]
      if (!latest) return
      const totalError = attachmentSourceBudgetError([...latest.attachments, ...added])
      if (totalError) throw new Error(totalError)
      editDraft({ attachments: [...latest.attachments, ...added] })
    } catch (cause) {
      if (current()) setError(botErrorMessage(cause, "添加群附件失败，请重试"))
    } finally {
      if (current()) {
        attachmentLock.current = false
        setAttaching(false)
      }
    }
  }
  const running = botGroupActiveTasks(group.id, tasks)
  const [stopping, setStopping] = useState(false)
  const backgroundMembers = botGroupBackgroundMembers(group, backgroundThreads, collaborationThreads)
  const executing = running.length > 0 || backgroundMembers.length > 0
  const stop = async () => {
    if (stopping) return
    setStopping(true)
    try {
      await client.stopGroup(group.id)
    } catch (cause) {
      if (mounted.current) setError(botErrorMessage(cause))
    } finally {
      if (mounted.current) setStopping(false)
    }
  }
  const activityTask =
    running.find((task) => task.state === "running") ??
    (backgroundMembers.length
      ? undefined
      : (running.find((task) => task.state === "waiting_user") ?? running[0]))
  const activity = activityTask ?? backgroundMembers[0]
  const activityBot = bots.find((bot) => bot.id === activity?.botId)
  useEffect(() => {
    let disposed = false,
      pending = false,
      dirty = true
    const refresh = async () => {
      dirty = true
      if (pending) return
      pending = true
      try {
        while (dirty && !disposed) {
          dirty = false
          const generation = historyGeneration.current
          const anchor = anchorRef.current
          const isCurrent = () =>
            !disposed && historyGeneration.current === generation && anchorRef.current === anchor
          const result = await readGroupHistoryRefresh(
            (cursor) => client.groupMessages(group.id, cursor),
            messagesRef.current,
            !!anchor,
            isCurrent
          )
          if (result && isCurrent()) {
            setHistory((previous) => {
              const loaded = new Set(previous.messages.map((item) => item.id))
              return mergeGroupHistory(previous, [
                ...result.page,
                ...result.updates.filter((item) => loaded.has(item.id))
              ])
            })
            setError(null)
          }
        }
      } catch (cause) {
        if (!disposed) setError(botErrorMessage(cause))
      } finally {
        pending = false
      }
    }
    refreshRef.current = () => {
      void refresh()
    }
    void refresh()
    return () => {
      disposed = true
      refreshRef.current = () => {}
    }
  }, [group.id, client])
  useEffect(() => {
    refreshRef.current()
  }, [revision])
  const returnToLatest = () => {
    historyGeneration.current++
    searchRevealOwner.current = null
    olderPending.current = false
    setBusy(false)
    anchorRef.current = null
    setAnchorId(null)
    setOlder(true)
    setHistory(EMPTY_GROUP_HISTORY)
    refreshRef.current()
  }
  const cancelSearchReveal = useCallback(() => {
    if (
      searchRevealOwner.current !== null &&
      searchRevealOwner.current === historyGeneration.current
    ) {
      historyGeneration.current++
      olderPending.current = false
      if (mounted.current) setBusy(false)
    }
    searchRevealOwner.current = null
  }, [])
  useEffect(() => {
    if (inspecting || exchange) {
      cancelSearchReveal()
      setSearchOpen(false)
      setSearchReveal(null)
    }
  }, [inspecting, exchange, cancelSearchReveal])
  const jumpToReply = useCallback(
    async (reply: { id: string; ordinal: number }, search = false) => {
      const index = messages.findIndex((item) => item.id === reply.id)
      if (index >= 0) {
        cancelSearchReveal()
        listRef.current?.scrollToIndex({
          index,
          align: "center",
          behavior: search ? "auto" : "smooth"
        })
        return
      }
      if (olderPending.current && !search) return
      olderPending.current = true
      const generation = ++historyGeneration.current
      searchRevealOwner.current = search ? generation : null
      setBusy(true)
      try {
        // Resolve the exact same-group message and its context without walking old pages.
        const page = await client.groupMessages(group.id, { targetMessageId: reply.id })
        if (!mounted.current || historyGeneration.current !== generation) return
        if (!page.some((item) => item.id === reply.id)) throw new Error("被回复的消息已不可用")
        anchorRef.current = reply.id
        setAnchorId(reply.id)
        setOlder(page.length === 50)
        setHistory(mergeGroupHistory(EMPTY_GROUP_HISTORY, page))
        if (search) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      } catch (cause) {
        if (mounted.current && historyGeneration.current === generation)
          setError(botErrorMessage(cause))
      } finally {
        if (historyGeneration.current === generation) {
          olderPending.current = false
          if (mounted.current) setBusy(false)
        }
        if (searchRevealOwner.current === generation) searchRevealOwner.current = null
      }
    },
    [messages, client, group.id, cancelSearchReveal]
  )
  const revealSearchMessage = useCallback(
    (messageId: string) => {
      cancelSearchReveal()
      const index = timeline.findIndex((item) =>
        item.kind === "message"
          ? item.message.id === messageId
          : `question-${item.request.requestId}` === messageId
      )
      if (index >= 0) listRef.current?.scrollToIndex({ index, align: "center", behavior: "auto" })
    },
    [timeline, cancelSearchReveal]
  )
  const revealSearchHistory = useCallback(
    (match: DurableChatSearchMatch) =>
      jumpToReply({ id: match.messageId, ordinal: match.ordinal }, true),
    [jumpToReply]
  )
  const send = async (event: React.FormEvent) => {
    event.preventDefault()
    const draft = useBotGroupDrafts.getState().drafts[draftKey] ?? EMPTY_GROUP_DRAFT
    const input = draft.text
    const mentioned = groupMessageRecipients(draft.mentions, group.memberIds, {
      targets: draft.targets,
      replyAuthorId: draft.replyTo?.authorBotId
    })
    const retrying = hasUnchangedGroupRequest(draft)
    const targets = mentioned.ids
    setError(null)
    // The composer already exposes this validation error, including to screen readers.
    if (!retrying && mentioned.error) return
    if (
      (!input.trim() && !draft.attachments.length) ||
      (!retrying && !targets.length) ||
      draft.sending ||
      attachmentLock.current || jobs.hasUnresolved()
    )
      return
    cancelSearchReveal()
    scrollAfterOrdinal.current = messages.at(-1)?.ordinal ?? 0
    if (anchorRef.current) returnToLatest()
    const shownAtSubmit = presentedDelivery.current
    const name = (id: string) => members.find(bot => bot.id === id)?.name ?? id
    await sendGroupDraft(client, group, recipients => {
      assertStableAttachmentRoute(shownAtSubmit, recipients)
      return confirmTextDelivery(recipients, name)
    }, recipients => presentDraftDelivery(shownAtSubmit, recipients, toast.warning, name), "bot-group", name)
    if (!mounted.current) return
    if (useBotGroupDrafts.getState().drafts[draftKey]?.error) scrollAfterOrdinal.current = null
    refreshRef.current()
  }
  const loadEarlier = async () => {
    if (!messages.length || olderPending.current) return
    olderPending.current = true
    const generation = historyGeneration.current
    setBusy(true)
    try {
      const page = await client.groupMessages(group.id, messages[0].ordinal)
      if (!mounted.current || historyGeneration.current !== generation) return
      setOlder(page.length === 50)
      setHistory((current) => mergeGroupHistory(current, page))
    } catch (cause) {
      if (mounted.current && historyGeneration.current === generation)
        setError(botErrorMessage(cause))
    } finally {
      if (historyGeneration.current === generation) {
        olderPending.current = false
        if (mounted.current) setBusy(false)
      }
    }
  }
  return (
    <ChatPresentationContext.Provider value="bot">
      <BotMessageFilePreview
        botId={group.id}
        groupId={group.id}
        threadId={filePreviewThreadId}
        name={group.name}
        client={client}
      />
      {inspecting && (
        <BotMessageFilePreview
          key={inspecting.threadId}
          botId={inspecting.botId}
          groupId={group.id}
          threadId={inspecting.threadId}
          name={group.name}
          client={client}
        />
      )}
      <header className="bot-chat-header bot-group-header">
        <button
          className="bot-title-pill"
          ref={detailsTriggerRef}
          aria-label="查看群聊详情"
          aria-expanded={detailOpen}
          onClick={onDetails}
        >
          <BotGroupAvatar
            memberIds={group.memberIds}
            bots={bots}
            userInitials={userInitials}
            size={26}
          />
          <span>{group.name}</span>
        </button>
        <div className="bot-group-header-actions">
          <button className="bot-icon-button" aria-label="群聊资料库" onClick={onFiles}>
            <FolderOpen size={18} />
          </button>
          <button className="bot-icon-button" aria-label="群聊浏览器" onClick={onBrowser}>
            <Monitor size={18} />
          </button>
          <button className="bot-icon-button" aria-label="群聊设置" onClick={onEdit}>
            <Settings2 size={18} />
          </button>
        </div>
      </header>
      {group.discussionLimit && (
        <div role="status" className="bot-notice">
          <span>本轮自动讨论已达到上限。若需继续，请发送新的指令。</span>
        </div>
      )}
      {error && (
        <div role="alert" className="bot-notice">
          <span>{error}</span>
          <button onClick={() => refreshRef.current()}>重试</button>
          <button aria-label="关闭提示" onClick={() => setError(null)}>
            <X size={14} />
          </button>
        </div>
      )}
      <div className="bot-conversation-content" hidden={Boolean(exchange)}>
        {inspecting ? (
          <>
            <div className="bot-queue">
              <span>成员执行记录</span>
              <button onClick={() => setInspecting(null)}>返回群聊</button>
            </div>
            <BotConversationTools
              executionDetails
              key={inspecting.threadId}
              client={client}
              botId={inspecting.botId}
              groupId={group.id}
              bots={bots}
              tasks={tasks.filter((task) => task.threadId === inspecting.threadId)}
            >
              <ChatContainer
                key={inspecting.threadId}
                threadId={inspecting.threadId}
                surface="bot"
                readOnlyReason="请回到群聊交办新的工作；当前审批可在此处理。"
                allowUserInputInReadOnly
                managedTurn={{
                  busy: running.some((task) => task.id === inspecting.id),
                  cancel: () => client.cancel(inspecting.id),
                  submit: async () => {
                    throw new Error("请回到群聊发送消息")
                  },
                  placeholder: "请回到群聊发送消息"
                }}
              />
            </BotConversationTools>
          </>
        ) : (
          <BotMessageReactionsProvider client={client} target={{ kind: "group", groupId: group.id }} messageIds={messages.map((message) => message.id)}>
            <div className="bot-group-timeline">
              <BotGroupSearch
                client={client}
                groupId={group.id}
                messages={messages}
                questions={questions}
                enabled={!inspecting && !exchange}
                open={searchOpen}
                onOpenChange={setSearchOpen}
                getViewport={getViewport}
                onRevealMessage={revealSearchMessage}
                onRevealDurableMessage={revealSearchHistory}
                onCancelDurableReveal={cancelSearchReveal}
                onRevealSearchContext={setSearchReveal}
              />
              {!history.loaded ? (
                <div className="bot-empty">
                  <Loader2 className="size-5 animate-spin" aria-label="正在读取群聊" />
                </div>
              ) : (
                <Virtuoso
                  key={anchorId ?? "latest"}
                  ref={listRef}
                  scrollerRef={(element) => {
                    viewportRef.current = element instanceof HTMLElement ? element : null
                  }}
                  className="flex-1 min-h-0"
                  data={timeline}
                  firstItemIndex={history.firstIndex}
                  computeItemKey={(_, item) =>
                    item.kind === "message" ? item.message.id : `question-${item.request.requestId}`
                  }
                  followOutput={!anchorId && !searchOpen}
                  scrollIntoViewOnChange={() => {
                    if (
                      anchorRef.current ||
                      scrollAfterOrdinal.current === null ||
                      (messages.at(-1)?.ordinal ?? 0) <= scrollAfterOrdinal.current
                    )
                      return false
                    // Let Virtuoso wait for the new row's measurements before consuming
                    // the explicit send intent. A React effect can target the old tail.
                    scrollAfterOrdinal.current = null
                    return { index: timeline.length - 1, align: "end", behavior: "auto" }
                  }}
                  atBottomThreshold={32}
                  atBottomStateChange={setAtBottom}
                  initialTopMostItemIndex={{
                    index: Math.max(
                      0,
                      anchorId
                        ? messages.findIndex((item) => item.id === anchorId)
                        : timeline.length - 1
                    ),
                    align: anchorId ? "center" : "end"
                  }}
                  components={{
                    EmptyPlaceholder: () => (
                      <div className="py-8 text-center text-sm text-muted-foreground">
                        还没有消息
                      </div>
                    ),
                    Header: () =>
                      older && messages.length >= 50 ? (
                        <button
                          className="mx-auto block py-3 text-xs text-muted-foreground"
                          disabled={busy}
                          onClick={() => void loadEarlier()}
                        >
                          加载更早的消息
                        </button>
                      ) : null
                  }}
                  itemContent={(index, row) => {
                    if (row.kind === "question") {
                      const bot = members.find((member) => member.id === row.task.botId)
                      return bot && !bot.deleting ? (
                        <div data-chat-message-id={`question-${row.request.requestId}`}>
                          <BotGroupQuestion {...row} bot={bot} onOpenBot={onOpenBot} />
                          {searchReveal?.messageId === `question-${row.request.requestId}` && (
                            <ChatSearchContext location={searchReveal.location} />
                          )}
                        </div>
                      ) : null
                    }
                    const item = row.message
                    const pendingQuestion =
                      item.question &&
                      questions.find(
                        (question) =>
                          question.request.requestId === item.question?.request.requestId
                      )
                    const questionHistory = item.question && botGroupQuestionHistory(item.question)
                    const cardBody = client.previewFigures ? groupCardBody(item) : item
                    const displayText = item.authorBotId
                      ? splitBotInlineReasoning(item.text).body
                      : item.attachmentLayoutVersion === 2 ? item.text : cleanUserAttachmentContentForDisplay(item.text)
                    const author = item.authorBotId
                      ? bots.find((bot) => bot.id === item.authorBotId)
                      : null
                    const replyText = (
                      displayText.trim()
                        ? displayText
                        : (item.files ?? []).map((file) => file.name).join("、")
                    ).slice(0, 1000)
                    const replyToMessage = replyText
                      ? () => {
                          editDraft({
                            replyTo: {
                              id: item.id,
                              ordinal: item.ordinal,
                              authorBotId: item.authorBotId,
                              text: replyText
                            }
                          })
                          inputRef.current?.focus()
                        }
                      : undefined
                    const position = index - history.firstIndex
                    const previous = messages[position - 1]
                    const previousAnswer = previous && answerReplies.get(previous.id)?.at(-1)
                    const presentation = botGroupMessageView(
                      item,
                      previous && previousAnswer
                        ? { ...previous, authorBotId: null, createdAt: previousAnswer.createdAt }
                        : previous,
                      messages[position + 1]
                    )
                    return (
                      <>
                        {presentation.date && (
                          <div className="bot-message-date">{presentation.date}</div>
                        )}
                        <BotMessageEntrance
                          key={item.id}
                          id={item.id}
                          entering={enteringMessages.has(item.id)}
                          onEntered={retireMessage}
                        >
                          <article
                            className="bot-group-message"
                            data-chat-message-id={item.id}
                            data-user={!item.authorBotId}
                            data-continued={presentation.continued}
                            aria-label={`${author?.name ?? (item.authorBotId ? "已移除的 Bot" : "你")} · ${new Date(item.createdAt).toLocaleString()}`}
                          >
                            {presentation.showAuthor && (
                              <div className="bot-group-author">
                                {author && !author.deleting ? (
                                  <button
                                    className="bot-group-author-link"
                                    aria-label={`打开 ${author.name} 的聊天`}
                                    onClick={() => onOpenBot(author)}
                                  >
                                    <span style={{ color: author.color }}>{author.name}</span>
                                  </button>
                                ) : (
                                  <span>
                                    {item.authorBotId ? (author?.name ?? "已移除的 Bot") : "你"}
                                  </span>
                                )}
                              </div>
                            )}
                            {(presentation.showAvatar || answerReplies.has(item.id)) &&
                              author &&
                              !author.deleting && (
                                <button
                                  className="bot-group-avatar-link"
                                  aria-label={`查看 ${author.name}`}
                                  onClick={() => onOpenBot(author)}
                                >
                                  <BotAvatar
                                    animated={false}
                                    color={author.color}
                                    shape={author.shape}
                                    size={23}
                                  />
                                </button>
                              )}
                            <time
                              className="bot-group-message-time"
                              dateTime={new Date(item.createdAt).toISOString()}
                            >
                              {new Date(item.createdAt).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit"
                              })}
                            </time>
                            {item.question &&
                              (pendingQuestion ? (
                                <BotGroupQuestionBody {...pendingQuestion} />
                              ) : questionHistory ? (
                                <BotQuestionHistory history={questionHistory} group />
                              ) : (
                                <div className="bot-question-history">
                                  {item.question.request.questions.map((question) => (
                                    <section className="bot-question-card" key={question.id}>
                                      <header>
                                        <span>{question.question}</span>
                                        <span className="bot-question-status">
                                          {item.question!.state === "waiting_user"
                                            ? "等待作答"
                                            : "作答回执暂不可用"}
                                        </span>
                                      </header>
                                    </section>
                                  ))}
                                </div>
                              ))}
                            {item.text && (
                              <div className="bot-group-bubble">
                                {item.replyTo && (
                                  <button
                                    type="button"
                                    className="bot-group-reply-preview"
                                    aria-label="跳转到被回复的消息"
                                    disabled={busy}
                                    onClick={() => void jumpToReply(item.replyTo!)}
                                  >
                                    <MessageCircle size={14} />
                                    <span>
                                      “
                                      {
                                        splitBotInlineReasoning(
                                          item.replyTo.attachmentLayoutVersion === 2 ? item.replyTo.text : cleanUserAttachmentContentForDisplay(item.replyTo.text)
                                        ).body
                                      }
                                      ”
                                    </span>
                                  </button>
                                )}
                                {item.attachmentDeliveries?.filter(delivery =>
                                  delivery.status !== "succeeded" || delivery.scope.omittedImages ||
                                  hasTextGap(delivery.scope) || delivery.attempt > 1
                                ).map(delivery =>
                                  <div key={delivery.botId} className="text-xs text-muted-foreground">
                                    {bots.find(bot => bot.id === delivery.botId)?.name ?? "已移除的 Bot"} · {describeDelivery(delivery.scope)} · {
                                      { pending: "等待发送", running: "处理中", succeeded: "已发送", failed: "发送失败", unknown: "请核对是否已送达" }[delivery.status]}
                                    {delivery.attempt > 1 && ` · 第 ${delivery.attempt} 次尝试`}
                                    {delivery.status === "failed" && members.some(member => member.id === delivery.botId &&
                                      !member.archived && !member.deleting) && <button type="button" className="ml-2 underline"
                                      onClick={async () => {
                                        const key = JSON.stringify([group.id, item.id, delivery.botId, delivery.attempt])
                                        if (retryingDeliveries.current.has(key)) return
                                        retryingDeliveries.current.add(key)
                                        try {
                                          await client.retryGroupAttachment(group.id, item.id, delivery.botId, delivery.attempt)
                                          refreshRef.current()
                                        } catch (cause) { setError(botErrorMessage(cause)) }
                                        finally { retryingDeliveries.current.delete(key) }
                                      }}>重试此收件人</button>}
                                  </div>)}
                                {(item.hasInputImages || Boolean(item.inputFileNames?.length || item.attachmentDeliveries?.length)) && client.previewFigures && (
                                  <MessageImageGallery
                                    names={item.inputFileNames} infoPositions={item.inputFileInfoPositions}
                                    sourceKey={JSON.stringify([client.hostId, group.id, item.id])}
                                    readDocument={client.previewDocument && (query => client.previewDocument!({ kind: "group-message", groupId: group.id, messageId: item.id }, query))}
                                    read={query => client.previewFigures!({ kind: "group-message", groupId: group.id, messageId: item.id }, query)}
                                  />
                                )}
                                <GroupMessageMarkdown
                                  message={cardBody}
                                  text={cardBody === item ? displayText : cardBody.text}
                                  bots={bots}
                                  onOpenBot={onOpenBot}
                                  threadId={
                                    author ? `group-${group.id}-${author.id}` : filePreviewThreadId
                                  }
                                  workspace={markdownWorkspace}
                                />
                                <BotGroupMessageActions
                                  messageId={item.id}
                                  allowReaction={Boolean(item.authorBotId)}
                                  author={
                                    author?.name ?? (item.authorBotId ? "已移除的 Bot" : "你")
                                  }
                                  text={displayText}
                                  onError={(cause) =>
                                    setError(botErrorMessage(cause, "复制失败，请重试。"))
                                  }
                                  onReply={replyToMessage}
                                />
                              </div>
                            )}
                            {item.files && (
                              <div className="bot-delivered-files">
                                {item.files.map((file) => (
                                  <BotDeliveredFile
                                    key={file.filePath}
                                    client={client}
                                    botId={group.id}
                                    groupId={group.id}
                                    threadId={filePreviewThreadId}
                                    filePath={file.filePath}
                                    attachmentPath={file.attachmentPath}
                                    size={file.size}
                                  />
                                ))}
                                {!item.text && (
                                  <BotGroupMessageActions
                                    messageId={item.id}
                                    allowReaction={Boolean(item.authorBotId)}
                                    author={author?.name ?? "已移除的 Bot"}
                                    text=""
                                    onReply={replyToMessage}
                                    onError={(cause) => setError(botErrorMessage(cause))}
                                  />
                                )}
                              </div>
                            )}
                            {item.exchange && (
                              <button
                                className="bot-exchange-link"
                                onClick={(event) => {
                                  exchangeTrigger.current = event.currentTarget
                                  setExchange(item.exchange)
                                }}
                              >
                                查看 Bot 交流
                                <ChevronRight size={14} />
                              </button>
                            )}
                            {searchReveal?.messageId === item.id && (
                              <ChatSearchContext location={searchReveal.location} />
                            )}
                          </article>
                        </BotMessageEntrance>
                        {answerReplies.get(item.id)?.map((reply, replyIndex, replies) => (
                          <BotGroupQuestionAnswer
                            key={reply.source.id}
                            history={reply.history}
                            previousAt={replies[replyIndex - 1]?.createdAt ?? item.createdAt}
                            onQuote={() => void jumpToReply(reply.source)}
                          />
                        ))}
                      </>
                    )
                  }}
                />
              )}
              {(anchorId || !atBottom) && history.loaded && messages.length > 0 && (
                <button
                  className="bot-group-latest bot-icon-button"
                  aria-label="回到最新群消息"
                  onClick={() => {
                    cancelSearchReveal()
                    if (anchorRef.current) returnToLatest()
                    else
                      listRef.current?.scrollToIndex({
                        index: "LAST",
                        align: "end",
                        behavior: "auto"
                      })
                  }}
                >
                  <ArrowDown size={18} />
                </button>
              )}
            </div>
            {executing && (
              <div className="bot-group-progress">
                {activityBot && (
                  <BotRuntimeAvatar
                    threadId={activity.threadId}
                    color={activityBot.color}
                    shape={activityBot.shape}
                    size={28}
                    busy={
                      activityTask?.state === "running" ||
                      (!activityTask && backgroundMembers.length > 0)
                    }
                    waiting={activityTask?.state === "waiting_user"}
                    taskCreatedAt={activityTask?.createdAt}
                  />
                )}
                <div className="bot-group-progress-copy" role="status" aria-live="polite">
                  {running.map((task, index) => (
                    <span key={task.id}>
                      {index > 0 && "；"}
                      <button onClick={() => setInspecting(task)}>
                        {bots.find((bot) => bot.id === task.botId)?.name ?? "Bot"}
                      </button>
                      {task.state === "waiting_user"
                        ? " 等待你回复"
                        : task.state === "queued"
                          ? " 等待执行"
                          : " 正在工作…"}
                    </span>
                  ))}
                  {backgroundMembers
                    .filter(({ botId }) => !running.some((task) => task.botId === botId))
                    .map(({ botId, collaborating }, index) => (
                      <span key={botId}>
                        {(running.length > 0 || index > 0) && "；"}
                        {bots.find((bot) => bot.id === botId)?.name ?? "Bot"}
                        {collaborating ? " 正在协作…" : " 正在工作…"}
                      </span>
                    ))}
                </div>
              </div>
            )}
            <GroupComposer
              jobScope={jobScope}
              execution={executing ? { label: "停止群聊工作", stopping, stop } : undefined}
              onDeliveryPresented={onDeliveryPresented}
              client={client}
              draftKey={draftKey}
              group={group}
              members={members}
              busy={busy}
              attaching={attaching}
              jobs={jobs}
              onReselect={id => void pickJobs(id)}
              onPasteInputs={jobScope ? addJobs : undefined}
              inputRef={inputRef}
              editDraft={editDraft}
              attach={attach}
              readAttachmentImages={readAttachmentImages}
              send={send}
              jumpToReply={jumpToReply}
              hasQuestions={questions.some(({ task }) => usesBotGroupMemberThread(task))}
            />
          </BotMessageReactionsProvider>
        )}
      </div>
      {exchange && (
        <BotExchangePanel
          key={exchange.taskId}
          client={client}
          botId={exchange.botId}
          groupId={group.id}
          taskId={exchange.taskId}
          onClose={() => setExchange(undefined)}
        />
      )}
    </ChatPresentationContext.Provider>
  )
}

// Scrolling updates the virtual list, not the message. Keep mention context stable
// so Markdown's existing memoization can reuse the parsed body and its DOM.
const GroupMessageMarkdown = memo(function GroupMessageMarkdown({
  message,
  text,
  bots,
  onOpenBot,
  threadId,
  workspace
}: {
  message: BotGroupMessage
  text: string
  bots: BotDefinition[]
  onOpenBot(bot: BotDefinition): void
  threadId: string
  workspace: { threadId: string; workspacePath: string | null }
}) {
  const mentionsContext = useMemo(() => {
    const mentions = displayedGroupMentions(message.text, text, message.mentions ?? [])
    if (!mentions.length) return null
    return {
      mentions,
      renderLabel: (mention: BotGroupMention) => (
        <BotMentionLabel
          mention={mention}
          bot={bots.find((bot) => bot.id === mention.botId && !bot.deleting)}
        />
      ),
      canOpen: (id: string) => bots.some((bot) => bot.id === id && !bot.deleting),
      open: (id: string) => {
        const bot = bots.find((bot) => bot.id === id && !bot.deleting)
        if (bot) onOpenBot(bot)
      }
    }
  }, [message.text, message.mentions, text, bots, onOpenBot])
  if (message.attachmentLayoutVersion === 2 && /<\/?attachment\b/i.test(text)) {
    const children: React.ReactNode[] = []
    let cursor = 0
    for (const mention of mentionsContext?.mentions ?? []) {
      children.push(text.slice(cursor, mention.start))
      children.push(<span key={mention.start}>{mentionsContext!.renderLabel(mention)}</span>)
      cursor = mention.end
    }
    return <div className="whitespace-pre-wrap break-words">{children}{text.slice(cursor)}</div>
  }
  return (
    <BotInlineMentionsContext.Provider value={mentionsContext}>
      <ChatFileWorkspaceContext.Provider value={workspace}>
        <StreamingMarkdown
          isStreaming={false}
          botTranscript={Boolean(message.authorBotId)}
          threadId={threadId}
        >
          {text}
        </StreamingMarkdown>
      </ChatFileWorkspaceContext.Provider>
    </BotInlineMentionsContext.Provider>
  )
})

// Keep keystroke updates local: subscribing the timeline to drafts also rerenders
// every visible message and forces the virtual list to measure its layout.
function useGroupDeliveryCheck(client: BotClient, requestKey: string, recipientError: string | null) {
  return useCallback((allowTextOnly: boolean) => {
    if (recipientError) return Promise.reject(new Error(recipientError))
    return client.preflightAttachments({ ...JSON.parse(requestKey).request, allowTextOnly, displayOnly: true })
  }, [client, requestKey, recipientError])
}

function GroupComposer({
  jobScope,
  execution,
  onDeliveryPresented,
  client,
  draftKey,
  group,
  members,
  busy,
  attaching,
  jobs,
  onReselect,
  onPasteInputs,
  inputRef,
  editDraft,
  attach,
  readAttachmentImages,
  send,
  jumpToReply,
  hasQuestions
}: {
  jobScope: FileJobScope | null
  client: BotClient
  draftKey: string
  group: BotGroup
  members: BotDefinition[]
  execution?: GroupExecution
  busy: boolean
  attaching: boolean
  jobs: ReturnType<typeof useComposerFileJobs>
  onReselect: (id: string) => void
  onPasteInputs?: (inputs: ComposerFileInput[]) => void
  inputRef: RefObject<BotGroupInputControl | null>
  editDraft: (patch: Parameters<ReturnType<typeof useBotGroupDrafts.getState>["edit"]>[1]) => void
  attach: (files?: File[]) => Promise<void>
  readAttachmentImages: DraftFigureReader
  send: (event: React.FormEvent) => Promise<void>
  jumpToReply: (reply: { id: string; ordinal: number }) => Promise<void>
  hasQuestions: boolean
  onDeliveryPresented: (recipients: BotAttachmentRecipient[] | undefined) => void
}) {
  const draft = useBotGroupDrafts((state) => state.drafts[draftKey] ?? EMPTY_GROUP_DRAFT)
  useDraftDocumentLifetime(draftKey, draft.attachments)
  const input = draft.text
  const hasContent = !!input.trim() || draft.attachments.length > 0
  const [expandedInput, setExpandedInput] = useState(false)
  const mentioned = groupMessageRecipients(draft.mentions, group.memberIds, {
    targets: draft.targets,
    replyAuthorId: draft.replyTo?.authorBotId
  })
  const retrying = hasUnchangedGroupRequest(draft)
  const targets = mentioned.ids
  const catalogPolicy = useSyncExternalStore(subscribeModelCatalog, readAttachmentModelPolicy, readAttachmentModelPolicy)
  const memberPolicy = JSON.stringify(members.filter(bot => targets.includes(bot.id)).map(bot =>
    [bot.id, bot.modelRef, bot.archived, bot.deleting]))
  const leading = draft.text.length - draft.text.trimStart().length
  const recipientError = mentioned.error
  const parts = attachmentV2WriteEnabled("bot-group")
    ? botSubmissionParts(draftKey, draft.text, draft.attachments) : undefined
  const deferred = draft.attachments.some(file => file.deferredDocument)
  const requestKey = JSON.stringify({ memberPolicy, catalogPolicy, request: {
    groupId: group.id, userText: draft.text.trim(),
    ...botAttachmentSelections(deferred ? draft.attachments : withBotDocumentScope(draft.attachments)),
    inputIds: botPreflightFiles(draft.attachments, parts).flatMap(file => file.botInputId ? [file.botInputId] : []),
    targetBotIds: targets, mentions: draft.mentions.map(m => ({ ...m, start: m.start - leading, end: m.end - leading })) } })
  const check = useGroupDeliveryCheck(client, requestKey, recipientError)
  useDocumentImports(draftKey, draft.attachments)
  const [waiting, setWaiting] = useState<ReturnType<typeof waitForComposerFiles>>()
  const mayWait = jobScope?.entry === "bot-group" && botOnDemandEnabled("bot-group") &&
    !retrying && !recipientError && !draft.sending && !attaching && targets.length > 0
  const version = () => JSON.stringify([draftKey, jobScope, memberPolicy, catalogPolicy, input, targets,
    draft.replyTo, draft.mentions, loadBotEditorLayout(draftKey, input)?.parts])
  useLayoutEffect(() => {
    if (!waiting) return
    if (useBotGroupDrafts.getState().drafts[draftKey] !== draft) return
    const editor = inputRef.current
    const result = mayWait && editor && !editor.composing && editor.value === input
      ? waiting.check(jobs.controller.snapshot(), draft.attachments, version()) : "cancel"
    if (result === "waiting") return
    waiting.cancel()
    queueMicrotask(() => setWaiting(current => current === waiting ? undefined : current))
    if (result === "send") editor?.form?.requestSubmit()
  })
  const canWait = mayWait && canAwaitFiles(jobs.rows)
  return (
    <>
    <form
      className="bot-group-composer"
      onSubmit={event => {
        if (!jobs.hasUnresolved()) return void send(event)
        event.preventDefault()
        if (canWait && !waiting)
          setWaiting(waitForComposerFiles(jobs.controller.snapshot(), draft.attachments, version()))
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229 &&
          draft.replyTo
        ) {
          event.preventDefault()
          editDraft({ replyTo: null })
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault()
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length) {
          event.preventDefault()
          void attach(Array.from(event.dataTransfer.files))
        }
      }}
    >
      {draft.replyTo && (
        <div className="bot-group-reply-draft">
          <button
            type="button"
            className="bot-group-reply-preview"
            disabled={busy}
            aria-label="跳转到被回复的消息"
            onClick={() => void jumpToReply(draft.replyTo!)}
          >
            <MessageCircle size={15} />
            <span>“{draft.replyTo.text || "文件消息"}”</span>
          </button>
          <button
            type="button"
            className="bot-icon-button"
            aria-label="取消回复"
            onClick={() => {
              editDraft({ replyTo: null })
              inputRef.current?.focus()
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
      {draft.targets !== null && draft.mentions.length === 0 && (
        <div className="bot-group-recipients" aria-label="交办给">
          <span>
            {members
              .filter((bot) => targets.includes(bot.id))
              .map((bot) => bot.name)
              .join("、") || "尚未选择成员"}
          </span>
          <button type="button" onClick={() => editDraft({ targets: null })}>
            恢复所有人
          </button>
        </div>
      )}
      {(draft.attachments.length > 0 || jobs.blocked) && (
        <ul
          className="flex max-h-64 flex-wrap items-start gap-2 overflow-y-auto p-0.5 pb-2"
          aria-label="群附件"
          onClick={event => {
            if (event.target === event.currentTarget) inputRef.current?.focus()
          }}
        >
          {orderedComposerFileRows(draft.attachments, jobs.rows).map(row => {
            if ("job" in row) return <FileJobChip key={row.job.id} job={row.job} controller={jobs} onReselect={onReselect} />
            const file = row.file
            return <DraftAttachmentCard key={botAttachmentIdentity(file)}
              file={file} deferredBatch={deferred} read={readAttachmentImages} disabled={attaching || draft.sending}
              position={row.index + 1}
              restoreFocus={() => inputRef.current?.focus()}
              scope={jobScope?.entry ? jobScope : undefined}
              onRemove={() => {
                  if (file.attachmentId && inputRef.current?.removeAttachment?.(file.attachmentId)) return
                  editDraft({ attachments: draft.attachments.filter(item => botAttachmentIdentity(item) !== botAttachmentIdentity(file)) })
                }} />
          })}
        </ul>
      )}
      {waiting && <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        文件准备完成后发送，编辑草稿会取消本次发送。
        <button type="button" className="shrink-0 text-primary hover:underline"
          onClick={() => { waiting.cancel(); setWaiting(undefined) }}>停止等待</button>
      </div>}
      {!retrying && !deferred &&
        draft.attachments.some(file => file.fairText || file.fileInfoOnly || attachmentVisualCount(file)) && <AttachmentDeliveryNotice onPresented={onDeliveryPresented} check={check} documents={draft.attachments}
        name={id => members.find(bot => bot.id === id)?.name ?? id} />}
      <div
        className="bot-group-composer-fields"
        data-expanded={expandedInput || draft.attachments.length > 0}
      >
        <IconPopoverButton
          className="bot-icon-button"
          aria-label="添加群附件"
          icon={attaching ? <Loader2 size={18} className="animate-spin" /> : <Plus size={20} />}
          popoverClassName="max-w-64 leading-relaxed"
          popoverContent="添加群附件"
          disabled={attaching || draft.sending || draft.attachments.length >= MAX_ATTACHMENT_PICKER_FILES}
          onClick={() => void attach()}
        />
        <BotGroupMentionInput key={draftKey} layoutKey={draftKey} attachments={draft.attachments}
          pendingAttachmentIds={jobs.rows.filter(row => row.state !== "ready").map(row => row.id)}
          updateAttachments={attachments => editDraft({ attachments })}
          pendingRemoved={id => { const row = jobs.controller.snapshot().find(item => item.id === id)
            if (row) jobs.remove(id)
            return row?.filename }}
          pendingRestored={(id, name) => jobs.controller.restoreUnready(id, name)}
          text={input}
          mentions={draft.mentions}
          members={members}
          placeholder={hasQuestions ? "输入你的回答，或聊点别的" : undefined}
          inputRef={inputRef}
          onEdit={editDraft}
          onLayout={(multiline, hasText) =>
            setExpandedInput((expanded) => hasText && (expanded || multiline))
          }
          onCancelReply={() => {
            if (!draft.replyTo) return false
            editDraft({ replyTo: null })
            return true
          }}
          onPasteFiles={(files) => void attach(files)}
          onPasteInputs={onPasteInputs}
        />
        <GroupComposerActions
          label="发送群聊消息"
          execution={execution}
          sending={draft.sending}
          hasContent={hasContent || canWait}
          canSend={(hasContent || canWait) && !draft.sending && !attaching &&
            (!jobs.blocked || (canWait && !waiting)) && (retrying || targets.length > 0)}
        />
      </div>
      {!retrying && mentioned.error && (
        <p role="alert" className="text-xs text-destructive">
          {mentioned.error}
        </p>
      )}
      {draft.error && (
        <p role="alert" className="text-xs text-destructive">
          {draft.error}
        </p>
      )}
      {draft.storageError && (
        <p role="alert" className="text-xs text-destructive">
          {draft.storageError}
        </p>
      )}
    </form>
    </>
  )
}
