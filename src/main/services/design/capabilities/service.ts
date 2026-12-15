import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import {
  designAttachmentGuidance,
  type DesignAttachmentStatus,
  designExportBaselineSchema,
  designGetContextSchema,
  designListArtboardsSchema,
  designListSessionsSchema,
  designListSnapshotsSchema,
  designPinSnapshotSchema,
  designPushSnapshotSchema,
  designReadAssetSchema,
  type DesignPage,
  type DesignSessionItem,
  type Result,
  type SnapshotRef
} from "../../../../shared/design-capability"
import { CODEGEN_LIMITS, CodegenError, type CodegenScope } from "../../../../shared/design-codegen"
import { validateCodegen } from "../../../../shared/design-codegen-schema"
import {
  matchesThreadIncarnationSnapshot,
  threadIncarnationKey
} from "../../../../shared/thread-incarnation"
import { waitForAbort } from "../../../utils/wait-for-abort"
import { runCodegenExporter } from "../canvas/codegen-exporter-host"
import type { CanvasDocumentService } from "../canvas/document-service"
import type { PinnedCodegenSnapshot } from "../canvas/document-store"
import { DesignSnapshotAssets } from "./snapshot-assets"
import type { DesignSessionStore } from "../session-store"
import {
  DESIGN_GRANT_TTL,
  DESIGN_PUSH_GRANT_TTL,
  DesignCapabilityGrantStore,
  canonicalDesignWorkspace,
  designAccessDenied,
  type DesignCapabilityCaller,
  type DesignCapabilityGrant,
  type DesignGrantOwner
} from "./grant-store"
import { DesignSnapshotReader } from "./snapshot-reader"
import { DesignSnapshotStore, type DesignPinLease } from "./snapshot-store"
import type { DesignPushGrantRepository, PushGrantRecord } from "./push-grant-repository"

export interface DesignWorkspaceTransition {
  threadId: string
  incarnation: DesignCapabilityCaller["incarnation"]
  from: string | null
  to: string | null
  grants: readonly { id: string; version: number; mode: "push" | "pull" }[]
}

type CurrentThread = {
  incarnation: DesignCapabilityCaller["incarnation"]
  workspacePath: unknown
  eligibleForPush?: boolean
}
type PushSelection = {
  sessionId: string
  pageId: string
  expectedRevision: number
  scope: CodegenScope
}
type CapturePin = (directory: string, signal: AbortSignal) => Promise<PinnedCodegenSnapshot>
type Resources = { ref: SnapshotRef; reader: DesignSnapshotReader }
const DISCOVERY_BATCH = 100
const CURSOR_LIMIT = 1024

export interface DesignCapabilityServiceOptions {
  root: string
  documents: Pick<
    CanvasDocumentService,
    "current" | "describeCommittedArtboards" | "pinCodegenSnapshot"
  >
  sessions: Pick<DesignSessionStore, "listCanvasHeadsPage">
  readThread(threadId: string): CurrentThread | null
  exporter?: typeof runCodegenExporter
  pushGrants?: DesignPushGrantRepository
  onAttachmentsChanged?: (threadId: string) => void
}

export class DesignCapabilityService {
  private readonly grants = new DesignCapabilityGrantStore(grant => this.changed(grant.owner.threadId))
  private readonly hydration = new Map<DesignCapabilityGrant, Promise<Resources>>()
  private readonly snapshots: DesignSnapshotStore
  private readonly resources = new Map<string, Resources>()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly cursors = new Map<
    string,
    { scope: string; position: string; expiresAt: number }
  >()
  private readonly readerRoot: string
  private readonly readerRecovery: Promise<void>
  private closed = false
  private readonly lifetime = new AbortController()

