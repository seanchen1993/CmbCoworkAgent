import "../src/engine-extensions/install.mjs"
import { SceneGraph, type SceneNode } from "@open-pencil/scene-graph"
import assert from "node:assert/strict"
import { getWorldMatrix } from "@open-pencil/scene-graph/coordinate"
import { pixsoCalendar, pixsoColumnTable, pixsoFixture, pixsoSortAndChevron } from "../../../tests/support/pixso-fixture"
import { restorePixsoScene } from "../src/pixso-scene-engine"
import { exportSceneBundle, exportSceneJson, loadSceneJson } from "../src/scene-json"
import { CANVAS_MAX_ASSETS_BYTES, CANVAS_SCENE_BYTES } from "../../../src/shared/design-canvas-scene"
import { mergeCanvasRoots } from "../../../src/main/services/design/canvas/dom-to-scene"
import { domSceneEngine } from "../src/dom-scene-engine"
import { describeLayer } from "../src/components/layer-presentation"
import { internalCanvas } from "@open-pencil/scene-graph/shared-styles"

const json = JSON.stringify(pixsoFixture)
const { graph, page, diagnostics } = restorePixsoScene(json, "Pixso 测试")
const find = (id: string): SceneNode => {
  const node = [...graph.getAllNodes()].find((node) => node.source.id === id)
  assert.ok(node, `Missing source node ${id}`)
  return node
}
const expectedMatrix = (id: string, expected: number[]): void => {
  const actual = getWorldMatrix(find(id), graph)
  assert.ok(
    actual.every((entry, index) => Math.abs(entry - expected[index]) < 0.0001),
    JSON.stringify(actual)
  )
}
const frame = find("37:82")
assert.equal(frame.layoutWrap, "WRAP")
assert.equal(frame.counterAxisSizing, "HUG")
assert.equal(frame.counterAxisAlign, "CENTER")
assert.equal(frame.counterAxisSpacing, 6)
assert.equal(frame.clipsContent, true)

const mask = find("37:83")
assert.equal(mask.maskType, "VECTOR")
assert.equal(mask.isMask, true)
assert.equal(mask.independentCorners, true)
assert.equal(mask.independentStrokeWeights, true)
assert.equal(mask.strokeWeight, 1)
assert.deepEqual([mask.borderTopWeight, mask.borderRightWeight, mask.borderBottomWeight, mask.borderLeftWeight], [0, 0, 0, 0])
assert.equal(mask.fills[0].color.a, 1)
assert.equal(mask.fills[1].type, "SOLID")
assert.equal(mask.fills[1].opacity, 0.6)
assert.equal(graph.images.size, 0)
assert.ok(
  diagnostics.some((item) => item.code === "pixso-image-placeholder" && item.nodeId === mask.id)
)

const group = find("37:84")
assert.equal(group.effects[0].color.a, 0.4)
assert.equal(group.effects[1].visible, false)
assert.equal(find("37:90").x, 11)
assert.equal(find("37:90").visible, false)
assert.equal(find("37:92").x, 5)
assert.equal(find("37:92").y, 6)
assert.equal(
  [...graph.getAllNodes()].some((node) => node.source.id === "37:91"),
  false
)
const vector = find("37:89")
assert.equal(vector.x, 40)
assert.equal(vector.y, 35)
assert.equal(vector.vectorNetwork?.vertices[1].x, 22)
assert.equal(vector.vectorNetwork?.vertices[0].handleMirroring, "NONE")
assert.deepEqual(vector.vectorNetwork?.segments[0].tangentStart, { x: 3, y: -2 })
assert.equal(vector.vectorNetwork?.regions[0].fills?.[0].color.a, 1)
assert.equal(find("37:118").vectorNetwork?.regions[0].windingRule, "EVENODD")

const text = find("37:101")
assert.equal(text.text, "文字😀")
assert.equal(text.fontWeight, 500)
assert.equal(text.strokeCap, "NONE")
assert.equal(text.fills[0].color.r, 0)
assert.equal(text.lineHeight, null)
assert.equal(text.layoutAlignSelf, "AUTO")
assert.equal(text.styleRuns[1].start, 2)
assert.equal(text.styleRuns[1].length, 2)
assert.equal(text.styleRuns[1].style.italic, true)
assert.deepEqual(text.styleRuns[1].style.lineHeight, { unit: "PIXELS", value: 24 })

const rotation = find("37:117")
assert.equal(rotation.type, "FRAME")
assert.equal(describeLayer(rotation).label, "Pixso 实例 · 已展开")
assert.equal(rotation.rotation, -90)
expectedMatrix("37:117", [0, 1, 558, -1, 0, 40, 0, 0, 1])
expectedMatrix("I37:117;34:5724", [0, 1, 562, -1, 0, 38, 0, 0, 1])

