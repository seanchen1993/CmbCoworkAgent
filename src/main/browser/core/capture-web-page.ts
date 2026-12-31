/** Screenshot helpers are used by Bot and Browser Panel. Capture only the
 * supplied WebContents; check both callers when changing this module. */
import type { WebContents } from "electron"
import { waitForAbort } from "../../utils/wait-for-abort"
import { withPageDebugger } from "../cdp/electron-page-scope"

/** Previews share a short-lived request. Task PNGs have an independent owner and deadline. */
const captures = new WeakMap<WebContents, Promise<Electron.NativeImage>>()

export function captureWebPage(contents: WebContents, signal?: AbortSignal): Promise<Electron.NativeImage> {
  signal?.throwIfAborted()
  const pending = !signal && captures.get(contents)
  if (pending) return pending
  const throttled = contents.getBackgroundThrottling()
  contents.setBackgroundThrottling(false)
  // Hidden / occluded pages can have no compositor surface until the next invalidation.
  const frame = (async () => {
    contents.invalidate()
    // Wait for a composited frame after scrolling or changing a background page.
    // A blocked renderer must not delay the native preview or wait for web fonts.
    let paintTimeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        contents
          .executeJavaScriptInIsolatedWorld(1001, [
            {
              code: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))"
            }
          ])
          .catch(() => {}),
        new Promise((resolve) => {
          paintTimeout = setTimeout(resolve, 100)
        })
      ])
    } finally {
      clearTimeout(paintTimeout)
    }
    signal?.throwIfAborted()
    return contents.capturePage(undefined, { stayHidden: true })
  })().finally(() => {
    if (!signal) captures.delete(contents)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = signal ? waitForAbort(frame, signal) : Promise.race([
    frame,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("浏览器页面截图超时")), 4000)
    })
  ])
  const restored = result.finally(() => {
    clearTimeout(timer)
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(throttled)
  })
  if (!signal) captures.set(contents, restored)
  return restored
}

/** Capture the document at its layout resolution without resizing or scrolling the view. */
export function captureFullPagePng(
  contents: WebContents,
  maxPixels = 64 * 1024 * 1024,
  signal?: AbortSignal
): Promise<Buffer> {
  signal?.throwIfAborted()
  return withPageDebugger(contents, async (debug) => {
    const layout = () => waitForAbort(debug.sendCommand("Page.getLayoutMetrics"), signal)
    let metrics = await layout()
    // Electron applies a zoom change in the renderer asynchronously. A capture initiated
    // immediately after switching the device preset should use the new layout.
    for (let i = 0; i < 6 && Math.abs(metrics.cssVisualViewport.zoom - contents.getZoomFactor()) > 0.001; i++) {
      await new Promise((resolve) => setTimeout(resolve, 16))
      signal?.throwIfAborted()
      metrics = await layout()
    }
    const { cssContentSize, contentSize, cssVisualViewport, cssLayoutViewport } = metrics
    const { x, y, width, height } = cssContentSize
    if (!(width > 0 && height > 0 && width * height <= maxPixels))
      throw new Error("页面尺寸超出整页截图范围，请截取当前视口")
    // CDP clips in device-independent pixels. Undo both preview zoom and display density
    // when rasterizing, so even a scaled desktop preview exports one pixel per CSS pixel.
    const zoom = cssVisualViewport.zoom ?? contents.getZoomFactor()
    const rasterScale = height >= width ? height / contentSize.height : width / contentSize.width
    const { pageX, pageY } = cssLayoutViewport
    // Inspect the document in an isolated world, independent of page scripts.
    const world = 1001
    const timeOrigin = pageX || pageY
      ? await waitForAbort(contents.executeJavaScriptInIsolatedWorld(world, [{ code: "performance.timeOrigin" }]), signal)
      : undefined
    try {
      signal?.throwIfAborted()
      const { data } = await waitForAbort(debug.sendCommand("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: {
          x: x * zoom, y: y * zoom, width: width * zoom, height: height * zoom, scale: rasterScale
        }
      }), signal)
      return Buffer.from(data, "base64")
    } finally {
      // Chromium may reset the scroll offset while restoring the viewport after capture.
      // A navigation during capture must never scroll the replacement document.
      if (timeOrigin !== undefined && !signal?.aborted && !contents.isDestroyed()) {
        await waitForAbort(contents.executeJavaScriptInIsolatedWorld(world, [{
          code: `if (performance.timeOrigin === ${timeOrigin}) window.scrollTo({ left: ${pageX}, top: ${pageY}, behavior: "instant" })`
        }]).catch(() => {}), signal)
      }
    }
  })
}
