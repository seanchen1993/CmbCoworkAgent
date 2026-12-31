import {
  CANVAS_MAX_GRADIENT_STOPS,
  isCanvasGradientTransform,
  type CanvasGradientStop,
  type CanvasGradientTransform,
  type CanvasGradientType,
  type CanvasRgba
} from "./design-canvas-paint"

type Point = { x: number; y: number }
type Size = { width: number; height: number }
export type CssGradient = {
  type: CanvasGradientType
  gradientStops: CanvasGradientStop[]
  gradientTransform: CanvasGradientTransform
}
const clamp = (value: number) => Math.min(1, Math.max(0, value))

/** Split CSS lists without splitting function arguments or quoted values. */
export function splitCss(value: string, separator: "comma" | "space"): string[] {
  if (value.length > 256_000) return []
  const parts: string[] = []
  let start = 0,
    depth = 0,
    quote = ""
  for (let index = 0; index < value.length; index++) {
    const char = value[index]
    if (char === "\\") {
      index++
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === "(") {
      if (++depth > 24) return []
      continue
    }
    if (char === ")") {
      if (--depth < 0) return []
      continue
    }
    if (depth === 0 && (separator === "comma" ? char === "," : /\s/.test(char))) {
      const part = value.slice(start, index).trim()
      if (part || separator === "comma") parts.push(part)
      start = index + 1
      if (parts.length > 128) return []
    }
  }
  const tail = value.slice(start).trim()
  if (tail || separator === "comma") parts.push(tail)
  return !depth && !quote ? parts : []
}

export function cssColor(value: string): CanvasRgba | undefined {
  const color = value.trim().toLowerCase()
  const named: Record<string, string> = {
    transparent: "#0000",
    black: "#000",
    white: "#fff",
    red: "#f00",
    green: "#008000",
    blue: "#00f",
    yellow: "#ff0",
    orange: "#ffa500",
    purple: "#800080",
    rebeccapurple: "#639"
  }
  const hex = named[color] ?? color
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(hex)) {
    const raw = hex.slice(1)
    const digits = raw.length < 5 ? [...raw].map((digit) => digit.repeat(2)).join("") : raw
    const channels = (digits + "ff").match(/../g)!.map((byte) => parseInt(byte, 16) / 255)
    return { r: channels[0], g: channels[1], b: channels[2], a: channels[3] }
  }
  const fn = color.match(/^(rgba?|hsla?|color)\((.*)\)$/s)
  if (!fn) return
  const parts = fn[2].trim().split(/[\s,/]+/)
  const srgb = fn[1] === "color" && parts.shift() === "srgb"
  if (fn[1] === "color" && !srgb) return
  if (
    parts.length < 3 ||
    parts.length > 4 ||
    !parts.slice(1).every((channel) => /^[+-]?(?:\d*\.)?\d+%?$/.test(channel))
  )
    return
  const a =
    parts[3] === undefined ? 1 : clamp(parseFloat(parts[3]) / (parts[3].endsWith("%") ? 100 : 1))
  const amount = (channel: string, scale: number) =>
    clamp(parseFloat(channel) / (channel.endsWith("%") ? 100 : scale))
  if (fn[1].startsWith("hsl")) {
    const degrees = angle(parts[0], true)
    if (degrees === undefined || !parts[1].endsWith("%") || !parts[2].endsWith("%")) return
    const h = (((degrees % 360) + 360) % 360) / 30
    const s = amount(parts[1], 100),
      l = amount(parts[2], 100)
    const chroma = s * Math.min(l, 1 - l)
    const component = (n: number) => {
      const k = (n + h) % 12
      return l - chroma * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    }
    return { r: component(0), g: component(8), b: component(4), a }
  }
  if (!/^[+-]?(?:\d*\.)?\d+%?$/.test(parts[0])) return
  const [r, g, b] = parts.map((channel) => amount(channel, srgb ? 1 : 255))
  return { r, g, b, a }
}

