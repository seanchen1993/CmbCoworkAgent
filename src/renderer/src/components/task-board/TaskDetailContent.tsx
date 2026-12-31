import { featureStartBlockedReason } from "../../../../shared/bots/feature"
import "../bots/bots.css"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  GitCommitHorizontal,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
  XCircle
} from "lucide-react"
import { BotMessageFilePreview } from "../bots/BotMessageFilePreview"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DialogTitle } from "@/components/ui/dialog"
import { MarkdownPreview } from "@/components/ui/MarkdownPreview/MarkdownPreview"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { AgentGitCommitDialog } from "@/components/chat/AgentGitCommitDialog"
import { Input } from "@/components/ui/input"
import { UserInputRequestDialog } from "@/components/chat/UserInputRequestDialog"
import { ManagedRunStartDialog } from "@/components/harness-board/ManagedRunStartDialog"
import { ManagedRunScheduleBadge } from "@/components/harness-board/ManagedRunScheduleBadge"
import { useManagedRunSchedule } from "@/lib/use-managed-run-schedule"
import { MANAGED_RUN_MODEL_OPTIONS, type ManagedRunModelSelection } from "../../../../shared/managed-run-model"
import { formatGmt8Timestamp } from "../../../../shared/gmt8-time"
import { BizRetryDecisionCard } from "@/components/harness-board/BizRetryNotice"
import { refreshAppNotifications } from "@/lib/harness-notifications"
import { cn } from "@/lib/utils"
import type { UserInputResponse } from "@/types"
import { botErrorMessage } from "@/lib/bot-error-message"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import type { BotClient } from "../../../../shared/bots/contracts"
import {
  botWorkBrowserScope,
  DEFAULT_FEATURE_GOAL,
  type BoardBotProfile,
  type BotBoardTimeline,
  type BotBoardControlFeatureInput,
  type BotBoardFeatureStartOption,
  type BotBoardWorkItem,
  type BotWorkBoardStatus,
  type BotWorkFeatureAttention
} from "../../../../shared/bots/work"
import { BotBrowserHelpCard } from "../bots/BotBrowserHelpCard"
import { BotBrowserPanel } from "../bots/BotBrowserPanel"
import { boardRuntimeLabel, boardProgress } from "@/lib/bot/work-status"
import { boardStatusTargets, BOARD_LABELS, formatBoardTime, hasUnfinishedBoardExecution } from "./board-format"
import {
  answerBoardQuestion,
  boardOperation,
  boardMoveAction,
  type BoardMovePrompt,
  NEW_FEATURE_SESSION_TARGET,
  isFeatureBoardWork,
  mergeFeatureSnapshot,
  openBoardExecution,
  readBoardQuestion,
  resolveFeatureTarget,
  resolveFeatureOpenThreadId,
  type OpenWorkThread
} from "./board-actions"
import { useBoardRead, useProjectBotConfig } from "./use-task-board"
import { TaskCommentTimeline, TaskDeliveryFiles, TaskStickyComposer } from "./TaskProgressComments"
import { decideFeatureHumanGate, FeatureStatusLine, openBoardFeature, TaskFeatureSection } from "./TaskFeatureSection"
import { InboxTaskPreview } from "./InboxTaskPreview"
import { TaskWakeupSection } from "./TaskWakeupSection"

function useBoardCommentHistory(client: BotClient, work: BotBoardWorkItem) {
  const id = work.id
  const scope = useMemo(() => ({ client, id }), [client, id])
  const [pages, setPages] = useState(1)
  const cache = useRef<{ scope: typeof scope; page: BotBoardTimeline & { pages: number } } | null>(null)
  const read = useCallback(async (signal: AbortSignal) => {
    const board = client.board!
    const previous = cache.current?.scope === scope ? cache.current.page : undefined
    // Prepending needs only the next cursor. On live refresh, reuse the
    // immutable prefix if the newest page still overlaps the loaded events.
    const more = previous && previous.pages < pages
    let page = more ? previous : { ...await board.timeline(id), pages: 1 }
    if (!more && previous && pages > 1 && page.beforeId) {
      const overlap = previous.items.findIndex(item => item.id === page.items[0]?.id)
      if (overlap >= 0) page = { ...previous, commentCount: page.commentCount, hasResultComment: page.hasResultComment,
        items: [...previous.items.slice(0, overlap), ...page.items] }
    }
    while (!signal.aborted && page.pages < pages && page.beforeId) {
      const older = await board.timeline(id, page.beforeId)
      page = { ...page, beforeId: older.beforeId, items: [...older.items, ...page.items], pages: page.pages + 1 }
    }
    if (!signal.aborted) cache.current = { scope, page }
    return page
  }, [client, id, pages, scope])
  const history = useBoardRead(client, !isFeatureBoardWork(work) && client.board ? read : null,
    "无法读取任务进展。", scope)
  return { ...history, loadingMore: !!history.value?.beforeId && history.value.pages < pages,
    loadMore: () => setPages(count => count + 1) }
}

export type TaskDetailTab = "overview" | "discussion" | "schedule" | "browser"

const STATUS_BADGE_STYLES: Record<BotWorkBoardStatus, string> = {
  todo: "bg-muted text-muted-foreground border-transparent",
  in_progress: "bg-status-info/12 text-status-info border-status-info/25",
  in_review: "bg-primary/12 text-primary border-primary/25",
  blocked: "bg-status-warning/15 text-status-warning border-status-warning/30",
  done: "bg-status-nominal/12 text-status-nominal border-status-nominal/25",
  cancelled: "bg-muted/80 text-muted-foreground border-transparent"
}

function TaskMarkdownBlock({
  title,
  rawText,
  warning
}: {
  title: string
  rawText: string
  warning?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const body = splitBotInlineReasoning(rawText).body
  if (!body.trim()) return null
  const lines = body.split("\n")
  const long = body.length > 800 || lines.length > 12
  const content = long && !expanded ? `${lines.slice(0, 12).join("\n").slice(0, 800)}\n\n…` : body
  return (
    <section className="space-y-2 rounded-xl border border-border/80 bg-card p-3.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
        {long && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs text-muted-foreground"
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}
          >
            {expanded ? "收起" : "展开全文"}
          </Button>
        )}
      </div>
      {warning && <p className="text-xs text-status-warning">{warning}</p>}
      <MarkdownPreview
        content={content}
        showHeader={false}
        showModeToggle={false}
        botDelivery
        className="[&_.markdown-preview]:p-0 text-sm"
      />
    </section>
  )
}

