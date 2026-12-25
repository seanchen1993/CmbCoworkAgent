import { createHash, randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { buildSync } from "esbuild"
import sharp from "sharp"
import AdmZip from "adm-zip"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as XLSX from "xlsx"
import {
  croppedWord,
  mixedSheetDrawings,
  mixedWorkbook,
  mixedWordDrawings,
  visualDocx,
  visualPdf,
  visualPptx,
  visualXlsx
} from "../../../tests/support/document-attachment-fixtures.mjs"
import { wordEmfBudget } from "../word-emf-text"
import { parseFileBytes } from "../file-parser"
import { ProjectionBudget } from "../attachment-reader/index-source"
import { AttachmentReadRound, READ_TEXT } from "../attachment-reader/round"
import { projectionDigest, type IndexResponse } from "./index-projection"
import { localDocumentSearch } from "../local-document-search"
import { createInlineDocuments } from "./inline"
import { reviewInContext } from "../agent/document-chapters"
import { activeReview, requiresOriginal, reviewFiles, reviewTarget, reviewPageUnits } from "./review-pages"
import { indexDesktopDocuments, type DeferredIndex } from "./indexer"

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

  it.each((["desktop", "bot"] as const).flatMap(source =>
    (["small", "single", "total"] as const).map(mode => ({ source, mode }))
  ))("reads original Word ordinals across gaps for $source ($mode)", async ({ source, mode }) => {
    const red = await png("red"), blue = await png("blue")
    const bytes = mixedWordDrawings(red, blue, mode)
    const docs = createInlineDocuments({
      source, modelId: "local", routeFingerprint: "route", threadId: "t", vision: true,
      files: [{ name: "mixed.docx", position: 1, imageCount: 2,
        wordDrawingOrder: [null, "EMF", "尺寸超限", null], load: async () => bytes }],
      assertCurrent: vi.fn()
    })
    const read = (figureId: number) => docs.read({ position: 1, op: "image", figureId }, signal)
    const missing = await read(2)
    expect(missing.image).toBeUndefined()
    expect(missing.text).toContain("EMF")
    expect((await read(3)).text).toContain("尺寸超限")
    const last = await read(4)
    expect(JSON.parse(last.text).figureId).toBe(4)
    const pixel = await sharp(Buffer.from(last.image!.split(",")[1], "base64")).raw().toBuffer()
    expect(pixel[2]).toBeGreaterThan(pixel[0])
    await expect(read(5)).rejects.toThrow()
    const swapped = createInlineDocuments({
      source, modelId: "local", routeFingerprint: "route", threadId: "t", vision: true,
      files: [{ name: "mixed.docx", position: 1, imageCount: 2,
        wordDrawingOrder: [null, null, "尺寸超限", "EMF"], load: async () => bytes }],
      assertCurrent: vi.fn()
    })
    await expect(swapped.read({ position: 1, op: "image", figureId: 2 }, signal)).rejects.toThrow()
  })

  it.each([0, 6])("reads past a large vector and a valid giant PNG (compression %i)", async compressionLevel => {
    const zip = new AdmZip(mixedWordDrawings(await png("red"), await png("blue"), "small"))
    zip.updateFile("word/media/p1.emf", Buffer.alloc(33 * 1024 * 1024, 1))
    zip.updateFile("word/media/p2.png", await sharp({
      create: { width: 4001, height: 4001, channels: 3, background: "green" }
    }).png({ compressionLevel }).toBuffer())
    const bytes = zip.toBuffer()
    const doc = createInlineDocuments({
      source: "desktop", modelId: "local", routeFingerprint: "route", threadId: "t", vision: true,
      files: [{ name: "valid.docx", position: 1, imageCount: 2,
        wordDrawingOrder: [null, "EMF", compressionLevel ? "尺寸超限" : "文件过大", null], load: async () => bytes }],
      assertCurrent: vi.fn()
    })
    const last = await doc.read({ position: 1, op: "image", figureId: 4 }, signal)
    const pixel = await sharp(Buffer.from(last.image!.split(",")[1], "base64")).raw().toBuffer()
    expect(pixel[2]).toBeGreaterThan(pixel[0])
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
    const filtered = await indexDesktopDocuments([workbook()], signal)
    expect(await Promise.all(filtered.documents[0].passages.map(item => item.read()))).toEqual(["second"])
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
    const page = JSON.parse((await a.read(args, signal, 4096)).text)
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

it.each([
  ["请逐段核对全文", true],
  ["请通读后列出错别字", true],
  ["请逐段核对全文，按顺序列出所有编号，不要解释。", true],
  ["请通读后总结禁止外发", false],
  ["请通读后总结并跳过第二章", false],
  ["请核对附件全文，总结时严禁外传", false],
  ["请通读后总结但别发给模型", false],
  ["请核对附件全文，列出结果前拒绝外传", false],
  ["Please review the entire report", true],
  ["不用通读，请告诉我末尾编号", false],
  ["不要逐行检查，找出包含退款的条款", false],
  ["全文搜索两个关键字", false],
  ["通读下面粘贴的文字", false],
  ["“通读”是什么意思？", false],
  ["请不要发送附件原文，我只想知道什么叫通读", false],
  ["逐段核对附件全文，按以下格式答复", true],
  ["请核对附件 1 全文", true],
  ["请逐段核对全文，但仅在本地处理", false],
  ["请核对附件全文，别把正文发给模型", false],
  ["请核对附件全文，无需发送正文", false],
  ["请核对附件全文，仅阅读前两页", false],
  ["请通读附件全文，按要求避免发送原文", false],
  ["请通读刚才附件，注意仅在本地操作", false],
  ["只通读附件 1 的第 2 章", false],
  ["请通读附件1的摘要", false],
  ["请核对附件1全文，但不要发正文给模型", false],
  ["请核对附件1全文，仅限前两页", false],
  ["请逐条分析这个错误的原因", false],
  ["通读附件1", true],
  ["请核对刚才所传附件全文", true],
  ["请逐段核对所有附件", true],
  ["这份文档的结尾是什么？", false]
] as const)("recognizes explicit full review requests in authored questions only (%s)", (text, expected) => {
  expect(Boolean(reviewTarget(text))).toBe(expected)
})

it("recognizes a whole-format command only for the single matching current file", () => {
  for (const [name, format] of [["a.pdf", "PDF"], ["b.docx", "Word"], ["c.pptx", "PPT"], ["d.xlsx", "Excel"]]) {
    const file = { name, unscanned: true }
    const request = "请完整阅读这份 " + format
    expect(activeReview(request, true, [file])).toEqual({ kind: "document" })
    expect(activeReview("请通读刚才上传的 " + format, true, [file])).toEqual({ kind: "document" })
    for (const prefix of [
      "请通读上次上传的 ", "请通读之前的", "请通读上一轮的 ", "请完整阅读先前的这份 ",
      "请通读上次 上传的 ", "请通读上次的这份 "
    ]) {
      expect(() => activeReview(prefix + format, true, [file])).toThrow("不能用当前编号")
    }
    expect(activeReview(request, false, [file])).toBeUndefined()
    expect(activeReview(request, true, [file, file])).toBeUndefined()
    expect(activeReview(request + "，只看开头", true, [file])).toBeUndefined()
    expect(activeReview("不要" + request, true, [file])).toBeUndefined()
  }
  expect(activeReview("通读 PDF", true, [{ name: "b.docx", unscanned: true }])).toBeUndefined()
})

it("preserves workspace requests and recognizes explicit missing-attachment follow-ups", () => {
  for (const text of ["请通读 README.md", "Review all files", "请检查所有文件", "Please review the entire report"]) {
    expect(activeReview(text, false)).toBeUndefined()
    expect(activeReview(text, false, [{ name: "a.txt" }])).toBeUndefined()
  }
  expect(activeReview("请核对附件 1 全文", false)).toEqual({ kind: "number", position: 1 })
  expect(activeReview("请核对刚才附件全文", false)).toEqual({ kind: "document" })
  expect(activeReview("请逐段核对全文", false, [{ name: "old.txt" }])).toBeUndefined()
  expect(activeReview("请逐段核对全文", true)).toEqual({ kind: "current" })
})

it.each(["请核对文件 1 全文", "Review the entire report 2", "Check the whole file #1"])(
  "does not bind numbered workspace requests to earlier attachments (%s)", question => {
    expect(activeReview(question, false)).toBeUndefined()
    expect(activeReview(question, false, [{ name: "unrelated.txt" }])).toBeUndefined()
    expect(activeReview(question, true)).toMatchObject({ kind: "number" })
  }
)

it("never resolves previous ordinals against a newly uploaded batch", () => {
  const files = [{ name: "new.txt", position: 1 }]
  for (const question of ["请核对上一轮附件 1 全文", "请通读上次上传的附件",
    "请逐段核对之前的文档", "核对先前发送的附件全文", "请核对上次所有附件全文"]) {
    expect(() => activeReview(question, true, files)).toThrow("不能用当前编号")
    expect(activeReview(question, false, files)).toBeDefined()
  }
})

it("distinguishes an unrelated workspace, a lost batch and a mixed prior question", () => {
  const question = "之前文件最后一行写了什么"
  expect(activeReview(question, false, undefined, () => false)).toBeUndefined()
  expect(activeReview("请通读之前的文件", false, undefined, () => false)).toBeUndefined()
  expect(() => activeReview(question, false, undefined, () => true)).toThrow("无法继续读取原件")
  expect(() => activeReview("请总结附件", false, undefined, () => false)).toThrow("无法继续读取原件")
  const files = [{ name: "new", position: 1 }]
  expect(() => activeReview("上次附件末尾是什么", true, files)).toThrow("不能用当前编号")
  expect(() => activeReview("附件 2 最后一页的编号", false, files)).toThrow("无法继续读取原件")
  expect(activeReview("刚才文件末尾是什么", true, files)).toBeUndefined()
  expect(activeReview("附件内容为什么显示不全？", false, undefined, () => true)).toBeUndefined()
})

it.each(["附件最后一段与前面数据一致吗？", "附件最后一段与之前的章节是否矛盾？",
  "附件里的数据与上次计算结果相比如何？", "请问这份附件最后的编号是什么？"])(
  "allows comparisons within the current upload (%s)", question => {
    const files = [{ name: "current.txt", position: 1 }]
    expect(activeReview(question, true, files)).toBeUndefined()
  }
)
it.each(["请问附件末尾的编号是什么？", "请问上一批附件中的数据是多少", "能否帮我总结附件内容",
  "我想问一下附件最后一行的原文"])("handles polite follow-ups when the source is gone (%s)", question => {
  expect(() => activeReview(question, false, undefined, () => true)).toThrow("无法继续读取原件")
})
it("only traverses a clear review scope, never defaulting to unrelated files", () => {
  const files = [{ position: 1, name: "a.txt" }, { position: 2, name: "b.txt" }]
  const choose = (text: string, incomplete = false) => {
    const target = reviewTarget(text)
    return target && reviewFiles(files, target, incomplete)
  }
  expect(choose("请核对附件 1 全文")).toEqual([files[0]])
  expect(choose("通读 b.txt")).toEqual([files[1]])
  expect(() => choose("通读 b.txt", true)).toThrow("指定")
  expect(choose("逐段核对所有附件")).toEqual(files)
  expect(choose("请核对附件1全文", true)).toEqual([files[0]])
  expect(() => choose("核对所有附件全文", true)).toThrow("请重新添加")
  for (const text of ["Review the entire codebase", "请逐段分析这首诗", "请只核对附件1全文，附件2不要读",
    "请逐段核对所有附件全文，排除附件2", "请通读第一份，不要读附件2",
    "核对附件1、2全文", "请通读除附件1以外的所有文件", "通读附件 c.txt",
    "只核对第二份附件全文，跳过附件1", "通读 b.txt 和 c.txt",
    "核对附件1之外的全文", "核对全文，绕开附件2"])
    expect(choose(text)).toBeUndefined()
  for (const text of ["核对附件9全文", "核对全文", "请通读 beta.txt"])
    expect(() => choose(text)).toThrow("指定")
  for (const text of ["Review the entire document 2", "Check the full report 2", "核对附件 2 全文"]) {
    const target = reviewTarget(text)!
    expect(reviewFiles(files, target)).toEqual([files[1]])
    expect(() => reviewFiles(files.slice(0, 1), target)).toThrow("指定")
  }
  expect(reviewTarget("请核对刚才所传附件全文")).toEqual({ kind: "document" })
})

function documentFixture(name: string, data: Buffer, load = async () => data) {
  return createInlineDocuments({
    threadId: "document", modelId: "local", routeFingerprint: "route", source: "desktop",
    vision: false, assertCurrent: () => {},
    files: [{ position: 1, name, imageCount: 0, load }]
  })
}
const endRequest = { position: 1, op: "tail" } as const

it("reaches an unbroken 200k-character tail and reassembles every split without separators", async () => {
  const content = "甲".repeat(439) + "A123🚀" + "文".repeat(200000) + "终稿946"
  const docs = documentFixture("long.txt", Buffer.from(content))
  const first = new AbortController()
  const result = await docs.read(endRequest, first.signal)
  expect(JSON.parse(result.text)).toMatchObject({ lastPassage: 456, tailFragment: true })
  expect(result.text).toContain("终稿946")
  first.abort()
  expect((await docs.read(endRequest, signal)).text).toBe(result.text)
  expect(launch).toHaveBeenCalledTimes(1)
  const pages = await docs.review!(signal)
  expect(pages.length).toBeGreaterThan(10)
  expect(pages.map(p => p.text).join("")).toBe(content)
  expect(pages.at(-1)?.last).toBe(456)
  const hit = JSON.parse((await docs.read({ position: 1, op: "search", query: "A123" }, signal)).text).records[0]
  expect(hit).toMatchObject({ from: 1, number: 2 })
  expect(hit.text).toContain("A123")
})

it("allows replay within the current context even after the old cumulative limit", async () => {
  const docs = documentFixture("log.txt", Buffer.from("a".repeat(440 * 7)))
  const request = { position: 1, op: "range" as const, range: [1, 7] as [number, number] }
  for (let i = 0; i < 4; i++) await docs.read(request, signal)
  expect(JSON.parse((await docs.read(request, signal)).text).records).toHaveLength(7)
  await expect(docs.read(request, signal, 300)).rejects.toThrow("当前上下文")
  expect(launch).toHaveBeenCalledTimes(1)
})

it("loads only the explicitly selected review source", async () => {
  const unused = vi.fn(async () => Buffer.from("other"))
  const docs = createInlineDocuments({
    threadId: "test", modelId: "local", routeFingerprint: "route", source: "bot",
    vision: false, assertCurrent: () => {},
    files: [
      { position: 1, name: "a.txt", imageCount: 0, load: unused },
      { position: 2, name: "b.txt", imageCount: 0, load: async () => Buffer.from("right") }
    ]
  })
  expect((await docs.review!(signal, [2]))[0].text).toBe("right")
  expect(unused).not.toHaveBeenCalled()
})

it("cancels a queued read before the preceding index job finishes", async () => {
  const gate = Promise.withResolvers<Buffer>()
  const load = vi.fn(async () => Buffer.from("unrequested"))
  const first = documentFixture("a.txt", Buffer.alloc(0), () => gate.promise).read(endRequest, signal)
  const ctrl = new AbortController()
  const next = documentFixture("b.txt", Buffer.alloc(0), load).read(endRequest, ctrl.signal)
  ctrl.abort()
  try {
    await expect(next).rejects.toMatchObject({ name: "AbortError" })
    expect(load).not.toHaveBeenCalled()
  } finally {
    gate.resolve(Buffer.from("done"))
    await first
  }
})

it("indexes sparse visible rows beyond the CSV preview and continues to later sheets", async () => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, { A1: { t: "s", v: "FIRST" },
    J20000: { t: "s", v: "ENDCAP" }, "!ref": "A1:J20000" }, "First")
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["SECOND"]]), "Next")
  const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" })
  const docs = documentFixture("visible.xlsx", bytes)
  const result = await docs.read({ position: 1, op: "search", query: "ENDCAP" }, signal)
  expect(result.text).toContain("A20000:J20000")
  expect((await docs.read(endRequest, signal)).text).toContain("SECOND")
  expect((await docs.review!(signal))[0].text).toMatch(/FIRST[\s\S]*ENDCAP[\s\S]*SECOND/)
})

