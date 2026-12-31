import type { WebContents, WebFrameMain } from "electron"
import { expect, it, vi } from "vitest"
import { captureFrameTree } from "./frame-capture"

const url = "https://intranet.test/design"

function frameFixture(childUrl: string, hasNetworkSource: boolean, documentUrl = childUrl) {
  const framesInSubtree: unknown[] = []
  const main = {
    url,
    parent: null,
    isDestroyed: () => false,
    executeJavaScript: vi.fn(async (source: string) => {
      if (source.includes("extractDesignPageSnapshot")) {
        return { url, html: "<p>Design</p>", textLength: 6, warnings: [] }
      }
      return { width: 800, height: 600 }
    }),
    framesInSubtree
  }
  const child = {
    url: childUrl,
    parent: main,
    frameTreeNodeId: 42,
    detached: false,
    isDestroyed: () => false,
    executeJavaScript: vi.fn(async (source: string) => {
      if (source.includes("identifyCaptureFrame")) return hasNetworkSource
      if (source.includes("extractDesignPageSnapshot"))
        return { url: documentUrl, html: "<body></body>", textLength: 0, warnings: [] }
      return undefined
    })
  }
  framesInSubtree.push(main, child)
  return {
    contents: { mainFrame: main as unknown as WebFrameMain } as WebContents,
    main
  }
}

it.each([
  { childUrl: "about:blank", documentUrl: "about:blank", failedFrameIds: [] },
  { childUrl: "chrome-error://chromewebdata/", documentUrl: "chrome-error://chromewebdata/", failedFrameIds: [] },
  { childUrl: url + "/broken", documentUrl: "chrome-error://chromewebdata/", failedFrameIds: [] },
  { childUrl: url + "/broken", documentUrl: url + "/broken", failedFrameIds: [42] }
])("reports an unavailable child instead of saving $childUrl as a working frame", async ({
  childUrl, documentUrl, failedFrameIds
}) => {
  const { contents, main } = frameFixture(childUrl, true, documentUrl)
  const capture = await captureFrameTree(contents, new AbortController().signal, {
    failedFrameIds: new Set(failedFrameIds)
  })
  expect(capture.snapshot.frames).toEqual([])
  expect(capture.snapshot.warnings).toContainEqual(expect.objectContaining({ code: "frame_unavailable" }))
  if (childUrl === "about:blank") {
    const snapshotScript = main.executeJavaScript.mock.calls.find(([source]) => source.includes("extractDesignPageSnapshot"))?.[0]
    expect(snapshotScript).toContain('"allowedFrameIds":["main"]')
  }
  capture.dispose()
})

it("retains an intentionally blank Canvas iframe", async () => {
  const { contents } = frameFixture("about:blank", false)
  const capture = await captureFrameTree(contents, new AbortController().signal, { failedFrameIds: new Set() })
  expect(capture.snapshot.frames).toMatchObject([{ id: "f_1", url: "about:blank" }])
  expect(capture.snapshot.warnings).toEqual([])
  capture.dispose()
})
