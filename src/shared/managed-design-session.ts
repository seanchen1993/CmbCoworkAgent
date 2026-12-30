import { isAgentOutputStyle, type AgentOutputStyle } from "./agent-output-style"
import type {
  CanvasContextDocument,
  CanvasImageInput,
  CanvasRunProgress,
  CanvasLayoutDiagnostic,
  CanvasRunTarget,
  CanvasScenario
} from "./design-canvas"
import type { CanvasLayoutPlan, CanvasPlanningProfile, CanvasViewPlan } from "./design-canvas-plan"
import type { DesignPageAssetRole } from "./design-assets"
import type { DesignUiPatch } from "./design-ui-patch"
import type {
  TabState,
  Message,
  AnswerValue,
  FileAttachment,
  SessionMeta,
  QuestionDef,
  DesignExecutionEvent,
  DesignApprovalDecision,
  DesignApprovalRequest,
  DesignModelRetryState,
  DesignSkillReference,
  DesignArtifactMetadata
} from "../renderer/src/components/design/types"
import type { DesignDraftPreview, DesignGenerationMetrics } from "./design-progressive"
import type { DesignModelActivity } from "./design-live-output"
import type { DesignTweakCommand, DesignTweaksState } from "./design-tweaks"
import type {
  DesignAppliedPatch,
  DesignPatchMetrics,
  DesignPatchRequest,
  DesignPatchStatus
} from "./design-patch"
import type { DesignTweakValue } from "./design-protocol"
import type { DesignEditCommand, DesignEditableDocument } from "./design-edit"
import { SINGLE_DESIGN_VARIANT_PROMPT } from "./design-variation-policy"
import type { ModelRetryInfo } from "./model-retry-settings"
import type { DesignGroupRoute, DesignPageRole } from "./design-group-route"
import type { DesignGroupExportResult } from "./design-group-export"
import type { DesignGateCheckpoint, DesignGateStage, DesignGateAnswer } from "./design-gates"
import {
  validateDesignSkillCapabilities,
  type DesignSkillCapabilities
} from "./design-skill-capabilities"
import {
  classifyDesignConversationIntent,
  type DesignConversationIntent
} from "./design-conversation-intent"
import type { UserInputRequest } from "../main/types"
import type { DesignGoalEvent, DesignGoalProjection } from "./design-goal"
export type { DesignGoalProjection } from "./design-goal"

export type { TabState, Message, SessionMeta }
export type DesignOutputMode = "html" | "vector"
export type DesignMultiPageMode = "auto" | "single" | "multi"

export interface DesignSessionExportResult {
  success: boolean
  canceled?: boolean
  filePath?: string
  error?: string
}

export type DesignSkillLoadState = "selected" | "validated" | "loaded" | "used" | "error"

export interface DesignSkillIdentity {
  name: string
  path: string
  rootDir?: string
  pluginId?: string
  source?: "skill" | "template"
  contentHash?: string
}

export interface DesignQuestionReceipt {
  questionId: string
  scope: "artifact-mode" | "page-selection" | "skill" | "other"
  requestId?: string
  answers?: Record<string, unknown>
  source: "host-gate" | "request_user_input"
  createdAt: number
}

export interface DesignExecutionPlan {
  artifactMode: "auto" | "single-file" | "group-package"
  stageMinusOneOwner: "none" | "host" | "skill"
  stageMinusOneAnswered?: boolean
  stageMinusOneMode?: "insight-and-solution" | "insight-only" | "solution-only"
  stageTwoOwner: "none" | "host" | "skill"
  requestedRoles?: DesignPageRole[]
  screenPurityPolicy?: "strict" | "allow-guide-content"
  guideRequested?: boolean
  declaredOutputs?: string[]
  localAssetRoots?: string[]
  questionLedger?: DesignQuestionReceipt[]
}

const MULTI_PAGE_CONCEPTS = [
  /(?:列表|清单|list)\s*页?/i,
  /(?:详情|明细|detail)\s*页?/i,
  /(?:表单|form)\s*页?/i,
  /(?:弹窗|对话框|modal|dialog)\s*页?/i,
  /(?:仪表盘|dashboard)\s*页?/i,
  /(?:登录|登陆|login)\s*页?/i,
  /(?:注册|signup|sign\s*up)\s*页?/i,
  /(?:首页|主页|home)\s*页?/i,
  /(?:设置|配置|settings?)\s*页?/i,
  /(?:购物车|cart)\s*页?/i,
  /(?:结算|checkout)\s*页?/i
] as const

const GUIDE_PAGE_CONCEPTS = [
  /(?:独立|单独|伴生)?(?:操作说明|使用说明|交互说明|使用指南|操作指南|操作指引|operation\s*(?:guide|instructions?)|usage\s*(?:guide|instructions?)|walkthrough|user\s*guide|manual|how\s*to)/i,
  /(?:新增|补充|生成|创建).*(?:说明页|指南页|guide\s*page|manual\s*page)/i
] as const
const GUIDE_PRODUCT_CONCEPTS = /(?:帮助中心|文档中心|知识库|产品文档|documentation\s+(?:site|page)|help\s+center|docs\s+site)/i
const INDEPENDENT_GUIDE_CONCEPTS = /(?:独立|单独|伴生|另一个页面|guide\s*page|operation\s*guide|操作说明页|使用说明页|交互说明页|说明页|指南页)/i

/** Detects an ordinary request that names at least two distinct page concepts. */
export function detectMultiPageDesignRequest(prompt: string): boolean {
  if (typeof prompt !== "string" || !prompt.trim()) return false
  if (/(?:单页|单页面|single[\s-]*page|one[\s-]*page)/i.test(prompt)) return false
  const matches = new Set<string>()
  for (const [index, pattern] of MULTI_PAGE_CONCEPTS.entries()) {
    if (pattern.test(prompt)) matches.add(String(index))
  }
  return matches.size >= 2
}

/** Detects an explicit request for a separate operation-guide artifact. */
export function detectGuideDesignRequest(prompt: string): boolean {
  if (typeof prompt !== "string") return false
  if (GUIDE_PRODUCT_CONCEPTS.test(prompt) && !INDEPENDENT_GUIDE_CONCEPTS.test(prompt)) return false
  return GUIDE_PAGE_CONCEPTS.some((pattern) => pattern.test(prompt))
}

