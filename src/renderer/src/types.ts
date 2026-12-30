import type { ImageInputLimits } from "../../shared/chat-image-budget"
// Re-export types from electron for use in renderer

import type {
  ForkableCheckpoint as SharedForkableCheckpoint,
  ThreadForkCheckpointForMessageParams as SharedThreadForkCheckpointForMessageParams,
  ThreadForkOverrides as SharedThreadForkOverrides,
  ThreadForkParams as SharedThreadForkParams,
  ThreadForkResponse as SharedThreadForkResponse
} from "../../shared/checkpoint-forkability"
import type { SubagentTranscriptBlobRef } from "../../shared/subagent-transcript-storage"

export type { ForkBoundarySource, ForkUnstableReason } from "../../shared/checkpoint-forkability"

export type { FileAttachment } from "../../shared/file-attachment"

export type ThreadStatus = "idle" | "busy" | "interrupted" | "error"

export interface Thread {
  thread_id: string
  created_at: Date
  updated_at: Date
  metadata?: Record<string, unknown>
  status: ThreadStatus
  thread_values?: Record<string, unknown>
  title?: string
}

export type ThreadForkOverrides = SharedThreadForkOverrides
export type ThreadForkParams = SharedThreadForkParams
export type ThreadForkResponse = SharedThreadForkResponse<Thread>
export type ThreadForkCheckpointForMessageParams = SharedThreadForkCheckpointForMessageParams
export type ForkableCheckpoint = SharedForkableCheckpoint

export type RunStatus = "pending" | "running" | "error" | "success" | "interrupted"

export interface Run {
  run_id: string
  thread_id: string
  assistant_id?: string
  created_at: Date
  updated_at: Date
  status: RunStatus
  metadata?: Record<string, unknown>
}

// Provider configuration
export type ProviderId = "builtin" | "custom"

export interface Provider {
  id: ProviderId
  name: string
  hasAnyModelApiKey: boolean
}

export interface ModelConfig {
  documentTools?: import("../../shared/model-catalog").DocumentTools
  imageInputLimits?: ImageInputLimits
  inputModalities?: ("text" | "image")[]
  inputModalitiesDeclared?: boolean
  id: string
  name: string
  provider: ProviderId
  model: string
  description?: string
  available: boolean
  /** Selection is separate from whether a request can be sent right now. */
  selectable?: boolean
  source: ProviderId
  origin?: "remote" | "fallback" | "local"
  notice?: string
  unavailableReason?: string
  maxTokens?: number
  maxOutputTokens?: number
  /** Routing tier — absent means premium */
  tier?: "premium" | "economy"
}

import type {
  McpConnectorAdvanced,
  McpConnectorConfig,
  McpConnectorUpsert,
  McpImportApplyResult,
  McpImportConfigApplyRequest,
  McpImportConfigRequest,
  McpImportConflictStrategy,
  McpImportPreviewResult,
  Subagent as MainSubagent,
  ScheduledTask,
  ScheduledTaskUpsert,
  ScheduledTaskFrequency,
  ScheduledTaskType,
  HeartbeatConfig,
  PluginMetadata,
  PluginManifest,
  LspConfig,
  LspDiagnostic,
  LspLocation,
  LspHoverResult,
  LspSymbol,
  LspCallHierarchyItem,
  LspCallHierarchyIncomingCall,
  LspCallHierarchyOutgoingCall,
  LspStatus,
  UserInputRequest,
  UserInputResponse,
  UserInputAnswer
} from "../../main/types"
import type {
  AgentAutoCommitMessageStrategy,
  AgentAutoCommitMode,
  AgentAutoCommitResult,
  AgentAutoCommitSettings,
  AgentAutoCommitWorkspaceCard
} from "../../shared/auto-commit-types"
import type {
  ManagedSavedCodeExecTool,
  SavedCodeExecPreviewResult,
  SavedCodeExecToolUpdatePayload
} from "../../main/ipc/code-exec-tools"
import type {
  HarnessEnterpriseProjectDetailInput,
  HarnessEnterpriseProjectDetailItem,
  HarnessEnterpriseProjectDetailResult,
  HarnessDeployUnitSearchInput,
  HarnessDeployUnitSearchItem,
  HarnessDeployUnitSearchResult,
  HarnessEnterpriseProjectSearchInput,
  HarnessEnterpriseProjectSearchItem,
  HarnessEnterpriseProjectSearchResult,
  HarnessPipelineLabelItem,
  HarnessPipelineLabelQueryInput,
  HarnessPipelineLabelQueryResult,
  HarnessPipelineQueryInput,
  HarnessPipelineQueryItem,
  HarnessPipelineQueryResult,
  HarnessArtifact,
  HarnessArtifactStatus,
  HarnessArtifactType,
  HarnessEventStatus,
  HarnessFeatureStatus,
  HarnessHookLogView,
  HarnessNodeStatus,
  HarnessProjectCreateInput,
  HarnessKnowledgePreviewFile,
  HarnessKnowledgePreviewResult,
  HarnessProjectReviewInput,
  HarnessProjectReviewItem,
  HarnessProjectReviewResult,
  HarnessFeatureCreateInput,
  HarnessFeatureCreateResult,
  HarnessFeatureDeployUnitUpdateInput,
  HarnessFeatureDeployUnitBinding,
  HarnessDynamicWorkflowConfig,
  HarnessDynamicWorkflowNode,
  HarnessDynamicWorkflowTemplate,
  HarnessProjectDetailViewModel,
  HarnessProjectListItem,
  HarnessBoardCatalogPageInput,
  HarnessBoardCatalogPageResult,
  HarnessProjectMetadata,
  HarnessProjectMetadataUpdateInput,
  HarnessRunDetailViewModel,
  HarnessDeployUnitMapping,
  HarnessLeanTokenConfig,
  HarnessSkipNodeInput,
  HarnessSkipNodeResult,
  HarnessRunNode,
  HarnessFeatureSummary,
  HarnessSessionBinding,
  HarnessAdapterRegistryItem,
  HarnessBoardCompatibility,
  HarnessStatus,
  HarnessWatchRefChangedEvent,
  HarnessWorkflowNextAction,
  HarnessWorkflow
} from "../../shared/harness-board-types"

