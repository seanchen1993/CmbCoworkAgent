import type { WebContents } from "electron"
import { afterEach, expect, it, vi } from "vitest"
import { captureFullPagePng, captureWebPage } from "./capture-web-page"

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

it("lets a task screenshot finish after the 4s preview limit under its own deadline", async () => {
  vi.useFakeTimers()
  const p = page()
  const request = new AbortController()
  const pending = captureWebPage(p.page, request.signal)
  await vi.advanceTimersByTimeAsync(59_000)
  const image = {} as Electron.NativeImage
  p.frame.resolve(image)
  await expect(pending).resolves.toBe(image)
  expect(p.contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]])
})

it("does not reuse a timed-out preview as a task screenshot", async () => {
  vi.useFakeTimers()
  const p = page()
  const preview = expect(captureWebPage(p.page)).rejects.toThrow("截图超时")
  await vi.advanceTimersByTimeAsync(4001)
  await preview
  const image = {} as Electron.NativeImage
  p.contents.capturePage.mockResolvedValueOnce(image)
  await expect(captureWebPage(p.page, new AbortController().signal)).resolves.toBe(image)
  p.frame.resolve({} as Electron.NativeImage)
})

it("restores throttling on cancellation without starting a delayed paint", async () => {
  vi.useFakeTimers()
  const p = page()
  const request = new AbortController()
  p.contents.executeJavaScriptInIsolatedWorld.mockReturnValueOnce(new Promise(() => {}))
  const pending = captureWebPage(p.page, request.signal)
  request.abort(new Error("cancelled"))
  await expect(pending).rejects.toThrow("cancelled")
  await vi.advanceTimersByTimeAsync(200)
  expect(p.contents.capturePage).not.toHaveBeenCalled()
  expect(p.contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]])
})

it("a late viewport frame cannot replace a retry or reset its throttling", async () => {
  vi.useFakeTimers()
  const p = page()
  const request = new AbortController()
  const pending = captureWebPage(p.page, request.signal)
  await vi.advanceTimersByTimeAsync(1)
  request.abort(new Error("deadline"))
  await expect(pending).rejects.toThrow("deadline")
  const next = Promise.withResolvers<Electron.NativeImage>()
  p.contents.capturePage.mockReturnValueOnce(next.promise)
  const retry = captureWebPage(p.page, new AbortController().signal)
  p.frame.resolve({} as Electron.NativeImage)
  await vi.advanceTimersByTimeAsync(1)
  expect(p.contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true], [false]])
  const image = {} as Electron.NativeImage
  next.resolve(image)
  await expect(retry).resolves.toBe(image)
  expect(p.contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true], [false], [true]])
})

it.each(["Page.getLayoutMetrics", "Page.captureScreenshot"])(
  "cancels a stalled %s and never restores scroll from a late response", async (stage) => {
    const request = new AbortController()
    const response = Promise.withResolvers<unknown>()
    const metrics = {
      cssVisualViewport: { zoom: 1 }, cssLayoutViewport: { pageX: 0, pageY: 50 },
      cssContentSize: { x: 0, y: 0, width: 100, height: 200 }, contentSize: { width: 100, height: 200 }
    }
    const debug = {
      isAttached: () => true,
      sendCommand: vi.fn(async (method: string) => method === stage ? response.promise : metrics)
    }
    const execute = vi.fn(async () => 123)
    const contents = {
      debugger: debug, getZoomFactor: () => 1, isDestroyed: () => false,
      executeJavaScriptInIsolatedWorld: execute
    } as unknown as WebContents
    const pending = captureFullPagePng(contents, undefined, request.signal)
    await vi.waitFor(() => expect(debug.sendCommand.mock.calls.at(-1)?.[0]).toBe(stage))
    request.abort(new Error("cancelled"))
    await expect(pending).rejects.toThrow("cancelled")
    response.resolve(stage === "Page.getLayoutMetrics" ? metrics : { data: "aW1hZ2U=" })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(debug.sendCommand.mock.calls.at(-1)?.[0]).toBe(stage)
    expect(execute).toHaveBeenCalledTimes(stage === "Page.getLayoutMetrics" ? 0 : 1)
  }
)
