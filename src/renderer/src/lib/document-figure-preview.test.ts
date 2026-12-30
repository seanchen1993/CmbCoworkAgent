import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { SelectedImages } from "../components/chat/AttachmentFigureList"
import { previewSearchText } from "./file-preview-search"

describe("shared viewer and selected figure history", () => {
  it.each(["docx", "pptx"] as const)("searches authored captions exactly once for %s", kind => {
    const html = '<p>前<span data-office-image="0" data-office-ordinal="1"></span>正文</p>' +
      '<p>图 3 原文题注</p><p>图 4-1 流程 &amp; 对比</p><p>【图 1】</p>' +
      '<script>never execute</script>'
    expect(previewSearchText({ office: { kind, html } }))
      .toBe("前正文\n图 3 原文题注\n图 4-1 流程 & 对比\n【图 1】")
  })
  it("uses spreadsheet values and original text, never the model projection", () => {
    expect(previewSearchText({ office: { kind: "spreadsheet", truncated: false, sheets: [
      { name: "one", rows: [["标题", "147"]], truncated: false }
    ] } })).toBe("标题\t147")
    expect(previewSearchText({ text: "<p>原文【图 1】</p>" })).toBe("<p>原文【图 1】</p>")
    expect(previewSearchText({ unavailable: "已删除" })).toBe("")
  })
  it.each([4, undefined])("only announces an ordinal when its receipt identifies it: %s", n => {
    const html = renderToStaticMarkup(createElement(SelectedImages, {
      file: { filename: "图表.docx", filePath: "", mimeType: "application/docx", size: 10,
        truncated: false, content: "", documentFigureNumbers: n ? [n] : undefined },
      figures: [{ id: "one", filename: "old", available: true }], read: async () => []
    }))
    expect(html).toContain(n ? 'aria-label="第 4 张图片"' : 'aria-label="文档附图"')
    expect(html).not.toMatch(/figcaption|第 1 张/)
  })
})
