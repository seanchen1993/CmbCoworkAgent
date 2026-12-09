import { execFileSync } from "child_process"
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync
} from "fs"
import * as files from "fs/promises"
import { tmpdir } from "os"
import { join, toNamespacedPath } from "path"
import { afterEach, describe, expect, it, vi } from "vitest"

const dbMock = vi.hoisted(() => {
  let metadata = "{}"
  let getCount = 0
  let beforeGet: ((count: number) => void) | null = null
  return {
    getThreadCore: vi.fn(() => {
      getCount += 1
      beforeGet?.(getCount)
      return { thread_id: "thread-test", created_at: 1, metadata }
    }),
    updateThread: vi.fn((_threadId: string, updates: { metadata?: string }) => {
      if (typeof updates.metadata === "string") metadata = updates.metadata
      return { thread_id: "thread-test", metadata }
    }),
    setMetadata: (next: Record<string, unknown>) => {
      metadata = JSON.stringify({ ...next, cmb_thread_incarnation: "test-incarnation" })
    },
    getMetadata: () => JSON.parse(metadata) as Record<string, unknown>,
    setBeforeGet: (callback: ((count: number) => void) | null) => {
      beforeGet = callback
      getCount = 0
    },
    reset: () => {
      metadata = "{}"
      getCount = 0
      beforeGet = null
    }
  }
})

vi.mock("fs/promises", async (original) => {
  const fs = await original<typeof import("fs/promises")>()
  return { ...fs, rename: vi.fn(fs.rename), copyFile: vi.fn(fs.copyFile) }
})

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] }
}))

vi.mock("../db", () => ({
  getThreadCore: dbMock.getThreadCore,
  updateThread: dbMock.updateThread
}))

vi.mock("../storage", () => ({
  getOpenworkDir: () => tmpdir()
}))

import { registerGitPanelHandlers } from "./git-panel"

type Handler = (_event: unknown, payload: unknown) => Promise<unknown>

const roots: string[] = []

function gitIn(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t"
    }
  })
}

function createRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix))
  roots.push(repo)
  gitIn(repo, ["init", "-q"])
  gitIn(repo, ["config", "user.email", "t@t"])
  gitIn(repo, ["config", "user.name", "t"])
  gitIn(repo, ["config", "core.autocrlf", "false"])
  return repo
}

function createNestedRepo(workspacePrefix: string, repoName: string): { workspace: string; repo: string } {
  const workspace = mkdtempSync(join(tmpdir(), workspacePrefix))
  roots.push(workspace)
  const repo = join(workspace, repoName)
  mkdirSync(repo, { recursive: true })
  gitIn(repo, ["init", "-q"])
  gitIn(repo, ["config", "user.email", "t@t"])
  gitIn(repo, ["config", "user.name", "t"])
  gitIn(repo, ["config", "core.autocrlf", "false"])
  return { workspace, repo }
}

function commitFile(repo: string, filePath: string, content: string): void {
  const absPath = join(repo, filePath)
  mkdirSync(join(absPath, ".."), { recursive: true })
  writeFileSync(absPath, content)
  gitIn(repo, ["add", "."])
  gitIn(repo, ["commit", "-q", "-m", `add ${filePath}`])
}

function createRejectHandler(access?: Parameters<typeof registerGitPanelHandlers>[1]): Handler {
  const handlers = new Map<string, Handler>()
  registerGitPanelHandlers({
    handle: (channel: string, handler: Handler) => {
      handlers.set(channel, handler)
    }
  } as never, access)
  const handler = handlers.get("workspace:rejectWorktreeChanges")
  if (!handler) throw new Error("workspace:rejectWorktreeChanges handler not registered")
  return handler
}

async function rejectChanges(params: {
  workspacePath: string
  worktreePath?: string
  filePaths?: string[]
  metadataFilePaths?: string[]
  repositoryRelativePaths?: boolean
}): Promise<{ success: boolean; error?: string; revertedFileCount?: number }> {
  const {
    workspacePath,
    worktreePath = workspacePath,
    filePaths,
    metadataFilePaths = filePaths
  } = params
  const trackedPaths = metadataFilePaths ?? ["tracked.txt", "deleted.txt", "staged-new.txt", "fresh.txt"]
  dbMock.setMetadata({
    workspacePath,
    llmModifiedFiles: trackedPaths,
    llmFileHistory: Object.fromEntries(
      trackedPaths.map((filePath) => [
        filePath,
        [{ exists: true, content: "previous\n" }]
      ])
    ),
    llmRecentlyRevertedFiles: []
  })

  const handler = createRejectHandler()
  return await handler(null, {
    threadId: "thread-test",
    filePaths,
    options: { worktreePath, repositoryRelativePaths: params.repositoryRelativePaths }
  }) as { success: boolean; error?: string; revertedFileCount?: number }
}

