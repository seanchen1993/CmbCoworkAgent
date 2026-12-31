import { ElectronPageScope, electronPageTargetId } from "../cdp/electron-page-scope"
import {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  nativeImage,
  shell,
  session as electronSession,
  WebContentsView,
  type CookiesSetDetails,
  type Rectangle,
  type Session,
  type WebContents
} from "electron"
import { existsSync } from "fs"
import { writeFile } from "node:fs/promises"
import { basename, extname, isAbsolute, join, posix, relative, resolve, win32 } from "path"
import { pathToFileURL } from "url"
import {
  BUILTIN_BROWSER_LOG_PREFIX,
  BROWSER_PANEL_CLOSE_REQUEST_CHANNEL,
  BROWSER_PANEL_REQUEST_CHANNEL,
  BROWSER_DOWNLOADS_CHANGED_CHANNEL,
  BROWSER_SESSION_ID
} from "../../../shared/browser-types"
import {
  getScriptRecording,
  installScriptRecorderForFrameById,
  installScriptRecorderForSubtree,
  markNextScriptNavigationExplicit,
  recordScriptRecorderConsoleMessage,
  recordScriptNavigation
} from "../record/script-record/script-recording-service"
import type {
  BrowserAttachOptions,
  BrowserBounds,
  BrowserConsoleEntry,
  BrowserConsoleLevel,
  BrowserDownloadRecord,
  BrowserDownloadsChangedPayload,
  BrowserDeviceSize,
  BrowserDeviceViewport,
  BrowserNavigateOptions,
  BrowserPanelCloseRequest,
  BrowserProfileImportSkipReason,
  BrowserProfileImportSkippedWebsite,
  BrowserScreenshotOptions,
  BrowserScreenshotResult,
  BrowserState,
  BrowserViewportUpdate
} from "../../../shared/browser-types"
import type {
  BrowserSessionCookie,
  BrowserSessionData,
  BrowserSessionImportCounts
} from "./browser-session-data"
import { getBuiltinBrowserSession } from "./browser-profile-session"
import { captureFullPagePng } from "./capture-web-page"
import { readWpsDocumentText } from "./wps-document"
import { browserResources } from "./browser-resources"
import { canParkWorkbenchPage, restorableBrowserUrl } from "./page-retention"

const MAX_BROWSER_CONSOLE_ENTRIES = 200
const MAX_BROWSER_CONSOLE_MESSAGE_CHARS = 4_000
const MAX_BROWSER_SCREENSHOT_PIXELS = 32_000_000
const MIN_BROWSER_ZOOM_FACTOR = 0.25
const MAX_BROWSER_ZOOM_FACTOR = 5
const BROWSER_SERVICE_LOG_PREFIX = `${BUILTIN_BROWSER_LOG_PREFIX}[BrowserService]`
const MAX_EXTRACTED_IFRAME_LINKS = 100
// Opening and laying out BrowserPanel can take noticeably longer on Windows,
// especially on the first replay while Electron is creating the target. Keep
// this handshake long enough for the renderer's stabilized viewport syncs.
const VIEWPORT_SYNC_TIMEOUT_MS = 10_000
const configuredDownloadSessions = new WeakSet<Session>()

/**
 * Device preview scale is a renderer layout detail, not part of the recorded
 * viewport. Width and height are the replay contract; the renderer computes the
 * scale from the space available in the current panel.
 */
export function deviceViewportMatchesRequested(
  current: BrowserDeviceViewport | null | undefined,
  requested: BrowserDeviceSize | null | undefined
): boolean {
  if (!current || !requested) return current === requested
  return current.width === requested.width && current.height === requested.height
}

function safeDownloadFileName(fileName: string): string {
  const leafName = basename(win32.basename(fileName.trim()))
  const sanitized = Array.from(leafName, char =>
    char.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(char) ? "_" : char
  ).join("").replace(/[ .]+$/gu, "")
  if (!sanitized || sanitized === "." || sanitized === "..") return "download"

  const extension = extname(sanitized)
  const stem = extension ? sanitized.slice(0, -extension.length) : sanitized
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(stem) ? `_${sanitized}` : sanitized
}

export function resolveAvailableBrowserDownloadPath(
  downloadsDirectory: string,
  fileName: string,
  isPathTaken: (path: string) => boolean = existsSync
): string {
  const safeFileName = safeDownloadFileName(fileName)
  const extension = extname(safeFileName)
  const stem = extension ? safeFileName.slice(0, -extension.length) : safeFileName
  let candidate = join(downloadsDirectory, safeFileName)
  let suffix = 1
  while (isPathTaken(candidate)) {
    candidate = join(downloadsDirectory, `${stem} (${suffix})${extension}`)
    suffix += 1
  }
  return candidate
}