/** Live presentation only. The batch receipt still owns the terminal status. */
export type Subagent = MainSubagent & { taskReturned?: boolean }

export type {
  McpConnectorAdvanced,
  McpConnectorConfig,
  McpConnectorUpsert,
  McpImportApplyResult,
  McpImportConfigApplyRequest,
  McpImportConfigRequest,
  McpImportConflictStrategy,
  McpImportPreviewResult,
  ScheduledTask,
  ScheduledTaskUpsert,
  ScheduledTaskFrequency,
  ScheduledTaskType,
  HeartbeatConfig,
  PluginMetadata,
  PluginManifest,
  LspConfig,
  LspDiagnostic,
  LspLocation,
  LspHoverResult,
  LspSymbol,
  LspCallHierarchyItem,
  LspCallHierarchyIncomingCall,
  LspCallHierarchyOutgoingCall,
  LspStatus,
  UserInputRequest,
  UserInputResponse,
  UserInputAnswer,
  AgentAutoCommitMode,
  AgentAutoCommitMessageStrategy,
  AgentAutoCommitSettings,
  AgentAutoCommitWorkspaceCard,
  AgentAutoCommitResult
}

export type { ManagedSavedCodeExecTool, SavedCodeExecPreviewResult, SavedCodeExecToolUpdatePayload }

export type {
  HarnessEnterpriseProjectDetailInput,
  HarnessEnterpriseProjectDetailItem,
  HarnessEnterpriseProjectDetailResult,
  HarnessDeployUnitSearchInput,
  HarnessDeployUnitSearchItem,
  HarnessDeployUnitSearchResult,
  HarnessEnterpriseProjectSearchInput,
  HarnessEnterpriseProjectSearchItem,
  HarnessEnterpriseProjectSearchResult,
  HarnessPipelineLabelItem,
  HarnessPipelineLabelQueryInput,
  HarnessPipelineLabelQueryResult,
  HarnessPipelineQueryInput,
  HarnessPipelineQueryItem,
  HarnessPipelineQueryResult,
  HarnessArtifact,
  HarnessArtifactStatus,
  HarnessArtifactType,
  HarnessEventStatus,
  HarnessFeatureStatus,
  HarnessHookLogView,
  HarnessNodeStatus,
  HarnessProjectCreateInput,
  HarnessKnowledgePreviewFile,
  HarnessKnowledgePreviewResult,
  HarnessProjectReviewInput,
  HarnessProjectReviewItem,
  HarnessProjectReviewResult,
  HarnessFeatureCreateInput,
  HarnessFeatureCreateResult,
  HarnessFeatureDeployUnitUpdateInput,
  HarnessDynamicWorkflowConfig,
  HarnessDynamicWorkflowNode,
  HarnessDynamicWorkflowTemplate,
  HarnessProjectDetailViewModel,
  HarnessProjectListItem,
  HarnessBoardCatalogPageInput,
  HarnessBoardCatalogPageResult,
  HarnessProjectMetadata,
  HarnessProjectMetadataUpdateInput,
  HarnessRunDetailViewModel,
  HarnessFeatureDeployUnitBinding,
  HarnessDeployUnitMapping,
  HarnessLeanTokenConfig,
  HarnessSkipNodeInput,
  HarnessSkipNodeResult,
  HarnessRunNode,
  HarnessFeatureSummary,
  HarnessSessionBinding,
  HarnessAdapterRegistryItem,
  HarnessBoardCompatibility,
  HarnessStatus,
  HarnessWatchRefChangedEvent,
  HarnessWorkflowNextAction,
  HarnessWorkflow
}

