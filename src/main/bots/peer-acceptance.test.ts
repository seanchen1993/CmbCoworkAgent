import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { collaborationTurn } from "./collaboration-turn"
import { LocalBotHost } from "./host"
import { BotStore } from "./store"
import { createBotCollaborationTools } from "./tools"
import { BotWorkBoardLifecycle } from "./work-board-lifecycle"
import { createBotWorkResultTools, createBotWorkTools } from "./work-tools"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

it("keeps concurrent handoffs to the same worker isolated after the caller queue is reopened", async () => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const make = (name: string) => store.create({ name, instructions: "", modelRef: null, color: "#123456" })
  const a = make("A"), b = make("B"), c = make("C")
  const board = new BotWorkBoardLifecycle(store)
  const assign = (caller: typeof a) => {
    const root = store.enqueue({ botId: caller.id, requestId: caller.id, message: "Review" })
    store.transition(root.id, "running")
    const child = store.delegate(root.id, b.id, "Check", "send")
    store.settle(root.id, "completed", null, "Assigned")
    store.transition(child.id, "running")
    const worker = store.promoteCollaboration(child.id, { parentThreadId: b.threadId, title: "Same title", goal: "Check" })
    store.transition(child.id, "running")
    store.settleRun(child.id, [], "completed", null, "Ready", undefined, false, undefined, false, {
      quietCheck: false,
      settle: source => board.settle(source, "completed", store.boardTimestamp(), { status: "in_review", summary: "Checked" })
    })
    return store.getBoardWork(worker.workId!)
  }
  const first = assign(a), second = assign(c)
  expect(first.version).toBe(second.version)
  const reopened = new BotStore(db)
  const attempts = new Map<string, unknown>()
  const errors = vi.fn()
  const host: LocalBotHost = new LocalBotHost(reopened, {
    onAvailable: () => () => {},
    acquire: (_bot, task) => ({
      release() {},
      async execute() {
        if (task.botId === a.id) {
          attempts.set("A to C", host.acceptWorkResult(task.id, second.id, second.version))
          attempts.set("A to A", host.acceptWorkResult(task.id, first.id, first.version))
        } else attempts.set("C to A", host.acceptWorkResult(task.id, first.id, first.version))
        return { state: "completed", result: "Delivered", peerDelivery: { messageId: task.id, files: [] } }
      }
    })
  }, 1, errors)
  cleanup.push(async () => { await host.stop(); db.close() })
  host.resume()
  await vi.waitFor(() => expect(attempts.size).toBe(3))
  expect(errors).not.toHaveBeenCalled()
  expect(attempts.get("A to C")).toMatchObject({ accepted: false })
  expect(attempts.get("C to A")).toMatchObject({ accepted: false })
  expect(attempts.get("A to A")).toMatchObject({ staged: true })
  expect(reopened.getBoardWork(first.id).boardStatus).toBe("done")
  expect(reopened.getBoardWork(second.id).boardStatus).toBe("in_review")
})

it.each([false, true])("respects a later user correction reserving review (%s)", requireUserReview => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  cleanup.push(async () => db.close())
  const store = new BotStore(db)
  const board = new BotWorkBoardLifecycle(store)
  const make = (name: string) => store.create({ name, instructions: "", modelRef: null, color: "#123456" })
  const caller = make("Caller"), worker = make("Worker")
  const root = store.enqueue({ botId: caller.id, requestId: "root", message: "Check" })
  store.transition(root.id, "running")
  const child = store.delegate(root.id, worker.id, "Check", "assign")
  store.settle(root.id, "completed", null, "Assigned")
  store.transition(child.id, "running")
  const task = store.promoteCollaboration(child.id, { parentThreadId: worker.threadId, title: "Check", goal: "Check" })
  store.transition(child.id, "running")
  const update = store.enqueue({ botId: caller.id, requestId: "update", message: "Correction" })
  store.transition(update.id, "running")
  const note = store.delegate(update.id, worker.id, "Correction", "update", [], child.id, undefined, undefined, requireUserReview)
  expect(store.injectIntoRun(note.id, child.id)).toBe(true)
  store.settle(update.id, "completed", null, "Updated")
  const cursor = store.boardEventCursor()
  store.settleRun(child.id, [note.id], "completed", null, "Checked", undefined, false, undefined, false, {
    quietCheck: false,
    settle: source => board.settle(source, "completed", store.boardTimestamp(), { status: "in_review", summary: "Checked" })
  })
  store.flushReplies()
  const report = store.recentTasks().find(t => t.requestId === "reply-" + child.id)!
  store.transition(report.id, "running")
  const candidate = store.peerCompletionCandidate(store.getTask(report.id))
  if (requireUserReview) expect(candidate).toBeUndefined()
  else expect(candidate).toMatchObject({ workId: task.workId, executionTaskId: child.id })
  expect(store.boardHandoffsSince(cursor)).toHaveLength(requireUserReview ? 1 : 0)
})

