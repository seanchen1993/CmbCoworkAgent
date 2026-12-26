import { defineComponent, h, type VNodeArrayChildren } from "vue"

export function renderCanvasShell(
  props: { layersCollapsed: boolean; propertiesCollapsed: boolean },
  children: VNodeArrayChildren
) {
  return h("div", {
    class: "editor-shell",
    "data-layers-collapsed": String(props.layersCollapsed),
    "data-properties-collapsed": String(props.propertiesCollapsed)
  }, [children, h("div", { class: "canvas-plugin-panel-slot", "data-canvas-plugin-slot": "true", "aria-hidden": "true" })])
}

export const CanvasShell = defineComponent({
  name: "CanvasShell",
  props: {
    layersCollapsed: Boolean,
    propertiesCollapsed: Boolean
  },
  setup(props, { slots }) {
    return () => renderCanvasShell(props, slots.default?.() ?? [])
  }
})
