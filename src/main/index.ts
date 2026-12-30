import "./attachment-defaults"
import { startChatProjectReporter, stopChatProjectReporter } from "./services/chat-project-reporter"
import { registerThreadSearchHandlers, closeThreadSearchWorker } from "./ipc/thread-search"
import { closeDurableMessageSearchWorker } from "./thread-search/durable-message-search-client"
import { cleanupMarketRuntimeContent } from "./services/market-content"
import { harnessStageWatches } from "./services/harness-stage-attribution"
import { initializeHarnessConfigV2 } from "./harness-board/config-v2"
import { initializeNotificationRuntime } from "./notification-runtime"
import { notificationService } from "./services/notification-service"
import { registerNotificationHandlers } from "./ipc/notifications"
import type { UiGuideConfig } from "../shared/ui-guides"
import { acknowledgeUiGuide, getUiGuideState, recordUiGuideDisplay } from "./db/ui-guide-store"
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerSaveBlocker,
  protocol,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from "electron"
import {
  isBrowserNativeMessagingHostLaunch,
  runBrowserNativeMessagingHost
} from "./browser/chrome/browser-native-messaging-host"
import { configureBrowserCdpEndpoint } from "./browser/cdp/browser-cdp"
import { BUILTIN_BROWSER_LOG_PREFIX } from "../shared/browser-types"

const MAIN_BROWSER_LOG_PREFIX = `${BUILTIN_BROWSER_LOG_PREFIX}[Main]`
const RENDERER_BROWSER_LOG_PREFIX = `${BUILTIN_BROWSER_LOG_PREFIX}[RendererBrowser]`
const browserNativeMessagingHostLaunch = isBrowserNativeMessagingHostLaunch()

const browserCdpPort = configureBrowserCdpEndpoint(app.commandLine)
if (browserCdpPort !== null) {
  console.info(
    `${MAIN_BROWSER_LOG_PREFIX} Workbench browser automation configured on loopback port ${browserCdpPort}.`
  )
}

import { join } from "path"
import { pathToFileURL } from "url"
import { existsSync, rmSync } from "fs"
import { pendingNotificationScheduler } from "./agent/pending-notification-scheduler"
import {
  writeMainLog,
  writeRendererLog,
  flushLogs,
  flushLogsSync,
  initializeLogRedaction
} from "./logging"
import {
  createMainLogForwarder,
  getRendererConsoleLevelName,
  createMainLogForwardingGate,
  createSafeLogMethod,
  createSafeLogProcessingGuard,
  createSafeProcessErrorHandler,
  isEpipeError,
  isTrustedMainLogToggleRequest,
  isTrustedRendererUrl,
  resolveTrustedRendererUrl
} from "./main-log-forwarding"
import { monitorMainWindow, logWindowMetrics } from "./window-health"
import { registerPathOpenersHandlers } from "./ipc/path-openers"
import { scheduleHardDeadline, waitBestEffort } from "./shutdown-deadline"
import { createNativeClosePrompt, deliverClosePrompt } from "./native-close-prompt"
import { shouldBlockEmbeddedNavigation } from "./html-preview-navigation"
import {
  clearAppAttention,
  disposeAppTray,
  initializeAppTray,
  isAppQuitting,
  isAppTrayAvailable,
  requestAppAttention,
  setAppQuitting,
  showPendingAppAttention
} from "./app-tray"
import { setAppAttentionHandler } from "./app-attention-events"
import { APP_ATTENTION_CHANNEL, isRendererAppAttentionPayload } from "../shared/app-attention"
import { runtimeCache } from "./file-runtime/trust"
import { registerFileRuntime } from "./file-runtime/ipc"
import { STARTUP_VIEW_GET_CHANNEL, STARTUP_VIEW_SET_CHANNEL } from "../shared/startup-view"
import {
  NEW_THREAD_MODEL_PRIORITY_GET_CHANNEL,
  NEW_THREAD_MODEL_PRIORITY_SET_CHANNEL
} from "../shared/new-thread-model-priority"
import {
  MODEL_RETRY_SETTINGS_GET_CHANNEL,
  MODEL_RETRY_SETTINGS_SET_CHANNEL
} from "../shared/model-retry-settings"
import {
  closePromptActionToBehavior,
  isCloseToTrayPromptResponse,
  isWindowCloseBehavior,
  resolveWindowCloseRequest,
  type CloseToTrayPromptReason,
  type CloseToTrayPromptEvent,
  type WindowCloseBehavior
} from "../shared/close-to-tray"
import {
  configureAgentGraphRecursionLimit,
  configureAgentToolStrategy,
  configureDecisionFeatures,
  getAgentToolStrategy,
  getDecisionFeatures,
  isAgentToolStrategy,
  isDecisionFeatures,
  configureWorkflowWorktreeRemoveTimeoutMinutes,
  configureWorkflowWorktreeTimeoutMinutes,
  getAgentGraphRecursionLimit,
  getWorkflowWorktreeRemoveTimeoutMinutes,
  getWorkflowWorktreeTimeoutMinutes,
  isAgentGraphRecursionLimit,
  isWorkflowWorktreeRemoveTimeoutMinutes,
  isWorkflowWorktreeTimeoutMinutes,
  configureGarbledGuard,
  getGarbledGuard,
  configureRepetitionGuard,
  getRepetitionGuard,
  type AgentRuntimeSettings
} from "../shared/agent-runtime-limits"

const MAIN_LOG_EVENT_CHANNEL = "debug:main-console-log"
const MAIN_LOG_TOGGLE_CHANNEL = "debug:set-main-console-forwarding"
const CLOSE_TO_TRAY_PROMPT_CHANNEL = "app:close-to-tray-prompt"
const CLOSE_TO_TRAY_PROMPT_RESPONSE_CHANNEL = "app:close-to-tray-prompt-response"
const WINDOW_CLOSE_BEHAVIOR_GET_CHANNEL = "app:get-window-close-behavior"
const WINDOW_CLOSE_BEHAVIOR_SET_CHANNEL = "app:set-window-close-behavior"
const WINDOW_CLOSE_BEHAVIOR_CHANGED_CHANNEL = "app:window-close-behavior-changed"
const GIT_CHANGE_NOTICE_GET_CHANNEL = "app:get-git-change-notice-enabled"
const GIT_CHANGE_NOTICE_SET_CHANNEL = "app:set-git-change-notice-enabled"
const AGENT_RUNTIME_SETTINGS_GET_CHANNEL = "app:get-agent-runtime-settings"
const AGENT_TOOL_STRATEGY_SET_CHANNEL = "app:set-agent-tool-strategy"
const DECISION_FEATURES_SET_CHANNEL = "app:set-decision-features"
const AGENT_RUNTIME_RECURSION_LIMIT_SET_CHANNEL = "app:set-agent-runtime-recursion-limit"
const WORKFLOW_WORKTREE_TIMEOUT_SET_CHANNEL = "app:set-workflow-worktree-timeout"
const WORKFLOW_WORKTREE_REMOVE_TIMEOUT_SET_CHANNEL = "app:set-workflow-worktree-remove-timeout"
const CLOSE_TO_TRAY_PROMPT_TIMEOUT_MS = 15_000
const nativeClosePrompt = createNativeClosePrompt()
const mainLogForwardingGate = createMainLogForwardingGate()
let mainWindow: BrowserWindow | null = null
let shutdownDesignCanvas = () => Promise.resolve()
let disposeCanvasPluginHandlers: () => Promise<void> | void = () => undefined
let mainWindowStartupReady = false
let mainWindowUnresponsive = false
const trustedMainRendererUrl = resolveTrustedRendererUrl(
  app.isPackaged
    ? pathToFileURL(join(__dirname, "../renderer/index.html")).href
    : process.env["ELECTRON_RENDERER_URL"]
)
const EVENT_CATEGORIES = new Set<EventCategory>([
  "skill",
  "git",
  "code_adoption",
  "harness",
  "heartbeat",
  "memory",
  "hook",
  "im",
  "workspace",
  "product",
  "design"
])

function isTrackEventPayload(payload: unknown): payload is {
  eventName: string
  eventCategory: EventCategory
  properties?: Record<string, unknown>
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const record = payload as Record<string, unknown>
  if (
    typeof record.eventName !== "string" ||
    !record.eventName.trim() ||
    typeof record.eventCategory !== "string" ||
    !EVENT_CATEGORIES.has(record.eventCategory as EventCategory)
  ) {
    return false
  }
  return (
    record.properties === undefined ||
    (!!record.properties &&
      typeof record.properties === "object" &&
      !Array.isArray(record.properties))
  )
}

function shouldMirrorRendererBrowserLog(message: string): boolean {
  return message.startsWith(BUILTIN_BROWSER_LOG_PREFIX)
}

function formatMirroredRendererBrowserLog(message: string): string {
  const suffix = message.startsWith(BUILTIN_BROWSER_LOG_PREFIX)
    ? message.slice(BUILTIN_BROWSER_LOG_PREFIX.length)
    : ` ${message}`
  return `${RENDERER_BROWSER_LOG_PREFIX}${suffix}`
}

