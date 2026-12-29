import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import type { BotTask } from "../../shared/bots/contracts"
import { botGroupActiveTasks, botGroupQuestion } from "../../renderer/src/lib/bot-group-question"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { createForegroundWorkBudget } from "../agent/foreground-work-budget"
import { botDispatchFeedback } from "../agent/bot-dispatch-feedback"
import { LocalBotHost } from "./host"
import { BotStore } from "./store"
import { collaborationTurn } from "./collaboration-turn"
import { canDeliverBotFeedback, canSteerBotTask } from "./continuation"
import { createBotGroupDeliveryCheck } from "./group-delivery"
import { isBotCommunicationTurn } from "./prompt"
import { workUpdateAccess } from "./work-update-policy"

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release()
})
const plan = (t: BotTask) => ({ parentThreadId: t.threadId, title: "检查变更", goal: "继续检查，保留已有的测试结果" })
function room() {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  cleanup.push(() => db.close())
  const store = new BotStore(db)
  const make = (name: string) => store.create({ name, instructions: "", modelRef: null, color: "#188e87" })
  const a = make("协调"), b = make("开发")
  const group = store.saveGroup({ name: "协作", memberIds: [a.id, b.id] })
  const active = (t: BotTask) => store.transition(t.id, "running")
  const send = (requestId: string, botId = a.id) =>
    store.enqueue({ requestId, botId, message: "请检查变更" })
  const post = (requestId: string, botId = a.id) => {
    store.sendGroup({ groupId: group.id, requestId, text: "检查变更", targetBotIds: [botId] })
    return store.recentTasks().find(t => t.origin.kind === "group" && t.origin.messageId === requestId)!
  }
  return { a, b, store, db, group, active, send, post }
}

