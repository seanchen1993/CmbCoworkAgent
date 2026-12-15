import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { CanvasCodegenOutput } from "../../../../shared/design-canvas-codegen-ipc"
import type { Result } from "../../../../shared/design-capability"
import { threadIncarnationKey } from "../../../../shared/thread-incarnation"
import { NativeSqliteAdapter } from "../../../db/native-sqlite-adapter"
import type { runCodegenExporter } from "../canvas/codegen-exporter-host"
import { CanvasDocumentService } from "../canvas/document-service"
import { canvasHash } from "../canvas/document-store"
import { DesignRunManager } from "../run-manager"
import { DesignSessionStore } from "../session-store"
import { DESIGN_GRANT_TTL, DESIGN_PUSH_GRANT_TTL, DesignCapabilityGrantStore, type DesignCapabilityCaller } from "./grant-store"
import { DesignCapabilityService } from "./service"
import { DESIGN_PUSH_GRANTS_SCHEMA, DesignPushGrantRepository } from "./push-grant-repository"
import { DesignSnapshotReader } from "./snapshot-reader"

vi.mock("../canvas/codegen-exporter-host", () => ({ runCodegenExporter: vi.fn() }))

const caller: DesignCapabilityCaller = {
  threadId: "one",
  incarnation: { token: "one-token", legacyCreatedAt: 1 }
}
const other: DesignCapabilityCaller = {
  threadId: "two",
  incarnation: { token: "two-token", legacyCreatedAt: 2 }
}

let root: string
let workspace: string
let outside: string
let alias: string
let id: string
let outsideId: string
let db: NativeSqliteAdapter
let sessions: DesignSessionStore
let documents: CanvasDocumentService
let service: DesignCapabilityService
let threads: Map<
  string,
  { incarnation: DesignCapabilityCaller["incarnation"]; workspacePath: string }
>

const nodes = [
  {
    id: "page",
    type: "CANVAS",
    name: "Home",
    visible: true,
    childIds: ["frame", "private", "hidden"]
  },
  { id: "frame", type: "FRAME", name: "Main", visible: true, childIds: [] },
  { id: "private", type: "FRAME", name: "Other", visible: true, childIds: [] },
  { id: "hidden", type: "FRAME", name: "Hidden", visible: false, childIds: [] }
]
const bytes = Buffer.from("design asset")
const exporter: typeof runCodegenExporter = async (pin, request): Promise<CanvasCodegenOutput> => {
  const ref = {
    assetId: "offline-asset",
    mimeType: "text/plain",
    byteLength: bytes.length,
    sha256: canvasHash(bytes)
  }
  const source = { ...pin.source, nodeIds: request.nodeIds ?? pin.source.nodeIds }
  return {
    summary: { source, pageName: "Home", diagnostics: [], referenceAssetId: ref.assetId },
    nodes: source.nodeIds.map((nodeId) => ({
      id: nodeId,
      type: "FRAME",
      childIds: [],
      name: "Main",
      visible: true,
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      assetIds: [ref.assetId]
    })),
    components: [],
    tokens: [],
    assets: [{ ref, bytes }],
    baseline:
      request.framework && request.styling
        ? {
            source,
            framework: request.framework,
            styling: request.styling,
            entryPaths: ["index.html"],
            files: [
              {
                path: "index.html",
                content: { type: "asset", assetId: ref.assetId },
                rootNodeIds: source.nodeIds
              }
            ],
            assets: [ref],
            dependencies: [],
            diagnostics: []
          }
        : undefined
  }
}

const data = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.data
}

function createService(useExporter = exporter, pushGrants?: DesignPushGrantRepository, onAttachmentsChanged?: (id: string) => void) {
  return new DesignCapabilityService({
    root: join(root, "capabilities"),
    documents,
    sessions,
    exporter: useExporter,
    pushGrants,
    onAttachmentsChanged,
    readThread: (threadId) => threads.get(threadId) ?? null
  })
}

function pull(who = caller) {
  return service.pinSnapshot(who, {
    sessionId: id,
    pageId: "page",
    expectedRevision: 1,
    nodeIds: ["frame"]
  })
}