function configureAutomaticBrowserDownloads(
  browserSession: Session,
  onDownloadChanged: (record: BrowserDownloadRecord, completed: boolean) => void
): void {
  if (configuredDownloadSessions.has(browserSession)) return
  configuredDownloadSessions.add(browserSession)
  const activePaths = new Set<string>()

  browserSession.on("will-download", (event, item) => {
    if (event.defaultPrevented) return
    const savePath = resolveAvailableBrowserDownloadPath(
      app.getPath("downloads"),
      item.getFilename(),
      (candidate) => existsSync(candidate) || activePaths.has(candidate)
    )
    activePaths.add(savePath)
    item.setSavePath(savePath)
    const record: BrowserDownloadRecord = {
      id: `browser-download-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      fileName: item.getFilename(),
      savePath,
      status: "progressing",
      startedAt: new Date().toISOString()
    }
    onDownloadChanged(record, false)
    item.once("done", (_doneEvent, state) => {
      activePaths.delete(savePath)
      record.status = state
      record.endedAt = new Date().toISOString()
      onDownloadChanged(record, state === "completed")
      if (state === "completed") {
        console.log(`${BROWSER_SERVICE_LOG_PREFIX} Download saved to ${savePath}.`)
      } else {
        console.warn(`${BROWSER_SERVICE_LOG_PREFIX} Download ${state}: ${savePath}.`)
      }
    })
  })
}

function buildIframeExtractionScript(options: {
  textOffset: number
  maxTextChars: number
  linkOffset: number
}): string {
  const { textOffset, maxTextChars, linkOffset } = options
  return `(() => {
    const fullText = ${linkOffset === 0 ? `(document.body?.innerText || "").replace(/\\s+\\n/g, "\\n").trim()` : `""`}
    const allLinks = ${
      textOffset === 0
        ? `Array.from(document.querySelectorAll("a[href]"), (node) => ({
      text: (node.innerText || node.getAttribute("aria-label") || "").trim(),
      href: node.href,
      visible: node.getClientRects().length > 0
    })).filter((item) => item.visible && item.text && item.href).map(({ text, href }) => ({ text, href }))`
        : "[]"
    }
    return {
      text: ${linkOffset === 0 ? `fullText.slice(${textOffset}, ${textOffset + maxTextChars})` : "undefined"},
      textLength: fullText.length,
      links: ${textOffset === 0 ? `allLinks.slice(${linkOffset}, ${linkOffset + MAX_EXTRACTED_IFRAME_LINKS})` : "undefined"},
      linkCount: allLinks.length
    }
  })()`
}

interface BrowserIframeInformation {
  index: number
  url: string
  depth: number
  text?: string
  links?: Array<{ text: string; href: string }>
  linksTruncated?: boolean
  nextLinkOffset?: number
  truncated?: boolean
  nextTextOffset?: number
  error?: string
}

interface BrowserSession {
  id: string
  isAttached: boolean
  view: WebContentsView
  targetReady: Promise<void>
  viewportSource: "unmeasured" | "automation" | "panel"
  workspacePath: string | null
  consoleEntries: BrowserConsoleEntry[]
  nextConsoleEntryId: number
  consoleEpoch: number
  lastSentConsoleId: number
  consoleTimer?: ReturnType<typeof setTimeout>
  idleTimer?: ReturnType<typeof setTimeout>
  unwatch?: () => void
  idleSince?: number
  checking?: boolean
  lastGet?: string
  unsafeHistory?: boolean
  restoring?: boolean
  viewportRevision: number
  viewportId: string | null
  userZoomFactor: number
  deviceScaleFactor: number
  deviceViewport: BrowserDeviceViewport | null
  documentHttpStatus?: number
  documentGeneration: number
  error?: string
}

function normalizeBounds(bounds: BrowserBounds): Rectangle {
  return {
    x: Math.max(0, Math.round(bounds.x)),
    y: Math.max(0, Math.round(bounds.y)),
    width: Math.max(0, Math.round(bounds.width)),
    height: Math.max(0, Math.round(bounds.height))
  }
}

function rectanglesEqual(a: Rectangle, b: Rectangle): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function normalizeZoomFactor(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(MAX_BROWSER_ZOOM_FACTOR, Math.max(MIN_BROWSER_ZOOM_FACTOR, value))
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbortedNavigationError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const candidate = error as { code?: unknown; errno?: unknown }
    if (candidate.code === "ERR_ABORTED" || candidate.errno === -3) return true
  }
  return /\bERR_ABORTED\b/u.test(formatError(error))
}

function sameSiteForElectron(
  value: BrowserSessionCookie["sameSite"]
): CookiesSetDetails["sameSite"] {
  switch ((value ?? "").toLowerCase()) {
    case "strict":
      return "strict"
    case "none":
    case "no_restriction":
      return "no_restriction"
    case "unspecified":
      return "unspecified"
    case "lax":
    default:
      return "lax"
  }
}

function browserProfileCookieDetails(cookie: BrowserSessionCookie): CookiesSetDetails | null {
  if (!cookie.name || typeof cookie.value !== "string") return null

  const domain = typeof cookie.domain === "string" ? cookie.domain.trim() : ""
  const hostname = domain.replace(/^\./, "")
  if (!hostname) return null

  const normalizedPath = typeof cookie.path === "string" && cookie.path.trim() ? cookie.path : "/"
  const path = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`
  const protocol = cookie.secure ? "https:" : "http:"
  const rootUrl = `${protocol}//${hostname}/`
  try {
    new URL(rootUrl)
  } catch {
    return null
  }

  const details: CookiesSetDetails = {
    url: rootUrl,
    name: cookie.name,
    value: cookie.value,
    path
  }

  if (domain.startsWith(".")) {
    details.domain = domain
  }
  if (typeof cookie.expires === "number" && Number.isFinite(cookie.expires) && cookie.expires > 0) {
    details.expirationDate = cookie.expires
  }
  if (cookie.httpOnly === true) details.httpOnly = true
  if (cookie.secure === true) details.secure = true
  if (cookie.sameSite) details.sameSite = sameSiteForElectron(cookie.sameSite)

  return details
}

function normalizeCookieDomain(domain: string | undefined): string {
  const value = domain?.trim().replace(/^\./, "").toLowerCase()
  return value || "(unknown)"
}

function addSkippedWebsite(
  skippedWebsites: Map<string, BrowserProfileImportSkippedWebsite>,
  cookie: BrowserSessionCookie,
  reason: BrowserProfileImportSkipReason
): void {
  const normalizedDomain = normalizeCookieDomain(cookie.domain)
  const url =
    normalizedDomain === "(unknown)"
      ? ""
      : `${cookie.secure ? "https" : "http"}://${normalizedDomain}/`
  const current =
    skippedWebsites.get(normalizedDomain) ??
    ({
      domain: normalizedDomain,
      reasons: [],
      skippedCookies: 0,
      url
    } satisfies BrowserProfileImportSkippedWebsite)
  current.skippedCookies += 1
  if (!current.reasons.includes(reason)) current.reasons.push(reason)
  skippedWebsites.set(normalizedDomain, current)
}

function sortedSkippedWebsites(
  skippedWebsites: Map<string, BrowserProfileImportSkippedWebsite>
): BrowserProfileImportSkippedWebsite[] {
  return Array.from(skippedWebsites.values()).sort(
    (left, right) =>
      right.skippedCookies - left.skippedCookies || left.domain.localeCompare(right.domain)
  )
}

async function runCookieImportPool(
  cookies: BrowserSessionCookie[],
  importOneCookie: (cookie: BrowserSessionCookie) => Promise<void>,
  concurrency = 24
): Promise<void> {
  let nextIndex = 0
  const workerCount = Math.min(concurrency, cookies.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < cookies.length) {
        const cookie = cookies[nextIndex]
        nextIndex += 1
        await importOneCookie(cookie)
      }
    })
  )
}

type PathApi = typeof posix

function usesWindowsPaths(...paths: Array<string | null | undefined>): boolean {
  return paths.some((value) => typeof value === "string" && /^[a-zA-Z]:[\\/]/.test(value.trim()))
}

function getPathApi(...paths: Array<string | null | undefined>): PathApi {
  return usesWindowsPaths(...paths) ? win32 : posix
}

function filesystemPathToFileUrl(filePath: string): string {
  if (usesWindowsPaths(filePath)) {
    const url = new URL("file:///")
    url.pathname = `/${win32.resolve(filePath).replace(/\\/g, "/")}`
    return url.toString()
  }
  return pathToFileURL(resolve(filePath)).toString()
}

function isAbsoluteFilesystemPath(value: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|\/)/.test(value)
}

function normalizeUrlInput(input: string, workspacePath: string | null): string {
  const value = input.trim()
  if (!value) return "about:blank"
  if (value === "about:blank") return value

  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(value)) {
    return `http://${value}`
  }

  if (/^https?:\/\//i.test(value) || /^file:\/\//i.test(value)) {
    return value
  }

  if (workspacePath && value.startsWith("/") && !existsSync(value)) {
    const candidate = getPathApi(workspacePath, value).resolve(
      workspacePath,
      value.replace(/^\/+/, "")
    )
    if (existsSync(candidate)) {
      return filesystemPathToFileUrl(candidate)
    }
  }

  if (isAbsoluteFilesystemPath(value)) {
    return filesystemPathToFileUrl(value)
  }

  if (workspacePath) {
    const candidate = getPathApi(workspacePath, value).resolve(workspacePath, value)
    if (existsSync(candidate)) {
      return filesystemPathToFileUrl(candidate)
    }
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    return value
  }

  return `https://${value}`
}

export function shouldReloadAfterProfileImport(currentUrl: string): boolean {
  const value = currentUrl.trim()
  return Boolean(value && value !== "about:blank")
}

function getUrlPermissionError(url: string, workspacePath: string | null): string | null {
  void workspacePath
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return "URL 格式无效"
  }

  if (parsed.protocol === "about:" && parsed.href === "about:blank") return null
  if (parsed.protocol === "http:" || parsed.protocol === "https:") return null
  if (parsed.protocol === "file:") return null

  return `不允许加载 ${parsed.protocol} 协议`
}

function getBrowserConsoleLevel(level: number): BrowserConsoleLevel {
  switch (level) {
    case 0:
      return "info"
    case 1:
      return "warn"
    case 2:
      return "error"
    case 3:
      return "debug"
    default:
      return "log"
  }
}

function truncateBrowserConsoleMessage(message: string): string {
  if (message.length <= MAX_BROWSER_CONSOLE_MESSAGE_CHARS) return message
  return `${message.slice(0, MAX_BROWSER_CONSOLE_MESSAGE_CHARS)}\n[message truncated]`
}

function appendBrowserConsoleEntry(
  entries: BrowserConsoleEntry[],
  entry: BrowserConsoleEntry
): BrowserConsoleEntry[] {
  // The service owns this buffer. Only copies leave it via getState or a batch.
  if (entries.length === MAX_BROWSER_CONSOLE_ENTRIES) entries.shift()
  entries.push(entry)
  return entries
}

async function initializeBrowserTarget(
  webContents: Pick<WebContents, "getURL" | "loadURL">
): Promise<void> {
  if (webContents.getURL()) return
  await webContents.loadURL("about:blank")
}

