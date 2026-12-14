export const MODAL_DIALOG_CHANGE_EVENT = "cmb:modal-dialog-change"

const MODAL_DIALOG_SELECTOR = '[data-cmb-modal-dialog="true"]'

/**
 * Native WebContentsView instances sit above renderer DOM. Keep them hidden
 * whenever an app Dialog is mounted in the renderer. The shared DialogContent
 * marker intentionally excludes Popover and other ARIA overlays.
 */
export function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false

  return Array.from(document.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR)).some(
    (dialog) =>
      dialog.getAttribute("aria-hidden") !== "true" &&
      dialog.getAttribute("data-state") !== "closed"
  )
}

export function hasOpenWorkflowInspectorPopup(): boolean {
  return Boolean(document.querySelector('[data-workflow-inspector-popup][data-state="open"]:not([aria-hidden="true"])'))
}

export function getOpenWorkbenchDialog(excluded?: HTMLElement | null): HTMLElement | null {
  const selector = `:scope > ${MODAL_DIALOG_SELECTOR}[data-state="open"]`
  if (!excluded) return document.body.querySelector<HTMLElement>(selector)
  return (
    Array.from(document.body.querySelectorAll<HTMLElement>(selector)).find(
      (dialog) => dialog !== excluded
    ) ?? null
  )
}

// Workbench DialogContent portals to body. Native popovers need to yield their
// top-layer position when an asynchronous dialog takes keyboard focus.
export function observeWorkbenchDialogOpen(onOpen: (dialog: HTMLElement) => void): () => void {
  const body = document.body
  const check = (): void => {
    const dialog = getOpenWorkbenchDialog()
    if (!dialog) return
    observer.disconnect()
    onOpen(dialog)
  }
  const observer = new MutationObserver(check)
  observer.observe(body, { childList: true })
  check()
  return () => observer.disconnect()
}