  constructor(private readonly options: DesignCapabilityServiceOptions) {
    this.snapshots = new DesignSnapshotStore(join(options.root, "pins"), () =>
      options.pushGrants?.protectedKeys() ?? new Set())
    for (const record of options.pushGrants?.active() ?? []) {
      const thread = options.readThread(record.threadId)
      if (thread && thread.eligibleForPush !== false && threadIncarnationKey(thread.incarnation) === record.incarnationKey) {
        try {
          this.restore(record, thread.incarnation)
        } catch (error) {
          if (!(error instanceof CodegenError) || error.code !== "LIMIT_EXCEEDED") throw error
          console.warn("[Design] Skipped restoring a push grant because its attachment quota is full")
        }
      }
    }
    this.readerRoot = join(options.root, "readers")
    this.readerRecovery = this.track(rm(this.readerRoot, { recursive: true, force: true }))
  }

  listSessions(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(async () => {
      const request = validateCodegen(designListSessionsSchema, input)
      const owner = await this.owner(caller)
      const scope = this.cursorScope(owner, "sessions")
      const limit = request.limit ?? CODEGEN_LIMITS.pageDefault
      let after = this.cursorPosition(scope, request.cursor) ?? ""
      const items: DesignSessionItem[] = []
      const workspaces = new Map<string, string | null>()
      let hasMore = false
      while (!hasMore) {
        signal?.throwIfAborted()
        const batch = this.options.sessions.listCanvasHeadsPage(after, DISCOVERY_BATCH)
        for (const row of batch) {
          signal?.throwIfAborted()
          if (!workspaces.has(row.workspacePath)) {
            workspaces.set(row.workspacePath, await canonicalDesignWorkspace(row.workspacePath))
          }
          if (workspaces.get(row.workspacePath) === owner.workspacePath) {
            const current = this.canvasState(row.sessionId)
            if (
              current?.workspace === row.workspacePath &&
              current.head.revision === row.revision
            ) {
              if (items.length === limit) {
                hasMore = true
                break
              }
              items.push({ sessionId: row.sessionId, title: row.title, revision: row.revision })
            }
          }
          after = row.sessionId
        }
        if (batch.length < DISCOVERY_BATCH) break
      }
      await this.assertOwner(owner)
      return {
        items,
        nextCursor: hasMore ? this.createCursor(scope, after) : undefined
      } satisfies DesignPage<DesignSessionItem>
    }, signal)
  }

  listArtboards(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(async () => {
      const request = validateCodegen(designListArtboardsSchema, input)
      const owner = await this.owner(caller)
      const source = await this.canvasWorkspace(request.sessionId, owner.workspacePath)
      const result = await this.options.documents.describeCommittedArtboards(
        request.sessionId,
        source.workspace,
        request.pageId,
        signal
      )
      await this.assertOwner(owner)
      await this.canvasWorkspace(request.sessionId, source.canonical)
      const scope = this.cursorScope(
        owner,
        JSON.stringify(["artboards", request.sessionId, request.pageId, result.revision])
      )
      return { revision: result.revision, ...this.page(result.items, scope, request) }
    }, signal)
  }

  pinSnapshot(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(() => {
      const { nodeIds, ...request } = validateCodegen(designPinSnapshotSchema, input)
      return this.issue(
        caller,
        { ...request, scope: { kind: "selected-artboards", nodeIds } },
        "pull",
        signal
      )
    }, signal)
  }

  /** Host-only. The capture callback must validate the live canvas attachment and selected scope. */
  grantPush(
    caller: DesignCapabilityCaller,
    selection: PushSelection,
    capture: CapturePin,
    signal?: AbortSignal
  ) {
    return this.respond(
      () =>
        this.issue(
          caller,
          validateCodegen(designPushSnapshotSchema, selection),
          "push",
          signal,
          capture
        )
    )
  }