it.each(["accept", "repeat", "limit", "edit", "cancel"] as const)(
  "keeps corrections in the same assigned task and rechecks admission (%s)", async mode => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    const store = new BotStore(db)
    const make = (name: string) => store.create({ name, instructions: "", modelRef: null, color: "#123456" })
    const a = make("A"), b = make("B")
    const errors = vi.fn()
    const executions: string[] = [], attempts: string[] = []
    let lastReport = "", cancelled = ""
    const host: LocalBotHost = new LocalBotHost(store, {
      onAvailable: () => () => {},
      acquire: (_bot, task) => ({
        release() {},
        async execute(signal) {
          if (task.origin.kind === "user") {
            host.delegate(task.id, b.id, "Check two items", "send")
            return { state: "completed", result: "Assigned" }
          }
          if (collaborationTurn(task) === "assignment") return {
            state: "completed", collaborationExecution: { parentThreadId: b.threadId, title: "Check", goal: "Check both" }
          }
          if (task.workId) {
            executions.push(task.workId)
            host.reportBoardOutcome(task.id, { status: "in_review", summary: "Checked" })
            return { state: "completed", result: "Check results" }
          }
          lastReport = task.id
          const candidate = host.peerCompletionCandidate(task.id)!
          if (mode === "accept" && executions.length === 2) {
            host.acceptWorkResult(task.id, candidate.workId, candidate.expectedVersion)
            return { state: "completed", result: "Corrected", peerDelivery: { messageId: "done", files: [] } }
          }
          const tool = createBotWorkResultTools(task, () => host, signal).find(t => t.name === "bot_work_result_continue")!
          const reply = await tool.invoke({ type: "tool_call", id: "followup", name: tool.name, args: {
            gap: mode === "repeat" ? "Same issue" : "Missing check " + executions.length, instruction: "Verify missing item"
          } })
          attempts.push(reply.status === "error" ? "rejected" : JSON.parse(reply.content).state)
          if (mode === "edit" || mode === "cancel") {
            cancelled = store.recentTasks().find(t => t.workId === candidate.workId && t.state === "queued")!.id
            if (mode === "cancel") host.cancel(task.id)
            else store.updateBoardMetadata(store.getBoardWork(candidate.workId), { goal: "User changed the goal" })
          }
          return { state: "completed", result: "Review pending" }
        }
      })
    }, 1, errors)
    cleanup.push(async () => { await host.stop(); db.close() })
    host.send({ botId: a.id, requestId: "ask", message: "Check both" })
    await vi.waitFor(() => {
      expect(errors).not.toHaveBeenCalled()
      expect(lastReport && store.getTask(lastReport).state).toBe(mode === "cancel" ? "cancelled" : "completed")
      if (mode === "edit" || mode === "cancel") expect(cancelled && store.getTask(cancelled).state).toBe("cancelled")
      else if (mode === "accept") expect(store.getBoardWork(executions[0]).boardStatus).toBe("done")
      else expect(attempts.at(-1)).toBe("rejected")
    }, { timeout: 4000 })
    expect(new Set(executions).size).toBe(1)
    expect(executions).toHaveLength(mode === "edit" || mode === "cancel" ? 1 : mode === "limit" ? 3 : 2)
    if (mode === "limit" || mode === "repeat") expect(store.getBoardWork(executions[0]).boardStatus).toBe("in_review")
  }
)

const file = { filePath: "/worker/report.png", name: "report.png", size: 10, attachmentPath: "/worker/v1/report.png" }
const modes = [
  "text", "file", "wrong file", "missing file", "missing reply", "no decision", "manual", "blocked",
  "progress", "failed", "unknown", "stopped", "stale", "wrong version", "wrong work", "silent", "thinking"
] as const

