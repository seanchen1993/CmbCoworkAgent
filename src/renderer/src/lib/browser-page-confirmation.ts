import type { DesignUrlImportApi } from "../../../shared/design-url-import"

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
