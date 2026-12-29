export const CANVAS_GRADIENT_TYPES = [
  "GRADIENT_LINEAR",
  "GRADIENT_RADIAL",
  "GRADIENT_ANGULAR",
  "GRADIENT_DIAMOND"
] as const
export const CANVAS_BLEND_MODES = [
  "NORMAL",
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
  "LUMINOSITY",
  "PASS_THROUGH"
] as const
const strokeCaps = [
  "NONE",
  "ROUND",
  "SQUARE",
  "ARROW_LINES",
  "ARROW_EQUILATERAL",
  "DIAMOND_FILLED",
  "CIRCLE_FILLED",
  "TRIANGLE_FILLED"
] as const
const strokeJoins = ["MITER", "BEVEL", "ROUND"] as const
const strokeAligns = ["INSIDE", "CENTER", "OUTSIDE"] as const
export const CANVAS_MAX_GRADIENT_STOPS = 64
export type CanvasGradientType = (typeof CANVAS_GRADIENT_TYPES)[number]
export type CanvasRgba = { r: number; g: number; b: number; a: number }
export type CanvasGradientStop = { position: number; color: CanvasRgba }
/** Row-major affine matrix mapping the node's unit box into gradient space. */
export type CanvasGradientTransform = {
  m00: number
  m01: number
  m02: number
  m10: number
  m11: number
  m12: number
}
export type CanvasImageScaleMode = "FILL" | "FIT" | "CROP" | "TILE"
export type CanvasImageFilters = Partial<Record<
  "exposure" | "contrast" | "saturation" | "temperature" | "tint" | "highlights" | "shadows",
  number
>>
export type CanvasGridTransform = CanvasGradientTransform
type PaintOptions = {
  opacity?: number
  visible?: boolean
  blendMode?: (typeof CANVAS_BLEND_MODES)[number]
}
export type CanvasPaintInput = PaintOptions &
  (
    | { type?: "SOLID"; color: string | CanvasRgba }
    | {
        type: CanvasGradientType
        gradientStops: CanvasGradientStop[]
        gradientTransform: CanvasGradientTransform
      }
    | {
        type: "IMAGE"
        color?: CanvasRgba
        imageHash: string
        imageScaleMode?: CanvasImageScaleMode
        imageTransform?: CanvasGridTransform
        imageRotation?: number
        filters?: CanvasImageFilters
      }
  )
export type CanvasStrokeInput = CanvasPaintInput & {
  weight: number
  align?: (typeof strokeAligns)[number]
  cap?: (typeof strokeCaps)[number]
  join?: (typeof strokeJoins)[number]
  dashPattern?: number[]
}
export const CANVAS_PAINT_TARGETS = [
  "fills",
  "strokes",
  "page_background",
  "style_run_fills"
] as const
export interface CanvasPaintUpdate {
  type: "update_paint"
  nodeId: string
  target: (typeof CANVAS_PAINT_TARGETS)[number]
  index: number
  runIndex?: number
  /** null removes the paint. An index equal to the array length appends. */
  paint: CanvasPaintInput | CanvasStrokeInput | null
}

const matrixKeys = ["m00", "m01", "m02", "m10", "m11", "m12"] as const
const rgbaKeys = ["r", "g", "b", "a"] as const
const unit = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 1
const validNumber = (value: unknown, max: number): value is number =>
  typeof value === "number" && value >= 0 && value <= max

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every((key) => keys.includes(key))
}

export function isCanvasGradientType(value: unknown): value is CanvasGradientType {
  return CANVAS_GRADIENT_TYPES.some((type) => type === value)
}

export function isCanvasGradientTransform(value: unknown): value is CanvasGradientTransform {
  if (
    !record(value) ||
    !matrixKeys.every((key) => typeof value[key] === "number" && Math.abs(value[key]) <= 1e9)
  )
    return false
  const { m00, m01, m10, m11 } = value as CanvasGradientTransform
  const det = Math.abs(m00 * m11 - m01 * m10)
  return det >= 1e-12 && det > 1e-12 * Math.max(Math.abs(m00 * m11), Math.abs(m01 * m10))
}

function rgba(value: unknown): value is CanvasRgba {
  return record(value) && exactKeys(value, rgbaKeys) && rgbaKeys.every((key) => unit(value[key]))
}

export function canvasGradientStops(value: unknown): CanvasGradientStop[] | undefined {
  if (!Array.isArray(value) || value.length < 2 || value.length > CANVAS_MAX_GRADIENT_STOPS) return
  const stops: CanvasGradientStop[] = []
  for (const stop of value) {
    if (
      !record(stop) ||
      !exactKeys(stop, ["position", "color"]) ||
      !unit(stop.position) ||
      !rgba(stop.color)
    )
      return
    stops.push({ position: stop.position, color: { ...stop.color } })
  }
  return stops.sort((left, right) => left.position - right.position)
}

const fillKeys = [
  "type",
  "color",
  "opacity",
  "visible",
  "blendMode",
  "gradientStops",
  "gradientTransform",
  "imageHash",
  "imageScaleMode",
  "imageTransform",
  "imageRotation",
  "filters"
]
const strokeKeys = [...fillKeys, "weight", "align", "cap", "join", "dashPattern"]
type ValidColor = {
  type: "SOLID" | CanvasGradientType | "IMAGE"
  color: CanvasRgba
  opacity: number
  visible: boolean
  blendMode?: PaintOptions["blendMode"]
  gradientStops?: CanvasGradientStop[]
  gradientTransform?: CanvasGradientTransform
  imageHash?: string
  imageScaleMode?: CanvasImageScaleMode
  imageTransform?: CanvasGridTransform
  imageRotation?: number
  filters?: CanvasImageFilters
}

