import type { SceneNode } from "@open-pencil/scene-graph"
import { h } from "vue"
import { PIXSO_IMPORT_PLUGIN_ID } from "../../../../src/shared/design-canvas-pixso-ipc"
import { CanvasIcon } from "./icons/CanvasIcon"
import type { CanvasIconName } from "./icons/canvas-icon-registry"
import { readChartSpec } from "../charts/chart-plugin-data"
import { chartTypeLabels } from "../charts/chart-types"

type LayerIcon = CanvasIconName
type LayerLabel = { icon: LayerIcon; label: string }

const types: Record<SceneNode["type"], LayerLabel> = {
  CANVAS: { icon: "page", label: "页面" },
  FRAME: { icon: "frame", label: "画框" },
  GROUP: { icon: "group", label: "组" },
  COMPONENT: { icon: "component", label: "组件" },
  COMPONENT_SET: { icon: "componentSet", label: "组件集" },
  INSTANCE: { icon: "instance", label: "实例" },
  SECTION: { icon: "section", label: "区段" },
  BOOLEAN_OPERATION: { icon: "boolean", label: "布尔运算" },
  VECTOR: { icon: "vector", label: "矢量" },
  TEXT: { icon: "text", label: "文字" },
  RECTANGLE: { icon: "rectangle", label: "矩形" },
  ROUNDED_RECTANGLE: { icon: "roundedRectangle", label: "圆角矩形" },
  ELLIPSE: { icon: "ellipse", label: "椭圆" },
  LINE: { icon: "line", label: "直线" },
  POLYGON: { icon: "polygon", label: "多边形" },
  STAR: { icon: "star", label: "星形" },
  CONNECTOR: { icon: "connector", label: "连接线" },
  SHAPE_WITH_TEXT: { icon: "text", label: "文字形状" },
  STICKY: { icon: "note", label: "便签" }
}

export function describeLayer(
  node: Pick<SceneNode, "type" | "layoutMode" | "layoutWrap" | "layoutGrids"> &
    Partial<Pick<SceneNode, "pluginData">>,
  parent?: Pick<SceneNode, "type">
) {
  const chartSpec = node.type === "FRAME" ? readChartSpec(node) : undefined
  const expandedInstance = node.type === "FRAME" && node.pluginData?.some(
    ({ pluginId, key, value }) => pluginId === PIXSO_IMPORT_PLUGIN_ID && key === "originalType" && value === "INSTANCE"
  )
  const type: LayerLabel = expandedInstance
    ? { icon: "instance", label: "Pixso 实例 · 已展开" }
    : chartSpec
      ? { icon: "chart", label: chartTypeLabels[chartSpec.type] }
    : node.type === "FRAME" && parent?.type === "CANVAS"
      ? { icon: "artboard", label: "画板" }
      : Object.hasOwn(types, node.type)
        ? types[node.type]
        : { icon: "frame", label: "图层" }
  let layout: LayerLabel | undefined
  if (node.layoutMode === "GRID") {
    layout = { icon: "grid", label: "网格自动布局" }
  } else if (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL") {
    const horizontal = node.layoutMode === "HORIZONTAL"
    const wrap = node.layoutWrap === "WRAP"
    layout = {
      icon: wrap ? "wrap" : horizontal ? "horizontal" : "vertical",
      label: (horizontal ? "横向" : "纵向") + (wrap ? "换行" : "") + "自动布局"
    }
  }
  const guides: LayerLabel | undefined =
    node.layoutGrids?.length ? { icon: "guides", label: "布局辅助网格" } : undefined
  return {
    ...type,
    layout,
    guides,
    description: [type.label, layout?.label, guides?.label].filter(Boolean).join(" · ")
  }
}

export function layerIcon(icon: LayerIcon) {
  return h(CanvasIcon, {
    class: "layer-icon",
    "data-layer-icon": icon,
    name: icon,
    size: 16,
    strokeWidth: 1.25
  })
}
