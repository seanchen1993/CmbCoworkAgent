import type { DesignRequirementOrigin } from "../../../../shared/requirement-design-source"
import type {
  CanvasImageRef,
  CanvasRunProgress,
  CanvasSessionMeta,
  CanvasViewportState
} from "../../../../shared/design-canvas"
import type { DesignBrief, DesignOutputMode } from "../../../../shared/managed-design-session"
import type { CanvasPlanningProfile } from "../../../../shared/design-canvas-plan"
import type { DesignPageAssetRef } from "../../../../shared/design-assets"
import type { FileAttachment as BaseFileAttachment, UserInputRequest } from "@/types"
import type { DesignTemplateReference } from "../../../../shared/design-template"
import type {
  DesignDraftPreview,
  DesignGenerationMetrics
} from "../../../../shared/design-progressive"
import type { DesignLiveOutput } from "../../../../shared/design-live-output"
import type { DesignTweaksState } from "../../../../shared/design-tweaks"
import type {
  DesignAppliedPatch,
  DesignPatchMetrics,
  DesignPatchStatus
} from "../../../../shared/design-patch"
import type { DesignArtifactPackageRef } from "../../../../shared/design-package"
import type { ModelInputModality } from "../../../../shared/model-catalog"
import type { ModelRetryInfo } from "../../../../shared/model-retry-settings"
import type { DesignSkillCapabilities } from "../../../../shared/design-skill-capabilities"
import type { DesignSkillLoadState } from "../../../../shared/managed-design-session"
import type { DesignReadOnlyTurn } from "../../../../shared/managed-design-session"

export type FileAttachment = BaseFileAttachment & {
  /** A captured page kept as a per-message reference, rather than a generated design. */
  sourceUrl?: string
}

export interface ChatTab {
  id: string
  label: string
}

export const SINGLE_DESIGN_TAB_ID = "design-main"
export const SINGLE_DESIGN_TAB_LABEL = "Design"

export interface MessageAttachment {
  filename: string
  kind: "code" | "doc" | "image" | "link"
  meta?: string
}

export interface DesignQuestionRound {
  id: string
  questions: QuestionDef[]
  answers: Record<string, AnswerValue>
  skipped: boolean
}

export interface Message {
  id?: string
  role: "user" | "assistant" | "questions-prompt"
  content: string
  reasoning?: string
  tags?: string[]
  skillName?: string
  attachments?: MessageAttachment[]
  isStreaming?: boolean
  isIteration?: boolean
  imageUrl?: string
  imageUrls?: string[]
  /** IDs are resolved through the owning Design session when the message is rendered. */
  imageAttachmentIds?: string[]
  executionEvents?: DesignExecutionEvent[]
  errorCode?: string
  modelRetry?: DesignModelRetryState | null
  questionRound?: DesignQuestionRound
}

export interface QuestionDef {
  id: string
  type: "text" | "textarea" | "chips" | "direction-cards"
  label: string
  hint?: string
  options?: string[]
  optionLabels?: Record<string, string>
  cards?: DirectionCard[]
  multi?: boolean
  required?: boolean
  maxSelections?: number
  placeholder?: string
}

export type RightPanelTab = "design" | "questions"
export type GenerationState =
  | "idle"
  | "asking"
  | "questions_ready"
  | "generating"
  | "done"
  | "error"
  | "cancelled"
  | "interrupted"
export type DesignSessionKind = "prompt" | "import_url" | "import_html" | "prototype_zip" | "canvas"
export type AnswerValue = string | string[]

/** Structured selection values emitted by the standalone design creation page. */
export interface DesignCreationSelection {
  method: DesignSessionKind
  outputMode?: DesignOutputMode
  workspacePath: string | null
  template: {
    mode: "select" | "upload" | "none"
    name: string | null
    html: string | null
    path: string | null
    package?: DesignTemplateReference
    builtinPath?: string
    designSystemKey?: string | null
  }
  requirement: {
    mode: "select" | "upload" | "none"
    namespaceId: string | null
    pathName: string | null
    requirement: { code: string; title: string; summary?: string } | null
    implementationDetails: Array<{ title: string; code: string }>
    path: string | null
    attachment?: FileAttachment | null
  }
  designSystemId: string | null
}

/** Payload passed from the standalone design creation page to the editor. */
export interface DesignCreationRequest {
  kind: DesignSessionKind
  workspacePath: string | null
  title: string
  templateMode?: "select" | "upload" | "none"
  template?: string
  templateUploadPath?: string
  requirementMode?: "select" | "upload" | "none"
  requirementId?: string
  requirementModuleId?: string
  requirementUploadPath?: string
  prompt: string
  url?: string
  designSystemId?: string | null
}

export interface VariationItem {
  id: string
  label: string
  html: string
}

