import {
  CHART_SCHEMA_VERSION,
  type ChartOrientation,
  type ChartSpec,
  type ChartType
} from "./chart-types"

const chartTypes: readonly ChartType[] = ["bar", "line", "area", "pie", "donut"]
const orientations: readonly ChartOrientation[] = ["vertical", "horizontal"]
const colorPattern = /^#[0-9a-f]{6}$/i

export function isChartSpec(value: unknown): value is ChartSpec {
  try {
    validateChartSpec(value)
    return true
  } catch {
    return false
  }
}

export function validateChartSpec(value: unknown): ChartSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("图表配置无效")
  const candidate = value as Partial<ChartSpec>
  if (candidate.schemaVersion !== CHART_SCHEMA_VERSION) throw new Error("不支持的图表配置版本")
  if (!chartTypes.includes(candidate.type as ChartType)) throw new Error("图表类型无效")
  if (typeof candidate.title !== "string" || candidate.title.length > 256) throw new Error("图表标题无效")
  if (!Array.isArray(candidate.labels) || candidate.labels.length < 1 || candidate.labels.length > 512 ||
      candidate.labels.some((label) => typeof label !== "string" || label.length > 256)) {
    throw new Error("图表标签无效")
  }
  if (!Array.isArray(candidate.series) || candidate.series.length < 1 || candidate.series.length > 16) {
    throw new Error("图表系列无效")
  }
  const series = candidate.series.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("图表系列无效")
    const item = entry as { id?: unknown; name?: unknown; values?: unknown }
    if (typeof item.id !== "string" || !item.id || item.id.length > 128 ||
        typeof item.name !== "string" || item.name.length > 256 ||
        !Array.isArray(item.values) || item.values.length !== candidate.labels!.length ||
        item.values.some((number) => typeof number !== "number" || !Number.isFinite(number))) {
      throw new Error("图表系列数据无效")
    }
    return { id: item.id, name: item.name, values: [...item.values] as number[] }
  })
  if ((candidate.type === "pie" || candidate.type === "donut") &&
      (series.length !== 1 || series[0].values.some((value) => value < 0))) {
    throw new Error("饼图和环形图需要一个非负数据系列")
  }
  if (!Array.isArray(candidate.palette) || candidate.palette.length < 1 || candidate.palette.length > 32 ||
      candidate.palette.some((color) => typeof color !== "string" || !colorPattern.test(color))) {
    throw new Error("图表调色板无效")
  }
  if (typeof candidate.showGrid !== "boolean" || typeof candidate.showLegend !== "boolean" ||
      typeof candidate.showValueLabels !== "boolean" || !orientations.includes(candidate.orientation as ChartOrientation) ||
      typeof candidate.stacked !== "boolean") {
    throw new Error("图表显示选项无效")
  }
  return {
    schemaVersion: CHART_SCHEMA_VERSION,
    type: candidate.type as ChartType,
    title: candidate.title,
    labels: [...candidate.labels],
    series,
    palette: [...candidate.palette],
    showGrid: candidate.showGrid,
    showLegend: candidate.showLegend,
    showValueLabels: candidate.showValueLabels,
    orientation: candidate.orientation as ChartOrientation,
    stacked: candidate.stacked
  }
}
