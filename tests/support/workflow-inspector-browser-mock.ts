import {
  BROWSER_SESSION_ID,
  type BrowserAttachOptions,
  type BrowserDownloadRecord,
  type BrowserPanelCloseRequest,
  type BrowserPanelRequest,
  type BrowserState,
  type BrowserViewportUpdate
} from "../../src/shared/browser-types"

export function createWorkflowInspectorBrowserMock() {
  const stateListeners = new Set<(state: BrowserState) => void>()
  const requests = new Set<(request: BrowserPanelRequest) => void>()
  const closeRequests = new Set<(request?: BrowserPanelCloseRequest) => void>()
  const navigations: string[] = []
  const attachedViewports: string[] = []
  let viewportOwner: string | undefined
  let attachedWorkspace: string | null | undefined
  let detachCount = 0
  let state: BrowserState = {
    sessionId: BROWSER_SESSION_ID,
    url: "",
    title: "",
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    visible: false,
    created: false,
    consoleEntries: []
  }

  const stateSnapshot = (patch: Partial<BrowserState>) => {
    state = { ...state, ...patch }
    return state
  }
  const noSubscription = () => () => undefined

  return {
    api: {
      attach: async ({ viewportId, workspacePath }: BrowserAttachOptions) => {
        viewportOwner = viewportId
        attachedWorkspace = workspacePath
        if (viewportId) attachedViewports.push(viewportId)
        return stateSnapshot({ created: true })
      },
      detach: async () => {
        detachCount++
        return stateSnapshot({ created: false, url: "", visible: false })
      },
      navigate: async (url: string) => {
        navigations.push(url)
        const next = stateSnapshot({ url, created: true })
        stateListeners.forEach((listener) => listener(next))
        return next
      },
      setBounds: async (_: unknown, visible: boolean) => stateSnapshot({ visible }),
      setViewport: async ({ viewportId, visible }: BrowserViewportUpdate) =>
        viewportId === viewportOwner ? stateSnapshot({ visible }) : state,
      onState: (listener: (state: BrowserState) => void) => {
        stateListeners.add(listener)
        return () => stateListeners.delete(listener)
      },
      onPanelRequest: (listener: (request: BrowserPanelRequest) => void) => {
        requests.add(listener)
        return () => requests.delete(listener)
      },
      onPanelCloseRequest: (listener: (request?: BrowserPanelCloseRequest) => void) => {
        closeRequests.add(listener)
        return () => closeRequests.delete(listener)
      },
      disposeAllForRendererUnload: () => undefined,
      getCdpConfig: async () => ({ enabled: false, profileImportEnabled: false }),
      getScriptExecutionState: async () => ({ status: "idle" }),
      getScriptRecording: async () => ({ source: "script", status: "idle", actions: [], script: "" }),
      onScriptExecutionState: noSubscription,
      onScriptRecordingState: noSubscription,
      onDownloadsChanged: noSubscription,
      getDownloads: async () => ({ records: [] as BrowserDownloadRecord[], hasUnreadCompleted: false }),
      getDownloadDirectory: async () => "/Downloads",
      restoreDownloads: async (downloads: unknown) => downloads,
      markDownloadsRead: async () => ({ records: [] as BrowserDownloadRecord[], hasUnreadCompleted: false }),
      isProfileImportRuntimeEnabled: async () => false
    },
    requestPanel: (request: BrowserPanelRequest) => requests.forEach((listener) => listener(request)),
    requestClose: (threadId?: string) =>
      closeRequests.forEach((listener) => listener(threadId ? { threadId } : undefined)),
    diagnostics: () => ({ visible: state.visible, navigations, attachedViewports, attachedWorkspace, detachCount })
  }
}
