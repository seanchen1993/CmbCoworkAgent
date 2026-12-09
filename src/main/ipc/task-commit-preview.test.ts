import { EventEmitter } from "node:events"
import { execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ipcMain, type IpcMainInvokeEvent } from "electron"
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import * as taskCommit from "../services/task-bound-git-commit"
import { buildGitPanelDiffState, buildGitPanelFileDiffState, registerModelHandlers } from "./models"
import { prepareGitPanelWrite } from "../services/git-worktree-write-gate"
import { resolveTaskCommitTarget } from "../services/task-commit-target"
import * as recovery from "../services/git-push-recovery"
import * as gitProcess from "../services/git-graph-process"
import { ApprovalDecisionBroker } from "../agent/approval-decision-broker"
import type { ApprovalRequest } from "../types"
import { resolveGitOperationPath } from "../services/git-repository-discovery"
import { findSelectedCaseRenameSources } from "./git-panel-case-rename"

const mock = vi.hoisted(() => ({
  binding: vi.fn(),
  currentBinding: vi.fn(),
  dbRun: vi.fn(),
  thread: vi.fn(),
  projection: vi.fn(),
  history: vi.fn(),
  adoption: vi.fn()
}))
vi.mock("electron", () => ({
  app: { getPath: () => tmpdir(), getName: () => "test", getVersion: () => "test" },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  dialog: {},
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))
vi.mock("../services/task-commit-binding", () => ({
  readTaskCommitBinding: mock.binding,
  readCurrentTaskCommitBinding: mock.currentBinding
}))
vi.mock("../db", async (load) => ({
  ...(await load<typeof import("../db")>()),
  getDb: () => ({ run: mock.dbRun, exec: () => [] }),
  updateThread: (_threadId: string, patch: { metadata?: string }) => ({ ...mock.thread(), ...patch }),
  getThreadCore: mock.thread
}))
vi.mock("../thread-metadata-hydration/client", async (load) => ({
  ...(await load<typeof import("../thread-metadata-hydration/client")>()),
  readThreadGitContextInWorker: mock.projection
}))
vi.mock("./git-panel", async (load) => ({
  ...(await load<typeof import("./git-panel")>()),
  recordGitCommitHistoryAsync: mock.history
}))
vi.mock("../services/adoption-tracker", async (load) => ({
  ...(await load<typeof import("../services/adoption-tracker")>()),
  measureForCommit: mock.adoption
}))
vi.mock("../services/git-hook-service", async (load) => ({
  ...(await load<typeof import("../services/git-hook-service")>()),
  markInAppCommitProcessed: vi.fn()
}))

const container = realpathSync(mkdtempSync(path.join(tmpdir(), "task-commit-preview-")))
const workspace = path.join(container, "chat")
const target = path.join(container, "repo")
const sibling = path.join(container, "linked")
const metadata = { workspacePath: workspace, llmModifiedFiles: ["same.txt"] }
const context = {
  metadata,
  workspacePath: workspace,
  isWorktree: false,
  isGitRepo: false,
  worktreeBaseCommit: null,
  worktreeBranch: null,
  repositories: []
}
const options = { worktreePath: target, commitBindingVersion: "v1" }

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim()
}

beforeAll(() => {
  mkdirSync(workspace)
  mkdirSync(target)
  writeFileSync(path.join(workspace, "same.txt"), "chat copy\n")
  git(target, "init", "-q")
  git(target, "config", "user.name", "test")
  git(target, "config", "user.email", "test@invalid.example")
  writeFileSync(path.join(target, "same.txt"), "target original\n")
  git(target, "add", ".")
  git(target, "commit", "-qm", "initial")
  git(target, "worktree", "add", "-qb", "sibling", sibling)
  registerModelHandlers(ipcMain, undefined, (event) => event.sender.id === 77)
})
beforeEach(() => {
  mock.currentBinding.mockReturnValue({ version: "v1" })
  mock.binding.mockResolvedValue({
    version: "v1",
    workspacePath: workspace,
    repositoryPaths: [target],
    cardNumber: "C-1"
  })
  mock.thread.mockReturnValue({ metadata: JSON.stringify(metadata), created_at: 1 })
  mock.projection.mockResolvedValue({ metadata })
  writeFileSync(path.join(target, "same.txt"), "target modified\n")
})
afterAll(() => rmSync(container, { recursive: true, force: true }))

