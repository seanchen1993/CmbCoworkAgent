import { cssColor, parseCssGradient, splitCss } from "../../../../shared/design-css-gradient"
import type {
  CanvasBounds,
  CanvasDiagnostic,
  SerializedCanvasScene
} from "../../../../shared/design-canvas"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { pixsoFallbackData } from "../../../../shared/design-canvas-pixso-ipc"
import { locateCanvasSpace } from "./canvas-space"

const MiB = 1024 * 1024
export const DOM_SCENE_LIMITS = {
  nodes: 8_000,
  depth: 64,
  sceneNodes: 50_000,
  document: 32 * MiB,
  assets: 256 * MiB,
  captureAssets: 6 * MiB,
  asset: 4 * MiB,
  svg: 128_000,
  diagnostics: 150
}

type Color = { r: number; g: number; b: number; a: number }
type Properties = Record<string, unknown>
type ComponentProperty = {
  id: string
  type: string
  defaultValue: string
  preferredValues?: string[]
}
type Layer = {
  id: string
  type: string
  parentId: string | null
  childIds: string[]
  name?: string
  componentId?: string | null
  instanceOverrides?: {
    self: EncodedMap<unknown>
    descendants: EncodedMap<EncodedMap<unknown>>
  }
  internalOnly?: boolean
  sharedStyleType?: string | null
  componentPropertyDefinitions?: ComponentProperty[]
  componentPropertyReferences?: Array<{ propertyId: string; field: string }>
  componentPropertyAssignments?: Record<string, string>
  variantPropSpecs?: Array<{ propDefId: string; value: string }>
  connectorStart?: { nodeId?: string | null } | null
  connectorEnd?: { nodeId?: string | null } | null
  source?: { id?: string | null }
  pluginData?: Array<{ pluginId: string; key: string; value: string }>
} & CanvasBounds
type LayerKind = "FRAME" | "RECTANGLE" | "ELLIPSE" | "TEXT"
export interface DomSnapshotNode {
  kind: "box" | "text" | "svg"
  name: string
  bounds: CanvasBounds
  style: Record<string, string>
  children?: DomSnapshotNode[]
  text?: string
  svg?: string
  asset?: string
  backgroundAsset?: string
  backgroundAssets?: Array<string | null>
  paintBounds?: CanvasBounds
  fallback?: string
}
export interface CanvasDomSnapshot {
  title: string
  bounds: CanvasBounds
  children: DomSnapshotNode[]
}
export interface DomAsset {
  hash: string
  bytes: Uint8Array
}
export interface DomSceneBuilder {
  pageId: string
  create(type: LayerKind, parent: string, properties: Properties): string
  get(id: string): CanvasBounds
  update(id: string, properties: Properties): void
  layout(id: string): void
  svg(parent: string, source: string, bounds: CanvasBounds): string | undefined
  image(asset: DomAsset): void
  serialize(): SerializedCanvasScene
}
export interface DomSceneEngine {
  parseColor?(value: string): Color | undefined
  create(title: string): DomSceneBuilder
  validate(scene: SerializedCanvasScene): void
  occupied(scene: SerializedCanvasScene): CanvasBounds[]
}

export interface CompiledDomScene {
  scene: SerializedCanvasScene
  artboardId: string
  diagnostics: CanvasDiagnostic[]
}

function diagnostic(list: CanvasDiagnostic[], code: string, message: string, nodeId?: string) {
  if (list.length < DOM_SCENE_LIMITS.diagnostics)
    list.push({ code, severity: "warning", message, nodeId })
}

function px(value = "") {
  return /^(?:-?[\d.]+px|0)$/.test(value) ? Number.parseFloat(value) || 0 : 0
}
function color(value = ""): Color | undefined {
  const parts = value.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/
  )
  if (!parts || Number(parts[4] ?? 1) === 0) return undefined
  return { r: +parts[1] / 255, g: +parts[2] / 255, b: +parts[3] / 255, a: Number(parts[4] ?? 1) }
}
const solid = (color: Color) => ({ type: "SOLID", color, opacity: 1, visible: true })
const white = { r: 1, g: 1, b: 1, a: 1 }

