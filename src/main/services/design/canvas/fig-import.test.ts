import { deflateRawSync } from "node:zlib"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import JSZip from "jszip"
import { describe, expect, it, vi } from "vitest"
import type { BrowserWindow } from "electron"
import type { CanvasDocumentService } from "./document-service"
import { CanvasFigImporter, checkKiwiChunks, preflightFig } from "./fig-import"

const { pick, decode } = vi.hoisted(() => ({ pick: vi.fn(), decode: vi.fn() }))
vi.mock("electron", () => ({ dialog: { showOpenDialog: pick } }))
vi.mock("./decoder-host", () => ({ decodeCanvasInView: decode }))

function kiwi(decoded: string) {
  const header = Buffer.alloc(12)
  header.write("fig-kiwi")
  header.writeUInt32LE(101, 8)
  const block = (bytes: Buffer) => {
    const size = Buffer.alloc(4)
    size.writeUInt32LE(bytes.length)
    return [size, bytes]
  }
  return Buffer.concat([
    header,
    ...block(deflateRawSync("schema")),
    ...block(deflateRawSync(decoded))
  ])
}

describe(".fig preflight", () => {
  it("reads raw compressed blocks and refuses truncation, cancellation and expanded overflow", async () => {
    const bytes = kiwi("content")
    const controller = new AbortController()
    await expect(checkKiwiChunks(bytes, 100, controller.signal)).resolves.toBe(13)
    await expect(checkKiwiChunks(bytes, 4, controller.signal)).rejects.toThrow("超限")
    await expect(checkKiwiChunks(bytes.subarray(0, -1), 100, controller.signal)).rejects.toThrow(
      "长度"
    )
    controller.abort(new Error("cancelled"))
    await expect(checkKiwiChunks(bytes, 100, controller.signal)).rejects.toThrow("cancelled")
  })

  it("validates an archive before handing the untouched file to the decoder", async () => {
    const root = await mkdtemp(join(tmpdir(), "cmb-fig-test-"))
    try {
      const file = join(root, "test.fig")
      const zip = new JSZip().file("canvas.fig", kiwi("content"))
      const bytes = await zip.generateAsync({ type: "nodebuffer" })
      await writeFile(file, bytes)
      const signal = new AbortController().signal
      await expect(preflightFig(file, signal)).resolves.toEqual(bytes)
      const png = Buffer.alloc(24)
      png.write("PNG", 1)
      png.writeUInt32BE(100_000, 16)
      png.writeUInt32BE(100_000, 20)
      zip.file("images/large", png)
      await writeFile(file, await zip.generateAsync({ type: "nodebuffer" }))
      await expect(preflightFig(file, signal)).rejects.toThrow("像素数超限")
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  it("accepts an archive actually written by the pinned OpenPencil engine", async () => {
    const root = await mkdtemp(join(tmpdir(), "cmb-real-fig-"))
    try {
      const require = createRequire(join(process.cwd(), "apps/design-canvas/package.json"))
      const core = await import(pathToFileURL(require.resolve("@open-pencil/core")).href)
      const fig = await import(
        pathToFileURL(require.resolve("@open-pencil/core/io/formats/fig")).href
      )
      const graph = core.createDocumentGraph("design", "light")
      const page = graph.getPages()[0]
      graph.createNode("FRAME", page.id, { name: "验证画板", width: 320, height: 240 })
      const file = join(root, "local.fig")
      await writeFile(file, await fig.exportFigFile(graph, { renderHeadlessThumbnail: false }))
      const checked = await preflightFig(file, new AbortController().signal)
      const decoded = await fig.parseFigFile(Uint8Array.from(checked).buffer, { populate: "all" })
      expect(decoded.getPages()[0].childIds.map((id: string) => decoded.getNode(id)?.name)).toEqual(
        ["验证画板"]
      )
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  it("confirms pages only and commits the complete decode with an idempotent title", async () => {
    const root = await mkdtemp(join(tmpdir(), "cmb-fig-commit-"))
    try {
      const file = join(root, "多页.fig")
      await writeFile(file, kiwi("content"))
      pick.mockResolvedValue({ canceled: false, filePaths: [file] })
      const pages = [
        { id: "page", name: "页面", frames: [{ id: "art", name: "首页" }] },
        { id: "library", name: "组件库", frames: [{ id: "component", name: "组件" }] }
      ]
      const scene = JSON.stringify({ graph: {
        nodes: { entries: [["instance", { componentId: "component" }], ["component", {}]] },
        styles: { entries: [["paint", {}]] }, variables: { entries: [["token", {}]] }
      } })
      const preview = Uint8Array.of(1, 2)
      const diagnostics = [{ code: "font", severity: "warning", message: "fallback" }]
      decode.mockResolvedValue({ scene, pages, preview, diagnostics })
      const snapshot = { id: "ds_test" }
      const create = vi.fn().mockResolvedValue(snapshot)
      const importer = new CanvasFigImporter({ create } as unknown as CanvasDocumentService)
      const owner = { webContents: { id: 12 } } as BrowserWindow
      await expect(importer.stageFigImport(owner, "job", root, vi.fn())).resolves.toEqual({
        jobId: "job", fileName: "多页.fig", defaultTitle: "多页",
        pages: [{ id: "page", name: "页面" }, { id: "library", name: "组件库" }]
      })
      const command = { jobId: "job", commandId: "commit" }
      await expect(importer.commitFigImport(12, { ...command, title: "  " })).rejects.toThrow("设计稿名称")
      expect(create).not.toHaveBeenCalled()
      await expect(importer.commitFigImport(12, { ...command, title: "  自定义稿  " })).resolves.toBe(snapshot)
      await expect(importer.commitFigImport(12, { ...command, title: "自定义稿" })).resolves.toBe(snapshot)
      await expect(importer.commitFigImport(12, command)).rejects.toThrow("命令已绑定")
      expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: "自定义稿", source: "fig", scene: { json: scene, images: undefined }, preview, diagnostics
      }))
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })
})