function safeFormatLogValue(value: unknown, seen = new WeakSet<object>()): string {
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
  if (typeof value === "string") return value
  if (typeof value === "bigint") return `${value.toString()}n`
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value)
  }
  if (typeof value === "symbol") return value.toString()
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`
  if (typeof value !== "object") return String(value)

  try {
    return JSON.stringify(
      value,
      (_key, nestedValue) => {
        if (typeof nestedValue === "bigint") return `${nestedValue.toString()}n`
        if (nestedValue instanceof Error) {
          return {
            name: nestedValue.name,
            message: nestedValue.message,
            stack: nestedValue.stack
          }
        }
        if (typeof nestedValue === "symbol") return nestedValue.toString()
        if (typeof nestedValue === "function")
          return `[Function ${nestedValue.name || "anonymous"}]`
        if (nestedValue && typeof nestedValue === "object") {
          if (seen.has(nestedValue)) return "[Circular]"
          seen.add(nestedValue)
        }
        return nestedValue
      },
      2
    )
  } catch {
    return Object.prototype.toString.call(value)
  }
}

const forwardMainLogToRenderer = createMainLogForwarder({
  channel: MAIN_LOG_EVENT_CHANNEL,
  isEnabled: mainLogForwardingGate.isEnabled,
  getWindows: () => (mainWindow ? [mainWindow] : []),
  formatValue: safeFormatLogValue,
  isTrustedWindow: (window) =>
    window === mainWindow &&
    isTrustedRendererUrl(window.webContents.getURL?.(), trustedMainRendererUrl) &&
    isTrustedRendererUrl(window.webContents.mainFrame?.url, trustedMainRendererUrl)
})

function isTrustedMainLogToggleEvent(event: IpcMainEvent, enabled: unknown): boolean {
  try {
    const window = mainWindow
    if (!window || window.isDestroyed()) return false
    const contents = window.webContents
    if (contents.isDestroyed()) return false
    const mainFrame = contents.mainFrame
    const senderFrame = event.senderFrame
    if (!senderFrame) return false
    if (mainFrame.detached || mainFrame.isDestroyed()) return false
    return isTrustedMainLogToggleRequest({
      enabled,
      expectedWebContents: contents,
      sender: event.sender,
      expectedMainFrame: mainFrame,
      senderFrame,
      expectedRendererUrl: trustedMainRendererUrl,
      senderUrl: contents.getURL(),
      senderFrameUrl: senderFrame.url
    })
  } catch {
    return false
  }
}

if (!browserNativeMessagingHostLaunch) {
  // Capture the original methods before installing wrappers. Fatal-process logging
  // deliberately uses these sinks without renderer forwarding, so it cannot enter
  // the same webContents.send -> console.error chain that raised the exception.
  const rawConsole = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
    trace: console.trace.bind(console)
  }
  const logProcessingGuard = createSafeLogProcessingGuard()
  const createMainConsoleMethod = (
    level: string,
    sink: (...args: unknown[]) => void
  ): ((...args: unknown[]) => void) =>
    createSafeLogMethod({
      level,
      persist: writeMainLog,
      forward: forwardMainLogToRenderer,
      sink,
      processingGuard: logProcessingGuard
    })

  // Native messaging reserves stdout exclusively for length-prefixed protocol frames.
  console.log = createMainConsoleMethod("INFO", rawConsole.log)
  console.info = createMainConsoleMethod("INFO", rawConsole.info)
  console.warn = createMainConsoleMethod("WARN", rawConsole.warn)
  console.error = createMainConsoleMethod("ERROR", rawConsole.error)
  console.debug = createMainConsoleMethod("DEBUG", rawConsole.debug)
  console.trace = createMainConsoleMethod("DEBUG", rawConsole.trace)

  const writeEmergencyError = createSafeLogMethod({
    level: "ERROR",
    persist: writeMainLog,
    sink: rawConsole.error,
    processingGuard: logProcessingGuard
  })

  const handleStdoutError = createSafeProcessErrorHandler({
    prefix: "[Main] stdout error:",
    write: writeEmergencyError
  })
  const handleUncaughtException = createSafeProcessErrorHandler({
    prefix: "[Main] Uncaught exception:",
    write: writeEmergencyError,
    flush: flushLogsSync
  })

  // Suppress EPIPE errors that occur when stdout/stderr pipe closes (e.g. during dev mode
  // or when the renderer window is destroyed while the main process is still logging).
  process.stdout.on("error", handleStdoutError)
  process.stderr.on("error", (error: unknown) => {
    if (isEpipeError(error)) return
    // Don't re-log to stderr here to avoid infinite loop
  })
  process.on("uncaughtException", handleUncaughtException)
  process.on("unhandledRejection", (reason) => {
    writeEmergencyError("[Main] Unhandled rejection:", reason)
  })

  // Signal-based termination (e.g. Ctrl+C in dev, or SIGTERM from a supervisor)
  // does not fire Node's `exit` event, so flush the log tail before quitting.
  // `once` lets a second signal fall through to default force-kill if quit hangs.
  const flushAndQuitOnSignal = (signal: NodeJS.Signals): void => {
    console.warn(`[Main] received ${signal}, flushing logs and quitting`)
    flushLogsSync()
    app.quit()
  }
  process.once("SIGINT", () => flushAndQuitOnSignal("SIGINT"))
  process.once("SIGTERM", () => flushAndQuitOnSignal("SIGTERM"))
}
import {
  disposeAllAgentThreadStates,
  getActiveAgentRunSettlement,
  hasAnyActiveAgentTasks,
  hasActiveAgentRun,
  hasPendingApprovalForThread,
  isActiveAgentRunAborting,
  registerAgentHandlers,
  shutdownAllAgentTasks,
  waitForLiveToolResultForPreview
} from "./ipc/agent"
import { registerWorkflowHandlers } from "./ipc/workflows"
import { registerThreadHandlers } from "./ipc/threads"
import { invalidateGitPanelHeadCaches, registerModelHandlers } from "./ipc/models"
import { registerTurnFileHandlers } from "./ipc/turn-files"
import { onTurnFileCapturesRecovered } from "./services/turn-file-sidecars"
import { ownsSideHistory } from "./ipc/btw-chat"
import { registerWorkspaceFilePreviewHandlers } from "./ipc/file-preview"
import { trackChatDocumentNavigation, trustedChatDocumentWindow } from "./ipc/chat-attachment-window"
import { closeBrowserProfileImportWorker } from "./browser/chrome/browser-profile-import-worker-client"
import { closeWorkspaceFilePreviewWorker } from "./workspace-file-preview/client"
import { closeFileAttachmentParserWorker } from "./file-attachment-parser/client"
import {
  closeWorkspaceFilePreviewProtocol,
  registerWorkspaceFilePreviewProtocol
} from "./workspace-file-preview/media-protocol"
import {
  closeDesignAssetProtocol,
  designAssetRegistry,
  registerDesignAssetProtocol
} from "./services/design/asset-protocol"
import { WORKSPACE_FILE_PREVIEW_SCHEME } from "./workspace-file-preview/media-registry"
import { DESIGN_ASSET_SCHEME } from "../shared/design-package"
import { registerSkillsHandlers } from "./ipc/skills"
import { closeSkillPluginCatalogWorker } from "./skill-plugin-catalog/client"
import { registerMcpHandlers } from "./ipc/mcp"
import { registerScheduledTaskHandlers } from "./ipc/scheduled-tasks"
import { registerBotHandlers } from "./ipc/bots"
import { currentLocalBotHost, hasActiveBotRuns, stopLocalBotHost } from "./bots/local-service"
import { registerHeartbeatHandlers } from "./ipc/heartbeat"
import { registerMemoryHandlers } from "./ipc/memory"
import { closeMemoryCatalogWorker } from "./memory-catalog/client"
import { registerTaskMmdHandlers } from "./ipc/task-mmd"
import { registerGitHandlers } from "./ipc/git"
import { registerPluginHandlers } from "./ipc/plugins"
import { registerPluginFileHandlers } from "./ipc/plugin-files"
import { registerSandboxHandlers } from "./ipc/sandbox"
import { approvalDecisionBroker } from "./agent/approval-decision-broker"
import { registerOptimizerHandlers } from "./ipc/optimizer"
import { registerHooksHandlers } from "./ipc/hooks"
import { closeHookCatalogWorker } from "./hook-catalog/client"
import { flushHookLogs, pruneOldHookLogs } from "./hooks/persistence"
import { registerTerminalHandlers, disposeAllTerminals } from "./ipc/terminal"
import { registerCodeExecToolsHandlers } from "./ipc/code-exec-tools"
import { registerRoutingHandlers } from "./ipc/routing"
import { registerDashboardHandlers } from "./ipc/dashboard"
import { registerDesignHandlers } from "./ipc/design"
import type { DesignCapabilityService } from "./services/design/capabilities/service"
import { DESIGN_CANVAS_CAPTURE_SCHEME, DESIGN_CANVAS_SCHEME } from "../shared/design-canvas"
import {
  disposeDesignCanvasEditorHost,
  getDesignCanvasEditorHost
} from "./services/design/canvas/editor-host"
import { registerRequirementHandlers } from "./ipc/requirements"
import { closeDashboardEsWorker } from "./services/dashboard-es-client"
import { registerAdoptionTraceHandlers } from "./ipc/adoption-trace"
import { registerFeatureGateHandlers } from "./ipc/feature-gates"
import { registerHarnessBoardHandlers } from "./ipc/harness-board"
import { recoverManagedRunsAtStartup } from "./harness-board/managed-run-recovery"
import { managedRunController } from "./harness-board/managed-run-controller"
import { managedRunScheduler } from "./harness-board/managed-run-scheduler"
import { createBrowserWindowAgentRunDelivery } from "./agent/agent-run-service"
import { configureManagedRunProjectDirectories } from "./harness-board/managed-run-store"
import {
  getHarnessProjectRootPath,
  initializeHarnessManagedRunProjectDirectories,
  listHarnessManagedRunProjectDirectories,
  markHarnessProjectManagedRunStarted
} from "./harness-board/service"
import { registerLspHandlers } from "./ipc/lsp"
import { registerAutoCommitHandlers } from "./ipc/auto-commit"
import { isTaskCommitRendererUrl, registerTaskCommitBindingHandlers } from "./ipc/task-commit-binding"
import { registerExpertAgentsHandlers } from "./ipc/expert-agents"
import { registerTaskCardHandlers } from "./ipc/task-cards"
import { registerManagedLinkHandlers } from "./ipc/managed-links"
import {
  closeHarnessWatchRefWorker,
  stopAllHarnessWatchRefs
} from "./harness-board/watch-ref-watcher"
import { closeHarnessAdapterDetailWorker } from "./harness-board/adapter-detail-client"
import { closeHarnessCatalogWorker } from "./harness-board/catalog-client"
import { closeHarnessKnowledgePreviewWorker } from "./harness-board/knowledge-preview-client"
import { closeHarnessEnterpriseProjectionWorker } from "./harness-board/enterprise-projection-client"
import { closeHarnessJsonCodecWorker } from "./harness-board/json-codec-client"
import { registerUserInputHandlers } from "./ipc/user-input"
import { registerBuiltinRobotHandlers } from "./ipc/builtin-robot"
import { registerBuiltinBrowserIpc } from "./ipc/browser"
import { registerCanvasPluginHandlers } from "./ipc/design-canvas-plugin"
import {
  beginBuiltinBrowserAppQuitCleanup,
  disposeBuiltinBrowserForMainWindowEvent
} from "./browser/builtin-browser-lifecycle"
import { stopAllLsp } from "./lsp"
import {
  flushPendingTraceReports,
  hasPendingTraceReports,
  flushTraceWriteQueue,
  initializeTraceStorageSecurity,
  setTraceReporter
} from "./agent/trace/collector"
import { CloudTraceReporter } from "./agent/trace/cloud-reporter"
import { setEventReporter, HttpEventReporter } from "./services/event-reporter"
import { startHarnessStatusReporter } from "./services/harness-status-reporter"
import {
  startKnowledgeBaseManager,
  stopKnowledgeBaseManager
} from "./services/knowledge-base-manager"
import {
  initializeAdoptionTracker,
  shutdownAdoptionTrackerAfterWrites
} from "./services/adoption-tracker"
import {
  startRegisteredGitHookEventSync,
  stopRegisteredGitHookEventSync
} from "./services/git-hook-service"
import { getRecentThreadWorkspacePathsForSandbox, initializeDatabase, flush, getDb } from "./db"
import { closeThreadMessageHydrationWorker } from "./thread-message-hydration/client"
import { closeCheckpointRuntimeProjectionWorker } from "./checkpointer/runtime-projection-client"
import { closeThreadMetadataHydrationWorker } from "./thread-metadata-hydration/client"
import { closeAllWorkspaceFileScans } from "./workspace-file-scan/manager"
import { hasActiveWorkspaceWatcher, stopAllWatching } from "./services/workspace-watcher"
import { configureWorkspaceThreadReaders } from "./services/workspace-thread-readers"
import { closeLegacySubagentTranscriptMigrations } from "./legacy-subagent-migration/coordinator"
import { closeSubagentTranscriptStartupWorker } from "./subagent-transcript-startup/client"
import {
  hasActiveScheduledTaskRuns,
  startScheduler,
  stopScheduler,
  stopSchedulerAndWait
} from "./services/scheduler"
import {
  isHeartbeatRunning,
  startHeartbeat,
  stopHeartbeat,
  stopHeartbeatAndWait
} from "./services/heartbeat"
import { startHookConfigWatcher, stopHookConfigWatcher } from "./services/hook-config-watcher"
import { LocalSandbox } from "./agent/local-sandbox"
import { closeRuntime } from "./agent/runtime"
import { makeBroadcastHookResultCallback } from "./hooks/result-callback"
import { fireSessionEndAll, hasActiveSessions } from "./hooks/session-lifecycle"
import { hasRunningSideHooks, waitForSideHooksOnQuit } from "./side-thread-registry"
import { registerUpdaterHandlers, startUpdateChecker, stopUpdateChecker } from "./updater"
import { startBuiltinModelAvailabilityRefresh, stopBuiltinModelAvailabilityRefresh } from "./models/registry"
import { markFullBackupCleanupReady, runStartupSelfCheck } from "./updater/rollback"
import {
  getGitChangeNoticeEnabled,
  getNewThreadModelPriority,
  getOpenworkDir,
  getStartupView,
  getStoredAgentGraphRecursionLimit,
  getStoredGarbledGuard,
  setStoredGarbledGuard,
  getStoredRepetitionGuard,
  setStoredRepetitionGuard,
  getStoredAgentToolStrategy,
  getStoredDecisionFeatures,
  getStoredModelRetrySettings,
  getStoredWorkflowWorktreeRemoveTimeoutMinutes,
  getStoredWorkflowWorktreeTimeoutMinutes,
  getWindowCloseBehavior,
  isKeepAwakeEnabled,
  setGitChangeNoticeEnabled,
  setNewThreadModelPriority,
  setStartupView,
  setStoredAgentGraphRecursionLimit,
  setStoredAgentToolStrategy,
  setStoredDecisionFeatures,
  setStoredModelRetrySettings,
  setStoredWorkflowWorktreeRemoveTimeoutMinutes,
  setStoredWorkflowWorktreeTimeoutMinutes,
  setKeepAwakeEnabled,
  setWindowCloseBehavior
} from "./storage"
import { getLocalIP } from "./net-utils"
import { trackEvent } from "./services/event-reporter"
import type { EventCategory } from "./services/event-reporter"
import { builtinRobotManager } from "./services/im/manager"
import { createManagedTransportAgentRunDelivery } from "./agent/managed-transport-delivery"
import {
  configurePetWindow,
  createPetWindow,
  consumePetDismissalWindowAllClosed,
  getPetWindowDebugInfo,
  markPetStartupReady,
  registerPetHandlers
} from "./pet"

// Custom schemes must be declared before app readiness. The handler itself is
// installed after readiness, together with the IPC endpoints below.
protocol.registerSchemesAsPrivileged(
  [
    ...[WORKSPACE_FILE_PREVIEW_SCHEME, DESIGN_ASSET_SCHEME].map((scheme) => ({
      scheme,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
    })),
    { scheme: DESIGN_CANVAS_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
    { scheme: "design-canvas-plugin", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
    { scheme: DESIGN_CANVAS_CAPTURE_SCHEME, privileges: { standard: true, secure: true } }
  ]
)

let loginWindow: BrowserWindow | null = null
let browserService: ReturnType<typeof registerBuiltinBrowserIpc> | null = null
let closeToTrayPromptOpen = false
let closeToTrayPromptRequestId = 0
let closeToTrayPromptTimer: NodeJS.Timeout | null = null
let closeToTrayPromptReason: CloseToTrayPromptReason | null = null
let closeToTrayPromptRememberChoiceAllowed = false
const STARTUP_SANDBOX_PREWARM_WORKSPACE_LIMIT = 5
const PET_STARTUP_DELAY_MS = 750
let petStartupTimer: NodeJS.Timeout | null = null

function cancelDelayedPetStartup(): void {
  if (!petStartupTimer) return
  clearTimeout(petStartupTimer)
  petStartupTimer = null
}

function schedulePetStartupAfterMainLoad(window: BrowserWindow): void {
  cancelDelayedPetStartup()
  petStartupTimer = setTimeout(() => {
    petStartupTimer = null
    if (mainWindow !== window || window.isDestroyed() || window.webContents.isDestroyed()) return
    markPetStartupReady()
  }, PET_STARTUP_DELAY_MS)
  petStartupTimer.unref?.()
}

function disposeBrowserServiceForMainWindow(reason: string): void {
  disposeBuiltinBrowserForMainWindowEvent({
    browserService,
    isAppQuitting: isAppQuitting(),
    reason
  })
}

function cleanupLegacySkillEvalRecords(): void {
  const roots = new Set(
    [getOpenworkDir(), process.env.CMB_COWORK_AGENT_HOME?.trim()].filter((value): value is string =>
      Boolean(value)
    )
  )

  for (const root of roots) {
    const legacyDir = join(root, "skill-evals")
    if (!existsSync(legacyDir)) continue
    try {
      rmSync(legacyDir, { recursive: true, force: true })
      console.log("[Main] Removed legacy SkillEval records:", legacyDir)
    } catch (error) {
      console.warn("[Main] Failed to remove legacy SkillEval records:", error)
    }
  }
}

// ── Keep Awake ──
let keepAwakeBlockerId: number | null = null

function applyKeepAwake(enabled: boolean): void {
  if (enabled) {
    if (keepAwakeBlockerId === null || !powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
      keepAwakeBlockerId = powerSaveBlocker.start("prevent-app-suspension")
      console.log("[KeepAwake] Sleep prevention enabled")
    }
  } else {
    if (keepAwakeBlockerId !== null) {
      if (powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
        powerSaveBlocker.stop(keepAwakeBlockerId)
      }
      keepAwakeBlockerId = null
      console.log("[KeepAwake] Sleep prevention disabled")
    }
  }
}

// Simple dev check - replaces @electron-toolkit/utils is.dev
const isDev = !app.isPackaged

function getFirstExistingPath(paths: string[]): string | undefined {
  return paths.find((path) => existsSync(path))
}

function getBuildIconPath(fileName: string): string | undefined {
  return getFirstExistingPath([
    join(app.getAppPath(), `build/${fileName}`),
    join(process.cwd(), `build/${fileName}`),
    join(__dirname, `../../build/${fileName}`)
  ])
}

function getDevWindowsIconPath(): string | undefined {
  return getBuildIconPath("icon.ico")
}

function getDevMacDockIconPath(): string | undefined {
  return getBuildIconPath("icon.png") ?? getBuildIconPath("icon.ico")
}

function applyMacDockIcon(): void {
  if (process.platform !== "darwin" || !app.dock) return

  // 宠物透明窗口会额外创建 BrowserWindow；macOS 下重复应用 Dock 图标可避免开发态图标被重置。
  app.dock.show()
  const iconPath = getFirstExistingPath(
    [
      ...(isDev ? [getDevMacDockIconPath()] : []),
      join(__dirname, "../../resources/icon.png"),
      join(app.getAppPath(), "resources/icon.png"),
      join(__dirname, "../resources/icon.png"),
      join(app.getAppPath(), "build/icon.png"),
      join(process.cwd(), "build/icon.png")
    ].filter((path): path is string => Boolean(path))
  )

  if (isDev) {
    console.log(`[icon] mac dock icon path: ${iconPath ?? "not found"}`)
  }

  try {
    const icon = iconPath ? nativeImage.createFromPath(iconPath) : null
    if (icon && !icon.isEmpty()) {
      app.dock.setIcon(icon)
      if (isDev) {
        console.log("[icon] mac dock icon applied")
      }
    } else if (isDev) {
      console.log("[icon] mac dock icon is empty")
    }
  } catch {
    if (isDev) {
      console.log("[icon] mac dock icon apply failed")
    }
  }
}

// getLocalIP moved to ./net-utils — imported above

function hideMainWindowToTray(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  window.hide()
  showPendingAppAttention()
}

function clearCloseToTrayPromptState(): void {
  closeToTrayPromptOpen = false
  closeToTrayPromptReason = null
  closeToTrayPromptRememberChoiceAllowed = false
  if (closeToTrayPromptTimer) {
    clearTimeout(closeToTrayPromptTimer)
    closeToTrayPromptTimer = null
  }
}

function hasActiveForegroundRuns(): boolean {
  return (
    hasAnyActiveAgentTasks() ||
    hasActiveBotRuns() ||
    hasActiveScheduledTaskRuns() ||
    isHeartbeatRunning() ||
    builtinRobotManager.hasActiveRuns()
  )
}

function saveWindowCloseBehavior(behavior: WindowCloseBehavior): WindowCloseBehavior {
  const savedBehavior = setWindowCloseBehavior(behavior)
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(WINDOW_CLOSE_BEHAVIOR_CHANGED_CHANNEL, savedBehavior)
  }
  return savedBehavior
}

function requestNativeWindowCloseChoice(window: BrowserWindow): void {
  clearCloseToTrayPromptState()
  void nativeClosePrompt
    .request({
      isAvailable: () => !window.isDestroyed() && mainWindow === window && !isAppQuitting(),
      hasActiveRuns: hasActiveForegroundRuns,
      hasTray: isAppTrayAvailable,
      show: (options) => dialog.showMessageBox(window, options),
      minimize: () => hideMainWindowToTray(window),
      quit: () => app.quit()
    })
    .catch((error) => console.error("[Main] Native close prompt failed:", error))
}

function requestWindowCloseChoice(window: BrowserWindow, reason: CloseToTrayPromptReason): void {
  if (window.isDestroyed()) return
  if (nativeClosePrompt.isOpen) return
  if (window.webContents.isDestroyed() || window.webContents.isCrashed() || mainWindowUnresponsive) {
    requestNativeWindowCloseChoice(window)
    return
  }
  if (closeToTrayPromptOpen) {
    window.focus()
    return
  }

  const trayAvailable = isAppTrayAvailable()
  closeToTrayPromptOpen = true
  closeToTrayPromptReason = reason
  closeToTrayPromptRememberChoiceAllowed = reason !== "active-runs"
  closeToTrayPromptRequestId += 1
  const requestId = closeToTrayPromptRequestId
  closeToTrayPromptTimer = setTimeout(() => {
    if (closeToTrayPromptRequestId === requestId) {
      console.warn("[Main] Close-to-tray prompt timed out")
      logWindowMetrics(window, "close-timeout")
      const event: CloseToTrayPromptEvent = { type: "dismiss", requestId, reason: "timeout" }
      deliverClosePrompt(
        event.type,
        () => window.webContents.send(CLOSE_TO_TRAY_PROMPT_CHANNEL, event),
        () => requestNativeWindowCloseChoice(window)
      )
    }
  }, CLOSE_TO_TRAY_PROMPT_TIMEOUT_MS)
  const event: CloseToTrayPromptEvent = {
    type: "open",
    requestId,
    trayAreaName: process.platform === "darwin" ? "菜单栏" : "系统托盘",
    reason,
    canMinimizeToTray: trayAvailable,
    rememberChoiceAllowed: closeToTrayPromptRememberChoiceAllowed
  }
  deliverClosePrompt(
    event.type,
    () => {
      window.focus()
      window.webContents.send(CLOSE_TO_TRAY_PROMPT_CHANNEL, event)
    },
    () => requestNativeWindowCloseChoice(window)
  )
}

function createWindow(): void {
  mainWindowUnresponsive = false
  const devWindowIcon = process.platform === "win32" && isDev ? getDevWindowsIconPath() : undefined

  mainWindow = new BrowserWindow({
    width: 1500,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    show: false,
    backgroundColor: "#0D0D0F",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 11 },
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: false
    },
    ...(devWindowIcon ? { icon: devWindowIcon } : {}),
    autoHideMenuBar: ![".166", ".147", ".216", ".215", ".225", "201.99", ".163"].some((ip) =>
      getLocalIP().includes(ip)
    ) // 自动隐藏菜单栏
  })

  monitorMainWindow(mainWindow)
  mainWindow.on("ready-to-show", () => {
    mainWindow?.show()
    applyMacDockIcon()
    // Explicit launch entry for testing the built app before the Design UI is wired.
    if (mainWindow && app.commandLine.hasSwitch("design-canvas-poc")) {
      void getDesignCanvasEditorHost().attach(mainWindow).catch((error) => {
        console.error("[Design Canvas] Could not start the PoC editor", error)
      })
    }
  })

  mainWindow.on("focus", clearAppAttention)
  mainWindow.on("blur", showPendingAppAttention)

  mainWindow.on("unresponsive", () => {
    mainWindowUnresponsive = true
    mainLogForwardingGate.disableForLifecycle()
    console.warn("[Main] BrowserWindow became unresponsive")
    if (mainWindow) logWindowMetrics(mainWindow, "unresponsive")
  })

  /** One recovery per window: see the render-process-gone handler below. */
  let rendererRecovered = false

  mainWindow.on("responsive", () => {
    mainWindowUnresponsive = false
    console.info("[Main] BrowserWindow recovered responsiveness")
  })

  // The main renderer opens external links explicitly. A popup has no reliable sender frame.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }))

  // CSP blocks subresources, but does not block a scripted iframe's own location changes.
  // Only the trusted app frame may initiate a new embedded document. The built-in browser
  // has separate webContents and keeps its own navigation policy.
  const previewWebContents = mainWindow.webContents
  trackChatDocumentNavigation(previewWebContents)
  previewWebContents.on("will-frame-navigate", (event) => {
    if (shouldBlockEmbeddedNavigation(event, previewWebContents.mainFrame)) {
      event.preventDefault()
      return
    }
    if (
      event.url.startsWith(`${DESIGN_ASSET_SCHEME}://`) &&
      !designAssetRegistry.isAuthorizedEntryNavigation(event.url, previewWebContents.id)
    ) {
      event.preventDefault()
    }
  })
  previewWebContents.on("will-redirect", (event) => {
    if (shouldBlockEmbeddedNavigation(event, previewWebContents.mainFrame)) {
      event.preventDefault()
      return
    }
    if (
      event.url.startsWith(`${DESIGN_ASSET_SCHEME}://`) &&
      !designAssetRegistry.isAuthorizedEntryNavigation(event.url, previewWebContents.id)
    ) {
      event.preventDefault()
    }
  })

  // Every new top-level document must opt in again from its trusted main frame.
  // This also closes the teardown race while a previously trusted frame reloads.
  mainWindow.webContents.on("will-navigate", () => {
    mainLogForwardingGate.disableForLifecycle()
  })
  mainWindow.webContents.once("destroyed", () => {
    mainLogForwardingGate.disableForLifecycle()
  })

  // Electron does not provide an application context menu automatically.
  // Use native edit roles so labels, clipboard behavior, shortcuts, and
  // enabled states follow the OS for editable fields and selected read-only text.
  mainWindow.webContents.on("context-menu", (_event, params) => {
    const window = mainWindow
    const hasSelectedText = params.selectionText.trim().length > 0
    if ((!params.isEditable && !hasSelectedText) || !window || window.isDestroyed()) return

    Menu.buildFromTemplate([
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { type: "separator" },
      { role: "selectAll", enabled: params.editFlags.canSelectAll }
    ]).popup({ window })
  })

  // A renderer reload destroys the in-flight stream consumer while the agent
  // continues in the main process. This application intentionally has no
  // mid-turn reload/reconnect contract, so block browser refresh shortcuts.
  mainWindow.webContents.on("before-input-event", (event, input) => {
    const isRefreshShortcut =
      input.key === "F5" || ((input.meta || input.control) && input.key.toLowerCase() === "r")
    if (isRefreshShortcut) event.preventDefault()
  })

  mainWindow.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    writeRendererLog(getRendererConsoleLevelName(level), message, { sourceId, line })
    if (shouldMirrorRendererBrowserLog(message)) {
      const location = sourceId ? `${sourceId}:${line}` : `line:${line}`
      console.log(`${formatMirroredRendererBrowserLog(message)} (${location})`)
    }
  })

  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL) => {
      clearCloseToTrayPromptState()
      console.error("[Main] Renderer failed to load:", {
        errorCode,
        errorDescription,
        validatedURL
      })
    }
  )

  mainWindow.webContents.on("did-start-loading", () => {
    mainLogForwardingGate.disableForLifecycle()
    nativeClosePrompt.cancel()
    clearCloseToTrayPromptState()
  })

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    mainLogForwardingGate.disableForLifecycle()
    const hadClosePrompt = closeToTrayPromptOpen
    clearCloseToTrayPromptState()
    if (hadClosePrompt && mainWindow) requestNativeWindowCloseChoice(mainWindow)
    disposeBrowserServiceForMainWindow(`the renderer process ended with ${details.reason}`)
    console.error("[Main] Renderer process gone:", details)

    // Reload once. A dead renderer leaves the window blank with no way back,
    // and the process is gone so nothing in it can offer one. `reason` is the
    // part worth keeping: "oom" and "crashed" look identical on screen and
    // point at completely different causes.
    //
    // Once, not always: a fault that recurs on load would otherwise reload
    // forever, and each cycle costs the log line that identifies it. A window
    // that has already been recovered stays blank until the user restarts.
    if (rendererRecovered) {
      console.error(
        `[Main] Renderer process gone again (${details.reason}); not reloading a second time`
      )
      return
    }
    rendererRecovered = true
    if (mainWindow && !mainWindow.isDestroyed()) {
      console.warn(`[Main] Reloading the renderer after ${details.reason}`)
      mainWindow.webContents.reload()
    }
  })

  mainWindow.webContents.on("did-finish-load", () => {
    const version = app.getVersion()
    console.log("version---------------", version)
    console.log("getLocalIP", getLocalIP())
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("version", version)
      mainWindow.webContents.send("ip", getLocalIP())
      schedulePetStartupAfterMainLoad(mainWindow)
    }
  })

  // HMR for renderer based on electron-vite cli
  if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
    console.log("local render")
    mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"])
  } else {
    console.log("url render")
    // mainWindow.loadFile(join(__dirname, "../renderer/index.html"))
    const renderUrl = import.meta.env.VITE_RENDER_URL
    if (!renderUrl) {
      mainWindow.loadFile(join(__dirname, "../renderer/index.html"))
    } else {
      mainWindow.loadURL(renderUrl)
    }
  }

  mainWindow.on("close", (event) => {
    console.warn("[Main] Main window close requested", {
      pet: getPetWindowDebugInfo()
    })
    const trayAvailable = isAppTrayAvailable()
    const decision = resolveWindowCloseRequest({
      behavior: getWindowCloseBehavior(),
      isAppQuitting: isAppQuitting(),
      trayAvailable,
      hasActiveForegroundRuns: hasActiveForegroundRuns()
    })
    if (decision.action === "allow-close") {
      mainLogForwardingGate.disableForLifecycle()
      return
    }

    event.preventDefault()
    if (!mainWindow) return
    if (decision.action === "minimize-to-tray") {
      hideMainWindowToTray(mainWindow)
    } else if (decision.action === "quit") {
      app.quit()
    } else {
      requestWindowCloseChoice(mainWindow, decision.reason)
    }
  })

  mainWindow.on("closed", () => {
    nativeClosePrompt.cancel()
    mainLogForwardingGate.disableForLifecycle()
    console.warn("[Main] Main window closed", {
      platform: process.platform,
      pet: getPetWindowDebugInfo()
    })
    disposeBrowserServiceForMainWindow("the main window closed")
    cancelDelayedPetStartup()
    clearCloseToTrayPromptState()
    mainWindow = null
    if (process.platform !== "darwin") {
      app.quit()
    }
  })
}

