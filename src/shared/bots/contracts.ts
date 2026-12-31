import type { BotImClient, BotImConversation } from "./im-channel"
import type {
  BotReactionTarget,
  BotMessageReactions,
  BotMessageReactionUpdate
} from "./message-reactions"
import type { BotWorkClient } from "./work"
import type { BotMockSource } from "./mock-channel"
import type { WorkspaceFileScanEntry } from "../workspace-file-scan"
import type { BotDeliveredFile, BotDeliveredFileSource } from "./file-delivery"
import type { Thread, UserInputRequest } from "../../main/types"
import type {
  WorkspaceFilePreviewReadRequest,
  WorkspaceFilePreviewReadResult,
  WorkspaceFilePreviewOpenMediaRequest,
  WorkspaceFilePreviewOpenMediaResult,
  WorkspaceFilePreviewCancelRequest,
  WorkspaceFilePreviewReleaseRequest
} from "../workspace-file-preview"

/** Transport-neutral contracts. Resource identifiers are meaningful only on their owning host. */
export const BOT_PROTOCOL_VERSION = 1 as const
export const LOCAL_BOT_HOST_ID = "local"
export const BOT_REQUEST_RECEIPT_LIMIT = 32
export const BOT_SCHEDULE_LIMIT = 200
export const BOT_CONNECTOR_SELECTION_LIMIT = 512
export const BOT_REQUEST_RECEIPT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
export interface BotRequestCheck {
  requestId: string
  messageHash: string
}
export interface BotRequestReceipt {
  requestId: string
  /** Acceptance is independent of execution success. No other conversation's data is returned. */
  state: "accepted" | "conflict" | "absent" | "rejected" | "queued" | "admitting" | "withdrawn" | "unknown"
}
export const BOT_AVATAR_SHAPES = [
  "circle",
  "cloud",
  "squircle",
  "spark",
  "clover",
  "heart",
  "flower",
  "drop",
  "pill",
  "triangle",
  "house",
  "star",
  "hexagon"
] as const
export type BotAvatarShape = (typeof BOT_AVATAR_SHAPES)[number]

export const BOT_MEMORY_MODES = ["enabled", "disabled"] as const
export type BotMemoryMode = (typeof BOT_MEMORY_MODES)[number]

export interface BotHostInfo {
  id: string
  kind: "local" | "remote"
  name: string
  protocolVersion: typeof BOT_PROTOCOL_VERSION
  capabilities: { browser: boolean; groups: boolean; schedules: boolean }
}

export interface BotDefinition {
  templateSource?: import("./templates").BotTemplateSource
  id: string
  hostId: string
  threadId: string
  name: string
  instructions: string
  modelRef: string | null
  /** Actual scope of the main conversation, independent of later default changes. */
  threadContext?: import("./im-channel").BotThreadContext
  /** Bot-scoped long-term memory. Defaults to enabled when omitted. */
  memoryMode?: BotMemoryMode
  /** null/omitted: all enabled skills; []: none; names are portable template references. */
  allowedSkillNames?: string[] | null
  /** Host-local connector IDs. null/omitted: all enabled connectors. []: none. */
  allowedConnectorIds?: string[] | null
  /** Explicit subset permitted in IM groups. Defaults to none, including for legacy Bots. */
  groupConnectorIds?: string[]
  color: string
  shape?: BotAvatarShape
  /** User-facing profile label; never treated as runtime instructions. */
  label?: string
  archived: boolean
  /** Durable fence while thread cleanup is in progress; deletion can be retried. */
  deleting?: boolean
  version: number
  createdAt: number
  updatedAt: number
}

export interface CreateBotInput {
  name: string
  instructions: string
  modelRef: string | null
  memoryMode?: BotMemoryMode
  /** null/omitted: all enabled skills; []: none; names are portable template references. */
  allowedSkillNames?: string[] | null
  /** null: all enabled connectors. []: none. Omit to grant none on create or keep the current selection on update. */
  allowedConnectorIds?: string[] | null
  /** IM group access is always explicit and limited to the Bot's own connectors. */
  groupConnectorIds?: string[]
  color: string
  shape?: BotAvatarShape
  /** User-facing profile label; never treated as runtime instructions. */
  label?: string
}

export interface UpdateBotInput extends CreateBotInput {
  id: string
  expectedVersion: number
  archived: boolean
}

export type BotTaskState =
  | "queued"
  | "running"
  | "waiting_user"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "superseded"
  | "outcome_unknown"

export type BotAttachmentReceiptStatus = import("../attachment-delivery").AttachmentReceiptStatus

export interface BotTask {
  /** Persisted owner of a consumed input receipt; not a separate execution. */
  injectedInto?: string
  id: string
  botId: string
  threadId: string
  requestId: string
  workId?: string
  readonly spaceId?: string | null
  claimedBoardEpoch?: number
  claimedFollowupEpoch?: number
  /** Set by the host only for executions admitted before the unified update tool. */
  readonly legacyWorkUpdates?: true
  boundBoardStatus?: import("./work").BotWorkBoardStatus
  threadContext?: import("./im-channel").BotThreadContext
  /** Frozen by the host, including when the desktop views/continues an external work. */
  mockSource?: BotMockSource
  message: string
  state: BotTaskState
  error: string | null
  createdAt: number
  updatedAt: number
  origin: BotTaskOrigin
  /** Host projection of the actual attachment executor, including a delegated skill worker. */
  attachmentDeliveryStatus?: BotAttachmentReceiptStatus
}

