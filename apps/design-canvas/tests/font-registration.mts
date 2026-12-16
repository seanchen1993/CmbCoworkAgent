import "../src/engine-extensions/install.mjs"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"
import type { CanvasDiagnostic } from "../../../src/shared/design-canvas"
import initCanvasKit from "@open-pencil/canvaskit"
import sharp from "sharp"
import { fontEquivalents } from "../src/font-resolution"
import { existingFace, fontFixture, fontReader } from "../../../tests/support/font-fixture"
import { extractSfntFace, readFontFaces } from "../../../src/main/services/design/canvas/font-sfnt"

const asset = (name: string): URL =>
  new URL("../node_modules/@open-pencil/core/assets/" + name, import.meta.url)
const [wasm, first, second] = await Promise.all([
  readFile(new URL("../node_modules/@open-pencil/canvaskit/dist/canvaskit.wasm", import.meta.url)),
  readFile(asset("Inter-SemiBold.ttf")),
  readFile(asset("NotoNaskhArabic-Regular.ttf"))
])
const ck = await initCanvasKit({ wasmBinary: wasm })
const ttc = fontFixture([existingFace(first), existingFace(second)], 2)
const source = fontReader(ttc)
const names = await readFontFaces(source)
assert.equal(names.length, 2)
const extracted = await extractSfntFace(source, 1)
assert.ok(extracted && extracted.length < ttc.length)

const match = (data: Buffer): { family: string; arabicGlyph: number } => {
  const provider = ck.TypefaceFontProvider.Make()
  try {
    provider.registerFont(data, "Requested test alias")
    assert.equal(provider.countFamilies(), 1)
    const face = provider.matchFamilyStyle("Requested test alias", {
      weight: ck.FontWeight.Normal,
      width: ck.FontWidth.Normal,
      slant: ck.FontSlant.Upright
    })
    try {
      return { family: face.getFamilyName(), arabicGlyph: face.getGlyphIDs("ش")[0] }
    } finally {
      face.delete()
    }
  } finally {
    provider.delete()
  }
}
const original = match(ttc)
const isolated = match(extracted)
assert.equal(original.family, names[0].family)
assert.equal(isolated.family, names[1].family)
assert.equal(original.arabicGlyph, 0)
assert.ok(isolated.arabicGlyph > 0)
assert.equal(ck.Typeface.MakeTypefaceFromData(new Uint8Array(64).buffer), null)
console.log(
  `CanvasKit registered raw TTC face 0 (${original.family}), extracted face 1 (${isolated.family}), and rejected malformed data`
)

