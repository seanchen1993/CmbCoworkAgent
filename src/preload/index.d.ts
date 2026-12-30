import type { DocumentTools } from "../shared/model-catalog"
import type { BotTraceAttribution } from "../shared/bots/telemetry"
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
import type { ImageInputLimits } from "../shared/chat-image-budget"
import type { SidebarGuard, SidebarIdentity, SidebarQuery, SidebarWrite, SidebarPreferences } from "../shared/chat-sidebar"
import type { ManualCompactionRequest, ManualCompactionResult } from "../shared/context-compaction-events"
import type { CommitPushAdminApi } from "../shared/dashboard-commit-push"
import type { DesignCanvasApi } from "../shared/design-canvas"
import type {
  CanvasPluginPermission,
  CanvasPluginRecord,
  CanvasPluginStateEvent
} from "../shared/design-canvas-plugin"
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
  DesignSessionSnapshot
} from "../shared/managed-design-session"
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
import type { DesignMarketApi } from "../shared/design-market"
import type { DesignSystemLibraryApi, DesignSystemInfo } from "../shared/design-system"
import type { MarketSkillCatalogPage } from "../shared/market-skill-catalog"
import type { ProjectAgentRunListener } from "../shared/project-agent-run"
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
import type { ProjectAttentionSortKey } from "../shared/project-attention"
import type { ProjectCodeTraceRequest, ProjectCodeTracePage } from "../shared/project-code-trace"
import type {
  EfficiencyDevComputeResult,
  EfficiencyPluginFilter
} from "../shared/dashboard-efficiency-compute"
import type { DashboardToolUsageCoverage } from "../shared/dashboard-tool-usage"
import type { DashboardBotTracePage, DashboardTraceCursor, DashboardThreadPageRequest, DashboardThreadTraceScope } from "../shared/dashboard-thread-trace-scope"
import type { DashboardKnowledgeCommitRate } from "../shared/dashboard-knowledge-commit-rate"
import type {
  AppNotification,
  AppDecisionInput,
  AppDecisionResult
} from "../shared/app-notifications"
import type { SubagentExportTarget } from "../shared/subagent-session-export"
import type { UiGuideConfig, UiGuideState } from "../shared/ui-guides"
import type { UpdateSourceInfo } from "../main/updater/channel-config"
import type { RequirementsApi } from "./requirements-api-types"
import type {
  WorkflowWorktreeAction,
  WorkflowWorktreeActionResponse
} from "../main/ipc/workflow-worktree-payload"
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
  HookLoggingConfig,
  PluginHookMetadata,
  PluginDetail,
  PluginMetadata,
  SkillHookMetadata,
  HookCatalogPage,
  HookCatalogPageInput,
  SkillPluginCatalogPage,
  SkillPluginCatalogPageInput,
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
import type {
  MarketSkillShortcutBinding,
  MarketSkillShortcutResult,
  MarketSkillShortcutSelection,
  MarketSkillShortcutSkillState
} from "../shared/market-skill-shortcut"
import { UserInfoConfig } from "../main/storage"
import type { HookConfig, HookUpsert } from "../main/hooks/types"
import type {
  ManagedSavedCodeExecTool,
  SavedCodeExecPreviewPayload,
  SavedCodeExecPreviewResult,
  SavedCodeExecRewritePayload,
  SavedCodeExecRewriteResult,
  SavedCodeExecToolUpdatePayload
} from "../main/ipc/code-exec-tools"
import type { CoordinatorWorkerSnapshot } from "../main/agent/coordinator-worker-manager"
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
  ManagedAutoSendStreamStartEvent,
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
  ManagedRunThreadCreatedEvent,
  HarnessBoardCatalogPageInput,
  HarnessCatalogRequestScope,
  HarnessBoardCatalogPageResult
} from "../shared/harness-board-types"
import type {
  KnowledgeBaseListResult,
  KnowledgeBaseSyncResult,
  KnowledgeGitLogin,
  KnowledgeDepositionWorkspace
} from "../shared/knowledge-base-types"
import type {
  ProjectMetricFilters,
  ProjectMetricGroup,
  ProjectMetricGroupOptions,
  DashboardOrgScope,
  DashboardPluginScope,
  DashboardOverviewTab,
  ProjectMetricListOptions,
  ProjectMetricProjectsData,
  ProjectMetricOverviewData,
  ProjectMetricComparisonData,
  ProjectMetricTrendData,
  ProjectMetricTrendFilters
} from "../shared/project-metrics"
import type {
  FeatureDeliveryFilters,
  FeatureDeliveryOrgOptions,
  FeatureDeliveryPage
} from "../shared/feature-delivery"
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
import type { TaskCardsListResult, TaskCardsQuery } from "../shared/task-card-types"
import type { LocalGenAdoptionLines } from "../shared/adoption-trace-types"
import type { WorkspaceFilesChangedPayload } from "../shared/workspace-files-changed"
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
import type { BrowserApi } from "./browser"
import type {
  CloseToTrayPromptAction,
  CloseToTrayPromptEvent,
  WindowCloseBehavior
} from "../shared/close-to-tray"
import type { StartupView } from "../shared/startup-view"
import type { NewThreadModelPriority } from "../shared/new-thread-model-priority"
import type {
  AgentRuntimeSettings,
  AgentToolStrategy,
  DecisionFeatures
} from "../shared/agent-runtime-limits"
import type { ModelRetrySettings } from "../shared/model-retry-settings"

