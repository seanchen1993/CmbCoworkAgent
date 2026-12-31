import type { CanvasDomSnapshot, DomAsset, DomSnapshotNode } from "../../../src/shared/design-canvas-dom-snapshot"
import { DOM_SCENE_LIMITS } from "../../../src/main/services/design/canvas/dom-to-scene"
import { prepareDomSvgFallbacks } from "../../../src/main/services/design/canvas/dom-svg"
import { domSceneEngine } from "./dom-scene-engine"

const tags = /^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|defs|linearGradient|radialGradient|stop|use|symbol|clipPath|mask|pattern|title|desc)$/
const attributes = /^(id|xmlns|xmlns:xlink|viewBox|preserveAspectRatio|width|height|x|y|cx|cy|r|rx|ry|x1|x2|y1|y2|points|d|fill|stroke|fill-rule|clip-rule|stroke-width|stroke-linecap|stroke-linejoin|stroke-dasharray|stroke-dashoffset|opacity|fill-opacity|stroke-opacity|transform|gradientUnits|gradientTransform|spreadMethod|fx|fy|fr|offset|stop-color|stop-opacity|clip-path|clipPathUnits|mask|maskUnits|maskContentUnits|patternUnits|patternContentUnits|patternTransform|href|xlink:href)$/

function standaloneSvg(source: string, width: number, height: number) {
  if (source.length > DOM_SCENE_LIMITS.svg || /<!|<\?(?!xml\s)/i.test(source)) return
  const doc = new DOMParser().parseFromString(source, "image/svg+xml")
  const root = doc.documentElement
  if (root.localName !== "svg" || root.namespaceURI !== "http://www.w3.org/2000/svg") return
  const elements = [root, ...root.querySelectorAll("*")]
  if (elements.length > 500) return
  for (const element of elements) {
    if (element.namespaceURI !== root.namespaceURI || !tags.test(element.localName)) return
    for (const { name, value } of Array.from(element.attributes)) {
      if (name === "href" || name === "xlink:href") {
        if (!/^#[\w.-]{1,128}$/.test(value)) return
      } else if (name === "xmlns" || name === "xmlns:xlink") {
        if (value !== "http://www.w3.org/2000/svg" && value !== "http://www.w3.org/1999/xlink") return
      } else if (!attributes.test(name) || /[<>\\]|url\s*\(/i.test(value) && !/^url\(#[\w.-]{1,128}\)$/.test(value)) {
        return
      }
    }
  }
  if (!root.hasAttribute("viewBox")) {
    const w = Number.parseFloat(root.getAttribute("width") ?? "")
    const h = Number.parseFloat(root.getAttribute("height") ?? "")
    if (w > 0 && h > 0) root.setAttribute("viewBox", `0 0 ${w} ${h}`)
  }
  root.setAttribute("width", String(width))
  root.setAttribute("height", String(height))
  return new XMLSerializer().serializeToString(root)
}

export async function rasterizeDomSvgFallbacks(snapshot: CanvasDomSnapshot, assets: Record<string, DomAsset>) {
  let bytes = Object.values(assets).reduce((total, asset) => total + asset.bytes.length, 0)
  async function raster(source: string, node: DomSnapshotNode) {
    if (bytes >= DOM_SCENE_LIMITS.captureAssets) return
    const measured = node.intrinsicSize ?? node.layoutBounds ?? node.bounds
    const scale = Math.min(2, 2048 / Math.max(measured.width, measured.height))
    const width = Math.max(1, Math.round(measured.width * scale))
    const height = Math.max(1, Math.round(measured.height * scale))
    const markup = standaloneSvg(source, width, height)
    if (!markup) return
    const url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml" }))
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext("2d")
      if (!context) return
      context.drawImage(img, 0, 0, width, height)
      const blob = await canvas.convertToBlob({ type: "image/png" })
      if (blob.size > DOM_SCENE_LIMITS.asset || bytes + blob.size > DOM_SCENE_LIMITS.captureAssets) return
      const buffer = await blob.arrayBuffer()
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buffer))]
        .map(byte => byte.toString(16).padStart(2, "0")).join("")
      if (!Object.hasOwn(assets, hash)) {
        bytes += blob.size
        assets[hash] = { hash, bytes: new Uint8Array(buffer) }
      }
      return hash
    } catch {
      return undefined
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  await prepareDomSvgFallbacks(snapshot, {
    vector(source, bounds) {
      const probe = domSceneEngine.create("SVG")
      return Boolean(probe.svg(probe.pageId, source, bounds))
    },
    raster
  })
}
