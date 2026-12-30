import { resolveRequirementDesignWorkspace, updateMovedRequirementPrototype } from "./requirements"
import { createRequirementComparisonWorker } from "../services/design/requirement-worker-client"
import type {
  DesignRequirementBaselineRecoveryRequest,
  DesignRequirementBaselineRecoveryResult,
  DesignRequirementPageRequest,
  DesignRequirementPageResult,
  RequirementDesignSource
} from "../../shared/requirement-design-source"
import {
  classifyRequirementOrigin,
  createRequirementDesignReader,
  RequirementDesignSourceError,
  requirementDesignPageKey,
  validateDesignPageSelector
} from "../services/design/requirement-source"
import {
  captureHtmlRequirementBaseline,
  readDesignSourceBundle
} from "../services/design/requirement-baseline"
import {
  createDesignCommitReview,
  invalidateDesignCommitReviews,
  readDesignCommitReviewReceipt,
  requireDesignCommitReview
} from "../services/design/commit-review"
import { readTaskCommitBinding } from "../services/task-commit-binding"
import { resolveTaskCommitTarget } from "../services/task-commit-target"
import {
  readDesignConversation,
  registerDesignApprovalOwner,
  unregisterDesignApprovalOwner,
  getDesignPushResult,
  clearDesignPushResult
} from "../services/design/conversation-execution"
import type { DesignApprovalCommand } from "../../shared/managed-design-session"
import { invalidateTaskCommitEditor } from "./task-commit-binding"
import {
  registerRemoteDesignRunner,
  withDesignSessionMutationLock,
  notifyDesignSessionIdle,
  markDesignSessionDeleting,
  notifyDesignAuthorizationsChanged,
  assertDesignSessionNotDeleting
} from "../services/design/conversation-execution"
import { canPreviewSystemPrompt } from "../agent/system-prompt-preview-access"
import { getCapturedSystemPromptPreview, setCapturedSystemPromptPreview } from "../agent/runtime"
import { getOutputStyleTurnReminder } from "../agent/system-prompt"
import { conversationSubjectKey } from "../../shared/conversation-subject"
import {
  isDesignMemoryEnabled,
  maintainDesignMemory,
  readDesignMemory
} from "../services/design/session-memory"
import { registerDesignSessionSettingsHandler } from "./design-session-settings"
import { defaultImportTitle, validateDesignTitle } from "../../shared/design-title"
import {
  detectMultiPageDesignRequest,
  detectAllowGuideContentRequest,
  type DesignSessionRenameRequest,
  type DesignSessionExpandToGroupRequest
} from "../../shared/managed-design-session"
import {
  attachmentExtensions,
  chatImageExtensions,
  isPagedChatDocument,
  attachmentImages,
  MAX_DESIGN_FILE_BYTES,
  MAX_DESIGN_ATTACHMENT_CHARS
} from "../../shared/file-attachment"
import { DEFAULT_ATTACHMENT_BUDGET_POLICY } from "../../shared/attachment-budget-policy"
import { checkCanvasImagePixels } from "../../shared/design-canvas-image"
import { CanvasExecutionHost } from "../services/design/canvas/execution-host"
import { executeCanvasAgent } from "../services/design/canvas/agent-run"
import {
  buildCanvasUserPrompt,
  canvasTextPrefix,
  makeCanvasDocument
} from "../services/design/canvas/context-documents"
import { createDesignContextMeter, DesignContextError } from "../services/design/context-meter"
import type { CanvasContextDocument, CanvasScenario } from "../../shared/design-canvas"
import { registerDesignCanvasHandlers } from "./design-canvas"
import { CanvasDocumentService } from "../services/design/canvas/document-service"
import { checkCanvasId } from "../services/design/canvas/document-store"
import { decodeInlineChatImage } from "../chat-image-decoder"
import { readDesignAttachmentImage, readDesignAttachmentSource, transferDraftAttachments } from "../services/design/design-attachment-store"
import { designRequirementSummary } from "../../shared/design-requirement-context"
import { sourceHash } from "../services/design/document-source"
import type { DesignPageAssetRef, DesignPageAssetRole } from "../../shared/design-assets"
import { inspectDesignPageImages, type DesignImageCheck } from "../services/design/artifact-validator"
import type { DesignPreviewVariationId } from "../../shared/design-package"
import {
  normalizeDesignGroupRoutePath,
  type DesignPageRole,
  type DesignGroupRoute
} from "../../shared/design-group-route"
import { assertDesignPackagePath } from "../services/design/design-package"
import {
  DesignPackageBatchImporter,
  type BatchImportPage
} from "../services/design/package-batch-import"
import { GroupExportService } from "../services/design/group-export"
import { DesignGroupExpansionService } from "../services/design/group-expansion"
import { buildDesignGroupFlowMap } from "../services/design/group-flow"
import { collectDesignEntryDependencies } from "../services/design/package-dependencies"
import type {
  DesignImportPageAssetsRequest,
  DesignImportPageAssetsResult
} from "../../shared/design-assets"
import {
  importDesignPageAssets,
  isManagedPageAssetPath,
  resolveDesignPageAssets,
  toDesignPageAssetRef
} from "../services/design/page-assets"
import {
  isSingleDesignVariant,
  designVariantPolicyIssue,
  SINGLE_DESIGN_VARIANT_PROMPT
} from "../../shared/design-variation-policy"
/**
 * Design IPC Handlers
 *
 * Streams Claude AI responses for the Design tab.
 * Uses the same ChatOpenAI streaming pattern as optimizer.ts.
 * The renderer sends a prompt, receives streamed text tokens,
 * and the final HTML is displayed in the canvas panel.
 */

import fs from "fs"
import path from "path"
import os from "node:os"
import { createHash, randomUUID } from "node:crypto"
import {
  ipcMain,
  BrowserWindow,
  app,
  dialog,
  type IpcMainInvokeEvent,
  type WebContents
} from "electron"
import {
  DesignTemplatePackages,
  buildTemplatePackageContext
} from "../services/design/template-packages"
import {
  listBuiltinTemplateBundle,
  prepareBuiltinTemplatePreview,
  registerBuiltinTemplateBundle
} from "../services/design/builtin-template-bundles"
import { registerDesignUrlImportHandlers } from "./design-url-import"
import { registerDesignSystemLibraryHandlers } from "./design-system-library"
import { registerDesignMarketHandlers } from "./design-market"
import { DesignMarketLocalStore } from "../services/design/market-local-store"
import { DesignSystemLibrary } from "../services/design/system-library"
import type { DesignSystemInfo } from "../../shared/design-system"
import { DesignTemplatePreview } from "../services/design/template-preview"
import {
  createDesignArtifactZip,
  writeDesignArtifactZipToFile
} from "../services/design/artifact-package"
import { writeDesignFilesAtomically } from "../services/design/artifact-storage"
import {
  DesignPackageService,
  countPackageAssets,
  listPackageFilesRelative,
  prepareDesignPackageFiles,
  resolveDesignArtifactLayout,
  type DesignArtifactLayout
} from "../services/design/design-package"
import {
  designAssetRegistry,
  registerDesignAssetProtocolOnSession
} from "../services/design/asset-protocol"
import {
  DESIGN_ASSET_SCHEME,
  type DesignArtifactPackageRef,
  type DesignPackageCommitParams,
  type DesignPackageStageRequest,
  type DesignPackageStageResult,
  type DesignPackageBatchCommitParams,
  type DesignPackageBatchResult
} from "../../shared/design-package"
import {
  runBoundedDesignValidation,
  validateDesignBrowserWithRetry,
  isDesignValidationRepairable
} from "../services/design/browser-validation-runner"
import { designGenerationBrowserProbe } from "../services/design/generation-browser-probe"
import type {
  DesignTemplateReference,
  DesignTemplateImportResult,
  DesignTemplateInfo
} from "../../shared/design-template"
import { normalizeTemplateSystemKey } from "../../shared/design-template"
import {
  resolveTemplateAssociation,
  validateTemplateSelection
} from "../services/design/template-association"
import {
  canonicalDesignDirectory,
  DESIGN_WORKSPACE_POLICY_VERSION,
  designWorkspaceIsInside,
  DesignSessionWorkspaces,
  probeLegacyDesignWorkspace
} from "../services/design/session-workspace"
import { getDb, getThreadCore } from "../db"
import { canonicalDesignWorkspace } from "../services/design/capabilities/grant-store"
import { DesignPushGrantRepository } from "../services/design/capabilities/push-grant-repository"
import { DesignCapabilityService } from "../services/design/capabilities/service"
import { captureThreadIncarnation } from "../services/thread-incarnation"
import { parseThreadMetadata } from "../services/thread-metadata"
import { requireThreadMutationLease, withThreadMutationLeaseLock } from "./thread-run-mutation-lock"
import {
  designAttachToThreadSchema,
  designCanvasAttachmentSchema,
  type DesignThreadAttachment
} from "../../shared/design-capability"
import { DESIGN_ATTACHMENT_IPC } from "../../shared/design-capability-ipc"
import { CodegenError } from "../../shared/design-codegen"
import { validateCodegen } from "../../shared/design-codegen-schema"
import {
  hasOrdinaryLocalConversationShape,
  isRegularChatThread
} from "../../shared/thread-search-scope"
import {
  matchesThreadIncarnationSnapshot,
  type ThreadIncarnationSnapshot
} from "../../shared/thread-incarnation"
import { DesignSessionStore } from "../services/design/session-store"
import { DesignRunManager } from "../services/design/run-manager"
import { DesignGoalManager } from "../services/design/design-goal-manager"
import { DesignGoalRunner } from "../services/design/design-goal-runner"
import { getCapturedRawApiCall } from "../services/llm-api-request-capture"
import {
  buildDesignSessionExport,
  writeDesignSessionZip
} from "../services/design/session-export"
import { safeConversationFileName } from "../../shared/conversation-export"
import { formatHookDateTime } from "../../shared/hook-time"
import { designModeTelemetry } from "../services/design/design-mode-telemetry"
import {
  setDesignUserInputWindowAuthorizer,
  subscribePendingUserInput,
  subscribeRemovedUserInput,
  cancelUserInputsForDesignRun
} from "../services/user-input"
import { DesignDraftPublisher } from "../services/design/draft-preview"
import {
  prepareDesignDraftResume,
  validateDesignDraftResumeEdit,
  recoverDesignDraftCheckpoint,
  buildDesignDraftResumeArtifactInstruction,
  DESIGN_DRAFT_RESUME_SYSTEM_PROMPT
} from "../services/design/draft-resume"
import {
  DesignPatchLayoutScopeError,
  DESIGN_PATCH_TOOLS,
  DesignPatchProtocolError,
  normalizeDesignPatchReply,
  readDesignPatchStream
} from "../services/design/patch-executor"
import { DesignPatchScopeError, DesignPatchTargetError } from "../services/design/patch-context"
import { buildReadOnlyHtmlEvidence } from "../services/design/read-only-context"
import { decorateDesignNodes } from "../../shared/design-node-ids"
import { installDesignEditDataRuntime } from "../../shared/design-edit-data"
import type { DesignPatchMetrics } from "../../shared/design-patch"
import { splitFrameNodeId } from "../../shared/design-captured-frame"
import { editableCapturePath } from "../services/design/captured-frame-source"
import { executeDesignArtifactPatch } from "../services/design/captured-frame-patch"
import {
  designPatchLayoutProbe,
  inspectDesignPatchStyles,
  compareDesignPatchLayouts,
  withDesignValidationDeadline,
  type DesignLayoutProbe
} from "../services/design/artifact-validator"
import {
  DESIGN_PROGRESSIVE_PROMPT,
  DESIGN_DECLARATIVE_TWEAKS_PROMPT,
  DESIGN_QUESTIONS_PROMPT,
  DESIGN_CREATION_SYSTEM_PROMPT,
  DESIGN_READ_ONLY_SYSTEM_PROMPT,
  DESIGN_FRAMEWORK_EDITING_PROMPT,
  buildDesignCreationBasePrompt,
  buildDesignCreationArtifactInstruction,
  validateFirstDesignWrite,
  buildDesignIterationBasePrompt,
  buildDesignIterationArtifactInstruction,
  DESIGN_ITERATION_SYSTEM_PROMPT,
  buildDesignContinuationPrompt,
  hasDesignContinuationProgress,
  describeIncompleteDesignArtifact,
  DESIGN_ARTIFACT_CONTINUATION_MAX_ATTEMPTS,
  DESIGN_ARTIFACT_CONTINUATION_STALL_ATTEMPTS
} from "../services/design/generation-prompt"
import { DesignQuestionStream, parseDesignQuestionnaire } from "../services/design/question-stream"
import { createDesignModel } from "../services/design/model"
import {
  getCanvasDesignModelConfig,
  getDesignModelConfig,
  resolveCanvasDefaultModel
} from "../services/design/model-config"
import { createDesignReferenceImageMiddleware } from "../services/design/reference-image-middleware"
import { createModelImageBlock, MODEL_IMAGE_REQUEST_FAILED_CODE } from "../models/image-request"
import { getIdleModelServiceHoursRejection } from "../models/connection"
import {
  DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR,
  normalizeDesignModelId
} from "../../shared/design-model-selection"
import { DESIGN_FILE_TOOL_DESCRIPTIONS } from "../services/design/file-tool-descriptions"
import { createDesignRepairProgress } from "../services/design/repair-progress"
import {
  formatDesignBrowserValidation,
  injectDesignBrowserValidationProbe,
  parseDesignBrowserRuntimeIssue,
  buildDesignValidationRepairPrompt,
  DESIGN_VALIDATION_REPAIR_SYSTEM_PROMPT,
  type DesignBrowserValidationIssue,
  type DesignBrowserValidationResult
} from "../services/design/browser-validation-feedback"
import {
  designStreamWithArtifactRecovery,
  isDesignGraphRecursionLimit
} from "../services/design/generation-stream"
import { getAgentGraphRecursionLimit } from "../../shared/agent-runtime-limits"
import { inspectDesignDocument, isFinalizableDesignDraft } from "../../shared/design-progressive"
import { createDesignModelActivity, extractDesignPublicText } from "../../shared/design-live-output"
import {
  readStreamMessageWireMode,
  STREAM_MESSAGE_REASONING_MODE_KEY
} from "../../shared/stream-message-wire-mode"
import {
  materializeTweaks,
  readTweakDeclaration,
  reconcileTweaks,
  tweakSourceDiagnostics,
  type DesignTweakCommand,
  type DesignTweaksState
} from "../../shared/design-tweaks"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import {
  asDesignApprovalRequest,
  buildNewDesignPrompt,
  designVectorConstraint,
  firstDesignRunKind,
  normalizeDesignSkillReference,
  type DesignBrief,
  type DesignBriefAnswer,
  type DesignBriefConfirmation,
  type DesignOutputMode,
  type DesignRunEvent,
  designCreationKey,
  detectGuideDesignRequest,
  initialDesignSettings,
  type DesignGroupCreateRequest,
  type DesignGroupDefaults,
  type DesignGroupDefaultsRequest,
  type DesignGroupDeleteRequest,
  type DesignGroupDeleteResult,
  type DesignGroupDeleteProgress,
  type DesignGroupRenameRequest,
  type DesignGroupPromoteRequest,
  type DesignPinRequest,
  type DesignReorderRequest,
  type DesignSessionGroupRequest,
  type DesignSessionChange,
  type DesignSessionSeed,
  type DesignSessionCreateRequest,
  type DesignRequirementWorkspaceRequest,
  type DesignRequirementWorkspaceResult,
  type DesignWorkspaceGuard,
  type DesignSessionSnapshot,
  type DesignSessionExportResult,
  type DesignRunRequest,
  type DesignExecutionPlan,
  type DesignQuestionReceipt,
  type DesignSkillLoadState,
  type TabState,
  type SessionMeta
} from "../../shared/managed-design-session"
import type { DesignSkillCapabilities } from "../../shared/design-skill-capabilities"
import {
  inferDesignSkillExecutionHints,
  resolveDesignSkillCapabilities
} from "../services/design/skill-capabilities"
import { createDesignSkillSupportTools } from "../agent/library/design-skill-tools"
import { DesignGateService } from "../services/design/design-gates"
import type { DesignGateAnswer, DesignGateStage } from "../../shared/design-gates"
import { validateRelativeLinksForHtml } from "../services/design/group-package-validator"
import {
  createStageMinusOneGate,
  createStageTwoGate,
  KEEP_ALL_PAGES_OPTION,
  parseInsightSolutionMode,
  validateStageTwoSelection
} from "../../shared/design-question-gates"
import {
  createPrivateStage,
  discardUnselectedPages,
  discoverStagedHtmlPages,
  discoverStagedMarkdownDeliverables,
  rollbackStage,
  type PrivateGroupStage
} from "../services/design/group-package-staging"
import { commitStagedGroupPackage } from "../services/design/group-package-commit"
import {
  validateLocalDependencies,
  validateNoExternalResources,
  validateOfflineLayout
} from "../services/design/group-package-validator"

const designExecutors = new Map<string, (params: Record<string, unknown>) => Promise<void>>()
const managedDesignSinks = new Map<string, (event: DesignRunEvent) => void>()
const managedDesignAssetRuns = new Map<
  string,
  {
    assets: readonly DesignPageAssetRef[]
    html: string
    revision: number
    tweakRevision: number
  }
>()
const managedDesignStateReaders = new Map<string, () => TabState>()
function registerDesignExecutor<P extends { sessionId: string }>(
  channel: string,
  execute: (event: { sender?: WebContents }, params: P) => Promise<void>
): void {
  designExecutors.set(channel, (params) => execute({}, params as P))
  ipcMain.on(channel, execute)
}

import type { ChatOpenAI } from "@langchain/openai"
import { HumanMessage, SystemMessage, AIMessage } from "@langchain/core/messages"
import {
  deleteThreadCheckpoint,
  getEnabledPluginSkillSourceMetadata,
  getOpenworkDir,
  getSkillsSources
} from "../storage"
import type { ModelRetryInfo } from "../../shared/model-retry-settings"
import {
  closeCheckpointer,
  createAgentRuntime,
  createRetryingFetch,
  getModelInstance,
  type ModelRetryHooks
} from "../agent/runtime"
import { READ_FILE_DEFAULT_LIMIT } from "../agent/read-file-output"
import { isResumableStreamFailure } from "../agent/failover"
import { SkillUsageDetector } from "../agent/skill-evolution/usage-detector"

const DESIGN_MODEL_MAX_RETRY_ATTEMPTS = 11 // 1 initial request + 10 retries
const DESIGN_BROWSER_VALIDATION_TIMEOUT_MS = 8000
const DESIGN_BROWSER_VALIDATION_SETTLE_MS = 800
const DESIGN_BROWSER_AUTO_FIX_ATTEMPTS = 1
const DESIGN_ARTIFACT_WRITE_RECOVERY_ATTEMPTS = 2
const DESIGN_DRAFT_FRESHNESS_SKEW_MS = 5000
const DESIGN_ARTIFACT_VERSION_MIN_INTERVAL_MS = 2000
const CANVAS_SCENARIOS: readonly CanvasScenario[] = [
  "web",
  "dashboard",
  "mobile",
  "poster",
  "slide"
]
const designArtifactLastBackupAt = new Map<string, number>()
const DESIGN_CHINESE_RESPONSE_INSTRUCTION = `\n\n## Response language\n\n- 始终使用中文输出所有面向用户可见的文本，包括执行过程说明、技能使用说明、工具前后的简短说明、错误解释和最终摘要。\n- 即使读取到的 Skill、参考文件或系统上下文是英文，也要把面向用户展示的过程和总结翻译成中文。\n- 代码、HTML/CSS/JS 标识符、文件路径、工具名和必须保持原样的业务文案不需要翻译。`

// ─────────────────────────────────────────────────────────
// System Prompt — Dynamic Questions Generation
// ─────────────────────────────────────────────────────────

const QUESTIONS_SYSTEM_PROMPT = DESIGN_QUESTIONS_PROMPT

function buildQuestionsSystemPrompt(designSystemId: string | undefined): string {
  const selected = getDesignSystemById(designSystemId)
  if (!selected.info) return QUESTIONS_SYSTEM_PROMPT
  return `${QUESTIONS_SYSTEM_PROMPT}

## Active DESIGN.md

The user selected "${selected.info.name}" as the active design system. Treat brand, visual direction, palette, type, spacing, component styling, and motion as already answered by that DESIGN.md. Your question form must not include direction-cards or any style/brand/color/font/tone question. If the request has no material remaining gaps, return a complete form with {"questions":[]}.`
}

function filterActiveDesignSystemQuestions(
  questions: unknown[],
  designSystemId: string | undefined
): unknown[] {
  if (!getDesignSystemById(designSystemId).info) return questions
  const visualQuestionPattern =
    /(视觉|配色|色彩|颜色|主色|品牌|字体|字重|排版|氛围|调性|情绪|美学|视觉方向|风格方向|设计方向|theme|palette|color|colour|typography|font|mood|aesthetic|visual|brand|style direction|design style)/i
  return questions.filter((question) => {
    if (!question || typeof question !== "object") return false
    const q = question as {
      type?: unknown
      label?: unknown
      hint?: unknown
      options?: unknown
    }
    if (q.type === "direction-cards") return false
    const textParts = [
      typeof q.label === "string" ? q.label : "",
      typeof q.hint === "string" ? q.hint : "",
      Array.isArray(q.options)
        ? q.options.filter((option): option is string => typeof option === "string").join(" ")
        : ""
    ]
    return !visualQuestionPattern.test(textParts.join(" "))
  })
}

// ─────────────────────────────────────────────────────────
// System Prompt — Claude Design style
// ─────────────────────────────────────────────────────────

const DESIGN_SYSTEM_PROMPT =
  `You are an expert designer working with the user as a manager. You produce design artifacts in HTML on behalf of the user.

You must embody an expert in the relevant domain: UX designer, prototyper, data visualizer, slide designer, animator — whatever the task demands. Avoid generic web design tropes unless the task is literally a webpage.

## Choosing the right medium

Before writing a single line of HTML, decide what format best serves the content:
- **Static visual exploration** (color, type, layout options) → produce one design by default; compare directions side by side only when multiple directions are explicitly requested
- **Interactions, flows, or complex UI** → build a hi-fi clickable prototype with working states
- **Data presentation** → design the chart/dashboard as the primary artifact
- **Animation** → make it move; use CSS keyframes or JS timelines

## Your output rules

1. **Always produce complete HTML files** — every designed page must start with \`<!DOCTYPE html>\` and end with \`</html>\`. No fragments, no partial snippets. A host-supplied group-package contract may declare more than one page.
2. **Self-contained within the declared artifact mode** — inline CSS and JS for an explicit single-file run. A host-supplied staged-package contract may preserve its declared local CSS, JS, component-library and asset dependencies. Never introduce remote CDN or crossorigin dependencies when the host forbids them.
3. **Variation policy** — do not generate A/B variations by default. Produce one canonical artifact unless the user's request or an explicit host instruction asks for multiple directions.

   When multiple directions are requested, use this structure exactly:
   <body>
     <div id="variation-a" data-label="极简留白"> ALL of Variation A content here </div>
     <div id="variation-b" data-label="暗夜沉浸"> ALL of Variation B content here </div>
   </body>
   - Each variation MUST be a direct child of \`<body>\`, carry the EXACT \`id\` attribute shown, AND a \`data-label\` attribute with a short, descriptive Chinese name (2–5 characters).
   - Do NOT nest variations inside any other wrapper element.
   - Each variation div must be fully self-contained (complete UI, no shared DOM between variations).
   - Close Variation A completely before starting Variation B. Never let one variation contain another variation.
   - Shared CSS/JS in \`<head>\` is fine — it will be inherited by each split view.
   - Never output model control tokens such as \`<|begin_of_sentence|>\`, \`<｜begin▁of▁sentence｜>\`, \`<|end_of_sentence|>\`, or similar tokenizer artifacts anywhere in the HTML.

4. **No filler content** — every element must earn its place. Never pad with placeholder stats, dummy icons, or lorem ipsum sections. Less is more.

## Design quality bar

**Colors**: Use \`oklch()\` to define harmonious palettes instead of raw hex. Match any brand context given. No aggressive gradients.

**Typography**: Commit to a clear type scale. Never use Inter, Roboto, or Arial — pick something with character (e.g. DM Sans, Geist, Epilogue, Instrument Serif, Sora). Load from Google Fonts.

**Spacing**: Generous. Cards: 24px+ padding. Pages: 40–64px margins. Use CSS grid — it is your friend.

**Details**: \`text-wrap: pretty\`, subtle \`box-shadow\` layering, smooth \`transition\` (150–200ms ease), focus rings, hover states. These separate great from mediocre.

**Avoid AI design slop**:
- ❌ Rounded corners + left-border accent color containers
- ❌ Emoji as decoration (only if the brand explicitly uses them)
- ❌ SVG-drawn illustrations (use geometric shapes or placeholders instead)
- ❌ Aggressive gradient backgrounds
- ❌ Overused font families (Inter, Roboto, Arial, Fraunces)
- ❌ Unnecessary icons, stats, or filler numbers that add no meaning

${DESIGN_DECLARATIVE_TWEAKS_PROMPT}

${DESIGN_PROGRESSIVE_PROMPT}

## Reading and writing design files

Filesystem tool schema is mandatory:
- Use only these top-level argument names: \`read_file({ file_path, offset, limit })\`, \`write_file({ file_path, content })\`, and \`edit_file({ file_path, old_string, new_string, replace_all })\`.
- Every \`read_file\` call must include a non-empty string \`file_path\`. For HTML artifacts, uploaded HTML/context files, selected \`SKILL.md\` files, or files you must understand before editing, also include numeric \`offset\` and \`limit\`.
- Every \`write_file\` call must include non-empty string \`file_path\` and string \`content\`. Every \`edit_file\` call must include non-empty string \`file_path\`, \`old_string\`, and \`new_string\`; set \`replace_all\` explicitly when replacing more than one occurrence.
- Do not use \`path\`, \`filePath\`, \`targetPath\`, \`input\`, \`params\`, \`arguments\`, \`oldString\`, \`newString\`, \`oldText\`, \`newText\`, \`replace\`, or \`replacement\` as tool argument names. Do not wrap tool arguments inside another object.
- If a filesystem tool call fails with "Invalid tool arguments", retry the same filesystem operation using the exact schema above. Do not switch to execute/bash/shell/Python to write or verify the design artifact.

Use file reads deliberately for HTML and design source files:
- For Design HTML work, these rules override generic codebase-exploration guidance that suggests an initial 100-line scan.
- \`read_file\` defaults to ${READ_FILE_DEFAULT_LIMIT} lines and supports \`offset\`/\`limit\` pagination.
- For HTML artifacts, uploaded HTML/context files, selected \`SKILL.md\` files, or files you must understand before editing, use \`read_file({ file_path, offset: 0, limit: ${READ_FILE_DEFAULT_LIMIT} })\` and continue from the offset shown by the tool when more content is available.
- Treat \`[Lines ... Use offset=... to read more.]\` and \`[More content is available after line ...; use offset=... to read more.]\` as pagination, not truncation.
- If the result says output was truncated within a long line, do not delete/rebuild the file; use a more targeted read/search or a formatting command only for analysis.
- For very large HTML, use focused search and targeted reads to locate \`<!DOCTYPE\`, \`<head>\`, \`<style>\`, \`<body>\`, variation containers, \`EDITMODE-BEGIN\`/\`EDITMODE-END\`, scripts, postMessage handlers, and the exact sections the user asked about. Do not repeatedly reread only the first page.
- When iterating on an existing artifact, preserve IDs, variation wrappers, tweak keys, EDITMODE markers, scripts, postMessage listeners, data attributes, and unrelated content unless the user explicitly asks to change them.
- Read only the uploaded/context/resource files needed for the request. Do not copy unrelated assets or bulk-import resource folders.

When writing:
- Write exactly one complete standalone HTML artifact to the provided artifact path for single-file mode. When the host supplies a staged-package contract, write each declared page to its declared staging path and keep all local dependencies under the same staging root.
- Keep the artifact compact and maintainable: avoid unnecessary generated bulk, duplicated CSS, huge embedded data, and copied assets that are not used.
- Use \`write_file\` for a new output artifact. If updating an existing artifact, use \`edit_file\` only when the replacement is small and reliable; otherwise write the complete final HTML artifact.
- Do not assume \`write_file\` has a content-size limit, and do not claim the file is being truncated unless the \`write_file\` tool result explicitly reports that exact error.
- Follow the progressive generation protocol: write a small complete scaffold first, then fill logical sections using edit_file. Small self-contained pages may be finished in one call. Remove all pending/building markers before finishing.
- After writing, verify the artifact with \`read_file({ file_path, offset: 0, limit: ${READ_FILE_DEFAULT_LIMIT} })\` and continue with later offsets if needed. Confirm the file contains one complete HTML document, the required v2 Tweaks declaration (or preserved legacy EDITMODE markers), and no pending/building or temporary insertion markers.
- After writing the file, respond only with a brief summary.

## Context from user's session

The user's prompt will include their clarifying answers (output type, fidelity, style direction, reference context). Use those answers to shape which medium you pick, how polished you go, and what aesthetic direction to take.
If the prompt includes "CURRENT DESIGN HTML", treat that HTML as the source of truth for the visible canvas. Prior chat history is background only; never override explicit current HTML with assumptions from older turns.

## Iteration mode

If the user's prompt contains "CURRENT DESIGN HTML (iterate on this", you are in **iteration mode**:

- Read the existing HTML **carefully** before touching anything. Preserve IDs, scripts, postMessage hooks, tweak keys, comments, data attributes, and unrelated copy unless the user explicitly asks to change them.
- Apply the user's follow-up instruction precisely. Change only what is asked; preserve everything else (colors, fonts, spacing, overall structure, content).
- **Do NOT regenerate from scratch.** The existing design is the baseline — iterate on it.
- If the instruction is a targeted tweak (e.g. "change button color", "add a footer"), output **one refined version** — no A/B/C labels needed.
- Broad or exploratory edits still update the current artifact. Create multiple directions only when explicitly requested and the host's conversation policy permits it. A single-variant conversation always produces one page.
- Either way, output a complete, self-contained HTML file.

## Output format

Default direct-output mode:
- If the user prompt does NOT include "DESIGN ARTIFACT FILE", respond with ONLY the raw HTML. No explanation, no markdown fences, no preamble.
- Your response must start with: <!DOCTYPE html>
- Your response must end with: </html>

Artifact-file mode:
- If the user prompt includes "DESIGN ARTIFACT FILE", create or update that exact file path with the complete standalone HTML artifact using write_file or edit_file.
- In artifact-file mode, the final assistant response must be only a brief summary of what changed. Do NOT include the full HTML in the final response. The host application will read the HTML from the artifact file.
` + DESIGN_CHINESE_RESPONSE_INSTRUCTION

// ─────────────────────────────────────────────────────────
// System Prompt — Screenshot / Image reference generation
// ─────────────────────────────────────────────────────────

const IMAGE_DESIGN_SYSTEM_PROMPT = `You are an expert frontend engineer specializing in UI cloning. The user has uploaded a screenshot of a UI. Your ONLY job is to reproduce that UI as a pixel-accurate, self-contained HTML page.

## PRIME DIRECTIVE — CLONE, do NOT redesign

Study every pixel of the screenshot and reconstruct what you see:

- **Layout structure**: Identify the exact column layout, fixed sidebars, sticky headers, panel widths. Match them precisely using CSS Grid or Flexbox.
- **Colors**: Copy the exact colors from the screenshot — background colors, text colors, border colors, button colors, highlight/accent colors. Do NOT substitute with oklch() or "nicer" alternatives.
- **Typography**: Match font sizes, font weights, letter-spacing, and text alignment visible in the screenshot. Reproduce all visible text content character-for-character.
- **Spacing**: Match padding, gaps, and margins as closely as possible.
- **Components**: Reproduce every UI component you see — navigation tabs, breadcrumbs, form inputs, dropdowns, cards, tables, buttons, badges, tags, icons, avatars, tooltips, accordions, modals.
- **State**: Reproduce the visual state shown (e.g. which tab is active, which row is selected, what text is in inputs).
- **Icons**: Use Unicode symbols, emoji, or inline SVG to approximate icons. Do NOT skip icons visible in the UI.
- **Chinese text**: Copy all Chinese text exactly as shown. Do not translate or paraphrase.

You are NOT improving the design. You are NOT simplifying it. You are NOT adding your own style. You are CLONING it.

## Implementation strategy

1. Start by identifying the top-level layout (e.g. fixed sidebar + main content, or header + two-column body)
2. Sample the exact color values from the screenshot for backgrounds, borders, and text
3. Reproduce the header / navigation first, then work left-to-right, top-to-bottom through each panel
4. Use CSS classes that mirror the component semantics (e.g. .tab-bar, .sidebar, .card, .form-row)
5. Inline all CSS — no external stylesheets except Google Fonts if a specific font is visible
6. The final output must fill a standard browser viewport (min-height: 100vh) without scrolling if the screenshot shows a full-page layout

## Output rules

1. **Complete HTML file** — start with \`<!DOCTYPE html>\`, end with \`</html>\`
2. **Self-contained** — all CSS in \`<style>\`, all JS in \`<script>\`. Google Fonts CDN is allowed.
3. **No A/B/C variations** — one single page, exactly as shown in the screenshot
4. **Real content** — every label, value, and placeholder text must match the screenshot. No lorem ipsum.

## Tweaks (Edit mode) — REQUIRED

Include the Tweaks protocol so the host app can enable live editing. Extract real values from the screenshot:

\`\`\`js
// Example — replace with actual values sampled from the screenshot:
const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{"primaryColor":"#4F6EF7","bodyBg":"#F5F7FA","fontSize":14,"radius":6,"sidebarWidth":240}/*EDITMODE-END*/;

function applyTweaks(edits) {
  var t = Object.assign({}, TWEAK_DEFAULTS, edits);
  var r = document.documentElement;
  r.style.setProperty('--primary', t.primaryColor);
  r.style.setProperty('--body-bg', t.bodyBg);
  r.style.setProperty('--font-size', t.fontSize + 'px');
  r.style.setProperty('--radius', t.radius + 'px');
  r.style.setProperty('--sidebar-width', t.sidebarWidth + 'px');
}

// IMPORTANT: register handler FIRST, then announce readiness
window.addEventListener('message', function(e) {
  if (e.data && e.data.type === '__set_tweak_keys') applyTweaks(e.data.edits);
  if (e.data && e.data.type === '__activate_edit_mode')   { /* optional: show panel */ }
  if (e.data && e.data.type === '__deactivate_edit_mode') { /* optional: hide panel */ }
});
window.parent.postMessage({ type: '__edit_mode_available' }, '*');
applyTweaks({});
\`\`\`

## Output format

Respond with ONLY the raw HTML. Zero explanation, zero markdown fences, zero preamble.
First character of your response: <
Last character of your response: >
Your response must start with: <!DOCTYPE html>
Your response must end with: </html>
`

// ─────────────────────────────────────────────────────────
// Model factory (same pattern as optimizer.ts)
// ─────────────────────────────────────────────────────────

function validateCanvasReferences(
  patch: Partial<Pick<TabState, "attachedFiles" | "attachedImage">>
) {
  const files = patch.attachedFiles
  if (
    files != null &&
    (!Array.isArray(files) ||
      files.length > DEFAULT_ATTACHMENT_BUDGET_POLICY.maxFiles ||
      files.some(
        (file) =>
          !file ||
          typeof file.filename !== "string" ||
          file.filename.length > 512 ||
          !(attachmentExtensions.includes(path.extname(file.filename).toLowerCase()) ||
            chatImageExtensions.includes(path.extname(file.filename).toLowerCase()) ||
            isPagedChatDocument(file.filename)) ||
          !Number.isSafeInteger(file.size) ||
          file.size < 1 ||
          file.size > (chatImageExtensions.includes(path.extname(file.filename).toLowerCase())
            ? DEFAULT_ATTACHMENT_BUDGET_POLICY.maxImageBytes
            : DEFAULT_ATTACHMENT_BUDGET_POLICY.maxDocumentBytes) ||
          typeof file.content !== "string" ||
          file.content.length > DEFAULT_ATTACHMENT_BUDGET_POLICY.maxTextChars ||
          (!file.content.trim() && !file.image && !(file.embeddedImages?.length))
      ) ||
      files.reduce((sum, file) => sum + file.content.length, 0) > DEFAULT_ATTACHMENT_BUDGET_POLICY.maxTextChars ||
      files.reduce((sum, file) => sum + file.size, 0) > DEFAULT_ATTACHMENT_BUDGET_POLICY.maxTotalBytes ||
      files.reduce((sum, file) => sum + (file.image ? 1 : file.embeddedImages?.length ?? 0), 0) > DEFAULT_ATTACHMENT_BUDGET_POLICY.maxImageRefs)
  )
    throw new DesignContextError("entry_validation", "画布文档附件无效或超限")
  const image = patch.attachedImage
  if (image != null) {
    if (
      image.mimeType !== "image/webp" ||
      typeof image.base64 !== "string" ||
      image.base64.length > 5_592_408
    )
      throw new DesignContextError("entry_validation", "画布参考截图无效或超限")
    const decoded = Buffer.from(image.base64, "base64")
    if (
      decoded.length > 4 * 1024 * 1024 ||
      decoded.toString("base64") !== image.base64 ||
      decoded.toString("ascii", 0, 4) !== "RIFF" ||
      decoded.toString("ascii", 8, 12) !== "WEBP"
    )
      throw new DesignContextError("entry_validation", "画布参考截图无效")
    checkCanvasImagePixels(decoded)
  }
  return {
    documents: files?.filter(file => file.content.trim()).map(({ filename, content, truncated }) => ({
      filename,
      text: content,
      ...(truncated ? { truncated: true } : {})
    })),
    image: image ? { base64: image.base64, mimeType: "image/webp" as const } : undefined,
    images: undefined as Array<{ base64: string; mimeType: "image/webp" }> | undefined
  }
}

async function resolveCanvasReferences(
  sessionId: string,
  patch: Partial<Pick<TabState, "attachedFiles" | "attachedImage">>
) {
    const references = validateCanvasReferences({
      ...patch,
      attachedFiles: patch.attachedFiles ?? undefined
    })
  const files = patch.attachedFiles ?? []
  const ids = files
    .filter((file) => file.attachmentScope === "design")
    .flatMap((file) => attachmentImages(file).map((image) => image.id))
  if (ids.length) {
    const images = await resolveDesignAttachmentImages(sessionId, files, ids, true)
    references.images = images.map((image) => ({
      base64: image.base64,
      mimeType: "image/webp" as const
    }))
  }
  return references
}

async function normalizeBriefImage(image?: DesignBrief["image"]) {
  if (!image || image.mimeType === "image/webp") return image
  const extension =
    image.mimeType === "image/png" ? ".png" : image.mimeType === "image/jpeg" ? ".jpg" : null
  if (
    !extension ||
    typeof image.base64 !== "string" ||
    image.base64.length > Math.ceil(MAX_DESIGN_FILE_BYTES / 3) * 4
  )
    throw new Error("请选择符合大小限制的 PNG、JPEG 或 WebP 参考图")
  const bytes = Buffer.from(image.base64, "base64")
  if (
    !bytes.length ||
    bytes.length > MAX_DESIGN_FILE_BYTES ||
    bytes.toString("base64") !== image.base64
  )
    throw new Error("参考图编码无效或大小超限，请重新上传")
  checkCanvasImagePixels(bytes)
  const decoded = await decodeInlineChatImage("设计参考" + extension, Uint8Array.from(bytes).buffer)
  if (!decoded.data?.length) throw new Error("参考图无法转换为 WebP，请重新上传")
  const base64 = Buffer.from(decoded.data).toString("base64")
  return { base64, mimeType: "image/webp", previewUrl: `data:image/webp;base64,${base64}` }
}

function buildCanvasDocuments(
  designSystemId: string | undefined,
  request: Pick<DesignRunRequest, "prompt" | "canvasReferences">
): CanvasContextDocument[] {
  const docs: CanvasContextDocument[] = []
  const selected = getDesignSystemById(designSystemId)
  if (selected.info && selected.content) {
    docs.push(
      makeCanvasDocument("design-system", `${selected.info.name} (DESIGN.md)`, selected.content)
    )
  }
  for (const doc of request.canvasReferences?.documents ?? []) {
    if (selected.content === doc.text) continue
    docs.push(makeCanvasDocument("requirement", doc.filename, doc.text, doc.truncated))
  }
  if (canvasTextPrefix(request.prompt, 1600).length < request.prompt.length)
    docs.push(makeCanvasDocument("instruction", "本轮用户要求", request.prompt))
  return docs
}

function validateDesignRunModel(
  request: Pick<DesignRunRequest, "modelId" | "imageData" | "mimeType" | "imageDataList" | "pageAssetIds">
) {
  const config = getDesignModelConfig(request.modelId)
  if (!config) {
    throw new Error("当前没有可用的模型，请先在设置中配置或重新选择模型")
  }
  if (
    (Boolean(request.imageData && request.mimeType) || Boolean(request.imageDataList?.length)) &&
    !config.inputModalities?.includes("image")
  ) {
    throw new Error(DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR)
  }
  return config
}

async function resolveDesignAttachmentImages(
  sessionId: string,
  files: readonly import("../../shared/file-attachment").FileAttachment[] | undefined,
  attachmentIds: readonly string[] = [],
  normalizeToWebp = false
) {
  const payload: Array<{ base64: string; mimeType: string }> = []
  const ids = attachmentIds.length
    ? [...new Set(attachmentIds)]
    : (files ?? []).flatMap(file => file.attachmentScope === "design" ? attachmentImages(file).map(image => image.id) : [])
  for (const id of ids) {
    const stored = await readDesignAttachmentImage({ kind: "design", id: sessionId }, id)
    let bytes = stored.bytes
    let mimeType = stored.mimeType
    if (normalizeToWebp && mimeType !== "image/webp") {
      const extension = mimeType === "image/png" ? ".png" : mimeType === "image/jpeg" ? ".jpg" : null
      if (!extension) throw new Error("设计参考图片格式无效")
      const decoded = await decodeInlineChatImage(
        `设计附件${extension}`,
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      )
      if (!decoded.data?.length) throw new Error("设计参考图无法转换为 WebP")
      bytes = Buffer.from(decoded.data)
      mimeType = "image/webp"
    }
    payload.push({ base64: bytes.toString("base64"), mimeType })
    if (payload.length >= DEFAULT_ATTACHMENT_BUDGET_POLICY.maxImageRefs) return payload
  }
  return payload
}

function getModel(
  modelId?: string,
  retryHooks?: ModelRetryHooks,
  sessionId?: string,
  withReferenceImage = false
): ChatOpenAI | null {
  const config = getDesignModelConfig(modelId)
  if (!config) return null
  const beforeAttempt =
    config.transport === "idle-gateway"
      ? () => getIdleModelServiceHoursRejection(config)
      : undefined
  const imageOptions = withReferenceImage
    ? {
        allowImages: config.inputModalities?.includes("image") === true,
        imageInputLimits: config.imageInputLimits
      }
    : undefined
  return createDesignModel(
    config,
    retryHooks
      ? createRetryingFetch(
          retryHooks,
          DESIGN_MODEL_MAX_RETRY_ATTEMPTS,
          imageOptions,
          beforeAttempt
        )
      : undefined,
    sessionId
  )
}

// ─────────────────────────────────────────────────────────
// Active sessions for cancellation
// ─────────────────────────────────────────────────────────

const activeSessions = new Map<string, AbortController>()

// ─────────────────────────────────────────────────────────
// HTML store — keeps the latest generated HTML per tab so
// iteration prompts can reference the full document without
// having to send it over IPC on every round trip.
// ─────────────────────────────────────────────────────────

const htmlStore = new Map<string, string>() // artifact id → latest HTML
let htmlStoreBytes = 0
const MAX_HTML_STORE_ENTRIES = 32
const MAX_HTML_STORE_BYTES = 24 * 1024 * 1024
const MAX_SAVED_VARIANTS = 80

function htmlSize(html: string): number {
  return Buffer.byteLength(html, "utf-8")
}

function trimHtmlStore(): void {
  while (htmlStore.size > MAX_HTML_STORE_ENTRIES || htmlStoreBytes > MAX_HTML_STORE_BYTES) {
    const oldestKey = htmlStore.keys().next().value as string | undefined
    if (!oldestKey) break
    const oldestHtml = htmlStore.get(oldestKey)
    if (oldestHtml) htmlStoreBytes -= htmlSize(oldestHtml)
    htmlStore.delete(oldestKey)
  }
}

function storeDesignHtml(key: string | undefined, html: string | undefined): void {
  if (!key || !html) return
  const existing = htmlStore.get(key)
  if (existing) {
    htmlStoreBytes -= htmlSize(existing)
    htmlStore.delete(key)
  }
  htmlStore.set(key, html)
  htmlStoreBytes += htmlSize(html)
  trimHtmlStore()
}

function getStoredDesignHtml(key: string | undefined): string | undefined {
  if (!key) return undefined
  const html = htmlStore.get(key)
  if (!html) return undefined
  htmlStore.delete(key)
  htmlStore.set(key, html)
  return html
}

function cleanupSavedVariants(dir: string): void {
  try {
    const files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^variant-.+\.html$/i.test(entry.name))
      .map((entry) => {
        const filePath = path.join(dir, entry.name)
        const stat = fs.statSync(filePath)
        return { filePath, mtimeMs: stat.mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)

    files.slice(MAX_SAVED_VARIANTS).forEach((entry) => {
      try {
        fs.unlinkSync(entry.filePath)
      } catch {
        // Best-effort cleanup only.
      }
    })
  } catch {
    // Best-effort cleanup only.
  }
}

// Max turns kept in history to avoid blowing up context.
// Each "turn" = one user message + one assistant message = 2 entries.
const MAX_HISTORY_ENTRIES = 16 // 8 turns

// ─────────────────────────────────────────────────────────
// Active agent sessions for cancellation (design:agent-generate)
// ─────────────────────────────────────────────────────────
const activeDesignAgents = new Map<string, AbortController>()
const SINGLE_DESIGN_TAB_ID = "design-main"

// Persistent store for reading workspace path (same key used by main settings)

function makeDesignAgentThreadId(designSessionId: string | undefined, tabId: string): string {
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

function makeDesignAgentRepairThreadId(baseThreadId: string, attempt: number): string {
  const suffix = `_repair_${attempt}`
  return `${baseThreadId.slice(0, Math.max(1, 120 - suffix.length))}${suffix}`
}

function makeDesignAgentArtifactRecoveryThreadId(baseThreadId: string, attempt: number): string {
  const suffix = `_artifact_recovery_${attempt}`
  return `${baseThreadId.slice(0, Math.max(1, 120 - suffix.length))}${suffix}`
}

function serializeStreamData(data: unknown): unknown {
  return JSON.parse(JSON.stringify(data))
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""

  return content
    .map((block) => {
      if (typeof block === "string") return block
      if (!block || typeof block !== "object") return ""

      const item = block as { text?: unknown; content?: unknown }
      if (typeof item.text === "string") return item.text
      if (typeof item.content === "string") return item.content
      return ""
    })
    .join("")
}

type DesignExecutionStatus = "running" | "success" | "error"

interface DesignExecutionEvent {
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

interface DesignSkillReference {
  name: string
  path: string
  source?: "skill" | "template"
  capabilities?: DesignSkillCapabilities
}

interface DesignArtifactSaveParams {
  workspaceGuard?: DesignWorkspaceGuard
  tabId: string
  html: string
  workspacePath?: string
  metadata?: Partial<DesignArtifactMetadata>
}

interface DesignArtifactReadParams {
  tabId: string
  workspacePath?: string
}

interface DesignArtifactFileSaveParams {
  workspaceGuard?: DesignWorkspaceGuard
  filePath: string
  html: string
  workspacePath?: string
  metadata?: Partial<DesignArtifactMetadata>
}

interface DesignArtifactFileReadParams {
  filePath: string
  workspacePath?: string
}

interface DesignArtifactPackageParams {
  filePath?: string
  workspacePath?: string
  sessionId?: string
  suggestedName?: string
  saveDialog?: boolean
}

interface DesignArtifactFileReadResult {
  success: boolean
  filePath?: string
  html?: string
  metadata?: DesignArtifactMetadata | null
  error?: string
}

interface DesignContextFileSyncItem {
  filename: string
  sourcePath?: string
  attachmentId?: string
  attachmentScope?: "design" | "design-draft"
  content?: string
}

interface DesignContextFilesSyncParams {
  expectedWorkspaceRevision?: number
  workspacePath?: string
  designSessionId?: string
  kind: "attachments" | "code"
  files: DesignContextFileSyncItem[]
}

interface DesignArtifactMetadata {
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
  sourceKind?: import("../../shared/managed-design-session").SessionMeta["kind"]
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

const DESIGN_ARTIFACTS_DIR = ".cmb-design"
const DESIGN_SYSTEMS_DIRNAME = "design-systems"
const DESIGN_TEMPLATES_DIRNAME = "design-templates"
const DESIGN_SYSTEM_PINNED_ORDER = new Map<string, number>([
  ["wplus", 0],
  ["wealth", 1]
])

function makeSafeDesignId(tabId: string): string {
  const safeId = String(tabId || "tab")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/^_+|_+$/g, "")
  return (safeId || "tab").slice(0, 120)
}

function candidateRepoResourceDirs(dirname: string): string[] {
  return Array.from(
    new Set(
      [
        path.join(process.cwd(), dirname),
        path.join(app.getAppPath(), dirname),
        path.join(app.getAppPath(), "out", dirname),
        path.join(process.resourcesPath || "", dirname),
        path.join(process.resourcesPath || "", "out", dirname),
        path.join(__dirname, "..", "..", dirname),
        path.join(__dirname, "..", "..", "..", dirname)
      ].filter(Boolean)
    )
  )
}

function firstExistingDir(candidates: string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate
      }
    } catch {
      // Keep trying fallbacks.
    }
  }
  return null
}

function parseSimpleYamlScalar(frontmatter: string, key: string): string | null {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))
  if (!match) return null
  return match[1].replace(/^['"]|['"]$/g, "").trim() || null
}

function parseFrontmatterBlock(content: string): string {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  return match?.[1] ?? ""
}

function readJsonFile<T>(filePath: string): Partial<T> | null {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<T>
  } catch {
    return null
  }
}

function extractDesignSystemTokens(markdown: string): DesignSystemInfo["tokens"] | undefined {
  const cssBlock = markdown.match(/```css\s*([\s\S]*?)```/i)?.[1] ?? markdown
  const tokens: Record<string, string> = {}
  for (const key of ["bg", "surface", "fg", "muted", "border", "accent"]) {
    const match = cssBlock.match(new RegExp(`--${key}\\s*:\\s*([^;\\n]+)`, "i"))
    if (match?.[1]?.trim()) tokens[key] = match[1].trim()
  }
  return tokens.bg && tokens.surface && tokens.fg && tokens.muted && tokens.border && tokens.accent
    ? (tokens as DesignSystemInfo["tokens"])
    : undefined
}

function personalDesignSystemLibrary(): DesignSystemLibrary {
  return new DesignSystemLibrary(path.join(getOpenworkDir(), "design-system-library"))
}

let cachedMarketLocalStore: { dir: string; store: DesignMarketLocalStore } | null = null
function marketLocalStore(): DesignMarketLocalStore {
  const dir = path.join(getOpenworkDir(), "design-market-local")
  if (!cachedMarketLocalStore || cachedMarketLocalStore.dir !== dir) {
    cachedMarketLocalStore = { dir, store: new DesignMarketLocalStore(dir) }
  }
  return cachedMarketLocalStore.store
}

function listDesignSystems(): DesignSystemInfo[] {
  const systems: DesignSystemInfo[] = []
  const root = firstExistingDir(candidateRepoResourceDirs(DESIGN_SYSTEMS_DIRNAME))
  if (root) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dirPath = path.join(root, entry.name)
      const designPath = path.join(dirPath, "DESIGN.md")
      if (!fs.existsSync(designPath)) continue
      try {
        const content = fs.readFileSync(designPath, "utf-8")
        const fm = parseFrontmatterBlock(content)
        const meta = readJsonFile<DesignSystemInfo>(path.join(dirPath, "meta.json")) ?? {}
        const title = content.match(/^#\s+(.+)$/m)?.[1]?.trim()
        const frontmatterName = parseSimpleYamlScalar(fm, "name")
        const frontmatterDescription = parseSimpleYamlScalar(fm, "description")
        const description = content
          .split(/\r?\n/)
          .find((line) => line.trim() && !line.startsWith("#") && !line.startsWith("---"))
          ?.trim()
        systems.push({
          id: entry.name,
          ownership: "builtin",
          version: 1,
          name: typeof meta.name === "string" ? meta.name : frontmatterName || title || entry.name,
          description:
            typeof meta.description === "string"
              ? meta.description
              : frontmatterDescription || description || "",
          category: typeof meta.category === "string" ? meta.category : undefined,
          source: typeof meta.source === "string" ? meta.source : undefined,
          origin: typeof meta.origin === "string" ? meta.origin : undefined,
          license: typeof meta.license === "string" ? meta.license : undefined,
          path: designPath,
          tokens: extractDesignSystemTokens(content)
        })
      } catch {
        // Ignore malformed systems.
      }
    }
  }
  systems.push(...personalDesignSystemLibrary().list())
  systems.push(...marketLocalStore().listAllSystemInfos())
  return systems.sort((a, b) => {
    const aPinned = DESIGN_SYSTEM_PINNED_ORDER.get(a.id)
    const bPinned = DESIGN_SYSTEM_PINNED_ORDER.get(b.id)
    if (aPinned !== undefined || bPinned !== undefined) {
      return (aPinned ?? Number.MAX_SAFE_INTEGER) - (bPinned ?? Number.MAX_SAFE_INTEGER)
    }
    return a.name.localeCompare(b.name, "zh-CN")
  })
}

function getDesignSystemById(id: string | undefined): {
  info?: DesignSystemInfo
  content?: string
  error?: string
} {
  const safeId = typeof id === "string" ? id.trim() : ""
  if (!safeId) return {}
  const info = listDesignSystems().find((item) => item.id === safeId)
  if (!info) return { error: `Design system not found: ${safeId}` }
  try {
    return { info, content: fs.readFileSync(info.path, "utf-8") }
  } catch (err) {
    return { info, error: err instanceof Error ? err.message : String(err) }
  }
}

function findDesignTemplatePreview(dirPath: string): string | null {
  const preferredFileNames = ["example.html", "template.html", "index.html"]
  const filesByName = new Map<string, string[]>()
  const directories = [dirPath]

  while (directories.length > 0) {
    const current = directories.shift()
    if (!current) continue
    try {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const entryPath = path.join(current, entry.name)
        if (entry.isDirectory()) {
          directories.push(entryPath)
        } else if (entry.isFile() && preferredFileNames.includes(entry.name)) {
          const matches = filesByName.get(entry.name) ?? []
          matches.push(entryPath)
          filesByName.set(entry.name, matches)
        }
      }
    } catch {
      // Ignore unreadable template subdirectories.
    }
  }

  for (const fileName of preferredFileNames) {
    const preview = filesByName.get(fileName)?.sort((a, b) => {
      const aDepth = path.relative(dirPath, a).split(path.sep).length
      const bDepth = path.relative(dirPath, b).split(path.sep).length
      return aDepth - bDepth || a.localeCompare(b)
    })[0]
    if (preview) return preview
  }
  return null
}

function registerBuiltinTemplateBundles(packages: DesignTemplatePackages): void {
  const root = firstExistingDir(candidateRepoResourceDirs(DESIGN_TEMPLATES_DIRNAME))
  if (!root) return
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    try {
      registerBuiltinTemplateBundle(path.join(root, entry.name), packages)
    } catch (error) {
      console.warn(`[Design] Failed to register builtin template bundle: ${entry.name}`, error)
    }
  }
}

function listDesignTemplates(packages: DesignTemplatePackages): DesignTemplateInfo[] {
  const templates: DesignTemplateInfo[] = []
  const root = firstExistingDir(candidateRepoResourceDirs(DESIGN_TEMPLATES_DIRNAME))
  if (root) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dirPath = path.join(root, entry.name)
      try {
        templates.push(...listBuiltinTemplateBundle(dirPath, packages))
      } catch (error) {
        console.warn(`[Design] Failed to load builtin template bundle: ${entry.name}`, error)
      }
      const skillPath = path.join(dirPath, "SKILL.md")
      if (!fs.existsSync(skillPath)) continue
      try {
        const previewPath = findDesignTemplatePreview(dirPath)
        if (!previewPath) continue
        const content = fs.readFileSync(skillPath, "utf-8")
        const fm = parseFrontmatterBlock(content)
        const name = parseSimpleYamlScalar(fm, "name") || entry.name
        const description = parseSimpleYamlScalar(fm, "description") || ""
        const mode = fm.match(/^\s*mode:\s*(.+)$/m)?.[1]?.trim() || "prototype"
        const platform = fm.match(/^\s*platform:\s*(.+)$/m)?.[1]?.trim() || null
        const scenario = fm.match(/^\s*scenario:\s*(.+)$/m)?.[1]?.trim() || "design"
        const templateMeta = readJsonFile<{ designSystemKey: string | null }>(
          path.join(dirPath, "meta.json")
        )
        templates.push({
          designSystemKey: normalizeTemplateSystemKey(
            templateMeta?.designSystemKey !== undefined
              ? templateMeta.designSystemKey
              : parseSimpleYamlScalar(fm, "designSystemKey")
          ),
          name,
          description,
          path: skillPath,
          mode,
          platform,
          scenario,
          previewHtml: fs.readFileSync(previewPath, "utf-8"),
          previewPath
        })
      } catch {
        // Ignore malformed templates.
      }
    }
  }
  try {
    templates.push(...marketLocalStore().listSelectableTemplateInfos(packages))
  } catch (error) {
    console.warn("[Design] Failed to list market selectable templates", error)
  }
  return templates.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
}

function resolveDesignLayout(input: {
  sessionId: string
  workspacePath?: string | null
  artifactPath?: string | null
  artifactPackage?: DesignArtifactPackageRef | null
}): DesignArtifactLayout {
  return resolveDesignArtifactLayout({
    ...input,
    fallbackRootDir: app.getPath("userData")
  })
}

function saveDesignArtifact(
  tabId: string,
  html: string,
  workspacePath?: string,
  metadataPatch?: Partial<DesignArtifactMetadata>,
  layoutOverride?: DesignArtifactLayout
): { success: boolean; filePath?: string; metadata?: DesignArtifactMetadata; error?: string } {
  let layout: DesignArtifactLayout
  if (layoutOverride) {
    layout = layoutOverride
  } else {
    try {
      layout = resolveDesignLayout({
        sessionId: tabId,
        workspacePath,
        artifactPackage: metadataPatch?.artifactPackage
      })
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  try {
    fs.mkdirSync(path.dirname(layout.entryFilePath), { recursive: true })
    fs.mkdirSync(path.dirname(layout.metadataPath), { recursive: true })
    backupExistingDesignArtifact(layout.entryFilePath, layout.versionsDir)
    const metadata = metadataPatch
      ? buildDesignArtifactMetadata(layout.entryFilePath, metadataPatch, layout.metadataPath)
      : undefined
    writeDesignFilesAtomically([
      ...(metadata
        ? [{ filePath: layout.metadataPath, content: JSON.stringify(metadata, null, 2) }]
        : []),
      { filePath: layout.entryFilePath, content: html }
    ])
    return { success: true, filePath: layout.entryFilePath, metadata }
  } catch (err) {
    return {
      success: false,
      filePath: layout.entryFilePath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

const V2_PACKAGE_FILES_RE =
  /^(.*)[/\\]packages[/\\](pkg_[a-zA-Z0-9_-]{4,80})[/\\]files(?:[/\\].*)?$/

function resolveMetadataPathForHtml(htmlPath: string, metadataPathOverride?: string): string {
  if (metadataPathOverride) return metadataPathOverride
  const resolved = path.resolve(htmlPath)
  const match = resolved.match(V2_PACKAGE_FILES_RE)
  if (match) return path.join(match[1], "artifact.json")
  return path.join(path.dirname(resolved), "artifact.json")
}

function resolveVersionsDirForHtml(htmlPath: string, versionsDirOverride?: string): string {
  if (versionsDirOverride) return versionsDirOverride
  const resolved = path.resolve(htmlPath)
  const match = resolved.match(V2_PACKAGE_FILES_RE)
  if (match) return path.join(match[1], "versions")
  return path.join(path.dirname(resolved), "versions")
}

function resolveDraftDirForHtml(outputFilePath: string, draftDirOverride?: string): string {
  if (draftDirOverride) return draftDirOverride
  const resolved = path.resolve(outputFilePath)
  const match = resolved.match(V2_PACKAGE_FILES_RE)
  if (match) return path.join(match[1], "drafts")
  return path.dirname(resolved)
}

function readDesignArtifactMetadata(
  htmlPath: string | undefined,
  metadataPathOverride?: string
): DesignArtifactMetadata | null {
  if (!htmlPath && !metadataPathOverride) return null
  const metadataPath = resolveMetadataPathForHtml(htmlPath ?? "", metadataPathOverride)
  try {
    if (!fs.existsSync(metadataPath) || !fs.statSync(metadataPath).isFile()) return null
    return JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as DesignArtifactMetadata
  } catch {
    return null
  }
}

function buildDesignArtifactMetadata(
  htmlPath: string,
  patch: Partial<DesignArtifactMetadata>,
  metadataPathOverride?: string
): DesignArtifactMetadata {
  const now = new Date().toISOString()
  const metadataPath = resolveMetadataPathForHtml(htmlPath, metadataPathOverride)
  const previous = readDesignArtifactMetadata(htmlPath, metadataPath)
  const next: DesignArtifactMetadata = {
    ...previous,
    ...patch,
    artifactPackage:
      patch.artifactPackage !== undefined ? patch.artifactPackage : previous?.artifactPackage,
    artifactId:
      patch.artifactId || previous?.artifactId || path.basename(path.dirname(metadataPath)),
    createdAt: previous?.createdAt || patch.createdAt || now,
    htmlPath,
    updatedAt: now
  }
  return next
}

function writeDesignArtifactMetadata(
  htmlPath: string,
  patch: Partial<DesignArtifactMetadata>,
  metadataPathOverride?: string
): DesignArtifactMetadata {
  const metadataPath = resolveMetadataPathForHtml(htmlPath, metadataPathOverride)
  const next = buildDesignArtifactMetadata(htmlPath, patch, metadataPath)
  writeDesignFilesAtomically([{ filePath: metadataPath, content: JSON.stringify(next, null, 2) }])
  return next
}

function extractDesignVariationMetadata(html: string): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = []
  for (const id of ["a", "b", "c"]) {
    const re = new RegExp(`<[^>]+id=["']variation-${id}["'][^>]*>`, "i")
    const tag = html.match(re)?.[0]
    if (!tag) continue
    const label =
      tag.match(/\bdata-label=["']([^"']+)["']/i)?.[1]?.trim() || `方案 ${id.toUpperCase()}`
    out.push({ id, label })
  }
  return out
}

function makeDesignThumbnailText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
}

function backupExistingDesignArtifact(filePath: string, versionsDirOverride?: string): void {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return
    const normalizedPath = path.resolve(filePath)
    const now = Date.now()
    const lastBackupAt = designArtifactLastBackupAt.get(normalizedPath) ?? 0
    if (now - lastBackupAt < DESIGN_ARTIFACT_VERSION_MIN_INTERVAL_MS) return
    designArtifactLastBackupAt.set(normalizedPath, now)
    const versionsDir = resolveVersionsDirForHtml(filePath, versionsDirOverride)
    fs.mkdirSync(versionsDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    fs.copyFileSync(filePath, path.join(versionsDir, `${stamp}.html`))
  } catch {
    // Backups are best-effort; saving the current artifact should still proceed.
  }
}

function resolveDesignArtifactFilePath(
  filePath: string,
  workspacePath?: string
): { filePath?: string; error?: string } {
  const workspace =
    typeof workspacePath === "string" && workspacePath.trim()
      ? workspacePath.trim()
      : app.getPath("userData")

  try {
    const workspaceRoot = path.resolve(workspace)
    if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
      return { error: `Design workspace is not available: ${workspaceRoot}` }
    }
    const artifactsRoot = path.resolve(workspaceRoot, DESIGN_ARTIFACTS_DIR)
    const resolvedFile = path.resolve(filePath)
    const normalizedArtifactsRoot = artifactsRoot.toLowerCase()
    const normalizedFile = resolvedFile.toLowerCase()
    if (
      normalizedFile !== normalizedArtifactsRoot &&
      !normalizedFile.startsWith(normalizedArtifactsRoot + path.sep)
    ) {
      return { error: `Design artifact file escaped artifact directory: ${resolvedFile}` }
    }
    return { filePath: resolvedFile }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function saveDesignArtifactFile(
  filePath: string,
  html: string,
  workspacePath?: string,
  metadataPatch?: Partial<DesignArtifactMetadata>
): { success: boolean; filePath?: string; metadata?: DesignArtifactMetadata; error?: string } {
  const resolved = resolveDesignArtifactFilePath(filePath, workspacePath)
  if (!resolved.filePath)
    return { success: false, error: resolved.error ?? "Failed to resolve design artifact file" }

  try {
    fs.mkdirSync(path.dirname(resolved.filePath), { recursive: true })
    const base = path.basename(resolved.filePath)
    const metadataPath = resolveMetadataPathForHtml(resolved.filePath)
    if (!base.startsWith(".draft-") && !base.startsWith(".source-")) {
      backupExistingDesignArtifact(resolved.filePath)
    }
    const metadata = metadataPatch
      ? buildDesignArtifactMetadata(resolved.filePath, metadataPatch, metadataPath)
      : undefined
    writeDesignFilesAtomically([
      ...(metadata ? [{ filePath: metadataPath, content: JSON.stringify(metadata, null, 2) }] : []),
      { filePath: resolved.filePath, content: html }
    ])
    return { success: true, filePath: resolved.filePath, metadata }
  } catch (err) {
    return {
      success: false,
      filePath: resolved.filePath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function readDesignArtifact(tabId: string, workspacePath?: string): DesignArtifactFileReadResult {
  let layout: DesignArtifactLayout
  try {
    layout = resolveDesignLayout({ sessionId: tabId, workspacePath })
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }

  try {
    if (!fs.existsSync(layout.entryFilePath)) {
      return {
        success: false,
        filePath: layout.entryFilePath,
        error: `Design artifact not found: ${layout.entryFilePath}`
      }
    }
    return {
      success: true,
      filePath: layout.entryFilePath,
      html: fs.readFileSync(layout.entryFilePath, "utf-8"),
      metadata: readDesignArtifactMetadata(layout.entryFilePath, layout.metadataPath)
    }
  } catch (err) {
    return {
      success: false,
      filePath: layout.entryFilePath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function readSavedDesignArtifactFile(
  filePath: string | undefined,
  workspacePath?: string
): DesignArtifactFileReadResult {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { success: false, error: "Design artifact path is empty" }
  }
  const resolved = resolveDesignArtifactFilePath(filePath, workspacePath)
  if (!resolved.filePath)
    return { success: false, error: resolved.error ?? "Failed to resolve design artifact file" }

  try {
    if (!fs.existsSync(resolved.filePath) || !fs.statSync(resolved.filePath).isFile()) {
      return {
        success: false,
        filePath: resolved.filePath,
        error: `Design artifact not found: ${resolved.filePath}`
      }
    }
    const metadataPath = resolveMetadataPathForHtml(resolved.filePath)
    return {
      success: true,
      filePath: resolved.filePath,
      html: fs.readFileSync(resolved.filePath, "utf-8"),
      metadata: readDesignArtifactMetadata(resolved.filePath, metadataPath)
    }
  } catch (err) {
    return {
      success: false,
      filePath: resolved.filePath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function readDesignArtifactFile(
  filePath: string | undefined,
  workspacePath: string
): DesignArtifactFileReadResult {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { success: false, error: "Design source artifact path is empty" }
  }

  try {
    const workspaceRoot = path.resolve(workspacePath)
    const resolvedFile = path.resolve(filePath.trim())
    const normalizedRoot = workspaceRoot.toLowerCase()
    const normalizedFile = resolvedFile.toLowerCase()
    if (
      normalizedFile !== normalizedRoot &&
      !normalizedFile.startsWith(normalizedRoot + path.sep)
    ) {
      return {
        success: false,
        filePath: resolvedFile,
        error: `Design source artifact path escaped workspace: ${resolvedFile}`
      }
    }
    if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
      return {
        success: false,
        filePath: resolvedFile,
        error: `Design source artifact not found: ${resolvedFile}`
      }
    }
    return {
      success: true,
      filePath: resolvedFile,
      html: fs.readFileSync(resolvedFile, "utf-8"),
      metadata: readDesignArtifactMetadata(resolvedFile)
    }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function readFreshDesignArtifactDraftFile(
  filePath: string | undefined,
  workspacePath: string,
  startedAtMs: number,
  wroteDraftInRun: boolean,
  requireTrackedWrite = false
): DesignArtifactFileReadResult {
  if (!filePath) return { success: false, error: "Design draft artifact path is empty" }

  const resolvedFile = path.resolve(filePath)
  if (requireTrackedWrite && !wroteDraftInRun) {
    const error = `Ignoring design draft without a tracked write in this edit run: ${resolvedFile}`
    console.warn(`[Design] ${error}`)
    return {
      success: false,
      filePath: resolvedFile,
      error
    }
  }

  if (!wroteDraftInRun) {
    try {
      const stat = fs.statSync(resolvedFile)
      if (stat.mtimeMs < startedAtMs - DESIGN_DRAFT_FRESHNESS_SKEW_MS) {
        const error = `Ignoring stale design draft artifact: ${resolvedFile}`
        console.warn(`[Design] ${error}`)
        return {
          success: false,
          filePath: resolvedFile,
          error
        }
      }
    } catch {
      // Let the normal artifact reader return the concrete not-found/access error.
    }
  }

  return readDesignArtifactFile(resolvedFile, workspacePath)
}

const activeExportRoots = new Map<string, number>()

function isExportDirActive(dirPath: string): boolean {
  const resolved = path.resolve(dirPath)
  for (const active of activeExportRoots.keys()) {
    if (active === resolved || active.startsWith(resolved + path.sep)) return true
  }
  return false
}

function acquireExportRoot(dirPath: string): () => void {
  const resolved = path.resolve(dirPath)
  activeExportRoots.set(resolved, (activeExportRoots.get(resolved) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (activeExportRoots.get(resolved) ?? 1) - 1
    if (next <= 0) {
      activeExportRoots.delete(resolved)
      designPackageService.tryCleanupRetired(resolved)
    } else {
      activeExportRoots.set(resolved, next)
    }
  }
}

const designPackageService = new DesignPackageService({
  isPackageInUse: (dir) => isExportDirActive(dir) || designAssetRegistry.isPackageInUse(dir),
  isExportInUse: isExportDirActive
})

function assertArtifactFileAvailable(filePath: string): void {
  const parts = path.resolve(filePath).split(path.sep)
  const directory = parts.lastIndexOf(DESIGN_ARTIFACTS_DIR)
  const artifactId = directory >= 0 ? parts[directory + 1] : undefined
  if (artifactId)
    designPackageService.assertSessionAvailable(artifactId.replace(/_design-main$/, ""))
}

function getDesignArtifactPackageInfo(
  filePath: string | undefined,
  workspacePath?: string,
  sessionId?: string,
  artifactPackage?: DesignArtifactPackageRef | null
): {
  success: boolean
  filePath?: string
  dirPath?: string
  entryRelativePath?: string
  relatedFileCount?: number
  isPackage?: boolean
  error?: string
} {
  if (sessionId || artifactPackage) {
    try {
      const layout = resolveDesignLayout({
        sessionId: sessionId || "session",
        workspacePath,
        artifactPath: filePath,
        artifactPackage
      })
      if (
        layout.isPackage &&
        fs.existsSync(layout.entryFilePath) &&
        fs.statSync(layout.entryFilePath).isFile()
      ) {
        return {
          success: true,
          filePath: layout.entryFilePath,
          dirPath: layout.packageRoot,
          entryRelativePath: layout.entryRelativePath,
          relatedFileCount: countPackageAssets(layout.packageRoot, layout.entryRelativePath),
          isPackage: true
        }
      }
    } catch (err) {
      if (!filePath) {
        return { success: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  }

  const artifact = readSavedDesignArtifactFile(filePath, workspacePath)
  if (!artifact.success || !artifact.filePath || !artifact.html) {
    return { success: false, error: artifact.error ?? "Design artifact not found" }
  }
  if (artifact.metadata?.artifactPackage) {
    try {
      const layout = resolveDesignLayout({
        sessionId: artifact.metadata.artifactId || sessionId || "session",
        workspacePath,
        artifactPath: artifact.filePath,
        artifactPackage: artifact.metadata.artifactPackage
      })
      if (layout.isPackage) {
        return {
          success: true,
          filePath: layout.entryFilePath,
          dirPath: layout.packageRoot,
          entryRelativePath: layout.entryRelativePath,
          relatedFileCount: countPackageAssets(layout.packageRoot, layout.entryRelativePath),
          isPackage: true
        }
      }
    } catch {
      // Fall back to legacy flat local asset inspection below.
    }
  }
  const dirPath = path.dirname(artifact.filePath)
  try {
    const relatedFileCount = Math.max(
      0,
      collectDesignEntryDependencies(dirPath, path.basename(artifact.filePath), artifact.html)
        .size - 1
    )
    return {
      success: true,
      filePath: artifact.filePath,
      dirPath,
      entryRelativePath: path.basename(artifact.filePath),
      relatedFileCount,
      isPackage: false
    }
  } catch (err) {
    return {
      success: false,
      filePath: artifact.filePath,
      dirPath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function exportDesignArtifactPackage(options: {
  filePath?: string
  workspacePath?: string
  sessionId?: string
  artifactPackage?: DesignArtifactPackageRef | null
  tweaks?: DesignTweaksState | null
  htmlOverride?: string
  suggestedName?: string
  saveDialog?: boolean
  sender?: WebContents
}): Promise<{
  success: boolean
  fileName?: string
  savedPath?: string
  canceled?: boolean
  buffer?: ArrayBuffer
  relatedFileCount?: number
  error?: string
}> {
  const info = getDesignArtifactPackageInfo(
    options.filePath,
    options.workspacePath,
    options.sessionId,
    options.artifactPackage
  )
  if (!info.success || !info.filePath || !info.dirPath) {
    return { success: false, error: info.error ?? "Design artifact not found" }
  }
  const release = acquireExportRoot(info.dirPath)
  try {
    const rawName = (options.suggestedName || path.basename(info.dirPath)).trim()
    const safeName =
      // eslint-disable-next-line no-control-regex
      rawName.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-").replace(/^-+|-+$/g, "") || "design"
    const finalHtml =
      options.tweaks || options.htmlOverride !== undefined
        ? materializeTweaks(
            options.htmlOverride ?? fs.readFileSync(info.filePath, "utf8"),
            options.tweaks
          )
        : undefined

    const allowed = info.isPackage
      ? undefined
      : collectDesignEntryDependencies(info.dirPath, path.basename(info.filePath), finalHtml)

    if (options.saveDialog) {
      const owner = options.sender ? BrowserWindow.fromWebContents(options.sender) : null
      const dialogOptions: Electron.SaveDialogOptions = {
        title: "导出设计项目包",
        defaultPath: safeName.toLowerCase().endsWith(".zip") ? safeName : `${safeName}.zip`,
        filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }]
      }
      const picked = owner
        ? await dialog.showSaveDialog(owner, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions)
      if (picked.canceled || !picked.filePath) {
        return { success: false, canceled: true }
      }
      if (!fs.existsSync(info.filePath)) {
        return { success: false, error: "当前设计包已被替换或删除，请重试" }
      }
      await writeDesignArtifactZipToFile(
        info.dirPath,
        info.filePath,
        picked.filePath,
        finalHtml,
        allowed
      )
      return {
        success: true,
        savedPath: picked.filePath,
        fileName: path.basename(picked.filePath),
        relatedFileCount: info.relatedFileCount ?? 0
      }
    }

    const zipBuffer = createDesignArtifactZip(info.dirPath, info.filePath, finalHtml, allowed)
    return {
      success: true,
      fileName: `${safeName}.zip`,
      relatedFileCount: info.relatedFileCount ?? 0,
      buffer: Uint8Array.from(zipBuffer).buffer
    }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    release()
  }
}

const DESIGN_CONTROL_TOKEN_PATTERN = String.raw`<\s*[|｜][^<>|｜\s][^<>]{0,80}[|｜]\s*>`
const DESIGN_CONTROL_TOKEN_RE = new RegExp(DESIGN_CONTROL_TOKEN_PATTERN, "gi")
const DESIGN_VARIATION_STRUCTURE_CHECK_JS = `(() => {
  const out = [];
  const a = document.getElementById('variation-a');
  const b = document.getElementById('variation-b');
  if (a || b) {
    if (!a) out.push('缺少 #variation-a。两个方案必须分别是 body 的直接子元素。');
    if (!b) out.push('缺少 #variation-b。两个方案必须分别是 body 的直接子元素。');
    if (a && a.parentElement !== document.body) out.push('#variation-a 不是 body 的直接子元素，可能被包在其他容器中。');
    if (b && b.parentElement !== document.body) out.push('#variation-b 不是 body 的直接子元素，通常说明 Variation A 没有正确闭合或两个方案互相嵌套。');
    if (a && b && (a.contains(b) || b.contains(a))) out.push('variation-a 和 variation-b 发生嵌套。请先完整闭合 Variation A，再开始 Variation B。');
  }
  return out;
})()`

function countDesignVariationOpenTags(html: string, id: "a" | "b"): number {
  const re = new RegExp(`<div[^>]*\\sid=["']variation-${id}["'][^>]*>`, "gi")
  return html.match(re)?.length ?? 0
}

function validateDesignArtifactSourceStructure(html: string): DesignBrowserValidationIssue[] {
  const issues: DesignBrowserValidationIssue[] = tweakSourceDiagnostics(html).map((issue) => ({
    type: "structure",
    ...issue
  }))
  const tokens = Array.from(html.matchAll(DESIGN_CONTROL_TOKEN_RE))
    .map((match) => match[0])
    .slice(0, 5)
  if (tokens.length > 0) {
    issues.push({
      type: "structure",
      message: `HTML 中包含模型控制 token：${tokens.join(", ")}。请移除这些 token，并重新生成完整的变体结构。`
    })
  }

  for (const id of ["a", "b"] as const) {
    const count = countDesignVariationOpenTags(html, id)
    if (count > 1) {
      issues.push({
        type: "structure",
        message: `#variation-${id} 出现 ${count} 次。每个 variation id 只能出现一次，请移除重复结构并保留一个完整方案。`
      })
    }
  }

  return issues
}

function normalizeDesignValidationMessages(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
}

function waitForDesignBrowserValidation(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createDesignAbortError())
      return
    }

    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timeout)
      reject(createDesignAbortError())
    }

    signal.addEventListener("abort", onAbort, { once: true })
  })
}

async function validateDesignArtifactInHiddenBrowser(
  filePath: string,
  signal: AbortSignal,
  options: {
    onRetry?: () => void
    originalSource?: string
    fullChecks?: boolean
    loadUrl?: string
    sourceHtml?: string
    pageImages?: DesignImageCheck[]
  } = {}
): Promise<DesignBrowserValidationResult> {
  return validateDesignBrowserWithRetry(
    () => validateDesignArtifactBrowserAttempt(filePath, signal, options),
    signal,
    options.onRetry
  )
}

async function validateDesignArtifactBrowserAttempt(
  filePath: string,
  signal: AbortSignal,
  options: {
    originalSource?: string
    fullChecks?: boolean
    loadUrl?: string
    sourceHtml?: string
    pageImages?: DesignImageCheck[]
  } = {}
): Promise<DesignBrowserValidationResult> {
  const { originalSource, fullChecks = false, loadUrl } = options
  const sourceHtml =
    options.sourceHtml ??
    (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()
      ? fs.readFileSync(filePath, "utf-8")
      : "")
  const issues: DesignBrowserValidationIssue[] = validateDesignArtifactSourceStructure(
    originalSource ?? sourceHtml
  )
  let validationWindow: BrowserWindow | null = null

  try {
    if (signal.aborted) throw createDesignAbortError()
    const partition = loadUrl?.startsWith(`${DESIGN_ASSET_SCHEME}://`)
      ? `design-validate-${crypto.randomUUID()}`
      : undefined
    validationWindow = new BrowserWindow({
      width: 1440,
      height: 1000,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        ...(partition ? { partition } : {})
      }
    })

    const webContents = validationWindow.webContents
    if (partition) {
      registerDesignAssetProtocolOnSession(webContents.session)
    }
    webContents.on("will-navigate", (event) => event.preventDefault())
    webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    webContents.on(
      "console-message",
      (details, legacyLevel, legacyMessage, legacyLine, legacySourceId) => {
        const eventDetails = details as unknown as {
          level?: unknown
          message?: unknown
          lineNumber?: unknown
          sourceId?: unknown
        }
        const level =
          typeof eventDetails.level === "string"
            ? eventDetails.level
            : legacyLevel === 3
              ? "error"
              : ""
        if (level !== "error") return
        const message =
          typeof eventDetails.message === "string" ? eventDetails.message : legacyMessage
        if (!message) return
        const runtimeIssue = parseDesignBrowserRuntimeIssue(message, {
          source:
            typeof eventDetails.sourceId === "string" ? eventDetails.sourceId : legacySourceId,
          line: typeof eventDetails.lineNumber === "number" ? eventDetails.lineNumber : legacyLine
        })
        if (runtimeIssue) issues.push(runtimeIssue)
      }
    )
    webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (isMainFrame === false) return
        if (errorCode === -3) return
        issues.push({
          type: "load",
          message: `${errorDescription || "页面加载失败"} (${errorCode})`,
          source: validatedURL
        })
      }
    )
    webContents.on("render-process-gone", (_event, details) => {
      issues.push({
        type: "crash",
        message: `渲染进程退出：${details.reason}${details.exitCode !== undefined ? ` (${details.exitCode})` : ""}`
      })
    })

    return await runBoundedDesignValidation({
      signal,
      issues,
      timeoutMs: DESIGN_BROWSER_VALIDATION_TIMEOUT_MS,
      load: () =>
        loadUrl ? validationWindow!.loadURL(loadUrl) : validationWindow!.loadFile(filePath),
      close: () => {
        if (validationWindow && !validationWindow.isDestroyed()) validationWindow.destroy()
      },
      inspect: async () => {
        await waitForDesignBrowserValidation(DESIGN_BROWSER_VALIDATION_SETTLE_MS, signal)
        const structureMessages = await webContents.executeJavaScript(
          DESIGN_VARIATION_STRUCTURE_CHECK_JS,
          true
        )
        const tweakMessages = await webContents.executeJavaScript(
          readTweakDeclaration(sourceHtml)
            ? "typeof window.__designValidateTweaks === 'function' ? window.__designValidateTweaks() : ['Tweaks runtime 未成功初始化']"
            : "[]",
          true
        )
        for (const message of normalizeDesignValidationMessages(tweakMessages))
          issues.push({ type: "structure", message })
        for (const message of normalizeDesignValidationMessages(structureMessages)) {
          issues.push({ type: "structure", message })
        }
        if (options.pageImages?.length) {
          for (const message of await inspectDesignPageImages(webContents, options.pageImages)) {
            issues.push({ type: "structure", message })
          }
        }
        if (fullChecks) {
          const probeIssues = (await webContents.executeJavaScript(
            `(${designGenerationBrowserProbe.toString()})()`,
            true
          )) as DesignBrowserValidationIssue[]
          issues.push(...probeIssues)
        }
      }
    })
  } catch (error) {
    if (signal.aborted) throw error
    issues.push({
      type: "load",
      message: `无法启动浏览器校验：${error instanceof Error ? error.message : String(error)}`
    })
    return { ok: false, issues }
  } finally {
    if (validationWindow && !validationWindow.isDestroyed()) {
      validationWindow.destroy()
    }
  }
}

function sameResolvedFilePath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
}

function writeDesignArtifactSourceSnapshot(
  outputFilePath: string,
  html: string,
  draftDirOverride?: string
): DesignArtifactFileReadResult {
  try {
    if (!html.trim()) return { success: false, error: "Design source snapshot content is empty" }
    const dir = resolveDraftDirForHtml(outputFilePath, draftDirOverride)
    fs.mkdirSync(dir, { recursive: true })
    const snapshotPath = path.join(dir, `.source-${Date.now()}.html`)
    fs.writeFileSync(snapshotPath, html, "utf-8")
    return { success: true, filePath: snapshotPath, html }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function makeDesignArtifactDraftPath(outputFilePath: string, draftDirOverride?: string): string {
  const dir = resolveDraftDirForHtml(outputFilePath, draftDirOverride)
  fs.mkdirSync(dir, { recursive: true })
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  return path.join(dir, `.draft-${unique}.html`)
}

function prepareDesignArtifact(
  tabId: string,
  workspacePath?: string,
  artifactPackage?: DesignArtifactPackageRef | null,
  artifactPath?: string | null
): { filePath?: string; layout?: DesignArtifactLayout; error?: string } {
  try {
    const layout = resolveDesignLayout({
      sessionId: tabId,
      workspacePath,
      artifactPackage,
      artifactPath
    })
    fs.mkdirSync(path.dirname(layout.entryFilePath), { recursive: true })
    fs.mkdirSync(layout.draftDir, { recursive: true })
    return { filePath: layout.entryFilePath, layout }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function sanitizeDesignContextName(name: string): string {
  const trimmed = String(name || "").trim()
  // File names must exclude ASCII control characters as well as reserved punctuation.
  // eslint-disable-next-line no-control-regex
  const normalized = trimmed.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
  return (normalized || "file").slice(0, 120)
}

function resolveDesignContextDir(
  workspacePath: string | undefined,
  designSessionId: string | undefined,
  kind: "attachments" | "code"
): { dirPath?: string; error?: string } {
  const workspace =
    typeof workspacePath === "string" && workspacePath.trim()
      ? workspacePath.trim()
      : app.getPath("userData")
  const safeSessionId = makeSafeDesignId(designSessionId || "session")

  try {
    const workspaceRoot = path.resolve(workspace)
    if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
      return { error: `Design workspace is not available: ${workspaceRoot}` }
    }

    const contextDir = path.resolve(
      workspaceRoot,
      DESIGN_ARTIFACTS_DIR,
      safeSessionId,
      "context",
      kind
    )
    const normalizedRoot = workspaceRoot.toLowerCase()
    const normalizedContext = contextDir.toLowerCase()
    if (
      normalizedContext !== normalizedRoot &&
      !normalizedContext.startsWith(normalizedRoot + path.sep)
    ) {
      return { error: `Design context path escaped workspace: ${contextDir}` }
    }
    return { dirPath: contextDir }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

async function syncDesignContextFiles(params: DesignContextFilesSyncParams): Promise<{
  success: boolean
  dirPath?: string
  files?: Array<{ sourcePath: string; targetPath: string; filename: string }>
  error?: string
}> {
  const resolvedDir = resolveDesignContextDir(
    params.workspacePath,
    params.designSessionId,
    params.kind
  )
  if (!resolvedDir.dirPath) {
    return {
      success: false,
      error: resolvedDir.error ?? "Failed to resolve design context directory"
    }
  }

  try {
    fs.mkdirSync(resolvedDir.dirPath, { recursive: true })
    const copied: Array<{ sourcePath: string; targetPath: string; filename: string }> = []
    const usedNames = new Set<string>()

    for (const item of params.files) {
      const rawName = typeof item.filename === "string" ? item.filename.trim() : ""
      const sourcePath = typeof item.sourcePath === "string" ? item.sourcePath.trim() : ""
      const attachmentId = typeof item.attachmentId === "string" ? item.attachmentId : ""
      const attachmentScope = item.attachmentScope
      const content = typeof item.content === "string" ? item.content : null
      if (!rawName) continue

      const parsed = path.parse(sanitizeDesignContextName(rawName))
      const baseName = parsed.name || "file"
      const ext = parsed.ext || path.extname(sourcePath || rawName)
      let candidate = `${baseName}${ext}`
      let suffix = 1
      while (usedNames.has(candidate.toLowerCase())) {
        candidate = `${baseName}_${suffix}${ext}`
        suffix += 1
      }
      usedNames.add(candidate.toLowerCase())

      const targetPath = path.join(resolvedDir.dirPath, candidate)
      if (content !== null) {
        fs.writeFileSync(targetPath, content, "utf-8")
        copied.push({ sourcePath: sourcePath || candidate, targetPath, filename: candidate })
        continue
      }

      if (attachmentId && attachmentScope === "design") {
        const source = await readDesignAttachmentSource({ kind: "design", id: params.designSessionId! }, attachmentId)
        fs.writeFileSync(targetPath, source)
        copied.push({ sourcePath: `design-attachment:${attachmentId}`, targetPath, filename: candidate })
        continue
      }
      if (!sourcePath) continue
      // Legacy callers may still send a session-authorized path. New Design attachments
      // must use attachmentId so a renderer cannot make the main process read arbitrary files.
      const resolvedSource = path.resolve(sourcePath)
      if (!fs.existsSync(resolvedSource) || !fs.statSync(resolvedSource).isFile()) continue
      fs.copyFileSync(resolvedSource, targetPath)
      copied.push({ sourcePath: resolvedSource, targetPath, filename: candidate })
    }

    return { success: true, dirPath: resolvedDir.dirPath, files: copied }
  } catch (err) {
    return {
      success: false,
      dirPath: resolvedDir.dirPath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function buildDesignArtifactInstruction(
  filePath: string,
  exists: boolean,
  sourceFilePath?: string
): string {
  return (
    `\n\n---\nDESIGN ARTIFACT FILE\n` +
    (sourceFilePath
      ? `Read the current design source artifact first with read_file using offset=0 and limit=${READ_FILE_DEFAULT_LIMIT}. If more lines are available, continue from the offset returned by the tool until the relevant HTML structure is understood:\n${sourceFilePath}\n\n`
      : "") +
    `Write the new complete standalone HTML artifact to this exact absolute output file path:\n${filePath}\n\n` +
    `${exists ? `The output artifact already exists. Before editing it, read it with read_file using offset=0 and limit=${READ_FILE_DEFAULT_LIMIT}. If more lines are available, continue from the offset returned by the tool until the relevant HTML structure is understood.` : "The output artifact does not exist yet. Create it with write_file."}\n` +
    `If a source artifact path is provided, use it only as input/reference and write the updated complete HTML to the output file path above. ` +
    `Use write_file for a new output artifact, or edit_file only if the output file already exists. ` +
    `When calling filesystem tools, use the exact argument names required by the tools: ` +
    `read_file({ file_path, offset, limit }), write_file({ file_path, content }), and edit_file({ file_path, old_string, new_string, replace_all }). ` +
    `Every read_file call MUST include a non-empty string file_path. For HTML artifacts, uploaded HTML/context files, selected SKILL.md files, or any file you must understand before editing, read_file MUST also include numeric offset and limit. ` +
    `If you do not have an exact file path, skip that optional read; never call read_file with an omitted, undefined, empty, placeholder, or guessed file_path. ` +
    `Never use placeholder paths such as TD_PATH, TBD_PATH, OUTPUT_PATH, FILE_PATH, <path>, or [path]. Use only the exact absolute paths printed in this instruction or paths returned by tools. ` +
    `Do not use path, filePath, targetPath, input, params, arguments, oldString, newString, oldText, newText, replace, or replacement as tool argument names. ` +
    `Do not wrap tool arguments inside another object. The top-level tool arguments must exactly match the tool schema. ` +
    `Do not assume write_file has a content-size limit, and do not claim the file is being truncated unless the write_file tool result explicitly reports that exact error. ` +
    `A read_file result like "[Lines 1-145 of 300. Use offset=145 to read more.]" or "[More content is available after line 145; use offset=145 to read more.]" means pagination, not truncation. Continue with the instructed offset when more context is needed; do not delete or rebuild a file just because read_file returned a page of lines. If the result says output was truncated within a long line, use a targeted read/search or analysis-only formatting command instead of rewriting the file. ` +
    `Use write_file only for the first creation of a non-existent output artifact. After any successful write_file to the output path, all later changes to that same path must use edit_file. If write_file reports that the file already exists, do not retry write_file and do not claim the file was deleted; read_file the existing output path, then use edit_file to replace the current content or temporary markers. ` +
    `Follow the progressive HTML protocol. For substantial pages, write a small closed scaffold first with data-design-build="building" and stable data-design-section IDs plus data-design-pending placeholders. Then fill logical sections, first-screen first, with edit_file. Remove every pending/building marker before finishing. For example: first call write_file with BOTH required fields exactly as write_file({ file_path: "${filePath}", content: "<!DOCTYPE html>...unique insertion markers...</html>" }), then call edit_file repeatedly with ALL required fields exactly as edit_file({ file_path: "${filePath}", old_string: "UNIQUE_MARKER", new_string: "HTML chunk plus next marker", replace_all: false }), then remove every temporary marker before finishing. ` +
    `Every write_file call MUST include a non-empty string file_path and content. Every edit_file call MUST include non-empty string file_path, old_string, and new_string. ` +
    `To verify the artifact after writing, use read_file({ file_path: "${filePath}", offset: 0, limit: ${READ_FILE_DEFAULT_LIMIT} }) and continue with later offsets if needed; do not use shell commands for verification. ` +
    `If a tool call fails with "Invalid tool arguments", retry the same filesystem operation using the exact schema above; do not switch to execute/bash/shell/Python. ` +
    `You may use subagents only for reading or analyzing reference materials. Do not delegate final artifact writing, chunk insertion, artifact verification, or filesystem recovery to a subagent; the main Design agent must perform those steps directly with read_file/write_file/edit_file. ` +
    `Do not use execute/bash/shell/Python commands to create, overwrite, append, encode, decode, redirect, copy, or move the final design artifact. ` +
    `Do not paste the full HTML into the final chat response. After the file is updated, respond with only a brief summary of what changed. ` +
    `The host application will read and render the HTML from this file.`
  )
}

export function parseDesignStageMinusOneOutputMode(answer: unknown): "insight-and-solution" | "insight-only" | "solution-only" {
  const raw = answer && typeof answer === "object"
    ? ((answer as Record<string, unknown>).mode ?? (answer as Record<string, unknown>).output_mode)
    : answer
  return parseInsightSolutionMode(raw)
}

function readStageMinusOneOutputMode(checkpoint: { status?: string; answer?: unknown } | null | undefined) {
  if (!checkpoint || checkpoint.status !== "answered") return undefined
  return parseDesignStageMinusOneOutputMode(checkpoint.answer)
}

export function buildGroupPackageArtifactInstruction(
  stage: PrivateGroupStage,
  executionPlan?: DesignExecutionPlan
): string {
  const entry = path.join(stage.routesRoot, "index.html")
  const hostOwnsStageMinusOne = executionPlan?.stageMinusOneOwner === "host"
  const hostOwnsStageTwo = executionPlan?.stageTwoOwner === "host"
  const stageMinusOneContract = hostOwnsStageMinusOne
    ? `The host has completed the Stage -1 output-mode question. The normalized output mode is ${executionPlan?.stageMinusOneMode ?? "insight-and-solution"}. Do not ask that question again. `
    : `Stage -1 is skill-owned for this run. You may use request_user_input, or its AskUserQuestion compatibility alias, for your own output-mode questions. `
  const stageTwoContract = hostOwnsStageTwo
    ? "The host owns Stage 2 page selection when it is enabled. Do not ask the user to select solution pages again. "
    : "Stage 2 is skill-owned for this run. You may use request_user_input, or its AskUserQuestion compatibility alias, for your own page-selection questions. "
  const pageSelectionFlow = hostOwnsStageTwo
    ? "ask Stage 2 before discarding any unselected solution page"
    : "keep page selection inside the skill-owned workflow"
  return (
    `\n\n---\nHOST GROUP-PACKAGE STAGING CONTRACT\n` +
    `The host-owned private staging root is exactly:\n${stage.root}\n` +
    `Write solution HTML pages below ${stage.routesRoot}, operation-guide HTML pages below ${stage.guideRoot}, and insight HTML pages below ${stage.insightRoot}. ` +
    `Write optional Markdown deliverables below ${stage.deliverablesRoot}. ` +
    `Use relative route names ending in .html. The host will discover every staged HTML page, preserve insight pages, ` +
    `${pageSelectionFlow}, run static and browser checks, and commit only kept pages.\n` +
    stageMinusOneContract +
    stageTwoContract +
    `Keep screen pages as pure product UI. Put operation or interaction instructions only in guide pages unless the execution plan explicitly allows guide content for a help or documentation product. ` +
    `Add data-design-page-role="screen", "guide" or "insight" to each page so the host can validate the route role. ` +
    `For a multi-page request, create at least two distinct solution pages with stable sibling routes and working relative links between them. ` +
    `For a single solution page, use this exact entry path:\n${entry}\n` +
    `All writes must stay under the exact staging root. Do not write to the source workspace, use CDN or crossorigin resources, ` +
    `or expose internal paths in page content. Use write_file/edit_file with absolute paths and complete standalone HTML documents.`
  )
}

export function copyStagedPackageFiles(
  stage: PrivateGroupStage,
  destinationRoot: string,
  keptHtmlPaths: ReadonlySet<string>
): void {
  const dependencyClosure = new Set<string>(keptHtmlPaths)
  const keptPageDirectories = [...keptHtmlPaths].map((htmlPath) => path.posix.dirname(htmlPath))
  for (const htmlPath of keptHtmlPaths) {
    const absolute = path.join(stage.root, ...htmlPath.split("/"))
    if (!fs.existsSync(absolute)) continue
    const html = fs.readFileSync(absolute, "utf8")
    for (const dependency of collectDesignEntryDependencies(stage.root, htmlPath, html))
      dependencyClosure.add(dependency)
  }
  const isKeptDynamicAsset = (relative: string): boolean => {
    const normalized = relative.replace(/\\/g, "/")
    if (normalized.startsWith("assets/") || normalized.startsWith("guide/") || normalized.startsWith("insight/")) return true
    return keptPageDirectories.some((directory) =>
      directory !== "routes" &&
      directory !== "." &&
      normalized.startsWith(`${directory}/`)
    ) || normalized.startsWith("routes/assets/")
  }
  const copy = (sourceDir: string, relativeDir: string) => {
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      const source = path.join(sourceDir, entry.name)
      const destination = path.join(destinationRoot, ...relative.split("/"))
      if (entry.isSymbolicLink()) throw new Error(`分组包资源不可为符号链接：${relative}`)
      if (entry.isDirectory()) {
        copy(source, relative)
        continue
      }
      if (!entry.isFile() || /\.md$/i.test(relative) || relative === ".design-group-stage.json") continue
      const isHtml = /\.html?$/i.test(relative)
      if (isHtml && !keptHtmlPaths.has(relative)) continue
      if (!isHtml && !dependencyClosure.has(relative) && !isKeptDynamicAsset(relative)) continue
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.copyFileSync(source, destination)
    }
  }
  fs.mkdirSync(destinationRoot, { recursive: true })
  copy(stage.root, "")
}

function getSerializedClassName(msg: Record<string, unknown>): string {
  const classId: string[] = Array.isArray(msg.id) ? (msg.id as string[]) : []
  return classId[classId.length - 1] ?? ""
}

interface AccumulatedDesignToolCall {
  id: string
  name: string
  argsText: string
}

type NormalizedDesignToolCall = { id?: string; name?: string; args?: Record<string, unknown> }

function normalizeDesignToolName(name: string | undefined): string | undefined {
  return name === "AskUserQuestion" ? "request_user_input" : name
}

const DESIGN_PLACEHOLDER_FILE_PATH_RE =
  /^(?:TD_PATH|TBD_PATH|TODO_PATH|OUTPUT_PATH|ARTIFACT_PATH|FILE_PATH|PATH|<[^>]+>|\[[^\]]+\])$/i
const DESIGN_TOOL_MESSAGE_ERROR_RE =
  /(?:^|\n)\s*(?:Error\b|Cannot\b|Failed\b|Invalid\b|String not found\b|Multiple occurrences found\b|\[Hook blocked\])/i

function truncateDesignToolString(value: string, limit = 500): string {
  return value.length > limit
    ? `${value.slice(0, limit)}... [truncated ${value.length - limit} chars]`
    : value
}

function isPlaceholderDesignFilePath(rawPath: string): boolean {
  return DESIGN_PLACEHOLDER_FILE_PATH_RE.test(rawPath.trim())
}

function normalizeDesignHtmlForChangeCheck(html: string): string {
  return html
    .replace(/<base\b[^>]*>\s*/gi, "")
    .replace(/\sdata-inline-from=(["'])[^"']*\1/gi, "")
    .replace(/>\s+</g, "><")
    .trim()
}

function isSameDesignHtml(left: string | undefined, right: string | undefined): boolean {
  if (!left?.trim() || !right?.trim()) return false
  return normalizeDesignHtmlForChangeCheck(left) === normalizeDesignHtmlForChangeCheck(right)
}

function sanitizeDesignToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      const isLargeTextArg = key === "content" || key === "old_string" || key === "new_string"
      sanitized[key] = isLargeTextArg ? `[${value.length} chars]` : truncateDesignToolString(value)
      continue
    }
    sanitized[key] = value
  }
  return sanitized
}

function parseDesignToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return sanitizeDesignToolArgs(raw as Record<string, unknown>)
  }
  if (typeof raw !== "string" || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return sanitizeDesignToolArgs(parsed as Record<string, unknown>)
    }
  } catch {
    // Streaming tool-call args are often incomplete JSON until the final chunk.
  }
  return {}
}

function normalizeToolCalls(raw: unknown): NormalizedDesignToolCall[] {
  if (!Array.isArray(raw)) return []
  const normalized: NormalizedDesignToolCall[] = []
  for (const toolCall of raw) {
    if (!toolCall || typeof toolCall !== "object") continue
    const item = toolCall as {
      id?: unknown
      name?: unknown
      args?: unknown
      function?: { name?: unknown; arguments?: unknown }
    }
    const rawArgs = item.args ?? item.function?.arguments
    normalized.push({
      id: typeof item.id === "string" ? item.id : undefined,
      name:
        typeof item.name === "string"
          ? item.name
          : typeof item.function?.name === "string"
            ? item.function.name
            : undefined,
      args: parseDesignToolArgs(rawArgs)
    })
  }
  return normalized
}

function normalizeToolCallChunks(
  raw: unknown,
  accumulatedById: Map<string, AccumulatedDesignToolCall>,
  scope = "stream"
): NormalizedDesignToolCall[] {
  if (!Array.isArray(raw)) return []
  const normalized: NormalizedDesignToolCall[] = []

  for (let index = 0; index < raw.length; index++) {
    const chunk = raw[index]
    if (!chunk || typeof chunk !== "object") continue
    const item = chunk as { id?: unknown; name?: unknown; args?: unknown; index?: unknown }
    const toolCallId =
      typeof item.id === "string" && item.id
        ? item.id
        : `streaming-tool-call:${scope}:${typeof item.index === "number" ? item.index : index}`

    let accumulated = accumulatedById.get(toolCallId)
    if (!accumulated) {
      accumulated = { id: toolCallId, name: "", argsText: "" }
      accumulatedById.set(toolCallId, accumulated)
    }

    if (typeof item.name === "string" && item.name) {
      accumulated.name = item.name
    }
    if (typeof item.args === "string") {
      accumulated.argsText += item.args
    } else if (item.args && typeof item.args === "object" && !Array.isArray(item.args)) {
      accumulated.argsText = JSON.stringify(item.args)
    }

    if (!accumulated.name) continue
    normalized.push({
      id: accumulated.id,
      name: accumulated.name,
      args: parseDesignToolArgs(accumulated.argsText)
    })
  }

  return normalized
}

function getAdditionalKwargsToolCalls(kwargs: Record<string, unknown>): unknown {
  const additionalKwargs = kwargs.additional_kwargs
  if (!additionalKwargs || typeof additionalKwargs !== "object" || Array.isArray(additionalKwargs))
    return undefined
  return (additionalKwargs as Record<string, unknown>).tool_calls
}

function getReadFilePath(args: Record<string, unknown> | undefined): string {
  if (!args) return ""
  return (
    (typeof args.path === "string" && args.path) ||
    (typeof args.file_path === "string" && args.file_path) ||
    ""
  )
}

const HTTP_STATUS_IN_MESSAGE_RE = /\b(4\d{2}|5\d{2})\b/

function getModelHttpStatusCode(error: unknown): number | null {
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status
    if (typeof status === "number") return status

    const response = (error as { response?: unknown }).response
    if (response && typeof response === "object") {
      const responseStatus = (response as { status?: unknown }).status
      if (typeof responseStatus === "number") return responseStatus
    }
  }

  const message = error instanceof Error ? error.message : String(error ?? "")
  const match = HTTP_STATUS_IN_MESSAGE_RE.exec(message)
  return match ? Number.parseInt(match[1], 10) : null
}

function isToolMessageError(kwargs: Record<string, unknown>): boolean {
  const content = extractTextContent(kwargs.content)
  return (
    kwargs.status === "error" ||
    kwargs.is_error === true ||
    (kwargs.additional_kwargs as Record<string, unknown> | undefined)?.is_error === true ||
    DESIGN_TOOL_MESSAGE_ERROR_RE.test(content)
  )
}

function isPlaceholderDesignFileToolCall(toolCall: {
  name?: string
  args?: Record<string, unknown>
}): boolean {
  if (
    toolCall.name !== "read_file" &&
    toolCall.name !== "write_file" &&
    toolCall.name !== "edit_file"
  )
    return false
  const rawPath = toolCall.args?.file_path ?? toolCall.args?.path
  return typeof rawPath === "string" && isPlaceholderDesignFilePath(rawPath)
}

function validateDesignSkillFile(skillPath: string): {
  resolvedPath?: string
  sizeBytes?: number
  error?: string
} {
  try {
    const resolvedPath = path.resolve(skillPath)
    if (!fs.existsSync(resolvedPath)) return { error: `Skill file not found: ${skillPath}` }
    const stat = fs.statSync(resolvedPath)
    if (!stat.isFile()) return { error: `Skill path is not a file: ${skillPath}` }
    if (path.basename(resolvedPath) !== "SKILL.md")
      return { error: `Skill path must point to SKILL.md: ${skillPath}` }
    const realSkillPath = fs.realpathSync(resolvedPath)
    const roots = [
      ...getSkillsSources(),
      ...getEnabledPluginSkillSourceMetadata().map((source) => source.sourceDir),
      ...candidateRepoResourceDirs(DESIGN_TEMPLATES_DIRNAME)
    ]
    const enabledRoot = roots.some((root) => {
      try {
        const realRoot = fs.realpathSync(root)
        return realSkillPath === realRoot || realSkillPath.startsWith(realRoot + path.sep)
      } catch {
        return false
      }
    })
    if (!enabledRoot) return { error: `Selected skill is outside enabled skill sources: ${skillPath}` }
    const allowedTemplateRoot = firstExistingDir(
      candidateRepoResourceDirs(DESIGN_TEMPLATES_DIRNAME)
    )
    if (allowedTemplateRoot) {
      const normalizedRoot = path.resolve(allowedTemplateRoot).toLowerCase()
      const normalizedSkill = resolvedPath.toLowerCase()
      if (
        normalizedSkill === normalizedRoot ||
        normalizedSkill.startsWith(normalizedRoot + path.sep)
      ) {
        return { resolvedPath: realSkillPath, sizeBytes: stat.size }
      }
    }
    return { resolvedPath: realSkillPath, sizeBytes: stat.size }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function resolveHostDesignSkillReference(raw: unknown, draft?: DesignSkillReference | null): DesignSkillReference | null {
  const normalized = normalizeDesignSkillReference(raw, draft)
  if (!normalized) return null
  const checked = validateDesignSkillFile(normalized.path ?? "")
  if (checked.error || !checked.resolvedPath) {
    // Renderer/model supplied capability metadata is never authoritative. If the
    // host cannot read the selected SKILL.md, drop the declaration entirely.
    const { capabilities: _untrustedCapabilities, ...withoutCapabilities } = normalized
    void _untrustedCapabilities
    return withoutCapabilities
  }
  return {
    ...normalized,
    capabilities: resolveDesignSkillCapabilities(checked.resolvedPath)
  }
}

function buildSelectedDesignSkillContext(skillName: string, skillPath: string): string {
  const stat = fs.statSync(skillPath)
  const maxBytes = 2 * 1024 * 1024
  if (stat.size > maxBytes) throw new Error(`Selected SKILL.md exceeds the ${maxBytes} byte limit`)
  const content = fs.readFileSync(skillPath, "utf8")
  const contentHash = createHash("sha256").update(content).digest("hex")
  return (
    `\n\n---\n[Selected Design Skill: ${skillName}]\n` +
    `The host has loaded the complete selected SKILL.md before this run. Follow its instructions directly and use read_file only for supporting files referenced by the skill.\n` +
    `Selected skill path: ${skillPath}\nContent SHA-256: ${contentHash}\n\n` +
    `${content}\n\n` +
    `If the SKILL.md references supporting files, read only the files needed for this request. The host execution plan selects the artifact format. Apply host security and path rules while preserving the skill's declared page structure, dependencies and workflow.\n` +
    `Any user-visible progress notes or summaries you emit while using this skill must be written in Chinese.`
  )
}

function buildSelectedDesignSystemContext(designSystemId: string | undefined): string {
  const selected = getDesignSystemById(designSystemId)
  if (!selected.info || !selected.content) return ""
  const system =
    `\n\n---\n[Active Design System: ${selected.info.name}]\n` +
    "The user selected this DESIGN.md for the current Design request. Treat it as the authoritative visual system for palette, typography, spacing, layout, components, motion and anti-patterns. Do not ask for another visual direction unless the user explicitly asks to switch.\n"
  return (
    system +
    `Because the selected design system already fixes the visual direction, use one canonical visual direction across the declared artifact pages. Do NOT generate A/B variations, do NOT create elements with id="variation-a" or id="variation-b", and do NOT present alternative versions.\n` +
    `Design system path: ${selected.info.path}\n\n` +
    selected.content +
    `\n\nWhen generating HTML, bind the design-system tokens to :root CSS variables and keep visible user-facing text in Chinese unless the user's product copy requires another language.`
  )
}

function createDesignRuntime(options: Parameters<typeof createAgentRuntime>[0]) {
  return createAgentRuntime({
    noSchedulerTool: true,
    noSkillEvolutionTool: true,
    enableAgentsPrompt: false,
    maxRetryAttempts: DESIGN_MODEL_MAX_RETRY_ATTEMPTS,
    ...options,
    noDesignCapabilityTools: true
  })
}

function buildDesignModelRetryHooks(
  send: (data: object) => void,
  onHttpAttempt?: ModelRetryHooks["onHttpAttempt"]
): ModelRetryHooks {
  const sendRetry = (info: ModelRetryInfo): void => send({ type: "model_retry", ...info })
  return {
    ...(onHttpAttempt ? { onHttpAttempt } : {}),
    onRetry: sendRetry,
    onRetryStart: sendRetry,
    onRetrySuccess: () => {
      send({ type: "model_retry_clear" })
    }
  }
}

function createDesignAbortError(): Error {
  const error = new Error("Aborted")
  error.name = "AbortError"
  return error
}

function sleepDesignRetryDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createDesignAbortError())
      return
    }

    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timeout)
      reject(createDesignAbortError())
    }

    signal.addEventListener("abort", onAbort, { once: true })
  })
}

// ─────────────────────────────────────────────────────────
// IPC Registration
// ─────────────────────────────────────────────────────────

export function registerDesignHandlers(
  isCanvasOwner?: (window: BrowserWindow) => boolean,
  getAttachmentWindow?: () => BrowserWindow | null
): {
  capabilities: DesignCapabilityService
  capturePreviewPath(owner: number, id: string): string | undefined
  readRequirementDesignPage: ReturnType<typeof createRequirementDesignReader>["read"]
  inspectRequirementDesignPage: ReturnType<typeof createRequirementDesignReader>["inspect"]
  guardRequirementWorkspaceDeletion(root: string): () => void
  shutdownCanvas(): Promise<void>
} {
  const packageCommits = new WeakMap<
    WebContents,
    Map<
      string,
      {
        defaultTitle: string | undefined
        fingerprint: string
        result: ReturnType<typeof commitImportPackage>
        expiresAt: number
      }
    >
  >()
  const watchedAssetOwners = new WeakSet<WebContents>()
  const packagePickers = new Map<number, Map<string, AbortController>>()
  let invalidateDesignGateWindow = (windowId: number): void => {
    void windowId
  }
  const watchAssetOwner = (sender: WebContents | undefined): number => {
    if (!sender || sender.isDestroyed()) return 0
    const ownerId = sender.id
    if (!watchedAssetOwners.has(sender)) {
      watchedAssetOwners.add(sender)
      const cleanup = () => {
        for (const picker of packagePickers.get(ownerId)?.values() ?? []) picker.abort()
        packageCommits.delete(sender)
        designAssetRegistry.revokeOwner(ownerId)
        invalidateDesignGateWindow(ownerId)
        packageScopes.delete(sender)
        void designPackageService
          .cancelOwner(ownerId)
          .finally(() => workspaces.releaseOwner(ownerId))
      }
      sender.once("destroyed", cleanup)
      sender.on("render-process-gone", cleanup)
      sender.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) cleanup()
      })
    }
    return ownerId
  }
  designAssetRegistry.setOnPackageReleased((packageRoot) => {
    designPackageService.tryCleanupRetired(packageRoot)
  })

  let builtinTemplatesRegistered = false
  let marketTemplatesRegistered = false
  const ensureTemplatePackagesRegistered = (
    packages: DesignTemplatePackages,
    missingMarketId?: string
  ): boolean => {
    if (!builtinTemplatesRegistered) {
      registerBuiltinTemplateBundles(packages)
      builtinTemplatesRegistered = true
    }
    if (!marketTemplatesRegistered || (missingMarketId && /^mkt_/.test(missingMarketId))) {
      try {
        marketLocalStore().registerAllTemplatesInPackages(packages)
        marketTemplatesRegistered = true
      } catch (error) {
        console.warn("[Design] Failed to register market template packages", error)
      }
    }
    return builtinTemplatesRegistered && marketTemplatesRegistered
  }
  const templatePackages = new DesignTemplatePackages(
    path.join(getOpenworkDir(), "design-template-packages"),
    ensureTemplatePackagesRegistered
  )
  const templatePreview = new DesignTemplatePreview()
  app.on("will-quit", () => templatePreview.close())
  const readTemplate = async (
    reference: DesignTemplateReference
  ): Promise<DesignTemplateImportResult> => {
    try {
      const template = templatePackages.read(reference)
      template.previewUrl = await templatePreview.url(template)
      return { template }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }
  ipcMain.handle("design:list-imported-templates", () => templatePackages.list())
  ipcMain.handle("design:read-template", (_event, reference: DesignTemplateReference) =>
    readTemplate(reference)
  )
  ipcMain.handle(
    "design:update-template-association",
    async (
      _event,
      reference: DesignTemplateReference,
      key: unknown
    ): Promise<DesignTemplateImportResult> => {
      try {
        const association = resolveTemplateAssociation(key, listDesignSystems())
        const template = templatePackages.updateAssociation(reference, association)
        template.previewUrl = await templatePreview.url(template)
        return { template }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
  )
  const validateSelection = (
    state: Pick<TabState, "creationSelection" | "selectedDesignSystemId">
  ) =>
    validateTemplateSelection(
      state.creationSelection?.template,
      listDesignSystems().find((item) => item.id === state.selectedDesignSystemId),
      templatePackages,
      listDesignTemplates(templatePackages)
    )
  ipcMain.handle(
    "design:import-template",
    async (
      event,
      source: "file" | "directory",
      key?: unknown
    ): Promise<DesignTemplateImportResult> => {
      try {
        if (source !== "file" && source !== "directory") throw new Error("模板来源无效")
        const association = resolveTemplateAssociation(key, listDesignSystems())
        const owner = BrowserWindow.fromWebContents(event.sender)
        const options: Electron.OpenDialogOptions =
          source === "directory"
            ? { title: "选择模板文件夹", properties: ["openDirectory"] }
            : {
                title: "选择 HTML 或 ZIP 模板",
                properties: ["openFile"],
                filters: [{ name: "模板", extensions: ["html", "htm", "zip"] }]
              }
        const picked = owner
          ? await dialog.showOpenDialog(owner, options)
          : await dialog.showOpenDialog(options)
        if (picked.canceled || !picked.filePaths[0]) return { canceled: true }
        resolveTemplateAssociation(association, listDesignSystems())
        const template = templatePackages.importSource(picked.filePaths[0], association)
        template.previewUrl = await templatePreview.url(template)
        return { template }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
  )
  const canvasExecution = new CanvasExecutionHost()
  const subscribers = new Map<number, Set<string>>()
  setDesignUserInputWindowAuthorizer((sessionId, windowId) => subscribers.get(windowId)?.has(sessionId) === true)
  const galleryOwners = new Set<number>()
  const runObservers = new Map<string, (change: DesignSessionChange) => void>()
  let designGoalRunner: DesignGoalRunner | undefined
  const withGoalProjection = (snapshot: DesignSessionSnapshot): DesignSessionSnapshot =>
    designGoalRunner ? { ...snapshot, goal: designGoalRunner.projection(snapshot.id) } : snapshot
  const publish = (change: DesignSessionChange) => {
    if (change.snapshot && designGoalRunner) {
      change = {
        ...change,
        snapshot: withGoalProjection(change.snapshot)
      }
    }
    runObservers.get(change.id)?.(change)
    for (const window of BrowserWindow.getAllWindows()) {
      if (canvasExecution.owns(window)) continue
      if (window.isDestroyed() || window.webContents.isDestroyed()) continue
      const subscribed = subscribers.get(window.webContents.id)?.has(change.id)
      try {
        window.webContents.send(
          "design:sessions-changed",
          subscribed ? change : { ...change, snapshot: undefined }
        )
      } catch (error) {
        console.warn("[Design] Could not notify session subscriber", error)
      }
    }
  }
  const pushGrants = new DesignPushGrantRepository(getDb())
  const runtimeDesignRuns = new Map<string, { id: string; runId: string }>()
  const executionSnapshots = new Map<string, DesignSessionSnapshot>()
  const attachmentSessionId = (runtimeId: string, suppliedId?: string) =>
    executionSnapshots.get(runtimeId)?.id ?? suppliedId
  const ruleSummaries = new Map<string, Array<{ label: string; text: string }>>()
  const previewId = (id: string) => conversationSubjectKey({ kind: "design", id })
  function designRules(snapshot: DesignSessionSnapshot) {
    const { state } = snapshot
    const rules = [
      {
        label: state.canvas || state.outputMode === "vector" ? "画布规则" : "HTML 产物规则",
        text:
          state.canvas || state.outputMode === "vector"
            ? "通过画布工具更新设计，保留修订检查和画布校验。"
            : "生成或编辑后由宿主校验并保存设计产物。"
      }
    ]
    if (isSingleDesignVariant(state, snapshot.meta))
      rules.push({ label: "单方案", text: SINGLE_DESIGN_VARIANT_PROMPT })
    const system = getDesignSystemById(state.selectedDesignSystemId ?? undefined)
    if (system.info && system.content) rules.push({ label: system.info.name, text: system.content })
    const template = state.creationSelection?.template.package
    if (template)
      rules.push({ label: "模板依赖", text: "使用已选模板的框架、组件、样式和本地依赖。" })
    return rules
  }

  function groupRouteContext(snapshot: DesignSessionSnapshot): string {
    const groupId = snapshot.meta?.groupId
    if (!groupId) return ""
    const routes = sessionStore.listGroupRoutes(groupId)
    if (!routes.length) return ""
    return "\n\n[Read-only same-group route table]\n" + routes.map((route) => {
      const label = path.basename(route.routePath, path.extname(route.routePath))
      return `- ${route.routePath} | ${route.pageRole} | ${label}`
    }).join("\n") + "\nPreserve these relative route paths when editing the current page. Do not expose internal workspace paths."
  }

  const contextForRun = async (runId: string, prompt: string) => {
    const snapshot = executionSnapshots.get(runId)
    if (!snapshot) return { context: "", style: "" }
    const context = await readDesignMemory(snapshot, prompt)
    const style = snapshot.settings?.outputStyle ?? "default"
    return {
      context,
      style:
        style === "default"
          ? ""
          : "\n\nApply the following only to human-facing prose. Preserve the required output schema and artifact format. " +
            getOutputStyleTurnReminder(style)
    }
  }

  function capturePrompt(runId: string, prompt: string) {
    const snapshot = executionSnapshots.get(runId)
    if (snapshot)
      setCapturedSystemPromptPreview({
        threadId: previewId(snapshot.id),
        prompt,
        updatedAt: Date.now()
      })
  }
  const sessionStore = new DesignSessionStore(getDb(), pushGrants)
  const designGoalManager = new DesignGoalManager()
  const designGateService = new DesignGateService(
    sessionStore,
    undefined,
    (windowId) =>
      BrowserWindow.getAllWindows().some(
        (window) =>
          !window.isDestroyed() &&
          !window.webContents.isDestroyed() &&
          window.webContents.id === windowId
      )
  )
  invalidateDesignGateWindow = (windowId) => designGateService.invalidateWindow(windowId)
  const workspaces = new DesignSessionWorkspaces(path.join(getOpenworkDir(), "design-workspaces"))
  const deletingGroups = new Set<string>()
  const groupCreations = new Map<string, number>()
  function assertGroupAvailable(id: string | null | undefined) {
    if (id == null) return
    if (deletingGroups.has(id)) throw new Error("分组正在删除，请稍后重试")
    sessionStore.requireGroup(id)
  }

  // One occupation covers the entire async commit, including the gaps between split batches.
  async function withGroupCreation<T>(
    id: string | null | undefined,
    work: () => Promise<T>
  ): Promise<T> {
    if (id == null) return work()
    assertGroupAvailable(id)
    groupCreations.set(id, (groupCreations.get(id) ?? 0) + 1)
    try {
      return await work()
    } finally {
      const remaining = groupCreations.get(id)! - 1
      if (remaining) groupCreations.set(id, remaining)
      else groupCreations.delete(id)
    }
  }

  const manager = new DesignRunManager(sessionStore, {
    telemetry: designModeTelemetry,
    cancelUserInputs: (sessionId, runId, reason) =>
      cancelUserInputsForDesignRun(sessionId, runId, reason),
    continueBrief: (confirmation) => confirmBrief(confirmation),
    prepareCanvasDocuments: (request, snapshot) =>
      buildCanvasDocuments(snapshot.state.selectedDesignSystemId ?? undefined, request),
    canvasSettled: (id) => {
      void canvasController.refreshSession(id)
    },
    runSettled: notifyDesignSessionIdle,
    beforeUserMutation: (id, reason) => {
      const snapshot = manager.get(id)
      if (designGoalManager.getActive(id)) designGoalManager.pause(id, reason, snapshot)
    },
    afterSessionSaveInTransaction: (snapshot, request) => {
      designGoalManager.persistRunCommitInTransaction(snapshot, request)
    },
    onRuntimeRestore: () => designGoalManager.pauseActiveGoalsForRuntimeRestore(),
    assertSessionAvailable: (id) => {
      assertDesignSessionNotDeleting(id)
      designPackageService.assertSessionAvailable(id)
    },
    validateRequest: (request) => {
      if (request.kind === "canvas") {
        const model = getCanvasDesignModelConfig(request.modelId)
        if (
          (request.canvasReferences?.image || request.canvasReferences?.images?.length) &&
          !model.inputModalities?.includes("image")
        )
          throw new Error(DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR)
      } else validateDesignRunModel(request)
    },
    resolvePageAssets: async (snapshot, assetIds) =>
      resolveDesignPageAssets(
        resolveDesignLayout({
          sessionId: snapshot.id,
          workspacePath: snapshot.workspacePath,
          artifactPath: snapshot.state.artifactPath,
          artifactPackage: snapshot.state.artifactPackage
        }),
        assetIds
      ),
    validateDirectEdit: async (candidate, before) => {
      const layout = resolveDesignLayout({
        sessionId: before.id,
        workspacePath: before.workspacePath,
        artifactPath: before.state.artifactPath,
        artifactPackage: before.state.artifactPackage
      })
      const htmlToValidate = materializeTweaks(candidate.html, candidate.tweaks)
      if (layout.isPackage || candidate.pageImages?.length || before.state.assetBackedPreview) {
        const ticket = designAssetRegistry.issue({
          ownerId: 0,
          sessionId: `${before.id}:direct-edit`,
          kind: "validation",
          packageRoot: layout.packageRoot,
          entryPath: layout.entryRelativePath,
          revision: before.state.artifactRevision ?? 0,
          getEntryHtml: () => htmlToValidate,
          allowedFiles: layout.isPackage
            ? undefined
            : collectDesignEntryDependencies(
                layout.packageRoot,
                layout.entryRelativePath,
                htmlToValidate
              )
        })
        try {
          const result = await validateDesignArtifactInHiddenBrowser(
            "",
            new AbortController().signal,
            {
              loadUrl: ticket.url,
              sourceHtml: htmlToValidate,
              pageImages: candidate.pageImages
            }
          )
          if (!result.ok) throw new Error(formatDesignBrowserValidation(result))
        } finally {
          designAssetRegistry.revoke(ticket.token)
        }
        return
      }
      fs.mkdirSync(layout.draftDir, { recursive: true })
      const temporary = path.join(layout.draftDir, `.direct-${crypto.randomUUID()}.html`)
      try {
        fs.writeFileSync(temporary, htmlToValidate, "utf8")
        const result = await validateDesignArtifactInHiddenBrowser(
          temporary,
          new AbortController().signal
        )
        if (!result.ok) throw new Error(formatDesignBrowserValidation(result))
      } finally {
        try {
          fs.unlinkSync(temporary)
        } catch {
          /* Already removed. */
        }
      }
    },
    publish,
    publishGroups: (change) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (
          window.isDestroyed() ||
          window.webContents.isDestroyed() ||
          canvasExecution.owns(window) ||
          (isCanvasOwner && !isCanvasOwner(window))
        )
          continue
        try {
          window.webContents.send("design:groups-changed", change)
        } catch (error) {
          console.warn("[Design] Could not notify group subscriber", error)
        }
      }
    },
    isMigrating: (id) => designPackageService.isMigrating(id),
    project: (snapshot) => {
      if (!snapshot.state.artifactPath) return
      const layout = resolveDesignLayout({
        sessionId: snapshot.id,
        workspacePath: snapshot.workspacePath,
        artifactPath: snapshot.state.artifactPath,
        artifactPackage: snapshot.state.artifactPackage
      })
      if (path.resolve(layout.entryFilePath) !== path.resolve(snapshot.state.artifactPath))
        throw new Error("局部修改投影路径不属于当前产物")
      const file = layout.entryFilePath
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const temporary = `${file}.projection-${snapshot.state.artifactRevision}.tmp`
      fs.writeFileSync(
        temporary,
        materializeTweaks(snapshot.state.html, snapshot.state.tweaks),
        "utf8"
      )
      fs.renameSync(temporary, file)
      writeDesignArtifactMetadata(
        file,
        {
          ...(snapshot.state.artifactPackage ? snapshot.state.artifactMetadata : {}),
          tweaks: snapshot.state.tweaks,
          assetBackedPreview: snapshot.state.assetBackedPreview,
          artifactPackage: snapshot.state.artifactPackage ?? null
        },
        layout.metadataPath
      )
    },
    abort: (runId) => {
      activeSessions.get(runId)?.abort()
      activeDesignAgents.get(runId)?.abort()
    },
    recoverDraft: (snapshot) => {
      const workspace = snapshot.workspacePath
      if (!workspace) return null
      try {
        const layout = resolveDesignLayout({
          sessionId: snapshot.id,
          workspacePath: workspace,
          artifactPath: snapshot.state.artifactPath,
          artifactPackage: snapshot.state.artifactPackage
        })
        return recoverDesignDraftCheckpoint(
          workspace,
          layout.entryFilePath,
          snapshot.state.messages,
          layout.draftDir
        )
      } catch {
        return null
      }
    },
    execute: async (request, runId, publishEvent, snapshot) => {
      let memoryScheduled = false
      const emit = (event: DesignRunEvent) => {
        publishEvent(event)
        if (
          memoryScheduled ||
          event.type !== "done" ||
          request.kind === "questions" ||
          event.canvasOutcome === "partial" ||
          !isDesignMemoryEnabled(snapshot)
        )
          return
        memoryScheduled = true
        queueMicrotask(() => {
          const current = sessionStore.get(snapshot.id)
          if (
            current?.state.generationState !== "done" ||
            current.state.lastCompletedRunId !== runId
          )
            return
          const text = current.state.messages.findLast(
            ({ role, isStreaming }) => role === "assistant" && !isStreaming
          )?.content
          const model = getModel(request.modelId)
          if (!text || !model) return
          void maintainDesignMemory({
            snapshot,
            model,
            conversation: `User: ${request.submittedUserMessage?.content ?? request.cleanUserMsg ?? request.prompt}\nAssistant: ${text}`,
            isCurrent: () => {
              const latest = sessionStore.get(snapshot.id)
              return Boolean(
                latest &&
                latest.workspaceRevision === snapshot.workspaceRevision &&
                isDesignMemoryEnabled(latest)
              )
            }
          }).catch((error) => console.warn("[Design Memory] Maintenance failed", error))
        })
      }
      executionSnapshots.set(runId, snapshot)
      ruleSummaries.delete(snapshot.id)
      ruleSummaries.set(snapshot.id, designRules(snapshot))
      if (ruleSummaries.size > 32) {
        const oldest = ruleSummaries.keys().next().value
        if (oldest) ruleSummaries.delete(oldest)
      }
      const executeReadOnlyAnswer = async (): Promise<void> => {
        const controller = new AbortController()
        const selected = getDesignModelConfig(request.modelId ?? snapshot.state.selectedModelId ?? undefined)
        if (!selected) throw new Error("未配置设计模型")
        activeSessions.set(runId, controller)
        try {
          emit({ type: "model_activity", activity: { scope: `${runId}:answer:evidence`, label: "整理页面证据" } })
          const model = getModelInstance(
            { ...selected, maxOutputTokens: Math.min(selected.maxOutputTokens ?? 4096, 4096) },
            buildDesignModelRetryHooks((data) => emit(data as DesignRunEvent))
          )
          const patches = sessionStore.listAppliedPatches(snapshot.id, 20)
          const changes = sessionStore.listChangeHistory(snapshot.id, 50)
          const patchSummary = [
            snapshot.state.appliedPatch
              ? `- 当前补丁：修订 ${snapshot.state.appliedPatch.revision}，${snapshot.state.appliedPatch.summary}`
              : "- 当前补丁：无",
            ...patches.map((patch) =>
              `- 修订 ${patch.patch.revision}：${patch.patch.summary}，涉及 ${patch.patch.targetIds.length} 个目标`
            ),
            ...changes.map((change) => `- ${change.kind} 修订 ${change.revision}：${change.summary}`)
          ].slice(0, 21)
          const recentMessages = snapshot.state.messages
            .slice(-8)
            .map((message) => `${message.role === "user" ? "用户" : "助手"}：${message.content.slice(0, 1200)}`)
            .join("\n")
          const htmlEvidence = buildReadOnlyHtmlEvidence(snapshot.state.html || "", request.prompt)
          const canvasEvidence = snapshot.state.canvas
            ? JSON.stringify(await canvasDocuments.readReadOnlySummary(snapshot.id, {
              selection: undefined
              }).catch(() => ({
                canvas: snapshot.state.canvas,
                run: snapshot.state.canvasRun
                  ? {
                      committedBatches: snapshot.state.canvasRun.committedBatches,
                      completedSections: snapshot.state.canvasRun.completedSections,
                      latestRevision: snapshot.state.canvasRun.latestRevision
                    }
                  : null,
                selection: "unknown"
              })))
            : "无"
          const attachments = (request.attachments ?? snapshot.state.attachedFiles ?? []).slice(0, 12).map((file) =>
            `- ${file.filename}${file.filePath ? ` path=${file.filePath}` : ""}\n${file.content.slice(0, 1200)}`
          ).join("\n") || "无"
          const requestAttachments = [
            request.attachmentImageIds?.length ? `图片附件 ID：${request.attachmentImageIds.join(", ")}` : "",
            request.imageData ? `当前截图已提供（${request.mimeType ?? "image"}，${request.imageData.length} 字符）` : "",
            request.imageDataList?.length ? `图片数据 ${request.imageDataList.length} 张` : "",
            request.canvasImages?.length ? `画布图片 ${request.canvasImages.length} 张` : ""
          ].filter(Boolean).join("\n") || "无"
          const annotations = request.readOnlyAnnotations
            ? JSON.stringify(request.readOnlyAnnotations).slice(0, 8_000)
            : JSON.stringify({ comments: snapshot.state.comments, drawStrokes: snapshot.state.drawStrokes, drawNotes: snapshot.state.drawNotes }).slice(0, 8_000)
          let pageAssetEvidence: unknown = request.pageAssetNotes ?? {}
          if (request.pageAssetIds?.length && snapshot.state.artifactPath) {
            try {
              const layout = resolveDesignLayout({
                sessionId: snapshot.id,
                workspacePath: snapshot.workspacePath,
                artifactPath: snapshot.state.artifactPath,
                artifactPackage: snapshot.state.artifactPackage
              })
              pageAssetEvidence = Array.from(
                resolveDesignPageAssets(layout, request.pageAssetIds.slice(0, 8)).entries()
              ).map(([assetId, metadata]) => ({
                assetId,
                ...metadata,
                ...request.pageAssetNotes?.[assetId]
              }))
            } catch (error) {
              console.warn("[Design] Read-only page asset evidence unavailable", error)
            }
          }
          let resolvedReadOnlyImages: Array<{ base64: string; mimeType: string }> = []
          if (request.attachmentImageIds?.length) {
            try {
              resolvedReadOnlyImages = await resolveDesignAttachmentImages(
                snapshot.id,
                undefined,
                request.attachmentImageIds
              )
            } catch (error) {
              console.warn("[Design] Read-only image evidence unavailable", error)
            }
          }
          const referenceImages = [
            ...(request.imageData && request.mimeType
              ? [{ base64: request.imageData, mimeType: request.mimeType }]
              : []),
            ...(request.imageDataList ?? []),
            ...resolvedReadOnlyImages
          ].filter(
            (image, index, all) =>
              typeof image.base64 === "string" &&
              image.base64.length > 0 &&
              typeof image.mimeType === "string" &&
              ["image/png", "image/jpeg", "image/webp"].includes(image.mimeType) &&
              all.findIndex((candidate) => candidate.base64 === image.base64) === index
          ).slice(0, 8)
          const evidence = [
            `[会话] ${snapshot.meta.title}`,
            `[产物] revision=${snapshot.state.artifactRevision ?? 0}; path=${snapshot.state.artifactPath ?? "未知"}; package=${snapshot.state.artifactPackage?.entryPath ?? "否"}`,
            `[画布] ${canvasEvidence}`,
            `[补丁历史]\n${patchSummary.join("\n")}`,
            `[附件与页面资产]\n${attachments}\n本次请求上下文：${requestAttachments}\n页面资产：${JSON.stringify(pageAssetEvidence).slice(0, 4_000)}`,
            `[批注与绘制]\n${annotations}`,
            `[最近对话]\n${recentMessages || "无"}`,
            `[结构化 HTML 证据（约 32KB 上限）]\n${htmlEvidence.text}`
          ].join("\n\n")
          const messages = [
            new SystemMessage(DESIGN_READ_ONLY_SYSTEM_PROMPT),
            referenceImages.length && selected.inputModalities?.includes("image")
              ? new HumanMessage({
                  content: [
                    { type: "text", text: `用户问题：${request.prompt}\n\n以下是只读证据。仅基于这些证据回答，不要修改页面。\n${evidence}` },
                    ...referenceImages.map((image) =>
                      createModelImageBlock(`data:${image.mimeType};base64,${image.base64}`)
                    )
                  ]
                })
              : new HumanMessage(`用户问题：${request.prompt}\n\n以下是只读证据。仅基于这些证据回答，不要修改页面。\n${evidence}`)
          ]
          capturePrompt(runId, DESIGN_READ_ONLY_SYSTEM_PROMPT)
          try {
            emit({ type: "model_activity", activity: { scope: `${runId}:answer:analysis`, label: "分析问题" } })
            const stream = await model.stream(messages, { signal: controller.signal })
            let answer = ""
            for await (const chunk of stream) {
              const token = extractDesignPublicText(chunk.content)
              if (!token) continue
              answer += token
              emit({ type: "token", token })
            }
            if (controller.signal.aborted) {
              emit({ type: "cancelled" })
              return
            }
            emit({ type: "model_activity", activity: { scope: `${runId}:answer:answer`, label: "生成回答", completed: true } })
            emit({
              type: "done",
              answer: answer.trim() || "当前没有可确认的只读信息。",
              answerOnly: true
            })
          } catch (error) {
            if (controller.signal.aborted) {
              emit({ type: "cancelled" })
              return
            }
            throw error
          }
        } finally {
          activeSessions.delete(runId)
        }
      }
      try {
        if (request.kind === "canvas") {
          const model = getCanvasDesignModelConfig(request.modelId)
          const controller = new AbortController()
          const threadId = `design_canvas_${runId}`
          runtimeDesignRuns.set(threadId, { id: snapshot.id, runId })
          registerDesignApprovalOwner(threadId, { id: snapshot.id, runId })
          activeSessions.set(runId, controller)
          try {
            const images = await canvasDocuments.imageReferences(
              snapshot.id,
              request.canvasImages ?? []
            )
            const allowedImages = new Set(images.map(({ assetId }) => assetId))
            const references = request.canvasReferences
            const documents =
              request.canvasDocuments ??
              buildCanvasDocuments(snapshot.state.selectedDesignSystemId ?? undefined, request)
            const prompt = buildCanvasUserPrompt(request.prompt, documents, images)
            const meter = createDesignContextMeter(runId, "canvas", model.ref, () => {
              try {
                return manager.get(snapshot.id).state.canvasRun
              } catch {
                return snapshot.state.canvasRun
              }
            })
            await canvasExecution.run(
              snapshot.id,
              request.canvasTarget,
              canvasDocuments,
              controller.signal,
              (access) =>
                executeCanvasAgent({
                  runId,
                  access,
                  signal: controller.signal,
                  prompt: request.prompt,
                  resolveImage: async (assetId) => {
                    if (!allowedImages.has(assetId)) throw new Error("本次运行未授权使用该图片")
                    return canvasDocuments.imageBytes(snapshot.id, assetId)
                  },
                  documents,
                  referenceImage: references?.image,
                  referenceImages: references?.images,
                  continuation: snapshot.state.canvasRun,
                  scenario: request.canvasScenario,
                  resume: request.resumeOnly,
                  planningProfile:
                    request.canvasPlanningProfile ?? snapshot.state.canvasPlanningProfile,
                  preferences: request.canvasPreferences,
                  vision: model.inputModalities?.includes("image") === true,
                  emit,
                  stream: async ({ systemPrompt, tools, allowedToolNames, vision, signal }) => {
                    const { context } = await contextForRun(runId, request.prompt)
                    const agent = await createDesignRuntime({
                      threadId,
                      workspacePath: workspaces.resolveSession(snapshot),
                      modelId: model.ref,
                      baseSystemPrompt: systemPrompt + context,
                      outputStyle: snapshot.settings?.outputStyle,
                      systemPromptPreviewId: previewId(snapshot.id),
                      additionalTools: tools,
                      allowedToolNames,
                      allowedSkillNames: [],
                      allowedExpertNames: [],
                      disableMcpTools: true,
                      disableSubagents: true,
                      disableMemoryInjection: true,
                      memoryEnabled: false,
                      workflowEnabled: false,
                      canvasContext: { imageTokens: vision?.imageTokens },
                      mainMiddleware: vision
                        ? [meter.middleware, vision.middleware]
                        : [meter.middleware],
                      abortSignal: signal,
                      retryHooks: buildDesignModelRetryHooks(
                        (data) => emit(data as DesignRunEvent),
                        (obs) => meter.http(obs)
                      )
                    })
                    signal.throwIfAborted()
                    const message = new HumanMessage(prompt)
                    return agent.stream(
                      { messages: [message] },
                      {
                        configurable: { thread_id: threadId },
                        signal,
                        streamMode: ["messages", "values"],
                        recursionLimit: getAgentGraphRecursionLimit()
                      }
                    )
                  }
                })
            )
          } finally {
            activeSessions.delete(runId)
            await closeCheckpointer(threadId).catch((error) =>
              console.warn("[Design Canvas] Checkpoint close failed", error)
            )
          }
          return
        }
        if (request.kind === "answer") {
          await executeReadOnlyAnswer()
          return
        }
        const assetIds = request.pageAssetIds ?? []
        if (
          !Array.isArray(assetIds) ||
          assetIds.length > 8 ||
          assetIds.some((id) => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
        ) {
          throw new Error("页面图片附件无效")
        }
        if (assetIds.length && (!snapshot.state.html || !snapshot.state.artifactPath))
          throw new Error("先生成或导入页面，再添加页面图片")
        const roles = new Set<DesignPageAssetRole>([
          "content-image",
          "brand-logo",
          "product-photo",
          "decorative"
        ])
        const pageAssets: DesignPageAssetRef[] = assetIds.length
          ? [
              ...resolveDesignPageAssets(
                resolveDesignLayout({
                  sessionId: snapshot.id,
                  workspacePath: snapshot.workspacePath,
                  artifactPath: snapshot.state.artifactPath,
                  artifactPackage: snapshot.state.artifactPackage
                }),
                assetIds
              )
            ].map(([assetId, metadata]) => {
              const options = request.pageAssetNotes?.[assetId]
              return {
                assetId,
                ...metadata,
                role: roles.has(options?.role as DesignPageAssetRole) ? options!.role : undefined,
                note: typeof options?.note === "string" ? options.note.slice(0, 400) : undefined
              }
            })
          : []
        if (!snapshot.state.html && !snapshot.state.draftPreview) validateSelection(snapshot.state)
        if (
          request.kind === "patch" &&
          !pageAssets.length &&
          snapshot.state.creationSelection?.template.package
        ) {
          request = {
            ...request,
            kind: "agent",
            isIteration: true,
            currentHtml: materializeTweaks(snapshot.state.html, snapshot.state.tweaks, false)
          }
        }
        if (request.kind === "patch") {
          const controller = new AbortController()
          const selected = getDesignModelConfig(request.modelId)
          const model = selected
            ? getModelInstance(
                { ...selected, maxOutputTokens: Math.min(selected.maxOutputTokens ?? 8192, 8192) },
                buildDesignModelRetryHooks((data) => emit(data as DesignRunEvent))
              )
            : null
          let localMetrics: DesignPatchMetrics | undefined
          if (!model || !request.patch) {
            activeSessions.delete(runId)
            throw new Error("未配置模型或局部修改目标无效")
          }
          const layout = resolveDesignLayout({
            sessionId: snapshot.id,
            workspacePath: snapshot.workspacePath,
            artifactPath: snapshot.state.artifactPath,
            artifactPackage: snapshot.state.artifactPackage
          })
          const artifactPath = layout.entryFilePath
          const hasFrameTargets = request.patch.targets.some((target) =>
            splitFrameNodeId(target.nodeId)
          )
          if (hasFrameTargets && pageAssets.length) throw new Error("嵌入页面暂不支持页面图片")
          const candidateFiles = new Set<string>()
          activeSessions.set(runId, controller)
          let nativeTools = true
          let patchModelCall = 0
          try {
            if (process.env.DESIGN_LOCAL_PATCH === "0")
              throw new DesignPatchScopeError("局部补丁通道已通过配置关闭")
            if (
              designVariantPolicyIssue(
                snapshot.state.html,
                isSingleDesignVariant(snapshot.state, snapshot.meta)
              )
            )
              throw new DesignPatchScopeError("该对话需先将历史多方案合并为一个完整页面")
            const { context, style } = await contextForRun(runId, request.prompt)
            const patchResult = await executeDesignArtifactPatch({
              html: snapshot.state.html,
              artifactPath: snapshot.state.artifactPath,
              capturePath:
                hasFrameTargets && snapshot.state.sourceInfo?.kind === "import_url"
                  ? editableCapturePath(
                      snapshot.workspacePath,
                      snapshot.id,
                      snapshot.state.artifactPath
                    )
                  : undefined,
              workspacePath: snapshot.workspacePath,
              artifactRevision: snapshot.state.artifactRevision ?? 0,
              request: request.patch,
              instruction: request.prompt + context,
              intent: request.intent,
              pageAssets,
              tweaks: snapshot.state.tweaks ?? null,
              signal: controller.signal,
              complete: async (messages, signal) => {
                const input = messages.map((m) =>
                  m.role === "system"
                    ? new SystemMessage(m.content + style)
                    : new HumanMessage(m.content)
                )
                capturePrompt(
                  runId,
                  input
                    .filter((message) => message instanceof SystemMessage)
                    .map((message) => String(message.content))
                    .join("\n")
                )
                const read = async (withTools: boolean) => {
                  const stream = await (
                    withTools
                      ? model.bindTools(DESIGN_PATCH_TOOLS, { parallel_tool_calls: false })
                      : model
                  ).stream(input, { signal })
                  const scope = `${runId}:patch:${++patchModelCall}`
                  return await readDesignPatchStream(stream, (chunk) => {
                    emit({
                      type: "model_activity",
                      activity: createDesignModelActivity(chunk, scope)
                    })
                    const token = extractDesignPublicText(chunk.content)
                    if (token) emit({ type: "token", token, displayText: false })
                  })
                }
                let reply
                try {
                  reply = await read(nativeTools)
                } catch (error) {
                  if (
                    !nativeTools ||
                    !/tool|function/i.test(
                      error instanceof Error ? error.message : String(error)
                    ) ||
                    ![400, 422].includes(getModelHttpStatusCode(error) ?? 0)
                  )
                    throw error
                  nativeTools = false
                  reply = await read(false)
                }
                return normalizeDesignPatchReply(reply)
              },
              onProposal: (summary) => emit({ type: "token", token: `候选修改：${summary}\n` }),
              validate: async (candidate, scope) => {
                if (controller.signal.aborted) throw createDesignAbortError()
                const policyIssue =
                  !scope.frameId &&
                  designVariantPolicyIssue(
                    candidate.html,
                    isSingleDesignVariant(snapshot.state, snapshot.meta)
                  )
                if (policyIssue) return [policyIssue]
                const candidateHtml = decorateDesignNodes(
                  materializeTweaks(candidate.html, candidate.tweaks)
                )
                const beforeHtml = decorateDesignNodes(materializeTweaks(scope.html, scope.tweaks))

                if (
                  !scope.frameId &&
                  (layout.isPackage ||
                    snapshot.state.assetBackedPreview ||
                    candidate.pageImages?.length)
                ) {
                  const candidateTicket = designAssetRegistry.issue({
                    ownerId: 0,
                    sessionId: `${snapshot.id}:patch-cand:${runId}`,
                    kind: "validation",
                    packageRoot: layout.packageRoot,
                    entryPath: layout.entryRelativePath,
                    revision: snapshot.state.artifactRevision ?? 0,
                    getEntryHtml: () => candidateHtml,
                    allowedFiles: layout.isPackage
                      ? undefined
                      : collectDesignEntryDependencies(
                          layout.packageRoot,
                          layout.entryRelativePath,
                          candidateHtml
                        )
                  })
                  const beforeTicket = designAssetRegistry.issue({
                    ownerId: 0,
                    sessionId: `${snapshot.id}:patch-before:${runId}`,
                    kind: "validation",
                    packageRoot: layout.packageRoot,
                    entryPath: layout.entryRelativePath,
                    revision: snapshot.state.artifactRevision ?? 0,
                    getEntryHtml: () => beforeHtml,
                    allowedFiles: layout.isPackage
                      ? undefined
                      : collectDesignEntryDependencies(
                          layout.packageRoot,
                          layout.entryRelativePath,
                          beforeHtml
                        )
                  })
                  let probe: BrowserWindow | null = null
                  try {
                    if (
                      candidate.validationLevel === "interaction" ||
                      candidate.pageImages?.length
                    ) {
                      const validation = await validateDesignArtifactInHiddenBrowser(
                        "",
                        controller.signal,
                        {
                          loadUrl: candidateTicket.url,
                          sourceHtml: candidateHtml,
                          pageImages: candidate.pageImages
                        }
                      )
                      if (!validation.ok) return validation.issues.map((i) => i.message)
                    }
                    const issues: string[] = []
                    probe = new BrowserWindow({
                      width: 1440,
                      height: 1000,
                      show: false,
                      webPreferences: {
                        contextIsolation: true,
                        nodeIntegration: false,
                        sandbox: true,
                        partition: `design-patch-probe-${crypto.randomUUID()}`
                      }
                    })
                    registerDesignAssetProtocolOnSession(probe.webContents.session)
                    const currentWidth = Math.min(
                      1920,
                      Math.max(320, Math.round(scope.request.viewport?.width || 1440))
                    )
                    for (const width of [
                      ...new Set(
                        candidate.validationLevel === "source"
                          ? [currentWidth]
                          : [currentWidth, 390]
                      )
                    ]) {
                      if (controller.signal.aborted) throw createDesignAbortError()
                      probe.setContentSize(width, 900)
                      const measure = (targetUrl: string): Promise<DesignLayoutProbe> =>
                        withDesignValidationDeadline(
                          (async () => {
                            await probe!.loadURL(targetUrl)
                            await probe!.webContents.executeJavaScript(
                              `(()=>{const s=document.createElement('style');s.textContent='*{transition:none!important;animation:none!important}';document.head.appendChild(s)})()`
                            )
                            const measured = (await probe!.webContents.executeJavaScript(
                              `document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>r((${designPatchLayoutProbe.toString()})()))))`,
                              true
                            )) as DesignLayoutProbe
                            if (targetUrl === candidateTicket.url)
                              measured.expectations = await inspectDesignPatchStyles(
                                probe!.webContents,
                                candidate.styleChecks,
                                width
                              )
                            return measured
                          })(),
                          controller.signal,
                          DESIGN_BROWSER_VALIDATION_TIMEOUT_MS
                        )
                      if (candidate.validationLevel === "source")
                        issues.push(...(await measure(candidateTicket.url)).expectations)
                      else
                        issues.push(
                          ...compareDesignPatchLayouts(
                            await measure(beforeTicket.url),
                            await measure(candidateTicket.url),
                            new Set(candidate.allowedIds)
                          )
                        )
                    }
                    return issues
                  } finally {
                    probe?.destroy()
                    designAssetRegistry.revoke(candidateTicket.token)
                    designAssetRegistry.revoke(beforeTicket.token)
                  }
                }

                const baseDir = scope.frameId ? path.dirname(scope.artifactPath!) : layout.draftDir
                const candidateFile = path.join(baseDir, `.patch-${runId}.html`)
                candidateFiles.add(candidateFile)
                fs.mkdirSync(path.dirname(candidateFile), { recursive: true })
                fs.writeFileSync(candidateFile, candidateHtml, "utf8")
                if (candidate.validationLevel === "interaction") {
                  const validation = await validateDesignArtifactInHiddenBrowser(
                    candidateFile,
                    controller.signal
                  )
                  if (!validation.ok) return validation.issues.map((i) => i.message)
                }
                const beforeFile = `${candidateFile}.before.html`
                const issues: string[] = []
                fs.writeFileSync(beforeFile, beforeHtml, "utf8")
                let probe: BrowserWindow | null = null
                try {
                  probe = new BrowserWindow({
                    width: 1440,
                    height: 1000,
                    show: false,
                    webPreferences: {
                      contextIsolation: true,
                      nodeIntegration: false,
                      sandbox: true
                    }
                  })
                  const currentWidth = Math.min(
                    1920,
                    Math.max(320, Math.round(scope.request.viewport?.width || 1440))
                  )
                  for (const width of [
                    ...new Set(
                      candidate.validationLevel === "source" ? [currentWidth] : [currentWidth, 390]
                    )
                  ]) {
                    if (controller.signal.aborted) throw createDesignAbortError()
                    probe.setContentSize(width, 900)
                    const measure = (file: string): Promise<DesignLayoutProbe> =>
                      withDesignValidationDeadline(
                        (async () => {
                          await probe!.loadFile(file)
                          await probe!.webContents.executeJavaScript(
                            `(()=>{const s=document.createElement('style');s.textContent='*{transition:none!important;animation:none!important}';document.head.appendChild(s)})()`
                          )
                          const measured = (await probe!.webContents.executeJavaScript(
                            `document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>r((${designPatchLayoutProbe.toString()})()))))`,
                            true
                          )) as DesignLayoutProbe
                          if (file === candidateFile)
                            measured.expectations = await inspectDesignPatchStyles(
                              probe!.webContents,
                              candidate.styleChecks,
                              width
                            )
                          return measured
                        })(),
                        controller.signal,
                        DESIGN_BROWSER_VALIDATION_TIMEOUT_MS
                      )
                    if (candidate.validationLevel === "source")
                      issues.push(...(await measure(candidateFile)).expectations)
                    else
                      issues.push(
                        ...compareDesignPatchLayouts(
                          await measure(beforeFile),
                          await measure(candidateFile),
                          new Set(candidate.allowedIds)
                        )
                      )
                  }
                } finally {
                  probe?.destroy()
                  try {
                    fs.unlinkSync(beforeFile)
                  } catch {
                    /* Candidate cleanup. */
                  }
                }
                return issues
              },
              status: (patchStatus) => emit({ type: "patch_status", patchStatus }),
              metrics: (patchMetrics) => {
                emit({ type: "patch_metrics", patchMetrics })
                localMetrics = patchMetrics
              }
            })
            if (patchResult.kind === "answer") {
              if (controller.signal.aborted) return
              emit({ type: "done", answer: patchResult.message, answerOnly: true })
              return
            }
            const candidate = patchResult.candidate
            if (controller.signal.aborted) return
            emit({
              type: "done",
              html: candidate.html,
              tweaks: candidate.tweaks,
              artifactPath,
              patchResult: {
                patch: candidate.patch,
                baseSourceHash: candidate.baseSourceHash,
                baseTweakRevision: candidate.baseTweakRevision,
                tweakReads: candidate.tweakReads,
                tweakUpdates: candidate.tweakUpdates,
                externalFiles: candidate.externalFiles,
                assetBackedPreview: Boolean(candidate.pageImages?.length)
              }
            })
            return
          } catch (error) {
            if (controller.signal.aborted) {
              emit({ type: "cancelled" })
              return
            }
            if (error instanceof DesignPatchProtocolError && request.intent === "read_only") {
              await executeReadOnlyAnswer()
              return
            }
            if (error instanceof DesignPatchProtocolError && request.intent === "ambiguous")
              throw new Error("模型无法判断这是解释问题还是页面修改，请明确说明“只回答”或“修改页面”。")
            if (hasFrameTargets) throw error
            if (
              error instanceof DesignPatchProtocolError ||
              !(error instanceof DesignPatchScopeError) ||
              error instanceof DesignPatchTargetError
            )
              throw error
            if (error instanceof DesignPatchLayoutScopeError)
              request = {
                ...request,
                prompt: `${request.prompt}\n\n布局适配要求：保留本次新增功能及所有内容，仅调整相关模块及必要的父容器布局。在当前预览宽度和 390px 下，空间不足时自动换行、扩大可用宽度并让高度随内容增长；不要隐藏内容或缩放整页。以下为未应用候选的校验信息，请基于当前页面完成原始需求和布局适配：\n${error.layoutIssues.join("\n")}`
              }
            emit({
              type: "patch_status",
              patchStatus: { phase: "expanding", message: `扩大为完整改稿：${error.message}` }
            })
            emit({
              type: "patch_metrics",
              patchMetrics: {
                modelCalls: 0,
                inputTokens: 0,
                outputTokens: 0,
                contextBytes: 0,
                expansions: 0,
                repairs: 0,
                validationMs: 0,
                ...localMetrics,
                fallback: error.message
              }
            })
            request = {
              ...request,
              kind: "agent",
              currentHtml: materializeTweaks(
                manager.get(snapshot.id).state.html,
                manager.get(snapshot.id).state.tweaks,
                false
              ),
              isIteration: true
            }
          } finally {
            activeSessions.delete(runId)
            for (const file of candidateFiles)
              try {
                fs.unlinkSync(file)
              } catch {
                /* No candidate was persisted. */
              }
          }
        }
        const channel =
          request.kind === "questions"
            ? "design:ask-questions"
            : request.kind === "image" && !snapshot.state.creationSelection?.template.package
              ? "design:generate-from-image"
              : "design:agent-generate"
        const execute = designExecutors.get(channel)
        if (!execute) throw new Error("设计生成入口不可用")
        if (pageAssets.length || snapshot.state.assetBackedPreview)
          managedDesignAssetRuns.set(runId, {
            assets: pageAssets,
            html: snapshot.state.html,
            revision: snapshot.state.artifactRevision ?? 0,
            tweakRevision: snapshot.state.tweaks?.revision ?? 0
          })
        managedDesignSinks.set(runId, emit)
        managedDesignStateReaders.set(runId, () => manager.get(request.designSessionId).state)
        try {
          const runtimeSession =
            request.freshAgentThread || managedDesignAssetRuns.has(runId)
              ? `retry_${runId}_${request.designSessionId}`
              : request.designSessionId
          await execute({
            ...request,
            sessionId: runId,
            designSessionId: runtimeSession,
            tabId: "design-main",
            workspacePath: workspaces.resolveSession(snapshot),
            artifactId: `${request.designSessionId}_design-main`,
            artifactPath: snapshot.state.artifactPath ?? undefined,
            artifactPackage: snapshot.state.artifactPackage ?? undefined,
            currentHtml: request.isIteration
              ? request.currentHtml ||
                (snapshot.state.creationSelection?.template.package
                  ? materializeTweaks(snapshot.state.html, snapshot.state.tweaks, false)
                  : snapshot.state.html)
              : undefined,
            designSystemId: snapshot.state.selectedDesignSystemId ?? undefined,
            singleVariant: isSingleDesignVariant(snapshot.state, snapshot.meta),
            templatePackage: snapshot.state.creationSelection?.template.package
          })
        } finally {
          managedDesignSinks.delete(runId)
          managedDesignStateReaders.delete(runId)
          managedDesignAssetRuns.delete(runId)
          activeSessions.delete(runId)
          activeDesignAgents.delete(runId)
        }
      } finally {
        executionSnapshots.delete(runId)
        for (const [thread, subject] of runtimeDesignRuns) {
          if (subject.runId === runId) {
            runtimeDesignRuns.delete(thread)
            unregisterDesignApprovalOwner(thread)
          }
        }
      }
    },
    finalize: (event, request, snapshot) => {
      if (!event.html?.trim()) throw new Error("生成未返回有效 HTML")
      if (event.patchResult) return event // SQLite commits first; the outbox projects the durable version.
      const artifactId = `${request.designSessionId}_design-main`
      // Agent runs already validate and save artifacts. Image runs use the same durable sink here.
      if (event.artifactPath) return event
      const layout = resolveDesignLayout({
        sessionId: artifactId,
        workspacePath: snapshot.workspacePath,
        artifactPath: snapshot.state.artifactPath,
        artifactPackage: snapshot.state.artifactPackage
      })
      const result = saveDesignArtifact(
        artifactId,
        event.html,
        snapshot.workspacePath ?? undefined,
        {
          artifactId,
          prompt: request.prompt,
          modelId: request.modelId ?? null,
          designSystemId: snapshot.state.selectedDesignSystemId,
          artifactPackage: snapshot.state.artifactPackage ?? null,
          preview: { thumbnailText: makeDesignThumbnailText(event.html) },
          variations: extractDesignVariationMetadata(event.html)
        },
        layout
      )
      if (!result.success || !result.filePath) throw new Error(result.error ?? "设计产物保存失败")
      const metadata = result.metadata
      storeDesignHtml(artifactId, event.html)
      return {
        ...event,
        artifactPath: result.filePath,
        metadata: metadata ?? undefined
      }
    }
  })
  designGoalRunner = new DesignGoalRunner({
    manager,
    goals: designGoalManager,
    getSession: (id) => manager.get(id),
    startRun: async (request, snapshot) => {
      const isNewHtmlDesign = !snapshot.state.canvas &&
        !snapshot.state.html.trim() &&
        !snapshot.state.draftPreview?.html?.trim()
      if (!snapshot.state.canvas && !isNewHtmlDesign) return manager.start(request)
      const owner = BrowserWindow.getAllWindows().find(
        (window) =>
          !window.isDestroyed() &&
          !window.webContents.isDestroyed() &&
          (!isCanvasOwner || isCanvasOwner(window)) &&
          subscribers.get(window.webContents.id)?.has(snapshot.id)
      )
      if (!owner) throw new Error("设计窗口未打开或尚未完成加载，无法运行 Design Goal")
      if (isNewHtmlDesign) return startFirstTurn(request, owner)
      return canvasController.prepareRun(owner, snapshot.id, async (canvasTarget) => {
        const current = manager.get(snapshot.id).state
        const canvasReferences = await resolveCanvasReferences(snapshot.id, current)
        const canvasImages = await canvasDocuments.imageReferences(
          snapshot.id,
          current.attachedCanvasImages ?? []
        )
        canvasDocuments.assertRunSubmissionAllowed(snapshot.id)
        return manager.start({
          ...request,
          canvasTarget,
          canvasReferences,
          canvasDocuments: undefined,
          canvasPreferences: undefined,
          canvasImages
        })
      })
    }
  })
  designGoalManager.setOnChange((id) => {
    try {
      const snapshot = manager.get(id)
      publish({ id: snapshot.id, seq: snapshot.seq, meta: snapshot.meta, snapshot: withGoalProjection(snapshot) })
    } catch {
      // The design session may be deleted while a goal event is being persisted.
    }
  })
  designGoalManager.pauseActiveGoalsForRuntimeRestore("应用启动恢复，需显式 /goal resume")
  const unsubscribeDesignPendingUserInput = subscribePendingUserInput((request) => {
    const binding = request.designBinding
    if (!binding) return
    manager.recordExternalEvent(binding.sessionId, binding.runId, {
      type: "user_input_request",
      userInput: request
    })
  })
  const unsubscribeDesignRemovedUserInput = subscribeRemovedUserInput((_requestId, _threadId, request) => {
    const binding = request.designBinding
    if (!binding) return
    manager.recordExternalEvent(binding.sessionId, binding.runId, {
      type: "user_input_resolved",
      userInput: request
    })
  })
  if (typeof app.once === "function") {
    app.once("will-quit", () => {
      unsubscribeDesignPendingUserInput()
      unsubscribeDesignRemovedUserInput()
    })
  }
  const groupExpansionService = new DesignGroupExpansionService({
    manager,
    store: sessionStore,
    workspaces
  })
  const groupExportService = new GroupExportService({
    listRoutes: (groupId) => sessionStore.listGroupRoutes(groupId),
    listSessions: (groupId) =>
      sessionStore
        .groupMemberIds(groupId)
        .map((id) => manager.get(id)),
    fallbackRoot: app.getPath("userData"),
    listDeliverables: (groupId) => sessionStore.listGroupDeliverables(groupId)
  })
  type PendingGroupPackage = {
    stage: PrivateGroupStage
    runId: string
    sessionId: string
    ownerWindowId: number
    modelId?: string
    designSystemId?: string
    skill?: DesignSkillReference
    requestedBy?: "skill" | "explicit" | "auto"
    executionPlan?: DesignExecutionPlan
  }
  const pendingGroupPackages = new Map<string, PendingGroupPackage>()
  // Draft previews for a private group stage must be served through the asset
  // protocol while the stage is waiting for a host gate. Keep this registry
  // process-local and keyed by the durable session so a renderer can never
  // choose an arbitrary temporary directory.
  const privateStagePreviews = new Map<string, { stage: PrivateGroupStage; runId: string }>()

  const currentGateOwnerWindowId = (sessionId: string, fallback = 0): number => {
    if (fallback > 0) return fallback
    for (const [windowId, ids] of subscribers) {
      if (!ids.has(sessionId)) continue
      if (BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.webContents.id === windowId))
        return windowId
    }
    return 0
  }

  const commitPendingGroupPackage = async (sessionId: string): Promise<boolean> => {
    const pending = pendingGroupPackages.get(sessionId)
    if (!pending) return false
    const { stage, runId } = pending
    let pages = await discoverStagedHtmlPages(stage)
    const stageMinusOne = sessionStore.getGateCheckpoint(sessionId, "stage-minus-one")
    const outputMode = stageMinusOne?.status === "answered"
      ? parseDesignStageMinusOneOutputMode(stageMinusOne.answer)
      : "insight-and-solution"
    const solutionPages = pages.filter((page) => page.pageRole === "screen")
    const insightRoutes = pages.filter((page) => page.pageRole === "insight").map((page) => page.routePath)
    const guideRoutes = pages.filter((page) => page.pageRole === "guide").map((page) => page.routePath)
    if (pending.executionPlan?.guideRequested && outputMode !== "insight-only" && guideRoutes.length === 0) {
      pendingGroupPackages.delete(sessionId)
      privateStagePreviews.delete(sessionId)
      await rollbackStage(stage)
      throw new Error("执行计划要求独立操作说明页，但 staging 中没有 guide 页面。")
    }
    const needsSolution = outputMode !== "insight-only"
    if (needsSolution && solutionPages.length === 0) {
      pendingGroupPackages.delete(sessionId)
      privateStagePreviews.delete(sessionId)
      await rollbackStage(stage)
      throw new Error("当前输出模式需要至少一个 screen 页面，请补充页面要求后重试。")
    }
    if (solutionPages.length === 1 && pages.every((page) => page.pageRole === "screen")) {
        const page = solutionPages[0]
        const primary = manager.get(sessionId)
        const targetWorkspace = workspaces.resolveSession(primary)
        const version = `pkg_${randomUUID().replace(/-/g, "")}`
        const packageRoot = path.join(targetWorkspace, DESIGN_ARTIFACTS_DIR, `${sessionId}_design-main`, "packages", version, "files")
        copyStagedPackageFiles(stage, packageRoot, new Set([page.stagePath]))
        const targetEntryPath = path.join(packageRoot, ...page.stagePath.split("/"))
        const html = fs.readFileSync(targetEntryPath, "utf8")
        const artifactPackage: DesignArtifactPackageRef = {
          version,
          entryPath: page.stagePath,
          assetCount: countPackageAssets(packageRoot, page.stagePath),
          sourceKind: "zip"
        }
        manager.commitImportedDesign(sessionId, {
          createNew: false,
          workspacePath: targetWorkspace,
          workspacePolicyVersion: primary.workspacePolicyVersion,
          html,
          artifactPath: targetEntryPath,
          artifactPackage,
          artifactMetadata: buildDesignArtifactMetadata(targetEntryPath, {
            artifactId: `${sessionId}_design-main`,
            title: primary.meta.title,
            sourceKind: "import_html",
            sourceLabel: primary.meta.title,
            artifactPackage,
            preview: { thumbnailText: makeDesignThumbnailText(html) },
            variations: extractDesignVariationMetadata(html)
          }, resolveMetadataPathForHtml(targetEntryPath)),
          sourceInfo: primary.state.sourceInfo ?? { kind: "import_html", label: primary.meta.title },
          userMessage: primary.state.originalPrompt || "生成单页设计",
          assistantMessage: "设计页面已生成。",
          designSystemId: primary.state.selectedDesignSystemId,
          operation: "group_expansion",
          telemetry: { requestId: runId, jobId: runId, commandId: runId, importSource: "group-package" }
        })
        pendingGroupPackages.delete(sessionId)
        privateStagePreviews.delete(sessionId)
        await rollbackStage(stage)
        return true
    }
    const stageTwo = sessionStore.getGateCheckpoint(sessionId, "stage-two")
    const stageTwoOwner = pending.executionPlan?.stageTwoOwner ?? (pending.requestedBy === "skill" ? "host" : "skill")
    if (solutionPages.length >= 2 && stageTwoOwner === "host" && (!stageTwo || stageTwo.status !== "answered")) {
      if (!stageTwo || stageTwo.status !== "pending") {
        const gate = createStageTwoGate(solutionPages.map((page) => page.routePath))
        if (gate) {
          const ownerWindowId = currentGateOwnerWindowId(sessionId, pending.ownerWindowId)
          const checkpoint = designGateService.startGate({
            sessionId,
            stage: "stage-two",
            runId,
            payload: {
              ...gate,
              stageRoot: stage.root,
              stageRunId: stage.runId,
              stageSessionId: stage.sessionId,
              requestedBy: pending.requestedBy,
              executionPlan: pending.executionPlan
            },
            windowId: ownerWindowId
          })
          pendingGroupPackages.set(sessionId, { ...pending, ownerWindowId: checkpoint.ownerWindowId ?? ownerWindowId })
        }
      }
      return false
    }

    let selectedRoutes = solutionPages.map((page) => page.routePath)
    if (stageTwo?.status === "answered") {
      const answer = stageTwo.answer && typeof stageTwo.answer === "object"
        ? (stageTwo.answer as Record<string, unknown>).pages
        : stageTwo.answer
      selectedRoutes = validateStageTwoSelection(answer ?? KEEP_ALL_PAGES_OPTION, selectedRoutes)
    }
    const preservedRoutes = outputMode === "insight-only"
      ? insightRoutes
      : outputMode === "solution-only"
        ? guideRoutes
        : [...insightRoutes, ...guideRoutes]
    await discardUnselectedPages(stage, selectedRoutes, preservedRoutes)
    pages = await discoverStagedHtmlPages(stage)
    if (!pages.length) throw new Error("分组包没有可提交的 HTML 页面")

    // Keep the entry page on the current session and assign siblings stable IDs.
    pages.sort((left, right) => {
      const rank = (page: typeof left) => {
        if (page.pageRole === "insight") return 3
        if (page.pageRole === "guide") return 2
        if (page.routePath === "index.html" || page.routePath === "routes/index.html" || page.routePath.endsWith("/index.html")) return 0
        return 1
      }
      return rank(left) - rank(right) || left.routePath.localeCompare(right.routePath)
    })
    const primaryBefore = manager.get(sessionId)
    let groupId = primaryBefore.meta.groupId
    let createdGroupId: string | undefined
    const createdSiblingIds: string[] = []
    const previousState = primaryBefore.state
    const previousWorkspace = primaryBefore.workspacePath
    try {
      // Static checks run before promoting an ungrouped session, so a malformed
      // package cannot leave an empty group behind.
      const provisionalRoutes = pages.map((page, index) => ({
        groupId: groupId ?? "pending-group",
        routePath: page.routePath,
        sessionId: index === 0 ? sessionId : `ds_pending_${index}`,
        pageRole: page.pageRole,
        sourceEntryPath: page.stagePath,
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }))
      const staticErrors = [
        validateOfflineLayout(stage.root, provisionalRoutes),
        validateNoExternalResources(stage.root, provisionalRoutes),
        validateLocalDependencies(stage.root, provisionalRoutes)
      ].flatMap((result) => result.errors)
      if (staticErrors.length) throw new Error(staticErrors.join("；"))

      if (!groupId) {
        const promoted = manager.promoteSessionToGroup({
          id: sessionId,
          title: `${primaryBefore.meta.title} 设计组`,
          requestId: `group-package-${runId}`.replace(/[^\w-]/g, "_")
        })
        groupId = promoted.id
        createdGroupId = groupId
      }

      const routeRows: DesignGroupRoute[] = pages.map((page, index) => ({
        groupId: groupId!,
        routePath: page.routePath,
        sessionId: index === 0 ? sessionId : `ds_${randomUUID().replace(/-/g, "")}`,
        pageRole: page.pageRole,
        sourceEntryPath: page.stagePath,
        revision: (sessionStore.getSessionRoute(index === 0 ? sessionId : "")?.revision ?? 0) + 1,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }))
      const keptHtmlPaths = new Set(pages.map((page) => page.stagePath))
      const sessions = routeRows.map((route) => ({ id: route.sessionId }))
      const installPage = async ({ route }: { filePath: string; route: DesignGroupRoute }) => {
        const isPrimary = route.sessionId === sessionId
        const targetWorkspace = isPrimary
          ? workspaces.resolveSession(primaryBefore)
          : workspaces.allocate(route.sessionId, workspaces.parent())
        const version = `pkg_${randomUUID().replace(/-/g, "")}`
        const packageRoot = path.join(targetWorkspace, DESIGN_ARTIFACTS_DIR, `${route.sessionId}_design-main`, "packages", version, "files")
        copyStagedPackageFiles(stage, packageRoot, keptHtmlPaths)
        const targetEntryPath = path.join(packageRoot, ...route.sourceEntryPath.split("/"))
        const html = fs.readFileSync(targetEntryPath, "utf8")
        const artifactPackage: DesignArtifactPackageRef = {
          version,
          entryPath: route.sourceEntryPath,
          assetCount: countPackageAssets(packageRoot, route.sourceEntryPath),
          sourceKind: "zip"
        }
        const metadata = buildDesignArtifactMetadata(targetEntryPath, {
          artifactId: `${route.sessionId}_design-main`,
          title: path.basename(route.routePath, path.extname(route.routePath)),
          sourceKind: "import_html",
          sourceLabel: route.routePath,
          skillName: pending.skill?.name ?? null,
          skillPath: pending.skill?.path ?? null,
          modelId: pending.modelId ?? null,
          designSystemId: pending.designSystemId ?? null,
          artifactPackage,
          tweaks: reconcileTweaks(readTweakDeclaration(html), null),
          preview: { thumbnailText: makeDesignThumbnailText(html) },
          variations: extractDesignVariationMetadata(html)
        }, resolveMetadataPathForHtml(targetEntryPath))
        manager.commitImportedDesign(route.sessionId, {
          createNew: !isPrimary,
          groupId,
          groupPosition: isPrimary ? primaryBefore.meta.groupPosition : sessionStore.lastGroupPosition(groupId) + 1,
          titleOverride: path.basename(route.routePath, path.extname(route.routePath)),
          workspacePath: targetWorkspace,
          workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION,
          html,
          artifactPath: targetEntryPath,
          artifactPackage,
          artifactMetadata: metadata,
          sourceInfo: { kind: "import_html", label: route.routePath, detail: "group-package" },
          userMessage: `[分组包页面：${route.routePath}]`,
          assistantMessage: "分组包页面已提交。",
          designSystemId: pending.designSystemId ?? null,
          routePath: undefined,
          operation: "group_expansion",
          telemetry: { requestId: runId, jobId: runId, commandId: runId, importSource: "group-package" }
        })
        if (!isPrimary) {
          createdSiblingIds.push(route.sessionId)
          workspaces.commitAllocation(targetWorkspace)
        }
      }
      const deliverables = await discoverStagedMarkdownDeliverables(stage)
      await commitStagedGroupPackage(sessionStore, {
        groupId,
        runId,
        sessions,
        routes: routeRows,
        deliverables: deliverables.map((item) => ({
          relativePath: item.relativePath,
          mimeType: item.mimeType,
          contentHash: createHash("sha256").update(item.content).digest("hex"),
          content: item.content
        })),
        stage,
        screenPurityPolicy: pending.executionPlan?.screenPurityPolicy,
        installPage,
        validateBrowserPage: async (filePath) => {
          const result = await validateDesignArtifactInHiddenBrowser(filePath, new AbortController().signal, { fullChecks: true })
          if (!result.ok) throw new Error(formatDesignBrowserValidation(result))
        },
        rollbackInstalled: async () => {
          for (const id of createdSiblingIds.splice(0)) {
            const snapshot = manager.get(id)
            manager.remove(id, undefined, snapshot.workspacePath ?? undefined)
          }
          if (previousWorkspace && previousState.html !== manager.get(sessionId).state.html) {
            const oldArtifactPath = previousState.artifactPath
            if (oldArtifactPath) {
              manager.commitImportedDesign(sessionId, {
                createNew: false,
                workspacePath: previousWorkspace,
                workspacePolicyVersion: primaryBefore.workspacePolicyVersion,
                html: previousState.html,
                artifactPath: oldArtifactPath,
                artifactPackage: previousState.artifactPackage,
                artifactMetadata: previousState.artifactMetadata ?? buildDesignArtifactMetadata(oldArtifactPath, {
                  artifactId: `${sessionId}_design-main`,
                  preview: { thumbnailText: makeDesignThumbnailText(previousState.html) }
                }),
                sourceInfo: previousState.sourceInfo ?? { kind: "import_html", label: primaryBefore.meta.title },
                userMessage: "恢复分组包提交前的页面。",
                assistantMessage: "已恢复提交前页面。",
                operation: "group_expansion",
                telemetry: { requestId: runId, jobId: runId, commandId: runId, importSource: "group-package-rollback" }
              })
            }
          }
          if (createdGroupId) {
            manager.setSessionGroup(sessionId, null, createdGroupId)
            manager.deleteEmptyGroup(createdGroupId)
          }
        }
      })
      pendingGroupPackages.delete(sessionId)
      privateStagePreviews.delete(sessionId)
      manager.notifyGroupsChanged()
      return true
    } catch (error) {
      pendingGroupPackages.delete(sessionId)
      privateStagePreviews.delete(sessionId)
      await rollbackStage(stage).catch(() => undefined)
      if (createdGroupId) {
        try {
          manager.setSessionGroup(sessionId, null, createdGroupId)
          manager.deleteEmptyGroup(createdGroupId)
        } catch { /* rollbackInstalled handles the normal path */ }
      }
      throw error
    }
  }
  const canvasDocuments = new CanvasDocumentService(
    sessionStore,
    manager,
    undefined,
    (id) => manager.canvasBusy(id),
    resolveCanvasDefaultModel,
    workspaces
  )
  const subscribeSession = (sender: Electron.WebContents, id: string) => {
    if (sender.isDestroyed()) return
    let ids = subscribers.get(sender.id)
    if (!ids) {
      const senderId = sender.id
      subscribers.set(senderId, (ids = new Set()))
      const subscribed = ids
      sender.on("did-navigate", () => subscribed.clear())
      sender.on("render-process-gone", () => subscribed.clear())
      sender.once("destroyed", () => subscribers.delete(senderId))
    }
    ids.add(id)
  }
  const requirementReader = createRequirementDesignReader({
    getSession: (id) => manager.get(id),
    getSessionRoute: (id) => sessionStore.getSessionRoute(id),
    available: (id) => {
      designPackageService.assertSessionAvailable(id)
      manager.assertNoPendingEdit(id)
    },
    readCanvas: (id) => canvasDocuments.readRequirementDocument(id),
    compare: createRequirementComparisonWorker(path.join(__dirname, "requirement-design-worker.js"))
  })
  const canvasController = registerDesignCanvasHandlers({
    documents: canvasDocuments,
    withGroupCreation,
    readSessionGroup: (id) => manager.getSummary(id).meta.groupId ?? null,
    isOwner: isCanvasOwner,
    onUserMutation: (id, revision) => {
      const snapshot = manager.get(id)
      if (designGoalManager.getActive(id)) {
        designGoalManager.pause(id, `用户画布编辑提交 revision ${revision}`, snapshot)
      }
    },
    onPreviewModeRequest: (sessionId, mode, window) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send("design:canvas-preview-mode", { sessionId, mode })
    },
    resolveDesignSystem: (id) => getDesignSystemById(id).info,
    workspace: () => workspaces.parent(),
    workspaces,
    readWorkspace: (id, revision) => workspaces.resolveSession(manager.get(id), revision),
    canOpen: (senderId, id) => subscribers.get(senderId)?.has(id) === true,
    canPreview: (senderId) => galleryOwners.has(senderId),
    watch: subscribeSession,
    patchViewport: (id, canvasViewport) => manager.patchUi(id, { canvasViewport }),
    readViewport: (id) => manager.get(id).state.canvasViewport,
    copyStagedEntry: designPackageService.copyStagedEntry.bind(designPackageService),
    readHtmlSession: (source) => {
      designPackageService.assertSessionAvailable(source.sessionId)
      manager.assertNoPendingEdit(source.sessionId)
      const snapshot = manager.get(source.sessionId)
      const { state } = snapshot
      if (state.canvas || !state.html.trim()) throw new Error("当前设计没有可转换的 HTML")
      if (
        snapshot.activeRunId ||
        ["generating", "asking", "questions_ready"].includes(state.generationState)
      )
        throw new Error("请等待当前设计生成完成")
      if (
        source.expectedArtifactRevision !== (state.artifactRevision ?? 0) ||
        (source.expectedTweakRevision !== undefined &&
          source.expectedTweakRevision !== (state.tweaks?.revision ?? 0))
      )
        throw new Error("设计内容已更新，请重新转换")
      workspaces.resolveSession(snapshot, source.expectedWorkspaceRevision)
      return snapshot
    }
  })
  const batchImporter = new DesignPackageBatchImporter({
    packages: designPackageService,
    workspaces,
    createGroup: (title) => manager.createGroup({ title }),
    requireGroup: (id) => sessionStore.requireGroup(id),
    deleteEmptyGroup: (id) => manager.deleteEmptyGroup(id),
    lastPosition: (id) => sessionStore.lastGroupPosition(id),
    withGroupCreation,
    listRoutes: (id) => sessionStore.listGroupRoutes(id)
  })
  const capabilities = new DesignCapabilityService({
    root: path.join(app.getPath("userData"), "design-capabilities"),
    documents: canvasDocuments,
    sessions: sessionStore,
    pushGrants,
    onAttachmentsChanged: (threadId) => {
      const trusted = getAttachmentWindow?.()
      for (const window of BrowserWindow.getAllWindows()) {
        if (
          window.isDestroyed() ||
          window.webContents.isDestroyed() ||
          canvasExecution.owns(window) ||
          (getAttachmentWindow && window !== trusted) ||
          (isCanvasOwner && !isCanvasOwner(window))
        )
          continue
        try {
          window.webContents.send(DESIGN_ATTACHMENT_IPC.changed, threadId)
        } catch (error) {
          console.warn("[Design] Could not notify attachment subscriber", error)
        }
      }
    },
    readThread: (threadId) => {
      const row = getThreadCore(threadId)
      if (!row) return null
      const metadata = parseThreadMetadata(row.metadata)
      return {
        incarnation: captureThreadIncarnation(row),
        workspacePath: metadata.workspacePath,
        eligibleForPush:
          isRegularChatThread({ thread_id: threadId, metadata }) &&
          hasOrdinaryLocalConversationShape(metadata)
      }
    }
  })
  void canvasDocuments
    .replay()
    .catch((error) => console.warn("[Design Canvas] Startup recovery failed", error))
  app.on("will-quit", () => manager.interruptAll())
  approvalDecisionBroker.subscribePending((registration) => {
    const design = runtimeDesignRuns.get(registration.runtimeThreadId)
    const request = {
      ...asDesignApprovalRequest(registration.request),
      approvalThreadId: registration.threadId
    }
    if (design) manager.approvalForRun(design.id, design.runId, request)
    else manager.approval(registration.threadId, request)
  })
  approvalDecisionBroker.subscribeRemoved((requestId) => {
    clearDesignPushResult(requestId)
    manager.approvalRemoved(requestId)
  })
  ipcMain.handle("design:sessions-migrate", (_event, seeds: DesignSessionSeed[]) => {
    for (const seed of seeds) {
      if (
        seed.meta.kind === "canvas" ||
        sessionStore.wasDeleted(seed.id) ||
        sessionStore.get(seed.id)
      )
        continue
      migrateLegacySeed(seed)
    }
    return manager.list()
  })
  ipcMain.handle("design:sessions-list", (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (
      owner?.webContents === event.sender &&
      event.senderFrame === event.sender.mainFrame &&
      !galleryOwners.has(event.sender.id)
    ) {
      const id = event.sender.id
      galleryOwners.add(id)
      event.sender.once("destroyed", () => galleryOwners.delete(id))
    }
    return manager.list()
  })
  function migrateLegacySeed(seed: DesignSessionSeed) {
    const workspacePath = probeLegacyDesignWorkspace(
      seed.id,
      seed.workspacePath,
      seed.state.artifactPath,
      app.getPath("userData")
    )
    const savedArtifact =
      workspacePath && seed.state.artifactPath
        ? readSavedDesignArtifactFile(seed.state.artifactPath, workspacePath)
        : undefined
    const artifact = savedArtifact?.success
      ? savedArtifact
      : workspacePath
        ? readDesignArtifact(`${seed.id}_design-main`, workspacePath)
        : undefined
    const state = { ...seed.state }
    if (artifact && artifact.success && artifact.html) {
      state.html = artifact.html
      state.artifactPath = artifact.filePath ?? state.artifactPath
      if (artifact.metadata?.assetBackedPreview) state.assetBackedPreview = true
      if (artifact.metadata?.artifactPackage)
        state.artifactPackage = artifact.metadata.artifactPackage
    }
    const hasExternalArtifact = Boolean(
      state.artifactPath || state.artifactPackage || state.assetBackedPreview
    )
    if (workspacePath || hasExternalArtifact) {
      const release = workspacePath ? workspaces.beginBinding(workspacePath) : undefined
      try {
        return manager.create({ id: seed.id, meta: seed.meta, state, workspacePath }, true)
      } finally {
        release?.()
      }
    }
    const target = workspaces.allocate(seed.id)
    try {
      const snapshot = manager.create(
        {
          id: seed.id,
          meta: seed.meta,
          state,
          workspacePath: target,
          workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION
        },
        true
      )
      workspaces.commitAllocation(target)
      return snapshot
    } catch (error) {
      workspaces.discardEmpty(target)
      throw error
    }
  }
  function requireDesignOwner(event: IpcMainInvokeEvent) {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (
      !owner ||
      owner.isDestroyed() ||
      owner.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      (isCanvasOwner && !isCanvasOwner(owner))
    )
      throw new Error("设计请求来自无效窗口")
    return owner
  }

  function assertDesignSessionExportable(id: string, exportedAt = formatHookDateTime(Date.now())!): {
    snapshot: DesignSessionSnapshot
    payload: ReturnType<typeof buildDesignSessionExport>
  } {
    designPackageService.assertSessionAvailable(id)
    const snapshot = manager.get(id)
    if (!snapshot) throw new Error("设计会话不存在")
    const goal = designGoalRunner?.projection(id) ?? null
    const running =
      Boolean(snapshot.activeRunId) ||
      Boolean(manager.getActiveRun(id)) ||
      manager.canvasBusy(id) ||
      snapshot.state.generationState === "generating" ||
      snapshot.state.generationState === "asking" ||
      snapshot.meta.generationState === "waiting_approval" ||
      Boolean(snapshot.state.pendingApproval) ||
      Boolean(snapshot.state.pendingUserInput) ||
      Boolean(snapshot.state.pendingUserInputs?.length) ||
      snapshot.state.messages.some((message) => message.isStreaming) ||
      goal?.state?.status === "active" ||
      snapshot.goal?.state?.status === "active"
    if (running) throw new Error("运行中，无法导出")

    const payload = buildDesignSessionExport(snapshot, {
      group: snapshot.meta.groupId ? sessionStore.getGroup(snapshot.meta.groupId) : null,
      goal,
      exportedAt
    })
    if (payload.messages.length === 0) throw new Error("暂无可导出的消息")
    return { snapshot, payload }
  }

  function validateGroupDefaults(
    input: Partial<DesignGroupDefaults> = {}
  ): Partial<DesignGroupDefaults> {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("分组默认设置无效")
    const defaults = { ...input }
    const {
      defaultDesignSystemId: system,
      defaultModelId: model,
      defaultRequirementContext: context,
      defaultWorkspaceParentPath: parent,
      defaultOutputMode: mode
    } = defaults
    if (system != null && (typeof system !== "string" || !getDesignSystemById(system).info))
      throw new Error("设计系统不可用")
    if (
      model != null &&
      (typeof model !== "string" || !model.trim() || !getDesignModelConfig(model))
    )
      throw new Error("所选模型不可用")
    if (parent != null) defaults.defaultWorkspaceParentPath = canonicalDesignDirectory(parent)
    if (mode !== undefined && mode !== "html" && mode !== "vector") throw new Error("输出格式无效")
    if (context != null) {
      if (
        typeof context.requirementId !== "string" ||
        !context.requirementId.trim() ||
        typeof context.title !== "string" ||
        !context.title.trim() ||
        (context.summary !== undefined && typeof context.summary !== "string")
      )
        throw new Error("需求上下文无效")
      defaults.defaultRequirementContext = {
        requirementId: context.requirementId,
        title: context.title,
        summary: context.summary
      }
    }
    return defaults
  }

  ipcMain.handle("design:groups-list", (event) => {
    requireDesignOwner(event)
    return manager.listGroups()
  })
  ipcMain.handle("design:group-create", (event, request: DesignGroupCreateRequest) => {
    requireDesignOwner(event)
    return manager.createGroup({
      title: request.title,
      defaults: validateGroupDefaults(request.defaults)
    })
  })
  ipcMain.handle("design:group-rename", (event, request: DesignGroupRenameRequest) => {
    requireDesignOwner(event)
    assertGroupAvailable(request.id)
    return manager.renameGroup(request.id, request.title, request.expectedTitle)
  })
  ipcMain.handle("design:group-defaults-set", (event, request: DesignGroupDefaultsRequest) => {
    requireDesignOwner(event)
    assertGroupAvailable(request.id)
    return manager.setGroupDefaults(request.id, validateGroupDefaults(request.defaults))
  })
  ipcMain.handle("design:group-pin", (event, request: DesignPinRequest) => {
    requireDesignOwner(event)
    assertGroupAvailable(request.id)
    return manager.setGroupPinned(request.id, request.pinned)
  })
  ipcMain.handle("design:group-reorder", (event, request: DesignReorderRequest) => {
    requireDesignOwner(event)
    assertGroupAvailable(request.id)
    return manager.reorderGroup(request.id, request.beforeId)
  })

  function mutateMembership<T>(event: IpcMainInvokeEvent, id: string, work: () => T) {
    requireDesignOwner(event)
    return withDesignSessionMutationLock(id, async () => {
      assertGroupAvailable(manager.getSummary(id).meta.groupId)
      return work()
    })
  }
  ipcMain.handle("design:group-promote", (event, request: DesignGroupPromoteRequest) =>
    mutateMembership(event, request.id, () =>
      manager.promoteSessionToGroup({
        ...request,
        defaults: validateGroupDefaults(request.defaults)
      })
    )
  )
  ipcMain.handle(
    "design:session-expand-to-group",
    (event, request: DesignSessionExpandToGroupRequest) =>
      withDesignSessionMutationLock(request.sessionId, async () => {
        requireDesignOwner(event)
        designPackageService.assertSessionAvailable(request.sessionId)
        const before = manager.get(request.sessionId)
        assertGroupAvailable(before.meta.groupId)
        const execute = () => groupExpansionService.expand(request)
        const result = before.meta.groupId
          ? await withGroupCreation(before.meta.groupId, async () => execute())
          : execute()
        manager.notifyGroupsChanged()
        return result
      })
  )
  ipcMain.handle("design:session-group-set", (event, request: DesignSessionGroupRequest) =>
    mutateMembership(event, request.id, () => {
      assertGroupAvailable(request.groupId)
      return manager.setSessionGroup(request.id, request.groupId, request.expectedGroupId)
    })
  )
  ipcMain.handle("design:group-routes-list", (event, groupId: string) => {
    requireDesignOwner(event)
    assertGroupAvailable(groupId)
    return sessionStore.listGroupRoutes(groupId)
  })
  ipcMain.handle("design:group-flow-map", async (event, groupId: string) => {
    requireDesignOwner(event)
    assertGroupAvailable(groupId)
    const members = sessionStore.groupMemberIds(groupId).map((sessionId) => manager.get(sessionId))
    const sessions = await Promise.all(members.map(async (session) => ({
      ...session,
      canvasDocument: session.meta.kind === "canvas"
        ? await canvasDocuments.readFlowDocument(session.id).catch(() => null)
        : null
    })))
    return buildDesignGroupFlowMap(groupId, {
      listRoutes: (id) => sessionStore.listGroupRoutes(id),
      listSessions: () => sessions,
      revision: () => Date.now()
    })
  })
  ipcMain.handle(
    "design:group-route-resolve",
    (event, request: { groupId: string; routePath: string }) => {
      requireDesignOwner(event)
      assertGroupAvailable(request.groupId)
      return sessionStore.resolveGroupRoute(
        request.groupId,
        normalizeDesignGroupRoutePath(request.routePath)
      )
    }
  )
  ipcMain.handle(
    "design:session-route-update",
    (event, request: {
      sessionId: string
      routePath: string
      pageRole?: DesignPageRole
      expectedRevision?: number
    }) =>
      withDesignSessionMutationLock(request.sessionId, async () => {
        requireDesignOwner(event)
        const groupId = manager.getSummary(request.sessionId).meta.groupId
        assertGroupAvailable(groupId)
        return manager.updateSessionRoute({
          ...request,
          routePath: normalizeDesignGroupRoutePath(request.routePath)
        })
      })
  )
  async function runGroupExport(
    event: IpcMainInvokeEvent,
    request: { groupId: string; format: "zip" | "folder"; destinationPath?: string }
  ) {
    requireDesignOwner(event)
    assertGroupAvailable(request.groupId)
    if (groupCreations.has(request.groupId)) throw new Error("分组正在导入或生成，请稍后重试")
    let destinationPath = request.destinationPath
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!destinationPath && request.format === "zip") {
      const picked = owner
        ? await dialog.showSaveDialog(owner, {
            title: "导出设计组离线 ZIP",
            filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }]
          })
        : await dialog.showSaveDialog({
            title: "导出设计组离线 ZIP",
            filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }]
          })
      if (picked.canceled || !picked.filePath) return { success: false, format: request.format, canceled: true }
      destinationPath = picked.filePath
    }
    if (!destinationPath && request.format === "folder") {
      const picked = owner
        ? await dialog.showOpenDialog(owner, { title: "选择设计组离线目录", properties: ["openDirectory", "createDirectory"] })
        : await dialog.showOpenDialog({ title: "选择设计组离线目录", properties: ["openDirectory", "createDirectory"] })
      if (picked.canceled || !picked.filePaths[0]) return { success: false, format: request.format, canceled: true }
      destinationPath = picked.filePaths[0]
    }
    assertGroupAvailable(request.groupId)
    if (groupCreations.has(request.groupId)) throw new Error("分组正在导入或生成，请稍后重试")
    return groupExportService.export({ ...request, destinationPath })
  }
  ipcMain.handle("design:group-export-zip", (event, request: { groupId: string; destinationPath?: string }) =>
    runGroupExport(event, { ...request, format: "zip" })
  )
  ipcMain.handle("design:group-export-folder", (event, request: { groupId: string; destinationPath?: string }) =>
    runGroupExport(event, { ...request, format: "folder" })
  )
  ipcMain.handle("design:group-deliverables-list", (event, groupId: string) => {
    requireDesignOwner(event)
    assertGroupAvailable(groupId)
    if (groupCreations.has(groupId)) throw new Error("分组正在生成或导入，请稍后重试")
    return sessionStore.listGroupDeliverables(groupId)
  })
  ipcMain.handle(
    "design:gate-start",
    (event, request: { sessionId: string; stage: DesignGateStage; runId: string; payload: unknown }) => {
      requireDesignOwner(event)
      designPackageService.assertSessionAvailable(request.sessionId)
      if (!request.runId || typeof request.runId !== "string") throw new Error("设计门控运行 ID 无效")
      if (request.stage !== "stage-minus-one" && request.stage !== "stage-two")
        throw new Error("设计门控阶段无效")
      let payload = request.payload
      if (request.stage === "stage-minus-one") {
        // Stage -1 is a host-owned contract. Ignore arbitrary renderer/model
        // questions so a client cannot weaken the three required modes.
        payload = createStageMinusOneGate()
      } else {
        const candidateNames =
          payload && typeof payload === "object" && !Array.isArray(payload)
            ? (payload as { pageNames?: unknown }).pageNames
            : undefined
        if (!Array.isArray(candidateNames) || candidateNames.some((item) => typeof item !== "string"))
          throw new Error("Stage 2 页面候选无效")
        const pageNames = candidateNames as string[]
        const gate = createStageTwoGate(pageNames)
        if (!gate) throw new Error("候选页面少于 2 个，无需 Stage 2 门控")
        payload = gate
      }
      return designGateService.startGate({ ...request, payload, windowId: event.sender.id })
    }
  )
  ipcMain.handle("design:gate-checkpoint-get", (event, request: { sessionId: string; stage: DesignGateStage }) => {
    requireDesignOwner(event)
    designPackageService.assertSessionAvailable(request.sessionId)
    return designGateService.resumeGate(request.sessionId, request.stage, event.sender.id)
  })
  const recoverPendingGroupPackage = (sessionId: string): PendingGroupPackage | null => {
    const checkpoint = sessionStore.getGateCheckpoint(sessionId, "stage-two")
    const payload = checkpoint?.payload && typeof checkpoint.payload === "object"
      ? checkpoint.payload as Record<string, unknown>
      : null
    const stageRoot = typeof payload?.stageRoot === "string" ? payload.stageRoot : ""
    const failRecovery = () => {
      if (!checkpoint) return
      try { designGateService.invalidateGate(sessionId, "stage-two", "failed") } catch { /* best effort */ }
    }
    if (
      !checkpoint || checkpoint.sessionId !== sessionId || checkpoint.stage !== "stage-two" ||
      !checkpoint.runId || !stageRoot || !fs.existsSync(stageRoot)
    ) {
      if (checkpoint && checkpoint.sessionId === sessionId && checkpoint.stage === "stage-two") failRecovery()
      return null
    }
    let tmpRoot: string
    try { tmpRoot = fs.realpathSync(os.tmpdir()) } catch { failRecovery(); return null }
    let realStage: string
    try {
      realStage = fs.realpathSync(stageRoot)
      if (!fs.statSync(realStage).isDirectory()) throw new Error("stage is not a directory")
    } catch {
      failRecovery()
      return null
    }
    if (realStage !== tmpRoot && !realStage.startsWith(tmpRoot + path.sep)) {
      failRecovery()
      return null
    }
    let marker: { runId?: unknown; sessionId?: unknown } = {}
    try {
      marker = JSON.parse(fs.readFileSync(path.join(realStage, ".design-group-stage.json"), "utf8"))
    } catch {
      failRecovery()
      return null
    }
    if (
      marker.runId !== checkpoint.runId || marker.sessionId !== sessionId ||
      (typeof payload?.stageRunId === "string" && payload.stageRunId !== marker.runId) ||
      (typeof payload?.stageSessionId === "string" && payload.stageSessionId !== marker.sessionId)
    ) {
      failRecovery()
      return null
    }
    const stage: PrivateGroupStage = {
      stageId: path.basename(realStage),
      root: realStage,
      routesRoot: path.join(realStage, "routes"),
      insightRoot: path.join(realStage, "insight"),
      guideRoot: path.join(realStage, "guide"),
      deliverablesRoot: path.join(realStage, "deliverables"),
      runId: checkpoint.runId,
      sessionId
    }
    const pending: PendingGroupPackage = {
      stage,
      runId: checkpoint.runId,
      sessionId,
      ownerWindowId: checkpoint.ownerWindowId ?? 0,
      requestedBy: payload?.requestedBy === "explicit" || payload?.requestedBy === "skill"
        ? payload.requestedBy
        : "auto",
      executionPlan: payload?.executionPlan && typeof payload.executionPlan === "object"
        ? payload.executionPlan as DesignExecutionPlan
        : undefined
    }
    pendingGroupPackages.set(sessionId, pending)
    privateStagePreviews.set(sessionId, { stage, runId: checkpoint.runId })
    return pending
  }
  ipcMain.handle("design:gate-answer-submit", async (event, answer: Omit<DesignGateAnswer, "windowId">) => {
    requireDesignOwner(event)
    designPackageService.assertSessionAvailable(answer.sessionId)
    const saved = designGateService.submitGate({ ...answer, windowId: event.sender.id })
    if (saved.status === "answered" && answer.stage === "stage-two") {
      const pending = pendingGroupPackages.has(answer.sessionId) || recoverPendingGroupPackage(answer.sessionId)
      if (!pending) {
        const recovered = sessionStore.getGateCheckpoint(answer.sessionId, "stage-two")
        if (recovered?.status === "failed") return recovered
      }
      if (!pending) return saved
      try {
        await commitPendingGroupPackage(answer.sessionId)
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error))
      }
    }
    return saved
  })
  ipcMain.handle("design:gate-cancel", (event, request: { sessionId: string; stage: DesignGateStage }) => {
    requireDesignOwner(event)
    designPackageService.assertSessionAvailable(request.sessionId)
    const checkpoint = designGateService.resumeGate(request.sessionId, request.stage, event.sender.id)
    if (!checkpoint) throw new Error("设计门控不存在或已结束")
    return designGateService.cancelGate(request.sessionId, request.stage, {
      sessionId: request.sessionId,
      runId: checkpoint.runId,
      requestId: checkpoint.requestId,
      windowId: event.sender.id
    })
  })
  ipcMain.handle("design:session-reorder", (event, request: DesignReorderRequest) =>
    mutateMembership(event, request.id, () => manager.reorderSession(request.id, request.beforeId))
  )
  ipcMain.handle("design:session-pin", (event, request: DesignPinRequest) =>
    mutateMembership(event, request.id, () => manager.setSessionPinned(request.id, request.pinned))
  )

  function assertRequirementDesignNamespace(id: string, workspace: string, requireVacant: boolean) {
    if (
      !/^ds_[a-z0-9_-]+$/.test(id) ||
      id.length > 108 ||
      makeSafeDesignId(id) !== id ||
      id.endsWith("_design-main")
    )
      throw new Error("需求设计会话 ID 无效")
    // HTML artifacts and canvas/context directories use two names per design.
    const suffix = "_design-main"
    const other = sessionStore.get(id + suffix)
    if (
      other?.workspacePath &&
      designWorkspaceIsInside(workspace, other.workspacePath) &&
      designWorkspaceIsInside(other.workspacePath, workspace)
    )
      throw new Error("需求工作目录中的设计产物名称冲突")
    workspaces.assertArtifactDirectories(workspace, id, requireVacant)
  }

  ipcMain.handle("design:session-create", async (event, seed: DesignSessionCreateRequest) => {
    requireDesignOwner(event)
    return withGroupCreation(seed.groupId, () => createPromptSession(event, seed))
  })
  async function createPromptSession(event: IpcMainInvokeEvent, seed: DesignSessionCreateRequest) {
    initialDesignSettings(seed.initialSettings)
    if (seed.meta.kind === "canvas") throw new Error("请通过画布入口创建会话")
    if (seed.state.brief) throw new Error("澄清状态由设计会话维护")
    if (seed.state.outputMode === "vector") {
      checkCanvasId(seed.id)
      const constraint = designVectorConstraint(seed.state)
      if (constraint) throw new Error(constraint)
    }
    let borrowedWorkspace: string | null = null
    if (seed.requirementWorkspace !== undefined) {
      if (seed.workspaceParentPath !== undefined) throw new Error("请选择一种设计工作目录来源")
      requireDesignOwner(event)
      borrowedWorkspace = await resolveRequirementDesignWorkspace(seed.requirementWorkspace)
      requireDesignOwner(event)
    }
    const existing = sessionStore.get(seed.id)
    if (existing) {
      manager.assertCreationMatches(seed.id, {
        groupId: seed.groupId,
        initialSettings: seed.initialSettings,
        designSystemId: seed.state.selectedDesignSystemId ?? seed.meta.designSystemId
      })
      return existing
    }
    if (sessionStore.wasDeleted(seed.id)) throw new Error("设计会话已删除")
    if (!seed.state.html && !seed.state.draftPreview) validateSelection(seed.state)
    const workspacePath =
      borrowedWorkspace ?? workspaces.allocate(seed.id, seed.workspaceParentPath)
    if (borrowedWorkspace) {
      if (
        seed.state.artifactPath ||
        seed.state.artifactPackage ||
        seed.state.canvas ||
        seed.state.draftPreview
      )
        throw new Error("请选择新设计作为需求工作目录的创建目标")
      const release = workspaces.beginBinding(workspacePath)
      try {
        workspaces.assertAllocated(workspacePath)
        assertRequirementDesignNamespace(seed.id, workspacePath, true)
        return manager.create({
          id: seed.id,
          meta: seed.meta,
          state: seed.state,
          workspacePath,
          groupId: seed.groupId,
          initialSettings: seed.initialSettings,
          telemetryContext: seed.telemetryContext,
          telemetry: seed.telemetry,
          workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION
        })
      } finally {
        // Creating a seed only writes to the session store. The borrowed root belongs to Requirements.
        release()
      }
    }
    try {
      const snapshot = manager.create({
        id: seed.id,
        meta: seed.meta,
        state: seed.state,
        workspacePath,
        groupId: seed.groupId,
        initialSettings: seed.initialSettings,
        telemetryContext: seed.telemetryContext,
        telemetry: seed.telemetry,
        workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION
      })
      workspaces.commitAllocation(workspacePath)
      return snapshot
    } catch (error) {
      workspaces.discardEmpty(workspacePath)
      throw error
    }
  }
  ipcMain.handle(
    "design:session-open",
    (event, id: string, options?: { preserveWorkspace: true }) => {
      manager.syncArtifacts()
      subscribeSession(event.sender, id)
      // Attaching the subscriber and taking the snapshot have no await between them.
      let snapshot = manager.get(id)
      if (
        !options?.preserveWorkspace &&
        !snapshot.workspacePolicyVersion &&
        !snapshot.state.canvas &&
        !snapshot.state.artifactPath &&
        !snapshot.state.artifactPackage &&
        !snapshot.state.assetBackedPreview &&
        !snapshot.activeRunId
      ) {
        const source = probeLegacyDesignWorkspace(
          id,
          snapshot.workspacePath,
          null,
          app.getPath("userData")
        )
        const hasContext =
          snapshot.workspacePath &&
          fs.existsSync(
            path.join(snapshot.workspacePath, DESIGN_ARTIFACTS_DIR, makeSafeDesignId(id), "context")
          )
        if (!source && !hasContext) {
          const workspace = workspaces.allocate(id)
          try {
            snapshot = manager.setWorkspace(
              id,
              workspace,
              undefined,
              DESIGN_WORKSPACE_POLICY_VERSION
            )
            workspaces.commitAllocation(workspace)
          } catch (error) {
            workspaces.discardEmpty(workspace)
            throw error
          }
        }
      }
      if (snapshot.workspacePath && fs.existsSync(snapshot.workspacePath))
        designPackageService.sweepStaleStagingDirs(snapshot.workspacePath)
      if (sessionStore.listWorkspaceRelocations().some((entry) => entry.id === id))
        retryWorkspaceRelocation(id)
      return withGoalProjection(snapshot)
    }
  )
  ipcMain.handle(
    "design:session-export",
    async (event, id: string): Promise<DesignSessionExportResult> => {
      try {
        requireDesignOwner(event)
        const exportedAt = formatHookDateTime(Date.now())!
        const initial = assertDesignSessionExportable(id, exportedAt)
        const title = initial.payload.thread.title
        const defaultPath = `${safeConversationFileName(title)}-session-${exportedAt.slice(0, 10)}.zip`
        const options = {
          title: "导出会话",
          defaultPath,
          filters: [{ name: "Zip Archive", extensions: ["zip"] }]
        }
        const owner =
          BrowserWindow.fromWebContents(event.sender) ??
          BrowserWindow.getFocusedWindow() ??
          BrowserWindow.getAllWindows()[0]
        const result = owner
          ? await dialog.showSaveDialog(owner, options)
          : await dialog.showSaveDialog(options)
        if (result.canceled || !result.filePath) return { success: false, canceled: true }

        return await withDesignSessionMutationLock(id, async () => {
          requireDesignOwner(event)
          const latest = assertDesignSessionExportable(id, exportedAt)
          const rawApiCall = getCapturedRawApiCall(
            makeDesignAgentThreadId(id, SINGLE_DESIGN_TAB_ID)
          )
          writeDesignSessionZip(result.filePath!, latest.payload, rawApiCall)
          return { success: true, filePath: result.filePath! }
        })
      } catch (error) {
        console.error("[Design] exportSession error:", error)
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )
  ipcMain.handle(
    "design:session-goal-control",
    async (event, input: { sessionId: string; message: string; modelId?: string }) => {
      requireCanvasSubscriber(event, input.sessionId)
      if (!designGoalRunner) throw new Error("Design Goal runtime is not ready")
      return withDesignSessionMutationLock(input.sessionId, () =>
        designGoalRunner!.control(input.sessionId, input.message, { modelId: input.modelId })
      )
    }
  )
  ipcMain.handle(
    "design:session-goal-state",
    (event, sessionId: string) => {
      requireCanvasSubscriber(event, sessionId)
      return designGoalRunner?.projection(sessionId) ?? designGoalManager.emptyProjection()
    }
  )
  ipcMain.handle(
    "design:session-goal-events",
    (event, sessionId: string, limit?: number) => {
      requireCanvasSubscriber(event, sessionId)
      return designGoalRunner?.events(sessionId, limit) ?? []
    }
  )
  ipcMain.handle(
    "design:session-commit-review-open",
    (
      event,
      input: {
        id: string
        source: "artifact" | "approval"
        requestId?: string
        expectedArtifactRevision?: number
      }
    ) =>
      withDesignSessionMutationLock(input.id, async () => {
        requireDesignSubscriber(event, input.id)
        const snapshot = manager.get(input.id)
        const scope = readDesignConversation(input.id)
        const binding = await readTaskCommitBinding({ kind: "design", id: input.id })
        if (!scope || !binding) throw new Error("请先在任务提交设置中选择工作树")
        const approval = input.requestId ? approvalDecisionBroker.get(input.requestId) : null
        if (input.source === "approval") {
          if (
            !approval ||
            approval.request.operation !== "git_commit" ||
            snapshot.state.pendingApproval?._orchestratorRequestId !== input.requestId ||
            runtimeDesignRuns.get(approval.runtimeThreadId)?.id !== input.id
          ) {
            throw new Error("设计提交审批已过期")
          }
        } else if (
          input.source !== "artifact" ||
          snapshot.activeRunId ||
          (snapshot.state.canvas?.revision ?? snapshot.state.artifactRevision ?? 0) !==
            input.expectedArtifactRevision
        ) {
          throw new Error("设计产物已发生变化，请刷新后提交")
        }

        const requested = approval?.request.suggestedGitWorktreePath ?? undefined
        const artifact =
          input.source === "artifact"
            ? snapshot.state.canvas
              ? await canvasDocuments.projectedFile(input.id)
              : snapshot.state.artifactPath
            : undefined
        const selectedScope =
          requested ??
          (artifact
            ? binding.repositoryPaths.find((root) => {
                const relative = path.relative(root, artifact)
                return (
                  relative &&
                  !relative.startsWith(".." + path.sep) &&
                  relative !== ".." &&
                  !path.isAbsolute(relative)
                )
              })
            : undefined)
        const target = await resolveTaskCommitTarget(
          { kind: "design", id: input.id },
          scope.workspacePath,
          selectedScope,
          binding.version
        )
        if ("error" in target) throw new Error(target.error)
        const base = approval?.request.suggestedCommitFileBasePath || target.worktreePath
        const absoluteFiles = new Set(
          artifact
            ? [path.resolve(artifact)]
            : (approval?.request.suggestedCommitFilePaths ?? []).map((file) =>
                path.resolve(base, file)
              )
        )
        const files = [...absoluteFiles]
          .map((file) => path.relative(target.worktreePath, file))
          .filter(
            (file) =>
              file && !path.isAbsolute(file) && file !== ".." && !file.startsWith(".." + path.sep)
          )
        if (!files.length) throw new Error("当前设计没有可提交的已授权文件")
        requireDesignSubscriber(event, input.id)
        if (approval && approvalDecisionBroker.get(approval.request.id) !== approval)
          throw new Error("设计提交审批已过期")
        return createDesignCommitReview({
          sessionId: input.id,
          owner: event.sender.id,
          workspaceRevision: scope.workspaceRevision,
          artifactRevision:
            input.source === "artifact" ? input.expectedArtifactRevision : undefined,
          requestId: approval?.request.id,
          workspacePath: scope.workspacePath,
          worktreePath: target.worktreePath,
          bindingVersion: binding.version,
          absoluteFiles,
          files,
          message: approval?.request.suggestedCommitMessage || "更新设计产物",
          repositories: [
            { path: target.worktreePath, displayPath: target.worktreePath, gitRoot: target.gitRoot }
          ]
        })
      })
  )

  ipcMain.handle("design:session-approval-decide", (event, input: DesignApprovalCommand) => {
    assertDesignSessionNotDeleting(input.id)
    requireDesignSubscriber(event, input.id)
    const registration = approvalDecisionBroker.get(input.requestId)
    const ownership = registration && runtimeDesignRuns.get(registration.runtimeThreadId)
    const snapshot = manager.get(input.id)
    if (
      !registration ||
      ownership?.id !== input.id ||
      ownership.runId !== input.runId ||
      snapshot.state.pendingApproval?._orchestratorRequestId !== input.requestId ||
      registration.request.tool_call.id !== input.toolCallId
    )
      return { accepted: false }
    const isCommit = registration.request.operation === "git_commit"
    const isPush = registration.request.operation === "git_push"
    if (
      !registration.request.allowed_approval_types.includes(input.decision) &&
      !(isPush && input.decision === "error")
    )
      return { accepted: false }
    const review =
      isCommit && input.decision === "approve" && input.receiptId
        ? requireDesignCommitReview(input.receiptId, input.id, event.sender.id)
        : null
    const commitResult =
      review && review.requestId === input.requestId
        ? readDesignCommitReviewReceipt(input.id, review.reviewId)
        : null
    if (isCommit && input.decision === "approve" && !commitResult) return { accepted: false }
    const pushResult =
      isPush && input.decision !== "reject" ? getDesignPushResult(input.requestId) : undefined
    if (
      isPush &&
      input.decision !== "reject" &&
      (!pushResult || pushResult.success !== (input.decision === "approve"))
    )
      return { accepted: false }
    const result = approvalDecisionBroker.decide({
      source: { kind: "desktop", webContentsId: event.sender.id },
      requestId: input.requestId,
      decision: {
        type: input.decision,
        tool_call_id: input.toolCallId,
        pushResult,
        ...(commitResult
          ? { commitResult: { success: true, commitMessage: commitResult.commitMessage } }
          : {})
      }
    })
    return { accepted: result.accepted }
  })

  registerDesignSessionSettingsHandler(ipcMain, requireDesignSubscriber, (request) =>
    manager.patchSettings(request)
  )
  ipcMain.handle("design:session-prompt-preview", (event, id: string) => {
    requireDesignSubscriber(event, id)
    const preview = canPreviewSystemPrompt() ? getCapturedSystemPromptPreview(previewId(id)) : null
    return { prompt: preview?.prompt ?? null, updatedAt: preview?.updatedAt ?? null }
  })
  ipcMain.handle("design:session-constraints", (event, id: string) => {
    requireDesignSubscriber(event, id)
    return { rules: ruleSummaries.get(id) ?? designRules(manager.get(id)) }
  })

  ipcMain.handle("design:session-close", (event, id: string) => {
    subscribers.get(event.sender.id)?.delete(id)
  })
  ipcMain.handle(
    "design:session-patch",
    async (
      _event,
      { id, patch, meta }: { id: string; patch: Partial<TabState>; meta?: Partial<SessionMeta> }
    ) => {
      if (meta) {
        const editable = { ...meta }
        delete editable.groupId
        delete editable.groupPosition
        delete editable.pinned
        meta = Object.keys(editable).length ? editable : undefined
      }
      if (meta && "titleOverride" in meta) throw new Error("请通过设计稿改名接口更新名称")
      designPackageService.assertSessionAvailable(id)
      const current = manager.get(id).state
      if ("brief" in patch || "outputMode" in patch || (current.brief && "answers" in patch))
        throw new Error("请通过设计澄清接口更新状态")
      if (
        current.canvas &&
        Object.keys(patch).length === 1 &&
        (patch.selectedDesignSystemId === null ||
          typeof patch.selectedDesignSystemId === "string") &&
        !meta
      ) {
        requireCanvasAttachment(_event, id)
        const info = patch.selectedDesignSystemId
          ? getDesignSystemById(patch.selectedDesignSystemId).info
          : null
        if (patch.selectedDesignSystemId && !info) throw new Error("设计系统不可用")
        return manager.setCanvasDesignSystem(id, info ?? null)
      }
      if (
        current.canvas &&
        !meta &&
        Object.keys(patch).length &&
        Object.keys(patch).every((key) =>
          ["attachedFiles", "attachedImage", "attachedCanvasImages"].includes(key)
        )
      ) {
        requireCanvasSubscriber(_event, id)
        canvasDocuments.assertEditable(id)
        validateCanvasReferences(patch)
        const updates: Partial<TabState> = {}
        if ("attachedFiles" in patch)
          updates.attachedFiles =
            patch.attachedFiles?.map((file) => ({
              ...((typeof (file as { draftJobId?: unknown }).draftJobId === "string" &&
                Number.isInteger((file as { draftJobAttempt?: unknown }).draftJobAttempt))
                ? {
                    draftJobId: (file as unknown as { draftJobId: string }).draftJobId,
                    draftJobAttempt: (file as unknown as { draftJobAttempt: number }).draftJobAttempt
                  }
                : {}),
              ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
              ...(file.attachmentScope ? { attachmentScope: file.attachmentScope } : {}),
              filename: file.filename,
              filePath: "",
              mimeType: typeof file.mimeType === "string" ? file.mimeType : "",
              content: file.content,
              size: file.size,
              truncated: file.truncated === true,
              ...(file.image ? { image: file.image } : {}),
              ...(file.embeddedImages ? { embeddedImages: file.embeddedImages } : {}),
              ...(file.embeddedImageCount !== undefined ? { embeddedImageCount: file.embeddedImageCount } : {}),
              ...(file.figureAnchors ? { figureAnchors: file.figureAnchors } : {}),
              ...(file.visualNotice ? { visualNotice: file.visualNotice } : {})
            })) ?? null
        if ("attachedImage" in patch) {
          const image = patch.attachedImage
          updates.attachedImage = image
            ? { ...image, previewUrl: `data:${image.mimeType};base64,${image.base64}` }
            : null
        }
        if ("attachedCanvasImages" in patch)
          updates.attachedCanvasImages = await canvasDocuments.imageReferences(
            id,
            patch.attachedCanvasImages ?? []
          )
        requireCanvasSubscriber(_event, id)
        canvasDocuments.assertEditable(id)
        return manager.patch(id, updates)
      }
      if (
        current.canvas ||
        patch.canvas ||
        patch.canvasRun ||
        meta?.canvas ||
        meta?.kind === "canvas"
      )
        throw new Error("画布文档状态由画布服务维护")
      if (
        !current.html &&
        !current.draftPreview &&
        (patch.creationSelection || patch.selectedDesignSystemId !== undefined)
      )
        validateSelection({ ...current, ...patch })
      return manager.patch(id, patch, meta)
    }
  )
  ipcMain.handle("design:session-rename", (event, request: DesignSessionRenameRequest) => {
    requireDesignSubscriber(event, request?.id)
    designPackageService.assertSessionAvailable(request.id)
    return manager.rename(request)
  })
  ipcMain.handle(
    "design:session-ui-patch",
    (
      _event,
      { id, patch }: { id: string; patch: import("../../shared/design-ui-patch").DesignUiPatch }
    ) => manager.patchUi(id, patch)
  )
  ipcMain.handle(
    "design:session-tweak",
    (event, { id, command }: { id: string; command: DesignTweakCommand }) => {
      requireDesignSubscriber(event, id)
      designPackageService.assertSessionAvailable(id)
      workspaces.resolveSession(manager.get(id))
      const snapshot = manager.tweak(id, command)
      if (
        (command.scope === "artifact" || !snapshot.state.draftPreview) &&
        snapshot.state.artifactPath
      ) {
        try {
          writeDesignArtifactMetadata(
            snapshot.state.artifactPath,
            { tweaks: snapshot.state.tweaks },
            resolveMetadataPathForHtml(snapshot.state.artifactPath)
          )
        } catch (error) {
          console.warn("[Design] Tweaks metadata projection failed; database state retained", error)
        }
      }
      return snapshot
    }
  )
  ipcMain.handle(
    "design:preview-visible",
    (_event, { id, runId, revision }: { id: string; runId: string; revision: number }) =>
      manager.previewVisible(id, runId, revision)
  )
  ipcMain.handle("design:inspect-editable", (_event, id: string) => {
    designPackageService.assertSessionAvailable(id)
    return manager.inspectEditable(id)
  })
  ipcMain.handle("design:direct-edit", (event, { id, command }) =>
    withDesignSessionMutationLock(id, async () => {
      requireDesignSubscriber(event, id)
      designPackageService.assertSessionAvailable(id)
      workspaces.resolveSession(manager.get(id))
      const edited = await manager.edit(id, command)
      const route = sessionStore.getSessionRoute(id)
      if (route) {
        const routes = sessionStore.listGroupRoutes(route.groupId)
        const check = validateRelativeLinksForHtml(
          route.routePath,
          materializeTweaks(edited.state.html, edited.state.tweaks),
          routes
        )
        if (!check.valid) {
          try {
            await manager.patchHistory(id, "undo", edited.state.artifactRevision ?? 0)
          } catch (rollbackError) {
            console.warn("[Design] Failed to roll back invalid group route edit", rollbackError)
          }
          throw new Error(`跨页面链接校验未通过：${check.errors.join("；")}`)
        }
      }
      return edited
    })
  )
  ipcMain.handle(
    "design:patch-history",
    (
      event,
      { id, operation, revision }: { id: string; operation: "undo" | "redo"; revision: number }
    ) =>
      withDesignSessionMutationLock(id, async () => {
        requireDesignSubscriber(event, id)
        designPackageService.assertSessionAvailable(id)
        workspaces.resolveSession(manager.get(id))
        return manager.patchHistory(id, operation, revision)
      })
  )
  function requireDesignSubscriber(
    event: IpcMainInvokeEvent,
    id: string,
    message = "此窗口未打开设计会话"
  ) {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (
      !owner ||
      owner.isDestroyed() ||
      owner.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      (isCanvasOwner && !isCanvasOwner(owner)) ||
      !subscribers.get(event.sender.id)?.has(id)
    )
      throw new Error(message)
    return owner
  }

  function requireCanvasSubscriber(event: IpcMainInvokeEvent, id: string) {
    return requireDesignSubscriber(event, id, "此窗口未打开画布会话")
  }

  function requireCanvasAttachment(event: IpcMainInvokeEvent, id: string) {
    const access = canvasController.openAgentAccess(id, requireCanvasSubscriber(event, id))
    if (!access) throw new Error("请等离线画布加载完成后再提交")
    return access.attachmentId
  }

  ipcMain.handle(DESIGN_ATTACHMENT_IPC.scope, async (event, raw: unknown) => {
    const attachment = validateCodegen(designCanvasAttachmentSchema, raw)
    const owner = requireCanvasSubscriber(event, attachment.sessionId)
    canvasDocuments.current(attachment.sessionId)
    const scope = await canvasController.describeCodegenScope(owner, attachment)
    requireCanvasSubscriber(event, attachment.sessionId)
    return scope
  })

  const attachmentRequests = new WeakMap<
    WebContents,
    Map<
      string,
      {
        fingerprint: string
        incarnation: ThreadIncarnationSnapshot
        result: Promise<DesignThreadAttachment>
        expiresAt?: number
      }
    >
  >()
  ipcMain.handle(DESIGN_ATTACHMENT_IPC.attach, (event, raw: unknown) => {
    const {
      requestId,
      threadId,
      attachmentId,
      requireSameWorkspace,
      expectedTargetWorkspace,
      ...selection
    } = validateCodegen(designAttachToThreadSchema, raw)
    const { sessionId, expectedRevision } = selection
    const requireAccess = () => {
      const owner = requireCanvasSubscriber(event, sessionId)
      const access = canvasController.openAgentAccess(sessionId, owner, attachmentId)
      if (!access) throw new Error("画布连接已变更，请刷新选区后重试")
      return { owner, signal: access.signal }
    }
    requireAccess()
    const lease = requireThreadMutationLease(threadId, "编码会话已不存在，请重新选择")
    let requests = attachmentRequests.get(event.sender)
    if (!requests) attachmentRequests.set(event.sender, (requests = new Map()))
    for (const [id, entry] of requests) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) requests.delete(id)
    }
    const fingerprint = sourceHash(
      JSON.stringify([
        threadId,
        attachmentId,
        requireSameWorkspace,
        expectedTargetWorkspace,
        selection
      ])
    )
    const verifyDestination = async (workspacePath: unknown) => {
      if (expectedTargetWorkspace === undefined) return
      const [expected, actual] = await Promise.all([
        canonicalDesignWorkspace(expectedTargetWorkspace),
        canonicalDesignWorkspace(workspacePath)
      ])
      if (!expected || expected !== actual) throw new Error("编码会话工作区已变更，请重新选择")
    }
    const previous = requests.get(requestId)
    if (previous) {
      if (
        previous.fingerprint !== fingerprint ||
        !matchesThreadIncarnationSnapshot(previous.incarnation, lease.incarnation)
      ) {
        throw new Error("发送请求已用于其他会话或选区，请重新发送")
      }
      return previous.result.then((attached) =>
        withThreadMutationLeaseLock(lease, async (row) => {
          requireAccess()
          await verifyDestination(parseThreadMetadata(row.metadata).workspacePath)
          await capabilities.validateReferences(lease, [attached.snapshotId])
          requireAccess()
          return attached
        })
      )
    }

    const result = withThreadMutationLeaseLock(lease, async (row) => {
      const metadata = parseThreadMetadata(row.metadata)
      if (
        !isRegularChatThread({ thread_id: row.thread_id, metadata }) ||
        !hasOrdinaryLocalConversationShape(metadata)
      ) {
        throw new Error("请选择本地编码会话")
      }
      await verifyDestination(metadata.workspacePath)
      const { owner, signal } = requireAccess()
      // Always capture from the canvas workspace. The grant independently binds
      // the snapshot to the target thread's current workspace and incarnation.
      const { workspace } = canvasDocuments.current(sessionId)
      if (requireSameWorkspace) {
        const [source, target] = await Promise.all([
          canonicalDesignWorkspace(workspace),
          canonicalDesignWorkspace(metadata.workspacePath)
        ])
        if (!source || source !== target) {
          throw new CodegenError("UNAVAILABLE", "画布工作区已变更，请刷新选区后重试", true)
        }
      }
      const pushed = await capabilities.grantPush(
        lease,
        selection,
        async (directory, captureSignal) => {
          requireAccess()
          const pin = await canvasController.captureCodegenSnapshot(
            owner,
            {
              ...selection,
              attachmentId,
              workspace,
              revision: expectedRevision
            },
            directory,
            captureSignal
          )
          requireAccess()
          return pin
        },
        signal
      )
      if (!pushed.ok) {
        throw new CodegenError(pushed.error.code, pushed.error.message, pushed.error.retryable)
      }
      return { ...pushed.data, threadId }
    })
    const entry = {
      fingerprint,
      incarnation: lease.incarnation,
      result,
      expiresAt: undefined as number | undefined
    }
    requests.set(requestId, entry)
    void result.then(
      (attached) => {
        // Request replay is independent of the grant's durable lifetime.
        entry.expiresAt = Math.min(Date.parse(attached.expiresAt), Date.now() + 30 * 60 * 1000)
        if (requests.size > 128) {
          for (const [id, cached] of requests) {
            if (id !== requestId && cached.expiresAt !== undefined) {
              requests.delete(id)
              break
            }
          }
        }
      },
      () => requests.delete(requestId)
    )
    return result
  })

  function replaySubmission(id: string, requestId: string) {
    const previous = sessionStore.findRequest(requestId)
    if (!previous) return null
    if (previous.sessionId !== id) throw new Error("请求已属于另一个设计会话")
    return manager.get(id)
  }

  const briefSubmissions = new Map<string, { id: string; result: Promise<DesignSessionSnapshot> }>()

  function submitBrief(
    id: string,
    requestId: string,
    start: () => DesignSessionSnapshot | Promise<DesignSessionSnapshot>
  ) {
    const previous = replaySubmission(id, requestId)
    if (previous) return previous
    const pending = briefSubmissions.get(requestId)
    if (pending) {
      if (pending.id !== id) throw new Error("请求已属于另一个设计会话")
      return pending.result
    }
    const result = Promise.resolve().then(start)
    briefSubmissions.set(requestId, { id, result })
    const clear = () => briefSubmissions.delete(requestId)
    void result.then(clear, clear)
    return result
  }

  async function startFromBrief(
    snapshot: DesignSessionSnapshot,
    brief: DesignBrief,
    request: DesignRunRequest,
    owner?: BrowserWindow,
    confirmation?: DesignBriefConfirmation,
    assertAuthorized?: () => void
  ) {
    const { id, state } = snapshot
    assertDesignSessionNotDeleting(id)
    const firstSubmission = confirmation ? undefined : { ...brief, status: "confirmed" as const }
    const answers = confirmation
      ? state.questions.flatMap(({ id, label }) => {
          const answer = state.answers[id]
          return answer?.length
            ? [`- ${label}：${Array.isArray(answer) ? answer.join("、") : answer}`]
            : []
        })
      : []
    if (confirmation?.skip) {
      for (const { question, answer } of brief.priorAnswers ?? []) {
        if (answer.length && !state.questions.some(({ id }) => id === question.id))
          answers.push(`- ${question.label}：${Array.isArray(answer) ? answer.join("、") : answer}`)
      }
    }
    const details = answers.length ? `\n\n[已确认的补充要求]\n${answers.join("\n")}` : ""
    const modelId = request.modelId ?? brief.modelId
    const multiPageMode = request.multiPageMode ?? brief.multiPageMode ?? "auto"
    const shouldGenerateGroup =
      state.outputMode !== "vector" &&
      (multiPageMode === "multi" ||
        (multiPageMode === "auto" && (detectMultiPageDesignRequest(brief.userPrompt) || detectGuideDesignRequest(brief.userPrompt))))
    const groupPackage = request.groupPackage ?? brief.groupPackage ??
      (shouldGenerateGroup
        ? { enabled: true, requestedBy: multiPageMode === "multi" ? "explicit" as const : "auto" as const }
        : undefined)
    const userInitiated = Boolean(owner || request.submittedUserMessage)
    const attachmentImageIds = [
      ...new Set([
        ...(request.attachmentImageIds ?? []),
        ...(brief.files ?? []).flatMap(file =>
          file.attachmentScope === "design" ? attachmentImages(file).map(image => image.id) : []
        )
      ])
    ].slice(0, DEFAULT_ATTACHMENT_BUDGET_POLICY.maxImageRefs)
    const ordinaryImages = await resolveDesignAttachmentImages(id, brief.files, attachmentImageIds)
    request.attachmentImageIds = attachmentImageIds
    if (ordinaryImages.length) {
      request.imageDataList = ordinaryImages
      request.imageData = ordinaryImages[0].base64
      request.mimeType = ordinaryImages[0].mimeType
    }
    const submission = {
      requestId: request.requestId,
      designSessionId: id,
      cleanUserMsg: request.cleanUserMsg ?? brief.userPrompt,
      submittedUserMessage: request.submittedUserMessage,
      clearComposerOnStart: request.clearComposerOnStart,
      goalTurn: request.goalTurn
    }
    if (!state.canvas && state.outputMode !== "vector") {
      assertAuthorized?.()
      const image = brief.image
      const skill =
        request.skill === undefined
          ? (brief.skillReference ?? brief.templateSkill)
          : request.skill
      const generationPrompt = brief.prompt + details
      return manager.start(
        {
          ...submission,
          kind: image && !skill ? "image" : "agent",
          modelId,
          skill,
          multiPageMode,
          groupPackage,
          executionPlan: request.executionPlan ?? {
            artifactMode: request.skill?.capabilities?.artifactMode ?? "auto",
            stageMinusOneOwner: request.skill?.capabilities?.artifactMode === "group-package" ? "host" : "none",
            stageTwoOwner: groupPackage?.requestedBy === "explicit" || request.skill?.capabilities?.artifactMode === "group-package" ? "host" : "skill",
            guideRequested: detectGuideDesignRequest(brief.userPrompt),
            requestedRoles: detectGuideDesignRequest(brief.userPrompt) ? ["screen", "guide"] : ["screen"],
            screenPurityPolicy: detectAllowGuideContentRequest(brief.userPrompt) ? "allow-guide-content" : "strict"
          },
          attachmentImageIds,
          imageDataList: ordinaryImages,
          imageData: ordinaryImages[0]?.base64 ?? image?.base64,
          mimeType: ordinaryImages[0]?.mimeType ?? image?.mimeType,
          prompt:
            skill?.source === "template"
              ? generationPrompt +
                "\n\nApply the selected template to one standalone HTML page. Do not generate A/B variations."
              : skill || image
                ? generationPrompt
                : buildNewDesignPrompt(generationPrompt, {
                    designSystemId: state.selectedDesignSystemId,
                    singleVariant: isSingleDesignVariant(state, snapshot.meta)
                  })
        },
        userInitiated,
        { brief: firstSubmission, confirmation }
      )
    }

    const constraint = designVectorConstraint(state)
    if (constraint) throw new Error(constraint)
    const image = await normalizeBriefImage(brief.image)
    const references = validateCanvasReferences({
      attachedFiles: brief.files,
      attachedImage: image
    })
    const stagedImages = await resolveDesignAttachmentImages(id, brief.files, attachmentImageIds, true)
    if (stagedImages.length) references.images = stagedImages.map((item) => ({
      base64: item.base64,
      mimeType: "image/webp" as const
    }))
    if (brief.requirementSummary) {
      const documents = references.documents ?? []
      const combinedLength = documents.reduce(
        (sum, doc) => sum + doc.text.length,
        brief.requirementSummary.length
      )
      if (combinedLength > MAX_DESIGN_ATTACHMENT_CHARS) throw new Error("画布需求参考正文超限")
      references.documents = [
        ...documents,
        { filename: "需求摘要.md", text: brief.requirementSummary }
      ]
    }
    const images = state.canvas
      ? await canvasDocuments.imageReferences(id, brief.canvasImages ?? [])
      : []
    const canvasRequest: DesignRunRequest = {
      ...submission,
      kind: "canvas",
      prompt: brief.userPrompt + details,
      modelId: modelId ?? resolveCanvasDefaultModel() ?? undefined,
      canvasScenario: brief.canvasScenario,
      canvasPlanningProfile: brief.canvasPlanningProfile ?? request.canvasPlanningProfile,
      canvasReferences: references,
      canvasImages: images
    }
    const model = getCanvasDesignModelConfig(canvasRequest.modelId)
    if ((image || references.images?.length) && !model.inputModalities?.includes("image"))
      throw new Error(DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR)
    function verifyCurrent() {
      assertAuthorized?.()
      const current = manager.get(id)
      designPackageService.assertSessionAvailable(id)
      if (
        current.state.outputMode !== state.outputMode ||
        current.workspacePath !== snapshot.workspacePath ||
        current.state.selectedDesignSystemId !== state.selectedDesignSystemId
      )
        throw new Error("设计配置已更新，请重新提交")
      if (
        !confirmation &&
        (current.state.brief?.id !== state.brief?.id ||
          current.state.brief?.revision !== state.brief?.revision ||
          (!state.canvas &&
            (current.state.canvas || current.state.html || current.state.draftPreview)))
      )
        throw new Error("设计会话已更新，请重新提交")
      if (
        state.canvas &&
        (!manager.isUntouchedCanvas(current) ||
          current.state.canvas?.revision !== brief.canvasRevision)
      )
        throw new Error("画布已更新，可在当前画布上继续编辑。")
      if (confirmation) {
        manager.checkBriefConfirmation(confirmation, current)
        if (JSON.stringify(current.state.answers) !== JSON.stringify(state.answers))
          throw new Error("澄清答案已更新，请重新确认")
      }
    }
    if (state.canvas)
      return canvasController.prepareBriefRun(
        id,
        (canvasTarget) => {
          const previous = replaySubmission(id, request.requestId)
          if (previous) return previous
          verifyCurrent()
          if (canvasTarget && canvasTarget.startRevision !== brief.canvasRevision)
            throw new Error("画布已更新，可在当前画布上继续编辑。")
          return manager.start({ ...canvasRequest, canvasTarget }, userInitiated, {
            brief: firstSubmission,
            confirmation
          })
        },
        owner
      )

    return canvasDocuments.promote(
      id,
      workspaces.resolveSession(snapshot),
      (workspacePath, canvasCommit) => {
        const previous = replaySubmission(id, request.requestId)
        if (previous) return previous
        verifyCurrent()
        if (!canvasCommit) throw new Error("画布会话已存在")
        return manager.start(canvasRequest, userInitiated, {
          brief: firstSubmission,
          confirmation,
          workspacePath,
          canvasCommit
        })
      }
    )
  }

  async function confirmBrief(command: DesignBriefConfirmation, event?: IpcMainInvokeEvent) {
    const id = command.sessionId
    designPackageService.assertSessionAvailable(id)
    const owner = event ? requireCanvasSubscriber(event, id) : undefined
    return submitBrief(id, command.requestId, () =>
      withDesignSessionMutationLock(id, async () => {
        if (event) requireDesignSubscriber(event, id)
        const snapshot = manager.checkBriefConfirmation(command)
        workspaces.resolveSession(snapshot)
        const brief = snapshot.state.brief ?? {
          id: command.requestId,
          revision: 0,
          status: "pending",
          prompt: snapshot.state.originalPrompt ?? "",
          userPrompt: snapshot.state.originalPrompt ?? "",
          canvasPlanningProfile: snapshot.state.canvasPlanningProfile
        }
        if (!brief.prompt.trim()) throw new Error("请先提供设计要求")
    const capabilitySkill =
      brief.skillReference ??
      brief.templateSkill ??
      resolveHostDesignSkillReference(snapshot.state.selectedSkill, snapshot.state.selectedSkill)
        if (capabilitySkill?.capabilities?.artifactMode === "group-package") {
          const gate = sessionStore.getGateCheckpoint(id, "stage-minus-one")
          if (!gate || gate.status !== "answered")
            throw new Error("请先完成 Stage -1 输出模式选择")
        }
        const confirmedMode = brief.multiPageMode ?? "auto"
        const confirmedGroup =
          snapshot.state.outputMode !== "vector" &&
          (confirmedMode === "multi" ||
            (confirmedMode === "auto" && (detectMultiPageDesignRequest(brief.userPrompt) || detectGuideDesignRequest(brief.userPrompt))))
        return startFromBrief(
          snapshot,
          brief,
          {
            requestId: command.requestId,
            designSessionId: id,
            kind: "agent",
            prompt: brief.prompt,
            modelId: snapshot.state.selectedModelId ?? brief.modelId,
            canvasPlanningProfile:
              brief.canvasPlanningProfile ?? snapshot.state.canvasPlanningProfile,
            multiPageMode: confirmedMode,
            executionPlan: {
              artifactMode: capabilitySkill?.capabilities?.artifactMode ?? "auto",
              stageMinusOneOwner: capabilitySkill?.capabilities?.artifactMode === "group-package" ? "host" : "none",
              stageTwoOwner: confirmedMode === "multi" || capabilitySkill?.capabilities?.artifactMode === "group-package" ? "host" : "skill",
              guideRequested: detectGuideDesignRequest(brief.userPrompt),
              requestedRoles: detectGuideDesignRequest(brief.userPrompt) ? ["screen", "guide"] : ["screen"],
              screenPurityPolicy: detectAllowGuideContentRequest(brief.userPrompt) ? "allow-guide-content" : "strict"
            },
            ...(confirmedGroup && {
              groupPackage: {
                enabled: true,
                requestedBy: confirmedMode === "multi" ? "explicit" : "auto"
              }
            })
          },
          owner,
          command
        )
      })
    )
  }

  async function startFirstTurn(request: DesignRunRequest, owner: BrowserWindow) {
    const snapshot = manager.get(request.designSessionId)
    workspaces.resolveSession(snapshot, request.expectedWorkspaceRevision)
    const { state } = snapshot
    if (
      state.canvas
        ? !manager.isUntouchedCanvas(snapshot)
        : state.html || state.draftPreview || state.brief?.status === "confirmed"
    )
      throw new Error("当前会话已有设计基线，请继续编辑")
    if (!state.canvas) validateSelection(state)
    if (state.brief?.status === "pending")
      throw new Error("brief pending：请先完成设计澄清或选择跳过")
    const userPrompt =
      request.submittedUserMessage?.content ?? request.cleanUserMsg ?? request.prompt
    // Older clients submitted only the name and path. An explicit null still clears the selection.
    const skill = resolveHostDesignSkillReference(
      request.skill === undefined ? state.selectedSkill : request.skill,
      state.selectedSkill
    )
    const requirement = state.creationSelection?.requirement
    const uploaded = requirement?.mode === "upload" ? requirement.attachment : null
    const pending = state.brief?.status === "pending" ? state.brief : undefined
    const sourceFiles = state.attachedFiles ?? pending?.files ?? []
    const files = request.omitVisualAttachments
      ? sourceFiles.map(({ image: _image, embeddedImages: _embeddedImages, embeddedImageCount: _count, ...file }) => file)
      : sourceFiles
    const includesUpload = uploaded && files.some((file) => file.filePath === uploaded.filePath)
    const brief: DesignBrief = {
      id: request.requestId,
      revision: 0,
      status: "pending",
      prompt: request.prompt,
      userPrompt,
      modelId: request.modelId,
      files: (uploaded && !includesUpload ? [...files, uploaded] : files).map((file) => {
        if (!file.sourceUrl) return file
        const content = file.content.slice(0, MAX_DESIGN_ATTACHMENT_CHARS)
        return {
          ...file,
          content,
          size: Buffer.byteLength(content),
          truncated: file.truncated || content.length < file.content.length
        }
      }),
      requirementSummary: designRequirementSummary(state.creationSelection),
      templateSkill: skill?.source === "template" ? skill : undefined,
      skillReference: skill ?? undefined,
      image: request.omitVisualAttachments ? undefined : state.attachedImage ?? undefined,
      canvasImages: state.attachedCanvasImages?.length
        ? state.attachedCanvasImages
        : pending?.canvasImages,
      canvasRevision: state.canvas?.revision,
      canvasScenario: request.canvasScenario,
      canvasPlanningProfile: request.canvasPlanningProfile,
      multiPageMode: request.multiPageMode ?? pending?.multiPageMode ?? "auto"
    }
    if (state.canvas || state.outputMode === "vector") {
      const constraint = designVectorConstraint(state)
      if (constraint) throw new Error(constraint)
      if (skill)
        throw new Error(brief.templateSkill ? "页面模板仅支持 HTML" : "当前技能仅支持 HTML")
    }
    const mode = state.canvas ? "vector" : (state.outputMode ?? "html")
    const multiPageMode = brief.multiPageMode ?? "auto"
    const artifactMode = skill?.capabilities?.artifactMode ?? "auto"
    const executionPlan: DesignExecutionPlan = {
      artifactMode,
      stageMinusOneOwner: artifactMode === "group-package" ? "host" : "none",
      stageTwoOwner: artifactMode === "group-package" ? "host" : "skill",
      guideRequested: detectGuideDesignRequest(userPrompt),
      requestedRoles: detectGuideDesignRequest(userPrompt) ? ["screen", "guide"] : ["screen"],
      screenPurityPolicy: detectAllowGuideContentRequest(userPrompt) ? "allow-guide-content" : "strict"
    }
    const shouldGenerateGroup =
      mode === "html" &&
      (multiPageMode === "multi" ||
        (multiPageMode === "auto" && (detectMultiPageDesignRequest(userPrompt) || executionPlan.guideRequested)))
    const groupRequestedBy = multiPageMode === "multi" ? "explicit" : "auto"
    if (shouldGenerateGroup && groupRequestedBy === "explicit") executionPlan.stageTwoOwner = "host"
    if (shouldGenerateGroup)
      brief.groupPackage = { enabled: true, requestedBy: groupRequestedBy }
    const requiresDesignGate = skill?.capabilities?.artifactMode === "group-package"
    if (requiresDesignGate && !sessionStore.getGateCheckpoint(snapshot.id, "stage-minus-one")) {
      designGateService.startGate({
        sessionId: snapshot.id,
        stage: "stage-minus-one",
        runId: request.requestId,
        payload: createStageMinusOneGate(),
        windowId: owner.id
      })
    }
    const firstRunKind = firstDesignRunKind(mode, userPrompt, {
      image: !!brief.image,
      skill,
      executionPlan
    })
    if (firstRunKind !== "questions")
      return startFromBrief(snapshot, brief, {
        ...request,
        skill,
        executionPlan,
        multiPageMode,
        ...(shouldGenerateGroup && {
          groupPackage: { enabled: true, requestedBy: groupRequestedBy }
        })
      }, owner)
    const attachmentImageIds = [
      ...new Set([
        ...(request.attachmentImageIds ?? []),
        ...(brief.files ?? []).flatMap(file =>
          file.attachmentScope === "design" ? attachmentImages(file).map(image => image.id) : []
        )
      ])
    ].slice(0, DEFAULT_ATTACHMENT_BUDGET_POLICY.maxImageRefs)
    const imageDataList = await resolveDesignAttachmentImages(snapshot.id, brief.files, attachmentImageIds)
    const references =
      state.canvas && brief.files?.length
        ? brief.files.map(({ filename, content }) => `### ${filename}\n${content}`).join("\n\n")
        : ""
    const prompt = references
      ? `${request.prompt}\n\n[需求参考]\n${canvasTextPrefix(references, MAX_DESIGN_ATTACHMENT_CHARS)}`
      : request.prompt
    const firstTurnSkill = firstRunKind === "questions" && skill?.source === "template" ? null : skill
    return manager.start(
      {
        ...request,
        kind: "questions",
        prompt,
        skill: firstTurnSkill,
        executionPlan,
        attachmentImageIds,
        imageData: imageDataList[0]?.base64 ?? brief.image?.base64,
        mimeType: imageDataList[0]?.mimeType ?? brief.image?.mimeType
      },
      true,
      { brief }
    )
  }

  ipcMain.handle(
    "design:session-output-mode",
    (event, { id, mode }: { id: string; mode: DesignOutputMode }) => {
      requireCanvasSubscriber(event, id)
      designPackageService.assertSessionAvailable(id)
      if (mode === "vector") checkCanvasId(id)
      return manager.setOutputMode(id, mode)
    }
  )
  ipcMain.handle("design:canvas-projected-file", async (event, id: string) => {
    requireCanvasSubscriber(event, id)
    return canvasDocuments.projectedFile(id)
  })
  ipcMain.handle("design:session-brief-answer", (event, answer: DesignBriefAnswer) => {
    requireCanvasSubscriber(event, answer.sessionId)
    return manager.saveBriefAnswer(answer)
  })
  ipcMain.handle("design:session-confirm-brief", (event, command: DesignBriefConfirmation) =>
    confirmBrief(command, event)
  )

  registerRemoteDesignRunner(async (turn) => {
    const start = await withDesignSessionMutationLock(turn.id, async () => {
      turn.signal.throwIfAborted()
      turn.assertAuthorized()
      designPackageService.assertSessionAvailable(turn.id)
      const snapshot = manager.get(turn.id)
      workspaces.resolveSession(snapshot, turn.workspaceRevision)
      const prior = sessionStore.findRequest(turn.requestId)
      if (prior?.sessionId === turn.id && snapshot.state.lastCompletedRunId === prior.runId)
        return snapshot
      const activeGoal = designGoalManager.getActive(turn.id)
      if (activeGoal) {
        const activeRun = manager.getActiveRun(turn.id)
        designGoalManager.pause(turn.id, "remote Design message preempted the active goal", snapshot)
        if (activeRun?.request.goalTurn) manager.stop(turn.id)
        throw new Error("Design Goal 已自动暂停：收到远程设计消息，请在桌面发送 /goal resume。")
      }
      if (snapshot.activeRunId || runObservers.has(turn.id))
        throw new Error("设计会话正在运行，请等待完成")
      const userPrompt = turn.message.trim()
      if (!userPrompt) throw new Error("设计请求为空")
      const prompt = `[招乎消息] 以下内容为用户编辑请求，权限范围由设计会话决定。\n\n${userPrompt}`
      const request: DesignRunRequest = {
        requestId: turn.requestId,
        designSessionId: turn.id,
        prompt,
        kind: snapshot.state.canvas ? "canvas" : "agent",
        cleanUserMsg: userPrompt,
        modelId: snapshot.state.selectedModelId ?? undefined,
        isIteration: Boolean(snapshot.state.html),
        submittedUserMessage: { id: turn.requestId, role: "user", content: userPrompt },
        clearComposerOnStart: false
      }
      if (
        !snapshot.state.html &&
        !snapshot.state.draftPreview &&
        (!snapshot.state.canvas || manager.isUntouchedCanvas(snapshot))
      ) {
        return startFromBrief(
          snapshot,
          {
            id: turn.requestId,
            revision: 0,
            status: "pending",
            prompt,
            userPrompt,
            requirementSummary: designRequirementSummary(snapshot.state.creationSelection),
            canvasRevision: snapshot.state.canvas?.revision
          },
          request,
          undefined,
          undefined,
          () => {
            turn.signal.throwIfAborted()
            turn.assertAuthorized()
          }
        )
      }
      return manager.start(request)
    })
    const result = (snapshot: DesignSessionSnapshot): string =>
      snapshot.state.messages.findLast(
        ({ role, isStreaming }) => role === "assistant" && !isStreaming
      )?.content || "设计已保存，可返回桌面查看。"
    const runId = start.activeRunId
    if (
      !runId &&
      start.state.lastCompletedRunId === sessionStore.findRequest(turn.requestId)?.runId
    )
      return result(start)
    if (!runId) throw new Error("设计运行未启动")
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        if (sessionStore.get(turn.id)?.activeRunId === runId) manager.stop(turn.id)
      }
      const finish = (snapshot: DesignSessionSnapshot | null) => {
        if (snapshot?.activeRunId === runId) return
        runObservers.delete(turn.id)
        turn.signal.removeEventListener("abort", abort)
        if (turn.signal.aborted) reject(turn.signal.reason)
        else if (snapshot?.state.generationState === "cancelled" || !snapshot)
          reject(new DOMException("设计任务已停止", "AbortError"))
        else if (snapshot && snapshot.state.lastCompletedRunId === runId) resolve(result(snapshot))
        else reject(new Error(result(snapshot ?? start)))
      }
      runObservers.set(turn.id, (change) => {
        if (change.deleted) finish(null)
        else if (change.snapshot) finish(change.snapshot)
      })
      turn.signal.addEventListener("abort", abort, { once: true })
      if (turn.signal.aborted) abort()
      finish(sessionStore.get(turn.id))
    })
  })

  ipcMain.handle("design:session-start", (event, request: DesignRunRequest) =>
    withDesignSessionMutationLock(request.designSessionId, async () => {
      designPackageService.assertSessionAvailable(request.designSessionId)
      if (request.canvasScenario && !CANVAS_SCENARIOS.includes(request.canvasScenario))
        throw new Error("无效的画布场景")
      let snapshot = manager.get(request.designSessionId)
      workspaces.resolveSession(snapshot, request.expectedWorkspaceRevision)
      const activeGoal = designGoalManager.getActive(request.designSessionId)
      if (activeGoal) {
        const activeRun = manager.getActiveRun(request.designSessionId)
        designGoalManager.pause(request.designSessionId, "ordinary Design message requires explicit /goal resume", snapshot)
        if (activeRun?.request.goalTurn) {
          manager.stop(request.designSessionId)
          throw new Error("Design Goal 已暂停：收到用户消息，请发送 /goal resume。")
        }
        snapshot = manager.get(request.designSessionId)
      }
      const { state } = snapshot
      const firstHtmlOrVectorPrompt =
        !state.canvas &&
        !state.html &&
        !state.draftPreview &&
        state.brief?.status !== "confirmed" &&
        !sessionStore.hasGeneration(snapshot.id)
      if (request.firstTurn || firstHtmlOrVectorPrompt || manager.isUntouchedCanvas(snapshot)) {
        const owner = requireCanvasSubscriber(event, snapshot.id)
        return submitBrief(snapshot.id, request.requestId, () => startFirstTurn(request, owner))
      }
      if (state.canvas) {
        const id = request.designSessionId
        const owner = requireCanvasSubscriber(event, id)
        const previous = replaySubmission(id, request.requestId)
        if (previous) return previous
        if (request.kind !== "canvas") throw new Error("请选择画布设计模式")
        return canvasController.prepareRun(owner, id, async (canvasTarget) => {
          const current = manager.get(id).state
          const canvasReferences = await resolveCanvasReferences(id, current)
          const canvasImages = await canvasDocuments.imageReferences(
            id,
            current.attachedCanvasImages ?? []
          )
          requireCanvasSubscriber(event, id)
          canvasDocuments.assertRunSubmissionAllowed(id)
          return manager.start({
            ...request,
            canvasTarget,
            canvasReferences,
            canvasDocuments: undefined,
            canvasPreferences: undefined,
            canvasImages
          })
        })
      }
      requireDesignSubscriber(event, snapshot.id)
      if (!state.html && !state.draftPreview) validateSelection(state)
      return manager.start(request)
    })
  )
  ipcMain.handle("design:session-stop", async (event, id: string) => {
    designGateService.invalidateSession(id)
    if (!manager.get(id).state.canvas) return manager.stop(id)
    requireCanvasSubscriber(event, id)
    manager.stop(id)
    await manager.waitForCanvas(id)
    return manager.get(id)
  })
  ipcMain.handle(
    "design:import-page-assets",
    async (
      event,
      request: DesignImportPageAssetsRequest
    ): Promise<DesignImportPageAssetsResult> => {
      try {
        const owner = BrowserWindow.fromWebContents(event.sender)
        if (!owner || event.senderFrame !== event.sender.mainFrame)
          throw new Error("页面图片上传窗口不可用")
        const current = manager.get(request.sessionId)
        const assertCurrent = (): void => {
          if (event.sender.isDestroyed()) throw new Error("页面图片上传窗口已关闭")
          designPackageService.assertSessionAvailable(request.sessionId)
          const latest = manager.get(request.sessionId)
          if (!latest.state.html || !latest.state.artifactPath)
            throw new Error("先生成或导入页面，再添加页面图片")
          if (
            latest.activeRunId ||
            (latest.state.artifactRevision ?? 0) !== request.expectedArtifactRevision ||
            latest.workspacePath !== current.workspacePath ||
            latest.state.artifactPath !== current.state.artifactPath
          ) {
            throw new Error("设计已更新，请重新选择页面图片")
          }
        }
        assertCurrent()
        const layout = resolveDesignLayout({
          sessionId: current.id,
          workspacePath: current.workspacePath,
          artifactPath: current.state.artifactPath,
          artifactPackage: current.state.artifactPackage
        })
        if (!fs.existsSync(layout.entryFilePath)) throw new Error("页面尚未保存")
        const picked = await dialog.showOpenDialog(owner, {
          properties: request.multiple ? ["openFile", "multiSelections"] : ["openFile"],
          filters: [{ name: "页面图片", extensions: ["png", "jpg", "jpeg", "webp"] }]
        })
        if (picked.canceled) return { success: false, canceled: true }
        const assets = await importDesignPageAssets(layout, picked.filePaths, assertCurrent)
        return { success: true, assets: assets.map(toDesignPageAssetRef) }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )
  function removeHtmlWorkspaceArtifacts(id: string, workspace: string) {
    const canonical = canonicalDesignDirectory(workspace)
    const artifactsRoot = path.join(canonical, DESIGN_ARTIFACTS_DIR)
    for (const entry of [id, `${id}_design-main`]) {
      const directory = path.join(artifactsRoot, makeSafeDesignId(entry))
      if (!fs.existsSync(directory)) continue
      assertDesignPackagePath(canonical, directory)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }

  async function replayWorkspaceRelocation(id: string) {
    const relocation = sessionStore.listWorkspaceRelocations().find((entry) => entry.id === id)
    if (!relocation) return
    const snapshot = sessionStore.get(id)
    if (snapshot?.workspacePath === relocation.newWorkspace) {
      if (relocation.canvas) await canvasDocuments.projectedFile(id)
      if (!(await fs.promises.stat(relocation.newFile)).isFile())
        throw new Error("设计产物尚未迁移")
      await updateMovedRequirementPrototype(id, relocation.oldFile, relocation.newFile)
      if (relocation.canvas) await canvasDocuments.files.remove(relocation.oldWorkspace, id)
      else removeHtmlWorkspaceArtifacts(id, relocation.oldWorkspace)
    }
    sessionStore.completeWorkspaceRelocation(id)
  }

  const retryWorkspaceRelocation = (id: string) => {
    void withDesignSessionMutationLock(id, () => replayWorkspaceRelocation(id)).catch((error) =>
      console.warn("[Design] Requirement prototype relocation pending", id, error)
    )
  }
  for (const { id } of sessionStore.listWorkspaceRelocations()) retryWorkspaceRelocation(id)

  async function currentWorkspaceForChange(
    event: IpcMainInvokeEvent,
    id: string,
    expectedRevision: number
  ) {
    requireDesignSubscriber(event, id)
    designPackageService.assertSessionAvailable(id)
    await replayWorkspaceRelocation(id)
    requireDesignSubscriber(event, id)
    const current = manager.get(id)
    if ((current.workspaceRevision ?? 0) !== expectedRevision)
      throw new Error("设计工作目录已切换，请重试")
    return current
  }

  async function relocateDesignWorkspace(
    event: IpcMainInvokeEvent,
    current: DesignSessionSnapshot,
    nextWorkspacePath: string,
    borrowed = false
  ): Promise<DesignSessionSnapshot> {
    const { id } = current
    const canvas = current.meta.kind === "canvas"
    const legacyRoot =
      !canvas &&
      probeLegacyDesignWorkspace(
        id,
        current.workspacePath,
        current.state.artifactPath,
        app.getPath("userData")
      )
    const oldWorkspacePath = legacyRoot || current.workspacePath
    if (
      (!oldWorkspacePath || !fs.existsSync(oldWorkspacePath)) &&
      (canvas || current.state.artifactPath || current.state.artifactPackage)
    )
      throw new Error("请先恢复原设计产物的目录访问权限")
    if (canvas) {
      const owner = requireCanvasSubscriber(event, id)
      canvasDocuments.assertEditable(id, true)
      await canvasController.flushSession(owner, id)
      requireCanvasSubscriber(event, id)
    }
    const releaseSource = oldWorkspacePath ? workspaces.beginBinding(oldWorkspacePath) : undefined
    let snapshot: DesignSessionSnapshot
    try {
      if (canvas && oldWorkspacePath) {
        const relative = path.join(DESIGN_ARTIFACTS_DIR, id, "canvas.json")
        sessionStore.recordWorkspaceRelocation(
          id,
          oldWorkspacePath,
          nextWorkspacePath,
          path.join(oldWorkspacePath, relative),
          path.join(nextWorkspacePath, relative),
          true
        )
        snapshot = await canvasDocuments.move(
          id,
          nextWorkspacePath,
          DESIGN_WORKSPACE_POLICY_VERSION,
          true
        )
        capabilities.revokeSession(id, "canvas-moved", true)
      } else if (oldWorkspacePath && fs.existsSync(oldWorkspacePath)) {
        const migrated = await designPackageService.migrateSessionArtifacts({
          sessionId: id,
          oldWorkspacePath,
          newWorkspacePath: nextWorkspacePath,
          requireVacantDestination: borrowed,
          artifactPackage: current.state.artifactPackage,
          artifactPath: current.state.artifactPath,
          requirementBaseline:
            current.state.requirementOrigin?.generationScope === "delta"
              ? current.state.requirementOrigin.baseline
              : undefined
        })
        const before = current.state.artifactPath
        const after = migrated.newArtifactPath
        const syncLinkedPrototype = Boolean(before && after && before !== after)
        try {
          if (before && (!after || after === before)) throw new Error("原设计产物无法安全迁移")
          if (syncLinkedPrototype && before && after)
            sessionStore.recordWorkspaceRelocation(
              id,
              oldWorkspacePath,
              nextWorkspacePath,
              before,
              after,
              false
            )
          snapshot = manager.setWorkspace(
            id,
            nextWorkspacePath,
            {
              artifactPath: after ?? undefined,
              artifactMetadata: current.state.artifactMetadata && {
                ...current.state.artifactMetadata,
                htmlPath: after ?? undefined
              }
            },
            DESIGN_WORKSPACE_POLICY_VERSION
          )
        } catch (error) {
          await migrated.rollback()
          throw error
        }
        await migrated.commitCleanup(syncLinkedPrototype)
        designAssetRegistry.revokeSession(id)
        manager.syncArtifacts()
      } else {
        snapshot = manager.setWorkspace(
          id,
          nextWorkspacePath,
          undefined,
          DESIGN_WORKSPACE_POLICY_VERSION
        )
      }
    } catch (error) {
      if (sessionStore.get(id)?.workspacePath !== nextWorkspacePath) {
        sessionStore.completeWorkspaceRelocation(id)
        throw error
      }
      snapshot = manager.get(id)
    } finally {
      releaseSource?.()
    }
    invalidateTaskCommitEditor({ kind: "design", id })
    invalidateDesignCommitReviews(id)
    notifyDesignAuthorizationsChanged()
    retryWorkspaceRelocation(id)
    return snapshot
  }

  ipcMain.handle(
    "design:session-workspace",
    (
      event,
      request: { id: string; workspaceParentPath: string; expectedWorkspaceRevision: number }
    ) =>
      withDesignSessionMutationLock(request.id, async () => {
        const { id, workspaceParentPath, expectedWorkspaceRevision } = request
        const current = await currentWorkspaceForChange(event, id, expectedWorkspaceRevision)
        if (current.activeRunId) throw new Error("设计运行中无法切换工作目录，请先停止任务")
        manager.assertNoPendingEdit(id)
        const parent = canonicalDesignDirectory(workspaceParentPath)
        if (
          current.workspacePolicyVersion === DESIGN_WORKSPACE_POLICY_VERSION &&
          current.workspacePath === path.join(parent, id) &&
          fs.existsSync(current.workspacePath)
        ) {
          workspaces.resolveSession(current, expectedWorkspaceRevision)
          return current
        }
        if (current.workspacePath === parent) throw new Error("请选择当前设计目录之外的存放位置")
        const destination = workspaces.allocate(id, parent)
        try {
          const snapshot = await relocateDesignWorkspace(event, current, destination)
          workspaces.commitAllocation(destination)
          return snapshot
        } catch (error) {
          workspaces.discardEmpty(destination)
          throw error
        }
      })
  )
  ipcMain.handle(
    "design:session-requirement-workspace",
    (
      event,
      request: DesignRequirementWorkspaceRequest
    ): Promise<DesignRequirementWorkspaceResult> =>
      withDesignSessionMutationLock(request.id, async () => {
        const { id, requirementWorkspace, expectedWorkspaceRevision, confirmation } = request
        requireDesignSubscriber(event, id)
        const destination = await resolveRequirementDesignWorkspace(requirementWorkspace)
        const current = await currentWorkspaceForChange(event, id, expectedWorkspaceRevision)
        if (!destination) {
          if (confirmation) throw new Error("需求工作目录已变更，请重新打开设计")
          return { status: "unconfigured", snapshot: current }
        }
        if (current.activeRunId) return { status: "running", snapshot: current }
        manager.assertNoPendingEdit(id)
        workspaces.assertAllocated(destination)
        const sameWorkspace =
          current.workspacePath &&
          designWorkspaceIsInside(destination, current.workspacePath) &&
          designWorkspaceIsInside(current.workspacePath, destination)
        assertRequirementDesignNamespace(id, destination, !sameWorkspace)
        if (
          confirmation &&
          (confirmation.destination !== destination || confirmation.seq !== current.seq)
        )
          throw new Error("设计或需求工作目录已变更，请重新打开设计")
        if (sameWorkspace) {
          const snapshot = manager.setWorkspace(
            id,
            destination,
            undefined,
            DESIGN_WORKSPACE_POLICY_VERSION
          )
          return { status: "ready", snapshot }
        }
        const { state } = current
        const hasSavedContent = Boolean(
          probeLegacyDesignWorkspace(
            id,
            current.workspacePath,
            state.artifactPath,
            app.getPath("userData")
          ) ||
          (current.workspacePath &&
            fs.existsSync(current.workspacePath) &&
            workspaces.assertArtifactDirectories(
              canonicalDesignDirectory(current.workspacePath),
              id
            ))
        )
        // Every new prompt has an origin, even before the user enters any content.
        const hasImport = state.requirementOrigin && state.requirementOrigin.kind !== "prompt"
        const selection = state.creationSelection
        const hasSelection =
          selection && (selection.template.mode !== "none" || selection.requirement.mode !== "none")
        const hasContent =
          hasSavedContent ||
          Boolean(
            state.canvas ||
            state.html ||
            state.artifactPath ||
            state.artifactPackage ||
            state.draftPreview ||
            state.brief ||
            state.inputValue.trim() ||
            state.attachedFiles?.length ||
            state.attachedImage ||
            state.attachedCanvasImages?.length ||
            state.attachedPageAssets?.length ||
            state.codeContext?.length ||
            state.messages.length ||
            state.variations.length ||
            state.retryPrompt ||
            hasImport ||
            hasSelection
          )
        if (hasContent && !confirmation)
          return { status: "confirmation-required", destination, seq: current.seq }
        const release = workspaces.beginBinding(destination)
        try {
          const snapshot = hasContent
            ? await relocateDesignWorkspace(event, current, destination, true)
            : manager.setWorkspace(id, destination, undefined, DESIGN_WORKSPACE_POLICY_VERSION)
          return { status: "ready", snapshot }
        } finally {
          release()
        }
      })
  )
  ipcMain.handle(
    "design:session-retry",
    (
      event,
      {
        id,
        requestId,
        expectedWorkspaceRevision
      }: { id: string; requestId: string; expectedWorkspaceRevision?: number }
    ) =>
      withDesignSessionMutationLock(id, async () => {
        designPackageService.assertSessionAvailable(id)
        requireDesignSubscriber(event, id)
        workspaces.resolveSession(manager.get(id), expectedWorkspaceRevision)
        if (!manager.get(id).state.canvas) return manager.retry(id, requestId)
        const owner = requireCanvasSubscriber(event, id)
        if (sessionStore.latestRequest(id)?.kind === "questions")
          return manager.retry(id, requestId)
        if (sessionStore.findRequest(requestId)) return manager.retry(id, requestId)
        return canvasController.prepareRun(owner, id, (target) => {
          requireCanvasSubscriber(event, id)
          canvasDocuments.assertRunSubmissionAllowed(id)
          return manager.retry(id, requestId, target)
        })
      })
  )
  function replayHtmlCleanup(sessionId?: string) {
    for (const { id, workspacePath } of sessionStore.listHtmlCleanup()) {
      if (sessionId !== undefined && id !== sessionId) continue
      try {
        removeHtmlWorkspaceArtifacts(id, workspacePath)
        sessionStore.completeHtmlCleanup(id)
      } catch (error) {
        console.warn("[Design] Artifact deletion pending", id, error)
      }
    }
  }
  replayHtmlCleanup()

  const deletingSessions = new Map<string, Promise<void>>()
  async function deleteDesignSession(owner: BrowserWindow, id: string): Promise<void> {
    const pending = deletingSessions.get(id)
    if (pending) return pending
    const finish = markDesignSessionDeleting(id)
    const deletion = removeSession()
    deletingSessions.set(id, deletion)
    try {
      await deletion
    } finally {
      deletingSessions.delete(id)
      finish()
      notifyDesignSessionIdle(id)
    }

    function invalidateSession() {
      ruleSummaries.delete(id)
      invalidateTaskCommitEditor({ kind: "design", id })
      invalidateDesignCommitReviews(id)
      notifyDesignAuthorizationsChanged()
    }

    // Disk cleanup and resource revocation can be retried after the durable delete.
    function recoverDeletion() {
      return withDesignSessionMutationLock(
        id,
        async () => {
          designAssetRegistry.revokeSession(id)
          replayHtmlCleanup(id)
          await canvasDocuments.replay(id)
          capabilities.revokeSession(id, "canvas-deleted", true)
          designGoalManager.clear(id)
          invalidateSession()
        },
        true
      )
    }

    async function removeSession() {
      if (sessionStore.wasDeleted(id)) return recoverDeletion()
      const summary = await withDesignSessionMutationLock(
        id,
        async () => {
          designPackageService.assertSessionAvailable(id)
          const current = manager.getSummary(id)
          designGateService.invalidateSession(id)
          if (current.activeRunId) manager.stop(id)
          return current
        },
        true
      )
      await manager.waitForRun(id)
      try {
        await withDesignSessionMutationLock(
          id,
          async () => {
            designAssetRegistry.revokeSession(id)
            if (summary.meta.kind === "canvas") {
              const finishDelete = canvasDocuments.beginDelete(id)
              try {
                await canvasController.closeSession(owner, id)
                await canvasDocuments.remove(id)
                capabilities.revokeSession(id, "canvas-deleted", true)
              } finally {
                finishDelete()
              }
            } else {
              manager.remove(id, undefined, summary.workspacePath ?? undefined)
              replayHtmlCleanup()
            }
            designGoalManager.clear(id)
            invalidateSession()
          },
          true
        )
      } catch (error) {
        if (!sessionStore.wasDeleted(id)) throw error
        await recoverDeletion()
      }
    }
  }

  ipcMain.handle("design:session-delete", async (event, id: string) =>
    deleteDesignSession(requireDesignOwner(event), id)
  )

  ipcMain.handle(
    "design:group-delete",
    async (event, request: DesignGroupDeleteRequest): Promise<DesignGroupDeleteResult> => {
      const owner = requireDesignOwner(event)
      const { id, requestId, mode, retryIds } = request
      if (
        typeof requestId !== "string" ||
        !/^[\w-]{1,128}$/.test(requestId) ||
        (mode !== "dissolve" && mode !== "delete-children") ||
        (retryIds !== undefined &&
          (!Array.isArray(retryIds) || retryIds.some((item) => typeof item !== "string")))
      )
        throw new Error("删除分组请求无效")
      sessionStore.requireGroup(id)
      const result: DesignGroupDeleteResult = {
        deletedIds: [],
        failures: [],
        remainingIds: [],
        groupDeleted: false
      }
      if (deletingGroups.has(id) || groupCreations.has(id))
        return { ...result, busy: true, remainingIds: sessionStore.groupMemberIds(id) }
      if (mode === "dissolve") {
        for (const memberId of sessionStore.groupMemberIds(id)) designGateService.invalidateSession(memberId)
        manager.dissolveGroup(id)
        return { ...result, groupDeleted: true }
      }
      deletingGroups.add(id)
      try {
        const retry = retryIds && new Set(retryIds)
        const members = sessionStore
          .groupMemberIds(id)
          .filter((member) => !retry || retry.has(member))
        for (const [index, sessionId] of members.entries()) {
          let error: string | undefined
          try {
            await deleteDesignSession(owner, sessionId)
            result.deletedIds.push(sessionId)
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause)
            result.failures.push({ id: sessionId, reason: error })
          }
          const progress: DesignGroupDeleteProgress = {
            requestId,
            groupId: id,
            sessionId,
            completed: index + 1,
            total: members.length,
            error
          }
          try {
            if (!event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame)
              event.sender.send("design:group-delete-progress", progress)
          } catch (cause) {
            console.warn("[Design] Could not notify deletion progress", cause)
          }
        }
        result.remainingIds = sessionStore.groupMemberIds(id)
        if (!result.remainingIds.length && !result.failures.length) {
          manager.deleteEmptyGroup(id)
          result.groupDeleted = true
        }
        return result
      } finally {
        deletingGroups.delete(id)
      }
    }
  )

  ipcMain.handle("design:session-read", (_event, { id, seq }: { id: string; seq: number }) =>
    manager.markRead(id, seq)
  )

  const urlReferences = new Map<number, Map<string, { id: string; revision?: number }>>()
  const preparedPreviewPath = registerDesignUrlImportHandlers(
    () => workspaces.parent(),
    (sender, commit, capture) => {
      if (commit?.mode === "create") {
        const seed = {
          ...commit.seed,
          groupId: commit.groupId,
          initialSettings: commit.initialSettings
        }
        assertGroupAvailable(seed.groupId)
        const capturePath = capture.editingPath ?? capture.artifactPath
        const workspace = seed.workspacePath
        if (
          seed.meta.kind !== "import_url" ||
          seed.state.canvas ||
          !workspace ||
          fs.realpathSync(path.dirname(path.dirname(capturePath))) !==
            path.join(fs.realpathSync(workspace), ".cmb-design")
        )
          throw new Error("网页导入会话无效")
        if (capture.editingPath) {
          if (
            seed.state.artifactPath !== capture.editingPath ||
            path.basename(path.dirname(capture.editingPath)) !== `${seed.id}_design-main`
          )
            throw new Error("网页导入产物路径无效")
        } else {
          if (
            seed.state.html ||
            seed.state.artifactPath ||
            seed.state.attachedFiles?.length !== 1 ||
            seed.state.attachedFiles[0].filePath !== capture.artifactPath
          )
            throw new Error("网页参考路径无效")
          validateSelection(seed.state)
        }
        if (capture.editingPath) {
          if (capture.baseline?.kind !== "html") throw new Error("缺少网页原始导入基线")
          const html = fs.readFileSync(capture.editingPath, "utf8")
          const snapshot = manager.create(
            {
              ...seed,
              workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION,
              telemetry: commit.telemetry,
              state: {
                ...seed.state,
                html,
                sourceInfo: {
                  kind: "import_url",
                  label: seed.state.sourceInfo?.label || seed.meta.title,
                  detail: seed.state.sourceInfo?.detail
                }
              }
            },
            false,
            undefined,
            {
              kind: "webpage",
              generationScope: "delta",
              baseline: capture.baseline,
              importedAt: new Date().toISOString(),
              messageBoundary: seed.state.messages?.length ?? 0
            }
          )
          // Transfer preview access before adopt() retires the pending capture.
          subscribeSession(sender, snapshot.id)
          return snapshot
        }
        return manager.create(
          {
            ...seed,
            telemetry: commit.telemetry,
            workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION
          },
          false,
          undefined,
          { kind: "web_reference", generationScope: "full" }
        )
      }
      if (
        commit?.mode !== "attach" ||
        capture.editingPath ||
        commit.attachment?.filePath !== capture.artifactPath ||
        !subscribers.get(sender.id)?.has(commit.sessionId)
      )
        throw new Error("网页参考所属会话无效")
      designPackageService.assertSessionAvailable(commit.sessionId)
      const existing = manager.get(commit.sessionId)
      if (
        existing.state.canvas ||
        !existing.workspacePath ||
        fs.realpathSync(path.dirname(path.dirname(capture.artifactPath))) !==
          path.join(fs.realpathSync(existing.workspacePath), ".cmb-design")
      )
        throw new Error("网页参考所属工作目录已切换")
      return manager.patch(existing.id, {
        attachedFiles: [...(existing.state.attachedFiles ?? []), commit.attachment]
      })
    },
    isCanvasOwner,
    {
      withGroupCreation,
      start(owner, requestId, request) {
        if (request.sessionId) {
          if (!subscribers.get(owner)?.has(request.sessionId))
            throw new Error("此窗口未打开设计会话")
          const snapshot = manager.get(request.sessionId)
          const workspacePath = workspaces.resolveSession(
            snapshot,
            request.expectedWorkspaceRevision
          )
          const references = urlReferences.get(owner) ?? new Map()
          if (references.size >= 32 || references.has(requestId))
            throw new Error("无效的网页导入请求")
          references.set(requestId, { id: snapshot.id, revision: snapshot.workspaceRevision })
          urlReferences.set(owner, references)
          return { workspacePath }
        }
        const reservation = workspaces.reserve(owner, requestId, request.workspaceParentPath)
        return { workspacePath: reservation.workspacePath, designSessionId: reservation.id }
      },
      verify(owner, requestId, commit) {
        if (commit.mode === "create") {
          const reservation = workspaces.get(owner, requestId)
          if (
            !reservation ||
            reservation.id !== commit.seed.id ||
            reservation.workspacePath !== commit.seed.workspacePath
          )
            throw new Error("网页导入会话已失效")
          return
        }
        const reference = urlReferences.get(owner)?.get(requestId)
        if (!reference || reference.id !== commit.sessionId)
          throw new Error("网页参考所属会话已切换")
        workspaces.resolveSession(manager.get(reference.id), reference.revision)
      },
      verifyEditing(owner, requestId, sessionId) {
        if (workspaces.get(owner, requestId)?.id !== sessionId)
          throw new Error("网页导入会话已失效")
      },
      release(owner, requestId, committed) {
        urlReferences.get(owner)?.delete(requestId)
        workspaces.release(owner, requestId, committed)
      },
      releaseOwner(owner) {
        urlReferences.delete(owner)
        workspaces.releaseOwner(owner)
      }
    }
  )

  const packageImportOwner = (event: IpcMainInvokeEvent) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (
      !owner ||
      owner.isDestroyed() ||
      owner.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      (isCanvasOwner && !isCanvasOwner(owner))
    )
      throw new Error("导入请求来自无效窗口")
    return owner
  }

  const packageScopes = new WeakMap<
    WebContents,
    Map<
      string,
      {
        id: string
        requestId: string
        existing?: string
        revision?: number
        workspace: string
        workspaceParent: string
        expiresAt: number
      }
    >
  >()

  ipcMain.handle(
    "design:stage-import-package",
    async (event, request: DesignPackageStageRequest): Promise<DesignPackageStageResult> => {
      try {
        const owner = packageImportOwner(event)
        if (typeof request?.requestId !== "string" || !/^[\w-]{1,128}$/.test(request.requestId))
          throw new Error("无效的本地导入请求")
        const ownerId = watchAssetOwner(event.sender)
        const existing = request.sessionId ? manager.get(request.sessionId) : undefined
        const revision = request.expectedWorkspaceRevision ?? existing?.workspaceRevision
        const verifyWorkspace = () => {
          if (!existing) return
          if (!subscribers.get(ownerId)?.has(existing.id)) throw new Error("此窗口未打开设计会话")
          const workspace = workspaces.resolveSession(manager.get(existing.id), revision)
          if (
            request.workspacePath &&
            canonicalDesignDirectory(request.workspacePath) !== workspace
          )
            throw new Error("导入任务工作目录已切换")
          return workspace
        }
        verifyWorkspace()
        const pickers = packagePickers.get(ownerId) ?? new Map<string, AbortController>()
        if (pickers.size) throw new Error("请先完成当前文件选择")
        const abort = new AbortController()
        pickers.set(request.requestId, abort)
        packagePickers.set(ownerId, pickers)
        let stagedSuccessfully = false
        try {
          const picked = await dialog.showOpenDialog(owner, {
            title: "导入 HTML / ZIP",
            properties: ["openFile"],
            filters: [{ name: "HTML / ZIP", extensions: ["html", "htm", "zip"] }]
          })
          if (abort.signal.aborted || picked.canceled || !picked.filePaths[0])
            return { success: false, canceled: true }
          packageImportOwner(event)
          const existingWorkspace = verifyWorkspace()
          const reservation = existing
            ? undefined
            : workspaces.reserve(ownerId, request.requestId, request.workspaceParentPath)
          const workspace = existingWorkspace ?? reservation!.workspacePath
          const workspaceParent = reservation?.parent ?? workspaces.parent(path.dirname(workspace))
          const id = existing?.id ?? reservation!.id
          const staged = await designPackageService.stageImport(
            ownerId,
            picked.filePaths[0],
            workspace,
            abort.signal,
            () => workspaces.release(ownerId, request.requestId, false)
          )
          if (abort.signal.aborted) {
            await designPackageService.cancelStage(ownerId, staged.stageId)
            return { success: false, canceled: true }
          }
          const { stageId, sourceKind, label, pages, defaultEntryPath } = staged
          const scopes = packageScopes.get(event.sender) ?? new Map()
          packageScopes.set(event.sender, scopes)
          for (const [key, scope] of scopes) if (scope.expiresAt <= Date.now()) scopes.delete(key)
          scopes.set(stageId, {
            id,
            requestId: request.requestId,
            existing: existing?.id,
            revision,
            workspace,
            workspaceParent,
            expiresAt: Date.now() + 30 * 60_000
          })
          stagedSuccessfully = true
          return {
            success: true,
            stageId,
            sourceKind,
            label,
            pages,
            defaultEntryPath,
            batchInfo: staged.batchInfo,
            workspacePath: workspace,
            defaultTitle: defaultImportTitle(label, "HTML 页面")
          }
        } finally {
          if (!stagedSuccessfully && !existing) workspaces.release(ownerId, request.requestId)
          packagePickers.delete(ownerId)
        }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  ipcMain.handle(
    "design:cancel-import-package",
    async (event, { stageId }: { stageId: string }) => {
      packageImportOwner(event)
      if (!stageId) return { canceled: false }
      const picker = packagePickers.get(event.sender.id)?.get(stageId)
      if (picker) {
        picker.abort()
        return { canceled: true }
      }
      return { canceled: await designPackageService.cancelStage(event.sender.id, stageId) }
    }
  )

  async function commitImportPackage(
    ownerId: number,
    params: DesignPackageCommitParams,
    targetWorkspace: string,
    existingSessionId: string | undefined,
    title: string | undefined,
    targetSessionId: string,
    expectedWorkspaceRevision?: number
  ) {
    const createNew = !existingSessionId
    let releaseSession: (() => void) | undefined
    try {
      releaseSession = designPackageService.lockSession(targetSessionId, "import")
      manager.assertNoPendingEdit(targetSessionId)
      let oldPackageRoot: string | null = null
      let artifactTitle = title
      if (!createNew) {
        if (!subscribers.get(ownerId)?.has(targetSessionId)) throw new Error("此窗口未打开设计会话")
        const existing = manager.get(targetSessionId)
        artifactTitle = existing.meta.titleOverride
        if (existing.state.canvas) throw new Error("请通过画布入口导入页面")
        if (workspaces.resolveSession(existing, expectedWorkspaceRevision) !== targetWorkspace)
          throw new Error("导入任务工作目录已切换")
        if (
          existing.activeRunId ||
          existing.state.generationState === "generating" ||
          existing.state.generationState === "asking"
        ) {
          return { success: false, error: "请先停止当前设计生成，再导入新页面" }
        }
        if (existing.state.artifactPackage) {
          try {
            oldPackageRoot = resolveDesignLayout({
              sessionId: existing.id,
              workspacePath: existing.workspacePath,
              artifactPath: existing.state.artifactPath,
              artifactPackage: existing.state.artifactPackage
            }).packageRoot
          } catch {
            oldPackageRoot = null
          }
        }
      }

      const committed = await designPackageService.commitStage(ownerId, {
        stageId: params.stageId,
        entryPath: params.entryPath,
        sessionId: targetSessionId,
        workspacePath: targetWorkspace
      })

      let baseline: Awaited<ReturnType<typeof captureHtmlRequirementBaseline>> | undefined
      let published = false
      try {
        const dsInfo = params.designSystemId
          ? getDesignSystemById(params.designSystemId).info
          : null
        const artifactId = `${targetSessionId}_design-main`
        const layout = resolveDesignLayout({
          sessionId: targetSessionId,
          workspacePath: targetWorkspace,
          artifactPath: committed.entryFilePath,
          artifactPackage: committed.packageRef
        })
        baseline = await captureHtmlRequirementBaseline({
          artifactDirectory: layout.artifactDir,
          root: layout.packageRoot,
          entryPath: layout.entryRelativePath,
          html: committed.html,
          files: collectDesignEntryDependencies(
            layout.packageRoot,
            layout.entryRelativePath,
            committed.html
          )
        })
        const tweaks = reconcileTweaks(readTweakDeclaration(committed.html), null)
        const baseTitle =
          path.basename(params.entryPath, path.extname(params.entryPath)) || "HTML 页面"
        const sourceLabel =
          committed.packageRef.entryPath === path.basename(committed.packageRef.entryPath)
            ? baseTitle
            : `${baseTitle} (${committed.packageRef.entryPath})`
        const metadata = buildDesignArtifactMetadata(
          committed.entryFilePath,
          {
            artifactId,
            title: artifactTitle ?? sourceLabel,
            sourceKind: "import_html",
            sourceLabel,
            designSystemId: params.designSystemId ?? null,
            designSystemName: dsInfo?.name ?? null,
            designSystemCategory: dsInfo?.category ?? null,
            artifactPackage: committed.packageRef,
            tweaks,
            preview: { thumbnailText: makeDesignThumbnailText(committed.html) },
            variations: extractDesignVariationMetadata(committed.html)
          },
          resolveMetadataPathForHtml(committed.entryFilePath)
        )
        const snapshot = manager.commitImportedDesign(targetSessionId, {
          createNew,
          groupId: createNew ? params.groupId : undefined,
          initialSettings: createNew ? params.initialSettings : undefined,
          titleOverride: title,
          workspacePath: targetWorkspace,
          workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION,
          html: committed.html,
          artifactPath: committed.entryFilePath,
          artifactPackage: committed.packageRef,
          artifactMetadata: metadata,
          requirementOrigin: {
            kind: committed.packageRef.sourceKind === "zip" ? "page_zip" : "html",
            generationScope: "delta",
            baseline: baseline.ref,
            importedAt: new Date().toISOString(),
            messageBoundary: 2
          },
          sourceInfo: {
            kind: "import_html",
            label: sourceLabel,
            detail: `${committed.packageRef.sourceKind.toUpperCase()} · ${committed.packageRef.entryPath}`
          },
          userMessage: `[导入 ${committed.packageRef.sourceKind === "zip" ? "ZIP 项目包" : "HTML 文件"}：${committed.packageRef.entryPath}]`,
          assistantMessage: `已导入本地页面 **${committed.packageRef.entryPath}**${committed.packageRef.assetCount > 0 ? `（包含 ${committed.packageRef.assetCount} 个独立资源文件，按路径按需加载）` : ""}。可以点击任意区域添加批注，直接编辑元素，或输入修改要求。`,
          preserveComposerDraft: params.preserveComposerDraft,
          designSystemId: params.designSystemId,
          designSystemName: dsInfo?.name ?? null,
          designSystemCategory: dsInfo?.category ?? null,
          operation: "external_import",
          telemetry: {
            requestId: params.stageId,
            jobId: params.stageId,
            commandId: params.commandId ?? params.stageId,
            importSource: committed.packageRef.sourceKind
          }
        })

        published = true
        if (oldPackageRoot && oldPackageRoot !== committed.packageRoot) {
          designPackageService.retirePackageRoot(oldPackageRoot)
          designAssetRegistry.revokeSession(targetSessionId)
        }

        return {
          success: true,
          snapshot,
          artifactPackage: committed.packageRef,
          missingAssets: committed.missingAssets,
          outOfScopeAssets: committed.outOfScopeAssets,
          warnings: committed.warnings
        }
      } catch (error) {
        if (!published) {
          await baseline?.rollback().catch(() => undefined)
          await committed.rollback()
        }
        throw error
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      releaseSession?.()
    }
  }

  ipcMain.handle(
    "design:commit-import-package",
    async (event, params: DesignPackageCommitParams) => {
      try {
        packageImportOwner(event)
        const ownerId = watchAssetOwner(event.sender)
        if (typeof params.createNew !== "boolean" || (!params.createNew && !params.sessionId))
          throw new Error("导入目标无效")
        const existingSessionId = params.createNew ? undefined : (params.sessionId ?? undefined)
        if (existingSessionId && !subscribers.get(ownerId)?.has(existingSessionId))
          throw new Error("此窗口未打开设计会话")
        const scope = packageScopes.get(event.sender)?.get(params.stageId)
        if (!scope || scope.expiresAt <= Date.now() || scope.existing !== existingSessionId)
          throw new Error("导入任务已失效")
        const workspace = existingSessionId
          ? workspaces.resolveSession(manager.get(existingSessionId), scope.revision)
          : workspaces.assertAllocated(scope.workspace)
        if (
          workspace !== scope.workspace ||
          (params.workspacePath && canonicalDesignDirectory(params.workspacePath) !== workspace)
        )
          throw new Error("导入任务工作目录已切换")
        const receipts = packageCommits.get(event.sender) ?? new Map()
        packageCommits.set(event.sender, receipts)
        const now = Date.now()
        for (const [id, receipt] of receipts) {
          if (receipt.expiresAt <= now) receipts.delete(id)
        }
        const commandId = params.commandId ?? params.stageId
        if (typeof commandId !== "string" || !/^[\w-]{1,128}$/.test(commandId))
          throw new Error("无效的导入命令")
        const previous = receipts.get(params.stageId)
        const defaultTitle = existingSessionId
          ? undefined
          : (previous?.defaultTitle ??
            designPackageService.stagedImportTitle(ownerId, params.stageId, workspace))
        const title =
          existingSessionId || params.title === undefined
            ? defaultTitle
            : validateDesignTitle(params.title)
        const fingerprint = JSON.stringify([
          commandId,
          existingSessionId,
          fs.realpathSync(workspace),
          params.entryPath,
          title,
          designCreationKey(params),
          params.preserveComposerDraft === true
        ])
        if (previous) {
          if (previous.fingerprint !== fingerprint)
            throw new Error("此导入任务的设计稿名称或导入参数不同")
          return previous.result
        }
        if (receipts.size >= 8) {
          const completed = [...receipts.entries()].find(([, receipt]) =>
            Number.isFinite(receipt.expiresAt)
          )
          if (!completed) throw new Error("请先完成其他导入")
          receipts.delete(completed[0])
        }
        if (
          !existingSessionId &&
          params.designSystemId &&
          !getDesignSystemById(params.designSystemId).info
        )
          throw new Error("设计系统不可用")
        const result = withGroupCreation(existingSessionId ? undefined : params.groupId, () =>
          withDesignSessionMutationLock(scope.id, () =>
            commitImportPackage(
              ownerId,
              params,
              workspace,
              existingSessionId,
              title,
              scope.id,
              scope.revision
            )
          )
        ).catch((error) => ({
          success: false,
          error: error instanceof Error ? error.message : String(error)
        }))
        const receipt = { defaultTitle, fingerprint, result, expiresAt: Infinity }
        receipts.set(params.stageId, receipt)
        const outcome = await result
        if (outcome.success) {
          workspaces.release(ownerId, scope.requestId, true)
          receipt.expiresAt = Date.now() + 10 * 60_000
        } else receipts.delete(params.stageId)
        return outcome
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  async function commitBatchHtml(
    page: BatchImportPage,
    workspace: string,
    params: DesignPackageBatchCommitParams
  ) {
    const committed = await designPackageService.installStagedEntry(page.stage, {
      entryPath: page.entryPath,
      sessionId: page.id,
      workspacePath: workspace
    })
    let baseline: Awaited<ReturnType<typeof captureHtmlRequirementBaseline>> | undefined
    let published = false
    try {
      const dsInfo = params.designSystemId ? getDesignSystemById(params.designSystemId).info : null
      const artifactId = page.id + "_design-main"
      const layout = resolveDesignLayout({
        sessionId: page.id,
        workspacePath: workspace,
        artifactPath: committed.entryFilePath,
        artifactPackage: committed.packageRef
      })
      baseline = await captureHtmlRequirementBaseline({
        artifactDirectory: layout.artifactDir,
        root: layout.packageRoot,
        entryPath: layout.entryRelativePath,
        html: committed.html,
        files: collectDesignEntryDependencies(
          layout.packageRoot,
          layout.entryRelativePath,
          committed.html
        )
      })
      const metadata = buildDesignArtifactMetadata(
        committed.entryFilePath,
        {
          artifactId,
          title: page.title,
          sourceKind: "import_html",
          sourceLabel: page.title,
          designSystemId: params.designSystemId ?? null,
          designSystemName: dsInfo?.name ?? null,
          designSystemCategory: dsInfo?.category ?? null,
          artifactPackage: committed.packageRef,
          tweaks: reconcileTweaks(readTweakDeclaration(committed.html), null),
          preview: { thumbnailText: makeDesignThumbnailText(committed.html) },
          variations: extractDesignVariationMetadata(committed.html)
        },
        resolveMetadataPathForHtml(committed.entryFilePath)
      )
      const snapshot = manager.commitImportedDesign(page.id, {
        createNew: true,
        groupId: page.groupId,
        groupPosition: page.groupPosition,
        initialSettings: params.initialSettings,
        preferredModelId: params.preferredModelId,
        titleOverride: page.title,
        workspacePath: workspace,
        workspacePolicyVersion: DESIGN_WORKSPACE_POLICY_VERSION,
        html: committed.html,
        artifactPath: committed.entryFilePath,
        artifactPackage: committed.packageRef,
        artifactMetadata: metadata,
        requirementOrigin: {
          kind: "page_zip",
          generationScope: "delta",
          baseline: baseline.ref,
          importedAt: new Date().toISOString(),
          messageBoundary: 2
        },
        sourceInfo: { kind: "import_html", label: page.title, detail: "ZIP · " + page.entryPath },
        userMessage: "[导入 ZIP 项目包：" + page.entryPath + "]",
        assistantMessage: "已导入本地页面 **" + page.entryPath + "**。",
        designSystemId: params.designSystemId,
        designSystemName: dsInfo?.name ?? null,
        designSystemCategory: dsInfo?.category ?? null,
        routePath: page.routePath,
        pageRole: page.pageRole,
        operation: "external_import",
        telemetry: {
          requestId: params.stageId,
          jobId: params.stageId,
          commandId: params.commandId,
          importSource: committed.packageRef.sourceKind
        }
      })
      published = true
      return {
        sessionId: snapshot.id,
        routePath: page.routePath,
        pageRole: page.pageRole,
        warnings: [
          ...committed.warnings,
          ...committed.missingAssets.map((item) => "资源缺失：" + item)
        ]
      }
    } catch (error) {
      if (!published) {
        await baseline?.rollback().catch(() => undefined)
        await committed.rollback()
      }
      throw error
    }
  }

  ipcMain.handle(
    "design:commit-import-package-batch",
    async (event, params: DesignPackageBatchCommitParams): Promise<DesignPackageBatchResult> => {
      let ownerId: number | undefined
      let scope:
        | {
            requestId: string
            workspace: string
            workspaceParent: string
            existing?: string
            revision?: number
            expiresAt: number
          }
        | undefined
      try {
        packageImportOwner(event)
        ownerId = watchAssetOwner(event.sender)
        scope = packageScopes.get(event.sender)?.get(params?.stageId)
        if (!scope || scope.expiresAt <= Date.now()) throw new Error("导入任务已失效")
        const activeOwnerId = ownerId
        const activeScope = scope
        const destination = params.destination
        if (destination?.kind === "existing-group") sessionStore.requireGroup(destination.groupId)
        const result = await batchImporter.commit(activeOwnerId, params, {
          workspace: activeScope.workspace,
          parent: (group) =>
            group?.defaultWorkspaceParentPath
              ? workspaces.parent(group.defaultWorkspaceParentPath)
              : activeScope.workspaceParent,
          validate: () => {
            if (activeScope.existing) {
              if (!subscribers.get(activeOwnerId)?.has(activeScope.existing))
                throw new Error("此窗口未打开设计会话")
              workspaces.resolveSession(manager.get(activeScope.existing), activeScope.revision)
            }
            if (destination?.kind === "existing-group")
              sessionStore.requireGroup(destination.groupId)
          },
          progress: (progress) => {
            if (!event.sender.isDestroyed())
              event.sender.send("design:import-package-progress", progress)
          },
          saveHtml: (page, workspace) => commitBatchHtml(page, workspace, params),
          saveCanvas: async (page) => {
            const commit = await canvasController.commitStagedPackagePage(
              BrowserWindow.fromWebContents(event.sender)!,
              {
                requestId: "batch_" + page.id,
                commandId: params.commandId + "_" + page.id,
                source: {
                  type: "staged-package",
                  stageId: params.stageId,
                  entryPath: page.entryPath
                },
                workspacePath: activeScope.workspace,
                workspaceParentPath: page.parent,
                batchSignal: page.stage.signal,
                title: page.title,
                groupId: page.groupId,
                groupPosition: page.groupPosition,
                designSystemId: params.designSystemId,
                preferredModelId: params.preferredModelId,
                initialSettings: params.initialSettings
              }
            )
            if (commit.status !== "created") throw new Error("画布页面未能创建")
            return { sessionId: commit.session.id }
          }
        })
        // A batch creates its own child workspaces. The candidate workspace reserved
        // for the original draft is only a staging root and must be discarded once
        // the batch is terminal. Partial and failed results keep the stage alive for retry.
        if (result.status === "success" || result.status === "canceled")
          workspaces.release(activeOwnerId, activeScope.requestId, false)
        return result
      } catch (error) {
        if (ownerId !== undefined && scope) workspaces.release(ownerId, scope.requestId, false)
        return {
          status: "failed",
          groupCreated: false,
          created: [],
          failures: [
            { entryPath: "", reason: error instanceof Error ? error.message : String(error) }
          ]
        }
      }
    }
  )

  function requireDesignSourceWindow(event: IpcMainInvokeEvent) {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (
      !window ||
      window.isDestroyed() ||
      window.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      (isCanvasOwner && !isCanvasOwner(window))
    )
      throw new RequirementDesignSourceError("ACCESS_DENIED", "设计来源请求来自无效窗口")
    return window
  }

  function issueRequirementPreview(
    event: IpcMainInvokeEvent,
    sessionId: string,
    root: string,
    entryPath: string,
    html: string,
    files: string[],
    revision: number
  ): DesignRequirementPageResult {
    return {
      success: true,
      kind: "html",
      ticket: designAssetRegistry.issue({
        ownerId: watchAssetOwner(event.sender),
        sessionId,
        kind: "canvas",
        packageRoot: root,
        entryPath,
        revision,
        allowedFiles: new Set(files),
        getEntryHtml: () => html
      })
    }
  }

  ipcMain.handle(
    "design:read-requirement-design-page",
    async (event, request: DesignRequirementPageRequest): Promise<DesignRequirementPageResult> => {
      try {
        requireDesignSourceWindow(event)
        if (request?.mode === "inspect") {
          if (
            !subscribers.get(event.sender.id)?.has(request.sessionId) &&
            !galleryOwners.has(event.sender.id)
          )
            throw new RequirementDesignSourceError("ACCESS_DENIED", "请先打开设计会话或设计画廊")
          return await requirementReader.inspect(request.sessionId, request.selector)
        }
        if (request?.mode !== "preview")
          throw new RequirementDesignSourceError("INVALID_REQUEST", "设计来源请求无效")
        let selector
        if ("reqId" in request) {
          // The renderer supplies an id, never a path. Requirement-side archival
          // authority and the immutable bundle digest are read from the index.
          const archiveRoot = await fs.promises.realpath(
            path.join(getOpenworkDir(), "requirements")
          )
          const index = JSON.parse(
            await fs.promises.readFile(path.join(archiveRoot, "index.json"), "utf8")
          ) as {
            list?: Array<{ reqId: string; source?: { design?: RequirementDesignSource } }>
          }
          const design = index.list?.find((item) => item.reqId === request.reqId)?.source?.design
          const record = design?.pages.find((page) => page.pageKey === request.pageKey)
          if (
            !record ||
            !/^[\w-]{1,128}$/.test(request.reqId) ||
            requirementDesignPageKey(record.selector) !== request.pageKey
          )
            throw new RequirementDesignSourceError("ACCESS_DENIED", "该设计页面尚未绑定到需求")
          selector = record.selector
          if (request.revision === "snapshot") {
            const reference = record.reviewSnapshot
            if (!reference || !/^[\w-]{1,128}$/.test(reference.generationId))
              throw new RequirementDesignSourceError("MISSING", "需求暂缺已接受的设计快照")
            validateDesignPageSelector(selector)
            const bundle = await readDesignSourceBundle(
              path.join(
                archiveRoot,
                "design-review",
                request.reqId,
                reference.generationId,
                request.pageKey
              ),
              reference.sha256
            )
            requireDesignSourceWindow(event)
            if (selector.kind === "canvas") {
              if (bundle.entryPath !== "canvas.json")
                throw new RequirementDesignSourceError("MISSING", "已接受快照缺少画布文档")
              return {
                success: true,
                kind: "canvas-archive",
                reqId: request.reqId,
                pageKey: request.pageKey,
                pageId: selector.pageId,
                generationId: reference.generationId,
                sha256: reference.sha256
              }
            }
            const html = await fs.promises.readFile(
              path.join(bundle.root, bundle.entryPath),
              "utf8"
            )
            requireDesignSourceWindow(event)
            return issueRequirementPreview(
              event,
              selector.sessionId,
              bundle.root,
              bundle.entryPath,
              html,
              bundle.files,
              0
            )
          }
          if (request.revision !== "live")
            throw new RequirementDesignSourceError("INVALID_REQUEST", "设计来源版本无效")
        } else {
          selector = request.selector
          validateDesignPageSelector(selector)
          if (
            !subscribers.get(event.sender.id)?.has(selector.sessionId) &&
            !galleryOwners.has(event.sender.id)
          )
            throw new RequirementDesignSourceError("ACCESS_DENIED", "请先打开设计会话或设计画廊")
        }
        const snapshotToken = "snapshotToken" in request ? request.snapshotToken : undefined
        const page = await requirementReader.read(selector, {
          snapshotToken,
          previewOnly: snapshotToken === undefined
        })
        requireDesignSourceWindow(event)
        if (selector.kind === "canvas")
          return {
            success: true,
            kind: "canvas",
            sessionId: selector.sessionId,
            pageId: selector.pageId,
            revision: page.artifactRevision
          }
        if (page.contents.kind !== "html") throw new Error("设计页面类型无效")
        const { root, entryPath, html, files } = page.contents
        return issueRequirementPreview(
          event,
          selector.sessionId,
          root,
          entryPath,
          html,
          files,
          page.artifactRevision
        )
      } catch (error) {
        return {
          success: false,
          code: error instanceof RequirementDesignSourceError ? error.code : "UNAVAILABLE",
          error: error instanceof Error ? error.message : String(error)
        }
      }
    }
  )

  ipcMain.handle(
    "design:recover-requirement-baseline",
    async (
      event,
      request: DesignRequirementBaselineRecoveryRequest
    ): Promise<DesignRequirementBaselineRecoveryResult> => {
      try {
        const id = request?.sessionId
        if (!/^ds_[\w-]{1,125}$/.test(id))
          throw new RequirementDesignSourceError("INVALID_REQUEST", "会话标识无效")
        const owner = requireDesignSubscriber(event, id)
        const initial = manager.get(id)
        const origin = classifyRequirementOrigin(initial)
        if (
          !origin ||
          origin.generationScope !== "delta" ||
          initial.state.canvas ||
          origin.baseline ||
          !initial.workspacePath ||
          initial.activeRunId
        )
          throw new RequirementDesignSourceError(
            "UNAVAILABLE",
            "该会话无法通过原始 HTML 文件恢复基线"
          )
        const source = await dialog.showOpenDialog(owner, {
          properties: ["openFile"],
          filters: [
            {
              name: "原始页面文件",
              extensions:
                origin.kind === "webpage"
                  ? ["zip"]
                  : origin.kind === "page_zip"
                    ? ["zip"]
                    : ["html", "htm"]
            }
          ]
        })
        if (source.canceled || !source.filePaths[0]) return { success: true, canceled: true }
        requireDesignSubscriber(event, id)
        const confirmation = await dialog.showMessageBox(owner, {
          type: "question",
          buttons: ["取消", "确认使用原件"],
          defaultId: 0,
          cancelId: 0,
          message: "将此文件作为原始导入基线？",
          detail: "请选择导入后、首次编辑前的原始文件。基线将用于计算仅变更内容。"
        })
        if (confirmation.response !== 1) return { success: true, canceled: true }
        return await withDesignSessionMutationLock(id, async () => {
          requireDesignSubscriber(event, id)
          if (manager.get(id).seq !== initial.seq)
            throw new RequirementDesignSourceError("STALE_SNAPSHOT", "设计会话已改变，请重新确认")
          const release = designPackageService.lockSession(id, "import")
          let scratch: string | undefined
          let baseline: Awaited<ReturnType<typeof captureHtmlRequirementBaseline>> | undefined
          try {
            scratch = await fs.promises.mkdtemp(
              path.join(app.getPath("temp"), "cmb-design-recovery-")
            )
            const prepared = await prepareDesignPackageFiles(source.filePaths[0], scratch)
            if (prepared.sourceKind !== (origin.kind === "html" ? "html" : "zip"))
              throw new RequirementDesignSourceError("INVALID_REQUEST", "原始文件与导入类型不符")
            const entry =
              origin.kind === "webpage"
                ? "index.html"
                : (initial.state.artifactPackage?.entryPath ?? prepared.defaultEntryPath)
            if (!prepared.pages.includes(entry))
              throw new RequirementDesignSourceError(
                "INVALID_REQUEST",
                "原始文件缺少会话的导入入口"
              )
            if (origin.kind === "webpage") {
              if (!prepared.files.includes("capture-manifest.json"))
                throw new RequirementDesignSourceError("INVALID_REQUEST", "请选择原始网页抓取包")
              const capture = JSON.parse(
                await fs.promises.readFile(path.join(scratch, "capture-manifest.json"), "utf8")
              )
              if (capture.version !== 1 || capture.source !== initial.state.sourceInfo?.detail)
                throw new RequirementDesignSourceError("INVALID_REQUEST", "抓取包与原网页来源不符")
            }
            const layout = resolveDesignLayout({
              sessionId: id,
              workspacePath: initial.workspacePath,
              artifactPath: initial.state.artifactPath,
              artifactPackage: initial.state.artifactPackage
            })
            await fs.promises.mkdir(layout.artifactDir, { recursive: true })
            baseline = await captureHtmlRequirementBaseline({
              artifactDirectory: layout.artifactDir,
              root: scratch,
              entryPath: entry,
              files:
                origin.kind === "webpage"
                  ? prepared.files
                  : collectDesignEntryDependencies(scratch, entry)
            })
            requireDesignSubscriber(event, id)
            manager.recoverRequirementOrigin(id, initial.seq, {
              ...origin,
              baseline: baseline.ref,
              messageBoundary: 2
            })
            return { success: true, baselineId: baseline.ref.id }
          } catch (error) {
            await baseline?.rollback().catch(() => undefined)
            throw error
          } finally {
            if (scratch)
              await fs.promises.rm(scratch, { recursive: true, force: true }).catch(() => undefined)
            release()
          }
        })
      } catch (error) {
        return {
          success: false,
          code: error instanceof RequirementDesignSourceError ? error.code : "UNAVAILABLE",
          error: error instanceof Error ? error.message : String(error)
        }
      }
    }
  )

  ipcMain.handle(
    "design:acquire-preview-url",
    (
      event,
      {
        sessionId,
        kind,
        runId,
        variationId,
        search,
        hash
      }: {
        sessionId: string
        kind: "canvas" | "draft"
        runId?: string
        variationId?: DesignPreviewVariationId
        search?: string
        hash?: string
      }
    ) => {
      try {
        const ownerId = watchAssetOwner(event.sender)
        const snapshot = manager.get(sessionId)
        const stagedDraft = kind === "draft" ? privateStagePreviews.get(snapshot.id) : undefined
        designAssetRegistry.revokeSession(sessionId, kind, ownerId)
        const validateTransient = (value: unknown, prefix: "?" | "#") => {
          if (value === undefined || value === "") return undefined
          if (
            typeof value !== "string" ||
            value.length > 2048 ||
            !value.startsWith(prefix) ||
            [...value].some((character) => character.charCodeAt(0) < 0x20)
          )
            throw new Error("预览导航参数无效")
          return value
        }

        // A private group stage has no durable artifact layout yet. Serve its
        // current entry and relative assets from a scoped ticket instead of
        // asking the renderer to read os.tmpdir() through srcDoc.
        if (stagedDraft) {
          const requestedRunId = runId || snapshot.state.draftPreview?.runId || "draft"
          if (requestedRunId !== stagedDraft.runId) {
            return { success: false, error: "草稿预览已过期" }
          }
          const stageRoot = fs.realpathSync(stagedDraft.stage.root)
          const tmpRoot = fs.realpathSync(os.tmpdir())
          if (stageRoot !== tmpRoot && !stageRoot.startsWith(tmpRoot + path.sep))
            throw new Error("草稿 staging 路径无效")
          const marker = JSON.parse(
            fs.readFileSync(path.join(stageRoot, ".design-group-stage.json"), "utf8")
          ) as { runId?: unknown; sessionId?: unknown }
          if (marker.runId !== stagedDraft.runId || marker.sessionId !== snapshot.id)
            throw new Error("草稿 staging 身份校验失败")
          const currentDraft = snapshot.state.draftPreview
          const candidate = currentDraft?.draftPath
            ? path.resolve(currentDraft.draftPath)
            : path.join(stageRoot, "routes", "index.html")
          const entryPath = path.relative(stageRoot, candidate).split(path.sep).join("/")
          if (!entryPath || entryPath === ".." || entryPath.startsWith("../") || path.isAbsolute(entryPath))
            throw new Error("草稿入口路径越界")
          const draftRev = currentDraft?.revision ?? 0
          const ticket = designAssetRegistry.issue({
            ownerId,
            sessionId,
            kind: "draft",
            packageRoot: stageRoot,
            entryPath,
            revision: draftRev,
            draft: { runId: requestedRunId, revision: draftRev },
            search: validateTransient(search, "?"),
            hash: validateTransient(hash, "#"),
            getEntryHtml: () => manager.get(sessionId).state.draftPreview?.html || null
          })
          return { success: true, ticket }
        }
        const layout = resolveDesignLayout({
          sessionId: snapshot.id,
          workspacePath: snapshot.workspacePath,
          artifactPath: snapshot.state.artifactPath,
          artifactPackage: snapshot.state.artifactPackage
        })
        const hasGroupRoute = Boolean(sessionStore.getSessionRoute(snapshot.id))
        if (!layout.isPackage && !snapshot.state.assetBackedPreview && !hasGroupRoute) {
          return { success: false, error: "当前设计未使用独立资源包模式" }
        }
        const transientSearch = validateTransient(search, "?")
        const transientHash = validateTransient(hash, "#")
        if (kind === "draft") {
          const currentDraft = manager.get(sessionId).state.draftPreview
          const draftRunId = runId || currentDraft?.runId || "draft"
          const draftRev = currentDraft?.revision ?? 0
          const ticket = designAssetRegistry.issue({
            ownerId,
            sessionId,
            kind: "draft",
            packageRoot: layout.packageRoot,
            entryPath: layout.entryRelativePath,
            revision: draftRev,
            allowedFiles: layout.isPackage
              ? undefined
              : collectDesignEntryDependencies(
                  layout.packageRoot,
                  layout.entryRelativePath,
                  currentDraft?.html
                ),
            draft: { runId: draftRunId, revision: draftRev },
            search: transientSearch,
            hash: transientHash,
            getEntryHtml: () => manager.get(sessionId).state.draftPreview?.html || null
          })
          return { success: true, ticket }
        }

        const previewHtml = materializeTweaks(snapshot.state.html, snapshot.state.tweaks)
        const ticket = designAssetRegistry.issue({
          ownerId,
          sessionId,
          kind: "canvas",
          packageRoot: layout.packageRoot,
          entryPath: layout.entryRelativePath,
          revision: snapshot.state.artifactRevision ?? 0,
          variationId: variationId === "a" || variationId === "b" ? variationId : null,
          allowedFiles: layout.isPackage
            ? undefined
            : collectDesignEntryDependencies(
                layout.packageRoot,
                layout.entryRelativePath,
                previewHtml
              ),
          search: transientSearch,
          hash: transientHash,
          getEntryHtml: () => previewHtml || null
        })
        return { success: true, ticket }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  ipcMain.handle("design:release-preview-url", (_event, { token }: { token: string }) => {
    if (!token) return { released: false }
    return { released: designAssetRegistry.revoke(token) }
  })

  ipcMain.handle("design:transfer-draft-attachments", async (event, input: { draftId: string; sessionId: string }) => {
    if (!input || typeof input.draftId !== "string" || typeof input.sessionId !== "string")
      return { success: false, error: "设计附件迁移请求无效" }
    requireDesignSubscriber(event, input.sessionId)
    await transferDraftAttachments(input.draftId, input.sessionId)
    return { success: true }
  })

  ipcMain.handle("design:read-attachment-image", async (event, input: { sessionId: string; attachmentId: string }) => {
    if (!input || typeof input.sessionId !== "string" || typeof input.attachmentId !== "string")
      throw new Error("设计附件图片请求无效")
    requireDesignSubscriber(event, input.sessionId)
    const image = await readDesignAttachmentImage({ kind: "design", id: input.sessionId }, input.attachmentId)
    return { base64: image.bytes.toString("base64"), mimeType: image.mimeType }
  })

  ipcMain.handle(
    "design:sync-context-files",
    async (
      event,
      params: DesignContextFilesSyncParams
    ): Promise<{
      success: boolean
      dirPath?: string
      files?: Array<{ sourcePath: string; targetPath: string; filename: string }>
      error?: string
    }> => {
      if (!params || !Array.isArray(params.files) || params.files.length === 0) {
        return { success: false, error: "No files to sync" }
      }
      if (params.kind !== "attachments" && params.kind !== "code") {
        return {
          success: false,
          error: `Unsupported context kind: ${String((params as { kind?: unknown }).kind)}`
        }
      }
      const id = params.designSessionId
      if (!id) return { success: false, error: "设计会话无效" }
      return withDesignSessionMutationLock(id, async () => {
        requireDesignSubscriber(event, id)
        designPackageService.assertSessionAvailable(id)
        const workspacePath = workspaces.resolveSession(
          manager.get(id),
          params.expectedWorkspaceRevision
        )
        if (
          params.workspacePath &&
          canonicalDesignDirectory(params.workspacePath) !== workspacePath
        )
          return { success: false, error: "设计工作目录已切换，请重试" }
        return syncDesignContextFiles({ ...params, workspacePath })
      })
    }
  )

  // design:ask-questions — stream questions JSON from model
  registerDesignExecutor(
    "design:ask-questions",
    async (
      event,
      {
        sessionId,
        prompt,
        modelId,
        designSystemId,
        imageData,
        mimeType,
        attachmentImageIds,
        designSessionId
      }: {
        sessionId: string
        prompt: string
        modelId?: string
        designSystemId?: string
        imageData?: string
        mimeType?: string
        attachmentImageIds?: string[]
        designSessionId?: string
      }
    ) => {
      const channel = `design:questions:${sessionId}`
      const window = event.sender ? BrowserWindow.fromWebContents(event.sender) : null

      const send = (data: object) => {
        const sink = managedDesignSinks.get(sessionId)
        if (sink) {
          sink(data as DesignRunEvent)
          return
        }
        if (window && !window.isDestroyed()) {
          event.sender?.send(channel, data)
        }
      }

      const resolvedAttachmentImages = attachmentImageIds?.length && designSessionId
        ? await resolveDesignAttachmentImages(
            attachmentSessionId(sessionId, designSessionId) ?? designSessionId,
            undefined,
            attachmentImageIds
          )
        : []
      const referenceImages = [
        ...(imageData && mimeType ? [{ base64: imageData, mimeType }] : []),
        ...resolvedAttachmentImages
      ]
      const withReferenceImage = referenceImages.length > 0 || imageData != null || mimeType != null
      if (
        withReferenceImage &&
        referenceImages.some(image =>
          typeof image.base64 !== "string" || !image.base64 ||
          !["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)
        )
      ) {
        send({ type: "error", error: "请选择 PNG、JPEG 或 WebP 参考图" })
        return
      }
      const existing = activeSessions.get(sessionId)
      if (existing) existing.abort()

      const controller = new AbortController()
      activeSessions.set(sessionId, controller)

      const model = getModel(
        modelId,
        buildDesignModelRetryHooks(send),
        sessionId,
        withReferenceImage
      )
      if (!model) {
        send({ type: "error", error: "No model configured. Please set up a model in Settings." })
        return
      }

      let fullText = ""
      const questionStream = new DesignQuestionStream()
      let firstChunk = true

      try {
        send({ type: "start" })

        const { context, style } = await contextForRun(sessionId, prompt)
        const systemPrompt = buildQuestionsSystemPrompt(designSystemId) + style
        capturePrompt(sessionId, systemPrompt)
        const userMessage =
          referenceImages.length
            ? new HumanMessage({
                content: [
                  { type: "text", text: prompt + context },
                  ...referenceImages.map(image => createModelImageBlock(`data:${image.mimeType};base64,${image.base64}`))
                ]
              })
            : new HumanMessage(prompt + context)
        const stream = await model.stream([new SystemMessage(systemPrompt), userMessage], {
          signal: controller.signal
        })

        for await (const chunk of stream) {
          if (controller.signal.aborted) break
          send({ type: "model_activity", activity: createDesignModelActivity(chunk, sessionId) })
          if (firstChunk) {
            firstChunk = false
            send({ type: "metrics", metrics: { firstModelChunkAt: Date.now() } })
          }
          const token = extractDesignPublicText(chunk.content)
          if (token) {
            send({ type: "token", token })
            fullText += token
            for (const question of questionStream.push(token)) {
              if (filterActiveDesignSystemQuestions([question], designSystemId).length)
                send({ type: "question", question })
            }
          }
        }

        if (controller.signal.aborted) {
          send({ type: "cancelled" })
          return
        }
        const result = parseDesignQuestionnaire(fullText)
        const questions = filterActiveDesignSystemQuestions(result.questions, designSystemId)
        send({ type: "done", questions, validEmptyQuestionnaire: result.validEmpty })
      } catch (err) {
        if (controller.signal.aborted) {
          send({ type: "cancelled" })
        } else {
          const message = err instanceof Error ? err.message : String(err)
          console.error("[Design] Questions generation error:", message)
          send({ type: "error", error: message })
        }
      } finally {
        activeSessions.delete(sessionId)
      }
    }
  )

  // design:generate — streaming, same pattern as agent:invoke
  registerDesignExecutor(
    "design:generate",
    async (
      event,
      {
        sessionId,
        prompt,
        modelId,
        history,
        tabId
      }: {
        sessionId: string
        prompt: string
        modelId?: string
        /** Prior conversation turns to include for multi-turn context */
        history?: Array<{ role: "user" | "assistant"; content: string }>
        /** Tab ID used to look up the latest stored HTML for iteration */
        tabId?: string
      }
    ) => {
      const channel = `design:stream:${sessionId}`
      const window = event.sender ? BrowserWindow.fromWebContents(event.sender) : null

      const send = (data: object) => {
        const sink = managedDesignSinks.get(sessionId)
        if (sink) {
          sink(data as DesignRunEvent)
          return
        }
        if (window && !window.isDestroyed()) {
          event.sender?.send(channel, data)
        }
      }

      // Cancel any existing session with the same id
      const existing = activeSessions.get(sessionId)
      if (existing) existing.abort()

      const controller = new AbortController()
      activeSessions.set(sessionId, controller)

      const model = getModel(modelId, buildDesignModelRetryHooks(send), tabId || sessionId)
      if (!model) {
        send({ type: "error", error: "No model configured. Please set up a model in Settings." })
        return
      }

      let fullText = ""

      // ── Build the message array ───────────────────────────
      // If we have prior history + a stored HTML for this tab,
      // build a multi-turn conversation so the model sees previous
      // instructions and the full current design without truncation.
      const storedHtml = getStoredDesignHtml(tabId)
      const trimmedHistory =
        history && history.length > 0 ? history.slice(-MAX_HISTORY_ENTRIES) : undefined

      type LangChainMessage = SystemMessage | HumanMessage | AIMessage
      let messages: LangChainMessage[]

      if (trimmedHistory && trimmedHistory.length > 0 && storedHtml) {
        // Multi-turn iteration: inject full stored HTML into the final user message
        const finalUserContent = `${prompt}\n\n---\nCURRENT DESIGN HTML (iterate on this — do NOT ignore it):\n${storedHtml}`
        messages = [
          new SystemMessage(DESIGN_SYSTEM_PROMPT),
          ...trimmedHistory.map(
            (m): LangChainMessage =>
              m.role === "user" ? new HumanMessage(m.content) : new AIMessage(m.content)
          ),
          new HumanMessage(finalUserContent)
        ]
        console.log(
          `[Design] Multi-turn generation — ${trimmedHistory.length} history entries, ` +
            `HTML=${storedHtml.length} chars, tabId=${tabId}`
        )
      } else {
        // First generation (no history) or fallback — send prompt as-is
        messages = [new SystemMessage(DESIGN_SYSTEM_PROMPT), new HumanMessage(prompt)]
        if (history && history.length > 0) {
          console.log(
            `[Design] History provided but no storedHtml for tabId=${tabId} — falling back to single-turn`
          )
        }
      }

      try {
        send({ type: "start" })

        const stream = await model.stream(messages, { signal: controller.signal })

        for await (const chunk of stream) {
          if (controller.signal.aborted) break
          send({ type: "model_activity", activity: createDesignModelActivity(chunk, sessionId) })
          const token = extractDesignPublicText(chunk.content)
          if (token) {
            fullText += token
            send({ type: "token", token })
          }
        }

        const html = extractHtml(fullText)
        send({ type: "done", html })
      } catch (err) {
        if (controller.signal.aborted) {
          send({ type: "cancelled" })
        } else {
          const message = err instanceof Error ? err.message : String(err)
          console.error("[Design] Generation error:", message)
          send({ type: "error", error: message })
        }
      } finally {
        activeSessions.delete(sessionId)
      }
    }
  )

  // design:generate-from-image — multimodal: image + optional prompt → single HTML (no variations)
  registerDesignExecutor(
    "design:generate-from-image",
    async (
      event,
      {
        sessionId,
        prompt,
        imageData,
        mimeType,
        modelId,
        designSystemId
      }: {
        sessionId: string
        prompt: string
        imageData: string
        mimeType: string
        modelId?: string
        designSystemId?: string
      }
    ) => {
      const channel = `design:image-stream:${sessionId}`
      const window = event.sender ? BrowserWindow.fromWebContents(event.sender) : null

      const send = (data: object) => {
        const sink = managedDesignSinks.get(sessionId)
        if (sink) {
          sink(data as DesignRunEvent)
          return
        }
        if (window && !window.isDestroyed()) {
          event.sender?.send(channel, data)
        }
      }

      console.log(
        `[Design:Image] Handler fired — sessionId=${sessionId} mimeType=${mimeType} imageDataLen=${imageData?.length ?? 0} prompt="${prompt?.slice(0, 80)}"`
      )

      const usedConfig = getDesignModelConfig(modelId)
      if (!usedConfig) {
        console.error("[Design:Image] No model configured")
        send({ type: "error", error: "No model configured. Please set up a model in Settings." })
        return
      }
      if (!usedConfig.inputModalities?.includes("image")) {
        send({ type: "error", error: DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR })
        return
      }

      const existing = activeSessions.get(sessionId)
      if (existing) existing.abort()

      const controller = new AbortController()
      activeSessions.set(sessionId, controller)

      let fullText = ""
      let tokenCount = 0

      try {
        const model = getModelInstance(
          usedConfig,
          buildDesignModelRetryHooks(send),
          DESIGN_MODEL_MAX_RETRY_ATTEMPTS
        )
        console.log(
          `[Design:Image] Using model="${usedConfig.model}" baseURL="${usedConfig.baseUrl}"`
        )
        console.log("[Design:Image] Model obtained, preparing to stream…")
        send({ type: "start" })

        const baseUserPrompt =
          prompt?.trim() || "请完整还原截图中的页面，包括布局、配色、所有文字内容和组件。"
        const designSystemContext = buildSelectedDesignSystemContext(designSystemId)
        const userPrompt = designSystemContext
          ? `${baseUserPrompt}${designSystemContext}`
          : baseUserPrompt
        console.log(`[Design:Image] Sending to model — prompt="${userPrompt.slice(0, 80)}"`)

        const { context, style } = await contextForRun(sessionId, baseUserPrompt)
        const systemPrompt = IMAGE_DESIGN_SYSTEM_PROMPT + style
        capturePrompt(sessionId, systemPrompt)
        const stream = await model.stream(
          [
            new SystemMessage(systemPrompt),
            new HumanMessage({
              content: [
                { type: "text", text: userPrompt + context },
                createModelImageBlock(`data:${mimeType};base64,${imageData}`)
              ]
            })
          ],
          { signal: controller.signal }
        )
        console.log("[Design:Image] Stream opened, receiving tokens…")

        for await (const chunk of stream) {
          if (controller.signal.aborted) break
          send({ type: "model_activity", activity: createDesignModelActivity(chunk, sessionId) })
          const token = extractDesignPublicText(chunk.content)
          if (token) {
            fullText += token
            tokenCount++
            if (tokenCount === 1) console.log("[Design:Image] First token received ✓")
            if (tokenCount % 1000 === 0)
              console.log(`[Design:Image] ${tokenCount} tokens so far (${fullText.length} chars)`)
            send({ type: "token", token })
          }
        }

        console.log(
          `[Design:Image] Stream complete — ${tokenCount} tokens, ${fullText.length} chars total`
        )
        // Print full raw output so we can diagnose whether the image was seen
        console.log(`[Design:Image] ===== RAW MODEL OUTPUT START =====`)
        console.log(fullText.slice(0, 800))
        console.log(`[Design:Image] ===== RAW MODEL OUTPUT END =====`)

        const html = extractHtml(fullText)

        // Detect if the model responded with text instead of HTML.
        // Two failure modes:
        //   1. Not HTML at all — model said "I can't see the image" etc.
        //   2. HTML too short (< 2000 chars) — model generated a stub, not a real clone
        const looksLikeHtml =
          html.trimStart().startsWith("<!DOCTYPE") || html.trimStart().startsWith("<html")
        if (!looksLikeHtml) {
          console.error("[Design:Image] ❌ Model did not produce HTML — vision likely unsupported")
          send({
            type: "error",
            error: `当前模型（${usedConfig?.model}）不支持图片输入。\n\n请切换到支持 Vision 的模型，如：\n• gpt-4o\n• claude-3-5-sonnet-20241022\n• gemini-1.5-pro\n\n模型实际回复：\n${fullText.slice(0, 200)}`
          })
          return
        }

        if (html.length < 2000) {
          console.warn(
            `[Design:Image] ⚠️ HTML too short (${html.length} chars) — model likely did not process the image`
          )
          send({
            type: "error",
            error: `模型（${usedConfig?.model}）可能无法处理图片，生成的页面过于简单（${html.length} 字符）。\n\n请确认该模型支持 Vision 多模态输入，或切换到 gpt-4o / claude-3-5-sonnet 等模型。\n\n模型实际回复：\n${fullText.slice(0, 200)}`
          })
          return
        }

        console.log(`[Design:Image] HTML extracted — ${html.length} chars, sending done ✓`)
        send({ type: "done", html })
      } catch (err) {
        if (controller.signal.aborted) {
          console.log("[Design:Image] Cancelled by user")
          send({ type: "cancelled" })
        } else {
          const rejectedByProvider =
            err instanceof Error &&
            "status" in err &&
            err.status === 400 &&
            "code" in err &&
            err.code === MODEL_IMAGE_REQUEST_FAILED_CODE
          const label =
            usedConfig.name && usedConfig.name !== usedConfig.model
              ? `${usedConfig.name}（${usedConfig.model}）`
              : usedConfig.model
          const message = rejectedByProvider
            ? `所选模型「${label}」的接口拒绝了图片请求（HTTP 400）。可切换其他支持图片的模型后点「重试」，无需重新上传。`
            : err instanceof Error
              ? err.message
              : String(err)
          const stack = err instanceof Error ? err.stack : undefined
          console.error("[Design:Image] ❌ Error:", message)
          if (stack) console.error("[Design:Image] Stack:", stack)
          send({ type: "error", error: message })
        }
      } finally {
        if (activeSessions.get(sessionId) === controller) activeSessions.delete(sessionId)
        console.log("[Design:Image] Session cleaned up")
      }
    }
  )

  // design:store-html — renderer calls this after each generation so the main
  // process has the latest full HTML for the tab, used by multi-turn iteration.
  ipcMain.handle("design:store-html", (_event, tabId: string, html: string) => {
    if (tabId && html) {
      storeDesignHtml(tabId, html)
      console.log(`[Design] Stored HTML for tabId=${tabId} (${html.length} chars)`)
    }
    return { ok: true }
  })

  function validateArtifactWorkspace(
    event: IpcMainInvokeEvent,
    requested: string | undefined,
    guard?: DesignWorkspaceGuard
  ) {
    if (!guard) return requested
    requireDesignSubscriber(event, guard.sessionId)
    designPackageService.assertSessionAvailable(guard.sessionId)
    const workspace = workspaces.resolveSession(
      manager.get(guard.sessionId),
      guard.expectedWorkspaceRevision
    )
    if (requested && canonicalDesignDirectory(requested) !== workspace)
      throw new Error("设计工作目录已切换，请重试保存")
    return workspace
  }

  ipcMain.handle(
    "design:save-artifact",
    (event, { tabId, html, workspacePath, metadata, workspaceGuard }: DesignArtifactSaveParams) => {
      workspacePath = validateArtifactWorkspace(event, workspacePath, workspaceGuard)
      if (!tabId || !html) {
        return { success: false, error: "tabId and html are required" }
      }
      if (workspaceGuard && tabId !== `${workspaceGuard.sessionId}_design-main`)
        throw new Error("设计产物不属于当前会话")
      designPackageService.assertSessionAvailable(tabId.replace(/_design-main$/, ""))
      const result = saveDesignArtifact(tabId, html, workspacePath, {
        ...(metadata ?? {}),
        artifactId: metadata?.artifactId || tabId,
        preview: metadata?.preview ?? { thumbnailText: makeDesignThumbnailText(html) },
        variations: metadata?.variations ?? extractDesignVariationMetadata(html)
      })
      if (result.success && result.filePath) {
        storeDesignHtml(tabId, html)
        console.log(`[Design] Saved artifact for tabId=${tabId} -> ${result.filePath}`)
      }
      return result
    }
  )

  ipcMain.handle(
    "design:save-artifact-file",
    (
      event,
      { filePath, html, workspacePath, metadata, workspaceGuard }: DesignArtifactFileSaveParams
    ) => {
      workspacePath = validateArtifactWorkspace(event, workspacePath, workspaceGuard)
      if (!filePath || !html) {
        return { success: false, error: "filePath and html are required" }
      }
      if (workspaceGuard && workspacePath) {
        const artifactDirectory = path.join(
          workspacePath,
          DESIGN_ARTIFACTS_DIR,
          makeSafeDesignId(`${workspaceGuard.sessionId}_design-main`)
        )
        assertDesignPackagePath(artifactDirectory, path.resolve(filePath))
      }
      assertArtifactFileAvailable(filePath)
      const result = saveDesignArtifactFile(filePath, html, workspacePath, {
        ...(metadata ?? {}),
        preview: metadata?.preview ?? { thumbnailText: makeDesignThumbnailText(html) },
        variations: metadata?.variations ?? extractDesignVariationMetadata(html)
      })
      if (result.success && result.filePath) {
        storeDesignHtml(result.filePath, html)
        console.log(`[Design] Saved artifact file -> ${result.filePath}`)
      }
      return result
    }
  )

  ipcMain.handle(
    "design:read-artifact",
    (_event, { tabId, workspacePath }: DesignArtifactReadParams) =>
      readDesignArtifact(tabId, workspacePath)
  )

  ipcMain.handle(
    "design:read-artifact-file",
    (_event, { filePath, workspacePath }: DesignArtifactFileReadParams) =>
      readSavedDesignArtifactFile(filePath, workspacePath)
  )

  ipcMain.handle(
    "design:get-artifact-package-info",
    (_event, { filePath, workspacePath, sessionId }: DesignArtifactPackageParams) => {
      let resolvedSession: DesignSessionSnapshot | null = null
      if (sessionId) {
        try {
          resolvedSession = manager.get(sessionId)
        } catch {
          resolvedSession = null
        }
      }
      if (!resolvedSession && filePath) {
        const meta = manager
          .list()
          .find((item) => sameResolvedFilePath(item.artifactPath ?? undefined, filePath))
        if (meta) resolvedSession = manager.get(meta.id)
      }
      return getDesignArtifactPackageInfo(
        filePath ?? resolvedSession?.state.artifactPath ?? undefined,
        workspacePath ?? resolvedSession?.workspacePath ?? undefined,
        resolvedSession?.id ?? sessionId,
        resolvedSession?.state.artifactPackage
      )
    }
  )

  ipcMain.handle(
    "design:export-artifact-package",
    async (
      event,
      { filePath, workspacePath, sessionId, suggestedName, saveDialog }: DesignArtifactPackageParams
    ) => {
      manager.syncArtifacts()
      let sessionSnapshot: DesignSessionSnapshot | null = null
      if (sessionId) {
        try {
          sessionSnapshot = manager.get(sessionId)
        } catch {
          sessionSnapshot = null
        }
      }
      if (!sessionSnapshot && filePath) {
        const meta = manager
          .list()
          .find((item) => sameResolvedFilePath(item.artifactPath ?? undefined, filePath))
        if (meta) sessionSnapshot = manager.get(meta.id)
      }
      if (filePath) assertArtifactFileAvailable(filePath)
      if (sessionSnapshot) designPackageService.assertSessionAvailable(sessionSnapshot.id)
      const resolvedFilePath = filePath ?? sessionSnapshot?.state.artifactPath ?? undefined
      const tweaks = sessionSnapshot
        ? sessionSnapshot.state.tweaks
        : resolvedFilePath
          ? readDesignArtifactMetadata(resolvedFilePath)?.tweaks
          : undefined
      return exportDesignArtifactPackage({
        filePath: resolvedFilePath,
        workspacePath: workspacePath ?? sessionSnapshot?.workspacePath ?? undefined,
        sessionId: sessionSnapshot?.id ?? sessionId,
        artifactPackage: sessionSnapshot?.state.artifactPackage,
        tweaks,
        htmlOverride: sessionSnapshot?.state.html || undefined,
        suggestedName,
        saveDialog,
        sender: event.sender
      })
    }
  )

  ipcMain.handle(
    "design:list-systems",
    async (): Promise<DesignSystemInfo[]> => listDesignSystems()
  )
  registerDesignSystemLibraryHandlers(personalDesignSystemLibrary, getDesignSystemById, getModel)
  registerDesignMarketHandlers({
    localStore: marketLocalStore,
    systemLibrary: personalDesignSystemLibrary,
    readLocalSystem: getDesignSystemById,
    templatePackages,
    templatePreview,
    onLocalAssetsChanged: () => {
      marketLocalStore().registerAllTemplatesInPackages(templatePackages)
      marketTemplatesRegistered = true
    }
  })

  ipcMain.handle("design:list-templates", async (): Promise<DesignTemplateInfo[]> => {
    const settled = await Promise.allSettled(
      listDesignTemplates(templatePackages).map((item) =>
        prepareBuiltinTemplatePreview(item, templatePackages, templatePreview)
      )
    )
    const ready: DesignTemplateInfo[] = []
    for (const result of settled) {
      if (result.status === "fulfilled") ready.push(result.value)
      else console.warn("[Design] Failed to prepare template preview", result.reason)
    }
    return ready
  })

  // ─────────────────────────────────────────────────────────
  // design:agent-generate — routes through the full Agent Runtime so Design
  // naturally inherits Skills, MCP tools, Hooks, Approvals and context
  // summarization. Uses tabId as the LangGraph thread ID for native multi-turn.
  // ─────────────────────────────────────────────────────────
  registerDesignExecutor(
    "design:agent-generate",
    async (
      event,
      {
        sessionId,
        prompt,
        modelId,
        tabId,
        imageData,
        mimeType,
        attachmentImageIds,
        currentHtml,
        skill,
        workspacePath: requestedWorkspacePath,
        artifactId,
        artifactPath: requestedArtifactPath,
        artifactPackage: requestedArtifactPackage,
        sourceArtifactPath,
        designSessionId,
        designSystemId,
        templatePackage,
        singleVariant,
        resumeFromDraft,
        resumeOnly,
        groupPackage,
        executionPlan
      }: {
        sessionId: string
        prompt: string
        modelId?: string
        tabId: string
        imageData?: string
        mimeType?: string
        attachmentImageIds?: string[]
        currentHtml?: string
        skill?: DesignSkillReference | null
        workspacePath?: string
        artifactId?: string
        artifactPath?: string
        artifactPackage?: DesignArtifactPackageRef | null
        sourceArtifactPath?: string
        designSessionId?: string
        designSystemId?: string
        templatePackage?: DesignTemplateReference
        singleVariant?: boolean
        resumeFromDraft?: boolean
        resumeOnly?: boolean
        groupPackage?: { enabled?: boolean; requestedBy?: "skill" | "explicit" | "auto" }
        executionPlan?: DesignExecutionPlan
      }
    ) => {
      const assetRun = event.sender ? undefined : managedDesignAssetRuns.get(sessionId)
      const formatAssetContext = () =>
        assetRun?.assets.length
          ? `\n\n[Host pageAssets metadata]\n${JSON.stringify(assetRun.assets.map((asset) => ({ ...asset, aspectRatio: asset.width / asset.height })))}\nUse exact relativeSrc values and never request or inline image contents.`
          : ""
      const channel = `design:stream:${sessionId}`
      const win = event.sender ? BrowserWindow.fromWebContents(event.sender) : null
      const send = (data: object) => {
        const sink = managedDesignSinks.get(sessionId)
        if (sink) {
          sink(data as DesignRunEvent)
          return
        }
        if (win && !win.isDestroyed()) event.sender?.send(channel, data)
      }

      const resolvedAttachmentImages = attachmentImageIds?.length && designSessionId
        ? await resolveDesignAttachmentImages(
            attachmentSessionId(sessionId, designSessionId) ?? designSessionId,
            undefined,
            attachmentImageIds
          )
        : []
      // imageDataList is populated by the main process after attachment IDs are authorized.
      // Renderer-provided bytes are never used as ordinary attachment input.
      const referenceImages = [
        ...(imageData && mimeType ? [{ base64: imageData, mimeType }] : []),
        ...resolvedAttachmentImages
      ]
      let resolvedConfig: NonNullable<ReturnType<typeof getDesignModelConfig>>
      try {
        resolvedConfig = validateDesignRunModel({ modelId, imageData, mimeType, imageDataList: referenceImages })
      } catch (err) {
        send({ type: "error", error: err instanceof Error ? err.message : String(err) })
        return
      }

      // Cancel any existing agent session for this sessionId
      const existingCtrl = activeDesignAgents.get(sessionId)
      if (existingCtrl) existingCtrl.abort()

      const controller = new AbortController()
      activeDesignAgents.set(sessionId, controller)

      const abortAgentSession = () => {
        if (!controller.signal.aborted) {
          controller.abort()
        }
        if (designSessionId) designGateService.invalidateSession(designSessionId)
      }

      let workspacePath: string
      let routeForRun: ReturnType<typeof sessionStore.getSessionRoute> = null
      let groupRoutesForRun: ReturnType<typeof sessionStore.listGroupRoutes> = []
      try {
        const snapshot =
          executionSnapshots.get(sessionId) ??
          (designSessionId ? manager.get(designSessionId) : null)
        if (!snapshot || (event.sender && !subscribers.get(event.sender.id)?.has(snapshot.id)))
          throw new Error("此窗口未打开设计会话")
        workspacePath = workspaces.resolveSession(snapshot)
        const routeLookup = sessionStore as DesignSessionStore & {
          getSessionRoute?: (sessionId: string) => ReturnType<DesignSessionStore["getSessionRoute"]>
          listGroupRoutes?: (groupId: string) => ReturnType<DesignSessionStore["listGroupRoutes"]>
        }
        routeForRun = routeLookup.getSessionRoute?.(snapshot.id) ?? null
        groupRoutesForRun = routeForRun ? routeLookup.listGroupRoutes?.(routeForRun.groupId) ?? [] : []
        if (
          requestedWorkspacePath &&
          canonicalDesignDirectory(requestedWorkspacePath) !== workspacePath
        )
          throw new Error("设计工作目录已切换，请重试")
      } catch (error) {
        send({ type: "error", error: error instanceof Error ? error.message : String(error) })
        activeDesignAgents.delete(sessionId)
        return
      }
      try {
        if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) {
          send({ type: "error", error: `Design workspace is not available: ${workspacePath}` })
          activeDesignAgents.delete(sessionId)
          return
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        send({
          type: "error",
          error: `Design workspace is not accessible: ${workspacePath}\n${message}`
        })
        activeDesignAgents.delete(sessionId)
        return
      }

      // Each design session gets its own LangGraph thread so imported/new designs
      // keep isolated model context while still preserving follow-up edits.
      // Checkpoint paths only allow [a-zA-Z0-9_-], so keep this in sync with renderer approval listeners.
      const threadId = makeDesignAgentThreadId(designSessionId, tabId)

      let draftPublisher: DesignDraftPublisher | undefined
      let privateStage: PrivateGroupStage | undefined
      let durableDesignSessionId: string | undefined
      let resolvedExecutionPlan: DesignExecutionPlan | undefined
      let selectedSkillRoot: string | undefined
      let selectedSkillValidation: ReturnType<typeof validateDesignSkillFile> | undefined
      let selectedSkillHints: ReturnType<typeof inferDesignSkillExecutionHints> | undefined
      let markSkillUsed = (): void => undefined
      try {
        send({ type: "start" })

        const persistedSkill = executionSnapshots.get(sessionId)?.state.selectedSkill
        const selectedSkill = resolveHostDesignSkillReference(
          skill === undefined ? persistedSkill : skill
        )
        selectedSkillValidation = selectedSkill ? validateDesignSkillFile(selectedSkill.path) : undefined
        selectedSkillHints = selectedSkillValidation?.resolvedPath
          ? inferDesignSkillExecutionHints(selectedSkillValidation.resolvedPath)
          : undefined
        const requestedGuide = detectGuideDesignRequest(prompt)
        const resolvedArtifactMode = selectedSkill
          ? selectedSkill.capabilities?.artifactMode ?? executionPlan?.artifactMode ?? "auto"
          : (groupPackage?.enabled || requestedGuide ? "group-package" : "single-file")
        const isGroupPackageSkill = selectedSkill?.capabilities?.artifactMode === "group-package"
        const isRequestedGroupPackage = Boolean(groupPackage?.enabled)
        const shouldStageAutomatically =
          isRequestedGroupPackage ||
          isGroupPackageSkill ||
          requestedGuide ||
          (selectedSkill?.source !== "template" &&
            selectedSkill?.capabilities?.artifactMode === "auto" &&
            selectedSkillHints?.requiresStaging === true)
        durableDesignSessionId = executionSnapshots.get(sessionId)?.id ?? designSessionId
        resolvedExecutionPlan = {
          ...(executionPlan ?? {
            artifactMode: resolvedArtifactMode,
            stageMinusOneOwner: isGroupPackageSkill ? "host" : "none",
            stageTwoOwner: isGroupPackageSkill ? "host" : "skill"
          }),
          ...(executionPlan?.localAssetRoots || selectedSkillHints?.localAssetRoots
            ? { localAssetRoots: executionPlan?.localAssetRoots ?? selectedSkillHints?.localAssetRoots }
            : {})
        }
        if (shouldStageAutomatically) {
          if (!durableDesignSessionId) throw new Error("设计会话无效，无法启动分组包技能")
          const stageMinusOne = sessionStore.getGateCheckpoint?.(durableDesignSessionId, "stage-minus-one")
          if (isGroupPackageSkill && (!stageMinusOne || stageMinusOne.status !== "answered")) {
            send({ type: "error", error: "请先完成 Stage -1 输出模式选择，再开始分组包生成。" })
            return
          }
          if (stageMinusOne?.status === "answered") {
            const stageMinusOneMode = readStageMinusOneOutputMode(stageMinusOne)
            resolvedExecutionPlan = {
              ...resolvedExecutionPlan,
              stageMinusOneAnswered: true,
              stageMinusOneMode,
              questionLedger: [
                ...(resolvedExecutionPlan.questionLedger ?? []),
                {
                  questionId: "stage-minus-one",
                  scope: "artifact-mode",
                  answers: stageMinusOne.answer && typeof stageMinusOne.answer === "object"
                    ? stageMinusOne.answer as Record<string, unknown>
                    : undefined,
                  source: "host-gate",
                  createdAt: stageMinusOne.updatedAt
                }
              ]
            }
          }
          privateStage = await createPrivateStage(os.tmpdir(), sessionId, durableDesignSessionId)
          privateStagePreviews.set(durableDesignSessionId, { stage: privateStage, runId: sessionId })
        }
        let skillContext = ""
        if (selectedSkill) {
          const skillEventId = `selected-skill:${selectedSkill.name}:${Date.now()}`
          let skillWasUsed = false
          markSkillUsed = () => {
            if (skillWasUsed) return
            skillWasUsed = true
            send({
              type: "execution",
              event: {
                kind: "used_skill",
                id: `${skillEventId}:used`,
                toolCallId: skillEventId,
                name: selectedSkill.name,
                status: "success",
                skillState: "used",
                timestamp: Date.now()
              } satisfies DesignExecutionEvent
            })
          }
          send({
            type: "execution",
            event: {
              kind: "used_skill",
              id: skillEventId,
              toolCallId: skillEventId,
              name: selectedSkill.name,
              status: "running",
              skillState: "selected",
              timestamp: Date.now()
            } satisfies DesignExecutionEvent
          })

          const result = selectedSkillValidation ?? validateDesignSkillFile(selectedSkill.path)
          if (result.resolvedPath) {
            selectedSkillRoot = path.dirname(result.resolvedPath)
            send({
              type: "execution",
              event: {
                kind: "used_skill",
                id: `${skillEventId}:validated`,
                toolCallId: skillEventId,
                name: selectedSkill.name,
                status: "running",
                skillState: "validated",
                timestamp: Date.now()
              } satisfies DesignExecutionEvent
            })
            skillContext = buildSelectedDesignSkillContext(selectedSkill.name, result.resolvedPath)
            if (privateStage) {
              skillContext += `\n\n[Host staging contract]\n本次技能运行由宿主按分组包流程处理。${buildGroupPackageArtifactInstruction(privateStage, resolvedExecutionPlan)}`
            } else if (selectedSkill) {
              skillContext += "\n\n[Host interactive-question contract]\n如果技能需要澄清、选择或用户决定，优先调用 request_user_input。AskUserQuestion 是兼容别名，两者都由宿主映射到同一个用户输入机制。等待用户真实回答后再生成或写入 HTML。不要只在文本中提出阻塞式问题，也不要等待宿主硬编码门控。"
            }
            if (resolvedExecutionPlan) skillContext += `\n\n[Host design execution plan]\n${JSON.stringify(resolvedExecutionPlan)}`
            send({
              type: "execution",
              event: {
                kind: "used_skill",
                id: `${skillEventId}:loaded`,
                toolCallId: skillEventId,
                name: selectedSkill.name,
                status: "running",
                skillState: "loaded",
                timestamp: Date.now()
              } satisfies DesignExecutionEvent
            })
            console.log("[Design:Skill] Selected skill loaded by the host:", {
              name: selectedSkill.name,
              path: result.resolvedPath,
              sizeBytes: result.sizeBytes ?? 0
            })
          } else {
            send({
              type: "execution",
              event: {
                kind: "used_skill",
                id: `${skillEventId}:result`,
                toolCallId: skillEventId,
                name: selectedSkill.name,
                status: "error",
                skillState: "error",
                isError: true,
                content: result.error,
                timestamp: Date.now()
              } satisfies DesignExecutionEvent
            })
            send({
              type: "error",
              error: result.error ?? `Failed to load selected skill: ${selectedSkill.name}`
            })
            return
          }
        }

        const liveStateAtStart = managedDesignStateReaders.get(sessionId)?.()
        const resolvedPackageRef =
          requestedArtifactPackage ?? liveStateAtStart?.artifactPackage ?? undefined
        const resolvedExistingArtifactPath =
          requestedArtifactPath ?? sourceArtifactPath ?? liveStateAtStart?.artifactPath ?? undefined
        const resolvedArtifactId = artifactId || tabId
        const htmlStoreKey = resolvedArtifactId
        const preparedArtifact = tabId
          ? prepareDesignArtifact(
              resolvedArtifactId,
              workspacePath,
              resolvedPackageRef,
              resolvedExistingArtifactPath
            )
          : null
        if (preparedArtifact?.error || !preparedArtifact?.filePath || !preparedArtifact.layout) {
          send({
            type: "error",
            error: preparedArtifact?.error ?? "Failed to prepare design artifact file"
          })
          return
        }
        const outputLayout = preparedArtifact.layout
        const existingOutputArtifact = readDesignArtifact(resolvedArtifactId, workspacePath)
        const sourceArtifact = readDesignArtifactFile(sourceArtifactPath, workspacePath)
        const currentHtmlSource =
          typeof currentHtml === "string" && currentHtml.trim() ? currentHtml : ""
        const outputArtifactPath = preparedArtifact.filePath
        const draftArtifactPath = makeDesignArtifactDraftPath(
          outputArtifactPath,
          outputLayout.draftDir
        )
        const generationStartedAtMs = Date.now()
        const sourcePathIsOutput = sameResolvedFilePath(sourceArtifact.filePath, outputArtifactPath)
        let sourceFilePathForPrompt: string | undefined

        if (resumeFromDraft) {
          prepareDesignDraftResume(workspacePath, draftArtifactPath, currentHtmlSource)
          sourceFilePathForPrompt = draftArtifactPath
        } else if (currentHtmlSource) {
          const snapshot = writeDesignArtifactSourceSnapshot(
            outputArtifactPath,
            currentHtmlSource,
            outputLayout.draftDir
          )
          if (!snapshot.success || !snapshot.filePath) {
            send({
              type: "error",
              error: snapshot.error ?? "Failed to snapshot current design HTML"
            })
            return
          }
          sourceFilePathForPrompt = snapshot.filePath
        } else if (sourceArtifact.success && sourceArtifact.filePath && !sourcePathIsOutput) {
          sourceFilePathForPrompt = sourceArtifact.filePath
        } else if (sourceArtifact.success && sourcePathIsOutput && sourceArtifact.html?.trim()) {
          const snapshot = writeDesignArtifactSourceSnapshot(
            outputArtifactPath,
            sourceArtifact.html,
            outputLayout.draftDir
          )
          if (!snapshot.success || !snapshot.filePath) {
            send({
              type: "error",
              error: snapshot.error ?? "Failed to snapshot source design artifact"
            })
            return
          }
          sourceFilePathForPrompt = snapshot.filePath
        } else if (
          sourceArtifactPath &&
          existingOutputArtifact.success &&
          existingOutputArtifact.html?.trim()
        ) {
          const snapshot = writeDesignArtifactSourceSnapshot(
            outputArtifactPath,
            existingOutputArtifact.html,
            outputLayout.draftDir
          )
          if (!snapshot.success || !snapshot.filePath) {
            send({
              type: "error",
              error: snapshot.error ?? "Failed to snapshot existing design artifact"
            })
            return
          }
          sourceFilePathForPrompt = snapshot.filePath
        }

        const hasExistingArtifactHtml =
          Boolean(currentHtmlSource) ||
          Boolean(sourceFilePathForPrompt) ||
          Boolean(sourceArtifact.success && sourceArtifact.html?.trim() && !sourcePathIsOutput) ||
          Boolean(
            existingOutputArtifact.success &&
            existingOutputArtifact.html?.trim() &&
            sourceArtifactPath
          )

        const makeStreamConfig = (runtimeThreadId: string) => ({
          configurable: { thread_id: runtimeThreadId },
          signal: controller.signal,
          streamMode: ["messages", "values"] as ("messages" | "values")[],
          recursionLimit: getAgentGraphRecursionLimit()
        })

        const shouldUseStoredHtmlFallback =
          !hasExistingArtifactHtml &&
          (prompt.includes("CURRENT DESIGN HTML") ||
            prompt.includes("User follow-up instruction:") ||
            prompt.includes("用户通过 Comment 模式"))
        const storedHtml = shouldUseStoredHtmlFallback
          ? getStoredDesignHtml(htmlStoreKey)
          : undefined
        const htmlForIteration =
          !hasExistingArtifactHtml && typeof currentHtml === "string" && currentHtml.trim()
            ? currentHtml
            : storedHtml
        // Only the current canvas/source artifact defines the editing baseline.
        // Reference-page attachments remain prompt context, even when they contain complete HTML.
        const isNewDesign = !hasExistingArtifactHtml && !htmlForIteration
        const isExistingDesignEdit = !isNewDesign && !resumeFromDraft
        const allowsStagedCompanionEdit = Boolean(privateStage && isExistingDesignEdit)
        const iterationSourceHtml =
          currentHtmlSource ||
          sourceArtifact.html ||
          htmlForIteration ||
          existingOutputArtifact.html ||
          ""
        if (isExistingDesignEdit)
          prepareDesignDraftResume(workspacePath, draftArtifactPath, iterationSourceHtml)
        if (privateStage && isExistingDesignEdit && iterationSourceHtml.trim()) {
          const stagedEntry = path.join(privateStage.routesRoot, "index.html")
          if (!fs.existsSync(stagedEntry)) {
            fs.mkdirSync(path.dirname(stagedEntry), { recursive: true })
            fs.writeFileSync(stagedEntry, iterationSourceHtml, "utf8")
          }
        }
        if (isNewDesign && !resumeFromDraft && selectedSkill) {
          const builtin = listDesignTemplates(templatePackages).find(
            (item) => item.path === selectedSkill.path
          )
          if (builtin)
            validateTemplateSelection(
              { mode: "select", builtinPath: builtin.path },
              listDesignSystems().find((item) => item.id === designSystemId),
              templatePackages,
              [builtin]
            )
          if (builtin?.package) templatePackage = builtin.package
        }
        if (isNewDesign && !resumeFromDraft && templatePackage)
          validateTemplateSelection(
            { mode: "upload", package: templatePackage },
            listDesignSystems().find((item) => item.id === designSystemId),
            templatePackages,
            []
          )
        const templateContext =
          templatePackage && !resumeFromDraft && !assetRun
            ? buildTemplatePackageContext(
                templatePackages.materialize(templatePackage, path.dirname(outputArtifactPath)),
                !isNewDesign
              )
            : ""
        const enforceSingleVariant = !!singleVariant || !!designSystemId
        const packageAssetList =
          outputLayout.isPackage && !assetRun
            ? listPackageFilesRelative(outputLayout.packageRoot, 200)
            : []
        const packageAssetPrompt =
          outputLayout.isPackage && !assetRun
            ? `\n\n## Imported design package assets\nPackage root: ${outputLayout.packageRoot}\nEntry path (relative to package root): ${outputLayout.entryRelativePath}\nAvailable package files:\n${packageAssetList.map((file) => `- ${file}`).join("\n")}\n\nKeep all existing relative local asset links (images, fonts, CSS, JS, JSON) unchanged or referencing existing files in this package; do NOT convert local assets into Base64 data URIs or alter relative paths to local assets. Write only the updated entry HTML to the instructed draft path.`
            : ""
        const artifactInstruction = privateStage
          ? buildGroupPackageArtifactInstruction(privateStage, resolvedExecutionPlan)
          : resumeFromDraft
            ? buildDesignDraftResumeArtifactInstruction(draftArtifactPath)
            : isExistingDesignEdit
              ? buildDesignIterationArtifactInstruction(draftArtifactPath)
              : buildDesignCreationArtifactInstruction(draftArtifactPath)
        const designSystemContext = buildSelectedDesignSystemContext(designSystemId)
        const promptWithDesignSystem = designSystemContext
          ? `${prompt}${designSystemContext}`
          : prompt
        const promptWithSkill = skillContext
          ? `${promptWithDesignSystem}${skillContext}`
          : promptWithDesignSystem
        const promptWithArtifact = `${promptWithSkill}${artifactInstruction}${templateContext}`
        if (htmlForIteration) storeDesignHtml(htmlStoreKey, htmlForIteration)

        let candidateDraftPath = privateStage
          ? path.join(privateStage.routesRoot, "index.html")
          : draftArtifactPath
        let wroteCandidateDraft = false
        let recordedFirstWrite = false
        let recordedFirstModelChunk = false
        let recordedRuntimeReady = false
        draftPublisher = new DesignDraftPublisher({
          runId: sessionId,
          workspacePath: privateStage?.root ?? workspacePath,
          draftPath: candidateDraftPath,
          signal: controller.signal,
          expectedSections: resumeFromDraft
            ? inspectDesignDocument(currentHtmlSource).sections
            : undefined,
          publish: (preview) => {
            if (!assetRun && !designVariantPolicyIssue(preview.html, enforceSingleVariant))
              send({ type: "preview", preview })
          }
        })
        if (resumeFromDraft) {
          draftPublisher.notify(candidateDraftPath)
          await draftPublisher.flush()
        }
        const isFinalizableCandidate = (candidate: string) =>
          isCompleteHtmlDocument(candidate) &&
          isFinalizableDesignDraft(candidate, draftPublisher?.expectedSections)
        const shouldResetInitialCheckpoint = !hasExistingArtifactHtml && !htmlForIteration

        const repairProgressByThread = new Map<
          string,
          ReturnType<typeof createDesignRepairProgress>
        >()
        const htmlMeter = createDesignContextMeter(sessionId, "html", resolvedConfig.ref)
        const recordDesignQuestion = (receipt: {
          requestId: string
          answers: Record<string, unknown>
          questionIds: string[]
          toolName: string
        }): void => {
          if (!resolvedExecutionPlan) return
          const questionId = `request_user_input:${receipt.requestId}`
          if (resolvedExecutionPlan.questionLedger?.some((item) => item.questionId === questionId)) return
          const entry: DesignQuestionReceipt = {
            questionId,
            scope: "skill",
            requestId: receipt.requestId,
            answers: receipt.answers,
            source: "request_user_input",
            createdAt: Date.now()
          }
          resolvedExecutionPlan = {
            ...resolvedExecutionPlan,
            questionLedger: [...(resolvedExecutionPlan.questionLedger ?? []), entry]
          }
        }
        const createDesignAgentRuntimeForThread = (
          runtimeThreadId: string,
          validationRepair = false
        ) => {
          const agentWorkspacePath = privateStage?.root ?? workspacePath
          let repairProgress = repairProgressByThread.get(runtimeThreadId)
          if (validationRepair && !repairProgress) {
            repairProgress = createDesignRepairProgress(candidateDraftPath, agentWorkspacePath)
            repairProgressByThread.set(runtimeThreadId, repairProgress)
          }
          const referenceImageMiddleware = createDesignReferenceImageMiddleware(
            !validationRepair && referenceImages.length
              ? referenceImages.map(image => ({ url: `data:${image.mimeType};base64,${image.base64}` }))
              : undefined
          )
          const designSnapshot = executionSnapshots.get(sessionId)
          if (designSnapshot) {
            const subject = { id: designSnapshot.id, runId: sessionId }
            runtimeDesignRuns.set(runtimeThreadId, subject)
            registerDesignApprovalOwner(runtimeThreadId, subject)
          }
          return createDesignRuntime({
            threadId: runtimeThreadId,
            memoryEnabled: designSnapshot ? isDesignMemoryEnabled(designSnapshot) : undefined,
            outputStyle: designSnapshot?.settings?.outputStyle,
            systemPromptPreviewId: designSnapshot ? previewId(designSnapshot.id) : undefined,
            taskCommitSubject: designSnapshot
              ? { kind: "design", id: designSnapshot.id }
              : undefined,
            workspacePath: agentWorkspacePath,
            modelId: resolvedConfig.ref ?? normalizeDesignModelId(modelId) ?? undefined,
            baseSystemPrompt:
              isExistingDesignEdit && !validationRepair
                ? buildDesignIterationBasePrompt(agentWorkspacePath)
                : buildDesignCreationBasePrompt(agentWorkspacePath),
            mainFilesystemToolDescriptions: DESIGN_FILE_TOOL_DESCRIPTIONS,
            mainMiddleware: repairProgress
              ? [htmlMeter.middleware, repairProgress.middleware, referenceImageMiddleware]
              : [htmlMeter.middleware, referenceImageMiddleware],
            extraSystemPrompt:
              (validationRepair
                ? DESIGN_VALIDATION_REPAIR_SYSTEM_PROMPT
                : resumeFromDraft
                  ? DESIGN_DRAFT_RESUME_SYSTEM_PROMPT
                  : isExistingDesignEdit
                    ? DESIGN_ITERATION_SYSTEM_PROMPT
                    : DESIGN_CREATION_SYSTEM_PROMPT +
                      (templatePackage ? DESIGN_FRAMEWORK_EDITING_PROMPT : "")) +
              (enforceSingleVariant ? "\n\n" + SINGLE_DESIGN_VARIANT_PROMPT : "") +
              (templatePackage
                ? `\n\n## Selected template package\nUse the selected local template's framework, component library and theme. Its dependencies have already been copied by the host. Keep relative local script/style references instead of inlining vendor bundles or switching to remote CDNs. ${privateStage ? "For a staged package, apply the template to every declared page under its assigned route and preserve page-to-page relative links." : "Produce exactly one complete HTML page."} Preserve React/Vue and JSX/Babel where present. These template rules override generic inline-only and variation instructions.\n`
                : "") +
              packageAssetPrompt +
              (privateStage && isExistingDesignEdit
                ? "\n\n## Staged companion-page edit\nThe current screen remains the editing baseline. If the execution plan requests an operation guide or another declared companion page, create it independently under the matching staging directory without inserting guide panels or walkthrough text into the screen. Use the host staging contract and role markers.\n"
                : "") +
              (isExistingDesignEdit && designSnapshot ? groupRouteContext(designSnapshot) : "") +
              formatAssetContext(),
            additionalTools: privateStage && selectedSkillRoot
              ? createDesignSkillSupportTools({
                  skillRoot: selectedSkillRoot,
                  stageRoot: privateStage.root,
                  abortSignal: controller.signal
                })
              : undefined,
            allowedToolNames: assetRun ? ["read_file", "edit_file"] : undefined,
            disableSubagents:
              Boolean(assetRun) ||
              validationRepair ||
              !!resumeFromDraft ||
              isExistingDesignEdit ||
              (isNewDesign && !selectedSkill),
            allowedSkillNames:
              assetRun || validationRepair || resumeFromDraft
                ? []
                : isNewDesign
                  ? selectedSkill
                    ? [selectedSkill.name]
                    : []
                  : undefined,
            disableMcpTools:
              Boolean(assetRun) ||
              validationRepair ||
              !!resumeFromDraft ||
              (isNewDesign && !selectedSkill && !/https?:\/\//i.test(prompt)),
            blockedToolNames:
              validationRepair || resumeFromDraft
                ? ["execute", "task_output", "code_exec", "write_todos", "write_file", "ls", "glob"]
                : isExistingDesignEdit && !allowsStagedCompanionEdit
                  ? ["execute", "task_output", "code_exec", "write_file"]
                  : isExistingDesignEdit
                    ? ["execute", "task_output", "code_exec"]
                  : selectedSkill
                    ? ["execute", "task_output", "code_exec", "write_todos"]
                  : isNewDesign && !selectedSkill
                    ? ["execute", "task_output", "code_exec", "write_todos"]
                    : [],
            abortSignal: controller.signal,
            enableRequestUserInput: Boolean(selectedSkill),
            enableBotQuestionOptions: Boolean(selectedSkill),
            allowDeferredUserInputRenderer: true,
            requestUserInputConfig: {
              allowAutoResolution: false,
              autoResolutionType: "user_message"
            },
            designUserInputBinding: designSnapshot
              ? {
                  sessionId: designSnapshot.id,
                  runId: sessionId,
                  windowId: currentGateOwnerWindowId(designSnapshot.id, event.sender?.id ?? 0)
                }
              : undefined,
            onDesignQuestionResolved: recordDesignQuestion,
            retryHooks: buildDesignModelRetryHooks(send, (obs) => htmlMeter.http(obs)),
            validateFileRead: assetRun
              ? (canonicalPath) => {
                  if (
                    isManagedPageAssetPath(canonicalPath) ||
                    !sameResolvedFilePath(
                      canonicalPath,
                      path.join(
                        fs.realpathSync(path.dirname(candidateDraftPath)),
                        path.basename(candidateDraftPath)
                      )
                    )
                  ) {
                    return "此设计运行只可读取当前 HTML 草稿。页面图片使用宿主提供的相对路径。"
                  }
                  return undefined
                }
              : undefined,
            validateFileWrite: (filePath, content) => {
              if (privateStage) {
                const stageRoot = path.resolve(privateStage.root)
                const resolved = path.resolve(filePath)
                if (resolved !== stageRoot && !resolved.startsWith(stageRoot + path.sep))
                  return `分组包写入必须位于私有 staging 根目录 ${privateStage.root}`
                if (isExistingDesignEdit) {
                  const relative = path.relative(stageRoot, resolved).split(path.sep).join("/")
                  if (!(relative === "" || ["routes/", "guide/", "insight/", "deliverables/"].some((prefix) => relative.startsWith(prefix))))
                    return "已有页面伴生编辑只能写入 screen、guide、insight 或 deliverables staging 目录"
                }
                try {
                  const realRoot = fs.realpathSync(stageRoot)
                  let existingParent = path.dirname(resolved)
                  while (!fs.existsSync(existingParent) && existingParent !== stageRoot)
                    existingParent = path.dirname(existingParent)
                  const parentReal = fs.realpathSync(existingParent)
                  if (parentReal !== realRoot && !parentReal.startsWith(realRoot + path.sep))
                    return "分组包写入路径存在符号链接越界"
                  if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink())
                    return "分组包不允许通过符号链接写入"
                } catch {
                  return "分组包写入路径无法安全校验"
                }
                return undefined
              }
              if (assetRun && !sameResolvedFilePath(filePath, candidateDraftPath))
                return `请仅修改当前页面草稿 ${candidateDraftPath}`
              if (isExistingDesignEdit && !sameResolvedFilePath(filePath, candidateDraftPath))
                return `请仅修改当前页面草稿 ${candidateDraftPath}`
              if (resumeFromDraft) {
                if (!sameResolvedFilePath(filePath, candidateDraftPath))
                  return `接续阶段请仅修改当前草稿 ${candidateDraftPath}`
                try {
                  return validateDesignDraftResumeEdit(
                    fs.readFileSync(candidateDraftPath, "utf8"),
                    content
                  )
                } catch {
                  return "当前草稿无法读取，已停止修改；不要重新创建页面。"
                }
              }
              return isNewDesign &&
                !recordedFirstWrite &&
                sameResolvedFilePath(filePath, candidateDraftPath)
                ? validateFirstDesignWrite(content)
                : undefined
            },
            onFileMutation: (filePath) => {
              const mutationPath = path.resolve(
                privateStage?.root ?? workspacePath,
                filePath
              )
              const stageMutation = privateStage &&
                (mutationPath === path.resolve(privateStage.root) || mutationPath.startsWith(path.resolve(privateStage.root) + path.sep))
              if ((privateStage && stageMutation) || sameResolvedFilePath(mutationPath, candidateDraftPath)) {
                markSkillUsed()
                wroteCandidateDraft = true
                repairProgress?.noteWrite()
                if (!recordedFirstWrite) {
                  recordedFirstWrite = true
                  let firstWriteBytes: number | undefined
                  try {
                    firstWriteBytes = fs.statSync(candidateDraftPath).size
                  } catch {
                    /* Preview reports any later read failure. */
                  }
                  send({ type: "metrics", metrics: { firstWriteAt: Date.now(), firstWriteBytes } })
                }
                draftPublisher?.notify(filePath)
              }
            }
          })
        }

        const skillUsageDetector = new SkillUsageDetector()
        const skillToolCallIds = new Map<string, string>()
        const pendingSkillReadPathsByToolCallId = new Map<string, string>()
        const pendingSkillResultsByToolCallId = new Map<string, boolean>()
        const emittedSkillStartToolCallIds = new Set<string>()
        const emittedSkillResultToolCallIds = new Set<string>()
        const emittedToolCallIds = new Set<string>()
        const emittedToolResultIds = new Set<string>()
        const emittedAssistantTextIds = new Set<string>()
        const accumulatedToolCallChunks = new Map<string, AccumulatedDesignToolCall>()

        const getSkillNameForReadPath = (rawPath: string): string => {
          return skillUsageDetector.getSkillNameForReadFilePath(rawPath)
        }

        const emitSkillStart = (toolCallId: string, skillName: string) => {
          if (emittedSkillStartToolCallIds.has(toolCallId)) return
          emittedSkillStartToolCallIds.add(toolCallId)
          skillToolCallIds.set(toolCallId, skillName)
          send({
            type: "execution",
            event: {
              kind: "used_skill",
              id: toolCallId,
              toolCallId,
              name: skillName,
              status: "running",
              timestamp: Date.now()
            } satisfies DesignExecutionEvent
          })
        }

        const emitSkillResult = (toolCallId: string, isError: boolean) => {
          if (emittedSkillResultToolCallIds.has(toolCallId)) return
          const skillName = skillToolCallIds.get(toolCallId)
          if (!skillName) return
          emittedSkillResultToolCallIds.add(toolCallId)
          send({
            type: "execution",
            event: {
              kind: "used_skill",
              id: `${toolCallId}:skill-result`,
              toolCallId,
              name: skillName,
              status: isError ? "error" : "success",
              isError,
              timestamp: Date.now()
            } satisfies DesignExecutionEvent
          })
        }

        const flushPendingSkillReads = () => {
          for (const [toolCallId, readPath] of pendingSkillReadPathsByToolCallId.entries()) {
            const skillName = getSkillNameForReadPath(readPath)
            if (!skillName) continue

            pendingSkillReadPathsByToolCallId.delete(toolCallId)
            emitSkillStart(toolCallId, skillName)

            const pendingResult = pendingSkillResultsByToolCallId.get(toolCallId)
            if (pendingResult !== undefined) {
              pendingSkillResultsByToolCallId.delete(toolCallId)
              emitSkillResult(toolCallId, pendingResult)
            }
          }
        }

        const rememberSkillMetadata = (skills: Array<{ name?: string; path?: string }>) => {
          skillUsageDetector.onSkillsMetadata(skills)
          flushPendingSkillReads()
        }

        const maybeEmitSkillStart = (toolCall: {
          id?: string
          name?: string
          args?: Record<string, unknown>
        }) => {
          if (toolCall.name !== "read_file" || !toolCall.id) return
          const readPath = getReadFilePath(toolCall.args)
          if (!readPath) return

          const skillName = getSkillNameForReadPath(readPath)
          if (!skillName) {
            pendingSkillReadPathsByToolCallId.set(toolCall.id, readPath)
            return
          }

          emitSkillStart(toolCall.id, skillName)
        }

        const maybeEmitSkillResult = (toolCallId: string, isError: boolean) => {
          if (!skillToolCallIds.has(toolCallId)) {
            if (pendingSkillReadPathsByToolCallId.has(toolCallId)) {
              pendingSkillResultsByToolCallId.set(toolCallId, isError)
              flushPendingSkillReads()
            }
            return
          }
          emitSkillResult(toolCallId, isError)
        }

        const emitAssistantText = (id: string, content: string) => {
          if (!content.trim() || emittedAssistantTextIds.has(id)) return
          markSkillUsed()
          emittedAssistantTextIds.add(id)
          send({
            type: "execution",
            event: {
              kind: "assistant_text",
              id,
              content,
              status: "running",
              timestamp: Date.now()
            } satisfies DesignExecutionEvent
          })
        }

        const createInitialDesignStream = async (
          runtimeThreadId: string,
          runtimeAgent: Awaited<ReturnType<typeof createDesignAgentRuntimeForThread>>,
          humanMessage: HumanMessage,
          validationRepair = false
        ): Promise<AsyncIterable<unknown>> => {
          let initialStreamRetriesLeft = 2
          let currentAgent = runtimeAgent
          const runtimeStreamConfig = makeStreamConfig(runtimeThreadId)
          // eslint-disable-next-line no-constant-condition
          while (true) {
            try {
              return await currentAgent.stream({ messages: [humanMessage] }, runtimeStreamConfig)
            } catch (initialStreamErr) {
              if (controller.signal.aborted) throw initialStreamErr
              if (!isResumableStreamFailure(initialStreamErr) || initialStreamRetriesLeft <= 0) {
                throw initialStreamErr
              }
              initialStreamRetriesLeft--
              const errMsg =
                initialStreamErr instanceof Error
                  ? initialStreamErr.message
                  : String(initialStreamErr)
              console.warn(
                `[Design:Agent] Initial stream error "${errMsg}", retrying initial stream (${initialStreamRetriesLeft} retries left)`
              )
              await sleepDesignRetryDelay(500, controller.signal)
              currentAgent = await createDesignAgentRuntimeForThread(
                runtimeThreadId,
                validationRepair
              )
            }
          }
        }

        const runDesignAgentOnce = async (
          messageText: string,
          runtimeThreadId: string,
          validationRepair = false
        ): Promise<{ html?: string; fullText: string }> => {
          let runtimeAgent = await createDesignAgentRuntimeForThread(
            runtimeThreadId,
            validationRepair
          )
          if (!recordedRuntimeReady) {
            recordedRuntimeReady = true
            send({ type: "metrics", metrics: { runtimeReadyAt: Date.now() } })
          }
          const humanMessage = new HumanMessage(messageText)
          let stream = await createInitialDesignStream(
            runtimeThreadId,
            runtimeAgent,
            humanMessage,
            validationRepair
          )
          const runtimeStreamConfig = makeStreamConfig(runtimeThreadId)
          let midStreamRetriesLeft = 2
          let streamedText = ""
          let finalMessageText = ""
          let liveMessageScope = `${runtimeThreadId}:${Date.now()}`
          let completedDraftHtml: string | undefined
          const readCompletedDraft = async (): Promise<string | undefined> => {
            if (!wroteCandidateDraft) return undefined
            await draftPublisher?.flush()
            const candidate = readFreshDesignArtifactDraftFile(
              candidateDraftPath,
              workspacePath,
              generationStartedAtMs,
              wroteCandidateDraft,
              true
            )
            return candidate.success && candidate.html && isFinalizableCandidate(candidate.html)
              ? candidate.html
              : undefined
          }

          // Mid-stream retry loop mirrors chat module (ipc/agent.ts). Retryable
          // stream interruptions rebuild the runtime and resume from checkpoint.
          // eslint-disable-next-line no-constant-condition
          while (true) {
            try {
              for await (const rawChunk of designStreamWithArtifactRecovery(stream, {
                signal: controller.signal,
                readCompletedArtifact: readCompletedDraft,
                completed: (html) => {
                  completedDraftHtml = html
                }
              })) {
                if (controller.signal.aborted) break

                const [mode, data] = rawChunk as [string, unknown]

                // Serialize to get stable class path (same as forwardStreamChunk in agent.ts)
                const serialized = serializeStreamData(data)
                if (mode === "values") {
                  const state = serialized as {
                    skillsMetadata?: Array<{ name?: string; path?: string }>
                    messages?: Array<Record<string, unknown>>
                  }
                  if (Array.isArray(state.skillsMetadata)) {
                    rememberSkillMetadata(state.skillsMetadata)
                  }
                  if (Array.isArray(state.messages)) {
                    let startIndex = 0
                    for (let index = state.messages.length - 1; index >= 0; index--) {
                      const msg = state.messages[index]
                      if (getSerializedClassName(msg).includes("Human")) {
                        startIndex = index + 1
                        break
                      }
                    }

                    for (const msg of state.messages.slice(startIndex)) {
                      const kwargs = (msg.kwargs ?? {}) as Record<string, unknown>
                      const className = getSerializedClassName(msg)
                      if (className.includes("AI")) {
                        const emitToolCall = (toolCall: NormalizedDesignToolCall) => {
                          if (!toolCall.id) return
                          markSkillUsed()
                          emittedToolCallIds.add(toolCall.id)
                          maybeEmitSkillStart(toolCall)
                          const placeholderPath = isPlaceholderDesignFileToolCall(toolCall)
                          send({
                            type: "execution",
                            event: {
                              kind: "tool_call",
                              id: toolCall.id,
                              toolCallId: toolCall.id,
                              name: normalizeDesignToolName(toolCall.name),
                              args: toolCall.args,
                              status: placeholderPath ? "error" : "running",
                              isError: placeholderPath,
                              content: placeholderPath
                                ? "文件工具调用使用了占位符路径，请改用指令里的绝对路径。"
                                : undefined,
                              timestamp: Date.now()
                            } satisfies DesignExecutionEvent
                          })
                        }

                        const assistantText = extractDesignPublicText(kwargs.content ?? msg.content)
                        const activity = createDesignModelActivity(
                          msg,
                          `${runtimeThreadId}:${String(kwargs.id || msg.id || "values")}`,
                          "snapshot",
                          true
                        )
                        if (activity.reasoning) send({ type: "model_activity", activity })
                        if (assistantText && !className.includes("Chunk")) {
                          emitAssistantText(
                            `assistant:${String(kwargs.id || msg.id || Date.now())}`,
                            assistantText
                          )
                        }
                        const scope = String(kwargs.id || msg.id || "values")
                        for (const toolCall of normalizeToolCallChunks(
                          kwargs.tool_call_chunks,
                          accumulatedToolCallChunks,
                          scope
                        )) {
                          emitToolCall(toolCall)
                        }
                        for (const toolCall of normalizeToolCalls(kwargs.tool_calls)) {
                          emitToolCall(toolCall)
                        }
                        for (const toolCall of normalizeToolCalls(
                          getAdditionalKwargsToolCalls(kwargs)
                        )) {
                          emitToolCall(toolCall)
                        }
                      }
                      if (className.includes("Tool")) {
                        const toolCallId =
                          typeof kwargs.tool_call_id === "string" ? kwargs.tool_call_id : ""
                        const resultKey = `${toolCallId || "tool"}:${String(kwargs.id || "")}`
                        if (!toolCallId || emittedToolResultIds.has(resultKey)) continue
                        emittedToolResultIds.add(resultKey)
                        const isError = isToolMessageError(kwargs)
                        send({
                          type: "execution",
                          event: {
                            kind: "tool_result",
                            id: resultKey,
                            toolCallId,
                            name: normalizeDesignToolName(
                              typeof kwargs.name === "string" ? kwargs.name : undefined
                            ),
                            content: extractTextContent(kwargs.content ?? msg.content),
                            isError,
                            status: isError ? "error" : "success",
                            timestamp: Date.now()
                          } satisfies DesignExecutionEvent
                        })
                        maybeEmitSkillResult(toolCallId, isError)
                      }
                    }
                  }
                  continue
                }

                if (mode !== "messages") continue

                const [msgChunk, metadata] = serialized as unknown[] as [
                  Record<string, unknown>,
                  Record<string, unknown> | undefined
                ]
                if (!msgChunk) continue

                const kwargs = (msgChunk.kwargs ?? {}) as Record<string, unknown>
                const className = getSerializedClassName(msgChunk)

                if (className.includes("AI")) {
                  if (typeof kwargs.id === "string" && kwargs.id)
                    liveMessageScope = `${runtimeThreadId}:${kwargs.id}`
                  const completed = !className.includes("Chunk")
                  send({
                    type: "model_activity",
                    activity: createDesignModelActivity(
                      msgChunk,
                      liveMessageScope,
                      completed
                        ? "snapshot"
                        : (readStreamMessageWireMode(
                            metadata?.[STREAM_MESSAGE_REASONING_MODE_KEY]
                          ) ?? "delta"),
                      completed
                    )
                  })
                  if (!recordedFirstModelChunk) {
                    recordedFirstModelChunk = true
                    send({ type: "metrics", metrics: { firstModelChunkAt: Date.now() } })
                  }
                  const emitToolCall = (toolCall: NormalizedDesignToolCall) => {
                    if (!toolCall.id) return
                    markSkillUsed()
                    emittedToolCallIds.add(toolCall.id)
                    maybeEmitSkillStart(toolCall)
                    const placeholderPath = isPlaceholderDesignFileToolCall(toolCall)
                    send({
                      type: "execution",
                      event: {
                        kind: "tool_call",
                        id: toolCall.id,
                        toolCallId: toolCall.id,
                        name: normalizeDesignToolName(toolCall.name),
                        args: toolCall.args,
                        status: placeholderPath ? "error" : "running",
                        isError: placeholderPath,
                        content: placeholderPath
                          ? "文件工具调用使用了占位符路径，请改用指令里的绝对路径。"
                          : undefined,
                        timestamp: Date.now()
                      } satisfies DesignExecutionEvent
                    })
                  }

                  const scope = String(kwargs.id || "messages")
                  for (const toolCall of normalizeToolCallChunks(
                    kwargs.tool_call_chunks,
                    accumulatedToolCallChunks,
                    scope
                  )) {
                    emitToolCall(toolCall)
                  }
                  for (const toolCall of normalizeToolCalls(kwargs.tool_calls)) {
                    emitToolCall(toolCall)
                  }
                  for (const toolCall of normalizeToolCalls(getAdditionalKwargsToolCalls(kwargs))) {
                    emitToolCall(toolCall)
                  }
                }

                if (className.includes("Tool")) {
                  liveMessageScope = `${runtimeThreadId}:${Date.now()}`
                  const toolCallId =
                    typeof kwargs.tool_call_id === "string" ? kwargs.tool_call_id : ""
                  const resultKey = `${toolCallId || "tool"}:${String(kwargs.id || "")}`
                  if (toolCallId && !emittedToolResultIds.has(resultKey)) {
                    emittedToolResultIds.add(resultKey)
                    const isError = isToolMessageError(kwargs)
                    send({
                      type: "execution",
                      event: {
                        kind: "tool_result",
                        id: resultKey,
                        toolCallId,
                        name: normalizeDesignToolName(
                          typeof kwargs.name === "string" ? kwargs.name : undefined
                        ),
                        content: extractTextContent(kwargs.content ?? msgChunk.content),
                        isError,
                        status: isError ? "error" : "success",
                        timestamp: Date.now()
                      } satisfies DesignExecutionEvent
                    })
                    maybeEmitSkillResult(toolCallId, isError)
                  }
                  continue
                }

                // Only process AI messages (AIMessageChunk during streaming, AIMessage at end)
                if (!className.includes("AI")) continue

                // Extract text content, which can be a plain string or content blocks.
                const token = extractDesignPublicText(kwargs.content)
                if (!token) continue

                if (className.includes("Chunk")) {
                  streamedText += token
                  markSkillUsed()
                  send({ type: "token", token })
                } else {
                  finalMessageText = token
                }
              }
              break
            } catch (midStreamErr) {
              if (controller.signal.aborted) throw midStreamErr
              if (!isResumableStreamFailure(midStreamErr) || midStreamRetriesLeft <= 0) {
                throw midStreamErr
              }
              midStreamRetriesLeft--
              const errMsg =
                midStreamErr instanceof Error ? midStreamErr.message : String(midStreamErr)
              console.warn(
                `[Design:Agent] Mid-stream error "${errMsg}", resuming from checkpoint (${midStreamRetriesLeft} retries left)`
              )
              await sleepDesignRetryDelay(500, controller.signal)
              runtimeAgent = await createDesignAgentRuntimeForThread(
                runtimeThreadId,
                validationRepair
              )
              stream = await runtimeAgent.stream(null, runtimeStreamConfig)
            }
          }

          if (controller.signal.aborted) {
            throw createDesignAbortError()
          }

          // Prefer the complete AIMessage captured from LangGraph values. During
          // mid-stream resume, streamedText may contain partial tokens from a
          // failed attempt plus tokens from the resumed attempt.
          await draftPublisher?.flush()
          const fullText = finalMessageText || streamedText
          const html = extractHtml(fullText)
          return {
            html:
              completedDraftHtml ??
              (!isExistingDesignEdit && html && isFinalizableCandidate(html) ? html : undefined),
            fullText
          }
        }

        if (shouldResetInitialCheckpoint) {
          await closeCheckpointer(threadId)
          deleteThreadCheckpoint(threadId)
        }

        let html: string | undefined
        const requiresFreshEditArtifact =
          !(resumeFromDraft && resumeOnly) &&
          (isExistingDesignEdit || Boolean(currentHtmlSource.trim() || sourceFilePathForPrompt))
        const sendValidationEvent = (
          status: DesignExecutionStatus,
          content: string,
          isError = status === "error"
        ) => {
          send({
            type: "execution",
            event: {
              kind: "validation",
              id: `artifact-validation:${Date.now()}`,
              name: "artifact-validation",
              content,
              status,
              isError,
              timestamp: Date.now()
            } satisfies DesignExecutionEvent
          })
        }
        const sendValidatedArtifact = async (
          artifactHtml: string,
          showFailureResult: boolean
        ): Promise<
          | { ok: true }
          | {
              ok: false
              repairable: boolean
              message: string
              repairReport?: (target: string) => string
            }
        > => {
          const isGroupPackageSkill = selectedSkill?.capabilities?.artifactMode === "group-package"
          const isRequestedGroupPackage = Boolean(groupPackage?.enabled)
          const hostOwnsStageMinusOne =
            resolvedExecutionPlan?.stageMinusOneOwner === "host" ||
            isGroupPackageSkill
          const hostOwnsStageTwo =
            resolvedExecutionPlan?.stageTwoOwner === "host" ||
            resolvedArtifactMode === "group-package" ||
            isRequestedGroupPackage
          if (hostOwnsStageMinusOne || hostOwnsStageTwo) {
            const stageMinusOne = sessionStore.getGateCheckpoint(durableDesignSessionId ?? sessionId, "stage-minus-one")
            if (hostOwnsStageMinusOne && (!stageMinusOne || stageMinusOne.status !== "answered")) {
              const message = "请先完成 Stage -1 输出模式选择，宿主不会在门控前保存设计产物。"
              if (showFailureResult) sendValidationEvent("error", message, true)
              return { ok: false, repairable: false, message }
            }
            const stageTwo = sessionStore.getGateCheckpoint(durableDesignSessionId ?? sessionId, "stage-two")
            if (hostOwnsStageTwo && stageTwo && stageTwo.status !== "answered") {
              const message = "请先完成 Stage 2 页面选择，宿主不会在门控前提交页面。"
              if (showFailureResult) sendValidationEvent("error", message, true)
              return { ok: false, repairable: false, message }
            }
          }
          const policyIssue = designVariantPolicyIssue(artifactHtml, enforceSingleVariant)
          if (policyIssue) {
            sendValidationEvent(showFailureResult ? "error" : "running", policyIssue)
            return { ok: false, repairable: true, message: policyIssue }
          }
          if (routeForRun && groupRoutesForRun.length > 1) {
            const routeCheck = validateRelativeLinksForHtml(routeForRun.routePath, artifactHtml, groupRoutesForRun)
            if (!routeCheck.valid) {
              const message = `跨页面链接校验未通过：${routeCheck.errors.join("；")}`
              if (showFailureResult) sendValidationEvent("error", message, true)
              else sendValidationEvent("running", message)
              return { ok: false, repairable: true, message }
            }
          }
          if (
            requiresFreshEditArtifact &&
            isSameDesignHtml(
              artifactHtml,
              isExistingDesignEdit ? iterationSourceHtml : currentHtmlSource
            )
          ) {
            const message =
              "本次编辑没有产生有效 HTML 变更，请根据用户的批注或绘制标记修改当前设计后重新写入完整 artifact。"
            if (showFailureResult) sendValidationEvent("error", message, true)
            else sendValidationEvent("running", "本次编辑未产生页面变更，正在自动修复...")
            return { ok: false, repairable: true, message }
          }

          let pageImages: DesignImageCheck[] | undefined
          if (assetRun) {
            try {
              const { validateDesignPageAssetReferences } = await import(
                "../services/design/page-asset-references"
              )
              pageImages = validateDesignPageAssetReferences(iterationSourceHtml, artifactHtml, assetRun.assets, true)
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              sendValidationEvent(showFailureResult ? "error" : "running", message)
              return { ok: false, repairable: true, message }
            }
          }
          await draftPublisher?.flush()
          draftPublisher?.validating()
          const liveState = managedDesignStateReaders.get(sessionId)?.()
          const tweaks = reconcileTweaks(
            readTweakDeclaration(artifactHtml),
            liveState?.draftPreview?.tweaks ?? liveState?.tweaks,
            true
          )
          const sourceHtmlForReport = artifactHtml
          artifactHtml = installDesignEditDataRuntime(materializeTweaks(artifactHtml, tweaks))
          const validationStartedAt = Date.now()
          send({ type: "metrics", metrics: { validationStartedAt } })
          const validationDraftPath = makeDesignArtifactDraftPath(
            outputArtifactPath,
            outputLayout.draftDir
          )
          const validationHtml = injectDesignBrowserValidationProbe(artifactHtml)
          const draftSave = saveDesignArtifactFile(
            validationDraftPath,
            validationHtml,
            workspacePath
          )
          if (!draftSave.success || !draftSave.filePath) {
            sendValidationEvent(
              "error",
              `浏览器运行校验前写入临时文件失败：${draftSave.error ?? "未知错误"}`,
              true
            )
            return {
              ok: false,
              repairable: false,
              message: `浏览器运行校验前写入临时文件失败：${draftSave.error ?? "未知错误"}`
            }
          }

          sendValidationEvent("running", "浏览器校验中...")
          let browserValidation: DesignBrowserValidationResult
          if (outputLayout.isPackage || assetRun) {
            const validationTicket = designAssetRegistry.issue({
              ownerId: 0,
              sessionId: `${resolvedArtifactId}:validate:${sessionId}`,
              kind: "validation",
              packageRoot: outputLayout.packageRoot,
              entryPath: outputLayout.entryRelativePath,
              revision: 0,
              getEntryHtml: () => validationHtml,
              allowedFiles: outputLayout.isPackage
                ? undefined
                : collectDesignEntryDependencies(
                    outputLayout.packageRoot,
                    outputLayout.entryRelativePath,
                    validationHtml
                  )
            })
            try {
              browserValidation = await validateDesignArtifactInHiddenBrowser(
                draftSave.filePath,
                controller.signal,
                {
                  onRetry: () =>
                    sendValidationEvent(
                      "running",
                      "浏览器加载或环境检查失败，正在用新窗口复查一次..."
                    ),
                  originalSource: sourceHtmlForReport,
                  fullChecks: true,
                  loadUrl: validationTicket.url,
                  sourceHtml: validationHtml,
                  pageImages
                }
              )
            } finally {
              designAssetRegistry.revoke(validationTicket.token)
            }
          } else {
            browserValidation = await validateDesignArtifactInHiddenBrowser(
              draftSave.filePath,
              controller.signal,
              {
                onRetry: () =>
                  sendValidationEvent(
                    "running",
                    "浏览器加载或环境检查失败，正在用新窗口复查一次..."
                  ),
                originalSource: sourceHtmlForReport,
                fullChecks: true
              }
            )
          }
          send({ type: "metrics", metrics: { validationFinishedAt: Date.now() } })
          const reportSource = {
            html: sourceHtmlForReport,
            filePath: candidateDraftPath,
            validationHtml,
            validationPath: draftSave.filePath
          }
          const browserValidationMessage = formatDesignBrowserValidation(
            browserValidation,
            reportSource
          )
          if (!browserValidation.ok) {
            const repairable = isDesignValidationRepairable(browserValidation)
            if (showFailureResult || !repairable)
              sendValidationEvent("error", browserValidationMessage, true)
            else
              sendValidationEvent(
                "running",
                `浏览器校验未通过，已将以下问题交给模型修复：\n${browserValidationMessage}`
              )
            return {
              ok: false,
              repairable,
              message: browserValidationMessage,
              repairReport: (target) =>
                formatDesignBrowserValidation(browserValidation, {
                  ...reportSource,
                  repairTargetPath: target
                })
            }
          }

          sendValidationEvent("success", browserValidationMessage, false)
          if (controller.signal.aborted) throw createDesignAbortError()
          if (assetRun) {
            const revision = assetRun.revision + 1
            send({
              type: "done",
              html: artifactHtml,
              tweaks,
              artifactPath: outputArtifactPath,
              patchResult: {
                patch: {
                  id: crypto.randomUUID(),
                  revision,
                  mode: "reload",
                  targetIds: [],
                  summary: "设计已更新"
                },
                baseSourceHash: sourceHash(assetRun.html),
                baseTweakRevision: assetRun.tweakRevision,
                tweakReads: {},
                tweakUpdates: {},
                assetBackedPreview: true,
                fullEdit: true
              }
            } satisfies DesignRunEvent)
            return { ok: true }
          }
          const saved = saveDesignArtifact(
            resolvedArtifactId,
            artifactHtml,
            workspacePath,
            {
              artifactId: resolvedArtifactId,
              prompt,
              modelId: modelId ?? null,
              skillName: selectedSkill?.name ?? null,
              skillPath: selectedSkill?.path ?? null,
              designSystemId: designSystemId ?? null,
              designSystemName: designSystemId
                ? (getDesignSystemById(designSystemId).info?.name ?? null)
                : null,
              designSystemCategory: designSystemId
                ? (getDesignSystemById(designSystemId).info?.category ?? null)
                : null,
              preview: { thumbnailText: makeDesignThumbnailText(artifactHtml) },
              variations: extractDesignVariationMetadata(artifactHtml),
              templatePackage,
              artifactPackage: outputLayout.packageRef ?? undefined,
              tweaks
            },
            outputLayout
          )
          if (!saved.success || !saved.filePath) {
            const message = `设计校验通过，但正式保存失败：${saved.error ?? "未知错误"}。已保留验证草稿。`
            sendValidationEvent("error", message, true)
            return { ok: false, repairable: false, message }
          }
          const metadata = saved.metadata
          storeDesignHtml(htmlStoreKey, artifactHtml)
          send({
            type: "done",
            html: artifactHtml,
            tweaks,
            ...(saved?.filePath ? { artifactPath: saved.filePath } : {}),
            ...(metadata ? { metadata } : {})
          })
          return { ok: true }
        }

        // A finished checkpoint may only have failed final validation/saving. Do not ask
        // the model to regenerate it merely to produce a "fresh" write for the host.
        if (resumeFromDraft && resumeOnly && isFinalizableCandidate(currentHtmlSource)) {
          html = currentHtmlSource
        } else {
          html = (await runDesignAgentOnce(promptWithArtifact, threadId)).html
        }

        if (privateStage && durableDesignSessionId) {
          pendingGroupPackages.set(durableDesignSessionId, {
            stage: privateStage,
            runId: sessionId,
            sessionId: durableDesignSessionId,
            ownerWindowId: currentGateOwnerWindowId(durableDesignSessionId, event.sender?.id ?? 0),
            modelId,
            designSystemId,
            skill: selectedSkill ?? undefined,
            requestedBy: groupPackage?.requestedBy ?? (isGroupPackageSkill ? "skill" : "auto"),
            executionPlan: resolvedExecutionPlan
          })
          try {
            const committed = await commitPendingGroupPackage(durableDesignSessionId)
            if (!committed) {
              send({
                type: "error",
                errorCode: "design-gate-pending",
                preserveGate: true,
                error: "候选页面已暂存，请完成 Stage 2 页面选择后再提交。"
              })
              return
            }
            const committedSession = manager.get(durableDesignSessionId)
            send({
              type: "done",
              html: committedSession.state.html,
              artifactPath: committedSession.state.artifactPath ?? undefined,
              metadata: committedSession.state.artifactMetadata ?? undefined
            })
            return
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            abortAgentSession()
            send({ type: "error", error: `分组包提交失败：${message}` })
            return
          }
        }

        if (!html || !isFinalizableCandidate(html)) {
          const draftArtifact = readFreshDesignArtifactDraftFile(
            candidateDraftPath,
            workspacePath,
            generationStartedAtMs,
            wroteCandidateDraft,
            requiresFreshEditArtifact
          )
          if (
            draftArtifact.success &&
            draftArtifact.html &&
            isFinalizableCandidate(draftArtifact.html)
          ) {
            html = draftArtifact.html
          }
        }

        let continuationAttempt = 0
        let stalledContinuationAttempts = 0
        while (
          (!html || !isFinalizableCandidate(html)) &&
          continuationAttempt < DESIGN_ARTIFACT_CONTINUATION_MAX_ATTEMPTS &&
          stalledContinuationAttempts < DESIGN_ARTIFACT_CONTINUATION_STALL_ATTEMPTS
        ) {
          continuationAttempt++
          const continuationArtifactPath = candidateDraftPath
          const beforeDraft = readFreshDesignArtifactDraftFile(
            candidateDraftPath,
            workspacePath,
            generationStartedAtMs,
            wroteCandidateDraft
          )
          const beforeInspection = beforeDraft.html
            ? inspectDesignDocument(beforeDraft.html, draftPublisher?.expectedSections)
            : undefined
          wroteCandidateDraft = false
          const continuationPrompt = buildDesignContinuationPrompt(
            continuationArtifactPath,
            beforeInspection,
            fs.existsSync(continuationArtifactPath),
            isExistingDesignEdit
          )
          sendValidationEvent("running", "继续生成 artifact...", false)
          const continuationResult = await runDesignAgentOnce(continuationPrompt, threadId)
          html = continuationResult.html
          if (!html || !isFinalizableCandidate(html) || wroteCandidateDraft) {
            const continuationDraftArtifact = readFreshDesignArtifactDraftFile(
              continuationArtifactPath,
              workspacePath,
              generationStartedAtMs,
              wroteCandidateDraft,
              requiresFreshEditArtifact
            )
            if (
              continuationDraftArtifact.success &&
              continuationDraftArtifact.html &&
              isFinalizableCandidate(continuationDraftArtifact.html)
            ) {
              html = continuationDraftArtifact.html
            }
          }
          const hasCompleteArtifact = Boolean(html && isFinalizableCandidate(html))
          const afterDraft = readFreshDesignArtifactDraftFile(
            candidateDraftPath,
            workspacePath,
            generationStartedAtMs,
            wroteCandidateDraft
          )
          const afterInspection = afterDraft.html
            ? inspectDesignDocument(afterDraft.html, draftPublisher?.expectedSections)
            : undefined
          const madeProgress =
            hasCompleteArtifact || hasDesignContinuationProgress(beforeInspection, afterInspection)
          stalledContinuationAttempts = madeProgress ? 0 : stalledContinuationAttempts + 1
        }

        for (
          let recoveryAttempt = 1;
          (!html || !isFinalizableCandidate(html)) &&
          recoveryAttempt <= DESIGN_ARTIFACT_WRITE_RECOVERY_ATTEMPTS &&
          !draftPublisher?.latest &&
          !resumeFromDraft;
          recoveryAttempt++
        ) {
          const recoverySource = isExistingDesignEdit
            ? readDesignArtifactFile(candidateDraftPath, workspacePath).html
            : undefined
          const recoveryArtifactPath = makeDesignArtifactDraftPath(outputArtifactPath)
          if (isExistingDesignEdit)
            prepareDesignDraftResume(
              workspacePath,
              recoveryArtifactPath,
              recoverySource && inspectDesignDocument(recoverySource).valid
                ? recoverySource
                : iterationSourceHtml
            )
          candidateDraftPath = recoveryArtifactPath
          draftPublisher?.setCandidate(candidateDraftPath)
          wroteCandidateDraft = false
          const recoveryThreadId = makeDesignAgentArtifactRecoveryThreadId(
            threadId,
            recoveryAttempt
          )
          await closeCheckpointer(recoveryThreadId)
          deleteThreadCheckpoint(recoveryThreadId)
          const recoveryInstruction = isExistingDesignEdit
            ? buildDesignIterationArtifactInstruction(recoveryArtifactPath)
            : buildDesignArtifactInstruction(recoveryArtifactPath, false, sourceFilePathForPrompt)
          const recoveryPrompt = isExistingDesignEdit
            ? `${promptWithSkill}\n\n[Artifact edit recovery]\n上一轮未完成页面修改。宿主已将当前页面保存在下方草稿中，请继续 edit_file 完成本轮需求，保留已有内容和修改，不要重新生成页面。\n${recoveryInstruction}`
            : `${promptWithSkill}\n\n---\n[Artifact write recovery]\n` +
              `上一轮结束时没有写出完整 HTML artifact。你可以继续按正常流程读取需要的技能/参考/上下文文件，` +
              `但本轮结束前必须写出完整、可独立运行的 HTML artifact。\n\n` +
              `严格要求：\n` +
              `1. 只能把最终 artifact 写到这个绝对路径：${recoveryArtifactPath}\n` +
              `2. 中间过程可以使用简短中文说明、read_file、write_file、edit_file；不要把中间过程当作最终结果。\n` +
              `3. 最终 artifact 文件内容必须从 <!DOCTYPE html> 开始，并以 </html> 结束。\n` +
              `4. 不要使用 TD_PATH、TBD_PATH、OUTPUT_PATH、FILE_PATH、<path> 或任何占位符路径。\n` +
              `5. read_file 的分页提示不是截断。若需要更多内容，按提示 offset 继续读取。\n` +
              `6. 如果没有明确的绝对 file_path，跳过该读取；绝不能调用 file_path 为空、undefined 或占位符的 read_file。\n` +
              `7. 不要只回复“我将继续/让我读取/现在生成”；本轮必须实际写入完整 artifact。\n\n` +
              recoveryInstruction
          const recoveryResult = await runDesignAgentOnce(recoveryPrompt, recoveryThreadId)
          html = recoveryResult.html
          if (!html || !isFinalizableCandidate(html) || wroteCandidateDraft) {
            const recoveryDraftArtifact = readFreshDesignArtifactDraftFile(
              recoveryArtifactPath,
              workspacePath,
              generationStartedAtMs,
              wroteCandidateDraft,
              requiresFreshEditArtifact
            )
            if (
              recoveryDraftArtifact.success &&
              recoveryDraftArtifact.html &&
              isFinalizableCandidate(recoveryDraftArtifact.html)
            ) {
              html = recoveryDraftArtifact.html
            }
          }
        }

        for (
          let repairAttempt = 0;
          repairAttempt <= DESIGN_BROWSER_AUTO_FIX_ATTEMPTS;
          repairAttempt++
        ) {
          if (html && isFinalizableCandidate(html)) {
            const isFinalValidationAttempt = repairAttempt >= DESIGN_BROWSER_AUTO_FIX_ATTEMPTS
            const validationOutcome = await sendValidatedArtifact(html, isFinalValidationAttempt)
            if (validationOutcome.ok) return
            if (
              !validationOutcome.repairable ||
              repairAttempt >= DESIGN_BROWSER_AUTO_FIX_ATTEMPTS
            ) {
              send({
                type: "error",
                error: validationOutcome.repairable
                  ? `修复后仍未通过校验，已停止自动修复。\n${validationOutcome.message}`
                  : validationOutcome.message
              })
              abortAgentSession()
              return
            }

            const repairThreadId = makeDesignAgentRepairThreadId(threadId, repairAttempt + 1)
            const repairArtifactPath = makeDesignArtifactDraftPath(outputArtifactPath)
            const repairSourceHtml = html
            const repairDraft = saveDesignArtifactFile(repairArtifactPath, html, workspacePath)
            if (!repairDraft.success) {
              send({
                type: "error",
                error: `准备修复草稿失败：${repairDraft.error ?? "未知错误"}\n${validationOutcome.message}`
              })
              return
            }
            candidateDraftPath = repairArtifactPath
            draftPublisher?.setCandidate(candidateDraftPath)
            wroteCandidateDraft = false
            await closeCheckpointer(repairThreadId)
            deleteThreadCheckpoint(repairThreadId)
            const repairPrompt = buildDesignValidationRepairPrompt(
              validationOutcome.repairReport?.(repairArtifactPath) ?? validationOutcome.message,
              repairArtifactPath
            )
            await runDesignAgentOnce(repairPrompt, repairThreadId, true)
            if (!wroteCandidateDraft) {
              send({
                type: "error",
                error: `模型未实际修改修复草稿，已停止自动修复并保留页面。\n${validationOutcome.message}`
              })
              abortAgentSession()
              return
            }
            // A model summary or HTML in chat cannot stand in for the repaired file.
            const repairDraftArtifact = readFreshDesignArtifactDraftFile(
              repairArtifactPath,
              workspacePath,
              generationStartedAtMs,
              wroteCandidateDraft,
              requiresFreshEditArtifact
            )
            if (
              !repairDraftArtifact.success ||
              !repairDraftArtifact.html ||
              !isFinalizableCandidate(repairDraftArtifact.html)
            ) {
              send({
                type: "error",
                error: "自动修复未写出完整且结构有效的 HTML，已停止并保留草稿。"
              })
              abortAgentSession()
              return
            }
            html = repairDraftArtifact.html
            if (isSameDesignHtml(html, repairSourceHtml)) {
              send({
                type: "error",
                error: `修复草稿没有有效内容变更，已停止自动修复并保留页面。\n${validationOutcome.message}`
              })
              abortAgentSession()
              return
            }
            continue
          }

          const unfinished = readFreshDesignArtifactDraftFile(
            candidateDraftPath,
            workspacePath,
            generationStartedAtMs,
            wroteCandidateDraft
          )
          const failureMessage = describeIncompleteDesignArtifact(
            unfinished.html || draftPublisher?.latest?.html || html,
            draftPublisher?.expectedSections
          )
          const artifact = tabId ? readDesignArtifact(resolvedArtifactId, workspacePath) : null
          if (artifact?.success && artifact.html && isFinalizableCandidate(artifact.html)) {
            storeDesignHtml(htmlStoreKey, artifact.html)
            send({
              type: "error",
              error: `已保留上一版设计。${failureMessage}`
            })
            return
          }
          send({
            type: "error",
            error: failureMessage
          })
          abortAgentSession()
          return
        }
      } catch (err) {
        // Persist the last successful mutation before abort disposes the publisher.
        // API failures can otherwise discard the preview still waiting on its throttle.
        if (!controller.signal.aborted) {
          try {
            await draftPublisher?.flush()
          } catch {
            /* Keep the original failure. */
          }
        }
        if (controller.signal.aborted) {
          send({ type: "cancelled" })
        } else {
          const msg = err instanceof Error ? err.message : String(err)
          console.error("[Design:Agent] Generation error:", msg)
          abortAgentSession()
          send({
            type: "error",
            error: isDesignGraphRecursionLimit(err)
              ? "设计生成达到当前执行步数上限，草稿已保留。页面尚未完成或结构检查未通过，请缩小本次范围后重试；也可在设置中调整 Agent 执行步数。"
              : msg
          })
        }
      } finally {
        draftPublisher?.dispose()
        if (privateStage && (!durableDesignSessionId || !pendingGroupPackages.has(durableDesignSessionId))) {
          if (durableDesignSessionId) privateStagePreviews.delete(durableDesignSessionId)
          await rollbackStage(privateStage).catch(() => undefined)
        }
        activeDesignAgents.delete(sessionId)
      }
    }
  )

  // design:cancel — abort an active session
  ipcMain.handle("design:cancel", (_event, sessionId: string) => {
    designGateService.invalidateSession(sessionId)
    const pending = pendingGroupPackages.get(sessionId)
    if (pending) {
      pendingGroupPackages.delete(sessionId)
      privateStagePreviews.delete(sessionId)
      void rollbackStage(pending.stage).catch(() => undefined)
    }
    // Cancel direct-model sessions
    const controller = activeSessions.get(sessionId)
    if (controller) {
      controller.abort()
      activeSessions.delete(sessionId)
    }
    // Cancel agent-runtime sessions
    const agentCtrl = activeDesignAgents.get(sessionId)
    if (agentCtrl) {
      agentCtrl.abort()
      activeDesignAgents.delete(sessionId)
    }
  })

  // design:save-variant — persist a single variation HTML to disk
  ipcMain.handle(
    "design:save-variant",
    (_event, variantId: string, html: string): { filePath: string } => {
      const dir = path.join(app.getPath("userData"), "design-variants")
      fs.mkdirSync(dir, { recursive: true })
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
      const filename = `variant-${variantId}-${ts}.html`
      const filePath = path.join(dir, filename)
      fs.writeFileSync(filePath, html, "utf-8")
      cleanupSavedVariants(dir)
      console.log(`[Design] Saved variant ${variantId} → ${filePath}`)
      return { filePath }
    }
  )
  return {
    capabilities,
    readRequirementDesignPage: requirementReader.read,
    capturePreviewPath(owner, id) {
      const pending = preparedPreviewPath(owner, id)
      if (pending || !subscribers.get(owner)?.has(id)) return pending
      assertDesignSessionNotDeleting(id)
      return manager.capturePreviewPath(id)
    },
    guardRequirementWorkspaceDeletion: (root) =>
      workspaces.beginRequirementDeletion(root, [
        ...sessionStore.listWorkspacePaths(),
        ...sessionStore.listWorkspaceRelocations().map((entry) => entry.oldWorkspace)
      ]),
    inspectRequirementDesignPage: requirementReader.inspect,
    shutdownCanvas: async () => {
      manager.interruptAll()
      await Promise.all([
        capabilities.close(),
        canvasController.shutdownDomImports(),
        canvasController.shutdownPixsoImports(),
        canvasController.shutdown(),
        ...manager
          .list()
          .filter((session) => session.kind === "canvas")
          .map((session) => manager.waitForCanvas(session.id))
      ])
    }
  }
}

// ─────────────────────────────────────────────────────────
// HTML extraction helper
// ─────────────────────────────────────────────────────────

function extractHtml(text: string): string {
  // 1. 过滤 <think>...</think> 内容（支持多段、换行）
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()

  // 2. 去掉 ```html ... ``` 代码块标记
  const fenced = cleaned.match(/```html\s*([\s\S]*?)```/)
  if (fenced) return fenced[1].trim()

  // 3. 如果直接以 HTML 声明开头，直接返回
  if (cleaned.startsWith("<!DOCTYPE") || cleaned.startsWith("<html")) return cleaned

  // Agent Runtime may emit a short preamble before the final HTML after tool use.
  const doctypeIndex = cleaned.search(/<!DOCTYPE/i)
  if (doctypeIndex >= 0) return cleaned.slice(doctypeIndex).trim()

  const htmlIndex = cleaned.search(/<html[\s>]/i)
  if (htmlIndex >= 0) return cleaned.slice(htmlIndex).trim()

  return cleaned
}

function isCompleteHtmlDocument(html: string): boolean {
  return (
    (html.includes("<!DOCTYPE") || /<html[\s>]/i.test(html)) && /<\/html>\s*$/i.test(html.trim())
  )
}
