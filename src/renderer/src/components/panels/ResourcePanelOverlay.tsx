import { useCallback, useEffect, useRef, useState } from "react"
import { RightPanel } from "@/components/panels/RightPanel"
import { OverlayDrawer } from "@/components/panels/OverlayDrawer"
import { BROWSER_PANEL_RESTORE_WIDTH_EVENT } from "@/components/panels/useRightPanelLayout"
import { useBrowserViewLifecycle } from "@/components/browser/useBrowserViewLifecycle"
import { useBtwChat } from "@/lib/btw-chat"
import { useAppStore } from "@/lib/store"
import { getBrowserPageConfirmation } from "@/lib/browser-page-confirmation"
import {
  onCloseResourcePanelOverlay,
  onDestroyOpenBrowserResourcePanel,
  onOpenResourcePanelOverlay,
  type ResourcePanelInlinePreview,
  type ResourcePanelOverlayMode
} from "@/lib/resource-panel-overlay-events"
import { useResourcePreviewRequest } from "@/lib/use-resource-preview-request"
import {
  createOpenResourcePreviewDetail,
  emitOpenResourcePreview,
  type OpenResourcePreviewDetail,
  type OpenResourcePreviewRequest
} from "@/lib/resource-preview-events"

interface ResourcePanelOverlayProps {
  isAgentFocusActive: boolean
  renderedMainView: string
  renderedPanelThreadId: string | null
  btwPaneVisible?: boolean
  btwTabsVisible?: boolean
}

interface SelectModeOptions {
  browserUrl?: string | null
  inlinePreview?: ResourcePanelInlinePreview | null
  filePreview?: OpenResourcePreviewRequest | null
}

