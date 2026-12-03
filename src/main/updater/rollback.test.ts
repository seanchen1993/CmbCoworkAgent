import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

const state = vi.hoisted(() => ({
  root: "", protectedRoot: "", version: "1.5.0", managed: false, pendingMove: false, quit: vi.fn(), launch: vi.fn()
}))
vi.mock("electron", () => ({ app: { getVersion: () => state.version, quit: state.quit } }))
vi.mock("../storage", () => ({ getOpenworkDir: () => state.root }))
vi.mock("../storage-management/location", () => ({
  registeredThreadLibraryDataset: () => undefined,
  updateProtectedStorageRoots: () => [state.protectedRoot || join(state.root, "profile")],
  requiresStorageLocationProtocol: () => state.managed
}))
vi.mock("../storage-migration", () => ({ hasPendingStorageMigration: () => state.pendingMove }))
vi.mock("./checker", () => ({ fetchLatestJson: vi.fn() }))
vi.mock("./installer", () => ({
  getExePath: () => join(state.root, "app", "CMBDevClaw.exe"),
  getMarkerPath: () => join(state.root, "app", "resources", "update-marker.json"),
  getBackupPath: () => join(state.root, "app", "resources", "app.asar.bak"),
  isWindows: true,
  writePowerShellScript: vi.fn(),
  launchDetachedPowerShellScript: state.launch
}))

import { assertRollbackAllowsMigration, rollbackToPrevious, runStartupSelfCheck } from "./rollback"
import { fetchLatestJson } from "./checker"
import * as downloader from "./downloader"

function markerPath(): string {
  return join(state.root, "app", "resources", "update-marker.json")
}

function logText(): string {
  return readFileSync(join(state.root, "updates", "updater.log"), "utf-8")
}

beforeEach(() => {
  state.protectedRoot = ""
  state.managed = false
  state.pendingMove = false
  state.root = mkdtempSync(join(tmpdir(), "cmb-update-startup-"))
  mkdirSync(join(state.root, "app", "resources"), { recursive: true })
  mkdirSync(join(state.root, "app.bak"))
  state.quit.mockClear()
  state.launch.mockClear()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  rmSync(state.root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe("startup self-check diagnostics", () => {
  it.runIf(process.platform === "win32").each(["app.bak", "app.restore"])("preserves existing data inside full rollback directory %s", async (dir) => {
    state.protectedRoot = join(state.root, dir, "CmbCoworkAgentData")
    mkdirSync(state.protectedRoot, { recursive: true })
    const receipt = join(state.protectedRoot, "thread.txt")
    writeFileSync(receipt, "preserved")
    writeFileSync(markerPath(), JSON.stringify({
      fromVersion: "1.4.10", toVersion: "1.5.1", updateType: "full", minVersion: "1.5.0"
    }))
    expect(await runStartupSelfCheck()).toEqual({ retainedFullBackup: true })
    await expect(rollbackToPrevious("")).rejects.toThrow("回滚目录重叠")
    expect(existsSync(markerPath())).toBe(true)
    expect(readFileSync(receipt, "utf8")).toBe("preserved")
    expect(state.launch).not.toHaveBeenCalled()
    expect(state.quit).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== "win32")("retains the marker and backup when the rollback target has unknown locator support", async () => {
    state.managed = true
    writeFileSync(markerPath(), JSON.stringify({
      fromVersion: "1.4.10", toVersion: "1.5.1", updateType: "full", minVersion: "1.5.0"
    }))
    expect(await runStartupSelfCheck()).toEqual({ retainedFullBackup: true })
    expect(existsSync(markerPath())).toBe(true)
    expect(state.launch).not.toHaveBeenCalled()
    expect(state.quit).not.toHaveBeenCalled()
    await expect(rollbackToPrevious("")).rejects.toThrow("定位协议")
    expect(state.launch).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== "win32")("checks rollback packages before the first migration and holds updates during copying", async () => {
    await expect(assertRollbackAllowsMigration()).rejects.toThrow("定位协议")
    state.pendingMove = true
    await expect(rollbackToPrevious("")).rejects.toThrow("撤回数据迁移")
    expect(state.launch).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== "win32")("checks the downloaded rollback ASAR before launching a server fallback", async () => {
    state.managed = true
    rmSync(join(state.root, "app.bak"), { recursive: true })
    const oldPackage = join(state.root, "rollback.tmp")
    writeFileSync(oldPackage, "unknown package")
    vi.mocked(fetchLatestJson).mockResolvedValue({
      version: "1.5.1", minVersion: "1.5.0", releaseNotes: "", mandatory: false,
      asar: { file: "new.asar", size: 100, sha256: "current" },
      rollback: { version: "1.4.0", file: "old.asar.gz", sha256: "previous" }
    })
    const download = vi.spyOn(downloader, "downloadUpdate").mockResolvedValue(oldPackage)
    await expect(rollbackToPrevious("https://updates.invalid")).rejects.toThrow("定位协议")
    expect(download).toHaveBeenCalledWith("https://updates.invalid", "old.asar.gz", "previous", 0)
    expect(state.launch).not.toHaveBeenCalled()
    expect(state.quit).not.toHaveBeenCalled()
  })
  it.each(["stable", "staging"])(
    "logs a successful %s intermediate ZIP and preserves its chain",
    async (channel) => {
      writeFileSync(
        markerPath(),
        JSON.stringify({
          fromVersion: "1.4.10",
          toVersion: "1.5.0",
          releaseVersion: "1.5.1",
          channel,
          minVersion: "1.5.0",
          updateType: "full"
        })
      )
      expect(await runStartupSelfCheck()).toMatchObject({
        updatedTo: "1.5.0",
        retainedFullBackup: true
      })
      expect(state.launch).not.toHaveBeenCalled()
      expect(logText()).toContain("Self-check passed")
      expect(logText()).toContain('"expectedVersion":"1.5.0"')
      const chain = JSON.parse(
        readFileSync(join(state.root, "updates", "pending-update-chain.json"), "utf-8")
      )
      expect(chain).toMatchObject({ intermediateVersion: "1.5.0", targetVersion: "1.5.1", channel })
    }
  )

  it.each(["stable", "staging"])(
    "persists the mismatch before a %s rollback quits the app",
    async (channel) => {
      writeFileSync(
        markerPath(),
        JSON.stringify({
          fromVersion: "1.4.10",
          toVersion: "1.5.1",
          releaseVersion: "1.5.1",
          channel,
          minVersion: "1.5.0",
          updateType: "full"
        })
      )
      await runStartupSelfCheck()
      expect(state.launch).toHaveBeenCalledOnce()
      expect(state.quit).toHaveBeenCalledOnce()
      expect(logText()).toContain("Auto-rolling back")
      expect(logText()).toContain('"currentVersion":"1.5.0"')
      expect(logText()).toContain('"expectedVersion":"1.5.1"')
      expect(existsSync(`${markerPath()}.attempting`)).toBe(true)
    }
  )

  it("records why an old full marker waits for manifest validation", async () => {
    writeFileSync(
      markerPath(),
      JSON.stringify({
        fromVersion: "1.4.10",
        toVersion: "1.5.1",
        updateType: "full"
      })
    )
    expect(await runStartupSelfCheck()).toEqual({ retainedFullBackup: true })
    expect(state.launch).not.toHaveBeenCalled()
    expect(existsSync(markerPath())).toBe(true)
    expect(logText()).toContain("Legacy full bootstrap awaits manifest validation")
  })
})
