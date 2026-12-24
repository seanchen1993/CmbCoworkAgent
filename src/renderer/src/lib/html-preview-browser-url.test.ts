import { afterEach, describe, expect, it, vi } from "vitest"

import { resolveHtmlPreviewBrowserUrl } from "./html-preview-browser-url"

import { consumeStandardBrowserNavigation, requestStandardBrowserNavigation, useStandardBrowserNavigation } from "./resource-panel-overlay-events"

afterEach(() => {
  vi.unstubAllGlobals()
  useStandardBrowserNavigation.setState({ pending: null })
})

describe("resolveHtmlPreviewBrowserUrl", () => {
  it("does not prepend the workspace to an absolute HTML path", () => {
    expect(
      resolveHtmlPreviewBrowserUrl(
        "/workspace/需求/.cmb-design/ds_123_design-main/index.html",
        "/workspace/需求",
        "darwin"
      )
    ).toBe("file:///workspace/%E9%9C%80%E6%B1%82/.cmb-design/ds_123_design-main/index.html")
  })

  it("encodes reserved filename characters and Windows drive and UNC paths", () => {
    expect(resolveHtmlPreviewBrowserUrl("/workspace/a#b?c.html", null, "darwin")).toBe("file:///workspace/a%23b%3Fc.html")
    expect(resolveHtmlPreviewBrowserUrl("C:\\工作区\\a#b.htm", null, "win32")).toBe("file:///C:/%E5%B7%A5%E4%BD%9C%E5%8C%BA/a%23b.htm")
    expect(resolveHtmlPreviewBrowserUrl("//server/share/a b.html", null, "win32")).toBe("file://server/share/a%20b.html")
    expect(resolveHtmlPreviewBrowserUrl("https://example.com/a.html", null, "darwin")).toBe("https://example.com/a.html")
  })

  it("retains only the newest standard browser navigation until it is consumed", () => {
    requestStandardBrowserNavigation("thread", "file:///repo/first.html")
    const first = useStandardBrowserNavigation.getState().pending!
    requestStandardBrowserNavigation("thread", "file:///repo/second.html")
    const second = useStandardBrowserNavigation.getState().pending!
    consumeStandardBrowserNavigation(first.id)
    expect(useStandardBrowserNavigation.getState().pending).toEqual(second)
    expect(second.url).toBe("file:///repo/second.html")
    consumeStandardBrowserNavigation(second.id)
    expect(useStandardBrowserNavigation.getState().pending).toBeNull()
  })

  it("still resolves generic relative thumbnail paths against their workspace", () => {
    expect(resolveHtmlPreviewBrowserUrl("preview/index.html", "/workspace", "darwin")).toBe(
      "file:///workspace/preview/index.html"
    )
  })
})
