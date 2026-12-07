import { existsSync } from "node:fs"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { CanvasBounds } from "../../../../shared/design-canvas"
import { canvasCaptureFetch, publicCaptureMessage, validateCanvasWebUrl } from "./dom-origin"
import { compileDomToScene, DOM_SCENE_LIMITS, type DomSceneEngine } from "./dom-to-scene"

function stubEngine() {
  const nodes = new Map<string, CanvasBounds>()
  const update = vi.fn((id: string, props: Partial<CanvasBounds>) => {
    nodes.set(id, { ...nodes.get(id)!, ...props })
  })
  const engine: DomSceneEngine = {
    create: () => ({
      pageId: "page",
      create: (_type, _parent, props) => {
        const id = "node" + nodes.size
        nodes.set(id, props as unknown as CanvasBounds)
        return id
      },
      update,
      get: (id) => nodes.get(id)!,
      layout: (id) => nodes.set(id, { ...nodes.get(id)!, width: 1 }),
      image: vi.fn(),
      svg: vi.fn(),
      serialize: () => ({
        version: 1,
        pageId: "page",
        revision: 0,
        graph: {
          nodes: { $canvasType: "map", entries: [...nodes] },
          images: { $canvasType: "map", entries: [] }
        }
      })
    }),
    validate: vi.fn(),
    occupied: () => []
  }
  return { engine, update }
}
const bounds = { x: 0, y: 0, width: 100, height: 100 }

describe("DOM scene compiler", () => {
  it("restores measured geometry when engine flex layout diverges", () => {
    const { engine, update } = stubEngine()
    const compiled = compileDomToScene(
      {
        title: "Page",
        bounds,
        children: [
          {
            kind: "box",
            name: "flex",
            bounds,
            style: {
              display: "flex",
              flexDirection: "row",
              justifyContent: "normal",
              alignItems: "normal"
            },
            children: [
              {
                kind: "text",
                name: "Text",
                text: "Text",
                bounds: { ...bounds, width: 20 },
                style: {}
              }
            ]
          }
        ]
      },
      {},
      engine
    )
    expect(update).toHaveBeenCalledWith(
      "node1",
      expect.objectContaining({ layoutMode: "NONE", width: 100 })
    )
    expect(update).toHaveBeenCalledWith(
      "node2",
      expect.objectContaining({ layoutPositioning: "ABSOLUTE", width: 20 })
    )
    expect(compiled.diagnostics).toEqual([
      expect.objectContaining({ code: "layout_fallback", nodeId: "node1" })
    ])
  })

  it("rejects a snapshot over the node budget", () => {
    const { engine } = stubEngine()
    expect(() =>
      compileDomToScene(
        {
          title: "Page",
          bounds,
          children: Array.from({ length: DOM_SCENE_LIMITS.nodes + 1 }, () => ({
            kind: "box" as const,
            name: "box",
            bounds,
            style: {}
          }))
        },
        {},
        engine
      )
    ).toThrow("数量")
  })

  it.skipIf(!existsSync(resolve("apps/design-canvas/node_modules/@open-pencil/scene-graph")))(
    "round-trips and lays out with the packaged OpenPencil engine",
    async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--import",
        "tsx",
        "apps/design-canvas/tests/dom-scene-engine.mts"
      ])
      expect(stdout).toContain("round-trip and Taffy geometry passed")
    },
    15_000
  )
})

describe("canvas network URLs", () => {
  it("accepts an intranet URL and rejects credentials and other schemes", () => {
    expect(validateCanvasWebUrl("http://intranet:8080/a").origin).toBe("http://intranet:8080")
    expect(() => validateCanvasWebUrl("http://a:b@intranet/")).toThrow()
    expect(() => validateCanvasWebUrl("file:///tmp/page")).toThrow()
  })
  it("redacts URL credentials, query strings and fragments from diagnostics", () => {
    expect(publicCaptureMessage("fetch https://alice:pass@intranet/path?secret=token")).toBe(
      "fetch https://intranet/path"
    )
  })
  it("follows cross-origin redirects and validates every destination", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://assets.test/image" } }))
      .mockResolvedValueOnce(new Response("image"))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://a:b@assets.test/image" } }))
    const checked = canvasCaptureFetch(fetch)
    await expect((await checked("http://intranet/image", {})).text()).resolves.toBe("image")
    expect(fetch).toHaveBeenNthCalledWith(2, "https://assets.test/image", { redirect: "manual" })
    await expect(checked("http://intranet/image", {})).rejects.toThrow("不含账号密码")
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})
