import { defineComponent, h, type PropType } from "vue"
import type { SceneNode, StyleRun } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"
import { PaintEditor } from "../PaintEditor"
import { InspectorSection } from "./InspectorSection"
import { applyInstanceSafeNodeChanges, runInspectorEdit } from "./inspector-edit"
import { isFontFeatures, isFontVariations, parseStyleRunJson, updateStyleRun } from "./typography-logic"

export const StyleRunsEditor = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    node: { type: Object as PropType<SceneNode>, required: true },
    disabled: Boolean
  },
  setup(props) {
    const commit = (index: number, patch: Partial<StyleRun["style"]>, label: string) => {
      runInspectorEdit(props.adapter, label, () => {
        const node = props.adapter.editor.graph.getNode(props.node.id)
        if (!node || node.type !== "TEXT") return
        applyInstanceSafeNodeChanges(props.adapter.editor.graph, node.id, {
          styleRuns: updateStyleRun(node.styleRuns, index, patch)
        })
      })
    }
    const numberField = (run: StyleRun, index: number, field: "fontSize" | "fontWeight", label: string) => h("label", { class: "property-control" }, [label, h("input", {
      type: "text", inputmode: "decimal", value: run.style[field] ?? props.node[field], disabled: props.disabled,
      onChange: (event: Event) => {
        const value = Number((event.target as HTMLInputElement).value)
        if (Number.isFinite(value) && value > 0) commit(index, { [field]: field === "fontWeight" ? Math.round(value) : value }, `设置样式段${label}`)
      }
    })])
    return () => {
      void props.adapter.ui.version
      const node = props.adapter.editor.graph.getNode(props.node.id)
      if (!node || node.type !== "TEXT" || !node.styleRuns.length) return null
      return h(InspectorSection, { title: "富文本样式段", disabled: props.disabled }, {
        default: () => node.styleRuns.map((run, index) => h("details", { key: `${run.start}-${run.length}-${index}`, class: "style-run-editor" }, [
          h("summary", node.text.slice(run.start, run.start + run.length).slice(0, 36) || `样式段 ${index + 1}`),
          h("div", { class: "property-grid" }, [
            numberField(run, index, "fontSize", "字号"),
            numberField(run, index, "fontWeight", "字重"),
            h("label", ["文字装饰", h("select", { value: run.style.textDecoration ?? "NONE", disabled: props.disabled, onChange: (event: Event) => commit(index, { textDecoration: (event.target as HTMLSelectElement).value as StyleRun["style"]["textDecoration"] }, "设置样式段装饰") }, [["NONE", "无"], ["UNDERLINE", "下划线"], ["STRIKETHROUGH", "删除线"]].map(([value, text]) => h("option", { value }, text)))]),
            h("label", ["字体变化", h("input", { type: "text", value: run.style.fontVariations ? JSON.stringify(run.style.fontVariations) : "", placeholder: "[{\"axis\":\"wght\",\"value\":400}]", disabled: props.disabled, onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value; const value = raw.trim() ? parseStyleRunJson(raw, isFontVariations) : []; if (value !== undefined) commit(index, { fontVariations: value }, "设置样式段字体变化") } })]),
            h("label", ["字体特性", h("input", { type: "text", value: run.style.fontFeatures ? JSON.stringify(run.style.fontFeatures) : "", placeholder: "[{\"tag\":\"liga\",\"enabled\":true}]", disabled: props.disabled, onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value; const value = raw.trim() ? parseStyleRunJson(raw, isFontFeatures) : []; if (value !== undefined) commit(index, { fontFeatures: value }, "设置样式段字体特性") } })])
          ]),
          h(PaintEditor, { adapter: props.adapter, node, target: "style_run_fills", runIndex: index, disabled: props.disabled })
        ]))
      })
    }
  }
})
