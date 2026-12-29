import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CanvasDomImporter } from "./dom-import"
import { defaultSplitOptions } from "../../../../shared/design-canvas-split"
import { captureHtmlRequirementBaseline } from "../requirement-baseline"
import { writeZipFromDirectoryStreaming } from "../streaming-zip"
import { createDesignState, type DesignSessionSnapshot } from "../../../../shared/managed-design-session"

const runtime = vi.hoisted(() => ({
  root: "",
  choose: vi.fn(),
  capture: vi.fn(),
  compile: vi.fn(),
  audit: vi.fn()
}))
vi.mock("electron", () => ({
  app: { getPath: () => runtime.root },
  dialog: { showOpenDialog: runtime.choose }
}))
vi.mock("./dom-capture", () => ({ captureOfflineDom: runtime.capture }))
vi.mock("./dom-compiler-host", () => ({ runDomCompiler: runtime.compile }))
vi.mock("../package-dependencies", async (importOriginal) => {
  const original = await importOriginal<typeof import("../package-dependencies")>()
  runtime.audit.mockImplementation(original.auditPackageDependencies)
  return { ...original, auditPackageDependencies: runtime.audit }
})

const owner = (id: number) => ({ webContents: { id } }) as BrowserWindow
const bounds = { x: 0, y: 0, width: 50, height: 60 }

