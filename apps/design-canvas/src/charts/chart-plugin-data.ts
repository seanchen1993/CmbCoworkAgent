import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { CHART_PLUGIN_ID, CHART_PLUGIN_KEY, type ChartSpec } from "./chart-types"
import { validateChartSpec } from "./chart-schema"

export function readChartSpec(node: Pick<SceneNode, "type"> & Partial<Pick<SceneNode, "pluginData">>): ChartSpec | undefined {
  if (node.type !== "FRAME") return undefined
  const entry = node.pluginData?.find(({ pluginId, key }) => pluginId === CHART_PLUGIN_ID && key === CHART_PLUGIN_KEY)
  if (!entry) return undefined
  try {
    return validateChartSpec(JSON.parse(entry.value))
  } catch {
    return undefined
  }
}

export function writeChartSpec(graph: SceneGraph, node: SceneNode, spec: ChartSpec): void {
  const validated = validateChartSpec(spec)
  const pluginData = node.pluginData.filter(
    ({ pluginId, key }) => pluginId !== CHART_PLUGIN_ID || key !== CHART_PLUGIN_KEY
  )
  pluginData.push({ pluginId: CHART_PLUGIN_ID, key: CHART_PLUGIN_KEY, value: JSON.stringify(validated) })
  graph.updateNode(node.id, { pluginData })
}

export function isChartFrame(node: Pick<SceneNode, "type" | "pluginData">): boolean {
  return readChartSpec(node) !== undefined
}
