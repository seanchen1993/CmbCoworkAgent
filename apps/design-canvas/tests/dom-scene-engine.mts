import assert from "node:assert/strict"
import type { SceneNode } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { computeLayout } from "@open-pencil/core/layout"
import { headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import { internalCanvas } from "@open-pencil/scene-graph/shared-styles"
import sharp from "sharp"
import { domSceneEngine } from "../src/dom-scene-engine"
import { exportSceneJson, loadSceneJson } from "../src/scene-json"
import {
  compileDomToScene,
  mergeDomArtboard,
  type CompiledDomScene,
  type DomSnapshotNode,
  type DomSceneEngine
} from "../../../src/main/services/design/canvas/dom-to-scene"

const box = (x: number, y: number, width: number, height: number): DomSnapshotNode["bounds"] =>
  ({ x, y, width, height })
const rect = (x: number, y: number): DomSnapshotNode => ({
  kind: "box",
  name: "tile",
  style: { backgroundColor: "rgb(64, 32, 2)" },
  bounds: box(x, y, 20, 10)
})
const row = (
  style: Record<string, string>,
  children: DomSnapshotNode[],
  width = 70
): DomSnapshotNode => ({
  kind: "box",
  name: "flex",
  bounds: box(0, 0, width, 40),
  style: {
    display: "flex",
    flexDirection: "row",
    flexWrap: "nowrap",
    justifyContent: "flex-start",
    alignItems: "flex-start",
    columnGap: "8px",
    rowGap: "3px",
    ...style
  },
  children
})
const compile = (node: DomSnapshotNode): CompiledDomScene =>
  compileDomToScene(
    { title: "Offline", bounds: box(0, 0, 100, 100), children: [node] },
    {},
    domSceneEngine
  )
const getLayout = (compiled: CompiledDomScene): SceneNode => {
  const { graph } = loadSceneJson(JSON.stringify(compiled.scene), new Map(Object.entries(compiled.images)))
  return graph.getChildren(compiled.artboardId)[0]
}
assert.equal(getLayout(compile(row({}, [rect(0, 0), rect(28, 0)]))).layoutMode, "HORIZONTAL")
assert.equal(
  getLayout(compile(row({ flexDirection: "column" }, [rect(0, 0), rect(0, 13)]))).layoutMode,
  "VERTICAL"
)
assert.equal(
  getLayout(compile(row({ flexWrap: "wrap" }, [rect(0, 0), rect(0, 13)], 38))).layoutWrap,
  "WRAP"
)
assert.equal(getLayout(compile(row({}, [rect(0, 0), rect(30, 0)]))).layoutMode, "HORIZONTAL")
const fallback = compile(row({}, [rect(0, 0), rect(31, 0)]))
assert.equal(getLayout(fallback).layoutMode, "NONE")
assert.equal(fallback.diagnostics[0].code, "layout_fallback")
const merged = mergeDomArtboard(fallback.scene, fallback, "merge", domSceneEngine)
const { graph, pageId, revision } = loadSceneJson(JSON.stringify(merged.scene), new Map(Object.entries(merged.images)))
assert.equal(revision, 1)
assert.equal(graph.getChildren(pageId).length, 2)
assert.ok(graph.getNode(merged.artboardId)!.x >= 148 || graph.getNode(merged.artboardId)!.y >= 148)
assert.deepEqual(mergeDomArtboard(fallback.scene, fallback, "merge", domSceneEngine), merged)
const sharedJson = exportSceneJson(graph, pageId, revision)
assert.match(sharedJson, /"\$canvasBase"/)
const restored = loadSceneJson(sharedJson)
const [baseRect, otherRect] = [...restored.graph.nodes.values()].filter(node => node.type === "RECTANGLE")
assert.notEqual(baseRect.fills, otherRect.fills)
const savedOpacity = baseRect.fills[0].opacity
restored.graph.updateNode(otherRect.id, { fills: [{ ...otherRect.fills[0], opacity: 0.4 }] })
const reopened = loadSceneJson(exportSceneJson(restored.graph, pageId, revision + 1))
assert.equal(reopened.graph.getNode(baseRect.id)!.fills[0].opacity, savedOpacity)
assert.equal(reopened.graph.getNode(otherRect.id)!.fills[0].opacity, 0.4)
assert.equal(reopened.revision, revision + 1)
console.log("OpenPencil DOM compiler round-trip and Taffy geometry passed")

const pixel = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1cAAAAASUVORK5CYII=",
    "base64"
  )
)
const otherPixel = pixel.slice()
otherPixel[otherPixel.length - 1] ^= 1
const imageNode: DomSnapshotNode = {
  kind: "box",
  name: "image",
  style: {},
  bounds: box(0, 0, 20, 20),
  asset: "image"
}
const imageScene = (bytes: Uint8Array): CompiledDomScene =>
  compileDomToScene(
    { title: "Image", bounds: box(0, 0, 100, 100), children: [imageNode] },
    { image: { hash: "shared-key", bytes } },
    domSceneEngine
  )
