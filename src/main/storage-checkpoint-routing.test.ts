import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import { registerSqliteQuarantineArtifact } from "./utils/sqlite-durable-file"

const config = vi.hoisted(() => ({ primary: "", library: "", offline: false }))
vi.mock("./app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => config.primary }))
vi.mock("./thread-storage/routes", () => ({
  threadStorageRoot(primary: string, id: string) {
    if (!id.startsWith("moved")) return primary
    if (config.offline) throw new Error("storage unavailable")
    return config.library
  }
}))

const fixture = mkdtempSync(join(tmpdir(), "cmb-checkpoint-routing-"))
config.primary = join(fixture, "primary")
config.library = join(fixture, "library")
afterAll(() => rmSync(fixture, { recursive: true, force: true }))

it("indexes each library once and sweeps only the selected family's authoritative directory", async () => {
  const storage = await import("./storage")
  const archived = "moved__worker__a__wf_run_a0"
  const workerPath = storage.getThreadCheckpointPath(archived)
  const local = storage.getThreadCheckpointPath("local__worker__1")
  const staleSource = join(dirname(local), archived + ".sqlite")
  writeFileSync(staleSource, "stale")
  writeFileSync(local, "local worker")
  writeFileSync(workerPath + "-journal", "rollback journal")

  expect(storage.deleteThreadWorkflowCheckpoints("moved")).toBe(0)
  expect(storage.deleteThreadWorkflowCheckpoints("local")).toBe(0)
  const scanCount = storage.getThreadCheckpointArtifactDirectoryScanCount()
  // Registered after the first scan, while the most recently used index is the other library.
  const archive = workerPath + ".corrupt.1719999999"
  writeFileSync(archive, "archived conversation")
  const spelling = process.platform === "win32" ? dirname(workerPath).toUpperCase() : dirname(workerPath)
  registerSqliteQuarantineArtifact(join(spelling, basename(workerPath)), join(spelling, basename(archive)))
  expect(storage.deleteThreadWorkerCheckpoints("moved")).toBe(1)
  expect(existsSync(archive)).toBe(false)
  expect(existsSync(workerPath + "-journal")).toBe(false)
  expect(existsSync(staleSource)).toBe(true)
  expect(storage.getThreadCheckpointArtifactDirectoryScanCount()).toBe(scanCount)

  config.offline = true
  expect(() => storage.getThreadCheckpointPath("moved")).toThrow("storage unavailable")
  expect(() => storage.deleteThreadWorkerCheckpoints("moved")).toThrow("storage unavailable")
  expect(() => storage.purgeThreadCheckpointArtifacts("moved")).toThrow("storage unavailable")
  expect(storage.deleteThreadWorkerCheckpoints("local")).toBe(1)
  expect(existsSync(staleSource)).toBe(true)
  config.offline = false
  expect(storage.peekThreadCheckpointPath("moved")).toBe(join(config.library, "threads", "moved.sqlite"))
})
