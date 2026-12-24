import { disableWorkbenchCdp } from "../browser/cdp/browser-cdp"
import { listenWorkbenchBrowser } from "../browser/cdp/workbench-server"
import { app, type BrowserWindow, type IpcMain } from "electron"
import {
  BROWSER_SESSION_ID,
  BROWSER_SCRIPT_EXECUTION_STATE_CHANNEL,
  BROWSER_SCRIPT_RECORDING_STATE_CHANNEL,
  BUILTIN_BROWSER_LOG_PREFIX,
  type BrowserAttachOptions,
  type BrowserBounds,
  type BrowserCdpConfig,
  type BrowserDownloadsChangedPayload,
  type BrowserNavigateOptions,
  type BrowserRecordingDraftUpdateInput,
  type BrowserRecordingEnvironment,
  type BrowserRecordingSession,
  type BrowserScriptExecutionInput,
  type BrowserScriptLibraryDeleteInput,
  type BrowserScriptLibraryListOptions,
  type BrowserScriptLibraryReadInput,
  type BrowserScriptLibrarySaveInput,
  type BrowserScriptLibraryUpdateInput,
  type BrowserViewportUpdate,
  type ScriptRecordingStartOptions
} from "../../shared/browser-types"
import {
  autoRegisterPlaywrightMcpConnector,
  syncPlaywrightMcpConnectorForBrowserCdpConfig
} from "../browser/cdp/browser-playwright-mcp-connector"
import { BrowserService } from "../browser/core/browser-service"
import { setGlobalBrowserService } from "../browser/core/browser-service-registry"
import { releaseGlobalBrowserMcpSession } from "../mcp/capability-service"
import { registerBrowserProfileImportHandlers } from "./browser-profile-import"
import {
  cancelRecordingScriptExecutionInBuiltinBrowser,
  executeRecordingScriptInBuiltinBrowser,
  getBrowserScriptExecutionState,
  isBrowserScriptExecutionCancelledError,
  onBrowserScriptExecutionStateChange
} from "../browser/record/common/browser-script-execution-service"
import { disposeSharedBrowserScriptExecutionConnection } from "../browser/record/common/browser-connection-service"
import {
  deleteBrowserScriptLibraryEntry,
  listBrowserScriptLibraryEntries,
  readBrowserScriptLibraryScript,
  saveBrowserScriptLibraryEntry,
  updateBrowserScriptLibraryEntry
} from "../browser/record/common/browser-script-library-service"
import {
  getScriptRecording,
  onScriptRecordingChange,
  pauseScriptRecording,
  resumeScriptRecording,
  startScriptRecording,
  startUpstreamScriptRecording,
  stopScriptRecording,
  updateScriptRecordingDraft
} from "../browser/record/script-record/script-recording-service"
import { invalidateGlobalMcpCapabilityService } from "../mcp/capability-service"
import { getBrowserCdpConfigAsync, saveBrowserCdpConfigAsync } from "../storage"

const BROWSER_SERVICE_LOG_PREFIX = `${BUILTIN_BROWSER_LOG_PREFIX}[BrowserService]`
let rendererUnloadCleanup: Promise<void> = Promise.resolve()

async function stopBrowserAutomation(): Promise<void> {
  await cancelRecordingScriptExecutionInBuiltinBrowser()
  try {
    await stopScriptRecording()
  } finally {
    await disposeSharedBrowserScriptExecutionConnection()
  }
}

async function stopBrowserAutomationForSession(sessionId: string): Promise<void> {
  await cancelRecordingScriptExecutionInBuiltinBrowser(sessionId)
  const recording = getScriptRecording()
  if (
    (recording.status === "recording" || recording.status === "paused") &&
    (recording.sessionId ?? BROWSER_SESSION_ID) === sessionId
  )
    await stopScriptRecording()
}

export type GetMainWindow = () => BrowserWindow | null

export interface BrowserIpcContext {
  browserService: BrowserService
  getMainWindow: GetMainWindow
  ipcMain: IpcMain
  disableAutomation?: () => void
}

