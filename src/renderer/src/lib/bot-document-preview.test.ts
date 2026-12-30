import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it, vi } from "vitest"
import { DraftDocumentBody } from "../components/chat/DraftDocumentBody"

vi.mock("@/components/tabs/CodeViewer", () => ({ CodeViewer: () => null }))
vi.mock("@/components/tabs/PDFViewer", () => ({ PDFViewer: () => null }))
vi.mock("../components/chat/AttachmentFigureList", () => ({ FigurePage: () => { throw new Error("unavailable figure") } }))

it("keeps the text of a restored Bot document when its figure is no longer available", () => {
  const read = vi.fn()
  const html = renderToStaticMarkup(React.createElement(DraftDocumentBody, {
    file: {
      filename: "report.docx", filePath: "", mimeType: "", size: 42, truncated: false,
      content: "甲【图 1】乙", figureAnchors: [{ index: 0, start: 1, end: 6 }]
    },
    figures: [],
    read
  }))
  expect(html).toMatch(/甲.*图片不可用.*乙/)
  expect(read).not.toHaveBeenCalled()
})
