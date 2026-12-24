import type { Editor } from "@open-pencil/core"
import type { SceneGraph } from "@open-pencil/scene-graph"
import { chartCardSize, regenerateChartChildren } from "./chart-generator"
import { readChartSpec, writeChartSpec } from "./chart-plugin-data"
import { defaultChartSpec, chartTypeLabels, type ChartSpec, type ChartType } from "./chart-types"
import { validateChartSpec } from "./chart-schema"

export * from "./chart-colors"
export * from "./chart-generator"
export * from "./chart-plugin-data"
export * from "./chart-schema"
export * from "./chart-types"

export type ChartEditRunner = <T>(label: string, edit: () => T) => T | undefined

function selectedContainer(editor: Editor) {
  const selected = editor.getSelectedNodes().find((node) =>
    node.type !== "CANVAS" && editor.graph.isContainer(node.id) && !node.locked && !editor.graph.closest(node.id, (ancestor) => ancestor.locked)
  )
  return selected ?? editor.graph.getNode(editor.state.currentPageId)
}

function chartPosition(editor: Editor, parentId: string) {
  const { width, height } = editor.getViewportSize()
  const chrome = editor.getViewportChrome()
  const center = editor.screenToCanvas(
    (chrome.left + width - chrome.right) / 2,
    (chrome.top + height - chrome.bottom) / 2
  )
  const parent = editor.graph.getNode(parentId)
  const absolute = editor.graph.getAbsolutePosition(parentId)
  let x = center.x - absolute.x - chartCardSize.width / 2
  let y = center.y - absolute.y - chartCardSize.height / 2
  if (parent && parent.type !== "CANVAS") {
    x = Math.max(12, Math.min(x, Math.max(12, parent.width - chartCardSize.width - 12)))
    y = Math.max(12, Math.min(y, Math.max(12, parent.height - chartCardSize.height - 12)))
  }
  return { x, y }
}

export function insertChart(
  editor: Editor,
  runEdit: ChartEditRunner,
  type: ChartType
): string | undefined {
  return runEdit("插入图表", () => {
    const parent = selectedContainer(editor)
    if (!parent) throw new Error("找不到图表容器")
    const position = chartPosition(editor, parent.id)
    const spec = defaultChartSpec(type)
    const frame = editor.graph.createNode("FRAME", parent.id, {
      name: spec.title,
      x: position.x,
      y: position.y,
      width: chartCardSize.width,
      height: chartCardSize.height,
      fills: [],
      strokes: []
    })
    writeChartSpec(editor.graph, frame, spec)
    regenerateChartChildren(editor.graph, frame, spec)
    editor.select([frame.id])
    return frame.id
  })
}

export function updateChart(
  editor: Editor,
  runEdit: ChartEditRunner,
  frameId: string,
  nextSpec: ChartSpec
): boolean {
  const validated = validateChartSpec(nextSpec)
  const result = runEdit("编辑图表", () => {
    const frame = editor.graph.getNode(frameId)
    if (!frame || frame.type !== "FRAME") throw new Error("图表容器不存在")
    writeChartSpec(editor.graph, frame, validated)
    regenerateChartChildren(editor.graph, frame, validated)
    editor.select([frame.id])
    return true
  })
  return result === true
}

export function chartDescription(frame: Parameters<typeof readChartSpec>[0]): string | undefined {
  const spec = readChartSpec(frame)
  return spec ? chartTypeLabels[spec.type] : undefined
}
