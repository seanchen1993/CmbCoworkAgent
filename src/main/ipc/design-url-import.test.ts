import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  fromWebContents: vi.fn(),
  adopt: vi.fn(),
  prepareForEditing: vi.fn(),
  cancelOwner: vi.fn(),
  contents: {
    once: vi.fn(),
    off: vi.fn(),
    getURL: vi.fn(),
    executeJavaScript: vi.fn(),
    mainFrame: { framesInSubtree: [] as unknown[] }
  },
  browser: {
    beginAutomation: vi.fn(() => vi.fn()),
    prepareTarget: vi.fn(),
    requestPanel: vi.fn(),
    navigate: vi.fn(),
    getWebContents: vi.fn()
  }
}))
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler)
  }
}))
vi.mock("../browser/core/browser-service-registry", () => ({
  getGlobalBrowserService: () => mocks.browser
}))
vi.mock("../services/design/url-import-service", () => ({
  DesignUrlImportService: class {
    adopt = mocks.adopt
    prepareForEditing = mocks.prepareForEditing
    cancelOwner = mocks.cancelOwner
  }
}))

import { registerDesignUrlImportHandlers } from "./design-url-import"

describe("design browser opening", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    registerDesignUrlImportHandlers(() => "/workspace")
    mocks.browser.getWebContents.mockReturnValue(mocks.contents)
    mocks.contents.getURL.mockReturnValue("https://example.com/page")
    mocks.contents.executeJavaScript.mockResolvedValue({ recording: true, count: 0 })
    mocks.contents.mainFrame.framesInSubtree = []
  })

  it("keeps URL adoption owner-bound, validates a group before consumption and deduplicates only identical creation targets", async () => {
    const sender = { id: 11, mainFrame: {}, isDestroyed: () => false }
    const event = { sender, senderFrame: sender.mainFrame }
    mocks.fromWebContents.mockReturnValue({ webContents: sender, isDestroyed: () => false })
    const snapshot = { id: "ds_url", meta: { groupId: "group" } }
    const adopt = vi.fn().mockReturnValue(snapshot)
    mocks.adopt.mockImplementation((_owner, _id, commit) => commit({ artifactPath: "/w/file.html" }))
    const verify = vi.fn()
    const release = vi.fn()
    const occupied = new Set<string>()
    registerDesignUrlImportHandlers(() => "/w", adopt, undefined, {
      start: vi.fn(), verify, verifyEditing: vi.fn(), release, releaseOwner: vi.fn(),
      async withGroupCreation(id, work) {
        if (id !== "group") throw new Error("分组不存在")
        occupied.add(id)
        try { return await work() } finally { occupied.delete(id) }
      }
    })
    verify.mockImplementation(() => expect(occupied.has("group")).toBe(true))
    const commit = mocks.handlers.get("design:commit-url-import")!
    const seed = { id: "ds_url", workspacePath: "/w", meta: { kind: "import_url" }, state: { selectedDesignSystemId: "system" } }
    const request = { mode: "create", groupId: "group", initialSettings: { memoryEnabled: true }, seed }
    await expect(commit({ ...event, senderFrame: {} }, "url", request)).rejects.toThrow("无效窗口")
    await expect(commit(event, "url", { ...request, groupId: "gone" })).rejects.toThrow("不存在")
    expect(mocks.adopt).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
    const first = commit(event, "url", request)
    const duplicate = commit(event, "url", request)
    expect(await Promise.all([first, duplicate])).toEqual([snapshot, snapshot])
    expect(occupied.size).toBe(0)
    expect(adopt).toHaveBeenCalledOnce()
    expect(adopt.mock.calls[0]).toEqual([
      sender,
      expect.objectContaining({
        ...request,
        telemetry: { requestId: "url", importSource: "url", importMode: "new_session" }
      }),
      { artifactPath: "/w/file.html" }
    ])
    expect(verify).toHaveBeenCalledOnce()
    expect(verify.mock.calls[0]).toEqual([
      11,
      "url",
      expect.objectContaining({
        ...request,
        telemetry: { requestId: "url", importSource: "url", importMode: "new_session" }
      })
    ])
    expect(release).toHaveBeenCalledExactlyOnceWith(11, "url", true)
    expect(await commit(event, "url", request)).toEqual(snapshot)
    for (const patch of [{ groupId: null }, { initialSettings: {} }, { seed: { ...seed, workspacePath: "/other" } },
      { seed: { ...seed, id: "ds_other" } }, { seed: { ...seed, state: { selectedDesignSystemId: null } } }]) {
      await expect(commit(event, "url", { ...request, ...patch })).rejects.toThrow("创建参数")
    }
    expect(mocks.adopt).toHaveBeenCalledOnce()
  })

  it("starts recording in the current browser and clears it when the owning renderer closes", async () => {
    const sender = { id: 17, once: vi.fn(), on: vi.fn() }
    const control = mocks.handlers.get("design:control-import-interactions")!
    expect(await control({ sender }, "start")).toEqual({ recording: true, count: 0 })
    expect(mocks.contents.executeJavaScript.mock.calls[0][0]).toContain(')("start")')
    const destroyed = sender.once.mock.calls.find(([event]) => event === "destroyed")![1]
    const release = mocks.browser.beginAutomation.mock.results[0].value
    expect(release).not.toHaveBeenCalled()
    destroyed()
    expect(release).toHaveBeenCalledOnce()
    expect(mocks.contents.executeJavaScript.mock.calls.at(-1)![0]).toContain(')("clear")')
    expect(mocks.cancelOwner).toHaveBeenCalledWith(17)
  })

  it("does not let an old confirmation clear a newer renderer's recording", async () => {
    const control = mocks.handlers.get("design:control-import-interactions")!
    const sender = (id: number) => ({ id, once: vi.fn(), on: vi.fn() })
    await control({ sender: sender(17) }, "start")
    await control({ sender: sender(18) }, "start")
    expect(mocks.browser.beginAutomation.mock.results[0].value).toHaveBeenCalledOnce()
    expect(await control({ sender: sender(17) }, "clear")).toEqual({ recording: false, count: 0 })
    expect(mocks.browser.beginAutomation.mock.results[1].value).not.toHaveBeenCalled()
    expect(mocks.contents.executeJavaScript).toHaveBeenCalledTimes(2)
  })

  it("records child frames, combines their status and clears them with the owner", async () => {
    const executeJavaScript = vi.fn().mockResolvedValue({ recording: true, count: 2 })
    mocks.contents.mainFrame.framesInSubtree = [{ parent: { parent: null }, executeJavaScript }]
    mocks.contents.executeJavaScript.mockResolvedValue({ recording: true, count: 1 })
    const sender = { id: 17, once: vi.fn(), on: vi.fn() }
    const control = mocks.handlers.get("design:control-import-interactions")!
    expect(await control({ sender }, "start")).toMatchObject({ recording: true, count: 3 })
    expect(executeJavaScript.mock.calls[0][0]).toContain(')("start")')
    await control({ sender }, "stop")
    expect(mocks.browser.beginAutomation.mock.results[0].value).not.toHaveBeenCalled()
    expect(executeJavaScript.mock.calls.at(-1)![0]).toContain(')("stop")')
    const destroyed = sender.once.mock.calls.find(([event]) => event === "destroyed")![1]
    destroyed()
    expect(mocks.browser.beginAutomation.mock.results[0].value).toHaveBeenCalledOnce()
    expect(executeJavaScript.mock.calls.at(-1)![0]).toContain(')("clear")')
  })

  it("releases the browser on navigation or a failed recording start", async () => {
    const sender = { id: 17, once: vi.fn(), on: vi.fn() }
    const control = mocks.handlers.get("design:control-import-interactions")!
    await control({ sender }, "start")
    const navigated = mocks.contents.once.mock.calls.find(([event]) => event === "did-navigate")![1]
    navigated()
    expect(mocks.browser.beginAutomation.mock.results[0].value).toHaveBeenCalledOnce()
    mocks.contents.executeJavaScript.mockRejectedValueOnce(new Error("detached"))
    await expect(control({ sender }, "start")).rejects.toThrow("detached")
    expect(mocks.browser.beginAutomation.mock.results[1].value).toHaveBeenCalledOnce()
  })

  it("reports an unavailable child without discarding the main recording", async () => {
    mocks.contents.mainFrame.framesInSubtree = [
      {
        parent: { parent: null },
        executeJavaScript: vi.fn().mockRejectedValue(new Error("detached"))
      }
    ]
    const sender = { id: 17, once: vi.fn(), on: vi.fn() }
    expect(
      await mocks.handlers.get("design:control-import-interactions")!({ sender }, "start")
    ).toMatchObject({ recording: true, count: 0, message: expect.stringContaining("嵌入页面") })
  })

  it("requires an HTTP page to start recording", async () => {
    mocks.contents.getURL.mockReturnValue("about:blank")
    const sender = { id: 17, once: vi.fn(), on: vi.fn() }
    await expect(
      mocks.handlers.get("design:control-import-interactions")!({ sender }, "start")
    ).rejects.toThrow("请先在内置浏览器打开目标页面")
    expect(mocks.contents.executeJavaScript).not.toHaveBeenCalled()
  })

  it("prepares an editing copy owned by the requesting renderer", async () => {
    mocks.prepareForEditing.mockResolvedValue({
      success: true,
      artifactPath: "/workspace/.cmb-design/ds_1234abcd_design-main/index.html"
    })
    const result = await mocks.handlers.get("design:prepare-url-import-for-editing")!(
      { sender: { id: 17 } },
      "capture-test",
      "ds_1234abcd"
    )
    expect(result).toMatchObject({ success: true })
    expect(mocks.prepareForEditing).toHaveBeenCalledWith(17, "capture-test", "ds_1234abcd")
  })

  it("keeps late target preparation from reopening a panel that the user closed", async () => {
    let finishPreparation!: () => void
    let visible = false
    mocks.browser.prepareTarget.mockImplementation(async (options: { visible: boolean }) => {
      visible = options.visible
      await new Promise<void>((resolve) => {
        finishPreparation = resolve
      })
    })
    mocks.browser.requestPanel.mockImplementation(() => {
      visible = true
    })
    mocks.browser.navigate.mockResolvedValue({ url: "https://example.com/page" })
    const pending = mocks.handlers.get("design:open-import-browser")!(
      {},
      "https://example.com/page"
    )
    expect(visible).toBe(false)
    // The panel is closed while the native target is still initializing.
    visible = false
    finishPreparation()
    expect(await pending).toEqual({ success: true })
    expect(visible).toBe(false)
    expect(mocks.browser.requestPanel).not.toHaveBeenCalled()
    expect(mocks.browser.navigate).toHaveBeenCalledWith("https://example.com/page")
  })

  it("does not navigate a replacement browser after an older target finishes preparing", async () => {
    const preparation = Promise.withResolvers<void>()
    mocks.browser.prepareTarget.mockReturnValueOnce(preparation.promise)
    const open = mocks.handlers.get("design:open-import-browser")!
    const pending = open({}, "https://example.com/old")
    mocks.browser.getWebContents.mockReturnValue({ ...mocks.contents })
    preparation.resolve()
    expect(await pending).toEqual({ success: false, error: "打开网页的请求已结束" })
    expect(mocks.browser.navigate).not.toHaveBeenCalled()
  })
})
