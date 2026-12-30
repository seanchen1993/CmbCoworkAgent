import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import AdmZip from "adm-zip"
import { buildSync } from "esbuild"
import sharp from "sharp"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  mixedSheetDrawings,
  mixedWordDrawings,
  visualDocx,
  visualPdf,
  visualPptx,
  visualXlsx
} from "../../tests/support/document-attachment-fixtures.mjs"
import type { DraftExcerpt } from "../shared/file-jobs"
import { draftDocumentParts } from "../shared/draft-document-parts"
import { withPreviewRead } from "./attachment-preview"
import { parseFileBytes } from "./file-parser"
import { DeferredPreview } from "./deferred-preview"
import {
  closeFileAttachmentParserWorker,
  getFileAttachmentParserClient
} from "./file-attachment-parser/client"

const readInput = vi.hoisted(() => vi.fn<() => Promise<ArrayBuffer>>())
vi.mock("./bots/image-import", () => ({ readVerifiedBotInput: readInput }))

const launchImage = vi.hoisted(() => vi.fn<(options: WorkerOptions) => Worker>())
const launchParser = vi.hoisted(() => vi.fn<(options: WorkerOptions) => Worker>())
vi.mock("./chat-image-worker?nodeWorker", () => ({ default: launchImage }))
vi.mock("./file-attachment-parser/worker?nodeWorker", () => ({ default: launchParser }))

// Replace only electron-vite's launcher. Run both real workers with their normal
// limits and transfer lists. Keep the bundles and all fixture bytes in memory.
function launcher(entry: string) {
  const code = buildSync({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    platform: "node",
    bundle: true,
    format: "cjs",
    packages: "external",
    write: false,
    define: { "import.meta.url": JSON.stringify(import.meta.url) }
  }).outputFiles[0].text
  return (options: WorkerOptions) => new Worker(code, { ...options, eval: true })
}

const parserWorker = launcher("./file-attachment-parser/worker.ts")
const imageWorker = launcher("./chat-image-worker.ts")
beforeEach(() => {
  launchParser.mockImplementation(parserWorker)
  launchImage.mockImplementation(imageWorker)
})

const png = (background: string) =>
  sharp({ create: { width: 16, height: 16, channels: 3, background } })
    .png()
    .toBuffer()
const previews: DeferredPreview[] = []
function open(name: string, bytes: Buffer, check = () => {}) {
  const preview = new DeferredPreview(name, bytes, check)
  previews.push(preview)
  return preview
}

afterEach(() => {
  for (const preview of previews.splice(0)) preview.dispose()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})
afterAll(closeFileAttachmentParserWorker)

