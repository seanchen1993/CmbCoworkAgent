import { defineComponent, h, ref, watch, type PropType } from "vue"
import { getPageBackgrounds } from "@open-pencil/core/figma-api"
import type { Fill, SceneNode, Stroke } from "@open-pencil/scene-graph"
import { defaultGradientStops } from "@open-pencil/scene-graph/gradient"
import { isCanvasGradientType, type CanvasPaintInput, type CanvasPaintUpdate, type CanvasStrokeInput } from "../../../../src/shared/design-canvas-paint"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { InspectorSection } from "./inspector/InspectorSection"
import { PaintLayerRow } from "./inspector/PaintLayerRow"
import { formatNumber, parseInspectorNumber } from "./inspector/inspector-format"
import { InspectorInput } from "./inspector/InspectorInput"
import type { CanvasProperties } from "../../../../src/shared/design-canvas"

const types = [["SOLID", "纯色"], ["GRADIENT_LINEAR", "线性渐变"], ["GRADIENT_RADIAL", "径向渐变"], ["GRADIENT_ANGULAR", "角度渐变"], ["GRADIENT_DIAMOND", "菱形渐变"], ["IMAGE", "图片"]] as const
const defaultColor = { r: 0.13, g: 0.31, b: 0.86, a: 1 }
const identity = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }
const title = { fills: "填充", strokes: "描边", page_background: "页面背景", style_run_fills: "样式段填充" }

export function describePaint(paint: Fill): CanvasPaintInput {
  const common = { opacity: paint.opacity, visible: paint.visible, ...(paint.blendMode ? { blendMode: paint.blendMode } : {}) }
  if (paint.type === "IMAGE" && paint.imageHash) {
    return {
      ...common,
      type: "IMAGE",
      color: { ...paint.color },
      imageHash: paint.imageHash,
      ...(paint.imageScaleMode ? { imageScaleMode: paint.imageScaleMode } : {}),
      ...(paint.imageTransform ? { imageTransform: { ...paint.imageTransform } } : {}),
      ...(paint.imageRotation !== undefined ? { imageRotation: paint.imageRotation } : {}),
      ...(paint.filters ? { filters: { ...paint.filters } } : {})
    }
  }
  return isCanvasGradientType(paint.type) && paint.gradientStops && paint.gradientTransform
    ? { ...common, type: paint.type, gradientStops: paint.gradientStops.map((stop) => ({ ...stop, color: { ...stop.color } })), gradientTransform: { ...paint.gradientTransform } }
    : { ...common, type: "SOLID", color: { ...paint.color } }
}

const strokeCapOptions: Array<[NonNullable<Stroke["cap"]>, string]> = [
  ["NONE", "无"], ["ROUND", "圆"], ["SQUARE", "方"],
  ["ARROW_LINES", "箭头线"], ["ARROW_EQUILATERAL", "等边箭头"],
  ["DIAMOND_FILLED", "实心菱形"], ["CIRCLE_FILLED", "实心圆"], ["TRIANGLE_FILLED", "实心三角"]
]

const imageFilterOptions = ["exposure", "contrast", "saturation", "temperature", "tint", "highlights", "shadows"] as const