function getChannel(sessionId: string): string {
  return `browser:state:${sessionId}`
}

interface ParkedView {
  options: Pick<BrowserAttachOptions, "workspacePath" | "viewportId">
  state: BrowserState
  history?: Electron.RestoreOptions
  viewport?: BrowserViewportUpdate
  bounds?: BrowserBounds
}

export class BrowserService {
  private readonly profileImportListeners = new Set<() => Promise<void>>()

  /** Internal consumers only; no Cookie values are exposed through renderer or model tools. */
  onProfileImported(listener: () => Promise<void>): () => void {
    this.profileImportListeners.add(listener)
    return () => this.profileImportListeners.delete(listener)
  }

  readProfileCookies() {
    return getBuiltinBrowserSession().cookies.get({})
  }

  private automationScope?: ElectronPageScope
  private readonly automationWindows = new Set<BaseWindow>()
  private activeSession: BrowserSession | null = null
  private documentGeneration = 0
  private pendingDeviceViewport: BrowserDeviceSize | undefined
  private readonly downloadRecords: BrowserDownloadRecord[] = []
  // The visible history is bounded. A long download can outlive its history row.
  private readonly activeDownloads = new Set<string>()
  private hasUnreadCompletedDownload = false

  private parked?: ParkedView
  private activity = 0
  private consoleEpoch = 0
  private consoleExpanded = false

  constructor(
    private readonly getMainWindow: () => BrowserWindow | null,
    private readonly replaying: () => boolean = () => false,
    private readonly idleMs = 15 * 60_000
  ) {}

  beginAutomation(): () => void {
    this.activity++
    if (this.activeSession) this.cancelIdle(this.activeSession)
    let finished = false
    return () => {
      if (finished) return
      finished = true
      this.activity--
      if (!this.activity && this.activeSession) this.scheduleIdle(this.activeSession)
    }
  }

  private busy(): boolean {
    const status = getScriptRecording().status
    return !!(this.activity || this.automationWindows.size || this.pendingDeviceViewport ||
      this.replaying() || status === "recording" || status === "paused" ||
      this.activeDownloads.size)
  }

  canReleaseAutomation(): boolean {
    const current = this.getWebContents()
    return !this.busy() && (!current || (!current.isLoading() && current.getURL() === "about:blank" &&
      !current.navigationHistory.canGoBack() && !current.navigationHistory.canGoForward()))
  }

  private cancelIdle(session: BrowserSession): void {
    clearTimeout(session.idleTimer)
    session.idleTimer = undefined
    session.idleSince = undefined
    session.unwatch?.()
    session.unwatch = undefined
  }

  private scheduleIdle(session: BrowserSession): void {
    if (session !== this.activeSession || this.activity || session.view.getVisible() || session.idleTimer) return
    session.idleSince = Date.now()
    session.unwatch = browserResources.watch("hidden", async pressure => {
      if (session.idleSince === undefined || Date.now() - session.idleSince < (pressure === "critical" ? 60_000 : 180_000)) return
      await this.parkPage(session)
    })
    session.idleTimer = setTimeout(() => {
      void this.parkPage(session).catch(() => {}).finally(() => {
        if (this.activeSession === session && session.idleTimer === timer) {
          this.cancelIdle(session)
          this.scheduleIdle(session)
        }
      })
    }, this.idleMs)
    const timer = session.idleTimer
    timer.unref?.()
  }

  private async parkPage(session: BrowserSession): Promise<void> {
    const contents = session.view.webContents
    const timer = session.idleTimer
    const safe = () => this.activeSession === session && timer && session.idleTimer === timer &&
      !session.view.getVisible() && !this.busy() && !session.error && !session.unsafeHistory &&
      !contents.isDestroyed() && !contents.isLoading() && !contents.isCurrentlyAudible() &&
      !contents.isDevToolsOpened() && !contents.isBeingCaptured() && !session.restoring
    if (session.checking || !safe()) return
    const url = contents.getURL()
    if (url !== "about:blank" && (session.lastGet !== url || !restorableBrowserUrl(url))) return
    session.checking = true
    try {
      if (!await canParkWorkbenchPage(contents) || !safe() || contents.getURL() !== url) return
      const history = contents.navigationHistory
      const entries = history.getAllEntries().map(({ url, title }) => ({ url, title }))
      if (entries.some(entry => entry.url !== "about:blank" && !restorableBrowserUrl(entry.url))) return
      const index = history.getActiveIndex()
      if (entries[index]?.url !== url) return
      const bounds = session.view.getBounds()
      const parked: ParkedView = {
        options: { workspacePath: session.workspacePath, viewportId: session.viewportId ?? undefined },
        state: this.getState(),
        history: entries.length > 1 || url !== "about:blank" ? { entries, index } : undefined,
        bounds,
        viewport: session.viewportId ? {
          viewportId: session.viewportId, revision: session.viewportRevision,
          visible: false, bounds, metrics: session.deviceViewport
        } : undefined
      }
      // Chromium can veto the close. Publish the locator only once destruction is real.
      const cancelled = () => {
        contents.off("destroyed", closed)
        session.unsafeHistory = true
        this.cancelIdle(session)
      }
      const closed = () => {
        contents.off("will-prevent-unload", cancelled)
        if (this.activeSession === session) this.parked = parked
      }
      contents.once("will-prevent-unload", cancelled)
      contents.prependOnceListener("destroyed", closed)
      try {
        contents.close({ waitForBeforeUnload: true })
      } catch (error) {
        contents.off("will-prevent-unload", cancelled)
        contents.off("destroyed", closed)
        throw error
      }
    } finally {
      session.checking = false
    }
  }

  getDownloads(): BrowserDownloadsChangedPayload {
    return {
      records: this.downloadRecords.map((record) => ({ ...record })),
      hasUnreadCompleted: this.hasUnreadCompletedDownload
    }
  }

  markDownloadsRead(): BrowserDownloadsChangedPayload {
    this.hasUnreadCompletedDownload = false
    return this.getDownloads()
  }