/** Stable visibility of objects, independent of the per-request delivery grant. */
export function botTaskAudience(task: Pick<BotTask, "spaceId" | "threadContext" | "mockSource">): string {
  if (task.spaceId) return `space:${task.spaceId}`
  return task.threadContext?.groupScopeId ? `im:${task.threadContext.groupScopeId}` : task.mockSource?.audienceKey ?? "desktop"
}

/** Only a public turn carries a grant for posting interactive questions back to its group. */
export function isBotGroupInteraction(task: Pick<BotTask, "spaceId" | "workId" | "origin" | "mockSource">): boolean {
  if (task.spaceId) return false
  const source = task.mockSource ?? (task.workId ? task.origin.groupReplySource : undefined)
  return source?.transport === "im" && !source.personal &&
    Boolean(task.workId || task.origin.kind === "mock" || task.origin.kind === "user")
}

/** Retains the group read boundary on a Space-owned child turn without retaining its gateway grant. */
export function isSpaceGroupRequest(task: Pick<BotTask, "spaceId" | "origin" | "mockSource">): boolean {
  return Boolean(task.spaceId && (
    (task.mockSource?.transport === "im" && (!task.mockSource.personal || !!task.origin.groupReplySource)) ||
    (task.origin.kind === "work" && task.origin.projectGroupRequest)
  ))
}

/** Interactive turn capability only; this does not grant profile or memory-write authority. */
export function botTaskAcceptsUserInput(task: Pick<BotTask, "origin" | "workId">): boolean {
  return (
    task.origin.kind === "user" ||
    task.origin.kind === "introduction" ||
    (task.origin.kind === "bot" && task.origin.expectsReply && !!task.origin.collaborationExecution && !!task.workId) ||
    (task.origin.kind === "work" && Boolean(task.workId))
  )
}

/** One actual dispatch and its receipt, not either participant's private transcript. */
export interface BotExchange {
  taskId: string
  sender: Pick<BotDefinition, "id" | "name" | "color" | "shape">
  recipient: Pick<BotDefinition, "id" | "name" | "color" | "shape">
  message: string
  createdAt: number
  state: BotTaskState
  reply: { message: string; createdAt: number; delivered: boolean; fileNames?: string[] } | null
}

export interface BotExchangePage {
  anchor: BotExchange
  items: BotExchange[]
  /** Stable task cursor, scoped to the same pair and group by the host. */
  before?: string
}

export type BotMessageOrigin = Pick<BotTask, "id" | "requestId" | "origin" | "state" | "attachmentDeliveryStatus">

export function botTaskStateLabel(state: BotTaskState): string {
  return {
    queued: "待处理",
    running: "正在处理",
    waiting_user: "等待你确认",
    completed: "已完成",
    failed: "执行失败",
    cancelled: "已停止",
    interrupted: "执行已中断",
    superseded: "已由新消息接续",
    outcome_unknown: "执行结果待确认"
  }[state]
}

export interface BotAttachmentRecipient {
  fileSummaries?: import("../attachment-delivery").AttachmentFileSummary[]
  botId: string
  scope: import("../attachment-delivery").AttachmentDeliveryScope
}

export interface BotAttachmentSubmission {
  selections?: import("../attachment-selection").BotAttachmentSelections
  parts?: import("../attachment-message-v2").AttachmentPartV2[]
  excerpts?: import("./attachment-excerpts").BotAttachmentExcerpt[]
  userText: string
  allowTextOnly?: boolean
  recipients: BotAttachmentRecipient[]
}

export interface BotAttachmentPreflight {
  selections?: import("../attachment-selection").BotAttachmentSelections
  projectMainThreadId?: string
  displayOnly?: boolean
  excerpts?: import("./attachment-excerpts").BotAttachmentExcerpt[]
  botId?: string
  workId?: string
  groupId?: string
  targetBotIds?: string[]
  inputIds: string[]
  userText: string
  mentions?: BotGroupMention[]
  allowTextOnly?: boolean
}

export interface BotAttachmentDelivery extends BotAttachmentRecipient {
  status: "pending" | "running" | "succeeded" | "failed" | "unknown"
  attempt: number
}