  listSnapshots(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(async () => {
      const request = validateCodegen(designListSnapshotsSchema, input)
      const owner = await this.owner(caller)
      const items: SnapshotRef[] = []
      for (const grant of this.grants.list(owner)) {
        try {
          const resource = await waitForAbort(this.resource(grant), signal)
          if (!grant.signal.aborted) items.push(structuredClone(resource.ref))
        } catch {
          signal?.throwIfAborted()
        }
      }
      await this.assertOwner(owner)
      const active = new Set(this.grants.list(owner).map(grant => grant.id))
      return this.page(items.filter(ref => active.has(ref.snapshotId) && Date.parse(ref.expiresAt) > Date.now()), this.cursorScope(owner, "snapshots"), request)
    }, signal)
  }

  getContext(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(() => {
      const { snapshotId, ...request } = validateCodegen(designGetContextSchema, input)
      return this.read(caller, snapshotId, signal, (reader) => reader.getContext(request))
    }, signal)
  }

  exportBaseline(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(() => {
      const { snapshotId, ...request } = validateCodegen(designExportBaselineSchema, input)
      return this.read(caller, snapshotId, signal, (reader) => reader.exportBaseline(request))
    }, signal)
  }

  readAsset(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(() => {
      const { snapshotId, ...request } = validateCodegen(designReadAssetSchema, input)
      return this.read(caller, snapshotId, signal, (reader) => reader.readAsset(request))
    }, signal)
  }

  inspectAttachments(caller: DesignCapabilityCaller, ids?: readonly string[]) {
    return this.respond(async () => {
      const thread = this.options.readThread(caller.threadId)
      if (!thread || !matchesThreadIncarnationSnapshot(thread.incarnation, caller.incarnation)) {
        throw designAccessDenied()
      }
      const workspace = await canonicalDesignWorkspace(thread.workspacePath)
      const records = thread.eligibleForPush === false ? [] :
        this.options.pushGrants?.forOwner(caller.threadId, caller.incarnation) ?? []
      const active = workspace ? this.grants.list({ ...caller, workspacePath: workspace })
        .filter(grant => grant.mode === "pull" || thread.eligibleForPush !== false) : []
      const wanted = new Set(ids ?? [...active.map(grant => grant.id), ...records.slice(-32).map(row => row.id)])
      const items: DesignAttachmentStatus[] = []
      for (const snapshotId of wanted) {
        const record = records.find(row => row.id === snapshotId)
        if (record?.reason) {
          items.push({ snapshotId, state: record.reason, renewable: !!workspace && record.reason === "workspace-revoked" })
          continue
        }
        const grant = active.find(entry => entry.id === snapshotId)
        if (grant) {
          try {
            await this.canvasWorkspace(grant.sessionId, grant.sourceWorkspace)
            const { ref } = await this.resource(grant)
            grant.signal.throwIfAborted()
            items.push({ snapshotId, state: "active", ref: structuredClone(ref) })
            continue
          } catch {
            if (!grant.signal.aborted) {
              items.push({ snapshotId, state: "snapshot-unavailable", renewable: false })
              continue
            }
          }
        }
        const state = record?.reason ?? (record
          ? record.workspacePath !== workspace ? "workspace-revoked" : "expired"
          : "unknown")
        items.push({ snapshotId, state, renewable: !!workspace && (state === "expired" || state === "workspace-revoked") })
      }
      const latest = this.options.readThread(caller.threadId)
      if (!latest || latest.workspacePath !== thread.workspacePath ||
        latest.eligibleForPush !== thread.eligibleForPush ||
        !matchesThreadIncarnationSnapshot(latest.incarnation, caller.incarnation)) throw designAccessDenied()
      return items
    })
  }

  async validateReferences(caller: DesignCapabilityCaller, ids: readonly string[]) {
    if (!ids.length) return
    const inspected = await this.inspectAttachments(caller, ids)
    if (!inspected.ok) throw designAccessDenied()
    for (const item of inspected.data) {
      if (item.state !== "active") throw new Error(designAttachmentGuidance(item.state))
    }
    const owner = await this.owner(caller)
    for (const id of ids) this.grants.get(owner, id)
  }

  renewSnapshot(caller: DesignCapabilityCaller, snapshotId: string, assertSender?: () => void) {
    return this.respond(() => this.track(this.renew(caller, snapshotId, assertSender)))
  }