export type StreamEvent =
  | { type: "message"; message: Message }
  | { type: "tool_call"; toolCall: ToolCall }
  | { type: "tool_result"; toolResult: ToolResult }
  | { type: "interrupt"; request: HITLRequest }
  | { type: "token"; token: string }
  | { type: "todos"; todos: Todo[] }
  | { type: "workspace"; files: FileInfo[]; path: string }
  | { type: "subagents"; subagents: Subagent[] }
  | { type: "done"; result: unknown }
  | { type: "error"; error: string; message?: string }

export interface Message {
  id: string
  hasChatImages?: true
  attachmentDeliveryStatus?: import("../../shared/attachment-delivery").AttachmentReceiptStatus
  attachmentDelivery?: import("../../shared/attachment-delivery").AttachmentDeliveryScope
  /** Verified display/edit metadata from native history, not execution authority. */
  botHistoryInputOrigin?: import("../../shared/bots/message-reply").BotHistoryInputOrigin
  botHistoryDeliveryScope?: import("../../shared/bots/file-delivery").BotHistoryDeliveryScope
  /** Durable transcript order. Present on messages read from thread_messages pages. */
  ordinal?: number
  /** An exact physical tool result verified by a durable page read. */
  historical_tool_replay_id?: string
  legacy_checkpoint_replay_of?: string
  legacy_checkpoint_replay_end?: string
  legacy_checkpoint_tool_outcomes?: readonly import("../../shared/tool-result-ownership").VerifiedToolOutcome[]
  /** A rendered Goal event occupies the position immediately before its durable anchor. */
  transcript_anchor_message_id?: string
  provider_source_id?: string
  provider_occurrence?: number
  /** Renderer-only provenance for Team worker content; absent for partial fragments. */
  worker_content_source?: "values" | "snapshot"
  /** Complete tool-call list for this worker message, including a deliberate empty list. */
  worker_tool_calls_source?: "snapshot"
  /** This worker identity has appeared in a complete ordered values frame. */
  worker_snapshot_identity?: boolean
  /** Live rows kept on retry until history includes this internal worker prompt. */
  worker_before_continuation?: string
  /** Absolute position in the producer's complete values frame. */
  worker_snapshot_index?: number
  /** The worker identity supplied by the producer, before occurrence inference. */
  worker_provider_identity?: boolean
  /** Recent wire IDs observed for this explicitly identified worker reply. */
  worker_provider_wire_ids?: readonly string[]
  role: "user" | "assistant" | "system" | "tool"
  content: string | ContentBlock[]
  content_preview_notice?: string
  content_priority?: number
  repetition_interrupted?: boolean
  // A bounded in-flight projection keeps the stream responsive while retaining
  // enough identity to reconcile it with a later lossless snapshot.
  content_is_projection?: boolean
  content_full_length?: number
  // Large transcript fields are persisted out-of-line. The renderer keeps the
  // hydrated value for display and the reference for compact subsequent saves.
  content_ref?: SubagentTranscriptBlobRef
  /** Renderer-only acknowledgement/journal metadata for live subagent text. */
  content_persisted_length?: number
  content_pending_delta?: string
  content_stream_delta?: string
  /** Renderer-only full replacement awaiting persistence acknowledgement. */
  content_stream_snapshot?: boolean
  // Internal transcript aliases used to collapse a provisional subagent
  // assistant row into its stable task-completion row across reloads/replays.
  replaced_message_ids?: string[]
  replaced_message_id_prefixes?: string[]
  compatible_replaced_message_id_prefixes?: string[]
  // Persisted on the prompt row so fork filtering can distinguish repeated
  // provider task IDs by their canonical parent assistant invocation.
  subagent_tool_call_id?: string
  subagent_invocation_scope?: string
  subagent_prompt_fingerprint?: string
  subagent_content_fingerprint?: string
  subagent_reasoning_fingerprint?: string
  // Main-process-only startup summaries must never replace their full stored row.
  subagent_startup_projection?: boolean
  subagent_startup_tool_calls_projection?: boolean
  subagent_name?: string
  subagent_description?: string
  subagent_type?: string
  reasoning?: string
  reasoning_is_projection?: boolean
  reasoning_full_length?: number
  reasoning_ref?: SubagentTranscriptBlobRef
  reasoning_persisted_length?: number
  reasoning_pending_delta?: string
  reasoning_stream_delta?: string
  reasoning_stream_snapshot?: boolean
  tool_calls?: ToolCall[]
  tool_calls_ref?: SubagentTranscriptBlobRef
  // For tool messages - links result to its tool call
  tool_call_id?: string
  // For tool messages - the name of the tool
  name?: string
  // For tool messages - provider/tool execution status
  status?: string
  // For tool messages - whether the tool call failed
  is_error?: boolean
  created_at: Date
  start_at?: Date
  end_at?: Date
  goal_id?: string | null
  active_window_id?: string | null
  /** Optional visual context label for auto-generated requirement turns. */
  contextLabel?: "requirement-workbench"
}

