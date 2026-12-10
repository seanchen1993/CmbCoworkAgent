import type { SceneNode } from "@open-pencil/scene-graph"
import assert from "node:assert/strict"
import { getWorldMatrix } from "@open-pencil/scene-graph/coordinate"
import { pixsoFixture } from "../../../tests/support/pixso-fixture"
import { restorePixsoScene } from "../src/pixso-scene-engine"
import { exportSceneJson, loadSceneJson } from "../src/scene-json"
import { mergeCanvasRoots } from "../../../src/main/services/design/canvas/dom-to-scene"
import { PIXSO_LIMITS } from "../../../src/shared/design-canvas-pixso-ipc"
import { domSceneEngine } from "../src/dom-scene-engine"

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
assert.equal(mask.independentStrokeWeights, false)
assert.equal(mask.strokeWeight, 1)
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
assert.deepEqual(imageRect.fills[0].filters, { contrast: 0.25, temperature: -0.1 })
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
  { scene: collidingJson, diagnostics: collidingResult.diagnostics },
  "img-merge",
  domSceneEngine
)
const loadedMerged = loadSceneJson(JSON.stringify(mergedImages.scene))
assert.equal(loadedMerged.graph.images.size, 2)
assert.deepEqual(loadedMerged.graph.images.get(embeddedHash), pngA)
assert.deepEqual(loadedMerged.graph.images.get(`${embeddedHash}_1`), pngB)
const mergedRoots = loadedMerged.graph.getChildren(loadedMerged.pageId)
assert.equal(mergedRoots[1].fills[0].imageHash, `${embeddedHash}_1`)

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

class OversizedImage extends Uint8Array {
  override [Symbol.iterator](): ArrayIterator<number> {
    throw new Error("Image bytes were materialized before checking the scene budget")
  }
}
restoredWithImages.graph.images.set(embeddedHash, new OversizedImage(9 * 1024 * 1024).fill(255))
assert.throws(
  () =>
    exportSceneJson(restoredWithImages.graph, restoredWithImages.page.id, 0, {
      ...budget,
      maxBytes: PIXSO_LIMITS.scene
    }),
  /Pixso 画布超过大小限制/
)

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

console.log("Pixso editable scene, geometry, diagnostics and multi-root merge passed")
