import { defineComponent, h, type PropType, type VNodeArrayChildren } from "vue"
import { evaluateNumberExpression } from "@open-pencil/vue/controls/number-expression"
import { isCanvasLayoutContainer, type CanvasProperties } from "../../../../src/shared/design-canvas"
import type { SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { PaintEditor } from "./PaintEditor"
import { ChartEditor } from "./ChartEditor"
import { describeLayer, layerIcon } from "./layer-presentation"
import { readChartSpec } from "../charts/chart-plugin-data"
import { updateChart } from "../charts"
import { CanvasIcon } from "./icons/CanvasIcon"
import type { CanvasIconName } from "./icons/canvas-icon-registry"
import { InspectorInput } from "./inspector/InspectorInput"
import { ConstraintsDiagram } from "./inspector/ConstraintsDiagram"
import { SelectionColorsEditor } from "./inspector/SelectionColorsEditor"
import { EffectsEditor } from "./inspector/EffectsEditor"
import { AutoLayoutEditor, gridPositionPatch } from "./inspector/AutoLayoutEditor"
import { TypographyEditor } from "./inspector/TypographyEditor"
import { StyleRunsEditor } from "./inspector/StyleRunsEditor"
import { LayoutGridEditor } from "./inspector/LayoutGridEditor"
import { PrototypeInteractionEditor } from "./PrototypeInteractionEditor"
import { VectorEditPanel } from "./VectorEditPanel"
import { TextOutlineCommand } from "./TextOutlineCommand"
import { applyInstanceSafeNodeChanges, independentCornerPatch, resizeWithAspectRatio, runInspectorEdit } from "./inspector/inspector-edit"

const numericFields = new Set(["x", "y", "width", "height", "rotation", "cornerRadius", "cornerSmoothing", "opacity", "strokeWeight", "fontSize", "fontWeight"])
type NumericField = "x" | "y" | "width" | "height" | "cornerRadius" | "cornerSmoothing" | "opacity" | "strokeWeight" | "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft" | "itemSpacing" | "gridRowGap" | "gridColumnGap" | "fontSize" | "fontWeight"

function parseNumber(value: string): number | undefined {
  try {
    const result = evaluateNumberExpression(value, { current: 0 })
    return result.ok && Number.isFinite(result.value) ? result.value : undefined
  } catch { return undefined }
}
function formatNumber(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : ""
}

export const PropertiesPanel = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    collapsed: Boolean
  },
  setup(props) {
    const { adapter } = props
    const { editor, ui } = adapter
    const aside = (children: VNodeArrayChildren) => h("aside", { id: "canvas-properties-panel", class: "editor-sidebar editor-properties", "aria-label": "图层属性", hidden: props.collapsed }, children)
    const isBlocked = () => ui.saving || ui.readOnly || ui.replacing
    const alignment = (nodes: string[]) => (label: string, icon: CanvasIconName, action: () => void, min = 1) => h("button", { type: "button", title: label, "aria-label": label, disabled: isBlocked() || nodes.length < min || nodes.some((id) => adapter.isLayerLocked(id)), onClick: () => adapter.runEdit(label, action) }, h(CanvasIcon, { name: icon, size: 15 }))
    const updateRotation = (nodes: string[], value: number) => adapter.runEdit("旋转", () => nodes.forEach((id) => editor.graph.updateNode(id, { rotation: value })))

    return () => {
      void ui.version
      const nodes = [...editor.state.selectedIds].flatMap((id) => {
        const node = editor.graph.getNode(id)
        return node && node.type !== "CANVAS" && editor.graph.pageOf(id) === editor.state.currentPageId ? [node] : []
      })
      const [node] = nodes
      if (!node) {
        const page = editor.graph.getNode(editor.state.currentPageId)
        return aside([h("h2", "属性"), page ? h(PaintEditor, { key: page.id, adapter, node: page, target: "page_background", disabled: ui.readOnly || ui.saving }) : h("p", { class: "editor-empty" }, "选择一个图层查看属性")])
      }
      const editableCount = nodes.filter((layer) => !adapter.isLayerLocked(layer.id)).length
      const disabled = editableCount === 0 || isBlocked()
      const update = (properties: CanvasProperties) => {
        const operations = nodes.filter((layer) => !adapter.isLayerLocked(layer.id)).map(({ id }) => ({ type: "update_node" as const, nodeId: id, properties }))
        if (operations.length) adapter.mutate(operations)
      }
      const control = (title: string, field: keyof CanvasProperties, value: string | number | undefined, type = "text") => {
        if (type === "number" && typeof value === "number") {
          const opacity = String(field) === "opacity"
          return h(InspectorInput, {
            key: String(field), adapter, nodeId: node.id, label: title,
            value: opacity ? value * 100 : value, dataProperty: String(field), field: String(field),
            scrubScale: opacity ? 0.01 : 1,
            suffix: opacity ? "%" : String(field) === "rotation" ? "°" : "",
            min: opacity ? 0 : undefined, max: opacity ? 100 : undefined, disabled,
            onCommit: (next: number) => {
              if (String(field) === "rotation") updateRotation(ids, next)
              else if ((String(field) === "width" || String(field) === "height") && aspectLocked) updateDirect(resizeWithAspectRatio(node.width, node.height, String(field) as "width" | "height", next), "调整宽高比")
              else update({ [field]: opacity ? next / 100 : next })
            }
          })
        }
        return h("label", { class: "property-control", key: String(field) }, [h("span", { class: numericFields.has(String(field)) ? "property-scrub-label" : undefined }, [title, value === undefined && h("span", { class: "property-mixed" }, " · 混合")]), h("input", { "data-property": field, type: type === "number" ? "text" : type, inputmode: type === "number" ? "decimal" : undefined, disabled, value: value ?? "", placeholder: value === undefined ? "混合" : undefined, onChange: (event: Event) => { const input = event.target as HTMLInputElement; const next = type === "number" ? parseNumber(input.value) : input.value; if (next !== undefined && (typeof next !== "number" || Number.isFinite(next))) update({ [field]: next }) } })])
      }
      const number = (label: string, field: NumericField) => control(label, field, nodes.every((layer) => layer[field] === node[field]) ? node[field] as number : undefined, "number")
      const select = (label: string, field: keyof CanvasProperties, current: string, options: Array<[string, string]>) => h("label", { class: "property-control" }, [label, h("select", { "data-property": field, disabled, value: current, onChange: (event: Event) => update({ [field]: (event.target as HTMLSelectElement).value }) }, options.map(([value, text]) => h("option", { value }, text)))])
      const ids = nodes.map((item) => item.id)
      const presentation = describeLayer(node, node.parentId ? editor.graph.getNode(node.parentId) : undefined)
      const spec = nodes.length === 1 ? readChartSpec(node) : undefined
      const alignmentBar = h("div", { class: "inspector-alignment-bar", role: "toolbar", "aria-label": "对齐与分布" }, [
        alignment(ids)("左对齐", "alignLeft", () => editor.alignNodes(ids, "horizontal", "min")), alignment(ids)("水平居中", "alignCenterH", () => editor.alignNodes(ids, "horizontal", "center")), alignment(ids)("右对齐", "alignRight", () => editor.alignNodes(ids, "horizontal", "max")),
        alignment(ids)("顶部对齐", "alignTop", () => editor.alignNodes(ids, "vertical", "min")), alignment(ids)("垂直居中", "alignCenterV", () => editor.alignNodes(ids, "vertical", "center")), alignment(ids)("底部对齐", "alignBottom", () => editor.alignNodes(ids, "vertical", "max")),
        alignment(ids)("水平分布", "distributeH", () => editor.distributeNodes(ids, "horizontal"), 3), alignment(ids)("垂直分布", "distributeV", () => editor.distributeNodes(ids, "vertical"), 3), alignment(ids)("整理间距", "tidyUp", () => editor.tidyNodes(ids), 2), alignment(ids)("水平翻转", "flipH", () => editor.flipNodes(ids, "horizontal")), alignment(ids)("垂直翻转", "flipV", () => editor.flipNodes(ids, "vertical")), alignment(ids)("旋转 90°", "rotateCW", () => editor.rotateNodes(ids, 90))
      ])
      const aspectLocked = Boolean(node.targetAspectRatio)
      const independentCorners = Boolean(node.independentCorners)
      const blendModes: Array<[SceneNode["blendMode"], string]> = [["PASS_THROUGH", "穿透"], ["NORMAL", "正常"], ["DARKEN", "变暗"], ["MULTIPLY", "正片叠底"], ["LINEAR_BURN", "线性加深"], ["COLOR_BURN", "颜色加深"], ["LIGHTEN", "变亮"], ["SCREEN", "滤色"], ["LINEAR_DODGE", "线性减淡"], ["COLOR_DODGE", "颜色减淡"], ["OVERLAY", "叠加"], ["SOFT_LIGHT", "柔光"], ["HARD_LIGHT", "强光"], ["DIFFERENCE", "差值"], ["EXCLUSION", "排除"], ["HUE", "色相"], ["SATURATION", "饱和度"], ["COLOR", "颜色"], ["LUMINOSITY", "明度"]]
      const updateDirect = (changes: Partial<SceneNode>, label = "编辑属性") => runInspectorEdit(adapter, label, () => applyInstanceSafeNodeChanges(editor.graph, node.id, changes))
      const toggleAspect = () => {
        updateDirect({ targetAspectRatio: aspectLocked ? null : { x: node.width, y: node.height } }, "锁定宽高比")
      }
      const toggleCorners = () => {
        updateDirect(independentCornerPatch(node.cornerRadius, !independentCorners), "切换独立圆角")
      }
      const appearance = h("section", { class: "inspector-section" }, [
        h("div", { class: "inspector-section-header" }, [h("h3", "外观")]),
        h("div", { class: "property-grid" }, [number("圆角", "cornerRadius"), number("圆角平滑", "cornerSmoothing"), number("不透明度", "opacity")]),
        h("div", { class: "inspector-toggle-row" }, [
          h("button", { type: "button", class: aspectLocked ? "active" : "", disabled, title: "锁定宽高比", "aria-label": "锁定宽高比", onClick: toggleAspect }, [h(CanvasIcon, { name: aspectLocked ? "link" : "unlink", size: 14 }), "锁定比例"]),
          h("button", { type: "button", class: independentCorners ? "active" : "", disabled, title: "独立圆角", "aria-label": "独立圆角", onClick: toggleCorners }, [h(CanvasIcon, { name: "corners", size: 14 }), "独立圆角"])
        ]),
        independentCorners ? h("div", { class: "property-grid corner-grid" }, (["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"] as const).map((field, index) => h(InspectorInput, { adapter, nodeId: node.id, label: ["左上", "右上", "右下", "左下"][index], value: node[field], dataProperty: field, field, min: 0, disabled, onCommit: (value: number) => updateDirect({ [field]: value } as Partial<SceneNode>, "编辑独立圆角") }))) : null,
        h("label", { class: "property-control" }, ["混合模式", h("select", { value: node.blendMode, disabled, "data-property": "blendMode", onChange: (event: Event) => updateDirect({ blendMode: (event.target as HTMLSelectElement).value as SceneNode["blendMode"] }, "设置混合模式") }, blendModes.map(([value, text]) => h("option", { value }, text)))]),
        editor.graph.isContainer(node.id) ? h("label", { class: "inspector-check" }, [h("input", { type: "checkbox", checked: node.clipsContent, disabled, onChange: (event: Event) => updateDirect({ clipsContent: (event.target as HTMLInputElement).checked }, "裁剪内容") }), "裁剪内容"]) : null
      ])
      const effectEditor = h(EffectsEditor, { adapter, node, disabled })
      const parent = node.parentId ? editor.graph.getNode(node.parentId) : undefined
      const parentSizingHint = parent && parent.type !== "CANVAS" && parent.layoutMode !== "NONE" ? h("section", { class: "inspector-section child-sizing-hint" }, [h("h3", "父容器尺寸"), h("div", { class: "property-grid" }, [
        ...(["horizontal", "vertical"] as const).map((axis) => {
          const primary = parent.layoutMode === "VERTICAL" ? axis === "vertical" : axis === "horizontal"
          const value = primary ? (node.layoutGrow > 0 ? "FILL" : "FIXED") : (node.layoutAlignSelf === "STRETCH" ? "FILL" : "FIXED")
          return h("label", [axis === "horizontal" ? "水平" : "垂直", h("select", { value, disabled, onChange: (event: Event) => updateDirect((event.target as HTMLSelectElement).value === "FILL"
            ? (primary ? { layoutGrow: 1 } : { layoutAlignSelf: "STRETCH" })
            : (primary ? { layoutGrow: 0 } : { layoutAlignSelf: "AUTO" }), `设置子图层${axis === "horizontal" ? "水平" : "垂直"}尺寸`) }, [["FIXED", "固定"], ["FILL", "填充容器"]].map(([option, text]) => h("option", { value: option }, text)))])
        }),
        parent.layoutMode === "GRID" ? h("label", ["网格位置", h("input", { type: "text", value: node.gridPosition ? [node.gridPosition.column, node.gridPosition.row, node.gridPosition.columnSpan, node.gridPosition.rowSpan].join(",") : "", placeholder: "列,行,列跨度,行跨度", disabled, "data-property": "gridPosition", onChange: (event: Event) => { const patch = gridPositionPatch((event.target as HTMLInputElement).value, parent.layoutMode); if (patch) updateDirect(patch, "编辑子图层网格位置") } })]) : null
      ])]) : null
      if (nodes.length > 1) return aside([h("h2", `已选择 ${nodes.length} 个图层`), h("div", { class: "layer-properties-badge" }, [layerIcon(presentation.icon), presentation.description]), alignmentBar, h(SelectionColorsEditor, { adapter, ids, disabled }), h("section", { class: "property-grid" }, [number("X", "x"), number("Y", "y"), number("W", "width"), number("H", "height"), number("不透明度", "opacity")])])
      const geometry = [number("X", "x"), number("Y", "y"), number("W", "width"), number("H", "height"), control("∠", "rotation" as keyof CanvasProperties, node.rotation, "number")]
      return aside([
        h("h2", node.name), h("div", { class: "layer-properties-badge" }, [layerIcon(presentation.icon), presentation.description]), alignmentBar,
        h("section", { class: "inspector-section" }, [h("h3", "位置、尺寸与旋转"), h("div", { class: "property-grid" }, geometry)]),
        appearance,
        node.parentId && editor.graph.isContainer(node.parentId) && editor.graph.getNode(node.parentId)?.type !== "CANVAS" ? h("section", { class: "inspector-section" }, [h("h3", "约束"), h(ConstraintsDiagram, { adapter, nodeId: node.id, horizontal: node.horizontalConstraint, vertical: node.verticalConstraint, disabled })]) : null,
        parentSizingHint,
        isCanvasLayoutContainer(node.type) ? h(AutoLayoutEditor, { adapter, node, disabled }) : null,
        isCanvasLayoutContainer(node.type) ? h(LayoutGridEditor, { adapter, node, disabled }) : null,
        spec ? h(ChartEditor, { spec, disabled, onChange: (patch: Partial<typeof spec>) => updateChart(editor, adapter.runEdit, node.id, { ...spec, ...patch }) }) : null,
        h(SelectionColorsEditor, { adapter, ids, disabled }),
        h(PaintEditor, { key: node.id + ":fills", adapter, node, target: "fills", disabled }), h(PaintEditor, { key: node.id + ":strokes", adapter, node, target: "strokes", disabled }),
        node.type === "TEXT" && node.styleRuns.length > 0 ? h(StyleRunsEditor, { adapter, node, disabled }) : null,
        effectEditor,
        node.type === "TEXT" ? h(TypographyEditor, { adapter, node, disabled }) : null,
        node.type === "TEXT" ? h("section", { class: "inspector-section" }, [h(TextOutlineCommand, { adapter, nodeId: node.id })]) : null,
        h(PrototypeInteractionEditor, { adapter }),
        editor.state.nodeEditState ? h(VectorEditPanel, { adapter }) : null
      ])
    }
  }
})
