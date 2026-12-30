import {
  DEFAULT_BOT_VIEW, botMainConversationSelection, boardWorkConversation, restoreBoardReturn, useBotViewStore, type HarnessBoardReturn
} from "@/components/bots/view-store"
import type { OpenWorkThread } from "@/components/task-board/board-actions"
import { BtwPane, BTW_LAUNCHER_TAB } from "./components/panels/BtwPane"
import { setFullSideView, useBtwChat, useDesktopBtwViewport } from "./lib/btw-chat"
import { ProjectAgentWorkspaceHost } from "@/components/dashboard/ProjectAgentWorkspaceHost"
import { ThreadSearchButton, ThreadSearchDialog } from "@/components/search/ThreadSearchDialog"
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  lazy,
  Suspense
} from "react"
import { PageEntryGuide } from "@/components/guides/PageEntryGuide"
import projectModeGuideImage from "@/assets/guides/feature-create-guide-v5.png"
import {
  Briefcase,
  Eye,
  GitBranch,
  Globe2,
  GripVertical,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Search
} from "lucide-react"
import { ThreadSidebar } from "@/components/sidebar/ThreadSidebar"
import { SettingsOverlay } from "@/components/customize/SettingsOverlay"
import { CmbDevClawLogo } from "@/components/branding/CmbDevClawLogo"
import { TabbedPanel } from "@/components/tabs"
import { RightPanel } from "@/components/panels/RightPanel"
import { invalidateOpenResourcePreviewIntent } from "@/lib/resource-preview-events"
import { getWorkflowBrowserPanelFlex, useRightPanelLayout } from "@/components/panels/useRightPanelLayout"
import { useRightPanelModule } from "@/components/panels/useRightPanelModule"
import { useCompactToolDisplay } from "@/lib/compact-tool-preference"
import { WorkerStreamPanel } from "@/components/chat/WorkerStreamPanel"
import { SubagentStreamPanel } from "@/components/chat/SubagentStreamPanel"
import { WorkflowAgentStreamPanel } from "@/components/chat/WorkflowAgentStreamPanel"
import { ProductModeView } from "@/components/requirement/ProductModeView"
import { DesignModeEntryView } from "@/components/design/DesignModeEntryView"
import { useDesignWorkspaceController, useDesignMarketIntent } from "@/components/design/use-design-workspace-controller"
import { activateDesignMode, closeDraftResourcePanel } from "@/components/requirement/useProductModeController"
import { hasOpenModalDialog } from "@/lib/modal-dialog"
const BotsHubView = lazy(() => import("@/components/task-board/BotsHubView").then(m => ({ default: m.BotsHubView })))
const KanbanView = lazy(() =>
  import("@/components/kanban").then((m) => ({ default: m.KanbanView }))
)
const HarnessBoardView = lazy(() =>
  import("@/components/harness-board/HarnessBoardView").then((m) => ({
    default: m.HarnessBoardView
  }))
)
const ClaudeCodePanel = lazy(() =>
  import("@/components/customize/ClaudeCodePanel").then((m) => ({ default: m.ClaudeCodePanel }))
)
const CustomizeView = lazy(() =>
  import("@/components/customize/CustomizeView").then((m) => ({ default: m.CustomizeView }))
)
const ScheduledPanel = lazy(() =>
  import("@/components/customize/ScheduledPanel").then((m) => ({ default: m.ScheduledPanel }))
)
const MarketPanel = lazy(() =>
  import("@/components/customize/MarketPanel").then((m) => ({ default: m.MarketPanel }))
)
const DashboardView = lazy(() =>
  import("@/components/dashboard/DashboardView").then((m) => ({ default: m.DashboardView }))
)
import { ResizeHandle } from "@/components/ui/resizable"
import { DocumentPreviewSlot } from "@/components/panels/DocumentPreviewSlot"
import { closeDocumentPanel, useDocumentPanel } from "@/lib/document-preview-panel"
import { OverlayDrawer } from "@/components/panels/OverlayDrawer"
import { ResourcePanelOverlay } from "@/components/panels/ResourcePanelOverlay"
import { closeResourcePanelOverlay, openResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"
import { PetStateBridge } from "@/components/pet/PetStateBridge"
import { DEFAULT_BROWSER_CDP_CONFIG, initializeStartupWorkspace, observeLastChat, useAppStore } from "@/lib/store"
import { useGitChangeNoticeListener } from "@/components/git/GitChangeNotice"
import { ThreadProvider } from "@/lib/thread-context"
import { BotConversationTransitions } from "@/components/bots/BotConversationTransitions"
import { ElectronIPCTransport } from "@/lib/electron-transport"
import { getThemeDefinition } from "@/lib/theme-registry"
import { getThemePreference, subscribeThemePreference } from "@/lib/theme-preference"
import { initMMJ, updateMMJUserInfo } from "../js/mmjUtils"
import { useZhaohuGroupRequest } from "@/lib/create-zhaohu-group"
import { AttachmentConfirmationDialog } from "@/components/chat/AttachmentConfirmationDialog"
import { toast, Toaster } from "sonner"
import { useShallow } from "zustand/react/shallow"
import { evolutionApi } from "@/api/evolution"
import {
  canPresentReviewCandidateNotification,
  cloudEvolutionUpdateSignature,
  getCloudEvolutionPromptSignature,
  hasUnreadCloudEvolutionUpdates,
  markCloudEvolutionUpdatesSeen,
  markReviewCandidatesNotified,
  pendingCloudEvolutionUpdates,
  reviewableCandidates,
  setCloudEvolutionPromptSignature,
  unnotifiedReviewCandidates
} from "@/lib/evolution-notices"
import { useMyUploadedSkills } from "@/lib/use-my-uploaded-skills"
import {
  configureAppCatalogLoaders,
  ensureDisabledSkillsChangedInvalidationSource,
  ensureSkillsChangedInvalidationSource,
  invalidateMarketSkillCatalog,
  revalidateSkillCatalog
} from "@/lib/app-catalog-cache"
import { loadPluginCatalogPages, loadSkillCatalogPages } from "@/lib/skill-plugin-catalog"
import { invalidateModelCatalogCache } from "@/lib/model-catalog-cache"

configureAppCatalogLoaders({
  skills: (key, isCurrent) => loadSkillCatalogPages(key, "app-skill-catalog", isCurrent),
  plugins: (key, isCurrent) => loadPluginCatalogPages(key, "app-plugin-catalog", isCurrent)
})
interface UserInfoConfig {
  sapId: string
  ystId: string
  userName: string
  originOrgId: string
  orgName: string
  pathName: string
  originPathId: string
  ystRefreshToken: string
  ystCode: string
  ystAccessToken: string
}

async function migrateDisabledSkillsFromLocalStorage(): Promise<void> {
  try {
    const saved = localStorage.getItem("disabled-skills")
    if (!saved) return
    const parsed = JSON.parse(saved) as unknown
    if (!Array.isArray(parsed) || parsed.length === 0) return
    await window.api.skills.setDisabled(parsed.filter((s): s is string => typeof s === "string"))
    localStorage.removeItem("disabled-skills")
  } catch {
    /* migration is best-effort */
  }
}

const LEFT_MIN = 200
const LEFT_MAX = 400
const LEFT_DEFAULT = 280
const LEFT_RESIZE_HANDLE_WIDTH = 6
const hasSelectedBtw = (threadId: string): boolean => Boolean(useBtwChat.getState().selected[threadId])

interface WorkerSplitHandleProps {
  onDrag: (totalDelta: number) => void
}

function WorkerSplitHandle({ onDrag }: WorkerSplitHandleProps): React.JSX.Element {
  const startXRef = useRef(0)

  const handleMouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      startXRef.current = event.clientX
      let frame: number | null = null
      let latestDelta = 0

      const flushDrag = (): void => {
        frame = null
        onDrag(latestDelta)
      }

      const scheduleDrag = (delta: number): void => {
        latestDelta = delta
        if (frame === null) {
          frame = window.requestAnimationFrame(flushDrag)
        }
      }

      const handleMouseMove = (moveEvent: MouseEvent): void => {
        scheduleDrag(moveEvent.clientX - startXRef.current)
      }

      const handleMouseUp = (): void => {
        if (frame !== null) {
          window.cancelAnimationFrame(frame)
          frame = null
          onDrag(latestDelta)
        }
        document.removeEventListener("mousemove", handleMouseMove)
        document.removeEventListener("mouseup", handleMouseUp)
        document.body.style.cursor = ""
        document.body.style.userSelect = ""
      }

      document.addEventListener("mousemove", handleMouseMove)
      document.addEventListener("mouseup", handleMouseUp)
      document.body.style.cursor = "col-resize"
      document.body.style.userSelect = "none"
    },
    [onDrag]
  )

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      title="拖动调整主对话和代理记录宽度"
      onMouseDown={handleMouseDown}
      className="group relative z-20 flex h-full w-5 shrink-0 cursor-col-resize select-none items-center justify-center border-x border-border bg-background-interactive/55 shadow-[0_0_18px_rgba(0,0,0,0.08)] backdrop-blur transition-colors hover:border-border-emphasis hover:bg-background-interactive"
    >
      <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-gradient-to-b from-transparent via-stone-500/45 to-transparent" />
      <div className="relative flex h-12 w-3 items-center justify-center rounded-full border border-border bg-background text-muted-foreground opacity-75 shadow-sm transition-all group-hover:scale-105 group-hover:border-border-emphasis group-hover:text-foreground group-hover:opacity-100">
        <GripVertical className="size-3" strokeWidth={2.2} />
      </div>
    </div>
  )
}

