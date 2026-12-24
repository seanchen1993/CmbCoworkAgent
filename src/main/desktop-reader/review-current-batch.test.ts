import { describe, expect, it } from "vitest"
import type { FileAttachment } from "../../shared/file-attachment"
import { activeReview, reviewCurrentBatch } from "./review-pages"

describe("mixed review with short direct text and long automatic documents", () => {
  const tools = [{ position: 2, name: "long.txt" }]
  const short: FileAttachment = {
    filename: "short.txt", filePath: "", content: "a", mimeType: "text/plain", size: 1,
    selection: { entry: "ordinary", text: "auto", figures: [] },
    truncated: false, deferredDelivery: "batch"
  }
  const long = { ...short, filename: "long.txt", onDemand: true as const, inlineKey: "key", content: "" }
  const select = (question: string, first: FileAttachment = short) =>
    reviewCurrentBatch(tools, activeReview(question, true, tools)!, true, [first, long])
  it("keeps prior files addressable without silently expanding a current review", () => {
    const previous = { position: 3, name: "earlier.docx", batch: 1, unscanned: true }
    const files = [...tools, previous]
    expect(activeReview("前面附件的内容和本次有什么区别", true, files)).toBeUndefined()
    expect(activeReview("请核对上一轮附件 1 全文", true, files)).toBeUndefined()
    expect(reviewCurrentBatch(files, { kind: "all" }, false, [short, long])).toEqual(tools)
    expect(reviewCurrentBatch(files, { kind: "name", name: previous.name }, false)).toEqual([previous])
    expect(() => reviewCurrentBatch([...files, { ...previous, position: 4 }],
      { kind: "name", name: previous.name }, false)).toThrow("编号")
  })

  it("includes direct Bot text only in the current batch, never as a tool", () => {
    const bot = { ...short, deferredDelivery: undefined, botDocumentVersion: 2 as const }
    const directory = { ...bot, filename: "long.txt", content: "", onDemand: true as const }
    expect(reviewCurrentBatch(tools, { kind: "all" }, true, [bot, directory])).toEqual(tools)
    const image = { ...short, deferredDelivery: undefined, botInputId: "snapshot",
      filename: "screenshot.png", mimeType: "image/png", content: "" }
    expect(reviewCurrentBatch(tools, { kind: "all" }, true, [image, directory])).toEqual(tools)
    expect(() => reviewCurrentBatch(tools, { kind: "all" }, true,
      [{ ...image, fileInfoOnly: true }, directory])).toThrow()
    expect(() => reviewCurrentBatch(tools, { kind: "all" }, true)).toThrow()
  })
  it("resolves visible names for new direct, directory and follow-up reads only", () => {
    const name = "\u200elong.txt"
    const question = "通读 long.txt"
    const first = { position: 1, name, unscanned: true }
    const both = [first, { ...tools[0], unscanned: true }]
    for (const attached of [true, false]) {
      const target = activeReview(question, attached, [first])!
      expect(target).toEqual({ kind: "name", name: "long.txt" })
      expect(reviewCurrentBatch([first], target, false)).toEqual([first])
      const current = attached ? [{ ...long, filename: name }, long] : undefined
      expect(() => reviewCurrentBatch(both, target, false, current)).toThrow("指定")
      expect(reviewCurrentBatch(both, { kind: "number", position: 1 }, false, current)).toEqual([first])
    }
    expect(activeReview(question, false, [{ name }])).toBeUndefined()
    expect(() => select(question, { ...short, filename: name })).toThrow("指定")
    expect(() => select(question, {
      ...short, filename: name, deferredDelivery: undefined, botDocumentVersion: 2
    })).toThrow("指定")
  })

  it("sweeps only the missing material, preserving the original positions", () => {
    expect(select("请逐段核对所有附件")).toEqual(tools)
    expect(select("请全文核对附件 1")).toEqual([])
    expect(select("核对附件 2 全文")).toEqual(tools)
    expect(select("通读 short.txt")).toEqual([])
    expect(() => select("通读 long.txt", { ...short, filename: "long.txt" })).toThrow("指定")
  })
  it("cannot treat a historical, incomplete, unsigned or metadata-only entry as direct", () => {
    for (const extra of [{ fileInfoOnly: true as const }, { truncated: true },
      { deferredDelivery: undefined }, { content: "" }])
      expect(() => select("请逐段核对所有附件", { ...short, ...extra })).toThrow("原件")
    expect(() => reviewCurrentBatch(tools, { kind: "all" }, true)).toThrow("原件")
  })
})
