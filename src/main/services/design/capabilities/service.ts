import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import {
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
  DesignCapabilityGrantStore,
  canonicalDesignWorkspace,
  designAccessDenied,
  type DesignCapabilityCaller,
  type DesignCapabilityGrant,
  type DesignGrantOwner
} from "./grant-store"
import { DesignSnapshotReader } from "./snapshot-reader"
import { DesignSnapshotStore } from "./snapshot-store"

type CurrentThread = { incarnation: DesignCapabilityCaller["incarnation"]; workspacePath: unknown }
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
}

export class DesignCapabilityService {
  private readonly grants = new DesignCapabilityGrantStore()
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

  constructor(private readonly options: DesignCapabilityServiceOptions) {
    this.snapshots = new DesignSnapshotStore(join(options.root, "pins"))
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
        ),
      signal
    )
  }

  listSnapshots(caller: DesignCapabilityCaller, input: unknown, signal?: AbortSignal) {
    return this.respond(async () => {
      const request = validateCodegen(designListSnapshotsSchema, input)
      const owner = await this.owner(caller)
      const items = this.grants.list(owner).flatMap((grant) => {
        const ref = this.resources.get(grant.id)?.ref
        return ref ? [structuredClone(ref)] : []
      })
      return this.page(items, this.cursorScope(owner, "snapshots"), request)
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

  revokeSnapshot(caller: DesignCapabilityCaller, snapshotId: string, signal?: AbortSignal) {
    return this.respond(async () => {
      const owner = await this.owner(caller)
      signal?.throwIfAborted()
      this.grants.revoke(this.grants.get(owner, snapshotId).id)
    }, signal)
  }

  revokeThread(threadId: string) {
    this.grants.revokeThread(threadId)
  }

  workspaceChanged(threadId: string, canonicalWorkspace: string | null) {
    this.grants.workspaceChanged(threadId, canonicalWorkspace)
  }

  async onThreadWorkspaceCommitted(threadId: string, workspacePath: unknown) {
    if (!this.grants.hasThread(threadId)) return
    this.workspaceChanged(threadId, await canonicalDesignWorkspace(workspacePath))
  }

  revokeSession(sessionId: string) {
    this.grants.revokeSession(sessionId)
  }

  async close() {
    this.closed = true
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
        mode === "push"
      )
      await this.assertOwner(owner)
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
      const pinLease = lease
      const directory = join(this.readerRoot, grant.id)
      const reader = new DesignSnapshotReader(
        pinLease.pin,
        new DesignSnapshotAssets(directory),
        this.options.exporter ?? runCodegenExporter,
        grant.id,
        grant.signal
      )
      const ref: SnapshotRef = {
        snapshotId: grant.id,
        source: pinLease.pin.source,
        expiresAt: new Date(grant.expiresAt).toISOString()
      }
      this.resources.set(grant.id, { ref, reader })
      grant.signal.addEventListener(
        "abort",
        () => {
          this.resources.delete(grant.id)
          const cleanup = Promise.resolve()
            .then(() => reader.settle())
            .then(async () => {
              pinLease.release()
              await rm(directory, { recursive: true, force: true })
            })
          void this.track(cleanup).catch(() => undefined)
        },
        { once: true }
      )
      return structuredClone(ref)
    } catch (error) {
      lease?.release()
      this.grants.revoke(grant.id)
      throw error
    }
  }

  private async read<T>(
    caller: DesignCapabilityCaller,
    snapshotId: string,
    signal: AbortSignal | undefined,
    read: (reader: DesignSnapshotReader) => Promise<T>
  ) {
    const owner = await this.owner(caller)
    const grant = this.grants.get(owner, snapshotId)
    const resource = this.resources.get(grant.id)
    if (!resource) throw designAccessDenied()
    const combined = signal ? AbortSignal.any([grant.signal, signal]) : grant.signal
    await this.canvasWorkspace(grant.sessionId, grant.sourceWorkspace)
    combined.throwIfAborted()
    const result = await waitForAbort(read(resource.reader), combined)
    await this.canvasWorkspace(grant.sessionId, grant.sourceWorkspace)
    await this.assertOwner(owner)
    combined.throwIfAborted()
    this.grants.get(owner, snapshotId)
    return structuredClone(result)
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
