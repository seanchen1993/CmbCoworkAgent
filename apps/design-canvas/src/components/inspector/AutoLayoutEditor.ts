import { defineComponent, h, ref, type PropType } from "vue"
import type { AxisSizingMode, LayoutAlign, LayoutCounterAlign, SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"
import { CanvasIcon } from "../icons/CanvasIcon"
import { InspectorInput } from "./InspectorInput"
import { InspectorSection } from "./InspectorSection"
import { applyInstanceSafeNodeChanges, runInspectorEdit } from "./inspector-edit"
import { parseInspectorNumber } from "./inspector-format"
import { isCanvasGridTrack, type CanvasGridTrack } from "../../../../../src/shared/design-canvas"

export type AutoLayoutSizing = AxisSizingMode | "FILL"
export function alignmentCellToProps(row: number, column: number, direction: "HORIZONTAL" | "VERTICAL" = "HORIZONTAL"): Pick<SceneNode, "primaryAxisAlign" | "counterAxisAlign"> {
  const primary: LayoutAlign[] = ["MIN", "CENTER", "MAX"]
  const counter: LayoutCounterAlign[] = ["MIN", "CENTER", "MAX"]
  return direction === "VERTICAL"
    ? { primaryAxisAlign: primary[row] ?? "MIN", counterAxisAlign: counter[column] ?? "MIN" }
    : { primaryAxisAlign: primary[column] ?? "MIN", counterAxisAlign: counter[row] ?? "MIN" }
}
export function applySizingMode(node: Pick<SceneNode, "primaryAxisSizing" | "counterAxisSizing" | "layoutGrow" | "layoutAlignSelf">, axis: "primary" | "counter", mode: AutoLayoutSizing): Partial<SceneNode> {
  if (axis === "primary") return mode === "FILL" ? { primaryAxisSizing: "FIXED", layoutGrow: 1 } : { primaryAxisSizing: mode, layoutGrow: mode === "HUG" ? 0 : node.layoutGrow }
  return mode === "FILL" ? { counterAxisSizing: "FIXED", layoutAlignSelf: "STRETCH" } : { counterAxisSizing: mode, layoutAlignSelf: mode === "HUG" ? "AUTO" : node.layoutAlignSelf }
}

export function spaceBetweenPatch(axis: "primary" | "counter", enabled: boolean): Partial<SceneNode> {
  return axis === "primary"
    ? { primaryAxisAlign: enabled ? "SPACE_BETWEEN" : "MIN" }
    : { counterAxisAlignContent: enabled ? "SPACE_BETWEEN" : "AUTO" }
}

export function parseGridTracks(raw: string): CanvasGridTrack[] | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) && value.length >= 1 && value.length <= 128 && value.every(isCanvasGridTrack)
      ? value.map((track) => ({ ...track }))
      : undefined
  } catch {
    return undefined
  }
}

export function parseGridPosition(raw: string): SceneNode["gridPosition"] | undefined {
  const values = raw.split(",").map((item) => Number(item.trim()))
  return values.length === 4 && values.every((value, index) => Number.isSafeInteger(value) && value >= (index < 2 ? 0 : 1))
    ? { column: values[0], row: values[1], columnSpan: values[2], rowSpan: values[3] }
    : undefined
}

export function gridPositionPatch(raw: string, parentLayoutMode?: SceneNode["layoutMode"]): Partial<SceneNode> | undefined {
  if (parentLayoutMode !== "GRID") return undefined
  const value = raw.trim() ? parseGridPosition(raw) : null
  return raw.trim() && !value ? undefined : { gridPosition: value }
}

const directionOptions: Array<[string, string]> = [["NONE", "无"], ["HORIZONTAL", "横向"], ["VERTICAL", "纵向"], ["WRAP", "横向换行"], ["VERTICAL_WRAP", "纵向换行"], ["GRID", "网格"]]
const directionIcons: Record<string, "select" | "horizontal" | "vertical" | "wrap" | "grid"> = { NONE: "select", HORIZONTAL: "horizontal", VERTICAL: "vertical", WRAP: "wrap", VERTICAL_WRAP: "wrap", GRID: "grid" }

