import { realpathSync } from "node:fs"
import { execFile, spawn } from "node:child_process"
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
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
import { buildHookWrapper, HOOK_NAMES } from "./git-hook-wrapper"

// Windows hosted runners may expose TEMP through an 8.3 alias.
const fixtureParent = realpathSync.native(tmpdir())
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
    it.each(["pre-commit", "pre-push"])(
      "waits for the last loaded UAT %s after an interrupted takeover",
      async (last) => {
        temp = await mkdtemp(join(fixtureParent, "cmb-uat-inflight-"))
        fixture.root = join(temp, "旧版 数据")
        fixture.control = join(temp, "control")
        const target = join(temp, "target"),
          repo = join(temp, "repo")
        const gitHome = join(fixture.root, "git-hooks")
        await Promise.all([mkdir(gitHome, { recursive: true }), mkdir(repo)])
        await writeFile(
          join(fixture.root, ".cmb-storage-dataset-v1.json"),
          JSON.stringify({ datasetId: "c98c6c28-a0ff-461c-a0da-a4f29cd7a457" })
        )
        const helper = join(gitHome, "cmbdevclaw-git-hook.cjs")
        const original = await readFile(
          join(process.cwd(), "tests/fixtures/git-hooks/uat-v1-helper.txt"),
          "utf8"
        )
        await writeFile(helper, original.replace(/\r\n/g, "\n"))
        await exec("git", ["init", "-q"], { cwd: repo })
        await writeFile(join(repo, "code.ts"), "export const example = true")
        await exec("git", ["add", "."], { cwd: repo })

        // Stop each shipped program inside getGitRoot(), after JS has loaded but before
        // even its first mkdir. pre-push gets a real stdin file, as in the shipped wrapper.
        const preload = join(temp, "pause.cjs")
        await writeFile(
          preload,
          `
const fs = require("node:fs"), cp = require("node:child_process")
const execGit = cp.execFileSync, signal = process.env.CMB_UAT_TEST_SIGNAL
cp.execFileSync = (...args) => {
  cp.execFileSync = execGit
  fs.writeFileSync(signal + ".ready", "")
  const deadline = Date.now() + 60000
  while (!fs.existsSync(signal + ".release") && Date.now() < deadline)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
  return execGit(...args)
}`
        )
        const input = join(temp, "push-stdin")
        await writeFile(
          input,
          `refs/heads/main ${"a".repeat(40)} refs/heads/main ${"0".repeat(40)}\n`
        )
        const stdin = await open(input, "r")
        const writers = [last === "pre-commit" ? "pre-push" : "pre-commit", last].map((mode) => {
          const signal = join(temp!, mode)
          const child = spawn(process.execPath, ["--require", preload, helper, mode], {
            cwd: repo,
            windowsHide: true,
            stdio: [stdin.fd, "ignore", "ignore"],
            env: {
              ...process.env,
              CMB_COWORK_AGENT_HOME: fixture.root,
              CMB_UAT_TEST_SIGNAL: signal
            }
          })
          const done = new Promise((resolve, reject) => {
            child.once("exit", resolve)
            child.once("error", reject)
          })
          return { signal, child, done }
        })
        try {
          await Promise.all(
            writers.map(({ signal }) =>
              expect
                .poll(() => readFile(signal + ".ready", "utf8").catch(() => null), {
                  timeout: 10000
                })
                .toBe("")
            )
          )
          await expect(readdir(join(gitHome, "events"))).rejects.toMatchObject({ code: "ENOENT" })
          // First run publishes the new script, then cannot complete the Windows census.
          // A retry must still wait for both memory-resident UAT programs.
          vi.stubEnv("SystemRoot", temp)
          try {
            await expect(beginStorageGitBarrier(fixture.root, target)).rejects.toThrow(
              "旧版 Git hook"
            )
          } finally {
            vi.unstubAllEnvs()
          }
          expect(await readFile(helper, "utf8")).toContain("// cmb-storage-router-v1")
          const route = join(fixture.control, "git-ingress", "route.json")
          await expect(readFile(route)).rejects.toMatchObject({ code: "ENOENT" })
          const barrier = beginStorageGitBarrier(fixture.root, target)
          const pending = () => Promise.race([barrier.then(() => false), delay(2000, true)])
          expect(await pending()).toBe(true)
          await writeFile(writers[0].signal + ".release", "")
          expect(await writers[0].done).toBe(0)
          expect(await pending()).toBe(true)
          await expect(readFile(route)).rejects.toMatchObject({ code: "ENOENT" })
          await writeFile(writers[1].signal + ".release", "")
          expect(await writers[1].done).toBe(0)
          await barrier
          await cp(fixture.root, target, { recursive: true })
          await finishStorageGitBarrier(target)
          const events = join(target, "git-hooks", "events")
          const [bucket] = await readdir(events)
          expect(await readdir(join(events, bucket, "pending"))).toHaveLength(1)
          expect(await readdir(join(events, bucket, "push-intents"))).toHaveLength(1)
        } finally {
          for (const { child } of writers) if (child.exitCode === null) child.kill()
          await Promise.allSettled(writers.map(({ done }) => done))
          await stdin.close()
        }
      },
      90000
    )

    it.each(["fresh", "UAT"])(
      "keeps %s wrappers capturing after both prior volumes disappear",
      async (version) => {
        temp = await mkdtemp(join(fixtureParent, "cmb-fixed-hook-"))
        const source = join(temp, "C"),
          next = join(temp, "D"),
          final = join(temp, "E")
        fixture.root = source
        fixture.control = join(temp, "control")
        const repo = join(temp, "O'Brien 外部仓库")
        await Promise.all([mkdir(source), mkdir(repo)])
        await writeFile(
          join(source, ".cmb-storage-dataset-v1.json"),
          JSON.stringify({
            version: 1,
            datasetId: "c98c6c28-a0ff-461c-a0da-a4f29cd7a457"
          })
        )
        const terminal = { ...process.env }
        delete terminal.CMB_COWORK_AGENT_HOME
        const git = (...args: string[]) => exec("git", args, { cwd: repo, env: terminal })
        await git("init", "-q")
        await git("config", "user.name", "Storage fixture")
        await git("config", "user.email", "fixture@example.org")
        const hooks = join(repo, ".git", "hooks")
        const user = '#!/bin/sh\necho ran >> "$(git rev-parse --git-dir)/user-runs"\n'
        await writeFile(join(hooks, "pre-commit"), user, { mode: 0o755 })
        await installGitHooks(repo)
        const oldHelper = join(source, "git-hooks", "cmbdevclaw-git-hook.cjs")
        if (version === "UAT") {
          const shippedHelper = await readFile(
            join(process.cwd(), "tests", "fixtures", "git-hooks", "uat-v1-helper.txt"),
            "utf8"
          )
          await writeFile(oldHelper, shippedHelper.replace(/\r\n/g, "\n"))
          for (const hook of HOOK_NAMES) {
            const path = join(hooks, hook)
            await writeFile(path, buildHookWrapper(hook, path, oldHelper, "node"))
          }
        }
        const capture = async (root: string, n: number) => {
          await writeFile(join(repo, "code.ts"), "export const n = " + n)
          await git("add", "code.ts")
          await git("commit", "-qm", String(n))
          const sha = (await git("rev-parse", "HEAD")).stdout.trim()
          const events = join(root, "git-hooks", "events")
          const [bucket] = await readdir(events)
          const ready = join(events, bucket, "ready")
          const snapshots = await Promise.all(
            (await readdir(ready)).map(async (id) =>
              JSON.parse(await readFile(join(ready, id, "meta.json"), "utf8"))
            )
          )
          expect(snapshots.filter((meta) => meta.commitSha === sha)).toHaveLength(1)
        }
        await beginStorageGitBarrier(source, next)
        await finishStorageGitBarrier(source) // Cancel with upgraded wrappers in place.
        await capture(source, 1)
        await beginStorageGitBarrier(source, next)
        await cp(source, next, { recursive: true })
        await finishStorageGitBarrier(next)
        await rename(source, source + "-offline")
        await capture(next, 2)
        await beginStorageGitBarrier(next, final)
        await finishStorageGitBarrier(next)
        await capture(next, 3)
        await beginStorageGitBarrier(next, final)
        await cp(next, final, { recursive: true })
        await finishStorageGitBarrier(final)
        await rename(next, next + "-offline")
        terminal.CMB_COWORK_AGENT_HOME = source
        await capture(final, 4)
        const remote = join(temp, "remote.git")
        await git("init", "--bare", "-q", remote)
        await git("push", remote, "HEAD:refs/heads/main")
        const events = join(final, "git-hooks", "events")
        const [bucket] = await readdir(events)
        expect(await readdir(join(events, bucket, "push-intents"))).toHaveLength(1)
        expect(
          (await readFile(join(repo, ".git", "user-runs"), "utf8")).trim().split(/\r?\n/)
        ).toHaveLength(4)
        await expect(readdir(source)).rejects.toMatchObject({ code: "ENOENT" })
        await expect(readdir(next)).rejects.toMatchObject({ code: "ENOENT" })
      },
      120_000
    )

    it.each(["removed", "customized"])(
      "preserves mixed hooks through cancellation and relocation when post-commit is %s",
      async (postState) => {
        temp = await mkdtemp(join(fixtureParent, "cmb-custom-hooks-"))
        const source = join(temp, "source")
        const target = join(temp, "target")
        const repo = join(temp, "用户仓库")
        const remote = join(temp, "upstream.git")
        fixture.root = source
        fixture.control = join(temp, "control")
        const terminal = { ...process.env }
        delete terminal.CMB_COWORK_AGENT_HOME
        const git = (...args: string[]) => exec("git", args, { cwd: repo, env: terminal })
        await Promise.all([mkdir(source), mkdir(repo)])
        await writeFile(
          join(source, ".cmb-storage-dataset-v1.json"),
          JSON.stringify({ datasetId: "c98c6c28-a0ff-461c-a0da-a4f29cd7a457" })
        )
        await git("init", "-q", "-b", "main")
        await git("config", "user.name", "Storage fixture")
        await git("config", "user.email", "fixture@example.org")
        await git("init", "-q", "--bare", remote)
        await git("remote", "add", "origin", remote)
        const hooks = join(repo, ".git", "hooks")
        const pre = join(hooks, "pre-commit")
        const post = join(hooks, "post-commit")
        const push = join(hooks, "pre-push")
        const oldHelper = join(source, "git-hooks", "cmbdevclaw-git-hook.cjs")
        const fixedHelper = join(fixture.control, "git-ingress", "cmbdevclaw-git-hook.cjs")
        const customPre = "#!/bin/sh\n[ ! -f .git/user-veto ] || exit 17\n"
        const customPush = [
          "#!/bin/sh",
          'printf "%s\\n" "$@" > .git/user-push-args',
          "cat > .git/user-push-input",
          "[ ! -f .git/user-veto ] || exit 23",
          ""
        ].join("\n")
        const editedPost = buildHookWrapper("post-commit", post, oldHelper).replace(
          "#!/bin/sh\n",
          "#!/bin/sh\necho custom >> .git/user-post-log\n"
        )
        await writeFile(push, customPush, { mode: 0o755 })
        await installGitHooks(repo)
        await writeFile(pre, customPre)
        await writeFile(push, buildHookWrapper("pre-push", push, oldHelper))
        if (postState === "removed") await rm(post)
        else await writeFile(post, editedPost)

        const assertHooks = async () => {
          expect(await readFile(pre)).toEqual(Buffer.from(customPre))
          expect(await readFile(push + ".cmbdevclaw-user")).toEqual(Buffer.from(customPush))
          if (postState === "removed") {
            await expect(readFile(post)).rejects.toMatchObject({ code: "ENOENT" })
          } else {
            expect(await readFile(post)).toEqual(Buffer.from(editedPost))
          }
        }
        const commitAndPush = async (label: string) => {
          await writeFile(join(repo, "data.txt"), label)
          await git("add", "data.txt")
          const veto = join(repo, ".git", "user-veto")
          await writeFile(veto, "")
          await expect(git("commit", "-qm", label)).rejects.toHaveProperty("code", 1)
          await rm(veto)
          await git("commit", "-qm", label)
          const sha = (await git("rev-parse", "HEAD")).stdout.trim()
          await writeFile(veto, "")
          await expect(git("push", "origin", "main")).rejects.toHaveProperty("code", 1)
          await rm(veto)
          await git("push", "origin", "main")
          const args = (await readFile(join(repo, ".git", "user-push-args"), "utf8")).trimEnd()
          expect(args.replaceAll("\\", "/")).toBe("origin\n" + remote.replaceAll("\\", "/"))
          expect(await readFile(join(repo, ".git", "user-push-input"), "utf8")).toMatch(
            new RegExp("^refs/heads/main " + sha + " refs/heads/main [a-f0-9]{40}\\n$")
          )
        }
        await commitAndPush("before")
        await beginStorageGitBarrier(source, target)
        await finishStorageGitBarrier(source)
        await assertHooks()
        await beginStorageGitBarrier(source, target)
        await cp(source, target, { recursive: true })
        await finishStorageGitBarrier(target)
        await rename(source, source + "-offline")
        await commitAndPush("after")
        await assertHooks()
        expect(await readFile(push, "utf8")).toContain(fixedHelper)
        const events = join(target, "git-hooks", "events")
        const [bucket] = await readdir(events)
        expect(await readdir(join(events, bucket, "push-intents"))).toHaveLength(2)
        if (postState === "customized") {
          const log = await readFile(join(repo, ".git", "user-post-log"), "utf8")
          expect(log).toBe("custom\ncustom\n")
        }
        await expect(readdir(source)).rejects.toMatchObject({ code: "ENOENT" })
      },
      120_000
    )

    it("keeps incomplete capture evidence and permits a return to the source", async () => {
      temp = await mkdtemp(join(fixtureParent, "cmb-incomplete-ingress-"))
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
        temp = await mkdtemp(join(fixtureParent, "cmb-git-storage-"))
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
