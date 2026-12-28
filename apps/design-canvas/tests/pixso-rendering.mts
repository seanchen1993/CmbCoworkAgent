import "../src/engine-extensions/install.mjs"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { headlessRenderNodes, withHeadlessExport } from "@open-pencil/core/io/formats/raster"
import { fontManager, sfntFont } from "@open-pencil/core/text"
import type { SceneNode } from "@open-pencil/scene-graph"
import sharp from "sharp"
import {
  pixsoCalendar,
  pixsoColumnTable,
  pixsoSortAndChevron
} from "../../../tests/support/pixso-fixture"
import { restorePixsoScene } from "../src/pixso-scene-engine"
import { exportSceneBundle, loadSceneJson } from "../src/scene-json"

const require = createRequire(import.meta.url)
const font = await readFile(require.resolve("@fontsource/inter/files/inter-latin-400-normal.woff2"))
await fontManager.markLoaded(
  "Inter",
  "Regular",
  await sfntFont(Uint8Array.from(font).buffer),
  "registered"
)

const blue = [{ type: "SOLID", color: { r: 0.361, g: 0.412, b: 1 } }]
const white = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }]
const restore = (
  nodes: unknown[],
  images?: Record<string, Uint8Array>
): ReturnType<typeof restorePixsoScene> =>
  restorePixsoScene(JSON.stringify(nodes), "Pixso rendering", images)

interface SampledPixels {
  width: number
  height: number
  data: Buffer
  at(x: number, y: number): number[]
}

async function pixels(
  scene: ReturnType<typeof restore>,
  node: SceneNode,
  scale = 1
): Promise<SampledPixels> {
  const png = await headlessRenderNodes(scene.graph, scene.page.id, [node.id], {
    format: "PNG",
    scale,
    useAbsoluteBounds: true
  })
  assert.ok(png)
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return {
    ...info,
    data,
    at: (x: number, y: number) => [
      ...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)
    ]
  }
}

const icons = restore([...pixsoSortAndChevron, pixsoCalendar])
const [sort, chevron, calendar] = icons.graph.getChildren(icons.page.id)
const arrows = await pixels(icons, sort, 8)
assert.ok(arrows.at(62, 35)[3] > 240)
assert.equal(arrows.at(62, 61)[3], 0, "the flipped arrow leaves a gap")
assert.ok(arrows.at(62, 88)[3] > 240)
const pointed = await pixels(icons, chevron, 8)
assert.ok(pointed.at(85, 17)[3] > 180, "round cap extends above the rotated first endpoint")
assert.ok(pointed.at(43, 63)[3] > 220)
assert.equal(pointed.at(72, 63)[3], 0, "the open chevron interior stays clear")
const calendarPaint = await pixels(icons, calendar, 8)
assert.ok(calendarPaint.at(15, 25)[3] > 240, "calendar bar rim")
assert.equal(calendarPaint.at(38, 25)[3], 0, "subtracted calendar opening")
assert.ok(calendarPaint.at(38, 75)[3] > 240, "calendar base survives outer union")

// The open half-ring has a stale editable network and a paint but no Pixso fill region.
const ring = restore([{
  id: "ring", type: "FRAME", width: 120, height: 120, fills: [],
  children: [{
    id: "half", type: "VECTOR", x: 60, y: 10, width: 50, height: 100,
    strokes: blue, strokeWeight: 16, strokeAlign: "INSIDE", fills: white,
    vectorNetwork: {
      vertices: [{ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 200 }],
      segments: [
        { start: 0, end: 1, tangentStart: { x: 55.2285, y: 0 }, tangentEnd: { x: 0, y: -55.2285 } },
        { start: 1, end: 2, tangentStart: { x: 0, y: 55.2285 }, tangentEnd: { x: 55.2285, y: 0 } }
      ],
      regions: []
    },
    vectorPaths: [{ data: "M0 0 C27.6142 0 50 22.3858 50 50 C50 77.6142 27.6142 100 0 100", windingRule: "EVENODD" }]
  }]
}])
const ringPaint = await pixels(ring, ring.graph.getChildren(ring.page.id)[0])
assert.equal(ringPaint.at(70, 60)[3], 0, "the open arc leaves the ring interior transparent")
assert.ok(ringPaint.at(110, 60)[3] > 240, "the arc follows the resized radius")
assert.equal(ringPaint.at(119, 60)[3], 0, "the stroke stays within the ring frame")

