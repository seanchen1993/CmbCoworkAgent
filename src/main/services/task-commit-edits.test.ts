import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { recordTaskCommitEdit, verifyTaskCommitEdits } from "./task-commit-edits"
import { hasCleanTaskCommitBaseline } from "./task-commit-baseline"

const rows = vi.hoisted(() => new Map<string, unknown[]>())
vi.mock("../db", () => ({
  getDb: () => ({
    run: (_query: string, params: unknown[]) =>
      rows.set(JSON.stringify(params.slice(0, 4)), params.slice(4, 6)),
    exec: (_query: string, params: string[]) => [
      { values: [rows.get(JSON.stringify(params.slice(0, 4)))] }
    ]
  })
}))
let root: string | undefined
afterEach(() => {
  rows.clear()
  if (root) rmSync(root, { recursive: true, force: true })
})

function createRepository(autocrlf: boolean) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "task-commit-bytes-")))
  root = directory
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true
    }).trim()
  git("init", "-q")
  git("config", "user.name", "Test")
  git("config", "user.email", "fixture@example.test")
  git("config", "core.autocrlf", String(autocrlf))
  git("config", "commit.gpgsign", "false")
  return { directory, git }
}

it("verifies CRLF blobs in a batch and rejects an unrelated executable mode change", async () => {
  const { directory, git } = createRepository(true)
  const files = ["first file.txt", "second.txt"]
  for (const file of files) writeFileSync(path.join(directory, file), "before\r\n")
  git("add", ".")
  git("commit", "-qm", "initial")
  const parent = git("rev-parse", "HEAD")
  for (const file of files) {
    writeFileSync(path.join(directory, file), "after\r\n")
    recordTaskCommitEdit("task", "version", path.join(directory, file), "before\r\n", "after\r\n")
  }
  const verify = (candidate?: { parent: string; sha: string }) =>
    verifyTaskCommitEdits("task", "version", directory, files, new Map(), candidate)
  expect(await verify()).toBe(true)
  git("add", ".")
  const candidate = () => ({
    parent,
    sha: git("commit-tree", git("write-tree"), "-p", parent, "-m", "candidate")
  })
  expect(await verify(candidate())).toBe(true)
  git("update-index", "--chmod=+x", "--", files[0])
  expect(await verify(candidate())).toBe(false)
}, 60_000)

it("isolates edit evidence for thread and design subjects with the same ID and file", async () => {
  const { directory, git } = createRepository(false)
  const file = "shared.txt"
  const absolute = path.join(directory, file)
  const thread = { kind: "thread", id: "task" } as const
  const design = { kind: "design", id: "task" } as const
  writeFileSync(absolute, "before\n")
  git("add", file)
  git("commit", "-qm", "initial")

  recordTaskCommitEdit(thread, "version", absolute, "before\n", "thread\n")
  recordTaskCommitEdit(design, "version", absolute, "before\n", "design\n")
  const verify = (subject: typeof thread | typeof design) =>
    verifyTaskCommitEdits(subject, "version", directory, [file])

  writeFileSync(absolute, "thread\n")
  expect(await verify(thread)).toBe(true)
  expect(await verify(design)).toBe(false)
  writeFileSync(absolute, "design\n")
  expect(await verify(thread)).toBe(false)
  expect(await verify(design)).toBe(true)
}, 60_000)

it("treats a preexisting dirty directory as covering its descendants only", () => {
  const scope = path.resolve("fixture")
  const baseline = { [scope]: ["old", "index.txt"] }
  expect(hasCleanTaskCommitBaseline(baseline, scope, ["old/nested/new.txt"])).toBe(false)
  expect(hasCleanTaskCommitBaseline(baseline, scope, ["older/new.txt"])).toBe(true)
  expect(hasCleanTaskCommitBaseline({ [scope]: ["."] }, scope, ["new.txt"])).toBe(false)
})
