import { defineComponent, h, type PropType } from "vue"
import type { ConstraintType } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"
import { CanvasIcon } from "../icons/CanvasIcon"

const choices: Array<[ConstraintType, string, "constraintLeft" | "constraintCenter" | "constraintRight" | "constraintStretch" | "constraintScale"]> = [
  ["MIN", "左", "constraintLeft"], ["CENTER", "居中", "constraintCenter"], ["MAX", "右", "constraintRight"], ["STRETCH", "左右", "constraintStretch"], ["SCALE", "缩放", "constraintScale"]
]
const verticalChoices: Array<[ConstraintType, string]> = [["MIN", "顶"], ["CENTER", "居中"], ["MAX", "底"], ["STRETCH", "上下"], ["SCALE", "缩放"]]
export function constraintLabel(axis: "horizontal" | "vertical", value: ConstraintType): string {
  return (axis === "horizontal" ? choices : verticalChoices).find(([current]) => current === value)?.[1] ?? "缩放"
}

export const ConstraintsDiagram = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    nodeId: { type: String, required: true },
    horizontal: { type: String as PropType<ConstraintType>, required: true },
    vertical: { type: String as PropType<ConstraintType>, required: true },
    disabled: Boolean
  },
  setup(props) {
    const set = (axis: "horizontal" | "vertical", value: ConstraintType) => {
      if (props.disabled) return
      props.adapter.runEdit(axis === "horizontal" ? "水平约束" : "垂直约束", () => props.adapter.editor.graph.updateNode(props.nodeId, axis === "horizontal" ? { horizontalConstraint: value } : { verticalConstraint: value }))
    }
    const cycle = (axis: "horizontal" | "vertical") => {
      const values: ConstraintType[] = ["MIN", "CENTER", "MAX", "STRETCH", "SCALE"]
      const current = axis === "horizontal" ? props.horizontal : props.vertical
      set(axis, values[(values.indexOf(current) + 1) % values.length])
    }
    return () => h("div", { class: "inspector-constraints" }, [
      h("div", { class: "inspector-constraint-diagram", role: "group", "aria-label": "约束定位" }, [
        h("div", { class: ["constraint-crosshair", `h-${props.horizontal.toLowerCase()}`, `v-${props.vertical.toLowerCase()}`] }, [h("button", { type: "button", class: "constraint-crosshair-h", disabled: props.disabled, "aria-label": `切换水平约束 ${constraintLabel("horizontal", props.horizontal)}`, onClick: () => cycle("horizontal") }), h("button", { type: "button", class: "constraint-crosshair-v", disabled: props.disabled, "aria-label": `切换垂直约束 ${constraintLabel("vertical", props.vertical)}`, onClick: () => cycle("vertical") }), h("span", { class: "constraint-crosshair-dot" })]),
        h("div", { class: "constraint-axis-label" }, `水平：${choices.find(([value]) => value === props.horizontal)?.[1] ?? "左"} · 垂直：${verticalChoices.find(([value]) => value === props.vertical)?.[1] ?? "顶"}`)
      ]),
      h("div", { class: "constraint-controls" }, [
        h("label", ["水平", h("select", { value: props.horizontal, disabled: props.disabled, onChange: (event: Event) => set("horizontal", (event.target as HTMLSelectElement).value as ConstraintType) }, choices.map(([value, text]) => h("option", { value }, text)))]),
        h("label", ["垂直", h("select", { value: props.vertical, disabled: props.disabled, onChange: (event: Event) => set("vertical", (event.target as HTMLSelectElement).value as ConstraintType) }, verticalChoices.map(([value, text]) => h("option", { value }, text)))])
      ]),
      h("div", { class: "constraint-icons", "aria-hidden": "true" }, [h(CanvasIcon, { name: "constraintLeft", size: 13 }), h(CanvasIcon, { name: "constraintCenter", size: 13 }), h(CanvasIcon, { name: "constraintRight", size: 13 })])
    ])
  }
})
