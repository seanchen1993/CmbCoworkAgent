import { useCallback, useEffect, useRef, useState } from "react"
import { useAppStore } from "@/lib/store"
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Camera,
  ChevronDown,
  Check,
  Copy,
  EyeOff,
  Globe2,
  House,
  KeyRound,
  Loader2,
  Maximize2,
  Minimize2,
  RotateCcw,
  Settings2,
  ShieldAlert,
  SquareArrowOutUpRight,
  Terminal,
  Trash2,
  Video,
  X
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { hasOpenModalDialog, hasOpenWorkflowInspectorPopup, MODAL_DIALOG_CHANGE_EVENT } from "@/lib/modal-dialog"
import { cn } from "@/lib/utils"
import { BrowserScriptRecordingControls } from "./BrowserScriptRecordingControls"
import { BrowserCdpConfigCard } from "./BrowserCdpConfigCard"
import { BrowserPageConfirmationBar } from "./BrowserPageConfirmationBar"
import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar"
import { useBrowserDevicePreview } from "./useBrowserDevicePreview"
import {
  BrowserOptionsMenu,
  MAX_BROWSER_ZOOM_FACTOR,
  MIN_BROWSER_ZOOM_FACTOR
} from "./BrowserOptionsMenu"
import {
  BUILTIN_BROWSER_LOG_PREFIX,
  BROWSER_SESSION_ID,
  type BrowserBounds,
  type BrowserConsoleEntry,
  type BrowserState
} from "../../../../shared/browser-types"

interface BrowserPanelProps {
  threadId?: string | null
  workspacePath?: string | null
  initialUrl?: string | null
  reloadToken?: number
  compact?: boolean
  fullscreen?: boolean
  onInitialUrlHandled?: (url: string) => void
  onFullscreenChange?: (isFullscreen: boolean) => void
}

const EMPTY_STATE: BrowserState = {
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
const BOUNDS_POSITION_POLL_MS = 1000
const BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME =
  "size-8 shrink-0 rounded-md transition-colors hover:bg-muted"
const BROWSER_INPUT_ICON_BUTTON_CLASSNAME = "absolute right-1 size-6 rounded"
const BROWSER_CONSOLE_ICON_BUTTON_CLASSNAME = "size-7 rounded transition-colors hover:bg-muted"
const BROWSER_CONSOLE_TOGGLE_BUTTON_CLASSNAME =
  "h-8 min-w-8 shrink-0 rounded-md px-1 transition-colors hover:bg-muted"
const BROWSER_PANEL_LOG_PREFIX = `${BUILTIN_BROWSER_LOG_PREFIX}[BrowserPanel]`
const BROWSER_GUIDE_URL = import.meta.env.VITE_BROWSER_GUIDE_URL?.trim()
const BROWSER_EXTENSION_DOWNLOAD_URL = import.meta.env.VITE_BROWSER_EXTENSION_DOWNLOAD_URL?.trim()
const AUTO_COOKIE_IMPORT_RETRY_DELAYS_MS = [1500, 4000, 8000, 5000] as const
const AUTO_COOKIE_IMPORT_RETRYABLE_ERROR_CODES = new Set([
  "extension_not_connected",
  "import_timeout",
  "import_in_progress"
])
// BrowserPanel can remount whenever its tab is reopened; the automatic import is per session.
let automaticCookieImportTriggered = false
function BrowserGuideLink(): React.JSX.Element | null {
  if (!BROWSER_GUIDE_URL) return null
  return (
    <a
      href={BROWSER_GUIDE_URL}
      className="ml-2 text-xs font-normal text-primary underline underline-offset-2 hover:text-primary/80"
      onClick={event => {
        event.preventDefault()
        void window.electron.openExternal(BROWSER_GUIDE_URL)
      }}
    >
      操作指引（图文结合）
    </a>
  )
}

function isInitialBrowserPage(url: string): boolean {
  return !url || url === "about:blank"
}

function getBrowserAddressValue(url: string): string {
  return isInitialBrowserPage(url) ? "" : url
}

function normalizeExternalBrowserUrl(input: string): string {
  const value = input.trim()
  if (!value) return ""
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(value)) {
    return `http://${value}`
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    return value
  }
  return `https://${value}`
}

function isSameBounds(a: BrowserBounds | null, b: BrowserBounds): boolean {
  return Boolean(a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAutomaticCookieImportRetryable(errorCode: string | undefined): boolean {
  return Boolean(errorCode && AUTO_COOKIE_IMPORT_RETRYABLE_ERROR_CODES.has(errorCode))
}

function detectRendererZoomLevel(): number {
  // On Windows, outer/inner window ratios include non-client frame pixels and
  // can nudge native BrowserView bounds a few pixels down-right.
  if (window.electron.process.platform === "win32") return 1
  const widthRatio = window.innerWidth > 0 ? window.outerWidth / window.innerWidth : 1
  const heightRatio = window.innerHeight > 0 ? window.outerHeight / window.innerHeight : 1
  const candidate = [widthRatio, heightRatio].find(
    (value) => Number.isFinite(value) && value > 0.5 && value < 3
  )
  return candidate ? Math.round(candidate * 100) / 100 : 1
}

function getLastConsoleEntryId(entries: BrowserConsoleEntry[]): string | undefined {
  return entries.length > 0 ? entries[entries.length - 1]?.id : undefined
}

function browserStatesEqual(a: BrowserState, b: BrowserState): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.sessionGeneration === b.sessionGeneration &&
    a.url === b.url &&
    a.documentGeneration === b.documentGeneration &&
    a.title === b.title &&
    a.isLoading === b.isLoading &&
    a.canGoBack === b.canGoBack &&
    a.canGoForward === b.canGoForward &&
    a.zoomFactor === b.zoomFactor &&
    a.visible === b.visible &&
    a.created === b.created &&
    a.busy === b.busy &&
    a.pendingDeviceViewport?.width === b.pendingDeviceViewport?.width &&
    a.pendingDeviceViewport?.height === b.pendingDeviceViewport?.height &&
    (a.error ?? "") === (b.error ?? "") &&
    a.consoleEpoch === b.consoleEpoch && a.consoleCount === b.consoleCount &&
    a.consoleEntries.length === b.consoleEntries.length &&
    getLastConsoleEntryId(a.consoleEntries) === getLastConsoleEntryId(b.consoleEntries)
  )
}

function BrowserExtensionLink(): React.JSX.Element | null {
  if (!BROWSER_EXTENSION_DOWNLOAD_URL) return null
  return (
    <a href={BROWSER_EXTENSION_DOWNLOAD_URL} className="text-primary underline underline-offset-2 hover:text-primary/80"
      onClick={(event) => {
        event.preventDefault()
        void window.electron.openExternal(BROWSER_EXTENSION_DOWNLOAD_URL)
      }}>下载浏览器插件</a>
  )
}

