import "../src/engine-extensions/install.mjs"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import { createDocumentGraph } from "@open-pencil/core"
import { getPageBackgrounds, setPageBackgrounds } from "@open-pencil/core/figma-api"
import {
  headlessRenderNodes,
  headlessRenderThumbnail,
  withHeadlessExport
} from "@open-pencil/core/io/formats/raster"
import { fontManager } from "@open-pencil/core/text"
import { layerMarkup } from "@open-pencil/dom-css/export"
import sharp from "sharp"
import { drawDerivedText } from "../node_modules/@open-pencil/core/dist/canvas/text/derived.js"
import { paintPageBackground } from "../node_modules/@open-pencil/core/dist/canvas/page/background.js"
import { pageGradientKey } from "../node_modules/@open-pencil/core/dist/canvas/page/gradient-rendering.mjs"
import { exportSceneJson, loadSceneJson } from "../src/scene-json"
import { anchorPageGradient } from "../src/engine-extensions/page-gradient"
import { restorePixsoScene } from "../src/pixso-scene-engine"
import { domSceneEngine } from "../src/dom-scene-engine"
import { compileDomToScene } from "../../../src/main/services/design/canvas/dom-to-scene"
import { parseCanvasPaint } from "../../../src/shared/design-canvas-paint"
import { projectGradientRaster } from "../src/codegen/gradient-paints"
import { ExportAssets } from "../src/codegen/source-assets"
import type { Diagnostic } from "../../../src/shared/design-codegen"

const paint = parseCanvasPaint({
  type: "GRADIENT_LINEAR",
  gradientStops: [
    { position: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
    { position: 1, color: { r: 0, g: 0, b: 1, a: 1 } }
  ],
  gradientTransform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }
})

const graph = createDocumentGraph("design", "light")
const [page] = graph.getPages()
const frame = graph.createNode("FRAME", page.id, {
  x: 20,
  y: 15,
  width: 200,
  height: 80,
  fills: []
})
anchorPageGradient(graph, page)
setPageBackgrounds(graph, graph.getNode(page.id)!, [paint])
assert.equal(getPageBackgrounds(graph.getNode(page.id)!)[0].type, "GRADIENT_LINEAR")
const initialRect = graph
  .getNode(page.id)!
  .pluginData.find((entry) => entry.key === "page-gradient-rect")
assert.ok(initialRect)
const options = { format: "PNG" as const, includePageBackground: true, useAbsoluteBounds: true }
const bytes = await headlessRenderNodes(graph, page.id, [frame.id], options)
const thumbs = await headlessRenderThumbnail(graph, page.id, 200, 80)
assert.ok(bytes && thumbs)
const pixels = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
const thumbnail = await sharp(thumbs).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
assert.equal(pixels.info.width, 200)
assert.equal(thumbnail.info.width, 200)
const sample = ({ data, info }: typeof pixels, x: number, y: number): number[] => {
  const index = (y * info.width + x) * 4
  return [...data.subarray(index, index + 4)]
}
assert.ok(sample(pixels, 15, 40)[0] > 200, JSON.stringify(sample(pixels, 15, 40)))
assert.ok(sample(pixels, 184, 40)[2] > 200)
assert.deepEqual(sample(pixels, 100, 40), sample(thumbnail, 100, 40))
graph.updateNode(frame.id, { x: 120 })
const shifted = await headlessRenderNodes(graph, page.id, [frame.id], options)
assert.ok(shifted)
const shiftedPixels = await sharp(shifted).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
assert.deepEqual(
  sample(pixels, 125, 40),
  sample(shiftedPixels, 25, 40),
  "page shader remains locked to the original world rectangle"
)
const loaded = loadSceneJson(exportSceneJson(graph, page.id, 3))
assert.deepEqual(
  loaded.graph.getNode(page.id)?.pluginData.find((entry) => entry.key === "page-gradient-rect"),
  initialRect
)

const cachedKey = pageGradientKey(graph, page.id)
setPageBackgrounds(graph, graph.getNode(page.id)!, [{ ...paint, opacity: 0.7 }])
assert.notEqual(pageGradientKey(graph, page.id), cachedKey)
await withHeadlessExport(async (renderer, ck) => {
  const surface = ck.MakeSurface(220, 80)
  assert.ok(surface)
  try {
    renderer.pageId = page.id
    const canvas = surface.getCanvas()
    const take = (origin: number, x: number): number[] => {
      paintPageBackground(renderer, canvas, { x: origin, y: -15 }, 1, graph)
      surface.flush()
      return Array.from(
        canvas.readPixels(x, 40, {
          width: 1,
          height: 1,
          alphaType: ck.AlphaType.Unpremul,
          colorType: ck.ColorType.RGBA_8888,
          colorSpace: ck.ColorSpace.SRGB
        })!
      )
    }
    assert.deepEqual(take(-20, 100), take(-90, 30))
  } finally {
    surface.dispose()
  }
})

