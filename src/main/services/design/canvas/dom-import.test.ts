import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CanvasDomImporter } from "./dom-import"
import { writeZipFromDirectoryStreaming } from "../streaming-zip"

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
      diagnostics: []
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
      preview: Uint8Array.of(1)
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

  it("expires an abandoned preview", async () => {
    vi.useFakeTimers()
    await stage(importer, "expired")
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await expect(
      importer.commit(1, { mode: "new", jobId: "expired", commandId: "create" }, vi.fn())
    ).rejects.toThrow("已过期")
  })
})
