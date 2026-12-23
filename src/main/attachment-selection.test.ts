import { describe, expect, it, vi } from "vitest"
import { MAX_DRAFT_PREVIEW_CHARS } from "./file-attachment-parser/protocol"
import { attachmentSelectionSchema, hasNarrowedAttachmentSelection } from "../shared/attachment-selection"
import { compileAttachmentMessageV2 } from "../shared/attachment-message-v2"
import { planAttachmentDelivery, summarizeAttachmentFiles } from "../shared/attachment-delivery"
import { draftDocumentParts } from "../shared/draft-document-parts"
import type { FileAttachment } from "../shared/file-attachment"
import { DraftTextCandidates } from "./draft-text-candidates"
import { draftExcerpts } from "./draft-excerpts"
import { PendingDocumentPreviews, readDocumentSnapshot, snapshotDocuments } from "./sent-document"

const report: FileAttachment = {
  filename: "report.docx", filePath: "private", attachmentId: "file", size: 30,
  mimeType: "application/docx", truncated: false, content: "头🙂【图 1】中【图 2】尾【图 1】",
  textSource: { firstAuthorOffset: 0 }, selectionEntry: "project",
  embeddedImageCount: 2, figureAnchors: [
    { index: 0, start: 3, end: 8 }, { index: 1, start: 9, end: 14 }
  ],
  embeddedImages: ["red", "blue"].map(id => ({ id, filename: id, width: 1, height: 1 }))
}
const seal = (file: FileAttachment) => JSON.stringify([file.content, file.draftTextToken, file.selectionEntry])
const parts = [{ type: "attachment" as const, attachmentId: "file" }]