const textInput = {
  id: "glyphs",
  type: "TEXT",
  width: 104,
  height: 58,
  characters: "OO",
  textAlignHorizontal: "CENTER",
  textAlignVertical: "CENTER",
  fontName: { family: "Inter", style: "Regular" },
  fontSize: 32,
  fills: white,
  strokeWeight: 1.5,
  strokes: blue
}
const isBlue = ([r, g, b, a]: number[]): boolean => a > 100 && b > 230 && r < 125 && g < 145
const strokeColors: number[] = []
for (const strokeAlign of ["INSIDE", "CENTER", "OUTSIDE"]) {
  const text = restore([{ ...textInput, strokeAlign }])
  const ink = await pixels(text, text.graph.getChildren(text.page.id)[0], 2)
  const bluePixels: number[][] = []
  for (let y = 0; y < ink.height; y++)
    for (let x = 0; x < ink.width; x++) if (isBlue(ink.at(x, y))) bluePixels.push([x, y])
  assert.ok(bluePixels.length > 60, `glyph stroke pixels with ${strokeAlign}`)
  assert.ok(
    bluePixels.every(([x, y]) => x > 35 && x < 175 && y > 15 && y < 100),
    `stroke remains near the centered glyphs with ${strokeAlign}`
  )
  strokeColors.push(bluePixels.length)
}
assert.ok(new Set(strokeColors).size > 1, "alignment affects glyph stroke coverage")
const noOutline = restore([{ ...textInput, characters: "", fills: [] }])
const blank = await pixels(noOutline, noOutline.graph.getChildren(noOutline.page.id)[0])
assert.ok(blank.data.every((value, index) => index % 4 !== 3 || value === 0))

const saved = restore([{ ...textInput, fills: [], strokeAlign: "OUTSIDE" }])
const savedNode = saved.graph.getChildren(saved.page.id)[0]
const commands = new Uint8Array(4 * 9 + 1)
const stream = new DataView(commands.buffer)
for (const [index, [x, y]] of [
  [3, 3],
  [3, 9],
  [10, 9],
  [10, 3]
].entries()) {
  commands[index * 9] = index ? 2 : 1
  stream.setFloat32(index * 9 + 1, x, true)
  stream.setFloat32(index * 9 + 5, y, true)
}
commands[36] = 0
saved.graph.updateNode(savedNode.id, {
  strokeGeometry: [{ commandsBlob: commands, windingRule: "NONZERO" }]
})
assert.ok(isBlue((await pixels(saved, savedNode)).at(6, 6)), "saved stroke geometry is used")

const zeroSides = {
  strokeTopWeight: 0,
  strokeRightWeight: 0,
  strokeBottomWeight: 0,
  strokeLeftWeight: 0
}
const selector = restore([
  {
    id: "selector",
    type: "INSTANCE",
    width: 252,
    height: 32,
    cornerRadius: 2,
    fills: white,
    strokes: blue,
    strokeWeight: 1,
    strokeAlign: "INSIDE",
    ...zeroSides
  }
])
const border = await pixels(selector, selector.graph.getChildren(selector.page.id)[0])
for (const [x, y] of [
  [126, 0],
  [251, 16],
  [126, 31],
  [0, 16]
])
  assert.ok(isBlue(border.at(x, y)), "Pixso zero placeholders preserve the uniform selector border")
assert.deepEqual(border.at(126, 1), [255, 255, 255, 255])

