import { botWorkAttachmentHref } from "../../shared/bots/work-history"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import type { BotDeliveredFile } from "../../shared/bots/file-delivery"
import type { BotMockOutbox } from "../../shared/bots/mock-channel"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { LocalBotHost } from "./host"
import { botImScopeId } from "./im-gateway-store"
import { BotStore } from "./store"
import { createBotResultEvidenceReader } from "./work-result-evidence"
import type { BotWorkResultDecision } from "./work-result-review"
import { normalWorkResultSummary, RetryableBotWorkPublicationError, type BotWorkResultAttachment } from "./work-result-settlement"

const databases: NativeSqliteAdapter[] = []
afterEach(() => databases.splice(0).forEach(db => db.close()))

function fixture(now = Date.now) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  databases.push(db)
  const store = new BotStore(db, now)
  const bot = store.create({ name: "Owner", instructions: "", color: "#123456", modelRef: null })
  const start = (operationId = "work") => {
    const { work, task } = store.createWork({ botId: bot.id, operationId, title: "Report", goal: "Prepare report" })
    store.transition(task.id, "running")
    store.recordPreparedInput(task.id, task.message)
    expect(store.armWorkResultReview(task.id, "incarnation")).toBe(true)
    return { work, task }
  }
  return { db, store, bot, start }
}

function bindPersonalIm(store: BotStore, botId: string, realm = "fixture") {
  const principal = "owner", conversationKey = "personal-dm"
  const binding = {
    id: "personal-binding", botId, kind: "dm" as const, label: "Owner", version: 1,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString()
  }
  if (!store.imGateway.binding(botImScopeId(realm, principal, binding.id)))
    store.imGateway.register(realm, principal, { ...binding, state: "pending", conversationKey: null })
  const { id } = store.imGateway.register(realm, principal, { ...binding, state: "active", conversationKey })
  store.im.importImBinding({ id, botId, kind: "dm", label: "Owner", version: 1,
    channelKey: botImScopeId(realm, principal, conversationKey) })
  return id
}

// Model gateway acknowledgements in queue order. Text and files share a conversation's FIFO.
function deliverQueuedText(store: BotStore) {
  const sent: BotMockOutbox[] = []
  let row: BotMockOutbox | null
  while ((row = store.im.beginDelivery("text"))) {
    store.im.delivered(row.id, "sent")
    sent.push(row)
  }
  return sent
}

const publicationTask = (store: BotStore, workId: string) => store.recentTasks().find(
  task => task.origin.kind === "work_result" && task.origin.review?.phase === "publish" && task.origin.workId === workId
)

// Reproduce an already-committed packet written by the previous release. New
// interrupted runs have no attachment selection, but old delivery receipts must still replay.
function restoreLegacyPacket(db: NativeSqliteAdapter, id: string, attachments: BotWorkResultAttachment[]) {
  db.run("UPDATE bot_work_commands SET receipt=json_set(receipt,'$.attachments',json(?)) WHERE command_id=?",
    [JSON.stringify(attachments), `publication:${id}`])
  expect(db.getRowsModified()).toBe(1)
}

function startReview(store: BotStore, workId: string) {
  store.flushReplies()
  const review = store.recentTasks().find(task => task.origin.kind === "work_result" &&
    task.origin.review?.phase === "review" && task.origin.workId === workId && task.state === "queued")!
  store.transition(review.id, "running")
  return review
}

function commitReadyResult(f: ReturnType<typeof fixture>, operationId?: string) {
  const { work, task } = f.start(operationId)
  f.store.settle(task.id, "completed", null, "Report prepared")
  const review = startReview(f.store, work.id)
  f.store.commitWorkResultReview(review.id, { kind: "ready", summary: "Report verified", evidenceIds: [] })
  f.store.settle(review.id, "completed", null)
  return work
}

it.each([
  { outcome: "ready", stage: "outbox" }, { outcome: "ready", stage: "queued" },
  { outcome: "ready", stage: "running" }, { outcome: "interrupted", stage: "outbox" },
  { outcome: "interrupted", stage: "queued" }, { outcome: "interrupted", stage: "running" }
] as const)("withdraws the older $outcome publication at $stage only after a same-work input is admitted", ({ outcome, stage }) => {
  const f = fixture()
  bindPersonalIm(f.store, f.bot.id)
  const unrelated = commitReadyResult(f, "unrelated")
  const { work, task } = f.start()
  f.store.recordWorkResultEvidence(task.id, { callId: "csv", files: [
    { filePath: "/work/report.csv", attachmentPath: "/retained/report.csv", name: "report.csv", size: 3 }
  ] })
  f.store.settle(task.id, "completed", null, "Report prepared")
  const review = startReview(f.store, work.id)
  if (outcome === "ready") f.store.commitWorkResultReview(review.id, { kind: "ready", summary: "Verified", evidenceIds: [] })
  f.store.settle(review.id, outcome === "ready" ? "completed" : "interrupted", null)
  if (stage !== "outbox") f.store.flushReplies()
  const old = publicationTask(f.store, work.id)
  if (stage === "running") f.store.transition(old!.id, "running")
  const message = "Keep the CSV local; report only in text."
  const next = stage === "running" ? f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "correction", message }) : (() => {
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "correction", message })
    f.store.transition(user.id, "running")
    f.store.recordPreparedInput(user.id, user.message)
    const forwarded = f.store.sendWork({ taskId: user.id, callId: "send", key: "correction" }, work.id, user.message)
    f.store.settle(user.id, "completed", null)
    return forwarded
  })()
  f.store.transition(next.id, "running")
  f.store.recordPreparedInput(next.id, next.message)
  expect(f.store.armWorkResultReview(next.id, "incarnation")).toBe(stage !== "running")
  if (old) {
    expect(f.store.getTask(old.id).state).toBe("cancelled")
    expect(f.store.getWorkResultPublication(old.id)).toBeUndefined()
    expect(f.store.acknowledgeWorkResultPublication(old.id)).toBe(false)
  }
  const reopened = new BotStore(f.db)
  reopened.recover()
  reopened.flushReplies()
  const previous = reopened.recentTasks().find(item => item.origin.kind === "work_result" &&
    item.origin.review?.phase === "publish" && item.origin.executionTaskId === task.id)
  expect(previous?.state).toBe(stage === "outbox" ? undefined : "cancelled")
  expect(publicationTask(reopened, unrelated.id)?.state).toBe("queued")
  expect(f.db.exec("SELECT COUNT(*) FROM bot_im_outbox WHERE file_delivery_id IS NOT NULL")[0].values[0][0]).toBe(0)
})

