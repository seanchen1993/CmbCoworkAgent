import { GROUP_MEMBER_FRESHNESS_MS, type StoredBotImEvent } from "./im-gateway-store"
import { botConnectorIds } from "./connector-policy"
import { privateAppGroupTargets } from "../../shared/bots/message-mentions"
import { IM_GROUP_MENTIONS_UNAVAILABLE, validMentionRefs } from "../../shared/bots/im-mentions"
import type { BotWorkReference } from "../../shared/bots/work-reference"
import { canReadBotFeatures } from "./mock-runtime-policy"
import { observeHarnessFeatureCatalogReads, onHarnessFeatureCatalogChange, type CatalogFeature } from "../harness-board/feature-catalog-lifecycle"
import type { BotProjectPage, BotProjectPageQuery } from "../../shared/bots/project-page"
import { botIdentifier } from "../../shared/bots/validation"
import { computeNextTaskWakeupAt } from "../../shared/gmt8-time"
import {
  formatBotWorkFollowupClockHint,
  type BotTaskReminder,
  type BotWorkFollowupInput,
  type BotWorkFollowupResult
} from "./task-wakeup"
import { botTaskAudience, isSpaceGroupRequest } from "../../shared/bots/contracts"
import { botPublicationLease, type BotWorkAcceptance, type BotWorkResultPublication, type PeerWorkDelivery } from "./work-result-settlement"
import { eligibleChatImageModels, resolveAttachmentEndpoint } from "../models/image-candidates"
import { botWorkFollowsGlobalModel, botWorkModelRoutingMode } from "../../shared/bots/model-policy"
import { getThreadCore } from "../db"
import { assertBotParts, botFrozenScope, recoverBotTextSource } from "./attachment-delivery"
import { desktopSendReceipt } from "./attachment-projection"
import { createSessionDocuments, type InlineDocuments } from "../desktop-reader/inline"
import type { BotAttachmentPreflight } from "../../shared/bots/contracts"
import { getAvailableModelConfigOrDefault, toModelRef } from "../models/registry"
import { getGlobalRoutingMode } from "../storage"
import { botContextBudgetForRun } from "./context-budget"
import { modelAttachmentTextBudget } from "../models/attachment-text-budget"
import type { BotWorkDispatchSource } from "../../shared/bots/work"
import type { CollaborationExecution } from "./collaboration-turn"
import type {
  BotBoardAttachment, BotBoardPendingApproval, BotBoardWorkItem, BotWorkFeatureSnapshot, BotBoardWorkOperation, BotProjectConfig, BotWorkOutcomeReport, BotWorkWorkspace
} from "../../shared/bots/work"
import {
  BotWorkBoardLifecycle, parseBoardBatchComplete, parseBoardComment, parseBoardCorrection, parseBoardControlFeature,
  parseBoardDraft, parseBoardMeta, parseBoardOperation, parseBoardRejection, parseBoardStartWork,
  type BotBoardProject, type BotWorkCompletionVerifier
} from "./work-board-lifecycle"
import { TaskBoardService } from "./task-board-service"
import { waitForAbort } from "../utils/wait-for-abort"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { selectedMainBotSkill } from "../agent/bot-skill-dispatch"
import { isWorkQuestion, workUpdateAccess, WorkUpdateUnavailable } from "./work-update-policy"
import { groupDeliveryBindingId } from "./zhaohu-group-context"
import { lstat, realpath, rm, stat } from "node:fs/promises"
import type {
  BotConversationToolsPort,
  BotConversationToolSource,
  BotOrdinaryThreadsPort,
  BotThreadHistorySource,
  BotThreadLinkInput,
  BotThreadListInput,
  BotThreadReadInput,
  BotThreadRenameInput,
  BotWorkUnlinkInput
} from "../../shared/bots/thread-history"
import type { AgentRunTerminal } from "../agent/agent-run-service"
import { botInputImageCount, botPreviewBudget, storedBotFigureSizes } from "../../shared/bots/input-files"
import { MAX_MODEL_REQUEST_IMAGE_BYTES } from "../../shared/chat-image-budget"
import { AsyncKeyedLock } from "../ipc/async-keyed-lock"
import { inputFileSnapshot, pinTransferredBotInputFile, retainedInputFileIds, verifyInputFiles, WorkOriginalDeclined } from "./input-files"
import { openStableFileHandle, readStableFileHandleBounded } from "../services/stable-file-handle"
import { hashBotFile } from "./file-copy"
import type { BotHistoricalDeliveryReference, BotHistoricalDeliveryUse } from "./delivery-receipt"
import {
  botInputNeedsLifetimePin, removeUninitializedWorkInputPins, workInputPinStorage, type BotInputHistoryResolver
} from "./attachment-storage"
import {
  requireThreadMutationLease,
  withThreadMutationLeaseLock,
  withThreadRunMutationLock,
  type ThreadMutationLease
} from "../ipc/thread-run-mutation-lock"
import { botHistoryInputProjection } from "./history-input-projection"
import { localWorkConversationRef } from "./conversation-link-validation"
import type { ThreadIncarnationRow } from "../services/thread-incarnation"
import { relative } from "node:path"
import { groupTaskExternalDirectory } from "./paths"
import { validateWorkspaceDirectory } from "../services/workspace-validation"
import { DEFAULT_ATTACHMENT_TOTAL_CHARS, attachmentFileByteLimit, type FileAttachment } from "../../shared/file-attachment"
import type {
  BotWorkHistoryInput,
  BotWorkHistoryPort,
  BotWorkHistorySource
} from "../../shared/bots/work-history"
import { AsyncResource } from "node:async_hooks"
import {
  botProjectBrowserScope,
  botWorkBrowserScope,
  GROUP_IMPORT_RECENT_WORK,
  isDesktopOrSpaceWork,
  isLocalBotWork, botWorkInputBlockedReason,
  isAppGroupWorkRequest,
  type BotSkillWorkspaceTarget,
  type BotWorkWorkspacePort,
  type BotWorkItem,
  type BotWorkReceipt,
  type BotWorkSummary,
  type BotWorkControlInput,
  type BotWorkInteraction,
  type BotWorkQuestion,
  type CreateBotWorkInput
} from "../../shared/bots/work"
import type {
  BotMockEvent,
  BotMockTransport,
  CreateBotMockBinding
} from "../../shared/bots/mock-channel"
import {
  BOT_PROTOCOL_VERSION,
  LOCAL_BOT_HOST_ID,
  BotError,
  botGroupMemberThread,
  usesBotGroupMemberThread,
  botTaskGroupId,
  botTaskAcceptsUserInput,
  botTaskWorkFamily,
  type BotChangeEvent,
  type BotReadKind,
  type BotDefinition,
  type BotSnapshot,
  type BotTask,
  type BotTaskState,
  type CreateBotInput,
  type UpdateBotInput,
  type SendBotMessageInput,
  type BotRequestCheck,
  type BotScheduleInput,
  type BotDesktopWorkScheduleBinding,
  type BotSchedule,
  type BotGroup,
  type BotGroupInput,
  type BotGroupMessage,
  type BotGroupHistoryCursor,
  type SendBotGroupMessageInput
} from "../../shared/bots/contracts"
import type { BotScheduleEdit, BotScheduleToolEdit, BotStore, BotWorkflowReference, BotWorkScheduleCreation, PendingWorkUpdate } from "./store"
import { BotThreadRecovery } from "./thread-recovery"
import type { BotDesktopOperationQuery } from "./desktop-operation"
import { BotFeatureTurns } from "./feature-turns"
import { workFeatureOwnerId, type FeatureScope } from "./feature-store"
import type { WorkflowRunReference } from "../agent/workflow/run-manager"
import { canDeferBotTask, canSteerBotTask, canDeliverBotFeedback, isImGroupReplyInput, isImWorkReply, isRetryableNotificationTerminal, needsPendingCommitToSteer } from "./continuation"
import type { BotDeliveredFile } from "../../shared/bots/file-delivery"
import type { BotSkillSelection } from "../../shared/bots/skill-selection"
import type { BackgroundCommandLifecycle } from "../agent/background-command-lifecycle"
import type { UserInputRequest, UserInputResponse } from "../types"
import { parseCreateBotWork } from "../../shared/bots/validation"
import { parseBotReactionTarget, type BotReactionTarget } from "../../shared/bots/message-reactions"
import { PENDING_PRIVATE_HISTORY_BOUNDARY } from "./thread-context"
import { usesBotMainThread, type BotGroupContextSelection, type BotImBinding, type BotImFileScope } from "../../shared/bots/im-channel"
import type { BotWorkRuntimeState } from "../../shared/bots/work-status"
import { projectBotWorkStatus } from "./work-status"
import { botInteractionRoutes, type WorkInputImReference } from "../services/im/bot-interaction-route"
import type { WorkImPush } from "./work-im-sync"
import type { WorkUserInput } from "./work-user-input"
import { workTitleCandidates } from "./work-recall"
import type { BotWorkDeletionIdentity, BotWorkDeletionReceipt } from "./work-deletion"
import type { BotWorkResultDecision, BotWorkResultReviewAlternative } from "./work-result-review"
import { BOT_WORK_RESULT_PUBLICATION_RETRY_LIMIT, RetryableBotWorkPublicationError,
  type BotWorkResultAttachmentReference, type BotWorkResultCommandReference } from "./work-result-settlement"
import type { BotFixedReminderInput, BotScheduledWorkPublication, BotWorkScheduleMonitorInput } from "../../shared/bots/schedule-observation"
import { scheduledDesktopMessage } from "../../shared/bots/schedule-observation"

function canAnswerWorkRequest(request: UserInputRequest | null | undefined, task: BotTask, groupId?: string): request is UserInputRequest {
  return !!request && request.threadId === task.threadId && request.botTaskId === task.id &&
    !request.originalGroupSenderOnly && !(groupId && request.kind === "bot_conversation_action")
}

export interface BotRunLease {
  notificationTerminal?(): AgentRunTerminal | undefined
  /** Approval IDs produced by this physical run's existing wait hook. */
  approvalRequestIds?: ReadonlySet<string>
  hasPendingWorkCommit?(): boolean
  canHoldImWait?(): boolean
  /** Reuse the active runtime's user-prompt pipeline; inbox remains queued until injection. */
  steer?(task: BotTask, beforeInject: () => boolean, stillAllowed?: () => boolean): Promise<boolean | { rejected: true }>
  /** Move past an obsolete group question without answering it or cancelling detached work. */
  dismissQuestion?(): void
  /** End the welcome question so a newly accepted private message can run on its own. */
  skipIntroductionQuestion?(stillPending: () => boolean): boolean
  /** Yield at a model boundary; keep background-task ownership separate from private input. */
  yieldToUser?(stillPending: () => boolean): void
  execute(
    signal: AbortSignal,
    waiting: (value: boolean) => void
  ): Promise<
    | {
        state: "completed" | "failed" | "outcome_unknown" | "superseded"
        error?: string
        result?: string
        /** This communication turn ended on verified asynchronous dispatch receipts. */
        dispatchAcknowledged?: boolean
        peerDelivery?: PeerWorkDelivery
        collaborationExecution?: CollaborationExecution
        files?: BotDeliveredFile[]
        /** Group text is published explicitly; final scratch stays private, including on failure. */
        explicitGroupMessages?: boolean
        publicContribution?: boolean
      }
    | {
        state: "deferred"
        checkpointId: string
        consumedCommandIds?: string[]
        error?: never
        result?: never
        files?: BotDeliveredFile[]
      }
  >
  release(): void
}

export interface GroupDeliveryChange {
  kind: "deadline" | "blocker"
  fact: string
  remainingWork?: string
}
export interface BotRunPort {
  confirmWorkOriginals?(request: {
    bot: string; title: string; existing: boolean; files: string[]
  }, signal: AbortSignal): Promise<boolean>
  reviewGroupUpdate?(owner: BotDefinition, change: GroupDeliveryChange, signal: AbortSignal, previousNotice?: string): Promise<string | null>
  reclaimImageInputs?(): Promise<void>
  releaseUnboundGroupFiles?(workId: string): Promise<void>
  groupWorkspaceCopy?: {
    prepare(botId: string, threadId: string, works: import("./thread-context").BotGroupCopiedWork[], includePrivateWorkspace: boolean): Promise<{
      count: number
      works: import("./thread-context").BotGroupCopiedWork[]
    }>
    install(botId: string, threadId: string, scopeId: string, fileCount: number): string
    discard(botId: string, threadId: string): Promise<void>
  }
  prepareGroupFiles?(botId: string, work: import("./thread-context").BotGroupCopiedWork): Promise<import("./thread-context").BotGroupCopiedWork>
  privateChatBoundary?(bot: BotDefinition): number
  preparePrivateHistory?(bot: BotDefinition): Promise<void>
  privateChatHistory?(bot: BotDefinition, append: (line: import("./thread-context").BotGroupChatLine) => void): void
  withContextTransition?<T>(
    bot: BotDefinition,
    threadId: string,
    apply: (watermark: string) => T,
    sharing?: boolean
  ): Promise<T>
  validateContextProject?(projectId: string, remote: boolean): Promise<void>
  availableProjectPage?(remote: boolean, input: BotProjectPageQuery): Promise<BotProjectPage>
  availableProjects?(remote: boolean, query?: string, ids?: string[]): Promise<{ id: string; name: string }[]>
  independentResultPublication?: boolean
  workHistory?: BotWorkHistoryPort
  workRuntimeStatus?(work: BotWorkSummary): BotWorkRuntimeState
  ordinaryThreads?: BotOrdinaryThreadsPort
  conversationTools?: BotConversationToolsPort
  pendingUserInput?(task: BotTask): UserInputRequest | null
  pendingThreadUserInput?(threadId: string): UserInputRequest | null
  scheduledFeatureOperationIds?(): string[]
  featureThreadIds?(projectId: string, slug: string): string[]
  answerUserInput?(response: UserInputResponse): boolean
  bindWorkUserInputResponse?(requestId: string, accept: (response: UserInputResponse) => boolean): void
  pendingApproval?(task: BotTask, requestIds: ReadonlySet<string>): string | undefined
  pendingApprovalDetail?(task: BotTask, requestIds: ReadonlySet<string>, work: BotBoardWorkItem): BotBoardPendingApproval | null
  decideApproval?(
    task: BotTask,
    requestIds: ReadonlySet<string>,
    requestId: string,
    decision: "approve" | "reject",
    webContentsId: number
  ): void
  pendingFeatureApproval?(threadIds: readonly string[]): string | undefined
  pendingFeatureApprovalDetail?(threadIds: readonly string[], work: BotBoardWorkItem): BotBoardPendingApproval | null
  decideFeatureApproval?(
    threadIds: readonly string[],
    requestId: string,
    decision: "approve" | "reject",
    webContentsId: number
  ): void
  subscribeWorkQuestionChanges?(listener: (threadId: string) => void): () => void
  subscribeApprovalChanges?(listener: (registeredId?: string) => void): () => void
  notifyBoardHandoff?(event: ReturnType<BotStore["boardHandoffsSince"]>[number]): void
  notifyTaskReminder?(reminder: BotTaskReminder): void
  scheduleObservationPublication?: {
    persist(bot: BotDefinition, publication: BotScheduledWorkPublication): string | null | void
    announce(publication: BotScheduledWorkPublication): Promise<void>
  }
  desktopWorkScheduleDirectory?(work: BotWorkItem): { path: string; incarnation?: string } | undefined
  /** Existing thread mutation guard; metadata only, never creates or runs a thread. */
  renameWork?(work: BotWorkItem, commit: () => BotWorkItem, lease?: ThreadMutationLease): Promise<BotWorkItem>
  browser?: boolean
  workspaces?: BotWorkWorkspacePort
  refreshProjectFeatures?(projectId: string): Promise<void>
  reportProjectBindingChange?(projectId: string): Promise<void>
  boardProjects?(ids?: readonly string[]): Promise<readonly BotBoardProject[]>
  prepareProjectMainThread?(bot: BotDefinition, config: BotProjectConfig, workspace: BotWorkWorkspace): void
  validateSkillSelection?(selection: BotSkillSelection, bot: BotDefinition): Promise<void>
  /** Existing workflow/coordinator managers remain authoritative, including durable pending results. */
  hasPendingWork?(threadIds: readonly string[], options?: { allowPendingCoordinatorNotifications?: boolean }): Promise<boolean>
  /** Synchronous archive fence for existing Team conversations; no worker lifecycle changes. */
  hasPendingCoordinator?(threadIds: readonly string[]): boolean
  /** Cancel only this conversation's detached work through the existing managers. */
  cancelBackground?(threadId: string): void | Promise<void>
  /** Retire the exact browser scope of a permanently deleted work. */
  removeWorkBrowser?(scope: string): Promise<void>
  releaseProjectBrowser?(scope: string): Promise<void>
  scheduleWorkBrowserRelease?(scope: string, publicationId: string, eligible: () => boolean,
    onDelivered?: (start: () => void) => () => void): void
  /** Release only a removed member's browser ownership in this group; rejoining remains allowed. */
  removeGroupMemberBrowser?(groupId: string, botId: string): void | Promise<void>
  cancelCommands?(threadId: string, ids: readonly string[]): Promise<void>
  cancelBackgroundCommands?(commandIds: readonly string[]): void | Promise<void>
  cancelWorkflowInstances?(runs: readonly BotWorkflowReference[]): Promise<void>
  reconcileWorkflows?(runs: readonly BotWorkflowReference[]): Promise<void>
  acknowledgeWorkflowNotification?(task: BotTask, run?: WorkflowRunReference): Promise<void>
  recover?(threadIds: string[], signal: AbortSignal, workflowThreads: ReadonlySet<string>): Promise<void>
  /** Claim the existing runtime's thread lease before changing durable task state. */
  acquire(bot: BotDefinition, task: BotTask, work?: BotWorkItem): BotRunLease | null
  onAvailable(listener: () => void): () => void
  onSettled?(
    task: BotTask,
    state: BotTaskState,
    result?: string,
    files?: BotDeliveredFile[],
    publicContribution?: boolean
  ): void
}

type BotChangeDetail = Omit<BotChangeEvent, "hostId" | "revision">
type BotProfileUpdateReceipt = BotDefinition & {
  changes: { name: boolean; instructions: boolean }
}

export function featureBoardStatus(status: CatalogFeature["featureStatus"]): "todo" | "in_progress" | "done" | undefined {
  switch (status) {
    case "not_started": return "todo"
    case "in_progress":
    case "blocked":
    case "warning":
    case "error":
    case "skipped": return "in_progress"
    case "done":
    case "archived": return "done"
    case "unknown":
    case undefined: return undefined
  }
}

// Keep the filter that selected each person until the model commits the recipients.
type ReplyCandidate = { businessRole?: string; legacyLabels?: string[]; manual?: boolean }

function memberLabels(member?: { name: string; nickname?: string }): string[] {
  if (!member) return []
  return member.nickname ? [member.name, member.nickname] : [member.name]
}

/** No Electron or renderer dependency. The host owns the queue even with no open workspace. */
export class LocalBotHost {
  readonly featureStages = new Map<string, Pick<BotWorkFeatureSnapshot,
    "stageName" | "stageStatus" | "featureStatus" | "updatedAt">>()
  private featureBoardProjection?: (projectId: string, slug: string) => BotWorkFeatureSnapshot
  setFeatureBoardProjection(project: (projectId: string, slug: string) => BotWorkFeatureSnapshot): void {
    this.featureBoardProjection = project
  }
  readonly featureTurns = new BotFeatureTurns()
  private readonly boardLifecycle: BotWorkBoardLifecycle
  readonly board: TaskBoardService
  private readonly active = new Map<
    string,
    {
      botId: string
      task: BotTask
      connectorAccess?: { revision: number; ids: string[] | null }
      lease: BotRunLease
      controller: AbortController
      done: Promise<void>
      steered: Set<string>
      launchedCommands: Set<string>
      preparingSteers: Set<string>
      steeringReady: boolean
      imWait?: { promise: Promise<void>; resume: () => void }
      keepDesktopQuestion?: boolean
      browserHelp?: import("./browser").BotBrowserHelp
      workReviewCommitted?: true
      acceptedSubmissions?: Map<string, BotWorkAcceptance>
      groupUpdateReviews?: Map<string, Promise<void>>
      lastGroupUpdate?: string
      replyContext?: { source: BotTask["mockSource"]; candidates: Map<string, ReplyCandidate> }
      reportedDeadlineForWait?: boolean
      boardFiles?: BotBoardAttachment[]
      boardDelivered?: true
      startRevisionReview?: () => void
    } & PendingWorkUpdate
  >()
  private readonly deletions = new Map<string, Promise<void>>()
  private readonly workDeletions = new Map<string, Promise<BotWorkDeletionReceipt>>()
  private readonly commandCancellations = new Map<
    string,
    { threadId: string; done: Promise<void> }
  >()
  private readonly listeners = new Set<(event: BotChangeEvent) => void>()
  private readonly reportDeliveryListeners = new Set<(receiptId: string) => void>()
  private readonly unsubscribe: () => void
  private readonly lifecycle = new AbortController()
  private readonly recovery?: BotThreadRecovery
  private stopping = false
  private faulted = false
  private scheduled = false
  private yieldBeforePump = false
  private settlementSlice?: { deadline: number; nextTurn: Promise<void> }
  private admissionExcluded: Set<string> | undefined
  private mockDelivering: Promise<void> | null = null
  private scheduleTimer: ReturnType<typeof setTimeout> | undefined
  private combinedReviewAt?: number
  private schedulePublicationRetryAt: number | undefined
  private readonly schedulePublicationRetries = new Map<string, { failures: number; at?: number }>()
  private changeRevision = 0
  private boardEventCursor: number
  private lastHistoryMaintenance = -Infinity
  // A tool may wake this queue, but its expiring call scope must not own a new Bot run.
  private readonly pumpInHostContext = AsyncResource.bind(() => {
    if (this.stopping || this.faulted) {
      this.scheduled = false
      return
    }
    // A wake already queued by a receipt/listener must not bypass a requested yield.
    if (this.yieldBeforePump) {
      this.yieldBeforePump = false
      setImmediate(this.pumpInHostContext)
      return
    }
    this.scheduled = false
    try {
      this.pump()
    } catch (error) {
      this.faulted = true
      this.reportError(error)
    }
  })

  constructor(
    private readonly store: BotStore,
    private readonly runtime: BotRunPort,
    private readonly concurrency = 2,
    private readonly reportError: (error: unknown) => void = console.error,
    private readonly nextSchedule?: (input: BotScheduleInput & Pick<BotSchedule, "taskWakeup">, from: Date) => string | null,
    private readonly mockTransport: BotMockTransport = { send: async () => "sent" }
  ) {
    // Production disables only the Host-wide cap; thread/resource ownership still applies.
    if (
      concurrency !== Number.POSITIVE_INFINITY &&
      (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16)
    )
      throw new Error("Invalid Bot concurrency")
    this.boardEventCursor = runtime.notifyBoardHandoff ? store.boardEventCursor() : 0
    this.boardLifecycle = new BotWorkBoardLifecycle(store)
    this.registerCompletionVerifier("feature_all_done", async ({ work }) => {
      if (!work.projectId || !work.featureSlug) return { verified: false, reason: "任务未关联项目特性" }
      const { inspectHarnessManagedFeatureStatus } = await import("../harness-board/service")
      const state = await inspectHarnessManagedFeatureStatus(work.projectId, work.featureSlug)
      return state.featureStatus === "done"
        ? { verified: true, evidence: `项目特性「${work.featureSlug}」全部阶段已完成` }
        : { verified: false, reason: "项目特性仍有未完成阶段" }
    })
    this.board = new TaskBoardService(store, ids => this.readBoardProjects(ids),
      () => this.runningBoardWorks(), () => this.pendingApprovalWorkIds(), work =>
        work.projectId && work.featureSlug ? this.featureBoardProjection?.(work.projectId, work.featureSlug) : undefined)
    store.setDeferredCleanup(runtime.reclaimImageInputs?.bind(runtime))
    store.attachmentEndpoint = (bot, work, hasImages, frozenModelId) => {
      if (frozenModelId) return resolveAttachmentEndpoint(frozenModelId, true, hasImages)
      const metadata = work?.conversation ? JSON.parse(getThreadCore(work.threadId)?.metadata || "{}") : undefined
      const selected = work?.conversation ? botWorkFollowsGlobalModel(metadata) ? undefined : metadata.model : bot.modelRef
      const fallback = selected ? undefined : getAvailableModelConfigOrDefault()
      const requested = selected || (fallback ? toModelRef(fallback) : undefined)
      const pinned = (work?.conversation ? botWorkModelRoutingMode(metadata) === "pinned" : !!bot.modelRef) ||
        getGlobalRoutingMode() === "pinned"
      return resolveAttachmentEndpoint(requested, pinned, hasImages)
    }
    store.attachmentTextBudget = (endpoint, images, userTextChars, workId) =>
      modelAttachmentTextBudget(endpoint, images, userTextChars, undefined, botContextBudgetForRun(workId))
    store.recover()
    for (const id of store.contexts.disconnectedMainBots()) store.contexts.releaseDisconnectedMain(store.getBot(id))
    if (runtime.scheduleObservationPublication) store.settleQueuedScheduledWorkObservations()
    const unsubscribeAvailable = runtime.onAvailable(() => { this.admissionExcluded = undefined; this.wake() })
    const unsubscribeQuestions = runtime.subscribeWorkQuestionChanges?.(threadId => {
      if (this.stopping) return
      if (this.store.features.activeFeatureProjects().length) this.featureBoardChanged()
      for (const run of this.active.values()) {
        if (run.task.threadId !== threadId || !botTaskWorkFamily(run.task)) continue
        this.refreshBoardWait(run.task)
        this.changed()
      }
    })
    const unsubscribeApprovals = runtime.subscribeApprovalChanges?.(registeredId => {
      if (this.stopping) return
      if (this.store.features.activeFeatureProjects().length) this.featureBoardChanged()
      for (const { task, lease, controller } of this.active.values()) {
        if (!lease.approvalRequestIds?.size || (registeredId && !lease.approvalRequestIds.has(registeredId)) ||
            controller.signal.aborted || task.mockSource || !botTaskWorkFamily(task)) continue
        this.refreshBoardWait(task)
        this.changed()
      }
    })
    const unsubscribeFeatures = runtime.refreshProjectFeatures && observeHarnessFeatureCatalogReads(() =>
      (id, _slugs, isCurrent, runs) => this.syncProjectFeatures(id, runs, isCurrent).catch(this.reportError))
    this.unsubscribe = () => {
      unsubscribeFeatures?.()
      unsubscribeAvailable()
      unsubscribeQuestions?.()
      unsubscribeApprovals?.()
    }
    this.wake()
    this.armSchedules()
    if (runtime.boardProjects && store.listProjectConfigs().length)
      void this.readBoardProjects().then(() => { if (!this.stopping) this.changed() }).catch(reportError)
    if (runtime.recover)
      this.recovery = new BotThreadRecovery(store, runtime.recover.bind(runtime), this.lifecycle.signal,
        () => this.wake(), reportError)
  }

  private requireRunning(): void {
    if (this.stopping) throw new BotError("STOPPING", "应用正在退出，请稍后重试")
    if (this.faulted)
      throw new BotError("CONFLICT", "Bot 状态未能可靠保存，已暂停新任务；请检查本机存储后重启应用")
  }

  /** Project panels recheck the binding before accessing an existing task's pages. */
  browserScope(id: string): string {
    this.requireRunning()
    if (id.startsWith("project-") || id.startsWith("work-")) {
      const project = id.startsWith("project-")
      const [target, botId, task, extra] = id.slice(project ? 8 : 5).split("--")
      if (!target || !botId || extra !== undefined || (!project && task !== undefined))
        throw new BotError("INVALID_INPUT", "工作浏览器目标无效")
      if (project && task === undefined) {
        this.getBot(botId)
        this.requireProjectThread(botId, target)
        return id
      }
      const work = this.getWork(botId, task ?? target, project ? target : undefined)
      if (work.deletionPending || work.deletionCommitted)
        throw new BotError("CONFLICT", "任务正在删除或已删除，无法操作浏览器。")
      const { source } = work
      if (source && source.transport !== "im")
        throw new BotError("CONFLICT", "模拟渠道不开放本机浏览器")
      return botWorkBrowserScope(work.id, botId)
    } else if (id.startsWith("im-")) {
      const [bindingId, botId, executorId, threadId, extra] = id.slice(3).split("--")
      const binding = this.imGateway.binding(bindingId)
      if (
        !bindingId || !botId || extra || !binding || binding.binding.botId !== botId ||
        (threadId !== undefined &&
          (!threadId.startsWith("im-peer-") || !threadId.endsWith(`-${executorId}`)))
      )
        throw new BotError("INVALID_INPUT", "群浏览器目标无效")
      this.getBot(botId)
      if (executorId !== undefined) this.getBot(executorId)
    } else if (id.startsWith("group-")) {
      const [groupId, memberId, extra] = id.slice(6).split("--")
      if (!memberId || extra) throw new BotError("INVALID_INPUT", "请选择要查看的群成员浏览器")
      this.getGroupMember(groupId, memberId)
    } else {
      this.getBot(id)
    }
    return id
  }

  /** A verified personal IM audience is also visible from its owner's desktop conversation. */
  hasPersonalBrowserScope(viewer: string, scope: string): boolean {
    if (!scope.startsWith("im-")) return false
    const [bindingId, ownerId] = scope.slice(3).split("--")
    return ownerId === viewer &&
      this.imGateway.binding(bindingId)?.binding.botId === viewer &&
      this.imGateway.isPersonalBinding(bindingId)
  }

  getGroupMember(groupId: string, botId: string): BotDefinition {
    const group = this.getGroup(groupId)
    if (!group.memberIds.includes(botId)) throw new BotError("CONFLICT", "成员已离开此群")
    return this.getBot(botId)
  }

  /** The user's retained group history outlives its current member list. */
  getGroup(groupId: string): BotGroup {
    this.requireRunning()
    const group = this.store.getGroup(groupId)
    if (group.deleting) throw new BotError("CONFLICT", "群聊正在删除")
    return group
  }

  /** Selected group identity facts only; never read history or publish a group message. */
  getGroupReference(groupId: string, botId: string, source: "app" | "zhaohu" = "app") {
    this.requireRunning()
    return this.store.getGroupReference(groupId, botId, source)
  }

  listBotIds(): string[] {
    this.requireRunning()
    return this.store.listBots().map((bot) => bot.id)
  }

  snapshot(): BotSnapshot {
    if (this.stopping) throw new BotError("STOPPING", "应用正在退出，请稍后重试")
    const { attention } = this.getImNotificationSettings()
    const personalIm = this.store.imGateway.personalStatuses()
    const linked = new Map(personalIm.filter(dm => dm.dmGroup).map(dm => [dm.dmGroup!.id, dm]))
    const imConversations = this.store.imGateway.groupConversations()
    for (const group of imConversations) {
      const dm = linked.get(group.id)
      if (dm && dm.botId === group.botId && group.state === "active" && dm.dmGroup?.version === group.bindingVersion)
        group.ownerDm = { connected: dm.connected }
    }
    return {
      host: {
        id: LOCAL_BOT_HOST_ID,
        kind: "local",
        name: "本机",
        protocolVersion: BOT_PROTOCOL_VERSION,
        capabilities: {
          browser: Boolean(this.runtime.browser),
          groups: true,
          schedules: Boolean(this.nextSchedule)
        }
      },
      revision: this.store.revision(),
      bots: this.store.listBots(),
      tasks: this.store.recentTasks(true),
      schedules: this.store.schedulesWithPendingOccurrences(),
      groups: this.store.groups(),
      activities: this.store.activities(),
      workActivity: this.store.workActivities(),
      personalIm,
      imAttention: attention,
      imConversations,
      projectConversations: this.projectConversations(),
      backgroundThreads: [...new Set([
        ...this.store.activeCommandThreads(true),
        ...this.store.workflowThreadIds()
      ])],
      collaborationThreads: this.store.stoppableCollaborationThreads()
    }
  }

  private projectConversations(): NonNullable<BotSnapshot["projectConversations"]> {
    const activityByThread = this.store.projectConversationActivity()
    return this.store.listProjectConfigs().flatMap(config => {
      const projectName = this.boardProjectNames.get(config.projectId)
      if (!projectName) return []
      const group = config.imChannels?.find(channel => channel.channelType === "group")
      const threadId = config.mainThreadId ?? this.store.projectMainThreadId(config)
      const activity = activityByThread.get(threadId)
      return [{ projectId: config.projectId, projectName, spaceId: config.spaceId, botId: config.defaultBotId,
        threadId, groupLabel: group?.label, groupConnected: group?.connected, activity, unread: activity?.unread }]
    })
  }

  workspaceCatalog() {
    if (this.stopping) throw new BotError("STOPPING", "应用正在退出，请稍后重试")
    return this.store.workspaceCatalog()
  }

  hasUnread(): boolean {
    if (this.stopping) throw new BotError("STOPPING", "应用正在退出，请稍后重试")
    return this.store.hasUnread()
  }

