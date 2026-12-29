import { useDesignCanvasOcclusion } from "@/lib/design-canvas-visibility"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { RightPanel } from "@/components/panels/RightPanel"
import { OverlayDrawer } from "@/components/panels/OverlayDrawer"
import { BROWSER_DEFAULT_WIDTH_PERCENT, BROWSER_PANEL_RESTORE_WIDTH_EVENT } from "@/components/panels/useRightPanelLayout"
import { useBrowserViewLifecycle } from "@/components/browser/useBrowserViewLifecycle"
import { useBtwChat } from "@/lib/btw-chat"
import { useAppStore } from "@/lib/store"
import { getBrowserPageConfirmation } from "@/lib/browser-page-confirmation"
import { useCompactToolDisplay } from "@/lib/compact-tool-preference"
import { useThreadContext } from "@/lib/thread-context"
import {
  onOpenResourcePanelOverlay,
  onCloseResourcePanelOverlay,
  onDestroyOpenBrowserResourcePanel,
  requestStandardBrowserNavigation,
  consumeStandardBrowserNavigation,
  useStandardBrowserNavigation,
  type ResourcePanelInlinePreview,
  type ResourcePanelOverlayMode
} from "@/lib/resource-panel-overlay-events"
import { useResourcePreviewRequest } from "@/lib/use-resource-preview-request"
import { getThreadPreview, hasRememberedThreadFile, updateThreadPreview } from "./thread-preview-memory"
import {
  createOpenResourcePreviewDetail,
  invalidateOpenResourcePreviewIntent,
  emitOpenResourcePreview,
  type OpenResourcePreviewDetail,
  type OpenResourcePreviewRequest
} from "@/lib/resource-preview-events"

interface ResourcePanelOverlayProps {
  isAgentFocusActive: boolean
  sidebarWidth?: number
  previewFullscreen?: boolean
  onPreviewFullscreenChange?: (full: boolean) => void
  restoreThreadPreview?: boolean
  renderedMainView: string
  renderedPanelThreadId: string | null
  draftPanelThreadId?: string | null
  btwPaneVisible?: boolean
  btwTabsVisible?: boolean
  sideChatSplit?: boolean
  onStandardBrowserCloseRequest?: () => void
}

