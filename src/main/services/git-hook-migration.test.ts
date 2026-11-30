import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import { beginStorageGitBarrier, finishStorageGitBarrier } from "../storage-git-barrier"
import { scanStorageTree } from "../storage-migration/filesystem"
import {
  collectPendingGitProofs,
  isGitHistory,
  readGitReplayReceipt,
  saveGitReplayReceipt,
  verifyFrozenGitHistory
} from "../storage-migration/git-history"
import type { GitReplayEvidence } from "../storage-git-barrier"
import { installGitHooks } from "./git-hook-service"

const fixture = vi.hoisted(() => ({ root: "", control: "" }))
vi.mock("../storage", () => ({ getOpenworkDir: () => fixture.root }))
vi.mock("../storage-management/location", () => ({
  getStorageLocation: () => ({ root: fixture.root, source: "selection" }),
  getStorageControlDir: () => fixture.control,
  DATASET_MARKER: ".cmb-storage-dataset-v1.json"
}))
vi.mock("./adoption-tracker", () => ({}))
vi.mock("./code-adoption-push-updater", () => ({}))
vi.mock("./event-reporter", () => ({}))

const exec = promisify(execFile)
let temp: string | undefined
afterEach(async () => {
  if (temp) await rm(temp, { recursive: true, force: true })
  temp = undefined
})

