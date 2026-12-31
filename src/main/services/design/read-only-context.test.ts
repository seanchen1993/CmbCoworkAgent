import { describe, expect, it } from "vitest"
import { buildReadOnlyHtmlEvidence } from "./read-only-context"

describe("read-only HTML evidence", () => {
  it("returns bounded structured evidence and targeted excerpts", () => {
    const html = `<!doctype html><html><head><style>.card { color: red }</style></head><body><section id="overview" data-design-section="overview"><h1>账户设置</h1><button>保存</button></section>${"x".repeat(40_000)}</body></html>`
    const result = buildReadOnlyHtmlEvidence(html, "账户设置", 2_000)
    expect(result.text.length).toBeLessThanOrEqual(2_000)
    expect(result.text).toContain("overview")
    expect(result.text).toContain("定向片段")
    expect(result.truncated).toBe(true)
  }, 30_000)
})
