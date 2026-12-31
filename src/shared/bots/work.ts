import type { BotDeliveredFile, BotDeliveredFileSource } from "./file-delivery"
import type { BotWorkConversationLink } from "./conversation"
import type { BotTask, BotTaskState, BotConversationActivity, BotMessageMention, BotSchedule, BotScheduleInput, BotTaskWakeup } from "./contracts"
import type { BotMockSource } from "./mock-channel"
import type { ManagedRunModelSelection } from "../managed-run-model"
import type { UserInputRequest, UserInputResponse } from "../../main/types"

/** The model/user selects a target; only the host resolves and pins its real directory. */
export type BotWorkWorkspaceRequest =
  | { kind: "directory"; path: string }
  | { kind: "project"; projectId: string }
export type BotSkillWorkspaceTarget =
  | BotWorkWorkspaceRequest
  | { kind: "work"; workId: string; threadId: string; projectMainThreadId?: string }
export type BotWorkWorkspace = (
  | { kind: "default" | "directory"; path: string }
  | { kind: "project"; path: string; projectId: string; projectName: string }
) & {
  /** This group task uses its original directory, subject to current group access. */
  originalGroupTaskDirectory?: true
}
export interface BotWorkProjectPage {
  items: { projectId: string; name: string; path: string; archived: boolean }[]
  nextCursor: number | null
}
export interface BotWorkWorkspacePort {
  resolve(botId: string, request?: BotWorkWorkspaceRequest): Promise<BotWorkWorkspace>
  projects(query?: string, cursor?: number): Promise<BotWorkProjectPage>
  projectForDirectory?(canonicalPath: string): Promise<Extract<BotWorkWorkspace, { kind: "project" }> | undefined>
}

export const BOT_WORK_BOARD_STATUSES = ["todo", "in_progress", "in_review", "blocked", "done", "cancelled"] as const
export type BotWorkBoardStatus = (typeof BOT_WORK_BOARD_STATUSES)[number]
export type BotWorkActiveBoardStatus = Exclude<BotWorkBoardStatus, "done" | "cancelled">
export type BotWorkCompletionPolicy = "review_required" | "bot_review" | "chat_continuous" | "auto_on_criteria"
export type BotWorkCompletionRule = { kind: "feature_all_done" | "external_verifier"; verifierId?: string; params?: Record<string, unknown> }
export type BotWorkLastCheck = {
  checkedAt: number
  status: "unchanged" | "progressed" | "waiting_external" | "ready_for_review" | "failed"
  summary: string
  evidence?: string
  waitingOn?: string
  lastSuccessAt?: number
}
export type BotWorkReviewInfo = {
  kind: "delivery"; requestId?: string; summary?: string; sinceAt: number
  /** Only the caller of this exact submission can accept it on delivery. */
  peerSubmission?: { executionTaskId: string; expectedVersion: number }
}
export type BotWorkOriginKind = "chat" | "manual" | "feature"
export type BotWorkBlockedInfo = {
  kind: "user_input" | "user_input_expired" | "legacy_needs_user" | "browser" | "browser_session_lost" |
    "skill_missing" | "channel_missing" | "execution_failed" | "interrupted" | "outcome_unknown" | "business"
  requestId?: string
  reason: string
  actionHint?: string
  sinceAt: number
}
export type BotSpaceEntityType = "harness_project" | "product_mode" | (string & {})

export interface BotWorkFeatureAttention {
  kind: "human_gate" | "biz_retry" | "approval" | "question" | "failed"
  label: string
  detail?: string
  threadId?: string
  notificationId?: string
}
export interface BotWorkFeatureSnapshot {
  projectId: string
  slug: string
  title?: string
  stageName?: string | null
  stageStatus?: string | null
  featureStatus?: "todo" | "in_progress" | "done" | "error" | "archived" | null
  managedRun?: {
    runId: string
    status: "running" | "failed" | "completed" | "cancelled" | "corrupt"
    nodeId?: string
    currentThreadId?: string
    summary?: string
  } | null
  attentions: BotWorkFeatureAttention[]
  sessionRunning?: boolean
  sessions?: import("./feature").BotFeatureSession[]
  updatedAt: number
}
export const DEFAULT_FEATURE_GOAL = "追踪该特性的进展。"

