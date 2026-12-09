import { readConversationRounds, type ConversationRounds } from "../../../../shared/dashboard-conversation-rounds"
import type { BotTraceAttribution } from "../../../../shared/bots/telemetry"
import type { ProjectMetricGroup } from "../../../../shared/project-metrics"
import type {
  EfficiencyDevComputeResult,
  EfficiencyPluginFilter
} from "../../../../shared/dashboard-efficiency-compute"
import type { ProjectAttentionSortKey } from "../../../../shared/project-attention"
import {
  parseToolUsageAggs,
  type DashboardToolUsageCoverage
} from "../../../../shared/dashboard-tool-usage"
/**
 * Dashboard data fetching hook
 */
import { useState, useEffect, useCallback, useRef } from "react"
import type { SkillAdoptionRankingItem } from "./skill-adoption-ranking"
import type {
  LocalAdoptionLine,
  LocalGeneratedLineDetail,
  LocalGeneratedLineStatus,
  LocalGenAdoptionLines
} from "../../../../shared/adoption-trace-types"
import type { DashboardKnowledgeCommitRate } from "../../../../shared/dashboard-knowledge-commit-rate"

// ─────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────

export type Granularity = "day" | "week" | "month" | "custom"
export type DashboardTraceViewMode = "thread" | "trace"
export type DashboardTraceTriggerScope = import("../../../../shared/dashboard-thread-trace-scope").DashboardTraceTriggerScope

export interface TimeRange {
  from: string
  to: string
}

export interface OverviewData {
  conversationRounds?: ConversationRounds
  toolUsageCoverage?: DashboardToolUsageCoverage
  totalCalls: number
  activeUsers: number
  avgDurationMs: number
  inputTokens: number
  outputTokens: number
  codeGeneratedLines: number
  codeDeletedLines: number
  codeEffectiveGeneratedLines: number
  codeMeasuredGeneratedLines: number
  codeUnmeasuredGeneratedLines: number
  codeInclusiveEffectiveGeneratedLines: number
  codeAdoptedLines: number
  codePushedMeasuredGeneratedLines: number
  codePushedEffectiveGeneratedLines: number
  codePushedAdoptedLines: number
  codePushedCommitCount: number
  codeMeasuredAdoptionRate: number | null
  codeInclusiveAdoptionRate: number | null
  codePushedAdoptionRate: number | null
  /** 已 Push 采纳行 ÷ 全部有效生成行（含未提交）。端到端「真实入库」口径，领导主看。 */
  codeInclusivePushedAdoptionRate: number | null
  codeAdoptionRate: number | null
  totalSkills: number
  totalTools: number
  totalSkillCalls: number
  totalToolCalls: number
  trend: Array<{ time: string; count: number; users: number }>
  bySkill: Array<{
    id?: string
    skill: string
    count: number
    sourceRef?: string
    isPlugin?: boolean
    pluginName?: string
  }>
  bySkillAll: Array<{
    id?: string
    skill: string
    count: number
    sourceRef?: string
    isPlugin?: boolean
    pluginName?: string
  }>
  bySkillAdoption: SkillAdoptionRankingItem[]
  byTool: Array<{ tool: string; count: number }>
  byToolAll: Array<{ tool: string; count: number }>
  byToolFilteredAll: Array<{ tool: string; count: number }>
  byToolAllFull: Array<{ tool: string; count: number }>
}

export interface ModelStatsData {
  byModel: Array<{
    model: string
    count: number
    inputTokens: number
    outputTokens: number
  }>
  byTier: Array<{ tier: string; count: number }>
  byLayer: Array<{ layer: string; count: number }>
  smartByTier: Array<{ tier: string; count: number }>
}

export interface UserStatsData {
  topUsers: Array<{
    sapId: string
    userName: string
    orgName: string
    count: number
  }>
  byOrg: Array<{ key: string; org: string; count: number }>
  byOrgPv: Array<{ key: string; org: string; count: number }>
  byOrgUv: Array<{ key: string; org: string; count: number }>
  byVersion: Array<{ version: string; count: number }>
  latestVersion: string
  versionUsers: Array<{
    sapId: string
    userName: string
    orgName: string
    version: string
    collectionTime: string
  }>
  userVersionUsage: Array<{
    sapId: string
    userName: string
    orgName: string
    version: string
    collectionTime: string
    isLatestVersion: boolean
  }>
  userTrend: Array<{ time: string; users: number }>
  selectedUpperOrgLv1: string | null
}

type ParsedTopUser = UserStatsData["topUsers"][number]