const bareText = {
  id: "text",
  type: "TEXT",
  characters: "😀",
  fills: [],
  styledTextSegments: [{ start: 0, end: 1 }]
}
const empty = restorePixsoScene(JSON.stringify([bareText]), "空填充")
const importedText = empty.graph.getChildren(empty.page.id)[0]
assert.deepEqual(importedText.fills, [])
assert.deepEqual(importedText.styleRuns, [])
assert.ok(empty.diagnostics.some((item) => item.code === "pixso-text-range"))
assert.throws(() => restorePixsoScene(JSON.stringify([bareText, bareText]), "重复"), /重复/)
let deep: object = bareText
for (let index = 0; index < 130; index++)
  deep = { id: String(index), type: "FRAME", children: [deep] }
assert.throws(() => restorePixsoScene(JSON.stringify([deep]), "过深"), /层级/)
const oversized = Array.from({ length: 50_001 }, (_, index) => ({
  id: "r" + index,
  type: "RECTANGLE",
  removed: true
}))
assert.throws(() => restorePixsoScene(JSON.stringify(oversized), "过多"), /数量/)
const scene = JSON.parse(exportSceneJson(graph, page.id, 0))
const joined = mergeCanvasRoots(scene, { scene, diagnostics }, "merge", domSceneEngine)
const loaded = loadSceneJson(JSON.stringify(joined.scene))
const roots = loaded.graph.getChildren(loaded.pageId)
assert.equal(loaded.revision, 1)
assert.equal(roots.length, 4)
assert.equal(roots[3].x - roots[2].x, roots[1].x - roots[0].x)
assert.equal(roots[3].y - roots[2].y, roots[1].y - roots[0].y)
assert.ok(joined.diagnostics.some((item) => item.nodeId?.startsWith("pixso_merge_")))

const rich = restorePixsoScene(JSON.stringify([
  {
    id: "instance", type: "INSTANCE", mainComponentId: "master", width: 200, height: 80,
    overrides: [{ id: "Iinstance;copy-source", overriddenFields: ["characters"] }],
    children: [{ id: "Iinstance;copy-source", type: "TEXT", name: "Renamed", characters: "Instance text" }]
  },
  {
    id: "sparse", type: "INSTANCE", mainComponent: { id: "master" },
    overrides: [{ id: "copy-source", field: "characters", value: "Sparse text" }]
  },
  {
    id: "variants", type: "COMPONENT_SET", children: [{
      id: "master", type: "COMPONENT", width: 200, height: 80, variantProperties: { State: "On" },
      layoutMode: "GRID", gridTemplateRows: [{ sizing: "FIXED", value: 32 }],
      gridTemplateColumns: [{ sizing: "FR", value: 1 }, { sizing: "AUTO" }],
      gridRowGap: 7, gridColumnGap: 11,
      layoutGrids: [{ pattern: "COLUMNS", count: 3, gutterSize: 8 }],
      children: [{
        id: "copy-source", type: "TEXT", name: "Title", characters: "Master text", fillStyleId: "style-red",
        gridRowAnchorIndex: 0, gridColumnAnchorIndex: 1
      }]
    }]
  },
  {
    id: "section", type: "SECTION", children: [{
      id: "bool", type: "BOOLEAN_OPERATION", booleanOperation: "SUBTRACT",
      children: [{ id: "round", type: "ROUNDED_RECTANGLE", cornerRadius: 4 }]
    }]
  },
  {
    id: "invalid-grid", type: "FRAME", layoutMode: "GRID", gridTemplateRows: [{ sizing: "FR", value: 0 }],
    children: [{ id: "free", type: "RECTANGLE", x: 23, y: 12 }]
  },
  { id: "style-red", type: "STYLE", styleType: "FILL", fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }] }
]), "组件与网格")
const bySource = (sceneGraph: typeof graph, sourceId: string): SceneNode => {
  const node = [...sceneGraph.getAllNodes()].find((item) => item.source.id === sourceId)
  assert.ok(node, sourceId)
  return node
}
const g = rich.graph
const master = bySource(g, "master")
const definition = bySource(g, "copy-source")
const instance = bySource(g, "instance")
const copy = bySource(g, "Iinstance;copy-source")
const sparse = bySource(g, "sparse")
assert.equal(bySource(g, "variants").type, "COMPONENT_SET")
assert.equal(bySource(g, "section").type, "SECTION")
assert.equal(bySource(g, "bool").booleanOperation, "SUBTRACT")
assert.equal(bySource(g, "round").type, "ROUNDED_RECTANGLE")
assert.equal(master.type, "COMPONENT")
assert.equal(master.layoutMode, "GRID")
assert.equal(master.gridColumnGap, 11)
assert.deepEqual(master.gridTemplateColumns, [{ sizing: "FR", value: 1 }, { sizing: "AUTO", value: 0 }])
assert.deepEqual(definition.gridPosition, { row: 1, column: 2, rowSpan: 1, columnSpan: 1 })
assert.equal(master.layoutGrids[0].count, 3)
assert.equal(bySource(g, "invalid-grid").layoutMode, "NONE")
assert.equal(bySource(g, "free").x, 23)
assert.ok(rich.diagnostics.some(({ code }) => code === "pixso-grid-tracks"))
assert.equal(instance.type, "INSTANCE")
assert.equal(instance.componentId, master.id)
assert.equal(copy.componentId, definition.id)
assert.equal(instance.instanceOverrides.descendants.get(copy.id)?.get("text"), true)
assert.equal(g.getChildren(sparse.id)[0].text, "Sparse text")
assert.equal(g.getChildren(sparse.id)[0].componentId, definition.id)
assert.equal(definition.fillStyleId, "style-red")
assert.equal(definition.fills[0].color.r, 1)
assert.equal(g.getPages().length, 1)
assert.equal(bySource(g, "style-red").parentId, internalCanvas(g).id)
g.updateNode(definition.id, { text: "Updated master" })
g.syncInstances(master.id)
assert.equal(copy.text, "Instance text")
instance.instanceOverrides.descendants.get(copy.id)!.set("sourceComponentId", definition.id)
instance.instanceOverrides.descendants.get(copy.id)!.set("fillStyleId", definition.fillStyleId)
g.updateNode(master.id, { componentPropertyDefinitions: [
  { id: "swap-prop", name: "Swap", type: "INSTANCE_SWAP", defaultValue: master.id }
] })
g.updateNode(instance.id, { componentPropertyAssignments: { "swap-prop": master.id } })
instance.instanceOverrides.self.set("componentPropertyAssignments/swap-prop", master.id)