export type BotTaskOrigin = {
  /** Host-selected App working entrance. Never authorizes a post to IM. */
  appGroupBindingId?: string
  /** Binding generation at admission, used to fence a later cross-Bot return. */
  appGroupGrantVersion?: number
  /** Project conversation's group at admission. Only a verified explicit @ can publish to it. */
  projectMentionGroup?: { bindingId: string; grantVersion: number }
  /** Frozen reply destination of an outstanding group request. Never an execution permit. */
  groupReplySource?: BotMockSource
  /** Host-only lineage for telemetry. Never a delivery or authorization grant. */
  traceChannel?: import("./telemetry").BotTraceAttribution["botChannel"]
  traceSourceTaskId?: string
  /** Local collaboration promoted to an executor. The original sender and return route stay on the task. */
  collaborationExecution?: {
    parentThreadId: string
    title: string
    goal: string
    corrections?: { kind: "group" | "bot"; message: string }[]
    /** Bound by the host on a retry of this same private execution. */
    repair?: { repairs: number; lastRepairFingerprint: string; expectedVersion: number }
  }
} & (
  | { kind: "mock"; bindingId: string; eventId: string }
  | {
      kind: "user"
      /** Owner DM eligible for Bot output at admission. App inputs stay out of the DM outbox. */
      appReplyDm?: { bindingId: string; grantVersion: number }
      /** Host-created Task Detail comment, eligible for a direct Q&A reply. */
      boardComment?: true
      questionOnly?: true
      /** Keep blocked status for a blocked-task Q&A comment instead of resuming execution. */
      keepBlocked?: true
      controlMode?: "takeover"
      /** Verified selection for this parent turn, also retained for transcript rendering. */
      workReference?: import("./work-reference").BotWorkReference
      attachmentLayoutVersion?: 2
      replyTo?: Pick<BotMessageReply, "id" | "ordinal" | "role"> & {
        /** Host-validated quote transferred from another thread; never a local jump target. */
        sourceThreadId?: string
      }
      mentions?: BotMessageMention[]
      /** Display snapshots only. Only the binding-scoped outbox references address a notification. */
      mentionLabels?: string[]
      /** People referenced in a private App message. Never an outbound recipient list. */
      appMemberRefs?: string[]
      /** Exact picker/drop receipts accepted with this request; text alone grants nothing. */
      inputFileIds?: string[]
      /** Visual receipts selected by the desktop user, including documents with embedded images. */
      visualInputFileIds?: string[]
      /** Host receipt from this submission's actual prompt preparation. */
      allowedInputFileIds?: string[]
      imageAdmission?: "pending" | "accepted" | "withdrawn"
      attachmentDelivery?: import("../attachment-delivery").AttachmentDeliveryScope
      attachmentSubmission?: BotAttachmentSubmission
      /** The admitted body exactly matches the compiled attachment layout. */
      attachmentDisplayAdmitted?: true
      attachmentDeliveryConfirmed?: true
      /** Host-only upper bound on the document batches available at resume. */
      documentBatchIds?: string[]
      attachmentTargetTaskId?: string
      attachmentTransport?: "started" | "unknown" | "rejected"
      explicitSkill?: import("./skill-selection").BotSkillSelection
    }
  | { kind: "introduction" }
  | {
      kind: "work"
      attachmentLayoutVersion?: 2
      attachmentDisplayAdmitted?: true
      attachmentParts?: import("../attachment-message-v2").AttachmentPartV2[]
      sourceTaskId: string
      /** The worker owns the actual model request for the desktop skill router's frozen submission. */
      attachmentDelivery?: import("../attachment-delivery").AttachmentDeliveryScope
      attachmentDeliveryConfirmed?: true
      /** Present on new dispatches; their message is the actual Bot-authored instruction. */
      dispatch?: "create" | "follow_up" | "repair"
      /** Host-owned original execution request for a bounded automatic repair. */
      reviewRequestTaskId?: string
      delivery?: import("./work").BotResultDelivery
      inputFileIds?: string[]
      allowedInputFileIds?: string[]
      /** Host-captured source references, scoped to the original conversation. */
      sourceMessageIds?: string[]
      /** New dispatches opt in to original-input delivery. Older tasks keep their original contract. */
      sourceContext?: { version: 1; references: BotMessageReply[]; routingNoteLength?: number; namedSkill?: import("./work").BotNamedSkill }
      projectGroupRequest?: true
      resumedUserInput?: {
        requestId: string
        payload: import("../../main/types").UserInputRequest
        response: import("../../main/types").UserInputResponse
      }
      /** Legacy forwarded turns kept the Bot's brief separate from the user message. */
      instructionSummary?: string
    }
  | {
      /** Host-recorded result of one independent task turn, delivered to this Bot's main chat. */
      kind: "work_result"
      combinedCount?: number
      workId: string
      workTitle: string
      workThreadId: string
      executionTaskId: string
      executionState: BotTaskState
      /** Private verification or committed publication of the same result. */
      review?: { requestTaskId: string; phase: "review" | "confirm" | "publish"; attempt?: number; previewInWork?: true }
    }
  | {
      kind: "bot"
      fromBotId: string
      /** The user reserved acceptance when the caller delegated this assignment. */
      requireUserReview?: true
      /** Exact routine authorized at the direct user turn; never inherited by children. */
      requestedRoutine?: BotScheduleInput
      /** Captured by the host at delivery, never supplied by the receiving model. */
      fromBotName?: string
      rootTaskId: string
      /** Exact caller turn; preserves IM audience across asynchronous handoffs. */
      sourceTaskId?: string
      /** Host-captured return route; a peer cannot choose another private conversation. */
      returnWorkId?: string
      /** Originating desktop project conversation, retained after the parent task is pruned. */
      returnProjectThreadId?: string
      /** Trusted work lineage shared by all async collaborators, separate from the return hop. */
      rootWorkId?: string
      /** Host-owned source turn for this private handoff; never a peer-selected return route. */
      upstreamTaskId?: string
      /** Accepted work input at dispatch, retained when returning this handoff. */
      workReviewScopeId?: string
      depth: number
      expectsReply: boolean
      /** Host-owned feedback delivery, not a model-selected task or user grant. */
      feedbackForTaskId?: string
      feedbackMessageId?: string
      groupId?: string
      /** Declared by the dispatch tool; verified by the host before a successful file reply. */
      outputFiles?: string[]
      /** Host-verified outputs of this exact internal handoff, not model-supplied grants. */
      replyFiles?: BotDeliveredFile[]
      /** Verified declared names for this exact handoff's retained versions. */
      replyOutputBindings?: Record<string, string>
    }
  | {
      kind: "notification"
      notificationKind: "workflow" | "coordinator" | "command" | "reaction"
      /** Workflow continuation inherits the verified launcher's collaboration family. */
      rootTaskId?: string
      /** Host-owned originating turn, used to retain an authenticated IM route or a work receipt. */
      sourceTaskId?: string
      /** Local work command provenance, fixed at admission before command and task receipts can be pruned. */
      commandReviewSource?: { requestTaskId: string; executionTaskId: string; scopeId?: string }
      /** Inherits the host-owned collaboration quota; never an owner permission. */
      rootWorkId?: string
      key: string
      /** Host-recorded command outcome; only a known success can be quiet. Missing means unverified. */
      commandSucceeded?: boolean
      /** Workflow run IDs survive retry; the original instance timestamp fences its receipt. */
      runStartedAt?: string
      groupId?: string
    }
  | {
      kind: "schedule"
      taskWakeup?: BotTaskWakeup & { scheduledAt: string; workId: string }
      scheduleId: string
      groupId?: string
      sourceTaskId?: string
      /** Snapshot of the skill selected when this occurrence was scheduled. */
      explicitSkill?: import("./skill-selection").BotSkillSelection
      delivery?: import("./work").BotResultDelivery
      observation?: import("./schedule-observation").BotScheduledWorkObservation
      fixedReminder?: import("./schedule-observation").BotScheduledFixedReminder
    }
  | { kind: "discussion"; groupId: string; messageId: string; round: number }
  | { kind: "group"; groupId: string; messageId: string
      attachmentLayoutVersion?: 2
      groupInputFiles?: true; allowedInputFileIds?: string[]; attachmentAccessRevoked?: true
      attachmentDisplayAdmitted?: boolean
      /** Host-only upper bound on the document batches available at resume. */
      documentBatchIds?: string[]
      attachmentParts?: import("../attachment-message-v2").AttachmentPartV2[]
      attachmentDelivery?: import("../attachment-delivery").AttachmentDeliveryScope; attachmentDeliveryConfirmed?: true }
)