it.each(["prepared", "withdrawn", "injected", "blocked", "acknowledged"] as const)(
  "preserves publication admission and acknowledgement boundaries (%s)", stage => {
    const f = fixture()
    const work = commitReadyResult(f)
    f.store.flushReplies()
    const publication = publicationTask(f.store, work.id)!
    if (stage === "acknowledged") {
      f.store.transition(publication.id, "running")
      expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    }
    const parent = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "parent", message: "Read the report" })
    f.store.transition(parent.id, "running")
    f.store.recordPreparedInput(parent.id, "")
    const input = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "change", message: "Do not send the CSV" })
    f.store.beginInputPreparation(input.id)
    if (stage === "blocked") f.store.transition(input.id, "failed")
    else {
      f.store.recordPreparedInput(input.id, input.message)
      if (stage === "injected" || stage === "acknowledged") f.store.injectIntoRun(input.id, parent.id)
      if (stage === "withdrawn") f.store.transition(input.id, "cancelled")
    }
    if (stage === "injected") {
      expect(f.store.getTask(publication.id).state).toBe("cancelled")
      expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
    } else if (stage === "acknowledged") {
      expect(f.store.getTask(publication.id).state).toBe("running")
      f.store.settle(publication.id, "completed", null)
      expect(f.store.getTask(publication.id).state).toBe("completed")
    } else {
      f.store.transition(publication.id, "running")
      expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    }
  }
)

it.each(["outbox", "queued", "running"] as const)("withdraws only the target publication on full Stop (%s)", stage => {
  const f = fixture()
  const unrelated = commitReadyResult(f, "unrelated")
  const work = commitReadyResult(f)
  if (stage !== "outbox") f.store.flushReplies()
  const pending = publicationTask(f.store, work.id)
  if (stage === "running") f.store.transition(pending!.id, "running")
  const stopped = f.store.stopWorkDispatch(f.bot.id, work.id)
  if (pending) {
    expect(f.store.getTask(pending.id).state).toBe("cancelled")
    expect(f.store.acknowledgeWorkResultPublication(pending.id)).toBe(false)
    if (stage === "running") f.store.settle(pending.id, "interrupted", null)
  }
  const reopened = new BotStore(f.db)
  reopened.recover()
  reopened.changeWork(f.bot.id, work.id, stopped.version, "continue", "continue")
  reopened.flushReplies()
  expect(publicationTask(reopened, work.id)?.state).toBe(stage === "outbox" ? undefined : "cancelled")
  expect(publicationTask(reopened, unrelated.id)?.state).toBe("queued")
})

it("does not withdraw a publication already acknowledged when the user stops the work", () => {
  const f = fixture()
  const work = commitReadyResult(f)
  f.store.flushReplies()
  const publication = publicationTask(f.store, work.id)!
  f.store.transition(publication.id, "running")
  expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  f.store.stopWorkDispatch(f.bot.id, work.id)
  expect(f.store.getTask(publication.id).state).toBe("running")
  f.store.settle(publication.id, "completed", null)
  expect(f.store.getTask(publication.id).state).toBe("completed")
})

it.each(["completed", "failed"] as const)("keeps the actual %s outcome when independent review is unavailable", state => {
  const { store, start } = fixture()
  const { work, task } = start()
  const result = "24 tests passed; category whitespace differs from the requirement."
  store.settle(task.id, state, state === "failed" ? "execution failed" : null, result)
  const review = startReview(store, work.id)
  const committed = store.commitWorkResultReview(review.id, null)
  expect(committed).toMatchObject({ state: "publish", publication: {
    kind: state === "completed" ? "reported" : "blocked", summary: expect.stringContaining(result)
  } })
  if (committed.state !== "publish") throw new Error("Expected publication")
  expect(committed.publication.summary).toContain("未独立核验")
  expect(store.commitWorkResultReview(review.id, null)).toEqual(committed)
  store.settle(review.id, "completed", null)
  store.flushReplies()
  const publication = publicationTask(store, work.id)!
  store.transition(publication.id, "running")
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(store.getWork(work.botId, work.id)).toMatchObject({
    state: "active", executionState: state,
    resultConclusion: { kind: state === "completed" ? "reported" : "blocked" }
  })
  store.settle(publication.id, "completed", null)
  const next = store.enqueue({ botId: work.botId, workId: work.id, requestId: "next-input", message: "Continue this task" })
  store.transition(next.id, "running")
  store.recordPreparedInput(next.id, next.message)
  expect(store.getWork(work.botId, work.id).resultConclusion).toBeUndefined()
})

it("bounds the unverified outcome without hiding that it is incomplete", () => {
  const { store, start } = fixture()
  const { work, task } = start()
  store.settle(task.id, "completed", null, "x".repeat(1600) + "TAIL_NOT_SHOWN")
  const review = startReview(store, work.id)
  const committed = store.commitWorkResultReview(review.id, null)
  expect(committed).toMatchObject({ state: "publish", publication: {
    summary: expect.stringContaining("完整结果请查看原任务")
  } })
  if (committed.state !== "publish") throw new Error("Expected publication")
  expect(committed.publication.summary).not.toContain("TAIL_NOT_SHOWN")
})

it.each(["execution interrupted", "review interrupted", "review unavailable", "service unverified"] as const)(
  "keeps formal attachments private when %s without a parent selection",
  (scenario) => {
    const { store, start } = fixture()
    const { work, task } = start()
    const file = { filePath: "/work/report.zip", attachmentPath: "/retained/latest/report.zip", name: "report.zip", size: 3 }
    store.recordWorkResultEvidence(task.id, {
      callId: "earlier", assistantMessageId: "older-anchor", files: [{ ...file, attachmentPath: "/retained/old/report.zip" }]
    })
    store.recordWorkResultEvidence(task.id, { callId: "formal", assistantMessageId: "file-anchor", files: [file] })
    if (scenario === "service unverified") store.acceptCommand(task.id, {
      id: "preview", threadId: work.threadId, command: "preview", cwd: "/work", startedAt: 1, notifyOnComplete: false
    })
    store.settle(task.id, scenario === "execution interrupted" ? "interrupted" : "completed", null)
    if (scenario === "review interrupted" || scenario === "review unavailable" || scenario === "service unverified") {
      const review = startReview(store, work.id)
      if (scenario === "review unavailable") store.commitWorkResultReview(review.id, null)
      if (scenario === "service unverified") store.commitWorkResultReview(review.id, {
        kind: "ready", summary: "Preview result", evidenceIds: [], serviceIds: ["preview"]
      })
      store.settle(review.id, scenario === "review interrupted" ? "interrupted" : "completed", null)
    }
    store.flushReplies()
    const publication = publicationTask(store, work.id)!
    store.transition(publication.id, "running")
    expect(store.getWorkResultPublication(publication.id)).toMatchObject({
      kind: scenario.endsWith("interrupted") ? "interrupted" : scenario === "review unavailable" ? "reported" : "blocked",
      attachments: []
    })
  }
)

