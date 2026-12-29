import { SceneGraph, type SceneNode } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds, localTransformFromWorld } from "@open-pencil/scene-graph/coordinate"
import Matrix from "@open-pencil/scene-graph/matrix"
import { computeLayout } from "@open-pencil/core/layout"
import { createSVGNodes } from "@open-pencil/core/io/formats/svg"
import {
  compileDomToScene,
  DOM_SCENE_LIMITS,
  type DomSceneEngine
} from "../../../src/main/services/design/canvas/dom-to-scene"
import { exportSceneBundle, loadSceneJson } from "./scene-json"
import { DOM_LAYOUT_FIELDS } from "../../../src/main/services/design/canvas/dom-layout"
import { isDomVectorSvg } from "../../../src/main/services/design/canvas/dom-svg"
import type { DomTokenReading } from "../../../src/main/services/design/canvas/dom-design-tokens"
import { componentizeDomLayers } from "./dom-scene-components"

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
      create(type, parent, props) {
        if (graph.nodes.size >= DOM_SCENE_LIMITS.sceneNodes) throw new Error("画布节点数量超出限制")
        return graph.createNode(type, parent, props as Partial<SceneNode>).id
      },
      get(id) {
        const { x, y, width, height } = graph.getNode(id)!
        return { x, y, width, height }
      },
      worldBounds: (id) => getAxisAlignedWorldBounds(graph.getNode(id)!, graph),
      snapshotLayout(id) {
        const root = graph.getNode(id)
        if (!root) return []
        const pending = [root]
        const result = []
        while (pending.length) {
          const node = pending.pop()!
          const { x, y, width, height } = node
          result.push({ id: node.id, bounds: { x, y, width, height }, worldBounds: getAxisAlignedWorldBounds(node, graph),
            fields: Object.fromEntries(DOM_LAYOUT_FIELDS.map(key => [key, node[key]])) })
          pending.push(...graph.getChildren(node.id))
        }
        return result
      },
      update: (id, props) => {
        graph.updateNode(id, props as Partial<SceneNode>)
      },
      layout: (id) => computeLayout(graph, id),
      transform(id, transform) {
        const node = graph.getNode(id)!
        const { x, y, rotation, flipX, flipY, originX, originY } = transform
        const local = Matrix.multiply(Matrix.translated(node.x + x, node.y + y),
          Matrix.rotated(rotation * Math.PI / 180, originX, originY), Matrix.scaled(flipX ? -1 : 1, flipY ? -1 : 1, originX, originY))
        const placement = localTransformFromWorld({ ...node, flipX }, local, Matrix.identity())
        if (placement) graph.updateNode(id, placement)
      },
      svg(parent, source, bounds, name) {
        if (!isDomVectorSvg(source)) return
        const before = sequence
        const rollback = () => {
          for (let index = before; index < sequence; index++) {
            const id = `dom_node_${index}`
            if (graph.getNode(id)?.parentId === parent) graph.deleteNode(id)
          }
        }
        try {
          const node = createSVGNodes(graph, parent, source, { x: bounds.x, y: bounds.y })
          if (
            !node || graph.nodes.size > DOM_SCENE_LIMITS.sceneNodes ||
            Math.abs(node.width - bounds.width) > 2 ||
            Math.abs(node.height - bounds.height) > 2
          ) {
            rollback()
            return
          }
          graph.updateNode(node.id, { name: name ?? node.name, fills: [], clipsContent: false })
          return node.id
        } catch {
          rollback()
          return
        }
      },
      image: (asset) => {
        graph.images.set(asset.hash, asset.bytes)
      },
      readTokenFields(id, origins) {
        const node = graph.getNode(id)!
        const readings: DomTokenReading[] = []
        const read = (field: string, kind: DomTokenReading["kind"], value: DomTokenReading["value"] | null) => {
          if (typeof value === "number" ? Number.isFinite(value) && value >= 0 && value <= 4096
            : value && [value.r, value.g, value.b, value.a].every(Number.isFinite))
            readings.push({ nodeId: id, field, kind, value: value!, origin: origins[field] })
        }
        for (const field of ["fills", "strokes"] as const) node[field].forEach((paint, index) => {
          if (paint.type === "SOLID" && paint.visible !== false) read(`${field}/${index}/color`, "color", paint.color)
        })
        if (node.type === "TEXT") read("fontSize", "font-size", node.fontSize)
        if (!node.independentCorners && node.cornerRadius > 0) read("cornerRadius", "radius", node.cornerRadius)
        if (node.layoutMode !== "NONE") {
          for (const field of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const)
            read(field, "spacing", node[field])
          for (const field of node.layoutMode === "GRID" ? ["gridColumnGap", "gridRowGap"] as const
            : ["itemSpacing", "counterAxisSpacing"] as const) read(field, "spacing", node[field])
        }
        return readings
      },
      installTokens(tokens) {
        if (!tokens.length) return { variables: 0, variableBindings: 0 }
        const collection = graph.createCollection("网页设计令牌")
        graph.renameMode(collection.id, collection.defaultModeId, "抓取样式")
        let variableBindings = 0
        for (const token of tokens) {
          const variable = graph.createVariable(token.name, token.kind === "color" ? "COLOR" : "FLOAT", collection.id, token.value)
          variable.description = token.cssName ? `网页 CSS 自定义属性 ${token.cssName}` : "从网页中的重复样式提取"
          if (token.cssName) variable.codeSyntax = { WEB: token.cssName }
          if (token.kind !== "color") variable.unit = "px"
          for (const { nodeId, field } of token.bindings) {
            graph.bindVariable(nodeId, field, variable.id)
            variableBindings++
          }
        }
        return { variables: tokens.length, variableBindings }
      },
      componentize: (name, ids) => componentizeDomLayers(graph, name, ids, DOM_SCENE_LIMITS.sceneNodes),
      serialize: () => {
        const bundle = exportSceneBundle(graph, page.id, 0)
        return { scene: JSON.parse(bundle.json), images: bundle.images }
      }
    }
  },
  validate(bundle) {
    loadSceneJson(JSON.stringify(bundle.scene), new Map(Object.entries(bundle.images)))
  },
  occupied(bundle) {
    const { graph, pageId } = loadSceneJson(
      JSON.stringify(bundle.scene),
      new Map(Object.entries(bundle.images))
    )
    return graph.getChildren(pageId).map((node) => getAxisAlignedWorldBounds(node, graph))
  }
}
export { compileDomToScene }