function registerBrowserStateForwarding(getMainWindow: GetMainWindow): void {
  void onBrowserScriptExecutionStateChange((state) => {
    const window = getMainWindow()
    if (!window || window.isDestroyed()) return
    window.webContents.send(BROWSER_SCRIPT_EXECUTION_STATE_CHANNEL, state)
  })
  onScriptRecordingChange((state) => {
    const window = getMainWindow()
    if (!window || window.isDestroyed()) return
    window.webContents.send(BROWSER_SCRIPT_RECORDING_STATE_CHANNEL, state)
  })
}

function registerBrowserRendererLifecycleIpc({
  browserService,
  getMainWindow,
  ipcMain
}: BrowserIpcContext): void {
  ipcMain.on("browser:disposeAllForRendererUnload", (event) => {
    const window = getMainWindow()
    if (!window || window.isDestroyed() || event.sender.id !== window.webContents.id) {
      console.warn(
        `${BROWSER_SERVICE_LOG_PREFIX} Ignored renderer-unload cleanup from unknown sender ${event.sender.id}.`
      )
      return
    }

    rendererUnloadCleanup = stopBrowserAutomation()
      .catch((error) => console.warn(`${BROWSER_SERVICE_LOG_PREFIX} Renderer unload cleanup failed`, error))
      .then(() => { browserService.disposeAll() })
      .catch((error) => console.warn(`${BROWSER_SERVICE_LOG_PREFIX} Browser view disposal failed`, error))
  })
}

function registerBrowserControlIpc({ browserService, ipcMain }: BrowserIpcContext): void {
  ipcMain.handle("browser:attach", async (_event, options?: BrowserAttachOptions) => {
    await rendererUnloadCleanup
    const sessionId = options?.sessionId ?? BROWSER_SESSION_ID
    return browserService.withSessionOperation(sessionId, async () =>
      browserService.forSession(sessionId).attach(options)
    )
  })

  ipcMain.handle("browser:detach", async (_event, sessionId?: string) => {
    await rendererUnloadCleanup
    const id = sessionId ?? BROWSER_SESSION_ID
    return browserService.withSessionOperation(id, async () => {
      await stopBrowserAutomationForSession(id)
      const state = browserService.forSession(id).detach()
      if (browserService.getSessionList().length === 0)
        await disposeSharedBrowserScriptExecutionConnection()
      return state
    })
  })

  ipcMain.handle("browser:setBounds", (_event, bounds: BrowserBounds, visible?: boolean, sessionId?: string) => {
    return browserService.forSession(sessionId).setBounds(bounds, visible)
  })

  ipcMain.handle("browser:setViewport", (_event, update: BrowserViewportUpdate) => {
    return browserService.forSession(update.sessionId).setViewport(update)
  })

  ipcMain.handle("browser:setZoomFactor", (_event, zoomFactor: number, sessionId?: string) => {
    return browserService.forSession(sessionId).setZoomFactor(zoomFactor)
  })

  ipcMain.handle(
    "browser:navigate",
    async (_event, url: string, options?: BrowserNavigateOptions) => {
      const sessionId = options?.sessionId ?? BROWSER_SESSION_ID
      return browserService.withSessionOperation(sessionId, () =>
        browserService.forSession(sessionId).navigate(url, options)
      )
    }
  )

  ipcMain.handle("browser:goBack", (_event, sessionId?: string) => browserService.forSession(sessionId).goBack())
  ipcMain.handle("browser:goForward", (_event, sessionId?: string) => browserService.forSession(sessionId).goForward())
  ipcMain.handle("browser:reload", (_event, sessionId?: string) => browserService.forSession(sessionId).reload())
  ipcMain.handle("browser:stop", (_event, sessionId?: string) => browserService.forSession(sessionId).stop())
  ipcMain.handle("browser:consoleExpanded", (_event, viewportId, expanded, sessionId?: string) =>
    browserService.forSession(sessionId).setConsoleExpanded(viewportId, expanded === true)
  )
  ipcMain.handle("browser:clearConsole", (_event, sessionId?: string) => browserService.forSession(sessionId).clearConsole())
  ipcMain.handle("browser:getState", (_event, sessionId?: string) => browserService.forSession(sessionId).getState())
  ipcMain.handle("browser:listSessions", () => browserService.getSessionList())
  ipcMain.handle("browser:closeSession", async (_event, sessionId: string) => {
    await browserService.withSessionOperation(sessionId, async () => {
      await stopBrowserAutomationForSession(sessionId)
      browserService.closeSession(sessionId)
      await releaseGlobalBrowserMcpSession(sessionId)
      if (browserService.getSessionList().length === 0)
        await disposeSharedBrowserScriptExecutionConnection()
    })
  })
  ipcMain.handle("browser:getDownloads", () => browserService.getDownloads())
  ipcMain.handle("browser:markDownloadsRead", () => browserService.markDownloadsRead())
  ipcMain.handle("browser:restoreDownloads", (_event, snapshot: BrowserDownloadsChangedPayload) =>
    browserService.restoreDownloads(snapshot)
  )
  ipcMain.handle("browser:getDownloadDirectory", () => browserService.getDownloadDirectory())
  ipcMain.handle("browser:openDownloadDirectory", () => browserService.openDownloadDirectory())
  ipcMain.handle("browser:showDownloadInFolder", (_event, downloadId: string) =>
    browserService.showDownloadInFolder(downloadId)
  )
}