function validateBounds(bounds: CanvasBounds) {
  if (
    ![bounds.x, bounds.y, bounds.width, bounds.height].every(
      (n) => Number.isFinite(n) && Math.abs(n) <= 100_000
    ) ||
    bounds.width < 0 ||
    bounds.height < 0
  )
    throw new Error("画布页面尺寸超出限制")
}
function relative(box: CanvasBounds, origin: CanvasBounds): CanvasBounds {
  validateBounds(box)
  return { ...box, x: box.x - origin.x, y: box.y - origin.y }
}

function flex(style: DomSnapshotNode["style"]): Properties | undefined {
  if (!["flex", "inline-flex"].includes(style.display)) return
  if (!["row", "column"].includes(style.flexDirection) || style.flexWrap === "wrap-reverse") return
  const main = {
    normal: "MIN",
    "flex-start": "MIN",
    start: "MIN",
    center: "CENTER",
    "flex-end": "MAX",
    end: "MAX",
    "space-between": "SPACE_BETWEEN"
  }[style.justifyContent]
  const cross = {
    normal: "STRETCH",
    stretch: "STRETCH",
    "flex-start": "MIN",
    start: "MIN",
    center: "CENTER",
    "flex-end": "MAX",
    end: "MAX",
    baseline: "BASELINE"
  }[style.alignItems]
  if (!main || !cross) return
  const row = style.flexDirection === "row"
  return {
    layoutMode: row ? "HORIZONTAL" : "VERTICAL",
    layoutWrap: style.flexWrap === "wrap" ? "WRAP" : "NO_WRAP",
    layoutDirection: style.direction === "rtl" ? "RTL" : "LTR",
    primaryAxisSizing: "FIXED",
    counterAxisSizing: "FIXED",
    primaryAxisAlign: main,
    counterAxisAlign: cross,
    counterAxisAlignContent: style.alignContent === "space-between" ? "SPACE_BETWEEN" : "AUTO",
    itemSpacing: px(row ? style.columnGap : style.rowGap),
    counterAxisSpacing: px(row ? style.rowGap : style.columnGap),
    paddingTop: px(style.paddingTop),
    paddingRight: px(style.paddingRight),
    paddingBottom: px(style.paddingBottom),
    paddingLeft: px(style.paddingLeft)
  }
}
function matches(a: CanvasBounds, b: CanvasBounds) {
  return (
    Math.max(
      Math.abs(a.x - b.x),
      Math.abs(a.y - b.y),
      Math.abs(a.x + a.width - b.x - b.width),
      Math.abs(a.y + a.height - b.y - b.height)
    ) <= 2
  )
}

