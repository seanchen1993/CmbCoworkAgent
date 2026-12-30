import type {
  DesignSessionSettings,
  DesignGroupApi,
  DesignGroupMeta,
  DesignGroupSummary,
  DesignGroupsChanged,
  DesignGroupDeleteProgress,
  DesignGroupDeleteRequest,
  DesignGroupCreateRequest,
  DesignGroupRenameRequest,
  DesignGroupDefaultsRequest,
  DesignPinRequest,
  DesignReorderRequest,
  DesignGroupPromoteRequest,
  DesignSessionGroupRequest,
  DesignSessionExpandToGroupRequest,
  DesignSessionExpandToGroupResult
} from "../../../../shared/managed-design-session"
import type { CanvasAttachment } from "../../../../shared/design-canvas"
import type { DesignPageAssetRef } from "../../../../shared/design-assets"
import { isDesignUiPatch } from "../../../../shared/design-ui-patch"
import {
  createDesignState,
  type DesignSessionChange,
  type DesignSessionApi,
  type DesignSessionExportResult,
  type DesignSessionSnapshot,
  type DesignSessionSeed,
  type DesignSessionCreateRequest,
  type DesignRequirementWorkspace,
  type DesignRequirementWorkspaceRequest,
  type DesignRunRequest,
  type DesignBriefAnswer,
  type DesignBriefConfirmation,
  type DesignOutputMode,
  type SessionMeta,
  type TabState
} from "../../../../shared/managed-design-session"
import type { DesignGoalControlResult, DesignGoalEvent, DesignGoalProjection } from "../../../../shared/design-goal"
import type { CanvasPlanningProfile } from "../../../../shared/design-canvas-plan"
import type { DesignGroupRoute, DesignPageRole } from "../../../../shared/design-group-route"
import type { DesignGroupFlowMap } from "../../../../shared/design-group-flow"
import type { DesignGroupExportResult } from "../../../../shared/design-group-export"
import type { DesignGateAnswer, DesignGateCheckpoint, DesignGateStage } from "../../../../shared/design-gates"
import type { DesignTweakCommand } from "../../../../shared/design-tweaks"
import type { DesignEditCommand, DesignEditableDocument } from "../../../../shared/design-edit"
import type { FileAttachment } from "./types"
import {
  compareDesignGroupOrder,
  compareDesignSessionOrder,
  withDesignSessionOrder
} from "../../../../shared/design-session-order"

/** One client per renderer, not per DesignView. Sequenced snapshots make reconnect idempotent. */
export function designPageAssetRequest(assets: readonly DesignPageAssetRef[]) {
  return assets.length
    ? {
        pageAssetIds: [...new Set(assets.map(({ assetId }) => assetId))],
        pageAssetNotes: Object.fromEntries(
          assets.map(({ assetId, role, note }) => [
            assetId,
            { role: role ?? "content-image", note }
          ])
        )
      }
    : {}
}

export class DesignSessionClient {
  private readonly groups = new Map<string, DesignGroupSummary>()
  private groupRevision = -1
  private readonly deleted = new Set<string>()
  private readonly groupListeners = new Set<(event: DesignGroupsChanged) => void>()
  private readonly progressListeners = new Set<(event: DesignGroupDeleteProgress) => void>()
  private readonly operations = new Map<string, number>()
  private readonly snapshots = new Map<string, DesignSessionSnapshot>()
  private readonly metas = new Map<string, SessionMeta>()
  private readonly listeners = new Set<() => void>()
  private readonly pending = new Map<string, Promise<unknown>>()
  private readonly pendingRuns = new Map<string, Promise<unknown>>()
  private readonly submissions = new Map<string, { requestId: string; nextInput?: string }>()
  private readonly inputDrafts = new Map<
    string,
    {
      inputValue: string
      timer: ReturnType<typeof setTimeout>
      promise: Promise<DesignSessionSnapshot>
      resolve: (snapshot: DesignSessionSnapshot) => void
      reject: (error: unknown) => void
    }
  >()
  private readonly opened = new Set<string>()
  private connected = false
  private readonly versions = new Map<string, number>()
  private readonly openVersions = new Map<string, number>()

  private canvasAttachment?: CanvasAttachment