const richScene = JSON.parse(exportSceneJson(g, rich.page.id, 0))
const targetBundle = domSceneEngine.create("Target").serialize()
const target = targetBundle.scene
const richMerge = mergeCanvasRoots(target, { scene: richScene, diagnostics: rich.diagnostics }, "rich", domSceneEngine)
const mergedRich = loadSceneJson(JSON.stringify(richMerge.scene)).graph
const newInstance = bySource(mergedRich, "instance")
const newMaster = bySource(mergedRich, "master")
const newDefinition = bySource(mergedRich, "copy-source")
const newCopy = bySource(mergedRich, "Iinstance;copy-source")
assert.equal(newInstance.componentId, newMaster.id)
const property = newMaster.componentPropertyDefinitions[0]
assert.notEqual(property.id, "swap-prop")
assert.equal(property.defaultValue, newMaster.id)
assert.equal(newInstance.componentPropertyAssignments[property.id], newMaster.id)
assert.equal(newInstance.instanceOverrides.self.get("componentPropertyAssignments/" + property.id), newMaster.id)
assert.equal(newCopy.componentId, newDefinition.id)
assert.equal(newInstance.instanceOverrides.descendants.get(newCopy.id)?.get("text"), true)
assert.equal(newInstance.instanceOverrides.descendants.get(newCopy.id)?.get("sourceComponentId"), newDefinition.id)
assert.notEqual(newDefinition.fillStyleId, "style-red")
const newStyle = [...mergedRich.getAllNodes()].find((node) => node.source.id === newDefinition.fillStyleId)
assert.equal(newStyle?.sharedStyleType, "FILL")
assert.equal(newInstance.instanceOverrides.descendants.get(newCopy.id)?.get("fillStyleId"), newStyle?.source.id)
assert.equal(newStyle?.parentId, internalCanvas(mergedRich).id)
assert.equal(mergedRich.getPages().length, 1)

const instancePage = g.addPage("只有实例")
g.reparentNode(instance.id, instancePage.id)
const partialScene = JSON.parse(exportSceneJson(g, instancePage.id, 0))
const partialMerge = mergeCanvasRoots(target, { scene: partialScene, diagnostics: [] }, "partial", domSceneEngine)
const mergedPartial = loadSceneJson(JSON.stringify(partialMerge.scene)).graph
const detached = bySource(mergedPartial, "instance")
const detachedCopy = bySource(mergedPartial, "Iinstance;copy-source")
assert.equal(detached.type, "FRAME")
assert.equal(detached.componentId, null)
assert.deepEqual(detached.componentPropertyAssignments, {})
assert.equal(detachedCopy.componentId, null)
assert.equal(detachedCopy.text, "Instance text")
assert.equal(describeLayer(detached).label, "Pixso 实例 · 已展开")
assert.ok(partialMerge.diagnostics.some(({ code }) => code === "pixso-instance-dependency"))