export function ResourcePanelOverlay({
  isAgentFocusActive,
  sidebarWidth = 0,
  previewFullscreen = false,
  onPreviewFullscreenChange,
  restoreThreadPreview = false,
  renderedMainView,
  renderedPanelThreadId,
  draftPanelThreadId,
  btwPaneVisible = false,
  btwTabsVisible = btwPaneVisible,
  sideChatSplit = false,
  onStandardBrowserCloseRequest
}: ResourcePanelOverlayProps): React.JSX.Element | null {
  const rightPanelCollapsed = useAppStore((state) => state.rightPanelCollapsed)
  const rightModule = useAppStore((state) => state.rightModule)
  const setRightModule = useAppStore((state) => state.setRightModule)
  const activeThreadId = renderedPanelThreadId
  const compact = useCompactToolDisplay()
  const { getThreadState } = useThreadContext()
  const workflowFocus = useAppStore((state) => state.workflowAgentFocusView)
  const workflowInspectorThreadId = compact && isAgentFocusActive && workflowFocus?.threadId === activeThreadId
    ? activeThreadId : null
  const workflowBrowser = Boolean(workflowInspectorThreadId && workflowFocus?.kind === "new-tab" &&
    workflowFocus.resource === "browser")
  const btwThreadId = useBtwChat(state => {
    if (!btwPaneVisible || !activeThreadId) return null
    const selected = state.selected[activeThreadId]
    return state.tabs.find(tab => tab.id === selected && tab.parentId === activeThreadId && !tab.closeState)?.id ?? null
  })
  const standardDraftPanelMounted = renderedMainView === "product" && Boolean(draftPanelThreadId && draftPanelThreadId === activeThreadId)
  const standardRightPanelMounted = standardDraftPanelMounted ||
    (!isAgentFocusActive && !rightPanelCollapsed &&
      (renderedMainView === "thread" || renderedMainView === "harness") && Boolean(renderedPanelThreadId))
  const usePreviewDrawer = !standardRightPanelMounted || btwTabsVisible
  const mainPreviewThreadId = renderedMainView === "thread" ? activeThreadId : null
  const lastMainPreviewThread = useRef<string | null>(null)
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
  const detachBrowserRef = useRef(detachBrowser)
  detachBrowserRef.current = detachBrowser
  const handlePreviewRequest = useCallback((request: OpenResourcePreviewDetail): boolean | void => {
    const selectedRoute = useAppStore.getState()
    if (mainPreviewThreadId && (selectedRoute.mainView !== "thread" ||
        selectedRoute.currentThreadId !== mainPreviewThreadId)) return
    if (renderedMainView === "harness" && request.threadId === workflowInspectorThreadId &&
        (request.turnFile || request.turnFileSource) &&
        (selectedRoute.mainView !== "harness" || selectedRoute.currentThreadId !== request.threadId)) return true
    if (request.intentId <= latestPreviewIntent.current) return
    latestPreviewIntent.current = request.intentId
    const projectSession = renderedMainView === "harness" && selectedRoute.mainView === "harness" &&
      selectedRoute.currentThreadId === request.threadId
    const openedInInspector = (request.threadId === mainPreviewThreadId || projectSession) &&
      request.threadId === workflowInspectorThreadId && !selectedRoute.showCustomizeView &&
      (request.turnFile ? selectedRoute.openWorkflowInspectorReview(request) :
        Boolean(request.turnFileSource && selectedRoute.openWorkflowInspectorSource(request, getThreadState(request.threadId).workspacePath)))
    if (restoreThreadPreview && request.threadId === mainPreviewThreadId)
      updateThreadPreview(request.threadId, { drawerOpen: !openedInInspector })
    detachBrowserRef.current()
    setDrawerOwner(openedInInspector ? null : request.threadId)
    setMode("preview")
    setBrowserUrl(null)
    setInlinePreview(null)
    setFilePreview(null)
    setFilePreviewThreadId(null)
    setOpen(!openedInInspector)
    return openedInInspector
  }, [getThreadState, mainPreviewThreadId, renderedMainView, restoreThreadPreview, workflowInspectorThreadId])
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
  const drawerVisible = open && drawerInScope && !(workflowBrowser && mode === "browser")
  const previewsMainFile = mode === "preview" && !inlinePreview && !drawerFromSide &&
    (!filePreviewThreadId || filePreviewThreadId === activeThreadId) &&
    (drawerOwner !== null || (restoreThreadPreview && hasRememberedThreadFile(getThreadPreview(activeThreadId))))
  const canDockPreview = restoreThreadPreview && renderedMainView === "thread" && Boolean(activeThreadId) &&
    !isAgentFocusActive && !btwTabsVisible
  const dockFilePreview = canDockPreview && previewsMainFile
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
  }, [detachBrowser, parentPreview.clear, sidePreview.clear])
  const closeFromUser = useCallback(() => {
    if (overlayThreadId) invalidateOpenResourcePreviewIntent(overlayThreadId)
    if (mode === "browser") getBrowserPageConfirmation()?.onCancel({ closeDrawer: false })
    if (mode === "preview" && drawerOwner) updateThreadPreview(drawerOwner, { drawerOpen: false })
    if (dockFilePreview && previewFullscreen) onPreviewFullscreenChange?.(false)
    close()
  }, [close, dockFilePreview, drawerOwner, mode, overlayThreadId, onPreviewFullscreenChange, previewFullscreen])

  const closeWorkflowBrowser = useCallback((requestedThreadId?: string) => {
    const state = useAppStore.getState()
    const tabs = state.workflowInspectorTabs
    if (!compact || !tabs || tabs.threadId !== activeThreadId) return false
    const visible = Boolean(workflowInspectorThreadId && state.workflowAgentFocusView?.threadId === workflowInspectorThreadId)
    if (!visible && (!requestedThreadId || state.workflowAgentFocusView || tabs.collapsedWorkspacePath === undefined)) return false
    const browser = tabs.open.find(({ focus }) => focus.kind === "new-tab" && focus.resource === "browser")
    if (browser?.focus.kind !== "new-tab") return false
    const ownerThreadId = browser.focus.browserThreadId ?? browser.focus.threadId
    // A background conversation may finish browser_close while another tab owns the panel.
    if (requestedThreadId && requestedThreadId !== ownerThreadId) return visible
    state.closeWorkflowInspectorTab(browser.id, getThreadState(tabs.threadId).workspacePath)
    // A remembered tab has no viewport. Let the visible browser handle its normal close as well.
    if (!visible) return false
    getBrowserPageConfirmation()?.onCancel()
    return true
  }, [activeThreadId, compact, getThreadState, workflowInspectorThreadId])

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
        if (requestedMode === "browser" && closeWorkflowBrowser()) return
        if (requestedMode && requestedMode !== mode &&
            !(requestedMode === "browser" && ownsBrowserRef.current)) return
        closeFromUser()
      }),
    [closeFromUser, closeWorkflowBrowser, mode]
  )

  useEffect(() => {
    const onPanelCloseRequest = window.api?.browser?.onPanelCloseRequest
    if (typeof onPanelCloseRequest !== "function") return
    return onPanelCloseRequest((request) => {
      if (closeWorkflowBrowser(request?.threadId)) return
      if (open && mode === "browser") close()
      onStandardBrowserCloseRequest?.()
    })
  }, [close, closeWorkflowBrowser, mode, onStandardBrowserCloseRequest, open])

  useEffect(
    () =>
      onDestroyOpenBrowserResourcePanel(() => {
        if (!open || mode !== "browser") return
        close()
      }),
    [close, mode, open]
  )

  useLayoutEffect(() => {
    const switchedThread = lastMainPreviewThread.current !== mainPreviewThreadId
    lastMainPreviewThread.current = mainPreviewThreadId
    if (workflowBrowser && open && mode === "browser") {
      // The inspector takes over the existing session. Releasing a viewport is
      // sufficient here. Detaching would reset the browser and cancel playback.
      ownsBrowserRef.current = false
      close()
      return
    }
    if (!usePreviewDrawer || !drawerInScope) close()
    if (!usePreviewDrawer && drawerOwner === mainPreviewThreadId && mainPreviewThreadId) {
      updateThreadPreview(mainPreviewThreadId, { drawerOpen: false })
    }
    const remembered = restoreThreadPreview ? getThreadPreview(mainPreviewThreadId) : undefined
    if (restoreThreadPreview && mainPreviewThreadId && usePreviewDrawer && drawerVisible && mode === "preview" &&
        drawerOwner === mainPreviewThreadId && !remembered?.drawerOpen) {
      updateThreadPreview(mainPreviewThreadId, { drawerOpen: true })
    }
    if (restoreThreadPreview && switchedThread && !drawerVisible && usePreviewDrawer && mainPreviewThreadId &&
        remembered?.drawerOpen && hasRememberedThreadFile(remembered)) {
      updateThreadPreview(mainPreviewThreadId, { drawerOpen: true })
      setDrawerOwner(mainPreviewThreadId)
      setMode("preview")
      setBrowserUrl(null)
      setInlinePreview(null)
      setFilePreview(null)
      setFilePreviewThreadId(null)
      setOpen(true)
    }
  }, [close, drawerInScope, drawerOwner, drawerVisible, mainPreviewThreadId, mode, open, restoreThreadPreview, usePreviewDrawer, workflowBrowser])

  const selectMode = useCallback(
    (
      nextMode: ResourcePanelOverlayMode,
      options?: {
        ownerThreadId?: string
        browserThreadId?: string
        browserPanelWidth?: number | "default"
        browserUrl?: string
        inlinePreview?: ResourcePanelInlinePreview
        filePreview?: OpenResourcePreviewRequest
      }
    ) => {
      if (options?.ownerThreadId && options.ownerThreadId !== activeThreadId) return false
      if (workflowInspectorThreadId && (nextMode === "browser" || nextMode === "git")) {
        if (open && mode === "browser" && nextMode === "browser") {
          ownsBrowserRef.current = false
          close()
        } else if (open) closeFromUser()
        const state = useAppStore.getState()
        if (nextMode === "git") state.setGitChangeNoticePending(workflowInspectorThreadId, false)
        state.setWorkflowInspectorResource(workflowInspectorThreadId, nextMode, options?.browserUrl, undefined, options?.browserThreadId, options?.browserPanelWidth)
        return true
      }
      if (standardRightPanelMounted && !(btwTabsVisible && nextMode === "preview")) {
        close()
        if (nextMode === "browser" && activeThreadId && options?.browserUrl)
          requestStandardBrowserNavigation(activeThreadId, options.browserUrl)
        setRightModule(nextMode)
        if (options?.filePreview) emitOpenResourcePreview(options.filePreview)
        return false
      }
      if (nextMode !== "browser") detachBrowser()
      else ownsBrowserRef.current = true
      setMode(nextMode)
      setBrowserUrl(options?.browserUrl ?? null)
      setInlinePreview(options?.inlinePreview ?? null)
      const nextFilePreview = options?.filePreview
        ? createOpenResourcePreviewDetail(options.filePreview)
        : null
      const nextOwner = options?.ownerThreadId ?? (nextMode === "preview" && !options?.inlinePreview &&
        nextFilePreview?.threadId === mainPreviewThreadId ? mainPreviewThreadId : null)
      if (drawerOwner && drawerOwner !== nextOwner) updateThreadPreview(drawerOwner, { drawerOpen: false })
      if (restoreThreadPreview && nextMode === "preview" && nextOwner === mainPreviewThreadId && nextOwner) updateThreadPreview(nextOwner, { drawerOpen: true })
      setDrawerOwner(nextOwner)
      setFilePreview(nextFilePreview)
      setFilePreviewThreadId(nextFilePreview?.threadId ?? null)
      setOpen(true)
      return false
    },
    [activeThreadId, btwTabsVisible, close, closeFromUser, detachBrowser, drawerOwner, mainPreviewThreadId, mode, open, restoreThreadPreview, setRightModule, standardRightPanelMounted, workflowInspectorThreadId]
  )

  useLayoutEffect(() => {
    const pending = useStandardBrowserNavigation.getState().pending
    if (pending && (!standardRightPanelMounted || rightModule !== "browser" || pending.threadId !== activeThreadId))
      consumeStandardBrowserNavigation(pending.id)
  }, [activeThreadId, rightModule, standardRightPanelMounted])

  useEffect(() => {
    return onOpenResourcePanelOverlay(detail => {
      const route = useAppStore.getState()
      if (detail.ownerThreadId && (detail.ownerThreadId !== activeThreadId || route.mainView !== renderedMainView)) return false
      if (detail.mode === "browser" && detail.ownerThreadId && detail.browserUrl &&
          (isAgentFocusActive || btwTabsVisible || route.showCustomizeView || getBrowserPageConfirmation() || route.currentThreadId !== detail.ownerThreadId)) return false
      selectMode(detail.mode, detail)
      return true
    })
  }, [activeThreadId, btwTabsVisible, isAgentFocusActive, renderedMainView, selectMode])

  const handleBrowserPanelRequest = useCallback((threadId: string | null, panelWidth?: number | "default") => {
    if (!btwTabsVisible) {
      return selectMode("browser", { browserThreadId: threadId ?? undefined, browserPanelWidth: panelWidth })
    }
    if (!threadId || threadId !== browserRequestThreadId) return false
    if (drawerOwner) updateThreadPreview(drawerOwner, { drawerOpen: false })
    ownsBrowserRef.current = true
    setDrawerOwner(threadId)
    setMode("browser")
    setBrowserUrl(null)
    setInlinePreview(null)
    setFilePreview(null)
    setFilePreviewThreadId(null)
    setOpen(true)
    return false
  }, [btwTabsVisible, browserRequestThreadId, drawerOwner, selectMode])

  const getWorkflowBtwBrowserOwner = useCallback((): string | null | undefined => {
    const app = useAppStore.getState()
    const focus = app.workflowAgentFocusView
    if (!workflowInspectorThreadId || app.mainView !== "thread" || app.showCustomizeView ||
        app.currentThreadId !== workflowInspectorThreadId || focus?.threadId !== workflowInspectorThreadId) return
    const { selected, tabs } = useBtwChat.getState()
    const isOpenSideThread = (threadId: string) => tabs.some(tab =>
      tab.id === threadId && tab.parentId === workflowInspectorThreadId && !tab.closeState
    )
    const pane = document.querySelector<HTMLElement>("[data-workflow-btw-pane][data-btw-pane]")
    if (pane?.getClientRects().length && !pane.closest('[inert], [aria-hidden="true"]')) {
      const threadId = pane.dataset.btwPane
      return threadId && selected[workflowInspectorThreadId] === threadId && isOpenSideThread(threadId) ? threadId : null
    }
    // Opening Browser replaces the auxiliary pane with its Browser tab.
    const browserThreadId = focus.kind === "new-tab" && focus.resource === "browser" ? focus.browserThreadId : undefined
    return browserThreadId && isOpenSideThread(browserThreadId) ? browserThreadId : undefined
  }, [workflowInspectorThreadId])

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
    getWorkflowBtwBrowserOwner,
    mainView: renderedMainView,
    rightPanelCollapsed,
    isAgentFocusActive,
    overlayModule: drawerVisible ? mode : standardDraftPanelMounted && rightModule === "browser" ? "browser" : null,
    overlayThreadId,
    workflowBrowserVisible: workflowBrowser,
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
      onClose={closeFromUser}
      matchSideChatWidth={restoreThreadPreview && sideChatSplit && previewsMainFile}
      dockedSidebarWidth={dockFilePreview ? sidebarWidth : undefined}
      maximized={dockFilePreview && previewFullscreen}
      defaultWidth={mode === "browser" ? `${BROWSER_DEFAULT_WIDTH_PERCENT}%` : 720}
      widthRestoreEvent={mode === "browser" ? BROWSER_PANEL_RESTORE_WIDTH_EVENT : undefined}
    >
      {(mode === "git" || drawerVisible || (mode === "preview" && !restoreThreadPreview)) && (
        <RightPanel
          threadId={overlayThreadId}
          moduleMode={mode}
          compactSessionDiff={restoreThreadPreview && renderedMainView === "harness" && Boolean(activeThreadId) && overlayThreadId === activeThreadId}
          restoreThreadPreview={restoreThreadPreview && mainPreviewThreadId !== null && overlayThreadId === mainPreviewThreadId}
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
          onRequestWorkMode={closeFromUser}
          onPreviewFullscreenChange={dockFilePreview ? onPreviewFullscreenChange : undefined}
        />
      )}
    </OverlayDrawer>
  )
}
