import type { CanvasBounds } from "../../../../shared/design-canvas"
import { splitCss } from "../../../../shared/design-css-gradient"

type Size = Pick<CanvasBounds, "width" | "height">
type Paint = { imageScaleMode: "FILL" | "FIT" | "CROP" | "TILE"; scale?: number;
  imageTransform?: { m00: number; m01: number; m02: number; m10: number; m11: number; m12: number } }

function cssLength(value: string | undefined, extent: number) {
  const expression = value?.match(/^calc\((-?[\d.]+)%\s*([+-])\s*([\d.]+)px\)$/)
  if (expression) return Number(expression[1]) * extent / 100 + (expression[2] === "-" ? -1 : 1) * Number(expression[3])
  if (value?.endsWith("%")) return parseFloat(value) * extent / 100
  if (value?.endsWith("px") || value === "0") return parseFloat(value)
  return undefined
}

function position(value: string, available: Size, fallback: string): [number, number] | undefined {
  const parts = splitCss(value || fallback, "space")
  if (parts.length > 2) {
    const offsets: Partial<Record<"x" | "y", number>> = {}
    for (let i = 0; i < parts.length; i++) {
      const side = parts[i]
      const axis = /^(left|right)$/.test(side) ? "x" : /^(top|bottom)$/.test(side) ? "y" : undefined
      if (!axis || offsets[axis] !== undefined) return
      const extent = axis === "x" ? available.width : available.height
      const offset = cssLength(parts[i + 1], extent)
      offsets[axis] = /^(right|bottom)$/.test(side) ? extent - (offset ?? 0) : offset ?? 0
      if (offset !== undefined) i++
    }
    return [offsets.x ?? available.width / 2, offsets.y ?? available.height / 2]
  }
  if (/^(top|bottom)$/.test(parts[0]) || /^(left|right)$/.test(parts[1])) parts.reverse()
  if (parts.length === 1 && /^(top|bottom)$/.test(parts[0])) parts.unshift("center")
  const component = (part: string | undefined, extent: number) => part === "left" || part === "top" ? 0
    : part === "right" || part === "bottom" ? extent : part === "center" || !part ? extent / 2 : cssLength(part, extent)
  const x = component(parts[0], available.width), y = component(parts[1], available.height)
  return x === undefined || y === undefined ? undefined : [x, y]
}

function renderSize(size: string, area: Size, intrinsic: Size, object: boolean): Size | undefined {
  const scales = [area.width / intrinsic.width, area.height / intrinsic.height]
  if (["contain", "cover", "scale-down"].includes(size)) {
    const scale = size === "cover" ? Math.max(...scales) : Math.min(...scales, size === "scale-down" ? 1 : Infinity)
    return { width: intrinsic.width * scale, height: intrinsic.height * scale }
  }
  if (object) return size === "none" ? intrinsic : area
  const [w = "auto", h = "auto"] = splitCss(size, "space")
  const width = cssLength(w, area.width), height = cssLength(h, area.height)
  if ((w !== "auto" && width === undefined) || (h !== "auto" && height === undefined)) return
  return { width: width ?? (height === undefined ? intrinsic.width : height * intrinsic.width / intrinsic.height),
    height: height ?? (width === undefined ? intrinsic.height : width * intrinsic.height / intrinsic.width) }
}

function intersect(a: CanvasBounds, b: CanvasBounds): CanvasBounds {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y)
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y }
}

export function planDomImage(options: {
  area: CanvasBounds; clip: CanvasBounds; intrinsic: Size; size: string; position: string; repeat?: string; object?: boolean
}): { bounds: CanvasBounds; clip?: CanvasBounds; paint: Paint; approximated?: boolean } | undefined {
  const { area, clip, intrinsic, size, repeat = "no-repeat", object = false } = options
  if ([area.width, area.height, intrinsic.width, intrinsic.height].some(n => !Number.isFinite(n) || n <= 0)) return
  const rendered = renderSize(size, area, intrinsic, object)
  if (!rendered || ![rendered.width, rendered.height].every(value => value > 0 && value <= 100_000)) return
  const offset = position(options.position, { width: area.width - rendered.width, height: area.height - rendered.height }, object ? "50% 50%" : "0% 0%")
  if (!offset || !offset.every(Number.isFinite)) return
  const x = area.x + offset[0], y = area.y + offset[1]
  const repeatX = /^(repeat|repeat-x|repeat no-repeat|repeat repeat)$/.test(repeat)
  const repeatY = /^(repeat|repeat-y|no-repeat repeat|repeat repeat)$/.test(repeat)
  if (repeatX || repeatY) {
    const scale = rendered.width / intrinsic.width
    const bounds = intersect(clip, { x: repeatX ? clip.x : x, y: repeatY ? clip.y : y,
      width: repeatX ? clip.width : rendered.width, height: repeatY ? clip.height : rendered.height })
    if (bounds.width <= 0 || bounds.height <= 0) return
    const tileHeight = intrinsic.height * scale
    const origin = (edge: number, start: number, period: number) => start + Math.floor((edge - start + 0.001) / period) * period
    const left = origin(bounds.x, x, rendered.width)
    const top = origin(bounds.y, y, tileHeight)
    const phase = Math.abs(bounds.x - left) > 0.01 || Math.abs(bounds.y - top) > 0.01
    return { bounds: phase ? { x: left, y: top, width: bounds.x + bounds.width - left, height: bounds.y + bounds.height - top } : bounds,
      clip: phase ? bounds : undefined, paint: { imageScaleMode: "TILE", scale },
      approximated: Math.abs(scale - rendered.height / intrinsic.height) > 0.001 }
  }
  const bounds = intersect(clip, { x, y, ...rendered })
  if (bounds.width <= 0 || bounds.height <= 0) return
  const approx = repeat !== "no-repeat" && repeat !== "no-repeat no-repeat"
  const same = area.x === clip.x && area.y === clip.y && area.width === clip.width && area.height === clip.height
  const centered = Math.abs(x - (area.x + (area.width - rendered.width) / 2)) < 0.001 &&
    Math.abs(y - (area.y + (area.height - rendered.height) / 2)) < 0.001
  if (same && centered && (size === "contain" || size === "cover"))
    return { bounds: clip, paint: { imageScaleMode: size === "contain" ? "FIT" : "FILL" }, approximated: approx }
  return { bounds, paint: { imageScaleMode: "CROP", imageTransform: { m00: bounds.width / rendered.width,
    m01: 0, m02: (bounds.x - x) / rendered.width, m10: 0, m11: bounds.height / rendered.height, m12: (bounds.y - y) / rendered.height } },
    approximated: approx }
}
