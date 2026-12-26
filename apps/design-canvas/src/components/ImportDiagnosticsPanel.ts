import { defineComponent, h, ref, type PropType } from "vue"
import type { CanvasDiagnostic } from "../../../../src/shared/design-canvas"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export function filterDiagnostics(items: readonly CanvasDiagnostic[], severity: "all" | CanvasDiagnostic["severity"]): CanvasDiagnostic[] {
  return severity === "all" ? [...items] : items.filter((item) => item.severity === severity)
}
export function formatDiagnosticsReport(items: readonly CanvasDiagnostic[]): string {
  return items.map((item) => `[${item.severity.toUpperCase()}] ${item.code}: ${item.message}${item.nodeId ? ` (node ${item.nodeId})` : ""}${item.pageId ? ` (page ${item.pageId})` : ""}`).join("\n")
}
export function diagnosticFocusMessage(hasNode: boolean): string | undefined {
  return hasNode ? undefined : "诊断关联的图层已不存在"
}

export const ImportDiagnosticsPanel = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const expanded = ref(false)
    const severity = ref<"all" | CanvasDiagnostic["severity"]>("all")
    const copy = async () => {
      const report = formatDiagnosticsReport(props.adapter.diagnostics.items)
      if (report && typeof navigator !== "undefined" && navigator.clipboard) await navigator.clipboard.writeText(report)
    }
    const focus = (item: CanvasDiagnostic) => {
      if (item.nodeId && props.adapter.editor.graph.getNode(item.nodeId)) {
        props.adapter.selectLayer(item.nodeId, false)
        return
      }
      props.adapter.ui.message = diagnosticFocusMessage(false)!
    }
    return () => {
      void props.adapter.ui.version
      const state = props.adapter.diagnostics
      if (!state.items.length) return null
      const items = filterDiagnostics(state.items, severity.value)
      return h("section", { class: ["import-diagnostics-panel", expanded.value && "is-expanded"], "aria-label": "导入诊断" }, [
        h("button", { type: "button", class: "import-diagnostics-summary", onClick: () => { expanded.value = !expanded.value } }, [`${state.source} 诊断（${state.items.length}）`, state.truncated ? " · 已截断" : "", h("span", expanded.value ? "⌃" : "⌄")]),
        expanded.value ? h("div", { class: "import-diagnostics-body" }, [
          h("div", { class: "import-diagnostics-actions" }, [h("select", { value: severity.value, onChange: (event: Event) => { severity.value = (event.target as HTMLSelectElement).value as typeof severity.value } }, [["all", "全部"], ["error", "错误"], ["warning", "警告"], ["info", "提示"]].map(([value, label]) => h("option", { value }, label))), h("button", { type: "button", onClick: copy }, "复制报告")]),
          h("ul", { class: "import-diagnostics-list" }, items.map((item, index) => h("li", { key: `${item.code}:${item.nodeId ?? ""}:${index}`, class: `diagnostic-${item.severity}` }, [h("span", { class: "diagnostic-message" }, `${item.message} · ${item.code}`), item.nodeId || item.pageId ? h("button", { type: "button", onClick: () => focus(item) }, item.nodeId ? `定位 ${item.nodeId}` : `页面 ${item.pageId}`) : null]))),
          !items.length ? h("p", { class: "editor-empty" }, "当前筛选没有诊断") : null
        ]) : null
      ])
    }
  }
})
