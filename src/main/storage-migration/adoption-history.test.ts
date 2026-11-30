import { execFileSync } from "node:child_process"
import { cp, copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  closeAdoptionIndex,
  deferRepoGeneration,
  enqueueCommitJob,
  findPendingGensForFile,
  findTransferFiles,
  getAdoptLineDetails,
  getCommitJob,
  getOutboxEvent,
  initializeAdoptionIndex,
  listDueGenerationRepoChecks,
  markCommitJobProcessing,
  markCommitJobRetry,
  settleGenerationRepoCheck
} from "../services/adoption-index"
import { adoptionRootKey, commitJobKey } from "../services/adoption-path-identity"
import {
  getCommitMeasurementStatus,
  initializeAdoptionTracker,
  measureForCommit,
  shutdownAdoptionTrackerAfterWrites
} from "../services/adoption-tracker"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

const profile = vi.hoisted(() => ({ root: "" }))
vi.mock("../storage", () => ({ getOpenworkDir: () => profile.root }))
vi.mock("electron", () => ({ app: {} }))

describe("adoption history migration", () => {
  const repoName = join("project-workspaces", "Mixed Case")
  const filename = "adoption-index.sqlite"
  let temp: string, source: string, target: string, repo: string
  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "adopt-move-")))
    source = profile.root = join(temp, "source")
    target = join(temp, "target")
    repo = join(source, repoName)
    await mkdir(repo, { recursive: true })
    const db = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
    db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY, metadata TEXT)")
    db.close()
  })
  afterEach(async () => {
    await shutdownAdoptionTrackerAfterWrites()
    closeAdoptionIndex()
    await rm(temp, { recursive: true, force: true })
  })

  it("preserves real commit lookups, retries, deferred labels and transfer evidence in every candidate", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim()
    git("init", "-q")
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "setup"
    )
    const sha = git("rev-parse", "HEAD")
    expect(await initializeAdoptionTracker()).toBe(true)
    expect(await measureForCommit([], sha, Date.now(), repo)).toBe(true)
    const original = getCommitJob(commitJobKey(repo, sha))!
    expect(original.status).toBe("completed")
    const pendingSha = "a".repeat(40)
    const pendingId = commitJobKey(repo, pendingSha)
    enqueueCommitJob({ jobId: pendingId, repoPath: repo, commitSha: pendingSha, createdAt: 1024 })
    markCommitJobProcessing(pendingId)
    markCommitJobRetry(pendingId, Date.now() + 86400000, "retry later")
    const pending = getCommitJob(pendingId)
    const missing = join(repo, "deleted-before-move.ts")
    const event = {
      eventId: "original-event",
      eventName: "code_gen",
      payloadJson: JSON.stringify({ message: missing }),
      createdAt: Date.now()
    }
    expect(deferRepoGeneration(missing, [event])).toBe(true)
    await shutdownAdoptionTrackerAfterWrites()
    const db = new DatabaseSync(join(source, filename))
    const insert = db.prepare(
      "INSERT INTO gen_events(event_id,file_path,shard_file,shard_offset,created_at) VALUES(?,?,?,0,1)"
    )
    insert.run("gen", missing, "original-shard")
    const external = join(temp, "external", "absent.ts")
    insert.run("external", external, "original-shard")
    db.prepare(
      "INSERT INTO adopt_line_details(commit_sha,gen_event_id,file_path,rel_path,details_blob,measured_at,common_dir,source_root,commit_ms) VALUES(?,?,?,?,?,1,?,?,1)"
    ).run(
      sha,
      "gen",
      missing,
      "deleted-before-move.ts",
      new Uint8Array([7]),
      adoptionRootKey(join(repo, ".git")),
      adoptionRootKey(repo)
    )
    db.close()
    await copyFile(join(source, filename), join(source, filename + ".bak"))
    const tree = await scanStorageTree(source)
    await cp(source, target, { recursive: true })
    await validateDataFiles(source, target, target, tree)
    // Re-running the same conversion after a validation interruption is idempotent.
    await validateDataFiles(source, target, target, tree)
    const moved = join(target, repoName)
    const label = join(moved, "deleted-before-move.ts")
    const nextPending = commitJobKey(moved, pendingSha)
    for (const candidate of [filename, filename + ".bak"]) {
      const check = new DatabaseSync(join(target, candidate), { readOnly: true })
      try {
        expect(check.prepare("SELECT COUNT(*) AS n FROM commit_jobs").get()?.n).toBe(2)
        expect(check.prepare("SELECT * FROM commit_jobs WHERE job_id=?").get(nextPending)).toEqual({
          ...pending,
          job_id: nextPending,
          repo_path: moved
        })
        expect(
          check.prepare("SELECT file_path FROM gen_events WHERE event_id='external'").get()
            ?.file_path
        ).toBe(external)
        expect(
          check.prepare("SELECT file_path FROM gen_events WHERE event_id='gen'").get()?.file_path
        ).toBe(label)
      } finally {
        check.close()
      }
    }
    // Restore the converted backup and exercise the actual reader on that recovered image.
    await copyFile(join(target, filename + ".bak"), join(target, filename))
    profile.root = target
    expect(await initializeAdoptionIndex()).toBe(true)
    expect(getCommitJob(commitJobKey(moved, sha))).toEqual({
      ...original,
      job_id: commitJobKey(moved, sha),
      repo_path: moved
    })
    expect(getCommitJob(pendingId)).toBeNull()
    expect(findPendingGensForFile(label, 0).map((row) => row.event_id)).toEqual(["gen"])
    expect(getAdoptLineDetails(sha, "gen")?.file_path).toBe(label)
    expect(
      findTransferFiles(
        adoptionRootKey(join(moved, ".git")),
        "another-worktree",
        ["deleted-before-move.ts"],
        0,
        2
      )
    ).toEqual(new Set(["deleted-before-move.ts"]))
    expect(listDueGenerationRepoChecks(Date.now() + 86400000, 10)).toEqual([
      { id: event.eventId, file: label }
    ])
    expect(settleGenerationRepoCheck(label, "inside", Date.now() + 86400000)).toBe(1)
    expect(getOutboxEvent(event.eventId)?.payload_json).toBe(event.payloadJson)
    expect(await initializeAdoptionTracker()).toBe(true)
    expect(await getCommitMeasurementStatus(moved, sha)).toBe("completed")
    expect(await measureForCommit([], sha, undefined, moved)).toBe(true)
    expect(getCommitJob(commitJobKey(moved, sha))?.completed_at).toBe(original.completed_at)
  }, 60000)

  it("rejects a destination job-key collision and rolls back before overwriting either job", async () => {
    const sha = "b".repeat(40),
      next = join(target, repoName)
    await initializeAdoptionIndex()
    for (const root of [repo, next])
      enqueueCommitJob({
        jobId: commitJobKey(root, sha),
        repoPath: root,
        commitSha: sha,
        createdAt: 1
      })
    closeAdoptionIndex()
    const tree = await scanStorageTree(source)
    await cp(source, target, { recursive: true })
    await expect(validateDataFiles(source, target, target, tree)).rejects.toThrow(
      "重复的仓库或任务键"
    )
    for (const root of [source, target]) {
      const db = new DatabaseSync(join(root, filename), { readOnly: true })
      try {
        expect(db.prepare("SELECT COUNT(*) AS n FROM commit_jobs").get()?.n).toBe(2)
        expect(
          db
            .prepare("SELECT repo_path FROM commit_jobs WHERE job_id=?")
            .get(commitJobKey(repo, sha))?.repo_path
        ).toBe(repo)
      } finally {
        db.close()
      }
    }
  })
})
