import { getCanvasKit } from "@open-pencil/core/canvaskit"
import {
  collectNodeFontFaceRefs,
  fontManager,
  prepareTextFonts,
  sfntFont,
  textFontFace
} from "@open-pencil/core/text"
import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import inter from "@open-pencil/core/assets/InterVariable.ttf?url"
import interItalic from "@open-pencil/core/assets/InterVariable-Italic.ttf?url"
import unicode from "@fontsource/noto-sans-sc/unicode.json"
import type {
  CanvasDiagnostic,
  CanvasFontResult,
  DesignCanvasBridge
} from "../../../src/shared/design-canvas"
import {
  fontFamilyKey,
  fontStyleAttributes,
  fontStyleKey
} from "../../../src/shared/design-canvas-fonts"
import { resolveFontChoice, type FontLookup } from "./font-resolution"

const notoUrls = import.meta.glob<string>(
  "../node_modules/@fontsource/noto-sans-sc/files/*-{400,500,600,700}-normal.woff2",
  { query: "?url", import: "default", eager: true }
)
const ranges = Object.entries(unicode).map(([shard, value]) => ({
  id: shard.replace(/^\[(\d+)\]$/, "$1"),
  ranges: value.split(",").map((part) => {
    const [first, last] = part.trim().slice(2).split("-")
    return [parseInt(first, 16), parseInt(last ?? first, 16)]
  })
}))
const MAX_CHARACTERS = 16_384
const MAX_FACES = 64
const NOTO = "Noto Sans SC"
const NOTO_WEIGHTS = [400, 500, 600, 700]
const bundledFiles = new Map<string, Promise<ArrayBuffer>>()
const notoRegistrations = new Map<string, Promise<void>>()
let prepared: Promise<string[]> | undefined

type HostFace = Omit<Extract<CanvasFontResult, { status: "face" }>, "bytes"> & {
  bytes: ArrayBuffer
}
let host:
  | {
      request: (family: string, style: string) => Promise<CanvasFontResult>
      platform: Promise<string>
    }
  | undefined
const hostReads = new Map<string, Promise<FontLookup<HostFace>>>()
const hostMisses = new Map<string, number>()
const loads = new Map<string, Promise<Resolution>>()
const resolutions = new Map<string, Resolution>()

interface Resolution {
  kind: "exact" | "substitution" | "missing" | "pending"
  bytes: ArrayBuffer | null
  family?: string
  style?: string
  notoWeight?: number
  retryAt?: number
}

function readFont(url: string) {
  let pending = bundledFiles.get(url)
  if (!pending) {
    pending = fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error("无法读取打包的字体")
        // CanvasKit accepts WOFF2, but the glyph outline reader needs the sfnt tables.
        return response.arrayBuffer().then(sfntFont)
      })
      .catch((error) => {
        bundledFiles.delete(url)
        throw error
      })
    bundledFiles.set(url, pending)
  }
  return pending
}

function readNoto(id: string, weight: number) {
  const file =
    notoUrls[
      `../node_modules/@fontsource/noto-sans-sc/files/noto-sans-sc-${id}-${weight}-normal.woff2`
    ]
  if (!file) throw new Error("打包字体分片缺失：" + id)
  return readFont(file)
}

function neededShards(characters: string): string[] {
  const remaining = new Set<number>()
  for (const char of characters) {
    if (remaining.size >= MAX_CHARACTERS) break
    if (!/\s/u.test(char)) remaining.add(char.codePointAt(0)!)
  }
  const needed: string[] = []
  for (const { id, ranges: spans } of ranges) {
    let matched = false
    for (const point of remaining) {
      if (!spans.some(([first, last]) => point >= first && point <= last)) continue
      remaining.delete(point)
      matched = true
    }
    if (matched && id !== "118") needed.push(id)
    if (!remaining.size) break
  }
  return needed
}

async function addNotoShards(
  family: string,
  style: string,
  weight: number,
  ids: readonly string[]
) {
  for (let start = 0; start < ids.length; start += 8) {
    await Promise.all(
      ids.slice(start, start + 8).map((id) => {
        const key = JSON.stringify([family, style, weight, id])
        let pending = notoRegistrations.get(key)
        if (!pending) {
          pending = readNoto(id, weight)
            .then((bytes) => fontManager.addFaceShard(family, style, bytes))
            .catch((error) => {
              notoRegistrations.delete(key)
              throw error
            })
          notoRegistrations.set(key, pending)
        }
        return pending
      })
    )
  }
}

