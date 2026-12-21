import { describe, expect, it, vi } from "vitest"
import { hasNarrowedAttachmentSelection } from "../shared/attachment-selection"
import { compileAttachmentMessageV2 } from "../shared/attachment-message-v2"
import { planAttachmentDelivery } from "../shared/attachment-delivery"
import type { FileAttachment } from "../shared/file-attachment"
import { DraftTextCandidates } from "./draft-text-candidates"
import { draftExcerpts } from "./draft-excerpts"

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
