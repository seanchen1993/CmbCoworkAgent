import { createPackage } from "@electron/asar"
import AdmZip from "adm-zip"
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  commitStorageRoot, DATASET_MARKER, ensureStorageDataset, getDefaultStorageRoot,
  enableThreadStorageProtocol, registerFirstStorageRoot, requiresStorageLocationProtocol
} from "../storage-management/location"
import { assertLocatorCompatiblePackage } from "./storage-compatibility"
import { installAsarUpdate, installFullUpdate } from "./installer"

const activity = vi.hoisted(() => ({ pending: false, quit: vi.fn() }))
vi.mock("../storage-migration", () => ({ hasPendingStorageMigration: () => activity.pending }))
vi.mock("electron", () => ({ app: { quit: activity.quit, getPath: () => join(temp, "app", "desktop.exe") } }))
vi.mock("./downloader", () => ({ getUpdatesDir: () => temp }))
vi.mock("../storage", () => ({ getOpenworkDir: () => temp }))

let temp: string
beforeEach(async () => {
  activity.pending = false
  activity.quit.mockClear()
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-updater-locator-")))
  vi.stubEnv("USERPROFILE", temp)
  vi.stubEnv("HOME", temp)
  vi.stubEnv("LOCALAPPDATA", join(temp, "config"))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(temp, { recursive: true, force: true })
})

describe("storage-aware updates", () => {
  it.skipIf(process.platform !== "win32")("refuses both installers during migration and opaque packages for a selected root", async () => {
    activity.pending = true
    await expect(installAsarUpdate(join(temp, "update.tmp"), "2.0")).rejects.toThrow("数据迁移")
    await expect(installFullUpdate(join(temp, "full.zip"), "2.0")).rejects.toThrow("数据迁移")
    activity.pending = false
    const selected = join(temp, "首次选盘")
    await mkdir(selected)
    registerFirstStorageRoot(selected)
    await expect(installFullUpdate(join(temp, "setup.exe"), "2.0")).rejects.toThrow("定位协议")
    await expect(installAsarUpdate(join(temp, "missing.tmp"), "2.0")).rejects.toThrow("定位协议")
    expect(activity.quit).not.toHaveBeenCalled()
  })
  it("protects the shared installation after a move even when another data root is active", async () => {
    const source = getDefaultStorageRoot()
    const target = join(temp, "moved")
    await mkdir(source)
    await mkdir(target)
    expect(requiresStorageLocationProtocol()).toBe(false)
    const { datasetId } = ensureStorageDataset()
    expect(requiresStorageLocationProtocol()).toBe(false)
    await writeFile(join(target, DATASET_MARKER), JSON.stringify({ version: 1, datasetId }))
    commitStorageRoot(source, target, "move")
    vi.stubEnv("CMB_COWORK_AGENT_HOME", join(temp, "deployment"))
    expect(requiresStorageLocationProtocol()).toBe(true)
  })

  it.skipIf(process.platform !== "win32")("verifies embedded package metadata in ASAR, backup and full ZIP", async () => {
    const input = join(temp, "package")
    const backup = join(temp, "app.asar.bak")
    const zipPath = join(temp, "完整包.zip")
    await mkdir(input)
    await writeFile(join(input, "data.bin"), Buffer.alloc(128 * 1024, 5))
    await writeFile(join(input, "package.json"), JSON.stringify({
      name: "cmbdevclaw", version: "1.0.0", cmbStorageLocationVersion: 1
    }))
    await createPackage(input, backup)
    await assertLocatorCompatiblePackage(backup)
    const zip = new AdmZip()
    zip.addLocalFile(backup, "resources", "app.asar")
    zip.writeZip(zipPath)
    await assertLocatorCompatiblePackage(zipPath, true)
    const primary = getDefaultStorageRoot()
    await mkdir(primary)
    ensureStorageDataset()
    enableThreadStorageProtocol(primary, "c43acf71-31af-4421-8dfd-c56bcad5455c")
    expect(requiresStorageLocationProtocol()).toBe(true)
    vi.stubEnv("CMB_COWORK_AGENT_HOME", join(temp, "independent"))
    await expect(assertLocatorCompatiblePackage(zipPath, true)).rejects.toThrow("定位协议")
    await writeFile(join(input, "package.json"), JSON.stringify({
      name: "cmbdevclaw", cmbStorageLocationVersion: 1, cmbThreadStorageVersion: 1
    }))
    vi.stubEnv("CMB_STORAGE_RECOVERY_SESSION", "a0000000-1111-4111-8111-111111111111")
    await expect(assertLocatorCompatiblePackage(zipPath, true)).rejects.toThrow("定位协议")
    const compatible = join(temp, "new.asar")
    await createPackage(input, compatible)
    await assertLocatorCompatiblePackage(compatible)
    await writeFile(join(input, "package.json"), JSON.stringify({ name: "cmbdevclaw", version: "99.0.0" }))
    const unknown = join(temp, "update.tmp")
    await createPackage(input, unknown)
    await expect(assertLocatorCompatiblePackage(unknown)).rejects.toThrow("定位协议")
    await expect(assertLocatorCompatiblePackage(join(temp, "setup.exe"), true)).rejects.toThrow("定位协议")
  }, 45_000)
})