export function prepareOfflineFonts() {
  return (prepared ??= (async () => {
    fontManager.setOnlineFontProviders({
      google: false,
      fontsource: false,
      bunny: false,
      fontshare: false
    })
    const [, latin, initial] = await Promise.all([
      getCanvasKit(),
      readFont(inter),
      readNoto("118", 400)
    ])
    await fontManager.markLoaded("Inter", "Regular", latin, "bundled")
    await fontManager.markLoaded(NOTO, "Regular", initial, "bundled")
    fontManager.setCJKFallbackFamily(NOTO)
    await addNotoShards(NOTO, "Regular", 400, ["115", "116", "117"])
    return ["Inter", NOTO]
  })().catch((error) => {
    prepared = undefined
    throw error
  }))
}

function requestHost(family: string, style: string): Promise<FontLookup<HostFace>> {
  if (!host) return Promise.resolve({ status: "missing" })
  const currentHost = host
  const key = JSON.stringify([fontFamilyKey(family), fontStyleKey(style)])
  if ((hostMisses.get(key) ?? 0) > Date.now()) return Promise.resolve({ status: "missing" })
  let pending = hostReads.get(key)
  if (!pending) {
    pending = (async (): Promise<FontLookup<HostFace>> => {
      let result = await currentHost.request(family, style)
      for (const delay of [100, 250, 500]) {
        if (result.status !== "retryable" || result.reason === "timeout") break
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
        result = await currentHost.request(family, style)
      }
      if (result.status === "retryable") return result
      if (result.status !== "face") {
        if (hostMisses.size >= 256) hostMisses.delete(hostMisses.keys().next().value!)
        hostMisses.set(key, Date.now() + 3000)
        return { status: "missing" }
      }
      const bytes = new Uint8Array(result.bytes).buffer
      const ck = await getCanvasKit()
      // This is the same decode used by registerFont, which returns null for invalid bytes.
      const typeface = ck.Typeface.MakeTypefaceFromData(bytes)
      if (!typeface) return { status: "missing" }
      typeface.delete()
      return { status: "found", face: { ...result, bytes } }
    })()
      .catch((): FontLookup<HostFace> => ({ status: "retryable" }))
      .finally(() => hostReads.delete(key))
    hostReads.set(key, pending)
  }
  return pending
}

export function installHostFonts(bridge: DesignCanvasBridge, epoch: string) {
  const first = bridge.requestFonts(epoch)
  const catalog = (async () => {
    let result = await first
    for (const delay of [200, 500, 1000, 2000]) {
      if (result.status === "catalog") {
        fontManager.setHostFontCatalog(result.fonts)
        if (result.complete) break
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delay))
      result = await bridge.requestFonts(epoch)
    }
    if (result.status === "catalog") fontManager.setHostFontCatalog(result.fonts)
  })()
  const platform = first
    .then((result) => (result.status === "catalog" ? result.platform : ""))
    .catch(() => "")
  host = { request: (family, style) => bridge.requestFonts(epoch, family, style), platform }
  fontManager.setHostFontLoader(async (family, style) => {
    const result = await requestHost(family, style)
    return result.status === "found" ? result.face.bytes : null
  })
  void catalog.catch(() => undefined)
}

async function resolveFace(family: string, style: string): Promise<Resolution> {
  const name = fontFamilyKey(family)
  const choice = await resolveFontChoice(
    family,
    (await host?.platform) ?? "",
    host ? (candidate) => requestHost(candidate, style) : undefined
  )
  const documentFace = () =>
    fontManager.loadedFontSource(family, style) === "registered"
      ? fontManager.loadedData(family, style)
      : null
  const embedded = documentFace()
  if (embedded) return { kind: "exact", bytes: embedded }
  if (choice.face) {
    const actual = choice.face
    await fontManager.markLoaded(
      family,
      style,
      actual.bytes,
      choice.equivalent ? "fallback" : "local"
    )
    if (family !== actual.family) fontManager.registerFontInBrowser(family, style, actual.bytes)
    return {
      kind: choice.equivalent || actual.match === "closest" ? "substitution" : "exact",
      bytes: actual.bytes,
      family: actual.family,
      style: actual.style
    }
  }
  const bundled =
    choice.bundled ?? (name === "inter" ? "Inter" : name === fontFamilyKey(NOTO) ? NOTO : undefined)
  if (bundled) {
    const { weight, italic } = fontStyleAttributes(style)
    const notoWeight =
      bundled === NOTO
        ? NOTO_WEIGHTS.reduce((a, b) => (Math.abs(a - weight) <= Math.abs(b - weight) ? a : b))
        : undefined
    const bytes =
      notoWeight === undefined
        ? await readFont(italic ? interItalic : inter)
        : await readNoto("118", notoWeight)
    const embedded = documentFace()
    if (embedded) return { kind: "exact", bytes: embedded }
    await fontManager.markLoaded(family, style, bytes, "bundled")
    return {
      kind: choice.retryable
        ? "pending"
        : name === fontFamilyKey(bundled) &&
            (notoWeight === undefined || (notoWeight === weight && !italic))
          ? "exact"
          : "substitution",
      bytes,
      family: bundled,
      style: notoWeight === undefined ? style : String(notoWeight),
      notoWeight,
      retryAt: choice.retryable ? Date.now() + 1500 : undefined
    }
  }
  if (choice.retryable) return { kind: "pending", bytes: null, retryAt: Date.now() + 1500 }
  // Built-in script and metrics fonts still use OpenPencil's bundled resolution.
  const bytes = await fontManager.loadFont(family, style).catch(() => null)
  const source = fontManager.loadedFontSource(family, style)
  return bytes && source !== "stand-in"
    ? { kind: "exact", bytes }
    : { kind: "missing", bytes, retryAt: Date.now() + 30_000 }
}