interface ElectronAPI {
  openExternal: (url: string) => Promise<void>
  openManagedLink: (id: "skillEvalDoc" | "knowledgeGuide") => Promise<void>
  openLoginWindow: () => void
  closeLoginWindow: () => void
  openLoginPage: () => void
  closeLoginPage: () => void
  onCloseToTrayPrompt: (callback: (request: CloseToTrayPromptEvent) => void) => () => void
  respondCloseToTrayPrompt: (
    requestId: number,
    action: CloseToTrayPromptAction,
    rememberChoice?: boolean
  ) => void
  getWindowCloseBehavior: () => Promise<WindowCloseBehavior>
  setWindowCloseBehavior: (behavior: WindowCloseBehavior) => Promise<WindowCloseBehavior>
  onWindowCloseBehaviorChanged: (callback: (behavior: WindowCloseBehavior) => void) => () => void
  onFileProgramStep: (listener: (event:{threadId:string; id:string; step:string; started:number}) => void) => () => void
  downloadFileProgram: (id: string) => Promise<string>
  fileProgramAvailable: () => Promise<boolean>
  fileProgram: (id: string, op: "cancel" | "select" | "generate", model: string, prompt: string) => Promise<string>
  getStartupView: () => Promise<StartupView>
  setStartupView: (view: StartupView) => Promise<StartupView>
  getNewThreadModelPriority: () => Promise<NewThreadModelPriority>
  setNewThreadModelPriority: (value: NewThreadModelPriority) => Promise<NewThreadModelPriority>
  getGitChangeNoticeEnabled: () => Promise<boolean>
  setGitChangeNoticeEnabled: (enabled: boolean) => Promise<boolean>
  getAgentRuntimeSettings: () => Promise<AgentRuntimeSettings>
  getModelRetrySettings: () => Promise<ModelRetrySettings>
  setModelRetrySettings: (value: ModelRetrySettings) => Promise<ModelRetrySettings>
  setGarbledGuardEnabled: (value: boolean) => Promise<boolean>
  setRepetitionGuardEnabled: (value: boolean) => Promise<boolean>
  setAgentToolStrategy: (value: AgentToolStrategy) => Promise<AgentRuntimeSettings>
  setDecisionFeatures: (value: DecisionFeatures) => Promise<AgentRuntimeSettings>
  setAgentRuntimeRecursionLimit: (value: number) => Promise<AgentRuntimeSettings>
  setWorkflowWorktreeTimeoutMinutes: (value: number) => Promise<AgentRuntimeSettings>
  setWorkflowWorktreeRemoveTimeoutMinutes: (value: number) => Promise<AgentRuntimeSettings>
  onNotifyMsg: (callback: (msg: string) => void) => () => void
  ipcRenderer: {
    send: (channel: string, ...args: unknown[]) => void
    on: (channel: string, listener: (...args: unknown[]) => void) => () => void
    once: (channel: string, listener: (...args: unknown[]) => void) => void
    invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  }
  process: {
    platform: NodeJS.Platform
    versions: NodeJS.ProcessVersions
  }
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

interface DashboardTraceNode {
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
}

interface DashboardTraceDetail extends Partial<BotTraceAttribution> {
  threadSkillUsage?: import("../shared/dashboard-thread-skills").DashboardThreadSkill[]
  threadSkillUsageError?: string
  traceId: string
  threadId: string
  startedAt: string
  endedAt?: string
  durationMs: number
  userMessage: string
  sapId?: string
  ystId?: string
  userName?: string
  orgName?: string
  userIp?: string
  modelId?: string
  modelName?: string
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
  harnessProjectId?: string
  harnessFeatureSlug?: string
  harnessNodeName?: string
  harnessNodeStatus?: string
  outcome: string
  totalToolCalls: number
  modelCallCount: number
  userInputRequestCount: number
  userInputRequestCountComplete?: boolean
  totalInputTokens: number
  totalOutputTokens: number
  totalTokens: number
  appVersion?: string
  usedSkills: string[]
  evolvedSkills: string[]
  triggerSource?: string
  nodes?: DashboardTraceNode[]
  rawAvailable: boolean
  rawError?: string
}

type DashboardTraceViewMode = "thread" | "trace"
type DashboardTraceTriggerScope = import("../shared/dashboard-thread-trace-scope").DashboardTraceTriggerScope

interface DashboardCommitDetail {
  eventId: string
  eventTime: string
  userName: string
  sapId?: string
  ystId?: string
  orgName?: string
  upperOrgLv0?: string
  upperOrgLv1?: string
  userIp?: string
  repoPath?: string
  repositoryName?: string
  repositoryFullName?: string
  repositoryWebUrl?: string
  commitSha?: string
  commitUrl?: string
  pushed: boolean
  pushedAt?: string
  branch?: string
  filesChanged: number
  insertions: number
  deletions: number
  triggeredBy?: string
  threadId?: string
  threadIds: string[]
  usedSkills: string[]
  skillCount: number
  codeGeneratedLines: number
  codeEffectiveGeneratedLines: number
  codeAdoptedLines: number
  codeAdoptionRate: number | null
}

interface DashboardCommitDetailsOptions {
  page?: number
  pageSize?: number
  pushedOnly?: boolean
  upperOrgLv1?: string | null
  userKeyword?: string | null
  orgLv1List?: string[]
  selectedGroups?: ProjectMetricGroup[]
}

interface DashboardNonGitAdoptionReportsOptions {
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

interface DashboardNonGitAdoptionReportItem {
  eventId: string
  eventTime: string
  generatedAt: string
  pushedAt?: string
  measuredAt?: string
  userName: string
  sapId?: string
  ystId?: string
  orgName?: string
  upperOrgLv0?: string
  upperOrgLv1?: string
  userIp?: string
  source?: string
  harnessProjectId?: string
  harnessFeatureSlug?: string
  harnessAdapterName?: string
  harnessAdapterVersion?: string
  genEventId?: string
  threadId?: string
  threadIds: string[]
  fileHint?: string
  tool?: string
  language?: string
  modelName?: string
  measureSource?: string
  verdict?: string
  pushed: boolean
  usedSkills: string[]
  generatedLineCount: number
  effectiveGeneratedLineCount: number
  adoptedLineCount: number
  adoptionRate: number | null
}

interface DashboardNonGitAdoptionReportsData {
  total: number
  page: number
  pageSize: number
  items: DashboardNonGitAdoptionReportItem[]
}

interface DashboardCommitAdoptionPair {
  genEventId: string
  file: string | null
  tool: string | null
  language: string | null
  usedSkills: string[]
  modelName: string | null
  generatedAt: string | null
  verdict: string | null
  reason: string | null
  generatedLineCount: number | null
  effectiveGeneratedLineCount: number | null
  adoptedLineCount: number | null
  measureSource: string | null
  pushed: boolean
  measuredAt: string | null
  threadId: string | null
}

interface DashboardCommitAdoptionEvents {
  commitSha: string
  pairs: DashboardCommitAdoptionPair[]
  reconciliation: {
    sumEffective: number
    sumAdopted: number
    rate: number | null
  }
}

interface DashboardSkillEvalOptions {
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

interface DashboardCodeStats {
  generatedLines: number
  deletedLines: number
  effectiveGeneratedLines: number
  measuredGeneratedLines: number
  unmeasuredGeneratedLines: number
  inclusiveEffectiveGeneratedLines: number
  adoptedLines: number
  pushedMeasuredGeneratedLines: number
  pushedEffectiveGeneratedLines: number
  pushedAdoptedLines: number
  pushedCommitCount: number
  measuredAdoptionRate: number | null
  inclusiveAdoptionRate: number | null
  pushedAdoptionRate: number | null
  inclusivePushedAdoptionRate: number | null
  adoptionRate: number | null
}

/** 研发效能面板：新增 (绿地) / 存量 (棕地) 分桶，unclassified 为迁移前事件。 */
interface DashboardEfficiencyChangeKindStats extends DashboardCodeStats {
  changeKind: "new" | "legacy" | "unclassified"
}

interface DashboardEfficiencyData extends EfficiencyDevComputeResult {
  scalability: {
    slope: number | null
    pendingReason: string
  }
  adoption: {
    overall: DashboardCodeStats
    byChangeKind: DashboardEfficiencyChangeKindStats[]
    newRatioHistogram: { from: number; docCount: number }[]
    unmeasuredRatio: number | null
  }
  meta: {
    projectCount: number
    truncated: boolean
  }
}

interface DashboardSkillDetail {
  stats: DashboardCodeStats
  traces: DashboardTraceDetail[]
  tracePage: number
  tracePageSize: number
  totalTraces: number
  traceViewMode?: DashboardTraceViewMode
  traceTriggerScope?: DashboardTraceTriggerScope
}

interface DashboardUserListItem {
  sapId: string
  ystId?: string
  userName: string
  orgName?: string
  upperOrgLv0?: string
  upperOrgLv1?: string
  count: number
  lastActiveAt?: string
  avgDurationMs: number
  totalInputTokens: number
  totalOutputTokens: number
  totalTokens: number
  codeStats: DashboardCodeStats | null
}

interface DashboardUserListData {
  items: DashboardUserListItem[]
  pageSize: number
  nextAfterKey?: Record<string, string | number>
  totalActiveUsers: number
}

interface DashboardUncommittedRankingItem {
  sapId: string
  ystId?: string
  userName: string
  orgName?: string
  upperOrgLv0?: string
  upperOrgLv1?: string
  generatedLines: number
  measuredGeneratedLines: number
  uncommittedLines: number
  uncommittedRate: number | null
}

interface DashboardUncommittedRankingData {
  items: DashboardUncommittedRankingItem[]
  totalGeneratedLines: number
  totalMeasuredGeneratedLines: number
  totalUncommittedLines: number
  limit: number
}

interface DashboardUncommittedDetailBreakdown {
  key: string
  gens: number
  lines: number
}

interface DashboardUncommittedDetailSample {
  eventId: string
  eventTime: string
  tool?: string
  language?: string
  lineCount: number
  fileHint?: string
  threadId?: string
  harnessProjectId?: string
  harnessFeatureSlug?: string
  modelName?: string
}

interface DashboardUncommittedDetailData {
  sapId: string
  userName: string
  scannedGens: number
  scanCapped: boolean
  uncommittedGens: number
  uncommittedLines: number
  byTool: DashboardUncommittedDetailBreakdown[]
  byLanguage: DashboardUncommittedDetailBreakdown[]
  byProject: DashboardUncommittedDetailBreakdown[]
  byThread: DashboardUncommittedDetailBreakdown[]
  samples: DashboardUncommittedDetailSample[]
}

interface DashboardUserDetail {
  threadCategories?: import("../shared/dashboard-thread-trace-scope").UserThreadCategories
  sapId: string
  ystId?: string
  userName: string
  orgName?: string
  upperOrgLv0?: string
  upperOrgLv1?: string
  totalCalls: number
  avgDurationMs: number
  totalToolCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  totalTokens: number
  /** 当前时间范围内该用户的代码生成、Commit 采纳与 Push 入库统计。 */
  codeStats: DashboardCodeStats | null
  bySkill: Array<{ skill: string; count: number }>
  byModel: Array<{ model: string; count: number }>
  byOutcome: Array<{ outcome: string; count: number }>
  traces: DashboardTraceDetail[]
  tracePage: number
  tracePageSize: number
  /** 当前视图模式下的翻页总数：thread → 会话数；trace → trace 总数。 */
  total: number
  traceViewMode?: DashboardTraceViewMode
  traceTriggerScope?: DashboardTraceTriggerScope
}

interface DashboardUserListOptions {
  selectedGroups?: ProjectMetricGroup[]
  pageSize?: number
  afterKey?: Record<string, string | number> | null
  keyword?: string | null
  upperOrgLv1?: string | null
}

interface DashboardAllUserItem {
  sapId: string
  userName: string
  orgName: string
  upperOrgLv0?: string
  upperOrgLv1?: string
}

interface DashboardUserDetailOptions {
  traceLimit?: number
  tracePage?: number
  tracePageSize?: number
  mode?: DashboardTraceViewMode
  viewMode?: DashboardTraceViewMode
  triggerScope?: DashboardTraceTriggerScope
  projectMode?: boolean
}

interface DashboardProjectModeFeature {
  totalDurationMs?: number | null
  lastExecutedAt?: string | null
  slug: string
  title: string
  location?: string
  statusLabel?: string
  currentNodeStatusLabel?: string
  summary?: string
  codeStats?: DashboardCodeStats | null
  systemConstraintReads?: DashboardProjectModeConstraintReadStats | null
  hookExecutions?: DashboardProjectModeHookStats | null
}

interface DashboardProjectModeSkillCount {
  skill: string
  count: number
  isPlugin?: boolean
  pluginName?: string
}

interface DashboardProjectModeSkillAdoption extends DashboardCodeStats {
  skill: string
  isPlugin?: boolean
  pluginName?: string
  commitCount: number
}

interface DashboardProjectModeToolUsage {
  toolUsageCoverage?: DashboardToolUsageCoverage
  byTool: Array<{ tool: string; count: number }>
  byToolAll: Array<{ tool: string; count: number }>
  byToolFilteredAll: Array<{ tool: string; count: number }>
  byToolAllFull: Array<{ tool: string; count: number }>
  totalTools: number
  totalToolCalls: number
}

interface DashboardProjectModeTopUser {
  sapId: string
  ystId?: string
  userName: string
  orgName: string
  count: number
}

interface DashboardProjectModeOrgDistributionItem {
  key: string
  org: string
  count: number
  children: DashboardProjectModeOrgDistributionItem[]
}

interface DashboardProjectModeAdapterShareItem {
  name: string
  count: number
}

interface DashboardProjectModeAnalytics {
  topUsers: DashboardProjectModeTopUser[]
  byOrg: DashboardProjectModeOrgDistributionItem[]
  byAdapter: DashboardProjectModeAdapterShareItem[]
}

interface DashboardProjectModeProject {
  /** 项目累计：最后主 Agent 执行结束时间减去创建时间；缺失或异常时为 null。 */
  elapsedMs?: number | null
  lastExecutedAt?: string | null
  projectId: string
  projectCode?: string
  name: string
  description?: string
  systemName?: string
  workspacePath?: string
  adapterName?: string
  adapterVersion?: string
  creatorSapId?: string
  creatorYstId?: string
  creatorUserName?: string
  creatorOrgName?: string
  creatorUpperOrgLv0?: string
  creatorUpperOrgLv1?: string
  lifecycleStatus?: string
  lifecycleCreatedAt?: string
  compatible?: boolean
  compatibilityStatus?: string
  systemConstraintEverLoadedSuccessfully?: boolean
  featureCount: number
  conversationCount: number
  suspectedTechnicalDetailConversationCount?: number
  attentionMetric?: number | null
  devStageConversationCount: number
  devAssociatedFeatureCount: number
  hasError: boolean
  features: DashboardProjectModeFeature[]
  topSkills: DashboardProjectModeSkillCount[]
  codeStats: DashboardCodeStats | null
  systemConstraintReads?: DashboardProjectModeConstraintReadStats | null
  hookExecutions?: DashboardProjectModeHookStats | null
  stageBuckets: DashboardStageBuckets
}

interface DashboardProjectModeExportData {
  users: DashboardProjectModeTopUser[]
  projects: DashboardProjectModeProject[]
  projectTotal: number
  activeProjectTotal: number
  archivedProjectTotal: number
  projectLimit: number
  projectsTruncated: boolean
}

type DashboardProjectModeProjectStatus = "active" | "archived"

interface DashboardProjectModeProjectCounts {
  total: number
  active: number
  archived: number
  totalFeatureCount: number
  activeFeatureCount: number
  archivedFeatureCount: number
}

type DashboardProjectModeProjectSortKey =
  | ProjectAttentionSortKey
  | "featureCount"
  | "createdAt"
  | "elapsedMs"
  | "conversationCount"
  | "generatedLines"
  | "archivedAt"
type DashboardProjectModeProjectSortOrder = "asc" | "desc"

interface DashboardProjectModeProjectPageData {
  projects: DashboardProjectModeProject[]
  total: number
  page: number
  pageSize: number
  status: DashboardProjectModeProjectStatus
  keyword: string
  adapterName: string
  creatorKeyword: string
  creatorOrgKeyword: string
  sortBy: DashboardProjectModeProjectSortKey | null
  sortOrder: DashboardProjectModeProjectSortOrder
  showSuspectedTechnicalDetailMetric: boolean
  /**
   * True when more projects matched than the metric-sort enumeration cap, so the
   * ranking + total only cover the first N projects and the UI should warn that
   * the list / metrics are incomplete. Always false on the snapshot-paginated path.
   */
  truncated: boolean
}

/**
 * 项目运营概览的三个全局筛选口径。总览、代码指标换数、项目列表、导出共用同一组，
 * 任何一处漏传都会让那块数据和其它块对不上。
 */
interface DashboardProjectModeFilterOptions extends DashboardOrgScope {
  fromLeanOnly?: boolean | null
  /** 仅统计创建时间落在 range 内的项目；比较用的范围走同一次调用的 range 参数。 */
  createdInRangeOnly?: boolean | null
}

interface DashboardProjectModeProjectPageOptions extends DashboardProjectModeFilterOptions {
  status?: DashboardProjectModeProjectStatus | null
  page?: number
  pageSize?: number
  keyword?: string | null
  adapterName?: string | null
  /** 配合 adapterName 精确到插件版本（「按版本」口径点击项目数）；空 = 不限版本。 */
  adapterVersion?: string | null
  creatorKeyword?: string | null
  creatorOrgKeyword?: string | null
  sortBy?: DashboardProjectModeProjectSortKey | null
  sortOrder?: DashboardProjectModeProjectSortOrder | null
}

interface DashboardStageBucketStat {
  conversationCount: number
  codeStats: DashboardCodeStats | null
}

interface DashboardStageBuckets {
  pluginConstrained: DashboardStageBucketStat
  vibecoding: DashboardStageBucketStat
  unattributed: DashboardStageBucketStat
}

interface DashboardProjectModeAdapter {
  name: string
  version?: string
  projectCount: number
  featureCount: number
  conversationCount: number
  /** 所选范围内主 Agent 主动对话按非空 sapId 去重。 */
  userCount: number
  /** 插件名下跨版本去重的人数，不能累加各版本的 userCount。 */
  allVersionsUserCount: number
  codeStats: DashboardCodeStats | null
  stageBuckets: DashboardStageBuckets
}

interface DashboardProjectModeData {
  summary: {
    projectCount: number
    featureCount: number
    activeProjectCount: number
    conversationCount: number
    totalToolCalls: number
    totalInputTokens: number
    totalOutputTokens: number
    totalTokens: number
    skillCallCount: number
    distinctSkillCount: number
    codeStats: DashboardCodeStats | null
    skillCodeStats?: DashboardCodeStats | null
  }
  adapters: DashboardProjectModeAdapter[]
  topSkills: DashboardProjectModeSkillCount[]
  bySkillAdoption: DashboardProjectModeSkillAdoption[]
  tools: DashboardProjectModeToolUsage
  analytics: DashboardProjectModeAnalytics
  projectCounts: DashboardProjectModeProjectCounts
  projectPage?: DashboardProjectModeProjectPageData
  projects: DashboardProjectModeProject[]
  /**
   * 「仅精益项目」开关下精益项目 id 集被截断、遥测汇总可能不完整。开关关闭时恒为 false。
   */
  leanTruncated: boolean
  /** 当前范围内出现过的外部上报来源（properties.source 去重值）；供生产效能代码指标 source 下拉。 */
  availableSources?: string[]
}

interface DashboardProjectModeTracesOptions extends DashboardOrgScope {
  limit?: number
  page?: number
  pageSize?: number
  tracePage?: number
  tracePageSize?: number
  mode?: DashboardTraceViewMode
  viewMode?: DashboardTraceViewMode
  triggerScope?: DashboardTraceTriggerScope
  featureSlug?: string
  nodeName?: string
  nodeStatus?: string
  /** stage×skill 桶过滤（插件约束（Harness）/ VibeCoding / 未归因），用于按桶查看对话。 */
  stageBucket?: "plugin_constrained" | "vibecoding" | "unattributed"
}

interface DashboardProjectModeTracesData {
  traces: DashboardTraceDetail[]
  tracePage: number
  tracePageSize: number
  /** 当前视图模式下的翻页总数：thread → 会话数；trace → trace 总数。 */
  total: number
  traceViewMode: DashboardTraceViewMode
  traceTriggerScope: DashboardTraceTriggerScope
}

interface DashboardProjectModeNodeStatus {
  status: string
  conversationCount: number
  codeStats: DashboardCodeStats | null
}

interface DashboardProjectModeConstraintReadStats {
  traceCount: number
  successfulReadCount: number
  distinctFileCount: number
  filesTruncated: boolean
  files: Array<{ path: string; traceCount: number }>
}

interface DashboardProjectModeHookStats {
  executionCount: number
  blockedCount: number
  byEvent: Array<{ event: string; count: number }>
}

interface DashboardProjectModeOperationalDetails {
  constraintFiles: Array<{ path: string; traceCount: number }>
  hookEvents: Array<{ event: string; count: number }>
}

interface DashboardProjectModeStageMetrics {
  conversationCount: number
  /** 归属到该阶段的 Agent 忙碌总时长，不是阶段的墙钟周期。 */
  totalDurationMs: number
  avgDurationMs: number
  p95DurationMs: number
  runCost: {
    toolCalls: number
    modelCalls: number
    /** 模型上报的总量；缓存子集不重复相加。 */
    totalTokens: number
    inputTokens: number
    outputTokens: number
    userInputRequests: number
    userInputRequestDocs: number
    traceDocs?: number
  }
}

interface DashboardProjectModeStageAnalysis {
  costAttribution?: {
    callStartTraceCount: number
    turnStartTraceCount: number
    tokenUsageReportedCalls: number
    modelCalls: number
    truncated: boolean
  }
  projectId: string
  total: DashboardProjectModeStageMetrics
  stages: Array<{
    nodeName: string
    group: string | null
    metrics: DashboardProjectModeStageMetrics
  }>
}

interface DashboardProjectModeFeatureNode {
  nodeName: string
  conversationCount: number
  codeStats: DashboardCodeStats | null
  systemConstraintReads?: DashboardProjectModeConstraintReadStats | null
  hookExecutions?: DashboardProjectModeHookStats | null
  byStatus: DashboardProjectModeNodeStatus[]
  /** Stage×skill 三桶拆分（插件约束（Harness）/ VibeCoding / 未归因）。 */
  stageBuckets: DashboardStageBuckets
}

interface DashboardPluginAggregate {
  adapterName: string
  conversationCount: number
  projectCount: number
  codeStats: DashboardCodeStats | null
  byNode: DashboardProjectModeFeatureNode[]
}

interface CustomAPI {
  disabledAttachmentV2Writes?: string
  disabledAttachmentD41?: boolean
  attachmentOnDemand?: boolean
  userDirectory: import("../shared/user-directory").UserDirectory
  bots: import("../shared/bots/contracts").BotClient
  uiGuides: {
    getState(config: UiGuideConfig): Promise<UiGuideState>
    recordDisplay(config: UiGuideConfig): Promise<boolean>
    acknowledge(config: UiGuideConfig): Promise<void>
  }
  agent: {
    invoke: (
      threadId: string,
      message: string,
      onEvent: (event: StreamEvent) => void,
      modelId?: string,
      agentMode?: "normal" | "coordinator" | "workflow",
      coordinatorInternalNotification?: boolean,
      userMessageId?: string
    ) => () => void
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
    ) => () => void
    interrupt: (
      threadId: string,
      decision: HITLDecision,
      onEvent?: (event: StreamEvent) => void
    ) => () => void
    onManagedAutoSendStreamStart: (
      callback: (event: ManagedAutoSendStreamStartEvent) => void
    ) => () => void
    observeManagedAutoSendStream: (
      runId: string,
      callback: (event: StreamEvent) => void
    ) => () => void
    goalControl: (
      threadId: string,
      message: string
    ) => Promise<{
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
    cancel: (
      threadId: string,
      options?: { cancelWorkers?: boolean; reportForeground?: boolean }
    ) => Promise<boolean | void>
    hasBackgroundShell: (threadId: string) => Promise<boolean>
    onBackgroundShellChanged: (threadId: string, callback: (active: boolean) => void) => () => void
    cancelBackgroundShell: (threadId: string) => Promise<void>
    queueCurrentRunMessage: (
      threadId: string,
      message: { id: string; content: string; displayContent?: string }
    ) => Promise<{ queued: boolean; reason?: string; message?: string }>
    deleteCurrentRunQueuedMessage: (threadId: string, messageId: string) => Promise<void>
    reconcileCurrentRunQueuedMessages: (
      threadId: string,
      messageIds: string[]
    ) => Promise<{ pendingIds: string[]; injectedIds: string[]; durableIds: string[] }>
    onQueuedMessagesInjected: (
      threadId: string,
      callback: (payload: {
        messages: Array<{ id: string; content: string }>
        assistantIdAlias?: { sourceId: string; id: string }
      }) => void
    ) => () => void
    getCoordinatorWorkers: (
      threadId: string,
      options?: { subscribeUpdates?: boolean }
    ) => Promise<CoordinatorWorkerSnapshot[]>
    unbindCoordinatorWorkers: (threadId: string) => Promise<void>
    hasCoordinatorWorkerNotifications: (threadId: string) => Promise<boolean>
    onCoordinatorWorkerStream: (
      threadId: string,
      callback: (event: import("../types").WorkerFocusEvent) => void
    ) => () => void
    onCoordinatorWorkerHook: (threadId: string, callback: (envelope: unknown) => void) => () => void
    setCoordinatorWorkerStreamFocus: (
      threadId: string,
      workerThreadId: string | null,
      options?: {
        expectedWorkerThreadId?: string | null
        focusToken?: string | null
        expectedFocusToken?: string | null
      }
    ) => Promise<void>
    isCoordinatorModeForced: (threadId?: string) => Promise<boolean>
    canPreviewSystemPrompt: () => Promise<boolean>
    getSystemPromptPreview: (
      threadId: string
    ) => Promise<{ prompt: string | null; updatedAt: number | null }>
  }
  workflows: {
    listRuns: (
      threadId: string,
      options?: { cursor?: string | null; limit?: number }
    ) => Promise<{ runs: unknown[]; nextCursor: string | null }>
    archivedCards: (
      threadId: string,
      runIds: string[],
      attempts?: Record<string, import("../shared/workflow-card").WorkflowCardAttempt>,
      afterOverview?: boolean
    ) => Promise<import("../shared/workflow-card").ArchivedWorkflowCard[]>
    getRun: (threadId: string, runId: string) => Promise<unknown | null>
    cancelRun: (threadId: string, runId?: string) => Promise<boolean>
    worktreeAction: (
      threadId: string,
      runId: string,
      worktreeId: string,
      action: WorkflowWorktreeAction
    ) => Promise<WorkflowWorktreeActionResponse>
    /** Register/deregister per-agent "viewing interest" (the focus panel is showing this
     * running agent) so the display-only live tap only serializes/broadcasts that agent. */
    setAgentStreamInterest: (
      threadId: string,
      runId: string,
      agentIndex: number,
      interested: boolean
    ) => Promise<boolean>
    /** Lazily read one FINISHED subagent's persisted complete tool flow on demand; null
     * when there is no sidecar (cached/instant agent, pruned run, or pre-feature run). */
    getAgentToolStream: (
      threadId: string,
      runId: string,
      agentIndex: number,
      runStartedAtMs?: number
    ) => Promise<unknown[] | null | "superseded">
    hydrate: (threadId: string) => Promise<unknown>
    requestPendingNotification: (threadId: string) => Promise<void>
    suppressPendingNotification: (threadId: string, suppressed?: boolean) => Promise<void>
    /** Durable per-thread channel; survives past the launching turn. Returns unsubscribe. */
    onWorkflowEvents: (threadId: string, callback: (payload: unknown) => void) => () => void
    /** Display-only live subagent tool-stream (keyed by parent threadId; payload carries
     * runId+agentIndex). Best-effort, not persisted. Returns unsubscribe. */
    onWorkflowAgentStream: (threadId: string, callback: (payload: unknown) => void) => () => void
  }
  threads: import("../shared/design-capability").DesignAttachmentThreadApi & {
    onChatProjectChanged: (callback: (change: ChatProjectChange) => void) => () => void
    workspaceProjects: () => Promise<Record<string, ChatProject>>
    setWorkspaceProject: (
      path: string,
      project: ChatProject | null,
      guard?: SidebarGuard
    ) => Promise<void>
    setChatProject: (id: string, project: ChatProject | null, guard?: SidebarGuard) => Promise<void>
    searchEnabled: boolean
    searchStart: (request: ThreadSearchStartRequest) => Promise<ThreadSearchPage>
    searchContinue: (cursor: string) => Promise<ThreadSearchPage>
    searchCancel: (id?: string) => Promise<void>
    searchCancelNavigation: (navigationTicketId: string) => Promise<void>
    searchSummary: (request: ThreadSearchOpenRequest) => Promise<ThreadSearchSummary | null>
    searchConfirmRoute: (request: ThreadSearchOpenRequest) => Promise<boolean>
    onSearchProjectCatalogChanged: (callback: (sessionId: string) => void) => () => void
    searchTargetWindow: (request: ThreadSearchOpenRequest) => Promise<ThreadSearchWindow>
    list: () => Promise<Thread[]>
    onSidebarInvalidated: (callback: () => void) => () => void
    sidebarPreferences: (includeLastChat?: boolean, includeRecent?: boolean) => Promise<SidebarPreferences>
    rememberSidebarChat: (target: SidebarIdentity, session: string, automatic?: boolean) => Promise<void>
    sidebarChange: (request: SidebarWrite) => Promise<SidebarPreferences>
    sidebarPage: (request: SidebarQuery, session: string) => Promise<ThreadSummaryPage>
    sidebarEnabled: boolean
    listPage: (options?: ThreadSummaryPageOptions) => Promise<ThreadSummaryPage>
    listGroupIds: (options: ThreadGroupIdsOptions) => Promise<ThreadGroupIdsResult>
    get: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ) => Promise<Thread | null>
    create: (
      metadata?: Record<string, unknown>,
      newWorkspaceProject?: ChatProject,
      guard?: SidebarGuard
    ) => Promise<Thread>
    fork: (params: ThreadForkParams) => Promise<ThreadForkResponse>
    compact: (request: ManualCompactionRequest) => Promise<ManualCompactionResult>
    cancelCompaction: (threadId: string, requestId: string) => Promise<void>
    listForkableCheckpoints: (
      threadId: string,
      guard?: SidebarGuard
    ) => Promise<ForkableCheckpoint[]>
    resolveForkCheckpointForMessage: (
      params: ThreadForkCheckpointForMessageParams
    ) => Promise<ForkableCheckpoint | null>
    update: (threadId: string, updates: Partial<Thread>, guard?: SidebarGuard) => Promise<Thread>
    patchMetadata: (threadId: string, patch: ThreadMetadataPatch) => Promise<Thread>
    mergeThreadValues: (threadId: string, patch: Record<string, unknown>) => Promise<Thread>
    getSubagentTranscripts: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ) => Promise<Record<string, unknown>>
    getSubagentTranscript: (
      threadId: string,
      subagentId: string,
      before?: number
    ) => Promise<SubagentTranscriptPage>
    exportSubagentTranscriptBlob: (
      threadId: string,
      subagentId: string,
      messageIndex: number,
      expectedMessageId: string,
      field: SubagentTranscriptBlobField
    ) => Promise<SubagentTranscriptBlobExportResult>
    persistSubagentTranscripts: (
      threadId: string,
      transcripts: Record<string, unknown>
    ) => Promise<Record<string, unknown>>
    delete: (threadId: string, options?: ThreadDeleteOptions) => Promise<ThreadDeleteResult>
    getMessages: (threadId: string) => Promise<Message[]>
    getMessagesPage: (
      threadId: string,
      options?: ThreadMessagesPageOptions
    ) => Promise<ThreadMessagesPage>
    searchMessages: (
      threadId: string,
      query: string,
      options?: ThreadMessageSearchOptions
    ) => Promise<ThreadMessageSearchPage>
    appendMessages: (threadId: string, messages: Message[]) => Promise<{ count: number }>
    replaceMessageId: (
      threadId: string,
      fromId: string,
      toId: string,
      role?: Message["role"]
    ) => Promise<{ replaced: boolean }>
    exportSubagentSession: (
      target: SubagentExportTarget
    ) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }>
    exportSession: (
      threadId: string,
      guard?: SidebarGuard
    ) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }>
    getHistory: (threadId: string) => Promise<unknown[]>
    getLatestCheckpoint: (threadId: string) => Promise<unknown | null>
    getInterruptedTurnUserIds: (threadId: string) => Promise<string[]>
    getLatestCheckpointRuntimeState: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ) => Promise<unknown | null>
    bootstrapLegacyCheckpointTranscript: (
      threadId: string,
      options?: { requestScope?: "foreground-hydration" }
    ) => Promise<ThreadLegacyCheckpointBootstrapResult | null>
    getGoalEvents: (
      threadId: string,
      options?: { restore?: boolean; limit?: number }
    ) => Promise<
      Array<{
        event_id: number
        thread_id: string
        goal_id: string | null
        active_window_id: string | null
        message: string
        created_at: Date | string | number
      }>
    >
    getGoalState: (
      threadId: string,
      options?: { includeEvents?: boolean }
    ) => Promise<{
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
    generateTitle: (
      message: string,
      context?: { threadId: string; skillName?: string; skillDescription?: string }
    ) => Promise<string>
    onThreadsChanged: (callback: () => void) => () => void
  }
  btw: {
    create(request: BtwRequest): Promise<{ id: string; ordinal: number; thread: Thread }>
    close(id: string): Promise<void>
  }
  models: {
    decisions: DecisionModelApi
    getCatalog: () => Promise<{
      models: ModelConfig[]
      providers: Provider[]
      defaultModelId: string
      routingMode: "auto" | "pinned"
    }>
    list: () => Promise<ModelConfig[]>
    listProviders: () => Promise<Provider[]>
    getDefault: () => Promise<string>
    setDefault: (modelId: string) => Promise<void>
    getGoalSettings: () => Promise<{ evaluatorModelId?: string }>
    setGoalSettings: (settings: { evaluatorModelId?: string }) => Promise<void>
    getTokenLimits: () => Promise<{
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
    getCustomConfigs: () => Promise<
      Array<{
        id: string
        name: string
        baseUrl: string
        model: string
        inputModalities?: ("text" | "image")[]
        inputModalitiesDeclared?: boolean
        documentTools?: DocumentTools
        imageInputLimits?: ImageInputLimits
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
    getCustomConfig: (id?: string) => Promise<{
      id: string
      name: string
      baseUrl: string
      model: string
      inputModalities?: ("text" | "image")[]
      inputModalitiesDeclared?: boolean
      documentTools?: DocumentTools
      imageInputLimits?: ImageInputLimits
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
    getBuiltinConfigs: () => Promise<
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
        imageInputLimits?: ImageInputLimits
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
    >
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
    ) => Promise<void>
    resetBuiltinConfig: (id: string) => Promise<void>
    onChanged: (callback: () => void) => () => void
    setCustomConfig: (config: {
      id: string
      name: string
      baseUrl: string
      model: string
      inputModalities?: ("text" | "image")[]
      inputModalitiesDeclared?: boolean
      documentTools?: DocumentTools
      imageInputLimits?: ImageInputLimits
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
    }) => Promise<void>
    // Backward-compatible alias, prefer upsertCustomConfig in new code.
    upsertCustomConfig: (config: {
      id?: string
      name: string
      baseUrl: string
      model: string
      inputModalities?: ("text" | "image")[]
      inputModalitiesDeclared?: boolean
      documentTools?: DocumentTools
      imageInputLimits?: ImageInputLimits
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
    }) => Promise<{ id: string }>
    upsertUserInfo: (config: UserInfoConfig) => Promise<{ id: string }>
    getUserInfo: () => Promise<UserInfoConfig | null>
    onUserInfoChanged: (callback: () => void) => () => void
    deleteCustomConfig: (id: string) => Promise<void>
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
    }) => Promise<{ success: boolean; error?: string; latencyMs?: number }>
  }
  ide: {
    getPreferred: () => Promise<PreferredIde>
    getSettings: () => Promise<IdeSettings>
    setPreferred: (preferredIde: PreferredIde) => Promise<PreferredIde>
    configurePreferred: (
      request: ConfigurePreferredIdeRequest
    ) => Promise<ConfigurePreferredIdeResult>
    open: (request: OpenIdeRequest) => Promise<{
      editor: string
      mode: "workspace+file+line" | "workspace+file" | "workspace"
    }>
  }
  turnFiles: import("../shared/turn-file-changes").TurnFilesApi
  workspace: {
    get: (threadId?: string) => Promise<string | null>
    set: (
      threadId: string | undefined,
      path: string | null,
      designAttachmentPolicy?: "revoke"
    ) => Promise<string | null>
    select: (threadId?: string) => Promise<string | null>
    loadFromDisk: (
      threadId: string,
      workspacePath?: string
    ) => Promise<{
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
    }>
    fileScanOpen: (threadId: string, workspacePath?: string) => Promise<WorkspaceFileScanOpenResult>
    fileScanNext: (
      scanId: string,
      threadId: string,
      continuation?: string
    ) => Promise<WorkspaceFileScanPageResult>
    fileScanCancel: (scanId: string) => Promise<{ success: boolean }>
    ensureWatching: (threadId: string) => Promise<{ success: boolean; restarted?: boolean }>
    setActiveThread: (threadId: string | null) => Promise<{
      success: boolean
      restarted?: boolean
      workspacePath?: string | null
    }>
    authorizeToolFilePreview: (
      request: ToolFilePreviewGrantRequest
    ) => Promise<ToolFilePreviewGrantResult>
    readFilePreview: (
      request: WorkspaceFilePreviewReadRequest
    ) => Promise<WorkspaceFilePreviewReadResult>
    openMediaPreview: (
      request: WorkspaceFilePreviewOpenMediaRequest
    ) => Promise<WorkspaceFilePreviewOpenMediaResult>
    cancelFilePreview: (request: WorkspaceFilePreviewCancelRequest) => Promise<{ success: boolean }>
    releaseFilePreview: (
      request: WorkspaceFilePreviewReleaseRequest
    ) => Promise<{ success: boolean }>
    clearWorktreeContext: (expected: {
      threadId: string
      workspacePath: string
      gitRoot: string
      branch: string
    }) => Promise<void>
    saveWorktreeContext: (
      threadId: string,
      expectedWorkspacePath: string,
      gitRoot: string,
      branch: string,
      baseBranch?: string,
      baseCommit?: string
    ) => Promise<void>
    recordLlmModifiedFiles: (
      threadId: string,
      files: string[]
    ) => Promise<{
      success: boolean
      files?: string[]
      error?: string
    }>
    getGitPanelState: (threadId: string) => Promise<{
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
    onBotWorkGitChanged: (callback: (threadId: string, catalogChanged: boolean) => void) => () => void
    listGitPanelRepositories: (threadId: string) => Promise<GitPanelRepository[]>
    getManualCommitFiles: (
      threadId: string,
      options: ManualCommitScope
    ) => Promise<ManualCommitFiles>
    getGitPanelMeta: (
      threadId: string,
      options?: GitPanelOperationOptions & {
        includeSummary?: boolean
        refreshHead?: boolean
        includePushability?: boolean
      }
    ) => Promise<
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
    ) => Promise<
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
    getGitPanelFileDiff: (
      threadId: string,
      filePath: string,
      options?: GitPanelOperationOptions & {
        commitBindingVersion?: string
        commitPreviewRevision?: string
      }
    ) => Promise<{
      success: boolean
      isWorktree: boolean
      isGitRepo?: boolean
      taskId: string
      file?: GitPanelFileDiffSummary
      error?: string
    }>
    addGitignoreEntry: (
      threadId: string,
      targetPath: string,
      kind: "file" | "directory",
      options?: GitPanelOperationOptions
    ) => Promise<{
      success: boolean
      entry?: string
      alreadyExists?: boolean
      error?: string
    }>
    getGitChangedFilesSummary: (threadId: string) => Promise<{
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
    getGitPanelSummary: (threadId: string) => Promise<{
      success: boolean
      isWorktree: boolean
      isGitRepo?: boolean
      hasPendingDiff: boolean
      changedFiles: number
    }>
    cancelGitPanelReads: (
      family?: "panel" | "knowledge-panel" | "changed-summary" | "summary" | "workspace-probe"
    ) => Promise<void>
    isGit: (
      folderPath: string,
      options?: { includeWorktrees?: boolean; threadId?: string }
    ) => Promise<{
      isGit: boolean
      gitRoot: string | null
      worktrees: Array<{ path: string; branch: string; isMain: boolean; createdAt?: Date }>
      isWorktreePath: boolean
      repositories?: Array<{ path: string; displayPath: string; gitRoot: string }>
    }>
    listWorktrees: (
      gitRoot: string
    ) => Promise<Array<{ path: string; branch: string; isMain: boolean; createdAt?: Date }>>
    removeWorktree: (
      threadId: string,
      worktreePath: string
    ) => Promise<{
      success: boolean
      error?: string
    }>
    createWorktree: (
      threadId: string,
      gitRoot: string,
      branch: string
    ) => Promise<{
      success: boolean
      canceled?: true
      path?: string
      branch?: string
      baseBranch?: string
      baseCommit?: string
      error?: string
    }>
    commitWorktree: (
      threadId: string,
      message: string,
      filePaths?: string[],
      options?: GitPanelCommitOptions
    ) => Promise<GitPanelCommitResult>
    pushWorktree: (
      threadId: string,
      options?: GitPanelPushOptions
    ) => Promise<
      GitPushOutcome & {
        autoCommitted?: boolean
        steps?: Array<{
          step: "pull" | "commit" | "push" | "verify" | "final"
          status: "ok" | "failed" | "skipped"
          detail: string
        }>
      }
    >
    cancelPushWorktree: (threadId: string, operationId: string) => Promise<void>
    pullWorktree: (
      threadId: string,
      options?: GitPanelOperationOptions
    ) => Promise<{
      success: boolean
      detail?: string
      error?: string
    }>
    rejectWorktreeChanges: (
      threadId: string,
      filePaths?: string[],
      options?: GitPanelRejectOptions
    ) => Promise<{
      success: boolean
      revertedFileCount?: number
      error?: string
    }>
    rejectWorktreeFile: (
      threadId: string,
      filePath: string,
      options?: GitPanelOperationOptions
    ) => Promise<{
      success: boolean
      error?: string
    }>
    onFilesChanged: (callback: (data: WorkspaceFilesChangedPayload) => void) => () => void
  }
  pet: {
    // 列出内置 pets/ 与 OPENWORK_DIR/pets 下可用宠物。
    list: () => Promise<PetManifest[]>
    getSpriteBytes: (
      directoryId: string,
      source?: "builtin" | "custom"
    ) => Promise<{ success: boolean; bytes?: Uint8Array; mimeType?: string; error?: string }>
    // 将业务状态同步到独立宠物窗口；动画渲染不在 renderer 主 UI 中执行。
    setState: (state: PetState) => void
    // 告知主进程主应用已打开/获得焦点，用于清空宠物完成任务提醒队列。
    clearCompletedTasks: () => void
    getSettings: () => Promise<PetSettings>
    updateSettings: (settings: Partial<PetSettings>) => Promise<PetSettings>
    onSettingsChanged: (callback: (settings: PetSettings) => void) => () => void
    uploadCustomFolder: () => Promise<{ success: boolean; pet?: PetManifest; error?: string }>
    deleteCustom: (directoryId: string) => Promise<{ success: boolean; error?: string }>
  }
  file: import("../shared/file-jobs").FileJobsApi & {
    readDraftChatImage: (request: DraftChatImageRequest) => Promise<string>
    previewMessageDocument: (
      request: ChatImageStatusRequest,
      query: import("../shared/attachment-preview").SentDocumentQuery
    ) => Promise<import("../shared/attachment-preview").SentDocument | null>
    previewMessageFigures: (
      request: ChatImageStatusRequest,
      query: import("../shared/attachment-preview").PreviewQuery
    ) => Promise<import("../shared/attachment-preview").PreviewFigure[]>
    preflightAttachmentDelivery: (
      request: import("../shared/ordinary-attachment-delivery").AttachmentPreflightRequest
    ) => Promise<import("../shared/ordinary-attachment-delivery").AttachmentPreflightResult>
    previewDraftFigures: (
      request: Omit<DraftChatImageRequest, "imageId">,
      query: import("../shared/attachment-preview").PreviewPixels
    ) => Promise<import("../shared/attachment-preview").PreviewFigure[]>
    readMessageChatImages: (request: ChatImageStatusRequest) => Promise<DraftAttachmentImage[]>
    inspectMentionAttachment: (
      request: WorkspaceChatImageRequest,
      modelId?: string
    ) => Promise<import("../shared/file-attachment").WorkspaceMentionInspection>
    attachWorkspaceImage: (request: WorkspaceChatImageRequest) => Promise<ParsedAttachment>
    updateImageOwners: (request: ChatImageOwnerRequest) => Promise<void>
    chatImageSubmissionStatus: (
      request: ChatImageStatusRequest
    ) => Promise<ChatImageSubmissionStatus>
    parseSelected: (request: AttachmentGrantParseRequest) => Promise<{
      success: boolean
      attachment?: ParsedAttachment
      error?: string
    }>
    parseSelectedDocument: (request: SelectedDocumentGrantParseRequest) => Promise<{
      success: boolean
      attachment?: ParsedAttachment
      error?: string
    }>
    parseSelectedImage: (request: SelectedImageGrantParseRequest) => Promise<{
      success: boolean
      image?: ParsedInlineImage
      error?: string
    }>
    parseBytes: (request: AttachmentBytesParseRequest) => Promise<{
      success: boolean
      attachment?: ParsedAttachment
      error?: string
    }>
    select: (
      scope?: AttachmentPickerKind | import("../shared/file-jobs").FileJobScope
    ) => Promise<AttachmentFileSelectionResult>
    selectDirectory: (options?: {
      title?: string
    }) => Promise<{ canceled: boolean; filePaths: string[] }>
    supportedExtensions: () => Promise<string[]>
    selectCode: () => Promise<{ canceled: boolean; filePaths: string[] }>
    reauthorizePath: (payload: {
      targetPath: string
      kind: "file" | "directory"
      defaultPath?: string
    }) => Promise<{ success: boolean; canceled?: boolean; grantedPath?: string; error?: string }>
    readText: (filePath: string) => Promise<{
      success: boolean
      filename?: string
      content?: string
      error?: string
      errorCode?: "ACCESS_DENIED" | "PROTECTED" | "TOO_LARGE"
    }>
    readDataUrl: (filePath: string) => Promise<{
      success: boolean
      filename?: string
      dataUrl?: string
      size?: number
      error?: string
      errorCode?: "ACCESS_DENIED" | "PROTECTED"
    }>
  }
  marketSkillShortcut: {
    get: () => Promise<MarketSkillShortcutResult<MarketSkillShortcutBinding>>
    resolve: (
      selection: MarketSkillShortcutSelection
    ) => Promise<MarketSkillShortcutResult<MarketSkillShortcutSkillState<SkillMetadata>>>
    install: (
      selection: MarketSkillShortcutSelection
    ) => Promise<MarketSkillShortcutResult<MarketSkillShortcutSkillState<SkillMetadata>>>
  }
  skills: {
    marketCatalog: () => Promise<MarketSkillCatalogPage>
    onMarketCatalogChanged: (callback: () => void) => () => void
    catalog: {
      read: (
        input: SkillPluginCatalogPageInput,
        requestScope: string
      ) => Promise<SkillPluginCatalogPage>
      cancel: (requestScope: string) => Promise<void>
    }
    list: () => Promise<SkillMetadata[]>
    listPlugins: () => Promise<SkillMetadata[]>
    requestPreviewGrant: (request: SkillPreviewGrantRequest) => Promise<SkillPreviewGrantResult>
    cancelPreviewGrant: () => Promise<void>
    read: (skillPath: string) => Promise<{ success: boolean; content?: string; error?: string }>
    write: (skillPath: string, content: string) => Promise<{ success: boolean; error?: string }>
    readBinary: (
      skillPath: string
    ) => Promise<{ success: boolean; content?: string; mimeType?: string; error?: string }>
    listFiles: (
      skillPath: string
    ) => Promise<{ success: boolean; files?: string[]; error?: string }>
    readTextBundle: (skillPath: string) => Promise<{
      success: boolean
      files?: Array<{ path: string; content: string }>
      skipped?: Array<{ path: string; reason: string }>
      error?: string
    }>
    getDisabled: () => Promise<string[]>
    setDisabled: (skillNames: string[]) => Promise<void>
    setDisabledState: (skillId: string, disabled: boolean) => Promise<string[]>
    backupForCloudEvolution: (payload: {
      skillPath: string
      candidateId: string
      skillName: string
      sourceVersion?: string | null
      targetVersion?: string | null
    }) => Promise<{ success: boolean; backupId?: string; backupPath?: string; error?: string }>
    restoreCloudEvolutionBackup: (
      backupId: string
    ) => Promise<{ success: boolean; skillName?: string; error?: string }>
    applyPluginSkillEvolution: (payload: {
      skillPath: string
      candidateId: string
      skillName: string
      buffer: ArrayBuffer
      fileName: string
      sourceVersion?: string | null
      targetVersion?: string | null
    }) => Promise<{ success: boolean; backupId?: string; error?: string }>
    rollbackPluginSkillEvolution: (
      backupId: string
    ) => Promise<{ success: boolean; skillName?: string; error?: string }>
    exportCloudEvolutionBackup: (
      backupId: string,
      targetDir: string
    ) => Promise<{ success: boolean; exportedPath?: string; error?: string }>
    upload: (
      buffer: ArrayBuffer,
      fileName: string,
      options?: {
        allowNestedNameDuplicates?: boolean
        origin?: "market" | "local"
        templateDependency?: { version?: string; skillId?: number; versionId?: number }
        marketplace?: { name: string; id?: string }
      }
    ) => Promise<{
      success: boolean
      skillName?: string
      error?: string
      nestedNameConflicts?: Array<{ name: string; relativePath: string }>
    }>
    extractMarkdownFromZip: (
      buffer: ArrayBuffer,
      fileName?: string
    ) => Promise<{ success: boolean; filePath?: string; content?: string; error?: string }>
    exportForMarket: (
      skillPath: string,
      options?: { includeNestedSkills?: boolean }
    ) => Promise<{ success: boolean; fileName?: string; buffer?: ArrayBuffer; error?: string }>
    delete: (skillPath: string) => Promise<{ success: boolean; error?: string }>
    onChanged: (callback: (payload: { reason?: string }) => void) => () => void
  }
  mcp: {
    list: () => Promise<McpConnectorConfig[]>
    listForBots: () => Promise<Pick<McpConnectorConfig, "id" | "name" | "enabled" | "kind">[]>
    create: (config: McpConnectorUpsert) => Promise<{ id: string }>
    update: (config: McpConnectorUpsert & { id: string }) => Promise<{ id: string }>
    delete: (id: string) => Promise<void>
    setEnabled: (id: string, enabled: boolean) => Promise<void>
    testConnection: (params: {
      id?: string
      config?: McpConnectorUpsert
      url?: string
      advanced?: McpConnectorConfig["advanced"]
    }) => Promise<{ success: boolean; tools?: string[]; error?: string }>
    previewImport: (params: McpImportConfigRequest) => Promise<McpImportPreviewResult>
    importConfig: (params: McpImportConfigApplyRequest) => Promise<McpImportApplyResult>
  }
  memory: {
    listProjects: (request?: {
      workspacePath?: string | null
      requestScope?: string
      cursor?: string
      limit?: number
    }) => Promise<{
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
    }>
    listFiles: (request?: {
      scope?: "global" | "project"
      workspacePath?: string | null
      projectId?: string | null
      requestScope?: string
      cursor?: string
      limit?: number
    }) => Promise<{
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
    }>
    readFile: (
      name: string,
      request?: {
        scope?: "global" | "project"
        workspacePath?: string | null
        projectId?: string | null
        requestScope?: string
      }
    ) => Promise<{
      content: string
      bytesRead: number
      totalBytes: number
      truncated: boolean
      truncatedReason?: "response-bytes" | "file-size"
    }>
    cancelCatalog: (requestScope?: string) => Promise<void>
    deleteFile: (
      name: string,
      request?: {
        scope?: "global" | "project"
        workspacePath?: string | null
        projectId?: string | null
      }
    ) => Promise<void>
    getEnabled: () => Promise<boolean>
    getProjectModeEnabled: () => Promise<boolean>
    setEnabled: (enabled: boolean) => Promise<void>
    getDreamEnabled: () => Promise<boolean>
    setDreamEnabled: (enabled: boolean) => Promise<void>
    getStats: (request?: {
      scope?: "global" | "project"
      workspacePath?: string | null
      projectId?: string | null
      requestScope?: string
    }) => Promise<{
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
    }>
    consolidate: (request?: {
      scope?: "global" | "project"
      workspacePath?: string | null
      projectId?: string | null
    }) => Promise<{
      archived: number
      merged: number
      created: number
      skipped: number
    }>
    onChanged: (callback: () => void) => () => void
  }
  taskMmd: {
    getSettings: () => Promise<TaskMmdSettings>
    setSettings: (patch: Partial<TaskMmdSettings>) => Promise<TaskMmdSettings>
    getSnapshot: (threadId: string) => Promise<TaskMmdSnapshot>
    clearThread: (threadId: string) => Promise<void>
    getDirectorySize: (threadId: string) => Promise<number>
    getCompileModelInfo: (threadId: string) => Promise<TaskMmdCompileModelInfo>
    onChanged: (callback: (payload: { threadId?: string }) => void) => () => void
  }
  taskCommitBinding: TaskCommitBindingApi
  autoCommit: {
    getSettings: () => Promise<AgentAutoCommitSettings>
    saveSettings: (updates: Partial<AgentAutoCommitSettings>) => Promise<AgentAutoCommitSettings>
    getWorkspaceCard: (workspacePath: string) => Promise<AgentAutoCommitWorkspaceCard>
    saveWorkspaceCard: (
      workspacePath: string,
      cardNumber?: string
    ) => Promise<AgentAutoCommitWorkspaceCard>
  }
  expertAgents: {
    list: () => Promise<import("../shared/expert-agent-types").ExpertAgentEntry[]>
    setEnabled: (name: string, enabled: boolean) => Promise<string[]>
  }
  taskCards: {
    list: (query?: TaskCardsQuery) => Promise<TaskCardsListResult>
  }
  browser: BrowserApi
  lsp: {
    getConfig: () => Promise<LspConfig>
    saveConfig: (updates: Partial<LspConfig>) => Promise<void>
    resetConfig: () => Promise<LspConfig>
    start: (projectRoot: string) => Promise<void>
    stop: (projectRoot: string) => Promise<void>
    isRunning: (projectRoot: string) => Promise<boolean>
    getStatus: (projectRoot: string | null) => Promise<LspStatus>
    getDownloadTarget: () => Promise<{ name: string; filenames: string[] }>
    getDownloadState: () => Promise<{
      isDownloading: boolean
      progress: { percent: number; transferred: number; total: number } | null
    }>
    downloadVsix: () => Promise<{ success: boolean; path?: string; error?: string }>
    importVsix: () => Promise<{ success: boolean; path?: string; error?: string }>
    saveDownloadedVsix: (
      buffer: ArrayBuffer,
      fileName?: string
    ) => Promise<{ success: boolean; path?: string; error?: string }>
    onDownloadState: (
      callback: (state: {
        isDownloading: boolean
        progress: { percent: number; transferred: number; total: number } | null
      }) => void
    ) => () => void
    definition: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }) => Promise<LspLocation[]>
    references: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }) => Promise<LspLocation[]>
    hover: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }) => Promise<LspHoverResult | null>
    implementation: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }) => Promise<LspLocation[]>
    documentSymbols: (params: { projectRoot: string; filePath: string }) => Promise<LspSymbol[]>
    workspaceSymbol: (params: { projectRoot: string; query: string }) => Promise<LspSymbol[]>
    diagnostics: (params: { projectRoot: string; filePath?: string }) => Promise<LspDiagnostic[]>
    prepareCallHierarchy: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }) => Promise<LspCallHierarchyItem[]>
    incomingCalls: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }) => Promise<LspCallHierarchyIncomingCall[]>
    outgoingCalls: (params: {
      projectRoot: string
      filePath: string
      line: number
      column: number
    }) => Promise<LspCallHierarchyOutgoingCall[]>
    detectJavaProject: (dirPath: string) => Promise<boolean>
    onDiagnostics: (callback: (diagnostics: LspDiagnostic[]) => void) => () => void
    onChanged: (callback: () => void) => () => void
  }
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
    }) => Promise<string>
    write: (id: string, data: string) => void
    resize: (id: string, cols: number, rows: number) => void
    dispose: (id: string) => Promise<void>
    selectDir: () => Promise<string | null>
    ack: (id: string, bytes: number) => void
    onData: (id: string, callback: (data: string, bytes: number) => void) => () => void
    onExit: (id: string, callback: (code: number | null) => void) => () => void
  }
  keepAwake: {
    get: () => Promise<boolean>
    set: (enabled: boolean) => Promise<void>
  }
  scheduledTasks: {
    list: () => Promise<ScheduledTask[]>
    create: (config: ScheduledTaskUpsert) => Promise<{ id: string }>
    update: (config: ScheduledTaskUpsert & { id: string }) => Promise<{ id: string }>
    delete: (id: string) => Promise<void>
    setEnabled: (id: string, enabled: boolean) => Promise<void>
    runNow: (id: string) => Promise<void>
    cancel: (id: string) => Promise<void>
    isRunning: (id: string) => Promise<boolean>
    onChanged: (callback: () => void) => () => void
    listenToStream: (
      threadId: string,
      callback: (event: { type: string; [key: string]: unknown }) => void
    ) => () => void
    listenToThreadActivity: (
      callback: (activity: {
        threadId: string
        type: string
        internalNotificationTurn?: boolean
      }) => void
    ) => () => void
  }
  heartbeat: {
    getConfig: () => Promise<HeartbeatConfig>
    saveConfig: (updates: Partial<HeartbeatConfig>) => Promise<void>
    getContent: () => Promise<string>
    saveContent: (content: string) => Promise<void>
    runNow: () => Promise<void>
    cancel: () => Promise<void>
    isRunning: () => Promise<boolean>
    resetConfig: () => Promise<HeartbeatConfig>
    onChanged: (callback: () => void) => () => void
    listenToStream: (
      threadId: string,
      callback: (event: { type: string; [key: string]: unknown }) => void
    ) => () => void
  }
  builtinRobot: {
    cancelThread: (threadId: string) => Promise<boolean>
    getStatus: () => Promise<BuiltinRobotStatus>
    getRemoteAccess: () => Promise<BuiltinRobotRemoteAccessOverview>
    setThreadRemoteAccess: (
      threadId: string | ConversationSubject,
      enabled: boolean
    ) => Promise<BuiltinRobotRemoteAccessOverview>
    setFeatureRemoteAccess: (
      projectId: string,
      featureSlug: string,
      enabled: boolean
    ) => Promise<BuiltinRobotRemoteAccessOverview>
    listGrantableFeatures: () => Promise<BuiltinRobotGrantableFeature[]>
    saveSettings: (updates: Partial<BuiltinRobotSettings>) => Promise<BuiltinRobotStatus>
    reconnect: () => Promise<BuiltinRobotStatus>
    disconnect: () => Promise<BuiltinRobotStatus>
    cleanupLegacy: () => Promise<BuiltinRobotStatus>
    onStatus: (callback: (status: BuiltinRobotStatus) => void) => () => void
  }
  plugins: {
    marketSourceAccess: (
      type: "skill" | "plugin",
      name: string,
      id?: string
    ) => Promise<"owner" | "whitelist" | undefined>
    list: () => Promise<PluginMetadata[]>
    install: (
      buffer: ArrayBuffer,
      fileName: string,
      origin?: "market" | "local",
      version?: string,
      marketplace?: PluginMetadata["marketplace"]
    ) => Promise<{ success: boolean; pluginName?: string; error?: string }>
    installFromDir: () => Promise<{ success: boolean; pluginName?: string; error?: string }>
    exportForMarket: (
      id: string,
      options?: { version?: string | null }
    ) => Promise<{ success: boolean; fileName?: string; buffer?: ArrayBuffer; error?: string }>
    delete: (id: string) => Promise<{ success: boolean; error?: string }>
    setEnabled: (id: string, enabled: boolean) => Promise<void>
    setOriginsBatch: (
      updates: Array<{ id: string; origin: "market" | "local" }>
    ) => Promise<{ success: boolean; error?: string }>
    getDetail: (id: string) => Promise<PluginDetail>
    inspectZip: (buffer: ArrayBuffer) => Promise<PluginDetail>
    listHooks: () => Promise<PluginHookMetadata[]>
    setHookEnabled: (
      pluginId: string,
      hookId: string,
      enabled: boolean
    ) => Promise<{ success: boolean; error?: string }>
    listFiles: (pluginId: string) => Promise<{
      success: boolean
      files?: Array<{ path: string; relativePath: string; editable: boolean }>
      root?: string
      pluginEditable?: boolean
      error?: string
    }>
    readFile: (
      pluginId: string,
      filePath: string
    ) => Promise<{ success: boolean; content?: string; editable?: boolean; error?: string }>
    writeFile: (
      pluginId: string,
      filePath: string,
      content: string
    ) => Promise<{ success: boolean; error?: string }>
  }
  designCanvasPlugins: {
    list: () => Promise<CanvasPluginRecord[]>
    get: (id: string) => Promise<CanvasPluginRecord | null>
    inspectZip: (buffer: ArrayBuffer) => Promise<unknown>
    pickZip: () => Promise<{ canceled: boolean; fileName?: string; buffer?: ArrayBuffer; inspection?: unknown }>
    installZip: (buffer: ArrayBuffer, options?: { allowDowngrade?: boolean; grantedPermissions?: CanvasPluginPermission[] }) => Promise<CanvasPluginRecord>
    pickDevDir: () => Promise<{ canceled: boolean; rootDir?: string }>
    linkDev: (rootDir: string) => Promise<CanvasPluginRecord>
    unlinkDev: (id: string) => Promise<CanvasPluginRecord | null>
    setEnabled: (id: string, enabled: boolean) => Promise<CanvasPluginRecord>
    start: (id: string, context?: { sessionId?: string; editorEpoch?: string; incarnation?: number }) => Promise<CanvasPluginRecord | null>
    stop: (id: string) => Promise<CanvasPluginRecord | null>
    restart: (id: string, context?: { sessionId?: string; editorEpoch?: string; incarnation?: number }) => Promise<CanvasPluginRecord | null>
    permissions: (id: string) => Promise<CanvasPluginPermission[]>
    grantPermission: (id: string, permission: CanvasPluginPermission) => Promise<CanvasPluginRecord>
    revokePermission: (id: string, permission: CanvasPluginPermission) => Promise<CanvasPluginRecord>
    setNetworkDomains: (id: string, domains: string[]) => Promise<CanvasPluginRecord>
    networkFetch: (id: string, request: { url: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array }) => Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>
    rollback: (id: string) => Promise<CanvasPluginRecord>
    logs: (id: string) => Promise<string[]>
    uninstall: (id: string, clearStorage?: boolean) => Promise<CanvasPluginRecord>
    storageGet: (id: string, key: string) => Promise<string | null>
    storageSet: (id: string, key: string, value: string) => Promise<void>
    storageDelete: (id: string, key: string) => Promise<void>
    storageClear: (id: string) => Promise<void>
    openView: (id: string, options?: { bounds?: Electron.Rectangle; html?: string; width?: number; height?: number; visible?: boolean }) => Promise<{ ok: boolean }>
    closeView: (id: string) => Promise<{ ok: boolean }>
    setModalVisibility: (visible: boolean) => void
    registerSurfaceHost: (registered?: boolean, hostId?: string) => Promise<{ ok: boolean }>
    listViews: () => Promise<import("../shared/design-canvas-plugin").CanvasPluginViewState[]>
    setSurfaceBounds: (pluginId: string, bounds: Electron.Rectangle, hostId?: string) => Promise<{ ok: boolean }>
    setSurfaceVisibility: (visible: boolean, hostId?: string) => Promise<{ ok: boolean }>
    setViewVisibility: (pluginId: string, visible: boolean) => Promise<{ ok: boolean }>
    disposeForCanvas: (hostId?: string) => Promise<{ ok: boolean }>
    onViewState: (callback: (event: import("../shared/design-canvas-plugin").CanvasPluginViewState) => void) => () => void
    onState: (callback: (event: CanvasPluginStateEvent) => void) => () => void
    onCrash: (callback: (event: unknown) => void) => () => void
    onOpenManager: (callback: () => void) => () => void
  }
  chatx: {
    getConfig: () => Promise<ChatXConfig>
    saveConfig: (updates: Partial<ChatXConfig>) => Promise<void>
    restart: () => Promise<void>
    cancelByThread: (threadId: string) => Promise<boolean>
  }
  design: import("../shared/design-capability").DesignAttachmentApi & {
    canvas: DesignCanvasApi<DesignSessionSnapshot>
    importTemplate: DesignTemplateApi["importTemplate"]
    updateTemplateAssociation: DesignTemplateApi["updateTemplateAssociation"]
    listImportedTemplates: DesignTemplateApi["listImportedTemplates"]
    readTemplate: DesignTemplateApi["readTemplate"]
    readSystem: DesignSystemLibraryApi["readSystem"]
    saveSystem: DesignSystemLibraryApi["saveSystem"]
    selectSystemFile: DesignSystemLibraryApi["selectSystemFile"]
    exportSystem: DesignSystemLibraryApi["exportSystem"]
    extractSystem: DesignSystemLibraryApi["extractSystem"]
    cancelSystemExtraction: DesignSystemLibraryApi["cancelSystemExtraction"]
    onSystemExtractionProgress: DesignSystemLibraryApi["onSystemExtractionProgress"]
    sessions: DesignSessionApi & DesignGroupApi
    generate: (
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
      modelId?: string,
      history?: Array<{ role: "user" | "assistant"; content: string }>,
      tabId?: string
    ) => () => void
    storeHtml: (tabId: string, html: string) => Promise<{ ok: boolean }>
    projectedCanvasFile: (sessionId: string) => Promise<string>
    saveArtifact: (
      tabId: string,
      html: string,
      workspacePath?: string,
      metadata?: Record<string, unknown>,
      workspaceGuard?: import("../shared/managed-design-session").DesignWorkspaceGuard
    ) => Promise<{ success: boolean; filePath?: string; error?: string }>
    saveArtifactFile: (
      filePath: string,
      html: string,
      workspacePath?: string,
      metadata?: Record<string, unknown>,
      workspaceGuard?: import("../shared/managed-design-session").DesignWorkspaceGuard
    ) => Promise<{ success: boolean; filePath?: string; error?: string }>
    importFromUrl: DesignUrlImportApi["importFromUrl"]
    cancelUrlImport: DesignUrlImportApi["cancelUrlImport"]
    finishUrlImport: DesignUrlImportApi["finishUrlImport"]
    commitUrlImport: DesignUrlImportApi["commitUrlImport"]
    prepareUrlImportForEditing: DesignUrlImportApi["prepareUrlImportForEditing"]
    onUrlImportProgress: DesignUrlImportApi["onUrlImportProgress"]
    openImportBrowser: DesignUrlImportApi["openImportBrowser"]
    controlImportInteractions: DesignUrlImportApi["controlImportInteractions"]
    stageImportPackage: (request: DesignPackageStageRequest) => Promise<DesignPackageStageResult>
    cancelImportPackage: (stageId: string) => Promise<{ canceled: boolean }>
    commitImportPackageBatch: (
      params: DesignPackageBatchCommitParams
    ) => Promise<DesignPackageBatchResult>
    onImportPackageProgress: (
      listener: (progress: DesignPackageImportProgress) => void
    ) => () => void
    commitImportPackage: (params: DesignPackageCommitParams) => Promise<{
      success: boolean
      snapshot?: DesignSessionSnapshot
      artifactPackage?: DesignArtifactPackageRef | null
      missingAssets?: string[]
      outOfScopeAssets?: string[]
      warnings?: string[]
      error?: string
    }>
    importPageAssets: (
      request: DesignImportPageAssetsRequest
    ) => Promise<DesignImportPageAssetsResult>
    readRequirementDesignPage: (
      request: DesignRequirementPageRequest
    ) => Promise<DesignRequirementPageResult>
    recoverRequirementBaseline: (
      request: DesignRequirementBaselineRecoveryRequest
    ) => Promise<DesignRequirementBaselineRecoveryResult>
    acquirePreviewUrl: (
      sessionId: string,
      kind: "canvas" | "draft",
      runId?: string,
      variationId?: DesignPreviewVariationId,
      search?: string,
      hash?: string
    ) => Promise<{
      success: boolean
      ticket?: DesignAssetPreviewTicket
      error?: string
    }>
    releasePreviewUrl: (token: string) => Promise<{ released: boolean }>
    transferDraftAttachments: (draftId: string, sessionId: string) => Promise<{ success: boolean; error?: string }>
    readAttachmentImage: (sessionId: string, attachmentId: string) => Promise<{ base64: string; mimeType: string }>
    syncContextFiles: (params: {
      workspacePath?: string
      expectedWorkspaceRevision?: number
      designSessionId?: string
      kind: "attachments" | "code"
      files: Array<{ filename: string; sourcePath?: string; attachmentId?: string; attachmentScope?: "design" | "design-draft"; content?: string }>
    }) => Promise<{
      success: boolean
      dirPath?: string
      files?: Array<{ sourcePath: string; targetPath: string; filename: string }>
      error?: string
    }>
    readArtifact: (
      tabId: string,
      workspacePath?: string
    ) => Promise<{
      success: boolean
      filePath?: string
      html?: string
      metadata?: unknown
      error?: string
    }>
    readArtifactFile: (
      filePath: string,
      workspacePath?: string
    ) => Promise<{
      success: boolean
      filePath?: string
      html?: string
      metadata?: unknown
      error?: string
    }>
    getArtifactPackageInfo: (
      filePath: string,
      workspacePath?: string,
      sessionId?: string
    ) => Promise<{
      success: boolean
      filePath?: string
      dirPath?: string
      entryRelativePath?: string
      relatedFileCount?: number
      isPackage?: boolean
      error?: string
    }>
    exportArtifactPackage: (
      filePath: string,
      workspacePath?: string,
      options?: { sessionId?: string; suggestedName?: string; saveDialog?: boolean }
    ) => Promise<{
      success: boolean
      fileName?: string
      savedPath?: string
      canceled?: boolean
      buffer?: ArrayBuffer
      relatedFileCount?: number
      error?: string
    }>
    listSystems: () => Promise<DesignSystemInfo[]>
    listTemplates: () => Promise<DesignTemplateInfo[]>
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
    ) => () => void
    askQuestions: (
      sessionId: string,
      prompt: string,
      onEvent: (event: {
        type: string
        question?: unknown
        questions?: unknown[]
        error?: string
      }) => void,
      modelId?: string,
      designSystemId?: string,
      attachmentImageIds?: string[]
    ) => () => void
    generateFromImage: (
      sessionId: string,
      prompt: string,
      imageData: string,
      mimeType: string,
      onEvent: (event: { type: string; token?: string; html?: string; error?: string }) => void,
      modelId?: string,
      designSystemId?: string
    ) => () => void
    cancel: (sessionId: string) => Promise<void>
    saveVariant: (variantId: string, html: string) => Promise<{ filePath: string }>
  }
  designMarket: DesignMarketApi
  requirements: RequirementsApi
  sandbox: {
    getMode: () => Promise<"none" | "unelevated" | "readonly" | "elevated">
    setMode: (mode: "none" | "unelevated" | "readonly" | "elevated") => Promise<void>
    checkElevatedSetup: () => Promise<{ setupComplete: boolean }>
    runElevatedSetup: (workspacePaths?: string[]) => Promise<{ success: boolean; error?: string }>
    getYoloMode: () => Promise<boolean>
    setYoloMode: (yolo: boolean) => Promise<void>
    getFailureFuseWarning: () => Promise<boolean>
    setFailureFuseWarning: (enabled: boolean) => Promise<void>
    getFailureFuseModelFeedback: () => Promise<boolean>
    setFailureFuseModelFeedback: (enabled: boolean) => Promise<void>
    getFailureFuseDebug: () => Promise<boolean>
    setFailureFuseDebug: (enabled: boolean) => Promise<void>
    getPendingApprovals: (threadId: string) => Promise<unknown[]>
    isNuxNeeded: () => Promise<boolean>
    completeNux: (mode: "elevated" | "unelevated" | "none") => Promise<void>
    getApprovalRules: () => Promise<Array<{ pattern: string; decision: string }>>
    deleteApprovalRule: (pattern: string) => Promise<void>
    sendApprovalDecision: (decision: {
      requestId: string
      type: "approve" | "approve_session" | "approve_permanent" | "reject" | "error"
      tool_call_id: string
      savedToolName?: string
      savedToolDescription?: string
      commitResult?: { success: boolean; commitMessage?: string; error?: string }
      pushResult?: { success: boolean; error?: string }
    }) => void
    onApprovalRequest: (threadId: string, callback: (request: unknown) => void) => () => void
    onApprovalResolved: (
      threadId: string,
      callback: (data: { requestId: string; decision: "approve" | "reject" }) => void
    ) => () => void
    onApprovalTimeout: (
      threadId: string,
      callback: (data: { requestId: string }) => void
    ) => () => void
    onApprovalCancel: (
      threadId: string,
      callback: (data: { requestId: string; reason?: string }) => void
    ) => () => void
    onChanged: (callback: () => void) => () => void
  }
  userInput: {
    sendResponse: (response: UserInputResponse) => Promise<boolean>
    submitResponse: (response: UserInputResponse) => Promise<{ accepted: boolean; code?: string }>
    rebindDesignRequest: (requestId: string, sessionId: string, runId: string) => Promise<UserInputRequest | null>
    getPending: (threadId: string) => Promise<UserInputRequest | null>
    onRequest: (threadId: string, callback: (request: UserInputRequest) => void) => () => void
    onCancel: (
      threadId: string,
      callback: (data: { requestId: string; reason?: string }) => void
    ) => () => void
  }
  skillEvolution: {
    /** Phase 1 — intent banner: "Want to save this as a skill?" */
    onIntentRequest: (
      callback: (req: {
        threadId?: string
        requestId: string
        summary: string
        toolCallCount: number
        turnCount: number
        mode: "mode_a_rule" | "mode_b_llm"
        recommendationReason?: string
        /** Opaque context payload — cache in renderer and pass back on retry */
        context: unknown
      }) => void
    ) => () => void
    intentResponse: (requestId: string, accepted: boolean) => Promise<boolean>
    /**
     * Manually retry a failed skill generation. Skips the intent banner and
     * jumps straight to generate → confirm → write.
     */
    retryGeneration: (
      threadId: string,
      retryContext: { context: unknown; intentMode: string }
    ) => Promise<void>
    /** Phase 2 — full detail dialog: show skill preview for final adoption */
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
    ) => () => void
    confirmResponse: (requestId: string, approved: boolean, content?: string) => Promise<void>
    onBtwRequestClosed: (callback: (request: BtwSkillRequestClosed) => void) => () => void
    /** Listen to streaming generation progress from the main process */
    onGenerating: (
      callback: (event: {
        threadId?: string
        phase: "start" | "token" | "done" | "error" | "settled"
        text: string
      }) => void
    ) => () => void
  }
  optimizer: {
    run: (opts?: {
      threadId?: string
      traceLimit?: number
      mode?: "auto" | "selected"
      traceIds?: string[]
    }) => Promise<{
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
    }>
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
    ) => () => void
    onStreamStart: (cb: () => void) => () => void
    onStreamChunk: (cb: (payload: { chunk: string }) => void) => () => void
    onStreamEnd: (cb: (payload: { success: boolean; error?: string }) => void) => () => void
    getCandidates: () => Promise<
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
    >
    approve: (
      candidateId: string,
      proposedContent?: string
    ) => Promise<{ success: boolean; skillId?: string; error?: string }>
    reject: (candidateId: string) => Promise<{ success: boolean }>
    clear: () => Promise<void>
    getTraces: (opts?: { threadId?: string; limit?: number }) => Promise<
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
    >
    onAutoTriggered: (
      cb: (payload: { threadId: string; toolCallCount: number }) => void
    ) => () => void
    getTraceDetail: (traceId: string) => Promise<{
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
        /** Recorded after the byte budget was spent: shape kept, payload dropped. */
        truncated?: boolean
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
          truncated?: boolean
        }>
        tokenUsage?: {
          inputTokens?: number
          outputTokens?: number
          totalTokens?: number
          cacheReadTokens?: number
          cacheCreationTokens?: number
        }
        truncated?: boolean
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
          truncated?: boolean
        }>
        truncated?: boolean
      }>
    } | null>
    deleteTraces: (traceIds: string[]) => Promise<{
      deletedIds: string[]
      failed: Array<{ traceId: string; error: string }>
    }>
    getOnlineSkillEvolutionEnabled: () => Promise<boolean>
    setOnlineSkillEvolutionEnabled: (enabled: boolean) => Promise<void>
    getAutoPropose: () => Promise<boolean>
    setAutoPropose: (enabled: boolean) => Promise<void>
    getThreshold: () => Promise<number>
    setThreshold: (value: number) => Promise<void>
    getTurnThreshold: () => Promise<number>
    setTurnThreshold: (value: number) => Promise<void>
  }
  hooks: {
    catalog: {
      read: (input: HookCatalogPageInput) => Promise<HookCatalogPage>
      cancel: (requestScope: string) => Promise<void>
    }
    list: () => Promise<HookConfig[]>
    skills: {
      list: () => Promise<SkillHookMetadata[]>
    }
    onChanged: (callback: (data: { reason?: string; at: string }) => void) => () => void
    create: (config: HookUpsert) => Promise<{ id: string }>
    update: (config: HookUpsert & { id: string }) => Promise<{ id: string }>
    delete: (id: string) => Promise<void>
    setEnabled: (id: string, enabled: boolean) => Promise<void>
    workspace: {
      list: (workspacePath: string) => Promise<HookConfig[]>
      untrusted: (
        workspacePath: string
      ) => Promise<{ fileName: string; filePath: string; event: string; command: string }[]>
      trustAll: (workspacePath: string) => Promise<void>
      trustFile: (workspacePath: string, fileName: string, filePath: string) => Promise<void>
      runSetupMaintenance: (workspacePath: string) => Promise<void>
      onChanged: (
        callback: (data: { threadId: string; workspacePath: string }) => void
      ) => () => void
    }
    logging: {
      get: () => Promise<HookLoggingConfig>
      save: (updates: Partial<HookLoggingConfig>) => Promise<HookLoggingConfig>
      getLogDir: () => Promise<string>
      openLogDir: () => Promise<{ success: boolean; error?: string }>
      onChanged: (callback: (config: HookLoggingConfig) => void) => () => void
    }
  }
  codeExecTools: {
    list: () => Promise<ManagedSavedCodeExecTool[]>
    getSettings: () => Promise<{ codeExecEnabled: boolean }>
    setCodeExecEnabled: (enabled: boolean) => Promise<void>
    setEnabled: (id: string, enabled: boolean) => Promise<ManagedSavedCodeExecTool>
    setLastPreviewParams: (
      id: string,
      params: Record<string, unknown>
    ) => Promise<ManagedSavedCodeExecTool>
    rewrite: (payload: SavedCodeExecRewritePayload) => Promise<SavedCodeExecRewriteResult>
    update: (payload: SavedCodeExecToolUpdatePayload) => Promise<ManagedSavedCodeExecTool>
    delete: (id: string) => Promise<void>
    runPreview: (payload: SavedCodeExecPreviewPayload) => Promise<SavedCodeExecPreviewResult>
  }
  routing: {
    getMode: () => Promise<"auto" | "pinned">
    setMode: (mode: "auto" | "pinned") => Promise<void>
  }
  featureGates: {
    isEnabled: (
      name: FeatureGateKey,
      options?: FeatureGateCheckOptions
    ) => Promise<FeatureGateCheckResult>
  }
  dashboard: ProjectReportApi & {
    productModeOperations: (
      range: { from: string; to: string },
      opts?: { upperOrgLv1?: string[] }
    ) => Promise<{
      success: boolean
      data?: import("../shared/product-mode-operations").ProductOperationsData
      error?: string
    }>
    designModeOperations: (
      range: { from: string; to: string },
      opts?: { upperOrgLv1?: string[] }
    ) => Promise<{
      success: boolean
      data?: import("../shared/design-mode-operations").DesignOperationsData
      error?: string
    }>
    cancelRequests: (families?: string[]) => Promise<{ cancelled: number }>
    isAllowed: () => Promise<boolean>
    isProjectModeAllowed: () => Promise<boolean>
    isProjectAnalysisAllowed: () => Promise<boolean>
    orgFilterDefaults: () => Promise<string[]>
    isTraceEvolverReviewAdmin: () => Promise<boolean>
    isUncommittedAnalysisAllowed: () => Promise<boolean>
    isCommitPushAdmin: CommitPushAdminApi["isCommitPushAdmin"]
    previewCommitPush: CommitPushAdminApi["previewCommitPush"]
    markCommitPushed: CommitPushAdminApi["markCommitPushed"]
    isAwardsAdmin: () => Promise<boolean>
    isSkillEvalAllowed: () => Promise<boolean>
    awardsReport: (
      range: import("../shared/dashboard-awards").AwardRange,
      skillNames: string[],
      rooms: string[]
    ) => Promise<{
      success: boolean
      data?: import("../shared/dashboard-awards").AwardReport
      error?: string
    }>
    awardsTeamSkillCoverage: (
      range: { from: string; to: string },
      groups: Array<{ shi: string; skillNames: string[] }>
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    projectModePeriodMetrics: (
      input: ProjectOperationsPeriodInput
    ) => Promise<ProjectOperationsPeriodResponse>
    projectModeAnalysisAgent: (
      input: ProjectAnalysisAgentInput,
      onEvent?: ProjectAgentRunListener
    ) => Promise<ProjectAnalysisAgentResponse>
    projectMode: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardProjectModeFilterOptions & {
        refreshProjects?: boolean
        skipProjectList?: boolean
      }
    ) => Promise<{ success: boolean; data?: DashboardProjectModeData; error?: string }>
    projectModeCodeStats: (
      range: { from: string; to: string },
      opts: DashboardProjectModeFilterOptions | undefined,
      source: string | null
    ) => Promise<{
      success: boolean
      data?: { codeStats: DashboardCodeStats | null; skillCodeStats: DashboardCodeStats | null }
      error?: string
    }>
    knowledgeAccumulation: (opts?: DashboardOrgScope) => Promise<{
      success: boolean
      data?: KnowledgeAccumulationData
      error?: string
      cancelled?: boolean
    }>
    knowledgeOrgGroups: (
      roomId: string,
      opts?: DashboardOrgScope
    ) => Promise<{
      success: boolean
      data?: KnowledgeOrgItem[]
      error?: string
      cancelled?: boolean
    }>
    knowledgeRoomPeople: (
      roomId: string,
      opts?: DashboardOrgScope
    ) => Promise<{
      success: boolean
      data?: KnowledgeUserDetails
      error?: string
      cancelled?: boolean
    }>
    knowledgeUserDetails: (opts?: DashboardOrgScope) => Promise<{
      success: boolean
      data?: KnowledgeUserDetails
      error?: string
      cancelled?: boolean
    }>
    knowledgeActiveDetails: (opts?: DashboardOrgScope) => Promise<{
      success: boolean
      data?: KnowledgeActiveDetails
      error?: string
      cancelled?: boolean
    }>
    knowledgeReadDetails: (opts?: DashboardOrgScope) => Promise<{
      success: boolean
      data?: KnowledgeReadDetails
      error?: string
      cancelled?: boolean
    }>
    knowledgeReadReaders: (
      file: KnowledgeReadFileRef,
      opts?: DashboardOrgScope
    ) => Promise<{
      success: boolean
      data?: KnowledgeFileReaders
      error?: string
      cancelled?: boolean
    }>
    knowledgeProjectStats: (
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope & { createdInRangeOnly?: boolean }
    ) => Promise<{
      success: boolean
      data?: KnowledgeProjectStats
      error?: string
      cancelled?: boolean
    }>
    knowledgeRecentConstraintFiles: (opts?: DashboardOrgScope) => Promise<{
      success: boolean
      data?: KnowledgeRecentConstraintFiles
      error?: string
      cancelled?: boolean
    }>
    knowledgeCommitRate: (
      range: { from: string; to: string },
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: DashboardKnowledgeCommitRate; error?: string }>
    efficiency: (
      range: { from: string; to: string },
      opts?: {
        upperOrgLv1?: string | string[] | null
        selectedGroups?: ProjectMetricGroup[]
        factRefreshKey?: number
      } & EfficiencyPluginFilter
    ) => Promise<{ success: boolean; data?: DashboardEfficiencyData; error?: string }>
    projectMetricGroupOptions: (
      filters: ProjectMetricGroupOptions
    ) => Promise<{ success: boolean; data?: ProjectMetricGroup[]; error?: string }>
    featureDeliveryOrgOptions: (
      filters: FeatureDeliveryFilters
    ) => Promise<{ success: boolean; data?: FeatureDeliveryOrgOptions; error?: string }>
    featureDelivery: (
      filters: FeatureDeliveryFilters,
      page: number,
      pageSize: number
    ) => Promise<{ success: boolean; data?: FeatureDeliveryPage; error?: string }>
    featureDeliveryExport: (
      filters: FeatureDeliveryFilters
    ) => Promise<{ success: boolean; filePath?: string; canceled?: boolean; error?: string }>
    personalEfficiency: (
      filters: PersonalEfficiencyFilters,
      sapId?: string
    ) => Promise<{ success: boolean; data?: PersonalEfficiencyData; error?: string }>
    personalEfficiencyExport: (
      filters: PersonalEfficiencyFilters,
      options?: PersonalEfficiencyExportOptions
    ) => Promise<{ success: boolean; filePath?: string; canceled?: boolean; error?: string }>
    projectMetricOverview: (
      filters: ProjectMetricFilters
    ) => Promise<{ success: boolean; data?: ProjectMetricOverviewData; error?: string }>
    projectMetricIndicatorExport: (
      filters: ProjectMetricFilters
    ) => Promise<{ success: boolean; filePath?: string; canceled?: boolean; error?: string }>
    projectMetricSummary: (
      filters: ProjectMetricFilters
    ) => Promise<{ success: boolean; data?: ProjectMetricComparisonData; error?: string }>
    projectMetricTrend: (
      filters: ProjectMetricTrendFilters
    ) => Promise<{ success: boolean; data?: ProjectMetricTrendData; error?: string }>
    projectMetricProjects: (
      filters: ProjectMetricFilters,
      options?: ProjectMetricListOptions
    ) => Promise<{ success: boolean; data?: ProjectMetricProjectsData; error?: string }>
    projectModeRunAnalysis: (
      range: RunAnalysisRange,
      options?: RunAnalysisOptions
    ) => Promise<{ success: boolean; data?: RunAnalysisData; error?: string }>
    projectModeRunAnalysisExport: (
      range: RunAnalysisRange,
      options: RunAnalysisOptions,
      request: RunAnalysisExportRequest
    ) => Promise<RunAnalysisExportResult>
    projectModeRunAnalysisStages: (
      request: RunAnalysisSessionRequest
    ) => Promise<{ success: boolean; data?: RunAnalysisStages; error?: string }>
    projectModeRunAnalysisThread: (
      request: RunAnalysisSessionRequest & { traceId: string }
    ) => Promise<{ success: boolean; data?: DashboardTraceDetail[]; error?: string }>
    projectModeRunAnalysisSessions: (
      request: RunAnalysisSessionRequest
    ) => Promise<{ success: boolean; data?: RunAnalysisSessions; error?: string }>
    projectModeProjects: (
      range: { from: string; to: string },
      options?: DashboardProjectModeProjectPageOptions
    ) => Promise<{ success: boolean; data?: DashboardProjectModeProjectPageData; error?: string }>
    projectModeExportData: (
      range: { from: string; to: string },
      opts?: DashboardProjectModeFilterOptions
    ) => Promise<{ success: boolean; data?: DashboardProjectModeExportData; error?: string }>
    projectCodeTrace: (
      input: ProjectCodeTraceRequest
    ) => Promise<{ success: boolean; data?: ProjectCodeTracePage; error?: string }>
    projectModeTraces: (
      projectId: string,
      range: { from: string; to: string } | null,
      options?: DashboardProjectModeTracesOptions
    ) => Promise<{ success: boolean; data?: DashboardProjectModeTracesData; error?: string }>
    projectModeFeatureNodes: (
      projectId: string,
      featureSlug: string,
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: DashboardProjectModeFeatureNode[]; error?: string }>
    projectModeOperationalDetails: (
      scope: { projectId: string; featureSlug?: string; nodeName?: string },
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope
    ) => Promise<{
      success: boolean
      data?: DashboardProjectModeOperationalDetails
      error?: string
    }>
    projectModeStageAnalysis: (
      projectId: string,
      range: { from: string; to: string } | null,
      opts?: DashboardOrgScope & { featureSlug?: string }
    ) => Promise<{
      success: boolean
      data?: DashboardProjectModeStageAnalysis
      error?: string
    }>
    pluginAggregate: (
      adapterName: string,
      range: { from: string; to: string },
      scope?: DashboardPluginScope
    ) => Promise<{ success: boolean; data?: DashboardPluginAggregate; error?: string }>
    projectModeFeatureCommits: (
      projectId: string,
      featureSlug: string,
      range: { from: string; to: string } | null,
      options?: DashboardCommitDetailsOptions
    ) => Promise<{
      success: boolean
      data?: {
        total: number
        page: number
        pageSize: number
        pushedOnly: boolean
        items: DashboardCommitDetail[]
      }
      error?: string
    }>
    projectModeProjectCommits: (
      projectId: string,
      range: { from: string; to: string } | null,
      options?: DashboardCommitDetailsOptions
    ) => Promise<{
      success: boolean
      data?: {
        total: number
        page: number
        pageSize: number
        pushedOnly: boolean
        items: DashboardCommitDetail[]
      }
      error?: string
    }>
    botOverview: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ) => Promise<{
      success: boolean
      data?: import("../shared/bots/telemetry").BotOverviewData
      error?: string
    }>
    botActiveUsers: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope,
      cursor?: string
    ) => Promise<{
      success: boolean
      data?: import("../shared/bots/telemetry").BotActiveUsersPage
      error?: string
    }>
    overview: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    modelStats: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    overviewGroupOptions: (
      rooms: string[],
      tab: DashboardOverviewTab
    ) => Promise<{ success: boolean; data?: ProjectMetricGroup[]; error?: string }>
    orgOptions: (range: {
      from: string
      to: string
    }) => Promise<{ success: boolean; data?: string[]; error?: string }>
    userStats: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    userList: (
      range: { from: string; to: string },
      options?: DashboardUserListOptions
    ) => Promise<{ success: boolean; data?: DashboardUserListData; error?: string }>
    userGenerationSplit: (
      sapId: string,
      range: TimeRange
    ) => Promise<{ success: boolean; data?: UserGenerationSplit; error?: string }>
    userDetail: (
      sapId: string,
      range: { from: string; to: string },
      options?: DashboardUserDetailOptions
    ) => Promise<{ success: boolean; data?: DashboardUserDetail; error?: string }>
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
    ) => Promise<{ success: boolean; data?: DashboardUncommittedRankingData; error?: string }>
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
    ) => Promise<{ success: boolean; data?: DashboardUncommittedDetailData; error?: string }>
    skillUsageSummary: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      // 可选：指定技能名后，后端按技能名聚合返回用户数。
      skillNames?: string[]
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    skillUserStats: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      skillName: string
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    skillEvalSummary: (
      range: { from: string; to: string },
      options?: DashboardSkillEvalOptions
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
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
    ) => Promise<{ success: boolean; data?: DashboardAllUserItem[]; error?: string }>
    queryAllUser: () => Promise<{
      success: boolean
      data?: DashboardAllUserItem[]
      error?: string
    }>
    productivity: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    feedback: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    advancedFeatures: (
      range: { from: string; to: string },
      granularity: "day" | "week" | "month" | "custom",
      opts?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: unknown; error?: string }>
    streamHealthPage: (
      metric: StreamHealthMetric,
      range: { from: string; to: string },
      scope?: DashboardOrgScope,
      cursor?: StreamHealthCursor
    ) => Promise<{ success: boolean; data?: StreamHealthPage; error?: string }>
    streamHealthTrace: (
      traceId: string,
      range: { from: string; to: string },
      scope?: DashboardOrgScope
    ) => Promise<{ success: boolean; data?: DashboardTraceDetail[]; error?: string }>
    skillRecentTraces: (
      skill: string,
      range: { from: string; to: string },
      limit?: number,
      mode?: DashboardTraceViewMode,
      triggerScope?: DashboardTraceTriggerScope
    ) => Promise<{ success: boolean; data?: DashboardTraceDetail[]; error?: string }>
    botTraceRelations: (traceId: string, scope: DashboardThreadTraceScope, cursor?: DashboardBotTracePage["nextCursor"]) => Promise<{ success: boolean; data?: DashboardBotTracePage; error?: string }>
    threadTraces: (
      threadId: string,
      options?: DashboardThreadTraceScope,
      page?: DashboardThreadPageRequest
    ) => Promise<{ success: boolean; data?: DashboardTraceDetail[]; nextCursor?: DashboardTraceCursor; error?: string }>
    marketSkillRecentTraces: (
      skill: string,
      range: { from: string; to: string },
      limit?: number,
      mode?: DashboardTraceViewMode,
      triggerScope?: DashboardTraceTriggerScope
    ) => Promise<{ success: boolean; data?: DashboardTraceDetail[]; error?: string }>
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
            mode?: DashboardTraceViewMode
            viewMode?: DashboardTraceViewMode
            triggerScope?: DashboardTraceTriggerScope
          }
    ) => Promise<{ success: boolean; data?: DashboardSkillDetail; error?: string }>
    commitDetails: (
      range: { from: string; to: string },
      options?: DashboardCommitDetailsOptions
    ) => Promise<{
      success: boolean
      data?: {
        total: number
        page: number
        pageSize: number
        pushedOnly: boolean
        items: DashboardCommitDetail[]
      }
      error?: string
    }>
    nonGitAdoptionReports: (
      range: { from: string; to: string },
      options?: DashboardNonGitAdoptionReportsOptions
    ) => Promise<{ success: boolean; data?: DashboardNonGitAdoptionReportsData; error?: string }>
    commitAdoptionEvents: (
      commitSha: string
    ) => Promise<{ success: boolean; data?: DashboardCommitAdoptionEvents; error?: string }>
    exportSkillTraces: (payload: {
      projectMode?: boolean
      skill: string
      range: { from: string; to: string }
      page: number
      pageSize: number
      totalTraces: number
      viewMode?: DashboardTraceViewMode
      triggerScope?: DashboardTraceTriggerScope
      traces: DashboardTraceDetail[]
    }) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }>
    exportUserTraces: (payload: {
      sapId: string
      ystId?: string
      userName: string
      range: { from: string; to: string }
      page: number
      pageSize: number
      totalItems: number
      viewMode: DashboardTraceViewMode
      triggerScope: DashboardTraceTriggerScope
      projectMode: boolean
      traces: DashboardTraceDetail[]
    }) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }>
    exportExcel: (
      sheets: import("../shared/dashboard-excel").DashboardExcelSheet[],
      options?: { fileName?: string }
    ) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }>
  }
  adoption: {
    commitLines: (
      commitSha: string,
      genEventIds: string[]
    ) => Promise<{ success: boolean; data?: LocalGenAdoptionLines[]; error?: string }>
  }
  appNotifications: {
    list: () => Promise<AppNotification[]>
    decide: (input: AppDecisionInput) => Promise<AppDecisionResult>
    onChanged: (callback: () => void) => () => void
  }
  harnessBoard: {
    sidebarFeatureTimes: () => Promise<Record<string, number>>
    catalogPage: (input: HarnessBoardCatalogPageInput) => Promise<HarnessBoardCatalogPageResult>
    cancelCatalogRequests: (scope?: HarnessCatalogRequestScope) => Promise<void>
    catalog: () => Promise<{
      projects: HarnessProjectListItem[]
      registry: HarnessAdapterRegistryItem[]
    }>
    registry: () => Promise<HarnessAdapterRegistryItem[]>
    listProjects: () => Promise<HarnessProjectListItem[]>
    getDeployUnitMappings: () => Promise<HarnessDeployUnitConfig[]>
    getLeanTokenConfig: () => Promise<HarnessLeanTokenConfig>
    saveDeployUnitMappings: (
      mappings: HarnessDeployUnitConfig[]
    ) => Promise<HarnessDeployUnitConfig[]>
    saveLeanTokenConfig: (input: HarnessLeanTokenConfig) => Promise<HarnessLeanTokenConfig>
    listKnowledgeBases: () => Promise<KnowledgeBaseListResult>
    refreshKnowledgeBases: () => Promise<KnowledgeBaseListResult>
    deleteKnowledgeBase: (idKey: string) => Promise<void>
    prepareKnowledgeDeposition: (
      projectId: string,
      targetId?: string
    ) => Promise<KnowledgeDepositionWorkspace>
    syncKnowledgeBase: (
      idKey: string,
      login?: KnowledgeGitLogin
    ) => Promise<KnowledgeBaseSyncResult>
    cancelKnowledgeLogin: (operationId: string) => void
    getKnowledgePreview: (idKey: string) => Promise<HarnessKnowledgePreviewResult>
    cancelKnowledgePreviewRequests: () => Promise<void>
    getDefaultProjectDirectoryPreview: (projectId: string) => Promise<string>
    selectProjectDirectory: () => Promise<{
      workspacePath: string
      projectDir: string
      validationError: string | null
    } | null>
    createProject: (input: HarnessProjectCreateInput) => Promise<HarnessProjectMetadata>
    searchEnterpriseProjects: (
      input: HarnessEnterpriseProjectSearchInput
    ) => Promise<HarnessEnterpriseProjectSearchResult>
    verifyEnterpriseProjectCode: (projectCode: string) => Promise<boolean>
    searchDeployUnits: (
      input: HarnessDeployUnitSearchInput
    ) => Promise<HarnessDeployUnitSearchResult>
    queryPipelines: (input: HarnessPipelineQueryInput) => Promise<HarnessPipelineQueryResult>
    queryPipelineLabels: (
      input: HarnessPipelineLabelQueryInput
    ) => Promise<HarnessPipelineLabelQueryResult>
    getEnterpriseProjectDetails: (
      input: HarnessEnterpriseProjectDetailInput
    ) => Promise<HarnessEnterpriseProjectDetailResult>
    getProjectReviews: (input: HarnessProjectReviewInput) => Promise<HarnessProjectReviewResult>
    getProjectRequirementCandidates: (
      input: HarnessProjectRequirementCandidatesInput
    ) => Promise<HarnessProjectRequirementCandidatesResult>
    cancelEnterpriseRequests: (
      requestScope: "board-batch" | "selected-project" | "reviews"
    ) => Promise<void>
    createFeature: (input: HarnessFeatureCreateInput) => Promise<HarnessFeatureCreateResult>
    updateFeatureDeployUnits: (
      input: HarnessFeatureDeployUnitUpdateInput
    ) => Promise<HarnessFeatureDeployUnitBinding>
    setFeatureImManagement: (
      input: HarnessFeatureImManagementUpdateInput
    ) => Promise<HarnessFeatureDeployUnitBinding>
    ensureFeatureThreadImGrant: (
      input: HarnessFeatureThreadGrantInput
    ) => Promise<HarnessFeatureThreadGrantResult>
    getActiveManagedRunSchedules: () => Promise<ManagedRunSchedule[]>
    getManagedRunSchedule: (
      projectId: string,
      featureId: string
    ) => Promise<ManagedRunSchedule | null>
    scheduleManagedRun: (input: ManagedRunScheduleInput) => Promise<ManagedRunSchedule>
    cancelManagedRunSchedule: (input: ManagedRunScheduleIdentity) => Promise<void>
    updateManagedRunSchedule: (input: ManagedRunScheduleUpdateInput) => Promise<void>
    onManagedRunScheduleChanged: (callback: (event: ManagedRunScheduleChange) => void) => () => void
    validateManagedRunStart: (input: ManagedRunStartValidationInput) => Promise<void>
    startManagedRun: (input: ManagedRunStartInput) => Promise<ManagedRunSummary>
    stopManagedRun: (input: ManagedRunStopInput) => Promise<boolean>
    getDynamicWorkflowConfig: (projectId: string) => Promise<HarnessDynamicWorkflowConfig | null>
    getPublicAgentmdDeployUnits: (projectId: string) => Promise<string[]>
    getLocalAgentmdDeployUnitMappings: (mappings: HarnessDeployUnitMapping[]) => Promise<string[]>
    updateProject: (
      projectId: string,
      input: HarnessProjectMetadataUpdateInput
    ) => Promise<HarnessProjectMetadata>
    archiveProject: (projectId: string) => Promise<HarnessProjectMetadata>
    deleteProject: (projectId: string) => Promise<HarnessProjectMetadata>
    getProjectDetail: (projectId: string) => Promise<HarnessProjectDetailViewModel>
    getProjectDetails: (
      projectIds: string[],
      options?: { watchRefs?: boolean }
    ) => Promise<Record<string, HarnessProjectDetailViewModel>>
    stopWatchRefs: (scopeKey?: string) => Promise<void>
    getRunDetail: (projectId: string, slug: string) => Promise<HarnessRunDetailViewModel>
    getArchiveArtifactsOptions: (
      projectId: string,
      slug: string
    ) => Promise<HarnessArchiveArtifactsOptions>
    archiveArtifacts: (input: HarnessArchiveArtifactsInput) => Promise<{ writePath: string }>
    refreshRunArtifactGrant: (
      input: HarnessRunArtifactGrantRefreshInput
    ) => Promise<HarnessRunArtifactGrantRefreshResult>
    revealRunArtifact: (
      input: HarnessRunArtifactRevealInput
    ) => Promise<HarnessRunArtifactRevealResult>
    skipNode: (input: HarnessSkipNodeInput) => Promise<HarnessSkipNodeResult>
    getDialogTips: (projectId: string, slug: string) => Promise<string | null>
    getManagedRunEvents: (
      input: ManagedRunIdentity & { cursor?: ManagedRunEventCursor; limit?: number }
    ) => Promise<ManagedRunEventsPage>
    getManagedRuns: (projectId: string, featureId: string) => Promise<ManagedRunSummary[]>
    getLatestManagedRun: (projectId: string, featureId: string) => Promise<ManagedRunSummary | null>
    cancelDialogTips: () => Promise<void>
    onWatchRefsChanged: (callback: (event: HarnessWatchRefChangedEvent) => void) => () => void
    onManagedRunChanged: (callback: (event: ManagedRunChangeEvent) => void) => () => void
    onManagedRunThreadCreated: (
      callback: (event: ManagedRunThreadCreatedEvent) => void
    ) => () => void
  }
  app: {
    restart: () => Promise<void>
  }
  update: {
    check: () => Promise<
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
    >
    download: () => Promise<{ success: boolean }>
    install: () => Promise<void>
    dismiss: () => Promise<{ success: boolean }>
    rollback: () => Promise<void>
    getStatus: () => Promise<{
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
    }>
    getStartupResult: () => Promise<{ updatedFrom?: string; updatedTo?: string }>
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
    ) => () => void
    onProgress: (
      callback: (progress: {
        percent: number
        transferred: number
        total: number
        speed: string
        phase: "downloading" | "verifying" | "extracting"
        message: string
      }) => void
    ) => () => void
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
    ) => () => void
    onError: (callback: (err: { message: string; silent?: boolean }) => void) => () => void
  }
  git: {
    currentBranch: (cwd?: string, forSwitcher?: true) => Promise<GitCurrentBranchResult>
    cancelBranchProbe: () => Promise<void>
    readBranchHead: (gitDir: string) => Promise<string | null | undefined>
    cancelBranchHead: () => Promise<void>
    cancelCommitGraph: () => Promise<void>
    getCommitGraph: (
      cwd?: string,
      skip?: number,
      snapshot?: string,
      forDialog?: true
    ) => Promise<GitGraphPage>
    cancelBranchList: () => Promise<void>
    listBranches: (
      cwd?: string,
      options?: { refreshRemote?: boolean }
    ) => Promise<GitBranchListResult>
    listBranchMenu: (
      cwd?: string,
      options?: { refreshRemote?: boolean; paged?: true }
    ) => Promise<GitBranchMenuResult>
    readBranchMenuPage: (cursor: GitBranchMenuCursor) => Promise<GitBranchMenuPage>
    getChangedFileCount: (cwd?: string, branch?: string | null) => Promise<number>
    switchBranch: (
      branch: string,
      cwd?: string,
      kind?: GitBranchKind
    ) => Promise<GitBranchMutationResult>
    createBranch: (branch: string, cwd?: string) => Promise<GitBranchMutationResult>
  }
  gitPanel: {
    getCommitHistory: (
      threadId: string,
      options?: GitPanelOperationOptions
    ) => Promise<{
      success: boolean
      projectPath: string | null
      records: GitCommitHistoryRecord[]
      error?: string
    }>
  }
}

declare global {
  interface Window {
    electron: ElectronAPI
    api: CustomAPI
  }
}
