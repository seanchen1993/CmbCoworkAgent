import { createSVGNodes } from "@open-pencil/core/io/formats/svg"
import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import {
  CHART_CARD_BORDER,
  CHART_CARD_FILL,
  CHART_GRID,
  CHART_MUTED,
  CHART_TEXT,
  hexToColor,
  solidPaint,
  strokePaint
} from "./chart-colors"
import type { ChartSpec } from "./chart-types"

const CARD_WIDTH = 480
const CARD_HEIGHT = 320
const PLOT_LEFT = 52
const PLOT_TOP = 66
const PLOT_RIGHT = 22
const PLOT_BOTTOM = 48

const textPaint = (hex: string) => [solidPaint(hex)]

function textNode(graph: SceneGraph, parentId: string, name: string, text: string, x: number, y: number, width: number, size: number, color = CHART_TEXT, weight = 400) {
  return graph.createNode("TEXT", parentId, {
    name, text, x, y, width, height: Math.max(18, size * 1.4), fontSize: size,
    fontFamily: "Noto Sans SC", fontWeight: weight, fills: textPaint(color),
    textAlignHorizontal: "LEFT", textAutoResize: "HEIGHT"
  })
}

function lineNode(graph: SceneGraph, parentId: string, name: string, x: number, y: number, width: number, height: number, color = CHART_GRID, weight = 1) {
  return graph.createNode("LINE", parentId, {
    name, x, y, width, height, strokes: [strokePaint(color, weight)], strokeWeight: weight
  })
}

function rectangleNode(graph: SceneGraph, parentId: string, name: string, x: number, y: number, width: number, height: number, fill: string, stroke?: string) {
  return graph.createNode("RECTANGLE", parentId, {
    name, x, y, width: Math.max(1, width), height: Math.max(1, height),
    fills: [solidPaint(fill)], strokes: stroke ? [strokePaint(stroke)] : []
  })
}
function ellipseNode(graph: SceneGraph, parentId: string, name: string, x: number, y: number, width: number, height: number, fill: string, stroke?: string) {
  return graph.createNode("ELLIPSE", parentId, { name, x, y, width, height, fills: [solidPaint(fill)], strokes: stroke ? [strokePaint(stroke)] : [] })
}

function bounds(spec: ChartSpec) {
  const values = spec.series.flatMap((series) => series.values)
  const max = Math.max(1, ...values)
  const min = Math.min(0, ...values)
  return { min, max: max === min ? min + 1 : max }
}

function addGrid(graph: SceneGraph, frameId: string, spec: ChartSpec, plotWidth: number, plotHeight: number) {
  if (!spec.showGrid) return
  for (let index = 0; index <= 4; index++) {
    const y = PLOT_TOP + plotHeight * index / 4
    lineNode(graph, frameId, `图表/网格/${index}`, PLOT_LEFT, y, plotWidth, 0)
  }
  lineNode(graph, frameId, "图表/坐标轴/X", PLOT_LEFT, PLOT_TOP + plotHeight, plotWidth, 0, CHART_MUTED)
  lineNode(graph, frameId, "图表/坐标轴/Y", PLOT_LEFT, PLOT_TOP, 0, plotHeight, CHART_MUTED)
}

function addLegend(graph: SceneGraph, frameId: string, spec: ChartSpec) {
  if (!spec.showLegend) return
  let x = PLOT_LEFT
  spec.series.forEach((series, index) => {
    const color = spec.palette[index % spec.palette.length]
    rectangleNode(graph, frameId, `图表/图例色块/${series.id}`, x, 43, 9, 9, color)
    textNode(graph, frameId, `图表/图例/${series.id}`, series.name, x + 13, 39, 80, 10, CHART_MUTED)
    x += Math.max(72, series.name.length * 10 + 24)
  })
}

function addValueLabel(graph: SceneGraph, frameId: string, value: number, x: number, y: number, index: string) {
  textNode(graph, frameId, `图表/数值/${index}`, Number.isInteger(value) ? String(value) : value.toFixed(1), x, y, 52, 9, CHART_MUTED)
}

