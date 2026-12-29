import { botChannelPolicy } from "../../../../shared/bots/channel-policy"
import { botWorkTitle } from "../../../../shared/message-title"
import { WorkReferenceChip } from "./BotWorkReference"
import { BotShareWorkResult } from "./BotShareWorkResult"
import { BotGroupPublicationNotice } from "./BotGroupPublicationNotice"
import "./bots.css"
import "./bot-im-conversation.css"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, CircleAlert, Loader2, X } from "lucide-react"
import type { BotChannelHint } from "@/lib/bot-message-channels"
import { toast } from "sonner"
import { ChatContainer, type ManagedChatTurn } from "@/components/chat/ChatContainer"
import { useAppStore } from "@/lib/store"
import { useThreadContext, useThreadStateSelector } from "@/lib/thread-context"
import { botErrorMessage } from "@/lib/bot-error-message"
import { bindBotConversationDraft, workComposerDraftRef } from "@/lib/bot-conversation-draft"
import { assertCurrentBotUserQuote, BotDraftSender, validateBotDraft } from "@/lib/bot-draft-sender"
import { botWorkClient } from "@/lib/bot-work-client"
import { getQueuedBotWorkCreationInput } from "@/lib/queued-message-content"
import { isSkillCatalogFresh, projectChatSkillCatalog, revalidateSkillCatalog } from "@/lib/app-catalog-cache"
import { findEnabledSkillSelection } from "@/lib/skill-ids"
import type { QueuedMessage } from "@/types"
import {
  BOT_REQUEST_RECEIPT_LIMIT,
  botTaskAcceptsUserInput,
  type BotDefinition,
  type BotGroup,
  type BotClient,
  type BotSchedule,
  type BotTask
} from "../../../../shared/bots/contracts"
import type { BotImConversation } from "../../../../shared/bots/im-channel"
import { privateAppGroupTargets } from "../../../../shared/bots/message-mentions"
import { botWorkInputBlockedReason, canCompactBotWork, canReactToBotWork, supportsBotWorkReactions, type BotWorkItem, type BotWorkWorkspaceRequest } from "../../../../shared/bots/work"
import { isBotSkill, type BotSkillSelection } from "../../../../shared/bots/skill-selection"
import { botDraftExcerpts } from "../../../../shared/bots/attachment-excerpts"
import { botTaskPreview, botVisualAdmissions } from "@/lib/bot-task-view"
import { ensureBotWorkThreadSummary, matchesBoundBotWorkThreadSummary } from "@/lib/bot/work-thread-summary"
import { BotConversationTools } from "./BotConversationTools"
import { BotMessageFilePreview } from "./BotMessageFilePreview"
import { BotMessageReactionsProvider } from "./BotMessageReactions"
import { BotWorkControl, botWorkControlColor } from "./BotWorkControl"
import { projectBotDraftId } from "@/lib/bot-draft-storage"
import { BotSkillTargetDialog, ProjectBotSkillTargetDialog } from "./BotSkillTargetDialog"
import type { useBotWorks } from "./use-bot-works"
const active = (task: BotTask) => task.state === "running" || task.state === "waiting_user"

import { ImGroupComposer } from "./ImGroupComposer"
import { useProjectGroupMention } from "./ProjectGroupMention"
import { useImGroupExecution } from "./use-im-group-execution"
import type { ImComposerTarget } from "./use-im-group-reply"
import { BotContextBanner } from "./BotContextBanner"

