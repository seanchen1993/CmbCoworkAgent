import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import {
  createThread,
  getDb,
  setThreadChatProject,
  updateThread,
  getThreadCore,
  initializeDatabase,
  closeDatabase
} from "./index"
import { saveWorkspaceProject, saveChatBinding, workspaceProject } from "./chat-project"
import { openNativeSqliteDatabase } from "./native-sqlite-adapter"
import {
  startChatProjectReporter,
  stopChatProjectReporter,
  notifyChatProjectEdit
} from "../services/chat-project-reporter"
import { getEventReporter } from "../services/event-reporter"
const config = vi.hoisted(() => ({ path: "" }))
vi.mock("../storage", () => ({
  getDbPath: () => config.path,
  getUserInfo: () => ({ sapId: "original" }),
  getMemorySessionOptInMigrationState: () => ({ migrated: true })
}))
vi.mock("../services/event-reporter", () => ({
  buildEvent: vi.fn((eventName, eventCategory, properties) => ({
    eventName,
    eventCategory,
    properties,
    sapId: "new-login",
    userName: "New user",
    ystId: "new-org"
  })),
  getEventReporter: vi.fn()
}))
const root = mkdtempSync(join(tmpdir(), "chat-project-test-"))
beforeAll(async () => {
  config.path = join(root, "threads.sqlite")
  const legacy = openNativeSqliteDatabase(config.path).database
  legacy.run(
    "CREATE TABLE workspace_project_defaults (path TEXT PRIMARY KEY, code TEXT NOT NULL, lean INTEGER NOT NULL)"
  )
  legacy.run("INSERT INTO workspace_project_defaults VALUES ('/old','P001',1)")
  legacy.close()
  await initializeDatabase()
})
afterAll(async () => {
  stopChatProjectReporter()
  await closeDatabase()
  rmSync(root, { recursive: true, force: true })
})

it("copies directory defaults once, isolates overrides, and keeps the pending historical mapping across restart", async () => {
  const a = { code: "临时A", name: "自定义名称", fromLean: false },
    b = { code: "P002", name: "精益项目名称", fromLean: true }
  const path = "/code/team"
  const create = (id: string, extra = {}) =>
    createThread(
      id,
      { workspacePath: path, ...extra },
      { newDurableTranscript: true, inheritWorkspaceProject: true }
    )
  const projectOf = (id: string) => JSON.parse(getThreadCore(id)!.metadata!).chatProject
  const db = getDb()
  expect(workspaceProject(db, "/old")).toEqual({ code: "P001", fromLean: true })
  saveWorkspaceProject(db, path, a)
  create("one")
  create("two")
  saveWorkspaceProject(db, path + "/", b)
  create("three")
  expect([projectOf("one"), projectOf("two"), projectOf("three")]).toEqual([a, a, b])
  setThreadChatProject("one", b)
  updateThread("one", { metadata: JSON.stringify({ workspacePath: path, chatProject: a }) })
  expect(projectOf("one")).toEqual(b)
  setThreadChatProject("two", null)
  saveChatBinding(db, "one", "chat", null, true)
  create("feature", { harnessFeature: { projectId: "h", slug: "f" } })
  expect(() => setThreadChatProject("feature", a)).toThrow("仅普通会话")
  expect(projectOf("feature")).toBeUndefined()
  saveWorkspaceProject(db, path, null)
  create("four")
  expect(projectOf("four")).toBeNull()
  await closeDatabase()
  await initializeDatabase()
  expect([projectOf("one"), projectOf("two"), projectOf("three")]).toEqual([b, null, b])
  expect(
    getDb().exec("SELECT mode,code,lean FROM chat_project_bindings WHERE thread_id='one'")[0].values
  ).toEqual([["chat", "P002", 1]])
})

