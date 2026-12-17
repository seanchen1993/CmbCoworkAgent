import { build } from "esbuild"
import { DatabaseSync } from "node:sqlite"
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createDesignState, type DesignSessionSnapshot } from "../../../shared/managed-design-session"
import type { DesignPageSelector } from "../../../shared/requirement-design-source"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { DesignSessionStore } from "./session-store"
import { DesignRunManager } from "./run-manager"
import { createRequirementComparisonWorker } from "./requirement-worker-client"
import { CanvasDocumentService } from "./canvas/document-service"
import { DesignPackageService } from "./design-package"
import { captureHtmlRequirementBaseline, readRequirementBaseline, readDesignSourceBundle } from "./requirement-baseline"
import { writePreparedDesignGeneration } from "./requirement-generation"
import { REQUIREMENT_DESIGN_LIMITS } from "./requirement-diff"
import {
  archiveRequirementDesignPage, canvasRequirementOrigin, classifyRequirementOrigin,
  createRequirementDesignReader, inheritRequirementOrigin, writeRequirementDesignMaterials
} from "./requirement-source"

const dirs: string[] = []
const dbs: NativeSqliteAdapter[] = []
afterEach(async () => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function directory() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "design-requirement-")))
  dirs.push(dir)
  return dir
}

function snapshot(id = "ds_page"): DesignSessionSnapshot {
  return {
    id, seq: 0, activeRunId: null, lastSeenSeq: 0, workspacePath: null,
    meta: { id, title: "Imported page", createdAt: 1, updatedAt: 1 },
    state: createDesignState()
  }
}

const selector: DesignPageSelector = { sessionId: "ds_page", kind: "html", variationId: null }

async function fixture(html = "<main><p>之前</p></main>", files: Record<string, Buffer> = {}) {
  const workspace = await directory()
  const root = path.join(workspace, ".cmb-design", "ds_page_design-main")
  await mkdir(root, { recursive: true })
  const entry = path.join(root, "index.html")
  await writeFile(entry, html)
  for (const [file, bytes] of Object.entries(files)) await writeFile(path.join(root, file), bytes)
  const baseline = await captureHtmlRequirementBaseline({ artifactDirectory: root, root, entryPath: "index.html", files: Object.keys(files) })
  let current = snapshot()
  current.workspacePath = workspace
  current.state = { ...current.state, artifactPath: entry, html, artifactRevision: 1, generationState: "done",
    requirementOrigin: { kind: "webpage", generationScope: "delta", baseline: baseline.ref } }
  const reader = createRequirementDesignReader({
    getSession: () => current,
    available: () => {},
    readCanvas: () => Promise.reject(new Error("Not a canvas"))
  })
  return { workspace, root, entry, baseline, reader, html, get current() { return current },
    change(html: string) {
      current = { ...current, state: { ...current.state, html, artifactRevision: (current.state.artifactRevision ?? 0) + 1 } }
    } }
}