async function loadFace(
  family: string,
  style: string,
  shards: readonly string[]
): Promise<Resolution> {
  if (!family.trim() || family.length > 256 || style.length > 256)
    return { kind: "missing", bytes: null }
  const source = fontManager.loadedFontSource(family, style)
  const own = fontManager.loadedData(family, style)
  if (source === "registered" && own) return { kind: "exact", bytes: own }
  // Resolve other styles of a document-provided variable face through OpenPencil.
  if (!source && fontManager.familyVariation(family)) {
    const bytes = await fontManager.loadFont(family, style)
    if (fontManager.loadedFontSource(family, style) === "registered" && bytes)
      return { kind: "exact", bytes }
  }

  const key = JSON.stringify([family, style])
  let result = resolutions.get(key)
  if (!result || (result.retryAt && result.retryAt <= Date.now())) {
    let pending = loads.get(key)
    if (!pending) {
      pending = resolveFace(family, style)
        .then((resolution) => {
          resolutions.set(key, resolution)
          if (resolutions.size > 256) resolutions.delete(resolutions.keys().next().value!)
          return resolution
        })
        .finally(() => loads.delete(key))
      loads.set(key, pending)
    }
    result = await pending
  }
  if (result.notoWeight !== undefined) await addNotoShards(family, style, result.notoWeight, shards)
  return result
}

export async function loadOfflineFace(
  family: string,
  style = "Regular",
  characters = "",
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  await prepareOfflineFonts()
  const needed = neededShards(characters)
  const [face] = await Promise.all([
    loadFace(family, style, needed),
    addNotoShards(NOTO, "Regular", 400, needed)
  ])
  signal?.throwIfAborted()
  return face.bytes
}

interface FontUse {
  family: string
  style: string
  weight: number
  italic: boolean
  nodeId: string
  characters: Set<string>
}

