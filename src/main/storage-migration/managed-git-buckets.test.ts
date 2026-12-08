import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { gitHookRepoKey } from "../services/git-hook-context"
import {
  installGitHooks,
  markInAppCommitProcessed,
  syncGitHookEvents,
  syncRegisteredGitHookEvents,
  uninstallGitHooks
} from "../services/git-hook-service"
import { scanStorageTree } from "./filesystem"
import { rekeyManagedGitBuckets } from "./managed-git-buckets"

const state = vi.hoisted(() => ({ root: "", control: "", events: vi.fn(), pushes: vi.fn() }))
vi.mock("../storage", () => ({ getOpenworkDir: () => state.root }))
vi.mock("../storage-management/location", () => ({
  getStorageLocation: () => ({ root: state.root, source: "selection" }),
  getStorageControlDir: () => state.control
}))
vi.mock("../services/adoption-tracker", () => ({
  isCodeFile: () => true,
  getCommitMeasurementStatus: async () => "completed",
  measureForCommit: async () => true,
  wasEmptyTransferProbe: () => false
}))
vi.mock("../services/event-reporter", () => ({ trackEvent: state.events }))
vi.mock("../services/code-adoption-push-updater", () => ({
  scheduleMarkCodeAdoptionCommitsPushed: state.pushes
}))

const exec = promisify(execFile)
const location = join("project-workspaces", "managed")
let temp: string, source: string, target: string
const bucket = (root: string) => join("git-hooks", "events", gitHookRepoKey(join(root, location)))
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-git-bucket-")))
  state.root = source = join(temp, "C")
  target = join(temp, "D")
  state.control = join(temp, "control")
  await mkdir(join(source, location), { recursive: true })
  vi.clearAllMocks()
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

it("uses the migrated commit and push cursors and ledgers on real Git reactivation", async () => {
  const repo = join(source, location)
  const git = (...args: string[]) => exec("git", args, { cwd: repo })
  const commit = async (value: string) => {
    await writeFile(join(repo, "code.ts"), value)
    await git("add", ".")
    await git("commit", "-qm", value)
    return (await git("rev-parse", "HEAD")).stdout.trim()
  }
  await git("init", "-q")
  await git("config", "user.name", "Example")
  await git("config", "user.email", "test@example.org")
  const seed = await commit("seed")
  await git("update-ref", "refs/remotes/origin/main", seed)
  await installGitHooks(repo)
  expect(await syncGitHookEvents(repo)).toBe("synced")
  await uninstallGitHooks(repo)
  const reported = await commit("already reported")
  await markInAppCommitProcessed(repo, reported)
  const missed = await commit("not yet reported")
  await git("update-ref", "refs/remotes/origin/main", missed)
  await git("update-ref", "refs/remotes/origin/other", seed)

  const tree = await scanStorageTree(source)
  await cp(source, target, { recursive: true, preserveTimestamps: true })
  await rekeyManagedGitBuckets(source, target, target, tree)
  for (const name of [
    "commit-cursor.json",
    "push-cursor.json",
    "processed-commits.json",
    "processed-pushed-commits.json"
  ])
    expect(await readFile(join(target, bucket(target), name))).toEqual(
      await readFile(join(source, bucket(source), name))
    )
  state.root = target
  const reopened = join(target, location)
  state.events.mockClear()
  state.pushes.mockClear()
  await installGitHooks(reopened)
  await syncRegisteredGitHookEvents()
  expect(
    state.events.mock.calls
      .filter(([name]) => name === "git.commit.created")
      .map(([, , props]) => props.commitSha)
  ).toEqual([missed])
  expect(state.pushes.mock.calls.flatMap(([args]) => args.commitShas).sort()).toEqual(
    [reported, missed].sort()
  )
}, 60000)

it("uses a disabled registration for a removed checkout with only a ledger", async () => {
  await rm(join(source, location), { recursive: true })
  const old = join(source, bucket(source))
  await mkdir(old, { recursive: true })
  await writeFile(join(old, "processed-commits.json"), "[]")
  await writeFile(
    join(source, "git-hooks", "repos.json"),
    JSON.stringify([{ gitRoot: join(source, location), enabled: false }])
  )
  const externalKey = gitHookRepoKey(join(temp, "external"))
  const external = join("git-hooks", "events", externalKey, "commit-cursor.json")
  await mkdir(join(source, "git-hooks", "events", externalKey))
  await writeFile(join(source, external), "unchanged")
  await cp(source, target, { recursive: true })
  await rekeyManagedGitBuckets(source, target, target, await scanStorageTree(source))
  expect(await readFile(join(target, bucket(target), "processed-commits.json"), "utf8")).toBe("[]")
  expect(await readFile(join(target, external), "utf8")).toBe("unchanged")
})

it("blocks a pre-existing destination bucket and unfinished items without merging histories", async () => {
  const old = join(source, bucket(source)),
    conflict = join(source, bucket(target))
  await mkdir(old, { recursive: true })
  await writeFile(join(old, "processed-commits.json"), "[]")
  await mkdir(conflict)
  await cp(source, target, { recursive: true })
  await expect(
    rekeyManagedGitBuckets(source, target, target, await scanStorageTree(source))
  ).rejects.toThrow("已有 Git 历史桶")
  await rm(conflict, { recursive: true })
  await mkdir(join(old, "pending", "unfinished"), { recursive: true })
  await expect(
    rekeyManagedGitBuckets(source, target, target, await scanStorageTree(source))
  ).rejects.toThrow("尚未排空")
  expect(await readFile(join(target, bucket(source), "processed-commits.json"), "utf8")).toBe("[]")
})
