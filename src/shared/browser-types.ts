export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserDeviceViewport {
  width: number
  height: number
  scale: number
}

export interface BrowserDeviceSize {
  width: number
  height: number
}

export interface BrowserRecordingEnvironment {
  sessionId?: BrowserSessionId
  deviceViewport?: BrowserDeviceSize
}

export interface BrowserViewportUpdate {
  sessionId?: BrowserSessionId
  /** Identifies the mounted panel that owns this viewport update. */
  viewportId: string
  revision: number
  bounds: BrowserBounds
  visible: boolean
  metrics: BrowserDeviceViewport | null
}

export type BrowserConsoleLevel = "info" | "warn" | "error" | "debug" | "log"

export interface BrowserConsoleEntry {
  id: string
  timestamp: string
  level: BrowserConsoleLevel
  message: string
  sourceId?: string
  line?: number
}

export interface BrowserConsoleBatch {
  sessionId?: BrowserSessionId
  sessionGeneration?: number
  epoch: number
  count: number
  entries: BrowserConsoleEntry[]
  expanded: boolean
}

export interface BrowserState {
  sessionId: string
  workspacePath?: string | null
  sessionGeneration?: number
  documentGeneration?: number
  url: string
  title: string
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  zoomFactor: number
  visible: boolean
  created: boolean
  busy?: boolean
  consoleEntries: BrowserConsoleEntry[]
  consoleEpoch?: number
  consoleCount?: number
  pendingDeviceViewport?: BrowserDeviceSize
  error?: string
}

/** Legacy Browser Panel session used when callers omit a session ID. */
export const BUILTIN_BROWSER_LOG_PREFIX = "[内置浏览器]"
export const BROWSER_SESSION_ID = "app-browser"
export type BrowserSessionId = string
export const BROWSER_PANEL_REQUEST_CHANNEL = "browser:panel-request"
export const BROWSER_PANEL_CLOSE_REQUEST_CHANNEL = "browser:panel-close-request"
export const BROWSER_SCRIPT_EXECUTION_STATE_CHANNEL = "browser:script-execution-state"
export const BROWSER_SCRIPT_RECORDING_STATE_CHANNEL = "browser:script-recording-state"
export const BROWSER_DOWNLOADS_CHANGED_CHANNEL = "browser:downloads-changed"
export const MAX_BROWSER_SCRIPT_LIBRARY_ENTRIES = 50

export interface BrowserLocatorMetadata {
  target?: string
  role?: string
  label?: string
  placeholder?: string
  testId?: string
  accessibleName?: string
  textContent?: string
  selector?: string
  tagName?: string
  inputType?: string
  isTarget?: boolean
  /**
   * Whether the recorded element is visible at recording time. Native
   * radio/checkbox inputs behind custom-styled labels are often hidden;
   * locators resolving to them fail to click with "element is not visible".
   */
  isVisible?: boolean
  framePath?: string[]
  /**
   * A validated locator chain reported by Playwright MCP, for example
   * `getByRole('button', { name: 'Save' })` or
   * `frameLocator('iframe[name="payment"]').getByPlaceholder('Card number')`.
   */
  playwrightLocator?: string
  textExact?: boolean
  /**
   * The snapshot may identify several elements with the same semantic locator.
   * Keep the occurrence so the generated script stays strict-mode compatible.
   */
  matchCount?: number
  nth?: number
}

export type BrowserNavigationSource = "explicit" | "implicit"

export type BrowserRecordingSource = "script"

interface BrowserRecordedActionBase {
  id: string
  timestamp: string
  source?: BrowserRecordingSource
  threadId?: string
  locator?: BrowserLocatorMetadata
}

export interface BrowserPanelRequest {
  sessionId?: BrowserSessionId
  threadId?: string
  panelWidth?: number
  deviceViewport?: BrowserDeviceSize
  restoreDefaultPanelWidth?: boolean
}

export interface BrowserPanelCloseRequest {
  threadId: string
}

export interface BrowserNavigateOptions {
  sessionId?: BrowserSessionId
  workspacePath?: string | null
}

export interface BrowserAttachOptions extends BrowserNavigateOptions {
  initialUrl?: string | null
  /** The renderer supplies its own welcome screen until a target is needed. */
  deferBlank?: boolean
  visible?: boolean
  /** Replaces the previous mounted panel as the owner of viewport updates. */
  viewportId?: string
}

export interface BrowserScreenshotOptions {
  sessionId?: BrowserSessionId
  fullPage?: boolean
}

export interface BrowserScreenshotResult {
  success: boolean
  dataUrl?: string
  filePath?: string
  copied?: boolean
  error?: string
}

export type BrowserDownloadStatus = "progressing" | "completed" | "cancelled" | "interrupted"

export interface BrowserDownloadRecord {
  id: string
  sessionId?: BrowserSessionId
  fileName: string
  savePath: string
  status: BrowserDownloadStatus
  startedAt: string
  endedAt?: string
}

export interface BrowserDownloadsChangedPayload {
  records: BrowserDownloadRecord[]
  hasUnreadCompleted: boolean
  completedId?: string
}

