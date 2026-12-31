import { parseSendBotMessage } from "../../shared/bots/validation"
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

function reviewedReport(mode: "private" | "group") {
  const { store, bot, group } = fixture()
  const target = group("product")
  const parent = mode === "group"
    ? store.sendAppGroupConversation(bot.id, target, "parent", "打开三个页面", "app")
    : store.enqueue({ botId: bot.id, requestId: "parent", message: "打开三个页面" })
  store.transition(parent.id, "running")
  store.recordPreparedInput(parent.id, parent.message)
  transcript.createThread(parent.threadId, { botId: bot.id, botHostId: "local", workspacePath: env.root })
  const { work, task } = store.createWork({ botId: bot.id, operationId: "pages", title: "浏览器检查", goal: "打开三个页面" },
    { taskId: parent.id, callId: "pages", key: "pages" })
  store.settle(parent.id, "completed", null)
  const publish = (run: typeof task, id: string, summary: string) => {
    store.transition(run.id, "running")
    store.recordPreparedInput(run.id, run.message)
    expect(store.armWorkResultReview(run.id, "same-incarnation", true, true)).toBe(true)
    const files = [1, 2, 3].map(index => ({
      name: id + "-" + index + ".png", filePath: "/work/" + index + ".png",
      attachmentPath: "/retained/" + id + "/" + index + ".png", size: index
    }))
    store.recordWorkResultEvidence(run.id, { callId: id, files, assistantMessageId: "files-" + id })
    store.settle(run.id, "completed", null, "执行完成", files)
    store.flushReplies()
    const review = store.recentTasks().find(item => item.origin.kind === "work_result" &&
      item.origin.review?.phase === "review" && item.origin.executionTaskId === run.id)!
    store.transition(review.id, "running")
    record(parent.threadId, review.requestId, "user", review.message)
    record(parent.threadId, "draft-" + id, "assistant", "内部草稿")
    record(parent.threadId, id, "assistant", summary + "\n[查看原任务结果](local-link)")
    const selected = files.map((_, fileIndex) => ({ sourceTaskId: run.id, callId: id, fileIndex }))
    store.commitWorkResultReview(review.id, null, selected, [], undefined, {
      filesSelected: true, messageId: id, finalText: summary
    })
    store.settle(review.id, "completed", null, summary)
    store.flushReplies()
    const publication = store.recentTasks().find(item => item.origin.kind === "work_result" &&
      item.origin.review?.phase === "publish" && item.origin.executionTaskId === run.id)!
    const source = { threadId: parent.threadId, messageId: id }
    expect(() => store.stageDetails(bot.id, source)).toThrow(/确认/)
    store.transition(publication.id, "running")
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    expect(() => store.stageDetails(bot.id, { ...source, messageId: "draft-" + id })).toThrow(/确认/)
    return { source, publicationId: publication.requestId }
  }
  const first = publish(task, "first", "三个页面均已加载")
  return { store, bot, group, work, target, publish, first }
}

it.each(["private", "group"] as const)("opens the selected report in the %s parent and sends only checked files", mode => {
  const { store, bot, group, work, target, publish, first } = reviewedReport(mode)
  if (mode === "group") expect(store.im.history(bot.id, target).items).toHaveLength(4)
  const next = store.enqueue({ botId: bot.id, workId: work.id, requestId: "again", message: "再检查一遍" })
  publish(next, "second", "第二轮检查完成")
  const details = store.stageDetails(bot.id, first.source)
  expect(details.summary).toBe("三个页面均已加载")
  expect(details.workResult).toEqual({ workId: work.id, messageId: first.publicationId,
    files: ["first-1.png", "first-2.png", "first-3.png"] })
  expect(() => store.shareStage(bot.id, first.source, target, 1, details.fingerprint)).toThrow(/任务结果/)
  const { workId, messageId } = details.workResult!
  if (mode === "group") {
    expect(details.groupScopeId).toBe(target)
    const other = group("other")
    expect(() => store.shareWorkResult(bot.id, workId, messageId, other, [0], 1)).toThrow(/无法/)
    expect(store.im.history(bot.id, other).items).toHaveLength(0)
    expect(store.im.history(bot.id, target).items).toHaveLength(0)
  }
  expect(() => store.shareWorkResult(bot.id, workId, messageId, target, [3], 1)).toThrow(/附件/)
  const share = () => store.shareWorkResult(bot.id, workId, messageId, target, [0, 2], 1)
  expect(share()).toBe("queued")
  expect(share()).toBe("queued")
  const items = store.im.history(bot.id, target).items
  expect(items.every(item => item.state === "pending")).toBe(true)
  expect(items.filter(item => item.text === details.summary)).toHaveLength(1)
  expect(items.flatMap(item => item.files?.map(file => file.name) ?? []).sort()).toEqual(["first-1.png", "first-3.png"])
})