export interface DashboardTraceNode {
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

export interface DashboardTraceDetail extends Partial<BotTraceAttribution> {
  threadSkillUsage?: import("../../../../shared/dashboard-thread-skills").DashboardThreadSkill[]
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
  /** true = 这是会话列表的摘要预览行，完整对话还在懒加载。渲染层不得把它当成
   * 对话来渲染。 */
  rawPending?: boolean
  rawError?: string
}

export interface DashboardCommitDetail {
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
  /** 产生该 commit 代码的会话列表（优先取自采纳事件，可为多个）。 */
  threadIds: string[]
  usedSkills: string[]
  skillCount: number
  codeGeneratedLines: number
  codeEffectiveGeneratedLines: number
  codeAdoptedLines: number
  codeAdoptionRate: number | null
}

export interface DashboardCommitDetailsData {
  total: number
  page: number
  pageSize: number
  pushedOnly: boolean
  items: DashboardCommitDetail[]
}

export interface DashboardNonGitAdoptionReportItem {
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

export interface DashboardNonGitAdoptionReportsData {
  total: number
  page: number
  pageSize: number
  items: DashboardNonGitAdoptionReportItem[]
}

/** 一行采纳溯源：一个 `code_adopt` 事件 + 按 genEventId 关联的 `code_gen` 元数据。 */
export interface DashboardCommitAdoptionPair {
  genEventId: string
  /** gen.relativeHint —— 叶子文件名（云端事件不含完整路径）。 */
  file: string | null
  tool: string | null
  language: string | null
  usedSkills: string[]
  modelName: string | null
  generatedAt: string | null
  verdict: string | null
  /** 仅 verdict=superseded：作废原因 same_path_rewrite | agent_rm，供溯源展示。 */
  reason: string | null
  generatedLineCount: number | null
  effectiveGeneratedLineCount: number | null
  adoptedLineCount: number | null
  measureSource: string | null
  pushed: boolean
  measuredAt: string | null
  threadId: string | null
}

export interface DashboardCommitAdoptionEvents {
  commitSha: string
  pairs: DashboardCommitAdoptionPair[]
  /** Σ采纳 / Σ有效；口径与面板该 commit 采纳率一致。 */
  reconciliation: {
    sumEffective: number
    sumAdopted: number
    rate: number | null
  }
}

/** 本地逐行溯源中的一行（提交版文本 + 是否命中生成行哈希）。 */
export type DashboardLocalAdoptionLine = LocalAdoptionLine
export type DashboardLocalGeneratedLineStatus = LocalGeneratedLineStatus
export type DashboardLocalGeneratedLineDetail = LocalGeneratedLineDetail
/** 单条 gen 的本地逐行结果；available=false 时附降级原因。 */
export type DashboardLocalGenAdoptionLines = LocalGenAdoptionLines

export interface DashboardCodeStats {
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
  /** 已 Push 采纳行 ÷ 全部有效生成行（含未提交）。端到端「真实入库」口径，领导主看。 */
  inclusivePushedAdoptionRate: number | null
  adoptionRate: number | null
}

/** 研发效能面板：改动落点分桶。unclassified 为该字段上线前的历史事件。 */
export type DashboardEfficiencyChangeKind = "new" | "legacy" | "unclassified"

export interface DashboardEfficiencyChangeKindStats extends DashboardCodeStats {
  changeKind: DashboardEfficiencyChangeKind
}

export interface DashboardEfficiencyData extends EfficiencyDevComputeResult {
  /** 指标 1 系统可扩展性。数据源未接入前 slope 恒为 null，由 pendingReason 说明原因。 */
  scalability: {
    slope: number | null
    pendingReason: string
  }
  /** 指标 2 AI 编码有效性。 */
  adoption: {
    overall: DashboardCodeStats
    byChangeKind: DashboardEfficiencyChangeKindStats[]
    /** newRatio 分布，用于判断 0.7 阈值切在分布的什么位置。 */
    newRatioHistogram: { from: number; docCount: number }[]
    /** 未测量行占分母的比例。偏高说明采纳率被系统性低估（主因是 14 天归因窗口）。 */
    unmeasuredRatio: number | null
  }
  meta: {
    projectCount: number
    truncated: boolean
  }
}

export interface DashboardSkillDetail {
  stats: DashboardCodeStats
  traces: DashboardTraceDetail[]
  tracePage: number
  tracePageSize: number
  totalTraces: number
  traceViewMode?: DashboardTraceViewMode
  traceTriggerScope?: DashboardTraceTriggerScope
}

export interface DashboardUserListItem {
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

export interface DashboardUserListData {
  items: DashboardUserListItem[]
  pageSize: number
  nextAfterKey?: Record<string, string | number>
  totalActiveUsers: number
}

export interface DashboardUserDetail {
  threadCategories?: import("../../../../shared/dashboard-thread-trace-scope").UserThreadCategories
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

/**
 * 技能贡献奖候选（逐 Skill）：跨室使用数 + 整体 AI 代码入库率。
 * skillKey 与前端传入的「个人构建」技能名一致，供 join 应用市场展示字段（构建者等）。
 */
export interface DashboardAwardSkillContribution {
  skillKey: string
  /** 使用过该技能的去重室（upperOrgLv1）数；评分标准①「跨 ≥2 室」。 */
  crossOrgCount: number
  /** 使用过该技能的去重用户数。 */
  userCount: number
  /** 该技能的调用（trace）数。 */
  callCount: number
  /** 该技能命中代码的整体入库统计（含 inclusivePushedAdoptionRate）。 */
  codeStats: DashboardCodeStats | null
}

/** 技能应用奖榜（逐个人）：深度使用指标 + 个人 AI 代码入库率。不自动排名。 */
export interface DashboardAwardUserApplication {
  sapId: string
  ystId?: string
  userName: string
  orgName?: string
  upperOrgLv0?: string
  upperOrgLv1?: string
  callCount: number
  /** 用过的去重技能种类数。 */
  skillCount: number
  /** 用技能的总次数（含同技能重复）。 */
  skillUsageCount: number
  toolCallCount: number
  threadCount: number
  featureCount: number
  codeStats: DashboardCodeStats | null
}

/** 团队标杆奖一行（室级或其下组级）。贡献技能数 / 覆盖室数由前端按市场作者归属补齐。 */
export interface DashboardAwardTeamBenchmarkRow {
  shi: string
  /** 组（upperOrgLv0）；室级行为空。 */
  group?: string
  usageCount: number
  userCount: number
  /** 本行（室/组）人均使用次数。 */
  perCapitaUsage: number
  /** 总量人均使用次数（全员基线），每行相同。 */
  totalPerCapitaUsage: number
  /** 本行内使用次数超过「本行人均」的用户数。 */
  aboveAvgUserCount: number
  skillUsageCount: number
  distinctSkillsUsed: number
  codeStats: DashboardCodeStats | null
  children?: DashboardAwardTeamBenchmarkRow[]
}

export interface DashboardProjectModeFeature {
  totalDurationMs?: number | null
  lastExecutedAt?: string | null
  slug: string
  title: string
  location?: string
  statusLabel?: string
  currentNodeStatusLabel?: string
  summary?: string
  /** This-range code adoption sliced to this feature; absent/null if no code data. */
  codeStats?: DashboardCodeStats | null
  /** Successful plugin system-constraint reads aggregated across this feature's stages. */
  systemConstraintReads?: DashboardProjectModeConstraintReadStats | null
  /** Runtime hook executions aggregated across this feature's stages. */
  hookExecutions?: DashboardProjectModeHookStats | null
}

/** Sub-row of a stage: conversations + code adoption for one node status (进行中/已完成/...). */
export interface DashboardProjectModeNodeStatus {
  status: string
  conversationCount: number
  codeStats: DashboardCodeStats | null
}

export interface DashboardProjectModeConstraintReadStats {
  traceCount: number
  successfulReadCount: number
  distinctFileCount: number
  filesTruncated: boolean
  files: Array<{ path: string; traceCount: number }>
}

export interface DashboardProjectModeHookStats {
  executionCount: number
  blockedCount: number
  byEvent: Array<{ event: string; count: number }>
}

export interface DashboardProjectModeOperationalDetails {
  constraintFiles: Array<{ path: string; traceCount: number }>
  hookEvents: Array<{ event: string; count: number }>
}

export interface DashboardProjectModeOperationalDetailScope {
  projectId: string
  featureSlug?: string
  nodeName?: string
}

export type DashboardProjectModeOperationalDetailsLoader = (
  scope: DashboardProjectModeOperationalDetailScope
) => Promise<DashboardProjectModeOperationalDetails>

export interface DashboardProjectModeStageMetrics {
  /** 主动触发的主 Agent 轮次数，与项目列表那一行的「对话数」同口径。 */
  conversationCount: number
  /**
   * 归属到该阶段的 Agent 忙碌总时长。
   *
   * 不是「这个阶段花了多久」：trace 上的阶段是「这轮对话开始时特性处在哪一步」，
   * 一个阶段可能跨三天而 Agent 只跑了 20 分钟。界面必须写明，否则会被当成阶段周期读。
   */
  totalDurationMs: number
  avgDurationMs: number
  p95DurationMs: number
  p95Available?: boolean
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

export interface DashboardProjectModeStageRow {
  /** 原始 harnessNodeName，形如 `dev-编码实现`。 */
  nodeName: string
  /** 阶段大类，取不到时为 null（未归因桶就是这种）。 */
  group: string | null
  metrics: DashboardProjectModeStageMetrics
}

export interface DashboardProjectModeStageAnalysis {
  durationAttribution?: { splitTurnCount: number; legacyTurnCount: number; truncated: boolean }
  costAttribution?: {
    callStartTraceCount: number
    turnStartTraceCount: number
    tokenUsageReportedCalls: number
    modelCalls: number
    truncated: boolean
  }
  projectId: string
  total: DashboardProjectModeStageMetrics
  stages: DashboardProjectModeStageRow[]
}

export type DashboardProjectModeStageAnalysisLoader = (
  projectId: string,
  featureSlug?: string
) => Promise<DashboardProjectModeStageAnalysis>

/** Per-stage (workflow node) breakdown of a feature: conversations + code adoption. */
export interface DashboardProjectModeFeatureNode {
  /** Human-readable stage name (group-label, e.g. "Dev-代码实现"); no raw node id. */
  nodeName: string
  conversationCount: number
  codeStats: DashboardCodeStats | null
  /** Successful model-facing reads of plugin-maintained `<plugin>/sys/**` files. */
  systemConstraintReads?: DashboardProjectModeConstraintReadStats | null
  /** Runtime hook executions attributed to this workflow stage. */
  hookExecutions?: DashboardProjectModeHookStats | null
  /** Status-at-turn-time sub-breakdown within this stage (进行中/已完成/...). */
  byStatus: DashboardProjectModeNodeStatus[]
  /** Stage×skill 三桶拆分（插件约束（Harness）/ VibeCoding / 未归因）。 */
  stageBuckets: DashboardStageBuckets
}

/** Cross-user aggregate for a single plugin (adapter), surfaced in the plugin list. */
export interface DashboardPluginAggregate {
  adapterName: string
  conversationCount: number
  projectCount: number
  codeStats: DashboardCodeStats | null
  byNode: DashboardProjectModeFeatureNode[]
}

export interface DashboardProjectModeSkillCount {
  id?: string
  skill: string
  sourceRef?: string
  count: number
  isPlugin?: boolean
  pluginName?: string
}

export interface DashboardProjectModeToolUsage {
  toolUsageCoverage?: DashboardToolUsageCoverage
  byTool: Array<{ tool: string; count: number }>
  byToolAll: Array<{ tool: string; count: number }>
  byToolFilteredAll: Array<{ tool: string; count: number }>
  byToolAllFull: Array<{ tool: string; count: number }>
  totalTools: number
  totalToolCalls: number
}

export interface DashboardProjectModeTopUser {
  sapId: string
  ystId?: string
  userName: string
  orgName: string
  count: number
}

export interface DashboardProjectModeOrgDistributionItem {
  key: string
  org: string
  count: number
  children: DashboardProjectModeOrgDistributionItem[]
}

export interface DashboardProjectModeAdapterShareItem {
  name: string
  count: number
}

export interface DashboardProjectModeAnalytics {
  topUsers: DashboardProjectModeTopUser[]
  byOrg: DashboardProjectModeOrgDistributionItem[]
  byAdapter: DashboardProjectModeAdapterShareItem[]
}

/** One stage×skill bucket: conversation count + code adoption stats. */
export interface DashboardStageBucketStat {
  conversationCount: number
  codeStats: DashboardCodeStats | null
}

/**
 * Project-mode work split by stage×skill attribution (流程内/插件约束 vs VibeCoding),
 * complementing the Skill-usage口径. See src/shared/harness-stage-bucket.ts.
 */
export interface DashboardStageBuckets {
  /** 进行中阶段 + 调用了插件 Skill —— 真正受插件流程约束。 */
  pluginConstrained: DashboardStageBucketStat
  /** 未受插件约束的自由产出：进行中但未用 Skill（绕过插件），或已完成阶段后的产出。 */
  vibecoding: DashboardStageBucketStat
  /** 其余阶段状态或无阶段状态的历史数据。 */
  unattributed: DashboardStageBucketStat
}

export interface DashboardProjectModeProject {
  /** 项目累计：最后主 Agent 执行结束时间减去创建时间；缺失或异常时为 null。 */
  elapsedMs?: number | null
  lastExecutedAt?: string | null
  projectId: string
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
  /** 是否至少开启过一次托管运行。终身事实，不随时间范围变化。 */
  managedRunEverStarted?: boolean
  /** 所选时间范围内开启的托管运行次数。与上面那个标记不同源，可能标记为真而次数为 0。 */
  managedRunCount?: number
  /** 运行开销各项，与「对话数」同口径（主动触发的主 Agent root trace）。 */
  runCost?: {
    toolCalls: number
    modelCalls: number
    /** 模型上报的总量；缓存子集不重复相加。 */
    totalTokens: number
    inputTokens: number
    outputTokens: number
    /**
     * 恒为 0：`userInputRequestCount` 这个字段采集侧从未写入，索引里不存在，sum 缺字段
     * 返回 0。界面上已经撤掉，等采集侧补上标量再恢复展示。
     */
    userInputRequests: number
    userInputRequestDocs: number
    traceDocs?: number
  }
  /** 带 userInputRequestCount 字段的文档是否覆盖全部轮次。字段目前恒缺失，所以恒为 false。 */
  userInputRequestCountComplete?: boolean
  featureCount: number
  conversationCount: number
  /** Forward-only count of main-Agent turns matching the technical-detail heuristic. */
  suspectedTechnicalDetailConversationCount?: number
  attentionMetric?: number | null
  /** Conversations attributed to a workflow node in the Dev group. */
  devStageConversationCount: number
  /** Distinct bound Features that contributed a Dev-stage conversation in the range. */
  devAssociatedFeatureCount: number
  hasError: boolean
  features: DashboardProjectModeFeature[]
  topSkills: DashboardProjectModeSkillCount[]
  codeStats: DashboardCodeStats | null
  /** Successful plugin system-constraint reads aggregated across all project features/stages. */
  systemConstraintReads?: DashboardProjectModeConstraintReadStats | null
  /** Runtime hook executions aggregated across all project features/stages. */
  hookExecutions?: DashboardProjectModeHookStats | null
  stageBuckets: DashboardStageBuckets
}

export interface DashboardProjectModeExportData {
  users: DashboardProjectModeTopUser[]
  projects: DashboardProjectModeProject[]
  projectTotal: number
  activeProjectTotal: number
  archivedProjectTotal: number
  projectLimit: number
  projectsTruncated: boolean
}

export type DashboardProjectModeProjectStatus = "active" | "archived"

export interface DashboardProjectModeProjectCounts {
  total: number
  active: number
  archived: number
  totalFeatureCount: number
  activeFeatureCount: number
  archivedFeatureCount: number
}

export type DashboardProjectModeProjectSortKey =
  | ProjectAttentionSortKey
  | "featureCount"
  | "createdAt"
  | "elapsedMs"
  | "conversationCount"
  | "generatedLines"
  | "archivedAt"
export type DashboardProjectModeProjectSortOrder = "asc" | "desc"

export interface DashboardProjectModeProjectPageData {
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
  /** Whether the current viewer may receive and see the heuristic metric. */
  showSuspectedTechnicalDetailMetric: boolean
  /**
   * True when more projects matched than the metric-sort enumeration cap, so the
   * ranking + total only cover the first N projects and the list / metrics are
   * incomplete. Always false on the snapshot-paginated path.
   */
  truncated: boolean
}

export interface DashboardProjectModeProjectPageOptions {
  upperOrgLv1?: string | string[] | null
  fromLeanOnly?: boolean | null
  /** 仅统计创建时间落在所选时间范围内的项目；范围走同一次调用的 range 参数。 */
  createdInRangeOnly?: boolean | null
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

export interface DashboardProjectModeAdapter {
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

export interface DashboardProjectModeData {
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
    /** 仅由 Skill 生成的代码整体采纳明细（code 事件带非空 usedSkills）。 */
    skillCodeStats?: DashboardCodeStats | null
  }
  adapters: DashboardProjectModeAdapter[]
  topSkills: DashboardProjectModeSkillCount[]
  bySkillAdoption: SkillAdoptionRankingItem[]
  tools: DashboardProjectModeToolUsage
  analytics: DashboardProjectModeAnalytics
  projectCounts: DashboardProjectModeProjectCounts
  projectPage?: DashboardProjectModeProjectPageData
  projects: DashboardProjectModeProject[]
  /** 「仅精益项目」开关下精益项目 id 集被截断、遥测汇总可能不完整；开关关闭时恒为 false。 */
  leanTruncated: boolean
  /** 当前范围内出现过的外部上报来源（properties.source 去重值，字典序）；供生产效能代码指标 source 下拉。 */
  availableSources?: string[]
}

export interface DashboardProjectModeTracesOptions {
  limit?: number
  page?: number
  pageSize?: number
  tracePage?: number
  tracePageSize?: number
  mode?: DashboardTraceViewMode
  viewMode?: DashboardTraceViewMode
  triggerScope?: DashboardTraceTriggerScope
  featureSlug?: string
  /** Scope traces to a single workflow stage (group-label), e.g. "Dev-代码实现". */
  nodeName?: string
  /** Further scope traces within a stage by node status (进行中/已完成/...). */
  nodeStatus?: string
  /** stage×skill 桶过滤（插件约束（Harness）/ VibeCoding / 未归因），用于按桶查看对话。 */
  stageBucket?: "plugin_constrained" | "vibecoding" | "unattributed"
}

export interface DashboardProjectModeTracesData {
  traces: DashboardTraceDetail[]
  tracePage: number
  tracePageSize: number
  /** 当前视图模式下的翻页总数：thread → 会话数；trace → trace 总数。 */
  total: number
  traceViewMode: DashboardTraceViewMode
  traceTriggerScope: DashboardTraceTriggerScope
}

export interface ProductivityData {
  commitTrend: Array<{ time: string; count: number; from: string; to: string }>
  totalInsertions: number
  totalDeletions: number
  totalFilesChanged: number
  totalCommits: number
  activeUsers: number
  avgCommitsPerUser: number
}

export type AdvancedFeatureTone = "good" | "bad" | "warn" | "neutral"

export interface AdvancedFeatureItem {
  label: string
  count: number
  tone: AdvancedFeatureTone
}

export interface AdvancedFeatureCard {
  key: string
  label: string
  /** Core-usage count headlined on the card. */
  value: number
  valueLabel: string
  /** One-line value-result summary. */
  hint: string
  /** Outcome / value breakdown. */
  items: AdvancedFeatureItem[]
}

export interface AdvancedFeaturesData {
  cards: AdvancedFeatureCard[]
  source: "es" | "mock"
}

export interface DashboardSkillEvalRun {
  traceId: string
  threadId: string
  startedAt: string
  endedAt: string
  userMessage: string
  skillName: string
  skillVersion?: string
  rawSkillName: string
  skillTaskId?: string
  skillTaskTraceIndex?: number
  evalSource?: "explicit" | "inherited_context"
  contextTraceIds: string[]
  skillEvalTraceIds: string[]
  contextTraceCount: number
  skillEvalTraceCount: number
  outcome: string
  processScore: number
  outcomeScore: number
  score: number
  outcomePass: boolean
  pass: boolean
  resultScore?: number
  resultPass: boolean
  totalToolCalls: number
  modelCallCount: number
  totalInputTokens: number
  totalOutputTokens: number
  promptInputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  peakInputTokens: number
  errorCount: number
  durationMs: number
  checks: Array<{
    name: string
    label: string
    ok: boolean
    weight: number
    detail?: Record<string, unknown>
  }>
  outcomeChecks: Array<{
    name: string
    label: string
    ok: boolean
    weight: number
    detail?: Record<string, unknown>
  }>
  resultChecks: Array<{
    name: string
    label: string
    ok: boolean
    weight: number
    detail?: Record<string, unknown>
  }>
  warnings: string[]
  outcomeWarnings: string[]
  resultWarnings: string[]
  resultIssues: string[]
  resultArtifacts: Array<{
    type: string
    label: string
    path?: string
    url?: string
    detail?: Record<string, unknown>
  }>
  resultGenerated: boolean
  traceDetail?: DashboardTraceDetail
  traceDetails?: DashboardTraceDetail[]
  evidence: {
    finalResponseLength: number
    changedFiles: number
    validationCommands: number
    artifactSignals: number
    dangerousCommands: number
    subagentRuns: number
    subagentCompleted: number
    subagentResultLength: number
    subagentFailed: number
    toolResultErrors: number
  }
}

export interface DashboardSkillEvalSkillSummary {
  skillName: string
  skillVersion?: string
  statsPending?: boolean
  statsFailed?: boolean
  runs: number
  resultEvaluatedRuns: number
  passRate: number
  resultPassRate: number
  averageScore: number
  averageProcessScore: number
  averageOutcomeScore: number
  averageResultScore: number
  averageToolCalls: number
  averageModelCalls: number
  averageInputTokens: number
  averageOutputTokens: number
  averagePromptInputTokens: number
  averageTotalTokens: number
  averagePeakInputTokens: number
  averageDurationMs: number
  validationRate: number
  outputSignalRate: number
  dangerRate: number
  failureCount: number
  lastRunAt: string
}

export interface DashboardSkillEvalSummary {
  generatedAt: string
  totalTraceHits: number
  evaluatedTraceCount: number
  sampledTraceCount: number
  statTraceLimit: number
  recentTotal: number
  recentPage: number
  recentPageSize: number
  skillPage: number
  skillPageSize: number
  totalRuns: number
  resultEvaluatedRuns: number
  totalSkills: number
  passRate: number
  resultPassRate: number
  averageScore: number
  averageProcessScore: number
  averageOutcomeScore: number
  averageResultScore: number
  averageToolCalls: number
  averageModelCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  totalPromptInputTokens: number
  totalTokens: number
  averageInputTokens: number
  averageOutputTokens: number
  averagePromptInputTokens: number
  averageTotalTokens: number
  averagePeakInputTokens: number
  averageDurationMs: number
  skills: DashboardSkillEvalSkillSummary[]
  recent: DashboardSkillEvalRun[]
}

export interface DashboardSkillEvalOptions {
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

const SKILL_EVAL_RECENT_PAGE_SIZE = 10
const SKILL_EVAL_SKILL_PAGE_SIZE = 10
const SKILL_EVAL_BACKGROUND_STATS_CONCURRENCY = 3
const SKILL_EVAL_BACKGROUND_STATS_LIMIT = 500

function dashboardSkillEvalKey(skillName?: string, skillVersion?: string): string {
  return `${skillName ?? ""}:${skillVersion ?? ""}`
}

function markSkillEvalStatsPending(summary: DashboardSkillEvalSummary): DashboardSkillEvalSummary {
  return {
    ...summary,
    skills: summary.skills.map((skill) => ({
      ...skill,
      statsPending: true,
      statsFailed: false
    }))
  }
}

function withSkillEvalDerivedTotals(summary: DashboardSkillEvalSummary): DashboardSkillEvalSummary {
  const loadedSkills = summary.skills.filter((skill) => !skill.statsPending && !skill.statsFailed)
  const totalRuns = loadedSkills.reduce((sum, skill) => sum + skill.runs, 0)
  if (totalRuns <= 0) {
    return {
      ...summary,
      totalRuns: 0,
      passRate: 0,
      resultEvaluatedRuns: 0,
      resultPassRate: 0,
      averageScore: 0,
      averageProcessScore: 0,
      averageOutcomeScore: 0,
      averageResultScore: 0,
      averageToolCalls: 0,
      averageModelCalls: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalPromptInputTokens: 0,
      totalTokens: 0,
      averageInputTokens: 0,
      averageOutputTokens: 0,
      averagePromptInputTokens: 0,
      averageTotalTokens: 0,
      averagePeakInputTokens: 0,
      averageDurationMs: 0
    }
  }
  const weighted = (
    selector: (skill: DashboardSkillEvalSkillSummary) => number,
    denominatorSelector: (skill: DashboardSkillEvalSkillSummary) => number = (skill) => skill.runs
  ): number => {
    const denominator = loadedSkills.reduce((sum, skill) => sum + denominatorSelector(skill), 0)
    if (denominator <= 0) return 0
    return Number(
      (
        loadedSkills.reduce((sum, skill) => sum + selector(skill) * denominatorSelector(skill), 0) /
        denominator
      ).toFixed(4)
    )
  }
  const totalInputTokens = loadedSkills.reduce(
    (sum, skill) => sum + skill.averageInputTokens * skill.runs,
    0
  )
  const totalOutputTokens = loadedSkills.reduce(
    (sum, skill) => sum + skill.averageOutputTokens * skill.runs,
    0
  )
  const totalPromptInputTokens = loadedSkills.reduce(
    (sum, skill) => sum + skill.averagePromptInputTokens * skill.runs,
    0
  )
  const totalTokens = loadedSkills.reduce(
    (sum, skill) => sum + skill.averageTotalTokens * skill.runs,
    0
  )

  return {
    ...summary,
    totalRuns,
    resultEvaluatedRuns: loadedSkills.reduce((sum, skill) => sum + skill.resultEvaluatedRuns, 0),
    passRate: weighted((skill) => skill.passRate),
    resultPassRate: weighted(
      (skill) => skill.resultPassRate,
      (skill) => skill.resultEvaluatedRuns
    ),
    averageScore: weighted((skill) => skill.averageScore),
    averageProcessScore: weighted((skill) => skill.averageProcessScore),
    averageOutcomeScore: weighted((skill) => skill.averageOutcomeScore),
    averageResultScore: weighted(
      (skill) => skill.averageResultScore,
      (skill) => skill.resultEvaluatedRuns
    ),
    averageToolCalls: weighted((skill) => skill.averageToolCalls),
    averageModelCalls: weighted((skill) => skill.averageModelCalls),
    totalInputTokens: Math.round(totalInputTokens),
    totalOutputTokens: Math.round(totalOutputTokens),
    totalPromptInputTokens: Math.round(totalPromptInputTokens),
    totalTokens: Math.round(totalTokens),
    averageInputTokens: Number((totalInputTokens / totalRuns).toFixed(4)),
    averageOutputTokens: Number((totalOutputTokens / totalRuns).toFixed(4)),
    averagePromptInputTokens: Number((totalPromptInputTokens / totalRuns).toFixed(4)),
    averageTotalTokens: Number((totalTokens / totalRuns).toFixed(4)),
    averagePeakInputTokens: weighted((skill) => skill.averagePeakInputTokens),
    averageDurationMs: weighted((skill) => skill.averageDurationMs)
  }
}

function skillEvalSummaryToFilter(skill: DashboardSkillEvalSkillSummary): {
  skillName: string
  skillVersion?: string
} {
  return {
    skillName: skill.skillName,
    ...(skill.skillVersion ? { skillVersion: skill.skillVersion } : {})
  }
}

// ─────────────────────────────────────────────────────────
// Time helpers
// ─────────────────────────────────────────────────────────

function startOfDay(date: Date): Date {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return d
}

function startOfWeek(date: Date): Date {
  const d = new Date(date)
  const day = d.getDay()
  const diff = day === 0 ? 6 : day - 1 // Monday = 0
  d.setDate(d.getDate() - diff)
  d.setHours(0, 0, 0, 0)
  return d
}

function startOfMonth(date: Date): Date {
  const d = new Date(date)
  d.setDate(1)
  d.setHours(0, 0, 0, 0)
  return d
}

export function getDefaultRange(granularity: Granularity): TimeRange {
  const now = new Date()
  let from: Date
  switch (granularity) {
    case "day":
      from = startOfDay(now)
      break
    case "week":
      from = startOfWeek(now)
      break
    case "month":
      from = startOfMonth(now)
      break
    default:
      from = startOfDay(now)
  }
  return { from: from.toISOString(), to: now.toISOString() }
}

function getCurrentPeriodStart(granularity: Granularity, now = new Date()): Date | null {
  switch (granularity) {
    case "day":
      return startOfDay(now)
    case "week":
      return startOfWeek(now)
    case "month":
      return startOfMonth(now)
    default:
      return null
  }
}

export function getRefreshRange(range: TimeRange, granularity: Granularity): TimeRange {
  const currentPeriodStart = getCurrentPeriodStart(granularity)
  if (!currentPeriodStart) return range

  const currentFrom = currentPeriodStart.toISOString()
  if (range.from !== currentFrom) return range

  return {
    from: range.from,
    to: new Date().toISOString()
  }
}

/** Navigate day/week/month forward or backward. Returns new range. */
export function navigateRange(
  granularity: Granularity,
  currentFrom: string,
  direction: "prev" | "next"
): TimeRange {
  const base = new Date(currentFrom)
  const delta = direction === "prev" ? -1 : 1
  const now = new Date()

  let from: Date
  let to: Date

  switch (granularity) {
    case "day": {
      from = new Date(base)
      from.setDate(from.getDate() + delta)
      from = startOfDay(from)
      to = new Date(from)
      to.setDate(to.getDate() + 1)
      to.setMilliseconds(-1)
      // Clamp to now
      if (to > now) to = now
      break
    }
    case "week": {
      from = new Date(base)
      from.setDate(from.getDate() + delta * 7)
      from = startOfWeek(from)
      to = new Date(from)
      to.setDate(to.getDate() + 7)
      to.setMilliseconds(-1)
      if (to > now) to = now
      break
    }
    case "month": {
      from = new Date(base)
      from.setMonth(from.getMonth() + delta)
      from = startOfMonth(from)
      to = new Date(from)
      to.setMonth(to.getMonth() + 1)
      to.setMilliseconds(-1)
      if (to > now) to = now
      break
    }
    default:
      return { from: currentFrom, to: now.toISOString() }
  }

  return { from: from.toISOString(), to: to.toISOString() }
}

// ─────────────────────────────────────────────────────────
// ES response parsers
// ─────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */

type OverviewSkillUsageItem = OverviewData["bySkillAll"][number]

function parsePluginSkillFromSourceRef(
  ref: unknown
): { id: string; sourceRef: string; skill: string; pluginName: string } | null {
  if (typeof ref !== "string" || !ref.startsWith("plugin:")) return null
  const rest = ref.slice("plugin:".length)
  const separatorIndex = rest.indexOf("/")
  if (separatorIndex <= 0 || separatorIndex >= rest.length - 1) return null
  try {
    const pluginId = decodeURIComponent(rest.slice(0, separatorIndex))
    const rawSkillAndQuery = rest.slice(separatorIndex + 1)
    const queryIndex = rawSkillAndQuery.indexOf("?")
    const rawSkill = queryIndex >= 0 ? rawSkillAndQuery.slice(0, queryIndex) : rawSkillAndQuery
    const rawQuery = queryIndex >= 0 ? rawSkillAndQuery.slice(queryIndex + 1) : ""
    const query = new URLSearchParams(rawQuery)
    const skill = decodeURIComponent(rawSkill)
    return {
      id: `plugin:${encodeURIComponent(pluginId)}/${encodeURIComponent(skill)}`,
      sourceRef: ref,
      skill,
      pluginName: query.get("name")?.trim() || pluginId
    }
  } catch {
    return null
  }
}

function parsePluginSkillSourceBuckets(rawBuckets: any): OverviewSkillUsageItem[] {
  const result = new Map<string, OverviewSkillUsageItem>()
  const buckets = Array.isArray(rawBuckets) ? rawBuckets : []
  for (const bucket of buckets) {
    const parsed = parsePluginSkillFromSourceRef(bucket?.key)
    if (!parsed) continue
    const count = Number(bucket?.doc_count ?? 0) || 0
    const existing = result.get(parsed.id)
    if (existing) {
      existing.count += count
    } else {
      result.set(parsed.id, {
        id: parsed.id,
        sourceRef: parsed.sourceRef,
        skill: parsed.skill,
        count,
        isPlugin: true,
        pluginName: parsed.pluginName
      })
    }
  }
  return Array.from(result.values())
}

function combineSkillUsageBuckets(rawSkillBuckets: any, rawSourceBuckets: any): OverviewSkillUsageItem[] {
  const pluginItems = parsePluginSkillSourceBuckets(rawSourceBuckets)
  const pluginCountsBySkill = new Map<string, number>()
  for (const item of pluginItems) {
    pluginCountsBySkill.set(item.skill, (pluginCountsBySkill.get(item.skill) ?? 0) + item.count)
  }

  const result: OverviewSkillUsageItem[] = [...pluginItems]
  const buckets = Array.isArray(rawSkillBuckets) ? rawSkillBuckets : []
  for (const bucket of buckets) {
    const skill = String(bucket?.key || "")
    if (!skill) continue
    const count = Math.max(0, (Number(bucket?.doc_count ?? 0) || 0) - (pluginCountsBySkill.get(skill) ?? 0))
    if (count > 0) result.push({ id: skill, skill, count })
  }

  return result.sort((a, b) => b.count - a.count || a.skill.localeCompare(b.skill, "zh-CN"))
}

/** 根据粒度将 ES 返回的 ISO 时间串格式化为可读刻度 */
function formatTrendTime(isoStr: string, granularity: Granularity): string {
  const d = new Date(isoStr)
  if (isNaN(d.getTime())) return isoStr
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const dd = String(d.getDate()).padStart(2, "0")
  const hh = String(d.getHours()).padStart(2, "0")
  const min = String(d.getMinutes()).padStart(2, "0")
  if (granularity === "day") return `${hh}:${min}`
  if (granularity === "week" || granularity === "month") return `${mm}-${dd}`
  // custom：根据时间跨度自动选择
  return `${mm}-${dd} ${hh}:${min}`
}

function getTrendBucketInterval(
  granularity: Granularity,
  range: TimeRange
): "hour" | "day" | "week" {
  if (granularity === "day") return "hour"
  if (granularity === "custom") {
    const diffMs = new Date(range.to).getTime() - new Date(range.from).getTime()
    const diffDays = diffMs / (1000 * 60 * 60 * 24)
    if (diffDays <= 1) return "hour"
    if (diffDays <= 14) return "day"
    return "week"
  }
  return "day"
}

function getTrendBucketRange(
  bucketIso: string,
  granularity: Granularity,
  range: TimeRange
): TimeRange {
  const interval = getTrendBucketInterval(granularity, range)
  const bucketStart = new Date(bucketIso).getTime()
  const rangeFrom = new Date(range.from).getTime()
  const rangeTo = new Date(range.to).getTime()
  const durationMs =
    interval === "hour"
      ? 60 * 60 * 1000
      : interval === "day"
        ? 24 * 60 * 60 * 1000
        : 7 * 24 * 60 * 60 * 1000
  const from = Math.max(bucketStart, rangeFrom)
  const to = Math.min(bucketStart + durationMs - 1, rangeTo)
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString()
  }
}

function parseOverview(raw: any, granularity: Granularity): OverviewData {
  const aggs = raw?.aggregations ?? {}
  const totalCalls = aggs.total_calls?.value ?? 0
  const activeUsers = aggs.active_users?.value ?? 0
  const avgDurationMs = aggs.avg_duration?.value ?? 0
  const inputTokens = aggs.total_input_tokens?.value ?? 0
  const outputTokens = aggs.total_output_tokens?.value ?? 0
  const codeGeneratedLines = aggs.code_generated_lines?.value ?? 0
  const codeDeletedLines = aggs.code_deleted_lines?.value ?? 0
  const codeMeasuredGeneratedLines = aggs.code_measured_generated_lines?.value ?? 0
  const codeEffectiveGeneratedLines = aggs.code_effective_generated_lines?.value ?? 0
  const codeUnmeasuredGeneratedLines =
    aggs.code_unmeasured_generated_lines?.value ??
    Math.max(0, codeGeneratedLines - codeMeasuredGeneratedLines)
  const codeInclusiveEffectiveGeneratedLines =
    aggs.code_inclusive_effective_generated_lines?.value ??
    codeEffectiveGeneratedLines + codeUnmeasuredGeneratedLines
  const codeAdoptedLines = aggs.code_adopted_lines?.value ?? 0
  const codePushedMeasuredGeneratedLines = aggs.code_pushed_measured_generated_lines?.value ?? 0
  const codePushedEffectiveGeneratedLines = aggs.code_pushed_effective_generated_lines?.value ?? 0
  const codePushedAdoptedLines = aggs.code_pushed_adopted_lines?.value ?? 0
  const codePushedCommitCount = aggs.code_pushed_commit_count?.value ?? 0
  const codeMeasuredAdoptionRate =
    codeEffectiveGeneratedLines > 0 ? codeAdoptedLines / codeEffectiveGeneratedLines : null
  const codeInclusiveAdoptionRate =
    codeInclusiveEffectiveGeneratedLines > 0
      ? codeAdoptedLines / codeInclusiveEffectiveGeneratedLines
      : null
  const codePushedAdoptionRate =
    codePushedEffectiveGeneratedLines > 0
      ? codePushedAdoptedLines / codePushedEffectiveGeneratedLines
      : null
  const codeInclusivePushedAdoptionRate =
    codeInclusiveEffectiveGeneratedLines > 0
      ? codePushedAdoptedLines / codeInclusiveEffectiveGeneratedLines
      : null
  const codeAdoptionRate = codeMeasuredAdoptionRate
  const totalSkills = aggs.total_skills?.value ?? 0
  const totalSkillCalls = aggs.total_skill_calls?.value ?? 0
  const combinedSkillItems = combineSkillUsageBuckets(
    aggs.by_skill_all?.buckets ?? aggs.by_skill?.buckets ?? [],
    aggs.skill_source?.buckets
  )

  const trend: OverviewData["trend"] = (aggs.trend?.buckets ?? []).map((b: any) => ({
    time: formatTrendTime(b.key_as_string ?? new Date(b.key).toISOString(), granularity),
    count: b.doc_count,
    users: b.users?.value ?? 0
  }))

  const bySkill: OverviewData["bySkill"] = combinedSkillItems.slice(0, 20)

  const bySkillAll: OverviewData["bySkillAll"] = combinedSkillItems

  const bySkillAdoption: OverviewData["bySkillAdoption"] = (
    aggs.code_by_skill_adoption?.buckets ?? []
  ).map((b: any) => {
    const measuredAdoptionRate = b.measured_adoption_rate?.value
    const inclusiveAdoptionRate = b.inclusive_adoption_rate?.value
    const pushedAdoptionRate = b.pushed_adoption_rate?.value
    const inclusivePushedAdoptionRate = b.inclusive_pushed_adoption_rate?.value
    return {
      skill: b.key || "unknown",
      ...(b.id?.value ? { id: b.id.value } : {}),
      ...(b.source_ref?.value ? { sourceRef: b.source_ref.value } : {}),
      ...(b.is_plugin?.value === true
        ? { isPlugin: true, pluginName: b.plugin_name?.value }
        : {}),
      generatedLines: b.generated_lines?.value ?? 0,
      measuredGeneratedLines: b.measured_generated_lines?.value ?? 0,
      effectiveGeneratedLines: b.effective_generated_lines?.value ?? 0,
      unmeasuredGeneratedLines: b.unmeasured_generated_lines?.value ?? 0,
      inclusiveEffectiveGeneratedLines: b.inclusive_effective_generated_lines?.value ?? 0,
      adoptedLines: b.adopted_lines?.value ?? 0,
      pushedMeasuredGeneratedLines: b.pushed_measured_generated_lines?.value ?? 0,
      pushedEffectiveGeneratedLines: b.pushed_effective_generated_lines?.value ?? 0,
      pushedAdoptedLines: b.pushed_adopted_lines?.value ?? 0,
      pushedCommitCount: b.pushed_commit_count?.value ?? 0,
      measuredAdoptionRate: typeof measuredAdoptionRate === "number" ? measuredAdoptionRate : null,
      inclusiveAdoptionRate:
        typeof inclusiveAdoptionRate === "number" ? inclusiveAdoptionRate : null,
      pushedAdoptionRate: typeof pushedAdoptionRate === "number" ? pushedAdoptionRate : null,
      inclusivePushedAdoptionRate:
        typeof inclusivePushedAdoptionRate === "number" ? inclusivePushedAdoptionRate : null,
      commitCount: b.commit_count?.value ?? 0
    }
  })

  const toolUsage = parseToolUsageAggs(aggs)

  return {
    conversationRounds: readConversationRounds(aggs.conversation_rounds),
    totalCalls,
    activeUsers,
    avgDurationMs,
    inputTokens,
    outputTokens,
    codeGeneratedLines,
    codeDeletedLines,
    codeEffectiveGeneratedLines,
    codeMeasuredGeneratedLines,
    codeUnmeasuredGeneratedLines,
    codeInclusiveEffectiveGeneratedLines,
    codeAdoptedLines,
    codePushedMeasuredGeneratedLines,
    codePushedEffectiveGeneratedLines,
    codePushedAdoptedLines,
    codePushedCommitCount,
    codeMeasuredAdoptionRate,
    codeInclusiveAdoptionRate,
    codeInclusivePushedAdoptionRate,
    codePushedAdoptionRate,
    codeAdoptionRate,
    totalSkills,
    totalSkillCalls,
    trend,
    bySkill,
    bySkillAll,
    bySkillAdoption,
    ...toolUsage
  }
}

function parseModelStats(raw: any): ModelStatsData {
  const aggs = raw?.aggregations ?? {}

  const byModel: ModelStatsData["byModel"] = (aggs.by_model?.buckets ?? []).map((b: any) => ({
    model: b.key || "unknown",
    count: b.doc_count,
    inputTokens: b.total_input_tokens?.value ?? 0,
    outputTokens: b.total_output_tokens?.value ?? 0
  }))

  const byTier: ModelStatsData["byTier"] = (aggs.by_tier?.buckets ?? []).map((b: any) => ({
    tier: b.key,
    count: b.doc_count
  }))

  const byLayer: ModelStatsData["byLayer"] = (aggs.by_layer?.buckets ?? []).map((b: any) => ({
    layer: b.key,
    count: b.doc_count
  }))

  const smartByTier: ModelStatsData["smartByTier"] = (
    aggs.smart_by_tier?.by_tier?.buckets ?? []
  ).map((b: any) => ({
    tier: b.key,
    count: b.doc_count
  }))

  return {
    byModel,
    byTier,
    byLayer,
    smartByTier
  }
}

function normalizeMetricValue(value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0] ?? "") : ""
  return value == null ? "" : String(value)
}

function getLatestUserMetric(bucket: any, field: string): string {
  return normalizeMetricValue(bucket.latest_user_info?.hits?.hits?.[0]?._source?.[field])
}

function getLatestUserCollectionTime(bucket: any): string {
  const hit = bucket?.latest_user_info?.hits?.hits?.[0]
  return normalizeMetricValue(hit?._source?.startedAt) || normalizeMetricValue(hit?.sort?.[0])
}

function compareVersionLike(a: string, b: string): number {
  const aParts = a.match(/\d+|[a-zA-Z]+/g) ?? []
  const bParts = b.match(/\d+|[a-zA-Z]+/g) ?? []
  const len = Math.max(aParts.length, bParts.length)
  for (let i = 0; i < len; i++) {
    const aPart = aParts[i] ?? "0"
    const bPart = bParts[i] ?? "0"
    const aNum = /^\d+$/.test(aPart) ? Number(aPart) : null
    const bNum = /^\d+$/.test(bPart) ? Number(bPart) : null
    if (aNum !== null && bNum !== null) {
      if (aNum !== bNum) return aNum - bNum
      continue
    }
    const compared = aPart.localeCompare(bPart)
    if (compared !== 0) return compared
  }
  return 0
}

export function formatTopUserOrgName(
  orgName: string,
  upperOrgLv1: string,
  upperOrgLv0: string
): string {
  const normalizedOrgName = orgName.trim()
  const normalizedUpperOrgLv1 = upperOrgLv1.trim()
  const normalizedUpperOrgLv0 = upperOrgLv0.trim()
  if (normalizedUpperOrgLv1 && normalizedUpperOrgLv0)
    return `${normalizedUpperOrgLv1}/${normalizedUpperOrgLv0}`
  if (normalizedUpperOrgLv1) return normalizedUpperOrgLv1
  return normalizedOrgName
}

function parseUserStats(raw: any, selectedUpperOrgLv1: string | null): UserStatsData {
  const aggs = raw?.aggregations ?? {}
  const getOrgBuckets = (agg: any): any[] =>
    Array.isArray(agg?.buckets) ? agg.buckets : (agg?.items?.buckets ?? [])
  const mapOrgBuckets = (buckets: any[], metric: "pv" | "uv"): UserStatsData["byOrg"] =>
    buckets
      .filter((b: any) => String(b.key ?? "").trim() !== "")
      .map((b: any) => ({
        key: String(b.key ?? ""),
        org: String(b.key ?? ""),
        count: metric === "uv" ? (b.unique_users?.value ?? b.doc_count ?? 0) : (b.doc_count ?? 0)
      }))
  const byOrgPvBuckets = getOrgBuckets(aggs.by_org_pv ?? aggs.by_org)
  const byOrgUvBuckets = getOrgBuckets(aggs.by_org_uv ?? aggs.by_org)

  const topUsers: UserStatsData["topUsers"] = (aggs.top_users?.buckets ?? []).map((b: any) => {
    const userName = getLatestUserMetric(b, "userName") || b.key
    const orgName = getLatestUserMetric(b, "orgName")
    const upperOrgLv1 = getLatestUserMetric(b, "upperOrgLv1")
    const upperOrgLv0 = getLatestUserMetric(b, "upperOrgLv0")
    return {
      sapId: b.key,
      userName,
      orgName: formatTopUserOrgName(orgName, upperOrgLv1, upperOrgLv0),
      count: b.doc_count
    }
  })

  const byOrgPv = mapOrgBuckets(byOrgPvBuckets, "pv")
  const byOrgUv = mapOrgBuckets(byOrgUvBuckets, "uv")
  const byOrg = byOrgPv

  const byVersion: UserStatsData["byVersion"] = (aggs.by_version?.buckets ?? []).map((b: any) => ({
    version: b.key || "未知",
    count: b.unique_users?.value ?? b.doc_count
  }))
  const latestVersion =
    byVersion
      .map((item) => item.version)
      .filter((version) => version && version !== "未知")
      .sort(compareVersionLike)
      .at(-1) ?? ""
  const versionUserBuckets: UserStatsData["versionUsers"] = (
    aggs.by_version?.buckets ?? []
  ).flatMap((versionBucket: any) =>
    (versionBucket.users?.buckets ?? []).map((userBucket: any) => {
      const userName = getLatestUserMetric(userBucket, "userName") || userBucket.key
      const orgName = getLatestUserMetric(userBucket, "orgName")
      const upperOrgLv1 = getLatestUserMetric(userBucket, "upperOrgLv1")
      const upperOrgLv0 = getLatestUserMetric(userBucket, "upperOrgLv0")
      const version = getLatestUserMetric(userBucket, "appVersion") || versionBucket.key || "未知"
      return {
        sapId: userBucket.key,
        userName,
        orgName: formatTopUserOrgName(orgName, upperOrgLv1, upperOrgLv0),
        version,
        collectionTime: getLatestUserCollectionTime(userBucket)
      }
    })
  )

  const fallbackVersionUsers: UserStatsData["versionUsers"] = topUsers.map((user) => {
    const bucket = (aggs.top_users?.buckets ?? []).find((item: any) => item.key === user.sapId)
    const version = getLatestUserMetric(bucket, "appVersion") || "未知"
    return {
      sapId: user.sapId,
      userName: user.userName,
      orgName: user.orgName,
      version,
      collectionTime: getLatestUserCollectionTime(bucket)
    }
  })
  const versionUsers = versionUserBuckets.length > 0 ? versionUserBuckets : fallbackVersionUsers

  const userVersionUsage: UserStatsData["userVersionUsage"] = versionUsers
    .map((user) => ({
      ...user,
      isLatestVersion: Boolean(latestVersion && user.version === latestVersion)
    }))
    .filter((user) => !user.isLatestVersion)

  const userTrend: UserStatsData["userTrend"] = (aggs.user_trend?.buckets ?? []).map((b: any) => ({
    time: b.key_as_string ?? new Date(b.key).toISOString(),
    users: b.users?.value ?? 0
  }))

  return {
    topUsers,
    byOrg,
    byOrgPv,
    byOrgUv,
    byVersion,
    latestVersion,
    versionUsers,
    userVersionUsage,
    userTrend,
    selectedUpperOrgLv1
  }
}

export function parseTopUsersFromAgg(raw: any): ParsedTopUser[] {
  const aggs = raw?.aggregations ?? {}
  return (aggs.top_users?.buckets ?? []).map((b: any) => {
    const userName = getLatestUserMetric(b, "userName") || b.user_name?.buckets?.[0]?.key || b.key
    const orgName = getLatestUserMetric(b, "orgName") || b.org_name?.buckets?.[0]?.key || ""
    const upperOrgLv1 = getLatestUserMetric(b, "upperOrgLv1")
    const upperOrgLv0 = getLatestUserMetric(b, "upperOrgLv0")
    return {
      sapId: b.key,
      userName,
      orgName: formatTopUserOrgName(orgName, upperOrgLv1, upperOrgLv0),
      count: b.doc_count
    }
  })
}

function parseProductivity(raw: any, granularity: Granularity, range: TimeRange): ProductivityData {
  const aggs = raw?.aggregations ?? {}
  const totalCommits = aggs.total_commits?.value ?? 0
  const activeUsers = aggs.active_users?.value ?? 0

  return {
    commitTrend: (aggs.commit_trend?.buckets ?? []).map((b: any) => {
      const iso = b.key_as_string ?? new Date(b.key).toISOString()
      const bucketRange = getTrendBucketRange(iso, granularity, range)
      return {
        time: formatTrendTime(iso, granularity),
        count: b.doc_count,
        from: bucketRange.from,
        to: bucketRange.to
      }
    }),
    totalInsertions: aggs.total_insertions?.value ?? 0,
    totalDeletions: aggs.total_deletions?.value ?? 0,
    totalFilesChanged: aggs.total_files_changed?.value ?? 0,
    totalCommits,
    activeUsers,
    avgCommitsPerUser: activeUsers > 0 ? totalCommits / activeUsers : 0
  }
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

// Backend (fetchAdvancedFeatures / makeMockAdvancedFeatures) already returns the
// final structured shape, so this is a defensive validator rather than a parser.
function parseAdvancedFeatures(raw: unknown): AdvancedFeaturesData {
  const root = (raw ?? {}) as Record<string, unknown>
  const rawCards = Array.isArray(root.cards) ? root.cards : []
  const validTones = new Set<AdvancedFeatureTone>(["good", "bad", "warn", "neutral"])
  const cards: AdvancedFeatureCard[] = rawCards.map((entry) => {
    const card = (entry ?? {}) as Record<string, unknown>
    const rawItems = Array.isArray(card.items) ? card.items : []
    const items: AdvancedFeatureItem[] = rawItems.map((it) => {
      const item = (it ?? {}) as Record<string, unknown>
      const tone = item.tone as AdvancedFeatureTone
      return {
        label: String(item.label ?? ""),
        count: numberValue(item.count),
        tone: validTones.has(tone) ? tone : "neutral"
      }
    })
    return {
      key: String(card.key ?? ""),
      label: String(card.label ?? ""),
      value: numberValue(card.value),
      valueLabel: String(card.valueLabel ?? ""),
      hint: String(card.hint ?? ""),
      items
    }
  })
  return { cards, source: root.source === "es" ? "es" : "mock" }
}

function isOverviewViewModel(value: unknown): value is OverviewData {
  const record = value as Partial<OverviewData> | null
  return Boolean(record && Array.isArray(record.trend) && Array.isArray(record.bySkillAll))
}

function isModelStatsViewModel(value: unknown): value is ModelStatsData {
  const record = value as Partial<ModelStatsData> | null
  return Boolean(record && Array.isArray(record.byModel) && Array.isArray(record.smartByTier))
}

function isUserStatsViewModel(value: unknown): value is UserStatsData {
  const record = value as Partial<UserStatsData> | null
  return Boolean(record && Array.isArray(record.topUsers) && Array.isArray(record.versionUsers))
}

function isProductivityViewModel(value: unknown): value is ProductivityData {
  const record = value as Partial<ProductivityData> | null
  return Boolean(record && Array.isArray(record.commitTrend) && typeof record.totalCommits === "number")
}

function isAdvancedFeaturesViewModel(value: unknown): value is AdvancedFeaturesData {
  const record = value as Partial<AdvancedFeaturesData> | null
  return Boolean(record && Array.isArray(record.cards))
}

function parseSkillEvalChecks(raw: any): DashboardSkillEvalRun["checks"] {
  return Array.isArray(raw)
    ? raw.map((item: any) => ({
        name: String(item?.name ?? ""),
        label: String(item?.label ?? ""),
        ok: item?.ok === true,
        weight: numberValue(item?.weight),
        ...(item?.detail && typeof item.detail === "object"
          ? { detail: item.detail as Record<string, unknown> }
          : {})
      }))
    : []
}

function parseSkillEvalArtifacts(raw: any): DashboardSkillEvalRun["resultArtifacts"] {
  return Array.isArray(raw)
    ? raw.map((item: any) => ({
        type: String(item?.type ?? "other"),
        label: String(item?.label ?? "产物"),
        ...(item?.path ? { path: String(item.path) } : {}),
        ...(item?.url ? { url: String(item.url) } : {}),
        ...(item?.detail && typeof item.detail === "object"
          ? { detail: item.detail as Record<string, unknown> }
          : {})
      }))
    : []
}

function parseDashboardTraceDetail(raw: any): DashboardTraceDetail | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const optionalStringField = (key: keyof DashboardTraceDetail): Record<string, string> =>
    raw[key] ? { [key]: String(raw[key]) } : {}
  const optionalNumberField = (key: keyof DashboardTraceDetail): Record<string, number> =>
    raw[key] !== undefined && raw[key] !== null ? { [key]: numberValue(raw[key]) } : {}
  return {
    traceId: String(raw.traceId ?? ""),
    threadId: String(raw.threadId ?? ""),
    startedAt: String(raw.startedAt ?? ""),
    endedAt: raw.endedAt ? String(raw.endedAt) : undefined,
    durationMs: numberValue(raw.durationMs),
    userMessage: String(raw.userMessage ?? ""),
    ...(raw.sapId ? { sapId: String(raw.sapId) } : {}),
    ...(raw.ystId ? { ystId: String(raw.ystId) } : {}),
    ...(raw.userName ? { userName: String(raw.userName) } : {}),
    ...(raw.orgName ? { orgName: String(raw.orgName) } : {}),
    ...(raw.userIp ? { userIp: String(raw.userIp) } : {}),
    ...(raw.modelId ? { modelId: String(raw.modelId) } : {}),
    ...(raw.modelName ? { modelName: String(raw.modelName) } : {}),
    ...optionalNumberField("observabilitySchemaVersion"),
    ...optionalStringField("traceKind"),
    ...optionalStringField("executionMode"),
    ...optionalStringField("rootTraceId"),
    ...optionalStringField("rootThreadId"),
    ...optionalStringField("parentTraceId"),
    ...optionalStringField("parentThreadId"),
    ...optionalStringField("parentSpanId"),
    ...optionalStringField("linkType"),
    ...optionalStringField("subagentKind"),
    ...optionalStringField("subagentRunId"),
    ...optionalStringField("subagentThreadId"),
    ...optionalStringField("handoffAction"),
    ...optionalStringField("handoffSourceAgent"),
    ...optionalStringField("handoffTargetAgent"),
    ...optionalStringField("coordinatorWorkerId"),
    ...optionalNumberField("coordinatorWorkerTurn"),
    ...optionalStringField("coordinatorWorkerRole"),
    ...optionalStringField("coordinatorWorkerWorkload"),
    ...optionalStringField("workflowRunId"),
    ...optionalNumberField("workflowAgentIndex"),
    ...optionalStringField("workflowPhase"),
    ...optionalStringField("workflowAgentLabel"),
    outcome: String(raw.outcome ?? "unknown"),
    totalToolCalls: numberValue(raw.totalToolCalls),
    modelCallCount: numberValue(raw.modelCallCount),
    userInputRequestCount: numberValue(raw.userInputRequestCount),
    totalInputTokens: numberValue(raw.totalInputTokens),
    totalOutputTokens: numberValue(raw.totalOutputTokens),
    totalTokens: numberValue(raw.totalTokens),
    ...(raw.appVersion ? { appVersion: String(raw.appVersion) } : {}),
    usedSkills: Array.isArray(raw.usedSkills) ? raw.usedSkills.map(String) : [],
    evolvedSkills: Array.isArray(raw.evolvedSkills) ? raw.evolvedSkills.map(String) : [],
    ...(raw.triggerSource ? { triggerSource: String(raw.triggerSource) } : {}),
    nodes: Array.isArray(raw.nodes) ? raw.nodes : undefined,
    rawAvailable: raw.rawAvailable === true,
    ...(raw.rawPending === true ? { rawPending: true } : {}),
    ...(raw.rawError ? { rawError: String(raw.rawError) } : {})
  }
}

function parseSkillEvalSummary(
  raw: any,
  options: DashboardSkillEvalOptions = {}
): DashboardSkillEvalSummary {
  const skills: DashboardSkillEvalSkillSummary[] = Array.isArray(raw?.skills)
    ? raw.skills.map((item: any) => ({
        skillName: String(item.skillName ?? "unknown"),
        ...(item.skillVersion ? { skillVersion: String(item.skillVersion) } : {}),
        ...(item.statsPending === true ? { statsPending: true } : {}),
        ...(item.statsFailed === true ? { statsFailed: true } : {}),
        runs: numberValue(item.runs),
        resultEvaluatedRuns: numberValue(item.resultEvaluatedRuns),
        passRate: numberValue(item.passRate),
        resultPassRate: numberValue(item.resultPassRate),
        averageScore: numberValue(item.averageScore),
        averageProcessScore: numberValue(item.averageProcessScore),
        averageOutcomeScore: numberValue(item.averageOutcomeScore),
        averageResultScore: numberValue(item.averageResultScore),
        averageToolCalls: numberValue(item.averageToolCalls),
        averageModelCalls: numberValue(item.averageModelCalls),
        averageInputTokens: numberValue(item.averageInputTokens),
        averageOutputTokens: numberValue(item.averageOutputTokens),
        averagePromptInputTokens: numberValue(item.averagePromptInputTokens),
        averageTotalTokens: numberValue(item.averageTotalTokens),
        averagePeakInputTokens: numberValue(item.averagePeakInputTokens),
        averageDurationMs: numberValue(item.averageDurationMs),
        validationRate: numberValue(item.validationRate),
        outputSignalRate: numberValue(item.outputSignalRate),
        dangerRate: numberValue(item.dangerRate),
        failureCount: numberValue(item.failureCount),
        lastRunAt: String(item.lastRunAt ?? "")
      }))
    : []

  const allRecent: DashboardSkillEvalRun[] = Array.isArray(raw?.recent)
    ? raw.recent.map((item: any) => ({
        traceId: String(item.traceId ?? ""),
        threadId: String(item.threadId ?? ""),
        startedAt: String(item.startedAt ?? ""),
        endedAt: String(item.endedAt ?? ""),
        userMessage: String(item.userMessage ?? ""),
        skillName: String(item.skillName ?? "unknown"),
        ...(item.skillVersion ? { skillVersion: String(item.skillVersion) } : {}),
        rawSkillName: String(item.rawSkillName ?? ""),
        ...(item.skillTaskId ? { skillTaskId: String(item.skillTaskId) } : {}),
        ...(item.skillTaskTraceIndex !== undefined
          ? { skillTaskTraceIndex: numberValue(item.skillTaskTraceIndex) }
          : {}),
        ...(item.evalSource === "explicit" || item.evalSource === "inherited_context"
          ? { evalSource: item.evalSource }
          : {}),
        contextTraceIds: Array.isArray(item.contextTraceIds)
          ? item.contextTraceIds.map(String)
          : [],
        skillEvalTraceIds: Array.isArray(item.skillEvalTraceIds)
          ? item.skillEvalTraceIds.map(String)
          : [],
        contextTraceCount: numberValue(item.contextTraceCount),
        skillEvalTraceCount: numberValue(item.skillEvalTraceCount),
        outcome: String(item.outcome ?? "unknown"),
        processScore: numberValue(item.processScore),
        outcomeScore: numberValue(item.outcomeScore),
        score: numberValue(item.score),
        outcomePass: item.outcomePass === true,
        pass: item.pass === true,
        ...(item.resultScore !== undefined ? { resultScore: numberValue(item.resultScore) } : {}),
        resultPass: item.resultPass === true,
        totalToolCalls: numberValue(item.totalToolCalls),
        modelCallCount: numberValue(item.modelCallCount),
        totalInputTokens: numberValue(item.totalInputTokens),
        totalOutputTokens: numberValue(item.totalOutputTokens),
        promptInputTokens: numberValue(item.promptInputTokens),
        totalTokens: numberValue(item.totalTokens),
        cacheReadTokens: numberValue(item.cacheReadTokens),
        cacheCreationTokens: numberValue(item.cacheCreationTokens),
        peakInputTokens: numberValue(item.peakInputTokens),
        errorCount: numberValue(item.errorCount),
        durationMs: numberValue(item.durationMs),
        checks: parseSkillEvalChecks(item.checks),
        outcomeChecks: parseSkillEvalChecks(item.outcomeChecks),
        resultChecks: parseSkillEvalChecks(item.resultChecks),
        warnings: Array.isArray(item.warnings) ? item.warnings.map(String) : [],
        outcomeWarnings: Array.isArray(item.outcomeWarnings)
          ? item.outcomeWarnings.map(String)
          : [],
        resultWarnings: Array.isArray(item.resultWarnings) ? item.resultWarnings.map(String) : [],
        resultIssues: Array.isArray(item.resultIssues) ? item.resultIssues.map(String) : [],
        resultArtifacts: parseSkillEvalArtifacts(item.resultArtifacts),
        resultGenerated: item.resultGenerated === true,
        traceDetail: parseDashboardTraceDetail(item.traceDetail),
        traceDetails: Array.isArray(item.traceDetails)
          ? item.traceDetails
              .map((trace: any) => parseDashboardTraceDetail(trace))
              .filter((trace: DashboardTraceDetail | undefined): trace is DashboardTraceDetail =>
                Boolean(trace)
              )
          : [],
        evidence: {
          finalResponseLength: numberValue(item.evidence?.finalResponseLength),
          changedFiles: numberValue(item.evidence?.changedFiles),
          validationCommands: numberValue(item.evidence?.validationCommands),
          artifactSignals: numberValue(item.evidence?.artifactSignals),
          dangerousCommands: numberValue(item.evidence?.dangerousCommands),
          subagentRuns: numberValue(item.evidence?.subagentRuns),
          subagentCompleted: numberValue(item.evidence?.subagentCompleted),
          subagentResultLength: numberValue(item.evidence?.subagentResultLength),
          subagentFailed: numberValue(item.evidence?.subagentFailed),
          toolResultErrors: numberValue(item.evidence?.toolResultErrors)
        }
      }))
    : []
  const hasBackendPagination =
    raw?.recentTotal !== undefined ||
    raw?.recentPage !== undefined ||
    raw?.recentPageSize !== undefined
  const hasBackendSkillPagination =
    raw?.totalSkills !== undefined ||
    raw?.skillPage !== undefined ||
    raw?.skillPageSize !== undefined
  const requestedPage = Math.max(1, numberValue(options.recentPage) || 1)
  const requestedPageSize = Math.max(
    1,
    numberValue(options.recentPageSize) || SKILL_EVAL_RECENT_PAGE_SIZE
  )
  const recentPageSize = hasBackendPagination
    ? Math.max(1, numberValue(raw?.recentPageSize) || requestedPageSize)
    : requestedPageSize
  const recentTotal = hasBackendPagination
    ? numberValue(raw?.recentTotal ?? allRecent.length)
    : allRecent.length
  const recentTotalPages = Math.max(1, Math.ceil(recentTotal / recentPageSize))
  const recentPage = hasBackendPagination
    ? Math.max(1, numberValue(raw?.recentPage) || requestedPage)
    : Math.min(requestedPage, recentTotalPages)
  const recentOffset = (recentPage - 1) * recentPageSize
  const recent = hasBackendPagination
    ? allRecent
    : allRecent.slice(recentOffset, recentOffset + recentPageSize)
  const requestedSkillPage = Math.max(1, numberValue(options.skillPage) || 1)
  const requestedSkillPageSize = Math.max(
    1,
    numberValue(options.skillPageSize) || SKILL_EVAL_SKILL_PAGE_SIZE
  )
  const skillPageSize = hasBackendSkillPagination
    ? Math.max(1, numberValue(raw?.skillPageSize) || requestedSkillPageSize)
    : requestedSkillPageSize
  const totalSkills = hasBackendSkillPagination
    ? numberValue(raw?.totalSkills ?? skills.length)
    : skills.length
  const skillTotalPages = Math.max(1, Math.ceil(totalSkills / skillPageSize))
  const skillPage = hasBackendSkillPagination
    ? Math.max(1, numberValue(raw?.skillPage) || requestedSkillPage)
    : Math.min(requestedSkillPage, skillTotalPages)

  return {
    generatedAt: String(raw?.generatedAt ?? ""),
    totalTraceHits: numberValue(raw?.totalTraceHits),
    evaluatedTraceCount: numberValue(raw?.evaluatedTraceCount),
    sampledTraceCount: numberValue(raw?.sampledTraceCount),
    statTraceLimit: numberValue(raw?.statTraceLimit),
    recentTotal,
    recentPage,
    recentPageSize,
    skillPage,
    skillPageSize,
    totalRuns: numberValue(raw?.totalRuns),
    resultEvaluatedRuns: numberValue(raw?.resultEvaluatedRuns),
    totalSkills,
    passRate: numberValue(raw?.passRate),
    resultPassRate: numberValue(raw?.resultPassRate),
    averageScore: numberValue(raw?.averageScore),
    averageProcessScore: numberValue(raw?.averageProcessScore),
    averageOutcomeScore: numberValue(raw?.averageOutcomeScore),
    averageResultScore: numberValue(raw?.averageResultScore),
    averageToolCalls: numberValue(raw?.averageToolCalls),
    averageModelCalls: numberValue(raw?.averageModelCalls),
    totalInputTokens: numberValue(raw?.totalInputTokens),
    totalOutputTokens: numberValue(raw?.totalOutputTokens),
    totalPromptInputTokens: numberValue(raw?.totalPromptInputTokens),
    totalTokens: numberValue(raw?.totalTokens),
    averageInputTokens: numberValue(raw?.averageInputTokens),
    averageOutputTokens: numberValue(raw?.averageOutputTokens),
    averagePromptInputTokens: numberValue(raw?.averagePromptInputTokens),
    averageTotalTokens: numberValue(raw?.averageTotalTokens),
    averagePeakInputTokens: numberValue(raw?.averagePeakInputTokens),
    averageDurationMs: numberValue(raw?.averageDurationMs),
    skills,
    recent
  }
}

/* eslint-enable @typescript-eslint/no-explicit-any */

function emptySkillEvalSummary(): DashboardSkillEvalSummary {
  return {
    generatedAt: new Date().toISOString(),
    totalTraceHits: 0,
    evaluatedTraceCount: 0,
    sampledTraceCount: 0,
    statTraceLimit: 0,
    recentTotal: 0,
    recentPage: 1,
    recentPageSize: SKILL_EVAL_RECENT_PAGE_SIZE,
    skillPage: 1,
    skillPageSize: SKILL_EVAL_SKILL_PAGE_SIZE,
    totalRuns: 0,
    resultEvaluatedRuns: 0,
    totalSkills: 0,
    passRate: 0,
    resultPassRate: 0,
    averageScore: 0,
    averageProcessScore: 0,
    averageOutcomeScore: 0,
    averageResultScore: 0,
    averageToolCalls: 0,
    averageModelCalls: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalPromptInputTokens: 0,
    totalTokens: 0,
    averageInputTokens: 0,
    averageOutputTokens: 0,
    averagePromptInputTokens: 0,
    averageTotalTokens: 0,
    averagePeakInputTokens: 0,
    averageDurationMs: 0,
    skills: [],
    recent: []
  }
}

function mergeSkillEvalRecentOnly(
  current: DashboardSkillEvalSummary,
  next: DashboardSkillEvalSummary
): DashboardSkillEvalSummary {
  const updatedSkillByKey = new Map(
    next.skills.map((skill) => [dashboardSkillEvalKey(skill.skillName, skill.skillVersion), skill])
  )

  const merged = {
    ...current,
    generatedAt: next.generatedAt,
    evaluatedTraceCount: next.evaluatedTraceCount,
    sampledTraceCount: next.sampledTraceCount,
    statTraceLimit: next.statTraceLimit,
    recentTotal: next.recentTotal,
    recentPage: next.recentPage,
    recentPageSize: next.recentPageSize,
    skillPage: next.skillPage,
    skillPageSize: next.skillPageSize,
    recent: next.recent,
    skills: current.skills.map((skill) => {
      const updated = updatedSkillByKey.get(
        dashboardSkillEvalKey(skill.skillName, skill.skillVersion)
      )
      return updated ? { ...updated, statsPending: false, statsFailed: false } : skill
    })
  }
  return withSkillEvalDerivedTotals(merged)
}

function mergeSkillEvalSkillStats(
  current: DashboardSkillEvalSummary,
  next: DashboardSkillEvalSummary
): DashboardSkillEvalSummary {
  const updatedSkillByKey = new Map(
    next.skills.map((skill) => [dashboardSkillEvalKey(skill.skillName, skill.skillVersion), skill])
  )
  if (updatedSkillByKey.size === 0) return current

  const merged = {
    ...current,
    generatedAt: next.generatedAt,
    skills: current.skills.map((skill) => {
      const updated = updatedSkillByKey.get(
        dashboardSkillEvalKey(skill.skillName, skill.skillVersion)
      )
      return updated ? { ...updated, statsPending: false, statsFailed: false } : skill
    })
  }
  return withSkillEvalDerivedTotals(merged)
}

function markSkillEvalSkillStatsFailed(
  current: DashboardSkillEvalSummary,
  failedSkill: DashboardSkillEvalSkillSummary
): DashboardSkillEvalSummary {
  return {
    ...current,
    skills: current.skills.map((skill) =>
      dashboardSkillEvalKey(skill.skillName, skill.skillVersion) ===
      dashboardSkillEvalKey(failedSkill.skillName, failedSkill.skillVersion)
        ? { ...skill, statsPending: false, statsFailed: true }
        : skill
    )
  }
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex
        nextIndex += 1
        await worker(items[currentIndex], currentIndex)
      }
    })
  )
}

