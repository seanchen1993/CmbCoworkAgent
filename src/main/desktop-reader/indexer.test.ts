import { createHash, randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { buildSync } from "esbuild"
import sharp from "sharp"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as XLSX from "xlsx"
import {
  visualDocx,
  visualPdf,
  visualPptx
} from "../../../tests/support/document-attachment-fixtures.mjs"
import { ProjectionBudget } from "../attachment-reader/index-source"
import { AttachmentReadRound, READ_TEXT } from "../attachment-reader/round"
import { projectionDigest, type IndexResponse } from "./index-projection"
import { createInlineDocuments } from "./inline"
import { indexDesktopDocuments } from "./indexer"

const launch = vi.hoisted(() => vi.fn<(options: WorkerOptions) => Worker>())
vi.mock("./index-worker?nodeWorker", () => ({ default: launch }))

// No test files or databases. Run the real worker in a separate V8 isolate.
const code = buildSync({
  entryPoints: [fileURLToPath(new URL("./index-worker.ts", import.meta.url))],
  platform: "node",
  bundle: true,
  format: "cjs",
  packages: "external",
  write: false,
  define: { "import.meta.url": JSON.stringify(import.meta.url) }
}).outputFiles[0].text

const signal = new AbortController().signal
const txt = (text: string) => ({ name: "a.txt", bytes: Buffer.from(text) })
const png = (background: string) =>
  sharp({ create: { width: 8, height: 8, channels: 3, background } })
    .withMetadata()
    .png()
    .toBuffer()

beforeEach(() => {
  launch.mockReset().mockImplementation((options) => new Worker(code, { ...options, eval: true }))
})

describe("desktop attachment index", () => {
  it("indexes the original record stream past 2 Mi characters, including a split Unicode hit", async () => {
    const prefix = "a".repeat(440 * 5000 + 439)
    const line = prefix + "边🚀界"
    const source = txt(line + "\n末尾")
    const sha256 = createHash("sha256").update(source.bytes).digest("hex")
    const stop = new AbortController()
    const { documents, missing } = await indexDesktopDocuments([source, txt(line)], stop.signal)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(source.bytes.length).toBeGreaterThan(2 * 1024 * 1024)
    expect(documents[0]).toMatchObject({ sha256, completeTail: true })
    expect(documents[1].completeTail).toBe(false)
    expect(missing.join(" ")).toContain("末段跨越")
    const pieces = documents[0].passages
    expect((await Promise.all(pieces.map((piece) => piece.read()))).join("")).toBe(line + "末尾")
    expect(pieces.at(-1)?.location).toBe("第 2 行")
    const round = new AttachmentReadRound(documents, {
      assertCurrent: () => stop.signal.throwIfAborted(),
      signal: stop.signal,
      text: true,
      image: false,
      visionToolResults: false,
      remainingTokens: 16384
    })
    const [{ ref }] = round.directory()
    const search = (query: string) =>
      round.invoke(randomUUID(), READ_TEXT, { ref, op: "search", query })
    expect((await search("边🚀界")).positions).toEqual([5001, 5002])
    expect((await search("界末")).positions).toEqual([])
    expect((await search("末尾")).positions).toEqual([5003])
    expect((await round.invoke("tail", READ_TEXT, { ref, op: "tail" })).content).toContain("末尾")
    stop.abort()
    expect(documents[0].assertCurrent).toThrow()
  })

  it("preserves page, slide, paragraph, row and normalized figure order, including risks", async () => {
    const [red, blue] = await Promise.all([png("red"), png("blue")])
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([["first"], ["second"]])
    XLSX.utils.book_append_sheet(book, sheet, "Visible")
    const workbook = () => ({
      name: "sheet.xlsx",
      bytes: XLSX.write(book, { type: "buffer", bookType: "xlsx" })
    })
    const sources = [
      { name: "a.pdf", bytes: visualPdf(2) },
      { name: "a.pptx", bytes: visualPptx(red, 2) },
      { name: "a.docx", bytes: visualDocx([blue, red]) },
      { name: "a.png", bytes: blue },
      workbook()
    ]
    const { documents, missing, commitment } = await indexDesktopDocuments(sources, signal)
    expect(missing.join(" ")).toMatch(/附件 1：.*文字层.*附件 2：.*未裁剪/)
    const rows = await Promise.all(
      documents.map((doc) =>
        Promise.all(doc.passages.map(async (p) => [p.location, await p.read()]))
      )
    )
    expect(rows).toEqual([
      [
        ["第 1 页文字层，第 1 行", "D3_PAGE_1"],
        ["第 2 页文字层，第 1 行", "D3_PAGE_2"]
      ],
      [
        ["第 1 张幻灯片，第 1 行", "D3_SLIDE_1"],
        ["第 2 张幻灯片，第 1 行", "D3_SLIDE_2"]
      ],
      [
        ["第 1 段", "Row 1"],
        ["第 2 段", "Row 2"]
      ],
      [],
      [
        ["Visible A1:A1", "first"],
        ["Visible A2:A2", "second"]
      ]
    ])
    const expected = [[undefined, undefined], [red, red], [blue, red], [blue], []]
    for (const [i, doc] of documents.entries()) {
      expect(doc.figures.length).toBe(expected[i].length)
      for (const [j, figure] of doc.figures.entries()) {
        const bytes = await figure.readWebp()
        expect(figure.number).toBe(j + 1)
        expect(bytes.length).toBe(figure.size)
        const info = await sharp(bytes).metadata()
        expect(info.format).toBe("webp")
        expect(info.exif).toBeUndefined()
        const original = expected[i][j]
        if (original)
          expect(Buffer.from(bytes)).toEqual(await sharp(original).webp({ quality: 92 }).toBuffer())
        else expect(info.width).toBe(1280)
      }
    }
    const restored = await indexDesktopDocuments(sources, signal)
    expect(restored.commitment).toBe(commitment)
    expect(restored.documents[0].revision).not.toBe(documents[0].revision)
    sheet["!rows"] = [{ hidden: true }]
    await expect(indexDesktopDocuments([workbook()], signal)).rejects.toThrow("无法核实")
  }, 15000)

  it("commits to ordered documents, original hash, gaps, tail, text, location, figure id and pixels", async () => {
    const a = txt("A")
    const b = txt("B")
    const ab = await indexDesktopDocuments([a, b], signal)
    expect((await indexDesktopDocuments([b, a], signal)).commitment).not.toBe(ab.commitment)
    const row = { number: 1, text: "A", location: "第 1 行" }
    const figure = { number: 1, webp: Uint8Array.of(0) }
    const data = {
      name: a.name,
      sha256: ab.documents[0].sha256,
      completeTail: true,
      missing: [] as string[],
      passages: [row],
      figures: [figure]
    }
    for (const change of [
      { name: "b.txt" },
      { sha256: ab.documents[1].sha256 },
      { missing: ["gap"] },
      { completeTail: false },
      { passages: [{ ...row, location: "第 2 行" }] },
      { passages: [{ ...row, text: "B" }] },
      { figures: [{ ...figure, number: 2 }] },
      { figures: [{ ...figure, webp: Uint8Array.of(1) }] }
    ])
      expect(projectionDigest({ ...data, ...change })).not.toBe(projectionDigest(data))
  })

  it("counts UTF-8 positions, text, overhead and normalized images independently", () => {
    const budget = new ProjectionBudget()
    const count = Math.floor((128 * 1024 * 1024) / (440 * 3 + 3 + 256))
    for (let i = 0; i < count; i++) budget.passage("字".repeat(440), "行")
    expect(() => budget.passage("字".repeat(440), "行")).toThrow("上限")
    for (let i = 0; i < 12; i++) budget.figure(2 * 1024 * 1024)
    expect(() => budget.figure(1)).toThrow("上限")
  })

  it("rejects the next source at 100,001 cumulative pieces before returning any part of it", async () => {
    const responses: IndexResponse[] = []
    launch.mockImplementationOnce((options) => {
      const worker = new Worker(code, { ...options, eval: true })
      worker.on("message", (response) => responses.push(response))
      return worker
    })
    await expect(
      indexDesktopDocuments([txt("x\n".repeat(100000)), txt("do not send")], signal)
    ).rejects.toThrow("上限")
    expect(responses).toHaveLength(2)
    expect("projection" in responses[0] && Object.keys(responses[0].projection).sort()).toEqual([
      "completeTail",
      "figures",
      "missing",
      "name",
      "passages",
      "sha256"
    ])
    expect(responses[1]).toEqual({ error: "limit" })
  }, 15000)

  it("rejects invalid and oversized groups before launch, and rejects incomplete or opaque files", async () => {
    const full = { name: "a.txt", bytes: new Uint8Array(50 * 1024 * 1024) }
    for (const group of [
      [],
      Array(9).fill(txt("a")),
      [full, full, txt("a")],
      [{ ...full, name: "a.png" }],
      [{ ...txt("a"), name: "../a.txt" }]
    ]) {
      await expect(indexDesktopDocuments(group, signal)).rejects.toThrow()
    }
    await expect(indexDesktopDocuments([txt("a")], AbortSignal.abort())).rejects.toThrow()
    expect(launch).not.toHaveBeenCalled()
    for (const file of [
      { name: "bad.csv", bytes: Buffer.from('x,"open') },
      { name: "info.zip", bytes: Buffer.from([80, 75, 3, 4, 0, 0]) }
    ])
      await expect(indexDesktopDocuments([file], signal)).rejects.toThrow("无法核实")
  })

  it("cancels a busy worker, rejects crashes without echoing errors and can restart", async () => {
    const controller = new AbortController()
    launch.mockImplementationOnce((options) => {
      const worker = new Worker("while (true) {}", { ...options, eval: true })
      worker.on("online", () => controller.abort())
      return worker
    })
    const source = txt("test")
    await expect(indexDesktopDocuments([source], controller.signal)).rejects.toThrow()
    expect(launch.mock.results[0].value.threadId).toBe(-1)
    launch.mockImplementationOnce(
      (options) => new Worker("throw new Error('secret')", { ...options, eval: true })
    )
    await expect(indexDesktopDocuments([source], signal)).rejects.toThrow("附件索引任务异常结束")
    const result = await indexDesktopDocuments([source], signal)
    expect(await result.documents[0].passages[0].read()).toBe("test")
  })
})

describe("in-chat reading", () => {
  it("clips oversized ranges separately for same-name short attachments", async () => {
    const docs = createInlineDocuments({
      source: "desktop",
      modelId: "local",
      routeFingerprint: "route",
      threadId: "t",
      vision: false,
      files: [1, 2].map((position) => ({
        name: "交接单.txt",
        position,
        imageCount: 0,
        load: async () => Buffer.from(`编号 ${position}\n备注 ${position}`)
      })),
      assertCurrent: () => {}
    })
    for (const [position, end] of [
      [1, 20],
      [2, 5]
    ]) {
      const { text } = await docs.read({ position, op: "range", range: [1, end] }, signal)
      const result = JSON.parse(text)
      expect(result).toMatchObject({
        position,
        records: [
          { number: 1, text: `编号 ${position}` },
          { number: 2, text: `备注 ${position}` }
        ],
        through: 2,
        clipped: true
      })
      expect(result.cursor).toBeUndefined()
    }
  }, 15000)

  it("binds one-use cursors to a turn and document even when the heavy index is evicted", async () => {
    const text = Array.from({ length: 320 }, (_, i) => "Line " + i + " " + "x".repeat(90)).join(
      "\n"
    )
    const setup = () =>
      createInlineDocuments({
        source: "desktop",
        modelId: "local",
        routeFingerprint: "route",
        threadId: "t",
        vision: false,
        files: [1, 2].map((position) => ({
          name: "same.txt",
          position,
          imageCount: 0,
          load: async () => Buffer.from(text)
        })),
        assertCurrent: () => {}
      })
    const a = setup(),
      b = setup()
    const args = { position: 1, op: "directory" as const }
    const page = JSON.parse((await a.read(args, signal)).text)
    expect(page.cursor).toBeTruthy()
    const next = { ...args, cursor: page.cursor }
    await expect(a.read({ ...next, position: 2 }, signal)).rejects.toThrow()
    await expect(b.read(next, signal)).rejects.toThrow()
    const resumed = JSON.parse((await a.read(next, signal)).text)
    expect(resumed.records[0].number).toBe(page.through + 1)
    await expect(a.read(next, signal)).rejects.toThrow()
  }, 15000)
  it("does not index unrequested files, serializes concurrent reads and rechecks access", async () => {
    const unused = vi.fn(async () => Buffer.from("private"))
    let active = true
    const docs = createInlineDocuments({
      source: "desktop",
      modelId: "local",
      routeFingerprint: "route",
      threadId: "t",
      vision: false,
      files: [
        { name: "a.txt", position: 1, imageCount: 0, load: unused },
        {
          name: "a.txt",
          position: 2,
          imageCount: 0,
          load: async () => Buffer.from("selected tail")
        }
      ],
      assertCurrent: () => {
        if (!active) throw new Error("expired")
      }
    })
    expect(launch).not.toHaveBeenCalled()
    await expect(docs.read({ position: 2, op: "image", figureId: 1 }, signal)).rejects.toThrow()
    const [tail, search] = await Promise.all([
      docs.read({ position: 2, op: "tail" }, signal),
      docs.read({ position: 2, op: "search", query: "selected" }, signal)
    ])
    expect(tail.text).toContain("selected tail")
    expect(search.text).toContain("selected")
    expect(unused).not.toHaveBeenCalled()
    expect(launch).toHaveBeenCalledTimes(1)
    active = false
    await expect(docs.read({ position: 2, op: "directory" }, signal)).rejects.toThrow("expired")
  })
  it("cancels before worker creation and never releases original bytes after revocation", async () => {
    const controller = new AbortController()
    const docs = createInlineDocuments({
      source: "bot",
      modelId: "local",
      routeFingerprint: "route",
      threadId: "t",
      vision: true,
      files: [
        {
          name: "a.txt",
          position: 1,
          imageCount: 0,
          load: async () => {
            controller.abort()
            return Buffer.from("secret")
          }
        }
      ],
      assertCurrent: () => {}
    })
    await expect(docs.read({ position: 1, op: "tail" }, controller.signal)).rejects.toThrow()
    expect(launch).not.toHaveBeenCalled()
  })
})