  constructor(private readonly api: DesignSessionApi) {}

  setCanvasAttachment(attachment: CanvasAttachment) {
    this.canvasAttachment = attachment
  }

  getCanvasAttachment(sessionId: string) {
    return this.canvasAttachment?.sessionId === sessionId ? this.canvasAttachment : undefined
  }

  clearCanvasAttachment(attachment: CanvasAttachment) {
    if (this.canvasAttachment?.attachmentId === attachment.attachmentId)
      this.canvasAttachment = undefined
  }

  getGateCheckpoint(sessionId: string, stage: DesignGateStage): Promise<DesignGateCheckpoint | null> {
    if (!this.api.getGateCheckpoint) return Promise.resolve(null)
    return this.api.getGateCheckpoint(sessionId, stage)
  }

  startGate(request: { sessionId: string; stage: DesignGateStage; runId: string; payload: unknown }): Promise<DesignGateCheckpoint> {
    if (!this.api.startGate) return Promise.reject(new Error("当前应用不支持设计门控"))
    return this.api.startGate(request)
  }

  submitGateAnswer(answer: Omit<DesignGateAnswer, "windowId">): Promise<DesignGateCheckpoint> {
    if (!this.api.submitGateAnswer) return Promise.reject(new Error("当前应用不支持设计门控"))
    return this.api.submitGateAnswer(answer)
  }

  cancelGate(sessionId: string, stage: DesignGateStage): Promise<DesignGateCheckpoint> {
    if (!this.api.cancelGate) return Promise.reject(new Error("当前应用不支持设计门控"))
    return this.api.cancelGate({ sessionId, stage })
  }

  goalControl(sessionId: string, message: string, options?: { modelId?: string }): Promise<DesignGoalControlResult> {
    if (!this.api.goalControl) return Promise.reject(new Error("当前应用不支持 Design Goal"))
    return this.api.goalControl(sessionId, message, options)
  }

  getGoalState(sessionId: string): Promise<DesignGoalProjection> {
    if (!this.api.getGoalState) return Promise.resolve({ state: null, events: [], latestCheckpoint: null })
    return this.api.getGoalState(sessionId)
  }

  getGoalEvents(sessionId: string, limit?: number): Promise<DesignGoalEvent[]> {
    if (!this.api.getGoalEvents) return Promise.resolve([])
    return this.api.getGoalEvents(sessionId, limit)
  }

  async flushCanvas(sessionId?: string) {
    const attachment = this.canvasAttachment
    if (sessionId && attachment?.sessionId !== sessionId) throw new Error("画布尚未就绪")
    if (!attachment) return
    await window.api.design.canvas.flush(attachment)
    if (sessionId && this.canvasAttachment !== attachment)
      throw new Error("画布已切换，无法确认编辑已保存")
  }

  async inspectCanvas(sessionId: string, selection?: string[]): Promise<unknown> {
    await this.flushCanvas(sessionId)
    return window.api.design.canvas.inspect({ sessionId, selection })
  }

  connect(): void {
    if (this.connected) return
    this.connected = true
    this.api.onChange((change) => this.accept(change))
    this.api.onGroupsChanged?.((event) => this.acceptGroups(event))
    this.api.onGroupDeleteProgress?.((event) => {
      for (const listener of this.progressListeners) listener(event)
    })
  }