export function ResourcePanelOverlay({
  isAgentFocusActive,
  renderedMainView,
  renderedPanelThreadId,
  btwPaneVisible = false,
  btwTabsVisible = btwPaneVisible
}: ResourcePanelOverlayProps): React.JSX.Element | null {
  const rightPanelCollapsed = useAppStore((state) => state.rightPanelCollapsed)
  const setRightModule = useAppStore((state) => state.setRightModule)
  const activeThreadId = renderedPanelThreadId
  const btwThreadId = useBtwChat((state) => {
    if (!btwPaneVisible || !activeThreadId) return null
    const selected = state.selected[activeThreadId]
    return state.tabs.find(
      (tab) => tab.id === selected && tab.parentId === activeThreadId && !tab.closeState
    )?.id ?? null
  })
  const standardRightPanelMounted =
    !isAgentFocusActive && !rightPanelCollapsed &&
    (renderedMainView === "thread" || renderedMainView === "harness") &&
    Boolean(renderedPanelThreadId)
  const usePreviewDrawer = !standardRightPanelMounted || btwTabsVisible
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<ResourcePanelOverlayMode>("preview")
  const [drawerOwner, setDrawerOwner] = useState<string | null>(null)
  const [browserUrl, setBrowserUrl] = useState<string | null>(null)
  const [inlinePreview, setInlinePreview] = useState<ResourcePanelInlinePreview | null>(null)
  const [filePreview, setFilePreview] = useState<OpenResourcePreviewDetail | null>(null)
  const [filePreviewThreadId, setFilePreviewThreadId] = useState<string | null>(null)
  const latestPreviewIntent = useRef(0)
  const handlePreviewRequest = useCallback((request: OpenResourcePreviewDetail): void => {
    if (request.intentId <= latestPreviewIntent.current) return
    latestPreviewIntent.current = request.intentId
    setDrawerOwner(request.threadId)
    setMode("preview")
    setOpen(true)
  }, [])
  const parentPreview = useResourcePreviewRequest(activeThreadId, usePreviewDrawer, handlePreviewRequest)
  const sidePreview = useResourcePreviewRequest(btwThreadId, btwPaneVisible, handlePreviewRequest)
  const drawerFromSide = drawerOwner !== null && drawerOwner === btwThreadId
  const browserRequestThreadId = btwPaneVisible ? btwThreadId : activeThreadId
  const drawerInScope = drawerOwner === null || drawerFromSide ||
    (drawerOwner === activeThreadId && (mode !== "browser" || drawerOwner === browserRequestThreadId))
  const drawerVisible = open && drawerInScope
  const overlayThreadId = drawerFromSide ? btwThreadId : (filePreviewThreadId ?? activeThreadId)
  const preview = drawerFromSide ? sidePreview : parentPreview

  const detachBrowser = useCallback(() => {
    if (mode !== "browser") return
    void window.api.browser.detach().catch((error) => {
      console.error("[ResourcePanelOverlay] Failed to detach Browser panel:", error)
    })
  }, [mode])
  const close = useCallback(() => {
    setOpen(false)
    setDrawerOwner(null)
    setFilePreview(null)
    setFilePreviewThreadId(null)
    parentPreview.clear()
    sidePreview.clear()
    detachBrowser()
  }, [detachBrowser, parentPreview.clear, sidePreview.clear])
  const closeFromUser = useCallback(() => {
    if (mode === "browser") getBrowserPageConfirmation()?.onCancel()
    close()
  }, [close, mode])

  useEffect(() => onCloseResourcePanelOverlay((requestedMode) => {
    if (!requestedMode || requestedMode === mode) close()
  }), [close, mode])
  useEffect(() => window.api.browser.onPanelCloseRequest(() => {
    if (open && mode === "browser") close()
  }), [close, mode, open])
  useEffect(() => onDestroyOpenBrowserResourcePanel(() => {
    if (!open || mode !== "browser") return
    getBrowserPageConfirmation()?.onCancel()
    setBrowserUrl(null)
    setInlinePreview(null)
    close()
  }), [close, mode, open])
  useEffect(() => {
    if (!usePreviewDrawer || !drawerInScope) close()
  }, [close, drawerInScope, usePreviewDrawer])

  const selectMode = useCallback((nextMode: ResourcePanelOverlayMode, options?: SelectModeOptions) => {
    if (standardRightPanelMounted && !(btwTabsVisible && nextMode === "preview")) {
      close()
      setRightModule(nextMode)
      if (options?.filePreview) emitOpenResourcePreview(options.filePreview)
      return
    }
    if (mode === "browser" && nextMode !== "browser") detachBrowser()
    setDrawerOwner(null)
    setMode(nextMode)
    setBrowserUrl(options?.browserUrl ?? null)
    setInlinePreview(options?.inlinePreview ?? null)
    const nextFilePreview = options?.filePreview
      ? createOpenResourcePreviewDetail(options.filePreview)
      : null
    setFilePreview(nextFilePreview)
    setFilePreviewThreadId(nextFilePreview?.threadId ?? null)
    setOpen(true)
  }, [btwTabsVisible, close, detachBrowser, mode, setRightModule, standardRightPanelMounted])
  useEffect(() => onOpenResourcePanelOverlay((detail) => selectMode(detail.mode, detail)), [selectMode])

  const handleBrowserPanelRequest = useCallback((threadId: string | null) => {
    if (!btwTabsVisible) {
      selectMode("browser")
      return
    }
    if (!threadId || threadId !== browserRequestThreadId) return
    setDrawerOwner(threadId)
    setMode("browser")
    setOpen(true)
  }, [btwTabsVisible, browserRequestThreadId, selectMode])
  useBrowserViewLifecycle({
    currentThreadId: renderedMainView === "thread" ? activeThreadId : null,
    harnessSessionThreadId: renderedMainView === "harness" ? activeThreadId : null,
    visibleBtwThreadId: btwThreadId,
    mainView: renderedMainView,
    rightPanelCollapsed,
    isAgentFocusActive,
    overlayModule: drawerVisible ? mode : null,
    overlayThreadId,
    onRequestBrowserPanel: handleBrowserPanelRequest
  })

  if (!usePreviewDrawer) return null
  return (
    <OverlayDrawer
      open={drawerVisible}
      title={mode === "git" ? "Git 面板" : mode === "browser" ? "内置浏览器" : "文件预览"}
      onClose={closeFromUser}
      defaultWidth={mode === "browser" ? "55%" : 720}
      widthRestoreEvent={mode === "browser" ? BROWSER_PANEL_RESTORE_WIDTH_EVENT : undefined}
    >
      {(mode !== "browser" || drawerVisible) && (
        <RightPanel
          threadId={overlayThreadId}
          moduleMode={mode}
          browserInitialUrl={browserUrl}
          inlinePreview={inlinePreview}
          showSystemConstraints={renderedMainView === "harness"}
          resourcePreviewRequest={filePreview ?? preview.request}
          onResourcePreviewRequestHandled={() => {
            // Keep an explicitly supplied overlay preview alive for the lifetime
            // of the drawer. RightPanel stores the selected path locally after
            // handling the request; clearing the parent request here races with
            // mounting the panel for a different thread (notably from the
            // requirement design page), leaving an open drawer with empty state.
            preview.clear()
          }}
          listenForResourcePreview={false}
          observeCompletedResources={
            !(btwTabsVisible && standardRightPanelMounted && overlayThreadId === activeThreadId)
          }
          onRequestPreviewMode={() => {
            // A file request has already selected preview mode and supplied the
            // thread/path context. Running selectMode("preview") again would
            // clear that context and make RightPanel reset the path it just
            // accepted.
            if (mode === "preview") return
            setMode("preview")
          }}
          onRequestWorkMode={close}
        />
      )}
    </OverlayDrawer>
  )
}
