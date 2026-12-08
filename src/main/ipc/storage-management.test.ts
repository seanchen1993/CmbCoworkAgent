import { beforeEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IpcMain, IpcMainInvokeEvent, Session } from "electron"
import type { BrowserService } from "../browser/core/browser-service"
import { registerStorageManagement } from "./storage-management"

const fixture = vi.hoisted(() => ({
  owners: vi.fn(), previewThreads: vi.fn(), prepareThreads: vi.fn(), cancelThreads: vi.fn(),
  libraryState: vi.fn(), retainedCopies: vi.fn(),
  scan: vi.fn(),
  prepare: vi.fn(),
  placement: vi.fn(),
  cancel: vi.fn(),
  release: vi.fn(),
  open: vi.fn(),
  confirm: vi.fn(),
  diskFree: vi.fn(),
  checkUpdate: vi.fn(),
  location: { root: "C:\\data", source: "default" }
}))
vi.mock("electron", () => ({
  app: { getPath: () => "system" },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  dialog: { showOpenDialog: fixture.open, showMessageBox: fixture.confirm }
}))
vi.mock("../storage-management/location", () => ({
  getStorageLocation: () => fixture.location,
  getStorageControlDir: () => "control"
}))
vi.mock("../thread-storage/owners", () => ({ listThreadStorageOwners: fixture.owners }))
vi.mock("../thread-storage/routes", () => ({ threadStorageLibraryState: fixture.libraryState }))
vi.mock("../thread-storage/transfer", () => ({
  listAbandonedThreadTransfers: () => [], listRetainedThreadCopies: fixture.retainedCopies,
  hasPendingThreadTransfer: () => false, previewThreadTransfer: fixture.previewThreads,
  prepareThreadTransfer: fixture.prepareThreads, cancelPendingThreadTransfer: fixture.cancelThreads
}))
vi.mock("../updater", () => ({ assertUpdateAllowsStorageMigration: fixture.checkUpdate }))
vi.mock("../mcp/capability-service", () => ({}))
vi.mock("../browser/cdp/browser-playwright-mcp-connector", () => ({}))
vi.mock("../db", () => ({ getDb: vi.fn() }))
vi.mock("../db/native-sqlite-adapter", () => ({ claimRunningMainDatabase: vi.fn() }))
vi.mock("../storage-migration/managed-paths", () => ({
  activeManagedStorageMoves: () => [{ source: "old", target: "new" }]
}))
vi.mock("../storage-usage", () => ({
  scanStorageUsage: fixture.scan,
  diskFreeBytes: fixture.diskFree
}))
vi.mock("../storage-migration/filesystem", () => ({
  validateLocalStorageParent: (path: string) => path,
  exists: () => false,
  assertSeparateStorageRoots: vi.fn()
}))
vi.mock("../storage-migration", () => ({
  hasPendingStorageMigration: () => false,
  assertMigrationTargetPlacement: fixture.placement,
  prepareStorageMigration: fixture.prepare,
  cancelStorageMigration: fixture.cancel,
  getStorageMigrationStatus: () => ({ phase: "idle" }),
  getReleasableStorageCopies: () => [{ id: "copy", source: "old" }],
  releasePreviousStorage: fixture.release
}))

function setup(trusted = true, busy: () => boolean | string = () => false) {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const restarting = vi.fn()
  const syncHandlers = new Map<string, (event: {returnValue?: unknown}) => void>()
  registerStorageManagement(
    {
      on: (name: string, cb: (event: {returnValue?: unknown}) => void) => syncHandlers.set(name, cb),
      handle: (name: string, cb: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, cb)
    } as unknown as IpcMain,
    () => trusted,
    busy,
    restarting
  )
  const event = { sender: new EventEmitter() } as unknown as IpcMainInvokeEvent
  return {
    readMoves: () => {
      const syncEvent: {returnValue?: unknown} = {}
      syncHandlers.get("storage:managedMoves")!(syncEvent)
      return syncEvent.returnValue
    },
    invoke: (name: string, ...args: unknown[]) => handlers.get("storage:" + name)!(event, ...args),
    restarting
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  fixture.location.source = "default"
  fixture.open.mockResolvedValue({ canceled: false, filePaths: ["D:\\target"] })
  fixture.confirm.mockResolvedValue({ response: 1 })
  fixture.diskFree.mockResolvedValue(1e9)
  fixture.scan.mockResolvedValue({ logicalBytes: 1024, largestFileBytes: 1024 })
})

