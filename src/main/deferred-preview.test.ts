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
import { resolve } from "node:path"
import { inputAttachmentHash } from "./bots/input-files"
import { prepareBotProjection } from "./bots/deferred-projection"
import type { AttachmentSelection } from "../shared/attachment-selection"
import type { FileAttachment } from "../shared/file-attachment"
import type { DraftExcerpt } from "../shared/file-jobs"
import { compileAttachmentMessageV2 } from "../shared/attachment-message-v2"
import { projection } from "./deferred-projection"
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

describe("Bot delivery from a verified private input", () => {
  function draft(filename: string, bytes: Buffer) {
    const id = "input-" + crypto.randomUUID()
    const file = { filename, size: bytes.length, mimeType: "application/octet-stream",
      filePath: resolve(".bot-deliveries", "b".repeat(64), filename) }
    const attachment: FileAttachment = {
      ...file, content: "", filePath: "", truncated: false, botDocumentVersion: 2, botInputId: id,
      fairText: true, botInlineReader: "owner", deferredDocument: true, selectionEntry: "bot-group"
    }
    readInput.mockImplementation(async () => Uint8Array.from(bytes).buffer)
    const input = { id, botId: "group", file, attachment, blockHash: inputAttachmentHash(attachment) }
    const automatic = { text: "auto", inline: true, entry: "bot-group", figures: [] } as const
    const run = (direct = false, selection: AttachmentSelection = { ...automatic, figures: [] },
      signal = new AbortController().signal) =>
      prepareBotProjection(input, selection, direct, signal, () => {})
    return { run, input }
  }

  it.each(["notes.docx", "notes.html"])("keeps text separated across omitted images in %s", async name => {
    const image = await png("red")
    const zip = new AdmZip(visualDocx([image]))
    const body = "word/document.xml"
    zip.updateFile(body, Buffer.from(zip.readAsText(body).replace("Row 1", "图 3")
      .replace("</w:drawing>", "</w:drawing><w:t>2 个样本</w:t>")))
    const bytes = name.endsWith(".docx") ? zip.toBuffer() : Buffer.from(
      '<meta charset="utf-8"><p>图 3<img src="data:image/png;base64,' +
      image.toString("base64") + '">2 个样本</p>')
    const capture = vi.fn<(excerpt: DraftExcerpt) => void>()
    const preview = await open(name, bytes).read(capture)
    expect(preview.content).toContain("图 3【图 1】2 个样本")
    const expected = "图 3\n2 个样本"
    const [excerpt] = capture.mock.calls[0]
    // HTML is line-based. Word retains both sides within one paragraph.
    expect(excerpt.head?.text).toBe(name.endsWith(".html") ? "图 3" : expected)
    expect(excerpt.tail?.text).toBe(name.endsWith(".html") ? "2 个样本" : expected)
    expect(excerpt.search?.text).toContain(expected)
    const { run, input } = draft(name, bytes)
    const source = { bytes, signal: new AbortController().signal, check: vi.fn() }
    const selection: AttachmentSelection = { entry: "ordinary", text: "auto", figures: [] }
    const card = { ...input.attachment!, attachmentId: "test", selection, selectionEntry: selection.entry }
    const auto = await projection(card, source)
    const range = await projection({ ...card, selection: { ...selection,
      text: { start: 0, end: preview.content.length } } }, source)
    for (const file of [auto.file, range.file, await run(true)]) {
      const compiled = compileAttachmentMessageV2([{ type: "attachment", attachmentId: "test" }],
        [{ ...file, attachmentId: "test" }])
      expect(compiled.message).toContain(expected)
      expect(compiled.chatImages).toHaveLength(0)
    }
  })

  it("delivers a directory, direct text or selected pixels without exposing neighbouring content", async () => {
    const word = mixedWordDrawings(await png("red"), await png("blue"), "small")
    const { run, input } = draft("mixed.docx", word)
    const minimal = await run()
    expect(minimal).toMatchObject({ onDemand: true, content: "", filePath: "", selection: { inline: true } })
    expect(launchParser).not.toHaveBeenCalled()
    const direct = await run(true)
    expect(direct.content).toContain("Row 1")
    expect(direct.selection?.inline).toBeUndefined()
    expect(launchImage).not.toHaveBeenCalled()
    const pick = (n: number) => run(false, { entry: "bot-group", text: "none", figures: [n] })
    // After the EMF, candidate 2 is an oversized image and 3 is the original fourth.
    await expect(pick(2)).rejects.toThrow()
    const selected = await pick(3)
    expect(selected).toMatchObject({
      content: "", embeddedImageSources: [2], documentFigureNumbers: [4], botDocumentVersion: 2,
      embeddedImageCount: 1, botInputId: input.id, selection: { figures: [3] }
    })
    expect(selected.previewImageBytes?.[0]).toBeGreaterThan(0)
    expect(selected.onDemand).toBeUndefined()
    expect(selected.deferredDocument).toBeUndefined()
    expect(input.attachment.deferredDocument).toBe(true)
    expect(input.blockHash).toBe(inputAttachmentHash(input.attachment))
  }, 20000)

  it.each(["csv", "tsv"])("uses local table tools for small %s only when available", async ext => {
    const body = "A,B\n1,2".replaceAll(",", ext === "csv" ? "," : "\t")
    const { run } = draft("small." + ext, Buffer.from(body))
    expect(await run()).toMatchObject({ onDemand: true, content: "" })
    expect((await run(true)).content).toBe(body)
    expect(launchParser).not.toHaveBeenCalled()
  })

  it("keeps small complete text direct and checks receipt, selection, and cancellation before reading", async () => {
    const { run, input } = draft("small.txt", Buffer.from("hello"))
    expect((await run()).content).toBe("hello")
    expect((await run()).selection?.inline).toBeUndefined()
    expect(launchParser).not.toHaveBeenCalled()
    readInput.mockClear()
    await expect(run(false, { entry: "bot-private", text: "auto", figures: [] })).rejects.toThrow()
    await expect(run(false, undefined, AbortSignal.abort())).rejects.toThrow()
    input.blockHash = "wrong"
    await expect(run()).rejects.toThrow()
    expect(readInput).not.toHaveBeenCalled()
  })

  it("refuses oversized direct text and keeps an explicit info choice empty", async () => {
    const { run } = draft("huge.txt", Buffer.from("a".repeat(1200000)))
    expect((await run()).onDemand).toBe(true)
    await expect(run(true)).rejects.toThrow()
    expect(await run(false, { entry: "bot-group", text: "none", figures: [] }))
      .toMatchObject({ content: "", fileInfoOnly: true })
  })
})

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