export function usesBotAttachmentLayout(origin: BotTaskOrigin | undefined): boolean {
  if (origin?.kind === "user") return origin.attachmentLayoutVersion === 2 || Boolean(origin.attachmentSubmission?.parts)
  if (origin?.kind === "group") return origin.attachmentLayoutVersion === 2 || Boolean(origin.attachmentParts)
  return origin?.kind === "work" && (origin.attachmentLayoutVersion === 2 || Boolean(origin.attachmentParts))
}

export function botTaskWorkFamily(task: Pick<BotTask, "workId" | "origin">): string | undefined {
  return (
    task.workId ??
    (task.origin.kind === "bot" || task.origin.kind === "notification"
      ? task.origin.rootWorkId
      : undefined)
  )
}

export function botTaskGroupId(task: Pick<BotTask, "origin">): string | undefined {
  return task.origin.kind === "group" ||
    task.origin.kind === "discussion" ||
    task.origin.kind === "notification" ||
    task.origin.kind === "schedule" ||
    task.origin.kind === "bot"
    ? task.origin.groupId
    : undefined
}

export function botGroupMemberThread(groupId: string, botId: string): string {
  return `group-${groupId}-${botId}`
}

/** Only a turn in the member's shared conversation can be steered by a new room post. */
export function usesBotGroupMemberThread(task: BotTask): boolean {
  const groupId = botTaskGroupId(task)
  return !!groupId && task.threadId === botGroupMemberThread(groupId, task.botId)
}

/** Includes background work that has outlived the task preview window. */
export function isBotGroupMemberThread(threadId: string, groupId: string, botId: string): boolean {
  const member = botGroupMemberThread(groupId, botId)
  return threadId === member || threadId.startsWith(`${member}-work-`)
}

/** App rooms have no private Work audience. Each promoted request keeps its own room-scoped thread. */
export function botGroupTaskThread(task: Pick<BotTask, "id" | "botId" | "origin"> & { threadId?: string }): string | undefined {
  const groupId = botTaskGroupId(task)
  if (!groupId) return
  const member = botGroupMemberThread(groupId, task.botId)
  // A receipt has its own task id. Admission pins it to the verified launcher's thread.
  const receipt = (task.origin.kind === "notification" && task.origin.sourceTaskId) ||
    (task.origin.kind === "bot" && !task.origin.expectsReply && !task.origin.feedbackForTaskId)
  if (receipt && task.threadId && isBotGroupMemberThread(task.threadId, groupId, task.botId)) return task.threadId
  return task.origin.collaborationExecution ? `${member}-work-${task.id}` : member
}