it.each(modes)("accepts only the exact, delivered submission of a private handoff (%s)", async mode => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const make = (name: string) => store.create({ name, instructions: "", modelRef: null, color: "#123456" })
  const caller = make("Caller"), worker = make("Worker"), other = make("Other")
  const withFile = mode.includes("file")
  const alerts: string[] = []
  const errors = vi.fn()
  let workId = "", workerId = "", reportId = ""
  let staged: { staged?: boolean; accepted?: boolean } | undefined
  let candidate: ReturnType<LocalBotHost["peerCompletionCandidate"]>
  let beforeReply: string | undefined
  const current = () => store.getBoardWork(workId)
  const host: LocalBotHost = new LocalBotHost(store, {
    onAvailable: () => () => {},
    notifyBoardHandoff: ({ status }) => alerts.push(status),
    acquire: (_bot, task) => ({
      release() {},
      async execute(signal) {
        if (task.origin.kind === "user") {
          const delegate = createBotCollaborationTools(task.id, () => host, signal, false, true)
            .find(t => t.name === "bot_delegate")!
          const result = await delegate.invoke({ type: "tool_call", name: delegate.name, id: "assign",
            args: { botId: worker.id, message: "Check the report", requestKey: "assignment",
              outputFiles: withFile ? [file.name] : [], requireUserReview: mode === "manual" } })
          workerId = JSON.parse(result.content).taskId
          return { state: "completed", result: "Assigned" }
        }
        if (collaborationTurn(task) === "assignment")
          return { state: "completed", collaborationExecution: {
            title: "Check report", goal: "Check data", parentThreadId: task.threadId
          } }
        if (task.workId) {
          workId = task.workId
          host.reportBoardOutcome(task.id, mode === "blocked"
            ? { status: "blocked", summary: "Login required", blockedReason: "Login required" }
            : { status: mode === "progress" ? "in_progress" : "in_review", summary: "Data checked" })
          if (withFile) host.recordPeerDelivery(task.id, [file], { [file.name]: file.filePath })
          return { state: "completed", result: "Data checked", ...(withFile ? { files: [file] } : {}) }
        }
        reportId = task.id
        if (withFile) {
          const exchange = store.exchangeHistory(caller.id, workerId)
          expect(exchange.anchor.reply).toMatchObject({ message: "Data checked", fileNames: [file.name] })
          expect(store.getTask(reportId).origin).toMatchObject({
            replyFiles: [file], replyOutputBindings: { [file.name]: file.filePath }
          })
          expect(task.message).toContain(file.attachmentPath)
        }
        candidate = host.peerCompletionCandidate(reportId)
        if (mode !== "no decision") {
          const complete = createBotWorkTools(task, () => host, signal).find(t => t.name === "bot_work_complete")!
          const response = await complete.invoke({ type: "tool_call", name: complete.name, id: "accept", args: {
            workId: mode === "wrong work" ? "unrelated" : workId, requestKey: "accept",
            expectedVersion: current().version + Number(mode === "wrong version")
          } })
          staged = JSON.parse(response.content).receipt
        }
        beforeReply = current().boardStatus
        if (mode === "stale") store.updateBoardMetadata(current(), { title: "Changed after acceptance" })
        if (mode === "stopped") host.cancel(task.id)
        const files = mode === "file" ? [file] : mode === "wrong file" ? [{ ...file, attachmentPath: "/worker/v2/report.png" }] : []
        return {
          state: mode === "failed" ? "failed" : mode === "unknown" ? "outcome_unknown" : "completed",
          result: mode === "silent" ? "(pass)" : mode === "thinking" ? "<think>Internal only</think>" : "Here is the result",
          ...(mode === "missing reply" ? {} : { peerDelivery: { messageId: "persisted-final", files } })
        }
      }
    })
  }, Infinity, errors)
  cleanup.push(async () => { await host.stop(); db.close() })
  host.send({ botId: caller.id, requestId: "request", message: "Ask Worker to check" })
  await vi.waitFor(() => expect(reportId && ["completed", "failed", "outcome_unknown", "cancelled"]
    .includes(store.getTask(reportId).state)).toBe(true))
  expect(errors).not.toHaveBeenCalled()
  expect(store.getTask(workerId).workId).toBe(workId)
  const status = mode === "blocked" ? "blocked" : mode === "progress" ? "in_progress" : "in_review"
  expect(beforeReply).toBe(status)
  expect(current().completionPolicy).toBe(mode === "manual" ? "review_required" : "bot_review")
  if (["manual", "blocked", "progress"].includes(mode)) expect(candidate).toBeUndefined()
  else expect(candidate).toMatchObject({ workId, executionTaskId: workerId })
  if (["wrong work", "wrong version", "manual", "blocked", "progress"].includes(mode))
    expect(staged).toMatchObject({ accepted: false })
  else if (mode !== "no decision") expect(staged).toMatchObject({ staged: true })
  const accepted = mode === "text" || mode === "file"
  expect(current()).toMatchObject({ boardStatus: accepted ? "done" : status, state: accepted ? "completed" : "active" })
  if (accepted) {
    expect(alerts).toEqual([])
    expect(store.boardTimeline(workId).items.filter(event => event.toStatus === "done")).toHaveLength(1)
  }
  if (mode === "manual" || mode === "blocked") expect(alerts).toEqual([status])
  expect(store.recentTasks().some(t => t.origin.kind === "work_result")).toBe(false)
  expect(() => store.getWork(caller.id, workId)).toThrow()
  expect(() => store.getWork(other.id, workId)).toThrow()
  expect(() => host.acceptWorkResult(reportId, workId, current().version)).toThrow()
})
