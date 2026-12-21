import { execFileSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { ipcMain } from "electron"
import {
  createThread,
  getThreadCore,
  closeDatabase,
  initializeDatabase,
  deleteThread,
  getDb
} from "../db"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "../bots/store"
import { botTraceForTask } from "../bots/trace-attribution"
import { setWorkConversationLookup } from "../bots/conversation-link-authority"
import {
  createBotWorkGitRecorder,
  setBotWorkGitListener
} from "../services/bot-work-git-repositories"
import { beginTaskCommitBindingEdit } from "../services/task-commit-binding"
import { scheduleAutoInstallGitHooksForPath } from "../services/git-hook-service"
import { registerModelHandlers, resolveAuthorizedGitPanelWrite } from "./models"
import { LocalSandbox } from "../agent/local-sandbox"
import { TraceCollector } from "../agent/trace/collector"
import { HttpEventReporter, setEventReporter, type CoworkEvent } from "../services/event-reporter"
import {
  clearAdoptionContext,
  initializeAdoptionTracker,
  flushAdoptionEventOutbox,
  shutdownAdoptionTrackerAfterWrites,
  waitForAdoptionRecordGenIdleForTest,
  measureForCommit,
  captureStagedSnapshotsForCommit,
  recordGen,
  setAdoptionContext
} from "../services/adoption-tracker"

type Handler = (event: unknown, payload: unknown) => Promise<unknown>
const fixture = await vi.hoisted(async () => {
  const fs = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "bot-work-git-")))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", dir)
  return { dir, handlers: new Map<string, Handler>() }
})
vi.mock("electron", () => ({
  app: { getPath: () => fixture.dir, getVersion: () => "test", getName: () => "test" },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  safeStorage: {},
  ipcMain: {
    handle: (name: string, handler: Handler) => fixture.handlers.set(name, handler),
    on: vi.fn()
  }
}))
vi.mock("../storage", async (load) => ({
  ...(await load<typeof import("../storage")>()),
  getOpenworkDir: () => fixture.dir,
  getDbPath: () => join(fixture.dir, "threads.sqlite"),
  getUserInfo: () => null
}))
vi.mock("../thread-metadata-hydration/client", async (load) => ({
  ...(await load<typeof import("../thread-metadata-hydration/client")>()),
  readThreadGitContextInWorker: async (id: string) => ({
    metadata: JSON.parse(getThreadCore(id)!.metadata!)
  })
}))