/** A member's group browser has separate pages while files stay in the group workspace. */
export function botGroupBrowserScope(groupId: string, botId: string): string {
  return `group-${groupId}--${botId}`
}

export interface BotGroup {
  deleting?: boolean
  /** Automatic discussion stopped at its budget; a new user instruction can continue. */
  discussionLimit?: { messageId: string }
  id: string
  hostId: string
  name: string
  memberIds: string[]
  version: number
}
export interface BotGroupInput {
  name: string
  memberIds: string[]
}
export interface BotGroupMessage {
  id: string
  ordinal: number
  groupId: string
  authorBotId: string | null
  text: string
  mentions?: BotGroupMention[]
  attachmentLayoutVersion?: 2
  /** Resolved by the host from this group's persisted message, never caller-supplied quote text. */
  replyTo?: { id: string; ordinal: number; authorBotId: string | null; text: string; attachmentLayoutVersion?: 2 }
  createdAt: number
  exchange?: { taskId: string; botId: string }
  files?: BotDeliveredFile[]
  hasInputImages?: true
  /** Display labels only. A local message receipt is still required to load a preview. */
  inputFileNames?: string[]
  /** UTF-16 offsets of generated labels, in card order. Absent on older hosts. */
  inputLabelStarts?: number[]
  inputFileInfoPositions?: number[]
  attachmentDeliveries?: BotAttachmentDelivery[]
  /** A group transcript entry; answers are read from the exact original Runtime receipt. */
  question?: {
    taskId: string
    request: UserInputRequest
    resultId?: string
    result?: { content: string; is_error?: boolean }
    state?: BotTaskState
  }
}
/** UTF-16 ranges in the persisted message; identity never depends on the display label. */
export interface BotGroupMention {
  start: number
  end: number
  botId: string | null
  label: string
}
/** Private identity references never broadcast; legacy Bot identity bytes stay unchanged. */
export type BotMessageMention = Omit<BotGroupMention, "botId"> &
  (
    | { botId: string; kind?: never; groupId?: never }
    | { kind: "group"; groupId: string; groupSource?: "app" | "zhaohu"; botId?: never }
  )
export interface SendBotGroupMessageInput {
  literalAttachments?: true
  attachmentSubmission?: BotAttachmentSubmission
  inputImageIds?: string[]
  groupId: string
  requestId: string
  text: string
  targetBotIds: string[]
  mentions?: BotGroupMention[]
  replyToId?: string
}

export interface BotScheduleInput {
  name: string
  message: string
  frequency: "once" | "daily" | "weekdays" | "weekly" | "interval"
  runAt?: string
  runAtTime?: string
  weekday?: number
  intervalMinutes?: number
  enabled: boolean
}
export interface BotDesktopWorkScheduleBinding {
  projectMainThreadId?: string
  imConversationId?: string
  workId?: string
  operationId: string
}
export interface BotScheduleEditInput {
  projectMainThreadId?: string
  id: string
  version: number
  /** Explicitly change the saved deadline of a fixed reminder or observation. */
  expiresAt?: string
  /** Explicitly edit the target and condition of an existing desktop observation. */
  workMonitor?: Pick<import("./schedule-observation").BotWorkScheduleMonitorInput, "workId" | "mode">
  /** Withdraw the exact occurrence displayed by the desktop card. */
  withdrawTaskId?: string
}
export interface BotTaskWakeup {
  createdBy: "user" | "bot"
  mode: "remind_only" | "check_in"
  kind: "once" | "periodic" | "bot_followup"
  reason?: string
}
export interface BotSchedule extends BotScheduleInput {
  taskWakeup?: BotTaskWakeup
  /** Display-only title of the original work in the Bots schedule list. */
  workTitle?: string
  contextRevision?: number
  /** Host-captured source; cannot be chosen by model or renderer input. */
  sourceTaskId?: string
  audienceKey?: string
  workId?: string
  /** This schedule created the work once and reuses it for every execution. */
  dedicatedWork?: true
  /** A group routine created in the App is bound to its persisted work source. */
  groupWorkSchedule?: true
  explicitSkill?: import("./skill-selection").BotSkillSelection
  /** New skill routines return formal files through their originating Bot. */
  delivery?: import("./work").BotResultDelivery
  /** Execution stays on this exact local work; no channel source is inherited. */
  desktopWork?: true
  workUnavailable?: true
  /** Read-only source work, never an execution destination. */
  workMonitor?: import("./schedule-observation").BotWorkScheduleMonitor
  fixedReminder?: import("./schedule-observation").BotFixedReminder
  id: string
  botId: string
  version: number
  nextRunAt: string | null
  timezone: string
  /** Persisted when a trigger actually enters the queue; not a completion receipt. */
  lastTriggeredAt?: string
  /** Host snapshot only, for an accepted one-shot desktop work occurrence that has not begun. */
  pendingOccurrenceId?: string
}