/** Help-center/documentation products may legitimately place guide content in their screen. */
export function detectAllowGuideContentRequest(prompt: string): boolean {
  return typeof prompt === "string" && GUIDE_PRODUCT_CONCEPTS.test(prompt) && !INDEPENDENT_GUIDE_CONCEPTS.test(prompt)
}

export interface DesignBrief {
  id: string
  revision: number
  prompt: string
  userPrompt: string
  modelId?: string
  files?: FileAttachment[]
  requirementSummary?: string
  /** Slash-menu templates use a SKILL.md file, but are applied only after clarification. */
  templateSkill?: DesignSkillReference
  /** Host-validated skill reference for non-template skills that still own a Design gate. */
  skillReference?: DesignSkillReference
  image?: NonNullable<TabState["attachedImage"]>
  canvasImages?: CanvasImageInput[]
  canvasRevision?: number
  canvasScenario?: CanvasScenario
  canvasPlanningProfile?: CanvasPlanningProfile
  priorAnswers?: Array<{ question: QuestionDef; answer: AnswerValue }>
  multiPageMode?: DesignMultiPageMode
  groupPackage?: {
    enabled: boolean
    requestedBy: "skill" | "explicit" | "auto"
  }
  status: "pending" | "confirmed" | "invalidated"
}
export interface DesignBriefConfirmation {
  sessionId: string
  requestId: string
  expectedBriefRevision?: number
  expectedBriefId?: string
  expectedCanvasRevision?: number
  skip?: boolean
}
export interface DesignBriefAnswer {
  sessionId: string
  briefId?: string
  questionId: string
  value: AnswerValue
}

export function designVectorConstraint(
  state: Pick<TabState, "creationSelection" | "selectedSkill" | "codeContext" | "brief">
) {
  const template = state.creationSelection?.template
  if (template?.mode !== "none" && (template?.html || template?.package))
    return "页面模板仅支持 HTML"
  if (
    state.selectedSkill?.source === "template" ||
    (state.brief?.status === "pending" && state.brief.templateSkill)
  )
    return "页面模板仅支持 HTML"
  if (state.selectedSkill) return "当前技能仅支持 HTML"
  if (state.codeContext?.length) return "关联代码仅支持 HTML"
  return null
}

export type DesignRunKind = "questions" | "agent" | "image" | "patch" | "canvas" | "answer"

export interface DesignReadOnlyAnnotations {
  comments?: Array<{
    id?: string
    text: string
    anchor?: unknown
    pageX?: number
    pageY?: number
  }>
  drawStrokes?: Array<{ id?: string; points: Array<{ x: number; y: number }>; anchor?: unknown }>
  drawNotes?: Array<{ id?: string; text: string; anchor?: unknown; pageX?: number; pageY?: number }>
  drawElementHints?: Array<{ strokeId: string; elements: string[] }>
}

export interface DesignReadOnlyTurn {
  runId: string
  prompt: string
  answer: string
  createdAt: number
  artifactRevision: number
  canvasRevision?: number
}

export interface DesignRunRequest {
  expectedWorkspaceRevision?: number
  requestId: string
  designSessionId: string
  kind: DesignRunKind
  intent?: DesignConversationIntent
  skillPersistence?: "session" | "one_shot"
  readOnlyAnnotations?: DesignReadOnlyAnnotations
  prompt: string
  canvasScenario?: CanvasScenario
  canvasPlanningProfile?: CanvasPlanningProfile
  canvasTarget?: CanvasRunTarget
  canvasImages?: CanvasImageInput[]
  canvasDocuments?: CanvasContextDocument[]
  /** Host snapshot of earlier preferences, reused with the original prompt on retry. */
  canvasPreferences?: string[]
  canvasReferences?: {
    documents?: Array<{ filename: string; text: string; truncated?: boolean }>
    image?: { base64: string; mimeType: "image/webp" }
    images?: Array<{ base64: string; mimeType: "image/webp" }>
  }
  modelId?: string
  /** Main-process Design attachment references. Renderer never sends image bytes for ordinary attachments. */
  attachmentImageIds?: string[]
  attachments?: FileAttachment[]
  /** The current turn intentionally sends document text without visual attachment bytes. */
  omitVisualAttachments?: boolean
  imageDataList?: Array<{ base64: string; mimeType: string }>
  cleanUserMsg?: string
  isIteration?: boolean
  pageAssetIds?: string[]
  pageAssetNotes?: Record<string, { role?: DesignPageAssetRole; note?: string }>
  imageData?: string
  mimeType?: string
  skill?: DesignSkillReference | null
  skillIdentity?: DesignSkillIdentity | null
  skillLoadState?: DesignSkillLoadState
  sourceArtifactPath?: string | null
  freshAgentThread?: boolean
  /** Set by the host when continuing from its durable, unfinished page. */
  resumeFromDraft?: boolean
  /** Continue without new requirements; a completed saved draft only needs validation. */
  resumeOnly?: boolean
  /** Unwrapped instruction, so repeated stops do not nest continuation prompts. */
  resumeInstruction?: string
  /** Original page requirements, retained even after a short follow-up such as “continue”. */
  resumeGoal?: string
  rollback?: Partial<TabState> | null
  currentHtml?: string
  patch?: DesignPatchRequest
  submittedUserMessage?: Message
  clearComposerOnStart?: boolean
  firstTurn?: boolean
  multiPageMode?: DesignMultiPageMode
  groupPackage?: {
    enabled: boolean
    requestedBy: "skill" | "explicit" | "auto"
    groupId?: string
    stage?: "stage-minus-one" | "stage-one" | "stage-two" | "commit"
    runId?: string
    candidatePages?: string[]
    selectedPages?: string[]
  }
  executionPlan?: DesignExecutionPlan
  /** Internal continuation metadata for a Design-scoped Goal turn. */
  goalTurn?: {
    goalId: string
    activeWindowId: string
    turn: number
    baselineArtifactRevision?: number
    baselineTweakRevision?: number
    baselineCanvasRevision?: number
    hiddenContinuation: boolean
  }
}

