import { setPageBackgrounds } from "@open-pencil/core/figma-api"
import { anchorPageGradient } from "./engine-extensions/page-gradient"
import {
  SceneGraph,
  type Effect,
  type Fill,
  type SceneNode,
  type Stroke,
  type VectorVertex
} from "@open-pencil/scene-graph"
import { getNodeLocalMatrix, getNodeWorldBounds, localTransformFromWorld } from "@open-pencil/scene-graph/coordinate"
import { copyFill, copyFills } from "@open-pencil/scene-graph/copy"
import { strokeWeightOf } from "@open-pencil/scene-graph/geometry"
import Matrix, { type Mat3 } from "@open-pencil/scene-graph/matrix"
import { clipsChildren, defaultStrokeAlign } from "@open-pencil/scene-graph/node-defaults"
import { parseSVGPathData } from "@open-pencil/scene-graph/parse-path"
import { internalCanvas, sharedStylePatch, sharedStyleRefKey, sharedStyleTypeForKind } from "@open-pencil/scene-graph/shared-styles"
import { mergeVectorNetworks, transformVectorNetwork, validateVectorNetwork } from "@open-pencil/scene-graph/vector-network"
import { CANVAS_MAX_GRADIENT_STOPS, isCanvasGradientType, isCanvasGradientTransform } from "../../../src/shared/design-canvas-paint"
import { CANVAS_MAX_GRID_TRACKS, isCanvasGridTrack, type CanvasDiagnostic } from "../../../src/shared/design-canvas"
import { checkCanvasImagePixels } from "../../../src/shared/design-canvas-image"
import { normalizePixsoImageHash, pixsoFallbackData, PIXSO_LIMITS } from "../../../src/shared/design-canvas-pixso-ipc"
import { restorePixsoInstances, type PixsoLayer } from "./pixso-instance"
import { pixsoTableEdgeKey, pixsoTableEdgeTolerance, tableCellPaint } from "./engine-extensions/pixso-rendering.mjs"

type JsonRecord = Record<string, unknown>
type Report = (code: string, message: string) => void
type ResolveImage = (hash: unknown) => string | undefined
const geometryLimit = 1_000_000
const pixsoNodeTypes: Readonly<Record<string, SceneNode["type"]>> = {
  FRAME: "FRAME",
  ARTBOARD: "FRAME",
  GROUP: "GROUP",
  RECTANGLE: "RECTANGLE",
  ROUNDED_RECTANGLE: "ROUNDED_RECTANGLE",
  ELLIPSE: "ELLIPSE",
  TEXT: "TEXT",
  VECTOR: "VECTOR",
  LINE: "LINE",
  POLYGON: "POLYGON",
  STAR: "STAR",
  COMPONENT: "COMPONENT",
  COMPONENT_SET: "COMPONENT_SET",
  INSTANCE: "INSTANCE",
  SECTION: "SECTION",
  BOOLEAN_OPERATION: "BOOLEAN_OPERATION",
  CONNECTOR: "CONNECTOR",
  SHAPE_WITH_TEXT: "SHAPE_WITH_TEXT",
  STICKY: "STICKY"
}
const blendModes = [
  "NORMAL",
  "PASS_THROUGH",
  "DARKEN",
  "MULTIPLY",
  "LINEAR_BURN",
  "COLOR_BURN",
  "LIGHTEN",
  "SCREEN",
  "LINEAR_DODGE",
  "COLOR_DODGE",
  "OVERLAY",
  "SOFT_LIGHT",
  "HARD_LIGHT",
  "DIFFERENCE",
  "EXCLUSION",
  "HUE",
  "SATURATION",
  "COLOR",
  "LUMINOSITY"
] as const
const caps = [
  "NONE",
  "ROUND",
  "SQUARE",
  "ARROW_LINES",
  "ARROW_EQUILATERAL",
  "TRIANGLE_FILLED",
  "DIAMOND_FILLED",
  "CIRCLE_FILLED"
] as const
const joins = ["MITER", "BEVEL", "ROUND"] as const
const textCases = ["ORIGINAL", "UPPER", "LOWER", "TITLE"] as const
const textDecorations = ["NONE", "UNDERLINE", "STRIKETHROUGH"] as const
const windingRules = ["NONZERO", "EVENODD"] as const
const booleanOperations = ["UNION", "SUBTRACT", "INTERSECT", "EXCLUDE"] as const
const mirroringModes = ["NONE", "ANGLE", "ANGLE_AND_LENGTH"] as const

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {}
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function choice<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((option) => option === value)
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= geometryLimit
}

function number(value: unknown, fallback = 0): number {
  return finite(value) ? value : fallback
}

function positive(value: unknown, fallback = 0): number {
  return Math.max(0, number(value, fallback))
}

function fraction(value: unknown, fallback = 1): number {
  return Math.min(1, positive(value, fallback))
}

function color(value: unknown): Fill["color"] {
  const rgba = record(value)
  return {
    r: fraction(rgba.r, 0),
    g: fraction(rgba.g, 0),
    b: fraction(rgba.b, 0),
    a: fraction(rgba.a)
  }
}

function point(value: unknown) {
  const source = record(value)
  return { x: number(source.x), y: number(source.y) }
}

function affine(value: unknown): [number, number, number, number, number, number] | undefined {
  const rows = list(value)
  const [top, bottom] = rows.map(list)
  if (rows.length !== 2 || top?.length !== 3 || bottom?.length !== 3) return
  const [a, b, x] = top
  const [c, d, y] = bottom
  if (finite(a) && finite(b) && finite(x) && finite(c) && finite(d) && finite(y))
    return [a, b, x, c, d, y]
}

function matrix(value: unknown): Mat3 | undefined {
  const terms = affine(value)
  return terms ? [...terms, 0, 0, 1] : undefined
}

const imageFilterKeys = [
  "exposure",
  "contrast",
  "saturation",
  "temperature",
  "tint",
  "highlights",
  "shadows",
  "hue"
] as const

function imageFilters(value: unknown): Fill["filters"] {
  const source = record(value)
  const output: NonNullable<Fill["filters"]> & { hue?: number } = {}
  let hasNonZero = false
  for (const key of imageFilterKeys) {
    const entry = source[key]
    if (typeof entry !== "number" || !Number.isFinite(entry)) continue
    const clamped = Math.max(-1, Math.min(1, entry))
    if (clamped !== 0) {
      output[key] = clamped
      hasNonZero = true
    }
  }
  return hasNonZero ? output : undefined
}