export function rgbaCss(color: CanvasRgba, opacity = 1): string {
  const rgb = [color.r, color.g, color.b].map((value) => Math.round(clamp(value) * 255)).join(", ")
  return `rgba(${rgb}, ${+clamp(color.a * opacity).toFixed(5)})`
}

function angle(value: string, allowUnitless = false): number | undefined {
  const match = value.match(/^([+-]?(?:\d*\.)?\d+)(deg|rad|grad|turn)?$/i)
  if (!match || (!match[2] && !allowUnitless && Number(match[1]) !== 0)) return
  return (
    +match[1] * ({ rad: 180 / Math.PI, grad: 0.9, turn: 360 }[match[2]?.toLowerCase() ?? ""] ?? 1)
  )
}

function length(value: string, extent: number): number | undefined {
  const match = value.match(/^([+-]?(?:\d*\.)?\d+)(%|px)?$/i)
  if (!match || (!match[2] && Number(match[1]) !== 0)) return
  return +match[1] * (match[2] === "%" ? extent / 100 : 1)
}

function point(value: string, { width, height }: Size): Point | undefined {
  const components = splitCss(value.toLowerCase(), "space")
  if (!components.length || components.length > 2) return
  if (/^(top|bottom)$/.test(components[0])) components.reverse()
  const horizontal =
    components.length === 1 && /^(top|bottom)$/.test(components[0]) ? "center" : components[0]
  const vertical =
    horizontal === "center" && /^(top|bottom)$/.test(components[0])
      ? components[0]
      : (components[1] ?? "center")
  const x =
    ({ left: 0, center: width / 2, right: width } as Record<string, number>)[horizontal] ??
    length(horizontal, width)
  const y =
    ({ top: 0, center: height / 2, bottom: height } as Record<string, number>)[vertical] ??
    length(vertical, height)
  return x === undefined || y === undefined ? undefined : { x, y }
}

function linearDirection(value: string, box: Size): Point | undefined {
  const degrees = angle(value)
  if (degrees !== undefined) {
    const radians = (degrees * Math.PI) / 180
    return { x: Math.sin(radians), y: -Math.cos(radians) }
  }
  if (!/^to\s+(?:(?:top|right|bottom|left)\s*){1,2}$/.test(value)) return
  const sides = value.split(/\s+/).slice(1)
  if (
    sides.length === 2 &&
    (!sides.some((side) => side === "left" || side === "right") ||
      !sides.some((side) => side === "top" || side === "bottom"))
  )
    return
  const x =
    (sides.includes("right") ? 1 : sides.includes("left") ? -1 : 0) *
    (sides.length > 1 ? box.height : 1)
  const y =
    (sides.includes("bottom") ? 1 : sides.includes("top") ? -1 : 0) *
    (sides.length > 1 ? box.width : 1)
  const magnitude = Math.hypot(x, y)
  return { x: x / magnitude, y: y / magnitude }
}

function radialGeometry(value: string, box: Size) {
  const [shape, at] =
    value.split(/\s+at\s+/).length === 1 && value.startsWith("at ")
      ? ["", value.slice(3)]
      : value.split(/\s+at\s+/)
  const center = point(at ?? "center", box)
  if (!center) return
  const words = splitCss(shape, "space")
  const kind = words.find((word) => word === "circle" || word === "ellipse")
  const extent = words.filter((word) => word !== kind)
  const keyword = extent[0] ?? "farthest-corner"
  const horizontal = [Math.abs(center.x), Math.abs(box.width - center.x)]
  const vertical = [Math.abs(center.y), Math.abs(box.height - center.y)]
  let rx: number | undefined, ry: number | undefined
  if (extent.length <= 1 && /^(closest|farthest)-(side|corner)$/.test(keyword)) {
    const pick = keyword.startsWith("closest") ? Math.min : Math.max
    rx = pick(...horizontal)
    ry = pick(...vertical)
    if (kind === "circle") {
      rx = ry = keyword.endsWith("corner") ? Math.hypot(rx, ry) : pick(rx, ry)
    } else if (keyword.endsWith("corner")) {
      rx *= Math.SQRT2
      ry *= Math.SQRT2
    }
  } else if (extent.length <= 2) {
    rx = length(extent[0], box.width)
    ry = extent.length === 2 ? length(extent[1], box.height) : rx
  }
  return rx !== undefined && ry !== undefined && rx > 0 && ry > 0 ? { center, rx, ry } : undefined
}