function registerBrowserScriptRecordingIpc({ ipcMain }: BrowserIpcContext): void {
  ipcMain.handle(
    "browser:startScriptRecording",
    async (_event, options?: ScriptRecordingStartOptions): Promise<BrowserRecordingSession> => {
      const session = startScriptRecording(options)
      try {
        await startUpstreamScriptRecording()
      } catch (error) {
        await stopScriptRecording()
        throw error
      }
      return session
    }
  )

  ipcMain.handle(
    "browser:pauseScriptRecording",
    (): BrowserRecordingSession => pauseScriptRecording()
  )

  ipcMain.handle(
    "browser:updateScriptRecordingDraft",
    (_event, input: BrowserRecordingDraftUpdateInput): BrowserRecordingSession =>
      updateScriptRecordingDraft(input)
  )

  ipcMain.handle("browser:resumeScriptRecording", async (): Promise<BrowserRecordingSession> => {
    const session = resumeScriptRecording()
    return session
  })

  ipcMain.handle(
    "browser:stopScriptRecording",
    (_event, environment?: BrowserRecordingEnvironment): Promise<BrowserRecordingSession> =>
      stopScriptRecording(environment)
  )

  ipcMain.handle("browser:getScriptRecording", (): BrowserRecordingSession => getScriptRecording())
}

function registerBrowserScriptLibraryIpc({ ipcMain }: Pick<BrowserIpcContext, "ipcMain">): void {
  ipcMain.handle(
    "browser:saveScriptLibraryEntry",
    async (_event, input: BrowserScriptLibrarySaveInput) => {
      return saveBrowserScriptLibraryEntry(input)
    }
  )

  ipcMain.handle(
    "browser:listScriptLibraryEntries",
    async (_event, options?: BrowserScriptLibraryListOptions) => {
      return listBrowserScriptLibraryEntries(options)
    }
  )

  ipcMain.handle(
    "browser:readScriptLibraryScript",
    async (_event, input: BrowserScriptLibraryReadInput) => {
      return readBrowserScriptLibraryScript(input)
    }
  )

  ipcMain.handle(
    "browser:updateScriptLibraryEntry",
    async (_event, input: BrowserScriptLibraryUpdateInput) => {
      return updateBrowserScriptLibraryEntry(input)
    }
  )

  ipcMain.handle(
    "browser:deleteScriptLibraryEntry",
    async (_event, input: BrowserScriptLibraryDeleteInput) => {
      return deleteBrowserScriptLibraryEntry(input)
    }
  )
}

function registerBrowserScriptExecutionIpc({ ipcMain }: Pick<BrowserIpcContext, "ipcMain">): void {
  ipcMain.handle(
    "browser:executeRecordingScript",
    async (_event, input: BrowserScriptExecutionInput): Promise<void> => {
      try {
        await executeRecordingScriptInBuiltinBrowser(input)
      } catch (error) {
        if (isBrowserScriptExecutionCancelledError(error)) return
        throw error
      }
    }
  )

  ipcMain.handle("browser:getScriptExecutionState", () => getBrowserScriptExecutionState())

  ipcMain.handle("browser:cancelRecordingScriptExecution", async () => {
    return cancelRecordingScriptExecutionInBuiltinBrowser()
  })
}

