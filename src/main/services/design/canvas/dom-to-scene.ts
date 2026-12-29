import { prototypePlugin, type DomBoard } from "../../../../shared/design-canvas-split"
import {
  CANVAS_IMPORT_BYTES,
  CANVAS_MAX_ASSETS_BYTES,
  CANVAS_SCENE_NODES,
  assertNoMixedCanvasImageTransports,
  cloneCanvasBinaryImages,
  mapCanvasSceneLayers
} from "../../../../shared/design-canvas-scene"
import { cssColor, parseCssGradient, splitCss } from "../../../../shared/design-css-gradient"
import type {
  CanvasBounds,
  CanvasBinaryImages,
  CanvasDiagnostic,
  CanvasSceneBundle,
  SerializedCanvasScene
} from "../../../../shared/design-canvas"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import {
  DOM_SNAPSHOT_LIMITS,
  type CanvasDomImportSummary,
  type CanvasDomSnapshot,
  type DomAsset,
  type DomSnapshotNode,
  type DomTransform
} from "../../../../shared/design-canvas-dom-snapshot"
import { pixsoFallbackData } from "../../../../shared/design-canvas-pixso-ipc"
import { locateCanvasSpace } from "./canvas-space"
import { normalizeDomSnapshot, type NormalizedDomNode } from "./dom-normalize"
import { planDomLayout, tryDomLayout, type DomLayoutState } from "./dom-layout"
import { planDomImage } from "./dom-image-paint"
import { planDomComponents } from "./dom-components"
import { planDomDesignTokens, type DomDesignToken, type DomTokenReading } from "./dom-design-tokens"
import { transferDomVariables } from "./dom-variable-transfer"