function addCartesianChart(graph: SceneGraph, frameId: string, spec: ChartSpec, plotWidth: number, plotHeight: number) {
  const range = bounds(spec)
  const span = range.max - range.min
  const baseline = PLOT_TOP + plotHeight * (range.max / span)
  addGrid(graph, frameId, spec, plotWidth, plotHeight)
  const count = spec.labels.length
  const slot = plotWidth / count
  const scaleY = (value: number) => PLOT_TOP + (range.max - value) / span * plotHeight
  if (spec.type === "bar") {
    if (spec.orientation === "horizontal") {
      const slotHeight = plotHeight / count
      const rangeX = Math.max(1, range.max - range.min)
      const scaleX = (value: number) => PLOT_LEFT + (value - range.min) / rangeX * plotWidth
      spec.labels.forEach((label, labelIndex) => {
        const seriesCount = spec.stacked ? 1 : spec.series.length
        const barHeight = Math.max(4, slotHeight * 0.62 / seriesCount)
        let stack = 0
        spec.series.forEach((series, seriesIndex) => {
          const value = series.values[labelIndex]
          const startValue = spec.stacked ? stack : 0
          stack += spec.stacked ? value : 0
          const x1 = scaleX(startValue)
          const x2 = scaleX(startValue + value)
          const y = PLOT_TOP + slotHeight * labelIndex + slotHeight * 0.19 + (spec.stacked ? 0 : seriesIndex * barHeight)
          const color = spec.palette[seriesIndex % spec.palette.length]
          rectangleNode(graph, frameId, `图表/系列/${series.id}/${label}`, Math.min(x1, x2), y, Math.abs(x2 - x1), barHeight, color)
          if (spec.showValueLabels) addValueLabel(graph, frameId, value, Math.max(PLOT_LEFT, x2 - 12), y - 12, `${series.id}/${label}`)
        })
        textNode(graph, frameId, `图表/标签/${label}`, label, 4, PLOT_TOP + slotHeight * labelIndex + slotHeight * 0.3, PLOT_LEFT - 10, 9, CHART_MUTED)
      })
      return
    }
    spec.labels.forEach((label, labelIndex) => {
      const seriesCount = spec.stacked ? 1 : spec.series.length
      const barWidth = Math.max(4, slot * 0.62 / seriesCount)
      let stack = 0
      spec.series.forEach((series, seriesIndex) => {
        const value = series.values[labelIndex]
        const startValue = spec.stacked ? stack : 0
        stack += spec.stacked ? value : 0
        const y1 = scaleY(startValue + value)
        const y2 = scaleY(startValue)
        const x = PLOT_LEFT + slot * labelIndex + slot * 0.19 + (spec.stacked ? 0 : seriesIndex * barWidth)
        const color = spec.palette[seriesIndex % spec.palette.length]
        rectangleNode(graph, frameId, `图表/系列/${series.id}/${label}`, x, Math.min(y1, y2), barWidth, Math.abs(y2 - y1), color)
        if (spec.showValueLabels) addValueLabel(graph, frameId, value, x, Math.min(y1, y2) - 12, `${series.id}/${label}`)
      })
    })
  } else {
    spec.series.forEach((series, seriesIndex) => {
      const points = series.values.map((value, index) => spec.orientation === "horizontal"
        ? { x: scaleY(value), y: PLOT_TOP + plotHeight - slot * (index + 0.5), value }
        : { x: PLOT_LEFT + slot * (index + 0.5), y: scaleY(value), value })
      const path = points.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ")
      const areaPath = `${path} L${(PLOT_LEFT + slot * (count - 0.5)).toFixed(2)} ${baseline.toFixed(2)} L${(PLOT_LEFT + slot * 0.5).toFixed(2)} ${baseline.toFixed(2)} Z`
      const color = spec.palette[seriesIndex % spec.palette.length]
      const svg = spec.type === "area"
        ? `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}"><path d="${areaPath}" fill="${color}" fill-opacity=".2" stroke="${color}" stroke-width="2"/></svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}"><path d="${path}" fill="none" stroke="${color}" stroke-width="2"/></svg>`
      const vector = createSVGNodes(graph, frameId, svg)
      if (vector) graph.updateNode(vector.id, { name: `图表/系列/${series.id}` })
      if (spec.showValueLabels) points.forEach((point, index) => addValueLabel(graph, frameId, point.value, point.x, point.y - 13, `${series.id}/${index}`))
    })
  }
  spec.labels.forEach((label, index) => textNode(graph, frameId, `图表/标签/${label}`, label, PLOT_LEFT + slot * index + slot * 0.2, PLOT_TOP + plotHeight + 10, slot * 0.8, 9, CHART_MUTED))
}