it("reads slide 33 without exposing its pixels to a text-only model", async () => {
  const bytes = visualPptx(await png("red"), 33)
  const docs = createInlineDocuments({
    threadId: "slides", modelId: "local", routeFingerprint: "route", source: "desktop",
    vision: false, assertCurrent: () => {},
    files: [{ position: 1, name: "slides.pptx", imageCount: 33, load: async () => bytes }]
  })
  const result = await docs.read(endRequest, signal)
  expect(result.text).toContain("D3_SLIDE_33")
  await expect(docs.read({ ...endRequest, op: "image", figureId: 33 }, signal)).rejects.toThrow()
})

it("keeps admissible HTML image sources even without text", async () => {
  const source = (await png("red")).toString("base64")
  const { documents } = await indexDesktopDocuments([{
    name: "image.html", bytes: Buffer.from('<img src="data:image/png;base64,' + source + '">')
  }], signal)
  expect(documents[0].figures).toHaveLength(1)
  expect(documents[0].passages).toHaveLength(0)
  expect(documents[0].textComplete).toBe(false)
})

it("keeps separate tokens on both sides of verified and missing inline HTML images", async () => {
  const embedded = "data:image/png;base64," + (await png("blue")).toString("base64")
  for (const src of ["missing.jpg", embedded]) {
    const docs = documentFixture("boundary.html", Buffer.from('<p>100<img src="' + src + '">200</p>'))
    const indexed = await indexDesktopDocuments([{
      name: "boundary.html", bytes: Buffer.from('<p>100<img src="' + src + '">200</p>')
    }], signal)
    const text = (await Promise.all(indexed.documents[0].passages.map(p => p.read()))).join("\n")
    expect(text).toMatch(/100\s+200/)
    if (src === "missing.jpg")
      expect(JSON.parse((await docs.read({ position: 1, op: "search", query: "100200" }, signal)).text).records).toEqual([])
  }
})

it("excludes generated trailing HTML image warnings but retains authored lookalikes", async () => {
  const marker = "【图片未读取：图片引用外部文件或网址】"
  const docs = documentFixture("end.html", Buffer.from(
    "<p>" + marker + '</p><p>END</p><img src="missing.jpg">'))
  const tail = JSON.parse((await docs.read(endRequest, signal)).text)
  expect(tail.records.at(-1).text).toBe("END")
  expect((await docs.review!(signal))[0].text).toBe(marker + "\nEND")
})

it("preserves verified HTML text when an external image cannot be extracted", async () => {
  const docs = documentFixture("article.html", Buffer.from(
    '<p>' + "x".repeat(210000) + '</p><img src="not-attached.jpg"><p>ENDCAP</p>'))
  expect((await docs.read(endRequest, signal)).text).toContain("ENDCAP")
  await expect(docs.read({ position: 1, op: "image", figureId: 1 }, signal)).rejects.toThrow()
})

it.runIf(process.env.CMB_READER_STRESS === "1")("profiles cold and warm long document reads and interleaved recipients", async () => {
  const base = process.memoryUsage().rss
  let peak = base
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 10)
  try {
    for (const length of [200000, 800000, 2400000]) {
      const bytes = Buffer.from("中".repeat(length) + "SENTINEL")
      const a = documentFixture("same.txt", bytes)
      const b = documentFixture("same.txt", bytes)
      const sample = async (run: () => Promise<unknown>) => {
        const start = performance.now()
        await run()
        return Math.round(performance.now() - start)
      }
      const tail = async (docs: ReturnType<typeof documentFixture>) =>
        expect((await docs.read(endRequest, signal)).text).toContain("SENTINEL")
      const cold = await sample(() => tail(a))
      const warm = await sample(() => tail(a))
      const search = await sample(async () => expect((await a.read({
        position: 1, op: "search", query: "SENTINEL"
      }, signal)).text).toContain("SENTINEL"))
      const review = await sample(async () => {
        expect((await a.review!(signal)).at(-1)?.text).toContain("SENTINEL")
      })
      const count = launch.mock.calls.length
      const group = await sample(() => Promise.all([tail(b), tail(a), tail(b), tail(a)]))
      expect(launch.mock.calls.length - count).toBe(1)
      console.log("READER_BENCH", JSON.stringify({ length, cold, warm, search, review, group,
        indexes: launch.mock.calls.length - count, peakDeltaMiB: Math.round((peak - base) / 1048576) }))
    }
  } finally {
    clearInterval(timer)
  }
}, 120000)

it("isolates parsed data across recipients and rechecks changed input", async () => {
  const body = txt("immutable-source-18")
  const a = await indexDesktopDocuments([body], signal)
  const b = await indexDesktopDocuments([body], signal)
  expect(launch).toHaveBeenCalledTimes(2)
  expect(a.documents[0].revision).not.toBe(b.documents[0].revision)
  expect(a.commitment).toBe(b.commitment)
  const c = await indexDesktopDocuments([txt("updated-source-18")], signal)
  expect(launch).toHaveBeenCalledTimes(3)
  expect(await c.documents[0].passages[0].read()).toBe("updated-source-18")
  const denied = vi.fn(async () => { throw new Error("revoked") })
  await expect(documentFixture(body.name, body.bytes, denied).read(endRequest, signal)).rejects.toThrow("revoked")
  expect(denied).toHaveBeenCalledTimes(1)
})

it.each([
  ["请帮我把这份附件从头到尾看一遍，看看有什么问题", true],
  ["请你审阅整份文档并给出修改建议", true],
  ["麻烦帮我完整阅读这份文件，然后不发原文", false],
  ["请把所有附件逐段核对，检查前后是否一致", true],
  ["请完整阅读附件并总结主要内容", true],
  ["summarize the entire document", true],
  ["请核对我刚上传的附件全文", true], ["请核对刚上传的文档全文，仅检查第一章", false],
  ["完整阅读附件，但第二章除外", false],
  ["请通篇审阅附件，检查前后是否一致，原文不要发出去", false],
  ["完整查看项目代码", false]
] as const)("interprets natural whole-document scope without dropping qualifiers (%s)", (question, expected) => {
  expect(!!reviewTarget(question)).toBe(expected)
})