function gradientStops(
  args: string[],
  extent: number,
  angular: boolean,
  parseColor: typeof cssColor
): Array<{ color: CanvasRgba; position: number }> | undefined {
  const stops: Array<{ color: CanvasRgba; position?: number }> = []
  for (const arg of args) {
    const [value, ...positions] = splitCss(arg, "space")
    const color = value ? parseColor(value) : undefined
    if (!color || positions.length > 2) return
    for (const raw of positions.length ? positions : [""]) {
      const position = !raw
        ? undefined
        : angular && !raw.endsWith("%")
          ? (angle(raw) ?? NaN) / 360
          : (length(raw, extent) ?? NaN) / extent
      if (position !== undefined && !Number.isFinite(position)) return
      stops.push({ color, position })
      if (stops.length > CANVAS_MAX_GRADIENT_STOPS) return
    }
  }
  if (stops.length < 2) return
  stops[0].position ??= 0
  stops[stops.length - 1].position ??= 1
  let previous = 0
  for (let index = 1; index < stops.length; index++) {
    if (stops[index].position === undefined) continue
    const start = stops[previous].position!
    const end = Math.max(start, stops[index].position!)
    for (let gap = previous + 1; gap <= index; gap++) {
      stops[gap].position = start + ((end - start) * (gap - previous)) / (index - previous)
    }
    previous = index
  }
  return stops as CanvasGradientStop[]
}

export function parseCssGradient(
  value: string,
  { width, height }: Size,
  parseColor = cssColor
): CssGradient | undefined {
  const match = value.trim().match(/^(linear|radial|conic)-gradient\(([\s\S]*)\)$/i)
  if (!match || !Number.isFinite(width * height) || width <= 0 || height <= 0) return
  const args = splitCss(match[2], "comma")
  if (args.length < 2) return
  const start = splitCss(args[0], "space")[0]
  const prelude = start && parseColor(start) ? "" : args.shift()!.toLowerCase()
  const kind = match[1].toLowerCase()
  let type: CanvasGradientType,
    gradientTransform: CanvasGradientTransform,
    extent = 1
  if (kind === "linear") {
    const d = linearDirection(prelude || "180deg", { width, height })
    if (!d) return
    extent = Math.abs(width * d.x) + Math.abs(height * d.y)
    type = "GRADIENT_LINEAR"
    gradientTransform = {
      m00: (d.x * width) / extent,
      m01: (d.y * height) / extent,
      m02: (1 - (d.x * width + d.y * height) / extent) / 2,
      m10: (-d.y * width) / extent,
      m11: (d.x * height) / extent,
      m12: 0.5
    }
  } else if (kind === "radial") {
    const geometry = radialGeometry(prelude, { width, height })
    if (!geometry) return
    const { center, rx, ry } = geometry
    extent = rx
    type = "GRADIENT_RADIAL"
    gradientTransform = {
      m00: width / (2 * rx),
      m01: 0,
      m02: 0.5 - center.x / (2 * rx),
      m10: 0,
      m11: height / (2 * ry),
      m12: 0.5 - center.y / (2 * ry)
    }
  } else {
    const parts = prelude ? prelude.match(/^(?:from\s+(\S+)\s*)?(?:at\s+(.+))?$/) : []
    if (!parts) return
    const amount = angle(parts[1] ?? "0deg")
    const center = point(parts[2] ?? "center", { width, height })
    if (amount === undefined || !center) return
    const radians = ((amount - 90) * Math.PI) / 180
    const scale = Math.max(width, height)
    const c = Math.cos(radians) / scale,
      s = Math.sin(radians) / scale
    gradientTransform = {
      m00: c * width,
      m01: s * height,
      m02: 0.5 - c * center.x - s * center.y,
      m10: -s * width,
      m11: c * height,
      m12: 0.5 + s * center.x - c * center.y
    }
    type = "GRADIENT_ANGULAR"
  }
  const stops = gradientStops(args, extent, kind === "conic", parseColor)
  if (!stops) return
  // Preserve CSS gradients whose linear coordinates extend outside the nominal box.
  if (kind === "linear") {
    const first = Math.min(0, stops[0].position)
    const range = Math.max(1, stops[stops.length - 1].position) - first
    gradientTransform.m00 /= range
    gradientTransform.m01 /= range
    gradientTransform.m02 = (gradientTransform.m02 - first) / range
    for (const stop of stops) stop.position = (stop.position - first) / range
  } else if (kind === "radial") {
    const range = Math.max(1, stops[stops.length - 1].position)
    gradientTransform.m00 /= range
    gradientTransform.m11 /= range
    gradientTransform.m02 = 0.5 + (gradientTransform.m02 - 0.5) / range
    gradientTransform.m12 = 0.5 + (gradientTransform.m12 - 0.5) / range
    for (const stop of stops) stop.position = clamp(stop.position / range)
  } else {
    for (const stop of stops) stop.position = clamp(stop.position)
  }
  return isCanvasGradientTransform(gradientTransform)
    ? { type, gradientStops: stops, gradientTransform }
    : undefined
}