export interface BotBoardFeatureCutoverNotice {
  cleanedCount: number
  dismissed: boolean
}

export type BotBoardActor = "user" | "bot" | "system"
export interface BotBoardEvent {
  id: number
  createdAt: number
  actor: BotBoardActor
  body: string
  kind: "comment" | "status"
  fromStatus: BotWorkBoardStatus | null
  toStatus: BotWorkBoardStatus | null
  attachments?: BotBoardAttachment[]
}
export interface BotBoardTimeline {
  items: BotBoardEvent[]
  hasResultComment?: boolean
  beforeId: number | null
  commentCount: number
}

export interface BotWorkBoardProjection {
  readonly latestComment?: { summary: string; createdAt: number }
  readonly unreadEventId?: number
  readonly spaceId: string | null
  readonly entityType?: BotSpaceEntityType | null
  readonly entityId?: string | null
  readonly taskKey: string
  readonly projectId: string | null
  readonly boardStatus: BotWorkBoardStatus
  readonly boardEpoch: number
  readonly taskOriginKind: BotWorkOriginKind
  readonly pendingApprovalRequestId?: string | null
  readonly completionPolicy: BotWorkCompletionPolicy
  readonly completionRule: BotWorkCompletionRule | null
  readonly lastCheck: BotWorkLastCheck | null
  readonly allowedSkillNames: readonly string[] | null
  readonly featureSlug: string | null
  readonly featureSnapshot?: BotWorkFeatureSnapshot | null
  readonly allowGroupInput: boolean
  readonly syncToGroup: boolean
  /** Project chat delivery only. Absent for shared work, empty for desktop-only requests. */
  readonly imOwnerBinding?: string
  readonly allowAutonomousFollowup: boolean
  readonly followupEpoch: number
  readonly dueAt: number | null
  readonly reviewInfo: BotWorkReviewInfo | null
  readonly blockedInfo: BotWorkBlockedInfo | null
  readonly closedAt: number | null
  readonly nextWakeupAt?: number | null
  readonly nextWakeupMode?: BotTaskWakeup["mode"] | null
}
export interface BotSpaceImChannel {
  spaceId: string
  botId: string
  channelType: "group" | "dm"
  bindingId: string | null
  externalBindingId?: string
  bindingVersion?: number
  publicationMode?: import("./im-channel").BotChannelMode
  conversationKey: string | null
  syncEnabled: boolean
  label: string | null
  state?: "pending" | "active" | "revoked" | "expired"
  connected?: boolean
  createdAt: number
  updatedAt: number
}

export type BotProjectConfig = {
  spaceId: string
  projectId: string
  defaultBotId: string
  mainThreadId: string | null
  hasTaskHistory: boolean
  imChannels?: BotSpaceImChannel[]
  createdAt: number
  updatedAt: number
}