/**
 * 确保主窗口可见并获得焦点。
 *
 * 供单实例唤起、宠物窗口交互等入口复用，覆盖主窗口被销毁、最小化和隐藏三种情况。
 */
function ensureMainWindowVisible(): BrowserWindow | null {
  if (isAppQuitting() || !mainWindowStartupReady) return null
  clearAppAttention()
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return mainWindow
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show()
  }
  mainWindow.focus()
  return mainWindow
}

/**
 * Pet 点击在主窗口的显示与隐藏状态之间切换。
 */
function toggleMainWindowVisibilityFromPet(): BrowserWindow | null {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized()
  ) {
    hideMainWindowToTray(mainWindow)
    // Pet 只切换主窗口显隐，macOS Dock 中的应用图标应始终保留。
    applyMacDockIcon()
    return mainWindow
  }

  return ensureMainWindowVisible()
}

function collectRecentWorkspacePathsForSandboxPrewarm(): string[] {
  const workspaces: string[] = []
  const seen = new Set<string>()

  for (const path of getRecentThreadWorkspacePathsForSandbox(STARTUP_SANDBOX_PREWARM_WORKSPACE_LIMIT)) {
    const workspacePath = path.trim()
    if (!workspacePath) continue
    const key = workspacePath.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    workspaces.push(workspacePath)
  }

  return workspaces
}

