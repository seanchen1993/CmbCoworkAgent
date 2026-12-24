import type { EditorCommandId } from "@open-pencil/vue/editor/commands"
import type { createOpenPencilAdapter } from "./openpencil-adapter"
import { commandLabels, customCommandLabels } from "./canvas-i18n"
import type { ChartInsertType, ChartSpec } from "./charts/chart-types"

export type CanvasCommandId = EditorCommandId | "chart.insert" | "chart.update"
export type CanvasAdapter = ReturnType<typeof createOpenPencilAdapter>
export type OpenPencilCommandRunner = (id: EditorCommandId) => void
export type CanvasCommandPayload = { chartType?: ChartInsertType; frameId?: string; spec?: ChartSpec }
export type CanvasCommandHandlers = {
  insertChart?: (type: ChartInsertType) => boolean | void
  updateChart?: (frameId: string, spec: ChartSpec) => boolean | void
}

const VIEW_COMMANDS = new Set<EditorCommandId>([
  "view.zoom100",
  "view.zoomFit",
  "view.zoomSelection",
  "view.zoomNextFrame",
  "view.zoomPreviousFrame",
  "view.nextPage",
  "view.previousPage"
])

export function isCanvasViewCommand(id: CanvasCommandId): boolean {
  return typeof id === "string" && id.startsWith("view.") && VIEW_COMMANDS.has(id as EditorCommandId)
}

export function isCanvasCommandBlocked(adapter: CanvasAdapter): boolean {
  return adapter.ui.saving || adapter.ui.readOnly || adapter.ui.replacing
}

export function commandLabel(id: CanvasCommandId): string {
  return id in customCommandLabels
    ? customCommandLabels[id as keyof typeof customCommandLabels]
    : commandLabels[id as EditorCommandId]
}

export function commandEnabled(
  adapter: CanvasAdapter,
  id: CanvasCommandId,
  editorEnabled?: boolean
): boolean {
  if (id === "edit.undo") return !isCanvasCommandBlocked(adapter) && adapter.ui.canUndo
  if (id === "edit.redo") return !isCanvasCommandBlocked(adapter) && adapter.ui.canRedo
  if (isCanvasCommandBlocked(adapter) && !isCanvasViewCommand(id)) return false
  return editorEnabled ?? true
}

export function runCanvasCommand(
  adapter: CanvasAdapter,
  id: CanvasCommandId,
  runOpenPencilCommand: OpenPencilCommandRunner,
  payload?: CanvasCommandPayload,
  handlers?: CanvasCommandHandlers
): boolean {
  if (id === "chart.insert") {
    if (isCanvasCommandBlocked(adapter) || !payload?.chartType || !handlers?.insertChart) return false
    return handlers.insertChart(payload.chartType) !== false
  }
  if (id === "chart.update") {
    if (isCanvasCommandBlocked(adapter) || !payload?.frameId || !payload.spec || !handlers?.updateChart) return false
    return handlers.updateChart(payload.frameId, payload.spec) !== false
  }
  if (id === "edit.undo") {
    if (!commandEnabled(adapter, id)) return false
    adapter.history("undo")
    return true
  }
  if (id === "edit.redo") {
    if (!commandEnabled(adapter, id)) return false
    adapter.history("redo")
    return true
  }
  if (isCanvasCommandBlocked(adapter) && !isCanvasViewCommand(id)) return false
  runOpenPencilCommand(id)
  return true
}