function paints(value: unknown, report: Report, resolveImage?: ResolveImage): Fill[] {
  return list(value).flatMap<Fill>((raw) => {
    const paint = record(raw)
    const base = {
      opacity: fraction(paint.opacity),
      visible: paint.visible !== false,
      blendMode: choice(paint.blendMode, blendModes)
    }
    if (paint.type === "IMAGE") {
      const imageHash = resolveImage?.(paint.imageHash)
      if (imageHash) {
        const imageScaleMode = choice(paint.scaleMode, ["FILL", "FIT", "CROP", "TILE"]) ?? "FILL"
        const cropTerms = imageScaleMode === "CROP" ? affine(paint.imageTransform) : undefined
        const imageTransform = cropTerms
          ? {
              m00: cropTerms[0],
              m01: cropTerms[1],
              m02: cropTerms[2],
              m10: cropTerms[3],
              m11: cropTerms[4],
              m12: cropTerms[5]
            }
          : undefined
        const imageRotation =
          finite(paint.rotation) && paint.rotation !== 0 ? paint.rotation : undefined
        const scale =
          imageScaleMode === "TILE" && finite(paint.scalingFactor) && paint.scalingFactor > 0
            ? paint.scalingFactor
            : undefined
        const filters = imageFilters(paint.filters)
        return [
          {
            ...base,
            type: "IMAGE",
            color: { r: 1, g: 1, b: 1, a: 1 },
            imageHash,
            imageScaleMode,
            ...(imageTransform ? { imageTransform } : {}),
            ...(imageRotation !== undefined ? { imageRotation } : {}),
            ...(scale !== undefined ? { scale } : {}),
            ...(filters ? { filters } : {})
          } satisfies Fill
        ]
      }
      report("pixso-image-placeholder", "外部图片资源未嵌入，已使用占位填充")
      return [{ ...base, type: "SOLID", color: { r: 0.78, g: 0.81, b: 0.85, a: 1 } } satisfies Fill]
    }
    if (paint.type === "SOLID")
      return [{ ...base, type: "SOLID", color: color(paint.color) } satisfies Fill]
    if (isCanvasGradientType(paint.type)) {
      const terms = affine(paint.gradientTransform)
      const transform = terms ? {
        m00: terms[0], m01: terms[1], m02: terms[2], m10: terms[3], m11: terms[4], m12: terms[5]
      } : undefined
      const rawStops = list(paint.gradientStops)
      if (isCanvasGradientTransform(transform) && rawStops.length >= 2 &&
          rawStops.length <= CANVAS_MAX_GRADIENT_STOPS) {
        const stops = rawStops.map(rawStop => {
          const stop = record(rawStop)
          return { position: fraction(stop.position, 0), color: color(stop.color) }
        }).sort((left, right) => left.position - right.position)
        return [{ ...base, type: paint.type, color: stops[0].color,
          gradientTransform: transform, gradientStops: stops }]
      }
      report("pixso-gradient", "渐变变换或色标无效，已跳过该绘制")
      return []
    }
    report("pixso-paint", "已跳过无法转换的绘制样式")
    return []
  })
}

function strokes(
  source: JsonRecord,
  type: SceneNode["type"],
  report: Report,
  resolveImage?: ResolveImage
): Partial<SceneNode> {
  const strokeWeight = positive(source.strokeWeight, 1)
  const strokeAlign =
    choice(source.strokeAlign, ["INSIDE", "CENTER", "OUTSIDE"]) ??
    defaultStrokeAlign(type)
  const strokeCap = choice(source.strokeCap, caps) ?? "NONE"
  const strokeJoin = choice(source.strokeJoin, joins) ?? "MITER"
  const dashPattern = list(source.dashPattern ?? source.dashPatterns)
    .filter(finite)
    .map((value) => Math.max(0, value))
  const individual = record(source.individualStrokeWeights)
  const sideWeights = ["Top", "Right", "Bottom", "Left"].map((side) => {
    const flat = source["stroke" + side + "Weight"]
    const nested = individual[side.toLowerCase()]
    if (finite(flat) && flat >= 0) return flat
    return finite(nested) && nested >= 0 ? nested : undefined
  })
  const output: Stroke[] = list(source.strokes).flatMap((raw) => {
    const stroke = record(raw)
    return paints([stroke], report, resolveImage).map((paint) => ({
      ...paint,
      weight: positive(stroke.weight, strokeWeight),
      align: choice(stroke.align, ["INSIDE", "CENTER", "OUTSIDE"]) ?? strokeAlign,
      cap: choice(stroke.cap, caps) ?? strokeCap,
      join: choice(stroke.join, joins) ?? strokeJoin,
      dashPattern
    }))
  })
  // Pixso can export four flat zero placeholders alongside a uniform border.
  const uniformBorder =
    source.isMask !== true &&
    source.independentStrokeWeights !== true &&
    source.individualStrokeWeights == null &&
    positive(source.strokeWeight) > 0 &&
    sideWeights.every((weight) => weight === 0) &&
    output.some((stroke) => stroke.visible && stroke.opacity > 0 && stroke.weight > 0)
  const [top, right, bottom, left] = uniformBorder ? [] : sideWeights
  const independentStrokeWeights =
    source.independentStrokeWeights === true || [top, right, bottom, left].some((value) => value !== undefined)
  const defaultSideWeight = independentStrokeWeights ? 0 : strokeWeight
  return {
    strokes: output,
    strokeWeight,
    strokeAlign,
    strokeCap,
    strokeJoin,
    dashPattern,
    strokeMiterLimit: positive(source.strokeMiterLimit, 4),
    independentStrokeWeights,
    borderTopWeight: top ?? defaultSideWeight,
    borderRightWeight: right ?? defaultSideWeight,
    borderBottomWeight: bottom ?? defaultSideWeight,
    borderLeftWeight: left ?? defaultSideWeight
  }
}

function effects(value: unknown, report: Report): Effect[] {
  return list(value).flatMap((raw) => {
    const effect = record(raw)
    const type = choice(effect.type, [
      "DROP_SHADOW",
      "INNER_SHADOW",
      "LAYER_BLUR",
      "BACKGROUND_BLUR",
      "FOREGROUND_BLUR"
    ])
    if (!type) {
      report("pixso-effect", "已跳过无法转换的图层效果")
      return []
    }
    return [
      {
        type,
        visible: effect.visible !== false,
        color: color(effect.color),
        offset: point(effect.offset),
        radius: positive(effect.radius),
        spread: number(effect.spread),
        blendMode: choice(effect.blendMode, blendModes),
        showShadowBehindNode:
          typeof effect.showShadowBehindNode === "boolean" ? effect.showShadowBehindNode : undefined
      }
    ]
  })
}

function gridTracks(value: unknown): SceneNode["gridTemplateRows"] {
  const raw = list(value)
  if (!raw.length || raw.length > CANVAS_MAX_GRID_TRACKS) return []
  const tracks = raw.map((entry) => {
    const values = record(entry)
    const kind = values.sizing ?? values.type
    const sizing = kind === "FLEX" ? "FR" : kind
    return { sizing, value: values.value ?? (sizing === "AUTO" ? 0 : undefined) }
  })
  return tracks.every(isCanvasGridTrack) ? tracks : []
}

