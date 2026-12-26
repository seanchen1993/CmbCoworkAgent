import { defineComponent, h, type PropType } from "vue"
import type { SceneNode, TextLength } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"
import { collectOfflineFontUses } from "../../offline-fonts"
import { CanvasIcon } from "../icons/CanvasIcon"
import { InspectorInput } from "./InspectorInput"
import { InspectorSection } from "./InspectorSection"
import { applyInstanceSafeNodeChanges, runInspectorEdit } from "./inspector-edit"
import { formatTextLength, parseTextLength } from "./inspector-format"
import { parseFontFeatures, parseFontVariations } from "./typography-logic"

const weightOptions: Array<[number, string]> = [[100, "100 极细"], [200, "200 特细"], [300, "300 细体"], [400, "400 常规"], [500, "500 中等"], [600, "600 半粗"], [700, "700 粗体"], [800, "800 特粗"], [900, "900 黑体"]]
const horizontal: Array<[SceneNode["textAlignHorizontal"], "alignTextLeft" | "alignTextCenter" | "alignTextRight" | "alignTextJustify", string]> = [["LEFT", "alignTextLeft", "左对齐"], ["CENTER", "alignTextCenter", "居中对齐"], ["RIGHT", "alignTextRight", "右对齐"], ["JUSTIFIED", "alignTextJustify", "两端对齐"]]
const vertical: Array<[SceneNode["textAlignVertical"], "alignTextTop" | "alignTextMiddle" | "alignTextBottom", string]> = [["TOP", "alignTextTop", "顶端对齐"], ["CENTER", "alignTextMiddle", "垂直居中"], ["BOTTOM", "alignTextBottom", "底端对齐"]]

export function textLengthPatch(raw: string, current: TextLength | null): TextLength | null | undefined { return parseTextLength(raw, current) }