export function buildDesignDraftResumePrompt(
  instruction: string,
  draft: DesignDraftPreview,
  goal?: string
): string {
  const completed = draft.completedSections
  const pending = draft.sections.filter((section) => !completed.includes(section))
  return [
    "[接续未完成的设计]",
    "本次已提供停止前保存的当前页面草稿。请从该草稿继续完成，不要从原始模板或空白页面重新生成。",
    `已完成区块：${completed.join("、") || "暂无"}。`,
    `待完成区块：${pending.join("、") || "继续检查剩余内容和页面完整性"}。`,
    "保留已完成区块、页面结构、资源路径及用户的微调值；除本次明确要求修改的部分外，只补齐未完成内容。",
    "沿用原有 data-design-section 标识，完成对应区块后再移除 data-design-pending，整个页面完成后移除 data-design-build 并校验保存。",
    "先落实本次新增修改要求；与此前要求冲突时以本次要求为准。草稿完整且无需新增修改时，仅检查和保存。当前草稿优先于初始模板示例，不要重建页面。",
    "",
    ...(goal && goal !== instruction ? ["[原始生成要求]", goal, ""] : []),
    "[本次要求]",
    instruction
  ].join("\n")
}
export interface DesignRunEvent {
  type: string
  canvasSummary?: string
  canvasSections?: string[]
  canvasReferenceNotes?: string
  canvasViewPlan?: CanvasViewPlan
  canvasLayoutPlan?: CanvasLayoutPlan
  canvasOutcome?: CanvasRunProgress["outcome"]
  canvasLayoutDiagnostics?: CanvasLayoutDiagnostic[]
  canvasLayoutChecked?: boolean
  errorCode?: string
  preserveGate?: boolean
  preview?: DesignDraftPreview
  tweaks?: DesignTweaksState | null
  metrics?: DesignGenerationMetrics
  token?: string
  displayText?: boolean
  activity?: DesignModelActivity
  html?: string
  questions?: unknown[]
  validEmptyQuestionnaire?: boolean
  question?: unknown
  error?: string
  event?: unknown
  attempt?: number
  maxRetries?: number
  reason?: string
  delayMs?: number
  phase?: ModelRetryInfo["phase"]
  retryAt?: number
  deadlineAt?: number
  artifactPath?: string
  metadata?: DesignArtifactMetadata
  patchStatus?: DesignPatchStatus
  patchMetrics?: DesignPatchMetrics
  patchResult?: {
    patch: DesignAppliedPatch
    baseSourceHash: string
    baseTweakRevision: number
    tweakReads: Record<string, DesignTweakValue>
    tweakUpdates: Record<string, DesignTweakValue>
    externalFiles?: Record<string, string>
    assetBackedPreview?: boolean
    fullEdit?: boolean
  }
  answer?: string
  /** The patch executor returned a response without changing the artifact. */
  answerOnly?: boolean
  userInput?: UserInputRequest
}
export interface DesignSessionSettings {
  memoryEnabled: boolean
  outputStyle: AgentOutputStyle
}

export const DEFAULT_DESIGN_SESSION_SETTINGS: Readonly<DesignSessionSettings> = {
  memoryEnabled: false,
  outputStyle: "default"
}

export interface DesignCreationOptions {
  groupId?: string | null
  initialSettings?: Partial<DesignSessionSettings>
  telemetryContext?: {
    entrySurface?: string
    requirementId?: string
    requirementAttribution?: "local_requirement" | "requirement_space" | "independent"
  }
  /** Main-process-only import metadata. It is bounded again before emission. */
  telemetry?: {
    requestId?: string
    jobId?: string
    commandId?: string
    importSource?: string
    importMode?: "new_session" | "insert_existing"
  }
}

export function validateDesignSettingsPatch(settings: Partial<DesignSessionSettings>): void {
  if (
    !settings ||
    typeof settings !== "object" ||
    Array.isArray(settings) ||
    Object.entries(settings).some(([key, value]) =>
      key === "memoryEnabled"
        ? typeof value !== "boolean"
        : key !== "outputStyle" || !isAgentOutputStyle(value)
    )
  ) {
    throw new Error("无效的设计会话设置")
  }
}

export function initialDesignSettings(
  settings?: Partial<DesignSessionSettings>
): DesignSessionSettings {
  if (settings !== undefined) validateDesignSettingsPatch(settings)
  return { ...DEFAULT_DESIGN_SESSION_SETTINGS, ...settings }
}

/** Stable across object key order, omitted defaults and later changes to a live session. */
export function designCreationKey(
  options: DesignCreationOptions & {
    designSystemId?: string | null
    preferredModelId?: string | null
  }
): string {
  const { memoryEnabled, outputStyle } = initialDesignSettings(options.initialSettings)
  return JSON.stringify([
    options.groupId ?? null,
    memoryEnabled,
    outputStyle,
    options.designSystemId ?? null,
    options.preferredModelId ?? null
  ])
}

export interface DesignGroupDefaults {
  defaultDesignSystemId: string | null
  defaultWorkspaceParentPath: string | null
  defaultRequirementContext: { requirementId: string; title: string; summary?: string } | null
  defaultModelId: string | null
  defaultOutputMode: DesignOutputMode
}

export interface DesignGroupMeta extends DesignGroupDefaults {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  sortOrder: number
  pinned: boolean
}

export interface DesignGroupSummary extends DesignGroupMeta {
  childCount: number
  runningCount: number
  approvalCount: number
  unreadCount: number
  lastActivityAt: number
}

export interface DesignGroupsChanged {
  revision: number
  groups: DesignGroupSummary[]
}
export interface DesignGroupCreateRequest {
  title: string
  defaults?: Partial<DesignGroupDefaults>
}
export interface DesignGroupRenameRequest {
  id: string
  title: string
  expectedTitle?: string
}
export interface DesignGroupDefaultsRequest {
  id: string
  defaults: Partial<DesignGroupDefaults>
}
export interface DesignPinRequest {
  id: string
  pinned: boolean
}
/** A null reference appends to the current pinned or unpinned section. */
export interface DesignReorderRequest {
  id: string
  beforeId: string | null
}
export interface DesignGroupPromoteRequest extends DesignGroupCreateRequest {
  id: string
  requestId: string
  initialRoute?: {
    routePath: string
    sourceEntryPath?: string
    pageRole?: DesignPageRole
    revision?: number
  }
}
export interface DesignSessionGroupRequest {
  id: string
  groupId: string | null
  expectedGroupId?: string | null
}
export interface DesignGroupDeleteRequest {
  id: string
  requestId: string
  mode: "dissolve" | "delete-children"
  /** Restrict a retry to confirmed IDs that are still members. */
  retryIds?: string[]
}
export interface DesignGroupDeleteResult {
  deletedIds: string[]
  failures: Array<{ id: string; reason: string }>
  remainingIds: string[]
  groupDeleted: boolean
  busy?: boolean
}
export interface DesignGroupDeleteProgress {
  requestId: string
  groupId: string
  sessionId: string
  completed: number
  total: number
  error?: string
}

