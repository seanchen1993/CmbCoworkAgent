import { beforeEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IpcMain, IpcMainInvokeEvent, Session } from "electron"
import type { BrowserService } from "../browser/core/browser-service"
import { registerStorageManagement } from "./storage-management"

const fixture = vi.hoisted(() => ({
  scan: vi.fn(),
  prepare: vi.fn(),
  validatePaths: vi.fn(),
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
vi.mock("../updater", () => ({ assertUpdateAllowsStorageMigration: fixture.checkUpdate }))
vi.mock("../mcp/capability-service", () => ({}))
vi.mock("../browser/cdp/browser-playwright-mcp-connector", () => ({}))
vi.mock("../db", () => ({ getDb: vi.fn() }))
vi.mock("../db/native-sqlite-adapter", () => ({ claimRunningMainDatabase: vi.fn() }))
vi.mock("../storage-migration/requirement-paths", () => ({
  activeRequirementStorageMoves: () => [{ source: "old", target: "new", legacyRequirementsPromoted: false }]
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
vi.mock("../storage-migration/windows-database-paths", () => ({
  assertWindowsMigrationDatabasePaths: fixture.validatePaths
}))
vi.mock("../storage-migration", () => ({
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
      syncHandlers.get("storage:requirementMoves")!(syncEvent)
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
  it.runIf(process.platform === "win32")("rejects an unsupported path before confirmation", async () => {
    fixture.validatePaths.mockRejectedValue(new Error("目标路径过长"))
    const { invoke, restarting } = setup()
    await expect(invoke("move")).rejects.toThrow("目标路径过长")
    expect(fixture.validatePaths).toHaveBeenCalledWith(fixture.location.root, "D:\\target")
    expect(fixture.confirm).not.toHaveBeenCalled()
    expect(fixture.prepare).not.toHaveBeenCalled()
    expect(restarting).not.toHaveBeenCalled()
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
    const { configureAutomaticBrowserDownloads, hasActiveBrowserDownloads } =
      await import("../browser/core/browser-service")
    const downloads = [new EventEmitter(), new EventEmitter()]
    const records = vi.fn()
    for (const download of downloads) {
      const session = new EventEmitter()
      configureAutomaticBrowserDownloads(session as unknown as Session, records)
      session.emit("will-download", {}, Object.assign(download, {
        getFilename: () => "synthetic.txt",
        setSavePath: vi.fn()
      }))
    }
    expect(hasActiveBrowserDownloads()).toBe(true)
    downloads[0].emit("done", {}, "cancelled")
    expect(hasActiveBrowserDownloads()).toBe(true)
    downloads[1].emit("done", {}, "interrupted")
    expect(hasActiveBrowserDownloads()).toBe(false)
  })
  it("returns only the active location's requirement mappings to the desktop", () => {
    expect(setup(false).readMoves()).toEqual([])
    expect(setup().readMoves()).toEqual([{source: "old", target: "new", legacyRequirementsPromoted: false}])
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
