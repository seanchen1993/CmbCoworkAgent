import { defineComponent, h, type PropType } from "vue"
import type { CanvasProperties } from "../../../../src/shared/design-canvas"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

type NumericField =
  | "x"
  | "y"
  | "width"
  | "height"
  | "cornerRadius"
  | "opacity"
  | "strokeWeight"
  | "paddingTop"
  | "paddingRight"
  | "paddingBottom"
  | "paddingLeft"
  | "itemSpacing"
  | "fontSize"
  | "fontWeight"

function hex(color?: { r: number; g: number; b: number }) {
  return color
    ? "#" +
        [color.r, color.g, color.b]
          .map((value) =>
            Math.min(255, Math.max(0, Math.round(value * 255)))
              .toString(16)
              .padStart(2, "0")
          )
          .join("")
    : "#222222"
}

export const PropertiesPanel = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    }
  },
  setup({ adapter }) {
    const { editor, ui } = adapter
    return () => {
      void ui.version
      const id = [...editor.state.selectedIds][0]
      const node = id ? editor.graph.getNode(id) : undefined
      if (!node)
        return h("aside", { class: "editor-sidebar editor-properties", "aria-label": "图层属性" }, [
          h("h2", "属性"),
          h("p", { class: "editor-empty" }, "选择画布中的图层")
        ])
      const disabled = node.locked || ui.saving
      const update = (properties: CanvasProperties) =>
        adapter.mutate([{ type: "update_node", nodeId: node.id, properties }])
      const control = (
        title: string,
        field: keyof CanvasProperties,
        value: string | number,
        type = "text"
      ) =>
        h("label", { key: field }, [
          title,
          h("input", {
            "data-property": field,
            type,
            disabled,
            value,
            step: type === "number" ? "any" : undefined,
            onChange: (event: Event) => {
              const input = event.target as HTMLInputElement
              const next = type === "number" ? input.valueAsNumber : input.value
              if (!(typeof next === "number" && !Number.isFinite(next))) update({ [field]: next })
            }
          })
        ])
      const number = (label: string, field: NumericField) =>
        control(label, field, node[field], "number")
      const select = (
        label: string,
        field: keyof CanvasProperties,
        current: string,
        options: Array<[string, string]>
      ) =>
        h("label", [
          label,
          h(
            "select",
            {
              "data-property": field,
              disabled,
              value: current,
              onChange: (event: Event) =>
                update({ [field]: (event.target as HTMLSelectElement).value })
            },
            options.map(([value, name]) => h("option", { value }, name))
          )
        ])
      return h("aside", { class: "editor-sidebar editor-properties", "aria-label": "图层属性" }, [
        h("h2", node.name),
        h("section", { class: "property-grid" }, [
          number("X", "x"),
          number("Y", "y"),
          number("W", "width"),
          number("H", "height"),
          number("圆角", "cornerRadius"),
          number("不透明度", "opacity"),
          control("填充", "fill", hex(node.fills[0]?.color), "color"),
          control("描边", "stroke", hex(node.strokes[0]?.color), "color"),
          number("描边宽度", "strokeWeight")
        ]),
        node.type === "FRAME"
          ? h("section", [
              h("h3", "Auto Layout"),
              select("方向", "layoutMode", node.layoutWrap === "WRAP" ? "WRAP" : node.layoutMode, [
                ["NONE", "无"],
                ["HORIZONTAL", "横向"],
                ["VERTICAL", "纵向"],
                ["WRAP", "横向换行"]
              ]),
              h("div", { class: "property-grid" }, [
                number("间距", "itemSpacing"),
                number("上", "paddingTop"),
                number("右", "paddingRight"),
                number("下", "paddingBottom"),
                number("左", "paddingLeft")
              ])
            ])
          : null,
        node.type === "TEXT"
          ? h("section", [
              h("h3", "排版"),
              control("文字", "text", node.text),
              control("字体", "fontFamily", node.fontFamily),
              h("div", { class: "property-grid" }, [
                number("字号", "fontSize"),
                number("字重", "fontWeight")
              ]),
              select("对齐", "textAlignHorizontal", node.textAlignHorizontal, [
                ["LEFT", "左"],
                ["CENTER", "居中"],
                ["RIGHT", "右"],
                ["JUSTIFIED", "两端"]
              ])
            ])
          : null
      ])
    }
  }
})
