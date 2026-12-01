import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { writeThreadGitContextCache } from "../services/workspace-metadata"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

describe("thread Git context and coordinator skills during relocation", () => {
  let temp: string, source: string, target: string, repo: string, external: string
  const database = "cmbcoworkagent.sqlite"

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "thread-context-move-")))
    source = join(temp, "source")
    target = join(temp, "target")
    repo = join(source, "project-workspaces", "example")
    external = join(temp, "source-other", "repo")
    await mkdir(repo, { recursive: true })
    const db = new DatabaseSync(join(source, database))
    db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY,metadata TEXT)")
    db.close()
  })

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true })
  })

  function store(id: string, metadata: Record<string, unknown>) {
    const db = new DatabaseSync(join(source, database))
    try {
      db.prepare("INSERT INTO threads VALUES(?,?)").run(id, JSON.stringify(metadata))
    } finally {
      db.close()
    }
  }

  function read(root: string, id: string) {
    const db = new DatabaseSync(join(root, database), { readOnly: true })
    try {
      return JSON.parse(
        String(db.prepare("SELECT metadata FROM threads WHERE thread_id=?").get(id)?.metadata)
      )
    } finally {
      db.close()
    }
  }

  async function migrate() {
    const tree = await scanStorageTree(source)
    await cp(source, target, { recursive: true })
    await validateDataFiles(source, target, target, tree)
  }

  it("updates the worktree's authoritative Git root and invalidates only stale context caches", async () => {
    const binding = {
      workspacePath: repo,
      gitRoot: repo,
      isWorktree: true,
      worktreeBranch: "topic"
    }
    const current = { ...binding }
    writeThreadGitContextCache(current, {
      workspacePath: repo,
      gitRoot: repo,
      isGitRepo: true,
      isWorktreePath: true
    })
    store("current", current)
    store("legacy", {
      ...binding,
      cachedGitRoot: repo,
      cachedGitContextWorkspacePath: repo,
      cachedIsGitRepo: true,
      cachedIsWorktreePath: true,
      cachedGitContextAt: "old"
    })
    const personal = {
      workspacePath: external,
      gitRoot: external,
      gitContext: { workspacePath: external },
      cachedGitRoot: external,
      title: "Note about " + repo
    }
    store("personal", personal)
    await migrate()
    const moved = join(target, "project-workspaces", "example")
    const expected = { ...binding, workspacePath: moved, gitRoot: moved }
    expect(read(target, "current")).toEqual(expected)
    expect(read(target, "legacy")).toEqual(expected)
    expect(read(target, "personal")).toEqual(personal)
    expect(read(source, "current")).toEqual(current)
  })

  it("updates managed skill selections, preserves archived prose and keeps external selections", async () => {
    const selected = {
      skillName: "example",
      skillPath: join(source, "skills", "example", "SKILL.md"),
      description: "Read " + repo,
      whenToUse: "Archive of " + source,
      allowedTools: "Read"
    }
    const workspaceSelection = { ...selected, skillPath: join(repo, "sub", "SKILL.md") }
    await mkdir(join(source, "skills", "example"), { recursive: true })
    await mkdir(join(repo, "sub"))
    await writeFile(selected.skillPath, "installed skill")
    await writeFile(workspaceSelection.skillPath, "workspace skill")
    const personal = { ...selected, skillPath: join(external, "SKILL.md") }
    const metadata = {
      coordinatorSelectedSkill: selected,
      coordinatorExplicitSelectedSkill: workspaceSelection,
      coordinatorNotificationSelectedSkills: { first: selected, second: personal, third: null }
    }
    store("thread", metadata)
    await migrate()
    const moved = { ...selected, skillPath: join(target, "skills", "example", "SKILL.md") }
    expect(read(target, "thread")).toEqual({
      coordinatorSelectedSkill: moved,
      coordinatorExplicitSelectedSkill: {
        ...workspaceSelection,
        skillPath: join(target, "project-workspaces", "example", "sub", "SKILL.md")
      },
      coordinatorNotificationSelectedSkills: { first: moved, second: personal, third: null }
    })
    expect(read(source, "thread")).toEqual(metadata)
  })

  it.each(["missing", "directory", "other file"])(
    "does not activate a moved selection pointing at a %s instead of a verified skill file",
    async (kind) => {
      const name = kind === "other file" ? "README.md" : "SKILL.md"
      const selected = { skillName: "example", skillPath: join(source, "plugins", "example", name) }
      await mkdir(join(source, "plugins", "example"), { recursive: true })
      if (kind === "directory") await mkdir(selected.skillPath)
      if (kind === "other file") await writeFile(selected.skillPath, "other content")
      const metadata = { coordinatorSelectedSkill: selected }
      store("thread", metadata)
      await expect(migrate()).rejects.toThrow(/协调器.*SKILL\.md/)
      expect(read(source, "thread")).toEqual(metadata)
    }
  )

  it("stops on an unrecognized old-root reference nested in a skill selection", async () => {
    const metadata = {
      coordinatorSelectedSkill: {
        skillName: "legacy",
        skillPath: join(external, "SKILL.md"),
        extension: { command: join(repo, "tool") }
      }
    }
    store("thread", metadata)
    await expect(migrate()).rejects.toThrow(/协调器技能选择.*extension/)
    expect(read(source, "thread")).toEqual(metadata)
  })
})
