import sharp from "sharp"
import { inspectCanvasImage } from "./image-assets"
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../../../db/native-sqlite-adapter"
import { DesignRunManager } from "../run-manager"
import { DesignSessionWorkspaces } from "../session-workspace"
import { DesignSessionStore } from "../session-store"
import { CanvasDocumentService, EMPTY_CANVAS_SCENE } from "./document-service"
import { canvasHash } from "./document-store"
import { createDesignState } from "../../../../shared/managed-design-session"

const candidate = (revision: number, pageId = "page") =>
  JSON.stringify({ ...EMPTY_CANVAS_SCENE, revision, pageId })

describe("canvas durable revisions", () => {
  let workspace: string
  let db: NativeSqliteAdapter
  let store: DesignSessionStore
  let service: CanvasDocumentService
  let manager: DesignRunManager
  let id: string

  function connect() {
    db = new NativeSqliteAdapter(new DatabaseSync(join(workspace, "design.sqlite")))
    store = new DesignSessionStore(db)
    manager = new DesignRunManager(store, {
      execute: async () => undefined,
      abort: () => undefined,
      finalize: (event) => event,
      publish: () => undefined
    })
    service = new CanvasDocumentService(store, manager)
  }

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "cmb-canvas-service-"))
    connect()
    id = (await service.create({ requestId: "unit", workspace })).id
  })

  it("returns bounded read-only layer evidence and marks unavailable selection as unknown", async () => {
    const entries = Array.from({ length: 120 }, (_, index) => [
      `layer-${index}`,
      {
        id: `layer-${index}`,
        name: `Layer ${index}`,
        type: index < 12 ? "PAGE" : "TEXT",
        text: "文本".repeat(200),
        x: index,
        y: index,
        width: 100,
        height: 40
      }
    ])
    const scene = JSON.stringify({
      ...EMPTY_CANVAS_SCENE,
      revision: 1,
      graph: { nodes: { entries } }
    })
    await service.commitCandidate(id, "read-only-summary", 0, scene)

    const summary = await service.readReadOnlySummary(id)
    expect(summary.selection).toBe("unknown")
    expect(summary.pages).toHaveLength(12)
    expect(summary.layers).toHaveLength(100)
    expect(summary.text.reduce((size, item) => size + item.text.length, 0)).toBeLessThanOrEqual(4_000)
  })

  it("creates a grouped blank revision once and checks immutable replay options after a move and restart", async () => {
    const group = manager.createGroup({ title: "Canvas" })
    const options = { workspace, requestId: "grouped", groupId: group.id, preferredModelId: "custom:one",
      designSystem: { id: "one", name: "One" }, initialSettings: { memoryEnabled: true } }
    const session = await service.create(options)
    expect(session).toMatchObject({ meta: { groupId: group.id, designSystemId: "one" },
      settings: { memoryEnabled: true, outputStyle: "default" },
      state: { messages: [], inputValue: "", attachedFiles: null, canvas: { revision: 0 } } })
    expect(store.canvasHead(session.id)?.revision).toBe(0)
    manager.setSessionGroup(session.id, null, group.id)
    db.close()
    connect()
    expect(await service.create(options)).toMatchObject({ id: session.id, meta: { groupId: null } })
    for (const patch of [{ groupId: null }, { preferredModelId: "custom:two" }, { initialSettings: {} },
      { designSystem: { id: "two", name: "Two" } }]) {
      await expect(service.create({ ...options, ...patch })).rejects.toThrow("已使用")
    }
    expect(manager.list()).toHaveLength(2)
  })

  it("refuses a missing group and rolls back files and the canvas head when the group disappears before insert", async () => {
    const group = manager.createGroup({ title: "临时" })
    const options = { workspace, requestId: "missing-group", groupId: group.id }
    const sessionId = "ds_canvas_" + canvasHash(options.requestId).slice(0, 32)
    const publish = service.files.publish.bind(service.files)
    vi.spyOn(service.files, "publish").mockImplementationOnce(async (...args) => {
      const result = await publish(...args)
      manager.dissolveGroup(group.id)
      return result
    })
    await expect(service.create(options)).rejects.toThrow("不存在")
    await expect(service.create(options)).rejects.toThrow("不存在")
    expect(service.files.publish).toHaveBeenCalledOnce()
    expect(store.canvasHead(sessionId)).toBeNull()
    expect(store.get(sessionId)).toBeNull()
    await expect(access(join(workspace, ".cmb-design", sessionId))).rejects.toThrow()
  })

  it("persists independent working directories for each new canvas and replays the same request", async () => {
    const workspaces = new DesignSessionWorkspaces(join(workspace, "design-workspaces"))
    const managed = new CanvasDocumentService(store, manager, undefined, undefined, undefined, workspaces)
    const parent = await realpath(workspace)
    const request = { requestId: "managed-first", workspace, workspaceParentPath: parent }
    const first = await managed.create(request)
    const second = await managed.create({ ...request, requestId: "managed-second" })
    expect(first.workspacePath).toBe(join(parent, first.id))
    expect(second.workspacePath).toBe(join(parent, second.id))
    expect(first.workspacePath).not.toBe(second.workspacePath)
    expect(store.get(first.id)?.workspacePolicyVersion).toBe(1)
    expect(await managed.create(request)).toMatchObject({ id: first.id, workspacePath: first.workspacePath })
  })

  it("promotes in a shared requirement root and scopes rollback, relocation and removal to one canvas", async () => {
    const shared = join(await realpath(workspace), "requirement")
    const target = join(await realpath(workspace), "other")
    await mkdir(shared)
    await mkdir(target)
    await writeFile(join(shared, "prd.md"), "# Keep the PRD")
    const managed = new CanvasDocumentService(store, manager, undefined, undefined, undefined,
      new DesignSessionWorkspaces(join(workspace, "design-workspaces")))
    const seed = (id: string) => manager.create({
      id, workspacePath: shared, workspacePolicyVersion: 1,
      state: { ...createDesignState(), outputMode: "vector" },
      meta: { id, kind: "prompt", title: id, createdAt: 1, updatedAt: 1 }
    })
    const promote = async (id: string) => {
      await managed.promote(id, shared, (workspacePath, canvasCommit) => manager.start(
        { requestId: `${id}-run`, designSessionId: id, kind: "canvas", prompt: "绘制首页" },
        true, { workspacePath, canvasCommit }))
      await manager.waitForRun(id)
    }
    const sibling = seed("ds_shared_sibling")
    const active = seed("ds_shared_active")
    const group = manager.createGroup({ title: "AI" })
    manager.setSessionGroup(active.id, group.id)
    manager.setSessionPinned(active.id, true)
    await promote(sibling.id)
    await expect(managed.promote(active.id, shared, () => { throw new Error("write failed") })).rejects.toThrow("write failed")
    await promote(active.id)
    expect(store.get(active.id)?.meta).toMatchObject({ kind: "canvas", groupId: group.id, groupPosition: 1, pinned: true })
    expect(manager.get(active.id).meta).toEqual(store.get(active.id)?.meta)
    const projected = (root: string, id: string) => join(root, ".cmb-design", id, "canvas.json")
    expect(store.get(active.id)?.workspacePath).toBe(shared)
    await access(projected(shared, active.id))
    await managed.move(active.id, target, 1)
    await access(projected(target, active.id))
    await expect(access(projected(shared, active.id))).rejects.toThrow()
    await managed.move(active.id, shared, 1)
    await managed.remove(active.id)
    await expect(access(projected(shared, active.id))).rejects.toThrow()
    await access(projected(shared, sibling.id))
    expect(await readFile(join(shared, "prd.md"), "utf8")).toBe("# Keep the PRD")
  })

  it("pins full canvas-order scopes across move and remove without hydrating images", async () => {
    const children = Array.from({ length: 101 }, (_, i) => ({
      id: `nested-${i}`, name: "Child", type: "GROUP", visible: true, childIds: []
    }))
    const nodes = [
      { id: "page", name: "Page", type: "CANVAS", visible: true, childIds: ["parent", "second"] },
      { id: "parent", name: "Artboard", type: "FRAME", visible: true, childIds: children.map(child => child.id) },
      { id: "second", name: "Other", type: "FRAME", visible: true, childIds: [] },
      ...children
    ]
    const scene = {
      ...EMPTY_CANVAS_SCENE, pageId: "another-page", revision: 1,
      graph: { nodes: { $canvasType: "map", entries: nodes.map(node => [node.id, node]) },
        images: { $canvasType: "map", entries: [["image", { $canvasType: "bytes", entries: [137, 80, 78, 71, 13, 10, 26, 10] }]] } }
    }
    await service.commitCandidate(id, "pin-commit", 0, JSON.stringify(scene))
    const expected = { workspace: await realpath(workspace), revision: 1, pageId: "page" }
    const pinDirectory = join(workspace, "pin")
    const hydrate = vi.spyOn(service.files, "hydrate")
    const pin = service.pinCodegenSnapshot(id, expected, {
      kind: "selected-layers", nodeIds: ["second", ...children.map(child => child.id), "parent"]
    }, pinDirectory, new AbortController().signal)
    const moveRoot = join(workspace, "new-location")
    await mkdir(moveRoot)
    const moving = service.move(id, moveRoot)
    const fixed = await pin
    expect(fixed.source.nodeIds).toEqual(["parent", "second"])
    expect(hydrate).not.toHaveBeenCalled()
    await moving
    const explicit = service.pinCodegenSnapshot(id, { ...expected, workspace: await realpath(moveRoot) }, {
      kind: "selected-artboards", nodeIds: ["second"]
    }, join(workspace, "explicit-pin"), new AbortController().signal)
    const removing = service.remove(id)
    expect((await explicit).source.nodeIds).toEqual(["second"])
    await removing
    expect(await readFile(join(pinDirectory, fixed.images.image.sha256 + ".png"))).toHaveLength(8)
    expect(JSON.parse(await readFile(join(pinDirectory, "revision.json"), "utf8")).scene.graph.images.entries).toEqual([])
  })

  it("removes uncommitted create files after publish or SQLite failure and can retry", async () => {
    const requestId = "create-with-error"
    const expectedId = "ds_canvas_" + canvasHash(requestId).slice(0, 32)
    const path = join(workspace, ".cmb-design", expectedId)
    const options = { requestId, workspace, source: "pixso_zip" as const, diagnostics: [] }
    vi.spyOn(service.files, "writeDiagnostics").mockRejectedValueOnce(new Error("publish failed"))
    await expect(service.create(options)).rejects.toThrow("publish failed")
    await expect(access(path)).rejects.toThrow()
    vi.spyOn(store, "save").mockImplementationOnce(() => { throw new Error("database busy") })
    await expect(service.create(options)).rejects.toThrow("database busy")
    await expect(access(path)).rejects.toThrow()
    expect(store.canvasHead(expectedId)).toBeNull()
    await expect(service.create(options)).resolves.toMatchObject({ id: expectedId, state: { canvas: { source: "pixso_zip" } } })
  })

  it("keeps an imported canvas title after revision changes and renames without altering the canvas head", async () => {
    const imported = await service.create({ requestId: "named-pixso", workspace, source: "pixso_zip", title: "导入画板" })
    expect(imported.meta).toMatchObject({ title: "导入画板", titleOverride: "导入画板" })
    await service.commitCandidate(imported.id, "edit-after-import", 0, candidate(1))
    const head = store.canvasHead(imported.id)
    expect(manager.get(imported.id).meta.title).toBe("导入画板")
    manager.rename({ id: imported.id, expectedTitle: "导入画板", title: "改名画板" })
    expect(store.canvasHead(imported.id)).toEqual(head)
    expect(store.get(imported.id)?.meta).toMatchObject({ title: "改名画板", titleOverride: "改名画板" })
  })

  it("persists binary images through create, load, commit, history and insert", async () => {
    const image = new Uint8Array(10 * 1024 * 1024).fill(7)
    const scene = JSON.stringify({ ...EMPTY_CANVAS_SCENE, revision: 0 })
    const imported = await service.create({
      requestId: "binary-images",
      workspace,
      scene: { json: scene, images: { large: image } }
    })
    const assertLargeImage = (actual: Uint8Array | undefined) => {
      expect(actual?.byteLength).toBe(image.byteLength)
      expect(actual?.[0]).toBe(7)
      expect(actual?.[actual!.length - 1]).toBe(7)
    }
    assertLargeImage((await service.load(imported.id)).images.large)
    await service.commitCandidate(imported.id, "binary-edit", 0, {
      json: candidate(1),
      images: { large: image }
    })
    assertLargeImage((await service.load(imported.id)).images.large)
    await service.history(imported.id, "undo", "binary-undo", 1)
    assertLargeImage((await service.load(imported.id)).images.large)
    await service.history(imported.id, "redo", "binary-redo", 2)
    assertLargeImage((await service.load(imported.id)).images.large)
    const merge = vi.fn(async bundle => ({
      scene: { ...bundle.scene, revision: bundle.scene.revision + 1 },
      images: { ...bundle.images, inserted: image },
      diagnostics: []
    }))
    await service.insertArtboard(imported.id, "binary-insert", 3, "binary-fingerprint", new AbortController().signal, merge)
    const loaded = await service.load(imported.id)
    assertLargeImage(loaded.images.large)
    assertLargeImage(loaded.images.inserted)
    expect(merge).toHaveBeenCalledOnce()
  }, 60_000)

  it("deduplicates identical binary images in a comparison baseline", async () => {
    const image = new Uint8Array([1, 2, 3, 4])
    const scene = JSON.stringify({ ...EMPTY_CANVAS_SCENE, revision: 0 })
    const created = await service.create({
      requestId: "binary-baseline",
      workspace,
      source: "html",
      scene: { json: scene, images: {} },
      requirementImport: {
        comparisonScene: { json: scene, images: { first: image, second: image } }
      }
    })
    const baseline = created.state.requirementOrigin && "baseline" in created.state.requirementOrigin
      ? created.state.requirementOrigin.baseline
      : undefined
    expect(baseline?.kind).toBe("canvas")
    if (!baseline || baseline.kind !== "canvas") throw new Error("Missing canvas baseline")
    const baselineRoot = join(
      workspace,
      ".cmb-design",
      created.id,
      "requirement-baselines",
      baseline.id,
      "files"
    )
    const manifest = JSON.parse(await readFile(join(baselineRoot, "../baseline.json"), "utf8")) as {
      files: Array<{ path: string }>
    }
    expect(manifest.files.filter(file => file.path.startsWith("assets/") )).toHaveLength(1)
  })

  it("atomically promotes a prompt session with its canonical workspace and one first run", async () => {
    const id = "ds_promote"
    manager.create({
      id,
      meta: { id, title: "设计", kind: "prompt", createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), outputMode: "vector" },
      workspacePath: null
    })
    const file = join(workspace, ".cmb-design", id, "revisions", "0.json")
    const link = join(workspace, "link")
    await symlink(workspace, link)
    const promote = () =>
      service.promote(id, link, (workspacePath, canvasCommit) =>
        manager.start(
          {
            requestId: "first-run",
            designSessionId: id,
            kind: "canvas",
            prompt: "绘制首页"
          },
          true,
          { workspacePath, canvasCommit }
        )
      )
    vi.spyOn(store, "save").mockImplementationOnce(() => {
      throw new Error("database busy")
    })
    await expect(promote()).rejects.toThrow("database busy")
    await expect(access(file)).rejects.toThrow()
    expect(store.canvasHead(id)).toBeNull()
    expect(store.get(id)?.workspacePath).toBeNull()
    const [first, second] = await Promise.all([promote(), promote()])
    expect(second.id).toBe(first.id)
    expect(store.findRequest("first-run")?.runId).toBe(first.activeRunId)
    expect(store.get(id)).toMatchObject({
      meta: { kind: "canvas" },
      workspacePath: await realpath(workspace)
    })
    expect(store.canvasHead(id)).toMatchObject({ source: "blank", revision: 0 })
    expect(store.findRequest("first-run")?.sessionId).toBe(id)
  })

  it("invalidates a blank canvas questionnaire when drawing commits, even after undo", async () => {
    const brief = {
      id: "brief",
      revision: 0,
      status: "pending",
      canvasRevision: 0,
      prompt: "首页",
      userPrompt: "首页"
    } as const
    manager.start(
      { requestId: "brief", designSessionId: id, kind: "questions", prompt: "首页" },
      true,
      { brief: { ...brief } }
    )
    const png = await sharp({
      create: { width: 1, height: 1, channels: 3, background: "#fff" }
    })
      .png()
      .toBuffer()
    await service.savePreview(id, 0, png)
    expect(store.get(id)?.state.brief?.status).toBe("pending")
    await service.commitCandidate(id, "drawing", 0, candidate(1))
    await service.history(id, "undo", "undo-drawing", 1)
    expect(store.get(id)?.state.brief?.status).toBe("invalidated")
    expect(manager.isUntouchedCanvas(manager.get(id))).toBe(false)
    expect(() =>
      manager.checkBriefConfirmation({
        sessionId: id,
        requestId: "stale",
        expectedBriefId: "brief",
        expectedBriefRevision: 0,
        expectedCanvasRevision: 0,
        skip: true
      })
    ).toThrow("画布已更新")
    expect(store.findRequest("stale")).toBeNull()
  })
  afterEach(async () => {
    db.close()
    await rm(workspace, { force: true, recursive: true })
  })

  it("deduplicates normalized image assets, isolates sessions and verifies resources before moving", async () => {
    const file = join(workspace, "image.png")
    await sharp({ create: { width: 9, height: 7, channels: 4, background: "#ff003380" } }).png().toFile(file)
    const link = join(workspace, "link.png")
    await symlink(file, link)
    await expect(inspectCanvasImage(link)).rejects.toThrow()
    const image = await inspectCanvasImage(file)
    const [ref] = await service.installImages(id, [image, image], () => undefined)
    expect(ref).toMatchObject({ width: 9, height: 7, mimeType: "image/webp" })
    expect(await sharp(await service.imageBytes(id, ref.assetId)).metadata()).toMatchObject({ hasAlpha: true })
    const other = await service.create({ requestId: "other", workspace })
    await expect(service.imageBytes(other.id, ref.assetId)).rejects.toThrow("不属于当前会话")
    await expect(service.imageBytes(id, "../image")).rejects.toThrow()
    const destination = await mkdir(join(workspace, "destination")).then(() => join(workspace, "destination"))
    const asset = join(workspace, ".cmb-design", id, "assets", ref.assetId + ".webp")
    await writeFile(asset, Buffer.alloc(ref.bytes))
    await expect(service.move(id, destination)).rejects.toThrow("校验失败")
    expect(service.current(id).workspace).toBe(await realpath(workspace))
    await writeFile(asset, image.data)
    await service.move(id, destination)
    expect(await service.imageBytes(id, ref.assetId)).toEqual(Uint8Array.from(image.data))
    await service.remove(id)
    await expect(access(join(destination, ".cmb-design", id))).rejects.toThrow()
  })

  it("commits one CAS winner and remembers the receipt after restart", async () => {
    const first = service.commitCandidate(id, "first", 0, candidate(1))
    const competing = service.commitCandidate(id, "competing", 0, candidate(1, "other"))
    await expect(first).resolves.toBe(1)
    await expect(competing).rejects.toThrow("修订冲突")
    db.close()
    connect()
    expect(store.get(id)?.meta.canvas?.revision).toBe(1)
    await expect(service.commitCandidate(id, "first", 0, candidate(1))).resolves.toBe(1)
    await expect(
      service.commitCandidate(id, "first", 0, candidate(1, "different"))
    ).rejects.toThrow("已使用")
    expect((await service.load(id)).head).toMatchObject({ revision: 1, cursor: 1, tip: 1 })
  })

  it("undoes and redoes monotonically and retires redo on a new edit", async () => {
    await service.commitCandidate(id, "edit", 0, candidate(1))
    await expect(service.history(id, "undo", "undo", 1)).resolves.toBe(2)
    expect(JSON.parse((await service.load(id)).json).pageId).toBe("")
    await expect(service.history(id, "redo", "redo", 2)).resolves.toBe(3)
    expect(JSON.parse((await service.load(id)).json).pageId).toBe("page")
    await service.history(id, "undo", "undo-again", 3)
    await service.commitCandidate(id, "branch", 4, candidate(5, "branch"))
    await expect(service.history(id, "redo", "discarded", 5)).resolves.toBe(5)
  })

  it("does not advance the database on disk failure and replays a failed projection", async () => {
    vi.spyOn(service.files, "publish").mockRejectedValueOnce(new Error("disk full"))
    await expect(service.commitCandidate(id, "retry", 0, candidate(1))).rejects.toThrow("disk full")
    expect(store.canvasHead(id)?.revision).toBe(0)
    const projection = vi
      .spyOn(service.files, "project")
      .mockRejectedValueOnce(new Error("sharing violation"))
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      await expect(service.commitCandidate(id, "retry", 0, candidate(1))).resolves.toBe(1)
      expect(store.canvasOutbox()).toHaveLength(1)
      await service.replay()
      expect(projection).toHaveBeenCalledTimes(2)
      expect(store.canvasOutbox()).toEqual([])
    } finally {
      warning.mockRestore()
    }
  })

  it("keeps a stale artboard candidate retryable and commits a single history step", async () => {
    const merge = vi.fn(async bundle => ({ scene: { ...bundle.scene, pageId: "imported", revision: bundle.scene.revision + 1 }, images: bundle.images, diagnostics: [] }))
    const signal = new AbortController().signal
    await service.commitCandidate(id, "edit", 0, candidate(1))
    await expect(service.insertArtboard(id, "import", 0, "import-hash", signal, merge))
      .resolves.toEqual({ status: "conflict", revision: 1 })
    expect(merge).not.toHaveBeenCalled()
    await expect(service.insertArtboard(id, "import", 1, "import-hash", signal, merge))
      .resolves.toEqual({ status: "inserted", revision: 2 })
    await service.history(id, "undo", "undo-import", 2)
    expect(JSON.parse((await service.load(id)).json).pageId).toBe("page")
    await service.history(id, "redo", "redo-import", 3)
    expect(JSON.parse((await service.load(id)).json).pageId).toBe("imported")
    await expect(service.insertArtboard(id, "import", 1, "import-hash", signal, merge))
      .resolves.toEqual({ status: "inserted", revision: 2 })
    expect(merge).toHaveBeenCalledTimes(1)
  })

  it("checks the pinned workspace after a queued move", async () => {
    const target = join(workspace, "moved")
    await mkdir(target)
    const origin = await realpath(workspace)
    const move = service.move(id, target)
    const merge = vi.fn()
    const insert = service.insertArtboard(id, "import", 0, "hash", new AbortController().signal, merge, origin)
    await expect(insert).rejects.toThrow("画布工作目录已切换")
    await move
    expect(merge).not.toHaveBeenCalled()
    expect((await service.load(id)).head.revision).toBe(0)
  })

  it("removes unpublished import files when new canvas creation is cancelled", async () => {
    const controller = new AbortController()
    const requestId = "cancelled-import"
    const newId = "ds_canvas_" + canvasHash(requestId).slice(0, 32)
    const publish = service.files.publish.bind(service.files)
    vi.spyOn(service.files, "publish").mockImplementationOnce(async (...args) => {
      const result = await publish(...args)
      controller.abort(new Error("import cancelled"))
      return result
    })
    await expect(service.create({ requestId, workspace, signal: controller.signal }))
      .rejects.toThrow("import cancelled")
    expect(store.canvasHead(newId)).toBeNull()
    await expect(access(join(workspace, ".cmb-design", newId))).rejects.toThrow("ENOENT")
  })

  it("moves the canvas tree and tombstones the session before cleanup", async () => {
    const destination = join(workspace, "目标工作区")
    await mkdir(destination)
    const original = await service.files.root(workspace, id)
    await service.move(id, destination)
    expect((await service.load(id)).head.revision).toBe(0)
    await expect(access(original)).rejects.toThrow()
    const remove = service.files.remove.bind(service.files)
    vi.spyOn(service.files, "remove").mockImplementation(async (...args) => {
      expect(store.wasDeleted(id)).toBe(true)
      return remove(...args)
    })
    await service.remove(id)
    expect(store.canvasHead(id)).toBeNull()
    await expect(service.create({ requestId: "unit", workspace })).rejects.toThrow("已删除")
  })
})