  private accept(change: DesignSessionChange): void {
    if (this.deleted.has(change.id)) return
    if ((this.versions.get(change.id) ?? -1) > change.seq) return
    // A mutation can arrive through both the change event and its IPC reply.
    // Still accept a full open reply after a metadata-only event at the same seq.
    const carriesGoalProjection = change.goal !== undefined || change.snapshot?.goal !== undefined
    if (
      this.versions.get(change.id) === change.seq &&
      !change.deleted &&
      (!change.snapshot || this.snapshots.get(change.id)?.seq === change.seq) &&
      !carriesGoalProjection
    )
      return
    if (change.metadataOnly) {
      const cached = this.snapshots.get(change.id)
      if (cached && cached.seq === change.baseSeq) {
        change = {
          ...change,
          snapshot: {
            ...cached,
            seq: change.seq,
            meta: change.meta,
            lastSeenSeq: change.lastSeenSeq ?? cached.lastSeenSeq
          }
        }
      } else if (this.opened.has(change.id)) {
        void this.api
          .open(change.id)
          .then((snapshot) => this.apply(snapshot))
          .catch(console.error)
      }
    }
    if (change.uiPatch) {
      const cached = this.snapshots.get(change.id)
      if (!cached || cached.seq !== change.baseSeq) {
        if (this.opened.has(change.id))
          void this.api
            .open(change.id)
            .then((snapshot) => this.apply(snapshot))
            .catch(console.error)
        return
      }
      change = {
        ...change,
        snapshot: {
          ...cached,
          seq: change.seq,
          meta: change.meta,
          state: { ...cached.state, ...change.uiPatch }
        }
      }
    }
    if (change.draftHtmlOmitted && change.snapshot?.state.draftPreview) {
      const cached = this.snapshots.get(change.id)?.state.draftPreview
      const draft = change.snapshot.state.draftPreview
      if (!cached || cached.runId !== draft.runId || cached.revision !== draft.revision) {
        if (this.opened.has(change.id))
          void this.api
            .open(change.id)
            .then((snapshot) => this.apply(snapshot))
            .catch(console.error)
        return
      }
      change = {
        ...change,
        snapshot: {
          ...change.snapshot,
          state: { ...change.snapshot.state, draftPreview: { ...draft, html: cached.html } }
        }
      }
    }
    this.versions.set(change.id, change.seq)
    if (change.deleted) {
      this.deleted.add(change.id)
      this.snapshots.delete(change.id)
      this.metas.delete(change.id)
      this.opened.delete(change.id)
    } else {
      const meta = withDesignSessionOrder(change.meta, this.metas.get(change.id)?.lastSubmittedAt)
      this.metas.set(change.id, meta)
      if (change.snapshot) {
        this.snapshots.set(change.id, { ...change.snapshot, meta })
        this.preserveNextInput(change.snapshot)
      }
    }
    this.notify()
  }

  private preserveNextInput({ id, state }: DesignSessionSnapshot): void {
    const submission = this.submissions.get(id)
    if (
      !submission ||
      !state.messages.some(
        (message) => message.role === "user" && message.id === submission.requestId
      )
    )
      return
    this.submissions.delete(id)
    // A new draft saved during run preparation can precede the server's composer clear.
    // Let any newer debounced or in-flight write win, even after the view detaches.
    const inputValue = submission.nextInput
    if (!inputValue || state.inputValue || this.inputDrafts.has(id)) return
    void this.enqueue(
      id,
      async () => {
        if (this.get(id)?.state.inputValue === "") await this.sendPatch(id, { inputValue })
      },
      "edit"
    ).catch(console.error)
  }

  private apply(snapshot: DesignSessionSnapshot): DesignSessionSnapshot {
    this.accept({ id: snapshot.id, seq: snapshot.seq, meta: snapshot.meta, snapshot })
    const current = this.snapshots.get(snapshot.id)
    if (!current) throw new Error("设计已删除或已切换")
    return current
  }

