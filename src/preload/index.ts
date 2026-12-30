import type { DocumentTools } from "../shared/model-catalog"
import type { DecisionModelApi } from "../shared/decision-model"
import type {
  StreamHealthCursor,
  StreamHealthMetric,
  StreamHealthPage
} from "../shared/stream-health-metrics"
import type {
  DesignRequirementPageRequest,
  DesignRequirementPageResult,
  DesignRequirementBaselineRecoveryRequest,
  DesignRequirementBaselineRecoveryResult
} from "../shared/requirement-design-source"
import type { ConversationSubject } from "../shared/conversation-subject"
import { createFileJobsBridge } from "./file-jobs"
import type { SidebarGuard, SidebarIdentity, SidebarQuery, SidebarWrite, SidebarPreferences } from "../shared/chat-sidebar"
import type { ManualCompactionRequest, ManualCompactionResult } from "../shared/context-compaction-events"
import type { CommitPushTarget } from "../shared/dashboard-commit-push"
import type { DesignAttachmentApi, DesignAttachmentThreadApi } from "../shared/design-capability"
import { DESIGN_ATTACHMENT_IPC } from "../shared/design-capability-ipc"
import { CANVAS_API } from "../shared/design-canvas-app-ipc"
import type { DesignCanvasApi } from "../shared/design-canvas"
import type {
  DesignImportPageAssetsRequest,
  DesignImportPageAssetsResult
} from "../shared/design-assets"
import type {
  GitPanelFileDiffSummary,
  GitPanelFileSummary
} from "../shared/git-panel-change-metadata"
import type {
  GitPanelCommitOptions,
  GitPanelCommitResult,
  ManualCommitFiles,
  ManualCommitScope
} from "../shared/git-panel-repository"
import type { ChatProject, ChatProjectChange, UserGenerationSplit } from "../shared/chat-project"
import type { GitPushOutcome } from "../shared/git-push-recovery"
import type { BtwRequest, BtwSkillRequestClosed } from "../shared/btw-chat"
import type {
  GitPanelOperationOptions,
  GitPanelPushOptions,
  GitPanelRejectOptions,
  GitPanelRepository,
  GitPanelSnapshot
} from "../shared/git-panel-repository"
import type { GitGraphPage } from "../shared/git-graph"
import type { TaskCommitBindingApi } from "../shared/task-commit-binding"
import type {
  GitBranchKind,
  GitBranchListResult,
  GitBranchMenuCursor,
  GitBranchMenuPage,
  GitBranchMenuResult,
  GitBranchMutationResult,
  GitCurrentBranchResult
} from "../shared/git-branches"
import type { DesignUrlImportApi } from "../shared/design-url-import"
import type {
  DesignGroupApi,
  DesignSessionApi,
  DesignSessionChange,
  DesignSessionSnapshot
} from "../shared/managed-design-session"
import type { DesignGateCheckpoint, DesignGateStage, DesignGateAnswer } from "../shared/design-gates"
import type {
  DesignArtifactPackageRef,
  DesignAssetPreviewTicket,
  DesignPreviewVariationId,
  DesignPackageBatchCommitParams,
  DesignPackageBatchResult,
  DesignPackageImportProgress,
  DesignPackageCommitParams,
  DesignPackageStageRequest,
  DesignPackageStageResult
} from "../shared/design-package"
import type { DesignTemplateApi, DesignTemplateInfo } from "../shared/design-template"
import { DESIGN_MARKET_DOWNLOAD_PROGRESS, type DesignMarketApi } from "../shared/design-market"
import type {
  CanvasPluginPermission,
  CanvasPluginRecord,
  CanvasPluginStateEvent,
  CanvasPluginViewState
} from "../shared/design-canvas-plugin"
// Keep the main preload entry self-contained. This avoids a shared Rollup
// chunk that sandboxed Electron preloads cannot resolve at runtime.
const CANVAS_PLUGIN_IPC_CHANNELS = {
  list: "canvas-plugin:list",
  get: "canvas-plugin:get",
  inspectZip: "canvas-plugin:inspect-zip",
  installZip: "canvas-plugin:install-zip",
  pickZip: "canvas-plugin:pick-zip",
  pickDevDir: "canvas-plugin:pick-dev-dir",
  linkDev: "canvas-plugin:link-dev",
  unlinkDev: "canvas-plugin:unlink-dev",
  setEnabled: "canvas-plugin:set-enabled",
  start: "canvas-plugin:start",
  stop: "canvas-plugin:stop",
  restart: "canvas-plugin:restart",
  rollback: "canvas-plugin:rollback",
  permissions: "canvas-plugin:get-permissions",
  grantPermission: "canvas-plugin:grant-permission",
  revokePermission: "canvas-plugin:revoke-permission",
  domains: "canvas-plugin:set-network-domains",
  logs: "canvas-plugin:get-logs",
  uninstall: "canvas-plugin:uninstall",
  storageGet: "canvas-plugin:client-storage-get",
  storageSet: "canvas-plugin:client-storage-set",
  storageDelete: "canvas-plugin:client-storage-delete",
  storageClear: "canvas-plugin:client-storage-clear",
  storageKeys: "canvas-plugin:client-storage-keys",
  state: "canvas-plugin:state",
  crash: "canvas-plugin:crash",
  crashReport: "canvas-plugin:crash-report",
  openManager: "canvas-plugin:open-manager",
  modalVisibility: "canvas-plugin:modal-visibility",
  registerSurfaceHost: "canvas-plugin:register-surface-host",
  listViews: "canvas-plugin:list-views",
  setSurfaceBounds: "canvas-plugin:set-surface-bounds",
  setSurfaceVisibility: "canvas-plugin:set-surface-visibility",
  setViewVisibility: "canvas-plugin:set-view-visibility",
  disposeForCanvas: "canvas-plugin:dispose-for-canvas",
  viewState: "canvas-plugin:view-state",
  openView: "canvas-plugin:open-view",
  closeView: "canvas-plugin:close-view",
  networkFetch: "canvas-plugin:network-fetch"
} as const
import {
  DESIGN_SYSTEM_EXTRACTION_PROGRESS,
  type DesignSystemLibraryApi,
  type DesignSystemInfo
} from "../shared/design-system"
import {
  MARKET_SKILL_CATALOG_CHANGED,
  type MarketSkillCatalogPage
} from "../shared/market-skill-catalog"
import { localBotsApi } from "./bots"
import { createBotWorkStreamPreview } from "./bot-work-stream-preview"
import {
  PROJECT_AGENT_RUN_CHANNEL,
  type ProjectAgentRunListener,
  type ProjectAgentRunEvent
} from "../shared/project-agent-run"
import type { ProjectReportApi } from "../shared/project-analysis-report"
import type {
  ProjectOperationsPeriodInput,
  ProjectOperationsPeriodResponse
} from "../shared/project-operations-period"
import type {
  ProjectAnalysisAgentInput,
  ProjectAnalysisAgentResponse
} from "../shared/project-analysis-agent"
import type {
  RunAnalysisExportRequest,
  RunAnalysisExportResult
} from "../shared/project-run-analysis-metrics"
import type {
  RunAnalysisData,
  RunAnalysisOptions,
  RunAnalysisRange,
  RunAnalysisSessionRequest,
  RunAnalysisStages,
  RunAnalysisSessions
} from "../shared/project-run-analysis"
import type { PersonalEfficiencyExportOptions } from "../shared/personal-efficiency-export"
import type {
  PersonalEfficiencyData,
  PersonalEfficiencyFilters
} from "../shared/personal-efficiency"
import type {
  ManagedRunSchedule,
  ManagedRunScheduleInput,
  ManagedRunScheduleUpdateInput,
  ManagedRunScheduleIdentity,
  ManagedRunScheduleChange
} from "../shared/managed-run-schedule"
import type {
  ThreadSearchOpenRequest,
  ThreadSearchPage,
  ThreadSearchStartRequest,
  ThreadSearchSummary,
  ThreadSearchWindow
} from "../shared/thread-search-types"
import type {
  KnowledgeAccumulationData,
  KnowledgeOrgItem,
  KnowledgeActiveDetails,
  KnowledgeFileReaders,
  KnowledgeProjectStats,
  KnowledgeReadDetails,
  KnowledgeReadFileRef,
  KnowledgeRecentConstraintFiles,
  KnowledgeUserDetails
} from "../shared/dashboard-knowledge-overview"
import type { EfficiencyPluginFilter } from "../shared/dashboard-efficiency-compute"
import type { ProjectCodeTraceRequest } from "../shared/project-code-trace"
import type { DashboardBotTracePage, DashboardTraceCursor, DashboardThreadPageRequest, DashboardThreadTraceScope } from "../shared/dashboard-thread-trace-scope"
import type {
  AppNotification,
  AppDecisionInput,
  AppDecisionResult
} from "../shared/app-notifications"
import type { SubagentExportTarget } from "../shared/subagent-session-export"
import type { UiGuideConfig, UiGuideState } from "../shared/ui-guides"
import { contextBridge, ipcRenderer, shell } from "electron"
import type { UpdateSourceInfo } from "../main/updater/channel-config"
import { requirementsApi } from "./requirements-api"
import {
  isWindowCloseBehavior,
  type CloseToTrayPromptAction,
  type CloseToTrayPromptEvent,
  type WindowCloseBehavior
} from "../shared/close-to-tray"
import { STARTUP_VIEW_GET_CHANNEL, STARTUP_VIEW_SET_CHANNEL, type StartupView } from "../shared/startup-view"
import {
  NEW_THREAD_MODEL_PRIORITY_GET_CHANNEL,
  NEW_THREAD_MODEL_PRIORITY_SET_CHANNEL,
  type NewThreadModelPriority
} from "../shared/new-thread-model-priority"
import type {
  AgentRuntimeSettings,
  AgentToolStrategy,
  DecisionFeatures
} from "../shared/agent-runtime-limits"
import {
  MODEL_RETRY_SETTINGS_GET_CHANNEL,
  MODEL_RETRY_SETTINGS_SET_CHANNEL,
  type ModelRetrySettings
} from "../shared/model-retry-settings"
import type {
  Thread,
  Message,
  ModelConfig,
  Provider,
  StreamEvent,
  HITLDecision,
  SkillMetadata,
  McpConnectorConfig,
  McpConnectorUpsert,
  McpImportApplyResult,
  McpImportConfigApplyRequest,
  McpImportConfigRequest,
  McpImportPreviewResult,
  ScheduledTask,
  ScheduledTaskUpsert,
  HeartbeatConfig,
  BuiltinRobotGrantableFeature,
  BuiltinRobotRemoteAccessOverview,
  BuiltinRobotSettings,
  BuiltinRobotStatus,
  LspConfig,
  LspDiagnostic,
  LspLocation,
  LspHoverResult,
  LspSymbol,
  LspCallHierarchyItem,
  LspCallHierarchyIncomingCall,
  LspCallHierarchyOutgoingCall,
  LspStatus,
  PluginHookMetadata,
  PluginDetail,
  PluginMetadata,
  SkillHookMetadata,
  HookCatalogPage,
  HookCatalogPageInput,
  SkillPluginCatalogPage,
  SkillPluginCatalogPageInput,
  HookLoggingConfig,
  AgentAutoCommitSettings,
  AgentAutoCommitWorkspaceCard,
  UserInputRequest,
  UserInputResponse,
  ConfigurePreferredIdeRequest,
  ConfigurePreferredIdeResult,
  IdeSettings,
  OpenIdeRequest,
  PreferredIde,
  ForkableCheckpoint,
  ThreadForkCheckpointForMessageParams,
  ThreadForkParams,
  ThreadForkResponse,
  ThreadMetadataPatch,
  ThreadMessageSearchOptions,
  ThreadMessageSearchPage,
  ThreadSummaryPage,
  ThreadSummaryPageOptions,
  ThreadGroupIdsOptions,
  ThreadGroupIdsResult,
  ThreadDeleteOptions,
  ThreadDeleteResult,
  ThreadMessagesPage,
  ThreadMessagesPageOptions,
  ThreadLegacyCheckpointBootstrapResult,
  SubagentTranscriptPage,
  SubagentTranscriptBlobExportResult,
  SubagentTranscriptBlobField
} from "../main/types"
import {
  classifyAgentStreamDelivery,
  resolveAgentStreamRequestChannel
} from "../shared/agent-stream-channel"
import type { WorkspaceFilesChangedPayload } from "../shared/workspace-files-changed"
import { deliverWorkspaceChange } from "./workspace-change"
import type {
  WorkspaceFileScanOpenResult,
  WorkspaceFileScanPageResult
} from "../shared/workspace-file-scan"
import type {
  WorkspaceFilePreviewCancelRequest,
  WorkspaceFilePreviewOpenMediaRequest,
  WorkspaceFilePreviewOpenMediaResult,
  WorkspaceFilePreviewReadRequest,
  WorkspaceFilePreviewReadResult,
  WorkspaceFilePreviewReleaseRequest,
  ToolFilePreviewGrantRequest,
  ToolFilePreviewGrantResult
} from "../shared/workspace-file-preview"
import type {
  AttachmentBytesParseRequest,
  AttachmentFileSelectionResult,
  AttachmentPickerKind,
  SelectedDocumentGrantParseRequest,
  AttachmentGrantParseRequest,
  ParsedInlineImage,
  SelectedImageGrantParseRequest,
  WorkspaceChatImageRequest,
  ChatImageOwnerRequest,
  ChatImageStatusRequest,
  ChatImageSubmissionStatus,
  DraftAttachmentImage,
  DraftChatImageRequest
} from "../shared/file-attachment"
import type { ParsedAttachment } from "../main/file-parser"
import type { SkillPreviewGrantRequest, SkillPreviewGrantResult } from "../shared/skill-preview"
import type { HookConfig, HookUpsert } from "../main/hooks/types"
import type {
  MarketSkillShortcutBinding,
  MarketSkillShortcutResult,
  MarketSkillShortcutSelection,
  MarketSkillShortcutSkillState
} from "../shared/market-skill-shortcut"
import { UserInfoConfig } from "../main/storage"
import type {
  ManagedSavedCodeExecTool,
  SavedCodeExecPreviewPayload,
  SavedCodeExecPreviewResult,
  SavedCodeExecRewritePayload,
  SavedCodeExecRewriteResult,
  SavedCodeExecToolUpdatePayload
} from "../main/ipc/code-exec-tools"
import type {
  HarnessDeployUnitSearchInput,
  HarnessDeployUnitSearchResult,
  HarnessEnterpriseProjectDetailInput,
  HarnessEnterpriseProjectDetailResult,
  HarnessEnterpriseProjectSearchInput,
  HarnessEnterpriseProjectSearchResult,
  HarnessPipelineLabelQueryInput,
  HarnessPipelineLabelQueryResult,
  HarnessPipelineQueryInput,
  HarnessPipelineQueryResult,
  HarnessProjectCreateInput,
  HarnessKnowledgePreviewResult,
  HarnessProjectReviewInput,
  HarnessProjectReviewResult,
  HarnessProjectRequirementCandidatesInput,
  HarnessProjectRequirementCandidatesResult,
  HarnessFeatureCreateInput,
  HarnessFeatureCreateResult,
  HarnessFeatureDeployUnitBinding,
  HarnessFeatureDeployUnitUpdateInput,
  HarnessFeatureImManagementUpdateInput,
  HarnessFeatureThreadGrantInput,
  HarnessFeatureThreadGrantResult,
  HarnessProjectDetailViewModel,
  HarnessProjectListItem,
  HarnessProjectMetadata,
  HarnessProjectMetadataUpdateInput,
  HarnessRunDetailViewModel,
  HarnessRunArtifactGrantRefreshInput,
  HarnessRunArtifactGrantRefreshResult,
  HarnessRunArtifactRevealInput,
  HarnessArchiveArtifactsInput,
  HarnessArchiveArtifactsOptions,
  HarnessRunArtifactRevealResult,
  HarnessDeployUnitMapping,
  HarnessDeployUnitConfig,
  HarnessLeanTokenConfig,
  HarnessSkipNodeInput,
  HarnessSkipNodeResult,
  HarnessAdapterRegistryItem,
  HarnessDynamicWorkflowConfig,
  HarnessWatchRefChangedEvent,
  ManagedRunEventCursor,
  ManagedRunEventsPage,
  ManagedRunIdentity,
  ManagedRunChangeEvent,
  ManagedRunStartInput,
  ManagedRunStartValidationInput,
  ManagedRunStopInput,
  ManagedRunSummary,
  ManagedRunThreadCreatedEvent
} from "../shared/harness-board-types"
import type {
  KnowledgeBaseListResult,
  KnowledgeBaseSyncResult,
  KnowledgeGitLogin,
  KnowledgeDepositionWorkspace
} from "../shared/knowledge-base-types"
import {
  AUTO_MODE_MANAGED_STREAM_STARTED_CHANNEL,
  type ManagedAutoSendStreamStartEvent
} from "../shared/harness-board-types"
import type {
  ProjectMetricFilters,
  ProjectMetricGroup,
  ProjectMetricGroupOptions,
  DashboardOrgScope,
  DashboardPluginScope,
  DashboardOverviewTab,
  ProjectMetricListOptions,
  ProjectMetricTrendFilters
} from "../shared/project-metrics"
import type {
  FeatureDeliveryFilters,
  FeatureDeliveryOrgOptions,
  FeatureDeliveryPage
} from "../shared/feature-delivery"
import type {
  HarnessBoardCatalogPageInput,
  HarnessCatalogRequestScope,
  HarnessBoardCatalogPageResult
} from "../shared/harness-board-types"
import type {
  FeatureGateCheckOptions,
  FeatureGateCheckResult,
  FeatureGateKey
} from "../shared/feature-gates"
import type {
  TaskMmdCompileModelInfo,
  TaskMmdSettings,
  TaskMmdSnapshot
} from "../main/agent/task-mmd/types"
import type { GitCommitHistoryRecord } from "../shared/git-commit-history"
import type {
  WorkflowWorktreeAction,
  WorkflowWorktreeActionResponse
} from "../main/ipc/workflow-worktree-payload"
import type { TaskCardsListResult, TaskCardsQuery } from "../shared/task-card-types"
import { createBrowserApi } from "./browser"
import type { ExpertAgentEntry } from "../shared/expert-agent-types"
import {
  APP_ATTENTION_CHANNEL,
  getAgentStreamAttentionKind,
  type AppAttentionKind
} from "../shared/app-attention"

interface LspDownloadProgress {
  percent: number
  transferred: number
  total: number
}

interface LspDownloadState {
  isDownloading: boolean
  progress: LspDownloadProgress | null
}

interface PetManifest {
  // 宠物资源清单，来自 pets/<directoryId>/pet.json。
  id: string
  directoryId: string
  source: "builtin" | "custom"
  key: string
  canDelete: boolean
  name?: string
  displayName?: string
  description?: string
  spritesheetPath: string
  frameWidth?: number
  frameHeight?: number
  columns?: number
  rows?: number
  states?: Record<string, { y: number; frames: number; fps?: number }>
}

interface PetSettings {
  enabled: boolean
  selectedPetKey: string | null
}

type PetState =
  // 与主进程 PetState 保持一致，renderer 只能通过 preload 发送这些状态。
  | "idle"
  | "busy"
  | "waiting"
  | "done"
  | "error"
  | "crying"
  | "prompt"
  | "running"
  | "interaction"
  | "hover"

const CLOSE_TO_TRAY_PROMPT_CHANNEL = "app:close-to-tray-prompt"
const CLOSE_TO_TRAY_PROMPT_RESPONSE_CHANNEL = "app:close-to-tray-prompt-response"
const WINDOW_CLOSE_BEHAVIOR_GET_CHANNEL = "app:get-window-close-behavior"
const WINDOW_CLOSE_BEHAVIOR_SET_CHANNEL = "app:set-window-close-behavior"
const WINDOW_CLOSE_BEHAVIOR_CHANGED_CHANNEL = "app:window-close-behavior-changed"
const GIT_CHANGE_NOTICE_GET_CHANNEL = "app:get-git-change-notice-enabled"
const GIT_CHANGE_NOTICE_SET_CHANNEL = "app:set-git-change-notice-enabled"
const AGENT_RUNTIME_SETTINGS_GET_CHANNEL = "app:get-agent-runtime-settings"
const AGENT_TOOL_STRATEGY_SET_CHANNEL = "app:set-agent-tool-strategy"
const DECISION_FEATURES_SET_CHANNEL = "app:set-decision-features"
const AGENT_RUNTIME_RECURSION_LIMIT_SET_CHANNEL = "app:set-agent-runtime-recursion-limit"
const WORKFLOW_WORKTREE_TIMEOUT_SET_CHANNEL = "app:set-workflow-worktree-timeout"
const WORKFLOW_WORKTREE_REMOVE_TIMEOUT_SET_CHANNEL = "app:set-workflow-worktree-remove-timeout"
const PET_SETTINGS_CHANGED_CHANNEL = "pet:settingsChanged"

function notifyAppAttention(kind: AppAttentionKind, threadId?: string): void {
  ipcRenderer.send(APP_ATTENTION_CHANNEL, { kind, threadId })
}

const CANCELLED_AGENT_ATTENTION_TTL_MS = 30_000
const cancelledAgentAttentionThreads = new Map<string, number>()

function notifyForAgentStreamEvent(event: unknown, threadId?: string): void {
  const kind = getAgentStreamAttentionKind(event)
  if (!kind) return
  if (threadId) {
    const cancelledAt = cancelledAgentAttentionThreads.get(threadId)
    if (cancelledAt !== undefined) {
      cancelledAgentAttentionThreads.delete(threadId)
      if (Date.now() - cancelledAt <= CANCELLED_AGENT_ATTENTION_TTL_MS) return
    }
  }
  notifyAppAttention(kind, threadId)
}

// Simple electron API - replaces @electron-toolkit/preload
const takeBotWorkStreamPreview = createBotWorkStreamPreview(ipcRenderer)

const electronAPI = {
  openExternal: (url: string) => shell.openExternal(url),
  openManagedLink: (id: "skillEvalDoc" | "knowledgeGuide") =>
    ipcRenderer.invoke("managed-links:open", id) as Promise<void>,
  openLoginWindow: () => ipcRenderer.invoke("open-login-window"),
  closeLoginWindow: () => ipcRenderer.invoke("close-login-window"),
  openLoginPage: () => ipcRenderer.invoke("open-login-page"),
  closeLoginPage: () => ipcRenderer.invoke("close-login-page"),
  onCloseToTrayPrompt: (callback: (request: CloseToTrayPromptEvent) => void) => {
    const handler = (_event: unknown, payload: CloseToTrayPromptEvent): void => {
      callback(payload)
    }
    ipcRenderer.on(CLOSE_TO_TRAY_PROMPT_CHANNEL, handler)
    return () => ipcRenderer.removeListener(CLOSE_TO_TRAY_PROMPT_CHANNEL, handler)
  },
  respondCloseToTrayPrompt: (
    requestId: number,
    action: CloseToTrayPromptAction,
    rememberChoice = false
  ): void => {
    ipcRenderer.send(CLOSE_TO_TRAY_PROMPT_RESPONSE_CHANNEL, {
      requestId,
      action,
      rememberChoice
    })
  },
  getWindowCloseBehavior: (): Promise<WindowCloseBehavior> =>
    ipcRenderer.invoke(WINDOW_CLOSE_BEHAVIOR_GET_CHANNEL) as Promise<WindowCloseBehavior>,
  setWindowCloseBehavior: (behavior: WindowCloseBehavior): Promise<WindowCloseBehavior> =>
    ipcRenderer.invoke(WINDOW_CLOSE_BEHAVIOR_SET_CHANNEL, behavior) as Promise<WindowCloseBehavior>,
  onWindowCloseBehaviorChanged: (callback: (behavior: WindowCloseBehavior) => void) => {
    const handler = (_event: unknown, behavior: unknown): void => {
      if (isWindowCloseBehavior(behavior)) callback(behavior)
    }
    ipcRenderer.on(WINDOW_CLOSE_BEHAVIOR_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(WINDOW_CLOSE_BEHAVIOR_CHANGED_CHANNEL, handler)
  },
  onFileProgramStep: (listener: (event: { threadId: string; id: string; step: string; started: number }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: Parameters<typeof listener>[0]) => listener(data)
    ipcRenderer.on("file-runtime:step", handler)
    return () => ipcRenderer.removeListener("file-runtime:step", handler)
  },
  downloadFileProgram: (id: string): Promise<string> => ipcRenderer.invoke("file-runtime:download", id),
  fileProgramAvailable: (): Promise<boolean> => ipcRenderer.invoke("file-runtime:available"),
  fileProgram: (id: string, op: "cancel" | "select" | "generate", model: string, prompt: string): Promise<string> =>
    ipcRenderer.invoke("file-runtime:action", { id, op, model, prompt }),
  getStartupView: (): Promise<StartupView> =>
    ipcRenderer.invoke(STARTUP_VIEW_GET_CHANNEL) as Promise<StartupView>,
  setStartupView: (view: StartupView): Promise<StartupView> =>
    ipcRenderer.invoke(STARTUP_VIEW_SET_CHANNEL, view) as Promise<StartupView>,
  getNewThreadModelPriority: (): Promise<NewThreadModelPriority> =>
    ipcRenderer.invoke(NEW_THREAD_MODEL_PRIORITY_GET_CHANNEL),
  setNewThreadModelPriority: (value: NewThreadModelPriority): Promise<NewThreadModelPriority> =>
    ipcRenderer.invoke(NEW_THREAD_MODEL_PRIORITY_SET_CHANNEL, value),
  getGitChangeNoticeEnabled: (): Promise<boolean> =>
    ipcRenderer.invoke(GIT_CHANGE_NOTICE_GET_CHANNEL) as Promise<boolean>,
  setGitChangeNoticeEnabled: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke(GIT_CHANGE_NOTICE_SET_CHANNEL, enabled) as Promise<boolean>,
  getAgentRuntimeSettings: (): Promise<AgentRuntimeSettings> =>
    ipcRenderer.invoke(AGENT_RUNTIME_SETTINGS_GET_CHANNEL) as Promise<AgentRuntimeSettings>,
  getModelRetrySettings: (): Promise<ModelRetrySettings> =>
    ipcRenderer.invoke(MODEL_RETRY_SETTINGS_GET_CHANNEL),
  setModelRetrySettings: (value: ModelRetrySettings): Promise<ModelRetrySettings> =>
    ipcRenderer.invoke(MODEL_RETRY_SETTINGS_SET_CHANNEL, value),
  setGarbledGuardEnabled: (value: boolean): Promise<boolean> =>
    ipcRenderer.invoke("app:set-garbled-guard-enabled", value),
  setRepetitionGuardEnabled: (value: boolean): Promise<boolean> =>
    ipcRenderer.invoke("app:set-repetition-guard-enabled", value),
  setAgentToolStrategy: (value: AgentToolStrategy): Promise<AgentRuntimeSettings> =>
    ipcRenderer.invoke(AGENT_TOOL_STRATEGY_SET_CHANNEL, value) as Promise<AgentRuntimeSettings>,
  setDecisionFeatures: (value: DecisionFeatures): Promise<AgentRuntimeSettings> =>
    ipcRenderer.invoke(DECISION_FEATURES_SET_CHANNEL, value) as Promise<AgentRuntimeSettings>,
  setAgentRuntimeRecursionLimit: (value: number): Promise<AgentRuntimeSettings> =>
    ipcRenderer.invoke(
      AGENT_RUNTIME_RECURSION_LIMIT_SET_CHANNEL,
      value
    ) as Promise<AgentRuntimeSettings>,
  setWorkflowWorktreeTimeoutMinutes: (value: number): Promise<AgentRuntimeSettings> =>
    ipcRenderer.invoke(
      WORKFLOW_WORKTREE_TIMEOUT_SET_CHANNEL,
      value
    ) as Promise<AgentRuntimeSettings>,
  setWorkflowWorktreeRemoveTimeoutMinutes: (value: number): Promise<AgentRuntimeSettings> =>
    ipcRenderer.invoke(
      WORKFLOW_WORKTREE_REMOVE_TIMEOUT_SET_CHANNEL,
      value
    ) as Promise<AgentRuntimeSettings>,
  onNotifyMsg: (callback: (msg: string) => void) => {
    const handler = (_event: unknown, data: string): void => callback(data)
    ipcRenderer.on("notify-login-msg", handler)
    return () => ipcRenderer.removeListener("notify-login-msg", handler)
  },
  ipcRenderer: {
    send: (channel: string, ...args: unknown[]) => ipcRenderer.send(channel, ...args),
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const wrapper = (_event: unknown, ...args: unknown[]): void => listener(...args)
      ipcRenderer.on(channel, wrapper)
      return () => ipcRenderer.removeListener(channel, wrapper)
    },
    once: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcRenderer.once(channel, (_event, ...args) => listener(...args))
    },
    invoke: (channel: string, ...args: unknown[]) => {
      // Only createFileJobsBridge can attach OS paths from Electron-backed files.
      if (typeof channel !== "string" || (channel === "file-jobs:reserve" && args.length > 3))
        return Promise.reject(new Error("附件来源无效"))
      return ipcRenderer.invoke(channel, ...args)
    }
  },
  process: {
    platform: process.platform,
    versions: process.versions
  }
}

function listenForAgentStreamRequest(
  ambientChannel: string,
  requestChannel: string,
  threadId: string,
  onEvent: (event: StreamEvent) => void,
  notifyUser: boolean
): () => void {
  let listening = true
  const cleanup = (): void => {
    if (!listening) return
    listening = false
    ipcRenderer.removeListener(requestChannel, requestHandler)
    if (requestChannel !== ambientChannel) {
      ipcRenderer.removeListener(ambientChannel, ambientHandler)
    }
  }
  const deliver = (data: StreamEvent): void => {
    onEvent(data)
    if (notifyUser) notifyForAgentStreamEvent(data, threadId)
  }
  const requestHandler = (_: unknown, data: StreamEvent): void => {
    const decision = classifyAgentStreamDelivery("request", data.type)
    deliver(data)
    if (decision === "deliver-and-close") cleanup()
  }
  const ambientHandler = (_: unknown, data: StreamEvent): void => {
    // Thread-scoped broadcasts carry asynchronous worker, hook, and message-id
    // events. A terminal event always belongs to a concrete request and must not
    // detach another request that is queued behind the replacement lock.
    if (classifyAgentStreamDelivery("ambient", data.type) === "ignore") return
    deliver(data)
  }

  ipcRenderer.on(requestChannel, requestHandler)
  if (requestChannel !== ambientChannel) ipcRenderer.on(ambientChannel, ambientHandler)
  return cleanup
}

interface ManagedAutoSendStreamBuffer {
  start: ManagedAutoSendStreamStartEvent
  requestChannel: string
  requestHandler: (_event: unknown, data: StreamEvent) => void
  bufferedEvents: StreamEvent[]
  listeners: Set<(event: StreamEvent) => void>
  terminal: boolean
  cleanupTimer?: ReturnType<typeof setTimeout>
}

