import { describe, expect, it } from "vitest"
import { extractDesignGroupHtmlLinks } from "./design-group-flow"

describe("design group flow extraction", () => {
  it("extracts anchors and static navigation while preserving query/hash", () => {
    const result = extractDesignGroupHtmlLinks(
      `<a href="../detail/detail.html?open=1#sec">Detail</a><a href="https://evil.invalid">External</a><script>location.assign('../list/list.html?x=1'); location.replace('./replace.html'); history.pushState({}, '', './push.html?tab=1'); history.replaceState({}, '', './replace-state.html'); __designNavigate('./home.html#top')</script>`,
      "pages/list/list.html"
    )
    expect(result.links).toEqual(expect.arrayContaining([
      expect.objectContaining({ routePath: "pages/detail/detail.html", search: "?open=1", hash: "#sec" }),
      expect.objectContaining({ routePath: "pages/list/list.html", search: "?x=1" }),
      expect.objectContaining({ routePath: "pages/list/replace.html" }),
      expect.objectContaining({ routePath: "pages/list/push.html", search: "?tab=1" }),
      expect.objectContaining({ routePath: "pages/list/replace-state.html" }),
      expect.objectContaining({ routePath: "pages/list/home.html", hash: "#top" })
    ]))
    expect(result.links.some((link) => link.rawHref.includes("evil.invalid"))).toBe(false)
  })

  it("records unresolved internal html targets without executing scripts", () => {
    const result = extractDesignGroupHtmlLinks(`<a href="../missing.html">Missing</a>`, "pages/list/list.html")
    expect(result.links[0]?.routePath).toBe("pages/missing.html")
  })
})
