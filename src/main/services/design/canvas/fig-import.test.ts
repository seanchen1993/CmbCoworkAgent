import { deflateRawSync } from "node:zlib"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import JSZip from "jszip"
import { describe, expect, it, vi } from "vitest"
vi.mock("electron", () => ({}))
import { checkKiwiChunks, preflightFig, selectFigLayers } from "./fig-import"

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

  it("includes component dependencies for selected Frames", () => {
    const node = (id: string, parentId: string | null, childIds: string[], extra?: object) => [
      id,
      { id, parentId, childIds, ...extra }
    ]
    const scene = JSON.stringify({
      version: 1,
      revision: 0,
      pageId: "page",
      graph: {
        nodes: {
          entries: [
            node("root", null, ["page", "library"]),
            node("page", "root", ["art", "skip"]),
            node("library", "root", ["component"]),
            node("art", "page", ["instance"]),
            node("skip", "page", []),
            node("instance", "art", [], { componentId: "component" }),
            node("component", "library", ["child"]),
            node("child", "component", [])
          ]
        }
      }
    })
    const result = selectFigLayers(
      {
        scene,
        diagnostics: [],
        pages: [{ id: "page", name: "Page", frames: [{ id: "art", name: "Art" }] }]
      },
      ["art"]
    )
    const ids = JSON.parse(result).graph.nodes.entries.map(([id]: [string]) => id)
    expect(ids).toEqual(["root", "page", "library", "art", "instance", "component", "child"])
  })
})
