import { EventEmitter } from "node:events"
import { afterEach, expect, it, vi } from "vitest"
import { captureDesignPage } from "./page-capture"

const runtime = vi.hoisted(() => ({
  browser: vi.fn(),
  window: vi.fn(),
  session: vi.fn(),
  frameFromId: vi.fn(),
  captureFrames: vi.fn()
}))

vi.mock("electron", () => ({ BrowserWindow: runtime.window, webFrameMain: { fromId: runtime.frameFromId } }))
vi.mock("../../browser/core/browser-profile-session", () => ({
  getBuiltinBrowserSession: runtime.session
}))
vi.mock("./frame-capture", () => ({ captureFrameTree: runtime.captureFrames }))
vi.mock("../../browser/core/browser-service-registry", () => ({ getGlobalBrowserService: runtime.browser }))

const url = "https://intranet.test/dashboard"
const request = { source: "url" as const, url, requestId: "capture", workspacePath: "/workspace" }

function fixture() {
  const session = Object.assign(new EventEmitter(), { getUserAgent: () => "Built-in browser" })
  const contents = Object.assign(new EventEmitter(), {
    session,
    loadURL: vi.fn<() => Promise<void>>(),
    setWindowOpenHandler: vi.fn(),
    setUserAgent: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn().mockResolvedValue(true),
    isLoading: () => true,
    stop: vi.fn(),
    getURL: () => url,
    isDestroyed: () => false
  })
  const window = { webContents: contents, destroy: vi.fn(), isDestroyed: () => false }
  runtime.window.mockImplementation(function () { return window })
  runtime.session.mockReturnValue(session)
  runtime.captureFrames.mockResolvedValue({
    snapshot: { url, html: "<p>Dashboard</p>", textLength: 9, warnings: [] },
    viewport: { width: 800, height: 600 },
    assertCurrent: vi.fn(),
    dispose: vi.fn()
  })
  return { window, contents, session }
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

it("captures the usable Canvas page when resource loading stalls after DOM ready", async () => {
  vi.useFakeTimers()
  const { window, contents, session } = fixture()
  const loading = Promise.withResolvers<void>()
  contents.loadURL.mockReturnValue(loading.promise)
  const result = captureDesignPage(request, new AbortController().signal, vi.fn(), { canvas: true })
  contents.emit("dom-ready")
  await vi.advanceTimersByTimeAsync(4_000)
  const page = await result
  expect(page.warnings.map(({ code }) => code)).toContain("resource_load_timeout")
  expect(page.viewport).toEqual({ width: 800, height: 600 })
  expect(contents.stop).toHaveBeenCalledOnce()
  expect(runtime.window).toHaveBeenCalledWith(expect.objectContaining({
    webPreferences: expect.objectContaining({ session, sandbox: true, nodeIntegration: false })
  }))

  const event = { preventDefault: vi.fn() }
  session.emit("will-download", event, {}, {})
  expect(event.preventDefault).not.toHaveBeenCalled()
  session.emit("will-download", event, {}, contents)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  page.dispose()
  expect(session.listenerCount("will-download")).toBe(0)
  expect(contents.listenerCount("dom-ready")).toBe(0)
  expect(window.destroy).toHaveBeenCalledOnce()
})

it("keeps a failed main navigation fatal and tears down the Canvas capture", async () => {
  const { window, contents, session } = fixture()
  contents.loadURL.mockRejectedValue(new Error("main navigation failed"))
  await expect(captureDesignPage(request, new AbortController().signal, vi.fn(), { canvas: true }))
    .rejects.toThrow("main navigation failed")
  expect(runtime.captureFrames).not.toHaveBeenCalled()
  expect(contents.stop).not.toHaveBeenCalled()
  expect(window.destroy).toHaveBeenCalledOnce()
  expect(session.listenerCount("will-download")).toBe(0)
})

it("propagates cancellation while waiting for Canvas resources", async () => {
  const { contents } = fixture()
  const controller = new AbortController()
  contents.loadURL.mockReturnValue(Promise.withResolvers<void>().promise)
  const result = captureDesignPage(request, controller.signal, vi.fn(), { canvas: true })
  contents.emit("dom-ready")
  controller.abort(new Error("cancelled"))
  await expect(result).rejects.toThrow("cancelled")
  expect(runtime.captureFrames).not.toHaveBeenCalled()
  expect(contents.listenerCount("dom-ready")).toBe(0)
})

it("tracks a failed child navigation by its frame-tree ID", async () => {
  const { contents } = fixture()
  const activeFrame = { frameTreeNodeId: 42, detached: false, isDestroyed: () => false }
  runtime.frameFromId.mockReturnValue(activeFrame)
  contents.loadURL.mockImplementation(async () => {
    contents.emit("did-fail-provisional-load", {}, -324, "ERR_EMPTY_RESPONSE", url + "/frame", false, 7, 9)
    contents.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", url + "/cancelled", false, 7, 10)
  })
  const page = await captureDesignPage(request, new AbortController().signal, vi.fn(), { canvas: true })
  expect(runtime.frameFromId).toHaveBeenCalledExactlyOnceWith(7, 9)
  expect(runtime.captureFrames).toHaveBeenCalledWith(contents, expect.any(AbortSignal),
    { failedFrameIds: new Set([42]) }, false)
  page.dispose()
  expect(contents.listenerCount("did-fail-provisional-load")).toBe(0)
})

it.each([401, 403])("recognizes an already-loaded HTTP %d in the visible browser", async (status) => {
  const { contents } = fixture()
  const getDocumentHttpStatus = vi.fn().mockReturnValue(status)
  const release = vi.fn()
  runtime.browser.mockReturnValue({ getWebContents: () => contents, getDocumentHttpStatus, beginAutomation: () => release })
  runtime.captureFrames.mockResolvedValueOnce({
    snapshot: { url, html: "", textLength: 0, warnings: [] },
    assertCurrent: vi.fn(),
    dispose: vi.fn()
  })
  const page = await captureDesignPage({ ...request, source: "current-browser" },
    new AbortController().signal, vi.fn(), { canvas: true })
  expect(getDocumentHttpStatus).toHaveBeenCalledWith(contents)
  expect(page.snapshot.restrictedReason).toContain(`HTTP ${status}`)
  expect(contents.loadURL).not.toHaveBeenCalled()
  expect(release).not.toHaveBeenCalled()
  page.dispose()
  expect(release).toHaveBeenCalledOnce()
})

it("captures a current page when the browser only exposes web contents", async () => {
  const { contents } = fixture()
  runtime.browser.mockReturnValue({ getWebContents: () => contents })
  const page = await captureDesignPage({ ...request, source: "current-browser" },
    new AbortController().signal, vi.fn(), { canvas: true })
  expect(page.snapshot.restrictedReason).toBeUndefined()
  page.dispose()
})

it("rejects a restricted-page retry after the same URL has been reloaded", async () => {
  const { contents } = fixture()
  runtime.browser.mockReturnValue({ getWebContents: () => contents, getState: () => ({ documentGeneration: 4 }) })
  await expect(captureDesignPage({
    ...request, source: "current-browser", documentGeneration: 3, allowRestrictedPage: true
  }, new AbortController().signal, vi.fn(), { canvas: true })).rejects.toThrow("网页已切换")
  expect(contents.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled()
})