describe("Git panel task repository reads", { timeout: 30_000 }, () => {
  const event = { sender: Object.assign(new EventEmitter(), { id: 77 }) } as unknown as IpcMainInvokeEvent
  const repository = { worktreePath: target, panelRepository: true }
  function invoke(
    name: string,
    input: Record<string, unknown> = {},
    sender = event
  ) {
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(
      ([channel]) => channel === "workspace:" + name
    )![1]
    return handler(sender, { threadId: "task", ...input })
  }

  // Use GIT_TRACE=<absolute writable file> with CMB_MULTI_COMMIT_PERF=1 so spawned
  // Git processes are counted as well as the IPCs. Run in isolation for consistent timings.
  it.skipIf(process.env.CMB_MULTI_COMMIT_PERF !== "1")("benchmarks the full multi-repository manual preview", async () => {
    const trace = process.env.GIT_TRACE
    if (!trace || !path.isAbsolute(trace)) throw new Error("An absolute GIT_TRACE file is required")
    const cases = [
      { repos: 1, filesPerRepo: 128 }, { repos: 8, filesPerRepo: 128 }, { repos: 8, filesPerRepo: 1250 }
    ]
    type Sample = { ms: number; commands: number; rootProbes: number; contentReads: number }
    const results: Sample[][] = []
    for (const { repos, filesPerRepo } of cases) {
      const root = mkdtempSync(path.join(container, "preview-bench-"))
      for (let i = 0; i < repos; i++) {
        const checkout = path.join(root, `repo-${i}`)
        mkdirSync(checkout)
        git(checkout, "init", "-q")
        writeFileSync(path.join(checkout, "file-0.txt"), "original\n")
        git(checkout, "add", "file-0.txt")
        git(checkout, "-c", "user.name=Benchmark", "-c", "user.email=benchmark@invalid.example", "commit", "-qm", "seed")
        for (let n = 0; n < filesPerRepo; n++) {
          writeFileSync(path.join(checkout, `file-${n}.txt`), "pending\n")
        }
      }
      mock.projection.mockResolvedValue({ metadata: { workspacePath: root } })
      mock.binding.mockResolvedValue(null)
      const samples: Sample[] = []
      for (let round = 0; round < 3; round++) {
        const offset = readFileSync(trace).length
        const start = performance.now()
        const catalog = await invoke("listGitPanelRepositories") as Array<{ path: string }>
        expect(catalog).toHaveLength(repos)
        let nextRepo = 0
        await Promise.all(Array.from({ length: Math.min(repos, 3) }, async () => {
          while (nextRepo < catalog.length) {
            const { path: worktreePath } = catalog[nextRepo++]
            const preview = await invoke("getManualCommitFiles", { options: { worktreePath } })
            expect(preview.success, preview.error).toBe(true)
            expect(preview.files).toHaveLength(filesPerRepo)
          }
        }))
        const ms = Math.round(performance.now() - start)
        const lines = readFileSync(trace).subarray(offset).toString().split(/\r?\n/)
          .filter(line => line.includes("built-in: git "))
        expect(lines.length).toBeGreaterThan(0)
        samples.push({
          ms, commands: lines.length, rootProbes: lines.filter(line => line.includes("--show-toplevel")).length,
          contentReads: lines.filter(line => /built-in: git (diff|show|cat-file|hash-object)\b/.test(line)).length
        })
      }
      console.log("GIT_MULTI_COMMIT_PREVIEW_PERF", JSON.stringify({ repos, filesPerRepo, samples }))
      results.push(samples)
      // The benchmark can leave ten thousand fixture files in a single round.
      // Clean them within its time budget instead of charging normal-suite teardown.
      rmSync(root, { recursive: true, force: true })
    }
    const max = (samples: Sample[], field: "commands" | "rootProbes") =>
      Math.max(...samples.map(sample => sample[field]))
    expect(results.flat().every(sample => sample.contentReads === 0)).toBe(true)
    expect(max(results[1], "commands")).toBeLessThanOrEqual(8 * (1 + max(results[0], "commands")))
    expect(max(results[1], "rootProbes")).toBeLessThanOrEqual(8 * (1 + max(results[0], "rootProbes")))
    expect(max(results[2], "commands")).toBeLessThanOrEqual(max(results[1], "commands") + 8)
  }, 240_000)

  it("rejects an aggregate workspace diff after a same-SHA checkout or scope change", async () => {
    const repo = mkdtempSync(path.join(container, "panel-detail-"))
    git(repo, "init", "-q")
    git(repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base")
    writeFileSync(path.join(repo, "new.txt"), "visible change\n")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    await invoke("listGitPanelRepositories")
    const preview = await invoke("getManualCommitFiles", { options: { worktreePath: repo } })
    const detail = () => invoke("getGitPanelFileDiff", {
      filePath: "new.txt", options: { worktreePath: repo, panelRevision: preview.panelRevision }
    })
    expect((await detail()).file.diff).toContain("visible change")
    git(repo, "checkout", "-qb", "same-commit")
    expect(await detail()).toMatchObject({ success: false })
    mock.projection.mockResolvedValue({ metadata: { workspacePath: workspace } })
    expect(await detail()).toMatchObject({ success: false })
  })

  it("commits independent manual selections and rejects replay or a changed checkout", async () => {
    const work = mkdtempSync(path.join(container, "manual-work-"))
    const external = mkdtempSync(path.join(container, "manual-extra-"))
    for (const repo of [work, external]) {
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "test")
      git(repo, "config", "user.email", "test@invalid.example")
      writeFileSync(path.join(repo, "same.txt"), "original\n")
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "base")
      writeFileSync(path.join(repo, "same.txt"), "selected\n")
      writeFileSync(path.join(repo, "unselected"), "indexed\n")
      git(repo, "add", "unselected")
      writeFileSync(path.join(repo, "unselected"), "working\n")
    }
    mock.projection.mockResolvedValue({ metadata: { workspacePath: work } })
    mock.binding.mockResolvedValue({ version: "v1", workspacePath: work, repositoryPaths: [external], cardNumber: "C-1" })
    const listed = await invoke("listGitPanelRepositories")
    expect(listed).toHaveLength(2)
    const scopes = [{ worktreePath: work }, { worktreePath: external, panelRepository: true }]
    const previews = await Promise.all(scopes.map(options => invoke("getManualCommitFiles", { options })))
    for (const preview of previews) {
      expect(preview.success, preview.error).toBe(true)
      expect(preview.files.map((file: { path: string }) => file.path)).toEqual(["same.txt", "unselected"])
      expect(preview.panelRevision).toBeTruthy()
    }
    expect(previews[1]).toMatchObject({ panelBindingVersion: "v1", panelCardNumber: "C-1" })
    const message = "C-1 #comment fix:two repositories #CMBDevClaw"
    const confirm = (index: number, preview = previews[index]) => invoke("commitWorktree", {
      message, filePaths: ["same.txt"], options: {
        ...scopes[index], manualCommitSelection: true, panelRevision: preview.panelRevision,
        panelBindingVersion: preview.panelBindingVersion
      }
    })
    const first = await confirm(0)
    expect(first).toMatchObject({ success: true, commitSha: git(work, "rev-parse", "HEAD") })
    git(external, "checkout", "-qb", "different-at-same-sha")
    expect(await confirm(1)).toMatchObject({ success: false })
    const retry = await invoke("getManualCommitFiles", { options: scopes[1] })
    expect(await confirm(1, retry)).toMatchObject({ success: true, commitSha: git(external, "rev-parse", "HEAD") })
    expect(await confirm(0)).toMatchObject({ success: false })
    expect((await invoke("getManualCommitFiles", { options: { worktreePath: external } })).success).toBe(false)
    for (const repo of [work, external]) {
      expect(git(repo, "rev-list", "--count", "HEAD")).toBe("2")
      expect(git(repo, "show", "--pretty=format:", "--name-only", "HEAD")).toBe("same.txt")
      expect(git(repo, "show", ":unselected")).toBe("indexed")
      expect(readFileSync(path.join(repo, "unselected"), "utf8")).toBe("working\n")
    }
  })

  it.each([false, true])("rejects a local panel selection after checkout at the same HEAD (nested: %s)", async nested => {
    const folder = mkdtempSync(path.join(container, "local-panel-revision-"))
    const repo = path.join(folder, "main")
    mkdirSync(repo)
    if (nested) {
      const child = path.join(folder, "other")
      mkdirSync(child)
      git(child, "init", "-q")
    }
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    writeFileSync(path.join(repo, "selected"), "base\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    const initial = git(repo, "rev-parse", "HEAD")
    writeFileSync(path.join(repo, "selected"), "working\n")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: nested ? folder : repo } })
    const preview = await invoke("getGitPanelDiffs", { options: {
      includeDiffs: false, includePanelRevision: true
    } })
    const revision = nested
      ? preview.repositories?.find((item: { path: string }) => item.path === repo)?.panelRevision
      : preview.panelRevision
    expect(revision, preview.error).toBeTruthy()
    git(repo, "checkout", "-qb", "other-at-same-head")
    const result = await invoke("commitWorktree", {
      message: "C-1 #comment fix:local checkout #CMBDevClaw", filePaths: ["selected"],
      options: { worktreePath: repo, panelRevision: revision }
    })
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("变更") })
    expect(git(repo, "rev-parse", "HEAD")).toBe(initial)
    expect(git(repo, "show", ":selected")).toBe("base")
  })

  it.each(["branch", "detached", "unborn"])("refuses a hook checkout during a %s commit", async mode => {
    const repo = mkdtempSync(path.join(container, "hook-checkout-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    git(repo, "symbolic-ref", "HEAD", "refs/heads/reviewed")
    writeFileSync(path.join(repo, "selected"), "base\n")
    let parent = ""
    if (mode !== "unborn") {
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "base")
      parent = git(repo, "rev-parse", "HEAD")
      git(repo, "branch", "other")
      if (mode === "detached") git(repo, "checkout", "--detach", "-q")
    }
    writeFileSync(path.join(repo, "selected"), "working\n")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    const preview = await invoke("getGitPanelDiffs", { options: { includePanelRevision: true } })
    const hook = path.join(repo, ".git", "hooks", "pre-commit")
    const checkout = mode === "unborn" ? "git symbolic-ref HEAD refs/heads/other" : "git checkout -q other"
    writeFileSync(hook, "#!/bin/sh\n" + checkout + "\n", { mode: 0o755 })
    const confirm = (panelRevision: string) => invoke("commitWorktree", {
      message: "C-1 #comment fix:selected #CMBDevClaw", filePaths: ["selected"],
      options: { worktreePath: repo, panelRevision }
    })
    const result = await confirm(preview.panelRevision)
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("变更") })
    expect(git(repo, "symbolic-ref", "HEAD")).toBe("refs/heads/other")
    if (parent) {
      expect(git(repo, "rev-parse", "reviewed")).toBe(parent)
      expect(git(repo, "rev-parse", "other")).toBe(parent)
    } else {
      expect(git(repo, "for-each-ref", "refs/heads")).toBe("")
    }
    rmSync(hook)
    if (mode === "detached") git(repo, "checkout", "-q", "--detach", parent)
    const fresh = await invoke("getGitPanelDiffs", { options: { includePanelRevision: true } })
    const accepted = await confirm(fresh.panelRevision)
    expect(accepted.success, accepted.error).toBe(true)
    expect(git(repo, "show", "HEAD:selected")).toBe("working")
  }, 90_000)

  it("forwards the native reference transaction and records its SHA before post-commit", async () => {
    const repo = mkdtempSync(path.join(container, "panel-reference-hooks-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    git(repo, "symbolic-ref", "HEAD", "refs/heads/reviewed")
    writeFileSync(path.join(repo, "selected"), "base")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    const base = git(repo, "rev-parse", "HEAD")
    git(repo, "branch", "other")
    writeFileSync(path.join(repo, "selected"), "working")
    const hookDir = path.join(repo, ".git", "hooks")
    writeFileSync(path.join(hookDir, "reference-transaction"), [
      "#!/bin/sh", 'cat >> ".git/log-$1"', 'if test "$1" = prepared && test -f .git/veto; then exit 1; fi', ""
    ].join("\n"), { mode: 0o755 })
    writeFileSync(path.join(hookDir, "post-commit"), "#!/bin/sh\ngit checkout -q other\n", { mode: 0o755 })
    writeFileSync(path.join(repo, ".git", "veto"), "")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    const preview = await invoke("getGitPanelDiffs", { options: { includePanelRevision: true } })
    const confirm = () => invoke("commitWorktree", {
      message: "C-1 #comment fix:published sha #CMBDevClaw", filePaths: ["selected"],
      options: { worktreePath: repo, panelRevision: preview.panelRevision }
    })
    expect((await confirm()).success).toBe(false)
    expect(git(repo, "rev-parse", "reviewed")).toBe(base)
    rmSync(path.join(repo, ".git", "veto"))
    const result = await confirm()
    const published = git(repo, "rev-parse", "reviewed")
    expect(result.success, result.error).toBe(true)
    expect(result.commitSha).toBe(published)
    expect(result.warning).toBeTruthy()
    expect(git(repo, "rev-parse", "HEAD")).toBe(base)
    const transaction = base + " " + published + " refs/heads/reviewed"
    expect(readFileSync(path.join(repo, ".git", "log-prepared"), "utf8")).toContain(transaction)
    expect(readFileSync(path.join(repo, ".git", "log-committed"), "utf8")).toContain(transaction)
  }, 90_000)

  it("rejects a workspace junction redirected to another directory in the same checkout", async () => {
    const repo = mkdtempSync(path.join(container, "panel-scope-"))
    const junction = path.join(container, "panel-workspace-link")
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    for (const dir of ["a", "b"]) {
      mkdirSync(path.join(repo, dir))
      writeFileSync(path.join(repo, dir, "selected"), "base\n")
    }
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    const head = git(repo, "rev-parse", "HEAD")
    for (const dir of ["a", "b"]) writeFileSync(path.join(repo, dir, "selected"), dir + "\n")
    const linkType = process.platform === "win32" ? "junction" : "dir"
    symlinkSync(path.join(repo, "a"), junction, linkType)
    mock.projection.mockResolvedValue({ metadata: { workspacePath: junction } })
    const preview = await invoke("getGitPanelDiffs", { options: { includePanelRevision: true } })
    expect(preview.success, preview.error).toBe(true)
    expect(preview.files).toEqual([expect.objectContaining({ path: "selected" })])
    const commit = () => invoke("commitWorktree", {
      message: "C-1 #comment fix:workspace scope #CMBDevClaw", filePaths: ["selected"],
      options: { panelRevision: preview.panelRevision }
    })
    rmSync(junction)
    symlinkSync(path.join(repo, "b"), junction, linkType)
    expect(await commit()).toMatchObject({ success: false, error: expect.stringContaining("变更") })
    expect(git(repo, "rev-parse", "HEAD")).toBe(head)
    expect(git(repo, "show", ":b/selected")).toBe("base")
    rmSync(junction)
    symlinkSync(path.join(repo, "a"), junction, linkType)
    expect(await commit()).toMatchObject({ success: true })
    expect(git(repo, "show", "--format=", "--name-only", "HEAD")).toBe("a/selected")
  })

  it.each(["multi", "workspace", "authorized"])(
    "rejects a successful hook that stages an unselected path for the %s panel",
    async mode => {
      const repo = mkdtempSync(path.join(container, "manual-hook-range-"))
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "test")
      git(repo, "config", "user.email", "test@invalid.example")
      writeFileSync(path.join(repo, "tracked"), "base\n")
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "initial")
      const head = git(repo, "rev-parse", "HEAD")
      writeFileSync(path.join(repo, "tracked"), "chosen\n")
      writeFileSync(path.join(repo, "other"), "staged\n")
      git(repo, "add", "other")
      writeFileSync(path.join(repo, "other"), "unselected\n")
      const hooks = path.join(repo, "custom hooks")
      mkdirSync(hooks)
      git(repo, "config", "core.hooksPath", hooks)
      writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\ngit add -- other\n", { mode: 0o755 })
      const workspacePath = mode === "authorized" ? workspace : repo
      mock.projection.mockResolvedValue({ metadata: { workspacePath } })
      mock.binding.mockResolvedValue({ workspacePath, version: "v1", repositoryPaths: [repo] })
      await invoke("listGitPanelRepositories")
      const scope = { worktreePath: repo, panelRepository: mode === "authorized" }
      const preview = await invoke("getManualCommitFiles", { options: scope })
      const options = mode === "workspace" ? { worktreePath: repo } : {
        ...scope, panelRevision: preview.panelRevision, panelBindingVersion: preview.panelBindingVersion,
        manualCommitSelection: mode === "multi"
      }
      const index = readFileSync(path.join(repo, ".git", "index"))
      const result = await invoke("commitWorktree", {
        message: "C-1 #comment fix:hook selection #CMBDevClaw", filePaths: ["tracked"],
        options
      })
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("选定文件范围") })
      expect(git(repo, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(path.join(repo, ".git", "index"))).toEqual(index)
      const order = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]
      writeFileSync(path.join(hooks, "record.sh"), 'echo "$1" >> .git/hook-order\n')
      for (const hook of order) {
        writeFileSync(path.join(hooks, hook),
          `#!/bin/sh\nsh "$(git rev-parse --git-path hooks)/record.sh" ${hook}\n`, { mode: 0o755 })
      }
      expect(await invoke("commitWorktree", {
        message: "C-1 #comment fix:valid hooks #CMBDevClaw", filePaths: ["tracked"],
        options
      })).toMatchObject({ success: true })
      expect(readFileSync(path.join(repo, ".git", "hook-order"), "utf8").trim().split(/\r?\n/)).toEqual(order)
      expect(git(repo, "show", "--format=", "--name-only", "HEAD")).toBe("tracked")
      expect(git(repo, "show", ":other")).toBe("staged")
      expect(readFileSync(path.join(repo, "other"), "utf8")).toBe("unselected\n")
    }
  )

  it.runIf(process.platform === "win32").each([
    ["workspace", "staged"], ["workspace", "untracked"], ["workspace", "working"],
    ["authorized", "staged"], ["authorized", "untracked"], ["authorized", "working"]
  ])(
    "requires both sides for the %s panel with the destination %s after a case-only rename",
    async (mode, destination) => {
      const repo = mkdtempSync(path.join(container, "case-alias-side-"))
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "test")
      git(repo, "config", "user.email", "test@invalid.example")
      git(repo, "config", "core.autocrlf", "false")
      writeFileSync(path.join(repo, "readme.txt"), "original\n")
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "initial")
      if (destination === "staged") {
        git(repo, "mv", "readme.txt", "middle")
        git(repo, "mv", "middle", "README.txt")
        writeFileSync(path.join(repo, "README.txt"), "completely rewritten\n")
        git(repo, "add", "README.txt")
      } else {
        if (destination === "working") git(repo, "config", "core.ignorecase", "false")
        else git(repo, "rm", "--cached", "readme.txt")
        renameSync(path.join(repo, "readme.txt"), path.join(repo, "middle"))
        renameSync(path.join(repo, "middle"), path.join(repo, "README.txt"))
      }
      writeFileSync(path.join(repo, "README.txt"), "working content\n")
      expect(git(repo, "status", "--porcelain")).toContain(
        destination === "staged" ? "AM README.txt" : "?? README.txt"
      )
      const workspacePath = mode === "authorized" ? workspace : repo
      mock.projection.mockResolvedValue({ metadata: { workspacePath } })
      mock.binding.mockResolvedValue({ workspacePath, version: "v1", repositoryPaths: [repo] })
      const scope = { worktreePath: repo, panelRepository: mode === "authorized" }
      const list = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
      const options = { ...scope, panelRevision: list.panelRevision, panelBindingVersion: list.panelBindingVersion }
      const head = git(repo, "rev-parse", "HEAD")
      const index = readFileSync(path.join(repo, ".git", "index"))
      for (const file of ["readme.txt", "README.txt"]) {
        const result = await invoke("commitWorktree", {
          message: "C-1 #comment fix:one side #CMBDevClaw", filePaths: [file], options
        })
        expect(result).toMatchObject({ success: false, error: expect.stringContaining("请同时选择") })
        expect(git(repo, "rev-parse", "HEAD")).toBe(head)
        expect(readFileSync(path.join(repo, ".git", "index"))).toEqual(index)
        expect(readFileSync(path.join(repo, "README.txt"), "utf8")).toBe("working content\n")
      }
      const both = await invoke("commitWorktree", {
        message: "C-1 #comment fix:both sides #CMBDevClaw", filePaths: ["readme.txt", "README.txt"], options
      })
      expect(both.success, both.error).toBe(true)
      expect(git(repo, "ls-tree", "--name-only", "HEAD")).toBe("README.txt")
      expect(git(repo, "show", "HEAD:README.txt")).toBe("working content")
      expect(git(repo, "status", "--porcelain")).toBe("")
    }
  )

  it.each([false, true])("preserves unchecked staging from a post-index-change hook (case rename: %s)", async caseRename => {
    const repo = mkdtempSync(path.join(container, "post-index-change-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    for (const file of ["chosen", "generated"]) writeFileSync(path.join(repo, file), "base\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    writeFileSync(path.join(repo, "generated"), "original staging\n")
    git(repo, "add", "generated")
    writeFileSync(path.join(repo, "generated"), "working copy\n")
    const files = caseRename ? ["chosen", "CHOSEN"] : ["chosen"]
    if (caseRename) {
      git(repo, "mv", "chosen", "middle")
      git(repo, "mv", "middle", "CHOSEN")
    }
    writeFileSync(path.join(repo, files.at(-1)!), "chosen\n")
    writeFileSync(path.join(repo, ".git", "hooks", "post-index-change"), [
      "#!/bin/sh",
      "if ! test -f .git/index-hook-ran; then",
      "  touch .git/index-hook-ran",
      "  git add -- generated",
      "fi", ""
    ].join("\n"), { mode: 0o755 })
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    const result = await invoke("commitWorktree", {
      message: "C-1 #comment fix:generated file #CMBDevClaw", filePaths: files,
      options: { worktreePath: repo }
    })
    expect(result.success, result.error).toBe(true)
    expect(existsSync(path.join(repo, ".git", "index-hook-ran"))).toBe(true)
    expect(git(repo, "show", "HEAD:generated")).toBe("base")
    expect(git(repo, "show", "HEAD:" + files.at(-1))).toBe("chosen")
    expect(git(repo, "show", ":generated")).toBe("original staging")
    expect(readFileSync(path.join(repo, "generated"), "utf8")).toBe("working copy\n")
  })

  it.runIf(process.platform === "win32")("detects a selected alias after 21 MiB of unrelated status output", async () => {
    const repo = mkdtempSync(path.join(container, "wide-case-status-"))
    const folder = path.join(repo, "子目录")
    mkdirSync(folder)
    writeFileSync(path.join(folder, "FILE"), "selected rename\n")
    const reader = vi.spyOn(gitProcess, "runGitProcessTree").mockImplementation(async (_args, options) => {
      const noise = Buffer.from(("A  unrelated-" + "x".repeat(1000) + "\0").repeat(64))
      for (let sent = 0; sent < 21 * 1024 * 1024; sent += noise.length) options.consume!(noise)
      const selected = Buffer.from("D  子目录/file\0A  子目录/FILE\0")
      // Split the multi-byte directory name across the process output chunks.
      options.consume!(selected.subarray(0, 4))
      options.consume!(selected.subarray(4))
      return ""
    })
    try {
      await expect(findSelectedCaseRenameSources(repo, repo, new Set(["子目录/FILE"]), {}))
        .rejects.toThrow("请同时选择")
    } finally {
      reader.mockRestore()
    }
  })

  it("commits a case-only rename without including or changing unrelated staging", async () => {
    const repo = mkdtempSync(path.join(container, "manual-case-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    git(repo, "config", "core.autocrlf", "false")
    writeFileSync(path.join(repo, "readme.txt"), "initial\n")
    writeFileSync(path.join(repo, "other"), "initial\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    const head = git(repo, "rev-parse", "HEAD")
    git(repo, "mv", "readme.txt", "intermediate")
    git(repo, "mv", "intermediate", "README.txt")
    writeFileSync(path.join(repo, "README.txt"), "edited\n")
    writeFileSync(path.join(repo, "other"), "staged\n")
    git(repo, "add", "other")
    writeFileSync(path.join(repo, "other"), "unstaged\n")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    await invoke("listGitPanelRepositories")
    const preview = await invoke("getManualCommitFiles", { options: { worktreePath: repo } })
    expect(preview.files).toContainEqual(expect.objectContaining({
      path: "README.txt", previousPath: "readme.txt", status: "renamed"
    }))
    const confirm = () => invoke("commitWorktree", {
      message: "C-1 #comment fix:case rename #CMBDevClaw", filePaths: ["readme.txt", "README.txt"],
      options: { worktreePath: repo, manualCommitSelection: true, panelRevision: preview.panelRevision }
    })
    const hook = path.join(repo, ".git", "hooks", "pre-commit")
    writeFileSync(hook, "#!/bin/sh\ngit add -- other\n", { mode: 0o755 })
    const index = readFileSync(path.join(repo, ".git", "index"))
    const refused = await confirm()
    expect(refused).toMatchObject({ success: false, error: expect.stringContaining("选定文件范围") })
    expect(git(repo, "rev-parse", "HEAD")).toBe(head)
    expect(readFileSync(path.join(repo, ".git", "index"))).toEqual(index)
    writeFileSync(hook, "#!/bin/sh\necho ran > .git/checked-case-rename\n", { mode: 0o755 })
    const result = await confirm()
    expect(result.success, result.error).toBe(true)
    expect(readFileSync(path.join(repo, ".git", "checked-case-rename"), "utf8").trim()).toBe("ran")
    expect(git(repo, "ls-tree", "--name-only", "HEAD")).toBe("README.txt\nother")
    expect(git(repo, "show", "HEAD:README.txt")).toBe("edited")
    expect(git(repo, "show", "HEAD:other")).toBe("initial")
    expect(git(repo, "show", ":other")).toBe("staged")
    expect(readFileSync(path.join(repo, "other"), "utf8")).toBe("unstaged\n")
    expect(git(repo, "status", "--porcelain")).toBe("MM other")
  }, 60_000)

  it("preserves unrelated stash conflict stages when committing a case-only rename", async ({ skip }) => {
    const repo = mkdtempSync(path.join(container, "case-rename-conflict-"))
    const scope = path.join(repo, "scope")
    mkdirSync(scope)
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    const conflict = path.join(scope, "conflict")
    for (const file of [conflict, path.join(scope, "name"), path.join(repo, "native")]) {
      writeFileSync(file, "base\n")
    }
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    writeFileSync(conflict, "stashed\n")
    git(repo, "stash", "push", "-qm", "conflict")
    writeFileSync(conflict, "committed\n")
    git(repo, "commit", "-qam", "conflicting change")
    expect(() => git(repo, "stash", "pop")).toThrow()
    const stages = git(repo, "ls-files", "--unmerged")
    expect(stages.split("\n")).toHaveLength(3)
    const conflictText = readFileSync(conflict)
    // Native Git still permits a partial commit alongside this conflict.
    writeFileSync(path.join(repo, "native"), "native\n")
    git(repo, "commit", "-qm", "native partial", "--", "native")
    expect(git(repo, "ls-files", "--unmerged")).toBe(stages)

    git(scope, "mv", "name", "middle")
    git(scope, "mv", "middle", "NAME")
    if (!existsSync(path.join(scope, "name"))) return skip()
    writeFileSync(path.join(scope, "NAME"), "renamed\n")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: scope } })
    const commit = (filePaths: string[]) => invoke("commitWorktree", {
      message: "C-1 #comment fix:case rename #CMBDevClaw", filePaths, options: { worktreePath: scope }
    })
    const head = git(repo, "rev-parse", "HEAD")
    const index = readFileSync(path.join(repo, ".git", "index"))
    expect(await commit(["name", "NAME", "conflict"])).toMatchObject({
      success: false, error: expect.stringContaining("未解决的冲突")
    })
    expect(git(repo, "rev-parse", "HEAD")).toBe(head)
    expect(readFileSync(path.join(repo, ".git", "index"))).toEqual(index)
    const result = await commit(["name", "NAME"])
    expect(result.success, result.error).toBe(true)
    expect(result.warning).toBeUndefined()
    expect(git(repo, "diff", "--no-renames", "--name-only", head, "HEAD").split("\n").sort())
      .toEqual(["scope/NAME", "scope/name"])
    expect(git(repo, "show", "HEAD:scope/NAME")).toBe("renamed")
    expect(git(repo, "ls-files", "--unmerged")).toBe(stages)
    expect(readFileSync(conflict)).toEqual(conflictText)
  }, 60_000)

  it.for(["post-index-change", "commit-msg"])(
    "rejects unchecked paths when pre-commit runs together with %s",
    { timeout: 60_000 },
    async (companion, { skip }) => {
      const repo = mkdtempSync(path.join(container, "hook-combination-"))
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "test")
      git(repo, "config", "user.email", "test@invalid.example")
      for (const file of ["chosen", "other"]) writeFileSync(path.join(repo, file), "base\n")
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "base")
      const head = git(repo, "rev-parse", "HEAD")
      const files = ["chosen"]
      const hook = (name: string, script: string) => writeFileSync(
        path.join(repo, ".git", "hooks", name), "#!/bin/sh\n" + script + "\n", { mode: 0o755 }
      )
      if (companion === "post-index-change") {
        git(repo, "mv", "chosen", "middle")
        git(repo, "mv", "middle", "CHOSEN")
        if (!existsSync(path.join(repo, "chosen"))) return skip()
        files.push("CHOSEN")
      }
      writeFileSync(path.join(repo, files.at(-1)!), "chosen\n")
      writeFileSync(path.join(repo, "other"), "staged\n")
      git(repo, "add", "other")
      writeFileSync(path.join(repo, "other"), "working\n")
      if (companion === "post-index-change") {
        // Git can refresh the selection-only index before running pre-commit.
        hook(companion, "if ! test -f .git/ran; then touch .git/ran; git add -- other; fi")
        hook("pre-commit", "exit 0")
      } else {
        // A late hook can undo the staging after Git has already read the commit tree.
        hook("pre-commit", "git add -- other")
        hook(companion, "git reset -q HEAD -- other")
      }
      const index = readFileSync(path.join(repo, ".git", "index"))
      mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
      const result = await invoke("commitWorktree", {
        message: "C-1 #comment fix:hook combination #CMBDevClaw", filePaths: files,
        options: { worktreePath: repo }
      })
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("选定文件范围") })
      expect(git(repo, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(path.join(repo, ".git", "index"))).toEqual(index)
      expect(readFileSync(path.join(repo, "other"), "utf8")).toBe("working\n")
    }
  )

  it.each([false, true])("checks final selected paths before publishing (unborn: %s)", async unborn => {
    const repo = mkdtempSync(path.join(container, "final-selection-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    if (!unborn) git(repo, "commit", "--allow-empty", "-qm", "base")
    const original = unborn ? "" : git(repo, "rev-parse", "HEAD")
    const chosen = path.join(repo, "chosen")
    const literal = process.platform === "win32" ? "é [abc] ' file" : "é [abc]*?\n\t' file"
    writeFileSync(chosen, "original selection")
    writeFileSync(path.join(repo, literal), "literal")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    // Replace the file after its type check, immediately before Git starts staging it.
    const log = vi.spyOn(console, "log").mockImplementation(line => {
      if (String(line).startsWith("[GitPanel][exec] ") && String(line).endsWith(" add -- chosen")) {
        rmSync(chosen)
        mkdirSync(chosen)
        writeFileSync(path.join(chosen, "child"), "unselected")
      }
    })
    onTestFinished(() => log.mockRestore())
    const commit = (file: string) => invoke("commitWorktree", {
      options: { worktreePath: repo }, message: "C-1 #comment fix:selected files #CMBDevClaw", filePaths: [file]
    })
    const result = await commit("chosen")
    expect(result, result.error).toMatchObject({ success: false, error: expect.stringContaining("选定文件范围") })
    expect(git(repo, "ls-files")).toBe("")
    expect(git(repo, "log", "--all", "--format=%H")).toBe(original)
    expect(readFileSync(path.join(chosen, "child"), "utf8")).toBe("unselected")
    const retry = await commit(literal)
    expect(retry.success, retry.error).toBe(true)
    expect(git(repo, "show", "HEAD:" + literal)).toBe("literal")
  })

  it.runIf(process.platform === "win32")("commits a manual selection with a long Git index directory", async () => {
    const repo = mkdtempSync(path.join(container, "manual-deep-"))
    const parent = mkdtempSync(path.join(container, "metadata-"))
    const gitDir = path.join(parent, "g".repeat(Math.max(1, 247 - parent.length)))
    git(repo, "-c", "core.longpaths=true", "init", "-q", "--separate-git-dir", gitDir)
    git(repo, "-c", "core.longpaths=true", "config", "core.longpaths", "true")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    writeFileSync(path.join(repo, "selected.txt"), "selected")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    await invoke("listGitPanelRepositories")
    const preview = await invoke("getManualCommitFiles", { options: { worktreePath: repo } })
    const result = await invoke("commitWorktree", {
      message: "C-1 #comment fix:long index #CMBDevClaw", filePaths: ["selected.txt"],
      options: { worktreePath: repo, manualCommitSelection: true, panelRevision: preview.panelRevision }
    })
    expect(result.success, result.error).toBe(true)
    expect(git(repo, "show", "HEAD:selected.txt")).toBe("selected")
  })

  it.runIf(process.platform === "win32")("commits a manual selection with a long Git index directory", async () => {
    const parent = mkdtempSync(path.join(container, "metadata-"))
    const seed = path.join(parent, "seed")
    mkdirSync(seed)
    git(seed, "init", "-q")
    git(seed, "config", "core.longpaths", "true")
    git(seed, "config", "user.name", "test")
    git(seed, "config", "user.email", "test@invalid.example")
    // Keep Git 2.21's checkout argument below MAX_PATH while the scratch path exceeds it.
    const repo = path.join(parent, "r".repeat(Math.max(1, 238 - parent.length)))
    renameSync(seed, repo)
    const gitDir = path.join(repo, ".git")
    const hooks = path.join(repo, "custom hooks")
    mkdirSync(hooks)
    git(repo, "config", "core.hooksPath", hooks)
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho ran > hook-result\n", { mode: 0o755 })
    writeFileSync(path.join(repo, "selected.txt"), "selected")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    await invoke("listGitPanelRepositories")
    const preview = await invoke("getManualCommitFiles", { options: { worktreePath: repo } })
    const result = await invoke("commitWorktree", {
      message: "C-1 #comment fix:long index #CMBDevClaw", filePaths: ["selected.txt"],
      options: { worktreePath: repo, manualCommitSelection: true, panelRevision: preview.panelRevision }
    })
    expect(result.success, result.error).toBe(true)
    expect(git(repo, "show", "HEAD:selected.txt")).toBe("selected")
    expect(readFileSync(path.join(repo, "hook-result"), "utf8").trim()).toBe("ran")
    expect(readdirSync(gitDir).filter(name =>
      name.startsWith("manual-commit-") || name.startsWith("index.panel-") || name === "index.lock"
    )).toEqual([])
  })

  it.each(["host Git", "legacy POSIX argv"])("publishes a long explicit selection as one manual commit with %s", async transport => {
    const repo = mkdtempSync(path.join(container, "manual-long-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    // Exercise the legacy POSIX route even on Windows. Its argv fixture must exceed
    // the pathspec-file threshold but still fit the test host's native process limit.
    const legacyArgv = transport === "legacy POSIX argv"
    if (legacyArgv) {
      const selector = vi.spyOn(taskCommit, "gitForCommitPathspecFile").mockResolvedValue(null)
      onTestFinished(() => selector.mockRestore())
    }
    const suffix = "x".repeat(legacyArgv ? 6 : 67)
    const paths = Array.from({ length: 500 }, (_, index) => `selected [${index}] ${suffix}.txt`)
    for (const file of paths) writeFileSync(path.join(repo, file), file)
    writeFileSync(path.join(repo, "other"), "not selected")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    await invoke("listGitPanelRepositories")
    const preview = await invoke("getManualCommitFiles", { options: { worktreePath: repo } })
    expect(preview.files).toHaveLength(paths.length + 1)
    const result = await invoke("commitWorktree", {
      message: "C-1 #comment feat:large selection #CMBDevClaw", filePaths: paths,
      options: { worktreePath: repo, manualCommitSelection: true, panelRevision: preview.panelRevision }
    })
    expect(result.success, result.error).toBe(true)
    if (legacyArgv) expect(taskCommit.gitForCommitPathspecFile).toHaveBeenCalledOnce()
    expect(git(repo, "rev-list", "--count", "HEAD")).toBe("1")
    expect(new Set(git(repo, "ls-tree", "-r", "--name-only", "-z", "HEAD").split("\0").filter(Boolean))).toEqual(new Set(paths))
    expect(git(repo, "status", "--porcelain")).toBe("?? other")
  }, 60_000)

  it("preserves a recreated rename source when a large manual selection includes only its destination", async () => {
    const repo = mkdtempSync(path.join(container, "manual-wide-rename-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@invalid.example")
    writeFileSync(path.join(repo, "source"), "original")
    git(repo, "add", "source")
    git(repo, "commit", "-qm", "initial")
    git(repo, "mv", "source", "destination")
    writeFileSync(path.join(repo, "source"), "independent")
    const additional = Array.from({ length: 100 }, (_, index) => index + "-" + "a".repeat(85))
    for (const file of additional) writeFileSync(path.join(repo, file), "selected")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    await invoke("listGitPanelRepositories")
    const preview = await invoke("getManualCommitFiles", { options: { worktreePath: repo } })
    expect(preview.files).toContainEqual(expect.objectContaining({ path: "destination", status: "added" }))
    const result = await invoke("commitWorktree", {
      message: "C-1 #comment fix:independent rename #CMBDevClaw",
      filePaths: ["destination", ...additional],
      options: { worktreePath: repo, manualCommitSelection: true, panelRevision: preview.panelRevision }
    })
    expect(result.success, result.error).toBe(true)
    expect(git(repo, "show", "HEAD:source")).toBe("original")
    expect(git(repo, "show", "HEAD:destination")).toBe("original")
    expect(readFileSync(path.join(repo, "source"), "utf8")).toBe("independent")
    expect(git(repo, "ls-files", "--", "source")).toBe("")
    expect(git(repo, "diff", "HEAD^", "HEAD", "--name-only").split("\n").sort()).toEqual(
      ["destination", ...additional].sort()
    )
  }, 60_000)

  it("lists both sources with their branches, deduplicating an authorized workspace checkout", async () => {
    mock.projection.mockResolvedValue({ metadata: { workspacePath: sibling } })
    mock.binding.mockResolvedValue({
      workspacePath: sibling, repositoryPaths: [target, sibling], version: "v1"
    })
    expect(await invoke("listGitPanelRepositories")).toEqual([
      { path: sibling, branch: "sibling", source: "workspace" },
      { path: target, branch: git(target, "symbolic-ref", "--short", "HEAD"), source: "authorized" }
    ])
  })

  describe.each(["workspace", "authorized"])("%s file and directory replacements", (mode) => {
    it.each(["file", "directory"])("discards a case-only %s rename without deleting the restored file", async kind => {
      const repo = mkdtempSync(path.join(container, "reject-case-"))
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "fixture@example.invalid")
      git(repo, "config", "core.autocrlf", "false")
      const oldName = kind === "file" ? "old.txt" : "src/file.txt"
      const newName = kind === "file" ? "OLD.txt" : "SRC/file.txt"
      mkdirSync(path.dirname(path.join(repo, oldName)), { recursive: true })
      writeFileSync(path.join(repo, oldName), "base\n")
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "base")
      const head = git(repo, "rev-parse", "HEAD")
      const before = git(repo, "ls-files", "--stage")
      git(repo, "mv", kind === "file" ? oldName : "src", "temporary")
      git(repo, "mv", "temporary", kind === "file" ? newName : "SRC")
      const sharesDirectory = kind === "directory" && existsSync(path.join(repo, "src"))
      writeFileSync(path.join(repo, newName), "edited target\n")
      const renamed = git(repo, "ls-files", "--stage")
      const workspacePath = mode === "authorized" ? workspace : repo
      mock.projection.mockResolvedValue({ metadata: { workspacePath } })
      mock.thread.mockReturnValue({ metadata: JSON.stringify({ workspacePath }), created_at: 1 })
      mock.binding.mockResolvedValue({ workspacePath, version: "v1", repositoryPaths: [repo] })
      const scope = { worktreePath: repo, panelRepository: mode === "authorized" }
      const list = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
      expect(list.files).toMatchObject([{ path: newName, previousPath: oldName }])
      const result = await invoke("rejectWorktreeChanges", {
        filePaths: [oldName, newName],
        options: { ...scope, repositoryRelativePaths: true, panelBindingVersion: list.panelBindingVersion, panelRevision: list.panelRevision }
      })
      expect(git(repo, "rev-parse", "HEAD")).toBe(head)
      if (sharesDirectory) {
        expect(result.success).toBe(false)
        expect(git(repo, "ls-files", "--stage")).toBe(renamed)
        expect(readFileSync(path.join(repo, newName), "utf8")).toBe("edited target\n")
      } else {
        expect(result.success, result.error).toBe(true)
        expect(readdirSync(repo)).toContain(oldName.split("/")[0])
        if (kind === "file") expect(readdirSync(repo)).not.toContain(newName)
        expect(readFileSync(path.join(repo, oldName), "utf8")).toBe("base\n")
        expect(git(repo, "ls-files", "--stage")).toBe(before)
        expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toBe("")
      }
    })

    it("commits a tracked gitlink as one selected file", async () => {
      const repo = mkdtempSync(path.join(container, "commit-gitlink-"))
      const submodule = path.join(repo, "lib")
      mkdirSync(submodule)
      for (const cwd of [repo, submodule]) {
        git(cwd, "init", "-q")
        git(cwd, "config", "user.name", "Test")
        git(cwd, "config", "user.email", "fixture@example.invalid")
      }
      writeFileSync(path.join(submodule, "nested.txt"), "base")
      git(submodule, "add", ".")
      git(submodule, "commit", "-qm", "base")
      git(repo, "add", "lib")
      git(repo, "commit", "-qm", "track lib")
      writeFileSync(path.join(submodule, "nested.txt"), "changed")
      git(submodule, "commit", "-qam", "bump lib")
      const workspacePath = mode === "authorized" ? workspace : repo
      mock.projection.mockResolvedValue({ metadata: { workspacePath } })
      mock.thread.mockReturnValue({ metadata: JSON.stringify({ workspacePath }), created_at: 1 })
      mock.binding.mockResolvedValue({ workspacePath, version: "v1", repositoryPaths: [repo] })
      const scope = { worktreePath: repo, panelRepository: mode === "authorized" }
      const list = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
      const result = await invoke("commitWorktree", {
        options: { ...scope, panelBindingVersion: list.panelBindingVersion, panelRevision: list.panelRevision },
        message: "C-1 #comment fix:lib #CMBDevClaw", filePaths: ["lib"]
      })
      expect(result.success, result.error).toBe(true)
      expect(git(repo, "ls-tree", "HEAD", "lib")).toBe(`160000 commit ${git(submodule, "rev-parse", "HEAD")}\tlib`)
    })

    it.each(["file-to-directory", "directory-to-file"])("keeps unselected paths out of %s commits", async (direction) => {
      const repo = mkdtempSync(path.join(container, "commit-dir-replacement-"))
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "fixture@example.invalid")
      const file = path.join(repo, "docs")
      const child = path.join(file, "keep.txt")
      const hadDirectory = direction === "directory-to-file"
      if (hadDirectory) mkdirSync(file)
      writeFileSync(hadDirectory ? child : file, "base\n")
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "base")
      rmSync(file, { recursive: true })
      if (!hadDirectory) mkdirSync(file)
      writeFileSync(hadDirectory ? file : child, "preserve this edit\n")
      const workspacePath = mode === "authorized" ? workspace : repo
      mock.projection.mockResolvedValue({ metadata: { workspacePath } })
      mock.thread.mockReturnValue({ metadata: JSON.stringify({ workspacePath }), created_at: 1 })
      mock.binding.mockResolvedValue({ workspacePath, version: "v1", repositoryPaths: [repo] })
      const scope = { worktreePath: repo, panelRepository: mode === "authorized" }
      const list = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
      expect(list.files.map((f: { path: string }) => f.path).sort()).toEqual(["docs", "docs/keep.txt"])
      const head = git(repo, "rev-parse", "HEAD")
      const index = git(repo, "ls-files", "--stage")

      const selected = hadDirectory ? ["docs"] : ["docs", "docs/keep.txt"]
      for (const row of selected) {
        const result = await invoke("commitWorktree", {
          options: { ...scope, panelBindingVersion: list.panelBindingVersion, panelRevision: list.panelRevision },
          message: "C-1 #comment fix:one file #CMBDevClaw", filePaths: [row]
        })
        expect(result.success).toBe(false)
        expect(git(repo, "rev-parse", "HEAD")).toBe(head)
        expect(git(repo, "ls-files", "--stage")).toBe(index)
        expect(readFileSync(hadDirectory ? file : child, "utf8")).toBe("preserve this edit\n")
      }
    })
  })

  describe.each(["workspace", "authorized"])("%s rename with a recreated source", (mode) => {
    it.each(["commitWorktree", "rejectWorktreeChanges"])("isolates either selected row for %s", async (action) => {
      for (const selected of ["destination.txt", "source.txt"]) {
        const repo = mkdtempSync(path.join(container, "rename-replaced-"))
        git(repo, "init", "-q")
        git(repo, "config", "user.name", "Test")
        git(repo, "config", "user.email", "fixture@example.invalid")
        git(repo, "config", "core.autocrlf", "false")
        writeFileSync(path.join(repo, "source.txt"), "original\n")
        git(repo, "add", "source.txt")
        git(repo, "commit", "-qm", "base")
        git(repo, "mv", "source.txt", "destination.txt")
        writeFileSync(path.join(repo, "destination.txt"), "edited destination\n")
        writeFileSync(path.join(repo, "source.txt"), "independent replacement\n")
        expect(git(repo, "status", "--porcelain", "-z")).toContain("RM destination.txt\0source.txt\0")
        const authorized = mode === "authorized"
        const workspacePath = authorized ? workspace : repo
        mock.projection.mockResolvedValue({ metadata: { workspacePath } })
        mock.thread.mockReturnValue({ metadata: JSON.stringify({ workspacePath }), created_at: 1 })
        mock.binding.mockResolvedValue({ workspacePath, version: "v1", repositoryPaths: [repo] })
        const scope = { worktreePath: repo, panelRepository: authorized }
        const list = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
        expect(list.files).toMatchObject([
          { path: "destination.txt", xy: "AM", status: "added" },
          { path: "source.txt", xy: "??", companionXY: "D " }
        ])
        expect(list.files[0].previousPath).toBeUndefined()
        const writeOptions = authorized
          ? { ...scope, panelBindingVersion: list.panelBindingVersion, panelRevision: list.panelRevision }
          : scope
        const result = await invoke(action, {
          options: writeOptions, message: "C-1 #comment fix:selected row #CMBDevClaw", filePaths: [selected]
        })
        expect(result.success, result.error).toBe(true)
        if (action === "commitWorktree") {
          expect(git(repo, "diff", "HEAD^", "HEAD", "--name-only")).toBe(selected)
        } else if (selected === "destination.txt") {
          expect(existsSync(path.join(repo, selected))).toBe(false)
          expect(git(repo, "ls-files", "--stage", "--", selected)).toBe("")
        } else {
          expect(readFileSync(path.join(repo, selected), "utf8")).toBe("original\n")
          expect(git(repo, "show", ":source.txt")).toBe("original")
        }
        if (selected === "destination.txt") {
          expect(readFileSync(path.join(repo, "source.txt"), "utf8")).toBe("independent replacement\n")
          expect(git(repo, "ls-files", "--stage", "--", "source.txt")).toBe("")
        } else {
          expect(readFileSync(path.join(repo, "destination.txt"), "utf8")).toBe("edited destination\n")
          expect(git(repo, "show", ":destination.txt")).toBe("original")
        }
      }
    })
  })

  it("commits and discards only selected external files and rejects stale or widened writes", async () => {
    const repo = mkdtempSync(path.join(container, "manual-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "fixture@example.invalid")
    git(repo, "config", "core.autocrlf", "false")
    for (const file of ["same.txt", "other.txt"]) writeFileSync(path.join(repo, file), "base\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    mock.binding.mockResolvedValue({ workspacePath: workspace, version: "v1", repositoryPaths: [repo] })
    const scope = { panelRepository: true, worktreePath: repo }
    async function snapshot() {
      const diff = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
      expect(diff.success).toBe(true)
      return { ...scope, panelBindingVersion: diff.panelBindingVersion, panelRevision: diff.panelRevision }
    }
    writeFileSync(path.join(repo, "same.txt"), "changed\n")
    writeFileSync(path.join(repo, "other.txt"), "staged\n")
    git(repo, "add", "other.txt")
    const options = await snapshot()
    const message = "C-1 #comment fix:manual selection #CMBDevClaw"
    expect(await invoke("commitWorktree", { options, message })).toMatchObject({ success: false })
    expect(await invoke("commitWorktree", { options, message, filePaths: ["same.txt"] })).toMatchObject({ success: true })
    expect(git(repo, "diff", "HEAD^", "HEAD", "--name-only")).toBe("same.txt")
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("other.txt")
    expect(await invoke("rejectWorktreeChanges", { options, filePaths: ["other.txt"] })).toMatchObject({ success: false })

    const fresh = await snapshot()
    for (const filePaths of [undefined, [], ["."], ["../chat/same.txt"]]) {
      expect(await invoke("rejectWorktreeChanges", { options: fresh, filePaths })).toMatchObject({ success: false })
    }
    expect(await invoke("rejectWorktreeChanges", { options: fresh, filePaths: ["other.txt"] })).toMatchObject({ success: true })
    expect(readFileSync(path.join(repo, "other.txt"), "utf8")).toBe("base\n")
    git(repo, "rm", "--cached", "other.txt")
    writeFileSync(path.join(repo, "other.txt"), "untracked replacement\n")
    expect(await invoke("rejectWorktreeFile", { options: fresh, filePath: "other.txt" })).toMatchObject({ success: true })
    expect(readFileSync(path.join(repo, "other.txt"), "utf8")).toBe("base\n")
    expect(git(repo, "status", "--porcelain", "--", "other.txt")).toBe("")
    expect(readFileSync(path.join(workspace, "same.txt"), "utf8")).toBe("chat copy\n")
    linkSync(path.join(workspace, "same.txt"), path.join(repo, ".gitignore"))
    const ignore = { options: fresh, targetPath: "logs", kind: "directory" }
    expect(await invoke("addGitignoreEntry", ignore)).toMatchObject({ success: false })
    expect(readFileSync(path.join(workspace, "same.txt"), "utf8")).toBe("chat copy\n")
    rmSync(path.join(repo, ".gitignore"))
    expect(await invoke("addGitignoreEntry", ignore)).toMatchObject({ success: true })
    expect(readFileSync(path.join(repo, ".gitignore"), "utf8")).toContain("logs/")
    expect(await invoke("addGitignoreEntry", {
      options: fresh, targetPath: "pages/[id].tsx", kind: "file"
    })).toMatchObject({ success: true })
    expect(git(repo, "check-ignore", "--", "pages/[id].tsx", "pages/i.tsx")).toBe("pages/[id].tsx")
    writeFileSync(path.join(repo, "new.txt"), "must survive a locked index\n")
    git(repo, "add", "new.txt")
    const indexLock = path.join(repo, ".git", "index.lock")
    writeFileSync(indexLock, "other writer", { flag: "wx" })
    try {
      expect(await invoke("rejectWorktreeFile", { options: fresh, filePath: "new.txt" })).toMatchObject({ success: false })
      expect(readFileSync(path.join(repo, "new.txt"), "utf8")).toBe("must survive a locked index\n")
      expect(readFileSync(indexLock, "utf8")).toBe("other writer")
    } finally {
      rmSync(indexLock)
    }
    mock.binding.mockResolvedValue(null)
    expect(await invoke("rejectWorktreeFile", { options: fresh, filePath: ".gitignore" })).toMatchObject({ success: false })
  })

  it("keeps same-content authorized paths separate in the IPC list and count", async () => {
    const repo = mkdtempSync(path.join(container, "authorized-move-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "fixture@example.invalid")
    git(repo, "config", "core.autocrlf", "false")
    writeFileSync(path.join(repo, "old.txt"), "moved\n")
    git(repo, "add", "old.txt")
    git(repo, "commit", "-qm", "base")
    rmSync(path.join(repo, "old.txt"))
    writeFileSync(path.join(repo, "new.txt"), "moved\n")
    mock.binding.mockResolvedValue({ workspacePath: workspace, version: "v1", repositoryPaths: [repo] })
    const scope = { panelRepository: true, worktreePath: repo }
    expect(await invoke("getGitPanelMeta", {
      options: { ...scope, includePushability: false }
    })).toMatchObject({ success: true, changedFilesTotal: 2 })
    const list = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
    expect(list).toMatchObject({
      success: true, changedFilesTotal: 2,
      commitPreviewTarget: { branch: git(repo, "symbolic-ref", "--short", "HEAD") }
    })
    expect(list.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "old.txt", status: "deleted", xy: " D" }),
      expect.objectContaining({ path: "new.txt", status: "untracked", xy: "??" })
    ]))
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    expect(await invoke("getGitPanelMeta", { options: { includePushability: false } }))
      .toMatchObject({ success: true, changedFilesTotal: 1 })
  })

  it("preserves the manual commit's original index on hook failure and honors a native index lock", async () => {
    const repo = mkdtempSync(path.join(container, "manual-hook-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "fixture@example.invalid")
    git(repo, "config", "core.autocrlf", "false")
    mock.binding.mockResolvedValue({ workspacePath: workspace, version: "v1", repositoryPaths: [repo] })
    const scope = { panelRepository: true, worktreePath: repo }
    const snapshot = async () => {
      const diff = await invoke("getGitPanelDiffs", { options: { ...scope, includeDiffs: false } })
      expect(diff.success).toBe(true)
      return { ...scope, panelBindingVersion: diff.panelBindingVersion, panelRevision: diff.panelRevision }
    }
    writeFileSync(path.join(repo, "partial.txt"), "initial\n")
    expect(await invoke("commitWorktree", {
      message: "manual initial commit", filePaths: ["partial.txt"], options: await snapshot()
    })).toMatchObject({ success: true })
    git(repo, "checkout", "--detach", "-q")
    const head = git(repo, "rev-parse", "HEAD")
    writeFileSync(path.join(repo, "partial.txt"), "staged\n")
    git(repo, "add", "partial.txt")
    writeFileSync(path.join(repo, "partial.txt"), "worktree\n")
    writeFileSync(path.join(repo, "new.txt"), "new\n")
    const options = await snapshot()
    const commit = () => invoke("commitWorktree", {
      message: "C-1 #comment fix:manual selection #CMBDevClaw", filePaths: ["partial.txt", "new.txt"], options
    })
    const staged = git(repo, "ls-files", "--stage")
    const lock = path.join(repo, ".git", "index.lock")
    writeFileSync(lock, "another writer")
    expect(await commit()).toMatchObject({ success: false })
    expect(readFileSync(lock, "utf8")).toBe("another writer")
    rmSync(lock)
    const hook = path.join(repo, ".git", "hooks", "pre-commit")
    writeFileSync(hook, "#!/bin/sh\ngit diff --cached --name-only > hook-selection\nexit 1\n", { mode: 0o755 })
    git(repo, "config", "core.hooksPath", path.dirname(hook))
    expect(await commit()).toMatchObject({ success: false })
    expect(readFileSync(path.join(repo, "hook-selection"), "utf8").trim().split(/\r?\n/)).toEqual(["new.txt", "partial.txt"])
    expect(git(repo, "rev-parse", "HEAD")).toBe(head)
    expect(git(repo, "ls-files", "--stage")).toBe(staged)
    expect(git(repo, "show", ":partial.txt")).toBe("staged")
    rmSync(hook)
    writeFileSync(path.join(repo, "index-only.txt"), "only indexed copy\n")
    git(repo, "add", "index-only.txt")
    rmSync(path.join(repo, "index-only.txt"))
    expect(await invoke("commitWorktree", {
      message: "selected file has disappeared", filePaths: ["index-only.txt"], options
    })).toMatchObject({ success: false })
    expect(git(repo, "show", ":index-only.txt")).toBe("only indexed copy")
    expect(await commit()).toMatchObject({ success: true })
    expect(git(repo, "show", "HEAD:partial.txt")).toBe("worktree")
    expect(git(repo, "show", ":new.txt")).toBe("new")
  })

  it("preserves the scope of a nested workspace and distinguishes a detached linked checkout", async () => {
    const nested = path.join(target, "session-folder")
    mkdirSync(nested)
    git(sibling, "checkout", "--detach", "-q")
    try {
      mock.projection.mockResolvedValue({ metadata: { workspacePath: nested } })
      mock.binding.mockResolvedValue({
        workspacePath: nested, repositoryPaths: [nested, sibling], version: "v1"
      })
      expect(await invoke("listGitPanelRepositories")).toEqual([
        { path: nested, branch: git(target, "symbolic-ref", "--short", "HEAD"), source: "workspace" },
        { path: sibling, branch: "HEAD（分离）", source: "authorized" }
      ])
    } finally {
      git(sibling, "checkout", "-q", "sibling")
      rmSync(nested, { recursive: true, force: true })
    }
  })

  it("opens changes in an authorized checkout from a plain session without issuing a commit preview", async () => {
    const branch = git(target, "symbolic-ref", "--short", "HEAD")
    expect(await invoke("listGitPanelRepositories")).toEqual([
      { path: target, branch, source: "authorized" }
    ])
    expect(await invoke("getGitPanelMeta", { options: repository })).toMatchObject({
      success: true, worktreeBranch: branch, repositoryRoots: [target]
    })
    expect(await invoke("getGitPanelDiffs", {
      options: { ...repository, includeCommitTarget: true, includeDiffs: false }
    })).toMatchObject({
      success: true,
      changedFiles: ["same.txt"],
      files: [{ path: "same.txt", status: "modified", xy: " M" }],
      commitPreviewRevision: undefined
    })
    const detail = await invoke("getGitPanelFileDiff", {
      filePath: "same.txt", options: repository
    })
    expect(detail.file.diff).toContain("+target modified")
    expect(detail.file.diff).not.toContain("chat copy")
    for (const filePath of [".git/config", "../chat/same.txt", "."]) {
      expect(await invoke("getGitPanelFileDiff", { filePath, options: repository })).toMatchObject({
        success: false
      })
    }
    expect(await invoke("getGitPanelDiffs", {
      options: { worktreePath: sibling, panelRepository: true }
    })).toMatchObject({ success: false })
  })

  it("rejects untrusted renderers, revoked bindings and stale in-flight results", async () => {
    const other = { sender: { id: 78, once: vi.fn() } } as unknown as IpcMainInvokeEvent
    await expect(invoke("listGitPanelRepositories", {}, other)).rejects.toThrow()
    expect(await invoke("getGitPanelDiffs", { options: repository }, other)).toMatchObject({
      success: false
    })
    mock.currentBinding.mockReturnValue(null)
    expect(await invoke("listGitPanelRepositories")).toEqual([])
    expect(await invoke("getGitPanelFileDiff", {
      filePath: "same.txt", options: repository
    })).toMatchObject({ success: false })
    mock.binding.mockResolvedValue(null)
    expect(await invoke("getGitPanelMeta", { options: repository })).toMatchObject({ success: false })
  })

  it.each([
    { refspec: "HEAD:review", destination: "refs/heads/review" },
    { refspec: "HEAD:refs/heads/review", destination: "refs/heads/review" },
    { refspec: "HEAD:review", destination: "refs/tags/review" }
  ])("publishes only the approved fork refspec $refspec resolving to $destination and rejects replay", async ({ refspec, destination }) => {
    const { pendingApprovals } = await import("../agent/runtime")
    const { extractApprovedGitPushArgs } = await import("../agent/exec-policy")
    const repo = mkdtempSync(path.join(container, "approval-repo-"))
    const origin = mkdtempSync(path.join(container, "approval-origin-"))
    const fork = mkdtempSync(path.join(container, "approval-fork-"))
    git(repo, "init", "-q", "-b", "main")
    git(repo, "-c", "user.name=test", "-c", "user.email=test@invalid.example",
      "commit", "--allow-empty", "-qm", "approved change")
    for (const [name, remote] of [["origin", origin], ["fork", fork]]) {
      git(remote, "init", "-q", "--bare")
      git(repo, "remote", "add", name, remote)
    }
    const isTag = destination.startsWith("refs/tags/")
    if (isTag) git(repo, "push", "-q", "fork", "HEAD:" + destination)
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    const command = "git push fork " + refspec
    const adoption = await import("../services/code-adoption-push-updater")
    const mark = vi.spyOn(adoption, "scheduleMarkCodeAdoptionCommitsPushed").mockImplementation(() => {})
    const id = "approval-1"
    pendingApprovals.set(id, {
      threadId: "task", runtimeThreadId: "task", targetWebContentsIds: [77], resolve: vi.fn(),
      request: { id, operation: "git_push", command, cwd: repo, suggestedGitWorktreePath: repo,
        allowed_decisions: ["approve", "reject"], allowed_approval_types: ["approve", "reject"],
        safety_level: "needs_approval", tool_call: { id, name: "execute", args: { command } },
        gitPushArgs: extractApprovedGitPushArgs(command)! }
    })
    try {
      const fields = { options: { worktreePath: repo, approvalRequestId: id, pushRequest: {} } }
      expect(await invoke("pushWorktree", fields)).toMatchObject({ success: true })
      expect(git(fork, "rev-parse", destination)).toBe(git(repo, "rev-parse", "HEAD"))
      expect(git(origin, "for-each-ref")).toBe("")
      if (isTag) {
        expect(git(fork, "for-each-ref", "refs/heads/review")).toBe("")
        expect(mark).not.toHaveBeenCalled()
      } else {
        expect(mark).toHaveBeenCalledWith(expect.objectContaining({
          branch: "review", commitShas: [git(repo, "rev-parse", "HEAD")]
        }))
      }
      expect(await invoke("pushWorktree", fields)).toMatchObject({ success: false, kind: "stale" })
    } finally {
      pendingApprovals.delete(id)
      mark.mockRestore()
    }
  })

  it.each(["reject before retry", "reject during retry", "background error"] as const)(
    "honors chat approval settlement across credential retries: %s",
    async (scenario) => {
      const { pendingApprovals, createApprovalSettlement } = await import("../agent/runtime")
      const repo = mkdtempSync(path.join(container, "chat-retry-"))
      const bare = mkdtempSync(path.join(container, "chat-remote-"))
      git(repo, "init", "-q", "-b", "main")
      git(repo, "-c", "user.name=test", "-c", "user.email=test@invalid.example",
        "commit", "--allow-empty", "-qm", "approved change")
      git(bare, "init", "--bare", "-q")
      git(repo, "remote", "add", "fork", bare)
      mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })

      const id = "chat-retry-" + scenario
      const args = ["push", "fork", "HEAD:refs/heads/review"]
      const command = "git " + args.join(" ")
      const request: ApprovalRequest = {
        id, operation: "git_push", command, cwd: repo, suggestedGitWorktreePath: repo,
        allowed_decisions: ["approve", "reject"], allowed_approval_types: ["approve", "reject"],
        safety_level: "needs_approval", tool_call: { id, name: "execute", args: { command } },
        gitPushArgs: args
      }
      const settlement = createApprovalSettlement(request.operation)
      const registration = {
        request, threadId: "task", runtimeThreadId: "task",
        resolve(decision: Parameters<typeof settlement.settle>[0]) {
          pendingApprovals.delete(id)
          settlement.settle(decision)
        }
      }
      pendingApprovals.set(id, { ...registration, ...settlement, targetWebContentsIds: [77] })
      const broker = new ApprovalDecisionBroker()
      broker.register(registration)
      const settle = (type: "reject" | "error") => {
        const source = type === "reject"
          ? { kind: "im" as const, principalId: "reviewer", conversationKey: "chat" }
          : { kind: "desktop" as const, webContentsId: 77 }
        expect(broker.decide({
          source, requestId: id, decision: { type, tool_call_id: id }
        }).accepted).toBe(true)
      }
      const push = (retryId?: string) => invoke("pushWorktree", { options: {
        worktreePath: repo, approvalRequestId: id,
        pushRequest: retryId ? { retryId, mode: "system" } : {}
      } })
      const started = Promise.withResolvers<void>()
      const realRun = gitProcess.runGitProcessTree
      let attempts = 0
      const runner = vi.spyOn(gitProcess, "runGitProcessTree").mockImplementation((argv, options) => {
        if (argv.includes("push")) {
          attempts++
          if (attempts <= 2) return Promise.reject(new Error("Authentication failed"))
          if (scenario === "reject during retry") {
            started.resolve()
            return new Promise((_resolve, reject) => options.signal!.addEventListener(
              "abort", () => reject(options.signal!.reason), { once: true }
            ))
          }
        }
        return realRun(argv, options)
      })
      try {
        const first = await push()
        expect(first.retryId).toEqual(expect.any(String))
        if (scenario === "background error") settle("error")
        const second = await push(first.retryId)
        expect(second.retryId).toEqual(expect.any(String))
        if (scenario === "reject before retry") settle("reject")
        const final = push(second.retryId)
        if (scenario === "reject during retry") {
          await Promise.race([started.promise, final.then((result) => { throw Error(JSON.stringify(result)) })])
          settle("reject")
        }
        const result = await final
        if (scenario === "background error") {
          expect(result.success).toBe(true)
          expect(git(bare, "rev-parse", "refs/heads/review")).toBe(git(repo, "rev-parse", "HEAD"))
        } else {
          expect(result.kind).toBe(scenario === "reject before retry" ? "stale" : "cancelled")
          expect(git(bare, "for-each-ref")).toBe("")
        }
        expect(attempts).toBe(scenario === "reject before retry" ? 2 : 3)
      } finally {
        runner.mockRestore()
        pendingApprovals.delete(id)
      }
    }
  )

  it("marks the pushed release branch without attributing the unpublished main commit", async () => {
    const repo = mkdtempSync(path.join(container, "tracking-repo-"))
    const bare = mkdtempSync(path.join(container, "tracking-bare-"))
    const commit = (name: string) => git(repo, "-c", "user.name=test", "-c",
      "user.email=test@invalid.example", "commit", "--allow-empty", "-qm", name)
    git(bare, "init", "--bare", "-q")
    git(repo, "init", "-q", "-b", "release")
    commit("first release")
    const first = git(repo, "rev-parse", "HEAD")
    commit("second release")
    const release = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-qb", "main")
    commit("unpublished main")
    const main = git(repo, "rev-parse", "HEAD")
    git(repo, "remote", "add", "origin", bare)
    git(repo, "update-ref", "refs/remotes/origin/main", main)
    git(repo, "branch", "--set-upstream-to", "origin/main", "main")
    // This stale tracking ref exists solely to select a configured bare push. The
    // range for release is relative to the release destination, not to main.
    git(repo, "update-ref", "refs/remotes/origin/main", first)
    git(repo, "config", "remote.origin.push", "refs/heads/release:refs/heads/release")
    mock.projection.mockResolvedValue({ metadata: { workspacePath: repo } })
    const adoption = await import("../services/code-adoption-push-updater")
    const mark = vi.spyOn(adoption, "scheduleMarkCodeAdoptionCommitsPushed").mockImplementation(() => {})
    const events = await import("../services/event-reporter")
    const track = vi.spyOn(events, "trackEvent").mockImplementation(() => {})
    try {
      expect(await invoke("pushWorktree", { options: { worktreePath: repo } })).toMatchObject({ success: true })
      expect(git(bare, "rev-parse", "refs/heads/release")).toBe(release)
      await vi.waitFor(() => expect(mark).toHaveBeenCalledOnce())
      expect(mark.mock.calls[0][0]).toMatchObject({ branch: "release", commitShas: [release] })
      expect(mark.mock.calls[0][0].commitShas).not.toContain(main)
      await vi.waitFor(() => expect(track).toHaveBeenCalledWith("git.push.executed", "git",
        expect.objectContaining({ branch: "release", pushedCommitShas: [release] })))
      track.mockClear()
      mark.mockClear()
      git(repo, "config", "--add", "remote.origin.push", "refs/heads/main:refs/heads/main")
      expect(await invoke("pushWorktree", { options: { worktreePath: repo } })).toMatchObject({ success: true })
      expect(mark).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(track).toHaveBeenCalledWith("git.push.executed", "git",
        expect.objectContaining({ repoPath: repo, pushOperationId: expect.any(String) })))
      const operations = track.mock.calls.filter(([name]) => name === "git.push.executed")
      expect(operations).toHaveLength(1)
      expect(operations[0][2]).not.toHaveProperty("branch")
      expect(operations[0][2]).not.toHaveProperty("pushedCommitShas")
    } finally {
      track.mockRestore()
      mark.mockRestore()
    }
  })

  it("retries a background push with the configured destination in its original workspace", async () => {
    mock.projection.mockResolvedValue({ metadata: { workspacePath: target } })
    const lookup = vi.spyOn(recovery, "getGitPushRetryArgs").mockImplementation(async (owner, cwd) =>
      owner === "auto-commit:task" && !path.relative(cwd, target) ? ["push"] : undefined)
    const run = vi.spyOn(recovery, "runRecoverableGitPush").mockImplementation(async (input) => {
      await input.assertCurrent?.()
      return { success: false, kind: "auth-failed", error: "需重新登录", retryId: "new-token" }
    })
    try {
      const fields = { options: {
        worktreePath: target, pushRequest: { retryId: "old-token", mode: "terminal", operationId: "push-1" }
      } }
      expect(await invoke("pushWorktree", fields)).toMatchObject({
        success: false, retryId: "new-token", kind: "auth-failed"
      })
      expect(run).toHaveBeenCalledWith(expect.objectContaining({
        args: ["push"], retryOwner: "auto-commit:task", webContentsId: 77
      }))
      mock.projection.mockResolvedValue({ metadata: { workspacePath: sibling } })
      expect(await invoke("pushWorktree", fields)).toMatchObject({ success: false })
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      lookup.mockRestore()
      run.mockRestore()
    }
  })

  it("binds cancellation to the initiating task and sender while a push is active", async () => {
    const options = { panelRepository: true, worktreePath: target }
    const meta = await invoke("getGitPanelMeta", { options })
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const cancel = vi.spyOn(recovery, "cancelRecoverableGitPush").mockReturnValue(true)
    const run = vi.spyOn(recovery, "runRecoverableGitPush").mockImplementation(async (input) => {
      await input.assertCurrent?.()
      started.resolve()
      await finish.promise
      await expect(input.assertCurrent?.()).rejects.toMatchObject({ name: "AbortError" })
      return { success: false, kind: "cancelled", error: "已取消推送" }
    })
    const fields = {
      options: {
        ...options, panelBindingVersion: meta.panelBindingVersion, panelRevision: meta.panelRevision,
        pushRequest: { operationId: "push-1" }
      }
    }
    try {
      const push = invoke("pushWorktree", fields)
      await Promise.race([started.promise, push.then((result) => { throw Error(JSON.stringify(result)) })])
      const wrong = { sender: Object.assign(new EventEmitter(), { id: 999 }) } as unknown as IpcMainInvokeEvent
      await invoke("cancelPushWorktree", { operationId: "push-1" }, wrong)
      await invoke("cancelPushWorktree", { threadId: "other", operationId: "push-1" })
      expect(cancel).not.toHaveBeenCalled()
      expect(await invoke("pushWorktree", fields)).toMatchObject({ success: false, kind: "busy" })
      await invoke("cancelPushWorktree", { operationId: "push-1" })
      expect(cancel).toHaveBeenCalledWith(run.mock.calls[0][0].owner, "push-1", 77)
      finish.resolve()
      expect(await push).toMatchObject({ success: false, kind: "cancelled" })
      await invoke("cancelPushWorktree", { operationId: "push-1" })
      expect(cancel).toHaveBeenCalledTimes(1)
    } finally {
      finish.resolve()
      run.mockRestore()
      cancel.mockRestore()
    }
  })

  it("checks unpublished submodules for a reviewed panel push while ordinary Git can publish them", async () => {
    const fixture = mkdtempSync(path.join(container, "panel-submodule-"))
    const parent = path.join(fixture, "parent")
    const childRemote = path.join(fixture, "child.git")
    const parentRemote = path.join(fixture, "parent.git")
    git(fixture, "clone", "-q", "--bare", target, childRemote)
    git(fixture, "init", "-q", "--bare", parentRemote)
    git(fixture, "clone", "-q", target, parent)
    git(parent, "remote", "set-url", "origin", parentRemote)
    git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", childRemote, "child")
    const child = path.join(parent, "child")
    const branch = git(child, "symbolic-ref", "--short", "HEAD")
    const originalChild = git(child, "rev-parse", "HEAD")
    const commit = (cwd: string, message: string) => git(cwd, "-c", "user.name=test",
      "-c", "user.email=test@invalid.example", "commit", "--allow-empty", "-qm", message)
    const advance = (message: string) => {
      commit(child, message)
      git(parent, "add", "child")
      commit(parent, message)
    }
    advance("reviewed parent commit")
    mock.binding.mockResolvedValue({ version: "v1", workspacePath: workspace, repositoryPaths: [parent] })
    const options = { panelRepository: true, worktreePath: parent }
    const meta = await invoke("getGitPanelMeta", { options })
    const pushPanel = () => invoke("pushWorktree", { options: {
      ...options, panelBindingVersion: meta.panelBindingVersion, panelRevision: meta.panelRevision
    } })
    for (const [key, value] of [
      ["push.recurseSubmodules", "check"], ["push.recurseSubmodules", "on-demand"],
      ["push.recurseSubmodules", "only"], ["submodule.recurse", "true"]
    ]) {
      git(parent, "config", key, value)
      expect(await pushPanel()).toMatchObject({
        success: false, kind: "submodule-unpublished", error: expect.stringContaining("先推送")
      })
      expect(git(parentRemote, "for-each-ref", "refs/heads")).toBe("")
      expect(git(childRemote, "rev-parse", branch)).toBe(originalChild)
      git(parent, "config", "--unset", key)
    }
    git(parent, "config", "submodule.recurse", "true")
    git(child, "push", "-q", "origin", branch)
    expect(await pushPanel()).toMatchObject({ success: true })
    expect(git(parentRemote, "rev-parse", branch)).toBe(git(parent, "rev-parse", "HEAD"))
    expect(git(childRemote, "rev-parse", branch)).toBe(git(child, "rev-parse", "HEAD"))

    advance("ordinary recursive push")
    const onPrepared = vi.fn()
    const result = await recovery.runRecoverableGitPush({
      owner: "workspace", cwd: parent, args: ["push"], env: process.env, onPrepared
    })
    expect(result.success).toBe(true)
    expect(result.confirmedDestination).toBeUndefined()
    expect(result.pushRemoteName).toBeUndefined()
    expect(onPrepared).not.toHaveBeenCalled()
    expect(git(childRemote, "rev-parse", branch)).toBe(git(child, "rev-parse", "HEAD"))
    expect(git(parentRemote, "rev-parse", branch)).toBe(git(parent, "rev-parse", "HEAD"))
  }, 90_000)

  it("pushes the reviewed external branch and pulls only from its own origin", async () => {
    const fixture = mkdtempSync(path.join(container, "remote-"))
    const local = path.join(fixture, "local")
    const other = path.join(fixture, "other")
    const bare = path.join(fixture, "origin.git")
    git(fixture, "init", "--bare", "-q", bare)
    git(fixture, "clone", "-q", target, local)
    git(local, "remote", "set-url", "origin", bare)
    git(local, "checkout", "-qb", "panel-topic")
    // The current branch tracks an unrelated branch with the same tip; origin/panel-topic
    // still needs to be published and the preview must offer that first push.
    const originalBranch = git(target, "symbolic-ref", "--short", "HEAD")
    git(local, "branch", "--set-upstream-to", `origin/${originalBranch}`, "panel-topic")
    git(local, "branch", "unreviewed")
    git(local, "config", "remote.origin.push", "refs/heads/unreviewed:refs/heads/unreviewed")
    const head = git(local, "rev-parse", "HEAD")
    const workspaceHead = git(sibling, "rev-parse", "HEAD")
    const readOptions = { panelRepository: true, worktreePath: local, includePushability: true }
    mock.binding.mockResolvedValue({
      version: "v1", workspacePath: workspace, repositoryPaths: [local], cardNumber: "CARD"
    })
    const meta = await invoke("getGitPanelMeta", { options: readOptions })
    expect(meta).toMatchObject({
      success: true, worktreeBranch: "panel-topic", panelCardNumber: "CARD", hasPushableCommit: true
    })
    const writeOptions = { ...readOptions, panelBindingVersion: meta.panelBindingVersion, panelRevision: meta.panelRevision }
    expect(await invoke("pullWorktree", { options: { panelRepository: true } })).toMatchObject({ success: false })
    expect(await invoke("pushWorktree", { options: { ...writeOptions, worktreePath: sibling } })).toMatchObject({ success: false })
    expect(await invoke("pushWorktree", { options: writeOptions }, {
      sender: Object.assign(new EventEmitter(), { id: 999 })
    } as IpcMainInvokeEvent)).toMatchObject({ success: false })
    git(local, "checkout", "-q", "unreviewed")
    expect(await invoke("pushWorktree", { options: writeOptions })).toMatchObject({ success: false })
    git(local, "checkout", "-q", "panel-topic")
    const preparation = prepareGitPanelWrite()
    const release = await preparation.reserve(local, Promise.resolve(git(local, "rev-parse", "--absolute-git-dir")))
    try {
      expect(await invoke("pushWorktree", { options: writeOptions })).toMatchObject({ success: false })
    } finally {
      release()
      preparation.dispose()
    }
    expect(git(bare, "for-each-ref", "refs/heads")).toBe("")
    expect(await invoke("pushWorktree", { options: writeOptions })).toMatchObject({ success: true })
    expect(git(bare, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/panel-topic")
    expect(git(bare, "rev-parse", "refs/heads/panel-topic")).toBe(head)
    expect(git(local, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/panel-topic")

    git(fixture, "clone", "-q", "-b", "panel-topic", bare, other)
    git(other, "-c", "user.name=test", "-c", "user.email=test@invalid.example",
      "commit", "--allow-empty", "-qm", "new remote work")
    git(other, "push", "-q", "origin", "panel-topic")
    mock.currentBinding.mockReturnValue(null)
    expect(await invoke("pullWorktree", { options: writeOptions })).toMatchObject({ success: false })
    expect(git(local, "rev-parse", "HEAD")).toBe(head)
    mock.currentBinding.mockReturnValue({ version: "v1" })
    writeFileSync(path.join(local, "same.txt"), "pending local edit\n")
    git(local, "config", "rebase.autoStash", "false")
    expect(await invoke("pullWorktree", { options: writeOptions })).toMatchObject({ success: false })
    expect(git(local, "rev-parse", "HEAD")).toBe(head)
    git(local, "config", "rebase.autoStash", "true")
    git(local, "config", "user.name", "test")
    git(local, "config", "user.email", "test@invalid.example")
    expect(await invoke("pullWorktree", { options: writeOptions })).toMatchObject({ success: true })
    expect(readFileSync(path.join(local, "same.txt"), "utf8").trim()).toBe("pending local edit")
    expect(git(local, "rev-parse", "HEAD")).toBe(git(other, "rev-parse", "HEAD"))
    expect(git(sibling, "rev-parse", "HEAD")).toBe(workspaceHead)
    expect(await invoke("pushWorktree", { options: writeOptions })).toMatchObject({ success: false })
  })

  it("rechecks a same-tip branch switch and authorization after the external pull fetch", async () => {
    const fixture = mkdtempSync(path.join(container, "pull-race-"))
    const writer = path.join(fixture, "writer")
    const bare = path.join(fixture, "origin.git")
    const repo = path.join(fixture, "local")
    git(fixture, "clone", "-q", target, writer)
    git(writer, "checkout", "-qb", "selected")
    git(fixture, "clone", "--bare", "-q", writer, bare)
    git(fixture, "clone", "-q", bare, repo)
    git(repo, "branch", "same-tip")
    const original = git(repo, "rev-parse", "HEAD")
    git(writer, "-c", "user.name=QA", "-c", "user.email=qa@invalid.example", "commit", "--allow-empty", "-qm", "remote change")
    git(writer, "push", "-q", bare, "selected")
    const server = path.join(fixture, "upload-pack")
    writeFileSync(server, [
      "#!/bin/sh",
      ': > "$0.started"',
      'while test ! -f "$0.resume"; do sleep 0.1; done',
      'exec git-upload-pack "$@"', ""
    ].join("\n"), { mode: 0o755 })
    git(repo, "config", "remote.origin.uploadpack", "'" + server.split(path.sep).join("/").replaceAll("'", "'\\''") + "'")
    mock.binding.mockResolvedValue({ version: "v1", workspacePath: workspace, repositoryPaths: [repo] })
    const scope = { panelRepository: true, worktreePath: repo }
    const meta = await invoke("getGitPanelMeta", { options: scope })
    const options = { ...scope, panelBindingVersion: meta.panelBindingVersion, panelRevision: meta.panelRevision }
    for (const change of ["switch", "revoke"]) {
      git(repo, "checkout", "-q", "selected")
      rmSync(server + ".started", { force: true })
      rmSync(server + ".resume", { force: true })
      const pull = invoke("pullWorktree", { options })
      try {
        await vi.waitFor(() => expect(existsSync(server + ".started")).toBe(true), { timeout: 12_000 })
        if (change === "switch") git(repo, "checkout", "-q", "same-tip")
        else mock.currentBinding.mockReturnValue(null)
      } finally {
        writeFileSync(server + ".resume", "")
        await pull
      }
      expect(await pull).toMatchObject({ success: false })
      expect(git(repo, "rev-parse", "selected")).toBe(original)
      expect(git(repo, "rev-parse", "same-tip")).toBe(original)
      expect(git(repo, "for-each-ref", "refs/cmbdevclaw/pull/")).toBe("")
    }
  }, 60_000)

  it("keeps a workspace commit preview alive through an authorized panel read and unmount", async () => {
    const previewContext = { metadata: { workspacePath: target } }
    mock.projection.mockResolvedValue(previewContext)
    const cancelPanel = vi.mocked(ipcMain.handle).mock.calls.find(
      ([channel]) => channel === "workspace:cancelGitPanelReads"
    )![1]
    const previewOptions = { worktreePath: target, includeCommitTarget: true, includeDiffs: false }
    const list = await invoke("getGitPanelDiffs", { options: previewOptions })
    expect(list.commitPreviewRevision).toBeTruthy()

    for (const [channel, preview] of [
      ["getGitPanelDiffs", { options: previewOptions }],
      ["getGitPanelFileDiff", { filePath: "same.txt", options: {
        worktreePath: target, commitPreviewRevision: list.commitPreviewRevision
      } }]
    ] as const) {
      let release!: () => void
      mock.projection.mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve(previewContext)
      }))
      const result = Promise.allSettled([invoke(channel, preview)])
      try {
        const panel = await invoke(channel, { filePath: "same.txt", options: repository })
        expect(panel.success).toBe(true)
        cancelPanel(event, "panel")
      } finally {
        release()
      }
      await expect(result).resolves.toMatchObject([{ status: "fulfilled", value: { success: true } }])
    }
  })
})