  private async renew(caller: DesignCapabilityCaller, id: string, assertSender?: () => void) {
    const owner = await this.owner(caller)
    const repository = this.options.pushGrants
    const record = repository?.forOwner(caller.threadId, caller.incarnation).find(row => row.id === id)
    if (!repository || !record || this.options.readThread(owner.threadId)?.eligibleForPush === false) throw designAccessDenied()
    if (record.reason && record.reason !== "workspace-revoked") {
      throw new CodegenError("ACCESS_DENIED", designAttachmentGuidance(record.reason))
    }
    const current = this.grants.list(owner).find(grant => grant.id === id)
    if (current) return (await this.resource(current)).ref
    const expiresAt = Date.now() + DESIGN_PUSH_GRANT_TTL
    const lease = await this.acquireRecordedPin(record, expiresAt, this.lifetime.signal).catch(() => {
      throw new CodegenError("UNAVAILABLE", designAttachmentGuidance("snapshot-unavailable"))
    })
    let grant: DesignCapabilityGrant | undefined
    try {
      await this.assertOwner(owner)
      await this.canvasWorkspace(record.source.sessionId, record.sourceWorkspace)
      if (this.options.readThread(owner.threadId)?.eligibleForPush === false) throw designAccessDenied()
      assertSender?.()
      this.lifetime.signal.throwIfAborted()
      const latest = repository.forOwner(caller.threadId, caller.incarnation).find(row => row.id === id)
      if (!latest || latest.version !== record.version) {
        throw new CodegenError("UNAVAILABLE", "设计附件已变更，请重试", true)
      }
      const renewed = { ...latest, workspacePath: owner.workspacePath, expiresAt, reason: null, revokedAt: null }
      this.grants.revoke(id)
      grant = this.restore({ ...renewed, version: record.version + 1 }, owner.incarnation)
      repository.update(renewed)
      const resource = this.install(grant, lease)
      this.changed(owner.threadId)
      return structuredClone(resource.ref)
    } catch (error) {
      if (grant) this.grants.revoke(grant.id)
      lease.release()
      throw error
    }
  }

  revokeSnapshot(caller: DesignCapabilityCaller, snapshotId: string, signal?: AbortSignal) {
    return this.respond(async () => {
      const owner = await this.owner(caller)
      signal?.throwIfAborted()
      const grant = this.grants.get(owner, snapshotId)
      const row = this.pushRecord(grant)
      if (row) this.options.pushGrants?.update({ ...row, revokedAt: Date.now(), reason: "revoked" })
      this.grants.revoke(grant.id)
      this.changed(caller.threadId)
    }, signal)
  }

  revokeThread(threadId: string, durableDeletionCommitted = false) {
    if (!durableDeletionCommitted) this.options.pushGrants?.revokeThread(threadId)
    this.grants.revokeThread(threadId)
    this.changed(threadId)
  }

  workspaceChanged(threadId: string, canonicalWorkspace: string | null) {
    const affected = this.grants.forThread(threadId).some(grant => grant.owner.workspacePath !== canonicalWorkspace)
    this.grants.workspaceChanged(threadId, canonicalWorkspace)
    if (affected) this.changed(threadId)
  }

  async onThreadWorkspaceCommitted(threadId: string, workspacePath: unknown) {
    const thread = this.options.readThread(threadId)
    if (!thread) return
    const workspace = await canonicalDesignWorkspace(workspacePath)
    const repository = this.options.pushGrants
    if (repository) {
      repository.transaction(() => {
        for (const record of repository.forOwner(threadId, thread.incarnation)) {
          if (!record.reason && record.workspacePath !== workspace) {
            repository.update({ ...record, reason: "workspace-revoked", revokedAt: Date.now() })
          }
        }
      })
    }
    const affected = this.grants.forThread(threadId).some(grant => grant.owner.workspacePath !== workspace)
    this.workspaceChanged(threadId, workspace)
    if (!affected && repository?.forOwner(threadId, thread.incarnation).some(row => row.reason === "workspace-revoked")) {
      this.changed(threadId)
    }
  }