async function createCanvas(path: string, title: string) {
  const session = await documents.create({ requestId: canvasHash(title), workspace: path, title })
  await documents.commitCandidate(
    session.id,
    "commit",
    0,
    JSON.stringify({
      version: 1,
      revision: 1,
      pageId: "page",
      graph: { nodes: { $canvasType: "map", entries: nodes.map((node) => [node.id, node]) } }
    })
  )
  return session.id
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "design-capability-"))
  workspace = join(root, "workspace")
  outside = join(root, "outside")
  alias = join(root, "alias")
  await Promise.all([mkdir(workspace), mkdir(outside)])
  await symlink(workspace, alias, "junction")
  db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  sessions = new DesignSessionStore(db)
  const manager = new DesignRunManager(sessions, {
    execute: async () => undefined,
    abort: () => undefined,
    finalize: (event) => event,
    publish: () => undefined
  })
  documents = new CanvasDocumentService(sessions, manager)
  id = await createCanvas(workspace, "Design")
  outsideId = await createCanvas(outside, "Private design")
  threads = new Map([
    [caller.threadId, { incarnation: caller.incarnation, workspacePath: alias }],
    [other.threadId, { incarnation: other.incarnation, workspacePath: workspace }]
  ])
  service = createService()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await service?.close()
  db?.close()
  if (root) await rm(root, { recursive: true, force: true })
})

it("discovers and pins a closed canvas through a canonical workspace alias", async () => {
  expect(data(await service.listSessions(caller, {})).items).toEqual([
    { sessionId: id, title: "Design", revision: 1 }
  ])
  const artboards = data(await service.listArtboards(caller, { sessionId: id, limit: 1 }))
  expect(artboards).toMatchObject({
    revision: 1,
    items: [{ pageId: "page", pageName: "Home", nodeId: "frame", name: "Main" }]
  })
  expect(
    data(
      await service.listArtboards(caller, { sessionId: id, cursor: artboards.nextCursor })
    ).items.map((row) => row.nodeId)
  ).toEqual(["private"])
  expect(
    await service.listArtboards(other, { sessionId: id, cursor: artboards.nextCursor })
  ).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } })
  const pin = vi.spyOn(documents, "pinCodegenSnapshot")
  const first = data(await pull())
  const second = data(await pull(other))
  expect(first.source).toEqual(second.source)
  expect(first.snapshotId).not.toBe(second.snapshotId)
  expect(pin).toHaveBeenCalledTimes(1)
  const baseline = data(
    await service.exportBaseline(caller, {
      snapshotId: first.snapshotId,
      framework: "html",
      styling: "css"
    })
  )
  const assetId = baseline.assets[0].assetId
  expect(baseline.files[0].content).toEqual({ type: "asset", assetId })
  const chunk = data(
    await service.readAsset(caller, { snapshotId: first.snapshotId, assetId, offset: 1, length: 3 })
  )
  expect(Buffer.from(chunk.base64, "base64").toString()).toBe("esi")
  expect(chunk.nextOffset).toBe(4)
  expect(await service.readAsset(other, { snapshotId: second.snapshotId, assetId })).toMatchObject({
    ok: false,
    error: { code: "ACCESS_DENIED" }
  })
})

it("binds context cursors to the snapshot and section", async () => {
  const request = {
    sessionId: id,
    pageId: "page",
    expectedRevision: 1,
    nodeIds: ["frame", "private"]
  }
  const { snapshotId } = data(await service.pinSnapshot(caller, request))
  const first = data(await service.getContext(caller, { snapshotId, section: "nodes", limit: 1 }))
  if (first.section !== "nodes") throw new Error("Expected a page of nodes")
  const cursor = first.value.nextCursor
  expect(cursor).toBeDefined()
  expect(first.value.items.map((item) => item.id)).toEqual(["frame"])
  expect(
    data(await service.getContext(caller, { snapshotId, section: "nodes", cursor }))
  ).toMatchObject({
    value: { items: [{ id: "private" }] }
  })
  const invalid = { ok: false, error: { code: "INVALID_INPUT" } }
  expect(await service.getContext(caller, { snapshotId, section: "assets", cursor })).toMatchObject(
    invalid
  )
  const second = data(await service.pinSnapshot(caller, request))
  expect(
    await service.getContext(caller, { snapshotId: second.snapshotId, section: "nodes", cursor })
  ).toMatchObject(invalid)
})

