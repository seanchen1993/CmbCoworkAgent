import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Page } from "playwright"
import type { BotBrowserEngine } from "./browser-engine"
import { startElectronBotBrowser } from "./electron-browser-engine"

const mocks = vi.hoisted(() => ({
  native: vi.fn(),
  connect: vi.fn(),
  profile: vi.fn(),
  isQuitting: vi.fn(() => false),
  capture: vi.fn(),
  fullPage: vi.fn(),
  read: vi.fn(),
  fromPath: vi.fn(),
  handle: vi.fn(),
  removeHandler: vi.fn(),
  create: vi.fn(),
  windows: [] as NativeWindow[]
}))
vi.mock("./browser-profile-directory", () => ({
  prepareBotBrowserDirectory: async (path: string) => path
}))
vi.mock("../app-tray", () => ({ isAppQuitting: mocks.isQuitting }))
vi.mock("electron", () => ({
  app: { getPath: () => "/synthetic/session" },
  session: { fromPath: mocks.fromPath },
  webContents: { fromDevToolsTargetId: mocks.native },
  ipcMain: { handle: mocks.handle, removeHandler: mocks.removeHandler }
}))
vi.mock("playwright", () => ({ chromium: { connectOverCDP: mocks.connect } }))
vi.mock("./browser-profile", () => ({ connectBotBrowserProfile: mocks.profile }))
vi.mock("../browser/core/wps-document", () => ({ readWpsDocumentText: mocks.read }))
vi.mock("../browser/core/capture-web-page", () => ({
  captureWebPage: mocks.capture,
  captureFullPagePng: mocks.fullPage
}))
vi.mock("../browser/cdp/electron-page-scope", () => ({
  ElectronPageScope: class {
    constructor(_profile: unknown, create: (...args: unknown[]) => unknown) {
      mocks.create.mockImplementation(create)
    }
    add = vi.fn()
    connect() {
      return { send: vi.fn(), close: vi.fn() }
    }
  }
}))
vi.mock("./browser-host-window", () => ({
  get BotBrowserWindow() {
    return NativeWindow
  }
}))

class NativeWindow extends EventEmitter {
  readonly targetId = String(mocks.windows.length + 1)
  closed = false
  visible = false
  readonly webContents = Object.assign(new EventEmitter(), {
    getTitle: () => "Same title",
    getURL: () => "https://example.test",
    targetId: this.targetId,
    isDestroyed: () => this.closed,
    focus: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    navigationHistory: { canGoBack: () => false, canGoForward: () => true }
  })
  readonly toolbar = { webContents: { mainFrame: {} } }
  constructor() {
    super()
    mocks.windows.push(this)
  }
  loadURL = vi.fn(async () => undefined)
  isDestroyed() {
    return this.closed
  }
  isVisible() {
    return this.visible
  }
  isMinimized() {
    return false
  }
  show() {
    this.visible = true
  }
  hide() {
    this.visible = false
  }
  destroy() {
    this.closed = true
    this.webContents.emit("destroyed")
    this.emit("closed")
  }
  setControl = vi.fn()
  presentPendingDialog = vi.fn(() => this.isVisible())
  focus = vi.fn()
  moveTop = vi.fn()
}

const flushStore = vi.fn().mockResolvedValue(undefined)
const flushStorageData = vi.fn()
const detachProfile = vi.fn()
const image = {
  isEmpty: () => false,
  getSize: () => ({ width: 640 }),
  toPNG: () => Buffer.from("png"),
  toJPEG: () => Buffer.from("jpeg")
}
let engine: BotBrowserEngine
beforeEach(async () => {
  vi.clearAllMocks()
  mocks.windows.length = 0
  mocks.fromPath.mockReturnValue({
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    flushStorageData,
    cookies: { flushStore }
  })
  mocks.native.mockImplementation((id) => mocks.windows.find((w) => w.targetId === id)?.webContents)
  mocks.profile.mockResolvedValue(detachProfile)
  mocks.capture.mockResolvedValue(image)
  const context = {
    newPage: async () => {
      const contents = await mocks.create("about:blank")
      return { targetId: contents.targetId, isClosed: contents.isDestroyed }
    },
    newCDPSession: async (page: { targetId: string }) => ({
      send: async () => ({ targetInfo: { targetId: page.targetId } }),
      detach: vi.fn(async () => {})
    })
  }
  mocks.connect.mockResolvedValue({ contexts: () => [context], close: vi.fn(async () => {}) })
  engine = await startElectronBotBrowser("/synthetic/bot-profile")
})
afterEach(async () => {
  await engine.close()
})