afterEach(() => {
  dbMock.reset()
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe("git panel reject handlers", () => {
  it.each(["same commit on another branch", "sibling directory", "current checkout"])(
    "binds a confirmed workspace discard to its physical directory and branch: %s",
    async (change) => {
      const repo = createRepo("gitpanel-discard-scope-")
      for (const dir of ["left", "right"]) commitFile(repo, dir + "/tracked.txt", "base\n")
      const reviewed = realpathSync(join(repo, "left"))
      const revision = JSON.stringify([
        realpathSync(join(repo, ".git")), gitIn(repo, ["symbolic-ref", "HEAD"]).trim(),
        gitIn(repo, ["rev-parse", "HEAD"]).trim()
      ])
      if (change === "same commit on another branch") gitIn(repo, ["checkout", "-qb", "same-tip"])
      const current = change === "sibling directory" ? join(repo, "right") : reviewed
      writeFileSync(join(current, "tracked.txt"), "staged work\n")
      gitIn(current, ["add", "tracked.txt"])
      writeFileSync(join(current, "tracked.txt"), "unstaged work\n")
      writeFileSync(join(current, "untracked.txt"), "only copy\n")
      dbMock.setMetadata({ workspacePath: current })
      const result = await createRejectHandler()(null, {
        threadId: "thread-test",
        filePaths: ["tracked.txt", "untracked.txt"],
        options: { repositoryRelativePaths: true, panelRevision: JSON.stringify([reviewed, revision]) }
      })
      if (change === "current checkout") {
        expect(result).toMatchObject({ success: true })
        expect(readFileSync(join(current, "tracked.txt"), "utf8")).toBe("base\n")
        expect(existsSync(join(current, "untracked.txt"))).toBe(false)
      } else {
        expect(result).toMatchObject({ success: false, error: expect.stringContaining("重新确认回退") })
        expect(readFileSync(join(current, "tracked.txt"), "utf8")).toBe("unstaged work\n")
        expect(gitIn(current, ["show", ":./tracked.txt"])).toBe("staged work\n")
        expect(readFileSync(join(current, "untracked.txt"), "utf8")).toBe("only copy\n")
      }
    }, 30_000
  )

  it.runIf(process.platform === "win32")("stops before the next restore when an index hook changes branches", async () => {
    const repo = createRepo("gitpanel-reject-restore-batches-")
    commitFile(repo, "regular", "reviewed regular\n")
    commitFile(repo, "name", "reviewed name\n")
    const ref = gitIn(repo, ["symbolic-ref", "HEAD"]).trim()
    const head = gitIn(repo, ["rev-parse", "HEAD"]).trim()
    gitIn(repo, ["checkout", "-qb", "other"])
    commitFile(repo, "name", "other name\n")
    gitIn(repo, ["checkout", "-q", ref.slice("refs/heads/".length)])
    gitIn(repo, ["mv", "name", "middle"])
    gitIn(repo, ["mv", "middle", "NAME"])
    writeFileSync(join(repo, "NAME"), "unpublished rename\n")
    writeFileSync(join(repo, "regular"), "edited regular\n")
    gitIn(repo, ["add", "--", "regular"])
    writeFileSync(join(repo, ".git", "hooks", "post-index-change"), [
      "#!/bin/sh",
      'if test "$(git show :regular)" = "reviewed regular"; then',
      "  git symbolic-ref HEAD refs/heads/other",
      "fi", ""
    ].join("\n"), { mode: 0o755 })
    dbMock.setMetadata({ workspacePath: repo })
    const result = await createRejectHandler()(null, {
      threadId: "thread-test",
      filePaths: ["regular", "name", "NAME"],
      options: {
        repositoryRelativePaths: true,
        panelRevision: JSON.stringify([realpathSync(repo), JSON.stringify([realpathSync(join(repo, ".git")), ref, head])])
      }
    })
    expect(gitIn(repo, ["symbolic-ref", "HEAD"]).trim()).toBe("refs/heads/other")
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("重新确认回退") })
    expect(readFileSync(join(repo, "regular"), "utf8")).toBe("edited regular\n")
    expect(readFileSync(join(repo, "NAME"), "utf8")).toBe("unpublished rename\n")
    expect(readdirSync(repo)).toContain("NAME")
  }, 30_000)

  it("restores from the reviewed commit and stops a wide discard between Git batches", async () => {
    const repo = createRepo("gitpanel-reject-wide-branch-")
    const files = Array.from({ length: 101 }, (_, i) => "file-" + String(i).padStart(3, "0"))
    for (const file of files) writeFileSync(join(repo, file), "reviewed\n")
    gitIn(repo, ["add", "."])
    gitIn(repo, ["commit", "-qm", "reviewed"])
    const ref = gitIn(repo, ["symbolic-ref", "HEAD"]).trim()
    const head = gitIn(repo, ["rev-parse", "HEAD"]).trim()
    gitIn(repo, ["branch", "other"])
    for (const file of files) writeFileSync(join(repo, file), "user edit\n")
    gitIn(repo, ["add", "."])
    writeFileSync(join(repo, ".git", "hooks", "post-index-change"), [
      "#!/bin/sh",
      'if test "$(git show :file-000)" = reviewed; then git symbolic-ref HEAD refs/heads/other; fi', ""
    ].join("\n"), { mode: 0o755 })
    dbMock.setMetadata({ workspacePath: repo })
    const logs = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      const result = await createRejectHandler()(null, {
        threadId: "thread-test", filePaths: files,
        options: {
          repositoryRelativePaths: true,
          panelRevision: JSON.stringify([realpathSync(repo), JSON.stringify([realpathSync(join(repo, ".git")), ref, head])])
        }
      })
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("重新确认回退") })
      expect(gitIn(repo, ["symbolic-ref", "HEAD"]).trim()).toBe("refs/heads/other")
      expect(readFileSync(join(repo, "file-000"), "utf8")).toBe("user edit\n")
      expect(readFileSync(join(repo, "file-100"), "utf8")).toBe("user edit\n")
      expect(gitIn(repo, ["show", ":file-100"])).toBe("user edit\n")
      expect(logs.mock.calls.some(([line]) =>
        String(line).includes("read-tree " + head)
      )).toBe(true)
    } finally {
      logs.mockRestore()
    }
  }, 60_000)

  it.each([
    { external: false, victim: "file-100" }, { external: true, victim: "file-100" },
    { external: false, victim: "file-000" }, { external: true, victim: "file-000" }
  ])("preserves a tracked file replaced by a directory during discard ($external, $victim)", async ({ external, victim }) => {
    const repo = createRepo("gitpanel-discard-tracked-directory-")
    const files = Array.from({ length: 101 }, (_, i) => "file-" + String(i).padStart(3, "0"))
    for (const file of files) writeFileSync(join(repo, file), "base\n")
    gitIn(repo, ["add", "."])
    gitIn(repo, ["commit", "-qm", "base"])
    const head = gitIn(repo, ["rev-parse", "HEAD"]).trim()
    const ref = gitIn(repo, ["symbolic-ref", "HEAD"]).trim()
    for (const file of files) writeFileSync(join(repo, file), "edit\n")
    gitIn(repo, ["add", "."])
    writeFileSync(join(repo, ".git", "hooks", "post-index-change"), [
      "#!/bin/sh",
      'if test "$(git show :file-000)" = base && ! test -d ' + victim + "; then",
      "  mv " + victim + " .git/previous-file",
      "  mkdir " + victim,
      "  echo keep > " + victim + "/unselected",
      "fi", ""
    ].join("\n"), { mode: 0o755 })
    dbMock.setMetadata({ workspacePath: repo })
    const handler = createRejectHandler({
      authorizeWrite: async () => ({ worktreePath: repo, gitRoot: repo, head }),
      readHistory: vi.fn()
    })
    const revision = JSON.stringify([realpathSync(join(repo, ".git")), ref, head])
    const result = await handler(null, {
      threadId: "thread-test", filePaths: files,
      options: {
        worktreePath: repo, repositoryRelativePaths: true, panelRepository: external,
        panelRevision: JSON.stringify([realpathSync(repo), revision])
      }
    })
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("目录") })
    expect(readFileSync(join(repo, victim, "unselected"), "utf8").trim()).toBe("keep")
    expect(gitIn(repo, ["show", ":file-100"]).trim()).toBe("edit")
    expect(readdirSync(join(repo, ".git")).some(name => name.startsWith("panel-restore-"))).toBe(false)
  }, 60_000)

  it("publishes consecutive ordinary files without starting Git between them", async () => {
    const repo = createRepo("gitpanel-discard-file-cost-")
    const selected = ["first", "second", "third"]
    for (const name of selected) writeFileSync(join(repo, name), "base\n")
    gitIn(repo, ["add", "."])
    gitIn(repo, ["commit", "-qm", "base"])
    for (const name of selected) writeFileSync(join(repo, name), "edited\n")
    dbMock.setMetadata({ workspacePath: repo })
    const fs = await vi.importActual<typeof files>("fs/promises")
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const counts: number[] = []
    vi.mocked(files.rename).mockImplementation(async (from, to) => {
      await fs.rename(from, to)
      if (selected.some(name => to === join(repo, name))) {
        counts.push(log.mock.calls.filter(([line]) => String(line).startsWith("[GitPanel][exec] ")).length)
      }
    })
    try {
      const revision = JSON.stringify([realpathSync(join(repo, ".git")),
        gitIn(repo, ["symbolic-ref", "HEAD"]).trim(), gitIn(repo, ["rev-parse", "HEAD"]).trim()])
      expect(await createRejectHandler()(null, {
        threadId: "thread-test", filePaths: selected, options: {
          repositoryRelativePaths: true, panelRevision: JSON.stringify([realpathSync(repo), revision])
        }
      })).toMatchObject({ success: true })
      expect(counts).toHaveLength(selected.length)
      expect(new Set(counts).size).toBe(1)
    } finally {
      log.mockRestore()
      vi.mocked(files.rename).mockImplementation(fs.rename)
    }
  }, 30_000)

  it.each(["branch switch between files", "branch switch after cross-volume copy", "authorization revoked"])(
    "stops before publishing a tracked file on %s", async (boundary) => {
      const repo = createRepo("gitpanel-discard-file-switch-")
      for (const name of ["first", "second"]) commitFile(repo, name, "base\n")
      gitIn(repo, ["branch", "other"])
      const ref = gitIn(repo, ["symbolic-ref", "HEAD"]).trim()
      const head = gitIn(repo, ["rev-parse", "HEAD"]).trim()
      for (const name of ["first", "second"]) writeFileSync(join(repo, name), "local\n")
      dbMock.setMetadata({ workspacePath: repo })
      const fs = await vi.importActual<typeof files>("fs/promises")
      const external = boundary === "authorization revoked"
      let authorized = true
      const assertBindingCurrent = () => {
        if (!authorized) throw new Error("授权已变更")
      }
      const switchBranch = () => gitIn(repo, ["symbolic-ref", "HEAD", "refs/heads/other"])
      vi.mocked(files.rename).mockImplementation(async (from, to) => {
        if (boundary === "branch switch after cross-volume copy" && to === join(repo, "second") &&
            String(from).includes(join(".git", "panel-restore-"))) {
          throw Object.assign(new Error("different volume"), { code: "EXDEV" })
        }
        await fs.rename(from, to)
        if (to === join(repo, "first")) {
          if (boundary === "branch switch between files") switchBranch()
          if (external) authorized = false
        }
      })
      vi.mocked(files.copyFile).mockImplementation(async (from, to, mode) => {
        await fs.copyFile(from, to, mode)
        if (boundary === "branch switch after cross-volume copy" && String(from).endsWith("second")) switchBranch()
      })
      try {
        const revision = JSON.stringify([realpathSync(join(repo, ".git")), ref, head])
        const handler = createRejectHandler(external ? {
          authorizeWrite: async () => ({
            worktreePath: repo, gitRoot: repo, head, assertBindingCurrent,
            assertCurrent: async () => assertBindingCurrent()
          }),
          readHistory: vi.fn()
        } : undefined)
        const result = await handler(null, {
          threadId: "thread-test", filePaths: ["first", "second"], options: {
            worktreePath: repo, repositoryRelativePaths: true, panelRepository: external,
            panelRevision: external ? revision : JSON.stringify([realpathSync(repo), revision])
          }
        })
        expect(result).toMatchObject({
          success: false, error: expect.stringContaining(external ? "授权已变更" : "重新确认回退")
        })
        expect(gitIn(repo, ["symbolic-ref", "HEAD"]).trim()).toBe(external ? ref : "refs/heads/other")
        expect(readFileSync(join(repo, "first"), "utf8")).toBe("base\n")
        expect(readFileSync(join(repo, "second"), "utf8")).toBe("local\n")
        expect(readdirSync(repo).some(name => name.startsWith(".panel-restore-"))).toBe(false)
        expect(readdirSync(join(repo, ".git")).some(name => name.startsWith("panel-restore-"))).toBe(false)
      } finally {
        vi.mocked(files.rename).mockImplementation(fs.rename)
        vi.mocked(files.copyFile).mockImplementation(fs.copyFile)
      }
    }, 30_000
  )

  it("uses the checkout filter when restoring a selected file", async () => {
    const repo = createRepo("gitpanel-discard-filter-")
    gitIn(repo, ["config", "filter.review.smudge", "sed s/stored/working/g"])
    gitIn(repo, ["config", "filter.review.clean", "sed s/working/stored/g"])
    commitFile(repo, ".gitattributes", "*.filtered filter=review\n")
    commitFile(repo, "chosen.filtered", "working\n")
    writeFileSync(join(repo, "chosen.filtered"), "edited\n")
    expect(await rejectChanges({ workspacePath: repo, filePaths: ["chosen.filtered"] }))
      .toMatchObject({ success: true })
    expect(readFileSync(join(repo, "chosen.filtered"), "utf8")).toBe("working\n")
    expect(gitIn(repo, ["show", ":chosen.filtered"])).toBe("stored\n")
  })

  it.runIf(process.platform === "win32")("restores through a private checkout past MAX_PATH", async () => {
    const repo = createRepo("gitpanel-long-")
    gitIn(repo, ["config", "core.longpaths", "false"])
    const file = "f".repeat(Math.max(1, 241 - repo.length - 1))
    commitFile(repo, file, "base\n")
    writeFileSync(join(repo, file), "staged\n")
    gitIn(repo, ["add", "--", file])
    writeFileSync(join(repo, file), "working\n")
    dbMock.setMetadata({ workspacePath: repo })
    const revision = JSON.stringify([
      realpathSync(join(repo, ".git")),
      gitIn(repo, ["symbolic-ref", "HEAD"]).trim(),
      gitIn(repo, ["rev-parse", "HEAD"]).trim()
    ])
    const result = await createRejectHandler()(null, {
      threadId: "thread-test",
      filePaths: [file],
      options: {
        repositoryRelativePaths: true,
        panelRevision: JSON.stringify([realpathSync(repo), revision])
      }
    })
    expect(result).toMatchObject({ success: true, revertedFileCount: 1 })
    expect(readFileSync(join(repo, file), "utf8")).toBe("base\n")
    expect(gitIn(repo, ["status", "--porcelain"])).toBe("")
    expect(gitIn(repo, ["config", "--get", "core.longpaths"]).trim()).toBe("false")
  }, 30_000)

  it("preserves a staged parent when restoring one reviewed child", async () => {
    const repo = createRepo("gitpanel-discard-staged-parent-")
    commitFile(repo, "parent/child", "base\n")
    const parent = join(repo, "parent")
    const saved = join(repo, ".git", "original-dir")
    renameSync(parent, saved)
    writeFileSync(parent, "unchecked staging\n")
    gitIn(repo, ["add", "-A", "--", "parent"])
    rmSync(parent)
    renameSync(saved, parent)
    writeFileSync(join(parent, "child"), "working\n")
    const index = gitIn(repo, ["ls-files", "--stage"])
    const result = await rejectChanges({
      workspacePath: repo, filePaths: ["parent/child"], repositoryRelativePaths: true
    })
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("暂存") })
    expect(gitIn(repo, ["ls-files", "--stage"])).toBe(index)
    expect(readFileSync(join(parent, "child"), "utf8")).toBe("working\n")
  })

  it("restores a missing tracked symlink using the repository's checkout mode", async () => {
    const repo = createRepo("gitpanel-discard-link-")
    const nativeLinks = process.platform !== "win32"
    gitIn(repo, ["config", "core.symlinks", String(nativeLinks)])
    writeFileSync(join(repo, ".git", "link-text"), "target")
    const blob = gitIn(repo, ["hash-object", "-w", "--", ".git/link-text"]).trim()
    gitIn(repo, ["update-index", "--add", "--cacheinfo", "120000," + blob + ",chosen"])
    gitIn(repo, ["commit", "-qm", "base"])
    expect(await rejectChanges({ workspacePath: repo, filePaths: ["chosen"] }))
      .toMatchObject({ success: true })
    const chosen = join(repo, "chosen")
    expect(lstatSync(chosen).isSymbolicLink()).toBe(nativeLinks)
    expect(nativeLinks ? readlinkSync(chosen) : readFileSync(chosen, "utf8")).toBe("target")
  })

  it.runIf(process.platform === "win32")("restores a read-only file and preserves its other link", async () => {
    const repo = createRepo("gitpanel-discard-readonly-")
    commitFile(repo, "chosen", "base\n")
    const chosen = join(repo, "chosen")
    const alias = join(repo, "alias")
    writeFileSync(chosen, "local\n")
    linkSync(chosen, alias)
    chmodSync(chosen, 0o444)
    try {
      expect(await rejectChanges({ workspacePath: repo, filePaths: ["chosen"] }))
        .toMatchObject({ success: true })
      expect(readFileSync(chosen, "utf8")).toBe("base\n")
      expect(readFileSync(alias, "utf8")).toBe("local\n")
      expect(lstatSync(alias).mode & 0o200).toBe(0)
    } finally {
      chmodSync(alias, 0o644)
    }
  })

  it.runIf(process.platform === "win32")("requires both names for an unstaged physical case rename", async () => {
    const repo = createRepo("gitpanel-reject-working-case-")
    commitFile(repo, "readme.txt", "original\n")
    gitIn(repo, ["config", "core.ignorecase", "false"])
    renameSync(join(repo, "readme.txt"), join(repo, "middle"))
    renameSync(join(repo, "middle"), join(repo, "README.txt"))
    writeFileSync(join(repo, "README.txt"), "local edit\n")
    for (const file of ["readme.txt", "README.txt"]) {
      const result = await rejectChanges({ workspacePath: repo, filePaths: [file], repositoryRelativePaths: true })
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("大小写") })
      expect(readFileSync(join(repo, "README.txt"), "utf8")).toBe("local edit\n")
    }
    const result = await rejectChanges({
      workspacePath: repo, filePaths: ["readme.txt", "README.txt"], repositoryRelativePaths: true
    })
    expect(result.success, result.error).toBe(true)
    expect(gitIn(repo, ["status", "--porcelain"])).toBe("")
    expect(readFileSync(join(repo, "readme.txt"), "utf8")).toBe("original\n")
  })

  it.each([
    { external: false, staged: true },
    { external: true, staged: true },
    { external: false, staged: false },
    { external: true, staged: false }
  ])(
    "preserves both versions of a split case-only rename on a one-sided reject (external: $external, staged: $staged)",
    async ({ external, staged }) => {
      const repo = createRepo("gitpanel-reject-split-case-")
      commitFile(repo, "readme.txt", "original old file\n")
      commitFile(repo, "other.txt", "base\n")
      writeFileSync(join(repo, "other.txt"), "unsaved to Git\n")
      gitIn(repo, ["mv", "readme.txt", "intermediate"])
      gitIn(repo, ["mv", "intermediate", "README.txt"])
      writeFileSync(join(repo, "README.txt"), "independent staged\n")
      gitIn(repo, ["add", "README.txt"])
      if (!staged) gitIn(repo, ["rm", "--cached", "README.txt"])
      writeFileSync(join(repo, "README.txt"), "independent local-only changes\n")
      const insensitive = existsSync(join(repo, "readme.txt"))
      const index = gitIn(repo, ["ls-files", "--stage"])
      expect(gitIn(repo, ["status", "--porcelain"])).toContain("D  readme.txt")
      dbMock.setMetadata({ workspacePath: repo })
      const handler = createRejectHandler({
        authorizeWrite: async () => ({
          worktreePath: repo,
          gitRoot: repo,
          head: gitIn(repo, ["rev-parse", "HEAD"]).trim()
        }),
        readHistory: vi.fn()
      })
      const reject = (files: string[]) =>
        handler(null, {
          threadId: "thread-test",
          filePaths: files,
          options: { worktreePath: repo, repositoryRelativePaths: true, panelRepository: external }
        })
      if (insensitive) {
        for (const selected of ["readme.txt", "README.txt"]) {
          expect(await reject(["other.txt", selected])).toMatchObject({
            success: false,
            error: expect.stringContaining("大小写")
          })
          expect(gitIn(repo, ["ls-files", "--stage"])).toBe(index)
          expect(readFileSync(join(repo, "README.txt"), "utf8")).toBe(
            "independent local-only changes\n"
          )
          expect(readFileSync(join(repo, "other.txt"), "utf8")).toBe("unsaved to Git\n")
        }
        expect(await reject(["other.txt", "readme.txt", "README.txt"])).toMatchObject({
          success: true
        })
        expect(gitIn(repo, ["status", "--porcelain"])).toBe("")
      } else {
        expect(await reject(["readme.txt"])).toMatchObject({ success: true })
        if (staged) expect(gitIn(repo, ["show", ":README.txt"])).toBe("independent staged\n")
        expect(readFileSync(join(repo, "README.txt"), "utf8")).toBe(
          "independent local-only changes\n"
        )
      }
      expect(readFileSync(join(repo, "readme.txt"), "utf8")).toBe("original old file\n")
    },
    30_000
  )

  it.runIf(process.platform === "win32").each([false, true])(
    "removes only the selected real nul file (external repository: %s)",
    async (external) => {
      const repo = createRepo("gitpanel-device-")
      commitFile(repo, "base.txt", "base")
      const selected = "nul"
      writeFileSync(toNamespacedPath(join(repo, selected)), "accidental output")
      writeFileSync(join(repo, "sibling.txt"), "keep")
      expect(readdirSync(repo)).toContain(selected)

      const authorizeWrite = vi.fn(async () => ({
        worktreePath: repo, gitRoot: repo, head: gitIn(repo, ["rev-parse", "HEAD"]).trim()
      }))
      dbMock.setMetadata({ workspacePath: repo, llmModifiedFiles: [selected] })
      const handler = createRejectHandler({ authorizeWrite, readHistory: vi.fn() })
      const result = await handler(null, {
        threadId: "thread-test",
        filePaths: [selected],
        options: { worktreePath: repo, panelRepository: external }
      })
      expect(result).toMatchObject({ success: true, revertedFileCount: 1 })
      expect(authorizeWrite).toHaveBeenCalledTimes(external ? 1 : 0)
      expect(readdirSync(repo)).not.toContain(selected)
      expect(readFileSync(join(repo, "sibling.txt"), "utf8")).toBe("keep")
    },
    30_000
  )

  it("preserves index-only descendants of a stale exact workspace selection", async () => {
    const repo = createRepo("gitpanel-reject-index-only-descendant-")
    commitFile(repo, "tracked", "base\n")
    writeFileSync(join(repo, "tracked"), "selected edit\n")
    mkdirSync(join(repo, "draft"))
    writeFileSync(join(repo, "draft", "item"), "only staged copy\n")
    gitIn(repo, ["add", "--", "draft/item"])
    rmSync(join(repo, "draft"), { recursive: true })
    const index = gitIn(repo, ["ls-files", "--stage"])

    const result = await rejectChanges({
      workspacePath: repo, filePaths: ["tracked", "draft"], repositoryRelativePaths: true
    })

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("回退范围") })
    expect(gitIn(repo, ["ls-files", "--stage"])).toBe(index)
    expect(gitIn(repo, ["show", ":draft/item"])).toBe("only staged copy\n")
    expect(readFileSync(join(repo, "tracked"), "utf8")).toBe("selected edit\n")
  })

  it("restores both selected rename paths relative to a workspace subdirectory", async () => {
    const repo = createRepo("gitpanel-reject-exact-rename-")
    commitFile(repo, "sub/old", "reviewed\n")
    gitIn(repo, ["mv", "sub/old", "sub/new"])

    const result = await rejectChanges({
      workspacePath: join(repo, "sub"), filePaths: ["old", "new"], repositoryRelativePaths: true
    })

    expect(result).toMatchObject({ success: true })
    expect(readFileSync(join(repo, "sub", "old"), "utf8")).toBe("reviewed\n")
    expect(existsSync(join(repo, "sub", "new"))).toBe(false)
    expect(gitIn(repo, ["status", "--porcelain"])).toBe("")
  })

  it("preserves a conflicting staged descendant added just before the index write", async () => {
    const repo = createRepo("gitpanel-reject-late-index-child-")
    commitFile(repo, "chosen", "reviewed\n")
    writeFileSync(join(repo, "chosen"), "working edit\n")
    const blob = gitIn(repo, ["hash-object", "-w", "chosen"]).trim()
    let changed = false
    const log = vi.spyOn(console, "log").mockImplementation((line) => {
      if (!changed && String(line).startsWith("[GitPanel][exec] ") &&
          / update-index --add | reset -q /.test(String(line))) {
        changed = true
        gitIn(repo, ["update-index", "--force-remove", "--", "chosen"])
        gitIn(repo, ["update-index", "--add", "--cacheinfo", "100644," + blob + ",chosen/child"])
      }
    })
    try {
      const result = await rejectChanges({
        workspacePath: repo, filePaths: ["chosen"], repositoryRelativePaths: true
      })
      expect(changed).toBe(true)
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("暂存区") })
      expect(gitIn(repo, ["rev-parse", ":chosen/child"]).trim()).toBe(blob)
      expect(readFileSync(join(repo, "chosen"), "utf8")).toBe("working edit\n")
    } finally {
      log.mockRestore()
    }
  })

  it("does not expand a stale file selection to a newly created untracked directory", async () => {
    const repo = createRepo("gitpanel-stale-reject-directory-")
    commitFile(repo, "seed", "base\n")
    mkdirSync(join(repo, "draft"))
    writeFileSync(join(repo, "draft", "keep.txt"), "keep this\n")
    const index = gitIn(repo, ["ls-files", "--stage"])

    const result = await rejectChanges({
      workspacePath: repo, filePaths: ["draft"], repositoryRelativePaths: true
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain("目录")
    expect(readFileSync(join(repo, "draft", "keep.txt"), "utf8")).toBe("keep this\n")
    expect(gitIn(repo, ["ls-files", "--stage"])).toBe(index)
  })

  it("preserves a directory created at the selected path by the unstage hook", async () => {
    const repo = createRepo("gitpanel-discard-hook-directory-")
    commitFile(repo, "base", "base\n")
    writeFileSync(join(repo, "draft"), "selected\n")
    gitIn(repo, ["add", "draft"])
    writeFileSync(join(repo, ".git", "hooks", "post-index-change"), [
      "#!/bin/sh",
      "if test -f draft && ! git ls-files --error-unmatch -- draft >/dev/null 2>&1; then",
      "  mv draft .git/original-draft && mkdir draft && echo keep > draft/unselected",
      "fi", ""
    ].join("\n"), { mode: 0o755 })

    const result = await rejectChanges({
      workspacePath: repo, filePaths: ["draft"], repositoryRelativePaths: true
    })
    expect(result.success).toBe(false)
    expect(readFileSync(join(repo, ".git", "original-draft"), "utf8")).toBe("selected\n")
    expect(readFileSync(join(repo, "draft", "unselected"), "utf8").trim()).toBe("keep")
  }, 30_000)

  it("discards a selected forced addition while preserving other ignored files", async () => {
    const repo = createRepo("gitpanel-discard-ignored-addition-")
    commitFile(repo, ".gitignore", "*.local\n")
    writeFileSync(join(repo, "selected.local"), "forced addition\n")
    writeFileSync(join(repo, "other.local"), "private\n")
    gitIn(repo, ["add", "-f", "--", "selected.local"])

    const result = await rejectChanges({
      workspacePath: repo, filePaths: ["selected.local"], repositoryRelativePaths: true
    })
    expect(result.success, result.error).toBe(true)
    expect(existsSync(join(repo, "selected.local"))).toBe(false)
    expect(readFileSync(join(repo, "other.local"), "utf8")).toBe("private\n")
    expect(gitIn(repo, ["ls-files", "--", "selected.local"])).toBe("")
  })

  it("keeps a repeated checkout prefix in a panel-relative file selection", async () => {
    const { workspace, repo } = createNestedRepo("gitpanel-reject-prefix-", "app")
    commitFile(repo, "app/doc.txt", "nested base\n")
    commitFile(repo, "doc.txt", "root base\n")
    writeFileSync(join(repo, "doc.txt"), "keep index\n")
    gitIn(repo, ["add", "doc.txt"])
    writeFileSync(join(repo, "doc.txt"), "keep worktree\n")
    writeFileSync(join(repo, "app/doc.txt"), "revert me\n")

    const result = await rejectChanges({
      workspacePath: workspace, worktreePath: repo, filePaths: ["app/doc.txt"],
      repositoryRelativePaths: true
    })

    expect(result.success, result.error).toBe(true)
    expect(readFileSync(join(repo, "app/doc.txt"), "utf8")).toBe("nested base\n")
    expect(readFileSync(join(repo, "doc.txt"), "utf8")).toBe("keep worktree\n")
    expect(gitIn(repo, ["show", ":doc.txt"]).trim()).toBe("keep index")
  }, 30_000)

  it("preserves an ignored file recreated at a rename source after selection", async () => {
    const repo = createRepo("gitpanel-reject-reused-path-")
    commitFile(repo, "old.txt", "base\n")
    commitFile(repo, ".gitignore", "old.txt\n")
    gitIn(repo, ["mv", "old.txt", "new.txt"])
    writeFileSync(join(repo, "old.txt"), "independent\n")
    const before = gitIn(repo, ["ls-files", "--stage"])

    const result = await rejectChanges({ workspacePath: repo, filePaths: ["old.txt", "new.txt"] })

    expect(result.success).toBe(false)
    expect(result.error).toContain("已有新文件")
    expect(readFileSync(join(repo, "old.txt"), "utf8")).toBe("independent\n")
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("base\n")
    expect(gitIn(repo, ["ls-files", "--stage"])).toBe(before)
  }, 30_000)

  it.each([false, true])(
    "preserves a recreated rename source across status batches (ignored: %s)",
    async (ignored) => {
      const repo = createRepo("gitpanel-reject-batch-rename-")
      const otherFiles = Array.from({ length: 99 }, (_, index) => `a-${index}.txt`)
      for (const file of otherFiles) writeFileSync(join(repo, file), "original\n")
      commitFile(repo, "old.txt", "base\n")
      if (ignored) commitFile(repo, ".gitignore", "old.txt\n")
      gitIn(repo, ["mv", "old.txt", "z-new.txt"])
      for (const file of otherFiles) writeFileSync(join(repo, file), "modified\n")
      writeFileSync(join(repo, "old.txt"), "independent\n")
      const before = gitIn(repo, ["ls-files", "--stage"])

      const result = await rejectChanges({
        workspacePath: repo,
        filePaths: [...otherFiles, "old.txt", "z-new.txt"],
        repositoryRelativePaths: true
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain("已有新文件")
      expect(readFileSync(join(repo, "old.txt"), "utf8")).toBe("independent\n")
      expect(readFileSync(join(repo, "z-new.txt"), "utf8")).toBe("base\n")
      expect(readFileSync(join(repo, otherFiles[0]), "utf8")).toBe("modified\n")
      expect(gitIn(repo, ["ls-files", "--stage"])).toBe(before)
    }, 30_000
  )

  it("protects the recreated source when identical renames pair differently inside a batch", async () => {
    const repo = createRepo("gitpanel-reject-ambiguous-rename-")
    writeFileSync(join(repo, "a-old"), "same\n")
    commitFile(repo, "b-old", "same\n")
    gitIn(repo, ["mv", "a-old", "x-new"])
    gitIn(repo, ["mv", "b-old", "y-new"])
    writeFileSync(join(repo, "b-old"), "independent\n")
    const filler = Array.from({ length: 97 }, (_, index) => `filler-${index}`)
    for (const file of filler) writeFileSync(join(repo, file), "keep\n")
    const firstBatch = [...filler, "b-old", "y-new", "a-old"]
    expect(gitIn(repo, ["status", "--porcelain", "-z", "--", ...firstBatch])).toContain(
      "R  y-new\0a-old\0"
    )
    expect(gitIn(repo, ["status", "--porcelain", "-z"])).toContain("R  y-new\0b-old\0")
    const index = gitIn(repo, ["ls-files", "--stage"])
    const result = await rejectChanges({
      workspacePath: repo,
      filePaths: [...firstBatch, "x-new"],
      repositoryRelativePaths: true
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain("已有新文件")
    expect(readFileSync(join(repo, "b-old"), "utf8")).toBe("independent\n")
    expect(existsSync(join(repo, "a-old"))).toBe(false)
    expect(readFileSync(join(repo, "x-new"), "utf8")).toBe("same\n")
    expect(readFileSync(join(repo, "y-new"), "utf8")).toBe("same\n")
    expect(readFileSync(join(repo, filler[0]), "utf8")).toBe("keep\n")
    expect(gitIn(repo, ["ls-files", "--stage"])).toBe(index)
  }, 30_000)

  it("restores a rename across batches without expanding a second, one-sided selection", async () => {
    const repo = createRepo("gitpanel-reject-batch-selection-")
    writeFileSync(join(repo, "other-source.txt"), "second rename\n")
    commitFile(repo, "source.txt", "first rename\n")
    gitIn(repo, ["mv", "source.txt", "destination.txt"])
    gitIn(repo, ["mv", "other-source.txt", "other-destination.txt"])
    writeFileSync(join(repo, "other-source.txt"), "unselected replacement\n")
    const otherFiles = Array.from({ length: 98 }, (_, index) => `untracked-${index}`)
    for (const file of otherFiles) writeFileSync(join(repo, file), "discard\n")

    const result = await rejectChanges({
      workspacePath: repo,
      filePaths: [...otherFiles, "other-destination.txt", "source.txt", "destination.txt"],
      repositoryRelativePaths: true
    })

    expect(result.success, result.error).toBe(true)
    expect(readFileSync(join(repo, "source.txt"), "utf8")).toBe("first rename\n")
    expect(existsSync(join(repo, "destination.txt"))).toBe(false)
    expect(existsSync(join(repo, "other-destination.txt"))).toBe(false)
    expect(readFileSync(join(repo, "other-source.txt"), "utf8")).toBe("unselected replacement\n")
    expect(gitIn(repo, ["status", "--porcelain", "-z"])).toBe(
      "D  other-source.txt\0?? other-source.txt\0"
    )
  }, 30_000)

  it("preserves an ignored directory occupying the source of a staged rename", async () => {
    const repo = createRepo("gitpanel-reject-directory-")
    writeFileSync(join(repo, ".gitignore"), "keep.local\n")
    commitFile(repo, "old.txt", "base\n")
    gitIn(repo, ["mv", "old.txt", "new.txt"])
    mkdirSync(join(repo, "old.txt"))
    writeFileSync(join(repo, "old.txt", "keep.local"), "independent\n")
    const before = gitIn(repo, ["ls-files", "--stage"])

    const result = await rejectChanges({ workspacePath: repo, filePaths: ["old.txt", "new.txt"] })

    expect(result.success).toBe(false)
    expect(result.error).toContain("目录")
    expect(readFileSync(join(repo, "old.txt", "keep.local"), "utf8")).toBe("independent\n")
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("base\n")
    expect(gitIn(repo, ["ls-files", "--stage"])).toBe(before)
  }, 30_000)

  it("does not clean new worktree metadata when Git context changes during reject", async () => {
    const repo = createRepo("gitpanel-reject-context-race-")
    commitFile(repo, "tracked.txt", "base\n")
    writeFileSync(join(repo, "tracked.txt"), "changed\n")
    dbMock.setMetadata({
      workspacePath: repo,
      gitRoot: repo,
      isWorktree: true,
      worktreeBranch: "old-branch",
      llmModifiedFiles: ["tracked.txt"],
      llmFileHistory: { "tracked.txt": [{ exists: true, content: "old" }] },
      llmRecentlyRevertedFiles: []
    })
    dbMock.setBeforeGet((count) => {
      if (count !== 2) return
      dbMock.setMetadata({
        workspacePath: repo,
        gitRoot: join(repo, "new-context"),
        isWorktree: true,
        worktreeBranch: "new-branch",
        llmModifiedFiles: ["new-context.txt"],
        llmFileHistory: { "new-context.txt": [{ exists: true, content: "new" }] },
        llmRecentlyRevertedFiles: []
      })
    })

    const handler = createRejectHandler()
    const result = await handler(null, {
      threadId: "thread-test",
      filePaths: ["tracked.txt"],
      options: { worktreePath: repo }
    }) as { success: boolean }

    expect(result.success).toBe(true)
    expect(dbMock.getMetadata()).toMatchObject({
      gitRoot: join(repo, "new-context"),
      worktreeBranch: "new-branch",
      llmModifiedFiles: ["new-context.txt"]
    })
  })

  it("restores tracked changes and removes added or untracked files", async () => {
    const repo = createRepo("gitpanel-reject-basic-")
    commitFile(repo, "tracked.txt", "base\n")
    commitFile(repo, "deleted.txt", "delete-me\n")

    writeFileSync(join(repo, "tracked.txt"), "changed\n")
    rmSync(join(repo, "deleted.txt"))
    writeFileSync(join(repo, "staged-new.txt"), "staged\n")
    gitIn(repo, ["add", "staged-new.txt"])
    writeFileSync(join(repo, "fresh.txt"), "fresh\n")

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    try {
      const result = await rejectChanges({
        workspacePath: repo,
        filePaths: ["tracked.txt", "deleted.txt", "staged-new.txt", "fresh.txt"]
      })

      expect(result).toMatchObject({ success: true })
      expect(readFileSync(join(repo, "tracked.txt"), "utf-8")).toBe("base\n")
      expect(readFileSync(join(repo, "deleted.txt"), "utf-8")).toBe("delete-me\n")
      expect(existsSync(join(repo, "staged-new.txt"))).toBe(false)
      expect(existsSync(join(repo, "fresh.txt"))).toBe(false)
      expect(gitIn(repo, ["status", "--porcelain", "--untracked-files=all"])).toBe("")

      const metadata = dbMock.getMetadata()
      expect(metadata.llmModifiedFiles).toEqual([])
      expect(metadata.llmFileHistory).toEqual({})
      expect((metadata.llmRecentlyRevertedFiles as string[]).slice().sort()).toEqual([
        "tracked.txt",
        "deleted.txt",
        "staged-new.txt",
        "fresh.txt"
      ].sort())

      const execLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat()
      ].filter((value): value is string => typeof value === "string" && value.includes("[GitPanel][exec]"))
      expect(execLogs.some((line) => line.includes(" status --porcelain"))).toBe(true)
      expect(execLogs.some((line) =>
        line.includes(" checkout-index ")
      )).toBe(true)
      expect(execLogs.some((line) => line.includes(" rm --cached -f --ignore-unmatch"))).toBe(true)
      expect(execLogs.some((line) => line.includes("[GitPanel][exec][ok]"))).toBe(true)
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("reverts a moved file by restoring the previous path and cleaning the new path", async () => {
    const repo = createRepo("gitpanel-reject-move-")
    mkdirSync(join(repo, "src"), { recursive: true })
    commitFile(repo, "src/old.txt", "base\n")

    mkdirSync(join(repo, "dst"), { recursive: true })
    gitIn(repo, ["mv", "src/old.txt", "dst/new.txt"])

    const result = await rejectChanges({
      workspacePath: repo,
      filePaths: ["src/old.txt", "dst/new.txt"]
    })

    expect(result).toMatchObject({ success: true })
    expect(readFileSync(join(repo, "src/old.txt"), "utf-8")).toBe("base\n")
    expect(existsSync(join(repo, "dst/new.txt"))).toBe(false)
    expect(gitIn(repo, ["status", "--porcelain", "--untracked-files=all"])).toBe("")

    const metadata = dbMock.getMetadata()
    expect(metadata.llmModifiedFiles).toEqual([])
    expect(metadata.llmFileHistory).toEqual({})
    expect((metadata.llmRecentlyRevertedFiles as string[]).slice().sort()).toEqual([
      "dst/new.txt",
      "src/old.txt"
    ].sort())
  })

  it("restores a staged deletion with an untracked replacement to its HEAD content", async () => {
    const repo = createRepo("gitpanel-reject-overlap-")
    commitFile(repo, "same.txt", "original\n")
    gitIn(repo, ["rm", "--cached", "same.txt"])
    writeFileSync(join(repo, "same.txt"), "replacement\n")
    writeFileSync(join(repo, "unselected.txt"), "keep\n")
    const result = await rejectChanges({ workspacePath: repo, filePaths: ["same.txt"] })
    expect(result.success, result.error).toBe(true)
    expect(result.revertedFileCount).toBe(1)
    expect(gitIn(repo, ["status", "--porcelain", "--", "same.txt"])).toBe("")
    expect(readFileSync(join(repo, "same.txt"), "utf8")).toBe("original\n")
    expect(readFileSync(join(repo, "unselected.txt"), "utf8")).toBe("keep\n")
  })

  it("discards a staged addition removed from the worktree in a mixed selection", async () => {
    const repo = createRepo("gitpanel-reject-added-deleted-")
    commitFile(repo, "tracked.txt", "original\n")
    writeFileSync(join(repo, "tracked.txt"), "change\n")
    writeFileSync(join(repo, "new.txt"), "temporary\n")
    writeFileSync(join(repo, "other.txt"), "keep staged\n")
    gitIn(repo, ["add", "--", "new.txt", "other.txt"])
    rmSync(join(repo, "new.txt"))
    writeFileSync(join(repo, "other.txt"), "keep working\n")
    expect(gitIn(repo, ["status", "--porcelain", "-z", "--", "new.txt"])).toBe("AD new.txt\0")

    const result = await rejectChanges({ workspacePath: repo, filePaths: ["tracked.txt", "new.txt"] })
    expect(result.success, result.error).toBe(true)
    expect(gitIn(repo, ["status", "--porcelain", "-z"])).toBe("AM other.txt\0")
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("original\n")
    expect(existsSync(join(repo, "new.txt"))).toBe(false)
    expect(gitIn(repo, ["show", ":other.txt"])).toBe("keep staged\n")
    expect(readFileSync(join(repo, "other.txt"), "utf8")).toBe("keep working\n")
  }, 30_000)

  it("restores or removes unmerged paths according to HEAD", async () => {
    const repo = createRepo("gitpanel-reject-conflict-head-")
    commitFile(repo, "removed.txt", "base\n")
    const branch = gitIn(repo, ["symbolic-ref", "--short", "HEAD"]).trim()
    gitIn(repo, ["checkout", "-qb", "other"])
    writeFileSync(join(repo, "removed.txt"), "theirs\n")
    commitFile(repo, "both.txt", "their addition\n")
    gitIn(repo, ["checkout", "-q", branch])
    gitIn(repo, ["rm", "removed.txt"])
    commitFile(repo, "both.txt", "our addition\n")
    expect(() => gitIn(repo, ["merge", "other"])).toThrow()
    const status = gitIn(repo, ["status", "--porcelain", "-z"])
    expect(status).toContain("AA both.txt\0")
    expect(status).toContain("DU removed.txt\0")
    const lock = join(repo, ".git", "index.lock")
    const indexBefore = gitIn(repo, ["ls-files", "-u"])
    writeFileSync(lock, "other writer", { flag: "wx" })
    try {
      const locked = await rejectChanges({ workspacePath: repo, filePaths: ["removed.txt"] })
      expect(locked.success).toBe(false)
      expect(readFileSync(join(repo, "removed.txt"), "utf8")).toBe("theirs\n")
      expect(gitIn(repo, ["ls-files", "-u"])).toBe(indexBefore)
    } finally {
      rmSync(lock)
    }
    const result = await rejectChanges({ workspacePath: repo, filePaths: ["both.txt", "removed.txt"] })
    expect(result.success, result.error).toBe(true)
    expect(readFileSync(join(repo, "both.txt"), "utf8")).toBe("our addition\n")
    expect(existsSync(join(repo, "removed.txt"))).toBe(false)
    expect(gitIn(repo, ["status", "--porcelain"])).toBe("")
  })

  it("reverts a copied destination while keeping the staged and unstaged source edits", async () => {
    const repo = createRepo("gitpanel-reject-copy-")
    commitFile(repo, "source.txt", "original\n")
    gitIn(repo, ["config", "status.renames", "copies"])
    writeFileSync(join(repo, "copy.txt"), "original\n")
    writeFileSync(join(repo, "source.txt"), "staged\n")
    gitIn(repo, ["add", "."])
    writeFileSync(join(repo, "source.txt"), "unstaged\n")
    expect(gitIn(repo, ["status", "--porcelain", "-z"])).toContain("C  copy.txt\0source.txt\0")
    const result = await rejectChanges({
      workspacePath: repo, filePaths: ["copy.txt"], metadataFilePaths: ["source.txt", "copy.txt"]
    })
    expect(result.success, result.error).toBe(true)
    expect(existsSync(join(repo, "copy.txt"))).toBe(false)
    expect(gitIn(repo, ["show", ":source.txt"]).trim()).toBe("staged")
    expect(readFileSync(join(repo, "source.txt"), "utf8")).toBe("unstaged\n")
    expect(dbMock.getMetadata().llmModifiedFiles).toEqual(["source.txt"])
    expect(dbMock.getMetadata().llmRecentlyRevertedFiles).toEqual(["copy.txt"])
  })

  it.each(["conflict.txt", "copy.txt"])("reverts only %s beside a same-content unmerged path", async selected => {
    const repo = createRepo("gitpanel-reject-conflict-")
    commitFile(repo, "conflict.txt", "base\n")
    const branch = gitIn(repo, ["symbolic-ref", "--short", "HEAD"]).trim()
    gitIn(repo, ["checkout", "-qb", "remove-file"])
    gitIn(repo, ["rm", "conflict.txt"])
    gitIn(repo, ["commit", "-qm", "remove file"])
    gitIn(repo, ["checkout", "-q", branch])
    commitFile(repo, "conflict.txt", "edited\n")
    expect(() => gitIn(repo, ["merge", "remove-file"])).toThrow()
    const head = gitIn(repo, ["rev-parse", "HEAD"])
    const unmerged = gitIn(repo, ["ls-files", "-u", "--", "conflict.txt"])
    expect(unmerged.trim()).not.toBe("")
    writeFileSync(join(repo, "copy.txt"), "base\n")

    const result = await rejectChanges({ workspacePath: repo, filePaths: [selected] })
    expect(result.success, result.error).toBe(true)
    expect(gitIn(repo, ["rev-parse", "HEAD"])).toBe(head)
    expect(readFileSync(join(repo, "conflict.txt"), "utf8")).toBe("edited\n")
    if (selected === "copy.txt") {
      expect(existsSync(join(repo, "copy.txt"))).toBe(false)
      expect(gitIn(repo, ["ls-files", "-u", "--", "conflict.txt"])).toBe(unmerged)
    } else {
      expect(gitIn(repo, ["ls-files", "-u", "--", "conflict.txt"])).toBe("")
      expect(readFileSync(join(repo, "copy.txt"), "utf8")).toBe("base\n")
      expect(gitIn(repo, ["status", "--porcelain", "--", "copy.txt"]).trim()).toBe("?? copy.txt")
    }
  }, 30_000)

  it("prefers the nested-repo relative path and keeps stage-level diagnostics", async () => {
    const { workspace, repo } = createNestedRepo("gitpanel-reject-workspace-", "OSA_Monitor")
    commitFile(repo, "src/layout/components/Sidebar/Logo.vue", "<template>base</template>\n")

    writeFileSync(
      join(repo, "src/layout/components/Sidebar/Logo.vue"),
      "<template>changed</template>\n"
    )

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    try {
      const result = await rejectChanges({
        workspacePath: workspace,
        worktreePath: repo,
        filePaths: ["OSA_Monitor/src/layout/components/Sidebar/Logo.vue"],
        metadataFilePaths: ["OSA_Monitor/src/layout/components/Sidebar/Logo.vue"]
      })

      expect(result).toMatchObject({ success: true, revertedFileCount: 1 })
      expect(readFileSync(join(repo, "src/layout/components/Sidebar/Logo.vue"), "utf-8")).toBe(
        "<template>base</template>\n"
      )
      expect(gitIn(repo, ["status", "--porcelain", "--untracked-files=all"])).toBe("")

      const metadata = dbMock.getMetadata()
      expect(metadata.llmModifiedFiles).toEqual([])
      expect(metadata.llmFileHistory).toEqual({})
      expect(metadata.llmRecentlyRevertedFiles).toEqual([
        "OSA_Monitor/src/layout/components/Sidebar/Logo.vue"
      ])

      const execLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat()
      ].filter((value): value is string => typeof value === "string" && value.includes("[GitPanel][exec]"))
      expect(execLogs.some((line) => line.includes(" status --porcelain"))).toBe(true)
      expect(execLogs.some((line) =>
        line.includes(" checkout-index ")
      )).toBe(true)

      const stageLogs = logSpy.mock.calls
        .flat()
        .filter((value): value is string => typeof value === "string" && value.includes("[GitPanel][thread-test][reject_all]"))
      expect(stageLogs.some((line) => line.includes("路径解析完成：1 个 pathspec"))).toBe(true)
      expect(stageLogs.some((line) => line.includes("状态扫描完成：1 个改动"))).toBe(true)
      expect(stageLogs.some((line) => line.includes("回退计划：restore=1，clean=0"))).toBe(true)
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("strips a duplicated repository-name prefix when the workspace is the repo root", async () => {
    const { repo } = createNestedRepo("gitpanel-reject-root-", "OSA_Monitor")
    commitFile(repo, "src/App.vue", "base\n")
    writeFileSync(join(repo, "src/App.vue"), "changed\n")

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    try {
      const result = await rejectChanges({
        workspacePath: repo,
        worktreePath: repo,
        filePaths: ["OSA_Monitor/src/App.vue"],
        metadataFilePaths: ["OSA_Monitor/src/App.vue"]
      })

      expect(result).toMatchObject({ success: true, revertedFileCount: 1 })
      expect(readFileSync(join(repo, "src/App.vue"), "utf-8")).toBe("base\n")
      expect(gitIn(repo, ["status", "--porcelain", "--untracked-files=all"])).toBe("")

      const execLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat()
      ].filter((value): value is string => typeof value === "string" && value.includes("[GitPanel][exec]"))
      const mutatingLogs = execLogs.filter(
        (line) => line.includes(" update-index --add ") || line.includes(" checkout-index ")
      )
      expect(execLogs.some((line) => line.includes("-- src/App.vue"))).toBe(true)
      expect(mutatingLogs.some((line) => line.includes("-- OSA_Monitor/src/App.vue"))).toBe(false)
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("does not strip a real top-level directory that matches the repository name", async () => {
    const { repo } = createNestedRepo("gitpanel-reject-real-prefix-", "OSA_Monitor")
    commitFile(repo, "OSA_Monitor/src/App.vue", "base\n")
    writeFileSync(join(repo, "OSA_Monitor/src/App.vue"), "changed\n")

    const result = await rejectChanges({
      workspacePath: repo,
      worktreePath: repo,
      filePaths: ["OSA_Monitor/src/App.vue"],
      metadataFilePaths: ["OSA_Monitor/src/App.vue"]
    })

    expect(result).toMatchObject({ success: true, revertedFileCount: 1 })
    expect(readFileSync(join(repo, "OSA_Monitor/src/App.vue"), "utf-8")).toBe("base\n")
    expect(gitIn(repo, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  })
})