function AnimatedThreadSidebar({
  hidden,
  activeChatSidebar = false,
  sidebarMode,
  width,
  onResize
}: {
  hidden: boolean
  activeChatSidebar?: boolean
  sidebarMode?: "chat" | "project"
  width: number
  onResize: (totalDelta: number) => void
}): React.JSX.Element {
  return (
    <div
      data-app-route-control
      aria-hidden={hidden}
      inert={hidden}
      className={`flex shrink-0 overflow-hidden transition-[width,opacity] duration-300 ease-out ${
        hidden ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
      style={{ width: hidden ? 0 : width + LEFT_RESIZE_HANDLE_WIDTH }}
    >
      <div style={{ width }} className="shrink-0">
        <ThreadSidebar hidden={hidden} activeChatSidebar={activeChatSidebar && !hidden} sidebarMode={sidebarMode} />
      </div>
      <ResizeHandle onDrag={onResize} />
    </div>
  )
}

const ZhaohuGroupDialog = lazy(() => import("@/components/bots/ZhaohuGroupDialog"))

function ZhaohuGroupDialogHost() {
  const request = useZhaohuGroupRequest(state => state.pending)
  if (!request) return null
  return (
    <Suspense fallback={null}>
      <ZhaohuGroupDialog key={request.id} client={window.api.bots} request={request} onOpen={(botId, conversationId) => {
        const hostId = window.api.bots.hostId
        const views = useBotViewStore.getState()
        views.update(hostId, { ...botMainConversationSelection(views.hosts[hostId], botId, conversationId), showArchived: false })
        useAppStore.getState().setMainView("bots")
      }} />
    </Suspense>
  )
}

function App(): React.JSX.Element {
  const themePreference = useSyncExternalStore(
    subscribeThemePreference,
    getThemePreference,
    getThemePreference
  )
  const toastTheme = getThemeDefinition(themePreference).colorScheme
  const {
    currentThreadId,
    loadDashboardAllowed,
    loadGitChangeNoticeEnabled,
    loadModels,
    dashboardAllowed,
    mainView,
    showCustomizeView,
    accountRevision,
    sidebarCollapsed,
    toggleSidebar,
    rightPanelCollapsed,
    toggleRightPanel,
    rightPanelWorkRequest,
    rightModule,
    setRightModule,
    setBrowserCdpConfig,
    setPendingEvolution,
    workerFocusView,
    subagentFocusView,
    workflowAgentFocusView,
    setShowCustomizeView,
    setEvolutionTab,
    setCloudEvolutionUpdates,
    pluginVersion,
    gitChangeNoticePendingByThread,
    gitWorkspaceByThread,
    setGitChangeNoticePending
  } = useAppStore(
    useShallow((state) => ({
      currentThreadId: state.currentThreadId,
      loadDashboardAllowed: state.loadDashboardAllowed,
      loadGitChangeNoticeEnabled: state.loadGitChangeNoticeEnabled,
      loadModels: state.loadModels,
      dashboardAllowed: state.dashboardAllowed,
      mainView: state.mainView,
      showCustomizeView: state.showCustomizeView,
      accountRevision: state.accountRevision,
      sidebarCollapsed: state.sidebarCollapsed,
      toggleSidebar: state.toggleSidebar,
      rightPanelCollapsed: state.rightPanelCollapsed,
      toggleRightPanel: state.toggleRightPanel,
      rightPanelWorkRequest: state.rightPanelWorkRequest,
      rightModule: state.rightModule,
      setRightModule: state.setRightModule,
      setBrowserCdpConfig: state.setBrowserCdpConfig,
      setPendingEvolution: state.setPendingEvolution,
      workerFocusView: state.workerFocusView,
      subagentFocusView: state.subagentFocusView,
      workflowAgentFocusView: state.workflowAgentFocusView,
      setShowCustomizeView: state.setShowCustomizeView,
      setEvolutionTab: state.setEvolutionTab,
      setCloudEvolutionUpdates: state.setCloudEvolutionUpdates,
      pluginVersion: state.pluginVersion,
      gitChangeNoticePendingByThread: state.gitChangeNoticePendingByThread,
      gitWorkspaceByThread: state.gitWorkspaceByThread,
      setGitChangeNoticePending: state.setGitChangeNoticePending
    }))
  )
  const { ownedSkillKeys } = useMyUploadedSkills()

  useEffect(() => {
    if (mainView === "design-market") useAppStore.getState().setMainView("design-market")
  }, [mainView])

  useEffect(
    () =>
      window.api.models.onUserInfoChanged(() => {
        // Discard only account-owned pages/requests; workspace and drafts stay intact.
        invalidateMarketSkillCatalog()
        useAppStore.setState((state) => ({
          accountRevision: state.accountRevision + 1,
          dashboardAllowed: null
        }))
        void loadDashboardAllowed()
      }),
    [loadDashboardAllowed]
  )

  useEffect(() => {
    ensureSkillsChangedInvalidationSource((listener) => window.api.skills.onChanged(listener))
    ensureDisabledSkillsChangedInvalidationSource((listener) =>
      window.api.hooks.onChanged(listener)
    )
  }, [])

  useEffect(() => {
    void loadModels()
    return window.api.models.onChanged(() => {
      invalidateModelCatalogCache()
      void loadModels(true)
    })
  }, [loadModels])

  const [isLoading, setIsLoading] = useState(true)
  const [leftWidth, setLeftWidth] = useState(LEFT_DEFAULT)
  const [workerSplitLeftPercent, setWorkerSplitLeftPercent] = useState(50)
  const [harnessBoardEntry, setHarnessBoardEntry] = useState<HarnessBoardReturn>()
  const clearHarnessBoardEntry = useCallback(() => setHarnessBoardEntry(undefined), [])
  const openHarnessBoardEntry = useCallback((entry: HarnessBoardReturn) => {
    setHarnessBoardEntry(entry)
    useAppStore.getState().setMainView("harness")
  }, [])
  const openHarnessBoardWork = useCallback((work: Parameters<OpenWorkThread>[0], target: HarnessBoardReturn,
    destination: Parameters<OpenWorkThread>[1]) => {
    const hostId = window.api.bots.hostId
    const store = useBotViewStore.getState()
    store.update(hostId, boardWorkConversation(work, destination, store.hosts[hostId] ?? DEFAULT_BOT_VIEW, target))
    useAppStore.getState().setMainView("bots")
  }, [])
  const [harnessSessionThreadId, setHarnessSessionThreadId] = useState<string | null>(null)
  // Version and local-IP metadata belong to the application lifetime, not to a
  // ChatContainer. Keeping these listeners here avoids repeating IPC requests
  // and user-info refreshes every time a thread surface remounts.
  useEffect(() => {
    const { ipcRenderer } = window.electron
    const removeBoardListener = ipcRenderer.on("bots:board:open", (hostId, workId) => {
      if (hostId !== window.api.bots.hostId || typeof workId !== "string" || !workId) return
      useBotViewStore.getState().update(window.api.bots.hostId, {
        ...restoreBoardReturn(null), boardScope: "all", boardProjectId: null,
        boardProjectTab: "tasks", selectedBoardWorkId: workId
      })
      useAppStore.getState().setMainView("bots")
    })
    const removeVersionListener = ipcRenderer.on("version", (version: unknown) => {
      if (typeof version !== "string" || !version) return
      localStorage.setItem("version", version)
      updateMMJUserInfo()
    })
    const removeIpListener = ipcRenderer.on("ip", (ip: unknown) => {
      if (typeof ip !== "string" || !ip) return
      localStorage.setItem("localIp", ip)
    })

    void Promise.allSettled([
      ipcRenderer.invoke("get-version").then((version: unknown) => {
        if (typeof version !== "string" || !version) return
        localStorage.setItem("version", version)
        updateMMJUserInfo()
      }),
      ipcRenderer.invoke("get-local-ip").then((ip: unknown) => {
        if (typeof ip !== "string" || !ip) return
        localStorage.setItem("localIp", ip)
        updateMMJUserInfo()
      })
    ])

    return () => {
      if (typeof removeBoardListener === "function") removeBoardListener()
      if (typeof removeVersionListener === "function") removeVersionListener()
      if (typeof removeIpListener === "function") removeIpListener()
    }
  }, [])

  const [zoomLevel, setZoomLevel] = useState(1)
  const [bus, setBus] = useState(true)
  const workerFocusTransportRef = useRef<ElectronIPCTransport | null>(null)
  // Delay loading ClaudeCodePanel code until user opens it once.
  // After first open, keep it mounted (hidden when inactive) to preserve sessions.
  const [claudeCodeMounted, setClaudeCodeMounted] = useState(false)
  const panelToggleBaseClass =
    "group inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-transparent px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 outline-none focus-visible:ring-1 focus-visible:ring-border focus-visible:ring-offset-0 active:scale-95"
  const moduleActiveClass =
    "text-status-warning bg-status-warning/15 border-status-warning/45 hover:bg-status-warning/20"
  const moduleInactiveClass = "text-foreground hover:bg-muted/45"
  const sidebarToggleText = sidebarCollapsed ? "显示侧边栏" : "隐藏侧边栏"
  const rightPanelToggleText = rightPanelCollapsed ? "显示右侧面板" : "隐藏右侧面板"
  // Keep the route consumed by the expensive center/right surfaces atomic. A
  // task click updates the lightweight sidebar immediately, while React may
  // finish the old surface and yield before committing the new task/mode as a
  // single unit. In particular, the center must never render task B while the
  // right panel still reads task A from the global store.
  const workflowFocusThreadId = workflowAgentFocusView?.threadId
  const selectedRenderRoute = useMemo(
    () => ({
      mainView,
      threadId: currentThreadId,
      harnessSessionThreadId,
      workerFocusView,
      subagentFocusView,
      workflowFocusThreadId
    }),
    [
      currentThreadId,
      harnessSessionThreadId,
      mainView,
      subagentFocusView,
      workerFocusView,
      workflowFocusThreadId
    ]
  )
  const renderedRoute = useDeferredValue(selectedRenderRoute)
  const renderRoutePending = renderedRoute !== selectedRenderRoute
  const renderedMainView = renderedRoute.mainView
  useDesignMarketIntent(activateDesignMode)
  const designActive = renderedMainView === "design"
  const [productDraftThreadId, setProductDraftThreadId] = useState<string | null>(null)
  const focusDesignSearch = useDesignWorkspaceController(state => state.focusDesignSearch)
  useEffect(() => {
    if (!designActive) return
    const handleShortcut = (event: KeyboardEvent): void => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "k" ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        hasOpenModalDialog()
      ) return
      event.preventDefault()
      focusDesignSearch()
    }
    window.addEventListener("keydown", handleShortcut)
    return () => window.removeEventListener("keydown", handleShortcut)
  }, [designActive, focusDesignSearch])
  const renderedThreadId = renderedRoute.threadId
  const renderedHarnessSessionThreadId = renderedRoute.harnessSessionThreadId
  const listenForRenderedThreadPreview = mainView === "thread" && currentThreadId === renderedThreadId
  const activeRightPanelThreadId = mainView === "harness" ? harnessSessionThreadId : currentThreadId
  const renderedRightPanelThreadId =
    renderedMainView === "harness" ? renderedHarnessSessionThreadId : renderedThreadId
  const draftPanelThreadId = renderedMainView === "product" && productDraftThreadId === renderedRightPanelThreadId
    ? productDraftThreadId : null
  const restoreThreadPreview = useCompactToolDisplay()
  useEffect(() => {
    void window.api.turnFiles?.setCompactEditCapture?.(restoreThreadPreview).catch(error => {
      console.warn("[TurnFiles] Could not update compact edit capture", error)
    })
  }, [restoreThreadPreview])
  const { panelModule: routedPanelModule, selectedModule: selectedRightModule } = useRightPanelModule({
    mainView,
    threadId: activeRightPanelThreadId,
    renderedMainView,
    renderedThreadId: renderedRightPanelThreadId,
    rightModule,
    setRightModule,
    hasSelectedBtw,
    restoreThreadPreview
  })
  const desktopBtw = useDesktopBtwViewport()
  const hasBtw = useBtwChat(state => state.tabs.some(tab => tab.parentId === renderedThreadId))
  const hasBtwLauncher = useBtwChat(state => renderedThreadId !== null && state.selected[renderedThreadId] === BTW_LAUNCHER_TAB)
  const showBtw = desktopBtw && routedPanelModule === "btw" && (hasBtw || hasBtwLauncher)
  const panelModule = routedPanelModule === "btw" && (!showBtw || renderedMainView !== "thread") ? "work" : routedPanelModule
  const threadSidebarWidth = sidebarCollapsed ? 0 : leftWidth + LEFT_RESIZE_HANDLE_WIDTH
  const {
    rightPanelSplitRef,
    rightPanelMainRef,
    rightPanelContainerRef,
    previewFullscreen,
    browserFullscreen,
    showRightResizeHandle,
    mainClassName: fullscreenMainClassName,
    mainStyle: fullscreenMainStyle,
    panelClassName: fullscreenRightPanelClassName,
    panelStyle: fullscreenRightPanelStyle,
    handleRightResizeStart,
    handleRightResize,
    handleRightResizeEnd,
    setPreviewFullscreen,
    setBrowserFullscreen
  } = useRightPanelLayout({
    rightModule: panelModule,
    sidebarWidth: sidebarCollapsed ? 0 : leftWidth,
    sidebarOutsidePanelWidth: renderedMainView === "thread" ? threadSidebarWidth : 0,
    // The project sidebar is inside the split, unlike the ordinary chat sidebar.
    threadPreviewSidebarWidth: renderedMainView === "harness" || (restoreThreadPreview && renderedMainView === "thread")
      ? threadSidebarWidth + LEFT_RESIZE_HANDLE_WIDTH : undefined,
    // A docked preview uses the same fullscreen layout in both tool displays.
    previewFullscreenScope: draftPanelThreadId ? JSON.stringify([draftPanelThreadId, panelModule]) : restoreThreadPreview || !rightPanelCollapsed
      ? JSON.stringify([renderedMainView, renderedRightPanelThreadId, rightPanelCollapsed]) : undefined
  })

  const draftPanelVisible = Boolean(draftPanelThreadId && (panelModule === "browser" || panelModule === "preview"))
  const listenForDraftPreview = mainView === "product" && currentThreadId === draftPanelThreadId
  const closeDraftPanel = useCallback(() => {
    if (draftPanelThreadId) closeDraftResourcePanel(draftPanelThreadId)
    setPreviewFullscreen(false)
    setBrowserFullscreen(false)
  }, [draftPanelThreadId, setPreviewFullscreen, setBrowserFullscreen])

  const isThreadWorkerFocusActive =
    renderedMainView === "thread" &&
    Boolean(renderedThreadId && renderedRoute.workerFocusView?.threadId === renderedThreadId)
  const isHarnessWorkerFocusActive =
    renderedMainView === "harness" &&
    Boolean(
      renderedHarnessSessionThreadId &&
      renderedRoute.workerFocusView?.threadId === renderedHarnessSessionThreadId
    )
  const isWorkerFocusActive = isThreadWorkerFocusActive || isHarnessWorkerFocusActive
  const isThreadSubagentFocusActive =
    renderedMainView === "thread" &&
    Boolean(renderedThreadId && renderedRoute.subagentFocusView?.threadId === renderedThreadId)
  const isHarnessSubagentFocusActive =
    renderedMainView === "harness" &&
    Boolean(
      renderedHarnessSessionThreadId &&
      renderedRoute.subagentFocusView?.threadId === renderedHarnessSessionThreadId
    )
  const isSubagentFocusActive = isThreadSubagentFocusActive || isHarnessSubagentFocusActive
  const isThreadWorkflowAgentFocusActive =
    renderedMainView === "thread" &&
    Boolean(renderedThreadId && renderedRoute.workflowFocusThreadId === renderedThreadId)
  const isHarnessWorkflowAgentFocusActive =
    renderedMainView === "harness" &&
    Boolean(
      renderedHarnessSessionThreadId &&
      renderedRoute.workflowFocusThreadId === renderedHarnessSessionThreadId
    )
  const isWorkflowAgentFocusActive =
    isThreadWorkflowAgentFocusActive || isHarnessWorkflowAgentFocusActive
  const workflowBrowserWidth = isWorkflowAgentFocusActive && workflowAgentFocusView?.kind === "new-tab" &&
    workflowAgentFocusView.threadId === renderedRightPanelThreadId ? workflowAgentFocusView.browserPanelWidth : undefined
  const workflowBrowserFlex = workflowBrowserWidth === undefined ? undefined : getWorkflowBrowserPanelFlex(workflowBrowserWidth)
  const splitConversationStyle = workflowBrowserFlex ? { flex: 1 } : { width: `${workerSplitLeftPercent}%` }
  const isAgentFocusActive =
    isWorkerFocusActive || isSubagentFocusActive || isWorkflowAgentFocusActive
  const isHarnessAgentFocusActive =
    isHarnessWorkerFocusActive || isHarnessSubagentFocusActive || isHarnessWorkflowAgentFocusActive

  useEffect(() => {
    if (!workerFocusView?.threadId || !workerFocusView.workerThreadId) return

    const threadId = workerFocusView.threadId
    const workerThreadId = workerFocusView.workerThreadId
    const focusToken =
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    let cancelled = false
    let transport = new ElectronIPCTransport()
    workerFocusTransportRef.current = transport

    const unsubscribe = window.api.agent.onCoordinatorWorkerStream(threadId, (event) => {
      if (workerFocusTransportRef.current !== transport) return
      if (event.type === "worker_tool_phases") {
        const state = useAppStore.getState()
        if (event.focusToken !== focusToken || event.workerThreadId !== workerThreadId ||
            state.workerFocusView?.threadId !== threadId ||
            state.workerFocusView.workerThreadId !== workerThreadId ||
            (state.workerToolPhases?.workerTurn ?? 0) > event.workerTurn) return
        useAppStore.setState({ workerToolPhases: event.phases ? event : undefined })
        return
      }
      if (event.resetWorkerDraft) {
        const state = useAppStore.getState()
        if (event.resetWorkerDraft.workerThreadId !== workerThreadId || state.workerFocusView?.workerThreadId !== workerThreadId) return
        const prefix = transport.workerPrefixForReset(event, state.workerFocusMessages)
        transport = new ElectronIPCTransport()
        workerFocusTransportRef.current = transport
        useAppStore.setState({
          workerToolPhases: undefined,
          workerFocusMessages: prefix,
          workerFocusMessagesContentVersion: state.workerFocusMessagesContentVersion + 1
        })
      }
      const messages = transport.convertFocusedCoordinatorWorkerIPCEvent(event, threadId)
      if (messages.length > 0) {
        useAppStore.getState().appendWorkerFocusMessages(workerThreadId, messages, {
          orderedSnapshot:
            event.mode === "values" && (event.valuesSnapshotKind ?? "full") === "full"
        })
      }
    })

    void (async () => {
      try {
        await window.api.agent.setCoordinatorWorkerStreamFocus(threadId, workerThreadId, {
          focusToken
        })
        if (cancelled) {
          await window.api.agent.setCoordinatorWorkerStreamFocus(threadId, null, {
            expectedWorkerThreadId: workerThreadId,
            expectedFocusToken: focusToken
          })
          return
        }
        await window.api.agent.getCoordinatorWorkers(threadId)
      } catch (error) {
        console.warn("[WorkerFocusStream] Failed to bind worker stream:", error)
      }
    })()

    return () => {
      cancelled = true
      if (workerFocusTransportRef.current === transport) {
        workerFocusTransportRef.current = null
      }
      unsubscribe()
      void window.api.agent.setCoordinatorWorkerStreamFocus(threadId, null, {
        expectedWorkerThreadId: workerThreadId,
        expectedFocusToken: focusToken
      })
    }
  }, [workerFocusView?.threadId, workerFocusView?.workerThreadId])

  // NOTE: the workflow subagent tool-stream capture (subscribe + buffer + main-side
  // "viewing interest" registration) lives in WorkflowRunPanel, gated by that panel's
  // mount lifecycle — so the tap does work ONLY while a run is actually on screen.

  const initUser = () => {
    window.api.models.getUserInfo().then((user) => {
      const userInfo = user || ({} as UserInfoConfig)
      if (userInfo.sapId) {
        const headers: Record<string, string> = {
          ystRefreshToken: userInfo.ystRefreshToken || ""
        }
        if (userInfo.ystCode) headers.ystCode = userInfo.ystCode
        fetch(
          `https://archguardservice.paas.${import.meta.env.VITE_LOGIN_PT}.cn/cowork/login-info`,
          {
            method: "GET",
            headers
          }
        ).then(async (res) => {
          const result = await res.json()
          if (result.returnCode === "SUC0000") {
            const resBody = result.body
            setBus(true)
            await window.api.models.upsertUserInfo({
              sapId: resBody.sapId, //8
              ystId: resBody.ystId, //6
              userName: resBody.userName,
              originOrgId: resBody.originOrgId,
              orgName: resBody.orgName,
              pathName: resBody.pathName,
              originPathId: resBody.originPathId,
              ystRefreshToken: resBody.ystRefreshToken,
              ystCode: userInfo.ystCode,
              ystIdToken: resBody.ystIdToken,
              ystAccessToken: resBody.ystAccessToken
            })
            await loadDashboardAllowed()
          } else if (result.returnCode === "BIZ9000") {
            setBus(false)
          } else {
            window.electron.openLoginPage()
          }
        })
      } else {
        window.electron.openLoginPage()
      }
    })
  }

  useEffect(() => {
    const isExternalLink = (link: HTMLAnchorElement): boolean => {
      const rawHref = link.getAttribute("href")?.trim() ?? ""
      if (!rawHref) return false
      if (
        rawHref.startsWith("/") ||
        rawHref.startsWith("codex-file://") ||
        /^[a-zA-Z]:[\\/]/.test(rawHref)
      ) {
        return false
      }
      try {
        const url = new URL(link.href)
        return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:"
      } catch {
        return false
      }
    }

    document.addEventListener("click", (e) => {
      if (e.defaultPrevented) return
      const target = e.target as HTMLElement
      const link = target.closest("a") // 找到点击的<a>标签
      if (link instanceof HTMLAnchorElement && isExternalLink(link)) {
        e.preventDefault() // 阻止默认跳转
        window.electron.openExternal(link.href)
      }
    })
    initMMJ()
    initUser()
  }, [])

  // Track drag start widths
  const dragStartWidths = useRef<{ left: number; right: number } | null>(null)
  const workerSplitRef = useRef<HTMLDivElement>(null)
  const workerSplitStartRef = useRef<{ leftPercent: number; width: number } | null>(null)

  // Set platform-specific titlebar insets and track zoom
  useLayoutEffect(() => {
    const platform = window.electron?.process?.platform
    const TRAFFIC_LIGHT_BOTTOM_SCREEN = 40

    const updateInsets = (zoom: number): void => {
      // Only the macOS window controls overlap the top of the web content.
      const topInset = platform === "darwin" ? Math.ceil(TRAFFIC_LIGHT_BOTTOM_SCREEN / zoom) : 0
      document.documentElement.style.setProperty("--titlebar-inset-top", `${topInset}px`)
      if (platform === "darwin") {
        const TRAFFIC_LIGHT_X = 16
        const TRAFFIC_LIGHT_WIDTH = 70
        const leftInset = Math.ceil((TRAFFIC_LIGHT_X + TRAFFIC_LIGHT_WIDTH) / zoom)
        document.documentElement.style.setProperty("--titlebar-inset-left", `${leftInset}px`)
        document.documentElement.style.setProperty("--titlebar-inset-right", "0px")
      } else if (platform === "win32") {
        const WIN_CONTROLS_WIDTH = 140
        const rightInset = Math.ceil(WIN_CONTROLS_WIDTH / zoom)
        document.documentElement.style.setProperty("--titlebar-inset-left", "0px")
        document.documentElement.style.setProperty("--titlebar-inset-right", `${rightInset}px`)
      }
    }

    // Set insets immediately with zoom=1 so they're never missing
    updateInsets(1)

    const updateZoom = (): void => {
      const detectedZoom = Math.round((window.outerWidth / window.innerWidth) * 100) / 100
      if (detectedZoom > 0.5 && detectedZoom < 3) {
        setZoomLevel(detectedZoom)

        const TITLEBAR_HEIGHT_CSS = 36
        const titlebarScreenHeight = TITLEBAR_HEIGHT_CSS * detectedZoom
        const extraPaddingScreen = Math.max(0, TRAFFIC_LIGHT_BOTTOM_SCREEN - titlebarScreenHeight)
        const extraPaddingCss = Math.round(extraPaddingScreen / detectedZoom)
        document.documentElement.style.setProperty("--sidebar-safe-padding", `${extraPaddingCss}px`)

        updateInsets(detectedZoom)
      }
    }

    updateZoom()
    window.addEventListener("resize", updateZoom)
    return () => window.removeEventListener("resize", updateZoom)
  }, [])

  const leftMinWidth = LEFT_MIN

  const handleLeftResize = useCallback(
    (totalDelta: number) => {
      if (!dragStartWidths.current) {
        dragStartWidths.current = { left: leftWidth, right: 0 }
      }
      const newWidth = dragStartWidths.current.left + totalDelta
      setLeftWidth(Math.min(LEFT_MAX, Math.max(leftMinWidth, newWidth)))
    },
    [leftWidth, leftMinWidth]
  )

  const handleLeftWidthChange = useCallback((width: number) => {
    dragStartWidths.current = null
    setLeftWidth(Math.min(LEFT_MAX, Math.max(LEFT_MIN, width)))
  }, [])

  const handleWorkerSplitResize = useCallback(
    (totalDelta: number) => {
      if (!workerSplitStartRef.current) {
        const split = workerSplitRef.current
        const width = split?.clientWidth || window.innerWidth
        const leftWidth = workflowBrowserFlex && split?.firstElementChild?.getBoundingClientRect().width
        workerSplitStartRef.current = {
          leftPercent: leftWidth ? leftWidth / width * 100 : workerSplitLeftPercent,
          width
        }
        if (workflowBrowserFlex && renderedRightPanelThreadId) {
          useAppStore.getState().clearWorkflowInspectorBrowserWidth(renderedRightPanelThreadId)
        }
      }
      const { leftPercent, width } = workerSplitStartRef.current
      const nextPercent = leftPercent + (totalDelta / Math.max(1, width)) * 100
      setWorkerSplitLeftPercent(Math.min(70, Math.max(30, nextPercent)))
    },
    [renderedRightPanelThreadId, workerSplitLeftPercent, workflowBrowserFlex]
  )

  const selectPreviewModule = useCallback(() => {
    openResourcePanelOverlay("preview")
  }, [])

  const requestThreadPreviewModule = useCallback(() => {
    const route = useAppStore.getState()
    if (route.mainView === "thread" && route.currentThreadId === renderedThreadId) selectPreviewModule()
  }, [renderedThreadId, selectPreviewModule])

  const selectWorkModule = useCallback(() => {
    if (activeRightPanelThreadId) invalidateOpenResourcePreviewIntent(activeRightPanelThreadId)
    setRightModule("work")
  }, [activeRightPanelThreadId, setRightModule])

  const selectBrowserModule = useCallback(() => {
    openResourcePanelOverlay("browser")
  }, [])

  useEffect(() => {
    if (!rightPanelWorkRequest) return
    setRightModule("work")
  }, [rightPanelWorkRequest, setRightModule])

  const handleHarnessActiveSessionThreadChange = useCallback((threadId: string | null) => {
    setHarnessSessionThreadId((prev) => (prev === threadId ? prev : threadId))
  }, [])

  useGitChangeNoticeListener(activeRightPanelThreadId, selectedRightModule, restoreThreadPreview)
  const isActiveRightPanelThreadGit = activeRightPanelThreadId
    ? Boolean(gitWorkspaceByThread[activeRightPanelThreadId])
    : false
  const hasPendingGitDiff = activeRightPanelThreadId
    ? Boolean(
        gitChangeNoticePendingByThread[activeRightPanelThreadId] && isActiveRightPanelThreadGit
      )
    : false
  const showRightPanelModuleControls =
    mainView === "thread" || (mainView === "harness" && Boolean(harnessSessionThreadId))

  const showBtwTabs = Boolean(showBtw && renderedMainView === "thread" && !rightPanelCollapsed && !isAgentFocusActive && !showCustomizeView)
  const fullSideView = useBtwChat(s => s.fullSideView)
  const fullSideHasTab = useBtwChat(s => Boolean(s.fullSideView && s.selected[s.fullSideView.parentId]))
  useEffect(() => {
    if (!fullSideView || fullSideHasTab) return
    useBtwChat.setState(s => s.fullSideView === fullSideView && !s.selected[fullSideView.parentId]
      ? { fullSideView: null }
      : s)
  }, [fullSideView, fullSideHasTab])
  const documentInPanel = !rightPanelCollapsed && !showBtwTabs &&
    ((renderedMainView === "thread" && !isAgentFocusActive) ||
      (renderedMainView === "harness" && !!renderedHarnessSessionThreadId && !isHarnessAgentFocusActive))
  const showDocument = useCallback(() => {
    closeResourcePanelOverlay()
    if (documentInPanel) setRightModule("preview")
  }, [documentInPanel, setRightModule])
  const documentOpen = useDocumentPanel(
    JSON.stringify([mainView, activeRightPanelThreadId, showCustomizeView, accountRevision]),
    documentInPanel, panelModule, showDocument
  )
  const sideFull = showBtwTabs && fullSideView?.parentId === renderedThreadId
  const mainTabVisible = sideFull && fullSideView.showMain
  const sideChatSplit = showBtwTabs && !sideFull
  const sidePanelStyle = sideFull ? undefined : fullscreenRightPanelStyle
  const selectGitModule = useCallback(() => {
    if (activeRightPanelThreadId) {
      setGitChangeNoticePending(activeRightPanelThreadId, false)
    }
    openResourcePanelOverlay("git")
  }, [activeRightPanelThreadId, setGitChangeNoticePending])

  const closeStandardBrowser = useCallback(() => {
    if (useAppStore.getState().rightModule !== "browser") return
    if (activeRightPanelThreadId) invalidateOpenResourcePreviewIntent(activeRightPanelThreadId)
    const side = useBtwChat.getState()
    const selectedSideTab = activeRightPanelThreadId ? side.selected[activeRightPanelThreadId] : undefined
    setRightModule(mainView === "thread" && selectedSideTab ? "btw" : "work")
  }, [activeRightPanelThreadId, mainView, setRightModule])

  useEffect(() => {
    try {
      // 主应用已经处于打开/查看状态，清空宠物完成任务提醒队列。
      window.api.pet.clearCompletedTasks()
    } catch (error) {
      console.warn("[App] Failed to clear pet completed tasks:", error)
    }
  }, [activeRightPanelThreadId, mainView])

  useEffect(() => {
    if (mainView !== "harness") {
      setHarnessSessionThreadId(null)
    }
  }, [mainView])

  useEffect(() => {
    if (mainView !== "harness" || !workerFocusView?.threadId) return
    if (!harnessSessionThreadId || workerFocusView.threadId !== harnessSessionThreadId) {
      useAppStore.getState().closeWorkerFocusView()
    }
  }, [harnessSessionThreadId, mainView, workerFocusView?.threadId])

  useEffect(() => {
    if (mainView !== "harness" || !subagentFocusView?.threadId) return
    if (!harnessSessionThreadId || subagentFocusView.threadId !== harnessSessionThreadId) {
      useAppStore.getState().closeSubagentFocusView()
    }
  }, [harnessSessionThreadId, mainView, subagentFocusView?.threadId])

  // Same harness-session drop guard for the workflow-agent focus (parity with worker/subagent
  // above): switching the harness board to a different session/project must not leave a stale
  // workflowAgentFocusView that re-opens the old tool-stream panel when you return to this session.
  useEffect(() => {
    if (mainView !== "harness" || !workflowAgentFocusView?.threadId) return
    if (!harnessSessionThreadId || workflowAgentFocusView.threadId !== harnessSessionThreadId) {
      useAppStore.getState().closeWorkflowAgentFocusView()
    }
  }, [harnessSessionThreadId, mainView, workflowAgentFocusView?.threadId])

  useEffect(() => {
    if (mainView === "claudecode") {
      setClaudeCodeMounted(true)
    }
  }, [mainView])

  // Reset drag start on mouse up
  useEffect(() => {
    const handleMouseUp = (): void => {
      dragStartWidths.current = null
      workerSplitStartRef.current = null
    }
    document.addEventListener("mouseup", handleMouseUp)
    return () => document.removeEventListener("mouseup", handleMouseUp)
  }, [])

  useEffect(observeLastChat, [])

  useEffect(() => {
    let disposed = false
    async function init(): Promise<void> {
      try {
        await migrateDisabledSkillsFromLocalStorage()
        const [, , loadedBrowserCdpConfig] = await Promise.all([
          initializeStartupWorkspace(() => !disposed),
          loadDashboardAllowed(),
          window.api.browser.getCdpConfig().catch((error: unknown) => {
            console.error("Failed to load Browser CDP config during initialization:", error)
            return DEFAULT_BROWSER_CDP_CONFIG
          })
        ])
        if (disposed) return
        setBrowserCdpConfig(loadedBrowserCdpConfig)
        await loadGitChangeNoticeEnabled()
      } catch (error) {
        console.error("Failed to initialize:", error)
      } finally {
        if (!disposed) setIsLoading(false)
      }
    }
    init()
    return () => { disposed = true }
  }, [setBrowserCdpConfig, loadDashboardAllowed, loadGitChangeNoticeEnabled])

  useEffect(() => {
    let cancelled = false

    const checkOptimizedSkillUpdates = async (): Promise<void> => {
      try {
        const updates = await evolutionApi.listAvailableUpdates(async () =>
          cancelled ? [] : (await revalidateSkillCatalog(pluginVersion)).localSkills
        )
        if (cancelled) return

        setCloudEvolutionUpdates(updates)
        setPendingEvolution(hasUnreadCloudEvolutionUpdates(updates))

        const pendingUpdates = pendingCloudEvolutionUpdates(updates)
        if (pendingUpdates.length === 0) return

        const signature = cloudEvolutionUpdateSignature(pendingUpdates)
        if (!signature || signature === getCloudEvolutionPromptSignature()) return
        setCloudEvolutionPromptSignature(signature)

        const updateItem = pendingUpdates[0]
        const message =
          pendingUpdates.length === 1
            ? `「${updateItem.skill_name}」有云端自进化版本可用`
            : `有 ${pendingUpdates.length} 个云端自进化版本可用`
        toast.info(message, {
          duration: 8000,
          action: {
            label: "查看候选",
            onClick: () => {
              markCloudEvolutionUpdatesSeen(pendingUpdates)
              setPendingEvolution(false)
              setEvolutionTab("candidates")
              setShowCustomizeView(true, "evolution")
            }
          }
        })
      } catch (error) {
        console.warn("[SkillUpdatePrompt] failed to check optimized skill updates:", error)
      }
    }

    void checkOptimizedSkillUpdates()
    const timer = window.setInterval(() => void checkOptimizedSkillUpdates(), 30 * 60 * 1000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [
    pluginVersion,
    setCloudEvolutionUpdates,
    setEvolutionTab,
    setPendingEvolution,
    setShowCustomizeView
  ])

  // 「待审批发布」提醒：按技能归属提醒创建者，不向管理员广播与其无关的候选。
  useEffect(() => {
    let cancelled = false
    let checkInFlight = false
    const reviewAccountRevision = accountRevision

    const notificationSurfaceIsActive = (): boolean =>
      canPresentReviewCandidateNotification({
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus()
      })

    const checkPendingReviewCandidates = async (): Promise<void> => {
      // An in-renderer toast is not a delivery when the app is hidden or behind another
      // application. Defer both the request and its receipt until focus returns.
      if (!notificationSurfaceIsActive() || checkInFlight) return

      try {
        // 个人只有上传过技能才可能拥有可审批候选；无技能时直接跳过拉取。
        if (ownedSkillKeys.size === 0) return
        checkInFlight = true

        const awaiting = await evolutionApi.listCandidates("awaiting_review", 50)
        if (cancelled || useAppStore.getState().accountRevision !== reviewAccountRevision) return

        const reviewable = reviewableCandidates(awaiting, ownedSkillKeys)
        // The badge represents outstanding work, not merely a toast that has never fired.
        if (reviewable.length > 0) setPendingEvolution(true)

        // 只对「从未通知过」的新候选提醒，保证每条候选只发一次。
        const fresh = unnotifiedReviewCandidates(reviewable)
        if (fresh.length === 0) return
        // Focus may have changed while the request was in flight. Do not consume the
        // notification if the user can no longer see it.
        if (!notificationSurfaceIsActive()) return

        const first = fresh[0]
        const message =
          fresh.length === 1
            ? `「${first.skill_name}」有 Skill 优化候选待审批发布`
            : `有 ${fresh.length} 个 Skill 优化候选待审批发布`
        toast.info(message, {
          duration: 8000,
          action: {
            label: "去审批",
            onClick: () => {
              setEvolutionTab("review")
              setShowCustomizeView(true, "evolution")
            }
          }
        })
        // Record delivery only after a visible toast has actually been scheduled.
        markReviewCandidatesNotified(fresh)
      } catch (error) {
        console.warn("[SkillReviewPrompt] failed to check pending review candidates:", error)
      } finally {
        checkInFlight = false
      }
    }

    void checkPendingReviewCandidates()
    const checkWhenForeground = (): void => {
      if (notificationSurfaceIsActive()) void checkPendingReviewCandidates()
    }
    window.addEventListener("focus", checkWhenForeground)
    window.addEventListener("online", checkWhenForeground)
    document.addEventListener("visibilitychange", checkWhenForeground)
    return () => {
      cancelled = true
      window.removeEventListener("focus", checkWhenForeground)
      window.removeEventListener("online", checkWhenForeground)
      document.removeEventListener("visibilitychange", checkWhenForeground)
    }
  }, [accountRevision, ownedSkillKeys, setEvolutionTab, setPendingEvolution, setShowCustomizeView])

  // Listen for skill-evolution threshold events — set badge on Evolution tab
  useEffect(() => {
    return window.api.optimizer.onAutoTriggered(() => {
      setPendingEvolution(true)
    })
  }, [setPendingEvolution])

  // Reload thread list when main process signals a change (e.g. scheduled task created a thread).
  // Only update the list without auto-selecting (which would navigate away from customize view).
  useEffect(() => {
    return window.api.threads.onThreadsChanged(async () => {
      try {
        await useAppStore.getState().loadThreads()
      } catch (err) {
        console.error("[App] Failed to reload threads:", err)
      }
    })
  }, [])

  // Safety net: refresh thread list when the window regains focus.
  // On Windows, IPC messages sent while the window is minimized/background may be dropped.
  useEffect(() => {
    const onFocus = async (): Promise<void> => {
      try {
        await useAppStore.getState().loadThreads()
        window.api.pet.clearCompletedTasks()
      } catch {
        // ignore
      }
    }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [])

  if (isLoading) {
    return (
      <>
        <div className="flex h-screen items-center justify-center bg-background">
          <div className="text-muted-foreground">Initializing...</div>
        </div>
      </>
    )
  }

  if (!bus) {
    return (
      <>
        <div className="flex h-screen items-center justify-center bg-background">
          <div className="text-muted-foreground">
            目前仅供零售客户经营开发团队使用，暂不对外提供服务...,有任何疑问请联系 范雄
          </div>
        </div>
      </>
    )
  }

  return (
    <ThreadProvider>
      <BotConversationTransitions />
      <ThreadSearchDialog focusDesignSearch={designActive ? focusDesignSearch : undefined} activateChat={() => {
        if (restoreThreadPreview && previewFullscreen && rightPanelCollapsed) {
          closeResourcePanelOverlay("preview")
          setPreviewFullscreen(false)
        } else if (previewFullscreen || browserFullscreen) {
          setRightModule("work")
        }
        if (sideFull) setFullSideView(null)
      }} />
      {/*
        isolate：把 app 内部的 z-index 关进自己的层叠上下文。

        Radix 的 Dialog/Popover/Tooltip 都 portal 到 document.body，是 #root 的兄弟。
        而这层壳原本 position:static、z-index:auto，不构成层叠上下文，于是壳内任何
        positioned + z-index 的元素都是直接在「根层叠上下文」里和 portal 比大小——
        侧边栏的 relative z-[60]（下面 dashboard / claudecode 两处）就这样盖住了
        DialogContent 的 z-50。窗口够宽时弹窗（max-w-1080 居中）左边缘落在侧边栏
        右侧看不出来，窗口一窄就压上去了。

        isolate 之后壳内 z-index 只在壳内部比较，永远越不过 portal。全局 toaster 与
        宠物状态桥是这层壳的兄弟节点（见下方 return 末尾），不在隔离范围内。
      */}
      <div className="isolate flex flex-col h-screen overflow-hidden bg-background">
        {/* Titlebar - logo centered, right panel toggle on right */}
        <div
          className={`${renderedMainView === "bots" && !showCustomizeView ? "hidden" : "flex"} h-9 w-full shrink-0 app-drag-region items-center border-b border-border`}
        >
          {/* Left: sidebar toggle and conversation search */}
          <div
            className="flex flex-1 h-9 min-w-0 items-center"
            style={{ marginLeft: "var(--titlebar-inset-left, 0px)" }}
          >
            {renderedMainView !== "bots" && !showCustomizeView && !isAgentFocusActive && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className={`${panelToggleBaseClass} ${
                    sidebarCollapsed
                      ? "text-muted-foreground/90 hover:text-foreground hover:bg-muted/45"
                      : "text-foreground bg-muted/35 hover:bg-muted/50"
                  }`}
                  onClick={toggleSidebar}
                  title={sidebarToggleText}
                  aria-label={sidebarToggleText}
                  aria-pressed={!sidebarCollapsed}
                >
                  {sidebarCollapsed ? (
                    <PanelLeftOpen
                      size={18}
                      className="shrink-0 text-muted-foreground/75 transition-transform group-hover:scale-[1.04]"
                      strokeWidth={1.6}
                    />
                  ) : (
                    <PanelLeftClose
                      size={18}
                      className="shrink-0 text-muted-foreground/75 transition-transform group-hover:scale-[1.04]"
                      strokeWidth={1.6}
                    />
                  )}
                </button>
                {designActive ? (
                  <button
                    type="button"
                    className={`${panelToggleBaseClass} text-muted-foreground/75 hover:bg-muted/45 hover:text-foreground`}
                    onClick={focusDesignSearch}
                    title="搜索设计"
                    aria-label="搜索设计"
                  >
                    <Search size={16} strokeWidth={1.8} />
                  </button>
                ) : (
                  <ThreadSearchButton
                    className={`${panelToggleBaseClass} text-muted-foreground/75 hover:bg-muted/45 hover:text-foreground`}
                  />
                )}
              </div>
            )}

          </div>
          {/* Center: logo + title */}
          <div
            style={{
              transform: `scale(${1 / zoomLevel})`,
              transformOrigin: "center center"
            }}
            className={`flex flex-1 min-w-0 items-center justify-center gap-1.5 ${renderedMainView === "bots" ? "invisible" : ""}`}
          >
            <CmbDevClawLogo className="size-7 shrink-0 object-contain" />
            <span className="app-badge-name">
              CMBDev<span className="text-red-500">Claw</span>
            </span>
          </div>
          {/* Right: right panel toggle */}
          <div className="flex flex-1 h-full items-center justify-end pl-1 gap-1">
            {!showCustomizeView &&
              showRightPanelModuleControls &&
              !rightPanelCollapsed &&
              !isAgentFocusActive && !sideFull && (
                <>
                  <button
                    type="button"
                    className={`${panelToggleBaseClass} ${
                      rightModule === "preview" ? moduleActiveClass : moduleInactiveClass
                    }`}
                    onClick={selectPreviewModule}
                    data-turn-file-focus-fallback
                    title="文件预览"
                    aria-label="文件预览"
                    aria-pressed={rightModule === "preview"}
                  >
                    <Eye size={16} className="shrink-0" strokeWidth={1.8} />
                    <span>文件预览</span>
                  </button>
                  <button
                    type="button"
                    className={`${panelToggleBaseClass} ${
                      rightModule === "git"
                        ? moduleActiveClass
                        : hasPendingGitDiff
                          ? "text-foreground border-status-warning/40 hover:bg-muted/45"
                          : moduleInactiveClass
                    }`}
                    onClick={selectGitModule}
                    title="Git 面板"
                    aria-label="Git 面板"
                    aria-pressed={rightModule === "git"}
                  >
                    <GitBranch size={16} className="shrink-0" strokeWidth={1.8} />
                    <span>Git 面板</span>
                  </button>
                  <button
                    type="button"
                    className={`${panelToggleBaseClass} ${
                      rightModule === "browser" ? moduleActiveClass : moduleInactiveClass
                    }`}
                    onClick={selectBrowserModule}
                    title="内置浏览器"
                    aria-label="内置浏览器"
                    aria-pressed={rightModule === "browser"}
                  >
                    <Globe2 size={16} className="shrink-0" strokeWidth={1.8} />
                    <span>浏览器</span>
                  </button>
                  <button
                    type="button"
                    className={`${panelToggleBaseClass} ${
                      rightModule === "work" ? moduleActiveClass : moduleInactiveClass
                    }`}
                    onClick={selectWorkModule}
                    title="工作目录"
                    aria-label="工作目录"
                    aria-pressed={rightModule === "work"}
                  >
                    <Briefcase size={16} className="shrink-0" strokeWidth={1.8} />
                    <span>工作目录</span>
                  </button>
                </>
              )}
            {!showCustomizeView && showRightPanelModuleControls && !isAgentFocusActive && (
              <button
                type="button"
                className={`${panelToggleBaseClass} ${
                  rightPanelCollapsed
                    ? "text-muted-foreground/90 hover:text-foreground hover:bg-muted/45"
                    : "text-foreground bg-muted/35 hover:bg-muted/50"
                }`}
                onClick={() => {
                  if (sideFull) setFullSideView(null)
                  toggleRightPanel()
                }}
                title={rightPanelToggleText}
                aria-label={rightPanelToggleText}
                aria-pressed={!rightPanelCollapsed}
                data-turn-file-focus-fallback={rightPanelCollapsed ? "" : undefined}
              >
                {rightPanelCollapsed ? (
                  <PanelRightOpen
                    size={18}
                    className="shrink-0 text-muted-foreground/75 transition-transform group-hover:scale-[1.04]"
                    strokeWidth={1.6}
                  />
                ) : (
                  <PanelRightClose
                    size={18}
                    className="shrink-0 text-muted-foreground/75 transition-transform group-hover:scale-[1.04]"
                    strokeWidth={1.6}
                  />
                )}
              </button>
            )}
          </div>
        </div>

        {/*
          Main content below titlebar. The lightweight sidebar remains above the
          transition shield so rapid A -> B -> C navigation can supersede stale
          hydration; stale center/right controls cannot mutate the previous task.
        */}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <div
            ref={draftPanelThreadId ? rightPanelSplitRef : undefined}
            className={`relative flex min-h-0 flex-1 overflow-hidden${showCustomizeView ? " opacity-0 pointer-events-none" : ""}`}
            inert={showCustomizeView ? true : undefined}
            aria-hidden={showCustomizeView || undefined}
            data-workspace-surface
            aria-busy={renderRoutePending}
            onKeyDownCapture={(event) => {
              if (!renderRoutePending) return
              const target = event.target
              if (target instanceof Element && target.closest("[data-app-route-control]")) return
              event.preventDefault()
              event.stopPropagation()
            }}
          >
            {renderedMainView !== "claudecode" &&
            renderedMainView !== "dashboard" &&
            renderedMainView !== "harness" &&
            renderedMainView !== "design" &&
            renderedMainView !== "product" ? (
              <div
                ref={rightPanelSplitRef}
                className="relative flex flex-1 overflow-hidden bg-grid-subtle"
              >
                {/* Left Sidebar */}
                {renderedMainView !== "bots" && !sidebarCollapsed && !isAgentFocusActive && (
                  <AnimatedThreadSidebar
                    hidden={browserFullscreen}
                    sidebarMode="chat"
                    activeChatSidebar={renderedMainView === "thread" && !showCustomizeView}
                    width={leftWidth}
                    onResize={handleLeftResize}
                  />
                )}

                {renderedMainView === "bots" ? (
                  <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loader2 className="size-5 animate-spin" /></div>}><BotsHubView onReturnToHarness={openHarnessBoardEntry}
                    onOpenWorkbench={() => useAppStore.getState().setMainView("thread")} /></Suspense>
                ) : renderedMainView === "kanban" ? (
                  <main className="relative flex flex-1 flex-col min-w-0 overflow-hidden">
                    <Suspense
                      fallback={
                        <div className="flex flex-1 items-center justify-center">
                          <Loader2 className="size-6 animate-spin text-muted-foreground" />
                        </div>
                      }
                    >
                      <KanbanView />
                    </Suspense>
                  </main>
                ) : renderedMainView === "scheduled" ||
                  renderedMainView === "market" ? (
                  <main className="relative flex flex-1 min-w-0 overflow-hidden bg-background">
                    <Suspense
                      fallback={
                        <div className="flex flex-1 items-center justify-center">
                          <Loader2 className="size-6 animate-spin text-muted-foreground" />
                        </div>
                      }
                    >
                      {renderedMainView === "scheduled" ? (
                        <ScheduledPanel />
                      ) : (
                        <MarketPanel key={accountRevision} />
                      )}
                    </Suspense>
                  </main>
                ) : (
                  <div data-thread-conversation-columns data-side-full={sideFull || undefined}>
                    {/* Keep the conversation mounted when an agent tools pane opens or closes. */}
                    {(isAgentFocusActive || !previewFullscreen) && (
                      <main
                        ref={isAgentFocusActive ? workerSplitRef : rightPanelMainRef}
                        data-workflow-inspector-split={isWorkflowAgentFocusActive || undefined}
                        className={isAgentFocusActive
                          ? "relative flex flex-1 min-w-0 overflow-hidden bg-grid-subtle"
                          : fullscreenMainClassName}
                        style={isAgentFocusActive ? undefined
                          : sideFull && !mainTabVisible ? { display: "none" } : fullscreenMainStyle}
                      >
                        <section
                          data-thread-conversation-content={isAgentFocusActive ? "split" : "single"}
                          style={isAgentFocusActive ? splitConversationStyle : undefined}
                        >
                          {renderedThreadId ? (
                            <TabbedPanel threadId={renderedThreadId} showTabBar={false} floatingChat
                              deferWorkflowCardReads={!listenForRenderedThreadPreview || (!isAgentFocusActive && sideFull && !mainTabVisible)} />
                          ) : (
                            <div className="flex flex-1 items-center justify-center text-muted-foreground">
                              选择或创建一个任务开始
                            </div>
                          )}
                        </section>
                        {isAgentFocusActive && (
                          <>
                            <WorkerSplitHandle onDrag={handleWorkerSplitResize} />
                            <section className="flex min-w-0 flex-1 flex-col overflow-hidden" style={{ flex: workflowBrowserFlex }}>
                              {isWorkflowAgentFocusActive ? (
                                <WorkflowAgentStreamPanel />
                              ) : isWorkerFocusActive ? (
                                <WorkerStreamPanel />
                              ) : (
                                <SubagentStreamPanel />
                              )}
                            </section>
                          </>
                        )}
                      </main>
                    )}

                    {renderedMainView === "thread" && !rightPanelCollapsed && !isAgentFocusActive && (
                      <>
                        {showRightResizeHandle && !sideFull && (
                          <ResizeHandle
                            onDragStart={handleRightResizeStart}
                            onDrag={handleRightResize}
                            onDragEnd={handleRightResizeEnd}
                          />
                        )}
                        {/* Right Panel - floating style */}
                        <div
                          ref={sideFull ? undefined : rightPanelContainerRef}
                          style={sidePanelStyle}
                          data-side-chat-panel={sideChatSplit ? "" : undefined}
                          className={`${fullscreenRightPanelClassName} ${showBtw ? "border-l border-border" : ""} ${sideFull ? (mainTabVisible ? "order-first h-9" : "min-h-0 flex-1") : ""}`}
                        >
                          {/* Keep the main thread's file tracking and work-panel state alive during side chat. */}
                          <RightPanel
                            threadId={renderedThreadId}
                            moduleMode={panelModule}
                            showDocument={documentOpen && documentInPanel}
                            restoreThreadPreview={restoreThreadPreview}
                            listenForResourcePreview={listenForRenderedThreadPreview}
                            onRequestPreviewMode={requestThreadPreviewModule}
                            onRequestWorkMode={selectWorkModule}
                            onPreviewFullscreenChange={setPreviewFullscreen}
                            onBrowserFullscreenChange={setBrowserFullscreen}
                          />
                          {showBtw && renderedThreadId && (
                            <BtwPane
                              key={renderedThreadId}
                              parentId={renderedThreadId}
                              full={sideFull}
                              restoreThreadPreview={restoreThreadPreview}
                              mainTabVisible={mainTabVisible}
                              showMainTab={showMain => setFullSideView({ parentId: renderedThreadId, showMain })}
                              toggleFull={() => setFullSideView(sideFull ? null : { parentId: renderedThreadId, showMain: false })}
                            />
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : null}

            {renderedMainView === "product" && <>
              <section ref={draftPanelThreadId ? rightPanelMainRef : undefined}
                className="relative flex min-w-0 flex-1 overflow-hidden"
                style={draftPanelVisible ? (previewFullscreen ? { display: "none" } : fullscreenMainStyle) : undefined}>
                <ProductModeView sidebarWidth={leftWidth} sidebarCollapsed={sidebarCollapsed}
                  onSidebarResize={handleLeftResize} onDraftThreadChange={setProductDraftThreadId} />
              </section>
              {draftPanelThreadId && <>
                {draftPanelVisible && showRightResizeHandle && <ResizeHandle onDragStart={handleRightResizeStart}
                  onDrag={handleRightResize} onDragEnd={handleRightResizeEnd} />}
                <div ref={rightPanelContainerRef} style={fullscreenRightPanelStyle}
                  className={draftPanelVisible ? fullscreenRightPanelClassName : "hidden"}>
                  <RightPanel threadId={draftPanelThreadId} moduleMode={panelModule} hideTabs
                    listenForResourcePreview={listenForDraftPreview}
                    observeCompletedResources={false}
                    onRequestPreviewMode={selectPreviewModule} onRequestWorkMode={closeDraftPanel}
                    onClosePanel={closeDraftPanel} onPreviewFullscreenChange={setPreviewFullscreen}
                    onBrowserFullscreenChange={setBrowserFullscreen} />
                </div>
              </>}
            </>}

            {renderedMainView === "design" && <DesignModeEntryView sidebarWidth={leftWidth} sidebarCollapsed={sidebarCollapsed} onSidebarResize={handleLeftResize} onSidebarWidthChange={handleLeftWidthChange} />}

            {/* Dashboard 面板 */}
            {renderedMainView === "dashboard" && dashboardAllowed === true && (
              <div className="relative flex flex-1 overflow-hidden bg-grid-subtle">
                {!sidebarCollapsed && (
                  <>
                    <div
                      data-app-route-control
                      style={{ width: leftWidth }}
                      className="relative z-[60] shrink-0"
                    >
                      <ThreadSidebar sidebarMode="chat" />
                    </div>
                    <ResizeHandle onDrag={handleLeftResize} />
                  </>
                )}
                <main className="relative flex flex-1 flex-col min-w-0 overflow-hidden">
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center">
                        <Loader2 className="size-6 animate-spin text-muted-foreground" />
                      </div>
                    }
                  >
                    {dashboardAllowed === true && <DashboardView key={accountRevision} />}
                  </Suspense>
                </main>
              </div>
            )}

            {/* Harness Board 面板 */}
            {renderedMainView === "harness" && (
              <div
                ref={isHarnessAgentFocusActive ? workerSplitRef : rightPanelSplitRef}
                data-workflow-inspector-split={isHarnessWorkflowAgentFocusActive || undefined}
                className="relative flex flex-1 overflow-hidden bg-grid-subtle"
              >
                {!sidebarCollapsed && !isHarnessAgentFocusActive && (
                  <AnimatedThreadSidebar
                    hidden={browserFullscreen}
                    sidebarMode="project"
                    width={leftWidth}
                    onResize={handleLeftResize}
                  />
                )}
                <main
                  ref={isHarnessAgentFocusActive ? undefined : rightPanelMainRef}
                  key="harness-main"
                  style={
                    isHarnessAgentFocusActive
                      ? splitConversationStyle
                      : fullscreenMainStyle
                  }
                  className={
                    previewFullscreen &&
                    renderedHarnessSessionThreadId &&
                    !rightPanelCollapsed &&
                    !isHarnessAgentFocusActive
                      ? "hidden"
                      : isHarnessAgentFocusActive
                        ? "relative flex min-w-0 flex-col overflow-hidden"
                        : fullscreenMainClassName
                  }
                >
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center">
                        <Loader2 className="size-6 animate-spin text-muted-foreground" />
                      </div>
                    }
                  >
                    <HarnessBoardView
                      onActiveSessionThreadChange={handleHarnessActiveSessionThreadChange}
                      initialBoardEntry={harnessBoardEntry}
                      onBoardEntryHandled={clearHarnessBoardEntry}
                      onOpenBoardWork={openHarnessBoardWork}
                    />
                    <PageEntryGuide
                      active={!showCustomizeView}
                      guideId="project-mode-getting-started"
                      revision={1}
                      maxShowCount={3}
                      title="项目模式使用引导"
                      imageSrc={projectModeGuideImage}
                      imageAlt="项目模式操作引导：配置发布单元与仓库、创建特性时选择发布单元、配置会话工作区"
                    />
                  </Suspense>
                </main>
                {isHarnessAgentFocusActive && (
                  <>
                    <WorkerSplitHandle onDrag={handleWorkerSplitResize} />
                    <section className="flex min-w-0 flex-1 flex-col overflow-hidden" style={{ flex: workflowBrowserFlex }}>
                      {isHarnessWorkflowAgentFocusActive ? (
                        <WorkflowAgentStreamPanel />
                      ) : isHarnessWorkerFocusActive ? (
                        <WorkerStreamPanel />
                      ) : (
                        <SubagentStreamPanel />
                      )}
                    </section>
                  </>
                )}
                {renderedHarnessSessionThreadId &&
                  !rightPanelCollapsed &&
                  !isHarnessAgentFocusActive && (
                    <>
                      {showRightResizeHandle && (
                        <ResizeHandle
                          onDragStart={handleRightResizeStart}
                          onDrag={handleRightResize}
                          onDragEnd={handleRightResizeEnd}
                        />
                      )}
                      <div
                        ref={rightPanelContainerRef}
                        style={fullscreenRightPanelStyle}
                        className={fullscreenRightPanelClassName}
                      >
                        <RightPanel
                          threadId={renderedHarnessSessionThreadId}
                          compactSessionDiff={restoreThreadPreview}
                          moduleMode={panelModule}
                          showDocument={documentOpen && documentInPanel}
                          showSystemConstraints={renderedMainView === "harness"}
                          onRequestPreviewMode={selectPreviewModule}
                          onRequestWorkMode={selectWorkModule}
                          onPreviewFullscreenChange={setPreviewFullscreen}
                          onBrowserFullscreenChange={setBrowserFullscreen}
                        />
                      </div>
                    </>
                  )}
              </div>
            )}

            {/* Claude Code 面板：首次进入时再加载代码；之后保持挂载，切换视图时仅隐藏。 */}
            {(claudeCodeMounted || renderedMainView === "claudecode") && (
              <div
                className={
                  renderedMainView === "claudecode"
                    ? "relative flex flex-1 overflow-hidden bg-grid-subtle"
                    : "hidden"
                }
              >
                {/* claudecode 模式下也显示侧边栏 */}
                {renderedMainView === "claudecode" && !sidebarCollapsed && (
                  <>
                    <div
                      data-app-route-control
                      style={{ width: leftWidth }}
                      className="relative z-[60] shrink-0"
                    >
                      <ThreadSidebar sidebarMode="chat" />
                    </div>
                    <ResizeHandle onDrag={handleLeftResize} />
                  </>
                )}
                <main className="relative flex flex-1 flex-col min-w-0 overflow-hidden">
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center">
                        <Loader2 className="size-6 animate-spin text-muted-foreground" />
                      </div>
                    }
                  >
                    <ClaudeCodePanel
                      visible={!showCustomizeView && renderedMainView === "claudecode"}
                    />
                  </Suspense>
                </main>
              </div>
            )}
            {documentOpen && !documentInPanel && (
              <OverlayDrawer open title="文件预览" onClose={closeDocumentPanel} nonModal
                dockedSidebarWidth={renderedMainView === "thread" ||
                  (renderedMainView === "harness" && !isHarnessAgentFocusActive && !browserFullscreen)
                  ? threadSidebarWidth : 0}>
                <DocumentPreviewSlot />
              </OverlayDrawer>
            )}
            {renderRoutePending && (
              <div
                className="pointer-events-auto absolute inset-0 z-50 flex items-center justify-center bg-background/20 backdrop-blur-[1px]"
                role="status"
                aria-live="polite"
              >
                <div className="flex items-center gap-2 rounded-md border border-border/70 bg-background/90 px-3 py-2 text-xs text-muted-foreground shadow-sm">
                  <Loader2 className="size-3.5 animate-spin" />
                  正在切换任务…
                </div>
              </div>
            )}
            {renderedMainView !== "bots" && (
              <ResourcePanelOverlay
                isAgentFocusActive={isAgentFocusActive}
                sidebarWidth={threadSidebarWidth}
                previewFullscreen={previewFullscreen}
                onPreviewFullscreenChange={setPreviewFullscreen}
                restoreThreadPreview={restoreThreadPreview}
                renderedMainView={renderedMainView}
                renderedPanelThreadId={renderedRightPanelThreadId}
                draftPanelThreadId={draftPanelThreadId}
                btwTabsVisible={showBtwTabs}
                btwPaneVisible={showBtwTabs && !mainTabVisible}
                sideChatSplit={sideChatSplit}
                onStandardBrowserCloseRequest={closeStandardBrowser}
              />
            )}
          </div>
          {showCustomizeView && (
            <SettingsOverlay onClose={() => setShowCustomizeView(false)}>
              <Suspense
                fallback={
                  <div className="flex flex-1 items-center justify-center">
                    <Loader2 className="size-6 animate-spin text-muted-foreground" />
                  </div>
                }
              >
                <CustomizeView />
              </Suspense>
            </SettingsOverlay>
          )}
        </div>
      </div>
      <PetStateBridge />
      <ProjectAgentWorkspaceHost
        accountRevision={accountRevision}
        enabled={dashboardAllowed === true}
      />
      <ZhaohuGroupDialogHost />
      <AttachmentConfirmationDialog />
      <Toaster position="top-center" richColors duration={2200} theme={toastTheme} />
    </ThreadProvider>
  )
}

export default App
