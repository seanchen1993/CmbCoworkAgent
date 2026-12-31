import { describe, expect, it } from "vitest"
import { summarizeHtmlChange } from "./html-change-summary"

describe("summarizeHtmlChange", () => {
  it("stores bounded semantic hints without full HTML", () => {
    const result = summarizeHtmlChange('<section id="a"><p>旧标题</p></section>', '<section id="a"><p>新标题</p></section>')
    expect(result.addedText).toContain("新标题")
    expect(result.removedText).toContain("旧标题")
    expect(JSON.stringify(result)).not.toContain("<section")
  })
})