const MAX_MANAGED_AUTO_SEND_STREAMS = 100
const MAX_MANAGED_AUTO_SEND_BUFFERED_EVENTS = 10000
const MANAGED_AUTO_SEND_TERMINAL_RETENTION_MS = 30000
const managedAutoSendStreams = new Map<string, ManagedAutoSendStreamBuffer>()
const managedAutoSendStartListeners = new Set<(event: ManagedAutoSendStreamStartEvent) => void>()

function disposeManagedAutoSendStream(runId: string): void {
  const stream = managedAutoSendStreams.get(runId)
  if (!stream) return
  ipcRenderer.removeListener(stream.requestChannel, stream.requestHandler)
  if (stream.cleanupTimer) clearTimeout(stream.cleanupTimer)
  managedAutoSendStreams.delete(runId)
}

function scheduleManagedAutoSendStreamCleanup(
  runId: string,
  stream: ManagedAutoSendStreamBuffer
): void {
  if (stream.cleanupTimer) clearTimeout(stream.cleanupTimer)
  stream.cleanupTimer = setTimeout(() => {
    if (managedAutoSendStreams.get(runId) === stream) {
      disposeManagedAutoSendStream(runId)
    }
  }, MANAGED_AUTO_SEND_TERMINAL_RETENTION_MS)
  stream.cleanupTimer.unref?.()
}

function registerManagedAutoSendStream(start: ManagedAutoSendStreamStartEvent): void {
  disposeManagedAutoSendStream(start.runId)
  const requestChannel = resolveAgentStreamRequestChannel(
    `agent:stream:${start.threadId}`,
    start.streamRequestId
  )
  const stream: ManagedAutoSendStreamBuffer = {
    start,
    requestChannel,
    requestHandler: () => {},
    bufferedEvents: [],
    listeners: new Set(),
    terminal: false
  }
  stream.requestHandler = (_event, data) => {
    if (stream.listeners.size > 0) {
      for (const listener of stream.listeners) listener(data)
    } else {
      stream.bufferedEvents.push(data)
      if (stream.bufferedEvents.length > MAX_MANAGED_AUTO_SEND_BUFFERED_EVENTS) {
        stream.bufferedEvents.shift()
      }
    }
    if (classifyAgentStreamDelivery("request", data.type) === "deliver-and-close") {
      stream.terminal = true
      ipcRenderer.removeListener(stream.requestChannel, stream.requestHandler)
      scheduleManagedAutoSendStreamCleanup(start.runId, stream)
    }
  }
  managedAutoSendStreams.set(start.runId, stream)
  ipcRenderer.on(requestChannel, stream.requestHandler)

  while (managedAutoSendStreams.size > MAX_MANAGED_AUTO_SEND_STREAMS) {
    const oldestRunId = managedAutoSendStreams.keys().next().value
    if (!oldestRunId) break
    disposeManagedAutoSendStream(oldestRunId)
  }
  for (const listener of managedAutoSendStartListeners) listener(start)
}

ipcRenderer.on(
  AUTO_MODE_MANAGED_STREAM_STARTED_CHANNEL,
  (_event, start: ManagedAutoSendStreamStartEvent) => {
    registerManagedAutoSendStream(start)
  }
)

// Custom APIs for renderer
async function invokeProjectAgent<T>(
  channel: string,
  input: unknown,
  onEvent?: ProjectAgentRunListener
): Promise<T> {
  if (!onEvent) return ipcRenderer.invoke(channel, input)
  const runId = globalThis.crypto.randomUUID()
  const eventChannel = `${PROJECT_AGENT_RUN_CHANNEL}${runId}`
  const handler = (_event: unknown, payload: ProjectAgentRunEvent) => onEvent(payload)
  ipcRenderer.on(eventChannel, handler)
  try {
    return await ipcRenderer.invoke(channel, input, runId)
  } finally {
    ipcRenderer.removeListener(eventChannel, handler)
  }
}

