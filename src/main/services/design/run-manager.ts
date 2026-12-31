import type { DesignRequirementOrigin } from "../../../shared/requirement-design-source"
import {
  DEFAULT_DESIGN_SESSION_SETTINGS,
  type DesignSessionSettingsPatch
} from "../../../shared/managed-design-session"
import type { DesignModeTelemetry } from "./design-mode-telemetry"
import { validateDesignTitle } from "../../../shared/design-title"
import type { DesignSessionRenameRequest } from "../../../shared/managed-design-session"
import type { CanvasCommit } from "./session-store"
import { classifyDesignContextError, DesignContextError } from "./context-meter"
import { canvasTextPrefix } from "./canvas/context-documents"
import type { ResolvedDesignPageAsset } from "../../../shared/design-assets"
import {
  DESIGN_LIGHT_UI_FIELDS,
  isDesignUiPatch,
  type DesignUiPatch
} from "../../../shared/design-ui-patch"
import { createHash, randomUUID } from "node:crypto"
import type { DesignAnnotationHistoryEntry, DesignQuestionRound } from "../../../renderer/src/components/design/types"
import {
  designCreationKey,
  initialDesignSettings,
  validateDesignSettingsPatch,
  type DesignCreationOptions,
  type DesignGroupCreateRequest,
  type DesignGroupDefaults,
  type DesignGroupPromoteRequest,
  type DesignGroupsChanged,
  type DesignGroupSummary,
  makeDesignAgentThreadId,
  DESIGN_UI_FIELDS,
  appendDesignExecutionEvent,
  asDesignModelRetryState,
  createDesignProgressNormalizer,
  normalizeQuestionDef,
  buildNewDesignPrompt,
  buildDesignDraftResumePrompt,
  createDesignState,
  designVectorConstraint,
  type DesignBrief,
  type DesignBriefAnswer,
  type DesignBriefConfirmation,
  type DesignOutputMode,
  type DesignRunRequest,
  type DesignRunEvent,
  type DesignSessionSnapshot,
  type DesignSessionSeed,
  type DesignSessionChange,
  type TabState,
  type SessionMeta
} from "../../../shared/managed-design-session"
import type { DesignArtifactPackageRef } from "../../../shared/design-package"
import type { DesignPageRole } from "../../../shared/design-group-route"
import type {
  DesignArtifactMetadata,
  DesignSourceInfo
} from "../../../renderer/src/components/design/types"
import type {
  DesignPlacementChange,
  DesignSessionStore,
  DesignSessionSummary,
  DesignPatchJournal,
  DesignEditReceipt
} from "./session-store"
import type { DesignChangeHistory } from "./session-store"
import { summarizeHtmlChange } from "./html-change-summary"
import type { DirectEditCandidate } from "./direct-edit"
import {
  parseDesignEditCommand,
  serializeDesignEditCommand,
  type DesignEditCommand,
  type DesignEditableDocument
} from "../../../shared/design-edit"
import { sourceHash, verifyDesignPatchDependencies } from "./document-source"
import {
  CAPTURE_FRAME_ATTRIBUTE,
  frameNodeId,
  splitFrameNodeId
} from "../../../shared/design-captured-frame"
import {
  editableCapturePath,
  readCapturedFrames,
  updateCapturedFrames
} from "./captured-frame-source"
import { inspectDesignDocument, type DesignDraftPreview } from "../../../shared/design-progressive"
import { DesignLiveOutputTracker } from "../../../shared/design-live-output"
import {
  compareDesignSessionPosition,
  withDesignSessionOrder
} from "../../../shared/design-session-order"
import {
  isSingleDesignVariant,
  designVariantPolicyIssue,
  SINGLE_DESIGN_VARIANT_PROMPT
} from "../../../shared/design-variation-policy"
import {
  readTweakDeclaration,
  reconcileTweaks,
  editTweaks,
  materializeTweaks,
  readyTweakKeys,
  effectiveTweaks,
  type DesignTweakCommand
} from "../../../shared/design-tweaks"

interface ActiveRun {
  id: string
  request: DesignRunRequest
  normalize: (token: string) => string
  output: DesignLiveOutputTracker
  pending: DesignRunEvent[]
  timer?: ReturnType<typeof setTimeout>
  snapshot?: DesignSessionSnapshot
  inputEdited?: boolean
  annotations?: DesignAnnotationHistoryEntry
  composerSnapshot?: Pick<TabState, "inputValue" | "attachedImage" | "attachedFiles" | "attachedPageAssets" | "attachedCanvasImages" | "codeContext" | "selectedSkill">
}

export type DirectEditRuntime = Pick<
  typeof import("./direct-edit"),
  "prepareEditableSource" | "inspectEditableSource" | "applyDirectEdit"
>

const MAX_CACHED_SESSIONS = 4
let directEditModulePromise: Promise<DirectEditRuntime> | null = null

function defaultLoadDirectEdit(): Promise<DirectEditRuntime> {
  directEditModulePromise ??= import("./direct-edit").catch((error) => {
    directEditModulePromise = null
    throw error
  })
  return directEditModulePromise
}

export interface DesignRunDependencies {
  telemetry?: DesignModeTelemetry
  cancelUserInputs?: (sessionId: string, runId: string, reason: string) => void
  resolvePageAssets?: (
    snapshot: DesignSessionSnapshot,
    assetIds: readonly string[]
  ) => Promise<ReadonlyMap<string, ResolvedDesignPageAsset>>
  recoverDraft?: (snapshot: DesignSessionSnapshot) => DesignDraftPreview | null
  validateRequest?: (request: DesignRunRequest) => void
  continueBrief?: (confirmation: DesignBriefConfirmation) => Promise<DesignSessionSnapshot>
  prepareCanvasDocuments?: (
    request: DesignRunRequest,
    snapshot: DesignSessionSnapshot
  ) => DesignRunRequest["canvasDocuments"]
  loadDirectEdit?: () => Promise<DirectEditRuntime>
  assertSessionAvailable?: (id: string) => void
  maxCachedSessions?: number
  validateDirectEdit?: (
    candidate: DirectEditCandidate,
    before: DesignSessionSnapshot
  ) => Promise<void>
  isMigrating?: (id: string) => boolean
  project?: (snapshot: DesignSessionSnapshot) => void
  execute: (
    request: DesignRunRequest,
    runId: string,
    emit: (event: DesignRunEvent) => void,
    snapshot: DesignSessionSnapshot
  ) => Promise<void>
  abort: (runId: string) => void
  finalize: (
    event: DesignRunEvent,
    request: DesignRunRequest,
    snapshot: DesignSessionSnapshot
  ) => DesignRunEvent
  publish: (change: DesignSessionChange) => void
  publishGroups?: (change: DesignGroupsChanged) => void
  canvasSettled?: (id: string) => void
  runSettled?: (id: string) => void
  beforeUserMutation?: (id: string, reason: string) => void
  afterSessionSaveInTransaction?: (snapshot: DesignSessionSnapshot, request?: DesignRunRequest) => void
  onRuntimeRestore?: () => void
  maxConcurrent?: number
}

const clone = <T>(value: T): T => structuredClone(value)
const busy = (state: TabState): boolean =>
  state.generationState === "generating" || state.generationState === "asking"

