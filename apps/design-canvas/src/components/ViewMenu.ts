import { defineComponent, h, ref, type PropType } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { GuideControls } from "./GuideControls"
import { canvasViewMenuLabels } from "../canvas-menu-labels"

export function viewToggleLabel(key: "showRulers" | "showPixelGrid" | "showSizeLabels" | "showMinimap" | "showOutline"): string {
  return canvasViewMenuLabels[key]
}

export const ViewMenu = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const open = ref(false)
    const keys = ["showRulers", "showPixelGrid", "showSizeLabels", "showMinimap", "showOutline"] as const
    return () => {
      void props.adapter.ui.version
      const { adapter } = props
      const measurement = adapter.view.measurementMode !== "off"
      return h("div", { class: ["canvas-view-menu", open.value && "is-open"] }, [
        h("button", { type: "button", class: "pixso-tool-button", title: "视图", "aria-label": "视图", "aria-haspopup": "menu", "aria-expanded": open.value, onClick: () => { open.value = !open.value } }, "视图"),
        open.value ? h("div", { class: "canvas-view-popover", role: "menu" }, [
          ...keys.map((key) => h("label", { class: "view-menu-toggle", key }, [h("input", { type: "checkbox", checked: adapter.view[key], onChange: (event: Event) => adapter.setViewSetting(key, (event.target as HTMLInputElement).checked) }), viewToggleLabel(key)])),
          h("p", { class: ["measurement-hint", measurement && "active"] }, measurement ? "Alt/Option 测量模式已开启" : "按住 Alt/Option 可测量间距"),
          h(GuideControls, { adapter })
        ]) : null
      ])
    }
  }
})