describe("basic attachment selections", () => {
  const jobs = new DraftTextCandidates()
  const draft = jobs.preview(3, "draft", report, 3, seal)
  const choose = (text: NonNullable<FileAttachment["selection"]>["text"], figures: number[] = []) =>
    ({ ...draft, selection: { entry: "project" as const, figures, text } })
  const send = (file: FileAttachment, budget = 100) =>
    jobs.allocate(3, "draft", [file], budget, seal)[0]

  it("bounds thread preview offsets separately from selection length and legacy Bot offsets", () => {
    const valid = (entry: string, start: number, end: number) =>
      attachmentSelectionSchema.safeParse({ entry, text: { start, end }, figures: [] }).success
    const last = MAX_DRAFT_PREVIEW_CHARS
    for (const entry of ["ordinary", "project", "feature"]) {
      expect(valid(entry, last - 96_000, last)).toBe(true)
      expect(valid(entry, last - 96_001, last)).toBe(false)
      expect(valid(entry, last, last + 1)).toBe(false)
    }
    for (const entry of ["bot-private", "bot-group", "bot-new"]) {
      expect(valid(entry, 95_999, 96_000)).toBe(true)
      expect(valid(entry, 96_000, 96_001)).toBe(false)
    }
    expect(() => send(choose({ start: 96_000, end: 96_001 }))).toThrow()
  })

  it("isolates explicit selections while keeping automatic and full coordinator turns unchanged", () => {
    const ordinary = [report, choose("auto"), choose("all", [1, 2])]
    expect(hasNarrowedAttachmentSelection(ordinary)).toBe(false)
    for (const selected of [
      choose("none", [2]), choose("tail"), choose("head"), choose({ start: 0, end: 3 })
    ]) {
      expect(hasNarrowedAttachmentSelection([...ordinary, selected])).toBe(true)
    }
  })

  it("defaults to prose and preserves literal author labels without attaching figures", () => {
    const projected = send(choose("auto"))
    expect(projected).toMatchObject({ content: "头🙂中尾【图 1】", filePath: "", embeddedImageCount: 0 })
    const compiled = compileAttachmentMessageV2(parts, [projected])
    expect(compiled.chatImages).toEqual([])
    expect(compiled.message).not.toContain("private")
    expect(compiled.message).toContain("头🙂中尾【图 1】")
  })

  it("keeps selected image positions independent of text and excludes other pixels", () => {
    const image = send(choose("none", [2]), 0)
    expect(image.content).toBe("")
    expect(image.textSource?.firstAuthorOffset).toBeNull()
    expect(image.embeddedImages?.map(item => item.id)).toEqual(["blue"])
    const endpoint = { capability: "text" as const, modelId: "text" }
    expect(() => planAttachmentDelivery([image], "read", endpoint)).toThrow("确认")
    expect(() => planAttachmentDelivery([image], "", endpoint, true)).toThrow("没有可发送")
    const selected = send(choose({ start: 8, end: 15 }, [2]))
    expect(selected.figureAnchors).toEqual([{ index: 0, start: 1, end: 6 }])
    const compiled = compileAttachmentMessageV2(parts, [selected])
    expect(compiled.message).toMatch(/中.*blue.*尾/u)
    expect(compiled.message).not.toMatch(/red|头|图 1/u)
  })

  it("requires every figure for explicit full-document delivery", () => {
    expect(() => send(choose("all", [2]))).toThrow("不一致")
    expect(() => send(choose("all"))).toThrow("不一致")
    expect(send(choose("all", [1, 2])).embeddedImages).toHaveLength(2)
  })

  it("keeps the original Word number on selected images without retaining other drawings in history", () => {
    const source: FileAttachment = {
      ...report,
      content: report.content.replace("【图 2】", "【图 4】"),
      wordDrawingOrder: [null, "EMF", "尺寸超限", null],
      embeddedImageSources: [0, 3]
    }
    const preview = jobs.preview(3, "draft", source, 3, seal)
    const selected = send({ ...preview, selection: { entry: "project", text: "none", figures: [2] } })
    expect(selected).toMatchObject({
      content: "", selectionLocation: "不含正文 · 图 4", wordDrawingOrder: source.wordDrawingOrder,
      documentFigureNumbers: [4], embeddedImageSources: [3], embeddedImages: [{ id: "blue" }]
    })
    const scope = planAttachmentDelivery([selected], "", { capability: "vision", modelId: "vision" })
    expect(summarizeAttachmentFiles([selected], scope)[0]).toMatchObject({
      selectionLocation: "不含正文 · 图 4", imageCount: 1
    })
    expect(() => send({ ...preview, selection: { entry: "project", text: "none", figures: [4] } }))
      .toThrow("不一致")
    const chosen: FileAttachment = {
      ...jobs.preview(3, "draft", source, 100, seal),
      selection: { entry: "project", text: "none", figures: [2] }
    }
    expect(() => send({ ...chosen, wordDrawingOrder: [null, "EMF"] })).toThrow("不一致")
    expect(() => send({ ...chosen, documentFigureNumbers: [1, 2] })).toThrow("不一致")

    const snapshots = snapshotDocuments({ files: [selected], userText: "", allowTextOnly: false })
    const query = { position: 0, filename: source.filename, parentAttachmentId: "blue" }
    const history = readDocumentSnapshot(JSON.parse(JSON.stringify(snapshots)), query)
    expect(history?.file).toEqual({
      filename: report.filename, mimeType: report.mimeType, size: report.size, filePath: "",
      content: "", truncated: true, documentFigureNumbers: [4], selectionLocation: "不含正文 · 图 4"
    })
    expect(readDocumentSnapshot(snapshots, { ...query, parentAttachmentId: "red" })).toBeNull()
    const prose = send({ ...preview, selection: { entry: "project", text: { start: 0, end: 3 }, figures: [] } })
    const restricted = snapshotDocuments({ files: [prose], userText: "", allowTextOnly: false })[0]!.file
    expect(restricted.wordDrawingOrder).toBeUndefined()
    expect(restricted.documentFigureNumbers).toBeUndefined()
  })

  it("reopens sent cards by their displayed name without carrying delivery proofs into history", () => {
    const filename = "memo\u202etxt.docx"
    const direct = { ...report, filename, deferredDelivery: "private-proof",
      embeddedImages: undefined, figureAnchors: undefined, content: "direct" }
    const visible = compileAttachmentMessageV2(parts, [direct]).displayMessage.slice("📎 ".length)
    expect(visible).toBe("memotxt.docx")
    const files = [direct, { ...direct, filename: visible, content: "other" },
      { ...direct, onDemand: true as const, content: "" }, { ...report, filename }]
    const saved = JSON.stringify(snapshotDocuments({ files, userText: "", allowTextOnly: false }))
    expect(saved).not.toContain("private-proof")
    const snapshots = JSON.parse(saved)
    const query = { position: 0, filename: visible }
    expect(readDocumentSnapshot(snapshots, query)?.file.content).toBe("direct")
    expect(readDocumentSnapshot(snapshots, { ...query, filename })?.file.content).toBe("direct")
    expect(readDocumentSnapshot(snapshots, { ...query, position: 1 })?.file.content).toBe("other")
    expect(readDocumentSnapshot(snapshots, { ...query, position: 2 })?.file.onDemand).toBe(true)
    expect(readDocumentSnapshot(snapshots, { ...query, filename: "other" })).toBeNull()
    expect(readDocumentSnapshot(snapshots, { ...query, parentAttachmentId: "red" })).toBeNull()
    const legacy = { ...query, position: 3, parentAttachmentId: "red" }
    expect(readDocumentSnapshot(snapshots, legacy)).toBeNull()
    expect(readDocumentSnapshot(snapshots, { ...legacy, filename })?.file.content).toBe(report.content)
  })

  it("recovers Word anchors in both the automatic preview and the text-only fallback", () => {
    const source: FileAttachment = {
      ...report, content: report.content.replace("【图 2】", "【图 4】"),
      wordDrawingOrder: [null, "EMF", "尺寸超限", null]
    }
    const pending = new PendingDocumentPreviews()
    const draft = jobs.preview(3, "draft", source, 3, seal)
    const [automatic] = jobs.allocate(3, "draft", [
      { ...draft, selection: { entry: "project", text: "auto", figures: [] } }
    ], 100, seal, false, false, pending, undefined, { threadId: "t", check: vi.fn() })
    const inputs = { files: [automatic], userText: "", allowTextOnly: false }
    const snapshots = snapshotDocuments(inputs, file => pending.take(3, file, seal))
    const local = readDocumentSnapshot(snapshots, { position: 0, filename: report.filename })!.file
    expect(local.wordDrawingOrder).toEqual(source.wordDrawingOrder)
    expect(draftDocumentParts(local, 2).parts).toEqual(["头🙂", 0, "中", 1, "尾【图 1】"])

    const [selected] = jobs.allocate(3, "draft", [
      { ...draft, selection: { entry: "project", text: { start: 8, end: 15 }, figures: [2] } }
    ], 100, seal, false, true)
    expect(selected).toMatchObject({ content: "中尾", previewFigureOffsets: [[0, 1]] })
    const fallback = snapshotDocuments({ ...inputs, files: [selected] })[0]!.file
    expect(fallback.content).toBe("中【图 4】尾")
    expect(draftDocumentParts(fallback, 1).parts).toEqual(["中", 0, "尾"])
  })

  it("uses a verified compact selection in presentation only for a document without gaps", () => {
    const selected = send(choose("none", [2]))
    expect(selected.documentFigureNumbers).toBeUndefined()
    const snapshot = snapshotDocuments({ files: [selected], userText: "", allowTextOnly: false })
    expect(snapshot[0]?.file.documentFigureNumbers).toEqual([2])
  })

  it("retains A2 delivery only for a verified image-only document", () => {
    const pure = jobs.preview(3, "draft", { ...report, content: "【图 1】【图 2】",
      textSource: { firstAuthorOffset: null }, figureAnchors: [
        { index: 0, start: 0, end: 5 }, { index: 1, start: 5, end: 10 }
      ] }, 10, seal)
    const projected = send({ ...choose("auto", [1, 2]), ...pure })
    expect(compileAttachmentMessageV2(parts, [projected]).chatImages).toHaveLength(2)
    expect(() => planAttachmentDelivery([projected], "read", {
      modelId: "plain", capability: "text"
    })).toThrow("确认")
    expect(() => send({ ...choose("auto", [1, 2]), ...pure, truncated: true })).toThrow()
  })

  it("refuses unavailable ranges, split code points, split anchors and over-budget direct sends", () => {
    for (const file of [
      choose({ start: 2, end: 3 }), choose({ start: 3, end: 5 }),
      choose({ start: 0, end: 90 }), choose("none", [3]), choose("none", [2, 1]),
      choose("none", [1, 1]), choose("none"), choose("tail"), choose({ start: 0, end: 3 }, [1]),
      choose("auto", [1]),
      { ...choose("auto"), selectionEntry: undefined }, draft
    ]) expect(() => send(file)).toThrow()
    expect(() => send(choose("all", [1, 2]), 2)).toThrow("超过")
    expect(() => send(choose({ start: 0, end: 3 }), 2)).toThrow("超过")
    try {
      vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "ordinary, project")
      expect(() => send(choose("auto"))).toThrow("不支持")
    } finally { vi.unstubAllEnvs() }
  })

  it("reserves the verified tail before allocating automatic text and expires without fallback", () => {
    const another = jobs.preview(3, "draft", { ...report, attachmentId: "other" }, 3, seal)
    const ticket = { token: crypto.randomUUID(), attachmentId: "file", attempt: 1 }
    draftExcerpts.remember({ owner: 3, authority: "project", draft: "draft", ticket, entry: "project",
      assertCurrent: () => undefined }, draft, { sha256: "f".repeat(64), parserVersion: 1,
      tail: { text: "最后一行", location: "第 100 行" } })
    try {
      const files = jobs.allocate(3, "draft", [
        { ...choose("auto"), ...another }, choose("tail")
      ], 5, seal)
      expect(files.map(file => file.content)).toEqual(["头", "最后一行"])
      expect(files[1].selectionLocation).toContain("第 100 行")
      expect(() => send(choose("tail"), 3)).toThrow("超过")
    } finally { draftExcerpts.releaseDocument(3, ticket) }
    expect(() => send(choose("tail"))).toThrow("失效")
  })
})
