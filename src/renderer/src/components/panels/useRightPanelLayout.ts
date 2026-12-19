import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { CSSProperties, RefObject } from "react"
import type { RightModule } from "@/lib/store"

const RIGHT_MIN = 250
const RIGHT_MAX = 1600
const RIGHT_DEFAULT = 300
const RIGHT_PREVIEW_EXPAND_VW = 0.35
const THREAD_PREVIEW_MIN_WIDTH = 240
const THREAD_PREVIEW_CHAT_MIN_WIDTH = 360
export const DEFAULT_THREAD_PREVIEW_RATIO = 0.45
const BROWSER_DEFAULT_WIDTH_PERCENT = 55
export const CHROME_PANEL_WIDTH = 320
export const BROWSER_PANEL_RESTORE_WIDTH_EVENT = "browser-panel-restore-width"
const BROWSER_FULLSCREEN_RIGHT_DEFAULT_PERCENT = 66.67
const BROWSER_FULLSCREEN_MIN_PANEL_PERCENT = 20
const BROWSER_FULLSCREEN_MAX_PANEL_PERCENT = 80

export function getWorkflowBrowserPanelFlex(panelWidth: number | "default"): string {
  const width = typeof panelWidth === "number" && Number.isFinite(panelWidth) && panelWidth > 0
    ? `${panelWidth}px`
    : `${BROWSER_DEFAULT_WIDTH_PERCENT}vw`
  return `0 0 min(90%, clamp(${RIGHT_MIN}px, ${width}, ${RIGHT_MAX}px))`
}

interface UseRightPanelLayoutOptions {
  rightModule: RightModule
  compactChrome?: boolean
  sidebarWidth?: number
  sidebarOutsidePanelWidth?: number
  threadPreviewSidebarWidth?: number
  previewFullscreenScope?: string
}

interface RightPanelLayout {
  rightPanelSplitRef: RefObject<HTMLDivElement | null>
  rightPanelMainRef: RefObject<HTMLElement | null>
  rightPanelContainerRef: RefObject<HTMLDivElement | null>
  previewFullscreen: boolean
  browserFullscreen: boolean
  showRightResizeHandle: boolean
  mainClassName: string
  mainStyle?: CSSProperties
  panelClassName: string
  panelStyle?: CSSProperties
  handleRightResizeStart: () => void
  handleRightResize: (totalDelta: number) => void
  handleRightResizeEnd: () => void
  setPreviewFullscreen: (isFullscreen: boolean) => void
  setBrowserFullscreen: (isFullscreen: boolean) => void
}

export function getThreadPreviewWidthStyle(sidebarWidth: number, ratio?: number): CSSProperties {
  return {
    "--preview-sidebar-width": `${sidebarWidth}px`,
    "--preview-ratio": ratio,
    "--preview-min": `${THREAD_PREVIEW_MIN_WIDTH}px`,
    "--chat-min": `${THREAD_PREVIEW_CHAT_MIN_WIDTH}px`
  } as CSSProperties
}

export function clampThreadPreviewRatio(width: number, available: number): number {
  const chatWidth = Math.min(THREAD_PREVIEW_CHAT_MIN_WIDTH, available / 2)
  return Math.min(available - chatWidth, Math.max(THREAD_PREVIEW_MIN_WIDTH, width)) / available
}

