import { ImDeliveryOrder, nextImDeliveryOrder } from "../services/im/delivery-order"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { botMemoryContext } from "../../shared/bots/memory-scope"
import { botTaskAudience, type BotTask } from "../../shared/bots/contracts"
import type { BotImBinding, BotImEvent } from "../../shared/bots/im-channel"
import type { BotBoardWorkItem } from "../../shared/bots/work"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotImChannelService, type BotImGatewayClient } from "../services/im/bot-channel-service"
import { invitedMemberRef } from "../services/im/group-member-ref"
import { BotMemoryService } from "./memory"
import { selectSpaceGroupHistory } from "./work-im-history"
import { BotStore } from "./store"
import { LocalBotHost, type BotRunLease } from "./host"
import { botImScopeId } from "./im-gateway-store"
import { workFeatureOwnerId } from "./feature-store"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0)) await close() })
const projectNames = { alpha: "审批项目甲", beta: "审批项目乙" }
const projectIds = ["alpha", "beta"] as const
const op = (work: BotBoardWorkItem, operationId: string) => ({ workId: work.id, expectedVersion: work.version, operationId })

function fixture(execute?: (task: BotTask, host: LocalBotHost, signal: AbortSignal) => ReturnType<BotRunLease["execute"]>) {
  const database = new DatabaseSync(":memory:")
  const db = new NativeSqliteAdapter(database)
  let now = Date.now()
  const store = new BotStore(db, () => now)
  const bot = store.create({ name: "审批助手", instructions: "", color: "#123456", modelRef: null })
  const received: BotTask[] = []
  const errors = vi.fn()
  let enabled = true
  let transport = true
  const host: LocalBotHost = new LocalBotHost(store, {
    acquire: (_bot, task) => enabled ? {
      release() {},
      async execute(signal) {
        if (task.mockSource) host.mockExecution(task)
        received.push(task)
        return execute ? execute(task, host, signal) : { state: "completed", result: "已读取本项目" }
      }
    } : null,
    onAvailable: () => () => {},
    boardProjects: async () => projectIds.map(projectId => ({ projectId, name: projectNames[projectId], archived: false })),
    prepareProjectMainThread: () => {},
    withContextTransition: async (_bot, _thread, apply) => apply("native/1"),
    workspaces: {
      resolve: async (_botId, request) => request?.kind === "project" ? {
        kind: "project", path: "/workspace", projectId: request.projectId,
        projectName: projectNames[request.projectId as keyof typeof projectNames]
      } : { kind: "default", path: "/workspace" },
      projects: async () => ({ items: [], nextCursor: null })
    }
  }, 4, errors)
  const remote = new Map<string, BotImBinding>()
  const client = {
    getStatus: () => ({ principalId: "owner" }) as ReturnType<BotImGatewayClient["getStatus"]>,
    supportsBotChannel: () => transport,
    supportsBotCards: () => true,
    supportsGroupCreation: () => transport,
    botBindingCommand: vi.fn<BotImGatewayClient["botBindingCommand"]>(async (command, operationId) => {
      if (command.action === "list")
        return { items: [...remote.values()].filter(binding => binding.botId === command.botId), before: null }
      if (command.action === "create_group") {
        const grant = remote.get(command.bindingId)!
        const active = { ...grant, state: "active" as const, conversationKey: command.groupName, peerLabel: command.groupName }
        remote.set(grant.id, active)
        return active
      }
      if (command.action === "resume_work") return remote.get(command.bindingId)!
      if (command.action === "revoke") {
        const result = { ...remote.get(command.bindingId)!, state: "revoked" as const,
          version: command.expectedVersion + 1 }
        remote.set(result.id, result)
        return result
      }
      const id = `proof-${operationId}`
      const binding: BotImBinding = { id, botId: command.botId, kind: command.kind, label: command.label,
        version: 1, state: "pending", conversationKey: null, instruction: command.provision ? undefined : "/绑定Bot 示例",
        createdAt: "2026-12-02T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z" }
      remote.set(id, binding)
      return binding
    }),
    sendAcknowledgement: vi.fn<BotImGatewayClient["sendAcknowledgement"]>(async () => {}),
    acquireBotPermit: vi.fn<BotImGatewayClient["acquireBotPermit"]>(async () => ({
      status: "granted", expiresAt: "2099-01-01T00:00:00Z", leaseId: "lease"
    })),
    renewBotPermit: vi.fn<BotImGatewayClient["renewBotPermit"]>(async () => ({
      status: "granted", expiresAt: "2099-01-01T00:00:00Z", leaseId: "lease"
    })),
    submitReply: vi.fn<BotImGatewayClient["submitReply"]>(async () => ({ state: "accepted" }))
  } satisfies BotImGatewayClient
  const service = new BotImChannelService(client, "realm", () => host, errors)
  cleanups.push(async () => { service.stop(); await host.stop(); db.close() })
  const scopeId = (wireId: string) => botImScopeId("realm", "owner", wireId)
  async function prepare() {
    for (const projectId of projectIds) await host.setProjectConfig(projectId, bot.id)
  }
  async function projectGroup(projectId: keyof typeof projectNames, replaceBindingId?: string) {
    const config = await host.ensureProjectMainThread(projectId)
    return {
      botId: bot.id, operationId: "create-" + projectId, expectedScope: "owner", groupName: projectNames[projectId] + "协作群",
      expectedProjectThreadId: config.mainThreadId!, members: [{ openId: "P1", name: "陈晓", businessRoles: ["测试"] }],
      selection: { mode: "space_connect" as const, projectId, spaceId: config.spaceId, replaceBindingId },
      openingMessage: "欢迎协作"
    }
  }
  async function bind(projectId: keyof typeof projectNames | null, conversationKey: string, operationId: string, replaceBindingId?: string) {
    const config = projectId ? host.getProjectConfig(projectId)! : null
    const pending = await service.create(bot.id, config ? "group" : "dm", operationId, undefined,
      config ? { mode: "space_connect", projectId: config.projectId, spaceId: config.spaceId, replaceBindingId } : undefined)
    const active = { ...pending, state: "active" as const, peerLabel: conversationKey, conversationKey }
    remote.set(active.id, active)
    const synced = await service.list(bot.id)
    return synced.items.find(item => item.id === active.id)!
  }
  const draft = (projectId: keyof typeof projectNames, name: string, syncToGroup = true) =>
    host.createDraftWork({ projectId, requestKey: name, goal: "核对审批结果", title: name, syncToGroup })
  const get = (work: BotBoardWorkItem) => store.getBoardWork(work.id)
  const transition = (work: BotBoardWorkItem, to: BotBoardWorkItem["boardStatus"]) => {
    const current = get(work)
    expect(store.transitionBoardStatusWithCas(work.id, current.boardEpoch, current.boardStatus, to, {
      ...(to === "blocked" ? { blocked: { kind: "business", reason: "等待审批号", sinceAt: 1 } as const } : {}),
      ...(to === "in_review" ? { review: { kind: "delivery" as const, summary: "等待验收报告", sinceAt: 1 } } : {})
    })).toBe(true)
  }
  const send = async (binding: BotImBinding, id: string, text: string) => {
    const event: BotImEvent = {
      route: { bindingId: binding.id, botId: binding.botId, kind: binding.kind, label: binding.label,
        version: binding.version, senderId: "member" },
      event: { schemaVersion: 1, eventId: id, platformMessageId: `message-${id}`, principalId: "owner",
        conversationKey: binding.conversationKey!, conversationSeq: 1, message: { type: "text", text },
        occurredAt: "2026-12-02T00:00:00Z", redelivered: false,
        lease: { id: "lease", expiresAt: "2099-01-01T00:00:00Z" } }
    }
    await service.receive(event)
    return store.imGateway.event(scopeId(id))
  }
  const delivered = () => client.submitReply.mock.calls.map(([reply]) =>
    ({ conversation: reply.conversationKey, text: reply.message.content }))
  return { database, db, store, bot, host, service, remote, client, errors, received, prepare, bind, projectGroup, draft,
    get, transition, scopeId, send, delivered, pauseWork: () => { enabled = false },
    setTransport: (available: boolean) => { transport = available },
    advanceClock: (milliseconds: number) => { now += milliseconds } }
}