/** A durable conversation for a continuing piece of work; not an execution. */
export interface BotWorkSummary extends Pick<BotWorkBoardProjection, "spaceId" | "projectId">,
  Partial<Omit<BotWorkBoardProjection, "spaceId" | "projectId">> {
  threadContext?: import("./im-channel").BotThreadContext
  id: string
  botId: string
  threadId: string
  parentThreadId: string
  /** Project summaries include readiness. Older directories may omit it. */
  threadInitialized?: boolean
  title: string
  state: "active" | "completed"
  /** Explicit work-level Stop. Reading, renaming and result receipts do not clear it. */
  dispatchStopped?: boolean
  /** Exact deletion has begun but its durable cleanup has not finished. */
  deletionPending?: boolean
  /** Durable deletion is complete. The row may still be read for historical receipts. */
  deletionCommitted?: boolean
  resultReviewState?: "executing" | "waiting" | "checking" | "interrupted"
  combiningResults?: boolean
  /** Brief text from the current published result that needs a user decision. */
  resultNeedsUser?: string
  /** Acknowledged message in this work's parent chat, for direct navigation. */
  resultPublicationId?: string
  /** Current acknowledged result; reported is not independent verification. */
  resultConclusion?: { kind: "reported" | "ready" | "blocked"; summary: string;
    /** Display only: remaining background work consists solely of this work's silent services. */
    backgroundServicesOnly?: true
    /** Display only: an acknowledged result's required service has stopped. */
    unavailableDependency?: true }
  /** Pre-cooperation tasks only. Keep their queued instructions held until explicitly released. */
  userControl?: { settling: boolean; heldInputs: number; stopping?: true }
  version: number
  createdAt: number
  updatedAt: number
  executionState: BotTaskState | null
  /** Live read-only projection shared by the Bot and UI, not model-generated progress. */
  execution?: import("./work-status").BotWorkExecutionStatus
  /** Latest primary turn, excluding input injected into another live turn. */
  lastExecution?: import("./work-status").BotWorkExecutionStatus["lastExecution"]
  pendingPeers: number
  backgroundBusy: boolean
  /** Verified services are the only background work. Result readiness also requires acknowledged delivery. */
  readyServiceState?: "running" | "result_ready"
  activity?: BotConversationActivity
  /** Last distinct update for Bots' recent activity. Board checks keep their own clock. */
  recentProgress?: Pick<BotWorkLastCheck, "checkedAt" | "status" | "summary">
  source?: BotMockSource
  conversation?: BotWorkConversationLink
  /** Fixed on creation. Absent on legacy work and externally linked conversations. */
  workspace?: BotWorkWorkspace
}
export interface BotWorkItem extends BotWorkSummary {
  /** Display-only receipt. Closing a task does not reopen publication or sharing permissions. */
  timelinePublication?: { messageId: string; publishedAt: number; summary: string; combinedCount?: number }
  resultConclusion?: NonNullable<BotWorkSummary["resultConclusion"]> & {
    /** Full delivery text when it differs from the preview, included only on detail reads. */
    detail?: string
  }
  goal: string
  audienceKey: string
  threadInitialized: boolean
}

/** The App can contribute without acquiring exclusive control. Channel permissions are checked separately. */
export function botWorkInputBlockedReason(work?: BotWorkItem): string | undefined {
  if (!work) return
  if (work.boardStatus === "cancelled") return "任务已取消。"
  if (work.deletionPending || work.deletionCommitted) return "任务正在删除或已删除。"
  if (work.userControl?.stopping) return "正在停止原任务，草稿已保留。"
  if (work.conversation && work.conversation.state !== "bound") return "任务会话正在关联或已解除。"
  // A closed local task still accepts chat. Board transitions and automatic dispatch have their own guards.
  if (work.dispatchStopped || (work.state === "completed" &&
      (work.boardStatus !== "done" || !isDesktopOrSpaceWork(work) || work.featureSlug || work.userControl?.settling)))
    return "请先继续处理任务。"
  if (work.boardStatus === "todo") return "请先启动任务。"
  return undefined
}

export function isDesktopOrSpaceWork(work: Pick<BotWorkItem, "source" | "audienceKey" | "spaceId">): boolean {
  return !work.source && (
    work.audienceKey === "desktop" || Boolean(work.spaceId && work.audienceKey === `space:${work.spaceId}`)
  )
}

/** Private work reactions follow the current audience, even when history came from desktop. */
export function supportsBotWorkReactions(work: Pick<BotWorkItem, "audienceKey" | "source" | "spaceId" | "conversation">): boolean {
  return isDesktopOrSpaceWork(work) && (!work.conversation || work.conversation.state === "bound")
}

/** Local reactions only update presentation. They never resume or dispatch work. */
export function canReactToBotWork(work: BotWorkItem): boolean {
  return supportsBotWorkReactions(work) && !work.userControl?.stopping && !work.deletionPending &&
    !work.deletionCommitted && work.boardStatus !== "cancelled"
}

