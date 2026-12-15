import type { SceneNode } from "@open-pencil/scene-graph"
import { h } from "vue"
import { PIXSO_IMPORT_PLUGIN_ID } from "../../../../src/shared/design-canvas-pixso-ipc"

const icons = {
  artboard: "M6 2v12m4-12v12M2 6h12M2 10h12",
  frame: "M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4",
  page: "M4 2h6l3 3v9H4zM10 2v4h3",
  group: "M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4M5 8h6",
  component: "M8 2l6 6-6 6-6-6zM8 5l3 3-3 3-3-3z",
  componentSet: "M8 1l3 3-3 3-3-3zM4 5l3 3-3 3-3-3zM12 5l3 3-3 3-3-3zM8 9l3 3-3 3-3-3z",
  instance: "M8 2l6 6-6 6-6-6z",
  section: "M2 4h12v10H2zM2 4V2h5v2",
  boolean: "M8 5h5v8H5V8m0 0H2V2h6v6z",
  vector: "M3 12l4-8 6 7M2 11h2v2H2zM6 3h2v2H6zM12 10h2v2h-2z",
  text: "M3 5V3h10v2M8 3v10m-3 0h6",
  rectangle: "M2 3h12v10H2z",
  roundedRectangle: "M5 3h6a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3z",
  ellipse: "M14 8a6 5 0 1 1-12 0 6 5 0 1 1 12 0z",
  line: "M3 13 13 3",
  polygon: "M8 2l6 4v5l-6 3-6-3V6z",
  star: "M8 1.8l1.8 3.8 4.2.6-3 3 .7 4.3L8 11.4l-3.7 2.1.7-4.3-3-3 4.2-.6z",
  connector: "M1 5h6v6h8m-3-3 3 3-3 3",
  note: "M3 2h10v8l-4 4H3zM9 14v-4h4",
  horizontal: "M2 2v12m12-12v12M5 5h2v6H5zm4 0h2v6H9z",
  vertical: "M2 2h12M2 14h12M5 5h6v2H5zm0 4h6v2H5z",
  wrap: "M2 4h8a3 3 0 0 1 0 6H5m2-2-2 2 2 2",
  grid: "M2 2h12v12H2zM8 2v12M2 8h12",
  guides: "M3 2v12M8 2v12m5-12v12M2 5h12M2 11h12"
}

type LayerIcon = keyof typeof icons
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
  const expandedInstance = node.type === "FRAME" && node.pluginData?.some(
    ({ pluginId, key, value }) => pluginId === PIXSO_IMPORT_PLUGIN_ID && key === "originalType" && value === "INSTANCE"
  )
  const type: LayerLabel = expandedInstance
    ? { icon: "instance", label: "Pixso 实例 · 已展开" }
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
  return h("svg", {
    class: "layer-icon",
    "data-layer-icon": icon,
    "aria-hidden": "true",
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.25,
    "stroke-linecap": "round",
    "stroke-linejoin": "round"
  }, [h("path", { d: icons[icon] })])
}