describe("M4 project Zhaohu channels", () => {
  it.each(["cancel", "manual", "done"] as const)("checks an addressed work reply after waiting for its delivery lane (%s)", async action => {
    const memberRef = "a".repeat(64)
    const f = fixture(async (task, host) => {
      await host.searchGroupMembers(task.id, undefined, "小王", 0)
      host.setReplyMentions(task.id, [memberRef])
      return { state: "completed", result: "请核对本次结果" }
    })
    Object.assign(f.client, { supportsGroupMentions: () => true,
      searchGroupMembers: async () => ({ members: [{ memberRef, name: "小王", role: "member" }], hasMore: false }) })
    await f.prepare()
    const group = await f.bind("alpha", "群甲", "group")
    f.service.start()
    const order = new ImDeliveryOrder(() => null)
    Object.assign(f.client, { deliveryOrder: order })
    const release = await order.acquire("群甲", "card", nextImDeliveryOrder())
    const reply = () => f.database.prepare("SELECT state,attempts FROM bot_im_outbox WHERE delivery_kind='mention:reply'").get()
    try {
      const work = await f.host.startWork(op(await f.draft("alpha", "甲卡"), "start"))
      await vi.waitFor(() => expect(reply()).toEqual({ state: "sending", attempts: 0 }))
      expect(f.client.submitReply).not.toHaveBeenCalled()
      if (action === "cancel") await f.host.cancelWork(op(f.get(work), "cancel"))
      if (action === "manual") f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "manual")
      if (action === "done") f.transition(work, "done")
    } finally { release() }
    await vi.waitFor(() => expect(reply()?.state).toBe(action === "cancel" ? "blocked" : "accepted"))
    const posts = f.client.submitReply.mock.calls.map(([r]) => r.message).filter(message => message.content === "请核对本次结果")
    expect(posts).toEqual(action === "cancel" ? [] : [
      { type: "text", content: "请核对本次结果", mentionMemberRefs: [memberRef] }
    ])
    expect(f.errors).not.toHaveBeenCalled()
  })

  it.each(["same", "dm question", "replaced", "clear"] as const)(
    "resumes a project's final reminder only on its original group after an App answer (%s)", async mode => {
      const f = fixture()
      f.pauseWork()
      await f.prepare()
      const group = await f.bind("alpha", "群甲", "group")
      const channel = mode === "dm question" ? await f.bind(null, "本人", "dm") : group
      if (mode === "dm question") await f.host.setSpaceImDmSync("alpha", true)
      const work = await f.host.startWork(op(await f.draft("alpha", "甲卡"), "start"))
      const task = f.store.transition(f.store.pendingTasksForThread(work.threadId)[0].id, "running")
      const memberRef = "a".repeat(64)
      f.store.im.setReplyMentions(task, [memberRef], ["小王"])
      if (mode === "clear") f.store.im.setReplyMentions(task, [])
      f.store.transition(task.id, "waiting_user")
      const requestId = "ask-work"
      expect(f.store.recordWorkUserInput({ requestId, workId: work.id, taskId: task.id, expectedBoardEpoch: work.boardEpoch,
        bindingId: f.scopeId(channel.id), payload: { requestId, threadId: work.threadId, createdAt: "2026-12-02 10:00:00",
          questions: [{ id: "a", question: "选择哪一份？", header: "核对", options: [] }] }
      })).toBe(true)
      if (mode === "replaced") await f.bind("alpha", "新群", "new", group.id)
      const restored = new BotStore(f.db)
      restored.recover()
      restored.answerWorkUserInputAfterRestart(work.id, task.id, { requestId,
        answers: { a: { questionId: "a", type: "other", text: "第一份" } } })
      const resumed = restored.pendingTasksForThread(work.threadId)[0]
      expect(resumed.origin.groupReplySource).toBeUndefined()
      restored.transition(resumed.id, "running")
      restored.settle(resumed.id, "completed", null, "正式核对结果")
      const replies = f.db.exec(`SELECT binding_id,text,json_extract(mention_refs_json,'$.mentionMemberRefs[0]')
        FROM bot_im_outbox WHERE delivery_kind='mention:reply'`)[0].values
      expect(replies).toEqual(mode === "replaced" || mode === "clear" ? [] : [
        [f.scopeId(group.id), "正式核对结果", memberRef]
      ])
    }
  )

  it.each(["key_updates", "manual"] as const)("keeps App member references private on the project main thread (%s)", async mode => {
    const ref = "c".repeat(64)
    const f = fixture(async (task, host) => {
      if (task.message === "帮我问问") {
        expect(() => host.questionMentions(task.id, [ref])).toThrow("核实")
        await host.searchGroupMembers(task.id, undefined, "小王", 0)
        expect(host.questionMentions(task.id, [ref]).names).toEqual(["小王"])
        expect(host.setReplyMentions(task.id, [ref])).toBe(1)
        return { state: "completed", result: "请确认排期" }
      }
      return { state: "completed", result: "私下答复" }
    })
    Object.assign(f.client, { supportsGroupMentions: () => true,
      searchGroupMembers: async () => ({ members: [{ memberRef: ref, name: "小王", role: "member" }], hasMore: false }) })
    await f.prepare()
    const group = await f.bind("alpha", "项目群", "private-reference")
    const id = f.scopeId(group.id)
    f.service.start()
    f.host.setGroupPublicationMode(f.bot.id, id, mode)
    await f.service.searchGroupMembers(id, "小王")
    const select = (requestId: string, text: string) => f.host.sendImConversation(f.bot.id, id, requestId, text,
      "app", [], undefined, undefined, [ref], ["小王"], group.version)
    select("reference", "之前的排期")
    await vi.waitFor(() => expect(f.received.length && f.store.getTask(f.received[0].id).state).toBe("completed"))
    const config = f.host.getProjectConfig("alpha")!
    expect(f.received[0]).toMatchObject({ threadId: config.mainThreadId, spaceId: config.spaceId,
      origin: { kind: "user", mentionLabels: ["小王"] } })
    expect(f.received[0].mockSource).toBeFalsy()
    expect(f.received[0].origin.groupReplySource).toBeUndefined()
    expect(f.host.groupTurnContext(f.received[0])).toContain(ref)
    expect(f.client.submitReply).not.toHaveBeenCalled()
    select("question", "帮我问问")
    await vi.waitFor(() => expect(f.delivered()).toHaveLength(1))
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
      { type: "text", content: "请确认排期", mentionMemberRefs: [ref] }
    ])
    expect(f.errors).not.toHaveBeenCalled()
  })

  it("keeps project reference attachments private and rejects a changed project audience", async () => {
    const f = fixture()
    f.pauseWork()
    const ref = "a".repeat(64)
    Object.assign(f.client, { supportsGroupMentions: () => true,
      searchGroupMembers: async () => ({ members: [{ memberRef: ref, name: "小王", role: "member" }], hasMore: false }) })
    await f.prepare()
    const group = await f.bind("alpha", "项目群", "reference-with-file")
    const id = f.scopeId(group.id)
    f.host.setGroupPublicationMode(f.bot.id, id, "key_updates")
    await f.service.searchGroupMembers(id, "小王")
    const scope = f.host.imAttachmentContext(f.bot.id, id).scope
    const [file] = f.host.retainImSelection(f.bot.id, id, scope, [{
      path: "/fixture/.bot-deliveries/" + "a".repeat(64) + "/report.txt",
      attachment: { filename: "report.txt", filePath: "report.txt", size: 5, content: "draft", truncated: false, mimeType: "text/plain" }
    }])
    const send = (requestId: string) => f.host.sendImConversation(f.bot.id, id, requestId,
      "看看他的修改", "app", [file.botInputId!], undefined, undefined, [ref], ["小王"], group.version)
    send("draft")
    const task = f.store.recentTasks().find(t => t.requestId === "draft")!
    expect(task.threadId).toBe(f.host.getProjectConfig("alpha")!.mainThreadId)
    expect(f.host.inputFilesForTask(task.id).map(input => input.id)).toEqual([file.botInputId])
    expect(f.host.groupTurnContext(task)).toContain(ref)
    f.host.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    expect(() => send("stale")).toThrow("群消息输入框")
    expect(f.db.exec("SELECT count(*) FROM bot_im_outbox")[0].values).toEqual([[0]])
    await f.bind("alpha", "新项目群", "new-reference-target", group.id)
    expect(f.host.groupTurnContext(task)).not.toContain(ref)
    expect(() => send("rebound")).toThrow()
  })

  it.each(["app", "group", "dm", "replace"] as const)("routes project mentions only to the admitted group (%s)", async mode => {
    const memberRef = "d".repeat(64)
    const f = fixture(async (task, host) => {
      const page = await host.searchGroupMembers(task.id, undefined, "", 0, "产品")
      expect(page.members.map(m => m.memberRef)).toEqual([memberRef])
      host.setReplyMentions(task.id, [memberRef])
      if (mode === "replace") await f.bind("alpha", "新群", "new", group.id)
      return { state: "completed", result: "请核对" }
    })
    Object.assign(f.client, { supportsGroupMentions: () => true,
      searchGroupMembers: async () => ({ members: [{ memberRef, name: "小王", role: "member" }], hasMore: false }) })
    await f.prepare()
    const group = await f.bind("alpha", "项目甲", "group-a")
    const id = f.scopeId(group.id)
    await f.bind("beta", "项目乙", "group-b")
    await f.service.searchGroupMembers(id, "小王")
    await f.service.setMemberRoles(id, group.version, memberRef, ["产品"])
    if (mode === "group") await f.send(group, "incoming", "请通知")
    else if (mode === "dm") {
      const config = f.host.getProjectConfig("alpha")!
      const pending = await f.service.create(f.bot.id, "dm", "private", undefined, {
        mode: "space_connect", projectId: "alpha", spaceId: config.spaceId
      })
      const dm = { ...pending, state: "active" as const, conversationKey: "本人" }
      f.remote.set(dm.id, dm)
      await f.service.list(f.bot.id)
      await f.send(dm, "incoming-dm", "私下讨论")
    } else await f.host.sendProjectMessage("alpha", { botId: f.bot.id, requestId: "request", message: "私下讨论" })
    await vi.waitFor(() => expect(f.received.length && f.store.getTask(f.received[0].id).state).toBe("completed"))
    expect(f.errors).not.toHaveBeenCalled()
    const posts = () => f.client.submitReply.mock.calls.map(([r]) => r).filter(r => r.conversationKey !== "本人")
    if (mode === "replace") {
      expect(posts()).toEqual([])
      expect(f.db.exec("SELECT id FROM bot_im_outbox WHERE mention_refs_json IS NOT NULL")[0].values).toEqual([])
    } else {
      await vi.waitFor(() => expect(posts()).toHaveLength(1))
      expect(posts()[0]).toMatchObject({ conversationKey: "项目甲", message: { content: "请核对", mentionMemberRefs: [memberRef] } })
    }
  })
  it("creates a group on the exact project thread and keeps roles local to its live grant", async () => {
    const f = fixture()
    await f.prepare()
    const personal = await f.bind(null, "本人", "personal")
    const other = await f.bind("beta", "其他群", "other")
    const settings = f.store.getImNotificationSettings()
    const input = await f.projectGroup("alpha")
    Object.assign(f.client, { supportsGroupMentions: () => true, searchGroupMembers: async (id: string) => ({
      members: [{ memberRef: invitedMemberRef(id, "P1"), name: "陈晓", role: "member" }], hasMore: false
    }) })
    const result = await f.service.createGroup(input)
    expect(result).toMatchObject({ status: "connected" })
    expect(result.message).toBeUndefined()
    const id = result.conversationId!, wire = result.bindingId!
    expect(f.host.snapshot().imConversations?.find(g => g.id === id)).toMatchObject({
      spaceProjectId: "alpha", threadId: input.expectedProjectThreadId, state: "active"
    })
    expect(f.host.getBot(f.bot.id).threadId).toBe(f.bot.threadId)
    expect(f.host.imGateway.personalGrant(f.bot.id)?.binding.id).toBe(personal.id)
    expect(f.host.getProjectConfig("beta")?.imChannels?.[0].bindingId).toBe(f.scopeId(other.id))
    expect(f.store.getImNotificationSettings()).toEqual(settings)
    expect(f.delivered()).toEqual([{ conversation: input.groupName, text: input.openingMessage }])
    expect(f.client.botBindingCommand.mock.calls.find(([c]) => c.action === "create_group")?.[0]).toEqual({
      action: "create_group", bindingId: wire, expectedVersion: 1, groupName: input.groupName,
      members: [{ openId: "P1", name: "陈晓" }]
    })
    expect((await f.service.searchGroupMembers(id, "", 0, "测试")).members).toMatchObject([{ businessRoles: ["测试"] }])
    // Manually linked projects also support roles, isolated from the newly created group.
    expect(f.store.imGateway.hasMemberDirectory(f.scopeId(other.id), other.version)).toBe(true)
    expect((await f.service.searchGroupMembers(f.scopeId(other.id), "", 0, "测试")).members).toEqual([])
    const event = await f.send(f.remote.get(wire)!, "new-group-event", "本群问题")
    expect(f.store.getTask(event!.taskId!)).toMatchObject({ spaceId: input.selection.spaceId, threadId: input.expectedProjectThreadId })
    await f.service.revoke(f.bot.id, wire, 1)
    expect(f.store.imGateway.hasMemberDirectory(id, 1)).toBe(false)
    await expect(f.service.searchGroupMembers(id, "", 0, "测试")).rejects.toThrow()
  })

  it("rejects stale project, thread and replacement before creating a group", async () => {
    const f = fixture()
    await f.prepare()
    const input = await f.projectGroup("alpha")
    await expect(f.service.createGroup({ ...input, expectedProjectThreadId: f.bot.threadId })).rejects.toThrow("已变化")
    await expect(f.service.createGroup({ ...input, selection: { ...input.selection, projectId: "beta" } })).rejects.toThrow("已变化")
    expect(f.host.getProjectConfig("beta")?.mainThreadId).toBeFalsy()
    expect(f.client.botBindingCommand).not.toHaveBeenCalled()
    const old = await f.bind("alpha", "待换群", "old")
    await expect(f.service.createGroup(input)).rejects.toThrow("接入已变化")
    expect(f.remote.get(old.id)?.state).toBe("active")
    expect(f.client.botBindingCommand.mock.calls.some(([c]) => c.action === "create_group")).toBe(false)
  })

  it.each(["create", "create_group"] as const)("preserves a competing project bind during %s", async stage => {
    const f = fixture()
    await f.prepare()
    const input = await f.projectGroup("alpha")
    const run = f.client.botBindingCommand.getMockImplementation()!
    let winner: BotImBinding | undefined
    f.client.botBindingCommand.mockImplementation(async (command, id) => {
      if (command.action === stage && (command.action === "create_group" || command.provision))
        winner = await f.bind("alpha", "并发接入的群", "concurrent")
      return run(command, id)
    })
    const created = f.service.createGroup(input)
    if (stage === "create") await expect(created).rejects.toThrow("接入已变化")
    else expect(await created).toMatchObject({ status: "pending" })
    const commands = f.client.botBindingCommand.mock.calls.map(([c]) => c.action)
    expect(commands.filter(c => c === "create_group")).toHaveLength(stage === "create" ? 0 : 1)
    expect(commands.filter(c => c === "revoke")).toHaveLength(1)
    expect(f.host.getProjectConfig("alpha")?.imChannels?.[0].bindingId).toBe(f.scopeId(winner!.id))
    expect(f.remote.get(winner!.id)?.state).toBe("active")
    expect(f.delivered()).toEqual([])
  })

  it("keeps the old grant on failure, switches after activation and only serializes creation per space", async () => {
    const f = fixture()
    await f.prepare()
    const old = await f.bind("alpha", "旧群", "old")
    const input = await f.projectGroup("alpha", old.id)
    const other = await f.projectGroup("beta")
    const run = f.client.botBindingCommand.getMockImplementation()!
    let fail = true
    f.client.botBindingCommand.mockImplementation(async (command, id) => {
      if (command.action === "create_group" && command.groupName === input.groupName) {
        expect(f.remote.get(old.id)?.state).toBe("active")
        if (fail) throw new Error("unavailable")
      }
      return run(command, id)
    })
    expect((await f.service.createGroup(input)).status).toBe("failed")
    expect(f.host.getProjectConfig("alpha")?.imChannels?.[0].bindingId).toBe(f.scopeId(old.id))
    expect(f.delivered()).toEqual([])
    fail = false
    const result = await Promise.all([
      f.service.createGroup({ ...input, operationId: "retry", openingMessage: undefined }),
      f.service.createGroup({ ...input, operationId: "duplicate" }),
      f.service.createGroup(other)
    ])
    expect(result.map(r => r.status)).toEqual(["connected", "failed", "connected"])
    expect(f.host.getProjectConfig("alpha")?.imChannels?.[0].bindingId).toBe(result[0].conversationId)
    expect(f.remote.get(old.id)?.state).toBe("revoked")
    expect(f.delivered()).toEqual([{ conversation: other.groupName, text: other.openingMessage }])
  })

  it.each(["dm", "app", "app-group", "group", "group-disabled"] as const)(
    "keeps the initiating audience for project work progress (%s)", async source => {
      let workId = ""
      const f = fixture(async (task, host) => {
        if (task.workId) {
          await host.updateWorkProgress(task.id, {
            status: "blocked", summary: "等待资料", blockedReason: "需核对附件", actionHint: "补充说明"
          })
        } else {
          const receipt = await host.createWork(
            { botId: task.botId, operationId: "create", title: "项目核对", goal: "整理相关材料" },
            { taskId: task.id, callId: "create", key: "create" }
          )
          workId = receipt.work.id
        }
        return { state: "completed", result: "已受理" }
      })
      await f.prepare()
      const group = await f.bind("alpha", "项目群", "group")
      const dm = await f.bind(null, "本人", "owner")
      await f.host.setSpaceImDmSync("alpha", true)
      f.advanceClock(1000)
      if (source === "group-disabled") f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "manual")
      if (source === "app") {
        await f.host.sendProjectMessage("alpha", {botId: f.bot.id, requestId: "desktop", message: "核对"})
      } else if (source === "app-group") {
        f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "sync_conversation")
        f.host.sendImConversation(f.bot.id, f.scopeId(group.id), "desktop-to-group", "核对", "group")
      } else await f.send(source === "dm" ? dm : group, "request", "核对")
      await vi.waitFor(() => expect(workId && f.store.getBoardWork(workId).boardStatus).toBe("blocked"))
      const work = f.store.getBoardWork(workId)
      expect(work.imOwnerBinding).toBe(source === "dm" || source === "app" ? f.scopeId(dm.id) : undefined)
      await f.service.deliverWorkPushes()
      const sent = f.delivered().filter(message => message.text.includes("需核对附件"))
      expect(sent.map(item => item.conversation).sort()).toEqual(
        source === "group" || source === "app-group" ? ["本人", "项目群"] : ["本人"])
      if (source === "dm" || source === "app") {
        await f.host.setSpaceImDmSync("alpha", false)
        f.transition(work, "in_review")
        await f.service.deliverWorkPushes()
        expect(f.delivered().some(item => item.conversation === "项目群")).toBe(false)
      }
      // Simulate the previous desktop schema, using the recorded dispatch and ingress.
      f.service.stop()
      f.database.exec("ALTER TABLE bot_work_items DROP COLUMN im_owner_binding")
      const reopened = new BotStore(f.db)
      expect(reopened.getBoardWork(workId).imOwnerBinding).toBe(work.imOwnerBinding)
    }
  )

  it.each(["withdrawn", "pending", "accepted"] as const)(
    "only shares project work after the group accepted the originating DM copy (%s)", async state => {
      let workId = ""
      let dispatch!: () => void
      const ready = new Promise<void>(resolve => { dispatch = resolve })
      const f = fixture(async (task, host) => {
        if (task.workId) {
          await host.updateWorkProgress(task.id, {
            status: "blocked", summary: "等待资料", blockedReason: "需核对附件", actionHint: "补充说明"
          })
        } else {
          await ready
          workId = (await host.createWork(
            { botId: task.botId, operationId: "create", title: "项目核对", goal: "整理相关材料" },
            { taskId: task.id, callId: "create", key: "create" }
          )).work.id
        }
        return { state: "completed", result: "已受理" }
      })
      await f.prepare()
      const group = await f.bind("alpha", "项目群", "group")
      const dm = await f.bind(null, "本人", "owner")
      await f.host.setSpaceImDmSync("alpha", true)
      f.advanceClock(1000)
      f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "sync_conversation")
      const order = new ImDeliveryOrder(() => null)
      Object.assign(f.client, { deliveryOrder: order })
      let release: (() => void) | undefined = await order.acquire("项目群", "bot", nextImDeliveryOrder())
      const copy = () => f.database.prepare("SELECT state,reason_code FROM bot_im_outbox WHERE delivery_kind='app_sync'").get()
      try {
        await f.send(dm, "request", "核对")
        await vi.waitFor(() => expect(copy()?.state).toBe("sending"))
        if (state === "withdrawn") f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "key_updates")
        if (state !== "pending") {
          release()
          release = undefined
          await vi.waitFor(() => expect(copy()).toMatchObject(state === "withdrawn"
            ? { state: "blocked", reason_code: "app_sync_disabled" } : { state: "accepted" }))
        }
        dispatch()
        await vi.waitFor(() => expect(workId && f.store.getBoardWork(workId).boardStatus).toBe("blocked"))
      } finally {
        dispatch()
        release?.()
      }
      expect(f.store.getBoardWork(workId).imOwnerBinding).toBe(state === "accepted" ? undefined : f.scopeId(dm.id))
      await f.service.deliverWorkPushes()
      const recipients = f.delivered().filter(item => item.text.includes("需核对附件")).map(item => item.conversation)
      expect(recipients.sort()).toEqual(state === "accepted" ? ["本人", "项目群"] : ["本人"])
      if (state === "withdrawn") expect(f.delivered().some(item => item.conversation === "项目群")).toBe(false)
    }
  )

  it("excludes DM assignments from group discovery, context, exact lookup and follow-up", async () => {
    let privateId = ""
    let observed: { items: string[]; priority: string[]; recent: string[]; named: string[]; blocked: boolean } | undefined
    const f = fixture(async (task, host) => {
      if (task.message === "本人交办") {
        const receipt = await host.createWork(
          { botId: task.botId, operationId: "dm-work", title: "个人核对", goal: "整理个人材料" },
          { taskId: task.id, callId: "dm-work", key: "dm-work" }
        )
        privateId = receipt.work.id
      } else if (task.message === "群内查任务") {
        const page = host.workTargets(task.id)
        const recent = host.workStatusContext(task.id)
        const named = f.store.namedWorksForModel(task.botId, task, ["个人核对", "共同核对"])
        let blocked = false
        try { f.store.assertWorkAudience(task, privateId) } catch { blocked = true }
        observed = { items: page.items.map(item => item.id), priority: page.priority.map(item => item.id),
          recent: recent.items.map(item => item.workId), named: named.items.map(item => item.workId), blocked }
      }
      return { state: "completed", result: "已受理" }
    })
    await f.prepare()
    const group = await f.bind("alpha", "项目群", "group")
    const dm = await f.bind(null, "本人", "owner")
    const config = await f.host.setSpaceImDmSync("alpha", true)
    const shared = await f.draft("alpha", "共同核对")
    await f.send(dm, "one", "本人交办")
    await vi.waitFor(() => expect(privateId).not.toBe(""))
    await f.send(group, "two", "群内查任务")
    await vi.waitFor(() => expect(observed).toBeDefined())
    expect(observed).toMatchObject({ items: [shared.id], recent: [shared.id], named: [shared.id], blocked: true })
    expect(observed?.priority).not.toContain(privateId)
    expect(f.host.listWorks(f.bot.id, undefined, "", config.mainThreadId!).items.map(row => row.id))
      .toEqual(expect.arrayContaining([shared.id, privateId]))
  })

  it.each(["tool", "retained", "mixed"])("keeps group and DM file receipts independent on the same project turn (%s)", async source => {
    const file = { name: "test.md", filePath: "/workspace/test.md", attachmentPath: "/retained/test.md", size: 4 }
    const files = source === "mixed"
      ? [file, { name: "other.md", filePath: "/workspace/other.md", attachmentPath: "/retained/other.md", size: 8 }]
      : [file]
    const f = fixture(async (task, host) => {
      if (source !== "retained") host.publishImFiles(task.id, "result", [file])
      return {state: "completed", result: "已生成", files}
    })
    await f.prepare()
    const group = await f.bind("alpha", "项目群", "group")
    const dm = await f.bind(null, "本人", "owner")
    await f.host.setSpaceImDmSync("alpha", true)
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "sync_conversation")
    f.advanceClock(1000)
    f.host.sendImConversation(f.bot.id, f.scopeId(group.id), "app", "双渠道")
    const targets = (message: string) => {
      const task = f.received.find(t => t.message === message)
      return f.database.prepare(`SELECT binding_id, json_extract(files_json,'$.files[0].name') AS name
        FROM bot_im_outbox WHERE source_task_id=? AND file_delivery_id IS NOT NULL`)
        .all(task?.id ?? "").map(row => `${row.binding_id}/${row.name}`).sort()
    }
    const expected = (...channels: BotImBinding[]) => channels.flatMap(channel =>
      files.map(item => `${f.scopeId(channel.id)}/${item.name}`)).sort()
    await vi.waitFor(() => expect(targets("双渠道")).toEqual(expected(dm, group)))
    await f.send(dm, "dm-request", "私聊")
    await f.send(group, "group-request", "群聊")
    await vi.waitFor(() => expect(targets("私聊")).toEqual(expected(dm, group)))
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "key_updates")
    await f.send(dm, "dm-only", "私聊不发群")
    await vi.waitFor(() => expect(targets("私聊不发群")).toEqual(expected(dm)))
    await vi.waitFor(() => expect(targets("群聊")).toEqual(expected(group)))
    await f.host.sendProjectMessage("alpha", { botId: f.bot.id, requestId: "app-only", message: "桌面不发群" })
    await vi.waitFor(() => expect(targets("桌面不发群")).toEqual(expected(dm)))
  })

  it.each([
    ["manual", true], ["key_updates", true], ["manual", false], ["key_updates", false]
  ] as const)("keeps a project group post to one App turn (%s, mention=%s)", async (mode, mention) => {
    const f = fixture()
    await f.prepare()
    const group = await f.bind("alpha", "项目群", "group")
    await f.bind(null, "本人", "owner")
    const config = await f.host.setSpaceImDmSync("alpha", true)
    f.advanceClock(1000)
    Object.assign(f.client, { supportsGroupMentions: () => true })
    f.service.start()
    const id = f.scopeId(group.id)
    f.host.setGroupPublicationMode(f.bot.id, id, mode)
    const refs = mention ? ["a".repeat(64)] : undefined
    f.host.sendImConversation(f.bot.id, id, "once", "请确认", "group", [], undefined, undefined, refs, mention ? ["小王"] : undefined)
    await vi.waitFor(() => expect(f.delivered()).toHaveLength(3))
    const posts = () => f.client.submitReply.mock.calls.map(([r]) => r)
      .filter(r => r.conversationKey === "项目群").map(r => r.message)
    expect(posts().map(post => post.mentionMemberRefs)).toEqual([refs, undefined])
    expect(f.received[0].threadId).toBe(config.mainThreadId)
    await f.host.sendProjectMessage("alpha", { botId: f.bot.id, requestId: "next", message: "继续讨论" })
    await vi.waitFor(() => expect(f.delivered()).toHaveLength(4))
    expect(posts()).toHaveLength(2)
    expect(f.store.imGateway.publicationMode(id)).toBe(mode)
    expect(f.errors).not.toHaveBeenCalled()
  })

  it("keeps project sidebar assignments local even when a group is connected", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const project = await f.host.ensureProjectMainThread("alpha")
    const group = await f.bind("alpha", "群甲", "sidebar-bind")
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "sync_conversation")
    const input = { botId: f.bot.id, operationId: "sidebar", projectMainThreadId: project.mainThreadId!,
      title: "本地核对", goal: "核对" }
    const { work, task } = await f.host.createWork(input)
    expect(task.mockSource).toBeUndefined()
    expect(f.host.listWorks(f.bot.id, undefined, "", project.mainThreadId!).items.map(w => w.id)).toEqual([work.id])
    const board = f.store.getBoardWork(work.id)
    expect(board.syncToGroup).toBe(false)
    f.transition(board, "in_review")
    expect(f.database.prepare("SELECT work_id FROM bot_work_im_pushes").all()).toEqual([])
    expect(f.delivered()).toEqual([])
    await expect(f.host.createWork({ ...input, operationId: "skill", workspace: { kind: "project", projectId: "alpha" },
      explicitSkill: { name: "review", path: "/skills/review/SKILL.md" } })).rejects.toThrow("群消息输入框")
  })

  it("never redirects a project composer draft when a group was bound while editing", async () => {
    const f = fixture()
    await f.prepare()
    const project = await f.host.ensureProjectMainThread("alpha")
    const group = await f.bind("alpha", "群甲", "bind-while-editing")
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "sync_conversation")
    await expect(f.host.sendProjectMessage("alpha",
      { botId: f.bot.id, requestId: "private-draft", message: "尚未确认的草稿" },
      project.mainThreadId!)).rejects.toThrow("群消息输入框")
    expect(f.delivered()).toEqual([])
    expect(f.store.pendingTasksForThread(project.mainThreadId!)).toEqual([])
  })

  it("C01 rejects a group established by another Space and replaces the old grant only after proof activation", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const dm = await f.bind(null, "本人私聊", "dm")
    const original = await f.bind("alpha", "群甲", "old")
    expect(original.state).toBe("active")
    const conflicting = await f.bind("beta", "群甲", "conflicting")
    expect(conflicting.localError).toBe("该招乎群已绑定到其他项目，同一群聊不能跨项目共用。")
    expect(f.remote.get(conflicting.id)?.state).toBe("revoked")
    expect(f.host.getProjectConfig("beta")?.imChannels).toBeUndefined()
    const draft = await f.draft("alpha", "保留任务")
    const work = await f.host.startWork(op(draft, "start"))
    const task = f.store.pendingTasksForThread(work.threadId)[0]
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "waiting_user")
    expect(f.store.recordWorkUserInput({ requestId: "pending", workId: work.id, taskId: task.id,
      expectedBoardEpoch: work.boardEpoch, bindingId: f.scopeId(original.id), payload: {
        requestId: "pending", threadId: work.threadId, questions: [], createdAt: "2026-12-02 10:00:00"
      } })).toBe(true)
    const pending = await f.service.create(f.bot.id, "group", "replacement", undefined, {
      mode: "space_connect", spaceId: work.spaceId!, projectId: "alpha", replaceBindingId: original.id
    })
    expect(f.remote.get(original.id)?.state).toBe("active")
    expect(f.host.getProjectConfig("alpha")?.imChannels?.[0]?.bindingId).toBe(f.scopeId(original.id))
    f.remote.set(pending.id, { ...pending, state: "active", conversationKey: "群替换" })
    await f.service.list(f.bot.id)
    expect(f.remote.get(original.id)?.state).toBe("revoked")
    expect(f.host.getBot(f.bot.id).threadContext).toBeUndefined()
    expect(f.host.imGateway.personalGrant(f.bot.id)?.binding.id).toBe(dm.id)
    expect(f.get(work)).toMatchObject({ spaceId: work.spaceId, parentThreadId: work.parentThreadId, boardStatus: "blocked" })
    expect(f.store.getPendingWorkUserInput(work.id)?.requestId).toBe("pending")
    expect(f.host.workUserInputImFeedback({ requestId: "pending" }, "owner", "群甲"))
      .toBe("该问题所属的项目群连接已变化，请回到桌面任务看板处理。")
    expect(f.database.prepare("SELECT status FROM bot_work_im_pushes WHERE binding_id=?").get(f.scopeId(original.id)))
      .toMatchObject({ status: "revoked" })
    const groups = f.host.snapshot().imConversations!
    expect(groups.find(group => group.bindingId === original.id)?.threadId).not.toBe(work.parentThreadId)
    expect(groups.find(group => group.bindingId === pending.id)?.threadId).toBe(work.parentThreadId)
    await f.service.unbindSpaceImChannel("alpha", "group")
    expect(f.host.getProjectConfig("alpha")?.imChannels).toBeUndefined()
    expect(f.store.getPendingWorkUserInput(work.id)?.requestId).toBe("pending")
  })

  it("同步已完成特性不补发历史通知，换绑后的新完成事件只通知当前群", async () => {
    const f = fixture()
    await f.prepare()
    const original = await f.bind("alpha", "原群", "before")
    const old = f.store.ensureFeatureWork("alpha", "old", "已完成特性")
    const active = f.store.ensureFeatureWork("alpha", "active", "当前特性")
    const archived = f.store.ensureFeatureWork("alpha", "archived", "归档特性")
    f.host.syncFeatureProgress("alpha", "archived", "in_progress")
    f.host.syncFeatureProgress("alpha", "archived", "archived")
    expect(f.get(archived).boardStatus).toBe("done")
    await f.host.syncProjectFeatures("alpha", [
      { slug: "old", featureStatus: "done" }, { slug: "active", featureStatus: "in_progress" }
    ])
    expect(f.get(old).boardStatus).toBe("done")
    const replacement = await f.bind("alpha", "新群", "after", original.id)
    const pushes = () => f.database.prepare("SELECT work_id,binding_id,milestone FROM bot_work_im_pushes").all()
    expect(pushes()).toEqual([])
    f.host.syncFeatureProgress("alpha", "active", "done")
    f.host.syncFeatureProgress("alpha", "active", "done")
    expect(pushes()).toEqual([{ work_id: active.id, binding_id: f.scopeId(replacement.id), milestone: "done" }])
  })

  it.each(["目录刷新", "阶段事件"])("%s先发现特性完成时，每轮只推送一次", async (first) => {
    const f = fixture()
    await f.prepare()
    await f.bind("alpha", "项目群", "bind")
    const work = f.store.ensureFeatureWork("alpha", "sort", "排序")
    const catalog = (featureStatus: "in_progress" | "done") =>
      f.host.syncProjectFeatures("alpha", [{ slug: "sort", featureStatus }])
    const completed = () => f.host.syncFeatureProgress("alpha", "sort", "done", "event")
    const pushes = f.database.prepare("SELECT milestone FROM bot_work_im_pushes WHERE work_id=?")

    await catalog("in_progress")
    if (first === "目录刷新") await catalog("done")
    else completed()
    expect(pushes.all(work.id)).toEqual([{ milestone: "done" }])
    await catalog("done")
    completed()
    expect(pushes.all(work.id)).toHaveLength(1)

    await catalog("in_progress")
    await catalog("done")
    expect(pushes.all(work.id)).toHaveLength(2)
  })

  it("首次收到明确的完成事件也推送，不补发首次加载时已完成的特性", async () => {
    const f = fixture()
    await f.prepare()
    await f.bind("alpha", "项目群", "bind")
    const active = f.store.ensureFeatureWork("alpha", "active", "当前特性")
    f.store.ensureFeatureWork("alpha", "old", "已完成特性")
    f.host.syncFeatureProgress("alpha", "active", "done", "event")
    await f.host.syncProjectFeatures("alpha", [
      { slug: "active", featureStatus: "done" }, { slug: "old", featureStatus: "done" }
    ])
    expect(f.database.prepare("SELECT work_id FROM bot_work_im_pushes").all()).toEqual([{ work_id: active.id }])
  })

  it("按通知类型和渠道统一过滤多个项目，保留普通任务的单卡限制", async () => {
    const f = fixture()
    await f.prepare()
    const dm = await f.bind(null, "本人", "personal")
    expect(f.host.getImNotificationSettings()).toEqual({
      attention: "group",
      featureProgress: { group: true, dm: true },
      featureReply: { group: false, dm: false }
    })
    f.host.setImNotification("attention", "dm", true)
    expect(f.host.getImNotificationSettings().attention).toBe("dm")
    f.host.setImNotification("attention", "group", true)
    expect(f.host.getImNotificationSettings().attention).toBe("group")
    f.host.setImNotification("featureProgress", "group", false)
    f.database.prepare("UPDATE bot_im_bindings SET publication_mode='manual' WHERE id=?").run(f.scopeId(dm.id))
    for (const project of projectIds) {
      await f.bind(project, "项目群" + project, "bind-" + project)
      await f.host.setSpaceImDmSync(project, true)
      const feature = f.store.ensureFeatureWork(project, "sort", "排序")
      f.host.syncFeatureProgress(project, "sort", "in_progress")
      f.host.syncFeatureProgress(project, "sort", "done")
      expect(f.get(feature).boardStatus).toBe("done")
      const task = await f.draft(project, "task-" + project)
      f.transition(task, "blocked")
      const privateTask = await f.draft(project, "private-" + project, false)
      f.transition(privateTask, "blocked")
      const pushes = f.database.prepare("SELECT work_id,channel_type FROM bot_work_im_pushes WHERE space_id=? ORDER BY channel_type")
      expect(pushes.all(feature.spaceId)).toEqual([
        { work_id: feature.id, channel_type: "dm" }, { work_id: task.id, channel_type: "dm" },
        { work_id: task.id, channel_type: "group" }
      ])
    }
  })

  it("只迁移群设置，旧私聊开关不影响本人接收，项目特性设置保持不变", async () => {
    const f = fixture()
    await f.prepare()
    const dm = await f.bind(null, "本人", "legacy-private")
    const group = await f.bind("alpha", "原群", "legacy-group")
    await f.host.setSpaceImDmSync("alpha", true)
    f.service.stop()
    const id = f.scopeId(group.id)
    const reopen = () => new BotStore(f.db)
    f.database.exec(`DELETE FROM bot_work_commands WHERE command_id IN ('migration:project-group-sync','migration:binding-sync-policy');
      INSERT OR REPLACE INTO bot_im_notifications VALUES
        ('appChat','group',1),('taskProgress','group',0),('appChat','dm',0),('taskProgress','dm',1),
        ('featureReply','dm',1)`)
    const migrated = reopen()
    expect(migrated.imGateway.publicationMode(id)).toBe("conversation_only")
    expect(migrated.imGateway.personalStatuses()[0]).toMatchObject({ bindingId: dm.id, publicationMode: "sync_conversation" })
    expect(migrated.getImNotificationSettings().featureReply.dm).toBe(true)
    expect(migrated.imGateway.groupConversations().find(c => c.id === id)?.publicationMode).toBe("conversation_only")
    expect(() => migrated.requireDesktopProjectThread(f.bot.id, migrated.requireProjectConfig("alpha").mainThreadId!)).toThrow()
    migrated.setGroupPublicationMode(f.bot.id, id, "key_updates")
    const restored = reopen()
    expect(restored.imGateway.publicationMode(id)).toBe("key_updates")
    expect(restored.imGateway.personalStatuses()[0].publicationMode).toBe("sync_conversation")
    expect(restored.getImNotificationSettings()).not.toHaveProperty("taskProgress")
  })

  it("手动汇报只撤回当前项目当前渠道的普通任务通知，保留特性和其他群", async () => {
    const f = fixture()
    await f.prepare()
    const alpha = await f.bind("alpha", "群甲", "alpha")
    await f.bind("beta", "群乙", "beta")
    const a = await f.draft("alpha", "a")
    const b = await f.draft("beta", "b")
    f.transition(a, "blocked")
    f.transition(b, "blocked")
    const feature = f.store.ensureFeatureWork("alpha", "review", "复核")
    f.host.syncFeatureProgress("alpha", "review", "in_progress")
    f.host.syncFeatureProgress("alpha", "review", "done")
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(alpha.id), "manual")
    const pending = f.database.prepare("SELECT work_id FROM bot_work_im_pushes WHERE status='pending'").all()
    expect(pending.map(row => row.work_id).sort()).toEqual([b.id, feature.id].sort())
  })

  it("发送前重新检查通知设置", async () => {
    const f = fixture()
    await f.prepare()
    const group = await f.bind("alpha", "项目群", "results")
    const work = await f.draft("alpha", "queued")
    f.transition(work, "in_review")
    const [push] = f.host.pendingWorkImPushes("realm", "owner", [])
    expect(f.host.workImRoute(push)).toBeDefined()
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "manual")
    expect(f.host.workImRoute(push)).toBeUndefined()
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "key_updates")
    expect(f.host.pendingWorkImPushes("realm", "owner", [])).toEqual([])
  })

  it("项目群换绑和解绑不改变运行中或等待回答的特性会话", async () => {
    const f = fixture()
    await f.prepare()
    const group = await f.bind("alpha", "原群", "original")
    const work = f.store.insertBoardDraft({ projectId: "alpha", featureSlug: "sort",
      requestKey: "feature", title: "排序", goal: "实现排序" })
    const owner = f.store.features.owner(workFeatureOwnerId(work.id))
    const turns = f.host.featureTurns
    const turn = turns.begin(owner, "session", "operation")
    await f.bind("alpha", "新群", "next", group.id)
    expect(turn.signal.aborted).toBe(false)
    expect(turns.phase("session")).toBe("running")
    turns.setPhase("session", "operation", "question")
    await f.service.unbindSpaceImChannel("alpha", "group")
    expect(turn.signal.aborted).toBe(false)
    expect(turns.phase("session")).toBe("question")
    turn.release()
  })

  it("C01 permits separate Bot grants for the same group in one Space and fences old group model history", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const original = await f.bind("alpha", "共享群", "owner")
    const spaceId = f.host.getProjectConfig("alpha")!.spaceId
    const second = f.store.create({ name: "同空间第二 Bot", instructions: "", color: "#123456", modelRef: null })
    const secondGrant = f.store.imGateway.register("realm", "owner", { ...original, id: "second-bot", botId: second.id })
    f.store.linkSpaceImGroup(spaceId, secondGrant)
    expect(f.store.spaceImChannels(spaceId, f.bot.id)[0].conversationKey).toBe("共享群")
    expect(f.store.spaceImChannels(spaceId, second.id)[0].conversationKey).toBe("共享群")
    expect(() => f.store.linkSpaceImGroup(f.host.getProjectConfig("beta")!.spaceId, secondGrant)).toThrow("同一群聊不能跨项目共用")
    const old = f.store.sendImConversation(f.bot.id, f.scopeId(original.id), "old", "旧群原始流水")
    const next = await f.bind("alpha", "新群", "new", original.id)
    const fresh = f.store.sendImConversation(f.bot.id, f.scopeId(next.id), "new", "新群问题")
    const oldRequest = f.store.getTask(old.targetTaskId).requestId
    const newRequest = f.store.getTask(fresh.targetTaskId).requestId
    const messages = [
      new HumanMessage({ id: oldRequest, content: "旧群原始流水" }),
      new AIMessage("旧群独有资料"),
      new HumanMessage({ id: newRequest, content: "新群问题" }),
      new ToolMessage({ content: "新群结果", tool_call_id: "call" })
    ]
    expect(selectSpaceGroupHistory(messages, ids => f.store.spaceGroupHistoryRequests(f.bot.id, f.scopeId(next.id), ids)))
      .toEqual(messages.slice(2))
  })

  it("routes a project DM and group to one App conversation and mirrors owner messages only when enabled", async () => {
    const f = fixture()
    await f.prepare()
    const config = f.host.getProjectConfig("alpha")!
    const dm = await f.service.create(f.bot.id, "dm", "private", undefined,
      { mode: "space_connect", projectId: "alpha", spaceId: config.spaceId })
    f.remote.set(dm.id, { ...dm, state: "active", conversationKey: "本人" })
    const personal = (await f.service.list(f.bot.id)).items.find(item => item.id === dm.id)!
    expect(personal.spaceProjectId).toBe("alpha")
    expect(f.host.snapshot().personalIm).toEqual([{ botId: f.bot.id, connected: true, projectId: "alpha",
      bindingId: dm.id, bindingVersion: dm.version, publicationMode: "sync_conversation" }])
    const group = await f.bind("alpha", "群甲", "alpha")
    const threadId = f.host.getProjectConfig("alpha")!.mainThreadId!
    f.advanceClock(1000)
    await f.send(personal, "private-in", "本人发来")
    await f.send(group, "group-in", "群里发来")
    const rows = (id: string) => f.database.prepare("SELECT binding_id FROM bot_im_outbox WHERE source_task_id=? ORDER BY queue_seq").all(id)
      .map(row => row.binding_id)
    const check = async (message: string, targets: string[]) => {
      await vi.waitFor(() => {
        const task = f.received.find(item => item.message === message)!
        expect(task).toMatchObject({ threadId, spaceId: config.spaceId })
        expect(rows(task.id)).toEqual(targets.map(id => f.scopeId(id)))
      })
    }
    await check("本人发来", [dm.id])
    await check("群里发来", [group.id])
    await f.host.sendProjectMessage("alpha", { botId: f.bot.id, requestId: "app1", message: "只同步给本人" })
    await check("只同步给本人", [dm.id])
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "sync_conversation")
    await f.send(personal, "private-synced", "本人同步到群")
    await check("本人同步到群", [group.id, group.id, dm.id])
    f.host.sendImConversation(f.bot.id, f.scopeId(group.id), "app2", "同时同步")
    await check("同时同步", [group.id, group.id, dm.id])
    await f.host.setSpaceImDmSync("alpha", false)
    expect(f.host.snapshot().personalIm).toEqual([{ botId: f.bot.id, connected: true,
      bindingId: personal.id, bindingVersion: personal.version, publicationMode: "sync_conversation" }])
    await f.send(personal, "main-in", "回到主对话")
    await vi.waitFor(() => expect(f.received.find(item => item.message === "回到主对话")?.threadId).toBe(f.bot.threadId))
  })

  it("keeps an in-flight project DM and its mention scope out of a replacement group", async () => {
    const f = fixture()
    await f.prepare()
    const dm = await f.bind(null, "本人", "private")
    const group = await f.bind("alpha", "原群", "original")
    const project = await f.host.setSpaceImDmSync("alpha", true)
    f.host.setGroupPublicationMode(f.bot.id, f.scopeId(group.id), "sync_conversation")
    const permit = f.client.acquireBotPermit.getMockImplementation()!
    f.client.acquireBotPermit.mockImplementationOnce(async request => {
      const next = await f.bind("alpha", "新群", "replacement", group.id)
      f.host.setGroupPublicationMode(f.bot.id, f.scopeId(next.id), "sync_conversation")
      return permit(request)
    })
    await f.send(dm, "before", "换群之前")
    await vi.waitFor(() => expect(f.received[0]?.threadId).toBe(project.mainThreadId))
    expect(f.store.mentionTarget(f.received[0])).toBeUndefined()
    await f.send(dm, "after", "换群之后")
    await vi.waitFor(() => expect(f.received[1] && f.store.getTask(f.received[1].id).state).toBe("completed"))
    expect(f.database.prepare("SELECT text FROM bot_im_outbox WHERE binding_id!=? ORDER BY queue_seq")
      .all(f.scopeId(dm.id)).map(r => r.text)).toEqual(["来自招乎私聊的消息\n---\n换群之后", "已读取本项目"])
    expect(f.errors).not.toHaveBeenCalled()
  })

  it("解绑项目私聊时撤销私聊授权，保留项目群和会话，不转到 Bot 页面的对话", async () => {
    const f = fixture()
    await f.prepare()
    const dm = await f.bind(null, "本人", "private")
    const group = await f.bind("alpha", "群甲", "group")
    const project = await f.host.setSpaceImDmSync("alpha", true)
    const result = await f.service.unbindSpaceImChannel("alpha", "dm")
    expect(result.mainThreadId).toBe(project.mainThreadId)
    expect(result.imChannels).toEqual([expect.objectContaining({ externalBindingId: group.id, state: "active" })])
    expect(f.remote.get(dm.id)?.state).toBe("revoked")
    expect(f.host.imGateway.personalGrant(f.bot.id)).toBeNull()
    expect(f.host.snapshot().personalIm).toEqual([])
    await f.service.list(f.bot.id)
    await f.send(dm, "after-unbind", "解绑后的私聊")
    await f.send(group, "still-active", "群里继续")
    await vi.waitFor(() => expect(f.received.map(task => task.message)).toEqual(["群里继续"]))
    expect(f.received[0].threadId).toBe(project.mainThreadId)
  })

  it("moves an owner DM between dedicated group, project and main without carrying over either group", async () => {
    const f = fixture()
    await f.prepare()
    const dm = await f.bind(null, "本人", "private-move")
    const group = await f.bind("alpha", "项目群", "project-group")
    const independent = await f.service.create(f.bot.id, "group", "independent")
    f.remote.set(independent.id, { ...independent, state: "active", conversationKey: "日常群" })
    await f.service.list(f.bot.id)
    const target = { id: f.scopeId(independent.id), version: independent.version }
    await expect(f.host.movePersonal(dm, { id: f.scopeId(group.id), version: group.version })).rejects.toThrow()
    await f.host.movePersonal(dm, target)
    await f.host.movePersonal({ ...dm, dmGroup: target }, undefined, "alpha")
    expect(f.store.personalThread(f.scopeId(dm.id), f.bot.id)).toBe(f.host.getProjectConfig("alpha")!.mainThreadId)
    await f.host.movePersonal({ ...dm, spaceProjectId: "alpha" }, target)
    expect(f.host.getProjectConfig("alpha")?.imChannels?.map(c => c.channelType)).toEqual(["group"])
    const linked = (await f.service.list(f.bot.id)).items.find(b => b.id === dm.id)!
    expect(linked.dmGroup).toEqual(target)
    await f.host.movePersonal(linked)
    expect(f.store.personalThread(f.scopeId(dm.id), f.bot.id)).toBe(f.bot.threadId)
    expect(f.remote.get(group.id)?.state).toBe("active")
    expect(f.remote.get(independent.id)?.state).toBe("active")
  })

  it.each(["project", "dedicated"] as const)("linking the main group never moves the DM selected for a %s conversation", async destination => {
    const f = fixture()
    await f.prepare()
    const botId = f.bot.id
    const dm = await f.bind(null, "本人", "owner")
    const personal = f.scopeId(dm.id)
    const projectGroup = await f.bind("alpha", "项目群", "project")
    const dedicated = await f.service.create(botId, "group", "separate")
    f.remote.set(dedicated.id, { ...dedicated, state: "active", conversationKey: "独立群" })
    await f.service.list(botId)
    const independent = { id: f.scopeId(dedicated.id), version: dedicated.version }
    if (destination === "project") await f.host.movePersonal(dm, undefined, "alpha")
    else await f.host.movePersonal(dm, independent)
    const expected = f.store.personalThread(personal, botId)
    const selected = f.host.snapshot().personalIm
    const main = await f.service.create(botId, "group", "main", undefined, { mode: "connect_current" })
    f.remote.set(main.id, { ...main, state: "active", conversationKey: "主对话群" })
    await f.service.list(botId)
    const groupId = f.scopeId(main.id)
    f.host.setGroupPublicationMode(botId, groupId, "sync_conversation")
    f.advanceClock(1000)
    expect(f.host.snapshot().personalIm).toEqual(selected)
    expect(f.host.snapshot().imConversations?.find(c => c.id === groupId)?.ownerDm).toBeUndefined()
    await f.send(dm, "private", "只发给原会话")
    await vi.waitFor(() => expect(f.received.find(t => t.message === "只发给原会话")?.threadId).toBe(expected))
    expect(f.store.personalThread(personal, botId)).toBe(expected)
    expect(f.database.prepare("SELECT 1 FROM bot_im_outbox WHERE binding_id=?").get(groupId)).toBeUndefined()
    await f.service.revoke(botId, main.id, main.version)
    expect(f.host.snapshot().personalIm).toEqual(selected)
    expect(f.store.personalThread(personal, botId)).toBe(expected)
    expect(f.remote.get(projectGroup.id)?.state).toBe("active")
    expect(f.remote.get(dm.id)?.state).toBe("active")
  })

  it("C02 moves the personal DM to one project without changing the previous project group", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const personal = await f.bind(null, "本人会话", "dm")
    await f.bind("alpha", "群甲", "alpha")
    await f.host.setSpaceImDmSync("alpha", true)
    await f.host.setSpaceImDmSync("beta", true)
    const alpha = await f.host.startWork(op(await f.draft("alpha", "甲的卡"), "start-alpha"))
    const beta = await f.host.startWork(op(await f.draft("beta", "乙的卡"), "start-beta"))
    f.transition(alpha, "blocked")
    f.transition(beta, "blocked")
    await f.service.unbindSpaceImChannel("alpha", "dm")
    expect(f.host.getProjectConfig("alpha")?.imChannels?.find(channel => channel.channelType === "dm")?.syncEnabled).toBeUndefined()
    expect(f.host.getProjectConfig("beta")?.imChannels?.find(channel => channel.channelType === "dm")?.syncEnabled).toBe(true)
    expect(f.host.imGateway.personalGrant(f.bot.id)?.binding.id).toBe(personal.id)
    await f.service.deliverWorkPushes()
    expect(f.delivered()).toEqual(expect.arrayContaining([
      { conversation: "群甲", text: expect.stringContaining("甲的卡") },
      { conversation: "本人会话", text: expect.stringContaining("[审批项目乙]") }
    ]))
    expect(f.delivered().filter(message => message.conversation === "本人会话")).toHaveLength(1)
    expect(f.host.getBot(f.bot.id).threadContext).toBeUndefined()
  })

  it("C03 sends zero Space notifications through a personal binding without a subscription", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    await f.bind(null, "本人会话", "dm")
    const work = await f.host.startWork(op(await f.draft("alpha", "桌面卡"), "start"))
    f.transition(work, "blocked")
    f.transition(work, "in_review")
    f.transition(work, "done")
    await f.service.deliverWorkPushes()
    expect(f.client.submitReply).not.toHaveBeenCalled()
  })

  it.each(["answered", "revoked", "waiting", "failed-before-answer"] as const)(
    "never lets a question (%s) block other work in the same group", async scenario => {
      const f = fixture()
      f.pauseWork()
      await f.prepare()
      const group = await f.bind("alpha", "群甲", "alpha")
      const bindingId = f.scopeId(group.id)
      const a = await f.host.startWork(op(await f.draft("alpha", "甲卡"), "start-alpha"))
      const b = await f.host.startWork(op(await f.draft("alpha", "乙卡"), "start-beta"))
      const requestId = "pending"
      const task = f.store.pendingTasksForThread(a.threadId)[0]
      f.store.transition(task.id, "running")
      f.store.transition(task.id, "waiting_user")
      expect(f.store.recordWorkUserInput({ requestId, workId: a.id, taskId: task.id,
        expectedBoardEpoch: a.boardEpoch, bindingId,
        payload: { requestId, threadId: a.threadId, questions: [{ id: "a", question: "选择", header: "test", options: [] }],
          createdAt: "2026-12-02 10:00:00" }
      })).toBe(true)
      if (scenario === "failed-before-answer") f.store.finishWorkUserInputDelivery(requestId, bindingId, false)
      if (scenario === "answered" || scenario === "failed-before-answer") {
        expect(f.store.resolveLiveWorkUserInput({ requestId, answers: {} })).toBe(true)
        f.transition(a, "in_review")
      } else if (scenario === "revoked") f.transition(a, "done")
      f.transition(b, "blocked")
      const deliver = async () => {
        for (let i = 0; i < 3; i++) await f.service.deliverWorkPushes()
      }
      await deliver()
      expect(f.delivered().map(item => item.text)).toEqual([
        ...(scenario === "waiting" ? [] : [expect.stringContaining(scenario === "revoked" ? "甲卡 · 已完成" : "甲卡 · 待验收")]),
        expect.stringContaining("乙卡 · 已阻塞")
      ])
      // If the card failed only a still-live question can fall back to a text milestone.
      f.store.finishWorkUserInputDelivery(requestId, bindingId, false)
      f.store.finishWorkUserInputDelivery(requestId, bindingId, true)
      await deliver()
      expect(f.delivered().filter(item => item.text.includes("甲卡 · 已阻塞"))).toHaveLength(scenario === "waiting" ? 1 : 0)
      expect(f.database.prepare("SELECT status FROM bot_work_im_pushes WHERE work_id=? AND milestone='blocked'").get(a.id)?.status)
        .toBe(scenario === "waiting" ? "sent" : "revoked")
    }
  )

  it.each(["group", "dm"] as const)("only the original question channel can receive its fallback (%s)", async kind => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const group = await f.bind("alpha", "项目群", "team")
    const dm = await f.bind(null, "本人", "owner")
    await f.host.setSpaceImDmSync("alpha", true)
    f.host.setImNotification("attention", kind, true)
    const work = await f.host.startWork(op(await f.draft("alpha", "资料核对"), "start"))
    const task = f.store.pendingTasksForThread(work.threadId)[0]
    const bindingId = f.scopeId((kind === "dm" ? dm : group).id)
    expect(f.store.recordWorkUserInput({
      requestId: "pin", taskId: task.id, workId: work.id, expectedBoardEpoch: work.boardEpoch, bindingId,
      payload: { requestId: "pin", threadId: work.threadId, createdAt: "2026-12-02 10:00:00",
        questions: [{ id: "a", question: "核对哪一份？", header: "核对", options: [] }] }
    })).toBe(true)
    f.host.setImNotification("attention", kind === "dm" ? "group" : "dm", true)
    await f.service.deliverWorkPushes()
    expect(f.delivered()).toEqual([])
    f.store.finishWorkUserInputDelivery("pin", bindingId, false)
    await f.service.deliverWorkPushes()
    expect(f.delivered()).toEqual([{ conversation: kind === "dm" ? "本人" : "项目群",
      text: expect.stringContaining("核对哪一份") }])
  })

  it("enqueues a question fallback when it becomes deliverable, behind already waiting replies and notices", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const group = await f.bind("alpha", "群甲", "group")
    const bindingId = f.scopeId(group.id)
    const question = await f.host.startWork(op(await f.draft("alpha", "甲卡"), "a"))
    const other = await f.host.startWork(op(await f.draft("alpha", "乙卡"), "b"))
    const task = f.store.pendingTasksForThread(question.threadId)[0]
    expect(f.store.recordWorkUserInput({
      requestId: "question", taskId: task.id, workId: question.id, expectedBoardEpoch: question.boardEpoch, bindingId,
      payload: { requestId: "question", threadId: question.threadId, questions: [], createdAt: "2026-12-02 10:00:00" }
    })).toBe(true)
    const order = new ImDeliveryOrder((source, key) => source === "notification" ? f.service.headDeliveryOrder(key, source) : null)
    Object.assign(f.client, { deliveryOrder: order })
    const release = await order.acquire("群甲", "bot", nextImDeliveryOrder())
    const reply = order.acquire("群甲", "reply", nextImDeliveryOrder()).then(done => {
      const sent = f.delivered().length
      done()
      return sent
    })
    f.transition(other, "blocked")
    const notice = f.service.deliverWorkPushes()
    const head = f.service.headDeliveryOrder("群甲", "notification")
    f.store.finishWorkUserInputDelivery("question", bindingId, false)
    const after = f.service.headDeliveryOrder("群甲", "notification")
    release()
    expect(after).toBe(head)
    expect(await reply).toBe(0)
    await notice
    await f.service.deliverWorkPushes()
    expect(f.delivered().map(item => item.text)).toEqual([
      expect.stringContaining("乙卡 · 已阻塞"), expect.stringContaining("甲卡 · 已阻塞")
    ])
  })

  it("skips an offline backlog before limiting destination heads", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const offline = await f.bind("alpha", "群甲", "alpha")
    await f.bind("beta", "群乙", "beta")
    const first = await f.host.startWork(op(await f.draft("alpha", "积压卡"), "start-alpha"))
    const other = await f.host.startWork(op(await f.draft("beta", "新卡"), "start-beta"))
    f.host.setImOnline(f.bot.id, f.scopeId(offline.id), false)
    f.transition(first, "blocked")
    f.db.run(`WITH RECURSIVE tail(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM tail WHERE n<35)
      INSERT INTO bot_work_im_pushes
      SELECT p.id||n,p.work_id,p.space_id,p.bot_id,p.channel_type,p.binding_id,p.milestone,p.board_epoch,
        p.dedupe_key||n,p.status,p.payload_text,p.created_at,p.updated_at,p.queue_seq+n FROM bot_work_im_pushes p,tail`)
    f.transition(other, "blocked")
    await f.service.deliverWorkPushes()
    expect(f.delivered().map(message => message.conversation)).toEqual(["群乙"])
    expect(f.database.prepare("SELECT COUNT(*) AS n FROM bot_work_im_pushes WHERE status='pending'").get()?.n).toBe(36)
  })

  it("sends independent group milestones while a slow destination retains its own FIFO", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    await f.bind("alpha", "群甲", "alpha")
    await f.bind("beta", "群乙", "beta")
    const a = await f.host.startWork(op(await f.draft("alpha", "甲卡"), "start-alpha"))
    const b = await f.host.startWork(op(await f.draft("beta", "乙卡"), "start-beta"))
    let unblock!: () => void
    const paused = new Promise<void>(resolve => { unblock = resolve })
    f.client.submitReply.mockImplementationOnce(async () => {
      await paused
      return { state: "platform_unknown" }
    })
    f.transition(a, "blocked")
    f.transition(a, "in_review")
    f.transition(b, "blocked")
    const run = f.service.deliverWorkPushes()
    await f.service.deliverWorkPushes()
    expect(f.delivered().map(message => message.conversation)).toEqual(["群甲", "群乙"])
    f.transition(b, "in_review")
    await f.service.deliverWorkPushes()
    expect(f.delivered().map(message => message.conversation)).toEqual(["群甲", "群乙", "群乙"])
    unblock()
    await run
    await f.service.deliverWorkPushes()
    expect(f.delivered().map(message => message.conversation)).toEqual(["群甲", "群乙", "群乙", "群甲"])
    expect(f.delivered()[3].text).toContain("甲卡 · 待验收")
    expect(f.database.prepare("SELECT COUNT(*) AS n FROM bot_work_im_pushes WHERE status='failed'").get()?.n).toBe(1)
    expect(f.errors).not.toHaveBeenCalled()
  })

  it("orders an earlier milestone before a later reply even if the reply asks for the lane first", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    await f.bind("alpha", "群甲", "alpha")
    const a = await f.host.startWork(op(await f.draft("alpha", "甲卡"), "start-alpha"))
    const order = new ImDeliveryOrder((source, key) => source === "notification" ? f.service.headDeliveryOrder(key, source) : null)
    Object.assign(f.client, { deliveryOrder: order })
    f.transition(a, "blocked")
    const reply = order.acquire("群甲", "reply", nextImDeliveryOrder()).then(release => {
      const earlier = f.delivered()
      release()
      return earlier
    })
    await f.service.deliverWorkPushes()
    expect(await reply).toEqual([{ conversation: "群甲", text: expect.stringContaining("甲卡") }])
  })

  it("revalidates a queued milestone after waiting behind another reply to the same group", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    const group = await f.bind("alpha", "群甲", "alpha")
    const a = await f.host.startWork(op(await f.draft("alpha", "甲卡"), "start-alpha"))
    const order = new ImDeliveryOrder(() => null)
    const release = await order.acquire("群甲", "reply", 1)
    Object.assign(f.client, { deliveryOrder: order })
    f.transition(a, "blocked")
    const run = f.service.deliverWorkPushes()
    expect(f.delivered()).toEqual([])
    await f.service.revoke(f.bot.id, group.id, group.version)
    release()
    await run
    expect(f.delivered()).toEqual([])
    expect(f.database.prepare("SELECT status FROM bot_work_im_pushes").get()?.status).toBe("revoked")
  })

  it("C04 sends milestone transitions once, and only sends cancellations after actual prior delivery", async () => {
    const f = fixture()
    f.pauseWork()
    await f.prepare()
    await f.bind("alpha", "群甲", "alpha")
    const work = await f.host.startWork(op(await f.draft("alpha", "推送卡"), "start"))
    const silent = await f.host.startWork(op(await f.draft("alpha", "静默卡", false), "start-silent"))
    const neverPushed = await f.draft("alpha", "待办卡")
    for (const status of ["unchanged", "waiting_external"] as const)
      f.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", "in_progress",
        { lastCheck: { status, summary: "无进展", checkedAt: 1 } })
    await f.host.cancelWork(op(neverPushed, "cancel-unsent"))
    f.transition(silent, "blocked")
    await f.service.deliverWorkPushes()
    expect(f.delivered()).toHaveLength(0)
    f.transition(work, "blocked")
    await f.service.deliverWorkPushes()
    f.transition(work, "in_progress")
    f.transition(work, "blocked")
    await f.service.deliverWorkPushes()
    f.transition(work, "in_review")
    await f.service.deliverWorkPushes()
    f.transition(work, "done")
    await f.service.deliverWorkPushes()
    await f.service.deliverWorkPushes()
    expect(f.delivered().map(message => message.text.match(/· (已阻塞|待验收|已完成)/)?.[1]))
      .toEqual(["已阻塞", "待验收", "已完成"])
    const cancel = await f.host.startWork(op(await f.draft("alpha", "取消卡"), "start-cancel"))
    f.transition(cancel, "blocked")
    await f.service.deliverWorkPushes()
    await f.host.cancelWork(op(f.get(cancel), "cancel-sent"))
    await f.service.deliverWorkPushes()
    expect(f.delivered().at(-1)?.text).toContain("取消卡 · 已取消")
  })

  it("Cross-Space Golden E2E fences an old result, card and next wakeup when desktop cancels after resume", async () => {
    let finish: ((result: Awaited<ReturnType<BotRunLease["execute"]>>) => void) | undefined
    const f = fixture(async (task, _host, signal) => {
      if (!task.workId) return { state: "completed" }
      return new Promise(resolve => {
        finish = resolve
        signal.addEventListener("abort", () => resolve({ state: "completed", result: "旧轮次迟到结果" }), { once: true })
      })
    })
    await f.prepare()
    const group = await f.bind("alpha", "群甲", "group")
    await f.bind(null, "本人会话", "dm")
    await f.host.setSpaceImDmSync("beta", true)
    const work = await f.host.startWork(op(await f.draft("alpha", "甲的审批"), "start"))
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"))
    const run = f.received.find(task => task.workId === work.id)!
    const bindingId = f.scopeId(group.id)
    for (const requestId of ["answered", "still-open"]) {
      expect(f.store.recordWorkUserInput({ requestId, workId: work.id, taskId: run.id,
        bindingId, expectedBoardEpoch: work.boardEpoch,
        payload: { requestId, threadId: work.threadId, questions: [], createdAt: "2026-12-02 10:00:00" } })).toBe(true)
      if (requestId === "answered") expect(f.store.resolveLiveWorkUserInput({ requestId, answers: {} })).toBe(true)
    }
    f.store.finishWorkUserInputDelivery("still-open", bindingId, true)
    const schedule = f.host.saveBoardWorkWakeup({ workId: work.id, frequency: "interval", intervalMinutes: 5,
      mode: "check_in", enabled: true })
    f.advanceClock(20 * 60_000)
    expect(f.store.fireSchedule(schedule, null)).toBeUndefined()
    expect(f.store.pendingTasksForThread(work.threadId).map(task => task.id)).toEqual([run.id])
    await f.host.cancelWork(op(f.get(work), "cancel-after-resume"))
    await vi.waitFor(() => expect(f.store.getTask(run.id).state).toBe("cancelled"))
    expect(f.get(work)).toMatchObject({ boardStatus: "cancelled", boardEpoch: work.boardEpoch + 1 })
    expect(f.host.workUserInputImFeedback({ requestId: "still-open" }, "owner", "群甲"))
      .toBe("该任务已结束或取消，问题已失效。")
    expect(() => f.host.boardAnswerQuestion(work.id, run.id, { requestId: "still-open", answers: {} })).toThrow("该问题已作答或已失效")
    expect(f.host.listBoardWorkWakeups(work.id)).toEqual([expect.objectContaining({ id: schedule.id, enabled: false, nextRunAt: null })])
    expect(f.store.fireSchedule(schedule, null)).toBeUndefined()
    expect(f.store.pendingTasksForThread(work.threadId)).toEqual([])
    await f.service.deliverWorkPushes()
    expect(f.delivered()).toEqual([{ conversation: "群甲", text: expect.stringContaining("甲的审批 · 已取消") }])
  })

  it("Cross-Space Golden E2E keeps inbound, App group chat, task, notification and memory scopes apart", async () => {
    let groupWorkId = ""
    let draftWorkId = ""
    const f = fixture(async (task, host) => {
      if (task.message === "推进项目草稿")
        host.sendWork({ taskId: task.id, callId: "send-draft", key: "send-draft" }, draftWorkId, "请开始原任务")
      if (task.message === "新建项目任务") {
        const { work } = await host.createWork({ botId: task.botId, operationId: "group-work",
          title: "群里交办", goal: "核对本项目交付" }, { taskId: task.id, callId: "group-work", key: "group-work" })
        groupWorkId = work.id
      }
      return { state: "completed", result: "已处理" }
    })
    await f.host.board.sidebar()
    expect(() => f.host.assertProjectWritable({ botId: f.bot.id, audience: "desktop" }, "alpha"))
      .toThrow("请先为项目「审批项目甲」指定负责 Bot，再到该项目的任务看板或「对话」页中操作。")
    await f.prepare()
    const alpha = await f.bind("alpha", "群甲", "alpha")
    const personal = await f.bind(null, "本人会话", "dm")
    const b = await f.host.ensureProjectMainThread("beta")
    const a = f.host.getProjectConfig("alpha")!
    await f.send(alpha, "group", "新建项目任务")
    await vi.waitFor(() => expect(groupWorkId).not.toBe(""))
    const groupTask = f.received.find(task => task.message === "新建项目任务")!
    expect(groupTask).toMatchObject({ threadId: a.mainThreadId, spaceId: a.spaceId })
    expect(f.store.getBoardWork(groupWorkId)).toMatchObject({ spaceId: a.spaceId, parentThreadId: a.mainThreadId,
      projectId: "alpha", syncToGroup: true })
    expect(f.store.getBoardWork(groupWorkId).source).toBeUndefined()
    const draft = await f.draft("alpha", "桌面草稿")
    draftWorkId = draft.id
    await f.send(alpha, "advance", "推进项目草稿")
    await vi.waitFor(() => expect(f.received.some(task => task.workId === draft.id)).toBe(true))
    expect(f.get(draft)).toMatchObject({ boardStatus: "in_progress", spaceId: a.spaceId })
    expect(f.received.find(task => task.workId === draft.id)).toMatchObject({
      origin: { kind: "work", projectGroupRequest: true }, spaceId: a.spaceId
    })
    f.host.sendImConversation(f.bot.id, f.scopeId(alpha.id), "app-chat", "来自项目 App")
    await f.send(personal, "owner", "私聊查询")
    await f.host.sendProjectMessage("beta", { botId: f.bot.id, requestId: "b-chat", message: "项目乙会话" })
    await vi.waitFor(() => expect(f.received.some(task => task.message === "项目乙会话")).toBe(true))
    const privateTask = f.received.find(task => task.message === "私聊查询")!
    const bTask = f.received.find(task => task.message === "项目乙会话")!
    const appTask = f.received.find(task => task.message === "来自项目 App")!
    expect(appTask).toMatchObject({ threadId: a.mainThreadId, spaceId: a.spaceId })
    expect(privateTask.threadId).toBe(f.bot.threadId)
    expect([groupTask, bTask, privateTask].map(botTaskAudience)).toEqual([`space:${a.spaceId}`, `space:${b.spaceId}`, "desktop"])
    expect(botMemoryContext(groupTask)).not.toEqual(botMemoryContext(bTask))
    expect(botMemoryContext(groupTask)).not.toEqual(botMemoryContext(privateTask))
    const directory = mkdtempSync(join(tmpdir(), "cmb-m4-memory-"))
    const memory = new BotMemoryService(directory)
    cleanups.push(async () => { await memory.close(); rmSync(directory, { recursive: true, force: true }) })
    for (const [task, name] of [[groupTask, "甲项目记忆"], [bTask, "乙项目记忆"], [privateTask, "本人私聊记忆"]] as const)
      memory.writeInContext(f.bot.id, { name, content: name }, botMemoryContext(task))
    expect([groupTask, bTask, privateTask].map(task => memory.forPrompt(f.bot.id, botMemoryContext(task)).map(item => item.name)))
      .toEqual([["甲项目记忆"], ["乙项目记忆"], ["本人私聊记忆"]])
    expect(() => f.host.assertProjectWritable({ botId: f.bot.id, audience: "desktop" }, "alpha"))
      .toThrow("请前往项目「审批项目甲」的任务看板或「对话」页，与负责 Bot（审批助手）发起此操作。")
    expect(() => f.host.assertProjectWritable({ botId: f.bot.id, audience: `space:${b.spaceId}` }, "alpha")).toThrow("不属于")
    const aWork = f.store.getBoardWork(groupWorkId)
    await f.host.setSpaceImDmSync("beta", true)
    const bWork = await f.draft("beta", "乙的阻塞")
    f.transition(aWork, "blocked")
    f.transition(bWork, "blocked")
    await f.service.deliverWorkPushes()
    expect(f.delivered()).toEqual(expect.arrayContaining([
      { conversation: "群甲", text: expect.stringContaining("群里交办 · 已阻塞") },
      { conversation: "本人会话", text: expect.stringContaining("[审批项目乙]") }
    ]))
    expect(f.delivered().some(message => message.conversation === "本人会话" && message.text.includes("群里交办"))).toBe(false)
    expect(f.host.snapshot().projectConversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ projectId: "alpha", threadId: a.mainThreadId, groupLabel: "群甲" }),
      expect.objectContaining({ projectId: "beta", threadId: b.mainThreadId })
    ]))
  })
})
