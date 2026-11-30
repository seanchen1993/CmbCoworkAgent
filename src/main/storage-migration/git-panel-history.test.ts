import { execFileSync } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"
import { getGitCommitHistoryForWorkspace, recordGitCommitHistoryAsync } from "../ipc/git-panel"

const profile = vi.hoisted(() => ({ root: "" }))
vi.mock("../storage", () => ({ getOpenworkDir: () => profile.root }))
vi.mock("../db", () => ({ getThreadCore: vi.fn() }))
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] } }))

describe("Git panel commit history migration", () => {
  const name = "git-panel-commit-history.json"
  const internalName = join("project-workspaces", "Mixed Case")
  let temp: string, source: string, target: string, managed: string, external: string

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "git-panel-move-")))
    source = join(temp, "source")
    profile.root = source
    target = join(temp, "target")
    managed = join(source, internalName)
    external = join(temp, "source-other", "Repo")
    for (const repo of [managed, external]) {
      await mkdir(join(repo, "sub"), { recursive: true })
      execFileSync("git", ["-C", repo, "init", "-q"], { windowsHide: true })
    }
    const db = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
    db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY, metadata TEXT)")
    db.close()
  })
  afterEach(async () => {
    await rm(temp, { recursive: true, force: true })
  })
  async function migrate() {
    const tree = await scanStorageTree(source)
    await cp(source, target, { recursive: true })
    await validateDataFiles(source, target, target, tree)
  }

  it("loads real recorded history under the relocated Git root and preserves text and external projects", async () => {
    const message = "CARD-1 #comment fix:keep " + managed + " in the original message #CMBDevClaw"
    const add = (repo: string) =>
      recordGitCommitHistoryAsync({
        workspacePath: join(repo, "sub"),
        fullMessage: message,
        branch: "example",
        commitSha: "abc"
      })
    const previous = await add(managed)
    const other = await add(external)
    expect(previous?.projectPath).toBe(managed)
    expect(other?.projectPath).toBe(external)
    const old = await readFile(join(source, name), "utf8")
    await migrate()
    profile.root = target
    const moved = join(target, internalName)
    expect((await getGitCommitHistoryForWorkspace(join(moved, "sub"))).records).toEqual([
      { ...previous, projectPath: moved }
    ])
    expect((await getGitCommitHistoryForWorkspace(external)).records).toEqual([other])
    expect((await getGitCommitHistoryForWorkspace(managed)).records).toEqual([])
    expect(await readFile(join(source, name), "utf8")).toBe(old)
  })

  it("rejects an existing destination lookup key without changing either copy", async () => {
    await recordGitCommitHistoryAsync({
      workspacePath: managed,
      fullMessage: "CARD-2 #comment feat:keep original #CMBDevClaw"
    })
    const data = JSON.parse(await readFile(join(source, name), "utf8"))
    const dest = resolve(target, internalName)
    data[process.platform === "win32" ? dest.toUpperCase().replace(/\\/g, "/") : dest] = []
    const before = JSON.stringify(data)
    await writeFile(join(source, name), before)
    await expect(migrate()).rejects.toThrow("同名仓库键")
    expect(await readFile(join(target, name), "utf8")).toBe(before)
    expect(await readFile(join(source, name), "utf8")).toBe(before)
  })
})
