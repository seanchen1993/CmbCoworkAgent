import { defineComponent, h, type PropType, type VNodeArrayChildren } from "vue"
import { isCanvasLayoutContainer, type CanvasProperties } from "../../../../src/shared/design-canvas"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { PaintEditor } from "./PaintEditor"
import { describeLayer, layerIcon } from "./layer-presentation"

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
  | "gridRowGap"
  | "gridColumnGap"
  | "fontSize"
  | "fontWeight"

export const PropertiesPanel = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    },
    collapsed: Boolean
  },
  setup(props) {
    const { adapter } = props
    const { editor, ui } = adapter
    return () => {
      void ui.version
      const nodes = [...editor.state.selectedIds].flatMap((id) => {
        const node = editor.graph.getNode(id)
        return node && node.type !== "CANVAS" && editor.graph.pageOf(id) === editor.state.currentPageId
          ? [node]
          : []
      })
      const aside = (children: VNodeArrayChildren) =>
        h("aside", {
          id: "canvas-properties-panel",
          class: "editor-sidebar editor-properties",
          "aria-label": "图层属性",
          hidden: props.collapsed
        }, children)
      const [node] = nodes
      if (!node) {
        const page = editor.graph.getNode(editor.state.currentPageId)
        return aside([
          h("h2", "属性"),
          page ? h(PaintEditor, { key: page.id, adapter, node: page, target: "page_background", disabled: ui.readOnly })
            : h("p", { class: "editor-empty" }, "选择一个图层查看属性")
        ])
      }
      const editableCount = nodes.filter((layer) => !adapter.isLayerLocked(layer.id)).length
      const disabled = editableCount === 0 || ui.saving || ui.readOnly
      const update = (properties: CanvasProperties) => {
        const operations = nodes.flatMap(({ id }) =>
          editor.state.selectedIds.has(id) && editor.graph.pageOf(id) === editor.state.currentPageId &&
          !adapter.isLayerLocked(id)
            ? [{ type: "update_node" as const, nodeId: id, properties }]
            : []
        )
        if (operations.length) adapter.mutate(operations)
      }
      const control = (
        title: string,
        field: keyof CanvasProperties,
        value: string | number | undefined,
        type = "text"
      ) =>
        h("label", { key: field }, [
          h("span", [title, value === undefined && h("span", { class: "property-mixed" }, " · 混合")]),
          h("input", {
            "data-property": field,
            type,
            disabled,
            value: value ?? "",
            placeholder: value === undefined ? "混合" : undefined,
            step: type === "number" ? "any" : undefined,
            onChange: (event: Event) => {
              const input = event.target as HTMLInputElement
              const next = type === "number" ? input.valueAsNumber : input.value
              if (!(typeof next === "number" && !Number.isFinite(next))) update({ [field]: next })
            }
          })
        ])
      const number = (label: string, field: NumericField) =>
        control(label, field, nodes.every((layer) => layer[field] === node[field]) ? node[field] : undefined, "number")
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
      const geometry = [number("X", "x"), number("Y", "y"), number("W", "width"), number("H", "height")]
      const describe = (layer: typeof node) =>
        describeLayer(layer, layer.parentId ? editor.graph.getNode(layer.parentId) : undefined)
      const presentation = describe(node)
      if (nodes.length > 1) {
        const mixed = nodes.some((layer) => describe(layer).description !== presentation.description)
        return aside([
          h("h2", `已选择 ${nodes.length} 个图层`),
          mixed
            ? h("p", { class: "property-mixed" }, "图层类型或布局混合")
            : h("div", { class: "layer-properties-badge" }, [layerIcon(presentation.icon), presentation.description]),
          editableCount !== nodes.length && h("p", { class: "property-mixed" },
            editableCount === 0 ? "选中的图层均已锁定" : `共 ${editableCount} 个图层可编辑`),
          h("section", { class: "property-grid" }, [...geometry, number("不透明度", "opacity")])
        ])
      }
      return aside([
        h("h2", node.name),
        h("div", { class: "layer-properties-badge" }, [layerIcon(presentation.icon), presentation.description]),
        h("section", { class: "property-grid" }, [
          ...geometry,
          number("圆角", "cornerRadius"),
          number("不透明度", "opacity")
        ]),
        h(PaintEditor, { key: node.id + ":fills", adapter, node, target: "fills", disabled }),
        h(PaintEditor, { key: node.id + ":strokes", adapter, node, target: "strokes", disabled }),
        node.type === "TEXT" && node.styleRuns.length > 0 && h("details", [
          h("summary", "富文本样式段"),
          ...node.styleRuns.map((run, runIndex) => h("details", { key: run.start }, [
            h("summary", node.text.slice(run.start, run.start + run.length).slice(0, 36)),
            h(PaintEditor, { adapter, node, target: "style_run_fills", runIndex, disabled })
          ]))
        ]),
        isCanvasLayoutContainer(node.type)
          ? h("section", [
              h("h3", "自动布局"),
              select("方向", "layoutMode", node.layoutWrap === "WRAP" && node.layoutMode === "VERTICAL"
                ? "VERTICAL_WRAP" : node.layoutWrap === "WRAP" && node.layoutMode === "HORIZONTAL"
                  ? "WRAP" : node.layoutMode, [
                ["NONE", "无"],
                ["HORIZONTAL", "横向"],
                ["VERTICAL", "纵向"],
                ["WRAP", "横向换行"],
                ["VERTICAL_WRAP", "纵向换行"],
                ["GRID", "网格"]
              ]),
              h("div", { class: "property-grid" }, [
                ...(node.layoutMode === "GRID" ? [
                  number("行间距", "gridRowGap"),
                  number("列间距", "gridColumnGap")
                ] : [number("间距", "itemSpacing")]),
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
