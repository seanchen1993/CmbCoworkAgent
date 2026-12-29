import { describe, expect, it } from "vitest"
import { buildDesignGroupFlowMap } from "./group-flow"

describe("buildDesignGroupFlowMap", () => {
  it("maps html links to group routes and reports broken targets", () => {
    const map = buildDesignGroupFlowMap("g1", {
      listRoutes: () => [
        { groupId: "g1", routePath: "list.html", sessionId: "s1", pageRole: "screen", sourceEntryPath: "list.html", revision: 1, createdAt: 1, updatedAt: 1 },
        { groupId: "g1", routePath: "detail.html", sessionId: "s2", pageRole: "screen", sourceEntryPath: "detail.html", revision: 1, createdAt: 1, updatedAt: 1 }
      ],
      listSessions: () => [
        { id: "s1", meta: { title: "List" }, state: { html: `<a href="detail.html?open=1#sec">Open</a><a href="missing.html">Missing</a>` } },
        { id: "s2", meta: { title: "Detail" }, state: { html: "" } }
      ],
      revision: () => "r1"
    })
    expect(map.revision).toBe("r1")
    expect(map.edges[0]).toMatchObject({ fromSessionId: "s1", toSessionId: "s2", search: "?open=1", hash: "#sec" })
    expect(map.nodes[0].brokenLinks).toContain("missing.html")
  })

  it("maps safe prototype links from the latest canvas scene", () => {
    const map = buildDesignGroupFlowMap("g1", {
      listRoutes: () => [{
        groupId: "g1", routePath: "canvas.html", sessionId: "s1", pageRole: "canvas",
        sourceEntryPath: "canvas.html", revision: 2, createdAt: 1, updatedAt: 2
      }],
      listSessions: () => [{
        id: "s1", meta: { title: "Canvas" }, state: { canvas: { revision: 2 } },
        canvasDocument: {
          scene: {
            graph: {
              nodes: { $canvasType: "map", entries: [
                ["page", { id: "page", type: "CANVAS" }],
                ["trigger", {
                  id: "trigger", type: "RECTANGLE", parentId: "page",
                  pluginData: [{ pluginId: "design.web.prototype", key: "target", value: "screen" }]
                }],
                ["screen", { id: "screen", type: "FRAME", parentId: "page", name: "Detail", visible: true }]
              ] }
            }
          }
        }
      }],
      revision: () => "r2"
    })
    expect(map.edges).toContainEqual(expect.objectContaining({
      fromSessionId: "s1", toSessionId: "s1", label: "Detail"
    }))
  })
})