export interface SendBotMessageInput {
  /** A task the user is discussing in the main conversation. Mutually exclusive with workId. */
  workReference?: import("./work-reference").BotWorkReference
  attachmentSubmission?: BotAttachmentSubmission
  /** Older desktop drafts retained this run ID. Never replay them as new task turns. */
  supplementRunId?: string
  botId: string
  workId?: string
  /** Client-generated identity retained when retrying an unacknowledged submission. */
  requestId: string
  message: string
  replyToId?: string
  /** UTF-16 ranges in message, including any existing transport decorations. */
  mentions?: BotMessageMention[]
  inputFileIds?: string[]
  explicitSkill?: import("./skill-selection").BotSkillSelection
  /** This desktop draft was deliberately sent from the Bot's main chat to the selected work. */
  skillDraftFromMain?: true
  /** Exact main conversation whose explicit skill draft selected this work. */
  skillDraftSourceThreadId?: string
}

/** A bounded reference resolved from this Bot's existing durable private transcript. */
export interface BotMessageReply {
  attachmentLayoutVersion?: 2
  id: string
  ordinal: number
  role: "user" | "assistant"
  text: string
  /** Compact file label; text retains the verified attachment reference for execution. */
  preview?: string
}

/** Display identities used outside the Bot workspace. */
export interface BotWorkspaceCatalog {
  bots: Pick<BotDefinition, "id" | "name" | "color" | "shape">[]
  imConversations: Pick<BotImConversation, "id" | "botId" | "title">[]
}

export interface BotProjectConversation {
  projectId: string
  projectName: string
  spaceId: string
  botId: string
  threadId: string
  groupLabel?: string | null
  groupConnected?: boolean
  activity?: BotConversationActivity
  unread?: boolean
}

export interface BotSnapshot {
  host: BotHostInfo
  revision: number
  bots: BotDefinition[]
  /** Bounded recent tasks with 600-character message previews; full history belongs to the thread store. */
  tasks: BotTask[]
  schedules: BotSchedule[]
  groups: BotGroup[]
  activities: BotConversationActivity[]
  /** Per-Bot aggregate only; individual work activity is returned with its paginated summary. */
  workActivity?: Array<{
    botId: string
    version: number
    updatedAt: number
    preview: string
    unread: boolean
  }>
  /** Conversations with outstanding commands/workflows, including result and process cleanup. */
  backgroundThreads?: string[]
  /** Conversations with outstanding delegated work; does not imply their own turn is busy. */
  collaborationThreads?: string[]
  /** Verified owner DMs linked to exactly one conversation; no account identifiers. */
  personalIm?: Array<{
    botId: string
    connected: boolean
    projectId?: string
    dmGroup?: import("./im-channel").BotDmGroupTarget
    bindingId?: string
    bindingVersion?: number
    publicationMode?: import("./im-channel").BotChannelMode
  }>
  imAttention?: "group" | "dm"
  imConversations?: import("./im-channel").BotImConversation[]
  projectConversations?: BotProjectConversation[]
}

/** The overview has its own read cursor; opening a Bot does not mark its task conversations read. */
export type BotReadKind = BotConversationActivity["kind"] | "work-bot"

/** Bounded list metadata, not a second transcript. Revisions also survive clock changes. */
export interface BotConversationActivity {
  kind: "bot" | "group" | "work" | "im" | "project"
  id: string
  version: number
  updatedAt: number
  preview: string
  unread: boolean
}

export interface BotWorkChange {
  botId: string
  audience: string
  workIds: string[]
  removedIds: string[]
  /** A large transaction invalidates this scope; never silently drops IDs. */
  reset?: true
}

export interface BotChangeEvent {
  /** Present even when empty on scoped hosts; absent on legacy clients. */
  workChanges?: BotWorkChange[]
  /** Group routes available to the project's association picker have changed. */
  featureTargetsChanged?: true
  featureScope?: { botId: string; audience: string; projectId?: string; slug?: string; followId?: string }
  hostId: string
  revision: number
  /** Invalidate only this reaction view; no transcript or emoji payload travels in the event. */
  reactionTarget?: BotReactionTarget
  /** Invalidate this Bot's memory view; never carries private memory content. */
  memoryBotId?: string
  /** The already-persisted assistant reminder has no Agent lifecycle. */
  reminder?: { threadId: string; id: string; content: string; createdAt: number }
}

export interface BotMemory {
  id: string
  name: string
  content: string
  version: string
  /** Legacy entries without a scope remain private. */
  scope?: import("./memory-scope").BotMemoryScope
}

export interface BotBrowserHumanAction {
  action: "back" | "forward" | "reload" | "new" | "close"
  pageId?: string
}

/** true opens the selected saved tab; "list" reads page metadata without viewing a page. */
export type BotBrowserPreviewMode = boolean | "list" | "thumbnail" | "status"