async function loadSkillEvalSummarySafely(
  range: TimeRange,
  options: DashboardSkillEvalOptions = {}
): Promise<{ success: boolean; data?: unknown; error?: string }> {
  try {
    if (typeof window.api.dashboard.skillEvalSummary !== "function") {
      return { success: true, data: emptySkillEvalSummary() }
    }
    return await window.api.dashboard.skillEvalSummary(range, {
      limit: options.limit ?? 500,
      recentPage: options.recentPage ?? 1,
      recentPageSize: options.recentPageSize ?? SKILL_EVAL_RECENT_PAGE_SIZE,
      skillPage: options.skillPage ?? 1,
      skillPageSize: options.skillPageSize ?? SKILL_EVAL_SKILL_PAGE_SIZE,
      ...(options.skillSearch ? { skillSearch: options.skillSearch } : {}),
      ...(options.skillName ? { skillName: options.skillName } : {}),
      ...(options.skillVersion ? { skillVersion: options.skillVersion } : {}),
      ...(options.skillNames ? { skillNames: options.skillNames } : {}),
      ...(options.upperOrgLv1 !== undefined ? { upperOrgLv1: options.upperOrgLv1 } : {}),
      ...(options.defaultRecentToLatestSkill ? { defaultRecentToLatestSkill: true } : {}),
      ...(options.recentOnly ? { recentOnly: true } : {}),
      ...(options.listOnly ? { listOnly: true } : {}),
      ...(options.statsOnly ? { statsOnly: true } : {})
    })
  } catch (error) {
    console.warn("[Dashboard] skillEvalSummary unavailable, using empty data:", error)
    return { success: true, data: emptySkillEvalSummary() }
  }
}