it.each([
  { outcome: "unavailable", input: "same" },
  { outcome: "interrupted", input: "same" },
  { outcome: "unavailable", input: "withdrawn" },
  { outcome: "interrupted", input: "withdrawn" },
  { outcome: "unavailable", input: "replacement" },
  { outcome: "interrupted", input: "replacement" },
  { outcome: "repair unavailable", input: "replacement" },
  { outcome: "implicit selection", input: "replacement" }
] as const)("withholds unselected files from the $input input when review is $outcome", ({ outcome, input }) => {
  const { store, bot, start } = fixture()
  const { work, task } = start()
  const old = { filePath: "/work/report.csv", attachmentPath: "/retained/report.csv", name: "report.csv", size: 3 }
  const revised = { filePath: "/work/report.xlsx", attachmentPath: "/retained/report.xlsx", name: "report.xlsx", size: 9 }
  store.recordWorkResultEvidence(task.id, { callId: "original-file", files: [old] })
  store.acceptCommand(task.id, {
    id: "original-check", threadId: work.threadId, command: "check report", cwd: "/work", startedAt: 1,
    notifyOnComplete: true
  })
  store.settle(task.id, "completed", null, "Waiting for the original report check")

  let current = task
  if (input !== "same") {
    current = store.enqueue({ botId: bot.id, workId: work.id, requestId: "change-delivery",
      message: input === "withdrawn" ? "Do not send the CSV. Report in text only." : "Send only the revised workbook." })
    store.transition(current.id, "running")
    store.recordPreparedInput(current.id, current.message)
    expect(store.armWorkResultReview(current.id, "incarnation")).toBe(true)
    if (input === "replacement") store.recordWorkResultEvidence(current.id, { callId: "replacement-file", files: [revised] })
    store.settle(current.id, "completed", null, "Updated requested result")
  }
  store.settleCommand({ id: "original-check", threadId: work.threadId, exitCode: 0, output: "Check complete",
    cancelled: false, truncated: false })
  const callback = store.recentTasks().find(item => item.origin.kind === "notification")!
  store.transition(callback.id, "running")
  store.settle(callback.id, "completed", null, "Verification finished")

  const review = startReview(store, work.id)
  const evidence = store.getWorkResultReview(review.id)
  expect(evidence?.executionTaskId).toBe(input === "same" ? callback.id : current.id)
  expect(evidence?.evidence.find(item => item.taskId === task.id)?.deliveries).toMatchObject([{ file: old }])
  if (outcome === "unavailable") {
    store.commitWorkResultReview(review.id, null)
  } else if (outcome === "implicit selection") {
    store.commitWorkResultReview(review.id, { kind: "ready", summary: "Revised result", evidenceIds: [] })
  } else if (outcome === "repair unavailable") {
    const repair = store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Workbook lacks verification", instruction: "Verify the retained workbook", evidenceIds: []
    })
    if (repair.state !== "repair") throw new Error("Expected an original-work repair")
    store.settle(review.id, "completed", null)
    store.transition(repair.task.id, "running")
    store.settle(repair.task.id, "completed", null, "Workbook verified")
    const next = startReview(store, work.id)
    store.commitWorkResultReview(next.id, null)
    store.settle(next.id, "completed", null)
  }
  if (outcome !== "repair unavailable")
    store.settle(review.id, outcome === "interrupted" ? "interrupted" : "completed", null)

  store.flushReplies()
  const publication = publicationTask(store, work.id)!
  store.transition(publication.id, "running")
  expect(store.getWorkResultPublication(publication.id)?.attachments.map(item => item.file)).toEqual(
    []
  )
})

it.each([
  { outcome: "unavailable", deliverReplacement: false, legacy: false },
  { outcome: "interrupted", deliverReplacement: false, legacy: false },
  { outcome: "unavailable", deliverReplacement: true, legacy: false },
  { outcome: "interrupted", deliverReplacement: true, legacy: false },
  { outcome: "unavailable", deliverReplacement: true, legacy: true }
] as const)("uses the in-run supplement's file boundary ($outcome, replacement=$deliverReplacement, legacy=$legacy)",
  ({ outcome, deliverReplacement, legacy }) => {
    const { db, store, bot, start } = fixture()
    const { work, task } = start()
    const old = { filePath: "/work/report.csv", attachmentPath: "/retained/report.csv", name: "report.csv", size: 3 }
    const revised = { filePath: "/work/report.xlsx", attachmentPath: "/retained/report.xlsx", name: "report.xlsx", size: 9 }
    store.recordWorkResultEvidence(task.id, { callId: "original-file", files: [old] })
    const supplement = store.enqueue({ botId: bot.id, workId: work.id, requestId: "change-delivery",
      message: deliverReplacement ? "Send only the revised workbook." : "Do not send the CSV. Report in text only." })
    store.recordPreparedInput(supplement.id, supplement.message)
    expect(store.injectIntoRun(supplement.id, task.id)).toBe(true)
    if (deliverReplacement) store.recordWorkResultEvidence(task.id, { callId: "replacement-file", files: [revised] })
    if (legacy) db.run("UPDATE bot_work_items SET work_review_json=json_remove(work_review_json,'$.attachmentBoundary') WHERE id=?", [work.id])
    store.settleRun(task.id, [supplement.id], "completed", null, "Updated requested result")

    const review = startReview(store, work.id)
    expect(store.getWorkResultReview(review.id)?.evidence[0].deliveries.map(item => item.file)).toEqual(
      deliverReplacement ? [old, revised] : [old]
    )
    if (outcome === "unavailable") store.commitWorkResultReview(review.id, null)
    store.settle(review.id, outcome === "interrupted" ? "interrupted" : "completed", null)

    store.flushReplies()
    const publication = publicationTask(store, work.id)!
    store.transition(publication.id, "running")
    expect(store.getWorkResultPublication(publication.id)?.attachments.map(item => item.file)).toEqual(
      []
    )
  }
)