const first = imageScene(pixel)
const second = imageScene(otherPixel)
const joinedBundle = mergeDomArtboard(first.scene, second, "images", domSceneEngine, first.images)
const joined = loadSceneJson(JSON.stringify(joinedBundle.scene), new Map(Object.entries(joinedBundle.images)))
assert.deepEqual([...joined.graph.images.keys()], ["shared-key", "shared-key_1"])
assert.equal(
  [...joined.graph.getAllNodes()].find(
    (node) => node.id.startsWith("dom_images_") && node.name === "image"
  )?.fills[0]?.imageHash,
  "shared-key_1"
)
const identicalBundle = mergeDomArtboard(first.scene, first, "same", domSceneEngine, first.images)
const identical = loadSceneJson(JSON.stringify(identicalBundle.scene), new Map(Object.entries(identicalBundle.images)))
assert.equal(identical.graph.images.size, 1)

const rich = compile({ kind: "box", name: "p", tag: "p", bounds: box(4, 8, 80, 20), style: {}, children: [
  { kind: "text", name: "你好", text: "你好 ", bounds: box(4, 8, 36, 18), style: { fontWeight: "400" } },
  { kind: "text", name: "世界", text: "🌍世界", bounds: box(40, 8, 40, 18),
    style: { fontWeight: "700", color: "rgb(255, 0, 0)", textDecorationLine: "underline" } }
] })
const richGraph = loadSceneJson(JSON.stringify(rich.scene)).graph
const richText = richGraph.getChildren(richGraph.getChildren(rich.artboardId)[0].id)[0]
assert.equal(richText.text, "你好 🌍世界")
assert.equal(richText.textAutoResize, "NONE")
assert.deepEqual([richText.x, richText.y, richText.width, richText.height], [0, 0, 76, 18])
assert.equal(richText.styleRuns.length, 1)
assert.deepEqual([richText.styleRuns[0].start, richText.styleRuns[0].length], [3, 4])
assert.equal(richText.styleRuns[0].style.fontWeight, 700)
assert.equal(richText.styleRuns[0].style.textDecoration, "UNDERLINE")
assert.equal(richText.styleRuns[0].style.fills?.[0].color.r, 1)
assert.equal(rich.summary?.editableTexts, 1)
console.log("OpenPencil rich text and measured geometry round-trip passed")

const grid = compile({ kind: "box", tag: "section", name: "grid", bounds: box(0, 0, 100, 40),
  style: { display: "grid", gridTemplateColumns: "45px 45px", gridTemplateRows: "40px", columnGap: "10px" },
  layout: { display: "grid", position: "static", gridColumns: "repeat(2, 1fr)", gridRows: "40px" },
  children: [{ ...rect(0, 0), bounds: box(0, 0, 100, 40), style: { gridColumnStart: "1", gridColumnEnd: "span 2", gridRowStart: "1" } }]
})
const gridGraph = loadSceneJson(JSON.stringify(grid.scene)).graph
const gridRoot = gridGraph.getChildren(grid.artboardId)[0]
assert.equal(gridRoot.layoutMode, "GRID", JSON.stringify(grid.diagnostics))
const gridChild = gridGraph.getChildren(gridRoot.id)[0]
assert.deepEqual(gridChild.gridPosition, { row: 1, column: 1, rowSpan: 1, columnSpan: 2 })
gridGraph.updateNode(gridRoot.id, { width: 120 })
computeLayout(gridGraph, gridRoot.id)
assert.equal(gridChild.width, 120)

