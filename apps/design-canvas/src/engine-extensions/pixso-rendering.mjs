import { getWorldMatrix } from "@open-pencil/scene-graph/coordinate"
import { nodeHasRadius } from "@open-pencil/scene-graph/corners"
import { strokeWeightOf } from "@open-pencil/scene-graph/geometry"
import { addStrokeRunToPath, segmentsByVertex, strokeRuns } from "@open-pencil/scene-graph/paths"

export const pixsoTableEdgeKey = "pixso-table-edges"
export const pixsoTableEdgeTolerance = 0.05

// Share paint eligibility with the importer so a later edit can fall back to ordinary fills.
export function tableCellPaint(node) {
  if (
    !["RECTANGLE", "ROUNDED_RECTANGLE", "FRAME", "INSTANCE", "COMPONENT"].includes(node.type) ||
    !node.visible ||
    node.internalOnly ||
    node.isMask ||
    node.opacity !== 1 ||
    (node.blendMode !== "NORMAL" && node.blendMode !== "PASS_THROUGH") ||
    node.rotation !== 0 ||
    node.flipX ||
    node.flipY ||
    !(node.width > 1 && node.height > 1) ||
    nodeHasRadius(node) ||
    node.fillGeometry.length ||
    node.effects.some((effect) => effect.visible) ||
    Object.keys(node.boundVariables).length ||
    node.strokes.some(
      (stroke) => stroke.visible && stroke.opacity > 0 && strokeWeightOf(node, stroke) > 0
    )
  )
    return undefined
  const fills = node.fills.filter((fill) => fill.visible)
  if (fills.length !== 1) return undefined
  const [fill] = fills
  if (
    fill.type !== "SOLID" ||
    fill.opacity !== 1 ||
    fill.color.a !== 1 ||
    (fill.blendMode && fill.blendMode !== "NORMAL")
  )
    return undefined
  const { r, g, b } = fill.color
  return [r, g, b].join(",")
}

export function drawPixsoTableFill(r, canvas, node, graph) {
  const data = node.pluginData.find(
    (entry) => entry.pluginId === "cmb-design-canvas" && entry.key === pixsoTableEdgeKey
  )
  if (!data || data.value.length > 512) return false
  const color = tableCellPaint(node)
  if (!color) return false
  let hint
  try {
    hint = JSON.parse(data.value)
  } catch {
    return false
  }
  const { width, height } = node
  if (hint?.version !== 1 || hint.width !== width || hint.height !== height || hint.color !== color)
    return false
  const edgeOffset = (value) => Number.isFinite(value) && Math.abs(value) <= pixsoTableEdgeTolerance
  const left = edgeOffset(hint.left)
  const right = edgeOffset(hint.right)
  if (!left && !right) return false
  const [a, b, , c, d] = getWorldMatrix(node, graph)
  const [, skewX, , skewY] = canvas.getTotalMatrix()
  if (a !== 1 || d !== 1 || b !== 0 || c !== 0 || skewX !== 0 || skewY !== 0) return false

  const { ck } = r
  const extent = 2 * Math.max(width, height, 1_000_000)
  canvas.save()
  try {
    canvas.clipRect(
      ck.LTRBRect(left ? hint.left : -extent, -extent, right ? width + hint.right : extent, extent),
      ck.ClipOp.Intersect,
      false
    )
    canvas.drawRect(ck.LTRBRect(left ? -extent : 0, 0, right ? extent : width, height), r.fillPaint)
  } finally {
    canvas.restore()
  }
  return true
}

export function strokeTextGlyphs(r, canvas, stroke, path, draw) {
  if (!path) return
  try {
    if (path.isEmpty()) return
    if (stroke.align === "CENTER") {
      draw(path)
      return
    }
    canvas.save()
    try {
      const clip = stroke.align === "INSIDE" ? r.ck.ClipOp.Intersect : r.ck.ClipOp.Difference
      canvas.clipPath(path, clip, true)
      r.strokePaint.setStrokeWidth(stroke.weight * 2)
      draw(path)
    } finally {
      r.strokePaint.setStrokeWidth(stroke.weight)
      canvas.restore()
    }
  } finally {
    path.delete()
  }
}

// The renderer's standard open runs use one paint cap for the entire path.
export function drawOpenVectorWithRoundCaps(r, canvas, node, stroke, color, draw, strokeOptions) {
  const network = node.type === "VECTOR" ? node.vectorNetwork : null
  if (
    !network ||
    network.regions.length ||
    !network.vertices.some((vertex) => vertex.strokeCap === "ROUND")
  )
    return false
  const { vertices, segments } = network
  const incident = segmentsByVertex(segments)
  const base = stroke.cap ?? node.strokeCap
  const endpointCap = (index) =>
    (incident.get(index)?.length === 1 ? vertices[index].strokeCap : undefined) ?? base
  const runs = strokeRuns(segments).map((run) => {
    let end = run.start
    for (const index of run.segments) {
      const segment = segments[index]
      end = segment.start === end ? segment.end : segment.start
    }
    return { run, end, startCap: endpointCap(run.start), endCap: endpointCap(end) }
  })
  const overridden = runs.filter(
    ({ run, startCap, endCap }) =>
      !run.closed &&
      (startCap === "ROUND" || endCap === "ROUND") &&
      (startCap !== base || endCap !== base)
  )
  if (
    !overridden.length ||
    runs.some(
      ({ startCap, endCap }) =>
        !["NONE", "ROUND", "SQUARE"].includes(startCap) ||
        !["NONE", "ROUND", "SQUARE"].includes(endCap)
    )
  )
    return false

  const { ck } = r
  for (const { run, end, startCap, endCap } of runs) {
    const builder = new ck.PathBuilder()
    addStrokeRunToPath(builder, run, segments, vertices)
    const path = builder.detachAndDelete()
    try {
      if (
        run.closed ||
        startCap === endCap ||
        stroke.dashPattern?.length ||
        startCap === "SQUARE" ||
        endCap === "SQUARE"
      ) {
        draw(path, run.closed ? base : startCap === endCap ? startCap : base)
        continue
      }
      const outline = path.makeStroked({ ...strokeOptions, cap: ck.StrokeCap.Butt })
      if (!outline) continue
      const rounded = vertices[startCap === "ROUND" ? run.start : end]
      const tip = new ck.PathBuilder()
      tip.addCircle(rounded.x, rounded.y, stroke.weight / 2)
      const disc = tip.detachAndDelete()
      let united
      try {
        united = ck.Path.MakeFromOp(outline, disc, ck.PathOp.Union)
        r.fillPaint.setColorComponents(color.r, color.g, color.b, color.a)
        r.fillPaint.setAlphaf(stroke.opacity)
        canvas.drawPath(united ?? outline, r.fillPaint)
      } finally {
        united?.delete()
        disc.delete()
        outline.delete()
      }
    } finally {
      path.delete()
    }
  }
  return true
}
