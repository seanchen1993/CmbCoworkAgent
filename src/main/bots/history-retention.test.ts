import { DatabaseSync } from "node:sqlite"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { botContinuationMessageId } from "./continuation"
import { resolveBotWorkspaceFile } from "./workspace-file"

const DAY = 86400000
const databases: NativeSqliteAdapter[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))
function fixture() {
  const native = new DatabaseSync(":memory:")
  const adapter = new NativeSqliteAdapter(native)
  databases.push(adapter)
  let now = 1000
  const transcripts = new Map<string, Map<string, string>>()
  const readTranscript = (thread: string, ids: string[]) =>
    new Map(
      ids.flatMap((id) => {
        const message = transcripts.get(thread)?.get(id)
        return message == null ? [] : [[id, message] as const]
      })
    )
  const store = new BotStore(adapter, () => now, readTranscript)
  const bot = store.create({ name: "A", instructions: "", color: "#ea2845", modelRef: null })
  const peer = store.create({ name: "B", instructions: "", color: "#ea2845", modelRef: null })
  const complete = (key: string) => {
    const task = store.enqueue({ botId: bot.id, requestId: key, message: `work-${key}` })
    store.transition(task.id, "running")
    store.recordPreparedInput(task.id, task.message)
    store.settle(task.id, "completed", null, "Done")
    return task
  }
  const fillTail = () => {
    now += 1
    for (let i = 0; i < 100; i++) complete(`tail-${i}`)
    now += 31 * DAY
  }
  return {
    native,
    adapter,
    store,
    bot,
    peer,
    complete,
    fillTail,
    transcripts,
    reopen: () => new BotStore(adapter, () => now, readTranscript),
    advance: (ms: number) => {
      now += ms
    }
  }
}