export function compileDomToScene(
  snapshot: CanvasDomSnapshot,
  assets: Readonly<Record<string, DomAsset>>,
  engine: DomSceneEngine
): CompiledDomScene {
  validateBounds(snapshot.bounds)
  const graph = engine.create(snapshot.title)
  const parseColor = (value: string) => cssColor(value) ?? engine.parseColor?.(value)
  const diagnostics: CanvasDiagnostic[] = []
  const artboardId = graph.create("FRAME", graph.pageId, {
    ...snapshot.bounds,
    x: 0,
    y: 0,
    name: snapshot.title,
    clipsContent: true,
    fills: [solid(white)]
  })
  let count = 0
  let bytes = 0
  const images = new Set<string>()
  function image(ref: string | undefined, mode: string) {
    if (!ref || !Object.hasOwn(assets, ref)) return
    const asset = assets[ref]
    if (!images.has(asset.hash)) {
      if (
        asset.bytes.length > DOM_SCENE_LIMITS.asset ||
        bytes + asset.bytes.length > DOM_SCENE_LIMITS.captureAssets
      ) {
        diagnostic(diagnostics, "image_budget", "图片超出画布导入大小限制")
        return
      }
      try {
        checkCanvasImagePixels(asset.bytes)
      } catch {
        diagnostic(diagnostics, "image_budget", "图片格式无效或超过像素限制")
        return
      }
      bytes += asset.bytes.length
      images.add(asset.hash)
      graph.image(asset)
    }
    return {
      type: "IMAGE",
      color: white,
      opacity: 1,
      visible: true,
      imageHash: asset.hash,
      imageScaleMode: mode
    }
  }
  function visit(
    node: DomSnapshotNode,
    parent: string,
    origin: CanvasBounds,
    depth: number
  ): string {
    if (++count > DOM_SCENE_LIMITS.nodes || depth > DOM_SCENE_LIMITS.depth)
      throw new Error("页面图层数量或深度超出限制")
    const box = relative(node.bounds, origin)
    const style = node.style
    if (node.kind === "svg" && node.svg && node.svg.length <= DOM_SCENE_LIMITS.svg) {
      const vector = graph.svg(parent, node.svg, box)
      if (vector) return vector
    }
    const bg = color(style.backgroundColor)
    const fg = color(style.color)
    const raster = image(
      node.asset ?? node.fallback,
      style.objectFit === "contain" ? "FIT" : "FILL"
    )
    const layout = flex(style)
    const radii = [
      "borderTopLeftRadius",
      "borderTopRightRadius",
      "borderBottomRightRadius",
      "borderBottomLeftRadius"
    ].map((key) => px(style[key]))
    const rounded =
      style.borderTopLeftRadius === "50%" ||
      radii.every((r) => r >= Math.min(box.width, box.height) / 2)
    const type =
      node.kind === "text"
        ? "TEXT"
        : node.children?.length || layout
          ? "FRAME"
          : rounded && box.width > 0 && box.height > 0
            ? "ELLIPSE"
            : "RECTANGLE"
    const sides = ["Top", "Right", "Bottom", "Left"]
    const weights = sides.map((side) => px(style["border" + side + "Width"]))
    const border = sides.map((side) => color(style["border" + side + "Color"])).find(Boolean)
    const layerValue = (key: string, index: number) => {
      const values = splitCss(style[key] ?? "", "comma").filter(Boolean)
      return values.length ? values[index % values.length] : ""
    }
    const textClip = style.backgroundClip?.includes("text") === true
    let approximatedGradient = false
    const backgrounds: Array<unknown> = []
    const layers = splitCss(style.backgroundImage ?? "", "comma").slice(0, 16)
    for (let index = layers.length - 1; index >= 0; index--) {
      const layer = layers[index]
      if (layer === "none" || !layer) continue
      const clip = layerValue("backgroundClip", index)
      if ((type === "TEXT") !== (clip === "text")) continue
      const size = layerValue("backgroundSize", index)
      if (/^url\(/i.test(layer)) {
        const asset = node.backgroundAssets?.[index] ?? (layers.length === 1 ? node.backgroundAsset : undefined)
        const fill = image(asset, size === "contain" ? "FIT" : "FILL")
        if (fill && type !== "TEXT") backgrounds.push(fill)
        if (size && !["auto", "contain", "cover"].includes(size) || !["", "0% 0%", "50% 50%"].includes(layerValue("backgroundPosition", index)))
          approximatedGradient = true
        continue
      }
      const source = node.paintBounds ?? node.bounds
      const areas = (axis: "Top" | "Right" | "Bottom" | "Left") => px(style["border" + axis + "Width"])
      const origin = layerValue("backgroundOrigin", index) || "padding-box"
      const insets = origin === "border-box" ? [0, 0, 0, 0] : [
        areas("Top"), areas("Right"), areas("Bottom"), areas("Left")
      ].map((inset, i) => inset + (origin === "content-box" ? px(style["padding" + sides[i]]) : 0))
      const areaW = source.width - insets[1] - insets[3]
      const areaH = source.height - insets[0] - insets[2]
      const cssLength = (entry: string | undefined, total: number, fallback: number) =>
        entry?.endsWith("%") ? total * (parseFloat(entry) / 100) : entry?.endsWith("px") ? px(entry) : fallback
      const [w, h] = splitCss(size, "space")
      const width = cssLength(w, areaW, areaW), height = cssLength(h, areaH, areaH)
      const position = splitCss(layerValue("backgroundPosition", index), "space")
      const x = source.x - node.bounds.x + insets[3] + cssLength(position[0], areaW - width, 0)
      const y = source.y - node.bounds.y + insets[0] + cssLength(position[1], areaH - height, 0)
      const gradient = parseCssGradient(layer, { width, height }, parseColor)
      if (!gradient) { if (layer.includes("gradient(")) approximatedGradient = true; continue }
      const t = gradient.gradientTransform
      const gradientTransform = {
        m00: t.m00 * box.width / width, m01: t.m01 * box.height / height, m02: t.m02 - t.m00 * x / width - t.m01 * y / height,
        m10: t.m10 * box.width / width, m11: t.m11 * box.height / height, m12: t.m12 - t.m10 * x / width - t.m11 * y / height
      }
      backgrounds.push({ ...gradient, color: gradient.gradientStops[0].color, gradientTransform, visible: true, opacity: 1 })
      if ((clip && !["border-box", "text"].includes(clip)) || width < areaW || height < areaH) approximatedGradient = true
    }
    const borderGradient = parseCssGradient(style.borderImageSource ?? "", box, parseColor)
    const borderPaint = borderGradient ? { ...borderGradient, color: borderGradient.gradientStops[0].color, visible: true, opacity: 1 }
      : border ? solid(border) : undefined
    const fills = type === "TEXT"
      ? backgrounds.length ? backgrounds : [solid(fg ?? { r: 0, g: 0, b: 0, a: 1 })]
      : [bg && solid(bg), ...backgrounds, raster].filter(Boolean)
    if (!layers.length && node.backgroundAsset && !textClip && type !== "TEXT") {
      const original = image(node.backgroundAsset, style.backgroundSize === "contain" ? "FIT" : "FILL")
      if (original) fills.splice(bg ? 1 : 0, 0, original)
    }
    const effects = (style.boxShadow?.match(/(?:\([^)]*\)|[^,])+/g) ?? [])
      .slice(0, 8)
      .flatMap((shadow) => {
        const tint = color(shadow.match(/rgba?\([^)]*\)/)?.[0])
        const lengths = (shadow.match(/-?[\d.]+px/g) ?? []).map(px)
        if (!tint || lengths.length < 2) return []
        return [
          {
            type: shadow.includes("inset") ? "INNER_SHADOW" : "DROP_SHADOW",
            offset: { x: lengths[0], y: lengths[1] },
            radius: lengths[2] ?? 0,
            spread: lengths[3] ?? 0,
            color: tint,
            visible: true
          }
        ]
      })
    const id = graph.create(type, parent, {
      ...box,
      name: node.name.slice(0, 160),
      fills,
      effects,
      opacity: style.opacity && Number.isFinite(+style.opacity) ? +style.opacity : 1,
      clipsContent:
        type === "FRAME" &&
        [style.overflowX, style.overflowY].some((x) =>
          ["hidden", "clip", "scroll", "auto"].includes(x)
        ),
      cornerRadius: radii[0],
      independentCorners: radii.some((r) => r !== radii[0]),
      topLeftRadius: radii[0],
      topRightRadius: radii[1],
      bottomRightRadius: radii[2],
      bottomLeftRadius: radii[3],
      ...(borderPaint && weights.some(Boolean)
        ? {
            strokes: [{ ...borderPaint, weight: Math.max(...weights), align: "INSIDE" }],
            independentStrokeWeights: weights.some((w) => w !== weights[0]),
            borderTopWeight: weights[0],
            borderRightWeight: weights[1],
            borderBottomWeight: weights[2],
            borderLeftWeight: weights[3],
            strokesIncludedInLayout: true
          }
        : {}),
      ...(type === "TEXT"
        ? {
            text: (node.text ?? "").slice(0, 16_384),
            fontSize: px(style.fontSize) || 14,
            fontFamily: style.fontFamily?.split(",")[0].replace(/["']/g, "").trim() || "Inter",
            fontWeight: Number(style.fontWeight) || 400,
            italic: /italic|oblique/.test(style.fontStyle ?? ""),
            textAlignHorizontal:
              { center: "CENTER", right: "RIGHT", justify: "JUSTIFIED", end: "RIGHT" }[
                style.textAlign
              ] ?? "LEFT",
            textDirection: style.direction === "rtl" ? "RTL" : "LTR",
            lineHeight: px(style.lineHeight)
              ? { value: px(style.lineHeight), unit: "PIXELS" }
              : null,
            letterSpacing: { value: px(style.letterSpacing), unit: "PIXELS" }
          }
        : {})
    })
    if (node.kind === "svg")
      diagnostic(
        diagnostics,
        "svg_fallback",
        raster ? "SVG 已保存为图片" : "SVG 无法转换，已保留占位",
        id
      )
    if (node.asset && !raster) diagnostic(diagnostics, "missing_image", "图片无法导入", id)
    if (
      (style.transform && style.transform !== "none") ||
      approximatedGradient || Boolean(borderGradient) ||
      (style.filter && style.filter !== "none") ||
      (style.borderTopStyle && !["none", "solid"].includes(style.borderTopStyle))
    )
      diagnostic(diagnostics, "approximated_style", "部分 CSS 样式使用了近似画布效果", id)
    const children = (node.children ?? []).map((child) => ({
      node: child,
      id: visit(child, id, node.bounds, depth + 1),
      bounds: relative(child.bounds, node.bounds)
    }))
    if (["flex", "inline-flex"].includes(style.display) && children.length) {
      const compatible =
        layout &&
        children.every(
          ({ node: child }) =>
            (child.style.order ?? "0") === "0" &&
            (!child.style.transform || child.style.transform === "none")
        )
      if (compatible) {
        graph.update(id, layout)
        for (const child of children) {
          const align = {
            "flex-start": "MIN",
            center: "CENTER",
            "flex-end": "MAX",
            stretch: "STRETCH",
            baseline: "BASELINE"
          }[child.node.style.alignSelf]
          graph.update(child.id, {
            layoutPositioning: ["absolute", "fixed"].includes(child.node.style.position)
              ? "ABSOLUTE"
              : "AUTO",
            layoutAlignSelf: align ?? "AUTO"
          })
        }
        graph.layout(id)
      }
      if (
        !compatible ||
        !matches(graph.get(id), box) ||
        children.some((child) => !matches(graph.get(child.id), child.bounds))
      ) {
        graph.update(id, { ...box, layoutMode: "NONE", layoutWrap: "NO_WRAP" })
        for (const child of children)
          graph.update(child.id, { ...child.bounds, layoutPositioning: "ABSOLUTE" })
        diagnostic(diagnostics, "layout_fallback", "弹性布局与原页面几何不匹配，已保留绝对位置", id)
      }
    }
    return id
  }
  for (const node of snapshot.children) visit(node, artboardId, snapshot.bounds, 1)
  const scene = graph.serialize()
  checkSceneBudget(scene)
  engine.validate(scene)
  return { scene, artboardId, diagnostics }
}

type EncodedMap<T> = { $canvasType: "map"; entries: [string, T][] }
type EncodedBytes = { $canvasType: "bytes"; entries: number[] }
const encodedMap = <T>(entries: [string, T][]): EncodedMap<T> => ({ $canvasType: "map", entries })
const styleTypes: Readonly<Record<string, string>> = {
  fillStyleId: "FILL", strokeStyleId: "FILL", textStyleId: "TEXT", effectStyleId: "EFFECT", gridStyleId: "GRID"
}
function entries<T>(field: unknown): [string, T][] {
  const map = field as EncodedMap<T> | undefined
  if (map?.$canvasType !== "map" || !Array.isArray(map.entries)) throw new Error("画布场景映射无效")
  return map.entries
}
function checkSceneBudget(scene: SerializedCanvasScene) {
  if (entries(scene.graph.nodes).length > DOM_SCENE_LIMITS.sceneNodes)
    throw new Error("画布节点数量超出限制")
  const assets = entries<EncodedBytes>(scene.graph.images)
  if (
    assets.reduce((sum, [, asset]) => sum + asset.entries.length, 0) > DOM_SCENE_LIMITS.assets ||
    new TextEncoder().encode(JSON.stringify(scene)).length > DOM_SCENE_LIMITS.document
  )
    throw new Error("画布文档或资源超出限制")
}

export function mergeDomArtboard(
  target: SerializedCanvasScene,
  compiled: CompiledDomScene,
  commandId: string,
  engine: DomSceneEngine
): CompiledDomScene {
  return mergeCanvasRoots(target, compiled, commandId, engine, compiled.artboardId)
}

export function mergeCanvasRoots(
  target: SerializedCanvasScene,
  imported: Pick<CompiledDomScene, "scene" | "diagnostics">,
  commandId: string,
  engine: DomSceneEngine,
  domArtboardId?: string,
  sourcePageId = imported.scene.pageId
): CompiledDomScene {
  const base = target.graph.rootId ? target : engine.create("Page 1").serialize()
  engine.validate(base)
  const nodes = new Map(entries<Layer>(base.graph.nodes))
  const page = nodes.get(base.pageId)
  const incoming = new Map(entries<Layer>(imported.scene.graph.nodes))
  const sourcePage = incoming.get(sourcePageId)
  const artboard = domArtboardId ? incoming.get(domArtboardId) : undefined
  const rootIds = domArtboardId ? [domArtboardId] : sourcePage?.childIds
  if (page?.type !== "CANVAS" || sourcePage?.type !== "CANVAS" || !rootIds?.length ||
      (domArtboardId && artboard?.type !== "FRAME"))
    throw new Error("画布页面或导入画板无效")

  // The DOM compiler imports one unrotated artboard. Pixso roots may be offset or rotated.
  const occupied = artboard ? [artboard] : engine.occupied({ ...imported.scene, pageId: sourcePageId })
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const box of occupied) {
    left = Math.min(left, box.x)
    top = Math.min(top, box.y)
    right = Math.max(right, box.x + box.width)
    bottom = Math.max(bottom, box.y + box.height)
  }
  if (![left, top, right, bottom].every(Number.isFinite)) throw new Error("导入画板范围无效")
  const at = locateCanvasSpace(engine.occupied(base), right - left, bottom - top)
  if (!at) throw new Error("当前页面没有可放置画板的位置")
  const keepRoots = new Set(rootIds)
  const images = new Map(entries<EncodedBytes>(base.graph.images))
  const hashes = new Map<string, string>()
  for (const [key, data] of entries<EncodedBytes>(imported.scene.graph.images)) {
    let id = key
    for (let suffix = 1; ; suffix++) {
      const stored = images.get(id)
      if (!stored) {
        images.set(id, data)
        break
      }
      if (
        stored.entries.length === data.entries.length &&
        stored.entries.every((byte, index) => byte === data.entries[index])
      )
        break
      id = key + "_" + suffix
    }
    hashes.set(key, id)
  }
  const taken = new Set(nodes.keys())
  for (const layer of nodes.values()) {
    if (layer.sharedStyleType && layer.source?.id) taken.add(layer.source.id)
    for (const property of layer.componentPropertyDefinitions ?? []) taken.add(property.id)
  }
  for (const [id] of entries(base.graph.variables)) taken.add(id)
  for (const [id, collection] of entries<{ modes?: { modeId: string }[] }>(
    base.graph.variableCollections
  )) {
    taken.add(id)
    for (const mode of collection.modes ?? []) taken.add(mode.modeId)
  }
  const ids = new Map<string, string>()
  const pending = rootIds.slice().reverse()
  const prefix = domArtboardId ? "dom_" : "pixso_"
  function reserve(id: string) {
    while (taken.has(id)) id += "_"
    taken.add(id)
    return id
  }
  while (pending.length) {
    const source = pending.pop()!
    const node = incoming.get(source)
    if (!node || ids.has(source)) throw new Error("导入画板层级无效")
    ids.set(source, reserve(prefix + commandId + "_" + ids.size))
    pending.push(...node.childIds.slice().reverse())
  }

  const styleKey = (type: string, id: string) => `${type}:\0${id}`
  const definitions = new Map<string, Layer>()
  const styleIds = new Map<string, string>()
  for (const node of incoming.values()) {
    if (!node.sharedStyleType || !node.source?.id) continue
    const key = styleKey(node.sharedStyleType, node.source.id)
    if (!definitions.has(key)) definitions.set(key, node)
  }
  const styleDependencies = new Set<string>()
  function registerStyle(key: string) {
    if (styleIds.has(key)) return
    const definition = definitions.get(key)
    if (!definition) return
    if (!ids.has(definition.id)) {
      if (definition.childIds.length) return
      ids.set(definition.id, reserve(prefix + commandId + "_" + ids.size))
      styleDependencies.add(definition.id)
    }
    // Shared styles are referenced by source ID, not by the graph ID of their layer.
    styleIds.set(key, ids.get(definition.id)!)
  }
  for (const source of ids.keys()) {
    const node = { ...incoming.get(source)! }
    delete node.source
    JSON.stringify(node, (key, value: unknown) => {
      if (Object.hasOwn(styleTypes, key) && typeof value === "string") registerStyle(styleKey(styleTypes[key], value))
      if (Array.isArray(value) && typeof value[0] === "string" &&
          Object.hasOwn(styleTypes, value[0]) && typeof value[1] === "string")
        registerStyle(styleKey(styleTypes[value[0]], value[1]))
      return value
    })
  }
  let internalPage: Layer | undefined
  if (styleDependencies.size) {
    const root = nodes.get(base.graph.rootId as string)
    if (!root) throw new Error("画布根节点无效")
    internalPage = root.childIds.map((id) => nodes.get(id))
      .find((child) => child?.type === "CANVAS" && child.internalOnly)
    if (!internalPage) {
      const id = reserve(prefix + commandId + "_styles")
      internalPage = {
        ...page, id, parentId: root.id, internalOnly: true, childIds: [],
        x: 0, y: 0, width: 0, height: 0, name: "Internal Only Canvas"
      }
      nodes.set(root.id, { ...root, childIds: [...root.childIds, id] })
    }
    internalPage = { ...internalPage, childIds: [
      ...internalPage.childIds, ...[...styleDependencies].map((id) => ids.get(id)!)
    ] }
    nodes.set(internalPage.id, internalPage)
  }

  const diagnostics = imported.diagnostics.map((item) => ({
    ...item,
    nodeId: item.nodeId ? ids.get(item.nodeId) : undefined
  }))
  const propertyIds = new Map<string, { id: string; type: string }>()
  for (const source of ids.keys()) {
    for (const property of incoming.get(source)?.componentPropertyDefinitions ?? []) {
      if (!propertyIds.has(property.id))
        propertyIds.set(property.id, {
          id: reserve(prefix + commandId + "_property_" + propertyIds.size), type: property.type
        })
    }
  }
  function componentPropertyValue(id: string, value: string) {
    return propertyIds.get(id)?.type === "INSTANCE_SWAP" && value
      ? ids.get(value)
      : value
  }
  const styleId = (field: string, value: string) => styleIds.get(styleKey(styleTypes[field], value))
  function rewrite(key: string, value: unknown) {
    // Variable definitions are outside this transfer. Keep the materialized values.
    if (key === "boundVariables" || key === "variableModes") return {}
    if (typeof value !== "string") return value
    if (key === "imageHash") return hashes.get(value) ?? value
    if (key === "sourceNodeId") return ids.get(value)
    if (Object.hasOwn(styleTypes, key)) return styleId(key, value) ?? null
    return value
  }
  function remapOverrides(owner: Layer) {
    const fields = (map: EncodedMap<unknown>) => encodedMap(entries(map).flatMap(([field, value]) => {
      if (field === "boundVariables" || field === "variableModes" || field === "componentPropertyAssignments" ||
          field.startsWith("boundVariables/") || field.startsWith("variableModes/")) return []
      const assignment = "componentPropertyAssignments/"
      if (field.startsWith(assignment)) {
        const id = field.slice(assignment.length)
        const mapped = propertyIds.get(id)?.id
        const next = typeof value === "string" ? componentPropertyValue(id, value) : value
        return mapped && next !== undefined ? [[assignment + mapped, next] as [string, unknown]] : []
      }
      if (typeof value === "string" && (field === "componentId" || field === "sourceComponentId")) {
        const mapped = ids.get(value)
        return mapped && (field !== "componentId" || incoming.get(value)?.type === "COMPONENT")
          ? [[field, mapped] as [string, unknown]] : []
      }
      if (typeof value === "string" && Object.hasOwn(styleTypes, field)) {
        const mapped = styleId(field, value)
        return mapped ? [[field, mapped] as [string, unknown]] : []
      }
      return [[field, value == null ? value : JSON.parse(JSON.stringify(value, rewrite))] as [string, unknown]]
    }))
    const state = owner.instanceOverrides
    return {
      self: fields(state?.self ?? encodedMap([])),
      descendants: encodedMap(entries<EncodedMap<unknown>>(state?.descendants ?? encodedMap([]))
        .flatMap(([target, values]) => {
          const mapped = ids.get(target)
          let parent = incoming.get(target)?.parentId
          for (let depth = 0; parent && depth <= 128; depth++) {
            if (parent === owner.id) return mapped ? [[mapped, fields(values)] as [string, EncodedMap<unknown>]] : []
            parent = incoming.get(parent)?.parentId
          }
          return []
        }))
    }
  }
  for (const [source, id] of ids) {
    const original = incoming.get(source)!
    const { source: metadata, ...content } = original
    delete content.instanceOverrides
    const node = JSON.parse(JSON.stringify(content, rewrite)) as Layer
    const isRoot = keepRoots.has(source)
    const componentId = original.componentId ? ids.get(original.componentId) ?? null : null
    const detached = original.type === "INSTANCE" &&
      (!componentId || incoming.get(original.componentId!)?.type !== "COMPONENT")
    if (detached)
      diagnostic(diagnostics, "pixso-instance-dependency", "主组件未随导入内容插入，已保留可编辑图层", id)
    const definitions = node.componentPropertyDefinitions?.flatMap((property) => {
      const mapped = propertyIds.get(property.id)?.id
      return mapped ? [{
        ...property, id: mapped,
        defaultValue: componentPropertyValue(property.id, property.defaultValue) ?? "",
        preferredValues: property.type === "INSTANCE_SWAP"
          ? property.preferredValues?.flatMap((value) => ids.get(value) ?? [])
          : property.preferredValues
      }] : []
    })
    for (const endpoint of [node.connectorStart, node.connectorEnd]) {
      if (endpoint?.nodeId) endpoint.nodeId = ids.get(endpoint.nodeId) ?? null
    }
    nodes.set(id, {
      ...node,
      id,
      source: node.sharedStyleType && metadata ? { ...metadata, id } : metadata,
      parentId: styleDependencies.has(source) ? internalPage!.id : isRoot ? page.id : ids.get(node.parentId!)!,
      childIds: node.childIds.map((child) => ids.get(child)!),
      componentId: detached ? null : componentId,
      ...(definitions ? { componentPropertyDefinitions: definitions } : {}),
      ...(node.componentPropertyReferences ? {
        componentPropertyReferences: node.componentPropertyReferences.flatMap((reference) => {
          const propertyId = propertyIds.get(reference.propertyId)?.id
          return propertyId ? [{ ...reference, propertyId }] : []
        })
      } : {}),
      ...(node.componentPropertyAssignments ? {
        componentPropertyAssignments: Object.fromEntries(
          (detached ? [] : Object.entries(node.componentPropertyAssignments)).flatMap(([id, value]) => {
            const mapped = propertyIds.get(id)?.id
            const next = componentPropertyValue(id, value)
            return mapped && next !== undefined ? [[mapped, next]] : []
          })
        )
      } : {}),
      ...(node.variantPropSpecs ? {
        variantPropSpecs: node.variantPropSpecs.flatMap((spec) => {
          const propDefId = propertyIds.get(spec.propDefId)?.id
          return propDefId ? [{ ...spec, propDefId }] : []
        })
      } : {}),
      instanceOverrides: detached ? { self: encodedMap([]), descendants: encodedMap([]) } : remapOverrides(original),
      ...(detached ? {
        type: "FRAME",
        pluginData: [...(node.pluginData ?? []), ...pixsoFallbackData("INSTANCE", "missing-merge-component")]
      } : {}),
      ...(isRoot ? { x: node.x + at.x - left, y: node.y + at.y - top } : {})
    })
  }
  const inserted = rootIds.map(id => ids.get(id)!)
  nodes.set(page.id, { ...page, childIds: [...page.childIds, ...inserted] })
  const scene: SerializedCanvasScene = {
    version: 1,
    revision: target.revision + 1,
    pageId: base.pageId,
    graph: { ...base.graph, nodes: encodedMap([...nodes]), images: encodedMap([...images]) }
  }
  checkSceneBudget(scene)
  engine.validate(scene)
  return {
    scene,
    artboardId: inserted[0],
    diagnostics
  }
}
