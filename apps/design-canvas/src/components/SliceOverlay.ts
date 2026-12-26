import { computed, defineComponent, h, type PropType } from "vue"
import { parseSliceRegions, hitTestSliceRegion, type SliceRegion } from "./SliceTool"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export function sliceScreenRect(region: SliceRegion, zoom: number, panX: number, panY: number) {
  return { x: region.x * zoom + panX, y: region.y * zoom + panY, width: region.width * zoom, height: region.height * zoom }
}

export const SliceOverlay = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const regions = computed(() => {
      void props.adapter.ui.version
      return parseSliceRegions(props.adapter.editor.graph.getNode(props.adapter.editor.state.currentPageId))
    })
    return () => {
      if (!regions.value.length) return null
      const { zoom, panX, panY } = props.adapter.editor.state
      return h("svg", { class: "canvas-slice-overlay", "aria-label": "切片区域" }, regions.value.map((region) => {
        const rect = sliceScreenRect(region, zoom, panX, panY)
        return h("g", { key: region.id, onClick: () => { if (region.nodeIds[0]) props.adapter.selectLayer(region.nodeIds[0], false) } }, [h("rect", { ...rect, fill: "rgb(90 120 255 / 8%)", stroke: "#5c7cff", "stroke-width": 1 }), h("text", { x: rect.x + 4, y: rect.y + 14, fill: "#3b57c7" }, region.name)])
      }))
    }
  }
})

export { hitTestSliceRegion }