class DesignRunValidationError extends DesignContextError {
  constructor(cause: unknown) {
    super("entry_validation", cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

interface BriefTransition {
  brief?: DesignBrief
  confirmation?: DesignBriefConfirmation
  workspacePath?: string
  canvasCommit?: CanvasCommit
}

/** Owns runs even with zero subscribers. All mutations are serialized on the main event loop. */
export class DesignRunManager {
  private readonly maxCachedSessions: number
  private readonly summaries = new Map<string, DesignSessionSummary>()
  private readonly sessions = new Map<string, DesignSessionSnapshot>()
  private readonly committedInSession = new Set<string>()
  private readonly unpersistedErrorSessions = new Set<string>()
  private readonly active = new Map<string, ActiveRun>()
  private readonly executingSessions = new Map<string, Promise<void>>()
  private readonly runApprovals = new Map<
    string,
    Map<string, NonNullable<TabState["pendingApproval"]>>
  >()
  private readonly settlingCanvas = new Map<string, Promise<void>>()
  private readonly queue: Array<() => void> = []
  private executing = 0
  private readonly editing = new Set<string>()
  private lastSubmissionTime = 0
  private groupRevision = 0

  private emitTelemetry(action: () => void): void {
    try { action() } catch (error) {
      console.warn(`[DesignTelemetry] suppressed manager hook failure: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  constructor(
    private readonly store: DesignSessionStore,
    private readonly deps: DesignRunDependencies
  ) {
    this.maxCachedSessions = Math.max(1, deps.maxCachedSessions ?? MAX_CACHED_SESSIONS)
    for (const summary of store.listSummaries()) {
      const lastSubmitted = summary.meta.lastSubmittedAt
      if (typeof lastSubmitted === "number" && Number.isFinite(lastSubmitted)) {
        this.lastSubmissionTime = Math.max(this.lastSubmissionTime, lastSubmitted)
      }
      this.summaries.set(summary.id, summary)
      if (
        summary.activeRunId ||
        summary.generationState === "generating" ||
        summary.generationState === "asking"
      ) {
        try {
          const snapshot = store.get(summary.id)
          if (!snapshot) continue
          const next = this.normalizeLoadedSnapshot(clone(snapshot))
          const oldRun = next.activeRunId
          next.activeRunId = null
          next.state.generationState = "interrupted"
          next.state.pendingApproval = null
          next.state.pendingUserInput = null
          next.state.pendingUserInputs = []
          if (next.state.draftPreview) {
            next.state.draftPreview.status = "incomplete"
            next.state.draftPreview.phase = "sections"
          }
          for (const message of next.state.messages) message.isStreaming = false
          next.state.messages.push({
            id: randomUUID(),
            role: "assistant",
            content: "应用已退出，本次生成已中断。已保留生成记录，可以重试。"
          })
          this.commit(
            next,
            [{ type: "interrupted" }],
            undefined,
            oldRun ? { id: oldRun, status: "interrupted" } : undefined
          )
          if (oldRun) this.emitTelemetry(() => this.deps.telemetry?.runFinished({
            designSessionId: next.id,
            runId: oldRun,
            status: "interrupted",
            sessionKind: next.meta.kind,
            sourceKind: next.state.sourceInfo?.kind ?? next.state.requirementOrigin?.kind
          }))
        } catch (error) {
          console.warn(`[Design] Failed to recover interrupted session: ${summary.id}`, error)
        }
      }
    }
    this.replayProjections()
  }

  private loadDirectEdit(): Promise<DirectEditRuntime> {
    return this.deps.loadDirectEdit ? this.deps.loadDirectEdit() : defaultLoadDirectEdit()
  }

  private normalizeLoadedSnapshot(snapshot: DesignSessionSnapshot): DesignSessionSnapshot {
    snapshot.state.singleVariant = isSingleDesignVariant(snapshot.state, snapshot.meta)
    snapshot.state.artifactRevision ??= 0
    if (!this.committedInSession.has(snapshot.id)) {
      snapshot.state.patchStatus = null
      snapshot.state.liveOutput = null
    }
    snapshot.state.draftPreview ??= null
    snapshot.state.pendingUserInput ??= null
    snapshot.state.pendingUserInputs ??= snapshot.state.pendingUserInput
      ? [snapshot.state.pendingUserInput]
      : []
    if (!snapshot.state.pendingUserInput && snapshot.state.pendingUserInputs.length)
      snapshot.state.pendingUserInput = snapshot.state.pendingUserInputs[0]
    snapshot.state.readOnlyTurns ??= []
    snapshot.state.readOnlyTurns = snapshot.state.readOnlyTurns.slice(-6)
    if (snapshot.state.tweaks === undefined) {
      snapshot.state.tweaks =
        snapshot.state.artifactMetadata?.tweaks ??
        reconcileTweaks(readTweakDeclaration(snapshot.state.html))
    }
    return snapshot
  }

  private updateSummary(snapshot: DesignSessionSnapshot): void {
    this.summaries.set(snapshot.id, {
      id: snapshot.id,
      seq: snapshot.seq,
      meta: clone(snapshot.meta),
      workspacePath: snapshot.workspacePath,
      workspacePolicyVersion: snapshot.workspacePolicyVersion,
      activeRunId: snapshot.activeRunId,
      lastSeenSeq: snapshot.lastSeenSeq,
      generationState: snapshot.state.generationState,
      hasPendingApproval: Boolean(snapshot.state.pendingApproval)
    })
  }

  private touchCachedSession(id: string, snapshot: DesignSessionSnapshot): void {
    this.sessions.delete(id)
    this.sessions.set(id, snapshot)
  }

  private isPinned(id: string, keepPinnedId?: string): boolean {
    return (
      keepPinnedId === id ||
      this.active.has(id) ||
      this.editing.has(id) ||
      this.unpersistedErrorSessions.has(id)
    )
  }

  private trimCache(keepPinnedId?: string): void {
    if (this.sessions.size <= this.maxCachedSessions) return
    for (const candidateId of [...this.sessions.keys()]) {
      if (this.sessions.size <= this.maxCachedSessions) break
      if (this.isPinned(candidateId, keepPinnedId)) continue
      this.sessions.delete(candidateId)
    }
  }

  private ensureLoaded(id: string, keepPinnedId?: string): DesignSessionSnapshot {
    const cached = this.sessions.get(id)
    if (cached) {
      this.touchCachedSession(id, cached)
      return cached
    }
    if (!this.summaries.has(id)) throw new Error("设计会话不存在")
    const loaded = this.store.get(id)
    if (!loaded) {
      this.summaries.delete(id)
      throw new Error("设计会话不存在")
    }
    const normalized = this.normalizeLoadedSnapshot(loaded)
    this.updateSummary(normalized)
    this.touchCachedSession(id, normalized)
    this.trimCache(keepPinnedId ?? id)
    return normalized
  }

  listGroups(): DesignGroupsChanged {
    const groups = new Map<string, DesignGroupSummary>()
    for (const group of this.store.listGroups()) {
      groups.set(group.id, {
        ...group,
        childCount: 0,
        runningCount: 0,
        approvalCount: 0,
        unreadCount: 0,
        lastActivityAt: group.updatedAt
      })
    }
    for (const summary of this.summaries.values()) {
      const group = summary.meta.groupId && groups.get(summary.meta.groupId)
      if (!group) continue
      group.childCount++
      if (summary.hasPendingApproval) group.approvalCount++
      else if (
        summary.activeRunId ||
        summary.generationState === "generating" ||
        summary.generationState === "asking"
      )
        group.runningCount++
      if (summary.lastSeenSeq < (summary.meta.lastActivitySeq ?? 0)) group.unreadCount++
      group.lastActivityAt = Math.max(
        group.lastActivityAt,
        summary.meta.updatedAt ?? summary.meta.createdAt
      )
    }
    return { revision: this.groupRevision, groups: [...groups.values()] }
  }

  notifyGroupsChanged() {
    this.groupRevision++
    this.deps.publishGroups?.(this.listGroups())
  }

  private groupsChanged() {
    this.notifyGroupsChanged()
  }

  private applyPlacements(changes: DesignPlacementChange[]) {
    // Apply the entire transaction before observers can query either cache.
    const events: DesignSessionChange[] = []
    for (const { id, seq, ...membership } of changes) {
      const summary = this.summaries.get(id)
      if (!summary) continue
      const meta = { ...summary.meta, ...membership }
      this.summaries.set(id, { ...summary, seq, meta })
      const cached = this.sessions.get(id)
      if (cached) this.sessions.set(id, { ...cached, seq, meta: clone(meta) })
      events.push({ id, seq, baseSeq: summary.seq, metadataOnly: true, meta: clone(meta) })
    }
    for (const event of events) this.deps.publish(event)
  }

  createGroup(request: DesignGroupCreateRequest) {
    const group = this.store.createGroup(request)
    this.groupsChanged()
    return group
  }

  renameGroup(id: string, title: string, expectedTitle?: string) {
    const group = this.store.renameGroup(id, title, expectedTitle)
    this.groupsChanged()
    return group
  }

  setGroupDefaults(id: string, defaults: Partial<DesignGroupDefaults>) {
    const group = this.store.setGroupDefaults(id, defaults)
    this.groupsChanged()
    return group
  }

  setGroupPinned(id: string, pinned: boolean) {
    const group = this.store.setGroupPinned(id, pinned)
    this.groupsChanged()
    return group
  }

  reorderGroup(id: string, beforeId: string | null) {
    const group = this.store.reorderGroup(id, beforeId)
    this.groupsChanged()
    return group
  }

  promoteSessionToGroup(request: DesignGroupPromoteRequest) {
    const { group, changes } = this.store.promoteSessionToGroup(request)
    this.applyPlacements(changes)
    if (changes.length) this.groupsChanged()
    return group
  }

  setSessionGroup(id: string, groupId: string | null, expectedGroupId?: string | null) {
    this.applyPlacements(this.store.setSessionGroup(id, groupId, expectedGroupId))
    return this.getSummary(id).meta
  }

  reorderSession(id: string, beforeId: string | null) {
    this.applyPlacements(this.store.reorderSession(id, beforeId))
    return this.getSummary(id).meta
  }

  setSessionPinned(id: string, pinned: boolean) {
    this.applyPlacements(this.store.setSessionPinned(id, pinned))
    return this.getSummary(id).meta
  }

  dissolveGroup(id: string) {
    const changes = this.store.dissolveGroup(id)
    this.applyPlacements(changes)
    this.groupsChanged()
    return changes
  }

  deleteEmptyGroup(id: string) {
    const group = this.store.deleteEmptyGroup(id)
    this.groupsChanged()
    return group
  }

  list(): SessionMeta[] {
    return [...this.summaries.values()]
      .sort((a, b) => compareDesignSessionPosition(a.meta, b.meta))
      .map((summary) => ({
        ...summary.meta,
        generationState: summary.hasPendingApproval ? "waiting_approval" : summary.generationState,
        unread: summary.lastSeenSeq < (summary.meta.lastActivitySeq ?? 0)
      }))
  }

  getSummary(id: string): DesignSessionSummary {
    const summary = this.summaries.get(id)
    if (!summary) throw new Error("设计会话不存在")
    return clone(summary)
  }

  getGroup(id: string) {
    return this.store.getGroup(id)
  }

  updateSessionRoute(input: {
    sessionId: string
    routePath: string
    pageRole?: DesignPageRole
    expectedRevision?: number
  }) {
    const route = this.store.updateSessionRoute(input)
    const cached = this.sessions.get(input.sessionId)
    if (cached) this.sessions.set(input.sessionId, { ...cached, route: clone(route) })
    return route
  }

  get(id: string): DesignSessionSnapshot {
    return clone(this.ensureLoaded(id))
  }

  /** Returns the run request currently owning a session, when one exists. */
  getActiveRun(id: string): { id: string; request: DesignRunRequest } | null {
    const run = this.active.get(id)
    return run ? { id: run.id, request: clone(run.request) } : null
  }

  /** Check the main-process import origin without cloning the whole document for every asset. */
  capturePreviewPath(id: string): string | undefined {
    const { state, workspacePath } = this.ensureLoaded(id)
    if (state.canvas || state.requirementOrigin?.kind !== "webpage") return undefined
    return editableCapturePath(workspacePath, id, state.artifactPath)
  }

  assertNoPendingEdit(id: string): void {
    if (this.editing.has(id)) throw new Error("直接编辑正在保存，请稍后重试")
  }

  async inspectEditable(id: string): Promise<DesignEditableDocument> {
    this.deps.assertSessionAvailable?.(id)
    if (this.deps.isMigrating?.(id)) throw new Error("页面正在修改，请稍后编辑")
    const initial = this.get(id)
    if (initial.activeRunId || initial.state.draftPreview || this.editing.has(id))
      throw new Error("页面正在修改，请稍后编辑")
    if (!initial.state.html) throw new Error("没有可编辑的页面")
    const { prepareEditableSource, inspectEditableSource } = await this.loadDirectEdit()
    this.deps.assertSessionAvailable?.(id)
    if (this.deps.isMigrating?.(id)) throw new Error("页面正在修改，请稍后编辑")
    const next = this.get(id)
    if (next.activeRunId || next.state.draftPreview || this.editing.has(id))
      throw new Error("页面正在修改，请稍后编辑")
    if (!next.state.html) throw new Error("没有可编辑的页面")
    const html = prepareEditableSource(next.state.html)
    if (html !== next.state.html) {
      next.state.html = html
      next.state.artifactRevision = (next.state.artifactRevision ?? 0) + 1
      next.state.appliedPatch = {
        id: `identity-${randomUUID()}`,
        revision: next.state.artifactRevision,
        mode: "live",
        targetIds: [],
        summary: "编辑节点已就绪"
      }
      next.state.canUndoPatch = false
      next.state.canRedoPatch = false
      this.commit(next, [{ type: "editor_initialized" }])
      this.replayProjections()
    }
    const config = inspectEditableSource(html, next.state.artifactRevision ?? 0, next.state.tweaks)
    const frames = this.capturedFrames(next)
    for (const frame of frames.byId.values()) {
      if (!frame.editable) continue
      const child = inspectEditableSource(prepareEditableSource(frame.html), config.revision)
      for (const node of child.nodes)
        config.nodes.push({
          ...node,
          id: frameNodeId(frame.id, node.id),
          parentId: node.parentId && frameNodeId(frame.id, node.parentId)
        })
    }
    return config
  }

  private assertEditTargetCurrent(id: string, before: DesignSessionSnapshot): void {
    this.deps.assertSessionAvailable?.(id)
    if (this.deps.isMigrating?.(id)) throw new Error("校验期间页面或参数已变化，请重新提交")
    const current = this.ensureLoaded(id, id)
    if (
      current.activeRunId ||
      current.state.draftPreview ||
      (current.state.artifactRevision ?? 0) !== (before.state.artifactRevision ?? 0) ||
      (current.state.tweaks?.revision ?? 0) !== (before.state.tweaks?.revision ?? 0) ||
      current.state.html !== before.state.html ||
      current.workspacePath !== before.workspacePath ||
      (current.state.artifactPath ?? null) !== (before.state.artifactPath ?? null) ||
      JSON.stringify(current.state.artifactPackage ?? null) !==
        JSON.stringify(before.state.artifactPackage ?? null) ||
      JSON.stringify(current.state.sourceInfo ?? null) !==
        JSON.stringify(before.state.sourceInfo ?? null)
    ) {
      throw new Error("校验期间页面或参数已变化，请重新提交")
    }
  }

  private capturedFrames(snapshot: DesignSessionSnapshot) {
    return readCapturedFrames(
      snapshot.state.html,
      snapshot.state.sourceInfo?.kind === "import_url" &&
        snapshot.state.html.includes(CAPTURE_FRAME_ATTRIBUTE)
        ? editableCapturePath(snapshot.workspacePath, snapshot.id, snapshot.state.artifactPath)
        : undefined
    )
  }

  async edit(id: string, input: DesignEditCommand): Promise<DesignSessionSnapshot> {
    this.deps.assertSessionAvailable?.(id)
    if (this.deps.isMigrating?.(id)) throw new Error("页面正在修改，请稍后重试")
    const command = parseDesignEditCommand(input)
    const hash = sourceHash(serializeDesignEditCommand(command))
    const receipt = this.store.editReceipt(id, command.commandId)
    if (receipt) {
      if (receipt.hash !== hash) throw new Error("相同编辑命令不能使用不同内容")
      return this.get(id)
    }
    const before = this.get(id)
    if (before.activeRunId || before.state.draftPreview || this.editing.has(id))
      throw new Error("页面正在修改，请稍后重试")
    if ((before.state.artifactRevision ?? 0) !== command.baseRevision)
      throw new Error("页面版本已变化，请重新选择元素")
    if (
      command.baseTweakRevision !== undefined &&
      command.baseTweakRevision !== (before.state.tweaks?.revision ?? 0)
    )
      throw new Error("相关参数已变化，请重新选择文字")
    this.editing.add(id)
    try {
      const { prepareEditableSource, applyDirectEdit } = await this.loadDirectEdit()
      this.assertEditTargetCurrent(id, before)
      const frameId = splitFrameNodeId(command.operations[0].nodeId)?.frameId
      if (command.operations.some((op) => splitFrameNodeId(op.nodeId)?.frameId !== frameId))
        throw new Error("请分别编辑各个嵌入页面")
      const assetIds = [
        ...new Set(
          command.operations.flatMap((op) =>
            op.type === "insert_image" || op.type === "replace_image" ? [op.assetId] : []
          )
        )
      ]
      if (assetIds.length && frameId) throw new Error("嵌入页面暂不支持页面图片直接编辑")
      const resolvedAssets = assetIds.length
        ? await this.deps.resolvePageAssets?.(before, assetIds)
        : undefined
      this.assertEditTargetCurrent(id, before)
      let candidate: DirectEditCandidate
      if (frameId) {
        const frames = this.capturedFrames(before)
        const frame = frames.byId.get(frameId)
        if (!frame?.editable) throw new Error("此嵌入页面没有可编辑的源码")
        const child = applyDirectEdit(prepareEditableSource(frame.html), null, {
          ...command,
          variationId: null,
          operations: command.operations.map((op) => {
            const nodeId = splitFrameNodeId(op.nodeId)!.nodeId
            if (op.type !== "move_node") return { ...op, nodeId }
            const destination = splitFrameNodeId(op.targetId)
            if (destination?.frameId !== frameId) throw new Error("请在同一嵌入页面内拖动")
            return { ...op, nodeId, targetId: destination.nodeId }
          })
        })
        candidate = {
          ...child,
          html: updateCapturedFrames(
            before.state.html,
            frames.roots,
            new Map([[frameId, child.html]])
          ),
          targetIds: child.targetIds.map((id) => frameNodeId(frameId, id)),
          tweaks: before.state.tweaks ?? null,
          touchedTweaks: []
        }
      } else {
        candidate = applyDirectEdit(
          before.state.html,
          before.state.tweaks ?? null,
          command,
          resolvedAssets
        )
      }
      // Source/hash/CSS checks validate these gestures, including sibling-only
      // moves of code-free nodes. Avoid loading a hidden page and its network
      // resources for every drop; retain browser validation for other edits.
      const placementOnly =
        candidate.mode === "live" &&
        !candidate.touchedTweaks.length &&
        command.operations.every(
          (op) =>
            op.type === "move_node" ||
            (op.type === "set_style" &&
              Object.keys(op.declarations).length === 1 &&
              Object.hasOwn(op.declarations, "translate"))
        )
      if (!placementOnly) await this.deps.validateDirectEdit?.(candidate, before)
      this.assertEditTargetCurrent(id, before)
      const next = this.get(id)
      this.deps.beforeUserMutation?.(id, "direct edit")
      next.state.html = candidate.html
      if (candidate.pageImages?.length) {
        next.state.assetBackedPreview = true
        if (next.state.artifactMetadata) next.state.artifactMetadata.assetBackedPreview = true
      }
      next.state.tweaks = candidate.tweaks
      next.state.artifactRevision = command.baseRevision + 1
      next.state.appliedPatch = {
        id: command.commandId,
        revision: next.state.artifactRevision,
        mode: candidate.mode,
        targetIds: candidate.targetIds,
        summary: candidate.summary
      }
      next.state.patchStatus = { phase: "applied", message: candidate.summary }
      next.state.canUndoPatch = true
      next.state.canRedoPatch = false
      next.state.variations = []
      const journal: DesignPatchJournal = {
        id: command.commandId,
        action: "apply",
        beforeHtml: before.state.html,
        afterHtml: candidate.html,
        beforeTweaks: {},
        afterTweaks: {},
        patch: next.state.appliedPatch,
        direct: {
          before: before.state.tweaks ?? null,
          after: candidate.tweaks,
          keys: candidate.touchedTweaks
        }
      }
      return this.commit(
        next,
        [{ type: "direct_edit", commandId: command.commandId, summary: candidate.summary }],
        undefined,
        undefined,
        journal,
        { commandId: command.commandId, hash, revision: next.state.artifactRevision },
        id,
        undefined,
        undefined,
        undefined,
        {
          id: randomUUID(),
          sessionId: id,
          revision: next.state.artifactRevision,
          kind: "direct",
          action: "edit",
          summary: candidate.summary,
          diff: { ...summarizeHtmlChange(before.state.html, candidate.html) },
          createdAt: Date.now()
        }
      )
    } finally {
      this.editing.delete(id)
      this.trimCache()
    }
  }

  private nextSubmissionTime(): number {
    // Keep explicit submissions ordered even in the same millisecond or after a clock rollback.
    this.lastSubmissionTime = Math.max(Date.now(), this.lastSubmissionTime + 1)
    return this.lastSubmissionTime
  }

  assertCreationMatches(id: string, options: Parameters<typeof designCreationKey>[0]) {
    const original = this.store.creationFingerprint(id)
    const key = designCreationKey(options)
    if (
      original
        ? original !== createHash("sha256").update(key).digest("hex")
        : key !== designCreationKey({})
    )
      throw new Error("创建请求 ID 已使用，创建参数不同")
  }

  create(
    seed: DesignSessionSeed &
      DesignCreationOptions & { preferredModelId?: string; groupPosition?: number },
    migrated = false,
    canvasCommit?: CanvasCommit,
    trustedOrigin?: DesignRequirementOrigin
  ): DesignSessionSnapshot {
    const creation = {
      groupId: migrated ? null : (seed.groupId ?? null),
      initialSettings: migrated ? undefined : seed.initialSettings,
      designSystemId: seed.state.selectedDesignSystemId ?? seed.meta.designSystemId,
      preferredModelId: seed.preferredModelId
    }
    if (this.summaries.has(seed.id)) {
      if (!migrated) this.assertCreationMatches(seed.id, creation)
      return this.get(seed.id)
    }
    if (this.store.wasDeleted(seed.id)) throw new Error("设计会话已删除")
    if (!/^ds_[a-zA-Z0-9_-]+$/.test(seed.id)) throw new Error("设计会话 ID 无效")
    const state = clone(seed.state)
    delete state.requirementOrigin
    const origin =
      trustedOrigin ??
      (!migrated && (!seed.meta.kind || seed.meta.kind === "prompt")
        ? ({ kind: "prompt", generationScope: "full" } as const)
        : undefined)
    state.messages = (state.messages ?? []).map((message) => ({
      ...message,
      id: message.id || randomUUID(),
      isStreaming: false
    }))
    if (busy(state)) state.generationState = "interrupted"
    state.pendingApproval = null
    state.draftPreview ??= null
    state.tweaks ??=
      state.artifactMetadata?.tweaks ?? reconcileTweaks(readTweakDeclaration(state.html))
    const meta = migrated
      ? withDesignSessionOrder(seed.meta)
      : { ...clone(seed.meta), lastSubmittedAt: this.nextSubmissionTime() }
    this.lastSubmissionTime = Math.max(this.lastSubmissionTime, meta.lastSubmittedAt ?? 0)
    const creationFingerprint = createHash("sha256")
      .update(designCreationKey(creation))
      .digest("hex")
    const created = this.commit(
      {
        id: seed.id,
        workspacePath: seed.workspacePath,
        workspacePolicyVersion: seed.workspacePolicyVersion,
        meta: {
          ...meta,
          id: seed.id,
          groupId: creation.groupId,
          groupPosition: creation.groupId ? (seed.groupPosition ?? 0) : 0,
          pinned: false
        },
        state,
        seq: 0,
        activeRunId: null,
        lastSeenSeq: 0,
        settings: initialDesignSettings(creation.initialSettings),
        settingsRevision: 0
      },
      [{ type: "created", creationFingerprint }],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      canvasCommit,
      origin
    )
    if (!migrated) this.emitTelemetry(() => this.deps.telemetry?.sessionCreated({
      designSessionId: created.id,
      sessionKind: created.meta.kind,
      sourceKind: created.meta.kind === "canvas" && (created.state.canvas?.revision ?? 0) === 0
        && created.state.canvas?.source === "blank"
        ? "blank_canvas"
        : created.state.sourceInfo?.kind,
      ...seed.telemetryContext
    }))
    const importMode = seed.telemetry?.importMode
    if (!migrated && importMode) {
      this.emitTelemetry(() => this.deps.telemetry?.importCompleted({
        designSessionId: created.id,
        requestId: seed.telemetry?.requestId,
        jobId: seed.telemetry?.jobId,
        commandId: seed.telemetry?.commandId,
        importSource: seed.telemetry?.importSource ?? created.state.sourceInfo?.kind ?? created.meta.kind,
        importMode,
        sessionKind: created.meta.kind,
        sourceKind: created.state.sourceInfo?.kind,
        ...seed.telemetryContext
      }))
      this.emitTelemetry(() => this.deps.telemetry?.artifactCommitted({
        designSessionId: created.id,
        artifactRevision: created.state.artifactRevision ?? created.state.canvas?.revision ?? 0,
        artifactKind: "import",
        sessionKind: created.meta.kind,
        sourceKind: created.state.sourceInfo?.kind,
        ...seed.telemetryContext
      }))
    }
    return created
  }

  commitCanvas(
    id: string,
    canvasCommit: CanvasCommit,
    workspace?: string,
    workspacePolicyVersion?: number
  ): DesignSessionSnapshot {
    const next = this.get(id)
    if (next.meta.kind !== "canvas") throw new Error("画布会话不存在")
    const canvas = {
      source: canvasCommit.source,
      revision: canvasCommit.revision,
      previewRevision: canvasCommit.previewRevision ?? undefined
    }
    const invalidatesBrief =
      next.state.brief?.status === "pending" &&
      next.state.brief.canvasRevision !== undefined &&
      next.state.brief.canvasRevision !== canvas.revision
    const questionsRun = invalidatesBrief ? this.active.get(id) : undefined
    next.state.canvas = next.meta.canvas = canvas
    if (canvasCommit.runId) {
      const progress = next.state.canvasRun
      if (
        next.activeRunId !== canvasCommit.runId ||
        !progress ||
        progress.runId !== canvasCommit.runId
      )
        throw new Error("画布运行已结束")
      next.state.canvasRun = {
        ...progress,
        latestRevision: canvasCommit.revision,
        committedBatches: progress.committedBatches + 1,
        ...(canvasCommit.sectionId && {
          completedSections: [
            ...new Set([...(progress.completedSections ?? []), canvasCommit.sectionId])
          ]
        })
      }
    }
    if (workspace) next.workspacePath = workspace
    if (workspacePolicyVersion !== undefined) next.workspacePolicyVersion = workspacePolicyVersion
    if (invalidatesBrief && next.state.brief) {
      next.state.brief.status = "invalidated"
      next.state.generationState = "idle"
      next.state.rightTab = "design"
      next.state.retryPrompt = null
      next.state.liveOutput = null
      next.activeRunId = null
      const last = next.state.messages.at(-1)
      if (last) last.isStreaming = false
      next.state.messages.push({
        id: randomUUID(),
        role: "assistant",
        content: "画布已更新，可在当前画布上继续编辑。"
      })
    }
    const result = this.commit(
      next,
      [{ type: "edited", fields: ["canvas"] }],
      undefined,
      questionsRun && { id: questionsRun.id, status: "cancelled" },
      undefined,
      undefined,
      undefined,
      canvasCommit
    )
    if (questionsRun) this.discardQuestions(id, questionsRun)
    return result
  }

  private discardQuestions(id: string, run: ActiveRun) {
    if (run.timer) clearTimeout(run.timer)
    this.runApprovals.delete(run.id)
    this.active.delete(id)
    this.deps.abort(run.id)
  }

  isUntouchedCanvas(snapshot: DesignSessionSnapshot): boolean {
    if (snapshot.meta.kind !== "canvas" || snapshot.state.canvasRun) return false
    const head = this.store.canvasHead(snapshot.id)
    return (
      head?.source === "blank" &&
      head.revision === 0 &&
      head.cursor === 0 &&
      head.tip === 0 &&
      !this.store.hasRunKind(snapshot.id, "canvas")
    )
  }

  setOutputMode(id: string, mode: DesignOutputMode): DesignSessionSnapshot {
    const next = this.get(id)
    const state = next.state
    if (mode !== "html" && mode !== "vector") throw new Error("无效的设计输出格式")
    const latest = this.store.latestRequest(id)
    if (
      state.canvas ||
      state.html ||
      state.draftPreview ||
      state.generationState === "generating" ||
      state.brief?.status === "confirmed" ||
      (latest && latest.kind !== "questions")
    )
      throw new Error("当前会话的输出格式已确定")
    if (mode === "vector") {
      const constraint = designVectorConstraint(state)
      if (constraint) throw new Error(constraint)
    }
    if ((state.outputMode ?? "html") === mode) return next
    state.outputMode = mode
    if (state.brief) state.brief.revision++
    return this.commit(next, [{ type: "edited", fields: ["outputMode"] }])
  }

  saveBriefAnswer(command: DesignBriefAnswer): DesignSessionSnapshot {
    const next = this.get(command.sessionId)
    if (
      next.state.brief?.id !== command.briefId ||
      (next.state.brief && next.state.brief.status !== "pending") ||
      !["asking", "questions_ready"].includes(next.state.generationState) ||
      (next.state.canvas && !this.isUntouchedCanvas(next))
    )
      throw new Error("澄清已更新，请重新打开问卷")
    const question = next.state.questions.find(({ id }) => id === command.questionId)
    const answer = command.value
    const values = Array.isArray(answer) ? answer : [answer]
    if (
      !question ||
      values.some((value) => typeof value !== "string" || value.length > 8_000) ||
      (Array.isArray(answer) &&
        (!question.multi ||
          values.length > (question.maxSelections ?? question.options?.length ?? 20))) ||
      (question.options?.length &&
        values.some((value) => value !== "" && !question.options?.includes(value))) ||
      (question.cards?.length &&
        values.some((value) => value !== "" && !question.cards?.some((card) => card.id === value)))
    )
      throw new Error("无效的澄清答案")
    next.state.answers = { ...next.state.answers, [question.id]: answer }
    return this.commit(next, [{ type: "edited", fields: ["answers"] }])
  }

  checkBriefConfirmation(command: DesignBriefConfirmation, next = this.get(command.sessionId)) {
    const { state } = next
    const brief = state.brief
    if (
      state.canvas &&
      (!this.isUntouchedCanvas(next) || command.expectedCanvasRevision !== state.canvas.revision)
    )
      throw new Error("画布已更新，可在当前画布上继续编辑。")
    if (
      brief?.id !== command.expectedBriefId ||
      brief?.revision !== command.expectedBriefRevision ||
      (brief && brief.status !== "pending")
    )
      throw new Error("澄清已更新，请重新确认")
    const maySkip =
      command.skip === true &&
      Boolean(brief) &&
      ["asking", "error", "cancelled", "interrupted"].includes(state.generationState)
    if (state.generationState !== "questions_ready" && !maySkip)
      throw new Error("当前没有可确认的澄清")
    if (
      !command.skip &&
      state.questions.some((question) => {
        const answer = state.answers[question.id]
        return (
          question.required &&
          !(Array.isArray(answer) ? answer.some((value) => value.trim()) : answer?.trim())
        )
      })
    )
      throw new Error("请先填写必答问题")
    return next
  }

  setCanvasDesignSystem(
    id: string,
    system: { id: string; name: string; category?: SessionMeta["designSystemCategory"] } | null
  ) {
    const next = this.get(id)
    if (next.meta.kind !== "canvas" || next.activeRunId)
      throw new Error("画布会话当前无法更换设计系统")
    next.state.selectedDesignSystemId = next.meta.designSystemId = system?.id ?? null
    next.meta.designSystemName = system?.name ?? null
    next.meta.designSystemCategory = system?.category ?? null
    return this.commit(next, [{ type: "edited", fields: ["selectedDesignSystemId"] }])
  }

  migrate(seeds: DesignSessionSeed[]): SessionMeta[] {
    for (const seed of seeds) if (!this.store.wasDeleted(seed.id)) this.create(seed, true)
    return this.list()
  }

  patchUi(id: string, patch: DesignUiPatch): DesignSessionChange {
    if (!isDesignUiPatch(patch)) throw new Error("界面状态更新包含无效字段")
    const summary = this.summaries.get(id)
    if (!summary) throw new Error("设计会话不存在")
    const current = this.sessions.get(id)
    const baseSeq = current?.seq ?? summary.seq
    const baseMeta = current?.meta ?? summary.meta
    const nextSeq = baseSeq + 1
    const nextMeta = { ...baseMeta, updatedAt: Date.now() }
    this.store.saveUi(id, nextSeq, patch, nextMeta)
    const run = this.active.get(id)
    if (run && patch.inputValue !== undefined) run.inputEdited = true
    this.summaries.set(id, {
      ...summary,
      seq: nextSeq,
      meta: clone(nextMeta)
    })
    if (current) {
      const next = {
        ...current,
        seq: nextSeq,
        meta: nextMeta,
        state: { ...current.state, ...patch }
      }
      this.touchCachedSession(id, next)
    }
    // A buffered generation update may already own a snapshot. Merge the UI fields
    // there as well so its later full commit cannot overwrite a newer draft.
    if (run?.snapshot) {
      run.snapshot.state = { ...run.snapshot.state, ...patch }
      run.snapshot.seq = nextSeq
      run.snapshot.meta = { ...run.snapshot.meta, updatedAt: nextMeta.updatedAt }
    }
    const change: DesignSessionChange = {
      id,
      baseSeq,
      seq: nextSeq,
      meta: nextMeta,
      uiPatch: { ...patch }
    }
    this.deps.publish(change)
    return change
  }

  rename(request: DesignSessionRenameRequest): DesignSessionSnapshot {
    const title = validateDesignTitle(request?.title)
    if (typeof request.id !== "string" || !/^ds_[a-zA-Z0-9_-]+$/.test(request.id))
      throw new Error("设计会话 ID 无效")
    const next = this.get(request.id)
    if (request.expectedTitle !== undefined && request.expectedTitle !== next.meta.title)
      throw new Error("设计稿名称已变更，请重新打开改名输入框")
    if (next.meta.titleOverride === title && next.meta.title === title) return next
    next.meta = { ...next.meta, title, titleOverride: title }
    return this.commit(next, [{ type: "edited", fields: ["title"] }])
  }

  patch(id: string, patch: Partial<TabState>, meta?: Partial<SessionMeta>): DesignSessionSnapshot {
    if (
      this.editing.has(id) &&
      (patch.html !== undefined ||
        patch.artifactPath !== undefined ||
        patch.artifactPackage !== undefined ||
        patch.artifactMetadata !== undefined ||
        patch.tweaks !== undefined ||
        patch.sourceInfo !== undefined)
    )
      throw new Error("直接编辑正在保存")
    const next = this.get(id)
    const updates = clone(patch)
    const importingPage =
      ["import_url", "import_html"].includes(updates.sourceInfo?.kind ?? "") &&
      updates.generationState === "done" &&
      typeof updates.html === "string"
    if (importingPage && next.activeRunId) throw new Error("请先停止当前设计生成，再导入页面")
    if (next.activeRunId) {
      for (const key of Object.keys(updates) as Array<keyof TabState>) {
        if (!(DESIGN_UI_FIELDS as readonly string[]).includes(key)) delete updates[key]
      }
    }
    // Runtime-owned state cannot be manufactured by a UI patch.
    delete updates.requirementOrigin
    delete updates.pendingApproval
    delete updates.draftPreview
    delete updates.tweaks
    delete updates.generationMetrics
    delete updates.liveOutput
    delete updates.lastCompletedRunId
    delete updates.singleVariant
    delete updates.annotationHistory
    for (const key of [
      "artifactRevision",
      "appliedPatch",
      "patchStatus",
      "patchMetrics",
      "canUndoPatch",
      "canRedoPatch"
    ] as const)
      delete updates[key]
    if (updates.generationState === "generating" || updates.generationState === "asking")
      delete updates.generationState
    if (updates.html !== undefined && updates.html !== next.state.html) {
      const issue = designVariantPolicyIssue(
        updates.html,
        isSingleDesignVariant(next.state, next.meta)
      )
      if (issue) throw new Error(issue)
      this.deps.beforeUserMutation?.(id, "HTML artifact edit")
      next.state.artifactRevision = (next.state.artifactRevision ?? 0) + 1
      next.state.appliedPatch = null
      next.state.patchStatus = null
      next.state.canUndoPatch = false
      next.state.canRedoPatch = false
    }
    next.state = { ...next.state, ...updates }
    if (updates.html !== undefined) {
      next.state.tweaks = reconcileTweaks(
        readTweakDeclaration(updates.html),
        importingPage ? null : next.state.tweaks
      )
    }
    if (importingPage) {
      next.state.draftPreview = null
      next.state.generationMetrics = {}
      next.state.liveOutput = null
      next.state.lastCompletedRunId = null
      next.state.appliedPatch = null
      next.state.patchStatus = null
      next.state.canUndoPatch = false
      next.state.canRedoPatch = false
    }
    next.state.messages = next.state.messages.map((message) => ({
      ...message,
      id: message.id || randomUUID()
    }))
    if (meta) next.meta = { ...next.meta, ...meta, id, lastSubmittedAt: next.meta.lastSubmittedAt }
    const committed = this.commit(next, [{ type: "edited", fields: Object.keys(updates) }])
    const run = this.active.get(id)
    if (run && updates.inputValue !== undefined) run.inputEdited = true
    return committed
  }

  tweak(id: string, command: DesignTweakCommand): DesignSessionSnapshot {
    if (this.editing.has(id)) throw new Error("直接编辑正在保存，请稍后调整参数")
    const next = this.get(id)
    const draft = next.state.draftPreview
    // A debounced edit submitted just as validation completes still belongs to this result.
    if (
      command.scope === "draft" &&
      !draft &&
      !next.activeRunId &&
      command.runId === next.state.lastCompletedRunId
    )
      command = { ...command, scope: "artifact" }
    if (command.scope !== "artifact" && command.scope !== "draft") throw new Error("微调范围无效")
    if (command.scope === "draft") {
      if (!draft || command.runId !== draft.runId || draft.phase === "validating")
        throw new Error("草稿已变更或正在校验")
      if (!draft.tweaks) throw new Error("草稿没有可调参数")
      if (
        command.operation === "set" &&
        command.key &&
        !readyTweakKeys(draft.html, draft.tweaks.declaration).has(command.key)
      )
        throw new Error("该参数对应区块尚未生成")
      draft.tweaks = editTweaks(draft.tweaks, command)
    } else {
      if (next.activeRunId && this.active.get(id)?.request.kind !== "patch")
        throw new Error("请调整当前草稿的参数")
      if (!next.state.tweaks) throw new Error("设计没有可调参数")
      next.state.tweaks = editTweaks(next.state.tweaks, command)
    }
    this.deps.beforeUserMutation?.(id, "design tweak")
    return this.commit(next, [
      {
        type: "tweaks_changed",
        scope: command.scope,
        revision: command.scope === "draft" ? draft!.tweaks!.revision : next.state.tweaks!.revision
      }
    ])
  }

  previewVisible(id: string, runId: string, revision: number): void {
    const next = this.get(id)
    const draft = next.state.draftPreview
    if (
      !draft &&
      !next.activeRunId &&
      next.state.appliedPatch?.id === runId &&
      next.state.appliedPatch.revision === revision
    ) {
      if (next.state.generationMetrics?.patchVisibleAt !== undefined) return
      next.state.generationMetrics = {
        ...next.state.generationMetrics,
        patchVisibleAt: next.state.generationMetrics?.patchVisibleAt ?? Date.now()
      }
      this.commit(next, [{ type: "patch_visible", patchId: runId, revision }])
      return
    }
    if (!draft || draft.runId !== runId || draft.revision !== revision) return
    const metrics = next.state.generationMetrics ?? {}
    metrics.scaffoldVisibleAt ??= Date.now()
    if (draft.completedSections.length) metrics.firstSectionVisibleAt ??= Date.now()
    if (draft.totalSections && draft.completedSections.length === draft.totalSections)
      metrics.lastSectionVisibleAt ??= Date.now()
    next.state.generationMetrics = metrics
    this.commit(next, [{ type: "preview_visible", runId, revision }])
  }

  private computeRecoveredDraft(next: DesignSessionSnapshot): DesignDraftPreview | null {
    if (
      next.activeRunId ||
      next.state.draftPreview?.html.trim() ||
      !["error", "cancelled", "interrupted"].includes(next.state.generationState) ||
      this.store.latestRequest(next.id)?.kind === "questions"
    )
      return null
    // A follow-up's user bubble is persisted before start. Recover from the
    // interrupted turn, before that new instruction, without changing history.
    const messages = next.state.messages
    let end = messages.length
    while (end > 0 && messages[end - 1].role === "user") end--
    const recovered = this.deps.recoverDraft?.({
      ...next,
      state: { ...next.state, messages: messages.slice(0, end) }
    })
    if (recovered && inspectDesignDocument(recovered.html, recovered.sections).valid) {
      return recovered
    }
    return null
  }

  private normalizeHtmlRun(request: DesignRunRequest, next: DesignSessionSnapshot) {
    const hasPageAssets = Boolean(request.pageAssetIds?.length)
    if (hasPageAssets && (!next.state.html || !next.state.artifactPath)) {
      throw new Error("先生成或导入页面，再添加页面图片")
    }
    if (hasPageAssets && !request.imageData) {
      request = {
        ...request,
        kind: "patch",
        patch: request.patch ?? {
          targets: [],
          artifactRevision: next.state.artifactRevision ?? 0,
          variationId: next.state.activeVariationId
        }
      }
    }
    const recoveredDraft = hasPageAssets ? null : this.computeRecoveredDraft(next)
    const previousRequest = this.store.latestRequest(next.id)
    const confirmedAnswers = next.state.questions
      .flatMap((question) => {
        const value = next.state.answers[question.id]
        if (!value || (Array.isArray(value) && !value.length)) return []
        return [`- ${question.label}：${Array.isArray(value) ? value.join("、") : value}`]
      })
      .join("\n")
    const resumeDraft =
      !hasPageAssets && next.state.draftPreview?.html.trim()
        ? next.state.draftPreview
        : recoveredDraft
    const currentHtml =
      hasPageAssets || next.state.assetBackedPreview
        ? next.state.html
        : next.state.variations.find((v) => v.id === next.state.activeVariationId)?.html ||
          next.state.html
    if (resumeDraft) {
      if (!inspectDesignDocument(resumeDraft.html, resumeDraft.sections).valid)
        throw new Error("已保存的草稿结构不完整，无法安全接续，请先检查草稿")
      const instruction = request.resumeInstruction ?? request.prompt
      const goal =
        previousRequest?.resumeGoal ??
        previousRequest?.cleanUserMsg ??
        previousRequest?.resumeInstruction ??
        previousRequest?.prompt ??
        instruction
      request = {
        ...request,
        kind: "agent",
        isIteration: true,
        resumeFromDraft: true,
        resumeInstruction: instruction,
        resumeGoal: goal,
        prompt:
          buildDesignDraftResumePrompt(instruction, resumeDraft, goal) +
          (confirmedAnswers ? `\n\n[已确认的补充要求]\n${confirmedAnswers}` : ""),
        currentHtml: materializeTweaks(resumeDraft.html, resumeDraft.tweaks, false),
        sourceArtifactPath: resumeDraft.draftPath,
        patch: undefined
      }
    } else if (currentHtml.trim()) {
      // Durable content wins even if a stale renderer requests first-time questions/image generation.
      request = {
        ...request,
        kind: request.kind === "patch" ? "patch" : "agent",
        isIteration: true,
        currentHtml: materializeTweaks(currentHtml, next.state.tweaks, false),
        sourceArtifactPath: next.state.artifactPath
      }
    } else if (
      request.kind !== "patch" &&
      !request.resumeOnly &&
      previousRequest &&
      next.state.retryPrompt &&
      !(
        previousRequest.kind === "questions" &&
        request.kind === "agent" &&
        request.cleanUserMsg === next.state.originalPrompt
      )
    ) {
      // No page yet: a new message supplements the collected requirements.
      // Submitting the question form already supplies its complete enriched prompt.
      const requirements = [
        previousRequest.resumeGoal ?? previousRequest.prompt,
        "[本次补充要求]",
        request.prompt
      ].join("\n\n")
      request = {
        ...request,
        kind: "agent",
        imageData: request.imageData ?? previousRequest.imageData,
        mimeType: request.mimeType ?? previousRequest.mimeType,
        skill: request.skill ?? previousRequest.skill,
        resumeGoal: requirements,
        prompt: buildNewDesignPrompt(
          `接着当前设计继续，保留已确认信息，无需重新开始提问。本次补充与此前要求冲突时，以本次补充为准。\n\n${requirements}` +
            (confirmedAnswers ? `\n\n[已确认的补充要求]\n${confirmedAnswers}` : ""),
          {
            designSystemId: next.state.selectedDesignSystemId,
            singleVariant: next.state.singleVariant
          }
        )
      }
    }
    if (
      request.kind === "patch" &&
      (!request.patch || request.patch.artifactRevision !== (next.state.artifactRevision ?? 0))
    )
      throw new Error("设计版本已更新，请重新提交局部修改")

    return { request, recoveredDraft, resumeDraft }
  }

  private injectReadOnlyContext(request: DesignRunRequest, snapshot: DesignSessionSnapshot): DesignRunRequest {
    if (request.kind === "answer") return request
    const turns = (snapshot.state.readOnlyTurns ?? []).slice(-6)
    if (!turns.length) return request
    const context = turns
      .map((turn) => `用户：${turn.prompt.slice(0, 1_600)}\n只读回答：${turn.answer.slice(0, 1_800)}`)
      .join("\n---\n")
      .slice(0, 10_000)
    return {
      ...request,
      prompt: `${request.prompt}\n\n[最近只读问答上下文]\n${context}\n[当前指令优先，以上内容仅用于理解用户引用的方案，不要重复执行旧指令]`
    }
  }

  start(
    request: DesignRunRequest,
    userInitiated = true,
    transition?: BriefTransition
  ): DesignSessionSnapshot {
    if (this.editing.has(request.designSessionId))
      throw new Error("直接编辑尚未保存，请稍后开始生成")
    const previous = this.store.findRequest(request.requestId)
    if (previous) {
      if (previous.sessionId !== request.designSessionId)
        throw new Error("请求已属于另一个设计会话")
      return this.get(previous.sessionId)
    }
    const next = this.get(request.designSessionId)
    const confirmation = transition?.confirmation
    const replaced =
      confirmation?.skip && this.active.get(next.id)?.request.kind === "questions"
        ? this.active.get(next.id)
        : undefined
    if (confirmation) this.checkBriefConfirmation(confirmation, next)
    next.state.singleVariant = isSingleDesignVariant(next.state, next.meta)
    if ((next.activeRunId && !replaced) || this.settlingCanvas.has(next.id))
      throw new Error("当前设计仍在运行，请先停止或等待完成")
    if (transition?.brief) next.state.brief = transition.brief
    let questionRound: DesignQuestionRound | undefined
    if (confirmation) {
      if (next.state.brief) next.state.brief.status = "confirmed"
      questionRound = {
        id: next.state.brief?.id ?? confirmation.expectedBriefId ?? confirmation.requestId,
        questions: clone(next.state.questions),
        answers: clone(next.state.answers),
        skipped: confirmation.skip === true
      }
    }
    if (transition?.canvasCommit) {
      if (
        next.state.canvas ||
        next.state.html ||
        next.state.draftPreview ||
        !transition.workspacePath
      )
        throw new Error("当前会话已有设计内容")
      next.workspacePath = transition.workspacePath
      next.meta.kind = "canvas"
      next.meta.canvas = next.state.canvas = { source: "blank", revision: 0 }
      next.state.outputMode = "vector"
      next.state.selectedModelId = request.modelId ?? next.state.selectedModelId
    }
    const canvas = request.kind === "canvas"
    let answer = request.kind === "answer"
    const canvasSession = next.meta.kind === "canvas"
    const canvasClarification =
      canvasSession && request.kind === "questions" && this.isUntouchedCanvas(next)
    if (canvasSession !== canvas && !canvasClarification && !answer)
      throw new Error("设计运行和会话类型不匹配")
    if (answer && !canvasSession && !next.state.html.trim() && !next.state.draftPreview?.html.trim()) {
      request = { ...request, kind: "questions", intent: undefined }
      answer = false
    }
    if (next.state.brief?.status === "pending" && request.kind !== "questions")
      throw new Error("请先确认需求或选择跳过澄清")
    if (request.kind === "answer") request = { ...request, clearComposerOnStart: false }
    if (request.kind !== "answer") request = this.injectReadOnlyContext(request, next)
    const anchorIndex = next.state.brief?.id
      ? next.state.messages.findIndex(
          (message) => message.role === "user" && message.id === next.state.brief?.id
        )
      : -1
    const messagesAfterAnchor = () =>
      anchorIndex >= 0 ? next.state.messages.slice(anchorIndex + 1) : next.state.messages
    const findQuestionRoundMessage = () => {
      const afterAnchor = messagesAfterAnchor()
      if (replaced) {
        for (let index = afterAnchor.length - 1; index >= 0; index--) {
          const message = afterAnchor[index]
          if (message.isStreaming && message.role === "assistant") return message
        }
      }
      for (let index = afterAnchor.length - 1; index >= 0; index--) {
        const message = afterAnchor[index]
        if (message.role === "questions-prompt" && !message.questionRound) return message
      }
      for (let index = next.state.messages.length - 1; index >= 0; index--) {
        const message = next.state.messages[index]
        if (message.role === "questions-prompt" && !message.questionRound) return message
      }
      return undefined
    }
    if (questionRound) {
      const prompt = findQuestionRoundMessage()
      const userMessage = anchorIndex >= 0 ? next.state.messages[anchorIndex] : undefined
      const owner = prompt ?? userMessage
      if (owner) {
        if (replaced && owner.role === "assistant") {
          owner.role = "questions-prompt"
          owner.isStreaming = false
          owner.content = "已跳过剩余问题。"
        } else if (replaced && owner.role === "questions-prompt") {
          owner.isStreaming = false
          owner.content = "已跳过剩余问题。"
        }
        owner.questionRound = questionRound
        if (owner.role === "questions-prompt") {
          owner.isStreaming = false
          owner.content ||= questionRound.skipped ? "已跳过剩余问题。" : "请补充相关问题 →"
        }
      }
    }
    let recoveredDraft: DesignDraftPreview | null = null
    let resumeDraft: DesignDraftPreview | null = null
    if (canvas) {
      if (
        !next.state.canvas ||
        typeof request.prompt !== "string" ||
        !request.prompt.trim() ||
        request.prompt.length > 30_000
      )
        throw new DesignRunValidationError("请输入有效的画布设计要求")
      const documents = request.canvasDocuments ?? this.deps.prepareCanvasDocuments?.(request, next)
      const prior = (
        next.state.canvasPreferences ??
        next.state.messages
          .filter((message) => message.role === "user")
          .slice(-4)
          .map((message) => message.content)
      )
        .slice(-4)
        .map((preference) => canvasTextPrefix(preference.trim(), 480))
        .filter(Boolean)
      const currentExcerpt = canvasTextPrefix(request.prompt.trim(), 480)
      request = {
        kind: "canvas",
        requestId: request.requestId,
        designSessionId: next.id,
        prompt: request.prompt,
        modelId: request.modelId,
        isIteration: next.state.canvas.revision > 0,
        canvasScenario: request.canvasScenario,
        canvasTarget: request.canvasTarget,
        canvasImages: request.canvasImages,
        canvasReferences: documents
          ? {
              ...request.canvasReferences,
              documents: request.canvasReferences?.documents
            }
          : request.canvasReferences,
        canvasDocuments: documents,
        canvasPreferences:
          request.resumeOnly && request.canvasPreferences
            ? request.canvasPreferences
            : prior.filter((preference) => preference !== currentExcerpt),
        resumeOnly: request.resumeOnly,
        submittedUserMessage: request.submittedUserMessage,
        clearComposerOnStart: request.clearComposerOnStart,
        goalTurn: request.goalTurn
      }
    } else if (!transition && !answer && !(request.kind === "questions" && next.state.brief)) {
      const normalized = this.normalizeHtmlRun(request, next)
      request = normalized.request
      recoveredDraft = normalized.recoveredDraft
      resumeDraft = normalized.resumeDraft
    }

    // Validate the fully rewritten effective request before mutating state or committing.
    try {
      this.deps.validateRequest?.(request)
    } catch (error) {
      throw new DesignRunValidationError(error)
    }

    const { submittedUserMessage, clearComposerOnStart, ...persistedRequest } = request
    delete persistedRequest.firstTurn
    const run: ActiveRun = {
      id: randomUUID(),
      request: clone(persistedRequest),
      normalize: createDesignProgressNormalizer(),
      output: new DesignLiveOutputTracker(Date.now, request.kind === "canvas"),
      pending: []
    }
    if (request.kind !== "questions" && request.kind !== "canvas" && request.kind !== "answer") {
      // The renderer may already have cleared submitted pins. Its rollback contains
      // the complete original annotation queue, including directly sent drafts.
      const annotations = { ...next.state, ...request.rollback }
      if (
        annotations.comments.length ||
        annotations.drawStrokes.length ||
        annotations.drawNotes.length
      ) {
        run.annotations = clone({
          id: run.id,
          createdAt: Date.now(),
          revision: next.state.artifactRevision ?? 0,
          variationId: next.state.activeVariationId,
          instruction: request.cleanUserMsg ?? request.prompt,
          comments: annotations.comments,
          drawStrokes: annotations.drawStrokes,
          drawElementHints: annotations.drawElementHints,
          drawNotes: annotations.drawNotes
        })
      }
    }
    if (
      !canvas &&
      !answer &&
      next.state.singleVariant &&
      run.request.kind !== "questions" &&
      !run.request.prompt.includes(SINGLE_DESIGN_VARIANT_PROMPT)
    )
      run.request.prompt += `\n\n${SINGLE_DESIGN_VARIANT_PROMPT}`
    if (recoveredDraft) {
      next.state.draftPreview = recoveredDraft
    }
    if (clearComposerOnStart) {
      run.composerSnapshot = clone({
        inputValue: next.state.inputValue,
        attachedImage: next.state.attachedImage,
        attachedFiles: next.state.attachedFiles,
        attachedPageAssets: next.state.attachedPageAssets,
        attachedCanvasImages: next.state.attachedCanvasImages,
        codeContext: next.state.codeContext,
        selectedSkill: next.state.selectedSkill
      })
      next.state.inputValue = ""
      next.state.attachedImage = null
      next.state.attachedPageAssets = []
      next.state.attachedCanvasImages = []
      next.state.attachedFiles = null
      next.state.codeContext = null
      if (request.skillPersistence !== "session") next.state.selectedSkill = null
    }
    if (submittedUserMessage) {
      const userMessage = clone(submittedUserMessage)
      userMessage.id ||= clearComposerOnStart ? request.requestId : randomUUID()
      next.state.messages.push(userMessage)
    }
    next.activeRunId = run.id
    if (canvas && next.state.canvas) {
      const revision = next.state.canvas.revision
      const previous = next.state.canvasRun
      const continuation =
        request.resumeOnly && previous?.latestRevision === revision ? previous : undefined
      next.state.canvasRun = {
        runId: run.id,
        startRevision: revision,
        latestRevision: revision,
        committedBatches: 0,
        documentIds:
          request.canvasDocuments?.map((doc) => doc.documentId) ?? continuation?.documentIds,
        sections: continuation?.sections,
        completedSections: continuation?.completedSections,
        viewPlan: previous?.viewPlan ?? continuation?.viewPlan,
        layoutPlan: previous?.layoutPlan ?? continuation?.layoutPlan,
        referenceObserved: request.resumeOnly ? previous?.referenceObserved : undefined,
        referenceNotes: request.resumeOnly ? previous?.referenceNotes : undefined
      }
      const prior = next.state.canvasPreferences ?? request.canvasPreferences ?? []
      const current =
        submittedUserMessage && canvasTextPrefix(submittedUserMessage.content.trim(), 480)
      next.state.canvasPreferences = current
        ? [...prior.filter((item) => item !== current), current].slice(-4)
        : prior
    }
    next.state.lastCompletedRunId = null
    next.state.draftPreview = resumeDraft
      ? { ...clone(resumeDraft), runId: run.id, revision: 0, status: "building", phase: "sections" }
      : null
    next.state.generationMetrics = { startedAt: Date.now() }
    next.state.liveOutput = run.output.snapshot()
    next.state.patchMetrics = undefined
    next.state.patchStatus =
      run.request.kind === "patch" ? { phase: "locating", message: "正在定位修改目标" } : null
    if (run.request.kind === "patch") {
      // Local runs are sourced exclusively from durable state; never persist renderer HTML/history.
      delete run.request.currentHtml
      run.request.rollback = request.rollback
        ? Object.fromEntries(
            [
              "comments",
              "draftComment",
              "activeCommentId",
              "drawStrokes",
              "drawElementHints",
              "drawNotes",
              "draftDrawNote",
              "attachedPageAssets",
              "inputValue"
            ]
              .filter((k) => k in request.rollback!)
              .map((k) => [k, request.rollback![k as keyof TabState]])
          )
        : null
    } else if (
      !canvas &&
      !answer &&
      run.request.isIteration &&
      next.state.tweaks &&
      !run.request.resumeFromDraft
    )
      run.request.currentHtml = materializeTweaks(
        run.request.currentHtml || next.state.html,
        next.state.tweaks,
        false
      )
    next.state.pendingApproval = null
    next.state.generationState = run.request.kind === "questions" ? "asking" : "generating"
    next.state.rightTab = run.request.kind === "questions" ? "questions" : "design"
    next.state.originalPrompt =
      run.request.kind === "questions" ? run.request.prompt : next.state.originalPrompt
    if (run.request.kind === "questions" && run.request.resumeOnly && next.state.brief) {
      next.state.brief.revision++
      const previous = new Map(
        next.state.brief.priorAnswers?.map((item) => [item.question.id, item])
      )
      for (const question of next.state.questions) {
        const answer = next.state.answers[question.id]
        if (answer !== undefined) previous.set(question.id, { question, answer })
      }
      next.state.brief.priorAnswers = [...previous.values()]
      next.state.questions = []
      next.state.answers = {}
    } else if (run.request.kind === "questions" && !run.request.resumeOnly) {
      next.state.questions = []
      next.state.answers = {}
    }
    next.state.retryPrompt = run.request.prompt
    next.state.retryIsIteration = !!run.request.isIteration
    next.state.retryCleanMsg = run.request.cleanUserMsg ?? null
    next.state.retrySkill = run.request.skill ?? null
    next.state.messages.push({
      id: randomUUID(),
      role: "assistant",
      content: "",
      isStreaming: true,
      isIteration: run.request.isIteration,
      executionEvents: []
    })
    if (userInitiated) next.meta.lastSubmittedAt = this.nextSubmissionTime()
    // Commit recovery, composer clear, user input, and assistant placeholder atomically.
    const events: unknown[] = [
      ...(recoveredDraft ? [{ type: "draft_recovered", draftPath: recoveredDraft.draftPath }] : []),
      { type: "run_started", runId: run.id }
    ]
    const result = this.commit(
      next,
      events,
      run.request,
      replaced && { id: replaced.id, status: "cancelled" },
      undefined,
      undefined,
      next.id,
      transition?.canvasCommit
    )
    this.emitTelemetry(() => this.deps.telemetry?.runStarted({
      designSessionId: result.id,
      runId: run.id,
      sessionKind: result.meta.kind,
      sourceKind: result.state.sourceInfo?.kind ?? result.state.requirementOrigin?.kind
    }))
    run.snapshot = clone(result)
    if (replaced) this.discardQuestions(next.id, replaced)
    this.active.set(next.id, run)
    this.queue.push(() => this.execute(run))
    this.drain()
    return result
  }

  private appendQuestion(state: TabState, raw: unknown) {
    const question = normalizeQuestionDef(raw)
    if (!question || state.questions.some((current) => current.id === question.id)) return false
    state.questions.push(question)
    const prior = state.brief?.priorAnswers?.find(
      (item) =>
        item.question.id === question.id &&
        JSON.stringify(item.question) === JSON.stringify(question)
    )
    if (prior) state.answers[question.id] = prior.answer
    return true
  }

  private drain(): void {
    while (this.executing < (this.deps.maxConcurrent ?? 2) && this.queue.length)
      this.queue.shift()!()
  }

  private execute(run: ActiveRun): void {
    if (this.active.get(run.request.designSessionId) !== run) return
    this.executing++
    const completion = Promise.resolve()
      .then(() => {
        if (this.active.get(run.request.designSessionId) !== run) return
        return this.deps.execute(
          run.request,
          run.id,
          (event) => this.receive(run, event),
          run.snapshot!
        )
      })
      .catch((error) => {
        this.receive(run, {
          type: "error",
          errorCode: classifyDesignContextError(error),
          error: error instanceof Error ? error.message : String(error)
        })
      })
      .finally(() => {
        if (this.active.get(run.request.designSessionId) === run) {
          this.receive(run, { type: "error", error: "生成任务未返回结果，请重试。" })
        }
        if (run.request.kind === "canvas") {
          this.settlingCanvas.delete(run.request.designSessionId)
          this.deps.canvasSettled?.(run.request.designSessionId)
        }
        if (this.executingSessions.get(run.request.designSessionId) === completion) {
          this.executingSessions.delete(run.request.designSessionId)
          this.deps.runSettled?.(run.request.designSessionId)
        }
        this.executing--
        this.drain()
      })
    this.executingSessions.set(run.request.designSessionId, completion)
    if (run.request.kind === "canvas")
      this.settlingCanvas.set(run.request.designSessionId, completion)
  }

  async waitForRun(id: string): Promise<void> {
    while (this.executingSessions.has(id)) await this.executingSessions.get(id)
  }

  async waitForRunCompletion(
    id: string,
    runId: string,
    signal?: AbortSignal,
    timeoutMs = 30 * 60_000
  ): Promise<DesignSessionSnapshot> {
    const started = Date.now()
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("设计运行已取消", "AbortError")
      const snapshot = this.get(id)
      if (snapshot.activeRunId !== runId) return snapshot
      if (Date.now() - started >= timeoutMs) throw new Error("Design 运行等待超时")
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
  }

  recordExternalEvent(sessionId: string, runId: string, event: DesignRunEvent): void {
    const run = this.active.get(sessionId)
    if (!run || run.id !== runId) return
    this.receive(run, event)
  }

  private receive(run: ActiveRun, event: DesignRunEvent): void {
    if (this.active.get(run.request.designSessionId) !== run) return
    if (
      run.request.kind === "canvas" &&
      (event.type === "canvas_plan" ||
        event.type === "canvas_view_plan" ||
        event.type === "canvas_layout_plan" ||
        event.type === "canvas_reference_observed")
    ) {
      const next = this.get(run.request.designSessionId)
      if (next.state.canvasRun?.runId === run.id) {
        next.state.canvasRun = {
          ...next.state.canvasRun,
          ...(event.type === "canvas_reference_observed" ? { referenceObserved: true } : {}),
          ...(event.type === "canvas_plan"
            ? {
                sections: event.canvasSections,
                referenceNotes: event.canvasReferenceNotes ?? next.state.canvasRun.referenceNotes
              }
            : {}),
          ...(event.type === "canvas_view_plan" && event.canvasViewPlan
            ? {
                viewPlan: event.canvasViewPlan,
                sections: event.canvasSections ?? event.canvasViewPlan.items.map((item) => item.id)
              }
            : {}),
          ...(event.type === "canvas_layout_plan" && event.canvasLayoutPlan
            ? { layoutPlan: event.canvasLayoutPlan }
            : {})
        }
        this.commit(next, [event])
      }
      return
    }
    if (event.type === "model_activity") {
      if (event.activity) run.output.activity(event.activity)
      // Partial arguments are transient. Persist only the bounded, decoded output snapshot.
      event = { type: "model_activity" }
    } else if (event.type === "token" && event.token) {
      run.output.text(event.token, run.request.kind !== "questions" && event.displayText !== false)
      if (run.request.kind === "canvas") event = { type: "token" }
    } else if (event.type === "execution" && event.event) {
      const activity = event.event as NonNullable<
        TabState["messages"][number]["executionEvents"]
      >[number]
      if (run.request.kind === "canvas" && activity.kind === "tool_call")
        run.output.canvasToolStarted(
          activity.toolCallId ?? activity.id ?? activity.name ?? "",
          activity.name,
          activity.args
        )
      else if (run.request.kind === "canvas" && activity.kind === "tool_result")
        run.output.canvasToolFinished(activity.toolCallId ?? activity.id ?? activity.name ?? "")
      else if (activity.kind === "tool_call" && Object.keys(activity.args ?? {}).length)
        run.output.phase("tool", activity.name)
      else if (activity.kind === "tool_result") run.output.phase("waiting")
      else if (activity.kind === "validation")
        run.output.phase(activity.status === "running" ? "validation" : "waiting")
    } else if (event.type === "patch_status" && event.patchStatus?.phase === "validating")
      run.output.phase("validation")
    else if (event.type === "model_retry") run.output.phase("retry")
    else if (event.type === "approval") run.output.phase("approval")
    else if (["model_retry_clear", "approval_resolved"].includes(event.type))
      run.output.phase("waiting")
    run.pending.push(clone(event))
    if (
      [
        "done",
        "error",
        "cancelled",
        "interrupted",
        "approval",
        "approval_resolved",
        "preview",
        "question",
        "patch_status",
        "user_input_request",
        "user_input_resolved",
        "user_input_cancelled"
      ].includes(event.type)
    ) {
      try {
        this.flush(run)
      } catch (error) {
        this.persistenceFailed(run, error)
      }
    } else if (!run.timer) {
      run.timer = setTimeout(() => {
        run.timer = undefined
        try {
          this.flush(run)
        } catch (error) {
          this.persistenceFailed(run, error)
        }
      }, 100)
    }
  }

  private persistenceFailed(run: ActiveRun, error: unknown): void {
    const id = run.request.designSessionId
    if (run.timer) clearTimeout(run.timer)
    this.runApprovals.delete(run.id)
    this.active.delete(id)
    this.deps.abort(run.id)
    console.error("[Design] Failed to persist background messages", error)
    // Keep the durable snapshot intact, but show an actionable error while storage is unavailable.
    const source = this.sessions.get(id) ?? run.snapshot
    if (!source) return
    const next = clone(source)
    next.seq++
    next.activeRunId = null
    next.state.generationState = "error"
    next.state.liveOutput = null
    next.state.pendingApproval = null
    next.state.pendingUserInput = null
    next.state.pendingUserInputs = []
    this.deps.cancelUserInputs?.(id, run.id, "设计运行记录保存失败，任务已停止")
    if (next.state.draftPreview) {
      next.state.draftPreview.status = "incomplete"
      next.state.draftPreview.phase = "sections"
    }
    const message = next.state.messages.at(-1)
    if (message?.role === "assistant") {
      message.content = `生成记录保存失败，任务已停止：${error instanceof Error ? error.message : String(error)}`
      message.isStreaming = false
      message.modelRetry = null
    }
    next.meta.generationState = "error"
    this.unpersistedErrorSessions.add(id)
    this.touchCachedSession(id, clone(next))
    this.updateSummary(next)
    this.trimCache(id)
    this.deps.publish({ id: next.id, seq: next.seq, meta: next.meta, snapshot: next })
  }

  private flush(run: ActiveRun): void {
    if (run.timer) clearTimeout(run.timer)
    run.timer = undefined
    if (this.active.get(run.request.designSessionId) !== run || !run.pending.length) return
    const events = run.pending.slice()
    const next = this.get(run.request.designSessionId)
    const state = next.state
    const assistant = state.messages[state.messages.length - 1]
    let terminal = false
    let continueGenerating = false
    let patchJournal: DesignPatchJournal | undefined
    let changeHistory: DesignChangeHistory | undefined
    for (let event of events) {
      if (terminal) break
      if (event.type === "preview" && event.preview && run.request.kind !== "canvas") {
        const preview = event.preview
        if (designVariantPolicyIssue(preview.html, !!state.singleVariant)) continue
        const previous = state.draftPreview
        if (preview.runId !== run.id || (previous && preview.revision <= previous.revision))
          continue
        const inspection = inspectDesignDocument(preview.html, previous?.sections)
        if (!inspection.valid) continue
        preview.tweaks = reconcileTweaks(
          readTweakDeclaration(preview.html),
          previous?.tweaks ?? state.tweaks
        )
        state.draftPreview = preview
        state.generationMetrics = {
          ...state.generationMetrics,
          firstWriteAt: state.generationMetrics?.firstWriteAt ?? Date.now(),
          previewCount: (state.generationMetrics?.previewCount ?? 0) + 1,
          previewBytes:
            (state.generationMetrics?.previewBytes ?? 0) + Buffer.byteLength(preview.html)
        }
      } else if (event.type === "patch_status" && event.patchStatus) {
        state.patchStatus = event.patchStatus
      } else if (event.type === "patch_metrics" && event.patchMetrics) {
        state.patchMetrics = event.patchMetrics
      } else if (event.type === "metrics") {
        state.generationMetrics = { ...state.generationMetrics, ...event.metrics }
      } else if (event.type === "token" && (event.token || run.request.kind === "canvas")) {
        if (!state.generationMetrics?.firstTokenAt)
          state.generationMetrics = { ...state.generationMetrics, firstTokenAt: Date.now() }
        const text =
          run.request.kind === "canvas" ||
          run.request.kind === "questions" ||
          event.displayText === false
            ? ""
            : run.normalize(event.token ?? "")
        if (text)
          assistant.executionEvents = appendDesignExecutionEvent(assistant.executionEvents ?? [], {
            kind: "assistant_text",
            id: "assistant-progress",
            content: text,
            status: "running",
            timestamp: Date.now()
          })
      } else if (event.type === "execution" && event.event) {
        assistant.executionEvents = appendDesignExecutionEvent(
          assistant.executionEvents ?? [],
          event.event as NonNullable<typeof assistant.executionEvents>[number]
        )
      } else if (event.type === "question" && run.request.kind === "questions") {
        if (this.appendQuestion(state, event.question)) {
          state.generationMetrics = {
            ...state.generationMetrics,
            firstQuestionAt: state.generationMetrics?.firstQuestionAt ?? Date.now()
          }
        }
      } else if (event.type === "model_retry") {
        assistant.modelRetry = asDesignModelRetryState(event)
      } else if (event.type === "model_retry_clear") {
        assistant.modelRetry = null
      } else if (event.type === "approval") {
        state.pendingApproval = event.event as TabState["pendingApproval"]
      } else if (event.type === "approval_resolved") {
        if (!event.event || state.pendingApproval?._orchestratorRequestId === event.event)
          state.pendingApproval = null
      } else if (event.type === "user_input_request") {
      if (event.userInput) {
        const queue = state.pendingUserInputs ?? []
        if (!queue.some((item) => item.requestId === event.userInput!.requestId))
          state.pendingUserInputs = [...queue, event.userInput!]
        state.pendingUserInput = (state.pendingUserInputs ?? [])[0] ?? null
      }
      } else if (event.type === "user_input_resolved" || event.type === "user_input_cancelled") {
        if (event.userInput) {
          state.pendingUserInputs = (state.pendingUserInputs ?? []).filter(
            (item) => item.requestId !== event.userInput!.requestId
          )
          state.pendingUserInput = state.pendingUserInputs[0] ?? null
        } else {
          state.pendingUserInputs = []
          state.pendingUserInput = null
        }
      } else if (event.type === "done") {
        if (run.request.kind === "canvas") {
          const progress = state.canvasRun
          if (progress && (event.canvasOutcome || event.canvasLayoutChecked !== undefined || event.canvasLayoutDiagnostics))
            state.canvasRun = {
              ...progress,
              ...(event.canvasOutcome ? { outcome: event.canvasOutcome } : {}),
              ...(event.canvasLayoutChecked !== undefined ? { layoutChecked: event.canvasLayoutChecked } : {}),
              ...(event.canvasLayoutDiagnostics ? { diagnostics: event.canvasLayoutDiagnostics } : {})
            }
          const summary = event.canvasSummary?.trim().slice(0, 4000)
          assistant.content =
            summary ||
            (progress?.committedBatches
              ? `画布设计已完成，已保存 ${progress.committedBatches} 批修改。`
              : "画布检查已完成，本次未修改图层。")
          if (event.canvasOutcome === "partial")
            assistant.content =
              "画布仅部分完成，已保留已提交修改，可继续生成。\n" + assistant.content
          state.generationState = event.canvasOutcome === "partial" ? "interrupted" : "done"
          if (event.canvasOutcome !== "partial") {
            state.lastCompletedRunId = run.id
            state.retryPrompt = null
          }
        } else if (run.request.kind === "questions") {
          // Streamed definitions stay stable so later snapshots cannot reset an
          // input's options or overwrite an answer entered while streaming.
          for (const raw of event.questions ?? []) this.appendQuestion(state, raw)
          if (state.brief) delete state.brief.priorAnswers
          state.generationMetrics = { ...state.generationMetrics, questionsReadyAt: Date.now() }
          state.generationState = "questions_ready"
          assistant.role = "questions-prompt"
          assistant.content = "请补充相关问题 →"
          continueGenerating =
            !!state.selectedDesignSystemId &&
            state.questions.length === 0 &&
            event.validEmptyQuestionnaire === true
          if (continueGenerating) {
            assistant.role = "assistant"
            assistant.content = "需求已整理，准备生成设计。"
            state.questions = []
          }
        } else if (
          run.request.kind === "answer" ||
          (event.answer !== undefined && !event.html && !event.patchResult)
        ) {
          assistant.content = (event.answer ?? run.output.snapshot().text).trim() || "未能生成只读回答。"
          state.lastCompletedRunId = run.id
          state.generationState = "done"
          state.retryPrompt = null
          if (run.request.cleanUserMsg)
            state.apiHistory = [
              ...(state.apiHistory ?? []),
              { role: "user", content: run.request.cleanUserMsg },
              { role: "assistant", content: assistant.content }
            ]
          state.pendingUserInputs = []
          state.pendingUserInput = null
          if (assistant.content && (run.request.kind === "answer" || event.answerOnly === true)) {
            state.readOnlyTurns = [
              ...(state.readOnlyTurns ?? []),
              {
                runId: run.id,
                prompt: run.request.cleanUserMsg ?? run.request.prompt,
                answer: assistant.content,
                createdAt: Date.now(),
                artifactRevision: state.artifactRevision ?? 0,
                canvasRevision: state.canvas?.revision
              }
            ].slice(-6)
          }
        } else {
          try {
            const variantIssue = designVariantPolicyIssue(event.html ?? "", !!state.singleVariant)
            if (variantIssue) throw new Error(variantIssue)
            if (event.patchResult) {
              const result = event.patchResult
              verifyDesignPatchDependencies(result.externalFiles ?? {})
              if (
                result.baseSourceHash !== sourceHash(state.html) ||
                result.patch.revision !== (state.artifactRevision ?? 0) + 1
              )
                throw new Error("设计版本已变化，局部补丁未应用，请重试")
              const values = state.tweaks ? effectiveTweaks(state.tweaks) : {}
              if (Object.entries(result.tweakReads).some(([key, value]) => values[key] !== value))
                throw new Error("相关参数已变化，局部补丁未应用，请重试")
              let updated = state.tweaks ? clone(state.tweaks) : null
              for (const [key, value] of Object.entries(result.tweakUpdates)) {
                if (!updated) throw new Error("参数状态已失效")
                updated = editTweaks(updated, {
                  scope: "artifact",
                  baseRevision: updated.revision,
                  operation: "set",
                  key,
                  value
                })
              }
              if (!result.fullEdit) event.tweaks = updated
              patchJournal = {
                id: result.patch.id,
                action: "apply",
                beforeHtml: state.html,
                afterHtml: event.html!,
                beforeTweaks: Object.fromEntries(
                  Object.keys(result.tweakUpdates).map((key) => [key, values[key]])
                ),
                beforeOverrides: Object.fromEntries(
                  Object.keys(result.tweakUpdates).map((key) => [
                    key,
                    Object.hasOwn(state.tweaks?.overrides ?? {}, key)
                      ? state.tweaks!.overrides[key]
                      : null
                  ])
                ),
                afterTweaks: result.tweakUpdates,
                patch: result.patch,
                ...(result.fullEdit
                  ? {
                      direct: {
                        full: true,
                        before: state.tweaks ?? null,
                        after: event.tweaks ?? null,
                        keys: []
                      }
                    }
                  : {})
              }
            }
            if (
              state.draftPreview &&
              !inspectDesignDocument(event.html ?? "", state.draftPreview.sections).finalizable
            )
              throw new Error("页面还有未完成区块，已保留草稿")
            event = this.deps.finalize(event, run.request, run.snapshot!)
            const finalizedVariantIssue = designVariantPolicyIssue(
              event.html ?? "",
              !!state.singleVariant
            )
            if (finalizedVariantIssue) throw new Error(finalizedVariantIssue)
            if (!event.html?.trim()) throw new Error("生成没有返回有效设计")
            if (
              state.draftPreview &&
              !inspectDesignDocument(event.html, state.draftPreview.sections).finalizable
            )
              throw new Error("页面还有未完成区块，已保留草稿")
            state.html = event.html
            changeHistory = {
              id: randomUUID(),
              sessionId: next.id,
              revision: (state.artifactRevision ?? 0) + 1,
              kind: event.patchResult ? "patch" : "agent",
              action: event.patchResult ? "apply" : "commit",
              summary: event.patchResult?.patch.summary ?? "完整设计页面已更新",
              diff: { ...summarizeHtmlChange(run.snapshot?.state.html ?? "", event.html) },
              createdAt: Date.now()
            }
            if (run.annotations) {
              state.annotationHistory = [...(state.annotationHistory ?? []), run.annotations]
            }
            // Invalidate overlays only after finalization succeeds. Failed or
            // cancelled iterations retain their editable annotations for retry.
            state.comments = []
            state.draftComment = null
            state.activeCommentId = null
            state.drawStrokes = []
            state.drawElementHints = []
            state.drawNotes = []
            state.draftDrawNote = null
            if (!run.request.isIteration) state.activeMode = "edit"
            state.artifactRevision = (state.artifactRevision ?? 0) + 1
            state.appliedPatch = event.patchResult?.patch ?? null
            state.patchStatus = event.patchResult
              ? { phase: "applied", message: event.patchResult.patch.summary }
              : null
            state.canUndoPatch = !!event.patchResult
            state.canRedoPatch = false
            state.lastCompletedRunId = run.id
            state.tweaks =
              event.tweaks ??
              reconcileTweaks(
                readTweakDeclaration(event.html),
                state.draftPreview?.tweaks ?? state.tweaks,
                true
              )
            state.draftPreview = null
            state.generationMetrics = { ...state.generationMetrics, finishedAt: Date.now() }
            state.artifactPath = event.artifactPath ?? state.artifactPath
            state.artifactMetadata = event.metadata ?? state.artifactMetadata
            if (event.patchResult?.assetBackedPreview) {
              state.assetBackedPreview = true
              if (state.artifactMetadata) state.artifactMetadata.assetBackedPreview = true
            }
            state.variations = [] // DOM-specific preview documents are derived by the view.
            if (!event.patchResult) state.activeVariationId = null
            if (event.patchResult?.patch.mode !== "live") state.reloadKey++
            state.generationState = "done"
            assistant.content = event.patchResult
              ? `✓ ${event.patchResult.patch.summary}`
              : run.request.isIteration
                ? "✓ 设计已更新"
                : "✓ 设计已生成"
            if (run.request.cleanUserMsg)
              state.apiHistory = [
                ...(state.apiHistory ?? []),
                { role: "user", content: run.request.cleanUserMsg },
                { role: "assistant", content: assistant.content }
              ]
          } catch (error) {
            patchJournal = undefined
            event = { type: "error", error: error instanceof Error ? error.message : String(error) }
          }
        }
        terminal = true
      }
      if (event.type === "error" || event.type === "cancelled" || event.type === "interrupted") {
        const gatePending =
          event.type === "error" &&
          event.preserveGate === true &&
          event.errorCode === "design-gate-pending"
        if (event.type === "error")
          assistant.errorCode = event.errorCode ?? classifyDesignContextError(event.error)
        state.patchStatus = null
        const draft = state.draftPreview
        if (run.request.rollback) {
          const rollback = clone(run.request.rollback)
          delete rollback.requirementOrigin
          if (run.inputEdited) delete rollback.inputValue
          Object.assign(state, rollback)
        }
        if (run.composerSnapshot) {
          const composer: Partial<NonNullable<ActiveRun["composerSnapshot"]>> = clone(run.composerSnapshot)
          if (run.inputEdited) delete composer.inputValue
          Object.assign(state, composer)
        }
        state.draftPreview = draft ? { ...draft, status: "incomplete", phase: "sections" } : null
        state.generationState = gatePending
          ? "questions_ready"
          : event.type === "interrupted"
            ? "interrupted"
            : event.type === "cancelled"
              ? "cancelled"
              : "error"
        assistant.content = gatePending
          ? event.error ?? "候选页面已暂存，请完成 Stage 2 页面选择后再提交。"
          : event.type === "interrupted"
            ? "应用已退出，本次生成已中断。已保留生成记录，可以重试。"
            : event.type === "cancelled"
              ? "已停止生成，已保留现有记录。"
              : `${run.request.rollback ? "❌ 修改失败，已保留修改前版本。" : "❌"} ${event.error ?? "生成失败"}`
        if (run.request.kind === "canvas") {
          if (state.canvasRun) state.canvasRun = { ...state.canvasRun, outcome: "partial" }
          const batches = state.canvasRun?.committedBatches ?? 0
          const label =
            event.type === "error"
              ? (event.error ?? "画布运行失败")
              : event.type === "interrupted"
                ? "画布运行已中断"
                : "画布运行已停止"
          assistant.content = batches
            ? `${label}。已保留 ${batches} 批修改，可继续编辑或重试。`
            : `${label}。本次未提交画布修改。`
        }
        terminal = true
      }
    }
    if (terminal) {
      state.generationMetrics = { ...state.generationMetrics, finishedAt: Date.now() }
      assistant.isStreaming = false
      assistant.modelRetry = null
      state.pendingApproval = null
      next.activeRunId = null
      next.state.pendingUserInputs = []
      next.state.pendingUserInput = null
      this.deps.cancelUserInputs?.(next.id, run.id, "设计运行已结束")
    }
    assistant.reasoning = run.output.reasoning || undefined
    state.liveOutput = terminal ? null : run.output.snapshot()
    this.commit(
      next,
      events,
      undefined,
      terminal ? { id: run.id, status: state.generationState } : undefined,
      patchJournal,
      undefined,
      next.id,
      undefined,
      undefined,
      undefined,
      changeHistory
    )
    if (terminal) {
      const status = state.generationState === "done" || state.generationState === "questions_ready"
        ? "completed"
        : state.generationState === "error"
          ? "failed"
          : state.generationState === "cancelled"
            ? "cancelled"
            : "interrupted"
      const gatePending = events.some(
        (event) =>
          event.type === "error" &&
          event.preserveGate === true &&
          event.errorCode === "design-gate-pending"
      )
      if (!gatePending) {
        this.emitTelemetry(() => this.deps.telemetry?.runFinished({
          designSessionId: next.id,
          runId: run.id,
          status,
          durationMs: typeof state.generationMetrics?.startedAt === "number" ? Date.now() - state.generationMetrics.startedAt : undefined,
          sessionKind: next.meta.kind,
          sourceKind: next.state.sourceInfo?.kind ?? next.state.requirementOrigin?.kind
        }))
      }
      const canvasCommittedBatches = next.state.canvasRun?.committedBatches ?? 0
      if (
        !gatePending &&
        status === "completed" &&
        run.request.kind !== "questions" &&
        run.request.kind !== "answer" &&
        (run.request.kind !== "canvas" || canvasCommittedBatches > 0) &&
        !events.some(
          (event) =>
            event.type === "done" &&
            event.answer !== undefined &&
            !event.html &&
            !event.patchResult
        )
      ) this.emitTelemetry(() => this.deps.telemetry?.artifactCommitted({
        designSessionId: next.id,
        artifactRevision: run.request.kind === "canvas"
          ? next.state.canvas?.revision ?? 0
          : next.state.artifactRevision ?? 0,
        artifactKind: run.request.kind === "canvas" ? "canvas" : "generated",
        sessionKind: next.meta.kind,
        sourceKind: next.state.sourceInfo?.kind ?? next.state.requirementOrigin?.kind
      }))
    }
    run.pending.splice(0, events.length)
    if (terminal) {
      this.runApprovals.delete(run.id)
      this.active.delete(next.id)
      if (continueGenerating && state.brief && this.deps.continueBrief) {
        const brief = state.brief
        void this.deps
          .continueBrief({
            sessionId: next.id,
            requestId: `${run.request.requestId}:generate`,
            expectedBriefId: brief.id,
            expectedBriefRevision: brief.revision,
            expectedCanvasRevision: brief.canvasRevision,
            skip: true
          })
          .catch((error: unknown) => {
            if (!this.summaries.has(next.id)) return
            const failed = this.get(next.id)
            if (
              failed.activeRunId ||
              failed.state.brief?.id !== brief.id ||
              failed.state.brief.revision !== brief.revision ||
              failed.state.brief.status !== "pending"
            )
              return
            const message = error instanceof Error ? error.message : String(error)
            failed.state.generationState = "error"
            failed.state.messages.push({
              id: randomUUID(),
              role: "assistant",
              content: `启动设计失败：${message}`
            })
            this.commit(failed, [{ type: "run_failed", error: message }])
          })
        this.trimCache()
      } else if (continueGenerating && !state.brief) {
        try {
          this.start(
            {
              ...run.request,
              requestId: `${run.request.requestId}:generate`,
              kind: "agent",
              prompt: buildNewDesignPrompt(
                `${run.request.prompt}\n\n---\nNo clarifying answers were collected because the active design system already fixes visual direction.`,
                { designSystemId: state.selectedDesignSystemId, singleVariant: state.singleVariant }
              ),
              cleanUserMsg: run.request.prompt
            },
            /* userInitiated */ false
          )
        } catch (error) {
          if (!(error instanceof DesignRunValidationError)) throw error
          const message = error.message
          const failed = this.get(next.id)
          failed.state.generationState = "error"
          failed.state.liveOutput = null
          failed.state.pendingApproval = null
          failed.activeRunId = null
          const last = failed.state.messages.at(-1)
          if (last?.role === "assistant") {
            last.isStreaming = false
            last.modelRetry = null
            last.content = `❌ ${message}`
          } else {
            failed.state.messages.push({
              id: randomUUID(),
              role: "assistant",
              content: `❌ ${message}`,
              isStreaming: false
            })
          }
          this.commit(
            failed,
            [{ type: "run_failed", error: message }],
            undefined,
            undefined,
            undefined,
            undefined,
            failed.id
          )
          this.trimCache()
        }
      } else {
        this.trimCache()
      }
    }
  }

  patchHistory(id: string, operation: "undo" | "redo", revision: number): DesignSessionSnapshot {
    if (this.editing.has(id)) throw new Error("直接编辑正在保存")
    if (operation !== "undo" && operation !== "redo") throw new Error("撤销操作无效")
    const next = this.get(id)
    if (next.activeRunId || (next.state.artifactRevision ?? 0) !== revision)
      throw new Error("页面正在修改或版本已变化")
    const journal = this.store.lastPatch(id, operation)
    if (!journal) throw new Error("没有可撤销或重做的局部修改")
    const undo = operation === "undo"
    if (sourceHash(next.state.html) !== sourceHash(undo ? journal.afterHtml : journal.beforeHtml))
      throw new Error("后续源码已变化，不能覆盖后续修改")
    if (journal.direct) {
      const expectedState = undo ? journal.direct.after : journal.direct.before
      const desiredState = undo ? journal.direct.before : journal.direct.after
      const currentValues = next.state.tweaks ? effectiveTweaks(next.state.tweaks) : {}
      const expectedValues = expectedState ? effectiveTweaks(expectedState) : {}
      for (const key of journal.direct.keys) {
        if (currentValues[key] !== expectedValues[key])
          throw new Error("相关参数之后已调整，不能覆盖后续设置")
      }
      if (journal.direct.full && JSON.stringify(currentValues) !== JSON.stringify(expectedValues)) {
        throw new Error("页面参数之后已调整，无法撤销或重做完整改稿")
      }
      const restored = journal.direct.full
        ? clone(desiredState)
        : reconcileTweaks(desiredState?.declaration ?? null, next.state.tweaks)
      if (restored && journal.direct.full)
        restored.revision = (next.state.tweaks?.revision ?? restored.revision) + 1
      if (restored)
        for (const key of journal.direct.keys) {
          if (desiredState && Object.hasOwn(desiredState.overrides, key))
            restored.overrides[key] = desiredState.overrides[key]
          else delete restored.overrides[key]
        }
      next.state.tweaks = restored
    }
    const expected = undo ? journal.afterTweaks : journal.beforeTweaks
    const desired = undo ? journal.beforeTweaks : journal.afterTweaks
    const values = next.state.tweaks ? effectiveTweaks(next.state.tweaks) : {}
    if (Object.entries(expected).some(([key, value]) => values[key] !== value))
      throw new Error("补丁参数之后已被调整，不能覆盖后续设置")
    for (const [key, value] of Object.entries(desired)) {
      if (!next.state.tweaks) throw new Error("参数状态已变化")
      next.state.tweaks = editTweaks(next.state.tweaks, {
        scope: "artifact",
        baseRevision: next.state.tweaks.revision,
        operation: undo && journal.beforeOverrides?.[key] === null ? "reset" : "set",
        key,
        value
      })
    }
    this.deps.beforeUserMutation?.(id, `patch ${operation}`)
    next.state.html = undo ? journal.beforeHtml : journal.afterHtml
    next.state.artifactRevision = revision + 1
    next.state.appliedPatch = {
      ...journal.patch,
      id: randomUUID(),
      revision: revision + 1,
      summary: `${undo ? "撤销" : "重做"}：${journal.patch.summary}`
    }
    next.state.patchStatus = { phase: "applied", message: next.state.appliedPatch.summary }
    next.state.variations = []
    if (journal.patch.mode === "reload") next.state.reloadKey++
    next.state.canUndoPatch = !undo || this.store.hasOtherPatch(id, "undo", journal.id)
    next.state.canRedoPatch = undo || this.store.hasOtherPatch(id, "redo", journal.id)
    const assistantMessage = {
      id: randomUUID(),
      role: "assistant" as const,
      content: next.state.appliedPatch.summary,
      tags: ["patch-history"]
    }
    next.state.messages.push(assistantMessage)
    next.state.apiHistory = [
      ...(next.state.apiHistory ?? []),
      { role: "assistant", content: next.state.appliedPatch.summary }
    ]
    return this.commit(next, [{ type: "patch_history", operation }], undefined, undefined, {
      ...journal,
      action: operation
    })
  }

  private replayProjections(): void {
    if (!this.deps.project) return
    for (const entry of this.store.pendingProjections()) {
      if (this.deps.isMigrating?.(entry.id) || !this.summaries.has(entry.id)) continue
      try {
        const snapshot = this.sessions.get(entry.id) ?? this.ensureLoaded(entry.id)
        this.deps.project(clone(snapshot))
        this.store.projectionSaved(entry.id, entry.revision)
      } catch (error) {
        console.warn("[Design] Artifact projection pending; durable version retained", error)
      }
    }
  }
  syncArtifacts(): void {
    this.replayProjections()
  }

  canvasBusy(id: string): boolean {
    return this.active.get(id)?.request.kind === "canvas" || this.settlingCanvas.has(id)
  }

  async waitForCanvas(id: string): Promise<void> {
    await this.settlingCanvas.get(id)
  }

  stop(id: string): DesignSessionSnapshot {
    const run = this.active.get(id)
    if (run) {
      this.deps.cancelUserInputs?.(id, run.id, "设计运行已停止")
      if (run.request.kind === "canvas") this.deps.abort(run.id)
      this.receive(run, { type: "cancelled" })
      if (run.request.kind !== "canvas") this.deps.abort(run.id)
      else if (!this.settlingCanvas.has(id)) this.deps.canvasSettled?.(id)
    }
    return this.get(id)
  }

  retry(
    id: string,
    requestId: string,
    canvasTarget?: DesignRunRequest["canvasTarget"]
  ): DesignSessionSnapshot {
    const request = this.store.latestRequest(id)
    if (!request) throw new Error("没有可重试的生成任务")
    const selectedModelId = this.get(id).state.selectedModelId
    const state = this.get(id).state
    if (state.brief?.status === "invalidated" && request.kind === "questions")
      throw new Error("画布已更新，可在当前画布上继续编辑。")
    if (state.brief?.status === "pending" && request.kind !== "questions")
      throw new Error("请先确认需求或选择跳过澄清")
    return this.start({
      ...request,
      ...(selectedModelId ? { modelId: selectedModelId } : {}),
      requestId,
      freshAgentThread: request.kind === "agent",
      ...(request.kind === "canvas" ? { canvasTarget } : {}),
      resumeOnly: true,
      // Resume the page and its actual requirements, without reinjecting initial template HTML.
      resumeInstruction: request.resumeInstruction ?? request.cleanUserMsg ?? request.prompt
    })
  }

  commitImportedDesign(
    id: string,
    options: DesignCreationOptions & {
      createNew: boolean
      groupPosition?: number
      preferredModelId?: string
      titleOverride?: string
      workspacePath: string
      workspacePolicyVersion?: number
      html: string
      artifactPath: string
      artifactPackage: DesignArtifactPackageRef | null
      artifactMetadata: DesignArtifactMetadata
      sourceInfo: DesignSourceInfo
      requirementOrigin?: DesignRequirementOrigin
      userMessage: string
      assistantMessage: string
      preserveComposerDraft?: boolean
      designSystemId?: string | null
      designSystemName?: string | null
      designSystemCategory?: string | null
      routePath?: string
      pageRole?: DesignPageRole
      operation?: "external_import" | "group_expansion"
      telemetry?: { jobId?: string; commandId?: string; requestId?: string; importSource?: string; importMode?: "new_session" | "insert_existing" }
    }
  ): DesignSessionSnapshot {
    if (!/^ds_[a-zA-Z0-9_-]+$/.test(id)) throw new Error("设计会话 ID 无效")
    if (this.store.wasDeleted(id)) throw new Error("设计会话已删除")

    const tweaks = reconcileTweaks(readTweakDeclaration(options.html), null)
    const messages = [
      { id: randomUUID(), role: "user" as const, content: options.userMessage },
      { id: randomUUID(), role: "assistant" as const, content: options.assistantMessage }
    ]
    const apiHistory = [
      { role: "user" as const, content: options.userMessage },
      { role: "assistant" as const, content: "页面已还原，可继续编辑" }
    ]

    if (options.createNew) {
      if (this.summaries.has(id)) throw new Error("设计会话已存在")
      const now = Date.now()
      const state: TabState = {
        ...createDesignState(),
        html: options.html,
        sourceInfo: options.sourceInfo,
        generationState: "done",
        rightTab: "design",
        tweaksOn: true,
        tweaks,
        artifactRevision: 1,
        reloadKey: 1,
        artifactPath: options.artifactPath,
        artifactPackage: options.artifactPackage,
        artifactMetadata: options.artifactMetadata,
        selectedDesignSystemId: options.designSystemId ?? null,
        ...(options.preferredModelId && { selectedModelId: options.preferredModelId }),
        messages,
        apiHistory
      }
      const meta: SessionMeta = {
        id,
        groupId: options.groupId ?? null,
        groupPosition: options.groupPosition ?? 0,
        title: options.titleOverride ?? options.sourceInfo.label,
        titleOverride: options.titleOverride,
        kind: options.sourceInfo.kind,
        sourceLabel: options.sourceInfo.label,
        createdAt: now,
        updatedAt: now,
        lastSubmittedAt: this.nextSubmissionTime(),
        designSystemId: options.designSystemId ?? null,
        designSystemName: options.designSystemName ?? null,
        designSystemCategory: options.designSystemCategory ?? null,
        artifactPath: options.artifactPath,
        thumbnailText: options.artifactMetadata.preview?.thumbnailText
      }
      const committed = this.commit(
        {
          id,
          seq: 0,
          meta,
          state,
          settings: initialDesignSettings(options.initialSettings),
          settingsRevision: 0,
          workspacePath: options.workspacePath,
          workspacePolicyVersion: options.workspacePolicyVersion,
          activeRunId: null,
          lastSeenSeq: 0
        },
        [{ type: "created" }],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        options.requirementOrigin,
        options.routePath
          ? {
              routePath: options.routePath,
              pageRole: options.pageRole ?? "screen",
              sourceEntryPath: options.artifactPackage?.entryPath ?? options.routePath
            }
          : undefined
      )
      this.replayProjections()
      const operation = options.operation ?? "external_import"
      const baseTelemetry = {
        designSessionId: committed.id,
        sessionKind: committed.meta.kind,
        sourceKind: committed.state.sourceInfo?.kind,
        ...options.telemetryContext
      }
      this.emitTelemetry(() => this.deps.telemetry?.sessionCreated(baseTelemetry))
      if (operation === "external_import") {
        this.emitTelemetry(() => this.deps.telemetry?.importCompleted({
          ...baseTelemetry,
          requestId: options.telemetry?.requestId,
          jobId: options.telemetry?.jobId,
          commandId: options.telemetry?.commandId,
          importSource: options.telemetry?.importSource ?? options.sourceInfo.kind,
          importMode: "new_session"
        }))
      }
      this.emitTelemetry(() => this.deps.telemetry?.artifactCommitted({
        ...baseTelemetry,
        artifactRevision: committed.state.artifactRevision ?? 1,
        artifactKind: operation === "group_expansion" ? "group_expansion" : "import"
      }))
      return committed
    }

    this.assertNoPendingEdit(id)
    const next = this.get(id)
    if (next.activeRunId || busy(next.state)) {
      throw new Error("请先停止当前设计生成，再导入新页面")
    }

    const composerDraft = options.preserveComposerDraft
      ? {
          inputValue: next.state.inputValue,
          attachedFiles: next.state.attachedFiles,
          attachedImage: next.state.attachedImage,
          codeContext: next.state.codeContext,
          selectedSkill: next.state.selectedSkill,
          selectedModelId: next.state.selectedModelId
        }
      : {
          inputValue: "",
          attachedFiles: null,
          attachedImage: null,
          codeContext: null,
          selectedSkill: null
        }

    next.workspacePath = options.workspacePath
    next.state = {
      ...next.state,
      ...composerDraft,
      brief: undefined,
      outputMode: "html",
      attachedPageAssets: [],
      assetBackedPreview: options.artifactMetadata.assetBackedPreview,
      messages,
      apiHistory,
      html: options.html,
      sourceInfo: options.sourceInfo,
      generationState: "done",
      questions: [],
      answers: {},
      originalPrompt: options.userMessage,
      rightTab: "design",
      variations: [],
      activeVariationId: null,
      tweaksOn: true,
      tweaks,
      activeMode: null,
      comments: [],
      draftComment: null,
      activeCommentId: null,
      drawStrokes: [],
      drawElementHints: [],
      drawNotes: [],
      draftDrawNote: null,
      selectedElement: null,
      pendingApproval: null,
      draftPreview: null,
      generationMetrics: {},
      liveOutput: null,
      lastCompletedRunId: null,
      appliedPatch: null,
      patchStatus: null,
      patchMetrics: undefined,
      canUndoPatch: false,
      canRedoPatch: false,
      retryPrompt: null,
      retryIsIteration: false,
      retryCleanMsg: null,
      retrySkill: null,
      artifactRevision: (next.state.artifactRevision ?? 0) + 1,
      reloadKey: (next.state.reloadKey ?? 0) + 1,
      artifactPath: options.artifactPath,
      artifactPackage: options.artifactPackage,
      artifactMetadata: options.artifactMetadata,
      selectedDesignSystemId:
        options.designSystemId !== undefined
          ? options.designSystemId
          : next.state.selectedDesignSystemId
    }
    next.meta = {
      ...next.meta,
      title: options.sourceInfo.label,
      kind: options.sourceInfo.kind,
      sourceLabel: options.sourceInfo.label,
      updatedAt: Date.now(),
      designSystemId:
        options.designSystemId !== undefined ? options.designSystemId : next.meta.designSystemId,
      designSystemName:
        options.designSystemName !== undefined
          ? options.designSystemName
          : next.meta.designSystemName,
      designSystemCategory:
        options.designSystemCategory !== undefined
          ? options.designSystemCategory
          : next.meta.designSystemCategory
    }
    const committed = this.commit(
      next,
      [{ type: "imported" }],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      options.requirementOrigin
    )
    this.replayProjections()
    const operation = options.operation ?? "external_import"
    const baseTelemetry = {
      designSessionId: committed.id,
      sessionKind: committed.meta.kind,
      sourceKind: committed.state.sourceInfo?.kind,
      ...options.telemetryContext
    }
    if (operation === "external_import") {
      this.emitTelemetry(() => this.deps.telemetry?.importCompleted({
        ...baseTelemetry,
        requestId: options.telemetry?.requestId,
        jobId: options.telemetry?.jobId,
        commandId: options.telemetry?.commandId,
        importSource: options.telemetry?.importSource ?? options.sourceInfo.kind,
        importMode: "insert_existing"
      }))
    }
    this.emitTelemetry(() => this.deps.telemetry?.artifactCommitted({
      ...baseTelemetry,
      artifactRevision: committed.state.artifactRevision ?? 1,
      artifactKind: operation === "group_expansion" ? "group_expansion" : "import"
    }))
    return committed
  }

  recoverRequirementOrigin(
    id: string,
    expectedSeq: number,
    origin: DesignRequirementOrigin
  ): DesignSessionSnapshot {
    this.assertNoPendingEdit(id)
    const next = this.get(id)
    if (
      next.seq !== expectedSeq ||
      next.activeRunId ||
      next.state.draftPreview ||
      (next.state.requirementOrigin?.generationScope === "delta" &&
        next.state.requirementOrigin.baseline)
    )
      throw new Error("设计来源已变化，请重新确认原始文件")
    return this.commit(
      next,
      [{ type: "edited", fields: ["requirementOrigin"] }],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      origin
    )
  }

  patchSettings({
    id,
    expectedRevision,
    patch
  }: DesignSessionSettingsPatch): DesignSessionSnapshot {
    validateDesignSettingsPatch(patch)
    const next = this.get(id)
    if ((next.settingsRevision ?? 0) !== expectedRevision) throw new Error("会话设置已更新，请重试")
    const current = next.settings ?? DEFAULT_DESIGN_SESSION_SETTINGS
    const settings = { ...current, ...patch }
    if (
      current.memoryEnabled === settings.memoryEnabled &&
      current.outputStyle === settings.outputStyle
    )
      return next
    next.settings = settings
    next.settingsRevision = expectedRevision + 1
    return this.commit(next, [{ type: "settings_changed" }])
  }

  setWorkspace(
    id: string,
    path: string,
    statePatch?: Partial<Pick<TabState, "artifactPath" | "artifactPackage" | "artifactMetadata">>,
    workspacePolicyVersion?: number
  ): DesignSessionSnapshot {
    this.assertNoPendingEdit(id)
    const next = this.get(id)
    if (!path.trim()) throw new Error("工作目录不能为空")
    if (
      next.workspacePath === path &&
      !statePatch &&
      (workspacePolicyVersion === undefined ||
        workspacePolicyVersion === next.workspacePolicyVersion)
    )
      return next
    if (next.activeRunId) throw new Error("设计运行中无法切换工作目录，请先停止任务")
    next.workspacePath = path
    if (workspacePolicyVersion !== undefined) next.workspacePolicyVersion = workspacePolicyVersion
    if (statePatch) {
      if (statePatch.artifactPath !== undefined) next.state.artifactPath = statePatch.artifactPath
      if (statePatch.artifactPackage !== undefined)
        next.state.artifactPackage = statePatch.artifactPackage
      if (statePatch.artifactMetadata !== undefined)
        next.state.artifactMetadata = statePatch.artifactMetadata
    }
    return this.commit(next, [{ type: "edited", fields: ["workspacePath"] }])
  }

  interruptAll(): void {
    this.deps.onRuntimeRestore?.()
    for (const run of [...this.active.values()]) {
      this.deps.cancelUserInputs?.(run.request.designSessionId, run.id, "应用已退出，设计运行已中断")
      this.receive(run, { type: "interrupted" })
      this.deps.abort(run.id)
    }
  }

  approvalForRun(id: string, runId: string, request: TabState["pendingApproval"]): void {
    const run = this.active.get(id)
    const requestId = request?._orchestratorRequestId
    if (run?.id !== runId || !request || !requestId) return
    const queue = this.runApprovals.get(runId) ?? new Map()
    if (queue.has(requestId)) return
    queue.set(requestId, request)
    this.runApprovals.set(runId, queue)
    if (queue.size === 1) this.receive(run, { type: "approval", event: request })
  }

  approval(threadId: string, request: TabState["pendingApproval"]): void {
    for (const run of this.active.values()) {
      const snapshot =
        this.sessions.get(run.request.designSessionId) ??
        this.ensureLoaded(run.request.designSessionId, run.request.designSessionId)
      const base = makeThreadId(run)
      if (threadId !== base && !threadId.startsWith(`${base}_`)) continue
      if (
        snapshot.state.pendingApproval?._orchestratorRequestId === request?._orchestratorRequestId
      )
        continue
      this.receive(run, { type: request ? "approval" : "approval_resolved", event: request })
    }
  }

  approvalRemoved(requestId: string): void {
    for (const run of this.active.values()) {
      const queue = this.runApprovals.get(run.id)
      if (queue?.has(requestId)) {
        const wasFirst = queue.keys().next().value === requestId
        queue.delete(requestId)
        if (wasFirst) {
          const next = queue.values().next().value
          this.receive(
            run,
            next
              ? { type: "approval", event: next }
              : { type: "approval_resolved", event: requestId }
          )
        }
        return
      }
      if (
        this.sessions.get(run.request.designSessionId)?.state.pendingApproval
          ?._orchestratorRequestId === requestId
      ) {
        this.receive(run, { type: "approval_resolved", event: requestId })
      }
    }
  }

  markRead(id: string, seq: number): void {
    const summary = this.summaries.get(id)
    if (!summary) throw new Error("设计会话不存在")
    const current = this.sessions.get(id)
    const currentSeq = current?.seq ?? summary.seq
    const currentLastSeenSeq = current?.lastSeenSeq ?? summary.lastSeenSeq
    const currentMeta = current?.meta ?? summary.meta
    const lastSeenSeq = Math.min(currentSeq, Math.max(currentLastSeenSeq, seq))
    if (lastSeenSeq === currentLastSeenSeq) return
    const meta = { ...currentMeta, unread: lastSeenSeq < (currentMeta.lastActivitySeq ?? 0) }
    const changed = currentLastSeenSeq < (currentMeta.lastActivitySeq ?? 0) !== meta.unread
    const nextSeq = currentSeq + Number(changed)
    this.store.markRead(id, lastSeenSeq, meta.unread, nextSeq)
    this.summaries.set(id, { ...summary, seq: nextSeq, meta: clone(meta), lastSeenSeq })
    if (current) this.touchCachedSession(id, { ...current, seq: nextSeq, meta, lastSeenSeq })
    if (changed)
      this.deps.publish({
        id,
        baseSeq: currentSeq,
        seq: nextSeq,
        metadataOnly: true,
        meta,
        lastSeenSeq
      })
  }

  remove(id: string, canvasWorkspace?: string, htmlWorkspace?: string): void {
    const summary = this.summaries.get(id)
    if (!summary) throw new Error("设计会话不存在")
    if (this.active.has(id)) this.stop(id)
    const latestSummary = this.summaries.get(id)
    const seq = (latestSummary?.seq ?? summary.seq) + 1
    this.store.remove(id, canvasWorkspace, htmlWorkspace)
    this.emitTelemetry(() => this.deps.telemetry?.sessionDeleted({
      designSessionId: id,
      sessionKind: summary.meta.kind
    }))
    this.sessions.delete(id)
    this.summaries.delete(id)
    this.committedInSession.delete(id)
    this.unpersistedErrorSessions.delete(id)
    this.deps.publish({
      id,
      seq,
      meta: { id, title: "", createdAt: 0, updatedAt: 0 },
      deleted: true
    })
  }

  private commit(
    next: DesignSessionSnapshot,
    events: unknown[],
    request?: DesignRunRequest,
    completedRun?: { id: string; status: string },
    patchJournal?: DesignPatchJournal,
    editReceipt?: DesignEditReceipt,
    keepPinnedId?: string,
    canvasCommit?: CanvasCommit,
    trustedOrigin?: DesignRequirementOrigin,
    route?: { routePath: string; pageRole: DesignPageRole; sourceEntryPath: string },
    changeHistory?: DesignChangeHistory
  ): DesignSessionSnapshot {
    const current = this.sessions.get(next.id)
    if (current && next.seq < current.seq) {
      for (const key of DESIGN_LIGHT_UI_FIELDS)
        Object.assign(next.state, { [key]: current.state[key] })
      next.meta.titleOverride = current.meta.titleOverride
      if ((current.settingsRevision ?? 0) > (next.settingsRevision ?? 0)) {
        next.settings = current.settings
        next.settingsRevision = current.settingsRevision
      }
      next.seq = current.seq
    }
    const summary = this.summaries.get(next.id)
    next.seq = Math.max(next.seq, summary?.seq ?? 0)
    next.lastSeenSeq = Math.max(next.lastSeenSeq, summary?.lastSeenSeq ?? 0)
    const origin = trustedOrigin ?? current?.state.requirementOrigin
    if (origin) next.state.requirementOrigin = clone(origin)
    else delete next.state.requirementOrigin
    const previousDraft = current?.state.draftPreview
    next.state.singleVariant =
      !!current?.state.singleVariant ||
      !!next.state.singleVariant ||
      isSingleDesignVariant(next.state, next.meta)
    next.seq++
    next.meta.updatedAt = Date.now()
    next.meta.title =
      next.meta.titleOverride ??
      (next.state.sourceInfo?.label ||
        next.state.messages.find((m) => m.role === "user")?.content.slice(0, 24) ||
        next.meta.title)
    next.meta.artifactPath = next.state.artifactPath ?? undefined
    next.meta.thumbnailText = next.state.artifactMetadata?.preview?.thumbnailText
    next.meta.generationState = next.state.pendingApproval
      ? "waiting_approval"
      : next.state.generationState
    if (
      events.some(
        (event) =>
          !["created", "edited", "settings_changed"].includes(
            String((event as { type?: string }).type)
          )
      )
    )
      next.meta.lastActivitySeq = next.seq
    next.meta.unread = next.lastSeenSeq < (next.meta.lastActivitySeq ?? 0)
    // The INSERT/UPDATE transaction returns the authoritative columns, even for a buffered run.
    const membership = this.store.save(
      next,
      events,
      request,
      completedRun,
      patchJournal,
      editReceipt,
      canvasCommit,
      trustedOrigin,
      route,
      changeHistory,
      { afterSaveInTransaction: () => this.deps.afterSessionSaveInTransaction?.(next, request) }
    )
    Object.assign(next.meta, membership)
    this.committedInSession.add(next.id)
    this.unpersistedErrorSessions.delete(next.id)
    this.updateSummary(next)
    this.touchCachedSession(next.id, clone(next))
    this.trimCache(keepPinnedId ?? next.id)
    if (patchJournal) this.replayProjections()
    const result = clone(next)
    const draft = result.state.draftPreview
    const draftHtmlOmitted =
      !!draft && previousDraft?.runId === draft.runId && previousDraft.revision === draft.revision
    const published = draftHtmlOmitted
      ? { ...result, state: { ...result.state, draftPreview: { ...draft!, html: "" } } }
      : result
    this.deps.publish({
      id: next.id,
      seq: next.seq,
      meta: result.meta,
      snapshot: published,
      ...(draftHtmlOmitted ? { draftHtmlOmitted: true } : {})
    })
    return result
  }
}

export function makeThreadId(run: Pick<ActiveRun, "id" | "request">): string {
  return makeDesignAgentThreadId(
    run.request.freshAgentThread
      ? `retry_${run.id}_${run.request.designSessionId}`
      : run.request.designSessionId,
    "design-main"
  )
}