  workspaceTransition(caller: DesignCapabilityCaller, from: string | null, to: string | null): DesignWorkspaceTransition {
    const grants = from !== null && from === to ? [] : this.grants.forThread(caller.threadId)
      .filter(grant => matchesThreadIncarnationSnapshot(grant.owner.incarnation, caller.incarnation))
      .map(({ id, version, mode }) => ({ id, version, mode }))
    return { ...caller, from, to, grants }
  }

  commitWorkspaceTransition(
    plan: DesignWorkspaceTransition,
    preserve: boolean,
    commit: () => void
  ) {
    if (plan.from !== null && plan.from === plan.to) return commit()
    const current = this.workspaceTransition(plan, plan.from, plan.to)
    if (JSON.stringify(current.grants) !== JSON.stringify(plan.grants)) {
      throw new Error("设计附件已变更，请重新选择工作区")
    }
    const { threadId, incarnation, to } = plan
    const repository = this.options.pushGrants
    const active = new Set(current.grants.filter(grant => grant.mode === "push").map(grant => grant.id))
    const rebound: PushGrantRecord[] = []
    const rows = repository?.forOwner(threadId, incarnation).filter(record => !record.reason) ?? []
    const write = () => {
      commit()
      for (const row of rows) {
        const canPreserve = preserve && to !== null && row.workspacePath === plan.from &&
          row.expiresAt > Date.now() && active.has(row.id) &&
          this.canvasState(row.source.sessionId) !== null
        const updated: PushGrantRecord = canPreserve
          ? { ...row, workspacePath: to }
          : { ...row, revokedAt: Date.now(), reason: "workspace-revoked" }
        repository?.update(updated)
        if (canPreserve) rebound.push({ ...updated, version: updated.version + 1 })
      }
    }
    if (repository) repository.transaction(write)
    else write()
    for (const grant of current.grants) this.grants.revoke(grant.id)
    for (const record of rebound) this.restore(record, incarnation)
    if (rows.length || current.grants.length) this.changed(threadId)
  }

  revokeSession(
    sessionId: string,
    reason: "canvas-moved" | "canvas-deleted" = "canvas-deleted",
    durableRevocationCommitted = false
  ) {
    const affected = new Set(this.options.pushGrants?.affectedCanvasThreads(sessionId))
    for (const grant of this.grants.forSession(sessionId)) affected.add(grant.owner.threadId)
    if (!durableRevocationCommitted) this.options.pushGrants?.revokeCanvas(sessionId, reason)
    this.grants.revokeSession(sessionId)
    for (const threadId of affected) this.changed(threadId)
  }

  private changed(threadId: string) {
    if (!this.closed) this.options.onAttachmentsChanged?.(threadId)
  }

  async close() {
    this.closed = true
    this.lifetime.abort()
    this.grants.close()
    this.cursors.clear()
    await Promise.allSettled([...this.pending])
    await this.snapshots.close()
  }

  private issue(
    caller: DesignCapabilityCaller,
    selection: PushSelection,
    mode: DesignCapabilityGrant["mode"],
    signal?: AbortSignal,
    capture?: CapturePin
  ) {
    return this.track(this.prepareSnapshot(caller, selection, mode, signal, capture))
  }