function layoutGuides(value: unknown): SceneNode["layoutGrids"] {
  return list(value).slice(0, 64).flatMap((entry) => {
    const grid = record(entry)
    const pattern = choice(grid.pattern, ["GRID", "COLUMNS", "ROWS", "STRIPES"])
    if (!pattern) return []
    const count = grid.count ?? grid.numSections
    return [{
      pattern,
      visible: grid.visible !== false,
      axis: choice(grid.axis, ["X", "Y"]),
      alignment: choice(grid.alignment ?? grid.type, ["MIN", "CENTER", "MAX", "STRETCH"]),
      color: grid.color ? color(grid.color) : undefined,
      count: count === "AUTO" || grid.count === null ? null
        : finite(count) && count >= 0 ? Math.min(1024, Math.floor(count)) : undefined,
      offset: number(grid.offset),
      sectionSize: positive(grid.sectionSize),
      gutterSize: positive(grid.gutterSize)
    }]
  })
}

function gridPosition(source: JsonRecord, parent: SceneNode, report: Report): SceneNode["gridPosition"] {
  if (parent.layoutMode !== "GRID") return null
  const position = record(source.gridPosition)
  const row = position.row ?? (finite(source.gridRowAnchorIndex) ? source.gridRowAnchorIndex + 1 : undefined)
  const column = position.column ?? (finite(source.gridColumnAnchorIndex) ? source.gridColumnAnchorIndex + 1 : undefined)
  if (row === undefined && column === undefined) return null
  const rowSpan = position.rowSpan ?? source.gridRowSpan ?? 1
  const columnSpan = position.columnSpan ?? source.gridColumnSpan ?? 1
  const valid = (index: unknown): index is number =>
    finite(index) && Number.isInteger(index) && index >= 1 && index <= CANVAS_MAX_GRID_TRACKS
  if (valid(row) && valid(column) && valid(rowSpan) && valid(columnSpan) &&
      row + rowSpan - 1 <= parent.gridTemplateRows.length &&
      column + columnSpan - 1 <= parent.gridTemplateColumns.length)
    return { row, column, rowSpan, columnSpan }
  report("pixso-grid-position", "网格位置无效，已保留原始坐标")
  return null
}

function layout(source: JsonRecord, parent: SceneNode, report: Report): Partial<SceneNode> {
  const requested = choice(source.layoutMode, ["NONE", "HORIZONTAL", "VERTICAL", "GRID"]) ?? "NONE"
  const rows = gridTracks(source.gridTemplateRows ?? source.gridRowSizes)
  const columns = gridTracks(source.gridTemplateColumns ?? source.gridColumnSizes)
  const invalidGrid = requested === "GRID" && (!rows.length || !columns.length)
  if (invalidGrid) report("pixso-grid-tracks", "缺少有效的网格行列定义，已保留原始坐标")
  const layoutMode = invalidGrid ? "NONE" : requested
  const vertical = layoutMode === "VERTICAL"
  const primarySizing = vertical ? source.layoutSizingVertical : source.layoutSizingHorizontal
  const counterSizing = vertical ? source.layoutSizingHorizontal : source.layoutSizingVertical
  const parentVertical = parent.layoutMode === "VERTICAL"
  const position = gridPosition(source, parent, report)
  return {
    layoutMode,
    layoutWrap: (layoutMode === "HORIZONTAL" || layoutMode === "VERTICAL") &&
      source.layoutWrap === "WRAP" ? "WRAP" : "NO_WRAP",
    layoutGrids: layoutGuides(source.layoutGrids),
    gridTemplateRows: rows,
    gridTemplateColumns: columns,
    gridColumnGap: positive(source.gridColumnGap),
    gridRowGap: positive(source.gridRowGap),
    gridPosition: position,
    primaryAxisAlign:
      choice(source.primaryAxisAlignItems, ["MIN", "CENTER", "MAX", "SPACE_BETWEEN"]) ?? "MIN",
    counterAxisAlign:
      choice(source.counterAxisAlignItems, ["MIN", "CENTER", "MAX", "STRETCH", "BASELINE"]) ??
      "MIN",
    counterAxisAlignContent:
      source.counterAxisAlignContent === "SPACE_BETWEEN" ? "SPACE_BETWEEN" : "AUTO",
    primaryAxisSizing:
      source.primaryAxisSizingMode === "AUTO" || primarySizing === "HUG" ? "HUG" : "FIXED",
    counterAxisSizing:
      source.counterAxisSizingMode === "AUTO" || counterSizing === "HUG" ? "HUG" : "FIXED",
    layoutGrow:
      (parentVertical ? source.layoutSizingVertical : source.layoutSizingHorizontal) === "FILL"
        ? 1
        : positive(source.layoutGrow),
    layoutAlignSelf:
      (parentVertical ? source.layoutSizingHorizontal : source.layoutSizingVertical) === "FILL"
        ? "STRETCH"
        : (choice(source.layoutAlign, ["MIN", "CENTER", "MAX", "STRETCH", "BASELINE"]) ?? "AUTO"),
    layoutPositioning: source.layoutPositioning === "ABSOLUTE" ||
      (parent.layoutMode === "GRID" && !position &&
        (source.gridPosition !== undefined || source.gridRowAnchorIndex !== undefined || source.gridColumnAnchorIndex !== undefined))
      ? "ABSOLUTE" : "AUTO",
    itemSpacing: number(source.itemSpacing),
    counterAxisSpacing: finite(source.counterAxisSpacing) ? source.counterAxisSpacing : null,
    paddingTop: positive(source.paddingTop),
    paddingRight: positive(source.paddingRight),
    paddingBottom: positive(source.paddingBottom),
    paddingLeft: positive(source.paddingLeft),
    minWidth: finite(source.minWidth) ? positive(source.minWidth) : null,
    maxWidth: finite(source.maxWidth) ? positive(source.maxWidth) : null,
    minHeight: finite(source.minHeight) ? positive(source.minHeight) : null,
    maxHeight: finite(source.maxHeight) ? positive(source.maxHeight) : null,
    itemReverseZIndex: source.itemReverseZIndex === true,
    strokesIncludedInLayout: source.strokesIncludedInLayout === true
  }
}

function font(value: unknown): SceneNode["styleRuns"][number]["style"] {
  const data = record(value)
  if (typeof data.family !== "string" || !data.family.trim()) return {}
  const style = typeof data.style === "string" ? data.style.slice(0, 128) : ""
  const italic = /italic|oblique/i.test(style)
  const weights: [RegExp, number][] = [
    [/thin/i, 100],
    [/(extra|ultra)[ -]?light/i, 200],
    [/light/i, 300],
    [/medium/i, 500],
    [/(semi|demi)[ -]?bold/i, 600],
    [/(extra|ultra)[ -]?bold/i, 800],
    [/bold/i, 700],
    [/black|heavy/i, 900]
  ]
  return {
    fontFamily: data.family.slice(0, 256),
    fontStyle: style || null,
    italic,
    fontWeight: weights.find(([pattern]) => pattern.test(style))?.[1] ?? 400
  }
}

