import type { CanvasSplitOptions, CanvasBoardSelection } from "../../../shared/design-canvas-split"
import type { DesignUrlImportApi } from "../../../shared/design-url-import"
import type { CanvasDomImportStage } from "../../../shared/design-canvas"

export type BrowserImportTarget = "edit" | "canvas" | "reference" | "insert"
export interface BrowserConfirmationDocument { url: string; generation?: number }
export interface BrowserConfirmationTarget {
  id: BrowserImportTarget
  label: string
  confirmLabel: string
  busyLabel: string
  hint: string
  recording?: boolean
}

export type CanvasImportFeedback = Pick<Extract<CanvasDomImportStage, { status: "ready" }>,
  "summary" | "previewKind" | "diagnostics">

export function describeCanvasImport({ summary, previewKind, diagnostics }: CanvasImportFeedback) {
  const counts = summary ? [
    [summary.editableTexts, "文字"], [summary.images, "图片"], [summary.vectors, "矢量"],
    [summary.frames, "画框"], [summary.shapes, "形状"], [summary.components, "主组件"],
    [summary.instances, "实例"], [summary.variables, "变量"]
  ].filter(([count]) => Number(count) > 0).map(([count, name]) => `${count} 个${name}`) : []
  const fallbacks = summary ? [
    [summary.layoutFallbacks, "处布局保留原位置"], [summary.rasterizedNodes, "处转为图片"],
    [summary.placeholders, "处保留占位"]
  ].filter(([count]) => Number(count) > 0).map(([count, label]) => `${count} ${label}`) : []
  const warning = diagnostics.find(item => item.severity !== "info")
  return [counts.join("、"), fallbacks.join("、"), previewKind === "screenshot" ? "预览使用离线网页截图" : "",
    warning?.message.slice(0, 80)].filter(Boolean).join(" · ")
}

export interface BrowserPageConfirmation {
  id: string
  title?: string
  confirmLabel?: string
  busyLabel?: string
  targets?: readonly BrowserConfirmationTarget[]
  selectedTarget?: BrowserImportTarget
  onSelectTarget?: (target: BrowserImportTarget) => void
  onDocumentChange?: (document: BrowserConfirmationDocument) => void
  cancelLabel?: string
  phase: "opening" | "ready" | "capturing"
  message: string
  error?: string
  restricted?: BrowserConfirmationDocument
  split?: CanvasSplitOptions
  splitPages?: Extract<CanvasDomImportStage, { status: "ready" }>[]
  reviewing?: boolean
  onChangeSplit?: (options?: CanvasSplitOptions) => void
  onReview?: (open: boolean) => void
  onRemovePage?: (id: string) => void
  onCommitBoards?: (selections: CanvasBoardSelection[]) => void
  canvasImport?: CanvasImportFeedback
  onConfirm: (document: BrowserConfirmationDocument, allowRestrictedPage?: boolean) => void
  onCancel: (options?: { closeDrawer?: boolean }) => void
  onEditUrl?: () => void
}

export function sameBrowserDocument(a: BrowserConfirmationDocument, b: BrowserConfirmationDocument): boolean {
  return a.url === b.url && a.generation === b.generation
}

let recordingQueue: Promise<unknown> = Promise.resolve()
export function controlBrowserImportRecording(action: Parameters<DesignUrlImportApi["controlImportInteractions"]>[0]) {
  const next = recordingQueue.then(() => window.api.design.controlImportInteractions(action))
  recordingQueue = next.catch(() => undefined)
  return next
}

export function formatBrowserPageConfirmationError(error: unknown, fallback = "操作失败，请重试"): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  return message.replace(/^(?:Error: )?Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim() || fallback
}

let confirmation: BrowserPageConfirmation | null = null
const listeners = new Set<() => void>()

export const getBrowserPageConfirmation = () => confirmation
export function subscribeBrowserPageConfirmation(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setBrowserPageConfirmation(next: BrowserPageConfirmation): void {
  confirmation = next
  for (const listener of listeners) listener()
}

export function updateBrowserPageConfirmation(
  id: string,
  patch: Partial<BrowserPageConfirmation>
): void {
  if (confirmation?.id !== id) return
  setBrowserPageConfirmation({ ...confirmation, ...patch, id })
}

export function clearBrowserPageConfirmation(id: string): void {
  if (confirmation?.id !== id) return
  confirmation = null
  for (const listener of listeners) listener()
}
