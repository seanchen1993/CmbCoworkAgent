import { defineComponent, h, type PropType, type VNodeArrayChildren } from "vue"
import { CanvasIcon } from "../icons/CanvasIcon"
import type { CanvasIconName } from "../icons/canvas-icon-registry"

export const InspectorSection = defineComponent({
  props: {
    title: { type: String, required: true },
    icon: String as PropType<CanvasIconName>,
    add: Function as PropType<(() => void) | undefined>,
    addTitle: { type: String, default: "添加" },
    disabled: Boolean,
    open: { type: Boolean, default: true }
  },
  setup(props, { slots }) {
    return () => h("section", { class: "inspector-section" }, [
      h("div", { class: "inspector-section-header" }, [
        props.icon ? h(CanvasIcon, { name: props.icon, size: 14 }) : null,
        h("h3", props.title),
        props.add ? h("button", { type: "button", class: "inspector-section-add", title: props.addTitle, "aria-label": props.addTitle, disabled: props.disabled, onClick: props.add }, [h(CanvasIcon, { name: "plus", size: 13 }), h("span", { class: "sr-only" }, props.addTitle)]) : null
      ]),
      props.open ? (slots.default?.() as VNodeArrayChildren) : null
    ])
  }
})