export function collectOfflineFontUses(graph: SceneGraph) {
  const nodes: SceneNode[] = []
  const uses = new Map<string, FontUse>()
  const key = (face: { family: string; style: string }) => JSON.stringify([face.family, face.style])
  let characterCount = 0
  for (const node of graph.getAllNodes()) {
    if (node.type !== "TEXT") continue
    nodes.push(node)
    for (const face of collectNodeFontFaceRefs(node)) {
      if (uses.size < MAX_FACES && !uses.has(key(face)))
        uses.set(key(face), { ...face, nodeId: node.id, characters: new Set() })
    }
    const collect = (face: ReturnType<typeof textFontFace>, text: string) => {
      const use = uses.get(key(face))
      if (!use || characterCount >= MAX_CHARACTERS) return
      for (const char of text) {
        if (
          !/[\p{Cc}\p{Cf}\s\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u.test(char) &&
          !use.characters.has(char)
        ) {
          use.characters.add(char)
          if (++characterCount >= MAX_CHARACTERS) break
        }
      }
    }
    const base = textFontFace(node)
    let at = 0
    for (const run of node.styleRuns) {
      if (run.start > at) collect(base, node.text.slice(at, run.start))
      collect(
        textFontFace(node, run.style),
        node.text.slice(Math.max(at, run.start), run.start + run.length)
      )
      at = Math.max(at, run.start + run.length)
    }
    collect(base, node.text.slice(at))
  }
  const faces = [...uses.values()]
  const signature = JSON.stringify(
    faces
      .map(({ family, style, characters }) => [family, style, [...characters].sort().join("")])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  )
  return { faces, nodes, signature }
}

async function missingGlyphs(uses: readonly FontUse[]): Promise<number[]> {
  const ck = await getCanvasKit()
  const platformEmoji = typeof OffscreenCanvas !== "undefined"
  if (
    platformEmoji &&
    uses.some(({ characters }) =>
      [...characters].some((char) =>
        /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(char)
      )
    )
  )
    await fontManager.loadFont("OpenPencil Emoji Metrics").catch(() => null)
  const provider = fontManager.acquireProvider(ck)
  const collection = ck.FontCollection.Make()
  collection.setDefaultFontManager(provider)
  collection.enableFontFallback()
  const missing = new Set<number>()
  const registered = (family: string, style: string) => [
    fontManager.renderFamily(family, style),
    ...fontManager.renderShardFamilies(family, style)
  ]
  try {
    for (const use of uses) {
      if (!use.characters.size) continue
      const fallbacks = [
        ...fontManager.getArabicFallbackFamilies(),
        ...fontManager.getCJKFallbackFamilies()
      ]
      const families = [
        ...new Set([
          ...registered(use.family, use.style),
          ...registered("Inter", use.style),
          "Inter",
          ...fallbacks.flatMap((family) => registered(family, "Regular")),
          ...(platformEmoji ? ["OpenPencil Emoji Metrics"] : [])
        ])
      ]
      const weights = [
        ck.FontWeight.Thin,
        ck.FontWeight.ExtraLight,
        ck.FontWeight.Light,
        ck.FontWeight.Normal,
        ck.FontWeight.Medium,
        ck.FontWeight.SemiBold,
        ck.FontWeight.Bold,
        ck.FontWeight.ExtraBold,
        ck.FontWeight.Black,
        ck.FontWeight.ExtraBlack
      ]
      const weight = weights[Math.max(1, Math.min(10, Math.round(use.weight / 100))) - 1]
      const builder = ck.ParagraphBuilder.MakeFromFontCollection(
        new ck.ParagraphStyle({
          textStyle: {
            fontFamilies: families,
            fontSize: 16,
            fontStyle: { weight, slant: use.italic ? ck.FontSlant.Italic : ck.FontSlant.Upright }
          }
        }),
        collection
      )
      try {
        builder.addText([...use.characters].join(""))
        const paragraph = builder.build()
        try {
          paragraph.layout(100_000)
          for (const point of paragraph.unresolvedCodepoints()) {
            missing.add(point)
            if (missing.size >= 20) return [...missing]
          }
        } finally {
          paragraph.delete()
        }
      } finally {
        builder.delete()
      }
    }
    return [...missing]
  } finally {
    collection.delete()
    fontManager.releaseProvider(provider)
  }
}

export async function inspectOfflineFonts(requirements: ReturnType<typeof collectOfflineFontUses>) {
  await prepareOfflineFonts()
  const generation = fontManager.generation()
  const diagnostics: CanvasDiagnostic[] = []
  const missing = new Map<string, string>()
  const characters = requirements.faces.map((use) => [...use.characters].join("")).join("")
  const shards = neededShards(characters)
  const seenSubstitutions = new Set<string>()
  const pending = new Set<string>()
  await addNotoShards(NOTO, "Regular", 400, shards)
  const faces = requirements.faces
  for (let at = 0; at < faces.length; at += 2) {
    const batch = faces.slice(at, at + 2)
    const results = await Promise.all(
      batch.map((use) =>
        loadFace(use.family, use.style, neededShards([...use.characters].join("")))
      )
    )
    for (const [index, resolution] of results.entries()) {
      const use = batch[index]
      const key = fontFamilyKey(use.family)
      if (resolution.kind === "pending") pending.add(key)
      if (resolution.kind === "missing" && !missing.has(key)) {
        missing.set(key, use.family)
        diagnostics.push({
          code: "font-fallback",
          severity: "warning",
          message: "缺少字体，使用本地回退：" + use.family,
          nodeId: use.nodeId
        })
      }
      if (resolution.kind === "substitution" && !seenSubstitutions.has(key)) {
        seenSubstitutions.add(key)
        diagnostics.push({
          code: "font-substitution",
          severity: "info",
          nodeId: use.nodeId,
          message: `${use.family} ${use.style} 使用 ${resolution.family} ${resolution.style}`
        })
      }
    }
  }
  // Let OpenPencil load its script/emoji fallbacks and invalidate text pictures in the same pass.
  await prepareTextFonts(requirements.nodes, {
    concurrency: 2,
    loadFont: (family, style) => {
      // Graph font loads above are bounded by the same face inventory.
      if (resolutions.has(JSON.stringify([family, style])) || family === "Inter")
        return loadFace(family, style, [])
      return Promise.resolve(fontManager.loadedData(family, style))
    }
  })
  if (!pending.size) {
    const points = await missingGlyphs(faces)
    if (points.length)
      diagnostics.push({
        code: "missing-glyph",
        severity: "info",
        message:
          "当前字体无法显示这些字形：" +
          points.map((point) => "U+" + point.toString(16).toUpperCase()).join(" ")
      })
  }
  if (fontManager.generation() !== generation)
    for (const node of requirements.nodes) node.textPicture = null
  return { diagnostics, missing, pending }
}

export async function diagnoseFonts(graph: SceneGraph): Promise<CanvasDiagnostic[]> {
  return (await inspectOfflineFonts(collectOfflineFontUses(graph))).diagnostics
}