const cyclic = restorePixsoScene(JSON.stringify([
  { id: "a", type: "COMPONENT", children: [{ id: "b-instance", type: "INSTANCE", componentId: "b" }] },
  { id: "b", type: "COMPONENT", children: [{ id: "a-instance", type: "INSTANCE", componentId: "a" }] }
]), "循环组件")
assert.equal(bySource(cyclic.graph, "b-instance").type, "INSTANCE")
assert.equal(bySource(cyclic.graph, "a-instance").type, "FRAME")

const pngA = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
    "base64"
  )
)
const pngB = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
  )
)
const embeddedHash = "69b5845008d42c4e738bf8c86a42567401c2c8ae"
const imageNodes = [
  {
    id: "30:5013",
    type: "RECTANGLE",
    name: "如何科学规划养老 1",
    width: 1115.9638671875,
    height: 462.1260986328125,
    fills: [
      {
        type: "IMAGE",
        blendMode: "NORMAL",
        opacity: 1,
        visible: true,
        scaleMode: "FILL",
        scalingFactor: 0.5,
        imageTransform: [
          [1, 0, 0],
          [0, 1, 0]
        ],
        imageHash: embeddedHash.toUpperCase(),
        rotation: 0,
        filters: {
          contrast: 0.25,
          exposure: 0,
          highlights: 0,
          hue: 0.5,
          shadows: 0,
          temperature: -0.1,
          tint: 0,
          saturation: 0
        }
      },
      {
        type: "IMAGE",
        scaleMode: "CROP",
        imageTransform: [
          [0.5, 0, 0.25],
          [0, 0.5, 0.25]
        ],
        imageHash: embeddedHash,
        rotation: 90
      },
      {
        type: "IMAGE",
        scaleMode: "TILE",
        scalingFactor: 0.5,
        imageHash: embeddedHash
      }
    ]
  }
]
const restoredWithImages = restorePixsoScene(JSON.stringify(imageNodes), "嵌入图片", {
  [embeddedHash]: pngA,
  unused_image: pngB
})
const imageRect = restoredWithImages.graph.getChildren(restoredWithImages.page.id)[0]
assert.equal(restoredWithImages.graph.images.size, 1)
assert.deepEqual(restoredWithImages.graph.images.get(embeddedHash), pngA)
assert.equal(restoredWithImages.graph.images.has("unused_image"), false)
assert.equal(
  restoredWithImages.diagnostics.some((item) => item.code === "pixso-image-placeholder"),
  false
)
assert.equal(imageRect.fills[0].type, "IMAGE")
assert.equal(imageRect.fills[0].imageHash, embeddedHash)
assert.ok(imageRect.fills.every((fill) => fill.imageHash === embeddedHash))
assert.equal(imageRect.fills[0].imageScaleMode, "FILL")
assert.equal(imageRect.fills[0].imageTransform, undefined)
assert.equal(imageRect.fills[0].scale, undefined)
assert.deepEqual(imageRect.fills[0].filters, { contrast: 0.25, temperature: -0.1, hue: 0.5 })
assert.equal(imageRect.fills[1].imageScaleMode, "CROP")
assert.deepEqual(imageRect.fills[1].imageTransform, {
  m00: 0.5,
  m01: 0,
  m02: 0.25,
  m10: 0,
  m11: 0.5,
  m12: 0.25
})
assert.equal(imageRect.fills[1].imageRotation, 90)
assert.equal(imageRect.fills[2].imageScaleMode, "TILE")
assert.equal(imageRect.fills[2].scale, 0.5)

const imageScene = JSON.parse(
  exportSceneJson(restoredWithImages.graph, restoredWithImages.page.id, 0)
)
const collidingResult = restorePixsoScene(JSON.stringify(imageNodes), "冲突图片", {
  [embeddedHash]: pngB
})
const collidingJson = JSON.parse(exportSceneJson(collidingResult.graph, collidingResult.page.id, 0))
const mergedImages = mergeCanvasRoots(
  imageScene,
  { scene: collidingJson, images: Object.fromEntries(collidingResult.graph.images), diagnostics: collidingResult.diagnostics },
  "img-merge",
  domSceneEngine,
  undefined,
  collidingJson.pageId,
  undefined,
  Object.fromEntries(restoredWithImages.graph.images)
)
const loadedMerged = loadSceneJson(JSON.stringify(mergedImages.scene), new Map(Object.entries(mergedImages.images)))
assert.equal(loadedMerged.graph.images.size, 2)
assert.deepEqual(loadedMerged.graph.images.get(embeddedHash), pngA)
assert.deepEqual(loadedMerged.graph.images.get(`${embeddedHash}_1`), pngB)
const mergedRoots = loadedMerged.graph.getChildren(loadedMerged.pageId)
assert.equal(mergedRoots[1].fills[0].imageHash, `${embeddedHash}_1`)
assert.deepEqual(mergedRoots[1].fills[0].filters, imageRect.fills[0].filters)