/**
 * A user message parked in the per-thread draft queue while a run is active or a
 * tool approval is pending. It carries the fully-composed payload so it can be
 * sent verbatim once the run ends (auto-drain) or steered into the running turn:
 *   - `text`                    the raw user text (what the edit box shows)
 *   - `attachmentModelBlocks`   <attachment>…</attachment> XML appended for the model
 *   - `attachmentDisplayPrefix` "📎 name" lines shown in the user's bubble
 *   - `skillBlock`              trailing slash-command skill block, if any
 *   - `builtinBrowser`          whether the draft should use the built-in browser prompt
 *   - `modelId`                 model selected when the draft was composed
 *   - `handoffRequestedAt`      set once the message has been steered into the
 *                               current run (awaiting injection); cleared on run end
 */
export interface QueuedMessage {
  imageDelivery?: {
    workspacePath: string
    incarnation: string
    source: string
    immediate?: true
    frozen?: { message: string; mode: "normal" | "coordinator" | "workflow"; modelId: string;
      attachmentDelivery?: import("../../shared/attachment-delivery").AttachmentDeliveryScope }
  }
  chatImages?: import("../../shared/file-attachment").SubmittedChatImage[]
  id: string
  text: string
  contextLabel?: "requirement-workbench"
  /** Bot-only durable reference; ordinary thread composition does not use it. */
  botWorkReference?: import("../../shared/bots/work-reference").BotWorkReference
  botReplyTo?: import("../../shared/bots/contracts").BotMessageReply
  /** Legacy queued Bot request identity; new composer drafts do not create this field. */
  botMentions?: import("../../shared/bots/contracts").BotMessageMention[]
  attachmentModelBlocks?: string
  /** Main-issued Bot attachment receipts; kept separately from user-editable text. */
  botInputFileIds?: string[]
  botAttachmentLabels?: Record<string, string>
  attachmentConsent?: import("../../shared/attachment-delivery").AttachmentDeliveryScope
  attachmentInputs?: import("../../shared/ordinary-attachment-delivery").OrdinaryAttachmentInputs
  botAttachmentSubmission?: import("../../shared/bots/contracts").SendBotMessageInput["attachmentSubmission"]
  attachmentDisplayPrefix?: string
  /** Side-conversation references surround the compiled body and do not count as authored input. */
  attachmentSideReferences?: { text: string }[]
  skillBlock?: string
  skillName?: string
  skillDescription?: string
  botExplicitSkill?: import("../../shared/bots/skill-selection").BotSkillSelection
  botSkillTarget?:
    | { kind: "main" }
    | { kind: "work"; workId: string }
    | { kind: "create"; title: string; path: string }
    | { kind: "create"; title: string; projectId: string }
  builtinBrowser?: boolean
  modelId?: string
  /** Explicit link/unlink parks old drafts across remount/restart. */
  parkedForConversationLink?: boolean
  botHandoffTarget?: { botId: string; workId: string; runId?: string }
  handoffRequestedAt?: Date
  created_at: Date
  updated_at: Date
}