  private async prepareSnapshot(
    caller: DesignCapabilityCaller,
    selection: PushSelection,
    mode: DesignCapabilityGrant["mode"],
    signal?: AbortSignal,
    capture?: CapturePin
  ) {
    const owner = await this.owner(caller)
    if (mode === "push" && this.options.readThread(owner.threadId)?.eligibleForPush === false) {
      throw designAccessDenied()
    }
    const { sessionId, pageId, expectedRevision, scope } = selection
    const source = await this.canvasWorkspace(
      sessionId,
      mode === "pull" ? owner.workspacePath : undefined
    )
    if (source.head.revision !== expectedRevision) {
      throw new CodegenError(
        "UNAVAILABLE",
        "Canvas revision changed. Refresh the artboard selection.",
        true
      )
    }
    await this.assertOwner(owner)
    signal?.throwIfAborted()
    const grant = this.grants.issue(owner, source.canonical, sessionId, mode)
    const operationSignal = signal ? AbortSignal.any([signal, grant.signal]) : grant.signal
    let lease: Awaited<ReturnType<DesignSnapshotStore["acquire"]>> | undefined
    try {
      await this.readerRecovery
      const pinSource = {
        sessionId,
        pageId,
        revision: expectedRevision,
        snapshotSha256: source.head.sha256
      }
      lease = await this.snapshots.acquire(
        { workspace: source.canonical, source: pinSource, scope },
        capture ??
          ((directory, captureSignal) =>
            this.options.documents.pinCodegenSnapshot(
              sessionId,
              {
                workspace: source.workspace,
                pageId,
                revision: expectedRevision,
                sha256: source.head.sha256
              },
              scope,
              directory,
              captureSignal
            )),
        operationSignal,
        mode === "push" ? { captureLive: true, expiresAt: grant.expiresAt } : {}
      )
      await this.assertOwner(owner)
      if (mode === "push" && this.options.readThread(owner.threadId)?.eligibleForPush === false) {
        throw designAccessDenied()
      }
      const current = await this.canvasWorkspace(sessionId, source.canonical)
      if (
        current.head.revision !== expectedRevision ||
        current.head.sha256 !== source.head.sha256
      ) {
        throw new CodegenError(
          "UNAVAILABLE",
          "Canvas revision changed. Refresh the artboard selection.",
          true
        )
      }
      operationSignal.throwIfAborted()
      this.grants.get(owner, grant.id)
      if (mode === "push") this.options.pushGrants?.transaction(() => {
        this.options.pushGrants?.insert({
          id: grant.id, threadId: owner.threadId, incarnationKey: threadIncarnationKey(owner.incarnation),
          workspacePath: owner.workspacePath, sourceWorkspace: grant.sourceWorkspace, source: lease!.pin.source,
          scope, createdAt: Date.now(), expiresAt: grant.expiresAt, version: grant.version,
          reason: null, revokedAt: null
        })
      })
      const { ref } = this.install(grant, lease)
      this.changed(owner.threadId)
      return structuredClone(ref)
    } catch (error) {
      lease?.release()
      this.grants.revoke(grant.id)
      throw error
    }
  }

  private restore(record: PushGrantRecord, incarnation: DesignCapabilityCaller["incarnation"]) {
    return this.grants.issue(
      { threadId: record.threadId, incarnation, workspacePath: record.workspacePath },
      record.sourceWorkspace,
      record.source.sessionId,
      "push",
      { id: record.id, expiresAt: record.expiresAt, version: record.version }
    )
  }

  private pushRecord(grant: DesignCapabilityGrant) {
    return grant.mode === "push" ? this.options.pushGrants
      ?.forOwner(grant.owner.threadId, grant.owner.incarnation)
      .find(row => row.id === grant.id && row.version === grant.version) : undefined
  }

  private async acquireRecordedPin(record: PushGrantRecord, expiresAt: number, signal: AbortSignal) {
    await this.readerRecovery
    const { nodeIds, ...source } = record.source
    const current = await this.canvasWorkspace(source.sessionId, record.sourceWorkspace)
    return this.snapshots.acquire({ workspace: record.sourceWorkspace, source, scope: record.scope },
      (directory, captureSignal) => this.options.documents.pinCodegenSnapshot(
        source.sessionId, { workspace: current.workspace, pageId: source.pageId,
          revision: source.revision, sha256: source.snapshotSha256 },
        record.scope, directory, captureSignal
      ), signal, { expiresAt, expectedRoots: nodeIds })
  }