export interface DesignSessionExpandToGroupRequest {
  sessionId: string
  requestId: string
  groupTitle?: string
  initialRoutePath?: string
  pages: Array<{
    title: string
    routePath: string
    pageRole?: DesignPageRole
    prompt?: string
  }>
}

export interface DesignSessionExpandToGroupResult {
  group: DesignGroupMeta
  primaryRoute: DesignGroupRoute
  addedRoutes: DesignGroupRoute[]
}

export interface DesignGroupApi {
  listGroups(): Promise<DesignGroupsChanged>
  createGroup(request: DesignGroupCreateRequest): Promise<DesignGroupMeta>
  renameGroup(request: DesignGroupRenameRequest): Promise<DesignGroupMeta>
  setGroupDefaults(request: DesignGroupDefaultsRequest): Promise<DesignGroupMeta>
  setGroupPinned(request: DesignPinRequest): Promise<DesignGroupMeta>
  reorderGroup(request: DesignReorderRequest): Promise<DesignGroupMeta>
  promoteSessionToGroup(request: DesignGroupPromoteRequest): Promise<DesignGroupMeta>
  expandSessionToGroup: (
    request: DesignSessionExpandToGroupRequest
  ) => Promise<DesignSessionExpandToGroupResult>
  setSessionGroup(request: DesignSessionGroupRequest): Promise<SessionMeta>
  reorderSession(request: DesignReorderRequest): Promise<SessionMeta>
  setSessionPinned(request: DesignPinRequest): Promise<SessionMeta>
  removeGroup(request: DesignGroupDeleteRequest): Promise<DesignGroupDeleteResult>
  onGroupsChanged(listener: (change: DesignGroupsChanged) => void): () => void
  onGroupDeleteProgress(listener: (progress: DesignGroupDeleteProgress) => void): () => void
  listGroupRoutes(groupId: string): Promise<DesignGroupRoute[]>
  resolveGroupRoute(groupId: string, routePath: string): Promise<DesignGroupRoute | null>
  updateSessionRoute(request: {
    sessionId: string
    routePath: string
    pageRole?: DesignPageRole
    expectedRevision?: number
  }): Promise<DesignGroupRoute>
  exportGroupZip(request: {
    groupId: string
    destinationPath?: string
  }): Promise<DesignGroupExportResult>
  exportGroupFolder(request: {
    groupId: string
    destinationPath?: string
  }): Promise<DesignGroupExportResult>
  listGroupDeliverables(groupId: string): Promise<unknown[]>
  startGate(request: {
    sessionId: string
    stage: DesignGateStage
    runId: string
    payload: unknown
  }): Promise<DesignGateCheckpoint>
  getGateCheckpoint(sessionId: string, stage: DesignGateStage): Promise<DesignGateCheckpoint | null>
  submitGateAnswer(answer: Omit<DesignGateAnswer, "windowId">): Promise<DesignGateCheckpoint>
  cancelGate(request: { sessionId: string; stage: DesignGateStage }): Promise<DesignGateCheckpoint>
  getGroupFlowMap: (groupId: string) => Promise<import("./design-group-flow").DesignGroupFlowMap>
}

export interface DesignSessionSettingsPatch {
  id: string
  expectedRevision: number
  patch: Partial<DesignSessionSettings>
}

export interface DesignSessionSnapshot {
  id: string
  seq: number
  meta: SessionMeta
  state: TabState
  workspacePath: string | null
  activeRunId: string | null
  lastSeenSeq: number
  settings?: DesignSessionSettings
  settingsRevision?: number
  workspaceRevision?: number
  workspacePolicyVersion?: number
  route?: DesignGroupRoute
  goal?: DesignGoalProjection | null
}
export interface DesignSessionChange {
  id: string
  seq: number
  meta: SessionMeta
  snapshot?: DesignSessionSnapshot
  deleted?: boolean
  uiPatch?: DesignUiPatch
  baseSeq?: number
  /** Merge meta (and lastSeenSeq if present) only onto a snapshot matching baseSeq. */
  metadataOnly?: boolean
  lastSeenSeq?: number
  draftHtmlOmitted?: boolean
  goal?: DesignGoalProjection | null
}
export interface DesignSessionSeed {
  id: string
  meta: SessionMeta
  state: TabState
  workspacePath: string | null
  workspacePolicyVersion?: number
}
export type DesignRequirementWorkspace =
  | { source: "local"; requirementId: string; workspacePath: string }
  | { source: "space"; requirementId: string; title: string; workspacePath?: string }
  | { source: "remote"; linkedRequirementIds: string[] }
  | { source: "last-work-dir" }

export type DesignSessionCreateRequest = DesignCreationOptions &
  Omit<DesignSessionSeed, "workspacePath" | "workspacePolicyVersion"> &
  (
    | { workspaceParentPath?: string; requirementWorkspace?: never }
    | { requirementWorkspace: DesignRequirementWorkspace; workspaceParentPath?: never }
  )

export interface DesignRequirementWorkspaceRequest {
  id: string
  requirementWorkspace: DesignRequirementWorkspace
  expectedWorkspaceRevision: number
  confirmation?: { destination: string; seq: number }
}

export type DesignRequirementWorkspaceResult =
  | { status: "ready" | "running" | "unconfigured"; snapshot: DesignSessionSnapshot }
  | { status: "confirmation-required"; destination: string; seq: number }

export interface DesignWorkspaceGuard {
  sessionId: string
  expectedWorkspaceRevision: number
}

export interface DesignSessionRenameRequest {
  id: string
  title: string
  expectedTitle?: string
}

export interface DesignCommitReview {
  reviewId: string
  committed?: boolean
  requestId?: string
  workspacePath: string
  worktreePath: string
  bindingVersion: string
  files: string[]
  message: string
  repositories: Array<{ path: string; displayPath: string; gitRoot: string }>
}

export interface DesignApprovalCommand {
  id: string
  runId: string
  requestId: string
  toolCallId: string
  decision: import("../renderer/src/components/design/types").DesignApprovalDecision | "error"
  receiptId?: string
}