const root = fileURLToPath(new URL("../", import.meta.url))
const originalFetch = globalThis.fetch
// Serve Vite-transformed assets from disk to exercise the same resolver without debug sockets.
globalThis.fetch = async (input, options): Promise<Response> => {
  const url = String(input)
  if (url.startsWith("data:")) return originalFetch(input, options)
  assert.ok(url.startsWith("/") || url.startsWith("file:"), "Unexpected font URL " + url)
  const path = url.startsWith("file:")
    ? fileURLToPath(url)
    : url.startsWith("/@fs/")
      ? url.slice(4)
      : resolve(root, "." + url)
  const bytes = await readFile(path)
  return new Response(bytes, {
    headers: {
      "content-type": path.endsWith(".wasm") ? "application/wasm" : "application/octet-stream"
    }
  })
}
const vite = await createServer({
  root,
  configFile: resolve(root, "vite.config.ts"),
  server: { middlewareMode: true, ws: false, hmr: false, watch: null }
})
try {
  const { diagnoseFonts, installHostFonts } = (await vite.ssrLoadModule(
    "/src/offline-fonts.ts"
  )) as typeof import("../src/offline-fonts")
  const { createDocumentGraph } = await import("@open-pencil/core")
  const graph = createDocumentGraph("design", "light")
  const page = graph.getPages()[0]
  const text = graph.createNode("TEXT", page.id, {
    fontFamily: "Fixture Missing Brand",
    text: "Latin测试",
    styleRuns: [{ start: 5, length: 2, style: { fontFamily: "PingFang SC", fontWeight: 500 } }]
  })
  const offline = await diagnoseFonts(graph)
  assert.ok(
    offline.some(
      (entry) =>
        entry.code === "font-substitution" &&
        entry.severity === "info" &&
        entry.message.includes("Noto Sans SC 500")
    )
  )
  assert.ok(
    offline.some(
      (entry) =>
        entry.code === "font-fallback" &&
        entry.severity === "warning" &&
        entry.message.includes("Fixture Missing Brand")
    )
  )
  assert.ok(offline.every((entry) => entry.code !== "missing-glyph"))
  assert.equal(text.fontFamily, "Fixture Missing Brand")
  assert.equal(text.styleRuns[0].style.fontFamily, "PingFang SC")
  const dingTalkNames = ["DingTalk JinBuTi", "DingTalk-JinBuTi", "DingTalkJinBuTi", "钉钉进步体"]
  for (const family of dingTalkNames) {
    const { local, bundled } = fontEquivalents(family, "darwin")
    assert.deepEqual(
      local,
      dingTalkNames.filter((name) => name !== family)
    )
    assert.equal(bundled, "Noto Sans SC")
  }
  const dingTalk = graph.createNode("TEXT", page.id, {
    width: 132,
    height: 42,
    fontSize: 20,
    fontFamily: "DingTalk JinBuTi",
    text: "AI评价"
  })
  const dingTalkOffline = await diagnoseFonts(graph)
  assert.ok(
    dingTalkOffline.some(
      ({ code, message, nodeId }) =>
        nodeId === dingTalk.id && code === "font-substitution" && message.includes("Noto Sans SC")
    )
  )
  assert.ok(
    dingTalkOffline.every(({ code, nodeId }) => nodeId !== dingTalk.id || code !== "missing-glyph")
  )
  const { headlessRenderNodes } = await import("@open-pencil/core/io/formats/raster")
  const png = await headlessRenderNodes(graph, page.id, [dingTalk.id], {
    format: "PNG",
    useAbsoluteBounds: true
  })
  assert.ok(png)
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.ok(
    data.some((alpha, index) => index % 4 === 3 && alpha > 200 && (index >> 2) % info.width > 42),
    "bundled font paints CJK glyphs"
  )
  graph.updateNode(dingTalk.id, {
    strokes: [
      {
        type: "SOLID",
        color: { r: 0, g: 0, b: 1, a: 1 },
        visible: true,
        opacity: 1,
        weight: 1,
        align: "INSIDE"
      }
    ]
  })
  const outlined = await headlessRenderNodes(graph, page.id, [dingTalk.id], {
    format: "PNG",
    useAbsoluteBounds: true,
    scale: 2
  })
  assert.ok(outlined)
  const outlinedPixels = await sharp(outlined).ensureAlpha().raw().toBuffer()
  assert.ok(
    outlinedPixels.some(
      (blue, index) => index % 4 === 2 && blue > 160 && (index >> 2) % (2 * info.width) > 84
    ),
    "bundled font shards produce CJK stroke outlines"
  )
  graph.createNode("TEXT", page.id, { fontFamily: "Inter", text: "\u0378" })
  assert.ok(
    (await diagnoseFonts(graph)).some(
      ({ code, message }) => code === "missing-glyph" && message.includes("U+378")
    )
  )

  const requests: string[] = []
  installHostFonts(
    {
      requestFonts: async (_epoch, family, style) => {
        if (!family) return { status: "catalog", platform: "win32", complete: true, fonts: [] }
        requests.push(family)
        if (family === "Cold Fixture") return { status: "retryable", reason: "timeout" }
        if (family === "Hiragino Sans GB" || family === "Microsoft YaHei" || family === "钉钉进步体")
          return {
            status: "face",
            family,
            style: style ?? "Regular",
            match: "exact",
            italic: false,
            weight: 400,
            bytes: family === "Hiragino Sans GB" ? new Uint8Array(64) : first
          }
        return { status: "missing" }
      }
    } as Parameters<typeof installHostFonts>[0],
    "fixture"
  )
  const managed = createDocumentGraph("design", "light")
  const managedPage = managed.getPages()[0]
  managed.createNode("TEXT", managedPage.id, { fontFamily: "Hiragino Sans GB", text: "Latin" })
  managed.createNode("TEXT", managedPage.id, { fontFamily: "Cold Fixture", text: "Latin" })
  const diagnostics: CanvasDiagnostic[] = await diagnoseFonts(managed)
  assert.deepEqual(requests.slice(0, 3).sort(), [
    "Cold Fixture",
    "Hiragino Sans GB",
    "Microsoft YaHei"
  ])
  assert.ok(
    diagnostics.some(
      ({ code, message }) => code === "font-substitution" && message.includes("Microsoft YaHei")
    )
  )
  assert.ok(diagnostics.every(({ message }) => !message.includes("Cold Fixture")))
  const dingTalkLocal = managed.createNode("TEXT", managedPage.id, {
    fontFamily: "DingTalk-JinBuTi", text: "Local fixture"
  })
  const matched = await diagnoseFonts(managed)
  assert.ok(requests.includes("DingTalk-JinBuTi") && requests.includes("钉钉进步体"))
  assert.ok(matched.some(({ code, message, nodeId }) =>
    nodeId === dingTalkLocal.id && code === "font-substitution" && message.includes("钉钉进步体")))
  console.log(
    "Offline resolver verified weighted CJK style runs, host fallback after invalid bytes, and retryable diagnostics"
  )
} finally {
  globalThis.fetch = originalFetch
  await vite.close()
}