export interface GoalEvent {
  event_id: number
  thread_id: string
  goal_id: string | null
  active_window_id?: string | null
  message: string
  created_at: Date | string | number
  /** Durable location of the matching Goal turn (or its first runtime message). */
  transcript_ordinal?: number | null
  transcript_message_id?: string | null
}

export interface GoalSnapshot {
  threadId: string
  goalId: string
  activeWindowId: string
  objective: string
  completionCondition: string
  context: {
    explicitSkill?: { name: string; path: string }
    transportSummary?: string
  }
  status: "active" | "paused" | "complete"
  turnsUsed: number
  maxTurns: number
  lastVerdict: string | null
  lastReason: string | null
  pausedReason: string | null
  consecutiveParseFailures: number
  ledger: {
    progress: string[]
    evidence: string[]
    blockers: string[]
  }
  createdAt: number
  updatedAt: number
}

export interface GoalUiState {
  goal: GoalSnapshot | null
  events: GoalEvent[]
  lastUpdated: Date | null
}

export interface ContentBlock {
  type: "text" | "image" | "tool_use" | "tool_result"
  text?: string
  tool_use_id?: string
  name?: string
  input?: unknown
  content?: string
}

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export type ToolCallStatus =
  | "returned" // Display only while a Multi task awaits its batch receipt.
  | "result_unloaded" // Renderer-only when the result may fall inside a released history page.
  | "queued"
  | "awaiting_approval"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "rejected"

export interface ToolCallState {
  /** Renderer-only live phase, never stored on the raw-ID state. */
  phase?: import("../../shared/tool-phase").ToolPhase
  id: string
  taskParentId?: string
  taskReturned?: boolean
  status: ToolCallStatus
  name?: string
  args?: Record<string, unknown>
  command?: string
  filePath?: string
  reason?: string
  operation?: string
  code?: string
  timeoutMs?: number
  updatedAt: Date
}

export interface ToolResult {
  tool_call_id: string
  content: string | unknown
  is_error?: boolean
}

export interface HITLRequest {
  id: string
  tool_call: ToolCall
  allowed_decisions: HITLDecision["type"][]
  pendingCount?: number
  pendingToolCallIds?: string[]
  allowRuntimeRestoredCheckpointResume?: boolean
  operation?: string
  command?: string
  reason?: string
  suggestedCommitMessage?: string
  suggestedCommitFilePaths?: string[]
  suggestedCommitFileBasePath?: string
  suggestedGitWorktreePath?: string
  commitBindingVersion?: string
  suggestedGitRepositories?: Array<{
    path: string
    displayPath: string
    gitRoot: string
  }>
  suggestedCommitFileSelectionSource?: "pathspec" | "staged"
}

export interface HITLDecision {
  type: "approve" | "reject" | "edit"
  tool_call_id: string
  edited_args?: Record<string, unknown>
  feedback?: string
  allowRuntimeRestoredCheckpointResume?: boolean
}

export interface Todo {
  id: string
  content: string
  status: "pending" | "in_progress" | "completed" | "cancelled"
}

export interface FileInfo {
  path: string
  is_dir?: boolean
  size?: number
  modified_at?: string
}

export interface GrepMatch {
  path: string
  line: number
  text: string
}

export interface SkillMetadata {
  contentOrigin?: "local" | "market" | "builtin"
  id?: string
  name: string
  description: string
  path: string
  source: "user" | "project"
  relativePath?: string
  pluginId?: string
  pluginName?: string
  /** True when the owning plugin exposes board_core/board_config.json. */
  isProjectModePlugin?: boolean
  /** Skill version from SKILL.md frontmatter, defaults to "v1.0.0" */
  version: string
  license?: string | null
  compatibility?: string | null
  metadata?: Record<string, string>
  allowedTools?: string[]
}
export type {
  HookConfig,
  HookEvent,
  HookType,
  PromptHookFallback,
  HookUpsert,
  HookInjectUserContext,
  HookUserContextField
} from "../../main/hooks/types"
export type {
  BuiltinRobotConnectionState,
  BuiltinRobotDiagnostics,
  BuiltinRobotFeatureGrantStatus,
  BuiltinRobotIdentityState,
  BuiltinRobotFeatureBindingStatus,
  BuiltinRobotGrantableFeature,
  BuiltinRobotRemoteAccessOverview,
  BuiltinRobotRouteStatus,
  BuiltinRobotSettings,
  BuiltinRobotStatus,
  BuiltinRobotThreadGrantStatus
} from "../../main/types"