describe("trusted design requirement source", () => {
  it("classifies actual import origins and preserves conversion scope", () => {
    expect(canvasRequirementOrigin("url")).toMatchObject({ kind: "webpage", generationScope: "delta" })
    expect(canvasRequirementOrigin("html", "html")).toMatchObject({ kind: "html", generationScope: "delta" })
    expect(canvasRequirementOrigin("html", "zip")).toMatchObject({ kind: "page_zip", generationScope: "delta" })
    for (const [source, kind] of [["pixso_zip", "prototype_zip"], ["fig", "fig"], ["blank", "blank_canvas"]] as const)
      expect(canvasRequirementOrigin(source)).toMatchObject({ kind, generationScope: "full" })
    expect(classifyRequirementOrigin(snapshot())).toMatchObject({ kind: "prompt", generationScope: "full" })
    const reference = snapshot()
    reference.meta.kind = "import_url"
    reference.state.attachedFiles = [{ filename: "Page", filePath: "/capture/index.html", size: 0, content: "", mimeType: "text/html",
      sourceUrl: "https://example.test", truncated: false }]
    expect(classifyRequirementOrigin(reference)).toMatchObject({ kind: "web_reference", generationScope: "full" })
    reference.state.canvas = { source: "html", revision: 0 }
    expect(classifyRequirementOrigin(reference)).toBeUndefined()
    for (const source of ["url", "blank"] as const) {
      const parent = canvasRequirementOrigin(source)
      expect(inheritRequirementOrigin(parent, selector, "fingerprint")).toMatchObject({
        generationScope: parent.generationScope, parent: { selector, snapshotHash: "fingerprint" }
      })
    }
  })

  it("strips renderer provenance at create, migrate, patch, and durable boundaries", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    dbs.push(db)
    const store = new DesignSessionStore(db)
    const manager = new DesignRunManager(store, { publish: vi.fn(), execute: vi.fn(), abort: vi.fn(), finalize: event => event })
    const unsafe = { kind: "webpage", generationScope: "delta" } as const
    const seed = snapshot()
    seed.state.requirementOrigin = unsafe
    const created = manager.create(seed)
    expect(created.state.requirementOrigin).toMatchObject({ kind: "prompt", generationScope: "full" })
    expect(manager.patch(seed.id, { requirementOrigin: unsafe }).state.requirementOrigin).toEqual(created.state.requirementOrigin)
    const legacy = snapshot("ds_legacy")
    legacy.state.requirementOrigin = unsafe
    manager.migrate([legacy])
    expect(manager.get(legacy.id).state.requirementOrigin).toBeUndefined()
    const trusted = manager.create(snapshot("ds_trusted"), false, undefined, unsafe)
    expect(store.get(trusted.id)?.state.requirementOrigin).toEqual(unsafe)
    store.save({ ...trusted, state: { ...trusted.state, requirementOrigin: { kind: "fig", generationScope: "full" } } }, [])
    expect(store.get(trusted.id)?.state.requirementOrigin).toEqual(unsafe)
  })

  it("keeps the import immutable, invalidates stale tokens, and detects revert", async () => {
    const f = await fixture()
    const initial = await f.reader.read(selector)
    expect(initial.summary.state).toBe("unchanged")
    await writeFile(f.entry, "<main><p>之后</p></main>")
    f.change("<main><p>之后</p></main>")
    await expect(f.reader.read(selector, { snapshotToken: initial.summary.snapshotToken }))
      .rejects.toMatchObject({ code: "STALE_SNAPSHOT" })
    expect((await f.reader.read(selector)).changes).toEqual([expect.objectContaining({ before: "之前", after: "之后" })])
    const sealed = await readRequirementBaseline(f.root, f.baseline.ref)
    expect(await readFile(path.join(sealed.root, "index.html"), "utf8")).toBe(f.html)
    f.change(f.html)
    expect((await f.reader.read(selector)).summary.state).toBe("unchanged")
  })

  it("extracts just the edited text from an imported page with a large captured stylesheet", async () => {
    const css = Array.from({ length: 9_000 }, (_, i) =>
      `.item-${i} { color: #335577; margin: 0 4px; padding: 3px; display: flex; }`).join("\n")
    const f = await fixture(`<style>${css}</style><main>之前</main>`)
    f.change(f.html.replace("之前", "之后"))
    const inspected = await f.reader.inspect(selector.sessionId, selector)
    if (!inspected.success) throw new Error(inspected.error)
    expect(inspected.pages[0]).toMatchObject({ generationScope: "delta", state: "ready", changeCount: 1 })
    const page = await f.reader.read(selector, { snapshotToken: inspected.pages[0].snapshotToken })
    expect(page.changes).toEqual([expect.objectContaining({ kind: "dom", before: "之前", after: "之后" })])
    const requirementRoot = await directory()
    const { pending } = await writePreparedDesignGeneration(await directory(), requirementRoot, "req", [page])
    const delta = path.join(requirementRoot, path.dirname(pending.contextPath), "pages", page.summary.pageKey, "delta")
    expect(JSON.parse(await readFile(path.join(delta, "part-0001.json"), "utf8"))).toEqual(page.changes)
  })

  it("compares an imported page with large local assets and still detects a changed asset", async () => {
    const image = Buffer.alloc(17 * 1024 * 1024)
    const f = await fixture('<main>之前</main><img src="large.png"><img src="cover.png"><img src="icon.png">', {
      "large.png": image, "cover.png": image, "icon.png": Buffer.from("original")
    })
    f.change(f.html.replace("之前", "之后"))
    await writeFile(path.join(f.root, "icon.png"), "edited")
    const page = await f.reader.read(selector)
    expect(page.summary).toMatchObject({ state: "ready", changeCount: 2 })
    expect(page.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "modify", kind: "asset", path: "asset:icon.png" }),
      expect.objectContaining({ type: "modify", kind: "dom", before: "之前", after: "之后" })
    ]))
  })

  it("applies the node limit to each version and reports a real overflow during inspection", async () => {
    const markers = "<!--row-->".repeat(REQUIREMENT_DESIGN_LIMITS.nodes / 2)
    const f = await fixture(`<main>${markers}之前</main>`)
    f.change(f.html.replace("之前", "之后"))
    expect((await f.reader.read(selector)).changes).toEqual([expect.objectContaining({ before: "之前", after: "之后" })])
    f.change(`<main>${markers}${markers}之后</main>`)
    await expect(f.reader.inspect(selector.sessionId, selector)).resolves.toMatchObject({
      success: true, pages: [{ state: "over_budget", diagnostics: [expect.stringContaining("节点数")] }]
    })
  })

  it("reports the reader timeout in Chinese and preserves caller cancellation", async () => {
    const f = await fixture()
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort(new DOMException("Timeout", "TimeoutError")))
    try {
      await expect(f.reader.inspect(selector.sessionId, selector)).resolves.toMatchObject({
        success: true, pages: [{ state: "over_budget", diagnostics: [expect.stringContaining("20 秒")] }]
      })
    } finally {
      timer.mockRestore()
    }
    const reason = new Error("cancel inspection")
    await expect(f.reader.read(selector, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  })

  it("verifies copied baseline contents during workspace migration and supports rollback", async () => {
    const f = await fixture()
    const destination = await directory()
    const service = new DesignPackageService()
    const params = { sessionId: selector.sessionId, oldWorkspacePath: f.workspace, newWorkspacePath: destination,
      artifactPath: f.entry, requirementBaseline: f.baseline.ref }
    const migrated = await service.migrateSessionArtifacts(params)
    const root = path.dirname(migrated.newArtifactPath!)
    expect((await readRequirementBaseline(root, f.baseline.ref)).entryPath).toBe("index.html")
    await migrated.rollback()
    await expect(readFile(migrated.newArtifactPath!)).rejects.toThrow()
    const original = await readRequirementBaseline(f.root, f.baseline.ref)
    await writeFile(path.join(original.root, "index.html"), "modified baseline")
    await expect(service.migrateSessionArtifacts(params)).rejects.toThrow(/校验/)
    expect(await readdir(path.join(destination, ".cmb-design"))).toEqual([])
    await f.baseline.rollback()
    await expect(readRequirementBaseline(f.root, f.baseline.ref)).rejects.toThrow()
  })

  it("distinguishes missing dependencies and invalid baselines from unchanged pages", async () => {
    const f = await fixture()
    f.change('<p>之后</p><img src="missing.png">')
    expect((await f.reader.read(selector)).summary.state).toBe("incomplete")
    await f.baseline.rollback()
    await expect(f.reader.inspect(selector.sessionId, selector)).resolves.toMatchObject({
      success: true, pages: [{ state: "baseline_missing" }]
    })
  })

  it("uses the sealed first canvas revision after editing and moving a page ZIP canvas", async () => {
    const workspace = await directory()
    const destination = await directory()
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    dbs.push(db)
    const store = new DesignSessionStore(db)
    const manager = new DesignRunManager(store, { publish: vi.fn(), execute: vi.fn(), abort: vi.fn(), finalize: event => event })
    const service = new CanvasDocumentService(store, manager)
    const scene = (revision: number, characters: string) => ({
      version: 1, revision, pageId: "page", graph: { nodes: { entries: [
        ["page", { type: "CANVAS", name: "Imported page", childIds: ["label"] }],
        ["label", { type: "TEXT", characters, childIds: [] }]
      ] } }
    })
    const created = await service.create({ requestId: "archive", workspace, source: "html",
      scene: JSON.stringify(scene(0, "Before")), requirementImport: { packageKind: "zip" } })
    expect(created.state.requirementOrigin).toMatchObject({
      kind: "page_zip", generationScope: "delta", baseline: { kind: "canvas", revision: 0 }
    })
    const source = createRequirementDesignReader({
      getSession: id => manager.get(id), available: () => {},
      readCanvas: id => service.readRequirementDocument(id)
    })
    const pick = { kind: "canvas", sessionId: created.id, pageId: "page" } as const
    expect((await source.read(pick)).summary.state).toBe("unchanged")
    await service.commitCandidate(created.id, "edit", 0, JSON.stringify(scene(1, "After")))
    const moved = await service.move(created.id, destination)
    expect(moved.workspacePath).toBe(destination)
    const current = await source.read(pick)
    expect(current.summary.state).toBe("ready")
    expect(current.changes).toEqual([expect.objectContaining({ type: "modify", kind: "canvas" })])
    expect(current.htmlFile).toBe(path.join(destination, ".cmb-design", created.id, "canvas.json"))
  })

  it("runs the comparison in a worker and aborts outstanding work", async () => {
    const f = await fixture()
    const workerDirectory = await directory()
    const entry = path.join(workerDirectory, "requirement-design-worker.cjs")
    await symlink(path.resolve("node_modules"), path.join(workerDirectory, "node_modules"), "junction")
    await build({ entryPoints: ["src/main/services/design/requirement-worker.ts"], outfile: entry,
      platform: "node", format: "cjs", bundle: true, packages: "external",
      define: { "import.meta.url": JSON.stringify(pathToFileURL(entry).href) } })
    const compare = createRequirementComparisonWorker(entry)
    const input = {
      kind: "html" as const, variationId: null,
      current: { root: f.root, entryPath: "index.html", html: "<p>工作线程内容</p>" },
      baseline: { root: f.root, entryPath: "index.html", html: "<p>基线</p>" }
    }
    await expect(compare(input, AbortSignal.timeout(5_000))).resolves.toMatchObject({
      kind: "html", changes: [{ type: "modify", before: "基线", after: "工作线程内容" }]
    })
    const controller = new AbortController()
    const pending = compare(input, controller.signal)
    controller.abort(new Error("stop comparison"))
    await expect(pending).rejects.toThrow("stop comparison")
  }, 15_000)

  it("writes large UTF-8 deltas in order, excludes unchanged pages, and verifies archived snapshots", async () => {
    const f = await fixture()
    const requirementRoot = await directory()
    const unchanged = await f.reader.read(selector)
    await expect(writeRequirementDesignMaterials(requirementRoot, "none", [unchanged]))
      .rejects.toMatchObject({ code: "NO_CHANGES" })
    f.change("<main><p>" + "变更😀".repeat(250_000) + "</p></main>")
    const changed = await f.reader.read(selector)
    const written = await writeRequirementDesignMaterials(requirementRoot, "generation", [unchanged, changed])
    expect(written.pages).toHaveLength(1)
    const evidence = path.join(requirementRoot, "source", "design", "runs", "generation", path.dirname(written.pages[0].evidence))
    const { files: parts } = JSON.parse(await readFile(path.join(evidence, "index.json"), "utf8")) as { files: string[] }
    expect(parts.length).toBeGreaterThan(1)
    const bytes = await Promise.all(parts.map(part => readFile(path.join(evidence, part))))
    expect(bytes.every(part => part.length <= 20 * 1024 && !part.toString().includes("\ufffd"))).toBe(true)
    const material = Buffer.concat(bytes)
    expect(material.length).toBeGreaterThan(2 * 1024 * 1024)
    expect(JSON.parse(material.toString())).toEqual(changed.changes)
    const archive = await archiveRequirementDesignPage(requirementRoot, "req", "generation", changed)
    const bundle = await readDesignSourceBundle(archive.directory, archive.sha256)
    expect(await readFile(path.join(bundle.root, bundle.entryPath), "utf8")).toBe(f.current.state.html)
  })
})
