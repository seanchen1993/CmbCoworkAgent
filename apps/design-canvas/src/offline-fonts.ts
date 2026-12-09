import { getCanvasKit } from "@open-pencil/core/canvaskit"
import { fontManager } from "@open-pencil/core/text"
import type { SceneGraph } from "@open-pencil/scene-graph"
import inter from "@fontsource/inter/files/inter-latin-400-normal.woff2?url"
import interBold from "@fontsource/inter/files/inter-latin-700-normal.woff2?url"
import unicode from "@fontsource/noto-sans-sc/unicode.json"
import type { CanvasDiagnostic, DesignCanvasBridge } from "../../../src/shared/design-canvas"

const urls = import.meta.glob<string>(
  "../node_modules/@fontsource/noto-sans-sc/files/*-400-normal.woff2",
  {
    query: "?url",
    import: "default",
    eager: true
  }
)
const ranges = Object.entries(unicode).map(([shard, value]) => ({
  id: shard.replace(/^\[(\d+)\]$/, "$1"),
  ranges: value.split(",").map((part) => {
    const [first, last = first] = part.slice(2).split("-")
    return [parseInt(first, 16), parseInt(last, 16)]
  })
}))
const shards = new Map<string, Promise<void>>()
let prepared: Promise<string[]> | undefined

async function readFont(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error("无法读取打包的字体")
  return response.arrayBuffer()
}

export function prepareOfflineFonts() {
  return (prepared ??= (async () => {
    fontManager.setOnlineFontProviders({
      google: false,
      fontsource: false,
      bunny: false,
      fontshare: false
    })
    const [, latin, bold, initial] = await Promise.all([
      getCanvasKit(),
      readFont(inter),
      readFont(interBold),
      readNoto("118")
    ])
    await fontManager.markLoaded("Inter", "Regular", latin, "registered")
    await fontManager.markLoaded("Inter", "Bold", bold, "registered")
    await fontManager.markLoaded("Noto Sans SC", "Regular", initial, "registered")
    fontManager.setCJKFallbackFamily("Noto Sans SC")
    shards.set("118", Promise.resolve())
    await addShards(["115", "116", "117"])
    return ["Inter", "Noto Sans SC"]
  })())
}

async function readNoto(id: string) {
  const file =
    urls["../node_modules/@fontsource/noto-sans-sc/files/noto-sans-sc-" + id + "-400-normal.woff2"]
  if (!file) throw new Error("打包字体分片缺失：" + id)
  return readFont(file)
}

async function addShards(ids: string[]) {
  await Promise.all(
    ids.map((id) => {
      let current = shards.get(id)
      if (!current) {
        current = readNoto(id)
          .then(async (bytes) => {
            await fontManager.addFaceShard("Noto Sans SC", "Regular", bytes)
          })
          .catch((error) => {
            shards.delete(id)
            throw error
          })
        shards.set(id, current)
      }
      return current
    })
  )
}

export function installHostFonts(bridge: DesignCanvasBridge, epoch: string) {
  fontManager.setHostFontLoader(async (family, style) => {
    const result = await bridge.requestFonts(epoch, family, style)
    return "bytes" in result && result.bytes ? Uint8Array.from(result.bytes).buffer : null
  })
  void bridge
    .requestFonts(epoch)
    .then((result) => {
      if (!("fonts" in result)) return
      fontManager.setHostFontCatalog(
        result.fonts.map(({ family, styles }) => ({
          family,
          faces: styles.map((style) => ({
            style,
            italic: /italic|oblique/i.test(style),
            weight: /black/i.test(style)
              ? 900
              : /bold/i.test(style)
                ? 700
                : /light/i.test(style)
                  ? 300
                  : 400
          }))
        }))
      )
    })
    .catch(() => undefined)
}

export async function diagnoseFonts(graph: SceneGraph): Promise<CanvasDiagnostic[]> {
  const missing = new Map<string, CanvasDiagnostic>()
  const characters = new Set<number>()
  const nodes = [...graph.getAllNodes()].filter((node) => node.type === "TEXT")
  for (const node of nodes)
    for (const char of node.text) {
      if (characters.size >= 16_384) break
      const point = char.codePointAt(0)!
      if (point > 0x7f && !/\s/u.test(char)) characters.add(point)
    }
  const notCovered = new Set(characters)
  const needed: string[] = []
  for (const { id, ranges: spans } of ranges) {
    let matched = false
    for (const point of notCovered)
      if (spans.some(([first, last]) => point >= first && point <= last)) {
        notCovered.delete(point)
        matched = true
      }
    if (matched) needed.push(id)
  }
  await addShards(needed)
  const families = new Map<string, string>()
  for (const node of nodes) {
    if (!families.has(node.fontFamily)) families.set(node.fontFamily, node.id)
    for (const run of node.styleRuns) {
      const family = run.style.fontFamily
      if (family && !families.has(family)) families.set(family, node.id)
    }
    if (families.size >= 64) break
  }
  for (const [family, nodeId] of [...families].slice(0, 64)) {
    if (fontManager.isLoaded(family) || (await fontManager.loadFont(family).catch(() => null)))
      continue
    missing.set(family, {
      code: "font-fallback",
      severity: "warning",
      message: "缺少字体，使用本地回退：" + family,
      nodeId
    })
  }
  if (notCovered.size)
    missing.set("glyphs", {
      code: "missing-glyph",
      severity: "info",
      message:
        "内置 CJK 字体未覆盖这些字形，将尝试系统字体：" +
        [...notCovered]
          .slice(0, 20)
          .map((point) => "U+" + point.toString(16).toUpperCase())
          .join(" ")
    })
  return [...missing.values()]
}