/** A channel switch preserves an existing native thread’s identity. */
export function nativeBotWorkAudience(work: Pick<BotWorkItem, "audienceKey" | "threadContext">) {
  return work.threadContext?.nativeWorkAudience ?? work.audienceKey
}

/** Used only to verify/open the original native thread after its parent chat changes channel. */
export function nativeBotWorkSource(work: Pick<BotWorkItem, "source" | "threadContext">) {
  return work.threadContext?.nativeWorkSource ?? work.source
}

/** Both desktop and authenticated IM work run locally; simulated channels do not. */
export function isLocalBotWork(work: Pick<BotWorkItem, "source" | "audienceKey" | "threadContext"> & { spaceId?: string | null }): boolean {
  if (work.spaceId) return !work.source && work.audienceKey === `space:${work.spaceId}`
  if (work.threadContext?.groupScopeId && work.audienceKey === `im:${work.threadContext.groupScopeId}`) return true
  return work.source
    ? work.source.transport === "im" && work.source.audienceKey === work.audienceKey
    : work.audienceKey === "desktop"
}
/** A host-admitted App request may use the original work, without an IM execution grant. */
export function isAppGroupWorkRequest(task: BotTask, work: BotWorkItem): boolean {
  const scope = work.threadContext?.groupScopeId
  return !!scope && !task.mockSource && !work.spaceId && task.botId === work.botId &&
    task.workId === work.id && task.threadId === work.threadId && task.origin.appGroupBindingId === scope &&
    task.threadContext?.groupScopeId === scope && work.audienceKey === `im:${scope}`
}

/** Shared desktop work and settled legacy takeovers use the same composer. */
export function canCompactBotWork(work: BotWorkItem): boolean {
  return !work.source && !work.spaceId && work.audienceKey === "desktop" && work.threadInitialized &&
    !botWorkInputBlockedReason(work) && !work.userControl?.settling
}

/** The parent freezes delivery requirements at dispatch. It cannot choose another audience. */
export interface BotResultDelivery {
  review?: "independent" | "combine"
  /** For combined assignments, keep a single release when the answer needs all results. */
  waitForAll?: boolean
  /** The requester reserved final acceptance. Separate from permission to send. */
  requireUserReview?: boolean
  confirmBeforeSending?: boolean
  requiredFiles?: string[]
  allowInterim?: boolean
}
/** A later message in the same IM group can have a different event and sender. */
export function matchesBotWorkAudience(work: Pick<BotWorkItem, "source" | "audienceKey" | "threadContext" | "spaceId">, source?: BotWorkItem["source"], context?: BotWorkItem["threadContext"], spaceId?: string | null): boolean {
  if (work.spaceId || spaceId) return !!spaceId && work.spaceId === spaceId && !source && isLocalBotWork(work)
  if (context?.groupScopeId) return work.threadContext?.groupScopeId === context.groupScopeId && work.audienceKey === `im:${context.groupScopeId}`
  if (work.threadContext?.groupScopeId && !source) return false
  if (!work.source) return work.audienceKey === "desktop" && (!source || (source.transport === "im" && source.personal === true && source.audienceKey === "desktop"))
  return source?.transport === "im" && work.source.transport === "im" &&
    source.audienceKey === work.audienceKey && source.bindingId === work.source.bindingId &&
    source.conversationId === work.source.conversationId && source.grantVersion === work.source.grantVersion
}

