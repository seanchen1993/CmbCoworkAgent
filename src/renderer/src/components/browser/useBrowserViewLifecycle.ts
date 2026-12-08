import { useCallback, useEffect, useRef } from "react"
import { BUILTIN_BROWSER_LOG_PREFIX, BROWSER_SESSION_ID } from "../../../../shared/browser-types"
import { hasOpenModalDialog, hasOpenWorkflowInspectorPopup, MODAL_DIALOG_CHANGE_EVENT } from "@/lib/modal-dialog"
import { useAppStore } from "@/lib/store"
import { BROWSER_PANEL_RESTORE_WIDTH_EVENT } from "@/components/panels/useRightPanelLayout"

const HIDDEN_BROWSER_BOUNDS = { x: 0, y: 0, width: 0, height: 0 }
const BROWSER_APP_LOG_PREFIX = `${BUILTIN_BROWSER_LOG_PREFIX}[App]`

function formatBrowserViewLifecycleError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface UseBrowserViewLifecycleOptions {
  currentThreadId: string | null
  harnessSessionThreadId: string | null
  visibleBtwThreadId?: string | null
  /** Undefined when the pane is hidden, null when it has no active owner. */
  getWorkflowBtwBrowserOwner?: () => string | null | undefined
  mainView: string
  rightPanelCollapsed: boolean
  isAgentFocusActive: boolean
  overlayModule?: "preview" | "git" | "browser" | null
  overlayThreadId?: string | null
  workflowBrowserVisible?: boolean
  onRequestBrowserPanel: (threadId: string | null, panelWidth?: number | "default") => boolean | void
}

export function useBrowserViewLifecycle({
  currentThreadId,
  harnessSessionThreadId,
  visibleBtwThreadId = null,
  getWorkflowBtwBrowserOwner,
  mainView,
  rightPanelCollapsed,
  isAgentFocusActive,
  overlayModule = null,
  overlayThreadId = null,
  workflowBrowserVisible = false,
  onRequestBrowserPanel
}: UseBrowserViewLifecycleOptions): void {
  const rightModule = useAppStore((state) => state.rightModule)
  const wasBrowserPanelVisibleRef = useRef(false)
  const rendererUnloadBrowserCleanupSentRef = useRef(false)
  const modalDialogOpenRef = useRef(false)

  const isBrowserPanelVisible =
    (rightModule === "browser" &&
      !rightPanelCollapsed &&
      !isAgentFocusActive &&
      ((mainView === "thread" && Boolean(currentThreadId)) ||
        (mainView === "harness" && Boolean(harnessSessionThreadId)))) ||
    overlayModule === "browser" || workflowBrowserVisible

  const hideBrowserSession = useCallback((reason: string) => {
    console.info(
      `${BROWSER_APP_LOG_PREFIX} Hiding Browser session ${BROWSER_SESSION_ID} because ${reason}.`
    )
    void window.api.browser.setBounds(HIDDEN_BROWSER_BOUNDS, false).catch((error) => {
      console.error(
        `${BROWSER_APP_LOG_PREFIX} Browser session ${BROWSER_SESSION_ID} hide failed: ${formatBrowserViewLifecycleError(error)}.`
      )
    })
  }, [])

  useEffect(() => {
    rendererUnloadBrowserCleanupSentRef.current = false

    const handleRendererUnloadBrowserCleanup = (): void => {
      if (rendererUnloadBrowserCleanupSentRef.current) return
      rendererUnloadBrowserCleanupSentRef.current = true
      window.api.browser.disposeAllForRendererUnload()
    }

    window.addEventListener("beforeunload", handleRendererUnloadBrowserCleanup)
    window.addEventListener("pagehide", handleRendererUnloadBrowserCleanup)

    return () => {
      window.removeEventListener("beforeunload", handleRendererUnloadBrowserCleanup)
      window.removeEventListener("pagehide", handleRendererUnloadBrowserCleanup)
    }
  }, [])

  useEffect(() => {
    if (isBrowserPanelVisible) {
      wasBrowserPanelVisibleRef.current = true
      console.info(
        `${BROWSER_APP_LOG_PREFIX} Browser panel became visible; session=${BROWSER_SESSION_ID}.`
      )
      return
    }

    if (!wasBrowserPanelVisibleRef.current) {
      console.info(
        `${BROWSER_APP_LOG_PREFIX} Browser panel hidden with no visible Browser session to hide.`
      )
      return
    }
    wasBrowserPanelVisibleRef.current = false
    hideBrowserSession("the Browser panel is hidden")
  }, [hideBrowserSession, isBrowserPanelVisible])

  useEffect(() => {
    if (typeof MutationObserver === "undefined" || !document.body) return

    let frame: number | null = null
    let workflowPopupOpen = false
    const syncModalDialogState = (): void => {
      frame = null
      const modalDialogOpen = hasOpenModalDialog()
      const popupOpen = workflowBrowserVisible && hasOpenWorkflowInspectorPopup()
      const modalDialogChanged = modalDialogOpen !== modalDialogOpenRef.current
      if (!modalDialogChanged && popupOpen === workflowPopupOpen) return

      modalDialogOpenRef.current = modalDialogOpen
      workflowPopupOpen = popupOpen
      window.dispatchEvent(new Event(MODAL_DIALOG_CHANGE_EVENT))
      if (modalDialogChanged && modalDialogOpen && wasBrowserPanelVisibleRef.current) {
        hideBrowserSession("a modal dialog is open")
      }
    }

    const scheduleModalDialogStateSync = (): void => {
      if (frame !== null) return
      frame = window.requestAnimationFrame(syncModalDialogState)
    }

    const observer = new MutationObserver(scheduleModalDialogStateSync)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-hidden", "data-state", "role", "data-cmb-modal-dialog"]
    })
    scheduleModalDialogStateSync()

    return () => {
      observer.disconnect()
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [hideBrowserSession, workflowBrowserVisible])

  useEffect(() => {
    return window.api.browser.onPanelRequest((request) => {
      const requestedThreadId = request.threadId ?? null
      const workflowBtwOwner = getWorkflowBtwBrowserOwner?.()
      if (workflowBtwOwner !== undefined && (!workflowBtwOwner || requestedThreadId !== workflowBtwOwner)) return
      // Non-thread surfaces such as the requirement workbench host their task's
      // Browser panel in ResourcePanelOverlay. Use that overlay's thread id so
      // an MCP browser request is not discarded merely because mainView is
      // "design" instead of "thread".
      const activeThreadId =
        mainView === "harness" ? harnessSessionThreadId : (currentThreadId ?? overlayThreadId)
      const isVisibleBtwRequest = mainView === "thread" && requestedThreadId !== null &&
        (requestedThreadId === visibleBtwThreadId || requestedThreadId === workflowBtwOwner)
      if (
        requestedThreadId &&
        (!activeThreadId || (requestedThreadId !== activeThreadId && !isVisibleBtwRequest))
      ) {
        return
      }
      const panelWidth = request.panelWidth ?? (request.restoreDefaultPanelWidth ? "default" : undefined)
      const handled = onRequestBrowserPanel(requestedThreadId, panelWidth)
      if (!handled && panelWidth !== undefined) {
        window.dispatchEvent(
          new CustomEvent(BROWSER_PANEL_RESTORE_WIDTH_EVENT, {
            detail: { panelWidth: request.panelWidth }
          })
        )
      }
    })
  }, [
    currentThreadId,
    getWorkflowBtwBrowserOwner,
    harnessSessionThreadId,
    mainView,
    onRequestBrowserPanel,
    overlayThreadId,
    visibleBtwThreadId
  ])
}
