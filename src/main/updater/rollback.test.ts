import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

const state = vi.hoisted(() => ({ root: "", version: "1.5.0", quit: vi.fn(), launch: vi.fn() }))
vi.mock("electron", () => ({ app: { getVersion: () => state.version, quit: state.quit } }))
vi.mock("../storage", () => ({ getOpenworkDir: () => state.root }))
vi.mock("./checker", () => ({ fetchLatestJson: vi.fn() }))
vi.mock("./installer", () => ({
  getExePath: () => join(state.root, "app", "CMBDevClaw.exe"),
  getMarkerPath: () => join(state.root, "app", "resources", "update-marker.json"),
  getBackupPath: () => join(state.root, "app", "resources", "app.asar.bak"),
  isWindows: true,
  generateRollbackPs1: vi.fn(),
  writePowerShellScript: vi.fn(),
  launchDetachedPowerShellScript: state.launch
}))

import { rollbackToPrevious, runStartupSelfCheck } from "./rollback"
import { fetchLatestJson } from "./checker"
import * as downloader from "./downloader"
import * as chainStore from "./update-chain"

function markerPath(): string {
  return join(state.root, "app", "resources", "update-marker.json")
}

function logText(): string {
  return readFileSync(join(state.root, "updates", "updater.log"), "utf-8")
}

beforeEach(() => {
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
  vi.unstubAllGlobals()
})

describe("startup self-check diagnostics", () => {
  it.each(["stable", "staging"])(
    "logs a successful %s intermediate ZIP and preserves its chain",
    async (channel) => {
      chainStore.writePendingUpdateChain({
        intermediateVersion: "1.5.0",
        targetVersion: "1.5.1",
        channel: channel as "stable" | "staging",
        minVersion: "1.5.0",
        fileRuntimeSha256: "a".repeat(64)
      })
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
      expect(chain).toMatchObject({
        fileRuntimeSha256: "a".repeat(64),
        intermediateVersion: "1.5.0",
        targetVersion: "1.5.1",
        channel
      })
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

describe("remote ASAR rollback", () => {
  const pin = "a".repeat(64)
  const legacy = { version: "1.4.9", file: "legacy.asar.gz", sha256: "b".repeat(64) }
  const current = { ...legacy, file: "platform.asar.gz", fileRuntimeSha256: pin }
  function server(rollback: typeof legacy & { fileRuntimeSha256?: string } = current) {
    vi.mocked(fetchLatestJson).mockResolvedValue({
      version: "1.5.1",
      minVersion: "1.0.0",
      mandatory: false,
      releaseNotes: "",
      rollback: legacy,
      platforms: { win32: { rollback: current }, "win32-x64": { rollback } }
    })
  }
  beforeEach(() => {
    rmSync(join(state.root, "app.bak"), { recursive: true })
    vi.stubGlobal("process", { ...process, platform: "win32", arch: "x64" })
    vi.stubGlobal("__CMB_RUNTIME_SHA256__", pin)
    vi.spyOn(downloader, "downloadUpdate").mockResolvedValue("verified.tmp")
    vi.spyOn(chainStore, "installedRuntimeIntact").mockResolvedValue(true)
  })
  it.each(["exact.asar.gz", "cmbdevclaw-0.1.11-asar.gz"])("uses the selected manifest and platform-specific pin for %s", async (file) => {
    server({ ...current, file })
    await rollbackToPrevious("https://example.org", "qa.json")
    expect(fetchLatestJson).toHaveBeenCalledWith("https://example.org", "qa.json")
    expect(downloader.downloadUpdate).toHaveBeenCalledWith(
      "https://example.org",
      file,
      legacy.sha256,
      0
    )
    expect(state.launch).toHaveBeenCalledOnce()
  })
  it.each([
    { fileRuntimeSha256: undefined },
    { fileRuntimeSha256: "d".repeat(64) },
    { sha256: "bad" },
    { file: "../x.asar.gz" }
  ])("rejects an incompatible descriptor %o before download", async (patch) => {
    server({ ...current, ...patch })
    await expect(rollbackToPrevious("server")).rejects.toThrow()
    expect(downloader.downloadUpdate).not.toHaveBeenCalled()
    expect(state.launch).not.toHaveBeenCalled()
  })
  it("refuses a runtime changed during download", async () => {
    server()
    const clear = vi.spyOn(chainStore, "clearPendingUpdateChain")
    vi.mocked(chainStore.installedRuntimeIntact)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    await expect(rollbackToPrevious("server")).rejects.toThrow()
    expect(clear).not.toHaveBeenCalled()
    expect(downloader.downloadUpdate).toHaveBeenCalledOnce()
    expect(state.launch).not.toHaveBeenCalled()
  })
  it("allows a legacy pair without runtime metadata", async () => {
    vi.stubGlobal("__CMB_RUNTIME_SHA256__", "")
    vi.mocked(fetchLatestJson).mockResolvedValue({
      version: "1.5.1",
      minVersion: "1.0.0",
      mandatory: false,
      releaseNotes: "",
      rollback: legacy
    })
    await rollbackToPrevious("server")
    expect(state.launch).toHaveBeenCalledOnce()
  })
})