it.each([
  { action: "retain", message: "Keep the submitted CSV. Add an explanation to the final response.", kind: "ready", normal: false },
  { action: "withdraw", message: "Do not send the CSV. Report in text only.", kind: "ready", normal: false },
  { action: "omit", message: "Do not send the CSV. Report in text only.", kind: "reported", normal: false },
  { action: "replace", message: "Send only the revised workbook.", kind: "ready", normal: false },
  { action: "retain", message: "Keep the submitted CSV. Add an explanation to the final response.", kind: "reported", normal: true },
  { action: "withdraw", message: "Do not send the CSV. Report in text only.", kind: "reported", normal: true },
  { action: "replace", message: "Send only the revised workbook.", kind: "reported", normal: true }
] as const)("publishes the selected attachment after an in-run supplement ($action, normal=$normal)", async ({
  action, message, kind, normal
}) => {
  const { bot, store, start } = fixture()
  const { work, task } = start()
  const old = { filePath: "/work/report.csv", attachmentPath: "/retained/report.csv", name: "report.csv", size: 3 }
  const revised = { filePath: "/work/report.xlsx", attachmentPath: "/retained/report.xlsx", name: "report.xlsx", size: 9 }
  const originalReceipt = { sourceTaskId: task.id, callId: "original-file", fileIndex: 0 }
  const revisedReceipt = { sourceTaskId: task.id, callId: "replacement-file", fileIndex: 0 }
  store.recordWorkResultEvidence(task.id, {
    callId: originalReceipt.callId, assistantMessageId: "original-anchor", files: [old]
  })
  const user = store.enqueue({ botId: bot.id, requestId: "supplement", message })
  store.transition(user.id, "running")
  store.recordPreparedInput(user.id, user.message)
  const supplement = store.sendWork({ taskId: user.id, callId: "forward", key: "supplement" }, work.id, user.message)
  store.recordPreparedInput(supplement.id, supplement.message)
  expect(store.injectIntoRun(supplement.id, task.id)).toBe(true)
  store.settle(user.id, "completed", null)
  if (action === "replace") {
    store.recordWorkResultEvidence(task.id, {
      callId: revisedReceipt.callId, assistantMessageId: "replacement-anchor", files: [revised]
    })
  }
  store.settleRun(task.id, [supplement.id], "completed", null, "Updated result and explanation")

  const review = startReview(store, work.id)
  const context = store.getWorkResultReview(review.id)!
  const defaults = context.defaultAttachments
  expect(defaults).toEqual(action === "replace" ? [revisedReceipt] : [])
  expect(context.requests.at(-1)?.text).toBe(message)
  const reader = createBotResultEvidenceReader(
    { botId: bot.id, workId: work.id, threadId: work.threadId, executionTaskId: task.id, reviewTaskId: review.id },
    () => context.evidence.flatMap(execution => execution.deliveries.map(delivery => ({
      ...delivery, kind: "snapshot" as const, root: "/retained"
    })))
  )
  const catalogue = reader.list().items
  const originalId = catalogue.find(item => item.reference.callId === originalReceipt.callId)!.id
  const selected = action === "retain" ? [originalReceipt] : action === "replace" ? [revisedReceipt] : []
  const ids = action === "retain" ? [originalId] : action === "replace" ? [catalogue.find(item => item.reference.callId === revisedReceipt.callId)!.id] : []
  const decision: BotWorkResultDecision | null = normal || action === "omit" ? null : {
    kind: "ready", summary: "Updated result and explanation", evidenceIds: [], attachments: ids
  }
  store.commitWorkResultReview(review.id, decision,
    selected, [], undefined,
    normal ? { messageId: "normal-response", finalText: "Updated result and explanation",
      filesSelected: true } : undefined)
  store.settle(review.id, "completed", null)

  store.flushReplies()
  const publication = publicationTask(store, work.id)!
  store.transition(publication.id, "running")
  const expected = action === "retain"
    ? [{ ...originalReceipt, assistantMessageId: "original-anchor", file: old }]
    : action === "replace"
      ? [{ ...revisedReceipt, assistantMessageId: "replacement-anchor", file: revised }]
      : []
  expect(store.getWorkResultPublication(publication.id)).toMatchObject({ kind, attachments: expected })
  const mirror = vi.spyOn(store.im, "mirrorPersonal")
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
  expect(mirror).toHaveBeenCalledOnce()
  expect(mirror.mock.calls[0].slice(0, 3)).toEqual([
    expect.objectContaining({ id: publication.id }), expect.any(String), expected.map(item => item.file)
  ])
})

it.each(["interrupted", "unverified"])("keeps all files inside the task when %s without a selection", mode => {
  const { store, bot, start } = fixture()
  const bindingId = bindPersonalIm(store, bot.id)
  const { work, task } = start()
  const duplicate = { filePath: "/work/report-0.zip", attachmentPath: "/retained/old/report-0.zip",
    name: "report-0.zip", size: 3 }
  store.recordWorkResultEvidence(task.id, { callId: "superseded", assistantMessageId: "old-card", files: [duplicate] })
  for (let index = 0; index < 10; index++) {
    const name = `report-${index}.zip`
    store.recordWorkResultEvidence(task.id, {
      callId: `delivery-${index}`, assistantMessageId: `card-${index}`,
      files: [{ filePath: `/work/${name}`, attachmentPath: `/retained/${name}`, name, size: 3 }]
    })
  }
  store.settle(task.id, mode === "interrupted" ? "interrupted" : "completed", null)
  if (mode === "unverified") {
    const review = startReview(store, work.id)
    expect(store.commitWorkResultReview(review.id, null).state).toBe("publish")
    store.settle(review.id, "completed", null)
  }
  store.flushReplies()
  const publication = publicationTask(store, work.id)!
  store.transition(publication.id, "running")
  const result = store.getWorkResultPublication(publication.id)!
  expect(result).toMatchObject({
    kind: mode === "interrupted" ? "interrupted" : "reported",
    attachments: []
  })
  expect(result.moreAttachments).toBeUndefined()
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(store.im.beginDelivery("text")).toMatchObject({ bindingId, workId: work.id })
  expect(store.im.beginDelivery("file")).toBeNull()
  expect(store.im.fileStatuses(bot.id, work.threadId, "delivery-1")).toEqual([])
  expect(store.im.fileStatuses(bot.id, work.threadId, "superseded")).toEqual([])
})

it.each([
  { count: 9, explicitCount: undefined, sent: 0, remaining: 0 },
  { count: 18, explicitCount: 18, sent: 18, remaining: 0 },
  { count: 18, explicitCount: 8, sent: 8, remaining: 0 },
  { count: 18, explicitCount: 0, sent: 0, remaining: 0 }
])("publishes only the $sent selected files out of $count staged (selection=$explicitCount)", ({
  count, explicitCount, sent, remaining
}) => {
  const { db, store, bot, start } = fixture()
  const bindingId = bindPersonalIm(store, bot.id)
  const { work, task } = start()
  const files = Array.from({ length: count }, (_, index) => {
    const name = `report-${index}.zip`
    return { filePath: `/work/${name}`, attachmentPath: `/retained/${name}`, name, size: index }
  })
  store.recordWorkResultEvidence(task.id, {
    callId: "superseded", assistantMessageId: "old-card",
    files: [{ ...files[0], attachmentPath: "/retained/old/report-0.zip" }]
  })
  for (let offset = 0; offset < files.length; offset += 8) {
    store.recordWorkResultEvidence(task.id, {
      callId: `delivery-${offset}`, assistantMessageId: `card-${offset}`, files: files.slice(offset, offset + 8)
    })
  }
  store.addBoardBotComment(store.getBoardWork(work.id), task, "batch", "Reports prepared")
  store.settle(task.id, "completed", null, "Reports prepared")
  const review = startReview(store, work.id)
  const defaults = store.getWorkResultReview(review.id)!.defaultAttachments
  expect(defaults).toHaveLength(Math.min(count, 16))
  const expected = files.slice().reverse().slice(0, sent)
  const selected = explicitCount === undefined ? undefined : expected.map(file => {
    const index = files.indexOf(file)
    return { sourceTaskId: task.id, callId: `delivery-${index - index % 8}`, fileIndex: index % 8 }
  })
  const decision = {
    kind: "ready" as const, summary: "Reports verified", evidenceIds: [],
    ...(selected ? { attachments: selected.map((_, index) => index.toString(16).padStart(64, "0")) } : {})
  }
  const committed = store.commitWorkResultReview(review.id, decision, selected)
  if (committed.state !== "publish") throw new Error("Expected a publication")
  expect(committed.publication.attachments.map(item => item.file)).toEqual(expected)
  expect(committed.publication.moreAttachments).toEqual(remaining ? {
    count: remaining, messageId: `card-${Math.floor((count - sent - 1) / 8) * 8}`
  } : undefined)
  store.settle(review.id, "completed", null)
  store.flushReplies()
  const publication = publicationTask(store, work.id)!
  store.transition(publication.id, "running")
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(false)

  const comment = store.boardTimeline(work.id).items.find(item => item.body === "Reports prepared")
  expect(comment?.attachments?.map(item => item.file) ?? []).toEqual(expected)
  expect(store.boardAttachments(store.getBoardWork(work.id))?.map(item => item.file) ?? []).toEqual(expected)
  const text = store.im.beginDelivery("text")!
  expect(text).toMatchObject({ bindingId, workId: work.id, text: remaining
    ? `Reports verified\n\n原任务还有 ${remaining} 个文件可查看。请在 CmbCowork 中打开原任务。` : "Reports verified" })
  expect(store.im.beginDelivery("file")).toBeNull()
  store.im.delivered(text.id, "sent")
  const received: BotDeliveredFile[] = []
  for (let index = 0; index < expected.length; index++) {
    const row = store.im.beginDelivery("file")!
    expect(row).toMatchObject({ bindingId, workId: work.id, sourceTaskId: publication.id })
    expect(row.files).toHaveLength(1)
    received.push(row.files![0])
    store.im.delivered(row.id, "sent")
  }
  expect(received).toEqual(expect.arrayContaining(expected))
  expect(store.im.beginDelivery("file")).toBeNull()
  expect(store.im.fileStatuses(bot.id, work.threadId, "superseded")).toEqual([])
  expect(db.exec("SELECT COUNT(*) FROM bot_im_outbox WHERE source_task_id=?", [publication.id])[0].values[0][0])
    .toBe(sent + 1)
})