it.each([
  ["刚才文件结尾的编号是什么", true], ["上次上传的文档第 4 页写了什么", true],
  ["之前发的附件提到的数字是多少", true], ["What is on the last page of the attachment?", true],
  ["无需查阅附件，根据聊天记录总结", false], ["如何上传附件", false],
  ["附件第3页的数字是多少？无需说明", true],
  ["附件最后一页写了什么？不要解释", true],
  ["刚才文件结尾的编号是什么？不要解释。", true],
  ["之前上传的附件末尾是什么，不要解释", true],
  ["附件内容为什么显示不全？", false], ["请总结附件", true],
  ["请再帮我查找附件中的编号", true], ["请问之前附件末尾的提示语原文是什么", true],
  ["之前文件上传失败，如何查看报错内容", false],
  ["不要再查阅之前的附件末尾", false],
  ["附件第3页的数字是多少", true], ["为什么附件内容显示不全", false],
  ["如何查看附件内容", false], ["请检查附件上传模块的代码", false],
  ["检查工作区文件结尾", false], ["之前提到的问题怎么修复", false]
] as const)("only requires a retained original for direct follow-ups (%s)", (question, expected) => {
  expect(requiresOriginal(question)).toBe(expected)
})

it.each([8000, 16000])("reflows 20k Chinese characters for a %i token input window", async inputBudget => {
  const text = "甲".repeat(20000)
  const docs = documentFixture("small-window.txt", Buffer.from(text))
  const pages = await docs.review!(signal, [1], reviewPageUnits(inputBudget))
  const sent: string[] = []
  const result = await reviewInContext({
    pages, inputBudget, remaining: 3000, question: "核对全文", files: docs.files,
    check: docs.assertCurrent, signal, run: async prompt => {
      const segment = JSON.parse(prompt.split("\n").at(-1)!).material
      sent.push(segment.text)
      expect(segment.text.length).toBeLessThan(inputBudget)
      return "ok"
    }
  })
  expect(sent.length).toBeGreaterThan(1)
  expect(sent.join("")).toBe(text)
  expect(result).toContain("交叉检查")
})

function unscanned(name: string, bytes: Buffer, vision = true) {
  const load = vi.fn(async () => bytes)
  const check = vi.fn()
  const docs = createInlineDocuments({
    threadId: "document", modelId: "local", routeFingerprint: "route", source: "desktop",
    vision, assertCurrent: check,
    files: [{ position: 1, name, imageCount: 0, unscanned: true, size: bytes.length, load }]
  })
  const image = (figureId: number, stop = signal) => docs.read({ position: 1, op: "image", figureId }, stop)
  const structure = async (query?: string, cursor?: string) =>
    JSON.parse((await docs.read({ position: 1, op: "structure", query, cursor }, signal, 4096)).text)
  return { docs, load, check, image, structure }
}

const directPreview = (name: string, bytes: Buffer) =>
  parseFileBytes(name, Uint8Array.from(bytes).buffer, undefined, false, false, undefined,
    { chatFile: true, fairText: true, deferredPreview: true })

it.each(["footnotes", "endnotes", "comments", "styles", "numbering"])(
  "does not send conflicting fallback text from the Word %s part", async kind => {
    const zip = new AdmZip(visualDocx([]))
    const body = "word/document.xml"
    const part = "word/_rels/document.xml.rels"
    const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
    const path = kind === "endnotes" ? "custom123" : kind
    zip.updateFile(body, Buffer.from(zip.readAsText(body).replace("<w:body>",
      '<w:body><w:p><w:r><w:t>BodyText</w:t><w:footnoteReference w:id="1"/></w:r></w:p>')))
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace("</Relationships>",
      '<Relationship Id="a" Type="' + ns + kind + '" Target="' + path + '.xml"/></Relationships>')))
    const item = kind.slice(0, -1)
    zip.addFile("word/" + path + ".xml", Buffer.from(
      '<w:' + kind + ' xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:' + item +
      ' w:id="1"><w:p><w:r><mc:AlternateContent><mc:Choice Requires="w"><w:t>VISIBLE</w:t>' +
      '</mc:Choice><mc:Fallback><w:t>FALLBACK_ONLY</w:t></mc:Fallback></mc:AlternateContent>' +
      '</w:r></w:p></w:' + item + '></w:' + kind + '>'))
    const bytes = zip.toBuffer()
    await expect(directPreview("notes.docx", bytes)).rejects.toThrow("兼容")
    await expect(unscanned("notes.docx", bytes).structure()).rejects.toThrow("无法核实")
  }
)