export const TypographyEditor = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, node: { type: Object as PropType<SceneNode>, required: true }, disabled: Boolean },
  setup(props) {
    const commit = (changes: Partial<SceneNode>, label = "编辑排版") => runInspectorEdit(props.adapter, label, () => applyInstanceSafeNodeChanges(props.adapter.editor.graph, props.node.id, changes))
    const fonts = () => {
      const names = new Set(["Noto Sans SC", "Inter", props.node.fontFamily])
      try { for (const item of collectOfflineFontUses(props.adapter.editor.graph).nodes) { const node = props.adapter.editor.graph.getNode(item.id); if (node?.type === "TEXT") names.add(node.fontFamily) } } catch { /* graph may be replacing */ }
      return [...names].filter(Boolean)
    }
    const lengthControl = (label: string, field: "lineHeight" | "letterSpacing", value: TextLength | null) => h("label", { class: "typography-length" }, [label, h("input", { type: "text", value: formatTextLength(value), disabled: props.disabled, "data-property": field, onChange: (event: Event) => { const next = parseTextLength((event.target as HTMLInputElement).value, value); if (next !== undefined) commit({ [field]: next } as Partial<SceneNode>) } })])
    return () => {
      void props.adapter.ui.version
      const blocked = props.disabled || props.adapter.ui.saving || props.adapter.ui.readOnly || props.adapter.ui.replacing || props.adapter.isLayerLocked(props.node.id)
      return h(InspectorSection, { title: "排版", disabled: blocked }, {
        default: () => [
          h("label", { class: "typography-family" }, ["字体", h("input", { list: `canvas-fonts-${props.node.id}`, type: "text", value: props.node.fontFamily, disabled: blocked, onChange: (event: Event) => commit({ fontFamily: (event.target as HTMLInputElement).value }, "设置字体") }), h("datalist", { id: `canvas-fonts-${props.node.id}` }, fonts().map((font) => h("option", { value: font })))]),
          h("label", { class: "typography-weight" }, ["字重", h("select", { value: props.node.fontWeight, disabled: blocked, onChange: (event: Event) => commit({ fontWeight: Number((event.target as HTMLSelectElement).value) }, "设置字重") }, weightOptions.map(([value, text]) => h("option", { value }, text)))]),
          h("div", { class: "property-grid" }, [h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "字号", value: props.node.fontSize, dataProperty: "fontSize", field: "fontSize", min: 1, disabled: blocked, onCommit: (value: number) => commit({ fontSize: value }) }), h("label", { class: "typography-length" }, ["行高", h("input", { type: "text", value: formatTextLength(props.node.lineHeight), disabled: blocked, "data-property": "lineHeight", onChange: (event: Event) => { const next = parseTextLength((event.target as HTMLInputElement).value, props.node.lineHeight); if (next !== undefined) commit({ lineHeight: next }) } })]), lengthControl("字间距", "letterSpacing", props.node.letterSpacing), h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "段间距", value: props.node.paragraphSpacing, dataProperty: "paragraphSpacing", field: "paragraphSpacing", min: 0, disabled: blocked, onCommit: (value: number) => commit({ paragraphSpacing: value }) })]),
          h("div", { class: "property-grid" }, [
            h("label", ["自动调整", h("select", { value: props.node.textAutoResize, disabled: blocked, onChange: (event: Event) => commit({ textAutoResize: (event.target as HTMLSelectElement).value as SceneNode["textAutoResize"] }, "设置文本自动调整") }, [["NONE", "固定"], ["HEIGHT", "自动高度"], ["WIDTH_AND_HEIGHT", "自动宽高"]].map(([value, text]) => h("option", { value }, text)))]),
            h("label", ["截断", h("select", { value: props.node.textTruncation, disabled: blocked, onChange: (event: Event) => commit({ textTruncation: (event.target as HTMLSelectElement).value as SceneNode["textTruncation"] }, "设置文本截断") }, [["DISABLED", "不截断"], ["ENDING", "尾部截断"]].map(([value, text]) => h("option", { value }, text)))]),
            h("label", ["最多行数", h("input", { type: "text", value: props.node.maxLines ?? "", placeholder: "不限", disabled: blocked, onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value.trim(); const value = raw ? Number(raw) : null; if (value === null || (Number.isSafeInteger(value) && value > 0 && value <= 10_000)) commit({ maxLines: value }, "设置最多行数") } })]),
            h("label", ["文字大小写", h("select", { value: props.node.textCase, disabled: blocked, onChange: (event: Event) => commit({ textCase: (event.target as HTMLSelectElement).value as SceneNode["textCase"] }, "设置文字大小写") }, [["ORIGINAL", "原样"], ["UPPER", "大写"], ["LOWER", "小写"], ["TITLE", "标题格式"]].map(([value, text]) => h("option", { value }, text)))]),
            h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "首行缩进", value: props.node.paragraphIndent, dataProperty: "paragraphIndent", field: "paragraphIndent", min: 0, disabled: blocked, onCommit: (value: number) => commit({ paragraphIndent: value }) }),
            h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "列表间距", value: props.node.listSpacing, dataProperty: "listSpacing", field: "listSpacing", min: 0, disabled: blocked, onCommit: (value: number) => commit({ listSpacing: value }) })
          ]),
          h("label", ["字体变化轴", h("input", { type: "text", value: props.node.fontVariations.length ? JSON.stringify(props.node.fontVariations) : "", placeholder: "[{\"axis\":\"wght\",\"value\":400}]", disabled: blocked, onChange: (event: Event) => { const value = parseFontVariations((event.target as HTMLInputElement).value); if (value) commit({ fontVariations: value }, "设置字体变化轴") } })]),
          h("label", ["字体特性", h("input", { type: "text", value: props.node.fontFeatures.length ? JSON.stringify(props.node.fontFeatures) : "", placeholder: "[{\"tag\":\"liga\",\"enabled\":true}]", disabled: blocked, onChange: (event: Event) => { const value = parseFontFeatures((event.target as HTMLInputElement).value); if (value) commit({ fontFeatures: value }, "设置字体特性") } })]),
          h("div", { class: "typography-button-row", role: "toolbar", "aria-label": "水平对齐" }, horizontal.map(([value, icon, label]) => h("button", { type: "button", title: label, "aria-label": label, class: props.node.textAlignHorizontal === value ? "active" : "", disabled: blocked, onClick: () => commit({ textAlignHorizontal: value }, "设置水平对齐") }, h(CanvasIcon, { name: icon, size: 14 })))),
          h("div", { class: "typography-button-row", role: "toolbar", "aria-label": "垂直对齐" }, vertical.map(([value, icon, label]) => h("button", { type: "button", title: label, "aria-label": label, class: props.node.textAlignVertical === value ? "active" : "", disabled: blocked, onClick: () => commit({ textAlignVertical: value }, "设置垂直对齐") }, h(CanvasIcon, { name: icon, size: 14 })))),
          h("div", { class: "typography-button-row", role: "toolbar", "aria-label": "文字装饰" }, [["NONE", "清除装饰", null], ["UNDERLINE", "下划线", "underline"], ["STRIKETHROUGH", "删除线", "strikethrough"]].map(([value, label, icon]) => h("button", { type: "button", title: label as string, "aria-label": label as string, class: props.node.textDecoration === value ? "active" : "", disabled: blocked, onClick: () => commit({ textDecoration: value as SceneNode["textDecoration"] }, "设置文字装饰") }, icon ? h(CanvasIcon, { name: icon as "underline" | "strikethrough", size: 14 }) : "无")))
        ]
      })
    }
  }
})
