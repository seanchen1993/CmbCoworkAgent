import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"
import * as transcript from "../db"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import type { Message } from "../types"

const env = vi.hoisted(() => ({ root: "" }))
vi.mock("../storage", () => ({
  getDbPath: () => join(env.root, "threads.sqlite"),
  getMemorySessionOptInMigrationState: () => ({ migrated: true }),
  markMemorySessionOptInMigrated: vi.fn()
}))
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => env.root }))
beforeAll(async () => {
  env.root = mkdtempSync(join(tmpdir(), "group-stage-"))
  await transcript.initializeDatabase()
})
const databases: NativeSqliteAdapter[] = []
afterEach(() => databases.splice(0).forEach(db => db.close()))
afterAll(async () => {
  await transcript.closeDatabase()
  rmSync(env.root, { force: true, recursive: true })
})
function fixture() {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  databases.push(db)
  const store = new BotStore(db)
  const bot = store.create({ name: "Owner", instructions: "", color: "#123456", modelRef: null })
  function group(key: string) {
    const { id } = store.imGateway.register("realm", "owner", {
      id: key, botId: bot.id, kind: "group", label: key, state: "active", version: 1, conversationKey: key,
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString()
    })
    store.im.importImBinding({ id, botId: bot.id, kind: "group", label: key, channelKey: key, version: 1 })
    return id
  }
  return { db, store, bot, group }
}
function record(threadId: string, id: string, role: Message["role"], content: Message["content"], extra?: Partial<Message>) {
  transcript.upsertThreadMessages(threadId, [{ id, role, content, created_at: new Date(), ...extra }])
}

it("shares just the selected saved update from an ongoing work, one way, without exposing the work or creating a Bot turn", () => {
  const { store, bot, group } = fixture()
  const target = group("pay")
  const { task, work } = store.createWork({ botId: bot.id, operationId: "work", title: "核对账单", goal: "查账" })
  transcript.createThread(work.threadId, { botHostId: "local", botId: bot.id, botWorkId: work.id,
    botAudienceKey: "desktop", workspacePath: env.root })
  record(work.threadId, task.requestId, "user", "查一下账单")
  record(work.threadId, "update", "assistant", "<think>私下推理</think>已核对 10 笔，还差 2 笔。")
  record(work.threadId, "later", "assistant", "请稍等。")
  const source = { threadId: work.threadId, workId: work.id, messageId: "update" }
  const count = store.recentTasks().length
  const details = store.stageDetails(bot.id, source)
  expect(details.summary).toBe("已核对 10 笔，还差 2 笔。")
  const share = () => store.shareStage(bot.id, source, target, 1, details.fingerprint)
  expect(share()).toBe("queued")
  expect(share()).toBe("queued")
  const post = store.im.beginDelivery("text")!
  expect(post.text).toBe(details.summary)
  expect(store.im.history(bot.id, target).items[0].workId).toBeUndefined()
  store.im.delivered(post.id, "sent")
  expect(share()).toBe("accepted")
  expect(store.im.beginDelivery()).toBeNull()
  expect(store.getWork(bot.id, work.id).state).toBe("active")
  expect(store.recentTasks()).toHaveLength(count)
})

it.each([true, false])("shares one copy in the original group, with the automatic delivery first: %s", (automaticFirst) => {
  const { store, bot, group } = fixture()
  const pay = group("pay"), other = group("other")
  store.setGroupPublicationMode(bot.id, pay, "sync_conversation")
  const task = store.sendAppGroupConversation(bot.id, pay, "input", "核对进度", "sync")
  transcript.createThread(task.threadId, { botHostId: "local", botId: bot.id, workspacePath: env.root })
  record(task.threadId, task.requestId, "user", "核对进度")
  record(task.threadId, "stage", "assistant", "账单已核对")
  store.transition(task.id, "running")
  if (automaticFirst) store.settle(task.id, "completed", null, "账单已核对")
  const ref = { threadId: task.threadId, messageId: "stage" }
  const details = store.stageDetails(bot.id, ref)
  expect(details.replyBinding).toEqual({ id: pay, version: 1 })
  const share = (to: string, version: number) => store.shareStage(bot.id, ref, to, version, details.fingerprint)
  expect(() => share(other, 1)).toThrow()
  expect(() => share(pay, 2)).toThrow()
  expect(share(pay, 1)).toBe("queued")
  if (!automaticFirst) store.settle(task.id, "completed", null, "账单已核对")
  store.setGroupPublicationMode(bot.id, pay, "manual")
  expect(store.im.history(bot.id, pay).items.filter(item => item.text === details.summary)).toHaveLength(1)
  expect(store.im.beginDelivery("text")?.text).toBe(details.summary)
  record(task.threadId, "stage", "assistant", "更新后的正文")
  expect(() => share(pay, 1)).toThrow(/更新/)
  store.im.revoke(bot.id, pay, 1)
  expect(() => share(pay, 1)).toThrow()
})