export interface BotBrowserState {
  pages: Array<{
    id: string
    title: string
    url: string
    canGoBack?: boolean
    canGoForward?: boolean
  }>
  pageId: string | null
  generation: number
  control: "bot" | "requesting" | "human" | "other-human"
  image: string | null
  /** Only a confirmed result may switch to metadata polling after a stable frame. */
  delivered?: boolean
  frameRevision?: number
  /** Capture failed for this live target; control and page metadata remain current. */
  captureError?: string
  /** A JavaScript dialog on the selected page currently prevents page capture. */
  dialogPending?: boolean
  /** Present only for this target's user-help lease; never exposed to other Bot scopes. */
  helpInstruction?: string
}

export interface BotFilePage {
  files: WorkspaceFileScanEntry[]
  cursor: string | null
}
/** Same bounded preview protocol as the workbench; paths are relative to host-owned thread identities. */
export interface BotFilePreviewTransport {
  readFilePreview(request: WorkspaceFilePreviewReadRequest): Promise<WorkspaceFilePreviewReadResult>
  openMediaPreview(
    request: WorkspaceFilePreviewOpenMediaRequest
  ): Promise<WorkspaceFilePreviewOpenMediaResult>
  cancelFilePreview(request: WorkspaceFilePreviewCancelRequest): Promise<{ success: boolean }>
  releaseFilePreview(request: WorkspaceFilePreviewReleaseRequest): Promise<{ success: boolean }>
}

export interface WriteBotMemoryInput {
  id?: string
  expectedVersion?: string
  name: string
  content: string
  scope?: import("./memory-scope").BotMemoryScope
}

/** The local implementation uses IPC. A future remote implementation must preserve this contract. */
export type BotGroupHistoryCursor = number | { targetMessageId: string }

