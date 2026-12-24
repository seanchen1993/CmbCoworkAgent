import { homedir, tmpdir } from "node:os"
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe("memory storage root", () => {
  it("resolves the root and aliases but skips the exact locked destination", async () => {
    const home = await mkdtemp(join(tmpdir(), "memory-locked-"))
    vi.stubEnv("CMB_COWORK_AGENT_HOME", home)
    const lookup = vi.fn(realpath)
    vi.doMock("node:fs/promises", async (original) => ({
      ...await original<typeof import("node:fs/promises")>(),
      realpath: lookup
    }))
    try {
      const { includesMemoryStoragePath, MEMORY_ROOT_DIR } = await import("./paths")
      const locked = await realpath(home)
      const alias = join(home, "alias")
      await mkdir(MEMORY_ROOT_DIR)
      await symlink(MEMORY_ROOT_DIR, alias, process.platform === "win32" ? "junction" : "dir")
      expect(await includesMemoryStoragePath([locked, alias], locked)).toBe(true)
      expect(lookup.mock.calls.map(([path]) => path)).toEqual([MEMORY_ROOT_DIR, alias])
      lookup.mockClear()
      expect(await includesMemoryStoragePath([MEMORY_ROOT_DIR], MEMORY_ROOT_DIR)).toBe(true)
      expect(lookup).toHaveBeenCalledOnce()
    } finally {
      vi.doUnmock("node:fs/promises")
      await rm(home, { recursive: true, force: true })
    }
  })

  it("checks physical aliases and missing files without treating a sibling as memory", async () => {
    const home = await mkdtemp(join(tmpdir(), "memory-paths-"))
    vi.stubEnv("CMB_COWORK_AGENT_HOME", home)
    try {
      const { includesMemoryStoragePath, MEMORY_ROOT_DIR } = await import("./paths")
      const alias = join(home, "alias")
      await mkdir(MEMORY_ROOT_DIR)
      await symlink(MEMORY_ROOT_DIR, alias, process.platform === "win32" ? "junction" : "dir")
      expect(await includesMemoryStoragePath([join(home, "memory-other")])).toBe(false)
      expect(await includesMemoryStoragePath([alias])).toBe(true)
      const candidates = [join(alias, "new"), join(MEMORY_ROOT_DIR, "new")]
      expect(await includesMemoryStoragePath(candidates)).toBe(true)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("keeps catalogs, indexes and their settings under the configured application root", async () => {
    vi.stubEnv("CMB_COWORK_AGENT_HOME", "./synthetic-memory-profile")
    const paths = await import("./paths")
    const root = resolve("./synthetic-memory-profile")
    expect(paths.MEMORY_ROOT_DIR).toBe(join(root, "memory"))
    expect(paths.GLOBAL_MEMORY_DIR).toBe(join(root, "memory", "global"))
    expect(paths.PROJECTS_MEMORY_DIR).toBe(join(root, "memory", "projects"))
  })

  it("preserves the existing default location", async () => {
    vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
    const paths = await import("./paths")
    expect(paths.MEMORY_ROOT_DIR).toBe(join(homedir(), ".cmbcoworkagent", "memory"))
  })
})