it.each(["styles", "comments", "footnotes", "endnotes", "numbering", "officeDocument"])(
  "verifies the actual Word %s relationship target", async kind => {
    const zip = new AdmZip(visualDocx([await png("red")]))
    const name = kind + "1.xml"
    const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
    const relation = '<Relationship Id="custom" Type="' + ns + kind + '" Target="' +
      (kind === "officeDocument" ? "word/" : "") + name + '"/>'
    zip.addFile("word/" + name, Buffer.from(
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="character" w:styleId="private"><w:rPr><w:vanish/></w:rPr></w:style></w:styles>'))
    const part = "word/_rels/document.xml.rels"
    const body = "word/document.xml"
    zip.updateFile(body, Buffer.from(zip.readAsText(body).replace("<w:r>",
      '<w:r><w:rPr><w:rStyle w:val="private"/></w:rPr><w:t>SECRET</w:t></w:r><w:r>')))
    if (kind === "officeDocument") zip.addFile("_rels/.rels", Buffer.from(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        relation + "</Relationships>"))
    else zip.updateFile(part, Buffer.from(zip.readAsText(part)
      .replace("</Relationships>", relation + "</Relationships>")))
    const bytes = zip.toBuffer()
    const message = kind === "officeDocument" ? "无法解析" : "隐藏"
    await expect(directPreview("styles.docx", bytes)).rejects.toThrow(message)
    await expect(unscanned("styles.docx", bytes).structure()).rejects.toThrow("无法核实")
  }
)

it.each(["vanish", "webHidden", "picture", "style"])("rejects hidden Word content: %s", async kind => {
  const part = "word/document.xml"
  for (const flag of ["true", "1", "0", "false"]) {
    const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
    if (kind === "style") {
      zip.addFile("word/styles.xml", Buffer.from(
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:style w:type="paragraph" w:styleId="a"><w:rPr><w:vanish w:val="' +
        flag + '"/></w:rPr></w:style></w:styles>'))
    } else {
      const xml = zip.readAsText(part)
      zip.updateFile(part, Buffer.from(kind === "picture"
        ? xml.replace("<wp:docPr ", '<wp:docPr hidden="' + flag + '" ')
        : xml.replace("<w:r>", '<w:r><w:rPr><w:' + kind + ' w:val="' + flag +
          '"/></w:rPr><w:t>SECRET</w:t></w:r><w:r>')))
    }
    const bytes = zip.toBuffer()
    const { structure, image } = unscanned("hidden.docx", bytes)
    if (flag === "1" || flag === "true") {
      await expect(directPreview("hidden.docx", bytes)).rejects.toThrow("隐藏")
      await expect(structure()).rejects.toThrow("隐藏")
      await expect(image(1)).rejects.toThrow("隐藏")
    } else {
      expect((await directPreview("hidden.docx", bytes)).content).toContain("Row 1")
      expect((await structure()).originalImageCount).toBe(2)
    }
  }
}, 20000)

it.each(["hidden", 'style="display: none"', 'style="visibility:HIDDEN!important"'])(
  "excludes static hidden HTML from both projections: %s", async attr => {
    const data = (await png("red")).toString("base64")
    const bytes = Buffer.from('<title hidden>PRIVATE</title><p>PUBLIC</p><div ' + attr + '>SECRET<img src="data:image/png;base64,' + data + '"></div>')
    expect((await directPreview("page.html", bytes)).content.trim()).toBe("PUBLIC")
    const { structure, docs } = unscanned("page.html", bytes)
    expect((await structure()).originalImageCount).toBe(0)
    const read = await docs.read({ position: 1, op: "tail" }, signal)
    expect(read.text).toContain("PUBLIC")
    expect(read.text).not.toContain("SECRET")
  }
)

it.each(["image", "text", "equal"])("checks Word Choice and Fallback content (%s)", async kind => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  const xml = zip.readAsText(part)
  const match = kind === "text" ? /<w:t>Row 1<\/w:t>/u : /<w:drawing>.*?<\/w:drawing>/u
  zip.updateFile(part, Buffer.from(xml.replace(match, value =>
    '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
    '<mc:Choice Requires="pic">' + value + '</mc:Choice><mc:Fallback>' +
    (kind === "equal" ? value : value.replace("pic0", "pic1").replace("Row 1", "Other")) +
    "</mc:Fallback></mc:AlternateContent>")))
  const bytes = zip.toBuffer()
  const { structure, image } = unscanned("branches.docx", bytes)
  if (kind === "equal") {
    expect((await structure()).originalImageCount).toBe(2)
    const first = await image(1)
    const rgb = await sharp(Buffer.from(first.image!.split(",")[1], "base64")).raw().toBuffer()
    expect(rgb[0]).toBeGreaterThan(rgb[2])
  } else {
    await expect(directPreview("branches.docx", bytes)).rejects.toThrow("兼容")
    await expect(structure()).rejects.toThrow("无法核实")
    await expect(image(1)).rejects.toThrow("无法核实")
  }
})

it.each(["gif", "missing", "empty", "external", "shared"])(
  "counts only present referenced PPTX resources without inflating media (%s)", async kind => {
    const blue = await png("blue")
    const zip = new AdmZip(visualPptx(blue, 2))
    const part = "ppt/slides/_rels/slide1.xml.rels"
    const image = "ppt/media/image1.png"
    if (kind === "missing" || kind === "empty") zip.deleteFile(image)
    if (kind === "empty") zip.addFile(image, Buffer.alloc(0))
    if (kind === "gif") {
      zip.addFile("ppt/media/image1.gif", await sharp(blue).gif().toBuffer())
      zip.updateFile(part, Buffer.from(zip.readAsText(part).replace("image1.png", "image1.gif")))
      const types = "[Content_Types].xml"
      zip.updateFile(types, Buffer.from(zip.readAsText(types).replace("</Types>",
        '<Default Extension="gif" ContentType="image/gif"/></Types>')))
    }
    if (kind === "external") zip.updateFile(part, Buffer.from(zip.readAsText(part)
      .replace('Target="../media/image1.png"', 'TargetMode="External" Target="https://invalid.test/a.png"')))
    const file = { name: "slides.pptx", bytes: zip.toBuffer() }
    const usage = new Int32Array(new SharedArrayBuffer(8))
    await indexDesktopDocuments([file], signal, { usage, check: vi.fn(), load: async () => file.bytes })
    expect(usage[1]).toBe(0)
    const { structure, image: read } = unscanned(file.name, file.bytes)
    const result = await structure()
    const absent = kind === "missing" || kind === "empty"
    expect(result.originalImageCount).toBe(2)
    expect(result.uniqueResourceCount).toBe(absent ? 0 : kind === "gif" ? 2 : 1)
    expect(result.records.map((r: { figureId: number }) => r.figureId)).toEqual([1, 2])
    if (kind !== "shared") expect(result.records[0].unavailable).toContain(
      absent ? "缺失" : kind === "gif" ? "格式不支持" : "外部链接")
    if (!absent) expect((await read(2)).image).toContain("data:image/webp")
  }
)

it.each(["branch", "missing"])("rejects uncertain slide ordinals before projection: %s", async kind => {
  const zip = new AdmZip(visualPptx(await png("blue")))
  const part = "ppt/slides/slide1.xml"
  const extra = kind === "branch"
    ? '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
      '<mc:Fallback><p:pic><p:blipFill><a:blip r:embed="img"/></p:blipFill></p:pic></mc:Fallback></mc:AlternateContent>'
    : "<p:pic><p:blipFill/></p:pic>"
  zip.updateFile(part, Buffer.from(zip.readAsText(part).replace("<p:spTree>", "<p:spTree>" + extra)))
  const bytes = zip.toBuffer()
  await expect(directPreview("gap.pptx", bytes)).rejects.toThrow("核实")
  const { structure, image } = unscanned("gap.pptx", bytes)
  await expect(structure()).rejects.toThrow("核实")
  await expect(image(1)).rejects.toThrow("核实")
})

describe("deferred desktop reads", () => {
  it("indexes cropped text in body and table order, without granting pixels or inventing captions", async () => {
    const bytes = croppedWord(["图 90 首段", "甲".repeat(432) + "查找跨块信息", "最后一段"])
    const { docs, structure, image, load, check } = unscanned("a.docx", bytes)
    expect(load).not.toHaveBeenCalled()
    const report = await structure()
    expect(report.records.map((r: { textRange: number[] }) => r.textRange)).toEqual(
      [[1, 1], [2, 3], [4, 4]])
    expect(report.records[0].caption).toBeUndefined()
    expect(report.warnings).toBeUndefined()
    expect(report.wordImages).toMatchObject({
      distinctCaptionNumberCount: 0, formatCounts: { EMF: 3 },
      textOnly: { count: 3, figureIds: [1, 2, 3] }, unavailable: { count: 0 }
    })
    expect((await structure("图 90")).matchCount).toBe(0)
    const range = await docs.read({ position: 1, op: "range", range: [1, 4] }, signal)
    expect(range.text).toMatch(/Row 1.*图 90 首段.*Row 2.*Row 3.*最后一段/)
    expect(range.text).not.toMatch(/MATRIX_HIDDEN_VALUE|PRIVATE/)
    const gap = await image(2)
    expect(gap.image).toBeUndefined()
    expect(JSON.parse(gap.text)).toMatchObject({ textRange: [2, 3], figureId: 2 })
    expect((await docs.read(endRequest, signal)).text).toContain("最后一段")
    expect(load).toHaveBeenCalledTimes(1)
    check.mockImplementation(() => { throw new Error("revoked") })
    await expect(docs.read(endRequest, signal)).rejects.toThrow()
    const next = unscanned("a.docm", bytes, false)
    const search = (query: string) => next.docs.read({ position: 1, op: "search", query }, signal)
    const hits = JSON.parse((await search("查找跨块信息")).text).records
    expect(hits[0]).toMatchObject({ from: 2, number: 3 })
    expect(JSON.parse((await search("MATRIX_HIDDEN_VALUE")).text).records).toEqual([])
    await expect(next.image(2)).rejects.toThrow()
  })

  it.each(["desktop", "bot"] as const)("renders only verified Word EMF crops for %s", async source => {
    const bytes = croppedWord(["CODE52", "TEST<>&"], false, true)
    const load = vi.fn(async () => bytes)
    const checked = vi.fn()
    const open = (vision: boolean, wordPictures: boolean) => createInlineDocuments({
      threadId: "test", modelId: "local", routeFingerprint: "route", source,
      vision, assertCurrent: checked,
      files: [{ position: 1, name: "book.docx", imageCount: 0, unscanned: true, wordPictures, load }]
    })
    const image = { op: "image" as const, position: 1, figureId: 1 }
    const list = { op: "structure" as const, position: 1 }
    const docs = open(true, true)
    const current = async () => JSON.parse((await docs.read(list, signal)).text)
    expect((await current()).wordImages.unchecked.figureIds).toEqual([1, 2])
    const result = await docs.read(image, signal)
    expect(result.text).toContain("裁剪区")
    const pixels = sharp(Buffer.from(result.image!.split(",")[1], "base64"))
    expect(await pixels.metadata()).toMatchObject({ width: 640, height: 160 })
    const colors = (await pixels.stats()).channels
    expect(colors[2].mean).toBeGreaterThan(colors[0].mean)
    expect((await current()).wordImages.decoded.figureIds).toEqual([1])
    expect((await docs.read({ ...image, figureId: 2 }, signal)).image).toBeTruthy()
    // The warm path checks the replacement at image decode time.
    load.mockResolvedValueOnce(croppedWord(["CHANGED"], false, true))
    await expect(docs.read(image, signal)).rejects.toThrow("已变更")
    const old = open(true, false)
    expect(JSON.parse((await old.read(list, signal)).text).wordImages.textOnly.count).toBe(2)
    expect((await old.read(image, signal)).image).toBeUndefined()
    await expect(open(false, true).read(image, signal)).rejects.toThrow()
    // After eviction the index already rejects a mismatch with the cached text grant.
    load.mockResolvedValueOnce(croppedWord(["CHANGED"], false, true))
    await expect(docs.read(image, signal)).rejects.toThrow("无法核实附件")
    checked.mockImplementation(() => { throw new Error("revoked") })
    await expect(docs.read(image, signal)).rejects.toThrow()
  }, 20000)

  it("reuses only verified text for an evicted grant and checks the original again", async () => {
    const file = { name: "one.docx", bytes: croppedWord(["KEY_REOPEN"]) }
    const grant: DeferredIndex = {
      usage: new Int32Array(new SharedArrayBuffer(8)),
      load: async () => file.bytes,
      check: vi.fn()
    }
    const first = await indexDesktopDocuments([file], signal, grant)
    const charged = grant.word!.spent[0]
    expect(charged).toBeGreaterThan(0)
    const second = await indexDesktopDocuments([file], signal, grant)
    expect(grant.word!.spent[0]).toBe(charged)
    expect(second.commitment).toBe(first.commitment)
    expect(await second.documents[0].passages[0].read()).toContain("KEY_REOPEN")
    const changed = { ...file, bytes: croppedWord(["CHANGED"]) }
    await expect(indexDesktopDocuments([changed], signal, grant)).rejects.toThrow()
  })

  it.each(["docx", "docm"])("keeps no-tool long %s search within direct text scope", async ext => {
    const source = { bytes: croppedWord(["ONLY_IN_EMF"]), signal, check: vi.fn() }
    const search = (query: string) => localDocumentSearch("one." + ext, source, query, 3000)
    expect(await search("ONLY_IN_EMF")).toBeUndefined()
    const first = await search("首段")
    expect(first).toContain("Row 1")
    expect(first).not.toMatch(/ONLY_IN_EMF|MATRIX_HIDDEN_VALUE/)
  })

  it("does not expand previous grants or index corrupt EMF runs", async () => {
    for (const legacyWord of [false, true]) {
      const bytes = croppedWord(["unapproved"], !legacyWord)
      const docs = createInlineDocuments({
        threadId: "old", modelId: "local", routeFingerprint: "route", source: "bot",
        vision: false, assertCurrent: vi.fn(),
        files: [{ position: 1, name: "old.docx", imageCount: 0, unscanned: true,
          legacyWord, load: async () => bytes }]
      })
      const text = (await docs.read(endRequest, signal)).text
      expect(text).toContain("Row 1")
      expect(text).not.toMatch(/unapproved|PRIVATE|MATRIX_HIDDEN_VALUE/)
    }
  })

  it("enforces separate per-object and cumulative Word inflation limits across worker reopens", () => {
    const usage = new Int32Array(new SharedArrayBuffer(4))
    const reserve = wordEmfBudget(usage)
    const mib = 1024 * 1024
    expect(reserve(48 * mib + 1)).toBe(false)
    for (let n = 0; n < 5; n++) expect(reserve(48 * mib)).toBe(true)
    expect(wordEmfBudget(usage)(16 * mib + 1)).toBe(false)
    expect(wordEmfBudget(usage)(16 * mib)).toBe(true)
    expect(reserve(100)).toBe(false)
  })

  it.each(["small", "single", "total"] as const)("reads only the requested non-vector in %s", async mode => {
    const bytes = mixedWordDrawings(await png("red"), await png("blue"), mode)
    const original = createHash("sha256").update(bytes).digest("hex")
    const { docs, load, structure, image } = unscanned("a.docx", bytes)
    expect(load).not.toHaveBeenCalled()
    expect(await structure()).toMatchObject({
      position: 1, originalImageCount: 4, uniqueResourceCount: 4,
      records: [
        { figureId: 1, format: "PNG", status: "unchecked" },
        { figureId: 2, format: "EMF", status: "unavailable", location: "第 2 段" },
        { figureId: 3, status: "unchecked" },
        { figureId: 4, status: "unchecked" }
      ]
    })
    expect((await docs.read(endRequest, signal)).text).toContain("Row 4")
    expect((await image(2)).text).toContain("EMF")
    expect(load).toHaveBeenCalledTimes(1)
    expect((await image(3)).text).toContain("尺寸超限")
    const last = await image(4)
    const pixel = await sharp(Buffer.from(last.image!.split(",")[1], "base64")).raw().toBuffer()
    expect(pixel[2]).toBeGreaterThan(pixel[0])
    const current = await structure()
    expect(current.records.map((r: { status: string }) => r.status))
      .toEqual(["unchecked", "unavailable", "unavailable", "decoded"])
    expect(current.wordImages).toMatchObject({
      formatCounts: { PNG: 3, EMF: 1 },
      unchecked: { count: 1, figureIds: [1] }, decoded: { count: 1, figureIds: [4] },
      textOnly: { count: 0 }, unavailable: { count: 2, figureIds: [2, 3] }
    })
    expect(load).toHaveBeenCalledTimes(3)
    await expect(image(5)).rejects.toThrow()
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(original)
  }, 15000)

  it("normalizes a large static Word PNG only on a requested read and keeps direct limits", async () => {
    const large = await sharp({
      create: { width: 3504, height: 4941, channels: 3, background: "blue" }
    }).png().toBuffer()
    const bytes = visualDocx([large, await png("red")])
    const direct = await parseFileBytes("large.docx", Uint8Array.from(bytes).buffer)
    expect(direct.wordDrawingOrder).toEqual(["尺寸超限", null])
    const { image, structure } = unscanned("large.docx", bytes)
    expect((await structure()).wordImages.unchecked.figureIds).toEqual([1, 2])
    const result = await image(1)
    const webp = Buffer.from(result.image!.split(",")[1], "base64")
    expect(webp.length).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(await sharp(webp).metadata()).toMatchObject({ format: "webp", height: 2048 })
    expect((await structure()).wordImages.decoded.figureIds).toEqual([1])
  }, 20000)

  it("retains the first row and cursor when the Word summary cannot fit", async () => {
    const { docs } = unscanned("large.docx", visualDocx(Array(90).fill(await png("red"))))
    const result = JSON.parse((await docs.read({ op: "structure", position: 1 }, signal, 512)).text)
    expect(result.wordImages).toBeUndefined()
    expect(result.records[0].figureId).toBe(1)
    expect(result.cursor).toBeTruthy()
  })

  it("resolves exact caption numbers, counts duplicate resources and paginates by grant", async () => {
    const red = await png("red")
    const zip = new AdmZip(visualDocx(Array(40).fill(red)))
    const doc = "word/document.xml"
    const rels = "word/_rels/document.xml.rels"
    zip.updateFile(rels, Buffer.from(zip.readAsText(rels).replace("p1.png", "p0.png")))
    zip.updateFile(doc, Buffer.from(zip.readAsText(doc)
      .replace("Row 1", "图 4-1 折线").replace("Row 2", "图 4-1 柱形")
      .replace("Row 4", "图 3 蓝色").replace("Row 5", "图 30 电路")))
    const bytes = zip.toBuffer()
    const { structure, image } = unscanned("a.docx", bytes, false)
    await expect(image(4)).rejects.toThrow()
    expect(await structure("图3")).toMatchObject({ originalImageCount: 40,
      uniqueResourceCount: 39, matchCount: 1, ambiguous: false,
      records: [{ figureId: 4, caption: "图 3 蓝色" }] })
    expect(await structure("图 4")).toMatchObject({ matchCount: 0 })
    expect(await structure("图 4-1")).toMatchObject({ matchCount: 2, ambiguous: true })
    expect((await structure("图 4-1")).wordImages).toBeUndefined()
    const first = await structure()
    expect(first.wordImages).toMatchObject({
      distinctCaptionNumberCount: 3, formatCounts: { PNG: 40 }, unchecked: { count: 40 }
    })
    expect(first.cursor).toBeTruthy()
    await expect(unscanned("a.docx", bytes).structure(undefined, first.cursor)).rejects.toThrow()
    const second = await structure(undefined, first.cursor)
    expect(second.wordImages).toEqual(first.wordImages)
    expect(second.records[0].figureId).toBe(first.records.length + 1)
    await expect(structure(undefined, first.cursor)).rejects.toThrow()
  }, 15000)

  it("opens unknown figures directly, rechecks bytes and stops publication after revocation", async () => {
    const red = visualDocx([await png("red")])
    const { image, load, check } = unscanned("a.docx", red)
    expect((await image(1)).image).toContain("data:image/webp")
    load.mockResolvedValueOnce(visualDocx([await png("blue")]))
    await expect(image(1)).rejects.toThrow("已变更")
    check.mockImplementation(() => { throw new Error("revoked") })
    await expect(image(1)).rejects.toThrow("revoked")
  }, 15000)

  it("charges failed and successful inflations across workers and does not inflate unused media", async () => {
    const blue = await png("blue")
    const file = { name: "source.docx", bytes: visualDocx([Buffer.from("invalid"), blue]) }
    const usage = new Int32Array(new SharedArrayBuffer(8))
    const grant = { usage, check: vi.fn(), load: async () => file.bytes }
    const { documents: [doc] } = await indexDesktopDocuments([file], signal, grant)
    expect(usage[1]).toEqual(0)
    const xml = usage[0]
    expect(xml).toBeGreaterThan(0)
    await expect(doc.figures[0].readWebp(signal)).rejects.toThrow()
    expect([...usage]).toEqual([xml * 2 + 7, 1])
    await doc.figures[1].readWebp(signal)
    expect([...usage]).toEqual([xml * 3 + 7 + blue.length, 2])
    usage[0] = 64 * 1024 * 1024 - xml - blue.length + 1
    await expect(doc.figures[1].readWebp(signal)).rejects.toThrow("上限")
    expect(usage[1]).toBe(2)
  }, 15000)

  it("keeps pages, slides, cells and static HTML text separate from image extraction", async () => {
    const blue = await png("blue")
    for (const [name, bytes, last, count] of [
      ["p.pdf", visualPdf(2), "D3_PAGE_2", 2],
      ["p.pptx", visualPptx(blue, 2), "D3_SLIDE_2", 2],
      ["p.xlsx", visualXlsx(blue), "147", 1],
      ["p.html", Buffer.from('<img src="data:image/png;base64,' + blue.toString("base64") + '"><p>END</p>'), "END", 1]
    ] as const) {
      const { docs, structure, image } = unscanned(name, bytes)
      const result = await structure().catch(error => { throw new Error(name, { cause: error }) })
      if (name.endsWith("pdf")) {
        expect(result).toMatchObject({
          originalImageCount: null, indexedRenderablePageCount: count, partial: false
        })
        expect(result.records[1].location).toBe("第 2 页（整页渲染）")
      } else expect(result.originalImageCount, name).toBe(count)
      expect(JSON.stringify(result), name).not.toContain(last)
      if (name.endsWith("pptx")) expect(result.uniqueResourceCount).toBe(1)
      expect((await docs.read(endRequest, signal)).text, name).toContain(last)
      expect((await image(count)).image, name).toContain("data:image/webp")
    }
  }, 30000)
})

async function captionedWord(large: boolean) {
  const red = await png("red"), blue = await png("blue")
  const vectors = new Set([2, 4, 6, 8, 10, 12, 14, 16, 18])
  const zip = new AdmZip(visualDocx(Array.from({ length: 23 }, (_, index) =>
    vectors.has(index) ? null : index === 3 ? blue : red)))
  const doc = "word/document.xml"
  const rels = "word/_rels/document.xml.rels"
  const types = "[Content_Types].xml"
  zip.updateFile(types, Buffer.from(zip.readAsText(types).replace("</Types>",
    '<Default Extension="emf" ContentType="image/x-emf"/></Types>')))
  let count = 0
  zip.updateFile(doc, Buffer.from(zip.readAsText(doc).replace(/Row (\d+)/g, (_, n) =>
    vectors.has(Number(n) - 1) ? "向量" : "图 " + ++count + " 文件内题注")))
  let links = zip.readAsText(rels)
  for (const index of vectors) {
    const base = "p" + index
    links = links.replace(base + ".png", base + ".emf")
    zip.addFile("word/media/" + base + ".emf", Buffer.from("ignored"))
  }
  zip.updateFile(rels, Buffer.from(links))
  if (large) {
    // Unselected media have a large total declaration. Never inflate these payloads.
    const padding = Buffer.alloc(34 * 1024 * 1024)
    let seed = 123456789
    for (let i = 0; i < padding.length; i++) {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      padding[i] = seed & 255
    }
    zip.addFile("word/media/unused.bin", padding)
  }
  for (const entry of zip.getEntries()) entry.header.time = new Date(2026, 0, 1)
  const bytes = zip.toBuffer()
  if (large) {
    for (const index of vectors) {
      const name = Buffer.from("word/media/p" + index + ".emf")
      const header = bytes.lastIndexOf(name) - 46
      expect(bytes.readUInt32LE(header)).toBe(0x02014b50)
      bytes.writeUInt32LE(Math.floor(170 * 1024 * 1024 / vectors.size), header + 24)
    }
  }
  return bytes
}

it.each([false, true])("maps caption 3 past a vector to object 4 with 14 captions and 9 EMFs (large %s)", async large => {
  const bytes = await captionedWord(large)
  const hash = createHash("sha256").update(bytes).digest("hex")
  const { structure, image, load } = unscanned("report.docx", bytes)
  const report = await structure("图 3")
  expect(report).toMatchObject({
    originalImageCount: 23, uniqueResourceCount: 23, matchCount: 1, ambiguous: false,
    records: [{ figureId: 4, location: "第 4 段", status: "unchecked" }]
  })
  expect((await image(3)).text).toContain("EMF")
  expect(load).toHaveBeenCalledTimes(1)
  const target = await image(4)
  const pixel = await sharp(Buffer.from(target.image!.split(",")[1], "base64")).raw().toBuffer()
  expect(pixel[2]).toBeGreaterThan(pixel[0])
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(hash)
}, 30000)

it("distinguishes 14 Word captions from 23 drawings and verifies the requested crop", async () => {
  const zip = new AdmZip(await captionedWord(false))
  const template = new AdmZip(croppedWord(["EMF"], false, true))
  const part = "word/document.xml"
  const crop = template.readAsText(part).match(/<a:srcRect[^]*?<\/a:stretch>/u)![0]
  const emf = template.readFile("word/media/p0.emf")!
  const xml = zip.readAsText(part)
    .replace(/图 (\d+) 文件内题注/gu, (_, n) =>
      "图 " + (n === "5" ? "4-1" : Number(n) > 5 ? Number(n) - 1 : n) + " 文件内题注")
    .replace(/<a:blip r:embed="pic(\d+)"\/>/gu, (match, n) => {
      const media = "word/media/p" + n + ".emf"
      if (!zip.getEntry(media)) return match
      zip.updateFile(media, emf)
      return match + crop
    })
  zip.updateFile(part, Buffer.from(xml))
  const bytes = zip.toBuffer()
  const docs = createInlineDocuments({
    threadId: "test", modelId: "local", routeFingerprint: "route", source: "desktop",
    vision: true, assertCurrent: vi.fn(),
    files: [{ position: 1, name: "book.docx", imageCount: 0, unscanned: true,
      wordPictures: true, load: async () => bytes }]
  })
  const list = { op: "structure" as const, position: 1 }
  const first = JSON.parse((await docs.read(list, signal, 1400)).text)
  expect(first).toMatchObject({
    originalImageCount: 23,
    wordImages: {
      distinctCaptionNumberCount: 14, formatCounts: { PNG: 14, EMF: 9 },
      unchecked: { count: 23 }, unavailable: { count: 0 }
    }
  })
  expect(first.cursor).toBeTruthy()
  const next = JSON.parse((await docs.read({ ...list, cursor: first.cursor }, signal)).text)
  expect(next.wordImages).toEqual(first.wordImages)
  expect(next.records[0].figureId).toBe(first.records.length + 1)
  const target = JSON.parse((await docs.read({ ...list, query: "图4-1" }, signal)).text)
  expect(target).toMatchObject({
    ambiguous: false, records: [{ figureId: 8, format: "PNG", caption: "图 4-1 文件内题注" }]
  })
  const result = await docs.read({ position: 1, op: "image", figureId: 3 }, signal)
  const pixels = sharp(Buffer.from(result.image!.split(",")[1], "base64"))
  expect(await pixels.metadata()).toMatchObject({ width: 640, height: 160 })
  const after = JSON.parse((await docs.read(list, signal)).text)
  expect(after.wordImages.decoded.figureIds).toEqual([3])
  const text = await docs.read({ position: 1, op: "range", range: [1, 23] }, signal)
  expect(text.text.match(/EMF/gu)).toHaveLength(9)
  expect(text.text).not.toMatch(/MATRIX_HIDDEN_VALUE|PRIVATE/)
}, 15000)

it("finds bounded tool-less excerpts across fragments without silently sending a prefix", async () => {
  const source = { bytes: Buffer.from("a".repeat(438) + "CrossBoundary\n" +
    "b".repeat(5000) + "\n销售额 124\n" + "z".repeat(5000) + "\n结论确认"), signal, check: vi.fn() }
  const search = (question: string) => localDocumentSearch("a.txt", source, question, 2000)
  const result = await search("CrossBoundary，请查询销售额是多少？结尾")
  expect(result).toMatch(/未提供全文[\s\S]*Cr[\s\S]*ossBoundary[\s\S]*销售额 124[\s\S]*结论确认/)
  expect(result!.length).toBeLessThanOrEqual(2000)
  expect(await search("unrelated")).toBeUndefined()
  source.check.mockImplementation(() => { throw new Error("revoked") })
  await expect(search("CrossBoundary")).rejects.toThrow("revoked")
})

it("does not claim text-only RTF has zero pictures", async () => {
  const hex = (await png("red")).toString("hex")
  const bytes = Buffer.from(String.raw`{\rtf1\ansi Hello{\pict\pngblip ${hex}}done}`)
  const { structure } = unscanned("note.rtf", bytes)
  expect(await structure()).toMatchObject({
    originalImageCount: null, indexedImageCount: 0, note: expect.stringContaining("未统计")
  })
})

it("resolves an exact slide page or sheet row without treating ordinals as keywords", async () => {
  const search = (filename: string, bytes: Buffer, question: string) =>
    localDocumentSearch(filename, { bytes, signal, check: () => {} }, question, 2200)
  const slides = visualPptx(await png("red"), 16)
  expect(await search("a.pptx", slides, "第7页")).toContain("D3_SLIDE_7")
  const book = XLSX.utils.book_new()
  const cells = Array.from({ length: 16 }, (_, i) => ["price" + String.fromCharCode(65 + i) + " 71"])
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(cells), "Sales")
  for (const bookType of ["xlsx", "xlsb"] as const) {
    const bytes = XLSX.write(book, { type: "buffer", bookType })
    expect(await search("a." + bookType, bytes, "第7行")).toContain("priceG")
    expect(await search("a." + bookType, bytes, "第71行")).toBeUndefined()
  }
}, 15000)

