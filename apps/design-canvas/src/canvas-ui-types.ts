import type { Tool } from "@open-pencil/core"
import type { EditorCommandId } from "@open-pencil/vue/editor/commands"
import type { CanvasIconName } from "./components/icons/canvas-icon-registry"

export type ToolFlyoutGroup = "layout" | "shapes" | "draw"

export type ChartInsertType = "bar" | "line" | "area" | "pie" | "donut"

export type CanvasSidebar = "layers" | "properties"

export type ToolFlyoutItem = {
  id: Tool
  label: string
  shortcut?: string
  icon: string
}

export type ToolFlyout = {
  id: ToolFlyoutGroup
  label: string
  defaultTool: Tool
  items: readonly ToolFlyoutItem[]
}

export type PixsoToolbarAction = "image" | "node-edit" | "clip-content"

export type PixsoToolbarItem = {
  id: string
  label: string
  icon: CanvasIconName
  shortcut?: string
  tool?: Tool
  command?: EditorCommandId
  chartType?: ChartInsertType
  action?: PixsoToolbarAction
  separatorBefore?: boolean
}
