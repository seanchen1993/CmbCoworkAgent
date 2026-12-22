import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ root: "" }))

vi.mock("electron", () => ({
  app: { getPath: () => state.root, getVersion: () => "1.0.0" },
  ipcMain: { on: vi.fn() }
}))

describe("idle model settings", () => {
  beforeEach(() => {
    state.root = mkdtempSync(join(tmpdir(), "cmb-idle-settings-"))
    vi.stubEnv("CMB_COWORK_AGENT_HOME", state.root)
    vi.resetModules()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(state.root, { recursive: true, force: true })
  })

  it("defaults to production when no settings file exists", async () => {
    const { getStoredIdleModelUseUat } = await import("./storage")
    expect(getStoredIdleModelUseUat()).toBe(false)
  })

  it.each(["conversation", "user", undefined] as const)(
    "preserves Ultra selection provenance when editing a schedule (%s)",
    async (modelSource) => {
      const { getScheduledTasks, upsertScheduledTask } = await import("./storage")
      const task = {
        name: "Task", prompt: "Check", description: "Daily", frequency: "daily" as const,
        modelId: "builtin:maodou-ultra", workDir: state.root, runAtTime: "09:00"
      }
      const id = upsertScheduledTask({ ...task, modelSource })
      upsertScheduledTask({ ...task, id, name: "Renamed" })
      expect(getScheduledTasks()[0].modelSource).toBe(modelSource)
      upsertScheduledTask({ ...task, id, modelSource: "user" })
      expect(getScheduledTasks()[0].modelSource).toBe("user")
      upsertScheduledTask({ ...task, id, modelId: "custom:other" })
      expect(getScheduledTasks()[0].modelSource).toBeUndefined()
    }
  )

  it.each([undefined, false, null, "true", 1, {}, []])(
    "keeps production for an absent or invalid switch %j",
    async (idleModelUseUat) => {
      writeFileSync(join(state.root, "settings.json"), JSON.stringify({ idleModelUseUat }))
      const { getStoredIdleModelUseUat } = await import("./storage")
      expect(getStoredIdleModelUseUat()).toBe(false)
    }
  )

  it("reads the UAT switch from the shared file without changing other settings", async () => {
    const path = join(state.root, "settings.json")
    const settings = { idleModelUseUat: true, defaultModel: "builtin:idle-ultra" }
    writeFileSync(path, JSON.stringify(settings))
    const { getStoredIdleModelUseUat } = await import("./storage")
    expect(getStoredIdleModelUseUat()).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(settings)
  })

  it("defaults to production when settings cannot be parsed", async () => {
    writeFileSync(join(state.root, "settings.json"), "{invalid json")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { getStoredIdleModelUseUat } = await import("./storage")
    expect(getStoredIdleModelUseUat()).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("using production"),
      expect.any(Error)
    )
  })
})