export type BotBoardWorkSummary = BotWorkSummary & BotWorkBoardProjection
export interface BotBoardAttachment {
  file: BotDeliveredFile
  source: BotDeliveredFileSource
}
export type BotBoardWorkItem = BotWorkItem & BotWorkBoardProjection & { attachments?: BotBoardAttachment[] }
export type BotBoardScope = "all" | "running" | "attention" | "unassigned" | "project" | "archived_history"
export interface BotBoardQuery {
  scope: BotBoardScope
  projectId?: string
  search?: string
  activeCursor?: Partial<Record<BotWorkActiveBoardStatus, string>>
  doneCursor?: string
  cancelledCursor?: string
}
export type BotBoardPage = Record<BotWorkBoardStatus, { items: BotBoardWorkSummary[]; nextCursor: string | null }>
export interface BotBoardSidebar {
  allActiveCount: number
  runningCount: number
  attentionCount: number
  unassignedCount: number
  projects: Array<{ projectId: string; name: string; activeCount: number; preview: BotBoardWorkSummary[] }>
  historyProjects: Array<{ projectId: string; name: string; archived: boolean }>
}
export interface BotBoardWorkMeta {
  title?: string
  goal?: string
  syncToGroup?: boolean
}
export interface CreateBotDraftWorkInput extends BotBoardWorkMeta {
  featureSlug?: string | null
  requestKey: string
  projectId?: string | null
  botId?: string
  title: string
  goal: string
}
export interface BotBoardWorkOperation {
  workId: string
  operationId: string
  expectedVersion: number
}
interface BotBoardFeatureOptions {
  workspacePath?: string
  scheduledAt?: string
  threadId?: string
  modelSelection?: ManagedRunModelSelection
  message?: string
}
export type BotBoardFeatureStartOption = BotBoardFeatureOptions & { mode: "manage" | "session" }
export type BotBoardStartWorkInput = BotBoardWorkOperation & {
  featureStart?: BotBoardFeatureStartOption
}
export type BotBoardCommentInput = BotBoardWorkOperation & {
  message: string
  targetThreadId?: string
  keepBlocked?: boolean
  /** Explicit review question. Older clients can still submit a revision via a comment. */
  questionOnly?: boolean
}
export type BotBoardControlFeatureInput = BotBoardWorkOperation & BotBoardFeatureOptions & {
  action: "manage" | "session" | "stop" | "interrupt"
}
export type BotBoardUpdateMetaInput = BotBoardWorkOperation & { meta: BotBoardWorkMeta }
export type BotBoardRejectInput = BotBoardWorkOperation & { feedback: string }
export type BotBoardBatchCompleteInput = { workIds: string[]; operationId: string }
export type BotBoardBatchCompleteResult = { completedIds: string[]; skippedIds: string[] }
export interface BotWorkOutcomeReport {
  status: "in_progress" | "blocked" | "in_review" | "complete_request"
  summary: string
  evidence?: string
  waitingExternal?: boolean
  waitingOn?: string
  blockedReason?: string
  actionHint?: string
}
export interface BotProjectConfigClient {
  get(projectId: string): Promise<BotProjectConfig | null>
  list(): Promise<BotProjectConfig[]>
  set(projectId: string, botId: string): Promise<BotProjectConfig>
  clear(projectId: string): Promise<void>
  ensureMainThread(projectId: string): Promise<BotProjectConfig>
  setSpaceImDmSync(projectId: string, enabled: boolean): Promise<BotProjectConfig>
  unbindSpaceImChannel(projectId: string, kind: "group" | "dm"): Promise<BotProjectConfig>
}
export interface SaveBotWorkWakeupInput extends Omit<BotScheduleInput, "name" | "message"> {
  workId: string
  scheduleId?: string
  expectedVersion?: number
  mode: BotTaskWakeup["mode"]
  reason?: string
}
export interface DeleteBotWorkWakeupInput {
  workId: string
  scheduleId: string
  expectedVersion?: number
}

export type BoardBotProfile = Pick<import("./contracts").BotDefinition, "id" | "name" | "shape" | "color" | "archived" | "deleting">

export interface BotBoardProject {
  projectId: string
  name: string
  projectCode?: string
  archived: boolean
}

export interface BotBoardPendingApprovalGitCommit {
  workspacePath?: string
  independentWork?: boolean
  suggestedMessage?: string
  suggestedFilePaths?: string[]
  suggestedFileBasePath?: string
  suggestedGitWorktreePath?: string
  commitBindingVersion?: string
  reviewReason?: string
  suggestedGitRepositories?: Array<{
    path: string
    displayPath: string
    gitRoot: string
  }>
  suggestedFileSelectionSource?: "pathspec" | "staged"
}
export interface BotBoardPendingApproval {
  requestId: string
  workId: string
  threadId: string
  kind: "tool" | "git_commit"
  toolName: string
  summary: string
  detail?: string
  source?: "work" | "feature_session"
  gitCommit?: BotBoardPendingApprovalGitCommit
}