it("stores the chosen default with the first conversation and rolls both back on failure", () => {
  const path = "/code/onboarding"
  const project = { code: "P006", fromLean: true }
  const options = { inheritWorkspaceProject: true, newWorkspaceProject: project }
  const db = getDb()
  // Force the last write to fail after the workspace and thread inserts succeeded.
  db.run(`CREATE TEMP TRIGGER fail_first_binding BEFORE INSERT ON chat_project_bindings
    WHEN new.thread_id='first' BEGIN SELECT RAISE(ABORT, 'test rollback'); END`)
  try {
    expect(() => createThread("first", { workspacePath: path }, options)).toThrow("test rollback")
    expect(getThreadCore("first")).toBeNull()
    expect(workspaceProject(db, path)).toBeNull()
  } finally {
    db.run("DROP TRIGGER fail_first_binding")
  }
  const first = createThread("first", { workspacePath: path }, options)
  expect(JSON.parse(first.metadata!).chatProject).toEqual(project)
  expect(workspaceProject(db, path)).toEqual(project)
})

const botWork = { botId: "bot", botHostId: "local", botWorkId: "work", botAudienceKey: "desktop" }
const workProject = { code: "PAY", fromLean: true }

it.each([
  ["desktop", {}],
  ["im", { botAudienceKey: "im:group", botMockBindingId: "group", botMockTransport: "im" }]
])("attributes a new %s work thread to its exact workspace and uses the same root for child events", async (kind, channel) => {
  const id = `work-${kind}`
  const workspacePath = `/work/${kind}`
  const metadata = { ...botWork, ...channel, workspacePath }
  const options = { inheritWorkspaceProject: true }
  saveWorkspaceProject(getDb(), workspacePath, workProject)
  const thread = createThread(id, metadata, options)
  expect(JSON.parse(thread.metadata!).chatProject).toEqual(workProject)
  const nested = createThread(id + "-nested", { ...metadata, workspacePath: workspacePath + "/api" }, options)
  expect(JSON.parse(nested.metadata!).chatProject).toBeNull()

  const { buildEvent } = await vi.importActual<typeof import("../services/event-reporter")>("../services/event-reporter")
  const child = { threadId: id + "-child", rootThreadId: id }
  for (const name of ["code_gen", "code_adopt"]) {
    expect(buildEvent(name, "code_adoption", child).properties).toMatchObject({
      generationMode: "chat", projectCode: "PAY"
    })
    expect(buildEvent(name, "code_adoption", { ...child, harnessProjectId: "feature-owner" }).properties)
      .not.toHaveProperty("generationMode")
  }
})

it.each([
  ["feature", { harnessFeature: { projectId: "p", slug: "f" } }, "project"],
  ["project-session", { harnessProjectSession: { projectId: "p", kind: "discussion" } }, "project"],
  ["space-work", { botSpaceId: "space", botAudienceKey: "space:space" }, null],
  ["space-with-desktop-entry", { botSpaceId: "space" }, null],
  ["main-bot", { botWorkId: undefined }, null],
  ["mock", { botAudienceKey: "mock:group", botMockBindingId: "group" }, null]
])("keeps %s out of chat project statistics even in a bound workspace", (kind, extra, mode) => {
  const workspacePath = "/work/exclusions"
  const id = `excluded-${kind}`
  const db = getDb()
  saveWorkspaceProject(db, workspacePath, workProject)
  const row = createThread(id, { ...botWork, ...extra, workspacePath }, { inheritWorkspaceProject: true })
  expect(JSON.parse(row.metadata!)).not.toHaveProperty("chatProject")
  expect(() => setThreadChatProject(id, workProject)).toThrow("仅普通会话")
  expect(db.exec("SELECT mode,code FROM chat_project_bindings WHERE thread_id=?", [id])[0].values)
    .toEqual(mode ? [[mode, null]] : [])
})

