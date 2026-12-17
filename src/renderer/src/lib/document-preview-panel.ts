import { useCallback, useLayoutEffect, useState } from "react"
import { create } from "zustand"
import { onOpenResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"
import { reservePreviewIntent } from "@/lib/resource-preview-events"

// A live card or Bot delivery owns the portal. The shell never retains document
// bytes, resolves a filename as a workspace path, or writes this into tab history.
type Selection = { id: symbol; dismiss?: () => void }
const useSlot = create<{ selection: Selection | null; target: HTMLDivElement | null }>(() => ({
  selection: null,
  target: null
}))

export function useDocumentPanelOpen() {
  return useSlot((state) => !!state.selection)
}

export function closeDocumentPanel() {
  const selected = useSlot.getState().selection
  if (!selected) return
  useSlot.setState({ selection: null })
  selected.dismiss?.()
}

// Only a request accepted by its source thread may replace the current document.
// Keep the watermark after dismissal so an older authorization cannot reopen it.
let lastDocumentIntent = 0
export function acceptPanelRequest(intent: number) {
  if (intent <= lastDocumentIntent) return false
  closeDocumentPanel()
  return true
}

export function useDocumentPortal() {
  const [id] = useState(() => Symbol())
  const selected = useSlot((state) => state.selection?.id === id)
  const target = useSlot((state) => (state.selection?.id === id ? state.target : null))
  const show = useCallback(
    (dismiss?: () => void, intent = reservePreviewIntent()) => {
      if (intent < lastDocumentIntent) return
      lastDocumentIntent = intent
      const previous = useSlot.getState().selection
      if (previous?.id !== id) previous?.dismiss?.()
      useSlot.setState({ selection: { id, dismiss } })
    },
    [id]
  )
  const detach = useCallback(() => {
    if (useSlot.getState().selection?.id === id) useSlot.setState({ selection: null })
  }, [id])
  useLayoutEffect(() => detach, [detach])
  return { selected, target, show, detach }
}

export function useDocumentPanel(
  route: string,
  docked: boolean,
  module: string,
  showPreview: () => void
) {
  const id = useSlot((state) => state.selection?.id)
  useLayoutEffect(() => {
    const cancel = onOpenResourcePanelOverlay(closeDocumentPanel)
    return () => {
      cancel()
      closeDocumentPanel()
    }
  }, [route, docked])
  useLayoutEffect(() => {
    if (!id) return
    showPreview()
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector(
          '[data-cmb-modal-dialog="true"], [role="alertdialog"], [role="menu"]'
        )
      )
        return
      if (
        event.target instanceof Element &&
        event.target.closest("textarea,input,[contenteditable=true]")
      )
        return
      closeDocumentPanel()
    }
    window.addEventListener("keydown", escape)
    return () => window.removeEventListener("keydown", escape)
  }, [id, showPreview])
  useLayoutEffect(() => {
    if (docked && module !== "preview") closeDocumentPanel()
  }, [docked, module])
  return Boolean(id)
}

export function bindDocumentPanelTarget(target: HTMLDivElement | null) {
  useSlot.setState({ target })
}