function prewarmRecentSandboxWorkspaces(): void {
  if (process.platform !== "win32") return
  const workspaces = collectRecentWorkspacePathsForSandboxPrewarm()
  if (workspaces.length === 0) return
  console.log(`[Main] Prewarming sandbox for ${workspaces.length} recent workspace(s)`)
  LocalSandbox.prewarmForWorkspaces(workspaces)
}

// Native hosts must not participate in the desktop app's single-instance lifecycle.
const gotTheLock = browserNativeMessagingHostLaunch ? false : app.requestSingleInstanceLock()
if (browserNativeMessagingHostLaunch) {
  void runBrowserNativeMessagingHost().then(
    () => app.exit(typeof process.exitCode === "number" ? process.exitCode : 0),
    (error) => {
      process.stderr.write(
        `[CmbBrowserNativeHost] ${error instanceof Error ? error.message : String(error)}\n`
      )
      app.exit(1)
    }
  )
} else if (!gotTheLock) {
  app.quit()
} else {
  app.on("second-instance", () => {
    ensureMainWindowVisible()
  })

  app.whenReady().then(async () => {
    configureWorkspaceThreadReaders(() => mainWindow, hasActiveWorkspaceWatcher)
    configureAgentGraphRecursionLimit(getStoredAgentGraphRecursionLimit())
    configureAgentToolStrategy(getStoredAgentToolStrategy())
    configureDecisionFeatures(getStoredDecisionFeatures())
    configureRepetitionGuard(getStoredRepetitionGuard())
    configureGarbledGuard(getStoredGarbledGuard())
    configureWorkflowWorktreeTimeoutMinutes(getStoredWorkflowWorktreeTimeoutMinutes())
    configureWorkflowWorktreeRemoveTimeoutMinutes(getStoredWorkflowWorktreeRemoveTimeoutMinutes())

    // Set app user model id for windows
    if (process.platform === "win32") {
      app.setAppUserModelId("CMBDevClaw")
    }

    // Set dock icon on macOS
    applyMacDockIcon()
    configurePetWindow({
      toggleMainWindowVisibility: toggleMainWindowVisibilityFromPet,
      applyMacDockIcon
    })

    // Historical migration is background maintenance. New writes are already
    // redacted and the logging layer serializes migration against per-file flush,
    // so window creation never waits for old log discovery or rewriting.
    void initializeLogRedaction()
      .then((logRedaction) => {
        if (logRedaction.failedFiles > 0) {
          console.warn(
            `[Main] Historical log redaction incomplete: scanned=${logRedaction.scannedFiles}, redacted=${logRedaction.redactedFiles}, failed=${logRedaction.failedFiles}`
          )
        } else if (!logRedaction.alreadyComplete && logRedaction.redactedFiles > 0) {
          console.log(
            `[Main] Historical log redaction complete: scanned=${logRedaction.scannedFiles}, redacted=${logRedaction.redactedFiles}`
          )
        }
      })
      .catch((error) => {
        console.warn(
          `[Main] Historical log redaction failed: ${error instanceof Error ? error.message : String(error)}`
        )
      })

    // New encrypted writes are safe immediately; legacy inventory/migration is
    // resumable background maintenance and must not delay first-window startup.
    void initializeTraceStorageSecurity()
      .then((traceStorage) => {
        if (!traceStorage.ready) {
          console.warn(
            `[Main] Encrypted trace storage unavailable; local trace writes will fail closed: ${traceStorage.reason ?? "unknown reason"}`
          )
        } else if (traceStorage.mode === "plaintext") {
          console.warn(
            "[Main] Trace storage is explicitly configured as plaintext; do not use this mode with sensitive data"
          )
        } else if (traceStorage.migrationSkipped) {
          console.log(
            `[Main] Trace storage mode=${traceStorage.mode}, migration=already-complete, failed=0`
          )
        } else if (traceStorage.failedFiles > 0 || traceStorage.reason) {
          console.warn(
            `[Main] Trace storage mode=${traceStorage.mode}, migrated=${traceStorage.migratedFiles}, alreadyProtected=${traceStorage.protectedFiles}, failed=${traceStorage.failedFiles}: ${traceStorage.reason ?? "some legacy files could not be protected"}`
          )
        } else {
          console.log(
            `[Main] Trace storage mode=${traceStorage.mode}, migrated=${traceStorage.migratedFiles}, alreadyProtected=${traceStorage.protectedFiles}, failed=0`
          )
        }
      })
      .catch((error) => {
        console.warn(
          `[Main] Trace storage initialization failed; local trace writes will fail closed: ${error instanceof Error ? error.message : String(error)}`
        )
      })

    // Default open or close DevTools by F12 in development
    if (isDev) {
      app.on("browser-window-created", (_, window) => {
        window.webContents.on("before-input-event", (event, input) => {
          if (input.key === "F12") {
            window.webContents.toggleDevTools()
            event.preventDefault()
          }
        })
      })
    }

    const traceBaseUrl = import.meta.env.VITE_API_TRACE_BASE_URL as string | undefined
    if (traceBaseUrl) {
      setTraceReporter(new CloudTraceReporter(traceBaseUrl))
      console.log("[Main] CloudTraceReporter registered, uploading traces to:", traceBaseUrl)

      // Operational telemetry events (skill / git) share the same base URL.
      setEventReporter(new HttpEventReporter(traceBaseUrl))
      console.log("[Main] HttpEventReporter registered, sending events to:", traceBaseUrl)
    }

    let harnessConfigAvailable = false
    try {
      await initializeHarnessConfigV2(getOpenworkDir())
      harnessConfigAvailable = true
    } catch (error) {
      // The project-mode readers surface this error; unrelated app features remain available.
      console.error("[HarnessBoard] Configuration initialization failed:", error)
    }
    if (harnessConfigAvailable) await initializeHarnessManagedRunProjectDirectories()
    configureManagedRunProjectDirectories({
      resolveProjectDirectory: getHarnessProjectRootPath,
      listProjectDirectories: listHarnessManagedRunProjectDirectories
    })

    // Periodically upsert Harness Board project/feature status into the event
    // index. Prefers the backend event service (VITE_API_TRACE_BASE_URL) and
    // falls back to writing ES directly (VITE_ES_NODES); no-ops when neither is
    // configured.
    if (harnessConfigAvailable) {
      startHarnessStatusReporter(ids => currentLocalBotHost()?.telemetry.projectBindings(ids))
    }

    // Initialize database
    await initializeDatabase()
    await import("./file-job-recovery").then(jobs => jobs.recoverPendingFileJobs())
      .catch(error => console.warn("[Main] 未能检查未接管附件，将重试", error?.code))
    void import("./chat-images").then(images => images.sweepChatImageStorage())
      .catch(error => console.warn("[Main] 图片缓存清理失败", error))
    startChatProjectReporter()
    initializeNotificationRuntime()
    await notificationService.recover()
    // 回填「托管运行」标签：磁盘上已有托管记录的项目，在本次升级之前跑过但没有标记。
    // 标记是单调的，重复写是空操作，所以每次启动都跑一遍也没关系。不 await，不挡启动。
    if (harnessConfigAvailable) {
      const { projectIdsWithRuns } = recoverManagedRunsAtStartup()
      for (const projectId of projectIdsWithRuns) {
        void markHarnessProjectManagedRunStarted(projectId).catch(() => undefined)
      }
    }
    cleanupLegacySkillEvalRecords()

    // Initialize adoption tracker (side-effect only; never blocks startup)
    try {
      await initializeAdoptionTracker()
    } catch (err) {
      console.warn("[Main] AdoptionTracker init failed (disabled):", err)
    }
    startRegisteredGitHookEventSync()

    // Register IPC handlers
    const chatDocumentUrl = resolveTrustedRendererUrl(
      (!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]) || import.meta.env.VITE_RENDER_URL ||
        pathToFileURL(join(__dirname, "../renderer/index.html")).href
    )
    const getChatWindow = () => trustedChatDocumentWindow(mainWindow, chatDocumentUrl)
    const designServices: { capabilities?: DesignCapabilityService } = {}
    const getDesignCapabilities = () => designServices.capabilities
    registerAgentHandlers(ipcMain, getChatWindow, getDesignCapabilities)
    // A locally built desktop can load the bundled file without a dev server.
    const bundledRendererUrl = pathToFileURL(join(__dirname, "../renderer/index.html")).href
    const configuredRenderer = isDev && process.env["ELECTRON_RENDERER_URL"]
      ? trustedMainRendererUrl
      : import.meta.env.VITE_RENDER_URL
    const trustedTaskContents = () => {
      try {
        if (!mainWindow || mainWindow.isDestroyed()) return null
        const contents = mainWindow.webContents
        return !contents.isDestroyed() && !contents.isCrashed() &&
          isTaskCommitRendererUrl(contents.getURL(), bundledRendererUrl, configuredRenderer) &&
          isTaskCommitRendererUrl(contents.mainFrame?.url, bundledRendererUrl, configuredRenderer)
          ? contents : null
      } catch {
        return null
      }
    }
    approvalDecisionBroker.getDesktopRecipient = trustedTaskContents
    const trustedTaskRenderer = (event: IpcMainInvokeEvent): boolean => {
      const contents = trustedTaskContents()
      return event.sender === contents && event.senderFrame === event.sender.mainFrame
    }
    const canReadThreadHistory = (event: IpcMainInvokeEvent, thread: string) =>
      trustedTaskRenderer(event) && ownsSideHistory(event.sender, thread)
    registerFileRuntime(ipcMain, trustedTaskRenderer)
    registerWorkflowHandlers(ipcMain, canReadThreadHistory)
    const deleteThread = registerThreadHandlers(ipcMain, getDesignCapabilities, canReadThreadHistory, getChatWindow)
    registerBotHandlers(ipcMain, deleteThread, builtinRobotManager, () => mainWindow, getChatWindow)
    registerThreadSearchHandlers(ipcMain)
    registerTurnFileHandlers(
      ipcMain,
      canReadThreadHistory,
      thread => hasActiveAgentRun(thread) || hasPendingApprovalForThread(thread),
      thread => isActiveAgentRunAborting(thread) ? getActiveAgentRunSettlement(thread) : undefined,
      waitForLiveToolResultForPreview,
      trustedTaskRenderer
    )
    onTurnFileCapturesRecovered(() => getChatWindow()?.webContents.send("turnFiles:recovered"))
    registerModelHandlers(ipcMain, getChatWindow, trustedTaskRenderer, getDesignCapabilities,
      (owner, id) => design.capturePreviewPath(owner, id))
    registerWorkspaceFilePreviewHandlers(ipcMain, getChatWindow, canReadThreadHistory)
    registerWorkspaceFilePreviewProtocol()
    registerDesignAssetProtocol()
    registerSkillsHandlers(ipcMain)
    registerMcpHandlers(ipcMain)
    registerScheduledTaskHandlers(ipcMain)
    registerHeartbeatHandlers(ipcMain)
    registerMemoryHandlers(ipcMain)
    registerTaskMmdHandlers(ipcMain)
    registerGitHandlers(invalidateGitPanelHeadCaches)
    registerPluginHandlers(ipcMain)
    registerPluginFileHandlers(ipcMain)
    registerSandboxHandlers(ipcMain)
    registerOptimizerHandlers(ipcMain)
    registerHooksHandlers(ipcMain)
    // Best-effort cleanup of stale hook-log jsonl files. Doesn't block startup.
    void pruneOldHookLogs().catch((e) => console.warn("[Main] pruneOldHookLogs error:", e))
    registerTerminalHandlers(ipcMain)
    registerCodeExecToolsHandlers(ipcMain)
    registerRoutingHandlers(ipcMain)
    registerDashboardHandlers(ipcMain, getChatWindow)
    const design = registerDesignHandlers((window) => window === mainWindow, getChatWindow)
    designServices.capabilities = design.capabilities
    shutdownDesignCanvas = design.shutdownCanvas
    disposeCanvasPluginHandlers = registerCanvasPluginHandlers(ipcMain).dispose
    registerRequirementHandlers(ipcMain, getChatWindow, {
      read: design.readRequirementDesignPage,
      inspect: design.inspectRequirementDesignPage
    }, design.guardRequirementWorkspaceDeletion)
    registerAdoptionTraceHandlers(ipcMain)
    registerFeatureGateHandlers(ipcMain)
    registerNotificationHandlers(ipcMain)
    ipcMain.handle("uiGuides:getState", (_event, config: UiGuideConfig) =>
      getUiGuideState(getDb(), config)
    )
    ipcMain.handle("uiGuides:recordDisplay", (_event, config: UiGuideConfig) =>
      recordUiGuideDisplay(getDb(), config)
    )
    ipcMain.handle("uiGuides:acknowledge", (_event, config: UiGuideConfig) =>
      acknowledgeUiGuide(getDb(), config)
    )
    registerHarnessBoardHandlers(ipcMain, trustedTaskRenderer)
    startKnowledgeBaseManager()
    registerUpdaterHandlers()
    registerLspHandlers(ipcMain)
    registerPathOpenersHandlers(ipcMain)
    prewarmRecentSandboxWorkspaces()
    registerAutoCommitHandlers(ipcMain)
    registerTaskCommitBindingHandlers(ipcMain, trustedTaskRenderer, (threadId) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      const contents = mainWindow.webContents
      if (!contents.isDestroyed() &&
          isTaskCommitRendererUrl(contents.getURL(), bundledRendererUrl, configuredRenderer)) {
        contents.send("taskCommitBinding:changed", threadId)
      }
    })
    registerExpertAgentsHandlers(ipcMain)
    registerTaskCardHandlers(ipcMain)
    registerManagedLinkHandlers(ipcMain)
    registerPetHandlers(ipcMain)
    registerUserInputHandlers(ipcMain)
    registerBuiltinRobotHandlers(ipcMain, trustedTaskRenderer)
    browserService = registerBuiltinBrowserIpc(ipcMain, () => mainWindow, browserCdpPort)

    ipcMain.on(APP_ATTENTION_CHANNEL, (event, payload: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      if (event.sender.id !== mainWindow.webContents.id || !isRendererAppAttentionPayload(payload))
        return
      // Main-process sources own persistent state and keys. Strip renderer keys so
      // a compromised renderer cannot overwrite or resolve an approval/input entry.
      requestAppAttention({ kind: payload.kind, threadId: payload.threadId })
    })

    ipcMain.handle(WINDOW_CLOSE_BEHAVIOR_GET_CHANNEL, (event) => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        throw new Error("Window close settings are only available to the main window")
      }
      return getWindowCloseBehavior()
    })

    ipcMain.handle(WINDOW_CLOSE_BEHAVIOR_SET_CHANNEL, (event, behavior: unknown) => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        throw new Error("Window close settings are only available to the main window")
      }
      if (!isWindowCloseBehavior(behavior)) {
        throw new Error("Invalid window close behavior")
      }
      return saveWindowCloseBehavior(behavior)
    })

    ipcMain.handle(STARTUP_VIEW_GET_CHANNEL, (event) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
        throw new Error("Startup settings are only available to the main window")
      }
      return getStartupView()
    })

    ipcMain.handle(STARTUP_VIEW_SET_CHANNEL, (event, view: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
        throw new Error("Startup settings are only available to the main window")
      }
      return setStartupView(view)
    })

    ipcMain.handle(NEW_THREAD_MODEL_PRIORITY_GET_CHANNEL, (event) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
        throw new Error("New thread settings are only available to the main window")
      }
      return getNewThreadModelPriority()
    })

    ipcMain.handle(NEW_THREAD_MODEL_PRIORITY_SET_CHANNEL, (event, value: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
        throw new Error("New thread settings are only available to the main window")
      }
      return setNewThreadModelPriority(value)
    })

    ipcMain.handle(GIT_CHANGE_NOTICE_GET_CHANNEL, (event) => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        throw new Error("Git change notice settings are only available to the main window")
      }
      return getGitChangeNoticeEnabled()
    })

    ipcMain.handle(GIT_CHANGE_NOTICE_SET_CHANNEL, (event, enabled: unknown) => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        throw new Error("Git change notice settings are only available to the main window")
      }
      if (typeof enabled !== "boolean") throw new Error("Invalid Git change notice setting")
      return setGitChangeNoticeEnabled(enabled)
    })

    ipcMain.handle(MODEL_RETRY_SETTINGS_GET_CHANNEL, (event) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
        throw new Error("Model retry settings are only available to the main window")
      }
      return getStoredModelRetrySettings(true)
    })

    ipcMain.handle(MODEL_RETRY_SETTINGS_SET_CHANNEL, (event, value: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
        throw new Error("Model retry settings are only available to the main window")
      }
      return setStoredModelRetrySettings(value)
    })

    ipcMain.handle("app:set-garbled-guard-enabled", (event, value: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id)
        throw new Error("Agent runtime settings are only available to the main window")
      return configureGarbledGuard(setStoredGarbledGuard(value))
    })

    ipcMain.handle("app:set-repetition-guard-enabled", (event, value: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id)
        throw new Error("Agent runtime settings are only available to the main window")
      return configureRepetitionGuard(setStoredRepetitionGuard(value))
    })

    ipcMain.handle(AGENT_RUNTIME_SETTINGS_GET_CHANNEL, (event): AgentRuntimeSettings => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        throw new Error("Agent runtime settings are only available to the main window")
      }
      return {
        repetitionGuardEnabled: !!getRepetitionGuard(),
        garbledGuardEnabled: !!getGarbledGuard(),
        recursionLimit: getAgentGraphRecursionLimit(),
        toolStrategy: getAgentToolStrategy(),
        decisionFeatures: getDecisionFeatures(),
        workflowWorktreeTimeoutMinutes: getWorkflowWorktreeTimeoutMinutes(),
        workflowWorktreeRemoveTimeoutMinutes: getWorkflowWorktreeRemoveTimeoutMinutes()
      }
    })

    ipcMain.handle(
      AGENT_RUNTIME_RECURSION_LIMIT_SET_CHANNEL,
      (event, value: unknown): AgentRuntimeSettings => {
        if (
          !mainWindow ||
          mainWindow.isDestroyed() ||
          event.sender.id !== mainWindow.webContents.id
        ) {
          throw new Error("Agent runtime settings are only available to the main window")
        }
        if (!isAgentGraphRecursionLimit(value)) {
          throw new Error("Agent graph recursion limit must be an integer between 25 and 100000")
        }
        const persisted = setStoredAgentGraphRecursionLimit(value)
        return {
          recursionLimit: configureAgentGraphRecursionLimit(persisted),
          toolStrategy: getAgentToolStrategy(),
          decisionFeatures: getDecisionFeatures(),
          workflowWorktreeTimeoutMinutes: getWorkflowWorktreeTimeoutMinutes(),
          workflowWorktreeRemoveTimeoutMinutes: getWorkflowWorktreeRemoveTimeoutMinutes()
        }
      }
    )

    ipcMain.handle(
      WORKFLOW_WORKTREE_TIMEOUT_SET_CHANNEL,
      (event, value: unknown): AgentRuntimeSettings => {
        if (
          !mainWindow ||
          mainWindow.isDestroyed() ||
          event.sender.id !== mainWindow.webContents.id
        ) {
          throw new Error("Agent runtime settings are only available to the main window")
        }
        if (!isWorkflowWorktreeTimeoutMinutes(value)) {
          throw new Error("Workflow worktree timeout must be an integer between 1 and 120 minutes")
        }
        const persisted = setStoredWorkflowWorktreeTimeoutMinutes(value)
        return {
          recursionLimit: getAgentGraphRecursionLimit(),
          toolStrategy: getAgentToolStrategy(),
          decisionFeatures: getDecisionFeatures(),
          workflowWorktreeTimeoutMinutes: configureWorkflowWorktreeTimeoutMinutes(persisted),
          workflowWorktreeRemoveTimeoutMinutes: getWorkflowWorktreeRemoveTimeoutMinutes()
        }
      }
    )

    ipcMain.handle(
      WORKFLOW_WORKTREE_REMOVE_TIMEOUT_SET_CHANNEL,
      (event, value: unknown): AgentRuntimeSettings => {
        if (
          !mainWindow ||
          mainWindow.isDestroyed() ||
          event.sender.id !== mainWindow.webContents.id
        ) {
          throw new Error("Agent runtime settings are only available to the main window")
        }
        if (!isWorkflowWorktreeRemoveTimeoutMinutes(value)) {
          throw new Error(
            "Workflow worktree removal timeout must be an integer between 1 and 10 minutes"
          )
        }
        const persisted = setStoredWorkflowWorktreeRemoveTimeoutMinutes(value)
        return {
          recursionLimit: getAgentGraphRecursionLimit(),
          toolStrategy: getAgentToolStrategy(),
          decisionFeatures: getDecisionFeatures(),
          workflowWorktreeTimeoutMinutes: getWorkflowWorktreeTimeoutMinutes(),
          workflowWorktreeRemoveTimeoutMinutes:
            configureWorkflowWorktreeRemoveTimeoutMinutes(persisted)
        }
      }
    )

    ipcMain.handle(DECISION_FEATURES_SET_CHANNEL, (event, value: unknown): AgentRuntimeSettings => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id
      ) {
        throw new Error("Agent runtime settings are only available to the main window")
      }
      if (!isDecisionFeatures(value)) throw new Error("Invalid decision features")
      const persisted = setStoredDecisionFeatures(value)
      return {
        decisionFeatures: configureDecisionFeatures(persisted),
        toolStrategy: getAgentToolStrategy(),
        recursionLimit: getAgentGraphRecursionLimit(),
        workflowWorktreeTimeoutMinutes: getWorkflowWorktreeTimeoutMinutes(),
        workflowWorktreeRemoveTimeoutMinutes: getWorkflowWorktreeRemoveTimeoutMinutes()
      }
    })

    ipcMain.handle(
      AGENT_TOOL_STRATEGY_SET_CHANNEL,
      (event, value: unknown): AgentRuntimeSettings => {
        if (
          !mainWindow ||
          mainWindow.isDestroyed() ||
          event.sender.id !== mainWindow.webContents.id
        ) {
          throw new Error("Agent runtime settings are only available to the main window")
        }
        if (!isAgentToolStrategy(value)) throw new Error("Invalid agent tool strategy")
        const persisted = setStoredAgentToolStrategy(value)
        return {
          toolStrategy: configureAgentToolStrategy(persisted),
          decisionFeatures: getDecisionFeatures(),
          recursionLimit: getAgentGraphRecursionLimit(),
          workflowWorktreeTimeoutMinutes: getWorkflowWorktreeTimeoutMinutes(),
          workflowWorktreeRemoveTimeoutMinutes: getWorkflowWorktreeRemoveTimeoutMinutes()
        }
      }
    )

    ipcMain.on(CLOSE_TO_TRAY_PROMPT_RESPONSE_CHANNEL, (event, payload: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      if (event.sender.id !== mainWindow.webContents.id) return
      if (!isCloseToTrayPromptResponse(payload)) return
      if (!closeToTrayPromptOpen || payload.requestId !== closeToTrayPromptRequestId) return

      const promptWindow = mainWindow
      const promptReason = closeToTrayPromptReason
      const rememberChoiceAllowed = closeToTrayPromptRememberChoiceAllowed
      const needsActiveRunConfirmation = (): boolean =>
        payload.action === "direct-close" &&
        promptReason !== "active-runs" &&
        hasActiveForegroundRuns()

      if (payload.action === "minimize-to-tray" && !isAppTrayAvailable()) {
        clearCloseToTrayPromptState()
        requestWindowCloseChoice(promptWindow, "tray-unavailable")
        return
      }

      // A background task can start while the ordinary close prompt is open.
      // Upgrade to the non-suppressible safety prompt before quitting.
      if (needsActiveRunConfirmation()) {
        clearCloseToTrayPromptState()
        requestWindowCloseChoice(promptWindow, "active-runs")
        return
      }

      let rememberError: unknown = null
      const rememberedBehavior = closePromptActionToBehavior(payload.action)
      if (rememberChoiceAllowed && payload.rememberChoice && rememberedBehavior) {
        try {
          saveWindowCloseBehavior(rememberedBehavior)
        } catch (error) {
          console.warn("[Main] Failed to remember window close behavior:", error)
          rememberError = error
        }
      }

      clearCloseToTrayPromptState()

      const performAction = (): void => {
        if (payload.action === "minimize-to-tray") {
          // The native save-failure warning may outlive the tray. Never hide
          // the only main window after its recovery entry point disappeared.
          if (!isAppTrayAvailable() && !promptWindow.isDestroyed()) {
            requestWindowCloseChoice(promptWindow, "tray-unavailable")
            return
          }
          if (!promptWindow.isDestroyed()) hideMainWindowToTray(promptWindow)
        } else if (payload.action === "direct-close") {
          // The save-failure warning is asynchronous. A task can start while it
          // is open, so repeat the safety check immediately before the real quit.
          if (needsActiveRunConfirmation() && !promptWindow.isDestroyed()) {
            requestWindowCloseChoice(promptWindow, "active-runs")
            return
          }
          // app.quit() 会触发 before-quit → will-quit 事件链，
          // 其中会先中断并等待活跃任务，再执行 fireSessionEndAll，
          // flush()（持久化待写入数据）等清理操作，确保数据安全退出。
          app.quit()
        }
      }

      if (rememberError && !promptWindow.isDestroyed()) {
        void dialog
          .showMessageBox(promptWindow, {
            type: "warning",
            title: "设置未保存",
            message: "无法记住本次关闭窗口的选择",
            detail: "本次操作仍会执行，原关闭窗口设置保持不变。",
            buttons: ["知道了"],
            defaultId: 0,
            noLink: true
          })
          .catch((error) => console.warn("[Main] Failed to show close setting warning:", error))
          .finally(performAction)
        return
      }

      performAction()
    })

    ipcMain.on(MAIN_LOG_TOGGLE_CHANNEL, (event, enabled: unknown) => {
      if (typeof enabled !== "boolean" || !isTrustedMainLogToggleEvent(event, enabled)) return
      mainLogForwardingGate.setFromTrustedRenderer(enabled)
    })

    // Track event handler for client-side telemetry
    ipcMain.handle("track-event", async (_event, payload: unknown) => {
      try {
        if (!isTrackEventPayload(payload)) {
          return { success: false }
        }
        const { eventName, eventCategory, properties } = payload
        trackEvent(eventName, eventCategory, properties)
        return { success: true }
      } catch (error) {
        console.error("[IPC] Failed to track event:", error)
        return { success: false }
      }
    })

    // Register file system handlers
    ipcMain.handle("get-platform", async () => {
      return process.platform
    })

    ipcMain.handle("get-local-ip", async () => {
      return getLocalIP()
    })

    ipcMain.handle("get-version", async () => {
      return app.getVersion()
    })

    ipcMain.handle("app:restart", async () => {
      // Mark the app as quitting first so the main window doesn't collapse into
      // the tray when we intentionally relaunch from the renderer.
      setAppQuitting(true)
      app.relaunch()
      app.quit()
    })

    ipcMain.handle("open-login-window", async () => {
      if (!loginWindow) {
        loginWindow = new BrowserWindow({
          width: 1280,
          height: 800,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: true,
            preload: join(__dirname, "../preload/index.js")
          }
        })
      }
      loginWindow.loadURL(
        `https://oa-auth.paas.${import.meta.env.VITE_LOGIN_PT}.com/auth/sso-login` +
          "?client_id=5221ab160e0145d9b0736c2f8fb84229" +
          "&redirect_uri=" +
          encodeURIComponent(
            `https://cmbdevclawweb.paas.${import.meta.env.VITE_LOGIN_PT}.cn/login.html`
          ) +
          "&response_type=code"
      )
    })

    ipcMain.handle("close-login-window", async () => {
      if (loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.close()
        loginWindow = null
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("notify-login-msg", "login")
      }
    })

    ipcMain.handle("open-login-page", async () => {
      if (mainWindow && !mainWindow.isDestroyed() && !isDev) {
        mainLogForwardingGate.disableForLifecycle()
        mainWindow.loadURL(
          `https://oa-auth.paas.${import.meta.env.VITE_LOGIN_PT}.com/auth/sso-login` +
            "?client_id=5221ab160e0145d9b0736c2f8fb84229" +
            "&redirect_uri=" +
            encodeURIComponent(
              `https://cmbdevclawweb.paas.${import.meta.env.VITE_LOGIN_PT}.cn/login.html`
            ) +
            "&response_type=code"
        )
      }
    })

    ipcMain.handle("close-login-page", async () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadFile(join(__dirname, "../renderer/index.html"))
      }
    })

    // Run post-update self-check before creating windows or starting services.
    // This keeps backup cleanup ahead of renderer startup and lazy child process
    // creation, reducing the chance that fresh app activity races .bak removal.
    const selfCheckResult = await runStartupSelfCheck()

    // Expose result to renderer — renderer polls this on mount to show update toast
    ipcMain.handle("update:get-startup-result", () => selfCheckResult)

    startBuiltinModelAvailabilityRefresh()
    createWindow()
    mainWindowStartupReady = true
    if (harnessConfigAvailable) {
      managedRunScheduler.initialize({
        async start(schedule) {
          if (schedule.botOperationId) {
            const { startScheduledBotFeature } = await import("./bots/feature-command")
            return startScheduledBotFeature(schedule)
          }
          const window = mainWindow
          if (!window || window.isDestroyed()) {
            throw new Error("没有可用的应用主窗口，无法开始托管")
          }
          return managedRunController.start({
            projectId: schedule.projectId,
            featureId: schedule.featureId,
            workspacePath: schedule.workspacePath,
            initialUserMessage: schedule.initialUserMessage,
            existingThreadId: schedule.existingThreadId,
            modelSelection: schedule.modelSelection,
            scheduledStartId: schedule.scheduleId,
            delivery: createBrowserWindowAgentRunDelivery(window)
          })
        },
        changed(event, startedRun) {
          const { schedule } = event
          // Once a run exists its terminal event owns the notification.
          if (!startedRun && schedule?.botOperationId && (schedule.status === "missed" || schedule.status === "failed")) {
            void import("./bots/feature-service")
              .then(({ publishFeatureScheduleFailure }) => publishFeatureScheduleFailure(schedule))
              .catch(error => console.warn("[BotFeatures] 托管预约通知失败", error))
          }
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
              window.webContents.send("harnessBoard:managedRunScheduleChanged", event)
            }
          }
        }
      })
    }
    // An IM turn must not depend on someone having the desktop open, and must
    // not be tied to whichever window happened to be focused when it arrived.
    // The managed delivery broadcasts on the thread-scoped channel the renderer
    // subscribes to for background runs, so an open session renders it live and
    // a closed one simply misses nothing.
    builtinRobotManager.setAgentRunDeliveryResolver(() => createManagedTransportAgentRunDelivery())
    // Wakes summaries deferred while their thread was busy. Without it one
    // parked behind a foreground turn waits for the next hydrate rather than
    // for the moment the thread actually goes idle.
    pendingNotificationScheduler.start()
    setAppAttentionHandler(requestAppAttention)
    await initializeAppTray({
      getMainWindow: () => mainWindow,
      showMainWindow: () => {
        ensureMainWindowVisible()
        applyMacDockIcon()
      }
    })
    // Start scheduled task scheduler and heartbeat service
    await builtinRobotManager.start(app.getVersion())
    startScheduler(harnessConfigAvailable ? (now) => managedRunScheduler.tick(now) : undefined)
    startHeartbeat()
    startHookConfigWatcher()
    startUpdateChecker()
    markFullBackupCleanupReady(selfCheckResult)

    // ── Keep Awake ──
    applyKeepAwake(isKeepAwakeEnabled())

    ipcMain.handle("keepAwake:get", () => isKeepAwakeEnabled())
    ipcMain.handle("keepAwake:set", (_event, enabled: boolean) => {
      applyKeepAwake(enabled)
      setKeepAwakeEnabled(enabled)
    })

    app.on("activate", () => {
      const activatedWindow = ensureMainWindowVisible()
      applyMacDockIcon()
      if (activatedWindow && !activatedWindow.webContents.isLoadingMainFrame()) {
        createPetWindow()
      }
    })
  })

  app.on("window-all-closed", () => {
    console.warn("[Main] window-all-closed", {
      platform: process.platform,
      pet: getPetWindowDebugInfo()
    })
    if (consumePetDismissalWindowAllClosed() && !isAppQuitting()) return
    if (process.platform !== "darwin" || isAppQuitting()) {
      app.quit()
    }
  })

  // Use before-quit (not will-quit) so we can preventDefault, await SessionEnd hooks,
  // then re-issue app.quit(). will-quit fires during teardown — async hook spawns
  // queued there have no guarantee of completing before the process exits.
  let sessionEndDone = false
  let sessionEndInProgress = false
  app.on("before-quit", (event) => {
    const activeSessions = hasActiveSessions()
    const activeTasks = hasActiveForegroundRuns() || hasRunningSideHooks()
    const pendingTraceReports = hasPendingTraceReports()
    console.warn("[Main] before-quit", {
      sessionEndDone,
      sessionEndInProgress,
      hasActiveSessions: activeSessions,
      hasActiveTasks: activeTasks,
      hasPendingTraceReports: pendingTraceReports,
      pet: getPetWindowDebugInfo()
    })
    if (sessionEndDone) {
      setAppQuitting(true)
      return
    }
    if (sessionEndInProgress) {
      // fireSessionEndAll clears its session map before awaiting hooks. A second
      // quit request must not observe the empty map and bypass the in-flight drain.
      event.preventDefault()
      return
    }
    builtinRobotManager.announceAppQuit()
    if (!activeSessions && !activeTasks && !pendingTraceReports) {
      sessionEndDone = true
      setAppQuitting(true)
      return
    }
    event.preventDefault()
    sessionEndInProgress = true
    void (async () => {
      try {
        const shutdownResults = await Promise.allSettled([
          waitBestEffort(stopLocalBotHost(), 5_000),
          shutdownAllAgentTasks(5_000),
          waitBestEffort(waitForSideHooksOnQuit(), 5_000),
          stopSchedulerAndWait(5_000),
          stopHeartbeatAndWait(5_000),
          builtinRobotManager.stop()
        ])
        for (const result of shutdownResults) {
          if (result.status === "rejected") {
            console.warn("[Main] Active task shutdown error:", result.reason)
          }
        }
        await fireSessionEndAll(5_000, (threadId) =>
          makeBroadcastHookResultCallback(`agent:stream:${threadId}`)
        )
      } catch (error) {
        console.warn("[Main] SessionEnd hooks error:", error)
      } finally {
        await flushPendingTraceReports(5_000).catch((error) => {
          console.warn("[Main] Pending trace report flush error:", error)
        })
        disposeAllAgentThreadStates()
        sessionEndDone = true
        sessionEndInProgress = false
        setAppQuitting(true)
        app.quit()
      }
    })()
  })

  let quitting = false
  let quitCleanupDone = false
  app.on("will-quit", (e) => {
    console.warn("[Main] will-quit", {
      quitting,
      quitCleanupDone,
      pet: getPetWindowDebugInfo()
    })
    if (quitCleanupDone) {
      cleanupMarketRuntimeContent()
      // Cleanup already finished during a previous will-quit cycle.
      // Let Electron quit naturally — this gives Chromium time to properly
      // release the CDP debug socket, preventing zombie sockets on Windows.
      return
    }
    if (quitting) {
      // Re-entry: user pressed Cmd+Q again while cleanup is running. Just block.
      e.preventDefault()
      return
    }
    quitting = true
    e.preventDefault()
    setAppAttentionHandler(null)
    disposeAppTray()
    applyKeepAwake(false)
    const disposeBuiltinBrowserAfterAppCleanup = beginBuiltinBrowserAppQuitCleanup(browserService)
    browserService = null
    disposeAllTerminals()
    LocalSandbox.killAll()
    stopScheduler()
    stopHeartbeat()
    stopAllHarnessWatchRefs()
    stopHookConfigWatcher()
    stopAllWatching()
    stopChatProjectReporter()
    stopRegisteredGitHookEventSync()
    stopKnowledgeBaseManager()
    stopBuiltinModelAvailabilityRefresh()
    stopUpdateChecker()
    const cleanup = Promise.all([
      runtimeCache
        .dispose()
        .catch((err) => console.warn("[Main] runtime cache cleanup failed", err)),
      shutdownAdoptionTrackerAfterWrites().catch((err) =>
        console.warn("[Main] shutdownAdoptionTracker error:", err)
      ),
      stopLocalBotHost().catch((error) => console.warn("[Bots] Shutdown failed", error)),
      builtinRobotManager
        .stop()
        .catch((err) => console.warn("[Main] stop built-in robot error:", err)),
      stopAllLsp().catch((err) => console.warn("[Main] stopAllLsp error:", err)),
      closeRuntime().catch((err) => console.warn("[Main] closeRuntime error:", err)),
      closeBrowserProfileImportWorker().catch((err) =>
        console.warn("[Main] close browser profile import worker error:", err)
      ),
      closeThreadSearchWorker(),
      closeDurableMessageSearchWorker(),
      closeThreadMessageHydrationWorker().catch((err) =>
        console.warn("[Main] closeThreadMessageHydrationWorker error:", err)
      ),
      closeCheckpointRuntimeProjectionWorker().catch((err) =>
        console.warn("[Main] closeCheckpointRuntimeProjectionWorker error:", err)
      ),
      closeThreadMetadataHydrationWorker().catch((err) =>
        console.warn("[Main] closeThreadMetadataHydrationWorker error:", err)
      ),
      closeAllWorkspaceFileScans().catch((err) =>
        console.warn("[Main] closeAllWorkspaceFileScans error:", err)
      ),
      closeWorkspaceFilePreviewWorker().catch((err) =>
        console.warn("[Main] closeWorkspaceFilePreviewWorker error:", err)
      ),
      closeFileAttachmentParserWorker().catch((err) =>
        console.warn("[Main] closeFileAttachmentParserWorker error:", err)
      ),
      closeLegacySubagentTranscriptMigrations().catch((err) =>
        console.warn("[Main] closeLegacySubagentTranscriptMigrations error:", err)
      ),
      closeSubagentTranscriptStartupWorker().catch((err) =>
        console.warn("[Main] closeSubagentTranscriptStartupWorker error:", err)
      ),
      closeHarnessAdapterDetailWorker().catch((err) =>
        console.warn("[Main] closeHarnessAdapterDetailWorker error:", err)
      ),
      closeHarnessCatalogWorker().catch((err) =>
        console.warn("[Main] closeHarnessCatalogWorker error:", err)
      ),
      closeHarnessKnowledgePreviewWorker().catch((err) =>
        console.warn("[Main] closeHarnessKnowledgePreviewWorker error:", err)
      ),
      closeHarnessEnterpriseProjectionWorker().catch((err) =>
        console.warn("[Main] closeHarnessEnterpriseProjectionWorker error:", err)
      ),
      closeHarnessJsonCodecWorker().catch((err) =>
        console.warn("[Main] closeHarnessJsonCodecWorker error:", err)
      ),
      closeHarnessWatchRefWorker().catch((err) =>
        console.warn("[Main] closeHarnessWatchRefWorker error:", err)
      ),
      harnessStageWatches.close().catch((err) =>
        console.warn("[Main] closeHarnessStageWatches error:", err)
      ),
      closeDashboardEsWorker().catch((err) =>
        console.warn("[Main] closeDashboardEsWorker error:", err)
      ),
      closeSkillPluginCatalogWorker().catch((err) =>
        console.warn("[Main] closeSkillPluginCatalogWorker error:", err)
      ),
      closeHookCatalogWorker().catch((err) =>
        console.warn("[Main] closeHookCatalogWorker error:", err)
      ),
      closeMemoryCatalogWorker().catch((err) =>
        console.warn("[Main] closeMemoryCatalogWorker error:", err)
      ),
      flushTraceWriteQueue().catch((err) =>
        console.warn("[Main] flushTraceWriteQueue error:", err)
      ),
      Promise.resolve().then(() => closeWorkspaceFilePreviewProtocol()),
      Promise.resolve().then(() => closeDesignAssetProtocol()),
      (async () => {
        await disposeCanvasPluginHandlers()
        await shutdownDesignCanvas()
        await disposeDesignCanvasEditorHost()
      })(),
      flushHookLogs().catch((err) => console.warn("[Main] flushHookLogs error:", err))
    ]).finally(async () => {
      await disposeBuiltinBrowserAfterAppCleanup()
    })

    const CLEANUP_TIMEOUT_MS = 10_000
    const FORCE_FLUSH_GRACE_MS = 2_000
    const HARD_EXIT_TIMEOUT_MS = CLEANUP_TIMEOUT_MS + FORCE_FLUSH_GRACE_MS + 500
    const NATURAL_EXIT_TIMEOUT_MS = 5_000

    let exitStarted = false
    let cancelHardExit: (() => void) | null = null

    const armHardExitDeadline = (timeoutMs: number, reason: string): void => {
      if (cancelHardExit) {
        cancelHardExit()
      }
      cancelHardExit = scheduleHardDeadline(() => {
        console.error(reason)
        flushLogsSync()
        hardExit()
      }, timeoutMs)
    }

    const gracefulExit = (): void => {
      quitCleanupDone = true
      // Give Electron/Chromium a short bounded window to quit naturally so the
      // CDP socket can be released cleanly, but never wait forever here.
      armHardExitDeadline(NATURAL_EXIT_TIMEOUT_MS, "[Main] Natural quit deadline reached")
      app.quit()
    }

    const hardExit = (): void => {
      if (cancelHardExit) {
        cancelHardExit()
        cancelHardExit = null
      }
      app.exit(0)
    }

    const doExit = async (force: boolean): Promise<void> => {
      if (exitStarted) return
      exitStarted = true

      if (force) {
        // Cleanup already exceeded its budget. Give persistence a short bounded
        // grace period, but never let a stalled disk keep the process alive.
        await Promise.all([
          waitBestEffort(flush(), FORCE_FLUSH_GRACE_MS),
          waitBestEffort(flushTraceWriteQueue(), FORCE_FLUSH_GRACE_MS),
          waitBestEffort(flushLogs(), FORCE_FLUSH_GRACE_MS)
        ])
        hardExit()
      } else {
        await flush()
        await flushTraceWriteQueue()
        await flushLogs()
        gracefulExit()
      }
    }

    // Independent hard deadline: even if cleanup finishes just before its timer
    // and the normal async flush then stalls, the process still exits.
    armHardExitDeadline(HARD_EXIT_TIMEOUT_MS, "[Main] Hard exit deadline reached")

    // Give async cleanup up to 10s, then switch to bounded best-effort flushes.
    const forceTimer = setTimeout(() => {
      console.warn("[Main] Cleanup timeout, force quitting")
      void doExit(true)
    }, CLEANUP_TIMEOUT_MS)

    cleanup.finally(() => {
      clearTimeout(forceTimer)
      void doExit(false)
    })
  })
}