const api = {
  disabledAttachmentV2Writes: process.env.CMB_ATTACHMENT_V2_DISABLED ?? "",
  disabledAttachmentD41: process.env.CMB_ATTACHMENT_D41_DISABLED === "1",
  attachmentOnDemand: process.env.CMB_ATTACHMENT_ON_DEMAND === "1",
  userDirectory: {
    search: (keyword: string) => ipcRenderer.invoke("userDirectory:search", keyword)
  } satisfies import("../shared/user-directory").UserDirectory,
  bots: localBotsApi,
  uiGuides: {
    getState: (config: UiGuideConfig): Promise<UiGuideState> =>
      ipcRenderer.invoke("uiGuides:getState", config),
    recordDisplay: (config: UiGuideConfig): Promise<boolean> =>
      ipcRenderer.invoke("uiGuides:recordDisplay", config),
    acknowledge: (config: UiGuideConfig): Promise<void> =>
      ipcRenderer.invoke("uiGuides:acknowledge", config)
  },
  agent: {
    // Send message and receive events via callback
    invoke: (
      threadId: string,
      message: string,
      onEvent: (event: StreamEvent) => void,
      modelId?: string,
      agentMode?: "normal" | "coordinator" | "workflow",
      coordinatorInternalNotification?: boolean,
      userMessageId?: string
    ): (() => void) => {
      const ambientChannel = coordinatorInternalNotification
        ? `agent:stream:${threadId}:coordinator-internal`
        : `agent:stream:${threadId}`
      const streamRequestId = globalThis.crypto.randomUUID()
      const requestChannel = resolveAgentStreamRequestChannel(ambientChannel, streamRequestId)
      const cleanup = listenForAgentStreamRequest(
        ambientChannel,
        requestChannel,
        threadId,
        onEvent,
        !coordinatorInternalNotification
      )
      ipcRenderer.send("agent:invoke", {
        threadId,
        streamRequestId,
        message,
        modelId,
        agentMode,
        coordinatorInternalNotification,
        userMessageId
      })

      return cleanup
    },
    streamAgent: (
      threadId: string,
      message: string,
      command: unknown,
      onEvent: (event: StreamEvent) => void,
      modelId?: string,
      agentMode?: "normal" | "coordinator" | "workflow",
      coordinatorInternalNotification?: boolean,
      userMessageId?: string,
      chatImages?: import("../shared/file-attachment").SubmittedChatImage[],
      attachmentDelivery?: import("../shared/attachment-delivery").AttachmentDeliveryScope,
      attachmentInputs?: import("../shared/ordinary-attachment-delivery").OrdinaryAttachmentInputs,
      legacyFrozenImageReplay?: true,
      referencedDesignSnapshotIds?: string[]
    ): (() => void) => {
      const ambientChannel = command
        ? `agent:stream:${threadId}`
        : coordinatorInternalNotification
          ? `agent:stream:${threadId}:coordinator-internal`
          : `agent:stream:${threadId}`
      const streamRequestId = globalThis.crypto.randomUUID()
      const requestChannel = resolveAgentStreamRequestChannel(ambientChannel, streamRequestId)
      const cleanup = listenForAgentStreamRequest(
        ambientChannel,
        requestChannel,
        threadId,
        onEvent,
        !coordinatorInternalNotification
      )

      if (command) {
        ipcRenderer.send("agent:resume", {
          threadId,
          streamRequestId,
          command,
          modelId,
          agentMode
        })
      } else {
        ipcRenderer.send("agent:invoke", {
          threadId,
          streamRequestId,
          message,
          modelId,
          agentMode,
          coordinatorInternalNotification,
          userMessageId,
          chatImages,
          ...(attachmentDelivery
            ? { attachmentDelivery, attachmentInputs }
            : attachmentInputs?.partsV2
              ? { attachmentPresentationV2: attachmentInputs }
              : {}),
          ...(legacyFrozenImageReplay === true ? { legacyFrozenImageReplay } : {}),
          ...(referencedDesignSnapshotIds?.length ? { referencedDesignSnapshotIds } : {})
        })
      }

      return cleanup
    },
    interrupt: (
      threadId: string,
      decision: HITLDecision,
      onEvent?: (event: StreamEvent) => void
    ): (() => void) => {
      const ambientChannel = `agent:stream:${threadId}`
      const streamRequestId = globalThis.crypto.randomUUID()
      const requestChannel = resolveAgentStreamRequestChannel(ambientChannel, streamRequestId)
      const cleanup = listenForAgentStreamRequest(
        ambientChannel,
        requestChannel,
        threadId,
        (data) => onEvent?.(data),
        true
      )
      ipcRenderer.send("agent:interrupt", { threadId, streamRequestId, decision })
      return cleanup
    },
    onManagedAutoSendStreamStart: (
      callback: (event: ManagedAutoSendStreamStartEvent) => void
    ): (() => void) => {
      managedAutoSendStartListeners.add(callback)
      for (const stream of managedAutoSendStreams.values()) callback(stream.start)
      return () => managedAutoSendStartListeners.delete(callback)
    },
    observeManagedAutoSendStream: (
      runId: string,
      callback: (event: StreamEvent) => void
    ): (() => void) => {
      const stream = managedAutoSendStreams.get(runId)
      if (!stream) {
        callback({
          type: "error",
          error: `Managed auto-send stream is unavailable: ${runId}`
        })
        return () => {}
      }

      if (stream.cleanupTimer) {
        clearTimeout(stream.cleanupTimer)
        delete stream.cleanupTimer
      }
      stream.listeners.add(callback)
      const bufferedEvents = stream.bufferedEvents.splice(0)
      for (const event of bufferedEvents) callback(event)
      return () => {
        stream.listeners.delete(callback)
        if (stream.terminal && stream.listeners.size === 0) {
          disposeManagedAutoSendStream(runId)
        } else if (stream.listeners.size === 0) {
          scheduleManagedAutoSendStreamCleanup(runId, stream)
        }
      }
    },
    goalControl: (
      threadId: string,
      message: string
    ): Promise<{
      handled: boolean
      terminatedCurrentRun: boolean
      notice?: {
        message: string
        goalId: string | null
        activeWindowId: string | null
        eventId: number | null
        createdAt: number
      }
    }> => {
      return ipcRenderer.invoke("agent:goal-control", { threadId, message }) as Promise<{
        handled: boolean
        terminatedCurrentRun: boolean
        notice?: {
          message: string
          goalId: string | null
          activeWindowId: string | null
          eventId: number | null
          createdAt: number
        }
      }>
    },
    cancel: (
      threadId: string,
      options?: { cancelWorkers?: boolean; reportForeground?: boolean }
    ): Promise<boolean | void> => {
      if (options?.cancelWorkers) {
        return ipcRenderer
          .invoke("agent:cancel", { threadId, cancelWorkers: true })
          .then(() => undefined)
      }
      const cancelledAt = Date.now()
      cancelledAgentAttentionThreads.set(threadId, cancelledAt)
      setTimeout(() => {
        if (cancelledAgentAttentionThreads.get(threadId) === cancelledAt) {
          cancelledAgentAttentionThreads.delete(threadId)
        }
      }, CANCELLED_AGENT_ATTENTION_TTL_MS)
      return ipcRenderer
        .invoke("agent:cancel", { threadId, ...options })
        .then((result: boolean | { cancelled: boolean; foregroundCancelled: boolean }) => {
          const details = result && typeof result === "object" ? result : undefined
          if (!(details?.cancelled ?? result === true))
            cancelledAgentAttentionThreads.delete(threadId)
          return options?.reportForeground ? Boolean(details?.foregroundCancelled) : undefined
        })
        .catch((error) => {
          cancelledAgentAttentionThreads.delete(threadId)
          throw error
        })
    },
    hasBackgroundShell: (threadId: string): Promise<boolean> =>
      ipcRenderer.invoke("agent:has-background-shell", threadId) as Promise<boolean>,
    onBackgroundShellChanged: (
      threadId: string,
      callback: (active: boolean) => void
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: { threadId: string; active: boolean }
      ): void => {
        if (state.threadId === threadId) callback(state.active)
      }
      ipcRenderer.on("agent:background-shell-changed", listener)
      return () => ipcRenderer.removeListener("agent:background-shell-changed", listener)
    },
    cancelBackgroundShell: (threadId: string): Promise<void> =>
      ipcRenderer.invoke("agent:cancel-background-shell", threadId).then(() => undefined),
    // Steer a queued draft into the running turn on this thread. Resolves with
    // { queued:false, reason } when there is no active foreground run.
    queueCurrentRunMessage: (
      threadId: string,
      message: { id: string; content: string; displayContent?: string }
    ): Promise<{ queued: boolean; reason?: string; message?: string }> => {
      return ipcRenderer.invoke("agent:queueCurrentRunMessage", { threadId, message }) as Promise<{
        queued: boolean
        reason?: string
        message?: string
      }>
    },
    // Un-steer a message that hasn't been injected yet.
    deleteCurrentRunQueuedMessage: (threadId: string, messageId: string): Promise<void> => {
      return ipcRenderer.invoke("agent:deleteCurrentRunQueuedMessage", { threadId, messageId })
    },
    reconcileCurrentRunQueuedMessages: (
      threadId: string,
      messageIds: string[]
    ): Promise<{ pendingIds: string[]; injectedIds: string[]; durableIds: string[] }> => {
      return ipcRenderer.invoke("agent:reconcileCurrentRunQueuedMessages", {
        threadId,
        messageIds
      })
    },
    // Subscribe to injection notifications for a thread. The main process fires
    // this when steered messages are drained into the model loop, so the renderer
    // can drop them from its draft queue and render them as committed user turns.
    onQueuedMessagesInjected: (
      threadId: string,
      callback: (payload: {
        messages: Array<{ id: string; content: string }>
        assistantIdAlias?: { sourceId: string; id: string }
      }) => void
    ): (() => void) => {
      const channel = `agent:queueInjected:${threadId}`
      const handler = (
        _event: unknown,
        payload: {
          messages: Array<{ id: string; content: string }>
          assistantIdAlias?: { sourceId: string; id: string }
        }
      ): void => {
        callback(payload)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    getCoordinatorWorkers: (
      threadId: string,
      options?: { subscribeUpdates?: boolean }
    ): Promise<unknown[]> => {
      if (!options) {
        return ipcRenderer.invoke("agent:coordinator-workers", { threadId }) as Promise<unknown[]>
      }
      return ipcRenderer.invoke("agent:coordinator-workers", {
        threadId,
        ...options
      }) as Promise<unknown[]>
    },
    unbindCoordinatorWorkers: (threadId: string): Promise<void> => {
      return ipcRenderer.invoke("agent:coordinator-workers-unsubscribe", {
        threadId
      }) as Promise<void>
    },
    hasCoordinatorWorkerNotifications: (threadId: string): Promise<boolean> => {
      return ipcRenderer.invoke("agent:coordinator-worker-notifications-pending", {
        threadId
      }) as Promise<boolean>
    },
    onCoordinatorWorkerStream: (
      threadId: string,
      callback: (event: import("../types").WorkerFocusEvent) => void
    ): (() => void) => {
      const channel = `agent:coordinator-worker-stream:${threadId}`
      const handler = (
        _: unknown,
        data: import("../types").WorkerFocusEvent
      ): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    onCoordinatorWorkerHook: (
      threadId: string,
      callback: (envelope: unknown) => void
    ): (() => void) => {
      // Durable per-thread channel for coordinator-worker hook records. Unlike
      // the run stream, this survives past the spawning turn so async worker
      // hooks still reach the renderer. Payload is the raw hook envelope
      // (`type: "hook_executed"`), fed straight into handleCustomEvent.
      const channel = `agent:coordinator-worker-hook:${threadId}`
      const handler = (_: unknown, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    setCoordinatorWorkerStreamFocus: (
      threadId: string,
      workerThreadId: string | null,
      options?: {
        expectedWorkerThreadId?: string | null
        focusToken?: string | null
        expectedFocusToken?: string | null
      }
    ): Promise<void> => {
      return ipcRenderer.invoke("agent:coordinator-worker-stream-focus", {
        threadId,
        workerThreadId,
        expectedWorkerThreadId: options?.expectedWorkerThreadId,
        focusToken: options?.focusToken,
        expectedFocusToken: options?.expectedFocusToken
      }) as Promise<void>
    },
    isCoordinatorModeForced: (threadId?: string): Promise<boolean> => {
      return ipcRenderer.invoke("agent:coordinator-mode-forced", threadId) as Promise<boolean>
    },
    canPreviewSystemPrompt: (): Promise<boolean> => {
      return ipcRenderer.invoke("agent:system-prompt-preview-access") as Promise<boolean>
    },
    getSystemPromptPreview: (
      threadId: string
    ): Promise<{ prompt: string | null; updatedAt: number | null }> => {
      return ipcRenderer.invoke("agent:system-prompt-preview", { threadId }) as Promise<{
        prompt: string | null
        updatedAt: number | null
      }>
    }
  },
  workflows: {
    listRuns: (
      threadId: string,
      options?: { cursor?: string | null; limit?: number }
    ): Promise<{ runs: unknown[]; nextCursor: string | null }> => {
      return ipcRenderer.invoke("workflow:list-runs", {
        threadId,
        cursor: options?.cursor,
        limit: options?.limit
      }) as Promise<{ runs: unknown[]; nextCursor: string | null }>
    },
    archivedCards: (
      threadId: string,
      runIds: string[],
      attempts?: Record<string, import("../shared/workflow-card").WorkflowCardAttempt>,
      afterOverview?: boolean
    ) =>
      ipcRenderer.invoke("workflow:archived-cards", {
        threadId,
        runIds,
        attempts,
        afterOverview
      }) as Promise<import("../shared/workflow-card").ArchivedWorkflowCard[]>,
    getRun: (threadId: string, runId: string): Promise<unknown | null> => {
      return ipcRenderer.invoke("workflow:get-run", { threadId, runId }) as Promise<unknown | null>
    },
    cancelRun: (threadId: string, runId?: string): Promise<boolean> => {
      return ipcRenderer.invoke("workflow:cancel-run", { threadId, runId }) as Promise<boolean>
    },
    worktreeAction: (
      threadId: string,
      runId: string,
      worktreeId: string,
      action: WorkflowWorktreeAction
    ): Promise<WorkflowWorktreeActionResponse> => {
      return ipcRenderer.invoke("workflow:worktree-action", {
        threadId,
        runId,
        worktreeId,
        action
      }) as Promise<WorkflowWorktreeActionResponse>
    },
    setAgentStreamInterest: (
      threadId: string,
      runId: string,
      agentIndex: number,
      interested: boolean
    ): Promise<boolean> => {
      // Tell main whether the focus panel is viewing THIS running agent, so the
      // display-only live tap only serializes/broadcasts the one agent you're watching.
      return ipcRenderer.invoke("workflow:set-agent-stream-interest", {
        threadId,
        runId,
        agentIndex,
        interested
      }) as Promise<boolean>
    },
    getAgentToolStream: (
      threadId: string,
      runId: string,
      agentIndex: number,
      runStartedAtMs?: number
    ): Promise<unknown[] | null | "superseded"> => {
      // Lazily read ONE finished subagent's persisted complete tool flow on click.
      return ipcRenderer.invoke("workflow:get-agent-toolstream", {
        threadId,
        runId,
        agentIndex,
        runStartedAtMs
      }) as Promise<unknown[] | null | "superseded">
    },
    hydrate: (threadId: string): Promise<unknown> => {
      return ipcRenderer.invoke("workflow:hydrate", { threadId }) as Promise<unknown>
    },
    /** Holds off the automatic summary after the user presses Stop. */
    suppressPendingNotification: (threadId: string, suppressed = true): Promise<void> => {
      return ipcRenderer.invoke("agent:suppress-pending-notification", {
        threadId,
        suppressed
      }) as Promise<void>
    },
    /** Asks the main process to consider a pending summary; it decides and runs it. */
    requestPendingNotification: (threadId: string): Promise<void> => {
      return ipcRenderer.invoke("agent:request-pending-notification", {
        threadId
      }) as Promise<void>
    },
    onWorkflowEvents: (threadId: string, callback: (payload: unknown) => void): (() => void) => {
      // Durable per-thread channel for background workflow runs. Unlike the
      // run stream, this survives past the launching turn so progress and the
      // completion notification still reach the renderer.
      const channel = `agent:workflow-events:${threadId}`
      const handler = (_: unknown, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    onWorkflowAgentStream: (
      threadId: string,
      callback: (payload: unknown) => void
    ): (() => void) => {
      // Display-only live tool-stream of a workflow run's subagents (keyed by the
      // PARENT threadId; payload carries runId+agentIndex so the renderer filters).
      const channel = `agent:workflow-agent-stream:${threadId}`
      const handler = (_: unknown, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    }
  },
  threads: {
    ...({
      inspectDesignAttachments: (threadId, snapshotIds) =>
        ipcRenderer.invoke(DESIGN_ATTACHMENT_IPC.inspect, { threadId, snapshotIds }),
      renewDesignAttachment: (threadId, snapshotId) =>
        ipcRenderer.invoke(DESIGN_ATTACHMENT_IPC.renew, { threadId, snapshotId }),
      listDesignAttachments: (threadId) => ipcRenderer.invoke(DESIGN_ATTACHMENT_IPC.list, threadId),
      revokeDesignAttachment: (threadId, snapshotId) =>
        ipcRenderer.invoke(DESIGN_ATTACHMENT_IPC.revoke, { threadId, snapshotId }),
      onDesignAttachmentsChanged: (callback) => {
        const receive = (_event: Electron.IpcRendererEvent, threadId: string) => callback(threadId)
        ipcRenderer.on(DESIGN_ATTACHMENT_IPC.changed, receive)
        return () => ipcRenderer.removeListener(DESIGN_ATTACHMENT_IPC.changed, receive)
      }
    } satisfies DesignAttachmentThreadApi),
    onChatProjectChanged: (callback: (change: ChatProjectChange) => void): (() => void) => {
      const listener = (_: Electron.IpcRendererEvent, change: ChatProjectChange) => callback(change)
      ipcRenderer.on("threads:chatProjectChanged", listener)
      return () => ipcRenderer.removeListener("threads:chatProjectChanged", listener)
    },
    workspaceProjects: (): Promise<Record<string, ChatProject>> =>
      ipcRenderer.invoke("threads:workspaceProjects"),
    setWorkspaceProject: (
      path: string,
      project: ChatProject | null,
      guard?: SidebarGuard
    ): Promise<void> => ipcRenderer.invoke("threads:setWorkspaceProject", path, project, guard),
    setChatProject: (
      id: string,
      project: ChatProject | null,
      guard?: SidebarGuard
    ): Promise<void> => ipcRenderer.invoke("threads:setChatProject", id, project, guard),
    searchEnabled: process.env.CMB_DISABLE_THREAD_SEARCH !== "1",
    searchStart: (request: ThreadSearchStartRequest): Promise<ThreadSearchPage> =>
      ipcRenderer.invoke("threads:search-start", request),
    searchContinue: (cursor: string): Promise<ThreadSearchPage> =>
      ipcRenderer.invoke("threads:search-continue", cursor),
    searchCancel: (id?: string): Promise<void> => ipcRenderer.invoke("threads:search-cancel", id),
    searchCancelNavigation: (navigationTicketId: string): Promise<void> =>
      ipcRenderer.invoke("threads:search-cancel-navigation", navigationTicketId),
    searchSummary: (request: ThreadSearchOpenRequest): Promise<ThreadSearchSummary | null> =>
      ipcRenderer.invoke("threads:search-summary", request),
    searchConfirmRoute: (request: ThreadSearchOpenRequest): Promise<boolean> =>
      ipcRenderer.invoke("threads:search-confirm-route", request),
    onSearchProjectCatalogChanged: (callback: (sessionId: string) => void): (() => void) => {
      const channel = "threads:search-project-catalog-changed"
      const listener = (_event: Electron.IpcRendererEvent, sessionId: string) => callback(sessionId)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    searchTargetWindow: (request: ThreadSearchOpenRequest): Promise<ThreadSearchWindow> =>
      ipcRenderer.invoke("threads:search-target-window", request),
    list: async (): Promise<Thread[]> => {
      const threads: Thread[] = []
      let beforeUpdatedAt: number | undefined
      let beforeThreadId: string | undefined
      while (true) {
        const page = (await ipcRenderer.invoke("threads:list-page", {
          ...(beforeUpdatedAt === undefined ? {} : { beforeUpdatedAt }),
          ...(beforeThreadId === undefined ? {} : { beforeThreadId }),
          limit: 128,
          byteBudget: 512 * 1024
        })) as ThreadSummaryPage
        threads.push(...page.threads)
        if (!page.hasMore || page.beforeUpdatedAt === null || page.beforeThreadId === null) break
        beforeUpdatedAt = page.beforeUpdatedAt
        beforeThreadId = page.beforeThreadId
      }
      return threads
    },
    sidebarEnabled: process.env.CMB_DISABLE_CHAT_SIDEBAR !== "1",
    onSidebarInvalidated: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on("threads:sidebar-invalidated", listener)
      return () => {
        ipcRenderer.removeListener("threads:sidebar-invalidated", listener)
      }
    },
    sidebarPreferences: (includeLastChat?: boolean, includeRecent?: boolean): Promise<SidebarPreferences> =>
      ipcRenderer.invoke("threads:sidebar-preferences", includeLastChat, includeRecent),
    rememberSidebarChat: (target: SidebarIdentity, session: string, automatic?: boolean): Promise<void> =>
      ipcRenderer.invoke("threads:sidebar-remember", target, session, automatic),
    sidebarChange: (request: SidebarWrite): Promise<SidebarPreferences> =>
      ipcRenderer.invoke("threads:sidebar-change", request),
    sidebarPage: (query: SidebarQuery, session: string): Promise<ThreadSummaryPage> =>
      ipcRenderer.invoke("threads:sidebar-page", query, session),
    listPage: (options?: ThreadSummaryPageOptions): Promise<ThreadSummaryPage> => {
      return ipcRenderer.invoke("threads:list-page", options)
    },
    listGroupIds: (options: ThreadGroupIdsOptions): Promise<ThreadGroupIdsResult> => {
      return ipcRenderer.invoke("threads:list-group-ids", options)
    },
    get: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ): Promise<Thread | null> => {
      return ipcRenderer.invoke("threads:get", threadId, options)
    },
    create: (
      metadata?: Record<string, unknown>,
      newWorkspaceProject?: ChatProject,
      guard?: SidebarGuard
    ): Promise<Thread> => {
      return ipcRenderer.invoke("threads:create", metadata, newWorkspaceProject, guard)
    },
    fork: (params: ThreadForkParams): Promise<ThreadForkResponse> => {
      return ipcRenderer.invoke("threads:fork", params)
    },
    compact: (request: ManualCompactionRequest): Promise<ManualCompactionResult> =>
      ipcRenderer.invoke("threads:compact", request),
    cancelCompaction: (threadId: string, requestId: string): Promise<void> =>
      ipcRenderer.invoke("threads:cancel-compaction", threadId, requestId),
    listForkableCheckpoints: (
      threadId: string,
      guard?: SidebarGuard
    ): Promise<ForkableCheckpoint[]> => {
      return ipcRenderer.invoke("threads:list-forkable-checkpoints", threadId, guard)
    },
    resolveForkCheckpointForMessage: (
      params: ThreadForkCheckpointForMessageParams
    ): Promise<ForkableCheckpoint | null> => {
      return ipcRenderer.invoke("threads:resolve-fork-checkpoint-for-message", params)
    },
    update: (threadId: string, updates: Partial<Thread>, guard?: SidebarGuard): Promise<Thread> => {
      return ipcRenderer.invoke("threads:update", { threadId, updates, sidebarGuard: guard })
    },
    patchMetadata: (threadId: string, patch: ThreadMetadataPatch): Promise<Thread> => {
      return ipcRenderer.invoke("threads:patchMetadata", { threadId, patch })
    },
    mergeThreadValues: (threadId: string, patch: Record<string, unknown>): Promise<Thread> => {
      return ipcRenderer.invoke("threads:mergeThreadValues", { threadId, patch })
    },
    getSubagentTranscripts: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ): Promise<Record<string, unknown>> => {
      return ipcRenderer.invoke("threads:getSubagentTranscripts", threadId, options)
    },
    getSubagentTranscript: (
      threadId: string,
      subagentId: string,
      before?: number
    ): Promise<SubagentTranscriptPage> => {
      return ipcRenderer.invoke("threads:getSubagentTranscript", { threadId, subagentId, before })
    },
    exportSubagentTranscriptBlob: (
      threadId: string,
      subagentId: string,
      messageIndex: number,
      expectedMessageId: string,
      field: SubagentTranscriptBlobField
    ): Promise<SubagentTranscriptBlobExportResult> => {
      return ipcRenderer.invoke("threads:exportSubagentTranscriptBlob", {
        threadId,
        subagentId,
        messageIndex,
        expectedMessageId,
        field
      })
    },
    persistSubagentTranscripts: (
      threadId: string,
      transcripts: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      return ipcRenderer.invoke("threads:persistSubagentTranscripts", {
        threadId,
        transcripts
      })
    },
    delete: (threadId: string, options?: ThreadDeleteOptions): Promise<ThreadDeleteResult> => {
      return ipcRenderer.invoke("threads:delete", threadId, options)
    },
    getMessages: (threadId: string): Promise<Message[]> => {
      return ipcRenderer.invoke("threads:messages", threadId)
    },
    getMessagesPage: (
      threadId: string,
      options?: ThreadMessagesPageOptions
    ): Promise<ThreadMessagesPage> => {
      return ipcRenderer.invoke("threads:messages-page", { threadId, options })
    },
    searchMessages: (
      threadId: string,
      query: string,
      options?: ThreadMessageSearchOptions
    ): Promise<ThreadMessageSearchPage> => {
      return ipcRenderer.invoke("threads:search-messages", { threadId, query, options })
    },
    appendMessages: (threadId: string, messages: Message[]): Promise<{ count: number }> => {
      return ipcRenderer.invoke("threads:appendMessages", { threadId, messages })
    },
    replaceMessageId: (
      threadId: string,
      fromId: string,
      toId: string,
      role?: Message["role"]
    ): Promise<{ replaced: boolean }> => {
      return ipcRenderer.invoke("threads:replaceMessageId", { threadId, fromId, toId, role })
    },
    exportSubagentSession: (
      target: SubagentExportTarget
    ): Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }> => {
      return ipcRenderer.invoke("threads:exportSession", target.threadId, target)
    },
    exportSession: (
      threadId: string,
      guard?: SidebarGuard
    ): Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }> => {
      return ipcRenderer.invoke("threads:exportSession", threadId, undefined, guard)
    },
    getHistory: (threadId: string): Promise<unknown[]> => {
      return ipcRenderer.invoke("threads:history", threadId)
    },
    getLatestCheckpoint: (threadId: string): Promise<unknown | null> => {
      return ipcRenderer.invoke("threads:latest-checkpoint", threadId)
    },
    getInterruptedTurnUserIds: (threadId: string): Promise<string[]> => {
      return ipcRenderer.invoke("threads:interrupted-turn-user-ids", threadId)
    },
    getLatestCheckpointRuntimeState: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ): Promise<unknown | null> => {
      return ipcRenderer.invoke("threads:latest-checkpoint-runtime-state", threadId, options)
    },
    bootstrapLegacyCheckpointTranscript: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ): Promise<ThreadLegacyCheckpointBootstrapResult | null> => {
      return ipcRenderer.invoke("threads:bootstrap-legacy-checkpoint-transcript", threadId, options)
    },
    getGoalEvents: (
      threadId: string,
      options?: { restore?: boolean; limit?: number }
    ): Promise<
      Array<{
        event_id: number
        thread_id: string
        goal_id: string | null
        active_window_id: string | null
        message: string
        created_at: Date | string | number
      }>
    > => {
      return ipcRenderer.invoke("threads:goalEvents", threadId, options) as Promise<
        Array<{
          event_id: number
          thread_id: string
          goal_id: string | null
          active_window_id: string | null
          message: string
          created_at: Date | string | number
        }>
      >
    },
    getGoalState: (
      threadId: string,
      options?: { includeEvents?: boolean }
    ): Promise<{
      goal: {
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
      } | null
      events: Array<{
        event_id: number
        thread_id: string
        goal_id: string | null
        active_window_id: string | null
        message: string
        created_at: Date | string | number
      }>
    }> => {
      return ipcRenderer.invoke("threads:goalState", threadId, options) as Promise<{
        goal: {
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
        } | null
        events: Array<{
          event_id: number
          thread_id: string
          goal_id: string | null
          active_window_id: string | null
          message: string
          created_at: Date | string | number
        }>
      }>
    },
    generateTitle: (
      message: string,
      context?: { threadId: string; skillName?: string; skillDescription?: string }
    ): Promise<string> => {
      return ipcRenderer.invoke("threads:generateTitle", message, context)
    },
    onThreadsChanged: (callback: () => void): (() => void) => {
      const handler = (): void => {
        callback()
      }
      ipcRenderer.on("threads:changed", handler)
      return () => {
        ipcRenderer.removeListener("threads:changed", handler)
      }
    }
  },
  btw: {
    create: (request: BtwRequest): Promise<{ id: string; ordinal: number; thread: Thread }> =>
      ipcRenderer.invoke("btw:create", request),
    close: (id: string): Promise<void> => ipcRenderer.invoke("btw:close", id)
  },
  models: {
    decisions: {
      list: () => ipcRenderer.invoke("models:decision:list"),
      save: (draft) => ipcRenderer.invoke("models:decision:save", draft),
      remove: (id) => ipcRenderer.invoke("models:decision:remove", id),
      test: (draft) => ipcRenderer.invoke("models:decision:test", draft)
    } satisfies DecisionModelApi,
    getCatalog: (): Promise<{
      models: ModelConfig[]
      providers: Provider[]
      defaultModelId: string
      routingMode: "auto" | "pinned"
    }> => {
      return ipcRenderer.invoke("models:getCatalog")
    },
    list: (): Promise<ModelConfig[]> => {
      return ipcRenderer.invoke("models:list")
    },
    listProviders: (): Promise<Provider[]> => {
      return ipcRenderer.invoke("models:listProviders")
    },
    getDefault: (): Promise<string> => {
      return ipcRenderer.invoke("models:getDefault")
    },
    setDefault: (modelId: string): Promise<void> => {
      return ipcRenderer.invoke("models:setDefault", modelId)
    },
    getGoalSettings: (): Promise<{ evaluatorModelId?: string }> => {
      return ipcRenderer.invoke("models:getGoalSettings") as Promise<{ evaluatorModelId?: string }>
    },
    setGoalSettings: (settings: { evaluatorModelId?: string }): Promise<void> => {
      return ipcRenderer.invoke("models:setGoalSettings", settings) as Promise<void>
    },
    getTokenLimits: (): Promise<{
      defaultMaxTokens: number
      minMaxTokens: number
      maxMaxTokens: number
      defaultMaxOutputTokens: number
      minMaxOutputTokens: number
      maxMaxOutputTokens: number

      maxTemperature: number

      maxTopP: number

      minTopK: number
      maxTopK: number
    }> => {
      return ipcRenderer.invoke("models:getTokenLimits") as Promise<{
        defaultMaxTokens: number
        minMaxTokens: number
        maxMaxTokens: number
        defaultMaxOutputTokens: number
        minMaxOutputTokens: number
        maxMaxOutputTokens: number

        maxTemperature: number

        maxTopP: number

        minTopK: number
        maxTopK: number
      }>
    },
    getCustomConfigs: (): Promise<
      Array<{
        id: string
        name: string
        baseUrl: string
        model: string
        inputModalities?: ("text" | "image")[]
        inputModalitiesDeclared?: boolean
        documentTools?: DocumentTools
        hasApiKey: boolean
        maxTokens: number
        maxOutputTokens: number
        temperature?: number
        topP?: number
        topK?: number
        interleavedThinking?: boolean
        enableThinking?: boolean
        enableThinkingEffort?: boolean
        thinkingEffort?: "low" | "high" | "max"
        tier?: "premium" | "economy"
      }>
    > => {
      return ipcRenderer.invoke("models:getCustomConfigs") as Promise<
        Array<{
          id: string
          name: string
          baseUrl: string
          model: string
          inputModalities?: ("text" | "image")[]
          inputModalitiesDeclared?: boolean
          documentTools?: DocumentTools
          hasApiKey: boolean
          maxTokens: number
          maxOutputTokens: number
          temperature?: number
          topP?: number
          topK?: number
          interleavedThinking?: boolean
          enableThinking?: boolean
          enableThinkingEffort?: boolean
          thinkingEffort?: "low" | "high" | "max"
          tier?: "premium" | "economy"
        }>
      >
    },
    getCustomConfig: (
      id?: string
    ): Promise<{
      id: string
      name: string
      baseUrl: string
      model: string
      inputModalities?: ("text" | "image")[]
      inputModalitiesDeclared?: boolean
      documentTools?: DocumentTools
      hasApiKey: boolean
      maxTokens: number
      maxOutputTokens: number
      temperature?: number
      topP?: number
      topK?: number
      interleavedThinking?: boolean
      enableThinking?: boolean
      enableThinkingEffort?: boolean
      thinkingEffort?: "low" | "high" | "max"
      tier?: "premium" | "economy"
    } | null> => {
      return ipcRenderer.invoke("models:getCustomConfig", id) as Promise<{
        id: string
        name: string
        baseUrl: string
        model: string
        inputModalities?: ("text" | "image")[]
        inputModalitiesDeclared?: boolean
        documentTools?: DocumentTools
        hasApiKey: boolean
        maxTokens: number
        maxOutputTokens: number
        temperature?: number
        topP?: number
        topK?: number
        interleavedThinking?: boolean
        enableThinking?: boolean
        enableThinkingEffort?: boolean
        thinkingEffort?: "low" | "high" | "max"
        tier?: "premium" | "economy"
      } | null>
    },
    getBuiltinConfigs: (): Promise<
      Array<{
        id: string
        ref: `builtin:${string}`
        source: "builtin"
        origin: "remote" | "fallback" | "local"
        name: string
        baseUrl: string
        model: string
        inputModalities?: ("text" | "image")[]
        inputModalitiesDeclared?: boolean
        hasApiKey: boolean
        maxTokens: number
        maxOutputTokens: number
        temperature?: number
        topP?: number
        topK?: number
        interleavedThinking?: boolean
        enableThinking?: boolean
        enableThinkingEffort?: boolean
        thinkingEffort?: "low" | "high" | "max"
        tier?: "premium" | "economy"
        notice?: string
        unavailableReason?: string
        lockedFields: Array<"baseUrl" | "model" | "apiKey" | "maxTokens">
      }>
    > => {
      return ipcRenderer.invoke("models:getBuiltinConfigs")
    },
    updateBuiltinConfig: (
      id: string,
      config: {
        name?: string
        maxTokens?: number
        maxOutputTokens?: number
        temperature?: number
        topP?: number
        topK?: number
        interleavedThinking?: boolean
        enableThinking?: boolean
        enableThinkingEffort?: boolean
        thinkingEffort?: "low" | "high" | "max"
        tier?: "premium" | "economy"
      }
    ): Promise<void> => {
      return ipcRenderer.invoke("models:updateBuiltinConfig", id, config)
    },
    resetBuiltinConfig: (id: string): Promise<void> => {
      return ipcRenderer.invoke("models:resetBuiltinConfig", id)
    },
    onChanged: (callback: () => void): (() => void) => {
      const handler = (): void => callback()
      ipcRenderer.on("models:changed", handler)
      return () => ipcRenderer.removeListener("models:changed", handler)
    },
    setCustomConfig: (config: {
      id: string
      name: string
      baseUrl: string
      model: string
      inputModalities?: ("text" | "image")[]
      inputModalitiesDeclared?: boolean
      documentTools?: DocumentTools
      apiKey?: string
      maxTokens?: number
      maxOutputTokens?: number
      temperature?: number
      topP?: number
      topK?: number
      interleavedThinking?: boolean
      enableThinking?: boolean
      enableThinkingEffort?: boolean
      thinkingEffort?: "low" | "high" | "max"
      tier?: "premium" | "economy"
    }): Promise<void> => {
      return ipcRenderer.invoke("models:setCustomConfig", config) as Promise<void>
    },
    upsertCustomConfig: (config: {
      inputModalitiesDeclared?: boolean
      documentTools?: DocumentTools
      inputModalities?: ("text" | "image")[]
      id?: string
      name: string
      baseUrl: string
      model: string
      apiKey?: string
      maxTokens?: number
      maxOutputTokens?: number
      temperature?: number
      topP?: number
      topK?: number
      interleavedThinking?: boolean
      enableThinking?: boolean
      enableThinkingEffort?: boolean
      thinkingEffort?: "low" | "high" | "max"
      tier?: "premium" | "economy"
    }): Promise<{ id: string }> => {
      return ipcRenderer.invoke("models:upsertCustomConfig", config) as Promise<{ id: string }>
    },
    upsertUserInfo: (config: UserInfoConfig): Promise<{ id: string }> => {
      return ipcRenderer.invoke("models:upsertUserInfo", config) as Promise<{ id: string }>
    },
    getUserInfo: (): Promise<UserInfoConfig | null> => {
      return ipcRenderer.invoke("models:getUserInfo") as Promise<UserInfoConfig | null>
    },
    onUserInfoChanged: (callback: () => void): (() => void) => {
      const handler = (): void => callback()
      ipcRenderer.on("models:userInfoChanged", handler)
      return () => ipcRenderer.removeListener("models:userInfoChanged", handler)
    },
    deleteCustomConfig: (id: string): Promise<void> => {
      return ipcRenderer.invoke("models:deleteCustomConfig", id) as Promise<void>
    },
    testConnection: (params: {
      id?: string
      baseUrl?: string
      model?: string
      apiKey?: string
      maxOutputTokens?: number
      temperature?: number
      topP?: number
      topK?: number
      enableThinking?: boolean
      enableThinkingEffort?: boolean
      thinkingEffort?: "low" | "high" | "max"
    }): Promise<{ success: boolean; error?: string; latencyMs?: number }> => {
      return ipcRenderer.invoke("models:testConnection", params) as Promise<{
        success: boolean
        error?: string
        latencyMs?: number
      }>
    }
  },
  ide: {
    getPreferred: (): Promise<PreferredIde> => {
      return ipcRenderer.invoke("ide:getPreferred") as Promise<PreferredIde>
    },
    getSettings: (): Promise<IdeSettings> => {
      return ipcRenderer.invoke("ide:getSettings") as Promise<IdeSettings>
    },
    setPreferred: (preferredIde: PreferredIde): Promise<PreferredIde> => {
      return ipcRenderer.invoke("ide:setPreferred", preferredIde) as Promise<PreferredIde>
    },
    configurePreferred: (
      request: ConfigurePreferredIdeRequest
    ): Promise<ConfigurePreferredIdeResult> => {
      return ipcRenderer.invoke(
        "ide:configurePreferred",
        request
      ) as Promise<ConfigurePreferredIdeResult>
    },
    open: (
      request: OpenIdeRequest
    ): Promise<{
      editor: string
      mode: "workspace+file+line" | "workspace+file" | "workspace"
    }> => {
      return ipcRenderer.invoke("ide:open", request) as Promise<{
        editor: string
        mode: "workspace+file+line" | "workspace+file" | "workspace"
      }>
    }
  },
  turnFiles: {
    setCompactEditCapture: (enabled) =>
      ipcRenderer.invoke("turnFiles:setCompactEditCapture", enabled),
    onRecovered: (callback) => {
      const handler = () => callback()
      ipcRenderer.on("turnFiles:recovered", handler)
      return () => {
        ipcRenderer.removeListener("turnFiles:recovered", handler)
      }
    },
    summaries: (thread, messageIds, leadingMessageId) =>
      ipcRenderer.invoke("turnFiles:summaries", thread, messageIds, leadingMessageId),
    reviewForTool: (thread, messageId, toolCallId, includeEditPatch) =>
      ipcRenderer.invoke(
        "turnFiles:reviewForTool",
        thread,
        messageId,
        toolCallId,
        includeEditPatch
      ),
    compactWriteTargets: (thread, calls) =>
      ipcRenderer.invoke("turnFiles:compactWriteTargets", thread, calls),
    files: (thread, turn) => ipcRenderer.invoke("turnFiles:files", thread, turn),
    fileAction: (thread, request) => ipcRenderer.invoke("turnFiles:fileAction", thread, request),
    workspaceStatus: (thread, paths, request) =>
      ipcRenderer.invoke("turnFiles:workspaceStatus", thread, paths, request),
    workspaceChanges: (thread, request) =>
      ipcRenderer.invoke("turnFiles:workspaceStatus", thread, "changes", request),
    workspaceStatusPathSpellings: (thread, paths) =>
      ipcRenderer.invoke("turnFiles:workspaceStatusPathSpellings", thread, paths),
    workspaceLfsStatus: (thread, request) =>
      ipcRenderer.invoke("turnFiles:workspaceStatus", thread, "lfs", request),
    cancelStatusFilter: (thread, request) =>
      ipcRenderer.invoke("turnFiles:cancelStatusFilter", thread, request),
    patch: (thread, turn, id) => ipcRenderer.invoke("turnFiles:patch", thread, turn, id),
    preview: (thread, turn) => ipcRenderer.invoke("turnFiles:preview", thread, turn),
    rewind: (thread, turn) => ipcRenderer.invoke("turnFiles:rewind", thread, turn)
  } satisfies import("../shared/turn-file-changes").TurnFilesApi,
  workspace: {
    get: (threadId?: string): Promise<string | null> => {
      return ipcRenderer.invoke("workspace:get", threadId)
    },
    set: (
      threadId: string | undefined,
      path: string | null,
      designAttachmentPolicy?: "revoke"
    ): Promise<string | null> => {
      return ipcRenderer.invoke("workspace:set", { threadId, path, designAttachmentPolicy })
    },
    select: (threadId?: string): Promise<string | null> => {
      return ipcRenderer.invoke("workspace:select", threadId)
    },
    loadFromDisk: (
      threadId: string,
      workspacePath?: string
    ): Promise<{
      success: boolean
      files: Array<{
        path: string
        is_dir: boolean
        size?: number
        modified_at?: string
      }>
      workspacePath?: string
      error?: string
      truncated?: boolean
      continuationAvailable?: boolean
    }> => {
      // Compatibility facade is retention-bounded too. It returns at most one
      // worker segment and closes the scan; callers that support explicit
      // continuation use the lower-level methods below.
      return (async () => {
        const opened = (await ipcRenderer.invoke("workspace:fileScanOpen", {
          threadId,
          workspacePath
        })) as WorkspaceFileScanOpenResult
        if (!opened.success || !opened.scanId) {
          return {
            success: false,
            files: [],
            error: opened.error,
            workspacePath: opened.workspacePath
          }
        }
        const files: WorkspaceFileScanPageResult["files"] = []
        try {
          while (true) {
            const page = (await ipcRenderer.invoke("workspace:fileScanNext", {
              scanId: opened.scanId,
              threadId
            })) as WorkspaceFileScanPageResult
            if (!page.success) {
              return {
                success: false,
                files: [],
                error: page.error,
                workspacePath: page.workspacePath
              }
            }
            files.push(...page.files)
            if (page.truncated) {
              return {
                success: true,
                files,
                workspacePath: page.workspacePath,
                truncated: true,
                continuationAvailable: false
              }
            }
            if (page.done) {
              return {
                success: true,
                files,
                workspacePath: page.workspacePath,
                truncated: false,
                continuationAvailable: false
              }
            }
          }
        } finally {
          void ipcRenderer.invoke("workspace:fileScanCancel", { scanId: opened.scanId })
        }
      })()
    },
    fileScanOpen: (
      threadId: string,
      workspacePath?: string
    ): Promise<WorkspaceFileScanOpenResult> => {
      return ipcRenderer.invoke("workspace:fileScanOpen", { threadId, workspacePath })
    },
    fileScanNext: (
      scanId: string,
      threadId: string,
      continuation?: string
    ): Promise<WorkspaceFileScanPageResult> => {
      return ipcRenderer.invoke("workspace:fileScanNext", { scanId, threadId, continuation })
    },
    fileScanCancel: (scanId: string): Promise<{ success: boolean }> => {
      return ipcRenderer.invoke("workspace:fileScanCancel", { scanId })
    },
    ensureWatching: (threadId: string): Promise<{ success: boolean; restarted?: boolean }> => {
      return ipcRenderer.invoke("workspace:ensureWatching", { threadId })
    },
    setActiveThread: (
      threadId: string | null
    ): Promise<{ success: boolean; restarted?: boolean; workspacePath?: string | null }> => {
      return ipcRenderer.invoke("workspace:setActiveThread", { threadId })
    },
    authorizeToolFilePreview: (
      request: ToolFilePreviewGrantRequest
    ): Promise<ToolFilePreviewGrantResult> => {
      return ipcRenderer.invoke("workspace:authorizeToolFilePreview", request)
    },
    readFilePreview: (
      request: WorkspaceFilePreviewReadRequest
    ): Promise<WorkspaceFilePreviewReadResult> => {
      return ipcRenderer.invoke("workspace:filePreviewRead", request)
    },
    openMediaPreview: (
      request: WorkspaceFilePreviewOpenMediaRequest
    ): Promise<WorkspaceFilePreviewOpenMediaResult> => {
      return ipcRenderer.invoke("workspace:filePreviewOpenMedia", request)
    },
    cancelFilePreview: (
      request: WorkspaceFilePreviewCancelRequest
    ): Promise<{ success: boolean }> => {
      return ipcRenderer.invoke("workspace:filePreviewCancel", request)
    },
    releaseFilePreview: (
      request: WorkspaceFilePreviewReleaseRequest
    ): Promise<{ success: boolean }> => {
      return ipcRenderer.invoke("workspace:filePreviewRelease", request)
    },
    clearWorktreeContext: (expected: {
      threadId: string
      workspacePath: string
      gitRoot: string
      branch: string
    }): Promise<void> => {
      return ipcRenderer.invoke("workspace:clearWorktreeContext", expected) as Promise<void>
    },
    saveWorktreeContext: (
      threadId: string,
      expectedWorkspacePath: string,
      gitRoot: string,
      branch: string,
      baseBranch?: string,
      baseCommit?: string
    ): Promise<void> => {
      return ipcRenderer.invoke("workspace:saveWorktreeContext", {
        threadId,
        expectedWorkspacePath,
        gitRoot,
        branch,
        baseBranch,
        baseCommit
      }) as Promise<void>
    },
    recordLlmModifiedFiles: (
      threadId: string,
      files: string[]
    ): Promise<{ success: boolean; files?: string[]; error?: string }> => {
      return ipcRenderer.invoke("workspace:recordLlmModifiedFiles", {
        threadId,
        files
      }) as Promise<{
        success: boolean
        files?: string[]
        error?: string
      }>
    },
    getGitPanelState: (
      threadId: string
    ): Promise<{
      success: boolean
      isWorktree: boolean
      isGitRepo?: boolean
      taskId: string
      repositories?: Array<{ path: string; displayPath: string; gitRoot: string }>
      files: Array<GitPanelFileDiffSummary>
      changedFiles?: string[]
      changedFilesTotal?: number
      omittedFileCount?: number
      skippedDirs?: string[]
      totals: { additions: number; deletions: number; fileCount: number }
      hasPendingDiff: boolean
      hasPushableCommit: boolean
      pendingCommits?: Array<{ hash: string; message: string; date: string }>
      trackedFiles?: string[]
      worktreeBranch?: string | null
      suggestedCommitMessage?: string
      error?: string
    }> => {
      return ipcRenderer.invoke("workspace:getGitPanelState", { threadId }) as Promise<{
        success: boolean
        isWorktree: boolean
        isGitRepo?: boolean
        taskId: string
        repositories?: Array<{ path: string; displayPath: string; gitRoot: string }>
        files: Array<GitPanelFileDiffSummary>
        changedFiles?: string[]
        changedFilesTotal?: number
        omittedFileCount?: number
        skippedDirs?: string[]
        totals: { additions: number; deletions: number; fileCount: number }
        hasPendingDiff: boolean
        hasPushableCommit: boolean
        pendingCommits?: Array<{ hash: string; message: string; date: string }>
        trackedFiles?: string[]
        worktreeBranch?: string | null
        suggestedCommitMessage?: string
        error?: string
      }>
    },
    onBotWorkGitChanged: (callback: (threadId: string, catalogChanged: boolean) => void) => {
      const handler = (_event: unknown, id: string, changed: boolean): void => callback(id, changed)
      ipcRenderer.on("workspace:bot-work-git-changed", handler)
      return () => { ipcRenderer.removeListener("workspace:bot-work-git-changed", handler) }
    },
    listGitPanelRepositories: (threadId: string): Promise<GitPanelRepository[]> =>
      ipcRenderer.invoke("workspace:listGitPanelRepositories", { threadId }),
    getManualCommitFiles: (
      threadId: string,
      options: ManualCommitScope
    ): Promise<ManualCommitFiles> =>
      ipcRenderer.invoke("workspace:getManualCommitFiles", { threadId, options }),
    getGitPanelMeta: (
      threadId: string,
      options?: GitPanelOperationOptions & {
        includeSummary?: boolean
        refreshHead?: boolean
        includePushability?: boolean
      }
    ): Promise<
      GitPanelSnapshot & {
        success: boolean
        isWorktree: boolean
        isGitRepo?: boolean
        taskId: string
        changedFilesTotal?: number
        hasPendingDiff: boolean
        hasPushableCommit: boolean
        panelCardNumber?: string
        pendingCommits?: Array<{ hash: string; message: string; date: string }>
        trackedFiles?: string[]
        repositoryRoots?: string[]
        worktreeBranch?: string | null
        error?: string
      }
    > => {
      return ipcRenderer.invoke("workspace:getGitPanelMeta", { threadId, options }) as Promise<
        GitPanelSnapshot & {
          success: boolean
          isWorktree: boolean
          isGitRepo?: boolean
          taskId: string
          changedFilesTotal?: number
          hasPendingDiff: boolean
          hasPushableCommit: boolean
          panelCardNumber?: string
          pendingCommits?: Array<{ hash: string; message: string; date: string }>
          trackedFiles?: string[]
          repositoryRoots?: string[]
          worktreeBranch?: string | null
          error?: string
        }
      >
    },
    getGitPanelDiffs: (
      threadId: string,
      options?: GitPanelOperationOptions & {
        includeDiffs?: boolean
        includeChangedFiles?: boolean
        statusUntrackedMode?: "all" | "normal" | "no"
        visibleFileLimit?: number
        commitBindingVersion?: string
        includeCommitTarget?: boolean
      }
    ): Promise<
      GitPanelSnapshot & {
        commitPreviewRevision?: string
        unavailableFileCount?: number
        commitPreviewTarget?: { root: string; scope: string; branch: string }
        success: boolean
        isWorktree: boolean
        isGitRepo?: boolean
        taskId: string
        files: Array<GitPanelFileDiffSummary>
        changedFiles?: string[]
        changedFilesTotal?: number
        omittedFileCount?: number
        skippedDirs?: string[]
        totals: { additions: number; deletions: number; fileCount: number }
        hasPendingDiff: boolean
        suggestedCommitMessage?: string
        error?: string
      }
    > => {
      return ipcRenderer.invoke("workspace:getGitPanelDiffs", { threadId, options }) as Promise<
        GitPanelSnapshot & {
          commitPreviewRevision?: string
          unavailableFileCount?: number
          commitPreviewTarget?: { root: string; scope: string; branch: string }
          success: boolean
          isWorktree: boolean
          isGitRepo?: boolean
          taskId: string
          files: Array<GitPanelFileDiffSummary>
          changedFiles?: string[]
          changedFilesTotal?: number
          omittedFileCount?: number
          skippedDirs?: string[]
          totals: { additions: number; deletions: number; fileCount: number }
          hasPendingDiff: boolean
          suggestedCommitMessage?: string
          error?: string
        }
      >
    },
    getGitPanelFileDiff: (
      threadId: string,
      filePath: string,
      options?: GitPanelOperationOptions & {
        commitBindingVersion?: string
        commitPreviewRevision?: string
      }
    ): Promise<{
      success: boolean
      isWorktree: boolean
      isGitRepo?: boolean
      taskId: string
      file?: GitPanelFileDiffSummary
      error?: string
    }> => {
      return ipcRenderer.invoke("workspace:getGitPanelFileDiff", {
        threadId,
        filePath,
        options
      }) as Promise<{
        success: boolean
        isWorktree: boolean
        isGitRepo?: boolean
        taskId: string
        file?: GitPanelFileDiffSummary
        error?: string
      }>
    },
    addGitignoreEntry: (
      threadId: string,
      targetPath: string,
      kind: "file" | "directory",
      options?: GitPanelOperationOptions
    ): Promise<{
      success: boolean
      entry?: string
      alreadyExists?: boolean
      error?: string
    }> => {
      return ipcRenderer.invoke("workspace:addGitignoreEntry", {
        threadId,
        targetPath,
        kind,
        options
      }) as Promise<{
        success: boolean
        entry?: string
        alreadyExists?: boolean
        error?: string
      }>
    },
    getGitChangedFilesSummary: (
      threadId: string
    ): Promise<{
      success: boolean
      isWorktree: boolean
      isGitRepo?: boolean
      taskId: string
      files: Array<GitPanelFileSummary>
      changedFilesTotal: number
      omittedFileCount: number
      hasPendingDiff: boolean
      error?: string
    }> => {
      return ipcRenderer.invoke("workspace:getGitChangedFilesSummary", { threadId }) as Promise<{
        success: boolean
        isWorktree: boolean
        isGitRepo?: boolean
        taskId: string
        files: Array<GitPanelFileSummary>
        changedFilesTotal: number
        omittedFileCount: number
        hasPendingDiff: boolean
        error?: string
      }>
    },
    getGitPanelSummary: (
      threadId: string
    ): Promise<{
      success: boolean
      isWorktree: boolean
      isGitRepo?: boolean
      hasPendingDiff: boolean
      changedFiles: number
    }> => {
      return ipcRenderer.invoke("workspace:getGitPanelSummary", { threadId }) as Promise<{
        success: boolean
        isWorktree: boolean
        isGitRepo?: boolean
        hasPendingDiff: boolean
        changedFiles: number
      }>
    },
    cancelGitPanelReads: (
      family?: "panel" | "knowledge-panel" | "changed-summary" | "summary" | "workspace-probe"
    ): Promise<void> => {
      return ipcRenderer.invoke("workspace:cancelGitPanelReads", family) as Promise<void>
    },
    isGit: (
      folderPath: string,
      options?: { includeWorktrees?: boolean; threadId?: string }
    ): Promise<{
      isGit: boolean
      gitRoot: string | null
      worktrees: Array<{ path: string; branch: string; isMain: boolean; createdAt?: Date }>
      isWorktreePath: boolean
      repositories?: Array<{ path: string; displayPath: string; gitRoot: string }>
    }> => {
      return ipcRenderer.invoke("workspace:isGit", {
        folderPath,
        includeWorktrees: options?.includeWorktrees,
        threadId: options?.threadId
      }) as Promise<{
        isGit: boolean
        gitRoot: string | null
        worktrees: Array<{ path: string; branch: string; isMain: boolean; createdAt?: Date }>
        isWorktreePath: boolean
        repositories?: Array<{ path: string; displayPath: string; gitRoot: string }>
      }>
    },
    listWorktrees: (
      gitRoot: string
    ): Promise<Array<{ path: string; branch: string; isMain: boolean; createdAt?: Date }>> => {
      return ipcRenderer.invoke("workspace:listWorktrees", gitRoot) as Promise<
        Array<{ path: string; branch: string; isMain: boolean; createdAt?: Date }>
      >
    },
    removeWorktree: (
      threadId: string,
      worktreePath: string
    ): Promise<{ success: boolean; error?: string }> => {
      return ipcRenderer.invoke("workspace:removeWorktree", {
        threadId,
        worktreePath
      }) as Promise<{ success: boolean; error?: string }>
    },
    createWorktree: (
      threadId: string,
      gitRoot: string,
      branch: string
    ): Promise<{
      success: boolean
      canceled?: true
      path?: string
      branch?: string
      baseBranch?: string
      baseCommit?: string
      error?: string
    }> => {
      return ipcRenderer.invoke("workspace:createWorktree", {
        threadId,
        gitRoot,
        branch
      }) as Promise<{
        success: boolean
        canceled?: true
        path?: string
        branch?: string
        baseBranch?: string
        baseCommit?: string
        error?: string
      }>
    },
    commitWorktree: (
      threadId: string,
      message: string,
      filePaths?: string[],
      options?: GitPanelCommitOptions
    ): Promise<GitPanelCommitResult> => {
      return ipcRenderer.invoke("workspace:commitWorktree", {
        threadId,
        message,
        filePaths,
        options
      }) as Promise<GitPanelCommitResult>
    },
    pushWorktree: (
      threadId: string,
      options?: GitPanelPushOptions
    ): Promise<
      GitPushOutcome & {
        autoCommitted?: boolean
        steps?: Array<{
          step: "pull" | "commit" | "push" | "verify" | "final"
          status: "ok" | "failed" | "skipped"
          detail: string
        }>
      }
    > => {
      return ipcRenderer.invoke("workspace:pushWorktree", { threadId, options }) as Promise<
        GitPushOutcome & {
          autoCommitted?: boolean
          steps?: Array<{
            step: "pull" | "commit" | "push" | "verify" | "final"
            status: "ok" | "failed" | "skipped"
            detail: string
          }>
        }
      >
    },
    cancelPushWorktree: (threadId: string, operationId: string): Promise<void> =>
      ipcRenderer.invoke("workspace:cancelPushWorktree", { threadId, operationId }),
    pullWorktree: (
      threadId: string,
      options?: GitPanelOperationOptions
    ): Promise<{ success: boolean; detail?: string; error?: string }> => {
      return ipcRenderer.invoke("workspace:pullWorktree", { threadId, options }) as Promise<{
        success: boolean
        detail?: string
        error?: string
      }>
    },
    rejectWorktreeChanges: (
      threadId: string,
      filePaths?: string[],
      options?: GitPanelRejectOptions
    ): Promise<{ success: boolean; revertedFileCount?: number; error?: string }> => {
      return ipcRenderer.invoke("workspace:rejectWorktreeChanges", {
        threadId,
        filePaths,
        options
      }) as Promise<{
        success: boolean
        revertedFileCount?: number
        error?: string
      }>
    },
    rejectWorktreeFile: (
      threadId: string,
      filePath: string,
      options?: GitPanelOperationOptions
    ): Promise<{ success: boolean; error?: string }> => {
      return ipcRenderer.invoke("workspace:rejectWorktreeFile", {
        threadId,
        filePath,
        options
      }) as Promise<{
        success: boolean
        error?: string
      }>
    },
    // Listen for file changes in the workspace
    onFilesChanged: (callback: (data: WorkspaceFilesChangedPayload) => void): (() => void) => {
      const handler = (_: unknown, data: unknown): void => {
        void deliverWorkspaceChange(data, callback)
      }
      ipcRenderer.on("workspace:files-changed", handler)
      // Return cleanup function
      return () => {
        ipcRenderer.removeListener("workspace:files-changed", handler)
      }
    }
  },
  pet: {
    // 列出内置 pets/ 与 OPENWORK_DIR/pets 下可用宠物。
    list: (): Promise<PetManifest[]> => {
      return ipcRenderer.invoke("pet:list") as Promise<PetManifest[]>
    },
    getSpriteBytes: (
      directoryId: string,
      source?: "builtin" | "custom"
    ): Promise<{ success: boolean; bytes?: Uint8Array; mimeType?: string; error?: string }> => {
      return ipcRenderer.invoke("pet:getSpriteBytes", directoryId, source) as Promise<{
        success: boolean
        bytes?: Uint8Array
        mimeType?: string
        error?: string
      }>
    },
    // 将业务状态同步到独立宠物窗口；动画渲染不在 renderer 主 UI 中执行。
    setState: (state: PetState): void => {
      ipcRenderer.send("pet:setState", state)
    },
    // 告知主进程主应用已打开/获得焦点，用于清空宠物完成任务提醒队列。
    clearCompletedTasks: (): void => {
      ipcRenderer.send("pet:clearCompletedTasks")
    },
    getSettings: (): Promise<PetSettings> => {
      return ipcRenderer.invoke("pet:getSettings") as Promise<PetSettings>
    },
    updateSettings: (settings: Partial<PetSettings>): Promise<PetSettings> => {
      return ipcRenderer.invoke("pet:updateSettings", settings) as Promise<PetSettings>
    },
    onSettingsChanged: (callback: (settings: PetSettings) => void): (() => void) => {
      const handler = (_event: unknown, settings: PetSettings): void => callback(settings)
      ipcRenderer.on(PET_SETTINGS_CHANGED_CHANNEL, handler)
      return () => ipcRenderer.removeListener(PET_SETTINGS_CHANGED_CHANNEL, handler)
    },
    uploadCustomFolder: (): Promise<{ success: boolean; pet?: PetManifest; error?: string }> => {
      return ipcRenderer.invoke("pet:uploadCustomFolder") as Promise<{
        success: boolean
        pet?: PetManifest
        error?: string
      }>
    },
    deleteCustom: (directoryId: string): Promise<{ success: boolean; error?: string }> => {
      return ipcRenderer.invoke("pet:deleteCustom", directoryId) as Promise<{
        success: boolean
        error?: string
      }>
    }
  },
  file: {
    ...createFileJobsBridge(),
    readDraftChatImage: (request: DraftChatImageRequest): Promise<string> =>
      ipcRenderer.invoke("workspace:readDraftChatImage", request),
    previewMessageDocument: (
      request: ChatImageStatusRequest,
      query: import("../shared/attachment-preview").SentDocumentQuery
    ) => ipcRenderer.invoke("workspace:previewMessageDocument", request, query),
    previewMessageFigures: (
      request: ChatImageStatusRequest,
      query: import("../shared/attachment-preview").PreviewQuery
    ) => ipcRenderer.invoke("workspace:previewMessageFigures", request, query),
    preflightAttachmentDelivery: (
      request: import("../shared/ordinary-attachment-delivery").AttachmentPreflightRequest
    ) => ipcRenderer.invoke("workspace:preflightAttachmentDelivery", request),
    previewDraftFigures: (
      request: Omit<DraftChatImageRequest, "imageId">,
      query: import("../shared/attachment-preview").PreviewPixels
    ) => ipcRenderer.invoke("workspace:previewDraftFigures", request, query),
    readMessageChatImages: (request: ChatImageStatusRequest): Promise<DraftAttachmentImage[]> =>
      ipcRenderer.invoke("workspace:readMessageChatImages", request),
    updateImageOwners: (request: ChatImageOwnerRequest): Promise<void> =>
      ipcRenderer.invoke("workspace:updateChatImageOwners", request),
    chatImageSubmissionStatus: (
      request: ChatImageStatusRequest
    ): Promise<ChatImageSubmissionStatus> =>
      ipcRenderer.invoke("workspace:chatImageSubmissionStatus", request),
    inspectMentionAttachment: (request: WorkspaceChatImageRequest, modelId?: string) =>
      ipcRenderer.invoke("workspace:inspectMentionAttachment", request, modelId),
    attachWorkspaceImage: (request: WorkspaceChatImageRequest): Promise<ParsedAttachment> =>
      ipcRenderer.invoke("workspace:attachChatImage", request),
    parseSelected: (
      request: AttachmentGrantParseRequest
    ): Promise<{
      success: boolean
      attachment?: ParsedAttachment
      error?: string
    }> => {
      return ipcRenderer.invoke("file:parseSelected", request)
    },
    parseSelectedDocument: (
      request: SelectedDocumentGrantParseRequest
    ): Promise<{
      success: boolean
      attachment?: ParsedAttachment
      error?: string
    }> => ipcRenderer.invoke("file:parseSelectedDocument", request),
    parseSelectedImage: (
      request: SelectedImageGrantParseRequest
    ): Promise<{
      success: boolean
      image?: ParsedInlineImage
      error?: string
    }> => {
      return ipcRenderer.invoke("file:parseSelectedImage", request)
    },
    parseBytes: (
      request: AttachmentBytesParseRequest
    ): Promise<{
      success: boolean
      attachment?: ParsedAttachment
      error?: string
    }> => {
      return ipcRenderer.invoke("file:parseBytes", request)
    },
    select: (
      scope?: AttachmentPickerKind | import("../shared/file-jobs").FileJobScope
    ): Promise<AttachmentFileSelectionResult> => {
      return scope && typeof scope === "object"
        ? ipcRenderer.invoke("file-jobs:select", scope)
        : ipcRenderer.invoke("file:select", scope)
    },
    selectDirectory: (options?: {
      title?: string
    }): Promise<{ canceled: boolean; filePaths: string[] }> => {
      return ipcRenderer.invoke("file:selectDirectory", options)
    },
    supportedExtensions: (): Promise<string[]> => {
      return ipcRenderer.invoke("file:supportedExtensions")
    },
    selectCode: (): Promise<{ canceled: boolean; filePaths: string[] }> =>
      ipcRenderer.invoke("file:select-code"),
    reauthorizePath: (payload: {
      targetPath: string
      kind: "file" | "directory"
      defaultPath?: string
    }): Promise<{ success: boolean; canceled?: boolean; grantedPath?: string; error?: string }> =>
      ipcRenderer.invoke("file:reauthorize-path", payload),
    readText: (
      filePath: string
    ): Promise<{
      success: boolean
      filename?: string
      content?: string
      error?: string
      errorCode?: "ACCESS_DENIED" | "PROTECTED" | "TOO_LARGE"
    }> => ipcRenderer.invoke("file:read-text", filePath),
    readDataUrl: (
      filePath: string
    ): Promise<{
      success: boolean
      filename?: string
      dataUrl?: string
      size?: number
      error?: string
      errorCode?: "ACCESS_DENIED" | "PROTECTED"
    }> => ipcRenderer.invoke("file:read-data-url", filePath)
  },
  marketSkillShortcut: {
    get: (): Promise<MarketSkillShortcutResult<MarketSkillShortcutBinding>> =>
      ipcRenderer.invoke("marketSkillShortcut:get"),
    resolve: (
      selection: MarketSkillShortcutSelection
    ): Promise<MarketSkillShortcutResult<MarketSkillShortcutSkillState<SkillMetadata>>> =>
      ipcRenderer.invoke("marketSkillShortcut:resolve", selection),
    install: (
      selection: MarketSkillShortcutSelection
    ): Promise<MarketSkillShortcutResult<MarketSkillShortcutSkillState<SkillMetadata>>> =>
      ipcRenderer.invoke("marketSkillShortcut:install", selection)
  },
  skills: {
    marketCatalog: (): Promise<MarketSkillCatalogPage> =>
      ipcRenderer.invoke("skills:marketCatalog"),
    onMarketCatalogChanged: (callback: () => void): (() => void) => {
      const listener = () => callback()
      ipcRenderer.on(MARKET_SKILL_CATALOG_CHANGED, listener)
      return () => ipcRenderer.removeListener(MARKET_SKILL_CATALOG_CHANGED, listener)
    },
    catalog: {
      read: (
        input: SkillPluginCatalogPageInput,
        requestScope: string
      ): Promise<SkillPluginCatalogPage> => {
        return ipcRenderer.invoke("skills:catalog:read", {
          input,
          scope: requestScope
        }) as Promise<SkillPluginCatalogPage>
      },
      cancel: (requestScope: string): Promise<void> => {
        return ipcRenderer.invoke("skills:catalog:cancel", requestScope) as Promise<void>
      }
    },
    list: (): Promise<SkillMetadata[]> => {
      return ipcRenderer.invoke("skills:list")
    },
    listPlugins: (): Promise<SkillMetadata[]> => {
      return ipcRenderer.invoke("skills:listPlugins")
    },
    requestPreviewGrant: (request: SkillPreviewGrantRequest): Promise<SkillPreviewGrantResult> => {
      return ipcRenderer.invoke("skills:requestPreviewGrant", request)
    },
    cancelPreviewGrant: (): Promise<void> => {
      return ipcRenderer.invoke("skills:cancelPreviewGrant") as Promise<void>
    },
    read: (skillPath: string): Promise<{ success: boolean; content?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:read", skillPath)
    },
    write: (skillPath: string, content: string): Promise<{ success: boolean; error?: string }> => {
      return ipcRenderer.invoke("skills:write", { skillPath, content })
    },
    readBinary: (
      skillPath: string
    ): Promise<{ success: boolean; content?: string; mimeType?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:readBinary", skillPath)
    },
    listFiles: (
      skillPath: string
    ): Promise<{ success: boolean; files?: string[]; error?: string }> => {
      return ipcRenderer.invoke("skills:listFiles", skillPath)
    },
    readTextBundle: (
      skillPath: string
    ): Promise<{
      success: boolean
      files?: Array<{ path: string; content: string }>
      skipped?: Array<{ path: string; reason: string }>
      error?: string
    }> => {
      return ipcRenderer.invoke("skills:readTextBundle", skillPath)
    },
    getDisabled: (): Promise<string[]> => {
      return ipcRenderer.invoke("skills:getDisabled")
    },
    setDisabled: (skillNames: string[]): Promise<void> => {
      return ipcRenderer.invoke("skills:setDisabled", skillNames)
    },
    setDisabledState: (skillId: string, disabled: boolean): Promise<string[]> => {
      return ipcRenderer.invoke("skills:setDisabledState", { skillId, disabled })
    },
    backupForCloudEvolution: (payload: {
      skillPath: string
      candidateId: string
      skillName: string
      sourceVersion?: string | null
      targetVersion?: string | null
    }): Promise<{ success: boolean; backupId?: string; backupPath?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:backupForCloudEvolution", payload)
    },
    restoreCloudEvolutionBackup: (
      backupId: string
    ): Promise<{ success: boolean; skillName?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:restoreCloudEvolutionBackup", backupId)
    },
    applyPluginSkillEvolution: (payload: {
      skillPath: string
      candidateId: string
      skillName: string
      buffer: ArrayBuffer
      fileName: string
      sourceVersion?: string | null
      targetVersion?: string | null
    }): Promise<{ success: boolean; backupId?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:applyPluginSkillEvolution", payload)
    },
    rollbackPluginSkillEvolution: (
      backupId: string
    ): Promise<{ success: boolean; skillName?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:rollbackPluginSkillEvolution", backupId)
    },
    exportCloudEvolutionBackup: (
      backupId: string,
      targetDir: string
    ): Promise<{ success: boolean; exportedPath?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:exportCloudEvolutionBackup", { backupId, targetDir })
    },
    upload: (
      buffer: ArrayBuffer,
      fileName: string,
      options?: {
        allowNestedNameDuplicates?: boolean
        origin?: "market" | "local"
        templateDependency?: { version?: string; skillId?: number; versionId?: number }
        marketplace?: { name: string; id?: string }
      }
    ): Promise<{
      success: boolean
      skillName?: string
      error?: string
      nestedNameConflicts?: Array<{ name: string; relativePath: string }>
    }> => {
      return ipcRenderer.invoke("skills:upload", { buffer, fileName, options })
    },
    extractMarkdownFromZip: (
      buffer: ArrayBuffer,
      fileName?: string
    ): Promise<{ success: boolean; filePath?: string; content?: string; error?: string }> => {
      return ipcRenderer.invoke("skills:extractMarkdownFromZip", { buffer, fileName })
    },
    exportForMarket: (
      skillPath: string,
      options?: { includeNestedSkills?: boolean }
    ): Promise<{ success: boolean; fileName?: string; buffer?: ArrayBuffer; error?: string }> => {
      return ipcRenderer.invoke("skills:exportForMarket", skillPath, options)
    },
    delete: (skillPath: string): Promise<{ success: boolean; error?: string }> => {
      return ipcRenderer.invoke("skills:delete", skillPath)
    },
    /**
     * Subscribe to skill-set changes pushed by main (`skills:changed` event).
     * Triggered after skill evolution / optimizer writes and plugin SKILL.md
     * edits — anywhere a downstream surface (slash popover, right panel)
     * needs to re-pull `skills.list()` + `skills.listPlugins()`.
     *
     * Returns an unsubscribe handle in the same shape as the rest of the
     * preload's `onChanged` listeners.
     */
    onChanged: (callback: (payload: { reason?: string }) => void): (() => void) => {
      const listener = (_event: unknown, payload: unknown): void => {
        const reason =
          payload && typeof payload === "object"
            ? (payload as { reason?: unknown }).reason
            : undefined
        callback({ reason: typeof reason === "string" ? reason : undefined })
      }
      ipcRenderer.on("skills:changed", listener)
      return () => ipcRenderer.removeListener("skills:changed", listener)
    }
  },
  mcp: {
    list: (): Promise<McpConnectorConfig[]> => ipcRenderer.invoke("mcp:list"),
    listForBots: (): Promise<Pick<McpConnectorConfig, "id" | "name" | "enabled" | "kind">[]> =>
      ipcRenderer.invoke("mcp:listForBots"),
    create: (config: McpConnectorUpsert): Promise<{ id: string }> =>
      ipcRenderer.invoke("mcp:create", config),
    update: (config: McpConnectorUpsert & { id: string }): Promise<{ id: string }> =>
      ipcRenderer.invoke("mcp:update", config),
    delete: (id: string): Promise<void> => ipcRenderer.invoke("mcp:delete", id),
    setEnabled: (id: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("mcp:setEnabled", { id, enabled }),
    testConnection: (params: {
      id?: string
      config?: McpConnectorUpsert
      url?: string
      advanced?: McpConnectorConfig["advanced"]
    }): Promise<{ success: boolean; tools?: string[]; error?: string }> =>
      ipcRenderer.invoke("mcp:testConnection", params),
    previewImport: (params: McpImportConfigRequest): Promise<McpImportPreviewResult> =>
      ipcRenderer.invoke("mcp:previewImport", params),
    importConfig: (params: McpImportConfigApplyRequest): Promise<McpImportApplyResult> =>
      ipcRenderer.invoke("mcp:importConfig", params)
  },
  lsp: {
    getConfig: (): Promise<LspConfig> => ipcRenderer.invoke("lsp:getConfig") as Promise<LspConfig>,
    saveConfig: (updates: Partial<LspConfig>): Promise<void> =>
      ipcRenderer.invoke("lsp:saveConfig", updates) as Promise<void>,
    resetConfig: (): Promise<LspConfig> =>
      ipcRenderer.invoke("lsp:resetConfig") as Promise<LspConfig>,
    start: (projectRoot: string): Promise<void> =>
      ipcRenderer.invoke("lsp:start", projectRoot) as Promise<void>,
    stop: (projectRoot: string): Promise<void> =>
      ipcRenderer.invoke("lsp:stop", projectRoot) as Promise<void>,
    isRunning: (projectRoot: string): Promise<boolean> =>
      ipcRenderer.invoke("lsp:isRunning", projectRoot) as Promise<boolean>,
    getStatus: (projectRoot: string | null): Promise<LspStatus> =>
      ipcRenderer.invoke("lsp:getStatus", projectRoot) as Promise<LspStatus>,
    getDownloadTarget: (): Promise<{ name: string; filenames: string[] }> =>
      ipcRenderer.invoke("lsp:getDownloadTarget") as Promise<{ name: string; filenames: string[] }>,
    getDownloadState: (): Promise<LspDownloadState> =>
      ipcRenderer.invoke("lsp:getDownloadState") as Promise<LspDownloadState>,
    downloadVsix: (): Promise<{ success: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke("lsp:downloadVsix") as Promise<{
        success: boolean
        path?: string
        error?: string
      }>,
    importVsix: (): Promise<{ success: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke("lsp:importVsix") as Promise<{
        success: boolean
        path?: string
        error?: string
      }>,
    saveDownloadedVsix: (
      buffer: ArrayBuffer,
      fileName?: string
    ): Promise<{ success: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke("lsp:saveDownloadedVsix", { buffer, fileName }) as Promise<{
        success: boolean
        path?: string
        error?: string
      }>,
    definition: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }): Promise<LspLocation[]> =>
      ipcRenderer.invoke("lsp:definition", params) as Promise<LspLocation[]>,
    references: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }): Promise<LspLocation[]> =>
      ipcRenderer.invoke("lsp:references", params) as Promise<LspLocation[]>,
    hover: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }): Promise<LspHoverResult | null> =>
      ipcRenderer.invoke("lsp:hover", params) as Promise<LspHoverResult | null>,
    implementation: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }): Promise<LspLocation[]> =>
      ipcRenderer.invoke("lsp:implementation", params) as Promise<LspLocation[]>,
    documentSymbols: (params: { projectRoot: string; filePath: string }): Promise<LspSymbol[]> =>
      ipcRenderer.invoke("lsp:documentSymbols", params) as Promise<LspSymbol[]>,
    workspaceSymbol: (params: { projectRoot: string; query: string }): Promise<LspSymbol[]> =>
      ipcRenderer.invoke("lsp:workspaceSymbol", params) as Promise<LspSymbol[]>,
    diagnostics: (params: { projectRoot: string; filePath?: string }): Promise<LspDiagnostic[]> =>
      ipcRenderer.invoke("lsp:diagnostics", params) as Promise<LspDiagnostic[]>,
    prepareCallHierarchy: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }): Promise<LspCallHierarchyItem[]> =>
      ipcRenderer.invoke("lsp:prepareCallHierarchy", params) as Promise<LspCallHierarchyItem[]>,
    incomingCalls: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }): Promise<LspCallHierarchyIncomingCall[]> =>
      ipcRenderer.invoke("lsp:incomingCalls", params) as Promise<LspCallHierarchyIncomingCall[]>,
    outgoingCalls: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }): Promise<LspCallHierarchyOutgoingCall[]> =>
      ipcRenderer.invoke("lsp:outgoingCalls", params) as Promise<LspCallHierarchyOutgoingCall[]>,
    detectJavaProject: (dirPath: string): Promise<boolean> =>
      ipcRenderer.invoke("lsp:detectJavaProject", dirPath) as Promise<boolean>,
    onDiagnostics: (callback: (diagnostics: LspDiagnostic[]) => void): (() => void) => {
      const handler = (_: unknown, diagnostics: LspDiagnostic[]): void => {
        callback(diagnostics)
      }
      ipcRenderer.on("lsp:diagnostics", handler)
      return () => {
        ipcRenderer.removeListener("lsp:diagnostics", handler)
      }
    },
    onChanged: (callback: () => void): (() => void) => {
      const handler = (): void => {
        callback()
      }
      ipcRenderer.on("lsp:changed", handler)
      return () => {
        ipcRenderer.removeListener("lsp:changed", handler)
      }
    },
    onDownloadState: (callback: (state: LspDownloadState) => void): (() => void) => {
      const handler = (_: unknown, state: LspDownloadState): void => {
        callback(state)
      }
      ipcRenderer.on("lsp:download-state", handler)
      return () => {
        ipcRenderer.removeListener("lsp:download-state", handler)
      }
    }
  },
  terminal: {
    create: (opts: {
      workDir?: string
      args?: string[]
      cols?: number
      rows?: number
      claudeModelId?: string
      syncSkills?: boolean
      syncMemory?: boolean
      launchSource?: "select_dir" | "restart"
    }): Promise<string> => ipcRenderer.invoke("terminal:create", opts),
    write: (id: string, data: string): void => ipcRenderer.send("terminal:write", { id, data }),
    resize: (id: string, cols: number, rows: number): void =>
      ipcRenderer.send("terminal:resize", { id, cols, rows }),
    dispose: (id: string): Promise<void> => ipcRenderer.invoke("terminal:dispose", id),
    selectDir: (): Promise<string | null> => ipcRenderer.invoke("terminal:selectDir"),
    ack: (id: string, bytes: number): void => ipcRenderer.send("terminal:ack", { id, bytes }),
    onData: (id: string, callback: (data: string, bytes: number) => void): (() => void) => {
      const channel = `terminal:data:${id}`
      const handler = (_: unknown, data: string, bytes: number): void => {
        callback(data, bytes)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    onExit: (id: string, callback: (code: number | null) => void): (() => void) => {
      const channel = `terminal:exit:${id}`
      // code 为 null 时表示主进程因 host 通信故障/spawn 失败强制 tear-down，没有真实退出码
      const handler = (_: unknown, code: number | null): void => {
        callback(code)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    }
  },
  keepAwake: {
    get: (): Promise<boolean> => ipcRenderer.invoke("keepAwake:get"),
    set: (enabled: boolean): Promise<void> => ipcRenderer.invoke("keepAwake:set", enabled)
  },
  scheduledTasks: {
    list: (): Promise<ScheduledTask[]> => ipcRenderer.invoke("scheduledTasks:list"),
    create: (config: ScheduledTaskUpsert): Promise<{ id: string }> =>
      ipcRenderer.invoke("scheduledTasks:create", config),
    update: (config: ScheduledTaskUpsert & { id: string }): Promise<{ id: string }> =>
      ipcRenderer.invoke("scheduledTasks:update", config),
    delete: (id: string): Promise<void> => ipcRenderer.invoke("scheduledTasks:delete", id),
    setEnabled: (id: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("scheduledTasks:setEnabled", { id, enabled }),
    runNow: (id: string): Promise<void> => ipcRenderer.invoke("scheduledTasks:runNow", id),
    cancel: (id: string): Promise<void> => ipcRenderer.invoke("scheduledTasks:cancel", id),
    isRunning: (id: string): Promise<boolean> => ipcRenderer.invoke("scheduledTasks:isRunning", id),
    onChanged: (callback: () => void): (() => void) => {
      const handler = (): void => {
        callback()
      }
      ipcRenderer.on("scheduledTasks:changed", handler)
      return () => {
        ipcRenderer.removeListener("scheduledTasks:changed", handler)
      }
    },
    listenToStream: (
      threadId: string,
      callback: (event: { type: string; [key: string]: unknown }) => void
    ): (() => void) => {
      const channel = `scheduler:stream:${threadId}`
      for (const preview of takeBotWorkStreamPreview(threadId)) callback(preview)
      const handler = (_: unknown, data: { type: string; [key: string]: unknown }): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    listenToThreadActivity: (
      callback: (activity: {
        threadId: string
        type: string
        internalNotificationTurn?: boolean
      }) => void
    ): (() => void) => {
      const channel = "scheduler:thread-activity"
      const handler = (_: unknown, activity: Parameters<typeof callback>[0]): void => {
        callback(activity)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    }
  },
  memory: {
    listProjects: (request?: {
      workspacePath?: string | null
      requestScope?: string
      cursor?: string
      limit?: number
    }): Promise<{
      items: Array<{
        projectId: string
        displayName: string
        memoryDir: string
        gitRoot?: string
        fileCount: number
        totalSize: number
        indexSize: number
        isCurrent: boolean
      }>
      nextCursor?: string
      hasMore: boolean
      totalCount: number
      truncated: boolean
      truncatedReasons: string[]
      scanStats: { scannedEntries: number; scannedFiles: number; readBytes: number }
    }> => ipcRenderer.invoke("memory:listProjects", request),
    listFiles: (request?: {
      scope?: "global" | "project"
      workspacePath?: string | null
      projectId?: string | null
      requestScope?: string
      cursor?: string
      limit?: number
    }): Promise<{
      items: Array<{
        name: string
        size: number
        modifiedAt: string
        type: "user" | "feedback" | "project" | "reference" | null
        displayName: string | null
        description: string | null
        recallCount: number
      }>
      nextCursor?: string
      hasMore: boolean
      totalCount: number
      truncated: boolean
      truncatedReasons: string[]
      scanStats: { scannedEntries: number; scannedFiles: number; readBytes: number }
      stats: {
        fileCount: number
        totalSize: number
        indexSize: number
        enabled: boolean
        dreamEnabled: boolean
        dreamState: { lastRunAt: number; sessionsSinceLastRun: number }
        scope: "global" | "project"
        memoryDir: string
        projectId?: string
        gitRoot?: string
      }
    }> => ipcRenderer.invoke("memory:listFiles", request),
    readFile: (
      name: string,
      request?: {
        scope?: "global" | "project"
        workspacePath?: string | null
        projectId?: string | null
        requestScope?: string
      }
    ): Promise<{
      content: string
      bytesRead: number
      totalBytes: number
      truncated: boolean
      truncatedReason?: "response-bytes" | "file-size"
    }> => ipcRenderer.invoke("memory:readFile", name, request),
    cancelCatalog: (requestScope?: string): Promise<void> =>
      ipcRenderer.invoke("memory:cancelCatalog", requestScope),
    deleteFile: (
      name: string,
      request?: {
        scope?: "global" | "project"
        workspacePath?: string | null
        projectId?: string | null
      }
    ): Promise<void> => ipcRenderer.invoke("memory:deleteFile", name, request),
    getEnabled: (): Promise<boolean> => ipcRenderer.invoke("memory:getEnabled"),
    getProjectModeEnabled: (): Promise<boolean> =>
      ipcRenderer.invoke("memory:getProjectModeEnabled"),
    setEnabled: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("memory:setEnabled", enabled),
    getDreamEnabled: (): Promise<boolean> => ipcRenderer.invoke("memory:getDreamEnabled"),
    setDreamEnabled: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("memory:setDreamEnabled", enabled),
    getStats: (request?: {
      scope?: "global" | "project"
      workspacePath?: string | null
      projectId?: string | null
      requestScope?: string
    }): Promise<{
      fileCount: number
      totalSize: number
      indexSize: number
      enabled: boolean
      dreamEnabled: boolean
      dreamState: { lastRunAt: number; sessionsSinceLastRun: number }
      scope: "global" | "project"
      memoryDir: string
      projectId?: string
      gitRoot?: string
    }> => ipcRenderer.invoke("memory:getStats", request),
    consolidate: (request?: {
      scope?: "global" | "project"
      workspacePath?: string | null
      projectId?: string | null
    }): Promise<{
      archived: number
      merged: number
      created: number
      skipped: number
    }> => ipcRenderer.invoke("memory:consolidate", request),
    onChanged: (callback: () => void): (() => void) => {
      const handler = (): void => {
        callback()
      }
      ipcRenderer.on("memory:changed", handler)
      return () => {
        ipcRenderer.removeListener("memory:changed", handler)
      }
    }
  },
  taskMmd: {
    getSettings: (): Promise<TaskMmdSettings> =>
      ipcRenderer.invoke("taskMmd:getSettings") as Promise<TaskMmdSettings>,
    setSettings: (patch: Partial<TaskMmdSettings>): Promise<TaskMmdSettings> =>
      ipcRenderer.invoke("taskMmd:setSettings", patch) as Promise<TaskMmdSettings>,
    getSnapshot: (threadId: string): Promise<TaskMmdSnapshot> =>
      ipcRenderer.invoke("taskMmd:getSnapshot", threadId) as Promise<TaskMmdSnapshot>,
    clearThread: (threadId: string): Promise<void> =>
      ipcRenderer.invoke("taskMmd:clearThread", threadId) as Promise<void>,
    getDirectorySize: (threadId: string): Promise<number> =>
      ipcRenderer.invoke("taskMmd:getDirectorySize", threadId) as Promise<number>,
    getCompileModelInfo: (threadId: string): Promise<TaskMmdCompileModelInfo> =>
      ipcRenderer.invoke(
        "taskMmd:getCompileModelInfo",
        threadId
      ) as Promise<TaskMmdCompileModelInfo>,
    onChanged: (callback: (payload: { threadId?: string }) => void): (() => void) => {
      const handler = (_: unknown, payload: { threadId?: string }): void => {
        callback(payload ?? {})
      }
      ipcRenderer.on("taskMmd:changed", handler)
      return () => {
        ipcRenderer.removeListener("taskMmd:changed", handler)
      }
    }
  },
  taskCommitBinding: {
    onChanged: (callback) => {
      const handler = (_: unknown, threadId: string): void => callback(threadId)
      ipcRenderer.on("taskCommitBinding:changed", handler)
      return () => {
        ipcRenderer.removeListener("taskCommitBinding:changed", handler)
      }
    },
    read: (threadId) => ipcRenderer.invoke("taskCommitBinding:read", threadId),
    open: (threadId) => ipcRenderer.invoke("taskCommitBinding:open", threadId),
    choose: (token) => ipcRenderer.invoke("taskCommitBinding:choose", token),
    save: (token, card, roots) => ipcRenderer.invoke("taskCommitBinding:save", token, card, roots),
    revoke: (token) => ipcRenderer.invoke("taskCommitBinding:revoke", token),
    close: (token) => ipcRenderer.invoke("taskCommitBinding:close", token)
  } satisfies TaskCommitBindingApi,
  autoCommit: {
    getSettings: (): Promise<AgentAutoCommitSettings> =>
      ipcRenderer.invoke("autoCommit:getSettings") as Promise<AgentAutoCommitSettings>,
    saveSettings: (updates: Partial<AgentAutoCommitSettings>): Promise<AgentAutoCommitSettings> =>
      ipcRenderer.invoke("autoCommit:saveSettings", updates) as Promise<AgentAutoCommitSettings>,
    getWorkspaceCard: (workspacePath: string): Promise<AgentAutoCommitWorkspaceCard> =>
      ipcRenderer.invoke(
        "autoCommit:getWorkspaceCard",
        workspacePath
      ) as Promise<AgentAutoCommitWorkspaceCard>,
    saveWorkspaceCard: (
      workspacePath: string,
      cardNumber?: string
    ): Promise<AgentAutoCommitWorkspaceCard> =>
      ipcRenderer.invoke("autoCommit:saveWorkspaceCard", {
        workspacePath,
        cardNumber
      }) as Promise<AgentAutoCommitWorkspaceCard>
  },
  expertAgents: {
    list: (): Promise<ExpertAgentEntry[]> =>
      ipcRenderer.invoke("expertAgents:list") as Promise<ExpertAgentEntry[]>,
    setEnabled: (name: string, enabled: boolean): Promise<string[]> =>
      ipcRenderer.invoke("expertAgents:setEnabled", { name, enabled }) as Promise<string[]>
  },
  taskCards: {
    list: (query?: TaskCardsQuery): Promise<TaskCardsListResult> =>
      ipcRenderer.invoke("taskCards:list", query) as Promise<TaskCardsListResult>
  },
  browser: createBrowserApi(),
  heartbeat: {
    getConfig: (): Promise<HeartbeatConfig> =>
      ipcRenderer.invoke("heartbeat:getConfig") as Promise<HeartbeatConfig>,
    saveConfig: (updates: Partial<HeartbeatConfig>): Promise<void> =>
      ipcRenderer.invoke("heartbeat:saveConfig", updates) as Promise<void>,
    getContent: (): Promise<string> =>
      ipcRenderer.invoke("heartbeat:getContent") as Promise<string>,
    saveContent: (content: string): Promise<void> =>
      ipcRenderer.invoke("heartbeat:saveContent", content) as Promise<void>,
    runNow: (): Promise<void> => ipcRenderer.invoke("heartbeat:runNow") as Promise<void>,
    cancel: (): Promise<void> => ipcRenderer.invoke("heartbeat:cancel") as Promise<void>,
    isRunning: (): Promise<boolean> =>
      ipcRenderer.invoke("heartbeat:isRunning") as Promise<boolean>,
    resetConfig: (): Promise<HeartbeatConfig> =>
      ipcRenderer.invoke("heartbeat:resetConfig") as Promise<HeartbeatConfig>,
    onChanged: (callback: () => void): (() => void) => {
      const handler = (): void => {
        callback()
      }
      ipcRenderer.on("heartbeat:changed", handler)
      return () => {
        ipcRenderer.removeListener("heartbeat:changed", handler)
      }
    },
    listenToStream: (
      threadId: string,
      callback: (event: { type: string; [key: string]: unknown }) => void
    ): (() => void) => {
      const channel = `heartbeat:stream:${threadId}`
      const handler = (_: unknown, data: { type: string; [key: string]: unknown }): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    }
  },
  builtinRobot: {
    cancelThread: (threadId: string): Promise<boolean> =>
      ipcRenderer.invoke("builtinRobot:cancelThread", threadId),
    getStatus: (): Promise<BuiltinRobotStatus> =>
      ipcRenderer.invoke("builtinRobot:getStatus") as Promise<BuiltinRobotStatus>,
    getRemoteAccess: (): Promise<BuiltinRobotRemoteAccessOverview> =>
      ipcRenderer.invoke(
        "builtinRobot:getRemoteAccess"
      ) as Promise<BuiltinRobotRemoteAccessOverview>,
    setThreadRemoteAccess: (
      threadId: string | ConversationSubject,
      enabled: boolean
    ): Promise<BuiltinRobotRemoteAccessOverview> =>
      ipcRenderer.invoke("builtinRobot:setThreadRemoteAccess", {
        id: threadId,
        enabled
      }) as Promise<BuiltinRobotRemoteAccessOverview>,
    setFeatureRemoteAccess: (
      projectId: string,
      featureSlug: string,
      enabled: boolean
    ): Promise<BuiltinRobotRemoteAccessOverview> =>
      ipcRenderer.invoke("builtinRobot:setFeatureRemoteAccess", {
        projectId,
        featureSlug,
        enabled
      }) as Promise<BuiltinRobotRemoteAccessOverview>,
    listGrantableFeatures: (): Promise<BuiltinRobotGrantableFeature[]> =>
      ipcRenderer.invoke("builtinRobot:listGrantableFeatures") as Promise<
        BuiltinRobotGrantableFeature[]
      >,
    saveSettings: (updates: Partial<BuiltinRobotSettings>): Promise<BuiltinRobotStatus> =>
      ipcRenderer.invoke("builtinRobot:saveSettings", updates) as Promise<BuiltinRobotStatus>,
    reconnect: (): Promise<BuiltinRobotStatus> =>
      ipcRenderer.invoke("builtinRobot:reconnect") as Promise<BuiltinRobotStatus>,
    disconnect: (): Promise<BuiltinRobotStatus> =>
      ipcRenderer.invoke("builtinRobot:disconnect") as Promise<BuiltinRobotStatus>,
    cleanupLegacy: (): Promise<BuiltinRobotStatus> =>
      ipcRenderer.invoke("builtinRobot:cleanupLegacy", {
        confirmed: true
      }) as Promise<BuiltinRobotStatus>,
    onStatus: (callback: (status: BuiltinRobotStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: BuiltinRobotStatus): void => callback(status)
      ipcRenderer.on("builtinRobot:status", handler)
      return () => ipcRenderer.removeListener("builtinRobot:status", handler)
    }
  },
  skillEvolution: {
    // ── Phase 1: Intent banner ("Want to save as skill?") ──────────
    onIntentRequest: (
      callback: (req: {
        threadId?: string
        requestId: string
        summary: string
        toolCallCount: number
        turnCount: number
        mode: "mode_a_rule" | "mode_b_llm"
        recommendationReason?: string
        context: unknown
      }) => void
    ): (() => void) => {
      const handler = (
        _: unknown,
        req: {
          threadId?: string
          requestId: string
          summary: string
          toolCallCount: number
          turnCount: number
          mode: "mode_a_rule" | "mode_b_llm"
          recommendationReason?: string
          context: unknown
        }
      ): void => {
        callback(req)
      }
      ipcRenderer.on("skill:intentRequest", handler)
      return () => {
        ipcRenderer.removeListener("skill:intentRequest", handler)
      }
    },
    intentResponse: (requestId: string, accepted: boolean): Promise<boolean> =>
      ipcRenderer.invoke("skill:intentResponse", { requestId, accepted }) as Promise<boolean>,
    retryGeneration: (
      threadId: string,
      retryContext: { context: unknown; intentMode: string }
    ): Promise<void> =>
      ipcRenderer.invoke("skill:retryGeneration", {
        threadId,
        context: retryContext.context,
        intentMode: retryContext.intentMode
      }) as Promise<void>,

    // ── Phase 2: Full confirmation dialog ("Adopt / Reject") ───────
    onConfirmRequest: (
      callback: (req: {
        threadId?: string
        requestId: string
        source?: "proposal"
        skillId: string
        name: string
        description: string
        content: string
      }) => void
    ): (() => void) => {
      const handler = (
        _: unknown,
        req: {
          threadId?: string
          requestId: string
          source?: "proposal"
          skillId: string
          name: string
          description: string
          content: string
        }
      ): void => {
        callback(req)
      }
      ipcRenderer.on("skill:confirmRequest", handler)
      return () => {
        ipcRenderer.removeListener("skill:confirmRequest", handler)
      }
    },
    confirmResponse: (requestId: string, approved: boolean, content?: string): Promise<void> =>
      ipcRenderer.invoke("skill:confirmResponse", {
        requestId,
        approved,
        content
      }) as Promise<void>,
    onBtwRequestClosed: (callback: (request: BtwSkillRequestClosed) => void): (() => void) => {
      const handler = (_event: unknown, request: BtwSkillRequestClosed): void => callback(request)
      ipcRenderer.on("skill:btwRequestClosed", handler)
      return () => ipcRenderer.removeListener("skill:btwRequestClosed", handler)
    },

    // ── Streaming generation progress ──────────────────────────
    onGenerating: (
      callback: (event: {
        threadId?: string
        phase: "start" | "token" | "done" | "error" | "settled"
        text: string
      }) => void
    ): (() => void) => {
      const handler = (
        _: unknown,
        evt: {
          threadId?: string
          phase: "start" | "token" | "done" | "error" | "settled"
          text: string
        }
      ): void => {
        callback(evt)
      }
      ipcRenderer.on("skill:generating", handler)
      return () => {
        ipcRenderer.removeListener("skill:generating", handler)
      }
    }
  },
  plugins: {
    marketSourceAccess: (
      type: "skill" | "plugin",
      name: string,
      id?: string
    ): Promise<"owner" | "whitelist" | undefined> =>
      ipcRenderer.invoke("plugins:marketSourceAccess", { type, name, id }),
    list: (): Promise<PluginMetadata[]> =>
      ipcRenderer.invoke("plugins:list") as Promise<PluginMetadata[]>,
    install: (
      buffer: ArrayBuffer,
      fileName: string,
      origin?: "market" | "local",
      version?: string,
      marketplace?: PluginMetadata["marketplace"]
    ): Promise<{ success: boolean; pluginName?: string; error?: string }> =>
      ipcRenderer.invoke("plugins:install", {
        buffer,
        fileName,
        origin,
        version,
        marketplace
      }) as Promise<{
        success: boolean
        pluginName?: string
        error?: string
      }>,
    installFromDir: (): Promise<{ success: boolean; pluginName?: string; error?: string }> =>
      ipcRenderer.invoke("plugins:installFromDir") as Promise<{
        success: boolean
        pluginName?: string
        error?: string
      }>,
    exportForMarket: (
      id: string,
      options?: { version?: string | null }
    ): Promise<{ success: boolean; fileName?: string; buffer?: ArrayBuffer; error?: string }> =>
      ipcRenderer.invoke("plugins:exportForMarket", { id, version: options?.version }) as Promise<{
        success: boolean
        fileName?: string
        buffer?: ArrayBuffer
        error?: string
      }>,
    delete: (id: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke("plugins:delete", id) as Promise<{ success: boolean; error?: string }>,
    setEnabled: (id: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("plugins:setEnabled", { id, enabled }) as Promise<void>,
    setOriginsBatch: (
      updates: Array<{ id: string; origin: "market" | "local" }>
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke("plugins:setOriginsBatch", { updates }) as Promise<{
        success: boolean
        error?: string
      }>,
    getDetail: (id: string): Promise<PluginDetail> =>
      ipcRenderer.invoke("plugins:getDetail", id) as Promise<PluginDetail>,
    inspectZip: (buffer: ArrayBuffer): Promise<PluginDetail> =>
      ipcRenderer.invoke("plugins:inspectZip", { buffer }) as Promise<PluginDetail>,
    listHooks: (): Promise<PluginHookMetadata[]> =>
      ipcRenderer.invoke("plugins:listHooks") as Promise<PluginHookMetadata[]>,
    setHookEnabled: (
      pluginId: string,
      hookId: string,
      enabled: boolean
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke("plugins:setHookEnabled", {
        pluginId,
        hookId,
        enabled
      }) as Promise<{ success: boolean; error?: string }>,
    listFiles: (
      pluginId: string
    ): Promise<{
      success: boolean
      files?: Array<{ path: string; relativePath: string; editable: boolean }>
      root?: string
      pluginEditable?: boolean
      error?: string
    }> =>
      ipcRenderer.invoke("plugins:listFiles", pluginId) as Promise<{
        success: boolean
        files?: Array<{ path: string; relativePath: string; editable: boolean }>
        root?: string
        pluginEditable?: boolean
        error?: string
      }>,
    readFile: (
      pluginId: string,
      filePath: string
    ): Promise<{ success: boolean; content?: string; editable?: boolean; error?: string }> =>
      ipcRenderer.invoke("plugins:read", { pluginId, filePath }) as Promise<{
        success: boolean
        content?: string
        editable?: boolean
        error?: string
      }>,
    writeFile: (
      pluginId: string,
      filePath: string,
      content: string
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke("plugins:write", { pluginId, filePath, content }) as Promise<{
        success: boolean
        error?: string
      }>
  },
  designCanvasPlugins: {
    list: () => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.list) as Promise<CanvasPluginRecord[]>,
    get: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.get, id) as Promise<CanvasPluginRecord | null>,
    inspectZip: (buffer: ArrayBuffer) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.inspectZip, buffer) as Promise<unknown>,
    pickZip: () => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.pickZip) as Promise<{ canceled: boolean; fileName?: string; inspection?: unknown; buffer?: ArrayBuffer }>,
    installZip: (buffer: ArrayBuffer, options: { allowDowngrade?: boolean; grantedPermissions?: CanvasPluginPermission[] } = {}) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.installZip, { buffer, ...options }) as Promise<CanvasPluginRecord>,
    pickDevDir: () => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.pickDevDir) as Promise<{ canceled: boolean; rootDir?: string }>,
    linkDev: (rootDir: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.linkDev, rootDir) as Promise<CanvasPluginRecord>,
    unlinkDev: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.unlinkDev, id) as Promise<CanvasPluginRecord | null>,
    setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.setEnabled, { id, enabled }) as Promise<CanvasPluginRecord>,
    start: (id: string, context?: { sessionId?: string; editorEpoch?: string; incarnation?: number }) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.start, { id, ...context }) as Promise<CanvasPluginRecord>,
    stop: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.stop, id) as Promise<CanvasPluginRecord | null>,
    restart: (id: string, context?: { sessionId?: string; editorEpoch?: string; incarnation?: number }) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.restart, { id, ...context }) as Promise<CanvasPluginRecord>,
    permissions: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.permissions, id) as Promise<CanvasPluginPermission[]>,
    grantPermission: (id: string, permission: CanvasPluginPermission) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.grantPermission, { id, permission }) as Promise<CanvasPluginRecord>,
    revokePermission: (id: string, permission: CanvasPluginPermission) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.revokePermission, { id, permission }) as Promise<CanvasPluginRecord>,
    setNetworkDomains: (id: string, domains: string[]) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.domains, { id, domains }) as Promise<CanvasPluginRecord>,
    networkFetch: (id: string, request: { url: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array }) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.networkFetch, { id, request }),
    rollback: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.rollback, id) as Promise<CanvasPluginRecord>,
    logs: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.logs, id) as Promise<string[]>,
    uninstall: (id: string, clearStorage = false) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.uninstall, { id, clearStorage }) as Promise<CanvasPluginRecord>,
    storageGet: (id: string, key: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageGet, { id, key }) as Promise<string | null>,
    storageSet: (id: string, key: string, value: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageSet, { id, key, value }) as Promise<void>,
    storageDelete: (id: string, key: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageDelete, { id, key }) as Promise<void>,
    storageClear: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageClear, id) as Promise<void>,
    storageKeys: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.storageKeys, id) as Promise<string[]>,
    openView: (id: string, options: { bounds?: Electron.Rectangle; html?: string; width?: number; height?: number; visible?: boolean } = {}) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.openView, { id, ...options }) as Promise<{ ok: boolean }>,
    closeView: (id: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.closeView, id) as Promise<{ ok: boolean }>,
    setModalVisibility: (visible: boolean) => ipcRenderer.send(CANVAS_PLUGIN_IPC_CHANNELS.modalVisibility, visible),
    registerSurfaceHost: (registered = true, hostId?: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.registerSurfaceHost, registered, hostId) as Promise<{ ok: boolean }>,
    listViews: () => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.listViews) as Promise<CanvasPluginViewState[]>,
    setSurfaceBounds: (pluginId: string, bounds: Electron.Rectangle, hostId?: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.setSurfaceBounds, { id: pluginId, bounds, hostId }) as Promise<{ ok: boolean }>,
    setSurfaceVisibility: (visible: boolean, hostId?: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.setSurfaceVisibility, visible, hostId) as Promise<{ ok: boolean }>,
    setViewVisibility: (pluginId: string, visible: boolean) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.setViewVisibility, { id: pluginId, visible }) as Promise<{ ok: boolean }>,
    disposeForCanvas: (hostId?: string) => ipcRenderer.invoke(CANVAS_PLUGIN_IPC_CHANNELS.disposeForCanvas, hostId) as Promise<{ ok: boolean }>,
    onViewState: (callback: (event: CanvasPluginViewState) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: CanvasPluginViewState) => callback(payload)
      ipcRenderer.on(CANVAS_PLUGIN_IPC_CHANNELS.viewState, handler)
      return () => ipcRenderer.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.viewState, handler)
    },
    onState: (callback: (event: CanvasPluginStateEvent) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: CanvasPluginStateEvent) => callback(payload)
      ipcRenderer.on(CANVAS_PLUGIN_IPC_CHANNELS.state, handler)
      return () => ipcRenderer.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.state, handler)
    },
    onCrash: (callback: (event: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload)
      ipcRenderer.on(CANVAS_PLUGIN_IPC_CHANNELS.crash, handler)
      return () => ipcRenderer.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.crash, handler)
    },
    onOpenManager: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on(CANVAS_PLUGIN_IPC_CHANNELS.openManager, handler)
      return () => ipcRenderer.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.openManager, handler)
    }
  },
  sandbox: {
    getMode: (): Promise<"none" | "unelevated" | "readonly" | "elevated"> =>
      ipcRenderer.invoke("sandbox:getMode") as Promise<
        "none" | "unelevated" | "readonly" | "elevated"
      >,
    setMode: (mode: "none" | "unelevated" | "readonly" | "elevated"): Promise<void> =>
      ipcRenderer.invoke("sandbox:setMode", mode) as Promise<void>,
    checkElevatedSetup: (): Promise<{ setupComplete: boolean }> =>
      ipcRenderer.invoke("sandbox:checkElevatedSetup") as Promise<{ setupComplete: boolean }>,
    runElevatedSetup: (workspacePaths?: string[]): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke("sandbox:runElevatedSetup", workspacePaths) as Promise<{
        success: boolean
        error?: string
      }>,
    getYoloMode: (): Promise<boolean> =>
      ipcRenderer.invoke("sandbox:getYoloMode") as Promise<boolean>,
    setYoloMode: (yolo: boolean): Promise<void> =>
      ipcRenderer.invoke("sandbox:setYoloMode", yolo) as Promise<void>,
    getFailureFuseWarning: (): Promise<boolean> =>
      ipcRenderer.invoke("sandbox:getFailureFuseWarning") as Promise<boolean>,
    setFailureFuseWarning: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("sandbox:setFailureFuseWarning", enabled) as Promise<void>,
    getFailureFuseModelFeedback: (): Promise<boolean> =>
      ipcRenderer.invoke("sandbox:getFailureFuseModelFeedback") as Promise<boolean>,
    setFailureFuseModelFeedback: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("sandbox:setFailureFuseModelFeedback", enabled) as Promise<void>,
    getFailureFuseDebug: (): Promise<boolean> =>
      ipcRenderer.invoke("sandbox:getFailureFuseDebug") as Promise<boolean>,
    setFailureFuseDebug: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("sandbox:setFailureFuseDebug", enabled) as Promise<void>,
    getPendingApprovals: (threadId: string): Promise<unknown[]> =>
      ipcRenderer.invoke("sandbox:getPendingApprovals", threadId) as Promise<unknown[]>,
    // NUX (first-run sandbox setup)
    isNuxNeeded: (): Promise<boolean> =>
      ipcRenderer.invoke("sandbox:isNuxNeeded") as Promise<boolean>,
    completeNux: (mode: "elevated" | "unelevated" | "none"): Promise<void> =>
      ipcRenderer.invoke("sandbox:completeNux", mode) as Promise<void>,
    // Approval rules management
    getApprovalRules: (): Promise<Array<{ pattern: string; decision: string }>> =>
      ipcRenderer.invoke("sandbox:getApprovalRules") as Promise<
        Array<{ pattern: string; decision: string }>
      >,
    deleteApprovalRule: (pattern: string): Promise<void> =>
      ipcRenderer.invoke("sandbox:deleteApprovalRule", pattern) as Promise<void>,
    // Approval decision from renderer → main
    sendApprovalDecision: (decision: {
      requestId: string
      type: "approve" | "approve_session" | "approve_permanent" | "reject" | "error"
      tool_call_id: string
      savedToolName?: string
      savedToolDescription?: string
      commitResult?: { success: boolean; commitMessage?: string; error?: string }
      pushResult?: { success: boolean; error?: string }
    }): void => {
      ipcRenderer.send("sandbox:approvalDecision", decision)
    },
    // Listen for approval requests from main → renderer
    onApprovalRequest: (threadId: string, callback: (request: unknown) => void): (() => void) => {
      const channel = `approval:request:${threadId}`
      const handler = (_: unknown, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    // Listen for approval decisions completed outside the desktop renderer (for example via IM).
    onApprovalResolved: (
      threadId: string,
      callback: (data: { requestId: string; decision: "approve" | "reject" }) => void
    ): (() => void) => {
      const channel = `approval:resolved:${threadId}`
      const handler = (
        _: unknown,
        data: { requestId: string; decision: "approve" | "reject" }
      ): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    // Listen for approval timeout notifications from main → renderer
    onApprovalTimeout: (
      threadId: string,
      callback: (data: { requestId: string }) => void
    ): (() => void) => {
      const channel = `approval:timeout:${threadId}`
      const handler = (_: unknown, data: { requestId: string }): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    // Listen for approval cancel notifications from main → renderer
    onApprovalCancel: (
      threadId: string,
      callback: (data: { requestId: string; reason?: string }) => void
    ): (() => void) => {
      const channel = `approval:cancel:${threadId}`
      const handler = (_: unknown, data: { requestId: string; reason?: string }): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    onChanged: (callback: () => void): (() => void) => {
      const handler = (): void => {
        callback()
      }
      ipcRenderer.on("sandbox:changed", handler)
      return () => {
        ipcRenderer.removeListener("sandbox:changed", handler)
      }
    }
  },
  userInput: {
    sendResponse: (response: UserInputResponse): Promise<boolean> =>
      ipcRenderer.invoke("userInput:response", response),
    submitResponse: (response: UserInputResponse): Promise<{ accepted: boolean; code?: string }> =>
      ipcRenderer.invoke("userInput:submit", response) as Promise<{ accepted: boolean; code?: string }>,
    rebindDesignRequest: (requestId: string, sessionId: string, runId: string): Promise<UserInputRequest | null> =>
      ipcRenderer.invoke("userInput:rebindDesignRequest", { requestId, sessionId, runId }) as Promise<UserInputRequest | null>,
    getPending: (threadId: string): Promise<UserInputRequest | null> =>
      ipcRenderer.invoke("userInput:getPending", threadId) as Promise<UserInputRequest | null>,
    onRequest: (threadId: string, callback: (request: UserInputRequest) => void): (() => void) => {
      const channel = `userInput:request:${threadId}`
      const handler = (_: unknown, request: UserInputRequest): void => {
        ipcRenderer.send("userInput:ack", {
          requestId: request.requestId,
          threadId: request.threadId
        })
        callback(request)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
    onCancel: (
      threadId: string,
      callback: (data: { requestId: string; reason?: string }) => void
    ): (() => void) => {
      const channel = `userInput:cancel:${threadId}`
      const handler = (_: unknown, data: { requestId: string; reason?: string }): void => {
        callback(data)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    }
  },
  optimizer: {
    /** Run the offline optimization loop — returns candidates for review */
    run: (opts?: {
      threadId?: string
      traceLimit?: number
      mode?: "auto" | "selected"
      traceIds?: string[]
    }): Promise<{
      startedAt: string
      endedAt: string
      tracesAnalyzed: number
      candidates: Array<{
        candidateId: string
        action: "create" | "patch"
        skillId: string
        name: string
        description: string
        proposedContent: string
        rationale: string
        sourceTraceIds: string[]
        generatedAt: string
        status: "pending" | "approved" | "rejected"
      }>
      summary: string
    }> =>
      ipcRenderer.invoke("optimizer:run", opts) as Promise<{
        startedAt: string
        endedAt: string
        tracesAnalyzed: number
        candidates: Array<{
          candidateId: string
          action: "create" | "patch"
          skillId: string
          name: string
          description: string
          proposedContent: string
          rationale: string
          sourceTraceIds: string[]
          generatedAt: string
          status: "pending" | "approved" | "rejected"
        }>
        summary: string
      }>,
    /** Listen to selected-trace optimizer progress (serial task updates). */
    onRunProgress: (
      cb: (payload: {
        runId: string
        traceId: string
        index: number
        total: number
        status: "pending" | "running" | "completed" | "failed"
        message?: string
        candidateCount?: number
      }) => void
    ): (() => void) => {
      const handler = (_: unknown, payload: unknown) =>
        cb(
          payload as {
            runId: string
            traceId: string
            index: number
            total: number
            status: "pending" | "running" | "completed" | "failed"
            message?: string
            candidateCount?: number
          }
        )
      ipcRenderer.on("optimizer:runProgress", handler)
      return () => ipcRenderer.removeListener("optimizer:runProgress", handler)
    },
    /** Listen to optimizer LLM stream start (resets buffer). */
    onStreamStart: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on("optimizer:streamStart", handler)
      return () => ipcRenderer.removeListener("optimizer:streamStart", handler)
    },
    /** Listen to optimizer LLM stream chunks. */
    onStreamChunk: (cb: (payload: { chunk: string }) => void): (() => void) => {
      const handler = (_: unknown, payload: unknown) => cb(payload as { chunk: string })
      ipcRenderer.on("optimizer:streamChunk", handler)
      return () => ipcRenderer.removeListener("optimizer:streamChunk", handler)
    },
    /** Listen to optimizer LLM stream end. */
    onStreamEnd: (cb: (payload: { success: boolean; error?: string }) => void): (() => void) => {
      const handler = (_: unknown, payload: unknown) =>
        cb(payload as { success: boolean; error?: string })
      ipcRenderer.on("optimizer:streamEnd", handler)
      return () => ipcRenderer.removeListener("optimizer:streamEnd", handler)
    },
    /** Get current in-memory candidates */
    getCandidates: (): Promise<
      Array<{
        candidateId: string
        action: "create" | "patch"
        skillId: string
        name: string
        description: string
        proposedContent: string
        rationale: string
        sourceTraceIds: string[]
        generatedAt: string
        status: "pending" | "approved" | "rejected"
      }>
    > =>
      ipcRenderer.invoke("optimizer:candidates") as Promise<
        Array<{
          candidateId: string
          action: "create" | "patch"
          skillId: string
          name: string
          description: string
          proposedContent: string
          rationale: string
          sourceTraceIds: string[]
          generatedAt: string
          status: "pending" | "approved" | "rejected"
        }>
      >,
    /** Approve a candidate — writes the skill to disk */
    approve: (
      candidateId: string,
      proposedContent?: string
    ): Promise<{ success: boolean; skillId?: string; error?: string }> =>
      ipcRenderer.invoke("optimizer:approve", { candidateId, proposedContent }) as Promise<{
        success: boolean
        skillId?: string
        error?: string
      }>,
    /** Reject a candidate */
    reject: (candidateId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke("optimizer:reject", { candidateId }) as Promise<{ success: boolean }>,
    /** Clear all candidates */
    clear: (): Promise<void> => ipcRenderer.invoke("optimizer:clear") as Promise<void>,
    /** List recent traces (metadata only) */
    getTraces: (opts?: {
      threadId?: string
      limit?: number
    }): Promise<
      Array<{
        traceId: string
        threadId: string
        observabilitySchemaVersion?: number
        traceKind?: string
        executionMode?: string
        rootTraceId?: string
        rootThreadId?: string
        parentTraceId?: string
        parentThreadId?: string
        parentSpanId?: string
        linkType?: string
        subagentKind?: string
        subagentRunId?: string
        subagentThreadId?: string
        handoffAction?: string
        handoffSourceAgent?: string
        handoffTargetAgent?: string
        coordinatorWorkerId?: string
        coordinatorWorkerTurn?: number
        coordinatorWorkerRole?: string
        coordinatorWorkerWorkload?: string
        workflowRunId?: string
        workflowAgentIndex?: number
        workflowPhase?: string
        workflowAgentLabel?: string
        startedAt: string
        durationMs: number
        userMessage: string
        totalToolCalls: number
        totalInputTokens: number
        totalOutputTokens: number
        totalTokens: number
        outcome: string
        usedSkills: string[]
        evolvedSkills: string[]
        triggerSource?: string
      }>
    > =>
      ipcRenderer.invoke("optimizer:traces", opts) as Promise<
        Array<{
          traceId: string
          threadId: string
          observabilitySchemaVersion?: number
          traceKind?: string
          executionMode?: string
          rootTraceId?: string
          rootThreadId?: string
          parentTraceId?: string
          parentThreadId?: string
          parentSpanId?: string
          linkType?: string
          subagentKind?: string
          subagentRunId?: string
          subagentThreadId?: string
          handoffAction?: string
          handoffSourceAgent?: string
          handoffTargetAgent?: string
          coordinatorWorkerId?: string
          coordinatorWorkerTurn?: number
          coordinatorWorkerRole?: string
          coordinatorWorkerWorkload?: string
          workflowRunId?: string
          workflowAgentIndex?: number
          workflowPhase?: string
          workflowAgentLabel?: string
          startedAt: string
          durationMs: number
          userMessage: string
          totalToolCalls: number
          totalInputTokens: number
          totalOutputTokens: number
          totalTokens: number
          outcome: string
          usedSkills: string[]
          evolvedSkills: string[]
          triggerSource?: string
        }>
      >,
    /** Listen for auto-triggered skill evolution (main process fires this after threshold) */
    onAutoTriggered: (
      cb: (payload: { threadId: string; toolCallCount: number }) => void
    ): (() => void) => {
      const handler = (_: unknown, payload: unknown) =>
        cb(payload as { threadId: string; toolCallCount: number })
      ipcRenderer.on("optimizer:autoTriggered", handler)
      return () => ipcRenderer.removeListener("optimizer:autoTriggered", handler)
    },
    /** Get full trace detail (steps + tool calls) by traceId */
    getTraceDetail: (
      traceId: string
    ): Promise<{
      traceId: string
      threadId: string
      observabilitySchemaVersion?: number
      traceKind?: string
      executionMode?: string
      rootTraceId?: string
      rootThreadId?: string
      parentTraceId?: string
      parentThreadId?: string
      parentSpanId?: string
      linkType?: string
      subagentKind?: string
      subagentRunId?: string
      subagentThreadId?: string
      handoffAction?: string
      handoffSourceAgent?: string
      handoffTargetAgent?: string
      coordinatorWorkerId?: string
      coordinatorWorkerTurn?: number
      coordinatorWorkerRole?: string
      coordinatorWorkerWorkload?: string
      workflowRunId?: string
      workflowAgentIndex?: number
      workflowPhase?: string
      workflowAgentLabel?: string
      startedAt: string
      endedAt: string
      durationMs: number
      userMessage: string
      modelId: string
      totalToolCalls: number
      outcome: string
      errorMessage?: string
      usedSkills: string[]
      evolvedSkills: string[]
      triggerSource?: string
      nodes?: Array<{
        id: string
        type: "trace" | "llm" | "tool" | "tool_result" | "message" | "error" | "cancel"
        parentId: string | null
        name?: string
        status?: "running" | "success" | "error" | "cancelled" | "unknown"
        startedAt: string
        endedAt?: string
        input?: unknown
        output?: unknown
        metadata?: Record<string, unknown>
      }>
      modelCalls?: Array<{
        messageId?: string
        startedAt: string
        inputMessages: Array<{
          role: "system" | "user" | "assistant" | "tool" | "unknown"
          content: string
          name?: string
          toolCallId?: string
        }>
        outputMessage: {
          role: "system" | "user" | "assistant" | "tool" | "unknown"
          content: string
          name?: string
          toolCallId?: string
        }
        toolCalls: Array<{
          name: string
          args: Record<string, unknown>
          result?: string
          durationMs?: number
        }>
        tokenUsage?: {
          inputTokens?: number
          outputTokens?: number
          totalTokens?: number
          cacheReadTokens?: number
          cacheCreationTokens?: number
        }
      }>
      steps: Array<{
        index: number
        startedAt: string
        assistantText: string
        toolCalls: Array<{
          name: string
          args: Record<string, unknown>
          result?: string
          durationMs?: number
        }>
      }>
    } | null> =>
      ipcRenderer.invoke("optimizer:traceDetail", { traceId }) as Promise<{
        traceId: string
        threadId: string
        observabilitySchemaVersion?: number
        traceKind?: string
        executionMode?: string
        rootTraceId?: string
        rootThreadId?: string
        parentTraceId?: string
        parentThreadId?: string
        parentSpanId?: string
        linkType?: string
        subagentKind?: string
        subagentRunId?: string
        subagentThreadId?: string
        handoffAction?: string
        handoffSourceAgent?: string
        handoffTargetAgent?: string
        coordinatorWorkerId?: string
        coordinatorWorkerTurn?: number
        coordinatorWorkerRole?: string
        coordinatorWorkerWorkload?: string
        workflowRunId?: string
        workflowAgentIndex?: number
        workflowPhase?: string
        workflowAgentLabel?: string
        startedAt: string
        endedAt: string
        durationMs: number
        userMessage: string
        modelId: string
        totalToolCalls: number
        outcome: string
        errorMessage?: string
        usedSkills: string[]
        evolvedSkills: string[]
        triggerSource?: string
        nodes?: Array<{
          id: string
          type: "trace" | "llm" | "tool" | "tool_result" | "message" | "error" | "cancel"
          parentId: string | null
          name?: string
          status?: "running" | "success" | "error" | "cancelled" | "unknown"
          startedAt: string
          endedAt?: string
          input?: unknown
          output?: unknown
          metadata?: Record<string, unknown>
        }>
        modelCalls?: Array<{
          messageId?: string
          startedAt: string
          inputMessages: Array<{
            role: "system" | "user" | "assistant" | "tool" | "unknown"
            content: string
            name?: string
            toolCallId?: string
          }>
          outputMessage: {
            role: "system" | "user" | "assistant" | "tool" | "unknown"
            content: string
            name?: string
            toolCallId?: string
          }
          toolCalls: Array<{
            name: string
            args: Record<string, unknown>
            result?: string
            durationMs?: number
          }>
          tokenUsage?: {
            inputTokens?: number
            outputTokens?: number
            totalTokens?: number
            cacheReadTokens?: number
            cacheCreationTokens?: number
          }
        }>
        steps: Array<{
          index: number
          startedAt: string
          assistantText: string
          toolCalls: Array<{
            name: string
            args: Record<string, unknown>
            result?: string
            durationMs?: number
          }>
        }>
      } | null>,
    deleteTraces: (
      traceIds: string[]
    ): Promise<{
      deletedIds: string[]
      failed: Array<{ traceId: string; error: string }>
    }> =>
      ipcRenderer.invoke("optimizer:deleteTraces", { traceIds }) as Promise<{
        deletedIds: string[]
        failed: Array<{ traceId: string; error: string }>
      }>,
    getOnlineSkillEvolutionEnabled: (): Promise<boolean> =>
      ipcRenderer.invoke("optimizer:getOnlineSkillEvolutionEnabled") as Promise<boolean>,
    setOnlineSkillEvolutionEnabled: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("optimizer:setOnlineSkillEvolutionEnabled", enabled) as Promise<void>,
    getAutoPropose: (): Promise<boolean> =>
      ipcRenderer.invoke("optimizer:getAutoPropose") as Promise<boolean>,
    setAutoPropose: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("optimizer:setAutoPropose", enabled) as Promise<void>,
    getThreshold: (): Promise<number> =>
      ipcRenderer.invoke("optimizer:getThreshold") as Promise<number>,
    setThreshold: (value: number): Promise<void> =>
      ipcRenderer.invoke("optimizer:setThreshold", value) as Promise<void>,
    getTurnThreshold: (): Promise<number> =>
      ipcRenderer.invoke("optimizer:getTurnThreshold") as Promise<number>,
    setTurnThreshold: (value: number): Promise<void> =>
      ipcRenderer.invoke("optimizer:setTurnThreshold", value) as Promise<void>
  },
  hooks: {
    catalog: {
      read: (input: HookCatalogPageInput): Promise<HookCatalogPage> =>
        ipcRenderer.invoke("hooks:catalog:read", input) as Promise<HookCatalogPage>,
      cancel: (requestScope: string): Promise<void> =>
        ipcRenderer.invoke("hooks:catalog:cancel", requestScope) as Promise<void>
    },
    list: (): Promise<HookConfig[]> => ipcRenderer.invoke("hooks:list"),
    skills: {
      list: (): Promise<SkillHookMetadata[]> => ipcRenderer.invoke("hooks:skills:list")
    },
    onChanged: (callback: (data: { reason?: string; at: string }) => void): (() => void) => {
      const handler = (_: unknown, data: { reason?: string; at: string }): void => {
        callback(data)
      }
      ipcRenderer.on("hooks:changed", handler)
      return () => {
        ipcRenderer.removeListener("hooks:changed", handler)
      }
    },
    create: (config: HookUpsert): Promise<{ id: string }> =>
      ipcRenderer.invoke("hooks:create", config),
    update: (config: HookUpsert & { id: string }): Promise<{ id: string }> =>
      ipcRenderer.invoke("hooks:update", config),
    delete: (id: string): Promise<void> => ipcRenderer.invoke("hooks:delete", id),
    setEnabled: (id: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("hooks:setEnabled", { id, enabled }),
    workspace: {
      list: (workspacePath: string): Promise<HookConfig[]> =>
        ipcRenderer.invoke("hooks:workspace:list", workspacePath),
      untrusted: (
        workspacePath: string
      ): Promise<{ fileName: string; filePath: string; event: string; command: string }[]> =>
        ipcRenderer.invoke("hooks:workspace:untrusted", workspacePath),
      trustAll: (workspacePath: string): Promise<void> =>
        ipcRenderer.invoke("hooks:workspace:trustAll", workspacePath),
      trustFile: (workspacePath: string, fileName: string, filePath: string): Promise<void> =>
        ipcRenderer.invoke("hooks:workspace:trustFile", { workspacePath, fileName, filePath }),
      // PR-11 — fire Setup(maintenance) for the current workspace.
      runSetupMaintenance: (workspacePath: string): Promise<void> =>
        ipcRenderer.invoke("hooks:setup:maintenance", workspacePath),
      onChanged: (
        callback: (data: { threadId: string; workspacePath: string }) => void
      ): (() => void) => {
        const handler = (_: unknown, data: { threadId: string; workspacePath: string }): void => {
          callback(data)
        }
        ipcRenderer.on("hooks:workspace:changed", handler)
        return () => {
          ipcRenderer.removeListener("hooks:workspace:changed", handler)
        }
      }
    },
    logging: {
      get: (): Promise<HookLoggingConfig> => ipcRenderer.invoke("hooks:logging:get"),
      save: (updates: Partial<HookLoggingConfig>): Promise<HookLoggingConfig> =>
        ipcRenderer.invoke("hooks:logging:save", updates),
      getLogDir: (): Promise<string> => ipcRenderer.invoke("hooks:logging:getLogDir"),
      openLogDir: (): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke("hooks:logging:openLogDir"),
      onChanged: (callback: (config: HookLoggingConfig) => void): (() => void) => {
        const handler = (
          _: unknown,
          data: { config: HookLoggingConfig; at: string } | HookLoggingConfig
        ): void => {
          callback("config" in data ? data.config : data)
        }
        ipcRenderer.on("hooks:logging:changed", handler)
        return () => {
          ipcRenderer.removeListener("hooks:logging:changed", handler)
        }
      }
    }
  },
  codeExecTools: {
    list: (): Promise<ManagedSavedCodeExecTool[]> => ipcRenderer.invoke("codeExecTools:list"),
    getSettings: (): Promise<{ codeExecEnabled: boolean }> =>
      ipcRenderer.invoke("codeExecTools:getSettings"),
    setCodeExecEnabled: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("codeExecTools:setCodeExecEnabled", enabled),
    setEnabled: (id: string, enabled: boolean): Promise<ManagedSavedCodeExecTool> =>
      ipcRenderer.invoke("codeExecTools:setEnabled", { id, enabled }),
    setLastPreviewParams: (
      id: string,
      params: Record<string, unknown>
    ): Promise<ManagedSavedCodeExecTool> =>
      ipcRenderer.invoke("codeExecTools:setLastPreviewParams", { id, params }),
    rewrite: (payload: SavedCodeExecRewritePayload): Promise<SavedCodeExecRewriteResult> =>
      ipcRenderer.invoke("codeExecTools:rewrite", payload),
    update: (payload: SavedCodeExecToolUpdatePayload): Promise<ManagedSavedCodeExecTool> =>
      ipcRenderer.invoke("codeExecTools:update", payload),
    delete: (id: string): Promise<void> => ipcRenderer.invoke("codeExecTools:delete", id),
    runPreview: (payload: SavedCodeExecPreviewPayload): Promise<SavedCodeExecPreviewResult> =>
      ipcRenderer.invoke("codeExecTools:runPreview", payload)
  },
  routing: {
    getMode: (): Promise<"auto" | "pinned"> => ipcRenderer.invoke("routing:getMode"),
    setMode: (mode: "auto" | "pinned"): Promise<void> => ipcRenderer.invoke("routing:setMode", mode)
  },
  featureGates: {
    isEnabled: (
      name: FeatureGateKey,
      options?: FeatureGateCheckOptions
    ): Promise<FeatureGateCheckResult> =>
      ipcRenderer.invoke("featureGates:isEnabled", name, options)
  },
  dashboard: {
    productModeOperations: (
      range: { from: string; to: string },
      opts?: { upperOrgLv1?: string[] }
    ): Promise<{
      success: boolean
      data?: import("../shared/product-mode-operations").ProductOperationsData
      error?: string
    }> => ipcRenderer.invoke("dashboard:productModeOperations", range, opts),
    designModeOperations: (
      range: { from: string; to: string },
      opts?: { upperOrgLv1?: string[] }
    ): Promise<{
      success: boolean
      data?: import("../shared/design-mode-operations").DesignOperationsData
      error?: string
    }> => ipcRenderer.invoke("dashboard:designModeOperations", range, opts),
    projectReportWorkspace: (): ReturnType<ProjectReportApi["projectReportWorkspace"]> =>
      ipcRenderer.invoke("dashboard:projectReportWorkspace"),
    projectReportRead: (
      input: Parameters<ProjectReportApi["projectReportRead"]>[0]
    ): ReturnType<ProjectReportApi["projectReportRead"]> =>
      ipcRenderer.invoke("dashboard:projectReportRead", input),
    projectReportGenerate: (
      input: Parameters<ProjectReportApi["projectReportGenerate"]>[0],
      onEvent?: ProjectAgentRunListener
    ): ReturnType<ProjectReportApi["projectReportGenerate"]> =>
      invokeProjectAgent("dashboard:projectReportGenerate", input, onEvent),
    projectReportSaveTemplate: (
      input: Parameters<ProjectReportApi["projectReportSaveTemplate"]>[0]
    ): ReturnType<ProjectReportApi["projectReportSaveTemplate"]> =>
      ipcRenderer.invoke("dashboard:projectReportSaveTemplate", input),
    projectReportDeleteTemplate: (
      input: Parameters<ProjectReportApi["projectReportDeleteTemplate"]>[0]
    ): ReturnType<ProjectReportApi["projectReportDeleteTemplate"]> =>
      ipcRenderer.invoke("dashboard:projectReportDeleteTemplate", input),
    projectReportDelete: (
      input: Parameters<ProjectReportApi["projectReportDelete"]>[0]
    ): ReturnType<ProjectReportApi["projectReportDelete"]> =>
      ipcRenderer.invoke("dashboard:projectReportDelete", input),
    projectReportExport: (
      input: Parameters<ProjectReportApi["projectReportExport"]>[0]
    ): ReturnType<ProjectReportApi["projectReportExport"]> =>
      ipcRenderer.invoke("dashboard:projectReportExport", input),
    cancelRequests: (families?: string[]): Promise<{ cancelled: number }> =>
      ipcRenderer.invoke("dashboard:cancelRequests", families),
    isAllowed: (): Promise<boolean> => ipcRenderer.invoke("dashboard:isAllowed"),
    isProjectModeAllowed: (): Promise<boolean> =>
      ipcRenderer.invoke("dashboard:isProjectModeAllowed"),
    isProjectAnalysisAllowed: (): Promise<boolean> =>
      ipcRenderer.invoke("dashboard:isProjectAnalysisAllowed"),
    orgFilterDefaults: (): Promise<string[]> => ipcRenderer.invoke("dashboard:orgFilterDefaults"),
    isTraceEvolverReviewAdmin: (): Promise<boolean> =>
      ipcRenderer.invoke("dashboard:isTraceEvolverReviewAdmin"),
    isUncommittedAnalysisAllowed: (): Promise<boolean> =>
      ipcRenderer.invoke("dashboard:isUncommittedAnalysisAllowed"),
    isCommitPushAdmin: (): Promise<boolean> => ipcRenderer.invoke("dashboard:isCommitPushAdmin"),
    previewCommitPush: (target: CommitPushTarget) =>
      ipcRenderer.invoke("dashboard:previewCommitPush", target),
    markCommitPushed: (ticket: string, pushedAt?: string) =>
      ipcRenderer.invoke("dashboard:markCommitPushed", ticket, pushedAt),
    isAwardsAdmin: (): Promise<boolean> => ipcRenderer.invoke("dashboard:isAwardsAdmin"),
    isSkillEvalAllowed: (): Promise<boolean> => ipcRenderer.invoke("dashboard:isSkillEvalAllowed"),
    awardsReport: (
      range: import("../shared/dashboard-awards").AwardRange,
      skillNames: string[],
      rooms: string[]
    ): Promise<{
      success: boolean
      data?: import("../shared/dashboard-awards").AwardReport
      error?: string
    }> => ipcRenderer.invoke("dashboard:awardsReport", range, skillNames, rooms),
    awardsTeamSkillCoverage: (
      range: { from: string; to: string },
      groups: Array<{ shi: string; skillNames: string[] }>
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:awardsTeamSkillCoverage", range, groups),
    projectModePeriodMetrics: (
      input: ProjectOperationsPeriodInput
    ): Promise<ProjectOperationsPeriodResponse> =>
      ipcRenderer.invoke("dashboard:projectModePeriodMetrics", input),
    projectModeAnalysisAgent: (
      input: ProjectAnalysisAgentInput,
      onEvent?: ProjectAgentRunListener
    ): Promise<ProjectAnalysisAgentResponse> =>
      invokeProjectAgent("dashboard:projectModeAnalysisAgent", input, onEvent),
    projectMode: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: {
        upperOrgLv1?: string | string[] | null
        selectedGroups?: ProjectMetricGroup[]
        fromLeanOnly?: boolean | null
        createdInRangeOnly?: boolean | null
        refreshProjects?: boolean
        skipProjectList?: boolean
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectMode", range, granularity, opts),
    projectModeCodeStats: (
      range: { from: string; to: string },
      opts:
        | {
            upperOrgLv1?: string | string[] | null
            selectedGroups?: ProjectMetricGroup[]
            fromLeanOnly?: boolean | null
            createdInRangeOnly?: boolean | null
          }
        | undefined,
      source: string | null
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeCodeStats", range, opts, source),
    knowledgeAccumulation: (opts?: {
      upperOrgLv1?: string | string[] | null
    }): Promise<{
      success: boolean
      data?: KnowledgeAccumulationData
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeAccumulation", opts),
    knowledgeOrgGroups: (
      roomId: string,
      opts?: {
        upperOrgLv1?: string | string[] | null
      }
    ): Promise<{
      success: boolean
      data?: KnowledgeOrgItem[]
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeOrgGroups", roomId, opts),
    knowledgeRoomPeople: (
      roomId: string,
      opts?: DashboardOrgScope
    ): Promise<{
      success: boolean
      data?: KnowledgeUserDetails
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeRoomPeople", roomId, opts),
    knowledgeUserDetails: (
      opts?: DashboardOrgScope
    ): Promise<{
      success: boolean
      data?: KnowledgeUserDetails
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeUserDetails", opts),
    knowledgeActiveDetails: (opts?: {
      upperOrgLv1?: string | string[] | null
    }): Promise<{
      success: boolean
      data?: KnowledgeActiveDetails
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeActiveDetails", opts),
    knowledgeReadDetails: (
      opts?: DashboardOrgScope
    ): Promise<{
      success: boolean
      data?: KnowledgeReadDetails
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeReadDetails", opts),
    knowledgeReadReaders: (
      file: KnowledgeReadFileRef,
      opts?: DashboardOrgScope
    ): Promise<{
      success: boolean
      data?: KnowledgeFileReaders
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeReadReaders", file, opts),
    knowledgeProjectStats: (
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope & { createdInRangeOnly?: boolean }
    ): Promise<{
      success: boolean
      data?: KnowledgeProjectStats
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeProjectStats", range, opts),
    knowledgeRecentConstraintFiles: (
      opts?: DashboardOrgScope
    ): Promise<{
      success: boolean
      data?: KnowledgeRecentConstraintFiles
      error?: string
      cancelled?: boolean
    }> => ipcRenderer.invoke("dashboard:knowledgeRecentConstraintFiles", opts),
    knowledgeCommitRate: (
      range: { from: string; to: string },
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:knowledgeCommitRate", range, opts),
    efficiency: (
      range: { from: string; to: string },
      opts?: {
        upperOrgLv1?: string | string[] | null
        selectedGroups?: ProjectMetricGroup[]
        factRefreshKey?: number
      } & EfficiencyPluginFilter
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:efficiency", range, opts),
    projectMetricGroupOptions: (
      filters: ProjectMetricGroupOptions
    ): Promise<{ success: boolean; data?: ProjectMetricGroup[]; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectMetricGroupOptions", filters),
    featureDeliveryOrgOptions: (
      filters: FeatureDeliveryFilters
    ): Promise<{ success: boolean; data?: FeatureDeliveryOrgOptions; error?: string }> =>
      ipcRenderer.invoke("dashboard:featureDeliveryOrgOptions", filters),
    featureDelivery: (
      filters: FeatureDeliveryFilters,
      page: number,
      pageSize: number
    ): Promise<{ success: boolean; data?: FeatureDeliveryPage; error?: string }> =>
      ipcRenderer.invoke("dashboard:featureDelivery", filters, page, pageSize),
    featureDeliveryExport: (
      filters: FeatureDeliveryFilters
    ): Promise<{ success: boolean; filePath?: string; canceled?: boolean; error?: string }> =>
      ipcRenderer.invoke("dashboard:featureDeliveryExport", filters),
    personalEfficiency: (
      filters: PersonalEfficiencyFilters,
      sapId?: string
    ): Promise<{ success: boolean; data?: PersonalEfficiencyData; error?: string }> =>
      ipcRenderer.invoke("dashboard:personalEfficiency", filters, sapId),
    personalEfficiencyExport: (
      filters: PersonalEfficiencyFilters,
      options?: PersonalEfficiencyExportOptions
    ): Promise<{ success: boolean; filePath?: string; canceled?: boolean; error?: string }> =>
      ipcRenderer.invoke("dashboard:personalEfficiencyExport", filters, options),
    projectMetricOverview: (
      filters: ProjectMetricFilters
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectMetricOverview", filters),
    projectMetricIndicatorExport: (
      filters: ProjectMetricFilters
    ): Promise<{ success: boolean; filePath?: string; canceled?: boolean; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectMetricIndicatorExport", filters),
    projectMetricSummary: (
      filters: ProjectMetricFilters
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectMetricSummary", filters),
    projectMetricTrend: (
      filters: ProjectMetricTrendFilters
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectMetricTrend", filters),
    projectMetricProjects: (
      filters: ProjectMetricFilters,
      options?: ProjectMetricListOptions
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectMetricProjects", filters, options),
    projectModeRunAnalysis: (
      range: RunAnalysisRange,
      options?: RunAnalysisOptions
    ): Promise<{ success: boolean; data?: RunAnalysisData; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeRunAnalysis", range, options),
    projectModeRunAnalysisExport: (
      range: RunAnalysisRange,
      options: RunAnalysisOptions,
      request: RunAnalysisExportRequest
    ): Promise<RunAnalysisExportResult> =>
      ipcRenderer.invoke("dashboard:projectModeRunAnalysisExport", range, options, request),
    projectModeRunAnalysisStages: (
      request: RunAnalysisSessionRequest
    ): Promise<{ success: boolean; data?: RunAnalysisStages; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeRunAnalysisStages", request),
    projectModeRunAnalysisThread: (
      request: RunAnalysisSessionRequest & { traceId: string }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeRunAnalysisThread", request),
    projectModeRunAnalysisSessions: (
      request: RunAnalysisSessionRequest
    ): Promise<{ success: boolean; data?: RunAnalysisSessions; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeRunAnalysisSessions", request),
    projectModeProjects: (
      range: { from: string; to: string },
      options?: {
        upperOrgLv1?: string | string[] | null
        selectedGroups?: ProjectMetricGroup[]
        status?: "active" | "archived" | null
        page?: number
        pageSize?: number
        keyword?: string | null
        adapterName?: string | null
        creatorKeyword?: string | null
        creatorOrgKeyword?: string | null
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeProjects", range, options),
    projectModeExportData: (
      range: { from: string; to: string },
      opts?: {
        upperOrgLv1?: string | string[] | null
        selectedGroups?: ProjectMetricGroup[]
        fromLeanOnly?: boolean | null
        createdInRangeOnly?: boolean | null
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeExportData", range, opts),
    projectCodeTrace: (input: ProjectCodeTraceRequest) =>
      ipcRenderer.invoke("dashboard:projectCodeTrace", input),
    projectModeTraces: (
      projectId: string,
      range: { from: string; to: string } | null,
      options?: DashboardOrgScope & {
        limit?: number
        page?: number
        pageSize?: number
        tracePage?: number
        tracePageSize?: number
        mode?: "thread" | "trace"
        viewMode?: "thread" | "trace"
        triggerScope?: DashboardThreadTraceScope["triggerScope"]
        featureSlug?: string
        nodeName?: string
        nodeStatus?: string
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeTraces", projectId, range, options),
    projectModeFeatureNodes: (
      projectId: string,
      featureSlug: string,
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeFeatureNodes", projectId, featureSlug, range, opts),
    projectModeOperationalDetails: (
      scope: { projectId: string; featureSlug?: string; nodeName?: string },
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeOperationalDetails", scope, range, opts),
    projectModeStageAnalysis: (
      projectId: string,
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope & { featureSlug?: string }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeStageAnalysis", projectId, range, opts),
    pluginAggregate: (
      adapterName: string,
      range: { from: string; to: string },
      scope?: DashboardPluginScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:pluginAggregate", adapterName, range, scope),
    projectModeFeatureCommits: (
      projectId: string,
      featureSlug: string,
      range: { from: string; to: string } | null,
      options?: {
        page?: number
        pageSize?: number
        pushedOnly?: boolean
        upperOrgLv1?: string | null
        userKeyword?: string | null
        orgLv1List?: string[]
        selectedGroups?: ProjectMetricGroup[]
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke(
        "dashboard:projectModeFeatureCommits",
        projectId,
        featureSlug,
        range,
        options
      ),
    projectModeProjectCommits: (
      projectId: string,
      range: { from: string; to: string } | null,
      options?: {
        page?: number
        pageSize?: number
        pushedOnly?: boolean
        upperOrgLv1?: string | null
        userKeyword?: string | null
        orgLv1List?: string[]
        selectedGroups?: ProjectMetricGroup[]
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:projectModeProjectCommits", projectId, range, options),
    botOverview: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ): Promise<{
      success: boolean
      data?: import("../shared/bots/telemetry").BotOverviewData
      error?: string
    }> => ipcRenderer.invoke("dashboard:botOverview", range, granularity, opts),
    botActiveUsers: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope,
      cursor?: string
    ): Promise<{
      success: boolean
      data?: import("../shared/bots/telemetry").BotActiveUsersPage
      error?: string
    }> => ipcRenderer.invoke("dashboard:botActiveUsers", range, granularity, opts, cursor),
    overview: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:overview", range, granularity, opts),
    modelStats: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:modelStats", range, granularity, opts),
    overviewGroupOptions: (rooms: string[], tab: DashboardOverviewTab) =>
      ipcRenderer.invoke("dashboard:overviewGroupOptions", rooms, tab),
    orgOptions: (range: {
      from: string
      to: string
    }): Promise<{ success: boolean; data?: string[]; error?: string }> =>
      ipcRenderer.invoke("dashboard:orgOptions", range),
    userStats: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:userStats", range, granularity, opts),
    userList: (
      range: { from: string; to: string },
      options?: {
        pageSize?: number
        selectedGroups?: ProjectMetricGroup[]
        afterKey?: Record<string, string | number> | null
        keyword?: string | null
        upperOrgLv1?: string | null
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:userList", range, options),
    userGenerationSplit: (
      sapId: string,
      range: { from: string; to: string }
    ): Promise<{ success: boolean; data?: UserGenerationSplit; error?: string }> =>
      ipcRenderer.invoke("dashboard:userGenerationSplit", sapId, range),
    userDetail: (
      sapId: string,
      range: { from: string; to: string },
      options?: {
        traceLimit?: number
        tracePage?: number
        tracePageSize?: number
        mode?: "thread" | "trace"
        viewMode?: "thread" | "trace"
        triggerScope?: DashboardThreadTraceScope["triggerScope"]
        projectMode?: boolean
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:userDetail", sapId, range, options),
    uncommittedRanking: (
      range: { from: string; to: string },
      options?: {
        upperOrgLv1?: string | string[] | null
        selectedGroups?: ProjectMetricGroup[]
        projectMode?: boolean
        projectId?: string | null
        featureSlug?: string | null
        usedSkillsOnly?: boolean
        source?: string | null
        userKeyword?: string | null
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:uncommittedRanking", range, options),
    uncommittedDetail: (
      sapId: string,
      range: { from: string; to: string },
      options?: {
        upperOrgLv1?: string | string[] | null
        selectedGroups?: ProjectMetricGroup[]
        projectMode?: boolean
        projectId?: string | null
        featureSlug?: string | null
        usedSkillsOnly?: boolean
        source?: string | null
        userKeyword?: string | null
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:uncommittedDetail", sapId, range, options),
    skillUsageSummary: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      // 可选：传入技能名列表，后端将按技能名做 filters 聚合（更精确用户数）。
      skillNames?: string[]
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:skillUsageSummary", range, granularity, skillNames),
    skillUserStats: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      skillName: string
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:skillUserStats", range, granularity, skillName),
    skillEvalSummary: (
      range: { from: string; to: string },
      options?: {
        limit?: number
        recentPage?: number
        recentPageSize?: number
        skillPage?: number
        skillPageSize?: number
        skillSearch?: string
        skillName?: string
        skillVersion?: string
        skillNames?: string[]
        upperOrgLv1?: string | string[] | null
        defaultRecentToLatestSkill?: boolean
        recentOnly?: boolean
        listOnly?: boolean
        statsOnly?: boolean
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:skillEvalSummary", range, options),
    userProfiles: (
      sapIds: string[],
      options?: {
        family?:
          | "dashboard-market"
          | "project-mode-market"
          | "awards-market"
          | "harness-market"
          | "customize-market"
      }
    ): Promise<{
      success: boolean
      data?: Array<{
        sapId: string
        userName: string
        orgName: string
        upperOrgLv0?: string
        upperOrgLv1?: string
      }>
      error?: string
    }> => ipcRenderer.invoke("dashboard:userProfiles", sapIds, options),
    queryAllUser: (): Promise<{
      success: boolean
      data?: Array<{
        sapId: string
        userName: string
        orgName: string
        upperOrgLv0?: string
        upperOrgLv1?: string
      }>
      error?: string
    }> => ipcRenderer.invoke("dashboard:queryAllUser"),
    productivity: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:productivity", range, granularity, opts),
    feedback: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:feedback", range, granularity, opts),
    advancedFeatures: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:advancedFeatures", range, granularity, opts),
    streamHealthPage: (
      metric: StreamHealthMetric,
      range: { from: string; to: string },
      scope?: DashboardOrgScope,
      cursor?: StreamHealthCursor
    ): Promise<{ success: boolean; data?: StreamHealthPage; error?: string }> =>
      ipcRenderer.invoke("dashboard:streamHealthPage", metric, range, scope, cursor),
    streamHealthTrace: (
      traceId: string,
      range: { from: string; to: string },
      scope?: DashboardOrgScope
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:streamHealthTrace", traceId, range, scope),
    skillRecentTraces: (
      skill: string,
      range: { from: string; to: string },
      limit?: number,
      mode?: "thread" | "trace",
      triggerScope?: DashboardThreadTraceScope["triggerScope"]
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:skillRecentTraces", skill, range, limit, mode, triggerScope),
    botTraceRelations: (traceId: string, scope: DashboardThreadTraceScope, cursor?: DashboardBotTracePage["nextCursor"]): Promise<{ success: boolean; data?: DashboardBotTracePage; error?: string }> =>
      ipcRenderer.invoke("dashboard:botTraceRelations", traceId, scope, cursor),
    threadTraces: (
      threadId: string,
      options?: DashboardThreadTraceScope,
      page?: DashboardThreadPageRequest
    ): Promise<{ success: boolean; data?: unknown; nextCursor?: DashboardTraceCursor; error?: string }> =>
      ipcRenderer.invoke("dashboard:threadTraces", threadId, options, page),
    marketSkillRecentTraces: (
      skill: string,
      range: { from: string; to: string },
      limit?: number,
      mode?: "thread" | "trace",
      triggerScope?: DashboardThreadTraceScope["triggerScope"]
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke(
        "dashboard:marketSkillRecentTraces",
        skill,
        range,
        limit,
        mode,
        triggerScope
      ),
    skillDetail: (
      skill: string,
      range: { from: string; to: string },
      options?:
        | number
        | {
            upperOrgLv1?: string | string[] | null
            selectedGroups?: ProjectMetricGroup[]
            projectMode?: boolean
            page?: number
            pageSize?: number
            limit?: number
            mode?: "thread" | "trace"
            viewMode?: "thread" | "trace"
            triggerScope?: DashboardThreadTraceScope["triggerScope"]
          }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:skillDetail", skill, range, options),
    commitDetails: (
      range: { from: string; to: string },
      options?: {
        page?: number
        pageSize?: number
        pushedOnly?: boolean
        upperOrgLv1?: string | null
        userKeyword?: string | null
        orgLv1List?: string[]
        selectedGroups?: ProjectMetricGroup[]
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:commitDetails", range, options),
    nonGitAdoptionReports: (
      range: { from: string; to: string },
      options?: {
        page?: number
        pageSize?: number
        upperOrgLv1?: string | null
        userKeyword?: string | null
        orgLv1List?: string[]
        selectedGroups?: ProjectMetricGroup[]
        projectMode?: boolean
        projectId?: string | null
        featureSlug?: string | null
        usedSkillsOnly?: boolean
      }
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:nonGitAdoptionReports", range, options),
    commitAdoptionEvents: (
      commitSha: string
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("dashboard:commitAdoptionEvents", commitSha),
    exportSkillTraces: (payload: {
      projectMode?: boolean
      skill: string
      range: { from: string; to: string }
      page: number
      pageSize: number
      totalTraces: number
      viewMode?: "thread" | "trace"
      triggerScope?: DashboardThreadTraceScope["triggerScope"]
      traces: unknown[]
    }): Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke("dashboard:exportSkillTraces", payload),
    exportUserTraces: (payload: {
      sapId: string
      ystId?: string
      userName: string
      range: { from: string; to: string }
      page: number
      pageSize: number
      totalItems: number
      viewMode: "thread" | "trace"
      triggerScope: NonNullable<DashboardThreadTraceScope["triggerScope"]>
      projectMode: boolean
      traces: unknown[]
    }): Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke("dashboard:exportUserTraces", payload),
    exportExcel: (
      sheets: import("../shared/dashboard-excel").DashboardExcelSheet[],
      options?: { fileName?: string }
    ): Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke("dashboard:exportExcel", sheets, options)
  },
  adoption: {
    commitLines: (
      commitSha: string,
      genEventIds: string[]
    ): Promise<{ success: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke("adoption:commitLines", commitSha, genEventIds)
  },
  appNotifications: {
    list: (): Promise<AppNotification[]> => ipcRenderer.invoke("appNotifications:list"),
    decide: (input: AppDecisionInput): Promise<AppDecisionResult> =>
      ipcRenderer.invoke("appNotifications:decide", input),
    onChanged: (callback: () => void): (() => void) => {
      const handler = (): void => callback()
      ipcRenderer.on("appNotifications:changed", handler)
      return () => ipcRenderer.removeListener("appNotifications:changed", handler)
    }
  },
  harnessBoard: {
    sidebarFeatureTimes: (): Promise<Record<string, number>> =>
      ipcRenderer.invoke("harnessBoard:sidebarFeatureTimes"),
    catalogPage: (input: HarnessBoardCatalogPageInput): Promise<HarnessBoardCatalogPageResult> =>
      ipcRenderer.invoke(
        "harnessBoard:catalogPage",
        input
      ) as Promise<HarnessBoardCatalogPageResult>,
    cancelCatalogRequests: (scope?: HarnessCatalogRequestScope): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:cancelCatalogRequests", scope) as Promise<void>,
    catalog: (): Promise<{
      projects: HarnessProjectListItem[]
      registry: HarnessAdapterRegistryItem[]
    }> =>
      ipcRenderer.invoke("harnessBoard:catalog") as Promise<{
        projects: HarnessProjectListItem[]
        registry: HarnessAdapterRegistryItem[]
      }>,
    registry: (): Promise<HarnessAdapterRegistryItem[]> =>
      ipcRenderer.invoke("harnessBoard:registry") as Promise<HarnessAdapterRegistryItem[]>,
    listProjects: (): Promise<HarnessProjectListItem[]> =>
      ipcRenderer.invoke("harnessBoard:listProjects") as Promise<HarnessProjectListItem[]>,
    getDeployUnitMappings: (): Promise<HarnessDeployUnitConfig[]> =>
      ipcRenderer.invoke("harnessBoard:getDeployUnitMappings") as Promise<
        HarnessDeployUnitConfig[]
      >,
    getLeanTokenConfig: (): Promise<HarnessLeanTokenConfig> =>
      ipcRenderer.invoke("harnessBoard:getLeanTokenConfig") as Promise<HarnessLeanTokenConfig>,
    saveDeployUnitMappings: (
      mappings: HarnessDeployUnitConfig[]
    ): Promise<HarnessDeployUnitConfig[]> =>
      ipcRenderer.invoke("harnessBoard:saveDeployUnitMappings", mappings) as Promise<
        HarnessDeployUnitConfig[]
      >,
    saveLeanTokenConfig: (input: HarnessLeanTokenConfig): Promise<HarnessLeanTokenConfig> =>
      ipcRenderer.invoke(
        "harnessBoard:saveLeanTokenConfig",
        input
      ) as Promise<HarnessLeanTokenConfig>,
    listKnowledgeBases: (): Promise<KnowledgeBaseListResult> =>
      ipcRenderer.invoke("harnessBoard:listKnowledgeBases") as Promise<KnowledgeBaseListResult>,
    refreshKnowledgeBases: (): Promise<KnowledgeBaseListResult> =>
      ipcRenderer.invoke("harnessBoard:refreshKnowledgeBases") as Promise<KnowledgeBaseListResult>,
    deleteKnowledgeBase: (idKey: string): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:deleteKnowledgeBase", idKey),
    prepareKnowledgeDeposition: (
      projectId: string,
      targetId?: string
    ): Promise<KnowledgeDepositionWorkspace> =>
      ipcRenderer.invoke("harnessBoard:prepareKnowledgeDeposition", projectId, targetId),
    syncKnowledgeBase: (
      idKey: string,
      login?: KnowledgeGitLogin
    ): Promise<KnowledgeBaseSyncResult> =>
      ipcRenderer.invoke(
        "harnessBoard:syncKnowledgeBase",
        idKey,
        login
      ) as Promise<KnowledgeBaseSyncResult>,
    cancelKnowledgeLogin: (operationId: string): void =>
      ipcRenderer.send("harnessBoard:cancelKnowledgeLogin", operationId),
    getKnowledgePreview: (idKey: string): Promise<HarnessKnowledgePreviewResult> =>
      ipcRenderer.invoke(
        "harnessBoard:getKnowledgePreview",
        idKey
      ) as Promise<HarnessKnowledgePreviewResult>,
    cancelKnowledgePreviewRequests: (): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:cancelKnowledgePreviewRequests") as Promise<void>,
    getDefaultProjectDirectoryPreview: (projectId: string): Promise<string> =>
      ipcRenderer.invoke("harnessBoard:getDefaultProjectDirectoryPreview", projectId),
    selectProjectDirectory: (): Promise<{
      workspacePath: string
      projectDir: string
      validationError: string | null
    } | null> => ipcRenderer.invoke("harnessBoard:selectProjectDirectory"),
    createProject: (input: HarnessProjectCreateInput): Promise<HarnessProjectMetadata> =>
      ipcRenderer.invoke("harnessBoard:createProject", input) as Promise<HarnessProjectMetadata>,
    searchEnterpriseProjects: (
      input: HarnessEnterpriseProjectSearchInput
    ): Promise<HarnessEnterpriseProjectSearchResult> =>
      ipcRenderer.invoke(
        "harnessBoard:searchEnterpriseProjects",
        input
      ) as Promise<HarnessEnterpriseProjectSearchResult>,
    verifyEnterpriseProjectCode: (projectCode: string): Promise<boolean> =>
      ipcRenderer.invoke(
        "harnessBoard:verifyEnterpriseProjectCode",
        projectCode
      ) as Promise<boolean>,
    searchDeployUnits: (
      input: HarnessDeployUnitSearchInput
    ): Promise<HarnessDeployUnitSearchResult> =>
      ipcRenderer.invoke(
        "harnessBoard:searchDeployUnits",
        input
      ) as Promise<HarnessDeployUnitSearchResult>,
    queryPipelines: (input: HarnessPipelineQueryInput): Promise<HarnessPipelineQueryResult> =>
      ipcRenderer.invoke(
        "harnessBoard:queryPipelines",
        input
      ) as Promise<HarnessPipelineQueryResult>,
    queryPipelineLabels: (
      input: HarnessPipelineLabelQueryInput
    ): Promise<HarnessPipelineLabelQueryResult> =>
      ipcRenderer.invoke(
        "harnessBoard:queryPipelineLabels",
        input
      ) as Promise<HarnessPipelineLabelQueryResult>,
    getEnterpriseProjectDetails: (
      input: HarnessEnterpriseProjectDetailInput
    ): Promise<HarnessEnterpriseProjectDetailResult> =>
      ipcRenderer.invoke(
        "harnessBoard:getEnterpriseProjectDetails",
        input
      ) as Promise<HarnessEnterpriseProjectDetailResult>,
    getProjectReviews: (input: HarnessProjectReviewInput): Promise<HarnessProjectReviewResult> =>
      ipcRenderer.invoke(
        "harnessBoard:getProjectReviews",
        input
      ) as Promise<HarnessProjectReviewResult>,
    getProjectRequirementCandidates: (
      input: HarnessProjectRequirementCandidatesInput
    ): Promise<HarnessProjectRequirementCandidatesResult> =>
      ipcRenderer.invoke(
        "harnessBoard:getProjectRequirementCandidates",
        input
      ) as Promise<HarnessProjectRequirementCandidatesResult>,
    cancelEnterpriseRequests: (
      requestScope: "board-batch" | "selected-project" | "reviews"
    ): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:cancelEnterpriseRequests", requestScope) as Promise<void>,
    createFeature: (input: HarnessFeatureCreateInput): Promise<HarnessFeatureCreateResult> =>
      ipcRenderer.invoke(
        "harnessBoard:createFeature",
        input
      ) as Promise<HarnessFeatureCreateResult>,
    updateFeatureDeployUnits: (
      input: HarnessFeatureDeployUnitUpdateInput
    ): Promise<HarnessFeatureDeployUnitBinding> =>
      ipcRenderer.invoke(
        "harnessBoard:updateFeatureDeployUnits",
        input
      ) as Promise<HarnessFeatureDeployUnitBinding>,
    setFeatureImManagement: (
      input: HarnessFeatureImManagementUpdateInput
    ): Promise<HarnessFeatureDeployUnitBinding> =>
      ipcRenderer.invoke(
        "harnessBoard:setFeatureImManagement",
        input
      ) as Promise<HarnessFeatureDeployUnitBinding>,
    ensureFeatureThreadImGrant: (
      input: HarnessFeatureThreadGrantInput
    ): Promise<HarnessFeatureThreadGrantResult> =>
      ipcRenderer.invoke(
        "harnessBoard:ensureFeatureThreadImGrant",
        input
      ) as Promise<HarnessFeatureThreadGrantResult>,
    getActiveManagedRunSchedules: (): Promise<ManagedRunSchedule[]> =>
      ipcRenderer.invoke("harnessBoard:getActiveManagedRunSchedules"),
    getManagedRunSchedule: (
      projectId: string,
      featureId: string
    ): Promise<ManagedRunSchedule | null> =>
      ipcRenderer.invoke("harnessBoard:getManagedRunSchedule", projectId, featureId),
    scheduleManagedRun: (input: ManagedRunScheduleInput): Promise<ManagedRunSchedule> =>
      ipcRenderer.invoke("harnessBoard:scheduleManagedRun", input),
    cancelManagedRunSchedule: (input: ManagedRunScheduleIdentity): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:cancelManagedRunSchedule", input),
    updateManagedRunSchedule: (input: ManagedRunScheduleUpdateInput): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:updateManagedRunSchedule", input),
    onManagedRunScheduleChanged: (
      callback: (event: ManagedRunScheduleChange) => void
    ): (() => void) => {
      const handler = (_event: unknown, payload: ManagedRunScheduleChange): void =>
        callback(payload)
      ipcRenderer.on("harnessBoard:managedRunScheduleChanged", handler)
      return () => ipcRenderer.removeListener("harnessBoard:managedRunScheduleChanged", handler)
    },
    validateManagedRunStart: (input: ManagedRunStartValidationInput): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:validateManagedRunStart", input) as Promise<void>,
    startManagedRun: (input: ManagedRunStartInput): Promise<ManagedRunSummary> =>
      ipcRenderer.invoke("harnessBoard:startManagedRun", input) as Promise<ManagedRunSummary>,
    stopManagedRun: (input: ManagedRunStopInput): Promise<boolean> =>
      ipcRenderer.invoke("harnessBoard:stopManagedRun", input) as Promise<boolean>,
    getDynamicWorkflowConfig: (projectId: string): Promise<HarnessDynamicWorkflowConfig | null> =>
      ipcRenderer.invoke(
        "harnessBoard:getDynamicWorkflowConfig",
        projectId
      ) as Promise<HarnessDynamicWorkflowConfig | null>,
    getPublicAgentmdDeployUnits: (projectId: string): Promise<string[]> =>
      ipcRenderer.invoke("harnessBoard:getPublicAgentmdDeployUnits", projectId) as Promise<
        string[]
      >,
    getLocalAgentmdDeployUnitMappings: (mappings: HarnessDeployUnitMapping[]): Promise<string[]> =>
      ipcRenderer.invoke("harnessBoard:getLocalAgentmdDeployUnitMappings", mappings) as Promise<
        string[]
      >,
    updateProject: (
      projectId: string,
      input: HarnessProjectMetadataUpdateInput
    ): Promise<HarnessProjectMetadata> =>
      ipcRenderer.invoke("harnessBoard:updateProject", {
        projectId,
        input
      }) as Promise<HarnessProjectMetadata>,
    archiveProject: (projectId: string): Promise<HarnessProjectMetadata> =>
      ipcRenderer.invoke(
        "harnessBoard:archiveProject",
        projectId
      ) as Promise<HarnessProjectMetadata>,
    deleteProject: (projectId: string): Promise<HarnessProjectMetadata> =>
      ipcRenderer.invoke(
        "harnessBoard:deleteProject",
        projectId
      ) as Promise<HarnessProjectMetadata>,
    getProjectDetail: (projectId: string): Promise<HarnessProjectDetailViewModel> =>
      ipcRenderer.invoke(
        "harnessBoard:getProjectDetail",
        projectId
      ) as Promise<HarnessProjectDetailViewModel>,
    getProjectDetails: (
      projectIds: string[],
      options?: { watchRefs?: boolean }
    ): Promise<Record<string, HarnessProjectDetailViewModel>> =>
      ipcRenderer.invoke("harnessBoard:getProjectDetails", {
        projectIds,
        watchRefs: options?.watchRefs !== false
      }) as Promise<Record<string, HarnessProjectDetailViewModel>>,
    stopWatchRefs: (scopeKey?: string): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:stopWatchRefs", scopeKey) as Promise<void>,
    getRunDetail: (projectId: string, slug: string): Promise<HarnessRunDetailViewModel> =>
      ipcRenderer.invoke("harnessBoard:getRunDetail", {
        projectId,
        slug
      }) as Promise<HarnessRunDetailViewModel>,
    getArchiveArtifactsOptions: (
      projectId: string,
      slug: string
    ): Promise<HarnessArchiveArtifactsOptions> =>
      ipcRenderer.invoke("harnessBoard:getArchiveArtifactsOptions", projectId, slug),
    archiveArtifacts: (input: HarnessArchiveArtifactsInput): Promise<{ writePath: string }> =>
      ipcRenderer.invoke("harnessBoard:archiveArtifacts", input),
    refreshRunArtifactGrant: (
      input: HarnessRunArtifactGrantRefreshInput
    ): Promise<HarnessRunArtifactGrantRefreshResult> =>
      ipcRenderer.invoke(
        "harnessBoard:refreshRunArtifactGrant",
        input
      ) as Promise<HarnessRunArtifactGrantRefreshResult>,
    revealRunArtifact: (
      input: HarnessRunArtifactRevealInput
    ): Promise<HarnessRunArtifactRevealResult> =>
      ipcRenderer.invoke(
        "harnessBoard:revealRunArtifact",
        input
      ) as Promise<HarnessRunArtifactRevealResult>,
    skipNode: (input: HarnessSkipNodeInput): Promise<HarnessSkipNodeResult> =>
      ipcRenderer.invoke("harnessBoard:skipNode", input) as Promise<HarnessSkipNodeResult>,
    getDialogTips: (projectId: string, slug: string): Promise<string | null> =>
      ipcRenderer.invoke("harnessBoard:getDialogTips", { projectId, slug }) as Promise<
        string | null
      >,
    getManagedRunEvents: (
      input: ManagedRunIdentity & { cursor?: ManagedRunEventCursor; limit?: number }
    ): Promise<ManagedRunEventsPage> =>
      ipcRenderer.invoke(
        "harnessBoard:getManagedRunEvents",
        input
      ) as Promise<ManagedRunEventsPage>,
    getManagedRuns: (projectId: string, featureId: string): Promise<ManagedRunSummary[]> =>
      ipcRenderer.invoke("harnessBoard:getManagedRuns", projectId, featureId),
    getLatestManagedRun: (
      projectId: string,
      featureId: string
    ): Promise<ManagedRunSummary | null> =>
      ipcRenderer.invoke("harnessBoard:getLatestManagedRun", projectId, featureId),
    cancelDialogTips: (): Promise<void> =>
      ipcRenderer.invoke("harnessBoard:cancelDialogTips") as Promise<void>,
    onWatchRefsChanged: (callback: (event: HarnessWatchRefChangedEvent) => void): (() => void) => {
      const handler = (_event: unknown, payload: HarnessWatchRefChangedEvent): void =>
        callback(payload)
      ipcRenderer.on("harnessBoard:watchRefsChanged", handler)
      return () => ipcRenderer.removeListener("harnessBoard:watchRefsChanged", handler)
    },
    onManagedRunChanged: (callback: (event: ManagedRunChangeEvent) => void): (() => void) => {
      const handler = (_event: unknown, payload: ManagedRunChangeEvent): void => callback(payload)
      ipcRenderer.on("harnessBoard:managedRunChanged", handler)
      return () => ipcRenderer.removeListener("harnessBoard:managedRunChanged", handler)
    },
    onManagedRunThreadCreated: (
      callback: (event: ManagedRunThreadCreatedEvent) => void
    ): (() => void) => {
      const handler = (_event: unknown, payload: ManagedRunThreadCreatedEvent): void =>
        callback(payload)
      ipcRenderer.on("harnessBoard:managedRunThreadCreated", handler)
      return () => ipcRenderer.removeListener("harnessBoard:managedRunThreadCreated", handler)
    }
  },
  design: {
    describeScope: ((attachment) =>
      ipcRenderer.invoke(
        DESIGN_ATTACHMENT_IPC.scope,
        attachment
      )) satisfies DesignAttachmentApi["describeScope"],
    attachToThread: ((request) =>
      ipcRenderer.invoke(
        DESIGN_ATTACHMENT_IPC.attach,
        request
      )) satisfies DesignAttachmentApi["attachToThread"],
    canvas: {
      pickImageAssets: (request) => ipcRenderer.invoke(CANVAS_API.pickImageAssets, request),
      placeImage: (request) => ipcRenderer.invoke(CANVAS_API.placeImage, request),
      create: (request) => ipcRenderer.invoke(CANVAS_API.create, request),
      attach: (request) => ipcRenderer.invoke(CANVAS_API.attach, request),
      setViewport: (request) => ipcRenderer.invoke(CANVAS_API.setViewport, request),
      setTheme: (request) => ipcRenderer.invoke(CANVAS_API.setTheme, request),
      refresh: (request) => ipcRenderer.invoke(CANVAS_API.refresh, request),
      flush: (request) => ipcRenderer.invoke(CANVAS_API.flush, request),
      inspect: (request: { sessionId: string; selection?: string[] }) => ipcRenderer.invoke(CANVAS_API.inspect, request),
      detach: (request) => ipcRenderer.invoke(CANVAS_API.detach, request),
      getPreview: (request) => ipcRenderer.invoke(CANVAS_API.preview, request),
      getInteractivePreview: (request) => ipcRenderer.invoke(CANVAS_API.interactivePreview, request),
      history: (request) => ipcRenderer.invoke(CANVAS_API.history, request),
      stageImport: (request) => ipcRenderer.invoke(CANVAS_API.stageImport, request),
      commitImport: (request) => ipcRenderer.invoke(CANVAS_API.commitImport, request),
      stagePixsoImport: (request) => ipcRenderer.invoke(CANVAS_API.stagePixsoImport, request),
      commitPixsoImport: (request) => ipcRenderer.invoke(CANVAS_API.commitPixsoImport, request),
      cancelJob: (request) => ipcRenderer.invoke(CANVAS_API.cancelJob, request),
      stageDomImport: (request) => ipcRenderer.invoke(CANVAS_API.stageDomImport, request),
      renderDomImport: (request) => ipcRenderer.invoke(CANVAS_API.renderDomImport, request),
      commitDomImport: (request) => ipcRenderer.invoke(CANVAS_API.commitDomImport, request),
      cancelDomImport: (request) => ipcRenderer.invoke(CANVAS_API.cancelDomImport, request),
      onDomImportProgress: (listener) => {
        const receive = (
          _event: Electron.IpcRendererEvent,
          progress: Parameters<typeof listener>[0]
        ) => listener(progress)
        ipcRenderer.on(CANVAS_API.domImportProgress, receive)
        return () => ipcRenderer.removeListener(CANVAS_API.domImportProgress, receive)
      },
      onStatus: (listener) => {
        const receive = (
          _event: Electron.IpcRendererEvent,
          status: Parameters<typeof listener>[0]
        ) => listener(status)
        ipcRenderer.on(CANVAS_API.status, receive)
        return () => ipcRenderer.removeListener(CANVAS_API.status, receive)
      },
      onJobProgress: (listener) => {
        const receive = (
          _event: Electron.IpcRendererEvent,
          progress: Parameters<typeof listener>[0]
        ) => listener(progress)
        ipcRenderer.on(CANVAS_API.jobProgress, receive)
        return () => ipcRenderer.removeListener(CANVAS_API.jobProgress, receive)
      }
    } satisfies DesignCanvasApi<DesignSessionSnapshot>,
    importTemplate: ((source, designSystemKey) =>
      ipcRenderer.invoke(
        "design:import-template",
        source,
        designSystemKey
      )) satisfies DesignTemplateApi["importTemplate"],
    updateTemplateAssociation: ((reference, designSystemKey) =>
      ipcRenderer.invoke(
        "design:update-template-association",
        reference,
        designSystemKey
      )) satisfies DesignTemplateApi["updateTemplateAssociation"],
    listImportedTemplates: (() =>
      ipcRenderer.invoke(
        "design:list-imported-templates"
      )) satisfies DesignTemplateApi["listImportedTemplates"],
    readTemplate: ((reference) =>
      ipcRenderer.invoke(
        "design:read-template",
        reference
      )) satisfies DesignTemplateApi["readTemplate"],
    readSystem: ((id) =>
      ipcRenderer.invoke("design:read-system", id)) satisfies DesignSystemLibraryApi["readSystem"],
    saveSystem: ((draft) =>
      ipcRenderer.invoke(
        "design:save-system",
        draft
      )) satisfies DesignSystemLibraryApi["saveSystem"],
    selectSystemFile: (() =>
      ipcRenderer.invoke(
        "design:select-system-file"
      )) satisfies DesignSystemLibraryApi["selectSystemFile"],
    exportSystem: ((content) =>
      ipcRenderer.invoke(
        "design:export-system",
        content
      )) satisfies DesignSystemLibraryApi["exportSystem"],
    extractSystem: ((request) =>
      ipcRenderer.invoke(
        "design:extract-system",
        request
      )) satisfies DesignSystemLibraryApi["extractSystem"],
    cancelSystemExtraction: ((requestId) =>
      ipcRenderer.invoke(
        "design:cancel-system-extraction",
        requestId
      )) satisfies DesignSystemLibraryApi["cancelSystemExtraction"],
    onSystemExtractionProgress: ((callback) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        progress: Parameters<typeof callback>[0]
      ) => callback(progress)
      ipcRenderer.on(DESIGN_SYSTEM_EXTRACTION_PROGRESS, listener)
      return () => ipcRenderer.removeListener(DESIGN_SYSTEM_EXTRACTION_PROGRESS, listener)
    }) satisfies DesignSystemLibraryApi["onSystemExtractionProgress"],
    sessions: {
      goalControl: (sessionId, message, options) =>
        ipcRenderer.invoke("design:session-goal-control", { sessionId, message, ...options }),
      getGoalState: (sessionId) => ipcRenderer.invoke("design:session-goal-state", sessionId),
      getGoalEvents: (sessionId, limit) => ipcRenderer.invoke("design:session-goal-events", sessionId, limit),
      listGroups: () => ipcRenderer.invoke("design:groups-list"),
      createGroup: (request) => ipcRenderer.invoke("design:group-create", request),
      renameGroup: (request) => ipcRenderer.invoke("design:group-rename", request),
      setGroupDefaults: (request) => ipcRenderer.invoke("design:group-defaults-set", request),
      setGroupPinned: (request) => ipcRenderer.invoke("design:group-pin", request),
      reorderGroup: (request) => ipcRenderer.invoke("design:group-reorder", request),
      promoteSessionToGroup: (request) => ipcRenderer.invoke("design:group-promote", request),
      expandSessionToGroup: (request) => ipcRenderer.invoke("design:session-expand-to-group", request),
      setSessionGroup: (request) => ipcRenderer.invoke("design:session-group-set", request),
      reorderSession: (request) => ipcRenderer.invoke("design:session-reorder", request),
      setSessionPinned: (request) => ipcRenderer.invoke("design:session-pin", request),
      listGroupRoutes: (groupId) => ipcRenderer.invoke("design:group-routes-list", groupId),
      getGroupFlowMap: (groupId) => ipcRenderer.invoke("design:group-flow-map", groupId),
      resolveGroupRoute: (groupId, routePath) =>
        ipcRenderer.invoke("design:group-route-resolve", { groupId, routePath }),
      updateSessionRoute: (request) => ipcRenderer.invoke("design:session-route-update", request),
      exportGroupZip: (request) => ipcRenderer.invoke("design:group-export-zip", request),
      exportGroupFolder: (request) => ipcRenderer.invoke("design:group-export-folder", request),
      listGroupDeliverables: (groupId) => ipcRenderer.invoke("design:group-deliverables-list", groupId),
      startGate: (request) => ipcRenderer.invoke("design:gate-start", request) as Promise<DesignGateCheckpoint>,
      getGateCheckpoint: (sessionId: string, stage: DesignGateStage) =>
        ipcRenderer.invoke("design:gate-checkpoint-get", { sessionId, stage }) as Promise<DesignGateCheckpoint | null>,
      submitGateAnswer: (answer: Omit<DesignGateAnswer, "windowId">) =>
        ipcRenderer.invoke("design:gate-answer-submit", answer) as Promise<DesignGateCheckpoint>,
      cancelGate: (request: { sessionId: string; stage: DesignGateStage }) =>
        ipcRenderer.invoke("design:gate-cancel", request) as Promise<DesignGateCheckpoint>,
      removeGroup: (request) => ipcRenderer.invoke("design:group-delete", request),
      onGroupsChanged: (listener) => {
        const handler = (_event: unknown, change: Parameters<typeof listener>[0]) =>
          listener(change)
        ipcRenderer.on("design:groups-changed", handler)
        return () => ipcRenderer.removeListener("design:groups-changed", handler)
      },
      onGroupDeleteProgress: (listener) => {
        const handler = (_event: unknown, progress: Parameters<typeof listener>[0]) =>
          listener(progress)
        ipcRenderer.on("design:group-delete-progress", handler)
        return () => ipcRenderer.removeListener("design:group-delete-progress", handler)
      },
      openCommitReview: (request) =>
        ipcRenderer.invoke("design:session-commit-review-open", request),
      decideApproval: (request) => ipcRenderer.invoke("design:session-approval-decide", request),
      patchSettings: (request) => ipcRenderer.invoke("design:session-settings-patch", request),
      getSystemPromptPreview: (id) => ipcRenderer.invoke("design:session-prompt-preview", id),
      getSystemConstraints: (id) => ipcRenderer.invoke("design:session-constraints", id),
      inspectEditable: (id) => ipcRenderer.invoke("design:inspect-editable", id),
      edit: (id, command) => ipcRenderer.invoke("design:direct-edit", { id, command }),
      tweak: (id, command) => ipcRenderer.invoke("design:session-tweak", { id, command }),
      patchHistory: (id, operation, revision) =>
        ipcRenderer.invoke("design:patch-history", { id, operation, revision }),
      previewVisible: (id, runId, revision) =>
        ipcRenderer.invoke("design:preview-visible", { id, runId, revision }),
      migrate: (seeds) => ipcRenderer.invoke("design:sessions-migrate", seeds),
      list: () => ipcRenderer.invoke("design:sessions-list"),
      create: (seed) => ipcRenderer.invoke("design:session-create", seed),
      open: (id, options) => ipcRenderer.invoke("design:session-open", id, options),
      close: (id) => ipcRenderer.invoke("design:session-close", id),
      patch: (id, patch, meta) => ipcRenderer.invoke("design:session-patch", { id, patch, meta }),
      rename: (request) => ipcRenderer.invoke("design:session-rename", request),
      patchUi: (id, patch) => ipcRenderer.invoke("design:session-ui-patch", { id, patch }),
      start: (request) => ipcRenderer.invoke("design:session-start", request),
      setOutputMode: (id, mode) => ipcRenderer.invoke("design:session-output-mode", { id, mode }),
      saveBriefAnswer: (answer) => ipcRenderer.invoke("design:session-brief-answer", answer),
      confirmBrief: (command) => ipcRenderer.invoke("design:session-confirm-brief", command),
      stop: (id) => ipcRenderer.invoke("design:session-stop", id),
      setWorkspace: (id, workspaceParentPath, expectedWorkspaceRevision) =>
        ipcRenderer.invoke("design:session-workspace", {
          id,
          workspaceParentPath,
          expectedWorkspaceRevision
        }),
      useRequirementWorkspace: (request) =>
        ipcRenderer.invoke("design:session-requirement-workspace", request),
      retry: (id, requestId, expectedWorkspaceRevision) =>
        ipcRenderer.invoke("design:session-retry", { id, requestId, expectedWorkspaceRevision }),
      delete: (id) => ipcRenderer.invoke("design:session-delete", id),
      markRead: (id, seq) => ipcRenderer.invoke("design:session-read", { id, seq }),
      onChange: (listener) => {
        const handler = (_event: unknown, change: DesignSessionChange) => listener(change)
        ipcRenderer.on("design:sessions-changed", handler)
        return () => ipcRenderer.removeListener("design:sessions-changed", handler)
      },
      onCanvasPreviewMode: (listener) => {
        const handler = (_event: unknown, payload: { sessionId?: unknown; mode?: unknown }) => {
          if ((payload.mode === "preview" || payload.mode === "editor") && typeof payload.sessionId === "string")
            listener({ sessionId: payload.sessionId, mode: payload.mode })
        }
        ipcRenderer.on("design:canvas-preview-mode", handler)
        return () => ipcRenderer.removeListener("design:canvas-preview-mode", handler)
      }
    } satisfies DesignSessionApi & DesignGroupApi,
    generate: (
      sessionId: string,
      prompt: string,
      onEvent: (event: {
        type: string
        token?: string
        html?: string
        error?: string
        errorCode?: string
        preserveGate?: boolean
        event?: unknown
        artifactPath?: string
        metadata?: unknown
      }) => void,
      modelId?: string,
      history?: Array<{ role: "user" | "assistant"; content: string }>,
      tabId?: string
    ): (() => void) => {
      const channel = `design:stream:${sessionId}`
      const handler = (
        _: unknown,
        data: {
          type: string
          token?: string
          html?: string
          error?: string
          errorCode?: string
          preserveGate?: boolean
          event?: unknown
          artifactPath?: string
          metadata?: unknown
        }
      ): void => {
        onEvent(data)
        if (data.type === "done" || data.type === "error" || data.type === "cancelled") {
          if (data.type === "error" && !data.preserveGate && data.errorCode !== "design-gate-pending") {
            ipcRenderer.invoke("design:cancel", sessionId).catch(() => undefined)
          }
          ipcRenderer.removeListener(channel, handler)
        }
      }
      ipcRenderer.on(channel, handler)
      ipcRenderer.send("design:generate", { sessionId, prompt, modelId, history, tabId })
      return () => ipcRenderer.removeListener(channel, handler)
    },
    storeHtml: (tabId: string, html: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke("design:store-html", tabId, html),
    projectedCanvasFile: (sessionId: string): Promise<string> =>
      ipcRenderer.invoke("design:canvas-projected-file", sessionId),
    saveArtifact: (
      tabId: string,
      html: string,
      workspacePath?: string,
      metadata?: Record<string, unknown>,
      workspaceGuard?: import("../shared/managed-design-session").DesignWorkspaceGuard
    ): Promise<{ success: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke("design:save-artifact", {
        tabId,
        html,
        workspacePath,
        metadata,
        workspaceGuard
      }) as Promise<{
        success: boolean
        filePath?: string
        error?: string
      }>,
    saveArtifactFile: (
      filePath: string,
      html: string,
      workspacePath?: string,
      metadata?: Record<string, unknown>,
      workspaceGuard?: import("../shared/managed-design-session").DesignWorkspaceGuard
    ): Promise<{ success: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke("design:save-artifact-file", {
        filePath,
        html,
        workspacePath,
        metadata,
        workspaceGuard
      }) as Promise<{
        success: boolean
        filePath?: string
        error?: string
      }>,
    importFromUrl: ((request) =>
      ipcRenderer.invoke(
        "design:import-url",
        request
      )) satisfies DesignUrlImportApi["importFromUrl"],
    cancelUrlImport: ((requestId) =>
      ipcRenderer.invoke(
        "design:cancel-url-import",
        requestId
      )) satisfies DesignUrlImportApi["cancelUrlImport"],
    finishUrlImport: ((requestId, keep) =>
      ipcRenderer.invoke(
        "design:finish-url-import",
        requestId,
        keep
      )) satisfies DesignUrlImportApi["finishUrlImport"],
    commitUrlImport: ((requestId, commit) =>
      ipcRenderer.invoke(
        "design:commit-url-import",
        requestId,
        commit
      )) satisfies DesignUrlImportApi["commitUrlImport"],
    prepareUrlImportForEditing: ((requestId, sessionId) =>
      ipcRenderer.invoke(
        "design:prepare-url-import-for-editing",
        requestId,
        sessionId
      )) satisfies DesignUrlImportApi["prepareUrlImportForEditing"],
    openImportBrowser: ((url) =>
      ipcRenderer.invoke(
        "design:open-import-browser",
        url
      )) satisfies DesignUrlImportApi["openImportBrowser"],
    controlImportInteractions: ((action) =>
      ipcRenderer.invoke(
        "design:control-import-interactions",
        action
      )) satisfies DesignUrlImportApi["controlImportInteractions"],
    onUrlImportProgress: ((callback) => {
      const listener = (_event: unknown, progress: Parameters<typeof callback>[0]) =>
        callback(progress)
      ipcRenderer.on("design:import-url-progress", listener)
      return () => ipcRenderer.removeListener("design:import-url-progress", listener)
    }) satisfies DesignUrlImportApi["onUrlImportProgress"],
    stageImportPackage: (request: DesignPackageStageRequest): Promise<DesignPackageStageResult> =>
      ipcRenderer.invoke("design:stage-import-package", request),
    cancelImportPackage: (stageId: string): Promise<{ canceled: boolean }> =>
      ipcRenderer.invoke("design:cancel-import-package", { stageId }),
    commitImportPackageBatch: (
      params: DesignPackageBatchCommitParams
    ): Promise<DesignPackageBatchResult> =>
      ipcRenderer.invoke("design:commit-import-package-batch", params),
    onImportPackageProgress: (listener: (progress: DesignPackageImportProgress) => void) => {
      const handler = (_event: unknown, progress: DesignPackageImportProgress) => listener(progress)
      ipcRenderer.on("design:import-package-progress", handler)
      return () => ipcRenderer.removeListener("design:import-package-progress", handler)
    },
    commitImportPackage: (
      params: DesignPackageCommitParams
    ): Promise<{
      success: boolean
      snapshot?: DesignSessionSnapshot
      artifactPackage?: DesignArtifactPackageRef | null
      missingAssets?: string[]
      outOfScopeAssets?: string[]
      warnings?: string[]
      error?: string
    }> => ipcRenderer.invoke("design:commit-import-package", params),
    importPageAssets: (request: DesignImportPageAssetsRequest) =>
      ipcRenderer.invoke(
        "design:import-page-assets",
        request
      ) as Promise<DesignImportPageAssetsResult>,
    readRequirementDesignPage: (
      request: DesignRequirementPageRequest
    ): Promise<DesignRequirementPageResult> =>
      ipcRenderer.invoke("design:read-requirement-design-page", request),
    recoverRequirementBaseline: (
      request: DesignRequirementBaselineRecoveryRequest
    ): Promise<DesignRequirementBaselineRecoveryResult> =>
      ipcRenderer.invoke("design:recover-requirement-baseline", request),
    acquirePreviewUrl: (
      sessionId: string,
      kind: "canvas" | "draft",
      runId?: string,
      variationId?: DesignPreviewVariationId,
      search?: string,
      hash?: string
    ): Promise<{
      success: boolean
      ticket?: DesignAssetPreviewTicket
      error?: string
      }> => ipcRenderer.invoke("design:acquire-preview-url", { sessionId, kind, runId, variationId, search, hash }),
    releasePreviewUrl: (token: string): Promise<{ released: boolean }> =>
      ipcRenderer.invoke("design:release-preview-url", { token }),
    transferDraftAttachments: (draftId: string, sessionId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke("design:transfer-draft-attachments", { draftId, sessionId }),
    readAttachmentImage: (sessionId: string, attachmentId: string): Promise<{ base64: string; mimeType: string }> =>
      ipcRenderer.invoke("design:read-attachment-image", { sessionId, attachmentId }),
    syncContextFiles: (params: {
      workspacePath?: string
      expectedWorkspaceRevision?: number
      designSessionId?: string
      kind: "attachments" | "code"
      files: Array<{ filename: string; sourcePath?: string; attachmentId?: string; attachmentScope?: "design" | "design-draft"; content?: string }>
    }): Promise<{
      success: boolean
      dirPath?: string
      files?: Array<{ sourcePath: string; targetPath: string; filename: string }>
      error?: string
    }> =>
      ipcRenderer.invoke("design:sync-context-files", params) as Promise<{
        success: boolean
        dirPath?: string
        files?: Array<{ sourcePath: string; targetPath: string; filename: string }>
        error?: string
      }>,
    readArtifact: (
      tabId: string,
      workspacePath?: string
    ): Promise<{ success: boolean; filePath?: string; html?: string; error?: string }> =>
      ipcRenderer.invoke("design:read-artifact", { tabId, workspacePath }) as Promise<{
        success: boolean
        filePath?: string
        html?: string
        error?: string
      }>,
    readArtifactFile: (
      filePath: string,
      workspacePath?: string
    ): Promise<{ success: boolean; filePath?: string; html?: string; error?: string }> =>
      ipcRenderer.invoke("design:read-artifact-file", { filePath, workspacePath }) as Promise<{
        success: boolean
        filePath?: string
        html?: string
        error?: string
      }>,
    getArtifactPackageInfo: (
      filePath: string,
      workspacePath?: string,
      sessionId?: string
    ): Promise<{
      success: boolean
      filePath?: string
      dirPath?: string
      entryRelativePath?: string
      relatedFileCount?: number
      isPackage?: boolean
      error?: string
    }> =>
      ipcRenderer.invoke("design:get-artifact-package-info", {
        filePath,
        workspacePath,
        sessionId
      }) as Promise<{
        success: boolean
        filePath?: string
        dirPath?: string
        entryRelativePath?: string
        relatedFileCount?: number
        isPackage?: boolean
        error?: string
      }>,
    exportArtifactPackage: (
      filePath: string,
      workspacePath?: string,
      options?: { sessionId?: string; suggestedName?: string; saveDialog?: boolean }
    ): Promise<{
      success: boolean
      fileName?: string
      savedPath?: string
      canceled?: boolean
      buffer?: ArrayBuffer
      relatedFileCount?: number
      error?: string
    }> =>
      ipcRenderer.invoke("design:export-artifact-package", {
        filePath,
        workspacePath,
        ...options
      }) as Promise<{
        success: boolean
        fileName?: string
        savedPath?: string
        canceled?: boolean
        buffer?: ArrayBuffer
        relatedFileCount?: number
        error?: string
      }>,
    listSystems: (): Promise<DesignSystemInfo[]> => ipcRenderer.invoke("design:list-systems"),
    listTemplates: (): Promise<DesignTemplateInfo[]> => ipcRenderer.invoke("design:list-templates"),
    /**
     * Full Agent Runtime path — gives Design access to Skills, MCP tools,
     * Hooks, Approvals and context summarisation.
     * Uses tabId as the LangGraph thread ID so multi-turn is handled natively
     * by the checkpoint store (no manual apiHistory management needed).
     */
    agentGenerate: (
      sessionId: string,
      prompt: string,
      onEvent: (event: {
        type: string
        token?: string
        html?: string
        error?: string
        event?: unknown
        artifactPath?: string
        metadata?: unknown
      }) => void,
      tabId: string,
      modelId?: string,
      imageData?: string,
      mimeType?: string,
      currentHtml?: string,
      skill?: { name: string; path: string },
      workspacePath?: string,
      artifactId?: string,
      sourceArtifactPath?: string,
      designSessionId?: string,
      designSystemId?: string,
      attachmentImageIds?: string[]
    ): (() => void) => {
      const channel = `design:stream:${sessionId}`
      const handler = (
        _: unknown,
        data: {
          type: string
          token?: string
          html?: string
          error?: string
          errorCode?: string
          preserveGate?: boolean
          event?: unknown
          artifactPath?: string
          metadata?: unknown
        }
      ): void => {
        onEvent(data)
        if (data.type === "done" || data.type === "error" || data.type === "cancelled") {
          if (data.type === "error" && !data.preserveGate && data.errorCode !== "design-gate-pending") {
            ipcRenderer.invoke("design:cancel", sessionId).catch(() => undefined)
          }
          ipcRenderer.removeListener(channel, handler)
        }
      }
      ipcRenderer.on(channel, handler)
      ipcRenderer.send("design:agent-generate", {
        sessionId,
        prompt,
        modelId,
        tabId,
        imageData,
        mimeType,
        currentHtml,
        skill,
        workspacePath,
        artifactId,
        sourceArtifactPath,
        designSessionId,
        designSystemId,
        attachmentImageIds
      })
      return () => ipcRenderer.removeListener(channel, handler)
    },
    askQuestions: (
      sessionId: string,
      prompt: string,
      onEvent: (event: {
        type: string
        question?: unknown
        questions?: unknown[]
        error?: string
        errorCode?: string
        preserveGate?: boolean
      }) => void,
      modelId?: string,
      designSystemId?: string,
      attachmentImageIds?: string[]
    ): (() => void) => {
      const channel = `design:questions:${sessionId}`
      const handler = (
        _: unknown,
        data: {
          type: string
          question?: unknown
          questions?: unknown[]
          error?: string
          errorCode?: string
          preserveGate?: boolean
        }
      ): void => {
        onEvent(data)
        if (data.type === "done" || data.type === "error" || data.type === "cancelled") {
          if (data.type === "error" && !data.preserveGate && data.errorCode !== "design-gate-pending") {
            ipcRenderer.invoke("design:cancel", sessionId).catch(() => undefined)
          }
          ipcRenderer.removeListener(channel, handler)
        }
      }
      ipcRenderer.on(channel, handler)
      ipcRenderer.send("design:ask-questions", { sessionId, prompt, modelId, designSystemId, attachmentImageIds })
      return () => ipcRenderer.removeListener(channel, handler)
    },
    generateFromImage: (
      sessionId: string,
      prompt: string,
      imageData: string,
      mimeType: string,
      onEvent: (event: { type: string; token?: string; html?: string; error?: string }) => void,
      modelId?: string,
      designSystemId?: string
    ): (() => void) => {
      const channel = `design:image-stream:${sessionId}`
      const handler = (
        _: unknown,
        data: { type: string; token?: string; html?: string; error?: string }
      ): void => {
        onEvent(data)
        if (data.type === "done" || data.type === "error" || data.type === "cancelled") {
          if (data.type === "error") {
            ipcRenderer.invoke("design:cancel", sessionId).catch(() => undefined)
          }
          ipcRenderer.removeListener(channel, handler)
        }
      }
      ipcRenderer.on(channel, handler)
      ipcRenderer.send("design:generate-from-image", {
        sessionId,
        prompt,
        imageData,
        mimeType,
        modelId,
        designSystemId
      })
      return () => ipcRenderer.removeListener(channel, handler)
    },
    cancel: (sessionId: string): Promise<void> => ipcRenderer.invoke("design:cancel", sessionId),
    saveVariant: (variantId: string, html: string): Promise<{ filePath: string }> =>
      ipcRenderer.invoke("design:save-variant", variantId, html)
  },
  designMarket: {
    getActor: (() =>
      ipcRenderer.invoke("design-market:get-actor")) satisfies DesignMarketApi["getActor"],
    listCatalog: ((query) =>
      ipcRenderer.invoke(
        "design-market:list-catalog",
        query
      )) satisfies DesignMarketApi["listCatalog"],
    getSystemDetail: ((systemId) =>
      ipcRenderer.invoke(
        "design-market:get-system-detail",
        systemId
      )) satisfies DesignMarketApi["getSystemDetail"],
    getTemplateDetail: ((templateId) =>
      ipcRenderer.invoke(
        "design-market:get-template-detail",
        templateId
      )) satisfies DesignMarketApi["getTemplateDetail"],
    listMyUploads: (() =>
      ipcRenderer.invoke(
        "design-market:list-my-uploads"
      )) satisfies DesignMarketApi["listMyUploads"],
    listDownloaded: (() =>
      ipcRenderer.invoke(
        "design-market:list-downloaded"
      )) satisfies DesignMarketApi["listDownloaded"],
    extractPalette: ((markdown) =>
      ipcRenderer.invoke(
        "design-market:extract-palette",
        markdown
      )) satisfies DesignMarketApi["extractPalette"],
    pickSystemMarkdownFile: (() =>
      ipcRenderer.invoke(
        "design-market:pick-system-markdown"
      )) satisfies DesignMarketApi["pickSystemMarkdownFile"],
    createSystemDraft: ((input) =>
      ipcRenderer.invoke(
        "design-market:create-system-draft",
        input
      )) satisfies DesignMarketApi["createSystemDraft"],
    createSystemDraftFromLocal: ((localSystemId) =>
      ipcRenderer.invoke(
        "design-market:create-system-draft-from-local",
        localSystemId
      )) satisfies DesignMarketApi["createSystemDraftFromLocal"],
    saveSystemDraft: ((input) =>
      ipcRenderer.invoke(
        "design-market:save-system-draft",
        input
      )) satisfies DesignMarketApi["saveSystemDraft"],
    discardSystemDraft: ((systemId) =>
      ipcRenderer.invoke(
        "design-market:discard-system-draft",
        systemId
      )) satisfies DesignMarketApi["discardSystemDraft"],
    publishSystem: ((input) =>
      ipcRenderer.invoke(
        "design-market:publish-system",
        input
      )) satisfies DesignMarketApi["publishSystem"],
    setSystemStatus: ((systemId, status) =>
      ipcRenderer.invoke(
        "design-market:set-system-status",
        systemId,
        status
      )) satisfies DesignMarketApi["setSystemStatus"],
    deleteSystem: ((systemId) =>
      ipcRenderer.invoke(
        "design-market:delete-system",
        systemId
      )) satisfies DesignMarketApi["deleteSystem"],
    pickAndStageTemplatePackage: ((source) =>
      ipcRenderer.invoke(
        "design-market:pick-and-stage-template",
        source
      )) satisfies DesignMarketApi["pickAndStageTemplatePackage"],
    stageLocalTemplatePackage: ((reference) =>
      ipcRenderer.invoke(
        "design-market:stage-local-template",
        reference
      )) satisfies DesignMarketApi["stageLocalTemplatePackage"],
    pickManualCoverImage: (() =>
      ipcRenderer.invoke(
        "design-market:pick-manual-cover"
      )) satisfies DesignMarketApi["pickManualCoverImage"],
    createTemplateDraft: ((input) =>
      ipcRenderer.invoke(
        "design-market:create-template-draft",
        input
      )) satisfies DesignMarketApi["createTemplateDraft"],
    saveTemplateDraft: ((input) =>
      ipcRenderer.invoke(
        "design-market:save-template-draft",
        input
      )) satisfies DesignMarketApi["saveTemplateDraft"],
    discardTemplateDraft: ((templateId) =>
      ipcRenderer.invoke(
        "design-market:discard-template-draft",
        templateId
      )) satisfies DesignMarketApi["discardTemplateDraft"],
    publishTemplate: ((input) =>
      ipcRenderer.invoke(
        "design-market:publish-template",
        input
      )) satisfies DesignMarketApi["publishTemplate"],
    setTemplateStatus: ((templateId, status) =>
      ipcRenderer.invoke(
        "design-market:set-template-status",
        templateId,
        status
      )) satisfies DesignMarketApi["setTemplateStatus"],
    deleteTemplate: ((templateId) =>
      ipcRenderer.invoke(
        "design-market:delete-template",
        templateId
      )) satisfies DesignMarketApi["deleteTemplate"],
    setTemplateVisibilityBySystemOwner: ((templateId, visibility, reason) =>
      ipcRenderer.invoke(
        "design-market:set-template-visibility",
        templateId,
        visibility,
        reason
      )) satisfies DesignMarketApi["setTemplateVisibilityBySystemOwner"],
    adminTakedown: ((kind, assetId, reason) =>
      ipcRenderer.invoke(
        "design-market:admin-takedown",
        kind,
        assetId,
        reason
      )) satisfies DesignMarketApi["adminTakedown"],
    adminRestore: ((kind, assetId, reason) =>
      ipcRenderer.invoke(
        "design-market:admin-restore",
        kind,
        assetId,
        reason
      )) satisfies DesignMarketApi["adminRestore"],
    planDownload: ((kind, assetId, versionId, selectedLocalSystemId) =>
      ipcRenderer.invoke(
        "design-market:plan-download",
        kind,
        assetId,
        versionId,
        selectedLocalSystemId
      )) satisfies DesignMarketApi["planDownload"],
    downloadSystem: ((systemId, versionId) =>
      ipcRenderer.invoke(
        "design-market:download-system",
        systemId,
        versionId
      )) satisfies DesignMarketApi["downloadSystem"],
    downloadTemplate: ((templateId, versionId, selectedLocalSystemId) =>
      ipcRenderer.invoke(
        "design-market:download-template",
        templateId,
        versionId,
        selectedLocalSystemId
      )) satisfies DesignMarketApi["downloadTemplate"],
    cancelDownload: ((downloadKey) =>
      ipcRenderer.invoke(
        "design-market:cancel-download",
        downloadKey
      )) satisfies DesignMarketApi["cancelDownload"],
    countAffectedTemplatesForSystemRemoval: ((localSystemId) =>
      ipcRenderer.invoke(
        "design-market:count-affected-templates",
        localSystemId
      )) satisfies DesignMarketApi["countAffectedTemplatesForSystemRemoval"],
    removeSystemFromPicker: ((localSystemId) =>
      ipcRenderer.invoke(
        "design-market:remove-system",
        localSystemId
      )) satisfies DesignMarketApi["removeSystemFromPicker"],
    restoreSystemToPicker: ((localSystemId) =>
      ipcRenderer.invoke(
        "design-market:restore-system",
        localSystemId
      )) satisfies DesignMarketApi["restoreSystemToPicker"],
    removeTemplateFromPicker: ((localTemplateId) =>
      ipcRenderer.invoke(
        "design-market:remove-template",
        localTemplateId
      )) satisfies DesignMarketApi["removeTemplateFromPicker"],
    restoreTemplateToPicker: ((localTemplateId) =>
      ipcRenderer.invoke(
        "design-market:restore-template",
        localTemplateId
      )) satisfies DesignMarketApi["restoreTemplateToPicker"],
    uninstallSystem: ((localSystemId) =>
      ipcRenderer.invoke(
        "design-market:uninstall-system",
        localSystemId
      )) satisfies DesignMarketApi["uninstallSystem"],
    uninstallTemplate: ((localTemplateId) =>
      ipcRenderer.invoke(
        "design-market:uninstall-template",
        localTemplateId
      )) satisfies DesignMarketApi["uninstallTemplate"],
    copySystemToLocal: ((localSystemId) =>
      ipcRenderer.invoke(
        "design-market:copy-system-local",
        localSystemId
      )) satisfies DesignMarketApi["copySystemToLocal"],
    copyTemplateToLocal: ((localTemplateId) =>
      ipcRenderer.invoke(
        "design-market:copy-template-local",
        localTemplateId
      )) satisfies DesignMarketApi["copyTemplateToLocal"],
    previewDownloadedTemplate: ((localTemplateId, entryPath) =>
      ipcRenderer.invoke(
        "design-market:preview-downloaded-template",
        localTemplateId,
        entryPath
      )) satisfies DesignMarketApi["previewDownloadedTemplate"],
    onDownloadProgress: ((callback) => {
      const listener = (_event: Electron.IpcRendererEvent, event: Parameters<typeof callback>[0]) =>
        callback(event)
      ipcRenderer.on(DESIGN_MARKET_DOWNLOAD_PROGRESS, listener)
      return () => ipcRenderer.removeListener(DESIGN_MARKET_DOWNLOAD_PROGRESS, listener)
    }) satisfies DesignMarketApi["onDownloadProgress"]
  },
  requirements: requirementsApi,
  app: {
    restart: (): Promise<void> => ipcRenderer.invoke("app:restart") as Promise<void>
  },
  update: {
    check: (): Promise<
      | { hasUpdate: false; source?: UpdateSourceInfo | null }
      | {
          hasUpdate: true
          version: string
          targetVersion: string
          updateType: string
          releaseNotes: string
          size: number
          mandatory: boolean
          currentStatus?: string
          currentProgress?: {
            percent: number
            transferred: number
            total: number
            speed: string
            phase: "downloading" | "verifying" | "extracting"
            message: string
          } | null
          currentError?: string | null
          source?: UpdateSourceInfo | null
        }
    > => ipcRenderer.invoke("update:check"),
    download: (): Promise<{ success: boolean }> => ipcRenderer.invoke("update:download"),
    install: (): Promise<void> => ipcRenderer.invoke("update:install"),
    dismiss: (): Promise<{ success: boolean }> => ipcRenderer.invoke("update:dismiss"),
    rollback: (): Promise<void> => ipcRenderer.invoke("update:rollback"),
    getStatus: (): Promise<{
      status: string
      update: {
        version: string
        targetVersion: string
        updateType: string
        releaseNotes: string
        size: number
        mandatory: boolean
      } | null
      progress: {
        percent: number
        transferred: number
        total: number
        speed: string
        phase: "downloading" | "verifying" | "extracting"
        message: string
      } | null
      errorMessage: string | null
      canRollback: boolean
      source: UpdateSourceInfo | null
    }> => ipcRenderer.invoke("update:get-status"),
    getStartupResult: (): Promise<{ updatedFrom?: string; updatedTo?: string }> =>
      ipcRenderer.invoke("update:get-startup-result"),
    onAvailable: (
      callback: (info: {
        version: string
        targetVersion: string
        updateType: string
        releaseNotes: string
        size: number
        mandatory: boolean
        autoDownloading?: boolean
        source?: UpdateSourceInfo | null
      }) => void
    ) => {
      const wrapper = (_event: unknown, info: Parameters<typeof callback>[0]): void =>
        callback(info)
      ipcRenderer.on("update:available", wrapper)
      return () => ipcRenderer.removeListener("update:available", wrapper)
    },
    onProgress: (
      callback: (progress: {
        percent: number
        transferred: number
        total: number
        speed: string
        phase: "downloading" | "verifying" | "extracting"
        message: string
      }) => void
    ) => {
      const wrapper = (_event: unknown, progress: Parameters<typeof callback>[0]): void =>
        callback(progress)
      ipcRenderer.on("update:progress", wrapper)
      return () => ipcRenderer.removeListener("update:progress", wrapper)
    },
    onDownloaded: (
      callback: (info: {
        version: string
        targetVersion: string
        updateType: string
        releaseNotes?: string
        size?: number
        mandatory?: boolean
        source?: UpdateSourceInfo | null
      }) => void
    ) => {
      const wrapper = (_event: unknown, info: Parameters<typeof callback>[0]): void =>
        callback(info)
      ipcRenderer.on("update:downloaded", wrapper)
      return () => ipcRenderer.removeListener("update:downloaded", wrapper)
    },
    onError: (callback: (err: { message: string; silent?: boolean }) => void) => {
      const wrapper = (_event: unknown, err: Parameters<typeof callback>[0]): void => callback(err)
      ipcRenderer.on("update:error", wrapper)
      return () => ipcRenderer.removeListener("update:error", wrapper)
    }
  },
  gitPanel: {
    getCommitHistory: (
      threadId: string,
      options?: GitPanelOperationOptions
    ): Promise<{
      success: boolean
      projectPath: string | null
      records: GitCommitHistoryRecord[]
      error?: string
    }> =>
      ipcRenderer.invoke("git-panel:getCommitHistory", { threadId, options }) as Promise<{
        success: boolean
        projectPath: string | null
        records: GitCommitHistoryRecord[]
        error?: string
      }>
  },
  git: {
    currentBranch: (cwd?: string, forSwitcher?: true): Promise<GitCurrentBranchResult> =>
      ipcRenderer.invoke("git:currentBranch", cwd, forSwitcher),
    cancelBranchProbe: (): Promise<void> => ipcRenderer.invoke("git:cancelBranchProbe"),
    readBranchHead: (gitDir: string): Promise<string | null | undefined> =>
      ipcRenderer.invoke("git:readBranchHead", gitDir),
    cancelBranchHead: (): Promise<void> => ipcRenderer.invoke("git:cancelBranchHead"),
    cancelCommitGraph: (): Promise<void> => ipcRenderer.invoke("git:cancelCommitGraph"),
    getCommitGraph: (
      cwd?: string,
      skip = 0,
      snapshot?: string,
      forDialog?: true
    ): Promise<GitGraphPage> =>
      ipcRenderer.invoke("git:getCommitGraph", { cwd, skip, snapshot, forDialog }),
    cancelBranchList: (): Promise<void> => ipcRenderer.invoke("git:cancelBranchList"),
    listBranches: (
      cwd?: string,
      options?: { refreshRemote?: boolean }
    ): Promise<GitBranchListResult> =>
      ipcRenderer.invoke("git:listBranches", {
        cwd,
        refreshRemote: Boolean(options?.refreshRemote),
        forBranchMenu: true
      }),
    listBranchMenu: (
      cwd?: string,
      options?: { refreshRemote?: boolean; paged?: true }
    ): Promise<GitBranchMenuResult> =>
      ipcRenderer.invoke("git:listBranches", {
        cwd,
        refreshRemote: Boolean(options?.refreshRemote),
        forBranchMenu: true,
        format: "menu",
        paged: options?.paged
      }),
    readBranchMenuPage: (cursor: GitBranchMenuCursor): Promise<GitBranchMenuPage> =>
      ipcRenderer.invoke("git:readBranchMenuPage", cursor),
    getChangedFileCount: (cwd?: string, branch?: string | null): Promise<number> =>
      ipcRenderer.invoke("git:getChangedFileCount", cwd, branch),
    switchBranch: (
      branch: string,
      cwd?: string,
      kind?: GitBranchKind
    ): Promise<GitBranchMutationResult> =>
      ipcRenderer.invoke("git:switchBranch", { branch, cwd, kind }),
    createBranch: (branch: string, cwd?: string): Promise<GitBranchMutationResult> =>
      ipcRenderer.invoke("git:createBranch", { branch, cwd })
  }
}

// Use `contextBridge` APIs to expose Electron APIs to renderer
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld("electron", electronAPI)
    contextBridge.exposeInMainWorld("api", api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