function addPieChart(graph: SceneGraph, frameId: string, spec: ChartSpec, plotWidth: number, plotHeight: number) {
  const values = spec.series[0].values
  const total = Math.max(1, values.reduce((sum, value) => sum + value, 0))
  const radius = Math.min(plotWidth, plotHeight) * 0.36
  const cx = PLOT_LEFT + plotWidth * 0.48
  const cy = PLOT_TOP + plotHeight * 0.48
  let angle = -Math.PI / 2
  values.forEach((value, index) => {
    if (values.length === 1 && value / total >= 0.9999) {
      ellipseNode(graph, frameId, `图表/扇区/${spec.labels[index]}`, cx - radius, cy - radius, radius * 2, radius * 2, spec.palette[index % spec.palette.length], "#ffffff")
      if (spec.type === "donut") ellipseNode(graph, frameId, `图表/扇区/${spec.labels[index]}/内圈`, cx - radius * .56, cy - radius * .56, radius * 1.12, radius * 1.12, CHART_CARD_FILL)
      angle += Math.PI * 2
      return
    }
    const next = angle + value / total * Math.PI * 2
    const large = next - angle > Math.PI ? 1 : 0
    const x1 = cx + radius * Math.cos(angle)
    const y1 = cy + radius * Math.sin(angle)
    const x2 = cx + radius * Math.cos(next)
    const y2 = cy + radius * Math.sin(next)
    const inner = spec.type === "donut" ? radius * 0.56 : 0
    const color = spec.palette[index % spec.palette.length]
    const path = inner
      ? `M ${x1} ${y1} A ${radius} ${radius} 0 ${large} 1 ${x2} ${y2} L ${cx + inner * Math.cos(next)} ${cy + inner * Math.sin(next)} A ${inner} ${inner} 0 ${large} 0 ${cx + inner * Math.cos(angle)} ${cy + inner * Math.sin(angle)} Z`
      : `M ${cx} ${cy} L ${x1} ${y1} A ${radius} ${radius} 0 ${large} 1 ${x2} ${y2} Z`
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}"><path d="${path}" fill="${color}" stroke="#ffffff" stroke-width="1"/></svg>`
    const vector = createSVGNodes(graph, frameId, svg)
    if (vector) graph.updateNode(vector.id, { name: `图表/扇区/${spec.labels[index]}` })
    if (spec.showValueLabels) {
      const mid = (angle + next) / 2
      addValueLabel(graph, frameId, value, cx + Math.cos(mid) * radius * .8, cy + Math.sin(mid) * radius * .8, `pie/${index}`)
    }
    angle = next
  })
  spec.labels.forEach((label, index) => {
    const x = CARD_WIDTH - 120
    const y = PLOT_TOP + index * 18
    rectangleNode(graph, frameId, `图表/图例色块/${label}`, x, y, 9, 9, spec.palette[index % spec.palette.length])
    textNode(graph, frameId, `图表/图例/${label}`, label, x + 13, y - 2, 90, 10, CHART_MUTED)
  })
}

export function clearChartChildren(graph: SceneGraph, frame: SceneNode): void {
  for (const childId of [...frame.childIds]) graph.deleteNode(childId)
}

export function regenerateChartChildren(graph: SceneGraph, frame: SceneNode, spec: ChartSpec): void {
  if (frame.type !== "FRAME") throw new Error("图表容器必须是 FRAME")
  clearChartChildren(graph, frame)
  graph.updateNode(frame.id, { width: CARD_WIDTH, height: CARD_HEIGHT })
  rectangleNode(graph, frame.id, "图表/卡片背景", 0, 0, CARD_WIDTH, CARD_HEIGHT, CHART_CARD_FILL, CHART_CARD_BORDER)
  textNode(graph, frame.id, "图表/标题", spec.title, 20, 16, 300, 16, CHART_TEXT, 600)
  const plotWidth = CARD_WIDTH - PLOT_LEFT - PLOT_RIGHT
  const plotHeight = CARD_HEIGHT - PLOT_TOP - PLOT_BOTTOM
  if (spec.type === "pie" || spec.type === "donut") addPieChart(graph, frame.id, spec, plotWidth, plotHeight)
  else addCartesianChart(graph, frame.id, { ...spec, orientation: spec.type === "line" || spec.type === "area" ? "vertical" : spec.orientation }, plotWidth, plotHeight)
  if (spec.type !== "pie" && spec.type !== "donut") addLegend(graph, frame.id, spec)
}

export const chartCardSize = { width: CARD_WIDTH, height: CARD_HEIGHT }
