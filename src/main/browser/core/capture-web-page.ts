/** Screenshot helpers are used by Bot and Browser Panel. Capture only the
 * supplied WebContents; check both callers when changing this module. */
import type { WebContents } from "electron"
import { withPageDebugger } from "../cdp/electron-page-scope"

/** Wake only this page's compositor. Multiple requests share a frame until capture finishes. */
const captures = new WeakMap<WebContents, Promise<Electron.NativeImage>>()

export function captureWebPage(contents: WebContents): Promise<Electron.NativeImage> {
  const pending = captures.get(contents)
  if (pending) return pending
  const throttled = contents.getBackgroundThrottling()
  contents.setBackgroundThrottling(false)
  // Hidden / occluded pages can have no compositor surface until the next invalidation.
  contents.invalidate()
  const frame = (async () => {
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
    return contents.capturePage(undefined, { stayHidden: true })
  })().finally(() => {
    captures.delete(contents)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = Promise.race([
    frame,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("浏览器页面截图超时")), 4000)
    })
  ]).finally(() => {
    clearTimeout(timer)
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(throttled)
  })
  captures.set(contents, result)
  return result
}

/** Capture the document at its layout resolution without resizing or scrolling the view. */
export function captureFullPagePng(contents: WebContents, maxPixels = 64 * 1024 * 1024): Promise<Buffer> {
  return withPageDebugger(contents, async (debug) => {
    let metrics = await debug.sendCommand("Page.getLayoutMetrics")
    // Electron applies a zoom change in the renderer asynchronously. A capture initiated
    // immediately after switching the device preset should use the new layout.
    for (let i = 0; i < 6 && Math.abs(metrics.cssVisualViewport.zoom - contents.getZoomFactor()) > 0.001; i++) {
      await new Promise((resolve) => setTimeout(resolve, 16))
      metrics = await debug.sendCommand("Page.getLayoutMetrics")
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
      ? await contents.executeJavaScriptInIsolatedWorld(world, [{ code: "performance.timeOrigin" }])
      : undefined
    try {
      const { data } = await debug.sendCommand("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: {
          x: x * zoom, y: y * zoom, width: width * zoom, height: height * zoom, scale: rasterScale
        }
      })
      return Buffer.from(data, "base64")
    } finally {
      // Chromium may reset the scroll offset while restoring the viewport after capture.
      // A navigation during capture must never scroll the replacement document.
      if (timeOrigin !== undefined && !contents.isDestroyed()) {
        await contents.executeJavaScriptInIsolatedWorld(world, [{
          code: `if (performance.timeOrigin === ${timeOrigin}) window.scrollTo({ left: ${pageX}, top: ${pageY}, behavior: "instant" })`
        }]).catch(() => {})
      }
    }
  })
}