it.each(["accepted", "pending"] as const)("does not resend an attempted report when sharing its files after a revision (%s)", state => {
  const { store, bot, work, target, publish, first } = reviewedReport("group")
  const body = store.im.beginDelivery("text")!
  store.im.delivered(body.id, state)
  const next = store.enqueue({ botId: bot.id, workId: work.id, requestId: "again", message: "再检查一遍" })
  publish(next, "second", "第二轮检查完成")
  const shared = store.shareWorkResult(bot.id, work.id, first.publicationId, target, [1], 1)
  expect(shared).toBe(state === "accepted" ? "queued" : "blocked")
  expect(store.im.beginDelivery("text")).toBeNull()
  const file = store.im.beginDelivery("file")
  if (state === "accepted") expect(file?.files?.map(item => item.name)).toEqual(["first-2.png"])
  else expect(file).toBeNull()
})

it("never reactivates a stopped report when the same attachment is selected for sharing", () => {
  const { store, bot, work, target, first } = reviewedReport("group")
  store.stopWorkDispatch(bot.id, work.id)
  expect(store.shareWorkResult(bot.id, work.id, first.publicationId, target, [1], 1)).toBe("blocked")
  expect(store.im.history(bot.id, target).items.map(item => item.state))
    .toEqual(["blocked", "blocked", "blocked", "blocked"])
})

it("recognizes a standalone published result even with no preceding user message", () => {
  const { store, bot } = fixture()
  transcript.createThread(bot.threadId, { botId: bot.id, botHostId: "local", workspacePath: env.root })
  const { work, task } = store.createWork({ botId: bot.id, operationId: "standalone", title: "核对", goal: "核对" })
  store.transition(task.id, "running")
  store.recordPreparedInput(task.id, task.message)
  store.armWorkResultReview(task.id, "incarnation")
  store.settle(task.id, "completed", null, "核对完毕")
  store.flushReplies()
  const review = store.recentTasks().find(item => item.origin.kind === "work_result" && item.origin.review?.phase === "review")!
  store.transition(review.id, "running")
  store.commitWorkResultReview(review.id, { kind: "ready", summary: "核对无误", evidenceIds: [] })
  store.settle(review.id, "completed", null)
  store.flushReplies()
  const publication = store.recentTasks().find(item => item.origin.kind === "work_result" && item.origin.review?.phase === "publish")!
  store.transition(publication.id, "running")
  record(bot.threadId, publication.requestId, "assistant", "核对无误")
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(store.stageDetails(bot.id, { threadId: bot.threadId, messageId: publication.requestId })).toMatchObject({
    summary: "核对无误", workResult: { workId: work.id, messageId: publication.requestId, files: [] }
  })
})

it.each(["private", "app", "sync"] as const)("stores the quote in the %s parent only, then forwards and returns the selected result", channel => {
  const { store, bot, group } = fixture()
  const room = group("quote")
  const other = group("other")
  const inGroup = channel !== "private"
  if (channel === "sync") store.setGroupPublicationMode(bot.id, room, "sync_conversation")
  const create = (operationId: string) => store.createWork({ botId: bot.id, operationId, title: "检查", goal: "检查页面",
    ...(inGroup ? { imConversationId: room } : {}) })
  const sibling = create("sibling")
  const { task, work } = create("target")
  store.transition(task.id, "running")
  store.transition(task.id, "completed")
  const ref = { botId: bot.id, workId: work.id, parentThreadId: work.parentThreadId, threadId: work.threadId,
    title: "过期的标题", group: inGroup ? { id: room, version: 1 } : undefined }
  const post = (workReference = ref) => channel === "private"
    ? store.enqueue(parseSendBotMessage({ botId: bot.id, requestId: "more", message: "再补一张截图", workReference }))
    : store.sendAppGroupConversation(bot.id, room, "more", "再补一张截图", channel, [], workReference)
  expect(() => post({ ...ref, workId: sibling.work.id })).toThrow(/引用|变化/)
  expect(() => post({ ...ref, threadId: sibling.work.threadId })).toThrow()
  expect(() => post({ ...ref, group: { id: other, version: 1 } })).toThrow()
  if (inGroup) {
    expect(() => post({ ...ref, group: undefined })).toThrow()
    expect(() => post({ ...ref, group: { id: room, version: 2 } })).toThrow()
  }
  expect(store.im.beginDelivery("text")).toBeNull()
  const parent = post()
  expect(post().id).toBe(parent.id)
  expect(() => post({ ...ref, workId: sibling.work.id, threadId: sibling.work.threadId })).toThrow()
  expect(parent.workId).toBeFalsy()
  expect(parent).toMatchObject({ threadId: work.parentThreadId, message: "再补一张截图",
    origin: { kind: "user", workReference: { workId: work.id, title: work.title } } })
  const origins = (bindingId?: string) => store.messageOrigins(bot.id, [parent.requestId], undefined, undefined, true, bindingId)
  expect(origins(inGroup ? room : undefined)[0].origin).toMatchObject({ workReference: { workId: work.id } })
  expect(origins(other)).toEqual([])
  if (inGroup) expect(origins()).toEqual([])
  expect(store.recentTasks().filter(t => t.workId === work.id)).toHaveLength(1)
  if (channel === "sync") {
    const item = store.im.beginDelivery("text")!
    expect(item).toMatchObject({ bindingId: room, text: expect.stringContaining("再补一张截图") })
    expect(item.text).not.toContain(work.id)
    store.im.delivered(item.id, "sent")
  }
  expect(store.im.beginDelivery("text")).toBeNull()
  store.transition(parent.id, "running")
  store.recordPreparedInput(parent.id, parent.message)
  const source = { taskId: parent.id, callId: "follow", key: "follow" }
  expect(() => store.sendWork(source, sibling.work.id, "继续")).toThrow(/引用/)
  const run = store.sendWork(source, work.id, "补截图")
  expect(store.sendWork(source, work.id, "补截图").id).toBe(run.id)
  expect(run).toMatchObject({ workId: work.id, threadId: work.threadId,
    origin: { kind: "work", sourceTaskId: parent.id, dispatch: "follow_up" } })
  expect(run.message).toContain("再补一张截图")
  expect(store.recentTasks().filter(t => t.workId === sibling.work.id)).toHaveLength(1)
  store.settle(parent.id, "completed", null)
  store.transition(run.id, "running")
  store.recordPreparedInput(run.id, run.message)
  expect(store.armWorkResultReview(run.id, "new-incarnation", true, true)).toBe(true)
  store.settle(run.id, "completed", null, "截图已补齐")
  store.flushReplies()
  const review = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.executionTaskId === run.id)
  expect(review?.threadId).toBe(work.parentThreadId)
  expect(review?.origin).toMatchObject({ workId: work.id })
})

