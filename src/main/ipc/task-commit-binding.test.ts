import { DesignSessionStore } from "../services/design/session-store"
import { createDesignState } from "../../shared/managed-design-session"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IpcMain } from "electron"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { TaskCommitBindingApi } from "../../shared/task-commit-binding"
import type { HarnessDeployUnitMapping } from "../../shared/harness-board-types"

const state = vi.hoisted(() => ({
  dir: "",
  inactive: new Set<string>(),
  pick: [] as string[],
  mappings: [] as HarnessDeployUnitMapping[]
}))
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: state.pick }) }
}))
vi.mock("../storage", () => ({
  getDbPath: () => join(state.dir, "threads.sqlite"),
  getOpenworkDir: () => state.dir,
  getMemorySessionOptInMigrationState: () => ({ migrated: true }),
  markMemorySessionOptInMigrated: vi.fn(),
  getAgentAutoCommitWorkspaceCard: () => ({ cardNumber: "CACHED-1" })
}))
vi.mock("../harness-board/service", () => ({
  readActiveTaskCommitProjectDirectories: async () =>
    new Map(
      ["p", "mapping-project", "project-archive", "project-delete"]
        .filter((id) => !state.inactive.has(id))
        .map((id) => [id, state.dir])
    ),
  getHarnessProjectRootPath: () => state.dir,
  getHarnessFeatureBinding: async () => ({ selectedDeployUnitMappings: state.mappings })
}))
import {
  closeDatabase,
  createThread,
  deleteThread,
  getDb,
  initializeDatabase,
  updateThread
} from "../db"
import {
  harnessProjectDeleted,
  harnessProjectInactive,
  publishFeatureRepositoryMappings
} from "../harness-board/feature-catalog-lifecycle"
import {
  readCurrentTaskCommitBinding,
  readTaskCommitBinding
} from "../services/task-commit-binding"
import { withTaskCommitCall } from "../agent/task-commit-call"
import { tryTaskBoundCommit } from "../services/task-commit-request"
import { resolveTaskCommitTarget } from "../services/task-commit-target"
import { isTaskCommitRendererUrl, registerTaskCommitBindingHandlers } from "./task-commit-binding"

