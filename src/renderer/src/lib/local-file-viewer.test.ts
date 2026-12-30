import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { FileViewer } from "../components/tabs/FileViewer"

// Local payloads must render without a browser bridge, a path grant or a live thread.
vi.mock("@/components/chat/previews/HtmlPreview", () => ({}))
vi.mock("@/components/ui/MarkdownPreview/MarkdownPreview", () => ({}))
vi.mock("@/components/visual-edit/useVisualEditSubmit", () => ({}))
vi.mock("@/components/visual-edit/visual-edit-store", () => ({}))

describe("local FileViewer content", () => {
  it.each(["note.html", "guide.md", "book.xlsx", "../file.txt", "file:///notes.pdf"])(
    "treats %s as a label even with path preview options",
    (filePath) => {
      const grant = vi.fn()
      const text = '<script>bad()</script><img src="../x">[open](https://example.invalid)'
      const html = renderToStaticMarkup(
        createElement(FileViewer, {
          filePath,
          localPreview: { text, truncated: true },
          threadId: "thread",
          htmlPreviewPolicy: "workspace-scripted",
          workspacePathKind: "relative",
          resolveExternalPreviewGrant: grant
        })
      )
      expect(html).toContain("仅预览部分正文")
      expect(html).toContain("&lt;script&gt;bad()&lt;/script&gt;")
      expect(html).toContain("[open](https://example.invalid)")
      expect(html).not.toMatch(/<(?:script|img|object|iframe|a)\b/)
      expect(grant).not.toHaveBeenCalled()
    }
  )

  it("does not fall back to a filesystem read or embed malformed bytes", () => {
    for (const localPreview of [
      undefined,
      {},
      { pdf: new TextEncoder().encode("<html>%PDF-1.4").buffer },
      { pdf: new TextEncoder().encode("%PDF-\0").buffer }
    ]) {
      const html = renderToStaticMarkup(
        createElement(FileViewer, {
          filePath: "report.pdf",
          localPreview
        })
      )
      expect(html).toContain("暂不支持预览此格式")
      expect(html).not.toContain("<object")
    }
  })

  it("distinguishes an empty text file from an unsupported format", () => {
    const html = renderToStaticMarkup(
      createElement(FileViewer, {
        filePath: "empty.txt",
        localPreview: { text: "" }
      })
    )
    expect(html).toContain("暂无可预览的正文")
  })

  it("shows an escaped unavailable reason instead of opening a path", () => {
    const html = renderToStaticMarkup(
      createElement(FileViewer, {
        filePath: "report.docx",
        localPreview: { unavailable: "已失效 <img>" }
      })
    )
    expect(html).toContain("已失效 &lt;img&gt;")
  })
})