it.each(["stopped", "completed"])("quoting a %s task does not resume it until an explicit, versioned send", state => {
  const { store, db, bot } = fixture()
  const { task, work } = store.createWork({ botId: bot.id, operationId: "old", title: "报表", goal: "查看报表" })
  store.transition(task.id, "running")
  store.transition(task.id, "completed")
  db.run("UPDATE bot_work_items SET state=?, dispatch_stopped=?, version=9 WHERE id=?",
    [state === "completed" ? "completed" : "active", Number(state === "stopped"), work.id])
  const workReference = { botId: bot.id, workId: work.id, title: work.title,
    parentThreadId: bot.threadId, threadId: work.threadId }
  const input = { botId: bot.id, requestId: "check", message: "为什么停止了？", workReference }
  expect(() => parseSendBotMessage({ ...input, workId: work.id })).toThrow(/引用/)
  const check = store.enqueue(parseSendBotMessage(input))
  store.transition(check.id, "running")
  store.settle(check.id, "completed", null, "这是上次的结果")
  expect(store.getWork(bot.id, work.id).version).toBe(9)
  expect(store.recentTasks().filter(t => t.workId === work.id)).toHaveLength(1)
  const change = store.enqueue({ ...input, requestId: "change", message: "换成昨天的数据" })
  store.transition(change.id, "running")
  store.recordPreparedInput(change.id, change.message)
  const send = (version?: number) => store.sendWork({ taskId: change.id, callId: "change", key: "change" }, work.id, "继续", version)
  expect(() => send()).toThrow()
  expect(() => send(8)).toThrow()
  expect(store.getWork(bot.id, work.id).version).toBe(9)
  expect(send(9).threadId).toBe(work.threadId)
  expect(store.getWork(bot.id, work.id).dispatchStopped).toBeFalsy()
  expect(store.getWork(bot.id, work.id).state).toBe("active")
})

it("preserves the parent topic after the live task leaves both the snapshot and the inbox", () => {
  const { store, db, bot } = fixture()
  const { work } = store.createWork({ botId: bot.id, operationId: "topic", title: "检查", goal: "检查页面" })
  const workReference = { botId: bot.id, workId: work.id, threadId: work.threadId, parentThreadId: bot.threadId, title: "检查" }
  const post = store.enqueue({ botId: bot.id, requestId: "quoted", message: "进展如何", workReference })
  store.transition(post.id, "running")
  store.transition(post.id, "completed")
  db.run("UPDATE bot_tasks SET updated_at=1,created_at=1 WHERE id=?", [post.id])
  for (let i = 0; i < 100; i++) {
    const item = store.enqueue({ botId: bot.id, requestId: "later-" + i, message: "你好" })
    store.transition(item.id, "running")
    store.transition(item.id, "completed")
  }
  expect(store.pruneTaskHistory()).toBeGreaterThan(0)
  expect(store.recentTasks().some(t => t.id === post.id)).toBe(false)
  expect(store.messageOrigins(bot.id, [post.requestId])[0]?.origin).toMatchObject({ workReference })
})
