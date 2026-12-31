import { getEncoding } from "js-tiktoken"
import { describe, expect, it } from "vitest"
import { canvasComposerPrompt } from "../../../../shared/canvas-composer"
import {
  buildCanvasUserPrompt,
  createCanvasDocumentStore,
  makeCanvasDocument
} from "./context-documents"

describe("Canvas documents", () => {
  it("indexes deterministic headings and retains the exact source with cursors", () => {
    const text = "# 概览\n" + '审计🔍\\"\n'.repeat(240) + "\n## 验收\n沿用审计状态。"
    const document = makeCanvasDocument("design-system", "DESIGN.md", text, true)
    expect(makeCanvasDocument("design-system", "DESIGN.md", text)).toMatchObject({
      documentId: document.documentId
    })
    const store = createCanvasDocumentStore([document])
    expect(store.manifest("design-system")).toEqual(
      createCanvasDocumentStore([document]).manifest("design-system")
    )
    expect(store.manifest("design-system")[0]).toMatchObject({
      sectionCount: 2,
      truncated: true,
      headings: [
        { section: 1, title: "概览" },
        { section: 2, title: "验收" }
      ]
    })

    const encoding = getEncoding("o200k_base")
    let cursor: number | undefined
    let source = ""
    do {
      const page = store.read(document.documentId, 1, cursor)
      expect(page).toMatchObject({ status: "ok", nextSection: 2, sourceTruncated: true })
      expect(encoding.encode(JSON.stringify(page)).length).toBeLessThanOrEqual(1500)
      if (page.status !== "ok") throw new Error(page.status)
      source += page.text
      cursor = page.nextCursor ?? undefined
      expect(page.truncated).toBe(cursor !== undefined)
      expect(page.unreadRange).toEqual([page.end, text.length])
    } while (cursor !== undefined)
    expect(source).toBe(text.slice(0, text.indexOf("## 验收")))
    expect(store.read(document.documentId, 2)).toMatchObject({
      text: "## 验收\n沿用审计状态。",
      unreadRange: null,
      nextSection: null
    })
    expect(store.read(document.documentId, 2, 0)).toMatchObject({ status: "invalid_range" })
    expect(store.read("missing")).toMatchObject({ status: "not_found" })
  })

  it("indexes plain text and keeps a long pasted instruction out of the first turn", () => {
    const text = ("用蓝色突出关键指标。".repeat(80) + "\n\n").repeat(25) + "最终验收：保留锁定项。"
    const doc = makeCanvasDocument("instruction", "需求.docx", text)
    const store = createCanvasDocumentStore([doc])
    const manifest = store.manifest("requirements")[0]
    expect(manifest.sectionCount).toBeGreaterThan(8)
    expect(manifest.headings[1].title).toBe("正文 2")
    expect(store.read(doc.documentId, manifest.sectionCount)).toMatchObject({ status: "ok" })
    expect(buildCanvasUserPrompt(text, [doc]).length).toBeLessThan(2000)
    expect(store.read(doc.documentId, undefined, text.length - 10)).toMatchObject({
      text: "最终验收：保留锁定项。".slice(-10),
      nextCursor: null
    })
  })

  it("enables a document-only send and prioritizes typed instructions", () => {
    expect(canvasComposerPrompt({ inputValue: " ", attachedFiles: ["PRD.md"] })).toBe(
      "请根据所附需求文档在画布上起稿。先规划主屏、独立交互浮层和状态说明卡，不要为每个微状态创建完整页面。"
    )
    expect(canvasComposerPrompt({ inputValue: " 修改 ", attachedFiles: ["PRD.md"] })).toBe("修改")
    expect(canvasComposerPrompt({ inputValue: "", attachedFiles: [] })).toBe("")
  })
})