describe("in-process Bot browser", () => {
  it("opens pages on demand and reuses its original persistent profile", async () => {
    expect(mocks.fromPath).toHaveBeenCalledExactlyOnceWith("/synthetic/bot-profile")
    expect(mocks.windows).toHaveLength(0)
    expect(mocks.connect.mock.calls[0][0]).toMatchObject({ send: expect.any(Function) })
    await expect(startElectronBotBrowser("/synthetic/bot-profile")).rejects.toThrow("已有")
    await engine.createPage()
    await Promise.all([engine.close(), engine.close()])
    expect(detachProfile).toHaveBeenCalledOnce()
    expect(flushStore).toHaveBeenCalledOnce()
    expect(flushStorageData).toHaveBeenCalledOnce()
    expect(mocks.windows[0].closed).toBe(true)
    expect(mocks.removeHandler).toHaveBeenCalledExactlyOnceWith("bot-browser-toolbar-action")
  })
  it("releases the singleton after a stalled profile sync and disposes only its late subscription", async () => {
    await engine.close()
    const stale = Promise.withResolvers<() => void>()
    const dispose = vi.fn()
    const entered = Promise.withResolvers<void>()
    mocks.profile.mockImplementationOnce(() => {
      entered.resolve()
      return stale.promise
    })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const failed = expect(startElectronBotBrowser("/synthetic/bot-profile")).rejects.toThrow("启动超时")
      await entered.promise
      await vi.advanceTimersByTimeAsync(30_000)
      await failed
      engine = await startElectronBotBrowser("/synthetic/bot-profile")
      expect(engine.managesNewTabs).toBe(true)
      const page = await engine.createPage()
      stale.resolve(dispose)
      await new Promise<void>(done => setImmediate(done))
      expect(dispose).toHaveBeenCalledOnce()
      expect(detachProfile).toHaveBeenCalledOnce()
      expect(await engine.isContentPage!(page)).toBe(true)
    } finally {
      stale.resolve(dispose)
      vi.useRealTimers()
    }
  })

  it("uses native ownership for metadata, documents and captures on identical URLs", async () => {
    const first = await engine.createPage(),
      second = await engine.createPage()
    expect(await engine.getPageState(second)).toEqual({
      title: "Same title",
      canGoBack: false,
      canGoForward: true
    })
    await engine.readWpsDocument(second, { maxTextChars: 100 })
    expect(mocks.read).toHaveBeenCalledWith(mocks.windows[1].webContents, { maxTextChars: 100 })
    const result = await Promise.all([
      engine.capturePage(first),
      engine.capturePage(first),
      engine.capturePage(second, "png")
    ])
    expect(result.map((x) => x.toString())).toEqual(["jpeg", "jpeg", "png"])
    expect(mocks.capture).toHaveBeenCalledTimes(2)
    expect(mocks.capture).toHaveBeenCalledWith(mocks.windows[0].webContents)
    expect(mocks.capture).toHaveBeenCalledWith(mocks.windows[1].webContents, expect.any(AbortSignal))
    expect(mocks.windows.every((w) => !w.visible)).toBe(true)
    expect(
      await engine.isContentPage!({
        targetId: "not registered",
        isClosed: () => false
      } as unknown as Page)
    ).toBe(false)
  })
  it("uses a smaller sidebar thumbnail without downscaling the full viewer or delivery PNG", async () => {
    const page = await engine.createPage()
    const resize = vi.fn(({ width }: { width: number }) => ({ toJPEG: () => Buffer.from(String(width)) }))
    mocks.capture.mockResolvedValue({ ...image, getSize: () => ({ width: 1920 }), resize })
    const results = await Promise.all([
      engine.capturePage(page, "thumbnail"),
      engine.capturePage(page),
      engine.capturePage(page, "png")
    ])
    expect(results.map(buffer => buffer.toString())).toEqual(["640", "1280", "png"])
    expect(resize).toHaveBeenCalledTimes(2)
  })
  it("serializes formats per page and rejects empty and oversized attachments", async () => {
    const page = await engine.createPage(),
      capture = Promise.withResolvers<typeof image>()
    mocks.capture.mockReturnValueOnce(capture.promise)
    const preview = engine.capturePage(page),
      png = engine.capturePage(page, "png")
    await vi.waitFor(() => expect(mocks.capture).toHaveBeenCalledTimes(1))
    capture.resolve(image)
    expect((await preview).toString()).toBe("jpeg")
    expect((await png).toString()).toBe("png")
    mocks.capture.mockResolvedValueOnce({ ...image, isEmpty: () => true })
    await expect(engine.capturePage(page)).rejects.toThrow("为空")
    mocks.capture.mockResolvedValueOnce({ ...image, toPNG: () => ({ length: 19 * 1024 * 1024 }) })
    await expect(engine.capturePage(page, "png")).rejects.toThrow("大小")
  })
  it("cancels a queued capture without bypassing the active frame or blocking another page", async () => {
    const page = await engine.createPage()
    const other = await engine.createPage()
    const frame = Promise.withResolvers<typeof image>()
    mocks.capture.mockReturnValueOnce(frame.promise)
    const preview = engine.capturePage(page)
    await vi.waitFor(() => expect(mocks.capture).toHaveBeenCalledTimes(1))
    const controller = new AbortController()
    const cancelled = engine.capturePage(page, "png", controller.signal)
    controller.abort(new Error("stale"))
    await expect(cancelled).rejects.toThrow("stale")
    const next = engine.capturePage(page, "png")
    expect((await engine.capturePage(other, "png")).toString()).toBe("png")
    expect(mocks.capture).toHaveBeenCalledTimes(2)
    frame.resolve(image)
    expect((await preview).toString()).toBe("jpeg")
    expect((await next).toString()).toBe("png")
    expect(mocks.capture).toHaveBeenCalledTimes(3)
  })
  it("discards a stalled native lookup without letting a late response evict the replacement", async () => {
    const page = await engine.createPage()
    const late = Promise.withResolvers<Awaited<ReturnType<typeof engine.context.newCDPSession>>>()
    const lookup = vi.spyOn(engine.context, "newCDPSession").mockReturnValueOnce(late.promise)
    const controller = new AbortController()
    const pending = engine.capturePage(page, "png", controller.signal)
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce())
    controller.abort(new Error("stale"))
    await expect(pending).rejects.toThrow("stale")
    expect((await engine.capturePage(page, "png")).toString()).toBe("png")
    const send = vi.fn(), detach = vi.fn(async () => {})
    late.resolve({ send, detach } as unknown as Awaited<ReturnType<typeof engine.context.newCDPSession>>)
    await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce())
    expect(send).not.toHaveBeenCalled()
    expect(await engine.getTitle(page)).toBe("Same title")
    expect(lookup).toHaveBeenCalledTimes(2)
  })
  it.each([false, true])("retires only an interrupted hidden target (manual control %s)", async (manual) => {
    const page = await engine.createPage(), other = await engine.createPage()
    if (manual) await engine.show(page, 4)
    const controller = new AbortController()
    mocks.fullPage.mockImplementationOnce((_contents, _limit, signal: AbortSignal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    )
    const capture = engine.capturePage(page, "fullPagePng", controller.signal)
    await vi.waitFor(() => expect(mocks.fullPage).toHaveBeenCalledWith(
      mocks.windows[0].webContents, undefined, controller.signal
    ))
    controller.abort(new Error("deadline"))
    await expect(capture).rejects.toThrow("deadline")
    expect(mocks.windows[0].closed).toBe(!manual)
    expect(mocks.windows[1].closed).toBe(false)
    expect((await engine.capturePage(other)).toString()).toBe("jpeg")
  })
  it("destroys only the exact previously identified hidden page on a revoked close timeout", async () => {
    const old = await engine.createPage(), current = await engine.createPage()
    await engine.show(old, 1)
    expect(engine.destroyRevokedPage!(old)).toBe(false)
    await engine.hide()
    await engine.show(current, 2)
    expect(engine.destroyRevokedPage!({ ...old } as Page)).toBe(false)
    expect(mocks.windows[0].closed).toBe(false)
    expect(engine.destroyRevokedPage!(old)).toBe(true)
    expect(mocks.windows[0].closed).toBe(true)
    expect(engine.destroyRevokedPage!(old)).toBe(false)
    expect(mocks.windows[1].visible).toBe(true)
    expect(mocks.windows[1].closed).toBe(false)
  })
  it("validates the live toolbar frame, page and claim generation", async () => {
    const page = await engine.createPage(),
      w = mocks.windows[0],
      listener = vi.fn()
    const action = mocks.handle.mock.calls[0][1]
    engine.onToolbarAction!(listener)
    await expect(engine.show(page, -1)).rejects.toThrow("版本")
    expect(w.presentPendingDialog).not.toHaveBeenCalled()
    await engine.show(page, 3)
    expect(w.presentPendingDialog).toHaveReturnedWith(true)
    const sender = w.toolbar.webContents
    const event = { sender, senderFrame: sender.mainFrame }
    await action(event, { generation: 3, action: "return" })
    expect(listener).toHaveBeenCalledExactlyOnceWith(page, 3, { action: "return", url: undefined })
    await expect(
      action({ ...event, senderFrame: {} }, { generation: 3, action: "new" })
    ).rejects.toThrow()
    await expect(action(event, { generation: 2, action: "new" })).rejects.toThrow()
    await engine.hide()
    await expect(action(event, { generation: 3, action: "new" })).rejects.toThrow()
    expect(listener).toHaveBeenCalledOnce()
  })
  it("preserves a manually closed page and destroys just the crashed renderer's window", async () => {
    const page = await engine.createPage(),
      other = await engine.createPage()
    const listener = vi.fn(),
      preventDefault = vi.fn()
    engine.onWindowHidden(listener)
    await engine.show(page, 4)
    mocks.windows[0].emit("close", { preventDefault })
    expect(listener).toHaveBeenCalledExactlyOnceWith(page, 4)
    expect(preventDefault).toHaveBeenCalled()
    expect(await engine.isContentPage!(page)).toBe(true)
    mocks.isQuitting.mockReturnValueOnce(true)
    const quitEvent = { preventDefault: vi.fn() }
    mocks.windows[0].emit("close", quitEvent)
    expect(quitEvent.preventDefault).not.toHaveBeenCalled()
    expect(listener).toHaveBeenCalledOnce()
    mocks.windows[1].webContents.emit("render-process-gone")
    expect(await engine.isContentPage!(other)).toBe(false)
    await engine.hide()
    expect(listener).toHaveBeenCalledOnce()
  })
})