const sceneSize = Buffer.byteLength(JSON.stringify(imageScene))
const budget = { maxBytes: sceneSize, errorMessage: "Pixso 画布超过大小限制" }
assert.equal(
  Buffer.byteLength(
    exportSceneJson(restoredWithImages.graph, restoredWithImages.page.id, 0, budget)
  ),
  sceneSize
)
assert.throws(
  () =>
    exportSceneJson(restoredWithImages.graph, restoredWithImages.page.id, 0, {
      ...budget,
      maxBytes: sceneSize - 1
    }),
  /Pixso 画布超过大小限制/
)

const oversizedStructuralGraph = new SceneGraph()
const oversizedStructuralPage = oversizedStructuralGraph.addPage("x".repeat(CANVAS_SCENE_BYTES + 1024))
assert.throws(
  () =>
    exportSceneJson(oversizedStructuralGraph, oversizedStructuralPage.id, 0, {
      maxBytes: CANVAS_SCENE_BYTES,
      errorMessage: "Pixso 画布超过 64 MiB"
    }),
  /Pixso 画布超过 64 MiB/
)

class OversizedImage extends Uint8Array {
  override [Symbol.iterator](): ArrayIterator<number> {
    throw new Error("Image bytes were materialized before checking the scene budget")
  }
}
restoredWithImages.graph.images.set(embeddedHash, new OversizedImage(9 * 1024 * 1024).fill(255))
assert.doesNotThrow(() => exportSceneJson(restoredWithImages.graph, restoredWithImages.page.id, 0, {
  maxBytes: CANVAS_SCENE_BYTES,
  errorMessage: "Pixso 画布超过 64 MiB"
}))
const overAssets = new Uint8Array(CANVAS_MAX_ASSETS_BYTES + 1)
assert.throws(() => exportSceneBundle(
  { ...restoredWithImages.graph, images: new Map([["oversized", overAssets]]) },
  restoredWithImages.page.id,
  0
), /画布资源超过大小限制/)

const imagePaint = { type: "IMAGE", imageHash: embeddedHash }
const textWithImage = restorePixsoScene(
  JSON.stringify([
    {
      id: "styled-text",
      type: "TEXT",
      characters: "字",
      styledTextSegments: [{ start: 0, end: 1, fills: [imagePaint] }]
    }
  ]),
  "文字样式图片",
  { [embeddedHash]: pngA }
)
const [styledText] = textWithImage.graph.getChildren(textWithImage.page.id)
assert.equal(styledText.styleRuns[0].style.fills?.[0].type, "SOLID")
assert.ok(textWithImage.diagnostics.some((item) => item.code === "pixso-image-placeholder"))
assert.equal(textWithImage.graph.images.size, 0)

const vectorWithImage = {
  id: "vector",
  type: "VECTOR",
  vectorNetwork: {
    vertices: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 0, y: 10 }
    ],
    segments: [
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 0 }
    ],
    regions: [{ windingRule: "NONZERO", loops: [[0, 1, 3]], fills: [imagePaint] }]
  },
  vectorPaths: [{ windingRule: "NONZERO", data: "M 0 0 L 10 0 L 0 10 Z" }]
}
const fallback = restorePixsoScene(JSON.stringify([vectorWithImage]), "矢量回退", {
  [embeddedHash]: pngA
})
const [fallbackVector] = fallback.graph.getChildren(fallback.page.id)
assert.ok(fallbackVector.vectorNetwork?.regions.length)
assert.ok(fallback.diagnostics.some((item) => item.code === "pixso-vector-network"))
assert.equal(fallback.graph.images.size, 0)

vectorWithImage.vectorNetwork.regions[0].loops = [[0, 1, 2]]
const validVector = restorePixsoScene(JSON.stringify([vectorWithImage]), "矢量区域图片", {
  [embeddedHash]: pngA
})
const [regionVector] = validVector.graph.getChildren(validVector.page.id)
assert.equal(regionVector.vectorNetwork?.regions[0].fills?.[0].imageHash, embeddedHash)
assert.equal(validVector.graph.images.size, 1)