  groupReplyAllowed(task: BotTask) {
    return this.store.im.groupReplyAllowed(task)
  }
  setGroupPublicationMode(botId: string, bindingId: string, mode?: import("../../shared/bots/im-channel").BotGroupPublicationMode) {
    this.requireRunning()
    this.store.setGroupPublicationMode(botId, bindingId, mode)
    this.changed()
  }
  pendingQuestionGroupTarget(taskId: string, requestId: string) {
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted) return null
    const request = this.runtime.pendingUserInput?.(run.task)
    if (!canAnswerWorkRequest(request, run.task) || request.requestId !== requestId || request.kind) return null
    const addressed = botInteractionRoutes.addressedQuestion(request.threadId, requestId)
    if (addressed?.addressed && addressed.durableBindingId && addressed.addressed.taskId === taskId) {
      const group = this.imGateway.binding(addressed.durableBindingId)
      if (!group || group.binding.conversationKey !== addressed.conversationKey) return null
      return { request, target: { ...group, title: addressed.addressed.groupName, conversationKey: addressed.conversationKey }, directed: true }
    }
    const target = this.store.questionGroupTarget(run.task)
    return target && { request, target }
  }

  stageDetails(botId: string, source: import("../../shared/bots/im-channel").BotGroupStageSource) {
    return this.store.stageDetails(botId, source)
  }
  shareStage(botId: string, source: import("../../shared/bots/im-channel").BotGroupStageSource, bindingId: string,
    version: number, fingerprint: string) {
    return this.updateImState(() => this.store.shareStage(botId, source, bindingId, version, fingerprint))
  }
  shareDetails(botId: string, workId: string, messageId: string) {
    return this.store.shareDetails(botId, workId, messageId)
  }
  shareWorkResult(botId: string, workId: string, messageId: string, bindingId: string, attachmentIndexes?: number[], expectedVersion?: number) {
    this.requireRunning()
    return this.store.shareWorkResult(botId, workId, messageId, bindingId, attachmentIndexes, expectedVersion)
  }
  groupSpeakers(botId: string, bindingId: string, version: number, ids: string[]) {
    this.requireRunning()
    return this.store.groupSpeakers(botId, bindingId, version, ids)
  }
  groupTurnContext(task: BotTask) {
    return this.store.groupTurnContext(task)
  }
  imMessageReply(botId: string, bindingId: string, messageId: string) {
    this.requireRunning()
    return this.store.imMessageReply(botId, bindingId, messageId)
  }
  sendImConversation(botId: string, bindingId: string, requestId: string, text: string,
    intent: import("../../shared/bots/im-channel").BotGroupComposerIntent = "group", inputFileIds?: string[],
    workReference?: BotWorkReference, quote?: import("../../shared/bots/message-reply").BotImMessageReply,
    mentionMemberRefs?: string[], mentionLabels?: string[], selectionVersion?: number) {
    this.requireRunning()
    if (mentionLabels !== undefined && (!Array.isArray(mentionLabels) || mentionLabels.length !== mentionMemberRefs?.length ||
        !mentionLabels.every(label => typeof label === "string" && label.trim() && label.length <= 256)))
      throw new BotError("INVALID_INPUT", "群成员名称已变化，请重新选择。")
    if (mentionMemberRefs !== undefined) {
      this.checkGroupMentions(mentionMemberRefs)
      if ((intent === "app" || selectionVersion !== undefined) &&
          this.store.desktopWorkGroup(botId, bindingId).scope.grantVersion !== selectionVersion)
        throw new BotError("CONFLICT", "群连接已变化，请重新选择成员。")
    }
    if (intent === "app" || intent === "sync") {
      this.notifyUserMessageAccepted(this.store.sendAppGroupConversation(botId, bindingId, requestId, text, intent, inputFileIds, workReference, quote, mentionMemberRefs, mentionLabels))
      return
    }
    if (intent !== "group") throw new BotError("INVALID_INPUT", "请选择消息的发送位置。")
    this.store.sendImConversation(botId, bindingId, requestId, text, inputFileIds, workReference, quote, mentionMemberRefs, mentionLabels)
    this.changed()
    this.wake()
  }
  imFileWorkspace(scope: BotImFileScope) {
    this.requireRunning()
    return this.store.imFileWorkspace(scope)
  }
  sendImGroupFile(scope: BotImFileScope, file: BotDeliveredFile) {
    this.requireRunning()
    return this.updateImState(() => this.store.im.publishSharedFile(scope, file))
  }
  imGroupFileStatuses(scope: BotImFileScope, files: { filePath: string; attachmentPath: string }[], callId: string) {
    this.requireRunning()
    return this.store.im.groupFileStatuses(scope, files, callId)
  }
  imAttachmentContext(botId: string, bindingId: string) {
    this.requireRunning()
    return this.store.imAttachmentContext(botId, bindingId)
  }
  retainImSelection(botId: string, bindingId: string, scope: string, inputs: import("./image-import").PrivateImageInput[]) {
    this.requireRunning()
    return this.store.retainImSelection(botId, bindingId, scope, inputs)
  }
  imConversationHistory(botId: string, id: string, before?: string) {
    return this.store.imConversationHistory(botId, id, before)
  }
  imConversationWorks(botId: string, id: string, cursor?: string, query?: string) {
    return this.withWorkExecution(this.store.imConversationWorks(botId, id, cursor, query))
  }

  memoryContext(
    botId: string,
    groupId?: string
  ): import("../../shared/bots/memory-scope").BotMemoryContext {
    this.getBot(botId)
    if (!groupId) return {}
    if (groupId.startsWith("im-")) {
      const route = this.store.imGateway.binding(groupId)
      if (!route || route.binding.botId !== botId || route.binding.kind !== "group")
        throw new BotError("NOT_FOUND", "群聊不属于当前 Bot")
      return { groupId: this.store.contexts.forBinding(botId, groupId)?.groupScopeId ?? groupId }
    } else if (groupId.startsWith("mock-")) {
      this.store.mock.get(botId, groupId.slice(5))
    } else if (!this.getGroup(groupId).memberIds.includes(botId)) {
      throw new BotError("NOT_FOUND", "Bot 不是当前群成员")
    }
    return { groupId }
  }

  subscribe(listener: (event: BotChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  memoryChanged(botId: string): void {
    if (!this.stopping) this.changed({ memoryBotId: botId })
  }

  featureBoardChanged(): void {
    if (!this.stopping) this.changed()
  }

  private changed(detail?: BotChangeDetail): void {
    try {
      this.changeRevision = this.store.revision()
    } catch (error) {
      if (!detail?.reminder) throw error
      // The committed transcript append has an exact identity independent of
      // the optional snapshot refresh. Still deliver it to resident chats.
      this.reportError(error)
    }
    if (this.runtime.notifyBoardHandoff) {
      for (const handoff of this.store.boardHandoffsSince(this.boardEventCursor)) {
        this.boardEventCursor = handoff.eventId
        try {
          this.runtime.notifyBoardHandoff(handoff)
        } catch (error) {
          this.reportError(error)
        }
      }
    }
    const event: BotChangeEvent = {
      hostId: LOCAL_BOT_HOST_ID,
      revision: this.changeRevision,
      workChanges: this.store.workInvalidations.take(),
      ...detail
    }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        this.reportError(error)
      }
    }
  }

  getBot(id: string): BotDefinition {
    this.requireRunning()
    const bot = this.store.getBot(id)
    if (bot.deleting) throw new BotError("CONFLICT", "Bot 正在删除，请完成删除后重试")
    return bot
  }

  connectorIdsForTask(taskId: string) {
    this.requireRunning()
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted) return []
    // Discovery, lookup and dispatch share this read until a host change (including revocation).
    const revision = this.store.revision()
    if (run.connectorAccess?.revision !== revision) {
      run.connectorAccess = { revision, ids: botConnectorIds(this.store, run.task) }
    }
    return run.connectorAccess.ids
  }

  /** Tool authority is the still-live host lease, never a model-supplied task or request key. */
  workToolSource(taskId: string): BotTask {
    this.requireRunning()
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted) throw new BotError("CONFLICT", "当前执行已停止")
    const task = this.store.getTask(taskId)
    if (task.mockSource) this.store.external(task.mockSource).execution(task)
    else {
      const work = task.workId ? this.store.getWork(task.botId, task.workId) : undefined
      if (task.origin.kind === "mock" || (work?.source && !usesBotMainThread(task.threadContext?.mode) &&
          !isAppGroupWorkRequest(task, work)))
        throw new BotError("CONFLICT", "外部渠道来源证明缺失")
    }
    if (botTaskGroupId(task)) throw new BotError("CONFLICT", "请在私聊主会话中管理独立工作")
    return task
  }
  assertOrdinaryWorkToolTarget(task: BotTask, workId: string): void {
    if (!this.store.workFeatureOwner(workId)) return
    this.store.assertWorkAudience(task, workId)
    throw new BotError("INVALID_INPUT", "这是项目特性。请通过 bot_feature_list 查找，并用 projectId 和 slug 调用 bot_feature_read 或 bot_feature_update。")
  }
  async renameWorkFromTool(
    source: { taskId: string; callId: string; key: string },
    workId: string,
    expectedVersion: number,
    title: string
  ): Promise<BotWorkItem> {
    const validate = () => {
      const task = this.workToolSource(source.taskId)
      if (task.workId || !this.store.hasWorkUserRequest(task.id))
        throw new BotError("CONFLICT", "只能从主对话的当前用户要求修改任务名称")
      const work = this.store.assertWorkAudience(task, workId)
      if (work.conversation?.origin === "existing") this.ordinaryThreadSource(source.taskId)
      return work
    }
    return this.renameManagedWork(validate(), () => {
      validate()
      return this.store.renameWork(source, workId, expectedVersion, title)
    })
  }
  async renameWorkFromDesktop(
    work: BotWorkItem, title: string, lease: ThreadMutationLease, verify?: () => void
  ): Promise<BotWorkItem> {
    this.requireRunning()
    return this.renameManagedWork(work, () => {
      this.requireRunning()
      verify?.()
      return this.store.renameDesktopWork(work, title)
    }, lease)
  }
  private async renameManagedWork(
    work: BotWorkItem, commit: () => BotWorkItem, lease?: ThreadMutationLease
  ): Promise<BotWorkItem> {
    if (!this.runtime.renameWork) throw new BotError("CONFLICT", "当前主机不支持修改任务名称")
    try {
      return await this.runtime.renameWork(work, commit, lease)
    } finally {
      // A native-title persistence failure can follow a committed work title.
      // Publish the true work state so both entrances can retry the synchronization.
      this.changed()
    }
  }
  async changeWorkFromTool(
    source: { taskId: string; callId: string; key: string },
    workId: string,
    version: number,
    action: "complete" | "continue"
  ) {
    const task = this.workToolSource(source.taskId)
    if (task.workId || !this.store.hasWorkUserRequest(task.id))
      throw new BotError("CONFLICT", "只有当前用户明确指令可以完成或继续工作")
    const pending = action === "complete" ? await this.pendingWork(task.botId, workId) : false
    this.workToolSource(source.taskId)
    if (!this.store.hasWorkUserRequest(task.id))
      throw new BotError("CONFLICT", "当前用户指令已不可用")
    const work = this.store.assertWorkAudience(task, workId)
    if (action === "continue" && work.dispatchStopped && work.conversation?.origin === "existing")
      this.ordinaryThreadSource(task.id)
    const result = this.store.changeWork(
      task.botId,
      workId,
      version,
      source.callId,
      action,
      source,
      pending
    )
    this.changed()
    this.wake()
    return result
  }
  stopWorkFromTool(
    source: { taskId: string; callId: string; key: string },
    workId: string,
    expectedVersion: number
  ) {
    const task = this.workToolSource(source.taskId)
    const target = this.store.assertWorkAudience(task, workId)
    if (target.conversation?.origin === "existing") this.ordinaryThreadSource(task.id)
    const revision = this.store.revision()
    const receipt = this.store.requestWorkStop(source, workId, expectedVersion)
    const current = this.store.getWork(receipt.botId, workId)
    // A lost Stop reply must never cancel work the user has since continued.
    if (!current.dispatchStopped || current.version !== receipt.version)
      throw new BotError("CONFLICT", "原停止请求已处理，任务已有后续操作；未重复停止，请查看当前状态")
    this.stopConversationRuns(receipt.botId, undefined, workId, "work", revision)
    const stopped = this.store.getWork(receipt.botId, workId)
    return {
      ...receipt,
      cleanupPending: stopped.backgroundBusy ||
        this.store.pendingWorkFamily(receipt.botId, workId).length > 0
    }
  }
  pauseWorkReviewFromTool(
    source: BotConversationToolSource,
    workId: string,
    expectedVersion: number
  ) {
    this.workToolSource(source.taskId)
    const receipt = this.store.requestWorkReviewPause(source, workId, expectedVersion)
    this.changed()
    this.wake()
    return receipt
  }
  sendWork(
    source: BotWorkDispatchSource,
    workId: string,
    message: string,
    expectedVersion?: number,
    inputFileIds?: readonly string[]
  ) {
    if (inputFileIds?.length) throw new BotError("CONFLICT", "转交原文件需要用户确认")
    const task = this.workToolSource(source.taskId)
    if (!this.store.hasWorkUserRequest(task.id))
      throw new BotError("CONFLICT", "只有当前用户明确指令可以转达工作消息")
    const result = this.store.sendWork(source, workId, message, expectedVersion, inputFileIds)
    return this.publishWorkSend(result)
  }

  private publishWorkSend(result: BotTask): BotTask {
    this.changed()
    // A replay returns the original admission receipt, not the current state.
    // Never run preparation again for an already consumed or rejected entry.
    this.steerUserMessage(this.store.getTask(result.id))
    this.wake()
    return result
  }
  async sendWorkWithFiles(
    source: BotWorkDispatchSource, workId: string, message: string,
    expectedVersion: number | undefined, inputFileIds: readonly string[]
  ) {
    if (!this.store.hasWorkUserRequest(this.workToolSource(source.taskId).id))
      throw new BotError("CONFLICT", "只有当前用户明确指令可以转达工作消息")
    return this.withVerifiedWorkInputs(source, workId, inputFileIds,
      () => this.store.workSendReceipt(source, workId, message, expectedVersion, inputFileIds),
      (pins, approval) => this.store.sendWork(source, workId, message, expectedVersion, inputFileIds, pins, approval),
      admitted => this.publishWorkSend(admitted))
  }
  private readonly originalPrompts = new AsyncKeyedLock()
  private readonly declinedOriginals = new WeakMap<AbortSignal, Set<string>>()

  // Admit siblings before workspace resolution can reorder them. Recheck the
  // active source and the actual file grant when the dialog reaches the front.
  private beginWorkTransfer(task: BotTask, ids: readonly string[]) {
    const signal = this.active.get(task.id)!.controller.signal
    const denied = this.declinedOriginals.get(signal) ?? new Set<string>()
    this.declinedOriginals.set(signal, denied)
    if (ids.some(id => denied.has(id)))
      throw new WorkOriginalDeclined("尚未获得授权，请勿再次请求转交原文件。")
    return signal
  }

  private async approveWorkOriginals(task: BotTask, ids: readonly string[], title: string,
    existing: boolean, signal: AbortSignal) {
    // Only the dialogs are serialized. File checks and dispatch stay independent.
    return this.originalPrompts.withKey(task.id, async () => {
      signal.throwIfAborted()
      this.workToolSource(task.id)
      const request = this.store.workTransferRequest(task.id, ids)
      const parts = task.origin.kind === "user" ? task.origin.attachmentSubmission?.parts : undefined
      const order = parts?.flatMap(part => part.type === "attachment" ? [part.attachmentId] : []) ?? []
      const files = request.files.map(file => {
        const position = order.indexOf(file.id)
        const prefix = position < 0 ? "" : "消息中第 " + (position + 1) + " 个附件　"
        return prefix + file.file.filename + "（" + file.file.size.toLocaleString() + " 字节）"
      })
      const allowed = await this.runtime.confirmWorkOriginals?.({
        bot: this.getBot(task.botId).name, title, existing, files
      }, signal)
      signal.throwIfAborted()
      this.workToolSource(task.id)
      if (allowed !== true) {
        for (const id of ids) this.declinedOriginals.get(signal)!.add(id)
        throw new WorkOriginalDeclined("未转交原文件。请继续聊天，不要重试或改用文件路径。")
      }
      return request
    }, signal)
  }

  private async withVerifiedWorkInputs<T>(
    source: BotWorkDispatchSource, workId: string, inputFileIds: readonly string[],
    replay: () => T | undefined, commit: (pins?: ReadonlyMap<string, string>, approval?: string) => T,
    onCommit: (receipt: T) => void
  ) {
    const task = this.workToolSource(source.taskId)
    const receipt = replay()
    if (receipt) return receipt
    const signal = this.beginWorkTransfer(task, inputFileIds)
    const targetTitle = this.getWork(task.botId, workId).title
    const { files, fingerprint } = await this.approveWorkOriginals(task, inputFileIds, targetTitle, true, signal)
    const dispatch = (pins?: ReadonlyMap<string, string>) => {
      if (this.getWork(task.botId, workId).title !== targetTitle)
        throw new BotError("CONFLICT", "目标任务已变化，请重新确认")
      return commit(pins, fingerprint)
    }
    const transfers = new Set(files.filter(file => botInputNeedsLifetimePin(file, workId)).map(file => file.id))
    if (!transfers.size) {
      await verifyInputFiles(files, signal)
      signal.throwIfAborted()
      this.workToolSource(source.taskId)
      const prior = replay()
      if (prior) return prior
      const admitted = dispatch()
      onCommit(admitted)
      return admitted
    }
    const target = this.getWork(task.botId, workId)
    return withThreadRunMutationLock(target.threadId, async () => {
      signal.throwIfAborted()
      const prior = replay()
      if (prior) return prior
      const work = this.getWork(task.botId, workId)
      if (work.threadId !== target.threadId) throw new BotError("CONFLICT", "原任务会话已变化")
      const destination = workInputPinStorage(work)
      const createdPaths = new Set<string>()
      const pinnedInputs = new Map<string, string>()
      let admitted: T
      try {
        for (const file of files) {
          if (transfers.has(file.id))
            pinnedInputs.set(file.id, await pinTransferredBotInputFile(file, destination, signal, createdPaths))
          else await verifyInputFiles([file], signal)
        }
        signal.throwIfAborted()
        this.workToolSource(source.taskId)
        admitted = dispatch(pinnedInputs)
      } catch (error) {
        await Promise.all([...createdPaths].map(path => realpath(path).then(async actual => {
          if (actual === path) await rm(path, { force: true })
        }).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.reportError(error)
        })))
        throw error
      }
      onCommit(admitted)
      return admitted
    })
  }
  beginInputPreparation(runTaskId: string, inputTaskId: string): void {
    const run = this.workToolSource(runTaskId)
    const input = this.store.getTask(inputTaskId)
    if (run.botId !== input.botId || run.threadId !== input.threadId ||
        (input.id !== run.id && input.state !== "queued" && input.injectedInto !== run.id))
      throw new BotError("CONFLICT", "输入不属于当前运行")
    this.store.beginInputPreparation(inputTaskId)
  }
  recordPreparedInput(runTaskId: string, inputTaskId: string, body: string | null): void {
    const run = this.workToolSource(runTaskId)
    const input = this.store.getTask(inputTaskId)
    if (run.botId !== input.botId || run.threadId !== input.threadId ||
        (input.id !== run.id && input.state !== "queued" && input.injectedInto !== run.id))
      throw new BotError("CONFLICT", "附件输入不属于当前运行")
    const revision = this.store.revision()
    this.store.recordPreparedInput(inputTaskId, body)
    if (revision !== this.store.revision()) this.changed()
  }
  armWorkResultReview(taskId: string, incarnation: string, unified = false, onRevision?: () => void): boolean {
    const task = this.workToolSource(taskId)
    if (task.boundBoardStatus === "in_review") {
      // A question must not replace the approved publication or start another parent turn.
      this.active.get(taskId)!.startRevisionReview = () => {
        if (this.store.armWorkResultReview(taskId, incarnation, true, unified)) onRevision?.()
      }
      return false
    }
    const revision = task.origin.kind === "user" && task.requestId.startsWith("board-reject-")
    return this.store.armWorkResultReview(taskId, incarnation, revision, unified)
  }
  workResultReviewActiveForExecution(taskId: string): boolean {
    this.requireRunning()
    return this.store.workResultReviewActiveForExecution(taskId)
  }
  recordWorkResultEvidence(taskId: string, input: Parameters<BotStore["recordWorkResultEvidence"]>[1]): void {
    this.workToolSource(taskId)
    this.store.recordWorkResultEvidence(taskId, input)
  }
  workResultReview(taskId: string) {
    this.workToolSource(taskId)
    return this.store.getWorkResultReview(taskId)
  }
  peerCompletionCandidate(taskId: string) {
    return this.store.peerCompletionCandidate(this.workToolSource(taskId))
  }
  continuePeerSubmission(taskId: string, input: { gap: string; instruction: string }) {
    this.workToolSource(taskId)
    if (this.active.get(taskId)?.acceptedSubmissions?.size)
      throw new BotError("CONFLICT", "本轮已验收，不能再发起补修。")
    const receipt = this.store.continuePeerSubmission(taskId, input)
    this.changed()
    this.wake()
    return receipt
  }
  /** A review tool can stage the exact submission, never change the live task directly. */
  acceptWorkResult(taskId: string, workId: string, expectedVersion: number) {
    const task = this.workToolSource(taskId)
    const candidate = task.origin.kind === "bot"
      ? this.store.peerCompletionCandidate(task)
      : this.store.getWorkResultReview(taskId)?.completionCandidates.find(item => item.workId === workId && item.expectedVersion === expectedVersion)
    if (!candidate || candidate.workId !== workId || candidate.expectedVersion !== expectedVersion)
      return { accepted: false, retryable: false, action: "leave_open" }
    const run = this.active.get(taskId)!
    run.acceptedSubmissions ??= new Map()
    run.acceptedSubmissions.set(workId, { workId, expectedVersion, executionTaskId: candidate.executionTaskId })
    return { workId, staged: true, pendingDelivery: true }
  }
  recordWorkResultServiceReady(taskId: string, serviceId: string, reason: string, inspected?: BotWorkResultCommandReference) {
    this.workToolSource(taskId)
    const result = this.store.recordWorkResultServiceReady(taskId, serviceId, reason, inspected)
    this.changed()
    this.wake()
    return result
  }
  commitWorkResultReview(
    taskId: string,
    decision: BotWorkResultDecision | null,
    selected: readonly BotWorkResultAttachmentReference[],
    inspectedCommands: readonly BotWorkResultCommandReference[] = [],
    alternative?: BotWorkResultReviewAlternative,
    response?: { messageId: string; finalText: string; serviceIds?: string[]; filesSelected?: true },
    reportRejectionInCurrentTurn = false
  ) {
    this.workToolSource(taskId)
    const accepted = this.active.get(taskId)?.acceptedSubmissions
    const receipt = this.store.commitWorkResultReview(taskId, decision, selected, inspectedCommands, alternative,
      response && accepted?.size ? { ...response, accepted: [...accepted.values()] } : response, reportRejectionInCurrentTurn)
    this.active.get(taskId)!.workReviewCommitted = true
    this.changed()
    this.wake()
    return receipt
  }
  markWorkDelivery(taskId: string, callId: string, disposition: { interim?: boolean; selectionReason?: string }) {
    this.workToolSource(taskId)
    this.store.markWorkDelivery(taskId, callId, disposition)
    this.changed()
    this.wake()
  }
  pendingResultConfirmation(taskId: string) {
    this.workToolSource(taskId)
    return this.store.pendingResultConfirmation(taskId)
  }
  resolveResultConfirmation(taskId: string, approved: boolean) {
    this.workToolSource(taskId)
    this.store.resolveResultConfirmation(taskId, approved)
    this.changed()
    this.wake()
  }
  workResultPublication(taskId: string, refreshUnwritten = false) {
    this.workToolSource(taskId)
    return this.store.getWorkResultPublication(taskId, refreshUnwritten)
  }
  hasPublishedWorkResultMessage(input: Parameters<BotStore["hasPublishedWorkResultMessage"]>[0]): boolean {
    this.requireRunning()
    return this.store.hasPublishedWorkResultMessage(input)
  }
  acknowledgeWorkResultPublication(taskId: string, onBoardMilestone?: () => void) {
    this.workToolSource(taskId)
    const first = this.store.acknowledgeWorkResultPublication(taskId, this.runtime.scheduleWorkBrowserRelease
      ? (packet, receipts) => {
          try { this.releaseDeliveredWorkBrowser(packet, receipts) } catch (error) { this.reportError(error) }
        } : undefined, onBoardMilestone)
    try { this.changed() } catch (error) { this.reportError(error) }
    this.wake()
    return first
  }
  private releaseDeliveredWorkBrowser(packet: BotWorkResultPublication, receipts?: readonly string[]): void {
    if (!packet.id.endsWith("-final") || !["ready", "reported"].includes(packet.kind) ||
        packet.unavailableDependency || packet.serviceIds?.length || receipts?.length === 0 ||
        (packet.groupAudience?.reply && !receipts)) return
    const { botId } = packet
    const messageId = packet.responseMessageId ?? packet.id
    const onDelivered = receipts ? (start: () => void) => {
      const ids = new Set(receipts)
      const check = (id: string) => {
        if (ids.has(id) && this.store.im.reportReceiptsDelivered(receipts)) {
          this.reportDeliveryListeners.delete(check)
          start()
        }
      }
      this.reportDeliveryListeners.add(check)
      check(receipts[0])
      return () => { this.reportDeliveryListeners.delete(check) }
    } : undefined
    // One delivery can settle multiple independent browser scopes.
    for (const source of packet.sources ?? [packet]) {
      const { workId, workThreadId, executionTaskId, requestTaskId, incarnation } = source
      const identity = { id: packet.id, executionTaskId, requestTaskId, incarnation }
      this.runtime.scheduleWorkBrowserRelease?.(botWorkBrowserScope(workId, botId), packet.id, () => {
        if (this.stopping) return false
        const work = this.store.getWork(botId, workId)
        const delivered = (work.resultPublicationId === messageId && !!work.resultConclusion &&
          ["ready", "reported"].includes(work.resultConclusion.kind)) ||
          (work.completionPolicy === "bot_review" && work.boardStatus === "done" && work.timelinePublication?.messageId === messageId)
        return work.threadId === workThreadId && delivered &&
          !work.resultReviewState && !work.resultNeedsUser && !work.userControl && !work.deletionPending &&
          !work.deletionCommitted && !work.dispatchStopped && (!work.conversation || work.conversation.state === "bound") &&
          !["blocked", "in_review", "cancelled"].includes(work.boardStatus ?? "") && !work.nextWakeupAt &&
          this.workExecutionStatus(work).phase === "idle" && !this.store.getPendingWorkUserInput(workId) &&
          this.store.isCurrentWorkResult(work, identity)
      }, onDelivered)
    }
  }
  canDispatchWorkResultRepair(taskId: string, incarnation: string): boolean {
    this.workToolSource(taskId)
    return this.store.canDispatchWorkResultRepair(taskId, incarnation)
  }
  historicalMessageOrigins(...args: Parameters<BotStore["historicalMessageOrigins"]>) {
    this.requireRunning()
    return this.store.historicalMessageOrigins(...args)
  }
  hasSettledAttachmentRejection(...args: Parameters<BotStore["hasSettledAttachmentRejection"]>) {
    this.requireRunning()
    return this.store.hasSettledAttachmentRejection(...args)
  }
  legacyHistoryRequests(...args: Parameters<BotStore["legacyHistoryRequests"]>) {
    this.requireRunning()
    return this.store.legacyHistoryRequests(...args)
  }
  inputProjections(botId: string, threadId: string, messageIds: readonly string[], workIds?: readonly string[], purpose?: "reply") {
    this.requireRunning()
    return this.store.inputProjections(botId, threadId, messageIds, workIds, purpose)
  }
  retainImageSelection(botId: string, groupId: string | undefined, workId: string | undefined,
    inputs: import("./image-import").PrivateImageInput[], projectMainThreadId?: string) {
    this.requireRunning()
    if (groupId) this.getGroupMember(groupId, botId)
    return this.store.retainImageSelection(botId, groupId, workId, inputs, projectMainThreadId)
  }

  rememberPreviewSizes(file: import("../../shared/bots/input-files").BotInputFile, sizes: (number | null)[]) {
    this.requireRunning()
    this.store.rememberPreviewSizes(file, sizes)
  }

  groupMessageImageInputs(groupId: string, messageId: string, purpose?: "document") {
    this.getGroup(groupId)
    return this.store.groupMessageImageInputs(groupId, messageId, purpose)
  }

  desktopMessagePreviewInputs(botId: string, messageId: string, workId?: string, purpose?: "document", projectMainThreadId?: string) {
    if (workId) {
      const work = this.getWork(botId, workId)
      this.assertWorkNotDeleting(work)
      if (!isDesktopOrSpaceWork(work)) throw new BotError("CONFLICT", "此工作不能预览桌面输入附件")
    } else this.getBot(botId)
    return this.store.desktopMessageImageInputs(botId, messageId, workId, purpose, projectMainThreadId)
  }

  desktopAttachmentPreviewInput(botId: string, inputId: string, groupId?: string, workId?: string, messageId?: string, projectMainThreadId?: string) {
    if (projectMainThreadId && (groupId || workId || messageId)) throw new BotError("CONFLICT", "项目附件归属无效")
    if (groupId) {
      this.getGroupMember(groupId, botId)
      const files = this.store.groupImageInputs(groupId, [inputId])
      this.store.assertPreviewDraft(files, groupId)
      return files[0]
    }
    if (workId) {
      const work = this.getWork(botId, workId)
      this.assertWorkNotDeleting(work)
      if (!isDesktopOrSpaceWork(work))
        throw new BotError("CONFLICT", "此工作不能预览桌面输入附件")
    }
    if (!workId) this.getBot(botId)
    if (messageId) return this.store.desktopMessageImageInput(botId, inputId, messageId, workId)
    const files = this.store.desktopInputFiles(botId, [inputId], workId, undefined, projectMainThreadId)
    this.store.assertPreviewDraft(files)
    return files[0]
  }
  retainGroupImage(groupId: string, memberId: string, attachment: FileAttachment, path: string) {
    this.getGroupMember(groupId, memberId)
    return this.store.retainGroupImage(groupId, attachment, path)
  }
  inputFilesForTask(taskId: string) {
    const task = this.store.getTask(taskId)
    if (task.origin.kind === "group") return this.store.groupImagesForTask(task)
    return this.store.inputFiles(task.botId,
      task.origin.kind === "user" || task.origin.kind === "work" ? task.origin.inputFileIds ?? [] : [])
  }
  private runningGroupInputTask(taskId: string) {
    this.requireRunning()
    const task = this.store.getTask(taskId), run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted || task.state !== "running" || task.mockSource ||
        task.origin.kind !== "group" || !task.origin.groupInputFiles)
      throw new BotError("CONFLICT", "此运行没有群附件授权")
    return task
  }

  recordGroupInputAccess(taskId: string, body: string, unchanged = false) {
    this.store.recordGroupInputAccess(this.runningGroupInputTask(taskId), body, unchanged)
  }

  async readGroupInput(taskId: string, inputId: string, offset: number, encoding: "utf8" | "base64") {
    const lookup = () => this.store.groupOriginalForTask(this.runningGroupInputTask(taskId), inputId)
    const file = lookup()
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.file.size ||
        (encoding !== "utf8" && encoding !== "base64"))
      throw new BotError("INVALID_INPUT", "无效的原件分页参数")
    const { path, directory, digest } = inputFileSnapshot(file)
    const opened = await openStableFileHandle(directory, path)
    try {
      const bytes = await readStableFileHandleBounded(opened, attachmentFileByteLimit(file.file.filename))
      if (bytes.length !== file.file.size || createHash("sha256").update(bytes).digest("hex") !== digest)
        throw new BotError("CONFLICT", "群附件原件已变化，请重新选择")
      lookup()
      let end = Math.min(offset + 12_000, bytes.length)
      if (encoding === "utf8") {
        if ((bytes[offset] & 0xc0) === 0x80) throw new BotError("INVALID_INPUT", "请使用上一页的 nextOffset 读取")
        while (end > offset && (bytes[end] & 0xc0) === 0x80) end--
        if (end === offset && end < bytes.length) throw new BotError("INVALID_INPUT", "二进制文件请使用 base64 读取")
      }
      return { filename: file.file.filename, size: bytes.length, encoding, offset,
        content: bytes.subarray(offset, end).toString(encoding), nextOffset: end < bytes.length ? end : null }
    } finally { await opened.handle.close() }
  }

  inlineDocuments(taskId: string): InlineDocuments | undefined {
    const run = this.active.get(taskId)
    if (!run || process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1") return
    const resolve = (bindDirectory = false) => {
      this.requireRunning()
      if (this.active.get(taskId) !== run || run.controller.signal.aborted) return
      return this.store.inlineDocumentSources(taskId, bindDirectory)
    }
    try {
      const batches = resolve(true)
      if (!batches) return
      const assertCurrent = () => {
        const now = resolve()
        if (!now || now.length !== batches.length || batches.some((source, i) => {
          const batch = now[i]
          return batch.id !== source.id || batch.routeFingerprint !== source.routeFingerprint ||
            batch.modelId !== source.modelId || batch.vision !== source.vision ||
            batch.threadId !== source.threadId || batch.documents.length !== source.documents.length ||
            batch.documents.some(({ file, position }, j) => {
              const original = source.documents[j]
              return position !== original.position || file.id !== original.file.id ||
                file.blockHash !== original.file.blockHash || file.file.filePath !== original.file.file.filePath
            })
        })) throw new BotError("CONFLICT", "此任务的附件读取权限已失效")
      }
      return createSessionDocuments(batches.map(({ id, documents, ...scope }) => ({
        ...scope, submission: id, source: "bot", assertCurrent,
        files: documents.map(({ file, position, unscanned, legacyWord, wordPictures }) => {
          inputFileSnapshot(file)
          return {
            name: file.file.filename, position, imageCount: unscanned ? 0 : botInputImageCount(file),
            ...(unscanned
              ? { unscanned: true as const, size: file.file.size, legacyWord, wordPictures } : {}),
            wordDrawingOrder: unscanned ? undefined : file.attachment?.wordDrawingOrder,
            load: async (signal: AbortSignal) => {
              const { readVerifiedBotInput } = await import("./image-import")
              return new Uint8Array(await readVerifiedBotInput(file, signal))
            }
          }
        })
      })))
    } catch {
      // A revoked or unavailable previous input cannot block a normal text turn.
      return
    }
  }

  validateFrozenAttachmentAccess(taskId: string) {
    this.requireRunning()
    const task = this.store.getTask(taskId), run = this.active.get(taskId)
    const bot = this.store.getBot(task.botId)
    if (!run || run.controller.signal.aborted || bot.deleting || bot.archived || task.mockSource || !botFrozenScope(task))
      throw new BotError("CONFLICT", "附件任务授权已失效")
    if (task.origin.kind === "group") {
      const files = this.store.groupImagesForTask(task)
      this.store.checkDeferredRoute(task, files)
      return files
    }
    this.workToolSource(taskId)
    if (task.workId) {
      const work = this.store.getWork(task.botId, task.workId)
      this.assertWorkNotDeleting(work)
      // Desktop work projects a null space, whereas a non-project execution omits it.
      if (!isDesktopOrSpaceWork(work) || work.threadId !== task.threadId || work.spaceId !== (task.spaceId ?? null) ||
          (work.conversation && work.conversation.state !== "bound"))
        throw new BotError("CONFLICT", "附件工作授权已失效")
    }
    if (task.origin.kind === "work" && task.origin.attachmentDelivery) {
      const parent = this.store.getTask(task.origin.sourceTaskId)
      if (parent.botId !== task.botId || parent.origin.kind !== "user" || parent.origin.attachmentTargetTaskId !== taskId ||
          !parent.origin.attachmentDelivery || !parent.origin.allowedInputFileIds)
        throw new BotError("CONFLICT", "原任务的技能附件授权已失效")
      const files = this.store.inputFiles(parent.botId, parent.origin.inputFileIds ?? [])
      this.store.checkDeferredRoute(parent, files)
      return [...files, ...this.inputFilesForTask(taskId)]
    }
    const files = this.inputFilesForTask(taskId)
    this.store.checkDeferredRoute(task, files)
    return files
  }
  imagesForRunningTask(taskId: string) {
    this.requireRunning()
    const active = this.active.get(taskId)
    if (!active || active.controller.signal.aborted) throw new BotError("CONFLICT", "图片所属任务已停止")
    const task = this.store.getTask(taskId)
    if (task.mockSource?.transport === "im" && task.mockSource.desktopMessageId && task.origin.kind === "user" && !task.workId) {
      this.store.im.execution(task)
      const scope = this.imAttachmentContext(task.botId, task.mockSource.bindingId).scope
      const approved = new Set(task.origin.allowedInputFileIds)
      return this.store.desktopInputFiles(task.botId, task.origin.inputFileIds ?? [], undefined, scope).filter(file => approved.has(file.id))
    }
    if (task.mockSource) throw new BotError("CONFLICT", "此来源不支持桌面图片")
    if (botFrozenScope(task)?.mode === "text") return []
    if (task.origin.kind === "group") return this.store.groupImagesForTask(task)
    this.workToolSource(taskId)
    if (task.origin.kind !== "user" && task.origin.kind !== "work") return []
    const approved = new Set(task.origin.allowedInputFileIds ?? [])
    return this.inputFilesForTask(taskId).filter(file => approved.has(file.id))
  }
  previousBotImageInput(taskId: string, requestId?: string) {
    return this.store.previousBotImageInput(this.workToolSource(taskId), requestId)
  }
  async verifyInputFilesForRun(runTaskId: string, inputTaskId: string): Promise<void> {
    const run = this.workToolSource(runTaskId), input = this.store.getTask(inputTaskId)
    if (run.botId !== input.botId || run.threadId !== input.threadId)
      throw new BotError("CONFLICT", "附件输入不属于当前运行")
    const files = this.inputFilesForTask(inputTaskId)
    await verifyInputFiles(input.origin.kind === "work" ? files : files.filter(file => file.blockHash),
      this.active.get(runTaskId)!.controller.signal)
    this.workToolSource(runTaskId)
  }
  getWork(botId: string, workId: string, projectMainThreadId?: string): BotWorkItem {
    this.getBot(botId)
    const work = this.store.getWork(botId, workId)
    if (projectMainThreadId) {
      const project = this.requireProjectThread(botId, projectMainThreadId)
      if (work.parentThreadId !== projectMainThreadId || work.spaceId !== project.spaceId ||
          work.audienceKey !== `space:${project.spaceId}`)
        throw new BotError("NOT_FOUND", "任务不属于当前项目")
    }
    return { ...work, execution: this.workExecutionStatus(work) }
  }
  async skillDispatchSource(taskId: string, callId: string, name?: string): Promise<BotWorkDispatchSource> {
    const task = this.workToolSource(taskId)
    const bot = this.getBot(task.botId)
    const { withBotTemplate } = await import("./template-scope")
    const allowed = bot.allowedSkillNames ?? undefined
    const skills = await import("../agent/standard-thread-turn")
    const picked = selectedMainBotSkill(task)
    if (picked) {
      if (name && name !== picked.name) throw new BotError("CONFLICT", "交办的技能与本次选择不一致")
      const problem = await withBotTemplate(bot, () => skills.validateExplicitSkillReference(picked, undefined, allowed, true))
      if (problem) throw new BotError("CONFLICT", problem)
      return { taskId, callId, key: `skill:${task.requestId}` }
    }
    const input = this.store.namedSkillRequest(task)
    const skill = await withBotTemplate(bot, () => skills.resolveNamedBotSkill({ ...input, name }, allowed))
    if (this.store.namedSkillRequest(this.workToolSource(taskId)).requestId !== input.requestId)
      throw new BotError("CONFLICT", "用户请求已更新，请按最新要求处理")
    return { taskId, callId, key: `skill:${input.requestId}`, namedSkill: { ...skill, requestId: input.requestId } }
  }

  private skillForDispatch(task: BotTask, source: BotWorkDispatchSource) {
    const skill = source.namedSkill ?? selectedMainBotSkill(task)
    if (!skill) throw new BotError("CONFLICT", "当前请求没有指定要执行的技能")
    return skill
  }

  /** One accepted assignment, retaining the existing task's workspace and source/audience checks. */
  continueSkillWork(source: BotWorkDispatchSource, workId: string, message: string) {
    const task = this.workToolSource(source.taskId)
    this.skillForDispatch(task, source)
    const receipt = this.store.continueSkillWork(source, workId, message)
    this.changed()
    this.steerUserMessage(receipt.task)
    this.wake()
    return receipt
  }
  async continueSkillWorkWithFiles(source: BotWorkDispatchSource, workId: string,
    message: string, inputFileIds: readonly string[]) {
    const task = this.workToolSource(source.taskId)
    this.skillForDispatch(task, source)
    return this.withVerifiedWorkInputs(source, workId, inputFileIds,
      () => this.store.skillRouteReceipt(source, workId, message, inputFileIds),
      (pins, approval) => this.store.continueSkillWork(source, workId, message, inputFileIds, pins, approval),
      receipt => this.publishWorkSend(receipt.task))
  }
  /** Available only while remove() owns the deleting fence; never exposed through renderer reads. */
  getWorkForDeletion(botId: string, workId: string) {
    this.requireRunning()
    if (!this.deletions.has(botId) || !this.store.getBot(botId).deleting)
      throw new BotError("CONFLICT", "任务解绑仅可由正在进行的 Bot 删除协调执行。")
    return this.store.getWork(botId, workId)
  }
  workDeletionRecord(botId: string, workId: string) {
    this.requireRunning()
    return this.store.workDeletionRecord(botId, workId)
  }
  assertWorkNotDeleting(work: Pick<BotWorkItem, "botId" | "id">): void {
    this.store.assertWorkNotDeleting(work)
  }
  assertWorkCanOpen(work: BotWorkItem): void {
    this.store.assertWorkNotDeleting(work)
    this.store.assertBoardDraftStarted(work)
  }
  hasPendingWorkDeletionResults(workId: string): boolean {
    this.requireRunning()
    return this.store.pendingWorkDeletionResults(workId).length > 0
  }
  removeWork(
    target: BotWorkDeletionIdentity,
    cleanup: (readWork: () => BotWorkItem, ready: () => void) => Promise<string | undefined>,
    assertLive: () => void,
    source?: BotConversationToolSource
  ): Promise<BotWorkDeletionReceipt> {
    this.requireRunning()
    const assertSource = () => {
      assertLive()
      if (source) {
        const task = this.workToolSource(source.taskId)
        if (
          !this.store.isWorkManagementTurn(task) || task.botId !== target.botId ||
          (target.audienceKey ?? "desktop") !== botTaskAudience(task)
        )
          throw new BotError("CONFLICT", "请在任务所属的主对话中删除任务。")
      }
    }
    assertSource()
    const { botId, workId, threadId } = target
    if (this.workDeletions.has(workId))
      throw new BotError("CONFLICT", "原工作正在删除，请等待清理结果。")
    let record = this.store.beginWorkDeletion(target, source)
    if (record.phase === "deleted")
      return Promise.resolve({ botId, workId, state: "deleted",
        ...(record.incarnation ? { deletedThreadId: threadId } : {}) })
    const stopped = record.phase === "stopping" ? this.stopWorkForDeletion(botId, workId, threadId) : Promise.resolve()
    const readWork = () => {
      this.requireRunning()
      assertSource()
      if (this.workDeletions.get(workId) !== deletion ||
          this.store.workDeletionRecord(botId, workId)?.phase !== record.phase)
        throw new BotError("CONFLICT", "工作删除授权已结束。")
      return this.store.getWork(botId, workId)
    }
    const ready = () => {
      readWork()
      if (record.phase === "stopping")
        record = this.store.advanceWorkDeletion(record, "ready")
    }
    const deletion = stopped.then(async (): Promise<BotWorkDeletionReceipt> => {
      readWork()
      if (record.phase === "stopping" && this.runtime.removeWorkBrowser) {
        try {
          await this.runtime.removeWorkBrowser(botWorkBrowserScope(workId, botId))
        } catch (error) {
          this.reportError(error)
          throw new BotError("CONFLICT", "原任务的浏览器页面未能关闭，请重试删除。")
        }
        readWork()
      }
      const deletedThreadId = await cleanup(readWork, ready)
      try {
        this.store.advanceWorkDeletion(record, "deleted")
      } catch (error) {
        if (!deletedThreadId) throw error
        this.reportError(error)
        return { botId, workId, deletedThreadId, state: "cleanup_pending", error: "原会话已删除，工作清理回执尚未写入。" }
      }
      this.changed()
      await this.runtime.reclaimImageInputs?.()
      return { botId, workId, state: "deleted", ...(deletedThreadId ? { deletedThreadId } : {}) }
    }).finally(() => this.workDeletions.delete(workId))
    this.workDeletions.set(workId, deletion)
    this.changed()
    this.wake()
    return deletion
  }

  private async stopWorkForDeletion(botId: string, workId: string, threadId: string): Promise<void> {
    const reports = this.store.pendingWorkDeletionResults(workId)
    for (const task of reports) this.cancelSingleTask(task.id, false)
    const { taskIds, cleanup, affectedThreads } = this.stopConversationRuns(botId, undefined, workId)
    if (this.recovery) {
      for (const report of reports) affectedThreads.add(report.threadId)
      for (const id of affectedThreads) cleanup.push(this.recovery.waitFor(id))
    }
    for (const task of reports) taskIds.add(task.id)
    for (const run of this.active.values()) {
      if (run.task.threadId === threadId || taskIds.has(run.task.id) ||
          [...run.steered].some(id => taskIds.has(id))) cleanup.push(run.done)
    }
    for (const [id, run] of this.commandCancellations) {
      if (run.threadId === threadId || taskIds.has(id)) cleanup.push(run.done)
    }
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(cleanup),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new BotError("CONFLICT", "原任务仍在清理，请等待实际退出后重试删除。")), 10_000)
        })
      ])
    } finally {
      clearTimeout(timeout)
    }
    if (this.store.pendingWorkDeletionResults(workId).length ||
        await this.runtime.hasPendingWork?.([threadId]))
      throw new BotError("CONFLICT", "原任务仍有待处理的后台工作，请核对后重试删除。")
    this.store.conversations.assertIdle(botId, workId)
  }
  markWorksRead(botId: string, throughVersion: number) {
    this.requireRunning()
    this.store.markWorksRead(botId, throughVersion)
    this.changed()
  }
  workSummaries(botId: string, workIds: string[], allowMissing?: true, projectMainThreadId?: string) {
    this.getBot(botId)
    return this.store.workSummaries(botId, workIds, allowMissing, projectMainThreadId).map(work => ({ ...work, execution: this.workExecutionStatus(work) }))
  }
  private workQuestionScope(bot: BotDefinition, groupId?: string) {
    const threadId = groupId ? this.store.desktopWorkGroup(bot.id, groupId).threadId : bot.threadId
    const context = groupId ? this.store.contexts.get(bot.id, threadId) : bot.threadContext
    const scopeId = context?.groupScopeId ?? groupId
    return { threadId, audience: scopeId ? `im:${scopeId}` : "desktop" }
  }

  /** The presenting conversation owns the work; an answer belongs to its exact physical run. */
  private workInteraction(bot: BotDefinition, taskId: string, scope: { threadId: string; audience: string }) {
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted || bot.archived || !botTaskWorkFamily(run.task)) return
    const task = this.store.getTask(taskId)
    if (task.state !== "waiting_user" || botTaskGroupId(task) || botTaskAudience(task) !== scope.audience) return
    if (task.mockSource && task.mockSource.transport !== "im") return
    let root = task
    if (!task.workId) {
      if (task.origin.kind !== "bot") return
      // A downstream receipt can resume the intermediate peer's original handoff.
      // Use that handoff only for routing, and the current physical run for the request.
      const handoff = task.origin.expectsReply ? task : this.store.peerHandoffSource(task)
      if (!handoff || handoff.threadId !== task.threadId || botTaskAudience(handoff) !== scope.audience) return
      const origin = handoff.origin
      if (origin.kind !== "bot" || !origin.rootWorkId ||
          origin.feedbackForTaskId || this.store.taskRootCancelled(handoff)) return
      root = this.store.getTask(origin.rootTaskId)
      if (root.workId !== origin.rootWorkId || botTaskAudience(root) !== scope.audience || botTaskGroupId(root)) return
      const parent = origin.upstreamTaskId ? this.store.getTask(origin.upstreamTaskId) : root
      if (parent.botId !== origin.fromBotId || botTaskAudience(parent) !== scope.audience || botTaskGroupId(parent) ||
          botTaskWorkFamily(parent) !== root.workId || origin.returnWorkId !== parent.workId) return
    }
    const caller = root.botId !== bot.id && scope.audience === "desktop" && scope.threadId === bot.threadId &&
      this.store.canPresentCollaborationInput(bot.id, root)
    if ((!caller && root.botId !== bot.id) || !root.workId) return
    const work = this.store.conversations.forThread(root.threadId)
    if (!work || work.id !== root.workId || work.botId !== root.botId ||
        work.parentThreadId !== (caller ? root.origin.collaborationExecution?.parentThreadId : scope.threadId) ||
        work.audienceKey !== scope.audience ||
        (scope.audience.startsWith("space:") && (!work.spaceId || work.audienceKey !== `space:${work.spaceId}`)) || work.state !== "active" || work.deletionPending ||
        (work.conversation && work.conversation.state !== "bound")) return
    if (task.mockSource) {
      try {
        this.store.im.execution(task)
      } catch (error) {
        if (error instanceof BotError) return
        throw error
      }
    }
    const asker = this.store.getBot(task.botId)
    if (asker.archived || asker.deleting) return
    return {
      task, asker,
      desktopApproval: !task.mockSource && !work.source && work.audienceKey === "desktop",
      source: {
        taskId: task.id, workId: work.id, workTitle: work.title, askedBy: asker.name,
        ...(work.workspace?.kind === "project" ? { projectName: work.workspace.projectName } : {})
      }
    }
  }
  pendingWorkQuestions(botId: string, groupId?: string, workId?: string): BotWorkInteraction[] {
    const bot = this.getBot(botId)
    const scope = this.workQuestionScope(bot, groupId)
    const interactions: BotWorkInteraction[] = []
    for (const { task: activeTask, lease } of this.active.values()) {
      if (!botTaskWorkFamily(activeTask) || (workId && botTaskWorkFamily(activeTask) !== workId) || botTaskAudience(activeTask) !== scope.audience ||
          (activeTask.workId && activeTask.botId !== bot.id && !(activeTask.origin.kind === "bot" &&
            activeTask.origin.collaborationExecution && activeTask.origin.fromBotId === bot.id))) continue
      const request = this.runtime.pendingUserInput?.(activeTask)
      const requestIds = lease.approvalRequestIds
      if (!request && !requestIds?.size) continue
      const context = this.workInteraction(bot, activeTask.id, scope)
      if (!context) continue
      const { task, asker, source } = context
      if (canAnswerWorkRequest(request, task, groupId))
        interactions.push({ ...source, kind: "question", request })
      const requestId = !groupId && context.desktopApproval && requestIds?.size
        ? this.runtime.pendingApproval?.(task, requestIds) : undefined
      if (requestId && (task.workId || task.threadId === asker.threadId)) {
        interactions.push({
          ...source, kind: "approval", requestId,
          target: { botId: asker.id, threadId: task.threadId, ...(task.workId ? { workId: task.workId } : {}) }
        })
      }
    }
    if (workId) {
      const recovered = this.scopedRecoveredGroupQuestion(bot, scope, workId)
      if (recovered) interactions.push(recovered)
    }
    return interactions
  }
  private scopedRecoveredGroupQuestion(bot: BotDefinition, scope: { threadId: string; audience: string }, workId: string): BotWorkQuestion | undefined {
    if (!scope.audience.startsWith("im:") || bot.archived || bot.deleting) return
    const input = this.store.getPendingWorkUserInput(workId)
    if (!input || this.active.has(input.taskId)) return
    const work = this.store.boardSettlementWork(workId, bot.id)
    if (!work || work.spaceId || work.parentThreadId !== scope.threadId || work.audienceKey !== scope.audience ||
        work.state !== "active" || work.deletionPending || work.deletionCommitted ||
        (work.conversation && work.conversation.state !== "bound") || !this.currentWorkQuestionBinding(input, work)) return
    return { kind: "question", workId, taskId: input.taskId, workTitle: work.title, askedBy: bot.name, request: input.request }
  }
  answerWorkQuestion(botId: string, taskId: string, response: UserInputResponse, groupId?: string): void {
    const bot = this.getBot(botId)
    const scope = this.workQuestionScope(bot, groupId)
    if (!this.active.has(taskId)) {
      const input = this.store.getWorkUserInputByRequestId(response.requestId)
      if (input?.taskId === taskId && this.scopedRecoveredGroupQuestion(bot, scope, input.workId)?.request.requestId === response.requestId) {
        this.boardAnswerQuestion(input.workId, taskId, response)
        return
      }
    }
    this.answerWorkInteraction(this.workInteraction(bot, taskId, scope), response, groupId)
  }
  private answerWorkInteraction(context: ReturnType<LocalBotHost["workInteraction"]>, response: UserInputResponse, groupId?: string) {
    const task = context?.task
    if (task && this.active.get(task.id)?.imWait)
      throw new BotError("CONFLICT", "问题已保留，请等招乎连接恢复后再提交回答。")
    const request = task && this.runtime.pendingUserInput?.(task)
    if (!task || !canAnswerWorkRequest(request, task, groupId) || request.requestId !== response.requestId ||
        !this.runtime.answerUserInput?.(response))
      throw new BotError("CONFLICT", "问题已处理或已失效，请核对原任务。")
    return task
  }
  private featureNativeThreadIds(work: Pick<BotBoardWorkItem, "projectId" | "featureSlug">): string[] {
    if (!work.projectId || !work.featureSlug) return []
    const ids: string[] = []
    const seen = new Set<string>()
    const add = (id?: string | null) => {
      if (id && !seen.has(id)) {
        seen.add(id)
        ids.push(id)
      }
    }
    const snapshot = this.featureBoardProjection?.(work.projectId, work.featureSlug)
    const runtimeThreads = this.runtime.featureThreadIds?.(work.projectId, work.featureSlug) ?? []
    const managedThreadId = snapshot?.managedRun?.currentThreadId
    if (managedThreadId && (!runtimeThreads.length || runtimeThreads.includes(managedThreadId))) {
      add(managedThreadId)
    }
    for (const threadId of runtimeThreads) add(threadId)
    if (snapshot?.attentions) {
      for (const attention of snapshot.attentions) add(attention.threadId)
    }
    return ids
  }
  boardPendingQuestion(workId: string): BotWorkQuestion | null {
    this.requireRunning()
    const work = this.store.getBoardWork(workId)
    const bot = this.getBot(work.botId)
    if (work.projectId && work.featureSlug) {
      if (work.boardStatus === "done" || work.boardStatus === "cancelled" || work.deletionPending || work.deletionCommitted) {
        return null
      }
      for (const threadId of this.featureNativeThreadIds(work)) {
        const request = this.runtime.pendingThreadUserInput?.(threadId)
        if (!request) continue
        return {
          kind: "question",
          workId: work.id,
          taskId: `feature-thread:${threadId}`,
          workTitle: work.title,
          askedBy: bot.name,
          request,
          ...(work.workspace?.kind === "project" ? { projectName: work.workspace.projectName } : {})
        }
      }
      return null
    }
    const blockedRequestId = work.blockedInfo?.requestId
    let pending: BotWorkQuestion | null = null
    for (const [taskId, run] of this.active) {
      if (botTaskWorkFamily(run.task) !== workId) continue
      const context = this.workInteraction(bot, taskId, { threadId: work.parentThreadId, audience: work.audienceKey })
      if (context?.source.workId !== workId) continue
      const { task, source } = context
      const request = this.runtime.pendingUserInput?.(task)
      if (!canAnswerWorkRequest(request, task, work.source?.bindingId)) continue
      const question = { ...source, kind: "question", request } as const
      if (!blockedRequestId || request.requestId === blockedRequestId) return question
      pending ??= question
    }
    const stored = this.store.getPendingWorkUserInput(workId)
    return pending ?? (stored ? { kind: "question", workId, taskId: stored.taskId, workTitle: work.title,
      askedBy: bot.name, request: stored.request,
      ...(work.workspace?.kind === "project" ? { projectName: work.workspace.projectName } : {}) } : null)
  }
  boardAnswerQuestion(workId: string, taskId: string, response: UserInputResponse): void {
    this.requireRunning()
    const work = this.store.getBoardWork(workId)
    if (work.projectId && work.featureSlug) {
      if (work.boardStatus === "done" || work.boardStatus === "cancelled" || work.deletionPending || work.deletionCommitted) {
        throw new BotError("CONFLICT", "该任务已结单，无法回答问题。")
      }
      const prefix = "feature-thread:"
      if (!taskId.startsWith(prefix)) {
        throw new BotError("CONFLICT", "问题已处理或已失效，请核对原任务。")
      }
      const threadId = taskId.slice(prefix.length)
      if (!threadId || !this.featureNativeThreadIds(work).includes(threadId)) {
        throw new BotError("CONFLICT", "问题所属会话不属于当前特性，请刷新后核对。")
      }
      const pending = this.runtime.pendingThreadUserInput?.(threadId)
      if (!pending || pending.requestId !== response.requestId || !this.runtime.answerUserInput?.(response)) {
        throw new BotError("CONFLICT", "问题已处理或已失效，请核对原任务。")
      }
      this.featureBoardChanged()
      return
    }
    const context = this.workInteraction(this.getBot(work.botId), taskId, { threadId: work.parentThreadId, audience: work.audienceKey })
    const stored = this.store.getWorkUserInputByRequestId(response.requestId)
    if (stored && (stored.workId !== workId || stored.taskId !== taskId))
      throw new BotError("CONFLICT", "问题已处理或已失效，请核对原任务。")
    if (stored && stored.state !== "pending") throw new BotError("CONFLICT", "该问题已作答或已失效")
    if (stored && !this.active.has(taskId)) {
      this.store.answerWorkUserInputAfterRestart(workId, taskId, response)
      this.changed()
      this.wake()
      return
    }
    const task = this.answerWorkInteraction(context?.source.workId === workId ? context : undefined, response, work.source?.bindingId)
    if (stored && !this.runtime.bindWorkUserInputResponse) this.store.resolveLiveWorkUserInput(response)
    this.refreshBoardWait(task)
    this.changed()
  }
  boardPendingApproval(workId: string): BotBoardPendingApproval | null {
    this.requireRunning()
    const work = this.store.getBoardWork(workId)
    if (work.boardStatus === "done" || work.boardStatus === "cancelled" || work.deletionPending || work.deletionCommitted) {
      return null
    }
    if (work.projectId && work.featureSlug) {
      return this.runtime.pendingFeatureApprovalDetail?.(this.featureNativeThreadIds(work), work) ?? null
    }
    for (const { task, lease, controller } of this.active.values()) {
      if (
        botTaskWorkFamily(task) !== workId ||
        controller.signal.aborted ||
        task.mockSource ||
        task.threadId !== work.threadId ||
        !lease.approvalRequestIds?.size
      ) continue
      const detail = this.runtime.pendingApprovalDetail?.(task, lease.approvalRequestIds, work)
      if (detail) return detail
    }
    return null
  }
  boardDecideApproval(
    workId: string,
    requestId: string,
    decision: "approve" | "reject",
    webContentsId = 0
  ): void {
    this.requireRunning()
    const work = this.store.getBoardWork(workId)
    if (work.boardStatus === "done" || work.boardStatus === "cancelled" || work.deletionPending || work.deletionCommitted) {
      throw new BotError("CONFLICT", "该任务已结单或不可审批。")
    }
    if (work.projectId && work.featureSlug) {
      if (!this.runtime.decideFeatureApproval) {
        throw new BotError("CONFLICT", "当前环境不支持在看板直接审批，请打开完整对话处理。")
      }
      this.runtime.decideFeatureApproval(this.featureNativeThreadIds(work), requestId, decision, webContentsId)
      this.featureBoardChanged()
      return
    }
    for (const { task, lease, controller } of this.active.values()) {
      if (
        botTaskWorkFamily(task) !== workId ||
        controller.signal.aborted ||
        task.mockSource ||
        task.threadId !== work.threadId ||
        !lease.approvalRequestIds?.has(requestId)
      ) continue
      if (this.runtime.pendingApproval?.(task, lease.approvalRequestIds) !== requestId) continue
      if (!this.runtime.decideApproval) {
        throw new BotError("CONFLICT", "当前环境不支持在看板直接审批，请打开完整对话处理。")
      }
      this.runtime.decideApproval(task, lease.approvalRequestIds, requestId, decision, webContentsId)
      this.changed()
      return
    }
    throw new BotError("CONFLICT", "当前没有可处理的待审批操作，请刷新后核对。")
  }
  private async groupImportableIds(bot: BotDefinition, rows: ReturnType<BotStore["groupImportCandidates"]>,
    directoryChecks = new Map<string, Promise<boolean>>()) {
    const catalog = this.runtime.workspaces
    const checks = await Promise.all(rows.map(async row => {
      try {
        let path = row.workspace?.path
        if (row.linked) {
          const { verifiedWorkResultThread } = await import("./work-result-thread")
          path = verifiedWorkResultThread(this.getWork(bot.id, row.id)).workspacePath
        }
        if (!path || (row.workspace?.kind === "default" && path === row.workspace.path) ||
            !groupTaskExternalDirectory(bot.id, path) || !catalog?.projectForDirectory) return true
        let check = directoryChecks.get(path)
        if (!check) {
          check = catalog.projectForDirectory(path).then(project => !project)
          directoryChecks.set(path, check)
        }
        return await check
      } catch (error) {
        if (error instanceof BotError && (error.code === "CONFLICT" || error.code === "NOT_FOUND")) return false
        throw error
      }
    }))
    return rows.filter((_, index) => checks[index]).map(row => row.id)
  }
  eligibleWorksForGroupImport(botId: string, ids: string[]) {
    const bot = this.getBot(botId)
    return this.groupImportableIds(bot, this.store.groupImportCandidates(bot, { ids }))
  }
  async recentWorksForGroupImport(botId: string) {
    const bot = this.getBot(botId)
    const result: string[] = []
    const directoryChecks = new Map<string, Promise<boolean>>()
    for (const rows of this.store.recentGroupImportPages(bot)) {
      result.push(...await this.groupImportableIds(bot, rows, directoryChecks))
      if (result.length >= GROUP_IMPORT_RECENT_WORK.limit) break
    }
    return result.slice(0, GROUP_IMPORT_RECENT_WORK.limit)
  }
  workActivityPage(botId: string, groupId?: string, cursor?: string, projectMainThreadId?: string) {
    if (projectMainThreadId && groupId) throw new BotError("INVALID_INPUT", "最近活动会话范围冲突")
    const audience = projectMainThreadId
      ? `space:${this.requireProjectThread(botId, projectMainThreadId).spaceId}`
      : this.featureScope(botId, groupId).audience
    return this.withWorkExecution(this.store.workActivityPage(botId, audience, cursor))
  }
  listWorks(botId: string, cursor?: string, query?: string, projectMainThreadId?: string) {
    this.getBot(botId)
    const audience = projectMainThreadId
      ? `space:${this.requireProjectThread(botId, projectMainThreadId).spaceId}`
      : this.featureScope(botId).audience
    return this.withWorkExecution(this.store.listWorks(botId, cursor, query, audience))
  }
  workTargets(taskId: string, cursor?: string, query?: string) {
    const task = this.workToolSource(taskId)
    const page = this.store.listWorks(task.botId, cursor, query, task, "model")
    return this.withWorkExecution(page)
  }
  private withWorkExecution(page: import("../../shared/bots/work").BotWorkPage) {
    const snapshots = new Map<string, ReturnType<LocalBotHost["workExecutionStatus"]>>()
    const enrich = (work: BotWorkSummary) => {
      let execution = snapshots.get(work.id)
      if (!execution) {
        execution = this.workExecutionStatus(work)
        snapshots.set(work.id, execution)
      }
      return { ...work, execution }
    }
    return { ...page, items: page.items.map(enrich), priority: page.priority.map(enrich) }
  }
  private workExecutionStatus(work: BotWorkSummary) {
    const runs = [...this.active.values()].filter(run => run.task.threadId === work.threadId && !run.controller.signal.aborted)
    let runtime: BotWorkRuntimeState | undefined
    try { runtime = this.runtime.workRuntimeStatus?.(work) } catch { /* Unknown is not idle. */ }
    return projectBotWorkStatus(work, runtime, runs.length > 0, runs.find(run => run.browserHelp)?.browserHelp?.instruction)
  }
  private workStatusForModel(work: BotWorkSummary) {
    const delivery = this.store.publishedWorkDelivery(work)
    return {
      ...(delivery ? { lastDelivery: delivery } : {}),
      version: work.version,
      ...(work.boardStatus ? { boardStatus: work.boardStatus } : {}),
      ...(work.boardStatus === "blocked" && work.blockedInfo?.reason ? { blockedReason: work.blockedInfo.reason } : {}),
      ...(work.dispatchStopped ? { dispatchStopped: true } : {}),
      execution: this.workExecutionStatus(work)
    }
  }
  taskDirectory(taskId: string, cursor?: string, query = "") {
    return this.workTargets(taskId, cursor, query)
  }
  /** A bounded, same-audience snapshot for each main Bot turn, including automatic reports. */
  workStatusContext(taskId: string) {
    const task = this.workToolSource(taskId)
    if (task.origin.kind === "user" && task.origin.workReference) {
      // References can be outside the recent page. Resolve only this exact work at
      // execution time, including after a queued turn or a binding change.
      const ref = task.origin.workReference
      const work = this.store.assertWorkAudience(task, ref.workId)
      if (!work.featureSlug) {
        const { title } = this.store.projectWorkForModel(work)
        return {
          referencedWorkId: work.id, hasMore: false,
          items: [{ workId: work.id, title, ...this.workStatusForModel(work),
            ...(work.resultConclusion ? { lastResult: work.resultConclusion.summary } : {}),
            ...(work.resultNeedsUser ? { needsUser: work.resultNeedsUser } : {}),
            ...(work.userControl ? { userHasControl: true } : {}) }]
        }
      }
    }
    const page = this.store.recentWorksForModel(task.botId, task)
    const works = new Map<string, BotWorkSummary>()
    if (task.origin.kind === "work_result") {
      const work = this.historyTarget(taskId, task.origin.workId)
      works.set(work.id, this.store.projectWorkForModel(work))
    }
    for (const work of [...page.priority, ...page.items]) works.set(work.id, work)
    return {
      items: [...works.values()].slice(0, 8).map((work) => ({
        workId: work.id,
        title: work.title,
        ...(!task.spaceId && work.userControl ? { userHasControl: true } : {}),
        ...this.workStatusForModel(work)
      })),
      hasMore: works.size > 8 || page.hasMore
    }
  }
  workRecall(taskId: string, text: string) {
    const source = this.workToolSource(taskId)
    return this.store.namedWorksForModel(source.botId, source, workTitleCandidates(text))
  }
  projectWorkForModel<T extends Pick<BotWorkItem, "id" | "botId" | "title"> & Partial<Pick<BotWorkItem, "goal" | "activity">>>(work: T): T {
    return this.store.projectWorkForModel(work)
  }
  private ordinaryThreadSource(taskId: string) {
    const task = this.workToolSource(taskId)
    if (
      task.workId ||
      task.mockSource ||
      task.threadContext?.groupScopeId ||
      task.spaceId ||
      !this.store.hasWorkUserRequest(taskId)
    )
      throw new BotError("CONFLICT", "只能在桌面主对话中按当前用户要求访问普通会话")
    return task
  }
  desktopOperationReceipts(taskId: string, query: BotDesktopOperationQuery) {
    this.workToolSource(taskId)
    return this.store.desktopOperationReceipts(taskId, query)
  }
  async ordinaryThreads(taskId: string, input: BotThreadListInput) {
    this.ordinaryThreadSource(taskId)
    if (!this.runtime.ordinaryThreads) throw new BotError("CONFLICT", "当前主机不支持普通会话查询")
    const page = await this.runtime.ordinaryThreads.list(input)
    this.ordinaryThreadSource(taskId)
    return page
  }
  async ordinaryThreadHistory(taskId: string, input: BotThreadReadInput) {
    this.ordinaryThreadSource(taskId)
    if (!this.runtime.ordinaryThreads) throw new BotError("CONFLICT", "当前主机不支持普通会话查询")
    const page = await this.runtime.ordinaryThreads.read(input)
    this.ordinaryThreadSource(taskId)
    return page
  }
  async renameOrdinaryThreadFromTool(source: { taskId: string; callId: string; key: string }, input: BotThreadRenameInput) {
    this.ordinaryThreadSource(source.taskId)
    if (!this.runtime.ordinaryThreads?.rename) throw new BotError("CONFLICT", "当前主机不支持修改普通会话名称")
    return this.runtime.ordinaryThreads.rename(input, apply => {
      this.ordinaryThreadSource(source.taskId)
      return this.store.renameOrdinaryThread(source, input, apply)
    })
  }
  private conversationToolAuthority(source: BotConversationToolSource, signal: AbortSignal) {
    const validate = () => {
      signal.throwIfAborted()
      const task = this.ordinaryThreadSource(source.taskId)
      const bot = this.getBot(task.botId)
      if (bot.archived || task.threadId !== bot.threadId || !source.callId || !source.key.trim() || source.key.length > 160)
        throw new BotError("CONFLICT", "只能从桌面主对话的当前用户要求管理会话")
      return bot.id
    }
    const botId = validate()
    return { botId, validate }
  }
  async linkOrdinaryThreadFromTool(source: BotConversationToolSource, input: BotThreadLinkInput, signal: AbortSignal) {
    const { botId, validate } = this.conversationToolAuthority(source, signal)
    if (!this.runtime.conversationTools) throw new BotError("CONFLICT", "当前主机不支持关联普通会话")
    return this.runtime.conversationTools.link(botId, input, source, signal, validate)
  }
  async unlinkWorkFromTool(source: BotConversationToolSource, input: BotWorkUnlinkInput, signal: AbortSignal) {
    const { botId, validate } = this.conversationToolAuthority(source, signal)
    if (!this.runtime.conversationTools) throw new BotError("CONFLICT", "当前主机不支持解除会话关联")
    return this.runtime.conversationTools.unlink(botId, input, source, signal, validate)
  }
  async deleteOrdinaryThreadFromTool(source: BotConversationToolSource, input: import("../../shared/bots/thread-history").BotThreadDeleteInput, signal: AbortSignal) {
    const { botId, validate } = this.conversationToolAuthority(source, signal)
    if (!this.runtime.conversationTools?.deleteThread) throw new BotError("CONFLICT", "当前主机不支持删除普通会话")
    return this.runtime.conversationTools.deleteThread(botId, input, source, signal, validate)
  }
  async deleteWorkFromTool(source: BotConversationToolSource, input: BotWorkUnlinkInput, signal: AbortSignal) {
    const validate = () => {
      signal.throwIfAborted()
      const task = this.workToolSource(source.taskId)
      if (!this.store.isWorkManagementTurn(task) || !source.callId || !source.key.trim())
        throw new BotError("CONFLICT", "请从任务所属会话发起删除。")
      return task.botId
    }
    const botId = validate()
    if (!this.runtime.conversationTools?.deleteWork) throw new BotError("CONFLICT", "当前主机不支持删除工作")
    return this.runtime.conversationTools.deleteWork(botId, input, source, signal, validate)
  }
  explicitWorkDeletionRequest(taskId: string, work: BotWorkItem) {
    this.workToolSource(taskId)
    return this.store.explicitWorkDeletionRequest(taskId, work)
  }
  ordinaryThreadInputProjections(threadId: string, ids: readonly string[], row: ThreadIncarnationRow) {
    return botHistoryInputProjection(threadId, row)?.(ids) ?? new Map()
  }
  workOwnerCandidates(threadIds: readonly string[]) {
    this.requireRunning()
    return this.store.workOwnerCandidates(threadIds)
  }
  async resolveOrdinaryThreadSource(botId: string, source: BotThreadHistorySource) {
    this.getBot(botId)
    if (!this.runtime.ordinaryThreads) throw new BotError("CONFLICT", "当前主机不支持普通会话查询")
    const ref = localWorkConversationRef(source.conversation)
    const owner = this.conversationLinks.forThread(ref.threadId)
    // A link issued before association still names the same original message.
    // Only navigation reuses work history; ordinary model tools stay restricted.
    if (owner && !owner.source && owner.audienceKey === "desktop" &&
        owner.conversation?.state === "bound" && owner.conversation.origin === "existing") {
      return this.resolveWorkHistorySource(owner.botId, {
        workId: owner.id,
        messageId: source.messageId,
        incarnation: createHash("sha256").update(JSON.stringify(ref.incarnation)).digest("hex")
      })
    }
    const result = await this.runtime.ordinaryThreads.resolve(source)
    this.getBot(botId)
    return result
  }
  associatedWorks(botId: string, view: "display" | "model" = "display") {
    this.getBot(botId)
    return this.store.associatedWorks(botId, view)
  }
  private historyTarget(taskId: string, workId: string) {
    const task = this.workToolSource(taskId)
    if (isSpaceGroupRequest(task)) return this.store.assertWorkAudience(task, workId)
    const work = this.getWork(task.botId, workId)
    const audience = botTaskAudience(task)
    if (
      (task.mockSource && task.mockSource.transport !== "im") ||
      work.audienceKey !== audience
    ) {
      if (Boolean(task.mockSource) || audience.startsWith("im:"))
        throw new BotError("CONFLICT", "渠道会话不能读取本机私有历史")
      throw new BotError("CONFLICT", "当前任务无权读取其他项目或对话的任务历史。")
    }
    return work
  }
  async workHistory(taskId: string, input: BotWorkHistoryInput) {
    if (!this.runtime.workHistory) throw new BotError("CONFLICT", "此主机暂不支持历史查询")
    const work = this.historyTarget(taskId, input.workId)
    const result = await this.runtime.workHistory.query(work, input)
    // History hydration is async: sample status afterwards, after rechecking audience authority.
    const current = this.historyTarget(taskId, input.workId)
    return { ...result, delegations: this.store.workDelegations(work.botId, work.id), work: { ...result.work, ...this.workStatusForModel(current) } }
  }
  workExchange(taskId: string, workId: string, delegationTaskId: string) {
    const work = this.historyTarget(taskId, workId)
    const exchange = this.store.workToolExchange(work.botId, work.id, delegationTaskId)
    return {
      taskId: exchange.taskId, recipient: exchange.recipient.name,
      turnState: exchange.state,
      reply: exchange.reply ? { ...exchange.reply,
        message: exchange.reply.message.slice(0, 30_000),
        truncated: exchange.reply.message.length > 30_000 } : null
    }
  }
  workHistoryCommands(botId: string, workId: string, incarnation: string) {
    this.getWork(botId, workId)
    return this.store.workHistoryCommands(botId, workId, incarnation)
  }
  async resolveWorkHistorySource(botId: string, source: BotWorkHistorySource, projectMainThreadId?: string) {
    if (!this.runtime.workHistory) throw new BotError("CONFLICT", "此主机暂不支持历史定位")
    this.requireRunning()
    const assertAudience = (work: BotWorkItem) => {
      if (work.spaceId || projectMainThreadId) {
        if (!projectMainThreadId || !work.spaceId || work.parentThreadId !== projectMainThreadId ||
            work.source || work.audienceKey !== `space:${work.spaceId}` ||
            this.projectConfigForThread(projectMainThreadId, botId)?.spaceId !== work.spaceId)
          throw new BotError("CONFLICT", "该任务不属于当前项目对话。")
      }
    }
    if (!projectMainThreadId && this.store.archivedDeliveryWork(botId, source.workId)) {
      const { resolveDetachedBotWorkHistory } = await import("./work-history")
      this.requireRunning()
      const archived = this.store.archivedDeliveryWork(botId, source.workId)
      if (!archived) throw new BotError("CONFLICT", "原交付附件已不可用，请查看原任务。")
      return resolveDetachedBotWorkHistory(archived, source, this)
    }
    const work = this.getWork(botId, source.workId)
    this.assertWorkNotDeleting(work)
    if (work.source && work.source.transport !== "im")
      throw new BotError("CONFLICT", "不是本机或 IM 任务")
    assertAudience(work)
    const result = await this.runtime.workHistory.resolve(work, source)
    const current = this.getWork(botId, source.workId)
    this.assertWorkNotDeleting(current)
    assertAudience(current)
    return result
  }
  activeFeatureWork(projectId: string, slug: string) { return this.store.activeFeatureWork(projectId, slug) }
  featureWork(projectId: string, slug: string) {
    const id = this.store.featureWorkId(projectId, slug)
    return id ? this.store.getBoardWork(id) : undefined
  }
  activeFeatureWorkMap(projectId: string) { return this.store.activeFeatureWorkMap(projectId) }
  hasLinkedFeatureWork(projectId: string, slug: string) { return this.store.featureWorkId(projectId, slug) !== null }
  listActiveFeatureWorks() { return this.store.listActiveFeatureWorks() }
  workFeatureOwner(workId: string) { return this.store.workFeatureOwner(workId) }
  syncFeatureProgress(
    projectId: string,
    slug: string,
    status: CatalogFeature["featureStatus"],
    source: "snapshot" | "event" = "snapshot"
  ) {
    const target = featureBoardStatus(status)
    if (this.stopping || !target) return
    const id = this.store.featureWorkId(projectId, slug)
    if (!id) return
    const work = this.store.getBoardWork(id)
    const key = JSON.stringify([projectId, slug])
    const previous = this.featureStages.get(key)
    const featureStatus = status === "archived" || status === "error" ? status : target
    const changed = previous?.featureStatus !== featureStatus
    if (changed) this.featureStages.set(key, { ...previous, featureStatus, updatedAt: Date.now() })
    if (work.boardStatus === target) {
      if (changed) this.featureBoardChanged()
      return
    }
    // A first snapshot establishes the baseline. Later reads and live events
    // publish through the same board transition, whichever observes completion first.
    if (this.store.transitionBoardStatusWithCas(id, work.boardEpoch, work.boardStatus, target, {
      bumpEpoch: target === "done" || work.boardStatus === "done",
      silent: status === "archived" || (source === "snapshot" && previous?.featureStatus == null)
    })) this.changed()
  }

  get featureStore() {
    return this.store.features
  }
  reconcileProjectFeatures(projectId: string, _retained: ReadonlySet<string>, projectDeleted = false) {
    if (projectDeleted) {
      this.boardProjectNames.delete(projectId)
      const previous = this.store.getProjectConfig(projectId)
      if (previous?.hasTaskHistory === false) {
        this.store.setProjectConfig(projectId, null)
        this.revokePreviousProjectChannels(previous)
        this.changed({ featureTargetsChanged: true })
      } else if (previous) {
        // Retain the historical binding and independent tasks, but no invisible main-chat lease.
        this.releaseProjectMainThread(previous)
      }
    }
    if (projectDeleted && this.featureStore.activeFeatureProjects().includes(projectId)) this.featureBoardChanged()
  }
  featureScope(botId: string, groupId?: string) {
    const bot = this.getBot(botId)
    if (groupId) {
      const route = this.imGateway.binding(groupId)
      if (route?.binding.kind !== "group" || route.binding.botId !== botId)
        throw new BotError("NOT_FOUND", "此招乎群不属于当前 Bot")
    }
    const scope = groupId
      ? (this.store.contexts.forBinding(botId, groupId)?.groupScopeId ?? groupId)
      : bot.threadContext?.groupScopeId
    return { botId, audience: scope ? `im:${scope}` : "desktop" }
  }
  featureTask(taskId: string) {
    return this.store.getTask(taskId)
  }
  featureToolTask(taskId: string) {
    const task = this.workToolSource(taskId)
    if (
      !canReadBotFeatures(task) ||
      !(task.spaceId && task.workId) && !this.store.hasWorkUserRequest(taskId)
    )
      throw new BotError("CONFLICT", "请从 Bot 主对话或已绑定的招乎群交办项目工作")
    return task
  }
  featureChanged(scope: FeatureScope & { id?: string; projectId?: string; slug?: string }, followed?: { id?: string; projectId: string; slug: string }) {
    if (!followed && scope.projectId && scope.slug) followed = { id: scope.id, projectId: scope.projectId, slug: scope.slug }
    if (!this.stopping)
      this.changed({
        featureScope: {
          botId: scope.botId,
          audience: scope.audience,
          ...(followed ? { projectId: followed.projectId, slug: followed.slug, ...(followed.id ? { followId: followed.id } : {}) } : {})
        }
      })
  }
  desktopDeliveryWorks(threadId: string, projectMainThreadId?: string) {
    return this.store.desktopDeliveryWorks(threadId, projectMainThreadId)
  }
  /** Main-process authenticated IM adapter only; not exposed as a renderer injection API. */
  private readonly preparingGroupCopies = new Map<string, Promise<void>>()
  async prepareGroupCopy(botId: string, key: string) {
    const existing = this.preparingGroupCopies.get(key)
    if (existing) return existing
    const copy = this.threadContexts.pendingCopy(key)
    if (!copy) return
    const prepare = this.runtime.prepareGroupFiles
    const workspace = this.runtime.groupWorkspaceCopy
    const job = (async () => {
      if (copy.includePrivateWorkspace || copy.includeTaskWorkspaces) {
        if (!workspace) throw new BotError("CONFLICT", "当前设备不能复制工作空间文件。")
        const captured = await workspace.prepare(botId, copy.threadId, copy.works, copy.includePrivateWorkspace)
        this.threadContexts.savePreparedCopy(copy.threadId, captured.works, captured.count)
        return
      }
      const works: typeof copy.works = []
      for (let work of copy.works) {
        if (work.retained?.length) {
          if (!prepare) throw new BotError("CONFLICT", "当前设备不能复制所选任务的交付物。")
          work = await prepare(botId, work)
        }
        works.push(work)
      }
      this.threadContexts.savePreparedCopy(copy.threadId, works)
    })().finally(() => this.preparingGroupCopies.delete(key))
    this.preparingGroupCopies.set(key, job)
    return job
  }
  async discardPendingGroupCopy(bindingId: string) {
    const files = this.threadContexts.discardPending(bindingId)
    if (!files) return
    await Promise.all([
      ...files.workIds.map(id => this.runtime.releaseUnboundGroupFiles?.(id).catch(this.reportError)),
      files.workspace && this.runtime.groupWorkspaceCopy?.discard(files.botId, files.threadId).catch(this.reportError)
    ])
  }
  installGroupWorkspace(botId: string, threadId: string, scopeId: string, count: number) {
    if (!this.runtime.groupWorkspaceCopy) throw new BotError("CONFLICT", "当前设备不能安装群工作空间文件副本。")
    return this.runtime.groupWorkspaceCopy.install(botId, threadId, scopeId, count)
  }
  async preparePrivateHistory(bot: BotDefinition) {
    await this.runtime.preparePrivateHistory?.(bot)
  }
  groupChatCopy(bot: BotDefinition, selection: Extract<BotGroupContextSelection, { workIds: string[] }>) {
    const directories = selection.useOriginalTaskWorkspaces ? "reference"
      : selection.includeTaskWorkspaces || selection.includeWorkspaceFiles ? "snapshot" : "deliverables"
    return {
      works: selection.workIds.map(id => this.store.captureGroupWork(bot, id, directories)),
      history: (append: (line: import("./thread-context").BotGroupChatLine) => void) => {
        if (!this.runtime.privateChatHistory) throw new BotError("CONFLICT", "当前设备不能读取私聊记录。")
        if (this.store.contexts.wasShared(bot.id, bot.threadId))
          throw new BotError("CONFLICT", "这段旧对话含有其他群的聊天，请取消带入私聊记录。")
        this.runtime.privateChatHistory(bot, append)
      }
    }
  }
  get threadContexts() {
    return this.store.contexts
  }
  async withContextTransition<T>(
    bot: BotDefinition,
    threadId: string,
    apply: (watermark: string) => T,
    sharing = false
  ) {
    if (!this.runtime.withContextTransition)
      throw new BotError("CONFLICT", "当前主机不能确认会话状态。")
    return this.runtime.withContextTransition(bot, threadId, apply, sharing)
  }
  async checkContextChildren(botId: string, threadId: string) {
    const childThreads = this.threadContexts.workThreads(botId, threadId)
    if (childThreads.length && (await this.runtime.hasPendingWork?.(childThreads)))
      throw new BotError("CONFLICT", "独立任务还有运行、审批或结果待返回，请完成后重试。")
    return childThreads
  }
  async validateContextProject(projectId: string | null, remote: boolean) {
    if (!projectId) return
    if (!this.runtime.validateContextProject) throw new BotError("CONFLICT", "项目目录未就绪。")
    await this.runtime.validateContextProject(projectId, remote)
  }
  projectChoices(scope: FeatureScope): string[] | undefined {
    if (scope.audience === "desktop") return undefined
    return scope.audience.startsWith("space:") ? this.store.spaceProjectIds(scope.audience.slice("space:".length)) : []
  }

  assertProjectReadable(scope: FeatureScope, projectId: string): void {
    const choices = this.projectChoices(scope)
    if (choices && !choices.includes(projectId))
      throw new BotError("CONFLICT", "当前对话无权查看此项目。")
  }

  assertProjectWritable(scope: FeatureScope, projectId: string): void {
    if (scope.audience.startsWith("space:")) {
      const config = this.getProjectConfig(projectId)
      if (config && scope.audience === `space:${config.spaceId}` && config.defaultBotId === scope.botId) return
      throw new BotError("CONFLICT", "此项目不属于当前对话，不能在这里操作。")
    }
    if (scope.audience !== "desktop") throw new BotError("CONFLICT", "当前群对话无权操作项目。")
    const config = this.getProjectConfig(projectId)
    const projectName = this.boardProjectNames?.get(projectId) ?? projectId
    if (!config) throw new BotError("CONFLICT", `请先为项目「${projectName}」指定负责 Bot，再到该项目的任务看板或「对话」页中操作。`)
    const botName = this.getBot(config.defaultBotId).name
    throw new BotError("CONFLICT", `请前往项目「${projectName}」的任务看板或「对话」页，与负责 Bot（${botName}）发起此操作。`)
  }



  projectKnowledgeIds(taskId: string, projectId?: string) { return this.store.projectKnowledgeIds(taskId, projectId) }

  get imChannel() {
    return this.store.im
  }
  get imGateway() {
    return this.store.imGateway
  }
  get telemetry() {
    return this.store.telemetry
  }
  /** A new DM is installed online, so setImOnline cannot signal its first transition. */
  activatePersonalIm(route: import("./im-gateway-store").StoredBotImBinding, install: () => void) {
    this.requireRunning()
    this.updateImState(() => this.store.activatePersonalIm(route, install))
    return this.store.spaceImProject(route.id, route.binding.botId)
  }
  /** Invalidate the group read model when authenticated binding metadata changes. */
  activateImGroup(...args: Parameters<BotStore["contexts"]["activate"]>): void {
    this.requireRunning()
    this.updateImState(() => this.threadContexts.activate(...args), { featureTargetsChanged: true })
  }
  activateSpaceImGroup(route: import("./im-gateway-store").StoredBotImBinding, install: () => void) {
    return this.updateImState(() => this.store.activateSpaceImGroup(route, install), { featureTargetsChanged: true })
  }
  hasSpaceImGroupConversation(botId: string, conversationKey: string) {
    return this.store.hasSpaceImGroupConversation(botId, conversationKey)
  }
  spaceGroupHistoryRequests(botId: string, bindingId: string, ids: readonly string[]) {
    return this.store.spaceGroupHistoryRequests(botId, bindingId, ids)
  }
  getImNotificationSettings() {
    return this.store.getImNotificationSettings()
  }
  setImNotification(...args: Parameters<BotStore["setImNotification"]>) {
    this.requireRunning()
    const settings = this.store.setImNotification(...args)
    this.changed()
    return settings
  }
  spaceImTargets(spaceId: string, botId: string) { return this.store.spaceImTargets(spaceId, botId) }
  requireDmGroup(...args: Parameters<BotStore["requireDmGroup"]>) {
    return this.store.requireDmGroup(...args)
  }
  async movePersonal(...args: Parameters<BotStore["movePersonal"]>) {
    this.requireRunning()
    if (args[2]) await this.ensureProjectMainThread(args[2])
    const id = this.updateImState(() => this.store.movePersonal(...args))
    botInteractionRoutes.invalidateBinding(id)
  }
  async setSpaceImDmSync(projectId: string, enabled: boolean) {
    this.requireRunning()
    const target = enabled ? await this.ensureProjectMainThread(projectId) : this.store.requireProjectConfig(projectId)
    const grant = this.imGateway.personalGrant(target.defaultBotId)
    const previous = grant && this.store.spaceImProject(grant.id, target.defaultBotId)
    const config = this.updateImState(() => this.store.setSpaceImDmSync(projectId, enabled))
    if (grant && (enabled ? previous?.spaceId !== config.spaceId : previous?.spaceId === config.spaceId))
      botInteractionRoutes.invalidateBinding(grant.id)
    return config
  }
  projectName(projectId: string): string { return this.boardProjectNames?.get(projectId) ?? projectId }
  pendingWorkImPushes(realm: string, principal: string, busy: readonly string[], channelKey?: string) {
    return this.store.pendingWorkImPushes(realm, principal, busy, channelKey)
  }
  workImRoute(push: WorkImPush) { return this.store.workImRoute(push) }
  claimWorkImPush(id: string) { return this.store.claimWorkImPush(id) }
  settleWorkImPush(id: string, state: "sent" | "revoked") { this.store.settleWorkImPush(id, state) }
  finishWorkUserInputDelivery(requestId: string, bindingId: string, delivered: boolean) {
    this.store.finishWorkUserInputDelivery(requestId, bindingId, delivered)
  }
  reserveWorkUserInputImReference(requestId: string, reference: WorkInputImReference, answers?: UserInputResponse["answers"]) {
    this.store.reserveWorkUserInputImReference(requestId, reference, answers)
  }
  private currentWorkQuestionBinding(input: WorkUserInput, work: BotWorkItem,
    route = input.bindingId ? this.imGateway.binding(input.bindingId) : undefined) {
    if (input.request.kind || input.request.originalGroupSenderOnly || work.state !== "active" ||
        (work.conversation && work.conversation.state !== "bound")) return
    if (route?.binding.kind !== "group" || route.binding.state !== "active") return
    let task: BotTask
    try { task = this.store.getTask(input.taskId) } catch (error) {
      if (error instanceof BotError && error.code === "NOT_FOUND") return
      throw error
    }
    const bot = this.store.getBot(route.binding.botId)
    if (bot.archived || bot.deleting) return
    const source = this.store.mentionTarget(task)
    if (task.workId !== work.id || task.threadId !== work.threadId || route.binding.botId !== work.botId ||
        task.spaceId || source?.bindingId !== route.id || route.binding.version !== source.grantVersion) return
    const context = this.store.contexts.forBinding(work.botId, route.id)
    const scope = work.threadContext?.groupScopeId
    if (work.audienceKey !== `im:${scope ?? route.id}` || (context && !context.connected) ||
        (scope && context?.groupScopeId !== scope)) return
    return route
  }
  recoveredGroupQuestion(key: { requestId: string } | WorkInputImReference, principal: string, conversationKey: string, realm: string) {
    const input = "requestId" in key ? this.store.getWorkUserInputByRequestId(key.requestId) : this.store.workUserInputForImReference(key)
    if (!input?.imProgress || input.state !== "pending" || this.active.has(input.taskId) ||
        ("code" in key && input.imProgress.code !== key.code) ||
        this.store.getPendingWorkUserInput(input.workId)?.requestId !== input.requestId) return
    const binding = input.bindingId && this.imGateway.binding(input.bindingId)
    if (!binding || binding.realm !== realm || binding.principal !== principal || binding.binding.conversationKey !== conversationKey) return
    const work = this.store.boardSettlementWork(input.workId, binding.binding.botId)
    if (!work || !this.currentWorkQuestionBinding(input, work, binding)) return
    return { ...input.imProgress, request: input.request, bindingId: binding.id, title: work.title,
      taskId: input.taskId, workId: work.id }
  }
  answerRecoveredGroupQuestion(response: UserInputResponse, principal: string, conversationKey: string, realm: string): boolean {
    const saved = this.recoveredGroupQuestion({ requestId: response.requestId }, principal, conversationKey, realm)
    if (!saved) return false
    this.boardAnswerQuestion(saved.workId, saved.taskId, response)
    return this.store.getWorkUserInputByRequestId(response.requestId)?.state === "resumed"
  }
  hasWorkUserInputCode(code: string) { return !!this.store.workUserInputForImReference({ code }) }
  hasWorkUserInputCard(cardTag: string) { return !!this.store.workUserInputForImReference({ cardTag }) }
  workUserInputImFeedback(key: { requestId: string } | WorkInputImReference, principalId: string, conversationKey: string) {
    const input = "requestId" in key
      ? this.store.getWorkUserInputByRequestId(key.requestId) : this.store.workUserInputForImReference(key)
    if (!input?.bindingId) return null
    const route = this.imGateway.binding(input.bindingId)
    if (!route || route.principal !== principalId || route.binding.conversationKey !== conversationKey) return null
    if (input.state === "resumed" || input.state === "answered_pending_resume") return "该问题已在桌面或招乎处理完成。"
    if (input.state === "revoked") return "该任务已结束或取消，问题已失效。"
    if ("code" in key && input.imProgress && input.imProgress.code !== key.code)
      return "这个答题码已使用。请用群里最新的答题码继续。"
    const work = this.store.boardSettlementWork(input.workId, route.binding.botId)
    if (work?.spaceId && !this.store.spaceImTargets(work.spaceId, work.botId).some(item => item.id === route.id))
      return "该问题所属的项目群连接已变化，请回到桌面任务看板处理。"
    if (this.active.get(input.taskId)?.imWait) return "问题已保留，招乎连接恢复后请再提交回答。"
    if (this.active.has(input.taskId)) return "该问题已失效，请在桌面任务看板中继续处理。"
    return "原提问已失效，请在桌面任务看板中查看当前问题。"
  }
  registerImBinding(realm: string, principal: string, binding: BotImBinding) {
    this.requireRunning()
    return this.updateImState(
      () => this.store.imGateway.register(realm, principal, binding),
      binding.kind === "group" ? { featureTargetsChanged: true } : undefined
    )
  }
  /** Authenticated binding revocation; never stop a whole shared personal thread. */
  revokeImBinding(botId: string, id: string, version: number): void {
    this.requireRunning()
    this.store.revokeImChannel(botId, id, version)
    botInteractionRoutes.invalidateBinding(id)
    const execution = this.store.suppressRevokedImExecution(botId, id)
    this.cancelWorkflows(execution.workflows)
    for (const task of execution.tasks) this.cancel(task.id, false)
    if (execution.commandIds.length)
      void Promise.resolve(this.runtime.cancelBackgroundCommands?.(execution.commandIds)).catch(
        this.reportError
      )
    this.changed()
    this.wake()
  }
  /** Keep a live question/approval attached to its exact physical run while its IM grant is rechecked. */
  pauseImWorkWait(id: string, event: StoredBotImEvent): boolean {
    const task = this.store.getTask(id)
    const source = task.mockSource
    if (task.injectedInto || source?.transport !== "im" ||
        source.eventId !== event.id || source.bindingId !== event.bindingId ||
        task.botId !== event.payload.route.botId || source.grantVersion !== event.payload.route.version ||
        (source.personal && event.payload.route.kind !== "dm")) return false
    // A directly addressed main conversation has no work ID or task-board question.
    // Child work has its own receipt under the parent's event. Neither may stand in for a peer.
    if (task.origin.kind === "mock" ? event.taskId !== id : !(task.origin.kind === "work" && task.workId))
      return false
    this.store.im.execution(task, false)
    const run = this.active.get(id)
    const saved = task.workId ? this.store.getPendingWorkUserInput(task.workId) : undefined
    if (task.state === "queued") {
      if (!task.workId || !(isImWorkReply(task) || task.origin.kind === "work" && task.origin.dispatch === "follow_up"))
        return false
      if (saved?.bindingId === event.bindingId) return true
      // Personal work and approvals use the live broker rather than a board question.
      return [...this.active.values()].some(owner => owner.task.workId === task.workId &&
        owner.task.threadId === task.threadId && owner.task.mockSource?.bindingId === event.bindingId &&
        owner.task.mockSource?.grantVersion === source.grantVersion && !owner.controller.signal.aborted &&
        owner.lease.canHoldImWait?.() && this.store.getTask(owner.task.id).state === "waiting_user")
    }
    if (!run || run.controller.signal.aborted || task.state !== "waiting_user" ||
        run.launchedCommands.size || run.steered.size || run.browserHelp) return false
    if (run.imWait) return true
    if (!run.lease.canHoldImWait?.()) return false
    const live = this.runtime.pendingUserInput?.(task)
    const matching = live && !live.kind && !live.originalGroupSenderOnly && live.threadId === task.threadId &&
      live.botTaskId === id && (!saved || (saved.taskId === id && saved.requestId === live.requestId))
    if (!matching && run.lease.approvalRequestIds?.size !== 1) return false
    const { promise, resolve } = Promise.withResolvers<void>()
    run.imWait = { promise, resume: resolve }
    this.changed()
    return true
  }

  isImQuestionSuspended(taskId: string, requestId: string): boolean {
    const run = this.active.get(taskId)
    if (!run?.imWait || run.controller.signal.aborted || !run.task.workId) return false
    const question = this.store.getPendingWorkUserInput(run.task.workId)
    return question?.taskId === taskId && question.requestId === requestId
  }

  async waitForImWorkPermission(taskId: string, signal: AbortSignal): Promise<void> {
    let wait
    while ((wait = this.active.get(taskId)?.imWait)) await waitForAbort(wait.promise, signal)
    signal.throwIfAborted()
  }

  finishImWorkWait(id: string, event: StoredBotImEvent, decision: "resume" | "desktop" | "deny"): boolean {
    const task = this.store.getTask(id)
    const run = this.active.get(id)
    if (task.state !== "queued" && !(run?.imWait && !run.controller.signal.aborted)) return false
    if (decision === "resume" && this.imGateway.authorizeWaitingWork(id, event)) {
      // Re-read the thread and native/DM binding after the asynchronous gateway command.
      try { this.mockExecution(task) } catch {
        this.imGateway.releaseWaitingWork(id)
        this.cancel(id)
        return false
      }
      if (run?.imWait) {
        const wait = run.imWait
        run.imWait = undefined
        wait.resume()
      }
      this.changed()
      this.wake()
      return true
    }
    if (decision === "desktop" && run?.imWait && task.workId &&
        this.store.getPendingWorkUserInput(task.workId)?.taskId === id)
      run.keepDesktopQuestion = true
    this.cancel(id)
    return false
  }

  finishImWorkRestart(taskId: string, binding: string, version: number, granted: boolean): void {
    this.requireRunning()
    if (granted) {
      if (this.imGateway.authorizeWorkRestart(taskId, binding, version)) this.wake()
    } else {
      const task = this.store.getTask(taskId)
      if (task.state !== "queued" || !this.store.taskCheckpoint(taskId) || task.mockSource?.bindingId !== binding) return
      this.store.settle(taskId, "failed", "招乎连接未能恢复这项任务的执行权限。请在原任务中查看进度后继续。")
      this.changed()
    }
  }
  /** Authenticated main-process IM registration; unchanged syncs need no queue wake. */
  setImOnline(botId: string, id: string, online: boolean) {
    this.requireRunning()
    const previous = this.store.im.get(botId, id).online
    const result = this.store.im.setOnline(botId, id, online)
    if (previous !== result.online) {
      this.changed()
      this.wake()
    }
    return result
  }
  acceptImEvent(input: Omit<BotMockEvent, "simulation">) {
    this.requireRunning()
    const result = this.updateImState(() => this.store.im.inject({ ...input, simulation: true }))
    if (result.taskId) {
      const inputTask = this.store.getTask(result.taskId)
      if (isImWorkReply(inputTask)) this.steerUserMessage(inputTask)
    }
    this.wake()
    return result
  }
  /** Notify existing desktop subscribers only when authenticated IM state actually changes. */
  updateImDirectory<T>(update: () => T): T {
    this.requireRunning()
    return this.updateImState(update)
  }
  private updateImState<T>(update: () => T, detail?: BotChangeDetail): T {
    const revision = this.store.revision()
    const result = update()
    if (revision !== this.store.revision()) this.changed(detail)
    return result
  }
  publishImFiles(taskId: string, callId: string, files: BotDeliveredFile[]) {
    this.requireRunning()
    const task = this.store.getTask(taskId)
    if (task.state !== "running") throw new BotError("CONFLICT", "执行已结束，不能继续交付附件")
    // Independent tasks retain candidates. Only the result settlement may enqueue their attachments.
    if (task.workId) return
    const state = this.updateImState(() => this.store.im.publishFiles(task, callId, files))
    const route = task.mockSource ?? task.origin.groupReplySource
    if (!task.origin.appGroupBindingId && (route?.transport !== "im" || route.personal)) return
    return state === "pending" ? "queued" as const : state ?? "app_only" as const
  }
  browserHelpNotice(taskId: string, help: import("./browser").BotBrowserHelp, active: boolean): void {
    const run = this.active.get(taskId)
    if (run && !run.controller.signal.aborted) {
      if (active) run.browserHelp = help
      else if (run.browserHelp?.generation === help.generation) run.browserHelp = undefined
    }
    const task = this.store.getTask(taskId)
    if (run && !run.controller.signal.aborted) this.refreshBoardWait(run.task)
    const workId = botTaskWorkFamily(task)
    if (workId) this.store.workInvalidations.mark(workId)
    this.updateImState(() => this.store.im.browserHelpNotice(task, help, active))
    // Local browser help can change without an IM outbox write.
    if (workId) this.changed()
  }
  imDeliveredFile(botId: string, bindingId: string, receiptId: string, snapshot: string) {
    return this.store.im.retainedGroupFile(botId, bindingId, receiptId, snapshot)
  }
  imFileStatuses(botId: string, threadId: string, callId: string) {
    return this.store.im.fileStatuses(botId, threadId, callId)
  }
  retryImFile(botId: string, id: string, bindingId?: string): void {
    this.requireRunning()
    this.updateImState(() => this.store.im.retryFile(botId, id, bindingId))
  }
  retryImGroupText(botId: string, bindingId: string, receiptId: string): void {
    this.requireRunning()
    this.updateImState(() => this.store.retryImGroupText(botId, bindingId, receiptId))
  }
  updateImFileReceiptVersion(id: string, version: number): void {
    this.store.im.receiptVersion(id, version)
  }
  updateImFileProgress(id: string, percent: number): void {
    this.updateImState(() => this.store.im.progress(id, percent))
  }
  settleImFileReceipt(id: string, state: "sent" | "failed" | "unknown", reason?: string, version?: number): void {
    this.updateImState(() => this.store.settleImResult(id, () => this.store.im.receipt(id, state, reason, version)))
    if (state === "sent") for (const check of this.reportDeliveryListeners) check(id)
  }
  beginImDelivery(lane?: "text" | "file") {
    return this.updateImState(() => this.store.im.beginDelivery(lane))
  }
  releaseWaitingImDelivery(id: string): boolean {
    return this.updateImState(() => this.store.im.releaseWaitingDeliveries(id))
  }
  setImOffline(): void {
    this.updateImState(() => this.store.im.setAllOffline())
  }
  mayDeliverImReply(id: string, stage?: "start" | "continuation") {
    return this.updateImState(() => this.store.im.mayDeliver(id, stage))
  }
  settleImDelivery(id: string, state: Parameters<BotStore["im"]["delivered"]>[1], reason?: string, rejectedText?: import("../../shared/bots/mock-channel").BotGroupTextRetry): void {
    this.updateImState(() => this.store.settleImResult(id, () => this.store.im.delivered(id, state, reason, rejectedText)))
    if (state === "accepted" || state === "sent") for (const check of this.reportDeliveryListeners) check(id)
  }
  mockBindings(botId: string, before?: string) {
    this.requireRunning()
    return this.store.mock.bindings(botId, before)
  }
  mockBinding(botId: string, id: string) {
    this.requireRunning()
    return this.store.mock.get(botId, id)
  }
  createMockBinding(input: CreateBotMockBinding) {
    this.requireRunning()
    const result = this.store.mock.create(input)
    this.changed()
    return result
  }
  setMockOnline(botId: string, id: string, online: boolean) {
    this.requireRunning()
    const result = this.store.mock.setOnline(botId, id, online)
    this.changed()
    this.wake()
    return result
  }
  revokeMockBinding(botId: string, id: string, version: number) {
    this.requireRunning()
    const result = this.store.mock.revoke(botId, id, version)
    this.changed()
    this.wake()
    return result
  }
  injectMockEvent(input: BotMockEvent) {
    this.requireRunning()
    const result = this.store.mock.inject(input)
    this.changed()
    this.wake()
    return result
  }
  mockHistory(botId: string, id: string, before?: string) {
    this.requireRunning()
    return this.store.mock.history(botId, id, before)
  }
  mockExecution(task: BotTask) {
    this.requireRunning()
    return this.store.external(task.mockSource).execution(task)
  }
  initializeMockThread(task: BotTask) {
    if (task.mockSource) this.store.external(task.mockSource).initialize(task.mockSource, task)
  }
  workInputContext(taskId: string, messageIndex = 0, offset = 0, assignmentId?: string) {
    this.requireRunning()
    return this.store.workInputContext(taskId, messageIndex, offset, assignmentId)
  }

  private matchesSkillSource(work: BotWorkItem, projectMainThreadId?: string): boolean {
    if (work.source || (work.conversation && work.conversation.state !== "bound")) return false
    if (projectMainThreadId && work.parentThreadId !== projectMainThreadId) return false
    if (!projectMainThreadId)
      return work.audienceKey === "desktop" && work.parentThreadId === this.getBot(work.botId).threadId
    const project = this.requireDesktopProjectThread(work.botId, projectMainThreadId)
    return work.spaceId === project.spaceId &&
      work.projectId === project.projectId && work.audienceKey === `space:${project.spaceId}`
  }

  async validateSkillWorkspace(botId: string, target: BotSkillWorkspaceTarget): Promise<void> {
    if (this.getBot(botId).archived) throw new BotError("CONFLICT", "请先恢复已归档的 Bot")
    if (target.kind === "work") {
      const work = this.getWork(botId, target.workId)
      this.store.assertWorkNotDeleting(work)
      if (work.threadId !== target.threadId || !this.matchesSkillSource(work, target.projectMainThreadId) ||
          work.state !== "active" || work.userControl?.settling)
        throw new BotError("CONFLICT", "所选任务暂时无法接收消息，请选择其他位置。")
      const path = work.conversation
        ? (await import("./work-result-thread")).verifiedWorkResultThread(work).workspacePath
        : work.workspace?.path
      // Legacy native work with no pinned workspace provisions the Bot default on dispatch.
      if (path) await validateWorkspaceDirectory(path)
      return
    }
    if (!this.runtime.workspaces) throw new BotError("CONFLICT", "当前主机不支持选择任务工作目录")
    await this.resolveNewWorkspace(this.featureScope(botId), target)
  }

  async validateGroupTaskDirectory(work: BotWorkItem) {
    const saved = work.workspace
    if (!saved?.originalGroupTaskDirectory) return
    const scopeId = work.threadContext?.groupScopeId
    if (!scopeId || saved.kind === "default") throw new BotError("CONFLICT", "群任务的工作目录无效。")
    const scope = this.featureScope(work.botId, scopeId)
    if (saved.kind === "project") this.assertProjectWritable(scope, saved.projectId)
    const current = await this.resolveNewWorkspace(scope, { kind: "directory", path: saved.path })
    if (!current || relative(saved.path, current.path) !== "" || !groupTaskExternalDirectory(work.botId, current.path) ||
        (saved.kind === "project" && (current.kind !== "project" || current.projectId !== saved.projectId)))
      throw new BotError("CONFLICT", "原任务的工作目录已变更，请检查目录和本群的关联项目。")
    if (current.kind === "project") this.assertProjectWritable(scope, current.projectId)
  }

  private async resolveNewWorkspace(scope: FeatureScope, request: CreateBotWorkInput["workspace"]) {
    const port = this.runtime.workspaces
    if (request && !port) throw new BotError("CONFLICT", "当前主机不支持选择任务工作目录")
    if (request?.kind === "project") this.assertProjectWritable(scope, request.projectId)
    let workspace = await port?.resolve(scope.botId, request)
    if (request?.kind === "project" && (workspace?.kind !== "project" || workspace.projectId !== request.projectId))
      throw new BotError("CONFLICT", "项目工作目录与所选项目不一致，请重新选择。")
    if (workspace?.kind === "directory" && port?.projectForDirectory) {
      workspace = await port.projectForDirectory(workspace.path) ?? workspace
    }
    if (workspace?.kind === "project") {
      this.assertProjectWritable(scope, workspace.projectId)
    }
    return workspace
  }
  async createWork(
    input: CreateBotWorkInput,
    source?: BotWorkDispatchSource
  ) {
    this.requireRunning()
    input = parseCreateBotWork(input)
    const task = source ? this.workToolSource(source.taskId) : undefined
    const forCaller = (receipt: BotWorkReceipt) =>
      source ? receipt : { ...receipt, task: desktopSendReceipt(receipt.task) }
    const projectSource = input.projectMainThreadId
      ? this.requireProjectThread(input.botId, input.projectMainThreadId) : undefined
    if (projectSource && !input.explicitSkill && !input.workspace)
      input = { ...input, workspace: { kind: "project", projectId: projectSource.projectId } }
    // Replay before IO: moving a project or deleting a directory must not create a second work.
    const existing = this.store.workCreationReceipt(input, source)
    if (existing) return forCaller(existing)
    const scope = task ? { botId: task.botId, audience: botTaskAudience(task) }
      : projectSource ? { botId: input.botId, audience: `space:${projectSource.spaceId}` }
      : this.featureScope(input.botId, input.imConversationId)
    const currentContext = () => input.imConversationId
      ? this.threadContexts.forBinding(input.botId, input.imConversationId)
      : this.getBot(input.botId).threadContext
    const context = !source && !projectSource ? currentContext() : undefined
    const defaultProjectId = task?.spaceId
      ? (task.workId ? this.store.getWork(task.botId, task.workId).projectId : null) ?? this.store.spaceProjectIds(task.spaceId)[0]
      : undefined
    if (input.featureSlug) {
      throw new BotError(
        "CONFLICT",
        "特性卡已直连原生项目模式，请直接调用 bot_feature_update 操控特性，无需通过 bot_work_create 创建中转任务"
      )
    }
    const signal = task && input.inputFileIds?.length ? this.beginWorkTransfer(task, input.inputFileIds) : undefined
    const target = input.workspace ?? (defaultProjectId ? { kind: "project" as const, projectId: defaultProjectId } : undefined)
    const workspace = !target && (scope.audience.startsWith("im:") || (task?.mockSource && !task.mockSource.personal)) ? undefined
      : await this.resolveNewWorkspace(scope, target)
    const projectId = workspace?.kind === "project" ? workspace.projectId : defaultProjectId
    const project = projectId ? await this.requireBoardProject(projectId) : undefined
    this.requireRunning()
    if (source) this.workToolSource(source.taskId)
    let originalApproval: string | undefined
    if (source && task && signal && input.inputFileIds?.length) {
      const request = await this.approveWorkOriginals(task, input.inputFileIds, input.title, false, signal)
      await verifyInputFiles(request.files, signal)
      originalApproval = request.fingerprint
      this.workToolSource(source.taskId)
    }
    if (!source && input.explicitSkill && input.inputFileIds?.length) {
      const files = this.store.desktopInputFiles(input.botId, input.inputFileIds, undefined, undefined, input.projectMainThreadId)
      this.store.assertDraftAvailable(files)
      await verifyInputFiles(files, AbortSignal.timeout(30_000))
      this.requireRunning()
    }
    if (!source && input.explicitSkill && this.runtime.validateSkillSelection) {
      await this.runtime.validateSkillSelection(input.explicitSkill, this.getBot(input.botId))
      this.requireRunning()
    }
    if (!source && !projectSource) {
      const latest = currentContext()
      if (scope.audience !== this.featureScope(input.botId, input.imConversationId).audience ||
          context?.threadId !== latest?.threadId || context?.revision !== latest?.revision)
        throw new BotError("CONFLICT", "会话范围已变化，请重新确认任务。")
    }
    if (projectId) this.assertProjectWritable(scope, projectId)
    const receipt = this.store.createWork(input, source, workspace, project?.projectCode, originalApproval)
    if (input.featureSlug && projectId) {
      const { featureSlug } = input
      void import("./feature-service").then(({ refreshFeatureStage }) =>
        refreshFeatureStage(this, projectId, featureSlug)).catch(this.reportError)
    }
    this.changed()
    this.wake()
    return forCaller(receipt)
  }
  async workProjects(taskId: string, query?: string, cursor?: number) {
    const source = () => {
      const task = this.workToolSource(taskId)
      if ((task.workId && !task.spaceId) || (task.mockSource && task.mockSource.transport !== "im") ||
          !(task.spaceId && task.workId) && !this.store.hasWorkUserRequest(taskId))
        throw new BotError("CONFLICT", "请从 Bot 主对话交办项目工作")
      return task
    }
    const task = source()
    const scope = { botId: task.botId, audience: botTaskAudience(task) }
    const choices = this.projectChoices(scope)
    const remote = !!task.mockSource
    const filter = query?.trim()
    if (remote && !choices && !filter)
      throw new BotError("CONFLICT", "请在桌面主对话中浏览全部项目；招乎私聊可按名称查询。")
    if (choices?.length === 0) return { items: [], nextCursor: null }
    if (this.runtime.availableProjectPage) {
      const offset = cursor ?? 0
      const page = await this.runtime.availableProjectPage(remote, { query: filter, ids: choices, offset, limit: 20 })
      source()
      const current = this.projectChoices(scope)
      // Offsets only apply to the scope that produced this page.
      if (choices?.length !== current?.length || choices?.some((id, index) => id !== current?.[index]))
        throw new BotError("CONFLICT", "关联项目已更新，请重新查询。")
      const allowed = current && new Set(current)
      return {
        items: page.items.filter(p => !allowed || allowed.has(p.id)).map(p => ({ projectId: p.id, name: p.name, archived: false })),
        nextCursor: offset + 20 < page.matched ? offset + 20 : null
      }
    }
    if (this.runtime.availableProjects || choices || remote) {
      const catalog = await this.runtime.availableProjects?.(remote, filter)
      if (!catalog) throw new BotError("CONFLICT", "项目目录暂时不可用，请稍后重试。")
      source()
      const current = this.projectChoices(scope)
      const visible = catalog.filter(project =>
        (!choices || choices.includes(project.id)) && (!current || current.includes(project.id)))
      const offset = cursor ?? 0
      return {
        items: visible.slice(offset, offset + 20).map(p => ({ projectId: p.id, name: p.name, archived: false })),
        nextCursor: offset + 20 < visible.length ? offset + 20 : null
      }
    }
    if (!this.runtime.workspaces) throw new BotError("CONFLICT", "当前主机不支持查询项目")
    const page = await this.runtime.workspaces.projects(filter, cursor)
    source()
    const current = this.projectChoices(scope)
    return current ? { ...page, items: page.items.filter(item => current.includes(item.projectId)) } : page
  }
  private async pendingWork(botId: string, workId: string): Promise<boolean> {
    const { threadId } = this.store.getWork(botId, workId)
    await this.recovery?.waitFor(threadId)
    this.requireRunning()
    return (await this.runtime.hasPendingWork?.([threadId])) ?? false
  }

  registerCompletionVerifier(verifierId: string, verifier: BotWorkCompletionVerifier): void {
    this.boardLifecycle.registerCompletionVerifier(verifierId, verifier)
  }

  getProjectConfig(projectId: string) { return this.store.getProjectConfig(projectId) }
  listProjectConfigs() { return this.store.listProjectConfigs() }
  projectConfigForThread(threadId: string, botId: string) { return this.store.projectConfigForThread(threadId, botId) }

  private boardProjectNames = new Map<string, string>()
  private async readBoardProjects(ids?: readonly string[]): Promise<readonly BotBoardProject[]> {
    const projects = await this.runtime.boardProjects?.(ids) ?? []
    if (ids === undefined) {
      this.boardProjectNames = new Map(projects.map(project => [project.projectId, project.name]))
    } else {
      const requested = new Set(ids)
      for (const id of requested) this.boardProjectNames.delete(id)
      for (const project of projects) {
        if (requested.has(project.projectId)) this.boardProjectNames.set(project.projectId, project.name)
      }
    }
    return projects
  }
  private async requireBoardProject(projectId: string): Promise<BotBoardProject> {
    const project = (await this.readBoardProjects([projectId])).find(candidate => candidate.projectId === projectId)
    if (!project) throw new BotError("NOT_FOUND", "项目不存在")
    return project
  }

  async setProjectConfig(projectId: string, botId: string): Promise<BotProjectConfig> {
    this.requireRunning()
    let deleted = false
    const stop = onHarnessFeatureCatalogChange((id, _slugs, change) => {
      if (id === projectId && change === "deleted") deleted = true
    })
    try {
      await this.requireBoardProject(projectId)
      if (deleted) throw new BotError("NOT_FOUND", "项目已删除")
      const previous = this.store.getProjectConfig(projectId)
      this.store.setProjectConfig(projectId, botId)
      if (previous?.defaultBotId !== botId) {
        this.revokePreviousProjectChannels(previous)
        void this.runtime.refreshProjectFeatures?.(projectId).catch(this.reportError)
        void this.runtime.reportProjectBindingChange?.(projectId).catch(this.reportError)
      }
      this.changed({ featureTargetsChanged: true })
      return this.store.requireProjectConfig(projectId)
    } finally {
      stop()
    }
  }

  async clearProjectConfig(projectId: string): Promise<void> {
    this.requireRunning()
    const previous = this.store.getProjectConfig(projectId)
    this.store.setProjectConfig(projectId, null)
    this.revokePreviousProjectChannels(previous)
    if (previous) void this.runtime.reportProjectBindingChange?.(projectId).catch(this.reportError)
    this.changed({ featureTargetsChanged: true })
  }

  private releaseProjectMainThread({ defaultBotId, mainThreadId, spaceId }: BotProjectConfig): void {
    if (!mainThreadId) return
    for (const task of this.store.pendingTasksForThread(mainThreadId)) {
      if (task.botId === defaultBotId && task.spaceId === spaceId) this.cancelSingleTask(task.id)
    }
    void this.runtime.releaseProjectBrowser?.(botProjectBrowserScope(mainThreadId, defaultBotId)).catch(this.reportError)
  }

  private revokePreviousProjectChannels(previous: BotProjectConfig | null): void {
    if (!previous) return
    this.releaseProjectMainThread(previous)
    for (const channel of previous.imChannels ?? []) {
      if (!channel.bindingId) continue
      if (channel.channelType === "dm") {
        botInteractionRoutes.invalidateBinding(channel.bindingId, previous.spaceId)
      } else {
        const binding = this.store.im.get(previous.defaultBotId, channel.bindingId)
        this.revokeImBinding(previous.defaultBotId, binding.id, binding.grantVersion)
      }
    }
  }

  async ensureProjectMainThread(projectId: string): Promise<BotProjectConfig> {
    this.requireRunning()
    await this.requireBoardProject(projectId)
    const config = this.store.requireProjectConfig(projectId)
    const workspace = await this.runtime.workspaces?.resolve(config.defaultBotId, { kind: "project", projectId })
    if (!workspace || !this.runtime.prepareProjectMainThread)
      throw new BotError("CONFLICT", "项目主会话服务尚未就绪")
    const result = this.ensureBoardProjectThread(config, workspace)
    this.changed()
    return result
  }

  private ensureBoardProjectThread(config: BotProjectConfig, workspace: BotWorkWorkspace): BotProjectConfig {
    return this.store.ensureProjectMainThread(config.projectId, current => {
      if (current.defaultBotId !== config.defaultBotId) throw new BotError("CONFLICT", "项目负责 Bot 已更换，请重试")
      this.runtime.prepareProjectMainThread?.(this.getBot(current.defaultBotId), current, workspace)
    })
  }

  async syncProjectFeatures(projectId: string, features: readonly CatalogFeature[], isCurrent = () => true) {
    if (this.stopping || !isCurrent()) return
    const config = this.store.getProjectConfig(projectId)
    if (!config) return
    const bot = this.getBot(config.defaultBotId)
    if (bot.archived || bot.deleting) return
    const visible = features.filter(f => f.slug && f.location !== "archived" && f.featureStatus !== "archived")
    for (const { slug, location, featureStatus } of features) {
      if (slug && (location === "archived" || featureStatus === "archived"))
        this.syncFeatureProgress(projectId, slug, "archived")
    }
    const missing = visible.filter(f => !this.store.featureWorkId(projectId, f.slug))
    if (missing.length) {
      const project = await this.requireBoardProject(projectId)
      const workspace = await this.runtime.workspaces?.resolve(bot.id, { kind: "project", projectId })
      if (!workspace || !this.runtime.prepareProjectMainThread || this.stopping || !isCurrent() ||
          this.store.getProjectConfig(projectId)?.defaultBotId !== bot.id) return
      this.ensureBoardProjectThread(config, workspace)
      for (const { slug, title } of missing) {
        this.store.ensureFeatureWork(projectId, slug, title || slug, workspace, project.projectCode)
      }
      this.changed()
      void import("./feature-service").then(async ({ refreshFeatureStage }) => {
        for (const { slug } of missing) {
          if (this.stopping) return
          await refreshFeatureStage(this, projectId, slug)
        }
      }).catch(this.reportError)
    }
    for (const feature of visible) {
      const { slug, title, featureStatus } = feature
      const id = this.store.featureWorkId(projectId, slug)
      const name = title?.trim().slice(0, 160)
      if (id && name) {
        const work = this.store.getBoardWork(id)
        if (work.title !== name) {
          this.store.updateBoardMetadata(work, { title: name })
          this.changed()
        }
      }
      this.syncFeatureProgress(projectId, slug, featureStatus)
    }
  }

  async getBoardWorkFeatureDetail(workId: unknown) {
    const work = this.store.getBoardWork(botIdentifier(workId))
    if (!work.projectId || !work.featureSlug) return null
    const { readFeatureSnapshotFull } = await import("./feature-service")
    return readFeatureSnapshotFull(this, work.projectId, work.featureSlug, this.store.workFeatureOwner(work.id)?.id)
  }

  async createDraftWork(input: unknown): Promise<BotBoardWorkItem> {
    this.requireRunning()
    const draft = parseBoardDraft(input)
    if (draft.featureSlug) throw new BotError("INVALID_INPUT", "特性卡由项目模式自动同步")
    const key = `draft:${draft.requestKey}`
    const old = this.store.boardCommandReceipt<BotBoardWorkItem>(key, draft)
    if (old) return this.board.projectItem(old)
    const project = draft.projectId ? await this.requireBoardProject(draft.projectId) : undefined
    const config = project && this.store.requireProjectConfig(project.projectId)
    const workspace = await this.runtime.workspaces?.resolve(config?.defaultBotId ?? draft.botId!,
      project ? { kind: "project", projectId: project.projectId } : undefined)
    if (config && (!workspace || !this.runtime.prepareProjectMainThread))
      throw new BotError("CONFLICT", "项目主会话服务尚未就绪")
    const result = this.store.boardCommand(key, draft, () => {
      if (config && workspace) this.ensureBoardProjectThread(config, workspace)
      return this.store.insertBoardDraft(draft, workspace, project?.projectCode)
    })
    this.changed()
    return this.board.projectItem(result)
  }

  private async boardMutation<T extends BotBoardWorkOperation>(
    action: string, input: T, apply: (work: BotBoardWorkItem) => BotBoardWorkItem | Promise<BotBoardWorkItem>
  ): Promise<BotBoardWorkItem> {
    this.requireRunning()
    const receipt = this.boardLifecycle.receipt<BotBoardWorkItem>(action, input)
    if (receipt) return this.board.projectItem(receipt)
    const work = this.store.getBoardWork(input.workId)
    const result = await apply(work)
    this.changed()
    this.wake()
    return this.board.projectItem(result)
  }

  listBoardWorkWakeups(workId: unknown): BotSchedule[] {
    this.requireRunning()
    const work = this.store.getBoardWork(botIdentifier(workId))
    return this.store.listBoardWorkWakeups(work.id)
  }

  saveBoardWorkWakeup(input: unknown): BotSchedule {
    this.requireRunning()
    const schedule = this.store.saveBoardWorkWakeup(input)
    this.armSchedules()
    this.changed()
    return schedule
  }

  deleteBoardWorkWakeup(input: unknown): void {
    this.requireRunning()
    this.store.deleteBoardWorkWakeup(input)
    this.armSchedules()
    this.changed()
  }

  botWorkFollowupClockHint(): string {
    return formatBotWorkFollowupClockHint(this.store.boardTimestamp())
  }

  setBotWorkFollowup(taskId: string, input: BotWorkFollowupInput): BotWorkFollowupResult {
    const task = this.workToolSource(taskId)
    if (isWorkQuestion(task)) throw new WorkUpdateUnavailable(true)
    const now = this.store.boardTimestamp()
    const schedule = this.store.setBotWorkFollowup(task, input, now)
    this.armSchedules()
    this.changed()
    return schedule
  }

  async ensureFeatureWorkForDirectControl(
    projectId: string,
    slug: string,
    title: string
  ): Promise<BotBoardWorkItem> {
    this.requireRunning()
    const id = this.store.featureWorkId(projectId, slug)
    if (id) return this.store.getBoardWork(id)
    const project = await this.requireBoardProject(projectId)
    const config = this.store.requireProjectConfig(projectId)
    const bot = this.getBot(config.defaultBotId)
    if (bot.archived || bot.deleting) throw new BotError("CONFLICT", "负责 Bot 当前不可用")
    const workspace = await this.runtime.workspaces?.resolve(config.defaultBotId, { kind: "project", projectId })
    if (!workspace || !this.runtime.prepareProjectMainThread)
      throw new BotError("CONFLICT", "项目主会话服务尚未就绪")
    this.requireRunning()
    this.ensureBoardProjectThread(config, workspace)
    const created = this.store.ensureFeatureWork(projectId, slug, title, workspace, project.projectCode)
    void import("./feature-service").then(({ refreshFeatureStage }) =>
      refreshFeatureStage(this, projectId, slug)).catch(this.reportError)
    this.changed()
    return created
  }

  checkBoardWorkNow(input: unknown): Promise<BotBoardWorkItem> {
    const operation = parseBoardOperation(input)
    return this.boardMutation("checkNow", operation, async work => {
      if (work.projectId && work.featureSlug) {
        const current = this.boardLifecycle.apply("checkNow", operation, () => {})
        const { refreshFeatureStage } = await import("./feature-service")
        await refreshFeatureStage(this, work.projectId, work.featureSlug, true)
        return this.store.getBoardWork(current.id)
      }
      return this.boardLifecycle.apply("checkNow", operation, current => {
        this.store.enqueueBoardCheckNow(current, operation.operationId)
      })
    })
  }

  startWork(input: unknown) {
    const operation = parseBoardStartWork(input)
    return this.boardMutation("start", operation, async () => {
      const started = this.boardLifecycle.startWork(operation)
      if (started.projectId && started.featureSlug) {
        const { startBoardFeatureWork } = await import("./feature-command")
        await startBoardFeatureWork(this, started, operation)
        return this.store.getBoardWork(started.id)
      }
      return started
    })
  }

  commentBoardWork(input: unknown) {
    const operation = parseBoardComment(input)
    return this.boardMutation("comment", operation, async work => {
      if (work.projectId && work.featureSlug) {
        const { assertBoardFeatureCommentAllowed, commentBoardFeatureWork } = await import("./feature-command")
        assertBoardFeatureCommentAllowed(work, operation.targetThreadId)
        const updated = this.boardLifecycle.commentWork(operation)
        await commentBoardFeatureWork(this, updated, operation)
        return this.store.getBoardWork(updated.id)
      }
      return this.boardLifecycle.commentWork(operation)
    })
  }

  controlFeatureWork(input: unknown) {
    const operation = parseBoardControlFeature(input)
    return this.boardMutation("controlFeature", operation, async work => {
      if (!work.projectId || !work.featureSlug)
        throw new BotError("CONFLICT", "仅特性卡支持此操作")
      const { controlBoardFeatureWork } = await import("./feature-command")
      if (operation.action === "stop" || operation.action === "interrupt") {
        if (work.version !== operation.expectedVersion)
          throw new BotError("CONFLICT", "工作状态已变化，请刷新")
        if (work.deletionPending || work.deletionCommitted)
          throw new BotError("CONFLICT", "任务正在删除或已删除")
        await controlBoardFeatureWork(this, work, operation)
        return this.store.boardCommand(`controlFeature:${operation.operationId}`, operation, () =>
          this.store.getBoardWork(work.id)
        )
      }
      const updated = this.boardLifecycle.prepareControlFeatureWork(operation)
      await controlBoardFeatureWork(this, updated, operation)
      return this.store.getBoardWork(updated.id)
    })
  }

  updateBoardWorkMeta(input: unknown) {
    const operation = parseBoardMeta(input)
    return this.boardMutation("meta", operation, () => this.boardLifecycle.updateBoardWorkMeta(operation))
  }

  private async assertBoardIdle(work: BotBoardWorkItem): Promise<void> {
    if (await this.pendingWork(work.botId, work.id) || this.hasActiveBoardExecution(work.id))
      throw new BotError("CONFLICT", "请先处理待办或停止当前执行")
  }

  correctBoardStatus(input: unknown) {
    const operation = parseBoardCorrection(input)
    return this.boardMutation("correctStatus", operation, async work => {
      await this.assertBoardIdle(work)
      return this.boardLifecycle.correctStatus(operation)
    })
  }

  completeWorkManually(input: unknown) {
    const operation = parseBoardOperation(input)
    return this.boardMutation("complete", operation, async work => {
      const pending = await this.pendingWork(work.botId, work.id) || this.hasActiveBoardExecution(work.id)
      return this.boardLifecycle.completeWorkManually(operation, pending)
    })
  }

  async batchComplete(input: unknown) {
    this.requireRunning()
    const operation = parseBoardBatchComplete(input)
    const receipt = this.boardLifecycle.batchCompleteReceipt(operation)
    if (receipt) return receipt
    const idleVersions = new Map<string, number>()
    const scheduled = this.store.boardNextWakeups(operation.workIds)
    for (const workId of operation.workIds) {
      if (scheduled.has(workId)) continue
      let work: BotBoardWorkItem
      try {
        work = this.store.getBoardWork(workId)
      } catch (error) {
        if (error instanceof BotError && error.code === "NOT_FOUND") continue
        throw error
      }
      if (work.boardStatus !== "in_progress" || work.deletionPending || work.deletionCommitted ||
          this.store.boardWorkPending(work)) continue
      try {
        if (!(await this.pendingWork(work.botId, work.id))) idleVersions.set(workId, work.version)
      } catch (error) {
        this.reportError(error)
      }
    }
    const result = this.boardLifecycle.batchComplete(operation, idleVersions)
    if (result.completedIds.length) {
      this.changed()
      this.wake()
    }
    return result
  }

  acceptWorkReview(input: unknown) {
    const operation = parseBoardOperation(input)
    return this.boardMutation("acceptReview", operation, async work => {
      await this.assertBoardIdle(work)
      return this.boardLifecycle.acceptWorkReview(operation)
    })
  }

  rejectWorkReview(input: unknown) {
    const operation = parseBoardRejection(input)
    return this.boardMutation("rejectReview", operation, async work => {
      await this.assertBoardIdle(work)
      return this.boardLifecycle.rejectWorkReview(operation)
    })
  }

  reopenWork(input: unknown) {
    const operation = parseBoardOperation(input)
    return this.boardMutation("reopen", operation, () => this.boardLifecycle.reopenWork(operation))
  }

  async cancelWork(input: unknown) {
    const operation = parseBoardOperation(input)
    return this.boardMutation("cancel", operation, () => {
      const result = this.boardLifecycle.cancelWork(operation)
      this.stopWork(result.botId, result.id)
      return result
    })
  }

  private hasActiveBoardExecution(workId: string): boolean {
    for (const run of this.active.values()) {
      const activeWorkId = botTaskWorkFamily(run.task) ??
        (run.task.origin.kind === "work_result" ? run.task.origin.workId : undefined)
      if (activeWorkId === workId) return true
    }
    return this.pendingBotApprovalWorkIds().has(workId) || Boolean(this.store.getPendingWorkUserInput(workId))
  }

  async boardDeleteWork(
    input: unknown,
    deleteThread?: (threadId: string) => Promise<void>
  ): Promise<void> {
    this.requireRunning()
    const operation = parseBoardOperation(input)
    if (this.boardLifecycle.receipt<{ deleted: true }>("delete", operation)) return
    const work = this.store.getBoardWork(operation.workId)
    if (work.featureSlug) throw new BotError("CONFLICT", "特性卡由项目模式管理")
    if (work.deletionCommitted) return
    if (work.deletionPending) throw new BotError("CONFLICT", "原工作正在删除，请等待清理结果。")
    if (work.version !== operation.expectedVersion)
      throw new BotError("CONFLICT", "工作状态已变化，请刷新")
    if (
      this.hasActiveBoardExecution(work.id) ||
      this.store.boardWorkPending(work) ||
      await this.pendingWork(work.botId, work.id)
    )
      throw new BotError("CONFLICT", "请先停止当前执行后再删除此任务。")
    const allowedStatuses = ["todo", "in_progress", "done", "cancelled"] as const
    if (!allowedStatuses.includes(work.boardStatus as (typeof allowedStatuses)[number]))
      throw new BotError("CONFLICT", "请先处理或取消此任务后再删除。")
    const latest = this.store.getBoardWork(operation.workId)
    if (latest.version !== operation.expectedVersion)
      throw new BotError("CONFLICT", "工作状态已变化，请刷新")
    if (this.hasActiveBoardExecution(latest.id) || this.store.boardWorkPending(latest))
      throw new BotError("CONFLICT", "请先停止当前执行后再删除此任务。")
    this.store.cleanupBoardWorkBeforeDeletion(latest.id)
    this.armSchedules()
    const { deleteBoardBotWork } = await import("./work-deletion")
    const deletion = await deleteBoardBotWork(this, latest, deleteThread)
    if (deletion.state !== "deleted")
      throw new BotError("CONFLICT", deletion.error ?? "任务删除尚未完成，请重试。")
    this.store.boardCommand(`delete:${operation.operationId}`, operation, () => ({ deleted: true as const }))
    this.changed()
  }

  requireProjectThread(botId: string, threadId: string, projectId?: string) {
    this.requireRunning()
    return this.store.requireProjectThread(botId, threadId, projectId)
  }

  /** A retained task keeps its historical space even when the live project was removed or moved. */
  async assertProjectWorkspace(botId: string, threadId: string, path: string): Promise<void> {
    const { projectId } = this.requireProjectThread(botId, threadId)
    const current = await this.runtime.workspaces?.resolve(botId, { kind: "project", projectId })
    this.requireProjectThread(botId, threadId, projectId)
    if (current?.kind !== "project" || current.projectId !== projectId || current.path !== path)
      throw new BotError("CONFLICT", "项目目录已变化，无法访问原目录。")
  }

  requireDesktopProjectThread(botId: string, threadId: string, projectId?: string) {
    this.requireRunning()
    return this.store.requireDesktopProjectThread(botId, threadId, projectId)
  }

  async sendProjectMessage(projectId: string, input: SendBotMessageInput, expectedThreadId?: string): Promise<BotTask> {
    if (input.workId || input.skillDraftFromMain || input.skillDraftSourceThreadId || input.supplementRunId)
      throw new BotError("INVALID_INPUT", "请从对应任务对话发送消息。")
    const config = await this.ensureProjectMainThread(projectId)
    const threadId = expectedThreadId ?? config.mainThreadId!
    const enqueue = () => {
      // Recheck after file verification. Only the group composer can authorize a group send.
      this.requireDesktopProjectThread(input.botId, threadId, projectId)
      return this.notifyUserMessageAccepted(this.store.enqueue(input, { kind: "user" }, undefined, threadId))
    }
    const task = input.explicitSkill ? await this.sendWithSelectedSkill(input, enqueue, threadId) : enqueue()
    return desktopSendReceipt(await this.waitForDesktopImageInput(task))
  }

  async reportGroupDeliveryChange(taskId: string, change: GroupDeliveryChange, outcome: BotWorkOutcomeReport) {
    const task = this.workToolSource(taskId)
    const result = this.reportBoardOutcome(taskId, outcome)
    if (result.groupNotification) return result
    return this.considerGroupChange(task, change, outcome)
  }

  private async considerGroupChange(task: BotTask, change: GroupDeliveryChange, outcome: BotWorkOutcomeReport) {
    const taskId = task.id
    const remainingWork = change.remainingWork ?? outcome.waitingOn ?? outcome.blockedReason
    if (remainingWork && (outcome.status === "in_progress" || outcome.status === "blocked")) {
      if (change.kind === "deadline" && outcome.waitingExternal)
        this.active.get(taskId)!.reportedDeadlineForWait = true
      await this.reviewGroupDeliveryChange(task, { ...change, remainingWork })
    }
    return { recorded: true, guidance: "Include the confirmed delivery change in the final result when ready." }
  }

  async beforeGroupQuestion(taskId: string, deadline: string | null) {
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted) return
    // The question is a fallback for this wait. An explicit outcome for the same
    // external wait has already gone through the owner's decision.
    const alreadyReported = run.reportedDeadlineForWait
    run.reportedDeadlineForWait = false
    if (deadline && !alreadyReported)
      await this.reviewGroupDeliveryChange(this.workToolSource(taskId), {
        kind: "deadline", fact: deadline, remainingWork: "交付需要等待群成员回答。"
      })
  }

  private async reviewGroupDeliveryChange(task: BotTask, change: GroupDeliveryChange) {
    const taskId = task.id
    const run = this.active.get(taskId)!
    if ((task.origin.kind === "work" || task.origin.kind === "schedule") && task.origin.delivery?.confirmBeforeSending) return
    const hasQuestion = () => change.kind === "blocker" && Boolean(this.runtime.pendingUserInput?.(task))
    const destination = !hasQuestion() && this.store.im.groupUpdateTarget(task, change)
    const review = this.runtime.reviewGroupUpdate
    if (destination && review) {
      const reviews = run.groupUpdateReviews ??= new Map()
      if (!reviews.has(destination.key)) {
        const owner = this.store.getBot(this.store.im.continuationOwner(task))
        const decision = async () => {
          const message = await review(owner, change, run.controller.signal, run.lastGroupUpdate)
          if (message && !run.controller.signal.aborted && !hasQuestion() &&
              this.store.im.confirmedGroupUpdate(task, { ...change, summary: message })) run.lastGroupUpdate = message
        }
        // Optional publication failure must not stop the originating work or its final report.
        reviews.set(destination.key, decision().catch(() => {
          console.warn("[bots] Optional group update could not be reviewed", taskId)
        }))
      }
      await reviews.get(destination.key)
    }
  }
  sendGroupInteraction(taskId: string, requestId: string, text: string) {
    return this.store.im.groupInteraction(this.store.getTask(taskId), requestId, text)
  }
  closeGroupInteraction(taskId: string, requestId: string) {
    this.store.im.closeGroupInteraction(taskId, requestId)
  }
  groupQuestionDelivered(taskId: string) {
    this.store.im.questionTakesPrecedence(taskId)
  }
  markBoardRead(workId: unknown, throughEventId: number) {
    this.requireRunning()
    if (this.store.markBoardRead(botIdentifier(workId), throughEventId)) this.changed()
  }

  boardTimeline(workId: unknown, beforeId?: number) {
    this.requireRunning()
    return this.store.boardTimeline(botIdentifier(workId), beforeId)
  }

  canUpdateWork(taskId: string): boolean {
    const run = this.active.get(taskId)
    return !!run?.task.workId && !run.controller.signal.aborted &&
      workUpdateAccess(run.task, this.store.workUpdateBoard(run.task.workId)) === "report"
  }

  private requireWorkUpdateTarget(task: BotTask, status?: BotWorkOutcomeReport["status"]) {
    const work = task.workId ? this.store.boardSettlementWork(task.workId, task.botId) : undefined
    const access = workUpdateAccess(task, work, status === "complete_request")
    if (!work || access === "none") throw new WorkUpdateUnavailable()
    if (status && access === "comment") throw new WorkUpdateUnavailable(true)
    return work
  }

  private workRecordReceipt(task: BotTask) {
    const bindingId = groupDeliveryBindingId(task)
    return bindingId && this.imGateway.publicationMode(bindingId) === "key_updates"
      ? { recorded: true, groupNotification: "not_sent" as const }
      : { recorded: true }
  }

  addBoardComment(taskId: string, input: { requestKey: string; body: string }) {
    const task = this.workToolSource(taskId)
    const work = this.requireWorkUpdateTarget(task)
    this.store.addBoardBotComment(work, task, input.requestKey, input.body)
    const run = this.active.get(taskId)!
    run.boardComment = true
    this.store.savePendingWorkUpdate(taskId, { boardOutcome: run.boardOutcome, boardComment: true })
    this.changed()
    return this.workRecordReceipt(task)
  }

  updateWorkProgress(taskId: string, input: Omit<BotWorkOutcomeReport, "status"> & {
    status?: BotWorkOutcomeReport["status"]; detail?: string; requestKey?: string; deliveryChange?: GroupDeliveryChange
  }) {
    const { status, detail, requestKey, deliveryChange, ...fields } = input
    const task = this.workToolSource(taskId)
    if (!task.workId || task.legacyWorkUpdates)
      throw new BotError("CONFLICT", "本轮任务不支持统一更新")
    const body = detail ?? fields.summary
    const key = requestKey ?? createHash("sha256").update(status ? JSON.stringify(input) : body).digest("hex")
    if (!status) {
      if (fields.evidence || fields.waitingOn || fields.waitingExternal || fields.blockedReason || fields.actionHint || deliveryChange)
        throw new BotError("INVALID_INPUT", "仅答疑时只需提供摘要和可选正文，汇报进展请指定状态")
      return this.addBoardComment(taskId, { requestKey: key, body })
    }
    if (deliveryChange && !groupDeliveryBindingId(task))
      throw new BotError("CONFLICT", "本任务不能汇报群交付变化")
    const report = { ...fields, status, ...(status === "in_progress" && fields.waitingOn ? { waitingExternal: true } : {}) }
    const result = this.reportBoardOutcome(taskId, report, { key, body })
    return deliveryChange && !result.groupNotification ? this.considerGroupChange(task, deliveryChange, report) : result
  }

  reportBoardOutcome(taskId: string, report: BotWorkOutcomeReport, note?: PendingWorkUpdate["updateNote"]) {
    const task = this.workToolSource(taskId)
    const work = this.requireWorkUpdateTarget(task, report.status)
    if (report.waitingExternal && report.status !== "in_progress")
      throw new BotError("INVALID_INPUT", "等待外部条件时请上报进行中状态")
    if (report.status === "complete_request" && work.completionPolicy !== "auto_on_criteria")
      throw new BotError("INVALID_INPUT", "请提交审核，由用户确认完成")
    const run = this.active.get(taskId)!
    if (note && run.updateNote?.key === note.key &&
        (run.updateNote.body !== note.body || !isDeepStrictEqual(run.boardOutcome, report)))
      throw new BotError("CONFLICT", "更新标识已用于不同内容")
    if (work.boardStatus === "in_review") {
      if (report.status === "in_progress") {
        this.store.beginBoardRevision(task, work, report.summary)
        run.task = this.store.getTask(taskId)
        run.startRevisionReview?.()
        this.changed()
      } else if (!note || (report.status !== "in_review" && report.status !== "blocked")) {
        throw new BotError("CONFLICT", "任务已在审核中。修改前请先上报进行中，单纯答疑无需更新状态。")
      }
    }
    run.boardOutcome = report
    run.updateNote = note
    this.store.savePendingWorkUpdate(taskId, { boardOutcome: report, updateNote: note, boardComment: run.boardComment })
    return this.workRecordReceipt(task)
  }

  needsWorkUpdate(taskId: string): boolean {
    const run = this.active.get(taskId)
    return !!run && !run.boardOutcome && !run.boardComment && this.canUpdateWork(taskId)
  }

  isQuietTaskWakeup(taskId: string): boolean {
    const run = this.active.get(taskId)
    return run?.task.origin.kind === "schedule" && run.task.origin.taskWakeup?.mode === "check_in" &&
      !run.boardComment && run.boardOutcome?.status === "in_progress" &&
      (run.boardOutcome.waitingExternal === true || !run.boardDelivered)
  }

  recordBoardDelivery(taskId: string, receipt?: { files: BotDeliveredFile[]; callId: string; messageId: string }): void {
    const run = this.active.get(taskId)
    if (!run?.task.workId || run.controller.signal.aborted) return
    run.boardDelivered = true
    if (!receipt) return
    const { files, callId, messageId } = receipt
    const retained = new Map(run.boardFiles?.map(item => [item.file.filePath, item]))
    files.forEach((file, fileIndex) => {
      if (file.attachmentPath) retained.set(file.filePath,
        { file, source: { threadId: run.task.threadId, assistantMessageId: messageId, callId, fileIndex } })
    })
    run.boardFiles = [...retained.values()].slice(-8)
  }

  private runningBoardWorks() {
    const works = new Map<string, { id: string; projectId: string | null }>()
    for (const run of this.active.values()) {
      const workId = botTaskWorkFamily(run.task) ??
        (run.task.origin.kind === "work_result" ? run.task.origin.workId : undefined)
      if (!workId || works.has(workId) || run.controller.signal.aborted || run.browserHelp ||
          this.store.getTask(run.task.id).state !== "running" || this.runtime.pendingUserInput?.(run.task) ||
          (run.lease.approvalRequestIds?.size && this.runtime.pendingApproval?.(run.task, run.lease.approvalRequestIds))) continue
      const work = this.store.boardRunningIdentity(workId)
      if (work) works.set(workId, work)
    }
    for (const work of this.store.listActiveFeatureWorks()) {
      if ((work.boardStatus !== "todo" && work.boardStatus !== "in_progress") || works.has(work.id) || !work.projectId || !work.featureSlug) continue
      const snapshot = this.featureBoardProjection?.(work.projectId, work.featureSlug)
      if (snapshot?.attentions.length) continue
      const runningManaged = snapshot?.managedRun?.status === "running"
      const runningTurn = this.featureTurns.activity(workFeatureOwnerId(work.id))?.phase === "running"
      if (runningManaged || runningTurn || snapshot?.sessionRunning) {
        works.set(work.id, { id: work.id, projectId: work.projectId })
      }
    }
    return [...works.values()]
  }

  private pendingBotApprovalWorkIds(): Map<string, string> {
    const approvals = new Map<string, string>()
    for (const { task, lease, controller } of this.active.values()) {
      const workId = botTaskWorkFamily(task)
      if (!workId || controller.signal.aborted || task.mockSource || !lease.approvalRequestIds?.size) continue
      const requestId = this.runtime.pendingApproval?.(task, lease.approvalRequestIds)
      if (requestId) approvals.set(workId, requestId)
    }
    return approvals
  }

  pendingApprovalWorkIds(): ReadonlyMap<string, string> {
    const approvals = this.pendingBotApprovalWorkIds()
    if (this.runtime.pendingFeatureApproval) {
      for (const work of this.store.listActiveFeatureWorks()) {
        if (approvals.has(work.id)) continue
        const requestId = this.runtime.pendingFeatureApproval(this.featureNativeThreadIds(work))
        if (requestId) approvals.set(work.id, requestId)
      }
    }
    return approvals
  }

  private refreshBoardWait(task: BotTask): void {
    const workId = task.workId
    if (!workId || (task.mockSource && (task.mockSource.transport !== "im" || (!task.spaceId && task.mockSource.personal))) ||
        task.claimedBoardEpoch == null) return
    const now = this.store.boardTimestamp()
    const work = this.store.boardSettlementWork(workId, task.botId)
    if (!work || work.boardEpoch !== task.claimedBoardEpoch || !(work.boardStatus === "in_progress" ||
        (work.boardStatus === "blocked" && ["user_input", "browser"].includes(work.blockedInfo?.kind ?? "")))) return
    const runs = [...this.active.values()].filter(run => run.task.workId === workId &&
      run.task.claimedBoardEpoch === work.boardEpoch && !run.controller.signal.aborted)
    const asking = runs.map(run => ({ task: run.task, question: this.runtime.pendingUserInput?.(run.task) }))
      .find(run => run.question)
    const question = asking?.question
    if (asking && question && !question.kind && canAnswerWorkRequest(question, asking.task)) {
      const route = botInteractionRoutes.addressedQuestion(question.threadId, question.requestId) ??
        botInteractionRoutes.queuedGroup(question.threadId) ?? botInteractionRoutes.forQuestion(question.threadId)
      const proof = asking.task.mockSource ?? asking.task.origin.groupReplySource
      const nativeBindingId = !route && !work.spaceId && proof?.transport === "im" && !proof.personal &&
        this.store.im.groupReplyAllowed(asking.task) ? proof.bindingId : undefined
      if (this.store.recordWorkUserInput({ requestId: question.requestId, workId, taskId: asking.task.id,
        expectedBoardEpoch: work.boardEpoch,
        bindingId: route?.durableBindingId ?? nativeBindingId,
        payload: question })) {
        this.runtime.bindWorkUserInputResponse?.(question.requestId, response => {
          if (this.active.get(asking.task.id)?.imWait) return false
          const accepted = this.store.resolveLiveWorkUserInput(response)
          if (accepted) this.changed()
          return accepted
        })
        return
      }
    }
    // An original-sender sign-off owns its own publication receipt and recovery.
    if (!work.spaceId && task.mockSource && question?.kind) return
    const browser = runs.find(run => run.browserHelp)?.browserHelp
    if (question || browser) {
      const kind = question ? "user_input" : "browser"
      if (work.blockedInfo?.kind !== kind || work.blockedInfo?.requestId !== question?.requestId)
        this.store.transitionBoardStatusWithCas(workId, work.boardEpoch, work.boardStatus, "blocked", {
          blocked: { kind, requestId: question?.requestId,
            reason: question ? question.questions[0]?.question.slice(0, 500) || "等待你的回答" : browser!.instruction, sinceAt: now }
        })
    } else if (work.boardStatus !== "in_progress" && !this.active.get(task.id)?.keepDesktopQuestion)
      this.store.transitionBoardStatusWithCas(workId, work.boardEpoch, work.boardStatus, "in_progress")
  }
  changeWorkControl(input: BotWorkControlInput): BotWorkItem {
    this.requireRunning()
    const work = this.store.changeWorkControl(input)
    this.finishWorkControlHandoffs(work.threadId)
    this.changed()
    // Reconsider the existing inbox on return; no new task or request is created.
    if (input.action === "return") {
      for (const run of this.active.values())
        if (run.task.threadId === work.threadId) this.onSteeringReady(run.task.id)
    }
    this.wake()
    return this.store.getWork(input.botId, input.workId)
  }
  workControlPending(botId: string, workId: string, taskId?: string) {
    this.requireRunning()
    return this.store.workControlPending(botId, workId, taskId)
  }
  retainReadyWorkService(taskId: string, serviceId: string, checkId: string, reason: string) {
    this.workToolSource(taskId)
    const receipt = this.store.retainReadyWorkService(taskId, serviceId, checkId, reason)
    this.changed()
    this.wake()
    return receipt
  }
  private readonly appliedWorkControlStops = new Map<string, Set<string>>()
  private finishWorkControlHandoffs(requestedThread?: string): void {
    const recovering = new Set<string>()
    const stops = this.store.workControlStops()
    const pending = new Set(stops.map(stop => stop.operationId))
    for (const id of this.appliedWorkControlStops.keys())
      if (!pending.has(id)) this.appliedWorkControlStops.delete(id)
    for (const stop of stops) {
      const applied = this.appliedWorkControlStops.get(stop.operationId) ?? new Set<string>()
      const remaining = stop.taskIds.filter(id => !applied.has(id))
      if (!remaining.length) continue
      // Cancelling a dispatcher can also cancel its peers' workflows and commands.
      // Wait for the exact stop sources, including completed owners, before applying it.
      if (this.recovery && !this.recovery.ready([stop.threadId, ...stop.sourceThreads],
        stop.threadId === requestedThread)) {
        // Revoke live leases now. Recovered workflows and queued sources still need full cleanup.
        for (const id of remaining) this.abortActiveRun(id)
        recovering.add(stop.threadId)
        continue
      }
      for (const id of remaining) {
        this.cancel(id, false)
        applied.add(id)
      }
      this.appliedWorkControlStops.set(stop.operationId, applied)
    }
    const activeThreads = new Set([
      ...recovering,
      ...[...this.active.values()].map(run => run.task.threadId),
      ...[...this.commandCancellations.values()].map(run => run.threadId)
    ])
    if (this.store.finishWorkControlHandoffs(activeThreads, threadId =>
      !this.recovery || this.recovery.ready([threadId], threadId === requestedThread))) {
      this.changed()
      this.wake()
    }
  }
  async changeWork(
    botId: string,
    workId: string,
    version: number,
    operationId: string,
    action: "complete" | "continue"
  ) {
    this.requireRunning()
    const pending = action === "complete" ? await this.pendingWork(botId, workId) : false
    this.requireRunning()
    const result = this.store.changeWork(
      botId,
      workId,
      version,
      operationId,
      action,
      undefined,
      pending
    )
    this.changed()
    this.wake()
    return result
  }
  initializeWorkThread(botId: string, workId: string) {
    this.store.initializeWorkThread(botId, workId)
  }
  get conversationLinks() {
    return this.store.conversations
  }
  conversationLinkChanged() {
    this.changed()
    this.wake()
  }
  async assertConversationLinkIdle(threadId: string, deletingWork?: { botId: string; workId: string }) {
    this.requireRunning()
    await this.recovery?.waitFor(threadId)
    this.requireRunning()
    if (deletingWork) {
      const work = this.getWorkForDeletion(deletingWork.botId, deletingWork.workId)
      if (work.threadId !== threadId || work.conversation?.origin !== "existing")
        throw new BotError("CONFLICT", "删除恢复只能解除保留的原会话。")
    }
    // A preserved original Team can consume its completed results after unlink.
    // Live work and terminal persistence still block; ordinary unlink stays strict.
    if (await this.runtime.hasPendingWork?.([threadId], deletingWork
      ? { allowPendingCoordinatorNotifications: true } : undefined))
      throw new BotError("CONFLICT", "请先处理此会话的后台执行和待通知结果。")
    this.requireRunning()
    if (deletingWork) this.getWorkForDeletion(deletingWork.botId, deletingWork.workId)
    if (this.store.pendingTasksForThread(threadId).length)
      throw new BotError("CONFLICT", "请先处理此会话的待办和正在执行的消息。")
  }
  conversation(botId: string, workId?: string) {
    const bot = this.getBot(botId),
      work = workId ? this.getWork(botId, workId) : undefined
    return {
      bot,
      work,
      threadId: work?.threadId ?? bot.threadId,
      browserScope: work ? botWorkBrowserScope(work.id, bot.id) : bot.id
    }
  }
  markUnread(kind: "bot" | "group", id: string): void {
    this.requireRunning()
    this.store.markUnread(kind, id)
    this.changed()
  }
  exchange(botId: string, taskId: string, groupId?: string, workId?: string, imConversationId?: string, projectMainThreadId?: string) {
    this.requireRunning()
    return this.store.exchange(botId, taskId, groupId, workId, imConversationId, projectMainThreadId)
  }
  exchangeHistory(
    botId: string,
    taskId: string,
    groupId?: string,
    before?: string,
    workId?: string,
    imConversationId?: string,
    projectMainThreadId?: string
  ) {
    this.requireRunning()
    return this.store.exchangeHistory(botId, taskId, groupId, before, workId, imConversationId, projectMainThreadId)
  }
  messageOrigins(botId: string, messageIds: string[], groupId?: string, workId?: string) {
    this.requireRunning()
    return this.store.messageOrigins(botId, messageIds, groupId, workId)
  }
  projectMessageOrigins(botId: string, messageIds: string[], threadId: string) {
    this.requireRunning()
    return this.store.projectMessageOrigins(botId, messageIds, threadId)
  }
  imMessageOrigins(botId: string, messageIds: string[], imConversationId: string) {
    this.requireRunning()
    return this.store.messageOrigins(botId, messageIds, undefined, undefined, false, imConversationId)
  }
  requestReceipts(botId: string, checks: BotRequestCheck[], workId?: string, projectMainThreadId?: string) {
    this.requireRunning()
    return this.store.requestReceipts(botId, checks, workId, projectMainThreadId)
  }
  markRead(kind: BotReadKind, id: string, throughVersion: number): void {
    this.requireRunning()
    this.store.markRead(kind, id, throughVersion)
    this.changed()
  }

  peers(taskId?: string): Array<{ id: string; name: string }> {
    this.requireRunning()
    const source = taskId ? this.store.getTask(taskId) : undefined
    const groupId = source ? botTaskGroupId(source) : undefined
    const members = groupId ? this.store.getGroup(groupId).memberIds : undefined
    return this.store.listBots()
      .filter(bot => !bot.archived && !bot.deleting && (!members || members.includes(bot.id)))
      .map(({ id, name }) => ({ id, name }))
  }

  saveGroup(input: BotGroupInput, existing?: { id: string; version: number }): BotGroup {
    this.requireRunning()
    const previous = existing ? this.store.getGroup(existing.id) : undefined
    const group = this.store.saveGroup(input, existing)
    const membershipChanged =
      previous && JSON.stringify(previous.memberIds) !== JSON.stringify(group.memberIds)
    for (const [id, run] of this.active) {
      const task = this.store.getTask(id)
      if (
        botTaskGroupId(task) === group.id &&
        (!group.memberIds.includes(task.botId) ||
          (membershipChanged && task.origin.kind === "discussion"))
      )
        run.controller.abort()
    }
    for (const id of previous?.memberIds ?? []) {
      if (group.memberIds.includes(id)) continue
      this.stopThreadRuns(id, botGroupMemberThread(group.id, id), this.store.pendingConversationTasks(id, group.id), group.id)
      try {
        void Promise.resolve(this.runtime.removeGroupMemberBrowser?.(group.id, id)).catch(
          this.reportError
        )
      } catch (error) {
        this.reportError(error)
      }
    }
    this.changed()
    this.wake()
    return group
  }
  groupMessages(id: string, cursor?: BotGroupHistoryCursor): BotGroupMessage[] {
    this.requireRunning()
    return this.store.groupMessages(id, cursor)
  }
  groupTaskDeliveries(groupId: string, taskId: string, authorBotId: string, includeHandoffFiles = false) {
    this.requireRunning()
    return this.store.groupTaskDeliveries(groupId, taskId, authorBotId, includeHandoffFiles)
  }
  groupTaskRequest(taskId: string): Pick<BotGroupMessage, "id" | "text" | "createdAt"> | null {
    this.requireRunning()
    return this.store.groupTaskRequest(taskId)
  }
  recordGroupQuestion(taskId: string, request: UserInputRequest): void {
    const run = this.active.get(taskId)
    if (!run) return
    if (this.store.recordGroupQuestion(taskId, request)) {
      this.changed()
      // A group message can arrive before the delegated tool registers its question.
      if (run.task.origin.kind === "bot" && run.steeringReady) this.onSteeringReady(taskId)
    }
  }
  recordGroupQuestionResult(taskId: string, requestId: string, resultId: string): void {
    if (!this.active.has(taskId)) return
    if (this.store.recordGroupQuestionResult(taskId, requestId, resultId)) this.changed()
  }
  groupTargets(taskId: string): import("../../shared/bots/im-channel").BotGroupTarget[] {
    this.requireRunning()
    const task = this.store.getTask(taskId)
    if (
      task.workId ||
      task.mockSource ||
      botTaskGroupId(task) ||
      (!this.store.hasDirectUserRequest(taskId) && !this.store.profileContinuationRequest(taskId))
    )
      throw new BotError("CONFLICT", "请从私人主对话选择交办群聊")
    return privateAppGroupTargets(this.getBot(task.botId), this.store.groups(), this.store.listBots())
  }

  private checkGroupMentions(refs: string[]) {
    if (!validMentionRefs(refs)) throw new BotError("INVALID_INPUT", "请选择有效且不重复的招乎群成员。")
    if (!botInteractionRoutes.members?.supported()) throw new BotError("CONFLICT", IM_GROUP_MENTIONS_UNAVAILABLE)
  }

  /** A supplied ID can verify the instruction's frozen group, never select another one. */
  private mentionDestination(taskId: string, groupId?: string) {
    this.requireRunning()
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted) throw new BotError("CONFLICT", "当前对话已结束。")
    const task = this.store.getTask(taskId)
    const proof = this.store.mentionTarget(task)
    if (!proof || (groupId !== undefined && groupId !== proof.bindingId) || task.state !== "running")
      throw new BotError("CONFLICT", "只能在已授权的当前招乎群中选择成员。")
    // Keep the original delivery grant. The instruction and its directory proofs
    // can change independently when a new user input joins the physical run.
    const reply = run.replyContext ??= { source: this.store.replyInstructionSource(task), candidates: new Map<string, ReplyCandidate>() }
    return { task, id: proof.bindingId, version: proof.grantVersion, reply }
  }

  async searchGroupMembers(taskId: string, groupId: string | undefined, keyword: string, offset: number, businessRole?: string) {
    const members = botInteractionRoutes.members
    if (!members?.supported()) throw new BotError("CONFLICT", IM_GROUP_MENTIONS_UNAVAILABLE)
    const { id, reply } = this.mentionDestination(taskId, groupId)
    const page = await members.search(id, keyword, offset, businessRole)
    const target = this.mentionDestination(taskId, id)
    if (target.reply !== reply) throw new BotError("CONFLICT", "本轮指令已变化，请重新查询群成员。")
    const legacy = target.task.threadContext?.mode === "reuse_bot_thread"
    const manual = this.store.im.manualWork(id, target.task.workId)
    // Browsing the roster must preserve the last targeted lookup. Only an
    // explicit name or role filter can replace the reason a candidate matched.
    const browsing = !businessRole && !keyword.trim()
    for (const member of page.members) {
      if (browsing && reply.candidates.has(member.memberRef)) continue
      reply.candidates.set(member.memberRef, legacy
        ? { legacyLabels: memberLabels(member), manual }
        : { businessRole: businessRole?.trim(), manual })
    }
    const sender = reply.source && this.store.im.replySender(reply.source)?.memberRef
    return !sender ? page : { ...page, members: page.members.map(member =>
      member.memberRef === sender ? { ...member, isSender: true } : member) }
  }

  private verifiedMembers(target: ReturnType<LocalBotHost["mentionDestination"]>, refs: string[]) {
    const { id, version, task, reply } = target
    const current = this.imGateway.groupMembers(id, version, refs, Date.now() - GROUP_MEMBER_FRESHNESS_MS)
    const manual = this.store.im.manualWork(id, task.workId)
    return refs.map(ref => {
      const proof = reply.candidates.get(ref)
      const member = current.get(ref)
      if (manual && !proof?.manual)
        throw new BotError("CONFLICT", "请在已授权的当前招乎群重新查询成员。")
      if (!proof || (!proof.legacyLabels && !member) ||
          (proof.businessRole && !member?.businessRoles?.includes(proof.businessRole)))
        throw new BotError("INVALID_INPUT", "请先使用 bot_search_group_members 在本群重新核实提醒对象。")
      return { ref, labels: proof.legacyLabels ?? memberLabels(member) }
    })
  }

  /** Questions own their recipients. They never borrow or consume a pending final @. */
  questionMentions(taskId: string, refs: string[]) {
    this.checkGroupMentions(refs)
    const target = this.mentionDestination(taskId)
    const names = this.verifiedMembers(target, refs).map(m => m.labels[0])
    const route = this.imGateway.binding(target.id)
    if (!route?.binding.conversationKey || route.binding.version !== target.version)
      throw new BotError("CONFLICT", "当前招乎群已断开。")
    return { route, names, isCurrent: () => {
      const run = this.active.get(taskId)
      if (!run || run.controller.signal.aborted || run.replyContext !== target.reply) return false
      const current = this.store.mentionTarget(this.store.getTask(taskId))
      return current?.bindingId === target.id && current.grantVersion === target.version
    } }
  }

  /** Selection only. The completed reply or its reviewed work result owns delivery. */
  setReplyMentions(taskId: string, refs?: string[], includeSender = false): number {
    const target = this.mentionDestination(taskId)
    const { task, id, version, reply } = target
    const { candidates } = reply
    let selected: string[] | undefined
    const labels: string[] = []
    try {
      if (typeof includeSender !== "boolean" ||
          (refs === undefined ? !includeSender : !Array.isArray(refs) || (refs.length > 0 && !validMentionRefs(refs))))
        throw new BotError("INVALID_INPUT", "请选择有效且不重复的招乎群成员。")
      const alreadyMentioned = this.store.im.desktopMentionRefs(task)
      const recipients = new Set<string>()
      for (const member of this.verifiedMembers(target, refs ?? [])) {
        if (alreadyMentioned.has(member.ref)) continue
        recipients.add(member.ref)
        labels.push(...member.labels)
      }
      if (includeSender) {
        const sender = reply.source && this.store.im.replySender(reply.source)?.memberRef
        if (!sender) throw new BotError("CONFLICT", "本轮没有可核实的招乎发信人。")
        // The authenticated event supplies the recipient. The local name, if
        // known, is for rendering only and must never be used for addressing.
        if (!recipients.has(sender)) {
          const label = candidates.get(sender)?.legacyLabels ??
            memberLabels(this.store.imGateway.groupMember(id, version, sender))
          labels.push(...label)
          recipients.add(sender)
        }
      }
      const verified = [...recipients]
      if (verified.length) this.checkGroupMentions(verified)
      selected = verified
    } finally {
      // A failed replacement retires the previous selection. A rejected first
      // attempt in manual mode must not suppress the original requester's receipt.
      if (selected || !this.store.im.manualWork(id, task.workId) || this.store.im.hasReplySelection(task.id))
        this.store.im.setReplyMentions(task, selected ?? [], selected?.length ? [...new Set(labels)] : [])
    }
    return selected.length
  }

  publishGroupMessage(taskId: string, callId: string, text: string, targetGroupId?: string, source: "app" | "zhaohu" = "app") {
    this.requireRunning()
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted) throw new BotError("CONFLICT", "当前群任务已结束")
    if (source !== "app") throw new BotError("CONFLICT", "请在对应的招乎群会话中发送消息。")
    const receipt =
      targetGroupId === undefined
        ? this.store.publishGroupMessage(taskId, callId, text)
        : this.store.publishGroupMessage(taskId, callId, text, targetGroupId)
    this.changed()
    // A directed public review joins only an already-running assignment of the
    // same human request. The model never selects a physical task or return route.
    for (const target of this.active.values()) {
      if (target.controller.signal.aborted || target.task.id === taskId ||
          botTaskGroupId(target.task) !== receipt.groupId) continue
      const feedback = this.store.groupFeedback(taskId, receipt.messageId, target.task.id)
      if (feedback) this.steerUserMessage(feedback)
    }
    this.wake()
    return receipt
  }
  publishGroupFiles(taskId: string, callId: string, files: BotDeliveredFile[], content = "",
    handoff?: () => { files: BotDeliveredFile[]; outputBindings?: Record<string, string>; forwardedOutputs?: Record<string, string> } | undefined): boolean {
    this.requireRunning()
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted)
      throw new BotError("CONFLICT", "任务已停止，无法继续交付附件")
    const fresh = this.store.publishGroupFiles(taskId, callId, files, content, handoff)
    if (fresh) this.changed()
    return fresh
  }
  /** Before recipients are frozen a group upload may be sent to any active member. */
  attachmentTextBudget(botId: string, groupId: string | undefined, workId: string | undefined,
    images: number, userTextChars = 0): number {
    const work = workId ? this.getWork(botId, workId) : null
    const members = groupId ? this.getGroup(groupId).memberIds : undefined
    const bots = members
      ? this.store.listBots().filter(bot => members.includes(bot.id) && !bot.archived && !bot.deleting)
      : [this.getBot(botId)]
    if (!bots.length) throw new BotError("CONFLICT", "群内没有可接收任务的 Bot")
    const budgets = bots.map(bot => {
      try {
        const endpoint = this.store.attachmentEndpoint!(bot, work, images > 0)
        return this.store.attachmentTextBudget!(endpoint, images, userTextChars, work?.id)
      } catch {
        // Import remains usable while the model catalog is unavailable. Send checks the actual audience.
        return DEFAULT_ATTACHMENT_TOTAL_CHARS
      }
    }).filter(budget => budget > 0)
    // A full candidate cannot block an upload intended for another member.
    // The exact audience (including zero budgets) is enforced at send time.
    return budgets.length ? Math.min(...budgets) : 0
  }

  assertDesktopReaderReady() {
    this.requireRunning()
    this.store.flushQaCleanup()
  }

  workspaceMentionEndpoint(botId: string, workId?: string) {
    this.requireRunning()
    // The mention preview uses this endpoint only if the whole draft contains images.
    return this.store.attachmentEndpoint!(this.getBot(botId), workId ? this.getWork(botId, workId) : null, true)
  }

  async preflightAttachments(input: BotAttachmentPreflight, assertSender?: () => void) {
    this.requireRunning()
    const row = () => {
      const work = input.botId && input.workId ? this.getWork(input.botId, input.workId) : undefined
      return work?.conversation ? getThreadCore(work.threadId) ?? undefined : undefined
    }
    const { files } = this.store.preflightAttachmentSources(input, row())
    for (const file of files) {
      if (file.attachment?.textSource || file.attachment?.deferredDocument) continue
      let source
      try { source = await recoverBotTextSource(file) }
      catch { throw new BotError("CONFLICT", "旧附件正文来源无法核对，请重新选择") }
      if (source) {
        this.requireRunning()
        this.store.preflightAttachmentSources(input, row())
        this.store.rememberAttachmentTextSource(file, source, !!input.groupId)
      }
    }
    assertSender?.()
    if (!input.displayOnly && botPreviewBudget(files) > MAX_MODEL_REQUEST_IMAGE_BYTES && files.some(file =>
      botInputImageCount(file) && !storedBotFigureSizes(file))) {
      const { measureBotDraftImages } = await import("./image-import")
      const lookup = (id: string) => {
        assertSender?.()
        this.requireRunning()
        const current = this.store.preflightAttachmentSources(input, row()).files.find(file => file.id === id)
        if (!current) throw new BotError("CONFLICT", "草稿附件授权已变更")
        return current
      }
      await measureBotDraftImages(files.filter(file => botInputImageCount(file)).map(file => file.id), lookup,
        (file, sizes) => this.rememberPreviewSizes(file, sizes))
    }
    assertSender?.()
    if (input.displayOnly || !files.some(file => file.attachment?.deferredDocument))
      return this.store.preflightAttachments(input, row())
    try {
      await this.store.prepareDeferredAttachments(input, this.lifecycle.signal, () => {
        this.requireRunning()
        assertSender?.()
        return this.store.preflightAttachmentSources(input, row())
      })
      assertSender?.()
      return this.store.preflightAttachments(input, row())
    } catch (error) {
      this.store.clearDeferredAttachments(input.inputIds)
      throw error
    }
  }
  queryGroupAttachmentSubmission(groupId: string, requestId: string) {
    this.requireRunning()
    return this.store.queryGroupAttachmentSubmission(groupId, requestId)
  }
  retryGroupAttachment(groupId: string, messageId: string, botId: string, attempt: number) {
    this.requireRunning()
    this.store.retryGroupAttachment(groupId, messageId, botId, attempt)
    this.changed()
    this.wake()
  }
  attachmentTransportEvent(taskId: string, event: "attempt" | "confirmed" | "rejected", httpStatus?: number) {
    this.store.attachmentTransportEvent(taskId, event, httpStatus)
    this.changed()
  }
  sendGroup(input: SendBotGroupMessageInput): void {
    this.requireRunning()
    const obsolete = this.store.groupDiscussionTask(input.groupId, input.requestId)
    const fresh = this.store.sendGroup(input, recipient => {
      const fallback = recipient.modelRef ? null : getAvailableModelConfigOrDefault()
      const requested = recipient.modelRef || (fallback ? toModelRef(fallback) : undefined)
      const pinned = Boolean(recipient.modelRef) || getGlobalRoutingMode() === "pinned"
      if (!eligibleChatImageModels(requested, pinned).length)
        throw new BotError("CONFLICT", `${recipient.name} 没有可用的视觉模型，请更换模型或收件人`)
    })
    if (fresh && obsolete) this.cancel(obsolete)
    this.changed()
    for (const run of this.active.values()) {
      if (botTaskGroupId(run.task) !== input.groupId || run.controller.signal.aborted ||
          !usesBotGroupMemberThread(run.task)) continue
      if (
        run.task.origin.kind === "notification" &&
        run.task.origin.notificationKind === "command"
      ) {
        // A new user request gets its own prompt/tools, never the notification's authority.
        if (fresh) run.lease.dismissQuestion?.()
        continue
      }
      if (run.task.origin.kind !== "group" && run.task.origin.kind !== "bot") continue
      if (!input.targetBotIds.includes(run.botId)) {
        if (fresh && run.task.origin.kind === "group") run.lease.dismissQuestion?.()
      } else
        for (const task of this.store.pendingConversationTasks(run.botId, input.groupId))
          if (task.origin.kind === "group" && task.origin.messageId === input.requestId)
            this.steerUserMessage(task)
    }
    this.wake()
  }

  delegate(
    taskId: string,
    target: string,
    message: string,
    key: string,
    outputFiles: string[] = [],
    routineRequest?: { userQuote: string; schedule: BotScheduleInput },
    feedbackForTaskId?: string,
    requireUserReview = false
  ): BotTask {
    this.requireRunning()
    if (
      this.active.get(taskId)?.controller.signal.aborted ||
      this.store.taskRootCancelled(this.store.getTask(taskId))
    )
      throw new BotError("CONFLICT", "任务已停止，不能继续交办")
    if (feedbackForTaskId && (routineRequest || botTaskGroupId(this.store.getTask(taskId))))
      throw new BotError("CONFLICT", "仅可补充当前私聊的协作请求")
    const task = this.store.delegate(taskId, target, message, key, outputFiles, feedbackForTaskId, undefined, routineRequest, requireUserReview)
    this.changed()
    this.steerUserMessage(task)
    this.wake()
    return task
  }

  peerHandoff(task: Pick<BotTask, "id">) {
    this.requireRunning()
    return this.store.peerHandoff(task.id)
  }

  hasPendingPeerDelivery(task: BotTask): boolean {
    return this.store.hasPendingPeerDelivery(task)
  }

  recordPeerDelivery(taskId: string, files: BotDeliveredFile[], outputBindings?: Record<string, string>, forwardedOutputs?: Record<string, string>): void {
    this.requireRunning()
    const run = this.active.get(taskId)
    if (!run || run.controller.signal.aborted)
      throw new BotError("CONFLICT", "任务已停止，无法记录交付附件")
    this.store.recordPeerDelivery(taskId, files, outputBindings, forwardedOutputs)
  }

  findSchedule(id: string) {
    return this.store.findSchedule(id)
  }

  async saveProjectSchedule(botId: string, input: BotScheduleInput, binding: BotDesktopWorkScheduleBinding) {
    if (!binding.projectMainThreadId || binding.imConversationId)
      throw new BotError("INVALID_INPUT", "项目例行任务缺少有效的主会话")
    const project = this.requireProjectThread(botId, binding.projectMainThreadId)
    // A new dedicated work inherits the project directory. Existing work keeps its own.
    const workspace = binding.workId ? undefined : await this.resolveNewWorkspace(
      { botId, audience: `space:${project.spaceId}` }, { kind: "project", projectId: project.projectId }
    )
    return this.saveSchedule(botId, input, undefined, undefined, { ...binding, workspace })
  }

  saveSchedule(
    botId: string,
    input: BotScheduleInput,
    existing?: BotScheduleEdit,
    sourceTaskId?: string,
    desktopWork?: BotWorkScheduleCreation
  ): BotSchedule {
    this.requireRunning()
    if (existing?.tool) this.workToolSource(existing.tool.source.taskId)
    if (desktopWork && "source" in desktopWork) this.workToolSource(desktopWork.source.taskId)
    if (!this.nextSchedule) throw new BotError("CONFLICT", "此主机未启用例行任务")
    const expired = input.enabled && input.frequency === "once" && Date.parse(input.runAt ?? "") <= Date.now()
    if (expired && !desktopWork)
      throw new BotError("INVALID_INPUT", "执行时间必须在未来")
    // A replay may arrive after its one-shot deadline. Only a new record needs a future time.
    const next = input.enabled && !expired ? this.nextSchedule(input, new Date()) : null
    const schedule = this.store.saveSchedule(botId, input, next, existing, sourceTaskId, desktopWork)
    this.changed()
    this.wake()
    this.armSchedules()
    return schedule
  }

  replayDesktopScheduleEdit(botId: string, id: string, edit: BotScheduleToolEdit): BotSchedule | undefined {
    this.workToolSource(edit.source.taskId)
    return this.store.replayDesktopScheduleEdit(botId, id, edit)
  }

  desktopScheduleRequestTime(taskId: string): number {
    this.workToolSource(taskId)
    // Reuse the operation's admitted user-input binding, including a consumed steer.
    // No target exists yet for a new schedule; this binding is read only, not persisted.
    const source = this.store.desktopOperationBinding(taskId, { kind: "schedule_save", targetId: "" })
    if (!source) throw new BotError("CONFLICT", "无法确认相对时间所属的用户请求")
    return this.store.getTask(source.requestTaskId).createdAt
  }

  removeSchedule(id: string, version: number): void {
    this.requireRunning()
    this.store.removeSchedule(id, version)
    this.changed()
    this.wake()
    this.armSchedules()
  }

  saveDesktopWorkScheduleFromTool(
    botId: string,
    input: BotScheduleInput,
    workId: string,
    source: BotConversationToolSource
  ): BotSchedule {
    const task = this.workToolSource(source.taskId)
    return this.saveSchedule(botId, input, undefined, task.mockSource ? task.id : undefined, { workId, source })
  }

  saveSelectedSkillSchedule(source: BotWorkDispatchSource, input: BotScheduleInput, workId?: string,
    target?: CreateBotWorkInput["workspace"]): Promise<BotSchedule> {
    const task = this.workToolSource(source.taskId)
    const selected = this.skillForDispatch(task, source)
    const current = this.store.namedSkillRequest(task)
    if (source.namedSkill && current.requestId !== source.namedSkill.requestId)
      throw new BotError("CONFLICT", "用户请求已更新，请按最新要求处理")
    return this.saveScopedWorkSchedule(input, {
      source, workId, explicitSkill: { name: selected.name, path: selected.path },
      delivery: source.delivery ?? {}
    }, target)
  }

  async saveScopedWorkSchedule(input: BotScheduleInput, execution: Extract<BotWorkScheduleCreation, { source: BotConversationToolSource }>,
    target?: CreateBotWorkInput["workspace"]): Promise<BotSchedule> {
    const task = this.workToolSource(execution.source.taskId)
    if (execution.workId && target) throw new BotError("CONFLICT", "定时续办会沿用原任务的目录")
    const scope = { botId: task.botId, audience: botTaskAudience(task) }
    // A fresh scheduled assignment has no current work directory to inherit.
    const project = !execution.workId && task.spaceId && !task.workId && !task.mockSource
      ? this.requireDesktopProjectThread(task.botId, task.threadId) : undefined
    const request = target ?? (project ? { kind: "project" as const, projectId: project.projectId } : undefined)
    const workspace = request ? await this.resolveNewWorkspace(scope, request) : undefined
    this.workToolSource(execution.source.taskId)
    if (project) {
      this.requireDesktopProjectThread(task.botId, task.threadId, project.projectId)
      if (workspace?.kind !== "project" || workspace.projectId !== project.projectId)
        throw new BotError("CONFLICT", "例行任务需要使用当前项目的工作目录。")
    }
    if (workspace?.kind === "project") this.assertProjectWritable(scope, workspace.projectId)
    return this.saveSchedule(task.botId, input, undefined, task.mockSource ? task.id : undefined, { ...execution, workspace })
  }

  saveDesktopScheduleFollowUp(
    botId: string,
    input: BotScheduleInput,
    followUp: BotWorkScheduleMonitorInput | BotFixedReminderInput,
    source: BotConversationToolSource,
    existing?: BotScheduleEdit
  ): BotSchedule {
    const task = this.workToolSource(source.taskId)
    if (!this.nextSchedule || !this.runtime.scheduleObservationPublication)
      throw new BotError("CONFLICT", "此主机未启用工作观察或固定提醒")
    const now = new Date()
    const next = input.enabled && (input.frequency !== "once" || Date.parse(input.runAt ?? "") > now.getTime())
      ? this.nextSchedule(input, now)
      : null
    const schedule = this.store.saveSchedule(botId, input, next, existing, task.mockSource ? task.id : undefined,
      undefined, { input: followUp, source })
    this.changed()
    this.wake()
    this.armSchedules()
    return schedule
  }

  /** Called on OS resume as well as the single deadline timer. Missed intervals coalesce. */
  resume(): void {
    for (const [id, retry] of this.schedulePublicationRetries) {
      if (retry.at === undefined) this.schedulePublicationRetries.delete(id)
    }
    this.resumeSchedules()
  }

  private resumeSchedules(): void {
    if (this.stopping || this.faulted) return
    for (const schedule of this.store.schedules("enabled")) {
      const nextOccurrence = schedule.taskWakeup ? computeNextTaskWakeupAt : this.nextSchedule
      if (!schedule.enabled || !schedule.nextRunAt || !nextOccurrence) continue
      const now = schedule.taskWakeup ? this.store.boardTimestamp() : Date.now()
      const expiresAt = schedule.workMonitor?.expiresAt ?? schedule.fixedReminder?.expiresAt
      const expired = expiresAt !== undefined && Date.parse(expiresAt) <= now
      if (!expired && Date.parse(schedule.nextRunAt) > now) continue
      try {
        const next = expired || schedule.frequency === "once" ? null : nextOccurrence(schedule, new Date(now + 1))
        const reminder = this.store.fireSchedule(schedule, next, Boolean(this.runtime.scheduleObservationPublication))
        this.changed()
        if (reminder) this.runtime.notifyTaskReminder?.(reminder)
      } catch (error) {
        this.reportError(error)
      }
    }
    this.wake()
    this.armSchedules()
  }

  private armSchedules(): void {
    clearTimeout(this.scheduleTimer)
    this.scheduleTimer = undefined
    if (this.stopping || this.faulted) return
    const due = this.store.schedules("enabled")
      .filter(item => item.enabled && item.nextRunAt && (item.taskWakeup || this.nextSchedule))
      .map(item => {
        const expiresAt = item.workMonitor?.expiresAt ?? item.fixedReminder?.expiresAt
        const now = item.taskWakeup ? this.store.boardTimestamp() : Date.now()
        return Math.min(Date.parse(item.nextRunAt!), expiresAt ? Date.parse(expiresAt) : Infinity) - now
      })
      .filter(Number.isFinite)
    if (this.schedulePublicationRetryAt !== undefined) due.push(this.schedulePublicationRetryAt - Date.now())
    if (this.combinedReviewAt !== undefined) due.push(this.combinedReviewAt - this.store.boardTimestamp())
    if (!due.length) return
    // A rejected queue insertion backs off; no hot retry loop at an expired deadline.
    const delay = Math.max(1000, Math.min(86_400_000, ...due))
    this.scheduleTimer = setTimeout(() => this.resumeSchedules(), delay)
    this.scheduleTimer.unref?.()
  }

  installTemplate(...args: Parameters<BotStore["installTemplate"]>) {
    this.requireRunning()
    const bot = this.store.installTemplate(...args)
    this.changed()
    return bot
  }

  templateRoutines(botId: string) {
    return this.store.templateRoutines(botId)
  }

  create(input: CreateBotInput): BotDefinition {
    this.requireRunning()
    const bot = this.store.create(input)
    this.changed()
    return bot
  }

  createTeammate(
    taskId: string,
    requestKey: string,
    profile: { name: string; instructions: string }
  ): BotDefinition {
    this.requireRunning()
    const bot = this.store.createTeammate(taskId, requestKey, profile)
    this.changed()
    return bot
  }

  introduce(id: string): void {
    this.requireRunning()
    if (!this.store.introduce(id)) return
    this.changed()
    this.wake()
  }

  hasDirectUserRequest(taskId: string): boolean {
    this.requireRunning()
    return this.store.hasDirectUserRequest(taskId)
  }

  profileContinuationRequest(taskId: string): string | null {
    this.requireRunning()
    return this.store.profileContinuationRequest(taskId)
  }

  commandUserRequest(taskId: string): BotTask | null {
    this.requireRunning()
    return this.store.commandUserRequest(taskId)
  }

  update(input: UpdateBotInput): BotDefinition {
    this.requireRunning()
    if (
      input.archived &&
      !this.store.getBot(input.id).archived &&
      this.runtime.hasPendingCoordinator
    ) {
      const threads = this.store.notificationThreadIds(input.id)
      if (this.recovery && !this.recovery.ready(threads, true))
        throw new BotError("CONFLICT", "后台状态正在恢复，请稍后再归档。")
      if (this.runtime.hasPendingCoordinator(threads))
        throw new BotError("CONFLICT", "请先处理此 Bot 的后台执行和待通知结果，再归档。")
    }
    const bot = this.store.update(input)
    if (bot.archived) this.featureTurns.cancel(bot.id)
    this.changed()
    this.wake()
    return bot
  }

  remove(
    id: string,
    expectedVersion: number,
    cleanup: (threadIds: string[]) => Promise<void>
  ): Promise<void> {
    this.requireRunning()
    const pending = this.deletions.get(id)
    if (pending) return pending
    // Check the original Team owner before the durable deletion fence prevents
    // its linked conversation from consuming results or stopping background work.
    if (!this.store.getBot(id).deleting && this.runtime.hasPendingCoordinator) {
      const threads = this.store.notificationThreadIds(id)
      if (this.recovery && !this.recovery.ready(threads, true))
        throw new BotError("CONFLICT", "后台状态正在恢复，请稍后再删除。")
      if (this.runtime.hasPendingCoordinator(threads))
        throw new BotError("CONFLICT", "请先处理此 Bot 的后台执行和待通知结果，再删除。")
    }
    const threads = this.store.beginDeletion(id, expectedVersion)
    this.featureTurns.cancel(id)
    this.changed()
    this.wake()
    this.armSchedules()
    const deletion = Promise.resolve()
      .then(() => cleanup(threads))
      .then(async () => {
        // Unredeemed instructions have no group to own their staged private files.
        for (const copy of this.threadContexts.pendingWorkspaceCopies(id)) {
          await this.preparingGroupCopies.get(copy.key)?.catch(() => {})
          await this.runtime.groupWorkspaceCopy?.discard(id, copy.threadId)
        }
        // Whole-Bot deletion skips missing native threads and preserves user
        // conversations. Only those uninitialized native works need this sweep.
        for (const work of this.store.uninitializedDesktopWorks(id)) {
          await withThreadRunMutationLock(work.threadId, () => removeUninitializedWorkInputPins(work))
        }
        if (this.store.getBot(id).templateSource) {
          const { rm } = await import("node:fs/promises")
          const { templateDirectory } = await import("./template-scope")
          await rm(templateDirectory(id, "drafts"), { recursive: true, force: true })
          await rm(templateDirectory(id, "resources"), { recursive: true, force: true })
        }
        this.store.finishDeletion(id, threads)
        this.changed()
        await this.runtime.reclaimImageInputs?.()
      })
      .finally(() => this.deletions.delete(id))
    this.deletions.set(id, deletion)
    return deletion
  }

  removeGroup(
    id: string,
    version: number,
    cleanup: (threadIds: string[]) => Promise<void>
  ): Promise<void> {
    this.requireRunning()
    const key = `group:${id}`
    const pending = this.deletions.get(key)
    if (pending) return pending
    const threads = this.store.beginGroupDeletion(id, version)
    this.changed()
    this.wake()
    const deletion = Promise.resolve()
      .then(() => cleanup(threads))
      .then(async () => {
        this.store.finishGroupDeletion(id)
        this.changed()
        await this.runtime.reclaimImageInputs?.()
      })
      .finally(() => this.deletions.delete(key))
    this.deletions.set(key, deletion)
    return deletion
  }

  enqueueNotification(
    botId: string,
    threadId: string,
    kind: "workflow" | "coordinator",
    key: string,
    message: string,
    groupId?: string,
    runStartedAt?: string
  ): BotTask | undefined {
    this.requireRunning()
    const workflow = kind === "workflow" && runStartedAt
      ? this.store.workflowReference(threadId, key, runStartedAt) : undefined
    if (workflow?.suppressed) return
    const workflowSource = workflow ? this.store.getTask(workflow.sourceTaskId) : undefined
    if (workflowSource && (this.store.taskRootCancelled(workflowSource) || workflowSource.state === "cancelled")) return
    if (workflowSource && (workflowSource.botId !== botId || workflowSource.threadId !== threadId || botTaskGroupId(workflowSource) !== groupId))
      throw new BotError("CONFLICT", "后台通知不属于原 workflow 来源")
    const bot = this.store.getBot(botId)
    if (bot.archived || bot.deleting) return
    const work = this.store.workForThread(botId, threadId)
    // A late result remains in the original manager's history. It cannot reopen or run a closed work.
    if (work?.state === "completed") return
    const imParent = workflowSource ?? this.store.imThreadSource(botId, threadId)
    if (imParent?.mockSource)
      this.store.im.validateSource(imParent.mockSource, this.store.im.continuationOwner(imParent))
    const expectedThread =
      work?.threadId ?? imParent?.threadId ?? (groupId ? `group-${groupId}-${botId}` : bot.threadId)
    if (threadId !== expectedThread) throw new BotError("CONFLICT", "后台通知不属于此 Bot 会话")
    if (groupId) {
      const group = this.store.getGroup(groupId)
      if (group.deleting || !group.memberIds.includes(botId)) return
    }
    if (
      runStartedAt !== undefined &&
      (kind !== "workflow" || !runStartedAt.trim() || runStartedAt.length > 100)
    )
      throw new BotError("INVALID_INPUT", "后台通知运行版本无效")
    if (
      runStartedAt &&
      this.store.hasLegacyWorkflowNotification(botId, threadId, key, runStartedAt)
    )
      return
    const previous = kind === "coordinator" || runStartedAt
      ? this.store.notificationAttempt(threadId, kind, key, runStartedAt) : undefined
    if (previous) {
      const terminal = this.store.notificationTerminal(previous.id)
      if (!["failed", "outcome_unknown", "interrupted"].includes(previous.state) ||
          !terminal || !isRetryableNotificationTerminal(terminal) || this.store.taskRootCancelled(previous))
        return previous
      // One deterministic successor per failed attempt. Preserve its original authorization
      // and transcript; only the pending background result's summary is attempted again.
      const retry = this.store.enqueue({
        botId: previous.botId,
        ...(previous.workId ? { workId: previous.workId } : {}),
        requestId: `notification-retry:${createHash("sha256").update(previous.id).digest("hex")}`,
        message: previous.message
      }, previous.origin, previous.mockSource)
      this.changed()
      this.wake()
      return retry
    }
    const task = this.store.enqueue(
      {
        botId,
        ...(work ? { workId: work.id } : {}),
        requestId: `notification:${threadId}:${kind}:${key}${runStartedAt ? `:${runStartedAt}` : ""}`,
        message
      },
      {
        kind: "notification",
        notificationKind: kind,
        ...(workflow ? { sourceTaskId: workflow.sourceTaskId } : imParent ? { sourceTaskId: imParent.id } : {}),
        ...(workflowSource && botTaskWorkFamily(workflowSource) ? { rootWorkId: botTaskWorkFamily(workflowSource) } : {}),
        ...(workflowSource ? { rootTaskId:
          (workflowSource.origin.kind === "bot" || workflowSource.origin.kind === "notification")
            ? workflowSource.origin.rootTaskId ?? workflowSource.id : workflowSource.id } : {}),
        key,
        ...(groupId ? { groupId } : {}),
        ...(runStartedAt ? { runStartedAt } : {})
      },
      imParent?.mockSource
    )
    this.changed()
    this.wake()
    return task
  }

  async acknowledgeNotification(taskId: string): Promise<boolean> {
    const task = this.store.getTask(taskId)
    if (task.origin.kind !== "notification" || task.origin.notificationKind !== "workflow" || !task.origin.runStartedAt) return false
    const terminal = this.store.notificationTerminal(taskId)
    if (task.state !== "completed" && task.state !== "cancelled" &&
        !(terminal && !isRetryableNotificationTerminal(terminal) &&
          ["failed", "outcome_unknown", "interrupted"].includes(task.state))) return false
    if (!this.runtime.acknowledgeWorkflowNotification) return false
    await this.runtime.acknowledgeWorkflowNotification(task,
      this.store.workflowReference(task.threadId, task.origin.key, task.origin.runStartedAt))
    return true
  }

  recordNotificationTerminal(taskId: string, terminal: AgentRunTerminal): void {
    const active = this.active.get(taskId)
    if (!active || active.controller.signal.aborted) return
    try { this.store.recordNotificationTerminal(taskId, terminal) }
    catch (error) { this.faulted = true; throw error }
  }

  /** A completed notification turn can still owe command integration in the same task. */
  workflowNotificationConsumed(taskId: string): boolean {
    const task = this.store.getTask(taskId)
    return task.origin.kind === "notification" && task.origin.notificationKind === "workflow" &&
      Boolean(task.origin.runStartedAt) && Boolean(this.store.taskCheckpoint(taskId)) &&
      this.store.notificationTerminal(taskId)?.outcome === "success"
  }

  /** Observe the existing queue, not a second executor. Completion includes lease cleanup. */
  waitForNotification(taskId: string): Promise<AgentRunTerminal | undefined> {
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {}
      let finished = false
      let observed: Promise<void> | undefined
      const dispose = () => {
        unsubscribe()
        this.lifecycle.signal.removeEventListener("abort", stopped)
      }
      const stopped = () => {
        if (finished) return
        finished = true
        dispose()
        resolve(undefined)
      }
      const check = () => {
        if (finished) return
        if (this.stopping) return stopped()
        try {
          if (this.faulted) throw new Error("Bot notification storage is unavailable")
          const task = this.store.getTask(taskId)
          if (["queued", "running", "waiting_user"].includes(task.state)) {
            const done = this.active.get(taskId)?.done
            if (done && done !== observed) {
              observed = done
              void done.then(check, (error) => { finished = true; dispose(); reject(error) })
            }
            return
          }
          finished = true
          dispose()
          const done = this.active.get(taskId)?.done ?? Promise.resolve()
          void done.then(() => {
            if (this.faulted) throw new Error("Bot notification settlement failed")
            resolve(this.store.notificationTerminal(taskId) ?? {
              outcome: task.state === "completed" ? "success" : "error",
              code: task.state === "completed" ? "normal" : "cancelled"
            })
          }).catch(reject)
        } catch (error) { finished = true; dispose(); reject(error) }
      }
      unsubscribe = this.subscribe(check)
      this.lifecycle.signal.addEventListener("abort", stopped, { once: true })
      check()
    })
  }

  commandLifecycle(sourceTaskId: string, continueSource = false): BackgroundCommandLifecycle {
    return {
      allowSilentServices: true,
      ...(continueSource ? { retainSource: true } : {}),
      accepted: (command) => {
        this.requireRunning()
        const run = this.active.get(sourceTaskId)
        if (run?.controller.signal.aborted)
          throw new BotError("CONFLICT", "任务已停止，后台命令未启动")
        this.store.acceptCommand(sourceTaskId, command, continueSource)
        // The persisted source may be the original user authorization. Cleanup
        // also needs the exact commands launched by this physical run.
        run?.launchedCommands.add(command.id)
        this.changed()
      },
      settled: (result) => {
        try {
          this.store.settleCommand(result)
          // Retain launcher identity until this run exits: a completed command
          // can still own a queued notification that Stop must withdraw.
          this.changed()
          if (!this.stopping) this.wake()
        } catch (error) {
          this.faulted = true
          throw error
        }
      }
    }
  }

  messageReply(botId: string, messageId: string, workId?: string, projectMainThreadId?: string) {
    this.requireRunning()
    return this.store.messageReply(botId, messageId, workId, false, projectMainThreadId)
  }

  messageReactions(target: BotReactionTarget, messageIds: string[]) {
    this.requireRunning()
    return this.store.messageReactions(target, messageIds)
  }

  setMessageReaction(
    target: BotReactionTarget,
    messageId: string,
    emoji: string,
    present: boolean
  ) {
    this.requireRunning()
    const canonicalTarget = parseBotReactionTarget(target)
    const before = this.store.revision()
    const result = this.store.setMessageReaction(canonicalTarget, messageId, emoji, present)
    if (result.revision !== before) {
      this.changed({ reactionTarget: canonicalTarget })
      if (present && (canonicalTarget.kind !== "bot" || !canonicalTarget.workId)) this.wake()
    }
    return result
  }

  setBotMessageReaction(taskId: string, emoji: string, present: boolean) {
    this.workToolSource(taskId)
    const before = this.store.revision()
    const { target, ...result } = this.store.setBotMessageReaction(taskId, emoji, present)
    if (result.revision !== before) this.changed({ reactionTarget: target })
    return result
  }

  removeMessageReactionsForThreads(threadIds: readonly string[]): void {
    this.requireRunning()
    const before = this.store.revision()
    this.store.removeMessageReactionsForThreads(threadIds)
    if (this.store.revision() !== before) this.changed()
  }

  fileJobPathRetained(path: string) { return this.store.fileJobPathRetained(path) }

  async releaseBotDraft(id: string): Promise<void> {
    if (this.store.releaseInactiveBotDrafts(id)) await this.runtime.reclaimImageInputs?.()
  }

  discardUnacceptedFileJob(botId: string, groupId: string | undefined, id: string, workId?: string, snapshot?: string): boolean {
    return this.store.discardUnacceptedFileJob(botId, groupId, id, workId, snapshot)
  }

  retainInputFile(botId: string, attachment: FileAttachment, snapshotPath: string, workId?: string, projectMainThreadId?: string): FileAttachment {
    this.requireRunning()
    return this.store.retainInputFile(botId, attachment, snapshotPath, workId, undefined, undefined, projectMainThreadId)
  }

  async acceptedBrowserInputPath(
    taskId: string, reference: string, signal: AbortSignal, historyStorage?: BotInputHistoryResolver,
    editableWorkspace?: string
  ) {
    this.workToolSource(taskId)
    const file = this.store.acceptedDesktopInputFile(taskId, reference, true, historyStorage, editableWorkspace)
    if (!file) return undefined
    await verifyInputFiles([file], signal)
    this.workToolSource(taskId)
    return file.file.filePath
  }

  acceptedDeliveryInputFile(taskId: string, reference: string, historyStorage?: BotInputHistoryResolver) {
    this.workToolSource(taskId)
    return this.store.acceptedDesktopInputFile(taskId, reference, false, historyStorage)
  }

  async acceptedHistoricalWorkDelivery(
    taskId: string, reference: BotHistoricalDeliveryReference, storageRoot: string, signal: AbortSignal,
    use: BotHistoricalDeliveryUse = "deliver"
  ) {
    const task = this.workToolSource(taskId)
    if (!task.workId) return undefined
    const requestIds = this.store.preparedDesktopWorkAttachmentRequests(task)
    if (!requestIds.length) return undefined
    const { findHistoricalBotWorkDelivery, revalidateDesktopBotDelivery } = await import("./delivery-receipt")
    const workId = task.workId
    const currentWork = () => {
      signal.throwIfAborted()
      this.workToolSource(taskId)
      const work = this.getWork(task.botId, workId)
      this.store.assertWorkNotDeleting(work)
      if (work.threadId !== task.threadId || work.source || work.audienceKey !== "desktop" ||
          (work.conversation && work.conversation.state !== "bound"))
        throw new BotError("CONFLICT", "原任务关联已变化，请检查原交付。")
      return work
    }
    const previous = findHistoricalBotWorkDelivery(currentWork(), requestIds, storageRoot, reference, use)
    if (!previous) return undefined
    const { source, receipt } = previous
    const { path, root, digest } = receipt
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size !== receipt.file.size || await realpath(path) !== path ||
        await hashBotFile(root, path, signal) !== digest || await realpath(path) !== path)
      throw new BotError("CONFLICT", "已保存的成果版本发生变化，请查看原交付。")
    const work = currentWork()
    const current = revalidateDesktopBotDelivery({ desktopDeliveryWorks: () => [work] }, source, receipt)
    if (current.resultId !== receipt.resultId)
      throw new BotError("CONFLICT", "原交付附件已不可用，请查看原任务。")
    return current
  }

  send(input: SendBotMessageInput): BotTask {
    this.requireRunning()
    return this.notifyUserMessageAccepted(this.store.enqueue(input))
  }

  private readonly waitingImageInputs = new Set<() => void>()
  acceptDesktopImageInput(taskId: string): void {
    this.workToolSource(taskId)
    this.store.acceptDesktopImageInput(taskId)
    this.changed()
  }
  cancelQueuedImageInput(botId: string, check: BotRequestCheck, workId?: string, projectMainThreadId?: string): boolean {
    this.requireRunning()
    const before = this.store.revision()
    const removed = this.store.cancelQueuedImageInput(botId, check, workId, projectMainThreadId)
    if (before !== this.store.revision()) {
      this.changed()
      this.wake()
    }
    return removed
  }

  private waitForDesktopImageInput(task: BotTask): BotTask | Promise<BotTask> {
    if (task.origin.kind !== "user" || !task.origin.imageAdmission || task.origin.imageAdmission === "accepted")
      return task
    if (task.origin.imageAdmission === "withdrawn")
      throw new BotError("CONFLICT", "图片消息已取消发送。")

    // The scheduler's first dispatch attempt was queued by send(). On an
    // idle thread keep the existing admission result. If still queued after
    // that attempt, the inbox already holds the exact request.
    return Promise.resolve().then(() => new Promise<BotTask>((resolve, reject) => {
      const check = () => {
        try {
          this.requireRunning()
          const current = this.store.getTask(task.id)
          if (current.origin.kind === "user" && current.origin.imageAdmission === "withdrawn")
            throw new BotError("CONFLICT", "图片消息已取消发送。")
          if ((current.origin.kind === "user" && current.origin.imageAdmission === "accepted") ||
              current.state === "queued") resolve(current)
          else if (current.state === "running" || current.state === "waiting_user" ||
              (current.origin.kind === "user" && this.store.awaitingSkillAttachment(current.origin))) return
          else throw new BotError("CONFLICT", current.error || "图片消息未通过接纳，草稿已保留。")
        } catch (error) { reject(error) }
        this.waitingImageInputs.delete(check)
        unsubscribe()
      }
      const unsubscribe = this.subscribe(check)
      this.waitingImageInputs.add(check)
      check()
    }))
  }

  private notifyUserMessageAccepted(task: BotTask): BotTask {
    this.changed()
    this.steerUserMessage(task)
    this.wake()
    return task
  }

  /** The desktop composer also accepts follow-ups during delivery review or a pending question. */
  sendDesktopMessage(input: SendBotMessageInput): BotTask | Promise<BotTask> {
    const result = this.enqueueDesktopMessage(input)
    const admitted = result instanceof Promise
      ? result.then(task => this.waitForDesktopImageInput(task)) : this.waitForDesktopImageInput(result)
    return admitted instanceof Promise ? admitted.then(desktopSendReceipt) : desktopSendReceipt(admitted)
  }

  private enqueueDesktopMessage(input: SendBotMessageInput): BotTask | Promise<BotTask> {
    this.assertDesktopWorkInputControl(input)
    if (input.workId && !input.skillDraftFromMain && input.inputFileIds?.length) {
      const files = this.store.desktopDraftInputFiles(input.inputFileIds)
      if (files.some(file => file.botId !== input.botId || file.workId !== input.workId)) {
        const work = this.getWork(input.botId, input.workId)
        const lease = requireThreadMutationLease(work.threadId)
        return withThreadMutationLeaseLock(lease, async row => {
          const transfers = this.store.desktopDraftInputTransfers(input, row)
          this.store.assertDraftAvailable(files)
          await verifyInputFiles(input.explicitSkill ? files : transfers, AbortSignal.timeout(30_000))
          this.assertDesktopWorkInputControl(input)
          return this.notifyUserMessageAccepted(this.store.enqueueWithDesktopDraftInputs(input, row, transfers))
        })
      }
    }
    return input.explicitSkill
      ? this.sendWithSelectedSkill(input, () => {
          this.assertDesktopWorkInputControl(input)
          return this.send(input)
        }, input.skillDraftFromMain && input.skillDraftSourceThreadId !== this.getBot(input.botId).threadId
          ? input.skillDraftSourceThreadId : undefined)
      : this.send(input)
  }

  private assertDesktopWorkInputControl(input: SendBotMessageInput): void {
    this.requireRunning()
    if (!input.workId) return
    const work = this.getWork(input.botId, input.workId)
    if (input.skillDraftFromMain || input.skillDraftSourceThreadId !== undefined) {
      const bot = this.getBot(input.botId)
      if (!input.explicitSkill || input.skillDraftFromMain !== true ||
          !input.skillDraftSourceThreadId || work.botId !== bot.id ||
          !this.matchesSkillSource(work, input.skillDraftSourceThreadId === bot.threadId ? undefined : input.skillDraftSourceThreadId))
        throw new BotError("CONFLICT", "技能草稿的主对话来源或任务目标已变化，请在原主对话重新选择。")
      return
    }
    const blocked = botWorkInputBlockedReason(work)
    if (blocked) throw new BotError("CONFLICT", blocked)
    if (work.source || !isLocalBotWork(work)) return
    if (input.supplementRunId)
      throw new BotError("CONFLICT", "这条补充来自旧版输入框，草稿已保留。请核对后重新发送。")
  }

  private async sendWithSelectedSkill(input: SendBotMessageInput, enqueue: () => BotTask, projectMainThreadId?: string): Promise<BotTask> {
    this.requireRunning()
    if (!input.explicitSkill) throw new BotError("INVALID_INPUT", "请选择技能")
    if (input.inputFileIds?.length) {
      const files = this.store.desktopInputFiles(input.botId, input.inputFileIds, input.skillDraftFromMain ? undefined : input.workId, undefined, projectMainThreadId)
      if (input.attachmentSubmission?.parts) assertBotParts(input.attachmentSubmission, files, input.message)
      else if (retainedInputFileIds(files, input.message).length !== files.length)
        throw new BotError("INVALID_INPUT", "技能草稿附件与保留版本不一致，请重新选择")
      if (this.store.shouldVerifySkillDraft(files, input.requestId))
        await verifyInputFiles(files, AbortSignal.timeout(30_000))
    }
    return enqueue()
  }

  private steerUserMessage(task: BotTask): void {
    if (task.state === "queued" && task.origin.kind === "user" && !task.workId && !task.mockSource) {
      const introduction = [...this.active.values()].find(({ task: activeTask }) =>
        activeTask.origin.kind === "introduction" &&
        activeTask.botId === task.botId && activeTask.threadId === task.threadId
      )
      // A first message (including /skill) stays in the inbox until the welcome
      // run releases it. A withdrawn message cannot skip a question shown later.
      if (introduction?.lease.skipIntroductionQuestion?.(() =>
        !this.stopping && !this.faulted && !introduction.controller.signal.aborted &&
        this.active.get(introduction.task.id) === introduction &&
        this.store.pendingTasksForThread(task.threadId).some(pending =>
          pending.botId === task.botId && pending.state === "queued" &&
          pending.origin.kind === "user" && !pending.workId && !pending.mockSource
        )
      )) return
    }
    // An accepted attachment may dismiss the greeting but still needs its own
    // turn for permissions and model routing. Never inject it into an active run.
    if (task.origin.kind === "work_result" || botFrozenScope(task) || (task.origin.kind === "group" && task.origin.groupInputFiles)) return
    // The active graph cannot acquire a newly approved copy. Leave the follow-up
    // queued for its own directory, without delaying legacy or text-only steering.
    if (task.state === "queued" && task.origin.kind === "work" && task.origin.inputFileIds?.length &&
        this.inputFilesForTask(task.id).some(file => file.attachment?.botInlineReader)) return
    if (task.origin.kind === "user" && task.origin.explicitSkill && !task.workId) return
    const peerFeedback = task.origin.kind === "bot" && Boolean(task.origin.feedbackForTaskId)
    if (
      task.state !== "queued" ||
      (!peerFeedback && !["user", "group"].includes(task.origin.kind) &&
        !(task.origin.kind === "work" && botTaskAcceptsUserInput(task)) && !isImWorkReply(task))
    )
      return
    const family = botTaskWorkFamily(task)
    const controlToken = family ? this.store.workDispatchToken(task.id) : "bot"
    if (controlToken === null) return
    const stillAllowed = () => {
      if (!family) return true
      if (this.store.workDispatchToken(task.id) !== controlToken) return false
      // Each IM event has its own permit. A follow-up cannot borrow the first event's lease.
      if (task.mockSource?.transport === "im") {
        try { this.mockExecution(task) } catch { return false }
      }
      return true
    }
    const groupId = task.origin.kind === "group" ? task.origin.groupId : undefined
    // Forwarded context must not dismiss a background receipt's question or
    // preempt its model turn. It stays in the existing queue until lease release.
    const backgroundRun = peerFeedback || task.origin.kind === "work" || isImWorkReply(task) ? undefined : [...this.active.values()].find(
      (candidate) =>
        candidate.botId === task.botId &&
        candidate.task.threadId === task.threadId &&
        canDeferBotTask(candidate.task) &&
        !canSteerBotTask(candidate.task, task) &&
        (task.origin.kind !== "group" ||
          (candidate.task.origin.kind === "bot" &&
            candidate.task.origin.groupId === groupId &&
            this.store.getTask(candidate.task.id).state === "waiting_user"))
    )
    if (backgroundRun?.steeringReady && !backgroundRun.controller.signal.aborted) {
      backgroundRun.lease.yieldToUser?.(
        () =>
          !this.stopping &&
          !this.faulted &&
          !backgroundRun.controller.signal.aborted &&
          stillAllowed() &&
          this.active.get(backgroundRun.task.id) === backgroundRun &&
          this.store
            .pendingConversationTasks(task.botId, groupId, task.workId)
            .some(
              (pending) => pending.state === "queued" && pending.origin.kind === task.origin.kind
            )
      )
      return
    }
    const run = [...this.active.values()].find((candidate) => canSteerBotTask(candidate.task, task) || canDeliverBotFeedback(candidate.task, task))
    // Separate IM events and local skills join this run only to revise an open commit.
    if (run && needsPendingCommitToSteer(run.task, task) && !run.lease.hasPendingWorkCommit?.()) return
    if (
      !run?.lease.steer ||
      !run.steeringReady ||
      run.controller.signal.aborted ||
      run.preparingSteers.has(task.id)
    )
      return
    const sharesProjectGrant = () => this.store.canShareProjectSteeringGrant(run.task, task)
    if (!sharesProjectGrant()) return
    run.preparingSteers.add(task.id)
    // Hooks may take time. The runtime rechecks the exact lease after preparation,
    // and this callback commits ownership just before transcript/model injection.
    // A crash after this point yields interrupted, never an automatic replay.
    void run.lease
      .steer(task, () => {
        if (
          this.stopping ||
          this.faulted ||
          run.controller.signal.aborted ||
          this.active.get(run.task.id) !== run
        )
          return false
        if (run.steered.has(task.id)) return true // transcript flush retry
        if (!stillAllowed()) return false
        if (this.store.getTask(task.id).state !== "queued") return false
        if (!this.store.injectIntoRun(task.id, run.task.id)) return false
        if (isImGroupReplyInput(task)) run.replyContext = { source: task.mockSource, candidates: new Map() }
        if (run.task.workId && (task.origin.kind === "user" || task.origin.kind === "work")) {
          run.boardOutcome = run.updateNote = run.boardComment = undefined
        }
        run.steered.add(task.id)
        this.changed()
        if (this.store.hasPendingCommandNotifications()) this.wake()
        return true
      }, () => stillAllowed() && sharesProjectGrant())
      .then((result) => {
        // Runtime admission can precede injection by a long tool call. Retain
        // the exact-run marker so a receipt replay does not run Hooks again.
        if (result === true) return
        run.preparingSteers.delete(task.id)
        // A Hook refusal is terminal for this inbox entry, not a request to
        // retry it as a new run. Transient lease/readiness failures stay queued.
        if (
          typeof result === "boolean" ||
          this.stopping || this.faulted || run.controller.signal.aborted ||
          this.active.get(run.task.id) !== run ||
          this.store.getTask(task.id).state !== "queued" || !sharesProjectGrant()
        ) return
        // Hook diagnostics stay in the existing local Hook events/logs, never
        // in a public group, external-channel or result-summary receipt.
        const message = "输入检查未通过，未执行这条补充消息。"
        try {
          this.store.settle(task.id, "failed", message)
        } catch (error) {
          this.faulted = true
          throw error
        }
        this.changed()
        this.wake()
        this.runtime.onSettled?.(task, "failed", message)
      })
      .catch((error) => {
        run.preparingSteers.delete(task.id)
        this.reportError(error)
      })
  }

  onSteeringReady(taskId: string): void {
    const run = this.active.get(taskId)
    if (
      !run ||
      (!canDeferBotTask(run.task) && !botTaskAcceptsUserInput(run.task) && !isImWorkReply(run.task)) ||
      run.controller.signal.aborted
    )
      return
    run.steeringReady = true
    // Only this conversation can steer or yield its running turn.
    for (const task of this.store.pendingTasksForThread(run.task.threadId))
      this.steerUserMessage(task)
  }

  recordWorkModelBoundary(taskId: string, checkpoint: string | undefined, files: BotDeliveredFile[]): void {
    const active = this.active.get(taskId)
    if (!active?.task.workId || this.stopping || active.controller.signal.aborted) return
    this.store.recordWorkModelBoundary(taskId, checkpoint, files)
  }

  taskCheckpoint(taskId: string): string | undefined {
    this.requireRunning()
    return this.store.taskCheckpoint(taskId)
  }

  continuationFiles(taskId: string): BotDeliveredFile[] {
    this.requireRunning()
    return this.store.continuationFiles(taskId)
  }

  continuationCommandResults(taskId: string): Record<string, unknown>[] {
    this.requireRunning()
    return this.store.continuationCommandResults(taskId)
  }

  continuationCommandIds(taskId: string, includeServices = false): string[] {
    this.requireRunning()
    return this.store.continuationCommandIds(taskId, includeServices)
  }

  workPromptGoal(botId: string, workId: string) {
    this.requireRunning()
    return this.store.workPromptGoal(botId, workId)
  }

  stoppedTaskContext(taskId: string) {
    this.requireRunning()
    return this.store.stoppedTaskContext(taskId)
  }

  updateOwnProfile(
    taskId: string,
    patch: { name?: string; instructions?: string }
  ): BotProfileUpdateReceipt {
    this.requireRunning()
    const before = this.store.getBot(this.store.getTask(taskId).botId)
    const bot = this.store.updateOwnProfile(taskId, patch)
    this.changed()
    return {
      ...bot,
      changes: {
        name: before.name !== bot.name,
        instructions: before.instructions !== bot.instructions
      }
    }
  }

  updateTeammate(
    taskId: string,
    botId: string,
    patch: { name?: string; instructions?: string }
  ): BotProfileUpdateReceipt {
    this.requireRunning()
    const before = this.store.getBot(botId)
    const bot = this.store.updateTeammate(taskId, botId, patch)
    this.changed()
    return {
      ...bot,
      changes: {
        name: before.name !== bot.name,
        instructions: before.instructions !== bot.instructions
      }
    }
  }

  cancel(taskId: string, notifyQueuedCaller = true): void {
    this.requireRunning()
    const before = this.store.revision()
    const active =
      this.active.get(taskId) ?? [...this.active.values()].find((run) => run.steered.has(taskId))
    if (active?.task.workId) {
      const work = this.store.getWork(active.task.botId, active.task.workId)
      if (!work.userControl?.stopping && !work.dispatchStopped)
        this.store.stopWorkConversationReview(work.botId, work.id, active.task.id)
    }
    const peers = this.store.stopTaskPeers(active?.task.id ?? taskId)
    this.cancelWorkflows(peers.workflows)
    this.cancelSingleTask(taskId, notifyQueuedCaller)
    for (const peer of peers.tasks) this.cancelSingleTask(peer.id, false)
    if (peers.commandIds.length)
      void Promise.resolve(this.runtime.cancelBackgroundCommands?.(peers.commandIds)).catch(this.reportError)
    if (this.store.revision() !== before) {
      this.changed()
      this.wake()
    }
  }

  private abortActiveRun(taskId: string): void {
    const active = this.active.get(taskId)
    if (!active || active.controller.signal.aborted) return
    // Persist the notification's Stop decision before cleanup, without
    // claiming its tools have already stopped. Restart must not retry it.
    try {
      this.store.stopRunCommands(active.task.threadId, [...active.launchedCommands])
      if (active.task.origin.kind === "notification" && ["workflow", "coordinator"].includes(active.task.origin.notificationKind))
        this.recordNotificationTerminal(active.task.id, { outcome: "error", code: "cancelled" })
    } finally {
      if (active.task.workId) this.store.recordWorkModelBoundary(active.task.id, undefined, [])
      active.controller.abort()
    }
  }

  private cancelSingleTask(taskId: string, notifyQueuedCaller = true): void {
    if (this.commandCancellations.has(taskId)) return
    const task = this.store.getTask(taskId)
    if (task.origin.kind === "group" || task.origin.kind === "discussion")
      this.store.stopGroupDiscussion(task.origin.groupId, task.origin.messageId)
    const active =
      this.active.get(taskId) ?? [...this.active.values()].find((run) => run.steered.has(taskId))
    this.cancelWorkflows(this.store.suppressTaskWorkflows(active?.task.id ?? taskId))
    if (active) this.abortActiveRun(active.task.id)
    else if (task.state === "queued") {
      const commands = this.store.continuationCommandIds(task.id, true)
      if (commands.length && this.runtime.cancelCommands) {
        // Keep the source pending and excluded from dispatch until physical cleanup and its receipt settle.
        const done = Promise.resolve()
          .then(async () => {
            try {
              await this.runtime.cancelCommands!(task.threadId, commands)
              if (this.store.getTask(task.id).state !== "queued") return
              if (this.store.continuationCommandIds(task.id, true).length)
                throw new Error("原命令的停止回执未确认，请检查进程及结果。")
              this.store.settle(task.id, this.stopping ? "interrupted" : "cancelled", null)
            } catch (error) {
              if (error instanceof BotError && error.code === "NOT_FOUND") return
              this.faulted = true
              this.store.settle(
                task.id,
                "outcome_unknown",
                error instanceof Error ? error.message : "命令停止结果未确认"
              )
              this.reportError(error)
            } finally {
              this.commandCancellations.delete(task.id)
              this.changed()
              this.wake()
            }
          })
          .catch((error) => {
            this.faulted = true
            this.reportError(error)
          })
        this.commandCancellations.set(task.id, { threadId: task.threadId, done })
        return
      }
      if ((task.origin.kind === "work_result" && (task.origin.review?.phase === "review" || task.origin.review?.phase === "confirm")) ||
          this.store.taskCheckpoint(taskId) || task.mockSource?.transport === "im" ||
          (notifyQueuedCaller && ((task.origin.kind === "bot" && (task.origin.expectsReply || task.origin.upstreamTaskId)) ||
          (task.origin.kind === "notification" && task.origin.notificationKind === "workflow"))))
        this.store.settle(taskId, "cancelled", null)
      else if (!this.store.withdrawHeldWorkResultRepair(task))
        this.store.transition(taskId, "cancelled")
      this.changed()
      this.wake()
    }
  }

  stopImConversation(botId: string, bindingId: string): void {
    const revision = this.store.revision()
    this.requireRunning()
    const { tasks, threads } = this.store.imConversationControl(botId, bindingId)
    // Completed dispatchers can still own live peer services. Reuse the same
    // ancestry fence and precise command cleanup as stopping a local conversation.
    const peers = threads.map((threadId) => this.store.stopConversationPeers(botId, threadId))
    this.cancelWorkflows([
      ...peers.flatMap((peer) => peer.workflows),
      ...threads.flatMap((threadId) => this.store.suppressConversationWorkflows(threadId))
    ])
    for (const task of tasks) this.cancelSingleTask(task.id)
    // The stopped branch reports once through its owner, not each unstarted descendant.
    for (const peer of peers) for (const task of peer.tasks) this.cancelSingleTask(task.id, false)
    for (const threadId of threads) {
      this.store.suppressCommands(threadId)
      void Promise.resolve(this.runtime.cancelBackground?.(threadId)).catch(this.reportError)
    }
    const commandIds = [...new Set(peers.flatMap((peer) => peer.commandIds))]
    if (commandIds.length)
      void Promise.resolve(this.runtime.cancelBackgroundCommands?.(commandIds)).catch(
        this.reportError
      )
    if (revision !== this.store.revision()) {
      this.changed()
      this.wake()
    }
  }
  stopGroup(groupId: string): void {
    const group = this.getGroup(groupId)
    // Include finished dispatchers that still own peer work. Stop the members in
    // one synchronous Host call, before queued cancellation receipts can dispatch.
    for (const botId of group.memberIds) this.stopConversation(botId, groupId)
  }

  /** Cancel current conversation activity and keep the work's dispatch policy. */
  stopConversation(botId: string, groupId?: string, workId?: string, scope?: "background"): void {
    if (scope === "background") {
      if (groupId) throw new BotError("INVALID_INPUT", "群聊不支持此停止范围")
      if (!workId) {
        const { threadId } = this.getBot(botId)
        if ([...this.active.values()].some(({ task }) => task.threadId === threadId &&
            task.origin.kind !== "work_result"))
          throw new BotError("CONFLICT", "任务状态已变化，请根据当前状态重试")
        const revision = this.store.revision()
        const stopped = this.store.stopMainConversationBackground(botId, threadId)
        this.cancelWorkflows(stopped.workflows)
        for (const id of stopped.tasks) this.cancelSingleTask(id)
        if (stopped.commandIds.length)
          void Promise.resolve(this.runtime.cancelBackgroundCommands?.(stopped.commandIds)).catch(this.reportError)
        if (this.store.revision() !== revision) {
          this.changed()
          this.wake()
        }
        return
      }
      const work = this.getWork(botId, workId)
      // The button was shown using an idle foreground snapshot. Never stop a
      // reply that was accepted before that click reached the Host.
      if (!isLocalBotWork(work) || (work.source && work.source.transport !== "im") || work.userControl?.stopping ||
          [...this.active.values()].some(({ task }) => task.threadId === work.threadId) ||
          this.store.pendingWorkFamily(botId, workId, true).some(task =>
            task.workId === workId && task.threadId === work.threadId &&
            (task.origin.kind === "user" || task.origin.kind === "mock" ||
              (task.origin.kind === "work" && task.origin.dispatch === "follow_up" && !this.store.taskCheckpoint(task.id)))))
        throw new BotError("CONFLICT", "任务状态已变化，请根据当前状态重试")
    }
    this.stopConversationRuns(botId, groupId, workId, "conversation")
  }

  /** Explicit work Stop also prevents future automatic dispatch. */
  stopWork(botId: string, workId: string): void {
    this.stopConversationRuns(botId, undefined, workId, "work")
  }

  private stopConversationRuns(botId: string, groupId?: string, workId?: string, scope?: "work" | "conversation",
    revision = this.store.revision()) {
    if (groupId && workId) throw new BotError("INVALID_INPUT", "群与工作目标不能混用")
    const bot = groupId ? this.getGroupMember(groupId, botId) : this.getBot(botId)
    if (workId && scope === "work") {
      this.store.stopWorkDispatch(botId, workId)
      for (const { task, controller } of this.active.values()) {
        if (task.botId === botId && task.origin.kind === "work_result" &&
            task.origin.review?.phase === "publish" && task.origin.workId === workId &&
            this.store.getTask(task.id).state === "cancelled") controller.abort()
      }
    }
    if (groupId) {
      const review = this.store.groupDiscussionTask(groupId)
      this.store.stopGroupDiscussion(groupId)
      if (review) this.cancel(review)
    }
    const threadId = workId
      ? this.getWork(botId, workId).threadId
      : groupId
        ? botGroupMemberThread(groupId, botId)
        : bot.threadId
    if (workId && scope === "conversation") this.store.stopWorkConversationReview(botId, workId)
    // Read the inbox now, rather than a possibly stale renderer snapshot.
    // cancel() retains runtime cleanup and leaves group work untouched.
    const pending = workId
      ? this.store.pendingWorkFamily(botId, workId, scope === "conversation")
      : this.store.pendingConversationTasks(botId, groupId)
    const result = this.stopThreadRuns(botId, threadId, pending, groupId, workId)
    if (revision !== this.store.revision()) {
      this.changed()
      this.wake()
    }
    return result
  }

  private stopThreadRuns(botId: string, threadId: string, pending: BotTask[], groupId?: string, workId?: string) {
    // Capture every launcher before suppressing pending receipts or retiring peer branches.
    const threads = groupId ? this.store.groupMemberThreads(groupId, botId, pending) : [threadId]
    const peers = this.store.stopConversationPeers(botId, threadId, groupId)
    const workflows = [
      ...peers.workflows,
      ...threads.flatMap(id => this.store.suppressConversationWorkflows(id, workId))
    ]
    const workflowCleanup = this.cancelWorkflows(workflows)
    for (const task of pending) this.cancelSingleTask(task.id, !workId)
    // The stopped branch reports once through its owner, not each unstarted descendant.
    for (const task of peers.tasks) this.cancelSingleTask(task.id, false)
    for (const id of threads) this.store.suppressCommands(id)
    const cleanup = threads.map(id => Promise.resolve(this.runtime.cancelBackground?.(id)))
    if (workflowCleanup) cleanup.push(workflowCleanup)
    const commandIds = [...new Set([
      ...peers.commandIds,
      ...(workId ? this.store.suppressWorkPeerCommands(botId, workId) : [])
    ])]
    if (commandIds.length) cleanup.push(Promise.resolve(this.runtime.cancelBackgroundCommands?.(commandIds)))
    for (const job of cleanup) void job.catch(this.reportError)
    const affectedTasks = [...pending, ...peers.tasks]
    return {
      cleanup,
      taskIds: new Set(affectedTasks.map(task => task.id)),
      affectedThreads: new Set([...threads, ...affectedTasks.map(task => task.threadId), ...workflows.map(run => run.threadId)])
    }
  }

  hasActiveRuns(): boolean {
    return (
      this.active.size > 0 ||
      this.commandCancellations.size > 0 ||
      Boolean(this.mockDelivering) ||
      this.store.activeCommandThreads().length > 0
    )
  }

  private readonly workflowCleanup = new Set<Promise<void>>()
  private readonly workflowRefresh = new Map<string, Promise<void>>()

  acceptWorkflow(taskId: string, run: WorkflowRunReference): void {
    this.requireRunning()
    const active = this.active.get(taskId)
    if (!active || active.controller.signal.aborted) throw new BotError("CONFLICT", "任务已停止，workflow 未启动")
    this.store.acceptWorkflow(taskId, run)
    this.changed()
  }

  retireWorkflow(run: WorkflowRunReference): void {
    this.store.retireWorkflow(run)
    this.changed()
    // A peer's durable acknowledgement can release a handoff on its owner's thread.
    this.wake()
  }

  refreshWorkflows(threadId: string, options?: { startup: boolean }): Promise<void> {
    const pending = this.reconcileWorkflowThread(threadId)
    // A failed refresh cannot release startup's thread fence. Live broadcasts are best effort.
    return options?.startup ? pending : pending.catch(this.reportError)
  }

  private reconcileWorkflowThread(threadId: string): Promise<void> {
    const existing = this.workflowRefresh.get(threadId)
    if (existing) return existing
    if (this.stopping || !this.runtime.reconcileWorkflows) return Promise.resolve()
    const refs = this.store.workflowReferences(threadId)
    if (!refs.length) return Promise.resolve()
    const pending = Promise.resolve().then(() => this.runtime.reconcileWorkflows!(refs))
      .finally(() => { this.workflowRefresh.delete(threadId) })
    this.workflowRefresh.set(threadId, pending)
    return pending
  }

  private cancelWorkflows(runs: readonly BotWorkflowReference[]) {
    if (!runs.length || !this.runtime.cancelWorkflowInstances) return
    const unique = [...new Map(runs.map((run) => [JSON.stringify([run.threadId, run.runId, run.startedAt]), run])).values()]
    const pending = Promise.resolve().then(() => this.runtime.cancelWorkflowInstances!(unique))
      .catch(this.reportError).finally(() => this.workflowCleanup.delete(pending))
    this.workflowCleanup.add(pending)
    return pending
  }

  private mockRecoveryComplete = false
  private mockRecoveryTimer: ReturnType<typeof setTimeout> | undefined
  private pumpMockRecovery(): void {
    if (this.mockRecoveryComplete || this.mockRecoveryTimer) return
    const mockMore = this.store.mock.recoverInterruptedBatch()
    const imMore = this.store.im.recoverInterruptedBatch()
    if (!mockMore && !imMore) {
      this.mockRecoveryComplete = true
      return
    }
    // Yield between bounded recovery batches, including when the simulated sender is immediate.
    this.mockRecoveryTimer = setTimeout(() => {
      this.mockRecoveryTimer = undefined
      this.wake()
    }, 0)
    this.mockRecoveryTimer.unref?.()
  }

  private wake(yieldToLoop = false): void {
    if (this.stopping || this.faulted) return
    this.yieldBeforePump ||= yieldToLoop
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(this.pumpInHostContext)
  }

  private pump(): void {
    this.pumpMockRecovery()
    if (
      this.mockRecoveryComplete &&
      !this.active.size &&
      Date.now() - this.lastHistoryMaintenance >= 10 * 60_000
    ) {
      this.lastHistoryMaintenance = Date.now()
      try {
        this.store.pruneTaskHistory(this.runtime.scheduledFeatureOperationIds?.())
      } catch (error) {
        // Optional housekeeping failure must not turn a valid task into a failed run.
        this.reportError(error)
      }
    }
    let nextReview: number | undefined
    const wakeAt = (at: number) => { nextReview = Math.min(nextReview ?? at, at) }
    if (this.store.flushReplies(wakeAt)) this.wake()
    this.store.advanceGroupDiscussions()
    // Retiring stale group posts can free capacity without dispatching a task.
    if (this.store.hasPendingCommandNotifications() && this.store.flushReplies(wakeAt)) this.wake()
    if (nextReview !== this.combinedReviewAt) {
      this.combinedReviewAt = nextReview
      this.armSchedules()
    }
    this.finishWorkControlHandoffs()
    for (const run of this.active.values()) {
      const { task, controller } = run
      if (task.origin.kind === "work_result" && task.origin.review?.phase === "confirm" &&
          !controller.signal.aborted && this.store.getTask(task.id).state === "cancelled") controller.abort()
      if (
        task.origin.kind === "work_result" && task.origin.review?.phase === "review" &&
        !run.workReviewCommitted && !controller.signal.aborted &&
        (this.store.yieldWorkResultReview(task.id) || !this.store.getWorkResultReview(task.id))
      ) controller.abort()
    }
    this.pumpMockDelivery()
    const unavailable = this.admissionExcluded ?? new Set<string>()
    const lane = (task: BotTask) => this.runtime.independentResultPublication ? botPublicationLease(task) : task.threadId
    const excluded = new Set([
      ...unavailable,
      ...[...this.active.values()].map((run) => lane(run.task)),
      ...[...this.commandCancellations.values()].map((run) => run.threadId)
    ])
    this.admissionExcluded = undefined
    const startedAt = performance.now()
    let inspected = 0
    this.publishScheduledWorkObservations()
    while (!this.stopping && this.active.size < this.concurrency) {
      // Bound synchronous scheduling time, never the number of concurrent tasks.
      // Count unsuccessful lease attempts too; unavailable threads must not spin.
      if (inspected > 0 && performance.now() - startedAt >= 8) {
        // Only failed acquisitions survive a yield. A running thread can finish
        // before the next slice; retaining it here would strand its queued results.
        this.admissionExcluded = unavailable
        this.wake(true)
        return
      }
      inspected++
      const task = this.store.nextQueued(
        [...excluded],
        this.concurrency === Number.POSITIVE_INFINITY ||
          ![...this.active.values()].some(run => !!botTaskWorkFamily(run.task)),
        false, this.runtime.independentResultPublication
      )
      if (!task) return
      if (!this.store.groupPeerCanRun(task)) {
        // Retain the assignment while keeping its content out of a private or replaced thread.
        this.store.transition(task.id, "cancelled", "原群协作连接已变化，请在原任务中查看。")
        this.changed()
        continue
      }
      if (!this.store.canStartPeerRepair(task)) {
        this.store.transition(task.id, "cancelled", "原任务已变化，已跳过本次补修。")
        this.changed()
        continue
      }
      // A review may have queued before a follow-up reached its submit hook.
      // Yield before taking the lease, preserving the original result and budget.
      if (task.origin.kind === "work_result" && task.origin.review?.phase === "review" &&
          this.store.yieldWorkResultReview(task.id, "queued")) {
        this.changed()
        continue
      }
      if (this.store.taskRootCancelled(task)) {
        this.cancel(task.id)
        excluded.add(lane(task))
        continue
      }
      excluded.add(lane(task))
      const schedule = this.runtime.desktopWorkScheduleDirectory
        ? this.store.desktopWorkScheduleForDispatch(task) : undefined
      const lease = this.runtime.acquire(
        this.store.getBot(task.botId),
        task,
        task.workId ? this.store.getWork(task.botId, task.workId) : undefined
      )
      if (!lease) {
        unavailable.add(lane(task))
        continue
      }
      let pending: PendingWorkUpdate | undefined
      try {
        if (task.workId) pending = this.store.pendingWorkUpdate(task.id, true)
        if (!schedule) this.store.transition(task.id, "running", null, task.groupSnapshotOrdinal)
      } catch (error) {
        lease.release()
        throw error
      }
      const controller = new AbortController()
      // Start in a microtask so cancellation and waiting hooks always see their active owner.
      const done = Promise.resolve().then(() => schedule
        ? this.prepareScheduledExecution(task, lease, controller, schedule)
        : this.execute(task, lease, controller))
      this.active.set(task.id, {
        botId: task.botId,
        ...pending,
        task,
        lease,
        controller,
        done,
        steered: new Set(),
        launchedCommands: new Set(),
        preparingSteers: new Set(),
        steeringReady: false
      })
      this.changed()
      // Dispatch frees a queued slot even if this run will remain active for a long time.
      if (this.store.hasPendingCommandNotifications()) this.wake()
    }
  }

  private publishScheduledWorkObservations(): void {
    const port = this.runtime.scheduleObservationPublication
    if (!port) return
    const previousRetryAt = this.schedulePublicationRetryAt
    const now = Date.now()
    const deferred = Array.from(this.schedulePublicationRetries)
      .filter(([, retry]) => retry.at === undefined || retry.at > now)
      .map(([taskId]) => taskId)
    const pending = this.store.pendingScheduledWorkPublications(deferred)
    for (const publication of pending) {
      let text: string | null | void
      let acknowledged: boolean
      try {
        text = port.persist(this.store.getBot(publication.botId), publication)
        acknowledged = this.store.acknowledgeScheduledWorkPublication(
          publication.taskId, text === undefined ? undefined : text
        )
      } catch (error) {
        const failures = (this.schedulePublicationRetries.get(publication.taskId)?.failures ?? 0) + 1
        const failedAt = Date.now()
        const expiresAt = publication.reminderExpiresAt ? Date.parse(publication.reminderExpiresAt) : Infinity
        const retryAt = Math.min(
          failures <= BOT_WORK_RESULT_PUBLICATION_RETRY_LIMIT ? failedAt + 5_000 : Infinity,
          expiresAt > failedAt ? expiresAt : Infinity
        )
        this.schedulePublicationRetries.set(publication.taskId, {
          failures, ...(Number.isFinite(retryAt) ? { at: retryAt } : {})
        })
        this.reportError(error)
        continue
      }
      this.schedulePublicationRetries.delete(publication.taskId)
      if (!acknowledged) continue
      const delivered = typeof text === "string" ? { ...publication, text } : publication
      try {
        const { id, threadId, createdAt } = delivered
        this.changed(text === null ? undefined : {
          reminder: { id, threadId, content: scheduledDesktopMessage(delivered), createdAt }
        })
      } catch (error) {
        this.reportError(error)
      }
      if (text !== null) void port.announce(delivered).catch(this.reportError)
    }
    this.schedulePublicationRetryAt = undefined
    for (const [id, { at }] of this.schedulePublicationRetries) {
      // A due row that disappeared (for example on archive or deletion) must
      // not keep arming the timer after the eligible queue has drained.
      if (at !== undefined && at <= now && pending.length < 8) {
        this.schedulePublicationRetries.delete(id)
      } else if (at !== undefined) {
        this.schedulePublicationRetryAt = Math.min(at, this.schedulePublicationRetryAt ?? Infinity)
      }
    }
    if (this.schedulePublicationRetryAt !== previousRetryAt) this.armSchedules()
    if (pending.length === 8) this.wake()
  }

  private pumpMockDelivery(): void {
    if (this.mockDelivering || this.stopping) return
    const reply = this.store.mock.beginDelivery()
    if (!reply) return
    this.changed()
    this.mockDelivering = Promise.resolve()
      .then(async () => {
        if (!this.store.mock.mayDeliver(reply.id)) return
        let state: "sent" | "unknown" = "unknown"
        try {
          state = await this.mockTransport.send(reply)
        } catch {
          /* A transport exception is not proof of non-delivery. */
        }
        this.store.mock.delivered(reply.id, state)
        this.changed()
      })
      .catch((error) => {
        this.faulted = true
        this.reportError(error)
      })
      .finally(() => {
        this.mockDelivering = null
        this.wake()
      })
  }

  /** Keep independent completions responsive even when many leases end in the same turn. */
  private settlementYield(): Promise<void> | undefined {
    if (!this.settlementSlice) {
      this.settlementSlice = {
        deadline: performance.now() + 8,
        nextTurn: new Promise(resolve => setImmediate(() => {
          this.settlementSlice = undefined
          resolve()
        }))
      }
      // Admit at least one completion even if the process was descheduled for an entire slice.
      return undefined
    }
    return performance.now() >= this.settlementSlice.deadline ? this.settlementSlice.nextTurn : undefined
  }

  private acceptPeerRoutine(task: BotTask, routine: BotScheduleInput) {
    const saved = this.saveSchedule(task.botId, routine, undefined, task.id, { operationId: "peer:" + task.id })
    const next = saved.nextRunAt && new Date(saved.nextRunAt).toLocaleString("zh-CN", { timeZone: saved.timezone, hour12: false })
    return { state: "completed" as const, result: `已创建例行任务「${saved.name}」。${next ? `下次执行：${next}。` : ""}`,
      explicitGroupMessages: true }
  }

  private async execute(
    task: BotTask,
    lease: BotRunLease,
    controller: AbortController
  ): Promise<void> {
    let state: BotTaskState = "outcome_unknown"
    let reason: string | null = null
    let finalText: string | undefined
    let files: BotDeliveredFile[] | undefined
    let dispatchAcknowledged = false
    let peerDelivery: PeerWorkDelivery | undefined
    let collaborationExecution: CollaborationExecution | undefined
    let explicitGroupMessages = false
    let publicContribution = false
    let waitingCount = 0
    let deferredCheckpoint: string | undefined
    let deferredFiles: BotDeliveredFile[] | undefined
    let consumedCommandIds: string[] | undefined
    let retryPublication = false
    try {
      if (task.threadContext?.privateHistoryAfter === PENDING_PRIVATE_HISTORY_BOUNDARY && !task.threadContext.groupScopeId &&
          !task.workId && (task.origin.kind === "user" || task.mockSource?.personal) && this.runtime.privateChatBoundary) {
        const bot = this.store.getBot(task.botId)
        if (task.threadId === bot.threadId && bot.threadContext?.privateHistoryAfter === PENDING_PRIVATE_HISTORY_BOUNDARY &&
            !bot.threadContext.groupScopeId) {
          await this.preparePrivateHistory(bot)
          this.threadContexts.startPrivateHistory(bot, this.runtime.privateChatBoundary(bot))
        }
      }
      const routine = task.origin.kind === "bot" && task.origin.expectsReply ? task.origin.requestedRoutine : undefined
      controller.signal.throwIfAborted()
      const result: Awaited<ReturnType<BotRunLease["execute"]>> = routine
        ? this.acceptPeerRoutine(task, routine)
        : await lease.execute(controller.signal, (waiting) => {
            if (controller.signal.aborted) return
            waitingCount = Math.max(0, waitingCount + (waiting ? 1 : -1))
            this.store.transition(task.id, waitingCount > 0 ? "waiting_user" : "running")
            this.refreshBoardWait(task)
            this.changed()
            if (waitingCount > 0 && botTaskGroupId(task)) this.wake()
            if (waitingCount === 0 && task.workId && this.active.get(task.id)?.steeringReady)
              this.onSteeringReady(task.id)
          })
      if (result.state === "deferred") {
        deferredCheckpoint = result.checkpointId
        deferredFiles = result.files
        consumedCommandIds = result.consumedCommandIds
      } else {
        state = result.state
        reason = result.error ?? null
        finalText = result.result
        dispatchAcknowledged = result.dispatchAcknowledged === true
        peerDelivery = result.peerDelivery
        collaborationExecution = result.collaborationExecution
        files = result.files
        explicitGroupMessages = result.explicitGroupMessages === true
        publicContribution = result.publicContribution === true
      }
    } catch (error) {
      state = "failed"
      reason = error instanceof Error ? error.message : "任务执行失败"
      retryPublication = error instanceof RetryableBotWorkPublicationError
    } finally {
      let nextTurn = this.settlementYield()
      while (nextTurn) {
        await nextTurn
        nextTurn = this.settlementYield()
      }
      const parked = controller.signal.aborted && task.workId && (
        (this.stopping && this.store.requeueRestartableWork(task.id)) ||
        (this.active.get(task.id)?.keepDesktopQuestion && this.store.parkDesktopQuestion(task.workId, task.id))
      )
      if (controller.signal.aborted) {
        deferredCheckpoint = undefined
        state = this.stopping ? "interrupted" : "cancelled"
        reason = this.stopping ? "应用退出，任务已中断；请检查已有结果后继续。" : null
      }
      if (
        controller.signal.aborted ||
        (!deferredCheckpoint &&
          task.origin.kind !== "schedule" &&
          (state === "failed" || state === "outcome_unknown"))
      ) {
        const launched = controller.signal.aborted
          ? this.store.stopRunCommands(task.threadId, [...(this.active.get(task.id)?.launchedCommands ?? [])], this.stopping)
          : []
        const commands = [...new Set([...this.store.continuationCommandIds(task.id, true), ...launched])]
        if (commands.length) {
          try {
            await this.runtime.cancelCommands?.(task.threadId, commands)
          } catch (error) {
            this.faulted = true
            state = "outcome_unknown"
            reason = "任务命令停止结果未确认，请检查已有进程及结果。"
            this.reportError(error)
          }
        }
      }
      try {
        let promoted = false
        if (!parked && state === "completed" && collaborationExecution && !controller.signal.aborted) {
          try {
            this.store.promoteCollaboration(task.id, collaborationExecution)
            promoted = true // The executor still owes the original reply.
          } catch (error) {
            state = "failed"
            reason = error instanceof Error ? error.message : "协作转入独立执行失败"
            finalText = undefined
          }
        }
        // These messages were consumed by this exact graph, not separate queued runs.
        // Unconsumed messages stay queued and run normally after the lease releases.
        const retrying = retryPublication && !controller.signal.aborted &&
          this.store.retryWorkResultPublication(task.id)
        let quietBoardCheck = false
        if (deferredCheckpoint)
          this.store.deferTask(task.id, deferredCheckpoint, deferredFiles, consumedCommandIds)
        else if (!retrying && !parked && !promoted) {
          const run = this.active.get(task.id)
          const boardOutcome = run?.boardOutcome
          const verification = state === "completed" && boardOutcome?.status === "complete_request"
            ? await waitForAbort(this.boardLifecycle.verifyCompletion(task, boardOutcome), controller.signal)
              .catch(error => {
                if (!controller.signal.aborted) throw error
                return undefined
              }) : undefined
          const runtimePending = verification?.verified && task.workId
            ? await waitForAbort(this.pendingWork(task.botId, task.workId), controller.signal).catch(() => true) : false
          if (controller.signal.aborted && state === "completed") {
            state = this.stopping ? "interrupted" : "cancelled"
            reason = null
          }
          quietBoardCheck = state === "completed" && (
            this.isQuietTaskWakeup(task.id) || (Boolean(task.workId) && !task.mockSource &&
              boardOutcome?.status === "in_progress" && boardOutcome.waitingExternal === true &&
              !run?.boardComment && !run?.boardDelivered && !files?.length)
          )
          this.store.settleRun(
            task.id,
            this.active.get(task.id)?.steered ?? [],
            state,
            reason,
            finalText,
            files,
            explicitGroupMessages,
            task.origin.kind === "notification" && ["workflow", "coordinator"].includes(task.origin.notificationKind)
              ? (state === "cancelled" ? { outcome: "error", code: "cancelled" }
                : lease.notificationTerminal?.() ?? {
                    outcome: state === "completed" ? "success" : "error",
                    code: state === "completed" ? "normal" : controller.signal.aborted ? "cancelled" : "setup_error"
                  })
              : lease.notificationTerminal?.(),
            dispatchAcknowledged,
            {
              quietCheck: quietBoardCheck,
              peerDelivery, accepted: run?.acceptedSubmissions,
              settle: source => this.boardLifecycle.settle(source, state, this.store.boardTimestamp(), boardOutcome, {
                attachments: run?.boardFiles,
                updateNote: run?.boardComment ? undefined : run?.updateNote,
                answer: run?.boardComment ? undefined : finalText,
                boardComment: run?.boardComment,
                reviewPending: !quietBoardCheck && !!source.workId && this.store.workResultReviewActiveForExecution(source.id),
                error: reason, verification, runtimePending
              })
            }
          )
        }
        try {
          const acknowledgementOnly = state === "completed" && dispatchAcknowledged && !files?.length && !publicContribution
          if (!parked && !promoted && !deferredCheckpoint && !quietBoardCheck && !acknowledgementOnly &&
              !(task.origin.kind === "work_result" && task.origin.review) &&
              !(task.workId && this.store.workResultReviewActiveForExecution(task.id))) {
            if (publicContribution) this.runtime.onSettled?.(task, state, finalText, files, true)
            else this.runtime.onSettled?.(task, state, finalText, files)
          }
        } catch (error) {
          this.reportError(error)
        }
      } catch (error) {
        // Do not start new side effects after losing a durable terminal receipt.
        // A restart reconciles the still-active record as interrupted, without replay.
        this.faulted = true
        this.reportError(error)
      } finally {
        this.releaseRun(task, lease)
      }
    }
  }

  private releaseRun(task: BotTask, lease: BotRunLease): void {
    this.active.delete(task.id)
    this.featureTurns.stops.delete(task.id)
    try {
      lease.release()
    } catch (error) {
      this.faulted = true
      this.reportError(error)
    }
    try {
      // Directory readers combine the receipt with live ownership of the thread.
      // A main-Bot review can also hold a lease on the originating work.
      const workId = task.origin.kind === "work_result" ? task.origin.workId : botTaskWorkFamily(task)
      if (workId) this.store.workInvalidations.mark(workId)
      this.changed()
    } catch (error) {
      this.faulted = true
      this.reportError(error)
    }
    this.wake()
  }

  /** Keep the trigger queued for pause/edit/stop while checking its original directory. */
  private async prepareScheduledExecution(
    task: BotTask, lease: BotRunLease, controller: AbortController, schedule: BotSchedule
  ): Promise<void> {
    const { signal } = controller
    let started = false
    try {
      const token = this.store.workDispatchToken(task.id)
      const stillQueued = () => token !== null && this.store.workDispatchToken(task.id) === token
      if (signal.aborted || !stillQueued() || !task.workId) return
      let missing = false
      try {
        const work = this.store.getWork(task.botId, task.workId)
        if (work.threadId !== task.threadId)
          throw new BotError("CONFLICT", "原工作已改变，此次例行未执行。")
        const directory = this.runtime.desktopWorkScheduleDirectory?.(work)
        if (directory && await this.scheduleDirectoryMissing(directory.path, signal)) {
          if (signal.aborted || !stillQueued()) return
          // Re-read the original thread after I/O. A stale probe cannot pause a new target.
          const current = this.store.getWork(task.botId, task.workId)
          const verified = this.runtime.desktopWorkScheduleDirectory?.(current)
          if (current.threadId !== task.threadId || verified?.path !== directory.path ||
              verified.incarnation !== directory.incarnation)
            throw new BotError("CONFLICT", "原工作目录已改变，此次例行未执行。")
          missing = true
        }
      } catch (error) {
        if (!signal.aborted && stillQueued())
          this.store.settle(task.id, "failed", error instanceof Error ? error.message : "例行任务未能开始")
        return
      }
      if (signal.aborted || !stillQueued()) return
      if (missing) {
        // A file-system result observed against an old schedule version cannot change the new one.
        if (this.store.pauseScheduleForMissingDirectory(task.id, schedule)) this.armSchedules()
        return
      }
      this.store.transition(task.id, "running")
      started = true
      this.changed()
      // This is the same release and settlement path as every other Bot execution.
      await this.execute(task, lease, controller)
    } catch (error) {
      this.faulted = true
      this.reportError(error)
    } finally {
      if (!started) {
        try {
          if (signal.aborted && !this.stopping && this.store.getTask(task.id).state === "queued")
            this.store.transition(task.id, "cancelled")
        } catch (error) {
          this.faulted = true
          this.reportError(error)
        } finally {
          this.releaseRun(task, lease)
        }
      }
    }
  }

  private async scheduleDirectoryMissing(path: string, signal: AbortSignal): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    return Promise.race([
      stat(path).then(
        (entry) => !entry.isDirectory(),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR"
      ),
      new Promise<boolean>((resolve) => {
        onAbort = () => resolve(false)
        signal.addEventListener("abort", onAbort, { once: true })
        timer = setTimeout(onAbort, 3_000)
        timer.unref?.()
      })
    ]).finally(() => {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener("abort", onAbort)
    })
  }

  async stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true
      this.reportDeliveryListeners.clear()
      for (const check of this.waitingImageInputs) check()
      if (this.mockRecoveryTimer) clearTimeout(this.mockRecoveryTimer)
      this.mockRecoveryTimer = undefined
      this.lifecycle.abort()
      this.store.clearDeferredAttachments()
      this.featureTurns.cancel()
      clearTimeout(this.scheduleTimer)
      this.unsubscribe()
      for (const run of this.active.values()) run.controller.abort()
    }
    const backgroundStops = this.store.activeCommandThreads().map((threadId) => {
      this.store.suppressCommands(threadId, undefined, false)
      return this.runtime.cancelBackground?.(threadId)
    })
    await Promise.allSettled(
      [...this.active.values()]
        .map((run) => run.done)
        .concat(
          [...this.deletions.values()],
          [...this.workDeletions.values()].map(run => run.then(() => undefined)),
          [...this.commandCancellations.values()].map((run) => run.done),
          [...this.workflowCleanup],
          [...this.workflowRefresh.values()],
          this.recovery ? [this.recovery.drain()] : [],
          this.mockDelivering ? [this.mockDelivering] : [],
          backgroundStops.map((stop) => Promise.resolve(stop))
        )
    )
    this.listeners.clear()
  }
}