export type { CanvasDomImportSummary, CanvasDomSnapshot, DomAsset, DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"

const MiB = 1024 * 1024
export const DOM_SCENE_LIMITS = {
  nodes: DOM_SNAPSHOT_LIMITS.nodes,
  depth: DOM_SNAPSHOT_LIMITS.depth,
  sceneNodes: CANVAS_SCENE_NODES,
  document: CANVAS_IMPORT_BYTES,
  assets: CANVAS_MAX_ASSETS_BYTES,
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
  variableModes?: Record<string, string>
  variantPropSpecs?: Array<{ propDefId: string; value: string }>
  connectorStart?: { nodeId?: string | null } | null
  connectorEnd?: { nodeId?: string | null } | null
  source?: { id?: string | null }
  pluginData?: Array<{ pluginId: string; key: string; value: string }>
} & CanvasBounds
type LayerKind = "FRAME" | "RECTANGLE" | "ELLIPSE" | "TEXT"
export interface DomSceneBuilder {
  pageId: string
  create(type: LayerKind, parent: string, properties: Properties): string
  get(id: string): CanvasBounds
  worldBounds?(id: string): CanvasBounds
  snapshotLayout(id: string): DomLayoutState[]
  update(id: string, properties: Properties): void
  layout(id: string): void
  transform?(id: string, transform: DomTransform): void
  svg(parent: string, source: string, bounds: CanvasBounds, name?: string): string | undefined
  image(asset: DomAsset): void
  readTokenFields?(id: string, origins: Record<string, string>): DomTokenReading[]
  installTokens?(tokens: DomDesignToken[]): { variables: number; variableBindings: number }
  componentize?(name: string, ids: string[]): number
  serialize(): CanvasSceneBundle
}
export interface DomSceneEngine {
  parseColor?(value: string): Color | undefined
  create(title: string): DomSceneBuilder
  validate(bundle: CanvasSceneBundle): void
  occupied(bundle: CanvasSceneBundle): CanvasBounds[]
}

export interface CompiledDomScene {
  scene: SerializedCanvasScene
  images: CanvasBinaryImages
  artboardId: string
  artboardIds?: string[]
  insertedRootIds?: string[]
  diagnostics: CanvasDiagnostic[]
  summary?: CanvasDomImportSummary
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

export function compileDomToScene(
  snapshot: CanvasDomSnapshot,
  assets: Readonly<Record<string, DomAsset>>,
  engine: DomSceneEngine,
  boards?: DomBoard[]
): CompiledDomScene & { summary: CanvasDomImportSummary } {
  return compileScene(snapshot, assets, engine, true, boards)
}

function compileScene(snapshot: CanvasDomSnapshot, assets: Readonly<Record<string, DomAsset>>, engine: DomSceneEngine,
  enrich: boolean, boards?: DomBoard[]): CompiledDomScene & { summary: CanvasDomImportSummary } {
  const inputs = boards?.length ? boards.map(board => board.snapshot) : [snapshot]
  const normalized = inputs.map(input => {
    validateBounds(input.bounds)
    return normalizeDomSnapshot(input)
  })
  const graph = engine.create(snapshot.title)
  const parseColor = (value: string) => cssColor(value) ?? engine.parseColor?.(value)
  const solidColor = (value?: string) => value ? parseColor(value) ?? color(value) : undefined
  const diagnostics: CanvasDiagnostic[] = []
  const summary: Required<CanvasDomImportSummary> = { editableTexts: 0, frames: 0, shapes: 0, images: 0, vectors: 0,
    layoutFallbacks: 0, rasterizedNodes: 0, placeholders: 0, collapsedWrappers: normalized.reduce((n, item) => n + item.collapsedWrappers, 0),
    components: 0, instances: 0, variables: 0, variableBindings: 0 }
  let x = 0, y = 0, rowHeight = 0
  const rowWidth = Math.max(2400, ...inputs.map(input => input.bounds.width * 2 + 96))
  const artboardIds = inputs.map((input, i) => {
    const { width, height } = input.bounds
    const change = boards && i && boards[i - 1].choice.kind !== boards[i].choice.kind
    if (change || (x && x + width > rowWidth)) {
      x = 0
      y += rowHeight + (change ? 156 : 96)
      rowHeight = 0
    }
    if (y + height > 100_000) throw new Error("画板范围过大，请减少选中的画板")
    const id = graph.create("FRAME", graph.pageId, {
      x, y, width, height, name: input.title, clipsContent: true, fills: [solid(white)]
    })
    x += width + 96
    rowHeight = Math.max(rowHeight, height)
    return id
  })
  const artboardId = artboardIds[0]
  const links = new Map<string, string>()
  const routes = new Map<string, string>()
  boards?.forEach((board, index) => {
    for (const source of [board, ...(board.aliases ?? [])]) {
      if (source.pageKey) routes.set(source.pageKey, artboardIds[index])
      for (const key of source.triggers) {
        const scoped = source.scope + "/" + key
        if (!links.has(scoped) || board.choice.kind === "state") links.set(scoped, artboardIds[index])
      }
    }
  })
  let current = 0
  let activeBounds = snapshot.bounds
  let bytes = 0
  const images = new Set<string>()
  const dimensions = new Map<string, Pick<CanvasBounds, "width" | "height">>()
  const layerIds = new Map<NormalizedDomNode, string>()
  const tokenOrigins = new Map<string, Record<string, string>>()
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
        dimensions.set(asset.hash, checkCanvasImagePixels(asset.bytes))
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
  function textProperties(style: DomSnapshotNode["style"]): Properties {
    const decoration = style.textDecorationLine
    const lineHeight = px(style.lineHeight)
    const spacing = px(style.letterSpacing)
    const fill = solidColor(style.color)
    return {
      ...(style.fontSize && px(style.fontSize) > 0 ? { fontSize: px(style.fontSize) } : {}),
      ...(style.fontFamily ? { fontFamily: style.fontFamily.split(",")[0].replace(/["']/g, "").trim() } : {}),
      ...(Number(style.fontWeight) > 0 ? { fontWeight: Number(style.fontWeight) } : {}),
      ...(style.fontStyle ? { italic: /italic|oblique/.test(style.fontStyle) } : {}),
      ...(style.lineHeight ? { lineHeight: lineHeight > 0 ? { value: lineHeight, unit: "PIXELS" } : null } : {}),
      ...(style.letterSpacing ? { letterSpacing: { value: spacing, unit: "PIXELS" } } : {}),
      ...(style.textTransform ? { textCase: { uppercase: "UPPER", lowercase: "LOWER", capitalize: "TITLE" }[style.textTransform] ?? "ORIGINAL" } : {}),
      ...(decoration ? {
        textDecoration: decoration.includes("underline") ? "UNDERLINE" : decoration.includes("line-through") ? "STRIKETHROUGH" : "NONE",
        textDecorationStyle: style.textDecorationStyle === "dotted" ? "DOTTED" : style.textDecorationStyle === "wavy" ? "WAVY" : "SOLID"
      } : {}),
      ...(fill ? { fills: [solid(fill)] } : {})
    }
  }

  function visit(layer: NormalizedDomNode, parent: string, origin: CanvasBounds): string {
    const node = layer.source
    const box = relative(layer.bounds, origin)
    const style = node.style
    if (layer.kind === "vector" && node.svg && node.svg.length <= DOM_SCENE_LIMITS.svg) {
      const vector = graph.svg(parent, node.svg, box, layer.name)
      if (vector) {
        if (node.transform) graph.transform?.(vector, node.transform)
        graph.update(vector, { opacity: Number.isFinite(Number(style.opacity)) && style.opacity !== "" ? Number(style.opacity) : 1 })
        summary.vectors++
        layerIds.set(layer, vector)
        return vector
      }
    }
    const bg = solidColor(style.backgroundColor)
    const fg = solidColor(style.color)
    const raster = image(
      node.asset ?? node.fallback,
      style.objectFit === "contain" ? "FIT" : "FILL"
    )
    const radii = [
      "borderTopLeftRadius",
      "borderTopRightRadius",
      "borderBottomRightRadius",
      "borderBottomLeftRadius"
    ].map(key => {
      const value = style[key]?.split(/\s+/)[0] ?? ""
      const limit = Math.min(box.width, box.height) / 2
      return Math.max(0, Math.min(limit, value.endsWith("%") ? parseFloat(value) * limit / 50 : px(value)))
    })
    let type: LayerKind = layer.kind === "text" ? "TEXT" : layer.kind === "frame" ? "FRAME"
      : layer.kind === "shape" ? layer.shape : "RECTANGLE"
    const sides = ["Top", "Right", "Bottom", "Left"]
    const weights = sides.map((side) => px(style["border" + side + "Width"]))
    const border = sides.map(side => solidColor(style[`border${side}Color`])).find(tint => tint && tint.a > 0)
    const layerValue = (key: string, index: number) => {
      const values = splitCss(style[key] ?? "", "comma").filter(Boolean)
      return values.length ? values[index % values.length] : ""
    }
    const textClip = style.backgroundClip?.includes("text") === true
    let approximatedGradient = false
    let approximatedImage = false
    const backgrounds: Array<{ fill: unknown; bounds?: CanvasBounds; clip?: CanvasBounds }> = []
    const inset = (value: string) => {
      const [top, right, bottom, left] = value === "border-box" ? [0, 0, 0, 0] : weights.map((weight, index) =>
        weight + (value === "content-box" ? px(style[`padding${sides[index]}`]) : 0))
      return { x: layer.bounds.x + left, y: layer.bounds.y + top, width: Math.max(0, box.width - left - right),
        height: Math.max(0, box.height - top - bottom) }
    }
    const sameBounds = (bounds: CanvasBounds) => bounds.x === layer.bounds.x && bounds.y === layer.bounds.y &&
      bounds.width === layer.bounds.width && bounds.height === layer.bounds.height
    const clipping = layer.clip.x || layer.clip.y
    const contentClip = clipping ? inset("padding-box") : layer.bounds
    const clipBoth = layer.clip.x && layer.clip.y
    const clipInner = clipping && (!clipBoth || !sameBounds(contentClip))
    const layers = splitCss(style.backgroundImage ?? "", "comma").slice(0, 16)
    for (let index = layers.length - 1; index >= 0; index--) {
      const background = layers[index]
      if (background === "none" || !background) continue
      const clip = layerValue("backgroundClip", index)
      if ((type === "TEXT") !== (clip === "text")) continue
      const size = layerValue("backgroundSize", index)
      if (/^url\(/i.test(background)) {
        const asset = node.backgroundAssets?.[index] ?? (layers.length === 1 ? node.backgroundAsset : undefined)
        const fill = image(asset, size === "contain" ? "FIT" : "FILL")
        if (fill && type !== "TEXT") {
          const intrinsic = dimensions.get(fill.imageHash)
          const paint = intrinsic && planDomImage({ area: inset(layerValue("backgroundOrigin", index) || "padding-box"),
            clip: inset(clip || "border-box"), intrinsic, size, position: layerValue("backgroundPosition", index),
            repeat: layerValue("backgroundRepeat", index) || "repeat" })
          if (paint) backgrounds.push({ fill: { ...fill, ...paint.paint },
            bounds: sameBounds(paint.bounds) ? undefined : paint.bounds, clip: paint.clip })
          approximatedImage ||= !paint || Boolean(paint.approximated)
        }
        continue
      }
      const source = node.paintBounds ?? layer.bounds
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
      const x = source.x - layer.bounds.x + insets[3] + cssLength(position[0], areaW - width, 0)
      const y = source.y - layer.bounds.y + insets[0] + cssLength(position[1], areaH - height, 0)
      const gradient = parseCssGradient(background, { width, height }, parseColor)
      if (!gradient) { if (background.includes("gradient(")) approximatedGradient = true; continue }
      const t = gradient.gradientTransform
      const gradientTransform = {
        m00: t.m00 * box.width / width, m01: t.m01 * box.height / height, m02: t.m02 - t.m00 * x / width - t.m01 * y / height,
        m10: t.m10 * box.width / width, m11: t.m11 * box.height / height, m12: t.m12 - t.m10 * x / width - t.m11 * y / height
      }
      backgrounds.push({ fill: { ...gradient, color: gradient.gradientStops[0].color, gradientTransform, visible: true, opacity: 1 } })
      if ((clip && !["border-box", "text"].includes(clip)) || width < areaW || height < areaH) approximatedGradient = true
    }
    const borderGradient = parseCssGradient(style.borderImageSource ?? "", box, parseColor)
    const borderPaint = borderGradient ? { ...borderGradient, color: borderGradient.gradientStops[0].color, visible: true, opacity: 1 }
      : border ? solid(border) : undefined
    if (!layers.length && node.backgroundAsset && !textClip && type !== "TEXT") {
      const original = image(node.backgroundAsset, style.backgroundSize === "contain" ? "FIT" : "FILL")
      if (original) backgrounds.push({ fill: original })
    }
    if (raster) {
      const intrinsic = node.intrinsicSize ?? dimensions.get(raster.imageHash)
      const position = style.objectPosition ?? ""
      const area = inset("content-box")
      const paint = intrinsic && !node.rasterized && (layer.kind === "image" || node.tag === "img")
        ? planDomImage({ area, clip: area, intrinsic, size: style.objectFit || "fill", position, object: true }) : undefined
      backgrounds.push({ fill: paint ? { ...raster, ...paint.paint } : raster, bounds: paint && !sameBounds(paint.bounds) ? paint.bounds : undefined })
      approximatedImage ||= Boolean(paint?.approximated)
    }
    const layeredImages = type !== "TEXT" && backgrounds.some(paint => paint.bounds || paint.clip)
    if (layeredImages) type = "FRAME"
    const fills = type === "TEXT" ? backgrounds.length ? backgrounds.map(paint => paint.fill) : [solid(fg ?? { r: 0, g: 0, b: 0, a: 1 })]
      : [bg && bg.a > 0 && solid(bg), ...(layeredImages ? [] : backgrounds.map(paint => paint.fill))].filter(Boolean)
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
      name: layer.name.slice(0, 160),
      fills,
      effects,
      opacity: style.opacity && Number.isFinite(+style.opacity) ? +style.opacity : 1,
      clipsContent: type === "FRAME" && clipBoth && !clipInner,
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
      ...(layer.kind === "text"
        ? {
            fontSize: 14,
            fontFamily: "Inter",
            fontWeight: 400,
            ...textProperties(style),
            fills,
            text: layer.text,
            textAutoResize: "NONE",
            styleRuns: layer.styleRuns.map(run => ({ ...run, style: textProperties(run.style) })),
            textAlignHorizontal:
              { center: "CENTER", right: "RIGHT", justify: "JUSTIFIED", end: "RIGHT" }[
                style.textAlign
              ] ?? "LEFT",
            textDirection: style.direction === "rtl" ? "RTL" : "LTR"
          }
        : {})
    })
    layerIds.set(layer, id)
    const hints = node.semanticHints
    if (boards && hints) {
      const target = (hints.linkKey && routes.get(hints.linkKey)) ||
        (hints.triggerKey && links.get(boards[current].scope + "/" + hints.triggerKey))
      if (target && target !== artboardIds[current]) {
        graph.update(id, { pluginData: [{ pluginId: prototypePlugin, key: "target", value: target }] })
      }
    }
    if (enrich && graph.readTokenFields) {
      const refs = node.tokenRefs ?? {}
      const origins = { ...refs }
      const fill = layer.kind === "text" && !backgrounds.length ? refs.color : refs.backgroundColor
      if (fill !== undefined && (layer.kind === "text" || bg && bg.a > 0)) origins["fills/0/color"] = fill
      const borderOrigins = sides.filter(side => px(style[`border${side}Width`]) > 0)
        .map(side => refs[`border${side}Color`])
      if (borderPaint && !borderGradient && borderOrigins.some(origin => origin !== undefined))
        origins["strokes/0/color"] = borderOrigins.every(origin => origin === borderOrigins[0]) ? borderOrigins[0] ?? "" : ""
      if (refs.borderTopLeftRadius !== undefined) origins.cornerRadius = refs.borderTopLeftRadius
      const vertical = style.flexDirection === "column"
      const item = vertical ? refs.rowGap : refs.columnGap
      const cross = vertical ? refs.columnGap : refs.rowGap
      if (item !== undefined) origins.itemSpacing = item
      if (cross !== undefined) origins.counterAxisSpacing = cross
      if (refs.rowGap !== undefined) origins.gridRowGap = refs.rowGap
      if (refs.columnGap !== undefined) origins.gridColumnGap = refs.columnGap
      tokenOrigins.set(id, origins)
    }
    if (node.transform) graph.transform?.(id, node.transform)
    if (layer.kind === "text") summary.editableTexts++
    if (layer.kind === "frame") summary.frames++
    if (layer.kind === "shape" && !fills.some(fill => (fill as { type?: string })?.type === "IMAGE")) summary.shapes++
    if (backgrounds.some(({ fill }) => (fill as { type?: string })?.type === "IMAGE")) summary.images++
    if (raster && (node.rasterized || node.fallback || layer.kind === "vector")) summary.rasterizedNodes++
    if (node.assetMissing || layer.kind === "placeholder" || ((layer.kind === "image" || layer.kind === "vector") && !raster))
      summary.placeholders++
    if (node.kind === "svg")
      diagnostic(
        diagnostics,
        "svg_fallback",
        raster ? "SVG 已保存为图片" : "SVG 无法转换，已保留占位",
        id
      )
    if ((node.asset || node.assetMissing) && !raster && layer.kind !== "vector")
      diagnostic(diagnostics, "missing_image", "素材无法导入，已保留图层位置", id)
    if (
      (!node.transform && [style.transform, style.rotate, style.scale, style.translate, style.perspective].some(value => value && value !== "none")) ||
      approximatedGradient || approximatedImage || Boolean(borderGradient) ||
      [style.filter, style.backdropFilter, style.clipPath, style.maskImage].some(value => value && value !== "none") ||
      (style.borderTopStyle && !["none", "solid"].includes(style.borderTopStyle))
    )
      diagnostic(diagnostics, "approximated_style", "部分 CSS 样式使用了近似画布效果", id)
    if (layeredImages) {
      const rounded = radii.some(Boolean)
      const paintParent = rounded ? graph.create("FRAME", id, { x: 0, y: 0, width: box.width, height: box.height,
        name: "图像裁剪", clipsContent: true, independentCorners: true, cornerRadius: radii[0], topLeftRadius: radii[0],
        topRightRadius: radii[1], bottomRightRadius: radii[2], bottomLeftRadius: radii[3], layoutPositioning: "ABSOLUTE" }) : id
      for (const paint of backgrounds) {
        const parent = paint.clip ? graph.create("FRAME", paintParent, { ...relative(paint.clip, layer.bounds),
          name: "平铺范围", clipsContent: true, layoutPositioning: "ABSOLUTE" }) : paintParent
        graph.create("RECTANGLE", parent, { ...relative(paint.bounds ?? layer.bounds, paint.clip ?? layer.bounds),
          name: "图像填充", fills: [paint.fill], layoutPositioning: "ABSOLUTE" })
      }
    }
    if (layer.kind === "frame") {
      let childParent = id
      let childOrigin = layer.bounds
      if (clipInner && layer.children.length) {
        const visualExtent = activeBounds.width + activeBounds.height
        childOrigin = { x: layer.clip.x ? contentClip.x : Math.max(-50_000, Math.min(layer.bounds.x, activeBounds.x) - visualExtent),
          y: layer.clip.y ? contentClip.y : Math.max(-50_000, Math.min(layer.bounds.y, activeBounds.y) - visualExtent),
          width: layer.clip.x ? contentClip.width : Math.min(100_000, visualExtent * 3),
          height: layer.clip.y ? contentClip.height : Math.min(100_000, visualExtent * 3) }
        const innerRadii = radii.map((radius, index) => clipBoth ? Math.max(0, radius - Math.max(weights[index], weights[(index + 3) % 4])) : 0)
        childParent = graph.create("FRAME", id, { ...relative(childOrigin, layer.bounds), clipsContent: true,
          name: "内容裁剪", independentCorners: true, cornerRadius: innerRadii[0], topLeftRadius: innerRadii[0],
          topRightRadius: innerRadii[1], bottomRightRadius: innerRadii[2], bottomLeftRadius: innerRadii[3] })
      }
      const children = layer.children.map(child => visit(child, childParent, childOrigin))
      if (layer.layoutCandidate && children.length) {
        const flow = (child: NormalizedDomNode) => !/^(absolute|fixed)$/.test(child.source.style.position ?? "")
        const layoutOrder = layer.layoutChildren?.filter(flow)
        // Flex consumes childIds in order. Grid keeps its layout order through explicit cell positions.
        const orderMismatch = layer.layoutCandidate === "flex" && layoutOrder &&
          layer.children.filter(flow).some((child, i) => child !== layoutOrder[i])
        const plan = clipInner || layeredImages || orderMismatch ? undefined : planDomLayout(node, layer.children.map(child => ({
          ...child.source, bounds: child.bounds
        })))
        if (!tryDomLayout(graph, childParent, children, plan)) {
          diagnostic(diagnostics, "layout_fallback", "自动布局无法匹配网页几何，已保留绝对位置", id)
          summary.layoutFallbacks++
        }
      }
    }
    return id
  }
  for (const [i, input] of inputs.entries()) {
    current = i
    activeBounds = input.bounds
    for (const node of normalized[i].children) visit(node, artboardIds[i], activeBounds)
  }
  if (enrich && graph.readTokenFields && graph.installTokens) {
    const readings = [...tokenOrigins].flatMap(([id, origins]) => graph.readTokenFields!(id, origins))
    Object.assign(summary, graph.installTokens(planDomDesignTokens(inputs.flatMap(input => input.customProperties ?? []), readings, parseColor)))
  }
  if (enrich && graph.componentize) for (const group of planDomComponents(normalized.flatMap(item => item.children))) {
    const ids = group.occurrences.flatMap(node => layerIds.get(node) ?? [])
    const installed = graph.componentize(group.name, ids)
    if (installed > 0) {
      summary.components++
      summary.instances += installed
      summary.frames -= installed
    }
  }
  let bundle: CanvasSceneBundle
  try {
    bundle = graph.serialize()
    checkSceneBudget(bundle.scene, bundle.images)
  } catch (error) {
    if (!(summary.components || summary.variables)) throw error
    const fallback = compileScene(snapshot, assets, engine, false, boards)
    diagnostic(fallback.diagnostics, "dom_enrichment_budget", "组件或变量超出文档预算，已保留可编辑图层和样式", fallback.artboardId)
    return fallback
  }
  engine.validate(bundle)
  return { ...bundle, artboardId, ...(boards ? { artboardIds } : {}), diagnostics, summary }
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
function inlineImages(scene: SerializedCanvasScene): CanvasBinaryImages {
  const output = Object.create(null) as CanvasBinaryImages
  const field = scene.graph.images as EncodedMap<EncodedBytes> | undefined
  if (field?.$canvasType !== "map" || !Array.isArray(field.entries)) return output
  for (const [key, value] of field.entries) {
    if (!value || value.$canvasType !== "bytes" || !Array.isArray(value.entries))
      throw new Error("画布图片编码无效")
    output[key] = Uint8Array.from(value.entries)
  }
  return output
}

function structuralScene(scene: SerializedCanvasScene): SerializedCanvasScene {
  return { ...scene, graph: { ...scene.graph, images: encodedMap([]) } }
}

function checkSceneBudget(scene: SerializedCanvasScene, images: CanvasBinaryImages) {
  if (entries(scene.graph.nodes).length > DOM_SCENE_LIMITS.sceneNodes)
    throw new Error("画布节点数量超出限制")
  const totalAssets = Object.values(images).reduce((sum, value) => sum + value.byteLength, 0)
  if (
    totalAssets > DOM_SCENE_LIMITS.assets ||
    new TextEncoder().encode(JSON.stringify(structuralScene(scene))).byteLength > DOM_SCENE_LIMITS.document
  )
    throw new Error("画布文档或资源超出限制")
}

export function mergeDomArtboard(
  target: SerializedCanvasScene,
  compiled: CompiledDomScene,
  commandId: string,
  engine: DomSceneEngine,
  targetImages: CanvasBinaryImages = {}
): CompiledDomScene {
  const merged = mergeCanvasRoots(target, compiled, commandId, engine, compiled.artboardId, compiled.scene.pageId, compiled.artboardIds, targetImages)
  return compiled.summary ? { ...merged, summary: compiled.summary } : merged
}

export function mergeCanvasRoots(
  target: SerializedCanvasScene,
  imported: Pick<CompiledDomScene, "scene" | "images" | "diagnostics">,
  commandId: string,
  engine: DomSceneEngine,
  domArtboardId?: string,
  sourcePageId = imported.scene.pageId,
  domRoots?: string[],
  targetImages: CanvasBinaryImages = {}
): CompiledDomScene {
  const targetInlineImages = inlineImages(target)
  assertNoMixedCanvasImageTransports(Object.keys(targetInlineImages).length > 0, targetImages)
  const baseBundle = target.graph.rootId
    ? {
        scene: structuralScene(mapCanvasSceneLayers(target, "restore")),
        images: cloneCanvasBinaryImages(
          Object.keys(targetImages).length ? targetImages : targetInlineImages
        )
      }
    : engine.create("Page 1").serialize()
  const base = baseBundle.scene
  engine.validate(baseBundle)
  const nodes = new Map(entries<Layer>(base.graph.nodes))
  const page = nodes.get(base.pageId)
  const importedScene = structuralScene(mapCanvasSceneLayers(imported.scene, "restore"))
  const importedInlineImages = inlineImages(imported.scene)
  assertNoMixedCanvasImageTransports(Object.keys(importedInlineImages).length > 0, imported.images)
  const importedImages = cloneCanvasBinaryImages(
    Object.keys(imported.images ?? {}).length ? imported.images : importedInlineImages
  )
  const incoming = new Map(entries<Layer>(importedScene.graph.nodes))
  const sourcePage = incoming.get(sourcePageId)
  const artboard = domArtboardId ? incoming.get(domArtboardId) : undefined
  const rootIds = domArtboardId ? domRoots ?? [domArtboardId] : sourcePage?.childIds
  if (page?.type !== "CANVAS" || sourcePage?.type !== "CANVAS" || !rootIds?.length ||
      (domArtboardId && (rootIds[0] !== domArtboardId || rootIds.some(id =>
        incoming.get(id)?.type !== "FRAME" || incoming.get(id)?.parentId !== sourcePage.id))))
    throw new Error("画布页面或导入画板无效")

  // Keep relative offsets across the whole set when inserting into an existing canvas.
  const occupied = artboard
    ? rootIds.map(id => incoming.get(id)!)
    : engine.occupied({ scene: { ...importedScene, pageId: sourcePageId }, images: importedImages })
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const box of occupied) {
    left = Math.min(left, box.x)
    top = Math.min(top, box.y)
    right = Math.max(right, box.x + box.width)
    bottom = Math.max(bottom, box.y + box.height)
  }
  if (![left, top, right, bottom].every(Number.isFinite)) throw new Error("导入画板范围无效")
  const at = locateCanvasSpace(engine.occupied(baseBundle), right - left, bottom - top)
  if (!at) throw new Error("当前页面没有可放置画板的位置")
  const keepRoots = new Set(rootIds)
  const images = new Map(Object.entries(baseBundle.images))
  const hashes = new Map<string, string>()
  for (const [key, data] of Object.entries(importedImages)) {
    let id = key
    for (let suffix = 1; ; suffix++) {
      const stored = images.get(id)
      if (!stored) {
        images.set(id, data)
        break
      }
      if (stored.byteLength === data.byteLength && stored.every((byte, index) => byte === data[index]))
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

  const masterRoots = new Set<string>()
  if (domArtboardId) {
    const swapProperties = new Set([...incoming.values()].flatMap(layer =>
      (layer.componentPropertyDefinitions ?? []).filter(property => property.type === "INSTANCE_SWAP").map(property => property.id)))
    function collectMaster(reference: unknown) {
      if (typeof reference !== "string" || ids.has(reference) || incoming.get(reference)?.type !== "COMPONENT") return
      masterRoots.add(reference)
      const pending = [reference]
      while (pending.length) {
        const source = pending.pop()!
        if (ids.has(source)) continue
        const layer = incoming.get(source)
        if (!layer) throw new Error("导入主组件层级无效")
        ids.set(source, reserve(prefix + commandId + "_" + ids.size))
        pending.push(...layer.childIds.slice().reverse())
      }
    }
    const swapPrefix = "componentPropertyAssignments/"
    function collectOverrideMasters(map: EncodedMap<unknown>) {
      for (const [field, value] of entries(map)) {
        if (field === "componentId" || field === "sourceComponentId" ||
          (field.startsWith(swapPrefix) && swapProperties.has(field.slice(swapPrefix.length)))) collectMaster(value)
      }
    }
    // Iterating a Map includes the newly collected definitions, so nested instances bring their own dependencies.
    for (const source of ids.keys()) {
      const layer = incoming.get(source)!
      if (layer.type === "INSTANCE") collectMaster(layer.componentId)
      for (const [id, value] of Object.entries(layer.componentPropertyAssignments ?? {})) if (swapProperties.has(id)) collectMaster(value)
      for (const property of layer.componentPropertyDefinitions ?? []) if (property.type === "INSTANCE_SWAP") {
        collectMaster(property.defaultValue)
        for (const value of property.preferredValues ?? []) collectMaster(value)
      }
      if (!layer.instanceOverrides) continue
      collectOverrideMasters(layer.instanceOverrides.self)
      for (const [, fields] of entries<EncodedMap<unknown>>(layer.instanceOverrides.descendants)) collectOverrideMasters(fields)
    }
    for (const source of masterRoots) {
      const parent = incoming.get(source)?.parentId
      if (parent && ids.has(parent)) masterRoots.delete(source)
    }
  }
  const variables = transferDomVariables(
    entries(imported.scene.graph.variableCollections),
    entries(imported.scene.graph.variables),
    suffix => reserve(`${prefix}${commandId}_${suffix}`)
  )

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
  const masterPlacement = new Map<string, { x: number; y: number }>()
  if (styleDependencies.size || masterRoots.size) {
    const root = nodes.get(base.graph.rootId as string)
    if (!root) throw new Error("画布根节点无效")
    internalPage = root.childIds.map((id) => nodes.get(id))
      .find((child) => child?.type === "CANVAS" && child.internalOnly)
    if (!internalPage) {
      const id = reserve(prefix + commandId + (domArtboardId ? "_internal" : "_styles"))
      internalPage = {
        ...page, id, parentId: root.id, internalOnly: true, childIds: [],
        x: 0, y: 0, width: 0, height: 0, name: "Internal Only Canvas"
      }
      nodes.set(root.id, { ...root, childIds: [...root.childIds, id] })
    }
    let bottom = internalPage.childIds.reduce((position, id) => {
      const layer = nodes.get(id)
      return layer?.type === "COMPONENT" ? Math.max(position, layer.y + layer.height + 32) : position
    }, 0)
    for (const source of masterRoots) {
      masterPlacement.set(source, { x: 0, y: bottom })
      bottom += incoming.get(source)!.height + 32
    }
    internalPage = { ...internalPage, childIds: [
      ...internalPage.childIds, ...[...styleDependencies, ...masterRoots].map(id => ids.get(id)!)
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
    if (key === "boundVariables") return variables.bindings(value)
    if (key === "variableModes") return variables.modeBindings(value)
    if (typeof value !== "string") return value
    if (key === "imageHash") return hashes.get(value) ?? value
    if (key === "sourceNodeId") return ids.get(value)
    if (Object.hasOwn(styleTypes, key)) return styleId(key, value) ?? null
    return value
  }
  function remapOverrides(owner: Layer) {
    const fields = (map: EncodedMap<unknown>) => encodedMap(entries(map).flatMap(([field, value]) => {
      if (field === "componentPropertyAssignments") return []
      if (field === "boundVariables" || field === "variableModes") {
        return [[field, field === "boundVariables" ? variables.bindings(value) : variables.modeBindings(value)] as [string, unknown]]
      }
      if (field.startsWith("boundVariables/")) {
        const mapped = typeof value === "string" ? variables.variableIds.get(value) : value
        // A missing imported value is an explicit unbind so the occurrence keeps its materialized style.
        return [[field, typeof mapped === "string" ? mapped : null] as [string, unknown]]
      }
      const modePrefix = "variableModes/"
      if (field.startsWith(modePrefix)) {
        const collection = field.slice(modePrefix.length)
        const id = variables.collectionIds.get(collection)
        const mode = typeof value === "string" ? variables.modes.get(collection)?.get(value) : value
        return id ? [[modePrefix + id, typeof mode === "string" ? mode : null] as [string, unknown]] : []
      }
      const assignment = "componentPropertyAssignments/"
      if (field.startsWith(assignment)) {
        const id = field.slice(assignment.length)
        const mapped = propertyIds.get(id)?.id
        const next = typeof value === "string" ? componentPropertyValue(id, value) : value
        return mapped && next !== undefined ? [[assignment + mapped, next] as [string, unknown]] : []
      }
      if (typeof value === "string" && (field === "componentId" || field === "sourceComponentId" || field === "sourceNodeId")) {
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
  function inheritedModes(original: Layer) {
    const modes = { ...original.variableModes }
    let parent = original.parentId
    for (let depth = 0; parent && depth <= 128; depth++) {
      const layer = incoming.get(parent)
      if (!layer) break
      for (const [id, mode] of Object.entries(layer.variableModes ?? {})) if (!Object.hasOwn(modes, id)) modes[id] = mode
      parent = layer.parentId
    }
    return variables.modeBindings(modes)
  }
  for (const [source, id] of ids) {
    const original = incoming.get(source)!
    const { source: metadata, ...content } = original
    delete content.instanceOverrides
    const node = JSON.parse(JSON.stringify(content, rewrite)) as Layer
    if (domArtboardId && node.pluginData) node.pluginData = node.pluginData.flatMap(entry => {
      if (entry.pluginId !== prototypePlugin || entry.key !== "target") return [entry]
      const value = ids.get(entry.value)
      return value ? [{ ...entry, value }] : []
    })
    const isRoot = keepRoots.has(source)
    const isMaster = masterRoots.has(source)
    const componentId = original.componentId ? ids.get(original.componentId) ?? null : null
    const detached = original.type === "INSTANCE" &&
      (!componentId || incoming.get(original.componentId!)?.type !== "COMPONENT")
    if (detached)
      diagnostic(diagnostics, domArtboardId ? "dom-instance-dependency" : "pixso-instance-dependency", "主组件未随导入内容插入，已保留可编辑图层", id)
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
      parentId: styleDependencies.has(source) || isMaster ? internalPage!.id : isRoot ? page.id : ids.get(node.parentId!)!,
      childIds: node.childIds.map((child) => ids.get(child)!),
      componentId: detached ? null : componentId,
      ...(variables.collections.size && (isRoot || isMaster) ? { variableModes: inheritedModes(original) } : {}),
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
        pluginData: [...(node.pluginData ?? []), ...(domArtboardId ? [] : pixsoFallbackData("INSTANCE", "missing-merge-component"))]
      } : {}),
      ...(isRoot ? { x: node.x + at.x - left, y: node.y + at.y - top } : masterPlacement.get(source))
    })
  }
  const inserted = rootIds.map(id => ids.get(id)!)
  nodes.set(page.id, { ...page, childIds: [...page.childIds, ...inserted] })
  const scene: SerializedCanvasScene = {
    version: 1,
    revision: target.revision + 1,
    pageId: base.pageId,
    graph: { ...base.graph, nodes: encodedMap([...nodes]), images: encodedMap([]),
      ...(variables.collections.size ? {
        variables: encodedMap([...entries(base.graph.variables), ...variables.variables]),
        variableCollections: encodedMap([...entries(base.graph.variableCollections), ...variables.collections])
      } : {}) }
  }
  const packed = mapCanvasSceneLayers(scene, "share")
  const outputImages = Object.fromEntries(images)
  checkSceneBudget(packed, outputImages)
  engine.validate({ scene: packed, images: outputImages })
  return {
    scene: packed,
    images: outputImages,
    artboardId: inserted[0],
    insertedRootIds: inserted,
    diagnostics
  }
}