describe("deferred draft preview", () => {
  it("cleans the figure label without changing its original group", async () => {
    const name = "mem\u202eo.docx"
    const snapshot = await open(name, visualDocx([await png("red")])).read()
    expect(snapshot.deferredFigures?.[0]).toMatchObject({ group: name, filename: "memo.docx · 图 1" })
  })

  it.each(["small", "single", "total"] as const)(
    "preserves Word positions across vector, oversized and corrupt media (%s)",
    async (mode) => {
      const source = mixedWordDrawings(await png("red"), await png("blue"), mode)
      // Reading the first PNG would fail its CRC check. It must not block opening the
      // document, selecting the last PNG or identifying the unsupported vector.
      const header = source.lastIndexOf(Buffer.from("word/media/p0.png")) - 46
      source.writeUInt32LE(0, header + 16)
      const original = Buffer.from(source)
      const parse = vi.spyOn(getFileAttachmentParserClient("preview"), "parse")
      const preview = open("order.docx", source)
      expect(parse).not.toHaveBeenCalled()
      const [snapshot] = await Promise.all([preview.read(), preview.read()])
      expect(parse).toHaveBeenCalledTimes(1)
      expect(launchImage).not.toHaveBeenCalled()
      expect(snapshot.wordDrawingOrder).toEqual([null, "EMF", null, null])
      expect(snapshot.visualNotice).toBe("部分图片无法显示，原因见原文位置。")
      expect(snapshot.content).toContain("原文第 2 张图未读取：EMF")
      expect(snapshot.content).toContain("Row 4【图 4】")
      expect(snapshot).not.toHaveProperty("excerpt")
      const figures = snapshot.deferredFigures!
      expect(figures.map((item) => item.filename)).toEqual([
        "order.docx · 图 1",
        "order.docx · 图 3",
        "order.docx · 图 4"
      ])
      expect(draftDocumentParts(snapshot, figures.length).unplaced).toEqual([])
      const [blue, large, broken] = await preview.pixels({
        kind: "thumbnail",
        ids: [figures[2].id, figures[1].id, figures[0].id]
      })
      expect(launchImage).toHaveBeenCalledTimes(1)
      expect(large.available).toBe(false)
      expect(broken.available).toBe(false)
      expect(blue.filename).toContain("图 4")
      const color = await sharp(Buffer.from(blue.url!.split(",")[1], "base64"))
        .raw()
        .toBuffer()
      expect(color[2]).toBeGreaterThan(245)
      expect(source).toEqual(original)
    }
  )

  it.each(["slides.pptx", "sheet.xlsx", "page.pdf", "scan.pdf", "note.html"])(
    "returns ordered text and requests only selected pixels for %s",
    async (name) => {
      const image = await png("red")
      const input = name.endsWith(".pdf")
        ? visualPdf(2, name === "scan.pdf")
        : name.endsWith(".xlsx")
          ? visualXlsx(image)
          : name.endsWith(".html")
            ? Buffer.from(
                '<p>body</p><img src="data:image/png;base64,' + image.toString("base64") + '">'
              )
            : visualPptx(image, 2)
      const preview = open(name, input)
      const doc = await preview.read()
      const figures = doc.deferredFigures!
      expect(figures.length).toBeGreaterThan(0)
      expect(doc.content).not.toContain("D3_HIDDEN")
      expect(draftDocumentParts(doc, figures.length).unplaced).toEqual([])
      if (name.endsWith(".pdf")) expect(Buffer.from(doc.pdf!)).toEqual(input)
      else expect(doc.pdf).toBeUndefined()
      expect(launchImage).not.toHaveBeenCalled()
      const [last] = await preview.pixels({ kind: "full", ids: [figures.at(-1)!.id] })
      expect(last.url).toMatch(/^data:image\/webp;base64,/)
      expect(launchImage).toHaveBeenCalledTimes(1)
    }
  )

  it("keeps real worker search and workbook evidence private during a live draft preview", async () => {
    const image = await png("blue")
    const samples = [
      ["note.txt", Buffer.from("HEAD\n" + "x".repeat(1_100_000) + "\nTAIL"), "TAIL"],
      ["report.docx", mixedWordDrawings(image, image, "small"), "Row 4"],
      ["report.xlsx", visualXlsx(image), "147"]
    ] as const
    for (const [name, bytes, expected] of samples) {
      const capture = vi.fn<(excerpt: DraftExcerpt) => void>()
      const preview = open(name, bytes)
      const body = await preview.read(capture)
      expect(capture).toHaveBeenCalledOnce()
      const [excerpt] = capture.mock.calls[0]
      expect(excerpt.search?.text).toContain(expected)
      if (name.endsWith(".txt")) {
        expect(body.content).not.toContain(expected)
        expect(excerpt.tail?.text).toBe(expected)
      }
      if (name.endsWith(".xlsx")) expect(excerpt.workbook?.sheets[0].cells.B1).toBe(expected)
      expect(body).not.toHaveProperty("excerpt")
      expect(body).not.toHaveProperty("search")
      expect(body).not.toHaveProperty("workbook")
      expect(launchImage).not.toHaveBeenCalled()
    }
  })

  it("retains Word anchors past the model text limit and fails closed on corrupt XML", async () => {
    const zip = new AdmZip(visualDocx([await png("blue")]))
    const part = "word/document.xml"
    const large = "完整段落".repeat(30_000)
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace("Row 1", large)))
    const bytes = zip.toBuffer()
    const doc = await open("large.docx", bytes).read()
    expect(doc.content).toContain(large + "【图 1】")
    expect(doc.figureAnchors?.[0].start).toBe(large.length)
    bytes.writeUInt32LE(0, bytes.lastIndexOf(Buffer.from(part)) - 46 + 16)
    const damaged = await open("damaged.docx", bytes).read()
    expect(damaged).toEqual({
      content: "",
      truncated: false,
      unavailable: expect.stringContaining("预览失败")
    })
  })

  it.each(["single", "total", "target"])("charges XLSX only for opened media (%s)", async mode => {
    const zip = new AdmZip(visualXlsx(await png("blue")))
    if (mode === "target") zip.updateFile("xl/media/p.png", Buffer.alloc(33 * 1024 * 1024))
    else {
      const image = Buffer.alloc((mode === "single" ? 33 : 17) * 1024 * 1024)
      for (let i = 0; i < (mode === "total" ? 4 : 1); i++)
        zip.addFile("xl/media/unused" + i + ".png", image)
    }
    const preview = open("book.xlsx", zip.toBuffer())
    const doc = await preview.read()
    expect(doc.content).toMatch(/Code.*147/)
    expect(launchImage).not.toHaveBeenCalled()
    const [result] = await preview.pixels({ kind: "full", ids: [doc.deferredFigures![0].id] })
    expect(result.available).toBe(mode !== "target")
  })

  it("does not inflate oversized slides or renumber a picture after an external link", async () => {
    const zip = new AdmZip(visualPptx(await png("red"), 2))
    zip.addFile("ppt/media/unused.png", Buffer.from("unread"))
    const part = "ppt/slides/_rels/slide1.xml.rels"
    zip.updateFile(
      part,
      Buffer.from(
        zip
          .readAsText(part)
          .replace(
            'Target="../media/image1.png"',
            'TargetMode="External" Target="https://invalid.example/image"'
          )
      )
    )
    const bytes = zip.toBuffer()
    const header = bytes.lastIndexOf(Buffer.from("ppt/media/unused.png")) - 46
    bytes.writeUInt32LE(65 * 1024 * 1024, header + 24)
    const preview = open("slides.pptx", bytes)
    const { deferredFigures, content } = await preview.read()
    expect(content).toContain("【图 2】")
    const page = await preview.pixels({ kind: "thumbnail", ids: deferredFigures!.map((f) => f.id) })
    expect(page.map((f) => f.available)).toEqual([false, true])
  })

  it("never exposes binary originals, paths, excerpt data or cross-draft pixels", async () => {
    const binary = Buffer.from([0, 1, 2, 3])
    expect(() => open("../a", binary)).toThrow()
    expect(() => open("C:\\b", binary)).toThrow()
    expect(await open("a", binary).read()).toEqual({
      content: "",
      truncated: false,
      unavailable: expect.any(String)
    })
    expect((await open("a.doc", binary).read()).unavailable).toContain(".docx")
    const text = "授权正文".repeat(30_000)
    expect((await open("a", Buffer.from(text)).read()).content).toBe(text)
    const doc = visualDocx([await png("red")])
    const first = open("a.docx", doc)
    const other = open("a.docx", doc)
    const id = (await first.read()).deferredFigures![0].id
    await other.read()
    await expect(other.pixels({ kind: "full", ids: [id] })).rejects.toThrow()
    await expect(first.pixels({ kind: "thumbnail", ids: [id, id] })).rejects.toThrow()
    await expect(first.pixels({ kind: "manifest" } as never)).rejects.toThrow()
    expect(launchImage).not.toHaveBeenCalled()
  })

  it("cancels a queued preview before another document releases the shared slot", async () => {
    const parse = vi.spyOn(getFileAttachmentParserClient("preview"), "parse")
    const gate = Promise.withResolvers<void>()
    const pending = withPreviewRead(() => gate.promise)
    try {
      const preview = open("queued.txt", Buffer.from("secret"))
      const result = preview.read()
      preview.dispose()
      await expect(result).rejects.toThrow()
    } finally {
      gate.resolve()
      await pending
    }
    await withPreviewRead(async () => {})
    expect(parse).not.toHaveBeenCalled()
  })

  it("rejects revoked grants after decoding and cancels a parse on release", async () => {
    let revoked = false
    const preview = open("a.docx", visualDocx([await png("blue")]), () => {
      if (revoked) throw new Error("revoked")
    })
    const id = (await preview.read()).deferredFigures![0].id
    launchImage.mockImplementationOnce((options) => {
      revoked = true
      return imageWorker(options)
    })
    await expect(preview.pixels({ kind: "full", ids: [id] })).rejects.toThrow("revoked")
    const read = open("large.txt", Buffer.alloc(1024 * 1024, 65))
    const client = getFileAttachmentParserClient("preview")
    const parse = client.parse.bind(client)
    vi.spyOn(client, "parse").mockImplementationOnce((...args) => {
      const pending = parse(...args)
      read.dispose()
      expect(args[4]?.aborted).toBe(true)
      return pending
    })
    await expect(read.read()).rejects.toThrow()
    await expect(read.read()).rejects.toThrow()
    expect((await open("retry.txt", Buffer.from("retry")).read()).content).toBe("retry")
  })
})