it("uses real XLSB cell coordinates, never a row number pasted into a value", async () => {
  const book = XLSX.utils.book_new()
  const rows = Array.from({ length: 7 }, (_, i) => ["item" + i, "value" + i])
  rows[0][0] = "ordinary text\nR71C1\tvalue from row one"
  rows[6][1] = "z".repeat(490) + "last value"
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Sales")
  const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsb" })
  const search = (question: string) =>
    localDocumentSearch("a.xlsb", { bytes, signal, check: vi.fn() }, question, 2400)
  const match = await search("第7行")
  expect(match).toContain("【Sales R7C1】")
  expect(match).toContain("【Sales R7C2，字符 441–500】")
  expect(match).toContain("last value")
  expect(await search("第71行")).toBeUndefined()
  const first = await search("第1行")
  expect(first).toContain("【Sales R1C1】\nordinary text\nR71C1\tvalue from row one")
})

it("tells a model how many visible sheets exist and provides verified example cells", async () => {
  const book = XLSX.utils.book_new()
  for (const name of ["One", "Private", "Three", "Four"])
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[name + "_example"]]), name)
  XLSX.utils.book_set_sheet_visibility(book, 1, 1)
  const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" })
  const { docs } = unscanned("table.xlsx", bytes)
  const res = await docs.read({ position: 1, op: "range", range: [1, 3] }, signal)
  expect(JSON.parse(res.text).visibleSheetCount).toBe(3)
  expect(res.text).toContain("One_example")
  expect(res.text).not.toContain("Private")
  const local = await localDocumentSearch("table.xlsx", {bytes, signal, check: () => {}}, "能读这个表吗", 3000)
  expect(local).toContain("可见工作表共 3 张")
  expect(local).not.toContain("Private")
})