function sanitizeBrowserCdpConfigUpdates(
  updates?: Partial<BrowserCdpConfig>
): Partial<BrowserCdpConfig> {
  const sanitized: Partial<BrowserCdpConfig> = {}
  if (updates && typeof updates.enabled === "boolean") {
    sanitized.enabled = updates.enabled
  }
  if (updates && typeof updates.profileImportEnabled === "boolean") {
    sanitized.profileImportEnabled = updates.profileImportEnabled
  }
  return sanitized
}

function registerBrowserCdpIpc({ ipcMain, disableAutomation }: BrowserIpcContext): void {
  ipcMain.handle(
    "browser:getCdpConfig",
    (): Promise<BrowserCdpConfig> => getBrowserCdpConfigAsync()
  )

  ipcMain.handle(
    "browser:saveCdpConfig",
    async (_event, updates?: Partial<BrowserCdpConfig>): Promise<BrowserCdpConfig> => {
      const saved = await saveBrowserCdpConfigAsync(sanitizeBrowserCdpConfigUpdates(updates))
      if (!saved.enabled) disableAutomation?.()
      const { invalidateCapabilities } = await syncPlaywrightMcpConnectorForBrowserCdpConfig(saved)
      if (invalidateCapabilities) {
        await invalidateGlobalMcpCapabilityService("browser:saveCdpConfig")
      }
      return saved
    }
  )
}

function registerBrowserCaptureIpc({ browserService, ipcMain }: BrowserIpcContext): void {
  ipcMain.handle("browser:captureScreenshot", (_event, options) =>
    browserService.forSession(options?.sessionId)
      .captureScreenshot({ fullPage: options?.fullPage === true, saveToDownloads: true })
  )
}

export function registerBrowserIpcHandlers(context: BrowserIpcContext): void {
  registerBrowserStateForwarding(context.getMainWindow)
  registerBrowserRendererLifecycleIpc(context)
  registerBrowserControlIpc(context)
  registerBrowserScriptRecordingIpc(context)
  registerBrowserScriptLibraryIpc(context)
  registerBrowserScriptExecutionIpc(context)
  registerBrowserCdpIpc(context)
  registerBrowserCaptureIpc(context)
}

export function registerBrowserHandlers(
  ipcMain: IpcMain,
  getMainWindow: GetMainWindow,
  disableAutomation?: () => void
): BrowserService {
  const browserService = new BrowserService(getMainWindow, () => getBrowserScriptExecutionState().status === "running")
  setGlobalBrowserService(browserService)
  registerBrowserIpcHandlers({ browserService, getMainWindow, ipcMain, disableAutomation })
  return browserService
}

export function registerBuiltinBrowserIpc(
  ipcMain: IpcMain,
  getMainWindow: GetMainWindow,
  browserCdpPort: number | null
): BrowserService {
  let enabled = browserCdpPort !== null
  let stop: (() => void) | undefined
  const disable = () => {
    enabled = false
    disableWorkbenchCdp()
    stop?.()
    stop = undefined
  }
  const browserService = registerBrowserHandlers(ipcMain, getMainWindow, disable)
  registerBrowserProfileImportHandlers(ipcMain, getMainWindow, browserService)
  void (async () => {
    if (browserCdpPort !== null) {
      try {
        stop = await listenWorkbenchBrowser(browserCdpPort, browserService)
        if (enabled) app.once("will-quit", disable)
        else disable()
      } catch (error) {
        disable()
        console.error(`${BUILTIN_BROWSER_LOG_PREFIX}[Main] Workbench automation unavailable`, error)
      }
    }
    await autoRegisterPlaywrightMcpConnector(enabled ? browserCdpPort : null)
  })().catch((error) =>
    console.error(`${BUILTIN_BROWSER_LOG_PREFIX}[Main] Failed to register Playwright MCP`, error)
  )
  return browserService
}