export function useRightPanelLayout({
  rightModule,
  compactChrome = false,
  sidebarWidth = 0,
  sidebarOutsidePanelWidth = 0,
  threadPreviewSidebarWidth,
  previewFullscreenScope
}: UseRightPanelLayoutOptions): RightPanelLayout {
  const rightPanelSplitRef = useRef<HTMLDivElement>(null)
  const rightPanelMainRef = useRef<HTMLElement>(null)
  const rightPanelContainerRef = useRef<HTMLDivElement>(null)
  const rightDragStartRef = useRef<number | null>(null)
  const browserFullscreenSplitStartRef = useRef<{ rightPercent: number; width: number } | null>(
    null
  )
  const previewCollapsedWidthRef = useRef<number | null>(null)

  const [rightWidth, setRightWidth] = useState(RIGHT_DEFAULT)
  // The thread panel's flex container already excludes the task sidebar.
  const previewSidebarWidth = rightModule === "preview" && threadPreviewSidebarWidth !== undefined
    ? threadPreviewSidebarWidth - sidebarOutsidePanelWidth
    : undefined
  const [sideWidth, setSideWidth] = useState<number | null>(null)
  const sideWidthRef = useRef(sideWidth)
  const sideWidthOffset = sidebarOutsidePanelWidth - sidebarWidth
  const defaultSideWidth = rightModule === "btw" ? `calc(45% + ${sideWidthOffset * 0.45}px)` : ""
  const defaultBrowserWidth = rightModule === "browser"
    ? `calc(${BROWSER_DEFAULT_WIDTH_PERCENT}% + ${sidebarOutsidePanelWidth * BROWSER_DEFAULT_WIDTH_PERCENT / 100}px)`
    : ""
  const [browserRightWidth, setBrowserRightWidth] = useState<number | null>(null)
  const [browserFullscreenRightPercent, setBrowserFullscreenRightPercent] = useState(
    BROWSER_FULLSCREEN_RIGHT_DEFAULT_PERCENT
  )
  const rightWidthRef = useRef(rightWidth)
  const browserRightWidthRef = useRef(browserRightWidth)
  const browserFullscreenRightPercentRef = useRef(browserFullscreenRightPercent)
  const [previewFullscreen, setPreviewFullscreen] = useState(false)
  const [browserFullscreenRequested, setBrowserFullscreen] = useState(false)
  const narrowChrome = rightModule === "browser" && compactChrome
  const chromeWidth = `min(${CHROME_PANEL_WIDTH}px, 72%)`
  const browserFullscreen = browserFullscreenRequested && !narrowChrome

  useLayoutEffect(() => setPreviewFullscreen(false), [previewFullscreenScope])

  const isFullscreen = previewFullscreen || browserFullscreen
  const showRightResizeHandle = !previewFullscreen && !narrowChrome
  const mainClassName = browserFullscreen
    ? "relative flex min-w-0 flex-col overflow-hidden"
    : "relative flex flex-1 min-w-0 flex-col overflow-hidden"
  const mainStyle = browserFullscreen
    ? { flex: `${100 - browserFullscreenRightPercent} 1 0%` }
    : undefined
  const panelClassName = browserFullscreen
    ? "min-w-0"
    : isFullscreen
      ? "min-w-0 flex-1"
      : previewSidebarWidth !== undefined ? "thread-preview-width shrink-0 pl-0" : "shrink-0 pl-0"
  const panelStyle = browserFullscreen
    ? { flex: `${browserFullscreenRightPercent} 1 0%` }
    : isFullscreen
      ? undefined
      : {
          ...(previewSidebarWidth === undefined ? undefined : getThreadPreviewWidthStyle(previewSidebarWidth)),
          width:
            rightModule === "btw" ? (sideWidth ?? defaultSideWidth) :
            rightModule === "browser" ? (narrowChrome ? chromeWidth : browserRightWidth ?? defaultBrowserWidth) : rightWidth,
          maxWidth: rightModule === "btw" ? `calc(65% + ${sideWidthOffset * 0.65}px)` : undefined
        }

  const applyNormalPanelWidth = useCallback((width: number | string) => {
    const panel = rightPanelContainerRef.current
    const cssWidth = typeof width === "number" ? `${width}px` : width
    if (panel) panel.style.width = cssWidth
  }, [])

  const applyBrowserFullscreenSplit = useCallback((rightPercent: number) => {
    const main = rightPanelMainRef.current
    const panel = rightPanelContainerRef.current
    if (main) main.style.flex = `${100 - rightPercent} 1 0%`
    if (panel) panel.style.flex = `${rightPercent} 1 0%`
  }, [])

  const handleRightResizeStart = useCallback(() => {
    rightDragStartRef.current = previewSidebarWidth === undefined ? null :
      (rightPanelContainerRef.current?.getBoundingClientRect().width ?? null)
    browserFullscreenSplitStartRef.current = null
  }, [previewSidebarWidth])

  const handleRightResizeEnd = useCallback(() => {
    if (browserFullscreen) {
      setBrowserFullscreenRightPercent(browserFullscreenRightPercentRef.current)
    } else if (rightModule === "btw") {
      setSideWidth(sideWidthRef.current)
    } else if (rightModule === "browser") {
      setBrowserRightWidth(browserRightWidthRef.current)
    } else {
      setRightWidth(rightWidthRef.current)
    }
  }, [browserFullscreen, rightModule])

  const handleRightResize = useCallback(
    (totalDelta: number) => {
      if (browserFullscreen) {
        if (!browserFullscreenSplitStartRef.current) {
          browserFullscreenSplitStartRef.current = {
            rightPercent: browserFullscreenRightPercentRef.current,
            width: rightPanelSplitRef.current?.clientWidth || window.innerWidth
          }
        }
        const { rightPercent, width } = browserFullscreenSplitStartRef.current
        const nextPercent = rightPercent - (totalDelta / Math.max(1, width)) * 100
        const boundedPercent = Math.min(
          BROWSER_FULLSCREEN_MAX_PANEL_PERCENT,
          Math.max(BROWSER_FULLSCREEN_MIN_PANEL_PERCENT, nextPercent)
        )
        browserFullscreenRightPercentRef.current = boundedPercent
        applyBrowserFullscreenSplit(boundedPercent)
        return
      }

      if (rightDragStartRef.current === null) {
        rightDragStartRef.current =
          rightModule === "btw" ? (rightPanelContainerRef.current?.getBoundingClientRect().width ?? RIGHT_DEFAULT) :
          rightModule === "browser"
            ? (browserRightWidthRef.current ??
              (rightPanelSplitRef.current?.clientWidth || window.innerWidth) * 0.5)
            : rightWidthRef.current
      }
      const nextWidth = Math.min(
        RIGHT_MAX,
        Math.max(RIGHT_MIN, rightDragStartRef.current - totalDelta)
      )
      if (rightModule === "btw") {
        sideWidthRef.current = nextWidth
      } else if (rightModule === "browser") {
        browserRightWidthRef.current = nextWidth
      } else {
        rightWidthRef.current = nextWidth
      }
      applyNormalPanelWidth(nextWidth)
    },
    [applyBrowserFullscreenSplit, applyNormalPanelWidth, browserFullscreen, rightModule]
  )

  const handlePreviewExpand = useCallback(() => {
    const previousWidth = rightWidthRef.current
    if (previewCollapsedWidthRef.current === null) {
      previewCollapsedWidthRef.current = previousWidth
    }
    const target = Math.round(window.innerWidth * RIGHT_PREVIEW_EXPAND_VW)
    rightWidthRef.current = Math.min(RIGHT_MAX, Math.max(previousWidth, target))
    applyNormalPanelWidth(rightWidthRef.current)
    setRightWidth(rightWidthRef.current)
  }, [applyNormalPanelWidth])

  const handlePreviewCollapse = useCallback(() => {
    if (previewCollapsedWidthRef.current === null) return
    rightWidthRef.current = previewCollapsedWidthRef.current
    applyNormalPanelWidth(rightWidthRef.current)
    setRightWidth(rightWidthRef.current)
    previewCollapsedWidthRef.current = null
  }, [applyNormalPanelWidth])

  useLayoutEffect(() => {
    if (rightModule === "work") {
      handlePreviewCollapse()
      return
    }
    if (rightModule === "btw") {
      setPreviewFullscreen(false)
      setBrowserFullscreen(false)
      applyNormalPanelWidth(sideWidthRef.current ?? defaultSideWidth)
      return
    }
    if (rightModule === "browser") {
      applyNormalPanelWidth(narrowChrome ? chromeWidth : browserRightWidthRef.current ?? defaultBrowserWidth)
      return
    }
    handlePreviewExpand()
  }, [applyNormalPanelWidth, handlePreviewCollapse, handlePreviewExpand, rightModule, defaultSideWidth, defaultBrowserWidth, narrowChrome, chromeWidth])

  useEffect(() => {
    const restoreBrowserPanelWidth = (event: Event): void => {
      if (narrowChrome) return
      const requestedWidth = (event as CustomEvent<{ panelWidth?: number }>).detail?.panelWidth
      const width =
        typeof requestedWidth === "number" && Number.isFinite(requestedWidth) && requestedWidth > 0
          ? Math.min(RIGHT_MAX, Math.max(RIGHT_MIN, requestedWidth))
          : null
      browserRightWidthRef.current = width
      setBrowserRightWidth(width)
      if (rightModule === "browser") applyNormalPanelWidth(width ?? defaultBrowserWidth)
    }
    window.addEventListener(BROWSER_PANEL_RESTORE_WIDTH_EVENT, restoreBrowserPanelWidth)
    return () =>
      window.removeEventListener(BROWSER_PANEL_RESTORE_WIDTH_EVENT, restoreBrowserPanelWidth)
  }, [applyNormalPanelWidth, defaultBrowserWidth, narrowChrome, rightModule])

  useEffect(() => {
    const handleMouseUp = (): void => {
      rightDragStartRef.current = null
      browserFullscreenSplitStartRef.current = null
    }
    const handleWindowBlur = (): void => handleMouseUp()
    document.addEventListener("mouseup", handleMouseUp)
    window.addEventListener("blur", handleWindowBlur)
    return () => {
      document.removeEventListener("mouseup", handleMouseUp)
      window.removeEventListener("blur", handleWindowBlur)
    }
  }, [])

  return {
    rightPanelSplitRef,
    rightPanelMainRef,
    rightPanelContainerRef,
    previewFullscreen,
    browserFullscreen,
    showRightResizeHandle,
    mainClassName,
    mainStyle,
    panelClassName,
    panelStyle,
    handleRightResizeStart,
    handleRightResize,
    handleRightResizeEnd,
    setPreviewFullscreen,
    setBrowserFullscreen
  }
}