it("sends only the newly selected ninth file after a legacy eight-file IM publication", () => {
  const { db, store, bot, start } = fixture()
  const bindingId = bindPersonalIm(store, bot.id)
  const { work, task } = start()
  const files = Array.from({ length: 9 }, (_, index) => {
    const name = `report-${index}.zip`
    return { filePath: `/work/${name}`, attachmentPath: `/retained/${name}`, name, size: index }
  })
  store.recordWorkResultEvidence(task.id, { callId: "first", files: files.slice(0, 8) })
  store.recordWorkResultEvidence(task.id, { callId: "second", files: files.slice(8) })
  store.settle(task.id, "outcome_unknown", "Completion unconfirmed")
  store.flushReplies()
  const interrupted = publicationTask(store, work.id)!
  const selected = files.map((file, index) => ({ sourceTaskId: task.id, callId: index < 8 ? "first" : "second", fileIndex: index % 8, file })).reverse()
  restoreLegacyPacket(db, interrupted.requestId, selected.slice(0, 8))
  store.transition(interrupted.id, "running")
  expect(store.getWorkResultPublication(interrupted.id)?.attachments.map(item => item.file))
    .toEqual(files.slice(1).reverse())
  expect(store.acknowledgeWorkResultPublication(interrupted.id)).toBe(true)
  store.settle(interrupted.id, "completed", null)
  deliverQueuedText(store)
  for (let index = 0; index < 8; index++) {
    const row = store.im.beginDelivery("file")!
    store.im.delivered(row.id, "sent")
  }

  const user = store.enqueue({ botId: bot.id, requestId: "continue-review", message: "Check the saved reports." })
  store.transition(user.id, "running")
  store.recordPreparedInput(user.id, user.message)
  store.changeWork(bot.id, work.id, store.getWork(bot.id, work.id).version, "continue", "continue",
    { taskId: user.id, callId: "continue", key: "continue" })
  store.settle(user.id, "completed", null)
  const review = startReview(store, work.id)
  const committed = store.commitWorkResultReview(review.id, { kind: "ready", summary: "Verified", evidenceIds: [],
    attachments: selected.map((_, index) => index.toString(16).padStart(64, "0")) }, selected)
  expect(committed.state).toBe("publish")
  store.settle(review.id, "completed", null)
  store.flushReplies()
  const final = store.recentTasks().find(item => item.state === "queued" && item.origin.kind === "work_result" &&
    item.origin.review?.phase === "publish" && item.origin.workId === work.id)!
  store.transition(final.id, "running")
  expect(store.getWorkResultPublication(final.id)?.attachments.map(item => item.file)).toEqual(files.slice().reverse())
  expect(store.acknowledgeWorkResultPublication(final.id)).toBe(true)
  deliverQueuedText(store)
  expect(store.im.beginDelivery("file")).toMatchObject({ bindingId, sourceTaskId: final.id, files: [files[0]] })
  expect(store.im.beginDelivery("file")).toBeNull()
})

it("exposes only acknowledged exact versions to the original attachment cards and retries one failed file", () => {
  const { store, bot, start } = fixture()
  const bindingId = bindPersonalIm(store, bot.id)
  const { work, task } = start()
  const file = { filePath: "/work/report.csv", attachmentPath: `/work/.bot-deliveries/${"b".repeat(64)}/report.csv`,
    name: "report.csv", size: 3 }
  const draft = { ...file, attachmentPath: `/work/.bot-deliveries/${"a".repeat(64)}/report.csv` }
  const other = { filePath: "/work/checks.txt", attachmentPath: `/work/.bot-deliveries/${"c".repeat(64)}/checks.txt`,
    name: "checks.txt", size: 5 }
  store.recordWorkResultEvidence(task.id, { callId: "draft", files: [draft], assistantMessageId: "unselected" })
  store.recordWorkResultEvidence(task.id, { callId: "confirmed", files: [file, other], assistantMessageId: "approved" })
  store.addBoardBotComment(store.getBoardWork(work.id), task, "report", "Report prepared")
  store.settle(task.id, "completed", null, "Report prepared")
  const review = startReview(store, work.id)
  const selected = [0, 1].map(fileIndex => ({ sourceTaskId: task.id, callId: "confirmed", fileIndex }))
  expect(store.commitWorkResultReview(review.id, { kind: "ready", summary: "Report verified", evidenceIds: [],
    attachments: ["a".repeat(64), "b".repeat(64)] }, selected).state).toBe("publish")
  store.settle(review.id, "completed", null)
  store.flushReplies()
  const publication = publicationTask(store, work.id)!
  store.transition(publication.id, "running")
  const statuses = (callId = "confirmed") => store.im.fileStatuses(bot.id, work.threadId, callId)
  expect(store.im.beginDelivery("file")).toBeNull()
  expect(statuses()).toEqual([])
  expect(store.boardAttachments(store.getBoardWork(work.id))).toBeUndefined()
  expect(store.boardTimeline(work.id).items).toEqual([])

  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
  const attachments = [file, other].map((file, fileIndex) => ({
    file, source: { threadId: work.threadId, assistantMessageId: "approved", callId: "confirmed", fileIndex }
  }))
  expect(store.boardAttachments(store.getBoardWork(work.id))).toEqual(attachments)
  expect(store.boardTimeline(work.id).items).toMatchObject([{ body: "Report prepared", attachments }])
  expect(statuses("draft")).toEqual([])
  expect(statuses()).toEqual(expect.arrayContaining([
    expect.objectContaining({ file, state: "pending" }), expect.objectContaining({ file: other, state: "pending" })
  ]))
  deliverQueuedText(store)
  const [first, second] = Array.from({ length: 2 }, () => {
    const row = store.im.beginDelivery("file")!
    expect(row).toMatchObject({ sourceTaskId: publication.id, bindingId })
    expect(store.im.beginDelivery("file")).toBeNull()
    if (row.files?.[0].filePath === file.filePath) store.im.delivered(row.id, "failed", "FILE_REJECTED")
    else store.im.delivered(row.id, "sent")
    return row
  })
  const failed = first.files?.[0].filePath === file.filePath ? first : second
  const untouched = failed === first ? second : first
  expect(statuses()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: failed.id, file, state: "failed", reasonCode: "FILE_REJECTED" }),
    expect.objectContaining({ id: untouched.id, file: other, state: "sent" })
  ]))
  store.im.retryFile(bot.id, failed.id)
  expect(statuses()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: failed.id, file, state: "pending", retrying: true }),
    expect.objectContaining({ id: untouched.id, file: other, state: "sent" })
  ]))
  expect(store.im.beginDelivery("file")).toMatchObject({
    id: failed.id, fileDeliveryId: failed.fileDeliveryId, retryRequested: true, files: [file]
  })
  expect(store.im.beginDelivery("file")).toBeNull()
})