  restoreDownloads(snapshot: BrowserDownloadsChangedPayload): BrowserDownloadsChangedPayload {
    const downloadsDirectory = resolve(this.getDownloadDirectory())
    const restored = Array.isArray(snapshot.records)
      ? snapshot.records.flatMap((candidate) => {
          if (!candidate || typeof candidate !== "object") return []
          const savePath = resolve(String(candidate.savePath ?? ""))
          const relativePath = relative(downloadsDirectory, savePath)
          if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) return []
          const status =
            candidate.status === "completed" ||
            candidate.status === "cancelled" ||
            candidate.status === "interrupted"
              ? candidate.status
              : "interrupted"
          return [
            {
              id: String(candidate.id || `browser-download-restored-${Date.now()}`),
              fileName: safeDownloadFileName(String(candidate.fileName || basename(savePath))),
              savePath,
              status,
              startedAt: String(candidate.startedAt || new Date().toISOString()),
              endedAt: candidate.endedAt ? String(candidate.endedAt) : undefined
            } satisfies BrowserDownloadRecord
          ]
        })
      : []
    const currentIds = new Set(this.downloadRecords.map((record) => record.id))
    const merged = [
      ...this.downloadRecords,
      ...restored.filter((record) => !currentIds.has(record.id))
    ].slice(0, 100)
    this.downloadRecords.splice(0, this.downloadRecords.length, ...merged)
    this.hasUnreadCompletedDownload ||= snapshot.hasUnreadCompleted === true
    return this.getDownloads()
  }

  getDownloadDirectory(): string {
    return app.getPath("downloads")
  }

  async openDownloadDirectory(): Promise<boolean> {
    return (await shell.openPath(this.getDownloadDirectory())) === ""
  }

  showDownloadInFolder(downloadId: string): boolean {
    const record = this.downloadRecords.find((candidate) => candidate.id === downloadId)
    if (!record) return false
    shell.showItemInFolder(record.savePath)
    return true
  }

  private updateDownload(record: BrowserDownloadRecord, completed: boolean): void {
    if (record.status === "progressing") this.activeDownloads.add(record.id)
    else this.activeDownloads.delete(record.id)
    const index = this.downloadRecords.findIndex((candidate) => candidate.id === record.id)
    if (index >= 0) this.downloadRecords[index] = { ...record }
    else this.downloadRecords.unshift({ ...record })
    if (this.downloadRecords.length > 100) this.downloadRecords.length = 100
    if (completed) this.hasUnreadCompletedDownload = true
    const window = this.getMainWindow()
    if (!window || window.isDestroyed()) return
    window.webContents.send(BROWSER_DOWNLOADS_CHANGED_CHANNEL, {
      ...this.getDownloads(),
      completedId: completed ? record.id : undefined
    })
  }

  setConsoleExpanded(viewportId: string, expanded: boolean): BrowserState {
    if ((this.activeSession?.viewportId ?? this.parked?.options.viewportId) === viewportId) {
      this.consoleExpanded = expanded
    }
    return this.getState()
  }

  private scheduleConsole(session: BrowserSession): void {
    if (session.consoleTimer || !session.view.getVisible()) return
    session.consoleTimer = setTimeout(() => {
      session.consoleTimer = undefined
      if (session !== this.activeSession || !session.view.getVisible()) return
      const count = session.consoleEntries.length
      const pending = Math.min(count, session.nextConsoleEntryId - 1 - session.lastSentConsoleId)
      if (!pending) return
      session.lastSentConsoleId = session.nextConsoleEntryId - 1
      const window = this.getMainWindow()
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
      window.webContents.send("browser:consoleBatch", {
        epoch: session.consoleEpoch,
        count,
        expanded: this.consoleExpanded,
        entries: session.consoleEntries.slice(this.consoleExpanded ? -pending : -1)
      })
    }, 120)
    session.consoleTimer.unref?.()
  }

  private resetConsole(session: BrowserSession): void {
    clearTimeout(session.consoleTimer)
    session.consoleTimer = undefined
    session.consoleEntries = []
    session.consoleEpoch = ++this.consoleEpoch
    session.lastSentConsoleId = session.nextConsoleEntryId - 1
  }

  appendConsoleEntry(input: {
    level: BrowserConsoleLevel
    message: string
    sourceId?: string
  }): BrowserState {
    const session = this.getActiveSession()
    if (!session) {
      // Profile imports can finish while the renderer is still on its welcome screen.
      if (this.parked && !this.parked.history) {
        const state = this.parked.state
        const entry = {
          ...input, message: truncateBrowserConsoleMessage(input.message),
          id: "welcome:" + ++this.consoleEpoch, timestamp: new Date().toISOString()
        }
        state.consoleEntries = appendBrowserConsoleEntry(state.consoleEntries.slice(), entry)
        state.consoleCount = state.consoleEntries.length
        state.consoleEpoch = this.consoleEpoch
        this.emitState()
      }
      return this.getState()
    }
    session.consoleEntries = appendBrowserConsoleEntry(session.consoleEntries, {
      id: `${session.id}:${session.nextConsoleEntryId++}`,
      timestamp: new Date().toISOString(),
      level: input.level,
      message: truncateBrowserConsoleMessage(input.message),
      sourceId: input.sourceId
    })
    this.scheduleConsole(session)
    return this.getState()
  }

  attach(options: BrowserAttachOptions = {}): BrowserState {
    const sessionId = BROWSER_SESSION_ID
    const window = this.getUsableWindow()

    const existingSession = this.getActiveSession()
    const parked = this.parked
    if (options.viewportId && options.viewportId !== (existingSession?.viewportId ?? parked?.options.viewportId)) {
      this.consoleExpanded = false
    }
    if (!existingSession && options.deferBlank && !options.initialUrl &&
        !this.pendingDeviceViewport && options.visible === false) {
      const state = { ...this.getState(), created: true }
      const sameOwner = parked?.options.viewportId === options.viewportId
      this.parked = {
        history: parked?.history,
        viewport: sameOwner ? parked?.viewport : undefined,
        bounds: sameOwner ? parked?.bounds : undefined,
        // Deferral applies only to this attachment. A later visible viewport
        // needs a real target, even if the panel was remounted while hidden.
        options: { workspacePath: options.workspacePath, viewportId: options.viewportId },
        state
      }
      return state
    }
    const session = this.ensureActiveSession(sessionId, options.workspacePath === undefined
      ? parked?.options.workspacePath : options.workspacePath)
    this.cancelIdle(session)
    if (parked) {
      session.viewportId = parked.options.viewportId ?? null
      session.userZoomFactor = parked.state.zoomFactor
      if (parked.bounds) session.view.setBounds(normalizeBounds(parked.bounds))
      if (parked.viewport && (!options.viewportId || options.viewportId === session.viewportId)) {
        session.viewportRevision = parked.viewport.revision
        session.deviceViewport = parked.viewport.metrics
        this.setDeviceMetrics(session.deviceViewport)
      }
    }
    if (options.viewportId && options.viewportId !== session.viewportId) {
      console.info(
        `${BROWSER_SERVICE_LOG_PREFIX} Viewport owner changed from ${session.viewportId ?? "none"} to ${options.viewportId}; revision reset from ${session.viewportRevision}.`
      )
      session.viewportId = options.viewportId
      session.viewportRevision = 0
    }
    if (!session.isAttached) {
      window.contentView.addChildView(session.view)
      session.isAttached = true
    }
    const requestedVisible = options.visible ?? true
    const shouldUpdateVisibility = !existingSession || requestedVisible
    const previousVisible = session.view.getVisible()
    if (shouldUpdateVisibility) {
      if (previousVisible !== requestedVisible) session.view.setVisible(requestedVisible)
    }
    if (requestedVisible && (!existingSession || !previousVisible)) {
      this.invalidateSession(session)
    }

    if (!session.view.getVisible()) this.scheduleIdle(session)
    if (options.initialUrl && !session.view.webContents.getURL()) {
      void this.navigate(options.initialUrl, options)
    } else {
      this.emitState(sessionId)
    }

    return this.getState()
  }

  async prepareTarget(options: BrowserAttachOptions = {}): Promise<BrowserState> {
    this.attach({ ...options, deferBlank: false })
    const session = this.requireSession()
    await session.targetReady
    if (session !== this.getActiveSession()) throw new Error("内置浏览器页面已切换，请重新操作。")
    // A hidden WebContentsView can have nonzero bounds but no Chromium
    // viewport before the drawer first lays out. Give automation a viewport
    // without showing or focusing the view. The real panel takes over below.
    if (session.viewportSource === "unmeasured") {
      const [width, height] = this.getUsableWindow().getContentSize()
      session.view.webContents.enableDeviceEmulation({
        screenPosition: "desktop",
        viewPosition: { x: 0, y: 0 },
        screenSize: { width, height },
        viewSize: { width, height },
        deviceScaleFactor: 0,
        scale: 1
      })
      session.viewportSource = "automation"
    }
    return this.getState()
  }

  async extractIframeInformation(
    options: {
      maxTextCharsPerFrame?: number
      textOffset?: number
      linkOffset?: number
      frameIndex?: number
      signal?: AbortSignal
    } = {}
  ): Promise<{
    frames: BrowserIframeInformation[]
  }> {
    const session = this.requireSession()
    await session.targetReady
    options.signal?.throwIfAborted()
    const mainFrame = session.view.webContents.mainFrame
    const iframeFrames = mainFrame.framesInSubtree.filter((frame) => frame !== mainFrame)
    const frames = iframeFrames
      .map((frame, index) => ({ frame, index }))
      .filter(({ index }) => options.frameIndex === undefined || index === options.frameIndex)
    const maxTextCharsPerFrame =
      options.maxTextCharsPerFrame ?? (options.frameIndex === undefined ? 4_000 : 12_000)
    const textOffset = options.textOffset ?? 0
    const linkOffset = options.linkOffset ?? 0
    const results = await Promise.all(
      frames.map(async ({ frame, index }): Promise<BrowserIframeInformation> => {
        let depth = 0
        for (let parent = frame.parent; parent; parent = parent.parent) depth += 1
        try {
          const { textLength, linkCount, ...data } = (await frame.executeJavaScript(
            buildIframeExtractionScript({
              textOffset,
              maxTextChars: maxTextCharsPerFrame,
              linkOffset
            })
          )) as Omit<BrowserIframeInformation, "index" | "url" | "depth"> & {
            textLength: number
            linkCount: number
          }
          const nextTextOffset = textOffset + (data.text?.length ?? 0)
          const truncated = nextTextOffset < textLength
          const nextLinkOffset = linkOffset + (data.links?.length ?? 0)
          const linksTruncated = nextLinkOffset < linkCount
          return {
            index,
            url: frame.url,
            depth,
            ...data,
            truncated: truncated || undefined,
            nextTextOffset: truncated ? nextTextOffset : undefined,
            linksTruncated: linksTruncated || undefined,
            nextLinkOffset: linksTruncated ? nextLinkOffset : undefined
          }
        } catch (error) {
          return { index, url: frame.url, depth, error: formatError(error) }
        }
      })
    )
    return { frames: results }
  }

  async readWpsDocumentText(signal?: AbortSignal): Promise<{ text: string }> {
    const session = this.requireSession()
    await session.targetReady
    const { text } = await readWpsDocumentText(session.view.webContents, { signal })
    return { text }
  }

  detach(): BrowserState {
    const sessionId = BROWSER_SESSION_ID
    // detach is the explicit "back to home" transition. A replay can be
    // cancelled before the renderer acknowledges its requested device viewport;
    // do not let that stale request reopen the device toolbar after home is
    // attached again.
    if (this.pendingDeviceViewport) {
      console.info(
        `${BROWSER_SERVICE_LOG_PREFIX} Clearing pending device viewport on home detach: ${JSON.stringify(this.pendingDeviceViewport)}.`
      )
    }
    this.pendingDeviceViewport = undefined
    this.parked = undefined
    this.consoleExpanded = false
    if (!this.activeSession) return this.getState()
    this.disposeActiveSession()
    this.emitState(sessionId)
    return this.getState()
  }

  setBounds(bounds: BrowserBounds, visible = true, emitState = true): BrowserState {
    const sessionId = BROWSER_SESSION_ID
    if (this.parked) {
      this.parked.bounds = bounds
      if (!visible || !this.parked.history) return this.getState()
      this.attach({ ...this.parked.options, visible: false })
    }
    const session = this.getActiveSession()
    if (!session) {
      console.warn(
        `${BROWSER_SERVICE_LOG_PREFIX} Ignored bounds for inactive Browser session ${sessionId}.`
      )
      return this.getState()
    }

    const nextBounds = normalizeBounds(bounds)
    const nextVisible = visible && nextBounds.width > 0 && nextBounds.height > 0
    if (nextVisible && session.viewportSource !== "panel") {
      if (session.viewportSource === "automation") session.view.webContents.disableDeviceEmulation()
      session.viewportSource = "panel"
    }
    if (nextVisible) this.cancelIdle(session)
    const currentBounds = session.view.getBounds()
    const currentVisible = session.view.getVisible()
    const boundsChanged = !rectanglesEqual(currentBounds, nextBounds)
    const visibilityChanged = currentVisible !== nextVisible

    if (!boundsChanged && !visibilityChanged) {
      return this.getState()
    }

    if (boundsChanged) {
      try {
        session.view.setBounds(nextBounds)
      } catch (error) {
        console.warn(
          `${BROWSER_SERVICE_LOG_PREFIX} Ignored bounds update for a disposed browser view: ${formatError(error)}.`
        )
        return this.getState()
      }
    }
    if (visibilityChanged) session.view.setVisible(nextVisible)
    if (!nextVisible) this.scheduleIdle(session)
    if (nextVisible && (boundsChanged || visibilityChanged)) {
      this.invalidateSession(session)
    }
    if (emitState) this.emitState(sessionId)
    return this.getState()
  }

  setZoomFactor(zoomFactor: number): BrowserState {
    if (this.parked) {
      this.parked.state.zoomFactor = normalizeZoomFactor(zoomFactor)
      return this.getState()
    }
    const sessionId = BROWSER_SESSION_ID
    const session = this.getActiveSession()
    if (!session) {
      console.warn(
        `${BROWSER_SERVICE_LOG_PREFIX} Ignored zoom update for inactive Browser session ${sessionId}.`
      )
      return this.getState()
    }

    session.userZoomFactor = normalizeZoomFactor(zoomFactor)
    this.applyEffectiveZoom(session)
    this.emitState(sessionId)
    return this.getState()
  }

  private setDeviceMetrics(metrics: BrowserDeviceViewport | null): void {
    const session = this.getActiveSession()
    if (!session || session.view.webContents.isDestroyed()) return
    session.deviceScaleFactor =
      metrics && Number.isFinite(metrics.scale) ? Math.min(1, Math.max(0.1, metrics.scale)) : 1
    this.applyEffectiveZoom(session)
  }

  async setViewport(update: BrowserViewportUpdate): Promise<BrowserState> {
    const parked = this.parked
    if (parked) {
      if (update.viewportId !== parked.options.viewportId || !Number.isSafeInteger(update.revision) ||
          update.revision <= (parked.viewport?.revision ?? 0)) return this.getState()
      if (!update.visible || !parked.history) {
        parked.viewport = update
        parked.bounds = update.bounds
        return this.getState()
      }
      this.attach({ ...parked.options, visible: false })
    }
    const session = this.getActiveSession()
    if (!session || !Number.isSafeInteger(update.revision)) {
      if (this.pendingDeviceViewport) {
        console.warn(
          `${BROWSER_SERVICE_LOG_PREFIX} Rejected viewport sync while device preview is pending: session=${session ? "active" : "missing"}, revision=${String(update.revision)}.`
        )
      }
      return this.getState()
    }
    // A hidden/unmounted BrowserPanel can still have an IPC update in flight. Do not
    // let it overwrite the bounds of the panel that replaced it.
    if (update.viewportId !== session.viewportId) {
      if (this.pendingDeviceViewport) {
        console.warn(
          `${BROWSER_SERVICE_LOG_PREFIX} Rejected viewport sync from non-owner panel: incoming=${update.viewportId}, owner=${session.viewportId ?? "none"}, revision=${update.revision}, pending=${JSON.stringify(this.pendingDeviceViewport)}.`
        )
      }
      return this.getState()
    }
    if (update.revision <= session.viewportRevision) {
      if (this.pendingDeviceViewport) {
        console.warn(
          `${BROWSER_SERVICE_LOG_PREFIX} Rejected stale viewport sync: incomingRevision=${update.revision}, currentRevision=${session.viewportRevision}, viewportId=${update.viewportId}.`
        )
      }
      return this.getState()
    }
    session.viewportRevision = update.revision
    this.setBounds(update.bounds, update.visible, false)
    const metricsChanged =
      session.deviceViewport?.width !== update.metrics?.width ||
      session.deviceViewport?.height !== update.metrics?.height ||
      session.deviceViewport?.scale !== update.metrics?.scale
    if (metricsChanged) {
      this.setDeviceMetrics(update.metrics)
      session.deviceViewport = update.metrics
        ? {
            width: update.metrics.width,
            height: update.metrics.height,
            scale: update.metrics.scale
          }
        : null
    }
    if (deviceViewportMatchesRequested(session.deviceViewport, this.pendingDeviceViewport)) {
      console.info(
        `${BROWSER_SERVICE_LOG_PREFIX} Device viewport synchronized: current=${JSON.stringify(session.deviceViewport)}, requested=${JSON.stringify(this.pendingDeviceViewport)}, viewportId=${session.viewportId ?? "none"}, revision=${session.viewportRevision}.`
      )
      this.pendingDeviceViewport = undefined
    }
    this.emitState(session.id)
    return this.getState()
  }

  async waitForDeviceViewport(
    viewport?: BrowserDeviceSize,
    isCancelled: () => boolean = () => false
  ): Promise<void> {
    if (!viewport) return
    const deadline = Date.now() + VIEWPORT_SYNC_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (isCancelled()) return
      const current = this.getActiveSession()?.deviceViewport
      if (deviceViewportMatchesRequested(current, viewport) && !this.pendingDeviceViewport) {
        return
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
    }
    const session = this.getActiveSession()
    console.error(
      `${BROWSER_SERVICE_LOG_PREFIX} Device viewport synchronization timed out: requested=${JSON.stringify(viewport)}, current=${JSON.stringify(session?.deviceViewport ?? null)}, pending=${JSON.stringify(this.pendingDeviceViewport ?? null)}, viewportId=${session?.viewportId ?? "none"}, revision=${session?.viewportRevision ?? "none"}.`
    )
    throw new Error("设备预览设置未在回放开始前完成同步")
  }

  async navigate(
    inputUrl: string,
    options: BrowserNavigateOptions = {},
    recordNavigation = true
  ): Promise<BrowserState> {
    const sessionId = BROWSER_SESSION_ID
    const waking = !!this.parked
    if (this.parked) this.attach({ ...this.parked.options, visible: false })
    const session = this.getActiveSession()
    if (!session) {
      console.warn(
        `${BROWSER_SERVICE_LOG_PREFIX} Ignored navigation for inactive Browser session ${sessionId}.`
      )
      return this.getState()
    }

    if (options.workspacePath !== undefined) {
      session.workspacePath = options.workspacePath ?? null
    }

    const url = normalizeUrlInput(inputUrl, session.workspacePath)
    const permissionError = getUrlPermissionError(url, session.workspacePath)
    if (permissionError) {
      session.error = permissionError
      console.warn(
        `${BROWSER_SERVICE_LOG_PREFIX} Navigation blocked for ${sessionId}: ${permissionError}.`
      )
      this.emitState(sessionId)
      return this.getState()
    }

    try {
      // A deferred welcome page may still be initializing about:blank. Do not
      // let the first real navigation race that initialization or a restore.
      if (waking) await session.targetReady
      if (session !== this.getActiveSession()) return this.getState()
      session.error = undefined
      // Record the user-issued navigation before awaiting Chromium. loadURL may
      // reject with ERR_ABORTED for redirects or a superseding navigation even
      // though this is still a real, replayable user action.
      if (recordNavigation) recordScriptNavigation(url, "explicit")
      await session.view.webContents.loadURL(url)
    } catch (error) {
      // A following navigate call or an HTTP redirect can cancel the previous
      // load. Electron rejects loadURL with ERR_ABORTED even though the next
      // navigation is healthy, so do not flash that transient cancellation.
      if (isAbortedNavigationError(error)) return this.getState()
      const message = formatError(error)
      session.error = message
      console.error(`${BROWSER_SERVICE_LOG_PREFIX} Navigation failed for ${sessionId}: ${message}.`)
    }

    this.emitState(sessionId)
    return this.getState()
  }

  goBack(): BrowserState {
    const history = this.getActiveSession()?.view.webContents.navigationHistory
    if (history?.canGoBack()) {
      markNextScriptNavigationExplicit(history.getEntryAtIndex(history.getActiveIndex() - 1)?.url)
      history.goBack()
    }
    return this.getState()
  }

  goForward(): BrowserState {
    const history = this.getActiveSession()?.view.webContents.navigationHistory
    if (history?.canGoForward()) {
      markNextScriptNavigationExplicit(history.getEntryAtIndex(history.getActiveIndex() + 1)?.url)
      history.goForward()
    }
    return this.getState()
  }

  reload(): BrowserState {
    const session = this.getActiveSession()
    if (session) {
      const webContents = session.view.webContents
      markNextScriptNavigationExplicit(webContents.getURL())
      webContents.reload()
    }
    return this.getState()
  }

  stop(): BrowserState {
    const session = this.getActiveSession()
    if (session) {
      session.view.webContents.stop()
    }
    return this.getState()
  }

  clearConsole(): BrowserState {
    const session = this.getActiveSession()
    if (session) this.resetConsole(session)
    else if (this.parked) {
      this.parked.state.consoleEntries = []
      this.parked.state.consoleCount = 0
      this.parked.state.consoleEpoch = ++this.consoleEpoch
    }
    if (session || this.parked) this.emitState()
    return this.getState()
  }

  async captureScreenshot(options?: BrowserScreenshotOptions & { saveToDownloads?: boolean }): Promise<BrowserScreenshotResult> {
    const session = this.getActiveSession()
    if (!session) return { success: false, error: "Browser session has not been created" }

    try {
      const contents = session.view.webContents
      const png = options?.fullPage
        ? await captureFullPagePng(contents, MAX_BROWSER_SCREENSHOT_PIXELS)
        : (await contents.capturePage()).toPNG()
      if (!options?.saveToDownloads) {
        return { success: true, dataUrl: `data:image/png;base64,${png.toString("base64")}` }
      }
      const image = nativeImage.createFromBuffer(png)
      if (image.isEmpty()) return { success: false, error: "截图为空" }
      const fileName = `cmbdevclaw-browser-${Date.now()}.png`
      const savePath = resolveAvailableBrowserDownloadPath(this.getDownloadDirectory(), fileName)
      await writeFile(savePath, png)
      const now = new Date().toISOString()
      this.updateDownload({
        id: `browser-screenshot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        fileName: basename(savePath),
        savePath,
        status: "completed",
        startedAt: now,
        endedAt: now
      }, true)
      try {
        clipboard.writeImage(image)
        return { success: true, filePath: savePath, copied: true }
      } catch (error) {
        return { success: true, filePath: savePath, copied: false,
          error: error instanceof Error ? error.message : String(error) }
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async importProfileData(data: BrowserSessionData): Promise<BrowserSessionImportCounts> {
    const browserSession = getBuiltinBrowserSession()
    const skippedWebsites = new Map<string, BrowserProfileImportSkippedWebsite>()
    let importedCookies = 0
    let skippedCookies = 0
    const importOneCookie = async (cookie: BrowserSessionCookie): Promise<void> => {
      if (cookie.partitionKey !== undefined && cookie.partitionKey !== null) {
        skippedCookies += 1
        addSkippedWebsite(skippedWebsites, cookie, "partitioned")
        return
      }

      const details = browserProfileCookieDetails(cookie)
      if (!details) {
        skippedCookies += 1
        addSkippedWebsite(skippedWebsites, cookie, "invalid")
        return
      }

      try {
        await browserSession.cookies.set(details)
        importedCookies += 1
      } catch {
        skippedCookies += 1
        addSkippedWebsite(skippedWebsites, cookie, "browser_rejected")
      }
    }
    await runCookieImportPool(data.cookies, importOneCookie)

    const synced = await Promise.allSettled(
      [...this.profileImportListeners].map((listener) => listener())
    )
    if (synced.some((result) => result.status === "rejected")) {
      console.warn("[BrowserProfile] Bot login sync failed; manual browser login remains available")
    }

    const skippedLocalStorage = data.localStorage.length
    const activeSession = this.getActiveSession()
    if (activeSession) {
      const currentUrl = activeSession.view.webContents.getURL()
      if (shouldReloadAfterProfileImport(currentUrl)) {
        activeSession.view.webContents.reload()
        this.emitState(activeSession.id)
      }
    }

    return {
      importedCookies,
      importedLocalStorage: 0,
      skippedCookies,
      skippedLocalStorage,
      skippedWebsites: sortedSkippedWebsites(skippedWebsites)
    }
  }

  requestPanel(
    threadId?: string,
    panelWidth?: number,
    restoreDefaultPanelWidth = false,
    deviceViewport?: BrowserDeviceSize
  ): void {
    this.pendingDeviceViewport =
      deviceViewport && !deviceViewportMatchesRequested(this.getActiveSession()?.deviceViewport, deviceViewport)
        ? { ...deviceViewport }
        : undefined
    if (deviceViewport) {
      const session = this.getActiveSession()
      console.info(
        `${BROWSER_SERVICE_LOG_PREFIX} Requested replay device viewport ${JSON.stringify(deviceViewport)}; current=${JSON.stringify(session?.deviceViewport ?? null)}, viewportId=${session?.viewportId ?? "none"}, revision=${session?.viewportRevision ?? "none"}.`
      )
    }
    const window = this.getUsableWindow()
    window.webContents.send(BROWSER_PANEL_REQUEST_CHANNEL, {
      threadId,
      panelWidth,
      deviceViewport,
      restoreDefaultPanelWidth
    })
    if (this.getActiveSession()) this.emitState()
  }

  requestPanelClose(threadId?: string): void {
    const request: BrowserPanelCloseRequest | undefined = threadId ? { threadId } : undefined
    this.getUsableWindow().webContents.send(BROWSER_PANEL_CLOSE_REQUEST_CHANNEL, request)
  }

  getState(): BrowserState {
    if (this.parked) return { ...this.parked.state, pendingDeviceViewport: this.pendingDeviceViewport }
    const sessionId = BROWSER_SESSION_ID
    const session = this.getActiveSession()
    if (!session) {
      return {
        sessionId,
        url: "",
        title: "",
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        visible: false,
        created: false,
        consoleEntries: [],
        pendingDeviceViewport: this.pendingDeviceViewport
      }
    }

    const webContents = session.view.webContents
    const isDestroyed = webContents.isDestroyed()
    return {
      sessionId,
      url: isDestroyed ? "" : webContents.getURL(),
      documentGeneration: session.documentGeneration,
      title: isDestroyed ? "" : webContents.getTitle(),
      isLoading: isDestroyed ? false : webContents.isLoading(),
      canGoBack: !isDestroyed && webContents.navigationHistory.canGoBack(),
      canGoForward: !isDestroyed && webContents.navigationHistory.canGoForward(),
      zoomFactor: session.userZoomFactor,
      visible: session.view.getVisible(),
      created: true,
      consoleEpoch: session.consoleEpoch,
      consoleCount: session.consoleEntries.length,
      consoleEntries: session.consoleEntries.slice(this.consoleExpanded ? 0 : -1),
      pendingDeviceViewport: this.pendingDeviceViewport,
      error: session.error
    }
  }

  getAutomationTargetId(): Promise<string> {
    return electronPageTargetId(this.requireSession().view.webContents)
  }

  getAutomationScope(): ElectronPageScope {
    if (this.automationScope) return this.automationScope
    const scope: ElectronPageScope = new ElectronPageScope(
      getBuiltinBrowserSession,
      async (url, group, profile) => {
        if (!this.activeSession && !group) {
          await this.prepareTarget()
          if (url !== "about:blank") await this.navigate(url)
          return this.requireSession().view.webContents
        }
        const block = (address: string) =>
          getUrlPermissionError(address, this.activeSession?.workspacePath ?? null)
        const rejected = block(url)
        if (rejected) throw new Error(rejected)
        browserResources.checkCapacity()
        const window = new BaseWindow({ show: false, width: 1280, height: 800 })
        const view = new WebContentsView({
          webPreferences: {
            session: profile ?? getBuiltinBrowserSession(),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false
          }
        })
        window.contentView.addChildView(view)
        const [width, height] = window.getContentSize()
        view.setBounds({ x: 0, y: 0, width, height })
        const contents = view.webContents
        contents.once("destroyed", browserResources.trackPage())
        this.automationWindows.add(window)
        window.once("closed", () => {
          this.automationWindows.delete(window)
          if (!contents.isDestroyed()) contents.close()
        })
        contents.once("destroyed", () => {
          if (!window.isDestroyed()) window.destroy()
        })
        scope.add(contents, undefined, group)
        contents.on("will-navigate", (event, address) => {
          if (block(address)) event.preventDefault()
        })
        contents.setWindowOpenHandler(({ url: address }) => {
          if (!block(address)) void contents.loadURL(address).catch(() => {})
          return { action: "deny" }
        })
        try {
          await contents.loadURL(url)
          return contents
        } catch (error) {
          window.destroy()
          throw error
        }
      },
      false,
      (id) => {
        const profile = electronSession.fromPartition("workbench-script-" + id)
        this.configureSessionGuards(profile)
        return profile
      },
      () => this.getWebContents()
    )
    this.automationScope = scope
    const current = this.getWebContents()
    if (current) scope.add(current)
    return scope
  }

  getWebContents(): WebContents | null {
    const session = this.getActiveSession()
    if (!session) return null
    const webContents = session.view.webContents
    return webContents.isDestroyed() ? null : webContents
  }

  getDocumentHttpStatus(contents: WebContents): number | undefined {
    const session = this.getActiveSession()
    if (session?.view.webContents === contents) return session.documentHttpStatus
    return undefined
  }

  disposeAll(): string | null {
    this.parked = undefined
    const disposedSessionId = this.disposeActiveSession()
    if (disposedSessionId) this.emitState(disposedSessionId)
    return disposedSessionId
  }

  private ensureActiveSession(
    sessionId: string,
    workspacePath: string | null | undefined
  ): BrowserSession {
    const existing = this.getActiveSession()
    if (existing) {
      if (workspacePath !== undefined) existing.workspacePath = workspacePath
      return existing
    }

    const parked = this.parked
    const view = new WebContentsView({
      webPreferences: {
        session: getBuiltinBrowserSession(),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    })
    view.webContents.once("destroyed", browserResources.trackPage())
    view.setBackgroundColor("#ffffff")
    view.setVisible(false)
    configureAutomaticBrowserDownloads(view.webContents.session, (record, completed) =>
      this.updateDownload(record, completed)
    )

    const session: BrowserSession = {
      id: sessionId,
      isAttached: false,
      view,
      targetReady: Promise.resolve(),
      viewportSource: "unmeasured",
      workspacePath: workspacePath ?? null,
      consoleEntries: [],
      nextConsoleEntryId: 1,
      consoleEpoch: ++this.consoleEpoch,
      lastSentConsoleId: 0,
      documentGeneration: ++this.documentGeneration,
      viewportRevision: 0,
      viewportId: null,
      userZoomFactor: 1,
      deviceScaleFactor: 1,
      deviceViewport: null
    }

    this.parked = undefined
    this.activeSession = session
    this.automationScope?.add(view.webContents)
    this.configureSessionGuards(view.webContents.session)
    this.bindWebContentsEvents(session)
    if (parked?.history) {
      session.restoring = true
      session.targetReady = view.webContents.navigationHistory.restore(parked.history).finally(() => {
        session.restoring = false
      })
    } else {
      session.targetReady = initializeBrowserTarget(view.webContents)
    }
    void session.targetReady.catch((error) => {
      if (this.getActiveSession() !== session || view.webContents?.isDestroyed() || isAbortedNavigationError(error)) return
      session.error = `内置浏览器初始化失败: ${formatError(error)}`
      this.emitState(sessionId)
      console.error(`${BROWSER_SERVICE_LOG_PREFIX} ${session.error}.`)
    })
    return session
  }

  private requireSession(): BrowserSession {
    const session = this.getActiveSession()
    if (!session) {
      throw new Error("Browser session has not been created")
    }
    return session
  }

  private bindWebContentsEvents(session: BrowserSession): void {
    const webContents = session.view.webContents
    webContents.once("destroyed", () => {
      this.cancelIdle(session)
      clearTimeout(session.consoleTimer)
      if (this.activeSession === session) {
        // Parking destroys the renderer without disposing its parent window.
        const parent = this.getMainWindow()
        if (session.isAttached && parent && !parent.isDestroyed()) {
          try {
            parent.contentView.removeChildView(session.view)
          } catch {
            // The owning window can be closing at the same time.
          }
          session.isAttached = false
        }
        this.activeSession = null
        this.emitState(session.id)
      }
    })
    const emit = (): void => this.emitState(session.id)
    const ensureScriptRecorder = (): void => {
      if (getScriptRecording().status !== "recording") return
      void installScriptRecorderForSubtree(webContents.mainFrame)
    }

    webContents.on("did-start-navigation", (event) => {
      if (!event.isMainFrame) return
      session.documentGeneration = ++this.documentGeneration
      if (!event.isSameDocument) session.documentHttpStatus = undefined
      emit()
    })
    webContents.on("did-start-loading", () => {
      this.cancelIdle(session)
      session.lastGet = undefined
      session.error = undefined
      this.resetConsole(session)
      emit()
    })
    webContents.on("did-stop-loading", () => {
      this.scheduleIdle(session)
      this.invalidateSession(session)
      ensureScriptRecorder()
      emit()
    })
    webContents.on("dom-ready", () => {
      ensureScriptRecorder()
    })
    webContents.on("frame-created", (_event, details) => {
      const createdFrame = details.frame
      if (!createdFrame) return
      // The frame tree entry can exist before the child document is ready.
      // Wait for the frame's own dom-ready so we don't initialize against a
      // transient document and accidentally block later retries.
      createdFrame.once("dom-ready", () => {
        if (getScriptRecording().status !== "recording") return
        if (createdFrame.detached || createdFrame.isDestroyed()) return
        void installScriptRecorderForSubtree(createdFrame)
      })
    })
    webContents.on(
      "did-frame-finish-load",
      (_event, _isMainFrame, frameProcessId, frameRoutingId) => {
        if (getScriptRecording().status !== "recording") return
        void installScriptRecorderForFrameById(frameProcessId, frameRoutingId)
      }
    )
    webContents.on("page-title-updated", () => {
      emit()
    })
    webContents.on("console-message", (details, level, message, line, sourceId) => {
      recordScriptRecorderConsoleMessage(details.frame, details.message)
      session.consoleEntries = appendBrowserConsoleEntry(session.consoleEntries, {
        id: `${session.id}:${session.nextConsoleEntryId++}`,
        timestamp: new Date().toISOString(),
        level: getBrowserConsoleLevel(level),
        message: truncateBrowserConsoleMessage(message),
        sourceId: sourceId || undefined,
        line: Number.isFinite(line) && line > 0 ? line : undefined
      })
      this.scheduleConsole(session)
    })
    webContents.on("did-navigate", (_event, url, status) => {
      session.documentHttpStatus = status > 0 ? status : undefined
      session.error = undefined
      // Chromium stores page zoom per origin. Every cross-origin navigation can
      // therefore replace the active device-preview zoom with that origin's saved
      // value, so restore the session's effective zoom for scaled and unscaled views.
      this.applyEffectiveZoom(session)
      const permissionError = getUrlPermissionError(url, session.workspacePath)
      if (permissionError) {
        session.error = permissionError
      }
      recordScriptNavigation(url, "implicit")
      ensureScriptRecorder()
      emit()
    })
    webContents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (isMainFrame) {
        recordScriptNavigation(webContents.getURL(), "implicit")
        emit()
      }
    })
    webContents.on("will-navigate", (event, url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return
      const permissionError = getUrlPermissionError(url, session.workspacePath)
      if (!permissionError) return
      event.preventDefault()
      session.error = permissionError
      emit()
    })
    webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return
        session.error = `${errorDescription}${validatedURL ? `: ${validatedURL}` : ""}`
        emit()
        console.error(
          `${BROWSER_SERVICE_LOG_PREFIX} Browser load failed for ${session.id}: ${session.error}.`
        )
      }
    )
    webContents.on("render-process-gone", (_event, details) => {
      console.error(
        `${BROWSER_SERVICE_LOG_PREFIX} Browser renderer ended for ${session.id}: ${details.reason}.`
      )
    })
    webContents.setWindowOpenHandler((details) => {
      const permissionError = getUrlPermissionError(details.url, session.workspacePath)
      if (!permissionError) {
        // A page-opened window is caused by the recorded page action, so its
        // destination (including later redirects) must not add a goto step.
        void this.navigate(details.url, { workspacePath: session.workspacePath }, false)
      } else {
        session.error = permissionError
        emit()
      }
      return { action: "deny" }
    })
  }

  private configureSessionGuards(electronSession: Session): void {
    electronSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })
    const documents: Electron.WebRequestFilter = { urls: ["http://*/*", "https://*/*"], types: ["mainFrame"] }
    // A POST followed by a GET redirect is still a submitted form.
    electronSession.webRequest.onBeforeRedirect(documents, details => {
      const session = this.activeSession
      if (session && session.view.webContents.id === details.webContentsId && details.method !== "GET")
        session.unsafeHistory = true
    })
    electronSession.webRequest.onCompleted(documents, details => {
      const session = this.activeSession
      if (!session || session.view.webContents.id !== details.webContentsId) return
      if (details.method !== "GET") session.unsafeHistory = true
      if (details.method === "GET" && details.statusCode >= 200 && details.statusCode < 300)
        session.lastGet = details.url
    })
    electronSession.webRequest.onBeforeRequest({ urls: ["file://*/*"] }, (details, callback) => {
      const permissionError = getUrlPermissionError(
        details.url,
        this.activeSession?.workspacePath ?? null
      )
      callback({ cancel: Boolean(permissionError) })
    })
  }

  private emitState(sessionId = BROWSER_SESSION_ID): void {
    const payload = this.getState()
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) continue
      window.webContents.send(getChannel(sessionId), payload)
    }
  }

  private getUsableWindow(): BrowserWindow {
    const window = this.getMainWindow()
    if (!window || window.isDestroyed()) {
      throw new Error("Main window is not available")
    }
    return window
  }

  private getActiveSession(): BrowserSession | null {
    const session = this.activeSession
    if (session && (!session.view.webContents || session.view.webContents.isDestroyed())) {
      this.disposeActiveSession()
      return null
    }
    return session
  }

  private applyEffectiveZoom(session: BrowserSession): void {
    const webContents = session.view.webContents
    if (webContents.isDestroyed()) return
    const nextZoomFactor = session.userZoomFactor * session.deviceScaleFactor
    if (Math.abs(webContents.getZoomFactor() - nextZoomFactor) < 0.001) return
    webContents.setZoomFactor(nextZoomFactor)
  }

  private invalidateSession(session: BrowserSession): void {
    const webContents = session.view.webContents
    if (webContents.isDestroyed()) return
    try {
      webContents.invalidate()
    } catch (error) {
      console.warn(
        `${BROWSER_SERVICE_LOG_PREFIX} Browser invalidate failed for ${session.id}: ${formatError(error)}.`
      )
    }
  }

  private disposeActiveSession(): string | null {
    for (const client of this.automationScope?.clients ?? []) client.close()
    for (const window of this.automationWindows) if (!window.isDestroyed()) window.destroy()
    const session = this.activeSession
    if (!session) return null

    this.cancelIdle(session)
    clearTimeout(session.consoleTimer)
    this.activeSession = null
    try {
      session.view.setVisible(false)
    } catch (error) {
      console.warn(`${BROWSER_SERVICE_LOG_PREFIX} Browser view hide failed: ${formatError(error)}.`)
    }

    const window = this.getMainWindow()
    if (window && !window.isDestroyed()) {
      try {
        window.contentView.removeChildView(session.view)
        session.isAttached = false
      } catch (error) {
        console.warn(
          `${BROWSER_SERVICE_LOG_PREFIX} Browser view detach failed for ${session.id}: ${formatError(error)}.`
        )
      }
    }

    try {
      const webContents = session.view.webContents
      if (webContents && !webContents.isDestroyed()) {
        webContents.close({ waitForBeforeUnload: false })
      }
    } catch (error) {
      console.warn(
        `${BROWSER_SERVICE_LOG_PREFIX} Browser close failed for ${session.id}: ${formatError(error)}.`
      )
    }

    return session.id
  }
}