describe("task-bound commit review", { timeout: 30_000 }, () => {
  it("reads only the registered worktree's changed files from a non-Git conversation", async () => {
    const list = await buildGitPanelDiffState("task", context, { ...options, includeDiffs: false })
    expect(list).toMatchObject({ success: true, changedFiles: ["same.txt"] })
    expect(list.commitPreviewRevision).toBeTruthy()
    expect(list.commitPreviewTarget).toEqual({
      root: target,
      scope: target,
      branch: git(target, "branch", "--show-current")
    })
    const reviewed = { ...options, commitPreviewRevision: list.commitPreviewRevision }
    const detail = await buildGitPanelFileDiffState("task", context, "same.txt", reviewed)
    expect(detail.file?.diff).toContain("+target modified")
    expect(detail.file?.diff).not.toContain("chat copy")
    expect(
      (await buildGitPanelFileDiffState("task", context, ".git/config", reviewed)).success
    ).toBe(false)
    expect((await buildGitPanelDiffState("task", context, { worktreePath: target })).success).toBe(
      false
    )
    expect(await resolveGitOperationPath(workspace, target)).toHaveProperty("error")
    expect(await resolveTaskCommitTarget("task", workspace, sibling, "v1")).toHaveProperty("error")
    expect(await resolveTaskCommitTarget("task", workspace, target, "v0")).toHaveProperty("error")
  })

  it("requires the bound repository even when a sibling is inside the conversation workspace", async () => {
    mock.binding.mockResolvedValue({
      version: "v1",
      workspacePath: container,
      repositoryPaths: [target],
      cardNumber: "C-1"
    })
    expect(await resolveTaskCommitTarget("task", container, sibling, "v1")).toHaveProperty("error")
    expect(await resolveTaskCommitTarget("task", container, sibling)).toMatchObject({
      worktreePath: sibling,
      external: false
    })
    expect(await resolveTaskCommitTarget("task", container, undefined, "v1")).toMatchObject({
      worktreePath: target,
      external: false
    })
    const boundedContext = { ...context, workspacePath: container, isGitRepo: true }
    const diff = await buildGitPanelDiffState("task", boundedContext, {
      commitBindingVersion: "v1"
    })
    expect(diff.commitPreviewTarget?.root).toBe(target)
  })

  it("keeps a nested session review scoped to its directory inside the Git root", async () => {
    const root = path.join(container, "subdir-test")
    const scope = path.join(root, "nested")
    mkdirSync(scope, { recursive: true })
    git(root, "init", "-q")
    git(root, "config", "user.name", "test")
    git(root, "config", "user.email", "test@invalid.example")
    writeFileSync(path.join(root, "outside.txt"), "original\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "initial")
    writeFileSync(path.join(root, "outside.txt"), "parent change\n")
    writeFileSync(path.join(scope, "only.txt"), "nested file\n")
    mock.binding.mockResolvedValue({
      version: "v1",
      workspacePath: scope,
      repositoryPaths: [scope],
      checkoutRoots: { [scope]: root },
      cardNumber: "C-1"
    })
    const localMetadata = { workspacePath: scope, llmModifiedFiles: [] }
    mock.thread.mockReturnValue({ metadata: JSON.stringify(localMetadata), created_at: 1 })
    mock.projection.mockResolvedValue({ metadata: localMetadata })
    const localContext = {
      ...context,
      workspacePath: scope,
      isGitRepo: true,
      metadata: localMetadata
    }
    const review = await buildGitPanelDiffState("task", localContext, {
      commitBindingVersion: "v1"
    })
    expect(review.commitPreviewTarget).toMatchObject({ root, scope })
    expect(review.changedFiles).toEqual(["only.txt"])
    const reviewed = {
      worktreePath: scope,
      commitBindingVersion: "v1",
      commitPreviewRevision: review.commitPreviewRevision
    }
    expect(
      (await buildGitPanelFileDiffState("task", localContext, "only.txt", reviewed)).file?.diff
    ).toContain("+nested file")
    expect(await resolveTaskCommitTarget("task", scope, root, "v1")).toHaveProperty("error")
    expect(
      (await buildGitPanelFileDiffState("task", localContext, "../outside.txt", reviewed)).success
    ).toBe(false)
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([name]) => name === "workspace:commitWorktree")![1]
    const result = await handler({} as IpcMainInvokeEvent, {
      threadId: "task",
      message: "C-1 #comment fix:nested #CMBDevClaw",
      filePaths: ["only.txt"],
      options: reviewed
    })
    expect(result).toMatchObject({ success: true })
    expect(git(root, "show", "--format=", "--name-only", "HEAD")).toBe("nested/only.txt")
    expect(git(root, "show", "HEAD:outside.txt")).toBe("original")
  })

  it("refuses a directory junction into a sibling worktree", async () => {
    const junction = path.join(target, "alias")
    symlinkSync(sibling, junction, process.platform === "win32" ? "junction" : "dir")
    try {
      expect(await resolveTaskCommitTarget("task", workspace, junction, "v1")).toHaveProperty(
        "error"
      )
      const diff = await buildGitPanelFileDiffState("task", context, "alias/same.txt", options)
      expect(diff.file?.diff || "").not.toContain("target original")
    } finally {
      rmSync(junction, { recursive: true, force: true })
    }
  })

  it("pins both the displayed diff and the bytes authorized for publication", async () => {
    const preview = await buildGitPanelDiffState("task", context, options)
    const reviewed = { ...options, commitPreviewRevision: preview.commitPreviewRevision }
    const parent = git(target, "rev-parse", "HEAD")
    writeFileSync(path.join(target, "same.txt"), "late content\n")
    const detail = await buildGitPanelFileDiffState("task", context, "same.txt", reviewed)
    expect(detail.file?.diff).toContain("+target modified")
    expect(detail.file?.diff).not.toContain("late content")
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([name]) => name === "workspace:commitWorktree")![1]
    const result = await handler({} as IpcMainInvokeEvent, {
      threadId: "task",
      message: "C-1 #comment fix:change #CMBDevClaw",
      filePaths: ["same.txt"],
      options: reviewed
    })
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("内容") })
    expect(git(target, "rev-parse", "HEAD")).toBe(parent)
  })

  it("keeps the other reviewable files when a staged addition was deleted from disk", async () => {
    const vanished = path.join(target, "vanished.txt")
    writeFileSync(vanished, "staged\n")
    git(target, "add", "vanished.txt")
    rmSync(vanished)
    try {
      const preview = await buildGitPanelDiffState("task", context, options)
      expect(preview).toMatchObject({ success: true, changedFiles: ["same.txt"], unavailableFileCount: 1 })
      expect(preview.files).toMatchObject([{ path: "same.txt", status: "modified", xy: " M" }])
      expect(git(target, "show", ":vanished.txt")).toBe("staged")
    } finally {
      git(target, "reset", "-q", "HEAD", "--", "vanished.txt")
    }
  })

  it("reviews and commits a visible copy without authorizing its omitted source", async () => {
    const repo = mkdtempSync(path.join(container, "preview-copy-"))
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "fixture@example.invalid")
    git(repo, "config", "core.autocrlf", "false")
    git(repo, "config", "status.renames", "copies")
    writeFileSync(path.join(repo, "source.txt"), "original\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    writeFileSync(path.join(repo, "copy.txt"), "original\n")
    writeFileSync(path.join(repo, "source.txt"), "staged\n")
    git(repo, "add", ".")
    writeFileSync(path.join(repo, "source.txt"), "unstaged\n")
    mock.binding.mockResolvedValue({ version: "v1", workspacePath: workspace, repositoryPaths: [repo] })
    const scope = { worktreePath: repo, commitBindingVersion: "v1" }
    const list = await buildGitPanelDiffState("task", context, { ...scope, visibleFileLimit: 1 })
    expect(list).toMatchObject({
      success: true, omittedFileCount: 1, changedFiles: ["copy.txt"],
      files: [{ path: "copy.txt", previousPath: "source.txt", xy: "C " }]
    })
    const reviewed = { ...scope, commitPreviewRevision: list.commitPreviewRevision }
    const detail = await buildGitPanelFileDiffState("task", context, "source.txt", reviewed)
    expect(detail.success).toBe(false)
    const handler = vi.mocked(ipcMain.handle).mock.calls
      .find(([name]) => name === "workspace:commitWorktree")![1]
    const commit = (file: string) => handler({} as IpcMainInvokeEvent, {
      threadId: "task", filePaths: [file],
      message: "C-1 #comment fix:copy #CMBDevClaw", options: reviewed
    })
    expect(await commit("source.txt")).toMatchObject({ success: false })
    expect(await commit("copy.txt")).toMatchObject({ success: true })
    expect(git(repo, "diff", "HEAD^", "HEAD", "--name-only")).toBe("copy.txt")
    expect(git(repo, "show", ":source.txt")).toBe("staged")
    expect(readFileSync(path.join(repo, "source.txt"), "utf8")).toBe("unstaged\n")
  })

  it("only authorizes files displayed in this preview", async () => {
    const extra = path.join(target, "another-change.txt")
    writeFileSync(extra, "outside the visible selection\n")
    try {
      const preview = await buildGitPanelDiffState("task", context, {
        ...options,
        visibleFileLimit: 1
      })
      expect(preview.changedFiles).toHaveLength(1)
      expect(preview.omittedFileCount).toBe(1)
      const omitted = preview.changedFiles?.[0] === "same.txt" ? "another-change.txt" : "same.txt"
      const reviewed = { ...options, commitPreviewRevision: preview.commitPreviewRevision }
      expect((await buildGitPanelFileDiffState("task", context, omitted, reviewed)).success).toBe(
        false
      )
      const handler = vi
        .mocked(ipcMain.handle)
        .mock.calls.find(([name]) => name === "workspace:commitWorktree")![1]
      const result = await handler({} as IpcMainInvokeEvent, {
        threadId: "task",
        message: "C-1 #comment fix:change #CMBDevClaw",
        filePaths: [omitted],
        options: reviewed
      })
      expect(result.success).toBe(false)
      const expanded = await buildGitPanelDiffState("task", context, {
        ...options,
        visibleFileLimit: 2
      })
      expect(expanded.changedFiles).toContain(omitted)
    } finally {
      rmSync(extra, { force: true })
    }
  })

  it("rejects hooks which add unrelated files to a confirmed selection", async () => {
    const hooks = path.join(container, "enlarging-hooks")
    mkdirSync(hooks)
    writeFileSync(
      path.join(hooks, "pre-commit"),
      "#!/bin/sh\necho extra > extra.txt\ngit add extra.txt\n",
      { mode: 0o755 }
    )
    git(target, "config", "core.hooksPath", hooks)
    const original = git(target, "rev-parse", "HEAD")
    const stagedTree = git(target, "write-tree")
    try {
      const preview = await buildGitPanelDiffState("task", context, options)
      const handler = vi
        .mocked(ipcMain.handle)
        .mock.calls.find(([name]) => name === "workspace:commitWorktree")![1]
      const result = await handler({} as IpcMainInvokeEvent, {
        threadId: "task",
        message: "C-1 #comment fix:change #CMBDevClaw",
        filePaths: ["same.txt"],
        options: { ...options, commitPreviewRevision: preview.commitPreviewRevision }
      })
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("钩子") })
      expect(git(target, "rev-parse", "HEAD")).toBe(original)
      expect(git(target, "write-tree")).toBe(stagedTree)
    } finally {
      git(target, "config", "--unset", "core.hooksPath")
      rmSync(path.join(target, "extra.txt"), { force: true })
    }
  })

  it("revalidates the reviewed branch and binding, writes the selected file and records its SHA", async () => {
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([name]) => name === "workspace:commitWorktree")![1]
    const preview = await buildGitPanelDiffState("task", context, {
      ...options,
      includeDiffs: false
    })
    const request = {
      threadId: "task",
      message: "C-1 #comment fix:change #CMBDevClaw",
      filePaths: ["same.txt"],
      options: {
        ...options,
        agentInitiated: true,
        commitPreviewRevision: preview.commitPreviewRevision
      }
    }
    const commit = () => handler({} as IpcMainInvokeEvent, request)
    const invalid = await handler({} as IpcMainInvokeEvent, {
      ...request,
      message: "#comment fix:oops #CMBDevClaw"
    })
    expect(invalid).toMatchObject({ success: false, error: expect.stringContaining("任务卡") })
    const original = git(target, "rev-parse", "HEAD")
    const branch = git(target, "branch", "--show-current")
    git(target, "checkout", "-qb", "other-same-sha")
    expect(await commit()).toMatchObject({ success: false })
    git(target, "checkout", "-q", branch)
    mock.binding.mockResolvedValueOnce(null)
    expect(await commit()).toMatchObject({ success: false })
    writeFileSync(path.join(target, "unrelated.txt"), "pre-staged\n")
    git(target, "add", "unrelated.txt")
    expect(await commit()).toMatchObject({ success: true })
    const sha = git(target, "rev-parse", "HEAD")
    expect(sha).not.toBe(original)
    expect(git(target, "show", "--pretty=format:", "--name-only", sha)).toBe("same.txt")
    expect(git(target, "diff", "--cached", "--name-only")).toBe("unrelated.txt")
    expect(git(sibling, "rev-parse", "HEAD")).toBe(original)
    expect(mock.dbRun).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM task_commit_edits"),
      expect.arrayContaining(["task", "v1"])
    )
    expect(mock.adoption).toHaveBeenCalledWith([], sha, expect.any(Number), target)
    expect(mock.history).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: target, commitSha: sha })
    )
  })

  it("preserves partially staged content when a repository hook rejects a reviewed commit", async () => {
    const hooks = path.join(container, "rejecting-hooks")
    mkdirSync(hooks)
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    git(target, "config", "core.hooksPath", hooks)
    writeFileSync(path.join(target, "same.txt"), "approved slice\n")
    git(target, "add", "same.txt")
    writeFileSync(path.join(target, "same.txt"), "approved slice\nworktree only\n")
    const original = git(target, "rev-parse", "HEAD")
    const stagedTree = git(target, "write-tree")
    const preview = await buildGitPanelDiffState("task", context, {
      ...options,
      includeDiffs: false
    })
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([name]) => name === "workspace:commitWorktree")![1]
    const result = await handler({} as IpcMainInvokeEvent, {
      threadId: "task",
      message: "C-1 #comment fix:change #CMBDevClaw",
      filePaths: ["same.txt"],
      options: {
        ...options,
        agentInitiated: true,
        commitPreviewRevision: preview.commitPreviewRevision
      }
    })
    expect(result.success).toBe(false)
    expect(git(target, "write-tree")).toBe(stagedTree)
    expect(git(target, "rev-parse", "HEAD")).toBe(original)
  })
})