it("uses the same XLSX ordinals for preview, selected-page delivery and old compact receipts", async () => {
  const blue = await png("blue")
  const bytes = mixedSheetDrawings(blue, "emf")
  const preview = open("sheet.xlsx", bytes)
  const snapshot = await preview.read()
  expect(snapshot.content).toContain("C2 附近 【图 1】")
  expect(snapshot.content).toContain("C5 附近 【图 2】")
  const figures = snapshot.deferredFigures!
  const page = await preview.pixels({ kind: "thumbnail", ids: figures.map(f => f.id) })
  expect(page.map(p => p.available)).toEqual([false, true])
  expect(launchImage).toHaveBeenCalledTimes(1)
  const read = (index: number) => parseFileBytes("sheet.xlsx", Uint8Array.from(bytes).buffer, 1,
    { count: 2, indices: [index], sources: [0, 1] }, false, undefined,
    { chatFile: true, deferredPreview: true, fairText: true, localExcerpt: true })
  expect((await read(0)).documentImages).toEqual([])
  const selected = (await read(1)).documentImages!
  expect(selected).toHaveLength(1)
  expect(selected[0]).toMatchObject({ index: 1, sourceIndex: 1 })
  expect(Buffer.from(selected[0].bytes)).toEqual(blue)
  const legacy = await parseFileBytes("sheet.xlsx", Uint8Array.from(bytes).buffer, undefined, true)
  expect(legacy.embeddedImageCount).toBe(1)
  expect(legacy.documentImages![0]).toMatchObject({ index: 0, sourceIndex: 0 })
  expect(Buffer.from(legacy.documentImages![0].bytes)).toEqual(blue)
})