export interface DesignElementAnchor {
  nodeId?: string
  sectionId?: string
  artifactRevision?: number
  selector: string
  tagName: string
  label?: string
  role?: string
  text?: string
  screenLabel?: string
  offsetXRatio: number
  offsetYRatio: number
}

export interface AnchoredDrawPoint {
  xRatio: number
  yRatio: number
}

export interface CommentItem {
  pageAssets?: DesignPageAssetRef[]
  id: string
  pageX: number
  pageY: number
  text: string
  elementDesc: string
  anchor?: DesignElementAnchor
  createdAt: number
}

export interface DrawPoint {
  x: number
  y: number
}

export interface DrawStroke {
  id: string
  points: DrawPoint[]
  anchor?: DesignElementAnchor
  anchoredPoints?: AnchoredDrawPoint[]
  color: string
  width: number
  createdAt: number
}

export interface DrawElementHint {
  strokeId: string
  elements: string[]
}

/** Annotations belong to the version they reviewed, never to the updated canvas. */
export interface DesignAnnotationHistoryEntry {
  id: string
  createdAt: number
  revision: number
  variationId: string | null
  instruction: string
  comments: CommentItem[]
  drawStrokes: DrawStroke[]
  drawElementHints: DrawElementHint[]
  drawNotes: DrawNote[]
}

export type DrawToolMode = "draw" | "note"

export interface DrawNote {
  id: string
  pageX: number
  pageY: number
  anchor?: DesignElementAnchor
  text: string
  elements: string[]
  createdAt: number
  /** Stroke this note explains, when the note landed on/near one. Undefined = standalone note. */
  strokeId?: string
}

export interface DraftDrawNote {
  pageX: number
  pageY: number
  anchor?: DesignElementAnchor
  elements: string[]
  strokeId?: string
}

export interface ElementStyles {
  backgroundColor?: string
  backgroundImage?: string
  backgroundClip?: string
  borderColor?: string
  borderImage?: string
  borderImageSource?: string
  webkitBackgroundClip?: string
  webkitTextFillColor?: string
  fontFamily: string
  fontSize: number
  fontWeight: string
  color: string
  textAlign: string
  lineHeight: number
  letterSpacing: number
  width: number
  height: number
  opacity: number
  paddingTop: number
  paddingRight: number
  paddingBottom: number
  paddingLeft: number
  marginTop: number
  marginRight: number
  marginBottom: number
  marginLeft: number
  borderWidth: number
  borderRadius: number
}

export interface ModelOption {
  id: string
  name: string
  model: string
  available?: boolean
  selectable?: boolean
  inputModalities?: ModelInputModality[]
}

export interface SkillInfo {
  designSystemKey?: string | null
  name: string
  description: string
  path: string
  content?: string
  source?: "skill" | "template"
  mode?: string
  platform?: string | null
  scenario?: string
  capabilities?: DesignSkillCapabilities
}

export interface DesignSkillReference {
  name: string
  path: string
  source?: "skill" | "template"
  capabilities?: DesignSkillCapabilities
}

export interface FloatingPanelPosition {
  x: number
  y: number
}

export interface DesignSourceInfo {
  kind: "import_url" | "import_html" | "prototype_zip"
  label: string
  detail?: string
}

export interface DesignContextSyncResult {
  attachmentsDir?: string
  attachmentFiles?: Array<{ sourcePath: string; targetPath: string; filename: string }>
  codeDir?: string
  codeFiles?: Array<{ sourcePath: string; targetPath: string; filename: string }>
}

export type { DesignSystemInfo } from "../../../../shared/design-system"

export interface DirectionCard {
  id: string
  label: string
  mood: string
  references: string[]
  palette: string[]
  displayFont: string
  bodyFont: string
}

export interface DesignArtifactMetadata {
  assetBackedPreview?: boolean
  templatePackage?: DesignTemplateReference
  artifactPackage?: DesignArtifactPackageRef | null
  tweaks?: DesignTweaksState | null
  artifactId: string
  title?: string
  prompt?: string
  modelId?: string | null
  skillName?: string | null
  skillPath?: string | null
  designSystemId?: string | null
  designSystemName?: string | null
  designSystemCategory?: string | null
  sourceKind?: DesignSessionKind
  sourceLabel?: string
  htmlPath?: string
  createdAt: string
  updatedAt: string
  variations?: Array<{ id: string; label: string }>
  preview?: {
    thumbnailText?: string
    thumbnailHtml?: string
  }
}

export type DesignApprovalDecision = "approve" | "approve_session" | "approve_permanent" | "reject"
export type DesignExecutionStatus = "running" | "success" | "error"

export type DesignModelRetryState = ModelRetryInfo

export interface DesignExecutionEvent {
  kind: "tool_call" | "tool_result" | "used_skill" | "assistant_text" | "validation"
  id?: string
  toolCallId?: string
  name?: string
  args?: Record<string, unknown>
  content?: string
  isError?: boolean
  status?: DesignExecutionStatus
  skillState?: DesignSkillLoadState
  timestamp: number
}

