import { execFile } from "node:child_process"
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { initializeFirstSelectedDatabase } from "../db/native-sqlite-adapter"
import {
  getStorageControlDir,
  getStorageLocation,
  registerFirstStorageRoot
} from "../storage-management/location"
import { gitHookRepoKey } from "../services/git-hook-context"
import { installGitHooks } from "../services/git-hook-service"
import {
  cancelStorageMigration,
  getStorageMigrationStatus,
  prepareStorageMigration,
  runPendingStorageMigration
} from "./index"
import { directoryIdentity, writeJsonAtomic } from "./filesystem"

const fault = vi.hoisted(() => ({ at: "" }))
vi.mock("../storage-management/location", async (load) => {
  const actual = await load<typeof import("../storage-management/location")>()
  return {
    ...actual,
    commitStorageRoot(source: string, target: string, id: string) {
      if (fault.at === "before") throw new Error("locator fault")
      actual.commitStorageRoot(source, target, id)
      if (fault.at === "after") throw new Error("locator fault")
    }
  }
})
vi.mock("../storage", () => ({ getOpenworkDir: () => getStorageLocation().root }))
vi.mock("../services/adoption-tracker", () => ({}))
vi.mock("../services/code-adoption-push-updater", () => ({}))
vi.mock("../services/event-reporter", () => ({}))
vi.mock("electron", () => ({ app: {} }))

const exec = promisify(execFile)
let temp: string, source: string, target: string, repo: string, ingress: string
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-publication-")))
  vi.stubEnv("LOCALAPPDATA", join(temp, "local"))
  vi.stubEnv("HOME", temp)
  vi.stubEnv("USERPROFILE", temp)
  vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
  vi.stubEnv("CMB_STORAGE_RECOVERY_SESSION", "")
  source = join(temp, "source")
  const parent = join(temp, "destination")
  target = join(parent, "CmbCoworkAgentData")
  repo = join(temp, "external")
  await Promise.all([source, parent, repo].map((dir) => mkdir(dir)))
  registerFirstStorageRoot(source, initializeFirstSelectedDatabase)
  ingress = join(getStorageControlDir(), "git-ingress")
  await exec("git", ["init", "-q"], { cwd: repo })
  await exec("git", ["config", "user.name", "Example"], { cwd: repo })
  await exec("git", ["config", "user.email", "test@example.org"], { cwd: repo })
  await installGitHooks(repo)
  const bucket = join(source, "git-hooks", "events", gitHookRepoKey(repo))
  await mkdir(bucket, { recursive: true })
  await writeFile(join(bucket, "processed-commits.json"), "[]")
  await prepareStorageMigration(parent)
})
afterEach(async () => {
  fault.at = ""
  vi.unstubAllEnvs()
  await rm(temp, { recursive: true, force: true })
})
async function commit(value: string) {
  await writeFile(join(repo, "code.ts"), value)
  await exec("git", ["add", "."], { cwd: repo })
  await exec("git", ["commit", "-qm", value], { cwd: repo })
  return (await exec("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim()
}
async function readyCommits(root: string) {
  const dir = join(root, gitHookRepoKey(repo), "ready")
  return Promise.all(
    (await readdir(dir)).map(
      async (id) => JSON.parse(await readFile(join(dir, id, "meta.json"), "utf8")).commitSha
    )
  )
}
const readRoute = async () => JSON.parse(await readFile(join(ingress, "route.json"), "utf8"))

it.skipIf(process.platform !== "win32").each(["before", "after"])(
  "keeps commits in the spool across a failure %s durable locator publication",
  async (at) => {
    fault.at = at
    await expect(runPendingStorageMigration()).rejects.toThrow("locator fault")
    fault.at = ""
    const route = await readRoute()
    expect(route).toMatchObject({ phase: "spool", originalSource: source, source: target })
    expect(getStorageLocation().root).toBe(at === "after" ? target : source)
    await rename(source, source + "-offline")
    const sha = await commit("while interrupted")
    expect(await readyCommits(join(ingress, route.queue))).toEqual([sha])
    if (at === "before") {
      await rename(source + "-offline", source)
      await cancelStorageMigration()
    } else {
      // A crash after writing the destination may leave an existing spool copy to verify.
      const ready = join(gitHookRepoKey(repo), "ready")
      const queued = join(ingress, route.queue, ready)
      const [id] = await readdir(queued)
      const receipt = join(id, "meta.json")
      const copied = join(target, "git-hooks", "events", ready)
      await chmod(join(queued, receipt), 0o444)
      await cp(queued, copied, { recursive: true })
      await chmod(join(copied, receipt), 0o600)
      await expect(runPendingStorageMigration()).rejects.toThrow("Git 暂存文件校验失败")
      await chmod(join(copied, receipt), 0o444)
      await runPendingStorageMigration()
    }
    const authority = at === "after" ? target : source
    expect(getStorageLocation().root).toBe(authority)
    expect(await readRoute()).toMatchObject({ phase: "live", authority })
    expect(await readyCommits(join(authority, "git-hooks", "events"))).toEqual([sha])
    expect(getStorageMigrationStatus().error).toBeUndefined()
  },
  120000
)

it.skipIf(process.platform !== "win32")(
  "recovers a published legacy spool, retaining and surfacing incomplete captures",
  async () => {
    fault.at = "after"
    await expect(runPendingStorageMigration()).rejects.toThrow("locator fault")
    fault.at = ""
    const route = await readRoute()
    // Older versions published the locator while the spool still read frozen data
    // from the original volume. Restore that exact persisted route for this fixture.
    delete route.originalSource
    Object.assign(route, { source, authority: source, identity: await directoryIdentity(source) })
    await writeJsonAtomic(join(ingress, "route.json"), route)
    expect(getStorageLocation().root).toBe(target)
    await rename(source, source + "-offline")
    await commit("missed while the original volume was offline")
    const failure = join(ingress, "capture-failed-" + route.queue)
    expect((await readFile(failure))[0]).not.toBe(0)
    await rename(source + "-offline", source)
    const sha = await commit("complete capture on reconnect")
    const partial = join(
      ingress,
      route.queue,
      gitHookRepoKey(repo),
      "pending",
      "1701000000-123-1234abcd"
    )
    await mkdir(partial, { recursive: true })
    await rename(source, source + "-offline")
    const ledger = join(
      target,
      "git-hooks",
      "events",
      gitHookRepoKey(repo),
      "processed-commits.json"
    )
    await writeFile(ledger, "changed")
    await expect(runPendingStorageMigration()).rejects.toThrow("Git 历史缺失或改变")
    expect(await readRoute()).toMatchObject({ phase: "spool", source: target })
    const duringRepair = await commit("during recovery with the original volume offline")
    await writeFile(ledger, "[]")
    await runPendingStorageMigration()
    expect(getStorageMigrationStatus()).toMatchObject({
      phase: "completed",
      warning: expect.stringContaining(route.queue)
    })
    expect((await readyCommits(join(target, "git-hooks", "events"))).sort()).toEqual(
      [sha, duringRepair].sort()
    )
    expect((await readFile(failure))[0]).not.toBe(0)
    expect(await readdir(partial)).toEqual([])
    expect(await readRoute()).toMatchObject({ phase: "live", authority: target })
  },
  120000
)