it.each([
  { previousState: "pending", differentSnapshot: false, queuesFile: false },
  { previousState: "sending", differentSnapshot: false, queuesFile: false },
  { previousState: "accepted", differentSnapshot: false, queuesFile: false },
  { previousState: "sent", differentSnapshot: false, queuesFile: false },
  { previousState: "sent", differentSnapshot: true, queuesFile: true },
  { previousState: "failed", differentSnapshot: false, queuesFile: true },
  { previousState: "unknown", differentSnapshot: false, queuesFile: false },
  { previousState: "unknown", differentSnapshot: true, queuesFile: true },
  { previousState: "sent", differentSnapshot: false, queuesFile: false, mixed: true },
  { previousState: "sent", differentSnapshot: false, queuesFile: true, mixed: true, otherState: "failed" },
  { previousState: "pending", differentSnapshot: false, queuesFile: false, routeChange: "revoked" },
  { previousState: "sent", differentSnapshot: false, queuesFile: true, routeChange: "other" }
] as const)("keeps personal IM delivery exact when a result review resumes ($previousState, different=$differentSnapshot, mixed=$mixed, other=$otherState, route=$routeChange)", ({
  previousState, differentSnapshot, queuesFile, mixed = false, otherState = "unknown" as const, routeChange
}) => {
  let now = Date.now()
  const { db, store, bot, start } = fixture(() => now)
  const bindingId = bindPersonalIm(store, bot.id)
  const otherRealm = "other-realm"
  const otherBindingId = routeChange === "other" ? bindPersonalIm(store, bot.id, otherRealm) : undefined
  if (otherBindingId) bindPersonalIm(store, bot.id)
  // Both publications share a timestamp after the routes were actually activated.
  now = Date.now()
  if (previousState === "pending") store.im.setAllOffline()

  const { work, task } = start()
  const draft = { filePath: "/work/report.csv", attachmentPath: `/work/.bot-deliveries/${"a".repeat(64)}/report.csv`,
    name: "report.csv", size: 3 }
  const latest = { ...draft, attachmentPath: `/work/.bot-deliveries/${"b".repeat(64)}/report.csv` }
  const other = { filePath: "/work/checks.txt", attachmentPath: `/work/.bot-deliveries/${"c".repeat(64)}/checks.txt`,
    name: "checks.txt", size: 5 }
  const draftRef = { sourceTaskId: task.id, callId: "draft", fileIndex: 0 }
  const latestRef = { sourceTaskId: task.id, callId: "latest", fileIndex: mixed ? 1 : 0 }
  const otherRef = { sourceTaskId: task.id, callId: "latest", fileIndex: 0 }
  const status = (callId: string, file: typeof draft) => store.im.fileStatuses(bot.id, work.threadId, callId)
    .find(item => item.file.filePath === file.filePath && item.file.attachmentPath === file.attachmentPath)
  store.recordWorkResultEvidence(task.id, { callId: draftRef.callId, files: [draft] })
  store.recordWorkResultEvidence(task.id, { callId: latestRef.callId, files: mixed ? [other, latest] : [latest] })
  store.settle(task.id, "outcome_unknown", "Completion unconfirmed")

  const publish = (kind: "interrupted" | "ready", files: typeof draft[]) => {
    store.flushReplies()
    const publication = store.recentTasks().find(item => item.state === "queued" &&
      item.origin.kind === "work_result" && item.origin.review?.phase === "publish" && item.origin.workId === work.id)
    if (!publication) throw new Error("Expected a queued publication")
    if (kind === "interrupted") restoreLegacyPacket(db, publication.requestId, [
      { ...latestRef, file: latest }, ...(mixed ? [{ ...otherRef, file: other }] : [])
    ])
    store.transition(publication.id, "running")
    const result = store.getWorkResultPublication(publication.id)
    expect(result?.kind).toBe(kind)
    expect(result?.attachments.map(item => item.file)).toEqual(files)
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    return publication
  }

  const interruption = publish("interrupted", mixed ? [latest, other] : [latest])
  const sentText = deliverQueuedText(store)
  const initialFileId = `im-personal-${interruption.id}:file:0`
  if (previousState === "pending") {
    expect(store.im.beginDelivery("file")).toBeNull()
  } else {
    const initialRows = Array.from({ length: mixed ? 2 : 1 }, () => {
      const row = store.im.beginDelivery("file")!
      if (row.id !== initialFileId) store.im.delivered(row.id, otherState)
      else if (previousState === "sending") store.im.progress(row.id, 37)
      else store.im.delivered(row.id, previousState)
      return row
    })
    expect(initialRows).toContainEqual(expect.objectContaining({
      id: initialFileId, fileDeliveryId: initialFileId, sourceTaskId: interruption.id, bindingId, files: [latest]
    }))
  }
  expect(status(latestRef.callId, latest)).toMatchObject({ id: initialFileId, state: previousState })
  expect(status(draftRef.callId, draft)).toBeUndefined()

  if (routeChange === "revoked") {
    const route = store.imGateway.binding(bindingId)!
    store.imGateway.register(route.realm, route.principal, { ...route.binding, version: 2, state: "revoked" })
    store.im.revoke(bot.id, bindingId, 1)
    expect(status(latestRef.callId, latest)).toMatchObject({ id: initialFileId, state: "blocked" })
  } else if (otherBindingId) {
    // Restore a route that was already authorized before the work was admitted.
    expect(bindPersonalIm(store, bot.id, otherRealm)).toBe(otherBindingId)
  }

  const user = store.enqueue({ botId: bot.id, requestId: "continue-review", message: "Continue checking the saved reports." })
  store.transition(user.id, "running")
  store.recordPreparedInput(user.id, user.message)
  const current = store.getWork(bot.id, work.id)
  store.changeWork(bot.id, work.id, current.version, "continue", "continue",
    { taskId: user.id, callId: "continue", key: "continue" })
  store.settle(user.id, "completed", null, "The original review will continue.")
  const review = startReview(store, work.id)
  const selected = differentSnapshot ? draft : latest
  const selectedRef = differentSnapshot ? draftRef : latestRef
  expect(store.commitWorkResultReview(review.id, {
    kind: "ready", summary: "Report verified.", evidenceIds: [],
    attachments: mixed ? ["a".repeat(64), "b".repeat(64)] : ["a".repeat(64)]
  }, mixed ? [selectedRef, otherRef] : [selectedRef]).state).toBe("publish")
  store.settle(review.id, "completed", null)

  const final = publish("ready", mixed ? [selected, other] : [selected])
  sentText.push(...deliverQueuedText(store))
  expect(db.exec(`SELECT COUNT(*) FROM bot_im_outbox WHERE source_task_id=? AND file_delivery_id IS NOT NULL`,
    [final.id])[0].values).toEqual([[queuesFile ? 1 : 0]])
  if (queuesFile) {
    const queued = mixed ? other : selected
    const ref = mixed ? otherRef : selectedRef
    const delivery = store.im.beginDelivery("file")!
    expect(delivery).toMatchObject({
      id: `im-personal-${final.id}:file:0`, fileDeliveryId: `im-personal-${final.id}:file:0`,
      sourceTaskId: final.id, bindingId: otherBindingId ?? bindingId, files: [queued]
    })
    expect(status(ref.callId, queued)).toMatchObject({ id: delivery.id, state: "sending" })
    store.im.delivered(delivery.id, "sent")
    expect(status(ref.callId, queued)).toMatchObject({ id: delivery.id, state: "sent" })
  } else if (routeChange === "revoked") {
    expect(status(latestRef.callId, latest)).toMatchObject({ id: initialFileId, state: "blocked" })
    expect(store.im.beginDelivery("text")).toBeNull()
  } else {
    expect(status(latestRef.callId, latest)).toMatchObject({
      id: initialFileId, state: previousState, ...(previousState === "sending" ? { progress: 37 } : {})
    })
    if (previousState === "pending") {
      expect(store.im.beginDelivery("file")).toBeNull()
      store.im.setOnline(bot.id, bindingId, true)
      sentText.push(...deliverQueuedText(store))
      expect(store.im.beginDelivery("file")).toMatchObject({
        id: initialFileId, fileDeliveryId: initialFileId, sourceTaskId: interruption.id, bindingId, files: [latest]
      })
      expect(store.im.beginDelivery("file")).toBeNull()
      store.im.delivered(initialFileId, "failed", "FILE_REJECTED")
      const failed = status(latestRef.callId, latest)!
      expect(failed).toMatchObject({ id: initialFileId, state: "failed", reasonCode: "FILE_REJECTED" })
      store.im.retryFile(bot.id, failed.id)
      sentText.push(...deliverQueuedText(store))
      expect(store.im.beginDelivery("file")).toMatchObject({
        id: initialFileId, fileDeliveryId: initialFileId, retryRequested: true, files: [latest]
      })
      store.im.delivered(initialFileId, "sent")
    } else if (previousState === "sending") {
      expect(store.im.mayDeliver(initialFileId)).toBe(true)
      store.im.delivered(initialFileId, "sent")
    } else if (previousState === "accepted") {
      expect(store.im.receiptBatch()).toMatchObject([{ id: initialFileId, fileDeliveryId: initialFileId }])
      store.im.receipt(initialFileId, "sent")
    }
    expect(status(latestRef.callId, latest)).toMatchObject({
      id: initialFileId, state: previousState === "unknown" ? "unknown" : "sent"
    })
  }
  if (mixed || differentSnapshot)
    expect(status(latestRef.callId, latest)).toMatchObject({ id: initialFileId, state: previousState })
  const uncertain = previousState === "unknown" ? status(latestRef.callId, latest)
    : mixed && otherState === "unknown" ? status(otherRef.callId, other) : undefined
  if (uncertain) {
    expect(uncertain).toMatchObject({
      id: `im-personal-${interruption.id}:file:${mixed ? 1 : 0}`, state: "unknown"
    })
    expect(() => store.im.retryFile(bot.id, uncertain.id)).toThrow("送达不确定")
  }
  expect(store.im.beginDelivery("file")).toBeNull()
  if (routeChange !== "revoked")
    expect([...sentText, ...deliverQueuedText(store)]).toContainEqual(
      expect.objectContaining({ sourceTaskId: final.id, bindingId: otherBindingId ?? bindingId, text: "Report verified." })
    )
})