function textLength(value: unknown): SceneNode["lineHeight"] {
  const length = record(value)
  const unit = choice(length.unit, ["PIXELS", "PERCENT"])
  return unit && finite(length.value) ? { unit, value: length.value } : null
}

function textProperties(source: JsonRecord, report: Report): Partial<SceneNode> {
  const text = typeof source.characters === "string" ? source.characters : ""
  const styleRuns: SceneNode["styleRuns"] = []
  const maxLines = Number.isSafeInteger(source.maxLines) ? positive(source.maxLines) || null : null
  let previousEnd = 0
  const splitsSurrogate = (index: number) =>
    index > 0 &&
    index < text.length &&
    /[\uD800-\uDBFF]/.test(text[index - 1]) &&
    /[\uDC00-\uDFFF]/.test(text[index])
  for (const raw of list(source.styledTextSegments)) {
    const segment = record(raw)
    const { start, end } = segment
    if (
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < previousEnd ||
      end <= start ||
      end > text.length ||
      splitsSurrogate(start) ||
      splitsSurrogate(end)
    ) {
      report("pixso-text-range", "已跳过无效的文字样式区间")
      continue
    }
    previousEnd = end
    styleRuns.push({
      start,
      length: end - start,
      style: {
        ...font(segment.fontName),
        fontSize: finite(segment.fontSize) && segment.fontSize > 0 ? segment.fontSize : undefined,
        lineHeight: segment.lineHeight === undefined ? undefined : textLength(segment.lineHeight),
        letterSpacing: textLength(segment.letterSpacing) ?? undefined,
        textCase: choice(segment.textCase, textCases),
        textDecoration: choice(segment.textDecoration, textDecorations),
        fillStyleId:
          typeof segment.fillStyleId === "string" && segment.fillStyleId
            ? segment.fillStyleId
            : undefined,
        fills: Array.isArray(segment.fills) ? paints(segment.fills, report) : undefined
      }
    })
  }
  return {
    text,
    styleRuns,
    ...font(source.fontName),
    fontSize: positive(source.fontSize, 14) || 14,
    textAlignHorizontal:
      choice(source.textAlignHorizontal, ["LEFT", "CENTER", "RIGHT", "JUSTIFIED"]) ?? "LEFT",
    textAlignVertical: choice(source.textAlignVertical, ["TOP", "CENTER", "BOTTOM"]) ?? "TOP",
    textAutoResize: choice(source.textAutoResize, ["NONE", "HEIGHT", "WIDTH_AND_HEIGHT"]) ?? "NONE",
    textTruncation:
      source.textTruncation === "ENDING" || source.textAutoResize === "TRUNCATE" ||
      (source.textTruncation === undefined && maxLines !== null)
        ? "ENDING"
        : "DISABLED",
    maxLines,
    textCase: choice(source.textCase, textCases) ?? "ORIGINAL",
    textDecoration: choice(source.textDecoration, textDecorations) ?? "NONE",
    lineHeight: textLength(source.lineHeight),
    letterSpacing: textLength(source.letterSpacing) ?? { unit: "PIXELS", value: 0 },
    paragraphSpacing: positive(source.paragraphSpacing),
    paragraphIndent: positive(source.paragraphIndent)
  }
}

type Network = NonNullable<SceneNode["vectorNetwork"]>
type Size = Pick<SceneNode, "width" | "height">

// Include the extrema of curves whose tangents extend past their vertices.
function curveExtrema(p0: number, p1: number, p2: number, p3: number): number[] {
  const a = -p0 + 3 * p1 - 3 * p2 + p3
  const b = 2 * (p0 - 2 * p1 + p2)
  const c = p1 - p0
  const discriminant = b * b - 4 * a * c
  const roots =
    Math.abs(a) < 1e-10
      ? b === 0
        ? []
        : [-c / b]
      : discriminant < 0
        ? []
        : [(-b - Math.sqrt(discriminant)) / (2 * a), (-b + Math.sqrt(discriminant)) / (2 * a)]
  return roots
    .filter((t) => t > 0 && t < 1)
    .map((t) => {
      const u = 1 - t
      return u ** 3 * p0 + 3 * u ** 2 * t * p1 + 3 * u * t ** 2 * p2 + t ** 3 * p3
    })
}

function vectorBounds(network: Network) {
  function axisBounds(axis: "x" | "y") {
    let low = Infinity
    let high = -Infinity
    for (const vertex of network.vertices) {
      low = Math.min(low, vertex[axis])
      high = Math.max(high, vertex[axis])
    }
    for (const { start, end, tangentStart, tangentEnd } of network.segments) {
      if (tangentStart[axis] === 0 && tangentEnd[axis] === 0) continue
      const from = network.vertices[start][axis]
      const to = network.vertices[end][axis]
      for (const point of curveExtrema(
        from,
        from + tangentStart[axis],
        to + tangentEnd[axis],
        to
      )) {
        low = Math.min(low, point)
        high = Math.max(high, point)
      }
    }
    return [low, high - low] as const
  }
  const [x, width] = axisBounds("x")
  const [y, height] = axisBounds("y")
  return { x, y, width, height }
}

function axisOrder(transform: Mat3): "straight" | "swapped" | undefined {
  const [a, b, , c, d] = transform.map(Math.abs)
  const unit = (value: number) => Math.abs(value - 1) < 0.0001
  if (unit(a) && unit(d) && b < 0.0001 && c < 0.0001) return "straight"
  if (unit(b) && unit(c) && a < 0.0001 && d < 0.0001) return "swapped"
}

function pixsoSize(source: JsonRecord, world: Mat3): Size {
  const width = positive(source.width)
  const height = positive(source.height)
  if (axisOrder(world) !== "straight") return { width, height }
  const box = record(source.absoluteBoundingBox)
  const precise = (size: number, mapped: unknown) =>
    finite(mapped) && mapped > 0 && size > 0 && Math.abs(size - mapped) <= 0.00501 ? mapped : size
  return { width: precise(width, box.width), height: precise(height, box.height) }
}

// Pixso may number the editable vertices differently from the SVG path.
// Follow the segments to verify the same open curve, including its handles.
function matchesOpenCurve(network: Network, path: Network): boolean {
  const near = (a: VectorVertex, b: VectorVertex) =>
    Math.abs(a.x - b.x) <= 0.02 && Math.abs(a.y - b.y) <= 0.02
  return (
    network.segments.length === path.segments.length &&
    network.vertices.length === path.vertices.length &&
    path.vertices.length === path.segments.length + 1 &&
    !near(path.vertices[0], path.vertices[path.vertices.length - 1]) &&
    path.segments.every((segment, i) => {
      const { start, end, tangentStart, tangentEnd } = network.segments[i]
      return (
        segment.start === i && segment.end === i + 1 &&
        (i === 0 || start === network.segments[i - 1].end) &&
        near(network.vertices[start], path.vertices[i]) &&
        near(network.vertices[end], path.vertices[i + 1]) &&
        near(tangentStart, segment.tangentStart) &&
        near(tangentEnd, segment.tangentEnd)
      )
    })
  )
}