const wrapped = restorePixsoScene(JSON.stringify({ document: { type: "DOCUMENT", children: [
  { id: "pixso-home", type: "CANVAS", name: "首页", children: [
    { id: "first", type: "FRAME", name: "首页画板", width: 960, height: 600 }
  ] },
  { id: "pixso-empty", type: "CANVAS", name: "空页面", children: [] },
  { id: "pixso-detail", type: "CANVAS", name: "明细", children: [
    { id: "second", type: "FRAME", name: "明细画板", x: 480, y: 300, width: 120, height: 90 }
  ] }
] } }), "项目包")
const wrappedPages = wrapped.graph.getPages()
assert.deepEqual(wrappedPages.map(({ name, childIds }) => [name, childIds.length]),
  [["首页", 1], ["空页面", 0], ["明细", 1]])
const wrappedScene = JSON.parse(exportSceneJson(wrapped.graph, wrapped.page.id, 0))
const selectedMerge = mergeCanvasRoots(target, { scene: wrappedScene, diagnostics: [] },
  "selected-page", domSceneEngine, undefined, wrappedPages[2].id)
const selectedResult = loadSceneJson(JSON.stringify(selectedMerge.scene))
const insertedPages = selectedResult.graph.getChildren(selectedResult.pageId)
assert.ok(insertedPages.some(node => node.name === "明细画板"))
assert.ok(!insertedPages.some(node => node.name === "首页画板"))
assert.throws(() => mergeCanvasRoots(target, { scene: wrappedScene, diagnostics: [] },
  "empty-page", domSceneEngine, undefined, wrappedPages[1].id), /页面或导入画板无效/)

console.log("Pixso editable scene, geometry, diagnostics and selected-page merge passed")

const restore = (nodes: unknown[]): ReturnType<typeof restorePixsoScene> =>
  restorePixsoScene(JSON.stringify(nodes), "Pixso fidelity")
const sourceNode = (result: { graph: typeof graph }, id: string): SceneNode => {
  const node = [...result.graph.getAllNodes()].find((candidate) => candidate.source.id === id)
  assert.ok(node, id)
  return node
}
const close = (actual: number, expected: number): void =>
  assert.ok(Math.abs(actual - expected) < 0.0002, `${actual} differs from ${expected}`)

const fidelity = restore([...pixsoSortAndChevron, pixsoCalendar])
const flipped = sourceNode(fidelity, "sort-bottom")
assert.equal(flipped.flipY, true)
assert.equal(flipped.width, 5.744140625)
assert.equal(flipped.height, 4.101806640625)
close(flipped.vectorNetwork!.vertices[2].x, 5.7441)
assert.equal(flipped.strokeAlign, "CENTER")

const chevron = sourceNode(fidelity, "I14:1389;2:64655")
close(chevron.width, 10.6667)
close(chevron.height, 5.3333)
const chevronTransform = getWorldMatrix(chevron, fidelity.graph)
const expectedChevronTransform = [0, -1, 10.666666, 1, 0, 2.6666665, 0, 0, 1]
expectedChevronTransform.forEach((term, index) => close(chevronTransform[index], term))
assert.equal(chevron.vectorNetwork!.vertices[0].strokeCap, "ROUND")
close(chevron.vectorNetwork!.vertices[2].x, 10.6667)
assert.deepEqual(chevron.vectorNetwork!.regions, [])

const chevronExport = pixsoSortAndChevron[1].children[0]
const chevronInput = { ...chevronExport, id: "path-fallback", vectorNetwork: undefined }
const openPaths = restore([
  { ...chevronInput, vectorPaths: [{ data: "M0 0 h10 v4", windingRule: "EVENODD" }] },
  {
    ...chevronInput,
    id: "no-winding",
    vectorPaths: [{ data: "M0 0 h10 v4 Z", windingRule: "NONE" }]
  },
  {
    ...chevronInput,
    id: "explicit-open",
    vectorNetwork: { regions: [] },
    fills: [{ type: "SOLID", color: { r: 1 } }],
    vectorPaths: [{ data: "M0 0 h10 v4 Z", windingRule: "EVENODD" }]
  },
  { id: "line-default", type: "LINE", width: 10 }
])
for (const id of ["path-fallback", "no-winding", "explicit-open"])
  assert.deepEqual(sourceNode(openPaths, id).vectorNetwork!.regions, [])
assert.equal(sourceNode(openPaths, "line-default").strokeAlign, "CENTER")

assert.equal(sourceNode(fidelity, "2:112144").booleanOperation, "SUBTRACT")
assert.equal(sourceNode(fidelity, "calendar-union").booleanOperation, "UNION")
assert.equal(sourceNode(fidelity, "calendar-base").vectorNetwork!.vertices[2].y, 22 / 3)
const explicit = {
  ...pixsoCalendar.children[0].children[0],
  id: "explicit-union",
  booleanOperation: "UNION"
}
assert.equal(sourceNode(restore([explicit]), explicit.id).booleanOperation, "UNION")