export type BotBoardCorrection = BotBoardWorkOperation & (
  | { status: "blocked"; reason: string }
  | { status: "in_review" | "in_progress" }
)

export interface BotBoardClient {
  correctStatus(input: BotBoardCorrection): Promise<BotBoardWorkItem>
  markRead(workId: string, throughEventId: number): Promise<void>
  timeline(workId: string, beforeId?: number): Promise<BotBoardTimeline>
  getFeatureDetail(workId: string): Promise<BotWorkFeatureSnapshot | null>
  listWakeups(workId: string): Promise<BotSchedule[]>
  saveWakeup(input: SaveBotWorkWakeupInput): Promise<BotSchedule>
  deleteWakeup(input: DeleteBotWorkWakeupInput): Promise<void>
  checkNow(input: BotBoardWorkOperation): Promise<BotBoardWorkItem>
  sidebar(expandedProjectIds?: string[]): Promise<BotBoardSidebar>
  hasAttention?(): Promise<boolean>
  projectActiveCount?(projectId: string): Promise<number>
  bots?(): Promise<BoardBotProfile[]>
  query(input: BotBoardQuery): Promise<BotBoardPage>
  get(workId: string): Promise<BotBoardWorkItem>
  pendingQuestion(workId: string): Promise<Extract<BotWorkInteraction, { kind: "question" }> | null>
  answerQuestion(workId: string, taskId: string, response: UserInputResponse): Promise<void>
  pendingApproval?(workId: string): Promise<BotBoardPendingApproval | null>
  decideApproval?(workId: string, requestId: string, decision: "approve" | "reject"): Promise<void>
  createDraft(input: CreateBotDraftWorkInput): Promise<BotBoardWorkItem>
  start(input: BotBoardStartWorkInput): Promise<BotBoardWorkItem>
  comment(input: BotBoardCommentInput): Promise<BotBoardWorkItem>
  controlFeature?(input: BotBoardControlFeatureInput): Promise<BotBoardWorkItem>
  updateMeta(input: BotBoardUpdateMetaInput): Promise<BotBoardWorkItem>
  complete(input: BotBoardWorkOperation): Promise<BotBoardWorkItem>
  batchComplete(input: BotBoardBatchCompleteInput): Promise<BotBoardBatchCompleteResult>
  acceptReview(input: BotBoardWorkOperation): Promise<BotBoardWorkItem>
  rejectReview(input: BotBoardRejectInput): Promise<BotBoardWorkItem>
  cancel(input: BotBoardWorkOperation): Promise<BotBoardWorkItem>
  reopen(input: BotBoardWorkOperation): Promise<BotBoardWorkItem>
  delete(input: BotBoardWorkOperation): Promise<void>
}
export interface BotWorkDispatchSource {
  taskId: string
  callId: string
  key: string
  delivery?: BotResultDelivery
  /** Resolved by the host only when the current user asks to run a named skill. */
  namedSkill?: BotNamedSkill
}
export type BotNamedSkill = import("./skill-selection").BotSkillSelection & {
  requestId: string
}
export interface CreateBotWorkInput {
  /** Project main conversation that owns the sidebar assignment or skill draft. */
  projectMainThreadId?: string
  featureSlug?: string
  attachmentSubmission?: import("./contracts").BotAttachmentSubmission
  botId: string
  /** Local binding selected in the desktop group panel. Tool calls inherit their own audience. */
  imConversationId?: string
  operationId: string
  title: string
  goal: string
  /** Verified source references. The host supplies selected text and original current requests to the executor. */
  contextMessageIds?: string[]
  /** Selected from the current request's approved picker receipts, never arbitrary paths. */
  inputFileIds?: string[]
  explicitSkill?: import("./skill-selection").BotSkillSelection
  /** The desktop skill draft's selected identities, at their offsets in goal. */
  mentions?: BotMessageMention[]
  workspace?: BotWorkWorkspaceRequest
}
export interface BotWorkReceipt {
  reused?: boolean
  work: BotWorkItem
  task: BotTask
}
export interface BotWorkStopReceipt {
  id: string
  botId: string
  threadId: string
  title: string
  version: number
  stopRequested: true
}
export interface BotWorkReviewPauseReceipt {
  id: string
  botId: string
  threadId: string
  title: string
  version: number
  scope: "review"
  reviewPaused: boolean
}
export interface BotWorkControlInput {
  botId: string
  workId: string
  expectedVersion: number
  operationId: string
  action: "take" | "stop_and_take" | "return"
  /** Exact pending inputs the desktop user reviewed before returning control. */
  confirmedTaskIds?: string[]
}
export interface BotWorkControlPending {
  version: number
  items: Array<{ taskId: string; message: string; truncated: boolean }>
}
export interface BotWorkPage {
  items: BotWorkSummary[]
  priority: BotWorkSummary[]
  nextCursor: string | null
}
interface BotWorkInteractionSource {
  taskId: string
  workId: string
  workTitle: string
  projectName?: string
  askedBy: string
}
export interface BotWorkQuestion extends BotWorkInteractionSource {
  kind: "question"
  request: UserInputRequest
}
export interface BotWorkApproval extends BotWorkInteractionSource {
  kind: "approval"
  requestId: string
  target: { botId: string; threadId: string; workId?: string }
}
export type BotWorkInteraction = BotWorkQuestion | BotWorkApproval

