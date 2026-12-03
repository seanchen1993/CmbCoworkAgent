import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