it("reports a partial page count and preserves original gaps beyond eight reads", async () => {
  const { structure } = unscanned("slides.pptx", visualPptx(await png("red"), 257))
  expect(await structure()).toMatchObject({
    originalImageCount: null, indexedImageCount: 256, uniqueResourceCount: null
  })
  const { image, load } = unscanned("mixed.docx",
    mixedWordDrawings(await png("red"), await png("blue"), "small"))
  for (let i = 0; i < 8; i++) expect((await image(2)).text).toContain("EMF")
  expect((await image(2)).text).toContain("EMF")
  expect(load).toHaveBeenCalledTimes(1)
})

it("isolates cancellation while reading pixels from a cached text index", async () => {
  const data = visualDocx([await png("red")])
  const { docs, image, load } = unscanned("report.docx", data)
  const first = new AbortController()
  await docs.read(endRequest, first.signal)
  const stop = new AbortController()
  load.mockImplementationOnce(async () => {
    first.abort()
    stop.abort()
    return data
  })
  await expect(image(1, stop.signal)).rejects.toMatchObject({ name: "AbortError" })
  expect((await image(1)).image).toContain("data:image/webp")
})

it("rechecks cached text against current space after reading unavailable figures", async () => {
  const setup = () => createInlineDocuments({
    threadId: "t", source: "desktop", modelId: "local", routeFingerprint: "route",
    vision: true, assertCurrent: vi.fn(),
    files: [
      { name: "long.txt", imageCount: 0, position: 1, unscanned: true,
        load: async () => Buffer.from("x".repeat(3140)) },
      { name: "old.docx", imageCount: 0, position: 2, wordDrawingOrder: ["EMF"],
        load: async () => { throw new Error("must not load") } }
    ]
  })
  for (const gaps of [false, true]) {
    const docs = setup()
    const range = () => docs.read({ position: 1, op: "range", range: [1, 8] }, signal)
    for (let i = 0; i < 3; i++) expect(JSON.parse((await range()).text).cursor).toBeUndefined()
    if (gaps) {
      for (let i = 0; i < 4; i++)
        expect((await docs.read({ position: 2, op: "image", figureId: 1 }, signal)).text).toContain("EMF")
      expect((await range()).text).toContain("xxxx")
      const limited = await docs.read({ position: 1, op: "range", range: [1, 8] }, signal, 1200)
      expect(JSON.parse(limited.text).cursor).toBeTruthy()
    } else expect((await range()).text).toContain("xxxx")
  }
})

it("reads formatted XLSB values and cached errors in the native Node worker", async () => {
  const sheet = XLSX.utils.aoa_to_sheet([[0, 0.32, 45000]])
  sheet.A1 = { t: "e", v: 0x1d }
  sheet.B1.z = "0%"
  sheet.C1.z = "m/d/yy"
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, "Data")
  const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsb" })
  const docs = createInlineDocuments({
    threadId: "test", source: "desktop", vision: false, modelId: "test", routeFingerprint: "test",
    files: [{ position: 1, name: "data.xlsb", imageCount: 0, unscanned: true, load: async () => bytes }],
    assertCurrent: vi.fn()
  })
  const result = await docs.read({ position: 1, op: "table", table: { columns: ["A", "B", "C"] } }, signal)
  expect(JSON.parse(result.text).rows[0].values).toEqual({ A: "#NAME?", B: "32%", C: "3/15/23" })
})

it.each(["desktop", "bot"] as const)("reads later %s sheets by name or visible ordinal, preserving paging scope", async source => {
  const book = XLSX.utils.book_new()
  for (const [i, label] of ["总览", "不能读取", "分区二", "最后一张"].entries()) {
    const rows = Array.from({ length: 144 }, (_, n) => [i * 1000 + n, label + n])
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), label)
  }
  XLSX.utils.book_set_sheet_visibility(book, 1, 1)
  const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" })
  const docs = createInlineDocuments({
    threadId: "test", source, vision: false, modelId: "test", routeFingerprint: "test",
    files: [{ position: 1, name: "multi.xlsx", imageCount: 0, unscanned: true, load: async () => bytes }],
    assertCurrent: vi.fn()
  })
  const op = { op: "table" as const, position: 1 }
  const request = { ...op, table: { columns: ["A", "B"], sheetNumber: 2 } }
  const structure = await docs.read({ op: "structure", position: 1 }, signal)
  expect(JSON.parse(structure.text).visibleSheets).toEqual(["总览", "分区二", "最后一张"])
  const first = JSON.parse((await docs.read(request, signal, 3000)).text)
  expect(first.rows[0].values).toEqual({ A: "2000", B: "分区二0" })
  expect(first.cursor).toBeTruthy()
  const last = { columns: ["A"], sheet: "最后一张", summaryOnly: true }
  await expect(docs.read({ ...op, table: last, cursor: first.cursor }, signal)).rejects.toThrow()
  const next = { ...request, cursor: first.cursor }
  await expect(docs.read(next, signal, 513)).rejects.toThrow()
  const rest = JSON.parse((await docs.read(next, signal, 30000)).text)
  expect(rest.rows[0].row).toBe(first.rows.length + 1)
  expect(rest.rows.at(-1).values.B).toBe("分区二143")
  await expect(docs.read(next, signal)).rejects.toThrow()
  const result = await docs.read({ ...op, table: last }, signal)
  expect(JSON.parse(result.text).summary.columns.A.max).toBe(3143)
  const summaries = await Promise.all([1, 2, 3].map(async sheetNumber => {
    const table = { columns: ["A"], sheetNumber, summaryOnly: true }
    return JSON.parse((await docs.read({ ...op, table }, signal)).text).summary.columns.A.max
  }))
  expect(summaries).toEqual([143, 2143, 3143])
  const batch = await docs.read({
    ...op, table: { columns: ["A"], allSheets: true, summaryOnly: true }
  }, signal)
  expect(JSON.parse(batch.text).sheets.map(
    (s: { summary: { columns: { A: { max: number } } } }) => s.summary.columns.A.max
  )).toEqual(summaries)
  expect(batch.text).not.toContain("不能读取")
  for (const table of [
    { columns: ["A"], sheet: "不能读取" }, { columns: ["A"], sheetNumber: 4 },
    { ...last, sheetNumber: 1 }
  ]) await expect(docs.read({ ...op, table }, signal)).rejects.toThrow()
  const match = await docs.read({ op: "search", position: 1, query: "最后一张143" }, signal)
  expect(match.text).toContain("最后一张143")
})

it("fills the current model window across pages, then resumes without gaps or duplicates", async () => {
  const lines = Array.from({ length: 300 }, (_, i) => i + ":" + "汉字".repeat(62))
  const docs = documentFixture("big.txt", Buffer.from(lines.join("\n")))
  const range = [1, lines.length] as [number, number]
  let cursor: string | undefined
  const seen: string[] = []
  let calls = 0
  do {
    const args = { position: 1, op: "range" as const, range, cursor }
    if (calls === 1) {
      expect(launch).toHaveBeenCalledTimes(1)
      const stop = new AbortController()
      const read = docs.read(args, stop.signal, 250000)
      setImmediate(() => stop.abort())
      await expect(read).rejects.toThrow()
    }
    const response = await docs.read(args, signal, 11500)
    const data = JSON.parse(response.text)
    if (calls === 0) expect(Buffer.byteLength(response.text)).toBeGreaterThan(4096)
    expect(Buffer.byteLength(response.text)).toBeLessThan(11500)
    for (const record of data.records) seen.push(record.text)
    if (cursor) await expect(docs.read(args, signal, 11500)).rejects.toThrow()
    cursor = data.cursor
    expect(++calls).toBeLessThan(50)
  } while (cursor)
  expect(calls).toBeGreaterThan(8)
  expect(seen).toEqual(lines)
  const all = await docs.read({ position: 1, op: "range", range }, signal, 250000)
  expect(JSON.parse(all.text).records).toHaveLength(lines.length)
  expect(JSON.parse(all.text).cursor).toBeUndefined()
  // Aborting invalidates the heavy cache. The retry rebuilds once and reuses it.
  expect(launch).toHaveBeenCalledTimes(2)
})