describe("staged DOM import lifecycle", () => {
  let importer: CanvasDomImporter
  let input: string

  beforeEach(async () => {
    runtime.root = await mkdtemp(join(tmpdir(), "canvas-dom-stage-"))
    input = join(runtime.root, "index.html")
    await writeFile(input, "<h1>Test</h1>")
    runtime.choose.mockResolvedValue({ canceled: false, filePaths: [input] })
    runtime.capture.mockResolvedValue({
      snapshot: { title: "Test", bounds, children: [] },
      assets: {},
      diagnostics: [],
      preview: Uint8Array.of(2)
    })
    runtime.compile.mockResolvedValue({
      scene: { version: 1, revision: 0, pageId: "page", graph: {} },
      diagnostics: [
        {
          code: "font-fallback",
          severity: "warning",
          message: "https://user:pass@intranet/font?token=x"
        }
      ],
      artboardId: "board",
      preview: Uint8Array.of(1),
      previewKind: "canvas",
      summary: { editableTexts: 1 }
    })
    importer = new CanvasDomImporter()
  })
  afterEach(async () => {
    await importer.shutdown()
    vi.useRealTimers()
    await rm(runtime.root, { force: true, recursive: true })
  })
  const stage = (importer: CanvasDomImporter, requestId: string) =>
    importer.stage(
      owner(1),
      { requestId, source: { type: "local" } },
      runtime.root,
      () => undefined
    )

  it("retains staged data after conflict and returns the same successful receipt", async () => {
    expect(await stage(importer, "one")).toMatchObject({
      status: "ready",
      width: 50,
      height: 60,
      previewKind: "canvas",
      summary: { editableTexts: 1 },
      diagnostics: [{ message: "https://intranet/font" }]
    })
    expect(await readdir(join(runtime.root, "canvas-dom-import"))).toEqual([])
    const request = {
      mode: "insert" as const,
      jobId: "one",
      commandId: "insert",
      attachmentId: "attachment",
      sessionId: "session",
      baseRevision: 0
    }
    const work = vi
      .fn()
      .mockResolvedValueOnce({ status: "conflict", revision: 1 })
      .mockResolvedValueOnce({ status: "inserted", revision: 2 })
    await expect(importer.commit(2, request, work)).rejects.toThrow("已过期")
    await expect(importer.commit(1, request, work)).resolves.toEqual({
      status: "conflict",
      revision: 1
    })
    await expect(importer.commit(1, { ...request, baseRevision: 1 }, work)).resolves.toEqual({
      status: "inserted",
      revision: 2
    })
    await expect(importer.commit(1, request, work)).resolves.toEqual({
      status: "inserted",
      revision: 2
    })
    expect(work).toHaveBeenCalledTimes(2)
  })

  it("labels the offline screenshot when the compiler cannot produce a preview", async () => {
    runtime.compile.mockResolvedValueOnce({ scene: {}, artboardId: "board", diagnostics: [], previewKind: "screenshot" })
    expect(await stage(importer, "screenshot")).toMatchObject({
      status: "ready", previewKind: "screenshot", preview: Uint8Array.of(2)
    })
  })

  it("keeps a canvas import usable when a sensitive page has no screenshot preview", async () => {
    runtime.capture.mockResolvedValueOnce({ snapshot: { title: "Test", bounds, children: [], sensitiveRects: [bounds] },
      assets: {}, diagnostics: [] })
    runtime.compile.mockResolvedValueOnce({ scene: {}, artboardId: "board", diagnostics: [] })
    expect(await stage(importer, "no-screenshot")).toMatchObject({ status: "ready", previewKind: undefined, preview: new Uint8Array() })
    expect(runtime.compile).toHaveBeenLastCalledWith(expect.objectContaining({ screenshotAvailable: false }), expect.anything(), undefined)
  })

  it("strips sensitive input values before offline replay and leaves normal control values editable", async () => {
    const { cleanCanvasReplayHtml } = await vi.importActual<typeof import("./dom-capture")>("./dom-capture")
    const html = cleanCanvasReplayHtml('<input type="password" value="pwd"><input type="file" value="private">' +
      '<input type="HIDDEN" value="token"><input type="text" value="customer"><textarea>visible</textarea>', vi.fn(), vi.fn())
    expect(html).not.toMatch(/pwd|private|token/)
    expect(html).toMatch(/value="customer"/)
    expect(html).toMatch(/<textarea>visible<\/textarea>/)
  })

  it("uses the package name for a default title and normalizes custom-title retries", async () => {
    const work = vi.fn().mockResolvedValue({ status: "created" })
    await stage(importer, "default")
    const request = { mode: "new" as const, jobId: "default", commandId: "create" }
    await importer.commit(1, request, work)
    expect(work).toHaveBeenLastCalledWith(expect.objectContaining({ title: "index" }), expect.any(AbortSignal))

    await stage(importer, "custom")
    const custom = { ...request, jobId: "custom" }
    await expect(importer.commit(1, { ...custom, title: "\u0001 " }, work)).rejects.toThrow("设计稿名称")
    await Promise.all([
      importer.commit(1, { ...custom, title: " e\u0301 " }, work),
      importer.commit(1, { ...custom, title: "é" }, work)
    ])
    await expect(importer.commit(1, { ...custom, title: "其他名称" }, work)).rejects.toThrow("参数不同")
    expect(work).toHaveBeenCalledTimes(2)
    expect(work).toHaveBeenLastCalledWith(expect.objectContaining({ title: "é" }), expect.any(AbortSignal))
  })

  it("cancels an active picker on owner destruction and cleans up the job", async () => {
    const picking = Promise.withResolvers<void>()
    runtime.choose.mockImplementationOnce(() => {
      picking.resolve()
      return new Promise(() => undefined)
    })
    const result = stage(importer, "picker")
    await picking.promise
    importer.cancelOwner(2)
    importer.cancelOwner(1)
    await expect(result).resolves.toEqual({ status: "cancelled" })
    expect(await readdir(join(runtime.root, "canvas-dom-import"))).toEqual([])
  })

  it("cleans up a staged ZIP when the selected entry cannot be audited", async () => {
    const site = join(runtime.root, "site")
    await mkdir(site)
    await writeFile(join(site, "index.html"), "<h1>Home</h1>")
    await writeFile(join(site, "detail.html"), "<h1>Detail</h1>")
    const zip = join(runtime.root, "site.zip")
    await writeZipFromDirectoryStreaming(site, zip)
    runtime.choose.mockResolvedValueOnce({ canceled: false, filePaths: [zip] })
    expect(await stage(importer, "zip")).toMatchObject({ status: "choose-entry" })
    runtime.audit.mockImplementationOnce(() => {
      throw new Error("unable to audit entry")
    })
    await expect(importer.render(1, "zip", "index.html", () => undefined)).rejects.toThrow(
      "unable to audit entry"
    )
    expect(await readdir(join(runtime.root, "canvas-dom-import"))).toEqual([])
    expect(() => importer.render(1, "zip", "index.html", () => undefined)).toThrow("已过期")
  })

  it("scrubs recorded state contents and drops unrelated templates during split replay", async () => {
    const { cleanCanvasReplayHtml } = await vi.importActual<typeof import("./dom-capture")>("./dom-capture")
    const source = '<template data-design-interaction="click"><template data-state="after"><div onclick="run()">' +
      '<input type="password" value="secret"><script>alert(1)</script><span>弹窗内容</span></div></template></template>' +
      '<template><div>不相关</div></template>'
    expect(cleanCanvasReplayHtml(source, vi.fn(), vi.fn())).not.toContain("弹窗内容")
    const cleaned = cleanCanvasReplayHtml(source, vi.fn(), vi.fn(), true)
    expect(cleaned).toContain("弹窗内容")
    expect(cleaned).not.toMatch(/不相关|secret|<script|onclick|run\(\)/)
  })

  it("requires the staged selection, rejects unknown IDs and scopes retries to the same boards", async () => {
    const id = "ds_split"
    const snapshot: DesignSessionSnapshot = {
      id, workspacePath: runtime.root, seq: 1, lastSeenSeq: 1, activeRunId: null,
      meta: { id, title: "测试网页", createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), html: "<h1>页面标题</h1>", artifactRevision: 1 }
    }
    runtime.capture.mockResolvedValueOnce({
      snapshot: { title: "测试网页", bounds, children: [{ kind: "text", name: "title", text: "页面标题", style: {}, bounds }] },
      assets: {}, diagnostics: []
    })
    const staged = await importer.stage(owner(1), { requestId: id, split: defaultSplitOptions, source: {
      type: "html-session", sessionId: id, variationId: null, expectedArtifactRevision: 1
    } }, runtime.root, () => {}, snapshot)
    expect(staged).toMatchObject({ status: "ready", boards: [{ id: "b0", kind: "page" }] })
    const work = vi.fn().mockResolvedValue({ status: "created" })
    const request = { jobId: id, commandId: id, mode: "new" as const }
    const pick = (...ids: string[]) => ({ ...request, selections: [{ jobId: id, ids }] })
    await expect(importer.commit(1, request, work)).rejects.toThrow("拆稿选择无效")
    await expect(importer.commit(1, pick("missing"), work)).rejects.toThrow("不存在")
    await expect(importer.commit(1, pick("b0", "b0"), work)).rejects.toThrow("拆稿选择无效")
    await expect(importer.commit(2, pick("b0"), work)).rejects.toThrow("过期")
    expect(work).not.toHaveBeenCalled()
    await importer.commit(1, pick("b0"), work)
    await importer.commit(1, pick("b0"), work)
    await expect(importer.commit(1, pick("missing"), work)).rejects.toThrow("导入参数不同")
    expect(work).toHaveBeenCalledOnce()
  })

  it("preflights all selected batches, resumes partial saves and replays without duplicates", async () => {
    const id = "ds_workflow"
    const session: DesignSessionSnapshot = {
      id, workspacePath: runtime.root, seq: 1, lastSeenSeq: 1, activeRunId: null,
      meta: { id, title: "工作流", createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), html: "<h1>工作流</h1>", artifactRevision: 1 }
    }
    const page = { kind: "text", name: "title", text: "工作流", style: {}, bounds }
    runtime.capture.mockResolvedValueOnce({
      snapshot: { title: "工作流", bounds, children: [page], alternates: [
        { kind: "state", name: "展开", bounds, children: [{ ...page, text: "菜单展开" }] }
      ] }, assets: {}, diagnostics: []
    })
    const tooLarge = new Error("Scene JSON exceeds the PoC size limit")
    const rendered = (n: number) => ({
      artboardId: "b" + n, artboardIds: ["b" + n], diagnostics: [], scene: {},
      thumbnails: [Uint8Array.of(n + 1)]
    })
    runtime.compile.mockRejectedValueOnce(tooLarge)
      .mockResolvedValueOnce(rendered(0)).mockResolvedValueOnce(rendered(1))
    const stage = await importer.stage(owner(1), { requestId: id, split: defaultSplitOptions, source: {
      type: "html-session", sessionId: id, variationId: null, expectedArtifactRevision: 1
    } }, runtime.root, () => {}, session)
    expect(stage).toMatchObject({ status: "ready", boards: [
      { id: "b0", preview: Uint8Array.of(1) },
      { id: "b1", preview: Uint8Array.of(2) }
    ] })
    const work = vi.fn().mockResolvedValueOnce({ status: "created", session: { id: "first" } })
      .mockRejectedValueOnce(new Error("disk busy"))
      .mockResolvedValueOnce({ status: "created", session: { id: "second" } })
    const submit = (...ids: string[]) => importer.commit(1, {
      jobId: id, commandId: id, mode: "new", selections: [{ jobId: id, ids }]
    }, work)
    runtime.compile.mockRejectedValueOnce(tooLarge).mockResolvedValueOnce(rendered(0)).mockRejectedValueOnce(tooLarge)
    await expect(submit("b0", "b1")).rejects.toThrow("单张画板")
    expect(work).not.toHaveBeenCalled()
    expect(await readdir(join(runtime.root, "canvas-dom-import"))).toEqual([])
    runtime.compile.mockRejectedValueOnce(tooLarge).mockResolvedValueOnce(rendered(0)).mockResolvedValueOnce(rendered(1))
    await expect(submit("b0", "b1")).rejects.toThrow("已保存 1 份")
    await expect(submit("b1")).rejects.toThrow("保持原选择")
    const done = { status: "created", session: { id: "first" }, additionalSessions: [{ id: "second" }] }
    await expect(submit("b0", "b1")).resolves.toEqual(done)
    await expect(submit("b0", "b1")).resolves.toEqual(done)
    expect(work.mock.calls.map(([part]) => part.compiled.artboardIds)).toEqual([["b0"], ["b1"], ["b1"]])
    expect(work.mock.calls.map(([part]) => part.title)).toEqual(["工作流（1/2）", "工作流（2/2）", "工作流（2/2）"])
    expect(await readdir(join(runtime.root, "canvas-dom-import"))).toEqual([])
  })

  it("expires an abandoned preview", async () => {
    vi.useFakeTimers()
    await stage(importer, "expired")
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await expect(
      importer.commit(1, { mode: "new", jobId: "expired", commandId: "create" }, vi.fn())
    ).rejects.toThrow("已过期")
  })

  it("compiles an HTML session offline and keeps its title and design system on the new Canvas", async () => {
    const snapshot: DesignSessionSnapshot = {
      id: "ds_original", workspacePath: runtime.root, seq: 3, lastSeenSeq: 3, activeRunId: null,
      meta: { id: "ds_original", title: "Source design", createdAt: 1, updatedAt: 1, designSystemName: "Library" },
      state: { ...createDesignState(), html: "<h1>Current HTML</h1>", selectedDesignSystemId: "library", artifactRevision: 3 }
    }
    runtime.capture.mockImplementationOnce(async ({ directory, entry }) => {
      expect(await readFile(join(directory, entry), "utf8")).toContain("Current HTML")
      return { snapshot: { title: "Different document title", bounds, children: [{}] }, assets: {}, diagnostics: [] }
    })
    const stage = await importer.stage(owner(1), { requestId: "convert", source: {
      type: "html-session", sessionId: snapshot.id, expectedArtifactRevision: 3, variationId: null
    } }, runtime.root, () => undefined, snapshot)
    expect(stage).toMatchObject({ status: "ready", title: snapshot.meta.title })
    const commit = { jobId: "convert", commandId: "convert", mode: "new" as const }
    const create = vi.fn().mockResolvedValue({ status: "created" })
    await expect(importer.commit(1, commit, create)).resolves.toEqual({ status: "created" })
    await expect(importer.commit(1, commit, create)).resolves.toEqual({ status: "created" })
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "Source design", workspace: runtime.root, designSystem: { id: "library", name: "Library" }
    }), expect.any(AbortSignal))
    expect(snapshot.state.html).toBe("<h1>Current HTML</h1>")
    expect(await readdir(join(runtime.root, "canvas-dom-import"))).toEqual([])
  })
  it("compiles the original import and current conversion with the same viewport and keeps delta origin", async () => {
    const id = "ds_delta_original"
    const directory = join(runtime.root, ".cmb-design", id + "_design-main")
    await mkdir(directory, { recursive: true })
    const entry = join(directory, "index.html")
    const imported = "<h1>Before</h1><script>window.ready=true</script>"
    await writeFile(entry, imported)
    const baseline = await captureHtmlRequirementBaseline({
      artifactDirectory: directory, root: directory, entryPath: "index.html", files: []
    })
    const state = { ...createDesignState(), html: "<h1>After</h1><script>window.ready=true</script>",
      artifactPath: entry, artifactRevision: 2,
      requirementOrigin: { kind: "webpage", generationScope: "delta", baseline: baseline.ref } as const }
    const snapshot: DesignSessionSnapshot = {
      id, state, workspacePath: runtime.root, seq: 2, lastSeenSeq: 2, activeRunId: null,
      meta: { id, title: "Imported design", createdAt: 1, updatedAt: 2 }
    }
    const inputs: string[] = []
    runtime.capture.mockImplementation(async ({ directory, entry, viewport }) => {
      expect(viewport).toEqual({ width: 900, height: 600 })
      inputs.push(await readFile(join(directory, entry), "utf8"))
      return { snapshot: { title: "Imported design", bounds, children: [{}] }, assets: {}, diagnostics: [] }
    })
    const result = await importer.stage(owner(1), { requestId: "convert_delta", source: {
      type: "html-session", sessionId: id, variationId: null, expectedArtifactRevision: 2,
      renderedPreview: { width: 900, height: 600, html: "<h1>After</h1>" }
    } }, runtime.root, () => {}, snapshot)
    expect(result).toMatchObject({ status: "ready", diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: "requirement_interaction_unavailable" })
    ]) })
    expect(inputs[0]).toContain("Before")
    expect(inputs[1]).toContain("After")
    const create = vi.fn().mockResolvedValue({ status: "created" })
    await importer.commit(1, { jobId: "convert_delta", commandId: "convert_delta", mode: "new" }, create)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      comparisonScene: expect.objectContaining({ json: expect.any(String), images: expect.anything() }), requirementOrigin: expect.objectContaining({ generationScope: "delta",
        parent: expect.objectContaining({ baselineId: baseline.ref.id }) })
    }), expect.any(AbortSignal))
  })

})