for (const dashPattern of [[], [2, 2]]) {
  for (const weights of [
    { strokeWeight: 0 },
    { strokeWeight: 1, ...zeroSides, independentStrokeWeights: true },
    { strokeWeight: 1, individualStrokeWeights: { top: 0 } }
  ]) {
    const zero = restore([
      {
        id: "zero",
        type: "RECTANGLE",
        width: 20,
        height: 20,
        strokes: blue,
        dashPattern,
        ...weights
      }
    ])
    const transparent = await pixels(zero, zero.graph.getChildren(zero.page.id)[0])
    assert.ok(transparent.data.every((value, index) => index % 4 !== 3 || value === 0))
  }
}
const sided = restore([
  {
    id: "sides",
    type: "RECTANGLE",
    width: 20,
    height: 20,
    strokes: blue,
    strokeWeight: 0,
    individualStrokeWeights: { right: 2 }
  }
])
const rightStroke = await pixels(sided, sided.graph.getChildren(sided.page.id)[0])
assert.ok(isBlue(rightStroke.at(19, 9)))
assert.equal(rightStroke.at(0, 9)[3], 0)

const makeImage = (alpha: number): Promise<Buffer> =>
  sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 20, g: 90, b: 230, alpha } }
  })
    .png()
    .toBuffer()
const imageInputs = [0, 0.26, -0.26, 0.26].map((hue, index) => ({
  id: `image-${index}`,
  type: "RECTANGLE",
  x: index * 20,
  width: 16,
  height: 16,
  fills: [{ type: "IMAGE", imageHash: index === 3 ? "translucent" : "opaque", filters: { hue } }]
}))
const adjusted = restore(imageInputs, {
  opaque: Uint8Array.from(await makeImage(1)),
  translucent: Uint8Array.from(await makeImage(0.5))
})
const bundle = exportSceneBundle(adjusted.graph, adjusted.page.id, 0)
const reopened = loadSceneJson(bundle.json, new Map(Object.entries(bundle.images)))
const adjustedScene = {
  ...adjusted,
  graph: reopened.graph,
  page: reopened.graph.getNode(reopened.pageId)!
}
const imageColors = []
for (const node of adjustedScene.graph.getChildren(adjustedScene.page.id))
  imageColors.push((await pixels(adjustedScene, node)).at(8, 8))
const hue = ([r, g, b]: number[]): number => {
  const high = Math.max(r, g, b)
  const low = Math.min(r, g, b)
  const chroma = high - low
  return (
    ((high === r ? (g - b) / chroma : high === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma) *
      60 +
      360) %
    360
  )
}
for (const [index, expected] of [220, 266.8, 173.2, 266.8].entries())
  assert.ok(Math.abs(hue(imageColors[index]) - expected) < 2, JSON.stringify(imageColors))
assert.ok(Math.abs(imageColors[3][3] - 128) <= 1)

const mixed = restore([
  {
    ...textInput,
    characters: "MMMMMM",
    width: 185,
    height: 42,
    fontSize: 19,
    strokes: [],
    fills: "mixed",
    styledTextSegments: [
      { start: 0, end: 3, fillStyleId: "red-style" },
      {
        start: 3,
        end: 6,
        fills: [
          {
            type: "GRADIENT_LINEAR",
            gradientTransform: [
              [1, 0, 0],
              [0, 1, 0]
            ],
            gradientStops: [
              { position: 0, color: { r: 0, g: 0, b: 1 } },
              { position: 1, color: { r: 0, g: 0.25, b: 1 } }
            ]
          }
        ]
      }
    ]
  },
  { id: "red-style", type: "FRAME", styleType: "FILL", fills: [{ type: "SOLID", color: { r: 1 } }] }
])
const mixedPixels = await pixels(mixed, mixed.graph.getChildren(mixed.page.id)[0])
assert.ok(
  mixedPixels.data.some(
    (value, index) => index % 4 === 0 && value > 200 && mixedPixels.data[index + 2] < 50
  )
)
assert.ok(
  mixedPixels.data.some(
    (value, index) => index % 4 === 2 && value > 200 && mixedPixels.data[index - 2] < 50
  )
)

