import { describe, expect, it, vi } from "vitest"
const handlers = vi.hoisted(() => new Map<string, (event: unknown, request: unknown) => unknown>())
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, callback: (event: unknown, request: unknown) => unknown) =>
      handlers.set(name, callback)
  },
  BrowserWindow: { fromWebContents: (sender: { owner?: unknown }) => sender.owner },
  app: { commandLine: { hasSwitch: () => true } }
}))
import { CANVAS_API } from "../../shared/design-canvas"
import { normalizeCanvasBounds, registerDesignCanvasHandlers } from "./design-canvas"
import { CanvasDomImporter } from "../services/design/canvas/dom-import"

describe("canvas IPC", () => {
  it("clamps native bounds after applying browser zoom", () => {
    expect(normalizeCanvasBounds({ x: -10, y: 2, width: 200, height: 105 }, 100, 100, 2)).toEqual({
      x: 0,
      y: 4,
      width: 100,
      height: 96
    })
    expect(() =>
      normalizeCanvasBounds({ x: Infinity, y: 0, width: 1, height: 1 }, 100, 100)
    ).toThrow()
  })

  it("allows authorized Canvas access with the Linux launch flag and checks IPC ownership", async () => {
    const documents = {
      current: vi.fn(),
      create: vi.fn().mockResolvedValue({ id: "ds_created" }),
      load: vi.fn().mockResolvedValue({ head: { revision: 3, cursor: 0, tip: 0 }, json: "{}" })
    }
    const host = {
      attach: vi.fn().mockResolvedValue({ editorEpoch: "epoch" }),
      command: vi.fn(),
      setBounds: vi.fn(),
      setVisible: vi.fn()
    }
    registerDesignCanvasHandlers({
      documents: documents as never,
      host: host as never,
      workspace: () => "/local",
      resolveDesignSystem: (id) => id === "fixture-system"
        ? { id, name: "Fixture", description: "", category: "Test", path: "/systems/fixture" }
        : undefined,
      canOpen: (owner, id) => owner === 9 && id === "ds_allowed"
    })
    const attach = handlers.get(CANVAS_API.attach)!
    const sender = {
      mainFrame: {},
      once: vi.fn(),
      on: vi.fn(),
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      id: 9,
      owner: {
        webContents: undefined as unknown, isDestroyed: () => false, once: vi.fn(),
        getContentBounds: () => ({ width: 100, height: 100 })
      }
    }
    sender.owner.webContents = sender
    expect(() => attach({ sender, senderFrame: {} }, { sessionId: "ds_allowed" })).toThrow(
      "无效窗口"
    )
    expect(() =>
      attach({ sender, senderFrame: sender.mainFrame }, { sessionId: "ds_other" })
    ).toThrow("未打开")
    await expect(
      attach({ sender, senderFrame: sender.mainFrame }, {
        sessionId: "ds_allowed", bounds: { x: 0, y: 0, width: 100, height: 100 }, viewportSeq: 1
      })
    ).resolves.toMatchObject({ status: "ready", revision: 3 })
    expect(documents.load).toHaveBeenCalledWith("ds_allowed")
    const stage = handlers.get(CANVAS_API.stageDomImport)!
    expect(() => stage({ sender, senderFrame: {} }, { source: { type: "url" } })).toThrow("无效窗口")
    const request = { requestId: "dom-job", source: { type: "url", url: "https://intranet.test/" } }
    const importer = vi.spyOn(CanvasDomImporter.prototype, "stage").mockResolvedValue({ status: "cancelled" })
    try {
      await expect(stage({ sender, senderFrame: sender.mainFrame }, request)).resolves.toEqual({ status: "cancelled" })
      expect(importer).toHaveBeenCalledWith(sender.owner, request, "/local", expect.any(Function), undefined)
    } finally {
      importer.mockRestore()
    }
    expect(() => stage({ sender, senderFrame: sender.mainFrame }, {
      requestId: "conversion", source: { type: "html-session", sessionId: "ds_other" }
    })).toThrow("未打开")
    const commit = handlers.get(CANVAS_API.commitDomImport)!
    expect(() => commit({ sender, senderFrame: sender.mainFrame }, { mode: "insert", sessionId: "ds_other" }))
      .toThrow("未打开")
    const signal = new AbortController().signal
    const domCommit = vi.spyOn(CanvasDomImporter.prototype, "commit").mockImplementation(
      async (_owner, _request, work) => work({
        compiled: { scene: {} as never, diagnostics: [], artboardId: "artboard" },
        source: "url", workspace: "/local", title: "Page", preview: new Uint8Array()
      }, signal)
    )
    try {
      const event = { sender, senderFrame: sender.mainFrame }
      const newRequest = { mode: "new", jobId: "dom-job", commandId: "dom-job", designSystemId: "fixture-system" }
      await expect(commit(event, newRequest)).resolves.toMatchObject({ status: "created" })
      expect(documents.create).toHaveBeenCalledWith(expect.objectContaining({
        source: "url", workspace: "/local", signal,
        designSystem: expect.objectContaining({ id: "fixture-system" })
      }))
      await expect(commit(event, { ...newRequest, designSystemId: "removed" })).rejects.toThrow("设计系统不可用")
      expect(documents.create).toHaveBeenCalledOnce()
    } finally {
      domCommit.mockRestore()
    }
  })
})
