import { computed, defineComponent, h, ref, type PropType } from "vue"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import type { SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export interface MinimapRect { x: number; y: number; width: number; height: number }

export function projectViewportRect(viewport: MinimapRect, worldBounds: MinimapRect, size: Pick<MinimapRect, "width" | "height">): MinimapRect {
  const scale = Math.min(size.width / Math.max(1, worldBounds.width), size.height / Math.max(1, worldBounds.height))
  return { x: (viewport.x - worldBounds.x) * scale, y: (viewport.y - worldBounds.y) * scale, width: viewport.width * scale, height: viewport.height * scale }
}

export function panForMinimapPoint(point: { x: number; y: number }, worldBounds: MinimapRect, size: Pick<MinimapRect, "width" | "height">, viewportSize: Pick<MinimapRect, "width" | "height">): { x: number; y: number } {
  const scale = Math.min(size.width / Math.max(1, worldBounds.width), size.height / Math.max(1, worldBounds.height))
  const worldX = worldBounds.x + point.x / scale
  const worldY = worldBounds.y + point.y / scale
  return { x: worldX - viewportSize.width / 2, y: worldY - viewportSize.height / 2 }
}

export function minimapWorldBounds(nodes: readonly Pick<SceneNode, "id">[], graph: Parameters<typeof getAxisAlignedWorldBounds>[1]): MinimapRect {
  const rects = nodes.map((node) => getAxisAlignedWorldBounds(node as SceneNode, graph)).filter((rect) => [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite))
  if (!rects.length) return { x: 0, y: 0, width: 1, height: 1 }
  const x = Math.min(...rects.map((rect) => rect.x)), y = Math.min(...rects.map((rect) => rect.y))
  const right = Math.max(...rects.map((rect) => rect.x + rect.width)), bottom = Math.max(...rects.map((rect) => rect.y + rect.height))
  return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) }
}

export const Minimap = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const size = { width: 180, height: 120 }
    const svg = ref<SVGSVGElement>()
    const world = computed(() => {
      void props.adapter.ui.version
      const page = props.adapter.editor.graph.getNode(props.adapter.editor.state.currentPageId)
      const nodes = page?.childIds.map((id) => props.adapter.editor.graph.getNode(id)).filter((node): node is SceneNode => Boolean(node)) ?? []
      return minimapWorldBounds(nodes, props.adapter.editor.graph)
    })
    const viewport = computed(() => {
      const { width, height } = props.adapter.editor.getViewportSize()
      const { panX, panY, zoom } = props.adapter.editor.state
      return projectViewportRect({ x: -panX / zoom, y: -panY / zoom, width: width / zoom, height: height / zoom }, world.value, size)
    })
    const frames = computed(() => {
      void props.adapter.ui.version
      const page = props.adapter.editor.graph.getNode(props.adapter.editor.state.currentPageId)
      return (page?.childIds.map((id) => props.adapter.editor.graph.getNode(id)).filter((node): node is SceneNode => Boolean(node && node.type === "FRAME")) ?? []).map((node) => {
        const bounds = getAxisAlignedWorldBounds(node, props.adapter.editor.graph)
        return projectViewportRect(bounds, world.value, size)
      })
    })
    const pan = (event: PointerEvent) => {
      const element = svg.value
      if (!element) return
      const rect = element.getBoundingClientRect()
      const point = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      const scale = Math.min(size.width / Math.max(1, world.value.width), size.height / Math.max(1, world.value.height))
      const worldX = world.value.x + point.x / scale
      const worldY = world.value.y + point.y / scale
      props.adapter.editor.centerOn(worldX, worldY)
    }
    return () => h("aside", { class: "canvas-minimap", "aria-label": "缩略图" }, [
      h("svg", { ref: svg, width: size.width, height: size.height, viewBox: `0 0 ${size.width} ${size.height}`, onPointerdown: pan }, [
        h("rect", { x: 0, y: 0, width: size.width, height: size.height, fill: "var(--design-ui-surface, #fff)" }),
        ...frames.value.map((frame, index) => h("rect", { key: `frame-${index}`, x: frame.x, y: frame.y, width: frame.width, height: frame.height, fill: "none", stroke: "#aab2c0", "stroke-width": 1 })),
        h("rect", { x: viewport.value.x, y: viewport.value.y, width: viewport.value.width, height: viewport.value.height, fill: "none", stroke: "#6466f1", "stroke-width": 2 })
      ])
    ])
  }
})