it("denies cross-workspace pull, other-thread access, stale revisions and export outside the pin", async () => {
  const denied = { ok: false, error: { code: "ACCESS_DENIED" } }
  expect(await service.listArtboards(caller, { sessionId: outsideId })).toMatchObject(denied)
  const selection = { sessionId: id, pageId: "page", expectedRevision: 1, nodeIds: ["frame"] }
  expect(await service.pinSnapshot(caller, { ...selection, sessionId: outsideId })).toMatchObject(
    denied
  )
  expect(await service.pinSnapshot(caller, { ...selection, expectedRevision: 0 })).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE", retryable: true }
  })
  const snapshot = data(await pull())
  expect(
    await service.getContext(other, { snapshotId: snapshot.snapshotId, section: "summary" })
  ).toMatchObject(denied)
  expect(
    await service.exportBaseline(caller, {
      snapshotId: snapshot.snapshotId,
      framework: "html",
      styling: "css",
      nodeIds: ["private"]
    })
  ).toMatchObject(denied)
  expect(
    await service.getContext(caller, {
      snapshotId: snapshot.snapshotId,
      section: "summary",
      workspacePath: outside
    })
  ).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } })
})

it("limits a cross-workspace push to its snapshot and revokes after workspace change or thread deletion", async () => {
  const select = {
    sessionId: outsideId,
    pageId: "page",
    expectedRevision: 1,
    scope: { kind: "selected-layers" as const, nodeIds: ["frame"] }
  }
  const capture = vi.fn<Parameters<DesignCapabilityService["grantPush"]>[2]>((directory, signal) =>
    documents.pinCodegenSnapshot(
      outsideId,
      { workspace: documents.current(outsideId).workspace, pageId: "page", revision: 1 },
      select.scope,
      directory,
      signal
    )
  )
  const pushed = data(await service.grantPush(caller, select, capture))
  const request = { snapshotId: pushed.snapshotId, section: "summary" }
  expect(data(await service.getContext(caller, request)).section).toBe("summary")
  expect(data(await service.listSnapshots(caller, {})).items).toEqual([pushed])
  expect(await service.getContext(other, request)).toMatchObject({
    ok: false,
    error: { code: "ACCESS_DENIED" }
  })
  await service.onThreadWorkspaceCommitted(caller.threadId, workspace)
  expect((await service.getContext(caller, request)).ok).toBe(true)
  threads.set(caller.threadId, { incarnation: caller.incarnation, workspacePath: outside })
  await service.onThreadWorkspaceCommitted(caller.threadId, outside)
  expect(await service.getContext(caller, request)).toMatchObject({
    ok: false,
    error: { code: "ACCESS_DENIED" }
  })
  const fresh = data(await service.grantPush(caller, select, capture))
  expect(capture).toHaveBeenCalledTimes(2)
  expect(await readdir(join(root, "capabilities", "pins"))).toHaveLength(1)
  threads.delete(caller.threadId)
  service.revokeThread(caller.threadId)
  threads.set(caller.threadId, {
    incarnation: { ...caller.incarnation, token: "replacement" },
    workspacePath: outside
  })
  expect(
    await service.getContext(caller, { ...request, snapshotId: fresh.snapshotId })
  ).toMatchObject({ ok: false, error: { code: "ACCESS_DENIED" } })
})

it("keeps disk pins across restart while requiring a fresh grant; expired grants deny reads", async () => {
  const { snapshotId } = data(await pull())
  const now = vi.spyOn(Date, "now")
  now.mockReturnValue(Date.now() + DESIGN_GRANT_TTL + 1)
  const request = { snapshotId, section: "summary" }
  expect(await service.getContext(caller, request)).toMatchObject({
    ok: false,
    error: { code: "CONTEXT_EXPIRED" }
  })
  now.mockRestore()
  await service.close()
  service = createService()
  expect(await service.getContext(caller, request)).toMatchObject({
    ok: false,
    error: { code: "ACCESS_DENIED" }
  })
  const pin = vi.spyOn(documents, "pinCodegenSnapshot")
  const fresh = data(await pull())
  expect(fresh.snapshotId).not.toBe(snapshotId)
  expect(pin).not.toHaveBeenCalled()
})

function setupPushRepository(database = db) {
  database.run(DESIGN_PUSH_GRANTS_SCHEMA)
  return new DesignPushGrantRepository(database)
}

function push(sessionId: string) {
  const scope = { kind: "selected-artboards" as const, nodeIds: ["frame"] }
  return service.grantPush(caller, { sessionId, pageId: "page", expectedRevision: 1, scope },
    (directory, signal) => documents.pinCodegenSnapshot(sessionId, {
      workspace: documents.current(sessionId).workspace, pageId: "page", revision: 1
    }, scope, directory, signal))
}