describe("App collaboration scheduling and return routes", () => {
  it("frees the recipient thread and queues exactly one reply behind a busy caller", async () => {
    const { store, a, b } = room()
    const unrelated = store.create({ name: "其他", instructions: "", modelRef: null, color: "#188e87" })
    const starts: BotTask[] = []
    let releaseWork!: () => void, releaseA!: () => void
    const workPending = new Promise<void>(r => { releaseWork = r })
    const callerPending = new Promise<void>(r => { releaseA = r })
    const settled = vi.fn()
    const answer = vi.fn(() => true)
    const host: LocalBotHost = new LocalBotHost(store, {
      onAvailable: () => () => {},
      onSettled: settled,
      pendingUserInput: t => ({
        requestId: "choose", botTaskId: t.id, threadId: t.threadId, createdAt: new Date().toISOString(),
        questions: [{ id: "type", header: "格式", question: "请选择格式", options: [] }]
      }),
      answerUserInput: answer,
      acquire: (_bot, task) => ({
        release: () => {},
        execute: async (_signal, waiting) => {
          starts.push(task)
          if (task.requestId === "root") host.delegate(task.id, b.id, "检查变更", "assign")
          if (collaborationTurn(task) === "assignment")
            return { state: "completed", collaborationExecution: plan(task) }
          if (task.workId) {
            expect(workUpdateAccess(task, store.getWork(b.id, task.workId))).toBe("report")
            waiting(true)
            await workPending
            waiting(false)
          }
          if (task.requestId === "busy") await callerPending
          return { state: "completed", result: task.workId ? "检查完成" : "已处理" }
        }
      })
    }, Number.POSITIVE_INFINITY) // Match the desktop host; thread leases still serialize each conversation.
    cleanup.push(async () => { releaseWork(); releaseA(); await host.stop() })
    host.send({ botId: a.id, requestId: "root", message: "交给开发" })
    await vi.waitFor(() => expect(starts.some(t => t.workId)).toBe(true))
    const worker = starts.find(t => t.workId)!
    expect(worker.id).toBe(starts.find(t => t.botId === b.id)!.id)
    expect(worker.threadId).not.toBe(b.threadId)
    expect(isBotCommunicationTurn(worker)).toBe(false)
    expect(store.getWork(b.id, worker.workId!)).toMatchObject({ title: "检查变更", parentThreadId: b.threadId })
    expect(store.exchange(a.id, worker.id).reply).toBeFalsy()
    expect(settled.mock.calls.filter(([t]) => t.id === worker.id)).toHaveLength(0)
    const busy = host.send({ botId: a.id, requestId: "busy", message: "一个新问题" })
    const other = host.send({ botId: b.id, requestId: "other", message: "你好" })
    await vi.waitFor(() => expect(store.getTask(other.id).state).toBe("completed"))
    expect(store.getTask(worker.id).state).toBe("waiting_user")
    expect(host.pendingWorkQuestions(a.id)).toMatchObject([{ taskId: worker.id, askedBy: b.name, kind: "question" }])
    expect(host.pendingWorkQuestions(b.id)).toHaveLength(1)
    expect(host.pendingWorkQuestions(unrelated.id)).toEqual([])
    const response = { requestId: "choose", answers: {}, ignored: true }
    expect(() => host.answerWorkQuestion(unrelated.id, worker.id, response)).toThrow()
    host.answerWorkQuestion(a.id, worker.id, response)
    expect(answer).toHaveBeenCalledTimes(1)
    expect(store.getTask(busy.id).state).toBe("running")
    releaseWork()
    const replies = () => store.recentTasks().filter(t => t.requestId === "reply-" + worker.id)
    await vi.waitFor(() => expect(replies().map(t => t.state)).toEqual(["queued"]))
    expect(replies()[0].injectedInto).toBeUndefined()
    expect(replies()[0].threadId).toBe(a.threadId)
    expect(collaborationTurn(replies()[0])).toBe("report")
    releaseA()
    await vi.waitFor(() => expect(replies().map(t => t.state)).toEqual(["completed"]))
    expect(store.exchange(a.id, worker.id).reply?.message).toBe("检查完成")
    expect(store.recentTasks().some(t => t.origin.kind === "work_result")).toBe(false)
  })

  it("preserves the original identity and accepts only corrections for this particular Work", () => {
    const { store, a, b, send, active } = room()
    const root = active(send("root"))
    const peer = active(store.delegate(root.id, b.id, "检查文件", "assign"))
    const work = store.promoteCollaboration(peer.id, plan(peer))
    expect(() => store.promoteCollaboration(peer.id, plan(peer))).toThrow()
    expect(store.delegate(root.id, b.id, "检查文件", "assign").id).toBe(peer.id)
    expect(store.exchange(b.id, work.id).sender.id).toBe(a.id)
    active(work)
    expect(canSteerBotTask(work, send("private", b.id))).toBe(false)
    const correction = store.enqueue({ botId: b.id, workId: work.workId, requestId: "in-work", message: "只检查" })
    expect(canSteerBotTask(work, correction)).toBe(true)
    expect(store.injectIntoRun(correction.id, work.id)).toBe(true)
    store.settleRun(work.id, [correction.id], "failed", "文件不存在")
    store.flushReplies()
    expect(store.exchange(a.id, peer.id).reply?.message).toContain("文件不存在")
  })

  it("allows only the original private caller to update a live handoff without a new execution", () => {
    const { store, b, send, active } = room()
    const root = active(send("root"))
    const peer = active(store.delegate(root.id, b.id, "检查文件", "assign"))
    store.settle(root.id, "completed", null, "已交办")
    const next = active(send("follow-up"))
    const note = store.delegate(next.id, b.id, "仅检查，请勿提交", "update", [], peer.id)
    const work = active(store.promoteCollaboration(peer.id, plan(peer)))
    const queued = store.getTask(note.id)
    expect(canDeliverBotFeedback(work, queued)).toBe(true)
    expect(store.injectIntoRun(note.id, work.id)).toBe(true)
    const other = store.create({ name: "第三方", instructions: "", modelRef: null, color: "#188e87" })
    const unrelated = active(send("another", other.id))
    expect(() => store.delegate(unrelated.id, b.id, "替换", "other", [], peer.id)).toThrow()
    expect(() => store.delegate(next.id, b.id, "产出", "extra", ["extra.csv"], peer.id)).toThrow()
    store.settleRun(work.id, [note.id], "completed", null, "仅检查")
    expect(() => store.delegate(next.id, b.id, "迟到", "late", [], peer.id)).toThrow()
    store.flushReplies()
    expect(store.recentTasks().filter(t => t.requestId.startsWith("reply-"))).toHaveLength(1)
  })

  it("retains a room's original authorization, questions, later chat and directed peer feedback", () => {
    const { store, group, a, b, active, post } = room()
    const root = active(post("room"))
    const peer = active(store.delegate(root.id, b.id, "检查文件", "assign"))
    const work = active(store.promoteCollaboration(peer.id, plan(peer)))
    expect(work.workId).toBeUndefined()
    expect(work.threadId).not.toBe(b.threadId)
    expect(work.threadId).not.toBe(peer.threadId)
    const { messageId } = store.publishGroupMessage(root.id, "hint", "@开发 只检查")
    const hint = store.groupFeedback(root.id, messageId, peer.id)!
    expect(canDeliverBotFeedback(work, hint)).toBe(true)
    expect(store.injectIntoRun(hint.id, work.id)).toBe(true)
    store.settle(root.id, "completed", null, "已转交", undefined, true)
    const later = post("separate", b.id)
    expect(store.nextQueued([work.threadId])?.id).toBe(later.id)
    const request = { requestId: "q", threadId: work.threadId, createdAt: new Date().toISOString(),
      questions: [{ id: "target", header: "目标", question: "选哪个？", options: [] }] }
    expect(store.recordGroupQuestion(work.id, request)).toBe(true)
    expect(botGroupQuestion(group.id, work, request)).toBe(request)
    expect(botGroupQuestion("other", work, request)).toBeNull()
    expect(botGroupActiveTasks(group.id, [work, later])).toHaveLength(2)
    store.settleRun(work.id, [hint.id], "completed", null, "内部结果", undefined, true)
    store.flushReplies()
    const reply = store.recentTasks().find(t => t.requestId === "reply-" + peer.id)!
    expect(reply.threadId).toBe(root.threadId)
    expect(reply.origin.collaborationExecution).toBeUndefined()
    expect(store.exchange(a.id, peer.id, group.id).reply?.message).toBe("内部结果")
    expect(store.groupMessages(group.id).some(m => m.text === "内部结果")).toBe(false)
  })

  it("keeps a promoted room assignment stoppable without holding up later room requests", () => {
    const { store, a, group, active, post } = room()
    const owner = active(post("assigned"))
    const work = active(store.promoteCollaboration(owner.id, plan(owner)))
    expect(store.nextQueued([work.threadId])).toBeNull()
    const next = post("fresh")
    expect(store.nextQueued([work.threadId])?.id).toBe(next.id)
    expect(store.pendingConversationTasks(a.id, group.id).map(t => t.id)).toContain(work.id)
    expect(store.pendingConversationTasks(a.id)).toHaveLength(0)
    expect(canSteerBotTask(work, next)).toBe(false)
    store.settle(work.id, "cancelled", null)
    expect(() => store.promoteCollaboration(work.id, plan(work))).toThrow()
  })

  it("does not grant private, external or cancelled callers a new execution route", () => {
    const { store, send, active, b } = room()
    const root = active(send("root"))
    expect(() => store.promoteCollaboration(root.id, plan(root))).toThrow()
    const peer = active(store.delegate(root.id, b.id, "inspect", "key"))
    expect(collaborationTurn({ ...peer, origin: { ...peer.origin, appGroupBindingId: "binding" } })).toBeUndefined()
    expect(collaborationTurn({ ...peer, origin: { ...peer.origin, traceChannel: "zhaohu_private" } })).toBeUndefined()
    expect(() => store.promoteCollaboration(peer.id, plan(root))).toThrow()
    store.settle(root.id, "cancelled", null)
    expect(() => store.promoteCollaboration(peer.id, plan(peer))).toThrow()
  })

  it("retains a promoted private-to-room assignment when a new group message retires the discussion", () => {
    const { store, a, b, group, active, send, post } = room()
    const source = active(send("private", a.id))
    store.publishGroupMessage(source.id, "send", "@开发 请检查变更", group.id)
    store.advanceGroupDiscussions()
    const first = store.recentTasks().find(t => t.origin.kind === "discussion")!
    expect(first.botId).toBe(b.id)
    const worker = store.promoteCollaboration(first.id, plan(active(first)))
    const later = post("new-user-request")
    store.advanceGroupDiscussions()
    expect(store.getTask(worker.id).state).toBe("queued")
    expect(store.nextQueued([later.threadId])?.id).toBe(worker.id)
  })

  it("stops the actual room executor and leaves private threads alone", async () => {
    const { store, group, a, b } = room()
    const stopped: string[] = []
    const host = new LocalBotHost(store, {
      onAvailable: () => () => {},
      acquire: (_bot, task) => ({
        release: () => {},
        execute: async (signal, waiting) => {
          if (collaborationTurn(task) === "assignment")
            return { state: "completed", collaborationExecution: plan(task) }
          if (task.origin.collaborationExecution) {
            waiting(true)
            await new Promise<void>(resolve => signal.addEventListener("abort", () => {
              stopped.push(task.id)
              resolve()
            }, { once: true }))
          }
          return { state: "completed", result: "ok" }
        }
      })
    }, Number.POSITIVE_INFINITY)
    cleanup.push(() => host.stop())
    host.sendGroup({ groupId: group.id, requestId: "room", text: "检查", targetBotIds: [a.id] })
    await vi.waitFor(() => expect(store.pendingConversationTasks(a.id, group.id)[0]?.state).toBe("waiting_user"))
    const worker = store.pendingConversationTasks(a.id, group.id)[0]
    host.sendGroup({ groupId: group.id, requestId: "next", text: "继续讨论", targetBotIds: [b.id] })
    const chat = host.send({ botId: a.id, requestId: "private", message: "你好" })
    await vi.waitFor(() => expect(store.getTask(chat.id).state).toBe("completed"))
    expect(store.getTask(worker.id).state).toBe("waiting_user")
    host.stopGroup(group.id)
    await vi.waitFor(() => expect(store.getTask(worker.id).state).toBe("cancelled"))
    expect(stopped).toContain(worker.id)
    expect(store.getTask(chat.id).state).toBe("completed")
  })

  it("returns one interruption after restart and never reruns the promoted worker", () => {
    const { store, send, active, b, db } = room()
    const root = active(send("root"))
    const peer = active(store.delegate(root.id, b.id, "inspect", "key"))
    store.settle(root.id, "completed", null, "已交办")
    const worker = active(store.promoteCollaboration(peer.id, plan(peer)))
    const restored = new BotStore(db)
    restored.recover()
    restored.flushReplies()
    restored.flushReplies()
    expect(restored.getTask(worker.id).state).toBe("interrupted")
    expect(restored.recentTasks().filter(t => t.state === "queued").map(t => t.requestId))
      .toEqual(["reply-" + peer.id])
    expect(restored.exchange(root.botId, peer.id).reply?.message).toContain("重启")
  })

  it("distinguishes public delivery from peer-only scratch and from an unassigned member", () => {
    const { store, active, b, post } = room()
    const root = active(post("root"))
    const child = active(store.delegate(root.id, b.id, "inspect", "key"))
    store.settle(root.id, "completed", null, "", undefined, true)
    store.settle(child.id, "completed", null, "结果", undefined, true)
    store.flushReplies()
    const callback = store.recentTasks().find(t => t.requestId === "reply-" + child.id)!
    const end = [new HumanMessage("汇总"), new AIMessage({ content: "(pass)", response_metadata: { finish_reason: "stop" } })]
    expect(createBotGroupDeliveryCheck(root)(end)).toBeUndefined()
    expect(createBotGroupDeliveryCheck(callback, false, false, true)(end)).toContain("bot_send_message")
    expect(createBotGroupDeliveryCheck(callback, true)(end)).toBeUndefined()
  })

  it("accepts a matched peer receipt for the exhausted budget without generating a new opening", () => {
    const budget = createForegroundWorkBudget({ maxOperations: 0, allowPeerDispatch: true, yieldCommand: vi.fn() })
    const args = { botId: "B", requestKey: "delegate", message: "检查文件" }
    const message = new ToolMessage({ name: "bot_delegate", tool_call_id: "dispatch",
      content: JSON.stringify({ taskId: "owned", botId: "B", state: "queued" }) })
    expect(budget.beforeTool("execute", {})).toBeDefined()
    budget.afterTool("bot_delegate", message, { ...args, botId: "other" })
    expect(budget.checkFinal()).toBeDefined()
    budget.afterTool("bot_delegate", message, args)
    expect(budget.checkFinal()).toBeUndefined()
    expect(botDispatchFeedback([new HumanMessage({ id: "user", content: "检查" }),
      new AIMessage({ content: "", tool_calls: [{ id: "dispatch", name: "bot_delegate", args }] }), message])).toBeUndefined()
  })
})
