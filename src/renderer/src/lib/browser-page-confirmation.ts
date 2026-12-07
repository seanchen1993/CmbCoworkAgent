export interface BrowserPageConfirmation {
  id: string
  title?: string
  confirmLabel?: string
  busyLabel?: string
  secondaryAction?: { label: string; onConfirm: () => void }
  activeAction?: "primary" | "secondary"
  restrictedLabel?: string
  cancelLabel?: string
  phase: "opening" | "ready" | "capturing" | "editing"
  message: string
  error?: string
  restricted?: boolean
  allowInteractionRecording?: boolean
  onConfirm: () => void
  onConfirmRestricted?: () => void
  onCancel: (options?: { closeDrawer?: boolean }) => void
  onEditUrl: () => void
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
