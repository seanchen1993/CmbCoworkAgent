import { captureFrameTree, type CaptureFrameTree } from "./frame-capture"
import { BrowserWindow, webFrameMain, type DownloadItem, type WebContents } from "electron"
import { getBuiltinBrowserSession } from "../../browser/core/browser-profile-session"
import { getGlobalBrowserService } from "../../browser/core/browser-service-registry"
import type {
  DesignImportRequest,
  DesignImportProgress,
  DesignImportWarning
} from "../../../shared/design-url-import"
import { type CapturedPageSnapshot } from "./page-snapshot"
import { extractDesignStyleSnapshot, type DesignStyleSnapshot } from "./system-style-snapshot"
import { validateCanvasWebUrl } from "./canvas/dom-origin"

export function abortableCapture<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

/** A bounded settling probe; long-polling and animations never block forever. */
export async function waitForDesignPage(captureCurrentState = false): Promise<boolean> {
  const start = Date.now()
  let changed = Date.now()
  const observer = new MutationObserver(() => {
    changed = Date.now()
  })
  observer.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true
  })
  try {
    const fonts = document.fonts?.ready ?? Promise.resolve()
    await Promise.race([fonts, new Promise((resolve) => setTimeout(resolve, 1500))])
    while (Date.now() - start < 8000) {
      const meaningful =
        !!document.body &&
        (document.body.innerText.trim().length > 0 ||
          [...document.querySelectorAll("img,canvas,svg,video,iframe")].some(
            (node) => node.getClientRects().length > 0
          ))
      const imagesReady = [...document.images]
        .filter((image) => {
          const rect = image.getBoundingClientRect()
          return rect.bottom > 0 && rect.top < innerHeight
        })
        .every((image) => image.complete)
      const elapsed = Date.now() - start
      if (meaningful && (imagesReady || elapsed > 4000) && Date.now() - changed >= 800) return true
      if (captureCurrentState && meaningful && elapsed >= 2_000) return false
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return false
  } finally {
    observer.disconnect()
  }
}

async function loadCanvasPage(contents: WebContents, url: string, signal: AbortSignal): Promise<boolean> {
  const pendingResources = Promise.withResolvers<false>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const onDomReady = () => {
    clearTimeout(timer)
    timer = setTimeout(() => pendingResources.resolve(false), 4_000)
  }
  const onNavigation = (_event: Electron.Event, _url: string, inPlace: boolean, main: boolean) => {
    if (main && !inPlace) clearTimeout(timer)
  }
  contents.on("dom-ready", onDomReady)
  contents.on("did-start-navigation", onNavigation)
  try {
    signal.throwIfAborted()
    const loaded = await abortableCapture(
      Promise.race([contents.loadURL(url).then(() => true), pendingResources.promise]),
      signal
    )
    signal.throwIfAborted()
    if (!loaded && contents.isLoading()) contents.stop()
    return loaded
  } finally {
    clearTimeout(timer)
    contents.removeListener("dom-ready", onDomReady)
    contents.removeListener("did-start-navigation", onNavigation)
  }
}

export interface DesignCapturedPage {
  styles?: DesignStyleSnapshot
  snapshot: CapturedPageSnapshot
  viewport?: { width: number; height: number }
  screenshot: Buffer
  warnings: DesignImportWarning[]
  readBlob: (url: string, frameId?: string) => Promise<string | null>
  assertCurrent: () => void
  dispose: () => void
}