const alreadyScaled = restore([
  {
    id: "already-scaled",
    type: "INSTANCE",
    width: 16,
    height: 16,
    children: [
      {
        ...chevronInput,
        width: 10,
        height: 4,
        vectorNetwork: {
          vertices: [
            { x: 0, y: 0 },
            { x: 5, y: 4 },
            { x: 10, y: 0 }
          ],
          segments: [
            { start: 0, end: 1, tangentStart: { x: 1, y: 1 } },
            { start: 1, end: 2 }
          ],
          regions: []
        },
        vectorPaths: [{ data: "M0 0 L5 4 L10 0", windingRule: "NONE" }]
      }
    ]
  }
])
assert.deepEqual(
  sourceNode(alreadyScaled, "path-fallback").vectorNetwork!.segments[0].tangentStart,
  { x: 1, y: 1 }
)

const curvedPath = { data: "M 0 0 C 0 5.333333 8 5.333333 8 0", windingRule: "NONE" }
const curvedInput = {
  id: "curve",
  type: "VECTOR",
  width: 8,
  height: 4,
  vectorNetwork: {
    vertices: [{ x: 0, y: 0, cornerRadius: 1.5 }, { x: 12, y: 0 }],
    segments: [{ start: 0, end: 1, tangentStart: { x: 0, y: 8 }, tangentEnd: { x: 0, y: 8 } }],
    regions: []
  },
  vectorPaths: [curvedPath]
}
const curves = restore([{
  id: "curve-instance",
  type: "INSTANCE",
  children: [
    curvedInput,
    { ...curvedInput, id: "malformed-sibling-path", vectorPaths: [curvedPath, { data: "invalid" }] }
  ]
}])
const curved = sourceNode(curves, "curve").vectorNetwork!
close(curved.segments[0].tangentStart.y, 16 / 3)
close(curved.vertices[0].cornerRadius!, 1)
assert.equal(sourceNode(curves, "malformed-sibling-path").vectorNetwork!.vertices[1].x, 12)

// A resized Pixso ring can retain the old network even outside a component instance.
const arc = {
  id: "ring-arc", type: "VECTOR", width: 50.4, height: 50.4,
  strokeWeight: 16, strokes: [{ type: "SOLID", color: { r: 1 } }],
  fills: [{ type: "SOLID", color: { g: 1 } }],
  vectorNetwork: {
    vertices: [{ x: 0, y: 0, strokeCap: "ROUND" }, { x: 53.76, y: 53.76 }],
    segments: [{ start: 1, end: 0, tangentStart: { x: -29.69083, y: 0 }, tangentEnd: { x: 0, y: 29.69083 } }],
    regions: []
  },
  vectorPaths: [{ data: "M50.4 50.4 C22.5648 50.4 0 27.8352 0 0", windingRule: "EVENODD" }]
}
const rings = restore([
  arc,
  { ...arc, id: "current-arc", width: 53.76, height: 53.76,
    vectorPaths: [{ data: "M53.76 53.76 C24.06917 53.76 0 29.69083 0 0", windingRule: "EVENODD" }] },
  { ...arc, id: "closed", vectorNetwork: {
    ...arc.vectorNetwork, segments: [...arc.vectorNetwork.segments, { start: 0, end: 1 }]
  }, vectorPaths: [{ data: arc.vectorPaths[0].data + " Z" }] },
  { ...arc, id: "fill-only", strokes: [] },
  { ...arc, id: "different-curve", vectorPaths: [{ data: "M50.4 50.4 C10 50.4 0 10 0 0" }] },
  { ...arc, id: "inset", width: 56, height: 56 },
  { ...arc, id: "bad-path", vectorPaths: [{ data: "M50.4 50.4 C22" }] },
  { ...arc, id: "no-regions", vectorNetwork: { ...arc.vectorNetwork, regions: undefined } }
])
const ringArc = sourceNode(rings, arc.id)
close(ringArc.vectorNetwork!.vertices[1].x, 50.4)
close(ringArc.vectorNetwork!.segments[0].tangentStart.x, -27.8352)
close(ringArc.vectorNetwork!.segments[0].tangentEnd.y, 27.8352)
assert.equal(ringArc.vectorNetwork!.vertices[0].strokeCap, "ROUND")
assert.equal(ringArc.strokes[0].weight, 16)
assert.equal(ringArc.fills[0].color.g, 1)
assert.equal(ringArc.fills[0].visible, false)
assert.equal(sourceNode(rings, "current-arc").fills[0].visible, false)
for (const id of ["closed", "fill-only", "different-curve", "inset", "bad-path", "no-regions"]) {
  assert.equal(sourceNode(rings, id).vectorNetwork!.vertices[1].x, 53.76)
  assert.equal(sourceNode(rings, id).fills[0].visible, true)
}