function BrowserWelcomePanel(): React.JSX.Element {
  return (
    <div className="absolute inset-0 z-20 overflow-y-auto bg-background-elevated">
      <div className="mx-auto flex min-h-full max-w-xl flex-col justify-center px-4 py-2">
        <div className="mb-2">
          <div className="mb-3 flex size-12 items-center justify-center rounded-xl border border-border bg-background-elevated text-foreground shadow-[0_8px_24px_rgba(0,0,0,0.12)]">
            <Globe2 className="size-8 animate-[spin_12s_linear_infinite]" strokeWidth={1.7} />
          </div>
          <p className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground">
            IN-APP BROWSER
          </p>
          <h2 className="mt-1.5 text-lg font-semibold tracking-tight text-foreground">
            让 AI 在网页中，完成最后一公里
          </h2>
          <p className="mt-2 text-xs leading-5 text-muted-foreground">
            在上方地址栏输入 Web URL、本地服务地址或工作区 HTML 路径，按 Enter 即刻开始。
          </p>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-background-elevated shadow-[0_14px_38px_rgba(0,0,0,0.08)]">
          <div className="border-b border-border px-4 py-3">
            <p className="text-xs font-semibold text-foreground">
              一个浏览器，贯通开发与验证
              <BrowserGuideLink />
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              预览页面、复用登录态、驱动自动化，让每次网页任务更快闭环。
            </p>
          </div>

          <div className="divide-y divide-border">
            <div className="flex gap-3 px-4 py-3">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-violet-50 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">
                <Terminal className="size-3.5" strokeWidth={1.8} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">代码一改，效果即见</p>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  运行 <code className="font-mono text-[10px] text-foreground">npm run dev</code>
                  后直接打开{" "}
                  <code className="font-mono text-[10px] text-foreground">localhost:8080</code>
                  。AI 生成代码的同时，页面变化实时呈现，无需反复切换浏览器。
                </p>
              </div>
            </div>

            <div className="flex gap-3 px-4 py-3">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                <Settings2 className="size-3.5" strokeWidth={1.8} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">把网页操作交给 AI</p>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  开启内置浏览器控制后，AI
                  可在任务中浏览页面、填写表单、点击操作并验证结果。并且支持Iframe。
                </p>
              </div>
            </div>

            <div className="flex gap-3 px-4 py-3">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">
                <KeyRound className="size-3.5" strokeWidth={1.8} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">登录一次，连续工作</p>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  导入已有 Chrome 登录数据，减少重复扫码与登录。首次使用需安装浏览器插件，
                  {BROWSER_EXTENSION_DOWNLOAD_URL ? <BrowserExtensionLink /> : <span className="text-purple-500">下载浏览器插件</span>}
                  。
                </p>
              </div>
            </div>

            <div className="flex gap-3 px-4 py-3">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                <Bot className="size-3.5" strokeWidth={1.8} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">每次验证，都值得复用</p>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  录制人工操作，把高频验证沉淀为可复用的测试案例，让下次验证从已有流程开始。
                </p>
              </div>
            </div>
          </div>
        </div>

        <BrowserCdpConfigCard
          className="mt-2"
          title="开启进阶自动化能力"
          description="在此开启 AI 浏览器操控和 Chrome 登录数据导入；保存后重启应用即可生效。"
        />

        <div className="mt-4 text-[11px] text-muted-foreground">
          从一个链接开始，让每次网页任务更快完成。
        </div>
      </div>
    </div>
  )
}