describe("storage settings desktop IPC", () => {
  it.runIf(process.platform === "win32")("reports retained copies on online thread libraries", async () => {
    const primary = fixture.location.root
    const online = "D:\\library"
    const libraries = [{ root: online, online: true }, { root: "E:\\offline", online: false }]
    const retained = [join(online, ".cmb-thread-stage-test", "withdrawn")]
    fixture.libraryState.mockReturnValue({ defaultRoot: primary, libraries })
    fixture.retainedCopies.mockResolvedValue(retained)
    expect(await setup().invoke("threadLibraries")).toEqual({
      defaultRoot: primary, libraries, abandoned: [], retainedCopies: retained
    })
    expect(fixture.retainedCopies).toHaveBeenCalledWith([primary, online])
  })

  it.runIf(process.platform === "win32")("moves only confirmed IDs after a fresh ownership check", async () => {
    const eligible = { id: "selected", title: "A", projectDirs: [] }
    const blocked = { id: "shared", blocker: "目录共用" }
    fixture.owners.mockResolvedValue([eligible, blocked])
    fixture.previewThreads.mockResolvedValue({ threads: 1, files: 4, bytes: 48, reclaimableBytes: 32 })
    const { invoke, restarting } = setup()
    await expect(invoke("moveThreads", ["shared"], "other")).rejects.toThrow("目录共用")
    expect(fixture.prepareThreads).not.toHaveBeenCalled()
    fixture.confirm.mockResolvedValueOnce({response: 0})
    await invoke("moveThreads", ["selected"], "other")
    expect(restarting).not.toHaveBeenCalled()
    fixture.owners.mockResolvedValueOnce([eligible]).mockResolvedValueOnce([])
    await expect(invoke("moveThreads", ["selected"], "other")).rejects.toThrow("不存在")
    await invoke("moveThreads", ["selected"], "other")
    expect(fixture.prepareThreads).toHaveBeenCalledWith(fixture.location.root, [eligible], "other")
    expect(restarting).toHaveBeenCalledOnce()
  })
  it.runIf(process.platform === "win32")("rejects a retained parent before scanning or confirming", async () => {
    fixture.placement.mockImplementationOnce(() => { throw new Error("旧副本目录重叠") })
    await expect(setup().invoke("move")).rejects.toThrow("旧副本目录重叠")
    expect(fixture.placement).toHaveBeenCalledWith(fixture.location.root, join("D:\\target", "CmbCoworkAgentData"))
    expect(fixture.scan).not.toHaveBeenCalled()
    expect(fixture.confirm).not.toHaveBeenCalled()
    expect(fixture.prepare).not.toHaveBeenCalled()
  })
  it.skipIf(process.platform !== "win32")(
    "protects live browser recordings across pause, failed save, save, and explicit discard",
    async () => {
      const { registerBrowserIpcHandlers, getBrowserMigrationBlocker } = await import("./browser")
      const library = await import("../browser/record/common/browser-script-library-service")
      const directory = await mkdtemp(join(tmpdir(), "cmb-storage-script-"))
      library.setBrowserScriptLibraryRootForTests(directory)
      const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>()
      registerBrowserIpcHandlers({
        ipcMain: {
          on: vi.fn(),
          handle: (name: string, cb: Parameters<IpcMain["handle"]>[1]) => handlers.set(name, cb)
        } as unknown as IpcMain,
        getMainWindow: () => null,
        browserService: { getWebContents: () => null } as unknown as BrowserService
      })
      const browser = (name: string, argument?: unknown) =>
        handlers.get("browser:" + name)!({} as IpcMainInvokeEvent, argument)
      const { invoke, restarting } = setup(true, () => getBrowserMigrationBlocker() || false)
      try {
        const session = await browser("startScriptRecording", { currentUrl: "https://example.test/" })
        await expect(invoke("move")).rejects.toThrow("终止录制")
        await browser("pauseScriptRecording")
        await expect(invoke("move")).rejects.toThrow("终止录制")
        const stopped = await browser("stopScriptRecording")
        const input = {
          recordingSessionId: session.id,
          displayName: "合成录制",
          recordingSource: "script",
          script: stopped.script,
          workspacePath: directory
        }
        await expect(browser("saveScriptLibraryEntry", { ...input, displayName: "" })).rejects.toThrow()
        await expect(invoke("move")).rejects.toThrow("保存或放弃草稿")
        const entry = await browser("saveScriptLibraryEntry", { ...input, recordingSessionId: "older" })
        await browser("discardScriptRecording", "older")
        await expect(invoke("move")).rejects.toThrow("保存或放弃草稿")
        const saving = browser("updateScriptLibraryEntry", { ...input, fileName: entry.fileName })
        expect(getBrowserMigrationBlocker()).toContain("写入")
        await saving
        expect(await browser("readScriptLibraryScript", { fileName: entry.fileName })).toBe(stopped.script)
        await invoke("move")
        expect(restarting).toHaveBeenCalledOnce()

        for (const save of [true, false]) {
          const next = await browser("startScriptRecording", { currentUrl: "https://example.test/next" })
          const result = await browser("stopScriptRecording")
          if (save) await browser("saveScriptLibraryEntry", { ...input, script: result.script, recordingSessionId: next.id })
          else expect((await browser("discardScriptRecording", next.id)).status).toBe("idle")
          await vi.waitFor(() => expect(getBrowserMigrationBlocker()).toBeUndefined())
        }
        await invoke("move")
        expect(restarting).toHaveBeenCalledTimes(2)
      } finally {
        library.resetBrowserScriptLibraryForTests()
        await rm(directory, { recursive: true, force: true })
      }
    }
  )
  it("tracks unfinished downloads across browser sessions until each item settles", async () => {
    const { observeBrowserDownloads, hasActiveBrowserDownloads } =
      await import("../browser/core/browser-service")
    const downloads = [new EventEmitter(), new EventEmitter()]
    for (const download of downloads) {
      const session = new EventEmitter()
      observeBrowserDownloads(session as unknown as Session)
      session.emit("will-download", {}, download)
    }
    expect(hasActiveBrowserDownloads()).toBe(true)
    downloads[0].emit("done", {}, "cancelled")
    expect(hasActiveBrowserDownloads()).toBe(true)
    downloads[1].emit("done", {}, "interrupted")
    expect(hasActiveBrowserDownloads()).toBe(false)
  })
  it("returns only the active location's managed path mappings to the desktop", () => {
    expect(setup(false).readMoves()).toEqual([])
    expect(setup().readMoves()).toEqual([{source: "old", target: "new"}])
  })
  it("rejects other documents before reading paths or showing a picker", async () => {
    const { invoke } = setup(false)
    await expect(invoke("state")).rejects.toThrow("桌面设置窗口")
    await expect(invoke("move")).rejects.toThrow("桌面设置窗口")
    expect(fixture.open).not.toHaveBeenCalled()
  })
  it("requires a receipt from the live list and confirmation before releasing data", async () => {
    const { invoke } = setup()
    expect(await invoke("release", "../unrelated")).toBeNull()
    fixture.confirm.mockResolvedValueOnce({ response: 0 })
    expect(await invoke("release", "copy")).toBeNull()
    expect(fixture.release).not.toHaveBeenCalled()
    await invoke("release", "copy")
    expect(fixture.release).toHaveBeenCalledWith("copy")
  })
  it("cancels a metadata scan without starting a second scan", async () => {
    fixture.scan.mockImplementation(
      (_root, options) =>
        new Promise((_ok, fail) => {
          options.signal.addEventListener("abort", () => fail(new Error("cancelled")), {
            once: true
          })
        })
    )
    const { invoke } = setup()
    const scan = invoke("scan")
    await vi.waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(1))
    await expect(invoke("scan")).rejects.toThrow("已有")
    await invoke("cancelScan")
    await expect(scan).rejects.toThrow("cancelled")
  })
  it.skipIf(process.platform !== "win32")(
    "restarts an idle desktop but cancels preparation when a managed run starts", async () => {
      let busy = false
      const { invoke, restarting } = setup(true, () => busy)
      await invoke("move")
      expect(restarting).toHaveBeenCalledOnce()
      expect(fixture.confirm.mock.calls[0][1].detail).toContain("迁移期间到期的托管预约")

      fixture.prepare.mockImplementationOnce(() => { busy = true })
      await expect(invoke("move")).rejects.toThrow("有新任务开始")
      expect(fixture.cancel).toHaveBeenCalledOnce()
      await expect(invoke("move")).rejects.toThrow("请先结束")
      expect(fixture.open).toHaveBeenCalledTimes(2)
      expect(restarting).toHaveBeenCalledOnce()
    }
  )
  it.skipIf(process.platform !== "win32")(
    "refuses inadequate free space before restarting or recording a migration",
    async () => {
      const { invoke, restarting } = setup()
      fixture.diskFree.mockResolvedValue(100)
      await expect(invoke("move")).rejects.toThrow("可用空间")
      expect(fixture.confirm).not.toHaveBeenCalled()
      expect(fixture.prepare).not.toHaveBeenCalled()
      expect(restarting).not.toHaveBeenCalled()
    }
  )
  it.skipIf(process.platform !== "win32")(
    "cancels a prepared migration if an update starts during preparation",
    async () => {
      const { invoke, restarting } = setup()
      fixture.checkUpdate
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("updating"))
      await expect(invoke("move")).rejects.toThrow("updating")
      expect(fixture.cancel).toHaveBeenCalledOnce()
      expect(restarting).not.toHaveBeenCalled()
    }
  )
})