export const PaintEditor = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    node: { type: Object as PropType<SceneNode>, required: true },
    target: { type: String as PropType<CanvasPaintUpdate["target"]>, required: true },
    runIndex: Number,
    disabled: Boolean
  },
  setup(props) {
    const active = ref(0)
    watch(() => [props.node.id, props.runIndex], () => { active.value = 0 })
    return () => {
      void props.adapter.ui.version
      const editor = props.adapter.editor
      const node = editor.graph.getNode(props.node.id) ?? props.node
      const paints = props.target === "page_background"
        ? getPageBackgrounds(node)
        : props.target === "style_run_fills"
          ? (node.type === "TEXT" ? node.styleRuns[props.runIndex ?? 0]?.style.fills ?? [] : [])
          : node[props.target]
      const index = paints.length ? Math.max(0, Math.min(active.value, paints.length - 1)) : 0
      const paint = paints[index] as Fill | Stroke | undefined
      const blocked = props.disabled || props.adapter.ui.saving || props.adapter.ui.readOnly || props.adapter.ui.replacing || (props.target !== "page_background" && props.adapter.isLayerLocked(node.id))
      const apply = (value: CanvasPaintInput | CanvasStrokeInput | null, paintIndex = index) => props.adapter.mutate([{ type: "update_paint", nodeId: node.id, target: props.target, index: paintIndex, runIndex: props.runIndex, paint: value }])
      const save = (next: Fill | Stroke, paintIndex = index) => {
        const value = describePaint(next as Fill)
        if (props.target !== "strokes") return apply(value, paintIndex)
        const current = paints[paintIndex] as Stroke | undefined
        if (!current) return
        const candidate = next as Stroke
        return apply({
          ...value,
          weight: candidate.weight ?? current.weight,
          align: candidate.align ?? current.align,
          cap: candidate.cap ?? current.cap,
          join: candidate.join ?? current.join,
          dashPattern: candidate.dashPattern ?? current.dashPattern
        }, paintIndex)
      }
      const saveNode = (changes: CanvasProperties) => {
        props.adapter.mutate([{ type: "update_node", nodeId: node.id, properties: changes }])
      }
      const add = () => {
        apply({ type: "SOLID", color: defaultColor, ...(props.target === "strokes" ? { weight: 1 } : {}) }, paints.length)
        active.value = paints.length
      }
      const strokeControls = props.target === "strokes" && paint ? h("div", { class: "paint-stroke-controls" }, [
        h("label", ["描边宽度", h("input", { type: "text", inputmode: "decimal", value: formatNumber((paint as Stroke).weight), disabled: blocked, onChange: (event: Event) => { const value = parseInspectorNumber((event.target as HTMLInputElement).value, { current: (paint as Stroke).weight, min: 0 }); if (value !== undefined) save({ ...(paint as Stroke), weight: value }, index) } })]),
        h("label", ["描边对齐", h("select", { value: (paint as Stroke).align, disabled: blocked, onChange: (event: Event) => save({ ...(paint as Stroke), align: (event.target as HTMLSelectElement).value as Stroke["align"] }, index) }, [["INSIDE", "内侧"], ["CENTER", "居中"], ["OUTSIDE", "外侧"]].map(([value, text]) => h("option", { value }, text)))]),
        h("label", ["端点", h("select", { value: (paint as Stroke).cap ?? "NONE", disabled: blocked, onChange: (event: Event) => save({ ...(paint as Stroke), cap: (event.target as HTMLSelectElement).value as Stroke["cap"] }, index) }, strokeCapOptions.map(([value, text]) => h("option", { value }, text)))]),
        h("label", ["连接", h("select", { value: (paint as Stroke).join ?? "MITER", disabled: blocked, onChange: (event: Event) => save({ ...(paint as Stroke), join: (event.target as HTMLSelectElement).value as Stroke["join"] }, index) }, [["MITER", "斜接"], ["BEVEL", "斜角"], ["ROUND", "圆角"]].map(([value, text]) => h("option", { value }, text)))]),
        h("label", ["虚线", h("input", { type: "text", value: ((paint as Stroke).dashPattern ?? []).join(","), placeholder: "如 8,4", disabled: blocked, onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value.trim(); const dashPattern = raw ? raw.split(",").map((item) => Number(item.trim())).filter((item) => Number.isFinite(item) && item >= 0) : []; save({ ...(paint as Stroke), dashPattern }, index) } })]),
        h(InspectorInput, { adapter: props.adapter, nodeId: node.id, label: "斜接限制", value: node.strokeMiterLimit, dataProperty: "strokeMiterLimit", field: "strokeMiterLimit", min: 1, max: 100, disabled: blocked, onCommit: (value: number) => saveNode({ strokeMiterLimit: value }) }),
        h("label", { class: "inspector-check" }, [h("input", { type: "checkbox", checked: node.independentStrokeWeights, disabled: blocked, onChange: (event: Event) => {
          const enabled = (event.target as HTMLInputElement).checked
          saveNode(enabled ? { independentStrokeWeights: true, borderTopWeight: node.strokeWeight, borderRightWeight: node.strokeWeight, borderBottomWeight: node.strokeWeight, borderLeftWeight: node.strokeWeight } : { independentStrokeWeights: false })
        } }), "独立四边描边"]),
        node.independentStrokeWeights ? h("div", { class: "property-grid" }, ([
          ["上", "borderTopWeight"], ["右", "borderRightWeight"], ["下", "borderBottomWeight"], ["左", "borderLeftWeight"]
        ] as const).map(([label, field]) => h(InspectorInput, { adapter: props.adapter, nodeId: node.id, label, value: node[field], dataProperty: field, field, min: 0, disabled: blocked, onCommit: (value: number) => saveNode({ [field]: value }) }))) : null
      ]) : null
      const imageControls = paint?.type === "IMAGE" ? h("div", { class: "paint-image-controls" }, [
        h("label", ["缩放模式", h("select", { value: paint.imageScaleMode ?? "FILL", disabled: blocked, onChange: (event: Event) => save({ ...paint, imageScaleMode: (event.target as HTMLSelectElement).value as NonNullable<Fill["imageScaleMode"]> }, index) }, [["FILL", "填充"], ["FIT", "适应"], ["CROP", "裁剪"], ["TILE", "平铺"]].map(([value, text]) => h("option", { value }, text)))]),
        h("label", ["旋转", h("select", { value: paint.imageRotation ?? 0, disabled: blocked, onChange: (event: Event) => save({ ...paint, imageRotation: Number((event.target as HTMLSelectElement).value) }, index) }, [0, 90, 180, 270].map((value) => h("option", { value }, `${value}°`)))]),
        h("div", { class: "property-grid" }, (["m00", "m01", "m02", "m10", "m11", "m12"] as const).map((field) => h("label", [field, h("input", { type: "text", value: (paint.imageTransform ?? identity)[field], disabled: blocked, onChange: (event: Event) => { const transform = paint.imageTransform ?? identity; const value = parseInspectorNumber((event.target as HTMLInputElement).value, { current: transform[field] }); if (value !== undefined) save({ ...paint, imageTransform: { ...transform, [field]: value } }, index) } })]))),
        h("div", { class: "property-grid" }, imageFilterOptions.map((field) => h("label", [field, h("input", { type: "text", value: paint.filters?.[field] ?? 0, disabled: blocked, onChange: (event: Event) => { const value = parseInspectorNumber((event.target as HTMLInputElement).value, { current: paint.filters?.[field] ?? 0, min: -1, max: 1 }); if (value !== undefined) save({ ...paint, filters: { ...(paint.filters ?? {}), [field]: value } }, index) } })])))
      ]) : null
      return h("fieldset", { class: "paint-editor", disabled: blocked }, [
        h("legend", title[props.target]),
        h("select", { class: "sr-only paint-editor-compat-select", "aria-label": `${title[props.target]}类型`, value: paint?.type ?? "SOLID", onChange: (event: Event) => {
          const type = (event.target as HTMLSelectElement).value
          const base = paint ?? { type: "SOLID", color: defaultColor, opacity: 1, visible: true }
          if (type === "SOLID") save({ ...base, type: "SOLID", color: base.color ?? defaultColor } as Fill, index)
          else if (type === "IMAGE") {
            if (base.type === "IMAGE" && base.imageHash) save({ ...base, type: "IMAGE" } as Fill, index)
          } else save({ ...base, type, gradientStops: base.gradientStops ?? defaultGradientStops(base.color ?? defaultColor), gradientTransform: base.gradientTransform ?? identity } as Fill, index)
        } }, types.map(([value]) => h("option", { value }, value))),
        h(InspectorSection, { title: title[props.target], addTitle: "添加绘制", disabled: blocked || paints.length >= 64, add }, {
          default: () => [h("div", { class: "paint-layer-list" }, paints.map((item, paintIndex) => h(PaintLayerRow, { key: `${node.id}-${props.target}-${paintIndex}`, node, paint: item as Fill | Stroke, index: paintIndex, stroke: props.target === "strokes", active: paintIndex === index, disabled: blocked, onSelect: () => { active.value = paintIndex }, onChange: (next: Fill | Stroke) => save(next, paintIndex), onRemove: () => apply(null, paintIndex), onEditCanvas: props.target === "fills" || props.target === "strokes" ? () => { editor.setTool("SELECT"); editor.state.gradientEdit = { nodeId: node.id, paint: props.target as "fills" | "strokes", index: paintIndex, stop: 0 }; editor.requestRender() } : undefined })))]
        }),
        strokeControls,
        imageControls
      ])
    }
  }
})