export function BrowserPanel({
  threadId,
  workspacePath,
  initialUrl,
  reloadToken,
  compact = false,
  fullscreen,
  onInitialUrlHandled,
  onFullscreenChange
}: BrowserPanelProps): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const lastBoundsRef = useRef<BrowserBounds | null>(null)
  const lastBrowserViewVisibleRef = useRef<boolean | null>(null)
  const lastDeviceMetricsRef = useRef("")
  const boundsSyncRevisionRef = useRef(0)
  const viewportIdRef = useRef(crypto.randomUUID())
  const [selectedSessionId, setSelectedSessionId] = useState(threadId || BROWSER_SESSION_ID)
  const sessionIdRef = useRef(selectedSessionId)
  const documentGenerationRef = useRef(0)
  const sessionGenerationRef = useRef(0)
  const isSessionCreatedRef = useRef(false)
  const isInitialBrowserPageRef = useRef(true)
  const isUrlFocusedRef = useRef(false)
  const lastInitialNavigationRef = useRef<string | null>(null)
  const consoleScrollerRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<BrowserState>(EMPTY_STATE)
  const [panelError, setPanelError] = useState<string | null>(null)
  const [urlInput, setUrlInput] = useState("")
  const [isUrlFocused, setIsUrlFocused] = useState(false)
  const [isCapturing, setIsCapturing] = useState(false)
  const [isResettingHome, setIsResettingHome] = useState(false)
  const [isImportingBrowserProfile, setIsImportingBrowserProfile] = useState(false)
  const [isBrowserProfileImportSuccessful, setIsBrowserProfileImportSuccessful] = useState(false)
  const [isBrowserProfileImportFailed, setIsBrowserProfileImportFailed] = useState(false)
  const [isProfileImportRuntimeEnabled, setIsProfileImportRuntimeEnabled] = useState(false)
  const [copiedConsole, setCopiedConsole] = useState(false)
  const [consoleOpen, setConsoleOpen] = useState(false)
  const [recordingBoxOpen, setRecordingBoxOpen] = useState(false)
  const [localFullscreen, setLocalFullscreen] = useState(false)
  const isFullscreen = fullscreen ?? localFullscreen
  const fullscreenControlled = fullscreen !== undefined
  const [isHiddenByModalDialog, setIsHiddenByModalDialog] = useState(false)
  const importFeedbackTimerRef = useRef<number | null>(null)
  const showBrowserWelcome = isInitialBrowserPage(state.url)
  const attachmentUrl = onInitialUrlHandled ? undefined : initialUrl

  const currentWorkspacePath = workspacePath

  const chooseSession = useCallback((nextId: string): void => {
    if (nextId === sessionIdRef.current) return
    sessionIdRef.current = nextId
    viewportIdRef.current = crypto.randomUUID()
    boundsSyncRevisionRef.current = 0
    lastBoundsRef.current = null
    lastBrowserViewVisibleRef.current = null
    lastDeviceMetricsRef.current = ""
    isSessionCreatedRef.current = false
    documentGenerationRef.current = 0
    sessionGenerationRef.current = 0
    setState({ ...EMPTY_STATE, sessionId: nextId })
    setUrlInput("")
    setSelectedSessionId(nextId)
  }, [])

  useEffect(() => {
    const nextId = threadId || BROWSER_SESSION_ID
    chooseSession(nextId)
  }, [chooseSession, threadId])


  const hasCoveringDialog = useCallback(() => hasOpenModalDialog() ||
    (compact && (hasOpenWorkflowInspectorPopup() ||
      Boolean(document.querySelector('[role="dialog"][aria-hidden="false"] > [data-overlay-drawer-panel]')))), [compact])

  const changeFullscreen = useCallback((next: boolean) => {
    if (fullscreenControlled) onFullscreenChange?.(next)
    else setLocalFullscreen(next)
  }, [fullscreenControlled, onFullscreenChange])

  const markBrowserProfileImportFeedback = useCallback((successful: boolean) => {
    setIsBrowserProfileImportSuccessful(successful)
    setIsBrowserProfileImportFailed(!successful)
    if (importFeedbackTimerRef.current !== null) {
      window.clearTimeout(importFeedbackTimerRef.current)
    }
    importFeedbackTimerRef.current = window.setTimeout(() => {
      importFeedbackTimerRef.current = null
      setIsBrowserProfileImportSuccessful(false)
      setIsBrowserProfileImportFailed(false)
    }, 1000)
  }, [])

  useEffect(() => {
    return () => {
      if (importFeedbackTimerRef.current !== null) {
        window.clearTimeout(importFeedbackTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    void window.api.browser
      .getScriptExecutionState()
      .then((executionState) => {
        if (!cancelled && executionState.status === "running") {
          setRecordingBoxOpen(true)
        }
      })
      .catch((error) => {
        console.error(
          `${BROWSER_PANEL_LOG_PREFIX} Failed to load script execution state: ${formatError(error)}`
        )
      })

    const unsubscribe = window.api.browser.onScriptExecutionState((executionState) => {
      if (executionState.status === "running") {
        setRecordingBoxOpen(true)
      }
    })

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  const applyBrowserState = useCallback((nextState: BrowserState) => {
    if (nextState.sessionId !== sessionIdRef.current) return
    if ((nextState.sessionGeneration ?? 0) < sessionGenerationRef.current) return
    sessionGenerationRef.current = nextState.sessionGeneration ?? sessionGenerationRef.current
    if (nextState.created && (nextState.documentGeneration ?? 0) < documentGenerationRef.current)
      return
    documentGenerationRef.current = nextState.created
      ? (nextState.documentGeneration ?? documentGenerationRef.current)
      : 0
    isSessionCreatedRef.current = nextState.created
    isInitialBrowserPageRef.current = isInitialBrowserPage(nextState.url)
    setState((current) => (browserStatesEqual(current, nextState) ? current : nextState))
  }, [])

  const reportBrowserError = useCallback((error: string) => {
    setPanelError(error)
  }, [])

  const clearDevicePreviewZoom = useCallback(() => {
    if (!isSessionCreatedRef.current || !lastBoundsRef.current) return
    lastDeviceMetricsRef.current = "null"
    const revision = ++boundsSyncRevisionRef.current
    void window.api.browser
      .setViewport({
        sessionId: sessionIdRef.current,
        viewportId: viewportIdRef.current,
        revision,
        bounds: lastBoundsRef.current,
        visible: lastBrowserViewVisibleRef.current ?? false,
        metrics: null
      })
      .then((nextState) => {
        if (revision === boundsSyncRevisionRef.current) applyBrowserState(nextState)
      })
      .catch((error) => {
        if (revision === boundsSyncRevisionRef.current) {
          reportBrowserError(formatError(error) || "浏览器视图同步失败")
        }
      })
  }, [applyBrowserState, reportBrowserError])

  const {
    applyViewport: applyDeviceViewport,
    deviceFrameRef,
    getLayout: getDeviceLayout,
    getRecordingViewport,
    reset: resetDevicePreview,
    scale: devicePreviewScale,
    settings: deviceSettings,
    updateSettings: updateDeviceSettings
  } = useBrowserDevicePreview(clearDevicePreviewZoom)

  const applyPendingDeviceViewport = useCallback(
    (viewport) => applyDeviceViewport(viewport),
    [applyDeviceViewport]
  )

  const reportBrowserNotice = useCallback((message: string) => {
    setPanelError(message)
  }, [])

  const clearBrowserError = useCallback(() => {
    setPanelError(null)
    setState((current) => (current.error ? { ...current, error: undefined } : current))
  }, [])

  const clearPanelError = useCallback(() => {
    setPanelError(null)
  }, [])

  const runAutomaticCookieImport = useCallback(async (): Promise<boolean> => {
    for (let attempt = 0; attempt <= AUTO_COOKIE_IMPORT_RETRY_DELAYS_MS.length; attempt += 1) {
      const result = await window.api.browser.importProfileData({
        autoImport: attempt === 0,
        importCookies: true,
        sourceBrowser: "chrome"
      })
      if (result.errorCode === "import_in_progress") return false
      if (result.success) {
        clearPanelError()
        markBrowserProfileImportFeedback(true)
        return true
      }

      const message =
        result.errorCode === "extension_not_connected"
          ? "Chrome 插件尚未连接"
          : result.errorCode === "permission_required"
            ? "Chrome 插件尚未授权读取 Cookie"
            : result.error || "自动导入 Cookie 未完成"
      const retryDelay = AUTO_COOKIE_IMPORT_RETRY_DELAYS_MS[attempt]
      console.warn(
        `${BROWSER_PANEL_LOG_PREFIX} Automatic Cookie import attempt ${attempt + 1} failed: ${message}`
      )
      if (retryDelay === undefined || !isAutomaticCookieImportRetryable(result.errorCode)) {
        reportBrowserError(
          result.errorCode === "extension_not_connected"
            ? "Chrome 插件仍未连接，请稍后点击钥匙按钮手动重试，无需重启 Chrome。"
            : `未能自动导入 Cookie：${message}。请点击钥匙按钮手动重试。`
        )
        markBrowserProfileImportFeedback(false)
        return false
      }
      reportBrowserNotice(
        result.errorCode === "extension_not_connected"
          ? "自动导入 Cookie 暂未完成：浏览器标签页打开时，Chrome 插件仍在初始化连接，请稍候，系统正在重试..."
          : `自动导入 Cookie 暂未完成：${message}，正在重试...`
      )
      await new Promise((resolve) => window.setTimeout(resolve, retryDelay))
    }
    return false
  }, [clearPanelError, markBrowserProfileImportFeedback, reportBrowserError, reportBrowserNotice])

  useEffect(() => {
    let cancelled = false
    window.api.browser
      .isProfileImportRuntimeEnabled()
      .then((enabled) => {
        if (cancelled) return
        setIsProfileImportRuntimeEnabled(enabled)
      })
      .catch((error) => {
        console.error(
          `${BROWSER_PANEL_LOG_PREFIX} Failed to load browser profile import runtime state: ${formatError(error)}`
        )
        if (cancelled) return
        setIsProfileImportRuntimeEnabled(false)
        reportBrowserError(formatError(error) || "读取浏览器数据导入状态失败")
      })

    return () => {
      cancelled = true
    }
  }, [reportBrowserError])

  useEffect(() => {
    return window.api.browser.onConsoleBatch?.((batch) => {
      setState((current) => {
        if (
          (batch.sessionId ?? BROWSER_SESSION_ID) !== sessionIdRef.current ||
          (batch.sessionGeneration ?? 0) < sessionGenerationRef.current ||
          current.consoleEpoch !== batch.epoch) return current
        const entries = batch.expanded
          ? [...new Map([...current.consoleEntries, ...batch.entries].map(entry => [entry.id, entry])).values()].slice(-batch.count)
          : batch.entries
        return { ...current, consoleEntries: entries, consoleCount: batch.count }
      })
    })
  }, [])

  useEffect(() => {
    if (!state.created || !window.api.browser.setConsoleExpanded) return
    let cancelled = false
    void window.api.browser.setConsoleExpanded(viewportIdRef.current, consoleOpen, sessionIdRef.current).then((next) => {
      if (!cancelled) setState((current) =>
        current.consoleEpoch === next.consoleEpoch
          ? { ...current, consoleEntries: next.consoleEntries, consoleCount: next.consoleCount }
          : current
      )
    }).catch(error => console.warn("无法同步浏览器控制台", error))
    return () => { cancelled = true }
  }, [consoleOpen, state.created])

  useEffect(() => {
    const unsubscribe = window.api.browser.onState((nextState) => {
      if (nextState.sessionId !== sessionIdRef.current) return
      applyBrowserState(nextState)
      applyPendingDeviceViewport(nextState.pendingDeviceViewport)
      if (!isUrlFocusedRef.current) {
        setUrlInput(getBrowserAddressValue(nextState.url))
      }
    }, selectedSessionId)
    return () => {
      unsubscribe()
    }
  }, [applyBrowserState, applyPendingDeviceViewport, selectedSessionId])

  const syncBounds = useCallback(() => {
    if (!isSessionCreatedRef.current) {
      return
    }
    const element = viewportRef.current
    if (!element) {
      return
    }
    const rect = element.getBoundingClientRect()
    const deviceLayout = getDeviceLayout(rect)
    const zoomLevel = detectRendererZoomLevel()
    const scaledLeft = deviceLayout.displayLeft * zoomLevel
    const scaledTop = deviceLayout.displayTop * zoomLevel
    const scaledRight = (deviceLayout.displayLeft + deviceLayout.displayWidth) * zoomLevel
    const scaledBottom = (deviceLayout.displayTop + deviceLayout.displayHeight) * zoomLevel
    const bounds: BrowserBounds = {
      x: Math.floor(scaledLeft),
      y: Math.floor(scaledTop),
      width: Math.max(0, Math.ceil(scaledRight) - Math.floor(scaledLeft)),
      height: Math.max(0, Math.ceil(scaledBottom) - Math.floor(scaledTop))
    }
    const layoutVisible = rect.width >= 8 && rect.height >= 8
    // Drawers keep their children mounted during exit animations. A late
    // resize/state update must not show their native view again after close.
    const panelHidden = Boolean(element.closest('[aria-hidden="true"], [inert]'))
    const modalDialogOpen = hasCoveringDialog()
    const initialBrowserPage = isInitialBrowserPageRef.current
    const visible = layoutVisible && !panelHidden && !modalDialogOpen && !initialBrowserPage
    const metrics = layoutVisible ? deviceLayout.metrics : null
    const metricsKey = JSON.stringify(metrics)
    const boundsChanged = !isSameBounds(lastBoundsRef.current, bounds)
    const visibilityChanged = lastBrowserViewVisibleRef.current !== visible
    const metricsChanged = lastDeviceMetricsRef.current !== metricsKey
    if (!boundsChanged && !visibilityChanged && !metricsChanged) return
    lastBoundsRef.current = bounds
    lastBrowserViewVisibleRef.current = visible
    lastDeviceMetricsRef.current = metricsKey
    const revision = ++boundsSyncRevisionRef.current
    void window.api.browser
      .setViewport({
        sessionId: sessionIdRef.current,
        viewportId: viewportIdRef.current, revision, bounds, visible, metrics })
      .then((nextState) => {
        if (revision !== boundsSyncRevisionRef.current) return
        applyBrowserState(nextState)
      })
      .catch((error) => {
        if (revision !== boundsSyncRevisionRef.current) return
        console.error(`${BROWSER_PANEL_LOG_PREFIX} Browser sync failed: ${formatError(error)}`)
        reportBrowserError(formatError(error) || "浏览器视图同步失败")
      })
  }, [applyBrowserState, getDeviceLayout, hasCoveringDialog, reportBrowserError])

  useEffect(
    () => () => {
      // WebContentsView outlives React so switching modules or removing a panel
      // must explicitly hide it even when the host lifecycle also unmounts.
      // Route through setViewport with this instance's viewportId so a late unmount
      // cannot hide a replacement BrowserPanel that already claimed the session.
      const revision = ++boundsSyncRevisionRef.current
      void window.api.browser
        .setViewport({
          sessionId: sessionIdRef.current,
          viewportId: viewportIdRef.current,
          revision,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          visible: false,
          metrics: null
        })
        .catch((error) => {
          console.error(
            `${BROWSER_PANEL_LOG_PREFIX} Browser unmount hide failed: ${formatError(error)}.`
          )
        })
    },
    []
  )

  useEffect(() => {
    let cancelled = false
    let startedAutomaticImport = false
    let frame: number | null = null
    const timers: number[] = []

    const scheduleSync = (): void => {
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => {
        frame = null
        if (!cancelled) syncBounds()
      })
    }

    const scheduleStabilizedSync = (): void => {
      scheduleSync()
      for (const delay of [50, 150, 300, 600, 1000]) {
        timers.push(window.setTimeout(scheduleSync, delay))
      }
    }

    window.api.browser
      .attach({
        sessionId: sessionIdRef.current,
        workspacePath: currentWorkspacePath, visible: false, deferBlank: true, viewportId: viewportIdRef.current })
      .then((nextState) => {
        if (cancelled) return
        applyBrowserState(nextState)
        applyPendingDeviceViewport(nextState.pendingDeviceViewport)
        if (!isUrlFocusedRef.current) setUrlInput(getBrowserAddressValue(nextState.url))
        scheduleStabilizedSync()
        void window.api.browser
          .isProfileImportRuntimeEnabled()
          .then((enabled) => {
            if (cancelled || !enabled || automaticCookieImportTriggered) return null
            automaticCookieImportTriggered = true
            startedAutomaticImport = true
            return runAutomaticCookieImport().then((success) => {
              if (!success) automaticCookieImportTriggered = false
            })
          })
          .catch((error) => {
            if (startedAutomaticImport) automaticCookieImportTriggered = false
            if (cancelled) return
            const message = formatError(error) || "自动导入 Cookie 失败"
            console.warn(`${BROWSER_PANEL_LOG_PREFIX} Automatic Cookie import failed: ${message}`)
            reportBrowserError(`自动导入 Cookie 未完成：${message}`)
            markBrowserProfileImportFeedback(false)
          })
      })
      .catch((error) => {
        console.error(`${BROWSER_PANEL_LOG_PREFIX} Browser attach failed: ${formatError(error)}`)
        reportBrowserError(formatError(error) || "内置浏览器启动失败")
      })

    const observer = new ResizeObserver(scheduleSync)
    const handleResize = (): void => scheduleSync()
    const handleScroll = (): void => scheduleSync()
    if (viewportRef.current) observer.observe(viewportRef.current)
    window.addEventListener("resize", handleResize)
    window.addEventListener("scroll", handleScroll, true)

    return () => {
      cancelled = true
      for (const timer of timers) window.clearTimeout(timer)
      observer.disconnect()
      window.removeEventListener("resize", handleResize)
      window.removeEventListener("scroll", handleScroll, true)
      if (frame !== null) {
        window.cancelAnimationFrame(frame)
      }
    }
  }, [
    applyBrowserState,
    applyPendingDeviceViewport,
    attachmentUrl,
    markBrowserProfileImportFeedback,
    reloadToken,
    reportBrowserError,
    runAutomaticCookieImport,
    selectedSessionId,
    syncBounds,
    currentWorkspacePath
  ])

  useEffect(() => {
    if (!state.created) return
    const frame = window.requestAnimationFrame(syncBounds)
    const timer = window.setTimeout(syncBounds, 120)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [
    consoleOpen,
    deviceSettings,
    isFullscreen,
    state.created,
    state.isLoading,
    state.url,
    syncBounds
  ])

  useEffect(() => {
    if (!state.created) return
    // ResizeObserver misses pure position shifts, but BrowserView bounds are window-relative.
    const interval = window.setInterval(syncBounds, BOUNDS_POSITION_POLL_MS)
    return () => {
      window.clearInterval(interval)
    }
  }, [state.created, syncBounds])

  useEffect(() => {
    const handleModalDialogChange = (): void => {
      setIsHiddenByModalDialog(hasCoveringDialog())
      syncBounds()
    }
    handleModalDialogChange()
    window.addEventListener(MODAL_DIALOG_CHANGE_EVENT, handleModalDialogChange)
    return () => {
      window.removeEventListener(MODAL_DIALOG_CHANGE_EVENT, handleModalDialogChange)
    }
  }, [hasCoveringDialog, syncBounds])

  useEffect(() => {
    if (!isUrlFocused) {
      setUrlInput(getBrowserAddressValue(state.url))
    }
  }, [isUrlFocused, state.url])

  useEffect(() => {
    const scroller = consoleScrollerRef.current
    if (!scroller || !consoleOpen) return
    scroller.scrollTop = scroller.scrollHeight
  }, [consoleOpen, state.consoleEntries])

  useEffect(() => {
    if (!isFullscreen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || useAppStore.getState().showCustomizeView || (compact && hasCoveringDialog())) return
      if (event.key === "Escape") {
        changeFullscreen(false)
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [changeFullscreen, compact, hasCoveringDialog, isFullscreen])

  useEffect(() => {
    if (!fullscreenControlled) onFullscreenChange?.(isFullscreen)
  }, [fullscreenControlled, isFullscreen, onFullscreenChange])

  useEffect(() => {
    return () => {
      if (!fullscreenControlled) onFullscreenChange?.(false)
    }
  }, [fullscreenControlled, onFullscreenChange])

  useEffect(() => {
    if (selectedSessionId !== (threadId || BROWSER_SESSION_ID)) return
    const target = initialUrl?.trim()
    if (!initialUrl || !target) {
      if (onInitialUrlHandled) lastInitialNavigationRef.current = null
      return
    }

    const key = `${selectedSessionId}:${target}:${reloadToken ?? 0}:${currentWorkspacePath ?? ""}`
    if (lastInitialNavigationRef.current === key) return
    lastInitialNavigationRef.current = key

    const targetSessionId = sessionIdRef.current
    const navigation = window.api.browser.navigate(target, { workspacePath: currentWorkspacePath,
      sessionId: targetSessionId
    })
    onInitialUrlHandled?.(initialUrl)
    void navigation
      .then((nextState) => {
        if (sessionIdRef.current !== targetSessionId) return
        applyBrowserState(nextState)
        if (nextState.error) {
          setUrlInput(target)
          return
        }
        if (!isUrlFocusedRef.current) {
          setUrlInput(nextState.url || target)
        }
      })
      .catch((error) => {
        if (sessionIdRef.current !== targetSessionId) return
        console.error(`${BROWSER_PANEL_LOG_PREFIX} Initial URL open failed: ${formatError(error)}`)
        reportBrowserError(formatError(error) || "HTML 预览加载失败")
      })
  }, [applyBrowserState,
    currentWorkspacePath,
    initialUrl, onInitialUrlHandled, reloadToken, reportBrowserError,
    selectedSessionId,
    threadId
  ])

  const navigate = useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault()
      const target = urlInput.trim()
      if (!target) return
      const targetSessionId = sessionIdRef.current
      try {
        const nextState = await window.api.browser.navigate(target, { workspacePath: currentWorkspacePath,
          sessionId: targetSessionId
        })
        if (sessionIdRef.current !== targetSessionId) return
        applyBrowserState(nextState)
        if (nextState.error) {
          setUrlInput(target)
          return
        }
        setUrlInput(nextState.url || target)
      } catch (error) {
        if (sessionIdRef.current !== targetSessionId) return
        console.error(`${BROWSER_PANEL_LOG_PREFIX} Navigation failed: ${formatError(error)}`)
        reportBrowserError(formatError(error) || "页面加载失败")
      }
    },
    [applyBrowserState, currentWorkspacePath, reportBrowserError, urlInput]
  )

  const resetToHome = useCallback(async () => {
    setIsResettingHome(true)
    resetDevicePreview()
    try {
      await window.api.browser.detach(sessionIdRef.current)
      // The new BrowserView starts with no bounds or device metrics. Invalidate
      // renderer-side deduplication from the disposed view so the same-looking
      // home/replay layout is still sent to the new session.
      lastBoundsRef.current = null
      lastBrowserViewVisibleRef.current = null
      lastDeviceMetricsRef.current = ""
      // A detached session is recreated here, so it must be claimed by this
      // mounted panel again. Without viewportId, every later setViewport update
      // is rejected as belonging to a different panel and the next replay waits
      // forever for device-preview synchronization.
      const nextState = await window.api.browser.attach({
        sessionId: sessionIdRef.current,
        workspacePath: currentWorkspacePath,
        visible: false,
        deferBlank: true,
        viewportId: viewportIdRef.current
      })
      applyBrowserState(nextState)
      applyPendingDeviceViewport(nextState.pendingDeviceViewport)
      syncBounds()
      setUrlInput("")
      setCopiedConsole(false)
      setConsoleOpen(false)
    } catch (error) {
      console.error(`${BROWSER_PANEL_LOG_PREFIX} Return home failed: ${formatError(error)}`)
      reportBrowserError(formatError(error) || "返回欢迎页失败")
    } finally {
      setIsResettingHome(false)
    }
  }, [
    applyBrowserState,
    applyPendingDeviceViewport,
    reportBrowserError,
    resetDevicePreview,
    syncBounds,
    currentWorkspacePath
  ])

  const captureScreenshot = useCallback(async (fullPage = false) => {
    setIsCapturing(true)
    try {
      const result = await window.api.browser.captureScreenshot({ fullPage,
          sessionId: sessionIdRef.current
        })
      if (!result.success) {
        reportBrowserError(result.error || "截图失败")
        return
      }
      if (result.copied) toast.success("截图已保存到下载目录，并已复制到剪贴板")
      else toast.warning("截图已保存到下载目录，但复制到剪贴板失败")
    } catch (error) {
      console.error(`${BROWSER_PANEL_LOG_PREFIX} Screenshot failed: ${formatError(error)}`)
      reportBrowserError(formatError(error) || "截图失败")
    } finally {
      setIsCapturing(false)
    }
  }, [reportBrowserError])

  const copyConsole = useCallback(async () => {
    if (state.consoleEntries.length === 0) return
    try {
      const payload = state.consoleEntries
        .map((entry) => {
          const source = entry.sourceId
            ? ` ${entry.sourceId}${entry.line ? `:${entry.line}` : ""}`
            : ""
          return `[${formatConsoleTime(entry.timestamp)}] ${entry.level.toUpperCase()}${source} ${entry.message}`
        })
        .join("\n")
      await navigator.clipboard.writeText(payload)
      setCopiedConsole(true)
      window.setTimeout(() => {
        setCopiedConsole(false)
      }, 1500)
      toast.success("Console 内容已复制")
    } catch (error) {
      console.error(`${BROWSER_PANEL_LOG_PREFIX} Copy console failed: ${formatError(error)}`)
      reportBrowserError(formatError(error) || "复制 Console 内容失败")
    }
  }, [reportBrowserError, state.consoleEntries])

  const clearConsole = useCallback(() => {
    void window.api.browser
      .clearConsole(sessionIdRef.current)
      .then(applyBrowserState)
      .catch((error) => {
        console.error(`${BROWSER_PANEL_LOG_PREFIX} Clear console failed: ${formatError(error)}`)
        reportBrowserError(formatError(error) || "清空控制台失败")
      })
  }, [applyBrowserState, reportBrowserError])

  const importBrowserProfileData = useCallback(async () => {
    if (!isProfileImportRuntimeEnabled) {
      reportBrowserError("浏览器数据导入功能在当前会话未生效，请保存配置后重启应用")
      return
    }
    if (!state.created) return

    setIsImportingBrowserProfile(true)
    try {
      const result = await window.api.browser.importProfileData({
        sourceBrowser: "chrome",
        importCookies: true
      })
      if (!result.success) {
        if (result.cancelled) return
        const message =
          result.errorCode === "native_host_not_registered"
            ? result.error || "请重启应用"
            : result.errorCode === "extension_not_connected"
              ? "Chrome插件未连接！"
              : result.errorCode === "permission_required"
                ? "Chrome插件未授权！"
                : result.error
                  ? `${result.error}。请重启 Chrome 后再手动重试。`
                  : "浏览器数据导入失败，请重启 Chrome 后再手动重试。"
        reportBrowserError(message)
        markBrowserProfileImportFeedback(false)
        return
      }

      applyBrowserState(await window.api.browser.getState(sessionIdRef.current))
      clearPanelError()
      automaticCookieImportTriggered = true
      markBrowserProfileImportFeedback(true)
    } catch (error) {
      const message = formatError(error) || "浏览器数据导入失败"
      console.error(`${BROWSER_PANEL_LOG_PREFIX} Browser profile import failed: ${message}`)
      reportBrowserError(message)
      markBrowserProfileImportFeedback(false)
    } finally {
      setIsImportingBrowserProfile(false)
    }
  }, [
    applyBrowserState,
    clearPanelError,
    isProfileImportRuntimeEnabled,
    markBrowserProfileImportFeedback,
    reportBrowserError,
    state.created
  ])

  const openCurrentUrlInExternalBrowser = useCallback(async () => {
    const target = normalizeExternalBrowserUrl(urlInput || state.url)
    if (!target || isInitialBrowserPage(target)) {
      reportBrowserError("当前没有可打开的 URL")
      return
    }

    try {
      await window.electron.openExternal(target)
    } catch (error) {
      console.error(
        `${BROWSER_PANEL_LOG_PREFIX} External browser open failed: ${formatError(error)}`
      )
      reportBrowserError(formatError(error) || "在浏览器打开失败")
    }
  }, [reportBrowserError, state.url, urlInput])

  const updateBrowserZoom = useCallback(
    async (zoomFactor: number) => {
      if (!state.created) return
      try {
        const normalizedZoomFactor = Math.min(
          MAX_BROWSER_ZOOM_FACTOR,
          Math.max(MIN_BROWSER_ZOOM_FACTOR, Math.round(zoomFactor * 100) / 100)
        )
        applyBrowserState(await window.api.browser.setZoomFactor(normalizedZoomFactor, sessionIdRef.current))
      } catch (error) {
        console.error(`${BROWSER_PANEL_LOG_PREFIX} Zoom update failed: ${formatError(error)}`)
        reportBrowserError(formatError(error) || "页面缩放失败")
      }
    },
    [applyBrowserState, reportBrowserError, state.created]
  )

  const consoleCount = state.consoleCount ?? state.consoleEntries.length
  const latestConsoleEntry = state.consoleEntries.at(-1)
  const visibleError = panelError || state.error
  const consoleToggleTitle = latestConsoleEntry ? `控制台 (${consoleCount})` : "控制台"
  const browserProfileImportDisabled =
    isImportingBrowserProfile || !state.created || !isProfileImportRuntimeEnabled
  const browserProfileImportPopoverContent = !isProfileImportRuntimeEnabled
    ? "浏览器数据导入在当前会话未开启，请保存配置后重启应用"
    : isImportingBrowserProfile
      ? "正在导入浏览器数据"
      : !state.created
        ? "内置浏览器尚未就绪"
        : "导入浏览器数据"
  const externalBrowserUrl = normalizeExternalBrowserUrl(urlInput || state.url)
  const externalBrowserOpenDisabled =
    !externalBrowserUrl || isInitialBrowserPage(externalBrowserUrl)
  return (
    <div ref={panelRef} className={cn("flex h-full min-h-0 flex-col overflow-hidden bg-background", compact && "@container/browser")}>
      <BrowserDeviceToolbar
        onSettingsChange={updateDeviceSettings}
        scale={devicePreviewScale}
        settings={deviceSettings}
      >
        {(deviceToolbarToggle) => (
          <div className={cn(
            "flex h-10 shrink-0 items-center gap-1 border-b border-border bg-background-elevated px-2",
            compact && "@max-[460px]/browser:h-auto @max-[460px]/browser:flex-wrap @max-[460px]/browser:justify-between @max-[460px]/browser:gap-x-0 @max-[460px]/browser:py-1 @max-[272px]/browser:[&>button]:size-7"
          )}>
            <BrowserOptionsMenu
              browserCreated={state.created}
              compact={compact}
              zoomFactor={state.zoomFactor}
              isCapturing={isCapturing}
              onCaptureFullPage={() => void captureScreenshot(true)}
              onZoomChange={(zoomFactor) => void updateBrowserZoom(zoomFactor)}
            />
            {deviceToolbarToggle}
            <IconPopoverButton
              className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
              icon={<ArrowLeft className="size-4" strokeWidth={1.8} />}
              popoverContent="后退"
              aria-label="后退"
              disabled={!state.canGoBack}
              onClick={() => void window.api.browser.goBack(sessionIdRef.current).then(applyBrowserState)}
            />
            <IconPopoverButton
              className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
              icon={<ArrowRight className="size-4" strokeWidth={1.8} />}
              popoverContent="前进"
              aria-label="前进"
              disabled={!state.canGoForward}
              onClick={() => void window.api.browser.goForward(sessionIdRef.current).then(applyBrowserState)}
            />
            <IconPopoverButton
              className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
              icon={
                state.isLoading ? (
                  <RotateCcw className="size-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <RotateCcw className="size-4" strokeWidth={1.8} />
                )
              }
              popoverContent={state.isLoading ? "停止" : "刷新"}
              aria-label={state.isLoading ? "停止" : "刷新"}
              onClick={() =>
                void (
                  state.isLoading ? window.api.browser.stop(sessionIdRef.current) : window.api.browser.reload(sessionIdRef.current)
                ).then(applyBrowserState)
              }
            />
            <form onSubmit={navigate} className={cn(
              "flex min-w-0 flex-1 items-center",
              compact && "@max-[460px]/browser:order-last @max-[460px]/browser:basis-full"
            )}>
              <div className="relative flex min-w-0 flex-1 items-center">
                <Globe2 className="pointer-events-none absolute left-2 size-4 text-muted-foreground/70" />
                <input
                  value={urlInput}
                  onChange={(event) => setUrlInput(event.target.value)}
                  onFocus={() => {
                    isUrlFocusedRef.current = true
                    setIsUrlFocused(true)
                  }}
                  onBlur={() => {
                    isUrlFocusedRef.current = false
                    setIsUrlFocused(false)
                  }}
                  aria-label={compact ? "网址" : undefined}
                  placeholder={compact ? "输入或粘贴网址" : "localhost:5173"}
                  className="h-8 w-full rounded-md border border-border bg-background px-8 text-[12px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-status-warning/70"
                />
                {urlInput && (
                  <IconPopoverButton
                    className={BROWSER_INPUT_ICON_BUTTON_CLASSNAME}
                    icon={<X className="size-3.5" strokeWidth={2} />}
                    popoverContent="清空"
                    aria-label="清空"
                    onClick={() => setUrlInput("")}
                  />
                )}
              </div>
            </form>
            {/* 暂时隐藏“读取页面状态”动作，后续可能恢复。
        <button
          type="button"
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
          title="读取页面状态"
          aria-label="读取页面状态"
          disabled={!state.created}
          onClick={copyRenderedState}
        >
          <Code2 className="size-4" strokeWidth={1.8} />
        </button>
        */}
            <IconPopoverButton
              className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
              icon={
                isImportingBrowserProfile ? (
                  <Loader2 className="size-4 animate-spin" strokeWidth={1.8} />
                ) : isBrowserProfileImportFailed ? (
                  <X className="size-4 text-destructive" strokeWidth={2} />
                ) : isBrowserProfileImportSuccessful ? (
                  <Check className="size-4 text-green-500" strokeWidth={2} />
                ) : (
                  <KeyRound className="size-4" strokeWidth={1.8} />
                )
              }
              popoverContent={browserProfileImportPopoverContent}
              aria-label="导入浏览器数据"
              disabled={browserProfileImportDisabled}
              onClick={() => void importBrowserProfileData()}
            />
            <IconPopoverButton
              className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
              icon={<SquareArrowOutUpRight className="size-4" strokeWidth={1.8} />}
              popoverContent="在浏览器打开"
              aria-label="在浏览器打开"
              disabled={externalBrowserOpenDisabled}
              onClick={() => void openCurrentUrlInExternalBrowser()}
            />
            <IconPopoverButton
              className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
              icon={
                isFullscreen ? (
                  <Minimize2 className="size-4" strokeWidth={1.8} />
                ) : (
                  <Maximize2 className="size-4" strokeWidth={1.8} />
                )
              }
              popoverContent={isFullscreen ? "缩小全屏" : "全屏预览"}
              aria-label={isFullscreen ? "缩小全屏" : "全屏预览"}
              aria-pressed={isFullscreen}
              onClick={() => changeFullscreen(!isFullscreen)}
            />
          </div>
        )}
      </BrowserDeviceToolbar>

      <BrowserPageConfirmationBar loading={state.isLoading} url={state.url} documentGeneration={state.documentGeneration} />

      {visibleError && (
        <div className="flex shrink-0 items-center gap-2 border-b border-destructive/20 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <ShieldAlert className="size-4 shrink-0" strokeWidth={1.8} />
          <span className="min-w-0 flex-1 truncate">{visibleError}</span>
          <IconPopoverButton
            className="size-6 shrink-0 rounded transition-colors hover:bg-destructive/10"
            icon={<X className="size-3.5" strokeWidth={2} />}
            popoverContent="关闭错误提示"
            aria-label="关闭错误提示"
            onClick={clearBrowserError}
          />
        </div>
      )}

      <div
        className={`relative min-h-0 flex-1 ${deviceSettings.open ? "bg-background-elevated" : "bg-background"}`}
      >
        {/* Keep the welcome panel mounted so any dialogs launched from it are not
            immediately unmounted by the BrowserView modal-hide guard. */}
        {showBrowserWelcome && (compact ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background px-4 text-center">
            <Globe2 aria-hidden className="size-8 text-muted-foreground" strokeWidth={1.6} />
            <h2 className="text-base font-medium text-foreground">浏览器</h2>
            <p className="text-sm text-muted-foreground">粘贴或输入 URL 以打开网页。</p>
          </div>
        ) : <BrowserWelcomePanel />)}
        {isHiddenByModalDialog && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-background p-6">
            <div className="max-w-xs text-center">
              <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-full border border-border bg-background-elevated text-muted-foreground shadow-sm">
                <EyeOff className="size-4" strokeWidth={1.8} />
              </div>
              <p className="text-sm font-medium text-foreground">浏览器已暂时隐藏</p>
              <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
                为确保当前弹窗完整显示，内置浏览器会在关闭弹窗后自动恢复。
              </p>
            </div>
          </div>
        )}
        {state.isLoading && (
          <div className="pointer-events-none absolute right-3 top-3 z-10 inline-flex items-center rounded-md border border-border bg-background/90 px-2 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur">
            <Loader2 className="mr-1.5 size-3 animate-spin" />
            加载中
          </div>
        )}
        <div ref={viewportRef} className="pointer-events-none absolute inset-0" />
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div
            ref={deviceFrameRef}
            className="opacity-0 shadow-[0_14px_40px_rgba(0,0,0,0.28)] ring-1 ring-black/10 transition-opacity dark:ring-white/15"
          />
        </div>
      </div>

      <div
        className={
          recordingBoxOpen ? "shrink-0 border-t border-border bg-background px-2 py-1" : "hidden"
        }
      >
        <BrowserScriptRecordingControls
          key={selectedSessionId}
          browserCreated={state.created}
          sessionId={selectedSessionId}
          currentUrl={state.url}
          getDeviceViewport={getRecordingViewport}
          threadId={selectedSessionId === BROWSER_SESSION_ID ? threadId : selectedSessionId}
          workspacePath={currentWorkspacePath}
        />
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-background-elevated h-10">
        <div className="flex min-w-0 items-center gap-2">
          <IconPopoverButton
            className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
            side="left"
            icon={
              isResettingHome ? (
                <Loader2 className="size-4 animate-spin" strokeWidth={1.8} />
              ) : (
                <House className="size-4" strokeWidth={1.8} />
              )
            }
            popoverContent="回到首页"
            aria-label="Home"
            disabled={isResettingHome}
            onClick={() => void resetToHome()}
          />
          <IconPopoverButton
            className={BROWSER_CONSOLE_TOGGLE_BUTTON_CLASSNAME}
            side="left"
            icon={
              <span className="inline-flex items-center gap-1">
                <Terminal className="size-4" strokeWidth={1.8} />
                {consoleCount > 0 && (
                  <span className="min-w-4 rounded-full bg-foreground px-1 text-center text-[9px] leading-4 text-background">
                    {consoleCount > 99 ? "99+" : consoleCount}
                  </span>
                )}
              </span>
            }
            popoverContent={consoleToggleTitle}
            aria-label={consoleToggleTitle}
            aria-pressed={consoleOpen}
            onClick={() => setConsoleOpen((open) => !open)}
          />
          <IconPopoverButton
            className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
            side="left"
            icon={
              isCapturing ? (
                <Loader2 className="size-4 animate-spin" strokeWidth={1.8} />
              ) : (
                <Camera className="size-4" strokeWidth={1.8} />
              )
            }
            popoverContent="截图"
            aria-label="截图"
            disabled={isCapturing || !state.created || showBrowserWelcome}
            onClick={() => void captureScreenshot()}
          />
          <IconPopoverButton
            className={BROWSER_TOOLBAR_ICON_BUTTON_CLASSNAME}
            side="left"
            icon={<Video className="size-4" strokeWidth={1.8} />}
            popoverContent="自动化操作"
            aria-label="自动化操作"
            aria-pressed={recordingBoxOpen}
            onClick={() => setRecordingBoxOpen((open) => !open)}
          />
        </div>
        {compact && <Dialog>
          <DialogTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" className="mr-1" title="浏览器设置" aria-label="浏览器设置">
              <Settings2 aria-hidden className="size-4" />
            </Button>
          </DialogTrigger>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>浏览器设置</DialogTitle>
            <div className="flex flex-wrap items-center gap-3"><BrowserGuideLink /><BrowserExtensionLink /></div>
            <BrowserCdpConfigCard
              title="开启进阶自动化能力"
              description="在此开启 AI 浏览器操控和 Chrome 登录数据导入。保存后重启应用即可生效。"
            />
          </DialogContent>
        </Dialog>}
      </div>

      {consoleOpen && (
        <div className="shrink-0 border-t border-border bg-background-elevated">
          <div className="flex h-9 items-center justify-between gap-2 px-3 text-[11px] text-muted-foreground">
            <div className="flex min-w-0 items-center gap-2">
              <Terminal className="size-3.5 shrink-0" strokeWidth={1.8} />
              <span className="font-medium text-foreground">Console</span>
              <span className="tabular-nums">{consoleCount}</span>
            </div>
            <div className="flex items-center gap-1">
              <IconPopoverButton
                className={BROWSER_CONSOLE_ICON_BUTTON_CLASSNAME}
                side="bottom"
                icon={
                  copiedConsole ? (
                    <Check className="size-3.5" strokeWidth={1.8} />
                  ) : (
                    <Copy className="size-3.5" strokeWidth={1.8} />
                  )
                }
                popoverContent="复制 Console 内容"
                aria-label="复制 Console 内容"
                disabled={consoleCount === 0}
                onClick={() => void copyConsole()}
              />
              <IconPopoverButton
                className={BROWSER_CONSOLE_ICON_BUTTON_CLASSNAME}
                side="bottom"
                icon={<Trash2 className="size-3.5" strokeWidth={1.8} />}
                popoverContent="清空控制台"
                aria-label="清空控制台"
                disabled={consoleCount === 0}
                onClick={clearConsole}
              />
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                aria-label="收起控制台"
                onClick={() => setConsoleOpen(false)}
              >
                <span>收起</span>
                <ChevronDown className="size-3.5" strokeWidth={1.8} />
              </button>
            </div>
          </div>
          <div
            ref={consoleScrollerRef}
            className="h-44 overflow-auto border-t border-border/70 bg-background px-3 py-2 font-mono text-[11px] leading-5 text-foreground"
          >
            {consoleCount === 0 ? (
              <div className="flex h-full items-center justify-center text-muted-foreground">
                暂无 console 输出
              </div>
            ) : (
              state.consoleEntries.map((entry) => <ConsoleRow key={entry.id} entry={entry} />)
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function formatConsoleTime(timestamp: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return "--:--:--"
  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  })
}

function getConsoleLevelClass(level: BrowserConsoleEntry["level"]): string {
  switch (level) {
    case "error":
      return "text-rose-600"
    case "warn":
      return "text-amber-600"
    case "info":
      return "text-sky-600"
    case "debug":
      return "text-violet-600"
    default:
      return "text-muted-foreground"
  }
}

function ConsoleRow({ entry }: { entry: BrowserConsoleEntry }): React.JSX.Element {
  const sourceLabel =
    entry.sourceId && entry.line ? `${entry.sourceId}:${entry.line}` : entry.sourceId || ""

  return (
    <div className="grid grid-cols-[64px_48px_minmax(0,1fr)] gap-3 py-1">
      <span className="text-muted-foreground">{formatConsoleTime(entry.timestamp)}</span>
      <span className={getConsoleLevelClass(entry.level)}>{entry.level.toUpperCase()}</span>
      <div className="min-w-0 whitespace-pre-wrap break-words text-foreground">
        {sourceLabel && <span className="mr-2 text-muted-foreground">{sourceLabel}</span>}
        {entry.message}
      </div>
    </div>
  )
}

export default BrowserPanel