/** Older session-only clients can omit group support. The desktop bridge requires both APIs. */
export interface DesignSessionApi extends Partial<DesignGroupApi> {
  exportSession?: (id: string) => Promise<DesignSessionExportResult>
  goalControl?: (sessionId: string, message: string, options?: { modelId?: string }) => Promise<import("./design-goal").DesignGoalControlResult>
  getGoalState?: (sessionId: string) => Promise<DesignGoalProjection>
  getGoalEvents?: (sessionId: string, limit?: number) => Promise<DesignGoalEvent[]>
  openCommitReview?: (request: {
    id: string
    source: "artifact" | "approval"
    requestId?: string
    expectedArtifactRevision?: number
  }) => Promise<DesignCommitReview>
  decideApproval?: (request: DesignApprovalCommand) => Promise<{ accepted: boolean }>

  patchSettings?: (request: DesignSessionSettingsPatch) => Promise<DesignSessionSnapshot>
  getSystemPromptPreview?: (
    id: string
  ) => Promise<{ prompt: string | null; updatedAt: number | null }>
  getSystemConstraints?: (id: string) => Promise<{ rules: Array<{ label: string; text: string }> }>

  rename?: (request: DesignSessionRenameRequest) => Promise<DesignSessionSnapshot>
  setOutputMode?: (id: string, mode: DesignOutputMode) => Promise<DesignSessionSnapshot>
  saveBriefAnswer?: (answer: DesignBriefAnswer) => Promise<DesignSessionSnapshot>
  confirmBrief?: (confirmation: DesignBriefConfirmation) => Promise<DesignSessionSnapshot>
  patchUi?: (id: string, patch: DesignUiPatch) => Promise<DesignSessionChange>
  inspectEditable?: (id: string) => Promise<DesignEditableDocument>
  edit?: (id: string, command: DesignEditCommand) => Promise<DesignSessionSnapshot>
  patchHistory?: (
    id: string,
    operation: "undo" | "redo",
    revision: number
  ) => Promise<DesignSessionSnapshot>
  tweak?: (id: string, command: DesignTweakCommand) => Promise<DesignSessionSnapshot>
  previewVisible?: (id: string, runId: string, revision: number) => Promise<void>
  migrate: (seeds: DesignSessionSeed[]) => Promise<SessionMeta[]>
  list: () => Promise<SessionMeta[]>
  create: (seed: DesignSessionCreateRequest) => Promise<DesignSessionSnapshot>
  open: (id: string, options?: { preserveWorkspace: true }) => Promise<DesignSessionSnapshot>
  close: (id: string) => Promise<void>
  patch: (
    id: string,
    patch: Partial<TabState>,
    meta?: Partial<SessionMeta>
  ) => Promise<DesignSessionSnapshot>
  start: (request: DesignRunRequest) => Promise<DesignSessionSnapshot>
  stop: (id: string) => Promise<DesignSessionSnapshot>
  retry: (
    id: string,
    requestId: string,
    expectedWorkspaceRevision?: number
  ) => Promise<DesignSessionSnapshot>
  setWorkspace: (
    id: string,
    workspaceParentPath: string,
    expectedWorkspaceRevision: number
  ) => Promise<DesignSessionSnapshot>
  useRequirementWorkspace?: (
    request: DesignRequirementWorkspaceRequest
  ) => Promise<DesignRequirementWorkspaceResult>
  delete: (id: string) => Promise<void>
  markRead: (id: string, seq: number) => Promise<void>
  onChange: (listener: (change: DesignSessionChange) => void) => () => void
  onCanvasPreviewMode?: (listener: (event: { sessionId: string; mode: "preview" | "editor" }) => void) => () => void
}
export const DESIGN_UI_FIELDS = [
  "canvasViewport",
  "inputValue",
  "zoom",
  "tweaksOn",
  "activeMode",
  "rightTab",
  "activeVariationId",
  "comments",
  "draftComment",
  "activeCommentId",
  "drawStrokes",
  "drawElementHints",
  "drawNotes",
  "draftDrawNote",
  "drawToolMode",
  "iframeScrollX",
  "iframeScrollY",
  "iframeContentWidth",
  "iframeContentHeight",
  "editModeAvailable",
  "selectedElement",
  "selectedModelId",
  "selectedSkill",
  "selectedDesignSystemId",
  "attachedImage",
  "attachedPageAssets",
  "attachedCanvasImages",
  "attachedFiles",
  "codeContext",
  "designLink",
  "answers",
  "variationPanelPosition"
] as const satisfies readonly (keyof TabState)[]

