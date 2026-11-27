import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import { beginStorageGitBarrier, finishStorageGitBarrier } from "../storage-git-barrier"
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
      await writeFile(join(fixture.root, ".cmb-storage-dataset-v1.json"), JSON.stringify({
        version: 1, datasetId: "c98c6c28-a0ff-461c-a0da-a4f29cd7a457"
      }))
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
        phase: "live", authority: fixture.root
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
        await beginStorageGitBarrier(fixture.root, target)
        await cp(fixture.root, target, { recursive: true })
        await git("-c", "core.hooksPath=.disabled-hooks", "commit", "-qm", "fixture")
        await invoke("post-commit")
        const winner = outcome === "commit" ? target : fixture.root
        await finishStorageGitBarrier(winner)
        await finishStorageGitBarrier(winner)
        expect(await readdir(join(winner, events, repoId, "ready"))).toEqual([snapshot])
        expect(await readdir(join(winner, events, repoId, "pending"))).toEqual([])
        const meta = JSON.parse(
          await readFile(join(winner, events, repoId, "ready", snapshot, "meta.json"), "utf8")
        )
        expect(meta.commitSha).toBe((await git("rev-parse", "HEAD")).stdout.trim())
        await writeFile(join(repo, "index.ts"), "export const value = 2")
        await git("add", ".")
        await invoke("pre-commit")
        expect(await readdir(join(winner, events, repoId, "pending"))).toHaveLength(1)
        await git("commit", "-qm", "via installed hooks")
        expect(await readdir(join(winner, events, repoId, "ready"))).toHaveLength(2)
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
      60_000
    )
  }
)