export const AutoLayoutEditor = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, node: { type: Object as PropType<SceneNode>, required: true }, disabled: Boolean },
  setup(props) {
    const fourPadding = ref(false)
    const commit = (changes: Partial<SceneNode>, label = "编辑自动布局") => runInspectorEdit(props.adapter, label, () => applyInstanceSafeNodeChanges(props.adapter.editor.graph, props.node.id, changes))
    const currentDirection = () => props.node.layoutMode === "GRID" ? "GRID" : props.node.layoutWrap === "WRAP" && props.node.layoutMode === "VERTICAL" ? "VERTICAL_WRAP" : props.node.layoutWrap === "WRAP" ? "WRAP" : props.node.layoutMode
    const setDirection = (value: string) => {
      const changes: Partial<SceneNode> = value === "WRAP" ? { layoutMode: "HORIZONTAL", layoutWrap: "WRAP" } : value === "VERTICAL_WRAP" ? { layoutMode: "VERTICAL", layoutWrap: "WRAP" } : { layoutMode: value as SceneNode["layoutMode"], layoutWrap: "NO_WRAP" }
      commit(changes, "设置自动布局方向")
    }
    return () => {
      void props.adapter.ui.version
      const blocked = props.disabled || props.adapter.ui.saving || props.adapter.ui.readOnly || props.adapter.ui.replacing || props.adapter.isLayerLocked(props.node.id)
      const direction = currentDirection()
      const verticalFlow = props.node.layoutMode === "VERTICAL"
      const input = (label: string, field: "itemSpacing" | "gridRowGap" | "gridColumnGap" | "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft", value: number, dataProperty = field) => h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label, value, dataProperty, field, min: 0, disabled: blocked, onCommit: (next: number) => commit({ [field]: next } as Partial<SceneNode>) })
      const nullableInput = (label: string, field: "minWidth" | "maxWidth" | "minHeight" | "maxHeight") => h("label", { class: "property-control" }, [label, h("input", { type: "text", value: props.node[field] ?? "", placeholder: "自动", disabled: blocked, onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value.trim(); if (!raw) commit({ [field]: null } as Partial<SceneNode>); else { const value = parseInspectorNumber(raw, { current: props.node[field] ?? 0, min: 0, max: 16_384 }); if (value !== undefined) commit({ [field]: value } as Partial<SceneNode>) } } })])
      const padding = fourPadding.value ? [input("上", "paddingTop", props.node.paddingTop), input("右", "paddingRight", props.node.paddingRight), input("下", "paddingBottom", props.node.paddingBottom), input("左", "paddingLeft", props.node.paddingLeft)] : [h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "H 边距", value: props.node.paddingLeft, dataProperty: "paddingHorizontal", field: "paddingLeft", min: 0, scrubbable: false, disabled: blocked, onCommit: (next: number) => commit({ paddingLeft: next, paddingRight: next }) }), h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "V 边距", value: props.node.paddingTop, dataProperty: "paddingVertical", field: "paddingTop", min: 0, scrubbable: false, disabled: blocked, onCommit: (next: number) => commit({ paddingTop: next, paddingBottom: next }) })]
      const cells = Array.from({ length: 9 }, (_, index) => {
        const row = Math.floor(index / 3), column = index % 3
        const horizontal = verticalFlow ? props.node.counterAxisAlign : props.node.primaryAxisAlign
        const vertical = verticalFlow ? props.node.primaryAxisAlign : props.node.counterAxisAlign
        const active = ["MIN", "CENTER", "MAX"].indexOf(horizontal) === column && ["MIN", "CENTER", "MAX"].indexOf(vertical) === row
        return h("button", { type: "button", role: "gridcell", class: active ? "active" : "", disabled: blocked, title: "对齐", onClick: () => commit(alignmentCellToProps(row, column, verticalFlow ? "VERTICAL" : "HORIZONTAL"), "设置对齐") }, " ")
      })
      return h(InspectorSection, { title: "自动布局", disabled: blocked }, {
        default: () => [
          h("div", { class: "auto-layout-directions" }, directionOptions.map(([value, text]) => h("button", { type: "button", title: text, "aria-label": text, class: direction === value ? "active" : "", disabled: blocked, onClick: () => setDirection(value) }, [h(CanvasIcon, { name: directionIcons[value], size: 14 }), h("span", text)]))),
          h("div", { class: "auto-layout-grid", role: "grid", "aria-label": "对齐九宫格" }, cells),
          h("div", { class: "auto-layout-space-between" }, [
            h("label", [h("input", { type: "checkbox", checked: props.node.primaryAxisAlign === "SPACE_BETWEEN", disabled: blocked, onChange: (event: Event) => commit(spaceBetweenPatch("primary", (event.target as HTMLInputElement).checked), "切换主轴两端分布") }), "主轴两端分布"]),
            (props.node.layoutWrap === "WRAP" ? h("label", [h("input", { type: "checkbox", checked: props.node.counterAxisAlignContent === "SPACE_BETWEEN", disabled: blocked, onChange: (event: Event) => commit(spaceBetweenPatch("counter", (event.target as HTMLInputElement).checked), "切换换行两端分布") }), "换行交叉轴两端分布"]) : null)
          ]),
          h("div", { class: "auto-layout-sizing" }, [h("strong", "尺寸模式"), ...(["primary", "counter"] as const).map((axis) => {
            const value = axis === "primary" ? (props.node.layoutGrow > 0 ? "FILL" : props.node.primaryAxisSizing) : (props.node.layoutAlignSelf === "STRETCH" ? "FILL" : props.node.counterAxisSizing)
            const label = axis === "primary" ? (verticalFlow ? "垂直" : "水平") : (verticalFlow ? "水平" : "垂直")
            return h("label", [label, h("select", { value, disabled: blocked, onChange: (event: Event) => { const mode = (event.target as HTMLSelectElement).value as AutoLayoutSizing; const changes = applySizingMode(props.node, axis, mode); commit(changes, "设置尺寸模式") } }, [["FIXED", "固定"], ["HUG", "拥抱内容"], ["FILL", "填充容器"]].map(([option, text]) => h("option", { value: option }, text)))])
          })]),
          h("div", { class: "property-grid" }, [input("间距", "itemSpacing", props.node.itemSpacing), props.node.layoutMode === "GRID" ? input("行间距", "gridRowGap", props.node.gridRowGap) : null, props.node.layoutMode === "GRID" ? input("列间距", "gridColumnGap", props.node.gridColumnGap) : null, nullableInput("最小宽度", "minWidth"), nullableInput("最大宽度", "maxWidth"), nullableInput("最小高度", "minHeight"), nullableInput("最大高度", "maxHeight"), h("button", { type: "button", class: "auto-layout-padding-toggle", disabled: blocked, onClick: () => { fourPadding.value = !fourPadding.value } }, fourPadding.value ? "收起边距" : "展开边距"), ...padding]),
          h("div", { class: "property-grid" }, [
            h("label", ["布局定位", h("select", { value: props.node.layoutPositioning, disabled: blocked, onChange: (event: Event) => commit({ layoutPositioning: (event.target as HTMLSelectElement).value as SceneNode["layoutPositioning"] }) }, [["AUTO", "自动"], ["ABSOLUTE", "绝对定位"]].map(([value, text]) => h("option", { value }, text)))]),
            h("label", ["布局方向", h("select", { value: props.node.layoutDirection, disabled: blocked, onChange: (event: Event) => commit({ layoutDirection: (event.target as HTMLSelectElement).value as SceneNode["layoutDirection"] }) }, [["AUTO", "自动"], ["LTR", "从左到右"], ["RTL", "从右到左"]].map(([value, text]) => h("option", { value }, text)))]),
            h("label", ["交叉轴", h("select", { value: props.node.counterAxisAlign, disabled: blocked, onChange: (event: Event) => commit({ counterAxisAlign: (event.target as HTMLSelectElement).value as SceneNode["counterAxisAlign"] }) }, [["MIN", "起点"], ["CENTER", "居中"], ["MAX", "终点"], ["STRETCH", "拉伸"], ["BASELINE", "基线"],].map(([value, text]) => h("option", { value }, text)))]),
            h("label", { class: "inspector-check" }, [h("input", { type: "checkbox", checked: props.node.itemReverseZIndex, disabled: blocked, onChange: (event: Event) => commit({ itemReverseZIndex: (event.target as HTMLInputElement).checked }) }), "反向 Z 顺序"]),
            h("label", { class: "inspector-check" }, [h("input", { type: "checkbox", checked: props.node.strokesIncludedInLayout, disabled: blocked, onChange: (event: Event) => commit({ strokesIncludedInLayout: (event.target as HTMLInputElement).checked }) }), "描边计入布局"])
          ]),
          direction === "GRID" ? h("div", { class: "property-grid auto-layout-grid-editor" }, [
            h("label", ["列轨道", h("input", { type: "text", value: JSON.stringify(props.node.gridTemplateColumns), disabled: blocked, onChange: (event: Event) => { const value = parseGridTracks((event.target as HTMLInputElement).value); if (value) commit({ gridTemplateColumns: value }, "编辑网格列轨道") } })]),
            h("label", ["行轨道", h("input", { type: "text", value: JSON.stringify(props.node.gridTemplateRows), disabled: blocked, onChange: (event: Event) => { const value = parseGridTracks((event.target as HTMLInputElement).value); if (value) commit({ gridTemplateRows: value }, "编辑网格行轨道") } })]),
            h("label", ["网格位置", h("input", { type: "text", value: props.node.gridPosition ? [props.node.gridPosition.column, props.node.gridPosition.row, props.node.gridPosition.columnSpan, props.node.gridPosition.rowSpan].join(",") : "", placeholder: "列,行,列跨度,行跨度", disabled: blocked, onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value.trim(); if (!raw) commit({ gridPosition: null }, "清除网格位置"); else { const value = parseGridPosition(raw); if (value) commit({ gridPosition: value }, "编辑网格位置") } } })])
          ]) : null
        ]
      })
    }
  }
})