export function gradientHex(color: CanvasRgba) {
  return (
    "#" +
    [color.r, color.g, color.b]
      .map((channel) =>
        Math.round(clamp(channel) * 255)
          .toString(16)
          .padStart(2, "0")
      )
      .join("")
  )
}

/** Native CSS only for transforms equivalent in this node's physical box. */
export function cssGradient(
  paint: CssGradient & { opacity?: number },
  box: Size
): string | undefined {
  if (!(box.width > 0 && box.height > 0)) return
  const t = paint.gradientTransform
  const stops = (start = 0, scale = 1) =>
    paint.gradientStops
      .map(
        ({ color, position }) =>
          `${rgbaCss(color, paint.opacity)} ${+((start + scale * position) * 100).toFixed(5)}%`
      )
      .join(", ")
  if (paint.type === "GRADIENT_LINEAR") {
    const x = t.m00 / box.width,
      y = t.m01 / box.height
    const cssSpan = Math.abs(t.m00) + Math.abs(t.m01)
    if (!cssSpan) return
    const minimum = Math.min(t.m00, 0) + Math.min(t.m01, 0) + t.m02
    return `linear-gradient(${+((Math.atan2(x, -y) * 180) / Math.PI).toFixed(5)}deg, ${stops(-minimum / cssSpan, 1 / cssSpan)})`
  }
  const det = t.m00 * t.m11 - t.m01 * t.m10
  if (!det) return
  const cx = ((0.5 - t.m02) * t.m11 - (0.5 - t.m12) * t.m01) / det
  const cy = (t.m00 * (0.5 - t.m12) - t.m10 * (0.5 - t.m02)) / det
  const at = `${+(cx * 100).toFixed(5)}% ${+(cy * 100).toFixed(5)}%`
  if (paint.type === "GRADIENT_RADIAL" && Math.abs(t.m01) < 1e-7 && Math.abs(t.m10) < 1e-7)
    return `radial-gradient(ellipse ${+(box.width / 2 / Math.abs(t.m00)).toFixed(5)}px ${+(box.height / 2 / Math.abs(t.m11)).toFixed(5)}px at ${at}, ${stops()})`
  if (paint.type === "GRADIENT_ANGULAR" && det > 0) {
    const x = t.m00 / box.width,
      y = t.m01 / box.height
    const u = t.m10 / box.width,
      v = t.m11 / box.height
    const tol = Math.hypot(x, y) * 1e-5
    if (Math.abs(x - v) < tol && Math.abs(y + u) < tol)
      return `conic-gradient(from ${+(90 + (Math.atan2(y, x) * 180) / Math.PI).toFixed(5)}deg at ${at}, ${stops()})`
  }
  return undefined
}