  ingest(snapshot: DesignSessionSnapshot): DesignSessionSnapshot {
    return this.apply(snapshot)
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  get(id: string): DesignSessionSnapshot | undefined {
    return this.snapshots.get(id)
  }
  list(): SessionMeta[] {
    return [...this.metas.values()].sort(compareDesignSessionOrder)
  }

  async refreshDirectory(): Promise<void> {
    const [index, directory] = await Promise.all([this.api.list(), this.api.listGroups?.()])
    const ids = new Set(index.map((item) => item.id))
    for (const id of this.metas.keys()) if (!ids.has(id)) this.forget(id)
    this.mergeIndex(index)
    if (directory) this.acceptGroups(directory)
    this.notify()
  }

  private mergeIndex(index: SessionMeta[]): void {
    for (const meta of index) {
      // List and legacy migration replies have no seq. They can fill missing rows,
      // but can never supersede a sequenced event or an acknowledged mutation.
      if (this.deleted.has(meta.id) || this.metas.has(meta.id)) continue
      this.metas.set(
        meta.id,
        withDesignSessionOrder(meta, this.metas.get(meta.id)?.lastSubmittedAt)
      )
    }
  }

  async initialize(seeds: DesignSessionSeed[]): Promise<void> {
    this.connect() // Before list/migration/open: live events can race IPC replies.
    const [index, directory] = await Promise.all([this.api.list(), this.api.listGroups?.()])
    if (directory) this.acceptGroups(directory)
    this.mergeIndex(index)
    if (seeds.length) {
      this.mergeIndex(await this.api.migrate(seeds))
    }
    this.notify()
  }

  private acceptGroups(event: DesignGroupsChanged) {
    if (!event || !Number.isFinite(event.revision) || !Array.isArray(event.groups)) return
    if (event.revision <= this.groupRevision) return
    this.groupRevision = event.revision
    this.groups.clear()
    for (const group of event.groups) this.groups.set(group.id, group)
    for (const listener of this.groupListeners) listener(event)
    this.notify()
  }

  onGroupsChanged(listener: (event: DesignGroupsChanged) => void) {
    this.groupListeners.add(listener)
    return () => {
      this.groupListeners.delete(listener)
    }
  }

  onGroupDeleteProgress(listener: (event: DesignGroupDeleteProgress) => void) {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  listGroups(): DesignGroupSummary[] {
    // A session can finish or be read without the group directory changing.
    const live = new Map<string, DesignGroupSummary>()
    for (const group of this.groups.values()) {
      live.set(group.id, {
        ...group,
        childCount: 0,
        approvalCount: 0,
        runningCount: 0,
        unreadCount: 0,
        lastActivityAt: group.updatedAt
      })
    }
    for (const meta of this.metas.values()) {
      const group = meta.groupId && live.get(meta.groupId)
      if (!group) continue
      group.childCount++
      if (meta.generationState === "waiting_approval") group.approvalCount++
      else if (meta.generationState === "generating" || meta.generationState === "asking")
        group.runningCount++
      if (meta.unread) group.unreadCount++
      group.lastActivityAt = Math.max(group.lastActivityAt, meta.updatedAt)
    }
    return [...live.values()].sort(compareDesignGroupOrder)
  }

  isPending(id: string) {
    return this.operations.has(id)
  }

  private async operation<T>(id: string, action: (api: DesignGroupApi) => Promise<T>) {
    this.operations.set(id, (this.operations.get(id) ?? 0) + 1)
    this.notify()
    try {
      return await this.enqueue(id, () => action(this.api as DesignGroupApi))
    } finally {
      const remaining = (this.operations.get(id) ?? 1) - 1
      if (remaining) this.operations.set(id, remaining)
      else this.operations.delete(id)
      this.notify()
    }
  }

  private groupMutation(id: string, mutate: (api: DesignGroupApi) => Promise<DesignGroupMeta>) {
    return this.operation(id, async (api) => {
      const revision = this.groupRevision
      const group = await mutate(api)
      // Mutation replies have no revision. Only a directory may replace live records.
      if (revision === this.groupRevision && api.listGroups)
        this.acceptGroups(await api.listGroups())
      return this.groups.get(group.id) ?? group
    })
  }

  createGroup(request: DesignGroupCreateRequest) {
    return this.groupMutation("group-create", (api) => api.createGroup(request))
  }
  renameGroup(request: DesignGroupRenameRequest) {
    return this.groupMutation(request.id, (api) => api.renameGroup(request))
  }
  setGroupDefaults(request: DesignGroupDefaultsRequest) {
    return this.groupMutation(request.id, (api) => api.setGroupDefaults(request))
  }
  setGroupPinned(request: DesignPinRequest) {
    return this.groupMutation(request.id, (api) => api.setGroupPinned(request))
  }
  reorderGroup(request: DesignReorderRequest) {
    return this.groupMutation(request.id, (api) => api.reorderGroup(request))
  }
  promoteSessionToGroup(request: DesignGroupPromoteRequest) {
    return this.groupMutation(request.id, (api) => api.promoteSessionToGroup(request))
  }
  expandSessionToGroup(request: DesignSessionExpandToGroupRequest): Promise<DesignSessionExpandToGroupResult> {
    return this.operation(request.sessionId, async (api) => {
      if (!api.expandSessionToGroup) throw new Error("当前版本不支持设计组扩展")
      const result = await api.expandSessionToGroup(request)
      if (api.listGroups) this.acceptGroups(await api.listGroups())
      return result
    })
  }

  private membership(id: string, mutate: (api: DesignGroupApi) => Promise<SessionMeta>) {
    return this.operation(id, async (api) => {
      const version = this.versions.get(id)
      const meta = await mutate(api)
      if (!this.deleted.has(id) && this.versions.get(id) === version) {
        this.metas.set(id, withDesignSessionOrder(meta, this.metas.get(id)?.lastSubmittedAt))
        const cached = this.snapshots.get(id)
        if (cached) this.snapshots.set(id, { ...cached, meta })
      }
      return this.metas.get(id)
    })
  }

  setSessionGroup(request: DesignSessionGroupRequest) {
    return this.membership(request.id, (api) => api.setSessionGroup(request))
  }
  reorderSession(request: DesignReorderRequest) {
    return this.membership(request.id, (api) => api.reorderSession(request))
  }
  setSessionPinned(request: DesignPinRequest) {
    return this.membership(request.id, (api) => api.setSessionPinned(request))
  }

  listGroupRoutes(groupId: string): Promise<DesignGroupRoute[]> {
    return (this.api as DesignGroupApi).listGroupRoutes(groupId)
  }
  getGroupFlowMap(groupId: string): Promise<DesignGroupFlowMap> {
    const api = this.api as DesignGroupApi
    if (!api.getGroupFlowMap) throw new Error("当前版本不支持设计组流程图")
    return api.getGroupFlowMap(groupId)
  }

  resolveGroupRoute(groupId: string, routePath: string): Promise<DesignGroupRoute | null> {
    return (this.api as DesignGroupApi).resolveGroupRoute(groupId, routePath)
  }

  async updateSessionRoute(request: {
    sessionId: string
    routePath: string
    pageRole?: DesignPageRole
    expectedRevision?: number
  }): Promise<DesignGroupRoute> {
    const route = await (this.api as DesignGroupApi).updateSessionRoute(request)
    const cached = this.snapshots.get(request.sessionId)
    if (cached) {
      this.snapshots.set(request.sessionId, { ...cached, route })
      this.notify()
    }
    return route
  }

  exportGroupZip(request: { groupId: string; destinationPath?: string }): Promise<DesignGroupExportResult> {
    return (this.api as DesignGroupApi).exportGroupZip(request)
  }

  exportGroupFolder(request: { groupId: string; destinationPath?: string }): Promise<DesignGroupExportResult> {
    return (this.api as DesignGroupApi).exportGroupFolder(request)
  }

  listGroupDeliverables(groupId: string): Promise<unknown[]> {
    return (this.api as DesignGroupApi).listGroupDeliverables(groupId)
  }

  private forget(id: string) {
    this.deleted.add(id)
    this.snapshots.delete(id)
    this.metas.delete(id)
    this.opened.delete(id)
  }

  removeGroup(request: DesignGroupDeleteRequest) {
    return this.operation(request.id, async (api) => {
      const result = await api.removeGroup(request)
      for (const id of result.deletedIds) this.forget(id)
      if (result.groupDeleted) this.groups.delete(request.id)
      return result
    })
  }

  private enqueue<T>(
    id: string,
    action: () => Promise<T>,
    kind: "command" | "edit" | "run" = "command"
  ): Promise<T> {
    this.flushInput(id)
    // Runs depend on earlier saves, but a slow run reply must not hold up later UI saves.
    // All other commands still wait for both, including any failure before a queued run.
    const edits = this.pending.get(id) ?? Promise.resolve()
    const run = kind !== "edit" && this.pendingRuns.get(id)
    const next = (run ? Promise.all([edits, run]) : edits).then(action)
    const queue = kind === "run" ? this.pendingRuns : this.pending
    queue.set(id, next)
    void next
      .finally(() => {
        if (queue.get(id) === next) queue.delete(id)
      })
      .catch(() => undefined)
    return next
  }

  create(seed: DesignSessionCreateRequest): Promise<DesignSessionSnapshot> {
    return this.enqueue(seed.id, async () => this.apply(await this.api.create(seed)))
  }
  async waitUntilReady(id: string): Promise<DesignSessionSnapshot> {
    await this.flush(id)
    const snapshot = this.get(id)
    if (!snapshot) throw new Error("设计会话创建失败")
    return snapshot
  }
  async flushEdits(id: string): Promise<void> {
    this.flushInput(id)
    await this.pending.get(id)
  }

  async exportSession(id: string): Promise<DesignSessionExportResult> {
    if (!this.api.exportSession) throw new Error("当前应用不支持设计会话导出")
    await this.flushEdits(id)
    return this.api.exportSession(id)
  }

  async flush(id: string): Promise<void> {
    await Promise.all([this.flushEdits(id), this.pendingRuns.get(id)])
    // Applying a late run reply can itself schedule the next draft's save.
    if (this.pending.has(id)) await this.flushEdits(id)
  }

  private async sendPatch(
    id: string,
    patch: Partial<TabState>,
    meta?: Partial<SessionMeta>
  ): Promise<DesignSessionSnapshot> {
    if (!meta && this.api.patchUi && isDesignUiPatch(patch)) {
      const change = await this.api.patchUi(id, patch)
      this.accept(change)
      const cached = this.get(id)
      if (cached && cached.seq >= change.seq) return cached
      return this.apply(await this.api.open(id))
    }
    return this.apply(
      await (meta === undefined ? this.api.patch(id, patch) : this.api.patch(id, patch, meta))
    )
  }

  private flushInput(id: string): void {
    const draft = this.inputDrafts.get(id)
    if (!draft) return
    clearTimeout(draft.timer)
    this.inputDrafts.delete(id)
    void this.enqueue(id, () => this.sendPatch(id, { inputValue: draft.inputValue }), "edit").then(
      draft.resolve,
      draft.reject
    )
  }
  inspectEditable(id: string): Promise<DesignEditableDocument> {
    return this.enqueue(id, async () => {
      if (!this.api.inspectEditable) throw new Error("请更新应用以使用直接编辑")
      return this.api.inspectEditable(id)
    })
  }
  edit(id: string, command: DesignEditCommand): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () => {
      if (!this.api.edit) throw new Error("请更新应用以使用直接编辑")
      return this.apply(await this.api.edit(id, command))
    })
  }
  editStyles(
    id: string,
    nodeId: string,
    declarations: Record<string, string>,
    variationId: string | null
  ): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () => {
      if (!this.api.inspectEditable || !this.api.edit) throw new Error("请更新应用以使用直接编辑")
      const doc = await this.api.inspectEditable(id)
      const node = doc.nodes.find((n) => n.id === nodeId)
      if (!node?.canStyle) throw new Error(node?.reason || "此节点无法直接修改样式")
      return this.apply(
        await this.api.edit(id, {
          protocol: "design-edit/1",
          commandId: crypto.randomUUID(),
          baseRevision: doc.revision,
          baseTweakRevision: doc.tweakRevision,
          variationId,
          operations: [{ type: "set_style", nodeId, expectedHash: node.hash, declarations }]
        })
      )
    })
  }
  seedCanvasModel(id: string, selectedModelId: string, isCurrent: () => boolean) {
    return this.enqueue(id, async () => {
      return isCurrent() && this.get(id)?.state.selectedModelId === null
        ? this.sendPatch(id, { selectedModelId })
        : undefined
    })
  }

  patch(
    id: string,
    patch: Partial<TabState>,
    meta?: Partial<SessionMeta>
  ): Promise<DesignSessionSnapshot> {
    const submission = this.submissions.get(id)
    if (submission && patch.inputValue !== undefined) submission.nextInput = patch.inputValue
    if (!meta && Object.keys(patch).length === 1 && typeof patch.inputValue === "string") {
      const draft = this.inputDrafts.get(id)
      if (draft) {
        draft.inputValue = patch.inputValue
        clearTimeout(draft.timer)
        draft.timer = setTimeout(() => this.flushInput(id), 300)
        return draft.promise
      }
      let resolve!: (snapshot: DesignSessionSnapshot) => void
      let reject!: (error: unknown) => void
      const promise = new Promise<DesignSessionSnapshot>((onResolve, onReject) => {
        resolve = onResolve
        reject = onReject
      })
      this.inputDrafts.set(id, {
        inputValue: patch.inputValue,
        timer: setTimeout(() => this.flushInput(id), 300),
        promise,
        resolve,
        reject
      })
      return promise
    }
    const localEdit =
      !meta &&
      (isDesignUiPatch(patch) || (Object.keys(patch).length === 1 && "artifactPath" in patch))
    return this.enqueue(id, () => this.sendPatch(id, patch, meta), localEdit ? "edit" : "command")
  }
  rename(id: string, title: string, expectedTitle?: string): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () => {
      if (!this.api.rename) throw new Error("当前应用不支持设计稿改名")
      // The rename IPC requires a subscriber, including for background sidebar rows.
      // Borrow one without moving a legacy workspace or marking the design as read.
      const temporary = !this.opened.has(id)
      try {
        if (temporary) await this.api.open(id, { preserveWorkspace: true })
        return this.apply(await this.api.rename({ id, title, expectedTitle }))
      } finally {
        if (temporary && !this.opened.has(id)) await this.api.close(id)
      }
    })
  }

  tweak(id: string, command: DesignTweakCommand): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () => {
      if (!this.api.tweak) throw new Error("当前应用不支持新版微调，请更新应用")
      const snapshot = this.get(id)
      const finalized =
        command.scope === "draft" &&
        command.runId === snapshot?.state.lastCompletedRunId &&
        !snapshot?.activeRunId
      const state =
        command.scope === "draft" && !finalized
          ? snapshot?.state.draftPreview?.tweaks
          : snapshot?.state.tweaks
      if (
        !state ||
        (command.scope === "draft" &&
          !finalized &&
          snapshot?.state.draftPreview?.runId !== command.runId)
      )
        throw new Error("微调目标已变更")
      return this.apply(await this.api.tweak(id, { ...command, baseRevision: state.revision }))
    })
  }
  previewVisible(id: string, runId: string, revision: number): void {
    void this.api.previewVisible?.(id, runId, revision).catch(console.error)
  }
  patchHistory(id: string, operation: "undo" | "redo"): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () => {
      if (!this.api.patchHistory) throw new Error("当前应用不支持局部修改撤销，请重启应用")
      const revision = this.get(id)?.state.artifactRevision ?? 0
      return this.apply(await this.api.patchHistory(id, operation, revision))
    })
  }
  start(request: DesignRunRequest): Promise<DesignSessionSnapshot>
  start(
    request: DesignRunRequest,
    isCurrent: () => boolean
  ): Promise<DesignSessionSnapshot | undefined>
  start(
    request: DesignRunRequest,
    isCurrent = () => true
  ): Promise<DesignSessionSnapshot | undefined> {
    const id = request.designSessionId
    return this.enqueue(
      id,
      async () => {
        if (!isCurrent()) return undefined
        if (request.clearComposerOnStart) this.submissions.set(id, { requestId: request.requestId })
        try {
          return this.apply(await this.api.start(request))
        } finally {
          this.submissions.delete(id)
        }
      },
      "run"
    )
  }
  setOutputMode(id: string, mode: DesignOutputMode) {
    return this.enqueue(id, async () => {
      if (!this.api.setOutputMode) throw new Error("当前应用不支持切换输出格式")
      return this.apply(await this.api.setOutputMode(id, mode))
    })
  }
  saveBriefAnswer(answer: DesignBriefAnswer) {
    return this.enqueue(answer.sessionId, async () => {
      if (!this.api.saveBriefAnswer)
        return this.sendPatch(answer.sessionId, {
          answers: {
            ...this.get(answer.sessionId)?.state.answers,
            [answer.questionId]: answer.value
          }
        })
      return this.apply(await this.api.saveBriefAnswer(answer))
    })
  }
  confirmBrief(command: DesignBriefConfirmation) {
    return this.enqueue(
      command.sessionId,
      async () => {
        if (!this.api.confirmBrief) throw new Error("当前应用不支持确认澄清")
        return this.apply(await this.api.confirmBrief(command))
      },
      "run"
    )
  }
  async open(
    id: string,
    refresh = false,
    options?: { preserveWorkspace: true }
  ): Promise<DesignSessionSnapshot> {
    if (this.deleted.has(id)) throw new Error("设计已删除")
    const cached = !refresh && this.opened.has(id) ? this.get(id) : undefined
    if (cached && cached.seq === this.versions.get(id)) return cached
    this.opened.add(id)
    const version = (this.openVersions.get(id) ?? 0) + 1
    this.openVersions.set(id, version)
    await this.pending.get(id)
    if (!this.opened.has(id) || this.openVersions.get(id) !== version) throw new Error("会话已切换")
    try {
      const snapshot = await this.api.open(id, options)
      if (!this.opened.has(id) || this.openVersions.get(id) !== version) return snapshot
      return this.apply(snapshot)
    } catch (error) {
      if (this.openVersions.get(id) === version) this.opened.delete(id)
      throw error
    }
  }
  close(id: string): void {
    this.flushInput(id)
    this.opened.delete(id)
    this.openVersions.set(id, (this.openVersions.get(id) ?? 0) + 1)
    void this.api.close(id).catch(console.error)
  }
  stop(id: string): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () => this.apply(await this.api.stop(id)))
  }
  patchSettings(id: string, patch: Partial<DesignSessionSettings>): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () => {
      if (!this.api.patchSettings) throw new Error("当前应用不支持设计会话设置")
      const snapshot = this.get(id)
      if (!snapshot) throw new Error("设计会话已关闭")
      try {
        return this.apply(
          await this.api.patchSettings({
            id,
            patch,
            expectedRevision: snapshot.settingsRevision ?? 0
          })
        )
      } catch (error) {
        if (this.opened.has(id))
          await this.api
            .open(id)
            .then((latest) => this.apply(latest))
            .catch(() => {})
        throw error
      }
    })
  }

  setWorkspace(
    id: string,
    workspaceParentPath: string,
    expectedWorkspaceRevision: number
  ): Promise<DesignSessionSnapshot> {
    return this.enqueue(id, async () =>
      this.apply(await this.api.setWorkspace(id, workspaceParentPath, expectedWorkspaceRevision))
    )
  }
  useRequirementWorkspace(request: DesignRequirementWorkspaceRequest) {
    return this.enqueue(request.id, async () => {
      if (!this.api.useRequirementWorkspace)
        throw new Error("当前应用不支持需求工作目录，请重启应用")
      const result = await this.api.useRequirementWorkspace(request)
      if (result.status === "confirmation-required") return result
      return { ...result, snapshot: this.apply(result.snapshot) }
    })
  }
  retry(id: string, requestId: string): Promise<DesignSessionSnapshot> {
    return this.enqueue(
      id,
      async () => this.apply(await this.api.retry(id, requestId, this.get(id)?.workspaceRevision)),
      "run"
    )
  }
  async remove(id: string): Promise<void> {
    await this.enqueue(id, () => this.api.delete(id))
    this.forget(id)
    this.notify()
  }
  markRead(id: string, seq: number): void {
    const meta = this.metas.get(id)
    if (meta?.unread && seq >= (meta.lastActivitySeq ?? 0)) {
      this.metas.set(id, { ...meta, unread: false })
      this.notify()
    }
    void this.api.markRead(id, seq).catch(console.error)
  }
}

let client: DesignSessionClient | undefined
export function getDesignSessionClient(): DesignSessionClient {
  return (client ??= new DesignSessionClient(window.api.design.sessions))
}

export async function createPromptDesignSession(input: {
  title: string
  prompt: string
  attachment?: FileAttachment
  outputMode?: "html" | "vector"
  canvasPlanningProfile?: CanvasPlanningProfile
  requirementWorkspace?: DesignRequirementWorkspace
  groupId?: string | null
}): Promise<DesignSessionSnapshot> {
  const id = `ds_${crypto.randomUUID().replaceAll("-", "")}`
  const now = Date.now()
  const state = createDesignState()
  state.inputValue = input.prompt
  state.attachedFiles = input.attachment ? [input.attachment] : null
  state.outputMode = input.outputMode ?? "html"
  state.canvasPlanningProfile = input.canvasPlanningProfile
  return getDesignSessionClient().create({
    id,
    meta: {
      id,
      title: input.title,
      createdAt: now,
      updatedAt: now,
      kind: "prompt",
      designSystemId: null,
      designSystemName: null,
      designSystemCategory: null
    },
    state,
    groupId: input.groupId,
    requirementWorkspace: input.requirementWorkspace
  })
}
