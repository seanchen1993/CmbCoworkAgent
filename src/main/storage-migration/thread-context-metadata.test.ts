import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { writeThreadGitContextCache } from "../services/workspace-metadata"
import { CHAT_PROJECT_NAME_LIMIT, readChatProject } from "../../shared/chat-project"
import { snapshotHarnessFeaturePolicy } from "../../shared/harness-board-types"
import { buildCoordinatorTurnContextPrompt } from "../agent/coordinator-turn-metadata"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"
import { preflightStorageRecords } from "./validation-runner"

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

  it("preserves persisted project and policy text and rebuilds stale coordinator prompts", async () => {
    const message = "Review " + join(repo, "notes.txt")
    const name = message.slice(0, CHAT_PROJECT_NAME_LIMIT).trimEnd()
    const chatProject = readChatProject({ name, code: "project", fromLean: false })
    expect(chatProject?.name).toBe(name)
    const harnessFeature = snapshotHarnessFeaturePolicy({ projectId: "project", slug: "feature" }, {
      allowAutoResolution: true, autoResolutionType: "user_message", userMessage: message
    }, message)
    const coordinatorTurnPrompt = buildCoordinatorTurnContextPrompt(message)
    store("chat", { chatProject })
    store("harness", { harnessFeature, workspacePath: repo })
    store("coordinator", { coordinatorTurnPrompt, title: message })
    store("fresh-prompt", { coordinatorTurnPrompt: buildCoordinatorTurnContextPrompt("Ready") })
    expect(await preflightStorageRecords(source, { mustPreserve: async () => false })).toEqual([])
    await migrate()
    expect(read(target, "chat")).toEqual({ chatProject })
    expect(read(target, "harness")).toEqual({
      harnessFeature, workspacePath: join(target, "project-workspaces", "example")
    })
    expect(read(target, "coordinator")).toEqual({ title: message })
    expect(read(source, "coordinator")).toEqual({ coordinatorTurnPrompt, title: message })
    expect(read(target, "fresh-prompt")).toEqual(read(source, "fresh-prompt"))
  })

  it("rejects unknown shapes nested under known fields in both validation passes", async () => {
    store("chat", { chatProject: { code: "p", name: { command: repo } } })
    store("policy", { harnessFeature: { requestUserInputConfig: { userMessage: "ok", open: repo } } })
    store("cache", { coordinatorTurnPrompt: { input: repo } })
    const fields = /chatProject、coordinatorTurnPrompt、harnessFeature/
    await expect(preflightStorageRecords(source, { mustPreserve: async () => false })).rejects.toThrow(fields)
    await expect(migrate()).rejects.toThrow(fields)
  })

  describe.each(["", ".bak"])("static shape checks in the main database family (%s)", suffix => {
    const unknown = "会话元数据含尚未识别的托管路径字段："
    it.each([
      ["hookScope", (p: string) => ({ persistentHookKeys: [{ newKey: p }] }), unknown + "hookScope"],
      ["llmModifiedFiles", (p: string) => [{ path: p }], unknown + "llmModifiedFiles"],
      ["llmRecentlyRevertedFiles", (p: string) => ({ cwd: p }), unknown + "llmRecentlyRevertedFiles"],
      ["llmFileHistory", (p: string) => ({ "a.ts": [{ metadata: { cwd: p } }] }), unknown + "llmFileHistory"],
      ["coordinatorSelectedSkill", (p: string) => ({ skillName: "s", location: p }), "无法核对协调器技能选择"],
      ["coordinatorExplicitSelectedSkill", (p: string) => ({
        skillName: "s", skillPath: "external", command: p
      }), "协调器技能选择含尚未识别的托管路径字段：coordinatorExplicitSelectedSkill.command"],
      ["coordinatorNotificationSelectedSkills", (p: string) => [{ cwd: p }], "无法核对协调器通知技能选择"]
    ] as const)("checks %s structure without resolving or rewriting paths", async (key, value, issue) => {
      store("existing", { [key]: value(repo) })
      const dbName = join(source, database)
      if (suffix) {
        await cp(dbName, dbName + suffix)
        const live = new DatabaseSync(dbName)
        try {
          live.exec("UPDATE threads SET metadata='{}'")
        } finally {
          live.close()
        }
      }
      const before = await readFile(dbName + suffix)
      const entries = await readdir(source)
      await expect(preflightStorageRecords(source, { mustPreserve: async () => false }))
        .rejects.toThrow(database + suffix + "：" + issue)
      await expect(migrate()).rejects.toThrow(issue)
      expect(await readFile(dbName + suffix)).toEqual(before)
      expect(await readdir(source)).toEqual(entries)
    })
  })

  it("defers destination-only activation and valid skill resolution to final validation", async () => {
    const destination = join(target, "skills", "demo")
    const activation = ["skill", destination, join(destination, "hooks.json"), "", destination, "test"].join("\u001f")
    const scope = { persistentHookKeys: [activation] }
    store("future", { hookScope: scope })
    // This skill is structurally valid. Its physical file will be verified against the manifest.
    store("missing", { coordinatorSelectedSkill: { skillName: "s", skillPath: join(repo, "SKILL.md") } })
    expect(await preflightStorageRecords(source, { mustPreserve: async () => false })).toEqual([])
    expect(read(source, "future").hookScope).toEqual(scope)
    await expect(migrate()).rejects.toThrow(/协调器.*SKILL\.md/)
  })

  it("protects unknown path keys without disclosing them when their value has no path", async () => {
    store("extension", { [join(repo, "operation")]: true })
    const before = await readFile(join(source, database))
    for (const action of [() => preflightStorageRecords(source, { mustPreserve: async () => false }), migrate]) {
      const message = await action().then(() => "", (error: Error) => error.message)
      expect(message).toContain("其他字段（已省略）")
      expect(message).not.toContain(source)
    }
    expect(await readFile(join(source, database))).toEqual(before)
  })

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