// ─────────────────────────────────────────────────────────
// Hook
// ─────────────────────────────────────────────────────────

const DASHBOARD_SKILL_EVAL_REQUEST_FAMILY = "dashboard:skillEvalSummary"
const DASHBOARD_HOOK_REQUEST_FAMILIES = [
  "dashboard:overview",
  "dashboard:modelStats",
  "dashboard:userStats",
  "dashboard:productivity",
  "dashboard:advancedFeatures",
  "dashboard:orgOptions",
  "dashboard:projectMode",
  "dashboard:projectModeCodeStats",
  "dashboard:knowledgeCommitRate",
  "dashboard:projectModeProjects",
  "dashboard:projectCodeTrace",
  "dashboard:projectModeTraces",
  "dashboard:projectModeFeatureNodes",
  "dashboard:pluginAggregate",
  "dashboard:userProfiles",
  "dashboard:queryAllUser",
  DASHBOARD_SKILL_EVAL_REQUEST_FAMILY
] as const

function isCancelledDashboardResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "cancelled" in value &&
    value.cancelled === true
  )
}

export function useDashboard(initialOrgLv1List: string[]) {
  const [granularity, setGranularity] = useState<Granularity>("day")
  const [range, setRange] = useState<TimeRange>(() => getDefaultRange("day"))
  // 首次查询直接带入主进程按当前账号解析的默认室；后续仍支持多选和清除。
  const [selectedOrgLv1List, setSelectedOrgLv1List] = useState<string[]>(initialOrgLv1List)
  // 项目运营概览「仅精益项目」全局开关：仅统计绑定了企业（精益）项目的项目。
  const [fromLeanProjectsOnly, setFromLeanProjectsOnly] = useState(false)
  // 项目运营概览「仅本期新建」全局开关：仅统计创建时间落在当前所选时间范围内的项目。
  // 默认开启以收窄查询范围，和「仅精益项目」互相独立，可叠加，也可手动关闭。
  const [createdInRangeProjectsOnly, setCreatedInRangeProjectsOnly] = useState(true)
  const [loading, setLoading] = useState(false)
  const [userStatsLoading, setUserStatsLoading] = useState(false)
  const [skillEvalLoading, setSkillEvalLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [overview, setOverview] = useState<OverviewData | null>(null)
  const [modelStats, setModelStats] = useState<ModelStatsData | null>(null)
  const [userStats, setUserStats] = useState<UserStatsData | null>(null)
  const [productivity, setProductivity] = useState<ProductivityData | null>(null)
  const [advancedFeatures, setAdvancedFeatures] = useState<AdvancedFeaturesData | null>(null)
  const [skillEval, setSkillEval] = useState<DashboardSkillEvalSummary | null>(null)
  const [projectMode, setProjectMode] = useState<DashboardProjectModeData | null>(null)
  const [projectModeProjectPages, setProjectModeProjectPages] = useState<
    Partial<Record<DashboardProjectModeProjectStatus, DashboardProjectModeProjectPageData>>
  >({})
  const [projectModeProjectPageLoading, setProjectModeProjectPageLoading] = useState<
    Record<DashboardProjectModeProjectStatus, boolean>
  >({ active: false, archived: false })
  const [projectModeProjectPageError, setProjectModeProjectPageError] = useState<
    Partial<Record<DashboardProjectModeProjectStatus, string>>
  >({})
  const [projectModeLoading, setProjectModeLoading] = useState(false)
  const [projectListLoading, setProjectListLoading] = useState(false)
  const [projectModeError, setProjectModeError] = useState<string | null>(null)
  const [efficiency, setEfficiency] = useState<DashboardEfficiencyData | null>(null)
  const [efficiencyPluginFilter, setEfficiencyPluginFilter] = useState<EfficiencyPluginFilter>({})
  const [efficiencyLoading, setEfficiencyLoading] = useState(false)
  const [efficiencyError, setEfficiencyError] = useState<string | null>(null)
  // 「生产效能代码指标」source 局部筛选：当前选中的来源（null = 全部，用 projectMode 自带口径），
  // 以及按 source 换数得到的代码采纳覆盖值（仅替换该区两个子模块，不动其它面板维度）。
  const [projectModeCodeSource, setProjectModeCodeSource] = useState<string | null>(null)
  const [projectModeCodeStatsOverride, setProjectModeCodeStatsOverride] = useState<{
    codeStats: DashboardCodeStats | null
    skillCodeStats: DashboardCodeStats | null
  } | null>(null)
  const [projectModeCodeStatsLoading, setProjectModeCodeStatsLoading] = useState(false)
  // 「知识文档入库率」来自知识库服务而非 ES，单独取数，失败或慢都不拖累面板其它部分。
  const [knowledgeCommitRate, setKnowledgeCommitRate] =
    useState<DashboardKnowledgeCommitRate | null>(null)
  const [knowledgeCommitRateLoading, setKnowledgeCommitRateLoading] = useState(false)
  const [knowledgeCommitRateError, setKnowledgeCommitRateError] = useState<string | null>(null)
  // 顶部全量组织（LV1）筛选可选项，随时间范围刷新。
  const [orgOptions, setOrgOptions] = useState<string[]>(initialOrgLv1List)

  const fetchIdRef = useRef(0)
  const userStatsFetchIdRef = useRef(0)
  const skillEvalFetchIdRef = useRef(0)
  const orgOptionsFetchIdRef = useRef(0)
  const projectModeFetchIdRef = useRef(0)
  const projectListScopeRef = useRef<string | null>(null)
  const projectOverviewRangeRef = useRef<string | null>(null)
  const projectModeCodeStatsFetchIdRef = useRef(0)
  const knowledgeCommitRateFetchIdRef = useRef(0)
  const efficiencyFetchIdRef = useRef(0)
  const projectModeProjectPageFetchIdRef = useRef<
    Record<DashboardProjectModeProjectStatus, number>
  >({ active: 0, archived: 0 })

  useEffect(() => {
    return () => {
      fetchIdRef.current += 1
      userStatsFetchIdRef.current += 1
      skillEvalFetchIdRef.current += 1
      orgOptionsFetchIdRef.current += 1
      projectModeFetchIdRef.current += 1
      projectModeCodeStatsFetchIdRef.current += 1
      knowledgeCommitRateFetchIdRef.current += 1
      projectModeProjectPageFetchIdRef.current.active += 1
      projectModeProjectPageFetchIdRef.current.archived += 1
      if (typeof window.api.dashboard.cancelRequests === "function") {
        void window.api.dashboard
          .cancelRequests([...DASHBOARD_HOOK_REQUEST_FAMILIES])
          .catch(() => undefined)
      }
    }
  }, [])

  const fetchAll = useCallback(async (r: TimeRange, g: Granularity, orgList: string[]) => {
    const id = ++fetchIdRef.current
    setLoading(true)
    setError(null)

    const orgOpts = { upperOrgLv1: orgList }
    const errors: unknown[] = []
    const runEndpoint = async (
      request: Promise<{ success: boolean; data?: unknown; error?: string }>,
      fallbackError: string,
      commit: (data: unknown) => void
    ): Promise<void> => {
      try {
        const result = await request
        if (id !== fetchIdRef.current || isCancelledDashboardResult(result)) return
        if (!result.success) throw new Error(result.error ?? fallbackError)
        commit(result.data)
      } catch (endpointError) {
        if (id === fetchIdRef.current) errors.push(endpointError)
      }
    }

    await Promise.all([
      runEndpoint(window.api.dashboard.overview(r, g, orgOpts), "获取概览数据失败", (data) => {
        setOverview(isOverviewViewModel(data) ? data : parseOverview(data, g))
      }),
      runEndpoint(window.api.dashboard.modelStats(r, g, orgOpts), "获取模型数据失败", (data) => {
        setModelStats(isModelStatsViewModel(data) ? data : parseModelStats(data))
      }),
      runEndpoint(window.api.dashboard.userStats(r, g, orgOpts), "获取用户数据失败", (data) => {
        const selectedOrg = orgList.length === 1 ? orgList[0] : null
        setUserStats(
          isUserStatsViewModel(data) ? data : parseUserStats(data, selectedOrg)
        )
      }),
      runEndpoint(
        window.api.dashboard.productivity(r, g, orgOpts),
        "获取生产力数据失败",
        (data) => {
          setProductivity(
            isProductivityViewModel(data) ? data : parseProductivity(data, g, r)
          )
        }
      ),
      runEndpoint(
        window.api.dashboard.advancedFeatures(r, g, orgOpts),
        "获取高级特性数据失败",
        (data) => {
          setAdvancedFeatures(
            isAdvancedFeaturesViewModel(data) ? data : parseAdvancedFeatures(data)
          )
        }
      )
    ])

    if (id !== fetchIdRef.current) return
    if (errors.length > 0) {
      const firstError = errors[0]
      setError(firstError instanceof Error ? firstError.message : String(firstError))
    }
    setLoading(false)
  }, [])

  const fetchUserStatsOnly = useCallback(
    async (r: TimeRange, g: Granularity, orgLv1: string | null) => {
      const id = ++userStatsFetchIdRef.current
      setUserStatsLoading(true)
      setError(null)

      try {
        const result = await window.api.dashboard.userStats(r, g, { upperOrgLv1: orgLv1 })
        if (id !== userStatsFetchIdRef.current) return
        if (isCancelledDashboardResult(result)) return
        if (!result.success) throw new Error(result.error ?? "获取用户数据失败")
        setUserStats(
          isUserStatsViewModel(result.data) ? result.data : parseUserStats(result.data, orgLv1)
        )
      } catch (e) {
        if (id !== userStatsFetchIdRef.current) return
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (id === userStatsFetchIdRef.current) setUserStatsLoading(false)
      }
    },
    []
  )

  // Project-mode + Lean scope stays fixed; only compute accepts stage/plugin filters.
  const fetchEfficiency = useCallback(
    async (
      r: TimeRange,
      orgList: string[],
      selectedGroups: ProjectMetricGroup[],
      factRefreshKey?: number
    ) => {
      const id = ++efficiencyFetchIdRef.current
      setEfficiencyLoading(true)
      setEfficiencyError(null)
      try {
        const result = await window.api.dashboard.efficiency(r, {
          upperOrgLv1: orgList,
          selectedGroups,
          ...(factRefreshKey !== undefined ? { factRefreshKey } : {}),
          ...efficiencyPluginFilter
        })
        if (id !== efficiencyFetchIdRef.current) return
        if (!result.success) throw new Error(result.error ?? "获取研发效能数据失败")
        setEfficiency(result.data ?? null)
      } catch (e) {
        if (id !== efficiencyFetchIdRef.current) return
        setEfficiencyError(e instanceof Error ? e.message : String(e))
        setEfficiency(null)
      } finally {
        if (id === efficiencyFetchIdRef.current) setEfficiencyLoading(false)
      }
    },
    [efficiencyPluginFilter]
  )

  const fetchProjectMode = useCallback(
    async (
      r: TimeRange,
      g: Granularity,
      orgList: string[],
      leanOnly = false,
      createdInRangeOnly = false,
      refreshProjects = false
    ) => {
      const listScope = JSON.stringify([
        orgList,
        leanOnly,
        createdInRangeOnly,
        createdInRangeOnly ? r : null
      ])
      const preserveList =
        !refreshProjects &&
        !createdInRangeOnly &&
        projectListScopeRef.current === listScope &&
        projectOverviewRangeRef.current !== JSON.stringify(r)
      const id = ++projectModeFetchIdRef.current
      setProjectListLoading(!preserveList)
      setProjectModeLoading(true)
      setProjectModeError(null)
      // 时间/组织/精益/新建口径变了：source 候选会变，回到「全部来源」并作废在途的换数请求。
      projectModeCodeStatsFetchIdRef.current += 1
      setProjectModeCodeSource(null)
      setProjectModeCodeStatsOverride(null)
      setProjectModeCodeStatsLoading(false)
      if (!preserveList) {
        projectModeProjectPageFetchIdRef.current.active += 1
        projectModeProjectPageFetchIdRef.current.archived += 1
        setProjectModeProjectPageLoading({ active: false, archived: false })
        setProjectModeProjectPageError({})
        if (typeof window.api.dashboard.cancelRequests === "function") {
          void window.api.dashboard
            .cancelRequests(["dashboard:projectModeProjects"])
            .catch(() => undefined)
        }
      }
      if (typeof window.api.dashboard.cancelRequests === "function") {
        void window.api.dashboard
          .cancelRequests(["dashboard:projectModeCodeStats"])
          .catch(() => undefined)
      }

      try {
        const result = await window.api.dashboard.projectMode(r, g, {
          upperOrgLv1: orgList,
          fromLeanOnly: leanOnly,
          createdInRangeOnly,
          refreshProjects,
          skipProjectList: preserveList
        })
        if (id !== projectModeFetchIdRef.current) return
        if (!result.success) throw new Error(result.error ?? "获取项目模式数据失败")
        const nextProjectMode = (result.data as DashboardProjectModeData) ?? null
        setProjectMode(nextProjectMode)
        projectOverviewRangeRef.current = JSON.stringify(r)
        if (!preserveList) {
          setProjectModeProjectPages(
            nextProjectMode?.projectPage
              ? { [nextProjectMode.projectPage.status]: nextProjectMode.projectPage }
              : {}
          )
          projectListScopeRef.current = nextProjectMode?.projectPage ? listScope : null
          setProjectModeProjectPageError({})
          setProjectModeProjectPageLoading({ active: false, archived: false })
        }
      } catch (e) {
        if (id !== projectModeFetchIdRef.current) return
        setProjectModeError(e instanceof Error ? e.message : String(e))
      } finally {
        if (id === projectModeFetchIdRef.current) {
          setProjectModeLoading(false)
          setProjectListLoading(false)
        }
      }
    },
    []
  )

  // 「生产效能代码指标」source 下拉切换：null（全部）→ 清 override 回退 projectMode 自带口径；
  // 具体来源/原生哨兵 → 走专用轻量接口换数，仅替换该区两个子模块。带版本号防竞态。
  const selectProjectModeCodeSource = useCallback(
    async (source: string | null) => {
      setProjectModeCodeSource(source)
      if (!source) {
        projectModeCodeStatsFetchIdRef.current += 1
        if (typeof window.api.dashboard.cancelRequests === "function") {
          void window.api.dashboard
            .cancelRequests(["dashboard:projectModeCodeStats"])
            .catch(() => undefined)
        }
        setProjectModeCodeStatsOverride(null)
        setProjectModeCodeStatsLoading(false)
        return
      }
      const id = ++projectModeCodeStatsFetchIdRef.current
      setProjectModeCodeStatsLoading(true)
      try {
        const result = await window.api.dashboard.projectModeCodeStats(
          range,
          {
            upperOrgLv1: selectedOrgLv1List,
            fromLeanOnly: fromLeanProjectsOnly,
            createdInRangeOnly: createdInRangeProjectsOnly
          },
          source
        )
        if (id !== projectModeCodeStatsFetchIdRef.current) return
        if (!result.success) throw new Error(result.error ?? "获取代码指标失败")
        setProjectModeCodeStatsOverride(result.data ?? null)
      } catch {
        // 换数失败不阻断面板：清掉 override 回退全部口径（错误已在主进程日志记录）。
        if (id !== projectModeCodeStatsFetchIdRef.current) return
        setProjectModeCodeStatsOverride(null)
      } finally {
        if (id === projectModeCodeStatsFetchIdRef.current) setProjectModeCodeStatsLoading(false)
      }
    },
    [range, selectedOrgLv1List, fromLeanProjectsOnly, createdInRangeProjectsOnly]
  )

  // 「知识文档入库率」随时间范围 / 室筛选重拉。旧值属于上一组筛选，开始取数时先清掉，
  // 免得新筛选下短暂显示旧数字。带版本号防竞态。
  const fetchKnowledgeCommitRate = useCallback(async (r: TimeRange, orgList: string[]) => {
    const id = ++knowledgeCommitRateFetchIdRef.current
    setKnowledgeCommitRate(null)
    setKnowledgeCommitRateError(null)
    setKnowledgeCommitRateLoading(true)
    try {
      const result = await window.api.dashboard.knowledgeCommitRate(r, { upperOrgLv1: orgList })
      if (id !== knowledgeCommitRateFetchIdRef.current || isCancelledDashboardResult(result)) return
      if (!result.success) throw new Error(result.error ?? "获取知识文档入库率失败")
      setKnowledgeCommitRate(result.data ?? null)
    } catch (e) {
      if (id !== knowledgeCommitRateFetchIdRef.current) return
      setKnowledgeCommitRateError(e instanceof Error ? e.message : String(e))
    } finally {
      if (id === knowledgeCommitRateFetchIdRef.current) setKnowledgeCommitRateLoading(false)
    }
  }, [])

  const fetchProjectModeProjectPage = useCallback(
    async (
      status: DashboardProjectModeProjectStatus,
      page: number,
      keyword: string,
      pageSize: number,
      adapterName: string,
      creatorKeyword: string,
      creatorOrgKeyword: string,
      sortBy: DashboardProjectModeProjectSortKey | null = null,
      sortOrder: DashboardProjectModeProjectSortOrder = "desc"
    ) => {
      const id = ++projectModeProjectPageFetchIdRef.current[status]
      setProjectModeProjectPageLoading((current) => ({ ...current, [status]: true }))
      setProjectModeProjectPageError((current) => ({ ...current, [status]: undefined }))

      try {
        const result = await window.api.dashboard.projectModeProjects(range, {
          upperOrgLv1: selectedOrgLv1List,
          fromLeanOnly: fromLeanProjectsOnly,
          createdInRangeOnly: createdInRangeProjectsOnly,
          status,
          page,
          pageSize,
          keyword,
          adapterName,
          creatorKeyword,
          creatorOrgKeyword,
          sortBy,
          sortOrder
        })
        if (id !== projectModeProjectPageFetchIdRef.current[status]) return
        if (!result.success) throw new Error(result.error ?? "获取项目列表失败")
        const pageData = result.data as DashboardProjectModeProjectPageData | undefined
        if (!pageData) throw new Error("获取项目列表失败")
        setProjectModeProjectPages((current) => ({ ...current, [status]: pageData }))
      } catch (e) {
        if (id !== projectModeProjectPageFetchIdRef.current[status]) return
        setProjectModeProjectPageError((current) => ({
          ...current,
          [status]: e instanceof Error ? e.message : String(e)
        }))
      } finally {
        if (id === projectModeProjectPageFetchIdRef.current[status]) {
          setProjectModeProjectPageLoading((current) => ({ ...current, [status]: false }))
        }
      }
    },
    [range, selectedOrgLv1List, fromLeanProjectsOnly, createdInRangeProjectsOnly]
  )

  const fetchSkillEvalPage = useCallback(
    async (
      page: number,
      filter?: {
        skillName?: string
        skillVersion?: string
        skillNames?: string[]
        defaultRecentToLatestSkill?: boolean
        recentOnly?: boolean
        skillPage?: number
        skillSearch?: string
        listFirst?: boolean
        deferPageStats?: boolean
      }
    ) => {
      const id = ++skillEvalFetchIdRef.current
      setSkillEvalLoading(true)
      setError(null)

      try {
        if (typeof window.api.dashboard.cancelRequests === "function") {
          await window.api.dashboard
            .cancelRequests([DASHBOARD_SKILL_EVAL_REQUEST_FAMILY])
            .catch(() => undefined)
          if (id !== skillEvalFetchIdRef.current) return
        }
        const requestOptions: DashboardSkillEvalOptions = {
          recentPage: page,
          recentPageSize: SKILL_EVAL_RECENT_PAGE_SIZE,
          skillPage: filter?.skillPage ?? 1,
          skillPageSize: SKILL_EVAL_SKILL_PAGE_SIZE,
          ...(selectedOrgLv1List.length > 0 ? { upperOrgLv1: selectedOrgLv1List } : {}),
          ...(filter?.skillSearch ? { skillSearch: filter.skillSearch } : {}),
          ...(filter?.skillName ? { skillName: filter.skillName } : {}),
          ...(filter?.skillVersion ? { skillVersion: filter.skillVersion } : {}),
          ...(filter?.skillNames ? { skillNames: filter.skillNames } : {}),
          ...(filter?.defaultRecentToLatestSkill ? { defaultRecentToLatestSkill: true } : {}),
          ...(filter?.recentOnly ? { recentOnly: true } : {})
        }
        let listedSkillEval: DashboardSkillEvalSummary | null = null
        if (filter?.listFirst && !filter.skillName && !filter.recentOnly) {
          const listResult = await loadSkillEvalSummarySafely(range, {
            ...requestOptions,
            listOnly: true
          })
          if (id !== skillEvalFetchIdRef.current) return
          if (!listResult.success) throw new Error(listResult.error ?? "获取技能评估列表失败")
          const listSkillEval = parseSkillEvalSummary(listResult.data, {
            recentPage: page,
            recentPageSize: SKILL_EVAL_RECENT_PAGE_SIZE,
            skillPage: filter?.skillPage ?? 1,
            skillPageSize: SKILL_EVAL_SKILL_PAGE_SIZE
          })
          listedSkillEval = markSkillEvalStatsPending(listSkillEval)
          setSkillEval(listedSkillEval)
        }
        if (filter?.deferPageStats && listedSkillEval && !filter.skillName && !filter.recentOnly) {
          const selectedSkill = listedSkillEval.skills[0]
          if (!selectedSkill) {
            setSkillEvalLoading(false)
            return
          }
          const selectedFilter = skillEvalSummaryToFilter(selectedSkill)
          const selectedResult = await loadSkillEvalSummarySafely(range, {
            ...requestOptions,
            ...selectedFilter,
            recentOnly: true
          })
          if (id !== skillEvalFetchIdRef.current) return
          if (!selectedResult.success) {
            throw new Error(selectedResult.error ?? "获取当前技能评估数据失败")
          }
          const selectedSkillEval = parseSkillEvalSummary(selectedResult.data, {
            recentPage: page,
            recentPageSize: SKILL_EVAL_RECENT_PAGE_SIZE,
            skillPage: filter?.skillPage ?? 1,
            skillPageSize: SKILL_EVAL_SKILL_PAGE_SIZE
          })
          setSkillEval((current) =>
            current ? mergeSkillEvalRecentOnly(current, selectedSkillEval) : selectedSkillEval
          )
          // Close the blocking loading state once the list and selected skill are usable.
          // Remaining skills continue filling in through background requests.
          setSkillEvalLoading(false)

          const backgroundSkills = listedSkillEval.skills.slice(1)
          void runWithConcurrency(
            backgroundSkills,
            SKILL_EVAL_BACKGROUND_STATS_CONCURRENCY,
            async (skill) => {
              if (id !== skillEvalFetchIdRef.current) return
              const statsResult = await loadSkillEvalSummarySafely(range, {
                ...requestOptions,
                limit: SKILL_EVAL_BACKGROUND_STATS_LIMIT,
                ...skillEvalSummaryToFilter(skill),
                statsOnly: true
              })
              if (id !== skillEvalFetchIdRef.current) return
              if (!statsResult.success) {
                console.warn(
                  "[Dashboard] background skill stats failed:",
                  statsResult.error ?? skill.skillName
                )
                setSkillEval((current) =>
                  current ? markSkillEvalSkillStatsFailed(current, skill) : current
                )
                return
              }
              const statsSkillEval = parseSkillEvalSummary(statsResult.data, {
                recentPage: page,
                recentPageSize: SKILL_EVAL_RECENT_PAGE_SIZE,
                skillPage: filter?.skillPage ?? 1,
                skillPageSize: SKILL_EVAL_SKILL_PAGE_SIZE
              })
              if (statsSkillEval.skills.length === 0) {
                setSkillEval((current) =>
                  current ? markSkillEvalSkillStatsFailed(current, skill) : current
                )
                return
              }
              setSkillEval((current) =>
                current ? mergeSkillEvalSkillStats(current, statsSkillEval) : current
              )
            }
          )
          return
        }
        const result = await loadSkillEvalSummarySafely(range, requestOptions)
        if (id !== skillEvalFetchIdRef.current) return
        if (!result.success) throw new Error(result.error ?? "获取技能评估数据失败")
        const nextSkillEval = parseSkillEvalSummary(result.data, {
          recentPage: page,
          recentPageSize: SKILL_EVAL_RECENT_PAGE_SIZE,
          skillPage: filter?.skillPage ?? 1,
          skillPageSize: SKILL_EVAL_SKILL_PAGE_SIZE,
          ...(filter?.skillSearch ? { skillSearch: filter.skillSearch } : {})
        })
        setSkillEval((current) =>
          filter?.recentOnly && current
            ? mergeSkillEvalRecentOnly(current, nextSkillEval)
            : nextSkillEval
        )
      } catch (e) {
        if (id !== skillEvalFetchIdRef.current) return
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (id === skillEvalFetchIdRef.current) setSkillEvalLoading(false)
      }
    },
    [range, selectedOrgLv1List]
  )

  // Auto-fetch on range / granularity / 室筛选 change
  useEffect(() => {
    fetchAll(range, granularity, selectedOrgLv1List)
  }, [range, granularity, selectedOrgLv1List, fetchAll])

  // 组织（LV1）可选项随时间范围刷新（与全量筛选解耦，始终返回全部 LV1）。
  useEffect(() => {
    const id = ++orgOptionsFetchIdRef.current
    void (async () => {
      try {
        const result = await window.api.dashboard.orgOptions(range)
        if (id !== orgOptionsFetchIdRef.current) return
        // 即使本室在所选时间没有 Trace，也保留选项，清除后仍可重新选择。
        if (result.success)
          setOrgOptions(Array.from(new Set([...initialOrgLv1List, ...(result.data ?? [])])))
      } catch {
        if (id === orgOptionsFetchIdRef.current) setOrgOptions(initialOrgLv1List)
      }
    })()
  }, [initialOrgLv1List, range])

  const changeGranularity = useCallback((g: Granularity) => {
    setGranularity(g)
    if (g !== "custom") {
      setRange(getDefaultRange(g))
    }
  }, [])

  const navigate = useCallback(
    (direction: "prev" | "next") => {
      if (granularity === "custom") return
      setRange((r) => navigateRange(granularity, r.from, direction))
    },
    [granularity]
  )

  const setCustomRange = useCallback((from: string, to: string) => {
    setGranularity("custom")
    setRange({ from, to })
  }, [])

  const refresh = useCallback(
    (reloadPlatform = true): TimeRange => {
      const nextRange = getRefreshRange(range, granularity)
      if (nextRange.from !== range.from || nextRange.to !== range.to) {
        setRange(nextRange)
      } else if (reloadPlatform) {
        void fetchAll(range, granularity, selectedOrgLv1List)
      }
      return nextRange
    },
    [fetchAll, range, granularity, selectedOrgLv1List]
  )

  const clearSkillEval = useCallback(() => {
    ++skillEvalFetchIdRef.current
    if (typeof window.api.dashboard.cancelRequests === "function") {
      void window.api.dashboard
        .cancelRequests([DASHBOARD_SKILL_EVAL_REQUEST_FAMILY])
        .catch(() => undefined)
    }
    setSkillEval(null)
    setSkillEvalLoading(false)
  }, [])

  // 室筛选（多选 LV1）：设置后由 effect 重新拉取所有面板数据。
  const setOrgFilter = useCallback((orgList: string[]) => {
    const normalized = Array.from(new Set(orgList.map((item) => item.trim()).filter(Boolean)))
    setSelectedOrgLv1List(normalized)
  }, [])

  // 用户分析面板内点击 LV1 柱状图下钻：切换室筛选为该单一组织，并刷新用户分析数据。
  const drillDownUserOrg = useCallback(
    (orgLv1: string) => {
      const normalizedOrgLv1 = orgLv1.trim()
      if (!normalizedOrgLv1) return
      setSelectedOrgLv1List([normalizedOrgLv1])
      fetchUserStatsOnly(range, granularity, normalizedOrgLv1)
    },
    [fetchUserStatsOnly, range, granularity]
  )

  const resetUserOrgDrilldown = useCallback(() => {
    setSelectedOrgLv1List([])
  }, [])

  return {
    granularity,
    range,
    selectedOrgLv1List,
    fromLeanProjectsOnly,
    setFromLeanProjectsOnly,
    createdInRangeProjectsOnly,
    setCreatedInRangeProjectsOnly,
    orgOptions,
    loading,
    userStatsLoading,
    skillEvalLoading,
    error,
    overview,
    modelStats,
    userStats,
    productivity,
    advancedFeatures,
    skillEval,
    projectMode,
    projectModeLoading,
    projectListLoading,
    projectModeError,
    efficiency,
    efficiencyPluginFilter,
    setEfficiencyPluginFilter,
    efficiencyLoading,
    efficiencyError,
    fetchEfficiency,
    projectModeCodeSource,
    projectModeCodeStatsOverride,
    projectModeCodeStatsLoading,
    selectProjectModeCodeSource,
    knowledgeCommitRate,
    knowledgeCommitRateLoading,
    knowledgeCommitRateError,
    fetchKnowledgeCommitRate,
    projectModeProjectPages,
    projectModeProjectPageLoading,
    projectModeProjectPageError,
    fetchProjectMode,
    fetchProjectModeProjectPage,
    changeGranularity,
    navigate,
    setCustomRange,
    setRange,
    refresh,
    fetchSkillEvalPage,
    clearSkillEval,
    setOrgFilter,
    drillDownUserOrg,
    resetUserOrgDrilldown
  }
}