it("retries only the same durable publication after a recoverable dispatch error", async () => {
  const f = fixture()
  const work = commitReadyResult(f)
  const ids: string[] = []
  const mirrors = vi.spyOn(f.store.im, "mirrorPersonal")
  const host = new LocalBotHost(f.store, {
    onAvailable: () => () => {},
    acquire: (_bot, task) => ({
      release() {},
      async execute() {
        ids.push(task.id)
        if (ids.length === 1) throw new RetryableBotWorkPublicationError()
        expect(host.workResultPublication(task.id)?.summary).toBe("Report verified")
        expect(host.acknowledgeWorkResultPublication(task.id)).toBe(true)
        return { state: "completed" as const }
      }
    })
  })
  try {
    await vi.waitFor(() => expect(publicationTask(f.store, work.id)?.state).toBe("completed"))
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(1)
    expect(mirrors).toHaveBeenCalledOnce()
  } finally {
    await host.stop()
  }
})

it("aborts an active publication on full Stop and does not retry an error during cancellation", async () => {
  const f = fixture()
  const work = commitReadyResult(f)
  let publicationSignal: AbortSignal | undefined
  const acquire = vi.fn(() => ({
    release() {},
    async execute(signal: AbortSignal) {
      publicationSignal = signal
      if (!signal.aborted)
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      throw new RetryableBotWorkPublicationError()
    }
  }))
  const host = new LocalBotHost(f.store, { onAvailable: () => () => {}, acquire })
  try {
    await vi.waitFor(() => expect(publicationSignal).toBeDefined())
    host.stopWork(f.bot.id, work.id)
    expect(publicationSignal?.aborted).toBe(true)
    await vi.waitFor(() => expect(host.hasActiveRuns()).toBe(false))
    expect(publicationTask(f.store, work.id)?.state).toBe("cancelled")
    expect(acquire).toHaveBeenCalledOnce()
  } finally {
    await host.stop()
  }
})

