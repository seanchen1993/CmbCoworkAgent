import { SceneGraph, type Fill, type SceneNode } from "@open-pencil/scene-graph"
import { headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import { isCanvasGradientType } from "../../../../src/shared/design-canvas-paint"
import { cssGradient, rgbaCss } from "../../../../src/shared/design-css-gradient"
import type { Diagnostic } from "../../../../src/shared/design-codegen"
import type { ExportAssets } from "./source-assets"

type TextPaint = { start: number; end: number; css: Record<string, string> }
type PaintStyle = { css: Record<string, string>; runs?: TextPaint[] }
const registry = Symbol.for("cmb-design-canvas.codegen-paints")
const target = globalThis as typeof globalThis & { [registry]?: WeakMap<SceneNode, PaintStyle> }
const styles = (target[registry] ??= new WeakMap())

const isGradient = (fill: Fill) => fill.visible && isCanvasGradientType(fill.type)
function gradientCss(fill: Fill, node: SceneNode) {
  if (
    !isGradient(fill) ||
    !isCanvasGradientType(fill.type) ||
    !fill.gradientStops ||
    !fill.gradientTransform
  )
    return
  return cssGradient(
    {
      type: fill.type,
      gradientStops: fill.gradientStops,
      gradientTransform: fill.gradientTransform,
      opacity: fill.opacity
    },
    node
  )
}

export function needsGradientRaster(node: SceneNode) {
  const gradients = [
    ...node.fills,
    ...node.strokes,
    ...(node.vectorNetwork?.regions.flatMap((region) => region.fills ?? []) ?? [])
  ].filter(isGradient)
  return (
    gradients.some(
      (fill) => fill.type === "GRADIENT_ANGULAR" || fill.type === "GRADIENT_DIAMOND"
    ) ||
    (node.strokes.some(isGradient) &&
      (node.dashPattern.length > 0 || node.strokes.some((stroke) => stroke.dashPattern?.length)))
  )
}

function background(fills: readonly Fill[], node: SceneNode): Record<string, string> | undefined {
  const images: string[] = []
  const blends: string[] = []
  for (const fill of [...fills].reverse()) {
    if (!fill.visible) continue
    const value =
      fill.type === "SOLID" ? rgbaCss(fill.color, fill.opacity) : gradientCss(fill, node)
    if (!value) return undefined
    images.push(fill.type === "SOLID" ? `linear-gradient(${value}, ${value})` : value)
    blends.push((fill.blendMode ?? "NORMAL").toLowerCase().replaceAll("_", "-"))
  }
  if (!images.length) return undefined
  return {
    "background-image": images.join(", "),
    "background-blend-mode": blends.some((value) => value !== "normal")
      ? blends.join(", ")
      : "normal"
  }
}

function cleanStroke(node: SceneNode): Record<string, string> | undefined {
  const strokes = node.strokes.filter((stroke) => stroke.visible)
  if (
    strokes.length !== 1 ||
    !["FRAME", "RECTANGLE", "ROUNDED_RECTANGLE", "COMPONENT"].includes(node.type) ||
    node.cornerRadius ||
    node.independentCorners ||
    node.independentStrokeWeights ||
    node.dashPattern.length ||
    strokes[0].dashPattern?.length ||
    strokes[0].align !== "INSIDE"
  )
    return undefined
  const stroke = strokes[0]
  const css = gradientCss(stroke, node)
  if (!css) return undefined
  return { border: `${stroke.weight}px solid transparent`, "border-image": `${css} 1` }
}

function textPaint(fill: Record<string, string>, node: SceneNode) {
  return {
    ...fill,
    "background-size": `${node.width}px ${node.height}px`,
    "background-repeat": "no-repeat",
    "background-clip": "text",
    "-webkit-background-clip": "text",
    color: "transparent",
    "-webkit-text-fill-color": "transparent"
  }
}

export function projectNativeGradientCss(node: SceneNode) {
  const hasFill = node.fills.some(isGradient)
  const fill = hasFill ? background(node.fills, node) : undefined
  const stroke = cleanStroke(node)
  const css = { ...(fill && (node.type === "TEXT" ? textPaint(fill, node) : fill)), ...stroke }
  const runs = node.styleRuns.flatMap((run) => {
    if (!run.style.fills?.some(isGradient)) return []
    const css = background(run.style.fills, node)
    return css ? [{ start: run.start, end: run.start + run.length, css: textPaint(css, node) }] : []
  })
  const needsFill = hasFill && !fill
  const needsStroke = node.strokes.some(isGradient) && !stroke
  const result = { css, runs, needsFill, needsStroke }
  if (Object.keys(css).length || runs.length) styles.set(node, { css, runs })
  return result
}

async function rasterImage(
  assets: ExportAssets,
  graph: SceneGraph,
  node: SceneNode,
  fills: Fill[],
  strokes: SceneNode["strokes"]
): Promise<string> {
  const local = new SceneGraph()
  local.images = graph.images
  local.documentColorSpace = graph.documentColorSpace
  const page = local.getPages()[0]
  const shape = local.createNode(
    node.type === "ELLIPSE" && strokes.length ? "ELLIPSE" : "RECTANGLE",
    page.id,
    {
      width: node.width,
      height: node.height,
      fills,
      strokes,
      dashPattern: node.dashPattern,
      cornerRadius: strokes.length ? node.cornerRadius : 0,
      independentCorners: strokes.length > 0 && node.independentCorners,
      topLeftRadius: node.topLeftRadius,
      topRightRadius: node.topRightRadius,
      bottomLeftRadius: node.bottomLeftRadius,
      bottomRightRadius: node.bottomRightRadius,
      independentStrokeWeights: node.independentStrokeWeights,
      borderTopWeight: node.borderTopWeight,
      borderRightWeight: node.borderRightWeight,
      borderBottomWeight: node.borderBottomWeight,
      borderLeftWeight: node.borderLeftWeight
    }
  )
  const scale = Math.min(1, 1400 / Math.max(node.width, node.height, 1))
  const png = await headlessRenderNodes(local, page.id, [shape.id], {
    format: "PNG",
    scale,
    useAbsoluteBounds: true
  })
  if (!png) throw new Error("No paint raster output")
  await assets.add(png, "image/png")
  const chunks: string[] = []
  for (let index = 0; index < png.length; index += 0x4000)
    chunks.push(String.fromCharCode(...png.subarray(index, index + 0x4000)))
  return `url("data:image/png;base64,${btoa(chunks.join(""))}")`
}

export async function projectGradientRaster(
  graph: SceneGraph,
  node: SceneNode,
  assets: ExportAssets,
  diagnostics: Diagnostic[]
) {
  const style = projectNativeGradientCss(node)
  const { css, runs } = style
  const report = (ok: boolean, field: string) =>
    diagnostics.push({
      code: ok ? "GRADIENT_PAINT_RASTERIZED" : "GRADIENT_PAINT_EXPORT_FAILED",
      nodeId: node.id,
      severity: "warning",
      message: ok
        ? `Rendered ${field} as a PNG paint layer`
        : `Could not render ${field} as a paint layer`
    })
  if (style.needsFill || style.needsStroke) {
    try {
      const image = await rasterImage(
        assets,
        graph,
        node,
        node.fills,
        style.needsStroke ? node.strokes : []
      )
      const fallback = {
        "background-image": image,
        "background-size": "100% 100%",
        "background-repeat": "no-repeat",
        "background-blend-mode": "normal",
        "background-color": "transparent"
      }
      Object.assign(css, node.type === "TEXT" ? textPaint(fallback, node) : fallback)
      if (style.needsStroke)
        Object.assign(css, { "border-color": "transparent", "border-image": "none" })
      report(true, style.needsStroke ? "gradient border" : "gradient fill")
    } catch {
      report(false, "gradient fill or border")
    }
  }
  if (node.type === "TEXT") {
    for (const run of node.styleRuns) {
      const fills = run.style.fills
      if (!fills?.some(isGradient) || runs.some((candidate) => candidate.start === run.start))
        continue
      try {
        const image = await rasterImage(assets, graph, node, fills, [])
        runs.push({
          start: run.start,
          end: run.start + run.length,
          css: textPaint({ "background-image": image }, node)
        })
        report(true, "rich-text gradient")
      } catch {
        report(false, "rich-text gradient")
      }
    }
  }
  if (Object.keys(css).length || runs.length) styles.set(node, { css, runs })
}