type Handler = (...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const sender = { id: 1 }
const notifyChanged = vi.fn()
const event = { sender }
function invoke<K extends keyof TaskCommitBindingApi>(
  key: K,
  ...args: Parameters<TaskCommitBindingApi[K]>
): ReturnType<TaskCommitBindingApi[K]> {
  return Promise.resolve(handlers.get("taskCommitBinding:" + key)!(event, ...args)) as ReturnType<
    TaskCommitBindingApi[K]
  >
}
let workspace: string
let repo: string
let otherRepo: string
const projectSession = { projectId: "p", kind: "system-constraints-update" }
function projectMetadata(workspacePath: string) {
  return { workspacePath, harnessProjectSession: projectSession }
}

it("accepts the bundled window and the configured HTTPS desktop document", () => {
  const bundled = "file:///app/renderer/index.html"
  const hosted = "https://desktop.example.test/app/index.html?tenant=qa"
  expect(isTaskCommitRendererUrl(bundled, bundled, undefined)).toBe(true)
  expect(isTaskCommitRendererUrl(hosted + "#/thread", bundled, hosted)).toBe(true)
  for (const actual of [
    "https://desktop.example.test/login.html",
    "https://desktop.example.test/app/index.html?tenant=other",
    "https://other.example.test/app/index.html?tenant=qa",
    hosted.replace("https:", "http:"),
    "file:///app/renderer/login.html"
  ]) {
    expect(isTaskCommitRendererUrl(actual, bundled, hosted)).toBe(false)
  }
  const insecure = "http://desktop.example.test/app/index.html"
  expect(isTaskCommitRendererUrl(insecure, bundled, insecure)).toBe(false)
})

beforeAll(async () => {
  state.dir = realpathSync.native(mkdtempSync(join(tmpdir(), "task-commit-binding-")))
  workspace = join(state.dir, "session")
  repo = join(state.dir, "code")
  otherRepo = join(state.dir, "other-code")
  mkdirSync(workspace)
  writeFileSync(join(state.dir, "harness-board-projects.json"), "{}")
  for (const root of [repo, otherRepo]) execFileSync("git", ["init", "--quiet", root])
  await initializeDatabase()
  registerTaskCommitBindingHandlers(
    {
      handle: (channel: string, handler: Handler) => handlers.set(channel, handler)
    } as unknown as IpcMain,
    (entry) => entry.sender === (sender as unknown),
    notifyChanged
  )
})

afterAll(async () => {
  await closeDatabase()
  rmSync(state.dir, { recursive: true, force: true })
})

describe("task-local commit authorization", { timeout: 30_000 }, () => {
  it("requires the trusted desktop frame to open an editor", async () => {
    await expect(
      handlers.get("taskCommitBinding:open")!({ sender: { id: 2 } }, "A")
    ).rejects.toThrow("桌面任务窗口")
  })

  it("uses the legacy card only as a suggestion and accepts only checkouts offered to this editor", async () => {
    createThread("A", projectMetadata(workspace))
    createThread("B", projectMetadata(workspace))
    const edit = await invoke("open", "A")
    expect(edit.cardNumber).toBe("CACHED-1")
    expect(await invoke("read", "A")).toBeNull()
    await expect(invoke("save", edit.token, "K-1", [repo])).rejects.toThrow("显示的仓库")
    state.pick = [repo, otherRepo]
    expect(await invoke("choose", edit.token)).toEqual(state.pick)
    writeFileSync(join(repo, "existing.txt"), "user change")
    const binding = await invoke("save", edit.token, "K-1", [repo, otherRepo])
    expect(notifyChanged).toHaveBeenCalledWith("A")
    expect(await readTaskCommitBinding("A")).toMatchObject({
      ...binding,
      dirtyAtSelection: { [repo]: ["existing.txt"], [otherRepo]: [] }
    })
    expect(await invoke("read", "B")).toBeNull()
    const next = await invoke("open", "A")
    const replacement = await invoke("save", next.token, "K-2", [otherRepo])
    expect(replacement.version).not.toBe(binding.version)
    const revoke = await invoke("open", "A")
    await invoke("revoke", revoke.token)
    expect(await invoke("read", "A")).toBeNull()
    await expect(invoke("save", next.token, "K-1", [repo])).rejects.toThrow("过期")
  })

  it("requires a repository choice when a project workspace contains sibling checkouts", async () => {
    createThread("siblings", projectMetadata(state.dir))
    const draft = await invoke("open", "siblings")
    expect(new Set(draft.repositories)).toEqual(new Set([repo, otherRepo]))
    expect(draft.selected).toEqual([])
  })

  it("lets a local conversation edit and revoke its own checkout without a project registry", async () => {
    const threadId = "ordinary-chat"
    const other = "second-ordinary-chat"
    createThread(threadId, { workspacePath: workspace })
    createThread(other, { workspacePath: workspace })
    const registry = join(state.dir, "harness-board-projects.json")
    renameSync(registry, registry + ".offline")
    try {
      const editor = await invoke("open", threadId)
      state.pick = [repo]
      await invoke("choose", editor.token)
      const first = await invoke("save", editor.token, "CHAT-1", [repo])
      expect(await invoke("read", threadId)).toEqual(first)
      expect(readCurrentTaskCommitBinding(threadId)?.version).toBe(first.version)
      expect(await invoke("read", other)).toBeNull()
      const update = await invoke("open", threadId)
      const next = await invoke("save", update.token, "CHAT-2", [repo])
      expect(next.version).not.toBe(first.version)
      const revoke = await invoke("open", threadId)
      expect(revoke.cardNumber).toBe("CHAT-2")
      await invoke("revoke", revoke.token)
      expect(await invoke("read", threadId)).toBeNull()
    } finally {
      renameSync(registry + ".offline", registry)
    }
  })

  it.each([
    ["bot", { botId: "bot" }],
    ["bot-project", { botId: "bot", harnessFeature: { projectId: "p", slug: "f" } }],
    ["scheduler", { scheduledTaskId: "task" }],
    ["remote", { targetKind: "inbox", imDeliveryContext: {} }],
    ["heartbeat", {}],
    ["btw-00000000-0000-0000-0000-000000000001-00000000-0000-0000-0000-000000000002", {}],
    ["task__wf_child", {}],
    ["broken-feature", { harnessFeature: {} }]
  ] as const)("rejects %s without creating authorization records", async (threadId, metadata) => {
    createThread(threadId, { workspacePath: workspace, ...metadata })
    await expect(invoke("open", threadId)).rejects.toThrow()
    expect(await invoke("read", threadId)).toBeNull()
    expect(
      getDb().exec("SELECT 1 FROM task_commit_bindings WHERE thread_id = ?", [threadId])[0].values
    ).toHaveLength(0)
  })

  it("expires the local conversation's grant and open editor when linked to Bot work", async () => {
    const threadId = "linked-chat"
    createThread(threadId, { workspacePath: workspace })
    const editor = await invoke("open", threadId)
    state.pick = [repo]
    await invoke("choose", editor.token)
    await invoke("save", editor.token, "CHAT-3", [repo])
    const stale = await invoke("open", threadId)
    updateThread(threadId, { metadata: JSON.stringify({ workspacePath: workspace, botId: "bot" }) })
    expect(readCurrentTaskCommitBinding(threadId)).toBeNull()
    await expect(invoke("save", stale.token, "CHAT-4", [repo])).rejects.toThrow("已更改")
    updateThread(threadId, { metadata: JSON.stringify({ workspacePath: workspace }) })
    expect(await invoke("read", threadId)).toBeNull()
  })

  it("expires a project session binding and its editor on reassignment, even after switching back", async () => {
    const threadId = "reassigned"
    createThread(threadId, projectMetadata(workspace))
    const editor = await invoke("open", threadId)
    state.pick = [repo]
    await invoke("choose", editor.token)
    await invoke("save", editor.token, "PROJECT-1", [repo])
    const stale = await invoke("open", threadId)
    const otherSession = { ...projectSession, projectId: "other" }
    updateThread(threadId, {
      metadata: JSON.stringify({ workspacePath: workspace, harnessProjectSession: otherSession })
    })
    updateThread(threadId, { metadata: JSON.stringify(projectMetadata(workspace)) })
    expect(await invoke("read", threadId)).toBeNull()
    await expect(invoke("save", stale.token, "PROJECT-1", [repo])).rejects.toThrow("已更改")
  })

  it.each(["archive", "delete"])(
    "revokes only the affected project's grants and draft on %s",
    async (operation) => {
      const projectId = `project-${operation}`
      const rootTask = `${projectId}-root`
      const feature = `${projectId}-feature`
      const draft = `${projectId}-draft`
      const other = `${projectId}-other`
      const metadata = {
        workspacePath: workspace,
        harnessProjectSession: { ...projectSession, projectId }
      }
      createThread(rootTask, metadata)
      createThread(draft, metadata)
      createThread(feature, { workspacePath: workspace, harnessFeature: { projectId, slug: "f" } })
      createThread(other, projectMetadata(workspace))
      state.pick = [repo]
      for (const id of [rootTask, feature, other]) {
        const edit = await invoke("open", id)
        await invoke("choose", edit.token)
        await invoke("save", edit.token, "CARD-1", [repo])
      }
      const open = await invoke("open", draft)
      await invoke("choose", open.token)
      const registry = join(state.dir, "harness-board-projects.json")
      state.inactive.add(projectId)
      writeFileSync(registry, JSON.stringify([projectId]))
      expect(readCurrentTaskCommitBinding(rootTask)).toBeNull()
      if (operation === "archive") harnessProjectInactive(projectId)
      else harnessProjectDeleted(projectId)
      for (const id of [rootTask, feature, draft]) {
        expect(notifyChanged).toHaveBeenCalledWith(id)
        expect(await invoke("read", id)).toBeNull()
      }
      await expect(invoke("open", rootTask)).rejects.toThrow("项目已归档或删除")
      state.inactive.delete(projectId)
      writeFileSync(registry, "{}")
      await expect(invoke("save", open.token, "CARD-1", [repo])).rejects.toThrow("过期")
      expect(await invoke("open", rootTask)).toMatchObject({ active: false })
      expect(await invoke("read", feature)).toBeNull()
      expect(await invoke("read", other)).toMatchObject({
        cardNumber: "CARD-1",
        repositoryPaths: [repo]
      })
    }
  )

  it("retains a repository-only authorization and never fills an explicitly empty card from cache", async () => {
    createThread("no-card", projectMetadata(workspace))
    const edit = await invoke("open", "no-card")
    expect(edit.cardNumber).toBe("CACHED-1")
    state.pick = [repo]
    await invoke("choose", edit.token)
    await expect(invoke("save", edit.token, "K 1", [repo])).rejects.toThrow("有效的任务卡号")
    const previous = await invoke("save", edit.token, "K-1", [repo])
    const clear = await invoke("open", "no-card")
    const saved = await invoke("save", clear.token, "  ", [repo])
    expect(saved.version).not.toBe(previous.version)
    expect(await invoke("read", "no-card")).toMatchObject({
      cardNumber: "",
      repositoryPaths: [repo]
    })
    const reopened = await invoke("open", "no-card")
    expect(reopened).toMatchObject({ active: true, cardNumber: "", selected: [repo] })
    await invoke("revoke", reopened.token)
    expect(await invoke("read", "no-card")).toBeNull()
  })

  it("authorizes a nested session directory and keeps its repository root outside the scope", async () => {
    const scope = join(repo, "nested-session")
    mkdirSync(scope)
    createThread("nested-session", projectMetadata(scope))
    const editor = await invoke("open", "nested-session")
    expect(editor.repositories).toEqual([scope])
    state.pick = [repo]
    await expect(invoke("choose", editor.token)).rejects.toThrow("保留会话子目录")
    await invoke("save", editor.token, "CARD-SUB", [scope])
    expect(await readTaskCommitBinding("nested-session")).toMatchObject({
      repositoryPaths: [scope],
      checkoutRoots: { [scope]: repo }
    })
  })

  it("revokes on workspace A→B→A and thread ID reuse, including previously opened editors", async () => {
    const id = "recreated"
    createThread(id, projectMetadata(workspace))
    const open = await invoke("open", id)
    state.pick = [repo]
    await invoke("choose", open.token)
    await invoke("save", open.token, "K-3", [repo])
    const stale = await invoke("open", id)
    updateThread(id, { metadata: JSON.stringify(projectMetadata(otherRepo)) })
    updateThread(id, { metadata: JSON.stringify(projectMetadata(workspace)) })
    expect(await invoke("read", id)).toBeNull()
    await expect(invoke("save", stale.token, "K-3", [repo])).rejects.toThrow("已更改")
    const beforeRecreate = await invoke("open", id)
    await invoke("choose", beforeRecreate.token)
    deleteThread(id)
    createThread(id, projectMetadata(workspace))
    await expect(invoke("save", beforeRecreate.token, "K-3", [repo])).rejects.toThrow("已更改")
  })

  it("invalidates a project mapping on removal even if it is subsequently re-added", async () => {
    const projectId = "mapping-project"
    const unit = { deployUnitIdMapping: "U1", deployUnitId: "unit", localRepoPath: repo }
    state.mappings = [unit]
    writeFileSync(join(state.dir, "harness-board-features.v2.json"), "{}")
    createThread("feature", {
      workspacePath: workspace,
      harnessFeature: { projectId, slug: "f" }
    })
    const edit = await invoke("open", "feature")
    expect(edit.repositories).toEqual([repo])
    await invoke("save", edit.token, "", [repo])
    expect(await invoke("read", "feature")).toMatchObject({
      cardNumber: "",
      repositoryPaths: [repo]
    })
    state.mappings = []
    publishFeatureRepositoryMappings(projectId, "f", [])
    state.mappings = [unit]
    publishFeatureRepositoryMappings(projectId, "f", [unit])
    expect(await invoke("read", "feature")).toBeNull()
    const restored = await invoke("open", "feature")
    await invoke("save", restored.token, "K-4", [repo])
    harnessProjectDeleted(projectId)
    expect(await invoke("read", "feature")).toBeNull()
  })

  it("offers the current workspace Git root, blocks isolated escapes, detects replacement at the same path", async () => {
    createThread("worktree", { ...projectMetadata(otherRepo), isWorktree: true })
    const edit = await invoke("open", "worktree")
    expect(edit.repositories).toEqual([otherRepo])
    state.pick = [repo]
    await expect(invoke("choose", edit.token)).rejects.toThrow("独立工作树")
    await invoke("save", edit.token, "K-5", [otherRepo])
    renameSync(join(otherRepo, ".git"), join(otherRepo, "old.git"))
    execFileSync("git", ["init", "--quiet", otherRepo])
    expect(await invoke("read", "worktree")).toBeNull()
  })
})

// Published schema before/after e3c74b6b0. Keep these fixtures independent of
// the migration; SQLite stores the trigger body (including its whitespace).
function historicalTrigger(projectScope: boolean): string {
  const fields = ["isWorktree", "harnessFeature.projectId", "harnessFeature.slug"]
  if (projectScope)
    fields.push(
      "harnessProjectSession.projectId",
      "harnessProjectSession.kind",
      "botId",
      "botWorkId"
    )
  return `CREATE TRIGGER IF NOT EXISTS invalidate_task_commit_workspace AFTER UPDATE OF metadata ON threads
    WHEN EXISTS (SELECT 1 FROM task_commit_bindings WHERE thread_id = NEW.thread_id)
    BEGIN
      DELETE FROM task_commit_bindings WHERE thread_id = NEW.thread_id AND (
        workspace IS NOT json_extract(CASE WHEN json_valid(NEW.metadata) THEN NEW.metadata END, '$.workspacePath')
${fields
  .map(
    (
      field
    ) => `        OR json_extract(CASE WHEN json_valid(OLD.metadata) THEN OLD.metadata END, '$.${field}')
          IS NOT json_extract(CASE WHEN json_valid(NEW.metadata) THEN NEW.metadata END, '$.${field}')`
  )
  .join("\n")}
      );
    END;`
}

describe("persisted task commit grants on upgrade", { timeout: 30_000 }, () => {
  const migration = "task-commit-binding-scope-v2"

  function installPriorSchema(trigger?: string) {
    const db = getDb()
    db.run("DELETE FROM db_schema_migrations WHERE migration_id = ?", [migration])
    db.run("DROP TRIGGER invalidate_task_commit_workspace")
    if (trigger) db.run(trigger)
  }

  it.each(["legacy", "current", "missing", "unknown"] as const)(
    "upgrades a %s database through startup, binding IPC and target validation",
    async (schema) => {
      const id = `upgrade-${schema}`
      createThread(id, projectMetadata(workspace))
      const editor = await invoke("open", id)
      state.pick = [repo]
      await invoke("choose", editor.token)
      const binding = await invoke("save", editor.token, "UP-1", [repo])
      createThread(id + "-draft", { workspacePath: workspace })
      await invoke("open", id + "-draft")
      const stale = await invoke("open", id)
      await invoke("choose", stale.token)
      const db = getDb()
      db.run("INSERT INTO task_commit_edits(thread_id, version, path, before_hash, after_hash) VALUES (?, ?, 'file', NULL, NULL)", [
        id,
        binding.version
      ])
      db.run(
        "INSERT INTO task_commit_receipts(thread_id, call_id, digest) VALUES (?, 'call', 'digest')",
        [id]
      )
      db.run("INSERT INTO task_commit_pending_indexes VALUES (?, ?, 'sha', 'branch', 'recovery')", [
        id,
        id
      ])

      const current = historicalTrigger(true)
      const variants = {
        legacy: historicalTrigger(false),
        current,
        missing: undefined,
        unknown: current.replaceAll("$.botId", "$.BotId")
      }
      installPriorSchema(variants[schema])
      await closeDatabase()
      await initializeDatabase()
      for (const table of [
        "task_commit_edits",
        "task_commit_receipts",
        "task_commit_pending_indexes"
      ]) {
        expect(getDb().exec(`SELECT 1 FROM ${table} WHERE thread_id=?`, [id])[0].values).toEqual([
          [1]
        ])
      }
      let active = binding
      if (schema === "current") {
        expect(await invoke("read", id)).toMatchObject(binding)
      } else {
        expect(await invoke("read", id)).toBeNull()
        expect(
          getDb().exec("SELECT 1 FROM task_commit_bindings WHERE thread_id=?", [id + "-draft"])[0]
            .values
        ).toEqual([])
        await expect(invoke("save", stale.token, "UP-2", [repo])).rejects.toThrow()
        expect(await resolveTaskCommitTarget(id, workspace, repo, binding.version)).toHaveProperty(
          "error"
        )
        const publication = await withTaskCommitCall(id, "stale-publication", () =>
          tryTaskBoundCommit({
            threadId: id,
            binding,
            target: repo,
            files: ["file"],
            suggestion: "test"
          })
        )
        expect(publication.status).toBe("failed")
        const fresh = await invoke("open", id)
        await invoke("choose", fresh.token)
        active = await invoke("save", fresh.token, "UP-2", [repo])
        expect(active.version).not.toBe(binding.version)
      }
      await closeDatabase()
      await initializeDatabase()
      expect(await resolveTaskCommitTarget(id, workspace, repo, active.version)).toMatchObject({
        external: true,
        worktreePath: repo
      })
      updateThread(id, {
        metadata: JSON.stringify({ ...projectMetadata(workspace), botWorkId: "work" })
      })
      updateThread(id, { metadata: JSON.stringify(projectMetadata(workspace)) })
      expect(await invoke("read", id)).toBeNull()
    }
  )

  it("rolls back revocation and trigger replacement together and retries initialization", async () => {
    createThread("retry-upgrade", { workspacePath: workspace })
    await invoke("open", "retry-upgrade")
    installPriorSchema(historicalTrigger(false))
    getDb().run(`CREATE TRIGGER fail_scope_upgrade BEFORE INSERT ON db_schema_migrations
      WHEN NEW.migration_id = '${migration}' BEGIN SELECT RAISE(ABORT, 'upgrade fixture'); END`)
    await closeDatabase()
    const disk = new DatabaseSync(join(state.dir, "threads.sqlite"))
    try {
      // Pin a real WAL snapshot while startup writes schema pages. Failed startup
      // must still report the migration fault and allow the next open to retry.
      disk.exec("BEGIN")
      disk.prepare("SELECT sql FROM sqlite_schema LIMIT 1").get()
      await expect(initializeDatabase()).rejects.toThrow("upgrade fixture")
      expect(() => getDb()).toThrow("not initialized")
      disk.exec("COMMIT")
      expect(
        disk
          .prepare("SELECT sql FROM sqlite_schema WHERE name='invalidate_task_commit_workspace'")
          .get()?.sql
      ).not.toContain("botWorkId")
      expect(
        disk.prepare("SELECT 1 FROM task_commit_bindings WHERE thread_id='retry-upgrade'").get()
      ).toBeDefined()
      expect(
        disk.prepare("SELECT 1 FROM db_schema_migrations WHERE migration_id=?").get(migration)
      ).toBeUndefined()
      disk.exec("DROP TRIGGER fail_scope_upgrade")
    } finally {
      disk.close()
    }
    await initializeDatabase()
    expect(
      getDb().exec("SELECT 1 FROM task_commit_bindings WHERE thread_id='retry-upgrade'")[0].values
    ).toEqual([])
  })
})


it("keeps same-ID design authorization, receipts and edits independent of a chat thread", async () => {
  const id = "shared-commit-id"
  const subject = { kind: "design", id } as const
  createThread(id, { workspacePath: workspace })
  const store = new DesignSessionStore(getDb())
  store.save({ id, seq: 0, meta: { id, title: id, createdAt: 1, updatedAt: 1 },
    state: createDesignState(), workspacePath: workspace, activeRunId: null, lastSeenSeq: 0 }, [])
  const authorize = async (target: string | typeof subject, card: string) => {
    const editor = await invoke("open", target)
    state.pick = [repo]
    await invoke("choose", editor.token)
    return invoke("save", editor.token, card, [repo])
  }
  const chat = await authorize(id, "CHAT-1")
  await authorize(subject, "DESIGN-1")
  const db = getDb()
  for (const kind of ["design", "thread"]) {
    db.run("INSERT INTO task_commit_receipts(subject_kind,thread_id,call_id,digest) VALUES (?,?,?,?)",
      [kind, id, "same-call", kind])
    db.run("INSERT INTO task_commit_edits(subject_kind,thread_id,version,path) VALUES (?,?,?,?)",
      [kind, id, "same-version", "same-path"])
  }
  const moved = store.get(id)!
  moved.workspacePath = otherRepo
  db.run(`CREATE TEMP TRIGGER fail_design_scope_update BEFORE DELETE ON task_commit_edits
    WHEN OLD.subject_kind = 'design' BEGIN SELECT RAISE(ABORT, 'test rollback'); END;`)
  expect(() => store.save(moved, [])).toThrow("test rollback")
  expect(await invoke("read", subject)).toMatchObject({ cardNumber: "DESIGN-1" })
  expect(store.get(id)?.workspaceRevision).toBe(0)
  db.run("DROP TRIGGER fail_design_scope_update")
  store.save(moved, [])
  expect(store.get(id)?.workspaceRevision).toBe(1)
  expect(await invoke("read", subject)).toBeNull()
  expect(await invoke("read", id)).toMatchObject(chat)
  for (const table of ["task_commit_receipts", "task_commit_edits"]) {
    expect(db.exec(`SELECT subject_kind FROM ${table} WHERE thread_id=?`, [id])[0].values).toEqual([["thread"]])
  }
  store.remove(id)
  expect(await invoke("read", id)).toMatchObject(chat)
})