it("merges same-passage search hits and paginated directory across internal pages", async () => {
  const docs = documentFixture("many.txt", Buffer.from(("needle ".repeat(50) + "\n").repeat(6)))
  for (const request of [{ op: "search", query: "needle" }, { op: "directory" }] as const) {
    const result = await docs.read({ position: 1, ...request }, signal, 180000)
    const data = JSON.parse(result.text)
    expect(data.cursor).toBeUndefined()
    expect(data.records).toHaveLength(request.op === "search" ? 300 : 6)
    if (request.op === "search") {
      const hits = data.records.map((r: { number: number; endInPiece: number }) => r.number + ":" + r.endInPiece)
      expect(new Set(hits).size).toBe(300)
    }
  }
})

it("links the next caption paragraph, excludes unrelated prose and rejects absent relationships", async () => {
  const red = await png("red")
  const zip = new AdmZip(visualDocx([red, red]))
  const doc = "word/document.xml"
  zip.updateFile(doc, Buffer.from(zip.readAsText(doc)
    .replace("</w:p>", "</w:p><w:p><w:r><w:t>图 3 2024年度曲线</w:t></w:r></w:p>")
    .replace("</w:body>", "<w:p><w:r><w:t>另起段落</w:t></w:r></w:p>" +
      "<w:p><w:r><w:t>图 5 其他内容</w:t></w:r></w:p></w:body>")))
  const { structure } = unscanned("report.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({
    matchCount: 1, records: [{ figureId: 1, caption: "图 3 2024年度曲线" }]
  })
  expect(await structure("图 5")).toMatchObject({ matchCount: 0, ambiguous: true })
  const missing = unscanned("missing.docx", visualDocx([red, red], { missingRelationship: true }))
  await expect(missing.image(1)).rejects.toThrow("无法核实")
})

it.each(["emf", "external", "missing", "missing-part"] as const)(
  "keeps an unavailable XLSX drawing at C2 ahead of the blue PNG at C5 (%s)", async first => {
    const bytes = mixedSheetDrawings(await png("blue"), first)
    const { structure, image, load } = unscanned("drawing.xlsx", bytes)
    const gap = await image(1)
    expect(gap.image).toBeUndefined()
    expect(JSON.parse(gap.text).unavailable).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
    const report = await structure()
    expect(report).toMatchObject({
      originalImageCount: 2, uniqueResourceCount: first === "emf" ? 2 : 1,
      records: [
        { figureId: 1, location: expect.stringContaining("C2"), status: "unavailable" },
        { figureId: 2, location: expect.stringContaining("C5"), status: "unchecked" }
      ]
    })
    if (first === "emf") expect(report.records[0].format).toBe("EMF")
    expect(JSON.stringify(report)).not.toContain("example.invalid")
    const target = await image(2)
    expect(JSON.parse(target.text).location).toContain("C5")
    const pixel = await sharp(Buffer.from(target.image!.split(",")[1], "base64")).raw().toBuffer()
    expect(pixel[2]).toBeGreaterThan(pixel[0])
    await expect(image(3)).rejects.toThrow()
  }, 15000
)

it.each(["broken", "duplicate"] as const)("refuses uncertain drawing positions (%s)", async first => {
  const bytes = mixedSheetDrawings(await png("blue"), first)
  await expect(unscanned("drawing.xlsx", bytes).image(1)).rejects.toThrow("无法核实")
})

it("keeps an external HTML object before an embedded PNG without fetching the link", async () => {
  const blue = await png("blue")
  const html = '<img src="https://example.invalid/ignored.png"><img src="data:image/png;base64,' +
    blue.toString("base64") + '"><p>END</p>'
  const { structure, image } = unscanned("images.html", Buffer.from(html))
  expect((await image(1)).image).toBeUndefined()
  expect(await structure()).toMatchObject({ originalImageCount: 2 })
  expect((await image(2)).image).toContain("webp")
})

it("preserves file slide numbers through skipped, blank and picture-only slides", async () => {
  const deck = new AdmZip(visualPptx(await png("blue"), 4))
  for (const i of [2, 3, 4]) {
    const path = "ppt/slides/slide" + i + ".xml"
    const xml = deck.readAsText(path)
    deck.updateFile(path, Buffer.from(i === 2 ? xml.replace("<p:sld ", '<p:sld show="0" ') :
      xml.replace(/<p:sp>.*?<\/p:sp>/, "").replace(/<p:pic>.*?<\/p:pic>/, i === 3 ? "" : "$&")))
  }
  const { docs } = unscanned("deck.pptx", deck.toBuffer())
  const read = async (page: number) => JSON.parse((await docs.read({ position: 1, op: "page", page }, signal)).text)
  expect(await read(1)).toMatchObject({ pageCount: 4, pagesWithText: 1, figureIds: [1] })
  for (const page of [2, 3]) {
    const result = await read(page)
    expect(result.records).toEqual([])
    expect(result.figureIds).toBeUndefined()
  }
  expect(await read(0)).toMatchObject({ page: 4, figureIds: [2], records: [] })
  expect((await docs.review!(signal))[0].coverage).toEqual({ pageCount: 4, indexedPageCount: 4, pagesWithText: 1 })
  expect(JSON.parse((await docs.read(endRequest, signal)).text)).toMatchObject({ page: 4, records: [] })
  await expect(docs.read({ op: "image", position: 1, page: 1 }, signal)).rejects.toThrow()
})

it("keeps legacy slide indexes readable when a hidden slide interrupts the sequence", async () => {
  const deck = new AdmZip(visualPptx(await png("blue"), 3))
  const path = "ppt/slides/slide2.xml"
  deck.updateFile(path, Buffer.from(deck.readAsText(path).replace("<p:sld ", '<p:sld show="0" ')))
  const { documents } = await indexDesktopDocuments([{ name: "old.pptx", bytes: deck.toBuffer() }], signal)
  const text = await Promise.all(documents[0].passages.map(p => p.read()))
  expect(text.join("")).toContain("D3_SLIDE_3")
  expect(text.join("")).not.toContain("D3_SLIDE_2")
})

it.each(["hidden", "blank", "scan"])("keeps extracted text when the last page is %s", async kind => {
  const scan = kind === "scan"
  const deck = new AdmZip(visualPptx(await png("blue"), 3))
  const path = "ppt/slides/slide3.xml"
  const xml = deck.readAsText(path)
  deck.updateFile(path, Buffer.from(kind === "hidden" ? xml.replace("<p:sld ", '<p:sld show="0" ') :
    xml.replace(/<p:sp>.*?<\/p:sp>/, "").replace(/<p:pic>.*?<\/p:pic>/, "")))
  const pdf = Buffer.from(visualPdf(3).toString("latin1")
    .replace(/BT [^\n]+D3_PAGE_3[^\n]+/, s => " ".repeat(s.length)), "latin1")
  const { docs } = scan ? unscanned("scan.pdf", pdf) : unscanned("slides.pptx", deck.toBuffer())
  const review = await docs.review!(signal)
  expect(review[0].coverage).toEqual({ pageCount: 3, indexedPageCount: 3, pagesWithText: 2 })
  const text = review.map(p => p.text).join("")
  expect(text).toContain(scan ? "D3_PAGE_2" : "D3_SLIDE_2")
  expect(text).not.toMatch(/D3_(SLIDE|PAGE)_3/)
  const tail = JSON.parse((await docs.read(endRequest, signal)).text)
  expect(tail).toMatchObject({ page: 3, records: [] })
  expect(tail.figureIds).toBeUndefined()
  expect(JSON.stringify(tail)).not.toMatch(/D3_(SLIDE|PAGE)_2/)
}, 15000)

it("does not promote partial PDF coverage to a full review", async () => {
  const { docs } = unscanned("long.pdf", visualPdf(501))
  await expect(docs.review!(signal)).rejects.toThrow("未能核对全部正文")
  await expect(docs.read({ position: 1, op: "page", page: 0 }, signal)).rejects.toThrow()
}, 30000)

it("opens physical PDF pages independently of sparse candidate ordinals and empty text", async () => {
  const masked = (text: string) => " ".repeat(text.length)
  const mixed = Buffer.from(visualPdf(3).toString("latin1")
    .replace("1 0 0 rg 20 20 100 100 re f", masked)
    .replace(/BT [^\n]+D3_PAGE_2[^\n]+/, masked), "latin1")
  const { docs, structure, image } = unscanned("pages.pdf", mixed)
  const page = async (page: number) =>
    JSON.parse((await docs.read({ op: "page", position: 1, page }, signal)).text)
  const summary = await structure()
  expect(summary).toMatchObject({ pageCount: 3, pagesWithText: 2, indexedRenderablePageCount: 2 })
  expect((await docs.review!(signal))[0].coverage)
    .toEqual({ pageCount: 3, indexedPageCount: 3, pagesWithText: 2 })
  expect(summary.warnings.filter((note: string) => note.includes("不可见"))).toHaveLength(1)
  expect((await page(1)).records).toMatchObject([{ text: "D3_PAGE_1" }])
  expect(await page(2)).toMatchObject({ records: [], page: 2, end: true })
  expect(await page(0)).toMatchObject({ records: [{ text: "D3_PAGE_3" }], page: 3 })
  const view = await docs.read({ op: "image", position: 1, page: 1 }, signal)
  expect(view.image).toContain("image/webp")
  expect(JSON.parse(view.text)).toMatchObject({ page: 1, pageCount: 3 })
  expect(JSON.parse(view.text)).not.toHaveProperty("figureId")
  expect((await structure()).records[0].status).toBe("unchecked")
  expect(JSON.parse((await image(1)).text).location).toContain("第 2 页")
  for (const n of [-1, 0.5, 4]) await expect(page(n)).rejects.toThrow()
  await expect(docs.read({ op: "image", position: 1, page: 1, figureId: 1 }, signal)).rejects.toThrow()
  const text = unscanned("pages.pdf", mixed, false)
  await expect(text.docs.read({ op: "image", position: 1, page: 0 }, signal)).rejects.toThrow()
  expect(text.load).not.toHaveBeenCalled()
}, 20000)

it("does not infer a PDF image count and can render page 33", async () => {
  const { structure, image } = unscanned("pages.pdf", visualPdf(33, true))
  expect(await structure()).toMatchObject({
    originalImageCount: null, indexedRenderablePageCount: 33, partial: false
  })
  expect(JSON.parse((await image(33)).text).location).toContain("第 33 页")
}, 15000)

it("distinguishes text-only sheets from a missing drawing tree", async () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["text"]]), "Sheet")
  const plain = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" })
  expect((await unscanned("book.xlsx", plain).structure()).originalImageCount).toBe(0)
  const malformed = new AdmZip(visualXlsx(await png("blue")))
  for (const entry of malformed.getEntries())
    if (/^xl\/(?:drawings|media)\//.test(entry.entryName)) malformed.deleteFile(entry)
  await expect(unscanned("drawing.xlsx", malformed.toBuffer()).structure()).rejects.toThrow("无法核实")
})