function scaledVectorGeometry(
  network: Network,
  path: Network,
  size: Size,
  local: Mat3,
  world: Mat3,
  instanceSource?: JsonRecord
): { network: Network; size: Size } | null {
  const target = vectorBounds(path)
  const near = (a: number, b: number) => Math.abs(a - b) <= 0.02
  const matches = (width: number, height: number) =>
    near(width, target.width) && near(height, target.height)
  if (!(target.width > 0) || !(target.height > 0) || !axisOrder(local)) return null
  if (!instanceSource && (!near(target.x, 0) || !near(target.y, 0))) return null
  if (!matches(size.width, size.height)) {
    if (!instanceSource) return null
    const box = record(instanceSource.absoluteBoundingBox)
    const swapped =
      (axisOrder(local) === "swapped" && matches(size.height, size.width)) ||
      (axisOrder(world) === "swapped" &&
        finite(box.width) &&
        finite(box.height) &&
        matches(box.height, box.width))
    if (!swapped || !near(target.x, 0) || !near(target.y, 0)) return { network, size }
    size = { width: target.width, height: target.height }
  }
  const raw = vectorBounds(network)
  const sx = target.width / raw.width
  const sy = target.height / raw.height
  const dx = target.x - raw.x * sx
  const dy = target.y - raw.y * sy
  // A uniform resize affects both axes. Keep intentional insets and mismatched silhouettes.
  if (
    sx < 0.01 ||
    sx > 100 ||
    sy < 0.01 ||
    sy > 100 ||
    Math.abs(sx - sy) > 0.025 * Math.min(sx, sy) ||
    Math.min(Math.abs(sx - 1), Math.abs(sy - 1)) < 0.05 ||
    Math.abs(dx) > Math.max(0.03, target.width * 0.02) ||
    Math.abs(dy) > Math.max(0.03, target.height * 0.02)
  )
    return { network, size }
  const scaled = transformVectorNetwork([sx, 0, dx, 0, sy, dy, 0, 0, 1], network)
  for (const vertex of scaled.vertices) {
    if (vertex.cornerRadius !== undefined) vertex.cornerRadius *= Math.min(sx, sy)
  }
  return validateVectorNetwork(scaled).length ? { network, size } : { network: scaled, size }
}

function vectorPaths(source: JsonRecord, report: Report, requireAll: boolean): Network | null {
  const raw = record(source.vectorNetwork)
  const openNetwork = Array.isArray(raw.regions) && raw.regions.length === 0
  const filled = list(source.fills).some((paint) => record(paint).visible !== false)
  const entries = list(source.vectorPaths)
  const paths = entries.flatMap((value) => {
    const path = record(value)
    if (typeof path.data !== "string") return []
    const strokeOnly = openNetwork || path.windingRule === "NONE"
    const parsed = parseSVGPathData(
      path.data,
      choice(path.windingRule, windingRules) ?? "NONZERO",
      {
        includeOpenRegions: filled && !strokeOnly
      }
    )
    if (parsed.ok && parsed.network.segments.length) {
      if (strokeOnly) parsed.network.regions = []
      if (
        parsed.network.vertices.every((vertex) => finite(vertex.x) && finite(vertex.y)) &&
        validateVectorNetwork(parsed.network).length === 0
      )
        return [parsed.network]
    }
    report("pixso-vector-path", "已跳过无效的矢量路径")
    return []
  })
  return paths.length && (!requireAll || paths.length === entries.length)
    ? mergeVectorNetworks(paths)
    : null
}

function vectorNetwork(
  source: JsonRecord,
  report: Report,
  resolveImage?: ResolveImage
): Network | null {
  const raw = record(source.vectorNetwork)
  if (Array.isArray(raw.vertices) && Array.isArray(raw.segments) && raw.segments.length) {
    const vertices = raw.vertices.map((value) => {
      const vertex = record(value)
      if (vertex.handleMirroring === "RIGHT_ANGLE")
        report("pixso-handle-mirroring", "直角控制柄保留曲线，使用独立控制柄")
      return {
        x: vertex.x,
        y: vertex.y,
        strokeCap: choice(vertex.strokeCap, caps),
        strokeJoin: choice(vertex.strokeJoin, joins),
        cornerRadius: finite(vertex.cornerRadius) ? positive(vertex.cornerRadius) : undefined,
        handleMirroring: choice(vertex.handleMirroring, mirroringModes) ?? "NONE"
      }
    })
    const segments = raw.segments.map((value) => {
      const segment = record(value)
      return {
        start: segment.start,
        end: segment.end,
        tangentStart: point(segment.tangentStart),
        tangentEnd: point(segment.tangentEnd)
      }
    })
    const regionSources = list(raw.regions).map(record)
    const regions = regionSources.map((region) => ({
      windingRule: choice(region.windingRule, windingRules) ?? "NONZERO",
      loops: region.loops
    }))
    const network = { vertices, segments, regions }
    if (
      vertices.every((vertex) => finite(vertex.x) && finite(vertex.y)) &&
      validateVectorNetwork(network).length === 0
    ) {
      const validated = network as Network
      for (const [index, region] of validated.regions.entries()) {
        const fills = regionSources[index].fills
        if (Array.isArray(fills)) region.fills = paints(fills, report, resolveImage)
      }
      return validated
    }
    report("pixso-vector-network", "矢量网络无效，已尝试使用矢量路径")
  }
  return null
}

function isContainedBoolean(children: SceneNode[]): boolean {
  const operands = children.filter((child) => child.visible)
  const shapes = [
    "VECTOR",
    "RECTANGLE",
    "ROUNDED_RECTANGLE",
    "ELLIPSE",
    "POLYGON",
    "STAR",
    "BOOLEAN_OPERATION"
  ]
  if (
    operands.length < 2 ||
    operands.some(
      (child) =>
        !shapes.includes(child.type) ||
        child.isMask ||
        child.width <= 0 ||
        child.height <= 0 ||
        (child.type === "VECTOR" && !child.vectorNetwork?.regions.length)
    )
  )
    return false
  const [outer, ...inner] = operands.map(getNodeWorldBounds)
  const margin = 0.001
  return inner.every(
    (box) =>
      box.x > outer.x + margin &&
      box.y > outer.y + margin &&
      box.x + box.width < outer.x + outer.width - margin &&
      box.y + box.height < outer.y + outer.height - margin
  )
}

function textRunPaint(fill: Fill): boolean {
  return fill.type === "SOLID" || isCanvasGradientType(fill.type)
}

