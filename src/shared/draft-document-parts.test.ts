import { describe, expect, it } from "vitest"
import { draftDocumentParts, draftTableRows } from "./draft-document-parts"

describe("draft document body", () => {
  it("keeps authored lookalikes, surrogate pairs and the source order of drawing anchors", () => {
    const content = "🍐【图 1】\n开头【图 2】表格【图 1】结尾"
    const second = content.indexOf("【图 2】")
    const first = content.lastIndexOf("【图 1】")
    const figureAnchors = [
      { index: 1, start: second, end: second + 5 },
      { index: 0, start: first, end: first + 5 }
    ]
    expect(draftDocumentParts({ content, figureAnchors }, 3)).toEqual({
      parts: ["🍐【图 1】\n开头", 1, "表格", 0, "结尾"],
      unplaced: [2]
    })
  })

  it("never consumes text on missing, duplicate, overlapping or stale coordinates", () => {
    const content = "【图 1】【图 1】真实的文字"
    const figureAnchors = [
      { index: 0, start: 0, end: 5 },
      { index: 1, start: 0, end: 5 },
      { index: 0, start: 5, end: 10 },
      { index: 1, start: 10, end: 15 },
      { index: 2, start: 15, end: 20 }
    ]
    expect(draftDocumentParts({ content, figureAnchors }, 2)).toEqual({
      parts: [0, "【图 1】真实的文字"],
      unplaced: [1]
    })
    expect(draftDocumentParts({ content }, 1)).toEqual({ parts: [content], unplaced: [0] })
    expect(draftDocumentParts({ content: "" }, 2)).toEqual({ parts: [], unplaced: [0, 1] })
  })

  it("preserves PPTX slide headers and pictures on each slide", () => {
    const content = "【第 1 张幻灯片】\n【图 1】\n【第 3 张幻灯片】\n结尾"
    const start = content.indexOf("【图 1】")
    expect(
      draftDocumentParts({ content, figureAnchors: [{ start, end: start + 5, index: 0 }] }, 1).parts
    ).toEqual(["【第 1 张幻灯片】\n", 0, "\n【第 3 张幻灯片】\n结尾"])
  })

  it("preserves quoted comma, multiline cells, doubled quotes and empty columns", () => {
    expect(draftTableRows('## Sheet: Sales\n"apple, pear","a\n""b""",\r\n=1+2,x,', ",", 7)).toEqual(
      [["## Sheet: Sales"], ["apple, pear", 'a\n"b"', ""], ["=1+2", "x", ""]]
    )
    expect(draftTableRows("1\t2\n3\t4\n", "\t", 4)).toEqual([
      ["1", "2"],
      ["3", "4"]
    ])
  })

  it("falls back to literal text on excessive or incomplete rows", () => {
    expect(draftTableRows("a,b,c", ",", 2)).toBeNull()
    expect(draftTableRows(",".repeat(129), ",", 500)).toBeNull()
    expect(draftTableRows('a,"partial', ",", 16)).toBeNull()
    expect(draftTableRows('"x"xx', ",", 16)).toBeNull()
  })
})
