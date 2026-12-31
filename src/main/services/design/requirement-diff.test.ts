import { describe, expect, it, vi } from "vitest"
import {
  compareRequirementDocuments, createRequirementDiffBudget, indexRequirementCanvas, indexRequirementHtml,
  REQUIREMENT_DESIGN_LIMITS, RequirementDiffLimit, type HtmlRequirementInput
} from "./requirement-diff"
import type { SerializedCanvasScene } from "../../../shared/design-canvas"

const diff = (before: HtmlRequirementInput, after: HtmlRequirementInput) =>
  compareRequirementDocuments(indexRequirementHtml(before), indexRequirementHtml(after))

describe("design requirement changes", () => {
  it("records only changed text and treats restored content as unchanged", () => {
    const original = { html: "<main><p>原页面标题</p><div>保留的内容</div></main>" }
    const changed = { html: "<main><p>修改后的标题</p><div>保留的内容</div></main>" }
    const [change] = diff(original, changed)
    expect(diff(original, changed)).toHaveLength(1)
    expect(change).toMatchObject({ type: "modify", kind: "dom", before: "原页面标题", after: "修改后的标题" })
    expect(change.changeId).toBe(diff(original, changed)[0].changeId)
    expect(diff(original, original)).toEqual([])
  })

  it("reports a newly inserted section without re-documenting shifted siblings", () => {
    const html = "<main><section><p>Keep the first section</p></section><section><p>Keep the second section</p></section></main>"
    const changes = diff({ html }, { html: html.replace("<main>", "<main><section><h2>New section</h2></section>") })
    expect(changes).toHaveLength(3)
    expect(changes.every(change => change.type === "add")).toBe(true)
    expect(JSON.stringify(changes)).not.toContain("Keep")
  })

  it("detects CSS changes and ignores equivalent CSS formatting", () => {
    const html = "<link rel=stylesheet href=page.css><main><p>Cards</p></main>"
    const source = { html, styleSheets: new Map([["page.css", ".cards { color: red; }"]]) }
    expect(diff(source, { html, styleSheets: new Map([["page.css", ".cards{color:red}"]]) })).toEqual([])
    expect(diff(source, { html, styleSheets: new Map([["page.css", "@media (min-width:600px){.cards{color:blue}}"]]) }))
      .toEqual([expect.objectContaining({ type: "modify", kind: "css", path: "stylesheet:page.css" })])
  })

  it("counts inline styles within the HTML bytes and charges external styles separately", () => {
    const html = '<style>p { color: red }</style><p style="margin: 0">text</p>'
    const budget = createRequirementDiffBudget()
    budget.check(0, REQUIREMENT_DESIGN_LIMITS.inputBytes - Buffer.byteLength(html))
    expect(indexRequirementHtml({ html }, budget).nodes.some(node => node.kind === "css")).toBe(true)
    expect(() => indexRequirementHtml({ html: "", styleSheets: new Map([["app.css", "p{}"]]) }, budget))
      .toThrow(RequirementDiffLimit)
  })

  it("keeps nested rules intact and detects edits after a large stylesheet batch", () => {
    const common = `@media print { .label::before { content: "}${"x".repeat(270_000)}" } .label { color: red } }`
    const sheet = (rule: string) => ({ html: "", styleSheets: new Map([["app.css", common + rule]]) })
    const original = sheet(".button { color: red; }")
    expect(diff(original, sheet(".button{color:red}"))).toEqual([])
    const changes = diff(original, sheet(".button{color:blue}"))
    expect(changes).toHaveLength(1)
    expect(changes[0].after).toContain(".label{color:red}}.button{color:blue}")
  })

  it("compares a frame by logical identity and reports changed images and deleted content", () => {
    const source = {
      html: '<iframe data-design-capture-frame="inner" src="frames/inner.html"></iframe>',
      frames: new Map([["inner", "<p>Iframe text</p><p>Remove this line</p>"]]),
      assets: new Map([["images/card.png", "old"]])
    }
    const next = {
      html: '<iframe data-design-capture-frame="inner" src="frames/inner-new.html"></iframe>',
      frames: new Map([["inner", "<p>Iframe text</p>"]]),
      assets: new Map([["images/card.png", "new"]])
    }
    expect(diff(source, next)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "remove", kind: "dom", before: "Remove this line" }),
      expect.objectContaining({ type: "modify", kind: "asset", path: "asset:images/card.png" })
    ]))
    expect(diff(source, next).every(change => !change.path.startsWith("document"))).toBe(true)
  })

  it("ignores the inactive variation and edits to host-injected controls", () => {
    const html = '<main id="variation-a"><p>Active</p></main><main id="variation-b">Hidden</main>'
    const variant = "a" as const
    expect(diff({ html, variant }, {
      html: html.replace("Hidden", "Hidden update").replace("<p>", '<p data-design-node="n_test">') +
        '<script data-design-tweaks-runtime>window.test=1</script>', variant
    })).toEqual([])
  })

  it("compares inline image fingerprints without copying the encoded bytes into evidence", () => {
    const before = "A".repeat(1_024)
    const after = "B".repeat(1_024)
    const [change] = diff({ html: `<img src="data:image/png;base64,${before}">` },
      { html: `<img src="data:image/png;base64,${after}">` })
    expect(change).toMatchObject({ type: "modify", kind: "dom" })
    expect(change.after).toContain("inline-resource:image/png;sha256:")
    expect(change.after).not.toContain(after)
  })

  it("summarizes script edits without including executable source", () => {
    const [change] = diff({ html: "<script>show('a')</script>" }, { html: "<script>show('b')</script>" })
    expect(change).toMatchObject({ type: "modify", kind: "script" })
    expect(change.after).not.toContain("show")
  })

  it("compares committed canvas layer text, layout, and referenced images", () => {
    function scene(text: string, x: number, revision: number): SerializedCanvasScene {
      return { version: 1, revision, pageId: "p", graph: { nodes: { entries: [
        ["p", { type: "CANVAS", name: "Page", childIds: ["c"] }],
        ["c", { id: "c", type: "TEXT", childIds: [], characters: text, x,
          fills: [{ type: "IMAGE", imageHash: "image" }] }]
      ] } } }
    }
    const index = (text: string, x: number, revision: number, sha256: string) => indexRequirementCanvas({
      scene: scene(text, x, revision), pageId: "p", assets: { image: { sha256, bytes: 1, ext: "png" } }
    })
    const before = index("Title", 12, 0, "a")
    const after = index("New title", 30, 3, "b")
    expect(compareRequirementDocuments(before, after)).toEqual([
      expect.objectContaining({ type: "modify", kind: "canvas", path: "page/0" })
    ])
    expect(compareRequirementDocuments(before, index("Title", 12, 19, "a"))).toEqual([])
    const budget = createRequirementDiffBudget()
    budget.check(REQUIREMENT_DESIGN_LIMITS.nodes - 2)
    expect(indexRequirementCanvas({ scene: scene("Title", 12, 0), pageId: "p" }, budget).nodes).toHaveLength(2)
  })

  it("distinguishes actual node, input size and time limits and respects cancellation", () => {
    const budget = createRequirementDiffBudget()
    budget.check(REQUIREMENT_DESIGN_LIMITS.nodes)
    expect(() => indexRequirementHtml({ html: "<p>text</p>" }, budget)).toThrow(/节点数/)
    expect(() => indexRequirementHtml({ html: " ".repeat(REQUIREMENT_DESIGN_LIMITS.inputBytes + 1) }))
      .toThrow(/32 MiB/)
    const expired = createRequirementDiffBudget()
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + REQUIREMENT_DESIGN_LIMITS.timeMs + 1)
    try {
      expect(() => expired.check()).toThrow(/20 秒/)
    } finally {
      clock.mockRestore()
    }
    const abort = AbortSignal.abort()
    expect(() => indexRequirementHtml({ html: "<p>abort</p>" }, createRequirementDiffBudget(abort))).toThrow()
  })
})