const root = fixture.dir
const workspace = join(root, "task")
const botDb = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
const store = new BotStore(botDb)
const bot = store.create({ name: "Fixture", instructions: "", color: "#112233", modelRef: null })
const sender = Object.assign(new EventEmitter(), { id: 1 })
const events: CoworkEvent[] = []
function git(dir: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim()
}
function checkout(name: string) {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  git(path, "init", "-q", "-b", "main")
  git(path, "config", "user.name", "fixture")
  git(path, "config", "user.email", "fixture@example.invalid")
  writeFileSync(join(path, "file.properties"), "timeout=123\n")
  git(path, "add", "-A")
  git(path, "commit", "-qm", "seed")
  return path
}
function task(operationId: string, workspacePath = workspace) {
  const { work, task } = store.createWork({
    botId: bot.id,
    operationId,
    title: operationId,
    goal: "review"
  })
  const threadId = work.threadId
  createThread(threadId, {
    workspacePath,
    botHostId: "local",
    botId: bot.id,
    botWorkId: work.id,
    botAudienceKey: "desktop"
  })
  const record = createBotWorkGitRecorder(threadId, workspacePath, work.id)!
  const invoke = (name: string, path?: string, trusted = true) =>
    fixture.handlers.get("workspace:" + name)!(
      { sender: trusted ? sender : Object.assign(new EventEmitter(), { id: 2 }) },
      {
        threadId,
        filePath: "file.properties",
        options: { worktreePath: path, panelRepository: true, botWorkRepository: true }
      }
    )
  return { work, task, record, invoke, threadId }
}
beforeAll(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null")
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1")
  mkdirSync(workspace)
  await initializeDatabase()
  setWorkConversationLookup((id) => store.conversations.forThread(id))
  registerModelHandlers(
    ipcMain,
    () => null,
    (e) => e.sender.id === sender.id
  )
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("http://127.0.0.1/api/traces/events")
    expect(init.method).toBe("POST")
    events.push(JSON.parse(String(init.body)))
    return new Response(null, { status: 200 })
  })
  setEventReporter(new HttpEventReporter("http://127.0.0.1"))
  expect(await initializeAdoptionTracker()).toBe(true)
})
afterAll(async () => {
  setWorkConversationLookup(undefined)
  setBotWorkGitListener(undefined)
  await shutdownAdoptionTrackerAfterWrites()
  await closeDatabase()
  botDb.close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it("finds actual checkouts, including config-only changes, and restores only scoped read access", async () => {
  const a = task("first"),
    b = task("other")
  const repo = checkout("external/a")
  const second = checkout("external/b")
  const file = join(repo, "file.properties")
  const box = new LocalSandbox({
    rootDir: workspace,
    runId: a.threadId,
    windowsSandbox: "none",
    onFileMutation: (path) => scheduleAutoInstallGitHooksForPath(workspace, path, a.record)
  })
  await box.read(file)
  expect((await box.edit(file, "123", "456")).error).toBeFalsy()
  await vi.waitFor(async () => expect(await a.invoke("listGitPanelRepositories")).toHaveLength(1), {
    timeout: 5000
  })
  await waitForAdoptionRecordGenIdleForTest()
  await flushAdoptionEventOutbox()
  expect(events.filter((e) => e.eventName === "code_gen")).toHaveLength(0)
  await a.record(second)
  await a.record(repo)
  await closeDatabase()
  await initializeDatabase()
  expect(await a.invoke("listGitPanelRepositories")).toEqual([
    { path: second, source: "bot-work", branch: null },
    { path: repo, source: "bot-work", branch: null }
  ])
  expect(await b.invoke("listGitPanelRepositories")).toEqual([])
  expect(await a.invoke("getGitPanelMeta", repo)).toMatchObject({
    success: true,
    worktreeBranch: "main"
  })
  expect(await a.invoke("getGitPanelDiffs", repo)).toMatchObject({
    success: true,
    files: [{ path: "file.properties" }]
  })
  expect(await a.invoke("getGitPanelFileDiff", repo)).toMatchObject({
    success: true,
    file: { diff: expect.stringContaining("timeout=456") }
  })
  expect(await a.invoke("getGitPanelDiffs", second)).toMatchObject({ success: true, files: [] })
  expect(await b.invoke("getGitPanelDiffs", repo)).toMatchObject({ success: false })
  expect(await a.invoke("getGitPanelMeta", repo, false)).toMatchObject({ success: false })
  await expect(beginTaskCommitBindingEdit(a.threadId)).rejects.toThrow()
  await expect(
    resolveAuthorizedGitPanelWrite(a.threadId, { worktreePath: repo, panelRepository: true }, true)
  ).rejects.toThrow()
  expect(getThreadCore(a.threadId)!.metadata).toContain(workspace)
  renameSync(second, second + "-moved")
  checkout("external/b")
  expect(await a.invoke("getGitPanelMeta", second)).toMatchObject({ success: false })
  expect(await a.invoke("listGitPanelRepositories")).toHaveLength(1)
  setWorkConversationLookup(undefined)
  try {
    expect(await a.invoke("getGitPanelDiffs", repo)).toMatchObject({ success: false })
    deleteThread(a.threadId)
    expect(
      getDb().exec("SELECT root FROM bot_work_git_roots WHERE thread_id=?", [a.threadId])[0].values
    ).toHaveLength(0)
  } finally {
    setWorkConversationLookup((id) => store.conversations.forThread(id))
  }
}, 20000)

it("deduplicates a workspace checkout, keeps a separate worktree, and never widens a subdirectory", async () => {
  const parent = checkout("parent")
  const linked = join(root, "linked")
  git(parent, "worktree", "add", "-q", "-b", "feature", linked)
  const folder = join(parent, "module")
  mkdirSync(folder)
  const nested = task("nested", folder)
  await nested.record(parent)
  expect(await nested.invoke("getGitPanelDiffs", parent)).toMatchObject({ success: false })
  const mixed = task("workspace", parent)
  await mixed.record(parent)
  await mixed.record(linked)
  expect(await mixed.invoke("listGitPanelRepositories")).toEqual([
    { path: parent, source: "workspace", branch: "main" },
    { path: linked, source: "bot-work", branch: null }
  ])
  expect(await mixed.invoke("getGitPanelMeta", linked)).toMatchObject({
    success: true,
    worktreeBranch: "feature"
  })
  expect(await mixed.invoke("getGitPanelFileDiff", parent)).toMatchObject({ success: false })
}, 15000)

it("coalesces a burst of sibling edits while notifying both tasks sharing the directory", async () => {
  const repo = checkout("batch")
  const first = vi.fn(task("batch-a").record)
  const second = vi.fn(task("batch-b").record)
  for (let i = 0; i < 200; i++) {
    const file = join(repo, "edit-" + i + ".java")
    writeFileSync(file, "class Sample {}\n")
    scheduleAutoInstallGitHooksForPath(workspace, file, i % 2 === 0 ? first : second)
  }
  await vi.waitFor(() => expect(second).toHaveBeenCalledWith(repo), { timeout: 5000 })
  await Promise.all([first.mock.results[0].value, second.mock.results[0].value])
  expect(first).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledTimes(1)
  expect(
    getDb().exec("SELECT thread_id FROM bot_work_git_roots WHERE root=?", [repo])[0].values
  ).toHaveLength(2)
})

it("preserves Bot + project attribution across a tracker restart", async () => {
  const { threadId, task: run, work } = task("adoption")
  const repo = checkout("code")
  const file = join(repo, "Sample.java")
  const botTrace = botTraceForTask(run)
  expect(botTrace.botWorkId).toEqual(work.id)
  events.length = 0
  const box = new LocalSandbox({ rootDir: workspace, runId: threadId, windowsSandbox: "none" })
  const trace = new TraceCollector(threadId, "test", "model", {
    botTrace,
    harnessFeature: { projectId: "demo-project", slug: "first-feature" }
  })
  expect((await box.write(file, "class Sample {}\n")).error).toBeFalsy()
  expect((await box.write(join(repo, "SampleTest.java"), "class SampleTest {}\n")).error).toBeFalsy()
  clearAdoptionContext(threadId, trace.getTraceId())
  await waitForAdoptionRecordGenIdleForTest()
  await flushAdoptionEventOutbox()
  await shutdownAdoptionTrackerAfterWrites()
  expect(await initializeAdoptionTracker()).toBe(true)
  git(repo, "add", "-A")
  const at = Date.now()
  const snapshots = await captureStagedSnapshotsForCommit(repo)
  git(repo, "commit", "-qm", "app work")
  const sha = git(repo, "rev-parse", "HEAD")
  expect(await measureForCommit(snapshots, sha, at, repo)).toBe(true)
  await flushAdoptionEventOutbox()
  for (const name of ["code_gen", "code_test_gen", "code_adopt", "code_commit_file"]) {
    const matching = events.filter((e) => e.eventName === name)
    expect(matching).toHaveLength(1)
    expect(matching[0].properties).toMatchObject(botTrace)
    if (name !== "code_commit_file")
      expect(matching[0].properties).toMatchObject({
        threadId,
        traceId: trace.getTraceId(),
        harnessProjectId: "demo-project",
        harnessFeatureSlug: "first-feature"
      })
  }
}, 20000)

it("keeps generation credit separate when Bots and ordinary sessions contribute to the same commit", async () => {
  const repo = checkout("mixed")
  const a = task("work-a"),
    b = task("work-b")
  const first = { ...botTraceForTask(a.task), botParentTaskId: "parent" }
  const second = botTraceForTask(b.task)
  events.length = 0
  for (const [fileName, other] of [
    ["TwoTasks.java", second],
    ["TwoBots.java", { ...second, botId: "another" }],
    ["Mixed.java", undefined]
  ] as const) {
    const filePath = join(repo, fileName)
    const lines = ["class One {}\n", "class Two {}\n"]
    writeFileSync(filePath, lines.join(""))
    for (const [i, botTrace] of [first, other].entries()) {
      const threadId = i === 0 ? a.threadId : other ? b.threadId : "ordinary"
      setAdoptionContext(threadId, { botTrace })
      recordGen({
        threadId,
        filePath,
        tool: "edit_file",
        generatedContent: lines[i],
        workspacePath: repo
      })
      clearAdoptionContext(threadId)
    }
  }
  await waitForAdoptionRecordGenIdleForTest()
  git(repo, "add", "-A")
  const at = Date.now()
  const snapshots = await captureStagedSnapshotsForCommit(repo)
  git(repo, "commit", "-qm", "mixed changes")
  expect(await measureForCommit(snapshots, git(repo, "rev-parse", "HEAD"), at, repo)).toBe(true)
  await flushAdoptionEventOutbox()
  const adoptions = events.filter((e) => e.eventName === "code_adopt")
  expect(adoptions).toHaveLength(6)
  const firstEvents = adoptions.filter((e) => e.properties?.threadId === a.threadId)
  expect(firstEvents).toHaveLength(3)
  for (const event of firstEvents) expect(event.properties).toMatchObject(first)
  const ordinary = adoptions.find((e) => e.properties?.threadId === "ordinary")
  expect(ordinary?.properties).not.toHaveProperty("botId")
  expect(adoptions.some((e) => e.properties?.botId === "another")).toBe(true)
  const files = events.filter((e) => e.eventName === "code_commit_file")
  expect(files).toHaveLength(3)
  for (const { properties } of files) {
    expect(properties?.botWorkId).toBeUndefined()
    expect(properties?.botTaskId).toBeUndefined()
    expect(properties?.botId).toBe(properties?.filePath === "TwoTasks.java" ? bot.id : undefined)
  }
}, 20000)
