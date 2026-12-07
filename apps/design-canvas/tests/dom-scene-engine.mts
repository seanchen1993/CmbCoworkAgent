import assert from "node:assert/strict"
import type { SceneNode } from "@open-pencil/scene-graph"
import { domSceneEngine } from "../src/dom-scene-engine"
import { loadSceneJson } from "../src/scene-json"
import {
  compileDomToScene,
  mergeDomArtboard,
  type CompiledDomScene,
  type DomSnapshotNode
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
  const { graph } = loadSceneJson(JSON.stringify(compiled.scene))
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
const { graph, pageId, revision } = loadSceneJson(JSON.stringify(merged.scene))
assert.equal(revision, 1)
assert.equal(graph.getChildren(pageId).length, 2)
assert.ok(graph.getNode(merged.artboardId)!.x >= 148 || graph.getNode(merged.artboardId)!.y >= 148)
assert.deepEqual(mergeDomArtboard(fallback.scene, fallback, "merge", domSceneEngine), merged)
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
const joined = loadSceneJson(
  JSON.stringify(mergeDomArtboard(first.scene, second, "images", domSceneEngine).scene)
)
assert.deepEqual([...joined.graph.images.keys()], ["shared-key", "shared-key_1"])
assert.equal(
  [...joined.graph.getAllNodes()].find(
    (node) => node.id.startsWith("dom_images_") && node.name === "image"
  )?.fills[0]?.imageHash,
  "shared-key_1"
)
const identical = loadSceneJson(
  JSON.stringify(mergeDomArtboard(first.scene, first, "same", domSceneEngine).scene)
)
assert.equal(identical.graph.images.size, 1)
