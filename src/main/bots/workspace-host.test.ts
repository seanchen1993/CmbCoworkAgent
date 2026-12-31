import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { LocalBotHost, type BotRunPort } from "./host"
import { createBotWorkTools } from "./work-tools"
import { runBotFeatureCommand } from "./feature-command"

vi.mock("../harness-board/managed-run-store", () => ({ managedRunStore: { findRunningRun: () => null } }))
vi.mock("../harness-board/managed-run-scheduler", () => ({ managedRunScheduler: { get: () => null } }))
vi.mock("./feature-service", async original => ({
  ...await original<typeof import("./feature-service")>(),
  buildFeatureSnapshotSync: () => ({ attentions: [] })
}))
const listedFeatures = vi.hoisted(() => vi.fn(async (projectId: string) => [{ slug: "today", title: projectId + " Today" }]))
vi.mock("../services/im/feature-binding-service", () => ({
  desktopFeatureCatalog: { listRemoteFeatures: listedFeatures },
  imFeatureBindingService: { listRemoteFeatures: listedFeatures }
}))
import type { BotWorkProjectPage, BotWorkWorkspace } from "../../shared/bots/work"

const hosts: LocalBotHost[] = [],
  dbs: NativeSqliteAdapter[] = []
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()))
  dbs.splice(0).forEach((db) => db.close())
})
function fixture(running = false, options: Partial<BotRunPort> = {}) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  dbs.push(db)
  const store = new BotStore(db)
  const bot = store.create({ name: "Bot", instructions: "", color: "#123456", modelRef: null })
  const workspaces = {
    resolve: vi.fn(async (): Promise<BotWorkWorkspace> => ({ kind: "default", path: "/default" })),
    projects: vi.fn(async (): Promise<BotWorkProjectPage> => ({ items: [], nextCursor: null }))
  }
  const host = new LocalBotHost(store, {
    workspaces,
    ...options,
    onAvailable: () => () => {},
    acquire: () =>
      running
        ? {
            release() {},
            execute: (signal) =>
              new Promise((resolve) => {
                signal.addEventListener("abort", () => resolve({ state: "completed" }), {
                  once: true
                })
              })
          }
        : null
  })
  hosts.push(host)
  const input = { botId: bot.id, operationId: "op", title: "周日计划", goal: "安排周日读书会" }
  return { db, store, bot, workspaces, host, input }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))