it("keeps a retry across recovery and bounds repeated failures", () => {
  const f = fixture()
  const work = commitReadyResult(f)
  f.store.flushReplies()
  const pending = publicationTask(f.store, work.id)!
  f.store.transition(pending.id, "running")
  expect(f.store.retryWorkResultPublication(pending.id)).toBe(true)
  const reopened = new BotStore(f.db)
  reopened.recover()
  expect(reopened.nextQueued([])?.id).toBe(pending.id)
  reopened.transition(pending.id, "running")
  expect(reopened.retryWorkResultPublication(pending.id)).toBe(true)
  reopened.transition(pending.id, "running")
  expect(reopened.retryWorkResultPublication(pending.id)).toBe(false)
  reopened.settle(pending.id, "failed", "投递未确认")
  reopened.recover()
  expect(reopened.nextQueued([])).toBeNull()
})


it("does not expose a truncated reasoning-only result as a publication summary", () => {
  expect(normalWorkResultSummary("<think>Private assessment without a closing tag", "work")).toBe("")
})

it("settles a normal parent reply with its existing message identity and retained attachments", () => {
  const f = fixture()
  const { work, task } = f.start()
  f.store.recordWorkResultEvidence(task.id, { callId: "files", files: [
    { filePath: "/work/result.md", attachmentPath: "/retained/result.md", name: "result.md", size: 10 }
  ] })
  f.store.settle(task.id, "completed", null, "Created the report")
  const review = startReview(f.store, work.id)
  const cleanSummary = "报告已生成，见原文件。"
  const response = { filesSelected: true as const, messageId: "normal-parent-final", finalText: "<think>PRIVATE_REASONING</think>" + cleanSummary + "\n\n- [result.md](" +
    botWorkAttachmentHref({ workId: work.id, messageId: "invented", incarnation: "invented", callId: "invented", fileIndex: 0 }) + ")" }
  const selected = [{ sourceTaskId: task.id, callId: "files", fileIndex: 0 }]
  const result = f.store.commitWorkResultReview(review.id, null, selected, [], undefined, response)
  expect(result).toMatchObject({ state: "publish", publication: {
    responseMessageId: response.messageId, responseText: response.finalText, kind: "reported", summary: cleanSummary,
    attachments: [{ callId: "files", fileIndex: 0 }]
  } })
  expect(f.store.commitWorkResultReview(review.id, null, selected, [], undefined, response)).toEqual(result)
  f.store.settle(review.id, "completed", null)
  f.store.flushReplies()
  const publication = publicationTask(f.store, work.id)!
  f.store.transition(publication.id, "running")
  const reopened = new BotStore(f.db)
  expect(reopened.getWorkResultPublication(publication.id)?.responseMessageId).toBe(response.messageId)
  expect(reopened.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(reopened.acknowledgeWorkResultPublication(publication.id)).toBe(false)
  expect(reopened.workActivities()).toContainEqual(expect.objectContaining({ botId: f.bot.id, preview: cleanSummary }))
  expect(reopened.getWork(f.bot.id, work.id).state).toBe("active")
  expect(reopened.getWork(f.bot.id, work.id).resultPublicationId).toBe(response.messageId)
})

it.each([false, true])("mirrors only the visible normal reply to personal IM once (old receipt=%s)", oldReceipt => {
  const { store, bot, start, db } = fixture()
  const bindingId = bindPersonalIm(store, bot.id)
  const { work, task } = start()
  store.settle(task.id, "completed", null, "Result")
  const review = startReview(store, work.id)
  const finalText = "<think>PRIVATE_REASONING</think>Visible result"
  expect(store.commitWorkResultReview(review.id, null, [], [], undefined,
    { messageId: "normal-final", finalText })).toMatchObject({
    publication: { responseText: finalText, summary: "Visible result" }
  })
  store.settle(review.id, "completed", null)
  store.flushReplies()
  const publication = publicationTask(store, work.id)!
  if (oldReceipt) db.run("UPDATE bot_work_commands SET receipt=json_set(receipt,'$.summary',?) WHERE command_id=?",
    [finalText, `publication:${publication.requestId}`])
  store.transition(publication.id, "running")
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
  expect(store.im.beginDelivery("text")).toMatchObject({ bindingId, workId: work.id, text: "Visible result" })
  expect(store.im.beginDelivery("text")).toBeNull()
  expect(store.workActivities()).toContainEqual(expect.objectContaining({ botId: bot.id, preview: "Visible result" }))
})

it("does not accept a normal report after cancellation or mix it with an independent verdict", () => {
  const f = fixture()
  const { work, task } = f.start()
  f.store.settle(task.id, "completed", null, "Done")
  const review = startReview(f.store, work.id)
  const response = { messageId: "normal-parent-final", finalText: "Done" }
  expect(() => f.store.commitWorkResultReview(review.id,
    { kind: "ready", summary: "Verified", evidenceIds: [] }, [], [], undefined, response)).toThrow()
  f.store.transition(review.id, "cancelled")
  expect(() => f.store.commitWorkResultReview(review.id, null, [], [], undefined, response)).toThrow()
  expect(publicationTask(f.store, work.id)).toBeUndefined()
})


it.each([false, true])("keeps normal report dependencies and original reply bytes when a ready service exits (old receipt=%s)", oldReceipt => {
  const f = fixture()
  const bindingId = bindPersonalIm(f.store, f.bot.id)
  const finalText = "<think>PRIVATE_REASONING</think>Preview running"
  const { work, task } = f.start()
  f.store.acceptCommand(task.id, { id: "preview", threadId: work.threadId, command: "preview", cwd: "/work",
    startedAt: 1, notifyOnComplete: false })
  f.store.recordWorkResultEvidence(task.id, { foregroundCommand: { callId: "health", command: "check preview",
    exactCommand: true, startedAt: 2, exitCode: 0, output: "Expected preview; HTTP 200", excerpt: false } })
  f.store.settle(task.id, "completed", null, "Preview running")
  const review = startReview(f.store, work.id)
  f.store.recordWorkResultServiceReady(review.id, "preview", "Required preview health checked",
    { evidenceId: "a".repeat(64), sourceTaskId: task.id, kind: "foreground", callId: "health" })
  f.store.commitWorkResultReview(review.id, null, [], [], undefined,
    { messageId: "normal-preview", finalText, serviceIds: ["preview"] })
  f.store.settle(review.id, "completed", null)
  f.store.flushReplies()
  const publication = publicationTask(f.store, work.id)!
  if (oldReceipt) f.db.run("UPDATE bot_work_commands SET receipt=json_set(receipt,'$.summary',?) WHERE command_id=?",
    [finalText, `publication:${publication.requestId}`])
  f.store.transition(publication.id, "running")
  f.store.settleCommand({ id: "preview", threadId: work.threadId, exitCode: 0, output: "Stopped",
    cancelled: false, truncated: false })
  expect(f.store.getWorkResultPublication(publication.id, true)).toMatchObject({
    kind: "reported", unavailableDependency: true, serviceIds: ["preview"],
    responseMessageId: "normal-preview", responseText: finalText,
    summary: "成果所需的服务当前不可用。原报告为「Preview running」"
  })
  expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
  expect(f.store.im.beginDelivery("text")).toMatchObject({ bindingId,
    text: "成果所需的服务当前不可用。原报告为「Preview running」" })
})
