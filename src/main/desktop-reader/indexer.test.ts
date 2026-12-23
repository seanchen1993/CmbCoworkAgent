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
import { issueCitationSource, readCitation } from "./citations"
import { reviewInContext } from "../agent/document-chapters"
import { activeReview, requiresOriginal, reviewFiles, reviewTarget, reviewPageUnits } from "./review-pages"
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
  docs.reopen = async () => documentFixture("long.txt", Buffer.from(content))
  const source = issueCitationSource(docs)!
  source.include(1, hit.from, hit.number, true)
  const actual = await readCitation(docs.threadId, source.prefix + "1-2", vi.fn())
  expect(actual.text).toContain("A123")
  expect(actual.location).toContain("至")
})

it("charges replayed range results even without rebuilding the index", async () => {
  const docs = documentFixture("log.txt", Buffer.from("a".repeat(440 * 7)))
  const request = { position: 1, op: "range" as const, range: [1, 7] as [number, number] }
  for (let i = 0; i < 4; i++) await docs.read(request, signal)
  await expect(docs.read(request, signal)).rejects.toThrow("上限")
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

it("still reads slide 33 when the embedded image count is capped at 32", async () => {
  const bytes = visualPptx(await png("red"), 33)
  const docs = createInlineDocuments({
    threadId: "slides", modelId: "local", routeFingerprint: "route", source: "desktop",
    vision: false, assertCurrent: () => {},
    files: [{ position: 1, name: "slides.pptx", imageCount: 32, load: async () => bytes }]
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
      expect(launch.mock.calls.length - count).toBe(0)
      console.log("READER_BENCH", JSON.stringify({ length, cold, warm, search, review, group,
        indexes: launch.mock.calls.length - count, peakDeltaMiB: Math.round((peak - base) / 1048576) }))
    }
  } finally {
    clearInterval(timer)
  }
}, 120000)

it("reuses a verified parse across recipients but not a grant, revision, or changed input", async () => {
  const body = txt("immutable-source-18")
  const a = await indexDesktopDocuments([body], signal, true)
  const b = await indexDesktopDocuments([body], signal, true)
  expect(launch).toHaveBeenCalledTimes(1)
  expect(a.documents[0].revision).not.toBe(b.documents[0].revision)
  expect(a.commitment).toBe(b.commitment)
  const c = await indexDesktopDocuments([txt("updated-source-18")], signal, true)
  expect(launch).toHaveBeenCalledTimes(2)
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

it("scopes links to delivered passages, reopens the signed source, and rejects expired originals", async () => {
  const file = documentFixture("origin.txt", Buffer.from("START\nMIDDLE\nEND"))
  let removed = false
  file.reopen = vi.fn(async () => removed ? undefined : file)
  const issued = issueCitationSource(file)!
  const link = issued.prefix + "1-2"
  const read = (href: string, thread = file.threadId) => readCitation(thread, href, vi.fn())
  await expect(read(link)).rejects.toThrow()
  issued.include(1, 2, 2)
  await expect(read(link, "other")).rejects.toThrow()
  await expect(read(issued.prefix + "2-2")).rejects.toThrow()
  await expect(read(issued.prefix + "1-1")).rejects.toThrow()
  await expect(read(link + "/../")).rejects.toThrow()
  expect(file.reopen).not.toHaveBeenCalled()
  expect(await read(link)).toMatchObject({ text: "MIDDLE", name: "origin.txt", number: 2 })
  removed = true
  await expect(read(link)).rejects.toThrow()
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