const empty = restorePixsoScene(
  JSON.stringify({
    pages: [
      {
        name: "Blank Pixso gradient",
        children: [],
        backgrounds: [
          {
            type: paint.type,
            gradientTransform: [
              [1, 0, 0],
              [0, 1, 0]
            ],
            gradientStops: paint.gradientStops
          }
        ]
      }
    ]
  }),
  "Project"
)
assert.equal(getPageBackgrounds(empty.page)[0].type, "GRADIENT_LINEAR")
assert.ok(await headlessRenderThumbnail(empty.graph, empty.page.id, 120, 80))

const require = createRequire(import.meta.url)
const font = await readFile(require.resolve("@fontsource/inter/files/inter-latin-400-normal.woff2"))
await fontManager.markLoaded("Inter", "Regular", Uint8Array.from(font).buffer, "registered")
const textGraph = createDocumentGraph("design", "light")
const [textPage] = textGraph.getPages()
const text = textGraph.createNode("TEXT", textPage.id, {
  name: "Editable",
  text: "MMMMMMMM",
  fontFamily: "Inter",
  fontSize: 28,
  width: 224,
  height: 64,
  textAutoResize: "NONE",
  fills: [parseCanvasPaint({ color: "#000000" })],
  styleRuns: [{ start: 0, length: 8, style: { fills: [paint] } }]
})
const textImage = await headlessRenderNodes(textGraph, textPage.id, [text.id], {
  format: "PNG",
  useAbsoluteBounds: true
})
assert.ok(textImage)
const textPixels = await sharp(textImage).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
const glyphPixels = (left: number, right: number, channel: number): number => {
  let sum = 0
  for (let x = left; x < right; x++)
    for (let y = 0; y < textPixels.info.height; y++) {
      const pixel = sample(textPixels, x, y)
      if (pixel[3] > 220) sum += pixel[channel]
    }
  return sum
}
assert.ok(glyphPixels(0, 55, 0) > glyphPixels(0, 55, 2) * 2)
assert.ok(glyphPixels(145, 205, 2) > glyphPixels(145, 205, 0))

const commands = new Uint8Array(37)
const stream = new DataView(commands.buffer)
for (const [index, [x, y]] of [
  [0, 0],
  [0, 1],
  [1, 1],
  [1, 0]
].entries()) {
  commands[index * 9] = index ? 2 : 1
  stream.setFloat32(index * 9 + 1, x, true)
  stream.setFloat32(index * 9 + 5, y, true)
}
const saved = {
  ...text,
  derivedTextGlyphs: [
    { firstCharacter: 0, commandsBlob: commands, x: 0, y: 30, fontSize: 24 },
    { firstCharacter: 6, commandsBlob: commands, x: 180, y: 30, fontSize: 24 }
  ]
}
await withHeadlessExport(async (renderer, ck) => {
  const surface = ck.MakeSurface(224, 64)
  assert.ok(surface)
  try {
    const canvas = surface.getCanvas()
    assert.equal(drawDerivedText(renderer, canvas, saved), true)
    surface.flush()
    const read = (x: number): Uint8Array | Float32Array =>
      canvas.readPixels(x, 15, {
        width: 1,
        height: 1,
        alphaType: ck.AlphaType.Unpremul,
        colorType: ck.ColorType.RGBA_8888,
        colorSpace: ck.ColorSpace.SRGB
      })!
    assert.ok(read(12)[0] > 220, "saved glyph in left half uses the node-space red stop")
    assert.ok(read(190)[2] > 190, "saved glyph in right half uses the node-space blue stop")
  } finally {
    surface.dispose()
  }
})

textGraph.updateNode(text.id, {
  styleRuns: [
    {
      start: 0,
      length: 8,
      style: {
        fills: [
          parseCanvasPaint({ color: "#ff0000" }),
          {
            ...paint,
            gradientStops: [
              { position: 0, color: { r: 0, g: 0, b: 1, a: 0 } },
              { position: 1, color: { r: 0, g: 0, b: 1, a: 0.8 } }
            ]
          }
        ]
      }
    }
  ]
})
const stackedImage = await headlessRenderNodes(textGraph, textPage.id, [text.id], {
  format: "PNG",
  useAbsoluteBounds: true
})
assert.ok(stackedImage)
const stackedPixels = await sharp(stackedImage)
  .ensureAlpha()
  .raw()
  .toBuffer({ resolveWithObject: true })
