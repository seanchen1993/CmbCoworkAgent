import { computed, defineComponent, h, type PropType } from "vue"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export interface OutlineGeometry { id: string; x: number; y: number; width: number; height: number; rotation?: number }

export function buildOutlineGeometry(graph: SceneGraph, pageId: string): OutlineGeometry[] {
  return [...graph.getAllNodes()].filter((node) => node.id !== pageId && graph.pageOf(node.id) === pageId && node.visible).map((node: SceneNode) => {
    const bounds = getAxisAlignedWorldBounds(node, graph)
    return { id: node.id, x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, rotation: node.rotation }
  }).filter((item) => [item.x, item.y, item.width, item.height].every(Number.isFinite))
}

export const OutlineOverlay = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    return () => {
      void props.adapter.ui.version
      if (!props.adapter.view.showOutline) return null
      const { editor } = props.adapter
      const outlines = buildOutlineGeometry(editor.graph, editor.state.currentPageId)
      const { zoom, panX, panY } = editor.state
      return h("svg", { class: "canvas-outline-overlay", "aria-label": "轮廓视图", "pointer-events": "none" }, outlines.map((item) => h("rect", {
        key: item.id, x: item.x * zoom + panX, y: item.y * zoom + panY, width: Math.max(0, item.width * zoom), height: Math.max(0, item.height * zoom), fill: "none", stroke: "#7b61ff", "stroke-width": 1
      })))
    }
  }
})