function resolveTextPaints(
  graph: SceneGraph,
  node: SceneNode,
  source: JsonRecord,
  imported: ReadonlyMap<string, PixsoLayer>,
  report: Report
) {
  if (!node.styleRuns.length) return
  const styleRuns = node.styleRuns.map((run) => {
    const id = run.style.fillStyleId
    if (!id) return run
    const style = imported.get(id)?.node
    if (style?.sharedStyleType !== "FILL") {
      report("pixso-style-dependency", "找不到引用的共享样式，已保留图层现有绘制属性")
      const inline = { ...run.style }
      delete inline.fillStyleId
      return { ...run, style: inline }
    }
    return {
      ...run,
      style: { ...run.style, fills: run.style.fills ?? copyFills(style.fills.filter(textRunPaint)) }
    }
  })
  const base =
    Array.isArray(source.fills) || node.fillStyleId
      ? undefined
      : styleRuns
          .map((run) =>
            run.style.fills?.find((fill) => fill.visible && fill.opacity > 0 && textRunPaint(fill))
          )
          .find((fill) => fill !== undefined)
  graph.updateNode(node.id, { styleRuns, ...(base ? { fills: [copyFill(base)] } : {}) })
}

interface TableCell {
  node: SceneNode
  color: string
  x: number
  y: number
  right: number
  bottom: number
}

function markPixsoTableEdges(graph: SceneGraph) {
  const tolerance = pixsoTableEdgeTolerance
  const close = (a: number, b: number) => Math.abs(a - b) <= tolerance
  const bucket = (value: number) => Math.floor(value / tolerance)
  const rowKey = (color: string, top: number, bottom: number) => `${color}:${top}:${bottom}`
  const pairs: Array<{ left: TableCell; right: TableCell }> = []
  const sides = new Map<SceneNode, { left?: number; right?: number }>()

  function matchRows(leftCells: TableCell[], rightCells: TableCell[]) {
    const rows = new Map<string, TableCell[]>()
    for (const cell of rightCells) {
      const key = rowKey(cell.color, bucket(cell.y), bucket(cell.bottom))
      const row = rows.get(key)
      if (row) row.push(cell)
      else rows.set(key, [cell])
    }
    for (const row of rows.values()) row.sort((a, b) => a.x - b.x)
    for (const left of leftCells) {
      const matches: TableCell[] = []
      for (let y = bucket(left.y) - 1; y <= bucket(left.y) + 1; y++) {
        for (let bottom = bucket(left.bottom) - 1; bottom <= bucket(left.bottom) + 1; bottom++) {
          const row = rows.get(rowKey(left.color, y, bottom))
          if (!row) continue
          let start = 0
          let end = row.length
          while (start < end) {
            const middle = (start + end) >>> 1
            if (row[middle].x < left.right - tolerance) start = middle + 1
            else end = middle
          }
          for (let index = start; index < row.length && matches.length < 2; index++) {
            const right = row[index]
            if (right.x > left.right + tolerance) break
            if (close(right.y, left.y) && close(right.bottom, left.bottom)) matches.push(right)
          }
        }
      }
      if (matches.length === 1) pairs.push({ left, right: matches[0] })
    }
  }

  function cellAt(node: SceneNode, x: number, y: number): TableCell[] {
    const color = tableCellPaint(node)
    if (!color) return []
    return [{ node, color, x, y, right: x + node.width, bottom: y + node.height }]
  }

  const upright = (node: SceneNode) =>
    node.visible &&
    !node.internalOnly &&
    !node.isMask &&
    node.rotation === 0 &&
    !node.flipX &&
    !node.flipY
  const transparentContainer = (node: SceneNode) =>
    upright(node) &&
    ["FRAME", "COMPONENT", "INSTANCE", "GROUP"].includes(node.type) &&
    node.opacity === 1 &&
    (node.blendMode === "NORMAL" || node.blendMode === "PASS_THROUGH") &&
    !node.fills.some((fill) => fill.visible) &&
    !node.effects.some((effect) => effect.visible) &&
    !node.strokes.some(
      (stroke) => stroke.visible && stroke.opacity > 0 && strokeWeightOf(node, stroke) > 0
    )
  const hasMask = (nodes: SceneNode[]) => nodes.some((node) => node.visible && node.isMask)

  function columnCells(node: SceneNode, x: number, y: number): TableCell[] {
    const children = graph.getChildren(node.id)
    if (hasMask(children)) return []
    const cells = children.flatMap((child) => {
      if (!upright(child)) return []
      const left = x + child.x
      const top = y + child.y
      const cell = cellAt(child, left, top)
      return cell.length || !transparentContainer(child) ? cell : columnCells(child, left, top)
    })
    // An extra column clip must leave room for the antialiasing transition at the cell's seams.
    return clipsChildren(node)
      ? cells.filter(
          (cell) =>
            cell.x > x + tolerance &&
            cell.right < x + node.width - tolerance &&
            cell.y >= y &&
            cell.bottom <= y + node.height
        )
      : cells
  }

  function visit(parent: SceneNode, x: number, y: number) {
    if (!upright(parent) || parent.type === "BOOLEAN_OPERATION") return
    const children = graph.getChildren(parent.id)
    if (!hasMask(children)) {
      const cells = children.flatMap((child) => cellAt(child, x + child.x, y + child.y))
      matchRows(cells, cells)
      const columns = children
        .filter(
          (child) =>
            transparentContainer(child) &&
            child.layoutMode === "VERTICAL" &&
            child.childIds.length > 0
        )
        .sort((a, b) => a.x - b.x)
      let previousCells: TableCell[] = []
      for (const [index, column] of columns.entries()) {
        const nextCells = columnCells(column, x + column.x, y + column.y)
        const previous = columns[index - 1]
        if (previous && close(previous.x + previous.width, column.x))
          matchRows(previousCells, nextCells)
        previousCells = nextCells
      }
    }
    for (const child of children) visit(child, x + child.x, y + child.y)
  }

  for (const page of graph.getPages()) visit(page, page.x, page.y)
  const incoming = new Map<SceneNode, number>()
  for (const { right } of pairs) incoming.set(right.node, (incoming.get(right.node) ?? 0) + 1)
  for (const { left, right } of pairs) {
    if (incoming.get(right.node) !== 1) continue
    const boundary = (left.right + right.x) / 2
    sides.set(left.node, { ...sides.get(left.node), right: boundary - left.right })
    sides.set(right.node, { ...sides.get(right.node), left: boundary - right.x })
  }
  for (const [node, edges] of sides) {
    const { width, height } = node
    const value = JSON.stringify({
      version: 1,
      width,
      height,
      color: tableCellPaint(node),
      ...edges
    })
    graph.updateNode(node.id, {
      pluginData: [
        ...node.pluginData.filter(
          (entry) => entry.pluginId !== "cmb-design-canvas" || entry.key !== pixsoTableEdgeKey
        ),
        { pluginId: "cmb-design-canvas", key: pixsoTableEdgeKey, value }
      ]
    })
  }
}