  private resource(grant: DesignCapabilityGrant): Promise<Resources> {
    if (grant.mode === "push" && this.options.readThread(grant.owner.threadId)?.eligibleForPush === false) {
      return Promise.reject(designAccessDenied())
    }
    const record = this.pushRecord(grant)
    if (this.options.pushGrants && grant.mode === "push" && (!record || record.reason)) {
      return Promise.reject(designAccessDenied())
    }
    const existing = this.resources.get(grant.id)
    if (existing) return Promise.resolve(existing)
    const pending = this.hydration.get(grant)
    if (pending) return pending
    if (!record) return Promise.reject(designAccessDenied())
    const restore = this.track(this.acquireRecordedPin(record, grant.expiresAt, grant.signal).then(async lease => {
      try {
        await this.assertOwner(grant.owner)
        await this.canvasWorkspace(grant.sessionId, grant.sourceWorkspace)
        grant.signal.throwIfAborted()
        return this.install(grant, lease)
      } catch (error) {
        lease.release()
        throw error
      }
    }).finally(() => this.hydration.delete(grant)))
    this.hydration.set(grant, restore)
    return restore
  }

  private install(grant: DesignCapabilityGrant, lease: DesignPinLease): Resources {
    const directory = join(this.readerRoot, grant.id + "-" + grant.version)
    const reader = new DesignSnapshotReader(
      lease.pin, new DesignSnapshotAssets(directory),
      this.options.exporter ?? runCodegenExporter, grant.id, grant.signal
    )
    const ref: SnapshotRef = {
      snapshotId: grant.id, source: lease.pin.source, expiresAt: new Date(grant.expiresAt).toISOString()
    }
    const resource = { ref, reader }
    this.resources.set(grant.id, resource)
    grant.signal.addEventListener("abort", () => {
      if (this.resources.get(grant.id) === resource) this.resources.delete(grant.id)
      const cleanup = Promise.resolve().then(() => reader.settle()).then(async () => {
        lease.release()
        await rm(directory, { recursive: true, force: true })
      })
      void this.track(cleanup).catch(() => undefined)
    }, { once: true })
    return resource
  }

  private async read<T>(
    caller: DesignCapabilityCaller,
    snapshotId: string,
    signal: AbortSignal | undefined,
    read: (reader: DesignSnapshotReader) => Promise<T>
  ) {
    const owner = await this.owner(caller)
    const grant = this.readGrant(owner, snapshotId)
    const combined = signal ? AbortSignal.any([grant.signal, signal]) : grant.signal
    await this.canvasWorkspace(grant.sessionId, grant.sourceWorkspace)
    combined.throwIfAborted()
    const resource = await waitForAbort(this.resource(grant), combined)
    const result = await waitForAbort(read(resource.reader), combined)
    await this.canvasWorkspace(grant.sessionId, grant.sourceWorkspace)
    await this.assertOwner(owner)
    combined.throwIfAborted()
    this.readGrant(owner, snapshotId)
    const record = this.pushRecord(grant)
    if (grant.mode === "push" && this.options.pushGrants && (!record || record.reason)) throw designAccessDenied()
    return structuredClone(result)
  }

  private readGrant(owner: DesignGrantOwner, snapshotId: string) {
    try {
      const grant = this.grants.get(owner, snapshotId)
      if (grant.mode === "push" && this.options.readThread(owner.threadId)?.eligibleForPush === false) {
        throw designAccessDenied()
      }
      return grant
    } catch (error) {
      if (this.options.readThread(owner.threadId)?.eligibleForPush === false) throw error
      const record = this.options.pushGrants?.forOwner(owner.threadId, owner.incarnation)
        .find(row => row.id === snapshotId)
      if (record?.reason) throw new CodegenError("ACCESS_DENIED", designAttachmentGuidance(record.reason))
      if (record && record.workspacePath === owner.workspacePath && record.expiresAt <= Date.now()) {
        throw new CodegenError("CONTEXT_EXPIRED", "Design snapshot expired")
      }
      throw error
    }
  }

