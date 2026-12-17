import type { CanvasBounds } from "../../../../shared/design-canvas"
import type { CanvasDomSnapshot, DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"

const vectorTags = /^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|defs|linearGradient|radialGradient|stop)$/
const svgTagLimit = 500

export function isDomVectorSvg(source: string) {
  if (source.length > 128_000 || (source.match(/</g)?.length ?? 0) > svgTagLimit ||
    /<!|\bon[\w:-]+\s*=|\b(?:href|style|clip-path|mask|filter)\s*=|(?:url\s*\((?!#[\w.-]{1,128}\)))/i.test(source) ||
    [...source.matchAll(/\bpreserveAspectRatio\s*=\s*(["'])(.*?)\1/g)].some(([, , value]) => !/^xMidYMid(?: meet)?$/.test(value)) ||
    [...source.matchAll(/<\/?([\w:-]+)/g)].some(([, tag]) => !vectorTags.test(tag))) return false
  const definitions = new Set([...source.matchAll(/<(?:linearGradient|radialGradient)\b[^>]*\bid\s*=\s*["']([\w.-]{1,128})["']/g)]
    .map(match => match[1]))
  return [...source.matchAll(/url\(#([\w.-]{1,128})\)/gi)].every(match => definitions.has(match[1]))
}

const fits = (bounds: CanvasBounds, viewport: { width: number; height: number }) =>
  bounds.width > 0 && bounds.height > 0 && bounds.x >= 0 && bounds.y >= 0 &&
  bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height

export async function prepareDomSvgFallbacks(snapshot: CanvasDomSnapshot, options: {
  vector: (source: string, bounds: CanvasBounds) => boolean;
  raster: (source: string, node: DomSnapshotNode) => Promise<string | undefined>;
}) {
  const pending = snapshot.children.slice().reverse()
  const viewport = snapshot.viewport ?? snapshot.bounds
  let attempts = 0
  while (pending.length && attempts < 16) {
    const node = pending.pop()!
    pending.push(...(node.children ?? []).slice().reverse())
    if (node.kind !== "svg" || node.fallback || !fits(node.bounds, viewport)) continue
    const source = node.rasterSvg ?? node.svg
    if (!source) continue
    if (node.svg && isDomVectorSvg(node.svg) && options.vector(node.svg, node.layoutBounds ?? node.bounds)) continue
    attempts++
    node.fallback = await options.raster(source, node)
  }
}

export function mayCaptureDomPreview(snapshot: CanvasDomSnapshot) {
  return !snapshot.sensitiveRects?.length
}
