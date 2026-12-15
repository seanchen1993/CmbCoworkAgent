import type { WebContents } from "electron"
import { afterEach, expect, it, vi } from "vitest"
import { captureWebPage } from "./capture-web-page"

afterEach(() => vi.useRealTimers())

function page() {
  const frame = Promise.withResolvers<Electron.NativeImage>()
  const contents = {
    invalidate: vi.fn(),
    getBackgroundThrottling: () => true,
    setBackgroundThrottling: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => true),
    isDestroyed: () => false,
    capturePage: vi.fn(() => frame.promise)
  }
  return { frame, contents, page: contents as unknown as WebContents }
}

it("shares one native frame among concurrent callers and restores throttling", async () => {
  const p = page()
  const first = captureWebPage(p.page)
  expect(captureWebPage(p.page)).toBe(first)
  const image = {} as Electron.NativeImage
  p.frame.resolve(image)
  await expect(first).resolves.toBe(image)
  expect(p.contents.capturePage).toHaveBeenCalledOnce()
  expect(p.contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]])
})

it("restores throttling on timeout without starting more captures while the native frame is pending", async () => {
  vi.useFakeTimers()
  const p = page()
  const first = captureWebPage(p.page)
  const timedOut = expect(first).rejects.toThrow("截图超时")
  await vi.advanceTimersByTimeAsync(4100)
  await timedOut
  expect(captureWebPage(p.page)).toBe(first)
  expect(p.contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]])
  p.frame.resolve({} as Electron.NativeImage)
  await vi.advanceTimersByTimeAsync(1)
  await captureWebPage(p.page)
  expect(p.contents.capturePage).toHaveBeenCalledTimes(2)
})
