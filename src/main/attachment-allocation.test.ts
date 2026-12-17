import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { allocateAttachmentText, fitDocumentExcerpt } from "./attachment-allocation"
import { DraftTextCandidates } from "./draft-text-candidates"
import { PendingDocumentPreviews, snapshotDocuments } from "./sent-document"
import { FileJobManager, type PreparedFileJob } from "./file-job-manager"
import type { FileAttachment } from "../shared/file-attachment"

function doc(id: string, text: string): FileAttachment {
  return { filename: "同名.txt", content: text, size: text.length, filePath: "", mimeType: "text/plain",
    attachmentId: id, truncated: false, textSource: { firstAuthorOffset: 0 }, fairText: true }
}
const long = doc("a", "a".repeat(89_999) + "尾")
const short = doc("c", "c".repeat(2_000))
const seal = (file: FileAttachment) => createHmac("sha256", "test")
  .update(JSON.stringify([file.attachmentId, file.draftTextToken, file.content, file.textSource]))
  .digest("hex")
const lengths = (files: FileAttachment[]) => files.map(file => file.content.length)

describe("D4.1 draft allocation", () => {
  it("bounds the main-process handoff and preserves every fallback in a large selection", () => {
    const pending = new PendingDocumentPreviews()
    const tiny = new PendingDocumentPreviews(96_000)
    const originals = Array.from({ length: 5 }, (_, i) => doc(String(i), "文".repeat(96_000)))
    const files = originals.map((file, index) => ({
      ...file, content: "文", previewTextKey: String(index), sourceSeal: seal(file), truncated: true
    }))
    files.forEach((file, i) => {
      pending.remember(8, file, originals[i])
      tiny.remember(8, file, originals[i])
    })
    const lookup = (file: FileAttachment) => file.sourceSeal!
    expect(tiny.take(8, files[0], lookup)).toBeUndefined()
    expect(tiny.take(8, files[4], lookup)?.content).toHaveLength(96_000)
    const documents = snapshotDocuments({ files, userText: "", allowTextOnly: false },
      file => pending.take(8, file, lookup))
    expect(documents.map(item => item?.file.content.length)).toEqual([96_000, 96_000, 96_000, 1, 1])
    expect(documents.map(item => item?.file.truncated)).toEqual([false, false, false, true, true])
  })

  for (const order of ["long", "short"] as const) {
    for (const mode of ["parallel", "serial", "split"] as const) {
      it(`recovers short-file slack with ${order} first, ${mode}`, async () => {
        const jobs = new FileJobManager()
        const store = new DraftTextCandidates()
        const initial = { count: 0, bytes: 0, chars: 0, images: 0 }
        const input = order === "long" ? [long, short] : [short, long]
        const tasks: PreparedFileJob[] = input.map(file => ({
          item: { attachmentId: file.attachmentId!, attempt: 1,
            source: { kind: "bytes", filename: file.filename, size: file.size } },
          size: file.size, handoffScope: "draft", assertCurrent: () => undefined, textBudget: () => 96_000,
          async run(_bytes, max) { expect(max).toBe(96_000); return file },
          previewText: (candidate, max) => store.preview(1, "draft", candidate, max, seal),
          async rollback() { throw new Error("unexpected rollback") }
        }))
        const preview: FileAttachment[] = []
        for (const batch of mode === "split" ? [[tasks[0]], [tasks[1]]] : [tasks]) {
          const tickets = jobs.reserve(1, "draft", batch, { ...initial, chars: lengths(preview).reduce((a, b) => a + b, 0) })
          await Promise.all(tickets.map(ticket => jobs.activate(1, ticket)))
          if (mode === "parallel") preview.push(...await Promise.all(tickets.map(t => jobs.run(1, t))))
          else for (const t of tickets) preview.push(await jobs.run(1, t))
          await jobs.acceptJobs(1, tickets)
        }
        expect(lengths(preview).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(96_000)
        expect(lengths(store.allocate(1, "draft", preview, 12_000, seal))).toEqual(
          order === "long" ? [10_000, 2_000] : [2_000, 10_000])
        const projected = store.allocate(1, "draft", preview, 96_000, seal)
        expect(projected.map(file => file.content)).toEqual(input.map(file => file.content))
        for (const file of projected) {
          expect(file.truncated).toBe(false)
          expect(file.draftTextToken).toBeUndefined()
          expect(file.sourceSeal).toBe(seal(file))
        }
        for (const file of preview) store.release(1, file.draftTextToken!)
        expect(store.count).toBe(0)
      })
    }
  }

  it("reserves immutable legacy bytes, recycles capacity and distributes odd units by ID", () => {
    const second = { ...long, attachmentId: "b" }
    expect(lengths(allocateAttachmentText([long, second, short], 96_000))).toEqual([47_000, 47_000, 2_000])
    expect(lengths(allocateAttachmentText([long, doc("b", "x"), doc("c", "large")], 5)))
      .toEqual([2, 1, 2])
    expect(lengths(allocateAttachmentText([long, second, doc("c", "xxx")], 13))).toEqual([5, 5, 3])
    const fixed = { ...short, fairText: undefined }
    expect(lengths(allocateAttachmentText([second, fixed, long], 2_005))).toEqual([2, 2000, 3])
    expect(() => allocateAttachmentText([fixed], 100)).toThrow("超过")
    expect(lengths(allocateAttachmentText(Array.from({ length: 256 }, (_, i) => ({
      ...long, attachmentId: String(i)
    })), 96_000))).toEqual(Array(256).fill(375))
  })

  it("returns rounded shares to the smallest complete prefix, regardless of order", () => {
    const a = doc("a", "xx"), b = doc("b", "z".repeat(20)), c = doc("c", "🙂🙂")
    for (const [limit, expected] of [[4, [1, 1, 2]], [5, [2, 1, 2]], [10, [2, 4, 4]]] as const) {
      expect(lengths(allocateAttachmentText([a, b, c], limit))).toEqual(expected)
      expect(lengths(allocateAttachmentText([c, b, a], limit)).reverse()).toEqual(expected)
    }
    const chart = { ...doc("c", "[FIG]abcd"), figureAnchors: [{ index: 0, start: 0, end: 5 }] }
    expect(lengths(allocateAttachmentText([a, b, chart], 14))).toEqual([2, 6, 6])
  })

  it("reclaims only generated markers and can still preview the same candidate for vision", () => {
    const chart = { ...doc("c", "【图 1】原文【图 1】"), embeddedImageCount: 1,
      figureAnchors: [{ index: 0, start: 0, end: 5 }], textSource: { firstAuthorOffset: 5 } }
    const store = new DraftTextCandidates()
    const card = store.preview(1, "draft", chart, 6, seal)
    const [text] = store.allocate(1, "draft", [card], 7, seal, true, true)
    expect(text).toMatchObject({ content: "原文【图 1】", figureAnchors: [],
      embeddedImageCount: 1, textSource: { firstAuthorOffset: 0 }, truncated: false })
    expect(text.sourceSeal).toBe(seal(text))
    expect(text.previewFigureOffsets).toBeUndefined()
    const [sent] = store.allocate(1, "draft", [card], 7, seal, false, true)
    expect(sent.content).toBe(text.content)
    expect(sent.previewFigureOffsets).toEqual([[0, 0]])
    const [vision] = store.allocate(1, "draft", [card], 12, seal)
    expect(vision.content).toBe(chart.content)
    expect(vision.figureAnchors).toEqual(chart.figureAnchors)
  })

  it("keeps positions only for parser figures in a clipped text-only prefix", () => {
    const original = { ...doc("c", "🙂【图 1】【图 2】中间【图 3】末尾"), embeddedImageCount: 3,
      figureAnchors: [{ index: 0, start: 2, end: 7 }, { index: 1, start: 7, end: 12 },
        { index: 2, start: 14, end: 19 }] }
    const store = new DraftTextCandidates()
    const draft = store.preview(1, "draft", original, 3, seal)
    const [sent] = store.allocate(1, "draft", [draft], 3, seal, false, true)
    expect(sent).toMatchObject({ content: "🙂中", truncated: true, figureAnchors: [],
      previewFigureOffsets: [[0, 2], [1, 2]] })
  })

  it("keeps full characters and complete anchors, including an indivisible next unit", () => {
    const figure = { ...doc("a", "[FIG]文"), figureAnchors: [{ index: 1, start: 0, end: 5 }],
      textSource: { firstAuthorOffset: 5 } }
    const emoji = doc("b", "🙂🙂")
    expect(lengths(allocateAttachmentText([figure, emoji], 1))).toEqual([0, 0])
    expect(lengths(allocateAttachmentText([figure, emoji], 2))).toEqual([0, 2])
    const pair = allocateAttachmentText([figure, emoji], 9)
    expect(lengths(pair)).toEqual([5, 4])
    expect(pair[0].textSource?.firstAuthorOffset).toBeNull()
    expect(pair[0].figureAnchors).toEqual(figure.figureAnchors)
    expect(allocateAttachmentText([figure], 0)[0].figureAnchors).toEqual([])
    expect(allocateAttachmentText([figure], 6)[0]).toBe(figure)
  })

  it("only warns about unplaced figures after allocation and keeps parser warnings", () => {
    const file = { ...doc("report", "文".repeat(60_000) + "[FIG]"), visualNotice: "有不支持的图片",
      figureAnchors: [{ index: 0, start: 60_000, end: 60_005 }] }
    const store = new DraftTextCandidates()
    const card = store.preview(1, "draft", file, 48_000, seal)
    expect(card.visualNotice).toBe(file.visualNotice)
    const bot = { ...file, botInputId: "retained" }
    expect(fitDocumentExcerpt(bot, 48_000, "preview").visualNotice).toBe(file.visualNotice)
    const small = doc("other", "短文")
    const other = store.preview(1, "draft", small, 48_000, seal)
    for (const result of [store.allocate(1, "draft", [card, other], 96_000, seal),
      allocateAttachmentText([bot, small], 96_000)]) {
      expect(result[0].visualNotice).toBe(file.visualNotice)
      expect(result[0].figureAnchors).toEqual(file.figureAnchors)
      expect(result[0].truncated).toBe(false)
    }
    expect(store.allocate(1, "draft", [card], 48_000, seal)[0].visualNotice)
      .toContain("有不支持的图片 正文已截断，部分图片没有对应")
  })

  it("releases both entry count and capacity over ten remove and re-add cycles", () => {
    const store = new DraftTextCandidates(long.content.length)
    for (let i = 0; i < 10; i++) {
      const file = store.preview(1, "draft", long, 2, seal)
      expect(store.count).toBe(1)
      expect(store.allocate(1, "draft", [file], 96_000, seal)[0].content).toBe(long.content)
      store.release(1, file.draftTextToken!)
      expect(store.count).toBe(0)
    }
  })

  it("rejects cross-window, duplicate, stale and forged candidate references", () => {
    const store = new DraftTextCandidates()
    const file = store.preview(1, "draft", long, 0, seal)
    expect(file.content).toBe("")
    expect(file.truncated).toBe(true)
    expect(() => store.allocate(2, "draft", [file], 8, seal)).toThrow("来源")
    expect(() => store.allocate(1, "other", [file], 8, seal)).toThrow("来源")
    expect(() => store.allocate(1, "draft", [file, file], 8, seal)).toThrow("来源")
    for (const fake of [{ attachmentId: "b" }, { content: "forged" }, { draftTextToken: "x" }])
      expect(() => store.allocate(1, "draft", [{ ...file, ...fake }], 8, seal)).toThrow("来源")
    store.release(2, file.draftTextToken!)
    const preview = store.allocate(1, "draft", [file], 8, seal, true)
    expect(preview[0].draftTextToken).toBe(file.draftTextToken)
    expect(lengths(store.allocate(1, "draft", preview, 500, seal))).toEqual([500])
    store.clearOwner(1)
    expect(store.count).toBe(0)
  })

  it("falls back to authenticated previews on pressure, expiry and cold restore", () => {
    const store = new DraftTextCandidates(90_000)
    const a = store.preview(1, "draft", long, 3, seal)
    const b = store.preview(1, "draft", short, 4, seal)
    expect(store.count).toBe(1)
    expect(lengths(store.allocate(1, "draft", [a, b], 96_000, seal))).toEqual([90_000, 4])
    store.expire(Number.MAX_SAFE_INTEGER)
    expect(store.count).toBe(0)
    for (const cache of [store, new DraftTextCandidates()]) {
      const result = cache.allocate(1, "draft", [a, b], 96_000, seal)
      expect(lengths(result)).toEqual([3, 4])
      expect(result.every(file => file.truncated)).toBe(true)
    }
  })
})
