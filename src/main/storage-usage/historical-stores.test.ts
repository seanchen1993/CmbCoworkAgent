import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import {
  getHistoricallyHomeStore,
  historicalStoreNames
} from "../storage-management/historical-stores"
import { scanStorageUsage } from "./scan"

describe("usage in deployed historical home stores", () => {
  let profile: string, standard: string
  beforeEach(async () => {
    profile = await realpath(await mkdtemp(join(tmpdir(), "store-usage-")))
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, profile)
    vi.stubEnv("LOCALAPPDATA", join(profile, "local"))
    vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
    vi.stubEnv("CMB_STORAGE_RECOVERY_SESSION", "")
    standard = getCmbCoworkAgentDataRoot()
    await mkdir(standard)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(profile, { recursive: true, force: true })
  })

  async function put(path: string, bytes: string) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
  }
  it("counts the default stores once inside the primary data root", async () => {
    await put(join(getHistoricallyHomeStore("agents"), "agent.txt"), "one")
    await put(join(getHistoricallyHomeStore("browser"), "script.txt"), "four")
    const usage = await scanStorageUsage(standard, { historicalStores: true })
    expect(usage.logicalBytes).toBe(7)
    expect(usage.additionalLocations).toEqual([])
    expect(usage.categories).toEqual([
      { key: "browser", bytes: 4 },
      { key: "agents", bytes: 3 }
    ])
  })

  it("reports external consumer paths, their skipped entries and aliased traces independently of the migration budget", async () => {
    const deployed = join(profile, "deployed")
    vi.stubEnv("CMB_COWORK_AGENT_HOME", deployed)
    await put(join(deployed, "agents", "shadow"), "inside")
    for (const name of historicalStoreNames) await put(join(standard, name, "file"), "data")
    await symlink(deployed, join(standard, "agents", "junction"), "junction")
    expect(getCmbCoworkAgentDataRoot()).toBe(deployed)
    const browser = getHistoricallyHomeStore("browser")
    expect(browser).toBe(join(standard, "browser"))
    const options = { historicalStores: true, traceRoot: browser }
    const report = await scanStorageUsage(deployed, options)
    expect(report.logicalBytes).toBe(6)
    expect(report.additionalLocations).toHaveLength(6)
    for (const name of historicalStoreNames) {
      const row = report.additionalLocations.find((entry) => entry.stores.includes(name))
      expect(row).toMatchObject({
        path: join(standard, name),
        bytes: 4,
        skippedEntries: name === "agents" ? 1 : 0
      })
    }
    expect(report.additionalLocations.find((item) => item.path === browser)?.stores).toEqual([
      "traces",
      "browser"
    ])
    expect(report.skippedEntries).toBe(0)
    const budget = await scanStorageUsage(deployed, { ...options, migrationOnly: true })
    expect(budget.logicalBytes).toBe(6)
    expect(budget.additionalLocations).toEqual([])
    expect(budget.externalTraces).toBeNull()

    const trace = join(browser, "trace")
    await put(join(trace, "event"), "123")
    const nested = await scanStorageUsage(deployed, { ...options, traceRoot: trace })
    expect(nested.additionalLocations.find((item) => item.path === browser)?.bytes).toBe(7)
    expect(nested.additionalLocations.find((item) => item.path === trace)).toMatchObject({
      bytes: 3,
      includedIn: browser
    })
    expect(await readFile(join(standard, "agents", "file"), "utf8")).toBe("data")
  })
})