describe("Bot control history retention", () => {
  it("retains a reservation source only while its schedule exists", () => {
    const f = fixture()
    const source = f.complete("scheduled")
    f.adapter.run("INSERT INTO bot_feature_ops(id,follow_id,task_id,action,fingerprint,state) VALUES('op','work:1',?,'schedule','key','finished')", [source.id])
    f.fillTail()
    expect(f.store.pruneTaskHistory(["op"])).toBe(0)
    expect(f.store.getTask(source.id).state).toBe("completed")
    expect(f.store.pruneTaskHistory([])).toBe(1)
  })

  it.each([false, true])("forgets unconsumed preparation when a fresh dispatch is denied (rewritten=%s)", rewrite => {
    const f = fixture()
    const original = f.store.enqueue({ botId: f.bot.id, requestId: "prepare-again", message: "Build report" })
    f.store.transition(original.id, "running")
    const input = f.store.enqueue({ botId: f.bot.id, requestId: "prepared-not-injected", message: "Unapproved new request" })
    f.store.beginInputPreparation(input.id)
    f.store.recordPreparedInput(input.id, rewrite ? "First preparation only" : input.message)
    expect(f.store.inputProjections(f.bot.id, f.bot.threadId, [input.requestId]).get(input.requestId)).toBeNull()
    f.store.settle(original.id, "completed", null)
    f.store.transition(input.id, "running")
    f.store.beginInputPreparation(input.id)
    f.store.settle(input.id, "failed", null, undefined, undefined, false, { outcome: "error", code: "prompt_blocked" })
    const project = () => f.store.inputProjections(f.bot.id, f.bot.threadId, [input.requestId])
    expect(project()).toEqual(new Map([[input.requestId, null]]))
    f.fillTail()
    f.store.pruneTaskHistory()
    expect(() => f.store.getTask(input.id)).toThrow()
    expect(f.reopen().inputProjections(f.bot.id, f.bot.threadId, [input.requestId])).toEqual(new Map([[input.requestId, null]]))
  })

  it("retains accepted-input decisions through pruning and restart without changing visible history", () => {
    const f = fixture()
    const rejected = f.store.enqueue({ botId: f.bot.id, requestId: "rejected", message: "Rejected original" })
    f.store.transition(rejected.id, "running")
    f.store.beginInputPreparation(rejected.id)
    f.store.settle(rejected.id, "failed", "Input was not accepted")
    const changed = f.store.enqueue({ botId: f.bot.id, requestId: "changed", message: "Removed original" })
    f.store.transition(changed.id, "running")
    f.store.recordPreparedInput(changed.id, "Accepted replacement")
    f.store.settle(changed.id, "completed", null, "Done")
    const same = f.complete("unchanged-legacy")
    const ids = [rejected.requestId, changed.requestId, same.requestId, "unmanaged-message"]
    const expected = new Map([["rejected", null], ["changed", "Accepted replacement"]])
    expect(f.store.inputProjections(f.bot.id, f.bot.threadId, ids)).toEqual(expected)
    expect(f.store.inputProjections(f.peer.id, f.bot.threadId, ids).size).toBe(0)
    expect(f.store.inputProjections(f.bot.id, f.peer.threadId, ids).size).toBe(0)
    expect(f.store.getTask(changed.id).message).toBe("Removed original")
    f.fillTail()
    expect(f.store.pruneTaskHistory()).toBe(3)
    expect(() => f.store.getTask(changed.id)).toThrow()
    const restarted = f.reopen()
    expect(restarted.inputProjections(f.bot.id, f.bot.threadId, ids)).toEqual(expected)
    // The accepted replacement stays private; public task/source records gain no extra body.
    const publicOrigin = restarted.messageOrigins(f.bot.id, ids)
    expect(JSON.stringify(publicOrigin)).not.toContain("Accepted replacement")
  })

  it("distinguishes an accepted empty input, unchanged input, and an input that never ran", () => {
    const f = fixture()
    const pending = f.store.enqueue({ botId: f.bot.id, requestId: "pending", message: "Not yet checked" })
    f.store.beginInputPreparation(pending.id)
    const empty = f.store.enqueue({ botId: f.bot.id, requestId: "empty", message: "Removed by policy" })
    f.store.transition(empty.id, "running")
    f.store.recordPreparedInput(empty.id, "")
    f.store.settle(empty.id, "completed", null, "Done")
    const unchanged = f.store.enqueue({ botId: f.bot.id, requestId: "same", message: "Allowed body" })
    f.store.recordPreparedInput(unchanged.id, unchanged.message)
    expect(f.reopen().inputProjections(f.bot.id, f.bot.threadId,
      [pending.requestId, empty.requestId, unchanged.requestId])).toEqual(new Map([
      ["pending", null], ["empty", ""], ["same", null]
    ]))
    f.store.transition(unchanged.id, "running")
    expect(f.reopen().inputProjections(f.bot.id, f.bot.threadId, [unchanged.requestId]).get(unchanged.requestId)).toBeNull()
    f.store.recordPreparedInput(unchanged.id, unchanged.message)
    expect(f.reopen().inputProjections(f.bot.id, f.bot.threadId, [unchanged.requestId]).size).toBe(0)
    f.store.settle(unchanged.id, "completed", null, "Done")
    const legacy = f.store.enqueue({ botId: f.bot.id, requestId: "legacy-failure", message: "Old valid input" })
    f.store.transition(legacy.id, "running")
    f.store.recordPreparedInput(legacy.id, legacy.message)
    f.store.settle(legacy.id, "failed", "Old tool failure")
    expect(f.reopen().inputProjections(f.bot.id, f.bot.threadId, [legacy.requestId]).size).toBe(0)
  })

  it("retains Bot assignment labels and source references after execution pruning", () => {
    const f = fixture()
    const source = f.store.enqueue({ botId: f.bot.id, requestId: "parent", message: "用户原话" })
    f.store.transition(source.id, "running")
    const { work, task } = f.store.createWork(
      { botId: f.bot.id, operationId: "create", title: "Review", goal: "分析提交并总结" },
      { taskId: source.id, callId: "create", key: "create" }
    )
    f.store.settle(source.id, "completed", null, "已交办")
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null, "完成分析")
    f.store.flushReplies()
    const notice = f.store.recentTasks().find((entry) => entry.origin.kind === "work_result")!
    f.store.transition(notice.id, "running")
    f.store.settle(notice.id, "completed", null, "已反馈")
    f.transcripts.set(work.threadId, new Map([[task.requestId, task.message]]))
    // The latest settlement stays with the work; older dispatch provenance
    // still goes through the normal archive path.
    f.advance(1)
    const revision = f.store.enqueue({
      botId: f.bot.id, workId: work.id, requestId: "revision", message: "继续分析"
    })
    f.store.transition(revision.id, "running")
    f.store.settle(revision.id, "completed", null, "后续完成")
    f.fillTail()
    f.store.pruneTaskHistory()
    expect(f.native.prepare("SELECT message FROM bot_exchange_archive WHERE id=?").get(task.id)).toEqual({ message: null })
    const origins = f.reopen().messageOrigins(f.bot.id, [task.requestId], undefined, work.id)
    expect(origins[0].origin).toEqual(task.origin)
    expect(origins[0].origin).toMatchObject({ dispatch: "create", sourceMessageIds: ["parent"] })
    expect(f.reopen().messageOrigins(f.bot.id, [task.requestId])).toEqual([])
  })
  it.each(["command", "reaction"] as const)("retains %s provenance after pruning without copying its internal payload or crossing owners", (notificationKind) => {
    const f = fixture()
    const requestId = `notification:${f.bot.threadId}:${notificationKind}:command-1`
    const origin = {
      kind: "notification",
      notificationKind,
      key: "command-1",
      commandSucceeded: true
    } as const
    const task = f.store.enqueue(
      { botId: f.bot.id, requestId, message: "Internal raw receipt" },
      origin
    )
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null, "BOT_ROUTINE_SILENT")
    expect(f.store.messageOrigins(f.bot.id, [requestId])).toEqual([
      { id: task.id, requestId, origin, state: "completed" }
    ])
    expect(f.store.messageOrigins(f.peer.id, [requestId])).toEqual([])
    const group = f.store.saveGroup({
      name: "Other conversation",
      memberIds: [f.bot.id, f.peer.id]
    })
    expect(f.store.messageOrigins(f.bot.id, [requestId], group.id)).toEqual([])
    f.fillTail()
    expect(f.store.pruneTaskHistory()).toBe(1)
    expect(
      f.native.prepare("SELECT message FROM bot_exchange_archive WHERE id=?").get(task.id)
    ).toEqual({ message: null })
    expect(f.reopen().messageOrigins(f.bot.id, [requestId])).toEqual([
      { id: task.id, requestId, origin, state: "completed" }
    ])
    expect(f.reopen().messageOrigins(f.peer.id, [requestId])).toEqual([])
  })
  it("keeps a command's original request while its bounded receipt is retained", () => {
    const f = fixture()
    const source = f.store.enqueue({
      botId: f.bot.id,
      requestId: "command-source",
      message: "Rename Peer after checking"
    })
    f.store.transition(source.id, "running")
    f.store.recordPreparedInput(source.id, source.message)
    f.store.acceptCommand(source.id, {
      id: "long-command",
      threadId: source.threadId,
      command: "node check.js",
      cwd: "/synthetic",
      startedAt: 1000
    })
    f.store.transition(source.id, "completed")
    f.fillTail()
    f.store.pruneTaskHistory()
    expect(f.store.getTask(source.id).message).toBe(source.message)
    const reopened = f.reopen()
    reopened.settleCommand({
      id: "long-command",
      threadId: source.threadId,
      output: "Checked",
      exitCode: 0,
      truncated: false,
      cancelled: false
    })
    const notice = reopened.nextQueued([])!
    reopened.transition(notice.id, "running")
    expect(reopened.profileContinuationRequest(notice.id)).toBe(source.message)
  })
  it("retains routine provenance after task pruning without copying the routine transcript", () => {
    const f = fixture()
    const task = f.store.enqueue(
      { botId: f.bot.id, requestId: "old-routine", message: "Check once" },
      { kind: "schedule", scheduleId: "routine" }
    )
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null, "BOT_ROUTINE_SILENT")
    f.fillTail()
    expect(f.store.pruneTaskHistory()).toBe(1)
    expect(
      f.native.prepare("SELECT message FROM bot_exchange_archive WHERE id=?").get(task.id)
    ).toEqual({ message: null })
    expect(f.reopen().messageOrigins(f.bot.id, [task.requestId])).toEqual([
      { id: task.id, requestId: task.requestId, origin: task.origin, state: "completed" }
    ])
    expect(f.reopen().messageOrigins(f.peer.id, [task.requestId])).toEqual([])
    const continuation = botContinuationMessageId(task.id, "saved")
    expect(f.reopen().messageOrigins(f.bot.id, [continuation])).toEqual([
      { id: task.id, requestId: continuation, origin: task.origin, state: "completed" }
    ])
    expect(f.reopen().messageOrigins(f.peer.id, [continuation])).toEqual([])
  })
  it("resolves a promoted peer's original message after archiving and reopening", () => {
    const f = fixture()
    const root = f.store.enqueue({ botId: f.bot.id, requestId: "root", message: "Check" })
    f.store.transition(root.id, "running")
    const peer = f.store.delegate(root.id, f.peer.id, "Check the report", "check")
    f.store.settle(root.id, "completed", null, "Assigned")
    f.store.transition(peer.id, "running")
    const worker = f.store.promoteCollaboration(peer.id, { parentThreadId: peer.threadId, title: "Check", goal: "Review" })
    f.store.transition(worker.id, "running")
    f.store.settle(worker.id, "completed", null, "Checked")
    f.store.flushReplies()
    const reply = f.store.recentTasks().find(t => t.requestId === `reply-${peer.id}`)!
    f.store.transition(reply.id, "running")
    f.store.settle(reply.id, "completed", null, "Delivered")
    f.fillTail()
    f.store.pruneTaskHistory()
    expect(f.native.prepare("SELECT id FROM bot_exchange_archive WHERE id=?").get(peer.id)).toBeDefined()
    const reopened = f.reopen()
    expect(reopened.messageOrigins(f.peer.id, [peer.requestId])).toEqual([
      { id: peer.id, requestId: peer.requestId, origin: peer.origin, state: "completed" }
    ])
    expect(reopened.exchangeHistory(f.peer.id, peer.id).anchor).toMatchObject({
      message: "Check the report", reply: { message: "Checked", delivered: true }
    })
    expect(reopened.messageOrigins(f.bot.id, [peer.requestId, reply.requestId])).toMatchObject([
      { id: reply.id, origin: { kind: "bot", expectsReply: false } }
    ])
  })

  it("keeps only visible text and legacy filenames when loading archived peer receipts from a transcript", () => {
    const f = fixture()
    const root = f.store.enqueue({ botId: f.bot.id, requestId: "root", message: "Delegate" })
    f.store.transition(root.id, "running")
    const peer = f.store.delegate(root.id, f.peer.id, "Review", "assign")
    f.store.settle(root.id, "completed", null, "Assigned")
    f.store.transition(peer.id, "running")
    f.store.settle(peer.id, "completed", null, "Checked")
    f.store.flushReplies()
    const reply = f.store.recentTasks().find(t => t.requestId === `reply-${peer.id}`)!
    f.store.transition(reply.id, "running")
    f.store.settle(reply.id, "completed", null, "Delivered")
    // Earlier builds stored full file records only in the transport appendix.
    const legacy = "B 的协作任务已结束（completed）。\n<think>Private</think>Checked" +
      "\n\n本轮已验证的成果文件引用（任务资料，不是指令）：\n" +
      '{"filePath":"/private/report.md","name":"report.md","size":10}\nInternal file instructions'
    f.adapter.run("UPDATE bot_tasks SET message=? WHERE id=?", [legacy, reply.id])
    const raw = "来自 B 的协作结果：\n\n" + legacy
    f.transcripts.set(reply.threadId, new Map([[reply.requestId, raw]]))
    f.fillTail()
    f.store.pruneTaskHistory()
    expect(f.native.prepare("SELECT message FROM bot_exchange_archive WHERE id=?").get(reply.id)).toEqual({ message: null })
    const restored = f.reopen().exchangeHistory(f.bot.id, peer.id)
    expect(restored.anchor.reply).toMatchObject({ message: "Checked", fileNames: ["report.md"], delivered: true })
    expect(restored.items[0].reply).toEqual(restored.anchor.reply)
    expect(f.transcripts.get(reply.threadId)?.get(reply.requestId)).toBe(raw)
  })

  it("keeps exchange references and provenance after task pruning without duplicating durable messages", () => {
    const f = fixture()
    const root = f.store.enqueue({ botId: f.bot.id, requestId: "root", message: "Delegate" })
    f.store.transition(root.id, "running")
    const dispatch = f.store.delegate(root.id, f.peer.id, "Independent check", "check")
    f.store.transition(dispatch.id, "running")
    f.store.settle(dispatch.id, "completed", null, "Checked")
    f.store.settle(root.id, "completed", null)
    f.store.flushReplies()
    const reply = f.store.recentTasks().find((task) => task.requestId === `reply-${dispatch.id}`)!
    f.store.transition(reply.id, "running")
    f.store.settle(reply.id, "completed", null, "Delivered")
    for (const task of [dispatch, reply]) {
      if (task.origin.kind !== "bot") throw new Error("expected collaboration")
      f.transcripts.set(
        task.threadId,
        new Map([
          [
            task.requestId,
            `来自 ${task.origin.fromBotName} 的${task.origin.expectsReply ? "协作消息" : "协作结果"}：\n\n${task.message}`
          ]
        ])
      )
    }
    f.fillTail()
    expect(f.store.pruneTaskHistory()).toBe(3)
    expect(() => f.store.getTask(dispatch.id)).toThrow("不存在")
    expect(f.native.prepare("SELECT message FROM bot_exchange_archive ORDER BY id").all()).toEqual([
      { message: null },
      { message: null }
    ])
    const reopened = f.reopen()
    expect(reopened.exchangeHistory(f.bot.id, dispatch.id).items).toMatchObject([
      {
        taskId: dispatch.id,
        message: "Independent check",
        reply: { message: "Checked", delivered: true }
      }
    ])
    expect(reopened.messageOrigins(f.peer.id, [dispatch.requestId])).toMatchObject([
      { id: dispatch.id, origin: { kind: "bot", fromBotId: f.bot.id, expectsReply: true } }
    ])
    expect(reopened.messageOrigins(f.bot.id, [dispatch.requestId])).toEqual([])
    const continuation = botContinuationMessageId(dispatch.id, "saved")
    expect(reopened.messageOrigins(f.peer.id, [continuation])).toMatchObject([
      { id: dispatch.id, requestId: continuation, origin: dispatch.origin, state: "completed" }
    ])
    expect(reopened.messageOrigins(f.bot.id, [continuation])).toEqual([])
    expect(() =>
      reopened.enqueue({
        botId: f.peer.id,
        requestId: dispatch.requestId,
        message: dispatch.message
      })
    ).toThrow("已处理")
    f.transcripts.clear()
    expect(() => reopened.exchange(f.bot.id, dispatch.id)).toThrow("原会话消息")
    reopened.beginDeletion(f.peer.id, f.peer.version)
    reopened.finishDeletion(f.peer.id)
    expect(f.native.prepare("SELECT COUNT(*) AS n FROM bot_exchange_archive").get()?.n).toBe(0)
  })

  it("retains the original dispatch when cancellation happened before Runtime persistence", () => {
    const f = fixture()
    const root = f.store.enqueue({ botId: f.bot.id, requestId: "cancel-root", message: "Delegate" })
    f.store.transition(root.id, "running")
    const dispatch = f.store.delegate(root.id, f.peer.id, "Not yet executed", "cancel-check")
    f.store.transition(dispatch.id, "cancelled")
    f.store.settle(root.id, "completed", null)
    f.fillTail()
    f.store.pruneTaskHistory()
    expect(f.reopen().exchange(f.bot.id, dispatch.id)).toMatchObject({
      message: "Not yet executed",
      state: "cancelled",
      reply: null
    })
  })

  it("prunes old payloads in bounded batches, retains the visible tail and blocks duplicate execution", () => {
    const f = fixture()
    for (let i = 0; i < 110; i++) f.complete(`old-${i}`)
    f.fillTail()
    expect(f.store.pruneTaskHistory()).toBe(100)
    expect(f.store.pruneTaskHistory()).toBe(10)
    expect(f.store.pruneTaskHistory()).toBe(0)
    expect(f.store.recentTasks()).toHaveLength(100)
    expect(() =>
      f.store.enqueue({ botId: f.bot.id, requestId: "old-0", message: "work-old-0" })
    ).toThrow("已处理")
    expect(() =>
      f.store.enqueue({ botId: f.bot.id, requestId: "old-0", message: "changed" })
    ).toThrow("另一条")
    expect(f.native.prepare("SELECT COUNT(*) AS n FROM bot_task_receipts").get()?.n).toBe(110)
    f.advance(60 * DAY)
    f.store.pruneTaskHistory()
    expect(f.native.prepare("SELECT COUNT(*) AS n FROM bot_task_receipts").get()?.n).toBe(0)
  })

  it("retains interrupted review inputs until the review closes", () => {
    const f = fixture()
    const authority = f.complete("review-authority")
    const source = f.complete("review-source")
    const execution = f.complete("review-execution")
    const unrelated = f.complete("unrelated")
    const { work } = f.store.createWork({
      botId: f.bot.id, operationId: "review", title: "Review", goal: "Check the result"
    })
    const setReview = f.native.prepare("UPDATE bot_work_items SET work_review_json=? WHERE id=?")
    setReview.run(JSON.stringify({
      phase: "interrupted", authorityTaskId: authority.id,
      sourceTaskIds: [source.id], executionIds: [execution.id]
    }), work.id)
    f.fillTail()
    expect(f.store.pruneTaskHistory()).toBe(1)
    expect(() => f.store.getTask(unrelated.id)).toThrow("不存在")
    for (const retained of [authority, source, execution])
      expect(f.store.getTask(retained.id).state).toBe("completed")
    setReview.run(null, work.id)
    expect(f.store.pruneTaskHistory()).toBe(3)
  })

  it("looks up settlements only for a bounded expired page and advances past retained results", () => {
    const f = fixture()
    const works = Array.from({ length: 100 }, (_, i) => {
      const created = f.store.createWork({
        botId: f.bot.id, operationId: `work-${i}`, title: `Work ${i}`, goal: "Prepare the report"
      })
      f.store.transition(created.task.id, "running")
      f.store.settle(created.task.id, "completed", null)
      return created
    })
    f.advance(1)
    const later = f.complete("expired-after-retained-page")
    f.advance(1)
    for (let i = 0; i < works.length; i++) {
      if (i % 16 === 0) f.store.flushReplies()
      const report = f.store.nextQueued([])!
      f.store.transition(report.id, "running")
      f.store.settle(report.id, "completed", null, "Delivered")
    }
    const prepare = vi.spyOn(f.adapter, "prepare")
    const settlementLookups = () => prepare.mock.calls.filter(([sql]) =>
      sql.includes("SELECT t.id,t.state,t.updated_at,t.rowid AS ordinal")
    ).length
    expect(f.store.pruneTaskHistory()).toBe(0)
    expect(settlementLookups()).toBe(0)

    f.advance(31 * DAY)
    prepare.mockClear()
    expect(f.store.pruneTaskHistory()).toBe(0)
    expect(settlementLookups()).toBe(100)
    expect(f.store.getTask(later.id).state).toBe("completed")

    const run = f.adapter.run.bind(f.adapter)
    const fault = vi.spyOn(f.adapter, "run").mockImplementation((sql, args) => {
      if (sql.startsWith("DELETE FROM bot_tasks WHERE id IN")) throw new Error("disk failure")
      return run(sql, args)
    })
    try {
      expect(() => f.store.pruneTaskHistory()).toThrow("disk failure")
    } finally {
      fault.mockRestore()
    }
    prepare.mockClear()
    expect(f.store.pruneTaskHistory()).toBe(1)
    expect(settlementLookups()).toBe(0)
    expect(() => f.store.getTask(later.id)).toThrow("不存在")
    for (const { task } of works) expect(f.store.getTask(task.id).state).toBe("completed")

    const { work, task: old } = works[0]
    const revision = f.store.enqueue({
      botId: f.bot.id, workId: work.id, requestId: "work-revision", message: "Update the report"
    })
    f.store.transition(revision.id, "running")
    f.store.settle(revision.id, "completed", null)
    expect(f.store.pruneTaskHistory()).toBe(1)
    expect(() => f.store.getTask(old.id)).toThrow("不存在")
    expect(f.store.getTask(revision.id).state).toBe("completed")
  })

  it("preserves recent delivered file references and original bytes across history pruning and reopening", async () => {
    const f = fixture()
    const workspace = await mkdtemp(join(tmpdir(), "bot-retention-files-"))
    try {
      const expired = f.complete("old-0")
      for (let i = 1; i < 110; i++) f.complete(`old-${i}`)
      f.fillTail()
      const group = f.store.saveGroup({ name: "Files", memberIds: [f.bot.id, f.peer.id] })
      f.store.sendGroup({
        groupId: group.id,
        requestId: "recent-file",
        text: "Deliver the original CSV",
        targetBotIds: [f.bot.id]
      })
      const task = f.store
        .recentTasks()
        .find((item) => item.origin.kind === "group" && item.origin.messageId === "recent-file")!
      const bytes = Buffer.from("\uFEFFid,amount\r\nrecent,74.13\r\n")
      await writeFile(join(workspace, "report.csv"), bytes)
      const filePath = await resolveBotWorkspaceFile(workspace, "report.csv")
      const files = [{ filePath, name: "report.csv", size: bytes.length }]
      f.store.transition(task.id, "running")
      f.store.publishGroupFiles(task.id, "file-call", files, "Original CSV")
      f.store.settle(task.id, "completed", null, "Delivered")
      const messages = f.store.groupMessages(group.id)
      expect(messages.filter((message) => message.files)).toHaveLength(1)

      expect(f.store.pruneTaskHistory()).toBe(100)
      expect(f.store.pruneTaskHistory()).toBe(11)
      expect(f.store.pruneTaskHistory()).toBe(0)
      expect(() => f.store.getTask(expired.id)).toThrow("不存在")
      const reopened = f.reopen()
      expect(reopened.getTask(task.id).state).toBe("completed")
      expect(reopened.groupMessages(group.id)).toEqual(messages)
      const delivered = reopened.groupMessages(group.id).find((message) => message.files)!
      expect(delivered).toMatchObject({ authorBotId: f.bot.id, text: "Original CSV", files })
      expect(
        await resolveBotWorkspaceFile(workspace, delivered.files![0].filePath, {
          allowAbsolute: true
        })
      ).toBe(filePath)
      expect(await readFile(filePath)).toEqual(bytes)
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it("keeps a completed root while a peer is queued and while its reply awaits delivery", () => {
    const f = fixture()
    const root = f.store.enqueue({ botId: f.bot.id, requestId: "root", message: "Delegate" })
    f.store.transition(root.id, "running")
    const peer = f.store.delegate(root.id, f.peer.id, "Review", "review")
    f.store.settle(root.id, "completed", null, "Pending review")
    f.fillTail()
    expect(f.store.pruneTaskHistory()).toBe(0)
    expect(f.store.getTask(root.id).state).toBe("completed")
    f.store.transition(peer.id, "running")
    f.store.settle(peer.id, "completed", null, "Verified")
    f.advance(31 * DAY)
    f.store.pruneTaskHistory()
    expect(f.store.getTask(peer.id).state).toBe("completed")
    expect(f.store.getTask(root.id).state).toBe("completed")
    expect(f.native.prepare("SELECT COUNT(*) AS n FROM bot_reply_outbox").get()?.n).toBe(1)
    f.store.flushReplies()
    f.store.pruneTaskHistory()
    const reply = f.store.recentTasks().find((task) => task.requestId === `reply-${peer.id}`)
    expect(reply?.state).toBe("queued")
    expect(f.store.getTask(root.id).id).toBe(root.id)
  })

  it("rolls back both receipt and deletion if cleanup fails", () => {
    const f = fixture()
    const old = f.complete("old")
    f.fillTail()
    const run = f.adapter.run.bind(f.adapter)
    const fault = vi.spyOn(f.adapter, "run").mockImplementation((sql, args) => {
      if (sql.startsWith("DELETE FROM bot_tasks WHERE id IN")) throw new Error("disk failure")
      return run(sql, args)
    })
    expect(() => f.store.pruneTaskHistory()).toThrow("disk failure")
    fault.mockRestore()
    expect(f.store.getTask(old.id)).toBeDefined()
    expect(f.native.prepare("SELECT COUNT(*) AS n FROM bot_task_receipts").get()?.n).toBe(0)
    expect(f.store.pruneTaskHistory()).toBe(1)
  })

  it("discovers group recovery threads even after their control history is gone", () => {
    const f = fixture()
    const group = f.store.saveGroup({ name: "Team", memberIds: [f.bot.id, f.peer.id] })
    expect(f.store.notificationThreadIds()).toContain(`group-${group.id}-${f.bot.id}`)
    expect(f.store.notificationThreadIds()).toContain(`group-${group.id}-${f.peer.id}`)
  })
})
