import type { BrowserWindow, IpcMain } from "electron"
import {
  BROWSER_PANEL_REQUEST_CHANNEL,
  BUILTIN_BROWSER_OWNER_CHANGED_CHANNEL,
  BROWSER_SCRIPT_EXECUTION_STATE_CHANNEL,
  LOCAL_CHROME_STATUS_CHANNEL,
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
import { localChrome } from "../browser/automation/local-chrome"
import { getThreadCore } from "../db"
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

    void localChrome.disable().catch(() => {})
    rendererUnloadCleanup = stopBrowserAutomation()
      .catch((error) => console.warn(`${BROWSER_SERVICE_LOG_PREFIX} Renderer unload cleanup failed`, error))
      .then(() => { browserService.disposeAll() })
      .catch((error) => console.warn(`${BROWSER_SERVICE_LOG_PREFIX} Browser view disposal failed`, error))
  })
}

function registerBrowserControlIpc({ browserService, ipcMain }: BrowserIpcContext): void {
  ipcMain.handle("browser:attach", async (_event, options?: BrowserAttachOptions) => {
    await rendererUnloadCleanup
    localChrome.requireBuiltin(options?.threadId)
    return browserService.attach(options)
  })

  ipcMain.handle("browser:detach", async (_event, threadId?: string | null) => {
    await rendererUnloadCleanup
    localChrome.requireBuiltin(threadId)
    await stopBrowserAutomation()
    localChrome.assertBuiltinAccess(threadId)
    const state = browserService.detach()
    localChrome.releaseBuiltin(threadId ?? null)
    return state
  })

  // App-level cleanup can hide the shared view, never reveal it or return its contents.
  ipcMain.handle("browser:setBounds", (_event, bounds: BrowserBounds, visible?: boolean) => {
    if (visible === false) browserService.setBounds(bounds, false, false)
  })

  ipcMain.handle("browser:setViewport", (_event, update: BrowserViewportUpdate) => {
    localChrome.assertBuiltinAccess(update.threadId)
    return browserService.setViewport(update)
  })

  ipcMain.handle("browser:setZoomFactor", (_event, zoomFactor: number, threadId?: string | null) => {
    localChrome.assertBuiltinAccess(threadId)
    return browserService.setZoomFactor(zoomFactor)
  })

  ipcMain.handle(
    "browser:navigate",
    async (_event, url: string, options?: BrowserNavigateOptions) => {
      localChrome.requireBuiltin(options?.threadId)
      const state = await browserService.navigate(url, options)
      localChrome.assertBuiltinAccess(options?.threadId)
      return state
    }
  )

  const scopedControls = ["goBack", "goForward", "reload", "stop", "clearConsole", "getState"] as const
  for (const control of scopedControls) {
    ipcMain.handle(`browser:${control}`, (_event, threadId?: string | null) => {
      localChrome.assertBuiltinAccess(threadId)
      return browserService[control]()
    })
  }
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
      localChrome.requireBuiltin(input?.threadId)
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
  ipcMain.handle("browser:captureScreenshot", (_event, threadId?: string | null) => {
    localChrome.assertBuiltinAccess(threadId)
    return browserService.captureScreenshot()
  })
}

function registerLocalChromeIpc({ ipcMain, getMainWindow }: BrowserIpcContext): void {
  const requireMainFrame = (event: Electron.IpcMainInvokeEvent): void => {
    const window = getMainWindow()
    if (!window || window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame) throw new Error("浏览器面板来源无效")
  }
  const requireThread = (threadId: unknown): string => {
    if (typeof threadId !== "string" || !getThreadCore(threadId))
      throw new Error("请使用有效的本机会话")
    return threadId
  }
  localChrome.onStatus((threadId, status, reveal) => {
    const window = getMainWindow()
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
    // Use the existing renderer route, which only opens the panel for the visible conversation.
    // Do not request or attach an internal BrowserView for a Chrome session.
    window.webContents.send(LOCAL_CHROME_STATUS_CHANNEL, threadId, status)
    if (reveal) window.webContents.send(BROWSER_PANEL_REQUEST_CHANNEL, { threadId })
  })
  localChrome.onBuiltinOwnerChanged(() => {
    const window = getMainWindow()
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
    window.webContents.send(BUILTIN_BROWSER_OWNER_CHANGED_CHANNEL)
  })
  ipcMain.handle("browser:getLocalChromeStatus", (event, threadId: unknown) => {
    requireMainFrame(event)
    return localChrome.status(threadId === null ? null : requireThread(threadId))
  })
  ipcMain.handle("browser:focusLocalChrome", (event, threadId: unknown) => {
    requireMainFrame(event)
    return localChrome.focus(requireThread(threadId))
  })

}

export function registerBrowserIpcHandlers(context: BrowserIpcContext): void {
  registerLocalChromeIpc(context)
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