it.each(["same", "cross"])("restores a %s-workspace push even when the startup manifest has expired", async kind => {
  await service.close()
  const repository = setupPushRepository()
  service = createService(exporter, repository)
  const ref = data(await push(kind === "same" ? id : outsideId))
  const rootPins = join(root, "capabilities", "pins")
  const [key] = await readdir(rootPins)
  const manifestPath = join(rootPins, key, "manifest.json")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  expect(manifest.expiresAt).toBeGreaterThanOrEqual(Date.parse(ref.expiresAt))
  await service.close()
  await writeFile(manifestPath, JSON.stringify({ ...manifest, expiresAt: 1 }))
  const capture = vi.spyOn(documents, "pinCodegenSnapshot")
  service = createService(exporter, repository)
  expect(data(await service.listSnapshots(caller, {})).items).toEqual([ref])
  expect(await readdir(rootPins)).toEqual([key])
  expect(capture).not.toHaveBeenCalled()
  expect(await service.getContext(caller, { snapshotId: ref.snapshotId, section: "summary" }))
    .toMatchObject({ ok: true })
  expect(data(await service.inspectAttachments(other, [ref.snapshotId])))
    .toEqual([{ snapshotId: ref.snapshotId, state: "unknown", renewable: false }])
})

it("restores a push after closing and reopening its SQLite database", async () => {
  await service.close()
  const file = join(root, "push-grants.sqlite")
  let database = new NativeSqliteAdapter(new DatabaseSync(file))
  try {
    service = createService(exporter, setupPushRepository(database))
    const ref = data(await push(outsideId))
    await service.close()
    database.close()
    database = new NativeSqliteAdapter(new DatabaseSync(file))
    service = createService(exporter, new DesignPushGrantRepository(database))
    expect(data(await service.listSnapshots(caller, {})).items).toEqual([ref])
  } finally {
    await service.close()
    database.close()
  }
})

it.each([
  { scope: "thread", stored: 6, expected: 5 },
  { scope: "global", stored: 33, expected: 32 }
])("starts when durable pushes exceed the $scope quota", async ({ scope, stored, expected }) => {
  await service.close()
  const repository = setupPushRepository()
  service = createService(exporter, repository)
  await push(id)
  await service.close()
  const [seed] = repository.forOwner(caller.threadId, caller.incarnation)
  for (let index = 1; index < stored; index++) {
    const owner = scope === "global"
      ? { threadId: `thread-${index}`, incarnation: { token: `owner-${index}`, legacyCreatedAt: index } }
      : index === stored - 1 ? other : caller
    threads.set(owner.threadId, { incarnation: owner.incarnation, workspacePath: workspace })
    repository.insert({ ...seed, id: randomUUID(), threadId: owner.threadId,
      incarnationKey: threadIncarnationKey(owner.incarnation) })
  }
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  service = createService(exporter, repository)
  const restored = [...threads].map(([threadId, { incarnation }]) =>
    service.workspaceTransition({ threadId, incarnation }, workspace, outside).grants.length
  )
  expect(restored.reduce((total, count) => total + count, 0)).toBe(expected)
  expect(Math.max(...restored)).toBeLessThanOrEqual(4)
  if (scope === "thread") expect(restored[1]).toBe(1)
  expect(repository.active()).toHaveLength(stored)
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("quota is full"))
})

it("revokes a stale workspace grant before restoring the same snapshot at the thread quota", async () => {
  await service.close()
  const repository = setupPushRepository()
  const issue = vi.spyOn(DesignCapabilityGrantStore.prototype, "issue")
  service = createService(exporter, repository)
  const ref = data(await push(id))
  const stale = issue.mock.results[0].value
  for (let index = 0; index < 3; index++) data(await push(id))
  expect(stale.signal.aborted).toBe(false)
  threads.set(caller.threadId, { incarnation: caller.incarnation, workspacePath: outside })
  const renewed = data(await service.renewSnapshot(caller, ref.snapshotId))
  expect(renewed.snapshotId).toBe(ref.snapshotId)
  expect(stale.signal.reason).toMatchObject({ code: "ACCESS_DENIED" })
  expect(service.workspaceTransition(caller, outside, workspace).grants).toHaveLength(4)
  expect(data(await service.listSnapshots(caller, {})).items).toEqual([renewed])
})

it("re-pins a missing committed snapshot and restores an expired push only for its owner", async () => {
  await service.close()
  const repository = setupPushRepository()
  service = createService(exporter, repository)
  const ref = data(await push(outsideId))
  await service.close()
  await rm(join(root, "capabilities", "pins"), { force: true, recursive: true })
  const now = vi.spyOn(Date, "now")
  now.mockReturnValue(Date.now() + DESIGN_PUSH_GRANT_TTL + 1)
  service = createService(exporter, repository)
  const request = { snapshotId: ref.snapshotId, section: "summary" }
  expect(await service.getContext(caller, request)).toMatchObject({ ok: false, error: { code: "CONTEXT_EXPIRED" } })
  expect(await service.renewSnapshot(other, ref.snapshotId)).toMatchObject({ ok: false, error: { code: "ACCESS_DENIED" } })
  const renewed = data(await service.renewSnapshot(caller, ref.snapshotId))
  expect(renewed.snapshotId).toBe(ref.snapshotId)
  expect(renewed.source).toEqual(ref.source)
  expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(ref.expiresAt))
  expect((await service.getContext(caller, request)).ok).toBe(true)
})