it.each([workProject, null])("keeps an existing conversation's project choice when attached to a Bot", (choice) => {
  const workspacePath = "/work/takeover"
  const id = choice ? "linked-override" : "linked-unbound"
  saveWorkspaceProject(getDb(), workspacePath, { code: "OTHER", fromLean: false })
  createThread(id, { workspacePath }, { inheritWorkspaceProject: true })
  setThreadChatProject(id, choice)
  updateThread(id, { metadata: JSON.stringify({ workspacePath, ...botWork, botLocalConversation: true, botWorkOrigin: "existing" }) })
  expect(JSON.parse(getThreadCore(id)!.metadata!).chatProject).toEqual(choice)
  expect(getDb().exec("SELECT mode,code FROM chat_project_bindings WHERE thread_id=?", [id])[0].values)
    .toEqual([["chat", choice?.code ?? null]])
})

it("tags generation and commit events with the current project and shares the lookup across files", async () => {
  const { buildEvent } = await vi.importActual<typeof import("../services/event-reporter")>(
    "../services/event-reporter"
  )
  const id = "root-of-child"
  createThread(id, {}, { inheritWorkspaceProject: true })
  setThreadChatProject(id, { code: "自定义", fromLean: false })
  const emit = (name: string) =>
    buildEvent(name, "code_adoption", { threadId: "child", rootThreadId: id }).properties
  const reads = vi.spyOn(getDb(), "exec")
  try {
    expect(emit("code_gen")).toMatchObject({
      generationMode: "chat",
      projectCode: "自定义",
      projectFromLean: false
    })
    expect(emit("code_adopt")).toMatchObject({ projectCode: "自定义" })
    expect(emit("code_commit_file")).not.toHaveProperty("projectCode")
    expect(
      reads.mock.calls.filter(([sql]) => sql.includes("SELECT sap_id,code,lean"))
    ).toHaveLength(1)
    setThreadChatProject(id, { code: "P004", fromLean: true })
    expect(emit("code_adopt")).toMatchObject({ projectCode: "P004", projectFromLean: true })
    setThreadChatProject(id, null)
    expect(emit("code_gen")).toMatchObject({ generationMode: "chat", projectCode: null })
  } finally {
    reads.mockRestore()
  }
})

it("ignores an old upload acknowledgement, retries offline delivery and retains the owner", async () => {
  const db = getDb()
  const id = "delivery"
  db.run("UPDATE chat_project_bindings SET next_attempt=NULL")
  createThread(id, {}, { newDurableTranscript: true, inheritWorkspaceProject: true })
  let release!: () => void
  const report = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, status: 200 })
        })
    )
    .mockResolvedValueOnce({ ok: false, retryable: true, retryAfterMs: 100 })
    .mockResolvedValue({ ok: true, status: 200 })
  vi.mocked(getEventReporter).mockReturnValue({ report })
  vi.useFakeTimers()
  try {
    startChatProjectReporter()
    await vi.advanceTimersByTimeAsync(1000)
    setThreadChatProject(id, { code: "P003", fromLean: true })
    notifyChatProjectEdit()
    release()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(report).toHaveBeenCalledTimes(2)
    expect(report.mock.calls[1][0].sapId).toBe("original")
    expect(report.mock.calls[0][0].eventId).not.toBe(report.mock.calls[1][0].eventId)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(report).toHaveBeenCalledTimes(3)
    expect(report.mock.calls[2][0].eventId).toBe(report.mock.calls[1][0].eventId)
    expect(report.mock.calls[2][0]).toMatchObject({
      eventName: "chat.project.binding",
      sapId: "original",
      userName: "original",
      properties: {
        rootThreadId: id,
        generationMode: "chat",
        projectCode: "P003",
        projectFromLean: true
      }
    })
    expect(report.mock.calls[2][0]).not.toHaveProperty("ystId")
    expect(
      db.exec("SELECT next_attempt FROM chat_project_bindings WHERE thread_id=?", [id])[0].values
    ).toEqual([[null]])
  } finally {
    stopChatProjectReporter()
    vi.useRealTimers()
  }
})