const imageScaleModes: readonly CanvasImageScaleMode[] = ["FILL", "FIT", "CROP", "TILE"]
const imageFilterKeys = ["exposure", "contrast", "saturation", "temperature", "tint", "highlights", "shadows"] as const

function imageFilters(value: unknown): CanvasImageFilters | undefined {
  if (value === undefined) return undefined
  if (!record(value) || !exactKeys(value, imageFilterKeys)) throw new Error("无效的图片滤镜")
  const filters: CanvasImageFilters = {}
  for (const key of imageFilterKeys) {
    const item = value[key]
    if (item !== undefined) {
      if (!validNumber(item, 1) && !(typeof item === "number" && item >= -1 && item <= 1))
        throw new Error("无效的图片滤镜")
      filters[key] = item as number
    }
  }
  return filters
}

export function parseCanvasPaint(
  value: unknown,
  stroke: true
): ValidColor &
  Required<Pick<CanvasStrokeInput, "weight" | "align">> &
  Pick<CanvasStrokeInput, "cap" | "join" | "dashPattern">
export function parseCanvasPaint(value: unknown, stroke?: false): ValidColor
export function parseCanvasPaint(value: unknown, stroke = false) {
  if (!record(value) || !exactKeys(value, stroke ? strokeKeys : fillKeys))
    throw new Error("无效的绘制属性")
  const {
    type = "SOLID",
    color,
    gradientStops,
    gradientTransform,
    opacity = 1,
    visible = true,
    blendMode,
    imageHash,
    imageScaleMode,
    imageTransform,
    imageRotation,
    filters
  } = value
  if (
    !unit(opacity) ||
    typeof visible !== "boolean" ||
    (blendMode !== undefined && !CANVAS_BLEND_MODES.some((mode) => mode === blendMode))
  )
    throw new Error("无效的绘制透明度、可见性或混合模式")
  const options = {
    opacity,
    visible,
    ...(blendMode !== undefined ? { blendMode: blendMode as PaintOptions["blendMode"] } : {})
  }
  let paint: ValidColor
  if (type === "IMAGE") {
    const imageScaleModeValue = imageScaleMode === undefined ? "FILL" : imageScaleMode
    if (
      typeof imageHash !== "string" ||
      imageHash.length === 0 ||
      imageHash.length > 512 ||
      (color !== undefined && !rgba(color)) ||
      gradientStops !== undefined ||
      gradientTransform !== undefined ||
      !imageScaleModes.some((mode) => mode === imageScaleModeValue) ||
      (imageTransform !== undefined && !isCanvasGradientTransform(imageTransform)) ||
      (imageRotation !== undefined &&
        (typeof imageRotation !== "number" || !Number.isInteger(imageRotation) || imageRotation % 90 !== 0 || imageRotation < -360 || imageRotation > 360))
    )
      throw new Error("无效的图片填充")
    paint = {
      type,
      color: color ? { ...color } : { r: 1, g: 1, b: 1, a: 1 },
      imageHash,
      imageScaleMode: imageScaleModeValue as CanvasImageScaleMode,
      ...(imageTransform ? { imageTransform: { ...imageTransform } } : {}),
      ...(imageRotation !== undefined ? { imageRotation } : {}),
      ...(filters !== undefined ? { filters: imageFilters(filters) } : {}),
      ...options
    }
  } else if (type === "SOLID") {
    const hex = typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? color : undefined
    const parsed = hex
      ? {
          r: parseInt(hex.slice(1, 3), 16) / 255,
          g: parseInt(hex.slice(3, 5), 16) / 255,
          b: parseInt(hex.slice(5, 7), 16) / 255,
          a: 1
        }
      : color
    if (!rgba(parsed) || gradientStops !== undefined || gradientTransform !== undefined || imageHash !== undefined || imageScaleMode !== undefined || imageTransform !== undefined || imageRotation !== undefined || filters !== undefined)
      throw new Error("无效的纯色")
    paint = { type, color: { ...parsed }, ...options }
  } else {
    const stops = canvasGradientStops(gradientStops)
    if (
      !isCanvasGradientType(type) ||
      !stops ||
      !isCanvasGradientTransform(gradientTransform) ||
      color !== undefined ||
      imageHash !== undefined ||
      imageScaleMode !== undefined ||
      imageTransform !== undefined ||
      imageRotation !== undefined ||
      filters !== undefined
    )
      throw new Error("无效的渐变色标或变换矩阵")
    paint = {
      type,
      color: { ...stops[0].color },
      gradientStops: stops,
      gradientTransform: { ...gradientTransform },
      ...options
    }
  }
  if (!stroke) return paint
  const { weight, align = "INSIDE", cap, join, dashPattern } = value
  if (
    !validNumber(weight, 4096) ||
    !strokeAligns.some((item) => item === align) ||
    (cap !== undefined && !strokeCaps.some((item) => item === cap)) ||
    (join !== undefined && !strokeJoins.some((item) => item === join)) ||
    (dashPattern !== undefined &&
      (!Array.isArray(dashPattern) ||
        dashPattern.length > 32 ||
        !dashPattern.every((item) => validNumber(item, 16_384)) ||
        (dashPattern.length > 0 && dashPattern.every((item) => item === 0))))
  )
    throw new Error("无效的描边几何")
  return {
    ...paint,
    weight,
    align: align as CanvasStrokeInput["align"] & string,
    cap: cap as CanvasStrokeInput["cap"],
    join: join as CanvasStrokeInput["join"],
    dashPattern: Array.isArray(dashPattern) ? [...dashPattern] : undefined
  }
}

export function isCanvasPaintInput(value: unknown, stroke = false): boolean {
  try {
    if (stroke) parseCanvasPaint(value, true)
    else parseCanvasPaint(value)
    return true
  } catch {
    return false
  }
}