function TaskGoal({ goal }: { goal: string }) {
  const text = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(() => goal.length > 64 || goal.split("\n", 3).length > 2)

  useLayoutEffect(() => {
    const node = text.current
    if (!node || expanded) return
    const measure = () => setOverflows(node.scrollHeight > node.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [goal, expanded])

  return (
    <>
      <p ref={text} className={cn("mt-1 whitespace-pre-wrap break-words text-sm text-foreground/90", !expanded && "line-clamp-2")}>
        {goal}
      </p>
      {overflows && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          className="mt-1 font-medium hover:text-foreground">
          {expanded ? "收起" : "展开"}
        </button>
      )}
    </>
  )
}

type TaskTextField = "title" | "goal"

export interface TaskDetailContentProps {
  client: BotClient
  bot?: BoardBotProfile
  work: BotBoardWorkItem
  projectName?: string
  initialTab?: TaskDetailTab
  initialPrompt?: BoardMovePrompt
  readEventId?: number
  inbox?: { onOpenDetails(): void; drawerOpen: boolean }
  inDialog?: boolean
  closeButton?: ReactNode
  onOpenWorkThread: OpenWorkThread
  onMetaSave?(saving: Promise<boolean>): void
  onChanged(): void
  onResolved?(): void
  onDeleted?(): void
}

export function TaskDetailContent({
  client,
  bot,
  work: currentWork,
  projectName,
  initialTab = "overview",
  initialPrompt,
  readEventId,
  inbox,
  inDialog = false,
  closeButton,
  onOpenWorkThread,
  onMetaSave,
  onChanged,
  onResolved,
  onDeleted
}: TaskDetailContentProps) {
  const [activeTab, setActiveTab] = useState<TaskDetailTab>(initialTab)
  const goalInput = useRef<HTMLTextAreaElement>(null)
  const [drafts, setDrafts] = useState<Partial<Record<TaskTextField, string>>>({})
  const [savedWork, setSavedWork] = useState<BotBoardWorkItem>()
  // Use the returned version immediately when switching fields before the board refreshes.
  const work = savedWork && savedWork.version > currentWork.version ? savedWork : currentWork
  const [menuOpen, setMenuOpen] = useState(false)
  const [featureStartMenuOpen, setFeatureStartMenuOpen] = useState(false)
  const [featureModel, setFeatureModel] = useState<ManagedRunModelSelection>("default")
  const [settingsWorkspace, setSettingsWorkspace] = useState<string>()
  const [selectedFeatureThreadId, setSelectedFeatureThreadId] = useState<string | null>(null)
  const [statusOpen, setStatusOpen] = useState(false)
  const [confirmFinish, setConfirmFinish] = useState(initialPrompt === "finish")
  const [blockReason, setBlockReason] = useState<string | null>(initialPrompt === "block" ? "" : null)
  const [confirmCancel, setConfirmCancel] = useState(initialPrompt === "cancel")
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [revisionMode, setRevisionMode] = useState(initialPrompt === "revise")
  const [blockedQuestionMode, setBlockedQuestionMode] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [answering, setAnswering] = useState(false)
  const [answeredRequestId, setAnsweredRequestId] = useState<string>()
  const [questionSendError, setQuestionSendError] = useState<{ requestId: string; message: string }>()
  const [approvalDetailOpen, setApprovalDetailOpen] = useState(false)
  const [gitCommitDialogRequestId, setGitCommitDialogRequestId] = useState<string | null>(null)
  const [humanGateBusy, setHumanGateBusy] = useState<"approve" | "reject" | null>(null)
  const commentInput = useRef<HTMLTextAreaElement>(null)

  const board = client.board
  const [initialUnread] = useState(currentWork.unreadEventId)
  const through = inDialog ? initialUnread : readEventId
  useEffect(() => {
    if (!through || through !== currentWork.unreadEventId || !board) return
    void board.markRead(currentWork.id, through).catch(cause => setError(botErrorMessage(cause, "无法标为已读。")))
  }, [board, currentWork.id, currentWork.unreadEventId, through])
  const status = work.boardStatus
  const targets = boardStatusTargets(work)
  const runtime = boardRuntimeLabel(work)
  const progress = boardProgress(work)
  const isFeatureCard = isFeatureBoardWork(work)
  const canEditGoal = status === "todo" || (isFeatureCard && status === "in_progress")
  const editFeatureGoal = isFeatureCard && canEditGoal && board && drafts.goal !== undefined
  const canEditTitle = !isFeatureCard && status !== "cancelled"
  const { value: projectConfig } = useProjectBotConfig(
    client,
    isFeatureCard || inbox ? undefined : (work.projectId ?? undefined)
  )
  const spaceImConfigured = Boolean(
    work.projectId && projectConfig?.imChannels?.some(channel => channel.syncEnabled && channel.state === "active")
  )
  const showZhaohuSync = Boolean(board && spaceImConfigured)
  const showBrowserTab = Boolean(
    !inbox &&
    !isFeatureCard &&
    work.threadInitialized &&
    status !== "done" &&
    status !== "cancelled" &&
    (!work.source || work.source.transport === "im") &&
    typeof client.browserPreview === "function"
  )
  const effectiveTab = isFeatureCard ? null
    : activeTab === "overview" || (activeTab === "browser" && !showBrowserTab) ? "discussion" : activeTab
  const discussing = effectiveTab === "discussion"

  const { id: workId, botId } = work
  const browserScope = botWorkBrowserScope(workId, botId)
  const [browserPageCount, setBrowserPageCount] = useState<number>()
  useEffect(() => {
    if (!showBrowserTab) {
      setBrowserPageCount(undefined)
      return
    }
    let cancelled = false
    void client.browserPreview(browserScope, undefined, "status")
      .then(state => {
        if (!cancelled) setBrowserPageCount(state.pages.length || undefined)
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [client, browserScope, showBrowserTab, work.version, work.updatedAt, effectiveTab])
  const readFeatureDetail = useCallback(
    () => (board?.getFeatureDetail ? board.getFeatureDetail(workId) : Promise.resolve(null)),
    [board, workId]
  )
  const {
    value: featureDetail,
    error: featureDetailError,
    refresh: refreshFeatureDetail
  } = useBoardRead(
    client,
    isFeatureCard && board?.getFeatureDetail ? readFeatureDetail : null,
    "无法读取特性详情。"
  )
  const mergedFeatureSnapshot = mergeFeatureSnapshot(work, featureDetail)
  const featureSessions = mergedFeatureSnapshot?.sessions ?? []
  const managedRun = mergedFeatureSnapshot?.managedRun ?? null
  const isManagedRunning = managedRun?.status === "running"
  const runningFeatureSession = featureSessions.find(session => session.phase === "running")
  const sessionRunning = Boolean(runningFeatureSession || mergedFeatureSnapshot?.sessionRunning)
  const canSelectSession = status !== "cancelled" && mergedFeatureSnapshot?.featureStatus !== "archived"
  const reservation = useManagedRunSchedule(
    isFeatureCard && !inbox ? work.projectId ?? undefined : undefined, work.featureSlug ?? undefined
  )
  const canLaunchFeature = isFeatureCard && canSelectSession && !!mergedFeatureSnapshot &&
    !featureStartBlockedReason(mergedFeatureSnapshot, reservation.schedule) && !reservation.error
  const sessionsReady = !!mergedFeatureSnapshot?.sessions && !featureDetailError
  const launchDisabled = busy || reservation.loading || !sessionsReady || (status === "todo" ? !board : !board?.controlFeature)
  const featureTarget = resolveFeatureTarget(mergedFeatureSnapshot, selectedFeatureThreadId)

  const featureAttentions = mergedFeatureSnapshot?.attentions ?? []
  const featureQuestionAttention = featureAttentions.find(attention => attention.kind === "question")
  const featureApprovalAttention = featureAttentions.find(attention => attention.kind === "approval")
  const pendingHumanGate = featureAttentions.find(
    (attention): attention is BotWorkFeatureAttention & { notificationId: string } =>
      attention.kind === "human_gate" && Boolean(attention.notificationId)
  )
  const pendingBizRetry = featureAttentions.find(
    (attention): attention is BotWorkFeatureAttention & { notificationId: string } =>
      attention.kind === "biz_retry" && Boolean(attention.notificationId)
  )
  const failedFeatureAttention = featureAttentions.find(attention => attention.kind === "failed")

  const blocked = status === "blocked" ? work.blockedInfo : null
  const waitingForQuestion = blocked?.kind === "user_input" || Boolean(featureQuestionAttention)
  const blockedRequestId = blocked?.kind === "user_input" ? blocked.requestId : undefined
  const shouldReadQuestion = status === "blocked" || Boolean(featureQuestionAttention) || (!isFeatureCard && status === "in_progress")

  const readQuestion = useCallback(
    () => readBoardQuestion(client, workId, botId, blockedRequestId),
    [client, workId, botId, blockedRequestId]
  )
  const { value: pendingQuestion, error: questionReadError, refresh: refreshQuestion } = useBoardRead(
    client,
    shouldReadQuestion ? readQuestion : null,
    "无法读取待回答的问题。"
  )
  const question = !questionReadError && pendingQuestion?.request.requestId !== answeredRequestId
    ? pendingQuestion ?? null
    : null
  const sendError = questionSendError?.requestId === question?.request.requestId
    ? questionSendError?.message
    : undefined

  const { value: timeline, error: historyError, refresh: refreshHistory, loadMore, loadingMore } = useBoardCommentHistory(client, work)

  const answerQuestion = async (response: UserInputResponse) => {
    if (!question || answering || response.requestId !== question.request.requestId)
      throw new Error("问题已处理或已失效，请核对原任务。")
    setAnswering(true)
    setQuestionSendError(undefined)
    try {
      await answerBoardQuestion(client, work, question.taskId, response)
      setAnsweredRequestId(response.requestId)
      if (isFeatureCard) refreshFeatureDetail()
      onResolved?.()
    } finally {
      setAnswering(false)
      refreshQuestion()
    }
  }

  const pending = hasUnfinishedBoardExecution(work)
  const hasApproval = work.pendingApprovalRequestId != null || Boolean(featureApprovalAttention)
  const showApprovalCard = hasApproval && status !== "done" && status !== "cancelled"
  const readApproval = useCallback(
    () => (board?.pendingApproval ? board.pendingApproval(workId) : Promise.resolve(null)),
    [board, workId]
  )
  const {
    value: pendingApproval,
    error: approvalReadError,
    refresh: refreshApproval
  } = useBoardRead(
    client,
    showApprovalCard ? readApproval : null,
    "无法读取待审批操作。"
  )

  const showQuestionCard = Boolean(
    waitingForQuestion || question || featureQuestionAttention ||
    blocked?.kind === "browser" || blocked?.kind === "legacy_needs_user"
  )
  const showHumanGateCard = Boolean(pendingHumanGate)
  const showBizRetryCard = Boolean(pendingBizRetry)
  const showFailedFeatureCard = Boolean(isFeatureCard && failedFeatureAttention && status !== "done" && status !== "cancelled")
  const hasFocusedDecisionCard = showQuestionCard || showApprovalCard || showHumanGateCard || showBizRetryCard

  const runningOrBusy = pending || hasApproval
  const canDelete = !isFeatureCard && Boolean(board?.delete) &&
    (status === "todo" || (status === "in_progress" && !runningOrBusy) || status === "done" || status === "cancelled")
  const showDisabledDeleteHint = !isFeatureCard && status === "in_progress" && runningOrBusy
  const canCancel = !isFeatureCard && status !== "done" && status !== "cancelled"
  const showCheckNow = !isFeatureCard && status === "in_progress" && !runningOrBusy && !work.dispatchStopped &&
    (effectiveTab === "schedule" || work.nextWakeupAt != null || work.lastCheck?.status === "waiting_external")
  const resolvedProjectName = projectName ?? (work.workspace?.kind === "project" ? work.workspace.projectName : undefined)

  const handledAttentionKinds = new Set<BotWorkFeatureAttention["kind"]>()
  if (showQuestionCard) handledAttentionKinds.add("question")
  if (showApprovalCard) handledAttentionKinds.add("approval")
  if (showFailedFeatureCard) handledAttentionKinds.add("failed")
  const handledNotificationIds = new Set<string>()
  if (pendingHumanGate) handledNotificationIds.add(pendingHumanGate.notificationId)
  if (pendingBizRetry) handledNotificationIds.add(pendingBizRetry.notificationId)

  const run = async (action: () => Promise<unknown>, done?: () => void) => {
    if (busy) return false
    setBusy(true)
    setError("")
    try {
      await action()
      done?.()
      return true
    } catch (cause) {
      setError(botErrorMessage(cause, "操作未完成，请重试。"))
      return false
    } finally {
      onChanged()
      setBusy(false)
    }
  }

  const act = (action: "start" | "complete" | "acceptReview" | "cancel" | "reopen" | "checkNow") => {
    if (!board) return
    void run(() => board[action](boardOperation(work)), () => {
      setConfirmCancel(false)
      setConfirmFinish(false)
      setRevisionMode(false)
      if (isFeatureCard) refreshFeatureDetail()
      if (action === "acceptReview") onResolved?.()
    })
  }

  const refreshAfterFeatureAction = () => {
    setSelectedFeatureThreadId(null)
    refreshFeatureDetail()
  }

  const openFeatureSettings = () => {
    if (!work.projectId || !work.featureSlug) return
    setFeatureStartMenuOpen(false)
    void run(async () => {
      const detail = await window.api.harnessBoard.getRunDetail(work.projectId!, work.featureSlug!)
      setSettingsWorkspace(detail.run.resolvedSessionWorkspacePath ?? "")
    })
  }

  const controlFeature = async (
    input: Omit<BotBoardControlFeatureInput, "workId" | "operationId" | "expectedVersion">
  ) => {
    if (!board?.controlFeature) return false
    setFeatureStartMenuOpen(false)
    return run(
      () => board.controlFeature!({ ...boardOperation(work), ...input }),
      refreshAfterFeatureAction
    )
  }

  const startFeature = async (featureStart: BotBoardFeatureStartOption) => {
    if (!board || !canLaunchFeature || launchDisabled) return false
    setFeatureStartMenuOpen(false)
    if (status !== "todo") {
      const { mode, ...options } = featureStart
      return controlFeature({ action: mode, ...options })
    }
    return run(() => board.start({ ...boardOperation(work), featureStart }), refreshAfterFeatureAction)
  }

  const performDelete = () => {
    if (!board?.delete) return
    void run(
      () => board.delete(boardOperation(work)),
      () => {
        setConfirmDelete(false)
        onDeleted?.()
      }
    )
  }

  const decideApproval = (requestId: string, decision: "approve" | "reject") => {
    if (!board?.decideApproval) return
    void run(
      () => board.decideApproval!(work.id, requestId, decision),
      () => {
        setGitCommitDialogRequestId(null)
        refreshApproval()
        if (isFeatureCard) refreshFeatureDetail()
        onResolved?.()
      }
    )
  }

  const handleGitCommitDismiss = (emptySelectionError?: string) => {
    const requestId = pendingApproval?.requestId ?? gitCommitDialogRequestId
    setGitCommitDialogRequestId(null)
    if (emptySelectionError && requestId && board?.decideApproval) {
      void run(
        () => board.decideApproval!(work.id, requestId, "reject"),
        () => {
          setError(emptySelectionError)
          refreshApproval()
          if (isFeatureCard) refreshFeatureDetail()
          onResolved?.()
        }
      )
      return
    }
    refreshApproval()
    if (isFeatureCard) refreshFeatureDetail()
    onChanged()
    onResolved?.()
  }

  const handleHumanGateDecision = async (action: "approve" | "reject") => {
    if (!pendingHumanGate || humanGateBusy || busy) return
    setHumanGateBusy(action)
    setError("")
    try {
      await decideFeatureHumanGate(pendingHumanGate.notificationId, action)
      if (typeof window !== "undefined" && typeof window.api?.appNotifications?.list === "function") {
        await refreshAppNotifications().catch(() => undefined)
      }
      refreshFeatureDetail()
      onResolved?.()
    } catch (cause) {
      setError(botErrorMessage(cause, "门禁操作未完成，请重试。"))
    } finally {
      setHumanGateBusy(null)
      onChanged()
    }
  }

  const selectFeatureTarget = (threadId: string) => {
    setError("")
    setSelectedFeatureThreadId(threadId)
  }

  useEffect(() => {
    if (initialPrompt !== "revise") return
    const frame = requestAnimationFrame(() => commentInput.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [initialPrompt])

  const focusRevisionInput = (next = true) => {
    setRevisionMode(next)
    requestAnimationFrame(() => commentInput.current?.focus())
  }

  const move = (target: BotWorkBoardStatus) => {
    setStatusOpen(false)
    const action = boardMoveAction(work, target)
    if (!action || !board) return
    setBlockReason(null)
    setConfirmFinish(false)
    setConfirmCancel(false)
    if (action === "cancel") setConfirmCancel(true)
    else if (action === "block") setBlockReason("")
    else if (action === "revise") focusRevisionInput()
    else if (action === "review" || action === "unblock") {
      void run(() => board.correctStatus({ ...boardOperation(work), status: action === "review" ? "in_review" : "in_progress" }))
    } else if (target === "done" && work.nextWakeupAt != null) setConfirmFinish(true)
    else act(action)
  }

  const saveField = (field: TaskTextField, value: string) => {
    if (!board || busy || drafts[field] === undefined) return
    const text = value.trim() || (field === "goal" && isFeatureCard ? DEFAULT_FEATURE_GOAL : "")
    const clear = () => setDrafts(previous => ({ ...previous, [field]: undefined }))
    if (!text || value === work[field] || text === work[field]) {
      setError("")
      clear()
      return
    }
    const saving = run(async () => {
      const updated = await board.updateMeta({ ...boardOperation(work), meta: { [field]: text } })
      setSavedWork(updated)
    }, clear)
    onMetaSave?.(saving)
  }

  const renderField = (field: TaskTextField) => {
    const title = field === "title"
    return (
      <textarea
        ref={title ? undefined : goalInput}
        data-task-field={field}
        aria-label={title ? "任务标题" : isFeatureCard ? "跟进要求" : "任务要求"}
        rows={1}
        maxLength={title ? 160 : 30000}
        readOnly={busy}
        className={cn(
          "block resize-none rounded-lg px-2 py-1 outline-none [field-sizing:content] hover:bg-muted/50 focus:bg-background focus:ring-1 focus:ring-ring/40",
          title
            ? "-mx-2 w-[calc(100%+1rem)] bg-transparent"
            : "max-h-36 min-h-14 w-full overflow-y-auto border border-border bg-muted/25 focus:ring-inset",
          title
            ? "-mt-1 max-h-32 text-lg font-semibold leading-snug tracking-tight"
            : "mt-1 text-sm text-foreground/90"
        )}
        value={drafts[field] ?? work[field]}
        onChange={event => {
          const value = event.currentTarget.value
          setDrafts(previous => ({ ...previous, [field]: title ? value.replace(/\n/g, " ") : value }))
        }}
        onBlur={event => saveField(field, event.currentTarget.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.value = work[field]
            event.currentTarget.blur()
          } else if (title && event.key === "Enter") {
            event.preventDefault()
            event.currentTarget.blur()
          }
        }}
      />
    )
  }

  const taskTitle = (
    <>
      {inDialog && (
        <DialogTitle className={canEditTitle && board ? "sr-only" : "min-w-0 break-words text-lg leading-snug"}>
          {work.title}
        </DialogTitle>
      )}
      {canEditTitle && board ? renderField("title") : !inDialog && (
        <h2 className="min-w-0 break-words text-lg font-semibold leading-snug tracking-tight">{work.title}</h2>
      )}
    </>
  )
  const conclusion = work.resultConclusion?.detail ?? work.resultConclusion?.summary
  const showConclusion = conclusion && (work.resultConclusion?.unavailableDependency || !timeline?.hasResultComment)
  const detailTabs: Array<{ id: TaskDetailTab; label: string; count?: number }> = [
    { id: "discussion", label: "进展与讨论", count: timeline?.commentCount },
    { id: "schedule", label: "定时与同步" },
    ...(showBrowserTab
      ? [{ id: "browser" as const, label: "浏览器", count: browserPageCount }]
      : [])
  ]

  const filePreview = !isFeatureCard && !inbox?.drawerOpen && (
    <BotMessageFilePreview
      presentation="dialog"
      client={client}
      botId={botId}
      threadId={work.threadId}
      projectMainThreadId={work.spaceId ? work.parentThreadId : undefined}
      projectWorkId={work.spaceId ? work.id : undefined}
      name={work.title}
    />
  )
  const decisionClass = inbox
    ? "space-y-4"
    : "space-y-2.5 rounded-xl border border-status-warning/40 bg-status-warning/8 p-3.5"
  const decisionTitleClass = inbox
    ? "text-sm font-semibold"
    : "text-xs font-semibold text-status-warning"
  // Both surfaces use the same decision handlers and composer. Only the drawer exposes task management.
  const sections = {
    header: !inbox && (
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {board && targets.length ? (
            <Popover open={statusOpen} onOpenChange={setStatusOpen}>
              <PopoverTrigger asChild>
                <button aria-label="切换任务状态" disabled={busy}
                  className={cn("inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium", STATUS_BADGE_STYLES[status])}>
                  {BOARD_LABELS[status]}<ChevronDown className="size-3" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-36 p-1" onCloseAutoFocus={event => {
                if (document.activeElement === commentInput.current) event.preventDefault()
              }}>
                {targets.map(target => <button key={target} className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-muted"
                  onClick={() => move(target)}>{BOARD_LABELS[target]}</button>)}
              </PopoverContent>
            </Popover>
          ) : <Badge variant="outline" className={cn("shrink-0 rounded-full", STATUS_BADGE_STYLES[status])}>
            {BOARD_LABELS[status]}
          </Badge>}
          {!isFeatureCard && runtime && <span className="shrink-0 text-xs text-muted-foreground">{runtime}</span>}
          <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">{work.taskKey}</span>
          {resolvedProjectName && (
            <>
              <span aria-hidden="true" className="text-xs text-muted-foreground/60">·</span>
              <span className="min-w-0 truncate text-xs text-muted-foreground" title={resolvedProjectName}>
                {resolvedProjectName}
              </span>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!isFeatureCard && (
            <span title={work.threadInitialized ? "查看完整执行对话" : "启动后可查看"}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 rounded-lg px-2.5 text-xs"
                disabled={!work.threadInitialized}
                onClick={() => openBoardExecution(work, onOpenWorkThread)}
              >
                <MessageSquare className="size-3.5" aria-hidden="true" />
                完整对话
              </Button>
            </span>
          )}
          {(!isFeatureCard || (canEditGoal && board)) && <Popover open={menuOpen} onOpenChange={setMenuOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-7 rounded-lg"
                aria-label="更多任务操作"
                title="更多任务操作"
                disabled={busy}
              >
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              className="w-48 rounded-xl p-1.5"
              aria-label="任务更多操作"
              onCloseAutoFocus={event => {
                if (isFeatureCard && goalInput.current) {
                  event.preventDefault()
                  goalInput.current.focus()
                }
              }}
            >
              {isFeatureCard && board && canEditGoal && (
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:bg-muted"
                  onClick={() => {
                    setMenuOpen(false)
                    setDrafts({ goal: work.goal === DEFAULT_FEATURE_GOAL ? "" : work.goal })
                  }}
                >
                  <Pencil className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  编辑跟进要求
                </button>
              )}
              {canCancel && (
                <button
                  type="button"
                  disabled={busy || !board}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:bg-muted disabled:opacity-50"
                  onClick={() => {
                    setMenuOpen(false)
                    setConfirmDelete(false)
                    setConfirmCancel(true)
                  }}
                >
                  <XCircle className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  取消任务
                </button>
              )}
              {(canDelete || showDisabledDeleteHint) && (
                <button
                  type="button"
                  disabled={busy || !canDelete}
                  title={showDisabledDeleteHint ? "停止本轮后可删除" : undefined}
                  className={cn(
                    "flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                    canDelete
                      ? "text-destructive hover:bg-destructive/10"
                      : "cursor-not-allowed text-muted-foreground/60"
                  )}
                  onClick={() => {
                    if (!canDelete) return
                    setMenuOpen(false)
                    setConfirmCancel(false)
                    setConfirmDelete(true)
                  }}
                >
                  <span className="inline-flex items-center gap-2">
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    删除任务
                  </span>
                  {showDisabledDeleteHint && (
                    <span className="mt-0.5 pl-5 text-[11px] text-muted-foreground">停止本轮后可删除</span>
                  )}
                </button>
              )}
            </PopoverContent>
          </Popover>}
          {closeButton}
        </div>
      </header>
    ),
    context: !inbox && (
      <>
        {mergedFeatureSnapshot ? (
          <div className="space-y-1.5">
            <div className="flex items-start gap-1">
              {taskTitle}
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6 shrink-0 rounded-lg text-muted-foreground"
                aria-label="在项目模式中打开"
                title="在项目模式中打开"
                onClick={() => openBoardFeature(mergedFeatureSnapshot.projectId, mergedFeatureSnapshot.slug)}
              >
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <FeatureStatusLine snapshot={mergedFeatureSnapshot} boardStatus={status} />
            {(editFeatureGoal || (work.goal && work.goal !== DEFAULT_FEATURE_GOAL)) && (
              <div className="max-h-36 overflow-y-auto text-xs text-muted-foreground">
                <span className="font-medium">跟进要求</span>
                {editFeatureGoal ? renderField("goal") : <TaskGoal goal={work.goal} />}
              </div>
            )}
          </div>
        ) : taskTitle}

        {!isFeatureCard && (
          <div className="max-h-[30vh] space-y-2 overflow-y-auto text-xs text-muted-foreground">
            <div>
              <span className="font-medium">{canEditGoal || work.taskOriginKind !== "chat" ? "任务要求" : "任务说明"}</span>
              {canEditGoal && board ? renderField("goal") : <TaskGoal goal={work.goal} />}
            </div>
            {!!work.attachments?.length && (
              <details className="group/files" aria-label="交付附件">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium hover:text-foreground [&::-webkit-details-marker]:hidden">
                  <ChevronRight className="size-3.5 shrink-0 group-open/files:rotate-90" aria-hidden="true" />
                  交付附件（{work.attachments.length}）
                </summary>
                <TaskDeliveryFiles client={client} botId={botId} attachments={work.attachments} />
              </details>
            )}
            {status === "in_progress" && !work.dispatchStopped && work.nextWakeupAt != null && (
              <div className="flex items-center gap-1.5">
                <Clock className="size-3.5" aria-hidden="true" />
                {work.nextWakeupMode === "remind_only" ? "下次提醒" : "下次执行"} {formatBoardTime(work.nextWakeupAt)}
              </div>
            )}
          </div>
        )}

        {blockReason !== null && targets.includes("blocked") && board && (
          <form className="flex gap-2" onSubmit={event => {
            event.preventDefault()
            if (blockReason.trim()) void run(() => board.correctStatus({
              ...boardOperation(work), status: "blocked", reason: blockReason.trim()
            }), () => setBlockReason(null))
          }}>
            <Input required maxLength={1000} placeholder="阻塞原因" aria-label="阻塞原因" value={blockReason}
              onChange={event => setBlockReason(event.target.value)} className="min-w-0 flex-1 rounded-md border px-2 text-sm" />
            <Button size="sm" disabled={busy || !blockReason.trim()}>确认阻塞</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setBlockReason(null)}>取消</Button>
          </form>
        )}
      </>
    ),
    confirmations: (
      <>
        {confirmFinish && targets.includes("done") && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
            <span className="mr-auto">完成任务将停用后续定时计划。</span>
            <Button size="sm" disabled={busy} onClick={() => act(status === "in_review" ? "acceptReview" : "complete")}>完成并停用</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmFinish(false)}>返回</Button>
          </div>
        )}

        {/* Inline cancel confirmation */}
        {confirmCancel && canCancel && (
          <div className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3">
            <p className="text-xs text-foreground">
              取消后将停止当前执行与定时计划，任务移入已取消列并保留只读历史。
            </p>
            <div className="flex gap-2">
              <Button size="sm" variant="destructive" className="h-7 text-xs" disabled={busy} onClick={() => act("cancel")}>确认取消任务</Button>
              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => setConfirmCancel(false)}>返回</Button>
            </div>
          </div>
        )}

        {/* Inline delete confirmation */}
        {confirmDelete && canDelete && (
          <div className="space-y-2 rounded-xl border border-destructive/35 bg-destructive/5 p-3">
            <p className="text-xs text-foreground">彻底删除后将无法恢复该任务及其对话记录。</p>
            <div className="flex gap-2">
              <Button size="sm" variant="destructive" className="h-7 text-xs" disabled={busy} onClick={performDelete}>确认删除</Button>
              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => setConfirmDelete(false)}>返回</Button>
            </div>
          </div>
        )}
      </>
    ),
    decisions: (
      <>
        {/* Priority 1: request_user_input / blocked */}
        {showQuestionCard &&
          (() => {
            const hasEmbeddedCard = Boolean(question || blocked?.kind === "browser")
            return (
              <section
                aria-label="需要你处理"
                className={cn(
                  "[--bot-agent-bubble:var(--muted)] [--bot-hover:var(--accent)] [--bot-line:var(--border)] [--bot-muted:var(--muted-foreground)] [--bot-panel:var(--background)] [--bot-text:var(--foreground)]",
                  hasEmbeddedCard || inbox
                    ? "space-y-2"
                    : "space-y-2.5 rounded-xl border border-status-warning/40 bg-status-warning/5 p-3.5"
                )}
              >
                {!hasEmbeddedCard && (
                  <div className="space-y-1">
                    <p className={decisionTitleClass}>
                      需要你处理 · {waitingForQuestion ? "待回答问题" : "任务已阻塞"}
                    </p>
                    {blocked && (
                      <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                        {blocked.reason}
                      </p>
                    )}
                    {!blocked && featureQuestionAttention?.detail && (
                      <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                        {featureQuestionAttention.detail}
                      </p>
                    )}
                    {blocked?.actionHint && blocked.kind !== "user_input" && (
                      <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
                        {blocked.actionHint}
                      </p>
                    )}
                  </div>
                )}
                {(waitingForQuestion || question) && (
                  <div className="space-y-2" aria-busy={answering}>
                    {(questionReadError || sendError) && (
                      <p role="alert" className="text-xs text-destructive">
                        {questionReadError || sendError}
                      </p>
                    )}
                    {questionReadError && (
                      <Button size="sm" variant="outline" onClick={refreshQuestion}>
                        重新读取问题
                      </Button>
                    )}
                    {answering && (
                      <p role="status" className="text-xs text-muted-foreground">
                        正在提交回答…
                      </p>
                    )}
                    {question && (
                      <div inert={answering}>
                        <UserInputRequestDialog
                          key={question.request.requestId}
                          request={question.request}
                          presentation="bot"
                          useComposerForSingleAnswer
                          onSubmit={(response) => {
                            void answerQuestion(response)
                              .catch((cause) =>
                                setQuestionSendError({
                                  requestId: response.requestId,
                                  message: botErrorMessage(cause, "无法提交回答。")
                                })
                              )
                              .finally(onChanged)
                          }}
                        />
                      </div>
                    )}
                    {!questionReadError && pendingQuestion == null && (
                      <p className="text-xs text-muted-foreground">
                        {pendingQuestion === undefined
                          ? "正在读取待回答的问题…"
                          : "当前没有待回答的问题。"}
                      </p>
                    )}
                  </div>
                )}
                {blocked?.kind === "browser" && (
                  <BotBrowserHelpCard
                    client={client}
                    scopeId={botWorkBrowserScope(work.id, work.botId)}
                    instruction={blocked.reason}
                  />
                )}
                {blocked?.kind === "legacy_needs_user" && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="rounded-lg"
                    onClick={() => onOpenWorkThread(work, "parent")}
                  >
                    前往原主会话处理
                  </Button>
                )}
              </section>
            )
          })()}

        {/* Priority 2: approval / git_commit (both regular and native feature session) */}
        {showApprovalCard && (
          <section aria-label="待批准操作" className={decisionClass}>
            {pendingApproval?.kind === "tool" ? (
              <>
                <div className={cn("flex items-center gap-2", decisionTitleClass)}>
                  <AlertTriangle
                    className="size-4 shrink-0 text-status-warning"
                    aria-hidden="true"
                  />
                  <span className={inbox ? "min-w-0 break-words" : "min-w-0 truncate"}>
                    待你批准本机操作 · {pendingApproval.toolName}
                  </span>
                </div>
                <code className="block break-all rounded-lg border border-border/70 bg-background/85 px-2.5 py-2 font-mono text-xs text-foreground">
                  {pendingApproval.summary}
                </code>
                {pendingApproval.detail && (
                  <div className="space-y-1.5">
                    <button
                      type="button"
                      aria-expanded={approvalDetailOpen}
                      onClick={() => setApprovalDetailOpen(value => !value)}
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {approvalDetailOpen ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <ChevronRight className="size-3.5" aria-hidden="true" />}
                      {approvalDetailOpen ? "收起详情" : "查看详情"}
                    </button>
                    {approvalDetailOpen && (
                      <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-border/60 bg-background/70 px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
                        {pendingApproval.detail}
                      </pre>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    className="rounded-lg"
                    data-board-primary-action="approve"
                    disabled={busy || !board?.decideApproval}
                    onClick={() => decideApproval(pendingApproval.requestId, "approve")}
                  >
                    <CheckCircle2 className="size-3.5" aria-hidden="true" />
                    批准
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="rounded-lg"
                    disabled={busy || !board?.decideApproval}
                    onClick={() => decideApproval(pendingApproval.requestId, "reject")}
                  >
                    拒绝
                  </Button>
                </div>
              </>
            ) : pendingApproval?.kind === "git_commit" ? (
              <>
                <div className={cn("flex items-center gap-2", decisionTitleClass)}>
                  <GitCommitHorizontal className="size-4 shrink-0" aria-hidden="true" />
                  <span>待你确认 Git 提交</span>
                </div>
                <p className="break-words text-sm text-foreground">
                  {pendingApproval.gitCommit?.suggestedMessage || pendingApproval.summary}
                </p>
                {inbox && !!pendingApproval.gitCommit?.suggestedFilePaths?.length && (
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer hover:text-foreground">
                      建议提交的文件（{pendingApproval.gitCommit.suggestedFilePaths.length}）
                    </summary>
                    <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto break-all font-mono">
                      {pendingApproval.gitCommit.suggestedFilePaths.map((path) => (
                        <li key={path}>{path}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {pendingApproval.gitCommit?.reviewReason &&
                  pendingApproval.gitCommit.reviewReason !== (pendingApproval.gitCommit.suggestedMessage || pendingApproval.summary) && (
                    <p className="break-words text-xs text-muted-foreground">
                      {pendingApproval.gitCommit.reviewReason}
                    </p>
                  )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    className="rounded-lg"
                    data-board-primary-action="git-commit"
                    disabled={busy}
                    onClick={() => setGitCommitDialogRequestId(pendingApproval.requestId)}
                  >
                    <GitCommitHorizontal className="size-3.5" aria-hidden="true" />
                    查看提交并确认
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="rounded-lg"
                    disabled={busy || !board?.decideApproval}
                    onClick={() => decideApproval(pendingApproval.requestId, "reject")}
                  >
                    暂不提交
                  </Button>
                </div>
                {gitCommitDialogRequestId === pendingApproval.requestId && (
                  <AgentGitCommitDialog
                    key={pendingApproval.requestId}
                    open
                    requestId={pendingApproval.requestId}
                    independentWork={pendingApproval.gitCommit?.independentWork ?? true}
                    threadId={pendingApproval.threadId}
                    workspacePath={pendingApproval.gitCommit?.workspacePath ?? work.workspace?.path}
                    suggestedMessage={pendingApproval.gitCommit?.suggestedMessage}
                    suggestedFilePaths={pendingApproval.gitCommit?.suggestedFilePaths}
                    suggestedFileBasePath={pendingApproval.gitCommit?.suggestedFileBasePath}
                    suggestedGitWorktreePath={pendingApproval.gitCommit?.suggestedGitWorktreePath}
                    commitBindingVersion={pendingApproval.gitCommit?.commitBindingVersion}
                    reviewReason={pendingApproval.gitCommit?.reviewReason}
                    suggestedGitRepositories={pendingApproval.gitCommit?.suggestedGitRepositories}
                    suggestedFileSelectionSource={pendingApproval.gitCommit?.suggestedFileSelectionSource}
                    onDismiss={handleGitCommitDismiss}
                  />
                )}
              </>
            ) : (
              <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-status-warning">
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 font-medium">
                  {pendingApproval === undefined && !approvalReadError && board?.pendingApproval
                    ? "待你批准本机操作 · 正在读取审批详情…"
                    : approvalReadError || (isFeatureCard
                      ? "待你批准本机操作 · 当前审批状态已更新，或请前往项目会话处理。"
                      : "待你批准本机操作 · 当前审批状态已更新，或请前往完整对话处理。")}
                </span>
                {board?.pendingApproval && (
                  <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={refreshApproval}>
                    刷新
                  </Button>
                )}
                {isFeatureCard ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-lg text-xs"
                    disabled={!work.projectId || !work.featureSlug}
                    onClick={() => {
                      if (work.projectId && work.featureSlug) {
                        openBoardFeature(work.projectId, work.featureSlug, featureApprovalAttention?.threadId ?? resolveFeatureOpenThreadId(mergedFeatureSnapshot))
                      }
                    }}
                  >
                    打开项目会话
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-lg text-xs"
                    disabled={!work.threadInitialized}
                    onClick={() => openBoardExecution(work, onOpenWorkThread)}
                  >
                    打开完整对话
                  </Button>
                )}
              </div>
            )}
          </section>
        )}

        {/* Priority 3: human_gate */}
        {showHumanGateCard && pendingHumanGate && (
          <section aria-label="特性门禁待确认" className={decisionClass}>
            <div className="space-y-1">
              <p className={decisionTitleClass}>特性门禁待确认 · {pendingHumanGate.label}</p>
              {pendingHumanGate.detail && (
                <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                  {pendingHumanGate.detail}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                className="rounded-lg"
                data-board-primary-action={!showApprovalCard ? "human-gate" : undefined}
                disabled={busy || humanGateBusy !== null}
                onClick={() => void handleHumanGateDecision("approve")}
              >
                <CheckCircle2 className="size-3.5" aria-hidden="true" />
                {humanGateBusy === "approve" ? "正在通过…" : "通过门禁"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="rounded-lg"
                disabled={busy || humanGateBusy !== null}
                onClick={() => void handleHumanGateDecision("reject")}
              >
                {humanGateBusy === "reject" ? "正在驳回…" : "驳回"}
              </Button>
              {work.projectId && work.featureSlug && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="rounded-lg text-xs text-muted-foreground"
                  disabled={humanGateBusy !== null}
                  onClick={() => openBoardFeature(work.projectId!, work.featureSlug!, pendingHumanGate.threadId)}
                >
                  查看特性
                </Button>
              )}
            </div>
          </section>
        )}

        {/* Priority 4: biz_retry */}
        {showBizRetryCard && pendingBizRetry && (
          <BizRetryDecisionCard
            key={pendingBizRetry.notificationId}
            notificationId={pendingBizRetry.notificationId}
            message={pendingBizRetry.detail || pendingBizRetry.label}
            humanGatePending={showHumanGateCard}
            primaryActionName={!showApprovalCard && !showHumanGateCard ? "biz-retry" : undefined}
            onViewThread={
              work.projectId && work.featureSlug
                ? () => openBoardFeature(work.projectId!, work.featureSlug!, pendingBizRetry.threadId)
                : undefined
            }
            onDecided={() => {
              refreshFeatureDetail()
              onChanged()
              onResolved?.()
            }}
            className={inbox ? "mb-0 border-0 bg-transparent p-0 shadow-none" : "mb-0"}
          />
        )}

        {/* Priority 5: failed managed run on feature card */}
        {showFailedFeatureCard && failedFeatureAttention && (
          <section
            aria-label="托管运行失败"
            className="space-y-2 rounded-xl border border-destructive/35 bg-destructive/5 p-3.5"
          >
            <div className="space-y-1">
              <p className="text-xs font-semibold text-destructive">{failedFeatureAttention.label || "托管失败"}</p>
              {failedFeatureAttention.detail && (
                <p className="whitespace-pre-wrap break-words text-sm text-foreground">{failedFeatureAttention.detail}</p>
              )}
            </div>
          </section>
        )}
      </>
    ),
    statusActions: !inbox && (
      <>
        {/* Status action bars */}
        {isFeatureCard && (reservation.schedule || reservation.error) && (
          <ManagedRunScheduleBadge
            schedule={reservation.schedule}
            error={reservation.error}
            onRetry={reservation.reload}
            disabled={busy || !canSelectSession}
          />
        )}
        {isFeatureCard && (isManagedRunning || sessionRunning || canLaunchFeature) && (
          <div className="flex flex-wrap items-center gap-2">
            {isManagedRunning && (
              <Button
                size="sm"
                variant="outline"
                className="rounded-lg"
                disabled={busy || !board?.controlFeature}
                onClick={() => controlFeature({ action: "stop" })}
              >
                <Square className="size-3.5" aria-hidden="true" />
                停止托管
              </Button>
            )}
            {!isManagedRunning && sessionRunning && (
              <Button
                size="sm"
                variant="outline"
                className="rounded-lg"
                disabled={busy || !board?.controlFeature}
                onClick={() => controlFeature({ action: "interrupt", threadId: runningFeatureSession?.threadId })}
              >
                <Square className="size-3.5" aria-hidden="true" />
                停止本轮
              </Button>
            )}
            {canLaunchFeature && (
              <div className="inline-flex items-center">
                <Button
                  size="sm"
                  className="rounded-l-lg rounded-r-none"
                  data-board-primary-action={hasFocusedDecisionCard ? undefined : status === "todo" ? "start" : "manage"}
                  disabled={launchDisabled}
                  onClick={() => featureTarget ? startFeature({
                    mode: "manage", modelSelection: featureModel,
                    threadId: featureTarget === NEW_FEATURE_SESSION_TARGET ? undefined : featureTarget
                  }) : openFeatureSettings()}
                >
                  <Play className="size-3.5" aria-hidden="true" />
                  {showFailedFeatureCard || managedRun?.status === "failed" ? "重试托管" : status === "todo" ? "开始托管" : "继续托管"}
                </Button>
                <Popover open={featureStartMenuOpen} onOpenChange={setFeatureStartMenuOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      size="sm"
                      className="rounded-l-none rounded-r-lg border-l border-primary-foreground/20 px-2"
                      aria-label="更多启动方式"
                      title="托管设置与更多启动方式"
                      disabled={launchDisabled}
                    >
                      <ChevronDown className="size-3.5" aria-hidden="true" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-48 rounded-xl p-1.5" aria-label="特性启动方式">
                    <p className="px-2.5 py-1 text-[11px] font-medium text-muted-foreground">选择托管模型</p>
                    {MANAGED_RUN_MODEL_OPTIONS.map(option => (
                      <button
                        key={option.value}
                        type="button"
                        disabled={launchDisabled}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-muted disabled:opacity-50"
                        aria-pressed={featureModel === option.value}
                        onClick={() => {
                          setFeatureModel(option.value)
                          setFeatureStartMenuOpen(false)
                        }}
                      >
                        <span>{option.name}</span>
                        {featureModel === option.value && <Check className="size-3.5" aria-hidden="true" />}
                      </button>
                    ))}
                    <div className="my-1 border-t border-border" />
                    <button
                      type="button"
                      disabled={launchDisabled}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-muted disabled:opacity-50"
                      onClick={openFeatureSettings}
                    >
                      托管设置…
                    </button>
                    <button
                      type="button"
                      disabled={launchDisabled}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-muted disabled:opacity-50"
                      onClick={() => startFeature({ mode: "session" })}
                    >
                      单开当前阶段会话
                    </button>
                  </PopoverContent>
                </Popover>
                {settingsWorkspace !== undefined && (
                  <ManagedRunStartDialog
                    sessions={featureSessions.map(session => ({
                      threadId: session.threadId,
                      title: session.title,
                      workspacePath: session.workspacePath ?? "",
                      lastActiveAt: session.updatedAt ? formatGmt8Timestamp(new Date(session.updatedAt)) : "",
                      disabledReason: !session.workspacePath || session.phase === "unavailable" ? "会话不可用" : undefined
                    }))}
                    previousThreadId={managedRun?.currentThreadId}
                    defaultWorkspacePath={settingsWorkspace}
                    defaultUserMessage=""
                    botSettings={{
                      model: featureModel,
                      threadId: featureTarget === NEW_FEATURE_SESSION_TARGET ? null : featureTarget,
                      error
                    }}
                    updatingManagedRun={busy}
                    onClose={() => setSettingsWorkspace(undefined)}
                    onConfirm={async input => {
                      const started = await startFeature({
                        mode: "manage",
                        threadId: input.existingThreadId,
                        workspacePath: input.workspacePath,
                        modelSelection: input.modelSelection,
                        scheduledAt: input.scheduledAt,
                        message: input.initialUserMessage
                      })
                      if (started) setFeatureModel(input.modelSelection)
                      return started
                    }}
                  />
                )}
              </div>
            )}
          </div>
        )}

        {!isFeatureCard && status === "todo" && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              className="rounded-lg"
              data-board-primary-action="start"
              disabled={busy || !board}
              onClick={() => act("start")}
            >
              <Play className="size-3.5" aria-hidden="true" />
              开始执行
            </Button>
          </div>
        )}

        {!isFeatureCard && status === "in_progress" && !showApprovalCard && (
          <div className="flex flex-wrap items-center gap-2">
            {pending ? (
              <Button
                size="sm"
                variant="outline"
                className="rounded-lg"
                disabled={busy || !client.works?.stop}
                onClick={() => void run(() => client.works!.stop!(work.botId, work.id))}
              >
                <Square className="size-3.5" aria-hidden="true" />
                停止本轮
              </Button>
            ) : (
              <>
                {work.nextWakeupAt == null && <Button
                  size="sm"
                  className="rounded-lg"
                  data-board-primary-action={!hasFocusedDecisionCard ? "complete" : undefined}
                  disabled={busy || !board}
                  onClick={() => act("complete")}
                >
                  <CheckCircle2 className="size-3.5" aria-hidden="true" />
                  标记完成
                </Button>}
                {showCheckNow && (
                  <Button size="sm" variant="outline" className="rounded-lg" disabled={busy || !board} onClick={() => act("checkNow")}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    立即执行一次
                  </Button>
                )}
              </>
            )}
          </div>
        )}

        {!isFeatureCard && status === "done" && (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" className="rounded-lg" disabled={busy || !board} onClick={() => act("reopen")}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
              重新打开
            </Button>
          </div>
        )}

        {!isFeatureCard && status === "cancelled" && (
          <div className="rounded-xl border border-border bg-muted/30 px-3.5 py-2 text-xs text-muted-foreground">
            任务已取消，保留只读历史记录。可在右上角菜单中彻底删除。
          </div>
        )}
      </>
    ),
    tabs: !inbox && !isFeatureCard && (
      <div
        role="tablist"
        aria-label="任务详情分舱"
        className="flex shrink-0 items-center gap-5 border-b border-border px-5"
      >
        {detailTabs.map(tab => {
          const active = effectiveTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                "-mb-px inline-flex items-center gap-1.5 border-b-2 py-2 text-xs font-medium transition-colors",
                active
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              )}
            >
              <span>{tab.label}</span>
              {Boolean(tab.count) && (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
              )}
            </button>
          )
        })}
      </div>
    ),
    body: !inbox && (
      <div className={discussing ? "flex min-h-0 flex-1 flex-col" : cn(
        "min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4", isFeatureCard && "border-t border-border"
      )}>
        {mergedFeatureSnapshot && board && (
          <TaskFeatureSection
            snapshot={mergedFeatureSnapshot}
            error={featureDetailError}
            refresh={refreshFeatureDetail}
            onChanged={onChanged}
            selectedTargetThreadId={featureTarget}
            onSelectTargetThread={canSelectSession && sessionsReady ? selectFeatureTarget : undefined}
            handledAttentionKinds={handledAttentionKinds}
            handledNotificationIds={handledNotificationIds}
          />
        )}

        {discussing && (
          <TaskCommentTimeline
            client={client}
            work={work}
            bot={bot}
            messages={timeline?.items}
            onMore={timeline?.beforeId ? loadMore : undefined}
            loadingMore={loadingMore}
            error={historyError}
            onRetry={refreshHistory}
          >
            {showConclusion ? (
              <TaskMarkdownBlock
                key={work.resultPublicationId ?? "delivery"}
                title="交付成果"
                rawText={conclusion}
                warning={work.resultConclusion?.unavailableDependency && work.resultConclusion.detail
                  ? "成果所需的服务当前不可用。" : undefined}
              />
            ) : !conclusion && !work.latestComment && work.lastCheck && status === "in_progress" && progress ? (
              <p aria-label="最新进展" className="break-words text-sm">{progress}</p>
            ) : status === "blocked" && !showQuestionCard && blocked && !timeline?.items.length ? (
              <div aria-label="阻塞原因" className="space-y-1 text-sm">
                <p className="whitespace-pre-wrap break-words text-foreground">{blocked.reason}</p>
                {blocked.actionHint && (
                  <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{blocked.actionHint}</p>
                )}
              </div>
            ) : null}
          </TaskCommentTimeline>
        )}

        {effectiveTab === "schedule" && (
          <div className="space-y-4">
            {board && (
              <TaskWakeupSection
                client={client}
                work={work}
                onChanged={onChanged}
                disabled={busy || answering}
              />
            )}
            {showZhaohuSync && board && (
              <section
                aria-label="招乎同步"
                className="rounded-xl border border-border/80 bg-muted/20 px-3.5 py-3"
              >
                <label className="flex items-center justify-between gap-3 text-sm">
                  <span>
                    <span className="font-medium">同步进展到招乎</span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      按招乎通知设置推送到本项目已接入的渠道。
                    </span>
                  </span>
                  <Switch
                    checked={work.syncToGroup}
                    disabled={busy || status === "done" || status === "cancelled"}
                    onCheckedChange={syncToGroup =>
                      void run(() => board.updateMeta({ ...boardOperation(work), meta: { syncToGroup } }))
                    }
                  />
                </label>
              </section>
            )}
          </div>
        )}
        {effectiveTab === "browser" && showBrowserTab && (
          <div
            aria-label="工作浏览器"
            className="bot-computer-card [--bot-agent-bubble:var(--muted)] [--bot-hover:var(--accent)] [--bot-line:var(--border)] [--bot-muted:var(--muted-foreground)] [--bot-panel:var(--background)] [--bot-text:var(--foreground)]"
          >
            <BotBrowserPanel key={browserScope} botId={browserScope} client={client} taskPages />
          </div>
        )}
      </div>
    ),
    composer: (
      <TaskStickyComposer
        inbox={!!inbox}
        client={client}
        work={isFeatureCard ? { ...work, featureSnapshot: mergedFeatureSnapshot } : work}
        onChanged={onChanged}
        onSent={() => {
          if (isFeatureCard) {
            if (featureTarget === NEW_FEATURE_SESSION_TARGET) setSelectedFeatureThreadId(null)
            refreshFeatureDetail()
          } else {
            if (!question && effectiveTab !== "browser") setActiveTab("discussion")
            refreshHistory()
          }
        }}
        question={question}
        onAnswer={answerQuestion}
        inputRef={commentInput}
        disabled={busy || answering || (waitingForQuestion && (pendingQuestion === undefined || !!questionReadError))}
        revisionMode={revisionMode}
        reviewActions={
          !isFeatureCard && status === "in_review" && !(inbox && question)
            ? {
                onAccept: () => move("done"),
                onSetRevisionMode: focusRevisionInput,
                acceptDisabled: busy || !board || pending,
                primaryAccept: !hasFocusedDecisionCard
              }
            : undefined
        }
        blockedActions={!isFeatureCard && status === "blocked" && !showQuestionCard ? {
          questionMode: blockedQuestionMode,
          onSetQuestionMode: next => {
            setBlockedQuestionMode(next)
            requestAnimationFrame(() => commentInput.current?.focus())
          },
          onCancel: () => {
            setConfirmDelete(false)
            setConfirmCancel(true)
          },
          cancelDisabled: busy || !board
        } : undefined}
        featureTarget={sessionsReady ? featureTarget : undefined}
      />
    )
  }
  const message = error && (
    <p role="alert" className="text-xs text-destructive">
      {error}
    </p>
  )

  if (inbox) {
    const decision = hasFocusedDecisionCard || showFailedFeatureCard
    const showComposer =
      question?.request.questions.length === 1 ||
      (!decision && !isFeatureCard && (status === "in_review" || status === "blocked"))
    return (
      <>
        {filePreview}
        <InboxTaskPreview
          client={client}
          bot={bot}
          work={work}
          projectName={resolvedProjectName}
          feature={mergedFeatureSnapshot}
          timeline={timeline}
          historyError={historyError}
          onRetry={refreshHistory}
          onMore={timeline?.beforeId ? loadMore : undefined}
          loadingMore={loadingMore}
          onOpenDetails={inbox.onOpenDetails}
          decisions={decision ? sections.decisions : null}
          footer={
            error || confirmFinish || confirmCancel || showComposer ? (
              <>
                {message}
                {sections.confirmations}
                {showComposer && !confirmFinish && !confirmCancel && sections.composer}
              </>
            ) : null
          }
        />
      </>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {filePreview}
      {sections.header}
      <div className="shrink-0 space-y-3 px-5 pt-4 pb-3">
        {sections.context}
        {sections.confirmations}
        {sections.decisions}
        {sections.statusActions}
        {message}
      </div>
      {sections.tabs}
      {sections.body}
      {sections.composer}
    </div>
  )
}