export async function captureDesignPage(
  request: DesignImportRequest,
  signal: AbortSignal,
  progress: (stage: DesignImportProgress["stage"], message: string) => void,
  options?: { includeDesignStyles?: boolean; canvas?: boolean }
): Promise<DesignCapturedPage> {
  signal.throwIfAborted()
  const canvas = options?.canvas
  let frames: CaptureFrameTree | undefined
  let window: BrowserWindow | null = null
  let contents: WebContents
  let releaseBrowser: (() => void) | undefined
  let httpStatus = 200
  if (request.source === "current-browser") {
    const browser = getGlobalBrowserService()
    const current = browser?.getWebContents()
    if (!browser || !current || !/^https?:\/\//i.test(current.getURL()))
      throw new Error("请先在内置浏览器中打开要还原的网页")
    if (request.documentGeneration !== undefined &&
      request.documentGeneration !== browser?.getState().documentGeneration)
      throw new Error("网页已切换，请重新确认当前页面")
    if (canvas) validateCanvasWebUrl(current.getURL())
    contents = current
    httpStatus = browser.getDocumentHttpStatus?.(contents) ?? httpStatus
    releaseBrowser = browser.beginAutomation?.()
  } else {
    if (canvas) validateCanvasWebUrl(request.url!)
    const browserSession = getBuiltinBrowserSession()
    window = new BrowserWindow({
      show: false,
      useContentSize: true,
      width: request.viewport?.width ?? 1440,
      height: request.viewport?.height ?? 1000,
      webPreferences: {
        session: browserSession,
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true
      }
    })
    contents = window.webContents
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    contents.setUserAgent(browserSession.getUserAgent())
  }
  const ownedWindow = window
  const failure = new AbortController()
  const combined = AbortSignal.any([signal, failure.signal])
  let locked = request.source === "current-browser"
  let disposed = false
  let unavailableFrame = false
  const failedFrameIds = new Set<number>()
  const onNavigation = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (event.isMainFrame && locked) failure.abort(new Error("抓取期间页面发生跳转，请重新抓取当前页"))
    if (!canvas || event.isSameDocument) return
    if (event.isMainFrame) {
      failedFrameIds.clear()
      unavailableFrame = false
    } else if (event.frame) {
      failedFrameIds.delete(event.frame.frameTreeNodeId)
    }
  }
  const onFrameLoadFailed = (
    _event: Electron.Event, code: number, _description: string, _url: string,
    main: boolean, processId: number, routingId: number
  ) => {
    // ERR_ABORTED also fires for replaced navigations and when the capture stops loading resources.
    if (main || code === -3) return
    const frame = webFrameMain.fromId(processId, routingId)
    if (frame && !frame.detached && !frame.isDestroyed()) failedFrameIds.add(frame.frameTreeNodeId)
    else unavailableFrame = true
  }
  const onFrameNavigate = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    if (!event.isMainFrame && ["about:blank", "about:srcdoc"].includes(event.url)) return
    try {
      validateCanvasWebUrl(event.url)
    } catch (error) {
      event.preventDefault()
      if (event.isMainFrame) failure.abort(error)
      else unavailableFrame = true
    }
  }
  const captureSession = canvas && ownedWindow ? contents.session : undefined
  const denyDownload = (event: Electron.Event, _item: DownloadItem, source: WebContents) => {
    if (source === contents) event.preventDefault()
  }
  const onGone = () => failure.abort(new Error("抓取页面已关闭或渲染进程退出"))
  const onNavigated = (_event: unknown, _url: string, status: number) => {
    httpStatus = status
  }
  contents.on("did-start-navigation", onNavigation)
  if (canvas) {
    contents.on("did-fail-load", onFrameLoadFailed)
    contents.on("did-fail-provisional-load", onFrameLoadFailed)
  }
  if (captureSession) {
    contents.on("will-frame-navigate", onFrameNavigate)
    contents.on("will-redirect", onFrameNavigate)
    captureSession.prependListener("will-download", denyDownload)
  }
  contents.on("did-navigate", onNavigated)
  contents.on("render-process-gone", onGone)
  contents.on("destroyed", onGone)
  const dispose = () => {
    if (disposed) return
    disposed = true
    releaseBrowser?.()
    frames?.dispose()
    contents.removeListener("did-start-navigation", onNavigation)
    contents.removeListener("did-fail-load", onFrameLoadFailed)
    contents.removeListener("did-fail-provisional-load", onFrameLoadFailed)
    contents.removeListener("will-frame-navigate", onFrameNavigate)
    contents.removeListener("will-redirect", onFrameNavigate)
    captureSession?.removeListener("will-download", denyDownload)
    contents.removeListener("did-navigate", onNavigated)
    contents.removeListener("render-process-gone", onGone)
    contents.removeListener("destroyed", onGone)
    if (ownedWindow && !ownedWindow.isDestroyed()) ownedWindow.destroy()
  }
  const abort = () => {
    if (ownedWindow && !ownedWindow.isDestroyed()) ownedWindow.destroy()
  }
  combined.addEventListener("abort", abort, { once: true })
  const execute = <T>(source: string): Promise<T> =>
    abortableCapture(
      contents.executeJavaScriptInIsolatedWorld(998, [{ code: source }]) as Promise<T>,
      combined
    )
  try {
    progress(
      "loading",
      request.source === "current-browser" ? "读取内置浏览器当前页" : "使用浏览器登录态加载网页"
    )
    let loaded = true
    if (ownedWindow) {
      const loadDeadline = AbortSignal.any([combined, AbortSignal.timeout(30_000)])
      if (canvas) loaded = await loadCanvasPage(contents, request.url!, loadDeadline)
      else await abortableCapture(contents.loadURL(request.url!), loadDeadline)
    } else if (canvas) {
      loaded = !contents.isLoading()
    }
    progress("waiting_render", "等待页面内容、字体和图片渲染")
    const captureCurrentState =
      request.source === "current-browser" && !options?.includeDesignStyles
    const settled = loaded && await execute<boolean>(
      `(${waitForDesignPage.toString()})(${captureCurrentState})`
    )
    locked = true
    const url = contents.getURL()
    progress("extracting", "提取页面内容和样式")
    if (canvas) validateCanvasWebUrl(url)
    frames = await captureFrameTree(contents, combined, canvas ? { failedFrameIds } : undefined,
      canvas ? request.includeInteractionRecording === true : request.includeInteractionRecording !== false)
    const snapshot = frames.snapshot
    if (canvas) validateCanvasWebUrl(snapshot.url)
    else if (!/^https?:\/\//i.test(snapshot.url)) throw new Error("仅支持抓取 HTTP 或 HTTPS 网页")
    if (Buffer.byteLength(snapshot.html) > 15 * 1024 * 1024)
      throw new Error("页面快照超过 15MB，请缩小页面范围")
    if ([401, 403, 429].includes(httpStatus))
      snapshot.restrictedReason ||= `页面返回 HTTP ${httpStatus}，请在浏览器中检查登录或访问限制。`
    else if (httpStatus >= 400) throw new Error(`页面加载失败：HTTP ${httpStatus}`)
    if (!snapshot.textLength && !snapshot.restrictedReason && !/<(?:img|svg|canvas|video|iframe)\b/i.test(snapshot.html))
      throw new Error("页面没有可还原的正文或图像")
    const screenshot = canvas ? Buffer.alloc(0) : (await abortableCapture(contents.capturePage(), combined)).toPNG()
    const styles = options?.includeDesignStyles
      ? await execute<DesignStyleSnapshot>(`(${extractDesignStyleSnapshot.toString()})()`)
      : undefined
    const assertCurrent = () => {
      combined.throwIfAborted()
      frames?.assertCurrent()
      if (contents.isDestroyed() || contents.getURL() !== url)
        throw new Error("来源页面已改变，请重新抓取")
    }
    const warnings: DesignImportWarning[] = []
    if (!loaded) warnings.push({ code: "resource_load_timeout", message: "部分网页资源加载未完成，已保留可读取的页面内容。" })
    else if (!settled) warnings.push({ code: "render_unsettled", message: "页面仍在变化，已保存当前可见状态。" })
    if (unavailableFrame) warnings.push({ code: "frame_unavailable", message: "部分嵌入页面地址不可读取，已保留布局占位。" })
    assertCurrent()
    return {
      viewport: canvas ? frames.viewport : undefined,
      styles,
      snapshot,
      screenshot,
      warnings,
      assertCurrent,
      readBlob: frames.readBlob,
      dispose: () => {
        combined.removeEventListener("abort", abort)
        dispose()
      }
    }
  } catch (error) {
    combined.removeEventListener("abort", abort)
    dispose()
    throw error
  }
}