  private async owner(caller: DesignCapabilityCaller): Promise<DesignGrantOwner> {
    const thread = this.options.readThread(caller.threadId)
    if (
      this.closed ||
      !thread ||
      !matchesThreadIncarnationSnapshot(thread.incarnation, caller.incarnation)
    ) {
      throw designAccessDenied()
    }
    const workspacePath = await canonicalDesignWorkspace(thread.workspacePath)
    const latest = this.options.readThread(caller.threadId)
    if (
      this.closed ||
      !workspacePath ||
      !latest ||
      latest.workspacePath !== thread.workspacePath ||
      !matchesThreadIncarnationSnapshot(latest.incarnation, caller.incarnation)
    )
      throw designAccessDenied()
    return { ...caller, workspacePath }
  }

  private async assertOwner(owner: DesignGrantOwner) {
    if ((await this.owner(owner)).workspacePath !== owner.workspacePath) throw designAccessDenied()
  }

  private canvasState(sessionId: string) {
    try {
      return this.options.documents.current(sessionId)
    } catch {
      return null
    }
  }

  private async canvasWorkspace(sessionId: string, expected?: string) {
    const initial = this.canvasState(sessionId)
    if (!initial) throw designAccessDenied()
    const canonical = await canonicalDesignWorkspace(initial.workspace)
    const latest = this.canvasState(sessionId)
    if (
      !canonical ||
      (expected !== undefined && expected !== canonical) ||
      latest?.workspace !== initial.workspace
    ) {
      throw designAccessDenied()
    }
    return { ...latest, canonical }
  }

  private cursorScope(owner: DesignGrantOwner, query: string) {
    return JSON.stringify([
      owner.threadId,
      threadIncarnationKey(owner.incarnation),
      owner.workspacePath,
      query
    ])
  }

  private cursorPosition(scope: string, cursor?: string) {
    if (!cursor) return undefined
    const record = this.cursors.get(cursor)
    if (!record || record.scope !== scope || record.expiresAt <= Date.now()) {
      throw new CodegenError("INVALID_INPUT", "Invalid or stale design cursor")
    }
    return record.position
  }

  private createCursor(scope: string, position: string) {
    if (this.cursors.size >= CURSOR_LIMIT) this.cursors.delete(this.cursors.keys().next().value!)
    const cursor = randomUUID()
    this.cursors.set(cursor, { scope, position, expiresAt: Date.now() + DESIGN_GRANT_TTL })
    return cursor
  }

  private page<T>(
    items: T[],
    scope: string,
    request: { cursor?: string; limit?: number }
  ): DesignPage<T> {
    const offset = Number(this.cursorPosition(scope, request.cursor) ?? 0)
    const end = offset + (request.limit ?? CODEGEN_LIMITS.pageDefault)
    return {
      items: items.slice(offset, end),
      nextCursor: end < items.length ? this.createCursor(scope, String(end)) : undefined
    }
  }

  private track<T>(promise: Promise<T>) {
    this.pending.add(promise)
    void promise.then(
      () => this.pending.delete(promise),
      () => this.pending.delete(promise)
    )
    return promise
  }

  private async respond<T>(action: () => T | Promise<T>, signal?: AbortSignal): Promise<Result<T>> {
    try {
      signal?.throwIfAborted()
      const data = await action()
      signal?.throwIfAborted()
      return { ok: true, data }
    } catch (error) {
      if (error instanceof CodegenError) {
        return {
          ok: false,
          error: { code: error.code, message: error.message, retryable: error.retryable }
        }
      }
      return signal?.aborted
        ? {
            ok: false,
            error: { code: "CANCELLED", message: "Design request cancelled", retryable: false }
          }
        : {
            ok: false,
            error: {
              code: "UNAVAILABLE",
              message: "Design capability is unavailable",
              retryable: true
            }
          }
    }
  }
}
