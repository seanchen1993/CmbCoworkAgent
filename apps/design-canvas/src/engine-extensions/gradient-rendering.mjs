import { isGradientFill } from "@open-pencil/scene-graph/gradient"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { getPageBackgrounds } from "../../figma-api/page-backgrounds.js"
import { applyGradientFill } from "../fills/paint.js"
import { figmaBlendModeToSkia, setPaintBlendMode } from "../blend/modes.js"

const defaultRect = { x: 0, y: 0, width: 1200, height: 800 }
const cachedRects = new WeakMap()
const cachedPaints = new WeakMap()
const cachedKeys = new WeakMap()

function pageRect(graph, page) {
  const stored = page.pluginData.find(
    (entry) => entry.pluginId === "cmb-design-canvas" && entry.key === "page-gradient-rect"
  )
  if (stored) {
    try {
      const rect = JSON.parse(stored.value)
      if (
        [rect.x, rect.y, rect.width, rect.height].every(
          (v) => Number.isFinite(v) && Math.abs(v) <= 1e7
        ) &&
        rect.width > 0 &&
        rect.height > 0
      )
        return rect
    } catch {
      /* Older imports can hold invalid or missing plugin metadata. */
    }
  }
  const cached = cachedRects.get(page)
  if (cached) return cached
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity
  for (const node of graph.getChildren(page.id)) {
    if (!node.visible) continue
    const box = getAxisAlignedWorldBounds(node, graph)
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) continue
    x = Math.min(x, box.x)
    y = Math.min(y, box.y)
    right = Math.max(right, box.x + box.width)
    bottom = Math.max(bottom, box.y + box.height)
  }
  const rect = Number.isFinite(x)
    ? { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) }
    : defaultRect
  cachedRects.set(page, rect)
  return rect
}

function pagePaints(page) {
  const raw = page?.source.fig.rawNodeFields.backgroundPaints
  if (!Array.isArray(raw) || (raw.length <= 1 && !raw.some((fill) => isGradientFill(fill.type))))
    return []
  const cached = cachedPaints.get(raw)
  if (cached) return cached
  const paints = getPageBackgrounds(page).filter((fill) => fill.visible && validPaint(fill))
  cachedPaints.set(raw, paints)
  return paints
}

function validPaint(fill) {
  if (!isGradientFill(fill.type)) return fill.type === "SOLID"
  const m = fill.gradientTransform
  return (
    m &&
    fill.gradientStops?.length >= 2 &&
    fill.gradientStops.length <= 64 &&
    [m.m00, m.m01, m.m02, m.m10, m.m11, m.m12].every(Number.isFinite) &&
    m.m00 * m.m11 !== m.m01 * m.m10 &&
    fill.gradientStops.every(
      (stop) => Number.isFinite(stop.position) && stop.position >= 0 && stop.position <= 1
    )
  )
}

export function pagePaintBounds(graph, pageId) {
  const page = graph?.getNode(pageId)
  if (!pagePaints(page).length) return
  const { x, y, width, height } = pageRect(graph, page)
  return { minX: x, minY: y, maxX: x + width, maxY: y + height }
}

export function pageGradientKey(graph, pageId) {
  const page = graph?.getNode(pageId)
  const paints = pagePaints(page)
  if (!paints.length) return ""
  const rect = pageRect(graph, page)
  const key = JSON.stringify(rect)
  const cached = cachedKeys.get(paints)
  if (cached?.rect === key && cached.pageId === pageId) return cached.value
  const value = JSON.stringify([pageId, key, paints])
  cachedKeys.set(paints, { rect: key, pageId, value })
  return value
}

export function drawPageGradient(r, canvas, graph, pageId) {
  const page = graph?.getNode(pageId)
  const fills = pagePaints(page)
  if (!fills.length) return
  const rect = pageRect(graph, page)
  canvas.save()
  try {
    canvas.translate(rect.x, rect.y)
    for (const fill of fills) {
      const paint = makeRunPaint(r, rect, fill, graph)
      if (!paint) continue
      try {
        canvas.drawPaint(paint)
      } finally {
        paint.delete()
      }
    }
  } finally {
    canvas.restore()
  }
}

export function makeRunPaint(
  r,
  node,
  fill,
  graph = r.images?.memoryGraph ?? { documentColorSpace: "srgb" }
) {
  if (!fill.visible || !validPaint(fill)) return
  const paint = new r.ck.Paint()
  try {
    paint.setAntiAlias(true)
    if (fill.type === "SOLID") {
      const { r, g, b, a } = fill.color
      paint.setColorComponents(r, g, b, a * fill.opacity)
    } else {
      if (!applyGradientFill(r, fill, node, graph, paint)) {
        paint.delete()
        return
      }
      paint.setAlphaf(fill.opacity)
    }
    if (fill.blendMode && fill.blendMode !== "NORMAL") setPaintBlendMode(r, paint, fill.blendMode)
    return paint
  } catch (error) {
    paint.delete()
    throw error
  }
}

export function makeTextRunPaint(r, node, fills) {
  const selected = fills?.filter((fill) => fill.visible && validPaint(fill)) ?? []
  if (selected.length <= 1) return selected[0] && makeRunPaint(r, node, selected[0])
  const { ck } = r
  let composite = ck.Shader.MakeColor(ck.TRANSPARENT, ck.ColorSpace.SRGB)
  const stack = (mode, top) => {
    const next = ck.Shader.MakeBlend(mode, composite, top)
    composite.delete()
    composite = next
  }
  try {
    for (const fill of selected) {
      const mode = figmaBlendModeToSkia(ck, fill.blendMode)
      if (fill.type === "SOLID") {
        const { r, g, b, a } = fill.color
        const shader = ck.Shader.MakeColor(
          ck.Color4f(r, g, b, a * fill.opacity),
          ck.ColorSpace.SRGB
        )
        try {
          stack(mode, shader)
        } finally {
          shader.delete()
        }
      } else {
        const translucent = {
          ...fill,
          gradientStops: fill.gradientStops.map((stop) => ({
            position: stop.position,
            color: { ...stop.color, a: stop.color.a * fill.opacity }
          }))
        }
        // The native builder releases its temporary handle after this callback.
        applyGradientFill(
          r,
          translucent,
          node,
          r.images?.memoryGraph ?? { documentColorSpace: "srgb" },
          { setShader: (shader) => stack(mode, shader) }
        )
      }
    }
    const paint = new ck.Paint()
    paint.setAntiAlias(true)
    paint.setShader(composite)
    return paint
  } finally {
    composite.delete()
  }
}