const paintStyle = {
  id: "style-blue",
  type: "FRAME",
  styleType: "FILL",
  fills: [{ type: "SOLID", color: { b: 1 } }]
}
const richTextInput = {
  id: "styled-runs",
  type: "TEXT",
  characters: "AB",
  fills: "mixed",
  maxLines: 1,
  styledTextSegments: [
    { start: 0, end: 1, fillStyleId: "style-blue" },
    { start: 1, end: 2, fillStyleId: "missing", fills: [{ type: "SOLID", color: { r: 1 } }] }
  ]
}
const compat = restore([
  richTextInput,
  paintStyle,
  { ...richTextInput, id: "empty-runs", fills: [], textTruncation: "DISABLED" },
  {
    id: "side-weights",
    type: "RECTANGLE",
    strokeWeight: 1,
    strokeTopWeight: 0,
    individualStrokeWeights: { top: 5, right: 2 },
    strokes: [{ type: "SOLID", color: { b: 1 } }]
  },
  {
    id: "zero-weight",
    type: "RECTANGLE",
    strokeWeight: 0,
    strokes: [{ type: "SOLID", color: { b: 1 } }]
  }
])
const runs = sourceNode(compat, "styled-runs")
assert.equal(runs.textTruncation, "ENDING")
assert.equal(runs.fills[0].color.b, 1)
assert.equal(runs.styleRuns[0].style.fillStyleId, paintStyle.id)
assert.equal(runs.styleRuns[0].style.fills?.[0].color.b, 1)
assert.equal(runs.styleRuns[1].style.fills?.[0].color.r, 1)
assert.ok(compat.diagnostics.some(({ code }) => code === "pixso-style-dependency"))
const intentionallyEmpty = sourceNode(compat, "empty-runs")
assert.deepEqual(intentionallyEmpty.fills, [])
assert.equal(intentionallyEmpty.textTruncation, "DISABLED")
const weighted = sourceNode(compat, "side-weights")
assert.equal(weighted.independentStrokeWeights, true)
assert.deepEqual(
  [
    weighted.borderTopWeight,
    weighted.borderRightWeight,
    weighted.borderBottomWeight,
    weighted.borderLeftWeight
  ],
  [0, 2, 0, 0]
)
assert.equal(sourceNode(compat, "zero-weight").strokes[0].weight, 0)
const compatMerge = mergeCanvasRoots(
  target,
  {
    scene: JSON.parse(exportSceneJson(compat.graph, compat.page.id, 0)),
    diagnostics: []
  },
  "pixso-text-runs",
  domSceneEngine
)
const mergedRuns = sourceNode(loadSceneJson(JSON.stringify(compatMerge.scene)), "styled-runs")
assert.notEqual(mergedRuns.styleRuns[0].style.fillStyleId, "style-blue")
assert.ok(mergedRuns.styleRuns[0].style.fillStyleId)
assert.equal(mergedRuns.styleRuns[0].style.fills?.[0].color.b, 1)

const table = restore([pixsoColumnTable()])
const cell = sourceNode(table, "I2:111828;row-1")
const seam = (node: SceneNode): SceneNode["pluginData"][number] | undefined =>
  node.pluginData.find(
    ({ pluginId, key }) => pluginId === "cmb-design-canvas" && key === "pixso-table-edges"
  )
assert.ok(seam(cell))
assert.equal(cell.x, 0)
assert.equal(cell.y, 48)
assert.equal(cell.width, 108)
assert.equal(getWorldMatrix(cell, table.graph)[2], -2157.5714111328125)
const tableMerge = mergeCanvasRoots(
  target,
  {
    scene: JSON.parse(exportSceneJson(table.graph, table.page.id, 0)),
    diagnostics: []
  },
  "pixso-table",
  domSceneEngine
)
const reopenedCell = sourceNode(loadSceneJson(JSON.stringify(tableMerge.scene)), "I2:111828;row-1")
assert.deepEqual(seam(reopenedCell), seam(cell))
assert.deepEqual(
  [reopenedCell.x, reopenedCell.y, reopenedCell.width, reopenedCell.height],
  [0, 48, 108, 68]
)
assert.equal(seam(sourceNode(restore([pixsoColumnTable(1)]), "I2:111828;row-1")), undefined)

console.log("Pixso instance vectors, table seams, stroke weights and text compatibility passed")
