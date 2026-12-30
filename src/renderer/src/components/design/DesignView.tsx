import {
  defaultSplitOptions,
  type CanvasBoardSelection
} from "../../../../shared/design-canvas-split"
import { DesignSplitPreview, type SplitPage } from "./DesignSplitPreview"
import { REQUIREMENT_DESIGN_CANVAS_PAGE_CHANNEL } from "../../../../shared/requirement-design-review"
import {
  DesignToRequirementDialog,
  type RequirementDesignSelection
} from "./DesignToRequirementDialog"
import { DesignSystemConstraintsDialog } from "./DesignSystemConstraintsDialog"
import { AgentGitCommitDialog } from "../chat/AgentGitCommitDialog"
import { useDesignApprovalPresentation } from "./use-design-approval-presentation"
import { DesignConversationSettings } from "./DesignConversationSettings"
import { useYoloMode } from "../chat/use-yolo-mode"
import {
  PIXSO_LIMITS,
  type CanvasPixsoImportStage
} from "../../../../shared/design-canvas-pixso-ipc"
import { DesignCanvasHost } from "./DesignCanvasHost"
import { DesignCodegenEntry } from "./codegen/DesignCodegenEntry"
import { blockDesignCanvas } from "@/lib/design-canvas-visibility"
import { defaultImportTitle } from "../../../../shared/design-title"
import { canvasComposerPrompt } from "../../../../shared/canvas-composer"
import {
  DESIGN_CONVERSION_HTML_MAX_BYTES,
  type CanvasImportStageSummary,
  type CanvasAttachment
} from "../../../../shared/design-canvas"
import {
  DESIGN_PAGE_ASSET_MAX_FILES,
  type DesignPageAssetRef
} from "../../../../shared/design-assets"
import { DesignPageAssetChips } from "./DesignPageAssetChips"
import { designPageAssetRequest } from "./session-client"
import { getDesignSlashMode } from "@/lib/design-slash-picker"
import { parseDesignGoalSlashCommand, type DesignGoalProjection } from "../../../../shared/design-goal"
import { DesignGoalPanel } from "./DesignGoalPanel"
import {
  prepareDesignPreview,
  commitPreparedDesignPreview,
  disposePreparedDesignPreviews,
  invalidatePreparedDesignPreview
} from "@/lib/design-preview-preparation"
import { ensureEditMode } from "../../../../shared/design-legacy-edit-mode"
import type { DesignImportResult } from "../../../../shared/design-url-import"
import {
  describeCanvasImport,
  formatBrowserPageConfirmationError,
  type BrowserImportTarget,
  type CanvasImportFeedback
} from "@/lib/browser-page-confirmation"
import { snapshotDesignConversionPreview } from "../../../../shared/design-conversion-preview"
import { isSingleDesignVariant } from "../../../../shared/design-variation-policy"
import { defaultSession, loadSessionById, makeTabState } from "./design-session-bootstrap"
import React, { useState, useRef, useCallback, useEffect, useLayoutEffect } from "react"
import { v4 as uuid } from "uuid"
import { ChevronDown, Folder, LayoutTemplate, Move, Redo2, Undo2, X } from "lucide-react"
import { DESIGN_PREVIEW_NAVIGATION_SCRIPT } from "@/lib/design-preview-navigation"
import { buildDesignVariationDocument } from "@/lib/design-variation-document"
import { getDesignPreviewViewportStyle } from "@/lib/design-preview-viewport"
import { designElementAtPoint, designRectInPage, previewDocuments } from "@/lib/design-frame-dom"
import {
  CAPTURE_FRAME_PREVIEW_ATTRIBUTE,
  frameNodeId,
  splitFrameNodeId
} from "../../../../shared/design-captured-frame"
import { useAppStore } from "@/lib/store"
import {
  loadActiveRequirementDesignEntry,
  repairLocalRequirementDesignRoots,
  updateRequirementDesignWorkspace
} from "@/lib/requirement-design-entry"
import { DesignDraftWorkspace, DesignDraftSettings } from "./DesignDraftWorkspace"
import { DesignGroupOverview, GroupTitle } from "./DesignGroupOverview"
import { CanvasInsertMenu, DesignWorkspaceHeader } from "./DesignWorkspaceHeader"
import type { DesignDirectory } from "./DesignSidebarItem"
import { canUseCanvasAttachments } from "./can-use-canvas-attachments"
import {
  beginDesignCreation,
  confirmLeavingDesignImport,
  finishDesignDraft,
  guardDesignNavigation,
  newDesignDraft,
  reassignDraft,
  registerDesignGuard,
  reportDesignError,
  resumeDraft,
  showDesignSession,
  useDesignWorkspaceController,
  type DesignEntryIntent,
  type DesignTarget,
  navigateDesignRoute
} from "./use-design-workspace-controller"
// 需求详情进入设计模式的适配逻辑集中在独立 Hook，避免侵入设计器主体流程。
import {
  useRequirementDesignEntry,
  type RequirementWorkspacePrompt
} from "./use-requirement-design-entry"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { usePersistentRequirementDesignEntry } from "./use-persistent-requirement-design-entry"
import { CodeModal } from "./CodeModal"
import { CustomModelDialog } from "../chat/CustomModelDialog"
import {
  CommentIcon,
  ContextPill,
  DesignApprovalBar,
  DesignOutputSelector,
  DesignStartActions,
  DrawIcon,
  EditIcon,
  EmptyState,
  ModelSelector,
  RightTabBtn,
  TweaksBtn
} from "./DesignControls"
import { useDesignCanvasCreateAction, type DesignCanvasCreateScope } from "./DesignCanvasCreateContext"
import { CommentDraftInput, CommentPin } from "./DesignComments"
import { DesignAnnotationHistory } from "./DesignAnnotationHistory"
import {
  DrawActionBar,
  DrawLayer,
  type ResolvedDraftDrawNote,
  type ResolvedDrawNote,
  type ResolvedDrawStroke
} from "./DesignDraw"
import { DesignAttachmentMenu } from "./DesignAttachmentMenu"
import {
  CanvasFigImportModal,
  CanvasPixsoImportModal,
  ExportDesignModal,
  ImportPackageEntryModal,
  type CanvasImportChoice,
  type LocalImportTarget
} from "./DesignModals"
import {
  insertImportedDom,
  useDesignBrowserImport,
  type CanvasDomInsertAttempt,
  type DesignBrowserImportOrigin,
  type DesignBrowserImportStrategies
} from "./use-design-browser-import"
import {
  DesignSystemLibraryDialog,
  type DesignSystemLibraryMode
} from "./DesignSystemLibraryDialog"
import { DesignMarketOverlay } from "./market/DesignMarketOverlay"
import { DesignDraftPreservedBanner, DesignWorkspaceLayout } from "./DesignWorkspaceLayout"
import { DesignTemplateDialog } from "./DesignTemplateDialog"
import { designSystemKey, isTemplateVisible } from "../../../../shared/design-template"
import type { DesignPageTemplate } from "./use-design-template-selection"
import { buildDesignCreationContext } from "./creation-context"
import { RequirementDesignContextBar } from "./RequirementDesignContextBar"
import { ElementPropsPanel } from "./ElementPropsPanel"
import { getDrawElementLabel, pickStrokeIdForNotePoint } from "./drawUtils"
import { PulsingDot } from "./common"
import { MessageBubble } from "./MessageBubble"
import { QuestionsPanel } from "./QuestionsPanel"
import { UserInputRequestDialog } from "../chat/UserInputRequestDialog"
import { S } from "./styles"
import { getDesignSessionClient } from "./session-client"
import {
  draftFigureBudget,
  fileJobId,
  readComposerPaste,
  useComposerFileJobs,
  ComposerFileJobs,
  type ComposerFileInput
} from "@/lib/composer-file-jobs"
import type { FileJobScope } from "../../../../shared/file-jobs"
import { DEFAULT_ATTACHMENT_BUDGET_POLICY } from "../../../../shared/attachment-budget-policy"
import { designAttachmentImageIds, hasInFlightDesignAttachmentRows, hasUnresolvedDesignAttachmentRows, hasVisualDesignAttachments, matchesDesignAttachmentIdentity, stripDesignVisualAttachments } from "@/lib/design-composer-attachments"
import { resolveDesignGroupRoute } from "../../../../shared/design-group-route"
import { createStageMinusOneGate } from "../../../../shared/design-question-gates"
import type { DesignGateCheckpoint } from "../../../../shared/design-gates"
import {
  DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR,
  findDesignCatalogModel,
  normalizeDesignModelId
} from "../../../../shared/design-model-selection"
import {
  DESIGN_LAST_MODEL_KEY,
  DESIGN_MAX_ATTACHMENTS_DISPLAY,
  emptySelection,
  getLastModelId,
  hasDraftContent,
  useDesignDraft
} from "./use-design-draft"
import {
  designVectorConstraint,
  firstDesignRunKind,
  normalizeDesignSkillReference,
  shouldUseReadOnlyAnswer,
  type DesignRunRequest,
  type DesignRequirementWorkspace,
  type DesignOutputMode,
  type DesignSessionSeed,
  type DesignSessionSnapshot
} from "../../../../shared/managed-design-session"
import { classifyDesignConversationIntent } from "../../../../shared/design-conversation-intent"
import type { CanvasPlanningProfile } from "../../../../shared/design-canvas-plan"
import type {
  DesignAssetPreviewTicket,
  DesignPackageBatchDestination,
  DesignPackageStageResult
} from "../../../../shared/design-package"
import {
  DESIGN_COMMENT_HOVER_STYLE,
  type DesignCanvasObservationItem,
  type DesignCanvasResolvedAnnotations,
  type DesignCanvasSyncAnnotationsPayload
} from "../../../../shared/design-canvas-bridge"
import { TweaksFloatingPanel } from "./TweaksFloatingPanel"
import { DesignPreviewFrame } from "./DesignPreviewFrame"
import { DesignGenerationWaiting } from "./DesignGenerationWaiting"
import { DesignLiveOutput } from "./DesignLiveOutput"
import { buildDesignAttachmentContext } from "./design-attachment-context"
import { TweaksParameterPanel } from "./TweaksParameterPanel"
import { useDesignTweaks } from "./use-design-tweaks"
import { useDesignDirectEdit } from "./use-design-direct-edit"
import { materializeTweaks, readyTweakKeys } from "../../../../shared/design-tweaks"
import { stripDesignHostRuntime } from "../../../../shared/design-node-ids"
import { shouldUseDesignPatch, type DesignPatchTarget } from "../../../../shared/design-patch"
import type {
  AnswerValue,
  CommentItem,
  DesignContextSyncResult,
  DesignCreationSelection,
  DesignElementAnchor,
  DesignArtifactMetadata,
  DesignSessionKind,
  DesignSkillReference,
  DesignSystemInfo,
  DesignSourceInfo,
  DrawElementHint,
  DrawNote,
  DrawPoint,
  DrawStroke,
  DrawToolMode,
  AnchoredDrawPoint,
  ElementStyles,
  FileAttachment,
  MessageAttachment,
  ModelOption,
  SessionMeta,
  SkillInfo,
  TabState,
  VariationItem
} from "./types"
import { SINGLE_DESIGN_TAB_ID } from "./types"

function getPathName(filePath: string | null): string {
  if (!filePath) return ""
  return filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath
}

function groupByLabel<T>(
  items: T[],
  getLabel: (item: T) => string | null | undefined
): Array<{ label: string; items: T[] }> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const label = getLabel(item)?.trim() || "其他"
    const next = groups.get(label) ?? []
    next.push(item)
    groups.set(label, next)
  }
  return Array.from(groups.entries())
    .map(([label, groupItems]) => ({ label, items: groupItems }))
    .sort((a, b) => {
      const order = [
        "核心",
        "原型",
        "演示稿",
        "模板",
        "设计系统",
        "技能",
        "AI 与大模型平台",
        "效率工具与 SaaS",
        "设计与创作工具",
        "开发工具与 IDE",
        "后端、数据库与 DevOps",
        "金融科技与加密",
        "电商与零售",
        "媒体与消费科技",
        "汽车",
        "其他",
        "Core",
        "prototype",
        "deck",
        "template",
        "design-system",
        "skills",
        "Other"
      ]
      const aIndex = order.indexOf(a.label)
      const bIndex = order.indexOf(b.label)
      if (aIndex >= 0 || bIndex >= 0) {
        return (aIndex >= 0 ? aIndex : order.length) - (bIndex >= 0 ? bIndex : order.length)
      }
      return a.label.localeCompare(b.label, "zh-CN")
    })
}

function getTemplateModeLabel(mode: string | undefined): string {
  if (mode === "prototype") return "原型"
  if (mode === "deck") return "演示稿"
  if (mode === "template") return "模板"
  if (mode === "design-system") return "设计系统"
  return mode || "技能"
}

function getSessionKindLabel(
  kind: DesignSessionKind | DesignSourceInfo["kind"] | undefined
): string {
  switch (kind) {
    case "import_url":
      return "网页来源"
    case "import_html":
      return "HTML 导入"
    case "prototype_zip":
      return "原型导入"
    default:
      return "新设计"
  }
}

function getCurrentDesignHtml(state: TabState | undefined): string {
  if (!state) return ""
  if (state.activeVariationId) {
    const variationHtml = state.variations.find((v) => v.id === state.activeVariationId)?.html
    if (variationHtml?.trim()) return materializeTweaks(variationHtml, state.tweaks)
  }
  return materializeTweaks(state.html?.trim() ?? "", state.tweaks)
}

function hasExistingDesignArtifact(state: TabState | undefined): boolean {
  return Boolean(state?.draftPreview?.html.trim() || state?.html?.trim())
}

function needsDesignBrief(state: TabState): boolean {
  if (state.canvas)
    return state.canvas.source === "blank" && state.canvas.revision === 0 && !state.canvasRun
  return (
    !hasExistingDesignArtifact(state) &&
    state.brief?.status !== "confirmed" &&
    (!state.retryPrompt || state.rightTab === "questions" || state.brief?.status === "pending")
  )
}

function designComposerPrompt(state: TabState, input = state.inputValue): string {
  const text = input.trim()
  if (text) return text
  if (state.canvas) {
    const prompt = canvasComposerPrompt({ ...state, inputValue: input })
    if (prompt) return prompt
  } else {
    if (state.attachedPageAssets?.length) return "请将所附页面图片放到合适位置。"
    if (state.attachedFiles?.some((file) => file.sourceUrl))
      return "请参考链接页面，生成可编辑设计。"
    if (hasVisualDesignAttachments(state.attachedFiles)) return "请参考所附图片，生成可编辑设计。"
    if (state.attachedImage) return "请参考截图，生成改进版设计。"
  }
  if (!needsDesignBrief(state)) return ""
  const { template, requirement } = state.creationSelection ?? {}
  if (
    state.attachedFiles?.length ||
    state.codeContext?.some((file) => file.content.trim()) ||
    (requirement?.mode === "select" && requirement.requirement)
  )
    return "请根据所附参考资料创建设计。"
  const skill = normalizeDesignSkillReference(state.selectedSkill)
  if (
    skill?.source === "template" ||
    (template?.mode !== "none" && (template?.html?.trim() || template?.package))
  )
    return "请根据所选模板创建设计。"
  if (skill) return "请使用所选技能创建设计。"
  return state.selectedDesignSystemId?.trim() ? "请根据所选设计系统创建设计。" : ""
}

function canChangePageTemplate(state: TabState | undefined): boolean {
  return (
    !hasExistingDesignArtifact(state) &&
    !state?.draftPreview &&
    !["asking", "generating", "questions_ready"].includes(state?.generationState ?? "idle")
  )
}

function canChangeDesignSystem(state: TabState | undefined): boolean {
  return Boolean(state && state.messages.length === 0 && canChangePageTemplate(state))
}

type LocalPackageImport = {
  requestId: string
  stageId?: string
  source: "draft" | "session" | "insert"
  sessionId: string | null
  epoch: number
  startWorkspace: string | null
  workspace?: string
  designSystemId: string | null
  committing?: boolean
  batch?: { entryPaths: string[]; destination: DesignPackageBatchDestination }
  canvasJob?: {
    id: string
    entryPath: string
    feedback?: CanvasImportFeedback
    stopProgress?: () => void
  } & CanvasDomInsertAttempt
}

type HtmlCanvasConversion = {
  choose?: (value: CanvasBoardSelection[] | null) => void
  id: string
  epoch: number
  workspace: string | null
  stopProgress?: () => void
}

type DesignIterationRollbackSnapshot = {
  html: string
  variations: VariationItem[]
  activeVariationId: string | null
  comments: CommentItem[]
  draftComment: TabState["draftComment"]
  activeCommentId: string | null
  drawStrokes: DrawStroke[]
  drawElementHints: DrawElementHint[]
  drawNotes: DrawNote[]
  draftDrawNote: TabState["draftDrawNote"]
  inputValue: string
  attachedPageAssets?: DesignPageAssetRef[]
  artifactMetadata: DesignArtifactMetadata | null
  apiHistory: Array<{ role: "user" | "assistant"; content: string }>
}

function makeIterationRollbackSnapshot(
  state: TabState | undefined,
  source?: TabState
): DesignIterationRollbackSnapshot | null {
  if (!state) return null
  // Keep this in sync when adding user-editable TabState fields that must survive failed iterations.
  return {
    html: source?.html ?? state.html,
    variations: source?.variations ?? state.variations,
    activeVariationId: state.activeVariationId,
    comments: state.comments,
    draftComment: state.draftComment,
    activeCommentId: state.activeCommentId,
    drawStrokes: state.drawStrokes,
    drawElementHints: state.drawElementHints,
    drawNotes: state.drawNotes,
    draftDrawNote: state.draftDrawNote,
    inputValue: state.inputValue,
    attachedPageAssets: state.attachedPageAssets,
    artifactMetadata: state.artifactMetadata,
    apiHistory: state.apiHistory ?? []
  }
}

function hydrateTabStateHtml(state: TabState, html: string): TabState {
  if (state.artifactPackage) {
    return {
      ...state,
      html,
      variations: [],
      activeVariationId: null,
      reloadKey: state.reloadKey
    }
  }
  const baseHtml = ensureEditMode(html)
  const hasDesignSystem = isSingleDesignVariant(state)
  const patchedHtml = hasDesignSystem ? collapseVariationsToSingleArtifact(baseHtml) : baseHtml
  const variations = hasDesignSystem ? [] : parseVariations(patchedHtml)
  return {
    ...state,
    html: patchedHtml,
    variations,
    activeVariationId:
      state.activeVariationId && variations.some((v) => v.id === state.activeVariationId)
        ? state.activeVariationId
        : (variations[0]?.id ?? null),
    reloadKey:
      state.assetBackedPreview || state.appliedPatch?.mode === "live"
        ? state.reloadKey
        : state.reloadKey + 1
  }
}

function promptLooksLikeFileOperation(prompt: string): boolean {
  const text = prompt.trim().toLowerCase()
  if (!text) return false
  const patterns = [
    "write_file",
    "edit_file",
    "read_file",
    "apply_patch",
    "保存到文件",
    "写入文件",
    "修改文件",
    "编辑文件",
    "更新文件",
    "读取文件",
    "生成代码文件",
    "写到项目里",
    "落到代码里",
    "save to file",
    "write to file",
    "edit file",
    "modify file",
    "update file",
    "read file",
    "apply patch"
  ]
  return patterns.some((pattern) => text.includes(pattern))
}

function getWorkspaceRequirementReason(options: {
  selectedSkill: DesignSkillReference | null
  codeContext: Array<{ filename: string; content: string }> | null
  prompt: string
}): string | null {
  if (options.selectedSkill) return "当前请求使用了 skill"
  if (options.codeContext && options.codeContext.length > 0) return "当前请求附带了代码上下文"
  if (promptLooksLikeFileOperation(options.prompt)) return "当前请求涉及文件操作"
  return null
}

async function saveDesignArtifactForTab(
  artifactId: string,
  html: string,
  workspacePath: string | null,
  tabId: string,
  updateTs: (tabId: string, patch: Partial<TabState>) => void,
  existingArtifactPath?: string | null,
  metadata?: Partial<DesignArtifactMetadata>
): Promise<void> {
  if (!html.trim()) return
  if (!workspacePath) throw new Error("请先选择设计工作目录")
  const api = window.api.design
  const artifactMetadata = metadata as Record<string, unknown>
  const client = getDesignSessionClient()
  const sessionId = artifactId.endsWith("_design-main")
    ? artifactId.slice(0, -"_design-main".length)
    : undefined
  const snapshot = sessionId ? client.get(sessionId) : undefined
  const workspaceGuard = snapshot && {
    sessionId: snapshot.id,
    expectedWorkspaceRevision: snapshot.workspaceRevision ?? 0
  }
  const existing = existingArtifactPath
    ? await api
        .saveArtifactFile(
          existingArtifactPath,
          html,
          workspacePath,
          artifactMetadata,
          workspaceGuard
        )
        .catch(() => null)
    : null
  const result =
    existing?.success && existing.filePath
      ? existing
      : await api.saveArtifact(artifactId, html, workspacePath, artifactMetadata, workspaceGuard)
  if (!result.success || !result.filePath) throw new Error(result.error || "保存设计文件失败")
  if (!(await api.storeHtml(artifactId, html)).ok) throw new Error("保存设计 HTML 失败")
  if (sessionId) {
    if (snapshot && client.get(sessionId)?.workspaceRevision !== snapshot.workspaceRevision)
      throw new Error("设计工作目录已切换，请重试保存")
    await client.patch(sessionId, { artifactPath: result.filePath })
  } else {
    updateTs(tabId, { artifactPath: result.filePath })
  }
}

type PendingArtifactSave = {
  artifactId: string
  html: string
  workspacePath: string | null
  tabId: string
  existingArtifactPath?: string | null
  metadata?: Partial<DesignArtifactMetadata>
}

type DesignRunOrigin = {
  sessionId: string
  workspaceRevision?: number
  isCurrent: () => boolean
  composerRequest?: Required<Pick<DesignRunRequest, "requestId" | "submittedUserMessage">>
}

async function flushPendingArtifactSave(
  pendingSave: PendingArtifactSave | null,
  updateTs: (
    tabId: string,
    patch: Partial<TabState> | ((prev: TabState) => Partial<TabState>)
  ) => void
): Promise<void> {
  if (!pendingSave) return
  await saveDesignArtifactForTab(
    pendingSave.artifactId,
    pendingSave.html,
    pendingSave.workspacePath,
    pendingSave.tabId,
    updateTs,
    pendingSave.existingArtifactPath,
    pendingSave.metadata
  )
}

function buildDesignArtifactMetadata(input: {
  artifactId: string
  title?: string
  prompt?: string
  modelId?: string | null
  skill?: DesignSkillReference | null
  designSystem?: DesignSystemInfo | null
  sourceInfo?: DesignSourceInfo | null
  html: string
  variations: VariationItem[]
}): DesignArtifactMetadata {
  const now = new Date().toISOString()
  return {
    artifactId: input.artifactId,
    title: input.title,
    prompt: input.prompt,
    modelId: input.modelId ?? null,
    skillName: input.skill?.name ?? null,
    skillPath: input.skill?.path ?? null,
    designSystemId: input.designSystem?.id ?? null,
    designSystemName: input.designSystem?.name ?? null,
    designSystemCategory: input.designSystem?.category ?? null,
    sourceKind: input.sourceInfo?.kind,
    sourceLabel: input.sourceInfo?.label,
    createdAt: now,
    updatedAt: now,
    variations: input.variations.map((variation) => ({ id: variation.id, label: variation.label })),
    preview: {
      thumbnailText: input.html
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120)
    }
  }
}

function makeDesignArtifactId(sessionId: string | null, tabId: string): string {
  return `${sessionId ?? "session"}_${tabId}`
}

// ─────────────────────────────────────────────────────────
// Parse A/B/C variations from a full HTML string
// Looks for elements with id="variation-a/b/c"
// ─────────────────────────────────────────────────────────
function parseVariations(fullHtml: string): VariationItem[] {
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(fullHtml, "text/html")

    return (["a", "b"] as const).reduce<VariationItem[]>((acc, id) => {
      const el = doc.getElementById(`variation-${id}`)
      if (!el) return acc

      // Read descriptive label from data-label attribute; fall back to generic
      const dataLabel = el.getAttribute("data-label")?.trim()
      const label = dataLabel || `方案 ${id.toUpperCase()}`

      const html = ensureEditMode(buildDesignVariationDocument(doc, el))

      acc.push({ id, label, html })
      return acc
    }, [])
  } catch {
    return []
  }
}

function collapseVariationsToSingleArtifact(fullHtml: string): string {
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(fullHtml, "text/html")
    const primary = doc.getElementById("variation-a") ?? doc.getElementById("variation-b")
    if (!primary) return fullHtml

    return ensureEditMode(buildDesignVariationDocument(doc, primary))
  } catch {
    return fullHtml
  }
}

function escapeCssIdent(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value)
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
}

function getElementTextSignature(element: Element): string {
  return (
    element.getAttribute("aria-label") ||
    element.getAttribute("alt") ||
    element.textContent ||
    ""
  )
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 48)
}

function getScreenLabelForElement(element: Element): string | undefined {
  const screen = element.closest("[data-screen-label],[data-design-anchor],[data-dm-screen]")
  return (
    screen?.getAttribute("data-screen-label") ||
    screen?.getAttribute("data-design-anchor") ||
    screen?.getAttribute("data-dm-screen") ||
    undefined
  )
}

function attrSelector(element: Element, attr: string, value: string): string {
  return `${element.tagName.toLowerCase()}[${attr}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`
}

function buildElementSelector(element: Element): string {
  const preferredAttrs = [
    "data-design-anchor",
    "data-screen-label",
    "data-dm-ref",
    "data-cc-id",
    "aria-label",
    "role"
  ]
  for (const attr of preferredAttrs) {
    const value = element.getAttribute(attr)
    if (value) {
      const selector = attrSelector(element, attr, value)
      if (element.ownerDocument.querySelectorAll(selector).length === 1) return selector
    }
  }

  if (element.id) {
    const selector = `#${escapeCssIdent(element.id)}`
    if (element.ownerDocument.querySelectorAll(selector).length === 1) return selector
  }

  const parts: string[] = []
  let current: Element | null = element
  while (
    current &&
    current !== current.ownerDocument.documentElement &&
    current !== current.ownerDocument.body
  ) {
    let part = current.tagName.toLowerCase()
    const anchorAttr = ["data-design-anchor", "data-screen-label", "data-dm-ref", "data-cc-id"]
      .map((attr) => ({ attr, value: current?.getAttribute(attr) || "" }))
      .find((item) => item.value)
    if (anchorAttr && current) {
      parts.unshift(attrSelector(current, anchorAttr.attr, anchorAttr.value))
      break
    }
    if (current.id) {
      part += `#${escapeCssIdent(current.id)}`
      parts.unshift(part)
      break
    }
    const className = Array.from(current.classList)
      .filter((value) => value && !value.startsWith("__"))
      .slice(0, 2)
      .map((value) => `.${escapeCssIdent(value)}`)
      .join("")
    part += className
    const parent: Element | null = current.parentElement
    if (parent) {
      const siblings = Array.from(parent.children).filter(
        (child) => child.tagName === current?.tagName
      )
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`
    }
    parts.unshift(part)
    current = parent
    if (parts.length >= 5) break
  }
  return parts.join(" > ")
}

function getPointAnchor(doc: Document | null, point: DrawPoint): DesignElementAnchor | undefined {
  if (!doc) return undefined
  const element = designElementAtPoint(doc, point)
  if (!element) return undefined
  const rect = designRectInPage(doc, element.ownerDocument, element.getBoundingClientRect())
  if (!rect || rect.width <= 0 || rect.height <= 0) return undefined
  const frameId = element.ownerDocument.defaultView?.frameElement?.getAttribute(
    CAPTURE_FRAME_PREVIEW_ATTRIBUTE
  )
  const nodeId = element.getAttribute("data-design-node")
  if (frameId && !nodeId) return undefined
  return {
    nodeId: nodeId ? (frameId ? frameNodeId(frameId, nodeId) : nodeId) : undefined,
    sectionId:
      element.closest("[data-design-section]")?.getAttribute("data-design-section") || undefined,
    artifactRevision: Number(doc.documentElement.dataset.designArtifactRevision ?? 0),
    selector: buildElementSelector(element),
    tagName: element.tagName.toLowerCase(),
    label: getDrawElementLabel(element),
    role: element.getAttribute("role") || undefined,
    text: getElementTextSignature(element) || undefined,
    screenLabel: getScreenLabelForElement(element),
    offsetXRatio: Math.min(1, Math.max(0, (point.x - rect.x) / rect.width)),
    offsetYRatio: Math.min(1, Math.max(0, (point.y - rect.y) / rect.height))
  }
}

function getDominantPointAnchor(
  doc: Document | null,
  points: DrawPoint[]
): DesignElementAnchor | undefined {
  if (!doc || points.length === 0) return undefined
  const sampleCount = Math.min(8, points.length)
  const step = Math.max(1, Math.floor(points.length / sampleCount))
  const anchors = points
    .filter((_, index) => index % step === 0)
    .slice(0, sampleCount)
    .map((point) => getPointAnchor(doc, point))
    .filter((anchor): anchor is DesignElementAnchor => Boolean(anchor))
  if (anchors.length === 0) return undefined

  const counts = new Map<string, { anchor: DesignElementAnchor; count: number }>()
  for (const anchor of anchors) {
    const key =
      anchor.nodeId || anchor.selector || anchor.label || `${anchor.tagName}:${anchor.text ?? ""}`
    const current = counts.get(key)
    counts.set(key, { anchor, count: (current?.count ?? 0) + 1 })
  }

  return Array.from(counts.values()).sort((left, right) => right.count - left.count)[0]?.anchor
}

function resolveAnchorElement(
  doc: Document | null,
  anchor: DesignElementAnchor | undefined
): Element | null {
  if (!doc?.documentElement || !anchor?.selector) return null
  if (
    anchor.artifactRevision !== undefined &&
    anchor.artifactRevision !== Number(doc.documentElement.dataset.designArtifactRevision ?? 0)
  )
    return null
  const scoped = splitFrameNodeId(anchor.nodeId)
  if (scoped) {
    const child = previewDocuments(doc).find((entry) => entry.frameId === scoped.frameId)?.doc
    return child?.querySelector(`[data-design-node="${CSS.escape(scoped.nodeId)}"]`) ?? null
  }
  if (anchor.nodeId) {
    const stable = [...doc.querySelectorAll("[data-design-node]")].find(
      (element) => element.getAttribute("data-design-node") === anchor.nodeId
    )
    if (stable) return stable
  }
  try {
    const direct = doc.querySelector(anchor.selector)
    if (direct) return direct
  } catch {
    // Fall through to softer matching below.
  }
  const candidates = Array.from(doc.querySelectorAll(anchor.tagName || "*"))
  const byLabel = anchor.label
    ? candidates.find((element) => getDrawElementLabel(element) === anchor.label)
    : null
  if (byLabel) return byLabel
  const byText = anchor.text
    ? candidates.find((element) => getElementTextSignature(element) === anchor.text)
    : null
  return byText ?? null
}

function resolveAnchorPagePoint(
  doc: Document | null,
  anchor: DesignElementAnchor | undefined
): DrawPoint | null {
  const element = resolveAnchorElement(doc, anchor)
  if (!element || !doc || !anchor) return null
  const rect = designRectInPage(doc, element.ownerDocument, element.getBoundingClientRect())
  if (!rect || rect.width <= 0 || rect.height <= 0) return null
  return {
    x: rect.x + rect.width * anchor.offsetXRatio,
    y: rect.y + rect.height * anchor.offsetYRatio
  }
}

function anchorPointsForStroke(
  doc: Document | null,
  stroke: DrawStroke
): AnchoredDrawPoint[] | undefined {
  const element = resolveAnchorElement(doc, stroke.anchor)
  if (!element || !doc) return undefined
  const rect = designRectInPage(doc, element.ownerDocument, element.getBoundingClientRect())
  if (!rect || rect.width <= 0 || rect.height <= 0) return undefined
  return stroke.points.map((point) => ({
    xRatio: (point.x - rect.x) / rect.width,
    yRatio: (point.y - rect.y) / rect.height
  }))
}

function resolveAnchoredStrokePoints(doc: Document | null, stroke: DrawStroke): DrawPoint[] {
  const element = resolveAnchorElement(doc, stroke.anchor)
  if (!element || !doc || !stroke.anchoredPoints?.length) return stroke.points
  const rect = designRectInPage(doc, element.ownerDocument, element.getBoundingClientRect())
  if (!rect || rect.width <= 0 || rect.height <= 0) return stroke.points
  return stroke.anchoredPoints.map((point) => ({
    x: rect.x + rect.width * point.xRatio,
    y: rect.y + rect.height * point.yRatio
  }))
}

/**
 * Resolve each stroke to its current page coordinates, then apply the pure binding rule
 * in {@link pickStrokeIdForNotePoint}.
 */
function findStrokeForNotePoint(
  doc: Document | null,
  strokes: DrawStroke[],
  point: DrawPoint,
  anchor: DesignElementAnchor | undefined
): string | undefined {
  const anchorElement = resolveAnchorElement(doc, anchor)
  return pickStrokeIdForNotePoint(
    strokes.map((stroke) => ({
      id: stroke.id,
      points: resolveAnchoredStrokePoints(doc, stroke),
      anchorElement: resolveAnchorElement(doc, stroke.anchor)
    })),
    point,
    anchorElement
  )
}

function getAnchoredElementSummary(anchor: DesignElementAnchor | undefined): string {
  if (!anchor) return ""
  return [
    anchor.label,
    anchor.screenLabel ? `screen:${anchor.screenLabel}` : "",
    anchor.selector ? `selector:${anchor.selector}` : ""
  ]
    .filter(Boolean)
    .join("；")
}

async function prepareHtmlForSrcDoc(html: string, htmlPath?: string | null): Promise<string> {
  return prepareDesignPreview(html, htmlPath ?? "")
}

// ─────────────────────────────────────────────────────────
// Scroll tracker — always injected on iframe load.
// Sends the iframe's scroll position to the parent whenever it changes.
// This is separate from comment mode so pins stay aligned even if
// the user scrolls before/after entering comment mode.
// ─────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────
// Navigation blocker — always injected on iframe load.
// Prevents any link click or form submission from navigating
// the iframe away from the design preview.
// ─────────────────────────────────────────────────────────

const SCROLL_INJECT = `(function(){
  if(window.__st_active)return;
  window.__st_active=true;
  function report(){
    var de=document.documentElement,body=document.body;
    var w=Math.max(de?de.scrollWidth:0,body?body.scrollWidth:0,de?de.offsetWidth:0,body?body.offsetWidth:0,window.innerWidth||0);
    var h=Math.max(de?de.scrollHeight:0,body?body.scrollHeight:0,de?de.offsetHeight:0,body?body.offsetHeight:0,window.innerHeight||0);
    window.parent.postMessage({type:'__iframe_scroll',x:window.scrollX,y:window.scrollY,width:w,height:h},'*');
  }
  var queued=false;
  function schedule(){if(queued)return;queued=true;requestAnimationFrame(function(){queued=false;report();});}
  window.addEventListener('scroll',schedule,{passive:true});
  window.addEventListener('resize',schedule);
  if(typeof ResizeObserver!=='undefined'){
    window.__st_ro=new ResizeObserver(schedule);
    window.__st_ro.observe(document.documentElement);
    if(document.body)window.__st_ro.observe(document.body);
  }
  report();
  window.__st_cleanup=function(){
    window.removeEventListener('scroll',schedule);
    window.removeEventListener('resize',schedule);
    if(window.__st_ro){window.__st_ro.disconnect();delete window.__st_ro;}
    window.__st_active=false;delete window.__st_cleanup;
  };
})();`

// ─────────────────────────────────────────────────────────
// Comment mode injection script (runs inside the iframe)
// ─────────────────────────────────────────────────────────

const COMMENT_INJECT = `(function(){
  if(window.__cm_active)return;
  window.__cm_active=true;
  var sty=document.createElement('style');
  sty.id='__cm_sty';
  sty.textContent=${JSON.stringify(DESIGN_COMMENT_HOVER_STYLE)};
  document.head.appendChild(sty);
  var hov=null;
  function over(e){
    if(hov)hov.classList.remove('__cm_h');
    var t=e.target;
    if(t&&t!==document.body&&t!==document.documentElement){hov=t;t.classList.add('__cm_h');}
  }
  function out(){if(hov){hov.classList.remove('__cm_h');hov=null;}}
  function label(t){
    if(t.id)return'#'+t.id;
    var tag=t.tagName.toLowerCase();
    var cls=Array.from(t.classList).filter(function(c){return!c.startsWith('__cm')}).slice(0,2).join('.');
    var txt=(t.textContent||'').trim().replace(/\\s+/g,' ').slice(0,28);
    return tag+(cls?'.'+cls:'')+(txt?' \\''+txt+'\\'':'');
  }
  function click(e){
    e.preventDefault();e.stopPropagation();
    // Use pageX/pageY (= clientX + scrollX) so coordinates are document-absolute,
    // not viewport-relative. This lets pins stay anchored to the content regardless
    // of the current scroll position.
    window.parent.postMessage({
      type:'__comment_click',
      pageX:e.pageX,pageY:e.pageY,
      winW:window.innerWidth,winH:window.innerHeight,
      elementDesc:label(e.target)
    },'*');
  }
  document.addEventListener('mouseover',over,true);
  document.addEventListener('mouseout',out,true);
  document.addEventListener('click',click,true);
  window.__cm_cleanup=function(){
    document.removeEventListener('mouseover',over,true);
    document.removeEventListener('mouseout',out,true);
    document.removeEventListener('click',click,true);
    var s=document.getElementById('__cm_sty');if(s)s.remove();
    if(hov)hov.classList.remove('__cm_h');
    window.__cm_active=false;delete window.__cm_cleanup;
  };
})();`

const COMMENT_CLEANUP = `(function(){if(window.__cm_cleanup)window.__cm_cleanup();})();`

// ─────────────────────────────────────────────────────────
// Edit select mode — injected into the iframe when Edit mode is active.
// Enables click-to-select with hover highlighting, sends computed styles
// of selected elements to the parent, and listens for live style change messages.
// ─────────────────────────────────────────────────────────

const EDIT_SELECT_INJECT = `(function(){
  if(window.__ed_active)return;window.__ed_active=true;
  var _ec=0,_sel=null,_hov=null;
  var _sty=document.createElement('style');_sty.id='__ed_sty';
  _sty.textContent='.__ed_s{outline:2px solid #3b82f6!important;outline-offset:-1px!important;}'+'.__ed_h{outline:1px dashed rgba(59,130,246,.55)!important;outline-offset:-1px!important;}';
  document.head.appendChild(_sty);
  function r2h(c){var m=c.match(/rgb\\((\\d+),\\s*(\\d+),\\s*(\\d+)\\)/);if(!m)return c;return'#'+[m[1],m[2],m[3]].map(function(n){return parseInt(n).toString(16).padStart(2,'0')}).join('');}
  function gs(el){
    var cs=window.getComputedStyle(el),r=el.getBoundingClientRect();
    var lh=cs.lineHeight==='normal'?1.2:parseFloat(cs.lineHeight)/parseFloat(cs.fontSize);
    return{fontFamily:cs.fontFamily.replace(/['"]/g,'').split(',')[0].trim(),fontSize:Math.round(parseFloat(cs.fontSize)*10)/10,fontWeight:cs.fontWeight,color:r2h(cs.color),textAlign:cs.textAlign,lineHeight:Math.round(lh*100)/100,letterSpacing:Math.round(parseFloat(cs.letterSpacing||'0')*10)/10,width:Math.round(r.width*10)/10,height:Math.round(r.height*10)/10,opacity:parseFloat(cs.opacity),paddingTop:Math.round(parseFloat(cs.paddingTop)),paddingRight:Math.round(parseFloat(cs.paddingRight)),paddingBottom:Math.round(parseFloat(cs.paddingBottom)),paddingLeft:Math.round(parseFloat(cs.paddingLeft)),marginTop:Math.round(parseFloat(cs.marginTop)),marginRight:Math.round(parseFloat(cs.marginRight)),marginBottom:Math.round(parseFloat(cs.marginBottom)),marginLeft:Math.round(parseFloat(cs.marginLeft)),borderWidth:Math.round(parseFloat(cs.borderWidth||'0')),borderRadius:Math.round(parseFloat(cs.borderRadius||'0'))};
  }
  function over(e){if(_hov&&_hov!==_sel)_hov.classList.remove('__ed_h');var t=e.target;if(t&&t!==document.body&&t!==document.documentElement&&t!==_sel){_hov=t;t.classList.add('__ed_h');}}
  function out(){if(_hov&&_hov!==_sel){_hov.classList.remove('__ed_h');_hov=null;}}
  function ck(e){
    e.preventDefault();e.stopPropagation();
    if(_sel)_sel.classList.remove('__ed_s');
    _sel=e.target;
    if(!_sel.getAttribute('data-ed-id'))_sel.setAttribute('data-ed-id',String(++_ec));
    _sel.classList.add('__ed_s');
    if(_hov){_hov.classList.remove('__ed_h');_hov=null;}
    window.parent.postMessage({type:'__edit_click',edId:_sel.getAttribute('data-ed-id'),tagName:_sel.tagName.toLowerCase(),styles:gs(_sel)},'*');
  }
  document.addEventListener('mouseover',over,true);document.addEventListener('mouseout',out,true);document.addEventListener('click',ck,true);
  var _PX=['fontSize','letterSpacing','paddingTop','paddingRight','paddingBottom','paddingLeft','marginTop','marginRight','marginBottom','marginLeft','borderWidth','borderRadius'];
  function message(e){
    if(e.source!==window.parent||!window.__ed_active||!e.data)return;
    if(e.data.type==='__edit_style'&&_sel){
      var p=e.data.property,v=e.data.value;
      _sel.style[p]=_PX.indexOf(p)>-1?v+'px':String(v);
      window.parent.postMessage({type:'__edit_click',edId:_sel.getAttribute('data-ed-id'),tagName:_sel.tagName.toLowerCase(),styles:gs(_sel)},'*');
    }
    if(e.data.type==='__edit_get_html'){
      window.parent.postMessage({type:'__edit_html',html:'<!DOCTYPE html>'+document.documentElement.outerHTML},'*');
    }
  }
  window.addEventListener('message',message);
  window.__ed_cleanup=function(){
    window.removeEventListener('message',message);
    document.removeEventListener('mouseover',over,true);document.removeEventListener('mouseout',out,true);document.removeEventListener('click',ck,true);
    var s=document.getElementById('__ed_sty');if(s)s.remove();
    if(_sel){_sel.classList.remove('__ed_s');_sel=null;}if(_hov){_hov.classList.remove('__ed_h');_hov=null;}
    window.__ed_active=false;delete window.__ed_cleanup;
  };
})();`

const EDIT_SELECT_CLEANUP = `(function(){if(window.__ed_cleanup)window.__ed_cleanup();})();`

// Merge edits into the /*EDITMODE-BEGIN*/.../*EDITMODE-END*/ JSON block in an HTML string
function mergeEditModeKeys(html: string, edits: Record<string, unknown>): string {
  return html.replace(/\/\*EDITMODE-BEGIN\*\/([\s\S]*?)\/\*EDITMODE-END\*\//, (_, existing) => {
    try {
      const current = JSON.parse(existing.trim()) as Record<string, unknown>
      const merged = { ...current, ...edits }
      return `/*EDITMODE-BEGIN*/${JSON.stringify(merged)}/*EDITMODE-END*/`
    } catch {
      return `/*EDITMODE-BEGIN*/${existing}/*EDITMODE-END*/`
    }
  })
}

// Send a postMessage into the iframe
function sendToIframe(iframe: HTMLIFrameElement | null, msg: object) {
  iframe?.contentWindow?.postMessage(msg, "*")
}

function injectIntoIframe(iframe: HTMLIFrameElement | null, script: string) {
  try {
    const doc = iframe?.contentDocument
    if (!doc) return
    const s = doc.createElement("script")
    s.textContent = script
    doc.head.appendChild(s)
    s.remove() // self-remove; the code already ran
  } catch {
    /* cross-origin or not yet loaded */
  }
}

// ─────────────────────────────────────────────────────────
// Main Component
// ─────────────────────────────────────────────────────────

export function DesignView({
  target,
  directory,
  showToast,
  entryIntent,
  conversationOpen,
  onConversationOpenChange
}: {
  target: DesignTarget
  directory: DesignDirectory
  showToast: (message: string) => void
  entryIntent: DesignEntryIntent
  conversationOpen: boolean
  onConversationOpenChange: (open: boolean) => void
}): React.JSX.Element {
  const sessionIndex = directory.sessions
  const currentSessionId = target.kind === "session" ? target.id : null
  const draft = target.kind === "draft" ? target.draft : undefined
  const groupId =
    target.kind === "group"
      ? target.id
      : target.kind === "session"
        ? target.groupId
        : target.draft.groupId
  const group = directory.groups.find((item) => item.id === groupId)
  const isDraft = !!draft
  const { update: updateDraft, ensureDraftSession } = useDesignDraft(draft)
  const { register: registerCanvasCreate } = useDesignCanvasCreateAction()
  const creating = useDesignWorkspaceController((state) => state.creating)
  const [tabStates, setTabStates] = useState<Record<string, TabState>>(() =>
    currentSessionId
      ? loadSessionById(currentSessionId).tabStates
      : { [SINGLE_DESIGN_TAB_ID]: draft?.state ?? makeTabState() }
  )
  const [submittingDesignInput, setSubmittingDesignInput] = useState(false)
  const [designInputSubmitError, setDesignInputSubmitError] = useState<string | null>(null)
  const [replaceableSession, setReplaceableSession] = useState<string | null>(null)
  const [readyCanvasSession, setReadyCanvasSession] = useState<string | null>(null)
  const [canvasMode, setCanvasMode] = useState<"editor" | "preview">("editor")
  const [confirmingBrief, setConfirmingBrief] = useState<string | null>(null)
  const [gateCheckpoint, setGateCheckpoint] = useState<DesignGateCheckpoint | null>(null)
  const [gateAnswers, setGateAnswers] = useState<Record<string, string | string[]>>({})
  const pendingGateRun = useRef<{
    request: Omit<DesignRunRequest, "requestId" | "designSessionId">
    origin: DesignRunOrigin
  } | null>(null)
  const bypassGateRunIds = useRef(new Set<string>())
  const briefConfirmation = useRef<{
    sessionId: string
    briefId?: string
    revision?: number
    skip: boolean
    requestId: string
    sending: boolean
  } | null>(null)
  const [canvasBusy, setCanvasBusy] = useState(false)
  const canvasCreation = useRef<string | null>(null)
  const groupCanvasRequest = useRef<{ key: string; id: string } | undefined>(undefined)
  const standaloneCanvasRequest = useRef<{ key: string; id: string } | undefined>(undefined)
  const canvasCreateRef = useRef<(scope: DesignCanvasCreateScope) => Promise<void>>(async () => undefined)
  const canvasCreateRegistration = useRef<ReturnType<typeof registerCanvasCreate> | null>(null)
  const [defaultModelId, setDefaultModelId] = useState("")
  const [pixsoStage, setPixsoStage] = useState<CanvasPixsoImportStage | null>(null)
  const [pixsoProgress, setPixsoProgress] = useState<string | null>(null)
  const [pixsoError, setPixsoError] = useState("")
  const [pixsoCommitting, setPixsoCommitting] = useState(false)
  type PixsoImportOperation = {
    id: string
    source: "draft" | "session" | "insert"
    epoch: number
    startingWorkspace: string | null
    workspace?: string
    attachment?: CanvasAttachment
    designSystemId: string | null
    reading: boolean
    committing: boolean
    revision?: number
  }
  const pixsoImportRef = useRef<PixsoImportOperation | null>(null)
  const [figStage, setFigStage] = useState<CanvasImportStageSummary | null>(null)
  const [figJob, setFigJob] = useState<string | null>(null)
  const [figCommitting, setFigCommitting] = useState(false)
  const [figError, setFigError] = useState("")
  const figJobRef = useRef<{
    id: string
    epoch: number
    workspace: string | null
    committing: boolean
  } | null>(null)
  const [sessionOpening, setSessionOpening] = useState(Boolean(currentSessionId))
  const [designGoalProjection, setDesignGoalProjection] = useState<DesignGoalProjection | null>(null)
  const [goalControlPending, setGoalControlPending] = useState(false)
  const [goalDraftSessionId, setGoalDraftSessionId] = useState<string | null>(null)
  const [openAttempt, setOpenAttempt] = useState(0)
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null)
  const [deniedPreviewPath, setDeniedPreviewPath] = useState<string | null>(null)
  const [reauthorizingPreview, setReauthorizingPreview] = useState(false)
  const [previewReauthNonce, setPreviewReauthNonce] = useState(0)
  const [expandGroupOpen, setExpandGroupOpen] = useState(false)
  const [expandGroupTitle, setExpandGroupTitle] = useState("")
  const [expandPageTitle, setExpandPageTitle] = useState("")
  const [expandPageRoute, setExpandPageRoute] = useState("")
  const [expandPageRole, setExpandPageRole] = useState<"screen" | "guide" | "modal" | "insight">("screen")
  const [expandPagePrompt, setExpandPagePrompt] = useState("")
  const [expandingGroup, setExpandingGroup] = useState(false)
  useEffect(() => {
    setDeniedPreviewPath(null)
  }, [currentSessionId])
  useEffect(() => {
    let cancelled = false
    setGateCheckpoint(null)
    setGateAnswers({})
    if (!currentSessionId) return () => { cancelled = true }
    const load = async () => {
      try {
        const client = getDesignSessionClient()
        const checkpoints = await Promise.all([
          client.getGateCheckpoint(currentSessionId, "stage-minus-one"),
          client.getGateCheckpoint(currentSessionId, "stage-two")
        ])
        if (cancelled) return
        const pending = checkpoints.find((item) => item?.status === "pending") ?? null
        setGateCheckpoint(pending)
        if (pending?.answer && typeof pending.answer === "object" && !Array.isArray(pending.answer)) {
          const answer = pending.answer as Record<string, unknown>
          const value = pending.stage === "stage-two" ? answer.pages : answer.mode
          if (typeof value === "string" || Array.isArray(value))
            setGateAnswers({ [pending.stage === "stage-two" ? "pages" : "output_mode"]: value as string | string[] })
        }
      } catch {
        if (!cancelled) setGateCheckpoint(null)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [currentSessionId])
  const [availableModels, setAvailableModels] = useState<ModelOption[]>([])
  const modelDialogSession = useRef<string | null>(null)
  const [modelDialogOpen, setModelDialogOpen] = useState(false)
  const [modelDialogSelectedId, setModelDialogSelectedId] = useState<string | undefined>(undefined)
  const [allSkills, setAllSkills] = useState<SkillInfo[]>([])
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [skillsError, setSkillsError] = useState<string | null>(null)
  const [skillsLoaded, setSkillsLoaded] = useState(false)
  const [designSystems, setDesignSystems] = useState<DesignSystemInfo[]>([])
  const [systemLibrary, setSystemLibrary] = useState<{
    mode: DesignSystemLibraryMode
    id?: string | null
    sessionId?: string
  } | null>(null)
  const [marketOverlay, setMarketOverlay] = useState<{
    open: boolean
    initialSystemId?: string | null
  }>({ open: false })
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [activeSkillIndex, setActiveSkillIndex] = useState(0)
  const [workspacePath, setWorkspacePath] = useState<string | null>(null)
  const [workspaceNeedsMigration, setWorkspaceNeedsMigration] = useState(false)
  const workspaceParentPath =
    draft?.workspaceParentPath ??
    (target.kind === "group" ? (group?.defaultWorkspaceParentPath ?? undefined) : undefined)
  // 记录当前需求入口，供需求模式顶部栏展示并手动回写 Manifest。
  const [requirementEntry, setRequirementEntry] =
    usePersistentRequirementDesignEntry(currentSessionId)
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const yolo = useYoloMode(Boolean(currentSessionId))
  const settingsTrigger = useRef<HTMLButtonElement>(null)
  const [constraintsSessionId, setConstraintsSessionId] = useState<string | null>(null)
  useEffect(() => {
    yolo.setYoloEnableConfirmOpen(false)
    setConstraintsSessionId(null)
  }, [currentSessionId, yolo.setYoloEnableConfirmOpen])
  const [codeModalOpen, setCodeModalOpen] = useState(false)
  const [templatePickerSessionId, setTemplatePickerSessionId] = useState<string | null>(null)
  const [importingSource, setImportingSource] = useState<null | "url" | "html">(null)
  const [pendingPackageImport, setPendingPackageImport] = useState<DesignPackageStageResult | null>(
    null
  )
  const [localImportProgress, setLocalImportProgress] = useState("")
  const [localImportError, setLocalImportError] = useState("")
  const [batchRetryCount, setBatchRetryCount] = useState(0)
  const [committingPackageImport, setCommittingPackageImport] = useState(false)
  const [splitPreview, setSplitPreview] = useState<{
    page: SplitPage
    busy?: boolean
    error?: string
  } | null>(null)
  const [conversionProgress, setConversionProgress] = useState("")
  const [assetPreview, setAssetPreview] = useState<DesignAssetPreviewTicket | null>(null)
  const [draftAssetPreview, setDraftAssetPreview] = useState<DesignAssetPreviewTicket | null>(null)
  const [assetTicketNonce, setAssetTicketNonce] = useState(0)
  const [draftTicketNonce, setDraftTicketNonce] = useState(0)
  const [resolvedAnnotations, setResolvedAnnotations] =
    useState<DesignCanvasResolvedAnnotations | null>(null)
  const resolvedAnnotationsRef = useRef<DesignCanvasResolvedAnnotations | null>(null)
  resolvedAnnotationsRef.current = resolvedAnnotations
  const [exportChoice, setExportChoice] = useState<{
    html: string
    artifactPath: string | null
    relatedFileCount: number
    includesMetadata: boolean
    defaultName: string
  } | null>(null)
  const [exportingPackage, setExportingPackage] = useState(false)
  const [annotationHistorySession, setAnnotationHistorySession] = useState<string | null>(null)
  const loadModels = useAppStore((state) => state.loadModels)
  const loadProviders = useAppStore((state) => state.loadProviders)
  // Canvas refs
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [previewLoad, setPreviewLoad] = useState(0)
  const [, refreshFrameAnnotations] = useState(0)
  const [canvasContainer, setCanvasContainer] = useState<HTMLDivElement | null>(null)
  const previewScrollRef = useRef<HTMLDivElement>(null)
  const [previewSize, setPreviewSize] = useState({ width: 800, height: 600 })
  const iframeInnerScrollRef = useRef({ x: 0, y: 0 })
  const viewportSizeRef = useRef({ width: 1440, height: 1000 })
  const canvasRpcRef = useRef(
    new Map<
      string,
      {
        resolve: (payload: unknown) => void
        reject: (err: Error) => void
        timer: ReturnType<typeof setTimeout>
      }
    >()
  )
  const activeTabId = SINGLE_DESIGN_TAB_ID
  const activeTabIdRef = useRef(activeTabId)
  const tabStatesRef = useRef(tabStates)
  const currentSessionIdRef = useRef<string | null>(currentSessionId)
  const activeModeRef = useRef<TabState["activeMode"]>(null)
  const sessionEpochRef = useRef(0)
  const browserImport = useDesignBrowserImport({
    epoch: sessionEpochRef,
    sessionId: currentSessionId,
    workspacePath,
    isDraft,
    showToast
  })
  const cancelBrowserImport = browserImport.cancel
  const localImportRef = useRef<LocalPackageImport | null>(null)
  const conversionRef = useRef<HtmlCanvasConversion | null>(null)
  const cancelLocalImport = useCallback((released = false) => {
    const operation = localImportRef.current
    if (!operation) return
    localImportRef.current = null
    if (!released)
      void window.api.design
        .cancelImportPackage(operation.stageId ?? operation.requestId)
        .catch(() => undefined)
    if (operation.canvasJob) {
      operation.canvasJob.stopProgress?.()
      operation.canvasJob.stopProgress = undefined
      if (!released)
        void window.api.design.canvas
          .cancelDomImport({ jobId: operation.canvasJob.id })
          .catch(() => undefined)
    }
    setPendingPackageImport(null)
    setBatchRetryCount(0)
    setCommittingPackageImport(false)
    setImportingSource(null)
  }, [])
  const cancelConversion = useCallback((released = false) => {
    const operation = conversionRef.current
    if (!operation) return
    conversionRef.current = null
    operation.choose?.(null)
    setSplitPreview(null)
    operation.stopProgress?.()
    operation.stopProgress = undefined
    if (!released)
      void window.api.design.canvas.cancelDomImport({ jobId: operation.id }).catch(() => undefined)
    setConversionProgress("")
  }, [])
  const cancelPixsoImport = useCallback((cancelJob = true) => {
    const operation = pixsoImportRef.current
    if (!operation) return
    pixsoImportRef.current = null
    if (cancelJob)
      void window.api.design.canvas.cancelJob({ jobId: operation.id }).catch(() => undefined)
    setPixsoStage(null)
    setPixsoProgress(null)
    setPixsoError("")
    setPixsoCommitting(false)
  }, [])
  const clearFigImport = useCallback((cancelJob = true) => {
    const operation = figJobRef.current
    if (!operation) return
    figJobRef.current = null
    if (cancelJob)
      void window.api.design.canvas.cancelJob({ jobId: operation.id }).catch(() => undefined)
    setFigJob(null)
    setFigStage(null)
    setFigCommitting(false)
    setFigError("")
  }, [])
  useLayoutEffect(() => {
    const local = localImportRef.current
    if (
      local &&
      (local.epoch !== sessionEpochRef.current ||
        (local.workspace &&
          workspacePath !== local.startWorkspace &&
          workspacePath !== local.workspace) ||
        isDraft !== (local.source === "draft"))
    )
      cancelLocalImport()
    const pixso = pixsoImportRef.current
    if (
      pixso &&
      (pixso.epoch !== sessionEpochRef.current ||
        (pixso.workspace &&
          workspacePath !== pixso.startingWorkspace &&
          workspacePath !== pixso.workspace) ||
        isDraft !== (pixso.source === "draft"))
    )
      cancelPixsoImport()
    const fig = figJobRef.current
    if (
      fig &&
      (fig.epoch !== sessionEpochRef.current || fig.workspace !== workspacePath || !isDraft)
    )
      clearFigImport()
    const conversion = conversionRef.current
    if (
      conversion &&
      (conversion.epoch !== sessionEpochRef.current || conversion.workspace !== workspacePath)
    )
      cancelConversion()
  }, [
    workspacePath,
    currentSessionId,
    isDraft,
    cancelLocalImport,
    cancelConversion,
    cancelPixsoImport,
    clearFigImport
  ])
  useLayoutEffect(
    () => () => {
      cancelLocalImport()
      cancelConversion()
      cancelPixsoImport()
      clearFigImport()
    },
    [cancelLocalImport, cancelConversion, cancelPixsoImport, clearFigImport]
  )
  const cancelImports = useCallback(() => {
    cancelBrowserImport()
    cancelLocalImport()
    cancelConversion()
    cancelPixsoImport()
    clearFigImport()
  }, [cancelBrowserImport, cancelLocalImport, cancelConversion, cancelPixsoImport, clearFigImport])
  const attachmentOpIdRef = useRef(0)
  const attachmentLoadingRef = useRef(false)
  const [attachmentLoading, setAttachmentLoading] = useState(false)
  const composerRevisionRef = useRef(0)
  const inputRevisionRef = useRef(0)
  const unsavedInputRevisionRef = useRef<number | null>(null)
  const pendingSendRef = useRef<{
    sessionId: string
    requestId: string
    inputRevision: number
    accepted?: boolean
  } | null>(null)
  const setCurrentSessionId = useCallback((id: string) => {
    if (currentSessionIdRef.current === id) return
    currentSessionIdRef.current = id
    showDesignSession(id, "import")
  }, [])
  useLayoutEffect(
    () => () => {
      sessionEpochRef.current++
      attachmentOpIdRef.current++
      attachmentLoadingRef.current = false
      pendingSendRef.current = null
      unsavedInputRevisionRef.current = null
    },
    []
  )
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const messageListRef = useRef<HTMLDivElement>(null)
  const designConversationRef = useRef<HTMLDivElement>(null)
  const skillOptionRefs = useRef<Array<HTMLDivElement | null>>([])
  const pendingArtifactSaveRef = useRef<PendingArtifactSave | null>(null)
  const pendingDesignBindingRef = useRef<Record<string, NonNullable<TabState["pendingUserInput"]>["designBinding"]>>({})
  const pendingDesignRebindRef = useRef(new Map<string, Promise<import("../../../../main/types").UserInputRequest | null>>())
  const artifactSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const artifactSaves = useRef(
    new Map<string, { save: PendingArtifactSave; promise: Promise<void> }>()
  )
  const [requirementSelection, setRequirementSelection] =
    useState<RequirementDesignSelection | null>(null)
  const requirementOpening = useRef(false)
  const [openingRequirement, setOpeningRequirement] = useState(false)

  const ts = tabStates[activeTabId] ?? makeTabState()
  const activeDesignInputRequest = ts.pendingUserInputs?.[0] ?? ts.pendingUserInput ?? null
  useEffect(() => {
    let cancelled = false
    setDesignInputSubmitError(null)
    pendingDesignBindingRef.current = {}
    pendingDesignRebindRef.current.clear()
    const request = activeDesignInputRequest
    if (!request?.designBinding || !currentSessionId || sessionOpening)
      return () => { cancelled = true }
    const pending = window.api.userInput
      .rebindDesignRequest(request.requestId, request.designBinding.sessionId, request.designBinding.runId)
      .then((rebound) => {
        const active = tabStatesRef.current[activeTabId]?.pendingUserInputs?.[0] ?? tabStatesRef.current[activeTabId]?.pendingUserInput
        if (!cancelled && rebound?.designBinding && active?.requestId === request.requestId && currentSessionIdRef.current === currentSessionId)
          pendingDesignBindingRef.current[request.requestId] = rebound.designBinding
        return rebound
      })
      .catch(() => null)
    pendingDesignRebindRef.current.set(request.requestId, pending)
    return () => {
      cancelled = true
      if (pendingDesignRebindRef.current.get(request.requestId) === pending)
        pendingDesignRebindRef.current.delete(request.requestId)
    }
  }, [activeTabId, currentSessionId, activeDesignInputRequest?.requestId, sessionOpening])
  const createDesignSystemId =
    target.kind === "group"
      ? (group?.defaultDesignSystemId ?? null)
      : (ts.selectedDesignSystemId ?? null)
  const creationOptions = {
    groupId: groupId ?? undefined,
    designSystemId: createDesignSystemId ?? undefined,
    preferredModelId:
      (target.kind === "group" ? group?.defaultModelId : ts.selectedModelId) ??
      getLastModelId() ??
      undefined,
    initialSettings:
      draft?.settings ??
      (currentSessionId ? getDesignSessionClient().get(currentSessionId)?.settings : undefined)
  }
  const [savedVersionSelection, setSavedVersionSelection] = useState<{
    sessionId: string | null
    runId?: string
    show: boolean
  } | null>(null)
  const showSavedVersion =
    savedVersionSelection?.sessionId === currentSessionId &&
    savedVersionSelection?.runId === ts.draftPreview?.runId &&
    savedVersionSelection?.show
  const visibleDraft = showSavedVersion ? null : ts.draftPreview
  const visibleHtml = visibleDraft?.html ?? ts.html
  const hasPreviewContent = Boolean(visibleHtml.trim())
  const isVectorCanvas = Boolean(ts.canvas)
  useEffect(() => {
    setCanvasMode("editor")
  }, [currentSessionId])
  const showCanvasPanel =
    isVectorCanvas ||
    hasPreviewContent ||
    Boolean(
      currentSessionId && getDesignSessionClient().get(currentSessionId)?.state.html.trim()
    ) ||
    ts.generationState === "generating"
  const questionsInConversation =
    ts.generationState === "asking" || ts.generationState === "questions_ready"
  const activeGateQuestions = gateCheckpoint?.payload && typeof gateCheckpoint.payload === "object"
    ? (gateCheckpoint.payload as { questions?: Array<{ id: string; header: string; question: string; options: Array<{ label: string; value?: string; description: string }>; allowMultiple?: boolean }> }).questions ?? []
    : []
  const isWelcome =
    !isVectorCanvas &&
    !hasPreviewContent &&
    !questionsInConversation &&
    ts.messages.length === 0 &&
    !["asking", "generating", "questions_ready"].includes(ts.generationState)
  const tweakEditor = useDesignTweaks(
    currentSessionId,
    visibleDraft ? visibleDraft.tweaks : ts.tweaks,
    visibleDraft?.runId
  )
  const activeAssetPreview = visibleDraft ? draftAssetPreview : assetPreview
  const activeAssetPreviewRef = useRef<DesignAssetPreviewTicket | null>(activeAssetPreview)
  activeAssetPreviewRef.current = activeAssetPreview

  const queryCanvasRpc = useCallback(
    async <T,>(
      type: string,
      payload: Record<string, unknown>,
      timeoutMs = 1500
    ): Promise<T | null> => {
      const bridge = activeAssetPreviewRef.current
      const win = iframeRef.current?.contentWindow
      if (!bridge || !win) return null
      const requestId = uuid()
      return await new Promise<T | null>((resolve) => {
        const timer = setTimeout(() => {
          canvasRpcRef.current.delete(requestId)
          resolve(null)
        }, timeoutMs)
        canvasRpcRef.current.set(requestId, {
          resolve: (data) => resolve(data as T),
          reject: () => resolve(null),
          timer
        })
        win.postMessage(
          { type, previewInstanceId: bridge.previewInstanceId, requestId, ...payload },
          bridge.origin
        )
      })
    },
    []
  )

  const packageVersion = ts.artifactPackage?.version ?? null
  const currentSession = currentSessionId ? getDesignSessionClient().get(currentSessionId) : undefined
  const hasPendingGateMessage = currentSession?.state.messages.some(
    (message) => message.errorCode === "design-gate-pending"
  ) ?? false
  useEffect(() => {
    const client = getDesignSessionClient()
    const projectionSessionId = currentSessionId ?? goalDraftSessionId
    if (!projectionSessionId) {
      setDesignGoalProjection(null)
      return
    }
    let cancelled = false
    const applySnapshot = (): boolean => {
      const snapshot = client.get(projectionSessionId)
      if (snapshot?.goal === undefined) return false
      if (!cancelled) setDesignGoalProjection(snapshot.goal ?? null)
      return true
    }
    const loadInitial = async () => {
      if (applySnapshot()) return
      try {
        const projection = await client.getGoalState(projectionSessionId)
        if (!cancelled) setDesignGoalProjection(projection)
      } catch {
        if (!cancelled) setDesignGoalProjection(null)
      }
    }
    void loadInitial()
    const unsubscribe = client.subscribe(() => {
      applySnapshot()
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [currentSessionId, goalDraftSessionId])
  useEffect(() => {
    if (currentSessionId) setGoalDraftSessionId(null)
  }, [currentSessionId])
  useEffect(() => {
    const listener = window.api.design.sessions.onCanvasPreviewMode
    if (!listener) return
    const unsubscribe = listener((event) => {
      if (event.sessionId !== currentSessionIdRef.current) return
      if (event.mode === "editor") {
        setCanvasMode("editor")
        return
      }
      void getDesignSessionClient().flushCanvas(event.sessionId)
        .then(() => setCanvasMode("preview"))
        .catch((error) => showToast(`编辑尚未保存：${String(error)}`))
    })
    return unsubscribe
  }, [showToast])
  useEffect(() => {
    if (
      !currentSessionId ||
      gateCheckpoint ||
      (!hasPendingGateMessage && currentSession?.state.generationState !== "error")
    )
      return
    let cancelled = false
    const loadPendingGate = async () => {
      try {
        const checkpoints = await Promise.all([
          getDesignSessionClient().getGateCheckpoint(currentSessionId, "stage-minus-one"),
          getDesignSessionClient().getGateCheckpoint(currentSessionId, "stage-two")
        ])
        if (cancelled) return
        const pending = checkpoints.find((item) => item?.status === "pending") ?? null
        setGateCheckpoint(pending)
        if (pending?.answer && typeof pending.answer === "object" && !Array.isArray(pending.answer)) {
          const answer = pending.answer as Record<string, unknown>
          const value = pending.stage === "stage-two" ? answer.pages : answer.mode
          if (typeof value === "string" || Array.isArray(value))
            setGateAnswers({ [pending.stage === "stage-two" ? "pages" : "output_mode"]: value as string | string[] })
        }
      } catch {
        if (!cancelled) setGateCheckpoint(null)
      }
    }
    void loadPendingGate()
    return () => { cancelled = true }
  }, [currentSessionId, currentSession?.seq, currentSession?.state.generationState, hasPendingGateMessage, gateCheckpoint])
  const ticketBacked = Boolean(ts.artifactPackage || ts.assetBackedPreview || currentSession?.route)
  const hasDraftPreview = Boolean(visibleDraft)
  const hasArtifactHtml = Boolean(ts.html.trim())
  useEffect(() => {
    if (!currentSessionId || !ticketBacked || hasDraftPreview || !hasArtifactHtml) {
      setAssetPreview(null)
      return
    }
    let cancelled = false
    let acquiredToken: string | null = null
    setAssetPreview(null)
    void window.api.design
      .acquirePreviewUrl(
        currentSessionId,
        "canvas",
        undefined,
        ts.activeVariationId === "a" || ts.activeVariationId === "b" ? ts.activeVariationId : null,
        target.kind === "session" ? target.transientNavigation?.search : undefined,
        target.kind === "session" ? target.transientNavigation?.hash : undefined
      )
      .then((result) => {
        if (cancelled) {
          if (result.ticket?.token) {
            void window.api.design.releasePreviewUrl(result.ticket.token).catch(() => undefined)
          }
          return
        }
        if (result.success && result.ticket) {
          acquiredToken = result.ticket.token
          setAssetPreview(result.ticket)
        } else {
          showToast(result.error || "无法加载设计资源预览")
        }
      })
      .catch((err) => {
        if (!cancelled) showToast(err instanceof Error ? err.message : "无法加载设计资源预览")
      })
    return () => {
      cancelled = true
      if (acquiredToken) {
        void window.api.design.releasePreviewUrl(acquiredToken).catch(() => undefined)
      }
      setAssetPreview(null)
    }
  }, [
    currentSessionId,
    packageVersion,
    ticketBacked,
    ts.reloadKey,
    ts.activeVariationId,
    workspacePath,
    hasDraftPreview,
    hasArtifactHtml,
    assetTicketNonce,
    showToast,
    target
  ])

  const draftRunId = visibleDraft?.runId ?? null
  useEffect(() => {
    // Ask the host for a ticket for every draft. Ordinary single-file drafts
    // will safely fall back to the existing srcDoc path, while a private
    // group-stage draft receives a scoped ticket that can load local assets.
    if (!currentSessionId || !draftRunId) {
      setDraftAssetPreview(null)
      return
    }
    let cancelled = false
    let acquiredToken: string | null = null
    setDraftAssetPreview(null)
    void window.api.design
      .acquirePreviewUrl(currentSessionId, "draft", draftRunId)
      .then((result) => {
        if (cancelled) {
          if (result.ticket?.token) {
            void window.api.design.releasePreviewUrl(result.ticket.token).catch(() => undefined)
          }
          return
        }
        if (result.success && result.ticket) {
          acquiredToken = result.ticket.token
          setDraftAssetPreview(result.ticket)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      if (acquiredToken) {
        void window.api.design.releasePreviewUrl(acquiredToken).catch(() => undefined)
      }
      setDraftAssetPreview(null)
    }
  }, [currentSessionId, packageVersion, draftRunId, workspacePath, draftTicketNonce])

  useEffect(() => {
    setResolvedAnnotations(null)
    for (const [reqId, waiter] of canvasRpcRef.current.entries()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error("preview changed"))
      canvasRpcRef.current.delete(reqId)
    }
  }, [activeAssetPreview?.previewInstanceId])

  // ── Per-tab derived values (all read from ts) ────────────────
  const inputValue = ts.inputValue
  const tweaksOn = ts.tweaksOn
  const activeMode = visibleDraft || ts.generationState === "generating" ? null : ts.activeMode
  activeModeRef.current = activeMode
  const zoom = ts.zoom
  useEffect(() => {
    const container = canvasContainer
    if (!container) return
    const measure = () => {
      const width = container.clientWidth
      const height = container.clientHeight
      if (!width || !height) return
      setPreviewSize((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height }
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [canvasContainer])
  const selectedDesignSystem =
    designSystems.find((system) => system.id === ts.selectedDesignSystemId) ?? null
  const setTweaksOn = (val: boolean | ((v: boolean) => boolean)) =>
    updateTs(activeTabId, (prev) => ({
      tweaksOn: typeof val === "function" ? val(prev.tweaksOn) : val
    }))
  const setActiveMode = (val: TabState["activeMode"]) => {
    void directEditor
      .flush()
      .then(() =>
        updateTs(activeTabId, (prev) => ({
          activeMode: visibleDraft || prev.generationState === "generating" ? null : val,
          draftDrawNote: val === "draw" ? prev.draftDrawNote : null
        }))
      )
      .catch((error) => showToast(`编辑尚未保存：${String(error)}`))
  }
  const setZoom = (val: number | ((v: number) => number)) =>
    updateTs(activeTabId, (prev) => ({ zoom: typeof val === "function" ? val(prev.zoom) : val }))

  // ── helpers ──────────────────────────────────────────────

  useEffect(() => () => disposePreparedDesignPreviews(), [])

  const updateTs = useCallback(
    (
      tabId: string,
      patch: Partial<TabState> | ((prev: TabState) => Partial<TabState>),
      meta?: Partial<SessionMeta>,
      render = true,
      throwOnPersistFailure = false
    ) => {
      const current = tabStatesRef.current[tabId] ?? makeTabState()
      const updates = typeof patch === "function" ? patch(current) : patch
      if (
        (
          [
            "inputValue",
            "attachedImage",
            "attachedPageAssets",
            "attachedCanvasImages",
            "attachedFiles",
            "codeContext",
            "selectedSkill",
            "selectedModelId"
          ] as const
        ).some((key) => key in updates && updates[key] !== current[key])
      )
        composerRevisionRef.current++
      if (updates.inputValue !== undefined && updates.inputValue !== current.inputValue)
        unsavedInputRevisionRef.current = ++inputRevisionRef.current
      const next = { ...tabStatesRef.current, [tabId]: { ...current, ...updates } }
      tabStatesRef.current = next
      if (draft) {
        draft.state = next[tabId]
        draft.dirty = true
      }
      if (render) setTabStates(next)
      const id = currentSessionIdRef.current
      if (id) {
        const inputRevision =
          updates.inputValue === undefined ? null : unsavedInputRevisionRef.current
        const persistence = getDesignSessionClient()
          .patch(id, updates, meta)
          .then(() => {
            if (inputRevision !== null && unsavedInputRevisionRef.current === inputRevision)
              unsavedInputRevisionRef.current = null
          })
        if (throwOnPersistFailure) return persistence
        void persistence.catch((error) => {
            const message = (error instanceof Error ? error.message : String(error)).replace(
              /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
              ""
            )
            showToast(`保存设计失败：${message}`)
          })
      }
      return Promise.resolve()
    },
    [showToast, draft]
  )

  const designFileJobScope: FileJobScope | null = currentSessionId
    ? { kind: "design", designSessionId: currentSessionId, workspacePath }
    : draft
      ? { kind: "design-draft", draftId: draft.draftId, workspacePath: draft.workspaceParentPath ?? null }
      : null
  const designFileJobs = useComposerFileJobs({
    scope: designFileJobScope,
    key: currentSessionId ? `design:${currentSessionId}` : draft ? `design-draft:${draft.draftId}` : "design:none",
    context: () => ({ modelId: tabStatesRef.current[activeTabId]?.selectedModelId ?? undefined,
      userTextChars: tabStatesRef.current[activeTabId]?.inputValue.length ?? 0 }),
    budget: () => {
      const files = tabStatesRef.current[activeTabId]?.attachedFiles ?? []
      return {
        count: files.length,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
        chars: files.reduce((sum, file) => sum + file.content.length, 0),
        images: files.reduce((sum, file) => sum + (file.image ? 1 : file.embeddedImages?.length ?? 0), 0),
        jobIds: files.flatMap(file => {
          const id = fileJobId(file)
          return id ? [id] : []
        }),
        ...draftFigureBudget(files, false)
      }
    },
    holds: ticket => (tabStatesRef.current[activeTabId]?.attachedFiles ?? []).some(file => fileJobId(file) === ticket.attachmentId),
    retract: (id) => updateTs(activeTabId, previous => ({ attachedFiles: (previous.attachedFiles ?? []).filter(file => fileJobId(file) !== id) })),
    publish: async (_file, insert) => {
      await updateTs(
        activeTabId,
        previous => ({ attachedFiles: insert(previous.attachedFiles ?? []) }),
        undefined,
        true,
        true
      )
    },
    onError: (_id, error) => showToast(error.message),
    validate: (file) => {
      if (!file.filename || file.content.length > DEFAULT_ATTACHMENT_BUDGET_POLICY.maxTextChars)
        throw new Error(`附件正文超过 ${DEFAULT_ATTACHMENT_BUDGET_POLICY.maxTextChars.toLocaleString()} 字符上限`)
    },
    policy: DEFAULT_ATTACHMENT_BUDGET_POLICY
  })

  const setInputValue = useCallback(
    (value: string) => {
      const previous = tabStatesRef.current[activeTabId]?.inputValue ?? ""
      // The native textarea keeps its caret/undo state. Only input-dependent UI
      // (send availability and slash search) needs a full workspace render.
      const render =
        Boolean(previous.trim()) !== Boolean(value.trim()) ||
        previous.match(/^\/(\S*)$/)?.[1] !== value.match(/^\/(\S*)$/)?.[1]
      updateTs(activeTabId, { inputValue: value }, undefined, render)
    },
    [activeTabId, updateTs]
  )

  useLayoutEffect(() => {
    const input = composerRef.current
    const value = tabStatesRef.current[activeTabId]?.inputValue ?? ""
    // External updates (send, skill selection, restore or session switch) still
    // synchronize the field, without assigning .value on ordinary keystrokes.
    if (input && input.value !== value) input.value = value
  })

  const commitArtifactSave = useCallback(
    (save: PendingArtifactSave, apply: (tabId: string, patch: Partial<TabState> | ((prev: TabState) => Partial<TabState>)) => void = (tabId, patch) => {
      void updateTs(tabId, patch)
    }) => {
      const saves = artifactSaves.current
      const previous = saves.get(save.artifactId)
      const promise = (previous?.promise.catch(() => undefined) ?? Promise.resolve()).then(() =>
        flushPendingArtifactSave(save, apply)
      )
      saves.set(save.artifactId, { save, promise })
      void promise.then(
        () => {
          if (saves.get(save.artifactId)?.promise === promise) saves.delete(save.artifactId)
        },
        () => {
          // Keep failed saves available for a barrier retry.
        }
      )
      return promise
    },
    [updateTs]
  )

  const scheduleArtifactSave = useCallback(
    (pendingSave: PendingArtifactSave) => {
      if (requirementEntry && !requirementEntry.preserveDesignWorkspace) return
      pendingArtifactSaveRef.current = pendingSave
      if (artifactSaveTimerRef.current) clearTimeout(artifactSaveTimerRef.current)
      artifactSaveTimerRef.current = setTimeout(() => {
        const save = pendingArtifactSaveRef.current
        pendingArtifactSaveRef.current = null
        artifactSaveTimerRef.current = null
        if (save) void commitArtifactSave(save).catch((error) => showToast(String(error)))
      }, 350)
    },
    [commitArtifactSave, requirementEntry, showToast]
  )

  const localUiFrame = useRef<number | null>(null)
  const localUiTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const localUiPending = useRef<{ id: string; patch: Partial<TabState> } | null>(null)
  const flushLocalUi = useCallback(async (sessionId?: string) => {
    const pending = localUiPending.current
    if (!pending || (sessionId && pending.id !== sessionId)) return
    if (localUiTimer.current) clearTimeout(localUiTimer.current)
    localUiTimer.current = null
    localUiPending.current = null
    try {
      await getDesignSessionClient().patch(pending.id, pending.patch)
    } catch (error) {
      if (currentSessionIdRef.current === pending.id) {
        const next = localUiPending.current as typeof pending | null
        localUiPending.current = {
          id: pending.id,
          patch: { ...pending.patch, ...(next?.id === pending.id && next.patch) }
        }
      }
      throw error
    }
  }, [])
  const flushLocalUiInBackground = useCallback(() => {
    void flushLocalUi().catch((error) => showToast(String(error)))
  }, [flushLocalUi, showToast])
  const updateLocalUi = useCallback(
    (patch: Partial<TabState>, persist = false) => {
      const tabId = activeTabIdRef.current
      const previous = tabStatesRef.current[tabId]
      if (
        !previous ||
        Object.entries(patch).every(([key, value]) => previous[key as keyof TabState] === value)
      )
        return
      tabStatesRef.current = { ...tabStatesRef.current, [tabId]: { ...previous, ...patch } }
      if (localUiFrame.current === null)
        localUiFrame.current = requestAnimationFrame(() => {
          localUiFrame.current = null
          setTabStates(tabStatesRef.current)
        })
      const id = currentSessionIdRef.current
      if (persist && id) {
        if (localUiPending.current?.id !== id) flushLocalUiInBackground()
        localUiPending.current = { id, patch: { ...localUiPending.current?.patch, ...patch } }
        if (localUiTimer.current) clearTimeout(localUiTimer.current)
        localUiTimer.current = setTimeout(flushLocalUiInBackground, 500)
      }
    },
    [flushLocalUiInBackground]
  )
  useEffect(() => {
    const flush = flushLocalUiInBackground
    window.addEventListener("pagehide", flush)
    return () => {
      window.removeEventListener("pagehide", flush)
      flushLocalUiInBackground()
      if (localUiFrame.current !== null) cancelAnimationFrame(localUiFrame.current)
      localUiFrame.current = null
    }
  }, [currentSessionId, flushLocalUiInBackground])

  const directEditor = useDesignDirectEdit({
    id: currentSessionId,
    active: (activeMode === "edit" || activeMode === "move") && !sessionOpening,
    mode: activeMode === "move" ? "move" : "edit",
    html: ts.html,
    revision: ts.artifactRevision ?? 0,
    tweakRevision: ts.tweaks?.revision,
    variationId: ts.activeVariationId,
    iframe: iframeRef,
    crossOriginBridge:
      !visibleDraft && activeAssetPreview
        ? {
            origin: activeAssetPreview.origin,
            previewInstanceId: activeAssetPreview.previewInstanceId
          }
        : null,
    onSelect: (selectedElement) => updateLocalUi({ selectedElement }),
    onError: showToast
  })

  useEffect(() => {
    return () => {
      if (artifactSaveTimerRef.current) clearTimeout(artifactSaveTimerRef.current)
      artifactSaveTimerRef.current = null
      const save = pendingArtifactSaveRef.current
      if (save) void commitArtifactSave(save, () => undefined).catch(console.warn)
      pendingArtifactSaveRef.current = null
    }
  }, [commitArtifactSave])

  const updatePreviewScrollState = useCallback(
    (iframeX?: number, iframeY?: number) => {
      const state = tabStatesRef.current[activeTabIdRef.current]
      const scale = Math.max((state?.zoom ?? 100) / 100, 0.25)
      const wrapperX = (previewScrollRef.current?.scrollLeft ?? 0) / scale
      const wrapperY = (previewScrollRef.current?.scrollTop ?? 0) / scale
      const innerX =
        iframeX ??
        (activeAssetPreviewRef.current
          ? iframeInnerScrollRef.current.x
          : (iframeRef.current?.contentWindow?.scrollX ?? 0))
      const innerY =
        iframeY ??
        (activeAssetPreviewRef.current
          ? iframeInnerScrollRef.current.y
          : (iframeRef.current?.contentWindow?.scrollY ?? 0))
      updateLocalUi(
        {
          iframeScrollX: wrapperX + innerX,
          iframeScrollY: wrapperY + innerY
        },
        true
      )
    },
    [updateLocalUi]
  )

  const updatePreviewContentSize = useCallback(
    (width: number, height: number) => {
      const nextWidth = Math.max(0, Math.ceil(width || 0))
      const nextHeight = Math.max(0, Math.ceil(height || 0))
      const state = tabStatesRef.current[activeTabIdRef.current]
      if (
        state &&
        Math.abs((state.iframeContentWidth || 0) - nextWidth) < 1 &&
        Math.abs((state.iframeContentHeight || 0) - nextHeight) < 1
      ) {
        return
      }
      updateLocalUi({
        iframeContentWidth: nextWidth,
        iframeContentHeight: nextHeight
      })
    },
    [updateLocalUi]
  )

  const loadAvailableSkills = useCallback(async (): Promise<void> => {
    setSkillsLoading(true)
    setSkillsError(null)
    try {
      const pluginSkillsPromise =
        typeof window.api.skills.listPlugins === "function"
          ? window.api.skills.listPlugins()
          : Promise.resolve([])

      const templatesPromise =
        typeof window.api.design.listTemplates === "function"
          ? window.api.design.listTemplates()
          : Promise.resolve([])
      const [skills, pluginSkills, disabledList, templates] = await Promise.all([
        window.api.skills.list(),
        pluginSkillsPromise,
        window.api.skills.getDisabled(),
        templatesPromise
      ])
      const disabledSet = new Set(disabledList.map((name) => name.trim().toLowerCase()))
      const enabledSkills = skills.filter(
        (skill) =>
          (skill.source === "project" || skill.source === "user") &&
          !disabledSet.has(skill.name.trim().toLowerCase())
      )
      const seen = new Set(enabledSkills.map((skill) => skill.name))
      const merged = [...enabledSkills, ...pluginSkills.filter((skill) => !seen.has(skill.name))]
      setAllSkills(
        [
          ...templates.map((template) => ({
            name: template.name,
            description: template.description,
            path: template.path,
            source: "template" as const,
            designSystemKey: template.designSystemKey,
            mode: template.mode,
            platform: template.platform,
            scenario: template.scenario
          })),
          ...merged
            .map((skill) => ({
              name: skill.name,
              description: skill.description,
              path: skill.path
            }))
            .map((skill) => ({ ...skill, source: "skill" as const }))
        ].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
      )
      setSkillsLoaded(true)
    } catch (error) {
      setSkillsLoaded(true)
      setSkillsError(error instanceof Error ? error.message : "技能列表加载失败")
    } finally {
      setSkillsLoading(false)
    }
  }, [])

  const loadDesignSystems = useCallback(async (): Promise<void> => {
    try {
      const systems = await window.api.design.listSystems()
      setDesignSystems(systems)
      const selected = draft?.state.selectedDesignSystemId
      if (
        selected &&
        !systems.some((system) => system.id === selected && !system.removedFromPicker)
      ) {
        showToast("所选设计系统已失效，请重新选择")
        updateTs(activeTabId, { selectedDesignSystemId: null })
      }
    } catch {
      setDesignSystems([])
    }
  }, [draft, showToast, updateTs, activeTabId])

  const refreshMarketAssets = useCallback(() => {
    void loadDesignSystems()
    void loadAvailableSkills()
    setCatalogRevision((prev) => prev + 1)
  }, [loadAvailableSkills, loadDesignSystems])

  const loadDesignModels = useCallback(async (): Promise<ModelOption[]> => {
    const catalog = await window.api.models.getCatalog?.()
    const models = catalog?.models ?? (await window.api.models.list())
    setDefaultModelId(catalog?.defaultModelId ?? "")
    const options = models.map((model) => ({
      id: model.id,
      name: model.name,
      model: model.model,
      available: model.available,
      selectable: model.selectable,
      inputModalities: model.inputModalities
    }))
    setAvailableModels(options)
    return options
  }, [])

  // ── Fetch available model configs on mount ────────────────
  useEffect(() => {
    void loadDesignModels()
    void loadModels()
    void loadProviders()
    return window.api.models.onChanged?.(() => void loadDesignModels())
  }, [loadDesignModels, loadModels, loadProviders])

  useEffect(() => {
    if (!currentSessionId || sessionOpening || !ts.canvas || ts.selectedModelId !== null) return
    const options = availableModels.filter((model) => model.available === true)
    const candidate =
      findDesignCatalogModel(options, getLastModelId()) ??
      findDesignCatalogModel(options, defaultModelId) ??
      options[0]
    if (!candidate) return
    const id = currentSessionId
    void getDesignSessionClient()
      .seedCanvasModel(
        id,
        candidate.id,
        () =>
          currentSessionIdRef.current === id &&
          tabStatesRef.current[activeTabId]?.selectedModelId === null
      )
      .catch(console.error)
  }, [
    activeTabId,
    availableModels,
    currentSessionId,
    defaultModelId,
    sessionOpening,
    ts.canvas,
    ts.selectedModelId
  ])

  // ── Fetch available skills on mount ───────────────────────
  useEffect(() => {
    void loadAvailableSkills()
  }, [loadAvailableSkills])

  useEffect(() => {
    void loadDesignSystems()
  }, [loadDesignSystems])

  const flushBeforeNavigation = useCallback(
    async (scope: "edits" | "all" = "all") => {
      try {
        if (tabStatesRef.current[activeTabId]?.canvas) {
          await getDesignSessionClient().flushCanvas()
          return true
        }
        await directEditor.flush(scope)
        await tweakEditor.flush()
        return true
      } catch (error) {
        showToast(`编辑尚未保存：${String(error)}`)
        return false
      }
    },
    [activeTabId, directEditor.flush, tweakEditor.flush, showToast]
  )

  const handleSelectWorkspace = useCallback(async () => {
    setWorkspaceLoading(true)
    try {
      const id = currentSessionIdRef.current
      const epoch = sessionEpochRef.current
      const isCurrent = () =>
        sessionEpochRef.current === epoch && currentSessionIdRef.current === id
      if (!(await flushBeforeNavigation()) || !isCurrent()) return
      const client = getDesignSessionClient()
      const snapshot = id ? client.get(id) : undefined
      const selectedPath = (
        await window.api.file.selectDirectory({
          title: id ? "选择设计目录的存放位置" : "选择新设计的存放位置"
        })
      ).filePaths[0]
      if (!selectedPath || !isCurrent()) return
      if (!id) {
        cancelImports()
        updateDraft({ workspaceParentPath: selectedPath })
        return
      }
      if (!snapshot) throw new Error("设计会话尚未就绪")
      cancelImports()
      const updated = await client.setWorkspace(id, selectedPath, snapshot.workspaceRevision ?? 0)
      if (updated.workspacePath) {
        const canvasFile = (root: string | null) => root && `${root}/.cmb-design/${id}/canvas.json`
        const before = snapshot.state.canvas
          ? canvasFile(snapshot.workspacePath)
          : snapshot.state.artifactPath
        const after = updated.state.canvas
          ? canvasFile(updated.workspacePath)
          : updated.state.artifactPath
        await updateRequirementDesignWorkspace(
          id,
          updated.workspacePath,
          before && after ? { before, after } : undefined
        )
      }
      if (!isCurrent()) return
      setWorkspacePath(updated.workspacePath)
      showToast(`工作目录已切换：${getPathName(updated.workspacePath ?? selectedPath)}`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : "选择工作目录失败")
    } finally {
      setWorkspaceLoading(false)
    }
  }, [cancelImports, showToast, flushBeforeNavigation, updateDraft])

  // ── Keep refs in sync ────────────────────────────────────
  useEffect(() => {
    activeTabIdRef.current = activeTabId
  }, [activeTabId])
  useEffect(() => {
    const messageList = messageListRef.current
    if (!messageList) return
    const frameId = window.requestAnimationFrame(() => {
      messageList.scrollTop = messageList.scrollHeight
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [ts.messages, ts.generationState])
  useEffect(() => {
    if (!currentSessionId) return
    const id = currentSessionId
    setSessionOpening(true)
    setSessionLoadError(null)
    setDeniedPreviewPath(null)
    const client = getDesignSessionClient()
    let disposed = false
    let appliedSeq = -1
    let sourceHtml: string | undefined
    let preparedSourceHtml: string | undefined
    let initial = true
    const applySnapshot = () => {
      const snapshot = client.get(id)
      if (disposed || currentSessionIdRef.current !== id || !snapshot || snapshot.seq <= appliedSeq)
        return
      appliedSeq = snapshot.seq
      const previous = tabStatesRef.current[SINGLE_DESIGN_TAB_ID] ?? makeTabState()
      let state = { ...makeTabState(), ...snapshot.state }
      const htmlChanged = sourceHtml !== snapshot.state.html
      const isPackageSnapshot = Boolean(
        snapshot.state.artifactPackage || snapshot.state.assetBackedPreview
      )
      if (!isPackageSnapshot && htmlChanged && state.html) {
        // Prepare dependencies before mounting the final document: business scripts run once.
        state.html = initial ? "" : previous.html
        state.variations = initial ? [] : previous.variations
        state.reloadKey = previous.reloadKey
        if (!initial && previous.draftPreview && !snapshot.state.draftPreview)
          state.draftPreview = previous.draftPreview
      } else if (!isPackageSnapshot && !initial) {
        state.html = previous.html
        state.variations = previous.variations
        state.reloadKey = previous.reloadKey
      }
      if (
        isPackageSnapshot &&
        !snapshot.state.artifactPackage &&
        !initial &&
        preparedSourceHtml === snapshot.state.html
      ) {
        state.variations = previous.variations
        state.activeVariationId = snapshot.state.activeVariationId ?? previous.activeVariationId
      }
      if (snapshot.state.html && preparedSourceHtml !== snapshot.state.html) {
        // A source revision is visible only when its matching prepared document is ready.
        if (isPackageSnapshot) {
          preparedSourceHtml = snapshot.state.html
          state = hydrateTabStateHtml(state, snapshot.state.html)
          state.draftPreview = snapshot.state.draftPreview ?? null
          state.tweaks = snapshot.state.tweaks
        } else {
          state.artifactRevision = previous.artifactRevision
          state.appliedPatch = previous.appliedPatch
        }
      }
      const submission = pendingSendRef.current
      const accepted =
        submission?.sessionId === id &&
        !submission.accepted &&
        snapshot.state.messages.some(
          (message) => message.role === "user" && message.id === submission.requestId
        )
      if (accepted) {
        submission.accepted = true
        if (inputRevisionRef.current !== submission.inputRevision)
          state.inputValue = previous.inputValue
        else unsavedInputRevisionRef.current = null
      } else if (
        unsavedInputRevisionRef.current !== null ||
        previous.inputValue ||
        (!initial && !["error", "cancelled", "interrupted"].includes(state.generationState))
      ) {
        state.inputValue = previous.inputValue
      }
      if (!initial) {
        state.zoom = previous.zoom
        state.activeMode = previous.activeMode
        state.selectedElement = previous.selectedElement
        state.iframeScrollX = previous.iframeScrollX
        state.iframeScrollY = previous.iframeScrollY
        state.iframeContentWidth = previous.iframeContentWidth
        state.iframeContentHeight = previous.iframeContentHeight
      }
      sourceHtml = snapshot.state.html
      setWorkspacePath(snapshot.workspacePath)
      setWorkspaceNeedsMigration(
        Boolean(snapshot.workspacePath && !snapshot.workspacePolicyVersion)
      )
      initial = false
      tabStatesRef.current = { [SINGLE_DESIGN_TAB_ID]: state }
      setTabStates(tabStatesRef.current)
      client.markRead(id, snapshot.seq)
      if (!isPackageSnapshot && htmlChanged && snapshot.state.html) {
        const raw = snapshot.state.html
        const reuseCaptureResources =
          snapshot.state.sourceInfo?.kind === "import_url" &&
          snapshot.state.appliedPatch?.mode === "live"
        void prepareDesignPreview(raw, state.artifactPath ?? "", reuseCaptureResources, {
          onAccessDenied: (deniedPath) => {
            if (!disposed && currentSessionIdRef.current === id) {
              setDeniedPreviewPath((prev) => prev ?? deniedPath)
            }
          }
        })
          .then((html) => {
            if (
              disposed ||
              currentSessionIdRef.current !== id ||
              client.get(id)?.state.html !== raw
            )
              return
            const latest = tabStatesRef.current[SINGLE_DESIGN_TAB_ID]
            const committed = client.get(id)!.state
            const hydrated = hydrateTabStateHtml(
              {
                ...latest,
                artifactRevision: committed.artifactRevision,
                appliedPatch: committed.appliedPatch
              },
              html
            )
            preparedSourceHtml = raw
            hydrated.draftPreview = client.get(id)?.state.draftPreview ?? null
            hydrated.tweaks = client.get(id)?.state.tweaks
            const savedVariations = client.get(id)?.state.variations
            if (savedVariations?.length) hydrated.variations = savedVariations
            tabStatesRef.current = { [SINGLE_DESIGN_TAB_ID]: hydrated }
            setTabStates(tabStatesRef.current)
          })
          .catch((error) => {
            console.warn("[Design] Preview hydration failed", error)
            if (
              !disposed &&
              currentSessionIdRef.current === id &&
              client.get(id)?.state.html === raw
            )
              setSessionLoadError(error instanceof Error ? error.message : String(error))
          })
      }
    }
    const unsubscribe = client.subscribe(applySnapshot)
    void client
      .open(id)
      .then(() => {
        applySnapshot()
        if (!disposed) setSessionOpening(false)
      })
      .catch((error) => {
        if (!disposed) {
          setSessionLoadError(error instanceof Error ? error.message : String(error))
          // 加载失败也必须结束恢复态，否则页面会一直显示“正在恢复设计记录”。
          setSessionOpening(false)
        }
      })
    return () => {
      disposed = true
      unsubscribe()
      client.close(id)
    }
  }, [currentSessionId, openAttempt, showToast])

  const flushArtifactEdits = useCallback(() => {
    if (artifactSaveTimerRef.current) clearTimeout(artifactSaveTimerRef.current)
    artifactSaveTimerRef.current = null
    const save = pendingArtifactSaveRef.current
    pendingArtifactSaveRef.current = null
    return save ? commitArtifactSave(save) : Promise.resolve()
  }, [commitArtifactSave])

  const saveWorkspace = useCallback(
    async (scope: "edits" | "all" = "all") => {
      if (!(await flushBeforeNavigation(scope))) return false
      await flushArtifactEdits()
      const id = currentSessionIdRef.current
      if (id) {
        await flushLocalUi(id)
        for (const { save, promise } of [...artifactSaves.current.values()]) {
          try {
            await promise
          } catch {
            await commitArtifactSave(save)
          }
        }
        const client = getDesignSessionClient()
        await (scope === "edits" ? client.flushEdits(id) : client.flush(id))
        // A debounced input patch may already have rejected before navigation.
        const revision = unsavedInputRevisionRef.current
        if (revision !== null) {
          await Promise.all([
            client.patch(id, { inputValue: tabStatesRef.current[activeTabId].inputValue }),
            client.flushEdits(id)
          ])
          if (unsavedInputRevisionRef.current === revision) unsavedInputRevisionRef.current = null
        }
      }
      return true
    },
    [activeTabId, flushBeforeNavigation, flushArtifactEdits, flushLocalUi, commitArtifactSave]
  )

  useLayoutEffect(() =>
    registerDesignGuard(async () => {
      if (attachmentLoadingRef.current) {
        showToast("正在读取附件，请稍候")
        return false
      }
      if (!(await saveWorkspace("edits"))) return false
      const local = localImportRef.current
      const pixso = pixsoImportRef.current
      const fig = figJobRef.current
      const conversion = conversionRef.current
      if (local || pixso || fig || conversion || browserImport.active()) {
        if (!(await confirmLeavingDesignImport())) return false
        const canvas = window.api.design.canvas
        await browserImport.cancelAndWait()
        if (local) {
          if (local.canvasJob) await canvas.cancelDomImport({ jobId: local.canvasJob.id })
          await window.api.design.cancelImportPackage(local.stageId ?? local.requestId)
          cancelLocalImport(true)
        }
        if (pixso) {
          await canvas.cancelJob({ jobId: pixso.id })
          cancelPixsoImport(false)
        }
        if (fig) {
          await canvas.cancelJob({ jobId: fig.id })
          clearFigImport(false)
        }
        if (conversion) {
          await canvas.cancelDomImport({ jobId: conversion.id })
          cancelConversion(true)
        }
      }
      return true
    })
  )

  const createSession = useCallback(
    async (
      metaPatch?: Partial<SessionMeta>,
      options?: {
        designSystemId?: string | null
        creationSelection?: DesignCreationSelection
        /** 从需求入口创建设计时预填需求描述。 */
        groupId?: string | null
        initialInputValue?: string
        initialAttachedFiles?: FileAttachment[]
        outputMode?: DesignOutputMode
        canvasPlanningProfile?: CanvasPlanningProfile
        workspaceParentPath?: string
        requirementWorkspace?: DesignRequirementWorkspace
        telemetryContext?: {
          entrySurface?: string
          requirementId?: string
          requirementAttribution?: "local_requirement" | "requirement_space" | "independent"
        }
        activate?: boolean
      }
    ): Promise<DesignSessionSnapshot> => {
      await flushArtifactEdits()
      const id = `ds_${crypto.randomUUID().replaceAll("-", "")}`
      const session = defaultSession()
      const designSystemId = options?.designSystemId ?? null
      const selectedForSession = designSystemId
        ? (designSystems.find((system) => system.id === designSystemId) ?? null)
        : null
      session.tabStates[SINGLE_DESIGN_TAB_ID] = {
        ...session.tabStates[SINGLE_DESIGN_TAB_ID],
        selectedDesignSystemId: selectedForSession?.id ?? null,
        creationSelection: options?.creationSelection ?? null,
        outputMode: options?.creationSelection?.outputMode ?? options?.outputMode ?? "html",
        canvasPlanningProfile: options?.canvasPlanningProfile,
        attachedFiles:
          options?.initialAttachedFiles ??
          (options?.creationSelection?.requirement.attachment
            ? [options.creationSelection.requirement.attachment]
            : null),
        // 普通新建设计保持空输入；需求入口可直接带入设计提示词。
        inputValue: options?.initialInputValue ?? ""
      }
      const meta: SessionMeta = {
        id,
        title: metaPatch?.title ?? "新设计",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        kind: metaPatch?.kind ?? "prompt",
        sourceLabel: metaPatch?.sourceLabel,
        designSystemId: selectedForSession?.id ?? null,
        designSystemName: selectedForSession?.name ?? null,
        designSystemCategory: selectedForSession?.category ?? null
      }
      const snapshot = await getDesignSessionClient().create({
        id,
        meta,
        groupId: options?.groupId,
        state: session.tabStates[SINGLE_DESIGN_TAB_ID],
        ...(options?.requirementWorkspace
          ? { requirementWorkspace: options.requirementWorkspace }
          : { workspaceParentPath: options?.workspaceParentPath }),
        ...(options?.telemetryContext ? { telemetryContext: options.telemetryContext } : {})
      })
      return snapshot
    },
    [designSystems, flushArtifactEdits]
  )

  const syncContextFilesToWorkspace = useCallback(
    async (
      options: {
        codeContext: Array<{ filename: string; content: string }> | null
        attachedFiles: FileAttachment[] | null
      },
      originSessionId: string,
      isCurrent: () => boolean
    ): Promise<DesignContextSyncResult> => {
      if (!isCurrent() || (!options.attachedFiles?.length && !options.codeContext?.length))
        return {}
      const client = getDesignSessionClient()
      const snapshot = client.get(originSessionId)
      const workspacePath = snapshot?.workspacePath
      if (!workspacePath) throw new Error("请先选择设计工作目录")
      const expectedWorkspaceRevision = snapshot.workspaceRevision
      const isSameWorkspace = () =>
        isCurrent() && client.get(originSessionId)?.workspaceRevision === expectedWorkspaceRevision

      const result: DesignContextSyncResult = {}

      if (options.attachedFiles && options.attachedFiles.length > 0) {
        const synced = await window.api.design.syncContextFiles({
          workspacePath,
          designSessionId: originSessionId,
          expectedWorkspaceRevision,
          kind: "attachments",
          files: options.attachedFiles.map((file) => ({
            filename: file.filename,
            ...(file.attachmentId && file.attachmentScope
              ? { attachmentId: file.attachmentId, attachmentScope: file.attachmentScope }
              : file.filePath ? { sourcePath: file.filePath } : {})
          }))
        })
        if (!isSameWorkspace()) throw new Error("设计工作目录已切换，请重试")
        if (!synced.success) {
          throw new Error(synced.error || "同步附件到工作目录失败")
        }
        result.attachmentsDir = synced.dirPath
        result.attachmentFiles = synced.files
      }

      if (options.codeContext && options.codeContext.length > 0) {
        const synced = await window.api.design.syncContextFiles({
          workspacePath,
          designSessionId: originSessionId,
          expectedWorkspaceRevision,
          kind: "code",
          files: options.codeContext.map((file) => ({
            filename: getPathName(file.filename) || file.filename,
            sourcePath: /[\\/]/.test(file.filename) ? file.filename : undefined,
            content: file.content
          }))
        })
        if (!isSameWorkspace()) throw new Error("设计工作目录已切换，请重试")
        if (!synced.success) {
          throw new Error(synced.error || "同步代码上下文到工作目录失败")
        }
        result.codeDir = synced.dirPath
        result.codeFiles = synced.files
      }

      return result
    },
    []
  )

  const applyImportedDesign = useCallback(
    async (options: {
      sessionId: string
      html: string
      artifactPath?: string
      assertCurrent?: () => void
      commit?: (seed: DesignSessionSeed) => Promise<DesignSessionSnapshot>
      createNew?: boolean
      preserveComposerDraft?: boolean
      preferredModelId?: string
      workspacePath?: string
      warnings?: string[]
      sourceInfo: DesignSourceInfo
      userMessage: string
      designSystemId?: string | null
    }) => {
      const tabId = SINGLE_DESIGN_TAB_ID
      const sessionAtStart = currentSessionIdRef.current
      const importWorkspace = options.workspacePath ?? workspacePath
      const storeKey = makeDesignArtifactId(options.sessionId, tabId)
      const baseImportedHtml = ensureEditMode(options.html)
      const importedHtml = options.designSystemId
        ? collapseVariationsToSingleArtifact(baseImportedHtml)
        : baseImportedHtml
      const variations = options.designSystemId ? [] : parseVariations(importedHtml)
      const importedDesignSystem = options.designSystemId
        ? (designSystems.find((system) => system.id === options.designSystemId) ?? null)
        : null
      const artifactMetadata = buildDesignArtifactMetadata({
        artifactId: storeKey,
        title: options.sourceInfo.label,
        prompt: options.userMessage,
        modelId: null,
        skill: null,
        designSystem: importedDesignSystem,
        sourceInfo: options.sourceInfo,
        html: importedHtml,
        variations
      })

      let artifactPath = options.artifactPath ?? null
      if (
        importWorkspace &&
        (artifactPath || !loadActiveRequirementDesignEntry(options.sessionId))
      ) {
        const saved = artifactPath
          ? await window.api.design.saveArtifactFile(
              artifactPath,
              importedHtml,
              importWorkspace,
              artifactMetadata as unknown as Record<string, unknown>
            )
          : await window.api.design.saveArtifact(
              storeKey,
              importedHtml,
              importWorkspace,
              artifactMetadata as unknown as Record<string, unknown>
            )
        if (!saved.success || !saved.filePath) throw new Error(saved.error || "保存导入页面失败")
        artifactPath = saved.filePath
      }
      const previewHtml = await prepareHtmlForSrcDoc(importedHtml, artifactPath)
      options.assertCurrent?.()
      if (!options.commit) await window.api.design.storeHtml(storeKey, importedHtml)
      options.assertCurrent?.()
      const prev = tabStatesRef.current[tabId] ?? makeTabState()
      const composerDraft = options.preserveComposerDraft
        ? {
            inputValue: prev.inputValue,
            attachedFiles: prev.attachedFiles,
            attachedImage: prev.attachedImage,
            codeContext: prev.codeContext,
            selectedSkill: prev.selectedSkill,
            selectedModelId: prev.selectedModelId
          }
        : {}
      const importedState: Partial<TabState> = {
        messages: [
          { role: "user" as const, content: options.userMessage },
          {
            role: "assistant" as const,
            content:
              "✓ 页面已还原，可直接用 Tweaks 编辑，后续追问会基于当前 HTML 继续迭代。" +
              (options.warnings?.length
                ? `\n\n抓取提示：\n${options.warnings.map((message) => `- ${message}`).join("\n")}`
                : "")
          }
        ],
        html: importedHtml,
        sourceInfo: options.sourceInfo,
        generationState: "done",
        questions: [],
        answers: {},
        originalPrompt: options.userMessage,
        rightTab: "design",
        variations,
        activeVariationId: variations[0]?.id ?? null,
        tweaksOn: true,
        activeMode: null,
        zoom: prev.zoom,
        inputValue: "",
        comments: [],
        draftComment: null,
        activeCommentId: null,
        drawStrokes: [],
        drawElementHints: [],
        drawNotes: [],
        draftDrawNote: null,
        drawToolMode: "draw",
        iframeScrollX: 0,
        iframeScrollY: 0,
        editModeAvailable: false,
        selectedElement: null,
        attachedImage: null,
        reloadKey: prev.reloadKey + 1,
        selectedSkill: null,
        selectedDesignSystemId: importedDesignSystem?.id ?? null,
        codeContext: null,
        designLink: null,
        attachedFiles: null,
        retryPrompt: null,
        retryIsIteration: false,
        retryCleanMsg: null,
        retrySkill: null,
        artifactPath,
        artifactMetadata,
        apiHistory: [
          { role: "user" as const, content: options.userMessage },
          { role: "assistant" as const, content: "页面已还原，可继续编辑" }
        ],
        pendingApproval: null,
        ...composerDraft
      }

      const importedMeta = {
        title: options.sourceInfo.label,
        kind: options.sourceInfo.kind,
        sourceLabel: options.sourceInfo.label,
        updatedAt: Date.now(),
        designSystemId: importedDesignSystem?.id ?? null,
        designSystemName: importedDesignSystem?.name ?? null,
        designSystemCategory: importedDesignSystem?.category ?? null
      }
      let committed
      if (options.createNew) {
        const { selectedModelId = options.preferredModelId ?? null } = importedState
        const seed = {
          id: options.sessionId,
          meta: { ...importedMeta, id: options.sessionId, createdAt: Date.now() },
          state: { ...makeTabState(), ...importedState, selectedModelId },
          workspacePath: importWorkspace
        }
        committed = options.commit
          ? getDesignSessionClient().ingest(await options.commit(seed))
          : await getDesignSessionClient().create(seed)
        if (currentSessionIdRef.current === sessionAtStart) {
          if (options.assertCurrent) {
            try {
              options.assertCurrent()
            } catch {
              return
            }
          }
          setCurrentSessionId(options.sessionId)
        }
      } else {
        committed = await getDesignSessionClient().patch(
          options.sessionId,
          importedState,
          importedMeta
        )
      }
      if (currentSessionIdRef.current === options.sessionId) {
        tabStatesRef.current = {
          ...tabStatesRef.current,
          [tabId]: { ...prev, ...committed.state, html: previewHtml }
        }
        setTabStates(tabStatesRef.current)
      }
    },
    [designSystems, workspacePath, setCurrentSessionId]
  )

  const applyServerImportedSnapshot = useCallback(
    (snapshot: DesignSessionSnapshot) => {
      const client = getDesignSessionClient()
      client.ingest(snapshot)
      setCurrentSessionId(snapshot.id)
      const nextState =
        snapshot.state.artifactPackage || snapshot.state.assetBackedPreview
          ? hydrateTabStateHtml({ ...makeTabState(), ...snapshot.state }, snapshot.state.html)
          : { ...makeTabState(), ...snapshot.state }
      tabStatesRef.current = { [SINGLE_DESIGN_TAB_ID]: nextState }
      setTabStates(tabStatesRef.current)
    },
    [setCurrentSessionId]
  )

  const handleImportHtmlFile = async (source: "draft" | "session" | "insert") => {
    if (
      localImportRef.current ||
      conversionRef.current ||
      pixsoImportRef.current ||
      figJobRef.current ||
      canvasCreation.current ||
      browserImport.busy ||
      importingSource
    )
      return
    const client = getDesignSessionClient()
    const sessionId = currentSessionIdRef.current
    const operation: LocalPackageImport = {
      requestId: crypto.randomUUID(),
      source,
      sessionId,
      epoch: sessionEpochRef.current,
      startWorkspace: workspacePath,
      designSystemId:
        source === "draft"
          ? createDesignSystemId
          : (tabStatesRef.current[SINGLE_DESIGN_TAB_ID]?.selectedDesignSystemId ?? null)
    }
    localImportRef.current = operation
    setImportingSource("html")
    setLocalImportError("")
    setBatchRetryCount(0)
    try {
      const snapshot = source !== "draft" && sessionId ? client.get(sessionId) : undefined
      if (source !== "draft" && !snapshot?.workspacePath) throw new Error("请先选择设计工作目录")
      const stage = await window.api.design.stageImportPackage({
        requestId: operation.requestId,
        workspacePath: snapshot?.workspacePath ?? undefined,
        workspaceParentPath: source === "draft" ? workspaceParentPath : undefined,
        sessionId: snapshot?.id,
        expectedWorkspaceRevision: snapshot?.workspaceRevision
      })
      operation.workspace = stage.workspacePath ?? snapshot?.workspacePath ?? undefined
      if (localImportRef.current !== operation || sessionEpochRef.current !== operation.epoch) {
        if (stage.stageId)
          void window.api.design.cancelImportPackage(stage.stageId).catch(() => undefined)
        return
      }
      if (stage.canceled) {
        cancelLocalImport()
        return
      }
      if (!stage.success || !stage.stageId || !stage.pages?.length)
        throw new Error(stage.error || "解析导入文件失败")
      operation.stageId = stage.stageId
      setPendingPackageImport(stage)
    } catch (error) {
      if (localImportRef.current === operation) {
        cancelLocalImport()
        showToast(formatBrowserPageConfirmationError(error, "导入 HTML / ZIP 失败"))
      }
    }
  }

  const handleImportUrl: DesignBrowserImportStrategies["importHtml"] = async ({
    document,
    workspace,
    origin,
    purpose,
    allowRestrictedPage,
    isCurrent,
    onProgress,
    setCancel
  }) => {
    const api = window.api.design
    const client = getDesignSessionClient()
    const requestId = crypto.randomUUID()
    const expectedSession = origin.kind === "html" ? origin.sessionId : null
    const sourceRequirementEntry = expectedSession
      ? loadActiveRequirementDesignEntry(expectedSession)
      : null
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error("页面抓取已取消或会话已切换")
    }
    let retained = false
    let finishCommit: (() => void) | undefined
    const adopt = async (commit: Parameters<typeof api.commitUrlImport>[1]) => {
      assertCurrent()
      finishCommit = beginDesignCreation()
      if (!finishCommit) throw new Error("请等待当前创建完成")
      if (!(await saveWorkspace())) throw new Error("编辑尚未保存")
      assertCurrent()
      // The seed already contains the chosen baseline and the latest composer selections.
      const snapshot = await api.commitUrlImport(
        requestId,
        commit.mode === "create"
          ? { ...commit, groupId: origin.groupId, initialSettings: origin.initialSettings }
          : commit
      )
      retained = true
      return snapshot
    }
    const unsubscribe = api.onUrlImportProgress((progress) => {
      if (progress.requestId === requestId) onProgress(progress.message)
    })
    setCancel(async () => {
      unsubscribe()
      await api.cancelUrlImport(requestId)
    })
    let captured: DesignImportResult | undefined
    try {
      captured = await api.importFromUrl({
        requestId,
        source: "current-browser",
        workspaceParentPath: origin.kind === "creation" ? (workspace ?? undefined) : undefined,
        sessionId: purpose === "reference" ? (expectedSession ?? undefined) : undefined,
        expectedWorkspaceRevision: expectedSession
          ? client.get(expectedSession)?.workspaceRevision
          : undefined,
        documentGeneration: document.generation,
        allowRestrictedPage,
        includeInteractionRecording: purpose === "edit"
      })
      assertCurrent()
      if (!captured.success || !captured.html || !captured.artifactPath)
        return {
          success: false,
          error: captured.error,
          restricted: captured.status === "needs_user_action"
        }
      const sourceUrl = captured.finalUrl || document.url
      const label = captured.title || new URL(sourceUrl).hostname
      const warnings = captured.warnings.map((item) => item.message)
      const captureWorkspace = captured.workspacePath ?? workspace
      if (!captureWorkspace) throw new Error("网页导入工作目录不可用")
      if (purpose === "edit") {
        const sessionId = captured.designSessionId ?? `ds_${uuid().slice(0, 8)}`
        const prepared = await window.api.design.prepareUrlImportForEditing(requestId, sessionId)
        if (!prepared.success || !prepared.artifactPath)
          throw new Error(prepared.error || "准备网页编辑失败")
        assertCurrent()
        await applyImportedDesign({
          sessionId,
          createNew: true,
          preserveComposerDraft: origin.kind === "html",
          preferredModelId: origin.preferredModelId,
          html: captured.html,
          artifactPath: prepared.artifactPath,
          workspacePath: captureWorkspace,
          sourceInfo: { kind: "import_url", label, detail: sourceUrl },
          userMessage: `基于网页编辑：${label}`,
          warnings,
          designSystemId: null, // Keep the captured page's appearance as the editing baseline.
          assertCurrent,
          commit: (seed) => adopt({ mode: "create", seed })
        })
        if (currentSessionIdRef.current !== sessionId) return { success: true }
        if (sourceRequirementEntry) {
          // The imported baseline belongs to the same requirement, but has not
          // been synchronized yet. Keep the original session's binding intact.
          await setRequirementEntry({
            ...sourceRequirementEntry,
            htmlId: sessionId,
            designWorkspacePath: captureWorkspace,
            htmlFile: undefined,
            bindingReady: true
          })
        }
        showToast("网页已还原为 HTML。如需编辑独立图层，请选择工具栏中的「转为矢量画布」。")
        requestAnimationFrame(() => composerRef.current?.focus())
        return { success: true }
      }
      const attachment: FileAttachment = {
        filename: `${label.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80)}.html`,
        filePath: captured.artifactPath,
        sourceUrl,
        mimeType: "text/html",
        size: new Blob([captured.html]).size,
        truncated: false,
        content: [
          `参考页面：${sourceUrl}`,
          `本地页面快照：${captured.artifactPath}`,
          "以下页面仅作为设计参考，请结合用户本次输入的需求生成或修改设计。页面资源相对于原始快照所在目录解析，使用时请保留资源的有效路径。",
          ...(warnings.length ? [`抓取提示：${warnings.join("；")}`] : []),
          captured.html
        ].join("\n\n")
      }
      if (!expectedSession) {
        const id = captured.designSessionId ?? `ds_${uuid().slice(0, 8)}`
        const system = designSystems.find((item) => item.id === origin.designSystemId)
        const snapshot = await adopt({
          mode: "create",
          seed: {
            id,
            workspacePath: captureWorkspace,
            meta: {
              id,
              title: label,
              kind: "import_url",
              sourceLabel: label,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              designSystemId: origin.designSystemId,
              designSystemName: system?.name ?? null,
              designSystemCategory: system?.category ?? null
            },
            state: {
              ...makeTabState(),
              selectedDesignSystemId: origin.designSystemId,
              selectedModelId: origin.preferredModelId ?? null,
              attachedFiles: [attachment]
            }
          }
        })
        client.ingest(snapshot)
        if (!isCurrent()) return { success: true }
        applyServerImportedSnapshot(snapshot)
      } else {
        await client.flush(expectedSession)
        const snapshot = await adopt({ mode: "attach", sessionId: expectedSession, attachment })
        client.ingest(snapshot)
        if (!isCurrent()) return { success: true }
      }
      showToast(
        warnings.length
          ? `页面参考已添加：${warnings.slice(0, 2).join("；")}`
          : "页面已添加为参考，可补充需求后发送"
      )
      requestAnimationFrame(() => composerRef.current?.focus())
      return { success: true }
    } catch (error) {
      return {
        success: false,
        error: formatBrowserPageConfirmationError(error, "导入链接页面失败")
      }
    } finally {
      unsubscribe()
      if (captured && !retained) await api.finishUrlImport(requestId, false).catch(() => undefined)
      finishCommit?.()
    }
  }

  const openSession = useCallback(async (id: string, isCurrent: () => boolean = () => true) => {
    if (!isCurrent()) return false
    if (currentSessionIdRef.current === id) return true
    return guardDesignNavigation(() => showDesignSession(id), isCurrent)
  }, [])

  const createOfflineCanvas = async (scope: DesignCanvasCreateScope) => {
    if (
      attachmentLoadingRef.current ||
      pendingSendRef.current ||
      browserImport.active() ||
      canvasCreation.current ||
      figJobRef.current ||
      pixsoImportRef.current ||
      localImportRef.current
    )
      return
    const scopedWorkspaceParentPath = scope === "standalone" ? undefined : workspaceParentPath
    const scopedCreationOptions =
      scope === "standalone"
        ? {
            groupId: undefined,
            designSystemId: undefined,
            preferredModelId: getLastModelId() ?? undefined,
            initialSettings: undefined
          }
        : {
            ...creationOptions,
            groupId:
              scope === "group"
                ? group?.id ?? undefined
                : draft?.groupId ?? undefined
          }
    const scopedGroupId = scopedCreationOptions.groupId ?? null
    if (scopedGroupId && !group) {
      showToast("原分组已删除，请重新选择归属")
      return
    }
    const release = beginDesignCreation(false)
    if (!release) return
    const key = JSON.stringify([scope, scopedWorkspaceParentPath, scopedCreationOptions])
    const last =
      scope === "draft"
        ? draft?.canvasRequest
        : scope === "group"
          ? groupCanvasRequest.current
          : standaloneCanvasRequest.current
    const requestId = last?.key === key ? last.id : crypto.randomUUID()
    if (scope === "draft" && draft) draft.canvasRequest = { key, id: requestId }
    else if (scope === "group") groupCanvasRequest.current = { key, id: requestId }
    else standaloneCanvasRequest.current = { key, id: requestId }
    const epoch = sessionEpochRef.current
    const navigation = useDesignWorkspaceController.getState().epoch
    canvasCreation.current = requestId
    const isCurrent = () =>
      canvasCreation.current === requestId &&
      sessionEpochRef.current === epoch &&
      useDesignWorkspaceController.getState().epoch === navigation
    setCanvasBusy(true)
    let created = false
    try {
      if (!(await saveWorkspace()) || !isCurrent()) return
      const snapshot = await window.api.design.canvas.create({
        ...scopedCreationOptions,
        workspaceParentPath: scopedWorkspaceParentPath,
        requestId
      })
      created = true
      getDesignSessionClient().ingest(snapshot)
      if (scope === "draft" && draft) draft.canvasRequest = undefined
      else if (scope === "group") groupCanvasRequest.current = undefined
      else standaloneCanvasRequest.current = undefined
      if (isCurrent())
        showDesignSession(
          snapshot.id,
          "draw",
          scope === "draft" && draft && hasDraftContent(draft) ? draft : undefined
        )
    } catch (error) {
      if (isCurrent()) showToast(created ? "画布已创建，可从左侧设计列表打开" : String(error))
    } finally {
      release()
      canvasCreation.current = null
      setCanvasBusy(false)
    }
  }
  canvasCreateRef.current = createOfflineCanvas

  const stageOfflineFig = async () => {
    if (
      figJobRef.current ||
      localImportRef.current ||
      conversionRef.current ||
      pixsoImportRef.current ||
      canvasCreation.current ||
      browserImport.busy ||
      importingSource
    )
      return
    const operation = {
      id: crypto.randomUUID(),
      epoch: sessionEpochRef.current,
      workspace: workspacePath,
      committing: false
    }
    figJobRef.current = operation
    const isCurrent = () =>
      figJobRef.current === operation && sessionEpochRef.current === operation.epoch
    setFigJob(operation.id)
    const release = blockDesignCanvas()
    try {
      const stage = await window.api.design.canvas.stageImport({
        workspaceParentPath,
        requestId: operation.id
      })
      if (!isCurrent()) return
      if (stage) setFigStage(stage)
      else clearFigImport()
    } catch (error) {
      if (isCurrent()) {
        clearFigImport()
        showToast(formatBrowserPageConfirmationError(error, "导入 .fig 失败"))
      }
    } finally {
      release()
    }
  }

  const confirmOfflineFig = async (title: string) => {
    const operation = figJobRef.current
    if (!operation || operation.committing || figStage?.jobId !== operation.id) return
    const isCurrent = () =>
      figJobRef.current === operation && sessionEpochRef.current === operation.epoch
    const release = beginDesignCreation()
    if (!release) return
    operation.committing = true
    setFigCommitting(true)
    setFigError("")
    try {
      const snapshot = await window.api.design.canvas.commitImport({
        jobId: operation.id,
        commandId: operation.id,
        title,
        ...creationOptions
      })
      if (!isCurrent()) {
        getDesignSessionClient().ingest(snapshot)
        return
      }
      clearFigImport(false)
      await openDomImportedSession(snapshot, () => sessionEpochRef.current === operation.epoch)
    } catch (error) {
      if (isCurrent()) setFigError(formatBrowserPageConfirmationError(error, "保存 .fig 画布失败"))
    } finally {
      release()
      if (isCurrent()) {
        operation.committing = false
        setFigCommitting(false)
      }
    }
  }

  // 消费需求详情页传入的数据：首次创建会话，后续打开已有会话。
  useEffect(() => {
    if (
      !currentSessionId ||
      !requirementEntry?.workspacePath ||
      requirementEntry.source === "space" ||
      requirementEntry.source === "remote"
    )
      return
    void window.api.requirements
      ?.list?.()
      .then(repairLocalRequirementDesignRoots)
      .catch(console.error)
  }, [currentSessionId, requirementEntry?.source, requirementEntry?.workspacePath])

  type WorkspaceDecision = "move" | "keep" | "cancel"
  const [workspacePrompt, setWorkspacePrompt] = useState<RequirementWorkspacePrompt | null>(null)
  const resolveWorkspacePrompt = useRef<((choice: WorkspaceDecision) => void) | null>(null)
  useEffect(
    () => () => {
      resolveWorkspacePrompt.current?.("cancel")
    },
    []
  )
  const decideRequirementWorkspace = useCallback(
    (prompt: RequirementWorkspacePrompt) =>
      new Promise<WorkspaceDecision>((resolve) => {
        resolveWorkspacePrompt.current?.("cancel")
        resolveWorkspacePrompt.current = resolve
        setWorkspacePrompt(prompt)
      }),
    []
  )
  const finishWorkspacePrompt = (choice: WorkspaceDecision) => {
    const resolve = resolveWorkspacePrompt.current
    resolveWorkspacePrompt.current = null
    setWorkspacePrompt(null)
    if (choice === "move") {
      void flushBeforeNavigation().then((ready) => resolve?.(ready ? "move" : "cancel"))
    } else {
      resolve?.(choice)
    }
  }
  const requirementWorkspaceDialog = workspacePrompt && (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finishWorkspacePrompt("cancel")
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>切换到需求工作目录</DialogTitle>
          <DialogDescription>
            「{workspacePrompt.title}
            」已有设计内容。迁移会将该设计的产物和上下文移动到需求工作目录。
          </DialogDescription>
        </DialogHeader>
        <dl className="space-y-2 break-all text-sm">
          <div>
            <dt className="font-medium">当前目录</dt>
            <dd>{workspacePrompt.current ?? "未配置"}</dd>
          </div>
          <div>
            <dt className="font-medium">需求工作目录</dt>
            <dd>{workspacePrompt.destination}</dd>
          </div>
        </dl>
        <DialogFooter>
          <Button variant="ghost" onClick={() => finishWorkspacePrompt("cancel")}>
            取消
          </Button>
          <Button variant="outline" onClick={() => finishWorkspacePrompt("keep")}>
            保留原目录
          </Button>
          <Button onClick={() => finishWorkspacePrompt("move")}>迁移到需求工作目录</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )

  useRequirementDesignEntry({
    sessionReady: !sessionOpening,
    createSession,
    openSession,
    onEntryChange: setRequirementEntry,
    showToast,
    decideWorkspace: decideRequirementWorkspace
  })

  const requirementCanvasPageId = requirementEntry?.canvasPageId
  const requirementCanvasSessionId = requirementEntry?.htmlId
  useEffect(() => {
    if (
      !requirementCanvasPageId ||
      readyCanvasSession !== requirementCanvasSessionId ||
      !readyCanvasSession
    )
      return
    const attachment = getDesignSessionClient().getCanvasAttachment(readyCanvasSession)
    if (!attachment) return
    let cancelled = false
    void window.electron.ipcRenderer
      .invoke(REQUIREMENT_DESIGN_CANVAS_PAGE_CHANNEL, {
        ...attachment,
        pageId: requirementCanvasPageId
      })
      .catch((error: unknown) => {
        if (!cancelled) showToast(error instanceof Error ? error.message : String(error))
      })
    return () => {
      cancelled = true
    }
  }, [readyCanvasSession, requirementCanvasPageId, requirementCanvasSessionId, showToast])

  // ── Inject / remove mode scripts when activeMode changes ─
  useEffect(() => {
    if (isVectorCanvas) return
    if (!visibleDraft && activeAssetPreview) {
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: "__design_set_mode",
          previewInstanceId: activeAssetPreview.previewInstanceId,
          mode: activeMode
        },
        activeAssetPreview.origin
      )
      if (activeMode !== "edit" && tabStatesRef.current[activeTabId]?.selectedElement !== null) {
        updateTs(activeTabId, { selectedElement: null })
      }
      return () => {
        iframeRef.current?.contentWindow?.postMessage(
          {
            type: "__design_set_mode",
            previewInstanceId: activeAssetPreview.previewInstanceId,
            mode: null
          },
          activeAssetPreview.origin
        )
      }
    }
    if (activeMode === "comment") {
      injectIntoIframe(iframeRef.current, COMMENT_INJECT)
      injectIntoIframe(iframeRef.current, EDIT_SELECT_CLEANUP)
    } else if (activeMode === "edit") {
      injectIntoIframe(iframeRef.current, COMMENT_CLEANUP)
      if (!window.api.design.sessions.inspectEditable)
        injectIntoIframe(iframeRef.current, EDIT_SELECT_INJECT)
    } else if (activeMode === "move") {
      injectIntoIframe(iframeRef.current, COMMENT_CLEANUP)
      injectIntoIframe(iframeRef.current, EDIT_SELECT_CLEANUP)
    } else if (activeMode === "draw") {
      injectIntoIframe(iframeRef.current, COMMENT_CLEANUP)
      injectIntoIframe(iframeRef.current, EDIT_SELECT_CLEANUP)
    } else {
      injectIntoIframe(iframeRef.current, COMMENT_CLEANUP)
      injectIntoIframe(iframeRef.current, EDIT_SELECT_CLEANUP)
      sendToIframe(iframeRef.current, { type: "__deactivate_edit_mode" })
    }
    if (activeMode !== "edit" && tabStatesRef.current[activeTabId]?.selectedElement !== null) {
      updateTs(activeTabId, { selectedElement: null })
    }
    return () => {
      injectIntoIframe(iframeRef.current, COMMENT_CLEANUP)
      injectIntoIframe(iframeRef.current, EDIT_SELECT_CLEANUP)
      sendToIframe(iframeRef.current, { type: "__deactivate_edit_mode" })
    }
  }, [
    activeMode,
    activeTabId,
    activeAssetPreview,
    isVectorCanvas,
    visibleDraft,
    previewLoad,
    updateTs
  ])

  useEffect(() => {
    if (visibleDraft || !activeAssetPreview || !iframeRef.current?.contentWindow) return
    const payload: DesignCanvasSyncAnnotationsPayload = {
      comments: ts.comments.map((c) => ({
        id: c.id,
        pageX: c.pageX,
        pageY: c.pageY,
        anchor: c.anchor
      })),
      draftComment: ts.draftComment
        ? {
            pageX: ts.draftComment.pageX,
            pageY: ts.draftComment.pageY,
            anchor: ts.draftComment.anchor
          }
        : null,
      strokes: ts.drawStrokes.map((s) => ({
        id: s.id,
        points: s.points,
        anchor: s.anchor,
        anchoredPoints: s.anchoredPoints
      })),
      notes: ts.drawNotes.map((n) => ({
        id: n.id,
        pageX: n.pageX,
        pageY: n.pageY,
        anchor: n.anchor
      })),
      draftDrawNote: ts.draftDrawNote
        ? {
            pageX: ts.draftDrawNote.pageX,
            pageY: ts.draftDrawNote.pageY,
            anchor: ts.draftDrawNote.anchor
          }
        : null
    }
    iframeRef.current.contentWindow.postMessage(
      {
        type: "__design_sync_annotations",
        previewInstanceId: activeAssetPreview.previewInstanceId,
        annotations: payload
      },
      activeAssetPreview.origin
    )
  }, [
    activeAssetPreview,
    visibleDraft,
    previewLoad,
    ts.comments,
    ts.draftComment,
    ts.drawStrokes,
    ts.drawNotes,
    ts.draftDrawNote
  ])

  useEffect(() => {
    if (activeAssetPreview) return
    const root = iframeRef.current?.contentDocument
    if (!root || (activeMode !== "comment" && activeMode !== "draw")) return
    let raf = 0
    const onScroll = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        refreshFrameAnnotations((n) => n + 1)
      })
    }
    const cleanup = previewDocuments(root)
      .slice(1)
      .map(({ doc }) => {
        const win = doc.defaultView
        win?.addEventListener("scroll", onScroll, true)
        const style = doc.createElement("style")
        style.textContent = DESIGN_COMMENT_HOVER_STYLE
        let hover: Element | null = null
        const clearHover = () => {
          hover?.classList.remove("__cm_h")
          hover = null
        }
        const over = (event: MouseEvent) => {
          clearHover()
          const target = event.target as Element | null
          if (!target?.hasAttribute?.("data-design-node")) return
          hover = target
          hover.classList.add("__cm_h")
        }
        const click = (event: MouseEvent) => {
          event.preventDefault()
          event.stopImmediatePropagation()
          const point = designRectInPage(root, doc, {
            x: event.clientX,
            y: event.clientY,
            width: 0,
            height: 0
          })
          const anchor = point && getPointAnchor(root, point)
          if (!point || !anchor || !splitFrameNodeId(anchor.nodeId)) return
          updateTs(activeTabId, {
            draftComment: {
              pageX: point.x,
              pageY: point.y,
              elementDesc: anchor.label || "元素",
              anchor
            },
            activeCommentId: null
          })
        }
        if (activeMode === "comment") {
          style.setAttribute("data-design-host-runtime", "comments")
          doc.head.appendChild(style)
          doc.addEventListener("mouseover", over, true)
          doc.addEventListener("mouseout", clearHover, true)
          doc.addEventListener("click", click, true)
        }
        return () => {
          win?.removeEventListener("scroll", onScroll, true)
          doc.removeEventListener("mouseover", over, true)
          doc.removeEventListener("mouseout", clearHover, true)
          doc.removeEventListener("click", click, true)
          clearHover()
          style.remove()
        }
      })
    return () => {
      cancelAnimationFrame(raf)
      cleanup.forEach((dispose) => dispose())
    }
  }, [activeMode, activeTabId, activeAssetPreview, previewLoad, updateTs])

  // ── Listen for all postMessages from iframe ───────────────
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return
      const msg = e.data
      if (!msg?.type) return
      const bridge = activeAssetPreviewRef.current
      if (bridge) {
        if (e.origin !== bridge.origin || msg.previewInstanceId !== bridge.previewInstanceId) return
      }

      if (
        msg.type === "__design_point_anchor_reply" ||
        msg.type === "__design_stroke_anchor_reply" ||
        msg.type === "__design_observations_reply" ||
        msg.type === "__design_conversion_preview_reply"
      ) {
        const waiter =
          typeof msg.requestId === "string" ? canvasRpcRef.current.get(msg.requestId) : null
        if (waiter) {
          clearTimeout(waiter.timer)
          canvasRpcRef.current.delete(msg.requestId)
          waiter.resolve(msg)
        }
        return
      }

      if (msg.type === "__design_group_navigate") {
        if (activeMode !== null) return
        if (!bridge || e.origin !== bridge.origin || msg.previewInstanceId !== bridge.previewInstanceId) return
        const sessionId = currentSessionIdRef.current
        const client = getDesignSessionClient()
        const currentMeta = sessionId ? client.list().find((item) => item.id === sessionId) : null
        const groupId = currentMeta?.groupId ?? null
        if (!sessionId || !groupId || typeof msg.routePath !== "string") return
        const search = typeof msg.search === "string" ? msg.search : ""
        const hash = typeof msg.hash === "string" ? msg.hash : ""
        if ((search && (!search.startsWith("?") || search.length > 2048)) ||
            (hash && (!hash.startsWith("#") || hash.length > 2048)) ||
            [...search + hash].some((character) => character.charCodeAt(0) < 0x20)) return
        const previewInstanceId = bridge.previewInstanceId
        const currentRoute = client.get(sessionId)?.route
        let requestedRoute = msg.routePath
        if (currentRoute && typeof msg.rawHref === "string") {
          try {
            requestedRoute = resolveDesignGroupRoute(currentRoute.routePath, msg.rawHref)
          } catch {
            return
          }
        }
        void client
          .resolveGroupRoute(groupId, requestedRoute)
          .then((route) => {
            const activeBridge = activeAssetPreviewRef.current
            const activeMeta = currentSessionIdRef.current
              ? client.list().find((item) => item.id === currentSessionIdRef.current)
              : null
            if (
              currentSessionIdRef.current !== sessionId ||
              activeModeRef.current !== null ||
              !activeBridge ||
              activeBridge.previewInstanceId !== previewInstanceId ||
              activeMeta?.groupId !== groupId
            ) return false
            if (!route) {
              showToast("目标设计页面不存在或已被移动")
              return false
            }
            return navigateDesignRoute(route.sessionId, { search, hash })
          })
          .catch((error) => showToast(error instanceof Error ? error.message : "无法打开目标设计页面"))
        return
      }

      if (msg.type === "__design_annotations_resolved") {
        if (msg.resolved) setResolvedAnnotations(msg.resolved as DesignCanvasResolvedAnnotations)
        return
      }

      if (msg.type === "__design_canvas_ready") {
        if (typeof msg.viewportW === "number" && typeof msg.viewportH === "number") {
          viewportSizeRef.current = {
            width: msg.viewportW || 1440,
            height: msg.viewportH || 1000
          }
        }
        if (typeof msg.scrollX === "number" || typeof msg.scrollY === "number") {
          iframeInnerScrollRef.current = {
            x: Number(msg.scrollX) || 0,
            y: Number(msg.scrollY) || 0
          }
        }
        return
      }

      // ── Iframe scroll position update ─────────────────────
      if (msg.type === "__iframe_scroll") {
        const { x, y, width, height, viewportW, viewportH } = msg as {
          x: number
          y: number
          width?: number
          height?: number
          viewportW?: number
          viewportH?: number
        }
        iframeInnerScrollRef.current = { x: Number(x) || 0, y: Number(y) || 0 }
        if (typeof viewportW === "number" && typeof viewportH === "number") {
          viewportSizeRef.current = {
            width: viewportW || 1440,
            height: viewportH || 1000
          }
        }
        if (typeof width === "number" || typeof height === "number") {
          updatePreviewContentSize(width ?? 0, height ?? 0)
        }
        updatePreviewScrollState(x, y)
        return
      }

      // ── Comment click ──────────────────────────────────────
      if (msg.type === "__comment_click") {
        const {
          pageX,
          pageY,
          elementDesc,
          anchor: bridgeAnchor
        } = msg as {
          pageX: number
          pageY: number
          elementDesc: string
          anchor?: DesignElementAnchor
        }
        const anchor = bridge
          ? bridgeAnchor
          : getPointAnchor(iframeRef.current?.contentDocument ?? null, {
              x: pageX,
              y: pageY
            })
        updateTs(activeTabIdRef.current, {
          draftComment: {
            pageX,
            pageY,
            elementDesc: anchor?.label || elementDesc || "元素",
            anchor
          },
          activeCommentId: null
        })
        return
      }

      // ── Edit mode: iframe announces it has a Tweaks panel ──
      if (msg.type === "__edit_mode_available") {
        updateTs(activeTabIdRef.current, { editModeAvailable: true })
        // If we're already in edit mode (e.g. iframe just reloaded), immediately activate
        // Read current activeMode from the tab state via the ref
        setTabStates((prev) => {
          const tabId = activeTabIdRef.current
          const state = prev[tabId]
          if (state?.activeMode === "edit") {
            // Send activation — but we can't call sendToIframe here (side-effect in setState)
            // Instead, schedule it as a microtask
            Promise.resolve().then(() =>
              sendToIframe(iframeRef.current, { type: "__activate_edit_mode" })
            )
          }
          return prev // no state change needed
        })
        return
      }

      // ── Edit select: user clicked an element in the iframe ───
      if (msg.type === "__edit_click") {
        const { edId, tagName, styles } = msg as {
          edId: string
          tagName: string
          styles: ElementStyles
        }
        updateTs(activeTabIdRef.current, { selectedElement: { edId, tagName, styles } })
        return
      }

      // ── Edit select: iframe sent its current outerHTML for saving ─
      if (msg.type === "__edit_html") {
        if (window.api.design.sessions.edit) return // New editor persists source commands, never runtime outerHTML.
        const { html } = msg as { html: string }
        const tabId = activeTabIdRef.current
        const state = tabStatesRef.current[tabId]
        const patchedHtml = ensureEditMode(stripDesignHostRuntime(html))
        scheduleArtifactSave({
          artifactId: makeDesignArtifactId(currentSessionIdRef.current, tabId),
          html: patchedHtml,
          workspacePath,
          tabId,
          existingArtifactPath: state?.artifactPath ?? null
        })
        updateTs(tabId, (latest) =>
          latest.activeVariationId
            ? {
                variations: latest.variations.map((variation) =>
                  variation.id === latest.activeVariationId
                    ? { ...variation, html: patchedHtml }
                    : variation
                )
              }
            : { html: patchedHtml }
        )
        return
      }

      // ── Edit mode: user changed a value in the Tweaks panel ─
      if (msg.type === "__edit_mode_set_keys") {
        const edits = msg.edits as Record<string, unknown>
        const tabId = activeTabIdRef.current
        const state = tabStatesRef.current[tabId]
        if (!state) return
        const source =
          getDesignSessionClient().get(currentSessionIdRef.current ?? "")?.state ?? state
        const sourceVariations = source.variations.length
          ? source.variations
          : parseVariations(source.html)
        const targetHtml = state.activeVariationId
          ? (sourceVariations.find((v) => v.id === state.activeVariationId)?.html ?? source.html)
          : source.html
        const updated = mergeEditModeKeys(targetHtml, edits)
        scheduleArtifactSave({
          artifactId: makeDesignArtifactId(currentSessionIdRef.current, tabId),
          html: updated,
          workspacePath,
          tabId,
          existingArtifactPath: state.artifactPath
        })
        updateTs(tabId, (latest) =>
          latest.activeVariationId
            ? {
                variations: sourceVariations.map((variation) =>
                  variation.id === latest.activeVariationId
                    ? { ...variation, html: updated }
                    : variation
                )
              }
            : { html: updated }
        )
        return
      }
    }
    window.addEventListener("message", handler)
    return () => window.removeEventListener("message", handler)
  }, [
    scheduleArtifactSave,
    updatePreviewContentSize,
    updatePreviewScrollState,
    updateTs,
    workspacePath,
    activeMode,
    showToast
  ])

  // ── Generate Design ───────────────────────────────────────

  const captureRunOrigin = useCallback((): DesignRunOrigin | undefined => {
    const sessionId = currentSessionIdRef.current
    const epoch = sessionEpochRef.current
    if (!sessionId) return undefined
    const client = getDesignSessionClient()
    const workspaceRevision = client.get(sessionId)?.workspaceRevision
    return {
      sessionId,
      workspaceRevision,
      isCurrent: () =>
        sessionEpochRef.current === epoch &&
        currentSessionIdRef.current === sessionId &&
        client.get(sessionId)?.workspaceRevision === workspaceRevision
    }
  }, [])

  const flushRunEditors = useCallback(
    async (isCurrent: () => boolean): Promise<boolean> => {
      let editing = "编辑"
      try {
        await directEditor.flush()
        if (!isCurrent()) return false
        editing = "微调"
        await tweakEditor.flush()
        return isCurrent()
      } catch (error) {
        if (isCurrent())
          showToast(`${editing}尚未保存：${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    },
    [directEditor.flush, tweakEditor.flush, showToast]
  )

  const saveRequirementDesign = async (origin: DesignRunOrigin) => {
    const assertCurrent = () => {
      if (!origin.isCurrent()) throw new Error("设计会话已切换，请重新生成需求")
    }
    const client = getDesignSessionClient()
    assertCurrent()
    const current = client.get(origin.sessionId)
    if (current?.state.canvas) {
      if (!client.getCanvasAttachment(origin.sessionId)) throw new Error("画布尚未就绪")
      await client.flushCanvas(origin.sessionId)
    } else {
      if (!(await flushRunEditors(origin.isCurrent))) throw new Error("编辑尚未保存，请重试")
      await flushLocalUi(origin.sessionId)
      assertCurrent()
      const artifactId = `${origin.sessionId}_design-main`
      if (pendingArtifactSaveRef.current?.artifactId === artifactId) {
        await flushArtifactEdits()
      } else {
        const previous = artifactSaves.current.get(artifactId)
        if (previous) {
          try {
            await previous.promise
          } catch {
            assertCurrent()
            await commitArtifactSave(previous.save)
          }
        }
      }
    }
    await client.flush(origin.sessionId)
    assertCurrent()
    const saved = client.get(origin.sessionId)
    if (!saved) throw new Error("设计会话尚未就绪")
    if (!saved.state.canvas && saved.state.html.trim() && !saved.state.artifactPath) {
      await commitArtifactSave({
        artifactId: `${origin.sessionId}_design-main`,
        html: saved.state.html,
        workspacePath: saved.workspacePath,
        tabId: SINGLE_DESIGN_TAB_ID,
        metadata: saved.state.artifactMetadata ?? undefined
      })
      await client.flush(origin.sessionId)
      assertCurrent()
    }
  }

  const openDesignToRequirement = async () => {
    const origin = captureRunOrigin()
    if (!origin || requirementOpening.current) return
    requirementOpening.current = true
    setOpeningRequirement(true)
    try {
      await saveRequirementDesign(origin)
      const client = getDesignSessionClient()
      const snapshot = client.get(origin.sessionId)
      const attachment = client.getCanvasAttachment(origin.sessionId)
      const pageId =
        attachment && window.electron?.ipcRenderer
          ? await window.electron.ipcRenderer
              .invoke(REQUIREMENT_DESIGN_CANVAS_PAGE_CHANNEL, attachment)
              .then((result) => (result as { pageId: string }).pageId)
              .catch(() => undefined)
          : undefined
      if (!origin.isCurrent()) return
      const variation = tabStatesRef.current[SINGLE_DESIGN_TAB_ID]?.activeVariationId
      const variationId = variation === "a" || variation === "b" ? variation : null
      setRequirementSelection({
        sessionId: origin.sessionId,
        title: snapshot?.meta.title ?? "设计稿",
        workspacePath: snapshot?.workspacePath ?? null,
        selector: snapshot?.state.canvas
          ? pageId
            ? { kind: "canvas", sessionId: origin.sessionId, pageId }
            : undefined
          : { kind: "html", sessionId: origin.sessionId, variationId },
        allCanvasPages:
          snapshot?.state.canvas?.source === "pixso_zip" ||
          snapshot?.state.canvas?.source === "fig",
        flush: () => saveRequirementDesign(origin)
      })
    } catch (error) {
      if (origin.isCurrent()) showToast(error instanceof Error ? error.message : String(error))
    } finally {
      requirementOpening.current = false
      setOpeningRequirement(false)
    }
  }

  const startManagedRun = useCallback(
    async (
      request: Omit<DesignRunRequest, "requestId" | "designSessionId">,
      origin: DesignRunOrigin
    ) => {
      if (!origin.isCurrent()) return
      if (attachmentLoadingRef.current) {
        showToast("正在读取附件，请稍候再发送")
        return
      }
      if (!origin.composerRequest && !(await flushRunEditors(origin.isCurrent))) return
      if (!origin.isCurrent()) return
      try {
        const requestId = origin.composerRequest?.requestId ?? uuid()
        const capabilityGate = request.firstTurn &&
          request.skill?.capabilities?.artifactMode === "group-package"
        if (capabilityGate && !bypassGateRunIds.current.has(requestId)) {
          const existing = await getDesignSessionClient().getGateCheckpoint(origin.sessionId, "stage-minus-one")
          const checkpoint = existing?.status === "pending"
            ? existing
            : await getDesignSessionClient().startGate({
                sessionId: origin.sessionId,
                stage: "stage-minus-one",
                runId: requestId,
                payload: createStageMinusOneGate()
              })
          pendingGateRun.current = { request, origin }
          setGateCheckpoint(checkpoint)
          setGateAnswers({})
          return
        }
        await getDesignSessionClient().start(
          {
            ...request,
            skillPersistence: request.skillPersistence ?? (request.skill ? "session" : undefined),
            requestId,
            designSessionId: origin.sessionId,
            expectedWorkspaceRevision: origin.workspaceRevision,
            ...(origin.composerRequest && {
              submittedUserMessage: {
                ...origin.composerRequest.submittedUserMessage,
                id: requestId
              },
              clearComposerOnStart: request.kind === "answer" ? false : true
            })
          },
          () => origin.isCurrent() && !attachmentLoadingRef.current
        )
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).replace(
          /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
          ""
        )
        if (origin.isCurrent()) {
          if (currentSessionIdRef.current) showToast(`启动设计失败：${message}`)
          else reportDesignError(`启动设计失败：${message}`)
        }
      }
    },
    [flushRunEditors, showToast]
  )

  const submitDesignGate = useCallback(async () => {
    const checkpoint = gateCheckpoint
    if (!checkpoint) return
    const value = gateAnswers[checkpoint.stage === "stage-two" ? "pages" : "output_mode"]
    if (!value || (Array.isArray(value) && value.length === 0)) {
      showToast(checkpoint.stage === "stage-two" ? "请选择要保留的页面，或选择保留全部" : "请选择输出模式")
      return
    }
    try {
      const answer = checkpoint.stage === "stage-two"
        ? { pages: value }
        : { mode: value }
      const saved = await getDesignSessionClient().submitGateAnswer({
        sessionId: checkpoint.sessionId,
        stage: checkpoint.stage,
        runId: checkpoint.runId,
        requestId: checkpoint.requestId,
        answer
      })
      setGateCheckpoint(null)
      setGateAnswers({})
      const pending = pendingGateRun.current
      pendingGateRun.current = null
      if (pending && checkpoint.stage === "stage-minus-one") {
        bypassGateRunIds.current.add(pending.origin.composerRequest?.requestId ?? checkpoint.runId)
        await startManagedRun(pending.request, pending.origin)
      }
      if (saved.status !== "answered") showToast("设计门控未完成")
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error))
    }
  }, [gateAnswers, gateCheckpoint, showToast, startManagedRun])

  const validatePageAssetSubmission = useCallback(
    (state: TabState, assets: readonly DesignPageAssetRef[]) => {
      if (assets.length && (!state.html || !state.artifactPath)) {
        showToast("先生成或导入页面，再添加页面图片")
        return false
      }
      if (new Set(assets.map(({ assetId }) => assetId)).size > DESIGN_PAGE_ASSET_MAX_FILES) {
        showToast("一次最多发送 8 张页面图片")
        return false
      }
      return true
    },
    [showToast]
  )

  const startGeneration = useCallback(
    async (
      prompt: string,
      _tabId: string,
      isIteration = false,
      modelId?: string,
      cleanUserMsg?: string,
      image?: { base64: string; mimeType: string },
      skill?: DesignSkillReference | null,
      sourceArtifactPath?: string | null,
      freshAgentThread = false,
      rollbackSnapshot?: DesignIterationRollbackSnapshot | null,
      patchTargets?: DesignPatchTarget[],
      origin = captureRunOrigin(),
      pageAssets: readonly DesignPageAssetRef[] = [],
      attachmentImageIds: readonly string[] = []
    ) => {
      if (!origin?.isCurrent()) return
      const state = tabStatesRef.current[SINGLE_DESIGN_TAB_ID]
      const hasFrameTarget = patchTargets?.some((target) => splitFrameNodeId(target.nodeId))
      if (!validatePageAssetSubmission(state, pageAssets)) return
      const local =
        isIteration &&
        !image &&
        attachmentImageIds.length === 0 &&
        !state.draftPreview &&
        (pageAssets.length > 0 ||
          (!skill &&
            !state.creationSelection?.template.package &&
            (hasFrameTarget || shouldUseDesignPatch(prompt, !!patchTargets?.length))))
      const bridge = activeAssetPreviewRef.current
      let patch: DesignRunRequest["patch"]
      if (local) {
        const targets = patchTargets ?? []
        let observations: DesignCanvasObservationItem[] = []
        if (bridge) {
          const nodeIds = targets
            .map((target) => target.nodeId)
            .filter((id): id is string => Boolean(id))
          if (nodeIds.length) {
            const reply = await queryCanvasRpc<{ observations?: DesignCanvasObservationItem[] }>(
              "__design_query_observations",
              { nodeIds }
            )
            if (!origin.isCurrent()) return
            observations = reply?.observations ?? []
          }
        } else {
          observations = targets.flatMap((target) => {
            const scoped = splitFrameNodeId(target.nodeId)
            const root = iframeRef.current?.contentDocument ?? null
            const doc = scoped
              ? previewDocuments(root).find((entry) => entry.frameId === scoped.frameId)?.doc
              : root
            const element =
              doc &&
              [...doc.querySelectorAll<HTMLElement>("[data-design-node]")].find(
                (candidate) => candidate.dataset.designNode === (scoped?.nodeId ?? target.nodeId)
              )
            if (!element) return []
            return [element, element.parentElement]
              .filter((node): node is HTMLElement => !!node?.dataset.designNode)
              .map((node) => {
                const style = getComputedStyle(node),
                  box = node.getBoundingClientRect()
                return {
                  nodeId: scoped
                    ? frameNodeId(scoped.frameId, node.dataset.designNode!)
                    : node.dataset.designNode!,
                  box: { width: box.width, height: box.height },
                  computed: Object.fromEntries(
                    [
                      "display",
                      "position",
                      "width",
                      "height",
                      "gap",
                      "padding",
                      "margin",
                      "grid-template-columns",
                      "flex-direction",
                      "font-size",
                      "line-height",
                      "color",
                      "background-color"
                    ].map((key) => [key, style.getPropertyValue(key)])
                  )
                }
              })
          })
        }
        patch = {
          targets,
          variationId: state.activeVariationId,
          artifactRevision: state.artifactRevision ?? 0,
          observations,
          viewport: bridge
            ? viewportSizeRef.current
            : {
                width: iframeRef.current?.contentWindow?.innerWidth ?? 1440,
                height: iframeRef.current?.contentWindow?.innerHeight ?? 1000
              }
        }
      }
      return startManagedRun(
        {
          kind: local ? "patch" : "agent",
          intent: classifyDesignConversationIntent(cleanUserMsg ?? prompt),
          prompt,
          isIteration,
          modelId,
          cleanUserMsg,
          patch,
          imageData: image?.base64,
          mimeType: image?.mimeType,
          ...designPageAssetRequest(pageAssets),
          attachmentImageIds: [...attachmentImageIds],
          skill,
          sourceArtifactPath,
          freshAgentThread,
          rollback: rollbackSnapshot
        },
        origin
      )
    },
    [startManagedRun, queryCanvasRpc, captureRunOrigin, validatePageAssetSubmission]
  )

  const importPageAssets = useCallback(
    async (destination?: { commentId?: string; draft?: NonNullable<TabState["draftComment"]> }) => {
      const sessionId = currentSessionIdRef.current
      if (!sessionId || attachmentLoadingRef.current || pendingSendRef.current) return
      const opId = ++attachmentOpIdRef.current
      const isCurrent = () =>
        opId === attachmentOpIdRef.current && currentSessionIdRef.current === sessionId
      attachmentLoadingRef.current = true
      setAttachmentLoading(true)
      try {
        if (!(await flushRunEditors(isCurrent))) return
        const state = getDesignSessionClient().get(sessionId)?.state
        if (!state?.html || !state.artifactPath) throw new Error("先生成或导入页面，再添加页面图片")
        const result = await window.api.design.importPageAssets({
          sessionId,
          expectedArtifactRevision: state.artifactRevision ?? 0,
          multiple: true
        })
        if (result.canceled || !isCurrent()) return
        if (!result.success || !result.assets) throw new Error(result.error || "页面图片上传失败")
        const imported = result.assets
        const merge = (assets: DesignPageAssetRef[] = []) =>
          [
            ...assets,
            ...imported.filter(({ assetId }) => !assets.some((item) => item.assetId === assetId))
          ].slice(0, DESIGN_PAGE_ASSET_MAX_FILES)
        updateTs(activeTabId, (prev) => {
          if (destination?.draft) {
            const draft = prev.draftComment
            if (
              !draft ||
              draft.pageX !== destination.draft.pageX ||
              draft.pageY !== destination.draft.pageY
            )
              return {}
            return { draftComment: { ...draft, pageAssets: merge(draft.pageAssets) } }
          }
          if (destination?.commentId)
            return {
              comments: prev.comments.map((item) =>
                item.id === destination.commentId
                  ? { ...item, pageAssets: merge(item.pageAssets) }
                  : item
              )
            }
          return { attachedPageAssets: merge(prev.attachedPageAssets) }
        })
      } catch (error) {
        if (isCurrent()) showToast(error instanceof Error ? error.message : String(error))
      } finally {
        if (isCurrent()) {
          attachmentLoadingRef.current = false
          setAttachmentLoading(false)
        }
      }
    },
    [activeTabId, flushRunEditors, showToast, updateTs]
  )

  const pickCanvasImages = useCallback(
    async (intent: "attach" | "insert" | "replace") => {
      const id = currentSessionIdRef.current
      if (!id || attachmentLoadingRef.current || pendingSendRef.current) return
      const client = getDesignSessionClient()
      const attachment = client.getCanvasAttachment(id)
      if (!attachment) {
        showToast("请等待画布加载完成")
        return
      }
      const opId = ++attachmentOpIdRef.current
      const isCurrent = () =>
        currentSessionIdRef.current === id && attachmentOpIdRef.current === opId
      attachmentLoadingRef.current = true
      setAttachmentLoading(true)
      const release = blockDesignCanvas()
      try {
        const api = window.api.design.canvas
        const result = await api.pickImageAssets({ ...attachment, intent })
        if (!isCurrent() || result.status === "cancelled") return
        if (result.placement) {
          const placed = await api.placeImage({
            ...attachment,
            ...result.placement,
            assetId: result.assets[0].assetId,
            commandId: crypto.randomUUID()
          })
          if (placed.status !== "committed")
            throw new Error(
              placed.status === "rejected" ? placed.message : "画布已变更或正在生成，请重试"
            )
          return
        }
        updateTs(activeTabId, (previous) => {
          const images = previous.attachedCanvasImages ?? []
          const merged = [
            ...images,
            ...result.assets.filter(
              (asset) => !images.some((item) => item.assetId === asset.assetId)
            )
          ]
          if (merged.length > DESIGN_PAGE_ASSET_MAX_FILES) showToast("一次最多附加 8 张画布图片")
          return { attachedCanvasImages: merged.slice(0, DESIGN_PAGE_ASSET_MAX_FILES) }
        })
      } catch (error) {
        if (isCurrent()) showToast(error instanceof Error ? error.message : String(error))
      } finally {
        release()
        if (isCurrent()) {
          attachmentLoadingRef.current = false
          setAttachmentLoading(false)
        }
      }
    },
    [activeTabId, showToast, updateTs]
  )

  const queueDesignAttachments = useCallback(
    async ({
      inputs: directInputs,
      requirement = false,
      select
    }: {
      inputs?: ComposerFileInput[]
      requirement?: boolean
      select?: () => Promise<{
        canceled: boolean
        files: Array<{ filePath: string; grant: string }>
        error?: string
      }>
    }): Promise<string[]> => {
      const sessionId = currentSessionIdRef.current
      if (attachmentLoadingRef.current || pendingSendRef.current) return []
      if (isVectorCanvas && (!currentSessionId || readyCanvasSession !== currentSessionId)) {
        showToast("请等待画布加载完成后再上传附件")
        return []
      }
      const opId = ++attachmentOpIdRef.current
      const isCurrent = () =>
        attachmentOpIdRef.current === opId && currentSessionIdRef.current === sessionId
      attachmentLoadingRef.current = true
      setAttachmentLoading(true)
      const release = tabStatesRef.current[activeTabId]?.canvas ? blockDesignCanvas() : undefined
      let addedJobIds: string[] = []
      let requirementCommitted = false
      try {
        if (!designFileJobScope) throw new Error("设计草稿尚未就绪")
        let inputs = directInputs
        if (!inputs && select) {
          const result = await select()
          if (!isCurrent() || result.canceled) return []
          if (result.error) throw new Error(result.error)
          if (!result.files.length) throw new Error("未选择附件")
          inputs = result.files.map((file) => ({ kind: "selected", filePath: file.filePath, grant: file.grant }))
        }
        if (!inputs?.length) throw new Error("未检测到附件")
        if (requirement && inputs.length !== 1) throw new Error("参考需求一次只能上传一个文件")
        addedJobIds = await designFileJobs.controller.add(inputs)
        if (!isCurrent()) return []
        if (requirement && isCurrent()) {
          const currentFiles = tabStatesRef.current[activeTabId]?.attachedFiles ?? []
          const attachment = addedJobIds
            .map(id => currentFiles.find(file => fileJobId(file) === id))
            .find(file => file && !file.image)
          if (!attachment) {
            for (const id of addedJobIds) designFileJobs.controller.discard(id)
            throw new Error("需求文件读取失败，请重试")
          }
          updateDraft({ selection: null })
          const selection = tabStatesRef.current[activeTabId]?.creationSelection ?? emptySelection()
          await updateTs(activeTabId, {
            creationSelection: {
              ...selection,
              requirement: {
                ...emptySelection().requirement,
                mode: "upload",
                path: attachment.attachmentId ? null : attachment.filePath,
                attachment
              }
            }
          }, undefined, true, true)
          requirementCommitted = true
        }
        return addedJobIds
      } catch (error) {
        if (requirement && !requirementCommitted && addedJobIds.length) {
          updateTs(activeTabId, (previous) => ({
            attachedFiles: (previous.attachedFiles ?? []).filter((file) => !addedJobIds.includes(fileJobId(file) ?? ""))
          }))
          for (const id of addedJobIds) designFileJobs.controller.discard(id)
        }
        if (isCurrent()) showToast(error instanceof Error ? error.message : "选择文件失败")
        return []
      } finally {
        release?.()
        if (isCurrent()) {
          attachmentLoadingRef.current = false
          setAttachmentLoading(false)
        }
      }
    },
    [activeTabId, currentSessionId, designFileJobScope, designFileJobs.controller, isVectorCanvas,
      readyCanvasSession, showToast, updateDraft, updateTs]
  )

  const handleDocAttach = useCallback(
    (options: { requirement?: boolean } = {}) =>
      void queueDesignAttachments({
        requirement: options.requirement,
        select: () => window.api.file.select(designFileJobScope!)
      }),
    [designFileJobScope, queueDesignAttachments]
  )

  const handleRetry = useCallback(async () => {
    const origin = captureRunOrigin()
    if (!origin || pendingSendRef.current) return
    if (attachmentLoadingRef.current) {
      showToast("正在读取附件，请稍候再重试")
      return
    }
    try {
      if (!(await flushRunEditors(origin.isCurrent))) return
      await getDesignSessionClient().retry(origin.sessionId, uuid())
    } catch (error) {
      if (origin.isCurrent()) showToast(`恢复生成失败：${String(error)}`)
    }
  }, [captureRunOrigin, flushRunEditors, showToast])

  // ── Build comment prompt helper ───────────────────────────
  // Returns both the instruction prompt (no HTML — main process injects via htmlStore)
  // and the current HTML so the caller can push it to the store.
  const buildCommentPrompt = useCallback(
    (
      comments: {
        elementDesc: string
        text: string
        pageX?: number
        pageY?: number
        anchor?: DesignElementAnchor
        pageAssets?: DesignPageAssetRef[]
      }[],
      state: TabState
    ): { prompt: string } => {
      const activeVarId = state.activeVariationId
      const variantNote = activeVarId ? `\n[正在迭代变体 ${activeVarId.toUpperCase()}。]` : ""
      const commentLines = comments
        .map((c, i) => {
          const anchorText = getAnchoredElementSummary(c.anchor)
          const coordText =
            typeof c.pageX === "number" && typeof c.pageY === "number"
              ? `；坐标 x:${Math.round(c.pageX)}, y:${Math.round(c.pageY)}`
              : ""
          const images = c.pageAssets
            ?.map(({ filename, relativeSrc }) => `${filename} (${relativeSrc})`)
            .join("、")
          return `[${i + 1}] 元素 (${c.elementDesc}${anchorText ? `；${anchorText}` : ""}${coordText}): ${c.text}${images ? `\n此标记的页面图片：${images}` : ""}`
        })
        .join("\n")

      const prompt = `用户通过 Comment 模式在设计上标注了以下修改意见。请严格按照每条批注对对应元素进行修改，其他部分完全保持不变：

${commentLines}${variantNote}`

      return { prompt }
    },
    []
  )

  // ── Send a single comment directly (without saving to list) ─
  const handleSendDraftComment = useCallback(
    (text: string, elementDesc: string) => {
      const tabId = activeTabId
      const state = tabStates[tabId]
      if (!state || !text.trim()) return

      const draft = state.draftComment
      const pageAssets = draft?.pageAssets ?? []
      if (!validatePageAssetSubmission(state, pageAssets)) return
      const { prompt } = buildCommentPrompt(
        [
          {
            elementDesc,
            text,
            pageX: draft?.pageX,
            pageY: draft?.pageY,
            anchor: draft?.anchor,
            pageAssets: draft?.pageAssets
          }
        ],
        state
      )
      const cleanMsg = `📝 ${text.trim().slice(0, 60)}`
      const rollbackSnapshot = makeIterationRollbackSnapshot(
        state,
        getDesignSessionClient().get(currentSessionIdRef.current ?? "")?.state
      )
      if (rollbackSnapshot && draft) {
        rollbackSnapshot.comments = [
          ...rollbackSnapshot.comments,
          {
            id: uuid(),
            pageX: draft.pageX,
            pageY: draft.pageY,
            text: text.trim(),
            elementDesc,
            anchor: draft.anchor,
            pageAssets: draft.pageAssets,
            createdAt: Date.now()
          }
        ]
        rollbackSnapshot.draftComment = null
        rollbackSnapshot.activeCommentId = null
      }

      updateTs(tabId, (prev) => ({
        draftComment: null,
        activeCommentId: null,
        messages: [...prev.messages, { role: "user" as const, content: cleanMsg }]
      }))
      startGeneration(
        prompt,
        tabId,
        true,
        state?.selectedModelId ?? undefined,
        cleanMsg,
        undefined,
        state?.selectedSkill ?? undefined,
        state.artifactPath,
        false,
        rollbackSnapshot,
        [{ ...draft?.anchor, instruction: text }],
        undefined,
        pageAssets
      )
    },
    [
      activeTabId,
      tabStates,
      updateTs,
      startGeneration,
      buildCommentPrompt,
      validatePageAssetSubmission
    ]
  )

  // ── Send a saved comment pin → model ─────────────────────
  const handleSendComment = useCallback(
    (commentId: string, overrideText?: string) => {
      const tabId = activeTabId
      const state = tabStates[tabId]
      if (!state) return

      const comment = state.comments.find((c) => c.id === commentId)
      if (!comment) return
      const pageAssets = comment.pageAssets ?? []
      if (!validatePageAssetSubmission(state, pageAssets)) return

      const text = overrideText ?? comment.text
      const { prompt } = buildCommentPrompt(
        [
          {
            elementDesc: comment.elementDesc,
            text,
            pageX: comment.pageX,
            pageY: comment.pageY,
            anchor: comment.anchor,
            pageAssets: comment.pageAssets
          }
        ],
        state
      )
      const cleanMsg = `📝 ${text.trim().slice(0, 60)}`
      const rollbackSnapshot = makeIterationRollbackSnapshot(
        state,
        getDesignSessionClient().get(currentSessionIdRef.current ?? "")?.state
      )

      if (rollbackSnapshot)
        rollbackSnapshot.comments = rollbackSnapshot.comments.map((item) =>
          item.id === commentId ? { ...item, text } : item
        )

      updateTs(tabId, (prev) => ({
        comments: prev.comments.filter((c) => c.id !== commentId),
        draftComment: null,
        activeCommentId: null,
        messages: [...prev.messages, { role: "user" as const, content: cleanMsg }]
      }))
      startGeneration(
        prompt,
        tabId,
        true,
        state?.selectedModelId ?? undefined,
        cleanMsg,
        undefined,
        undefined,
        state.artifactPath,
        false,
        rollbackSnapshot,
        [{ ...comment.anchor, instruction: text }],
        undefined,
        pageAssets
      )
    },
    [
      activeTabId,
      tabStates,
      updateTs,
      startGeneration,
      buildCommentPrompt,
      validatePageAssetSubmission
    ]
  )

  // ── Edit a saved comment's text ───────────────────────────
  const handleEditComment = useCallback(
    (commentId: string, newText: string) => {
      updateTs(activeTabId, (prev) => ({
        comments: prev.comments.map((c) => (c.id === commentId ? { ...c, text: newText } : c))
      }))
    },
    [activeTabId, updateTs]
  )

  // ── Edit select: apply a style property to the selected element live ─
  const handleEditStyleChange = useCallback(
    (property: string | Record<string, string>, value?: unknown) => {
      const camelCase = (key: string) =>
        key
          .replace(/^-webkit-/, "webkit-")
          .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
      const styles =
        typeof property === "string"
          ? { [property]: value }
          : Object.fromEntries(
              Object.entries(property).map(([key, text]) => [camelCase(key), text])
            )
      if (window.api.design.sessions.edit) directEditor.changeStyle(property, value)
      else
        for (const [key, next] of Object.entries(styles))
          sendToIframe(iframeRef.current, { type: "__edit_style", property: key, value: next })
      updateTs(activeTabId, (prev) =>
        prev.selectedElement
          ? {
              selectedElement: {
                ...prev.selectedElement,
                styles: { ...prev.selectedElement.styles, ...styles } as ElementStyles
              }
            }
          : {}
      )
    },
    [activeTabId, updateTs, directEditor.changeStyle]
  )

  // ── Apply ALL saved comments → send to model ─────────────
  const handleApplyComments = useCallback(() => {
    const tabId = activeTabId
    const state = tabStates[tabId]
    const pending = state?.comments ?? []
    if (!state || pending.length === 0) return
    const pageAssets = pending.flatMap((comment) => comment.pageAssets ?? [])
    if (!validatePageAssetSubmission(state, pageAssets)) return

    const { prompt } = buildCommentPrompt(
      pending.map((c) => ({
        elementDesc: c.elementDesc,
        text: c.text,
        pageX: c.pageX,
        pageY: c.pageY,
        anchor: c.anchor,
        pageAssets: c.pageAssets
      })),
      state
    )
    const cleanMsg = `📝 发送 ${pending.length} 条批注`
    const rollbackSnapshot = makeIterationRollbackSnapshot(
      state,
      getDesignSessionClient().get(currentSessionIdRef.current ?? "")?.state
    )

    updateTs(tabId, (prev) => ({
      comments: [],
      draftComment: null,
      activeCommentId: null,
      messages: [...prev.messages, { role: "user" as const, content: cleanMsg }]
    }))

    startGeneration(
      prompt,
      tabId,
      true,
      state?.selectedModelId ?? undefined,
      cleanMsg,
      undefined,
      state?.selectedSkill ?? undefined,
      state.artifactPath,
      false,
      rollbackSnapshot,
      pending.map((comment) => ({ ...comment.anchor, instruction: comment.text })),
      undefined,
      pageAssets
    )
  }, [
    activeTabId,
    tabStates,
    updateTs,
    startGeneration,
    buildCommentPrompt,
    validatePageAssetSubmission
  ])

  const collectDrawElementLabels = useCallback((points: DrawPoint[]): string[] => {
    const doc = iframeRef.current?.contentDocument
    if (!doc || points.length === 0) return []

    const sampleCount = Math.min(6, points.length)
    const step = Math.max(1, Math.floor(points.length / sampleCount))
    const sampledPoints = points.filter((_, index) => index % step === 0).slice(0, sampleCount)
    const seen = new Set<string>()
    sampledPoints.forEach((point) => {
      const element = designElementAtPoint(doc, point)
      const label = getDrawElementLabel(element)
      if (label) seen.add(label)
    })
    return Array.from(seen).slice(0, 8)
  }, [])

  const collectDrawElementHint = useCallback(
    (stroke: DrawStroke): DrawElementHint => {
      return { strokeId: stroke.id, elements: collectDrawElementLabels(stroke.points) }
    },
    [collectDrawElementLabels]
  )

  const handleDrawNoteDraft = useCallback(
    (point: DrawPoint) => {
      if (activeAssetPreviewRef.current) {
        const resolvedMap = new Map(
          (resolvedAnnotationsRef.current?.strokes ?? []).map((item) => [item.id, item.points])
        )
        updateTs(activeTabId, (prev) => ({
          draftDrawNote: {
            pageX: point.x,
            pageY: point.y,
            elements: [],
            strokeId: pickStrokeIdForNotePoint(
              prev.drawStrokes.map((s) => ({
                id: s.id,
                points: resolvedMap.get(s.id) ?? s.points,
                anchorElement: null
              })),
              point,
              null
            )
          }
        }))
        void queryCanvasRpc<{ anchor?: DesignElementAnchor; elements?: string[] }>(
          "__design_query_point_anchor",
          { point }
        ).then((reply) => {
          if (!reply) return
          const latestResolvedMap = new Map(
            (resolvedAnnotationsRef.current?.strokes ?? []).map((item) => [item.id, item.points])
          )
          updateTs(activeTabId, (prev) => {
            if (
              !prev.draftDrawNote ||
              prev.draftDrawNote.pageX !== point.x ||
              prev.draftDrawNote.pageY !== point.y
            ) {
              return {}
            }
            const nextAnchor = reply.anchor ?? prev.draftDrawNote.anchor
            const nextElements = nextAnchor?.label
              ? [nextAnchor.label]
              : reply.elements?.length
                ? reply.elements
                : prev.draftDrawNote.elements
            const strokeId =
              prev.draftDrawNote.strokeId ??
              pickStrokeIdForNotePoint(
                prev.drawStrokes.map((s) => ({
                  id: s.id,
                  points: latestResolvedMap.get(s.id) ?? s.points,
                  anchorElement: null
                })),
                point,
                null
              )
            return {
              draftDrawNote: {
                ...prev.draftDrawNote,
                anchor: nextAnchor,
                elements: nextElements,
                strokeId
              }
            }
          })
        })
        return
      }

      const doc = iframeRef.current?.contentDocument ?? null
      const anchor = getPointAnchor(doc, point)
      const elements = anchor?.label ? [anchor.label] : collectDrawElementLabels([point])
      updateTs(activeTabId, (prev) => ({
        draftDrawNote: {
          pageX: point.x,
          pageY: point.y,
          anchor,
          elements,
          strokeId: findStrokeForNotePoint(doc, prev.drawStrokes, point, anchor)
        }
      }))
    },
    [activeTabId, updateTs, collectDrawElementLabels, queryCanvasRpc]
  )

  const handleDrawNoteSubmit = useCallback(
    (text: string) => {
      const value = text.trim()
      if (!value) {
        updateTs(activeTabId, { draftDrawNote: null })
        return
      }
      updateTs(activeTabId, (prev) => {
        if (!prev.draftDrawNote) return {}
        const note: DrawNote = {
          id: uuid(),
          pageX: prev.draftDrawNote.pageX,
          pageY: prev.draftDrawNote.pageY,
          anchor: prev.draftDrawNote.anchor,
          text: value,
          elements: prev.draftDrawNote.elements,
          createdAt: Date.now(),
          strokeId: prev.draftDrawNote.strokeId
        }
        return {
          drawNotes: [...prev.drawNotes, note],
          draftDrawNote: null
        }
      })
    },
    [activeTabId, updateTs]
  )

  const handleDrawNoteCancel = useCallback(() => {
    updateTs(activeTabId, { draftDrawNote: null })
  }, [activeTabId, updateTs])

  const handleDrawToolModeChange = useCallback(
    (mode: DrawToolMode) => {
      updateTs(activeTabId, { drawToolMode: mode, draftDrawNote: null })
    },
    [activeTabId, updateTs]
  )

  const handleDrawStrokeComplete = useCallback(
    (stroke: DrawStroke) => {
      if (activeAssetPreviewRef.current) {
        updateTs(activeTabId, (prev) => {
          const resolvedStrokeMap = new Map(
            (resolvedAnnotationsRef.current?.strokes ?? []).map((item) => [item.id, item.points])
          )
          const resolvedNoteMap = new Map(
            (resolvedAnnotationsRef.current?.notes ?? []).map((item) => [item.id, item.point])
          )
          const nextStrokes = [...prev.drawStrokes, stroke]
          const strokesInput = nextStrokes.map((s) => ({
            id: s.id,
            points: resolvedStrokeMap.get(s.id) ?? s.points,
            anchorElement: null
          }))
          return {
            drawStrokes: nextStrokes,
            drawNotes: prev.drawNotes.map((note) => {
              const notePoint = resolvedNoteMap.get(note.id) ?? { x: note.pageX, y: note.pageY }
              const strokeId = pickStrokeIdForNotePoint(strokesInput, notePoint, null)
              return strokeId ? { ...note, strokeId } : { ...note, strokeId: undefined }
            })
          }
        })
        void queryCanvasRpc<{
          anchor?: DesignElementAnchor
          anchoredPoints?: AnchoredDrawPoint[]
          elements?: string[]
        }>("__design_query_stroke_anchor", { points: stroke.points }).then((reply) => {
          if (!reply) return
          updateTs(activeTabId, (prev) => {
            if (!prev.drawStrokes.some((s) => s.id === stroke.id)) return {}
            return {
              drawStrokes: prev.drawStrokes.map((s) =>
                s.id === stroke.id
                  ? {
                      ...s,
                      anchor: reply.anchor ?? s.anchor,
                      anchoredPoints: reply.anchoredPoints ?? s.anchoredPoints
                    }
                  : s
              ),
              drawElementHints: [
                ...prev.drawElementHints.filter((item) => item.strokeId !== stroke.id),
                { strokeId: stroke.id, elements: reply.elements ?? [] }
              ]
            }
          })
        })
        return
      }

      const doc = iframeRef.current?.contentDocument ?? null
      const anchor = getDominantPointAnchor(doc, stroke.points)
      const anchoredStroke: DrawStroke = {
        ...stroke,
        anchor,
        anchoredPoints: anchor ? anchorPointsForStroke(doc, { ...stroke, anchor }) : undefined
      }
      const hint = collectDrawElementHint(anchoredStroke)
      updateTs(activeTabId, (prev) => ({
        drawStrokes: [...prev.drawStrokes, anchoredStroke],
        drawElementHints: [
          ...prev.drawElementHints.filter((item) => item.strokeId !== anchoredStroke.id),
          hint
        ],
        // Note-first flow: when a new stroke appears, re-evaluate ALL notes against ALL strokes.
        // This ensures nested frames obey "smallest area wins" regardless of draw order.
        drawNotes: prev.drawNotes.map((note) => {
          const notePoint = resolveAnchorPagePoint(doc, note.anchor) ?? {
            x: note.pageX,
            y: note.pageY
          }
          const strokeId = findStrokeForNotePoint(
            doc,
            [...prev.drawStrokes, anchoredStroke],
            notePoint,
            note.anchor
          )
          return strokeId ? { ...note, strokeId } : { ...note, strokeId: undefined }
        })
      }))
    },
    [activeTabId, updateTs, collectDrawElementHint, queryCanvasRpc]
  )

  const handleUndoDrawStroke = useCallback(() => {
    updateTs(activeTabId, (prev) => {
      const removedStroke = prev.drawStrokes[prev.drawStrokes.length - 1]
      const removedNote = prev.drawNotes[prev.drawNotes.length - 1]
      if (removedNote && (!removedStroke || removedNote.createdAt > removedStroke.createdAt)) {
        return {
          drawNotes: prev.drawNotes.slice(0, -1),
          draftDrawNote: null
        }
      }
      return {
        drawStrokes: prev.drawStrokes.slice(0, -1),
        drawElementHints: removedStroke
          ? prev.drawElementHints.filter((hint) => hint.strokeId !== removedStroke.id)
          : prev.drawElementHints,
        // Keep the note's text, just drop the link — undoing a stroke shouldn't delete what was written.
        drawNotes: removedStroke
          ? prev.drawNotes.map((note) =>
              note.strokeId === removedStroke.id ? { ...note, strokeId: undefined } : note
            )
          : prev.drawNotes,
        draftDrawNote: null
      }
    })
  }, [activeTabId, updateTs])

  const handleClearDrawStrokes = useCallback(() => {
    updateTs(activeTabId, {
      drawStrokes: [],
      drawElementHints: [],
      drawNotes: [],
      draftDrawNote: null
    })
  }, [activeTabId, updateTs])

  const handleDrawWheel = useCallback(
    (deltaX: number, deltaY: number) => {
      const wrapper = previewScrollRef.current
      const beforeLeft = wrapper?.scrollLeft ?? 0
      const beforeTop = wrapper?.scrollTop ?? 0
      wrapper?.scrollBy({ left: deltaX, top: deltaY, behavior: "auto" })

      const usedX = wrapper ? wrapper.scrollLeft - beforeLeft : 0
      const usedY = wrapper ? wrapper.scrollTop - beforeTop : 0
      const state = tabStatesRef.current[activeTabIdRef.current]
      const scale = Math.max((state?.zoom ?? 100) / 100, 0.25)
      const remainingX = deltaX - usedX
      const remainingY = deltaY - usedY
      if (Math.abs(remainingX) > 0.5 || Math.abs(remainingY) > 0.5) {
        const bridge = activeAssetPreviewRef.current
        if (bridge) {
          iframeRef.current?.contentWindow?.postMessage(
            {
              type: "__design_scroll_by",
              previewInstanceId: bridge.previewInstanceId,
              left: remainingX / scale,
              top: remainingY / scale
            },
            bridge.origin
          )
        } else {
          iframeRef.current?.contentWindow?.scrollBy({
            left: remainingX / scale,
            top: remainingY / scale,
            behavior: "auto"
          })
        }
      } else {
        updatePreviewScrollState()
      }
    },
    [updatePreviewScrollState]
  )

  const buildDrawPrompt = useCallback(
    (state: TabState, userInstruction = ""): { prompt: string } => {
      const activeVarId = state.activeVariationId
      const variantNote = activeVarId ? `\n[正在迭代变体 ${activeVarId.toUpperCase()}。]` : ""
      const hintsByStroke = new Map(
        state.drawElementHints.map((hint) => [hint.strokeId, hint.elements])
      )
      const isCrossOrigin = Boolean(activeAssetPreviewRef.current)
      const resolvedSnapshot = resolvedAnnotationsRef.current
      const doc = isCrossOrigin ? null : (iframeRef.current?.contentDocument ?? null)
      const instruction = userInstruction.trim()
      const instructionLine = instruction
        ? `\n适用于全部标记的用户补充说明：${instruction}\n`
        : "\n用户没有补充整体说明。请以每个标记区域自带的用户说明为准；没有说明的区域，按需要重点优化或修正的 UI 区域处理。\n"

      // Render one note's detail lines, indented under its owning region.
      const describeNote = (note: DrawNote, label: string, indent: string): string => {
        const elementText =
          note.elements.length > 0 ? `；接近元素：${note.elements.join(", ")}` : ""
        const resolvedPoint = isCrossOrigin
          ? (resolvedSnapshot?.notes.find((n) => n.id === note.id)?.point ?? null)
          : resolveAnchorPagePoint(doc, note.anchor)
        const pageX = resolvedPoint?.x ?? note.pageX
        const pageY = resolvedPoint?.y ?? note.pageY
        const anchorText = getAnchoredElementSummary(note.anchor)
        const orphanText = note.anchor && !resolvedPoint ? "；anchor 未找到，已退回旧坐标" : ""
        return `${indent}${label}：${note.text}\n${indent}  （note 坐标 x:${Math.round(pageX)}, y:${Math.round(pageY)}${elementText}${anchorText ? `；锚点：${anchorText}` : ""}${orphanText}）`
      }

      // Only strokes that actually render become regions; notes must bucket against the same
      // list, otherwise a note owned by a skipped stroke would vanish from the prompt entirely.
      const regionStrokes = state.drawStrokes.filter((stroke) => stroke.points.length > 0)

      const notesByStroke = new Map<string, DrawNote[]>()
      const looseNotes: DrawNote[] = []
      for (const note of state.drawNotes) {
        const ownerId = note.strokeId
        const owner = ownerId ? regionStrokes.find((stroke) => stroke.id === ownerId) : undefined
        if (!owner) {
          looseNotes.push(note)
          continue
        }
        const bucket = notesByStroke.get(owner.id)
        if (bucket) bucket.push(note)
        else notesByStroke.set(owner.id, [note])
      }

      // Each region + its notes form one self-contained instruction unit.
      const regionBlocks = regionStrokes
        .map((stroke, index) => {
          const resolvedStroke = isCrossOrigin
            ? resolvedSnapshot?.strokes.find((s) => s.id === stroke.id)
            : undefined
          const resolvedPoints = isCrossOrigin
            ? (resolvedStroke?.points ?? stroke.points)
            : resolveAnchoredStrokePoints(doc, stroke)
          const xs = resolvedPoints.map((point) => point.x)
          const ys = resolvedPoints.map((point) => point.y)
          const minX = Math.round(Math.min(...xs))
          const maxX = Math.round(Math.max(...xs))
          const minY = Math.round(Math.min(...ys))
          const maxY = Math.round(Math.max(...ys))
          const elements = hintsByStroke.get(stroke.id)?.filter(Boolean) ?? []
          const elementText = elements.length > 0 ? `；覆盖/接近元素：${elements.join(", ")}` : ""
          const anchorText = getAnchoredElementSummary(stroke.anchor)
          const isOrphaned = isCrossOrigin
            ? Boolean(stroke.anchor && resolvedStroke?.orphaned)
            : Boolean(stroke.anchor && resolvedPoints === stroke.points)
          const orphanText = isOrphaned ? "；anchor 未找到，已退回旧坐标" : ""
          const header = `[区域 ${index + 1}] 区域 x:${minX}-${maxX}, y:${minY}-${maxY}；${stroke.color} 画笔，粗细 ${stroke.width}px，${resolvedPoints.length} 个点${elementText}${anchorText ? `；锚点：${anchorText}` : ""}${orphanText}`
          const ownNotes = notesByStroke.get(stroke.id) ?? []
          const body =
            ownNotes.length > 0
              ? ownNotes
                  .map((note, noteIndex) =>
                    describeNote(
                      note,
                      ownNotes.length > 1 ? `用户说明 ${noteIndex + 1}` : "用户说明",
                      "  "
                    )
                  )
                  .join("\n")
              : "  用户没有为该区域写说明，请把它当作需要重点优化或修正的 UI 区域。"
          return `${header}\n${body}`
        })
        .join("\n\n")

      const looseNoteLines = looseNotes
        .map((note, index) => describeNote(note, `[note ${index + 1}] 内容`, ""))
        .join("\n")

      const looseSection =
        looseNotes.length > 0
          ? `\n\n未绑定到任何绘制区域的独立 note（按坐标/锚点自行定位）：\n${looseNoteLines}`
          : ""

      const prompt = `用户通过 Draw 模式直接在设计预览上做了标记。红色画线表示视觉指向和编辑意图：线条圈出的、划过的或指向的区域是需要重点调整的区域。每个「区域」及其下方的用户说明属于同一条指令——该说明只描述这个区域要怎么改，不要把它套用到其他区域。有用户说明时优先按说明执行。不要把画线或 note 本身渲染进最终页面。请根据标记位置对当前设计做有针对性的视觉优化，保持未标记区域尽量不变。
${instructionLine}

标记区域：
${regionBlocks || "无"}${looseSection}${variantNote}`

      return { prompt }
    },
    []
  )

  const handleSendDrawStrokes = useCallback(() => {
    const tabId = activeTabId
    const state = tabStatesRef.current[tabId]
    const annotationCount = (state?.drawStrokes.length ?? 0) + (state?.drawNotes.length ?? 0)
    if (!state || annotationCount === 0) return

    const userInstruction = state.inputValue.trim()
    const { prompt } = buildDrawPrompt(state, userInstruction)
    const cleanMsg = userInstruction
      ? `✏️ ${userInstruction.slice(0, 60)}`
      : `✏️ 发送 ${annotationCount} 条绘制标记`
    const rollbackSnapshot = makeIterationRollbackSnapshot(
      state,
      getDesignSessionClient().get(currentSessionIdRef.current ?? "")?.state
    )

    if (activeAssetPreviewRef.current) {
      const resolvedSnapshot = resolvedAnnotationsRef.current
      const strokesSnapshot = [...state.drawStrokes]
      const notesSnapshot = [...state.drawNotes]
      updateTs(tabId, (prev) => ({
        inputValue: "",
        drawStrokes: [],
        drawElementHints: [],
        drawNotes: [],
        draftDrawNote: null,
        messages: [...prev.messages, { role: "user" as const, content: cleanMsg }]
      }))
      void (async () => {
        const strokeTargets = await Promise.all(
          strokesSnapshot.map(async (stroke) => {
            const pts =
              resolvedSnapshot?.strokes.find((s) => s.id === stroke.id)?.points ?? stroke.points
            const reply = await queryCanvasRpc<{ sampledAnchors?: DesignElementAnchor[] }>(
              "__design_query_stroke_anchor",
              { points: pts }
            )
            const list = reply?.sampledAnchors?.length
              ? reply.sampledAnchors
              : stroke.anchor
                ? [stroke.anchor]
                : []
            const instruction =
              notesSnapshot
                .filter((note) => note.strokeId === stroke.id)
                .map((note) => note.text)
                .join("；") || userInstruction
            return list.map((anchor) => ({ ...anchor, instruction }))
          })
        )
        const patchTargets = [
          ...strokeTargets.flat(),
          ...notesSnapshot
            .filter((note) => !note.strokeId)
            .map((note) => ({ ...note.anchor, instruction: note.text }))
        ]
        startGeneration(
          prompt,
          tabId,
          true,
          state?.selectedModelId ?? undefined,
          cleanMsg,
          undefined,
          undefined,
          state.artifactPath,
          false,
          rollbackSnapshot,
          patchTargets
        )
      })()
      return
    }

    updateTs(tabId, (prev) => ({
      inputValue: "",
      drawStrokes: [],
      drawElementHints: [],
      drawNotes: [],
      draftDrawNote: null,
      messages: [...prev.messages, { role: "user" as const, content: cleanMsg }]
    }))

    startGeneration(
      prompt,
      tabId,
      true,
      state?.selectedModelId ?? undefined,
      cleanMsg,
      undefined,
      undefined,
      state.artifactPath,
      false,
      rollbackSnapshot,
      [
        ...state.drawStrokes.flatMap((stroke) => {
          const doc = iframeRef.current?.contentDocument ?? null
          const points = resolveAnchoredStrokePoints(doc, stroke)
          const step = Math.max(1, Math.floor(points.length / 12))
          const anchors = points
            .filter((_p, i) => i % step === 0)
            .slice(0, 12)
            .map((p) => getPointAnchor(doc, p))
            .filter((a): a is DesignElementAnchor => !!a)
          const unique = new Map(anchors.map((a) => [a.nodeId || a.selector, a]))
          if (!unique.size && stroke.anchor)
            unique.set(stroke.anchor.nodeId || stroke.anchor.selector, stroke.anchor)
          const instruction =
            state.drawNotes
              .filter((note) => note.strokeId === stroke.id)
              .map((note) => note.text)
              .join("；") || userInstruction
          return [...unique.values()].map((anchor) => ({ ...anchor, instruction }))
        }),
        ...state.drawNotes
          .filter((note) => !note.strokeId)
          .map((note) => ({ ...note.anchor, instruction: note.text }))
      ]
    )
  }, [activeTabId, updateTs, startGeneration, buildDrawPrompt, queryCanvasRpc])

  const goalDraftSessionRef = useRef<string | null>(null)
  const handleDesignGoalCommand = useCallback(async (message: string) => {
    const client = getDesignSessionClient()
    let sessionId = currentSessionId
    try {
      const command = parseDesignGoalSlashCommand(message)
      if (!sessionId && draft && command.type !== "set") {
        showToast("当前草稿尚未创建设计会话，只有 /goal <objective> 可以创建会话")
        return
      }
      if (!sessionId && draft) {
        const materialized = await ensureDraftSession(selectedDesignSystem)
        sessionId = materialized.id
        await client.open(sessionId)
        setGoalDraftSessionId(sessionId)
        if (goalDraftSessionRef.current !== sessionId && draft.draftId) {
          const transferred = await window.api.design.transferDraftAttachments(draft.draftId, sessionId)
          if (!transferred.success) throw new Error(transferred.error || "迁移设计附件失败")
          goalDraftSessionRef.current = sessionId
        }
        const migratedFiles = (draft.state.attachedFiles ?? []).map((file) =>
          file.attachmentScope === "design-draft"
            ? { ...file, attachmentScope: "design" as const }
            : file
        )
        ComposerFileJobs.rekey(`design-draft:${draft.draftId}`, `design:${sessionId}`, {
          kind: "design",
          designSessionId: sessionId,
          workspacePath: materialized.workspacePath
        })
        if (migratedFiles.length || draft.state.attachedFiles) {
          await client.patch(sessionId, { attachedFiles: migratedFiles.length ? migratedFiles : null })
          updateTs(activeTabId, { attachedFiles: migratedFiles.length ? migratedFiles : null })
        }
        await syncContextFilesToWorkspace(
          { codeContext: draft.state.codeContext ?? null, attachedFiles: migratedFiles },
          sessionId,
          () => true
        )
        finishDesignDraft(draft)
        // Materialization must become visible before goalControl can fail or start asynchronously.
        showDesignSession(sessionId, "ai")
      }
      if (!sessionId) {
        showToast("当前没有可用的设计会话，请先打开或创建设计")
        return
      }
      const effectiveModelId = normalizeDesignModelId(ts.selectedModelId ?? creationOptions.preferredModelId ?? "") || undefined
      const needsModelSync = Boolean(effectiveModelId) &&
        (sessionId !== currentSessionIdRef.current || ts.selectedModelId !== effectiveModelId)
      if (effectiveModelId && needsModelSync) {
        await updateTs(activeTabId, { selectedModelId: effectiveModelId }, undefined, true, true)
        await client.patch(sessionId, { selectedModelId: effectiveModelId })
      }
      const result = await client.goalControl(sessionId, message, { modelId: effectiveModelId })
      setDesignGoalProjection(result.projection)
      if (result.notice) showToast(result.notice)
      if (result.startedRun) {
        await client.patch(sessionId, { inputValue: "" })
        if (sessionId === currentSessionIdRef.current)
          await updateTs(activeTabId, { inputValue: "" }, undefined, true, true)
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error))
    }
  }, [activeTabId, creationOptions.preferredModelId, currentSessionId, draft, ensureDraftSession, selectedDesignSystem, showDesignSession, showToast, syncContextFilesToWorkspace, ts.selectedModelId, updateTs])

  const handleGoalPanelControl = useCallback(async (command: "pause" | "resume" | "clear") => {
    if (goalControlPending) return
    setGoalControlPending(true)
    try {
      await handleDesignGoalCommand(`/goal ${command}`)
    } finally {
      setGoalControlPending(false)
    }
  }, [goalControlPending, handleDesignGoalCommand])

  // ── Send message ──────────────────────────────────────────

  const handleSend = useCallback(async () => {
    const localDraft = target.kind === "draft" ? target.draft : undefined
    const epoch = sessionEpochRef.current
    const origin: DesignRunOrigin | undefined =
      captureRunOrigin() ??
      (localDraft
        ? {
            sessionId: localDraft.draftId,
            isCurrent: () => sessionEpochRef.current === epoch
          }
        : undefined)
    if (
      !origin ||
      pendingSendRef.current ||
      canvasCreation.current ||
      conversionRef.current ||
      browserImport.active() ||
      figJobRef.current ||
      pixsoImportRef.current ||
      localImportRef.current
    )
      return
    const rawGoalCommand = tabStatesRef.current[activeTabId]?.inputValue?.trim() ?? ""
    if (parseDesignGoalSlashCommand(rawGoalCommand).type !== "none") {
      await handleDesignGoalCommand(rawGoalCommand)
      return
    }
    if (attachmentLoadingRef.current) {
      showToast("正在读取附件，请稍候再发送")
      return
    }
    if (designFileJobs.controller.hasUnresolved()) {
      showToast("附件尚未处理完成，请重试或移除失败附件")
      return
    }
    const draft = tabStatesRef.current[activeTabId]
    if (
      !draft ||
      draft.pendingUserInput ||
      ["asking", "questions_ready", "generating"].includes(draft.generationState) ||
      (briefConfirmation.current?.sessionId === origin.sessionId &&
        briefConfirmation.current.sending)
    )
      return
    let composerRevision = composerRevisionRef.current
    const submission = {
      sessionId: origin.sessionId,
      requestId: uuid(),
      inputRevision: inputRevisionRef.current
    }
    const isCurrent = () =>
      origin.isCurrent() &&
      pendingSendRef.current === submission &&
      composerRevisionRef.current === composerRevision
    const prompt = designComposerPrompt(draft)
    if (!prompt) return
    if (draft.canvas) {
      const modelId = normalizeDesignModelId(draft.selectedModelId) ?? undefined
      if (!modelId) {
        showToast("请先选择已配置的模型")
        return
      }
      if (
        (draft.attachedImage || hasVisualDesignAttachments(draft.attachedFiles)) &&
        !findDesignCatalogModel(availableModels, modelId)?.inputModalities?.includes("image")
      ) {
        showToast(DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR)
        return
      }
      if (shouldUseReadOnlyAnswer(prompt, draft)) {
        pendingSendRef.current = submission
        try {
          await getDesignSessionClient().flushCanvas()
          if (!isCurrent()) return
          await startManagedRun(
            {
              kind: "answer",
              intent: "read_only",
              prompt,
              cleanUserMsg: prompt,
              modelId,
              attachmentImageIds: designAttachmentImageIds(draft.attachedFiles),
              attachments: draft.attachedFiles ?? undefined,
              imageData: draft.attachedImage?.base64,
              mimeType: draft.attachedImage?.mimeType,
            imageDataList: draft.attachedImage
              ? [{ base64: draft.attachedImage.base64, mimeType: draft.attachedImage.mimeType }]
              : undefined,
              pageAssetIds: draft.attachedPageAssets?.map((asset) => asset.assetId),
              pageAssetNotes: Object.fromEntries(
                (draft.attachedPageAssets ?? []).map((asset) => [asset.assetId, { role: asset.role, note: asset.note }])
              ),
              canvasImages: draft.attachedCanvasImages,
              readOnlyAnnotations: {
                comments: draft.comments,
                drawStrokes: draft.drawStrokes,
                drawNotes: draft.drawNotes,
                drawElementHints: draft.drawElementHints
              }
            },
            {
              ...origin,
              isCurrent,
              composerRequest: {
                requestId: submission.requestId,
                submittedUserMessage: { role: "user", content: prompt }
              }
            }
          )
        } finally {
          if (pendingSendRef.current === submission) pendingSendRef.current = null
        }
        return
      }
      const attachments = [
        ...(draft.attachedFiles ?? []).map(
          (file): MessageAttachment => ({ filename: file.filename, kind: "doc" })
        ),
        ...(draft.attachedCanvasImages ?? []).map(
          (image): MessageAttachment => ({
            filename: image.filename,
            kind: "doc",
            meta: `${image.width} × ${image.height}`
          })
        )
      ]
      pendingSendRef.current = submission
      try {
        await getDesignSessionClient().flushCanvas()
        if (!isCurrent()) return
        const firstTurn = needsDesignBrief(draft)
        await startManagedRun(
          {
            kind: firstTurn ? firstDesignRunKind("vector", prompt, {
              hasExistingDesign: Boolean(draft.canvasRun?.latestRevision),
              briefPending: draft.brief?.status === "pending"
            }) : "canvas",
            prompt,
            modelId,
            canvasPlanningProfile:
              draft.canvasPlanningProfile ??
              (requirementEntry ? "requirement-prototype" : undefined),
            multiPageMode: draft.multiPageMode,
            firstTurn
          },
          {
            ...origin,
            isCurrent,
            composerRequest: {
              requestId: submission.requestId,
              submittedUserMessage: {
                role: "user",
                content: prompt,
                attachments,
                imageAttachmentIds: designAttachmentImageIds(draft.attachedFiles),
                imageUrl: undefined
              }
            }
          }
        )
      } catch (error) {
        if (origin.isCurrent()) showToast(error instanceof Error ? error.message : String(error))
      } finally {
        if (pendingSendRef.current === submission) pendingSendRef.current = null
      }
      return
    }
    const attachedImage = draft?.attachedImage ?? null
    let effectiveAttachedImage = attachedImage
    const attachedPageAssets = draft?.attachedPageAssets ?? []
    const pinnedComments = attachedPageAssets.length ? (draft?.comments ?? []) : []
    const pageAssets = [
      ...attachedPageAssets,
      ...pinnedComments.flatMap((comment) => comment.pageAssets ?? [])
    ]
    const selectedModelId = normalizeDesignModelId(draft?.selectedModelId) ?? undefined
    const selectedSkill = normalizeDesignSkillReference(draft.selectedSkill)
    const codeContext = draft?.codeContext ?? null
    const attachedFiles =
      draft.attachedFiles ??
      (draft.brief?.status === "pending" ? (draft.brief.files ?? null) : null)
    const visualAttachments = (attachedFiles ?? []).filter((file) => file.image || file.embeddedImages?.length)
    const selectedModel = selectedModelId
      ? findDesignCatalogModel(availableModels, selectedModelId)
      : availableModels.find((model) => model.available === true)
    if (!selectedModel || !(selectedModel.selectable ?? selectedModel.available !== false)) {
      showToast("当前没有可用的模型，请先在设置中配置或重新选择模型")
      return
    }
    let effectiveAttachedFiles = attachedFiles
    let effectiveVisualAttachments = visualAttachments
    let omitVisualAttachments = false
    if ((attachedImage || hasVisualDesignAttachments(attachedFiles)) && !selectedModel.inputModalities?.includes("image")) {
      if (visualAttachments.some((file) => !file.content.trim())) {
        showToast(DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR)
        return
      }
      if (!window.confirm("当前模型不支持视觉附件。是否仅发送文档正文？")) return
      effectiveAttachedImage = null
      effectiveAttachedFiles = stripDesignVisualAttachments(attachedFiles ?? [])
      effectiveVisualAttachments = []
      omitVisualAttachments = true
    }

    const workspaceRequirementReason = getWorkspaceRequirementReason({
      selectedSkill,
      codeContext,
      prompt
    })
    if (!localDraft && !workspacePath && workspaceRequirementReason) {
      showToast(`${workspaceRequirementReason}，请先选择工作目录。`)
      return
    }

    if (
      localDraft &&
      draft.outputMode === "vector" &&
      effectiveAttachedFiles?.length &&
      !canUseCanvasAttachments(effectiveAttachedFiles)
    ) {
      showToast("附件不符合画布要求，请移除不支持的附件或切换到 HTML")
      return
    }
    if (localDraft && draft.outputMode === "vector" && designVectorConstraint(draft)) {
      showToast(designVectorConstraint(draft)!)
      return
    }
    if (localDraft?.groupId && !directory.groups.some((item) => item.id === localDraft.groupId)) {
      showToast("原分组已删除，请重新选择归属")
      return
    }
    if (localDraft && draft.selectedDesignSystemId && !selectedDesignSystem) {
      showToast("请等待设计系统加载完成或重新选择")
      return
    }
    const release = localDraft ? beginDesignCreation() : undefined
    if (localDraft && !release) return
    let created: DesignSessionSnapshot | undefined
    pendingSendRef.current = submission
    try {
      if (!(await flushRunEditors(isCurrent))) return
      if (localDraft) {
        created = await ensureDraftSession(selectedDesignSystem)
        if (!isCurrent()) return
        // Main requires the renderer subscription for context sync and the first run.
        const opened = await getDesignSessionClient().open(created.id)
        if (!isCurrent()) return
        if (localDraft.draftId) {
          const transferred = await window.api.design.transferDraftAttachments(localDraft.draftId, opened.id)
          if (!transferred.success) throw new Error(transferred.error || "迁移设计附件失败")
          if (!isCurrent()) return
          if (effectiveAttachedFiles?.some((file) => file.attachmentScope === "design-draft")) {
            ComposerFileJobs.rekey(`design-draft:${localDraft.draftId}`, `design:${opened.id}`, {
              kind: "design", designSessionId: opened.id, workspacePath: opened.workspacePath
            })
            effectiveAttachedFiles = effectiveAttachedFiles.map((file) =>
              file.attachmentScope === "design-draft" ? { ...file, attachmentScope: "design" as const } : file
            )
            updateTs(activeTabId, { attachedFiles: effectiveAttachedFiles })
            composerRevision = composerRevisionRef.current
          }
        }
        origin.sessionId = submission.sessionId = opened.id
        origin.workspaceRevision = opened.workspaceRevision
      }
      const syncedContext = await syncContextFilesToWorkspace(
        { codeContext, attachedFiles: effectiveAttachedFiles },
        origin.sessionId,
        isCurrent
      )
      if (!isCurrent()) return

      const messageAttachments: MessageAttachment[] = [
        ...(codeContext ?? []).map(
          (file): MessageAttachment => ({
            filename: file.filename,
            kind: "code",
            meta: `${file.content.split("\n").length.toLocaleString()} 行`
          })
        ),
        ...(effectiveAttachedFiles ?? []).map(
          (file): MessageAttachment => {
            const imageCount = file.image ? 1 : file.embeddedImages?.length ?? 0
            const pureImage = Boolean(file.image && !file.content.trim() && !file.embeddedImages?.length)
            return {
              filename: file.filename,
              kind: file.sourceUrl ? "link" : pureImage ? "image" : "doc",
              meta: file.sourceUrl
                ? "页面参考"
                : `${file.content.length.toLocaleString()} 字符${imageCount ? ` · ${imageCount} 张图片` : ""}`
            }
          }
        )
      ]
      const stateBeforeSend = tabStatesRef.current[activeTabId]
      const hasExistingDesign = hasExistingDesignArtifact(stateBeforeSend)
      const hasDesignProgress = hasExistingDesign || Boolean(stateBeforeSend?.retryPrompt)
      const firstTurn = stateBeforeSend && needsDesignBrief(stateBeforeSend)
      const templateForBrief = firstTurn && selectedSkill?.source === "template"
      const useSkillContext = selectedSkill && !templateForBrief
      // Build context suffixes — included in generation prompt but not displayed in chat
      const designOutputConstraint =
        `IMPORTANT: The host execution plan controls the artifact boundary. For an explicit single-file run, output one complete standalone ` +
        `<!DOCTYPE html> … </html> file. Do NOT generate A/B variations, do NOT create elements with id="variation-a" or id="variation-b", ` +
        `and do NOT present alternative versions. For auto or group-package runs, follow the host-provided page, route, asset and role contract instead of collapsing the result into one page. ` +
        `For new pages include declarative v2 Tweaks JSON (defaults, schema, bindings) as required by the system prompt; the host supplies its panel and runtime. Preserve the existing protocol when iterating legacy pages. ` +
        `Apply the selected skill's design tokens and patterns. 始终使用中文回答。`
      const skillContext = templateForBrief
        ? `\n\n[所选页面模板] ${selectedSkill.name}`
        : useSkillContext
          ? `\n\n---\n${designOutputConstraint}`
          : ""
      const inlineCodeSuffix =
        codeContext && codeContext.length > 0
          ? "\n\n---\n[Code context — " +
            codeContext.length +
            " file(s)]\n" +
            codeContext
              .map((f) => {
                const ext = f.filename.split(".").pop() ?? ""
                return (
                  "```" + ext + "\n// " + f.filename + "\n" + f.content.slice(0, 2000) + "\n```"
                )
              })
              .join("\n\n")
          : ""
      const workspaceFilesSuffix = (() => {
        const lines: string[] = []
        for (const file of effectiveAttachedFiles ?? []) {
          if (file.sourceUrl) {
            lines.push(
              `参考页面：${file.sourceUrl}\n原始页面快照（含相邻资源）：${file.filePath}\n请结合用户需求使用此页面作为参考，页面资源相对于原始快照所在目录解析。`
            )
          }
        }
        if (syncedContext.attachmentsDir) {
          lines.push(`[Workspace attachment directory]\n${syncedContext.attachmentsDir}`)
          if (syncedContext.attachmentFiles && syncedContext.attachmentFiles.length > 0) {
            lines.push(
              ...syncedContext.attachmentFiles.map(
                (file) => `- ${file.filename}: ${file.targetPath}`
              )
            )
          }
        }
        if (syncedContext.codeDir) {
          lines.push(`[Workspace code-context directory]\n${syncedContext.codeDir}`)
          if (syncedContext.codeFiles && syncedContext.codeFiles.length > 0) {
            lines.push(
              ...syncedContext.codeFiles.map((file) => `- ${file.filename}: ${file.targetPath}`)
            )
          }
        }
        if (lines.length === 0) return ""
        return (
          "\n\n---\n[Workspace-synced context files]\n" +
          "These files were copied into the current design workspace before this request. " +
          "If you need to inspect or search the uploaded files, use these workspace paths instead of assuming the originals are present.\n" +
          lines.join("\n")
        )
      })()
      const workspaceFileSummarySuffix = useSkillContext
        ? (() => {
            const lines: string[] = []
            if (codeContext && codeContext.length > 0) {
              lines.push(`[Code context summary — ${codeContext.length} file(s)]`)
              lines.push(
                ...codeContext.map((file) => `- ${getPathName(file.filename) || file.filename}`)
              )
            }
            if (effectiveAttachedFiles && effectiveAttachedFiles.length > 0) {
              lines.push(`[Attached file summary — ${effectiveAttachedFiles.length} file(s)]`)
              lines.push(
                ...effectiveAttachedFiles.map(
                  (file) =>
                    `- ${file.filename}${file.truncated ? " (truncated preview available in UI)" : ""}`
                )
              )
            }
            if (lines.length === 0) return ""
            return (
              "\n\n---\n[Context file summary]\n" +
              "These files are available in the synced workspace paths above. Prefer reading/searching those files from the workspace instead of relying on inline prompt copies.\n" +
              lines.join("\n")
            )
          })()
        : ""
      const attachmentContext = buildDesignAttachmentContext(effectiveAttachedFiles ?? [], syncedContext)
      const inlineFilesSuffix = attachmentContext.inline ? `\n\n---\n${attachmentContext.inline}` : ""
      const creationContext = !hasDesignProgress
        ? buildDesignCreationContext(stateBeforeSend?.creationSelection)
        : ""
      const contextSuffix =
        creationContext +
        skillContext +
        workspaceFilesSuffix +
        workspaceFileSummarySuffix +
        (useSkillContext ? "" : inlineCodeSuffix) +
        inlineFilesSuffix
      const runOrigin: DesignRunOrigin = {
        ...origin,
        isCurrent,
        composerRequest: {
          requestId: submission.requestId,
          submittedUserMessage: {
            role: "user",
            content: prompt,
            skillName: selectedSkill?.name,
            attachments: messageAttachments.length > 0 ? messageAttachments : undefined,
            imageAttachmentIds: designAttachmentImageIds(effectiveVisualAttachments),
            imageUrl: undefined
          }
        }
      }
      const rollbackSnapshot = hasExistingDesign
        ? makeIterationRollbackSnapshot(
            stateBeforeSend,
            getDesignSessionClient().get(origin.sessionId)?.state
          )
        : undefined

      if (shouldUseReadOnlyAnswer(prompt, stateBeforeSend)) {
        await startManagedRun(
          {
            kind: "answer",
            intent: "read_only",
            prompt,
            cleanUserMsg: prompt,
            modelId: selectedModelId,
            attachmentImageIds: designAttachmentImageIds(effectiveVisualAttachments),
            attachments: effectiveAttachedFiles ?? undefined,
            imageData: effectiveAttachedImage?.base64,
            mimeType: effectiveAttachedImage?.mimeType,
            imageDataList: effectiveAttachedImage
              ? [{ base64: effectiveAttachedImage.base64, mimeType: effectiveAttachedImage.mimeType }]
              : undefined,
            pageAssetIds: pageAssets.map((asset) => asset.assetId),
            pageAssetNotes: Object.fromEntries(pageAssets.map((asset) => [asset.assetId, { role: asset.role, note: asset.note }])),
            canvasImages: stateBeforeSend?.attachedCanvasImages,
            readOnlyAnnotations: {
              comments: stateBeforeSend?.comments,
              drawStrokes: stateBeforeSend?.drawStrokes,
              drawNotes: stateBeforeSend?.drawNotes,
              drawElementHints: stateBeforeSend?.drawElementHints
            }
          },
          runOrigin
        )
      } else if (firstTurn) {
        const kind = firstDesignRunKind(stateBeforeSend.outputMode ?? "html", prompt, {
          image: Boolean(effectiveAttachedImage || effectiveVisualAttachments.length),
          skill: selectedSkill,
          hasExistingDesign: hasExistingDesign,
          briefPending: stateBeforeSend?.brief?.status === "pending"
        })
        await startManagedRun(
          {
            kind,
            firstTurn: true,
            prompt: prompt + contextSuffix,
            cleanUserMsg: prompt,
            modelId: selectedModelId,
            multiPageMode: stateBeforeSend?.multiPageMode,
            canvasPlanningProfile:
              stateBeforeSend?.canvasPlanningProfile ??
              (requirementEntry ? "requirement-prototype" : undefined),
            skill: selectedSkill,
            imageData: effectiveAttachedImage?.base64,
            mimeType: effectiveAttachedImage?.mimeType,
            attachmentImageIds: designAttachmentImageIds(effectiveVisualAttachments),
            omitVisualAttachments
          },
          runOrigin
        )
      } else if (effectiveAttachedImage) {
        if (selectedSkill || hasExistingDesign) {
          await startGeneration(
            prompt + contextSuffix,
            activeTabId,
            hasExistingDesign,
            selectedModelId,
            prompt,
            effectiveAttachedImage,
            selectedSkill,
            stateBeforeSend?.artifactPath ?? null,
            false,
            rollbackSnapshot,
            pinnedComments.map((comment) => ({ ...comment.anchor, instruction: comment.text })),
            runOrigin,
            pageAssets,
            designAttachmentImageIds(effectiveVisualAttachments)
          )
        } else {
          await startManagedRun(
            {
              kind: "image",
              prompt: prompt + contextSuffix,
              modelId: selectedModelId,
              imageData: effectiveAttachedImage.base64,
              mimeType: effectiveAttachedImage.mimeType,
              cleanUserMsg: prompt,
              attachmentImageIds: designAttachmentImageIds(effectiveVisualAttachments)
            },
            runOrigin
          )
        }
      } else if (!hasExistingDesign) {
        await startGeneration(
          prompt + contextSuffix,
          activeTabId,
          false,
          selectedModelId,
          prompt,
          undefined,
          selectedSkill,
          undefined,
          false,
          undefined,
          undefined,
          runOrigin,
          pageAssets,
          designAttachmentImageIds(effectiveVisualAttachments)
        )
      } else {
        const activeVarId = stateBeforeSend?.activeVariationId
        const variantNote = activeVarId
          ? `\n[Iterating on Variation ${activeVarId.toUpperCase()} specifically.]`
          : ""
        const pinPrompt =
          pinnedComments.length && stateBeforeSend
            ? `\n\n${buildCommentPrompt(pinnedComments, stateBeforeSend).prompt}`
            : ""
        const iterationPrompt = `User follow-up instruction: ${prompt}${variantNote}${pinPrompt}\n\n始终使用中文回答。`
        await startGeneration(
          iterationPrompt + contextSuffix,
          activeTabId,
          true,
          selectedModelId,
          prompt,
          undefined,
          selectedSkill,
          stateBeforeSend?.artifactPath ?? null,
          false,
          rollbackSnapshot,
          pinnedComments.map((comment) => ({ ...comment.anchor, instruction: comment.text })),
          runOrigin,
          pageAssets,
          designAttachmentImageIds(effectiveVisualAttachments)
        )
      }
    } catch (error) {
      if (created) reportDesignError(error)
      else if (isCurrent())
        showToast(error instanceof Error ? error.message : "同步上下文文件到工作目录失败")
    } finally {
      if (pendingSendRef.current === submission) pendingSendRef.current = null
      release?.()
      if (created && localDraft && origin.isCurrent()) {
        try {
          showDesignSession(created.id, "ai")
          finishDesignDraft(localDraft)
        } catch (error) {
          reportDesignError(error)
        }
      }
    }
  }, [
    target,
    directory.groups,
    ensureDraftSession,
    selectedDesignSystem,
    browserImport,
    activeTabId,
    availableModels,
    captureRunOrigin,
    flushRunEditors,
    startGeneration,
    startManagedRun,
    workspacePath,
    showToast,
    syncContextFilesToWorkspace,
    buildCommentPrompt,
    designFileJobs.controller,
    handleDesignGoalCommand
  ])

  // ── Continue (submit answers) ─────────────────────────────

  const handleContinue = useCallback(
    async (skip = false) => {
      const origin = captureRunOrigin()
      if (
        !origin ||
        (briefConfirmation.current?.sending &&
          briefConfirmation.current.sessionId === origin.sessionId)
      )
        return
      const state = tabStatesRef.current[SINGLE_DESIGN_TAB_ID]
      if (!state) return
      const briefId = state.brief?.id
      const revision = state.brief?.revision
      const previous = briefConfirmation.current
      const requestId =
        previous?.sessionId === origin.sessionId &&
        previous.briefId === briefId &&
        previous.revision === revision &&
        previous.skip === skip
          ? previous.requestId
          : uuid()
      const attempt = {
        sessionId: origin.sessionId,
        briefId,
        revision,
        skip,
        requestId,
        sending: true
      }
      briefConfirmation.current = attempt
      setConfirmingBrief(origin.sessionId)
      try {
        await getDesignSessionClient().confirmBrief({
          sessionId: origin.sessionId,
          requestId,
          skip,
          expectedBriefId: briefId,
          expectedBriefRevision: revision,
          expectedCanvasRevision: state.brief?.canvasRevision
        })
      } catch (error) {
        if (origin.isCurrent()) showToast(error instanceof Error ? error.message : String(error))
      } finally {
        if (briefConfirmation.current === attempt) {
          attempt.sending = false
          setConfirmingBrief(null)
        }
      }
    },
    [captureRunOrigin, showToast]
  )

  const handleCancel = useCallback(() => {
    const id = currentSessionIdRef.current
    if (id)
      void getDesignSessionClient()
        .stop(id)
        .catch((error) => showToast(`停止失败：${String(error)}`))
  }, [showToast])

  const approvalPresentation = useDesignApprovalPresentation({
    sessionId: currentSessionId,
    runId: currentSessionId ? getDesignSessionClient().get(currentSessionId)?.activeRunId : null,
    approval: ts.pendingApproval,
    autoApprove: yolo.yoloModeLoaded && yolo.yoloMode,
    report: showToast
  })

  // ── Slash-command skill picker ────────────────────────────
  // Triggered when the input value is just "/" optionally followed by a filter word
  const slashMatch = inputValue.match(/^\/(\S*)$/)
  const slashMode = getDesignSlashMode(inputValue, isVectorCanvas, ts.outputMode)
  const isVectorSlashMode = slashMode === "vector"
  const isSlashMode = slashMode === "html"
  const slashQuery = (slashMatch?.[1] ?? "").toLowerCase()
  const filteredSkills = isSlashMode
    ? allSkills.filter(
        (s) =>
          (s.source !== "template" ||
            isTemplateVisible(s, designSystemKey(selectedDesignSystem))) &&
          (!slashQuery ||
            s.name.toLowerCase().includes(slashQuery) ||
            (s.scenario ?? "").toLowerCase().includes(slashQuery) ||
            (s.mode ?? "").toLowerCase().includes(slashQuery))
      )
    : []
  const filteredSkillGroups = groupByLabel(filteredSkills, (skill) =>
    skill.source === "template" ? getTemplateModeLabel(skill.mode) : "技能"
  )
  const orderedFilteredSkills = filteredSkillGroups.flatMap((group) => group.items)

  useEffect(() => {
    if (isSlashMode) setActiveSkillIndex(0)
  }, [isSlashMode, slashQuery])

  useEffect(() => {
    if (!isSlashMode) return
    void loadAvailableSkills()
  }, [isSlashMode, loadAvailableSkills])

  useEffect(() => {
    if (!isSlashMode || orderedFilteredSkills.length === 0) {
      setActiveSkillIndex(0)
      return
    }
    setActiveSkillIndex((index) => Math.min(index, orderedFilteredSkills.length - 1))
  }, [isSlashMode, orderedFilteredSkills.length])

  useEffect(() => {
    if (!isSlashMode) return
    skillOptionRefs.current[activeSkillIndex]?.scrollIntoView({ block: "nearest" })
  }, [activeSkillIndex, orderedFilteredSkills.length, isSlashMode])

  const handleSkillSelect = useCallback(
    async (skill: SkillInfo) => {
      setInputValue("") // clear "/" from input
      // Optimistically set skill without content first
      updateTs(activeTabId, { selectedSkill: { ...skill } })
      // Try to load the SKILL.md content
      try {
        const result = await window.api.skills.read(skill.path)
        if (result.success && result.content) {
          updateTs(activeTabId, (prev) => ({
            selectedSkill:
              prev.selectedSkill?.name === skill.name && prev.selectedSkill?.path === skill.path
                ? { ...prev.selectedSkill, content: result.content }
                : prev.selectedSkill
          }))
        } else if (!result.success) {
          showToast(result.error ?? "技能内容读取失败")
        }
      } catch (error) {
        showToast(error instanceof Error ? `技能内容读取失败：${error.message}` : "技能内容读取失败")
      }
    },
    [activeTabId, showToast, updateTs, setInputValue]
  )

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (isVectorSlashMode) {
      if (e.key === "Escape") {
        e.preventDefault()
        setInputValue("")
      }
      return
    }
    if (isSlashMode) {
      if (e.key === "Escape") {
        e.preventDefault()
        setInputValue("")
        return
      }
      if (e.key === "ArrowDown" && orderedFilteredSkills.length > 0) {
        e.preventDefault()
        setActiveSkillIndex((index) => (index + 1) % orderedFilteredSkills.length)
        return
      }
      if (e.key === "ArrowUp" && orderedFilteredSkills.length > 0) {
        e.preventDefault()
        setActiveSkillIndex((index) => (index - 1 + orderedFilteredSkills.length) % orderedFilteredSkills.length)
        return
      }
      if (e.key === "Enter" && orderedFilteredSkills.length > 0) {
        e.preventDefault()
        handleSkillSelect(orderedFilteredSkills[activeSkillIndex] ?? orderedFilteredSkills[0])
        return
      }
      return // let other keys type the filter query
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  const setAnswer = useCallback(
    (questionId: string, value: AnswerValue) => {
      const id = currentSessionIdRef.current
      if (!id) return
      const state = tabStatesRef.current[activeTabId]
      const next = {
        ...tabStatesRef.current,
        [activeTabId]: { ...state, answers: { ...state.answers, [questionId]: value } }
      }
      tabStatesRef.current = next
      setTabStates(next)
      void getDesignSessionClient()
        .saveBriefAnswer({ sessionId: id, briefId: state.brief?.id, questionId, value })
        .catch((error) => {
          if (currentSessionIdRef.current === id) showToast(String(error))
        })
    },
    [activeTabId, showToast]
  )

  const submitDesignUserInput = useCallback(
    async (response: import("../../../../main/types").UserInputResponse) => {
      const current = tabStatesRef.current[activeTabId]
      const request = current?.pendingUserInputs?.find((item) => item.requestId === response.requestId) ?? current?.pendingUserInput
      if (!request || request.requestId !== response.requestId) {
        setDesignInputSubmitError("当前输入请求已变更，请重新选择后提交")
        return
      }
      setSubmittingDesignInput(true)
      setDesignInputSubmitError(null)
      try {
        const rebind = pendingDesignRebindRef.current.get(request.requestId)
        if (rebind) await rebind
        let binding = pendingDesignBindingRef.current[request.requestId] ?? request.designBinding
        if (request.designBinding) {
          const rebound = await window.api.userInput.rebindDesignRequest(
            request.requestId,
            request.designBinding.sessionId,
            request.designBinding.runId
          )
          if (rebound?.designBinding) {
            binding = rebound.designBinding
            pendingDesignBindingRef.current[request.requestId] = rebound.designBinding
          }
        }
        const latest = tabStatesRef.current[activeTabId]?.pendingUserInputs?.find((item) => item.requestId === response.requestId) ?? tabStatesRef.current[activeTabId]?.pendingUserInput
        if (!latest || latest.requestId !== response.requestId)
          throw new Error("当前输入请求已变更，请重新选择后提交")
        if (!binding || binding.windowId <= 0)
          throw new Error("输入请求绑定无效，请重新打开设计页后重试")
        let result = await window.api.userInput.submitResponse({
          ...response,
          designBinding: binding
        })
        if (!result.accepted && result.code === "invalid_binding" && request.designBinding) {
          const rebound = await window.api.userInput.rebindDesignRequest(
            request.requestId,
            request.designBinding.sessionId,
            request.designBinding.runId
          )
          if (rebound?.designBinding) {
            binding = rebound.designBinding
            pendingDesignBindingRef.current[request.requestId] = rebound.designBinding
            result = await window.api.userInput.submitResponse({
              ...response,
              designBinding: binding
            })
          }
        }
        if (!result.accepted) {
          const messages: Record<string, string> = {
            expired: "输入请求已过期，请重新等待技能提问",
            invalid_binding: "输入请求绑定已失效，请重新打开设计页后重试",
            incomplete_answers: "请完成所有问题后再提交",
            invalid_answers: "输入内容无效，请重新选择回答"
          }
          throw new Error(messages[result.code ?? ""] ?? "输入请求提交失败，请重试")
        }
        delete pendingDesignBindingRef.current[request.requestId]
      } catch (error) {
        setDesignInputSubmitError(error instanceof Error ? error.message : String(error))
      } finally {
        setSubmittingDesignInput(false)
      }
    },
    [activeTabId]
  )

  const ownsDesignConversationEscape = useCallback((event: KeyboardEvent): boolean => {
    const container = designConversationRef.current
    const target = event.target
    if (!container || !(target instanceof Node) || !container.contains(target)) return false
    return !Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'))
      .some((dialog) => dialog.dataset.userInputDialog !== "true")
  }, [])

  const changeOutputMode = (mode: DesignOutputMode) => {
    if (draft) {
      void updateTs(activeTabId, { outputMode: mode })
      return
    }
    if (!currentSessionId) return
    void getDesignSessionClient()
      .setOutputMode(currentSessionId, mode)
      .catch((error) => showToast(error instanceof Error ? error.message : String(error)))
  }

  const isGenerating = ts.generationState === "generating"
  const requirementHtml =
    requirementEntry && currentSessionId && !isVectorCanvas
      ? getCurrentDesignHtml(getDesignSessionClient().get(currentSessionId)?.state ?? ts)
      : ""
  const isAsking = ts.generationState === "asking"
  const isConfirmingBrief = confirmingBrief === currentSessionId && currentSessionId !== null
  const isBlocked =
    isGenerating || Boolean(ts.pendingUserInputs?.length || ts.pendingUserInput) || questionsInConversation || Boolean(gateCheckpoint) || isConfirmingBrief || (isDraft && creating)
  const firstTurn = needsDesignBrief(ts)
  const outputModeDisabled =
    !firstTurn ||
    isConfirmingBrief ||
    sessionOpening ||
    isGenerating ||
    Boolean(ts.html.trim()) ||
    Boolean(ts.draftPreview) ||
    ts.brief?.status === "confirmed"
  const unsuccessfulBrief =
    ts.brief?.status === "pending" &&
    ["error", "cancelled", "interrupted"].includes(ts.generationState)
  const vectorConstraint = designVectorConstraint(ts)
  const canSend = Boolean(designComposerPrompt(ts, inputValue)) && !attachmentLoading &&
    !designFileJobs.hasUnresolved() && !creating && !(ts.pendingUserInputs?.length || ts.pendingUserInput)
  const showPageTemplate =
    !isVectorCanvas &&
    ts.outputMode !== "vector" &&
    !hasExistingDesignArtifact(ts) &&
    !ts.draftPreview
  const pageTemplate = ts.creationSelection?.template
  const hasPageTemplate =
    pageTemplate?.mode !== "none" && Boolean(pageTemplate?.html || pageTemplate?.package)
  const actionBusy =
    isBlocked ||
    creating ||
    !!figJob ||
    pixsoProgress !== null ||
    attachmentLoading ||
    Boolean(importingSource) ||
    workspaceLoading ||
    sessionOpening ||
    browserImport.busy ||
    Boolean(conversionProgress)
  const canvasCreateDisabled = Boolean(
    canvasBusy ||
      creating ||
      attachmentLoading ||
      pendingSendRef.current ||
      browserImport.active() ||
      browserImport.busy ||
      canvasCreation.current ||
      figJobRef.current ||
      pixsoImportRef.current ||
      localImportRef.current ||
      conversionRef.current ||
      workspaceLoading ||
      sessionOpening ||
      directory.selection
  )
  useEffect(() => {
    const registration = registerCanvasCreate({
      create: (scope) => canvasCreateRef.current(scope),
      busy: canvasBusy,
      disabled: canvasCreateDisabled
    })
    canvasCreateRegistration.current = registration
    return () => {
      registration.unregister()
      if (canvasCreateRegistration.current === registration) canvasCreateRegistration.current = null
    }
  }, [registerCanvasCreate])
  useEffect(() => {
    canvasCreateRegistration.current?.update({ busy: canvasBusy, disabled: canvasCreateDisabled })
  }, [canvasBusy, canvasCreateDisabled])
  const canEditDesignSystem = isVectorCanvas || canChangeDesignSystem(ts)
  const openSessionDesignSystem = () => {
    if (canEditDesignSystem && actionBusy) return
    setSystemLibrary({
      mode: canEditDesignSystem ? "select" : selectedDesignSystem ? "inspect" : "manage",
      id: ts.selectedDesignSystemId,
      sessionId: currentSessionId ?? undefined
    })
  }
  const composerId = currentSessionId ?? draft?.draftId ?? null
  const templatePickerOpen = Boolean(
    composerId && templatePickerSessionId === composerId && showPageTemplate && !actionBusy
  )

  useEffect(() => {
    if (!showPageTemplate || actionBusy || templatePickerSessionId !== composerId) {
      setTemplatePickerSessionId(null)
    }
  }, [showPageTemplate, actionBusy, templatePickerSessionId, composerId])

  const applyPageTemplate = (
    template: DesignPageTemplate,
    expectedSessionId: string | null
  ): void => {
    const state = tabStatesRef.current[activeTabId]
    if (
      !expectedSessionId ||
      composerId !== expectedSessionId ||
      actionBusy ||
      !canChangePageTemplate(state)
    )
      return
    updateTs(activeTabId, (previous) => ({
      creationSelection: {
        ...(previous.creationSelection ?? {
          method: "prompt",
          workspacePath,
          requirement: {
            mode: "none",
            namespaceId: null,
            pathName: null,
            requirement: null,
            implementationDetails: [],
            path: null
          },
          designSystemId: previous.selectedDesignSystemId ?? null
        }),
        template
      },
      // A failed first run may contain the previous template in its composed retry prompt.
      retryPrompt: null,
      retryIsIteration: false,
      retryCleanMsg: null,
      retrySkill: null
    }))
    setTemplatePickerSessionId(null)
  }

  const downloadCurrentDesignHtml = useCallback(
    (html: string, metadata?: DesignArtifactMetadata | null, fileName?: string) => {
      downloadHtml(html, metadata, fileName)
      setExportChoice(null)
    },
    []
  )

  const downloadCurrentDesignPackage = useCallback(
    async (artifactPath: string, fileName: string) => {
      if (exportingPackage) return
      setExportingPackage(true)
      try {
        const result = await window.api.design.exportArtifactPackage(
          artifactPath,
          workspacePath ?? undefined,
          {
            sessionId: currentSessionIdRef.current ?? undefined,
            suggestedName: fileName,
            saveDialog: true
          }
        )
        if (result.canceled) return
        if (!result.success) {
          showToast(result.error || "导出项目包失败")
          return
        }
        if (result.savedPath) {
          setExportChoice(null)
          showToast(`项目包已导出：${result.fileName ?? ""}`)
          return
        }
        if (!result.buffer) {
          showToast("导出项目包失败")
          return
        }
        downloadBlob(result.buffer, getExportFileName(fileName, "zip"), "application/zip")
        setExportChoice(null)
        showToast("项目包已导出")
      } catch (err) {
        showToast(err instanceof Error ? err.message : "导出项目包失败")
      } finally {
        setExportingPackage(false)
      }
    },
    [exportingPackage, showToast, workspacePath]
  )

  const handleExportDesign = useCallback(
    async (state: TabState) => {
      try {
        await directEditor.flush()
      } catch (error) {
        showToast(`编辑尚未保存：${String(error)}`)
        return
      }
      try {
        await tweakEditor.flush()
      } catch (error) {
        showToast(`微调尚未保存：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      const id = currentSessionIdRef.current
      const saved = id ? getDesignSessionClient().get(id)?.state : undefined
      const html = getCurrentDesignHtml({
        ...state,
        html: saved?.html ?? state.html,
        variations: saved?.html ? parseVariations(saved.html) : state.variations,
        tweaks: saved?.tweaks ?? state.tweaks
      })
      if (!html.trim()) return
      const defaultName =
        state.artifactMetadata?.title?.trim() || state.sourceInfo?.label?.trim() || "design"

      if (!state.artifactPath) {
        setExportChoice({
          html,
          artifactPath: null,
          relatedFileCount: 0,
          includesMetadata: Boolean(state.artifactMetadata),
          defaultName
        })
        return
      }

      try {
        const info = await window.api.design.getArtifactPackageInfo(
          state.artifactPath,
          workspacePath ?? undefined,
          id ?? undefined
        )
        setExportChoice({
          html,
          artifactPath: info.success ? (info.filePath ?? state.artifactPath) : state.artifactPath,
          relatedFileCount: info.success ? (info.relatedFileCount ?? 0) : 0,
          includesMetadata: Boolean(state.artifactMetadata),
          defaultName
        })
      } catch {
        setExportChoice({
          html,
          artifactPath: state.artifactPath,
          relatedFileCount: 0,
          includesMetadata: Boolean(state.artifactMetadata),
          defaultName
        })
      }
    },
    [workspacePath, tweakEditor.flush, showToast, directEditor.flush]
  )

  // ── Render ─────────────────────────────────────────────────

  if (sessionLoadError || sessionOpening)
    return (
      <div style={{ padding: 32, color: "var(--muted-foreground)" }}>
        {sessionLoadError ? `设计记录加载失败：${sessionLoadError}` : "正在恢复设计记录…"}
        {sessionLoadError && entryIntent === "draw" && <p>画布已创建，可从左侧设计列表打开</p>}
        {sessionLoadError && (
          <div className="mt-3 flex gap-4">
            <button className="text-primary" onClick={() => setOpenAttempt((value) => value + 1)}>
              重试打开
            </button>
            <button onClick={() => void newDesignDraft()}>新建设计</button>
          </div>
        )}
      </div>
    )

  const systemLibraryDialog = systemLibrary && (
    <DesignSystemLibraryDialog
      systems={designSystems}
      mode={systemLibrary.mode}
      initialId={systemLibrary.id}
      modelId={systemLibrary.sessionId ? ts.selectedModelId : undefined}
      onChanged={async () => {
        await loadDesignSystems()
        setCatalogRevision((prev) => prev + 1)
      }}
      onBrowseMarket={() => {
        setSystemLibrary(null)
        setMarketOverlay({ open: true, initialSystemId: null })
      }}
      onManage={() => {
        setSystemLibrary({ mode: "manage", id: systemLibrary.id })
      }}
      onSelect={(system) => {
        if (systemLibrary.mode !== "select") return
        if (system)
          setDesignSystems((previous) =>
            previous.some((item) => item.id === system.id) ? previous : [...previous, system]
          )
        const state = tabStatesRef.current[activeTabId]
        const systemId = system?.id ?? null
        if (
          currentSessionIdRef.current !== (systemLibrary.sessionId ?? null) ||
          (!state.canvas && !canChangeDesignSystem(state)) ||
          actionBusy ||
          state.selectedDesignSystemId === systemId
        )
          return
        if (state.canvas && systemLibrary.sessionId) {
          void getDesignSessionClient()
            .patch(systemLibrary.sessionId, { selectedDesignSystemId: systemId })
            .catch((error) => {
              const message = (error instanceof Error ? error.message : String(error)).replace(
                /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
                ""
              )
              showToast(message)
            })
          return
        }
        updateTs(
          activeTabId,
          {
            selectedDesignSystemId: systemId,
            creationSelection: state.creationSelection
              ? {
                  ...state.creationSelection,
                  designSystemId: systemId,
                  template: { mode: "none", name: null, html: null, path: null }
                }
              : null
          },
          {
            designSystemId: systemId,
            designSystemName: system?.name ?? null,
            designSystemCategory: system?.category ?? null
          }
        )
      }}
      onClose={() => setSystemLibrary(null)}
    />
  )

  const marketOverlayDialog = (
    <DesignMarketOverlay
      open={marketOverlay.open}
      initialSystemId={marketOverlay.initialSystemId}
      selectedLocalSystemId={
        isDraft ? createDesignSystemId : currentSessionId ? ts.selectedDesignSystemId : null
      }
      onClose={() => {
        setMarketOverlay({ open: false })
        refreshMarketAssets()
      }}
      onAssetsChanged={refreshMarketAssets}
    />
  )

  const openDomImportedSession = async (
    snapshot: DesignSessionSnapshot,
    isCurrent: () => boolean
  ) => {
    getDesignSessionClient().ingest(snapshot)
    try {
      if (!isCurrent()) return
      if ((await saveWorkspace()) && isCurrent()) showDesignSession(snapshot.id, "import")
      else if (isCurrent()) showToast("画布已创建，可从左侧设计列表打开")
    } catch (error) {
      if (isCurrent())
        showToast(formatBrowserPageConfirmationError(error, "画布已创建，可从左侧设计列表打开"))
    }
  }

  const openPixsoImport = (source: "draft" | "session" | "insert") => {
    if (
      localImportRef.current ||
      conversionRef.current ||
      pixsoImportRef.current ||
      canvasCreation.current ||
      figJobRef.current ||
      figStage ||
      browserImport.busy ||
      importingSource
    )
      return
    const client = getDesignSessionClient()
    const sessionId = currentSessionIdRef.current
    const attachment =
      source === "insert" && sessionId ? client.getCanvasAttachment(sessionId) : undefined
    if (source === "insert" && !attachment) {
      showToast("当前画布视图不可用")
      return
    }
    pixsoImportRef.current = {
      id: crypto.randomUUID(),
      source,
      attachment: attachment ?? undefined,
      epoch: sessionEpochRef.current,
      startingWorkspace: workspacePath,
      reading: false,
      committing: false,
      designSystemId:
        source === "draft" ? createDesignSystemId : (ts.selectedDesignSystemId ?? null)
    }
    setPixsoProgress("")
  }

  const handlePixsoFiles = async (files: FileList) => {
    const operation = pixsoImportRef.current
    if (!operation || operation.reading || pixsoStage || !files.length) return
    if (files.length !== 1) {
      setPixsoError("一次只能导入一个 Pixso 文件")
      return
    }
    const file = files[0]
    if (!/\.(zip|json)$/i.test(file.name)) {
      setPixsoError("请选择 Pixso 导出的 .zip 或 .json 文件")
      return
    }
    const limit = /\.zip$/i.test(file.name) ? PIXSO_LIMITS.zip : PIXSO_LIMITS.json
    if (!file.size || file.size > limit) {
      setPixsoError(`请选择非空且不超过 ${limit / (1024 * 1024)} MiB 的 Pixso 文件`)
      return
    }

    const client = getDesignSessionClient()
    const api = window.api.design.canvas
    const sessionId = currentSessionIdRef.current
    const { source, attachment } = operation
    const isCurrent = () =>
      pixsoImportRef.current === operation && sessionEpochRef.current === operation.epoch
    operation.reading = true
    setPixsoError("")
    setPixsoProgress("正在读取 Pixso 设计文件…")
    const off = api.onJobProgress((event) => {
      if (event.jobId === operation.id && isCurrent() && event.phase === "decoding")
        setPixsoProgress("正在读取 Pixso 图层…")
    })
    try {
      const workspace =
        source !== "draft" && sessionId ? client.get(sessionId)?.workspacePath : undefined
      if (source !== "draft" && !workspace) throw new Error("请先选择设计工作目录")
      if (!isCurrent()) return
      operation.workspace = workspace ?? undefined
      const input = { name: file.name, bytes: await file.arrayBuffer() }
      if (!isCurrent()) return
      const stage = await api.stagePixsoImport(
        attachment
          ? { ...attachment, requestId: operation.id, mode: "insert", file: input }
          : {
              requestId: operation.id,
              mode: "new",
              workspaceParentPath: source === "draft" ? workspaceParentPath : undefined,
              file: input
            }
      )
      if (!isCurrent()) return
      setPixsoStage(stage)
    } catch (error) {
      if (isCurrent()) setPixsoError(formatBrowserPageConfirmationError(error, "导入 Pixso 失败"))
    } finally {
      off()
      if (isCurrent()) {
        operation.reading = false
        setPixsoProgress("")
      }
    }
  }

  const confirmPixsoImport = async ({ title, sourcePageId }: CanvasImportChoice) => {
    const operation = pixsoImportRef.current
    if (!operation || operation.committing || pixsoStage?.jobId !== operation.id) return
    const isCurrent = () =>
      pixsoImportRef.current === operation && sessionEpochRef.current === operation.epoch
    const release = beginDesignCreation()
    if (!release) return
    operation.committing = true
    setPixsoCommitting(true)
    setPixsoError("")
    try {
      const client = getDesignSessionClient()
      const api = window.api.design.canvas
      const { id, attachment } = operation
      if (attachment) {
        await client.flushCanvas()
        if (!isCurrent()) return
        const latest = client.getCanvasAttachment(attachment.sessionId)
        if (latest?.attachmentId !== attachment.attachmentId)
          throw new Error("画布视图已切换，请重新导入")
      }
      const result = await api.commitPixsoImport(
        attachment
          ? {
              ...attachment,
              jobId: id,
              commandId: id,
              mode: "insert",
              sourcePageId,
              baseRevision:
                operation.revision ?? client.get(attachment.sessionId)?.state.canvas?.revision ?? 0
            }
          : {
              jobId: id,
              commandId: id,
              mode: "new",
              ...creationOptions,
              designSystemId: operation.designSystemId,
              title
            }
      )
      if (!isCurrent()) {
        if (result.status === "created") client.ingest(result.session)
        return
      }
      if (result.status === "busy" || result.status === "conflict") {
        operation.revision = result.revision
        setPixsoError(
          result.status === "busy"
            ? "请先结束画布编辑，再插入 Pixso 设计。"
            : "画布已更新，请再次确认插入。"
        )
        return
      }
      cancelPixsoImport(false)
      showToast(result.status === "created" ? "已导入 Pixso 设计" : "已插入 Pixso 设计")
      if (result.status === "created")
        await openDomImportedSession(
          result.session,
          () => sessionEpochRef.current === operation.epoch
        )
    } catch (error) {
      if (isCurrent())
        setPixsoError(formatBrowserPageConfirmationError(error, "保存 Pixso 画布失败"))
    } finally {
      release()
      if (isCurrent()) {
        operation.committing = false
        setPixsoCommitting(false)
      }
    }
  }

  const pixsoImportModal = (
    <CanvasPixsoImportModal
      stage={pixsoStage}
      progress={pixsoProgress}
      error={pixsoError}
      inserting={pixsoImportRef.current?.source === "insert"}
      committing={pixsoCommitting}
      onFiles={(files) => void handlePixsoFiles(files)}
      onCancel={() => cancelPixsoImport()}
      onCommit={(choice) => void confirmPixsoImport(choice)}
    />
  )

  const openWebpageImport = (initialTarget?: BrowserImportTarget) => {
    if (
      localImportRef.current ||
      conversionRef.current ||
      pixsoImportRef.current ||
      figJobRef.current ||
      canvasCreation.current ||
      importingSource
    )
      return
    const sessionId = currentSessionIdRef.current
    const origin: DesignBrowserImportOrigin =
      isDraft || !sessionId
        ? {
            kind: "creation",
            ...creationOptions,
            designSystemId: createDesignSystemId,
            workspaceParentPath
          }
        : isVectorCanvas
          ? { kind: "canvas", sessionId }
          : {
              kind: "html",
              sessionId,
              ...creationOptions,
              designSystemId: ts.selectedDesignSystemId
            }
    return browserImport.open(
      origin,
      {
        resolveWorkspace: async () =>
          origin.kind === "creation"
            ? (workspaceParentPath ?? null)
            : (getDesignSessionClient().get(origin.sessionId)?.workspacePath ?? null),
        importHtml: handleImportUrl,
        onCreated: openDomImportedSession
      },
      initialTarget ?? (ts.outputMode === "vector" ? "canvas" : undefined)
    )
  }

  const confirmLocalImport = async ({
    target,
    entryPath,
    title,
    entryPaths,
    destination
  }: {
    target: LocalImportTarget
    entryPath: string
    title?: string
    entryPaths?: string[]
    destination?: DesignPackageBatchDestination
  }) => {
    const operation = localImportRef.current
    if (!operation?.stageId || !operation.workspace || operation.committing) return
    const { stageId, source, workspace, sessionId, designSystemId, epoch } = operation
    const isCurrent = () =>
      localImportRef.current === operation && sessionEpochRef.current === epoch
    const release = beginDesignCreation()
    if (!release) return
    operation.committing = true
    setCommittingPackageImport(true)
    setLocalImportError("")
    setLocalImportProgress("正在准备导入…")
    const client = getDesignSessionClient()
    const api = window.api.design.canvas
    try {
      if (entryPaths?.length && destination && target !== "insert") {
        if (source === "session" && !(await flushRunEditors(isCurrent))) return
        const stopProgress = window.api.design.onImportPackageProgress((progress) => {
          if (progress.stageId !== stageId || !isCurrent()) return
          setLocalImportProgress(
            `正在导入 ${Math.min(progress.completed + 1, progress.total)} / ${progress.total} 个设计 · ${progress.entryPath}`
          )
        })
        try {
          const result = await window.api.design.commitImportPackageBatch({
            stageId,
            commandId: stageId,
            target: target === "canvas" ? "canvas" : "html",
            entryPaths,
            destination,
            designSystemId,
            preferredModelId: creationOptions.preferredModelId,
            initialSettings: creationOptions.initialSettings
          })
          if (!isCurrent()) return
          if (!result.created.length) throw new Error(result.failures[0]?.reason || "批量导入失败")
          await client.refreshDirectory()
          useDesignWorkspaceController.setState((state) => ({
            expandedGroups: new Set(
              result.groupId ? [...state.expandedGroups, result.groupId] : state.expandedGroups
            ),
            searchQuery: ""
          }))
          if (result.failures.length) {
            setBatchRetryCount(result.failures.length)
            setLocalImportError(
              `已导入 ${result.created.length} 个设计。失败页面：${result.failures.map((item) => `${item.entryPath}（${item.reason}）`).join("、")}`
            )
            showToast(
              result.groupCreated
                ? `已创建分组「${result.groupTitle ?? "导入分组"}」，导入 ${result.created.length} 个设计，${result.failures.length} 个页面失败`
                : `已向「${result.groupTitle ?? "现有分组"}」导入 ${result.created.length} 个设计，${result.failures.length} 个页面失败`
            )
            return
          }
          setBatchRetryCount(0)
          const primary = result.primarySessionId ?? result.created[0]?.sessionId
          cancelLocalImport()
          if (primary) showDesignSession(primary, "import")
          const suffix = result.failures.length ? `，${result.failures.length} 个页面失败` : ""
          showToast(
            result.groupCreated
              ? `已创建分组「${result.groupTitle ?? "导入分组"}」，并导入 ${result.created.length} 个设计${suffix}`
              : `已向「${result.groupTitle ?? "现有分组"}」导入 ${result.created.length} 个设计${suffix}`
          )
          return
        } finally {
          stopProgress()
        }
      }
      if (target === "html") {
        if (source === "session" && !(await flushRunEditors(isCurrent))) return
        if (!isCurrent()) return
        const committed = await window.api.design.commitImportPackage({
          stageId,
          commandId: stageId,
          entryPath,
          sessionId: source === "session" ? sessionId : null,
          ...(source === "draft"
            ? { createNew: true as const, ...creationOptions }
            : { createNew: false as const }),
          workspacePath: workspace,
          designSystemId,
          preserveComposerDraft: source === "session",
          title
        })
        if (!committed.success || !committed.snapshot)
          throw new Error(committed.error || "导入设计项目包失败")
        client.ingest(committed.snapshot)
        if (!isCurrent()) return
        cancelLocalImport()
        applyServerImportedSnapshot(committed.snapshot)
        // The package endpoint creates its own seed. Carry the model preference into that session.
        if (
          source === "draft" &&
          creationOptions.preferredModelId &&
          !committed.snapshot.state.selectedModelId
        ) {
          void client
            .patch(committed.snapshot.id, { selectedModelId: creationOptions.preferredModelId })
            .catch(reportDesignError)
        }
        const warning = committed.missingAssets?.[0] ?? committed.outOfScopeAssets?.[0]
        showToast(warning ? `已导入页面，部分资源不可用：${warning}` : "已导入设计页面")
        return
      }
      if (operation.canvasJob && operation.canvasJob.entryPath !== entryPath) {
        await api.cancelDomImport({ jobId: operation.canvasJob.id })
        if (!isCurrent()) return
        operation.canvasJob = undefined
      }
      const job = operation.canvasJob ?? { id: crypto.randomUUID(), entryPath }
      operation.canvasJob = job
      if (!job.feedback) {
        const unsubscribe = api.onDomImportProgress(({ jobId, message }) => {
          if (jobId === job.id && isCurrent()) setLocalImportProgress(message)
        })
        job.stopProgress = unsubscribe
        try {
          const stage = await api.stageDomImport({
            requestId: job.id,
            workspacePath: workspace,
            workspaceParentPath: source === "draft" ? workspaceParentPath : undefined,
            source: { type: "staged-package", stageId, entryPath }
          })
          if (!isCurrent()) return
          if (stage.status !== "ready") throw new Error("未能准备离线页面，请重试")
          const { summary, previewKind, diagnostics } = stage
          job.feedback = { summary, previewKind, diagnostics }
        } finally {
          job.stopProgress?.()
          job.stopProgress = undefined
        }
      }
      setLocalImportProgress("正在保存画布…")
      const committed =
        target === "insert" && sessionId
          ? await insertImportedDom(job.id, sessionId, workspace, isCurrent, job)
          : await api.commitDomImport({
              mode: "new",
              jobId: job.id,
              commandId: job.id,
              ...creationOptions,
              designSystemId,
              title
            })
      if (committed.status === "created") client.ingest(committed.session)
      if (!isCurrent()) return
      if (committed.status === "busy") throw new Error("请先完成画布中的编辑，再重试插入。")
      if (committed.status === "conflict") throw new Error("画布已更新，请重试插入。")
      operation.canvasJob = undefined
      cancelLocalImport()
      const details = describeCanvasImport(job.feedback)
      showToast(
        (committed.status === "created" ? "已创建画布" : "已插入画板") +
          (details ? ` · ${details}` : "")
      )
      if (committed.status === "created")
        await openDomImportedSession(committed.session, () => sessionEpochRef.current === epoch)
    } catch (error) {
      if (!isCurrent()) return
      const message = formatBrowserPageConfirmationError(error, "导入 HTML / ZIP 失败")
      setLocalImportError(message)
      const job = operation.canvasJob
      if (job && (!job.feedback || message === "画布导入任务已过期")) {
        operation.canvasJob = undefined
        void api.cancelDomImport({ jobId: job.id }).catch(() => undefined)
      }
    } finally {
      release()
      if (isCurrent()) {
        operation.committing = false
        setCommittingPackageImport(false)
      }
    }
  }

  const importPackageModal = (
    <ImportPackageEntryModal
      open={Boolean(pendingPackageImport)}
      stage={pendingPackageImport}
      initialTarget={ts.outputMode === "vector" ? "canvas" : "html"}
      insert={localImportRef.current?.source === "insert"}
      newDraft={localImportRef.current?.source === "draft"}
      confirming={committingPackageImport}
      progress={localImportProgress}
      error={localImportError}
      currentGroupId={groupId}
      groups={directory.groups.map((group) => ({ id: group.id, title: group.title }))}
      defaultGroupTitle={
        pendingPackageImport?.label
          ? defaultImportTitle(pendingPackageImport.label, "导入分组")
          : undefined
      }
      existingSession={localImportRef.current?.source === "session"}
      batchRetryCount={batchRetryCount}
      onConfirm={(choice) => void confirmLocalImport(choice)}
      onClose={cancelLocalImport}
    />
  )

  const convertHtmlSession = async (split = false) => {
    const sessionId = currentSessionIdRef.current
    if (
      !sessionId ||
      isVectorCanvas ||
      visibleDraft ||
      isBlocked ||
      importingSource ||
      browserImport.busy ||
      localImportRef.current ||
      conversionRef.current
    )
      return
    const operation: HtmlCanvasConversion = {
      id: crypto.randomUUID(),
      epoch: sessionEpochRef.current,
      workspace: workspacePath
    }
    conversionRef.current = operation
    const isCurrent = () =>
      conversionRef.current === operation && operation.epoch === sessionEpochRef.current
    setConversionProgress("正在保存编辑…")
    const api = window.api.design.canvas
    const client = getDesignSessionClient()
    const unsubscribe = api.onDomImportProgress(({ jobId, message }) => {
      if (jobId === operation.id && isCurrent()) setConversionProgress(message)
    })
    operation.stopProgress = unsubscribe
    try {
      if (!(await flushRunEditors(isCurrent))) return
      await flushLocalUi()
      await flushArtifactEdits()
      await client.flush(sessionId)
      if (!isCurrent()) return
      const snapshot = client.get(sessionId)
      if (!snapshot?.state.html.trim()) throw new Error("当前设计没有可转换的 HTML")
      const variation = tabStatesRef.current[SINGLE_DESIGN_TAB_ID]?.activeVariationId
      const variationId = variation === "a" || variation === "b" ? variation : null
      const artifactRevision = snapshot.state.artifactRevision ?? 0
      const bridge = activeAssetPreviewRef.current
      let renderedPreview: ReturnType<typeof snapshotDesignConversionPreview> = null
      if (bridge?.variationId === variationId) {
        const response = await queryCanvasRpc<{
          snapshot: ReturnType<typeof snapshotDesignConversionPreview>
        }>("__design_query_conversion_preview", { artifactRevision })
        if (activeAssetPreviewRef.current === bridge) renderedPreview = response?.snapshot ?? null
      } else if (!bridge) {
        const doc = iframeRef.current?.contentDocument
        if (
          doc &&
          Number(doc.documentElement?.dataset.designArtifactRevision ?? artifactRevision) ===
            artifactRevision
        )
          renderedPreview = snapshotDesignConversionPreview(doc, DESIGN_CONVERSION_HTML_MAX_BYTES)
      }
      if (!isCurrent()) return
      const stage = await api.stageDomImport({
        requestId: operation.id,
        split: split ? defaultSplitOptions : undefined,
        source: {
          type: "html-session",
          sessionId,
          expectedArtifactRevision: artifactRevision,
          variationId,
          expectedWorkspaceRevision: snapshot.workspaceRevision,
          expectedTweakRevision: snapshot.state.tweaks?.revision ?? 0,
          renderedPreview: renderedPreview ?? undefined
        }
      })
      if (!isCurrent()) return
      if (stage.status !== "ready") throw new Error("未能准备离线画布，请重试")
      let selections: CanvasBoardSelection[] | undefined
      let splitError: string | undefined
      let result: Awaited<ReturnType<typeof api.commitDomImport>>
      for (;;) {
        if (split) {
          if (!stage.boards?.length) throw new Error("未获取到拆稿画板，请重新采集")
          setConversionProgress("选择画板…")
          const selected = await new Promise<CanvasBoardSelection[] | null>((resolve) => {
            operation.choose = resolve
            setSplitPreview({ page: stage, error: splitError })
          })
          if (!selected || !isCurrent()) return
          selections = selected
          operation.choose = undefined
          setSplitPreview({ page: stage, busy: true })
        }
        setConversionProgress("正在保存画布…")
        const release = beginDesignCreation()
        if (!release) throw new Error("请等待当前创建完成")
        try {
          result = await api.commitDomImport({
            jobId: operation.id,
            commandId: operation.id,
            mode: "new",
            selections,
            ...creationOptions
          })
          break
        } catch (error) {
          splitError = formatBrowserPageConfirmationError(error, "保存拆稿失败，请重试")
          if (!split || !isCurrent() || splitError.includes("已过期")) throw error
        } finally {
          release()
        }
      }
      if (result.status !== "created") throw new Error("未能创建矢量画布，请重试")
      for (const session of result.additionalSessions ?? []) client.ingest(session)
      client.ingest(result.session)
      if (!isCurrent()) return
      conversionRef.current = null
      setSplitPreview(null)
      setConversionProgress("")
      const details = selections
        ? "已拆分为 " + selections[0].ids.length + " 个画板"
        : describeCanvasImport(stage)
      const parts = result.additionalSessions?.length
      showToast(
        "已转换为矢量画布" +
          (details ? ` · ${details}` : "") +
          (parts ? "，共 " + (parts + 1) + " 份画布，可从左侧设计列表打开" : "")
      )
      await openDomImportedSession(
        result.session,
        () => sessionEpochRef.current === operation.epoch
      )
    } catch (error) {
      if (isCurrent()) showToast(formatBrowserPageConfirmationError(error, "转换为矢量画布失败"))
    } finally {
      operation.stopProgress?.()
      operation.stopProgress = undefined
      if (isCurrent()) cancelConversion()
    }
  }

  const headerActions = {
    onLibrary: () => setSystemLibrary({ mode: "manage" }),
    onCanvasPlugins: () => window.dispatchEvent(new Event("cmb-open-canvas-plugin-manager"))
  }
  const submitGroupExpansion = async () => {
    if (!currentSessionId || !expandPageTitle.trim() || !expandPageRoute.trim()) return
    setExpandingGroup(true)
    try {
      await getDesignSessionClient().expandSessionToGroup({
        sessionId: currentSessionId,
        requestId: uuid(),
        groupTitle: expandGroupTitle.trim() || undefined,
        pages: [{
          title: expandPageTitle.trim(),
          routePath: expandPageRoute.trim(),
          pageRole: expandPageRole,
          prompt: expandPagePrompt.trim() || undefined
        }]
      })
      setExpandGroupOpen(false)
      setExpandPageTitle("")
      setExpandPageRoute("")
      setExpandPagePrompt("")
      showToast("已扩展为设计组并添加关联页面")
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error))
    } finally {
      setExpandingGroup(false)
    }
  }
  if (target.kind === "group") {
    if (!group) return <div role="status" aria-live="polite">正在刷新分组…</div>
    return (
      <>
        {systemLibraryDialog}
        {marketOverlayDialog}
        {requirementWorkspaceDialog}
        <DesignWorkspaceHeader
          {...headerActions}
          title={<GroupTitle group={group} />}
          primary={
            <button
              className="design-chrome-control"
              aria-label="在分组中新建设计"
              onClick={() => void newDesignDraft(group)}
            >
              新建设计
            </button>
          }
        >
          <button
            className="design-chrome-control"
            onClick={() => directory.act({ kind: "defaults", group })}
          >
            分组设置
          </button>
        </DesignWorkspaceHeader>
        <DesignGroupOverview
          group={group}
          directory={directory}
          systems={designSystems}
          onCanvas={() => void createOfflineCanvas("group")}
          busy={creating || canvasBusy}
        />
      </>
    )
  }
  const imports = {
    web: () => void openWebpageImport(),
    html: () => void handleImportHtmlFile(isDraft ? "draft" : "session"),
    fig: () => void stageOfflineFig(),
    pixso: () => openPixsoImport(isDraft ? "draft" : "session")
  }
  const preserved =
    entryIntent === "draw" && target.kind === "session" ? target.preserved : undefined
  const displayPath = workspacePath ?? workspaceParentPath
  const composer = (
    <div className="design-composer-area">
      {(isGenerating || isAsking) && ts.liveOutput && (
        <DesignLiveOutput
          output={ts.liveOutput}
          questionCount={isAsking ? ts.questions.length : undefined}
        />
      )}
      {/* Skill picker popup — shown when input is "/" + optional filter text */}
      {isSlashMode && filteredSkills.length > 0 && (
        <div
          style={{
            position: "absolute",
            bottom: "calc(100% + 4px)",
            left: 12,
            right: 12,
            background: "var(--background-elevated)",
            border: "1px solid var(--border)",
            borderRadius: 10,
            boxShadow: "0 4px 16px rgba(0,0,0,0.10)",
            maxHeight: 220,
            overflowY: "auto",
            zIndex: 200
          }}
        >
          <div
            style={{
              padding: "6px 8px 4px",
              fontSize: 11,
              color: "var(--muted-foreground)",
              fontWeight: 500,
              borderBottom: "1px solid var(--border)"
            }}
          >
            ▣ 场景模板 / 技能 — ↑↓ 选择，↵ 确认，Esc 取消
          </div>
          {filteredSkillGroups.map((group) => (
            <div key={group.label}>
              <div
                style={{
                  padding: "7px 12px 4px",
                  fontSize: 10,
                  fontWeight: 800,
                  color: "var(--muted-foreground)",
                  textTransform: "uppercase",
                  letterSpacing: 0,
                  background: "var(--background-secondary)",
                  borderBottom: "1px solid var(--border)"
                }}
              >
                {group.label}
              </div>
              {group.items.map((skill) => {
                const i = orderedFilteredSkills.indexOf(skill)
                const isActive = i === activeSkillIndex
                return (
                  <div
                    key={`${skill.source ?? "skill"}:${skill.path}`}
                    ref={(node) => {
                      skillOptionRefs.current[i] = node
                    }}
                    onClick={() => handleSkillSelect(skill)}
                    onMouseEnter={() => setActiveSkillIndex(i)}
                    style={{
                      padding: "8px 12px",
                      cursor: "pointer",
                      background: isActive ? "var(--background-interactive)" : "transparent",
                      borderBottom:
                        i < orderedFilteredSkills.length - 1 ? "1px solid var(--border)" : "none",
                      transition: "background 0.1s"
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ fontSize: 14 }}>
                        {skill.source === "template" ? "▣" : "⚡"}
                      </span>
                      <span style={{ fontSize: 13, fontWeight: 600, color: "var(--foreground)" }}>
                        {skill.name}
                      </span>
                      {skill.source === "template" && (
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            color: "var(--foreground)",
                            background: "var(--background)",
                            border:
                              "1px solid color-mix(in srgb, var(--status-warning) 35%, var(--border))",
                            borderRadius: 999,
                            padding: "1px 6px"
                          }}
                        >
                          {getTemplateModeLabel(skill.mode)}
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: "var(--muted-foreground)",
                        marginTop: 2,
                        marginLeft: 20,
                        lineHeight: 1.4
                      }}
                    >
                      {skill.description.slice(0, 80)}
                      {skill.description.length > 80 ? "…" : ""}
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
      {isVectorSlashMode && (
        <div
          role="status"
          style={{
            position: "absolute",
            bottom: "calc(100% + 4px)",
            left: 12,
            right: 12,
            background: "var(--background-elevated)",
            border: "1px solid var(--border)",
            borderRadius: 10,
            padding: "10px 14px",
            fontSize: 12,
            color: "var(--muted-foreground)",
            zIndex: 200
          }}
        >
          技能仅支持 HTML 模式，请切换到 HTML 后使用 / 选择技能
        </div>
      )}
      {isSlashMode && skillsLoading && (
        <div role="status" style={{ position: "absolute", bottom: "calc(100% + 4px)", left: 12, right: 12, background: "var(--background-elevated)", border: "1px solid var(--border)", borderRadius: 10, padding: "10px 14px", fontSize: 12, color: "var(--muted-foreground)", zIndex: 200 }}>
          正在加载技能…
        </div>
      )}
      {isSlashMode && !skillsLoading && skillsError && (
        <div role="alert" style={{ position: "absolute", bottom: "calc(100% + 4px)", left: 12, right: 12, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, background: "var(--background-elevated)", border: "1px solid var(--border)", borderRadius: 10, padding: "10px 14px", fontSize: 12, color: "var(--status-critical)", zIndex: 200 }}>
          <span>技能加载失败：{skillsError}</span>
          <button type="button" onClick={() => void loadAvailableSkills()} style={{ color: "var(--foreground)", textDecoration: "underline" }}>
            重试
          </button>
        </div>
      )}
      {isSlashMode && skillsLoaded && !skillsLoading && !skillsError && filteredSkills.length === 0 && !slashQuery && (
        <div role="status" style={{ position: "absolute", bottom: "calc(100% + 4px)", left: 12, right: 12, background: "var(--background-elevated)", border: "1px solid var(--border)", borderRadius: 10, padding: "10px 14px", fontSize: 12, color: "var(--muted-foreground)", zIndex: 200 }}>
          暂无可用技能
        </div>
      )}
      {isSlashMode && skillsLoaded && !skillsLoading && !skillsError && filteredSkills.length === 0 && slashQuery && (
        <div
          style={{
            position: "absolute",
            bottom: "calc(100% + 4px)",
            left: 12,
            right: 12,
            background: "var(--background-elevated)",
            border: "1px solid var(--border)",
            borderRadius: 10,
            boxShadow: "0 4px 16px rgba(0,0,0,0.10)",
            padding: "10px 14px",
            fontSize: 12,
            color: "var(--muted-foreground)",
            zIndex: 200
          }}
        >
          无匹配技能 — 输入 / 不加文字可查看全部
        </div>
      )}
      <div className="design-composer-box">
        {/* Screenshot preview strip */}
        {isVectorCanvas && (
          <DesignPageAssetChips
            assets={ts.attachedCanvasImages ?? []}
            notes
            disabled={isBlocked}
            onChange={(attachedCanvasImages) => updateTs(activeTabId, { attachedCanvasImages })}
          />
        )}
        <DesignPageAssetChips
          assets={ts.attachedPageAssets ?? []}
          onChange={(attachedPageAssets) => updateTs(activeTabId, { attachedPageAssets })}
        />
        {ts.attachedImage && (
          <div style={{ padding: "8px 12px 0", display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ position: "relative", display: "inline-block" }}>
              <img
                src={ts.attachedImage.previewUrl}
                style={{
                  height: 60,
                  maxWidth: 120,
                  borderRadius: 8,
                  objectFit: "cover",
                  border: "1px solid var(--border)",
                  display: "block"
                }}
                alt="截图预览"
              />
              <button
                onClick={() => updateTs(activeTabId, { attachedImage: null })}
                style={{
                  position: "absolute",
                  top: -6,
                  right: -6,
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  background: "var(--foreground)",
                  border: "none",
                  color: "var(--background)",
                  fontSize: 11,
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  lineHeight: 1,
                  fontFamily: "inherit"
                }}
              >
                ×
              </button>
            </div>
            <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>截图已附加</span>
          </div>
        )}
        {/* Context pills row — skill / code / attached files */}
        {draft && ts.creationSelection?.requirement.requirement && (
          <ContextPill
            icon="▤"
            statusColor="var(--primary)"
            badge="需求"
            label={ts.creationSelection.requirement.requirement.title}
            onRemove={() => {
              updateDraft({ selection: null })
              updateTs(activeTabId, {
                creationSelection: {
                  ...ts.creationSelection!,
                  requirement: emptySelection().requirement
                }
              })
            }}
          />
        )}
        {(selectedDesignSystem ||
          (showPageTemplate && hasPageTemplate) ||
          ts.selectedSkill ||
          ts.codeContext ||
          (ts.attachedFiles && ts.attachedFiles.length > 0) ||
          hasUnresolvedDesignAttachmentRows(designFileJobs.rows)) && (
          <div style={{ padding: "8px 12px 0", display: "flex", flexWrap: "wrap", gap: 6 }}>
            {showPageTemplate && hasPageTemplate && (
              <div
                role="group"
                aria-label="页面模板"
                className="inline-flex max-w-full items-center rounded-md border border-primary/25 bg-primary/5 text-xs text-foreground"
              >
                <button
                  type="button"
                  aria-label={`更换页面模板：${pageTemplate?.name || "已关联模板"}`}
                  disabled={actionBusy}
                  onClick={() => setTemplatePickerSessionId(composerId)}
                  className="flex min-w-0 items-center gap-1.5 rounded-l-md px-2 py-1.5 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <LayoutTemplate size={13} className="shrink-0 text-primary" />
                  <span className="shrink-0 text-muted-foreground">页面模板 ·</span>
                  <span className="max-w-40 truncate">{pageTemplate?.name || "已关联模板"}</span>
                  <ChevronDown size={12} className="shrink-0" />
                </button>
                <button
                  type="button"
                  aria-label="移除页面模板"
                  title="移除页面模板"
                  disabled={actionBusy}
                  onClick={() =>
                    applyPageTemplate(
                      { mode: "none", name: null, html: null, path: null },
                      composerId
                    )
                  }
                  className="shrink-0 rounded-r-md p-1.5 text-muted-foreground hover:bg-primary/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <X size={12} />
                </button>
              </div>
            )}
            {selectedDesignSystem && (
              <ContextPill
                icon="▦"
                label={selectedDesignSystem.name}
                badge="DESIGN.md"
                onRemove={
                  draft
                    ? () =>
                        updateTs(activeTabId, {
                          selectedDesignSystemId: null,
                          creationSelection: ts.creationSelection
                            ? {
                                ...ts.creationSelection,
                                designSystemId: null,
                                template: emptySelection().template
                              }
                            : null
                        })
                    : undefined
                }
                statusColor="var(--status-nominal)"
                onClick={openSessionDesignSystem}
              />
            )}
            {ts.selectedSkill && (
              <ContextPill
                icon={ts.selectedSkill.source === "template" ? "▣" : "⚡"}
                label={ts.selectedSkill.name}
                badge={
                  ts.selectedSkill.source === "template"
                    ? "模板"
                    : ts.selectedSkill.content
                      ? "已加载"
                      : undefined
                }
                statusColor="var(--status-info)"
                title="会话技能，点击 × 可取消并在后续回合重新选择"
                removeLabel="取消会话技能"
                onRemove={() => updateTs(activeTabId, { selectedSkill: null })}
              />
            )}
            {ts.codeContext && ts.codeContext.length > 0 && (
              <ContextPill
                icon="🗂️"
                label={
                  ts.codeContext.length === 1
                    ? ts.codeContext[0].filename || "代码"
                    : `${ts.codeContext.length} 个文件`
                }
                badge={
                  ts.codeContext.length === 1
                    ? `${ts.codeContext[0].content.split("\n").length} 行`
                    : undefined
                }
                statusColor="var(--status-nominal)"
                onRemove={() => updateTs(activeTabId, { codeContext: null })}
                onClick={() => setCodeModalOpen(true)}
              />
            )}
            {designFileJobs.rows.filter(row => row.state !== "ready").map((row) => {
              const stateLabel = row.state === "waiting" ? "等待读取" : row.state === "reading" ? "读取中" :
                row.state === "saving" ? "保存中" : row.state === "failed" ? "读取失败" : "已取消"
              return (
                <React.Fragment key={`job:${row.id}:${row.attempt}`}>
                  <ContextPill
                    icon={row.state === "failed" ? "⚠️" : "📄"}
                    label={row.filename}
                    badge={row.canRetry ? `${stateLabel} · 重试` : stateLabel}
                    title={row.error}
                    statusColor={row.state === "failed" ? "var(--status-critical)" : "var(--status-info)"}
                    onClick={row.canRetry ? () => void designFileJobs.retry(row.id) : undefined}
                    onRemove={() => row.state === "waiting" || row.state === "reading"
                      ? designFileJobs.cancel(row.id)
                      : designFileJobs.remove(row.id)}
                  />
                  {row.state === "failed" && row.error && (
                    <span role="alert" aria-live="polite" style={{ alignSelf: "center", fontSize: 11, color: "var(--status-critical)" }}>
                      {row.error}
                    </span>
                  )}
                </React.Fragment>
              )
            })}
            {ts.attachedFiles &&
              ts.attachedFiles.map((f, idx) => (
                <ContextPill
                  key={f.attachmentId ?? f.filePath ?? idx}
                  icon={f.sourceUrl ? "🌐" : f.image || f.embeddedImages?.length ? "🖼️" : "📄"}
                  title={f.sourceUrl}
                  label={
                    (f.filename.length > 28
                      ? f.filename.slice(0, 25) +
                        "…" +
                        f.filename.slice(f.filename.lastIndexOf("."))
                      : f.filename) + (f.truncated ? " ⚠️" : "")
                  }
                  badge={f.sourceUrl
                    ? "页面参考"
                    : f.image || f.embeddedImages?.length
                      ? `${f.content.length.toLocaleString()} 字符 · ${(f.embeddedImages?.length ?? 1)} 张图片`
                      : `${f.content.length.toLocaleString()} 字符`}
                  statusColor="var(--status-info)"
                  onRemove={() =>
                    updateTs(activeTabId, (prev) => {
                      // An explicit [] prevents a pending brief from restoring removed files on send.
                      const attachedFiles = (prev.attachedFiles ?? []).filter((_, i) => i !== idx)
                      const selection = prev.creationSelection
                      if (
                        !prev.canvas &&
                        selection?.requirement.mode === "upload" &&
                        matchesDesignAttachmentIdentity(f, selection.requirement.attachment)
                      ) {
                        return {
                          attachedFiles,
                          creationSelection: {
                            ...selection,
                            requirement: {
                              ...selection.requirement,
                              mode: "none",
                              path: null,
                              attachment: null
                            }
                          }
                        }
                      }
                      return { attachedFiles }
                    })
                  }
                />
              ))}
            {ts.attachedFiles && ts.attachedFiles.length > 0 && (
              <span style={{ fontSize: 11, color: "var(--muted-foreground)", alignSelf: "center" }}>
                {ts.attachedFiles.length}/{DESIGN_MAX_ATTACHMENTS_DISPLAY} 个文件
              </span>
            )}
          </div>
        )}
        {ts.pendingApproval &&
          (approvalPresentation.working || approvalPresentation.shouldAutoApprove ? (
            <p role="status" className="px-3 text-xs text-muted-foreground">
              正在处理审批…
            </p>
          ) : ts.pendingApproval.operation === "git_commit" ? (
            approvalPresentation.activeReview?.committed ? (
              <button
                type="button"
                className="px-3 text-xs"
                onClick={() =>
                  void approvalPresentation.decide(
                    "approve",
                    approvalPresentation.activeReview?.reviewId
                  )
                }
              >
                确认提交结果
              </button>
            ) : (
              !approvalPresentation.activeReview && (
                <div className="flex gap-2 px-3 text-xs">
                  <button type="button" onClick={() => void approvalPresentation.startReview()}>
                    查看 Git 提交
                  </button>
                  <button type="button" onClick={() => void approvalPresentation.decide("reject")}>
                    拒绝本次提交
                  </button>
                </div>
              )
            )
          ) : (
            <DesignApprovalBar
              approval={ts.pendingApproval}
              onDecision={(decision) => void approvalPresentation.decide(decision)}
            />
          ))}
        <textarea
          ref={composerRef}
          defaultValue={inputValue}
          spellCheck={false}
          onChange={(e) => setInputValue(e.target.value)}
          onPaste={(event) => {
            const textarea = event.currentTarget
            const value = textarea.value
            const selectionStart = textarea.selectionStart ?? value.length
            const selectionEnd = textarea.selectionEnd ?? selectionStart
            const paste = readComposerPaste(event.clipboardData, event.nativeEvent.isTrusted)
            if (!paste.handled) return
            event.preventDefault()
            if (paste.text) {
              const next = value.slice(0, selectionStart) + paste.text + value.slice(selectionEnd)
              const caret = selectionStart + paste.text.length
              setInputValue(next)
              window.requestAnimationFrame(() => {
                if (composerRef.current === textarea) textarea.setSelectionRange(caret, caret)
              })
            }
            void paste.inputs.then((inputs) => {
              if (inputs.length) void queueDesignAttachments({ inputs })
            })
          }}
          onDrop={(event) => {
            event.preventDefault()
            const inputs: ComposerFileInput[] = Array.from(event.dataTransfer.files ?? []).map((file) => ({ kind: "file", file }))
            if (inputs.length) void queueDesignAttachments({ inputs })
          }}
          onDragOver={(event) => event.preventDefault()}
          onKeyDown={handleKeyDown}
          placeholder={
            firstTurn && !ts.attachedImage
              ? ts.outputMode === "vector"
                ? "描述你想让 AI 绘制的页面或界面…"
                : "描述你想创建的页面…"
              : isVectorCanvas
                ? "描述需要调整的地方，或选中图层后描述局部修改…"
                : ts.attachedImage
                  ? "补充说明，如「还原这个页面」或「修改颜色为蓝色」…（可选）"
                  : ts.draftPreview?.html.trim()
                    ? "补充修改要求，或点击继续生成…"
                    : hasPreviewContent || ts.retryPrompt
                      ? "描述需要调整的地方… (输入 / 选择技能)"
                      : "描述你想创建的页面，或输入 / 选择技能…"
          }
          rows={isWelcome ? 3 : 2}
          style={{
            ...S.textarea,
            minHeight: isWelcome ? 96 : 48,
            fontSize: isWelcome ? 16 : 14,
            color: "var(--foreground)"
          }}
          disabled={isBlocked}
        />
        <div style={S.inputToolbar}>
          <div style={{ display: "flex", minWidth: 0, flexWrap: "wrap", gap: 4, alignItems: "center" }}>
            <DesignAttachmentMenu
              mode={ts.outputMode}
              onImportFig={isDraft ? imports.fig : undefined}
              onCanvasImages={isVectorCanvas ? () => void pickCanvasImages("attach") : undefined}
              attachmentLoading={attachmentLoading || hasInFlightDesignAttachmentRows(designFileJobs.rows) || creating || (isVectorCanvas && isBlocked)}
              importDisabled={actionBusy}
              showContextActions={!isVectorCanvas}
              onAssociateTemplate={
                showPageTemplate && !hasPageTemplate
                  ? () => setTemplatePickerSessionId(composerId)
                  : undefined
              }
              templateDisabled={actionBusy || !showPageTemplate}
              onUploadFile={() => handleDocAttach()}
              pageAssetsDisabled={!ts.artifactPath || !ts.html}
              onPageAssets={() => void importPageAssets()}
              onImportPrototypeZip={imports.pixso}
              onImportUrl={imports.web}
              onImportHtml={imports.html}
              onAttachCode={() => setCodeModalOpen(true)}
            />
            <ModelSelector
              models={availableModels}
              selectedId={ts.selectedModelId}
              onChange={(id) => {
                const modelId = normalizeDesignModelId(id)
                updateTs(activeTabId, { selectedModelId: modelId })
                try {
                  if (modelId) localStorage.setItem(DESIGN_LAST_MODEL_KEY, modelId)
                } catch {
                  // Ignore storage errors; the selection still applies to this session.
                }
              }}
              onEdit={(id) => {
                modelDialogSession.current = currentSessionIdRef.current
                setModelDialogSelectedId(id ?? ts.selectedModelId ?? undefined)
                setModelDialogOpen(true)
              }}
              onAdd={() => {
                modelDialogSession.current = currentSessionIdRef.current
                setModelDialogSelectedId(undefined)
                setModelDialogOpen(true)
              }}
            />
            {!isVectorCanvas && (
              <DesignOutputSelector
                mode={ts.outputMode ?? "html"}
                onChange={changeOutputMode}
                vectorConstraint={vectorConstraint}
                disabled={isDraft ? actionBusy : outputModeDisabled}
                compact
              />
            )}
            {currentSessionId && (
              <DesignConversationSettings
                key={currentSessionId}
                sessionId={currentSessionId}
                disabled={isGenerating || isAsking}
                yolo={yolo}
                trigger={settingsTrigger}
                onOpenConstraints={() => setConstraintsSessionId(currentSessionId)}
              />
            )}
          </div>
          <button
            type="button"
            className="design-chrome-control"
            disabled={
              !inputValue.trim() ||
              isBlocked ||
              isGenerating ||
              isAsking ||
              hasInFlightDesignAttachmentRows(designFileJobs.rows) ||
              hasUnresolvedDesignAttachmentRows(designFileJobs.rows)
            }
            onClick={() => {
              if (attachmentLoadingRef.current || designFileJobs.controller.hasUnresolved()) {
                showToast("附件尚未处理完成，请稍候或移除失败附件")
                return
              }
              const value = inputValue.trim()
              void handleDesignGoalCommand(
                parseDesignGoalSlashCommand(value).type === "none" ? `/goal ${value}` : value
              )
            }}
            title="把当前描述设为 Design Goal"
          >
            设为 Goal
          </button>
          {isGenerating || isAsking ? (
            <button onClick={handleCancel} style={S.cancelBtn}>
              {isAsking ? "停止提问" : "■ 停止"}
            </button>
          ) : ["error", "interrupted", "cancelled"].includes(ts.generationState) &&
            ts.retryPrompt ? (
            <div style={{ display: "flex", gap: 6 }}>
              <button
                onClick={handleRetry}
                style={{
                  ...S.cancelBtn,
                  background: "var(--background)",
                  color: "var(--foreground)",
                  border: "1px solid var(--status-warning)"
                }}
              >
                {unsuccessfulBrief
                  ? "重试提问"
                  : ts.draftPreview?.html.trim()
                    ? "继续生成"
                    : "🔄 重试"}
              </button>
              {unsuccessfulBrief && (
                <>
                  <button
                    type="button"
                    style={S.cancelBtn}
                    onClick={() => {
                      setInputValue(ts.brief?.userPrompt ?? "")
                      requestAnimationFrame(() => composerRef.current?.focus())
                    }}
                  >
                    修改描述
                  </button>
                  <button
                    type="button"
                    style={S.cancelBtn}
                    disabled={isConfirmingBrief}
                    onClick={() => void handleContinue(true)}
                  >
                    跳过并生成
                  </button>
                </>
              )}
              <button
                onClick={handleSend}
                disabled={!canSend}
                style={{
                  ...S.sendBtn,
                  ...(!canSend && { background: "var(--muted)", color: "var(--muted-foreground)" }),
                  cursor: canSend ? "pointer" : "default"
                }}
              >
                ▶ 发送
              </button>
            </div>
          ) : (
            <button
              onClick={handleSend}
              disabled={!canSend || isBlocked}
              style={{
                ...S.sendBtn,
                ...((!canSend || isBlocked) && {
                  background: "var(--muted)",
                  color: "var(--muted-foreground)"
                }),
                cursor: canSend && !isBlocked ? "pointer" : "default"
              }}
            >
              ▶ 发送
            </button>
          )}
        </div>
      </div>
    </div>
  )

  const sessionSourceBadge = currentSessionId && ts.sourceInfo ? (
    <span
      className="shrink-0"
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "3px 8px",
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 700,
        color: "var(--foreground)",
        background: "var(--background)",
        border: "1px solid color-mix(in srgb, var(--status-warning) 35%, var(--border))"
      }}
    >
      {getSessionKindLabel(ts.sourceInfo.kind)}
    </span>
  ) : undefined
  const sessionPageRole = currentSession?.route?.pageRole
  const sessionPageRoleLabel = sessionPageRole === "guide"
    ? "操作说明"
    : sessionPageRole === "insight"
      ? "设计洞察"
      : sessionPageRole === "screen"
        ? "主页面"
        : sessionPageRole
  const hasHeaderActionGroup = Boolean(
    (currentSessionId && !isVectorCanvas) || isVectorCanvas || ts.html.trim()
  )
  const sessionExportBusy = Boolean(
    isGenerating ||
      isAsking ||
      ts.pendingApproval ||
      ts.pendingUserInput ||
      ts.pendingUserInputs?.length ||
      ts.messages.some((message) => message.isStreaming) ||
      designGoalProjection?.state?.status === "active" ||
      actionBusy ||
      canvasBusy
  )
  const sessionExporting = directory.exportingSessionId === currentSessionId
  const sessionExportLabel = sessionExporting
    ? "正在导出"
    : sessionExportBusy
      ? "运行中，无法导出"
      : "导出会话"

  return (
    <div style={{ ...S.root, minHeight: 0 }}>
      <CanvasFigImportModal
        stage={figStage}
        pendingJob={figJob}
        busy={figCommitting}
        error={figError}
        onCancel={() => clearFigImport()}
        onCommit={(title) => void confirmOfflineFig(title)}
      />
      {requirementWorkspaceDialog}
      {systemLibraryDialog}
      {marketOverlayDialog}
      {templatePickerOpen && (
        <DesignTemplateDialog
          key={templatePickerSessionId}
          initial={pageTemplate}
          currentSystem={selectedDesignSystem}
          systems={designSystems}
          catalogRevision={catalogRevision}
          onConfirm={(template) => applyPageTemplate(template, templatePickerSessionId)}
          onClose={() => setTemplatePickerSessionId(null)}
          onRestoreFocus={() => composerRef.current?.focus()}
          onBrowseMarket={(systemId) =>
            setMarketOverlay({ open: true, initialSystemId: systemId ?? null })
          }
        />
      )}
      {/* Code & Link modals — rendered at root so they overlay everything */}
      {codeModalOpen && (
        <CodeModal
          initialFiles={ts.codeContext ?? []}
          onConfirm={(files) => {
            updateTs(activeTabId, { codeContext: files.length > 0 ? files : null })
            setCodeModalOpen(false)
          }}
          onClose={() => setCodeModalOpen(false)}
        />
      )}
      {importPackageModal}
      {pixsoImportModal}
      {splitPreview && (
        <DesignSplitPreview
          pages={[splitPreview.page]}
          open
          busy={Boolean(splitPreview.busy)}
          error={splitPreview.error}
          onBack={cancelConversion}
          onCancel={cancelConversion}
          onCommit={(value) => conversionRef.current?.choose?.(value)}
        />
      )}
      <ExportDesignModal
        key={
          exportChoice
            ? `${exportChoice.artifactPath ?? "html"}:${exportChoice.defaultName}:${exportChoice.html.length}`
            : "closed"
        }
        open={Boolean(exportChoice)}
        defaultName={exportChoice?.defaultName ?? "design"}
        relatedFileCount={exportChoice?.relatedFileCount ?? 0}
        includesMetadata={exportChoice?.includesMetadata ?? false}
        packageAvailable={Boolean(exportChoice?.artifactPath)}
        exportingPackage={exportingPackage}
        onExport={(format, name) => {
          if (!exportChoice) return
          if (format === "package" && exportChoice.artifactPath) {
            void downloadCurrentDesignPackage(exportChoice.artifactPath, name)
            return
          }
          downloadCurrentDesignHtml(exportChoice.html, ts.artifactMetadata, name)
        }}
        onClose={() => {
          if (!exportingPackage) setExportChoice(null)
        }}
      />
      <CustomModelDialog
        open={modelDialogOpen}
        selectedModelId={modelDialogSelectedId}
        showRoutingTier={false}
        onModelSaved={(modelId) => {
          if (modelDialogSession.current !== currentSessionIdRef.current) return
          const normalized = normalizeDesignModelId(modelId)
          updateTs(activeTabId, { selectedModelId: normalized })
          try {
            if (normalized) localStorage.setItem(DESIGN_LAST_MODEL_KEY, normalized)
          } catch {
            // Ignore storage errors; the selection still applies to this session.
          }
        }}
        onOpenChange={(open) => {
          setModelDialogOpen(open)
          if (!open) {
            setModelDialogSelectedId(undefined)
            void loadDesignModels()
            void loadModels()
            void loadProviders()
          }
        }}
      />

      {requirementSelection && (
        <DesignToRequirementDialog
          selection={requirementSelection}
          sessions={sessionIndex}
          onClose={() => setRequirementSelection(null)}
        />
      )}

      <Dialog open={expandGroupOpen} onOpenChange={setExpandGroupOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{group ? "添加关联页面" : "扩展为设计组"}</DialogTitle>
            <DialogDescription>保留当前页面并创建一个带返回链接的关联页面。</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 text-sm">
            {!group && <label>设计组名称<Input value={expandGroupTitle} onChange={(event) => setExpandGroupTitle(event.target.value)} /></label>}
            <label>页面标题<Input value={expandPageTitle} onChange={(event) => setExpandPageTitle(event.target.value)} /></label>
            <label>路由路径<Input placeholder="pages/detail.html" value={expandPageRoute} onChange={(event) => setExpandPageRoute(event.target.value)} /></label>
            <label>页面角色<select className="h-9 rounded-md border bg-background px-2" value={expandPageRole} onChange={(event) => setExpandPageRole(event.target.value as typeof expandPageRole)}><option value="screen">主页面</option><option value="guide">操作说明</option><option value="modal">弹窗</option><option value="insight">洞察</option></select></label>
            <label>可选生成提示<Input value={expandPagePrompt} onChange={(event) => setExpandPagePrompt(event.target.value)} /></label>
          </div>
          <DialogFooter>
            <button type="button" className="design-chrome-control" onClick={() => setExpandGroupOpen(false)}>取消</button>
            <button type="button" className="design-chrome-control design-chrome-primary" disabled={expandingGroup || !expandPageTitle.trim() || !expandPageRoute.trim()} onClick={() => void submitGroupExpansion()}>{expandingGroup ? "创建中…" : "创建页面"}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DesignWorkspaceHeader
        session={Boolean(currentSessionId)}
        parent={group}
        title={currentSessionId ? (
          <span className="inline-flex items-center gap-1.5">
            {sessionSourceBadge}
            {sessionPageRoleLabel && <span className="rounded-full border px-2 py-0.5 text-[11px]">{sessionPageRoleLabel}</span>}
          </span>
        ) : <span className="truncate">新建设计</span>}
        context={
          <>
            {(isDraft || currentSessionId) && (
              <button
                type="button"
                className="design-chrome-control design-chrome-picker"
                aria-haspopup="dialog"
                aria-expanded={Boolean(systemLibrary?.sessionId === currentSessionId)}
                aria-label={
                  canEditDesignSystem
                    ? `选择设计系统：${selectedDesignSystem?.name || "未选择"}`
                    : selectedDesignSystem
                      ? `查看设计系统：${selectedDesignSystem.name}`
                      : "设计系统库"
                }
                onClick={openSessionDesignSystem}
                disabled={canEditDesignSystem && actionBusy}
                title={
                  canEditDesignSystem
                    ? isVectorCanvas
                      ? "选择画布设计系统"
                      : "更换设计系统后将清除已选页面模板"
                    : selectedDesignSystem
                      ? `设计系统: ${selectedDesignSystem.path}`
                      : "管理设计系统"
                }
              >
                <LayoutTemplate size={14} aria-hidden="true" />
                <span className="design-chrome-picker-label">
                  {selectedDesignSystem?.name ||
                    (canEditDesignSystem ? "选择设计系统" : "设计系统库")}
                  {selectedDesignSystem?.ownership === "user"
                    ? ` · v${selectedDesignSystem.version || 1}`
                    : ""}
                </span>
                {canEditDesignSystem && <ChevronDown size={12} aria-hidden="true" />}
              </button>
            )}
            <button
              type="button"
              className="design-chrome-control design-chrome-picker"
              onClick={handleSelectWorkspace}
              disabled={
                workspaceLoading ||
                isGenerating ||
                creating ||
                !!figJob ||
                !!importingSource ||
                browserImport.busy ||
                pixsoProgress !== null
              }
              aria-busy={workspaceLoading}
              data-attention={!displayPath || workspaceNeedsMigration}
              title={
                displayPath
                  ? `工作目录：${displayPath}（点击切换）`
                  : "选择工作目录（用于保存设计产物）"
              }
            >
              <Folder size={14} aria-hidden="true" />
              <span className="design-chrome-picker-label">
                {workspaceLoading
                  ? "选择中..."
                  : workspaceNeedsMigration
                    ? "迁移工作目录"
                    : displayPath
                      ? getPathName(displayPath)
                      : "选择工作目录"}
              </span>
            </button>
          </>
        }
        primary={
          isVectorCanvas ? (
            <div className="flex shrink-0 items-center gap-1">
              <button
                className="design-chrome-control shrink-0"
                aria-expanded={conversationOpen}
                onClick={() => onConversationOpenChange(!conversationOpen)}
              >
                AI 对话
                {ts.pendingApproval ? " · 待审批" : isGenerating || isAsking ? " · 运行中" : ""}
              </button>
              {currentSessionId && (
                <DesignCodegenEntry
                  key={currentSessionId}
                  sessionId={currentSessionId}
                  disabled={readyCanvasSession !== currentSessionId}
                />
              )}
            </div>
          ) : draft ? (
            <DesignDraftSettings
              draft={draft}
              update={updateDraft}
              patch={(patch) => updateTs(activeTabId, patch)}
              disabled={actionBusy}
              upload={() => handleDocAttach({ requirement: true })}
            />
          ) : null
        }
      >
        {designGoalProjection?.state && isVectorCanvas && !conversationOpen && (
          <DesignGoalPanel
            projection={designGoalProjection}
            canvasOnly
            busy={goalControlPending}
            onControl={(command) => void handleGoalPanelControl(command)}
            onRevealChat={() => onConversationOpenChange(true)}
          />
        )}
        {currentSessionId && !isVectorCanvas && (
          <button
            type="button"
            className="design-chrome-control"
            disabled={actionBusy || expandingGroup}
            onClick={() => setExpandGroupOpen(true)}
          >
            {group ? "添加关联页面" : "扩展为设计组"}
          </button>
        )}
        {isVectorCanvas && currentSessionId && (
          <CanvasInsertMenu
            disabled={actionBusy}
            canInsertImage={readyCanvasSession === currentSessionId}
            canReplaceImage={
              readyCanvasSession === currentSessionId && replaceableSession === currentSessionId
            }
            onImage={() => void pickCanvasImages("insert")}
            onReplace={() => void pickCanvasImages("replace")}
            onWeb={() => void openWebpageImport("insert")}
            onPixso={() => openPixsoImport("insert")}
            onHtml={() => void handleImportHtmlFile("insert")}
          />
        )}
        {!isVectorCanvas && ts.html.trim() && (
          <div className="design-chrome-group">
            <button
              type="button"
              className="design-chrome-control design-chrome-primary"
              disabled={actionBusy || Boolean(visibleDraft)}
              aria-busy={Boolean(conversionProgress)}
              onClick={() => void convertHtmlSession()}
            >
              <span aria-live="polite">{conversionProgress || "转为矢量画布"}</span>
            </button>
            <button
              type="button"
              className="design-chrome-control"
              title="将当前 HTML 的页面、区块和交互状态拆成独立画板"
              disabled={actionBusy || Boolean(visibleDraft)}
              onClick={() => void convertHtmlSession(true)}
            >
              智能拆稿
            </button>
          </div>
        )}
        {hasHeaderActionGroup && (
          <div className="design-chrome-group">
            {currentSessionId && (
              <button
                type="button"
                className="design-chrome-control"
                disabled={
                  sessionExportBusy ||
                  Boolean(directory.exportingSessionId) ||
                  !directory.exportSession
                }
                aria-busy={sessionExporting}
                onClick={() => void directory.exportSession?.(currentSessionId)}
              >
                {sessionExportLabel}
              </button>
            )}
            {currentSessionId && !isVectorCanvas && (
              <button
                type="button"
                className="design-chrome-control"
                onClick={() => void handleExportDesign(ts)}
                disabled={!ts.html.trim()}
                title={ts.html.trim() ? "导出设计" : "生成设计后即可导出"}
              >
                Share
              </button>
            )}
            {(isVectorCanvas || ts.html.trim()) && (
              <button
                type="button"
                className="design-chrome-control"
                disabled={
                  openingRequirement ||
                  actionBusy ||
                  Boolean(visibleDraft) ||
                  (isVectorCanvas && readyCanvasSession !== currentSessionId)
                }
                onClick={() => void openDesignToRequirement()}
              >
                {openingRequirement ? "正在保存…" : "生成需求"}
              </button>
            )}
          </div>
        )}
      </DesignWorkspaceHeader>
      {draft && groupId && !group && (
        <div className="flex shrink-0 items-center gap-3 border-b p-2 text-xs">
          原分组已删除，请重新选择归属
          <select
            aria-label="重新选择分组"
            className="bg-background"
            value=""
            onChange={(e) => reassignDraft(draft, e.target.value || null)}
          >
            <option disabled value="">
              选择分组
            </option>
            {directory.groups.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
          <button className="text-primary" onClick={() => reassignDraft(draft, null)}>
            移至未分组
          </button>
        </div>
      )}
      {preserved && <DesignDraftPreservedBanner onReturn={() => void resumeDraft(preserved)} />}

      {requirementEntry && currentSessionId ? (
        <RequirementDesignContextBar
          entry={requirementEntry}
          html={requirementHtml}
          htmlId={currentSessionId}
          canvas={isVectorCanvas}
          artifactPath={ts.artifactPath}
          artifactMetadata={ts.artifactMetadata as Record<string, unknown> | null}
          onFlushDesign={async () => {
            const origin = captureRunOrigin()
            if (!origin) throw new Error("设计会话尚未就绪")
            await saveRequirementDesign(origin)
          }}
          disabledReason={
            requirementEntry.sourcePageOnly
              ? "可在需求的功能详情中关联此页面"
              : !requirementEntry.bindingReady || requirementEntry.htmlId !== currentSessionId
                ? "需求关联正在初始化，请稍候"
                : isGenerating
                  ? "设计正在生成中，完成后才能同步到需求"
                  : !isVectorCanvas && !requirementHtml.trim()
                    ? requirementEntry.source === "remote"
                      ? "当前设计会话尚未生成可保存的原型 HTML"
                      : "当前设计会话尚未生成可同步的原型 HTML，暂时无法同步到关联需求"
                    : undefined
          }
          onEntryChange={setRequirementEntry}
          onOpenSession={openSession}
          sessions={sessionIndex}
          showToast={showToast}
        />
      ) : null}

      <DesignWorkspaceLayout
        showPreview={showCanvasPanel}
        canvasMode={isVectorCanvas}
        canvasOnly={isVectorCanvas && !conversationOpen}
      >
        {/* ── Left Chat Panel ── */}
        {draft ? (
          <DesignDraftWorkspace
            state={ts}
            actions={
              <DesignStartActions
                mode={ts.outputMode}
                onImportFig={imports.fig}
                onImportPixso={imports.pixso}
                disabled={actionBusy}
                onSelectTemplate={() => setTemplatePickerSessionId(composerId)}
                templateSelected={hasPageTemplate}
                templateDisabled={actionBusy || !showPageTemplate}
                onAttachCode={() => setCodeModalOpen(true)}
                onImportUrl={imports.web}
                onImportHtml={imports.html}
              />
            }
          >
            {designGoalProjection?.state && (
              <DesignGoalPanel
                projection={designGoalProjection}
                busy={goalControlPending}
                onControl={(command) => void handleGoalPanelControl(command)}
              />
            )}
            {composer}
          </DesignDraftWorkspace>
        ) : (
          <div ref={designConversationRef} className="design-conversation" data-welcome={isWelcome}>
            <DesignGoalPanel
              projection={designGoalProjection}
              busy={goalControlPending}
              onControl={(command) => void handleGoalPanelControl(command)}
            />
            {/* Chat Body */}
            <div
              className="design-conversation-body"
              style={{ ...S.chatBody, flex: isWelcome ? "0 0 auto" : 1 }}
            >
              {questionsInConversation || Boolean(gateCheckpoint) ? (
                <QuestionsPanel
                  questions={ts.questions}
                  answers={ts.answers}
                  isLoading={isAsking && !gateCheckpoint}
                  onAnswer={setAnswer}
                  submitting={isConfirmingBrief}
                  onContinue={() => void handleContinue()}
                  onSkip={() => void handleContinue(true)}
                  gateStage={gateCheckpoint?.stage}
                  gateQuestions={activeGateQuestions}
                  gateAnswers={gateAnswers}
                  onGateAnswer={(id, value) => setGateAnswers((current) => ({ ...current, [id]: value }))}
                  onGateSubmit={() => void submitDesignGate()}
                />
              ) : isWelcome ? (
                <EmptyState mode={ts.outputMode} />
              ) : (
                <div
                  ref={messageListRef}
                  className="design-conversation-messages"
                  style={S.messageList}
                >
                  {ts.messages.map((msg, i) => (
                    <MessageBubble
                      key={msg.id ?? i}
                      message={msg}
                      sessionId={currentSessionId ?? undefined}
                      hasLiveOutput={Boolean(msg.isStreaming && ts.liveOutput)}
                    />
                  ))}
                  {isAsking && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "8px 0",
                        color: "var(--muted-foreground)",
                        fontSize: 13
                      }}
                    >
                      <PulsingDot />
                      <span>正在生成问题…</span>
                    </div>
                  )}
                </div>
              )}
            </div>
            <UserInputRequestDialog
              request={activeDesignInputRequest}
              onSubmit={submitDesignUserInput}
              submitting={submittingDesignInput}
              submitError={designInputSubmitError}
              layout="docked"
              ownsEscape={ownsDesignConversationEscape}
            />

            {/* Bottom Input */}
            {composer}
          </div>
        )}

        {/* ── Right Canvas Panel ── */}
        {isVectorCanvas && currentSessionId ? (
          <DesignCanvasHost
            key={currentSessionId}
            sessionId={currentSessionId}
            previewRevision={ts.canvas?.previewRevision}
            revision={ts.canvas?.revision}
            running={isGenerating}
            active={!sessionOpening}
            mode={canvasMode}
            onModeChange={setCanvasMode}
            onImageSelection={setReplaceableSession}
            onReadyChange={setReadyCanvasSession}
          />
        ) : (
          <div style={S.rightPanel}>
            {/* Canvas Tab Bar */}
            <div style={{ ...S.canvasBar, overflowX: "auto" }}>
              <button
                style={S.navBtn}
                title="重新加载预览"
                onClick={() => {
                  if (ticketBacked) {
                    void directEditor
                      .flush()
                      .then(() => {
                        if (currentSessionIdRef.current !== currentSessionId) return
                        if (visibleDraft) setDraftTicketNonce((n) => n + 1)
                        else setAssetTicketNonce((n) => n + 1)
                      })
                      .catch((error) => showToast(`编辑尚未保存：${String(error)}`))
                    return
                  }
                  // Force the iframe back to the design HTML even if it navigated away.
                  // Strategy: directly set srcdoc on the DOM element, then bump reloadKey
                  // so React also remounts it cleanly on next render.
                  const iframe = iframeRef.current
                  const state = tabStates[activeTabId]
                  if (iframe && state) {
                    const displayHtml = state.activeVariationId
                      ? (state.variations.find((v) => v.id === state.activeVariationId)?.html ??
                        state.html)
                      : state.html
                    if (displayHtml) {
                      iframe.srcdoc = displayHtml
                    }
                  }
                  updateTs(activeTabId, (prev) => ({ reloadKey: prev.reloadKey + 1 }))
                }}
              >
                ↻
              </button>

              {/* Right panel tabs */}
              <div style={{ display: "flex", gap: 0, marginLeft: 8 }}>
                <RightTabBtn
                  label={
                    ts.activeVariationId && ts.variations.length > 0
                      ? (ts.variations.find((v) => v.id === ts.activeVariationId)?.label ?? "设计")
                      : "设计"
                  }
                  active
                  onClick={() => updateTs(activeTabId, { rightTab: "design" })}
                />
              </div>

              <div style={{ flex: 1 }} />

              {/* Top-bar tools — tweaks toggle + mode buttons + zoom + export */}
              {visibleHtml && ts.rightTab === "design" && (
                <div style={S.tweaksBar}>
                  <TweaksBtn
                    label="预览"
                    icon={<span aria-hidden="true">▷</span>}
                    active={activeMode === null}
                    onClick={() => setActiveMode(null)}
                  />
                  {!visibleDraft && !isGenerating && (
                    <TweaksBtn
                      label="编辑"
                      icon={<EditIcon active={activeMode === "edit"} />}
                      active={activeMode === "edit"}
                      onClick={() => setActiveMode(activeMode === "edit" ? null : "edit")}
                    />
                  )}
                  {!visibleDraft && !isGenerating && window.api.design.sessions.inspectEditable && (
                    <TweaksBtn
                      label="移动"
                      icon={<Move size={13} />}
                      active={activeMode === "move"}
                      onClick={() => setActiveMode(activeMode === "move" ? null : "move")}
                    />
                  )}
                  {(activeMode === "edit" || activeMode === "move") && (
                    <span
                      style={{
                        fontSize: 11,
                        color: "var(--muted-foreground)",
                        whiteSpace: "nowrap"
                      }}
                    >
                      {directEditor.status ||
                        (activeMode === "move"
                          ? "拖到区块之间排序 · Esc 取消"
                          : "单击选中 · 双击改文字 · Delete 删除")}
                    </span>
                  )}
                  <div style={S.tweaksDivider} />
                  {/* Tweaks toggle */}
                  <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: 500,
                        color: tweaksOn ? "var(--foreground)" : "var(--muted-foreground)"
                      }}
                    >
                      微调
                    </span>
                    <button
                      onClick={() => {
                        setTweaksOn((v) => !v)
                        setActiveMode(null)
                      }}
                      style={{
                        ...S.toggleTrack,
                        background: tweaksOn ? "var(--foreground)" : "var(--border-emphasis)"
                      }}
                      title={tweaksOn ? "关闭微调" : "开启微调"}
                    >
                      <span
                        style={{
                          ...S.toggleThumb,
                          background: tweaksOn ? "var(--background)" : "var(--muted-foreground)",
                          transform: tweaksOn ? "translateX(14px)" : "translateX(0)"
                        }}
                      />
                    </button>
                  </div>

                  {tweaksOn && !visibleDraft && !isGenerating && (
                    <>
                      <div style={S.tweaksDivider} />
                      <TweaksBtn
                        label="注释"
                        icon={<CommentIcon active={activeMode === "comment"} />}
                        active={activeMode === "comment"}
                        onClick={() => setActiveMode(activeMode === "comment" ? null : "comment")}
                      />
                      <TweaksBtn
                        label="绘制"
                        icon={<DrawIcon active={activeMode === "draw"} />}
                        active={activeMode === "draw"}
                        onClick={() => setActiveMode(activeMode === "draw" ? null : "draw")}
                      />
                    </>
                  )}

                  <div style={S.tweaksDivider} />
                  {(ts.canUndoPatch || ts.canRedoPatch) && (
                    <>
                      <div
                        role="group"
                        aria-label="修改历史"
                        style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}
                      >
                        <button
                          type="button"
                          style={S.historyBtn}
                          className="bg-transparent transition-colors enabled:hover:bg-background-interactive disabled:cursor-default disabled:opacity-30"
                          disabled={!ts.canUndoPatch || isGenerating}
                          title="撤销局部修改"
                          aria-label="撤销"
                          onClick={() => {
                            const id = currentSessionIdRef.current
                            if (id)
                              void directEditor
                                .flush()
                                .then(() => getDesignSessionClient().patchHistory(id, "undo"))
                                .catch((error) => showToast(String(error)))
                          }}
                        >
                          <Undo2 size={16} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          style={S.historyBtn}
                          className="bg-transparent transition-colors enabled:hover:bg-background-interactive disabled:cursor-default disabled:opacity-30"
                          disabled={!ts.canRedoPatch || isGenerating}
                          title="重做局部修改"
                          aria-label="重做"
                          onClick={() => {
                            const id = currentSessionIdRef.current
                            if (id)
                              void directEditor
                                .flush()
                                .then(() => getDesignSessionClient().patchHistory(id, "redo"))
                                .catch((error) => showToast(String(error)))
                          }}
                        >
                          <Redo2 size={16} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                      </div>
                      <div style={S.tweaksDivider} />
                    </>
                  )}
                  <TweaksBtn
                    label={`注释历史${ts.annotationHistory?.length ? ` (${ts.annotationHistory.length})` : ""}`}
                    icon={<CommentIcon active={false} />}
                    active={annotationHistorySession === currentSessionId}
                    onClick={() => setAnnotationHistorySession(currentSessionId)}
                  />
                  <div style={S.tweaksDivider} />
                  {/* Zoom */}
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <button onClick={() => setZoom((z) => Math.max(25, z - 25))} style={S.zoomBtn}>
                      −
                    </button>
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 500,
                        color: "var(--foreground)",
                        minWidth: 36,
                        textAlign: "center"
                      }}
                    >
                      {zoom}%
                    </span>
                    <button onClick={() => setZoom((z) => Math.min(200, z + 25))} style={S.zoomBtn}>
                      +
                    </button>
                  </div>
                  <div style={S.tweaksDivider} />
                  <button
                    style={S.canvasActionBtn}
                    onClick={() => {
                      void handleExportDesign(ts)
                    }}
                  >
                    ⬇ 导出
                  </button>
                </div>
              )}
            </div>

            {!!ts.draftPreview && (
              <div
                role="status"
                data-testid="design-progress"
                style={{
                  padding: "8px 16px",
                  fontSize: 12,
                  color: "var(--muted-foreground)",
                  background: "var(--background-secondary)",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  gap: 12,
                  alignItems: "center"
                }}
              >
                <span>
                  {ts.draftPreview.status === "incomplete"
                    ? "草稿未完成"
                    : ts.draftPreview.phase === "validating"
                      ? "正在检查页面"
                      : "正在生成页面"}
                  {ts.draftPreview.totalSections > 0
                    ? ` · ${ts.draftPreview.completedSections.length}/${ts.draftPreview.totalSections} 区块`
                    : ""}
                </span>
                {!!ts.html && (
                  <button
                    type="button"
                    style={{
                      padding: "3px 10px",
                      borderRadius: 6,
                      border: "1px solid var(--border-emphasis)",
                      background: "var(--background-elevated)",
                      color: "var(--foreground)",
                      fontSize: 12,
                      fontWeight: 500,
                      cursor: "pointer",
                      fontFamily: "inherit"
                    }}
                    onClick={() =>
                      setSavedVersionSelection({
                        sessionId: currentSessionId,
                        runId: ts.draftPreview?.runId,
                        show: !showSavedVersion
                      })
                    }
                  >
                    {showSavedVersion ? "查看生成草稿" : "查看已定稿版本"}
                  </button>
                )}
              </div>
            )}
            {!!ts.patchStatus && (
              <div
                role="status"
                data-testid="design-patch-status"
                style={{
                  padding: "8px 16px",
                  fontSize: 12,
                  background: "var(--background)",
                  color: "var(--foreground)",
                  borderInlineStart: "3px solid var(--status-warning)"
                }}
              >
                {ts.patchStatus.message}
              </div>
            )}
            {annotationHistorySession && annotationHistorySession === currentSessionId && (
              <DesignAnnotationHistory
                entries={ts.annotationHistory ?? []}
                onClose={() => setAnnotationHistorySession(null)}
              />
            )}
            {/* Canvas Content */}
            <div style={S.canvas}>
              {isGenerating && !hasPreviewContent ? (
                <DesignGenerationWaiting
                  key={`${currentSessionId}:${ts.generationMetrics?.startedAt ?? ""}`}
                  metrics={ts.generationMetrics}
                  pendingApproval={!!ts.pendingApproval}
                  onCancel={handleCancel}
                />
              ) : visibleHtml ? (
                (() => {
                  // Resolve which HTML to show: active variation or full HTML
                  const displayHtml = visibleDraft
                    ? visibleDraft.html
                    : ts.activeVariationId
                      ? (ts.variations.find((v) => v.id === ts.activeVariationId)?.html ?? ts.html)
                      : ts.html
                  const activeVar = ts.variations.find((v) => v.id === ts.activeVariationId)
                  const varColor =
                    ts.activeVariationId === "a"
                      ? "#3b82f6"
                      : ts.activeVariationId === "b"
                        ? "#8b5cf6"
                        : ts.activeVariationId === "c"
                          ? "#f59e0b"
                          : undefined
                  const iframeDoc = activeAssetPreview
                    ? null
                    : (iframeRef.current?.contentDocument ?? null)
                  const viewport = getDesignPreviewViewportStyle(zoom)
                  // Region numbers must match buildDrawPrompt's "[区域 N]" labels, so this uses
                  // the same filter and ordering the prompt does.
                  const regionNumberByStroke = new Map<string, number>()
                  ts.drawStrokes
                    .filter((stroke) => stroke.points.length > 0)
                    .forEach((stroke, index) => regionNumberByStroke.set(stroke.id, index + 1))
                  const resolvedDrawStrokes: ResolvedDrawStroke[] = ts.drawStrokes.map((stroke) => {
                    if (activeAssetPreview) {
                      const entry = resolvedAnnotations?.strokes.find((s) => s.id === stroke.id)
                      return {
                        ...stroke,
                        resolvedPoints: entry?.points ?? stroke.points,
                        orphaned: Boolean(stroke.anchor && (entry ? entry.orphaned : false)),
                        regionIndex: regionNumberByStroke.get(stroke.id)
                      }
                    }
                    const resolvedPoints = resolveAnchoredStrokePoints(iframeDoc, stroke)
                    return {
                      ...stroke,
                      resolvedPoints,
                      orphaned: Boolean(stroke.anchor && resolvedPoints === stroke.points),
                      regionIndex: regionNumberByStroke.get(stroke.id)
                    }
                  })
                  const resolvedDrawNotes: ResolvedDrawNote[] = ts.drawNotes.map((note) => {
                    if (activeAssetPreview) {
                      const entry = resolvedAnnotations?.notes.find((n) => n.id === note.id)
                      return {
                        ...note,
                        resolvedPoint: entry?.point ?? undefined,
                        orphaned: Boolean(note.anchor && (entry ? entry.orphaned : false)),
                        regionIndex: note.strokeId
                          ? regionNumberByStroke.get(note.strokeId)
                          : undefined
                      }
                    }
                    const resolvedPoint =
                      resolveAnchorPagePoint(iframeDoc, note.anchor) ?? undefined
                    return {
                      ...note,
                      resolvedPoint,
                      orphaned: Boolean(note.anchor && !resolvedPoint),
                      regionIndex: note.strokeId
                        ? regionNumberByStroke.get(note.strokeId)
                        : undefined
                    }
                  })
                  const draftDrawEntry = activeAssetPreview
                    ? resolvedAnnotations?.draftDrawNote
                    : undefined
                  const draftDrawPoint = activeAssetPreview
                    ? (draftDrawEntry?.point ?? null)
                    : resolveAnchorPagePoint(iframeDoc, ts.draftDrawNote?.anchor)
                  const resolvedDraftDrawNote: ResolvedDraftDrawNote | null = ts.draftDrawNote
                    ? {
                        ...ts.draftDrawNote,
                        resolvedPoint: draftDrawPoint ?? undefined,
                        orphaned: Boolean(
                          ts.draftDrawNote.anchor &&
                          (activeAssetPreview ? Boolean(draftDrawEntry?.orphaned) : !draftDrawPoint)
                        ),
                        regionIndex: ts.draftDrawNote.strokeId
                          ? regionNumberByStroke.get(ts.draftDrawNote.strokeId)
                          : undefined
                      }
                    : null

                  return (
                    <div
                      style={{
                        position: "absolute",
                        inset: 0,
                        display: "flex",
                        flexDirection: "row"
                      }}
                    >
                      <div
                        ref={setCanvasContainer}
                        data-testid="design-preview-viewport"
                        style={{ position: "relative", flex: 1, minWidth: 0, height: "100%" }}
                        onClick={() => {
                          if (ts.activeCommentId) updateTs(activeTabId, { activeCommentId: null })
                        }}
                      >
                        {/* Reauthorization banner for pre-upgrade external workspace files */}
                        {deniedPreviewPath && (
                          <div
                            style={{
                              position: "relative",
                              zIndex: 12,
                              display: "flex",
                              alignItems: "center",
                              gap: 10,
                              padding: "8px 16px",
                              background:
                                "color-mix(in srgb, var(--status-warning) 16%, var(--background-elevated))",
                              borderBottom:
                                "1px solid color-mix(in srgb, var(--status-warning) 40%, var(--border))",
                              color: "var(--foreground)",
                              fontSize: 12
                            }}
                          >
                            <span
                              style={{
                                flex: 1,
                                minWidth: 0,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap"
                              }}
                            >
                              需要重新授权外部工作区读取权限以加载设计资源：
                              {getPathName(deniedPreviewPath)}
                            </span>
                            <button
                              type="button"
                              disabled={reauthorizingPreview}
                              onClick={() => {
                                const target = deniedPreviewPath
                                if (!target) return
                                const clickedSessionId = currentSessionIdRef.current
                                const clickedArtifactPath = ts.artifactPath ?? ""
                                setReauthorizingPreview(true)
                                void window.api.file
                                  .reauthorizePath({
                                    targetPath: target,
                                    kind: "directory",
                                    defaultPath: workspacePath || undefined
                                  })
                                  .then(async (result) => {
                                    if (result.canceled) return
                                    if (!result.success) {
                                      showToast(result.error || "重新授权工作区读取失败")
                                      return
                                    }
                                    const client = getDesignSessionClient()
                                    const initialCommitted = clickedSessionId
                                      ? client.get(clickedSessionId)?.state
                                      : undefined
                                    const initialArtifactPath =
                                      initialCommitted?.artifactPath ?? clickedArtifactPath
                                    invalidatePreparedDesignPreview(
                                      initialArtifactPath || undefined
                                    )
                                    if (currentSessionIdRef.current !== clickedSessionId) {
                                      showToast("工作区读取授权已恢复")
                                      return
                                    }
                                    setDeniedPreviewPath(null)
                                    setPreviewReauthNonce((n) => n + 1)
                                    if (clickedSessionId && initialCommitted) {
                                      const raw = initialCommitted.html
                                      if (
                                        raw &&
                                        !(
                                          initialCommitted.artifactPackage ||
                                          initialCommitted.assetBackedPreview
                                        )
                                      ) {
                                        const reuseCapture =
                                          initialCommitted.sourceInfo?.kind === "import_url" &&
                                          initialCommitted.appliedPatch?.mode === "live"
                                        const hydratedHtml = await prepareDesignPreview(
                                          raw,
                                          initialCommitted.artifactPath ?? "",
                                          reuseCapture,
                                          {
                                            onAccessDenied: (p) => {
                                              if (
                                                currentSessionIdRef.current === clickedSessionId
                                              ) {
                                                setDeniedPreviewPath((prev) => prev ?? p)
                                              }
                                            }
                                          }
                                        )
                                        const latestCommitted = client.get(clickedSessionId)?.state
                                        if (
                                          currentSessionIdRef.current === clickedSessionId &&
                                          latestCommitted &&
                                          !(
                                            latestCommitted.artifactPackage ||
                                            latestCommitted.assetBackedPreview
                                          ) &&
                                          latestCommitted.html === raw &&
                                          (latestCommitted.artifactPath ?? "") ===
                                            (initialCommitted.artifactPath ?? "")
                                        ) {
                                          const latestTab =
                                            tabStatesRef.current[SINGLE_DESIGN_TAB_ID] ??
                                            makeTabState()
                                          const nextTab = hydrateTabStateHtml(
                                            {
                                              ...latestTab,
                                              artifactRevision: latestCommitted.artifactRevision,
                                              appliedPatch: latestCommitted.appliedPatch
                                            },
                                            hydratedHtml
                                          )
                                          nextTab.draftPreview =
                                            latestCommitted.draftPreview ?? null
                                          nextTab.tweaks = latestCommitted.tweaks
                                          if (latestCommitted.variations?.length) {
                                            nextTab.variations = latestCommitted.variations
                                          }
                                          tabStatesRef.current = { [SINGLE_DESIGN_TAB_ID]: nextTab }
                                          setTabStates(tabStatesRef.current)
                                        }
                                      }
                                    }
                                    showToast("工作区读取授权已恢复")
                                  })
                                  .catch((err) => {
                                    showToast(
                                      err instanceof Error ? err.message : "重新授权工作区读取失败"
                                    )
                                  })
                                  .finally(() => setReauthorizingPreview(false))
                              }}
                              style={{
                                padding: "3px 10px",
                                fontSize: 12,
                                fontWeight: 600,
                                background: "var(--background-elevated)",
                                border:
                                  "1px solid color-mix(in srgb, var(--status-warning) 45%, var(--border))",
                                borderRadius: 6,
                                color: "var(--foreground)",
                                cursor: reauthorizingPreview ? "default" : "pointer",
                                flexShrink: 0
                              }}
                            >
                              {reauthorizingPreview ? "授权中…" : "重新授权工作区读取"}
                            </button>
                          </div>
                        )}
                        {/* Iteration in-progress banner */}
                        {isGenerating && (
                          <div
                            style={{
                              position: "absolute",
                              top: 0,
                              left: 0,
                              right: 0,
                              zIndex: 10,
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              padding: "8px 16px",
                              background:
                                "color-mix(in srgb, var(--background-elevated) 92%, transparent)",
                              borderBottom: "1px solid var(--border)",
                              backdropFilter: "blur(6px)",
                              color: "var(--foreground)",
                              fontSize: 13,
                              fontWeight: 500
                            }}
                          >
                            <PulsingDot />
                            <span>正在更新设计…下方显示上一版</span>
                            <button
                              onClick={handleCancel}
                              style={{
                                marginLeft: "auto",
                                padding: "3px 12px",
                                fontSize: 12,
                                fontWeight: 600,
                                background: "var(--background-secondary)",
                                border: "1px solid var(--border-emphasis)",
                                borderRadius: 6,
                                color: "var(--foreground)",
                                cursor: "pointer"
                              }}
                            >
                              停止
                            </button>
                          </div>
                        )}
                        {/* Active variation label badge */}
                        {activeVar && !isGenerating && (
                          <div
                            style={{
                              position: "absolute",
                              top: 12,
                              right: 16,
                              zIndex: 5,
                              padding: "4px 12px",
                              borderRadius: 999,
                              fontSize: 12,
                              fontWeight: 600,
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              background: "var(--foreground)",
                              color: "var(--background)",
                              boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
                              pointerEvents: "none"
                            }}
                          >
                            {varColor && (
                              <span
                                aria-hidden="true"
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: "50%",
                                  background: varColor
                                }}
                              />
                            )}
                            {activeVar.label}
                          </div>
                        )}
                        {/* Scroll wrapper — overflow lives here so the iframe's height: 100% resolves
                        against the canvas container (which has explicit height: "100%") rather than
                        an overflow:auto ancestor (which breaks CSS % height resolution in Chromium). */}
                        <div
                          ref={previewScrollRef}
                          style={{ position: "absolute", inset: 0, overflow: "auto" }}
                          onScroll={() => updatePreviewScrollState()}
                        >
                          <div
                            style={{
                              position: "relative",
                              width: "100%",
                              height: "100%",
                              minWidth: "100%",
                              minHeight: "100%"
                            }}
                          >
                            {(!ticketBacked || activeAssetPreview) && (
                              <DesignPreviewFrame
                                frameRef={iframeRef}
                                scopeId={`${currentSessionId}:${ts.activeVariationId ?? "all"}:${ts.reloadKey}`}
                                html={displayHtml}
                                draft={visibleDraft}
                                tweaks={tweakEditor.state}
                                appliedPatch={ts.appliedPatch}
                                artifactRevision={ts.artifactRevision ?? 0}
                                assetPreview={activeAssetPreview}
                                transientNavigation={
                                  target.kind === "session" ? target.transientNavigation : undefined
                                }
                                reauthNonce={previewReauthNonce}
                                onAccessDenied={(deniedPath) => {
                                  if (currentSessionIdRef.current === currentSessionId) {
                                    setDeniedPreviewPath((prev) => prev ?? deniedPath)
                                  }
                                }}
                                onAssetResync={() =>
                                  visibleDraft
                                    ? setDraftTicketNonce((n) => n + 1)
                                    : setAssetTicketNonce((n) => n + 1)
                                }
                                initialScroll={{ x: ts.iframeScrollX, y: ts.iframeScrollY }}
                                onVisible={(runId, revision, visibleHtml) => {
                                  if (
                                    !visibleDraft &&
                                    visibleHtml &&
                                    !activeAssetPreviewRef.current
                                  ) {
                                    commitPreparedDesignPreview(visibleHtml)
                                  }
                                  const id = currentSessionIdRef.current
                                  if (id)
                                    getDesignSessionClient().previewVisible(id, runId, revision)
                                }}
                                style={{
                                  display: "block",
                                  position: "absolute",
                                  left: 0,
                                  top: 0,
                                  border: "none",
                                  transformOrigin: "top left",
                                  transform: `scale(${zoom / 100})`,
                                  width: viewport.width,
                                  height: viewport.height,
                                  // Comment + Edit modes need pointer events (scripts handle clicks via postMessage)
                                  pointerEvents:
                                    activeMode === null ||
                                    activeMode === "comment" ||
                                    activeMode === "edit" ||
                                    activeMode === "move"
                                      ? "auto"
                                      : "none"
                                }}
                                onLoad={(isDraft, loadedHtml) => {
                                  setPreviewLoad((n) => n + 1)
                                  if (!isDraft && loadedHtml && !activeAssetPreviewRef.current) {
                                    commitPreparedDesignPreview(loadedHtml)
                                  }
                                  directEditor.onLoad()
                                  if (activeAssetPreviewRef.current) {
                                    if (!isDraft) {
                                      updateLocalUi({ selectedElement: null })
                                    }
                                    return
                                  }
                                  // Block link/form navigation so clicks inside the preview
                                  // never navigate the iframe away from the design
                                  injectIntoIframe(
                                    iframeRef.current,
                                    DESIGN_PREVIEW_NAVIGATION_SCRIPT
                                  )
                                  // Always inject scroll tracker so pins stay anchored to content
                                  injectIntoIframe(iframeRef.current, SCROLL_INJECT)
                                  if (isDraft) return
                                  // Reset scroll state — new iframe always starts at (0, 0)
                                  updateLocalUi({
                                    iframeScrollX: 0,
                                    iframeScrollY: 0,
                                    iframeContentWidth: 0,
                                    iframeContentHeight: 0,
                                    selectedElement: null
                                  })
                                  if (previewScrollRef.current) {
                                    previewScrollRef.current.scrollLeft = 0
                                    previewScrollRef.current.scrollTop = 0
                                  }
                                  // Re-inject mode scripts after iframe reloads (variation switch, etc.)
                                  if (activeMode === "comment")
                                    injectIntoIframe(iframeRef.current, COMMENT_INJECT)
                                  if (
                                    activeMode === "edit" &&
                                    !window.api.design.sessions.inspectEditable
                                  )
                                    injectIntoIframe(iframeRef.current, EDIT_SELECT_INJECT)
                                }}
                              />
                            )}
                          </div>
                        </div>
                        {(activeMode === "draw" ||
                          ts.drawStrokes.length > 0 ||
                          ts.drawNotes.length > 0) && (
                          <DrawLayer
                            key={activeMode === "draw" ? "draw-active" : "draw-idle"}
                            active={activeMode === "draw"}
                            mode={ts.drawToolMode}
                            strokes={resolvedDrawStrokes}
                            notes={resolvedDrawNotes}
                            draftNote={resolvedDraftDrawNote}
                            zoom={zoom}
                            scrollX={ts.iframeScrollX}
                            scrollY={ts.iframeScrollY}
                            onStrokeComplete={handleDrawStrokeComplete}
                            onNoteDraft={handleDrawNoteDraft}
                            onNoteSubmit={handleDrawNoteSubmit}
                            onNoteCancel={handleDrawNoteCancel}
                            onWheelScroll={handleDrawWheel}
                          />
                        )}

                        {activeMode === "draw" && (
                          <DrawActionBar
                            mode={ts.drawToolMode}
                            count={ts.drawStrokes.length + ts.drawNotes.length}
                            onModeChange={handleDrawToolModeChange}
                            onClose={() => setActiveMode(null)}
                            onUndo={handleUndoDrawStroke}
                            onClear={handleClearDrawStrokes}
                            onSend={handleSendDrawStrokes}
                          />
                        )}
                        {/* ── Comment layer ── */}
                        {/* No click overlay needed — iframe script handles clicks via postMessage */}

                        {/* Existing comment pins — always visible while comment mode or there are comments */}
                        {(activeMode === "comment" || ts.comments.length > 0) &&
                          (() => {
                            const zf = zoom / 100
                            const cw = previewSize.width
                            const ch = previewSize.height
                            return ts.comments.map((c, i) => {
                              const anchoredPoint = activeAssetPreview
                                ? (resolvedAnnotations?.comments.find((item) => item.id === c.id)
                                    ?.point ?? null)
                                : resolveAnchorPagePoint(iframeDoc, c.anchor)
                              const pageX = anchoredPoint?.x ?? c.pageX
                              const pageY = anchoredPoint?.y ?? c.pageY
                              // Convert document-absolute coords to current canvas-relative % via scroll offset
                              const pinLeft = (((pageX - ts.iframeScrollX) * zf) / cw) * 100
                              const pinTop = (((pageY - ts.iframeScrollY) * zf) / ch) * 100
                              // Hide pins that have scrolled out of the visible canvas area
                              const inView =
                                pinLeft > -6 && pinLeft < 106 && pinTop > -6 && pinTop < 106
                              if (!inView) return null
                              return (
                                <CommentPin
                                  key={c.id}
                                  comment={c}
                                  index={i + 1}
                                  pinLeft={pinLeft}
                                  pinTop={pinTop}
                                  viewportWidth={cw}
                                  viewportHeight={ch}
                                  isActive={ts.activeCommentId === c.id}
                                  onToggle={() =>
                                    updateTs(activeTabId, {
                                      activeCommentId: ts.activeCommentId === c.id ? null : c.id,
                                      draftComment: null
                                    })
                                  }
                                  onSend={(text) => handleSendComment(c.id, text)}
                                  onImportPageAssets={
                                    ts.artifactPath && !isGenerating && !attachmentLoading
                                      ? () => void importPageAssets({ commentId: c.id })
                                      : undefined
                                  }
                                  onChangePageAssets={(pageAssets) =>
                                    updateTs(activeTabId, (prev) => ({
                                      comments: prev.comments.map((item) =>
                                        item.id === c.id ? { ...item, pageAssets } : item
                                      )
                                    }))
                                  }
                                  onEdit={(newText) => handleEditComment(c.id, newText)}
                                />
                              )
                            })
                          })()}

                        {/* Draft comment input — shown after clicking canvas */}
                        {ts.draftComment &&
                          (() => {
                            const zf = zoom / 100
                            const cw = previewSize.width
                            const ch = previewSize.height
                            const anchoredPoint = activeAssetPreview
                              ? (resolvedAnnotations?.draftComment?.point ?? null)
                              : resolveAnchorPagePoint(iframeDoc, ts.draftComment.anchor)
                            const pageX = anchoredPoint?.x ?? ts.draftComment.pageX
                            const pageY = anchoredPoint?.y ?? ts.draftComment.pageY
                            const draftLeft = Math.min(
                              95,
                              Math.max(2, (((pageX - ts.iframeScrollX) * zf) / cw) * 100)
                            )
                            const draftTop = Math.min(
                              95,
                              Math.max(2, (((pageY - ts.iframeScrollY) * zf) / ch) * 100)
                            )
                            return (
                              <CommentDraftInput
                                x={draftLeft}
                                y={draftTop}
                                viewportWidth={cw}
                                viewportHeight={ch}
                                elementDesc={ts.draftComment.elementDesc}
                                pageAssets={ts.draftComment.pageAssets}
                                onImportPageAssets={
                                  ts.artifactPath && !isGenerating && !attachmentLoading
                                    ? () => void importPageAssets({ draft: ts.draftComment! })
                                    : undefined
                                }
                                onChangePageAssets={(pageAssets) =>
                                  updateTs(activeTabId, (prev) =>
                                    prev.draftComment
                                      ? { draftComment: { ...prev.draftComment, pageAssets } }
                                      : {}
                                  )
                                }
                                onSubmit={(text) => {
                                  if (!text.trim()) {
                                    updateTs(activeTabId, { draftComment: null })
                                    return
                                  }
                                  const newComment: CommentItem = {
                                    id: uuid(),
                                    pageX: ts.draftComment!.pageX,
                                    pageY: ts.draftComment!.pageY,
                                    text: text.trim(),
                                    elementDesc: ts.draftComment!.elementDesc,
                                    anchor: ts.draftComment!.anchor,
                                    pageAssets: ts.draftComment!.pageAssets,
                                    createdAt: Date.now()
                                  }
                                  updateTs(activeTabId, (prev) => ({
                                    comments: [...prev.comments, newComment],
                                    draftComment: null,
                                    activeCommentId: newComment.id
                                  }))
                                }}
                                onSend={(text) => {
                                  if (!text.trim()) return
                                  const draft = ts.draftComment!
                                  handleSendDraftComment(text, draft.elementDesc)
                                }}
                                onCancel={() => updateTs(activeTabId, { draftComment: null })}
                              />
                            )
                          })()}

                        {/* Comment bottom bar: hint when empty, Apply bar when there are comments */}
                        {activeMode === "comment" && !ts.draftComment && (
                          <div
                            style={{
                              position: "absolute",
                              bottom: 20,
                              left: "50%",
                              transform: "translateX(-50%)",
                              display: "flex",
                              alignItems: "center",
                              gap: 10,
                              padding: ts.comments.length > 0 ? "8px 8px 8px 16px" : "6px 16px",
                              borderRadius: 999,
                              background: "var(--background-elevated)",
                              border: "1px solid var(--border)",
                              backdropFilter: "blur(8px)",
                              boxShadow: "0 4px 16px rgba(0,0,0,0.2)",
                              whiteSpace: "nowrap"
                            }}
                          >
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 500,
                                color: "var(--foreground)"
                              }}
                            >
                              {ts.comments.length === 0
                                ? "点击元素添加批注"
                                : ts.comments.length === 1
                                  ? "1 条批注已保存"
                                  : `${ts.comments.length} 条批注已保存`}
                            </span>
                            {ts.comments.length > 1 && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleApplyComments()
                                }}
                                style={{
                                  padding: "5px 14px",
                                  borderRadius: 999,
                                  background: "var(--foreground)",
                                  border: "none",
                                  fontSize: 12,
                                  fontWeight: 700,
                                  color: "var(--background)",
                                  cursor: "pointer",
                                  fontFamily: "inherit"
                                }}
                              >
                                发送全部 →
                              </button>
                            )}
                          </div>
                        )}

                        {/* Floating Tweaks Panel — bottom-right variation switcher */}
                        {ts.variations.length > 0 && !isGenerating && (
                          <TweaksFloatingPanel
                            variations={ts.variations}
                            activeId={ts.activeVariationId}
                            position={ts.variationPanelPosition}
                            onPositionChange={(position) =>
                              updateTs(activeTabId, { variationPanelPosition: position })
                            }
                            onSelect={(id) =>
                              updateTs(activeTabId, { activeVariationId: id, rightTab: "design" })
                            }
                          />
                        )}
                      </div>

                      {tweaksOn &&
                        tweakEditor.state &&
                        activeMode !== "edit" &&
                        activeMode !== "move" && (
                          <TweaksParameterPanel
                            state={tweakEditor.state}
                            disabled={
                              visibleDraft?.phase === "validating" ||
                              ts.patchStatus?.phase === "validating" ||
                              (isGenerating && !visibleDraft && !ts.patchStatus)
                            }
                            availableKeys={
                              visibleDraft
                                ? readyTweakKeys(visibleDraft.html, tweakEditor.state.declaration)
                                : undefined
                            }
                            error={tweakEditor.error}
                            unsaved={tweakEditor.unsaved}
                            onChange={tweakEditor.change}
                            onCommit={() => {
                              void tweakEditor.flush().catch(() => undefined)
                            }}
                            onCommand={(operation, key) => {
                              void tweakEditor.command(operation, key).catch(() => undefined)
                            }}
                          />
                        )}
                      {/* ── Right Properties Panel (Edit mode) ── */}
                      {activeMode === "edit" && (
                        <ElementPropsPanel
                          key={ts.selectedElement?.edId ?? "none"}
                          selectedElement={ts.selectedElement}
                          onTextEdit={directEditor.editSelected}
                          onDelete={directEditor.deleteSelected}
                          onInsertImage={
                            directEditor.canInsertImage && ts.artifactPath
                              ? (placement) =>
                                  void directEditor.editImage("insert_image", placement)
                              : undefined
                          }
                          onReplaceImage={
                            directEditor.canReplaceImage && ts.artifactPath
                              ? () => void directEditor.editImage("replace_image")
                              : undefined
                          }
                          onStyleChange={handleEditStyleChange}
                        />
                      )}
                    </div>
                  )
                })()
              ) : (
                <div style={S.canvasEmpty}>
                  <p style={S.canvasEmptyText}>生成的设计将在此展示</p>
                </div>
              )}
            </div>
          </div>
        )}
      </DesignWorkspaceLayout>
      {constraintsSessionId && constraintsSessionId === currentSessionId && (
        <DesignSystemConstraintsDialog
          key={constraintsSessionId}
          sessionId={constraintsSessionId}
          trigger={settingsTrigger}
          onClose={() => setConstraintsSessionId(null)}
        />
      )}
      {currentSessionId &&
        approvalPresentation.activeReview &&
        !approvalPresentation.activeReview.committed &&
        (() => {
          const review = approvalPresentation.activeReview
          return (
            <AgentGitCommitDialog
              key={review.reviewId}
              open
              threadId={currentSessionId}
              designReviewId={review.reviewId}
              workspacePath={review.workspacePath}
              commitBindingVersion={review.bindingVersion}
              suggestedMessage={review.message}
              suggestedFilePaths={review.files}
              suggestedFileBasePath={review.worktreePath}
              suggestedGitRepositories={review.repositories}
              suggestedGitWorktreePath={review.worktreePath}
              suggestedFileSelectionSource="pathspec"
              onNoEligibleFiles={showToast}
              onCancel={approvalPresentation.dismissReview}
              onCommitted={({ success }) => {
                if (!success) return
                if (review.requestId) {
                  approvalPresentation.markCommitPublished()
                  void approvalPresentation.decide("approve", review.reviewId)
                } else {
                  approvalPresentation.dismissReview()
                  showToast("设计产物已提交")
                }
              }}
            />
          )
        })()}
    </div>
  )
}

// ─────────────────────────────────────────────────────────
// Utility
// ─────────────────────────────────────────────────────────

function downloadHtml(html: string, metadata?: DesignArtifactMetadata | null, fileName = "design") {
  const metadataScript = metadata
    ? `\n<script type="application/design-artifact+json">${JSON.stringify({ ...metadata, exportedAt: new Date().toISOString() }).replace(/<\/script/gi, "<\\/script")}</script>`
    : ""
  const output = metadataScript
    ? /<\/body>/i.test(html)
      ? html.replace(/<\/body>/i, `${metadataScript}\n</body>`)
      : `${html}${metadataScript}`
    : html
  const blob = new Blob([output], { type: "text/html" })
  downloadBlob(blob, getExportFileName(fileName, "html"), "text/html")
}

function getExportFileName(name: string, extension: "html" | "zip"): string {
  const baseName = name
    .trim()
    .replace(/[<>:"/\\|?*]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/[.]+$/g, "")
    .slice(0, 80)
  const safeName = baseName || "design"
  return safeName.toLowerCase().endsWith(`.${extension}`) ? safeName : `${safeName}.${extension}`
}

function downloadBlob(data: BlobPart, filename: string, type: string) {
  const blob = data instanceof Blob ? data : new Blob([data], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}