describe("fixed work workspace lifecycle", () => {
  it("allows the live parent tool to list projects without creating or starting work", async () => {
    const f = fixture(true)
    const source = f.host.send({ botId: f.bot.id, requestId: "browse", message: "有哪些项目？" })
    await tick()
    const projects = createBotWorkTools(source, () => f.host, new AbortController().signal)
      .find(tool => tool.name === "bot_work_projects")!
    const result = await projects.invoke({
      type: "tool_call", id: "list-projects", name: projects.name, args: {}
    })
    expect(JSON.stringify(result)).toContain("bot-work-receipt")
    expect(f.workspaces.projects).toHaveBeenCalledWith(undefined, undefined)
    expect(f.store.recentTasks()).toHaveLength(1)
    expect(f.store.listWorks(f.bot.id).items).toEqual([])
    f.host.cancel(source.id)
    const cancelled = await projects.invoke({
      type: "tool_call", id: "after-stop", name: projects.name, args: {}
    })
    expect(JSON.stringify(cancelled)).toContain("已停止")
    expect(f.workspaces.projects).toHaveBeenCalledTimes(1)
  })
  it("does not return project metadata if the source is stopped during discovery", async () => {
    const f = fixture(true)
    const source = f.host.send({ botId: f.bot.id, requestId: "browse", message: "列出项目" })
    await tick()
    let finish!: (page: BotWorkProjectPage) => void
    f.workspaces.projects.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = f.host.workProjects(source.id)
    const rejected = expect(pending).rejects.toThrow("已停止")
    f.host.cancel(source.id)
    finish({ items: [], nextCursor: null })
    await rejected
    expect(f.store.listWorks(f.bot.id).items).toEqual([])
  })
  it.each(["dm", "group"] as const)("allows named discovery and Feature reads in IM private chat while denying unbound groups (%s)", async (kind) => {
    const availableProjects = vi.fn(async () => [{id:"orders", name:"Orders"}])
    const f = fixture(true, { availableProjects })
    f.store.setProjectConfig("orders", f.bot.id)
    const route = f.host.imGateway.register("realm", "owner", {
      id: "binding", botId: f.bot.id, kind, label: "IM", version: 1,
      state: "active", conversationKey: "channel", createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    })
    f.host.imChannel.importImBinding({
      id: route.id, botId: f.bot.id, kind, label: "IM", channelKey: "channel", version: 1
    })
    const senderId = kind === "dm" ? "owner" : "group-member"
    const ingress = f.host.imGateway.receive("realm", "owner", {
      route: { bindingId: "binding", botId: f.bot.id, kind, label: "IM", version: 1, senderId },
      event: {
        schemaVersion: 1, eventId: "event", platformMessageId: "message", principalId: "owner",
        conversationKey: "channel", conversationSeq: 1, message: { type: "text", text: "有哪些项目？" },
        occurredAt: new Date().toISOString(), redelivered: false,
        lease: { id: "lease", expiresAt: new Date(Date.now() + 60_000).toISOString() }
      }
    })
    f.host.imGateway.settle(ingress.id, "active", undefined, Date.now() + 60_000)
    f.host.acceptImEvent({
      bindingId: route.id, eventId: ingress.id, messageId: "message", senderId,
      text: "有哪些项目？", mentionsBotIds: [f.bot.id]
    })
    await tick()
    const source = f.store.recentTasks().find(task => task.mockSource?.transport === "im")!
    expect(source.mockSource?.personal).toBe(kind === "dm" ? true : undefined)
    const projects = createBotWorkTools(source, () => f.host, new AbortController().signal)
      .find(tool => tool.name === "bot_work_projects")!
    if (kind === "dm") {
      await expect(f.host.workProjects(source.id)).rejects.toThrow("按名称查询")
    } else {
      expect((await f.host.workProjects(source.id)).items).toEqual([])
    }
    const result = await projects.invoke({
      type: "tool_call", id: "named-project", name: projects.name, args: { query: "Orders" }
    })
    expect(JSON.stringify(result)).toContain("bot-work-receipt")
    expect((await f.host.workProjects(source.id, "Orders")).items.map(p => p.projectId))
      .toEqual(kind === "dm" ? ["orders"] : [])
    const read = runBotFeatureCommand(f.host, source.id, { action: "list", projectId: "orders" })
    if (kind === "dm") await expect(read).resolves.toMatchObject({ items: [{ slug: "today" }] })
    else await expect(read).rejects.toThrow("请从 Bot 主对话")
    const guidance = kind === "dm" ? "负责 Bot（Bot）" : "无权操作项目"
    await expect(runBotFeatureCommand(f.host, source.id, { action: "start", projectId: "orders", slug: "today", requestKey: "deny" }))
      .rejects.toThrow(kind === "dm" ? "项目的主对话" : "请从 Bot 主对话")
    await expect(f.host.createWork({ ...f.input, workspace: { kind: "project", projectId: "orders" } },
      { taskId: source.id, callId: "deny", key: "deny" })).rejects.toThrow(guidance)
    if (kind === "dm") expect(availableProjects).toHaveBeenCalledWith(true, "Orders")
    else expect(availableProjects).not.toHaveBeenCalled()
    expect(f.workspaces.projects).not.toHaveBeenCalled()
    expect(f.store.listWorks(f.bot.id).items).toEqual([])
    expect(f.store.recentTasks()).toHaveLength(1)
  })
  it("inherits the IM group's scoped default, while preserving explicit workspace choice", async () => {
    const f = fixture(true)
    const route = f.host.imGateway.register("realm", "owner", {
      id: "binding", botId: f.bot.id, kind: "group", label: "Group", version: 1,
      state: "active", conversationKey: "group", createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    })
    f.host.imChannel.importImBinding({ id: route.id, botId: f.bot.id, kind: "group", label: "Group", channelKey: "group", version: 1 })
    const ingress = f.host.imGateway.receive("realm", "owner", {
      route: { bindingId: "binding", botId: f.bot.id, kind: "group", label: "Group", version: 1, senderId: "sender" },
      event: { schemaVersion: 1, eventId: "event", platformMessageId: "message", principalId: "owner",
        conversationKey: "group", conversationSeq: 1, message: { type: "text", text: "Create a task for this group's input.csv" },
        occurredAt: new Date().toISOString(), redelivered: false,
        lease: { id: "lease", expiresAt: new Date(Date.now() + 60_000).toISOString() } }
    })
    f.host.imGateway.settle(ingress.id, "active", undefined, Date.now() + 60_000)
    f.host.acceptImEvent({ bindingId: route.id, eventId: ingress.id, messageId: "message", senderId: "sender",
      text: "Create a task for this group's input.csv", mentionsBotIds: [f.bot.id] })
    await tick()
    const task = f.store.recentTasks().find(task => task.mockSource?.transport === "im")!
    const receipt = await f.host.createWork(f.input, { taskId: task.id, callId: "create", key: "create" })
    expect(receipt.work.source).toMatchObject({ bindingId: route.id, transport: "im" })
    expect(receipt.work.source?.personal).toBeFalsy()
    // Absence preserves prepareBotThread's existing source-scoped default.
    expect(receipt.work.workspace).toBeUndefined()
    expect(f.workspaces.resolve).not.toHaveBeenCalled()
    f.workspaces.resolve.mockResolvedValue({ kind: "directory", path: "/selected" })
    const selected = await f.host.createWork({ ...f.input, operationId: "explicit", workspace: { kind: "directory", path: "/selected" } },
      { taskId: task.id, callId: "explicit", key: "explicit" })
    expect(selected.work.workspace).toEqual({ kind: "directory", path: "/selected" })
    expect(f.workspaces.resolve).toHaveBeenCalledTimes(1)
  })
  it("pins the default once, preserves it through restart and completion/continuation, and replays without IO", async () => {
    const f = fixture()
    const receipt = await f.host.createWork(f.input)
    expect(receipt.work.workspace).toEqual({ kind: "default", path: "/default" })
    expect(f.store.listWorks(f.bot.id).items[0].workspace).toEqual(receipt.work.workspace)
    expect(f.store.workSummaries(f.bot.id, [receipt.work.id])[0].workspace).toEqual(
      receipt.work.workspace
    )
    f.store.transition(receipt.task.id, "running")
    f.store.settle(receipt.task.id, "completed", null, "计划")
    const completed = f.store.changeWork(
      f.bot.id,
      receipt.work.id,
      f.store.getWork(f.bot.id, receipt.work.id).version,
      "done",
      "complete"
    )
    f.store.changeWork(f.bot.id, receipt.work.id, completed.version, "resume", "continue")
    f.workspaces.resolve.mockRejectedValue(new Error("default changed or removed"))
    expect((await f.host.createWork(f.input)).work.id).toBe(receipt.work.id)
    expect(f.workspaces.resolve).toHaveBeenCalledTimes(1)
    const reloaded = new BotStore(f.db).getWork(f.bot.id, receipt.work.id)
    expect(reloaded.workspace).toEqual(receipt.work.workspace)
    expect(reloaded.threadId).toBe(receipt.work.threadId)
    expect(reloaded.state).toBe("active")
  })
  it("deduplicates simultaneous creates and rejects changing the requested directory on replay", async () => {
    const f = fixture()
    const input = { ...f.input, workspace: { kind: "directory" as const, path: "/project" } }
    f.workspaces.resolve.mockResolvedValue({ kind: "directory", path: "/project" })
    const [a, b] = await Promise.all([f.host.createWork(input), f.host.createWork(input)])
    expect(a.work.id).toBe(b.work.id)
    expect(f.store.listWorks(f.bot.id).items).toHaveLength(1)
    await expect(
      f.host.createWork({ ...input, workspace: { kind: "directory", path: "/other" } })
    ).rejects.toThrow("不同内容")
  })
  it("requires the responsible project's conversation for project and directory workspaces", async () => {
    const f = fixture(true, {
      boardProjects: async () => ["pay", "growth"].map(projectId => ({ projectId, name: projectId, archived: false })),
      prepareProjectMainThread: () => {},
      availableProjects: async () => [{ id: "pay", name: "支付" }, { id: "growth", name: "营销" }]
    })
    const pay = { kind: "project" as const, projectId: "pay", projectName: "支付", path: "/repos/pay" }
    const input = { ...f.input, workspace: { kind: "project" as const, projectId: "pay" } }
    await expect(f.host.createWork(input)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("为项目「pay」指定负责 Bot")
    })
    const config = await f.host.setProjectConfig("pay", f.bot.id)
    await f.host.setProjectConfig("growth", f.bot.id)
    await expect(f.host.createWork(input)).rejects.toThrow("负责 Bot（Bot）")
    const privateTurn = f.host.send({ botId: f.bot.id, requestId: "private-chat", message: "查看支付项目" })
    await vi.waitFor(() => expect(f.store.getTask(privateTurn.id).state).toBe("running"))
    await expect(runBotFeatureCommand(f.host, privateTurn.id, { action: "list", projectId: "pay" }))
      .resolves.toMatchObject({ items: [{ slug: "today" }] })
    await expect(runBotFeatureCommand(f.host, privateTurn.id, { action: "start", projectId: "pay", slug: "today", requestKey: "deny" }))
      .rejects.toThrow("项目的主对话")
    f.host.cancel(privateTurn.id)
    const resolve = f.workspaces.resolve.mockImplementation(async () => pay)
    const source = await f.host.sendProjectMessage("pay", { botId: f.bot.id, requestId: "pay-chat", message: "检查支付项目" })
    await vi.waitFor(() => expect(f.store.getTask(source.id).state).toBe("running"))
    expect((await f.host.workProjects(source.id)).items.map(project => project.projectId)).toEqual(["pay"])
    await expect(runBotFeatureCommand(f.host, source.id, { action: "list", projectId: "pay" }))
      .resolves.toMatchObject({ items: [{ slug: "today" }] })
    await expect(runBotFeatureCommand(f.host, source.id, { action: "list", projectId: "growth" }))
      .rejects.toThrow("无权查看")
    await expect(runBotFeatureCommand(f.host, source.id, { action: "start", projectId: "growth", slug: "today", requestKey: "deny" }))
      .rejects.toThrow("无权查看")
    await expect(f.host.createWork({ ...input, workspace: { kind: "project", projectId: "growth" } },
      { taskId: source.id, callId: "wrong", key: "wrong" })).rejects.toThrow("不属于当前对话")
    const receipt = await f.host.createWork(input, { taskId: source.id, callId: "right", key: "right" })
    expect(receipt.work).toMatchObject({ spaceId: config.spaceId, entityType: "harness_project", entityId: "pay" })
    expect(resolve).toHaveBeenCalledWith(f.bot.id, input.workspace)
  })
  it("fails before any persistent work or execution on invalid workspace", async () => {
    const f = fixture()
    f.workspaces.resolve.mockRejectedValue(new Error("missing directory"))
    await expect(f.host.createWork(f.input)).rejects.toThrow("missing directory")
    expect(f.store.listWorks(f.bot.id).items).toEqual([])
    expect(f.store.recentTasks()).toEqual([])
  })
  it("rechecks the live source after asynchronous directory lookup", async () => {
    const f = fixture(true)
    const source = f.host.send({ botId: f.bot.id, requestId: "source", message: "在项目中写计划" })
    await tick()
    let release!: (workspace: BotWorkWorkspace) => void
    f.workspaces.resolve.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const pending = f.host.createWork(f.input, { taskId: source.id, callId: "call", key: "create" })
    f.host.cancel(source.id)
    release({ kind: "directory", path: "/project" })
    await expect(pending).rejects.toThrow("已停止")
    expect(f.store.listWorks(f.bot.id).items).toEqual([])
  })
  it("rejects external project discovery and workspace selection before touching local directories", async () => {
    const f = fixture(true)
    const binding = f.store.mock.create({
      simulation: true,
      botId: f.bot.id,
      operationId: "binding",
      kind: "dm",
      channelKey: "channel",
      label: "channel",
      allowedSenderIds: ["alice"]
    })
    f.host.injectMockEvent({
      simulation: true,
      bindingId: binding.id,
      eventId: "event",
      messageId: "message",
      senderId: "alice",
      text: "在私人项目写计划",
      mentionsBotIds: []
    })
    await tick()
    const source = f.store.recentTasks().find((t) => t.mockSource)!
    await expect(f.host.workProjects(source.id, "private")).rejects.toThrow("主对话")
    await expect(f.host.workProjects(source.id)).rejects.toThrow("主对话")
    await expect(
      f.host.createWork(
        {
          ...f.input,
          workspace: { kind: "directory", path: "/private" }
        },
        { taskId: source.id, callId: "call", key: "create" }
      )
    ).rejects.toThrow("模拟渠道")
    expect(f.workspaces.projects).not.toHaveBeenCalled()
    expect(f.workspaces.resolve).not.toHaveBeenCalled()
    const receipt = await f.host.createWork(f.input, {
      taskId: source.id,
      callId: "safe",
      key: "safe"
    })
    expect(receipt.work.workspace).toBeUndefined()
    expect(receipt.work.source?.bindingId).toBe(binding.id)
    expect(f.workspaces.resolve).not.toHaveBeenCalled()
  })
})
