import { defineComponent, h, ref, type PropType } from "vue"
import { replaceSelectionColor, selectionColors, selectionColorsShown } from "@open-pencil/core"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"
import { CanvasIcon } from "../icons/CanvasIcon"
import { colorToHex, hexToColor } from "./inspector-format"
import { applyInstanceSafeNodeChanges, runInspectorEdit } from "./inspector-edit"

export const SelectionColorsEditor = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, ids: { type: Array as PropType<string[]>, required: true }, disabled: Boolean },
  setup(props) {
    const active = ref<number | null>(null)
    const replace = (index: number, raw: string) => {
      const color = hexToColor(raw)
      const source = selectionColors(props.adapter.editor.graph, props.ids)[index]
      if (!color || !source) return
      runInspectorEdit(props.adapter, "替换选区颜色", () => {
        for (const change of replaceSelectionColor(props.adapter.editor.graph, props.ids, source, { color: { ...color, a: 1 }, opacity: source.opacity })) applyInstanceSafeNodeChanges(props.adapter.editor.graph, change.id, change.changes)
      })
    }
    return () => {
      void props.adapter.ui.version
      const colors = selectionColors(props.adapter.editor.graph, props.ids)
      if (!colors.length || !selectionColorsShown(props.adapter.editor.graph, props.ids)) return null
      return h("section", { class: "selection-colors" }, [h("div", { class: "selection-colors-title" }, [h(CanvasIcon, { name: "layers", size: 13 }), h("strong", "选区颜色")]), ...colors.map((item, index) => h("label", { key: index }, [h("span", { class: "selection-color-swatch", style: { background: colorToHex(item.color) } }), h("input", { type: "text", value: active.value === index ? colorToHex(item.color) : colorToHex(item.color), disabled: props.disabled, "aria-label": `选区颜色 ${index + 1}`, onFocus: () => { active.value = index }, onChange: (event: Event) => replace(index, (event.target as HTMLInputElement).value) }), h("small", `×${item.count}`)]))])
    }
  }
})