const renderText = async (text: string, maxLines?: number): Promise<SampledPixels> => {
  const input = restore([
    {
      ...textInput,
      characters: text,
      width: 86,
      height: 90,
      fontSize: 17,
      maxLines,
      textAlignHorizontal: "LEFT",
      textAlignVertical: "TOP",
      strokes: []
    }
  ])
  return pixels(input, input.graph.getChildren(input.page.id)[0])
}
const longLabel = "AAAA BBBB CCCC DDDD"
const truncate = await renderText(longLabel, 1)
const wrap = await renderText(longLabel)
const inkAfterFirstLine = ({ data, width }: SampledPixels): boolean =>
  data.subarray(width * 24 * 4).some((alpha, index) => index % 4 === 3 && alpha > 100)
assert.equal(inkAfterFirstLine(truncate), false)
assert.equal(inkAfterFirstLine(wrap), true)
assert.notDeepEqual(
  truncate.data,
  (await renderText("AAAA", 1)).data,
  "ellipsis changes first-line pixels"
)

for (const gap of [0, 1]) {
  const table = restore([pixsoColumnTable(gap)])
  const [root] = table.graph.getChildren(table.page.id)
  const raster = await pixels(table, root, 2)
  if (!gap) assert.deepEqual(raster.at(1052, 156), [255, 255, 255, 255])
  else assert.ok(raster.at(1053, 156)[0] < 160)
  await withHeadlessExport(async (renderer, ck) => {
    const surface = ck.MakeSurface(96, 60)
    assert.ok(surface)
    const oldViewport = renderer.worldViewport
    try {
      renderer.worldViewport = { x: root.x, y: 0, w: root.width, h: root.height }
      const canvas = surface.getCanvas()
      for (const zoom of [1, 1.25, 2]) {
        canvas.clear(ck.BLACK)
        canvas.save()
        canvas.translate(30.17, 0)
        canvas.scale(zoom, zoom)
        canvas.translate(-(root.x + 526.4285888671875), -60)
        renderer.renderNode(canvas, table.graph, root.id, {})
        canvas.restore()
        surface.flush()
        const middle = canvas.readPixels(30, 20, {
          width: 1,
          height: 1,
          alphaType: ck.AlphaType.Unpremul,
          colorType: ck.ColorType.RGBA_8888,
          colorSpace: ck.ColorSpace.SRGB
        })!
        if (!gap) assert.deepEqual([...middle], [255, 255, 255, 255], `shared edge at zoom ${zoom}`)
        else assert.ok(middle[0] < 160, `gap remains visible at zoom ${zoom}`)
      }
    } finally {
      renderer.worldViewport = oldViewport
      surface.delete()
    }
  })
}

const direct = restore([
  {
    id: "single-row",
    type: "FRAME",
    width: 62,
    height: 21,
    clipsContent: true,
    fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }],
    children: [
      {
        id: "left-cell",
        type: "RECTANGLE",
        x: 1 / 7,
        y: 1 / 7,
        width: 30,
        height: 20,
        fills: white
      },
      {
        id: "right-cell",
        type: "RECTANGLE",
        x: 30 + 1 / 7,
        y: 1 / 7,
        width: 30,
        height: 20,
        fills: white
      }
    ]
  }
])
const [row] = direct.graph.getChildren(direct.page.id)
const [leftCell, rightCell] = direct.graph.getChildren(row.id)
assert.deepEqual((await pixels(direct, row, 2)).at(60, 20), [255, 255, 255, 255])
const baseline = await pixels(direct, row)
direct.graph.updateNode(rightCell.id, {
  fills: [{ ...rightCell.fills[0], color: { r: 1, g: 0, b: 0, a: 1 } }]
})
assert.deepEqual((await pixels(direct, row)).at(50, 10), [255, 0, 0, 255])
assert.equal(leftCell.x, 1 / 7)
assert.equal(baseline.at(30, 10)[0], 255)
console.log("Pixso CanvasKit geometry, text, hue and table regression pixels passed")