it("returns both drawings when a second caption on the first repeats the next drawing's number", async () => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("Row 1", "图 1 属性")
    .replace("</w:p>", "</w:p><w:p><w:r><w:t>图 3 说明甲</w:t></w:r></w:p>")
    .replace("Row 2", "图 3 说明乙")))
  const { structure, load } = unscanned("conflict.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({
    matchCount: 2, ambiguous: true, records: [
      { figureId: 1, caption: "图 3 说明甲", ambiguous: true },
      { figureId: 2, caption: "图 3 说明乙", ambiguous: true }
    ]
  })
  expect(await structure("图1")).toMatchObject({
    matchCount: 1, ambiguous: true, records: [{ figureId: 1, caption: "图 1 属性" }]
  })
  expect((await structure()).records[0].captions).toEqual(["图 1 属性", "图 3 说明甲"])
  expect(load).toHaveBeenCalledTimes(1)
})

it("matches each same-paragraph caption once per object, including repeated numbers", async () => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("Row 1", "图 3 甲、图 4－1 乙")
    .replace("Row 2", "图 30 首 图30 末")))
  const { structure } = unscanned("multi.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({
    matchCount: 1, ambiguous: true, records: [{ figureId: 1 }]
  })
  expect(await structure("图 4-1")).toMatchObject({
    matchCount: 1, ambiguous: true, records: [{ figureId: 1, caption: "图 4－1 乙" }]
  })
  expect(await structure("图 4")).toMatchObject({ matchCount: 0, ambiguous: true })
  expect(await structure("图 30")).toMatchObject({
    matchCount: 1, ambiguous: true, records: [{ figureId: 2, captions: ["图 30 首", "图30 末"] }]
  })
})

it.each([".", "．"])("recognizes a caption delimiter %s without shortening subnumbers", async dot => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue"), await png("green")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("Row 1", "图 3" + dot + " 红")
    .replace("Row 2", "图 3 蓝")
    .replace("Row 3", "图 3" + dot + "1 绿")))
  const { structure } = unscanned("dot.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({
    matchCount: 2, ambiguous: true, records: [{ figureId: 1 }, { figureId: 2 }]
  })
})

it("reports an unknown total for rich data outside the XLSX drawing tree", async () => {
  const zip = new AdmZip(visualXlsx(await png("red")))
  zip.addFile("xl/richData/rdrichvalue.xml", Buffer.from("<rvData/>"))
  expect(await unscanned("rich.xlsx", zip.toBuffer()).structure()).toMatchObject({
    originalImageCount: null, uniqueResourceCount: null, indexedImageCount: 1
  })
})

it("indexes only public XLSX cells and preserves unavailable slots before visible images", async () => {
  const { docs, image, structure } = unscanned("mixed.xlsx", await mixedWorkbook())
  const tail = await docs.read(endRequest, signal)
  expect(tail.text).toContain("PUBLIC_TAIL")
  expect(tail.text).not.toContain("SECRET_")
  expect((await structure()).records.map((row: { status: string }) => row.status))
    .toEqual(["unavailable", "unavailable", "unavailable", "unchecked"])
  for (const n of [1, 2, 3]) expect((await image(n)).image).toBeUndefined()
  const blue = await image(4)
  const pixel = await sharp(Buffer.from(blue.image!.split(",")[1], "base64")).raw().toBuffer()
  expect(pixel[2]).toBeGreaterThan(pixel[0])
})

it.each(["1", "true", "0", "false"])("checks XLSX picture and group hidden=%s", async hidden => {
  for (const group of [true, false]) {
    const zip = new AdmZip(visualXlsx(await png("red")))
    const part = "xl/drawings/drawing1.xml"
    const props = '<xdr:cNvPr id="2" name="pic" hidden="' + hidden + '"/>'
    const xml = zip.readAsText(part)
    zip.updateFile(part, Buffer.from(group
      ? xml.replace("<xdr:pic>", "<xdr:grpSp><xdr:nvGrpSpPr>" + props + "</xdr:nvGrpSpPr><xdr:pic>")
        .replace("</xdr:pic>", "</xdr:pic></xdr:grpSp>")
      : xml.replace("<xdr:pic>", "<xdr:pic><xdr:nvPicPr>" + props + "</xdr:nvPicPr>")))
    const { structure, image } = unscanned("private.xlsx", zip.toBuffer())
    if (hidden === "1" || hidden === "true") {
      expect((await structure()).records[0]).toMatchObject({ status: "unavailable" })
      const result = await image(1)
      expect(result.image).toBeUndefined()
      expect(result.text).toContain("隐藏")
    } else expect((await image(1)).image).toBeTruthy()
  }
})

it.each(["styled", "plain", "clipped", "separated"])(
  "checks a standalone caption above the first drawing (%s)", async kind => {
    const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
    const part = "word/document.xml"
    const caption = (label: string) => "<w:p>" +
      (kind === "styled" ? '<w:pPr><w:pStyle w:val="Caption"/></w:pPr>' : "") +
      "<w:r><w:t>" + label + "</w:t></w:r></w:p>"
    const above = kind === "clipped" ? "图" + " ".repeat(170) + "3 红色" : "图 3 红色"
    zip.updateFile(part, Buffer.from(zip.readAsText(part)
      .replace(/<\/?w:(?:tbl|tr|tc)>/gu, "")
      .replace(/<w:t>Row [12]<\/w:t>/gu, "")
      .replace("<w:body>", "<w:body>" + caption(above) + (kind === "separated" ? caption("普通段落") : ""))
      .replace("</w:body>", caption("图 3 蓝色") + "</w:body>")))
    const { structure } = unscanned("above.docx", zip.toBuffer())
    const result = await structure("图 3")
    if (kind === "separated") {
      expect(result).toMatchObject({ ambiguous: false, matchCount: 1, records: [{ figureId: 2 }] })
    } else if (kind === "clipped") {
      expect(result).toMatchObject({ ambiguous: true })
    } else {
      expect(result).toMatchObject({ ambiguous: true, matchCount: 2, records: [
        { figureId: 1, caption: "图 3 红色" }, { figureId: 2, caption: "图 3 蓝色" }
      ] })
    }
  }
)

it.each(["line break", "paragraph", "trailing prose", "trailing caption"])("keeps both neighbours of a caption across a %s", async kind => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace(/<\/?w:(?:tbl|tr|tc)>/gu, "")
    .replace("<w:t>Row 1</w:t>", "")
    .replace(/<\/w:drawing>(?=<\/w:r><\/w:p><\/w:body>)/u, "</w:drawing>" +
      (kind === "trailing prose" ? "<w:br/><w:t>After</w:t>"
        : kind === "trailing caption" ? "<w:br/><w:t>图 4 蓝色</w:t>" : ""))
    .replace("<w:t>Row 2</w:t>", "<w:t>图 3 红色</w:t>" +
      (kind === "line break" ? "<w:br/>" : "</w:r></w:p><w:p><w:r>"))))
  const { structure } = unscanned("between.docx", zip.toBuffer())
  if (kind === "trailing caption")
    expect(await structure("图 4")).toMatchObject({ matchCount: 1, ambiguous: true })
  expect(await structure("图 3")).toMatchObject({
    ambiguous: true, matchCount: 2, records: [
      { figureId: 1, ambiguous: true }, { figureId: 2, ambiguous: true }
    ]
  })
})

it.each(["indent", "gap", "split run", "line heading"])("does not assume uniqueness after a long %s", async kind => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  const pad = " ".repeat(170)
  const label = kind === "line heading" ? "标题</w:t><w:br/><w:t>图 3 红"
    : kind === "gap" ? "图" + pad + "3 红"
    : pad + (kind === "indent" ? "" : "</w:t><w:tab/><w:t>") + "图 3 红"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("<w:t>Row 1", '<w:t xml:space="preserve">' + label)
    .replace("Row 2", "图 3 蓝")))
  const { structure } = unscanned("indented.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({
    ambiguous: true, matchCount: kind === "gap" ? 1 : 2
  })
})

it.each(["2 个样本", "-1 项说明", "－1 项说明"])("does not join a number across a drawing: %s", async after => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("Row 1", "图</w:t><w:t> 3")
    .replace("</w:drawing>", "</w:drawing><w:t>" + after + "</w:t>")
    .replace("Row 2", "图 3 蓝色")))
  const { structure, docs } = unscanned("boundary.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({ matchCount: 2, ambiguous: true })
  expect(await structure("图 32")).toMatchObject({ matchCount: 0 })
  expect(await structure("图 3-1")).toMatchObject({ matchCount: 0 })
  const read = await docs.read({ position: 1, op: "range", range: [1, 1] }, signal)
  expect(read.text).toContain(after)
  expect(read.text).not.toContain("图 3" + after)
})

it.each([128, 160, 161, 1024])("does not infer uniqueness beyond %i characters", async length => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("Row 1", "x".repeat(length) + "</w:t><w:br/><w:t>图 3 红")
    .replace("Row 2", "图 3 蓝")))
  const { structure } = unscanned("continuation.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({ ambiguous: true })
})

it("keeps structure bounded without asserting uniqueness past a clipped caption prefix", async () => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("Row 1", "图 1 " + "甲".repeat(20000) + " 图 3 隐藏候选")
    .replace("Row 2", "图 3 说明乙")))
  const { structure } = unscanned("long-caption.docx", zip.toBuffer())
  expect(await structure("图 3")).toMatchObject({ ambiguous: true })
  expect((await structure()).records[0].caption.length).toBeLessThan(160)
})

it("answers text queries on scans without inventing a failed read or missing keyword", async () => {
  const scan = Buffer.from(visualPdf(2, true).toString("latin1")
    .replace(/BT [^\n]+D3_PAGE_[12][^\n]+/g, line => " ".repeat(line.length)), "latin1")
  const { docs } = unscanned("scan.pdf", scan)
  for (const args of [{ op: "search" as const, query: "needle" }, { op: "directory" as const },
    { op: "range" as const, range: [1, 2] as [number, number] }]) {
    const result = JSON.parse((await docs.read({ ...args, position: 1 }, signal)).text)
    expect(result).toMatchObject({ pagesWithText: 0, records: [], end: true })
    expect(result.note).toContain("未提取到可检索文字")
    expect(result.note).not.toContain("view_attachment_image")
  }
})

it("uses the same multilingual labels for Word matching, grouping and counting", async () => {
  const zip = new AdmZip(visualDocx([await png("red"), await png("blue"), await png("green")]))
  const part = "word/document.xml"
  zip.updateFile(part, Buffer.from(zip.readAsText(part)
    .replace("Row 1", "Figure 2.1 Results").replace("Row 2", "图一 结构").replace("Row 3", "Illustration A Red")))
  const { structure } = unscanned("multilingual.docx", zip.toBuffer())
  expect((await structure()).wordImages.distinctCaptionNumberCount).toBe(3)
  for (const [i, query] of ["Fig. 2．1","圖一","illustration A"].entries())
    expect(await structure(query)).toMatchObject({matchCount:1,records:[{figureId:i+1}]})
  expect((await structure("Fig 2")).matchCount).toBe(0)
})