export const GROUP_IMPORT_RECENT_WORK = { limit: 3, days: 30 } as const

export interface BotWorkClient {
  activityPage?(botId: string, groupId?: string, cursor?: string, projectMainThreadId?: string): Promise<BotWorkPage>
  recentForGroupImport?(botId: string): Promise<string[]>
  eligibleForGroupImport?(botId: string, workIds: string[]): Promise<string[]>
  pendingQuestions?(botId: string, groupId?: string, workId?: string): Promise<BotWorkInteraction[]>
  answerQuestion?(botId: string, taskId: string, response: UserInputResponse, groupId?: string): Promise<void>
  control?(input: BotWorkControlInput): Promise<BotWorkItem>
  controlPending?(botId: string, workId: string, taskId?: string): Promise<BotWorkControlPending>
  associations?(botId: string): Promise<{ items: import("./work-history").BotWorkAssociation[]; hasMore: boolean }>
  resolveSource?(botId: string, source: import("./work-history").BotWorkHistorySource, projectMainThreadId?: string): Promise<import("./work-history").BotWorkHistoryTarget>

  list(botId: string, cursor?: string, query?: string, projectMainThreadId?: string): Promise<BotWorkPage>
  get(botId: string, workId: string, projectMainThreadId?: string): Promise<BotWorkItem>
  markAllRead(botId: string, throughVersion: number): Promise<void>
  /** Historical cards may refer to work that has since been deleted. */
  summaries(botId: string, workIds: string[], allowMissing?: true, projectMainThreadId?: string): Promise<BotWorkSummary[]>
  validateSkillWorkspace?(botId: string, target: BotSkillWorkspaceTarget): Promise<void>
  create(input: CreateBotWorkInput): Promise<BotWorkReceipt>
  /** Stop this work and persist the decision to stop automatic dispatch. */
  stop?(botId: string, workId: string): Promise<void>
  lifecycle(input: {
    botId: string
    workId: string
    expectedVersion: number
    operationId: string
    action: "complete" | "continue"
  }): Promise<BotWorkItem>
}
export function botWorkBrowserScope(workId: string, botId: string): string {
  return `work-${workId}--${botId}`
}

/** Project task requests resolve on the host to the task's existing, durable page owner. */
export function botProjectBrowserScope(threadId: string, botId: string, workId?: string): string {
  return `project-${threadId}--${botId}${workId === undefined ? "" : `--${workId}`}`
}