it("keeps a locally written group update tied to the original connection when the same group reconnects", () => {
  const { db, store, bot, group } = fixture()
  const pay = group("pay")
  const task = store.sendAppGroupConversation(bot.id, pay, "local-input", "在 App 核对进度", "app")
  transcript.createThread(task.threadId, { botHostId: "local", botId: bot.id, workspacePath: env.root })
  record(task.threadId, task.requestId, "user", task.message)
  record(task.threadId, "local-stage", "assistant", "两笔已查明")
  const source = { threadId: task.threadId, messageId: "local-stage" }
  const preview = store.stageDetails(bot.id, source)
  expect(preview.replyBinding).toEqual({ id: pay, version: 1 })
  db.run("UPDATE bot_im_bindings SET grant_version=2 WHERE id=?", [pay])
  db.run("UPDATE bot_im_routes SET binding_json=json_set(binding_json,'$.version',2) WHERE id=?", [pay])
  expect(store.stageDetails(bot.id, source).replyBinding).toEqual(preview.replyBinding)
  expect(() => store.shareStage(bot.id, source, pay, 2, preview.fingerprint)).toThrow(/连接已变化/)
  expect(store.im.beginDelivery()).toBeNull()
})

it("rejects unowned transcripts, tool traces, user instructions and results that require approval", () => {
  const { store, bot, group } = fixture()
  group("pay")
  transcript.createThread(bot.threadId, { botId: bot.id, botHostId: "local", workspacePath: env.root })
  const parent = store.enqueue({ botId: bot.id, requestId: "parent", message: "等我确认后再发" })
  record(bot.threadId, parent.requestId, "user", parent.message)
  record(bot.threadId, "tool", "assistant", "", { tool_calls: [{ id: "call", name: "execute", args: {} }] })
  record(bot.threadId, "hidden", "assistant", "<think>私下的推理")
  const staged = (messageId: string) => store.stageDetails(bot.id, { threadId: bot.threadId, messageId })
  record(bot.threadId, "with-tools", "assistant", "还有两笔未到账。", { tool_calls: [{ id: "check", name: "execute", args: { cmd: "private command" } }] })
  expect(staged("with-tools").summary).toBe("还有两笔未到账。")
  expect(() => staged("tool")).toThrow()
  expect(() => staged("hidden")).toThrow()
  expect(() => staged(parent.requestId)).toThrow()
  store.transition(parent.id,"running")
  store.recordPreparedInput(parent.id, parent.message)
  const { task, work } = store.createWork({ botId: bot.id, operationId: "held", title: "账单", goal: "整理" },
    { taskId: parent.id, key: "held", callId: "held", delivery: { confirmBeforeSending: true } })
  transcript.createThread(work.threadId, { botHostId: "local", botId: bot.id, botWorkId: work.id,
    botAudienceKey: "desktop", workspacePath: env.root })
  record(work.threadId, task.requestId, "user", task.message)
  record(work.threadId, "heldReply", "assistant", "尚未获准的结果")
  const source = { threadId: work.threadId, workId: work.id, messageId: "heldReply" }
  expect(() => store.stageDetails(bot.id, source)).toThrow(/确认/)
  const foreign = store.create({ name: "Other", instructions: "", color: "#345678", modelRef: null })
  expect(() => store.stageDetails(foreign.id, source)).toThrow()
})

it("derives a pending question's audience from the turn and rechecks its original grant", () => {
  const { store, bot, group, db } = fixture()
  const room = group("original-room"), other = group("other-room")
  const main = store.sendAppGroupConversation(bot.id, room, "ask", "核对一下", "app")
  const work = store.createWork({ botId: bot.id, imConversationId: room, operationId: "ask-work", title: "核对", goal: "核对" }).task
  const privateWork = store.createWork({ botId: bot.id, operationId: "private", title: "私人核对", goal: "核对" }).task
  for (const task of [main, work]) expect(store.questionGroupTarget(task)?.id).toBe(room)
  expect(store.questionGroupTarget(privateWork)).toBeNull()
  expect(store.questionGroupTarget({ ...main, origin: { ...main.origin, appGroupBindingId: other } })).toBeNull()
  db.run("UPDATE bot_im_bindings SET grant_version=2 WHERE id=?", [room])
  for (const task of [main, work]) expect(store.questionGroupTarget(task)).toBeNull()
})
