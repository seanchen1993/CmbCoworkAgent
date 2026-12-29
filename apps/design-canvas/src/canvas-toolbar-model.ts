import type { EditorCommandId } from "@open-pencil/vue/editor/commands"
import type { Tool } from "@open-pencil/core"
import type { CanvasIconName } from "./components/icons/canvas-icon-registry"
import type { ChartInsertType } from "./canvas-ui-types"

export type PixsoToolbarMenuId = "all" | "shapes" | "text" | "chart" | "boolean" | "edit" | "zoom"

export type PixsoToolbarMenuItem = {
  id: string
  label: string
  icon: CanvasIconName
  shortcut?: string
  tool?: Tool
  command?: EditorCommandId
  chartType?: ChartInsertType
  action?: "image" | "node-edit" | "clip-content"
  separatorBefore?: boolean
}

export const pixsoToolbarGroups = {
  layout: [
    { id: "FRAME", label: "容器", icon: "frameHash", shortcut: "F, A", tool: "FRAME" as Tool },
    { id: "SECTION", label: "分区", icon: "section", shortcut: "Shift S", tool: "SECTION" as Tool }
  ],
  shapes: [
    { id: "RECTANGLE", label: "矩形", icon: "rectangle", shortcut: "R", tool: "RECTANGLE" as Tool },
    { id: "ELLIPSE", label: "圆形", icon: "ellipse", shortcut: "O", tool: "ELLIPSE" as Tool },
    { id: "LINE", label: "直线", icon: "line", shortcut: "L", tool: "LINE" as Tool },
    { id: "CONNECTOR", label: "箭头", icon: "arrow", shortcut: "Shift L", tool: "CONNECTOR" as Tool },
    { id: "POLYGON", label: "多边形", icon: "polygonTriangle", tool: "POLYGON" as Tool },
    { id: "STAR", label: "星形", icon: "star", tool: "STAR" as Tool }
  ],
  draw: [
    { id: "PEN", label: "钢笔", icon: "pen", shortcut: "P", tool: "PEN" as Tool },
    { id: "PENCIL", label: "铅笔", icon: "pencil", shortcut: "Shift P", tool: "PENCIL" as Tool }
  ],
  text: [
    { id: "TEXT", label: "文本", icon: "textSerif", shortcut: "T", tool: "TEXT" as Tool }
  ],
  edit: [
    { id: "NODE_EDIT", label: "编辑对象", icon: "editObject", shortcut: "Enter", action: "node-edit" as const },
    { id: "OUTLINE", label: "描边转轮廓", icon: "vector", shortcut: "Shift Ctrl O", command: "selection.outlineStroke" as EditorCommandId },
    { id: "DUPLICATE", label: "重复对象", icon: "component", shortcut: "Ctrl D", command: "selection.duplicate" as EditorCommandId }
  ]
} as const

export const pixsoAllToolsMenu: readonly PixsoToolbarMenuItem[] = [
  ...pixsoToolbarGroups.layout,
  { ...pixsoToolbarGroups.shapes[0], separatorBefore: true },
  ...pixsoToolbarGroups.shapes.slice(1),
  ...pixsoToolbarGroups.draw,
  { ...pixsoToolbarGroups.text[0], separatorBefore: true },
  { id: "CONNECTOR", label: "连接线", icon: "connector", tool: "CONNECTOR" as Tool },
  { id: "SCALE", label: "缩放", icon: "scale", shortcut: "K", tool: "SCALE" as Tool },
  { id: "EYEDROPPER", label: "取色器", icon: "eyedropper", shortcut: "I", tool: "EYEDROPPER" as Tool },
  { id: "CHART_BAR", label: "柱状图", icon: "chartBar", chartType: "bar", separatorBefore: true },
  { id: "CHART_LINE", label: "折线图", icon: "chartLine", chartType: "line" },
  { id: "CHART_AREA", label: "面积图", icon: "chartArea", chartType: "area" },
  { id: "CHART_PIE", label: "饼图", icon: "chartPie", chartType: "pie" },
  { id: "CHART_DONUT", label: "环形图", icon: "chartDonut", chartType: "donut" }
]

export const pixsoShapesMenu: readonly PixsoToolbarMenuItem[] = [
  ...pixsoToolbarGroups.shapes,
  { id: "IMAGE", label: "插入图片", icon: "image", shortcut: "Ctrl Shift K", action: "image", separatorBefore: true }
]

export const pixsoTextMenu: readonly PixsoToolbarMenuItem[] = [...pixsoToolbarGroups.text]

export const pixsoChartMenu: readonly PixsoToolbarMenuItem[] = [
  { id: "CHART_BAR", label: "柱状图", icon: "chartBar", chartType: "bar" },
  { id: "CHART_LINE", label: "折线图", icon: "chartLine", chartType: "line" },
  { id: "CHART_AREA", label: "面积图", icon: "chartArea", chartType: "area" },
  { id: "CHART_PIE", label: "饼图", icon: "chartPie", chartType: "pie" },
  { id: "CHART_DONUT", label: "环形图", icon: "chartDonut", chartType: "donut" }
]

export const pixsoBooleanMenu: readonly PixsoToolbarMenuItem[] = [
  { id: "UNION", label: "联集", icon: "booleanUnion", shortcut: "Ctrl Shift U", command: "selection.booleanUnion" },
  { id: "SUBTRACT", label: "减去顶层", icon: "booleanSubtract", shortcut: "Ctrl Shift S", command: "selection.booleanSubtract" },
  { id: "INTERSECT", label: "交集", icon: "booleanIntersect", shortcut: "Alt Shift I", command: "selection.booleanIntersect" },
  { id: "EXCLUDE", label: "差集", icon: "booleanExclude", shortcut: "Ctrl Shift X", command: "selection.booleanExclude" },
  { id: "FLATTEN", label: "路径拼合", icon: "booleanFlatten", shortcut: "Ctrl E", command: "selection.flatten", separatorBefore: true }
]

export const pixsoEditObjectMenu: readonly PixsoToolbarMenuItem[] = pixsoToolbarGroups.edit

export const pixsoShortcutHints: Readonly<Record<string, string>> = {
  FRAME: "F, A",
  SECTION: "Shift S",
  RECTANGLE: "R",
  ELLIPSE: "O",
  LINE: "L",
  CONNECTOR: "Shift L",
  PEN: "P",
  PENCIL: "Shift P",
  TEXT: "T",
  SCALE: "K",
  EYEDROPPER: "I",
  "selection.createComponent": "Ctrl Alt K",
  "selection.booleanUnion": "Ctrl Shift U",
  "selection.booleanSubtract": "Ctrl Shift S",
  "selection.booleanIntersect": "Alt Shift I",
  "selection.booleanExclude": "Ctrl Shift X",
  "selection.flatten": "Ctrl E",
  "selection.outlineStroke": "Shift Ctrl O",
  "selection.duplicate": "Ctrl D"
}

export function clampToolbarMenuPosition(
  rect: { left: number; top: number; right: number; bottom: number },
  viewport: { width: number; height: number },
  menuSize: { width: number; height: number }
) {
  const gap = 6
  const left = Math.max(8, Math.min(rect.left, viewport.width - menuSize.width - 8))
  const below = rect.bottom + gap
  const top = below + menuSize.height <= viewport.height - 8
    ? below
    : Math.max(8, rect.top - menuSize.height - gap)
  return { left, top }
}