it("refuses to recover a missing pin from a different committed revision", async () => {
  await service.close()
  const repository = setupPushRepository()
  service = createService(exporter, repository)
  const ref = data(await push(outsideId))
  await service.close()
  await rm(join(root, "capabilities", "pins"), { force: true, recursive: true })
  await documents.commitCandidate(outsideId, "edit-after-push", 1, JSON.stringify({
    version: 1,
    revision: 2,
    pageId: "page",
    graph: { nodes: { $canvasType: "map", entries: nodes.map(node => [node.id, node]) } }
  }))
  service = createService(exporter, repository)
  expect(data(await service.listSnapshots(caller, {})).items).toEqual([])
  expect(data(await service.inspectAttachments(caller, [ref.snapshotId]))).toEqual([
    { snapshotId: ref.snapshotId, state: "snapshot-unavailable", renewable: false }
  ])
})

it("rebinds opted-in pushes, revokes pulls, and reports subsequent owner-only revocations", async () => {
  await service.close()
  const repository = setupPushRepository()
  const changed = vi.fn()
  service = createService(exporter, repository, changed)
  const pushed = data(await push(outsideId))
  const pulled = data(await pull())
  const plan = service.workspaceTransition(caller, workspace, outside)
  const changeWorkspace = (next: string) => () => threads.set(caller.threadId, {
    incarnation: caller.incarnation, workspacePath: next
  })
  service.commitWorkspaceTransition(plan, true, changeWorkspace(outside))
  expect(data(await service.listSnapshots(caller, {})).items).toEqual([pushed])
  expect(await service.getContext(caller, { snapshotId: pulled.snapshotId, section: "summary" }))
    .toMatchObject({ ok: false, error: { code: "ACCESS_DENIED" } })
  expect(() => service.commitWorkspaceTransition(plan, true, changeWorkspace(outside))).toThrow("设计附件已变更")
  service.commitWorkspaceTransition(service.workspaceTransition(caller, outside, workspace), false, changeWorkspace(workspace))
  expect(data(await service.inspectAttachments(caller, [pushed.snapshotId])))
    .toEqual([{ snapshotId: pushed.snapshotId, state: "workspace-revoked", renewable: true }])
  service.revokeSession(outsideId, "canvas-moved")
  expect(data(await service.inspectAttachments(caller, [pushed.snapshotId])))
    .toEqual([{ snapshotId: pushed.snapshotId, state: "canvas-moved", renewable: false }])
  expect(await service.renewSnapshot(caller, pushed.snapshotId)).toMatchObject({ ok: false })
  expect(changed).toHaveBeenLastCalledWith(caller.threadId)
})

it("coalesces concurrent baseline requests and cancels the in-flight exporter on revoke", async () => {
  await service.close()
  const started = Promise.withResolvers<AbortSignal>()
  const joined = Promise.withResolvers<void>()
  const exportBaseline = DesignSnapshotReader.prototype.exportBaseline
  let requests = 0
  vi.spyOn(DesignSnapshotReader.prototype, "exportBaseline").mockImplementation(function (
    this: DesignSnapshotReader,
    request
  ) {
    const result = exportBaseline.call(this, request)
    if (++requests === 2) joined.resolve()
    return result
  })
  let exports = 0
  service = createService(async (pin, request, signal) => {
    if (!request.framework) return exporter(pin, request, signal)
    exports++
    started.resolve(signal)
    return new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  })
  const { snapshotId } = data(await pull())
  const args = { snapshotId, framework: "html", styling: "css" }
  const results = Promise.all([
    service.exportBaseline(caller, args),
    service.exportBaseline(caller, args)
  ])
  const signal = await started.promise
  await joined.promise
  expect((await service.revokeSnapshot(caller, snapshotId)).ok).toBe(true)
  expect(signal.aborted).toBe(true)
  expect(exports).toBe(1)
  for (const result of await results) {
    expect(result).toMatchObject({ ok: false, error: { code: "ACCESS_DENIED" } })
  }
})
