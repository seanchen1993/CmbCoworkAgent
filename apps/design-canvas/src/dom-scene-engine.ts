import { SceneGraph, type SceneNode } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { computeLayout } from "@open-pencil/core/layout"
import { createSVGNodes } from "@open-pencil/core/io/formats/svg"
import {
  compileDomToScene,
  DOM_SCENE_LIMITS,
  type DomSceneEngine
} from "../../../src/main/services/design/canvas/dom-to-scene"
import { exportSceneJson, loadSceneJson } from "./scene-json"

let colorContext: OffscreenCanvasRenderingContext2D | null | undefined

export const domSceneEngine: DomSceneEngine = {
  parseColor(value) {
    if (typeof OffscreenCanvas === "undefined" || typeof CSS === "undefined" ||
        value.length > 256 || !CSS.supports("color", value)) return
    const context = colorContext ??= new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })
    if (!context) return
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = "#00000000"
    context.fillStyle = value
    context.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
    return { r: r / 255, g: g / 255, b: b / 255, a: a / 255 }
  },
  create(title) {
    let sequence = 0
    const graph = new SceneGraph(() => "dom_node_" + sequence++)
    const page = graph.getPages()[0]
    graph.updateNode(page.id, { name: title })
    return {
      pageId: page.id,
      create: (type, parent, props) =>
        graph.createNode(type, parent, props as Partial<SceneNode>).id,
      get(id) {
        const { x, y, width, height } = graph.getNode(id)!
        return { x, y, width, height }
      },
      update: (id, props) => {
        graph.updateNode(id, props as Partial<SceneNode>)
      },
      layout: (id) => computeLayout(graph, id),
      svg(parent, source, bounds) {
        if (
          (source.match(/</g)?.length ?? 0) > 500 ||
          /<!|\bon[\w:-]+\s*=|\b(?:href|style)\s*=|(?:url\s*\((?!#[\w.-]{1,128}\)))/i.test(source) ||
          [...source.matchAll(/<\/?([\w:-]+)/g)].some(
            ([, tag]) => !/^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|defs|linearGradient|radialGradient|stop)$/.test(tag)
          )
        )
          return
        const definitions = new Set([...source.matchAll(/<(?:linearGradient|radialGradient)\b[^>]*\bid\s*=\s*["']([\w.-]{1,128})["']/g)]
          .map(match => match[1]))
        if ([...source.matchAll(/url\(#([\w.-]{1,128})\)/gi)].some(match => !definitions.has(match[1]))) return
        try {
          const node = createSVGNodes(graph, parent, source, { x: bounds.x, y: bounds.y })
          if (!node) return
          if (
            graph.nodes.size > DOM_SCENE_LIMITS.nodes ||
            Math.abs(node.width - bounds.width) > 2 ||
            Math.abs(node.height - bounds.height) > 2
          ) {
            graph.deleteNode(node.id)
            return
          }
          graph.updateNode(node.id, { fills: [], clipsContent: false })
          return node.id
        } catch {
          return
        }
      },
      image: (asset) => {
        graph.images.set(asset.hash, asset.bytes)
      },
      serialize: () => JSON.parse(exportSceneJson(graph, page.id, 0))
    }
  },
  validate(scene) {
    loadSceneJson(JSON.stringify(scene))
  },
  occupied(scene) {
    const { graph, pageId } = loadSceneJson(JSON.stringify(scene))
    return graph.getChildren(pageId).map((node) => getAxisAlignedWorldBounds(node, graph))
  }
}
export { compileDomToScene }
