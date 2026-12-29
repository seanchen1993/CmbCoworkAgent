import { describe, expect, it } from "vitest"
import { SceneGraph } from "../../../../../apps/design-canvas/node_modules/@open-pencil/scene-graph/dist/index.js"
import { exportSceneJson } from "../../../../../apps/design-canvas/src/scene-json"
import { compilePrototypePreview, contentHashPath, extractImageAssets } from "../../../../../apps/design-canvas/src/prototype-preview-compiler"

const pluginId = "design.web.prototype"
const encode = (value: unknown) => JSON.stringify(value)

describe("prototype preview compiler", () => {
  it("uses stateless content-hash paths for images and fonts", () => {
    const hash = "0123456789abcdef0123456789abcdef"
    expect(contentHashPath("preview-assets/images/image-1.png", hash)).toBe("preview-assets/images/0123456789abcdef.png")
    expect(contentHashPath("preview-assets/fonts/font-1.truetype", hash)).toBe("preview-assets/fonts/0123456789abcdef.truetype")
  })
  it("keeps same-extension inline images on distinct content-hash paths", async () => {
    const first = `data:image/png;base64,${Buffer.from("first-image").toString("base64")}`
    const second = `data:image/png;base64,${Buffer.from("second-image").toString("base64")}`
    const result = await extractImageAssets(`<img src="${first}"><img src="${second}">`, "preview-assets/images")
    expect(result.files).toHaveLength(2)
    expect(new Set(result.files.map((file) => file.path)).size).toBe(2)
    expect(result.html).toContain(result.files[0].path)
    expect(result.html).toContain(result.files[1].path)
  })
  it("compiles legacy target links and triggers authored inside overlays", async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const secondPage = graph.addPage("Mobile")
    const home = graph.createNode("FRAME", page.id, { name: "Home", width: 320, height: 200 })
    const detail = graph.createNode("FRAME", secondPage.id, { name: "Detail", width: 390, height: 844 })
    const dialog = graph.createNode("FRAME", page.id, {
      name: "Dialog",
      width: 220,
      height: 120,
      pluginData: [{ pluginId, key: "view", value: encode({ version: 1, kind: "dialog", baseScreenId: home.id, backdrop: true }) }]
    })
    graph.createNode("RECTANGLE", home.id, {
      name: "go",
      width: 80,
      height: 30,
      pluginData: [{ pluginId, key: "target", value: detail.id }]
    })
    graph.createNode("RECTANGLE", dialog.id, {
      name: "close",
      width: 60,
      height: 30,
      pluginData: [{
        pluginId,
        key: "design-canvas.prototype.v1",
        value: encode({ version: 1, interactions: [{ id: "close-dialog", trigger: "ON_CLICK", action: "CLOSE_OVERLAY", destinationId: dialog.id }] })
      }]
    })
    const sceneJson = exportSceneJson(graph, page.id, 4)
    const artifact = await compilePrototypePreview({ sessionId: "compiler-test", revision: 4, mode: "manifest", sceneJson, images: {} })
    expect(Object.keys(artifact.screensById)).toEqual(expect.arrayContaining([`${page.id}:${home.id}`, `${secondPage.id}:${detail.id}`]))
    expect(Object.keys(artifact.overlaysById)).toContain(`${page.id}:${dialog.id}`)
    expect(artifact.manifest.triggers.some((trigger) => trigger.sourceNodeId !== home.id && trigger.actions.some((action) => action.type === "close-overlay"))).toBe(true)
    expect(artifact.manifest.triggers.some((trigger) => trigger.actions.some((action) => action.type === "navigate" && action.targetScreenId === `${secondPage.id}:${detail.id}`))).toBe(true)
  })

  it("returns an empty root payload when roots mode has no requested roots", async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    graph.createNode("FRAME", page.id, { name: "Home", width: 320, height: 200 })
    const artifact = await compilePrototypePreview({ sessionId: "compiler-empty", revision: 1, mode: "roots", screenIds: [], overlayIds: [], sceneJson: exportSceneJson(graph, page.id, 1), images: {} })
    expect(artifact.screensById).toEqual({})
    expect(artifact.overlaysById).toEqual({})
  })

  it("preserves pointer, keyboard and change events with key filters", async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const home = graph.createNode("FRAME", page.id, { name: "Home", width: 320, height: 200 })
    const detail = graph.createNode("FRAME", page.id, { name: "Detail", width: 320, height: 200 })
    const title = graph.createNode("TEXT", home.id, { text: "标题", width: 80, height: 24 })
    graph.createNode("RECTANGLE", home.id, {
      name: "interactive",
      width: 80,
      height: 30,
      pluginData: [{
        pluginId,
        key: "interaction",
        value: encode({ version: 1, triggers: [
          { id: "press", event: "pointerdown", key: "Enter", actions: [{ type: "navigate", targetScreenId: detail.id }] },
          { id: "change", event: "change", actions: [{ type: "set-state", stateKey: "changed", value: true }] },
          { id: "unknown", event: "drag", actions: [{ type: "back" }] }
        ] })
      }]
    })
    const artifact = await compilePrototypePreview({ sessionId: "compiler-events", revision: 1, mode: "manifest", sceneJson: exportSceneJson(graph, page.id, 1), images: {} })
    expect(artifact.manifest.triggers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "press", event: "pointerdown", key: "Enter" }),
      expect.objectContaining({ id: "change", event: "change" })
    ]))
    expect(artifact.manifest.triggers.some((trigger) => trigger.id === "unknown")).toBe(false)
    expect(artifact.manifest.diagnostics.some((item) => item.code === "prototype-unknown-event")).toBe(true)
    expect(artifact.screensById[`${page.id}:${home.id}`]?.html).toContain(`data-design-node="${title.id}"`)
  })
})