export function BotConversation({
  bot,
  work,
  projectConversation,
  projectGroup,
  projectGroupBound,
  channelHint,
  workRevision = 0,
  bots,
  groups = [],
  imGroups = [],
  schedules,
  tasks,
  backgroundBusy,
  collaborationPending = false,
  client,
  workDirectory,
  onReadyChange,
  onConfigureModel,
  onOpenWork,
  onOpenWorkConversation,
  captureWorkNavigation,
  onPreviewWork,
  inChatMode = false,
  onOpenBot,
  onOpenGroup
}: {
  bot: BotDefinition
  work?: BotWorkItem | null
  projectConversation?: { projectId: string; spaceId: string; threadId: string }
  projectGroup?: import("../../../../shared/bots/im-channel").BotImConversation
  projectGroupBound?: boolean
  channelHint?: BotChannelHint
  workRevision?: number
  bots: BotDefinition[]
  groups?: readonly BotGroup[]
  imGroups?: readonly BotImConversation[]
  schedules: BotSchedule[]
  tasks: BotTask[]
  backgroundBusy: boolean
  collaborationPending?: boolean
  client: BotClient
  workDirectory?: ReturnType<typeof useBotWorks>
  onReadyChange?(ready: boolean): void
  onConfigureModel?(): void
  onOpenWork(workId: string): void
  onOpenWorkConversation?(workId: string): void
  captureWorkNavigation?(): () => boolean
  onPreviewWork?(workId: string, trigger: HTMLButtonElement, title: string): void
  inChatMode?: boolean
  onOpenBot?(botId: string): void
  onOpenGroup?(groupId: string): void
}) {
  const mentionGroups = useMemo(
    () => privateAppGroupTargets({ id: bot.id, hostId: bot.hostId }, groups, bots),
    [groups, bots, bot.id, bot.hostId]
  )
  const ordinaryGroup = !projectConversation && !work && bot.threadContext?.mode === "connect_current"
  const threadContext = useThreadContext()
  const projectMention = useProjectGroupMention(client,
    !projectGroupBound && !work && projectConversation && projectGroup?.threadId === projectConversation.threadId &&
      projectGroup.spaceProjectId === projectConversation.projectId && projectGroup.botId === bot.id &&
      projectGroup.state === "active" && !bot.archived && !bot.deleting ? projectGroup : undefined,
    projectConversation?.threadId ?? bot.threadId, threadContext)
  const directGroup = Boolean(projectGroupBound || ordinaryGroup || projectMention.active)
  const destination = projectGroup ?? (ordinaryGroup ? imGroups.find(group => group.botId === bot.id && group.threadId === bot.threadId &&
    group.contextMode === "connect_current" && group.state === "active") : undefined)
  const projectId = projectConversation?.projectId
  const projectMainThreadId = projectConversation?.threadId
  const projectSpaceId = projectConversation?.spaceId
  const threadId = projectConversation?.threadId ?? work?.threadId ?? bot.threadId
  const imComposer: ImComposerTarget | undefined = directGroup && destination && !bot.archived && !bot.deleting
    ? {
        conversation: destination,
        intent: projectGroupBound ? "group" : botChannelPolicy(destination.publicationMode).conversation ? "sync" : "app"
      }
    : undefined
  const sendMessage = useCallback<BotClient["send"]>(async input => {
    const reference = input.workReference
    if (reference && (work || directGroup || reference.parentThreadId !== threadId || reference.botId !== bot.id))
      throw new Error("这条引用属于其他对话，请返回原对话。")
    if (!projectId) return client.send(input)
    const receipt = await client.send(input, projectId, threadId)
    if (receipt.threadId !== threadId || receipt.spaceId !== projectSpaceId) throw new Error("项目会话的发送回执不一致。")
    return receipt
  }, [client, projectId, threadId, projectSpaceId, bot.id, directGroup, work?.id])
  const source = work?.source
  const speakerGroup = source?.transport === "im" && !source.personal && !work?.spaceId
    ? imGroups.find(group => group.id === source.bindingId && group.bindingVersion === source.grantVersion &&
      group.botId === bot.id && group.state === "active")
    : undefined
  const schedulesReadOnly = Boolean((projectId && directGroup) || bot.archived || bot.deleting || (
    source?.transport === "im" && !source.personal &&
    !imGroups.some(group => group.id === source.bindingId && group.botId === bot.id && group.state === "active")
  ))
  const reactionsEnabled = !(projectId && directGroup) && (!work || supportsBotWorkReactions(work))
  const reactionIdsKey = useThreadStateSelector(threadId, (state) =>
    reactionsEnabled && JSON.stringify(
      state.messages
        .filter((message) => message.role === "user" || message.role === "assistant")
        .map((message) => message.id)
    )
  )
  // The host rejects unpersisted rows; task completion refreshes the same IDs.
  const reactionIds = useMemo(
    () => JSON.parse(reactionIdsKey || "[]") as string[],
    [reactionIdsKey]
  )
  const [ready, setReady] = useState(false)
  useEffect(() => { onReadyChange?.(ready) }, [onReadyChange, ready])
  const [error, setError] = useState<string | null>(null)
  const hasBackgroundActivity = backgroundBusy || collaborationPending
  const { execution: groupExecution } = useImGroupExecution(
    client, imComposer?.conversation, tasks, ordinaryGroup, hasBackgroundActivity, setError
  )
  const [draftStorageError, setDraftStorageError] = useState<string | null>(null)
  const savedDraftError = useRef<string | null>(null)
  const [workSettingsError, setWorkSettingsError] = useState<string | null>(null)
  const [workSettingsRetry, setWorkSettingsRetry] = useState(0)
  const [sendingRevision, setSendingRevision] = useState(0)
  const [controlFocusRequest, setControlFocusRequest] = useState<{ id: number; target: "composer" | "control" }>()
  const [skillDraft, setSkillDraft] = useState<{
    draft: QueuedMessage
    error?: string
    retry?: QueuedMessage["botSkillTarget"]
  } | null>(null)
  const mounted = useRef(true)
  const workInputReason = botWorkInputBlockedReason(work ?? undefined)
  const completedChat = client.hostId === "local" && work?.state === "completed" && !workInputReason
  const readOnlyReason = work?.boardStatus === "cancelled" ? "任务已取消。"
    : directGroup ? "请使用上方输入框。"
    : bot.archived ? "Bot 已归档，恢复后可以继续对话。"
    : bot.deleting ? "Bot 正在删除。"
    : completedChat ? null
    : work?.boardStatus === "done" && !workDirectory ? "任务已完成。可在任务看板重新打开。"
    : work?.state === "completed" ? "任务已完成。请选择「继续处理」。"
    : null
  // Drafts and queued retries must respect the latest task and Bot state.
  const blocked = work ? workInputReason ?? readOnlyReason ?? undefined : undefined
  const currentWork = useRef({ work, blocked })
  currentWork.current = { work, blocked }
  // Opening a native task must not create an ordinary conversation binding.
  const userOwnsComposer = Boolean(work && !work.source && !blocked)
  const settingsWorkId = client.hostId === "local" && userOwnsComposer && work?.audienceKey === "desktop" && (work.conversation?.state === "bound" || work.userControl) &&
    (!work.userControl?.settling || work.conversation?.state === "bound") &&
    !work.source && !work.deletionPending && !work.deletionCommitted &&
    work.conversation?.state !== "detaching" && work.conversation?.state !== "detached"
    ? work.id : undefined
  const hasBoundWorkSettings = useAppStore(state => Boolean(settingsWorkId && work &&
    state.threads.some(thread => matchesBoundBotWorkThreadSummary(thread, work))))
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const queue = useMemo(() => threadContext.getThreadActions(threadId), [threadContext, threadId])
  const draftReference = useThreadStateSelector(threadId, state => state.draftBotWorkReference)
  const workReference = !work && !directGroup ? draftReference ?? undefined : undefined
  useEffect(() => {
    if (workReference) setControlFocusRequest(previous => ({ id: (previous?.id ?? 0) + 1, target: "composer" }))
  }, [workReference])
  const sender = useMemo(
    () =>
      new BotDraftSender(
        client,
        bot.id,
        queue,
        setError,
        () => setSendingRevision((revision) => revision + 1),
        Date.now,
        work ? { botId: bot.id, workId: work.id } : undefined,
        undefined,
        sendMessage,
        projectMainThreadId
      ),
    [client, bot.id, queue, work?.id, sendMessage, projectMainThreadId]
  )
  const [templateCatalog, setTemplateCatalog] = useState<BotSkillSelection[]>([])
  useEffect(() => {
    let live = true
    setTemplateCatalog(old => old.length ? [] : old)
    if (bot.templateSource && client.templates) {
      void client.templates.catalog(bot.id).then(
        list => { if (live) setTemplateCatalog(list) },
        () => { /* The Host validates the selection again when sending. */ }
      )
    }
    return () => { live = false }
  }, [bot.id, bot.templateSource?.digest, client.templates])
  const validateSkill = useCallback(async (selection: BotSkillSelection): Promise<boolean> => {
    if (!isBotSkill(selection)) throw new Error("浏览网页请直接告诉 Bot，它会交给独立任务处理。")
    if (bot.templateSource && client.templates) {
      const own = await client.templates.catalog(bot.id)
      if (own.some(s => s.path === selection.path && s.name === selection.name))
        return bot.allowedSkillNames == null || bot.allowedSkillNames.includes(selection.name)
    }
    const catalog = await revalidateSkillCatalog(useAppStore.getState().pluginVersion).catch(() => {
      throw new Error("暂时无法核对原技能，草稿已保留，请重试。")
    })
    if (!mounted.current) return false
    if (!isSkillCatalogFresh(catalog, useAppStore.getState().pluginVersion))
      throw new Error("技能目录正在更新，草稿已保留，请稍后重试。")
    const { skills, disabledSkillIds } = projectChatSkillCatalog(catalog)
    if (!findEnabledSkillSelection(selection, skills, disabledSkillIds))
      throw new Error("原技能已不可用，草稿已保留。")
    return true
  }, [bot.id, bot.templateSource, bot.allowedSkillNames, client.templates])
  const dispatchSkill = useCallback(async (draft: QueuedMessage) => {
    const target = draft.botSkillTarget
    if (!target || target.kind === "main") return sender.send(draft, validateSkill)
    if (!client.works || sender.sending.has(draft.id)) return
    const isNavigationCurrent = captureWorkNavigation?.()
    sender.sending.add(draft.id)
    setSendingRevision(value => value + 1)
    let canRetarget = !draft.handoffRequestedAt && !draft.botHandoffTarget
    try {
      if (target.kind === "work") {
        const destination = await client.works.get(bot.id, target.workId, ...(projectMainThreadId ? [projectMainThreadId] : []))
        if (destination.botId !== bot.id || destination.id !== target.workId || destination.source ||
            (projectId ? destination.parentThreadId !== threadId || destination.projectId !== projectId ||
              destination.audienceKey !== `space:${projectSpaceId}` : destination.audienceKey !== "desktop"))
          throw new Error("所选任务已不可用。")
        if (canRetarget && (destination.state === "completed" || destination.deletionPending ||
            destination.deletionCommitted || destination.userControl?.settling ||
            (destination.conversation && destination.conversation.state !== "bound")))
          throw new Error("所选任务暂时无法接收消息，请选择其他位置。")
        if (canRetarget && client.works.validateSkillWorkspace) {
          if (!mounted.current || queue.getQueuedMessage(draft.id) !== draft) return
          await client.works.validateSkillWorkspace(bot.id, {
            kind: "work", workId: destination.id, threadId: destination.threadId,
            ...(projectMainThreadId ? { projectMainThreadId } : {})
          })
        }
        if (!mounted.current || queue.getQueuedMessage(draft.id) !== draft) return
        canRetarget = false
        await new BotDraftSender(botWorkClient(client, destination), bot.id, queue, setError,
          () => {}, Date.now, { botId: bot.id, workId: destination.id }, threadId, undefined, projectMainThreadId).send(draft, validateSkill, client)
        if (mounted.current && !queue.getQueuedMessage(draft.id) && isNavigationCurrent?.() !== false)
          onOpenWork(destination.id)
        return
      }
      if (!mounted.current || queue.getQueuedMessage(draft.id) !== draft) return
      setError(null)
      const { message, inputFileIds, explicitSkill, mentions, attachmentSubmission } = getQueuedBotWorkCreationInput(draft)
      if (message.length > 30_000) throw new Error("新任务的交办正文不能超过 30000 字符。")
      const workspace: BotWorkWorkspaceRequest | undefined = "projectId" in target
        ? { kind: "project", projectId: target.projectId }
        : target.path ? { kind: "directory", path: target.path } : undefined
      if (projectId && (workspace?.kind !== "project" || workspace.projectId !== projectId))
        throw new Error("请在当前项目中交办技能任务。")
      // Read-only check before recording a possible send. Creation still revalidates the target.
      if (canRetarget && workspace && !projectId && client.works.validateSkillWorkspace) {
        await client.works.validateSkillWorkspace(bot.id, workspace)
        if (!mounted.current || queue.getQueuedMessage(draft.id) !== draft) return
      }
      // An uncertain creation must reach the Host's original receipt lookup
      // before checking current settings. Only a fresh creation is checked here.
      if (canRetarget && explicitSkill && !await validateSkill(explicitSkill)) return
      if (!mounted.current || queue.getQueuedMessage(draft.id) !== draft) return
      if (canRetarget && draft.botReplyTo?.role === "user") {
        try {
          await assertCurrentBotUserQuote(draft, bot.id, client, projectMainThreadId)
        } catch (cause) {
          if (mounted.current && queue.getQueuedMessage(draft.id) === draft)
            setError(botErrorMessage(cause))
          return
        }
        if (!mounted.current || queue.getQueuedMessage(draft.id) !== draft) return
      }
      canRetarget = false
      let persistenceError: string | null = "未能保存待发送草稿。"
      queue.updateQueuedMessage(draft.id, { handoffRequestedAt: draft.handoffRequestedAt ?? new Date() },
        cause => { persistenceError = cause })
      if (persistenceError) throw new Error(persistenceError)
      const committed = queue.getQueuedMessage(draft.id)
      if (!committed) return
      const result = await client.works.create({
        botId: bot.id, operationId: draft.id, title: target.title, goal: message, inputFileIds, explicitSkill,
        ...(projectMainThreadId ? { projectMainThreadId } : {}),
        ...(attachmentSubmission ? { attachmentSubmission } : {}),
        ...(mentions?.length ? { mentions } : {}),
        ...(workspace ? { workspace } : {})
      })
      if (result.work.botId !== bot.id || result.task.workId !== result.work.id ||
        (projectId && (result.work.parentThreadId !== threadId || result.work.spaceId !== projectSpaceId)) ||
        result.task.origin.kind !== "user" || result.task.origin.explicitSkill?.name !== explicitSkill?.name ||
        result.task.origin.explicitSkill?.path !== explicitSkill?.path ||
        (workspace?.kind === "project" && (result.work.workspace?.kind !== "project" ||
          result.work.workspace.projectId !== workspace.projectId)))
        throw new Error("任务回执与原技能草稿不一致，请核对后重试。")
      if (queue.getQueuedMessage(draft.id) === committed)
        queue.deleteQueuedMessage(draft.id, cause => { if (cause && mounted.current) setError(cause) })
      if (mounted.current && isNavigationCurrent?.() !== false) onOpenWork(result.work.id)
    } catch (cause) {
      const message = botErrorMessage(cause)
      if (canRetarget && queue.getQueuedMessage(draft.id) === draft) {
        queue.updateQueuedMessage(draft.id, { botSkillTarget: undefined }, error => {
          if (!mounted.current) return
          const current = queue.getQueuedMessage(draft.id)
          if (!error && current) {
            setSkillDraft(previous => previous ?? { draft: current, error: message, retry: target })
          } else {
            setError(error ?? message)
          }
        })
      } else if (mounted.current) {
        setError(`${message} 原草稿已保留。`)
      }
    } finally {
      sender.sending.delete(draft.id)
      if (mounted.current) setSendingRevision(value => value + 1)
    }
  }, [bot.id, threadId, projectId, projectMainThreadId, projectSpaceId, captureWorkNavigation, client, onOpenWork, queue, sender, validateSkill])
  const submitDraft = useCallback<NonNullable<ManagedChatTurn["submitDraft"]>>(
    async (draft) => {
      const { blocked } = currentWork.current
      if (blocked) {
        // A lost acknowledgement can still be recovered while details are
        // read-only. Reconciliation never dispatches the retained draft.
        if (draft.handoffRequestedAt) {
          await sender.reconcile([draft])
          if (!queue.getQueuedMessage(draft.id)) return
        }
        throw new Error(blocked)
      }
      const validationError = validateBotDraft(draft)
      if (validationError) throw new Error(validationError)
      if (!draft.botExplicitSkill && draft.skillBlock?.trim() && client.hostId === "local") {
        try {
          const restored = await sender.restoreLegacySkill(draft)
          if (!restored || !mounted.current) return
          draft = restored
        } catch (cause) {
          if (mounted.current) setError(botErrorMessage(cause))
          return
        }
      }
      if (draft.botExplicitSkill && !work && (workDirectory || projectId) && client.hostId === "local") {
        // Only previously targeted drafts need the target-specific recovery path.
        if (draft.botSkillTarget) return dispatchSkill(draft)
      }
      return sender.send(draft, client.hostId === "local" ? validateSkill : undefined, client)
    },
    [sender, work, workDirectory, projectId, client, dispatchSkill, validateSkill]
  )
  const chooseSkillTarget = (target: NonNullable<QueuedMessage["botSkillTarget"]>) => {
    if (!skillDraft) return
    const current = queue.getQueuedMessage(skillDraft.draft.id)
    if (current !== skillDraft.draft || current.botSkillTarget || current.handoffRequestedAt || current.botHandoffTarget) {
      setSkillDraft(null)
      return
    }
    queue.updateQueuedMessage(current.id, { botSkillTarget: target }, cause => {
      if (cause) {
        setError(cause)
        return
      }
      const committed = queue.getQueuedMessage(current.id)
      if (!committed) return
      setSkillDraft(null)
      setError(null)
      void dispatchSkill(committed)
    })
  }
  useEffect(() => {
    sender.stopPreparing()
    return () => sender.stopPreparing()
  }, [sender, userOwnsComposer])
  const reconcileDrafts = useCallback<NonNullable<ManagedChatTurn["reconcileDrafts"]>>(
    (drafts) => sender.reconcile(drafts),
    [sender]
  )
  const workId = work?.id
  const workDraftRef = workComposerDraftRef(client.hostId, bot.id, work)
  const draftThreadToken = workDraftRef?.incarnation.token
  const draftThreadCreatedAt = workDraftRef?.incarnation.legacyCreatedAt
  useEffect(() => {
    let disposed = false
    let unbindDraft: (() => void) | undefined
    setReady(false)
    const opened = projectId ? Promise.resolve(undefined) : client.open(bot.id)
    void opened
      .then(async (receipt) => {
        if (disposed) return
        const summary = receipt?.threadSummary
        // Older hosts do not include a summary. A changed incarnation also needs an authoritative refresh.
        const directory = useAppStore.getState()
        if (client.hostId !== "local" || summary?.thread_id !== threadId || !directory.adoptThreadSummary(summary))
          await directory.loadThreads()
        if (!disposed && work?.conversation?.state === "bound" && client.hostId === "local") {
          await ensureBotWorkThreadSummary(threadId, () => !disposed)
        }
        if (!disposed) {
          unbindDraft = bindBotConversationDraft(
            threadContext,
            client.hostId,
            bot.id,
            threadId,
            (message) => {
              if (!disposed) {
                savedDraftError.current = message
                setDraftStorageError(message)
              }
            },
            projectId ? projectBotDraftId(threadId) : workId,
            draftThreadCreatedAt === undefined ? undefined : {
              kind: "local_thread", threadId,
              incarnation: { token: draftThreadToken ?? null, legacyCreatedAt: draftThreadCreatedAt }
            }
          )
          setReady(true)
        }
      })
      .catch((cause) => {
        if (!disposed) setError(botErrorMessage(cause))
      })
    return () => {
      disposed = true
      unbindDraft?.()
    }
  }, [bot.id, threadId, bot.modelRef, client, projectId, threadContext, workId, draftThreadToken, draftThreadCreatedAt])
  const refreshWorks = workDirectory?.refresh
  useEffect(() => {
    if (!ready || !settingsWorkId || hasBoundWorkSettings) return
    const { work: target } = currentWork.current
    if (!target || target.id !== settingsWorkId || target.threadId !== threadId) return
    let disposed = false
    const isCurrent = () => {
      const { work: latest, blocked } = currentWork.current
      return !disposed && latest?.id === settingsWorkId && latest.threadId === threadId && !blocked
    }
    setWorkSettingsError(null)
    void (async () => {
      // Native work already owns this thread. Bind it through the existing
      // workbench entrance only after takeover, without navigating or remounting.
      const bound = target.conversation?.state === "bound" ? target :
        await client.conversations?.expose(bot.id, settingsWorkId)
      if (!isCurrent()) return
      if (!bound || bound.id !== settingsWorkId || bound.botId !== bot.id ||
          bound.threadId !== threadId || bound.conversation?.state !== "bound")
        throw new Error("原任务关联不可用，无法加载设置。")
      await ensureBotWorkThreadSummary(threadId, isCurrent, thread => matchesBoundBotWorkThreadSummary(thread, bound))
      if (isCurrent() && target.conversation?.state !== "bound") await refreshWorks?.()
    })().catch(cause => {
      if (isCurrent()) setWorkSettingsError(botErrorMessage(cause, "无法加载任务设置。"))
    })
    return () => { disposed = true }
  }, [ready, settingsWorkId, hasBoundWorkSettings, workSettingsRetry, client, bot.id, threadId, refreshWorks])
  // Private review and publication use the main thread's lease, while their
  // controls belong to the originating work card.
  const conversationTasks = workId ? tasks : tasks.filter(task =>
    task.origin.kind !== "work_result" || !task.origin.review)
  const running = conversationTasks.find(active)
  const drafts = useThreadStateSelector(threadId, state => state.queuedMessages)
  // Pending attachment drafts already have a queue row with receipt-aware withdrawal.
  const queued = conversationTasks.filter(task => task.state === "queued" &&
    !(task.origin.kind === "user" && task.origin.imageAdmission === "pending" &&
      drafts?.some(draft => draft.id === task.requestId && draft.botInputFileIds?.length)))
  const visualAdmissions = useMemo(
    () => botVisualAdmissions(tasks, threadId, sender.visualAdmissions, sender.sending),
    [sender, sendingRevision, tasks, threadId]
  )
  const submit = useCallback<ManagedChatTurn["submit"]>(
    async (input, options) => {
      const messages = input?.messages
      const message = Array.isArray(messages) && messages.length === 1 ? messages[0]?.content : null
      if (typeof message !== "string" || !message.trim() || options?.command) {
        setError("此请求不能作为 Bot 消息发送，请从当前审批卡片操作。")
        return
      }
      const { blocked } = currentWork.current
      if (blocked) throw new Error(blocked)
      const visibleId = options?.config?.configurable?.hook_turn_id
      const requestId = typeof visibleId === "string" ? visibleId : crypto.randomUUID()
      setError(null)
      try {
        await sendMessage({ botId: bot.id, requestId, message })
      } catch (cause) {
        setError(botErrorMessage(cause))
        throw cause
      }
    },
    [bot.id, sendMessage]
  )
  const cancelConversation = useCallback(async () => {
    sender.stopPreparing()
    await client.stopConversation(bot.id, undefined, workId, workId ? undefined : "background")
  }, [sender, client, bot.id, workId])
  const cancel = useCallback(async () => {
    if (running) {
      sender.stopPreparing()
      await client.cancel(running.id)
      return
    }
    if (!projectId && hasBackgroundActivity) {
      try {
        await client.stopConversation(bot.id, undefined, workId, "background")
      } catch (cause) {
        toast.error(botErrorMessage(cause, "停止后台活动失败，请重试"))
      }
      return
    }
    if (workId) return cancelConversation()
    throw new Error("任务状态已变化，请根据当前状态重试")
  }, [sender, client, bot.id, workId, running, hasBackgroundActivity, cancelConversation, projectId])
  const readAttachmentImages = useCallback(async (inputId: string, query: import("../../../../shared/attachment-preview").PreviewPixels) =>
    await client.previewFigures?.({ kind: "draft", botId: bot.id, inputId, projectMainThreadId }, query) ?? [], [bot.id, client, projectMainThreadId])
  const preflightAttachments = useCallback<NonNullable<ManagedChatTurn["preflightAttachments"]>>(
    (files, userText, allowTextOnly, displayOnly) => client.preflightAttachments({
      botId: bot.id, workId, projectMainThreadId, inputIds: files.flatMap(file => file.botInputId ? [file.botInputId] : []),
      userText, allowTextOnly, ...(displayOnly ? { displayOnly } : {}), ...botDraftExcerpts(files)
    }), [client, bot.id, workId, projectMainThreadId])
  const inspectWorkspaceMention = useCallback((fileId: string, maxChars: number, existingBytes: number) =>
    client.inspectWorkspaceMention!(bot.id, threadId, fileId, maxChars, undefined, existingBytes), [client, bot.id, threadId])
  const backgroundStopLabel = !projectId && !running && hasBackgroundActivity
    ? backgroundBusy ? "停止后台活动" : "停止协作"
    : undefined
  const managedTurn = useMemo<ManagedChatTurn>(
    () => ({
      independentWork: Boolean(work),
      activeWorkRequestId: work && running?.state === "running" ? running.requestId : undefined,
      ...(!work ? { controlFocusRequest } : {}),
      ...(workReference ? {
        workReference,
        composerHeader: <WorkReferenceChip reference={workReference} onClear={() => {
          queue.setDraftBotWorkReference(null)
          setControlFocusRequest(previous => ({ id: (previous?.id ?? 0) + 1, target: "composer" }))
        }} />
      } : {}),
      templateSkills: templateCatalog,
      allowedSkillNames: bot.allowedSkillNames,
      manualCompactionWorkId: client.hostId === "local" && work && work.botId === bot.id &&
        !bot.archived && !bot.deleting && canCompactBotWork(work) ? work.id : undefined,
      ownerConversation: work?.conversation?.state === "bound" && (!userOwnsComposer || hasBoundWorkSettings),
      inChatMode,
      ...(work && !work.source && work.boardStatus !== "cancelled" ? {
        composerHeader: work.userControl && <BotWorkControl key={work.id} bot={bot} work={work} client={client} onOpenBot={inChatMode ? onOpenBot : undefined}
          beforeChange={() => sender.stopPreparing()}
          onControlChanged={() => setControlFocusRequest(previous => ({
            id: (previous?.id ?? 0) + 1, target: "composer"
          }))} />,
        controlFocusRequest,
        composerReadOnlyReason: blocked,
        userOwnsComposer,
        controlColor: work.userControl ? botWorkControlColor(bot.color) : undefined
      } : {}),
      ...(!work ? {
            mentionOptions: {
              bots: bots.filter(
                (peer) =>
                  peer.hostId === bot.hostId &&
                  peer.id !== bot.id &&
                  !peer.archived &&
                  !peer.deleting
              ),
              groups: mentionGroups
            }
          }
        : work.source && work.source.transport !== "im"
          ? { textOnlyReason: "模拟渠道仅支持文字和同受众工作，不支持附件、技能或本机资源。" }
          : { mentionOptions: { filesOnly: true, bots: [], groups: [] } }),
      submit,
      submitDraft,
      preflightAttachments,
      attachmentRecipient: { id: bot.id, modelRef: bot.modelRef },
      chooseSkillTarget: !directGroup && !work && (workDirectory || projectId) && client.hostId === "local" ? draft => {
        if (draft.botExplicitSkill && !draft.botSkillTarget && !draft.handoffRequestedAt && !draft.botHandoffTarget && queue.getQueuedMessage(draft.id) === draft) setSkillDraft({ draft })
      } : undefined,
      discardDraft: (draft) => { void sender.discard(draft, visualAdmissions.get(draft.id) === "queued") },
      validateDraft: draft => currentWork.current.blocked ?? validateBotDraft(draft),
      reconcileDrafts,
      activeAttachmentDraftId: running?.origin.kind === "user" ? running.requestId : undefined,
      sendingDraftIds: new Set([...sender.sending, ...Array.from(visualAdmissions).flatMap(([id, state]) =>
        state === "admitting" ? [id] : [])]),
      queuedVisualDraftIds: new Set(Array.from(visualAdmissions).flatMap(([id, state]) =>
        state === "queued" ? [id] : [])),
      maxPendingDrafts: BOT_REQUEST_RECEIPT_LIMIT,
      draftReceiptRevision: `${sendingRevision}:${workId ? 0 : workRevision}:` + tasks.map(task => {
        const admission = task.origin.kind === "user" ? task.origin.imageAdmission ?? "" : ""
        return `${task.id}:${task.updatedAt}:${task.state}:${admission}`
      }).join("|"),
      ...(client.hostId === "local" && !work?.source ? {
        fileJobScope: { kind: "bot" as const, botId: bot.id, threadId, ...(work ? { workId: work.id } : {}) },
        fileDraftSaveError: () => savedDraftError.current
      } : {}),
      attachFiles: (maxFiles, maxChars) => client.attachFiles(bot.id, maxFiles, maxChars, undefined, undefined, projectMainThreadId),
      attachFileBytes: (files, maxChars) => client.attachFileBytes(bot.id, files, maxChars, undefined, undefined, projectMainThreadId),
      ...(client.previewFigures ? { readAttachmentImages } : {}),
      ...(client.hostId === "local" && !work?.source && client.inspectWorkspaceMention ? {
        inspectWorkspaceMention
      } : {}),
      ...(client.hostId === "local" && !work?.source && client.attachWorkspaceFile ? {
        attachWorkspaceFile: (fileId: string, maxChars: number) =>
          client.attachWorkspaceFile!(bot.id, threadId, fileId, maxChars)
      } : {}),
      cancel,
      ...(work?.conversation?.state === "bound" ? {} : { configureModel: onConfigureModel }),
      busy: Boolean(running),
      stopLabel: backgroundStopLabel,
      busySubmitLabel: "发送消息",
      canReplyToQuestionsInComposer: Boolean(running && botTaskAcceptsUserInput(running)),
      placeholder: completedChat ? "追问或补充要求，任务仍为「已完成」"
        : work || workReference ? "询问进展，或补充要求…" : `给 ${bot.name} 发消息…`
    }),
    [
      submit,
      submitDraft,
      bots,
      mentionGroups,
      work,
      blocked,
      completedChat,
      bot.hostId,
      preflightAttachments,
      inspectWorkspaceMention,
      bot.allowedSkillNames,
      templateCatalog,
      bot.modelRef,
      reconcileDrafts,
      work?.source,
      work?.conversation?.state,
      userOwnsComposer,
      hasBoundWorkSettings,
      sender,
      sendingRevision,
      workRevision,
      workReference,
      queue,
      controlFocusRequest,
      tasks,
      visualAdmissions,
      readAttachmentImages,
      cancel,
      running,
      backgroundStopLabel,
      bot.id,
      bot.name,
      bot.color,
      bot.shape,
      bot.archived,
      bot.deleting,
      threadId,
      client,
      projectId,
      projectMainThreadId,
      directGroup,
      workDirectory,
      onConfigureModel,
      onOpenBot,
      inChatMode
    ]
  )
  const skillTarget = skillDraft?.draft.botExplicitSkill && !directGroup ? {
    defaultTitle: botWorkTitle(skillDraft.draft.text || skillDraft.draft.botExplicitSkill.name),
    skill: skillDraft.draft.botExplicitSkill.name,
    error: skillDraft.error, retry: skillDraft.retry, close: () => setSkillDraft(null), choose: chooseSkillTarget
  } : null
  const workReactionsReadOnly = Boolean(work && !canReactToBotWork(work))
  if (!ready)
    return (
      <div className="bot-empty">
        {error ? <p role="alert">{error}</p> : <Loader2 className="size-5 animate-spin" />}
      </div>
    )
  return (
    <>
      {ordinaryGroup && destination && <BotGroupPublicationNotice key={destination.id} client={client} group={destination} />}
      {!projectId && !work && <BotContextBanner bot={bot} sync={!channelHint && botChannelPolicy(destination?.publicationMode).conversation} />}
      {work?.resultPublicationId && <BotShareWorkResult key={work.resultPublicationId} client={client} work={work} groups={imGroups} />}
      {skillTarget && (projectConversation
        ? <ProjectBotSkillTargetDialog key={skillDraft?.draft.id} {...skillTarget} client={client} botId={bot.id}
            project={projectConversation} revision={workRevision} />
        : workDirectory && <BotSkillTargetDialog key={skillDraft?.draft.id} {...skillTarget} directory={workDirectory} />)}
      {draftStorageError && (
        <div role="alert" className="bot-notice">
          {draftStorageError}
        </div>
      )}
      {settingsWorkId && !hasBoundWorkSettings && workSettingsError && (
        <div role="alert" className="bot-notice">
          <CircleAlert size={15} />
          <span>{workSettingsError}</span>
          <button type="button" onClick={() => setWorkSettingsRetry(value => value + 1)}>重试任务设置</button>
        </div>
      )}
      {error && (
        <div role="alert" className="bot-notice">
          <CircleAlert size={15} />
          <span>{error}</span>
          <button aria-label="关闭提示" onClick={() => setError(null)}>
            <X size={14} />
          </button>
        </div>
      )}
      {projectId && collaborationPending && !groupExecution && !running && !backgroundBusy && (
        <div className="bot-queue" role="status">协作任务仍在进行</div>
      )}
      <BotMessageReactionsProvider
        client={client}
        target={projectId ? { kind: "project", botId: bot.id, projectId, threadId }
          : { kind: "bot", botId: bot.id, ...(work ? { workId: work.id } : {}) }}
        messageIds={reactionIds}
        enabled={reactionsEnabled}
        readOnly={workReactionsReadOnly}
        refreshKey={`${running?.id ?? ""}:${running?.state ?? "idle"}:${workReactionsReadOnly}`}
      >
        <BotConversationTools
          publicationGroups={imGroups}
          publicationWorkId={work?.id}
          client={client}
          botId={bot.id}
          conversationThreadId={threadId}
          projectMainThreadId={projectConversation?.threadId}
          desktopWorkId={work && !work.source && work.audienceKey === "desktop" ? work.id : undefined}
          workRevision={workRevision}
          onOpenWork={onOpenWorkConversation ?? onOpenWork}
          onPreviewWork={onPreviewWork}
          scheduleAudience={projectConversation ? `space:${projectConversation.spaceId}` : work?.audienceKey}
          projectOwnerThreadId={work?.spaceId && work.audienceKey === `space:${work.spaceId}` ? work.parentThreadId : projectMainThreadId}
          schedulesReadOnly={schedulesReadOnly}
          allowReplies={!directGroup || !!imComposer}
          imComposer={imComposer}
          speakerGroup={speakerGroup}
          onOpenBot={onOpenBot}
          onOpenGroup={onOpenGroup}
          groups={mentionGroups}
          tasks={tasks}
          bots={bots}
          schedules={schedules}
        >
          <ChatContainer
            threadId={threadId}
            surface="bot"
            allowUserInputInReadOnly={directGroup}
            managedTurn={directGroup ? { ...managedTurn, composerReadOnlyReason: "通过群消息输入框发送",
              composerHeader: imComposer
                ? <ImGroupComposer key={JSON.stringify([imComposer.conversation.id, imComposer.conversation.bindingVersion, imComposer.intent])}
                    client={client} botName={bot.name} execution={groupExecution} channelHint={channelHint}
                    onClearRecipients={projectMention.active ? projectMention.cancel : undefined} {...imComposer} />
                : <p className="bot-context-note">群聊连接已断开，请在{channelHint ? "消息渠道" : "招乎接入"}中查看连接。</p> } : projectMention.action
                ? { ...managedTurn, composerAction: projectMention.action } : managedTurn}
            composerNotice={<>
              {!directGroup && !work && !readOnlyReason && channelHint && bot.threadContext?.mode !== "reuse_bot_thread" &&
                <button type="button" className="bot-channel-reach" onClick={channelHint.onOpen} aria-haspopup="dialog"
                  title={`${channelHint.label} · 查看消息渠道`}>
                  <span className="truncate">{channelHint.label}</span><ChevronDown size={13} />
                </button>}
              {!projectId && !work && bot.threadContext?.mode === "reuse_bot_thread" && <div className="bot-context-note">要继续私聊，请在消息渠道中解除本群接入。</div>}
              {queued.length > 0 && (
                <div className="bot-queue bot-composer-queue" role="status" aria-live="polite">
                  <span>
                    {queued.length} 条{running ? "补充待接收" : "待办"}
                  </span>
                  <span className="truncate" title={botTaskPreview(queued[0])}>
                    {botTaskPreview(queued[0])}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void client
                        .cancel(queued[0].id)
                        .catch((cause) => toast.error(botErrorMessage(cause)))
                    }
                  >
                    撤回
                  </button>
                </div>
              )}
            </>}
            readOnlyReason={readOnlyReason}
          />
        </BotConversationTools>
      </BotMessageReactionsProvider>
      <BotMessageFilePreview projectMainThreadId={work?.spaceId ? work.parentThreadId : projectMainThreadId}
        projectWorkId={work?.spaceId ? work.id : undefined}
        botId={bot.id} threadId={threadId} name={bot.name} client={client} />
    </>
  )
}