const opaquePixels = (xStart: number, xEnd: number): number[][] => {
  const found: number[][] = []
  for (let x = xStart; x < xEnd; x++)
    for (let y = 0; y < stackedPixels.info.height; y++) {
      const pixel = sample(stackedPixels, x, y)
      if (pixel[3] > 245) found.push(pixel)
    }
  return found
}
assert.ok(opaquePixels(0, 50).some((pixel) => pixel[0] > 220))
assert.ok(
  opaquePixels(150, 208).some((pixel) => pixel[0] > 10 && pixel[2] > 135),
  "both run paints contribute"
)

textGraph.updateNode(text.id, {
  styleRuns: [{ start: 0, length: 8, style: { fills: [paint] } }],
  fills: [
    { ...paint, gradientTransform: { ...paint.gradientTransform!, m11: 0 } },
    parseCanvasPaint({ color: "#123456" })
  ]
})
const recovered = loadSceneJson(exportSceneJson(textGraph, textPage.id, 2))
assert.equal(recovered.diagnostics[0].code, "invalid-gradient")
assert.deepEqual(
  recovered.graph.getNode(text.id)?.fills.map((fill) => fill.type),
  ["SOLID"]
)
assert.equal(
  recovered.graph.getNode(text.id)?.styleRuns[0].style.fills?.[0].type,
  "GRADIENT_LINEAR"
)

const assets = new ExportAssets()
const diagnostics: Diagnostic[] = []
const recoveredText = recovered.graph.getNode(text.id)!
await projectGradientRaster(recovered.graph, recoveredText, assets, diagnostics)
const normal = await layerMarkup(recovered.graph, [text.id], { styling: "css" })
assert.match(normal.html, /MMMMMMMM/)
assert.match(normal.css, /linear-gradient/)
assert.match(normal.css, /background-clip:\s*text/)
recovered.graph.updateNode(text.id, {
  fills: [{ ...paint, type: "GRADIENT_DIAMOND" }],
  styleRuns: []
})
await projectGradientRaster(recovered.graph, recovered.graph.getNode(text.id)!, assets, diagnostics)
const fallback = await layerMarkup(recovered.graph, [text.id], { styling: "css" })
assert.match(fallback.html, /MMMMMMMM/)
assert.match(fallback.css, /background-clip:\s*text/)
assert.ok(assets.files.size > 0)
assert.ok(diagnostics.some((diagnostic) => diagnostic.code === "GRADIENT_PAINT_RASTERIZED"))
const box = { x: 0, y: 0, width: 200, height: 60 }
const compiled = compileDomToScene(
  {
    title: "Gradients",
    bounds: box,
    children: [
      {
        kind: "box",
        name: "CSS layers",
        bounds: box,
        style: {
          backgroundImage:
            "linear-gradient(90deg, rgba(255,0,0,.5) 10px, blue), radial-gradient(ellipse 40px 30px at center, red, blue)",
          backgroundOrigin: "border-box",
          borderTopWidth: "2px",
          borderImageSource: "conic-gradient(from 90deg, red, blue)"
        }
      },
      {
        kind: "svg",
        name: "Local SVG",
        bounds: box,
        style: {},
        svg: '<svg width="200" height="60"><defs><linearGradient id="a"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs><rect width="200" height="60" fill="url(#a)"/></svg>'
      },
      {
        kind: "svg",
        name: "External SVG",
        bounds: box,
        style: {},
        svg: '<svg width="200" height="60"><rect width="200" height="60" fill="url(https://example.test/x.svg#a)"/></svg>'
      }
    ]
  },
  {},
  domSceneEngine
)
const compiledGraph = loadSceneJson(JSON.stringify(compiled.scene)).graph
const cssBox = [...compiledGraph.getAllNodes()].find((node) => node.name === "CSS layers")!
assert.deepEqual(
  cssBox.fills.map((fill) => fill.type),
  ["GRADIENT_RADIAL", "GRADIENT_LINEAR"]
)
assert.equal(cssBox.strokes[0].type, "GRADIENT_ANGULAR")
assert.ok(
  [...compiledGraph.getAllNodes()].some(
    (node) => node.id !== cssBox.id && node.fills.some((fill) => fill.type === "GRADIENT_LINEAR")
  )
)
assert.ok(compiled.diagnostics.some((diagnostic) => diagnostic.code === "svg_fallback"))
console.log("Page, rich text, CSS/SVG import, scene recovery and codegen gradients passed")
