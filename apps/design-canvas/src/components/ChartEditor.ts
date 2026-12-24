import { defineComponent, h, type PropType } from "vue"
import type { ChartSpec, ChartType } from "../charts/chart-types"
import { chartTypeLabels } from "../charts/chart-types"

export const ChartEditor = defineComponent({
  name: "ChartEditor",
  props: {
    spec: { type: Object as PropType<ChartSpec>, required: true },
    disabled: Boolean,
    onChange: { type: Function as PropType<(patch: Partial<ChartSpec>) => void>, required: true }
  },
  setup(props) {
    const emitPatch = (patch: Partial<ChartSpec>) => {
      let next = { ...props.spec, ...patch }
      if (patch.labels) {
        const labels = patch.labels.length ? patch.labels : ["项目 1"]
        next = { ...next, labels, series: next.series.map((series) => ({ ...series, values: labels.map((_, index) => series.values[index] ?? 0) })) }
      }
      if (next.type === "pie" || next.type === "donut") {
        const first = next.series[0] ?? { id: "series-1", name: "系列 1", values: [] }
        next = { ...next, series: [{ ...first, values: next.labels.map((_, index) => Math.max(0, first.values[index] ?? 0)) }], orientation: "vertical", stacked: false }
      }
      if (patch.orientation && (next.type === "pie" || next.type === "donut")) next.orientation = "vertical"
      props.onChange(next.type === "pie" || next.type === "donut" || patch.labels ? next : patch)
    }
    const commitText = (field: "title" | "labels", event: Event) => {
      const value = (event.target as HTMLInputElement).value
      if (field === "title") emitPatch({ title: value })
      else emitPatch({ labels: value.split(",").map((item) => item.trim()).filter(Boolean) })
    }
    const commitSeriesName = (index: number, event: Event) => {
      const series = props.spec.series.map((item, itemIndex) =>
        itemIndex === index ? { ...item, name: (event.target as HTMLInputElement).value } : item
      )
      emitPatch({ series })
    }
    const commitSeriesValues = (index: number, event: Event) => {
      const values = (event.target as HTMLInputElement).value.split(",").map((item) => Number(item.trim()))
      if (values.some((value) => !Number.isFinite(value))) return
      const series = props.spec.series.map((item, itemIndex) =>
        itemIndex === index ? { ...item, values } : item
      )
      emitPatch({ series })
    }
    const commitPalette = (index: number, event: Event) => {
      const palette = [...props.spec.palette]
      palette[index] = (event.target as HTMLInputElement).value
      emitPatch({ palette })
    }
    const addSeries = () => {
      if (props.spec.series.length >= 16) return
      emitPatch({
        series: [...props.spec.series, {
          id: `series-${Date.now()}`,
          name: `系列 ${props.spec.series.length + 1}`,
          values: props.spec.labels.map(() => 0)
        }]
      })
    }
    const removeSeries = (index: number) => {
      if (props.spec.series.length <= 1) return
      emitPatch({ series: props.spec.series.filter((_, itemIndex) => itemIndex !== index) })
    }
    const checkbox = (label: string, field: "showGrid" | "showLegend" | "showValueLabels" | "stacked") => h("label", { class: "chart-editor-check" }, [
      h("input", {
        type: "checkbox",
        checked: props.spec[field],
        disabled: props.disabled || (field === "stacked" && !["bar", "area"].includes(props.spec.type)),
        onChange: (event: Event) => emitPatch({ [field]: (event.target as HTMLInputElement).checked })
      }),
      label
    ])
    return () => h("section", { class: "chart-editor" }, [
      h("h3", "图表"),
      h("label", ["类型", h("select", {
        value: props.spec.type,
        disabled: props.disabled,
        onChange: (event: Event) => emitPatch({ type: (event.target as HTMLSelectElement).value as ChartType })
      }, Object.entries(chartTypeLabels).map(([value, label]) => h("option", { value }, label)))]),
      h("label", ["标题", h("input", {
        type: "text", value: props.spec.title, disabled: props.disabled,
        onBlur: (event: Event) => commitText("title", event), onKeydown: (event: KeyboardEvent) => {
          if (event.key === "Enter") (event.target as HTMLInputElement).blur()
        }
      })]),
      h("label", ["标签（逗号分隔）", h("input", {
        type: "text", value: props.spec.labels.join(", "), disabled: props.disabled,
        onBlur: (event: Event) => commitText("labels", event)
      })]),
      h("div", { class: "chart-editor-series" }, [
        h("div", { class: "chart-editor-subtitle" }, ["数据系列", h("button", { type: "button", disabled: props.disabled, onClick: addSeries }, "+ 添加")]),
        ...props.spec.series.map((series, index) => h("div", { class: "chart-editor-series-row", key: series.id }, [
          h("input", { type: "text", value: series.name, disabled: props.disabled, "aria-label": `系列 ${index + 1}名称`, onBlur: (event: Event) => commitSeriesName(index, event) }),
          h("input", { type: "text", inputmode: "decimal", value: series.values.join(", "), disabled: props.disabled, "aria-label": `系列 ${index + 1}数值`, onBlur: (event: Event) => commitSeriesValues(index, event) }),
          h("button", { type: "button", disabled: props.disabled || props.spec.series.length <= 1, "aria-label": "删除系列", onClick: () => removeSeries(index) }, "−")
        ]))
      ]),
      h("div", { class: "chart-editor-palette" }, [
        h("div", { class: "chart-editor-subtitle" }, "调色板"),
        ...props.spec.palette.slice(0, 12).map((color, index) => h("label", { key: index, class: "chart-editor-color" }, [
          h("input", { type: "color", value: color, disabled: props.disabled, onChange: (event: Event) => commitPalette(index, event) }),
          h("span", color)
        ]))
      ]),
      h("div", { class: "chart-editor-options" }, [
        checkbox("显示网格", "showGrid"),
        checkbox("显示图例", "showLegend"),
        checkbox("显示数值", "showValueLabels"),
        checkbox("堆叠", "stacked")
      ]),
      h("label", ["方向", h("select", {
        value: props.spec.orientation, disabled: props.disabled || props.spec.type === "pie" || props.spec.type === "donut" || props.spec.type === "line" || props.spec.type === "area",
        onChange: (event: Event) => emitPatch({ orientation: (event.target as HTMLSelectElement).value as ChartSpec["orientation"] })
      }, [h("option", { value: "vertical" }, "纵向"), h("option", { value: "horizontal" }, "横向")])])
    ])
  }
})