const DESIGN_HTML_PROGRESS_TEXT = "正在生成 HTML 设计稿..."
const DESIGN_HTML_PROGRESS_PATTERN =
  /```html|<!doctype|<html[\s>]|<head[\s>]|<body[\s>]|<style[\s>]|<script[\s>]/i
const DESIGN_TOOL_MARKUP_PROGRESS_PATTERN =
  /(?:[<＜]\s*[|｜]?DSML[|｜]?\s*[>＞]|tool Calls|invoke name=|parameter name=|<\/\s*[|｜]?DSML[|｜]?\s*>)/i
const DESIGN_TOOL_PROGRESS_LINE_PATTERN = /^\s*(?:读取文件|写入文件|修改文件|编辑文件):/i
const THINK_OPEN_PATTERN = /<think\b[^>]*>/i
const THINK_CLOSE_PATTERN = /<\/think>/i
const THINK_PARTIAL_OPEN_PATTERN = /<(?:t|th|thi|thin|think(?:\b[^>]*)?)?$/i
const THINK_PARTIAL_CLOSE_PATTERN = /<(?:\/(?:t|th|thi|thin|think)?)?$/i
const DIRECT_DESIGN_REQUEST_PATTERN =
  /\b(skip questions|no questions|just build|build directly|directly generate)\b|(?:直接|马上|立刻)(?:生成|开始|做|出图|出页面)|(?:不要|不用|无需|别)(?:问|提问|问题|澄清|确认)|跳过(?:问题|问答|提问|澄清)/i

export function shouldSkipDesignQuestions(prompt: string): boolean {
  return DIRECT_DESIGN_REQUEST_PATTERN.test(prompt)
}

export function normalizeDesignSkillReference(
  raw: unknown,
  draft?: DesignSkillReference | null
): DesignSkillReference | null {
  if (!raw || typeof raw !== "object") return null
  const skill = raw as Partial<DesignSkillReference>
  const name = typeof skill.name === "string" ? skill.name.trim() : ""
  const path = typeof skill.path === "string" ? skill.path.trim() : ""
  if (!name || !path) return null
  const source =
    skill.source ??
    (typeof draft?.path === "string" && draft.path.trim() === path ? draft.source : undefined)
  // Renderer catalog entries may carry host-validated capabilities for local gating.
  // Main-process request handling always re-reads SKILL.md and overwrites this value.
  let normalizedCapabilities: DesignSkillCapabilities | undefined
  try {
    normalizedCapabilities = skill.capabilities
      ? validateDesignSkillCapabilities(skill.capabilities)
      : undefined
  } catch {
    normalizedCapabilities = undefined
  }
  return source === "template"
    ? {
        name,
        path,
        source,
        ...(normalizedCapabilities ? { capabilities: normalizedCapabilities } : {})
      }
    : { name, path, ...(normalizedCapabilities ? { capabilities: normalizedCapabilities } : {}) }
}

export function shouldUseReadOnlyAnswer(
  prompt: string,
  state: Pick<TabState, "html" | "draftPreview" | "canvas" | "brief"> | undefined
): boolean {
  if (!state || state.brief?.status === "pending") return false
  if (!state.html?.trim() && !state.draftPreview?.html?.trim() && !(state.canvas && state.canvas.revision > 0)) return false
  return classifyDesignConversationIntent(prompt) === "read_only"
}

export function firstDesignRunKind(
  mode: DesignOutputMode,
  prompt: string,
  options: {
    image?: boolean
    skill?: DesignSkillReference | null
    hasExistingDesign?: boolean
    briefPending?: boolean
    executionPlan?: DesignExecutionPlan
  } = {}
): "questions" | "canvas" | "image" | "agent" {
  const { image, skill, executionPlan } = options
  if (
    options.briefPending ||
    (!options.hasExistingDesign && classifyDesignConversationIntent(prompt) === "read_only")
  )
    return "questions"
  if (
    (skill?.capabilities?.artifactMode === "group-package" || executionPlan?.stageMinusOneOwner === "host") &&
    executionPlan?.stageMinusOneAnswered !== true
  ) return "questions"
  if (skill && skill.source !== "template") return "agent"
  if ((!skill || skill.source === "template") && !shouldSkipDesignQuestions(prompt))
    return "questions"
  if (mode === "vector") return "canvas"
  return image && !skill ? "image" : "agent"
}

const MULTI_VARIATION_INSTRUCTION =
  "Generate 2 distinct variations (A / B) within one HTML file for exploration. " +
  "Variation A should be conventional and safe; Variation B should be more distinctive. " +
  'Use direct body children with id="variation-a" and id="variation-b" plus concise Chinese data-label values. ' +
  "All data-design-section IDs must be globally unique: prefix Variation A sections with a- and Variation B sections with b-."

const CANONICAL_ARTIFACT_INSTRUCTION =
  'Generate exactly ONE canonical design artifact. Do NOT generate A/B variations, do NOT create elements with id="variation-a" or id="variation-b", and do NOT present alternative versions.'

export function buildNewDesignPrompt(
  basePrompt: string,
  options: {
    designSystemId?: string | null
    singleVariant?: boolean
    forceVariations?: boolean
  } = {}
): string {
  const instruction =
    options.singleVariant || options.designSystemId
      ? CANONICAL_ARTIFACT_INSTRUCTION + " " + SINGLE_DESIGN_VARIANT_PROMPT
      : MULTI_VARIATION_INSTRUCTION
  return `${basePrompt}\n\n---\n${instruction}\n\n始终使用中文回答。`
}

export function clampDesignProgressText(content: string): string {
  return content
}

const CANVAS_TOOL_TAG =
  /<(\/?)(?:[|｜]dsml[|｜][ \t]{0,8})?(tool_calls|tool_call|invoke|parameter|function)(?=[\s>=])/i
const CANVAS_TOOL_TAG_PREFIXES = ["<", "</", "<|dsml|", "</|dsml|"].flatMap((prefix) =>
  ["tool_calls", "tool_call", "invoke", "parameter", "function"].map((tag) => prefix + tag)
)

function createCanvasToolMarkupFilter(): (token: string) => string {
  let pendingTag = ""
  let insideTag = false
  let toolBlock: string | undefined

  return (token) => {
    let input = pendingTag + token
    let visible = ""
    pendingTag = ""
    while (input) {
      if (insideTag) {
        const end = input.indexOf(">")
        if (end < 0) break
        insideTag = false
        input = input.slice(end + 1)
      }
      const tag = CANVAS_TOOL_TAG.exec(input)
      if (!tag) {
        const lastOpen = input.lastIndexOf("<")
        if (lastOpen >= 0 && input.length - lastOpen <= 32) {
          const tail = input.slice(lastOpen)
          const prefix = tail
            .toLowerCase()
            .replace(/｜/g, "|")
            .replace(/(\|dsml\|)[ \t]{0,8}/, "$1")
          if (CANVAS_TOOL_TAG_PREFIXES.some((candidate) => candidate.startsWith(prefix))) {
            pendingTag = tail
            input = input.slice(0, lastOpen)
          }
        }
        if (!toolBlock) visible += input
        break
      }
      if (!toolBlock) visible += input.slice(0, tag.index)
      const name = tag[2].toLowerCase()
      if (!tag[1]) toolBlock ??= name
      else if (toolBlock === name) toolBlock = undefined
      insideTag = true
      input = input.slice(tag.index + tag[0].length)
    }
    return visible
  }
}

export function createDesignProgressNormalizer(
  options: {
    includeCode?: boolean
    filterToolMarkup?: boolean
    onReasoning?: (text: string) => void
  } = {}
): (token: string) => string {
  let insideThinkBlock = false
  let insideHtmlArtifact = false
  let htmlProgressEmitted = false
  let pendingThinkTagFragment = ""
  const filterToolMarkup = options.filterToolMarkup ? createCanvasToolMarkupFilter() : undefined

  return (token: string): string => {
    if (!token || insideHtmlArtifact) return ""
    if (filterToolMarkup) {
      token = filterToolMarkup(token)
      if (!token) return ""
    }

    let visible = ""
    let remaining = `${pendingThinkTagFragment}${token}`
    pendingThinkTagFragment = ""

    while (remaining) {
      if (insideThinkBlock) {
        const close = remaining.match(THINK_CLOSE_PATTERN)
        if (!close || close.index === undefined) {
          const partialClose = remaining.match(THINK_PARTIAL_CLOSE_PATTERN)
          if (partialClose?.index !== undefined) {
            pendingThinkTagFragment = partialClose[0]
          }
          options.onReasoning?.(remaining.slice(0, partialClose?.index ?? remaining.length))
          return visible
        }
        options.onReasoning?.(remaining.slice(0, close.index))
        remaining = remaining.slice(close.index + close[0].length)
        insideThinkBlock = false
        continue
      }

      const open = remaining.match(THINK_OPEN_PATTERN)
      if (!open || open.index === undefined) {
        const partialOpen = remaining.match(THINK_PARTIAL_OPEN_PATTERN)
        if (partialOpen?.index !== undefined) {
          visible += remaining.slice(0, partialOpen.index)
          pendingThinkTagFragment = filterToolMarkup ? partialOpen[0].slice(0, 128) : partialOpen[0]
          break
        }
        visible += remaining
        break
      }

      visible += remaining.slice(0, open.index)
      remaining = remaining.slice(open.index + open[0].length)

      const close = remaining.match(THINK_CLOSE_PATTERN)
      if (!close || close.index === undefined) {
        const partialClose = remaining.match(THINK_PARTIAL_CLOSE_PATTERN)
        pendingThinkTagFragment = partialClose?.[0] ?? ""
        options.onReasoning?.(remaining.slice(0, partialClose?.index ?? remaining.length))
        insideThinkBlock = true
        break
      }
      options.onReasoning?.(remaining.slice(0, close.index))
      remaining = remaining.slice(close.index + close[0].length)
    }

    visible = visible.replace(THINK_CLOSE_PATTERN, "")
    if (DESIGN_TOOL_MARKUP_PROGRESS_PATTERN.test(visible)) return ""
    if (DESIGN_TOOL_PROGRESS_LINE_PATTERN.test(visible) || /^OK$/i.test(visible.trim())) return ""
    if (options.includeCode) return visible
    if (!visible.trim()) return ""

    if (DESIGN_HTML_PROGRESS_PATTERN.test(visible)) {
      insideHtmlArtifact = true
      if (htmlProgressEmitted) return ""
      htmlProgressEmitted = true
      return DESIGN_HTML_PROGRESS_TEXT
    }

    return visible
  }
}

export function normalizeQuestionDef(raw: unknown): QuestionDef | null {
  if (!raw || typeof raw !== "object") return null
  const item = raw as Record<string, unknown>
  const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : ""
  if (!id) return null
  const rawType = typeof item.type === "string" ? item.type.trim().toLowerCase() : "text"
  let type: QuestionDef["type"]
  switch (rawType) {
    case "radio":
    case "select":
    case "checkbox":
    case "chips":
      type = "chips"
      break
    case "direction-cards":
      type = "direction-cards"
      break
    case "textarea":
      type = "textarea"
      break
    default:
      type = "text"
  }
  const savedLabels =
    item.optionLabels && typeof item.optionLabels === "object"
      ? (item.optionLabels as Record<string, unknown>)
      : {}
  const readOptions = (rawOptions: unknown): Array<{ value: string; label: string }> => {
    const unique = new Map<string, string>()
    for (const option of Array.isArray(rawOptions) ? rawOptions : []) {
      let value = "",
        label = ""
      if (typeof option === "string") {
        value = option.trim()
        const savedLabel = savedLabels[value]
        label = typeof savedLabel === "string" ? savedLabel.trim() : value
      } else if (option && typeof option === "object") {
        const obj = option as Record<string, unknown>
        label = typeof obj.label === "string" ? obj.label.trim() : ""
        value = (typeof obj.value === "string" ? obj.value.trim() : "") || label
      }
      if (value && !unique.has(value)) unique.set(value, label || value)
    }
    return [...unique].map(([value, label]) => ({ value, label }))
  }
  let options = readOptions(item.options)
  if (!options.length) options = readOptions(item.choices)
  // A choice question without choices must still be answerable, including when required.
  if ((type === "chips" || type === "direction-cards") && !options.length) type = "text"
  const optionLabels = Object.fromEntries(options.map((option) => [option.value, option.label]))
  return {
    id,
    type,
    label: typeof item.label === "string" ? item.label : id,
    hint:
      typeof item.hint === "string"
        ? item.hint
        : typeof item.help === "string"
          ? item.help
          : undefined,
    options: options.map((option) => option.value),
    optionLabels,
    cards: Array.isArray(item.cards) ? (item.cards as QuestionDef["cards"]) : undefined,
    multi: type === "chips" && (item.multi === true || rawType === "checkbox"),
    required: item.required === true,
    maxSelections: typeof item.maxSelections === "number" ? item.maxSelections : undefined,
    placeholder: typeof item.placeholder === "string" ? item.placeholder : undefined
  }
}

export function asDesignApprovalRequest(request: unknown): DesignApprovalRequest {
  if (!request || typeof request !== "object") return {}
  const req = request as Record<string, unknown>
  return {
    ...req,
    _orchestratorRequestId: typeof req.id === "string" ? req.id : undefined,
    _retryReason: typeof req.retry_reason === "string" ? req.retry_reason : undefined,
    _approvalTypes: Array.isArray(req.allowed_approval_types)
      ? (req.allowed_approval_types as DesignApprovalDecision[])
      : undefined
  } as DesignApprovalRequest
}

export function asDesignExecutionEvent(event: unknown): DesignExecutionEvent | null {
  if (!event || typeof event !== "object") return null
  const raw = event as Partial<DesignExecutionEvent>
  if (
    raw.kind !== "tool_call" &&
    raw.kind !== "tool_result" &&
    raw.kind !== "used_skill" &&
    raw.kind !== "assistant_text" &&
    raw.kind !== "validation"
  )
    return null
  return {
    kind: raw.kind,
    id: typeof raw.id === "string" ? raw.id : undefined,
    toolCallId: typeof raw.toolCallId === "string" ? raw.toolCallId : undefined,
    name: typeof raw.name === "string" ? raw.name : undefined,
    args:
      raw.args && typeof raw.args === "object" && !Array.isArray(raw.args) ? raw.args : undefined,
    content: typeof raw.content === "string" ? raw.content : undefined,
    isError: raw.isError === true,
    status:
      raw.status === "success" || raw.status === "error" || raw.status === "running"
        ? raw.status
        : raw.kind === "tool_result"
          ? raw.isError
            ? "error"
            : "success"
          : "running",
    skillState:
      raw.skillState === "selected" || raw.skillState === "validated" || raw.skillState === "loaded" || raw.skillState === "used" || raw.skillState === "error"
        ? raw.skillState
        : undefined,
    timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now()
  }
}

export function asDesignModelRetryState(event: unknown): DesignModelRetryState | null {
  if (!event || typeof event !== "object") return null
  const raw = event as Partial<DesignModelRetryState>
  if (typeof raw.attempt !== "number" || typeof raw.maxRetries !== "number") return null
  return {
    attempt: raw.attempt,
    maxRetries: raw.maxRetries,
    reason: typeof raw.reason === "string" ? raw.reason : "模型暂时不可用",
    delayMs: typeof raw.delayMs === "number" ? raw.delayMs : 0,
    ...(raw.phase === "waiting" || raw.phase === "requesting" ? { phase: raw.phase } : {}),
    ...(typeof raw.retryAt === "number" && { retryAt: raw.retryAt }),
    ...(typeof raw.deadlineAt === "number" && { deadlineAt: raw.deadlineAt })
  }
}

export function patchLastAssistantMessage(messages: Message[], patch: Partial<Message>): Message[] {
  const next = [...messages]
  const last = next.length - 1
  if (next[last]?.role !== "assistant") return messages
  next[last] = { ...next[last], ...patch }
  return next
}

export function appendDesignExecutionEvent(
  events: DesignExecutionEvent[],
  event: DesignExecutionEvent
): DesignExecutionEvent[] {
  if (event.kind === "assistant_text") {
    if (!event.content?.trim()) return events
    const content = clampDesignProgressText(event.content)
    const eventId = event.id
    if (eventId && eventId !== "assistant-progress") {
      const index = events.findIndex(
        (item) => item.kind === "assistant_text" && item.id === eventId
      )
      if (index >= 0) {
        const next = [...events]
        const current = next[index]
        next[index] = {
          ...current,
          ...event,
          content: clampDesignProgressText(
            eventId === "assistant-progress" ? `${current.content ?? ""}${content}` : content
          ),
          timestamp: current.timestamp
        }
        return next
      }
    }
    const last = events[events.length - 1]
    if (last?.kind === "assistant_text" && (!eventId || last.id === eventId)) {
      const next = [...events]
      next[next.length - 1] = {
        ...last,
        content: clampDesignProgressText(`${last.content ?? ""}${content}`),
        timestamp: event.timestamp
      }
      return next
    }
    return [...events, { ...event, content }]
  }

  if (event.kind === "used_skill") {
    if (!event.name) {
      return events
    }
    const index = events.findIndex((item) => item.kind === "used_skill" && item.name === event.name)
    if (index < 0) return [...events, event]
    const next = [...events]
    const current = next[index]
    const shouldKeepCompletedStatus =
      (current.status === "success" || current.status === "error") && event.status === "running"
    next[index] = {
      ...current,
      ...event,
      status: shouldKeepCompletedStatus ? current.status : event.status,
      isError: shouldKeepCompletedStatus ? current.isError : event.isError
    }
    return next
  }

  if (event.kind === "tool_call") {
    const toolCallId = event.toolCallId || event.id
    const index = toolCallId
      ? events.findIndex(
          (item) => item.kind === "tool_call" && (item.toolCallId || item.id) === toolCallId
        )
      : -1
    if (index >= 0) {
      const next = [...events]
      const current = next[index]
      next[index] = {
        ...current,
        ...event,
        args: event.args && Object.keys(event.args).length > 0 ? event.args : current.args,
        name: event.name || current.name,
        timestamp: current.timestamp
      }
      return next
    }
    return [...events, event]
  }

  if (event.kind === "validation") {
    const index = events.findLastIndex((item) => item.kind === "validation")
    if (index >= 0) {
      const next = [...events]
      next[index] = { ...next[index], ...event }
      return next
    }
    return [...events, event]
  }

  const resultKey = event.id || event.toolCallId
  if (
    resultKey &&
    events.some((item) => item.kind === "tool_result" && (item.id || item.toolCallId) === resultKey)
  ) {
    return events
  }
  const next = events.map((item) => {
    if (item.kind !== "tool_call") return item
    if (!event.toolCallId || (item.toolCallId || item.id) !== event.toolCallId) return item
    return { ...item, status: event.status, isError: event.isError }
  })
  return [...next, event]
}

export function makeDesignAgentThreadId(designSessionId: string | null, tabId: string): string {
  const safeSessionId =
    String(designSessionId || "session")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .replace(/^_+|_+$/g, "") || "session"
  const safeTabId =
    String(tabId || "tab")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .replace(/^_+|_+$/g, "") || "tab"
  return `design_${safeSessionId}_${safeTabId}`.slice(0, 120)
}

export function createDesignState(): TabState {
  return {
    messages: [],
    html: "",
    multiPageMode: "auto",
    draftPreview: null,
    tweaks: null,
    generationMetrics: {},
    liveOutput: null,
    sourceInfo: null,
    generationState: "idle",
    questions: [],
    answers: {},
    originalPrompt: "",
    rightTab: "design",
    variations: [],
    activeVariationId: null,
    tweaksOn: false,
    activeMode: null,
    zoom: 100,
    inputValue: "",
    comments: [],
    annotationHistory: [],
    draftComment: null,
    activeCommentId: null,
    drawStrokes: [],
    drawElementHints: [],
    drawNotes: [],
    draftDrawNote: null,
    drawToolMode: "draw",
    iframeScrollX: 0,
    iframeScrollY: 0,
    iframeContentWidth: 0,
    iframeContentHeight: 0,
    editModeAvailable: false,
    selectedElement: null,
    attachedImage: null,
    attachedPageAssets: [],
    attachedCanvasImages: [],
    selectedModelId: null,
    reloadKey: 0,
    selectedSkill: null,
    selectedDesignSystemId: null,
    singleVariant: false,
    codeContext: null,
    designLink: null,
    attachedFiles: null,
    retryPrompt: null,
    retryIsIteration: false,
    retryCleanMsg: null,
    retrySkill: null,
    artifactPath: null,
    artifactMetadata: null,
    variationPanelPosition: null,
    apiHistory: [],
    pendingApproval: null,
    pendingUserInput: null,
    pendingUserInputs: [],
    readOnlyTurns: []
  }
}