export interface DesignApprovalRequest {
  approvalThreadId?: string
  _orchestratorRequestId?: string
  _approvalTypes?: DesignApprovalDecision[]
  operation?: string
  command?: string
  suggestedGitWorktreePath?: string
  code?: string
  filePath?: string
  reason?: string
  _retryReason?: string
  tool_call?: {
    id?: string
    name?: string
    args?: Record<string, unknown>
  }
  params?: Record<string, unknown>
  timeoutMs?: number
}

export interface TabState {
  /** Captured by the main process at the point of import. */
  requirementOrigin?: DesignRequirementOrigin
  outputMode?: DesignOutputMode
  multiPageMode?: import("../../../../shared/managed-design-session").DesignMultiPageMode
  brief?: DesignBrief
  canvas?: CanvasSessionMeta
  canvasRun?: CanvasRunProgress
  canvasPreferences?: string[]
  canvasPlanningProfile?: CanvasPlanningProfile
  canvasViewport?: CanvasViewportState
  assetBackedPreview?: boolean
  singleVariant?: boolean
  creationSelection?: DesignCreationSelection | null
  artifactRevision?: number
  appliedPatch?: DesignAppliedPatch | null
  patchStatus?: DesignPatchStatus | null
  patchMetrics?: DesignPatchMetrics
  canUndoPatch?: boolean
  canRedoPatch?: boolean
  messages: Message[]
  html: string
  draftPreview?: DesignDraftPreview | null
  tweaks?: DesignTweaksState | null
  generationMetrics?: DesignGenerationMetrics
  liveOutput?: DesignLiveOutput | null
  lastCompletedRunId?: string | null
  sourceInfo: DesignSourceInfo | null
  generationState: GenerationState
  questions: QuestionDef[]
  answers: Record<string, AnswerValue>
  originalPrompt: string
  rightTab: RightPanelTab
  variations: VariationItem[]
  activeVariationId: string | null
  selectedModelId: string | null
  tweaksOn: boolean
  activeMode: "comment" | "edit" | "move" | "draw" | null
  zoom: number
  inputValue: string
  comments: CommentItem[]
  annotationHistory?: DesignAnnotationHistoryEntry[]
  draftComment: {
    pageAssets?: DesignPageAssetRef[]
    pageX: number
    pageY: number
    elementDesc: string
    anchor?: DesignElementAnchor
  } | null
  activeCommentId: string | null
  drawStrokes: DrawStroke[]
  drawElementHints: DrawElementHint[]
  drawNotes: DrawNote[]
  draftDrawNote: DraftDrawNote | null
  drawToolMode: DrawToolMode
  iframeScrollX: number
  iframeScrollY: number
  iframeContentWidth: number
  iframeContentHeight: number
  editModeAvailable: boolean
  selectedElement: { edId: string; tagName: string; styles: ElementStyles } | null
  attachedPageAssets?: DesignPageAssetRef[]
  attachedCanvasImages?: CanvasImageRef[]
  attachedImage: { base64: string; mimeType: string; previewUrl: string } | null
  reloadKey: number
  selectedSkill: SkillInfo | null
  selectedDesignSystemId: string | null
  codeContext: Array<{ filename: string; content: string }> | null
  /** Legacy session field, ignored by the current UI and generation prompts. */
  designLink: string | null
  attachedFiles: FileAttachment[] | null
  retryPrompt: string | null
  retryIsIteration: boolean
  retryCleanMsg: string | null
  retrySkill: DesignSkillReference | null
  artifactPath: string | null
  artifactPackage?: DesignArtifactPackageRef | null
  artifactMetadata: DesignArtifactMetadata | null
  variationPanelPosition: FloatingPanelPosition | null
  apiHistory: Array<{ role: "user" | "assistant"; content: string }>
  pendingApproval: DesignApprovalRequest | null
  pendingUserInput?: UserInputRequest | null
  pendingUserInputs?: UserInputRequest[]
  readOnlyTurns?: DesignReadOnlyTurn[]
}

export type { DesignGroupMeta, DesignGroupSummary } from "../../../../shared/managed-design-session"

export interface SessionMeta {
  groupId?: string | null
  groupPosition?: number
  pinned?: boolean
  canvas?: CanvasSessionMeta
  generationState?: GenerationState | "waiting_approval"
  unread?: boolean
  lastActivitySeq?: number
  id: string
  title: string
  titleOverride?: string
  createdAt: number
  updatedAt: number
  /** List order changes only when the user creates or submits a design task. */
  lastSubmittedAt?: number
  kind?: DesignSessionKind
  sourceLabel?: string
  thumbnailText?: string
  designSystemId?: string | null
  designSystemName?: string | null
  designSystemCategory?: string | null
  artifactPath?: string | null
}