export function restorePixsoScene(
  json: string,
  title: string,
  images?: Record<string, Uint8Array>
) {
  if (new TextEncoder().encode(json).length > PIXSO_LIMITS.json)
    throw new Error(`Pixso JSON 超过 ${PIXSO_LIMITS.json / (1024 * 1024)} MiB`)
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error("Pixso JSON 格式无效")
  }
  const wrapper = record(parsed)
  const document = record(wrapper.document ?? parsed)
  const rawPages = wrapper.pages ?? document.pages ??
    (document.type === "DOCUMENT" ? document.children : undefined)
  const inputs = Array.isArray(parsed) && parsed.length
    ? [{ name: title, children: parsed, id: undefined, backgrounds: undefined }]
    : list(rawPages).map((raw, index) => {
        const page = record(raw)
        const children = page.children ?? page.nodes
        if ((page.type !== undefined && page.type !== "PAGE" && page.type !== "CANVAS") ||
            !Array.isArray(children) || (page.id !== undefined && typeof page.id !== "string"))
          throw new Error("Pixso 页面结构无效")
        return {
          name: typeof page.name === "string" ? page.name.slice(0, 512) : `页面 ${index + 1}`,
          children,
          id: page.id as string | undefined,
          backgrounds: page.backgrounds ?? page.backgroundPaints ?? page.fills ??
            (page.backgroundColor ? [{ type: "SOLID", color: page.backgroundColor }] : undefined)
        }
      })
  if (!inputs.length) throw new Error("Pixso JSON 必须包含根节点数组或页面列表")
  if (inputs.length >= PIXSO_LIMITS.nodes) throw new Error("Pixso 页面数量超过限制")
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  const diagnostics: CanvasDiagnostic[] = []
  const seen = new Set<string>()
  const imported = new Map<string, PixsoLayer>()
  const imageLookup = new Map<string, Uint8Array>()
  for (const [key, bytes] of Object.entries(images ?? {})) {
    if (bytes instanceof Uint8Array) imageLookup.set(normalizePixsoImageHash(key), bytes)
  }
  const resolveImage: ResolveImage = (rawHash) => {
    if (typeof rawHash !== "string" || !rawHash || rawHash.length > 256) return undefined
    const hash = normalizePixsoImageHash(rawHash)
    const bytes = imageLookup.get(hash)
    if (!bytes) return undefined
    if (!graph.images.has(hash)) {
      checkCanvasImagePixels(bytes, PIXSO_LIMITS.imagePixels)
      graph.images.set(hash, bytes)
    }
    return hash
  }
  let visited = 0

  function add(
    raw: unknown,
    parent: SceneNode,
    parentWorld: Mat3,
    containerWorld: Mat3,
    depth: number,
    inInstance = false,
    removed = false
  ) {
    if (++visited > PIXSO_LIMITS.nodes || depth > PIXSO_LIMITS.depth)
      throw new Error("Pixso 节点数量或层级超过限制")
    const source = record(raw)
    if (
      typeof source.id !== "string" ||
      !source.id ||
      typeof source.type !== "string" ||
      seen.has(source.id) ||
      (source.children !== undefined && !Array.isArray(source.children))
    )
      throw new Error("Pixso 节点树包含无效或重复节点")
    seen.add(source.id)
    const children = list(source.children)
    if (removed || source.removed === true) {
      for (const child of children) add(child, parent, parentWorld, containerWorld, depth + 1, inInstance, true)
      return
    }
    const supported = Object.hasOwn(pixsoNodeTypes, source.type)
    const styleType = !children.length
      ? choice(source.sharedStyleType ?? source.styleType, ["FILL", "TEXT", "EFFECT", "GRID"])
      : undefined
    const type = styleType === "TEXT" ? "TEXT" : styleType ? "FRAME" : supported ? pixsoNodeTypes[source.type] : "FRAME"
    const parentId = styleType ? internalCanvas(graph).id : parent.id
    if (graph.nodes.size >= PIXSO_LIMITS.nodes) throw new Error("Pixso 画布节点超过 50,000 个")
    const node = graph.createNode(type, parentId, {
      name: (typeof source.name === "string" ? source.name : source.type).slice(0, 512),
      width: positive(source.width),
      height: positive(source.height),
      visible: !styleType && source.visible !== false,
      ...(styleType ? { sharedStyleType: styleType, internalOnly: true } : {}),
      locked: source.locked === true,
      clipsContent: source.clipsContent === true,
      opacity: fraction(source.opacity),
      blendMode: choice(source.blendMode, blendModes) ?? "NORMAL",
      isMask: source.isMask === true,
      maskType:
        choice(source.maskType, ["ALPHA", "VECTOR", "LUMINANCE"]) ??
        (source.isMaskShape === true ? "VECTOR" : "ALPHA"),
      maskIsOutline: source.maskIsOutline === true
    })
    const messages = new Set<string>()
    const report: Report = (code, message) => {
      if (diagnostics.length >= PIXSO_LIMITS.diagnostics || messages.has(code)) return
      messages.add(code)
      diagnostics.push({
        code,
        message: `${node.name}：${message}`,
        severity: "warning",
        nodeId: node.id
      })
    }
    imported.set(source.id, { node, source, report })
    if (!supported && !styleType) report("pixso-node-type", "已使用画框保留此图层及其子图层")

    const relative = matrix(source.relativeTransform)
    // Pixso can report the matrix in the enclosing frame's space while x/y
    // are relative to the group. A matching origin identifies a local matrix.
    const relativeParent =
      relative &&
      finite(source.x) &&
      finite(source.y) &&
      Math.abs(relative[2] - source.x) < 0.001 &&
      Math.abs(relative[5] - source.y) < 0.001
        ? parentWorld
        : containerWorld
    const fallback = Matrix.multiply(
      Matrix.translated(number(source.x), number(source.y)),
      Matrix.rotated((-number(source.rotation) * Math.PI) / 180)
    )
    const world =
      matrix(source.absoluteTransform) ??
      (relative
        ? Matrix.multiply(relativeParent, relative)
        : Matrix.multiply(parentWorld, fallback))
    const insideInstance = inInstance || /^I[^;]+;/.test(source.id)
    let size = pixsoSize(source, world)
    let fills = Array.isArray(source.fills) ? paints(source.fills, report, resolveImage) : node.fills
    const strokeProps = strokes(source, type, report, resolveImage)
    let network: Network | null = null
    if (type === "VECTOR" || type === "BOOLEAN_OPERATION") {
      network = vectorNetwork(source, report, resolveImage)
      // Resized open strokes can also retain their pre-resize network outside instances.
      const openStroke =
        network?.regions.length === 0 &&
        Array.isArray(record(source.vectorNetwork).regions) &&
        list(source.vectorPaths).length === 1 &&
        strokeProps.strokes?.some((stroke) => stroke.visible && stroke.opacity > 0 && stroke.weight > 0) &&
        network.segments.some(({ tangentStart: a, tangentEnd: b }) => a.x || a.y || b.x || b.y)
      const checkGeometry = type === "VECTOR" && (insideInstance || openStroke)
      const path = !network || checkGeometry ? vectorPaths(source, report, network !== null) : null
      network ??= path
      const inverse = checkGeometry && path && Matrix.invert(parentWorld)
      if (network && path && inverse) {
        const geometry = scaledVectorGeometry(
          network, path, size, Matrix.multiply(inverse, world), world, insideInstance ? source : undefined
        )
        if (geometry && (insideInstance || matchesOpenCurve(geometry.network, path))) {
          network = geometry.network
          size = geometry.size
          // Skia implicitly closes a filled path. Pixso has no fill region on this stroke.
          if (!insideInstance) fills = fills.map((fill) => ({ ...fill, visible: false }))
        }
      }
    }

    const cornerRadius = positive(source.cornerRadius)
    const topLeftRadius = positive(source.topLeftRadius, cornerRadius)
    const topRightRadius = positive(source.topRightRadius, cornerRadius)
    const bottomLeftRadius = positive(source.bottomLeftRadius, cornerRadius)
    const bottomRightRadius = positive(source.bottomRightRadius, cornerRadius)
    const individualRadii = [topLeftRadius, topRightRadius, bottomLeftRadius, bottomRightRadius]
    const equalCorners = individualRadii.every((radius) => radius === topLeftRadius)
    graph.updateNode(node.id, {
      source: { ...node.source, id: source.id },
      ...size,
      ...layout(source, parent, report),
      ...(!supported ? { pluginData: pixsoFallbackData(source.type, "unsupported-type") } : {}),
      ...((type === "COMPONENT" || type === "COMPONENT_SET") && source.variantProperties
        ? { componentPropertyValues: Object.fromEntries(Object.entries(record(source.variantProperties))
          .slice(0, 64).flatMap(([key, value]) =>
            typeof value === "string" && key.length <= 128 ? [[key, value.slice(0, 512)]] : []
          )) } : {}),
      ...(type === "BOOLEAN_OPERATION" ? {
        booleanOperation: choice(source.booleanOperation, booleanOperations) ?? "UNION"
      } : {}),
      ...(type === "STAR" || type === "POLYGON" ? {
        pointCount: Math.min(256, Math.max(3, Math.floor(positive(source.pointCount, 5)))),
        ...(type === "STAR" ? { starInnerRadius: fraction(source.innerRadius ?? source.starInnerRadius, 0.5) } : {})
      } : {}),
      cornerRadius: equalCorners ? topLeftRadius : cornerRadius,
      topLeftRadius,
      topRightRadius,
      bottomLeftRadius,
      bottomRightRadius,
      independentCorners: !equalCorners,
      cornerSmoothing: fraction(source.cornerSmoothing, 0),
      fills,
      ...strokeProps,
      effects: effects(source.effects, report),
      ...(type === "TEXT" ? textProperties(source, report) : {}),
      ...(type === "VECTOR" || type === "BOOLEAN_OPERATION"
        ? { vectorNetwork: network } : {}),
      ...(type === "ELLIPSE" && source.arcData
        ? {
            arcData: {
              startingAngle: number(record(source.arcData).startingAngle),
              endingAngle: number(record(source.arcData).endingAngle, 2 * Math.PI),
              innerRadius: fraction(record(source.arcData).innerRadius, 0)
            }
          }
        : {})
    })

    const placement = localTransformFromWorld(node, world, parentWorld)
    if (placement) {
      graph.updateNode(node.id, placement)
      const resolved = Matrix.multiply(parentWorld, getNodeLocalMatrix(node))
      if (resolved.some((entry, index) => Math.abs(entry - world[index]) > 0.001))
        report("pixso-transform", "已近似还原画布无法直接表达的变换")
    } else {
      graph.updateNode(node.id, {
        x: number(source.x),
        y: number(source.y),
        rotation: -number(source.rotation)
      })
      report("pixso-transform", "已使用父级相对坐标还原位置")
    }
    const nodeWorld = Matrix.multiply(parentWorld, getNodeLocalMatrix(node))
    const childContainer = type === "GROUP" ? containerWorld : nodeWorld
    for (const child of children)
      add(child, node, nodeWorld, childContainer, depth + 1, insideInstance || type === "INSTANCE")
    if (type === "BOOLEAN_OPERATION" && source.booleanOperation === undefined &&
        isContainedBoolean(graph.getChildren(node.id))) {
      graph.updateNode(node.id, { booleanOperation: "SUBTRACT" })
    }
  }

  const identity = Matrix.identity()
  for (const input of inputs) {
    if (!input.id) continue
    if (seen.has(input.id)) throw new Error("Pixso 节点树包含无效或重复节点")
    seen.add(input.id)
  }
  for (const [index, input] of inputs.entries()) {
    if (graph.nodes.size >= PIXSO_LIMITS.nodes) throw new Error("Pixso 画布节点超过 50,000 个")
    const target = index === 0 ? page : graph.addPage(input.name)
    graph.updateNode(target.id, {
      name: input.name,
      ...(input.id ? { source: { ...target.source, id: input.id } } : {})
    })
    for (const root of input.children) add(root, target, identity, identity, 1)
    if (input.backgrounds) {
      const backgrounds = paints(input.backgrounds, (code, message) => {
        if (diagnostics.length < PIXSO_LIMITS.diagnostics) diagnostics.push({ code, message, severity: "warning", nodeId: target.id })
      }).filter(fill => fill.type === "SOLID" || isCanvasGradientType(fill.type)).slice(0, 64)
      if (backgrounds.some(fill => isCanvasGradientType(fill.type))) anchorPageGradient(graph, target)
      if (backgrounds.length) setPageBackgrounds(graph, graph.getNode(target.id)!, backgrounds)
    }
  }
  for (const { node, source, report } of imported.values()) {
    if (node.sharedStyleType) continue
    for (const kind of ["fill", "stroke", "text", "effect", "grid"] as const) {
      const key = sharedStyleRefKey(kind)
      const id = source[key]
      if (typeof id !== "string" || !id) continue
      const style = imported.get(id)?.node
      if (style?.sharedStyleType !== sharedStyleTypeForKind(kind)) {
        report("pixso-style-dependency", "找不到引用的共享样式，已保留图层现有绘制属性")
        continue
      }
      const values = { fill: "fills", stroke: "strokes", text: "fontName", effect: "effects", grid: "layoutGrids" }
      const hasOwnValue = kind === "fill" && node.type === "TEXT"
        ? Array.isArray(source.fills)
        : Object.hasOwn(source, values[kind])
      const changes = hasOwnValue ? { [key]: id } : sharedStylePatch(kind, node, id, style)
      graph.updateNode(node.id, changes)
    }
    if (node.type === "TEXT") resolveTextPaints(graph, node, source, imported, report)
  }
  restorePixsoInstances(graph, imported)
  markPixsoTableEdges(graph)
  if (Array.isArray(parsed) && !page.childIds.length) throw new Error("Pixso JSON 没有可导入的图层")
  return { graph, page, diagnostics }
}
