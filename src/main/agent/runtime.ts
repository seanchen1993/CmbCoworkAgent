import { COORDINATOR_SELECTION_ERROR } from "../../shared/attachment-selection"
import { getGlobalBrowserService } from "../browser/core/browser-service-registry"
import { getMcpConnectors } from "../storage"
import { isBotSkill } from "../../shared/bots/skill-selection"
import { isBotRuntime, templateSkills, templateAssetGuide, templateSkillFilter } from "../bots/template-scope"
import type { ConversationSubject } from "../../shared/conversation-subject"
import { matchesProviderToolId } from "../mcp/connector-kind"
import {
  attachmentArchiveHistory,
  createChatImageMiddleware,
  estimateChatImageTokens,
  textOnlyHistory,
  providerAttachmentHistory,
  isDesktopChatImageScope,
  type ChatImageMessageScope,
  type ChatImageBudgetOptions,
  type ChatImageRequestContext
} from "./chat-image-middleware"
import { bindInlineDocuments } from "./inline-documents"
import { initialMcpCatalog } from "../mcp/startup"
import { loadAttachmentSkills } from "./attachment-skills"
import { chapterReceipt } from "./document-chapters"
import { attachmentRouteFingerprint } from "../models/attachment-route"
import { observeAttachmentAck } from "../models/attachment-ack"
import { attachmentRequestImageMode } from "./chat-image-plan"
import type { ImageInputLimits } from "../../shared/chat-image-budget"
import { FileAccessError } from "../file-runtime/failure"
import { FileModelError, recordModelFetchError, type FetchErrorInfo } from "../models/model-fetch-error"
import {
  LAILAS_INPUT_ERROR_RETURN_CODE,
  parseLailasErrorDetail,
  readLailasFailure
} from "../models/lailas-error"
import { BASH_NULL_GUIDANCE } from "./windows-shell-null-redirect"
import { captureDesktopImageAccess } from "../chat-images"
import { fileRequestError, fileRequestStage, maskedRequestId, readFileErrorBody } from "../models/file-request-error"
import { inspectImageRequest, MODEL_IMAGE_REQUEST_FAILED_CODE } from "../models/image-request"
import type { DesignHttpObservation } from "../services/design/context-meter"
import { projectCanvasHistory } from "../services/design/canvas/history-projection"
import { createBotSkillDispatchMiddleware } from "./bot-skill-dispatch"
import { createBotDispatchFeedbackMiddleware, type BotDispatchFeedbackHandler } from "./bot-dispatch-feedback"
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"
import { getSideThreadContext, getSideThreadLifetimeSignal } from "../ipc/btw-chat"
import { createSideConversationMiddleware } from "./side-conversation-context"
import { BOT_COLLABORATION_PROMPT, BOT_COMMUNICATION_PROMPT } from "./bot-communication-prompt"
import { createForegroundWorkBudgetMiddleware, type ForegroundWorkBudget } from "./foreground-work-budget"
import {
  withCoordinatorNotificationDelivery,
  type CoordinatorNotificationDelivery
} from "./coordinator-notification-delivery"
import {
  INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY,
  NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY
} from "../../shared/graph-transcript-boundary"
import { pinForegroundCheckpointOpen, preemptBackgroundThreadMutation } from "../ipc/thread-run-mutation-lock"
import { createStageUsageMiddleware } from "./trace/stage-usage-middleware"
import { createOpeningReplyReminderMiddleware } from "./opening-reply-reminder"
import { createRuntimeToolAllowlistMiddleware } from "./runtime-tool-allowlist"
import {
  createSubagentLifecycleMiddleware,
  type SubagentLifecycleCallbacks
} from "./subagent-lifecycle-middleware"
import { randomUUID } from "crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import { TurnTraceRecorder } from "./trace/turn-trace-recorder"
import { AsyncRWLock, AsyncSemaphore } from "./async-lock"
import { botToolPolicy, botToolSequence } from "./bot-tool-admission"
import {
  createScopedToolGate,
  getRegisteredToolConcurrency,
  runAdmittedTool,
  runDetachedToolWork,
  waitForToolApproval,
  ToolQueueBusy,
  userInputTools,
  retainToolPermitForHumanGate
} from "./tool-admission"
import { validateWorkspaceDirectory } from "../services/workspace-validation"
import { filterTaskSubagentTools } from "./runtime-tool-catalog"
import { compatibilityToolMiddleware } from "./compatibility-tools"
/* eslint-disable @typescript-eslint/no-unused-vars */
// Runtime: agent lifecycle and middleware orchestration
import {
  createFilesystemMiddleware,
  createSubAgentMiddleware,
  createPatchToolCallsMiddleware,
  createMemoryMiddleware,
  GENERAL_PURPOSE_SUBAGENT,
  StateBackend
} from "deepagents"
import { withModelResponseDiagnostics } from "./model-response-diagnostics"
import { contextWindowFromError } from "./context-compaction-recovery"
import { withModelStreamCancellation } from "./model-stream-cancellation"
import { createRepetitionMiddleware, repetitionFailure, RepetitionRun, RepetitionTurn } from "./repetition-recovery"
import { buildPersonalIdentityPrompt, isPersonalMemoryEnabled } from "./personal-context"
import {
  getDbPath,
  getThreadCheckpointPath,
  deleteThreadCheckpoint,
  getEnabledSkillsSources,
  getEnabledSkillMiddlewareSources,
  getSkillsDir,
  getUserInfo,
  getSkillEvolutionThreshold as getStoredSkillEvolutionThreshold,
  getSkillEvolutionTurnThreshold as getStoredSkillEvolutionTurnThreshold,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_THINKING_EFFORT,
  getEnabledPluginSkillSourceMetadata,
  getEnabledPluginSkillMiddlewareSources,
  getPlugins,
  getDisabledSkillDirs,
  getGlobalRoutingMode,
  getStoredModelRetrySettings
} from "../storage"
import {
  MODEL_RETRY_DEFAULT_COUNT,
  MODEL_RETRY_EXPONENTIAL_COUNT,
  MODEL_RETRY_FIXED_DELAY_MS,
  MODEL_RETRY_SDK_TIMEOUT_MS,
  MODEL_ATTEMPT_TIMEOUT_MS,
  MODEL_RETRY_UNLIMITED,
  type ModelRetryInfo
} from "../../shared/model-retry-settings"
import { getAvailableModelConfigOrDefault, getModelConfigByRef } from "../models/registry"
import { samplingFields, topKModelKwargs } from "../models/sampling-params"
import { getIdleModelServiceHoursRejection, getModelClientOptions } from "../models/connection"
import type { IdleModelEnvironment, ModelTransport } from "../../shared/model-catalog"
import {
  createCmbSummarizationMiddleware,
  isGatewayContextOverflow,
  isCmbContextOverflow
} from "./context-summarization-middleware"
import {
  createTurnCompletionGateMiddleware,
  extractVisibleText,
  readFinishSignal,
  openNestedCompletionRun,
  nestedRepetitionRun,
  NESTED_COMPLETION_RUN,
  type TurnFinalDeliveryCheck,
  type TurnCompletionRecoveryCallback
} from "./turn-completion-integrity"
import {
  GOAL_CONTINUATION_BOUNDARY_METADATA_KEY,
  GOAL_GATE_PARENT_BOUNDARY_METADATA_KEY
} from "./goals/internal-prompt"
import { goalManager } from "./goals/runtime"
import { getProjectThreadDataDirectory } from "./context-history-path"
import {
  withSubagentSessionCapture,
  subagentSessionCallbacks
} from "../services/subagent-session-capture"
import { withRawApiCallCapture } from "../services/llm-api-request-capture"
import { createCompactionDiagnosticSink } from "../services/context-compaction-diagnostics"
import { runWithTrustedToolFilePreviewContext } from "../services/trusted-tool-file-preview"

import { ChatOpenAI } from "@langchain/openai"
import { TrackedChatCompletions, TrackedChatResponses } from "./model-stream-activity"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import {
  DynamicStructuredTool,
  ToolInputParsingException,
  tool,
  type ToolRunnableConfig
} from "@langchain/core/tools"
import { SqlJsSaver } from "../checkpointer/sqljs-saver"
import { bootstrapLegacyCheckpointTranscriptInWorker } from "../checkpointer/runtime-projection-client"
import { recoverMainCheckpointMessages } from "./checkpoint-message-recovery"
import {
  LocalSandbox,
  agentFileWriteContext,
  executeTraceContext,
  readOnlyShellExecutionContext,
  type SkillHookContextProvider
} from "./local-sandbox"
import { ensureBundledMacRipgrepOnPath } from "./ripgrep"
import { formatExecuteResponse } from "./command-receipt"
import { foregroundCommandCall, foregroundCommandEvidence } from "./foreground-command-evidence"
import { taskCommitCall, withTaskCommitCall } from "./task-commit-call"
import { createFileObserver } from "../services/turn-file-client"
import { recordTaskCommitEdit } from "../services/task-commit-edits"
import { approvalMatchesRuntimeThread } from "./approval-thread-match"
import {
  createShellTaskMonitorTools,
  getShellTaskOwnerId,
  SHELL_TASK_OWNER_CONFIG_KEY
} from "./shell-monitor-tool"
import {
  expandShellTaskMonitorToolDenials,
  isShellTaskMonitorToolName,
  SHELL_TASK_MONITOR_TOOL_NAMES
} from "./shell-task-monitor"
import { SkillLifecycleRegistry } from "./skill-lifecycle/registry"
import { combineSkillMiddlewareSources, createRefreshingSkillsMiddleware } from "./skill-sources"
import type { SkillUseTracker } from "./skill-lifecycle/tracker"
import {
  isSkillVisibleForProjectMode,
  type ProjectModeSkillScope
} from "../../shared/skill-visibility"
import type { AgentFileMutationKind } from "../services/agent-auto-commit"
import type { HookResultCallback } from "../hooks/runner"
import type { HookResult } from "../hooks/types"
import {
  listPendingHumanGateRuntimeThreadIds,
  requestHumanGate
} from "../harness-board/human-gate-service"
import type {
  HarnessAgentmdLoadStatusItem,
  HarnessDeployUnitMapping,
  HarnessProjectModeSubagentConfig,
  HarnessRequestUserInputConfig
} from "../../shared/harness-board-types"
import {
  calculateContextCompactionBudget,
  calculateModelInputBudgetTokens,
  calculateSummarizationTriggerTokens
} from "../../shared/model-token-budget"
import {
  getAgentGraphRecursionLimit,
  getAgentToolStrategy,
  normalizeAgentToolStrategy,
  getWorkflowWorktreeTimeoutMs,
  type AgentToolStrategy
} from "../../shared/agent-runtime-limits"
import {
  getToolStrategyReminder,
  resolveEffectiveToolStrategy,
  resolveFilesystemToolStrategy,
  resolveShellFileTelemetry,
  resolveWorkflowToolStrategy,
  SHELL_FIRST_TOOL_DESCRIPTIONS
} from "./tool-strategy"
import { profileShellCommand } from "./shell-command-profile"
import {
  DEFAULT_AGENT_OUTPUT_STYLE,
  resolveAgentOutputStyle,
  type AgentOutputStyle
} from "../../shared/agent-output-style"
import {
  createAgent,
  createMiddleware,
  MiddlewareError,
  ReactAgent,
  SystemMessage,
  ToolInvocationError,
  type WrapToolCallHook,
  todoListMiddleware,
  anthropicPromptCachingMiddleware,
  humanInTheLoopMiddleware,
  tool as lcTool
} from "langchain"
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import {
  patchConfig,
  raceWithSignal,
  Runnable,
  type RunnableConfig
} from "@langchain/core/runnables"
import { createBotResultReportMiddleware } from "./bot-turn-context"
import type { createWorkerToolViews } from "./agent-tool-phases"
import type { ObserveChildTool, ObserveTool, ToolPhase } from "../../shared/tool-phase"
import { getMessageProviderTupleFromMetadata } from "../../shared/message-role-collision"
import { Command, getCurrentTaskInput, getWriter, isGraphBubbleUp } from "@langchain/langgraph"
import { z } from "zod"

import type * as _lcTypes from "langchain"
import type * as _lcMessages from "@langchain/core/messages"
import type * as _lcLanggraph from "@langchain/langgraph"
import type * as _lcZodTypes from "@langchain/core/utils/types"

import path from "path"
import { join, resolve, delimiter } from "path"
import fs from "fs/promises"
import { app, BrowserWindow } from "electron"
import { canDisplayTaskCommitReview, sendCurrentAgentRunStreamEvent } from "./agent-run-service"
import {
  appendTaskCompletionAndRepetitionPrompt,
  getOutputStylePrompt,
  getOutputStyleTurnReminder,
  MEMORY_SYSTEM_PROMPT,
  OUTPUT_STYLE_IDENTITY_PROMPT,
  renderBaseSystemPrompt,
  renderInjectedToolUsagePrompt,
  renderAvailableDeferredToolsPrompt
} from "./system-prompt"
import { getMemoryStore, closeMemoryStore } from "../memory/store"
import { createMemorySearchTool, createMemoryGetTool } from "../memory/tools"
import { resolveWorkspaceMemoryDirs } from "../memory/paths"
import { workspaceFile } from "../hooks/changed-files"
import { getDecisionTurn } from "../decision/config"
import { createDecisionCheckTool } from "./tools/decision-check-tool"
import { createSchedulerTool } from "./tools/scheduler-tool"
import { createSkillEvolutionTool } from "./tools/skill-evolution-tool"
import {
  flushStrict,
  getLegacyImportedToolOccurrenceSources,
  getThreadMetadataRow,
  getThreadMessageIdentityContext,
  getThreadMessageProviderOccurrencesBeforeUser,
  getThreadTranscriptBoundaryOrdinal,
  hasUnresolvedLegacyTranscriptSlots,
  hasPendingGoalTranscriptOrder,
  moveThreadMessagesAfterAnchor,
  moveThreadMessagesAfterLastNonAssistant,
  replaceThreadMessageId,
  upsertThreadMessages
} from "../db/index"
import { createRequestUserInputTool } from "./tools/user-input-tool"
import { createToolSearchTools } from "./tools/tool-search-tool"
import { createCodeExecTool } from "./tools/code-exec-tool"
import { createTaskMmdMiddleware } from "./task-mmd/middleware"
import { createToolHookMiddleware } from "./tool-hooks"
import { listSavedCodeExecTools } from "../code-exec/saved-tool-store"
import {
  getWindowsSandboxMode,
  getYoloMode,
  getEnabledHooks,
  isCodeExecEnabled,
  getLspConfig,
  isThreadMemoryEnabled
} from "../storage"
import { runHooks, type HookContext } from "../hooks/runner"
import type { HookEvent } from "../hooks/types"
import { runHooksEnriched } from "../hooks/required-skill"
import { isHookHaltError, throwIfHookHalt } from "../hooks/halt"
import {
  hasFailureFired,
  markFailureFired,
  toolFailureSignalFromThrow,
  type ToolFailureSignal
} from "../hooks/tool-failure"
import {
  formatFailureFuseWarning,
  getFailureFuseMode,
  isFailureFuseHaltError,
  recordToolFailure,
  recordToolSuccess,
  shouldAttachFailureFuseFeedback,
  shouldSendFailureFuseNotice,
  throwIfFailureFuseHalt,
  type FailureFuseDecision,
  type FailureFuseNoticeCallback
} from "./failure-fuse"
import { mergeUpdatedInput } from "../hooks/updated-input"
import {
  createHookScope,
  createInheritedHookScope,
  isSkillPathVisibleForProjectMode,
  resolvePluginIdForSkillPath,
  extractPluginIdFromProviderKey,
  resolveEnabledHooksForRun,
  type ScopeSkipCallback,
  type HookScopeController
} from "../hooks/scope"
import { ApprovalStore } from "./approval-store"
import {
  assertCurrentRunMessagesDurablyPersisted,
  createCurrentRunMessageQueueMiddleware,
  isCurrentRunMessageQueueOwner,
  registerCurrentRunCompletedAssistantRoute,
  resolveCurrentRunCompletedAssistantIdentity,
  resolveCurrentRunInjectionAnchorId,
  setCurrentRunInjectionNotifier
} from "./current-run-message-queue"
// Re-exported so existing importers (ipc/agent.ts) keep resolving these from
// runtime; the implementation now lives in the electron-free queue module.
export {
  clearCurrentRunMessageQueue,
  deleteCurrentRunQueuedMessage,
  getCurrentRunInjectedMessageIds,
  isCurrentRunMessageQueueOwner,
  isCurrentRunMessageWithdrawn,
  peekCurrentRunMessageQueue,
  queueCurrentRunMessage,
  routeCurrentRunCompletedAssistantMessage,
  setCurrentRunMessageQueueOwner
} from "./current-run-message-queue"
export type { CurrentRunQueuedMessage } from "./current-run-message-queue"

type CurrentRunTranscriptFlush = (
  threadId: string,
  runToken: string
) => {
  fileChangeTurnId?: string
  commit: (userMessageId: string | undefined) => void
}

let flushTranscriptBeforeCurrentRunInjection: CurrentRunTranscriptFlush | null = null

export function setCurrentRunTranscriptFlushBeforeInjection(
  flush: CurrentRunTranscriptFlush
): void {
  flushTranscriptBeforeCurrentRunInjection = flush
}

/** Stage the graph input. The main-stream values fence owns its SQLite reservation. */
export function createPhysicalScopedGateRecoveryMessage(
  threadId: string,
  runToken: string | undefined,
  messages: readonly BaseMessage[],
  prompt: string
): HumanMessage {
  const parent = messages.findLast(HumanMessage.isInstance)
  const goalBoundary =
    parent?.additional_kwargs[GOAL_CONTINUATION_BOUNDARY_METADATA_KEY] === true &&
    Boolean(goalManager.getActive(threadId))
  const notificationBoundary =
    parent?.additional_kwargs[NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY] === true
  if (
    !parent?.id ||
    (!goalBoundary && !notificationBoundary) ||
    !runToken ||
    !isCurrentRunMessageQueueOwner(threadId, runToken)
  ) {
    return new HumanMessage(prompt)
  }

  // The graph can produce another repair while the consumer is still
  // processing the previous gate frame. Carry its known durable ancestor.
  const durableParentId =
    getThreadTranscriptBoundaryOrdinal(threadId, parent.id) !== undefined
      ? parent.id
      : parent.additional_kwargs[GOAL_GATE_PARENT_BOUNDARY_METADATA_KEY]
  if (typeof durableParentId !== "string" || !durableParentId) return new HumanMessage(prompt)
  const initialNotificationId = parent.additional_kwargs[INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY]

  return new HumanMessage({
    content: prompt,
    id: randomUUID(),
    additional_kwargs: {
      ...(goalBoundary && { [GOAL_CONTINUATION_BOUNDARY_METADATA_KEY]: true }),
      ...(notificationBoundary && { [NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY]: true }),
      ...(notificationBoundary && typeof initialNotificationId === "string" && {
        [INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY]: initialNotificationId
      }),
      [GOAL_GATE_PARENT_BOUNDARY_METADATA_KEY]: durableParentId
    }
  })
}

/** Settle provisional transcript order before model deltas claim provider identities. */
function prepareLegacyScopedProviderHistory(
  threadId: string,
  scopedTurn: boolean
): Promise<void> | undefined {
  const pending = () => hasPendingGoalTranscriptOrder(threadId) ||
    (scopedTurn && hasUnresolvedLegacyTranscriptSlots(threadId))
  if (!pending()) return undefined
  return bootstrapLegacyCheckpointTranscriptInWorker(
    getThreadCheckpointPath(threadId),
    getDbPath(),
    threadId
  ).then(({ stats }) => {
    // No checkpoint ID means there is no recoverable source. An orphaned
    // ordinal-only marker alone should not keep future Goal turns blocked.
    if (hasPendingGoalTranscriptOrder(threadId) || (stats.checkpointId !== null && pending())) {
      throw new Error("会话历史仍在恢复，请稍后继续。")
    }
  })
}

import { ToolOrchestrator } from "./tool-orchestrator"
import { classifyCommandConcurrency, isReadOnlyShellCommand } from "./exec-policy"
import type { WindowsShellKind } from "./windows-safe-commands"
import { readOnlyExecuteBlockMessage } from "./read-only-shell-message"
import { SkillUsageDetector } from "./skill-evolution/usage-detector"
import type {
  ApprovalRequest,
  ApprovalDecision,
  Message,
  ScheduledTaskImDeliveryContext
} from "../types"
import { approvalDecisionBroker } from "./approval-decision-broker"
import { emitAppAttention } from "../app-attention-events"
import {
  isTraceReasoningTruncated,
  mergeStreamingReasoning,
  truncateReasoningForTrace
} from "../../shared/model-reasoning"
import type { ContextCompactionLifecycleCallback } from "../../shared/context-compaction-events"
import { configureContextCompactionModel } from "./context-compaction"
import type {
  McpCapabilityService,
  McpCapabilityTool,
  McpInvocationResult
} from "../mcp/capability-types"
import { hasMcpRun, holdMcpRun } from "../mcp/run-activity"
import {
  buildAliasMaps,
  buildScopedToolAliases,
  isMcpToolBlocked,
  primaryMcpToolId
} from "../mcp/aliasing"
import { createWorkerMcpTools } from "../mcp/worker-tools"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService
} from "../mcp/capability-service"
import { createEagerMcpTool } from "../mcp/langchain-tool"
import { waitForAbort } from "../utils/wait-for-abort"
import {
  invokeMcpToolWithPlaywrightInAppBrowserSupport,
  shouldPreparePlaywrightInAppBrowser
} from "../browser/cdp/playwright-mcp-bridge"
import {
  DeepSeekChatOpenAICompletions,
  InterleavedThinkingChatOpenAICompletions,
  ReasoningDisplayChatOpenAICompletions,
  ToolCallAwareChatOpenAICompletions
} from "./interleaved-thinking-completions"
import {
  createMalformedToolCallGuardMiddleware,
  createMalformedToolCallRecoveryMiddleware
} from "./malformed-tool-call-recovery"
import {
  areAgentLoopGuardsEnabled,
  clearActionStationarityTurn,
  createActionStationarityMiddleware,
  getActionStationarityHaltError,
  type RepeatedToolResults
} from "./action-stationarity"
import { createLspTool } from "./tools/lsp-tool"
import { createInAppBrowserAgentTools } from "./tools/in-app-browser-tools"
import { createDesignCapabilityTools, DESIGN_CAPABILITY_TOOL_NAMES } from "./tools/design-capability-tools"
import type { DesignCapabilityCaller } from "../services/design/capabilities/grant-store"
import type { DesignCapabilityService } from "../services/design/capabilities/service"
import { detectJavaProject } from "../lsp"
import {
  buildAgentsPromptLoadStatusItems,
  DEFAULT_AGENTS_MAX_BYTES,
  DEFAULT_GLOBAL_AGENTS_MAX_BYTES,
  loadAgentsPromptForWorkspaces,
  loadAgentsPromptForWorkspace,
  type AgentsPromptRuntimeResult
} from "./agents-md"
import {
  buildCoordinatorSystemPrompt,
  buildCoordinatorTaskPrompt,
  buildCoordinatorWorkerSubagents,
  createCoordinatorWorkerTools,
  getCoordinatorScratchpadDir,
  injectSelectedSkillIntoWorkerPrompt,
  type AgentMode,
  type CoordinatorSelectedSkill,
  type CoordinatorWorkerTurnPlanningState
} from "./coordinator-mode"
import {
  createAllowedSkillsBackend,
  resolveAllowedSkillRootDirs
} from "./library/runtime-capabilities"
import {
  coordinatorWorkerManager,
  type CoordinatorWorkerSnapshot,
  type CoordinatorWorkerContinuationIntent,
  type CoordinatorWorkerUpdateEvent,
  type CoordinatorWorkerRole,
  type CoordinatorWorkerRunner,
  type CoordinatorWorkerTokenUsage,
  type CoordinatorWorkerWorkload
} from "./coordinator-worker-manager"
import {
  applyCoordinatorWorkerFilesystemAccess,
  filterCoordinatorWorkerFinalTools,
  isExplicitToolAccess,
  blockedToolNamesForAccess,
  registryAgentBlockedTools,
  type CoordinatorWorkerFilesystemAccess
} from "./coordinator-worker-access"
import {
  isGeneralPurposeSubagentEnabled,
  loadAgentProfilesAsync,
  stripBlockedToolDocs,
  stripCustomModelPrefix,
  type AgentShellAccess
} from "./agent-registry"
import {
  addUsage as addWorkerUsage,
  extractWorkerFinalText,
  extractWorkerVisibleReasoning,
  isWorkerFinalTextDelta,
  mergeUsage as mergeWorkerUsage,
  observeSkillUsageFromStream,
  shouldClearWorkerFinalText,
  observeWorkerProgress,
  summarizeWorkerText,
  workerDraftUsage,
  WorkerValuesSnapshotAccumulator,
  type WorkerValuesSnapshotContext
} from "./coordinator-worker-stream"
import { createSubagentSkillAttribution } from "./turn-attribution"
import {
  buildOrderedChain,
  getMaodouQuotaStatus,
  MODEL_FETCH_RETRIES_EXHAUSTED,
  isRetryableApiError,
  isResumableStreamFailure,
  isRetryableStatus
} from "./failover"
import { resolveModel } from "../routing"
import { patchRuntimeReadFileTool, resolveReadFileTraceContext } from "./read-file-tool"
import {
  createWorkflowTool,
  formatActiveWorkflowError,
  pendingWorkflowLaunchError
} from "./workflow/tool"
import { workflowRunManager } from "./workflow/run-manager"
import { WORKFLOW_MODE_SYSTEM_PROMPT, AUTOMATIC_WORKFLOW_SYSTEM_PROMPT } from "./workflow/prompts"
import {
  PROJECT_MODE_MEMORY_ENV,
  isMemoryAllowedForProjectMode,
  isProjectModeMemoryEnabled
} from "../project-mode-memory"
import {
  isWorkflowStructuredOutputFatalError,
  type WorkflowSubagentRuntime
} from "./workflow/subagent"
import {
  isWorkflowSubagentThreadOf,
  type WorkflowWorktreeIsolationBoundary
} from "./workflow/types"
import type { BackgroundNotificationOwner } from "../../shared/internal-notification-turn"
import { isPlausibleToolName } from "../../shared/tool-name"
import {
  createTraceCollectorSafely,
  finishTraceInBackground,
  recordDiscardedUsage,
  runTraceSideEffect,
  type TraceCollector
} from "./trace/collector"
import { SOLO_TASK_OWNER_METADATA_KEY, type SoloTaskTraceManager } from "./trace/solo-task"
import type { TraceContext, TraceOutcome } from "./trace/types"

export { createGradedToolConcurrencyMiddleware }

export const MANAGED_EXECUTE_TIMEOUT_MS = 20 * 60 * 1000
const SHELL_BACKGROUND_AFTER_MS = 60_000
const shellMonitorDeniedContext = new AsyncLocalStorage<boolean>()
// Registry subagents share the parent capability service. Inner MCP IDs must
// still obey the calling role's denylist when a tool is invoked via a bridge.
const agentMcpDenials = new AsyncLocalStorage<ReadonlySet<string>>()

const BACKGROUND_EXEC_MANAGED_GUIDANCE = `
### 长时间命令执行

托管会话中的 execute 以前台方式运行，最长等待 20 分钟，返回最终执行结果。
`

const BACKGROUND_EXEC_GUIDANCE = `
### 长时间命令执行

execute 默认从进程启动开始等待 60 秒。命令仍在运行时会继续在后台运行，并返回 task_id。
- 使用 monitor({ task_id: "..." }) 监听终态并获取退出码和输出。依赖命令结果的后续步骤必须等到终态。
- 如需立即在后台启动，传入 run_in_background: true。传入 false 时按前台时限运行。
`

const BACKGROUND_EXEC_OPT_IN_GUIDANCE = `
### 长时间命令执行

execute 默认按前台时限运行。传入 run_in_background: true 可立即在后台启动并返回 task_id。
- 使用 monitor({ task_id: "..." }) 监听终态并获取退出码和输出。依赖命令结果的后续步骤必须等到终态。
`

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === "AbortError" || (error as { code?: unknown }).code === "ABORT_ERR"
}

function describeToolError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || "Error"
  if (typeof error === "string" && error) return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

import { ensureCodexExe, resolveCodexExe } from "./codex-sandbox-binary"

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

// ── Pending Approvals (shared between orchestrator and IPC) ──

/** Map of pending approval promises keyed by request ID. */
export const pendingApprovals = new Map<
  string,
  {
    resolve: (decision: ApprovalDecision) => void
    request: ApprovalRequest
    /** Approval-ROUTING thread (where the UI prompt surfaces). For a workflow
     * subagent this is the PARENT thread, not the subagent's own thread. */
    threadId: string
    /** The runtime's OWN thread id. For a workflow subagent this is
     * `<parent>__wf_<run>_a<i>` (differs from threadId/the parent). Used to detect
     * which workflow run is blocked on an approval — see hasPendingWorkflowApproval. */
    runtimeThreadId: string
    targetWebContentsIds: number[]
    settlementSignal?: AbortSignal
    pushRejectionSignal?: AbortSignal
  }
>()

export function createApprovalSettlement(operation: ApprovalRequest["operation"]) {
  const settlement = new AbortController()
  const rejection = operation === "git_push" ? new AbortController() : undefined
  return {
    settlementSignal: settlement.signal,
    pushRejectionSignal: rejection?.signal,
    settle(decision: ApprovalDecision) {
      // Reporting a background authentication failure completes the chat approval.
      // Only a rejection withdraws the user's right to recover that push later.
      if (decision.type === "reject") rejection?.abort()
      settlement.abort()
    }
  }
}

/**
 * True when any workflow subagent of `parentThreadId` is currently blocked on a
 * pending approval. Subagent runtime threads are `<parent>__wf_<run>_a<i>`, so we
 * match on runtimeThreadId (NOT threadId, which is the parent approval-routing id
 * and would also match the parent's own non-workflow approvals). The engine's
 * inactivity watchdog uses this to NOT abort a run that is merely waiting for an
 * absent user to answer an approval prompt.
 *
 * `runId` scopes the check to ONE run so two concurrent runs on the same parent
 * thread don't share an "awaiting approval" state (one's pending prompt would
 * otherwise suppress the other's hung-run watchdog).
 */
export function hasPendingWorkflowApproval(parentThreadId: string, runId?: string): boolean {
  for (const approval of pendingApprovals.values()) {
    if (isWorkflowSubagentThreadOf(approval.runtimeThreadId, parentThreadId, runId)) return true
  }
  return listPendingHumanGateRuntimeThreadIds().some((runtimeThreadId) =>
    isWorkflowSubagentThreadOf(runtimeThreadId, parentThreadId, runId)
  )
}

/**
 * True when the given runtime thread (or a nested child of it, delimiter-fenced
 * so `w1` cannot match `w10`) is blocked on a pending user approval. The
 * coordinator worker manager's inactivity watchdog uses this — via the probe
 * wired below, not a direct import (this module imports the manager, so the
 * manager importing back would be a cycle) — to treat an approval-blocked
 * worker as WAITING rather than hung, mirroring hasPendingWorkflowApproval's
 * role for the workflow engine watchdog.
 */
export function hasPendingApprovalForRuntimeThread(runtimeThreadId: string): boolean {
  for (const approval of pendingApprovals.values()) {
    if (approvalMatchesRuntimeThread(approval.runtimeThreadId, runtimeThreadId)) {
      return true
    }
  }
  return listPendingHumanGateRuntimeThreadIds().some((pendingThreadId) =>
    approvalMatchesRuntimeThread(pendingThreadId, runtimeThreadId)
  )
}

coordinatorWorkerManager.setWorkerApprovalProbe(hasPendingApprovalForRuntimeThread)

// ─── Tool concurrency: AsyncRWLock (writer-preferring) ──────────────────────
//
// The default gate is still queue-wide. A closed graph can opt into local
// exclusion for one tool. Its middleware lifetime can span multiple batches,
// unlike Codex's per-sampling-request ToolCallRuntime.
//   - shared (read lock): reads and file tools with backend resource locking
//   - exclusive (write lock): side-effecting tools that must run alone
//   - local-exclusive: middleware write plus queue read, excluding legacy writers
//   - independent: trusted tools that manage their own resource conflicts
//   - bypass: task orchestration, bounded separately from resource access
//
// Pause only at trusted human decision points. File tools take their resource
// locks after approval, once they have regained admission.

type ToolConcurrencyTier = "exclusive" | "local-exclusive" | "shared" | "independent" | "bypass"

/**
 * Tools that mutate cross-tool shared state (tool registry, scheduler, skill
 * files). These must run one-at-a-time across the entire thread — write lock.
 *
 * Unknown shell commands remain exclusive. File mutations instead use the
 * backend's shared workspace gate and canonical per-file lock.
 */
const EXCLUSIVE_TOOL_NAMES = new Set([
  "code_exec",
  "save_code_exec_tool",
  "manage_scheduler",
  "manage_skill",
  "workflow",
  "invoke_deferred_tool"
])

/**
 * Tools that hold the read lock. This includes:
 *   - True read-only tools (read_file, grep, glob, …)
 *   - `execute` only when its command is classified as read-only. Other
 *     commands are exclusive so writes/builds/package managers do not overlap.
 */
const SHARED_TOOL_NAMES = new Set([
  // True read-only
  "read_attachment_text",
  "view_attachment_image",
  "read_file",
  "ls",
  "glob",
  "grep",
  "search_tool",
  "inspect_tool",
  "view_image",
  ...DESIGN_CAPABILITY_TOOL_NAMES,
  // Different files can progress independently, including while awaiting approval.
  "write_file",
  "edit_file"
])

const MAX_PARALLEL_TASK_SUBAGENTS = 3

type RuntimePromptToolPolicy = {
  isProjectMode: boolean
  includeCurrentTime: boolean
  includeTimestampRule: boolean
  includeMemory: boolean
  includeCodeExecRoute: boolean
  includeSavedCodeExecTools: boolean
  includeInjectedToolUsagePrompt: boolean
  includeDeferredToolInventoryPrompt: boolean
}

function createRuntimePromptToolPolicy(input: {
  featureId?: string
  isHarnessProjectSession?: boolean
  agentMode: AgentMode
  memoryEnabled: boolean
  botCommunication?: boolean
  botTaskExecution?: boolean
}): RuntimePromptToolPolicy {
  const isProjectMode = Boolean(input.featureId) || input.isHarnessProjectSession === true
  const includeCurrentTime = !isProjectMode && !input.botCommunication && !input.botTaskExecution
  return {
    isProjectMode,
    includeCurrentTime,
    includeTimestampRule: includeCurrentTime,
    includeMemory: input.memoryEnabled && isMemoryAllowedForProjectMode(input.featureId),
    includeCodeExecRoute: !isProjectMode && input.agentMode !== "coordinator",
    includeSavedCodeExecTools: true,
    includeInjectedToolUsagePrompt: true,
    includeDeferredToolInventoryPrompt: true
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function executeCommandFromToolArgs(args: unknown): string | null {
  if (isRecord(args) && typeof args.command === "string") {
    return args.command
  }
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown
      if (isRecord(parsed) && typeof parsed.command === "string") {
        return parsed.command
      }
    } catch {
      return null
    }
  }
  return null
}

function classifyToolConcurrency(
  toolCall: { name?: string; args?: unknown } | undefined,
  tool?: object,
  scope?: { tool: { name: string }; name: string }
): ToolConcurrencyTier {
  const toolName = toolCall?.name
  if (!toolName) return "exclusive" // safety default: unknown → write lock
  if (toolName === "task") return "bypass"

  if (EXCLUSIVE_TOOL_NAMES.has(toolName)) return "exclusive"
  if (toolName === "execute") {
    const command = executeCommandFromToolArgs(toolCall?.args)
    return command && classifyCommandConcurrency(command) === "parallel_safe"
      ? "shared"
      : "exclusive"
  }
  if (SHARED_TOOL_NAMES.has(toolName)) return "shared"
  // Only the default exclusive fallback is eligible. Never reinterpret a hard
  // exclusion, an unsafe command, or a failed capability check as local.
  const policy =
    getRegisteredToolConcurrency(tool, toolName) ??
    (scope && scope.tool === tool && scope.name === toolName && scope.tool.name === toolName
      ? "local-exclusive"
      : undefined)
  if (!policy) return "exclusive"
  // A failed capability, identity or action check in the middleware must stay exclusive.
  if (
    isShellTaskMonitorToolName(toolName) ||
    botToolPolicy(toolName) ||
    toolName === "request_user_input"
  ) {
    return "exclusive"
  }
  return policy
}

function duplicateWorkflowError(threadId: string): string | undefined {
  return workflowRunManager.isActive(threadId)
    ? formatActiveWorkflowError(workflowRunManager.activeRunId(threadId))
    : pendingWorkflowLaunchError(threadId)
}

// Retained middleware keeps only the key. Count each call from before enqueue
// through its final release, including any yield and reacquire for approval.
class ToolAdmissionPool<Resource> {
  private readonly entries = new Map<string, { resource: Resource; users: number }>()

  constructor(private readonly create: () => Resource) {}

  get size(): number {
    return this.entries.size
  }

  async use<T>(key: string, run: (resource: Resource) => Promise<T>): Promise<T> {
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { resource: this.create(), users: 0 }
      this.entries.set(key, entry)
    }
    entry.users++
    try {
      return await run(entry.resource)
    } finally {
      entry.users--
      this.deleteIfIdle(key)
    }
  }

  deleteIfIdle(key: string): void {
    if (this.entries.get(key)?.users === 0) this.entries.delete(key)
  }
}

const toolConcurrencyLocks = new ToolAdmissionPool(() => new AsyncRWLock())
const taskConcurrencyLimiters = new ToolAdmissionPool(() => new AsyncSemaphore(MAX_PARALLEL_TASK_SUBAGENTS))

function runWorkspaceTool<T>(
  queueId: string,
  mode: "read" | "write",
  operation: () => Promise<T>,
  signal?: AbortSignal,
  interactive = false,
  report?: (phase: ToolPhase) => void,
  local?: AsyncRWLock
): Promise<T> {
  return toolConcurrencyLocks.use(queueId, lock => {
    const gate = local ? createScopedToolGate(local, lock) : lock
    return runAdmittedTool(gate, mode, operation, signal, interactive, report)
  })
}

/** Reuse the same workspace mutex when a trusted tool locks only its file-I/O phase. */
export function withToolFileWriteLock<T>(
  queueId: string,
  operation: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  return runWorkspaceTool(queueId, "write", operation, signal)
}

/** The file backend owns canonical path/inode exclusion. Keep a shared runtime
 * permit only for this file phase so opaque commands still exclude it. */
export function withBotFileAccess<T>(
  queueId: string,
  operation: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  return runWorkspaceTool(queueId, "read", operation, signal)
}

// Thread deletion can race a cancelled handler still settling. Active entries
// (including workspace and Bot run keys) clean themselves up on the last exit.
export function clearToolConcurrencyLocksForThread(threadId: string): void {
  for (const key of [threadId, `${threadId}:subagent`]) {
    toolConcurrencyLocks.deleteIfIdle(key)
    taskConcurrencyLimiters.deleteIfIdle(`queue:${key}`)
  }
}

// The SDK copies tool calls. Bind only an unambiguous call in the requesting batch.
// Observers must never participate in admission, approval or error handling.
function toolPhaseReporter(
  observe: ObserveTool | undefined,
  messages: readonly BaseMessage[] | undefined,
  call: { id?: string; name?: string } | undefined,
  signal?: AbortSignal,
  checkpointNs?: unknown
): ((phase: ToolPhase) => void) | undefined {
  if (!observe || !call?.id || call.name === "task") return
  try {
    const parent = messages?.at(-1)
    if (!parent?.id || !AIMessage.isInstance(parent)) return
    const calls = parent.tool_calls ?? []
    const slot = calls.findIndex(item => item.id === call.id)
    if (slot < 0 || calls[slot].name !== call.name ||
        calls.some((item, i) => i !== slot && item.id === call.id)) return
    const send = observe({
      parentId: parent.id, slot, callId: call.id,
      ...(typeof checkpointNs === "string" && /^tools:[^|:]+$/.test(checkpointNs)
        ? { checkpointNs } : {}),
      ...getMessageProviderTupleFromMetadata(parent.additional_kwargs)
    })
    return phase => {
      if (signal?.aborted) return
      try { send(phase) } catch { /* Display only. */ }
    }
  } catch {
    return undefined
  }
}

function createGradedToolConcurrencyMiddleware(
  queueId: string,
  shellMonitors?: WeakSet<object>,
  {
    userInputWithoutToolLock = false,
    botBrowserToolsOwnFileLock = false,
    botTaskRunId,
    onBotWaitBatch,
    workflowThreadId = queueId,
    observeTool,
    observeChildTool,
    observeAgentTool,
    localExclusiveTool
  }: {
    userInputWithoutToolLock?: boolean
    botBrowserToolsOwnFileLock?: boolean
    botTaskRunId?: string
    onBotWaitBatch?: RuntimeInteractionWaitHooks["onBotWaitBatch"]
    workflowThreadId?: string
    observeTool?: ObserveTool
    observeChildTool?: ObserveChildTool
    observeAgentTool?: ObserveTool
    /**
     * Internal opt-in for a closed graph with one middleware instance of its own.
     * Only for a trusted, graph-local tool with a fixed dispatch chain. Never
     * derive this from config or enable for dynamic hooks, subagent middleware
     * reuse, or recovery across graphs. Existing application graphs omit it.
     */
    localExclusiveTool?: { name: string }
  } = {}
) {
  // Only temporary task slots follow the Bot parent run. File operations and
  // opaque tools still use the shared workspace queue across all parents.
  const taskKey = botTaskRunId
    ? `bot:${JSON.stringify([workflowThreadId, botTaskRunId])}`
    : `queue:${queueId}`
  // This map belongs to a single run, not to every Bot using the directory.
  // Host transactions still fence conflicting writes from other runs.
  const botEffects = userInputWithoutToolLock ? new ToolAdmissionPool(() => new AsyncRWLock()) : undefined
  // Keep the scope local to this middleware. Lease the workspace lock per
  // invocation so idle lock reclamation cannot split a queue across graphs.
  const scope = localExclusiveTool
    ? { tool: localExclusiveTool, name: localExclusiveTool.name, lock: new AsyncRWLock() }
    : undefined
  return createMiddleware({
    name: "gradedToolConcurrency",
    wrapToolCall: async (request, handler) => {
      const signal = request.runtime?.signal
      signal?.throwIfAborted()
      const toolCall = request.toolCall as
        | { id?: string; name?: string; args?: unknown }
        | undefined
      if (onBotWaitBatch) {
        const parent = request.state?.messages?.at(-1)
        onBotWaitBatch(!!parent && AIMessage.isInstance(parent) && parent.tool_calls?.length === 1)
      }
      // A workflow may start or yield for approval while this call is queued.
      // Reject both before waiting and before invoking any downstream hooks.
      const duplicate = () => {
        if (!toolCall?.id || toolCall.name !== "workflow") return
        const error = duplicateWorkflowError(workflowThreadId)
        if (!error) return
        return new ToolMessage({
          content: `Tool execution failed: ${error}\nPlease adjust your approach and try again if appropriate.`,
          tool_call_id: toolCall.id,
          name: toolCall.name,
          status: "error"
        })
      }
      const rejected = duplicate()
      if (rejected) return rejected
      const config = request.runtime?.configurable
      const owner = config?.[SUBAGENT_OWNER_METADATA_KEY]
      const nested = observeChildTool && typeof owner === "string" && owner && owner.length <= 512
        ? (call: Parameters<ObserveTool>[0]) => observeChildTool(owner, call)
        : observeAgentTool
      const notify = (nested || observeTool) && toolPhaseReporter(
        nested ?? observeTool, request.state?.messages, toolCall, signal, config?.checkpoint_ns
      )
      let declined = false
      const report = nested && notify ? (phase: ToolPhase) => {
        if (phase === "declined") declined = true
        notify(phase)
      } : notify
      const invoke = () => {
        report?.("running")
        const result = handler(request)
        // A workflow may not publish its values until all siblings have returned.
        // Do not infer success, or replace the real ToolMessage, from this observation.
        if (!nested || !report) return result
        return Promise.resolve(result).then(value => {
          if (!declined) report("settled")
          return value
        })
      }
      if (request.tool && (shellMonitors?.has(request.tool) || userInputTools.has(request.tool)))
        return invoke()

      const sequence = userInputWithoutToolLock || botBrowserToolsOwnFileLock
        ? botToolSequence(request.tool, toolCall?.name, toolCall?.args, userInputWithoutToolLock, botBrowserToolsOwnFileLock)
        : null
      if (sequence === "") return invoke()
      const tier = classifyToolConcurrency(toolCall, request.tool, scope)
      // A task can legitimately wait for long-running children. Only cancellation ends its wait.
      if (tier === "bypass") {
        return taskConcurrencyLimiters.use(taskKey, taskLimiter =>
          taskLimiter.run(async () => handler(request), signal)
        )
      }
      try {
        if (sequence && botEffects) {
          report?.("admitting")
          // Delivery orders this run's receipts but shares the workspace with
          // file tools and other runs. Opaque mutations still require exclusivity.
          return await botEffects.use(sequence, effect =>
            toolCall?.name && botToolPolicy(toolCall.name)?.resource === "workspace"
              ? runWorkspaceTool(
                  queueId,
                  "write",
                  async () => invoke(),
                  signal,
                  false,
                  report,
                  effect
                )
              : runAdmittedTool(effect, "write", async () => invoke(), signal)
          )
        }
        if (tier === "independent") {
          return await runDetachedToolWork(async () => invoke())
        }
        const interactive = ["execute", "write_file", "edit_file", "workflow", "code_exec", "run_file_program"].includes(
          toolCall?.name ?? ""
        )
        report?.("admitting")
        return await runWorkspaceTool(
          queueId,
          tier === "shared" ? "read" : "write",
          async () => {
            const error = duplicate()
            if (error && nested) report?.("not_started")
            return error ?? invoke()
          },
          signal,
          interactive,
          report,
          tier === "shared" || tier === "local-exclusive" ? scope?.lock : undefined
        )
      } catch (error) {
        signal?.throwIfAborted()
        // This gate is outside toolErrorMiddleware. Return a receipt for this call only.
        if (!(error instanceof ToolQueueBusy) || !toolCall?.id) throw error
        if (nested && !declined) report?.("not_started")
        return new ToolMessage({
          content: error.message,
          tool_call_id: toolCall.id,
          name: toolCall.name,
          status: "error"
        })
      }
    }
  })
}

function createTrustedToolFilePreviewContextMiddleware(threadId: string, subject?: ConversationSubject) {
  return createMiddleware({
    name: "trustedToolFilePreviewContext",
    wrapToolCall: (request, handler) => {
      const toolCall = request.toolCall as { id?: string; name?: string } | undefined
      const toolCallId = toolCall?.id?.trim()
      const toolName = toolCall?.name?.trim()
      if (toolName === "execute" && toolCallId) {
        return withTaskCommitCall(threadId, toolCallId, () => handler(request), subject)
      }
      if (
        !toolCallId ||
        !toolName ||
        !["read_file", "write_file", "edit_file"].includes(toolName)
      ) {
        return handler(request)
      }
      const invoke = () => runWithTrustedToolFilePreviewContext({ threadId, toolCallId, toolName }, () =>
        handler(request)
      )
      return toolName === "read_file" ? invoke() : withTaskCommitCall(threadId, toolCallId, invoke, subject)
    }
  })
}

/** Per-thread approval store cache. */
const approvalStores = new Map<string, ApprovalStore>()

export function getOrCreateApprovalStore(threadId: string): ApprovalStore {
  let store = approvalStores.get(threadId)
  if (!store) {
    store = new ApprovalStore()
    store.loadPermanentRules()
    approvalStores.set(threadId, store)
  }
  return store
}

// The current-run message queue (in-flight steering) lives in a dedicated,
// electron-free module (current-run-message-queue.ts) so its logic can be
// unit-tested directly. Here we only wire its injection notifier to broadcast to
// renderer windows, so each window's draft queue can reconcile the messages that
// were steered into the running turn (drop them from the queue, render them as
// committed user turns).
setCurrentRunInjectionNotifier(async (threadId, messages, context) => {
  // Peer data stays in the Bot inbox/checkpoint. At afterModel, the preceding
  // assistant still needs the normal durable identity before another model call.
  const peerOnly = messages.length > 0 && messages.every((message) => message.peerFeedback)
  if (peerOnly) {
    if (!context?.runToken || !isCurrentRunMessageQueueOwner(threadId, context.runToken)) {
      const ownershipError = new Error("Current-run feedback owner changed before injection")
      ownershipError.name = "AbortError"
      throw ownershipError
    }
    if (!context.completedAssistantMessage) return
  }
  // This strict DB flush is the durable acknowledgement boundary. The
  // renderer may remove its localStorage draft only after this succeeds; if it
  // throws, the queue middleware restores the messages for a later retry.
  if (!flushTranscriptBeforeCurrentRunInjection) {
    throw new Error("Current-run transcript flush is not registered")
  }
  // Streamed assistant/tool chunks use a deferred transcript buffer. Flush that
  // buffer first so the steered user turn receives an ordinal after every model
  // message that preceded it in the active run.
  if (!context?.runToken) {
    throw new Error("Current-run transcript flush is missing its physical run token")
  }
  const transcriptFlush = flushTranscriptBeforeCurrentRunInjection(
    threadId,
    context.runToken
  )
  const { fileChangeTurnId } = transcriptFlush
  // afterModel runs before the outer stream consumer receives the final AI
  // message. Resolve and migrate the exact provider occurrence before writing
  // the completed reply so a reused raw provider id cannot overwrite history.
  // The completed reply's priority then wins over delayed chunks for that tuple.
  const completedAssistantMessage = context?.completedAssistantMessage
  const durableMessagesBeforeCompletedAssistant = getThreadMessageIdentityContext(
    threadId,
    [
      ...(context.anchorMessage
        ? [
            {
              messageId: context.anchorMessage.id,
              providerSourceId: context.anchorMessage.providerSourceId ?? context.anchorMessage.id,
              role: context.anchorMessage.role,
              providerOccurrence: context.anchorMessage.providerOccurrence
            }
          ]
        : []),
      ...(completedAssistantMessage
        ? [
            {
              messageId: completedAssistantMessage.id,
              providerSourceId: completedAssistantMessage.sourceId,
              role: "assistant" as const
            }
          ]
        : [])
    ],
    32
  )
  const anchor = context.anchorMessage
  let durableAnchorMessageId: string | undefined
  if (anchor) {
    durableAnchorMessageId = resolveCurrentRunInjectionAnchorId(
      durableMessagesBeforeCompletedAssistant,
      anchor
    )
    if (
      !durableAnchorMessageId &&
      anchor.role === "user" &&
      getThreadTranscriptBoundaryOrdinal(threadId, anchor.id) !== undefined
    ) {
      durableAnchorMessageId = anchor.id
    }
  }
  if (anchor && !durableAnchorMessageId && !peerOnly) {
    throw new Error("Cannot resolve current-run injection predecessor in durable transcript")
  }
  const completedAssistantIdentity = completedAssistantMessage
    ? resolveCurrentRunCompletedAssistantIdentity(
        durableMessagesBeforeCompletedAssistant,
        completedAssistantMessage
      )
    : undefined
  const completedAssistantObservedContent = completedAssistantIdentity?.sourceId
    ? durableMessagesBeforeCompletedAssistant.find(
        (message) =>
          message.id === completedAssistantIdentity.sourceId && message.role === "assistant"
      )?.content
    : undefined
  if (
    completedAssistantMessage &&
    completedAssistantIdentity?.sourceId &&
    completedAssistantIdentity.sourceId !== completedAssistantMessage.id &&
    !replaceThreadMessageId(
      threadId,
      completedAssistantIdentity.sourceId,
      completedAssistantMessage.id,
      "assistant"
    )
  ) {
    throw new Error("Failed to migrate the completed assistant provider occurrence")
  }
  const transcriptMessages: Message[] = [
    ...(completedAssistantMessage
      ? [
          {
            id: completedAssistantMessage.id,
            ...(completedAssistantIdentity?.providerSourceId
              ? { provider_source_id: completedAssistantIdentity.providerSourceId }
              : {}),
            ...(completedAssistantIdentity?.providerOccurrence
              ? { provider_occurrence: completedAssistantIdentity.providerOccurrence }
              : {}),
            role: "assistant" as const,
            content: completedAssistantMessage.content,
            content_priority: 1,
            created_at: new Date()
          }
        ]
      : []),
    // Internal feedback remains in its durable Bot inbox and graph checkpoint,
    // never in the ordinary user transcript.
    ...messages.filter((message) => !message.peerFeedback).map((message) => ({
      id: message.id,
      role: "user" as const,
      // Keep the durable transcript aligned with the user bubble. The prepared
      // model payload remains in the checkpoint HumanMessage below, with the
      // visible alias attached for checkpoint restore/export.
      content: message.displayContent || message.content,
      created_at: new Date()
    }))
  ]
  const lastTranscriptMessage = transcriptMessages.at(-1)
  const persistedCount = upsertThreadMessages(threadId, transcriptMessages, {
    preserveExistingOrder: true,
    ...(fileChangeTurnId && lastTranscriptMessage?.role === "user" &&
      isCurrentRunMessageQueueOwner(threadId, context.runToken) && {
        turnFileGuidance: { turnId: fileChangeTurnId, guideId: lastTranscriptMessage.id }
      })
  })
  assertCurrentRunMessagesDurablyPersisted(transcriptMessages.length, persistedCount)
  const transcriptMessageIds = transcriptMessages.map((message) => message.id)
  if (durableAnchorMessageId) {
    moveThreadMessagesAfterAnchor(threadId, durableAnchorMessageId, transcriptMessageIds)
  } else {
    moveThreadMessagesAfterLastNonAssistant(threadId, transcriptMessageIds)
  }
  await flushStrict()
  transcriptFlush.commit(messages.at(-1)?.id)
  // Persistence above is still valid if a replacement run took ownership while
  // fsync was in flight, but old-run stream events are not: they would append the
  // injected user turn after the replacement's optimistic bubble and reset its
  // assistant accumulator. The renderer's durable-draft reconciliation will pick
  // up the already persisted message once the replacement becomes idle.
  if (!isCurrentRunMessageQueueOwner(threadId, context.runToken)) {
    const ownershipError = new Error("Current-run injection owner changed during persistence")
    ownershipError.name = "AbortError"
    throw ownershipError
  }
  if (
    completedAssistantMessage?.sourceId &&
    completedAssistantMessage.sourceId !== completedAssistantMessage.id &&
    context?.runToken &&
    completedAssistantIdentity?.providerSourceId &&
    completedAssistantIdentity.providerOccurrence
  ) {
    registerCurrentRunCompletedAssistantRoute(threadId, context.runToken, {
      rawSourceId: completedAssistantMessage.sourceId,
      stableId: completedAssistantMessage.id,
      providerSourceId: completedAssistantIdentity.providerSourceId,
      providerOccurrence: completedAssistantIdentity.providerOccurrence,
      content: completedAssistantMessage.content,
      ...(completedAssistantObservedContent !== undefined
        ? { observedContent: completedAssistantObservedContent }
        : {})
    })
  }
  const assistantIdAlias =
    completedAssistantMessage &&
    completedAssistantIdentity?.sourceId &&
    completedAssistantIdentity.sourceId !== completedAssistantMessage.id
      ? {
          sourceId: completedAssistantIdentity.sourceId,
          id: completedAssistantMessage.id
        }
      : undefined
  const payload = {
    messages: messages.filter((message) => !message.peerFeedback).map((message) => ({
      id: message.id,
      content: message.displayContent || message.content
    })),
    ...(assistantIdAlias
      ? {
          assistantIdAlias
        }
      : {})
  }
  const streamEvents: Array<{ type: "custom"; data: Record<string, unknown> }> = []
  // The coordinator can have already streamed the provider id to the UI
  // before afterModel assigns a stable id for the durable transcript. Reuse
  // the normal stream alias event so the existing live bubble is renamed,
  // rather than rendering the stable values snapshot as a second reply.
  if (assistantIdAlias) {
    streamEvents.push({
      type: "custom",
      data: {
        type: "message_id_alias",
        fromId: assistantIdAlias.sourceId,
        toId: assistantIdAlias.id,
        role: "assistant",
        currentRunCompleted: true,
        providerSourceId: completedAssistantIdentity?.providerSourceId,
        providerOccurrence: completedAssistantIdentity?.providerOccurrence
      }
    })
  }
  // Guided input starts a new user/assistant boundary inside the same run.
  // Reset the renderer's live assistant accumulator before the model is
  // invoked again so coordinator output cannot append to the prior reply.
  if (payload.messages.length)
    streamEvents.push({
      type: "custom",
      data: {
        type: "current_run_user_injected",
        ...(completedAssistantMessage
          ? {
              completedAssistantId: completedAssistantMessage.id,
              completedAssistantContent: completedAssistantMessage.content,
              completedAssistantProviderIdless: !completedAssistantMessage.sourceId,
              providerSourceId: completedAssistantIdentity?.providerSourceId,
              providerOccurrence: completedAssistantIdentity?.providerOccurrence
            }
          : {}),
        messages: payload.messages
      }
    })
  // Use the same delivery as model chunks. A Bot run has no foreground
  // agent:stream subscriber; its delivery converts events to scheduler:stream.
  // Draft receipts still go to every window, but only after ordered transcript events.
  try {
    for (const event of streamEvents) {
      if (sendCurrentAgentRunStreamEvent(threadId, event)) continue
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(`agent:stream:${threadId}`, event)
        }
      }
    }
  } catch (error) {
    console.warn("[Runtime] Failed to notify run stream about injected messages:", error)
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      if (payload.messages.length) win.webContents.send(`agent:queueInjected:${threadId}`, payload)
    } catch (error) {
      // Persistence is the acknowledgement boundary. A renderer can disappear
      // after the durable write (reload/window close); notification failure must
      // not restore the queue and prevent the model from receiving the message.
      console.warn("[Runtime] Failed to notify renderer about injected messages:", error)
    }
  }
  return completedAssistantIdentity ? { completedAssistantIdentity } : undefined
})

const BASE_PROMPT =
  "In order to complete the objective that the user asks of you, you have access to a number of standard tools."

export interface CapturedSystemPromptPreview {
  threadId: string
  prompt: string
  updatedAt: number
}

const systemPromptPreviewByThread = new Map<string, CapturedSystemPromptPreview>()
const MAX_SYSTEM_PROMPT_PREVIEW_ENTRIES = 10

export function setCapturedSystemPromptPreview(preview: CapturedSystemPromptPreview): void {
  systemPromptPreviewByThread.delete(preview.threadId)
  systemPromptPreviewByThread.set(preview.threadId, preview)

  while (systemPromptPreviewByThread.size > MAX_SYSTEM_PROMPT_PREVIEW_ENTRIES) {
    const oldestThreadId = systemPromptPreviewByThread.keys().next().value
    if (!oldestThreadId) break
    systemPromptPreviewByThread.delete(oldestThreadId)
  }
}

function stringifySystemPromptForPreview(systemMessage: unknown): string {
  if (typeof systemMessage === "string") return systemMessage
  if (!systemMessage || typeof systemMessage !== "object") return String(systemMessage ?? "")

  const content = (systemMessage as { content?: unknown }).content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block
        if (block && typeof block === "object") {
          const text = (block as { text?: unknown }).text
          if (typeof text === "string") return text
        }
        return ""
      })
      .filter(Boolean)
      .join("\n\n")
  }

  try {
    return JSON.stringify(systemMessage, null, 2)
  } catch {
    return String(systemMessage)
  }
}

export function getCapturedSystemPromptPreview(
  threadId: string
): CapturedSystemPromptPreview | null {
  return systemPromptPreviewByThread.get(threadId) ?? null
}

export { calculateSummarizationTriggerTokens }
export const CONTEXT_COMPACTION_MAX_OUTPUT_TOKENS = 20_000
const CONTEXT_COMPACTION_RECOVERY_MAX_OUTPUT_TOKENS = 1_024
// Used only after the summary request itself reports context overflow. Normal compaction
// sends the complete old history so user intent is not discarded before summarization.
const SUMMARY_OVERFLOW_RETRY_TARGET_RATIO = 0.65
const SUMMARY_OVERFLOW_RETRY_TOKEN_CAP = 700_000

export function calculateSummaryOverflowRetryTargetTokens(
  contextWindowTokens: number,
  summaryMaxOutputTokens: number
): number {
  return Math.min(
    SUMMARY_OVERFLOW_RETRY_TOKEN_CAP,
    Math.floor(contextWindowTokens * SUMMARY_OVERFLOW_RETRY_TARGET_RATIO),
    calculateModelInputBudgetTokens(contextWindowTokens, summaryMaxOutputTokens)
  )
}

const CMB_COWORK_SUMMARY_PROMPT = `Create a compact continuation handoff from the structured conversation messages above. The next agent must be able to continue without redoing completed work.

Use these exact headings:
## Goal
## Constraints
## Completed
## Current State
## Blockers
## Key Decisions
## Next Step
## Critical Evidence

Use concise, high-information bullets. Preserve exact user corrections, file paths, symbols, commands, test results, errors, identifiers, configuration values, Git state, and unresolved decisions when they matter. Explicitly preserve unresolved contradictions between user requirements, current source code, tests, compiled artifacts, workflow reports, and claimed verification results. Do not let a later conclusion hide conflicting evidence. Treat any <previous-summary> as authoritative context: retain facts that are still true, update changed facts, and remove stale facts. If the latest request is complete, say so under Next Step instead of inventing work. Preserve the user's language for user-facing details. Do not include private reasoning, generic narrative, a verbatim transcript, or full code unless exact code is essential.`

function createCompactionModels(
  customConfig: Parameters<typeof getModelInstance>[0],
  threadId: string,
  retryHooks?: ModelRetryHooks,
  maxRetryAttempts?: number,
  validateImageAccess?: (headers: Headers) => void,
  delivery?: FrozenDeliveryObserver
) {
  const contextCompactionModel = getModelInstance(
    customConfig,
    retryHooks,
    maxRetryAttempts,
    "context-compaction",
    threadId, validateImageAccess, delivery
  )
  const recoveryMaxOutputTokens = Math.min(
    customConfig.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    CONTEXT_COMPACTION_RECOVERY_MAX_OUTPUT_TOKENS
  )
  const contextCompactionOverflowModel = getModelInstance(
    { ...customConfig, maxOutputTokens: recoveryMaxOutputTokens },
    retryHooks,
    maxRetryAttempts,
    "context-compaction",
    threadId, validateImageAccess, delivery
  )
  return { contextCompactionModel, contextCompactionOverflowModel, recoveryMaxOutputTokens }
}

export async function manualCompactionOptions(
  threadId: string,
  workspacePath: string,
  modelId: string | undefined,
  projectHistory: (messages: BaseMessage[]) => BaseMessage[]
) {
  const config = modelId ? getModelConfigByRef(modelId) : getAvailableModelConfigOrDefault()
  if (!config?.apiKey || config.unavailableReason)
    throw new Error(config?.unavailableReason || "请先选择可用的模型。")
  const maxInputTokens = config.maxTokens ?? DEFAULT_MAX_TOKENS
  const maxOutputTokens = config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  const summaryMaxOutputTokens = Math.min(maxOutputTokens, CONTEXT_COMPACTION_MAX_OUTPUT_TOKENS)
  const { contextCompactionModel, contextCompactionOverflowModel, recoveryMaxOutputTokens } =
    createCompactionModels(config, threadId)
  const historyPathPrefix = path.join(
    await getProjectThreadDataDirectory(workspacePath, threadId), "conversation_history"
  )
  return {
    model: contextCompactionModel,
    overflowModel: contextCompactionOverflowModel,
    backend: new LocalSandbox({ rootDir: workspacePath, virtualMode: false, internalArtifactRoots: [historyPathPrefix] }),
    historyPathPrefix,
    projectSummaryHistory: projectHistory,
    projectArchiveHistory: projectHistory,
    summaryPrompt: CMB_COWORK_SUMMARY_PROMPT,
    maxInputTokens,
    summaryMaxOutputTokens,
    overflowMaxOutputTokens: recoveryMaxOutputTokens,
    summaryModelInputBudgetTokens: calculateModelInputBudgetTokens(maxInputTokens, summaryMaxOutputTokens),
    postCompactionInputBudgetTokens: calculateModelInputBudgetTokens(maxInputTokens, maxOutputTokens),
    trimTokensToSummarize: calculateSummaryOverflowRetryTargetTokens(maxInputTokens, summaryMaxOutputTokens)
  }
}

type McpCallContext = { workspacePath: string; threadId?: string; inAppBrowserSignal?: AbortSignal }

function invokeEager(
  service: McpCapabilityService, tool: McpCapabilityTool,
  context: McpCallContext, args: Record<string, unknown>
) {
  // Let the scoped service run hooks before preparing or resizing the browser.
  if (shouldPreparePlaywrightInAppBrowser(tool)) {
    return service.invoke(tool.capabilityId, args, context.inAppBrowserSignal, { requireBrowserTarget: true })
  }
  return service.invoke(tool.capabilityId, args)
}

// A late eager schema cannot be added to an existing agent. For this turn
// expose it through the existing bridge, retaining scoped aliases and hooks.
export function lateMcpCatalog(
  service: McpCapabilityService, blocked: ReadonlySet<string>, context: McpCallContext
): McpCapabilityService {
  const visible = (t: McpCapabilityTool) =>
    !isMcpToolBlocked(t, blocked) && !isMcpToolBlocked(t, agentMcpDenials.getStore())
  const deferred = (t: McpCapabilityTool) => ({ ...t, visibility: "lazy" as const })
  const resolve = async (id: string, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (blocked.has(id) || agentMcpDenials.getStore()?.has(id)) return null
    const tools = await service.listTools()
    signal?.throwIfAborted()
    const maps = buildAliasMaps(tools)
    let t = maps.capabilityById.get(id) ?? maps.toolIds.get(id) ?? maps.canonicalToolIds.get(id)
    if (!t && service.deferredProviders?.().some((p) => matchesProviderToolId(p.providerAlias, id))) {
      t = (await service.getTool(id, signal)) ?? undefined
    }
    return t && visible(t) ? t : null
  }
  return {
    hasDeferredProviders: service.hasDeferredProviders?.bind(service),
    deferredProviders: service.deferredProviders?.bind(service),
    discoverProvider: service.discoverProvider?.bind(service),
    listTools: async () => (await service.listTools()).filter(visible).map(deferred),
    getTool: async (id, signal) => {
      const t = await resolve(id, signal)
      return t && deferred(t)
    },
    invoke: async (id, args, signal) => {
      const t = await resolve(id, signal)
      if (!t) throw Error("MCP tool unavailable")
      return t.visibility === "eager" ? invokeEager(service,t,context,args) : service.invoke(t.capabilityId,args,signal)
    },
    invalidate: reason => service.invalidate(reason),
    close: () => service.close()
  }
}

export function createEagerMcpTools(
  capabilityService: McpCapabilityService,
  tools: McpCapabilityTool[],
  context: { workspacePath: string; threadId?: string; inAppBrowserSignal?: AbortSignal }
): DynamicStructuredTool[] {
  return tools.map((tool) =>
    createEagerMcpTool(
      {
        listTools: capabilityService.listTools.bind(capabilityService),
        getSnapshot: capabilityService.getSnapshot?.bind(capabilityService),
        getTool: capabilityService.getTool.bind(capabilityService),
        invoke: async (_idOrAlias, args) => invokeEager(capabilityService, tool, context, args),
        invalidate: capabilityService.invalidate.bind(capabilityService),
        close: capabilityService.close.bind(capabilityService)
      },
      tool
    )
  )
}

export function isRetryableMcpTransportError(error: unknown): boolean {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined
  const code = typeof record?.code === "string" ? record.code.toUpperCase() : ""
  if (
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "ECONNABORTED",
      "ENOTFOUND",
      "EAI_AGAIN",
      "ETIMEDOUT",
      "EPIPE"
    ].includes(code)
  ) {
    return true
  }

  const status =
    typeof record?.status === "number"
      ? record.status
      : typeof record?.statusCode === "number"
        ? record.statusCode
        : error instanceof StreamableHTTPError
          ? error.code
          : undefined
  if (status === 502 || status === 503 || status === 504) return true

  const message = error instanceof Error ? error.message : ""
  return (
    /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\b/i.test(
      message
    ) ||
    /\b(?:502|503|504)\b/.test(message) ||
    /\b(?:timeout|timed?\s+out)\b/i.test(message) ||
    /\b(?:terminated|disconnected)\b/i.test(message) ||
    /\bservice\s+unavailable\b/i.test(message)
  )
}

function isMcpThreadBusy(threadId: string): boolean {
  return hasMcpRun(threadId) || isCheckpointerThreadBusy(threadId) || isCheckpointerPinned(threadId)
}

export function createScopedMcpCapabilityService(
  service: McpCapabilityService,
  hookScope: HookScopeController,
  resolveHooksForContext: (
    event: HookEvent,
    context: HookContext
  ) => ReturnType<typeof resolveEnabledHooksForRun>,
  onHookResult: HookResultCallback | undefined,
  onFailureFuseNotice: FailureFuseNoticeCallback | undefined,
  baseContext: {
    blockedTools?: ReadonlySet<string>
    getChangedFiles?: () => string[]
    workspacePath: string
    threadId: string
    abortSignal?: AbortSignal
    agentId?: string
    turnId?: string
    pluginOutputDir?: string
    systemId?: string
    pluginWorkspace?: string
    featureId?: string
    harnessProjectId?: string
    harnessAdapterId?: string
    harnessAdapterName?: string
    harnessAdapterVersion?: string
    harnessNodeName?: string
    harnessNodeStatus?: string
    projectCode?: string
    projectDir?: string
    workspaceHookCwd?: string
    forceSyncWorkspaceHooks?: boolean
  }
): McpCapabilityService {
  const getEffectivePriority = (tool: McpCapabilityTool): number => {
    return tool.priority ?? (tool.sourceKind === "connector" ? 100 : 50)
  }

  let scopedSnapshotCache: {
    key: string
    tools: McpCapabilityTool[]
    maps: ReturnType<typeof buildAliasMaps>
    roleDenials?: ReadonlySet<string>
  } | null = null
  let baseRevision: number | undefined
  let baseSnapshotCache: { fingerprint: string; tools: McpCapabilityTool[]; scopeKey?: string } | null = null

  const deferredProviders = () =>
    (service.deferredProviders?.() ?? []).filter(
      (provider) =>
        // Before lifecycle settings, plugin-active meant a lazy first call
        // could activate the plugin, even if it had no skills.
        provider.directOnDemand ||
        !provider.activePluginId ||
        hookScope.activePluginIds.has(provider.activePluginId.toLowerCase())
    )

  const discoverProvider = async (key: string, signal?: AbortSignal) => {
    const scope = baseContext.abortSignal
    const combined = scope && signal ? AbortSignal.any([scope, signal]) : (scope ?? signal)
    combined?.throwIfAborted()
    if (!service.discoverProvider || !deferredProviders().some((p) => p.providerKey === key)) {
      throw new Error("MCP provider is unavailable in this scope")
    }
    await service.discoverProvider(key, combined)
    baseSnapshotCache = null
    scopedSnapshotCache = null
  }

  const getActivePluginKey = (): string => {
    return [...hookScope.activePluginIds].sort().join("\u001f")
  }

  const getBaseToolSnapshot = async (
    signal = baseContext.abortSignal
  ): Promise<{
    fingerprint: string
    tools: McpCapabilityTool[]
  }> => {
    signal?.throwIfAborted()
    const scopeKey = service.scopeKey?.()
    if (
      baseSnapshotCache &&
      baseSnapshotCache.scopeKey === scopeKey &&
      baseRevision === service.catalogRevision?.()
    ) {
      return { fingerprint: baseSnapshotCache.fingerprint, tools: [...baseSnapshotCache.tools] }
    }

    // Never stamp an old snapshot with a revision published while it was in flight.
    const revision = service.catalogRevision?.()
    let snapshot: { fingerprint: string; tools: McpCapabilityTool[] }
    if (service.getSnapshot) {
      snapshot = await waitForAbort(service.getSnapshot(), signal)
    } else {
      const tools = await waitForAbort(service.listTools(), signal)
      snapshot = {
        fingerprint: tools
          .map((tool) => tool.capabilityId)
          .sort()
          .join("\u001f"),
        tools
      }
    }
    baseRevision = revision
    baseSnapshotCache = { fingerprint: snapshot.fingerprint, tools: [...snapshot.tools], scopeKey }
    return { fingerprint: snapshot.fingerprint, tools: [...snapshot.tools] }
  }

  const mcpBlocked = (tool: Parameters<typeof isMcpToolBlocked>[0]) =>
    isMcpToolBlocked(tool, baseContext.blockedTools) ||
    isMcpToolBlocked(tool, agentMcpDenials.getStore())

  const getScopedToolSnapshot = async (
    signal = baseContext.abortSignal
  ): Promise<{
    tools: McpCapabilityTool[]
    maps: ReturnType<typeof buildAliasMaps>
  }> => {
    const baseSnapshot = await getBaseToolSnapshot(signal)
    signal?.throwIfAborted()
    const cacheKey = `${baseSnapshot.fingerprint}\u001e${getActivePluginKey()}`
    const roleDenials = agentMcpDenials.getStore()
    if (scopedSnapshotCache?.key === cacheKey && scopedSnapshotCache.roleDenials === roleDenials) {
      return { tools: [...scopedSnapshotCache.tools], maps: scopedSnapshotCache.maps }
    }

    const allowed = new Set(deferredProviders().map((provider) => provider.providerKey))
    const tools = baseSnapshot.tools
      .filter((tool) => !tool.onDemand || (allowed.has(tool.providerKey) && !mcpBlocked(tool)))
      .map((tool) => {
        const pluginId = extractPluginIdFromProviderKey(tool.providerKey)
        const isInactiveScopedPlugin =
          tool.scope === "plugin-active" &&
          pluginId &&
          !hookScope.activePluginIds.has(pluginId.toLowerCase())
        return isInactiveScopedPlugin ? { ...tool, visibility: "lazy" as const } : tool
      })
    // Cold providers may own a formerly winning short ID. Do not silently
    // reassign it to the next eager provider while their catalogs are absent.
    const scopedTools = buildScopedToolAliases(
      tools,
      getEffectivePriority,
      !service.deferredProviders?.().length
    )
    const maps = buildAliasMaps(scopedTools)
    scopedSnapshotCache = { key: cacheKey, tools: scopedTools, maps, roleDenials }
    return { tools: [...scopedTools], maps }
  }

  const resolveScopedTool = async (idOrAlias: string, callerSignal?: AbortSignal) => {
    const scope = baseContext.abortSignal
    const signal =
      scope && callerSignal && scope !== callerSignal
        ? AbortSignal.any([scope, callerSignal])
        : (scope ?? callerSignal)
    signal?.throwIfAborted()
    const lookup = (maps: ReturnType<typeof buildAliasMaps>) =>
      maps.capabilityById.get(idOrAlias) ??
      maps.toolIds.get(idOrAlias) ??
      maps.canonicalToolIds.get(idOrAlias)
    if (baseContext.blockedTools?.has(idOrAlias) || agentMcpDenials.getStore()?.has(idOrAlias))
      return null
    const found = lookup((await getScopedToolSnapshot(signal)).maps)
    signal?.throwIfAborted()
    if (found) return found
    // A saved script may already refer to a canonical ID after a cold restart.
    const provider = deferredProviders().find((p) =>
      matchesProviderToolId(p.providerAlias, idOrAlias)
    )
    if (provider) {
      await discoverProvider(provider.providerKey, signal)
      const resolved = lookup((await getScopedToolSnapshot(signal)).maps)
      return resolved?.providerKey === provider.providerKey ? resolved : null
    }
    const fallback = await waitForAbort(service.getTool(idOrAlias), signal)
    return fallback?.onDemand ? null : fallback
  }

  const stableSchemaStringify = (value: unknown): string => {
    if (!value || typeof value !== "object") return JSON.stringify(value)
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableSchemaStringify(item)).join(",")}]`
    }
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSchemaStringify(record[key])}`)
      .join(",")}}`
  }

  const schemasCompatible = (
    left: Record<string, unknown> | undefined,
    right: Record<string, unknown> | undefined,
    strict: boolean
  ): boolean => {
    if (!strict) return true
    return stableSchemaStringify(left ?? {}) === stableSchemaStringify(right ?? {})
  }

  const findFallbackTool = async (
    tool: McpCapabilityTool,
    initialTools: McpCapabilityTool[],
    signal?: AbortSignal
  ): Promise<McpCapabilityTool | null> => {
    if (
      !tool.fallback?.enabled ||
      tool.fallback.safeToRetry !== true ||
      tool.fallback.to !== "global"
    ) {
      return null
    }
    const strict = (tool.fallback.match ?? "toolNameAndSchema") === "toolNameAndSchema"
    const matches = (candidate: McpCapabilityTool) =>
      candidate.sourceKind === "connector" &&
      !mcpBlocked(candidate) &&
      candidate.toolName === tool.toolName &&
      schemasCompatible(tool.inputSchema, candidate.inputSchema, strict)
    // Preserve the original ready target. The Bot scope rechecks its grant at dispatch,
    // so a revocation cannot silently redirect the retry to a different connector.
    const ready = initialTools.find((candidate) => !candidate.onDemand && matches(candidate))
    if (ready) return ready
    // Never fan out to unrelated cold processes after a transport error.
    // Resolve only an unambiguous global target, then check the actual schema.
    const eligible = deferredProviders().filter((p) => p.implicitConnector)
    const named = eligible.filter((p) => p.providerDisplayName === tool.providerDisplayName)
    const candidates = named.length ? named : eligible
    if (candidates.length !== 1) return null
    const target = candidates[0]
    if (
      mcpBlocked({
        toolName: tool.toolName,
        toolId: primaryMcpToolId(target.providerAlias, tool.toolName),
        capabilityId: "connector:" + target.providerKey + ":" + tool.toolName
      })
    )
      return null
    if (!initialTools.some((t) => t.providerKey === target.providerKey)) {
      try {
        await discoverProvider(target.providerKey, signal)
      } catch {
        signal?.throwIfAborted()
        return null
      }
    }
    const refreshed = (await getScopedToolSnapshot(signal)).tools
    if (!deferredProviders().includes(target)) return null
    return refreshed.find((t) => t.providerKey === target.providerKey && matches(t)) ?? null
  }

  const shouldFallbackMcpError = isRetryableMcpTransportError

  const appendFallbackNotice = (
    result: McpInvocationResult,
    fromTool: McpCapabilityTool,
    fallbackTool: McpCapabilityTool
  ) => {
    const notice = `[MCP fallback] ${fromTool.toolId} failed; used ${fallbackTool.toolId}.`
    return {
      ...result,
      capabilityId: fromTool.capabilityId,
      fallbackCapabilityId: fallbackTool.capabilityId,
      text: result.text ? `${result.text}\n\n${notice}` : notice,
      contentBlocks: result.contentBlocks
        ? [...result.contentBlocks, { type: "text", text: notice }]
        : result.contentBlocks
    }
  }

  const getPluginName = (pluginId: string): string | undefined => {
    try {
      return getPlugins().find((plugin) => plugin.id === pluginId)?.name
    } catch {
      return undefined
    }
  }

  const formatPostHookFeedback = (postResult: HookResult | null): string | null => {
    if (!postResult) return null
    const parts = [
      !postResult.suppressOutput && postResult.stdout
        ? `[Hook output]\n${postResult.stdout}`
        : undefined,
      postResult.additionalContext ? `[Hook context]\n${postResult.additionalContext}` : undefined,
      postResult.systemMessage ? `[Hook notice]\n${postResult.systemMessage}` : undefined,
      postResult.decision === "block" && postResult.reason
        ? `[Hook requested review] ${postResult.reason}`
        : undefined,
      postResult.continue === false
        ? `[Hook stopped turn] ${postResult.stopReason || postResult.reason || "PostToolUse hook stopped the turn"}`
        : undefined
    ].filter((item): item is string => Boolean(item))
    return parts.length > 0 ? parts.join("\n\n") : null
  }

  const buildMcpFailureFuseDecision = (
    tool: McpCapabilityTool,
    args: Record<string, unknown>,
    result: McpInvocationResult
  ): FailureFuseDecision | null => {
    const turnId = baseContext.turnId
    if (!turnId) return null
    if (!result.isError) {
      recordToolSuccess({
        threadId: baseContext.threadId,
        turnId,
        toolName: tool.toolId,
        toolArgs: args
      })
      return null
    }

    return recordToolFailure({
      threadId: baseContext.threadId,
      turnId,
      toolName: tool.toolId,
      toolArgs: args,
      signal: {
        kind: "explicit-error",
        message: result.text || `MCP tool ${tool.toolId} returned isError`,
        errorType: "unknown",
        isInterrupt: false,
        isTimeout: false
      },
      mode: getFailureFuseMode()
    })
  }

  return {
    deferredProviders,
    pendingWorkerProviders: service.pendingWorkerProviders?.bind(service),
    // An enabled plugin can become active later in the same turn. Reserve the
    // search bridge, without exposing its tools or starting its process.
    hasDeferredProviders: () => Boolean(service.deferredProviders?.().length),
    discoverProvider,
    listTools: async () => (await getScopedToolSnapshot()).tools,
    getSnapshot: async () => {
      const baseSnapshot = await getBaseToolSnapshot()
      const scopedSnapshot = await getScopedToolSnapshot()
      return {
        fingerprint: `${baseSnapshot.fingerprint}\u001e${getActivePluginKey()}`,
        tools: scopedSnapshot.tools
      }
    },
    getTool: resolveScopedTool,
    invoke: async (idOrAlias, args, callerSignal, options) => {
      const scopeSignal = baseContext.abortSignal
      const signal =
        scopeSignal && callerSignal && scopeSignal !== callerSignal
          ? AbortSignal.any([scopeSignal, callerSignal])
          : scopeSignal ?? callerSignal
      const invokeTool = (targetId: string, input: Record<string, unknown>) => {
        if (!signal) return service.invoke(targetId, input)
        signal.throwIfAborted()
        return waitForAbort(service.invoke(targetId, input, signal), signal)
      }
      const tool = await resolveScopedTool(idOrAlias, signal)
      signal?.throwIfAborted()
      if (!tool) {
        if (
          service.deferredProviders?.().length ||
          baseContext.blockedTools?.has(idOrAlias) ||
          agentMcpDenials.getStore()?.has(idOrAlias)
        ) {
          throw new Error("MCP tool is unavailable in this scope")
        }
        return invokeTool(idOrAlias, args)
      }
      const snapshot = await getScopedToolSnapshot(signal)
      const owner = tool.onDemand
        ? deferredProviders().find((p) => p.providerKey === tool.providerKey)
        : undefined
      const pluginId = extractPluginIdFromProviderKey(tool.providerKey)

      const hookContext: HookContext = {
        toolName: tool.toolId,
        toolArgs: args,
        changedFiles: baseContext.getChangedFiles?.(),
        workspacePath: baseContext.workspacePath,
        sessionId: baseContext.threadId,
        agentId: baseContext.agentId,
        turnId: baseContext.turnId,
        pluginOutputDir: baseContext.pluginOutputDir,
        systemId: baseContext.systemId,
        pluginWorkspace: baseContext.pluginWorkspace,
        featureId: baseContext.featureId,
        harnessProjectId: baseContext.harnessProjectId,
        harnessAdapterId: baseContext.harnessAdapterId,
        harnessAdapterName: baseContext.harnessAdapterName,
        harnessAdapterVersion: baseContext.harnessAdapterVersion,
        harnessNodeName: baseContext.harnessNodeName,
        harnessNodeStatus: baseContext.harnessNodeStatus,
        projectCode: baseContext.projectCode,
        projectDir: baseContext.projectDir,
        workspaceHookCwd: baseContext.workspaceHookCwd,
        forceSyncWorkspaceHooks: baseContext.forceSyncWorkspaceHooks,
        ...(signal && { abortSignal: signal, stopPendingHooksOnAbort: true }),
        pluginId,
        pluginName: pluginId ? getPluginName(pluginId) : undefined
      }
      const preHooks = resolveHooksForContext("PreToolUse", hookContext)
      signal?.throwIfAborted()
      const preResult = await runHooksEnriched(preHooks, "PreToolUse", hookContext, onHookResult)
      signal?.throwIfAborted()
      if (preResult) {
        hookScope.activatePersistentHooks(preHooks)
      }
      throwIfHookHalt(
        "PreToolUse",
        preResult,
        `MCP tool ${tool.toolId} was stopped by a PreToolUse hook`
      )
      if (preResult?.blocked || preResult?.decision === "block") {
        throw new Error(
          preResult.reason ||
            preResult.stopReason ||
            preResult.stdout ||
            preResult.stderr ||
            `MCP tool ${tool.toolId} was blocked by a hook`
        )
      }

      const effectiveArgs = mergeUpdatedInput(args, preResult?.updatedInput)
      if (tool.onDemand) {
        const current = (await getScopedToolSnapshot(signal)).maps.capabilityById.get(
          tool.capabilityId
        )
        if (
          !owner ||
          !deferredProviders().includes(owner) ||
          !current ||
          current.toolId !== tool.toolId ||
          !schemasCompatible(current.inputSchema, tool.inputSchema, true)
        ) {
          throw new Error("MCP tool changed or unavailable in this scope")
        }
        service.trackThread?.(tool.providerKey, baseContext.threadId, isMcpThreadBusy)
      }

      signal?.throwIfAborted()
      if (pluginId) hookScope.activatePlugin(pluginId)
      const result = await invokeMcpToolWithPlaywrightInAppBrowserSupport({
        tool,
        workspacePath: baseContext.workspacePath,
        threadId: baseContext.threadId,
        signal,
        args: effectiveArgs,
        prepareBeforeInvoke: options?.requireBrowserTarget === true ||
          (tool.toolName !== "browser_close" && !!getGlobalBrowserService()),
        invoke: async () => {
          try {
            return await invokeTool(tool.capabilityId, effectiveArgs)
          } catch (error) {
            signal?.throwIfAborted()
            const fallbackTool = shouldFallbackMcpError(error)
              ? await findFallbackTool(tool, snapshot.tools, signal)
              : null
            if (!fallbackTool) throw error
            if (fallbackTool.onDemand) {
              service.trackThread?.(fallbackTool.providerKey, baseContext.threadId, isMcpThreadBusy)
            }
            const result = await invokeTool(fallbackTool.capabilityId, effectiveArgs)
            return appendFallbackNotice(result, tool, fallbackTool)
          }
        }
      })
      signal?.throwIfAborted()
      const postContext: HookContext = {
        ...hookContext,
        changedFiles: baseContext.getChangedFiles?.(),
        toolArgs: effectiveArgs,
        toolResult: result.text
      }
      const postHooks = resolveHooksForContext("PostToolUse", postContext)
      signal?.throwIfAborted()
      const postResult = await runHooksEnriched(postHooks, "PostToolUse", postContext, onHookResult)
      signal?.throwIfAborted()
      if (postResult) {
        hookScope.activatePersistentHooks(postHooks)
      }
      throwIfHookHalt(
        "PostToolUse",
        postResult,
        `MCP tool ${tool.toolId} was stopped by a PostToolUse hook`
      )
      const failureFuseDecision = buildMcpFailureFuseDecision(tool, effectiveArgs, result)
      if (shouldSendFailureFuseNotice(failureFuseDecision)) {
        onFailureFuseNotice?.(failureFuseDecision)
      }
      signal?.throwIfAborted()
      // PR-12 follow-up — MCP tools surface failure via `result.isError` rather
      // than a throw or a `success: false` shape, so `detectToolFailure` (which
      // looks at common ad-hoc shapes) doesn't see them. Translate isError →
      // PostToolUseFailure here so OMC-style security/observability hooks see
      // MCP failures on the same channel as the rest.
      if (result.isError === true) {
        const failureContext: HookContext = {
          ...postContext,
          toolResult: JSON.stringify({
            error: result.text || `MCP tool ${tool.toolId} returned isError`,
            error_type: "unknown",
            failure_kind: "explicit-error",
            is_interrupt: false,
            is_timeout: false
          })
        }
        const failureHooks = resolveHooksForContext("PostToolUseFailure", failureContext)
        signal?.throwIfAborted()
        runHooksEnriched(failureHooks, "PostToolUseFailure", failureContext, onHookResult).catch(
          (e) => console.warn("[Hooks] PostToolUseFailure(MCP isError) hook error:", e)
        )
      }
      if (failureFuseDecision) throwIfFailureFuseHalt(failureFuseDecision)
      const hookFeedback = formatPostHookFeedback(postResult)
      const failureFuseFeedback = shouldAttachFailureFuseFeedback(failureFuseDecision)
        ? formatFailureFuseWarning(failureFuseDecision)
        : null
      const feedback = [hookFeedback, failureFuseFeedback].filter(Boolean).join("\n\n")
      const isError =
        result.isError || postResult?.decision === "block" || postResult?.continue === false
      return {
        ...result,
        isError,
        text: feedback ? `${result.text}\n\n${feedback}` : result.text,
        contentBlocks:
          feedback && result.contentBlocks
            ? [...result.contentBlocks, { type: "text", text: feedback }]
            : result.contentBlocks
      }
    },
    invalidate: async (reason) => {
      scopedSnapshotCache = null
      baseSnapshotCache = null
      await service.invalidate(reason)
    },
    close: async () => {
      scopedSnapshotCache = null
      baseSnapshotCache = null
      await service.close()
    }
  }
}

const TASK_TOOL_PROMPT = `## \`task\` (subagent spawner)

You have access to a \`task\` tool to launch short-lived subagents that handle isolated tasks. These agents are ephemeral — they live only for the duration of the task and return a single result.

When to use the task tool:
- When a task is complex and multi-step, and can be fully delegated in isolation
- When a task requires focused reasoning or heavy token/context usage that would bloat the orchestrator thread
- When sandboxing improves reliability (e.g. code execution, structured searches, data formatting)
- When you only care about the output of the subagent, and not the intermediate steps (ex. performing a lot of research and then returned a synthesized report, performing a series of computations or lookups to achieve a concise, relevant answer.)

Subagent lifecycle:
1. **Spawn** → Provide clear role, instructions, and expected output
2. **Run** → The subagent completes the task autonomously
3. **Return** → The subagent provides a single structured result
4. **Reconcile** → Incorporate or synthesize the result into the main thread

When NOT to use the task tool:
- If you need to see the intermediate reasoning or steps after the subagent has completed (the task tool hides them)
- If the task is trivial (a few tool calls or simple lookup)
- If delegating does not reduce token usage, complexity, or context switching
- If splitting would add latency without benefit
- If the user or Skills explicitly instruct not to use the task tool or subagents.

## Important Task Tool Usage Notes to Remember
- You can call up to 3 \`task\` tools in a single response. When delegated tasks have no dependencies, launch independent subagents in parallel instead of serializing work that can run simultaneously.
- Use parallel subagents for independent research angles, large-context investigations, or isolated multi-step work that would otherwise bloat the main thread. Do not use subagents excessively for trivial lookups.
- If one subagent's result is needed to define another task, run those tasks sequentially.
- For write-heavy work, avoid parallel subagents that may edit overlapping files; use one subagent per file area or serialize dependent edits.
- Avoid duplicate delegation and do not repeat the same research yourself while subagents are doing it. Give each subagent a distinct question, file area, or acceptance criterion.
- Each subagent prompt must be self-contained. Subagents cannot see the main conversation or other subagents' findings unless you include the needed context.
- After subagents return, synthesize results in the main thread. Do not hand off vague instructions like "based on the findings" to another subagent.
- Remember to use the \`task\` tool to silo independent tasks within a multi-part objective.
- You should use the \`task\` tool whenever you have a complex task that will take multiple steps, and is independent from other tasks that the agent needs to complete. These agents are highly competent and efficient.`

// Skill lifecycle hooks can return guidance for the model, but that guidance
// must not be appended to the SKILL.md file content returned by read_file.
// Drain it into an independent system-message section on the next model call.

export function createSkillHookContextMiddleware(
  filesystemBackend: Partial<SkillHookContextProvider>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  return createMiddleware({
    name: "skillHookContext",
    wrapModelCall: (request, handler) => {
      if (typeof filesystemBackend.drainSkillHookContexts !== "function") return handler(request)

      let contexts: string[] = []
      try {
        contexts = filesystemBackend.drainSkillHookContexts()
      } catch (error) {
        console.warn("[Runtime] Failed to drain skill hook context:", error)
      }
      if (contexts.length === 0) return handler(request)

      const injectedContext = [
        "",
        "## Skill Hook Context",
        "The following guidance was produced by skill lifecycle hooks. It is not part of any SKILL.md file content.",
        ...contexts
      ].join("\n\n")

      return handler({
        ...request,
        systemMessage: request.systemMessage.concat(injectedContext)
      })
    }
  })
}

export function createOutputStyleTurnReminderMiddleware(
  outputStyle: AgentOutputStyle,
  results?: RepeatedToolResults | (() => RepeatedToolResults | undefined)
): ReturnType<typeof createMiddleware> {
  return createTurnReminderMiddleware(
    "outputStyleTurnReminder",
    getOutputStyleTurnReminder(outputStyle),
    results
  )
}

export function createToolStrategyTurnReminderMiddleware(
  strategy: AgentToolStrategy,
  access?: CoordinatorWorkerFilesystemAccess,
  results?: RepeatedToolResults | (() => RepeatedToolResults | undefined)
): ReturnType<typeof createMiddleware> {
  return createTurnReminderMiddleware(
    "toolStrategyTurnReminder",
    getToolStrategyReminder(strategy),
    results,
    (request) => resolveEffectiveToolStrategy(strategy, request.tools ?? [], access) !== "standard"
  )
}

function createTurnReminderMiddleware(
  name: string,
  reminder: string | null,
  results?: RepeatedToolResults | (() => RepeatedToolResults | undefined),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  shouldRemind: (request: any) => boolean = () => true
): ReturnType<typeof createMiddleware> {
  const reminderContent = reminder ? `<system-reminder>\n${reminder}\n</system-reminder>` : null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appendReminder = (content: any): any =>
    typeof content === "string"
      ? `${content}\n\n${reminderContent}`
      : [...content, { type: "text" as const, text: reminderContent }]

  return createMiddleware({
    name,
    // Mirror Claude Code's output-style attachment normalization without
    // persisting the reminder: merge into the current user turn, or smoosh into
    // the last tool result. Never append a standalone HumanMessage after a tool
    // result — compatible models can interpret that as a fresh user turn and
    // stop the agent loop. Unexpected message shapes use an ephemeral system
    // fallback so the reminder remains model-visible without changing history.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wrapModelCall: (request: any, handler: any) => {
      if (!reminderContent || !shouldRemind(request)) return handler(request)
      const messages = Array.isArray(request.messages) ? request.messages : []
      const lastMessage = messages[messages.length - 1]
      const lastType = lastMessage?._getType?.()

      if (lastMessage instanceof HumanMessage || lastType === "human") {
        const outboundLastMessage = new HumanMessage({
          content: appendReminder(lastMessage.content),
          id: lastMessage.id,
          name: lastMessage.name,
          additional_kwargs: lastMessage.additional_kwargs,
          response_metadata: lastMessage.response_metadata
        })
        return handler({
          ...request,
          messages: [...messages.slice(0, -1), outboundLastMessage]
        })
      }

      if (lastMessage instanceof ToolMessage || lastType === "tool") {
        const outboundLastMessage = new ToolMessage({
          content: appendReminder(lastMessage.content),
          tool_call_id: lastMessage.tool_call_id,
          id: lastMessage.id,
          name: lastMessage.name,
          status: lastMessage.status,
          artifact: lastMessage.artifact,
          metadata: lastMessage.metadata,
          additional_kwargs: lastMessage.additional_kwargs,
          response_metadata: lastMessage.response_metadata
        })
        const receipts = typeof results === "function" ? results() : results
        receipts?.inheritReceipt(lastMessage, outboundLastMessage)
        return handler({
          ...request,
          messages: [...messages.slice(0, -1), outboundLastMessage]
        })
      }

      return handler({
        ...request,
        systemMessage: request.systemMessage
          ? request.systemMessage.concat(`\n\n${reminderContent}`)
          : new SystemMessage(reminderContent)
      })
    }
  })
}

export function createConciseOutputStyleTurnReminderMiddleware(): ReturnType<
  typeof createMiddleware
> {
  return createOutputStyleTurnReminderMiddleware("concise")
}

/** Best-effort extraction of the command string from an execute tool call's args
 * (object or JSON string). Returns null if not determinable — then we let the
 * call through (assessCommandSafety can't judge what it can't see, and the normal
 * approval flow still applies downstream). */
function extractExecuteCommand(args: unknown): string | null {
  let obj: unknown = args
  if (typeof args === "string") {
    try {
      obj = JSON.parse(args)
    } catch {
      return null
    }
  }
  if (obj && typeof obj === "object") {
    const cmd = (obj as { command?: unknown }).command
    if (typeof cmd === "string") return cmd
  }
  return null
}

/**
 * Tool-access guard for a registry task subagent (agents with a non-default
 * tool policy — built-in Explore/Plan/verification + user agents). deepagents
 * shares the main fs middleware — which provides write_file/edit_file/execute —
 * across ALL task subagents, and a per-subagent middleware can only be APPENDED,
 * never remove that shared one. So this guard enforces the agent's policy by
 * (1) HIDING blocked tools from the model each turn via wrapModelCall (the same
 * lever deepagents itself uses to drop `execute` for non-exec backends), and
 * (2) HARD-REJECTING calls to them via wrapToolCall. For shellAccess="read_only"
 * it keeps execute visible but rejects any command exec-policy does not classify
 * as provably read-only — stronger than Claude Code's prompt-only constraint.
 */
export function createAgentToolGuardMiddleware(
  disallowedTools: string[],
  shellAccess: AgentShellAccess,
  windowsShell: WindowsShellKind = "unknown"
): ReturnType<typeof createMiddleware> {
  // Full blocked set = the agent's disallowedTools + ad-hoc-exec/orchestration
  // meta tools (registry agents are subagents, not orchestrators) + execute/
  // task_output when shell is off + browser for read-only. MCP is kept.
  const blocked = registryAgentBlockedTools(disallowedTools, shellAccess)
  return createMiddleware({
    name: `agentToolGuard:${shellAccess}`,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wrapModelCall: (request: any, handler: any) => {
      const tools = Array.isArray(request.tools)
        ? request.tools.filter((t: { name?: string }) => !t.name || !blocked.has(t.name))
        : request.tools
      // Also strip the blocked tools' usage docs from the injected system prompt
      // (deepagents' fs middleware advertises tools there, not just in the tool
      // list) so the model never even sees a description of a tool it can't use —
      // matching Claude Code, whose disallowed tools never appear in the prompt.
      const systemMessage = stripBlockedToolDocs(request.systemMessage, blocked)
      return handler({ ...request, tools, systemMessage })
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wrapToolCall: (request: any, handler: any) => {
      const name: string | undefined = request.toolCall?.name
      const toolCallId: string = request.toolCall?.id ?? ""
      if (name && blocked.has(name)) {
        return new ToolMessage({
          content: `Tool "${name}" is unavailable: this agent's tool policy does not allow it. Inspect and report instead of modifying files.`,
          tool_call_id: toolCallId,
          name,
          status: "error"
        })
      }
      if (name === "execute") {
        const runExecute = () =>
          blocked.has("monitor")
            ? shellMonitorDeniedContext.run(true, () => handler(request))
            : handler(request)
        if (shellAccess !== "read_only") return runExecute()

        const command = extractExecuteCommand(request.toolCall?.args)
        if (command !== null && !isReadOnlyShellCommand(command, "", windowsShell)) {
          return new ToolMessage({
            content: readOnlyExecuteBlockMessage(windowsShell),
            tool_call_id: toolCallId,
            name,
            status: "error"
          })
        }
        // This guards a registry task subagent that SHARES the main agent's
        // (non-read-only) LocalSandbox, so the sandbox's instance flag is off.
        // Run the execute call inside the read-only context so the sandbox's
        // post-hook gate still fires if a PreToolUse hook rewrites this safe
        // command into a build/write one. AsyncLocalStorage scopes it to this
        // call — concurrent write-capable sibling subagents are unaffected.
        return readOnlyShellExecutionContext.run(true, runExecute)
      }
      return disallowedTools.length
        ? agentMcpDenials.run(blocked, () => handler(request))
        : handler(request)
    }
  })
}

/**
 * Exact main-runtime tool denylist used by transport capability policies.
 *
 * This stays separate from the registry/coordinator worker access model: a
 * remote inbox is still the main agent and may keep `manage_scheduler`, while
 * transport-incompatible tools such as `execute` are removed. Hiding and
 * hard-rejecting use the same set so a recovered tool call cannot bypass the
 * advertised policy.
 */
function runtimeToolDenylist(disallowedTools: readonly string[]): Set<string> {
  return expandShellTaskMonitorToolDenials(
    new Set(disallowedTools.map((name) => name.trim()).filter(Boolean))
  )
}

export function createRuntimeToolDenylistMiddleware(
  disallowedTools: readonly string[]
): ReturnType<typeof createMiddleware> {
  const blocked = runtimeToolDenylist(disallowedTools)
  return createMiddleware({
    name: "runtimeToolDenylist",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wrapModelCall: (request: any, handler: any) => {
      const tools = Array.isArray(request.tools)
        ? request.tools.filter((tool: { name?: string }) => !tool.name || !blocked.has(tool.name))
        : request.tools
      return handler({
        ...request,
        tools,
        systemMessage: stripBlockedToolDocs(request.systemMessage, blocked)
      })
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wrapToolCall: (request: any, handler: any) => {
      const name: string | undefined = request.toolCall?.name
      if (!name || !blocked.has(name)) return handler(request)
      return new ToolMessage({
        content: `Tool "${name}" is unavailable for this message source. Continue using the available tools.`,
        tool_call_id: request.toolCall?.id ?? "",
        name,
        status: "error"
      })
    }
  })
}

function describeRegistrySubagentAccess(
  disallowedTools: readonly string[],
  shellAccess: AgentShellAccess
): string {
  const parts: string[] = []
  if (disallowedTools.length > 0) parts.push(`no ${disallowedTools.join("/")}`)
  parts.push(
    shellAccess === "none"
      ? "no shell"
      : shellAccess === "read_only"
        ? "read-only shell"
        : "full shell"
  )
  return parts.join(", ")
}

function appendRegistrySubagentAccessDescription(
  description: string,
  disallowedTools: readonly string[],
  shellAccess: AgentShellAccess
): string {
  return `${description} [${describeRegistrySubagentAccess(disallowedTools, shellAccess)}]`
}

/**
 * Stable metadata key stamped onto every subagent-interior stream chunk so the
 * renderer can attribute it to the owning `task` tool call deterministically —
 * independent of concurrency or chunk ordering. The value is the parent `task`
 * tool_call_id (== the subagent id used by the UI).
 *
 * Mirrored as a literal in electron-transport.ts and stream-converter.ts; the
 * renderer cannot import from main, so keep the three in sync.
 */
export const SUBAGENT_OWNER_METADATA_KEY = SOLO_TASK_OWNER_METADATA_KEY
export const ACTION_STATIONARITY_OWNER_CONFIG_KEY = "cmb_action_stationarity_owner"
export const SUBAGENT_SUMMARIZATION_OWNER_CONFIG_KEY = "cmb_subagent_summarization_owner"

const TASK_SUBAGENT_SUMMARIZATION_STATE_KEYS = new Set([
  "_summarizationEvent",
  "_summarizationSessionId",
  "_cmbSummarizationOwner"
])

/**
 * Task subagents are isolated conversations. DeepAgents copies arbitrary parent
 * state into the child and returns arbitrary child state to the parent, which
 * would otherwise leak its cutoff-based summarization event across the task
 * boundary. Strip only those private lifecycle fields from the returned Command.
 */
function stripTaskSubagentSummarizationState(result: unknown): unknown {
  if (!(result instanceof Command) || result.update == null) return result

  const update = result.update
  if (Array.isArray(update)) {
    const sanitized = update.filter(
      ([key]) => typeof key !== "string" || !TASK_SUBAGENT_SUMMARIZATION_STATE_KEYS.has(key)
    )
    if (sanitized.length === update.length) return result
    return new Command({
      graph: result.graph,
      resume: result.resume,
      goto: result.goto,
      update: sanitized
    })
  }

  if (typeof update !== "object") return result
  const sanitized = Object.fromEntries(
    Object.entries(update).filter(([key]) => !TASK_SUBAGENT_SUMMARIZATION_STATE_KEYS.has(key))
  )
  if (Object.keys(sanitized).length === Object.keys(update).length) return result
  return new Command({
    graph: result.graph,
    resume: result.resume,
    goto: result.goto,
    update: sanitized
  })
}

let idlessTaskInvocationSequence = 0

function taskInvocationOwnerId(config: { toolCall?: { id?: unknown }; toolCallId?: unknown }): {
  explicit?: string
  stationarity: string
} {
  const normalizeId = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined
  const explicit = normalizeId(config?.toolCall?.id) ?? normalizeId(config?.toolCallId)
  if (explicit) return { explicit, stationarity: explicit }

  idlessTaskInvocationSequence += 1
  return {
    stationarity: `idless-task-${idlessTaskInvocationSequence}`
  }
}

/**
 * Wrap deepagents' internal `task` tool so each subagent invocation stamps its
 * owning tool_call_id into run metadata. deepagents passes the task tool's
 * `config` straight to `subagent.invoke`, and LangGraph propagates
 * `config.metadata` into every streamed message's metadata — so the owner id
 * rides along on all subagent-interior chunks. Re-invoking the original tool
 * with the ToolCall as input re-establishes `config.toolCall` inside it (see
 * @langchain/core tools `invoke`), preserving its Command/result contract.
 */
export function wrapTaskToolWithOwnerMetadata(
  taskTool: DynamicStructuredTool,
  soloTaskTraceManager?: SoloTaskTraceManager,
  captureThreadId?: string,
  cancelOwnedShellTasks?: (ownerId: string) => Promise<void>,
  repetition?: RepetitionRun
): DynamicStructuredTool {
  // The tool() helper aborts before its callback settles. The Task invocation
  // must keep its own cleanup fence before reporting success, failure or abort.
  return new DynamicStructuredTool({
    name: taskTool.name,
    description: taskTool.description,
    schema: taskTool.schema,
    func: async (input, runManager, parentConfig) => {
      const config = patchConfig(parentConfig, {
        callbacks: runManager?.getChild()
      }) as ToolRunnableConfig & { toolCallId?: unknown }
      config.signal?.throwIfAborted()
      const invocationOwner = taskInvocationOwnerId(config)
      // Trace keys stay normalized. Protected drafts and receipts use the exact dispatch ID.
      const traceId = invocationOwner.explicit
      const ownerId = repetition && traceId ? config.toolCall?.id ?? traceId : traceId
      const shellTaskOwnerId = randomUUID()
      const taskInput = (config.toolCall?.args ?? input) as Record<string, unknown>
      if (traceId) {
        soloTaskTraceManager?.startTask({
          ownerId: traceId,
          description:
            typeof taskInput.description === "string" ? taskInput.description : undefined,
          subagentType:
            typeof taskInput.subagent_type === "string" ? taskInput.subagent_type : undefined
        })
      }
      // A reused task id may have a different transcript bucket in the UI.
      // Do not guess its identity or retract a previous invocation's row.
      // A re-entered tools node can resume after an external action. It must
      // not start a new recovery budget without the original child's state.
      const history = ownerId && repetition?.turn.enabled && !config.configurable?.__pregel_resuming
        ? getCurrentTaskInput<{ messages?: BaseMessage[] }>(config).messages
        : undefined
      const child = ownerId && history &&
        !history.some(m => ToolMessage.isInstance(m) && m.tool_call_id === ownerId) &&
        !repetition?.hooks.hasPriorChild?.(ownerId, repetition.streamStartedAt)
        ? repetition?.child(ownerId, config.signal)
        : undefined
      if (child && traceId && soloTaskTraceManager) {
        child.hooks.onUsage = usage => {
          if (!soloTaskTraceManager.recordDiscardedUsage(traceId, usage)) repetition?.hooks.onUsage?.(usage)
        }
      }
      const completionRun = openNestedCompletionRun(child)
      const patchedConfig = {
        ...config,
        // Only a real tool-call id may be exposed as renderer attribution.
        // The generated fallback exists solely inside configurable so an
        // id-less invocation receives its own stationarity scope without
        // pretending to be a UI task id.
        ...(ownerId
          ? {
              metadata: {
                ...(config?.metadata ?? {}),
                [SUBAGENT_OWNER_METADATA_KEY]: ownerId
              }
            }
          : {}),
        configurable: {
          ...(config?.configurable ?? {}),
          [NESTED_COMPLETION_RUN]: completionRun.token,
          [SHELL_TASK_OWNER_CONFIG_KEY]: { id: shellTaskOwnerId },
          [ACTION_STATIONARITY_OWNER_CONFIG_KEY]: invocationOwner.stationarity,
          [SUBAGENT_SUMMARIZATION_OWNER_CONFIG_KEY]: invocationOwner.stationarity,
          ...(ownerId ? { [SUBAGENT_OWNER_METADATA_KEY]: ownerId } : {})
        }
      }
      try {
        let notifyReturned: (() => void) | undefined
        // Pass the ToolCall as input so the original re-derives config.toolCall.id
        // and preserves its Command/task-ToolMessage contract.
        const invoke = () => {
          // The tool owns the parent stream. Nested chain callbacks do not inherit its writer.
          const writer = repetition?.hooks.onTaskPreview && getWriter(config)
          return taskTool.invoke(config?.toolCall ?? input, {
            ...patchedConfig,
            callbacks: subagentSessionCallbacks(patchedConfig.callbacks, writer && (() => {
              if (config.signal?.aborted) return
              writer({ type: "subagent_started", owner: ownerId })
              notifyReturned = () => writer({ type: "subagent_returned", owner: ownerId })
            }))
          })
        }
        const execution =
          captureThreadId && ownerId
            ? withSubagentSessionCapture(
                { kind: "multi", threadId: captureThreadId, subagentId: ownerId },
                typeof taskInput.description === "string" ? taskInput.description : "子代理",
                invoke
              )
            : taskTool.invoke(config?.toolCall ?? input, patchedConfig)
        const result = await raceWithSignal(execution, config.signal).finally(() =>
          cancelOwnedShellTasks?.(shellTaskOwnerId)
        )
        config.signal?.throwIfAborted()
        const sanitizedResult = stripTaskSubagentSummarizationState(result)
        if (traceId) soloTaskTraceManager?.finishTask(traceId, "success", sanitizedResult)
        // A thrown disconnect can resume this same child. Only signal an actual return.
        if (notifyReturned && repetition?.turn.enabled && repetition.hooks.active()) {
          try {
            notifyReturned()
          } catch {
            // A closed display stream must not change the tool result.
          }
        }
        return sanitizedResult
      } catch (error) {
        if (traceId) {
          soloTaskTraceManager?.finishTask(
            traceId,
            isAbortError(error) ? "cancelled" : "error",
            error
          )
        }
        const failure = child && repetitionFailure(error)
        if (failure && ownerId && repetition && !config.signal?.aborted && repetition.hooks.active()) {
          return new ToolMessage({
            name: "task", tool_call_id: ownerId, status: "error",
            content: failure.message, additional_kwargs: { cmb_repetition_failure: true }
          })
        }
        throw error
      } finally {
        child?.finishRun()
        completionRun.close()
      }
    }
  })
}

/**
 * Replace the `task` tool inside a subagent middleware with the owner-stamping
 * wrapper, leaving the middleware's wrapModelCall (task system prompt) intact.
 */
function stampSubagentOwnerMetadata<T>(
  middleware: T,
  soloTaskTraceManager?: SoloTaskTraceManager,
  captureThreadId?: string,
  shellSandbox?: LocalSandbox,
  repetition?: RepetitionRun
): T {
  const mw = middleware as { tools?: DynamicStructuredTool[] }
  if (Array.isArray(mw.tools) && mw.tools.length > 0) {
    const cancelOwnedShellTasks = shellSandbox
      ? (ownerId: string) =>
          LocalSandbox.cancelOwnedBackgroundTasksAndWait(shellSandbox.runId, ownerId)
      : undefined
    mw.tools = mw.tools.map((t) =>
      t?.name === "task"
        ? wrapTaskToolWithOwnerMetadata(
            t,
            soloTaskTraceManager,
            captureThreadId,
            cancelOwnedShellTasks,
            repetition
          )
        : t
    )
  }
  return middleware
}

/**
 * Keep a model-requested write_file distinguishable from DeepAgents' automatic
 * large-tool-result spill. Both eventually call Backend.write(), but only the
 * latter is allowed to use the app-managed internal artifact channel.
 */
function markFilesystemWriteToolAsUserInitiated(middleware: {
  tools?: DynamicStructuredTool[]
}): void {
  const tools = middleware.tools
  const index = tools?.findIndex((candidate) => candidate?.name === "write_file") ?? -1
  if (index < 0 || !tools?.[index]) {
    console.warn("[Runtime] write_file tool origin patch skipped: tool not found")
    return
  }

  const original = tools[index]
  tools[index] = tool(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (input: Record<string, unknown>, config: any) =>
      agentFileWriteContext.run(true, () => original.invoke(config?.toolCall ?? input, config)),
    {
      name: original.name,
      description: original.description,
      // DynamicStructuredTool keeps its schema public, but the generic type is
      // intentionally broader than the tool() helper accepts.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      schema: (original as any).schema
    }
  ) as unknown as DynamicStructuredTool
}

interface RuntimeToolFailure {
  toolName: string | undefined
  toolCallId: string | undefined
  toolArgs: unknown
  signal: ToolFailureSignal
}

type RuntimeTool = {
  name?: string
  func?: unknown
  invoke?: unknown
}

export function wrapRuntimeToolErrors(tools: RuntimeTool[], abortSignal?: AbortSignal): void {
  for (const tool of tools) {
    for (const method of ["func", "invoke"] as const) {
      const original = tool[method]
      if (typeof original !== "function") continue
      tool[method] = async (...args: unknown[]) => {
        abortSignal?.throwIfAborted()
        try {
          const result = await Reflect.apply(original, tool, args)
          abortSignal?.throwIfAborted()
          return result
        } catch (error) {
          abortSignal?.throwIfAborted()
          if (
            error instanceof ToolQueueBusy ||
            isWorkflowStructuredOutputFatalError(error) ||
            // LangChain invoke delegates to func. Neither layer may turn a
            // stop decision into a successful text result.
            isHookHaltError(error) ||
            isFailureFuseHaltError(error)
          )
            throw error
          const message = error instanceof Error ? error.message : String(error)
          const level =
            error instanceof TypeError || error instanceof ReferenceError ? "error" : "warn"
          console[level](`[Runtime] Tool "${tool.name}" error (non-fatal):`, message)
          return message
        }
      }
    }
  }
}

/** Dispatch tool exceptions using the owning runtime's hook scope and failure fuse. */
export function createRuntimeToolFailureHandler(
  baseContext: HookContext & { sessionId: string },
  resolveHooks: (
    event: HookEvent,
    context: HookContext
  ) => ReturnType<typeof resolveEnabledHooksForRun>,
  onHookResult?: HookResultCallback
): (input: RuntimeToolFailure) => FailureFuseDecision | undefined {
  return ({ toolName, toolCallId, toolArgs, signal }) => {
    const abortSignal = baseContext.stopPendingHooksOnAbort ? baseContext.abortSignal : undefined
    if (abortSignal?.aborted) return undefined
    const { sessionId: threadId, turnId } = baseContext
    const decision = turnId
      ? recordToolFailure({
          threadId,
          turnId,
          toolName,
          toolCallId,
          toolArgs,
          signal,
          mode: getFailureFuseMode()
        })
      : undefined
    const context: HookContext = {
      ...baseContext,
      toolName,
      toolArgs:
        toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)
          ? (toolArgs as Record<string, unknown>)
          : undefined,
      toolResult: JSON.stringify({
        error: signal.message,
        error_type: signal.errorType,
        failure_kind: signal.kind,
        is_interrupt: signal.isInterrupt,
        is_timeout: signal.isTimeout,
        tool_use_id: toolCallId
      })
    }
    const event = "PostToolUseFailure"
    const hooks = resolveHooks(event, context)
    if (!abortSignal?.aborted) {
      runHooks(hooks, event, context, onHookResult).catch((error) =>
        console.warn("[Hooks] PostToolUseFailure hook error:", error)
      )
    }
    return decision
  }
}

/**
 * Custom version of deepagents' createDeepAgent.
 *
 * Aligned with the lockfile-pinned DeepAgents 1.8.5 except:
 *   - Accepts `summarizationTrigger` / `summarizationKeep` for explicit overrides
 *     (useful for custom models without a profile).
 *   - Accepts a custom summarization prompt tuned for coding-agent handoffs.
 *   - Accepts custom argument-truncation thresholds so large-context models
 *     don't trim old edit/write tool args after a fixed 20 messages.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createDeepAgent(params: Record<string, any> = {}): ReactAgent<any> {
  const {
    model = "claude-sonnet-4-5-20250929",
    summarizationModel = model,
    summarizationFallbackModel,
    summarizationOverflowModel,
    summarizationMaxOutputTokens,
    summarizationOverflowMaxOutputTokens,
    onCompactionDiagnostic,
    canvasContext,
    tools = [],
    systemPrompt,
    middleware: customMiddleware = [],
    projectGroupHistory,
    sideConversationMiddleware,
    subagents = [],
    responseFormat,
    contextSchema,
    checkpointer,
    store,
    backend,
    interruptOn,
    name,
    memory,
    skills,
    allowedSkillRootDirs,
    filesystemSystemPrompt,
    mainFilesystemToolDescriptions,
    summarizationTrigger,
    summarizationKeep,
    toolTokenLimitBeforeEvict,
    trimTokensToSummarize,
    summarizationMaxInputTokens,
    summarizationModelInputBudgetTokens,
    summarizationPostCompactionInputBudgetTokens,
    summarizationSummaryPrompt,
    summarizationHistoryPathPrefix,
    summarizationLegacyHistoryPathPrefix,
    summarizationTruncateArgsSettings,
    onContextCompaction,
    subagentExtraSystemPrompt,
    subagentExtraSystemPromptForRestrictedRoles = false,
    mainFilesystemEnabled = true,
    mainTodosEnabled = true,
    subagentDefaultTools,
    taskSystemPrompt = TASK_TOOL_PROMPT,
    includeGeneralPurposeSubagent = true,
    mainSubagentsEnabled = true,
    filesystemAccess,
    mainBlockedToolNames = [],
    mainAllowedToolNames,
    managedExecution = false,
    notifiedBackgroundCommands = false,
    retainedBackgroundCommands = false,
    silentBackgroundServices = false,
    backgroundCommandShellSyntax = "posix",
    backgroundCommandCwd = "",
    autoBackgroundHandoff = true,
    registrySubagentSpecs = [],
    // Windows shell kind the runtime's commands execute in (derived from the
    // sandbox). Threaded into the read-only execute gate so Windows PowerShell
    // read-only cmdlets (Get-Content, …) aren't false-blocked. "unknown" =
    // strict cross-platform behavior (the macOS/Linux default).
    windowsShellKind = "unknown",
    toolConcurrencyQueueId = "default",
    botTaskRunId,
    onBotWaitBatch,
    observeTool: observeToolPhase,
    observeChildTool,
    observeAgentTool,
    userInputWithoutToolLock = false,
    botBrowserToolsOwnFileLock = false,
    toolHookMiddleware,
    subagentLifecycleMiddleware,
    threadId,
    onTaskSubagentPromptsResolved,
    currentRunMessageQueueOwnerToken,
    onPrimaryModelRequestState,
    foregroundWorkBudget,
    botCommunication = false,
    botResultReport = false,
    botResultReview = false,
    botSkillDispatch = false,
    soloTaskTraceManager,
    actionStationarityTurnId,
    repetitionRun,
    // PR-12 — optional callback fired-and-forgotten by toolErrorMiddleware
    // when a tool throws. Closed-over context (threadId / workspace /
    // hookScope / onHookResult) lives at the createAgentRuntime layer; this
    // adapter keeps createDeepAgent oblivious to that wiring.
    onToolFailureSignal,
    sideConversationSignal,
    onFinalSystemPrompt,
    systemPromptPreviewId,
    taskCommitSubject,
    onFailureFuseNotice,
    onTurnCompletionRecovery,
    checkFinalDelivery,
    openingReplyReminder = false,
    onBotDispatchFeedback,
    chatImageMessageScope,
    chatImageBudget,
    fileProgramMiddleware,
    inlineDocumentMiddleware,
    turnCompletionTodoGateEnabled = true,
    outputStyle,
    toolStrategy = "standard",
    conciseModeEnabled = false
  }: {
    systemPromptPreviewId?: string
    taskCommitSubject?: ConversationSubject
    onFinalSystemPrompt?: (prompt: string) => void
    repetitionRun?: RepetitionRun
    onTaskSubagentPromptsResolved?: (prompts: Array<{ name: string; systemPrompt: string }>) => void
    onToolFailureSignal?: (input: RuntimeToolFailure) => FailureFuseDecision | void
    sideConversationSignal?: AbortSignal
    onFailureFuseNotice?: FailureFuseNoticeCallback
    onTurnCompletionRecovery?: TurnCompletionRecoveryCallback
    checkFinalDelivery?: TurnFinalDeliveryCheck
    chatImageMessageScope?: ChatImageMessageScope
    chatImageBudget?: ChatImageBudgetOptions
    fileProgramMiddleware?: ReturnType<typeof createMiddleware>
    inlineDocumentMiddleware?: ReturnType<typeof createMiddleware>
    onBotDispatchFeedback?: BotDispatchFeedbackHandler
    onBotWaitBatch?: RuntimeInteractionWaitHooks["onBotWaitBatch"]
    openingReplyReminder?: boolean
    botResultReport?: boolean
  botResultReview?: boolean
    botSkillDispatch?: boolean
    turnCompletionTodoGateEnabled?: boolean
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [k: string]: any
  } = params

  const loopGuardsEnabled = areAgentLoopGuardsEnabled()
  const repetition = loopGuardsEnabled && !managedExecution &&
    (repetitionRun?.turn.enabled || repetitionRun?.turn.retrying) ? repetitionRun : undefined
  // A fallback graph without the middleware also has no task-start notifications.
  if (repetitionRun && !repetition) repetitionRun.hooks.onTaskPreview = undefined

  // Only this graph's native filesystem descriptions use its effective strategy.
  // Shared task tools and child runtimes retain the requested preference.
  const mainToolStrategy = resolveFilesystemToolStrategy(toolStrategy, {
    filesystemAccess,
    blockedToolNames: mainBlockedToolNames,
    filesystemEnabled: mainFilesystemEnabled
  })
  const effectiveOutputStyle = resolveAgentOutputStyle(outputStyle, conciseModeEnabled)
  const outputStylePrompt = getOutputStylePrompt(effectiveOutputStyle)

  // Preserve the existing assembled prompt exactly when the default style is selected.
  const assembledSystemPrompt = systemPrompt
    ? typeof systemPrompt === "string"
      ? `${systemPrompt}\n\n${BASE_PROMPT}`
      : new SystemMessage({
          content: [
            { type: "text" as const, text: BASE_PROMPT },
            ...(typeof systemPrompt.content === "string"
              ? [{ type: "text" as const, text: systemPrompt.content }]
              : systemPrompt.content)
          ]
        })
    : BASE_PROMPT
  const finalSystemPrompt = outputStylePrompt
    ? typeof assembledSystemPrompt === "string"
      ? `${OUTPUT_STYLE_IDENTITY_PROMPT}\n\n${assembledSystemPrompt}\n\n${outputStylePrompt}`
      : new SystemMessage({
          content: [
            { type: "text" as const, text: OUTPUT_STYLE_IDENTITY_PROMPT },
            ...(typeof assembledSystemPrompt.content === "string"
              ? [{ type: "text" as const, text: assembledSystemPrompt.content }]
              : assembledSystemPrompt.content),
            { type: "text" as const, text: outputStylePrompt }
          ]
        })
    : assembledSystemPrompt
  if (typeof finalSystemPrompt === "string") {
    onFinalSystemPrompt?.(finalSystemPrompt)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const filesystemBackend = backend ? backend : (config: any) => new StateBackend(config)
  const skillsBackend =
    allowedSkillRootDirs !== undefined
      ? createAllowedSkillsBackend(filesystemBackend, skills ?? [], allowedSkillRootDirs)
      : filesystemBackend
  const skillsMiddlewareArray =
    skills != null && skills.length > 0
      ? [createRefreshingSkillsMiddleware({ backend: skillsBackend, sources: skills }, botCommunication)]
      : []

  const memoryMiddlewareArray =
    memory != null && memory.length > 0
      ? [createMemoryMiddleware({ backend: filesystemBackend, sources: memory })]
      : []

  // Process subagents: auto-inject SkillsMiddleware for subagents with their own skills
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const processedSubagents = subagents.map((subagent: any) => {
    if (Runnable.isRunnable(subagent)) return subagent
    if (!("skills" in subagent) || subagent.skills?.length === 0) return subagent
    const subagentSkillsMiddleware = createRefreshingSkillsMiddleware({
      backend: allowedSkillRootDirs === undefined
        ? filesystemBackend
        : createAllowedSkillsBackend(filesystemBackend, subagent.skills ?? [], allowedSkillRootDirs),
      sources: subagent.skills ?? []
    })
    return {
      ...subagent,
      middleware: [subagentSkillsMiddleware, ...(subagent.middleware || [])]
    }
  })

  // Summarization options: pass explicit trigger/keep if provided, otherwise let
  // the CmbCowork summarization middleware compute them from the model profile.
  const summarizationBaseOptions = {
    backend: filesystemBackend,
    summaryMaxOutputTokens: summarizationMaxOutputTokens,
    overflowMaxOutputTokens: summarizationOverflowMaxOutputTokens,
    onDiagnostic: onCompactionDiagnostic,
    historyPathPrefix: summarizationHistoryPathPrefix ?? "/conversation_history",
    ...(summarizationLegacyHistoryPathPrefix && {
      legacyHistoryPathPrefix: summarizationLegacyHistoryPathPrefix
    }),
    ...(summarizationSummaryPrompt && { summaryPrompt: summarizationSummaryPrompt }),
    ...(trimTokensToSummarize != null && { trimTokensToSummarize }),
    ...(summarizationMaxInputTokens != null && {
      maxInputTokens: summarizationMaxInputTokens
    }),
    ...(summarizationModelInputBudgetTokens != null && {
      summaryModelInputBudgetTokens: summarizationModelInputBudgetTokens
    }),
    ...(summarizationPostCompactionInputBudgetTokens != null && {
      postCompactionInputBudgetTokens: summarizationPostCompactionInputBudgetTokens
    }),
    ...(summarizationTrigger != null && { trigger: summarizationTrigger }),
    ...(summarizationKeep != null && { keep: summarizationKeep }),
    ...(summarizationTruncateArgsSettings && {
      truncateArgsSettings: summarizationTruncateArgsSettings
    })
  }
  const mainSummarizationOptions = {
    selectedTurnId: chatImageBudget?.selectedTurnId,
    ...(threadId && { projectSummaryHistory: (messages: BaseMessage[]) =>
      textOnlyHistory(threadId, providerAttachmentHistory(threadId, messages, chatImageBudget)),
      projectArchiveHistory: (messages: BaseMessage[]) =>
        attachmentArchiveHistory(threadId, messages, chatImageBudget?.botHistory?.projections,
          chatImageMessageScope && !isDesktopChatImageScope(chatImageMessageScope) && (!chatImageMessageScope.viewer || chatImageMessageScope.submitted)
            ? chatImageMessageScope.messageId : undefined) }),
    chatImageMessageScope,
    selectHistory: projectGroupHistory,
    stateOwnerConfigKey: "bot_project_history_owner",
    ...(threadId && {
      getImageTokenEstimates: (messages: BaseMessage[], context?: ChatImageRequestContext) =>
        estimateChatImageTokens(threadId, messages, chatImageMessageScope, chatImageBudget, context)
    }),
    ...(canvasContext && { projectMessages: projectCanvasHistory, projectedImageTokens: canvasContext.imageTokens }),
    ...summarizationBaseOptions,
    model: configureContextCompactionModel(summarizationModel, onContextCompaction),
    ...(summarizationOverflowModel && {
      overflowModel: configureContextCompactionModel(
        summarizationOverflowModel,
        onContextCompaction
      )
    }),
    ...(summarizationFallbackModel && {
      fallbackModel: configureContextCompactionModel(
        summarizationFallbackModel,
        onContextCompaction
      )
    })
  }
  const createSubagentSummarizationOptions = () => ({
    ...summarizationBaseOptions,
    stateOwnerConfigKey: SUBAGENT_SUMMARIZATION_OWNER_CONFIG_KEY,
    model: configureContextCompactionModel(summarizationModel),
    ...(summarizationOverflowModel && {
      overflowModel: configureContextCompactionModel(summarizationOverflowModel)
    }),
    ...(summarizationFallbackModel && {
      fallbackModel: configureContextCompactionModel(summarizationFallbackModel)
    })
  })

  const shellMonitors = new WeakSet<object>()
  const shellTaskBackend = backend instanceof LocalSandbox ? backend : undefined
  const runtimeShellMonitorBlocked =
    !shellTaskBackend ||
    mainBlockedToolNames.some(isShellTaskMonitorToolName) ||
    (filesystemAccess && blockedToolNamesForAccess(filesystemAccess).has("monitor"))

  // Create filesystem middleware and patch upstream tool defaults/descriptions.
  const createFsMiddleware = (
    fsSystemPrompt = filesystemSystemPrompt,
    fsToolStrategy = toolStrategy,
    toolDescriptions?: Record<string, string>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): any => {
    // For any restricted leaf runtime — coordinator worker (workload) OR registry
    // workflow agent (explicit denylist/shell) — strip the blocked tools' docs
    // from the injected fs system prompt so a removed tool's description doesn't
    // linger and contradict the tool list (parity with the Solo guard / CC). This
    // only cleans the prompt; it changes no tool permissions or behaviour. The
    // unrestricted main agent (filesystemAccess undefined) keeps the full docs.
    const effectiveFsPrompt =
      fsSystemPrompt && filesystemAccess
        ? (stripBlockedToolDocs(
            fsSystemPrompt,
            blockedToolNamesForAccess(filesystemAccess)
          ) as string)
        : fsSystemPrompt
    const mw = createFilesystemMiddleware({
      backend: filesystemBackend,
      ...((fsToolStrategy !== "standard" || toolDescriptions) && {
        customToolDescriptions: {
          ...(fsToolStrategy !== "standard" ? SHELL_FIRST_TOOL_DESCRIPTIONS : {}),
          ...toolDescriptions
        }
      }),
      ...(effectiveFsPrompt && { systemPrompt: effectiveFsPrompt }),
      ...(toolTokenLimitBeforeEvict != null && { toolTokenLimitBeforeEvict })
    })
    markFilesystemWriteToolAsUserInitiated(mw)
    patchRuntimeReadFileTool({
      middleware: mw,
      filesystemBackend,
      toolTokenLimitBeforeEvict,
      description: toolDescriptions?.read_file,
      ...(soloTaskTraceManager
        ? {
            resolveTraceContextForAgent: (agentId: string) =>
              soloTaskTraceManager.getTraceContextForOwner(agentId)
          }
        : {})
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const grepTool = mw.tools?.find((t: any) => t.name === "grep") as any
    if (grepTool?.schema?.shape?.pattern) {
      const oldDesc = grepTool.schema.shape.pattern.description ?? "(unknown)"
      grepTool.schema = grepTool.schema.extend({
        pattern: grepTool.schema.shape.pattern.describe(
          "Text pattern to search for (literal, not regex)"
        )
      })
      console.log(
        `[Runtime] grep schema patched: "${oldDesc}" → "${grepTool.schema.shape.pattern.description}"`
      )
    } else {
      console.warn("[Runtime] grep tool schema patch skipped: tool or pattern field not found")
    }

    const sandbox = filesystemBackend as LocalSandbox
    const originalExecute = mw.tools?.find((tool) => tool.name === "execute")
    if (originalExecute) {
      const runExecute = async (
        input: { command: string; cwd?: string; run_in_background?: boolean; notify_on_complete?: boolean },
        config?: RunnableConfig,
        agentCallId?: string
      ): Promise<string | ToolMessage> => {
        const readOnlyShell =
          filesystemAccess?.shellAccess === "read_only" ||
          filesystemAccess?.workload === "read_only"
        if (
          readOnlyShell &&
          !isReadOnlyShellCommand(input.command, input.cwd ?? "", windowsShellKind)
        ) {
          return readOnlyExecuteBlockMessage(windowsShellKind)
        }
        // Shell detachment would escape the existing process owner. Never start it and retry.
        if (
          notifiedBackgroundCommands &&
          (await profileShellCommand(
            input.command, input.cwd ?? backgroundCommandCwd, backgroundCommandShellSyntax
          )).background
        ) {
          return "Command was not started. Remove shell detachment (& / Start-Process / start) and use execute with run_in_background: true. The host owns the process and will deliver its completion automatically; do not poll or launch it twice."
        }
        if (notifiedBackgroundCommands) {
          if (input.run_in_background === true && !shellMonitorDeniedContext.getStore()) {
            return sandbox.executeBackground(
              input.command,
              input.cwd,
              getShellTaskOwnerId(config),
              config?.signal,
              silentBackgroundServices || retainedBackgroundCommands ? input.notify_on_complete : undefined
            )
          }
          return formatExecuteResponse(await sandbox.execute(input.command, input.cwd), agentCallId)
        }
        if (!shellTaskBackend) {
          if (input.cwd?.trim() && typeof sandbox.execute === "function") {
            return formatExecuteResponse(await sandbox.execute(input.command, input.cwd), agentCallId)
          }
          const result: unknown = await originalExecute.invoke({ command: input.command })
          return typeof result === "string" ? result : (JSON.stringify(result) ?? String(result))
        }
        const canMonitor = !runtimeShellMonitorBlocked && !shellMonitorDeniedContext.getStore()
        const canRunInBackground = canMonitor && !managedExecution
        const ownerId = getShellTaskOwnerId(config)
        if (canRunInBackground && input.run_in_background === true) {
          return shellTaskBackend.executeBackground(
            input.command,
            input.cwd,
            ownerId,
            config?.signal
          )
        }
        const execution = await shellTaskBackend.executeForTool(input.command, input.cwd, {
          ownerId,
          backgroundAfterMs:
            canRunInBackground && autoBackgroundHandoff && input.run_in_background === undefined
              ? SHELL_BACKGROUND_AFTER_MS
              : undefined,
          signal: config?.signal
        })
        return execution.status === "background"
          ? execution.output
          : formatExecuteResponse(execution.result, agentCallId)
      }
      const customExecute = lcTool(
        async (
          input: {
            command: string
            cwd?: string
            run_in_background?: boolean
            notify_on_complete?: boolean
          },
          config?: RunnableConfig
        ): Promise<string | ToolMessage> => {
          const traceContext = soloTaskTraceManager
            ? resolveReadFileTraceContext(config, (agentId) =>
                soloTaskTraceManager.getTraceContextForOwner(agentId)
              )
            : undefined
          const source = config as { toolCall?: { id?: string }; configurable?: Record<string, unknown> } | undefined
          const callId = source?.toolCall?.id
          const nested = observeAgentTool ||
            (observeChildTool && source?.configurable?.[SUBAGENT_OWNER_METADATA_KEY])
          const run = () => runExecute(input, config, nested && !botCommunication ? callId : undefined)
          const invoke = () => traceContext ? executeTraceContext.run(traceContext, run) : run()
          const owner = foregroundCommandEvidence.getStore()
          if (!owner || owner.threadId !== threadId || !callId || input.run_in_background ||
              source?.configurable?.[SUBAGENT_SUMMARIZATION_OWNER_CONFIG_KEY]) return invoke()
          const record = owner.begin(callId)
          if (!record) return invoke()
          const call: NonNullable<ReturnType<typeof foregroundCommandCall.getStore>> = { threadId: owner.threadId }
          const result = await foregroundCommandCall.run(call, invoke)
          if (call.completed) record(call.completed)
          return result
        },
        {
          name: "execute",
          description: originalExecute.description,
          schema: z.object({
            command: z.string().describe("The shell command to execute"),
            ...(silentBackgroundServices || retainedBackgroundCommands
              ? {
                  notify_on_complete: z
                    .boolean()
                    .optional()
                    .describe(
                      "Only with run_in_background. Default true for finite jobs: receive the actual exit result before claiming completion. Set false for a server/daemon: continue readiness checks and other authorized work while it runs, and stop it when no longer needed."
                    )
                }
              : {}),
            cwd: z
              .string()
              .optional()
              .describe(
                "Optional working directory. Use the skill directory for scripts and resources referenced by a SKILL.md."
              ),
            run_in_background: z
              .boolean()
              .optional()
              .describe(
                notifiedBackgroundCommands
                  ? "Run the command under the existing background process manager and return its task ID. Completion is delivered automatically to this conversation. Do not poll or detach the shell yourself."
                  : managedExecution
                    ? "Managed sessions wait in the foreground up to 20 minutes and return the final command result."
                    : runtimeShellMonitorBlocked
                      ? "This session runs commands in the foreground."
                      : autoBackgroundHandoff
                        ? "Omit for automatic background handoff after 60 seconds. Set true to start in the background or false to stay in the foreground. Use monitor with the returned task ID to wait for the final result."
                        : "Set true to start in the background and use monitor with the returned task ID. Commands run in the foreground by default."
              )
          })
        }
      )
      mw.tools = mw.tools!.map((tool) =>
        tool === originalExecute ? customExecute : tool
      ) as typeof mw.tools
    }

    const monitorTools = shellTaskBackend ? createShellTaskMonitorTools(shellTaskBackend) : []
    for (const monitorTool of monitorTools) shellMonitors.add(monitorTool)
    const guardedTools = applyCoordinatorWorkerFilesystemAccess(
      [...(mw.tools || []), ...monitorTools],
      filesystemAccess
    )
    mw.tools = guardedTools as typeof mw.tools

    return mw
  }

  // Once any wrapToolCall middleware is attached, ToolNode's
  // defaultHandleToolErrors stops catching tool-body throws. So this
  // middleware must convert any recoverable tool error into a ToolMessage,
  // otherwise runs that used to just show a failed tool crash outright.
  //
  // Re-throw (let the run stop) only for:
  //   - GraphBubbleUp: HITL / subgraph control flow
  //   - AbortError: user cancellation
  //   - ActionStationarityHaltError: a child-agent protection stop
  //   - programmer errors (TypeError / ReferenceError): code bugs we
  //     want surfaced instead of silently retrying
  //   - MiddlewareError: a sibling wrapToolCall middleware threw — its
  //     own bug, not a tool failure
  //
  // Note: `task` / `task_output` errors are treated as recoverable too.
  // deepagents throws a plain Error when the model picks an unknown
  // subagent_type, and we want the model to see that error and retry with
  // a valid name. A real subagent crash will also be surfaced as a
  // ToolMessage — the model can decide whether to retry or abandon.
  const NON_RECOVERABLE_TOOL_NAMES = new Set<string>()

  const isProgrammerError = (error: unknown): boolean =>
    error instanceof TypeError || error instanceof ReferenceError

  const unwrapToolFailure = (
    error: unknown,
    toolName: string | undefined
  ): { kind: "schema" | "runtime"; message: string } | null => {
    if (isWorkflowStructuredOutputFatalError(error)) return null
    if (isGraphBubbleUp(error) || isAbortError(error)) return null
    if (isHookHaltError(error)) return null
    if (isFailureFuseHaltError(error)) return null
    if (getActionStationarityHaltError(error)) return null
    if (isProgrammerError(error)) return null
    if (MiddlewareError.isInstance(error)) return null

    // ToolNode wraps schema parsing failures in ToolInvocationError.
    // Schema errors are always recoverable — even for task/task_output,
    // since a bad-schema call never actually runs the subagent.
    if (error instanceof ToolInvocationError) {
      if (error.toolError instanceof ToolInputParsingException) {
        return { kind: "schema", message: error.toolError.message }
      }
      return unwrapToolFailure(error.toolError, toolName)
    }

    // Reserved: tool names that should bypass runtime-error recovery even
    // when NON_RECOVERABLE_TOOL_NAMES is non-empty. Currently no tool is
    // listed — task/task_output recover too, matching Claude Code's
    // behaviour of letting the model decide whether to retry after a
    // subagent failure.
    if (toolName && NON_RECOVERABLE_TOOL_NAMES.has(toolName)) return null

    // Any other throw from the tool body is recoverable. Including non-
    // standard throws (plain objects, numbers) — describeToolError will
    // serialise them — because leaving any path un-caught means ToolNode
    // bubbles the throw and kills the run.
    return { kind: "runtime", message: describeToolError(error) }
  }

  const toolErrorMiddleware = (observe?: WrapToolCallHook) => createMiddleware({
    name: "toolErrorCatch",
    wrapToolCall: async (request, handler) => {
      try {
        // A separate LangChain wrapper would turn schema and programming
        // errors into MiddlewareError before this catch could classify them.
        return await (observe ? observe(request, handler) : handler(request))
      } catch (error) {
        sideConversationSignal?.throwIfAborted()
        // Protection halts are control flow, not tool failures. Propagate
        // before PostToolUseFailure/failure-fuse accounting can misclassify
        // or replace the dedicated stationarity halt.
        if (getActionStationarityHaltError(error)) throw error

        const toolName = request.toolCall?.name
        const toolCallId = request.toolCall?.id

        const aborted =
          (request.runtime as { signal?: AbortSignal } | undefined)?.signal?.aborted === true

        // PR-12 — fire PostToolUseFailure fire-and-forget. Even when the abort
        // path rethrows below, we still want hook scripts to observe the
        // failure so security/observability hooks fire on the same signal as
        // CC. Dedupe by tool_call_id so a downstream `detectToolFailure`
        // check on a recovered ToolMessage doesn't re-fire.
        let failureFuseDecision: FailureFuseDecision | void = undefined
        if (onToolFailureSignal && toolCallId && !hasFailureFired(toolCallId)) {
          // ToolNode wraps schema errors with the requested tool name and a
          // stack. Use the same validation error for both shell monitor aliases.
          const failure =
            isShellTaskMonitorToolName(toolName) &&
            error instanceof ToolInvocationError &&
            error.toolError instanceof ToolInputParsingException
              ? error.toolError
              : error
          const signal = toolFailureSignalFromThrow(failure, { aborted })
          markFailureFired(toolCallId)
          failureFuseDecision = onToolFailureSignal({
            toolName,
            toolCallId,
            toolArgs: request.toolCall?.args,
            signal
          })
          if (shouldSendFailureFuseNotice(failureFuseDecision)) {
            onFailureFuseNotice?.(failureFuseDecision)
          }
          if (failureFuseDecision) throwIfFailureFuseHalt(failureFuseDecision)
        }

        if (aborted) {
          throw error
        }

        const recovered = unwrapToolFailure(error, toolName)
        if (!recovered) throw error

        // Without a tool_call_id we can't emit a usable ToolMessage —
        // deepagents' patch middleware treats any ToolMessage whose id
        // doesn't match a corresponding AIMessage.tool_calls[].id as an
        // orphan and drops it silently, so the model would never see the
        // error. Surfacing the original throw is the lesser evil: it
        // crashes visibly instead of swallowing the failure.
        if (!toolCallId) throw error

        console.warn(
          `[Runtime] Recoverable ${recovered.kind} error from tool "${toolName}" handed back to model:`,
          recovered.message
        )
        const receipt = new ToolMessage({
          content:
            (recovered.kind === "schema"
              ? `Invalid tool arguments: ${recovered.message}\nPlease fix the arguments and try again.`
              : `Tool execution failed: ${recovered.message}\nPlease adjust your approach and try again if appropriate.`) +
            (shouldAttachFailureFuseFeedback(failureFuseDecision)
              ? `\n\n${formatFailureFuseWarning(failureFuseDecision)}`
              : ""),
          tool_call_id: toolCallId,
          name: toolName,
          status: "error"
        })
        const owner = observe && (observe === observeChild ? nestedRepetitionRun() : repetition)
        if (owner?.turn.loopEnabled && !owner.hooks.signal.aborted && owner.hooks.active()) {
          const rejected = recovered.kind === "schema" || error instanceof ToolInputParsingException
          owner.results?.record(request.tool && !rejected ? receipt : undefined)
        }
        return receipt
      }
    }
  })

  // Base middleware for custom subagents (no skills — custom subagents must define their own)

  const gradedToolConcurrencyMiddleware = createGradedToolConcurrencyMiddleware(
    toolConcurrencyQueueId,
    shellMonitors,
    {
      userInputWithoutToolLock, botBrowserToolsOwnFileLock, botTaskRunId, workflowThreadId: threadId,
      onBotWaitBatch,
      observeTool: observeToolPhase, observeAgentTool
    }
  )
  const subagentToolConcurrencyMiddleware = createGradedToolConcurrencyMiddleware(
    toolConcurrencyQueueId,
    shellMonitors,
    { botBrowserToolsOwnFileLock, botTaskRunId, workflowThreadId: threadId, observeChildTool }
  )

  const childTodos = todoListMiddleware()
  const childFiles = createFsMiddleware()
  const multi =
    mainSubagentsEnabled && repetition?.hooks.onChildDiscard && repetition.channels.has("multi")
      ? repetition
      : undefined
  const { wrapToolCall: observeChild, ...childModel } = multi
    ? createRepetitionMiddleware(nestedRepetitionRun, childTodos.tools?.[0], childFiles.tools)
    : {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const createSubagentMiddleware = (): any[] => [
    ...(soloTaskTraceManager ? [soloTaskTraceManager.middleware] : []),
    // FIRST for the same reason as the main agent: reject recovered-malformed
    // calls before any tool lifecycle (hooks/fuse/task-mmd) can observe them.
    createMalformedToolCallGuardMiddleware(),
    ...(loopGuardsEnabled
      ? [
          createActionStationarityMiddleware({
            turnId: actionStationarityTurnId,
            ownerConfigKey: ACTION_STATIONARITY_OWNER_CONFIG_KEY,
            requireOwner: true
          })
        ]
      : []),
    ...(threadId ? [createTrustedToolFilePreviewContextMiddleware(threadId, taskCommitSubject)] : []),
    childTodos,
    childFiles,
    ...(threadId ? [createTaskMmdMiddleware({ threadId, scope: "subagent" })] : []),
    createSkillHookContextMiddleware(filesystemBackend),
    createTurnCompletionGateMiddleware({ todoGateEnabled: false }),
    subagentToolConcurrencyMiddleware,
    ...(toolHookMiddleware ? [toolHookMiddleware] : []),
    toolErrorMiddleware(observeChild),
    createCmbSummarizationMiddleware(createSubagentSummarizationOptions()),
    anthropicPromptCachingMiddleware({ unsupportedModelBehavior: "ignore" }),
    // Same malformed tool-call recovery as the main agent — task subagents call
    // the same OpenAI-compatible endpoint and can be handed truncated JSON too.
    createMalformedToolCallRecoveryMiddleware(),
    createPatchToolCallsMiddleware()
  ]

  // Manual general-purpose subagent so AGENTS.md can be injected into its
  // systemPrompt. deepagents' built-in generalPurposeAgent path offers no
  // hook for project instructions. Spread GENERAL_PURPOSE_SUBAGENT to inherit
  // the canonical name/description/default prompt, so future upstream tweaks
  // propagate automatically.
  const generalPurposeSubagent = {
    ...GENERAL_PURPOSE_SUBAGENT,
    systemPrompt: subagentExtraSystemPrompt
      ? `${GENERAL_PURPOSE_SUBAGENT.systemPrompt}\n\n## Project Instructions\n\n${subagentExtraSystemPrompt}`
      : GENERAL_PURPOSE_SUBAGENT.systemPrompt,
    // general-purpose is write-capable → gets MEMORY.md injection. This mirrors
    // CC's DEFAULT (tengu_moth_copse off): the user's auto-MEMORY.md (AutoMem) is
    // carried in userContext.claudeMd alongside CLAUDE.md, and a write-capable
    // subagent inherits claudeMd — only agents with omitClaudeMd (Explore/Plan)
    // drop it. Verified against CC source (getMemoryFiles → getClaudeMds →
    // getUserContext; runAgent omitClaudeMd path). memory_search/memory_get tools
    // are inherited too.
    middleware: [...skillsMiddlewareArray, ...memoryMiddlewareArray]
  }
  // Open registry agents (built-in Explore/Plan/verification + user files under
  // .cmbcoworkagent/agents/) join general-purpose as task-tool subagents. Each
  // carries a focused systemPrompt, an optional model override, and — when its
  // tool policy is non-default — a guard middleware that genuinely removes the
  // disallowed tools from the model and enforces the shell policy (deepagents
  // shares the main fs middleware across subagents and only appends per-subagent
  // middleware, so the guard hides + hard-rejects rather than detaching the
  // shared tools). Skip any spec colliding with general-purpose or an
  // already-processed subagent name.
  const existingSubagentNames = new Set<string>(
    [
      ...(includeGeneralPurposeSubagent ? [GENERAL_PURPOSE_SUBAGENT.name] : []),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...processedSubagents.map((s: any) => (s && typeof s.name === "string" ? s.name : undefined))
    ].filter((name): name is string => Boolean(name))
  )
  const readOnlySubagentNames = new Set<string>()
  const taskDefaultTools = filterTaskSubagentTools(subagentDefaultTools ?? tools)
  const registrySubagents = (
    registrySubagentSpecs as Array<{
      name: string
      description: string
      systemPrompt: string
      disallowedTools?: string[]
      shellAccess?: AgentShellAccess
      workerMcpTools?: DynamicStructuredTool[]
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      model?: any
    }>
  )
    .filter(
      (spec) => spec.name !== GENERAL_PURPOSE_SUBAGENT.name && !existingSubagentNames.has(spec.name)
    )
    .map((spec) => {
      const disallowed = spec.disallowedTools ?? []
      const shell: AgentShellAccess = spec.shellAccess ?? "full"
      if (shell === "read_only") readOnlySubagentNames.add(spec.name)
      // read_only AND none are both restricted roles. Outside project mode they
      // preserve the existing omitClaudeMd-style behavior; project mode may
      // explicitly share the main agent's already-resolved project context with
      // every task subagent without changing this role's tools or MEMORY.md policy.
      const restrictedRole = shell === "read_only" || shell === "none"
      // The guard ALWAYS applies to registry agents: even a write-capable custom
      // agent is a subagent and must not get ad-hoc-exec/orchestration meta tools
      // (code_exec/manage_scheduler/manage_skill). It's ordered BEFORE the skills
      // middleware so the guard's systemMessage strip runs first and never touches
      // the injected skill list. Registry agents also see the project skill
      // catalogue (CC subagents can invoke skills). MEMORY.md keeps the existing
      // restricted-role policy; project-mode context inheritance is handled only
      // in the systemPrompt below. memory_search/memory_get TOOLS are inherited
      // regardless of role.
      const middleware = [
        createAgentToolGuardMiddleware(disallowed, shell, windowsShellKind),
        ...skillsMiddlewareArray,
        ...(restrictedRole ? [] : memoryMiddlewareArray)
      ]
      return {
        name: spec.name,
        description: appendRegistrySubagentAccessDescription(spec.description, disallowed, shell),
        ...(spec.workerMcpTools?.length && {
          tools: [...taskDefaultTools, ...spec.workerMcpTools]
        }),
        // Preserve the existing non-project restricted-role behavior. In project
        // mode the caller opts every task subagent into the same resolved context
        // snapshot as the main agent, without another AGENTS.md read.
        systemPrompt:
          (!restrictedRole || subagentExtraSystemPromptForRestrictedRoles) &&
          subagentExtraSystemPrompt
            ? `${spec.systemPrompt}\n\n## Project Instructions\n\n${subagentExtraSystemPrompt}`
            : spec.systemPrompt,
        ...(spec.model ? { model: spec.model } : {}),
        ...(middleware.length > 0 ? { middleware } : {})
      }
    })

  const unresolvedSubagents = includeGeneralPurposeSubagent
    ? [generalPurposeSubagent, ...processedSubagents, ...registrySubagents]
    : [...processedSubagents, ...registrySubagents]
  // Task-tool subagents have role-specific prompts and do not inherit the main
  // BASE_SYSTEM_PROMPT. Apply the shared completion/repetition contract at the
  // common exit so general-purpose, registry, and custom string-prompt agents
  // receive the same guidance exactly once. Opaque Runnable agents own their
  // prompt assembly and cannot be safely rewritten here.
  const availableSubagents = unresolvedSubagents.map((subagent) => {
    if (
      Runnable.isRunnable(subagent) ||
      !subagent ||
      typeof subagent !== "object" ||
      typeof subagent.systemPrompt !== "string"
    ) {
      return subagent
    }
    return {
      ...subagent,
      ...(Array.isArray(subagent.tools)
        ? { tools: filterTaskSubagentTools(subagent.tools) }
        : {}),
      systemPrompt: appendTaskCompletionAndRepetitionPrompt(subagent.systemPrompt),
      ...((toolStrategy !== "standard" || multi) && !("runnable" in subagent)
        ? {
            middleware: [
              ...(subagent.middleware ?? []),
              // Per-role tail: the shared filesystem tools are never mutated,
              // and the guard has already removed unavailable tools by this point.
              ...(toolStrategy !== "standard" ? [createToolStrategyTurnReminderMiddleware(
                toolStrategy,
                readOnlySubagentNames.has(subagent.name)
                  ? { ...filesystemAccess, shellAccess: "read_only" }
                  : filesystemAccess,
                multi ? () => nestedRepetitionRun()?.results : undefined
              )] : []),
              ...(multi ? [childModel] : [])
            ]
          }
        : {})
    }
  })

  if (mainSubagentsEnabled && onTaskSubagentPromptsResolved) {
    onTaskSubagentPromptsResolved(
      availableSubagents.flatMap((subagent) =>
        subagent &&
        typeof subagent === "object" &&
        "name" in subagent &&
        typeof subagent.name === "string" &&
        "systemPrompt" in subagent &&
        typeof subagent.systemPrompt === "string"
          ? [{ name: subagent.name, systemPrompt: subagent.systemPrompt }]
          : []
      )
    )
  }

  // deepagents' fs middleware RE-APPENDS its own `## Execute Tool` section in
  // wrapModelCall whenever the BACKEND supports execution (our LocalSandbox
  // always does), and that runs AFTER createFsMiddleware already cleaned the
  // injected filesystemSystemPrompt. So for a restricted runtime whose execute
  // tool is actually removed (shellAccess "none" registry agent, scoped write
  // worker), the re-appended doc would survive and advertise a tool the model
  // doesn't have. Run a SECOND strip placed NEXT in the chain (→ inner, so it
  // observes the appended section) keyed on the SAME access policy: it drops
  // `## Execute Tool` only when execute is in the blocked set, so
  // read_only/verify/full (which KEEP execute, command-gated) are untouched. The
  // Registry task path already gets this via createAgentToolGuardMiddleware; this
  // covers the Level-1 workflow-leaf + coordinator-worker (filesystemAccess)
  // path, which has no such guard.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let postFsToolDocStripMiddleware: any[] = []
  if (mainFilesystemEnabled && filesystemAccess) {
    const postFsBlocked = blockedToolNamesForAccess(filesystemAccess)
    postFsToolDocStripMiddleware = [
      createMiddleware({
        name: "postFsToolDocStrip",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wrapModelCall: (request: any, handler: any) =>
          handler({
            ...request,
            systemMessage: stripBlockedToolDocs(request.systemMessage, postFsBlocked)
          })
      })
    ]
  }
  const mainToolDenylistMiddleware =
    mainBlockedToolNames.length > 0
      ? [createRuntimeToolDenylistMiddleware(mainBlockedToolNames)]
      : []
  const systemPromptPreviewCaptureMiddleware =
    threadId && typeof threadId === "string"
      ? [
          createMiddleware({
            name: "systemPromptPreviewCapture",
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            wrapModelCall: (request: any, handler: any) => {
              setCapturedSystemPromptPreview({
                threadId: systemPromptPreviewId ?? threadId,
                prompt: stringifySystemPromptForPreview(request.systemMessage),
                updatedAt: Date.now()
              })
              return handler(request)
            }
          })
        ]
      : []
  const outputStyleTurnReminderMiddleware = outputStylePrompt
    ? [createOutputStyleTurnReminderMiddleware(effectiveOutputStyle, repetition?.results)]
    : []

  const mainTodos = mainTodosEnabled ? todoListMiddleware() : undefined
  const mainFiles = mainFilesystemEnabled
    ? createFsMiddleware("\n", mainToolStrategy, mainFilesystemToolDescriptions)
    : undefined
  const { wrapToolCall: observeTool, ...modelRepetition } = repetition
    ? createRepetitionMiddleware(repetition, mainTodos?.tools?.[0], mainFiles?.tools)
    : {}
  return createAgent({
    model,
    systemPrompt: finalSystemPrompt,
    tools,
    middleware: [
      // FIRST (outermost wrapToolCall): reject recovered-malformed calls before
      // ANY tool lifecycle — PreToolUse hooks must not block/rewrite them (that
      // would replace the diagnosis with a misleading message), and the fuse/
      // task-mmd must not observe a tool that never runs. Mirrors Claude Code's
      // validate-before-permissions order.
      createMalformedToolCallGuardMiddleware(),
      ...compatibilityToolMiddleware(tools),
      ...(botResultReport || botResultReview ? [createBotResultReportMiddleware(botResultReview)] : []),
      ...(botSkillDispatch ? [createBotSkillDispatchMiddleware()] : []),
      ...(loopGuardsEnabled
        ? [
            // Grok-style action-stationarity guard: observe the complete normalized
            // tool-call batch, nudge after 8 identical calls, and halt after 16.
            // Separate instances are used for the main graph and task-subagent stack;
            // the middleware isolates shared task subagents by their stamped owner id.
            createActionStationarityMiddleware({
              turnId: actionStationarityTurnId,
              ownerConfigKey: SUBAGENT_OWNER_METADATA_KEY
            })
          ]
        : []),
      ...(threadId ? [createTrustedToolFilePreviewContextMiddleware(threadId)] : []),
      ...(mainTodos ? [mainTodos] : []),
      ...(mainFiles ? [mainFiles] : []),
      ...postFsToolDocStripMiddleware,
      // The filesystem middleware appends execute documentation dynamically;
      // run the transport denylist after it so the docs and tool disappear
      // together.
      ...mainToolDenylistMiddleware,
      ...(threadId ? [createTaskMmdMiddleware({ threadId, scope: "main" })] : []),
      createSkillHookContextMiddleware(filesystemBackend),
      ...(foregroundWorkBudget ? [createForegroundWorkBudgetMiddleware(foregroundWorkBudget)] : []),
      gradedToolConcurrencyMiddleware,
      // Parent-only: observe rejected/recovered task results, and gate the next model
      // after task results are checkpointed. Never share this queue with children.
      ...(subagentLifecycleMiddleware ? [subagentLifecycleMiddleware] : []),
      ...(toolHookMiddleware ? [toolHookMiddleware] : []),
      toolErrorMiddleware(observeTool),
      ...(mainSubagentsEnabled
        ? [
            stampSubagentOwnerMetadata(
              createSubAgentMiddleware({
                defaultModel: model,
                defaultTools: taskDefaultTools,
                defaultMiddleware: createSubagentMiddleware(),
                defaultInterruptOn: null,
                subagents: availableSubagents,
                generalPurposeAgent: false,
                systemPrompt: taskSystemPrompt
              } as Parameters<typeof createSubAgentMiddleware>[0]),
              soloTaskTraceManager,
              threadId,
              shellTaskBackend,
              multi
            )
          ]
        : []),
      // Refuse to END the turn on an invalid final message (empty reply after a
      // tool result, a length-truncated answer, a tool call the provider never
      // structured, a stream that EOF'd without a terminal event) or with the
      // model's own todo list still open. Placed immediately BEFORE the steer
      // queue: afterModel runs in REVERSE array order, so a message the user
      // typed into the running turn is injected first and outranks any recovery
      // prompt this gate would add. See turn-completion-integrity.ts.
      createTurnCompletionGateMiddleware({
        ownerRunToken: currentRunMessageQueueOwnerToken,
        get streamFinishReasons() {
          return repetition?.turn.loopEnabled ? repetition.streamFinishReasons : undefined
        },
        todoGateEnabled: mainTodosEnabled && turnCompletionTodoGateEnabled,
        onRecovery: onTurnCompletionRecovery,
        checkFinalDelivery,
        createRecoveryMessage: (threadId, messages, prompt) =>
          createPhysicalScopedGateRecoveryMessage(
            threadId,
            currentRunMessageQueueOwnerToken,
            messages,
            prompt
          )
      }),
      // Inject user messages steered into the running turn. Placed BEFORE
      // summarization (injected turns should participate in context management)
      // and BEFORE humanInTheLoop (a steered message must never race a pending
      // tool-approval interrupt). See createCurrentRunMessageQueueMiddleware.
      createCurrentRunMessageQueueMiddleware(
        currentRunMessageQueueOwnerToken,
        onPrimaryModelRequestState,
        (threadId, boundaryId, sourceId) => {
          const previous = getThreadMessageProviderOccurrencesBeforeUser(threadId, boundaryId, [
            sourceId
          ])
          return previous === undefined
            ? undefined
            : previous.find((entry) => entry.role === "assistant")?.provider_occurrence ?? 0
        },
        prepareLegacyScopedProviderHistory,
        repetition
          ? (reply) => {
              repetition.results?.clearHistory()
              // A guide after a completed answer starts a new step in the same turn.
              if (!repetition.turn.enabled || !reply || !repetition.turn.step) return
              const finish = readFinishSignal(reply) ?? repetition.streamFinishReasons.get(reply)
              if (finish !== "stop") return
              if (splitBotInlineReasoning(extractVisibleText(reply.content)).body.trim()) {
                repetition.turn.resetStep("user_input")
              }
            }
          : undefined
      ),
      ...(onBotDispatchFeedback ? [createBotDispatchFeedbackMiddleware(onBotDispatchFeedback)] : []),
      createCmbSummarizationMiddleware(mainSummarizationOptions),
      ...(threadId ? [createChatImageMiddleware(threadId, chatImageMessageScope, chatImageBudget)] : []),
      anthropicPromptCachingMiddleware({ unsupportedModelBehavior: "ignore" }),
      // Recover from malformed/truncated tool-call JSON (deepseek et al.): promote
      // invalid_tool_calls into normalized tool_calls (the guard middleware above
      // rejects them with a cause-targeted error before the tool runs), and strip
      // any already-poisoned raw tool call from the outgoing request so the
      // OpenAI-compatible API can't 400. Complementary to patchToolCalls below
      // (which only pairs NORMALIZED dangling calls).
      createMalformedToolCallRecoveryMiddleware(),
      createPatchToolCallsMiddleware(),
      ...skillsMiddlewareArray,
      ...memoryMiddlewareArray,
      ...(interruptOn ? [humanInTheLoopMiddleware({ interruptOn })] : []),
      ...customMiddleware,
      ...(openingReplyReminder ? [createOpeningReplyReminderMiddleware(foregroundWorkBudget?.checkFinal)] : []),
      ...outputStyleTurnReminderMiddleware,
      ...(toolStrategy !== "standard"
        ? [createToolStrategyTurnReminderMiddleware(toolStrategy, filesystemAccess, repetition?.results)]
        : []),
      ...systemPromptPreviewCaptureMiddleware,
      ...(mainAllowedToolNames !== undefined
        ? [createRuntimeToolAllowlistMiddleware(mainAllowedToolNames)]
        : []),
      ...(sideConversationMiddleware ? [sideConversationMiddleware] : []),
      ...(fileProgramMiddleware ? [fileProgramMiddleware] : []),
      ...(inlineDocumentMiddleware ? [inlineDocumentMiddleware] : []),
      // Last model wrapper: resends never re-enter the graph, preparation,
      // compaction, approval, or user-input middleware.
      ...(repetition ? [modelRepetition] : [])
    ],
    ...(responseFormat != null && { responseFormat }),
    contextSchema,
    checkpointer,
    store,
    name
  } as unknown as Parameters<typeof createAgent>[0])
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DeepAgent = ReactAgent<any>

/**
 * Generate the full system prompt for the agent.
 *
 * @param workspacePath - The workspace path the agent is operating in
 * @returns The complete system prompt
 */
function getShellInfo(windowsSandbox?: "none" | "unelevated" | "readonly" | "elevated"): {
  name: string
  isBashLike: boolean
  isPowerShell: boolean
} {
  const isSandboxed =
    process.platform === "win32" &&
    (windowsSandbox === "unelevated" ||
      windowsSandbox === "readonly" ||
      windowsSandbox === "elevated")
  const resolved = isSandboxed
    ? LocalSandbox.resolvedWindowsSandboxShell()
    : LocalSandbox.resolvedShell()
  const base = path
    .basename(resolved)
    .replace(/\.exe$/i, "")
    .toLowerCase()
  const isBashLike = ["bash", "sh", "zsh"].includes(base)
  const isPowerShell = ["pwsh", "powershell"].includes(base)
  return { name: base, isBashLike, isPowerShell }
}

/** Format a Date as local ISO-8601 with UTC offset, e.g. 2026-03-08T23:01:26+08:00 */
function formatLocalISO(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(date)
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? ""
  const local = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`
  // Compute UTC offset
  const utc = new Date(date.toLocaleString("en-US", { timeZone: "UTC" }))
  const loc = new Date(date.toLocaleString("en-US", { timeZone }))
  const offsetMin = Math.round((loc.getTime() - utc.getTime()) / 60_000)
  const sign = offsetMin >= 0 ? "+" : "-"
  const absMin = Math.abs(offsetMin)
  const oh = String(Math.floor(absMin / 60)).padStart(2, "0")
  const om = String(absMin % 60).padStart(2, "0")
  return `${local}${sign}${oh}:${om}`
}

function getRuntimeTimeContext(date: Date = new Date()): {
  timezone: string
  currentTime: string
} {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const currentTime = formatLocalISO(date, timezone)
  return {
    timezone,
    currentTime
  }
}

function renderRuntimeTimeContextLines(
  timeContext: ReturnType<typeof getRuntimeTimeContext>,
  options: { includeCurrentTime?: boolean; includeTimestampRule?: boolean } = {}
): string {
  const includeCurrentTime = options.includeCurrentTime ?? true
  const includeTimestampRule = includeCurrentTime && options.includeTimestampRule === true
  return [
    `- Timezone: ${timeContext.timezone}`,
    ...(includeCurrentTime ? [`- Current time: ${timeContext.currentTime}`] : []),
    ...(includeTimestampRule
      ? [
          "- Timestamp rule: Do not invent dates or timestamps. If a timestamp is useful, use the current time above; otherwise omit it."
        ]
      : [])
  ].join("\n")
}

function normalizeInjectedMarkdownHeadings(content: string, minLevel = 3): string {
  let inFence = false
  let fenceChar: "`" | "~" | null = null
  let fenceLength = 0

  return content
    .split("\n")
    .map((line) => {
      const fenceMatch = line.match(/^( {0,3})(`{3,}|~{3,})/)
      if (fenceMatch) {
        const marker = fenceMatch[2]
        const markerChar = marker[0] as "`" | "~"
        if (!inFence) {
          inFence = true
          fenceChar = markerChar
          fenceLength = marker.length
        } else if (markerChar === fenceChar && marker.length >= fenceLength) {
          inFence = false
          fenceChar = null
          fenceLength = 0
        }
        return line
      }

      if (inFence) return line

      return line.replace(
        /^( {0,3})(#{1,6})([ \t]+.+)$/,
        (_match: string, indent: string, hashes: string, rest: string) => {
          const normalizedLevel = Math.max(hashes.length, minLevel)
          return `${indent}${"#".repeat(normalizedLevel)}${rest}`
        }
      )
    })
    .join("\n")
}

function renderAgentsInstructionsPrompt(content: string): string {
  const normalizedContent = normalizeInjectedMarkdownHeadings(content).trim()
  if (!normalizedContent) return ""
  return `## AGENTS.md instructions\n\n<AGENTS_INSTRUCTIONS>\n${normalizedContent}\n</AGENTS_INSTRUCTIONS>`
}

function renderPluginPromptInject(content?: string): string | undefined {
  const normalizedContent = content?.trim()
  if (!normalizedContent) return undefined
  return `## Skills Runtime Context\n\n${normalizedContent}`
}

export function getSystemPrompt(
  workspacePath: string,
  windowsSandbox?: "none" | "unelevated" | "readonly" | "elevated",
  options: {
    botCommunication?: boolean
    botCollaboration?: boolean
    botTaskExecution?: boolean
    includeBackgroundExec?: boolean
    managedForegroundExec?: boolean
    notifiedBackgroundCommands?: boolean
    retainedBackgroundCommands?: boolean
    silentBackgroundServices?: boolean
    autoBackgroundHandoff?: boolean
    includeSubagents?: boolean
    includeMemory?: boolean
    includeCurrentTime?: boolean
    toolStrategy?: AgentToolStrategy
    filesystemAccess?: CoordinatorWorkerFilesystemAccess
    blockedToolNames?: Iterable<string>
    filesystemEnabled?: boolean
  } = {}
): string {
  const effectiveToolStrategy = resolveFilesystemToolStrategy(
    options.toolStrategy ?? "standard",
    options
  )
  const includeBackgroundExec = options.includeBackgroundExec ?? true
  const managedForegroundExec = options.managedForegroundExec === true
  const isWindows = process.platform === "win32"
  const platform = isWindows ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux"
  const { name: shell, isBashLike, isPowerShell } = getShellInfo(windowsSandbox)
  const examplePath = isWindows
    ? `${workspacePath}\\src\\index.ts`
    : `${workspacePath}/src/index.ts`

  const shellGuidance = isBashLike
    ? BASH_NULL_GUIDANCE
    : isPowerShell
      ? `- **CRITICAL: Commands run in PowerShell (not bash).** You MUST use PowerShell syntax:
  - Chain commands: use \`; \` instead of \`&&\` (PowerShell 5.1 does NOT support \`&&\`)
  - Logic operators: use \`-and\`, \`-or\` instead of \`&&\`, \`||\`
  - Environment variables: use \`$env:VAR\` instead of \`$VAR\`
  - Null redirect: use \`$null\` or \`Out-Null\` instead of \`/dev/null\`
  - Line continuation: use backtick \` instead of \`\\\`
  - Common equivalents: \`Get-ChildItem\` (ls), \`Get-Content\` (cat), \`Select-String\` (grep), \`Remove-Item\` (rm)
  - You may also use standard Windows commands: dir, type, findstr, del, copy, move, mkdir, rmdir
  - Python: use \`python\` instead of \`py\` (the \`py\` launcher depends on Windows registry which may not be accessible in sandbox)
  - NEVER use bash-specific syntax: $(), \${}, <<<, <(), 2>&1 |, [[ ]], etc.`
      : "- Use cmd.exe syntax for shell commands (e.g., dir instead of ls, type instead of cat)\n- Use && to chain commands, use ^ for line continuation, use %VAR% for environment variables"

  const timeContext = getRuntimeTimeContext()
  const timeContextLines = renderRuntimeTimeContextLines(timeContext, {
    includeCurrentTime: options.botCommunication ? false : options.includeCurrentTime
  })
  const workingDirSection = `
### System Environment
- Operating system: ${platform} (${process.arch})
- Default shell: ${shell}
${timeContextLines}
${shellGuidance}

### File System and Paths

**IMPORTANT - Path Handling:**
- All file paths use fully qualified absolute system paths
- The workspace root is: \`${workspacePath}\`
- Example: \`${examplePath}\`
${effectiveToolStrategy !== "standard" ? "- Inspect the workspace root with tools appropriate for the active tool strategy" : `- To list the workspace root, use \`ls("${workspacePath}")\``}
- Always use full absolute paths for all file operations
`

  const backgroundExecSection = !includeBackgroundExec
    ? ""
    : options.notifiedBackgroundCommands && options.retainedBackgroundCommands
      ? `
### Long-running commands

Use execute with run_in_background: true to keep working while a command runs. For finite builds/tests, leave notify_on_complete true: when waiting for the result, end the turn; the host resumes this same task with the real result before returning to its requester. Do not poll, restart, or claim completion at launch.
For a server/daemon needed during this task, set notify_on_complete: false. Continue with readiness checks and authorized tests while it runs; stop it when no longer needed. Its exit does not trigger another turn. Both modes remain host-tracked; do not detach the shell yourself.
`
      : options.notifiedBackgroundCommands
        ? `
### Long-running commands

Keep this Bot conversation available for new messages. Use execute with run_in_background: true for long-running commands. It returns a tracked task ID after acceptance; the host persists completion and wakes this conversation automatically. Do not use shell detachment, poll task_output or create another agent just to wait for a command.

After acceptance, briefly report what is pending and end this turn. New user messages can be handled while the command runs. When its result arrives, verify the actual output and deliver files or a concrete failure. A task ID is not a PID or proof of success; do not claim completion at launch. Short inspections may use foreground execute.
${options.silentBackgroundServices ? "For a server/daemon needed during this task, set notify_on_complete: false instead. Continue with readiness checks and authorized work while it runs; stop it when no longer needed. Its exit does not trigger another turn. Keep finite builds/tests on the default notification path; a service launch is not proof of readiness." : ""}
`
        : managedForegroundExec
          ? BACKGROUND_EXEC_MANAGED_GUIDANCE
          : options.autoBackgroundHandoff === false
            ? BACKGROUND_EXEC_OPT_IN_GUIDANCE
            : BACKGROUND_EXEC_GUIDANCE

  const sandboxSection =
    windowsSandbox === "readonly"
      ? `
### 只读沙箱模式

**重要提示：** 你正在只读沙箱环境中运行。
- 你可以自由读取磁盘上的所有文件。
- 普通权限下写入操作被禁止。以管理员身份运行时允许写入工作目录内的文件。
- 此模式适用于安全审查、代码分析等只读场景。
- 除非用户明确要求，否则避免执行写入操作，应以建议修改替代直接写入。
`
      : windowsSandbox === "elevated"
        ? `
### Elevated 沙箱模式

**重要提示：** 你正在 Elevated 沙箱环境中运行。
- 所有 shell 命令以独立沙箱用户身份执行，与当前用户完全隔离。
- 出站网络访问不再由本地沙箱额外阻断；是否可联网取决于当前机器和公司的网络策略。
- 你可以读写工作目录内的文件，但无法访问用户的个人目录（如 .ssh、.aws）。
- 如果命令因权限不足失败，不要反复重试，向用户说明限制即可。
`
        : ""

  const memorySection = options.includeMemory !== false ? MEMORY_SYSTEM_PROMPT : ""
  if (options.botCommunication) {
    // The parent can review a held result on its worker thread. Paths and the
    // current clock belong to the turn, not the shared model/tool prefix.
    return [options.botCollaboration ? BOT_COLLABORATION_PROMPT : BOT_COMMUNICATION_PROMPT,
      `Host environment: ${platform} (${process.arch}), shell ${shell}.`,
      sandboxSection, memorySection].filter(Boolean).join("\n\n")
  }
  return (
    workingDirSection +
    backgroundExecSection +
    sandboxSection +
    renderBaseSystemPrompt({
      includeSubagents: options.includeSubagents,
      // Bot groups and routines also run under the Bot scope without a task event.
      includeWorkbenchBrowserPriority: !options.botTaskExecution && !isBotRuntime(),
      toolStrategy: effectiveToolStrategy
    }) +
    memorySection
  )
}

// Per-thread checkpointer cache (LRU-bounded).
//
// sql.js loads each thread's whole DB into WASM memory, so an unbounded cache
// grew main-process memory monotonically as the user visited threads (measured:
// hundreds of MB across a few hundred threads). We keep the most-recently-used N
// and evict the rest by closing them — close() flushes to disk and frees the
// WASM heap. An evicted thread transparently reloads from disk on next access.
//
// Two safety rules:
//  - Recency: getCheckpointer re-inserts on access, so an actively-used thread is
//    always most-recently-used and never the eviction victim.
//  - Busy guard: a thread with a live agent run is never evicted. Closing a
//    checkpointer a run still holds could leave two SqlJsSaver instances writing
//    the same DB file. The guard is injected by the IPC layer (which owns the
//    activeRuns registry) to avoid a circular import.
const checkpointers = new Map<string, SqlJsSaver>()
const MAX_CACHED_CHECKPOINTERS = 12
const MAIN_THREAD_MAX_ROOT_CHECKPOINTS = 3
const MAIN_THREAD_MAX_FORK_BOUNDARY_CHECKPOINTS = 30
const MAIN_THREAD_MAX_FORK_BOUNDARY_BYTES = 48 * 1024 * 1024
// In-flight eviction closes, so getCheckpointer can wait one out before
// recreating an instance for the same thread (avoids reading a half-written DB).
const closingCheckpointers = new Map<string, Promise<void>>()
// Instance mirror of closingCheckpointers: a thread retirement must be able to
// POISON (retire()) an instance whose detached evict-close is still settling —
// the promise alone can't reach the object, and a held reference could
// otherwise re-initialize it after the close settles.
const closingInstances = new Map<string, SqlJsSaver>()
// Retires (thread deletion) get their OWN wait channel, separate from reusable
// closes: the pinned-skip in getCheckpointerInternal exists because a reusable
// close WAITS for pins (pin holder waiting for it would deadlock) — but a
// retire never waits for pins, so waiting on it is deadlock-free and MANDATORY
// even for pinned callers. Heartbeat pins before it fetches its checkpointer;
// with retires only in closingCheckpointers, its revive-then-get skipped the
// wait and could grab/create a saver alongside the old one's in-flight teardown.
const retiringCheckpointers = new Map<string, Promise<void>>()
const checkpointerPins = new Map<string, number>()
const checkpointerPinWaiters = new Map<string, Set<() => void>>()

// Threads deleted this process (tombstones). A retired thread must never get a
// NEW checkpointer: SqlJsSaver.setup() persists an empty snapshot, so even a
// late read path would resurrect the just-deleted .sqlite as an orphan.
// Prefix-aware — a dead parent buries its __worker__/__wf_ sub-threads too.
// Entries stay for the process lifetime (tiny, bounded); late writers cannot
// survive a restart, so in-memory-only is sufficient.
//
// CONTRACT for reused thread ids: user threads are uuids (never reused), but
// fixed-id service threads exist (heartbeat). Any code that legitimately
// RE-CREATES a thread record under a previously-deleted id MUST call
// reviveRetiredThread(threadId) first — otherwise the new incarnation is
// refused checkpointers until the app restarts.
const retiredThreadIds = new Set<string>()

// Retire epochs (mirrors run-store's disposal epochs): a saver that began
// initialize() BEFORE a delete is in no registry, so retire can't poison it —
// and if a revive (fixed-id recreation) lands before initialize() returns, the
// tombstone re-check alone passes and the PRE-DELETION-born saver would be
// cached as the new incarnation. The epoch captured before creation changes
// exactly when a retire happened in between, revive-immune. Prefix-aware via
// summation over dead ancestors.
const retiredThreadEpochs = new Map<string, number>()

function retireEpochOf(threadId: string): number {
  let epoch = 0
  for (const [dead, count] of retiredThreadEpochs) {
    if (threadId === dead || threadId.startsWith(`${dead}__`)) epoch += count
  }
  return epoch
}

/**
 * Lift the deletion tombstone for a thread id that is being legitimately
 * re-created (fixed-id service threads like heartbeat, or a future
 * id-preserving restore). The tombstone's job is to kill LATE writers of the
 * DELETED incarnation; a caller deliberately making a new DB record for the
 * same id supersedes it. Old poisoned saver instances stay poisoned (they
 * belong to the dead incarnation) — the revived id simply gets fresh ones.
 */
export function reviveRetiredThread(threadId: string): void {
  retiredThreadIds.delete(threadId)
}

function isRetiredThreadId(threadId: string): boolean {
  if (retiredThreadIds.has(threadId)) return true
  for (const dead of retiredThreadIds) {
    if (threadId.startsWith(`${dead}__`)) return true
  }
  return false
}

let isCheckpointerThreadBusy: (threadId: string) => boolean = () => false
/** Wire the "is this thread mid-run" predicate (from the IPC layer's activeRuns). */
export function setCheckpointerBusyGuard(fn: (threadId: string) => boolean): void {
  isCheckpointerThreadBusy = fn
}

function isCheckpointerPinned(threadId: string): boolean {
  return (checkpointerPins.get(threadId) ?? 0) > 0
}

/**
 * Keep a checkpointer resident for a multi-step operation. This complements the
 * active-run guard for background services that do not participate in activeRuns.
 */
export function pinCheckpointer(threadId: string): () => void {
  checkpointerPins.set(threadId, (checkpointerPins.get(threadId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (checkpointerPins.get(threadId) ?? 1) - 1
    if (next > 0) {
      checkpointerPins.set(threadId, next)
      return
    }
    checkpointerPins.delete(threadId)
    const waiters = checkpointerPinWaiters.get(threadId)
    checkpointerPinWaiters.delete(threadId)
    waiters?.forEach((resolve) => resolve())
    evictIdleCheckpointers()
  }
}

function waitForCheckpointerPins(threadId: string): Promise<void> {
  if (!isCheckpointerPinned(threadId)) return Promise.resolve()
  return new Promise((resolve) => {
    const waiters = checkpointerPinWaiters.get(threadId) ?? new Set<() => void>()
    waiters.add(resolve)
    checkpointerPinWaiters.set(threadId, waiters)
  })
}

async function waitForCheckpointerClose(threadId: string): Promise<void> {
  for (;;) {
    const pendingClose = closingCheckpointers.get(threadId)
    if (!pendingClose) return
    try {
      await pendingClose
    } catch {
      // best-effort; a following iteration can observe any replacement close
    }
  }
}

async function waitForCheckpointerRetire(threadId: string): Promise<void> {
  for (;;) {
    const pendingRetire = retiringCheckpointers.get(threadId)
    if (!pendingRetire) return
    try {
      await pendingRetire
    } catch {
      // best-effort; a following iteration can observe any replacement retire
    }
  }
}

/** Close least-recently-used checkpointers beyond the cap, skipping busy threads. */
function evictIdleCheckpointers(): void {
  if (checkpointers.size <= MAX_CACHED_CHECKPOINTERS) return
  // Map iterates in insertion order; getCheckpointer re-inserts on access, so the
  // front entries are the least-recently-used.
  for (const [threadId, checkpointer] of checkpointers) {
    if (checkpointers.size <= MAX_CACHED_CHECKPOINTERS) break
    if (isCheckpointerThreadBusy(threadId)) continue
    if (isCheckpointerPinned(threadId)) continue
    // RULE, not a name list: NO sub-thread (coordinator `__worker__`, workflow
    // `__wf_`, any future `<parent>__<role>` id) participates in LRU. Sub-agents
    // hold their saver instance for the whole run WITHOUT registering in the IPC
    // busy guard, so evicting one mid-run orphans a live writer: the held
    // instance re-initializes on its next put() and keeps writing untracked by
    // this map — its own cleanup then closes nothing, and a late debounced save
    // resurrects the just-deleted file. Sub-threads are transient and closed by
    // their explicit per-run cleanup instead. (The old `__worker__`-only special
    // case missed `__wf_` and produced exactly that bug.)
    if (threadId.includes("__")) continue
    checkpointers.delete(threadId)
    // NOTE: only free the checkpointer here. Unlike closeCheckpointer (thread
    // deletion), eviction is pure cache management — the thread still exists, so
    // sibling state like approvalStores (a pending approval on an idle thread)
    // must NOT be dropped.
    // Detached so the run that triggered eviction isn't blocked on disk flushes;
    // tracked in closingCheckpointers so a re-fetch waits it out.
    const closing = checkpointer
      .close()
      .catch((e) => console.warn(`[Runtime] evict checkpointer close failed for ${threadId}:`, e))
      .finally(() => {
        if (closingCheckpointers.get(threadId) === closing) closingCheckpointers.delete(threadId)
        if (closingInstances.get(threadId) === checkpointer) closingInstances.delete(threadId)
      })
    closingCheckpointers.set(threadId, closing)
    closingInstances.set(threadId, checkpointer)
  }
}

// ─────────────────────────────────────────────────────────
// Tool-call counter: track how many tool calls have been made
// in each thread during the current session. Used to trigger
// the skill-evolution nudge after SKILL_EVOLUTION_THRESHOLD calls.
// ─────────────────────────────────────────────────────────

/** Returns the current skill-evolution threshold from persistent storage. */
export function getSkillEvolutionThreshold(): number {
  return getStoredSkillEvolutionThreshold()
}

/** Returns the current skill-evolution conversation-turn threshold from persistent storage. */
export function getSkillEvolutionTurnThreshold(): number {
  return getStoredSkillEvolutionTurnThreshold()
}

/** Per-thread tool-call counters (in-memory, reset on app restart) */
const _threadToolCallCounts = new Map<string, number>()

export function incrementToolCallCount(threadId: string): number {
  const prev = _threadToolCallCounts.get(threadId) ?? 0
  const next = prev + 1
  _threadToolCallCounts.set(threadId, next)
  return next
}

export function getToolCallCount(threadId: string): number {
  return _threadToolCallCounts.get(threadId) ?? 0
}

export function resetToolCallCount(threadId: string): void {
  _threadToolCallCounts.delete(threadId)
}

/**
 * Threads that need the skill-evolution nudge injected on the NEXT invocation.
 * Used when auto-propose is disabled and we want the agent to decide itself.
 */
const _pendingNudgeThreads = new Set<string>()

export function scheduleSkillNudge(threadId: string): void {
  _pendingNudgeThreads.add(threadId)
}

/** Returns and clears the nudge flag for the given thread. */
export function consumeSkillNudge(threadId: string): boolean {
  const had = _pendingNudgeThreads.has(threadId)
  _pendingNudgeThreads.delete(threadId)
  return had
}

async function getCheckpointerInternal(
  threadId: string,
  waitForPendingClose: boolean,
  mutationOwner?: AbortSignal
): Promise<SqlJsSaver> {
  // Tombstone gate: never create (or hand out) a checkpointer for a deleted
  // thread — SqlJsSaver.setup() persists an empty snapshot, so a late caller
  // would materialize an orphan .sqlite for a thread that no longer exists.
  if (isRetiredThreadId(threadId)) {
    throw new Error(`[Runtime] Thread is deleted; checkpointer refused: ${threadId}`)
  }
  // An in-flight retire must be waited out UNCONDITIONALLY — pinned callers
  // included (see retiringCheckpointers: retire never waits pins, so this
  // cannot deadlock). Only reachable for a revived id (the tombstone check
  // above throws otherwise), i.e. heartbeat's pin-then-get sequence.
  await waitForCheckpointerRetire(threadId)
  if (waitForPendingClose && !isCheckpointerPinned(threadId)) {
    await waitForCheckpointerClose(threadId)
  }
  const cached = checkpointers.get(threadId)
  if (cached) {
    // Refresh LRU recency: move to the most-recently-used (end) position.
    checkpointers.delete(threadId)
    checkpointers.set(threadId, cached)
    return cached
  }
  const bornRetireEpoch = retireEpochOf(threadId)
  const releaseCheckpointOpen = pinForegroundCheckpointOpen(threadId)
  try {
    await preemptBackgroundThreadMutation(threadId, mutationOwner)
    if (isRetiredThreadId(threadId) || retireEpochOf(threadId) !== bornRetireEpoch) {
      throw new Error(`[Runtime] Thread was deleted while waiting to open its checkpoint: ${threadId}`)
    }
    const opened = checkpointers.get(threadId)
    if (opened) return opened
    const dbPath = getThreadCheckpointPath(threadId)
    const isSubThreadCheckpoint = threadId.includes("__")
    const checkpointer = new SqlJsSaver(dbPath, undefined, {
      maxRootCheckpoints: isSubThreadCheckpoint ? 1 : MAIN_THREAD_MAX_ROOT_CHECKPOINTS,
      maxRootForkBoundaryCheckpoints: isSubThreadCheckpoint
        ? 0
        : MAIN_THREAD_MAX_FORK_BOUNDARY_CHECKPOINTS,
      maxRootForkBoundaryBytes: isSubThreadCheckpoint ? 0 : MAIN_THREAD_MAX_FORK_BOUNDARY_BYTES,
      maxNonRootCheckpoints: 1,
      readLegacyToolReplaySources: isSubThreadCheckpoint ? undefined : (id) =>
        new Set(getLegacyImportedToolOccurrenceSources(id, true).keys()),
      recoverMissingCheckpointMessages: isSubThreadCheckpoint
        ? undefined
        : recoverMainCheckpointMessages
    })
    await checkpointer.initialize()
    // Re-check AFTER the awaits above: a deletion landing while this instance
    // was initializing scans the three registries, but this instance is in none
    // of them yet — caching it would hand a live, writable saver for a deleted
    // thread (setup() has already queued an async persist). The tombstone check
    // alone is NOT enough: a revive (fixed-id recreation) landing before
    // initialize() returned clears it, yet this saver was born of the PREVIOUS
    // incarnation — the retire epoch catches that, revive-immune.
    if (isRetiredThreadId(threadId) || retireEpochOf(threadId) !== bornRetireEpoch) {
      await checkpointer.retire()
      // initialize() may itself have WRITTEN to disk before this check:
      // openRecoveredSqliteDatabase persists a recovered .bak/.tmp back to the
      // live .sqlite, and the deletion's purge has already swept. retire() only
      // gates FUTURE writes — re-sweep the recovery's write here, so the dead
      // incarnation's transcript can't bleed into a revived id across a crash.
      //
      // BEST-EFFORT MITIGATION, not an ownership proof (accepted residual): a
      // cached entry does mean a revived saver owns the file (skip), but the
      // converse is heuristic — a revived saver can itself be mid-initialize and
      // not cached yet, and this sweep could then eat its files. That residual
      // is bounded: during its own init the new incarnation can hold NO user
      // data on disk (post-purge there is nothing to recover, and new content
      // only arrives via put() after init; its in-memory db is authoritative and
      // any next write rewrites the whole file). Strictly closing the window
      // needs an init-in-flight lease — declined per ROI for a five-condition
      // race with bounded, self-healing fallout.
      if (isRetiredThreadId(threadId) || !checkpointers.has(threadId)) {
        try {
          deleteThreadCheckpoint(threadId)
        } catch (e) {
          console.warn(`[Runtime] post-refusal checkpoint re-sweep failed for ${threadId}:`, e)
        }
      }
      throw new Error(`[Runtime] Thread was deleted during checkpointer init; refused: ${threadId}`)
    }
    checkpointers.set(threadId, checkpointer)
    evictIdleCheckpointers()
    return checkpointer
  } finally {
    releaseCheckpointOpen()
  }
}

export async function getCheckpointer(threadId: string): Promise<SqlJsSaver> {
  return getCheckpointerInternal(threadId, true)
}

export async function withCheckpointer<T>(
  threadId: string,
  operation: (checkpointer: SqlJsSaver) => Promise<T>,
  mutationOwner?: AbortSignal
): Promise<T> {
  await waitForCheckpointerClose(threadId)

  // No await between the close check and pin acquisition: an explicit close
  // either precedes us (and was awaited) or observes this pin and waits for it.
  const release = pinCheckpointer(threadId)
  try {
    const checkpointer = await getCheckpointerInternal(threadId, false, mutationOwner)
    return await operation(checkpointer)
  } finally {
    release()
  }
}

export async function closeCheckpointer(threadId: string): Promise<void> {
  const previousClose = closingCheckpointers.get(threadId)
  // Mirror the instance SYNCHRONOUSLY (like the evict path): a thread
  // retirement arriving while this close is still waiting (previous close,
  // pins) must be able to poison the instance — the async body only removes it
  // from `checkpointers` after those waits, and once the close settles the
  // mirror entry is gone again, so registering any later would leave a window
  // where retire can reach it through neither map. The map entry cannot be
  // swapped under us meanwhile: getCheckpointer waits out the pending close we
  // register below before creating a replacement.
  const instanceAtCall = checkpointers.get(threadId)
  if (instanceAtCall) closingInstances.set(threadId, instanceAtCall)
  const closing = (async () => {
    if (previousClose) await previousClose
    await waitForCheckpointerPins(threadId)
    const checkpointer = checkpointers.get(threadId)
    if (checkpointer) {
      checkpointers.delete(threadId)
      await checkpointer.close()
    }
    approvalStores.delete(threadId)
  })().finally(() => {
    const stillOwnsClose = closingCheckpointers.get(threadId) === closing
    if (stillOwnsClose) closingCheckpointers.delete(threadId)
    // Mirror cleanup must ALSO verify close ownership, not just the instance:
    // two overlapping closes of the SAME saver register the same instance
    // value, and the first to settle would otherwise remove the mirror entry
    // the still-in-flight second close (and a concurrent retire's poisoning)
    // depends on. Complementary case: when WE own the channel but started with
    // instanceAtCall undefined (the predecessor had already emptied the map),
    // the predecessor deferred its mirror cleanup to us — sweep the stale
    // entry, or the closed saver object is retained for the process lifetime.
    // (Only close-deferred entries can be present here: evict and retire both
    // clean their own mirror registrations on settle.)
    if (stillOwnsClose && (!instanceAtCall || closingInstances.get(threadId) === instanceAtCall)) {
      closingInstances.delete(threadId)
    }
  })
  closingCheckpointers.set(threadId, closing)
  await closing
}

export async function cleanupChildRuntimeResources(
  threadId: string
): Promise<PromiseSettledResult<void>[]> {
  await LocalSandbox.cancelBackgroundTasksAndWait(threadId)
  return Promise.allSettled([
    LocalSandbox.revokeGrantedAclsForRun(threadId),
    closeCheckpointer(threadId)
  ])
}

/**
 * THE deletion primitive for checkpointer lifecycle: permanently retire the
 * thread's checkpointer AND every sub-thread's (`__worker__`, `__wf_`, any
 * future `<parent>__<role>` id). Must run BEFORE the disk sweeps — a writer
 * that outlived its cancellation (hung subagent past cancelAndWait's timeout)
 * could otherwise flush a late snapshot and resurrect the just-deleted files.
 *
 * Unlike closeCheckpointer (reusable close for a still-existing thread), this:
 *  - tombstones FIRST (synchronously), so no interleaved caller can create a
 *    fresh instance while we await the teardown;
 *  - poisons instances via retire() — a held reference (the compiled graph
 *    keeps its saver for the whole run) can never re-initialize and write again;
 *  - also poisons instances whose detached LRU-evict close is still settling
 *    (closingInstances), then awaits those closes so no in-flight rename can
 *    land after the sweep;
 *  - deliberately does NOT wait for pins ITSELF: retire() makes a late
 *    operation fail fast instead of resurrecting, and "error on a deleted
 *    thread" is the correct semantics — waiting could hang deletion behind a
 *    wedged writer. (Precise caveat: awaiting an in-flight reusable close CAN
 *    transitively wait on that close's own pin wait — bounded by the pinned
 *    operation's duration, and safe either way: the instance is mirrored in
 *    closingInstances at close start, so it gets poisoned when we resume.)
 */
export async function retireThreadCheckpointers(threadId: string): Promise<void> {
  retiredThreadIds.add(threadId)
  retiredThreadEpochs.set(threadId, (retiredThreadEpochs.get(threadId) ?? 0) + 1)
  const prefix = `${threadId}__`
  const matches = (id: string): boolean => id === threadId || id.startsWith(prefix)
  const ids = new Set<string>(
    [...checkpointers.keys(), ...closingCheckpointers.keys(), ...closingInstances.keys()].filter(
      matches
    )
  )
  // The exact parent id ALWAYS gets a retiring entry — even with nothing
  // cached. A fixed-id reviver (heartbeat) synchronizes on this channel, and
  // its post-revive getCheckpointer resumes the moment the per-id chain
  // settles — BEFORE the caller's own continuation gets to sweep the disk. An
  // empty registry would leave no entry at all, and a warm-wasm, sync-fs init
  // could then load the dead incarnation's bytes from the not-yet-swept file.
  // The chain therefore hot-sweeps the parent's durable files itself before
  // settling (deep purge for quarantine archives still runs in threads:delete).
  ids.add(threadId)
  // allSettled, NOT all: one rejecting retire() must not make this resolve
  // early while sibling teardowns are still in flight — the caller sweeps the
  // disk right after, and an unsettled sibling's in-flight close could late-
  // rename a file back AFTER the sweep. Every id must settle before we return.
  const settled = await Promise.allSettled(
    Array.from(ids).map((id) => {
      // Grab the evict-closing instance BEFORE awaiting its close settles (the
      // settle handler removes it from the map), so it can still be poisoned.
      const previousClose = closingCheckpointers.get(id)
      const closingInstance = closingInstances.get(id)
      const retiring = (async () => {
        // Poison FIRST — retire() sets the write-gate flag synchronously at
        // call, so even while we wait out an in-flight close, no NEW write
        // iteration can start on that instance. Handled at creation: a fast
        // rejection must not become an unhandled rejection while we're still
        // awaiting the previous close below.
        const closingInstanceRetire = closingInstance
          ? closingInstance
              .retire()
              .catch((e) => console.warn(`[Runtime] closing-instance retire failed for ${id}:`, e))
          : null
        // A rejected prior close must NOT skip the poisoning below — log and
        // keep going; the sweep ordering only needs the close's in-flight
        // WRITE to have settled, which awaiting the (settled-or-rejected)
        // promise provides either way.
        if (previousClose) {
          await previousClose.catch((e) =>
            console.warn(`[Runtime] prior close failed during retire of ${id}:`, e)
          )
        }
        if (closingInstanceRetire) await closingInstanceRetire
        const checkpointer = checkpointers.get(id)
        if (checkpointer) {
          checkpointers.delete(id)
          await checkpointer.retire()
        }
        if (id === threadId) {
          // Writers above are drained/poisoned — sweep the parent's durable
          // files BEFORE this entry settles, so anyone waiting on the retiring
          // channel resumes to a clean disk.
          try {
            deleteThreadCheckpoint(id)
          } catch (e) {
            console.warn(`[Runtime] in-retire checkpoint sweep failed for ${id}:`, e)
          }
        }
      })().finally(() => {
        if (closingCheckpointers.get(id) === retiring) closingCheckpointers.delete(id)
        if (retiringCheckpointers.get(id) === retiring) retiringCheckpointers.delete(id)
        // The superseded close's finally deliberately skips mirror cleanup
        // once we took close ownership — so the mirror entry is OURS to clear,
        // or the closed saver object leaks in closingInstances for the process
        // lifetime.
        if (closingInstance && closingInstances.get(id) === closingInstance) {
          closingInstances.delete(id)
        }
      })
      // Register synchronously, before any await, in BOTH channels: the
      // closing map keeps ordinary close/getCheckpointer chaining intact, and
      // the retiring map is the pin-immune wait a revived fixed-id caller
      // (heartbeat pins BEFORE fetching) is required to honor.
      closingCheckpointers.set(id, retiring)
      retiringCheckpointers.set(id, retiring)
      return retiring
    })
  )
  for (const result of settled) {
    if (result.status === "rejected") {
      console.warn(
        `[Runtime] a checkpointer retire failed during thread retirement:`,
        result.reason
      )
    }
  }
  // Independent of checkpointer presence: an approval store can exist for a
  // thread whose checkpointer was already evicted/never cached.
  for (const id of Array.from(approvalStores.keys()).filter(matches)) {
    approvalStores.delete(id)
  }
}

// Get the model instance from custom model configuration
// ─── Custom fetch with unified retry ────────────────────────────────────────
// Single source of truth for same-model retry logic. SDK-level retry is
// disabled (maxRetries: 0) so this is the only layer that retries.

const DEFAULT_RETRY_MAX_ATTEMPTS = MODEL_RETRY_DEFAULT_COUNT + 1
const RETRY_BASE_DELAY_MS = 1000
const MANAGED_MODEL_RETRY_MINUTES = 60

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"))
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException("Aborted", "AbortError"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function computeBackoffDelay(attempt: number): number {
  if (attempt > MODEL_RETRY_EXPONENTIAL_COUNT) return MODEL_RETRY_FIXED_DELAY_MS
  // attempt is 1-based (1 = before first retry).
  const base = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1)
  return Math.round(base * (1 + Math.random()))
}

export type { FetchErrorInfo } from "../models/model-fetch-error"

/** Request retry context and progress callbacks shared by the turn's models. */
export interface ModelRetryHooks {
  /** A managed turn can outlive the run when the user stops automatic progression. */
  isManagedSession?: () => boolean
  onRetry?: (info: ModelRetryInfo) => void
  onHttpAttempt?: (observation: DesignHttpObservation) => void
  /** Called when a retry attempt succeeds (fetch returns a non-retryable response).
   *  The UI should clear the retry indicator immediately on this callback. */
  /** Called just before the retry request is sent. */
  onRetryStart?: (info: ModelRetryInfo) => void
  /** Called when the retry sequence ends. */
  onRetrySuccess?: () => void
  /** Called when a non-retryable error HTTP response (>= 400) is about to be
   *  handed back to the SDK. Carries the raw body so the upper layer can show
   *  the real reason regardless of the body schema. */
  onFetchError?: (info: FetchErrorInfo) => void
}

// A parent, worker and compaction request may share the same UI hooks. Keep the
// latest notice visible until its request ends, then restore any other active one.
const visibleModelRetries = new WeakMap<ModelRetryHooks, Set<ModelRetryInfo>>()

function publishModelRetry(hooks: ModelRetryHooks, info: ModelRetryInfo): void {
  if (info.phase === "requesting") hooks.onRetryStart?.(info)
  else hooks.onRetry?.(info)
}

function normalizeLailasInputOverflow(response: Response, rawBody: string): Response {
  try {
    const envelope = JSON.parse(rawBody)
    if (
      envelope?.returnCode !== LAILAS_INPUT_ERROR_RETURN_CODE ||
      envelope.error != null ||
      typeof envelope.errorMsg !== "string"
    ) return response

    const error = parseLailasErrorDetail(envelope.errorMsg)?.error
    if (
      error?.code !== 400 ||
      error.param !== "input_tokens" ||
      typeof error.message !== "string" ||
      !contextWindowFromError(error.message) ||
      !/\byour prompt contains (?:at least )?[\d,]+ input tokens\b/i.test(error.message)
    ) return response

    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.set("content-type", "application/json")
    return new Response(JSON.stringify({ ...envelope, error }), {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  } catch {
    return response
  }
}

async function readModelErrorBody(response: Response): Promise<string | undefined> {
  try {
    return await response.clone().text()
  } catch {
    // Leave the original response available to the SDK.
    return undefined
  }
}

/**
 * Build a retrying fetch wrapper. Retries on:
 *   - Network errors thrown by fetch
 *   - HTTP errors allowed by the shared isRetryableStatus policy
 *   - Explicit HTTP status overrides, subject to the gateway's error classification
 *   - HTTP 485 with the gateway's LAILGW0429 rate-limit returnCode
 *   - Per-attempt timeout (half-open / stalled connection guard)
 * Does NOT retry on:
 *   - Parent signal abort (user cancelled) — propagated immediately
 *   - 2xx (including streaming 200 — returned immediately)
 *   - Non-retryable HTTP errors — bubbled up to failover layer
 *
 * Each attempt creates its own AbortController so a timeout on one attempt
 * does not poison the next one (avoids the "stuck signal" pitfall that
 * happens when SDK-level timeout aborts the shared signal).
 */
interface FrozenDeliveryObserver {
  generation?: { threadId: string; turn: { runs?: number } }
  projectingImage?: () => boolean
  previouslyConfirmed?: boolean
  mode?: ReturnType<typeof attachmentRequestImageMode>
  attempt?: () => void
  confirmed?: () => void
  rejected?: (status: number) => void
}

export function createRetryingFetch(
  hooks?: ModelRetryHooks,
  maxAttempts: number = DEFAULT_RETRY_MAX_ATTEMPTS,
  capture?: { threadId?: string; allowImages?: boolean; imageInputLimits?: ImageInputLimits
    validateImageAccess?: (headers: Headers) => void; purpose?: string; delivery?: FrozenDeliveryObserver },
  beforeAttempt?: () => Response | undefined
): typeof fetch {
  let deliveryConfirmed = capture?.delivery?.previouslyConfirmed === true
  let deliveryInFlight = false
  return async (input, init) => {
    const delivery = deliveryConfirmed ? undefined : capture?.delivery
    if (delivery && deliveryInFlight)
      throw new Error("先前的附件投递结果待核对，请检查原提交")
    const body = typeof init?.body === "string" ? init.body : undefined
    const observe = (observation: Omit<DesignHttpObservation, "body" | "purpose">) => {
      try { hooks?.onHttpAttempt?.({
        body: capture?.delivery ? undefined : body, purpose: capture?.purpose, ...observation
      }) }
      catch { /* Diagnostic hooks must never interfere with the request. */ }
    }
    const imageRequest = inspectImageRequest(init?.body,
      capture?.allowImages === true &&
        (capture.delivery?.mode !== "text" || capture.delivery.projectingImage?.() === true),
      capture?.imageInputLimits)
    if (imageRequest?.rejection) {
      observe({ attempt: 0, status: 400, elapsedMs: 0, code: "image_request" })
      return imageRequest.rejection
    }
    const validateAccess = imageRequest || capture?.delivery ? capture?.validateImageAccess : undefined
    const parentSignal = init?.signal === undefined && input instanceof Request
      ? input.signal
      : init?.signal ?? undefined
    const settings = getStoredModelRetrySettings()
    const retryCount = (count: number | null | undefined): number | undefined =>
      count === MODEL_RETRY_UNLIMITED && settings.unlimitedTimeoutMinutes === null ? undefined : count ?? undefined
    const defaultMaxRetries = retryCount(settings.maxRetries) ?? Math.max(0, maxAttempts - 1)
    const retryPolicy = (status?: number) => {
      // Tool follow-ups and summaries can still contain the original attachment.
      // A first-turn receipt never authorizes automatic retransmission.
      if (capture?.delivery) return { managed: false, maxRetries: 0, timeoutMinutes: null, override: false }
      if (hooks?.isManagedSession?.()) {
        return {
          managed: true,
          maxRetries: MODEL_RETRY_UNLIMITED,
          timeoutMinutes: MANAGED_MODEL_RETRY_MINUTES,
          override: false
        }
      }
      const rule = status === undefined ? undefined : settings.statusOverrides[status]
      const limit = typeof rule === "object" ? MODEL_RETRY_UNLIMITED : retryCount(rule)
      return {
        managed: false,
        maxRetries: limit ?? defaultMaxRetries,
        timeoutMinutes:
          typeof rule === "object" ? rule.timeoutMinutes : settings.unlimitedTimeoutMinutes,
        override: limit !== undefined
      }
    }
    let pendingRetry: ModelRetryInfo | undefined
    let firstRetryAt: number | undefined
    let deadlineAt: number | undefined
    let activeTimeoutMinutes: number | undefined
    let lastHttpFailure: { status: number; requestId?: string } | undefined

    const showRetry = (info: ModelRetryInfo): void => {
      if (hooks) {
        const active = visibleModelRetries.get(hooks) ?? new Set<ModelRetryInfo>()
        if (pendingRetry) active.delete(pendingRetry)
        active.add(info)
        visibleModelRetries.set(hooks, active)
      }
      pendingRetry = info
      if (hooks) publishModelRetry(hooks, info)
    }
    const clearRetry = (): void => {
      if (!hooks || !pendingRetry) return
      const active = visibleModelRetries.get(hooks)
      if (!active) return
      const wasVisible = Array.from(active).at(-1) === pendingRetry
      active.delete(pendingRetry)
      pendingRetry = undefined
      if (!wasVisible) return
      const previous = Array.from(active).at(-1)
      if (previous) publishModelRetry(hooks, previous)
      else {
        visibleModelRetries.delete(hooks)
        hooks.onRetrySuccess?.()
      }
    }
    const captureError = (response: Response, detail: FetchErrorInfo): Response => {
      hooks?.onFetchError?.(detail)
      return recordModelFetchError(response, detail)
    }
    const retryTimeExpired = (): boolean => deadlineAt !== undefined && Date.now() >= deadlineAt
    const retryTimeoutResponse = (): Response => {
      clearRetry()
      const status = lastHttpFailure?.status ?? 504
      const requestId = lastHttpFailure?.requestId
      const rawBody = JSON.stringify({
        error: {
          code: "model_retry_time_limit_exceeded",
          message: `模型重试已达到最长时限（${activeTimeoutMinutes} 分钟）。`
        }
      })
      return captureError(new Response(rawBody, {
        status,
        headers: { "content-type": "application/json", ...(requestId && { "x-request-id": requestId }) }
      }), { status, requestId, rawBody })
    }

    const setRetryDeadline = (policy: ReturnType<typeof retryPolicy>): void => {
      const { maxRetries, timeoutMinutes } = policy
      if (
        firstRetryAt !== undefined &&
        maxRetries === MODEL_RETRY_UNLIMITED &&
        timeoutMinutes !== null
      ) {
        activeTimeoutMinutes = timeoutMinutes
        deadlineAt = firstRetryAt + timeoutMinutes * 60_000
      } else {
        activeTimeoutMinutes = undefined
        deadlineAt = undefined
      }
    }
    const waitBeforeRetry = async (
      attempt: number,
      policy: ReturnType<typeof retryPolicy>,
      reason: string,
      httpFailure?: typeof lastHttpFailure
    ): Promise<boolean> => {
      const now = Date.now()
      firstRetryAt ??= now
      const { maxRetries } = policy
      setRetryDeadline(policy)
      lastHttpFailure = httpFailure
      const retryAt = now + computeBackoffDelay(attempt)
      const delayMs = Math.max(0, Math.min(retryAt, deadlineAt ?? retryAt) - now)
      console.warn(`[Runtime] fetch ${reason}, retry ${attempt}/${maxRetries} after ${delayMs}ms`)
      if (delayMs === 0) return true
      showRetry({ attempt, maxRetries, reason, delayMs, phase: "waiting", retryAt, deadlineAt })
      await sleep(delayMs, parentSignal)
      // Stopping managed mode keeps the chat alive. Check its own limit before sending again.
      if (!policy.managed) return true
      const current = retryPolicy(httpFailure?.status)
      if (current.managed) return true
      setRetryDeadline(current)
      if (pendingRetry) Object.assign(pendingRetry, { maxRetries: current.maxRetries, deadlineAt })
      return current.maxRetries === MODEL_RETRY_UNLIMITED || attempt <= current.maxRetries
    }

    // Capture the raw error body before the SDK consumes it. The OpenAI SDK only
    // preserves a body that matches the `{error:{…}}` envelope, so for custom
    // gateway codes (480/485/…) or non-OpenAI bodies this clone is the only place
    // the real reason survives. Called both for non-retryable statuses and when
    // the retry budget is exhausted.
    const readFailure = capture?.delivery || imageRequest ? readFileErrorBody : readModelErrorBody
    const prepareErrorResponse = async (
      res: Response,
      capturedBody?: Promise<string | undefined>,
      upstreamImage = Boolean(imageRequest)
    ): Promise<Response> => {
      parentSignal?.throwIfAborted()
      const rawBody = await (capturedBody ?? (upstreamImage || capture?.delivery ? readFileErrorBody(res) : readModelErrorBody(res)))
      parentSignal?.throwIfAborted()
      const failure = { status: res.status, responseBody: rawBody }
      const overflow = isCmbContextOverflow(failure)
      const limit = overflow ? contextWindowFromError(rawBody) : undefined
      const overflowMessage = "当前任务上下文超过最大限度" + (limit ? ` (maximum context length is ${limit} tokens)` : "")
      if (upstreamImage || capture?.delivery || (rawBody && /data:image\//i.test(rawBody))) {
        // Some gateways echo the bare encoded pixels without a data URL prefix.
        // Keep the recovery signal and numeric limit, never the upstream error text.
        const quotaStatus = getMaodouQuotaStatus(failure, { status: res.status, rawBody })
        const stage = fileRequestStage(body, capture?.purpose)
        const message = fileRequestError(res.status, rawBody, stage, overflow ? overflowMessage : undefined)
        const code = overflow
          ? "context_length_exceeded"
          : quotaStatus ? `XCDZB${quotaStatus}` : MODEL_IMAGE_REQUEST_FAILED_CODE
        const safeBody = JSON.stringify({ error: { code, message } })
        return captureError(new Response(safeBody, {
          status: res.status === 304 ? 502 : res.status,
          headers: { "content-type": "application/json" }
        }), { status: res.status, rawBody: safeBody, requestId: maskedRequestId(res.headers), fileRequest: true })
      }
      const requestId = res.headers.get("x-request-id") ?? undefined
      const detail = { status: res.status, requestId, rawBody }
      if (!overflow || !rawBody) return captureError(res, detail)
      // LangChain only receives the SDK's nested error. Preserve a recognized
      // provider envelope when possible, otherwise carry the compaction signal across.
      let envelope: { error?: unknown; returnCode?: unknown } | null = null
      try {
        envelope = JSON.parse(rawBody)
      } catch {
        // A gateway can return a plain-text overflow message.
      }
      if (isCmbContextOverflow(envelope?.error)) return captureError(res, detail)
      if (res.status === 485 && !isGatewayContextOverflow(failure) &&
          !isCmbContextOverflow({ code: envelope?.returnCode })) {
        // Embedded LAILAS diagnostics can mention context length in an unrelated
        // parameter error. Only the validated request-overflow shape is actionable.
        return captureError(normalizeLailasInputOverflow(res, rawBody), detail)
      }
      const headers = new Headers(res.headers)
      headers.delete("content-length")
      headers.delete("content-encoding")
      headers.set("content-type", "application/json")
      return captureError(Response.json({ error: { code: "context_length_exceeded", message: overflowMessage } }, {
        status: res.status, statusText: res.statusText, headers
      }), detail)
    }

    for (let attempt = 1; ; attempt++) {
      if (parentSignal?.aborted) {
        clearRetry()
        parentSignal.throwIfAborted()
      }
      if (retryTimeExpired()) return retryTimeoutResponse()
      try {
        validateAccess?.(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)))
      } catch (error) {
        clearRetry()
        const message = error instanceof FileAccessError ? error.message : capture?.delivery
          ? "附件接收端或读取权限已改变，请重新确认" : "当前任务的图片读取权限已失效"
        return Response.json({ error: { message } }, { status: 403 })
      }
      // Backoff can cross the closing boundary even on an already created model.
      const rejection = beforeAttempt?.()
      if (rejection) {
        const response = await prepareErrorResponse(rejection, undefined, false)
        clearRetry()
        return response
      }

      // Per-attempt controller: fresh each iteration so a timeout on attempt N
      // does not leak into attempt N+1. Parent (user cancel) is forwarded in
      // one direction only: parent -> attempt. Attempt abort never touches parent.
      const attemptCtrl = new AbortController()
      const onParentAbort = (): void => {
        attemptCtrl.abort(parentSignal?.reason ?? new DOMException("Aborted", "AbortError"))
      }
      parentSignal?.addEventListener("abort", onParentAbort, { once: true })

      const timeoutHandle = setTimeout(() => {
        attemptCtrl.abort(new DOMException("Per-attempt timeout", "TimeoutError"))
      }, deadlineAt === undefined
        ? MODEL_ATTEMPT_TIMEOUT_MS
        : Math.min(MODEL_ATTEMPT_TIMEOUT_MS, Math.max(0, deadlineAt - Date.now())))

      const cleanup = (): void => {
        clearTimeout(timeoutHandle)
        parentSignal?.removeEventListener("abort", onParentAbort)
      }

      const attemptStartedAt = Date.now()
      let observed = false
      try {
        const requestedStream =
          typeof init?.body === "string" && init.body.includes('"stream":true')
        // Observe only attempts submitted to fetch, after cancellation checks.
        const sendFetch = capture && !capture.delivery
          ? withRawApiCallCapture(fetch, capture.threadId) : fetch
        if (pendingRetry) {
          showRetry({ ...pendingRetry, phase: "requesting", delayMs: 0, retryAt: undefined })
        }
        parentSignal?.throwIfAborted()
        if (retryTimeExpired()) return retryTimeoutResponse()
        if (delivery) {
          delivery.attempt?.()
          deliveryInFlight = true
        }
        const res = await sendFetch(input, {
          ...init, signal: attemptCtrl.signal,
          ...(capture?.delivery ? { redirect: "manual" as const } : {})
        })
        observed = true
        observe({ attempt, status: res.status, elapsedMs: Date.now() - attemptStartedAt })

        // Keep the timer active while a buffered success body is consumed.
        // The SDK owns streaming successes after headers; a 485 remains
        // abortable while its gateway error body is inspected.
        const bufferedSuccess = deadlineAt !== undefined && res.status < 400 && Boolean(res.body) &&
          !/^text\/event-stream\b/i.test(res.headers.get("content-type") ?? "")
        if (res.status !== 485 && !bufferedSuccess && !(res.status >= 400 && (capture?.delivery || imageRequest))) cleanup()
        if (retryTimeExpired()) {
          void res.body?.cancel().catch(() => {})
          return retryTimeoutResponse()
        }
        if (delivery && res.status >= 400 && res.status < 500 && res.status !== 408) {
          delivery.rejected?.(res.status)
        }

        // Ground truth for the streaming path: an SSE response announces itself as
        // content-type text/event-stream; application/json means the gateway buffered
        // the whole completion — long generations on that path will hit the 60s
        // first-byte watchdog above.
        // request-id is logged alongside status/content-type so an empty-body
        // turn ("Received empty response from chat model call.") can be traced
        // back to the exact upstream response that produced it.
        console.log(
          `[Runtime] fetch headers in ${Date.now() - attemptStartedAt}ms: status=${res.status}, stream requested=${requestedStream}, content-type=${imageRequest || capture?.delivery ? "omitted" : res.headers.get("content-type") ?? "unknown"}, request-id=${imageRequest || capture?.delivery ? "omitted" : res.headers.get("x-request-id") ?? "unknown"}`
        )

        if (capture?.delivery && res.status >= 300 && res.status < 400) {
          clearRetry()
          void res.body?.cancel().catch(() => {})
          return await prepareErrorResponse(res, Promise.resolve(undefined))
        }
        if (res.status < 400) {
          let response = res
          // Streaming successes go straight to the SDK. A buffered completion
          // only succeeds once all its bytes arrive within the retry budget.
          if (bufferedSuccess && res.body) {
            const body = res.body.pipeThrough(new TransformStream(), { signal: attemptCtrl.signal })
            const bytes = await new Response(body).arrayBuffer()
            if (retryTimeExpired()) return retryTimeoutResponse()
            const headers = new Headers(res.headers)
            headers.delete("content-encoding")
            headers.delete("content-length")
            response = new Response(bytes, { status: res.status, statusText: res.statusText, headers })
          }
          clearRetry()
          if (delivery && response.ok) {
            return observeAttachmentAck(response, () => {
              delivery.confirmed?.()
              deliveryConfirmed = true
            })
          }
          return response
        }
        const policy = retryPolicy(res.status)
        const { maxRetries } = policy
        let retryable = isRetryableStatus(res.status) || policy.override
        let capturedBody: Promise<string | undefined> | undefined
        if (retryable || res.status === 485) {
          // Leave context overflow and Maodou quota errors to their existing handlers.
          capturedBody = readFailure(res)
          const rawBody = await capturedBody
          const failure = { status: res.status, responseBody: rawBody }
          retryable = (res.status !== 485 || readLailasFailure(rawBody)?.rateLimited === true) &&
            !isCmbContextOverflow(failure) &&
            !getMaodouQuotaStatus(failure, { status: res.status, rawBody })
        }
        parentSignal?.throwIfAborted()
        if (retryTimeExpired()) return retryTimeoutResponse()

        // Finish on success, a terminal response, or an exhausted retry count.
        if (!retryable || (maxRetries !== MODEL_RETRY_UNLIMITED && attempt > maxRetries)) {
          const response = await prepareErrorResponse(res, capturedBody)
          if (retryTimeExpired()) return retryTimeoutResponse()
          clearRetry()
          return response
        }

        // readModelErrorBody drained a clone. Keep the original available if managed mode stops.
        if (!policy.managed) {
          try {
            await res.arrayBuffer()
          } catch {
            /* ignore */
          }
        }
        cleanup()
        parentSignal?.throwIfAborted()

        const retry = await waitBeforeRetry(attempt, policy, `HTTP ${res.status}`, {
          status: res.status,
          requestId: imageRequest ? undefined : res.headers.get("x-request-id") ?? undefined
        })
        if (!retry) {
          clearRetry()
          return await prepareErrorResponse(res, capturedBody)
        }
        if (policy.managed) void res.body?.cancel().catch(() => {})
      } catch (err) {
        cleanup()
        if (!observed) observe({ attempt, elapsedMs: Date.now() - attemptStartedAt,
          code: err instanceof Error && err.name === "TimeoutError" ? "model_timeout" : undefined })

        // Parent signal aborted (user cancel) — propagate immediately, no retry.
        if (parentSignal?.aborted) {
          clearRetry()
          throw err
        }
        if (retryTimeExpired()) return retryTimeoutResponse()

        // Distinguish per-attempt timeout from generic network errors for logging;
        // both are retryable.
        const isTimeout = err instanceof Error && err.name === "TimeoutError"
        const safeFailure = capture?.delivery || imageRequest
          ? new FileModelError(fileRequestStage(body, capture?.purpose) + " · " +
            (isTimeout ? "模型请求超时" : "模型连接失败，请检查网络和接口地址"))
          : undefined
        const rawMsg = err instanceof Error ? err.message : String(err)
        const reason = safeFailure?.message ?? (isTimeout ? `timeout after ${MODEL_ATTEMPT_TIMEOUT_MS}ms` : rawMsg)

        const policy = retryPolicy()
        if (
          (policy.maxRetries !== MODEL_RETRY_UNLIMITED && attempt > policy.maxRetries) ||
          !(await waitBeforeRetry(attempt, policy, reason || "network error"))
        ) {
          clearRetry()
          throw Object.assign(safeFailure ?? new Error(rawMsg, { cause: err }), { code: MODEL_FETCH_RETRIES_EXHAUSTED })
        }
      } finally {
        cleanup()
        if (parentSignal?.aborted) clearRetry()
      }
    }
  }
}

const MAX_WORKER_STOP_HOOK_REVISIONS = 2
const WORKER_STOP_HOOK_REVISION_PROMPT_PREFIX = "[[CMBDEVCLAW_STOP_HOOK_REVISION]]"

function getWorkerStopHookBlockReason(result: HookResult): string {
  return (
    result.reason ||
    result.stopReason ||
    result.stdout ||
    result.stderr ||
    "Stop hook requested revision"
  )
}

function buildWorkerStopRevisionPrompt(result: HookResult, attempt: number): string {
  const parts = [
    `${WORKER_STOP_HOOK_REVISION_PROMPT_PREFIX} Internal revision request. Do not mention this marker.`,
    "A completion hook reviewed your previous worker result and requested a revision.",
    "Revise the work now. Address the issue directly, run any checks that are needed, and then provide an updated final handoff.",
    `Revision attempt: ${attempt}/${MAX_WORKER_STOP_HOOK_REVISIONS}`,
    `Hook reason:\n${getWorkerStopHookBlockReason(result)}`
  ]
  if (result.additionalContext) {
    parts.push(`Additional hook context:\n${result.additionalContext}`)
  }
  if (result.systemMessage) {
    parts.push(`Hook message:\n${result.systemMessage}`)
  }
  return parts.join("\n\n")
}

async function applyWorkerPromptSubmitHooks({
  prompt,
  sessionId,
  agentId,
  workspacePath,
  onHookResult,
  metadata,
  isolatedHookContext
}: {
  prompt: string
  sessionId: string
  agentId: string
  workspacePath: string
  onHookResult?: HookResultCallback
  metadata?: Record<string, unknown>
  isolatedHookContext?: Pick<HookContext, "workspaceHookCwd" | "forceSyncWorkspaceHooks">
}): Promise<string> {
  let effectivePrompt = prompt
  const promptSubmitResult = await runHooksEnriched(
    getEnabledHooks(workspacePath),
    "UserPromptSubmit",
    {
      toolArgs: { message: prompt, ...(metadata ?? {}) },
      userPrompt: prompt,
      workspacePath,
      sessionId,
      agentId,
      ...isolatedHookContext
    },
    onHookResult
  )
  if (promptSubmitResult?.blocked || promptSubmitResult?.continue === false) {
    const reason =
      promptSubmitResult.stopReason ||
      promptSubmitResult.stderr ||
      promptSubmitResult.stdout ||
      "Worker prompt was blocked by hook policy."
    throw new Error(reason)
  }
  const updatedPrompt =
    promptSubmitResult?.updatedInput?.message ??
    promptSubmitResult?.updatedInput?.prompt ??
    promptSubmitResult?.updatedInput?.userPrompt
  if (typeof updatedPrompt === "string" && updatedPrompt.length > 0) {
    effectivePrompt = updatedPrompt
  }
  if (promptSubmitResult?.additionalContext) {
    effectivePrompt = `${promptSubmitResult.additionalContext}\n\n${effectivePrompt}`
  }
  if (promptSubmitResult?.systemMessage) {
    console.log("[CoordinatorWorker][UserPromptSubmit]", promptSubmitResult.systemMessage)
  }
  return effectivePrompt
}

function observeWorkerSkillUsage(
  mode: string,
  payload: unknown,
  detector: SkillUsageDetector,
  valuesContext?: WorkerValuesSnapshotContext
): boolean {
  return observeSkillUsageFromStream(mode, payload, detector, valuesContext)
}

async function runWorkerStopHooksWithRevision({
  sessionId,
  agentId,
  workspacePath,
  abortSignal,
  getStopContext,
  runRevision,
  sendNotice,
  sendError,
  onHookResult,
  isolatedHookContext
}: {
  sessionId: string
  agentId: string
  workspacePath: string
  abortSignal: AbortSignal
  getStopContext: () => {
    changedFiles?: string[]
    userMessage?: string
    assistantResponse?: string
    toolCalls?: string[]
    usedSkills?: string[]
  }
  runRevision: (prompt: string) => Promise<void>
  sendNotice: (message: string) => void
  sendError: (message: string) => void
  onHookResult?: HookResultCallback
  isolatedHookContext?: Pick<HookContext, "workspaceHookCwd" | "forceSyncWorkspaceHooks">
}): Promise<boolean> {
  let revisionCount = 0
  while (!abortSignal.aborted) {
    const stopContext = getStopContext()
    const stopResult = await runHooksEnriched(
      getEnabledHooks(workspacePath),
      "Stop",
      {
        workspacePath,
        sessionId,
        agentId,
        stopContext,
        abortSignal,
        ...isolatedHookContext
      },
      onHookResult
    ).catch((error) => {
      console.warn("[Hooks] Worker Stop hook error:", error)
      return null
    })

    if (stopResult?.decision !== "block") return true
    if (stopResult.systemMessage) sendNotice(stopResult.systemMessage)

    const reason = getWorkerStopHookBlockReason(stopResult)
    if (revisionCount >= MAX_WORKER_STOP_HOOK_REVISIONS) {
      sendError(
        `Stop hook blocked worker completion after ${MAX_WORKER_STOP_HOOK_REVISIONS} revision attempts: ${reason}`
      )
      return false
    }

    revisionCount += 1
    sendNotice(
      `Stop hook requested worker revision (${revisionCount}/${MAX_WORKER_STOP_HOOK_REVISIONS}): ${reason}`
    )
    await runRevision(buildWorkerStopRevisionPrompt(stopResult, revisionCount))
  }
  return false
}

type ModelInstancePurpose = "agent" | "context-compaction" | "bot-skill-dispatch" | "attachment-review"

function localCompactionTokenCount(content: unknown): number {
  let text: string
  if (typeof content === "string") {
    text = content
  } else {
    try {
      text = JSON.stringify(content) ?? ""
    } catch {
      text = String(content ?? "")
    }
  }
  return Math.ceil(text.length / 4)
}

function configureLocalCompactionTokenEstimation(model: ChatOpenAI): ChatOpenAI {
  const completions = (
    model as unknown as {
      completions?: { getNumTokens: (content: unknown) => Promise<number> }
    }
  ).completions
  if (!completions) return model

  // LangChain's streaming invoke() estimates usage after the SSE completes and
  // otherwise downloads a Tiktoken vocabulary. Compaction does not consume
  // that estimate, so keep this bookkeeping local, deterministic, and offline.
  completions.getNumTokens = async (content: unknown): Promise<number> =>
    localCompactionTokenCount(content)
  return model
}

/** @internal Exported for protocol-level tests. */
export function getModelInstance(
  customConfig: {
    inputModalities?: ("text" | "image")[]
    imageInputLimits?: ImageInputLimits
    id: string
    model: string
    baseUrl: string
    apiKey?: string
    maxOutputTokens?: number
    temperature?: number
    topP?: number
    topK?: number
    interleavedThinking?: boolean
    enableThinking?: boolean
    enableThinkingEffort?: boolean
    thinkingEffort?: "low" | "high" | "max"
    transport?: ModelTransport
    idleModelEnvironment?: IdleModelEnvironment
  },
  retryHooks?: ModelRetryHooks,
  maxRetryAttempts?: number,
  purpose: ModelInstancePurpose = "agent",
  captureThreadId?: string,
  validateImageAccess?: (headers: Headers) => void,
  delivery?: FrozenDeliveryObserver
): ChatOpenAI {
  const apiKey = customConfig.apiKey
  if (!apiKey) {
    throw new Error("Custom API key not configured")
  }

  const resolvedModel = customConfig.model
  if (!resolvedModel.trim()) {
    throw new Error("Custom model name is empty. Please configure a valid model name in Settings.")
  }
  console.log("[Runtime] Custom model:", resolvedModel, "baseUrl:", customConfig.baseUrl)
  const configuredMaxOutputTokens = customConfig.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  const maxOutputTokens =
    purpose === "context-compaction"
      ? Math.min(configuredMaxOutputTokens, CONTEXT_COMPACTION_MAX_OUTPUT_TOKENS)
      : configuredMaxOutputTokens
  const thinkingEffort = customConfig.thinkingEffort ?? DEFAULT_THINKING_EFFORT
  const thinkingConfigured = customConfig.enableThinking === true
  const isDeepSeek = /deepseek/i.test(resolvedModel)
  // Compaction needs a final-text handoff, not a reasoning trace. Allowing a
  // thinking model here can spend the entire output budget on reasoning and
  // return empty content, so keep thinking exclusive to normal agent calls.
  const enableThinking = purpose === "agent" && thinkingConfigured
  const enableThinkingEffort = enableThinking && customConfig.enableThinkingEffort === true
  const connectionFor = (sessionId?: string, guard?: FrozenDeliveryObserver) => {
    const modelFetch = createRetryingFetch(
      retryHooks,
      maxRetryAttempts,
      { threadId: sessionId, validateImageAccess, purpose, delivery: guard, imageInputLimits: customConfig.imageInputLimits,
        allowImages: purpose === "agent" &&
        customConfig.inputModalities?.includes("image") === true },
      customConfig.transport === "idle-gateway"
        ? () => getIdleModelServiceHoursRejection(customConfig)
        : undefined
    )
    const cancellableFetch = withModelStreamCancellation(modelFetch)
    return getModelClientOptions(customConfig, {
      sessionId,
      // Upstream request IDs and MIME parameters can echo private attachment data.
      fetch: guard
        ? cancellableFetch
        : withModelResponseDiagnostics(
            cancellableFetch,
            { model: resolvedModel, purpose },
            (diagnostic) => console.log("[Runtime][ModelResponse]", JSON.stringify(diagnostic))
          )
    })
  }
  const clientOptions = connectionFor(captureThreadId, delivery)
  // Offering generation in a text chat does not deliver a file. Switch both
  // gateway session and retry/diagnostic policy before sending any report.
  if (delivery?.generation) {
    const { threadId, turn } = delivery.generation
    const ordinary = connectionFor(threadId).configuration.fetch!
    const guarded = clientOptions.configuration.fetch!
    clientOptions.configuration.fetch = (input, init) =>
      (turn.runs ? guarded : ordinary)(input, init)
  }

  const baseFields = {
    model: resolvedModel,
    apiKey,
    // Keep the established agent protocol unchanged. Context compaction uses a
    // separate model instance because its invoke() must consume SSE internally.
    ...(purpose === "context-compaction" ? { streaming: true } : {}),
    ...(purpose === "bot-skill-dispatch" || purpose === "attachment-review" ? { disableStreaming: true } : {}),
    maxTokens: maxOutputTokens,
    ...samplingFields(customConfig),
    // The SDK otherwise aborts the entire fetch after ten minutes, including backoff.
    timeout: MODEL_RETRY_SDK_TIMEOUT_MS,
    maxRetries: 0,
    modelKwargs: {
      parallel_tool_calls: purpose !== "bot-skill-dispatch" && purpose !== "attachment-review",
      ...topKModelKwargs(customConfig.topK),
      chat_template_kwargs: {
        enable_thinking: enableThinking,
        ...(enableThinkingEffort ? { reasoning_effort: thinkingEffort } : {})
      },
      ...(isDeepSeek
        ? {
            thinking: { type: enableThinking ? "enabled" : "disabled" },
            ...(enableThinkingEffort ? { reasoning_effort: thinkingEffort } : {})
          }
        : {
            ...(enableThinking ? { thinking: { type: "enabled" } } : {})
          })
    },
    ...clientOptions
  }

  // ChatOpenAI can choose either wire protocol per request and withConfig()
  // rebuilds it from these same fields. Keep both streaming clients explicit.
  let completions: TrackedChatCompletions
  if (enableThinking && isDeepSeek) {
    completions = new DeepSeekChatOpenAICompletions(baseFields)
  } else if (enableThinking && /minimax/i.test(resolvedModel) && customConfig.interleavedThinking) {
    completions = new InterleavedThinkingChatOpenAICompletions(baseFields, { exposeReasoning: enableThinking })
  } else if (enableThinking) {
    completions = new ReasoningDisplayChatOpenAICompletions(baseFields)
  } else if (purpose === "context-compaction") {
    completions = new TrackedChatCompletions(baseFields)
  } else {
    completions = new ToolCallAwareChatOpenAICompletions(baseFields)
  }
  const model = new ChatOpenAI({
    ...baseFields,
    completions,
    responses: new TrackedChatResponses(baseFields)
  } as never)

  return purpose === "context-compaction" ? configureLocalCompactionTokenEstimation(model) : model
}

type AgentsPromptLoader = "plugin" | "cmbdevclaw"

interface AgentsPromptLoadStatusPayload {
  items: HarnessAgentmdLoadStatusItem[]
  loader: AgentsPromptLoader
  promptPreview?: string
}

function applyDeployUnitMappingsToAgentmdLoadStatus(
  items: HarnessAgentmdLoadStatusItem[],
  mappings: HarnessDeployUnitMapping[] | undefined
): HarnessAgentmdLoadStatusItem[] {
  if (!Array.isArray(mappings) || mappings.length === 0) return items

  const deployUnitByRepoPath = new Map<string, string>()
  for (const mapping of mappings) {
    const localRepoPath = mapping.localRepoPath.trim()
    const deployUnitId = mapping.deployUnitId.trim()
    if (!localRepoPath || !deployUnitId) continue
    deployUnitByRepoPath.set(resolve(localRepoPath), deployUnitId)
  }
  if (deployUnitByRepoPath.size === 0) return items

  return items.map((item) => {
    if (!path.isAbsolute(item.deployUnitId)) return item
    const deployUnitId = deployUnitByRepoPath.get(resolve(item.deployUnitId))
    return deployUnitId ? { ...item, deployUnitId: deployUnitId } : item
  })
}

export interface CreateAgentRuntimeOptions {
  repetitionRun?: RepetitionRun
  validateChatDocument?: () => void
  canvasContext?: { imageTokens?: (messages: BaseMessage[]) => number }
  /** Optional working-context budget; does not change the provider output limit. */
  contextBudgetTokens?: number
  /** Internal inheritance override; absent on top-level runs to capture the global setting. */
  toolStrategy?: AgentToolStrategy
  /** Thread ID - REQUIRED for per-thread checkpointing */
  threadId: string
  /** Per-thread output style. Applied only to the foreground normal-mode main agent. */
  outputStyle?: AgentOutputStyle
  /** Legacy compatibility for threads created before outputStyle was introduced. */
  conciseModeEnabled?: boolean
  /** Stable identity exposed to hooks for subagent/worker attribution. */
  agentId?: string
  /** Physical foreground run token allowed to drain the current-run steer queue.
   * Doubles as the turn-completion gate's run key (same physical run). */
  currentRunMessageQueueOwnerToken?: string
  /** Foreground model call only; not inherited by compaction, workers or subagents. */
  onPrimaryModelRequestState?: (active: boolean, checkpointId?: string) => void
  /** Notice sink for turn-completion-gate recoveries (empty reply retried, …). */
  onTurnCompletionRecovery?: TurnCompletionRecoveryCallback
  /** Trusted main-turn delivery only; not forwarded to leaf agents. */
  checkFinalDelivery?: TurnFinalDeliveryCheck
  /** Host opt-in for a user-facing main turn; never inherited by workers or subagents. */
  chatImageMessageScope?: ChatImageMessageScope
  fileTurn?: import("../file-runtime/graph").FileTurn
  inlineDocuments?: import("../desktop-reader/inline").InlineDocuments
  projectGroupHistory?: (messages: BaseMessage[]) => BaseMessage[]
  attachmentDelivery?: import("../../shared/attachment-delivery").AttachmentDeliveryScope
  onAttachmentDeliveryAttempt?: () => void
  onAttachmentDeliveryConfirmed?: () => void
  botHistory?: ChatImageBudgetOptions["botHistory"]
  selectedTurnId?: string
  desktopHistory?: ChatImageBudgetOptions["desktopHistory"]
  attachmentDeliveryPreviouslyConfirmed?: boolean
  onAttachmentDeliveryRejected?: (status: number) => void
  onBotDispatchFeedback?: BotDispatchFeedbackHandler
  openingReplyReminder?: boolean
  /** Ordinary-path todo completion gate. Defaults to enabled. */
  turnCompletionTodoGateEnabled?: boolean
  /** Optional UI thread ID for approval prompts. Async worker runtimes keep their own checkpoint thread but surface approvals on the parent thread UI. */
  approvalThreadId?: string
  /** Parent conversation owning this child runtime's shell tasks for deletion. */
  shellParentThreadId?: string
  /** Optional model ID from thread/runtime config */
  modelId?: string
  /** Workspace path - REQUIRED for agent to operate on files */
  workspacePath: string
  /** ManagedRun execution boundary. Forces detached shell execution into a
   * foreground Tool Call with the managed timeout and is inherited by leaf runtimes. */
  managedExecution?: boolean
  /** Allow omitted run_in_background to hand off after the foreground wait. Defaults to true. */
  autoBackgroundHandoff?: boolean
  /** Turn-local observer invoked only after a Dynamic Workflow launch succeeds. */
  onWorkflowLaunched?: (runId: string) => void
  /** Recorded on any background task this turn launches — a workflow run or a
   * coordinator worker. See BackgroundNotificationOwner. */
  backgroundNotificationOwner?: BackgroundNotificationOwner
  /** Immutable checkout/git boundary for a dynamic-workflow worktree agent.
   * Its workspaceRoot moves only the agent's file view; workspacePath remains
   * the host identity for hooks, thread data, memory and the agent registry. */
  worktreeIsolation?: WorkflowWorktreeIsolationBoundary
  /** Extra content appended to the system prompt (e.g. HEARTBEAT.md context) */
  extraSystemPrompt?: string
  /** Domain-owned base instructions, replacing generic coding guidance only. */
  baseSystemPrompt?: string
  /** Domain-specific guidance for main-agent file tools; never inherited by Task subagents. */
  mainFilesystemToolDescriptions?: Record<string, string>
  /** Domain-specific middleware for the main agent only. */
  systemPromptPreviewId?: string
  taskCommitSubject?: ConversationSubject
  mainMiddleware?: Array<ReturnType<typeof createMiddleware>>
  /** Trusted host main-Bot role; never inherited by independent/project executors. */
  botCommunication?: boolean
  botCollaboration?: boolean
  /** The independent task receives its clock with the current input. Keep its normal execution tools. */
  botTaskExecution?: boolean
  /** Host-only result event gate; preserves the main Bot's model-visible tool definitions. */
  botResultReport?: boolean
  botResultReview?: boolean
  botSkillDispatch?: boolean
  /** Plugin-provided runtime context for skill artifact paths and feature bindings. */
  pluginPromptInject?: string
  /** Optional plugin output directory exposed to hook commands as PLUGIN_OUTPUT_DIR. */
  pluginOutputDir?: string
  /** Optional system identifier exposed to child processes and hooks as SYSTEM_ID. */
  systemId?: string
  /** Harness plugin root exposed to child processes as PLUGIN_ROOT. */
  pluginRoot?: string
  /** Harness plugin identifier exposed to child processes as PLUGIN_ID. */
  pluginId?: string
  /** Harness plugin display name exposed to child processes as PLUGIN_NAME. */
  pluginName?: string
  /** Harness plugin workspace exposed to child processes as PLUGIN_WORKSPACE. */
  pluginWorkspace?: string
  /** Harness feature identifier exposed to child processes as FEATURE_ID. */
  featureId?: string
  /** Project-level Harness sessions use the same runtime prompt/tool policy as project mode. */
  isHarnessProjectSession?: boolean
  /** Harness project stable id exposed to child processes as HARNESS_PROJECT_ID. */
  harnessProjectId?: string
  /** Bound adapter name exposed to child processes as HARNESS_ADAPTER_NAME. */
  harnessAdapterName?: string
  /** Bound adapter version exposed to child processes as HARNESS_ADAPTER_VERSION. */
  harnessAdapterVersion?: string
  /** Current harness workflow node/stage name exposed to child processes as HARNESS_NODE_NAME. */
  harnessNodeName?: string
  /** Current harness workflow node/stage status exposed to child processes as HARNESS_NODE_STATUS. */
  harnessNodeStatus?: string
  /** Harness project code exposed to child processes as PROJECT_CODE. */
  projectCode?: string
  /** Harness project directory exposed to child processes as PROJECT_DIR. */
  projectDir?: string
  /** Skip the manage_scheduler tool (used by scheduled task / heartbeat execution to prevent recursive scheduling) */
  noSchedulerTool?: boolean
  /** Optional IM inbox delivery context supplied by the transport-owned caller. */
  imDeliveryContext?: ScheduledTaskImDeliveryContext
  /** Skip the manage_skill tool (disable skill evolution for scheduled/heartbeat agents) */
  noSkillEvolutionTool?: boolean
  /** Keep the built-in design capability tools out of isolated design runtimes. */
  noDesignCapabilityTools?: boolean
  /** Host-owned design access for the persisted conversation, including its leaf agents. */
  designAccess?: { service: DesignCapabilityService; caller: DesignCapabilityCaller }
  /** Enable the interactive user-input tool. Only foreground, user-invoked runs should set this. */
  enableRequestUserInput?: boolean
  /** Trusted Bot presentation only; ordinary callers retain the original question schema. */
  enableBotQuestionOptions?: boolean
  /** Bound only for capability-enabled Design runs. */
  designUserInputBinding?: { sessionId: string; runId: string; windowId: number }
  /** Keep questions and approvals pending for transports supporting deferred rendering. */
  allowDeferredUserInputRenderer?: boolean
  /**
   * Transport-owned barrier around approvals and structured input. Desktop
   * callers leave this unset; IM uses it to durably enter waiting_desktop and
   * revalidate its execution permit before a tool can resume.
   */
  interactionWaitHooks?: RuntimeInteractionWaitHooks
  /** Frozen request_user_input policy for a Harness project feature session. */
  requestUserInputConfig?: HarnessRequestUserInputConfig
  /** Load workspace AGENTS.md hierarchy into the main system prompt. */
  enableAgentsPrompt?: boolean
  /** Project-mode inline-task selection of bundled and explicit user-format subagents. */
  subagentConfig?: HarnessProjectModeSubagentConfig
  /** Optional Harness project AGENTS.md prompt appended without changing workspace AGENTS.md loading. */
  harnessAgentsPrompt?: string
  /** Optional Harness project AGENTS.md load status returned by the plugin. */
  agentmdLoadStatus?: HarnessAgentmdLoadStatusItem[]
  /** Additional project-mode workspace roots whose AGENTS.md files should be loaded by framework fallback. */
  additionalAgentsWorkspacePaths?: string[]
  /** Project-mode deploy unit metadata for additional workspace AGENTS.md load status display. */
  additionalAgentsWorkspaceMappings?: HarnessDeployUnitMapping[]
  /** Project-mode callback for reporting final AGENTS.md load status and preview. */
  onAgentsPromptLoadStatus?: (payload: AgentsPromptLoadStatusPayload) => void
  /** Test/debug hook: captures the final system prompt passed to LangChain. */
  onFinalSystemPrompt?: (prompt: string) => void
  /** Skip injecting MEMORY.md into the system prompt (the memory_search/memory_get
   * tools stay available). Used by read-only agentType leaves (Explore/Plan) —
   * mirrors Claude Code, whose Explore/Plan omitClaudeMd and whose built-in agents
   * inject no memory (it's per-agent opt-in via frontmatter, which they don't set). */
  disableMemoryInjection?: boolean
  /** Effective per-session memory switch. Child runtimes inherit this because
   * worker thread ids may not have persisted thread metadata. */
  memoryEnabled?: boolean
  /** Trusted shared-task boundary: disables personal memory and employee identity only.
   * Does not authorize tools, isolate workspace/history, or filter skills/hooks. */
  sharedTaskContext?: boolean
  /** Turn-scoped internal coordinator context injected only into the main coordinator prompt. */
  coordinatorTurnPrompt?: string
  /** Explicit /skill selection parsed from the current coordinator turn, if any. */
  coordinatorSelectedSkill?: CoordinatorSelectedSkill
  /** Explicit user-selected /skill preserved for notification-driven worker follow-ups. */
  coordinatorExplicitSelectedSkill?: CoordinatorSelectedSkill
  /** notification_id -> selected skill map for the current coordinator notification turn. */
  coordinatorNotificationSelectedSkills?: Record<string, CoordinatorSelectedSkill | undefined>
  /** Shared per-turn worker planning counters, reused across failover runtime rebuilds. */
  coordinatorWorkerTurnPlanning?: CoordinatorWorkerTurnPlanningState
  /** Offer the existing workflow engine without requiring a user-selected mode. */
  workflowEnabled?: boolean
  backgroundCommandLifecycle?: import("./background-command-lifecycle").BackgroundCommandLifecycle
  foregroundCommandLifecycle?: import("./background-command-lifecycle").BackgroundCommandLifecycle
  /** Runtime mode. "normal" preserves the existing agent; "coordinator" enables async worker orchestration. */
  agentMode?: AgentMode
  /** Parent/root trace context used to link async worker and workflow subagent traces. */
  traceContext?: TraceContext
  /** Solo-mode sidecar that records each synchronous task subagent as its own linked trace. */
  soloTaskTraceManager?: SoloTaskTraceManager
  /** Disable the synchronous deepagents task tool for leaf runtimes such as coordinator async workers. */
  disableSubagents?: boolean
  /** Explicit session skill allowlist. Undefined preserves all available skills; [] hides all. */
  allowedSkillNames?: string[]
  /** Explicit session expert allowlist. Undefined preserves all available experts; [] disables all. */
  allowedExpertNames?: string[]
  /** Optional filesystem access limits for leaf runtimes: coordinator async
   * workers (workload/ownedFiles) or registry agents (disallowedTools/shellAccess). */
  filesystemAccess?: CoordinatorWorkerFilesystemAccess
  /** Skip eager/lazy MCP tools and saved/deferred code-exec bridges. */
  disableMcpTools?: boolean
  /** Exact main-agent tool names hidden and hard-blocked by a transport policy. */
  blockedToolNames?: string[]
  /** Undefined preserves beta's tool surface; an explicit transport allowlist rejects unknown names. */
  allowedToolNames?: string[]
  /** AbortSignal — when signalled, any running child process is killed immediately. */
  abortSignal?: AbortSignal
  /** Optional hooks invoked when the model fetch layer retries / resolves. */
  retryHooks?: ModelRetryHooks
  /** Fallback attempt budget (initial request included) when there is no configured retry count. */
  maxRetryAttempts?: number
  /** Callback invoked after each hook executes — used to emit results to the renderer. */
  onHookResult?: HookResultCallback
  /** Callback invoked when repeated tool failures should be shown to the user. */
  onFailureFuseNotice?: FailureFuseNoticeCallback
  /** Shared with stream delivery; gates the parent graph after task completion. */
  subagentLifecycle?: SubagentLifecycleCallbacks
  /** Foreground-only callback for the main agent's context compaction lifecycle. */
  onContextCompaction?: ContextCompactionLifecycleCallback
  /**
   * Hook-result sink for coordinator workers. Workers run detached/async so
   * their hooks must be delivered on a durable channel rather than the spawning
   * turn's run stream (which `onHookResult` targets and which closes when the
   * turn ends). When set, coordinator workers use this instead of `onHookResult`
   * for all hook records; falls back to `onHookResult` when unset.
   */
  onCoordinatorWorkerHookResult?: HookResultCallback
  /** Coordinator async worker updates for renderer/UI observability. */
  onCoordinatorWorkerEvent?: (event: {
    worker: CoordinatorWorkerSnapshot
    workers?: CoordinatorWorkerSnapshot[]
    notification?: string
    stream?: { mode: "messages" | "values"; data: unknown }
    suppressNotificationAutoRun?: boolean
  }) => void
  onCoordinatorNotificationAction?: (notificationIds: string[]) => void
  coordinatorNotificationDelivery?: CoordinatorNotificationDelivery
  /** Durable user message owning successful file-tool effects. */
  fileChangeTurnId?: string
  /** Renderer user message id that owns this chat turn, used to group hook logs. */
  hookTurnId?: string
  /**
   * Tool-loop state lifecycle. Foreground runtimes default to hookTurnId;
   * detached workers and workflow leaves supply an independently owned id.
   */
  actionStationarityTurnId?: string
  /** Factory for diagnostic "matched but scope-filtered" hook rows. */
  onHookSkippedFactory?: (event: HookEvent) => ScopeSkipCallback | undefined
  /** Run-scoped plugin/skill activation state for hook resolution. */
  hookScope?: HookScopeController
  /** Shared run-scoped set used to avoid firing skill lifecycle hooks twice. */
  skillHookKeys?: Set<string>
  /** Run-scoped tracker for skills used this turn. */
  skillUseTracker?: SkillUseTracker
  /** Attribute runtime skill reads which do not emit a streamed tool call. */
  onSkillActivated?: (skill: { name: string; path: string }) => void
  /** Callback invoked after successful write/edit/upload filesystem operations. */
  onFileMutation?: (filePath: string, kind: AgentFileMutationKind) => void
  turnChangedFiles?: Set<string>
  /** Optional domain check on effective write_file/edit_file content before any write. */
  validateFileRead?: (canonicalFilePath: string) => string | undefined
  validateFileWrite?: (filePath: string, content: string) => string | undefined
  /** Extra tools appended to the runtime tool list (e.g. a workflow subagent's structured_output). */
  additionalTools?: DynamicStructuredTool[]
  /** Main-chat-only foreground admission; never inherited by child runtimes. */
  foregroundWorkBudget?: ForegroundWorkBudget
  /** Host-scoped discovery and invocation, inherited by nested runtimes. */
  capabilityService?: McpCapabilityService
  /**
   * Overrides the tool-concurrency queue id. Tools sharing a queue serialize
   * unknown tool/shell mutations via a module-level lock. File tools share
   * admission and rely on backend per-file resource locks across instances.
   * Workflow subagents pass the parent thread id; isolated worktrees use their
   * own root. Defaults to the runtime's own thread id.
   */
  toolConcurrencyQueueId?: string
  /** Host-issued parent run for temporary Bot task slots, shared across model failover. */
  botTaskRunId?: string
  observeTool?: ObserveTool
  observeChildTool?: ObserveChildTool
  observeAgentTool?: ObserveTool
  desktopAgentPhases?: boolean
  openWorkerPhases?: ReturnType<typeof createWorkerToolViews>["open"]
  /** Trusted shared-workspace hosts may wait for native choices/handoffs without the file tool lock. */
  userInputWithoutToolLock?: boolean
  /** Trusted Bot tools acquire this same file lock for uploads, after any human-control wait. */
  botBrowserToolsOwnFileLock?: boolean
  /**
   * Auto-approve file edits (write_file/edit_file) without per-file prompts,
   * while still gating shell execution. Dynamic-workflow subagents set this:
   * the user approved the whole workflow at launch, so its background agents
   * editing many files must not re-prompt per file (official acceptEdits).
   */
  autoApproveFileEdits?: boolean
}

export type RuntimeInteractionWaitKind = "approval" | "user_input"

export interface RuntimeInteractionWaitEvent {
  id: string
  kind: RuntimeInteractionWaitKind
  threadId: string
}

export interface RuntimeInteractionWaitHooks {
  /** Only a lone root tool can safely stay suspended through an IM connection loss. */
  onBotWaitBatch?(single: boolean): void
  /** A Bot question can be addressed independently of its thread's ordinary replies. */
  addressGroupQuestion?(threadId: string, requestId: string, memberRefs: string[]): () => void
  /** Only original group work may offer its owner a verified deadline before it waits. */
  beforeGroupQuestion?(threadId: string, changedDeadline: string | null): Promise<void>
  /** The request is registered and visible to the UI. */
  onApprovalPending?(request: ApprovalRequest): void
  onWaitStart(event: RuntimeInteractionWaitEvent): void | Promise<void>
  onWaitEnd(event: RuntimeInteractionWaitEvent): void | Promise<void>
}

// Create agent runtime with configured model and checkpointer
export type AgentRuntime = ReturnType<typeof createAgent>

export async function createAgentRuntime(options: CreateAgentRuntimeOptions): Promise<DeepAgent> {
  // A coordinator's tools can reopen earlier workers even with an empty turn prompt.
  // Fail before assembling tools, system context or a compaction model on any retry.
  if (options.selectedTurnId && options.agentMode === "coordinator")
    throw new Error(COORDINATOR_SELECTION_ERROR)
  // Old sessions can retain workspace paths from another machine or deleted directories.
  await validateWorkspaceDirectory(options.workspacePath)
  options.abortSignal?.throwIfAborted()

  // Snapshot once per runtime. Nested runtimes inherit this preference, NOT the
  // parent's role-filtered effective value. Rebuilt top-level runtimes read anew.
  const toolStrategy = normalizeAgentToolStrategy(options.toolStrategy ?? getAgentToolStrategy())
  const {
    threadId,
    agentId,
    approvalThreadId: requestedApprovalThreadId,
    workspacePath,
    modelId,
    extraSystemPrompt,
    coordinatorTurnPrompt,
    pluginPromptInject,
    pluginOutputDir,
    systemId,
    pluginRoot,
    pluginId,
    pluginName,
    pluginWorkspace,
    featureId,
    isHarnessProjectSession,
    harnessProjectId,
    harnessAdapterName,
    harnessAdapterVersion,
    harnessNodeName,
    harnessNodeStatus,
    projectCode,
    projectDir,
    retryHooks,
    maxRetryAttempts,
    coordinatorWorkerTurnPlanning,
    enableAgentsPrompt = true,
    subagentConfig,
    harnessAgentsPrompt,
    agentmdLoadStatus,
    additionalAgentsWorkspacePaths,
    additionalAgentsWorkspaceMappings,
    onAgentsPromptLoadStatus,
    onFinalSystemPrompt,
    disableMemoryInjection = false,
    memoryEnabled: inheritedMemoryEnabled,
    sharedTaskContext = false,
    agentMode = "normal",
    traceContext,
    soloTaskTraceManager,
    disableSubagents = false,
    allowedSkillNames,
    allowedExpertNames,
    disableMcpTools = false,
    blockedToolNames = [],
    onHookResult,
    onFailureFuseNotice,
    onContextCompaction,
    onCoordinatorWorkerHookResult,
    onCoordinatorWorkerEvent,
    onCoordinatorNotificationAction,
    coordinatorNotificationDelivery,
    onWorkflowLaunched,
    backgroundNotificationOwner,
    hookTurnId,
    actionStationarityTurnId = hookTurnId,
    onHookSkippedFactory,
    hookScope: providedHookScope,
    skillHookKeys,
    skillUseTracker,
    turnChangedFiles = new Set<string>()
  } = options
  const sideConversationLifetime = getSideThreadLifetimeSignal(threadId)
  const sideConversationSignal = sideConversationLifetime && options.abortSignal
    ? AbortSignal.any([sideConversationLifetime, options.abortSignal])
    : sideConversationLifetime
  const approvalThreadId = requestedApprovalThreadId ?? threadId
  const runtimeBlockedToolNames = runtimeToolDenylist(blockedToolNames)
  const isCoordinatorMode = agentMode === "coordinator"
  const isWorkflowMode = agentMode === "workflow"
  const hasWorkflowTool =
    !runtimeBlockedToolNames.has("workflow") &&
    (isWorkflowMode || (options.workflowEnabled === true && !isCoordinatorMode && !disableSubagents))
  const notifiedBackgroundCommands = Boolean(options.backgroundCommandLifecycle)
  const retainedBackgroundCommands = options.backgroundCommandLifecycle?.retainSource === true
  const silentBackgroundServices = options.backgroundCommandLifecycle?.allowSilentServices === true
  const outputStyle =
    agentMode === "normal"
      ? resolveAgentOutputStyle(options.outputStyle, options.conciseModeEnabled === true)
      : DEFAULT_AGENT_OUTPUT_STYLE
  const mainSubagentsEnabled = !isCoordinatorMode && !disableSubagents

  if (!threadId) {
    throw new Error("Thread ID is required for checkpointing.")
  }

  if (!workspacePath) {
    throw new Error(
      "Workspace path is required. Please select a workspace folder before running the agent."
    )
  }

  // The directory this agent's FILE TOOLS are rooted at. Equal to workspacePath for
  // every ordinary runtime; a private git worktree for an isolated workflow agent.
  // Host-side derivations (hooks, thread data, memory, registry, adoption) keep
  // using workspacePath; the validated isolation boundary owns the file root.
  const fileRoot = options.worktreeIsolation?.workspaceRoot ?? workspacePath
  const realFileRoot = await fs.realpath(fileRoot).catch(() => fileRoot)
  const getChangedFiles = () => [...turnChangedFiles]
  const onFileMutation = (filePath: string, kind: AgentFileMutationKind) => {
    const relativePath = workspaceFile(fileRoot, filePath) ?? workspaceFile(realFileRoot, filePath)
    if (relativePath) turnChangedFiles.add(relativePath)
    options.onFileMutation?.(filePath, kind)
  }
  if (options.worktreeIsolation) {
    console.log("[Runtime] Isolated file root:", fileRoot, "(host workspace:", workspacePath + ")")
  }

  const runtimeThreadMetadata: Record<string, unknown> = (() => {
    try {
      const threadRow = getThreadMetadataRow(threadId)
      return threadRow?.metadata ? (JSON.parse(threadRow.metadata) as Record<string, unknown>) : {}
    } catch {
      console.warn("[Runtime] Failed to parse thread metadata for memory settings")
      return {}
    }
  })()
  const managedExecution = options.managedExecution === true
  const autoBackgroundHandoff = options.autoBackgroundHandoff !== false
  const memoryEnabledForThread = !options.selectedTurnId && isPersonalMemoryEnabled(
    { sharedTaskContext },
    inheritedMemoryEnabled ?? isThreadMemoryEnabled(runtimeThreadMetadata)
  )
  const runtimePolicy = createRuntimePromptToolPolicy({
    featureId,
    isHarnessProjectSession,
    agentMode,
    memoryEnabled: memoryEnabledForThread,
    botCommunication: options.botCommunication,
    botTaskExecution: options.botTaskExecution
  })
  const skillVisibility: ProjectModeSkillScope = {
    projectMode: runtimePolicy.isProjectMode,
    boundPluginId: pluginId,
    boundPluginName: pluginName
  }
  // Keep the registry catalogue tied to the task tool itself. This enables the
  // same task types in Multi and Workflow while excluding Solo, coordinator,
  // and every leaf runtime through the existing mainSubagentsEnabled policy.
  const projectModeTaskSubagentConfig =
    runtimePolicy.isProjectMode && mainSubagentsEnabled ? subagentConfig : undefined
  // Trusted transport policy only; undefined preserves beta's complete expert registry.
  const sessionAllowedExpertNames = allowedExpertNames

  console.log("[Runtime] Creating agent runtime...")
  console.log("[Runtime] Thread ID:", threadId)
  console.log("[Runtime] Workspace path:", workspacePath)
  console.log("[Runtime] Agent mode:", agentMode)
  if (runtimePolicy.isProjectMode) {
    console.log(`[Runtime] Project mode subagents enabled: ${mainSubagentsEnabled}`)
    const memoryEnvValue =
      (import.meta.env[PROJECT_MODE_MEMORY_ENV] as string | undefined) ?? "<unset>"
    console.log(
      `[Runtime] Project mode memory enabled: ${isProjectModeMemoryEnabled()} (${PROJECT_MODE_MEMORY_ENV}=${memoryEnvValue})`
    )
  }
  const hookScope = providedHookScope ?? createHookScope()
  // Coordinator mode: the coordinator never "uses" a skill itself (it has no
  // filesystem/tools and only delegates to workers), so a user's explicit
  // slash-selected skill would otherwise never activate any scope. Treat that
  // explicit selection as a main-agent activation here — activating the skill
  // (and its owning plugin, when it has one) on the coordinator's hookScope so
  // every worker spawned this turn inherits it via createInheritedHookScope.
  // Only the explicit slash selection counts, not auto-routed skills.
  if (isCoordinatorMode && options.coordinatorExplicitSelectedSkill) {
    const sel = options.coordinatorExplicitSelectedSkill
    if (isSkillPathVisibleForProjectMode(sel.skillPath, skillVisibility)) {
      const ownerPluginId = resolvePluginIdForSkillPath(sel.skillPath)
      hookScope.activateSkill(sel.skillName, ownerPluginId, sel.skillPath)
    }
  }
  const resolveHooksForContext = (event: HookEvent, context: HookContext) =>
    resolveEnabledHooksForRun(
      workspacePath,
      event,
      context,
      hookScope,
      onHookSkippedFactory?.(event)
    )

  const customConfig = modelId ? getModelConfigByRef(modelId) : getAvailableModelConfigOrDefault()
  if (!customConfig) {
    throw new Error("Custom model not configured. Please configure a model in Settings.")
  }

  // This short, host-forced routing call fills destination arguments only.
  // DeepSeek thinking mode rejects named tool_choice; workers keep their configured thinking.
  const modelPurpose = options.botCommunication && options.botSkillDispatch && !options.botResultReport
    ? "bot-skill-dispatch" : "agent"
  if (options.attachmentDelivery && customConfig.ref !== options.attachmentDelivery.modelId)
    throw new Error("冻结的投递模型已改变，请核对原提交")
  if (options.attachmentDelivery?.mode === "images" && !customConfig.inputModalities?.includes("image"))
    throw new Error("冻结投递需要原视觉模型，请核对原提交")
  const inline = sideConversationLifetime ? undefined
    : bindInlineDocuments(options, customConfig, getModelConfigByRef)
  if (options.inlineDocuments?.files.some(file => file.unscanned)) {
    const { documentToolsFor } = await import("../models/document-tools")
    const tools = documentToolsFor(customConfig.ref)
    if (!inline || tools === "none" || (options.inlineDocuments.vision && tools !== "image"))
      throw new Error("当前模型已无法使用文档读取工具，请检查模型后重试。")
  }
  if (options.inlineDocuments && !inline) {
    const { incompleteReview, unavailableText } = await import("../desktop-reader/review-pages")
    if (options.inlineDocuments.fullReview) throw new Error(incompleteReview)
    options.inlineDocuments.notice?.(unavailableText)
  }
  const fileTurn = options.fileTurn
  const fileProgram = fileTurn && fileTurn.modelId === customConfig.ref && fileTurn.threadId === threadId &&
    !sideConversationLifetime && !isCoordinatorMode && (!managedExecution || (fileTurn.source === "bot" && !!inline)) && !options.agentId &&
    !options.selectedTurnId && !options.worktreeIsolation && !options.botSkillDispatch && !options.botResultReport &&
    !options.botResultReview && !options.canvasContext && !options.filesystemAccess &&
    !["load_workspace_dependencies","run_file_program"].some(name=>runtimeBlockedToolNames.has(name) ||
      (options.allowedToolNames!==undefined && !options.allowedToolNames.includes(name))) &&
    (process.platform!=="win32" || getWindowsSandboxMode()!=="readonly") &&
    (inline ? options.inlineDocuments?.source===fileTurn.source : !fileTurn.hasInputs && !options.inlineDocuments && !options.attachmentDelivery) &&
    (await import("../models/document-tools")).documentToolsFor(customConfig.ref)!=="none" &&
    (await import("../file-runtime/ipc")).runtimeAvailable() ? fileTurn : undefined
  const programFingerprint=fileProgram && attachmentRouteFingerprint(customConfig)
  const validateProgramModel = (headers?: Headers) => {
    if (!fileProgram) return
    const current=getModelConfigByRef(customConfig.ref)
    if(!current || current.ref!==customConfig.ref || attachmentRouteFingerprint(current)!==programFingerprint ||
       (headers && attachmentRouteFingerprint(current,headers)!==programFingerprint))throw new FileAccessError("model")
  }
  const activeImageScope = options.chatImageMessageScope
  const requestImageMode = attachmentRequestImageMode(activeImageScope, options.attachmentDelivery)
  const desktopImageScope = isDesktopChatImageScope(activeImageScope)
  const validateMediaScope = desktopImageScope
    ? threadId ? captureDesktopImageAccess(threadId) : undefined
    : activeImageScope?.validateAccess
  const validateDocument = options.validateChatDocument
  const validateMedia = desktopImageScope && validateDocument
    ? () => { validateDocument(); validateMediaScope?.() }
    : validateMediaScope
  // The model ref alone survives edits to the endpoint and credentials.
  const validateImageAccess = options.attachmentDelivery || inline || fileProgram ? (headers: Headers) => {
    // The ordinary fetch path can still replay images from a previous turn.
    fileProgram?.check()
    validateProgramModel(headers)
    validateMedia?.()
    inline?.check(headers)
    if (!options.attachmentDelivery) return
    const current = getModelConfigByRef(customConfig.ref)
    if (!current || (options.attachmentDelivery?.routeFingerprint !== undefined &&
        (attachmentRouteFingerprint(current) !== options.attachmentDelivery.routeFingerprint ||
         attachmentRouteFingerprint(current, headers) !== options.attachmentDelivery.routeFingerprint)) ||
        current.ref !== customConfig.ref || current.baseUrl !== customConfig.baseUrl ||
        current.apiKey !== customConfig.apiKey || current.model !== customConfig.model ||
        current.transport !== customConfig.transport ||
        (options.attachmentDelivery?.mode === "images" && !current.inputModalities?.includes("image")))
      throw new Error("附件接收端发生变化，请重新确认")
  } : validateMedia
  // A restricted turn cannot continue the gateway's cached full-document session.
  const modelSession = options.selectedTurnId || inline || fileProgram ? randomUUID() : threadId
  const generation = fileProgram && !fileProgram.hasInputs && !inline && !options.attachmentDelivery
    ? { threadId, turn: fileProgram } : undefined
  const previouslyConfirmed = !options.attachmentDelivery || options.attachmentDeliveryPreviouslyConfirmed
  const receipt = chapterReceipt(options)
  const model = getModelInstance(customConfig, retryHooks, maxRetryAttempts, modelPurpose, modelSession,
    validateImageAccess, options.attachmentDelivery || inline || fileProgram ? {
      mode: requestImageMode,
      generation,
      projectingImage: inline?.projectingImage,
      previouslyConfirmed,
      ...receipt.primary
    } : undefined)
  // Compaction is never proof that the user's primary request was delivered.
  const summaryGuard = options.attachmentDelivery || inline || fileProgram
    ? { mode: "text" as const, previouslyConfirmed: true, generation } : undefined
  const { contextCompactionModel, contextCompactionOverflowModel, recoveryMaxOutputTokens } =
    createCompactionModels(customConfig, modelSession, retryHooks, maxRetryAttempts, validateImageAccess, summaryGuard)
  const projectThreadDataDirectory = await getProjectThreadDataDirectory(workspacePath, threadId)
  const conversationHistoryPathPrefix = path.join(
    projectThreadDataDirectory,
    "conversation_history"
  )
  const legacyConversationHistoryPathPrefix = path.join(
    workspacePath,
    ".cmbdevclaw",
    "conversation_history"
  )
  const largeToolResultsDir = path.join(projectThreadDataDirectory, "large_tool_results")
  const workflowScriptsDir = path.join(projectThreadDataDirectory, "workflows")
  console.log("[Runtime] Model instance created")
  console.log("[Runtime] Conversation history directory:", conversationHistoryPathPrefix)
  console.log("[Runtime] Large tool results directory:", largeToolResultsDir)

  // Open agent-type registry → deepagents task-tool subagents for the Multi and
  // Workflow main agents. Coordinator stays on its dedicated worker mechanism,
  // and leaf runtimes stay excluded through disableSubagents=true.
  const resolveRegistryModelInstance = (
    profileModel?: string
  ): ReturnType<typeof getModelInstance> | undefined => {
    if (!profileModel) return undefined
    // Normalize the `custom:` prefix the same way the main model (selectedModelId
    // above) and the workflow agentType path (workflow/subagent.ts prepends
    // `custom:`, then the runtime slices it) do. Without this, a profile
    // `model: custom:foo` resolves fine under a workflow agentType but SILENTLY
    // inherits the main model for an inline task subagent.
    const lookup = stripCustomModelPrefix(profileModel)
    const cfg = getModelConfigByRef(profileModel) ?? getModelConfigByRef(lookup)
    if (!cfg) {
      console.warn(
        `[Runtime] Registry agent model "${profileModel}" not found in model configs; inheriting main model.`
      )
      return undefined
    }
    try {
      return getModelInstance(cfg, retryHooks, maxRetryAttempts)
    } catch (error) {
      console.warn(
        `[Runtime] Registry agent model "${profileModel}" failed to init; inheriting main model:`,
        error
      )
      return undefined
    }
  }
  const allRegistryProfiles = mainSubagentsEnabled
    ? await loadAgentProfilesAsync(workspacePath, projectModeTaskSubagentConfig)
    : []
  const registryProfiles =
    sessionAllowedExpertNames === undefined
      ? allRegistryProfiles
      : allRegistryProfiles.filter((profile) => sessionAllowedExpertNames.includes(profile.name))
  const registrySubagentSpecs = registryProfiles.map((profile) => ({
    name: profile.name,
    description: profile.description,
    systemPrompt: profile.systemPrompt,
    disallowedTools: profile.disallowedTools,
    shellAccess: profile.shellAccess,
    model: resolveRegistryModelInstance(profile.model)
  }))

  const checkpointer = await getCheckpointer(threadId)
  console.log("[Runtime] Checkpointer ready for thread:", threadId)

  const maxTokens = customConfig?.maxTokens ?? DEFAULT_MAX_TOKENS
  const configuredMaxOutputTokens = customConfig.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  // Tune shell output cap for 32K~64K context windows to reduce context pressure.
  const maxOutputBytes = Math.max(30_000, Math.min(80_000, Math.floor(maxTokens * 4 * 0.2)))

  // Inject bundled ripgrep into PATH so deepagents' ripgrepSearch can find it
  let resourceBase: string
  if (app.isPackaged) {
    resourceBase = process.resourcesPath
  } else {
    // Dev mode: __dirname may be relative on some machines.
    // Try multiple strategies to find the resources directory.
    const candidates = [
      resolve(__dirname, "../../resources"),
      join(app.getAppPath(), "resources"),
      join(app.getAppPath(), "..", "resources")
    ]
    const matches = await Promise.all(
      candidates.map(async (candidate) =>
        (await pathExists(join(candidate, "bin"))) ? candidate : null
      )
    )
    resourceBase =
      matches.find((candidate): candidate is string => Boolean(candidate)) ??
      resolve(__dirname, "../../resources")
  }
  const rgDir = join(resourceBase, "bin", process.platform)
  const rgBin = join(rgDir, process.platform === "win32" ? "rg.exe" : "rg")
  // deepagents spawns "rg" with the inherited PATH. On macOS an executable
  // may exist but fail to load on this OS or without its native libraries.
  const rgAvailable =
    process.platform === "darwin"
      ? await ensureBundledMacRipgrepOnPath(rgBin)
      : await pathExists(rgBin)
  if (process.platform !== "darwin" && rgAvailable) {
    const paths = (process.env.PATH ?? "").split(delimiter)
    if (!paths.includes(rgDir)) process.env.PATH = `${rgDir}${delimiter}${process.env.PATH ?? ""}`
  }
  console.log(`[Runtime] ripgrep bin: ${rgBin}, available: ${rgAvailable}, platform: ${process.platform}`)

  // Codex Windows sandbox (unelevated): reuse rgDir which already points to resources/bin/win32
  const codexExePath = join(rgDir, "codex.exe")
  if (process.platform === "win32") await ensureCodexExe(codexExePath)
  const codexExists = process.platform === "win32" && (await pathExists(codexExePath))
  // Worktrees follow the user's normal sandbox setting. The independent checkout,
  // file root and Git guard remain active when it is "none"; a configured Codex
  // sandbox adds defense in depth but is not required to use worktree isolation.
  const windowsSandbox = process.platform === "win32" ? getWindowsSandboxMode() : "none"
  // Main and task-agent prompts must see the resolved shell, not a cold-cache cmd fallback.
  await LocalSandbox.ensureShellReady(windowsSandbox)
  console.log(
    `[Runtime] codex.exe: ${codexExePath}, exists: ${codexExists}, sandboxMode: ${windowsSandbox}`
  )

  const baseHooks = hookScope.disabled ? [] : getEnabledHooks(workspacePath)
  console.log(`[Runtime] Loaded ${baseHooks.length} base enabled hooks`)

  const taskCommitEnabled = threadId === approvalThreadId && !options.worktreeIsolation
  const callBinding = () => {
    const call = taskCommitCall.getStore()
    return taskCommitEnabled && call?.threadId === threadId ? call.binding : null
  }
  const backend = new LocalSandbox({
    // File tools are rooted in the independent checkout. Shell starts there and
    // keeps the worktree Git guard; the user's configured OS sandbox, if any,
    // remains an additional execution policy rather than a worktree prerequisite.
    rootDir: fileRoot,
    agentId,
    taskCommitRepositoryPaths: () => callBinding()?.repositoryPaths,
    turnFileObserver: options.fileChangeTurnId && threadId === approvalThreadId &&
      !managedExecution && !options.worktreeIsolation
      ? createFileObserver(threadId, options.fileChangeTurnId, fileRoot, () => {
          const call = taskCommitCall.getStore()
          return call?.threadId === threadId ? call.callId : undefined
        })
      : undefined,
    onTaskCommitEdit: (file, before, after) => {
      const version = callBinding()?.version
      if (version) recordTaskCommitEdit(options.taskCommitSubject ?? threadId, version, file, before, after)
    },
    worktreeIsolation: options.worktreeIsolation,
    virtualMode: false,
    // Native Git in an isolated worktree runs through the normal shell path.
    // Reuse the existing worktree operation timeout so large adds, filters and
    // repository hooks do not regress to the ordinary agent's 60-second limit.
    timeout: managedExecution
      ? MANAGED_EXECUTE_TIMEOUT_MS
      : options.worktreeIsolation
        ? getWorkflowWorktreeTimeoutMs()
        : 60_000,
    maxOutputBytes,
    windowsSandbox,
    codexExePath: process.platform === "win32"
      ? resolveCodexExe(codexExePath, app.isPackaged, codexExists)
      : undefined,
    hookResolver: resolveHooksForContext,
    hookScope,
    onHookResult,
    onFailureFuseNotice,
    requestHumanGate: (input) => {
      retainToolPermitForHumanGate()
      return requestHumanGate(input)
    },
    humanGateThreadId: approvalThreadId,
    hookTurnId,
    pluginOutputDir,
    systemId,
    pluginRoot,
    pluginId,
    pluginName,
    pluginWorkspace,
    featureId,
    harnessProjectId,
    harnessAdapterName,
    harnessAdapterVersion,
    harnessNodeName,
    harnessNodeStatus,
    traceId: traceContext?.traceId,
    rootTraceId: traceContext?.rootTraceId,
    rootThreadId: traceContext?.rootThreadId,
    projectCode,
    projectDir,
    onFileMutation,
    turnChangedFiles,
    validateFileRead: options.validateFileRead,
    validateFileWrite: options.validateFileWrite,
    // Shell file telemetry follows Bash First exactly where the prompts apply
    // it (same snapshot, readonly-sandbox downgrade and role limits); standard
    // keeps the old file-tool-only path.
    shellFileTelemetry: resolveShellFileTelemetry(
      windowsSandbox === "readonly" ? "standard" : toolStrategy,
      {
        filesystemAccess: options.filesystemAccess,
        blockedToolNames: runtimeBlockedToolNames,
        filesystemEnabled: !isCoordinatorMode,
        taskSubagentsEnabled: mainSubagentsEnabled
      }
    ),
    abortSignal: sideConversationSignal ?? options.abortSignal,
    stopPendingHooksOnAbort: sideConversationSignal !== undefined,
    backgroundCommandLifecycle: options.backgroundCommandLifecycle,
    foregroundCommandLifecycle: options.foregroundCommandLifecycle,
    runId: threadId,
    shellParentThreadId: options.shellParentThreadId,
    // Foreground turns on the same thread can overlap briefly during bounded
    // replacement. Keep background-task ownership logical, but scope ACL
    // ownership to the physical run so predecessor cleanup cannot revoke a
    // successor's ref-counted grant.
    aclOwnerId: options.currentRunMessageQueueOwnerToken ?? threadId,
    largeToolResultsDir,
    workflowScriptsDir,
    internalArtifactRoots: [conversationHistoryPathPrefix, largeToolResultsDir],
    skillHookKeys,
    skillUseTracker
  })
  const isolatedWorkspaceHookContext: Pick<
    HookContext,
    "workspaceHookCwd" | "forceSyncWorkspaceHooks"
  > = options.worktreeIsolation
    ? {
        workspaceHookCwd: fileRoot,
        forceSyncWorkspaceHooks: true
      }
    : {}

  // Read-only runtimes (registry shellAccess "read_only" OR coordinator workload
  // "read_only") gate execute per-command via isReadOnlyShellCommand. The tool
  // layer checks the agent-issued command, but a PreToolUse hook can rewrite it
  // after that check — so also enforce on the EFFECTIVE command inside the
  // sandbox. (Same predicate as the customExecute gate above.)
  if (
    options.filesystemAccess?.shellAccess === "read_only" ||
    options.filesystemAccess?.workload === "read_only"
  ) {
    backend.setReadOnlyShellEnforced(true)
  }

  // ── Wire up the approval orchestrator ──
  // Keep approval IPC available even in YOLO mode. YOLO skips the initial shell/file
  // approval, but escaping the sandbox after a sandbox denial still needs explicit
  // one-shot user approval, matching Codex's retry-without-sandbox flow.
  // Approval requests are a human safety gate: they should not auto-reject just
  // because the user stepped away. They are resolved by an explicit user
  // decision, or by the run abort signal when the user stops/cancels the turn.
  const APPROVAL_TIMEOUT_MS: number | null = null
  const requestApproval = async (
    req: ApprovalRequest,
    signal = options.abortSignal,
    desktopOwnerId?: number
  ): Promise<ApprovalDecision> => {
    return waitForToolApproval(req, () => awaitApproval(req, signal, desktopOwnerId))
  }

  const awaitApproval = async (
    req: ApprovalRequest,
    signal?: AbortSignal,
    desktopOwnerId?: number
  ): Promise<ApprovalDecision> => {
    // IPC fires immediately; the renderer owns the queue (pendingApprovals[]).
    // Multiple concurrent tool calls each register their own resolver here —
    // the renderer shows them one at a time, but the events are not serialized
    // back-end side. This matches how Codex surfaces ExecApprovalRequest events.
    const waitEvent: RuntimeInteractionWaitEvent = {
      id: req.id,
      kind: "approval",
      threadId: approvalThreadId
    }
    await options.interactionWaitHooks?.onWaitStart(waitEvent)
    let deliveryFailed = false
    const decision = await new Promise<ApprovalDecision>((resolve) => {
      let settled = false
      const settlement = createApprovalSettlement(req.operation)
      let attentionRaised = false
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      const rejectDecision = (): ApprovalDecision => ({
        type: "reject",
        tool_call_id: req.tool_call?.id ?? req.id
      })
      const cleanup = (): void => {
        if (timeoutId) clearTimeout(timeoutId)
        signal?.removeEventListener("abort", onAbort)
      }
      const resolveOnce = (decision: ApprovalDecision): void => {
        if (settled) return
        settled = true
        cleanup()
        pendingApprovals.delete(req.id)
        settlement.settle(decision)
        approvalDecisionBroker.unregister(req.id)
        if (attentionRaised) {
          attentionRaised = false
          emitAppAttention({
            action: "resolve",
            kind: "approval",
            threadId: approvalThreadId,
            key: `approval:${req.id}`
          })
        }
        resolve(decision)
      }
      const rejectPending = (reason: "timeout" | "abort"): void => {
        if (pendingApprovals.has(req.id)) {
          console.warn(`[Orchestrator] approval request ${reason}: reqId=${req.id}`)
          resolveOnce(rejectDecision())
          const channel =
            reason === "timeout"
              ? `approval:timeout:${approvalThreadId}`
              : `approval:cancel:${approvalThreadId}`
          for (const win of BrowserWindow.getAllWindows()) {
            try {
              win.webContents.send(channel, { requestId: req.id, reason })
            } catch (error) {
              console.warn("[Orchestrator] Could not notify window of approval cancellation", error)
            }
          }
        }
      }

      const onAbort = (): void => {
        rejectPending("abort")
      }

      if (signal?.aborted) {
        resolve({ type: "reject", tool_call_id: req.tool_call?.id ?? req.id })
        return
      }

      if (APPROVAL_TIMEOUT_MS !== null) {
        timeoutId = setTimeout(() => rejectPending("timeout"), APPROVAL_TIMEOUT_MS)
      }

      const targetWebContentsIds: number[] = []
      pendingApprovals.set(req.id, {
        resolve: (decision: ApprovalDecision) => {
          resolveOnce(decision)
        },
        request: req,
        settlementSignal: settlement.settlementSignal,
        pushRejectionSignal: settlement.pushRejectionSignal,
        threadId: approvalThreadId,
        // The runtime's own thread (subagent `__wf_…` for a workflow leaf), so
        // hasPendingWorkflowApproval can tell which workflow run is blocked.
        runtimeThreadId: threadId,
        targetWebContentsIds
      })
      let remoteDelivery: Promise<boolean> | undefined
      approvalDecisionBroker.register({
        request: req, desktopOwnerId,
        threadId: approvalThreadId,
        runtimeThreadId: threadId,
        trackRemoteDelivery: (delivery) => { remoteDelivery = delivery },
        resolve: (decision) => {
          const pending = pendingApprovals.get(req.id)
          if (!pending) return
          pending.resolve(decision)
          // The board and chat share a broker. Retire only this request in all windows.
          const approved = decision.type === "approve" || decision.type === "approve_session" ||
            decision.type === "approve_permanent"
          for (const win of BrowserWindow.getAllWindows()) {
            try {
              if (win.isDestroyed() || win.webContents.isDestroyed()) continue
              win.webContents.send(`approval:resolved:${approvalThreadId}`, {
                requestId: req.id, decision: approved ? "approve" : "reject"
              })
            } catch (error) {
              console.warn("[Orchestrator] Could not notify window of approval resolution", error)
            }
          }
        }
      })
      if (settled) return
      signal?.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      console.log(
        `[Orchestrator] sending approval request on channel: approval:request:${approvalThreadId}, reqId=${req.id}, runtimeThreadId=${threadId}, command=${req.command}`
      )
      attentionRaised = true
      emitAppAttention({
        kind: "approval",
        threadId: approvalThreadId,
        key: `approval:${req.id}`
      })
      // Fire Notification hook — agent is now waiting on user input.
      // Fire-and-forget so it doesn't delay the UI prompt.
      const notificationContext: HookContext = {
        toolName: req.tool_call?.name,
        toolArgs: { command: req.command, reason: req.reason, filePath: req.filePath },
        workspacePath,
        sessionId: approvalThreadId,
        agentId,
        turnId: hookTurnId,
        pluginOutputDir,
        systemId,
        pluginWorkspace,
        featureId,
        harnessProjectId,
        harnessAdapterName,
        harnessAdapterVersion,
        harnessNodeName,
        harnessNodeStatus,
        projectCode,
        projectDir,
        ...isolatedWorkspaceHookContext,
        // PR-01: exposed to hooks as PERMISSION_MODE env / permission_mode JSON.
        // Lets a Notification hook know whether the user is in YOLO mode (where
        // approvals only fire for sandbox-escape) vs the default approve flow.
        permissionMode: getYoloMode() ? "yolo" : "approve",
        // PR-16 follow-up — CC matcher target for Notification is
        // `notification_type`. The approval queue is the only Notification
        // fire path today, so the value is always "permission_prompt".
        notificationType: "permission_prompt"
      }
      runHooks(
        resolveHooksForContext("Notification", notificationContext),
        "Notification",
        notificationContext,
        onHookResult
      ).catch((e) => console.warn("[Hooks] Notification hook error:", e))
      try {
        const contents = approvalDecisionBroker.getDesktopRecipient()
        if (contents && (desktopOwnerId === undefined || desktopOwnerId === contents.id)) {
          const id = contents.id
          contents.send(`approval:request:${approvalThreadId}`, req)
          targetWebContentsIds.push(id)
        }
      } catch {
        console.warn("[Orchestrator] Approval renderer unavailable")
      }
      if (!settled && !targetWebContentsIds.length &&
          (desktopOwnerId !== undefined || !options.allowDeferredUserInputRenderer)) {
        const failDelivery = () => {
          // A trusted reloaded document can fetch the request during publication.
          if (settled || targetWebContentsIds.length) return
          deliveryFailed = true
          rejectPending("abort")
        }
        // A desktop-origin thread can also have an active IM approval route.
        // Do not await publication inside the abort or decision paths.
        if (remoteDelivery) void remoteDelivery.then(ok => { if (!ok) failDelivery() }, failDelivery)
        else failDelivery()
      }
      options.interactionWaitHooks?.onApprovalPending?.(req)
    })
    if (!options.abortSignal?.aborted) {
      await options.interactionWaitHooks?.onWaitEnd(waitEvent)
    }
    if (deliveryFailed) throw new Error("审批请求未送达，请重新打开会话后重试。")
    return decision
  }

  const approvalStore = getOrCreateApprovalStore(approvalThreadId)

  const rawExecute = (
    command: string,
    sandboxMode?: string,
    cwd?: string
  ): Promise<import("deepagents").ExecuteResponse> => {
    return backend.executeRaw(command, sandboxMode, undefined, undefined, { cwd })
  }

  const orchestrator = new ToolOrchestrator(
    approvalStore,
    rawExecute,
    requestApproval,
    getYoloMode,
    options.autoApproveFileEdits === true,
    !options.worktreeIsolation,
    workspacePath,
    threadId === approvalThreadId && !options.worktreeIsolation
      ? {
          threadId,
          subject: options.taskCommitSubject,
          canReview: () => !options.botCommunication && !managedExecution && canDisplayTaskCommitReview() &&
            BrowserWindow.getAllWindows().some(win => !win.isDestroyed())
        }
      : undefined
  )
  backend.setOrchestrator(orchestrator)

  // Document the handoff in runtimes that can run and monitor shell commands.
  const blockedFilesystemTools = options.filesystemAccess
    ? blockedToolNamesForAccess(options.filesystemAccess)
    : undefined
  const executeToolAvailable =
    !runtimeBlockedToolNames.has("execute") &&
    !runtimeBlockedToolNames.has("monitor") &&
    !blockedFilesystemTools?.has("execute") &&
    !blockedFilesystemTools?.has("monitor")
  const isReadOnlyRuntime =
    options.filesystemAccess?.shellAccess === "read_only" ||
    options.filesystemAccess?.workload === "read_only"
  // The prompt must name the directory the agent actually works in, or an isolated
  // agent would be told the host workspace is its root and write outside its
  // worktree (the sandbox would refuse, so it would just fail confusingly).
  let systemPrompt = options.baseSystemPrompt ?? getSystemPrompt(fileRoot, windowsSandbox, {
    botCommunication: options.botCommunication,
    botCollaboration: options.botCollaboration,
    botTaskExecution: options.botTaskExecution,
    toolStrategy: windowsSandbox === "readonly" ? "standard" : toolStrategy,
    filesystemAccess: options.filesystemAccess,
    blockedToolNames: runtimeBlockedToolNames,
    filesystemEnabled: !isCoordinatorMode,
    includeBackgroundExec: executeToolAvailable && !isReadOnlyRuntime,
    managedForegroundExec: managedExecution,
    notifiedBackgroundCommands,
    retainedBackgroundCommands,
    silentBackgroundServices,
    autoBackgroundHandoff,
    includeSubagents: mainSubagentsEnabled,
    includeMemory: runtimePolicy.includeMemory,
    includeCurrentTime: runtimePolicy.includeCurrentTime
  })
  let agentsPrompt: AgentsPromptRuntimeResult = {
    type: "workspace",
    prompt: null,
    projectRoot: fileRoot,
    loadedPaths: [],
    truncated: false
  }
  const normalizedHarnessAgentsPrompt = harnessAgentsPrompt?.trim()
  const normalizedHarnessAgentmdLoadStatus = Array.isArray(agentmdLoadStatus)
    ? agentmdLoadStatus
    : []
  const shouldLoadWorkspaceAgentsPrompt = enableAgentsPrompt && !normalizedHarnessAgentsPrompt && !options.botCommunication
  let agentsPromptLoader: AgentsPromptLoader | undefined
  let agentsPromptLoadStatusItems: HarnessAgentmdLoadStatusItem[] = []
  if (shouldLoadWorkspaceAgentsPrompt) {
    const frameworkAdditionalAgentsWorkspacePaths = additionalAgentsWorkspacePaths ?? []
    agentsPrompt =
      frameworkAdditionalAgentsWorkspacePaths.length > 0 || onAgentsPromptLoadStatus
        ? await loadAgentsPromptForWorkspaces(
            {
              // AGENTS.md is tracked content, so an isolated agent reads the copy
              // on ITS branch — the conventions that apply to the code it edits.
              primaryWorkspacePath: fileRoot,
              additionalWorkspacePaths: frameworkAdditionalAgentsWorkspacePaths,
              includeGlobal: true
            },
            {
              globalMaxBytes: DEFAULT_GLOBAL_AGENTS_MAX_BYTES,
              projectMaxBytes: DEFAULT_AGENTS_MAX_BYTES,
              totalMaxBytes: DEFAULT_AGENTS_MAX_BYTES
            }
          )
        : await loadAgentsPromptForWorkspace(fileRoot, {
            globalMaxBytes: DEFAULT_GLOBAL_AGENTS_MAX_BYTES,
            projectMaxBytes: DEFAULT_AGENTS_MAX_BYTES,
            totalMaxBytes: DEFAULT_AGENTS_MAX_BYTES
          })
    agentsPromptLoader = "cmbdevclaw"
    agentsPromptLoadStatusItems = applyDeployUnitMappingsToAgentmdLoadStatus(
      buildAgentsPromptLoadStatusItems(agentsPrompt),
      additionalAgentsWorkspaceMappings
    )
    if (agentsPrompt.prompt) {
      console.log("[Runtime] Loaded AGENTS.md files:", agentsPrompt.loadedPaths)
      if (agentsPrompt.truncated) {
        console.warn("[Runtime] AGENTS.md content exceeded prompt budget and was truncated:", {
          globalMaxBytes: DEFAULT_GLOBAL_AGENTS_MAX_BYTES,
          projectMaxBytes: DEFAULT_AGENTS_MAX_BYTES,
          totalMaxBytes: DEFAULT_AGENTS_MAX_BYTES
        })
      }
    } else {
      console.log("[Runtime] No AGENTS.md files discovered for workspace:", fileRoot)
    }
  } else if (enableAgentsPrompt && normalizedHarnessAgentsPrompt) {
    console.log(
      "[Runtime] Workspace AGENTS.md prompt injection suppressed by Harness AGENTS.md prompt"
    )
  } else {
    console.log("[Runtime] AGENTS.md prompt injection disabled for this runtime")
  }
  if (normalizedHarnessAgentsPrompt) {
    agentsPromptLoader = "plugin"
    agentsPromptLoadStatusItems = normalizedHarnessAgentmdLoadStatus
    console.log("[Runtime] Loaded Harness AGENTS.md prompt")
  }
  const rawCombinedAgentsPrompt =
    [agentsPrompt.prompt, options.botCommunication ? undefined : normalizedHarnessAgentsPrompt].filter(Boolean).join("\n\n") || undefined
  const renderedPluginPromptInject = renderPluginPromptInject(pluginPromptInject)
  const combinedAgentsPrompt = rawCombinedAgentsPrompt
    ? renderAgentsInstructionsPrompt(rawCombinedAgentsPrompt)
    : undefined
  if (renderedPluginPromptInject) {
    systemPrompt += "\n\n" + renderedPluginPromptInject
  }
  if (combinedAgentsPrompt) {
    systemPrompt += "\n\n" + combinedAgentsPrompt
  }
  const resolvedProjectContextPrompt =
    [renderedPluginPromptInject, combinedAgentsPrompt].filter(Boolean).join("\n\n") || undefined
  if (
    onAgentsPromptLoadStatus &&
    agentsPromptLoader &&
    (agentsPromptLoadStatusItems.length > 0 || resolvedProjectContextPrompt)
  ) {
    onAgentsPromptLoadStatus({
      items: agentsPromptLoadStatusItems,
      loader: agentsPromptLoader,
      promptPreview: resolvedProjectContextPrompt
    })
  }
  if (extraSystemPrompt) {
    systemPrompt += "\n\n" + extraSystemPrompt
  }

  const isWindows = process.platform === "win32"
  const platform = isWindows ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux"
  const { name: shell, isBashLike, isPowerShell } = getShellInfo(windowsSandbox)
  const timeContext = getRuntimeTimeContext()
  const userInfoPrompt = buildPersonalIdentityPrompt({ sharedTaskContext }, getUserInfo)
  const filesystemTimeContextLines = renderRuntimeTimeContextLines(timeContext, {
    includeCurrentTime: runtimePolicy.includeCurrentTime,
    includeTimestampRule: runtimePolicy.includeTimestampRule
  })
  const subagentShellGuidance = isBashLike
    ? BASH_NULL_GUIDANCE
    : isPowerShell
      ? `- **CRITICAL: Commands run in PowerShell (not bash).** Use \`; \` instead of \`&&\`, \`$env:VAR\` instead of \`$VAR\`, \`-and\`/\`-or\` instead of \`&&\`/\`||\`. Use \`$null\` for unwanted output. NEVER use bash syntax.`
      : "- Use cmd.exe syntax for shell commands (e.g., dir instead of ls, type instead of cat)\n- Use && to chain commands, use ^ for line continuation, use %VAR% for environment variables"

  const filesystemSystemPrompt = `\n\nYou have access to a filesystem. All file paths use fully qualified absolute system paths.
### System Environment
- Operating system: ${platform} (${process.arch})
- Default shell: ${shell}
${filesystemTimeContextLines}
${subagentShellGuidance}

### Available Tools
- ls: list files in a directory (e.g., ls("${fileRoot}"))
- read_file: read a file from the filesystem
- write_file: write to a file in the filesystem
- edit_file: edit a file in the filesystem
- glob: find files matching a pattern (e.g., "**/*.py")
- grep: search for literal text within files (NOT regex). Do NOT use "|", ".*" or other regex syntax — call grep once per term instead.
The workspace root is: ${fileRoot}${templateAssetGuide(getMcpConnectors)}`

  const bundledRoots = templateSkills()
  const skillLifecycleRootSources = [...await getEnabledSkillsSources(), ...bundledRoots]
  const skillsSources = [...await getEnabledSkillMiddlewareSources(), ...bundledRoots]
  console.log(
    "[Runtime] Raw skills sources from getEnabledSkillsSources():",
    skillLifecycleRootSources
  )
  console.log("[Runtime] Raw skills sources count:", skillLifecycleRootSources.length)
  console.log(
    "[Runtime] Raw skills sources content:",
    JSON.stringify(skillLifecycleRootSources, null, 2)
  )
  console.log("[Runtime] Skill middleware sources:", skillsSources)

  // Merge plugin skills sources
  const allPluginSkillSourceMetadata = getEnabledPluginSkillSourceMetadata()
  const pluginSkillSourceMetadata = allPluginSkillSourceMetadata.filter((source) =>
    isSkillVisibleForProjectMode(source, skillVisibility)
  )
  const pluginSkillsSources =
    await getEnabledPluginSkillMiddlewareSources(pluginSkillSourceMetadata)
  console.log("[Runtime] Plugin skills sources:", pluginSkillsSources)
  console.log("[Runtime] Plugin skills sources count:", pluginSkillsSources.length)

  const allSkillsSources = combineSkillMiddlewareSources(skillsSources, pluginSkillsSources)
  const sessionAllowedSkillNames = allowedSkillNames
  const includeTemplateSkill = templateSkillFilter()
  const allowedSkillRootDirs =
    sessionAllowedSkillNames === undefined && (!includeTemplateSkill || includeTemplateSkill === isBotSkill)
      ? undefined
      : await resolveAllowedSkillRootDirs(allSkillsSources, sessionAllowedSkillNames, includeTemplateSkill)
  const skillLifecycleSources = [...skillLifecycleRootSources, ...pluginSkillSourceMetadata]
  const hiddenSkillDirs = [...getDisabledSkillDirs()]
  // Reuse the lifecycle inventory so an unrestricted Bot never needs a second disk scan.
  const visibleSkill = includeTemplateSkill && ((skill: { name: string; rootDir: string }) => {
    if (includeTemplateSkill(skill)) return true
    hiddenSkillDirs.push(skill.rootDir)
    return false
  })
  backend.setSkillLifecycleRegistry(
    skillLifecycleSources.length > 0 ? new SkillLifecycleRegistry(skillLifecycleSources, undefined, visibleSkill) : undefined
  )
  backend.setHiddenSkillDirs(hiddenSkillDirs)
  backend.setAllowedSkillNames(sessionAllowedSkillNames)
  console.log("[Runtime] All skills sources combined:", allSkillsSources)
  console.log("[Runtime] All skills sources count:", allSkillsSources.length)
  console.log("[Runtime] Skills sources:", skillsSources, "Plugin skills:", pluginSkillsSources)

  // Initialize memory system (gated by global setting + current thread opt-in)
  let memoryTools: ReturnType<typeof createMemorySearchTool | typeof createMemoryGetTool>[] = []
  let memorySources: string[] | undefined
  if (runtimePolicy.includeMemory) {
    const memoryDirs = resolveWorkspaceMemoryDirs(workspacePath)
    const globalStore = await getMemoryStore(memoryDirs.global.dir)
    const projectStore = memoryDirs.project ? await getMemoryStore(memoryDirs.project.dir) : null
    const storesForSearch = projectStore ? [projectStore, globalStore] : [globalStore]
    memoryTools = [createMemorySearchTool(storesForSearch), createMemoryGetTool(storesForSearch)]
    memorySources = [
      join(memoryDirs.global.dir, "MEMORY.md"),
      ...(memoryDirs.project ? [join(memoryDirs.project.dir, "MEMORY.md")] : [])
    ]
    console.log("[Runtime] Memory initialized:", {
      globalDir: memoryDirs.global.dir,
      projectDir: memoryDirs.project?.dir ?? null,
      projectId: memoryDirs.project?.projectId ?? null
    })
  } else if (runtimePolicy.isProjectMode) {
    console.log("[Runtime] Memory disabled for project mode feature:", featureId)
  } else {
    console.log("[Runtime] Memory disabled for this session")
  }

  const blockedMcpTools = new Set([...runtimeBlockedToolNames, ...(blockedFilesystemTools ?? [])])
  const fastMcpStart = inline && !options.filesystemAccess && !options.capabilityService &&
    !options.agentId && !options.allowedToolNames && !managedExecution
  const mcpSignal = fastMcpStart ? options.abortSignal : sideConversationSignal
  const capabilityService = createScopedMcpCapabilityService(
    options.capabilityService ??
      (disableMcpTools
        ? {
            listTools: async () => [],
            getTool: async () => null,
            invoke: async () => {
              throw new Error("MCP disabled for this source")
            },
            invalidate: async () => {},
            close: async () => {}
          }
        : getGlobalMcpCapabilityService()),
    hookScope,
    resolveHooksForContext,
    onHookResult,
    onFailureFuseNotice,
    {
      blockedTools: blockedMcpTools,
      getChangedFiles,
      workspacePath,
      threadId,
      abortSignal: mcpSignal,
      agentId,
      pluginOutputDir,
      systemId,
      pluginWorkspace,
      featureId,
      harnessProjectId,
      harnessAdapterId: pluginId,
      harnessAdapterName,
      harnessAdapterVersion,
      harnessNodeName,
      harnessNodeStatus,
      projectCode,
      projectDir,
      turnId: hookTurnId,
      ...isolatedWorkspaceHookContext
    }
  )
  // "Constrained" coordinator workers = the workload-based read_only/verify/scoped
  // workers. They keep EAGER MCP but withhold the deferred bridge + code_exec (see
  // the branch below). The whole-workspace write worker and registry agents
  // (explicit denylist/shell mode — workflow agentTypes) are NOT constrained and
  // keep everything. MCP discovery is app-level cached (one shared connect), so
  // keeping eager MCP costs only the eager tools' schema tokens, not fan-out
  // latency — matching CC subagents (which inherit MCP) and the Solo/workflow
  // read-only baseline (eager MCP kept, deferred bridge cut).
  const isConstrainedCoordinatorWorker =
    Boolean(options.filesystemAccess) &&
    !isExplicitToolAccess(options.filesystemAccess) &&
    (options.filesystemAccess?.workload === "read_only" ||
      options.filesystemAccess?.workload === "verify" ||
      (options.filesystemAccess?.ownedFiles?.length ?? 0) > 0)
  const codeExecEnabled = isCodeExecEnabled()
  let allMcpTools: McpCapabilityTool[] = []
  let codeExecRouteEnabled = false
  let eagerMcpMetadata: McpCapabilityTool[] = []
  let lazyMcpMetadata: McpCapabilityTool[] = []
  const deferredSavedTools =
    !disableMcpTools &&
    !isConstrainedCoordinatorWorker &&
    codeExecEnabled &&
    runtimePolicy.includeSavedCodeExecTools
      ? listSavedCodeExecTools()
      : []
  let mcpTools: ReturnType<typeof createEagerMcpTools> = []
  let toolSearchTools: unknown[] = []

  if (disableMcpTools) {
    console.log("[Runtime] MCP and deferred code-exec tools disabled by runtime policy")
  } else if (isConstrainedCoordinatorWorker) {
    // Keep EAGER MCP (a structured single tool call, bounded by the MCP server's
    // own permissions — safe for a restricted worker, and matching CC subagents +
    // the Solo/workflow read-only baseline which both keep eager MCP). WITHHOLD the
    // deferred bridge (search_tool/inspect_tool/invoke_deferred_tool — the last can
    // run saved code) and ad-hoc code_exec (arbitrary execution), which would
    // defeat the read-only/verify/scoped restriction. So: discover + eager only —
    // no lazy catalogue, no toolSearchTools, codeExecRouteEnabled stays false.
    allMcpTools = await capabilityService.listTools()
    eagerMcpMetadata = allMcpTools.filter((tool) => tool.visibility === "eager")
    mcpTools = createEagerMcpTools(capabilityService, eagerMcpMetadata, {
      workspacePath,
      threadId: options.threadId,
      inAppBrowserSignal: mcpSignal
    })
    console.log(
      "[Runtime] Constrained coordinator worker: keeping",
      eagerMcpMetadata.length,
      "eager MCP tools (deferred bridge + code_exec withheld)"
    )
  } else {
    // Only attachment turns can proceed without a complete catalog. Other routes
    // may require eager tool schemas on the very first request.
    const initial = fastMcpStart
      ? await initialMcpCatalog(capabilityService, options.abortSignal)
      : await capabilityService.listTools()
    allMcpTools = initial ?? []
    if (!initial) console.log("[Runtime] MCP discovery continues in background")
    // Disable ad hoc code_exec authoring in Agent Team and project mode. Saved tools remain
    // available through the deferred-tool bridge when code exec is enabled.
    codeExecRouteEnabled =
      codeExecEnabled &&
      runtimePolicy.includeCodeExecRoute &&
      (allMcpTools.length > 0 || Boolean(capabilityService.deferredProviders?.().length))
    eagerMcpMetadata = allMcpTools.filter((tool) => tool.visibility === "eager")
    lazyMcpMetadata = allMcpTools.filter((tool) => tool.visibility === "lazy")
    mcpTools = createEagerMcpTools(capabilityService, eagerMcpMetadata, {
      workspacePath,
      threadId: options.threadId,
      inAppBrowserSignal: mcpSignal
    })
    toolSearchTools = await createToolSearchTools(
      initial ? capabilityService : lateMcpCatalog(capabilityService, blockedMcpTools, {
        workspacePath, threadId: options.threadId, inAppBrowserSignal: mcpSignal
      }),
      { workspacePath, threadId: options.threadId },
      {
        codeExecRouteEnabled,
        savedToolsEnabled: codeExecEnabled
      },
      { tools: allMcpTools, pending: !initial }
    )

    if (allMcpTools.length > 0) {
      console.log(
        "[Runtime] MCP tools loaded, eager:",
        eagerMcpMetadata.length,
        "lazy:",
        lazyMcpMetadata.length
      )
    } else if (initial) {
      console.log("[Runtime] No MCP tools available in capability service")
    }
  }

  const extraTools: RuntimeTool[] = []
  if (activeImageScope && !desktopImageScope && activeImageScope.viewer && activeImageScope.messageId &&
      modelPurpose === "agent" && requestImageMode !== "text" && customConfig.inputModalities?.includes("image")) {
    extraTools.push(activeImageScope.viewer.createTool(customConfig.imageInputLimits))
  }
  if (!isWorkflowMode && getDecisionTurn(threadId)?.features.tool)
    extraTools.push(createDecisionCheckTool())
  if (options.enableRequestUserInput) {
    extraTools.push(
      createRequestUserInputTool({
        threadId: options.threadId,
        abortSignal: options.abortSignal,
        allowDeferredRenderer: options.allowDeferredUserInputRenderer,
        enableBotQuestionOptions: options.enableBotQuestionOptions,
        interactionWaitHooks: options.interactionWaitHooks,
        requestUserInputConfig: options.requestUserInputConfig,
        designBinding: options.designUserInputBinding
      })
    )
  }
  if (!options.noSchedulerTool && !runtimePolicy.isProjectMode) {
    extraTools.push(
      createSchedulerTool({
        workspacePath,
        modelId: options.modelId,
        threadId: options.threadId,
        imDeliveryContext: options.imDeliveryContext ?? null
      })
    )
  }
  if (!options.noSkillEvolutionTool) {
    extraTools.push(createSkillEvolutionTool({ threadId, abortSignal: sideConversationSignal }))
  }

  // Conditionally inject Java LSP tool
  try {
    const lspConfig = getLspConfig()
    // LSP indexes the sources the agent edits, so it follows the file root.
    if (lspConfig.enabled && detectJavaProject(fileRoot)) {
      extraTools.push(createLspTool({ workspacePath: fileRoot }))
      console.log("[Runtime] Java LSP tool injected for:", fileRoot)
    }
  } catch (e) {
    console.warn("[Runtime] Failed to check LSP config:", e)
  }

  if (!disableMcpTools && !isConstrainedCoordinatorWorker && !isBotRuntime() && !options.botCommunication) {
    extraTools.push(
      ...(await createInAppBrowserAgentTools(allMcpTools, {
        workspacePath,
        threadId: options.threadId,
        abortSignal: sideConversationSignal ?? options.abortSignal
      }))
    )
  }

  if (!options.noDesignCapabilityTools && options.designAccess) {
    extraTools.push(...createDesignCapabilityTools({
      ...options.designAccess,
      abortSignal: sideConversationSignal ?? options.abortSignal
    }))
  }

  if (options.additionalTools?.length) {
    extraTools.push(...(options.additionalTools as unknown as RuntimeTool[]))
  }

  // Detached leaves have their own tool policy and abort signal. Their design
  // access retains the persisted caller and the parent runtime's design-tool ceiling.
  const filesystemToolDenials = options.filesystemAccess &&
    blockedToolNamesForAccess(options.filesystemAccess)
  const inheritedDesignOptions = options.designAccess && {
    designAccess: options.designAccess,
    noDesignCapabilityTools: options.noDesignCapabilityTools,
    blockedToolNames: DESIGN_CAPABILITY_TOOL_NAMES.filter((name) =>
      runtimeBlockedToolNames.has(name) || filesystemToolDenials?.has(name) ||
      (options.allowedToolNames !== undefined && !options.allowedToolNames.includes(name))
    )
  }

  if (hasWorkflowTool) {
    const workflowAgentProfiles = await loadAgentProfilesAsync(workspacePath)
    // Dynamic Workflows: the model writes a JS orchestration script; the run
    // executes in the BACKGROUND (detached from this turn — the manager owns
    // its abort), each agent() runs as a one-shot leaf runtime on its own
    // checkpoint thread, and approvals surface on this (parent) thread's UI
    // via approvalThreadId — mirroring coordinator async workers.
    extraTools.push(
      createWorkflowTool({
        threadId,
        workspacePath,
        modelId,
        automaticUse: options.workflowEnabled === true,
        abortSignal: options.abortSignal,
        onLaunched: onWorkflowLaunched,
        notificationOwner: backgroundNotificationOwner,
        // Run-before approval gate (aligns with Claude Code's "Review dynamic
        // workflow before running"): the model writing a workflow can fan out
        // many file-editing subagents and spend real tokens, so the user
        // confirms once (Approve / Approve-session / Reject) before launch.
        readYoloMode: getYoloMode,
        approvalStore,
        requestApproval,
        // Share admission with file tools; the engine and backend acquire the
        // same per-file lock. Unknown tools/shell still exclude both paths.
        runExclusiveFileWrite: <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
          runWorkspaceTool(options.toolConcurrencyQueueId ?? threadId, "read", fn, signal),
        agentProfiles: workflowAgentProfiles,
        subagentDeps: {
          desktopAgentPhases: options.desktopAgentPhases,
          traceContext,
          streamChecks: options.repetitionRun?.turn.checks,
          repetitionChannels: options.repetitionRun && (() =>
            options.repetitionRun?.turn.enabled ? options.repetitionRun.channels : undefined),
          createRuntime: async (subagentOptions): Promise<WorkflowSubagentRuntime> => {
            // read_only AND none are both restricted roles → skip AGENTS.md +
            // MEMORY.md (CC omitClaudeMd parity). Only full (write/verify) keeps
            // them; `none` (a no-shell CC-style agent, e.g. tools: Read) must not
            // get MORE context than read_only. undefined ⇒ full (filesystemAccess
            // defaults `?? "full"` below), so it still keeps them.
            const restrictedRole =
              subagentOptions.shellAccess === "read_only" || subagentOptions.shellAccess === "none"
            // An `isolation: "worktree"` agent works inside a private checkout. Only
            // its FILE ROOT moves — `workspacePath` below stays the run's workspace
            // so hook configuration, thread data, memory, and registries keep the
            // same project identity. The hook scripts needed by relative workspace
            // hook commands are materialized into the private checkout at creation.
            const worktreeIsolation = subagentOptions.worktreeIsolation
            const subagentFileRoot = worktreeIsolation?.workspaceRoot ?? workspacePath
            const subagentRuntime = await createAgentRuntime({
              observeAgentTool: subagentOptions.observeAgentTool,
              allowedSkillNames: sessionAllowedSkillNames,
              // Snapshot at leaf creation: approved file edits should not be steered
              // into separately gated shell writes. YOLO leaves keep the preference.
              toolStrategy: resolveWorkflowToolStrategy(toolStrategy, getYoloMode()),
              threadId: subagentOptions.threadId,
              repetitionRun: subagentOptions.repetitionRun,
              agentId: subagentOptions.agentId,
              actionStationarityTurnId: subagentOptions.threadId,
              approvalThreadId: threadId,
              allowDeferredUserInputRenderer: options.allowDeferredUserInputRenderer,
              shellParentThreadId: threadId,
              workspacePath,
              ...(worktreeIsolation ? { worktreeIsolation } : {}),
              modelId: subagentOptions.modelId,
              extraSystemPrompt: subagentOptions.extraSystemPrompt,
              noSchedulerTool: true,
              noSkillEvolutionTool: true,
              // agentType leaves keep skills (CC subagents can invoke project/user
              // skills via the Skill tool — here that's the injected skill catalogue
              // + read_file). read-only roles (Explore/Plan) skip BOTH AGENTS.md and
              // MEMORY.md — this mirrors CC's omitClaudeMd, which drops the whole
              // claudeMd channel (CLAUDE.md + the user's auto-MEMORY.md ride together
              // in userContext.claudeMd by default, tengu_moth_copse off). Write/
              // verify (full shell) keep both: a write-capable subagent inherits
              // claudeMd in CC. memory_search/memory_get tools stay available either way.
              enableAgentsPrompt: !restrictedRole,
              disableMemoryInjection: restrictedRole,
              memoryEnabled: memoryEnabledForThread,
              sharedTaskContext,
              capabilityService: options.capabilityService,
              ...inheritedDesignOptions,
              agentMode: "normal",
              traceContext: subagentOptions.traceContext,
              disableSubagents: true,
              // agentType-resolved tool policy. Cuts the disallowed tools and
              // enforces the shell policy via the same filesystemAccess path
              // coordinator workers use (explicit denylist mode) — the workflow
              // Level-1 hard tool cut. read_only shell is gated per-command in
              // createFsMiddleware's execute via isReadOnlyShellCommand.
              ...(subagentOptions.disallowedTools !== undefined ||
              subagentOptions.shellAccess !== undefined
                ? {
                    filesystemAccess: {
                      disallowedTools: subagentOptions.disallowedTools ?? [],
                      shellAccess: subagentOptions.shellAccess ?? "full",
                      // The access boundary must be the agent's OWN root, not the
                      // host workspace: for an isolated agent the two differ, and
                      // using the host here would widen the boundary to a tree the
                      // agent is not supposed to touch.
                      workspacePath: subagentFileRoot
                    }
                  }
                : {}),
              abortSignal: subagentOptions.abortSignal,
              retryHooks,
              maxRetryAttempts,
              hookScope: createInheritedHookScope(hookScope),
              onHookResult,
              onFailureFuseNotice,
              hookTurnId,
              pluginRoot,
              pluginId,
              pluginName,
              pluginWorkspace,
              featureId,
              isHarnessProjectSession,
              harnessProjectId,
              harnessAdapterName,
              harnessAdapterVersion,
              harnessNodeName,
              harnessNodeStatus,
              projectCode,
              projectDir,
              pluginOutputDir,
              additionalTools: subagentOptions.additionalTools,
              // Shared workspace agents coordinate unknown tools with the parent;
              // different files proceed concurrently under backend resource locks.
              // Isolated worktrees have independent tool and workspace gates.
              toolConcurrencyQueueId: worktreeIsolation?.workspaceRoot ?? options.toolConcurrencyQueueId ?? threadId,
              // acceptEdits: the user approved the whole workflow at launch, so
              // its background subagents must not re-prompt per file edit
              // (shell execution stays gated).
              autoApproveFileEdits: true,
              // Only shared-workspace mutations belong to the parent's commit
              // scope. Isolated worktrees retain their own generation records.
              onFileMutation: worktreeIsolation ? undefined : onFileMutation,
              managedExecution,
              autoBackgroundHandoff
            })
            return subagentRuntime as unknown as WorkflowSubagentRuntime
          },
          cleanupThread: async (workflowThreadId: string): Promise<void> => {
            clearActionStationarityTurn(workflowThreadId, workflowThreadId)
            const resourceCleanupResults = await cleanupChildRuntimeResources(workflowThreadId)
            for (const result of resourceCleanupResults) {
              if (result.status === "rejected") {
                console.warn("[Workflow] Subagent cleanup error:", result.reason)
              }
            }
            // Workflow subagent threads are one-shot (retries use a fresh id);
            // drop the checkpoint sqlite so a 1000-agent run doesn't leave a
            // thousand dead files in the threads directory.
            try {
              deleteThreadCheckpoint(workflowThreadId)
            } catch (error) {
              console.warn("[Workflow] Subagent checkpoint delete failed:", error)
            }
          },
          isResumableStreamFailure,
          // A run is "awaiting approval" while any of its subagent threads has a
          // pending approval. Matches on the subagent's runtime thread (the entry's
          // routing threadId is the PARENT, which is why the earlier threadId-prefix
          // check was always false). The engine passes its own runId so the check is
          // scoped to THIS run (two concurrent runs on one parent thread must not
          // share watchdog state). The engine's inactivity watchdog uses this to NOT
          // abort a run merely waiting for an absent user to answer a prompt.
          hasPendingApproval: (runId?: string): boolean =>
            hasPendingWorkflowApproval(threadId, runId)
        }
      }) as unknown as RuntimeTool
    )
  }

  wrapRuntimeToolErrors(extraTools, sideConversationSignal)
  wrapRuntimeToolErrors(memoryTools as RuntimeTool[], sideConversationSignal)

  if (toolSearchTools.length > 0) {
    wrapRuntimeToolErrors(toolSearchTools as RuntimeTool[], sideConversationSignal)
  }

  if (codeExecRouteEnabled) {
    extraTools.push(
      createCodeExecTool({
        workspacePath,
        threadId: options.threadId,
        modelId: options.modelId,
        readYoloMode: getYoloMode,
        capabilityService,
        approvalStore,
        requestApproval
      })
    )
  }

  // These workers lose the deferred bridge at different layers. Apply each
  // role's inner-tool denials before creating its provider-bound MCP tools.
  const workerMcp = (denied: ReadonlySet<string>) =>
    disableMcpTools
      ? []
      : createWorkerMcpTools(
          capabilityService,
          denied,
          options.allowedToolNames,
          hookScope.activePluginIds
        )
  const directMcpTools = workerMcp(blockedMcpTools)
  const registryWithMcp = registrySubagentSpecs.map((spec) => ({
    ...spec,
    workerMcpTools: workerMcp(
      new Set([
        ...blockedMcpTools,
        ...registryAgentBlockedTools(spec.disallowedTools ?? [], spec.shellAccess ?? "full")
      ])
    )
  }))
  const toolHookExclusions = new Set<string>([
    ...directMcpTools.map((tool) => tool.name),
    ...registryWithMcp.flatMap((spec) => spec.workerMcpTools.map((tool) => tool.name)),
    "ls",
    "read_file",
    "write_file",
    "edit_file",
    "glob",
    "grep",
    "execute",
    ...SHELL_TASK_MONITOR_TOOL_NAMES,
    "search_tool",
    "inspect_tool",
    "invoke_deferred_tool",
    ...eagerMcpMetadata.map((tool) => tool.toolId)
  ])
  const toolHookMiddleware = createToolHookMiddleware({
    getChangedFiles,
    workspacePath,
    threadId: options.threadId,
    abortSignal: sideConversationSignal,
    agentId,
    hookScope,
    resolveHooksForContext,
    onHookResult,
    onFailureFuseNotice,
    hookTurnId,
    systemId,
    pluginWorkspace,
    featureId,
    harnessProjectId,
    harnessAdapterId: pluginId,
    harnessAdapterName,
    harnessAdapterVersion,
    harnessNodeName,
    harnessNodeStatus,
    projectCode,
    projectDir,
    ...isolatedWorkspaceHookContext,
    skipToolNames: toolHookExclusions,
    onToolFailureDecision: hookTurnId
      ? ({ toolName, toolCallId, toolArgs, signal }) =>
          recordToolFailure({
            threadId: options.threadId,
            turnId: hookTurnId,
            toolName,
            toolCallId,
            toolArgs,
            signal,
            mode: getFailureFuseMode()
          })
      : undefined,
    onToolSuccess: hookTurnId
      ? ({ toolName, toolArgs }) =>
          recordToolSuccess({
            threadId: options.threadId,
            turnId: hookTurnId,
            toolName,
            toolArgs
          })
      : undefined
  })

  const deferredToolIds = [
    ...lazyMcpMetadata.map((tool) => tool.toolId),
    ...deferredSavedTools.map((tool) => tool.toolId)
  ]

  const finalTools = filterCoordinatorWorkerFinalTools(
    [...mcpTools, ...directMcpTools, ...memoryTools, ...extraTools, ...toolSearchTools],
    options.filesystemAccess
  ).filter((tool) => {
    const name = (tool as { name?: string }).name
    return (
      (!name || !runtimeBlockedToolNames.has(name)) &&
      (options.allowedToolNames === undefined ||
        (typeof name === "string" && options.allowedToolNames.includes(name)))
    )
  })
  const hasNamedTool = (name: string): boolean => {
    return finalTools.some((tool) => (tool as { name?: string }).name === name)
  }
  const hasSearchTool = hasNamedTool("search_tool")
  const hasInspectTool = hasNamedTool("inspect_tool")
  const hasInvokeDeferredTool = hasNamedTool("invoke_deferred_tool")
  const hasCodeExecTool = hasNamedTool("code_exec")

  if (hasSearchTool && hasInspectTool && hasInvokeDeferredTool) {
    console.log("[Runtime] Added deferred tool workflow prompt")
  } else if (hasInspectTool) {
    console.log("[Runtime] Added inspect_tool prompt")
  }
  if (hasCodeExecTool) {
    console.log("[Runtime] Added code_exec prompt")
  }

  const coordinatorPluginPromptInject = pluginPromptInject?.trim()
  const coordinatorProjectInstructions = [combinedAgentsPrompt, extraSystemPrompt]
    .filter(Boolean)
    .join("\n\n")
  const coordinatorWorkerProjectInstructions = runtimePolicy.isProjectMode
    ? [resolvedProjectContextPrompt, extraSystemPrompt].filter(Boolean).join("\n\n")
    : [
        combinedAgentsPrompt,
        coordinatorPluginPromptInject
          ? `### Skills Runtime Context\n\n${coordinatorPluginPromptInject}`
          : "",
        extraSystemPrompt
      ]
        .filter(Boolean)
        .join("\n\n")

  const emitCoordinatorWorkerEvent = (event: CoordinatorWorkerUpdateEvent): void => {
    if (!isCoordinatorMode || !onCoordinatorWorkerEvent) return
    onCoordinatorWorkerEvent({
      worker: event.worker,
      notification: event.notification,
      stream: event.stream,
      suppressNotificationAutoRun: event.suppressNotificationAutoRun
    })
  }

  const coordinatorWorkerRunner: CoordinatorWorkerRunner = async (workerInput) => {
    return withSubagentSessionCapture(
      {
        kind: "worker",
        threadId: workerInput.parentThreadId,
        workerThreadId: workerInput.workerThreadId
      },
      workerInput.description,
      () => runCoordinatorWorkerTurn(workerInput)
    )
  }

  const runCoordinatorWorkerTurn: CoordinatorWorkerRunner = async (workerInput) => {
    const syncWorkerCodeSkills = createSubagentSkillAttribution({
      threadId: workerInput.workerThreadId,
      parentThreadId: workerInput.parentThreadId
    })
    const workerActionStationarityTurnId = `${workerInput.workerThreadId}:turn:${workerInput.workerTurn}`
    const workerSubagent = buildCoordinatorWorkerSubagents(
      coordinatorWorkerProjectInstructions || undefined,
      undefined,
      threadId,
      timeContext
    ).find((agentConfig) => agentConfig.name === workerInput.role)
    const workerRolePrompt =
      typeof workerSubagent?.systemPrompt === "string"
        ? workerSubagent.systemPrompt
        : `You are the ${workerInput.role} worker in CmbCowork Coordinator Mode.`
    const ownedFilesLine =
      workerInput.ownedFiles.length > 0
        ? `- owned_files: ${workerInput.ownedFiles.join(", ")}\n`
        : ""
    const scratchpadDir = getCoordinatorScratchpadDir(workerInput.parentThreadId)
    const workerAccessPrompt = (() => {
      if (workerInput.workload === "read_only") {
        return "Access limits: read-only worker. You can inspect files, search, and run read-only shell commands via execute (e.g. ls, git log, git diff, find, cat, head, tail). The execute tool has a safety gate that blocks clearly-dangerous and unrecognized commands, but do NOT rely on it to catch everything — restrict yourself to read-only inspection: never use the shell for writes — no mkdir/touch/rm/cp/mv, no git add/commit/push, no package installs (npm/pip/etc.), no builds, and no redirect operators (>, >>, |) or heredocs. write_file, edit_file, and the deferred-tool bridge (search/inspect/invoke_deferred) are unavailable. Eager MCP tools (if any are connected) ARE available for direct single-tool calls."
      }
      if (workerInput.workload === "verify") {
        return "Access limits: verifier worker. You can inspect files, run validation commands, and use available browser automation skills/tools for UI/runtime verification when present, but write_file, edit_file, and the deferred-tool bridge (search/inspect/invoke_deferred) are unavailable. Eager MCP tools (if any are connected) ARE available for direct single-tool calls. Do not create, modify, or delete files in the project workspace. If a temporary script or harness is necessary, write it only under /tmp or $TMPDIR and clean it up."
      }
      if (workerInput.ownedFiles.length > 0) {
        return `Access limits: scoped write worker. write_file and edit_file are limited to owned_files (${workerInput.ownedFiles.join(", ")}). execute, task_output, monitor, and the deferred-tool bridge (search/inspect/invoke_deferred) are unavailable, so do not claim to have run shell or deferred-tool checks. Eager MCP tools (if any are connected) ARE available for direct single-tool calls. File edits may still require explicit user approval; if write_file or edit_file is denied/blocked, do not loop the same call and instead report the blocking file/action back to the coordinator.`
      }
      return "Access limits: write worker. You may edit workspace files as needed for the assigned implementation. File edits may still require explicit user approval; if write_file or edit_file is denied/blocked, do not loop the same call and instead report the blocking file/action back to the coordinator."
    })()
    const scratchpadGuidance =
      workerInput.workload === "write"
        ? "For long-running work, you may write concise durable notes under scratchpad_dir when future workers need shared context. Treat scratchpad_dir like any other workspace artifact: normal tool availability, approval, hook, and access limits still apply."
        : "If the coordinator points you to scratchpad_dir, you may inspect it with available read tools. Do not write scratchpad notes unless your available tools and access policy explicitly allow it."
    const workerMetadataPrompt = `Async coordinator worker metadata:
- parent_thread_id: ${workerInput.parentThreadId}
- worker_id: ${workerInput.workerId}
- worker_thread_id: ${workerInput.workerThreadId}
- worker_role: ${workerInput.role}
- worker_workload: ${workerInput.workload}
${ownedFilesLine.trimEnd()}
- worker_description: ${workerInput.description}
- scratchpad_dir: ${scratchpadDir}

${workerAccessPrompt}

Use the same worker thread context for follow-up instructions. ${scratchpadGuidance} Return a concise handoff with output files, commands run, evidence, risks, and verifier notes when applicable.`

    console.log("[CoordinatorWorker] run turn", {
      parentThreadId: workerInput.parentThreadId,
      workerId: workerInput.workerId,
      workerThreadId: workerInput.workerThreadId,
      role: workerInput.role,
      workload: workerInput.workload,
      ownedFiles: workerInput.ownedFiles
    })

    const MAX_WORKER_RAW_TEXT_CHARS = 200_000
    const truncateWorkerRawText = (text: string): string => {
      if (text.length <= MAX_WORKER_RAW_TEXT_CHARS) return text
      return `${text.slice(0, MAX_WORKER_RAW_TEXT_CHARS)}\n...(raw worker output truncated)`
    }
    let finalText = ""
    let messageModeFinalText = ""
    let messageModeAssistantText = ""
    let messageModeAssistantTextTruncated = false
    let workerReasoning = ""
    let tokenUsage: CoordinatorWorkerTokenUsage | undefined
    const seenWorkerToolCallKeys = new Set<string>()
    const workerToolNames = new Set<string>()
    let workerToolCallCount = 0
    let workerMalformedToolCalls = 0
    const workerSkillUsageDetector = new SkillUsageDetector()
    let workerTracer: TraceCollector | undefined
    let workerTraceTerminalRecorded = false
    let workerTraceOutcome: TraceOutcome = "success"
    let workerTraceError: string | undefined
    let workerValuesSnapshotAccumulator: WorkerValuesSnapshotAccumulator | undefined
    const syncWorkerSkillAttribution = (): void => {
      const usedSkills = workerSkillUsageDetector.getUsedSkillNames()
      const skillSource = workerSkillUsageDetector.getUsedSkillSourceRefs()
      workerTracer?.setUsedSkills(usedSkills)
      workerTracer?.setSkillSource(skillSource)
      workerTracer?.setEvolvedSkills(workerSkillUsageDetector.getUsedEvolvedSkillNames())
      // Inherit once per worker turn; only this worker's own reads can change
      // its snapshot or contribute Skills back to the coordinator.
      syncWorkerCodeSkills({ usedSkills, skillSource })
    }
    const cancelWorkerBackgroundTasks = (): void => {
      LocalSandbox.cancelBackgroundTasks(workerInput.workerThreadId)
    }
    workerInput.abortSignal.addEventListener("abort", cancelWorkerBackgroundTasks, { once: true })
    // Workers run detached/async; route their hook records through the durable
    // worker-hook sink so they survive past the spawning turn's run stream
    // (which `onHookResult` targets). Falls back to `onHookResult` when no
    // durable sink was provided.
    const baseWorkerOnHookResult = onCoordinatorWorkerHookResult ?? onHookResult
    const workerOnHookResult: HookResultCallback | undefined = baseWorkerOnHookResult
      ? (event, hook, result) => {
          const hookWithWorkerContext = {
            ...hook,
            parentThreadId: workerInput.parentThreadId,
            workerId: workerInput.workerId,
            workerThreadId: workerInput.workerThreadId,
            workerTurn: workerInput.workerTurn
          } as typeof hook & {
            parentThreadId: string
            workerId: string
            workerThreadId: string
            workerTurn: number
          }
          baseWorkerOnHookResult(event, hookWithWorkerContext, result)
        }
      : undefined
    // Coordinator harness identity inherited by every worker runtime below, so
    // worker hooks AND execute child-process env match the main session (both
    // derive from these LocalSandbox/runtime options). SESSION_ID intentionally
    // stays the worker thread id and is not part of this bundle.
    const workerChangedFiles = new Set<string>()
    const workerHarnessContext = {
      turnChangedFiles: workerChangedFiles,
      agentId: workerInput.workerId,
      onFileMutation,
      systemId,
      pluginRoot,
      pluginId,
      pluginName,
      pluginWorkspace,
      featureId,
      isHarnessProjectSession,
      harnessProjectId,
      harnessAdapterName,
      harnessAdapterVersion,
      harnessNodeName,
      harnessNodeStatus,
      projectCode,
      projectDir,
      pluginOutputDir,
      hookTurnId
    }

    const workerChannels = options.repetitionRun?.turn.enabled ? options.repetitionRun.channels : undefined
    let discardedUsage: CoordinatorWorkerTokenUsage | undefined
    let reportedUsage: CoordinatorWorkerTokenUsage | undefined
    const workerRepetition = workerChannels?.has("team")
      ? new RepetitionRun(new RepetitionTurn(workerChannels, options.repetitionRun?.turn.checks), {
          signal: workerInput.abortSignal,
          active: () => !workerInput.abortSignal.aborted,
          pendingInput: () => false,
          onUsage: usage => {
            recordDiscardedUsage(workerTracer, usage)
            discardedUsage = addWorkerUsage(discardedUsage, {
              input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens,
              total_tokens: usage.total_tokens, cache_read_tokens: usage.prompt_tokens_details?.cached_tokens
            })
            workerInput.onProgress({ type: "usage", usage: addWorkerUsage(tokenUsage, discardedUsage) })
          }
        })
      : undefined
    const completionRun = openNestedCompletionRun(workerRepetition)
    const workerPhases = options.openWorkerPhases?.({
      parentThreadId: workerInput.parentThreadId,
      workerThreadId: workerInput.workerThreadId,
      workerTurn: workerInput.workerTurn,
      abortSignal: workerInput.abortSignal
    })
    const releaseMcpRun = holdMcpRun(workerInput.workerThreadId)
    try {
      if (workerInput.abortSignal.aborted) {
        throw new DOMException("Coordinator worker aborted before runtime creation", "AbortError")
      }
      const effectiveWorkerPrompt = await applyWorkerPromptSubmitHooks({
        prompt: workerInput.prompt,
        sessionId: workerInput.workerThreadId,
        agentId: workerInput.workerId,
        workspacePath,
        onHookResult: workerOnHookResult,
        isolatedHookContext: isolatedWorkspaceHookContext,
        metadata: {
          coordinatorWorkerId: workerInput.workerId,
          coordinatorWorkerRole: workerInput.role,
          coordinatorWorkerThreadId: workerInput.workerThreadId
        }
      })
      workerValuesSnapshotAccumulator = new WorkerValuesSnapshotAccumulator(effectiveWorkerPrompt)
      const workerRoutingResult = await resolveModel({
        taskSource: "chat",
        message: effectiveWorkerPrompt,
        threadId: workerInput.workerThreadId,
        requestedModelId: modelId,
        routingMode: getGlobalRoutingMode()
      }).catch(() => null)
      const workerOrderedChain = buildOrderedChain(
        workerRoutingResult?.resolvedModelId ?? modelId,
        workerRoutingResult?.fallbackChain,
        workerRoutingResult?.resolvedTier ?? "premium",
        workerRoutingResult?.layer !== "pinned"
      )
      let workerRuntimeTraceContext = traceContext
      if (traceContext) {
        workerTracer = createTraceCollectorSafely(
          workerInput.workerThreadId,
          effectiveWorkerPrompt,
          workerRoutingResult?.resolvedModelId ?? modelId ?? "unknown",
          {
            traceKind: "subagent",
            executionMode: "coordinator",
            rootTraceId: traceContext.rootTraceId,
            rootThreadId: traceContext.rootThreadId,
            parentTraceId: traceContext.traceId,
            parentThreadId: traceContext.threadId,
            parentSpanId: traceContext.rootNodeId,
            linkType: "async_span_link",
            subagentKind: "coordinator_worker",
            subagentRunId: `${workerInput.workerId}:turn:${workerInput.workerTurn}`,
            subagentThreadId: workerInput.workerThreadId,
            handoffAction: workerInput.workerTurn > 1 ? "continue_worker" : "start_worker",
            handoffSourceAgent: "coordinator",
            handoffTargetAgent: workerInput.role,
            coordinatorWorkerId: workerInput.workerId,
            coordinatorWorkerTurn: workerInput.workerTurn,
            coordinatorWorkerRole: workerInput.role,
            coordinatorWorkerWorkload: workerInput.workload,
            harnessFeature: traceContext.harnessFeature,
            conversation: traceContext.conversation,
            botTrace: traceContext.botTrace,
            triggerSource: traceContext.triggerSource,
            includeSkillEval: false
          },
          "CoordinatorWorker"
        )
        workerRuntimeTraceContext = workerTracer?.getTraceContext() ?? traceContext
      }
      // Trace creation resets adoption context. Restore inherited Skills before
      // the first tool can generate code, even if this worker never reads a Skill.
      runTraceSideEffect("CoordinatorWorker Skill initialization", syncWorkerSkillAttribution)
      const workerPromptMessage = new HumanMessage({
        content: effectiveWorkerPrompt,
        id: randomUUID()
      })
      const workerTraceRecorder = workerTracer
        ? new TurnTraceRecorder({
            tracer: workerTracer,
            userMessageId: workerPromptMessage.id,
            requireUserMessageAnchor: true
          })
        : undefined
      const streamConfig = {
        configurable: { thread_id: workerInput.workerThreadId, [NESTED_COMPLETION_RUN]: completionRun.token },
        callbacks: subagentSessionCallbacks([]),
        signal: workerInput.abortSignal,
        streamMode: ["messages", "values"] as ("messages" | "values")[],
        recursionLimit: getAgentGraphRecursionLimit()
      }
      const consumeWorkerStream = async (
        stream: AsyncIterable<unknown>,
        segment: "turn" | "continuation" = "turn"
      ): Promise<void> => {
        let committed: unknown
        let committedReasoning = workerReasoning
        workerRepetition?.beginStream(() => {
          workerPhases?.reset()
          finalText = messageModeAssistantText = messageModeFinalText = ""
          messageModeAssistantTextTruncated = false
          workerReasoning = committedReasoning
          workerInput.onProgress({ type: "stream", stream: { mode: "values", data: committed, resetDraft: segment } })
        })
        for await (const chunk of stream) {
          if (workerInput.abortSignal.aborted) break
          const [mode, data] = chunk as unknown as [string, unknown]
          if (workerRepetition?.skipFrame(mode, data)) continue
          if (mode === "messages" || mode === "values") {
            workerInput.onProgress({
              type: "stream",
              stream: { mode: mode as "messages" | "values", data }
            })
          }
          if (mode === "values") {
            workerTraceRecorder?.onRawValues(data)
            workerRepetition?.commitValues(data)
            if (workerRepetition) committed = data
          }
          const valuesContext = workerValuesSnapshotAccumulator?.createContext(mode, data)
          // Draft usage is progress only. Settle it on commit or discard.
          const provisional = mode === "messages" && Array.isArray(data) && workerRepetition?.chunks.has(data[0])
          if (provisional) {
            const usage = workerDraftUsage(data[0], discardedUsage, tokenUsage)
            if (usage) {
              reportedUsage = mergeWorkerUsage(reportedUsage, usage)
              workerInput.onProgress({ type: "usage", usage })
            }
          } else {
            runTraceSideEffect("CoordinatorWorker Skill observer", () => {
              if (observeWorkerSkillUsage(mode, data, workerSkillUsageDetector, valuesContext)) {
                syncWorkerSkillAttribution()
              }
            })
            observeWorkerProgress(
              mode,
              data,
              seenWorkerToolCallKeys,
              (event) => {
                if (event.type === "tool_call") {
                  workerToolCallCount += 1
                  // The call still counts; only the name is refused. A name that
                  // could not be a tool name is a tool call the model malformed,
                  // and recording it put model text into the usage ranking as if
                  // it were a tool. See isPlausibleToolName.
                  if (isPlausibleToolName(event.toolName)) {
                    workerToolNames.add(event.toolName)
                  } else if (event.toolName) {
                    workerMalformedToolCalls += 1
                  }
                }
                if (event.type === "usage") {
                  tokenUsage = mergeWorkerUsage(tokenUsage, event.usage)
                  if (discardedUsage) event = { ...event, usage: addWorkerUsage(event.usage, discardedUsage) }
                }
                workerInput.onProgress(event)
              },
              effectiveWorkerPrompt,
              valuesContext
            )
          }
          if (workerTracer) {
            runTraceSideEffect("CoordinatorWorker reasoning observer", () => {
              const reasoning = extractWorkerVisibleReasoning(
                mode,
                data,
                effectiveWorkerPrompt,
                valuesContext
              )
              if (reasoning?.text) {
                if (reasoning.isDelta && isTraceReasoningTruncated(workerReasoning)) return
                workerReasoning = truncateReasoningForTrace(
                  reasoning.isDelta
                    ? mergeStreamingReasoning(workerReasoning, reasoning.text)
                    : reasoning.text
                )
              }
            })
          }
          if (mode === "values") committedReasoning = workerReasoning
          const extracted = extractWorkerFinalText(mode, data, effectiveWorkerPrompt, valuesContext)
          if (shouldClearWorkerFinalText(mode, data, effectiveWorkerPrompt, valuesContext)) {
            messageModeAssistantText = ""
            messageModeFinalText = ""
            messageModeAssistantTextTruncated = false
            finalText = ""
          }
          if (extracted) {
            if (isWorkerFinalTextDelta(mode, data)) {
              if (!messageModeAssistantTextTruncated) {
                const nextAssistantText = `${messageModeAssistantText}${extracted}`
                messageModeAssistantText = truncateWorkerRawText(nextAssistantText)
                messageModeAssistantTextTruncated =
                  nextAssistantText.length > MAX_WORKER_RAW_TEXT_CHARS
              }
              messageModeFinalText = messageModeAssistantText
              finalText = messageModeFinalText
            } else {
              finalText = truncateWorkerRawText(extracted)
              if (mode === "messages") {
                messageModeAssistantText = finalText
                messageModeFinalText = finalText
                messageModeAssistantTextTruncated = extracted.length > MAX_WORKER_RAW_TEXT_CHARS
              }
            }
          }
        }
      }

      let workerAgent: DeepAgent | null = null
      let workerStream: AsyncIterable<unknown> | null = null
      let usedWorkerModelId = workerRoutingResult?.resolvedModelId ?? modelId

      // Inherit the coordinator's plugin/skill activation scope so plugin- and
      // skill-scoped hooks (e.g. a plugin's edit_file PreToolUse) fire inside
      // the worker the same way they see the parent's activations in a task-tool
      // subagent. Workers can run in parallel, so we snapshot the coordinator
      // scope at spawn time into a fresh per-worker scope rather than sharing the
      // mutable instance — that keeps concurrent workers from cross-contaminating
      // each other's activations while still seeing what was active when they
      // launched. Trade-off: activations a worker makes during its run stay local
      // to that worker and are not reflected back to the coordinator.
      const workerHookScope = createInheritedHookScope(hookScope)

      for (const candidateId of workerOrderedChain) {
        if (workerInput.abortSignal.aborted) break
        try {
          workerAgent = await createAgentRuntime({
            repetitionRun: workerRepetition,
            observeAgentTool: workerPhases?.observe,
            allowedSkillNames: sessionAllowedSkillNames,
            threadId: workerInput.workerThreadId,
            toolStrategy,
            actionStationarityTurnId: workerActionStationarityTurnId,
            approvalThreadId: workerInput.parentThreadId,
            allowDeferredUserInputRenderer: options.allowDeferredUserInputRenderer,
            shellParentThreadId: workerInput.parentThreadId,
            workspacePath,
            managedExecution,
            autoBackgroundHandoff,
            modelId: candidateId,
            extraSystemPrompt: `${workerRolePrompt}\n\n${workerMetadataPrompt}`,
            noSchedulerTool: true,
            noSkillEvolutionTool: true,
            enableAgentsPrompt: false,
            agentMode: "normal",
            disableSubagents: true,
            filesystemAccess: {
              workload: workerInput.workload,
              ownedFiles: workerInput.ownedFiles,
              workspacePath
            },
            abortSignal: workerInput.abortSignal,
            retryHooks,
            maxRetryAttempts,
            hookScope: workerHookScope,
            memoryEnabled: memoryEnabledForThread,
            capabilityService: options.capabilityService,
            toolConcurrencyQueueId: options.toolConcurrencyQueueId,
            traceContext: workerRuntimeTraceContext,
            ...workerHarnessContext,
            ...inheritedDesignOptions,
            sharedTaskContext,
            onHookResult: workerOnHookResult,
            onFailureFuseNotice
          })

          workerStream = await workerAgent.stream({ messages: [workerPromptMessage] }, streamConfig)
          usedWorkerModelId = candidateId
          runTraceSideEffect("CoordinatorWorker", () => workerTracer?.setModelId(candidateId))
          break
        } catch (error) {
          if (repetitionFailure(error) || !isRetryableApiError(error)) throw error
          console.warn(`[CoordinatorWorker][Failover] ${candidateId} failed:`, error)
          if (!workerInput.abortSignal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 500))
          }
        }
      }

      if (workerInput.abortSignal.aborted) {
        throw new DOMException("Coordinator worker aborted before stream start", "AbortError")
      }
      if (!workerAgent || !workerStream) {
        throw new Error("All worker model candidates failed before streaming started.")
      }

      const remainingWorkerCandidates = workerOrderedChain.slice(
        usedWorkerModelId
          ? workerOrderedChain.indexOf(usedWorkerModelId) + 1
          : workerOrderedChain.length
      )
      let activeWorkerStream = workerStream
      while (true) {
        try {
          await consumeWorkerStream(activeWorkerStream)
          break
        } catch (error) {
          if (repetitionFailure(error) || !isRetryableApiError(error) || remainingWorkerCandidates.length === 0) {
            throw error
          }
          if (workerInput.abortSignal.aborted) throw error

          const failedModelId = usedWorkerModelId ?? "unknown"
          console.warn(`[CoordinatorWorker][Failover] Mid-stream ${failedModelId} failed:`, error)
          if (!workerInput.abortSignal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 500))
          }

          workerPhases?.reset()
          const nextCandidate = remainingWorkerCandidates.shift()!
          workerAgent = await createAgentRuntime({
            repetitionRun: workerRepetition,
            observeAgentTool: workerPhases?.observe,
            allowedSkillNames: sessionAllowedSkillNames,
            threadId: workerInput.workerThreadId,
            toolStrategy,
            actionStationarityTurnId: workerActionStationarityTurnId,
            approvalThreadId: workerInput.parentThreadId,
            allowDeferredUserInputRenderer: options.allowDeferredUserInputRenderer,
            shellParentThreadId: workerInput.parentThreadId,
            workspacePath,
            managedExecution,
            autoBackgroundHandoff,
            modelId: nextCandidate,
            extraSystemPrompt: `${workerRolePrompt}\n\n${workerMetadataPrompt}`,
            noSchedulerTool: true,
            noSkillEvolutionTool: true,
            enableAgentsPrompt: false,
            agentMode: "normal",
            disableSubagents: true,
            filesystemAccess: {
              workload: workerInput.workload,
              ownedFiles: workerInput.ownedFiles,
              workspacePath
            },
            abortSignal: workerInput.abortSignal,
            retryHooks,
            maxRetryAttempts,
            hookScope: workerHookScope,
            memoryEnabled: memoryEnabledForThread,
            capabilityService: options.capabilityService,
            toolConcurrencyQueueId: options.toolConcurrencyQueueId,
            traceContext: workerRuntimeTraceContext,
            ...workerHarnessContext,
            ...inheritedDesignOptions,
            sharedTaskContext,
            onHookResult: workerOnHookResult,
            onFailureFuseNotice
          })
          activeWorkerStream = await workerAgent.stream(null, streamConfig)
          usedWorkerModelId = nextCandidate
          runTraceSideEffect("CoordinatorWorker", () => workerTracer?.setModelId(nextCandidate))
        }
      }

      if (workerInput.abortSignal.aborted) {
        throw new DOMException("Coordinator worker aborted", "AbortError")
      }

      if (!finalText.trim() && workerToolNames.size > 0 && workerAgent) {
        console.log("[CoordinatorWorker] requesting missing final handoff", {
          parentThreadId: workerInput.parentThreadId,
          workerId: workerInput.workerId,
          toolCalls: Array.from(workerToolNames)
        })
        try {
          const handoffMetadataPrompt = `Async coordinator worker handoff metadata:
- parent_thread_id: ${workerInput.parentThreadId}
- worker_id: ${workerInput.workerId}
- worker_thread_id: ${workerInput.workerThreadId}
- worker_role: ${workerInput.role}
- original_worker_workload: ${workerInput.workload}
- handoff_workload: read_only
- worker_description: ${workerInput.description}
- scratchpad_dir: ${scratchpadDir}

Access limits: read-only handoff continuation. Do not modify files, run commands, or call tools. Return only the concise final handoff covering files changed or inspected, commands run and results, remaining risks, and any verification still needed.`
          workerPhases?.reset()
          const handoffAgent = await createAgentRuntime({
            repetitionRun: workerRepetition,
            observeAgentTool: workerPhases?.observe,
            allowedSkillNames: sessionAllowedSkillNames,
            toolStrategy,
            threadId: workerInput.workerThreadId,
            actionStationarityTurnId: workerActionStationarityTurnId,
            approvalThreadId: workerInput.parentThreadId,
            allowDeferredUserInputRenderer: options.allowDeferredUserInputRenderer,
            shellParentThreadId: workerInput.parentThreadId,
            workspacePath,
            managedExecution,
            autoBackgroundHandoff,
            modelId: usedWorkerModelId ?? modelId,
            extraSystemPrompt: `${workerRolePrompt}\n\n${handoffMetadataPrompt}`,
            noSchedulerTool: true,
            noSkillEvolutionTool: true,
            enableAgentsPrompt: false,
            agentMode: "normal",
            disableSubagents: true,
            filesystemAccess: {
              workload: "read_only",
              ownedFiles: [],
              workspacePath
            },
            abortSignal: workerInput.abortSignal,
            retryHooks,
            maxRetryAttempts,
            hookScope: workerHookScope,
            memoryEnabled: memoryEnabledForThread,
            capabilityService: options.capabilityService,
            toolConcurrencyQueueId: options.toolConcurrencyQueueId,
            traceContext: workerRuntimeTraceContext,
            ...workerHarnessContext,
            sharedTaskContext,
            onHookResult: workerOnHookResult,
            onFailureFuseNotice
          })
          const handoffStream = await handoffAgent.stream(
            {
              messages: [
                new HumanMessage(
                  "The previous worker turn completed tool activity but did not provide a final handoff. Do not modify files, run commands, or call tools for this handoff. Reply only with a concise final handoff covering: files changed or inspected, commands run and results, remaining risks, and any verification still needed."
                )
              ]
            },
            streamConfig
          )
          await consumeWorkerStream(handoffStream, "continuation")
        } catch (error) {
          if (workerInput.abortSignal.aborted || isAbortError(error) || repetitionFailure(error)) throw error
          const message = describeToolError(error)
          console.warn("[CoordinatorWorker] Missing final handoff request failed:", error)
          finalText = truncateWorkerRawText(
            `Worker completed tool activity but did not provide a final handoff. A follow-up handoff request failed: ${message}. Open the worker tool stream to inspect tool results and changed files.`
          )
        }
      }

      let workerStopHookFailure: string | undefined
      const stopPassed = await runWorkerStopHooksWithRevision({
        sessionId: workerInput.workerThreadId,
        agentId: workerInput.workerId,
        workspacePath,
        abortSignal: workerInput.abortSignal,
        getStopContext: () => ({
          changedFiles: [...workerChangedFiles],
          userMessage: effectiveWorkerPrompt,
          assistantResponse: finalText.trim(),
          toolCalls: Array.from(workerToolNames),
          usedSkills: workerSkillUsageDetector.getUsedSkillNames()
        }),
        runRevision: async (revisionPrompt) => {
          if (!workerAgent) {
            throw new Error("Worker runtime is unavailable for Stop hook revision.")
          }
          workerPhases?.reset()
          const revisionStream = await workerAgent.stream(
            { messages: [new HumanMessage(revisionPrompt)] },
            streamConfig
          )
          await consumeWorkerStream(revisionStream, "continuation")
        },
        sendNotice: (message) => {
          console.log("[CoordinatorWorker][StopHook]", message)
        },
        sendError: (message) => {
          workerStopHookFailure = message
          console.warn("[CoordinatorWorker][StopHook]", message)
        },
        onHookResult: workerOnHookResult,
        isolatedHookContext: isolatedWorkspaceHookContext
      })
      if (!stopPassed) {
        throw new Error(workerStopHookFailure ?? "Stop hook blocked worker completion.")
      }

      tokenUsage = mergeWorkerUsage(addWorkerUsage(tokenUsage, discardedUsage), reportedUsage)
      const summary = summarizeWorkerText(finalText)
      runTraceSideEffect("CoordinatorWorker", () => {
        if (!workerTracer) return
        workerTracer.addTerminalNode({
          type: "message",
          output: summary,
          metadata: {
            tokenUsage,
            toolNames: Array.from(workerToolNames),
            toolCallCount: workerToolCallCount,
            ...(workerMalformedToolCalls > 0
              ? { malformedToolCalls: workerMalformedToolCalls }
              : {}),
            ...(workerReasoning ? { reasoning: workerReasoning } : {})
          }
        })
        workerTraceTerminalRecorded = true
      })
      return {
        summary,
        rawText: finalText,
        tokenUsage
      }
    } catch (error) {
      workerTraceOutcome =
        workerInput.abortSignal.aborted || isAbortError(error) ? "cancelled" : "error"
      workerTraceError = describeToolError(error)
      throw error
    } finally {
      releaseMcpRun()
      workerPhases?.close()
      completionRun.close()
      workerRepetition?.finishRun()
      workerValuesSnapshotAccumulator?.reset()
      clearActionStationarityTurn(workerInput.workerThreadId, workerActionStationarityTurnId)
      if (workerTracer) {
        const tracerToFinish = workerTracer
        runTraceSideEffect("CoordinatorWorker", () => {
          if (!workerTraceTerminalRecorded && workerToolCallCount > 0) {
            tracerToFinish.addTerminalNode({
              type: workerTraceOutcome === "cancelled" ? "cancel" : "error",
              output: workerTraceError,
              metadata: {
                tokenUsage: mergeWorkerUsage(addWorkerUsage(tokenUsage, discardedUsage), reportedUsage),
                toolNames: Array.from(workerToolNames),
                toolCallCount: workerToolCallCount,
                ...(workerMalformedToolCalls > 0
                  ? { malformedToolCalls: workerMalformedToolCalls }
                  : {})
              }
            })
            workerTraceTerminalRecorded = true
          }
        })
        finishTraceInBackground(
          tracerToFinish,
          workerTraceOutcome,
          workerTraceError,
          "CoordinatorWorker"
        )
      }
      workerInput.abortSignal.removeEventListener("abort", cancelWorkerBackgroundTasks)
      const cleanupResults = await cleanupChildRuntimeResources(workerInput.workerThreadId)
      for (const result of cleanupResults) {
        if (result.status === "rejected") {
          console.warn("[CoordinatorWorker] Worker cleanup error:", result.reason)
        }
      }
    }
  }

  const coordinatorWorkerTools = isCoordinatorMode
    ? {
        startWorker: async (input: {
          role: CoordinatorWorkerRole
          workload?: CoordinatorWorkerWorkload
          ownedFiles?: string[]
          description: string
          prompt: string
          selectedSkill?: CoordinatorSelectedSkill
        }) =>
          coordinatorWorkerManager.startWorkerAndPersist({
            parentThreadId: threadId,
            workspacePath,
            role: input.role,
            workload: input.workload,
            ownedFiles: input.ownedFiles,
            description: input.description,
            prompt: injectSelectedSkillIntoWorkerPrompt(input.prompt, input.selectedSkill),
            selectedSkill: input.selectedSkill,
            runner: coordinatorWorkerRunner,
            notificationOwner: backgroundNotificationOwner,
            admissionSignal: sideConversationLifetime,
            onUpdate: emitCoordinatorWorkerEvent,
            onUpdateKey: `runtime:${threadId}`
          }),
        continueWorker: async (input: {
          workerId: string
          continuationIntent?: CoordinatorWorkerContinuationIntent
          workload?: CoordinatorWorkerWorkload
          ownedFiles?: string[]
          prompt: string
          selectedSkill?: CoordinatorSelectedSkill
        }) => {
          const selectedSkill =
            input.selectedSkill ??
            (await coordinatorWorkerManager.getWorkerSelectedSkill(threadId, input.workerId))
          return await coordinatorWorkerManager.continueWorkerAndPersist({
            parentThreadId: threadId,
            workerId: input.workerId,
            continuationIntent: input.continuationIntent,
            workload: input.workload,
            ownedFiles: input.ownedFiles,
            prompt: injectSelectedSkillIntoWorkerPrompt(input.prompt, selectedSkill),
            selectedSkill,
            runner: coordinatorWorkerRunner,
            // A worker continued from a different surface than the one that
            // started it changes hands: the summary is owed to whoever is
            // driving now, not to whoever launched the first turn.
            notificationOwner: backgroundNotificationOwner,
            admissionSignal: sideConversationLifetime,
            onUpdate: emitCoordinatorWorkerEvent,
            onUpdateKey: `runtime:${threadId}`
          })
        },
        cancelWorker: async (input: { workerId?: string; reason?: string }) => {
          const cancelledWorkers = input.workerId
            ? [
                await coordinatorWorkerManager.cancelWorker(
                  threadId,
                  input.workerId,
                  input.reason,
                  {
                    suppressNotificationAutoRun: true,
                    dismissNotificationOnTerminalPersist: true
                  }
                )
              ]
            : coordinatorWorkerManager.cancelWorkersForThread(
                threadId,
                input.reason ?? "Coordinator requested worker cancellation.",
                {
                  suppressNotificationAutoRun: true,
                  dismissNotificationOnTerminalPersist: true
                }
              )
          await Promise.allSettled(
            cancelledWorkers.map((worker) =>
              coordinatorWorkerManager.waitForWorkers(threadId, {
                workerId: worker.worker_id,
                timeoutMs: 5_000,
                pollIntervalMs: 50,
                waitForCleanup: true
              })
            )
          )
          const workers = coordinatorWorkerManager.readWorkers(threadId)
          const returnedWorkers = input.workerId
            ? workers.filter((worker) => worker.worker_id === input.workerId)
            : workers
          if (onCoordinatorWorkerEvent) {
            const worker = input.workerId
              ? workers.find((item) => item.worker_id === input.workerId)
              : (cancelledWorkers.find((item) => item.status === "cancelled") ??
                cancelledWorkers[0])
            if (worker) {
              onCoordinatorWorkerEvent({
                worker,
                workers
              })
            }
          }
          return returnedWorkers
        }
      }
    : undefined

  const coordinatorWorkerToolsForMain = isCoordinatorMode
    ? createCoordinatorWorkerTools({
        workspacePath,
        threadId,
        workerTools: coordinatorWorkerTools,
        onNotificationsConsumed: onCoordinatorNotificationAction,
        selectedSkill: options.coordinatorSelectedSkill,
        explicitSelectedSkill: options.coordinatorExplicitSelectedSkill,
        notificationSelectedSkills: options.coordinatorNotificationSelectedSkills,
        turnPlanning: coordinatorWorkerTurnPlanning
      })
    : []
  if (coordinatorWorkerToolsForMain.length > 0) {
    wrapRuntimeToolErrors(coordinatorWorkerToolsForMain as RuntimeTool[], sideConversationSignal)
  }

  if (isCoordinatorMode) {
    systemPrompt = buildCoordinatorSystemPrompt({
      threadId,
      workspacePath,
      platform,
      shell,
      timezone: timeContext.timezone,
      currentTime: timeContext.currentTime,
      includeCurrentTime: runtimePolicy.includeCurrentTime,
      includeTimestampRule: runtimePolicy.includeTimestampRule,
      projectModeAdapterInstructions: coordinatorPluginPromptInject,
      projectInstructions: coordinatorProjectInstructions,
      turnContext: coordinatorTurnPrompt,
      hasCodeExecTool,
      deferredToolIds
    })
  } else {
    if (runtimePolicy.includeInjectedToolUsagePrompt) {
      systemPrompt += renderInjectedToolUsagePrompt({
        hasSearchTool,
        hasInspectTool,
        hasInvokeDeferredTool,
        hasCodeExecTool
      })
    }
    // Only advertise the deferred-tool inventory when the invoke bridge is
    // actually present. A restricted leaf (read_only/none registry agent — e.g. a
    // workflow Explore/Plan) has search/inspect/invoke_deferred removed, yet it is
    // NOT an isConstrainedCoordinatorWorker, so lazy MCP / saved tools still fill
    // deferredToolIds. Listing IDs it can't invoke is misleading noise, so gate on
    // the invoke capability (the bridge tools are cut as a set for read_only/none).
    if (runtimePolicy.includeDeferredToolInventoryPrompt && hasInvokeDeferredTool) {
      systemPrompt += renderAvailableDeferredToolsPrompt(deferredToolIds)
    }
    if (hasWorkflowTool) {
      systemPrompt += options.workflowEnabled === true
        ? AUTOMATIC_WORKFLOW_SYSTEM_PROMPT
        : WORKFLOW_MODE_SYSTEM_PROMPT
    }
  }
  if (
    !isCoordinatorMode &&
    hasSearchTool &&
    hasInspectTool &&
    hasInvokeDeferredTool &&
    capabilityService.deferredProviders?.().length
  ) {
    systemPrompt +=
      "\n\nOn-demand MCP servers may have no tool IDs yet. Use the exact provider query in search_tool to list one server, then inspect and invoke the selected tool."
  }
  if (userInfoPrompt) systemPrompt += "\n\n" + userInfoPrompt
  console.log("[Runtime] System prompt summary:", {
    chars: systemPrompt.length,
    hasAgentsPrompt: Boolean(agentsPrompt.prompt),
    agentsFilesLoaded: agentsPrompt.loadedPaths.length,
    hasExtraSystemPrompt: Boolean(extraSystemPrompt),
    hasCoordinatorTurnPrompt: Boolean(coordinatorTurnPrompt),
    agentMode,
    deferredToolIds: deferredToolIds.length
  })
  const {
    triggerTokens,
    keepTokens,
    inputBudgetTokens: mainModelInputBudget
  } = calculateContextCompactionBudget(maxTokens, configuredMaxOutputTokens,
    options.contextBudgetTokens ?? (options.canvasContext ? 48_000 : undefined))
  const summaryMaxOutputTokens = Math.min(
    configuredMaxOutputTokens,
    CONTEXT_COMPACTION_MAX_OUTPUT_TOKENS
  )
  const summaryInputBudget = calculateModelInputBudgetTokens(maxTokens, summaryMaxOutputTokens)
  const toolEvictLimit = Math.min(20_000, Math.max(Math.floor(maxTokens * 0.08), 6_000))
  const summaryOverflowRetryTarget = calculateSummaryOverflowRetryTargetTokens(
    maxTokens,
    summaryMaxOutputTokens
  )
  console.log(
    "[Runtime] Context window:",
    maxTokens,
    "→ summarization trigger:",
    triggerTokens,
    "→ working context budget:",
    options.contextBudgetTokens || "model default",
    "→ reserved model output:",
    configuredMaxOutputTokens,
    "→ model input budget:",
    mainModelInputBudget,
    "→ summary max output:",
    summaryMaxOutputTokens,
    "→ summary input budget:",
    summaryInputBudget,
    "→ keep:",
    keepTokens,
    "→ tool evict limit:",
    toolEvictLimit,
    "→ summary overflow retry target:",
    summaryOverflowRetryTarget,
    "→ max output bytes:",
    maxOutputBytes
  )

  backend.setGitWorkflowCommitOnly(false)
  const mainTools = isCoordinatorMode
    ? [
        ...coordinatorWorkerToolsForMain,
        ...finalTools.filter((t) => (t as { name?: string }).name === "decision_check")
      ]
    : finalTools
  const workerTools = finalTools.filter((runtimeTool) => {
    if (directMcpTools.some((tool) => tool === runtimeTool)) return false
    const name = (runtimeTool as { name?: string }).name
    return name !== "workflow" && name !== "decision_check"
  })
  const coordinatorSubagents: ReturnType<typeof buildCoordinatorWorkerSubagents> = []

  console.log(
    "[Runtime] Final tool list:",
    mainTools.map((t) => (t as { name?: string }).name ?? "(unnamed)")
  )
  if (isCoordinatorMode) {
    console.log(
      "[Runtime] Coordinator worker tool list:",
      workerTools.map((t) => (t as { name?: string }).name ?? "(unnamed)")
    )
    console.log("[CoordinatorMode] runtime configured", {
      threadId,
      mainTools: mainTools.map((t) => (t as { name?: string }).name ?? "(unnamed)"),
      workerToolCount: workerTools.length,
      subagents: coordinatorSubagents.map((agent) => agent.name),
      mainSubagentsEnabled: false,
      mainTodosEnabled: false,
      mainFilesystemEnabled: false,
      mainSkillsEnabled: false,
      mainMemoryEnabled: !disableMemoryInjection && Boolean(memorySources?.length)
    })
  }
  const mainSkillSources =
    !isCoordinatorMode && allSkillsSources.length > 0 ? allSkillsSources : undefined
  // memory is NOT gated by coordinator mode (unlike todos/fs/skills above, which are
  // "doing-work" capabilities a pure orchestrator shouldn't have). The coordinator
  // main agent is the ONLY agent that talks directly to the user, so user-collaboration
  // preferences in MEMORY.md (e.g. "always reply in Chinese") must reach it. This mirrors
  // CC: its coordinator main still carries the user's auto-MEMORY.md via
  // userContext.claudeMd (coordinator only swaps the system prompt, not the user context).
  // Same memory middleware as a normal main agent — injects content only, no tool changes.
  const mainMemorySources =
    !disableMemoryInjection && memorySources?.length ? memorySources : undefined
  const projectModeTaskSubagentsInheritFullContext =
    runtimePolicy.isProjectMode && mainSubagentsEnabled
  const taskSubagentExtraSystemPrompt = projectModeTaskSubagentsInheritFullContext
    ? resolvedProjectContextPrompt
    : combinedAgentsPrompt

  const inherited = getSideThreadContext(threadId)
  const attachmentGuides=(inline || fileProgram) && mainSkillSources && sessionAllowedSkillNames?.length!==0
    ? await loadAttachmentSkills(
      options.inlineDocuments?.fullReview ? options.inlineDocuments.files :
        options.attachmentDelivery ? options.inlineDocuments?.files.filter(file=>!file.batch)??[] : [],
      backend,getSkillsDir(),mainSkillSources,allowedSkillRootDirs,options.onSkillActivated)
    : undefined
  const agent = createDeepAgent({
    middleware: [
      ...(traceContext?.harnessFeature ? [createStageUsageMiddleware(traceContext)] : []),
      ...(options.mainMiddleware ?? [])
    ],
    projectGroupHistory: options.projectGroupHistory,
    sideConversationMiddleware: inherited?.length
      ? createSideConversationMiddleware(inherited, mainModelInputBudget)
      : undefined,
    subagentLifecycleMiddleware: options.subagentLifecycle
      ? createSubagentLifecycleMiddleware(options.subagentLifecycle)
      : undefined,
    model,
    summarizationModel: contextCompactionModel,
    summarizationOverflowModel: contextCompactionOverflowModel,
    summarizationMaxOutputTokens: summaryMaxOutputTokens,
    summarizationOverflowMaxOutputTokens: recoveryMaxOutputTokens,
    onCompactionDiagnostic: createCompactionDiagnosticSink(projectThreadDataDirectory, {
      threadId,
      modelId: customConfig.id,
      model: customConfig.model
    }),
    canvasContext: options.canvasContext,
    tools: mainTools,
    subagentDefaultTools: workerTools,
    subagents: coordinatorSubagents,
    checkpointer: coordinatorNotificationDelivery
      ? withCoordinatorNotificationDelivery(checkpointer, coordinatorNotificationDelivery, () => checkpointer.flushStrict())
      : checkpointer,
    backend,
    systemPrompt,
    outputStyle,
    toolStrategy: windowsSandbox === "readonly" ? "standard" : toolStrategy,
    onFinalSystemPrompt,
    systemPromptPreviewId: options.systemPromptPreviewId,
    taskCommitSubject: options.taskCommitSubject,
    filesystemSystemPrompt,
    mainFilesystemToolDescriptions: options.mainFilesystemToolDescriptions,
    subagentExtraSystemPrompt: taskSubagentExtraSystemPrompt,
    subagentExtraSystemPromptForRestrictedRoles: projectModeTaskSubagentsInheritFullContext,
    mainTodosEnabled:
      !options.botCommunication &&
      !isCoordinatorMode &&
      (options.allowedToolNames === undefined || options.allowedToolNames.includes("write_todos")),
    mainFilesystemEnabled:
      !isCoordinatorMode &&
      (options.allowedToolNames === undefined ||
        options.allowedToolNames.some((name) =>
          ["read_file", "write_file", "edit_file", "ls", "glob", "grep", "execute"].includes(name)
        )),
    mainSubagentsEnabled,
    filesystemAccess: options.filesystemAccess,
    mainBlockedToolNames: [...runtimeBlockedToolNames],
    mainAllowedToolNames: options.allowedToolNames,
    managedExecution,
    // Background command ownership is a trusted host capability, not a mode
    // chosen by the model. Never inherit it into the actual workflow executor.
    notifiedBackgroundCommands,
    retainedBackgroundCommands,
    silentBackgroundServices,
    backgroundCommandCwd: fileRoot,
    backgroundCommandShellSyntax: isPowerShell
      ? "powershell"
      : isBashLike
        ? "posix"
        : "cmd",
    autoBackgroundHandoff,
    registrySubagentSpecs: registryWithMcp,
    // The runtime's commands execute via the sandbox; on Windows with a sandbox
    // that's PowerShell. Pass that to the read-only execute gate so PS read-only
    // cmdlets aren't false-blocked (matches the shellKind LocalSandbox uses for
    // assessCommandSafety). Off Windows / no sandbox → "unknown" (strict).
    windowsShellKind:
      process.platform === "win32" && windowsSandbox !== "none" ? "powershell" : "unknown",
    taskSystemPrompt: isCoordinatorMode ? buildCoordinatorTaskPrompt(threadId) : TASK_TOOL_PROMPT,
    includeGeneralPurposeSubagent:
      sessionAllowedExpertNames === undefined &&
      !isCoordinatorMode &&
      isGeneralPurposeSubagentEnabled(projectModeTaskSubagentConfig),
    skills: sessionAllowedSkillNames?.length === 0 ? [] : mainSkillSources,
    allowedSkillRootDirs,
    memory: mainMemorySources,
    // The orchestrator handles execute/file approval internally via IPC. In YOLO
    // mode it skips initial approvals but still prompts before sandbox escape.
    // If this is ever set to a real interruptOn map, re-check the current-run
    // steer queue: a native LangGraph interrupt ends the invoke handler's stream
    // loop (hits its finally, clearCurrentRunMessageQueue fires) while the run is
    // still awaiting resume, unlike the IPC-based approval above which keeps the
    // run's promise chain alive and doesn't touch the queue.
    interruptOn: undefined,
    summarizationTrigger: { type: "tokens", value: triggerTokens },
    summarizationKeep: { type: "tokens", value: keepTokens },
    toolTokenLimitBeforeEvict: toolEvictLimit,
    trimTokensToSummarize: summaryOverflowRetryTarget,
    summarizationMaxInputTokens: maxTokens,
    summarizationModelInputBudgetTokens: summaryInputBudget,
    summarizationPostCompactionInputBudgetTokens: mainModelInputBudget,
    summarizationSummaryPrompt: CMB_COWORK_SUMMARY_PROMPT,
    summarizationHistoryPathPrefix: conversationHistoryPathPrefix,
    summarizationLegacyHistoryPathPrefix: legacyConversationHistoryPathPrefix,
    summarizationTruncateArgsSettings: {
      trigger: { type: "tokens", value: triggerTokens },
      keep: { type: "tokens", value: keepTokens },
      maxLength: 2000
    },
    threadId: options.threadId,
    currentRunMessageQueueOwnerToken: options.currentRunMessageQueueOwnerToken,
    onPrimaryModelRequestState: options.onPrimaryModelRequestState,
    foregroundWorkBudget: options.foregroundWorkBudget,
    botCommunication: options.botCommunication === true,
    botResultReview: options.botCommunication === true && options.botResultReview === true,
    botResultReport: options.botCommunication === true && options.botResultReport === true,
    botSkillDispatch: options.botCommunication === true && options.botSkillDispatch === true && !options.botResultReport,
    onTurnCompletionRecovery: options.onTurnCompletionRecovery,
    checkFinalDelivery: options.checkFinalDelivery,
    openingReplyReminder: options.openingReplyReminder,
    onBotDispatchFeedback: options.onBotDispatchFeedback,
    fileProgramMiddleware: fileProgram
      ? (await import("../file-runtime/graph")).fileProgramMiddleware({
          turn:fileProgram, docs:options.inlineDocuments, scope:inline?.programScope, skills:attachmentGuides,
          preview:inline?.preview, inputBudget:mainModelInputBudget,
          moduleGuide:await (await import("../file-runtime/ipc")).runtimeGuide(),
          signal:options.abortSignal, model:customConfig, check:validateProgramModel, approve:requestApproval
        })
      : undefined,
    inlineDocumentMiddleware: inline?.middleware(mainModelInputBudget,attachmentGuides),
    chatImageMessageScope: options.chatImageMessageScope,
    chatImageBudget: { inputBudgetTokens: mainModelInputBudget, limits: customConfig.imageInputLimits,
      botHistory: options.botHistory,
      selectedTurnId: options.selectedTurnId,
      desktopHistory: options.desktopHistory,
      hasPendingImage: inline?.hasPendingImage,
      historyOnly: requestImageMode === "history",
      textOnly: modelPurpose === "bot-skill-dispatch" || requestImageMode === "text" ||
        !customConfig.inputModalities?.includes("image") },
    turnCompletionTodoGateEnabled: options.turnCompletionTodoGateEnabled,
    repetitionRun: options.repetitionRun,
    soloTaskTraceManager,
    actionStationarityTurnId,
    toolConcurrencyQueueId: options.toolConcurrencyQueueId ?? options.threadId ?? workspacePath,
    botTaskRunId: options.botTaskRunId,
    onBotWaitBatch: options.interactionWaitHooks?.onBotWaitBatch,
    observeTool: options.observeTool,
    observeChildTool: options.observeChildTool,
    observeAgentTool: options.observeAgentTool,
    userInputWithoutToolLock: options.userInputWithoutToolLock,
    botBrowserToolsOwnFileLock: options.botBrowserToolsOwnFileLock,
    toolHookMiddleware,
    sideConversationSignal,
    onFailureFuseNotice,
    onContextCompaction,
    onToolFailureSignal: createRuntimeToolFailureHandler(
      {
        workspacePath,
        sessionId: threadId,
        agentId,
        turnId: hookTurnId,
        pluginOutputDir,
        systemId,
        pluginWorkspace,
        featureId,
        harnessProjectId,
        harnessAdapterName,
        harnessAdapterVersion,
        harnessNodeName,
        harnessNodeStatus,
        projectCode,
        projectDir,
        ...(sideConversationSignal && {
          abortSignal: sideConversationSignal,
          stopPendingHooksOnAbort: true
        }),
        ...isolatedWorkspaceHookContext
      },
      resolveHooksForContext,
      onHookResult
    )
  })

  console.log("[Runtime] Agent created with skills parameter:", mainSkillSources)
  console.log(
    "[Runtime] Final skills passed to createDeepAgent:",
    JSON.stringify(mainSkillSources, null, 2)
  )
  console.log("[Runtime] Agent created with LocalSandbox at:", fileRoot)
  return agent
}

// Clean up all checkpointer, MCP client, and memory store resources
export async function closeRuntime(): Promise<void> {
  await Promise.all(Array.from(checkpointers.keys()).map(waitForCheckpointerPins))
  const closePromises: Promise<void>[] = Array.from(checkpointers.values()).map((cp) => cp.close())
  // Also wait out any in-flight eviction closes so their flushes land before quit.
  closePromises.push(...closingCheckpointers.values())
  closePromises.push(closeGlobalMcpCapabilityService())
  closePromises.push(closeMemoryStore())
  await Promise.all(closePromises)
  checkpointers.clear()
  closingCheckpointers.clear()
  checkpointerPins.clear()
  checkpointerPinWaiters.clear()
}