const grown = getLayout(compile(row({}, [
  { ...rect(0, 0), bounds: box(0, 0, 31, 10), style: { flexBasis: "0px", flexGrow: "1" } },
  { ...rect(39, 0), bounds: box(39, 0, 31, 10), style: { flexBasis: "0px", flexGrow: "1" } }
])))
assert.equal(grown.layoutMode, "HORIZONTAL")

const turned = compile({ ...rect(12, 8), bounds: box(12, 8, 20, 10),
  transform: { rotation: 90, flipX: true, flipY: false, originX: 0, originY: 0, x: 0, y: 0 } })
const turnedGraph = loadSceneJson(JSON.stringify(turned.scene)).graph
const turnedLayer = turnedGraph.getChildren(turned.artboardId)[0]
assert.equal(turnedLayer.flipX, true)
const world = getAxisAlignedWorldBounds(turnedLayer, turnedGraph)
assert.deepEqual([world.x, world.y, world.width, world.height].map(Math.round), [2, -12, 10, 20])

const clipped = compile({ kind: "box", tag: "div", name: "clip", bounds: box(10, 20, 40, 30),
  style: { overflowX: "clip", overflowY: "visible" }, children: [rect(20, 70)] })
const clippedGraph = loadSceneJson(JSON.stringify(clipped.scene)).graph
const container = clippedGraph.getChildren(clipped.artboardId)[0]
const clip = clippedGraph.getChildren(container.id)[0]
assert.equal(container.clipsContent, false)
assert.equal(clip.clipsContent, true)
assert.equal(clip.width, 40)
assert.ok(clip.height > 30)
assert.equal(getAxisAlignedWorldBounds(clippedGraph.getChildren(clip.id)[0], clippedGraph).y, 70)

const cropped = compileDomToScene({ title: "image", bounds: box(0, 0, 100, 100), children: [{
  ...imageNode, tag: "img", bounds: box(0, 0, 80, 40), intrinsicSize: { width: 10, height: 10 },
  style: { objectFit: "cover", objectPosition: "right bottom" }
}] }, { image: { hash: "test-image", bytes: pixel } }, domSceneEngine)
assert.equal(getLayout(cropped).fills[0].imageScaleMode, "CROP")
assert.equal(getLayout(cropped).fills[0].imageTransform?.m12, 0.5)
console.log("OpenPencil Grid spans, flex fill, crop, rotation and clipping passed")

const green = new Uint8Array(await sharp({ create: { width: 14, height: 14, channels: 4, background: "#51a344" } }).png().toBuffer())
const orange = new Uint8Array(await sharp({ create: { width: 14, height: 14, channels: 4, background: "#ff8833" } }).png().toBuffer())
const card = (y: number, text: string, image: string, token: string): DomSnapshotNode => ({
  kind: "box", tag: "article", name: "article", bounds: box(8, y, 84, 33), style: {
    display: "block", backgroundColor: "rgb(23, 51, 90)"
  }, tokenRefs: { backgroundColor: token }, children: [
    { kind: "text", name: text, text, bounds: box(15, y + 7, 48, 16), style: {
      fontSize: "14px", fontFamily: "Inter", color: "rgb(255, 255, 255)"
    }, tokenRefs: { fontSize: "--font-size-label" } },
    { kind: "box", name: "img", tag: "img", bounds: box(69, y + 8, 14, 14), style: {}, asset: image }
  ]
})
const design = { title: "Components", bounds: box(0, 0, 100, 100),
  customProperties: [{ name: "--color-card", value: "#17335a" }, { name: "--color-selected", value: "#17335a" },
    { name: "--font-size-label", value: "14px" }],
  children: [card(8, "Alpha", "green", "--color-card"), card(50, "Beta", "orange", "--color-selected")] }
