import type { SceneNode } from "@open-pencil/scene-graph"

export const CHART_PLUGIN_ID = "cmb-design-chart" as const
export const CHART_PLUGIN_KEY = "spec" as const
export const CHART_SCHEMA_VERSION = 1 as const

export type ChartType = "bar" | "line" | "area" | "pie" | "donut"
export type ChartInsertType = ChartType
export type ChartOrientation = "vertical" | "horizontal"

export interface ChartSeries {
  id: string
  name: string
  values: number[]
}

export interface ChartSpec {
  schemaVersion: 1
  type: ChartType
  title: string
  labels: string[]
  series: ChartSeries[]
  palette: string[]
  showGrid: boolean
  showLegend: boolean
  showValueLabels: boolean
  orientation: ChartOrientation
  stacked: boolean
}

export type ChartFrame = SceneNode & { type: "FRAME" }

export const chartTypeLabels: Record<ChartType, string> = {
  bar: "柱状图",
  line: "折线图",
  area: "面积图",
  pie: "饼图",
  donut: "环形图"
}

export function defaultChartSpec(type: ChartType = "bar"): ChartSpec {
  return {
    schemaVersion: CHART_SCHEMA_VERSION,
    type,
    title: chartTypeLabels[type],
    labels: ["一月", "二月", "三月", "四月", "五月"],
    series: [{ id: "series-1", name: "系列 1", values: [24, 38, 31, 46, 52] }],
    palette: ["#3b82f6", "#8b5cf6", "#10b981", "#f59e0b", "#ef4444"],
    showGrid: true,
    showLegend: true,
    showValueLabels: false,
    orientation: "vertical",
    stacked: false
  }
}
