import type { BrowserWindow, IpcMain } from "electron"
import {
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

export type GetMainWindow = () => BrowserWindow | null

export interface BrowserIpcContext {
  browserService: BrowserService
  getMainWindow: GetMainWindow
  ipcMain: IpcMain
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
    return browserService.attach(options)
  })

  ipcMain.handle("browser:detach", async () => {
    await rendererUnloadCleanup
    await stopBrowserAutomation()
    return browserService.detach()
  })

  ipcMain.handle("browser:setBounds", (_event, bounds: BrowserBounds, visible?: boolean) => {
    return browserService.setBounds(bounds, visible)
  })

  ipcMain.handle("browser:setViewport", (_event, update: BrowserViewportUpdate) => {
    return browserService.setViewport(update)
  })

  ipcMain.handle("browser:setZoomFactor", (_event, zoomFactor: number) => {
    return browserService.setZoomFactor(zoomFactor)
  })

  ipcMain.handle(
    "browser:navigate",
    async (_event, url: string, options?: BrowserNavigateOptions) => {
      return browserService.navigate(url, options)
    }
  )

  ipcMain.handle("browser:goBack", () => browserService.goBack())
  ipcMain.handle("browser:goForward", () => browserService.goForward())
  ipcMain.handle("browser:reload", () => browserService.reload())
  ipcMain.handle("browser:stop", () => browserService.stop())
  ipcMain.handle("browser:clearConsole", () => browserService.clearConsole())
  ipcMain.handle("browser:getState", () => browserService.getState())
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

function registerBrowserCdpIpc({ ipcMain }: Pick<BrowserIpcContext, "ipcMain">): void {
  ipcMain.handle(
    "browser:getCdpConfig",
    (): Promise<BrowserCdpConfig> => getBrowserCdpConfigAsync()
  )

  ipcMain.handle(
    "browser:saveCdpConfig",
    async (_event, updates?: Partial<BrowserCdpConfig>): Promise<BrowserCdpConfig> => {
      const saved = await saveBrowserCdpConfigAsync(sanitizeBrowserCdpConfigUpdates(updates))
      const { invalidateCapabilities } = await syncPlaywrightMcpConnectorForBrowserCdpConfig(saved)
      if (invalidateCapabilities) {
        await invalidateGlobalMcpCapabilityService("browser:saveCdpConfig")
      }
      return saved
    }
  )
}

function registerBrowserCaptureIpc({ browserService, ipcMain }: BrowserIpcContext): void {
  ipcMain.handle("browser:captureScreenshot", () => browserService.captureScreenshot())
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
  getMainWindow: GetMainWindow
): BrowserService {
  const browserService = new BrowserService(getMainWindow)
  setGlobalBrowserService(browserService)
  registerBrowserIpcHandlers({ browserService, getMainWindow, ipcMain })
  return browserService
}

export function registerBuiltinBrowserIpc(
  ipcMain: IpcMain,
  getMainWindow: GetMainWindow,
  browserCdpPort: number | null
): BrowserService {
  const browserService = registerBrowserHandlers(ipcMain, getMainWindow)
  registerBrowserProfileImportHandlers(ipcMain, getMainWindow, browserService)
  void autoRegisterPlaywrightMcpConnector(browserCdpPort).catch((err) =>
    console.error(
      `${BUILTIN_BROWSER_LOG_PREFIX}[Main] Failed to auto-register Playwright MCP connector:`,
      err
    )
  )
  return browserService
}