const cardAssets = { green: { hash: "green", bytes: green }, orange: { hash: "orange", bytes: orange } }
const plainEngine: DomSceneEngine = { ...domSceneEngine, create(title) {
  const builder = domSceneEngine.create(title)
  return { ...builder, readTokenFields: undefined, installTokens: undefined, componentize: undefined }
} }
const plain = compileDomToScene(design, cardAssets, plainEngine)
const richDesign = compileDomToScene(design, cardAssets, domSceneEngine)
assert.deepEqual([richDesign.summary.components, richDesign.summary.instances, richDesign.summary.variables], [1, 2, 3])
assert.equal(richDesign.summary.variableBindings, 4)
const designGraph = loadSceneJson(JSON.stringify(richDesign.scene))
assert.deepEqual(designGraph.diagnostics, [])
const instances = designGraph.graph.getChildren(richDesign.artboardId)
assert.ok(instances.every(node => node.type === "INSTANCE" && node.componentId === instances[0].componentId))
const master = designGraph.graph.getNode(instances[0].componentId!)!
assert.equal(master.type, "COMPONENT")
assert.equal(master.parentId, internalCanvas(designGraph.graph).id)
assert.equal(designGraph.graph.getPages().length, 1)
const [firstText, secondText] = instances.map(instance => designGraph.graph.getChildren(instance.id)[0])
const definition = master.componentPropertyDefinitions[0]
assert.equal(definition.type, "TEXT")
assert.equal(definition.defaultValue, "Alpha")
assert.equal(firstText.componentId, designGraph.graph.getChildren(master.id)[0].id)
assert.equal(instances[1].componentPropertyAssignments[definition.id], "Beta")
assert.equal(instances[1].instanceOverrides.descendants.get(secondText.id)?.get("text"), true)
assert.notEqual(instances[0].boundVariables["fills/0/color"], instances[1].boundVariables["fills/0/color"])
const secondImage = designGraph.graph.getChildren(instances[1].id)[1]
assert.equal(secondImage.fills[0].imageHash, "orange")
assert.equal(instances[1].instanceOverrides.descendants.get(secondImage.id)?.get("fills"), true)

async function renderDesign(compiled: CompiledDomScene): Promise<Buffer> {
  const { graph, pageId, diagnostics } = loadSceneJson(
    JSON.stringify(compiled.scene),
    new Map(Object.entries(compiled.images))
  )
  assert.deepEqual(diagnostics, [])
  const png = await headlessRenderNodes(graph, pageId, [compiled.artboardId], { format: "PNG", useAbsoluteBounds: true })
  assert.ok(png, "CanvasKit should render the imported artboard")
  return sharp(png).ensureAlpha().raw().toBuffer()
}
const plainPixels = await renderDesign(plain)
assert.equal(plainPixels.byteLength, 100 * 100 * 4)
assert.deepEqual(await renderDesign(richDesign), plainPixels, "Adding components and bindings must preserve every rendered pixel")
const mergedDesign = mergeDomArtboard(richDesign.scene, richDesign, "dom-deps", domSceneEngine)
assert.deepEqual(await renderDesign(mergedDesign), plainPixels, "Migrating an artboard with components and variables must preserve every rendered pixel")
const mergedGraph = loadSceneJson(JSON.stringify(mergedDesign.scene)).graph
const [mergedFirst, mergedSecond] = mergedGraph.getChildren(mergedDesign.artboardId)
assert.notEqual(mergedFirst.componentId, master.id)
assert.equal(mergedFirst.componentId, mergedSecond.componentId)
const mergedMaster = mergedGraph.getNode(mergedFirst.componentId!)!
assert.equal(mergedMaster.parentId, internalCanvas(mergedGraph).id)
assert.notEqual(mergedMaster.componentPropertyDefinitions[0].id, definition.id)
assert.equal(mergedSecond.componentPropertyAssignments[mergedMaster.componentPropertyDefinitions[0].id], "Beta")
assert.equal(mergedGraph.variables.size, 6)
const mergedSecondText = mergedGraph.getChildren(mergedSecond.id)[0]
assert.ok(mergedGraph.variables.has(mergedSecondText.boundVariables.fontSize))
assert.notEqual(mergedSecondText.boundVariables.fontSize, secondText.boundVariables.fontSize)
mergedGraph.updateNode(mergedGraph.getChildren(mergedMaster.id)[0].id, { text: "Changed default" })
mergedGraph.syncInstances(mergedMaster.id)
assert.equal(mergedGraph.getChildren(mergedFirst.id)[0].text, "Changed default")
assert.equal(mergedGraph.getChildren(mergedSecond.id)[0].text, "Beta")
assert.equal(mergedGraph.getChildren(mergedSecond.id)[1].fills[0].imageHash, "orange")
console.log("OpenPencil component overrides, token bindings and pixel-exact render/merge passed")