describe.skipIf(process.platform !== "win32")(
  "standalone Git capture across storage migration",
  () => {
    it("keeps incomplete capture evidence and permits a return to the source", async () => {
      temp = await mkdtemp(join(tmpdir(), "cmb-incomplete-ingress-"))
      fixture.root = join(temp, "source")
      fixture.control = join(temp, "control")
      const target = join(temp, "target")
      await mkdir(fixture.root)
      await writeFile(
        join(fixture.root, ".cmb-storage-dataset-v1.json"),
        JSON.stringify({
          version: 1,
          datasetId: "c98c6c28-a0ff-461c-a0da-a4f29cd7a457"
        })
      )
      await beginStorageGitBarrier(fixture.root, target)
      const ingress = join(fixture.control, "git-ingress")
      const route = JSON.parse(await readFile(join(ingress, "route.json"), "utf8"))
      const incomplete = join(ingress, route.queue, "a".repeat(40), "pending", "100-12-a0123456")
      await mkdir(incomplete, { recursive: true })
      await mkdir(target)
      const publish = vi.fn()
      await expect(finishStorageGitBarrier(target, publish)).rejects.toThrow()
      expect(publish).not.toHaveBeenCalled()
      await finishStorageGitBarrier(fixture.root)
      expect(JSON.parse(await readFile(join(ingress, "route.json"), "utf8"))).toMatchObject({
        phase: "live",
        authority: fixture.root
      })
      expect(await readdir(incomplete)).toEqual([])
    }, 30_000)

    it.each(["commit", "cancel"])(
      "reconciles a pre-freeze snapshot on %s",
      async (outcome) => {
        temp = await mkdtemp(join(tmpdir(), "cmb-git-storage-"))
        fixture.root = join(temp, "source")
        fixture.control = join(temp, "control")
        const target = join(temp, "target")
        const repo = join(temp, "项目 with spaces")
        const wrong = join(temp, "unrelated")
        await mkdir(fixture.root)
        await mkdir(repo)
        await writeFile(
          join(fixture.root, ".cmb-storage-dataset-v1.json"),
          JSON.stringify({ version: 1, datasetId: "c98c6c28-a0ff-461c-a0da-a4f29cd7a457" })
        )
        const git = (...args: string[]) => exec("git", args, { cwd: repo })
        await git("init", "-q")
        await git("config", "user.name", "Test")
        await git("config", "user.email", "test@example.org")
        await installGitHooks(repo)
        const invoke = (which: string) =>
          exec(
            process.execPath,
            [join(fixture.root, "git-hooks", "cmbdevclaw-git-hook.cjs"), which],
            { cwd: repo, env: { ...process.env, CMB_COWORK_AGENT_HOME: wrong } }
          )
        await writeFile(join(repo, "index.ts"), "export const value = 1")
        await git("add", ".")
        await invoke("pre-commit")
        const events = join("git-hooks", "events")
        const [repoId] = await readdir(join(fixture.root, events))
        const [snapshot] = await readdir(join(fixture.root, events, repoId, "pending"))
        const historical = join(events, repoId, "ready", "100-123-aaaabbbb")
        const archive = join(events, repoId, "processed", "101-123-aaaabbbb")
        const ledger = join(events, repoId, "processed-commits.json")
        await mkdir(join(fixture.root, historical, "files"), { recursive: true })
        await mkdir(join(fixture.root, archive), { recursive: true })
        await writeFile(join(fixture.root, historical, "files", "0000.blob"), "original history")
        await writeFile(join(fixture.root, archive, "meta.json"), "{}")
        await writeFile(join(fixture.root, ledger), "[]")
        await beginStorageGitBarrier(fixture.root, target)
        const frozen = await scanStorageTree(fixture.root)
        const pendingProofs = await collectPendingGitProofs(fixture.root, frozen)
        await cp(fixture.root, target, { recursive: true })
        await git("-c", "core.hooksPath=.disabled-hooks", "commit", "-qm", "fixture")
        await invoke("post-commit")
        const firstCommit = (await git("rev-parse", "HEAD")).stdout.trim()
        const winner = outcome === "commit" ? target : fixture.root
        const stage = join(temp, "stage")
        let replayHash: string | undefined
        const verification = {
          stage,
          verify: async (evidence: GitReplayEvidence) => {
            const prior = replayHash
              ? await readGitReplayReceipt(stage, replayHash)
              : { tree: frozen, pendingGit: pendingProofs }
            const current = await scanStorageTree(winner, undefined, isGitHistory)
            await verifyFrozenGitHistory(
              fixture.root,
              winner,
              prior.tree,
              current,
              evidence,
              prior.pendingGit
            )
            if (!evidence.live && evidence.items.size)
              replayHash = await saveGitReplayReceipt(stage, winner, current)
          }
        }
        if (outcome === "commit") {
          await mkdir(stage)
          const ingress = join(fixture.control, "git-ingress")
          const route = JSON.parse(await readFile(join(ingress, "route.json"), "utf8"))
          await writeFile(join(repo, "index.ts"), "export const value = 10")
          await git("add", ".")
          await invoke("pre-commit")
          const queued = join(ingress, route.queue, repoId, "pending")
          const [next] = await readdir(queued)
          // Crash with one of two queued events already copied to the destination. Its
          // post-commit then runs while the desktop is down and promotes the spooled copy.
          await cp(join(queued, next), join(target, events, repoId, "pending", next), {
            recursive: true
          })
          await writeFile(join(stage, "git-replay.partial"), "incomplete second event")
          await git("-c", "core.hooksPath=.disabled-hooks", "commit", "-qm", "during recovery")
          await invoke("post-commit")
          // The durable spool is still authoritative if replay finished and the process
          // died immediately before publishing. The retry may also observe a partial staging file.
          await expect(
            finishStorageGitBarrier(
              winner,
              () => {
                throw new Error("interrupted")
              },
              verification
            )
          ).rejects.toThrow("interrupted")
          await writeFile(join(stage, "git-replay.partial"), "interrupted copy")
          for (const member of [
            join(historical, "files", "0000.blob"),
            join(archive, "meta.json"),
            ledger
          ]) {
            const path = join(winner, member)
            const original = await readFile(path)
            await rm(path)
            const publish = vi.fn()
            await expect(finishStorageGitBarrier(winner, publish, verification)).rejects.toThrow(
              "Git 历史"
            )
            await writeFile(path, "changed")
            await expect(finishStorageGitBarrier(winner, publish, verification)).rejects.toThrow(
              "Git 历史"
            )
            expect(publish).not.toHaveBeenCalled()
            await writeFile(path, original)
          }
          const queueReady = join(ingress, route.queue, repoId, "ready", snapshot)
          const targetReady = join(winner, events, repoId, "ready", snapshot)
          for (const member of [join("files", "0000.blob"), "meta.json"]) {
            const from = join(queueReady, member),
              to = join(targetReady, member)
            const original = await readFile(from, "utf8")
            const altered =
              member === "meta.json"
                ? JSON.stringify({ ...JSON.parse(original), gitRoot: temp })
                : "different staged bytes"
            await Promise.all([writeFile(from, altered), writeFile(to, altered)])
            // Queue and target agree but the original pending capture does not.
            await expect(finishStorageGitBarrier(winner, undefined, verification)).rejects.toThrow(
              "Git 历史"
            )
            await Promise.all([writeFile(from, original), writeFile(to, original)])
          }
          await finishStorageGitBarrier(winner, undefined, verification)
          expect(await readdir(stage)).toEqual(["git-replay-" + replayHash + ".json"])
          // The route is live and the original queue is gone. Its previously admitted
          // events must still be present before this interrupted journal can finish.
          const captured = join(winner, events, repoId, "ready", next)
          const temporarilyRemoved = join(stage, "removed")
          await rename(captured, temporarilyRemoved)
          await expect(finishStorageGitBarrier(winner, undefined, verification)).rejects.toThrow(
            "Git 历史"
          )
          await rename(temporarilyRemoved, captured)
        } else await finishStorageGitBarrier(winner)
        await finishStorageGitBarrier(winner)
        expect(await readdir(join(winner, events, repoId, "ready"))).toEqual(
          expect.arrayContaining(["100-123-aaaabbbb", snapshot])
        )
        expect(await readdir(join(winner, events, repoId, "pending"))).toEqual([])
        const meta = JSON.parse(
          await readFile(join(winner, events, repoId, "ready", snapshot, "meta.json"), "utf8")
        )
        expect(meta.commitSha).toBe(firstCommit)
        await writeFile(join(repo, "index.ts"), "export const value = 2")
        await git("add", ".")
        await invoke("pre-commit")
        expect(await readdir(join(winner, events, repoId, "pending"))).toHaveLength(1)
        if (outcome === "commit") {
          // Helpers can capture on the live target after the pointer/route commit and
          // before the journal's last write. Rechecking history must admit these new IDs.
          await rename(fixture.root, fixture.root + "-offline")
          await finishStorageGitBarrier(winner, undefined, verification)
          await rename(fixture.root + "-offline", fixture.root)
        }
        await git("commit", "-qm", "via installed hooks")
        expect(await readdir(join(winner, events, repoId, "ready"))).toHaveLength(
          outcome === "commit" ? 4 : 3
        )
        await expect(readdir(wrong)).rejects.toMatchObject({ code: "ENOENT" })
        if (outcome === "commit") {
          // Reassign the path to a copied data set with the same marker but a different file identity.
          await rename(target, target + "-original")
          await mkdir(target)
          await cp(
            join(fixture.root, ".cmb-storage-dataset-v1.json"),
            join(target, ".cmb-storage-dataset-v1.json")
          )
          await invoke("pre-commit")
          await expect(readdir(join(target, "git-hooks"))).rejects.toMatchObject({ code: "ENOENT" })
        }
      },
      120_000
    )
  }
)