export interface BotClient {
  templates?: import("./templates").BotTemplateClient
  im?: BotImClient
  readonly hostId: string
  readonly filePreview: BotFilePreviewTransport
  readonly features?: import("./feature").BotFeatureClient
  readonly works?: BotWorkClient
  readonly projectConfig?: import("./work").BotProjectConfigClient
  readonly board?: import("./work").BotBoardClient
  readonly conversations?: import("./conversation").BotConversationClient
  /** Optional group scope resolves to its shared workspace after validating current membership. */
  listFiles(botId: string, cursor?: string, groupId?: string, workId?: string, projectMainThreadId?: string): Promise<BotFilePage>
  /** User access to a retained group's library does not require an active member. */
  listGroupFiles(groupId: string, cursor?: string): Promise<BotFilePage>
  cancelFileList(cursor: string): Promise<void>
  importFiles(
    botId: string,
    groupId?: string,
    maxFiles?: number,
    workId?: string,
    projectMainThreadId?: string
  ): Promise<string[]>
  attachFiles(
    botId: string,
    maxFiles: number,
    maxChars: number,
    groupId?: string,
    workId?: string,
    projectMainThreadId?: string
  ): Promise<import("../file-attachment").FileAttachment[]>
  /** Dropped file bytes are retained on the owning host; no renderer filesystem path is accepted. */
  attachFileBytes(
    botId: string,
    files: Array<{ fileName: string; bytes: ArrayBuffer }>,
    maxChars: number,
    groupId?: string,
    workId?: string,
    projectMainThreadId?: string
  ): Promise<import("../file-attachment").FileAttachment[]>
  previewDocument?(scope: import("../attachment-preview").BotPreviewScope,
    query: import("../attachment-preview").SentDocumentQuery): Promise<import("../attachment-preview").SentDocument | null>
  previewFigures?(scope: import("../attachment-preview").BotPreviewScope,
    query: import("../attachment-preview").PreviewQuery): Promise<import("../attachment-preview").PreviewFigure[]>
  readGroupMessageImages?(groupId: string, messageId: string): Promise<import("../file-attachment").DraftAttachmentImage[]>
  readAttachmentImages?(
    botId: string, inputId: string, groupId?: string, workId?: string, messageId?: string
  ): Promise<import("../file-attachment").DraftAttachmentImage[]>
  inspectWorkspaceMention?(botId: string, threadId: string, fileId: string, maxChars: number, workId?: string, existingBytes?: number):
    Promise<import("../file-attachment").WorkspaceMentionInspection>
  /** Retain a selected file from the exact local Bot conversation's workspace. */
  attachWorkspaceFile?(
    botId: string, threadId: string, fileId: string, maxChars: number, workId?: string
  ): Promise<import("../file-attachment").FileAttachment>
  /** Accepts a relative file ID or a preview's host path, always confined to this workspace. */
  exportFile(botId: string, fileId: string, groupId?: string, workId?: string, suggestedName?: string, projectMainThreadId?: string): Promise<boolean>
  authorizeDeliveredFile?(source: BotDeliveredFileSource): Promise<{
    filePath: string
    grant: string
    expiresAt?: number
    markdownBasePath?: string
  }>
  exportDeliveredFile?(source: BotDeliveredFileSource): Promise<boolean>
  /** User access to retained group files, including groups with no remaining members. */
  exportGroupFile(groupId: string, fileId: string, suggestedName?: string): Promise<boolean>
  /** Host-owned path used only to resolve retained public Markdown file links. */
  groupFileWorkspace(groupId: string): Promise<string>
  shareFile(
    botId: string,
    fileId: string,
    targetBotId: string,
    groupId?: string,
    workId?: string
  ): Promise<string>
  /** Browser methods accept a Bot ID or a host-validated group, project, IM or work scope. */
  browserPreview(botId: string, pageId?: string, mode?: BotBrowserPreviewMode): Promise<BotBrowserState>
  takeOverBrowser(botId: string, pageId?: string): Promise<void>
  giveBackBrowser(botId: string, expectedGeneration?: number, outcome?: "skipped"): Promise<void>
  navigateBrowser(botId: string, pageId: string, url: string): Promise<void>
  operateBrowser(
    botId: string,
    action: BotBrowserHumanAction,
    expectedGeneration: number
  ): Promise<string | null>
  workspaceCatalog?(): Promise<BotWorkspaceCatalog>
  snapshot(): Promise<BotSnapshot>
  /** Whether any conversation or work has unread activity on this host. */
  hasUnread?(): Promise<boolean>
  exchange(botId: string, taskId: string, groupId?: string, workId?: string, imConversationId?: string, projectMainThreadId?: string): Promise<BotExchange>
  messageOrigins(
    botId: string,
    messageIds: string[],
    groupId?: string,
    workId?: string,
    imConversationId?: string,
    projectMainThreadId?: string
  ): Promise<BotMessageOrigin[]>
  messageReply(botId: string, messageId: string, workId?: string, projectMainThreadId?: string): Promise<BotMessageReply>
  messageReactions(target: BotReactionTarget, messageIds: string[]): Promise<BotMessageReactions>
  setMessageReaction(
    target: BotReactionTarget,
    messageId: string,
    emoji: string,
    present: boolean
  ): Promise<BotMessageReactionUpdate>
  requestReceipts(
    botId: string,
    checks: BotRequestCheck[],
    workId?: string,
    projectMainThreadId?: string
  ): Promise<BotRequestReceipt[]>
  exchangeHistory(
    botId: string,
    taskId: string,
    groupId?: string,
    before?: string,
    workId?: string,
    imConversationId?: string,
    projectMainThreadId?: string
  ): Promise<BotExchangePage>
  markUnread(kind: "bot" | "group", id: string): Promise<void>
  markRead(kind: BotReadKind, id: string, throughVersion: number): Promise<void>
  open(botId: string, workId?: string): Promise<{ threadId: string; threadSummary?: Thread }>
  listMemory(botId: string, groupId?: string, projectMainThreadId?: string): Promise<BotMemory[]>
  writeMemory(botId: string, input: WriteBotMemoryInput, projectMainThreadId?: string): Promise<BotMemory>
  removeMemory(botId: string, id: string, expectedVersion: string, projectMainThreadId?: string): Promise<void>
  shareMemory(
    botId: string,
    id: string,
    expectedVersion: string,
    targetBotId: string
  ): Promise<BotMemory>
  saveSchedule(
    botId: string,
    input: BotScheduleInput,
    existing?: BotScheduleEditInput,
    desktopWork?: BotDesktopWorkScheduleBinding
  ): Promise<BotSchedule>
  removeSchedule(id: string, version: number, projectMainThreadId?: string): Promise<void>
  saveGroup(input: BotGroupInput, existing?: { id: string; version: number }): Promise<BotGroup>
  removeGroup(groupId: string, expectedVersion: number): Promise<void>
  groupMessages(groupId: string, cursor?: BotGroupHistoryCursor): Promise<BotGroupMessage[]>
  sendGroup(input: SendBotGroupMessageInput): Promise<void>
  preflightAttachments(input: BotAttachmentPreflight): Promise<BotAttachmentRecipient[]>
  queryGroupAttachmentSubmission(groupId: string, requestId: string): Promise<"accepted" | "absent">
  retryGroupAttachment(groupId: string, messageId: string, botId: string, attempt: number): Promise<void>
  create(input: CreateBotInput): Promise<BotDefinition>
  update(input: UpdateBotInput): Promise<BotDefinition>
  remove(botId: string, expectedVersion: number): Promise<void>
  send(input: SendBotMessageInput, projectId?: string, projectMainThreadId?: string): Promise<BotTask>
  /** Stops private conversation work from the inbox authority, including unseen accepted requests. */
  stopConversation(botId: string, groupId?: string, workId?: string, scope?: "background"): Promise<void>
  /** Stops this group's work and its peer owners, preserving members' other conversations. */
  stopGroup(groupId: string): Promise<void>
  /** Withdraw only the matching local visual input while the Host still owns it as queued. */
  cancelQueuedImageInput?(botId: string, check: BotRequestCheck, workId?: string, projectMainThreadId?: string): Promise<boolean>
  cancel(taskId: string): Promise<void>
  subscribe(listener: (event: BotChangeEvent) => void): () => void
}

export type BotErrorCode =
  | "INVALID_INPUT"
  | "DM_BINDING_CHANGED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNSUPPORTED_HOST"
  | "STOPPING"

export class BotError extends Error {
  constructor(
    readonly code: BotErrorCode,
    message: string
  ) {
    super(message)
    this.name = "BotError"
  }
}
