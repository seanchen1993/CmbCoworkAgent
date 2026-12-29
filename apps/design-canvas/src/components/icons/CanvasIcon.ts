import { defineComponent, h, type PropType } from "vue"
import { canvasIconRegistry, type CanvasIconName, type CanvasIconPart } from "./canvas-icon-registry"

export const CanvasIcon = defineComponent({
  name: "CanvasIcon",
  inheritAttrs: false,
  props: {
    name: { type: String as PropType<CanvasIconName>, required: true },
    size: { type: [String, Number] as PropType<string | number>, default: 16 },
    strokeWidth: { type: [String, Number] as PropType<string | number>, default: 1.5 },
    title: String
  },
  setup(props, { attrs }) {
    return () => {
      const definition = canvasIconRegistry[props.name]
      const parts: readonly CanvasIconPart[] = typeof definition === "string" ? [{ d: definition }] : definition
      return h("svg", {
      ...attrs,
      width: props.size,
      height: props.size,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": props.strokeWidth,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": props.title ? undefined : attrs["aria-hidden"] ?? "true",
      role: props.title ? "img" : attrs.role
      }, [
        props.title ? h("title", props.title) : null,
        ...parts.map((part, index) => h("path", {
          key: index,
          d: part.d,
          fill: part.fill ?? "none",
          "fill-opacity": part.fillOpacity,
          stroke: part.stroke ?? "currentColor",
          "stroke-width": part.strokeWidth ?? props.strokeWidth,
          "fill-rule": part.fillRule
        }))
      ])
    }
  }
})