export type BrowserRecordedAction =
  | (BrowserRecordedActionBase & {
      kind: "navigate"
      url: string
      navigationSource?: BrowserNavigationSource
    })
  | (BrowserRecordedActionBase & {
      kind: "click"
      target?: string
      doubleClick: boolean
      /** 由 codegen recorder 记录的 check/uncheck 语义（点击 checkbox/radio 本体时产生）。 */
      toggle?: "check" | "uncheck"
    })
  | (BrowserRecordedActionBase & {
      kind: "fill"
      target?: string
      value: string
      sensitive: boolean
    })
  | (BrowserRecordedActionBase & {
      kind: "selectOption"
      target?: string
      values: string[]
    })
  | (BrowserRecordedActionBase & {
      kind: "fileUpload"
      paths: string[]
    })
  | (BrowserRecordedActionBase & {
      kind: "press"
      key: string
      target?: string
    })

export type BrowserRecordingStatus = "idle" | "recording" | "paused" | "completed"

export interface ScriptRecordingStartOptions {
  sessionId?: BrowserSessionId
  /** The task that started the script recording session. */
  threadId?: string
  /** Seed the generated script with the current page when available. */
  currentUrl?: string | null
  /** Seed the recording from an existing Playwright script. */
  seedScript?: string | null
  /** Continue recording from an existing browser script file. */
  libraryFileName?: string | null
  libraryDisplayName?: string | null
  deviceViewport?: BrowserDeviceSize
}

export interface BrowserRecordingSession {
  id?: string
  sessionId?: BrowserSessionId
  source: BrowserRecordingSource
  status: BrowserRecordingStatus
  threadId?: string
  startedAt?: string
  stoppedAt?: string
  scriptPrefix?: string
  scriptPrefixActionCount?: number
  libraryFileName?: string
  libraryDisplayName?: string
  deviceViewport?: BrowserDeviceSize
  variableActionIds?: string[]
  variableActionNames?: Record<string, string>
  actions: BrowserRecordedAction[]
  script: string
}

export interface BrowserScriptLibraryEntry {
  createdAt: string
  description: string
  displayName: string
  fileName: string
  hasVariables?: boolean
  deviceViewport?: BrowserDeviceSize
  isEdited?: boolean
  recordingSource: BrowserRecordingSource
  threadId: string
  workspacePath: string
}

export interface BrowserScriptLibraryListOptions {
  /** Skip reading script bodies when only manifest metadata is needed. */
  includeVariableInfo?: boolean
  workspacePath?: string | null
}

export interface BrowserScriptLibraryDeleteInput {
  fileName: string
}

export interface BrowserScriptLibraryUpdateInput {
  fileName: string
  script: string
  displayName?: string | null
  isEdited?: boolean
}

export interface BrowserRecordingDraftUpdateInput {
  script: string
}

export interface BrowserScriptLibraryReadInput {
  fileName: string
}

export type BrowserScriptExecutionStatus = "idle" | "running" | "completed" | "error" | "cancelled"

export interface BrowserScriptExecutionState {
  status: BrowserScriptExecutionStatus
  sessionId?: BrowserSessionId
  fileName?: string
  label?: string
  threadId?: string | null
  startedAt?: string
  endedAt?: string
  error?: string
  progressPercent?: number
  completedSteps?: number
  totalSteps?: number
}

export interface BrowserScriptLibrarySaveInput {
  description?: string | null
  displayName: string
  isEdited?: boolean
  recordingSource: BrowserRecordingSource
  script: string
  threadId?: string | null
  workspacePath: string
}

export interface BrowserScriptExecutionInput {
  script: string
  sessionId?: BrowserSessionId
  fileName?: string | null
  label?: string | null
  threadId?: string | null
  workspacePath?: string | null
  variableValues?: Record<string, string | string[]>
}

export interface BrowserCdpConfig {
  enabled: boolean
  profileImportEnabled: boolean
}

export type BrowserProfileImportSource = "chrome"

export interface BrowserProfileImportProfile {
  cookieStoreExists: boolean
  profileDirectory: string
  profileName?: string
  selected: boolean
}

export interface BrowserProfileImportPreview {
  error?: string
  profiles: BrowserProfileImportProfile[]
  sourceBrowser: BrowserProfileImportSource
  sourceUserDataDirectory?: string
}

export interface BrowserProfileImportOptions {
  autoImport?: boolean
  importCookies?: boolean
  profileDirectory?: string
  sourceBrowser: BrowserProfileImportSource
}

export type BrowserProfileImportSkipReason =
  | "browser_rejected"
  | "encrypted"
  | "invalid"
  | "partitioned"
  | "too_large"

export interface BrowserProfileImportSkippedWebsite {
  domain: string
  reasons: BrowserProfileImportSkipReason[]
  skippedCookies: number
  url: string
}

export interface BrowserProfileImportResult {
  cancelled?: boolean
  error?: string
  errorCode?: import("./browser-cookie-bridge").BrowserCookieBridgeErrorCode
  extensionId?: string
  importMethod?: "extension" | "profile"
  importedCookies: number
  importedLocalStorage: number
  profileDirectory?: string
  skippedCookies: number
  skippedLocalStorage: number
  skippedWebsites?: BrowserProfileImportSkippedWebsite[]
  sourceBrowser: BrowserProfileImportSource
  success: boolean
  warning?: string
}

export type BrowserRuntime = "official"
export type BrowserBackend = "iab" | "chrome"
export type BrowserBootstrapState = "idle" | "bootstrapping" | "ready" | "failed"

export interface BrowserToolState {
  runtime: BrowserRuntime
  bootstrapState: BrowserBootstrapState
  backend?: BrowserBackend
  browserId?: string
  currentUrl?: string
  title?: string
  openTabIds?: string[]
  selectedTabId?: string
  screenshotUrl?: string
  error?: string
}
