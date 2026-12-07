import { useDesignCanvasOcclusion } from "@/lib/design-canvas-visibility"
import { useCallback, useEffect, useRef, useState } from "react"
import { RightPanel } from "@/components/panels/RightPanel"
import { OverlayDrawer } from "@/components/panels/OverlayDrawer"
import { BROWSER_PANEL_RESTORE_WIDTH_EVENT } from "@/components/panels/useRightPanelLayout"
import { useBrowserViewLifecycle } from "@/components/browser/useBrowserViewLifecycle"
import { useBtwChat } from "@/lib/btw-chat"
import { useAppStore } from "@/lib/store"
import { getBrowserPageConfirmation } from "@/lib/browser-page-confirmation"
import {
  onOpenResourcePanelOverlay,
  onCloseResourcePanelOverlay,
  onDestroyOpenBrowserResourcePanel,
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
  const btwThreadId = useBtwChat(state => {
    if (!btwPaneVisible || !activeThreadId) return null
    const selected = state.selected[activeThreadId]
    return state.tabs.find(tab => tab.id === selected && tab.parentId === activeThreadId && !tab.closeState)?.id ?? null
  })
  const standardRightPanelMounted =
    !isAgentFocusActive &&
    !rightPanelCollapsed &&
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
  const ownsBrowserRef = useRef(false)
  const detachBrowser = useCallback(() => {
    if (!ownsBrowserRef.current) return
    ownsBrowserRef.current = false
    getBrowserPageConfirmation()?.onCancel({ closeDrawer: false })
    const detach = window.api?.browser?.detach
    if (typeof detach !== "function") return
    void detach().catch((error) => {
      console.error("[ResourcePanelOverlay] Failed to detach Browser panel:", error)
    })
  }, [])
  const handlePreviewRequest = useCallback((request: OpenResourcePreviewDetail): void => {
    if (request.intentId <= latestPreviewIntent.current) return
    latestPreviewIntent.current = request.intentId
    detachBrowser()
    setDrawerOwner(request.threadId)
    setMode("preview")
    setBrowserUrl(null)
    setInlinePreview(null)
    setFilePreview(null)
    setFilePreviewThreadId(null)
    setOpen(true)
  }, [detachBrowser])
  const parentPreview = useResourcePreviewRequest(
    activeThreadId,
    usePreviewDrawer,
    handlePreviewRequest
  )
  const sidePreview = useResourcePreviewRequest(btwThreadId, btwPaneVisible, handlePreviewRequest)
  const drawerFromSide = drawerOwner !== null && drawerOwner === btwThreadId
  const browserRequestThreadId = btwPaneVisible ? btwThreadId : activeThreadId
  const drawerInScope = drawerOwner === null || drawerFromSide ||
    (drawerOwner === activeThreadId && (mode !== "browser" || drawerOwner === browserRequestThreadId))
  const drawerVisible = usePreviewDrawer && open && drawerInScope
  useDesignCanvasOcclusion(drawerVisible)
  const overlayThreadId = drawerFromSide ? btwThreadId : (filePreviewThreadId ?? activeThreadId)
  const preview = drawerFromSide ? sidePreview : parentPreview
  const { clear: clearParentPreview } = parentPreview
  const { clear: clearSidePreview } = sidePreview
  const { clear: clearPreview } = preview

  const close = useCallback(() => {
    setOpen(false)
    setMode("preview")
    setDrawerOwner(null)
    setBrowserUrl(null)
    setInlinePreview(null)
    setFilePreview(null)
    setFilePreviewThreadId(null)
    clearParentPreview()
    clearSidePreview()
    detachBrowser()
  }, [clearParentPreview, clearSidePreview, detachBrowser])
  const clearHandledPreviewRequest = useCallback(() => {
    // Keep an explicitly supplied overlay preview alive for the lifetime of the
    // drawer. RightPanel stores the selected path locally after handling the
    // request, but clearing the parent request here can race with mounting the
    // panel for a different thread (notably from the requirement design page),
    // leaving an open drawer with its empty preview state.
    clearPreview()
  }, [clearPreview])

  useEffect(
    () =>
      onCloseResourcePanelOverlay((requestedMode) => {
        if (!requestedMode || requestedMode === mode ||
            (requestedMode === "browser" && ownsBrowserRef.current)) close()
      }),
    [close, mode]
  )

  useEffect(() => {
    const onPanelCloseRequest = window.api?.browser?.onPanelCloseRequest
    if (typeof onPanelCloseRequest !== "function") return
    return onPanelCloseRequest(() => {
      if (open && mode === "browser") close()
    })
  }, [close, mode, open])

  useEffect(
    () =>
      onDestroyOpenBrowserResourcePanel(() => {
        if (!open || mode !== "browser") return
        close()
      }),
    [close, mode, open]
  )

  useEffect(() => {
    if (usePreviewDrawer && drawerInScope) return
    const timer = setTimeout(close, 0)
    return () => clearTimeout(timer)
  }, [close, drawerInScope, usePreviewDrawer])

  const selectMode = useCallback(
    (
      nextMode: ResourcePanelOverlayMode,
      options?: {
        browserUrl?: string
        inlinePreview?: ResourcePanelInlinePreview
        filePreview?: OpenResourcePreviewRequest
      }
    ) => {
      if (standardRightPanelMounted && !(btwTabsVisible && nextMode === "preview")) {
        close()
        setRightModule(nextMode)
        if (options?.filePreview) emitOpenResourcePreview(options.filePreview)
        return
      }
      setDrawerOwner(null)
      if (nextMode !== "browser") detachBrowser()
      else ownsBrowserRef.current = true
      setMode(nextMode)
      setBrowserUrl(options?.browserUrl ?? null)
      setInlinePreview(options?.inlinePreview ?? null)
      const nextFilePreview = options?.filePreview
        ? createOpenResourcePreviewDetail(options.filePreview)
        : null
      setFilePreview(nextFilePreview)
      setFilePreviewThreadId(nextFilePreview?.threadId ?? null)
      setOpen(true)
    },
    [btwTabsVisible, close, detachBrowser, setRightModule, standardRightPanelMounted]
  )

  useEffect(() => {
    return onOpenResourcePanelOverlay((detail) =>
      selectMode(detail.mode, {
        browserUrl: detail.browserUrl,
        inlinePreview: detail.inlinePreview,
        filePreview: detail.filePreview
      })
    )
  }, [selectMode])

  const handleBrowserPanelRequest = useCallback((threadId: string | null) => {
    if (!btwTabsVisible) {
      selectMode("browser")
      return
    }
    if (!threadId || threadId !== browserRequestThreadId) return
    ownsBrowserRef.current = true
    setDrawerOwner(threadId)
    setMode("browser")
    setBrowserUrl(null)
    setInlinePreview(null)
    setFilePreview(null)
    setFilePreviewThreadId(null)
    setOpen(true)
  }, [btwTabsVisible, browserRequestThreadId, selectMode])

  const handlePreviewModeRequest = useCallback(() => {
    // A file request has already selected preview mode and supplied the
    // thread/path context. Running selectMode("preview") again would clear
    // that context and make RightPanel reset the path it just accepted.
    if (mode === "preview") return
    selectMode("preview")
  }, [mode, selectMode])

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

  // The overlay is the panel surface for non-thread views (e.g. the design
  // creation page). It must stay available even when no task thread is active,
  // so it only defers to the mounted standard right panel unless an auxiliary
  // conversation owns the main right panel.
  if (!usePreviewDrawer) return null

  return (
    <OverlayDrawer
      open={drawerVisible}
      title={mode === "git" ? "Git 面板" : mode === "browser" ? "内置浏览器" : "文件预览"}
      onClose={close}
      defaultWidth={mode === "browser" ? "55%" : 720}
      widthRestoreEvent={mode === "browser" ? BROWSER_PANEL_RESTORE_WIDTH_EVENT : undefined}
    >
      {(mode !== "browser" || drawerVisible) && (
        <RightPanel
          threadId={overlayThreadId}
          moduleMode={mode}
          showSystemConstraints={renderedMainView === "harness"}
          browserInitialUrl={mode === "browser" ? browserUrl : null}
          inlinePreview={mode === "preview" ? inlinePreview : null}
          resourcePreviewRequest={
            mode === "preview" || mode === "browser" ? (filePreview ?? preview.request) : null
          }
          onResourcePreviewRequestHandled={clearHandledPreviewRequest}
          listenForResourcePreview={false}
          observeCompletedResources={!(btwTabsVisible && standardRightPanelMounted && overlayThreadId === activeThreadId)}
          onRequestPreviewMode={handlePreviewModeRequest}
          onRequestWorkMode={close}
        />
      )}
    </OverlayDrawer>
  )
}
