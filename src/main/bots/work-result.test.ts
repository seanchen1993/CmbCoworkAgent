import { DatabaseSync } from "node:sqlite"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { canCompleteFromPreview, resolveBotWorkStatus } from "../../renderer/src/lib/bot/work-status"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { BotWorkBoardLifecycle } from "./work-board-lifecycle"
import { LocalBotHost, type BotRunPort } from "./host"
import { createBotDeliveryTools } from "./tools"
import { createBotWorkTools } from "./work-tools"
import { projectWorkResultProcess } from "./work-result-process"
import { groupAttachmentLabels, mergeWorkDelivery, workResultLinks } from "./work-result-settlement"
import type { Message } from "../types"
import type { BotTask, BotTaskState } from "../../shared/bots/contracts"
import type { BotResultDelivery } from "../../shared/bots/work"
import { parseBotFileDelivery } from "../../shared/bots/file-delivery"
import { BOT_ROUTINE_SILENT } from "../../shared/bots/routine-silence"

const dbs: NativeSqliteAdapter[] = []
const hosts: LocalBotHost[] = []
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()))
  dbs.splice(0).forEach((db) => db.close())
})
function fixture(clock?: () => number) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  dbs.push(db)
  let now = 1000
  const store = new BotStore(db, clock ?? (() => ++now))
  const bot = store.create({ name: "Owner", instructions: "", color: "#123456", modelRef: null })
  const created = store.createWork({
    botId: bot.id,
    operationId: "create",
    title: "读书会",
    goal: "安排活动"
  })
  return { db, store, bot, ...created, advanceClock: (ms: number) => { now += ms } }
}
const notices = (store: BotStore) =>
  store.recentTasks().filter((task) => task.origin.kind === "work_result")
const privateReview = (store: BotStore) => {
  store.flushReplies()
  const task = notices(store).find(item => item.state === "queued" &&
    item.origin.kind === "work_result" && item.origin.review?.phase === "review")
  if (!task) throw new Error("Expected a queued private review")
  store.transition(task.id, "running")
  return task
}
function deferFailure(store: BotStore, finalText = BOT_ROUTINE_SILENT) {
  const check = privateReview(store)
  const context = store.getWorkResultReview(check.id)!
  expect(context.reportStage?.kind).toBe("failure")
  expect(store.commitWorkResultReview(check.id, null, [], [], undefined,
    { messageId: "decision", finalText })).toEqual({ state: "yielded" })
  store.settle(check.id, "completed", null)
  store.flushReplies()
  return context
}
function beginVerifiedWork(f: ReturnType<typeof fixture>) {
  f.store.transition(f.task.id, "running")
  f.store.recordPreparedInput(f.task.id, "Approved execution scope")
  expect(f.store.armWorkResultReview(f.task.id, "incarnation")).toBe(true)
}
function settle(
  store: BotStore,
  task: BotTask,
  state: BotTaskState = "completed",
  result = "周日下午三点，社区阅览室。"
) {
  store.transition(task.id, "running")
  store.settle(task.id, state, state === "failed" ? "模型连接失败" : null, result)
}

describe("private work result settlement", () => {
  it("distinguishes same-name attachments in the group picker without revealing absolute paths", () => {
    const files = ["草稿/账单.pdf", "已核对/账单.pdf", "../其他目录/账单.pdf", "说明.txt"].map((path, fileIndex) => ({
      sourceTaskId: "task", callId: "files", fileIndex,
      file: { name: path.split("/").pop()!, filePath: join("/private/project", path), size: 64 }
    }))
    expect(groupAttachmentLabels(files, "/private/project")).toEqual([
      "草稿/账单.pdf", "已核对/账单.pdf", "账单.pdf（附件 3，64 字节）", "说明.txt"
    ])
    const noWorkspace = groupAttachmentLabels(files)
    expect(new Set(noWorkspace).size).toBe(files.length)
    expect(noWorkspace.join(" ")).not.toMatch(/private|其他目录/)
  })
  function dispatched(delivery: import("../../shared/bots/work").BotResultDelivery, message = "Prepare the requested report") {
    const f = fixture()
    const parent = f.store.enqueue({ botId: f.bot.id, requestId: "request", message })
    f.store.transition(parent.id, "running")
    f.store.recordPreparedInput(parent.id, parent.message)
    const child = f.store.createWork({ botId: f.bot.id, operationId: "report", title: "Report", goal: "Deliver report" },
      { taskId: parent.id, callId: "report", key: "report", delivery })
    f.store.transition(parent.id, "completed")
    f.store.transition(child.task.id, "running")
    f.store.recordPreparedInput(child.task.id, child.task.message)
    expect(f.store.armWorkResultReview(child.task.id, "incarnation", false, true)).toBe(true)
    return { ...f, ...child }
  }

  it.each([
    ["报告直接交付。会议时间等我确认。", {}],
    ["引用说明「主 Bot 负责核查」，不执行核查。", {}],
    ["主 Bot 只收集材料，由我复核。", {}],
    ["Please translate “after I approve”", {}],
    ["先暂存，到时候我来放行。", { confirmBeforeSending: true }],
    ["再找一个人独立看一遍。", { review: "independent" as const }]
  ] as const)("only the dispatch contract sets delivery for %s", (message, delivery) => {
    const { store, task } = dispatched(delivery, message)
    store.settle(task.id, "completed", null, "Draft")
    const review = store.getWorkResultReview(privateReview(store).id)
    expect(review?.delivery?.confirmBeforeSending ?? false).toBe("confirmBeforeSending" in delivery)
    expect(review?.delivery?.review).toBe("review" in delivery ? delivery.review : undefined)
  })

  it("rechecks a saved hold when the parent forwards a correction after a restart", () => {
    const f = dispatched({ confirmBeforeSending: true, review: "independent" })
    f.store.settle(f.task.id, "completed", null, "Draft")
    const store = new BotStore(f.db)
    const user = store.enqueue({ botId: f.bot.id, requestId: "update", message: "再补一个版本" })
    store.transition(user.id, "running")
    store.recordPreparedInput(user.id, user.message)
    const next = store.sendWork({ taskId: user.id, callId: "revise", key: "revise",
      delivery: { confirmBeforeSending: false } }, f.work.id, user.message)
    store.transition(user.id, "completed")
    store.transition(next.id, "running")
    store.recordPreparedInput(next.id, next.message)
    expect(store.armWorkResultReview(next.id, "incarnation", false, true)).toBe(true)
    store.settle(next.id, "completed", null, "Revision")
    const report = privateReview(store)
    expect(store.getWorkResultReview(report.id)?.delivery).toMatchObject({
      confirmBeforeSending: true, review: "independent"
    })
  })

  it("keeps a pending hold across corrections until the release decision", () => {
    const prior = { confirmBeforeSending: true, review: "independent" as const }
    expect(mergeWorkDelivery(prior, { confirmBeforeSending: false, requiredFiles: ["new"] }))
      .toEqual({ ...prior, requiredFiles: ["new"] })
    expect(mergeWorkDelivery(undefined, {})).toEqual({})
  })

  it.each(["interrupted", "blocked", "approved", "delivered"])(
    "retains confirmation for a revised draft until approved delivery (%s)", stage => {
      const { store, bot, task, work } = dispatched({ confirmBeforeSending: true })
      store.settle(task.id, "completed", null, "Initial draft")
      const report = privateReview(store)
      if (stage === "interrupted") store.settle(report.id, "interrupted", "Interrupted")
      else {
        if (stage === "blocked")
          store.commitWorkResultReview(report.id, { kind: "blocked", summary: "Needs edits", evidenceIds: [] }, [])
        else store.commitWorkResultReview(report.id, null, [], [], undefined, { messageId: "draft", finalText: "Draft" })
        store.settle(report.id, "completed", null)
      }
      store.flushReplies()
      if (stage === "approved" || stage === "delivered") {
        const confirm = notices(store).find(t => t.state === "queued")!
        store.transition(confirm.id, "running")
        store.resolveResultConfirmation(confirm.id, true)
        store.settle(confirm.id, "completed", null)
        store.flushReplies()
      }
      if (stage !== "approved") {
        const publish = notices(store).find(t => t.state === "queued")!
        store.transition(publish.id, "running")
        expect(store.acknowledgeWorkResultPublication(publish.id)).toBe(true)
        store.settle(publish.id, "completed", null)
      }
      const parent = store.enqueue({ botId: bot.id, requestId: "revise", message: "Revise the draft" })
      store.transition(parent.id, "running")
      store.recordPreparedInput(parent.id, parent.message)
      const next = store.sendWork({ taskId: parent.id, key: "edit", callId: "edit" }, work.id, parent.message)
      store.transition(parent.id, "completed")
      store.transition(next.id, "running")
      store.recordPreparedInput(next.id, next.message)
      expect(store.armWorkResultReview(next.id, "incarnation", false, true)).toBe(true)
      store.settle(next.id, "completed", null, "Revised")
      const updated = store.getWorkResultReview(privateReview(store).id)!
      expect(!!updated.delivery?.confirmBeforeSending).toBe(stage !== "delivered")
    })

  it.each([false, true])("queues a parent reply behind active user input (independent check=%s)", independent => {
    const f = dispatched(independent ? { review: "independent" } : {})
    const foreground = f.store.enqueue({ botId: f.bot.id, requestId: "chat", message: "Hello" })
    f.store.transition(foreground.id, "running")
    f.store.settle(f.task.id, "completed", null, "Worker log: 7 + 4 = 11")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(0)
    expect(f.store.getTask(foreground.id).state).toBe("running")
    f.store.settle(foreground.id, "completed", null, "Hello!")
    const report = privateReview(f.store)
    expect(report.threadId).toBe(f.bot.threadId)
    expect(report.injectedInto).toBeFalsy()
    expect(f.store.getWorkResultReview(report.id)?.outcome.text).toBe("Worker log: 7 + 4 = 11")
    f.store.commitWorkResultReview(report.id, null, [], [], undefined, { messageId: "parent-final", finalText: "全天共 11 件。" })
    f.store.settle(report.id, "completed", null, "全天共 11 件。")
    f.store.settle(f.task.id, "completed", null, "duplicate worker callback")
    f.store.flushReplies()
    const packets = notices(f.store).filter(item => item.origin.kind === "work_result" && item.origin.review?.phase === "publish")
    expect(packets).toHaveLength(1)
    f.store.transition(packets[0].id, "running")
    expect(f.store.getWorkResultPublication(packets[0].id)).toMatchObject({ summary: "全天共 11 件。", responseMessageId: "parent-final" })
  })

  it("keeps the acknowledged receipt at its original time after a review question and completion", () => {
    const { store, task, work, bot } = dispatched({})
    const current = () => store.getWork(bot.id, work.id)
    store.settle(task.id, "completed", null, "The report is ready")
    const review = privateReview(store)
    store.commitWorkResultReview(review.id, null, [], [], undefined,
      { messageId: "parent-result", finalText: "核对结果已返回。" })
    store.settle(review.id, "completed", null, "核对结果已返回。")
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    expect(current().timelinePublication).toBeUndefined()
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    const receipt = current().timelinePublication
    expect(receipt).toMatchObject({ messageId: "parent-result", publishedAt: expect.any(Number) })
    if (current().boardStatus === "in_progress")
      store.transitionBoardStatusWithCas(work.id, current().boardEpoch!, "in_progress", "in_review")
    expect(current().boardStatus).toBe("in_review")
    const question = store.enqueue({ botId: bot.id, workId: work.id, requestId: "question", message: "为什么？" })
    settle(store, question, "completed", "按实际发货量统计。")
    expect(current().timelinePublication).toEqual(receipt)
    store.changeWork(bot.id, work.id, current().version, "accept", "complete")
    expect(current().timelinePublication).toEqual(receipt)
    expect(current().resultPublicationId).toBeUndefined()
    expect(store.listWorks(bot.id, undefined, "", "desktop", "model").items[0]).not.toHaveProperty("timelinePublication")
  })

  it("bounds the parent's receipt preview while delivering all twenty explicitly requested files", () => {
    const f = dispatched({ requiredFiles: Array.from({ length: 20 }, (_, i) => `part-${i}.md`) })
    const files = Array.from({ length: 20 }, (_, i) => ({
      name: `part-${i}.md`, filePath: `/work/part-${i}.md`, attachmentPath: `/saved/part-${i}.md`, size: 8
    }))
    for (let i = 0; i < files.length; i += 8)
      f.store.recordWorkResultEvidence(f.task.id, { callId: `batch-${i}`, files: files.slice(i, i + 8), assistantMessageId: `card-${i}` })
    f.store.settle(f.task.id, "completed", null, "20 parts")
    const report = privateReview(f.store)
    const preview = f.store.getWorkResultReview(report.id)!.retainedFiles
    expect(preview.names.length).toBeGreaterThan(0)
    expect(preview.names.length).toBeLessThan(files.length)
    expect(preview.hasMore).toBe(true)
    expect(preview.names.every(name => files.some(file => file.name === name))).toBe(true)
    const result = f.store.commitWorkResultReview(report.id, null, [], [], undefined, { messageId: "parent-final", finalText: "20 份材料已整理好。" })
    expect(result.state).toBe("publish")
    if (result.state === "publish") expect(result.publication.attachments.map(a => a.file)).toEqual(files)
  })

  it.each(["advice", "ambiguous name", "decline", "select version"] as const)(
    "keeps skill working files private and respects the parent's final choice (%s)", scenario => {
      const f = dispatched(scenario === "advice" ? {} : { requiredFiles: ["report.md"] })
      const notes = { name: "notes.md", filePath: "/work/notes.md", attachmentPath: "/saved/notes.md", size: 3 }
      const final = { name: "report.md", filePath: "/work/final/report.md", attachmentPath: "/saved/approved/report.md", size: 4 }
      const draft = { ...final, filePath: "/work/draft/report.md", attachmentPath: "/saved/draft/report.md" }
      const candidates = scenario === "advice" ? [notes] : scenario === "decline" ? [notes, final] : [notes, draft, final]
      f.store.recordWorkResultEvidence(f.task.id, { callId: "files", assistantMessageId: "card", files: candidates })
      f.store.settle(f.task.id, "completed", null, "The caller submitted an empty batch.")
      const report = privateReview(f.store)
      expect(f.store.getWorkResultReview(report.id)?.evidence[0].deliveries.map(d => d.file)).toEqual(candidates)
      const selected = scenario === "select version" ? [{ sourceTaskId: f.task.id, callId: "files", fileIndex: 2 }] : []
      const receipt = f.store.commitWorkResultReview(report.id, null, selected, [], undefined, {
        messageId: "answer", finalText: "调用方传入空批次。", ...(scenario === "decline" || selected.length ? { filesSelected: true } : {})
      })
      expect(receipt).toMatchObject({ state: "publish", publication: {
        summary: "调用方传入空批次。", attachments: scenario === "select version" ? [{ file: final }] : []
      } })
    }
  )

  it.each(["accept", "omit", "manual", "legacy", "held", "file omitted", "changed", "followup", "waiting", "blocked"] as const)(
    "only the reviewed submission closes after its actual publication: %s", mode => {
      const f = dispatched(mode === "manual" ? { requireUserReview: true } :
        mode === "held" ? { confirmBeforeSending: true } : mode === "file omitted" ? { requiredFiles: ["final.md"] } : {})
      expect(f.work.completionPolicy).toBe(mode === "manual" ? "review_required" : "bot_review")
      if (mode === "legacy")
        f.db.run("UPDATE bot_work_items SET completion_policy='review_required' WHERE id=?", [f.work.id])
      if (mode === "file omitted")
        f.store.recordWorkResultEvidence(f.task.id, { callId: "file", assistantMessageId: "file-card",
          files: [{ name: "final.md", filePath: "/work/final.md", size: 1, attachmentPath: "/saved/final.md" }] })
      f.store.recordBoardReviewIntent(f.task, mode === "blocked" ? "blocked" :
        mode === "waiting" ? "waiting_external" : "ready_for_review", "Ready")
      f.store.settle(f.task.id, "completed", null, "Result")
      const review = privateReview(f.store)
      const get = () => f.store.getBoardWork(f.work.id)
      const accepted = { workId: f.work.id, expectedVersion: get().version, executionTaskId: f.task.id }
      const candidates = f.store.getWorkResultReview(review.id)!.completionCandidates
      expect(candidates).toHaveLength(["manual", "legacy", "waiting", "blocked"].includes(mode) ? 0 : 1)
      f.store.commitWorkResultReview(review.id, null, [], [], undefined, {
        messageId: "answer", finalText: "Result", accepted: mode === "omit" ? [] : [accepted],
        ...(mode === "file omitted" ? { filesSelected: true as const } : {})
      })
      f.store.settle(review.id, "completed", null)
      f.store.flushReplies()
      if (mode === "held") {
        const confirm = notices(f.store).find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "confirm")!
        f.store.transition(confirm.id, "running")
        expect(get().boardStatus).toBe("in_progress")
        f.store.resolveResultConfirmation(confirm.id, true)
        f.store.settle(confirm.id, "completed", null)
        f.store.flushReplies()
      }
      const publish = notices(f.store).find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
      f.store.transition(publish.id, "running")
      if (mode === "changed") f.db.run("UPDATE bot_work_items SET version=version+1 WHERE id=?", [f.work.id])
      if (mode === "followup") f.store.setBotWorkFollowup(f.task, { afterSeconds: 600, reason: "Recheck" })
      expect(get().boardStatus).toBe("in_progress")
      const reopened = new BotStore(f.db)
      expect(reopened.acknowledgeWorkResultPublication(publish.id)).toBe(true)
      expect(reopened.acknowledgeWorkResultPublication(publish.id)).toBe(false)
      reopened.settle(publish.id, "completed", null)
      const done = mode === "accept" || mode === "held"
      expect(get().boardStatus).toBe(done ? "done" : mode === "blocked" ? "blocked" :
        mode === "waiting" || mode === "followup" ? "in_progress" : "in_review")
      if (done) {
        expect(get().state).toBe("completed")
        expect(get().timelinePublication?.messageId).toBe(mode === "held" ? publish.requestId : "answer")
        expect(f.store.boardTimeline(f.work.id).items.filter(e => e.kind === "status"))
          .toMatchObject([{ actor: "bot", toStatus: "done" }])
      }
    }
  )

  it("stages bot_work_complete through the live parent review without granting general completion authority", async () => {
    const f = dispatched({})
    f.store.recordBoardReviewIntent(f.task, "ready_for_review", "Result")
    f.store.settle(f.task.id, "completed", null, "Result")
    const received: unknown[] = []
    const before: string[] = []
    const host = new LocalBotHost(f.store, {
      onAvailable: () => () => {},
      acquire: (_bot, task) => task.origin.kind !== "work_result" ? null : ({
        release() {},
        async execute(signal) {
          if (task.origin.kind === "work_result" && task.origin.review?.phase === "review") {
            const complete = createBotWorkTools(task, () => host, signal).find(tool => tool.name === "bot_work_complete")!
            const { expectedVersion, workId } = host.workResultReview(task.id)!.completionCandidates[0]
            for (const [i, target] of ["unrelated", workId, workId].entries()) {
              const args = { requestKey: "review-" + i, workId: target, expectedVersion: i === 1 ? expectedVersion + 1 : expectedVersion }
              const reply = await complete.invoke({ type: "tool_call", id: "review-" + i, name: complete.name, args })
              received.push(JSON.parse(reply.content).receipt)
            }
            host.commitWorkResultReview(task.id, null, [], [], undefined, { messageId: "parent", finalText: "Delivered" })
          } else if (task.origin.kind === "work_result" && task.origin.review?.phase === "publish") {
            before.push(f.store.getBoardWork(f.work.id).boardStatus)
            host.acknowledgeWorkResultPublication(task.id)
          }
          return { state: "completed" }
        }
      })
    })
    hosts.push(host)
    await vi.waitFor(() => expect(before).toEqual(["in_progress"]))
    expect(received).toMatchObject([{ accepted: false, retryable: false }, { accepted: false, retryable: false },
      { staged: true, pendingDelivery: true, workId: f.work.id }])
    expect(f.store.getBoardWork(f.work.id).boardStatus).toBe("done")
  })

  it("respects a declined confirmation after restart and never queues the frozen file", () => {
    const f = dispatched({ confirmBeforeSending: true })
    f.store.addBoardBotComment(f.store.getBoardWork(f.work.id), f.task, "pending", "审批前不可见")
    f.store.recordBoardReviewIntent(f.task, "ready_for_review", "等待确认")
    expect(f.store.boardTimeline(f.work.id).items).toEqual([])
    f.store.settle(f.task.id, "completed", null, "private preview")
    const report = privateReview(f.store)
    f.store.commitWorkResultReview(report.id, null, [], [], undefined, { messageId: "private", finalText: "私有的汇报预览" })
    f.store.settle(report.id, "completed", null)
    f.store.flushReplies()
    const confirmation = notices(f.store).find(item => item.origin.kind === "work_result" && item.origin.review?.phase === "confirm")!
    f.store.transition(confirmation.id, "running")
    const reopened = new BotStore(f.db)
    expect(reopened.pendingResultConfirmation(confirmation.id)?.summary).toBe("私有的汇报预览")
    expect(reopened.boardTimeline(f.work.id).items).toEqual([])
    reopened.resolveResultConfirmation(confirmation.id, false)
    expect(() => reopened.resolveResultConfirmation(confirmation.id, true)).toThrow()
    reopened.settle(confirmation.id, "completed", null)
    reopened.flushReplies()
    expect(notices(reopened).some(item => item.origin.kind === "work_result" && item.origin.review?.phase === "publish")).toBe(false)
    expect(reopened.boardTimeline(f.work.id).items).toEqual([])
    expect(reopened.getBoardWork(f.work.id).boardStatus).toBe("in_progress")
  })

  it("routes a missing mandatory file to review and withholds unresolved candidate versions", () => {
    const f = dispatched({ requiredFiles: ["final.md"] })
    f.store.recordWorkResultEvidence(f.task.id, { callId: "candidate", files: [
      { name: "draft.md", filePath: "/work/draft.md", attachmentPath: "/saved/draft.md", size: 8 }
    ] })
    f.store.markWorkDelivery(f.task.id, "candidate", { selectionReason: "Two versions, no approval" })
    f.store.settle(f.task.id, "completed", null, "Please choose a version")
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)).toMatchObject({ delivery: { requiredFiles: ["final.md"] },
      missingFiles: ["final.md"], selectionReason: "Two versions, no approval" })
    expect(f.store.commitWorkResultReview(review.id, null, [], [], undefined, { messageId: "choice",
      finalText: "Which version?" })).toMatchObject({ publication: { attachments: [] } })
  })

  it("repairs a missing required receipt in the original task even when the result claims success", () => {
    const f = dispatched({ requiredFiles: ["report.md"] })
    f.store.settle(f.task.id, "completed", null, "report.md was sent")
    const review = privateReview(f.store)
    const result = f.store.commitWorkResultReview(review.id, null, [], [], undefined,
      { messageId: "claim", finalText: "Everything is delivered" })
    expect(result).toMatchObject({ state: "repair", task: { threadId: f.work.threadId, workId: f.work.id } })
    expect(notices(f.store).some(n => n.origin.kind === "work_result" && n.origin.review?.phase === "publish")).toBe(false)
  })

  it.each([false, true])("sends an authorized draft once and only attaches a changed final version (changed=%s)", changed => {
    const f = dispatched({ allowInterim: true, requiredFiles: ["report.md"] })
    const draft = { name: "report.md", filePath: "/work/report.md", attachmentPath: "/saved/v1/report.md", size: 8 }
    f.store.recordWorkResultEvidence(f.task.id, { callId: "draft", files: [draft, { ...draft, name: "scratch.md", filePath: "/work/scratch.md" }], assistantMessageId: "draft-message" })
    f.store.markWorkDelivery(f.task.id, "draft", { interim: true })
    f.store.markWorkDelivery(f.task.id, "draft", { interim: true })
    f.store.flushReplies()
    const interim = notices(f.store)[0]
    f.store.transition(interim.id, "running")
    expect(f.store.getWorkResultPublication(interim.id)?.attachments.map(item => item.file)).toEqual([draft])
    f.store.acknowledgeWorkResultPublication(interim.id)
    f.store.settle(interim.id, "completed", null)
    const final = changed ? { ...draft, attachmentPath: "/saved/v2/report.md", size: 12 } : draft
    f.store.recordWorkResultEvidence(f.task.id, { callId: "end", files: [final], assistantMessageId: "final-message" })
    f.store.settle(f.task.id, "completed", null, "Final report")
    const report = privateReview(f.store)
    f.store.commitWorkResultReview(report.id, null, [], [], undefined, { messageId: "parent-final", finalText: "正式报告已完成。" })
    f.store.settle(report.id, "completed", null)
    f.store.flushReplies()
    const delivery = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(delivery.id, "running")
    expect(f.store.getWorkResultPublication(delivery.id)?.attachments.map(item => item.file)).toEqual(changed ? [final] : [])
    expect(notices(f.store).filter(item => item.origin.kind === "work_result" && item.origin.review?.phase === "publish")).toHaveLength(2)
  })

  describe("staged parallel reports", () => {
    function batch(count = 2, options: BotResultDelivery = {}, clock?: () => number) {
      const f = fixture(clock)
      const { store, bot } = f
      const lifecycle = new BotWorkBoardLifecycle(store)
      const parent = store.enqueue({ botId: bot.id, requestId: "batch", message: "Collect reports" })
      store.transition(parent.id, "running")
      store.recordPreparedInput(parent.id, parent.message)
      const items = Array.from({ length: count }, (_, index) => {
        const key = "report-" + index
        return store.createWork({ botId: bot.id, operationId: key, title: key, goal: "Collect " + key },
          { taskId: parent.id, callId: key, key, delivery: { review: "combine", ...(index === 0 && options) } })
      })
      store.transition(parent.id, "completed")
      const start = (index: number) => {
        const { task } = items[index]
        store.transition(task.id, "running")
        store.recordPreparedInput(task.id, task.message)
        expect(store.armWorkResultReview(task.id, "inc-" + index, false, true)).toBe(true)
      }
      const finish = (index: number, state: "completed" | "failed" = "completed", task = items[index].task) => {
        if (store.getTask(task.id).state === "queued") start(index)
        const failed = state === "failed"
        store.settleRun(task.id, [], state, failed ? "Failure" : null, failed ? undefined : "Answer " + index,
          undefined, false, undefined, false,
          { quietCheck: false, settle: source => lifecycle.settle(source, state, store.boardTimestamp(),
            failed ? undefined : { status: "in_review", summary: "Result " + index },
            { reviewPending: store.workResultReviewActiveForExecution(source.id) }) })
        store.flushReplies()
      }
      return { ...f, items, start, finish, works: () => items.map(({ work }) => store.getBoardWork(work.id)) }
    }

    function publish(store: BotStore, id: string) {
      const review = privateReview(store)
      const context = store.getWorkResultReview(review.id)!
      store.commitWorkResultReview(review.id, null, [], [], undefined,
        { messageId: id, finalText: "Answer " + id, accepted: context.completionCandidates })
      store.settle(review.id, "completed", null)
      store.flushReplies()
      const delivery = notices(store).find(item => item.state === "queued" &&
        item.origin.kind === "work_result" && item.origin.review?.phase === "publish")!
      store.transition(delivery.id, "running")
      expect(store.acknowledgeWorkResultPublication(delivery.id)).toBe(true)
      store.settle(delivery.id, "completed", null)
      store.flushReplies()
      return context
    }

    function startFileRepair(store: BotStore) {
      const check = privateReview(store)
      const retry = store.commitWorkResultReview(check.id, null, [], [], undefined,
        { messageId: "draft", finalText: "Results" })
      if (retry.state !== "repair") throw new Error("Expected a repair for the first submission")
      store.settle(check.id, "completed", null)
      store.transition(retry.task.id, "running")
      store.beginInputPreparation(retry.task.id)
      store.recordPreparedInput(retry.task.id, retry.task.message)
      return retry.task
    }

    function acknowledgeNotice(store: BotStore) {
      store.flushReplies()
      const notice = notices(store).find(t => t.state === "queued" &&
        t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
      store.transition(notice.id, "running")
      const packet = store.getWorkResultPublication(notice.id)!
      expect(packet.sources).toBeUndefined()
      expect(store.acknowledgeWorkResultPublication(notice.id)).toBe(true)
      store.settle(notice.id, "completed", null)
      return packet
    }

    it.each(["interrupted", "outcome_unknown", "restart", "missing", "approval", "partial"] as const)(
      "keeps submitted siblings deliverable if a repair cannot publish the group (%s)", mode => {
        const partial = mode === "partial"
        const { store, db, finish, works, advanceClock } = batch(partial ? 4 : 3, {
          requiredFiles: ["only-first.md"], confirmBeforeSending: mode === "approval"
        })
        finish(0)
        finish(1)
        finish(2)
        if (partial) advanceClock(30_100)
        const repair = startFileRepair(store)
        if (mode === "restart") store.recover()
        else if (mode === "missing" || mode === "approval") {
          finish(0, "completed", repair)
          const second = privateReview(store)
          const result = store.commitWorkResultReview(second.id, null, [], [], undefined,
            { messageId: "unverified", finalText: "Results" })
          expect(result).toMatchObject({ state: "publish", publication: { kind: "blocked" } })
          store.settle(second.id, "completed", null)
        } else store.settle(repair.id, partial ? "interrupted" : mode, "Interrupted")
        acknowledgeNotice(store)
        const reopened = new BotStore(db)
        reopened.recover()
        const [lead, b, c] = works()
        expect([b, c].every(work => work.boardStatus !== "blocked" && !canCompleteFromPreview(work))).toBe(true)
        if (mode === "approval") {
          const pending = privateReview(reopened)
          expect(reopened.getWorkResultReview(pending.id)?.delivery?.confirmBeforeSending).toBe(true)
          reopened.commitWorkResultReview(pending.id, null, [], [], undefined, { messageId: "held", finalText: "Held" })
          reopened.settle(pending.id, "completed", null)
          reopened.flushReplies()
          expect(notices(reopened).find(t => t.state === "queued")?.origin).toMatchObject({ review: { phase: "confirm" } })
          return
        }
        const context = publish(reopened, "siblings")
        expect(context.completionCandidates.map(item => item.workId)).toEqual([b.id, c.id])
        expect(works().slice(1, 3).map(w => [w.boardStatus, w.resultReviewState])).toEqual([
          ["done", undefined], ["done", undefined]])
        expect(works()[0].boardStatus).toBe(lead.boardStatus)
        if (mode === "missing") expect(lead.boardStatus).toBe("blocked")
        if (partial) {
          finish(3)
          expect(publish(store, "last").combinedResults).toEqual([])
        }
        reopened.flushReplies()
        expect(notices(reopened).filter(t => t.state === "queued")).toEqual([])
      })

    it.each(["pause lead", "pause sibling", "take sibling"])("honors user control after a repair interruption (%s)", mode => {
      const { store, bot, items, works, start, finish } = batch(3, { requiredFiles: ["only-first.md"] })
      const pause = (index: number) => {
        const user = store.enqueue({ botId: bot.id, requestId: "pause", message: "Pause further checks" })
        store.transition(user.id, "running")
        expect(store.controlWorkResultReview(user.id, items[index].work.id, "pause")).toBe(true)
        store.settle(user.id, "completed", null)
      }
      start(1)
      if (mode === "pause sibling") pause(1)
      finish(1)
      finish(2)
      finish(0)
      startFileRepair(store)
      if (mode === "pause lead") pause(0)
      if (mode === "take sibling") {
        store.changeWorkControl({ botId: bot.id, workId: items[1].work.id,
          expectedVersion: works()[1].version, action: "take", operationId: "take" })
        store.finishWorkControlHandoffs(new Set())
      }
      store.recover()
      expect(acknowledgeNotice(store).kind).toBe("interrupted")
      if (mode === "pause sibling") expect(acknowledgeNotice(store).workId).toBe(items[1].work.id)
      const ready = publish(store, "after-restart")
      expect(ready.completionCandidates.map(c => c.workId)).toEqual(
        (mode === "pause lead" ? items.slice(1) : items.slice(2)).map(i => i.work.id))
      expect(works().map(w => w.resultReviewState)).toEqual([
        mode === "pause lead" ? undefined : "interrupted", undefined, undefined])
    })

    it("recovers previously stranded submissions only once, without re-running a historical repair", () => {
      const { db, store, items, finish, works } = batch(2, { requiredFiles: ["only-first.md"] })
      finish(0)
      finish(1)
      const repair = startFileRepair(store)
      // Pre-fix state: the interrupted notification was handled, the submission is still locked.
      store.transition(repair.id, "interrupted")
      db.run(`UPDATE bot_work_items SET work_review_json=json_set(work_review_json,
        '$.phase','interrupted','$.executionTaskId',?,'$.outcome.state','interrupted') WHERE id=?`,
        [repair.id, items[0].work.id])
      const reopened = new BotStore(db)
      reopened.recover()
      reopened.recover()
      expect(publish(reopened, "restored").work.id).toBe(items[1].work.id)
      reopened.recover()
      reopened.flushReplies()
      expect(works()[1].boardStatus).toBe("done")
      expect(reopened.getTask(repair.id).state).toBe("interrupted")
      expect(notices(reopened).filter(t => t.state === "queued")).toEqual([])
    })

    it("preserves the final packet when a resumed interrupted result was handed over during review", () => {
      const { store, db, bot, items, start, finish, works } = batch()
      start(0)
      store.settle(items[0].task.id, "interrupted", "Interrupted")
      acknowledgeNotice(store)
      const user = store.enqueue({ botId: bot.id, requestId: "resume", message: "Continue review" })
      store.transition(user.id, "running")
      store.recordPreparedInput(user.id, user.message)
      expect(store.controlWorkResultReview(user.id, items[0].work.id, "resume")).toBe(true)
      store.settle(user.id, "completed", null)
      finish(1)
      const review = privateReview(store)
      store.changeWorkControl({ botId: bot.id, workId: items[0].work.id, expectedVersion: works()[0].version,
        action: "take", operationId: "take" })
      store.finishWorkControlHandoffs(new Set([review.threadId]))
      store.commitWorkResultReview(review.id, null, [], [], undefined, { messageId: "result", finalText: "Combined" })
      store.settle(review.id, "completed", null)
      store.flushReplies()
      const queued = notices(store).find(t => t.state === "queued")!
      const reopened = new BotStore(db)
      reopened.recover()
      reopened.flushReplies()
      reopened.transition(queued.id, "running")
      expect(reopened.getWorkResultPublication(queued.id)?.sources).toHaveLength(2)
      expect(reopened.acknowledgeWorkResultPublication(queued.id)).toBe(true)
      expect(notices(reopened).filter(t => t.state === "queued")).toEqual([])
    })

    it.each(["partial", "remaining"] as const)("protects a single %s result through publication and restart", stage => {
      const { store, db, bot, items, start, finish, advanceClock } = batch(2, { requiredFiles: ["A.md"] })
      start(0)
      store.recordWorkResultEvidence(items[0].task.id, { callId: "file", assistantMessageId: "file-card",
        files: [{ name: "A.md", filePath: "/work/A.md", attachmentPath: "/saved/A.md", size: 17 }] })
      if (stage === "remaining") {
        finish(1)
        advanceClock(30_100)
        publish(store, "first")
      }
      finish(0)
      advanceClock(30_100)
      const check = privateReview(store)
      const context = store.getWorkResultReview(check.id)!
      expect(context.reportStage?.kind).toBe(stage)
      store.commitWorkResultReview(check.id, null, [], [], undefined,
        { messageId: "with-file", finalText: "Attached", accepted: context.completionCandidates })
      store.settle(check.id, "completed", null)
      const checkPending = (s: BotStore) => {
        const work = s.getWork(bot.id, items[0].work.id)
        expect(canCompleteFromPreview(work)).toBe(false)
        expect(() => s.changeWork(bot.id, work.id, work.version, "early-close", "complete")).toThrow("待处理结果")
      }
      checkPending(store)
      store.flushReplies()
      checkPending(store)
      db.run("UPDATE bot_work_items SET work_review_json=json_remove(work_review_json,'$.combinedLeadId') WHERE id=?",
        [items[0].work.id])
      const reopened = new BotStore(db)
      reopened.recover()
      checkPending(reopened)
      const delivery = notices(reopened).find(t => t.state === "queued")!
      reopened.transition(delivery.id, "running")
      expect(reopened.getWorkResultPublication(delivery.id)?.attachments.map(item => item.file.name)).toEqual(["A.md"])
      expect(reopened.acknowledgeWorkResultPublication(delivery.id)).toBe(true)
      reopened.settle(delivery.id, "completed", null)
      const delivered = reopened.getBoardWork(items[0].work.id)
      expect(delivered.boardStatus).toBe("done")
      expect(delivered.resultReviewState).toBeUndefined()
    })

    it("scans each parallel dispatch only once per flush, without caching across flushes", () => {
      const { store, db, start, finish, advanceClock } = batch(12)
      start(0)
      for (let i = 1; i < 12; i++) finish(i)
      const statements = vi.spyOn(db, "prepare")
      const scans = () => statements.mock.calls.filter(([sql]) => sql.includes("FROM bot_work_commands c JOIN bot_tasks t"))
      try {
        store.flushReplies()
        expect(scans()).toHaveLength(1)
        expect(notices(store)).toHaveLength(0)
        advanceClock(30_100)
        store.flushReplies()
        expect(scans()).toHaveLength(2)
        expect(notices(store)).toHaveLength(1)
      } finally { statements.mockRestore() }
    })

    it("reports the second worker first, with separate acceptance and original result links", () => {
      const { store, items, start, finish, advanceClock, works } = batch()
      start(0)
      finish(1)
      advanceClock(29_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(0)
      advanceClock(1_100)
      const early = publish(store, "early")
      expect(early.reportStage).toEqual({ kind: "partial", pending: [{ title: "report-0", state: "running" }] })
      expect(early.completionCandidates.map(c => c.workId)).toEqual([items[1].work.id])
      expect(early.combinedResults).toEqual([])
      expect(works()[0].boardStatus).not.toBe("done")
      expect(works()[1].boardStatus).toBe("done")
      finish(0)
      const late = publish(store, "late")
      expect(late.reportStage).toEqual({ kind: "remaining" })
      expect(late.completionCandidates.map(c => c.workId)).toEqual([items[0].work.id])
      expect(late.combinedResults).toEqual([])
      expect(works().map(w => [w.boardStatus, w.timelinePublication?.messageId])).toEqual([
        ["done", "late"], ["done", "early"]])
      expect(notices(store).filter(t => t.state === "queued")).toEqual([])
    })

    it.each(["completed", "failed"] as const)("retains a published result after a %s chat on the closed task", state => {
      const { store, bot, finish, works, task: unrelated } = batch()
      finish(0)
      finish(1)
      publish(store, "receipt")
      const [original] = works()
      expect(original).toMatchObject({ boardStatus: "done", timelinePublication: { messageId: "receipt" } })
      const before = notices(store).map(t => t.id)
      const task = store.enqueue({
        botId: bot.id, workId: original.id, requestId: "closed-chat", message: "Explain the report"
      })
      expect(store.nextQueued([unrelated.threadId])?.id).toBe(task.id)
      store.transition(task.id, "running")
      store.recordPreparedInput(task.id, task.message)
      expect(store.armWorkResultReview(task.id, "post-close", false, true)).toBe(false)
      finish(0, state, task)
      const [after] = works()
      expect(after).toMatchObject({
        state: "completed", boardStatus: "done", version: original.version + 1,
        boardEpoch: original.boardEpoch, closedAt: original.closedAt,
        timelinePublication: original.timelinePublication
      })
      expect(after.resultConclusion).toEqual(original.resultConclusion)
      expect(store.workHistoryCommands(bot.id, original.id, "inc-0")).toEqual({
        coverage: "unavailable", commands: []
      })
      expect(notices(store).map(t => t.id)).toEqual(before)
    })

    it("wakes the parent for the failed worker only and merges its silent retry with the other results", () => {
      const { store, finish, items, works } = batch(3)
      finish(0)
      finish(1, "failed")
      expect(notices(store)).toHaveLength(1)
      const check = privateReview(store)
      const context = store.getWorkResultReview(check.id)!
      expect(context).toMatchObject({ work: { id: items[1].work.id }, outcome: { state: "failed" },
        reportStage: { kind: "failure", waitForAll: false }, combinedResults: [], completionCandidates: [] })
      const retry = store.commitWorkResultReview(check.id, {
        kind: "repair", gap: "Missing result", instruction: "Resume the authorized check", evidenceIds: []
      })
      if (retry.state !== "repair") throw new Error("Expected repair")
      expect(retry.task.workId).toBe(items[1].work.id)
      store.settle(check.id, "completed", null)
      store.transition(retry.task.id, "running")
      store.recordPreparedInput(retry.task.id, retry.task.message)
      finish(1, "completed", retry.task)
      expect(notices(store)).toHaveLength(1)
      finish(2)
      expect(publish(store, "all").completionCandidates).toHaveLength(3)
      expect(works().map(w => w.timelinePublication?.messageId)).toEqual(["all", "all", "all"])
    })

    it("allows an immediate failure message without spending the normal 30-second window", () => {
      const { store, finish, advanceClock, works } = batch(3, { requiredFiles: ["report.md"] })
      finish(0, "failed")
      expect(publish(store, "blocked").reportStage?.kind).toBe("failure")
      expect(works()[0].boardStatus).toBe("blocked")
      finish(1)
      advanceClock(29_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(2)
      advanceClock(1_100)
      const early = publish(store, "early")
      expect(early.reportStage).toEqual({ kind: "partial", pending: [{ title: "report-2", state: "queued" }] })
      finish(2)
      expect(publish(store, "late").reportStage?.kind).toBe("remaining")
      expect(works().map(w => w.timelinePublication?.messageId)).toEqual(["blocked", "early", "late"])
    })

    it.each([0, 1])("keeps the original deadline when the last worker (%i) fails and starts a repair", index => {
      const { store, items, finish, advanceClock } = batch()
      finish(1 - index)
      advanceClock(20_000)
      finish(index, "failed")
      const check = privateReview(store)
      const ready = store.getWorkResultReview(check.id)!
      expect(ready.work.id).toBe(items[index].work.id)
      expect(ready.combinedResults).toMatchObject([{ workId: items[1 - index].work.id }])
      const retry = store.commitWorkResultReview(check.id, {
        kind: "repair", gap: "Missing result", instruction: "Retry the check", evidenceIds: []
      })
      if (retry.state !== "repair") throw new Error("Expected repair")
      store.settle(check.id, "completed", null)
      store.transition(retry.task.id, "running")
      store.recordPreparedInput(retry.task.id, retry.task.message)
      advanceClock(9_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(1)
      advanceClock(1_100)
      const early = publish(store, "first")
      expect(early.work.id).toBe(items[1 - index].work.id)
      expect(early.reportStage).toEqual({ kind: "partial", pending: [{ title: "report-" + index, state: "running" }] })
      finish(index, "completed", retry.task)
      const late = publish(store, "retry")
      expect(late.work.id).toBe(items[index].work.id)
      expect(late.combinedResults).toEqual([])
    })

    it("can defer a failure even after the first report without repeat checks or lost results", () => {
      const { store, db, finish, advanceClock } = batch(3)
      finish(1)
      advanceClock(30_100)
      publish(store, "first")
      finish(2, "failed")
      expect(deferFailure(store).outcome.state).toBe("failed")
      const reopened = new BotStore(db, () => store.boardTimestamp())
      advanceClock(90_000)
      reopened.flushReplies()
      expect(notices(reopened).filter(t => t.state === "queued")).toEqual([])
      finish(0)
      const last = publish(reopened, "last")
      expect(last.reportStage?.kind).toBe("remaining")
      expect(last.combinedResults).toMatchObject([{ title: "report-2", state: "failed" }])
    })

    it.each(["joint", "approval", "legacy"])("wakes privately without bypassing a %s batch", kind => {
      const { store, finish, advanceClock, db, items } = batch(2,
        { waitForAll: kind === "joint", confirmBeforeSending: kind === "approval" })
      if (kind === "legacy") db.run("UPDATE bot_tasks SET origin_json=json_remove(origin_json,'$.delivery.waitForAll') WHERE id=?",
        [items[0].task.id])
      finish(1, "failed")
      expect(notices(store)[0].origin).toMatchObject({ review: { phase: "review", previewInWork: true } })
      expect(deferFailure(store, "Do not release this draft").reportStage).toMatchObject({ waitForAll: true })
      advanceClock(60_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(1)
      finish(0)
      const final = store.getWorkResultReview(privateReview(store).id)!
      expect(final.combinedResults).toMatchObject([{ state: "failed" }])
      expect(!!final.delivery?.confirmBeforeSending).toBe(kind === "approval")
    })

    it("keeps a single reply when all results arrive in the window", () => {
      const { store, finish, advanceClock } = batch()
      finish(1)
      advanceClock(10_000)
      finish(0)
      const context = publish(store, "both")
      expect(context.reportStage).toBeUndefined()
      expect(context.completionCandidates).toHaveLength(2)
      advanceClock(60_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(2)
    })

    it("refreshes pending status without mixing evidence or overtaking the first review", () => {
      const { store, items, start, finish, advanceClock } = batch()
      for (const [index, { task }] of items.entries()) {
        start(index)
        const name = "result-" + index + ".md"
        store.recordWorkResultEvidence(task.id, { callId: "file", assistantMessageId: "card-" + index,
          files: [{ name, filePath: "/work/" + name, attachmentPath: "/saved/" + name, size: 1 }] })
      }
      finish(0)
      advanceClock(30_100)
      store.flushReplies()
      finish(1)
      expect(notices(store)).toHaveLength(1)
      const early = publish(store, "early")
      expect(early.reportStage).toEqual({ kind: "partial", pending: [{ title: "report-1", state: "awaiting_report" }] })
      expect(early.combinedResults).toEqual([])
      expect(early.combinedFiles).toEqual([])
      expect(early.retainedFiles.names).toEqual(["result-0.md"])
      const late = publish(store, "late")
      expect(late.outcome.text).toBe("Answer 1")
      expect(late.retainedFiles.names).toEqual(["result-1.md"])
    })

    it("keeps manual acceptance independent from the reporting window", () => {
      const { store, finish, advanceClock, works } = batch(2, { requireUserReview: true })
      finish(0)
      advanceClock(30_100)
      expect(publish(store, "early").completionCandidates).toEqual([])
      finish(1)
      expect(publish(store, "late").completionCandidates).toHaveLength(1)
      expect(works().map(w => w.boardStatus)).toEqual(["in_review", "done"])
    })

    it("keeps the earliest deadline and only one partial across reloads", () => {
      const { db, store, finish, advanceClock, items } = batch(4)
      finish(2)
      advanceClock(20_000)
      finish(0)
      const reopened = new BotStore(db, () => store.boardTimestamp())
      advanceClock(10_100)
      const early = publish(reopened, "early")
      expect(early.completionCandidates.map(c => c.workId)).toEqual([items[0].work.id, items[2].work.id])
      expect(early.reportStage).toMatchObject({ kind: "partial", pending: [
        { title: "report-1", state: "queued" }, { title: "report-3", state: "queued" }] })
      finish(1)
      advanceClock(90_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(2)
      finish(3)
      const late = publish(store, "late")
      expect(late.reportStage).toEqual({ kind: "remaining" })
      expect(late.completionCandidates.map(c => c.workId)).toEqual([items[1].work.id, items[3].work.id])
    })

    it.each(["joint", "approval", "legacy"])("does not split a %s batch even if the protected worker is queued", kind => {
      const { store, finish, advanceClock, db, items } = batch(2, {
        waitForAll: kind === "joint", confirmBeforeSending: kind === "approval"
      })
      if (kind === "legacy") db.run("UPDATE bot_tasks SET origin_json=json_remove(origin_json,'$.delivery.waitForAll') WHERE id=?",
        [items[0].task.id])
      finish(1)
      advanceClock(60_000)
      const wake = vi.fn()
      store.flushReplies(wake)
      expect(wake).not.toHaveBeenCalled()
      expect(notices(store)).toHaveLength(0)
      finish(0)
      const context = store.getWorkResultReview(privateReview(store).id)!
      expect(context.reportStage).toBeUndefined()
      expect(context.combinedResults).toHaveLength(1)
      expect(!!context.delivery?.confirmBeforeSending).toBe(kind === "approval")
    })

    it("lets a new user turn run before freezing the first group", () => {
      const { store, bot, finish, advanceClock } = batch()
      finish(0)
      const user = store.enqueue({ botId: bot.id, requestId: "more", message: "Another request" })
      advanceClock(40_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(0)
      finish(1)
      store.transition(user.id, "running")
      store.transition(user.id, "completed")
      expect(publish(store, "both").completionCandidates).toHaveLength(2)
    })

    it("discards the obsolete deadline and respects a new hold on a revised result", () => {
      const { store, bot, items, finish, advanceClock } = batch()
      finish(0)
      advanceClock(25_000)
      const user = store.enqueue({ botId: bot.id, requestId: "revise", message: "Revise before release" })
      store.transition(user.id, "running")
      store.recordPreparedInput(user.id, user.message)
      const next = store.sendWork({ taskId: user.id, callId: "revise", key: "revise",
        delivery: { confirmBeforeSending: true } }, items[0].work.id, user.message)
      store.transition(user.id, "completed")
      store.transition(next.id, "running")
      store.recordPreparedInput(next.id, next.message)
      expect(store.armWorkResultReview(next.id, "inc-0", false, true)).toBe(true)
      store.settle(next.id, "completed", null, "Revised")
      advanceClock(60_000)
      store.flushReplies()
      expect(notices(store)).toHaveLength(0)
      finish(1)
      const review = store.getWorkResultReview(privateReview(store).id)!
      expect(review.delivery?.confirmBeforeSending).toBe(true)
      expect(review.outcome.text).toBe("Revised")
      expect(review.combinedResults).toHaveLength(1)
    })

    it("surfaces a need for user input without waiting out the window", () => {
      const { store, start, items, finish } = batch()
      start(0)
      store.transition(items[0].task.id, "waiting_user")
      finish(1)
      expect(store.getWorkResultReview(privateReview(store).id)?.reportStage).toEqual({
        kind: "partial", pending: [{ title: "report-0", state: "needs_attention" }]
      })
    })

    it("wakes the host at 30 seconds without polling or another runtime event", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
      try {
        const { store, finish } = batch(2, {}, Date.now)
        finish(1)
        const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
        hosts.push(host)
        await vi.advanceTimersByTimeAsync(29_999)
        expect(notices(store)).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(1)
        expect(notices(store)).toHaveLength(1)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  function combinedPair(options: { confirm?: boolean; fail?: "second" | "both";
    interrupt?: { index: number; state: "interrupted" | "outcome_unknown" } } = {}) {
    const { store, db, bot } = fixture()
    const lifecycle = new BotWorkBoardLifecycle(store)
    const parent = store.enqueue({ botId: bot.id, requestId: "together", message: "Compare both reports" })
    store.transition(parent.id, "running")
    store.recordPreparedInput(parent.id, parent.message)
    const pair = ["first", "second"].map(key => store.createWork(
      { botId: bot.id, operationId: key, title: "Report", goal: key },
      { taskId: parent.id, callId: key, key, delivery: { review: "combine",
        ...(key === "second" && !options.fail && { requiredFiles: ["B.md"], confirmBeforeSending: options.confirm }) } }))
    store.transition(parent.id, "completed")
    for (const [i, { task }] of pair.entries()) {
      store.transition(task.id, "running")
      store.recordPreparedInput(task.id, task.message)
      store.armWorkResultReview(task.id, "inc-" + i, false, true)
      const state = options.interrupt?.index === i ? options.interrupt.state :
        options.fail === "both" || (options.fail === "second" && i === 1) ? "failed" : "completed"
      const failed = state !== "completed"
      if (i === 1 && !failed) store.recordWorkResultEvidence(task.id, {
        callId: "file", assistantMessageId: "file-card", finalMessageId: "final-B",
        files: [{ name: "B.md", filePath: "/work/B.md", attachmentPath: "/saved/B.md", size: 1 }]
      })
      store.settleRun(task.id, [], state, failed ? "Failure" : null, failed ? undefined : "Answer " + i,
        undefined, false, undefined, false, { quietCheck: false, settle: source => lifecycle.settle(source, state,
          store.boardTimestamp(), failed ? undefined : { status: "in_review", summary: "Result " + i },
          { reviewPending: store.workResultReviewActiveForExecution(source.id) }) })
      store.flushReplies()
      if (state === "failed" && i === 0) deferFailure(store)
      if (state === "interrupted" || state === "outcome_unknown") {
        const notice = notices(store).find(t => t.requestId.endsWith("-interrupted"))!
        store.transition(notice.id, "running")
        expect(store.acknowledgeWorkResultPublication(notice.id)).toBe(true)
        store.settle(notice.id, "completed", null)
      }
    }
    const review = privateReview(store)
    const works = () => pair.map(({ work }) => store.getBoardWork(work.id))
    const commit = () => {
      const accepted = store.getWorkResultReview(review.id)!.completionCandidates
      store.commitWorkResultReview(review.id, null, [], [], undefined, { messageId: "summary", finalText: "Review", accepted })
      store.settle(review.id, "completed", null)
      store.flushReplies()
      return notices(store).find(t => t.state === "queued")!
    }
    return { store, db, bot, works, review, commit }
  }

  it.each([0, 1].flatMap(index => (["interrupted", "outcome_unknown"] as const).map(state => ({ index, state }))))(
    "reports the remaining submission after member $index is $state", interrupt => {
      const { store, works, review, commit } = combinedPair({ interrupt })
      const other = 1 - interrupt.index
      const context = store.getWorkResultReview(review.id)!
      expect(context.work.id).toBe(works()[other].id)
      expect(context.combinedResults).toEqual([])
      const publish = commit()
      store.transition(publish.id, "running")
      expect(store.acknowledgeWorkResultPublication(publish.id)).toBe(true)
      store.settle(publish.id, "completed", null)
      store.flushReplies()
      expect(works()[other].boardStatus).toBe("done")
      expect(works()[interrupt.index].resultReviewState).toBe("interrupted")
      expect(notices(store).filter(t => t.state === "queued")).toEqual([])
    })

  it.each(["review", "confirmation"].flatMap(stage => [undefined, false, true].map(flag => ({ stage, flag }))))(
    "keeps an unreleased member's confirmation on revision during $stage (flag=$flag)", ({ stage, flag }) => {
      const { store, bot, works, review, commit } = combinedPair({ confirm: true })
      const second = works()[1]
      const pending = stage === "confirmation" ? commit() : undefined
      const user = store.enqueue({ botId: bot.id, requestId: "revise", message: "Revise the second report" })
      if (pending) {
        store.transition(pending.id, "running")
        store.transition(pending.id, "waiting_user")
      } else {
        // The incoming turn takes priority over the parent review.
        expect(store.yieldWorkResultReview(review.id)).toBe(true)
        store.settle(review.id, "cancelled", null)
      }
      store.transition(user.id, "running")
      store.recordPreparedInput(user.id, user.message)
      const input = store.sendWork({ taskId: user.id, key: "edit", callId: "edit",
        ...(flag !== undefined ? { delivery: { confirmBeforeSending: flag } } : {}) }, second.id, user.message)
      store.transition(user.id, "completed")
      store.transition(input.id, "running")
      store.recordPreparedInput(input.id, input.message)
      expect(store.armWorkResultReview(input.id, "inc-1", false, true)).toBe(true)
      if (pending) expect(store.getTask(pending.id).state).toBe("cancelled")
      store.settle(input.id, "completed", null, "Revised")
      store.flushReplies()
      const revision = notices(store).find(t => t.state === "queued" && t.origin.kind === "work_result" &&
        t.origin.workId === second.id)!
      store.transition(revision.id, "running")
      const context = store.getWorkResultReview(revision.id)!
      expect(context.delivery?.confirmBeforeSending).toBe(true)
      expect(context.combinedResults).toEqual([])
      expect(context.retainedFiles.names).toEqual([])
      store.commitWorkResultReview(revision.id, null, [], [], undefined, { messageId: "revised", finalText: "New version" })
      store.settle(revision.id, "completed", null)
      store.flushReplies()
      expect(notices(store).filter(t => t.state === "queued" && t.origin.kind === "work_result" &&
        t.origin.workId === second.id)).toMatchObject([{ origin: { review: { phase: "confirm" } } }])
    })

  it("guards both tasks through review and publication, including after restart", () => {
    const { store, db, bot, works, commit } = combinedPair()
    const checkPending = () => {
      for (const work of works()) {
        expect(resolveBotWorkStatus(work).label).toContain("正在汇总")
        expect(canCompleteFromPreview(work)).toBe(false)
        expect(() => store.changeWork(bot.id, work.id, work.version, "mark-" + work.id, "complete")).toThrow("待处理结果")
      }
    }
    checkPending()
    const delivery = commit()
    checkPending()
    const reopened = new BotStore(db)
    reopened.transition(delivery.id, "running")
    expect(reopened.getWorkResultPublication(delivery.id)?.attachments.map(a => a.file.name)).toEqual(["B.md"])
    expect(reopened.acknowledgeWorkResultPublication(delivery.id)).toBe(true)
    expect(works().map(w => [w.boardStatus, w.resultReviewState])).toEqual([["done", undefined], ["done", undefined]])
  })

  it("schedules each delivered browser separately and checks for later input in its own scope", async () => {
    const { store, bot, works, commit } = combinedPair()
    const delivery = commit()
    const schedule = vi.fn<NonNullable<BotRunPort["scheduleWorkBrowserRelease"]>>()
    const host = new LocalBotHost(store, {
      onAvailable: () => () => {},
      workRuntimeStatus: () => ({ available: true, threadExists: true, runActive: false, approval: false,
        userInput: { count: 0, questions: [] }, commands: false, workflow: false, workers: false, pendingResults: false }),
      scheduleWorkBrowserRelease: schedule,
      acquire: (_, turn) => turn.id !== delivery.id ? null : ({
        release() {},
        async execute() {
          host.acknowledgeWorkResultPublication(turn.id)
          host.acknowledgeWorkResultPublication(turn.id)
          return { state: "completed" }
        }
      })
    })
    hosts.push(host)
    await vi.waitFor(() => expect(schedule).toHaveBeenCalledTimes(2))
    const calls = schedule.mock.calls
    expect(calls.map(([scope]) => scope)).toEqual(works().map(w => `work-${w.id}--${bot.id}`))
    expect(calls.map(([, , eligible]) => eligible())).toEqual([true, true])
    const second = works()[1]
    store.changeWork(bot.id, second.id, second.version, "reopen", "continue")
    store.enqueue({ botId: bot.id, workId: second.id, requestId: "revise", message: "Update report" })
    expect(calls.map(([, , eligible]) => eligible())).toEqual([true, false])
  })

  it.each(["confirm", "publish", "correct", "stop lead"])("withdraws the entire unsent reply on %s", mode => {
    const { store, bot, works, commit } = combinedPair({ confirm: mode === "confirm" })
    const pending = commit()
    const [lead, second] = works()
    if (mode === "correct") {
      const input = store.enqueue({ botId: bot.id, workId: second.id, requestId: "new", message: "Change the report" })
      store.transition(input.id, "running")
      store.recordPreparedInput(input.id, input.message)
    } else store.stopWorkDispatch(bot.id, mode === "stop lead" ? lead.id : second.id)
    expect(store.getTask(pending.id).state).toBe("cancelled")
    expect(store.pendingResultConfirmation(pending.id)).toBeUndefined()
    expect(store.getWorkResultPublication(pending.id)).toBeUndefined()
    expect(store.acknowledgeWorkResultPublication(pending.id)).toBe(false)
    expect(works().every(w => !w.resultReviewState && !w.timelinePublication)).toBe(true)
    expect(works()[mode === "stop lead" ? 1 : 0].activity?.preview).not.toBe("等待主 Bot 汇报")
  })

  it.each(["decline", "interrupt"])("ends the wait for each member on %s", mode => {
    const { store, works, commit, review } = combinedPair({ confirm: mode === "decline" })
    if (mode === "decline") {
      const confirmation = commit()
      store.transition(confirmation.id, "running")
      store.resolveResultConfirmation(confirmation.id, false)
      store.settle(confirmation.id, "completed", null)
    } else store.settle(review.id, "interrupted", "Interrupted")
    store.flushReplies()
    const second = works()[1]
    expect(second.resultReviewState).not.toBe("checking")
    expect(second.activity?.preview).toContain(mode === "decline" ? "未发送" : "中断")
    expect(second.timelinePublication).toBeUndefined()
  })

  it.each(["confirm", "publish"])("releases every task on terminal %s failure without claiming delivery", phase => {
    const { store, works, commit } = combinedPair({ confirm: phase === "confirm" })
    const pending = commit()
    store.transition(pending.id, "running")
    store.settle(pending.id, "failed", "Failure")
    for (const work of works()) {
      expect(work.resultReviewState).toBeUndefined()
      expect(work.activity?.preview).toContain("投递未确认")
      expect(work.timelinePublication).toBeUndefined()
      expect(work.state).toBe("active")
    }
  })

  it("keeps both tasks pending after approval until the confirmed packet is actually delivered", () => {
    const { store, works, commit } = combinedPair({ confirm: true })
    const confirmation = commit()
    store.transition(confirmation.id, "running")
    store.resolveResultConfirmation(confirmation.id, true)
    store.settle(confirmation.id, "completed", null)
    store.flushReplies()
    expect(works().every(w => !canCompleteFromPreview(w))).toBe(true)
    const publish = notices(store).find(t => t.state === "queued")!
    store.transition(publish.id, "running")
    expect(store.acknowledgeWorkResultPublication(publish.id)).toBe(true)
    expect(works().map(w => w.boardStatus)).toEqual(["done", "done"])
  })

  it("rebinds an older queued approval on restart and honors stop from the second task", () => {
    const { db, bot, works, commit } = combinedPair({ confirm: true })
    const pending = commit()
    db.run("UPDATE bot_work_items SET work_review_json=json_remove(work_review_json,'$.combinedLeadId')")
    db.run("UPDATE bot_work_commands SET receipt=json_remove(receipt,'$.sources') WHERE command_id LIKE 'publication:%'")
    const reopened = new BotStore(db)
    reopened.recover()
    expect(works().every(w => !canCompleteFromPreview(w))).toBe(true)
    reopened.stopWorkDispatch(bot.id, works()[1].id)
    expect(reopened.getTask(pending.id).state).toBe("cancelled")
    expect(works().every(w => !w.resultReviewState)).toBe(true)
  })

  it("restores an old pending combined delivery without inventing automatic acceptance", () => {
    const { db, works, commit } = combinedPair()
    const pending = commit()
    db.run(`UPDATE bot_work_items SET completion_policy='review_required',
      work_review_json=json_remove(work_review_json,'$.combinedLeadId')`)
    db.run("UPDATE bot_work_commands SET receipt=json_remove(receipt,'$.sources','$.accepted') WHERE command_id LIKE 'publication:%'")
    const reopened = new BotStore(db)
    reopened.recover()
    reopened.transition(pending.id, "running")
    expect(reopened.getWorkResultPublication(pending.id)?.sources).toHaveLength(2)
    expect(reopened.acknowledgeWorkResultPublication(pending.id)).toBe(true)
    reopened.settle(pending.id, "completed", null)
    reopened.recover()
    for (const work of works()) {
      expect(work.boardStatus).toBe("in_review")
      expect(work.timelinePublication?.combinedCount).toBe(2)
      expect(work.resultReviewState).toBeUndefined()
    }
  })

  it("does not copy a legacy combined blocker onto a successful sibling or silently accept it", () => {
    const { db, store, works, commit } = combinedPair()
    const delivery = commit()
    db.run("UPDATE bot_work_commands SET receipt=json_set(receipt,'$.kind','blocked') WHERE command_id=?",
      ["publication:" + delivery.requestId])
    store.transition(delivery.id, "running")
    expect(store.getWorkResultPublication(delivery.id)?.kind).toBe("blocked")
    expect(store.acknowledgeWorkResultPublication(delivery.id)).toBe(true)
    store.settle(delivery.id, "completed", null)
    expect(works().map(item => item.boardStatus)).toEqual(["blocked", "in_review"])
  })

  it("rechecks the sibling at the publication boundary even if the old frozen packet survived cancellation", () => {
    const { db, store, works, commit } = combinedPair()
    const delivery = commit()
    store.transition(delivery.id, "running")
    expect(store.getWorkResultPublication(delivery.id)?.attachments).toHaveLength(1)
    db.run("UPDATE bot_work_items SET dispatch_stopped=1 WHERE id=?", [works()[1].id])
    expect(store.getWorkResultPublication(delivery.id, true)).toBeUndefined()
    expect(store.acknowledgeWorkResultPublication(delivery.id)).toBe(false)
  })

  it("invalidates a stale review when a sibling stops before the parent has committed a reply", () => {
    const { store, bot, works, review } = combinedPair()
    store.stopWorkDispatch(bot.id, works()[1].id)
    expect(works()[1].activity?.preview).toContain("已停止")
    expect(store.getWorkResultReview(review.id)).toBeUndefined()
    store.settle(review.id, "cancelled", null)
    const next = store.getWorkResultReview(privateReview(store).id)!
    expect(next.combinedResults).toEqual([])
    expect(next.combinedFiles).toEqual([])
    expect(next.completionCandidates.map(c => c.workId)).toEqual([works()[0].id])
  })

  it.each(["second", "both"] as const)("retains the shared report even when %s failed in real board settlement", fail => {
    const { store, works, commit } = combinedPair({ fail })
    const delivery = commit()
    store.transition(delivery.id, "running")
    expect(store.acknowledgeWorkResultPublication(delivery.id)).toBe(true)
    store.settle(delivery.id, "completed", null)
    const [lead, second] = works()
    expect(lead.boardStatus).toBe(fail === "both" ? "blocked" : "done")
    expect(second.boardStatus).toBe("blocked")
    expect(second.blockedInfo?.kind).toBe("execution_failed")
    expect(second.timelinePublication).toMatchObject({ messageId: "summary", combinedCount: 2 })
    expect(second.activity?.preview).not.toBe("等待主 Bot 汇报")
  })

  it.each(["both", "sibling only", "none", "old receipt", "forward links only", "changed reply", "new epoch", "blocked", "accept sibling", "accept both", "mixed", "failed lead"] as const)("combines sibling results with the parent selection %s", mode => {
    const f = fixture()
    const parent = f.store.enqueue({ botId: f.bot.id, requestId: "combine", message: "Give me one combined result" })
    f.store.transition(parent.id, "running")
    f.store.recordPreparedInput(parent.id, parent.message)
    const children = ["Design", "Data"].map(title => f.store.createWork(
      { botId: f.bot.id, operationId: title, title, goal: title, workspace: { kind: "project", projectId: title } },
      { taskId: parent.id, callId: title, key: title, delivery: { review: "combine" } },
      { kind: "project", projectId: title, projectName: title, path: "/repos/" + title }
    ))
    expect(children.map(child => child.task.spaceId)).toEqual([undefined, undefined])
    expect(children.map(child => child.work.workspace?.path)).toEqual(["/repos/Design", "/repos/Data"])
    expect(parent.spaceId).toBeUndefined()
    f.store.transition(parent.id, "completed")
    for (const [i, child] of children.entries()) {
      f.store.transition(child.task.id, "running")
      f.store.recordPreparedInput(child.task.id, child.task.message)
      f.store.armWorkResultReview(child.task.id, "inc-" + i, false, true)
      f.store.addBoardBotComment(f.store.getBoardWork(child.work.id), child.task, "report", "Comment " + i)
      f.store.recordBoardReviewIntent(child.task, (mode === "blocked" || mode === "mixed") && i === 1 ? "blocked" : "ready_for_review", "Summary " + i)
      const name = "result-" + i + ".md"
      f.store.recordWorkResultEvidence(child.task.id, { callId: name, files: [{ name, filePath: "/work/" + name,
        attachmentPath: "/saved/" + name, size: 1 }], assistantMessageId: "message-" + i, finalMessageId: "final-" + i })
      if (mode === "failed lead" && i === 0) f.store.settle(child.task.id, "failed", "Failure")
      else f.store.settle(child.task.id, "completed", null, "Conclusion " + i)
      f.store.flushReplies()
      if (i === 0) {
        if (mode === "failed lead") deferFailure(f.store)
        expect(notices(f.store).filter(t => t.state === "queued")).toHaveLength(0)
        expect(f.store.getWork(f.bot.id, child.work.id)).toMatchObject({ resultReviewState: "waiting", combiningResults: true })
      }
    }
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)?.combinedResults).toMatchObject([{ text: "Conclusion 1" }])
    const candidates = children.map((child, i) => ({ sourceTaskId: child.task.id, callId: `result-${i}.md`, fileIndex: 0 }))
    const selection = mode === "both" ? candidates : mode === "sibling only" ? candidates.slice(1) : []
    const submissions = f.store.getWorkResultReview(review.id)!.completionCandidates
    const accepted = mode === "accept sibling" ? submissions.slice(1) :
      ["accept both", "mixed", "failed lead"].includes(mode) ? submissions : []
    const result = f.store.commitWorkResultReview(review.id, null, selection, [], undefined, { messageId: "summary", finalText: "Both conclusions", filesSelected: true, accepted })
    expect(result.state).toBe("publish")
    if (result.state === "publish") expect(result.publication.attachments.map(item => item.file.name)).toEqual(selection.map(ref => ref.callId))
    f.store.flushReplies()
    const publications = notices(f.store).filter(item => item.origin.kind === "work_result" && item.origin.review?.phase === "publish")
    expect(publications).toHaveLength(1)
    const [delivery] = publications
    expect(review.origin).toMatchObject({ combinedCount: 2 })
    expect(delivery.origin).toMatchObject({ combinedCount: 2 })
    f.store.settle(review.id, "completed", null)
    f.store.transition(delivery.id, "running")
    const packet = f.store.getWorkResultPublication(delivery.id)!
    expect(workResultLinks(packet)).toBe(children.map(({ work }, i) =>
      `- [${work.title}](#bot-history/${work.id}/final-${i}/inc-${i})`).join("\n"))
    const second = children[1].work.id
    expect(f.store.getBoardWork(second).timelinePublication).toBeUndefined()
    const legacy = mode === "old receipt" || mode === "changed reply"
    if (legacy) {
      f.db.run("UPDATE bot_work_commands SET receipt=json_remove(receipt,'$.sources') WHERE command_id=?", ["publication:" + packet.id])
    }
    if (mode === "new epoch") f.db.run("UPDATE bot_work_items SET board_epoch=board_epoch+1 WHERE id=?", [second])
    expect(f.store.acknowledgeWorkResultPublication(delivery.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(delivery.id)).toBe(false)
    f.store.settle(delivery.id, "completed", null)
    if (["accept both", "accept sibling", "mixed", "failed lead"].includes(mode)) {
      expect(children.map(c => f.store.getBoardWork(c.work.id).boardStatus)).toEqual(
        mode === "mixed" ? ["done", "blocked"] : mode === "failed lead" ? ["blocked", "done"] :
          [mode === "accept sibling" ? "in_review" : "done", "done"])
      for (const child of children)
        expect(f.store.getBoardWork(child.work.id).timelinePublication?.messageId).toBe("summary")
      return
    }
    expect(f.store.getBoardWork(children[0].work.id)).toMatchObject({ boardStatus: "in_review", reviewInfo: { summary: "Summary 0" } })
    if (mode === "new epoch") {
      expect(f.store.getBoardWork(second).boardStatus).toBe("in_progress")
      expect(f.store.getBoardWork(second).timelinePublication).toBeUndefined()
      expect(f.store.boardTimeline(second).items).toHaveLength(0)
      return
    }
    if (mode === "forward links only") {
      f.db.run("UPDATE bot_work_items SET work_review_json=json_remove(work_review_json,'$.combinedPublicationId') WHERE id=?", [second])
      const old = f.store.getBoardWork(second)
      expect(old.timelinePublication).toBeUndefined()
      const restoreText = vi.fn(() => true)
      new BotStore(f.db).restoreCombinedPublications(restoreText)
      expect(restoreText).not.toHaveBeenCalled()
      expect(f.store.getBoardWork(second)).toMatchObject({ activity: old.activity, version: old.version })
    }
    if (legacy) {
      expect(f.store.getBoardWork(second).boardStatus).toBe("in_progress")
      const restored = vi.fn(() => mode !== "changed reply")
      const reopened = new BotStore(f.db)
      if (mode === "changed reply") {
        expect(reopened.restoreCombinedPublications(restored)).toBe(0)
        expect(reopened.getBoardWork(second).boardStatus).toBe("in_progress")
        expect(reopened.boardTimeline(second).items).toHaveLength(0)
        return
      }
      expect(reopened.restoreCombinedPublications(restored)).toBe(1)
      reopened.restoreCombinedPublications(restored)
      expect(restored).toHaveBeenCalledOnce()
      const publishedAt = reopened.getBoardWork(children[0].work.id).timelinePublication?.publishedAt
      expect(publishedAt).toBeDefined()
      expect(reopened.getBoardWork(second)).toMatchObject({ activity: { updatedAt: publishedAt }, reviewInfo: { sinceAt: publishedAt } })
    }
    const sibling = f.store.getBoardWork(second)
    const receipt = f.store.getBoardWork(children[0].work.id).timelinePublication
    expect(receipt).toMatchObject({ messageId: "summary", combinedCount: 2 })
    expect(sibling.timelinePublication).toEqual(receipt)
    expect(sibling.resultPublicationId).toBeUndefined()
    expect(sibling.resultConclusion).toBeUndefined()
    expect(sibling.boardStatus).toBe(mode === "blocked" ? "blocked" : "in_review")
    expect(sibling.activity?.preview).toBe("Summary 1")
    expect(f.store.boardTimeline(second).items.filter(item => item.kind === "comment")).toMatchObject([{ body: "Comment 1" }])
    expect(f.store.hasPublishedWorkResultMessage({ botId: f.bot.id, workId: second, workThreadId: sibling.threadId,
      incarnation: "inc-1", finalMessageId: "final-1" })).toBe(true)
    expect(f.store.hasPublishedWorkResultMessage({ botId: f.bot.id, workId: second, workThreadId: sibling.threadId,
      incarnation: "inc-1", finalMessageId: "final-0" })).toBe(false)
    if (mode === "both") {
      f.store.changeWork(f.bot.id, second, sibling.version, "accept-second", "complete")
      expect(f.store.getBoardWork(second)).toMatchObject({ boardStatus: "done", timelinePublication: receipt })
      expect(f.store.getBoardWork(children[0].work.id).boardStatus).toBe("in_review")
      f.db.run("UPDATE bot_work_items SET parent_thread_id='different' WHERE id=?", [second])
      expect(f.store.getBoardWork(second).timelinePublication).toBeUndefined()
    }
    if (mode === "none") {
      f.db.run("UPDATE bot_work_items SET work_review_json=json_set(work_review_json,'$.executionTaskId','new') WHERE id=?", [second])
      expect(f.store.getBoardWork(second).timelinePublication).toBeUndefined()
    }
  })

  it("reads a suppressed background cancellation receipt without resuming the stopped task", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.acceptCommand(f.task.id, { id: "cancelled-background", threadId: f.work.threadId,
      command: "wait then report", cwd: "/tmp", startedAt: 1000 })
    f.store.settle(f.task.id, "completed", null, "Background started")
    f.store.suppressCommands(f.work.threadId)
    f.store.settleCommand({ id: "cancelled-background", threadId: f.work.threadId, exitCode: 130,
      output: "Task cancelled by user.", cancelled: true, truncated: false })
    const before = f.store.recentTasks()
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")).toMatchObject({
      coverage: "partial", commands: [], backgroundCommands: [{ id: "cancelled-background",
        state: "cancelled", startedAt: "1970-01-01T00:00:01.000Z", observedAt: expect.any(String),
        result: { exitCode: 130, cancelled: true, output: "Task cancelled by user." } }]
    })
    expect(f.store.recentTasks()).toEqual(before)
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "another-incarnation")).toEqual({
      coverage: "unavailable", commands: []
    })
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "new-input", message: "Continue with a different task" })
    f.store.transition(user.id, "running")
    f.store.recordPreparedInput(user.id, user.message)
    const next = f.store.sendWork({ taskId: user.id, callId: "next", key: "next" }, f.work.id, user.message)
    f.store.transition(next.id, "running")
    f.store.recordPreparedInput(next.id, next.message)
    expect(f.store.armWorkResultReview(next.id, "incarnation")).toBe(true)
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")).not.toHaveProperty("backgroundCommands")
  })

  it("reads a cancelled command launched by a callback whose owner remains the original user", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.acceptCommand(f.task.id, { id: "first", threadId: f.work.threadId,
      command: "first step", cwd: "/tmp", startedAt: 1000 })
    f.store.settle(f.task.id, "completed", null, "Started")
    f.store.settleCommand({ id: "first", threadId: f.work.threadId, exitCode: 0,
      output: "First done", cancelled: false, truncated: false })
    const callback = f.store.recentTasks().find(task => task.origin.kind === "notification" && task.origin.key === "first")!
    f.store.transition(callback.id, "running")
    f.store.acceptCommand(callback.id, { id: "second", threadId: f.work.threadId,
      command: "second step", cwd: "/tmp", startedAt: 1010 })
    f.store.settle(callback.id, "completed", null, "Second pending")
    f.store.suppressCommands(f.work.threadId)
    f.store.settleCommand({ id: "second", threadId: f.work.threadId, exitCode: 130,
      output: "Task cancelled by user.", cancelled: true, truncated: false })
    const before = f.store.recentTasks()
    const result = f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")
    expect(result).toMatchObject({ taskId: callback.id, backgroundCommands: [
      { id: "second", sourceTaskId: f.task.id, state: "cancelled", result: { cancelled: true, exitCode: 130 } },
      { id: "first", sourceTaskId: f.task.id, state: "completed", result: { exitCode: 0 } }
    ] })
    expect(f.store.recentTasks()).toEqual(before)
    // Retention can remove the first settled receipt while the second still runs.
    f.db.run("DELETE FROM bot_commands WHERE id=?", ["first"])
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")).toMatchObject({
      backgroundCommands: [{ id: "second", sourceTaskId: f.task.id, state: "cancelled" }]
    })
    expect(f.store.recentTasks()).toEqual(before)
  })

  it("reads retained command failure from a background callback without a new user-input preparation", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.acceptCommand(f.task.id, { id: "background", threadId: f.work.threadId,
      command: "check", cwd: "/tmp", startedAt: 1 })
    f.store.settle(f.task.id, "completed", null, "Background started")
    f.store.settleCommand({ id: "background", threadId: f.work.threadId, exitCode: 0,
      output: "Finished", cancelled: false, truncated: false })
    const callback = f.store.recentTasks().find(task => task.origin.kind === "notification" &&
      task.origin.key === "background")!
    expect(callback).toBeDefined()
    f.store.transition(callback.id, "running")
    f.store.recordWorkResultEvidence(callback.id, { foregroundCommand: {
      callId: "callback-check", command: "node --test", exitCode: 1, output: "fail 1", excerpt: false
    } })
    f.store.transition(callback.id, "cancelled")
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")).toMatchObject({
      coverage: "partial", taskId: callback.id, state: "cancelled",
      commands: [{ callId: "callback-check", exitCode: 1, output: "fail 1" }],
      backgroundCommands: [{ id: "background", state: "completed", result: { output: "Finished", exitCode: 0 } }]
    })
  })

  it.each([false, true])("reads retained command failure after cancellation without reviving work (injected=%s)", (injected) => {
    const f = fixture()
    beginVerifiedWork(f)
    if (injected) {
      const supplement = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
        requestId: "supplement", message: "Use the revised format" })
      f.store.recordPreparedInput(supplement.id, supplement.message)
      expect(f.store.injectIntoRun(supplement.id, f.task.id)).toBe(true)
    }
    for (let index = 0; index < 5; index++)
      f.store.recordWorkResultEvidence(f.task.id, { foregroundCommand: {
        callId: `command-${index}`, command: "Compound shell command", exitCode: 0,
        output: index === 4 ? "EXIT=1; fail 1" : "earlier output", excerpt: false
      } })
    f.store.transition(f.task.id, "cancelled")
    const before = f.store.recentTasks()
    const result = f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")
    expect(result).toMatchObject({ coverage: "partial", taskId: f.task.id, state: "cancelled" })
    expect(result.commands).toHaveLength(3)
    expect(result.commands.at(-1)).toMatchObject({ exitCode: 0, output: "EXIT=1; fail 1" })
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "replacement")).toEqual({
      coverage: "unavailable", commands: []
    })
    expect(() => f.store.workHistoryCommands("another-bot", f.work.id, "incarnation")).toThrow()
    expect(f.store.recentTasks()).toEqual(before)
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "resume", message: "Try the revised task" })
    f.store.transition(user.id, "running")
    f.store.recordPreparedInput(user.id, user.message)
    const next = f.store.sendWork({ taskId: user.id, callId: "send", key: "send" }, f.work.id, user.message)
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")).toMatchObject({
      coverage: "unavailable", commands: []
    })
    f.store.transition(next.id, "running")
    f.store.recordPreparedInput(next.id, next.message)
    expect(f.store.armWorkResultReview(next.id, "incarnation")).toBe(true)
    expect(f.store.workHistoryCommands(f.bot.id, f.work.id, "incarnation")).toMatchObject({
      taskId: next.id, coverage: "unavailable", commands: []
    })
  })

  const ready = { kind: "ready" as const, summary: "核验完成。", evidenceIds: [] as string[] }

  it.each(["business", "user_input", "browser", "interrupted", "outcome_unknown", "execution_failed"] as const)(
    "补修不能清除其他阻塞或较新轮次的失败：%s", kind => {
      const { store, work, task } = dispatched({})
      store.settle(task.id, "failed", "连接失败")
      const review = privateReview(store)
      const blocked = { kind, reason: "新的阻塞", sinceAt: store.boardTimestamp() }
      store.transitionBoardStatusWithCas(work.id, task.claimedBoardEpoch!, "in_progress", "blocked",
        { blocked, bumpEpoch: kind === "execution_failed" })
      const previous = store.getBoardWork(work.id)
      store.commitWorkResultReview(review.id, { kind: "repair", gap: "无结果", instruction: "重新核查", evidenceIds: [] })
      expect(store.getBoardWork(work.id)).toMatchObject({
        boardStatus: "blocked", blockedInfo: blocked, boardEpoch: previous.boardEpoch
      })
    })

  it.each(["ready", "reported", "blocked", "unpublished", "newer"] as const)(
    "升级仅解除原轮次已成功回传的旧补修阻塞：%s", kind => {
      const { db, store, work, task } = dispatched({})
      store.settle(task.id, "failed", "连接失败")
      const sinceAt = store.boardTimestamp()
      const review = privateReview(store)
      const repair = store.commitWorkResultReview(review.id, { kind: "repair", gap: "无结果", instruction: "重新核查", evidenceIds: [] })
      if (repair.state !== "repair") throw new Error("Expected a repair")
      store.settle(review.id, "completed", null)
      // Recreate the old on-disk binding without running the new repair admission path.
      store.transitionBoardStatusWithCas(work.id, task.claimedBoardEpoch!, "in_progress", "blocked",
        { blocked: { kind: "execution_failed", reason: "连接失败", sinceAt } })
      db.run("UPDATE bot_tasks SET bound_board_status='blocked' WHERE id=?", [repair.task.id])
      settle(store, repair.task)
      const report = privateReview(store)
      if (kind === "reported") store.commitWorkResultReview(report.id, null, [], [], undefined, { messageId: "final", finalText: "已回传" })
      else store.commitWorkResultReview(report.id, kind === "blocked" ? { ...ready, kind } : ready)
      store.settle(report.id, "completed", null)
      store.flushReplies()
      const publication = notices(store).find(t => t.state === "queued")!
      if (kind !== "unpublished") {
        store.transition(publication.id, "running")
        expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
        store.settle(publication.id, "completed", null)
      }
      if (kind === "newer") db.run("UPDATE bot_work_items SET board_epoch=board_epoch+1 WHERE id=?", [work.id])
      expect(store.getBoardWork(work.id).boardStatus).toBe("blocked")
      db.run("DELETE FROM bot_work_commands WHERE command_id='migration:repaired-work-board'")
      const reopened = new BotStore(db)
      const restored = reopened.getBoardWork(work.id)
      if (kind === "ready" || kind === "reported") {
        expect(restored).toMatchObject({ boardStatus: "in_progress", blockedInfo: null, resultConclusion: { kind } })
        expect(restored.unreadEventId).toBeUndefined()
        expect(reopened.boardTimeline(work.id).items.map(e => e.toStatus)).toEqual(["blocked", "in_progress"])
      } else expect(restored.boardStatus).toBe("blocked")
      expect(new BotStore(db).getBoardWork(work.id).version).toBe(restored.version)
    })

  it("retains a verified command that exits while another tool waits for the user", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.transition(f.task.id, "waiting_user")
    const foregroundCommand = { callId: "during-question", command: "npm test", directory: "packages/web",
      exitCode: 1, output: "Test assertion failed", excerpt: false }
    f.store.recordWorkResultEvidence(f.task.id, { foregroundCommand })
    const file = { name: "report.txt", filePath: "/work/report.txt", attachmentPath: "/saved/report.txt", size: 5 }
    f.store.recordWorkResultEvidence(f.task.id, { callId: "deliver-during-question", files: [file] })
    f.store.recordWorkResultEvidence(f.task.id, { callId: "deliver-during-question", assistantMessageId: "delivery-card" })
    f.store.transition(f.task.id, "running")
    f.store.settle(f.task.id, "completed", null, "Result ready")
    const reviewTask = privateReview(f.store)
    const review = f.store.getWorkResultReview(reviewTask.id)!
    expect(review.evidence[0].foregroundCommands).toEqual([{ ...foregroundCommand, observedAt: expect.any(Number) }])
    expect(review.evidence[0].deliveries).toMatchObject([{ file, assistantMessageId: "delivery-card" }])
    expect(f.store.commitWorkResultReview(reviewTask.id, { ...ready, attachments: ["a".repeat(64)] },
      [{ sourceTaskId: f.task.id, callId: "deliver-during-question", fileIndex: 0 }])).toMatchObject({ state: "publish", publication: {
      attachmentLinkVersion: 1, attachments: [{ file, assistantMessageId: "delivery-card" }]
    } })
  })

  function publishOriginalResult(f: ReturnType<typeof fixture>, kind: "ready" | "blocked") {
    const { store } = f
    beginVerifiedWork(f)
    store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(store)
    const decision = { ...ready, kind }
    expect(store.commitWorkResultReview(review.id, decision).state).toBe("publish")
    store.settle(review.id, "completed", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    return { kind, summary: decision.summary }
  }

  it.each([
    ["ready", "delete"], ["blocked", "pause"]
  ] as const)("preserves %s after withdrawing an unstarted work schedule via %s", (kind, action) => {
    const f = fixture()
    const { store, bot, work } = f
    const resultConclusion = publishOriginalResult(f, kind)
    const input = { name: "Refresh report", message: "Check the newer data",
      frequency: "once" as const, enabled: true, runAt: "2030-01-01T00:00:00.000Z" }
    const schedule = store.saveSchedule(bot.id, input, input.runAt, undefined, undefined,
      { workId: work.id, operationId: "refresh-report" })
    store.fireSchedule(schedule, null)
    const trigger = store.nextQueued([])!
    expect(trigger).toMatchObject({ workId: work.id, state: "queued",
      origin: { kind: "schedule", scheduleId: schedule.id } })
    expect(store.getWork(bot.id, work.id).executionState).toBe("queued")

    const fired = store.schedules()[0]
    if (action === "delete") store.removeSchedule(fired.id, fired.version)
    else store.saveSchedule(bot.id, { ...input, enabled: false }, null, { ...fired, pauseRequested: true })
    expect(store.getTask(trigger.id).state).toBe("cancelled")
    for (const projected of [store.getWork(bot.id, work.id), store.listWorks(bot.id).items[0],
      store.workSummaries(bot.id, [work.id])[0], new BotStore(f.db).getWork(bot.id, work.id)]) {
      expect(projected).toMatchObject({ state: "active", executionState: "completed", resultConclusion })
      expect(projected.dispatchStopped).toBeUndefined()
    }
  })

  it.each(["ready", "blocked"] as const)("preserves %s after Host cancels an unstarted forwarded follow-up", async kind => {
    const f = fixture()
    const { store, bot, work } = f
    const resultConclusion = publishOriginalResult(f, kind)
    let host: LocalBotHost
    let withdrawn: BotTask | undefined
    host = new LocalBotHost(store, {
      onAvailable: () => () => {},
      acquire: (_bot, task) => task.workId ? null : ({
        release() {},
        async execute() {
          host.recordPreparedInput(task.id, task.id, task.message)
          const followUp = host.sendWork({ taskId: task.id, callId: "forward", key: "forward" }, work.id, task.message)
          expect(followUp).toMatchObject({ state: "queued", origin: { kind: "work", dispatch: "follow_up" } })
          host.cancel(followUp.id)
          withdrawn = store.getTask(followUp.id)
          return { state: "completed" }
        }
      })
    })
    hosts.push(host)
    const user = host.send({ botId: bot.id, requestId: "appendix", message: "Add an appendix" })
    await vi.waitFor(() => expect(store.getTask(user.id).state).toBe("completed"))
    expect(withdrawn?.state).toBe("cancelled")
    expect(store.getWork(bot.id, work.id)).toMatchObject({ state: "active", executionState: "completed", resultConclusion })
  })

  it.each(["running", "checkpoint"] as const)("keeps the actual cancellation of a started work schedule (%s)", stage => {
    const f = fixture()
    const { store, bot, work } = f
    publishOriginalResult(f, "ready")
    const input = { name: "Refresh report", message: "Check the newer data",
      frequency: "once" as const, enabled: true, runAt: "2030-01-01T00:00:00.000Z" }
    const schedule = store.saveSchedule(bot.id, input, input.runAt, undefined, undefined,
      { workId: work.id, operationId: "refresh-report" })
    store.fireSchedule(schedule, null)
    const trigger = store.nextQueued([])!
    expect(trigger.origin).toMatchObject({ kind: "schedule", scheduleId: schedule.id })
    store.transition(trigger.id, "running")
    if (stage === "checkpoint") {
      store.deferTask(trigger.id, "after-report-read")
      expect(store.getTask(trigger.id).state).toBe("queued")
      expect(store.taskCheckpoint(trigger.id)).toBe("after-report-read")
      const fired = store.schedules()[0]
      store.removeSchedule(fired.id, fired.version)
      expect(store.getTask(trigger.id).state).toBe("queued")
    }
    store.settle(trigger.id, "cancelled", null)
    const projected = store.getWork(bot.id, work.id)
    expect(projected).toMatchObject({ state: "active", executionState: "cancelled" })
    expect(projected.resultConclusion).toBeUndefined()
  })

  it.each(["needs_user", "ready", "blocked"] as const)("shows the published %s decision until newer user input passes its hook", (kind) => {
    const f = fixture()
    const { store, bot, work } = f
    const summary = "请确认要采用哪个发布口径。"
    const projections = () => [
      store.getWork(bot.id, work.id),
      store.listWorks(bot.id, undefined, "", "desktop").items[0],
      store.workSummaries(bot.id, [work.id])[0]
    ]
    const shown = (expected?: string) => {
      for (const item of projections()) {
        expect(item.resultNeedsUser).toBe(kind === "needs_user" ? expected : undefined)
        expect(item.resultConclusion).toEqual(kind !== "needs_user" && expected ? { kind, summary: expected } : undefined)
        expect(item.resultReviewState).toBeUndefined()
      }
    }

    beginVerifiedWork(f)
    store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(store)
    expect(store.commitWorkResultReview(review.id, { ...ready, kind, summary }).state)
      .toBe("publish")
    store.settle(review.id, "completed", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    shown()
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    shown(summary)
    expect(store.listWorks(bot.id, undefined, "", "desktop", "model").items[0].resultNeedsUser)
      .toBeUndefined()
    expect(store.listWorks(bot.id, undefined, "", "desktop", "model").items[0].resultConclusion)
      .toBeUndefined()

    const stopped = store.stopWorkDispatch(bot.id, work.id)
    shown()
    const continued = store.changeWork(bot.id, work.id, stopped.version, "continue-decision", "continue")
    shown(summary)
    if (continued.boardStatus === "blocked") {
      expect(() => store.changeWork(bot.id, work.id, continued.version, "bypass", "complete")).toThrow("请先在任务详情处理")
      new BotWorkBoardLifecycle(store).correctStatus({
        workId: work.id, expectedVersion: continued.version, operationId: "resume", status: "in_progress"
      })
    }
    const completed = store.changeWork(bot.id, work.id, store.getWork(bot.id, work.id).version, "complete-decision", "complete")
    shown()
    store.changeWork(bot.id, work.id, completed.version, "reopen-decision", "continue")
    shown(summary)

    const unrelated = store.enqueue({ botId: bot.id, requestId: "unrelated-chat", message: "Tell me the time" })
    store.transition(unrelated.id, "running")
    store.recordPreparedInput(unrelated.id, unrelated.message)
    store.settle(unrelated.id, "completed", null)
    shown(summary)

    const rejected = store.enqueue({ botId: bot.id, workId: work.id,
      requestId: "rejected-decision", message: "Use the first option" })
    store.transition(rejected.id, "running")
    store.beginInputPreparation(rejected.id)
    shown(summary)
    store.settle(rejected.id, "failed", "Hook refused", undefined, undefined, false,
      { outcome: "error", code: "prompt_blocked" })
    shown(kind === "needs_user" ? summary : undefined)

    const approved = store.enqueue({ botId: bot.id, workId: work.id,
      requestId: "approved-decision", message: "Use the second option" })
    store.transition(approved.id, "running")
    store.beginInputPreparation(approved.id)
    store.recordPreparedInput(approved.id, approved.message)
    store.settle(approved.id, "completed", null, "Revised outcome")
    shown()
  })

  it.each(["waiting", "checking"] as const)("does not complete work while its result is still %s", phase => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = phase === "checking" ? privateReview(f.store) : undefined
    const user = phase === "waiting"
      ? f.store.enqueue({ botId: f.bot.id, requestId: "other-work", message: "Handle another request first" })
      : undefined
    f.store.flushReplies()
    if (user) expect(notices(f.store)).toHaveLength(0)
    const before = f.store.getWork(f.bot.id, f.work.id)
    expect(before.resultReviewState).toBe(phase)
    expect(() => f.store.changeWork(f.bot.id, f.work.id, before.version, "complete-review", "complete"))
      .toThrow("待处理结果仍未结束")
    expect(f.store.getWork(f.bot.id, f.work.id)).toMatchObject({
      state: "active", version: before.version, resultReviewState: phase
    })

    if (user) settle(f.store, user)
    const pending = review ?? privateReview(f.store)
    expect(f.store.commitWorkResultReview(pending.id, ready).state).toBe("publish")
    f.store.settle(pending.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
    f.store.settle(publication.id, "completed", null)
    const current = f.store.getWork(f.bot.id, f.work.id)
    expect(f.store.changeWork(f.bot.id, f.work.id, current.version, "complete-review", "complete").state)
      .toBe("completed")
    expect(f.store.getTask(f.task.id).state).toBe("completed")
  })

  it("keeps a panel comment in an active review without creating another parent reply", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "First version")
    const follow = f.store.enqueue({
      botId: f.bot.id, workId: f.work.id, requestId: "board-comment-follow", message: "Use the latest data"
    }, { kind: "user", boardComment: true })
    f.store.transition(follow.id, "running")
    f.store.recordPreparedInput(follow.id, follow.message)
    expect(f.store.armWorkResultReview(follow.id, "incarnation")).toBe(true)
    f.store.settle(follow.id, "completed", null, "Updated version")
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)).toMatchObject({ requestTaskId: f.task.id, executionTaskId: follow.id })
    expect(notices(f.store).some(item => item.origin.kind === "work_result" && !item.origin.review)).toBe(false)
  })

  it.each(["ready", "blocked"] as const)("does not reuse %s after a later unreviewed scheduled result", kind => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    f.store.commitWorkResultReview(review.id, { ...ready, kind })
    f.store.settle(review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    f.store.acknowledgeWorkResultPublication(publication.id)
    f.store.settle(publication.id, "completed", null)
    expect(f.store.getWork(f.bot.id, f.work.id).resultConclusion?.kind).toBe(kind)
    const input = { name: "Read changed input", message: "Read today's changed input",
      frequency: "once" as const, enabled: true, runAt: "2030-01-01T00:00:00.000Z" }
    const schedule = f.store.saveSchedule(f.bot.id, input, input.runAt, undefined, undefined,
      { workId: f.work.id, operationId: "later-routine" })
    f.store.fireSchedule(schedule, null)
    const later = f.store.nextQueued([])!
    expect(later.origin).toMatchObject({ kind: "schedule", scheduleId: schedule.id })
    settle(f.store, later, "completed", "A different unreviewed result")
    expect(f.store.getWork(f.bot.id, f.work.id).resultConclusion).toBeUndefined()
    f.store.flushReplies()
    const notice = f.store.nextQueued([])!
    settle(f.store, notice, "completed")
    f.advanceClock(31 * 24 * 60 * 60 * 1000)
    for (let i = 0; i < 105; i++) {
      const unrelated = f.store.enqueue({ botId: f.bot.id, requestId: `unrelated-${i}`, message: "Other work" })
      settle(f.store, unrelated, "completed")
    }
    f.store.pruneTaskHistory()
    // Keep the current review's input as the ordering anchor, even when a
    // newer routine is the visible result. Retention must not revive its verdict.
    expect(f.store.getTask(f.task.id).state).toBe("completed")
    expect(f.store.getTask(later.id).state).toBe("completed")
    const reopened = new BotStore(f.db)
    expect(reopened.getWork(f.bot.id, f.work.id).resultConclusion).toBeUndefined()
  })

  it("retains the acknowledged blocked explanation after a failed execution", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "failed", "Connection closed", "Retained partial output")
    const review = privateReview(f.store)
    f.store.commitWorkResultReview(review.id, { kind: "blocked", summary: "报告缺少末页，请核对已有附件。", evidenceIds: [] })
    f.store.settle(review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    f.store.acknowledgeWorkResultPublication(publication.id)
    f.store.settle(publication.id, "completed", null)
    expect(f.store.getWork(f.bot.id, f.work.id)).toMatchObject({
      executionState: "failed", resultConclusion: { kind: "blocked", summary: "报告缺少末页，请核对已有附件。" }
    })
  })

  it("shows a verified attachment after a failed execution only once its ready publication is acknowledged", async () => {
    const f = fixture()
    const { bot, store, task, work } = f
    const workspace = await realpath(await mkdtemp(join(tmpdir(), "bot-failed-ready-")))
    try {
      beginVerifiedWork(f)
      const report = "周日下午三点，社区阅览室。\n"
      await writeFile(join(workspace, "report.md"), report)
      const [deliver] = createBotDeliveryTools(workspace, new AbortController().signal, (files, callId) => {
        store.recordWorkResultEvidence(task.id, { callId, files, assistantMessageId: "delivery-card" })
      })
      const call = { type: "tool_call" as const, id: "deliver-report", name: deliver.name, args: { files: ["report.md"] } }
      const delivered = await deliver.invoke(call)
      expect(deliver.name).toBe("bot_deliver_files")
      expect(delivered.status).not.toBe("error")
      const file = parseBotFileDelivery(delivered.content)?.[0]
      expect(file?.attachmentPath).toBeDefined()
      expect(await readFile(file!.attachmentPath!, "utf8")).toBe(report)

      store.settleRun(task.id, [], "failed", "Connection closed after file delivery", undefined, undefined, false,
        { outcome: "error", code: "provider_error" })
      const review = privateReview(store)
      const delivery = { sourceTaskId: task.id, callId: call.id, assistantMessageId: "delivery-card", fileIndex: 0, file }
      expect(store.getWorkResultReview(review.id)).toMatchObject({
        executionTaskId: task.id, outcome: { state: "failed" }, evidence: [{ deliveries: [delivery] }]
      })
      const summary = "已核查正式报告，确认活动时间和地点齐全。"
      expect(store.commitWorkResultReview(review.id, { ...ready, summary, attachments: ["a".repeat(64)] }, [delivery])).toMatchObject({
        state: "publish", publication: { kind: "ready", summary, attachments: [delivery] }
      })
      store.settle(review.id, "completed", null)
      store.flushReplies()
      const publication = notices(store).find(item => item.state === "queued")!
      store.transition(publication.id, "running")
      const pending = store.getWork(bot.id, work.id)
      expect(pending.executionState).toBe("failed")
      expect(pending.resultConclusion).toBeUndefined()
      expect(resolveBotWorkStatus(pending)).toEqual({ label: "进行中", tone: "error", icon: "alert" })

      expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
      store.settle(publication.id, "completed", null)
      const published = store.getWork(bot.id, work.id)
      expect(published).toMatchObject({ executionState: "failed", resultConclusion: { kind: "ready", summary } })
      expect(store.getTask(task.id)).toMatchObject({ state: "failed", error: "Connection closed after file delivery" })
      expect.soft(resolveBotWorkStatus(published)).toEqual({ label: "进行中", tone: "error", icon: "alert", summary })
      expect(resolveBotWorkStatus({ ...published, backgroundBusy: true }).label).toBe("进行中 · 正在执行")
      expect(resolveBotWorkStatus({ ...published, userControl: { settling: false, heldInputs: 1 } }).label).toBe("进行中 · 排队中")
      expect(resolveBotWorkStatus({ ...published, dispatchStopped: true }).label).toBe("进行中")
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it.each([false, true])("keeps an already committed result deliverable after manual completion (interrupted=%s)", interrupted => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.recordWorkResultEvidence(f.task.id, { finalMessageId: "original-result" })
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    if (interrupted) f.store.recover()
    else {
      f.store.commitWorkResultReview(review.id, ready)
      f.store.settle(review.id, "completed", null)
    }
    const work = f.store.getWork(f.bot.id, f.work.id)
    expect(f.store.changeWork(f.bot.id, f.work.id, work.version, "complete-settled", "complete").state)
      .toBe("completed")
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject({
      kind: interrupted ? "interrupted" : "ready", executionTaskId: f.task.id, finalMessageId: "original-result"
    })
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
  })

  it("requires a genuine prepared submission and keeps the legacy result when no review was armed", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, null)
    expect(f.store.armWorkResultReview(f.task.id, "incarnation")).toBe(false)
    f.store.settle(f.task.id, "completed", null, "Legacy outcome")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(1)
    expect(notices(f.store)[0].origin).not.toHaveProperty("review")
  })

  it.each([
    { reviewed: true, state: "completed", unreadAtSettlement: false },
    { reviewed: true, state: "failed", unreadAtSettlement: false },
    { reviewed: true, state: "cancelled", unreadAtSettlement: true },
    { reviewed: false, state: "completed", unreadAtSettlement: true }
  ] as const)("settles an injected supplement with its physical run (reviewed=$reviewed, state=$state)", ({
    reviewed, state, unreadAtSettlement
  }) => {
    const f = fixture()
    const { store, bot, work, task } = f
    if (reviewed) beginVerifiedWork(f)
    else store.transition(task.id, "running")
    const user = store.enqueue({ botId: bot.id, requestId: "appendix", message: "Add an appendix." })
    store.transition(user.id, "running")
    store.recordPreparedInput(user.id, user.message)
    const supplement = store.sendWork({ taskId: user.id, callId: "send", key: "appendix" }, work.id, user.message)
    store.recordPreparedInput(supplement.id, supplement.message)
    expect(store.injectIntoRun(supplement.id, task.id)).toBe(true)
    store.settle(user.id, "completed", null)
    store.markWorksRead(bot.id, store.workActivities()[0].version)
    expect(store.workActivities()[0].unread).toBe(false)

    store.settleRun(task.id, [supplement.id], state, state === "failed" ? "Report check failed" : null)
    expect(store.getTask(supplement.id).state).toBe(state)
    expect(store.workActivities()[0].unread).toBe(unreadAtSettlement)
    if (unreadAtSettlement) return

    expect(store.getWork(bot.id, work.id).resultReviewState).toBe("waiting")
    const review = privateReview(store)
    const decision = state === "failed" ? { ...ready, kind: "blocked" as const, summary: "报告检查失败。" } : ready
    expect(store.commitWorkResultReview(review.id, decision).state).toBe("publish")
    store.settle(review.id, "completed", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(store.workActivities()[0]).toMatchObject({ unread: true, preview: decision.summary })
  })

  it("uses only user requests present at work dispatch when choosing the review authority", () => {
    const { store, bot } = fixture()
    const initial = store.enqueue({ botId: bot.id, requestId: "initial", message: "Prepare a local report" })
    store.transition(initial.id, "running")
    store.recordPreparedInput(initial.id, "Prepare a local report. Do not send it outside the workspace.")
    const supplement = store.enqueue({ botId: bot.id, requestId: "approved-supplement", message: "Use the latest data" })
    store.recordPreparedInput(supplement.id, "Use the approved February data")
    expect(store.injectIntoRun(supplement.id, initial.id)).toBe(true)
    const { task } = store.createWork({ botId: bot.id, operationId: "delegated", title: "Report", goal: "Prepare a local report" },
      { taskId: initial.id, callId: "dispatch", key: "dispatch" })
    expect(task.origin).toMatchObject({ sourceMessageIds: [initial.requestId, supplement.requestId] })

    const unrelated = store.enqueue({ botId: bot.id, requestId: "unrelated", message: "Separately, send the newsletter" })
    store.recordPreparedInput(unrelated.id, unrelated.message)
    expect(store.injectIntoRun(unrelated.id, initial.id)).toBe(true)
    store.settleRun(initial.id, [supplement.id, unrelated.id], "completed", null)
    store.transition(task.id, "running")
    store.recordPreparedInput(task.id, task.message)
    expect(store.armWorkResultReview(task.id, "incarnation")).toBe(true)
    store.settle(task.id, "completed", null, "Report created")
    expect(store.getWorkResultReview(privateReview(store).id)?.requests).toEqual([
      { id: initial.id, text: "Prepare a local report. Do not send it outside the workspace." },
      { id: supplement.id, text: "Use the approved February data" },
      { id: task.id, text: task.message }
    ])
    expect(task.message).toContain("Do not send it outside the workspace.")
    expect(task.message).toContain("Use the approved February data")
    expect(task.message).not.toContain(unrelated.message)
  })

  it.each(["assignment", "injected supplement"])("excludes main-chat prose after the target rewrites the %s", rewritten => {
    const { store, bot } = fixture()
    const raw = "Use the original sample TEST_ONLY_RAW"
    const source = store.enqueue({ botId: bot.id, requestId: "source", message: raw })
    store.transition(source.id, "running")
    store.recordPreparedInput(source.id, source.message)
    const { work, task } = store.createWork({ botId: bot.id, operationId: "dispatch", title: "Report",
      goal: rewritten === "assignment" ? raw : "Build the report" },
      { taskId: source.id, callId: "dispatch", key: "dispatch" })
    store.settle(source.id, "completed", null, "Dispatched")
    store.transition(task.id, "running")
    const approved = "Build the report using the approved sample"
    const assignment = rewritten === "assignment" ? approved : task.message
    store.recordPreparedInput(task.id, assignment)
    expect(store.armWorkResultReview(task.id, "incarnation")).toBe(true)
    const supplement = store.enqueue({ botId: bot.id, workId: work.id, requestId: "supplement",
      message: rewritten === "assignment" ? "Keep the output local" : raw })
    const accepted = rewritten === "assignment" ? supplement.message : approved
    store.recordPreparedInput(supplement.id, accepted)
    expect(store.injectIntoRun(supplement.id, task.id)).toBe(true)
    store.settleRun(task.id, [supplement.id], "completed", null, "Report created")
    const review = store.getWorkResultReview(privateReview(store).id)
    expect(review?.requests).toEqual([{ id: task.id, text: assignment }, { id: supplement.id, text: accepted }])
    expect(review?.remainingRepairs).toBe(2)
    expect(store.getTask(source.id).message).toBe(raw)
  })

  it("publishes one fixed decision with exact physical message and selected call snapshot", () => {
    const f = fixture()
    beginVerifiedWork(f)
    const file = { filePath: "/source/same.md", attachmentPath: "/retained/v1/same.md", name: "same.md", size: 8 }
    f.store.recordWorkResultEvidence(f.task.id, { finalMessageId: "final", callId: "delivery", files: [file] })
    f.store.settle(f.task.id, "completed", null, "Verified work")
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)).toMatchObject({
      executionTaskId: f.task.id, incarnation: "incarnation", remainingRepairs: 2,
      requests: [{ id: f.task.id, text: "Approved execution scope" }],
      evidence: [{ taskId: f.task.id, finalMessageId: "final" }]
    })
    const decision = { ...ready, attachments: ["a".repeat(64)] }
    expect(() => f.store.commitWorkResultReview(review.id, decision, [
      { sourceTaskId: f.task.id, callId: "wrong", fileIndex: 0 }
    ])).toThrow("成果附件版本")
    const reference = { sourceTaskId: f.task.id, callId: "delivery", fileIndex: 0 }
    const committed = f.store.commitWorkResultReview(review.id, decision, [reference])
    expect(committed).toMatchObject({
      state: "publish", publication: { summary: ready.summary, finalMessageId: "final", attachments: [{ ...reference, file }] }
    })
    expect(f.store.commitWorkResultReview(review.id, decision, [reference])).toEqual(committed)
    f.store.settle(review.id, "completed", null, "Private scratch")
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject({ summary: ready.summary })
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
    expect(notices(f.store)).toHaveLength(2)
  })

  it("rejects two versions of one file before committing a publication", () => {
    const f = fixture()
    beginVerifiedWork(f)
    const older = {
      filePath: "/source/report.csv", attachmentPath: "/retained/v1/report.csv", name: "report.csv", size: 8
    }
    const newer = { ...older, attachmentPath: "/retained/v2/report.csv" }
    const olderRef = { sourceTaskId: f.task.id, callId: "first-delivery", fileIndex: 0 }
    const newerRef = { ...olderRef, callId: "second-delivery" }
    f.store.recordWorkResultEvidence(f.task.id, { callId: olderRef.callId, files: [older] })
    f.store.recordWorkResultEvidence(f.task.id, { callId: newerRef.callId, files: [newer] })
    f.store.settle(f.task.id, "completed", null, "Both versions are retained")
    const review = privateReview(f.store)
    const oldId = "a".repeat(64)
    const newId = "b".repeat(64)

    expect(() => f.store.commitWorkResultReview(
      review.id, { ...ready, attachments: [oldId, newId] }, [olderRef, newerRef]
    )).toThrow("同一成果文件只能选择一个版本")
    f.store.flushReplies()
    expect(notices(f.store)).toEqual([expect.objectContaining({ id: review.id, state: "running" })])
    expect(f.store.commitWorkResultReview(review.id, { ...ready, attachments: [oldId] }, [olderRef]))
      .toMatchObject({ state: "publish", publication: { attachments: [{ ...olderRef, file: older }] } })
  })

  it.each([
    { kind: "ready", omit: true },
    { kind: "blocked", omit: true },
    { kind: "needs_user", omit: true },
    { kind: "ready", omit: false }
  ] as const)("keeps unselected formal snapshots private for $kind (omitted=$omit)", ({ kind, omit }) => {
    const f = fixture()
    beginVerifiedWork(f)
    const file = { filePath: "/source/report.zip", attachmentPath: "/retained/report.zip", name: "report.zip", size: 8 }
    const reference = { sourceTaskId: f.task.id, callId: "delivery", fileIndex: 0 }
    f.store.recordWorkResultEvidence(f.task.id, {
      finalMessageId: "final", assistantMessageId: "original-file-card", callId: reference.callId, files: [file]
    })
    f.store.settle(f.task.id, "completed", null, "Original result")
    const review = privateReview(f.store)
    const decision = { ...ready, kind, ...(omit ? {} : { attachments: [] }) }
    const committed = f.store.commitWorkResultReview(review.id, decision)
    expect(committed).toMatchObject({ state: "publish", publication: {
      kind,
      attachments: []
    } })
  })

  it("uses the latest same-chain formal version after repair and mirrors it once on acknowledgement", () => {
    const f = fixture()
    const clock = vi.spyOn(Date, "now").mockReturnValue(f.task.createdAt - 1)
    let bindingId: string
    try {
      const route = f.store.imGateway.register("realm", "owner", {
        id: "binding", botId: f.bot.id, kind: "dm", label: "IM", state: "active", version: 1,
        conversationKey: "personal-conversation", createdAt: new Date(0).toISOString(),
        expiresAt: new Date(f.task.createdAt + 90_000).toISOString()
      })
      bindingId = route.id
      f.store.im.importImBinding({
        id: route.id, botId: f.bot.id, kind: "dm", label: "IM", channelKey: "personal-channel", version: 1
      })
    } finally {
      clock.mockRestore()
    }
    beginVerifiedWork(f)
    const old = { filePath: "/source/report.zip", attachmentPath: "/retained/v1/report.zip", name: "report.zip", size: 8 }
    const next = { ...old, attachmentPath: "/retained/v2/report.zip" }
    f.store.recordWorkResultEvidence(f.task.id, { callId: "first-file", files: [old] })
    f.store.settle(f.task.id, "completed", null, "The original version needs a correction")
    const first = privateReview(f.store)
    const repair = f.store.commitWorkResultReview(first.id, {
      kind: "repair", gap: "Incorrect report", instruction: "Correct the report", evidenceIds: []
    })
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(first.id, "completed", null)
    f.store.transition(repair.task.id, "running")
    f.store.recordWorkResultEvidence(repair.task.id, {
      callId: "updated-file", assistantMessageId: "updated-file-card", files: [next]
    })
    f.store.settle(repair.task.id, "completed", null, "The corrected report is ready")
    const review = privateReview(f.store)
    const other = f.store.createWork({
      botId: f.bot.id, operationId: "other-work", title: "Other report", goal: "Build a separate report"
    })
    beginVerifiedWork({ ...f, ...other })
    f.store.recordWorkResultEvidence(other.task.id, {
      callId: "other-file", files: [{ ...old, attachmentPath: "/retained/other/report.zip" }]
    })
    const decision = { ...ready, attachments: ["a".repeat(64)] }
    const selection = [{ sourceTaskId: repair.task.id, callId: "updated-file", fileIndex: 0 }]
    const committed = f.store.commitWorkResultReview(review.id, decision, selection)
    expect(committed).toMatchObject({ state: "publish", publication: { attachments: [{
      sourceTaskId: repair.task.id, callId: "updated-file", fileIndex: 0, assistantMessageId: "updated-file-card", file: next
    }] } })
    expect(f.store.commitWorkResultReview(review.id, decision, selection)).toEqual(committed)
    f.store.settle(review.id, "completed", null)
    f.store.flushReplies()
    const [publication] = notices(f.store).filter(item => item.state === "queued")
    f.store.transition(publication.id, "running")
    expect(f.db.exec("SELECT id FROM bot_im_outbox")[0]?.values ?? []).toEqual([])
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
    f.store.settle(publication.id, "completed", null)
    f.store.flushReplies()
    expect(notices(f.store).filter(item => item.origin.kind === "work_result" && item.origin.review?.phase === "publish")).toHaveLength(1)
    const deliveryId = `im-personal-${publication.id}`
    const fileDeliveryId = `${deliveryId}:file:0`
    const rows = f.db.exec(`SELECT id,source_task_id,bot_id,work_id,binding_id,grant_version,text,files_json,file_delivery_id
      FROM bot_im_outbox ORDER BY rowid`)[0]?.values
    const owner = [publication.id, f.bot.id, f.work.id, bindingId, 1]
    expect(rows).toEqual([
      [deliveryId, ...owner, ready.summary, null, null],
      [fileDeliveryId, ...owner, "", expect.any(String), fileDeliveryId]
    ])
    expect(JSON.parse(String(rows?.[1][7]))).toEqual({ kind: "bot-file-delivery", files: [next] })
    expect(f.store.im.fileStatuses(f.bot.id, f.work.threadId, "updated-file"))
      .toEqual([{ id: fileDeliveryId, file: next, state: "pending", progress: 0 }])
    expect(f.store.im.fileStatuses(f.bot.id, f.work.threadId, "first-file")).toEqual([])
    expect(f.store.im.fileStatuses(f.bot.id, other.work.threadId, "updated-file")).toEqual([])
  })

  it.each([false, true])("bounds repairs across recovery (normal report=%s)", normal => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "First outcome")
    let store = f.store
    for (let index = 0; index < 2; index++) {
      const review = privateReview(store)
      expect(store.getWorkResultReview(review.id)?.remainingRepairs).toBe(2 - index)
      const decision = { kind: "repair" as const, gap: "Output needs a check", instruction: `Check ${index}`, evidenceIds: [] }
      const result = store.commitWorkResultReview(review.id, decision)
      expect(result.state).toBe("repair")
      if (result.state !== "repair") throw new Error("Expected original-work repair")
      expect(result.task).toMatchObject({ workId: f.work.id, threadId: f.work.threadId,
        origin: { kind: "work", dispatch: "repair", sourceTaskId: review.id } })
      expect(store.commitWorkResultReview(review.id, decision)).toEqual(result)
      store.settle(review.id, "completed", null)
      store = new BotStore(f.db)
      store.recover()
      expect(store.canDispatchWorkResultRepair(result.task.id)).toBe(true)
      settle(store, result.task, "completed", `Repair ${index} outcome`)
    }
    const review = privateReview(store)
    expect(store.getWorkResultReview(review.id)?.remainingRepairs).toBe(0)
    expect(() => store.commitWorkResultReview(review.id, { kind: "repair", gap: "Still missing",
      instruction: "Try again", evidenceIds: [] }, [], [], undefined, undefined, true)).toThrow("自动跟进已达上限")
    expect(store.getWorkResultReview(review.id)?.remainingRepairs).toBe(0)
    if (normal) {
      const response = { messageId: "bounded-normal-final", finalText: "已有成果保留，自动跟进达到上限。" }
      const result = store.commitWorkResultReview(review.id, null, [], [], undefined, response)
      expect(result).toMatchObject({ state: "publish", publication: { responseMessageId: response.messageId } })
      expect(store.commitWorkResultReview(review.id, null, [], [], undefined, response)).toEqual(result)
    } else {
      expect(store.commitWorkResultReview(review.id, { kind: "repair", gap: "Still missing",
        instruction: "Try again", evidenceIds: [] })).toMatchObject({ state: "publish", publication: { kind: "blocked" } })
    }
    expect(store.recentTasks().filter(task => task.origin.kind === "work" && task.origin.dispatch === "repair")).toHaveLength(2)
  })

  it("lets a newer main-chat request run first and resumes the same original result without consuming a repair", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "progress", message: "Progress?" })
    expect(f.store.commitWorkResultReview(review.id, { ...ready, evidenceIds: [] })).toEqual({ state: "yielded" })
    f.store.settle(review.id, "superseded", null)
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(1)
    settle(f.store, user)
    const resumed = privateReview(f.store)
    expect(resumed.id).not.toBe(review.id)
    expect(f.store.getWorkResultReview(resumed.id)).toMatchObject({ executionTaskId: f.task.id, remainingRepairs: 2 })
  })

  it.each(["waiting", "checking"] as const)("replaces the %s execution only with approved detail input", phase => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const oldReview = phase === "checking" ? privateReview(f.store) : undefined
    const revised = f.store.enqueue({
      botId: f.bot.id, workId: f.work.id, requestId: "detail-revision", message: "Use the revised format"
    })
    f.store.transition(revised.id, "running")
    f.store.beginInputPreparation(revised.id)
    expect(f.store.armWorkResultReview(revised.id, "incarnation")).toBe(false)
    f.store.recordPreparedInput(revised.id, "Use the approved revised format")
    expect(f.store.armWorkResultReview(revised.id, "incarnation")).toBe(true)
    f.store.settle(revised.id, "completed", null, "Revised outcome")
    if (oldReview) {
      expect(f.store.getWorkResultReview(oldReview.id)).toBeUndefined()
      expect(() => f.store.commitWorkResultReview(oldReview.id, {
        kind: "repair", gap: "Original format missing", instruction: "Restore the old format", evidenceIds: []
      })).toThrow("原执行或核查资格已变化")
      f.store.settle(oldReview.id, "cancelled", null)
    }
    const review = f.store.getWorkResultReview(privateReview(f.store).id)
    expect(review).toMatchObject({
      requestTaskId: f.task.id, executionTaskId: revised.id, remainingRepairs: 2,
      requests: [{ id: f.task.id, text: "Approved execution scope" }, { id: revised.id, text: "Use the approved revised format" }],
      outcome: { text: "Revised outcome" }
    })
  })

  it("does not replace approved detail output with a late command from the earlier execution", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.acceptCommand(f.task.id, {
      id: "old-check", threadId: f.work.threadId, command: "check", cwd: "/tmp", startedAt: 1
    })
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const revised = f.store.enqueue({
      botId: f.bot.id, workId: f.work.id, requestId: "detail-revision", message: "Use the revised format"
    })
    f.store.transition(revised.id, "running")
    f.store.recordPreparedInput(revised.id, revised.message)
    expect(f.store.armWorkResultReview(revised.id, "incarnation")).toBe(true)
    f.store.settle(revised.id, "completed", null, "Revised outcome")
    f.store.flushReplies()
    expect(notices(f.store)).toEqual([])
    f.store.settleCommand({
      id: "old-check", threadId: f.work.threadId, exitCode: 0, output: "Previous format checked",
      cancelled: false, truncated: false
    })
    const receipt = f.store.recentTasks().find(task => task.origin.kind === "notification")!
    settle(f.store, receipt, "completed", "Previous check result")
    expect(f.store.getWorkResultReview(privateReview(f.store).id)).toMatchObject({
      requestTaskId: f.task.id, executionTaskId: revised.id, outcome: { text: "Revised outcome" }, commands: []
    })
  })

  it.each(["command", "peer"] as const)("keeps a newer completed work status after an old %s callback fails", kind => {
    const f = fixture()
    const { store, work, task, bot } = f
    beginVerifiedWork(f)
    const peer = store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null })
    const assignment = kind === "peer" ? store.delegate(task.id, peer.id, "Review old result", "old-peer") : undefined
    if (!assignment) store.acceptCommand(task.id, { id: "old-check", threadId: work.threadId,
      command: "check-old", cwd: "/tmp", startedAt: 1 })
    const input = store.enqueue({ botId: bot.id, workId: work.id, requestId: "new-format", message: "Use the new format" })
    store.recordPreparedInput(input.id, input.message)
    expect(store.injectIntoRun(input.id, task.id)).toBe(true)
    store.settleRun(task.id, [input.id], "completed", null, "New result ready for approval")
    if (assignment) settle(store, assignment, "completed", "Old peer result")
    else store.settleCommand({ id: "old-check", threadId: work.threadId, exitCode: 1,
      output: "Old check failed", cancelled: false, truncated: false })
    store.flushReplies()
    const callback = store.recentTasks().find(item => item.workId === work.id &&
      (item.origin.kind === "bot" || item.origin.kind === "notification"))!
    store.transition(callback.id, "running")
    expect(store.getWork(bot.id, work.id).executionState).toBe("running")
    store.settle(callback.id, "failed", "Obsolete result failed")
    const review = privateReview(store)
    expect(store.getWorkResultReview(review.id)?.outcome.state).toBe("completed")
    const decision = { ...ready, kind: "blocked" as const }
    expect(store.commitWorkResultReview(review.id, decision).state).toBe("publish")
    store.settle(review.id, "completed", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    expect(store.getTask(callback.id).state).toBe("failed")
    expect(store.getWork(bot.id, work.id)).toMatchObject({ executionState: "completed",
      resultConclusion: { kind: decision.kind, summary: decision.summary } })
    expect(store.listWorks(bot.id, undefined, "", "desktop", "model").items[0].executionState).toBe("completed")
  })

  it("shows only background evidence launched under the latest injected instruction", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.acceptCommand(f.task.id, { id: "before-input", threadId: f.work.threadId,
      command: "check-old", cwd: "/tmp", startedAt: 1 })
    const input = f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "new-input",
      message: "Use the new output format" })
    f.store.recordPreparedInput(input.id, input.message)
    expect(f.store.injectIntoRun(input.id, f.task.id)).toBe(true)
    f.store.acceptCommand(f.task.id, { id: "after-input", threadId: f.work.threadId,
      command: "check-new", cwd: "/tmp", startedAt: 2 })
    f.store.settleRun(f.task.id, [input.id], "completed", null, "Checks started")
    for (const id of ["after-input", "before-input"]) {
      f.store.settleCommand({ id, threadId: f.work.threadId, exitCode: 0, output: id, cancelled: false, truncated: false })
      const callback = f.store.recentTasks().find(task => task.origin.kind === "notification" && task.origin.key === id)!
      expect(callback).toBeDefined()
      settle(f.store, callback, "completed", id === "before-input" ? "Obsolete check passed" : "Current check finished")
    }
    const review = f.store.getWorkResultReview(privateReview(f.store).id)!
    expect(review.commands.map(command => command.id)).toEqual(["after-input"])
    expect(review.outcome.text).toBe("Current check finished")
  })

  it.each([9, 10])("marks bounded request history as incomplete with %s supplements", count => {
    const f = fixture()
    beginVerifiedWork(f)
    const inputs = Array.from({ length: count }, (_, index) => {
      const input = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
        requestId: `scope-${index}`, message: `Approved constraint ${index}` })
      f.store.recordPreparedInput(input.id, input.message)
      expect(f.store.injectIntoRun(input.id, f.task.id)).toBe(true)
      return input
    })
    f.store.settleRun(f.task.id, inputs.map(input => input.id), "completed", null, "Result")
    const result = f.store.getWorkResultReview(privateReview(f.store).id)!
    expect(result.requestsOmitted).toBe(count > 9)
    expect(result.requests.slice(1).map(input => input.id)).toEqual(inputs.slice(-9).map(input => input.id))
  })

  it("uses the admitted supplement in the same physical result review without replenishing the budget", () => {
    const f = fixture()
    beginVerifiedWork(f)
    const earlier = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "earlier-supplement", message: "Keep this private" })
    f.store.recordPreparedInput(earlier.id, earlier.message)
    expect(f.store.injectIntoRun(earlier.id, f.task.id)).toBe(true)
    f.store.settleRun(f.task.id, [earlier.id], "completed", null, "First result")
    const first = privateReview(f.store)
    const repair = f.store.commitWorkResultReview(first.id, {
      kind: "repair", gap: "Check output", instruction: "Inspect the original report", evidenceIds: []
    })
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(first.id, "completed", null)
    f.store.transition(repair.task.id, "running")
    f.store.recordPreparedInput(repair.task.id, repair.task.message)
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "supplement", message: "Mention the file name" })
    f.store.transition(user.id, "running")
    const input = f.store.sendWork({ taskId: user.id, callId: "send", key: "send" }, f.work.id, user.message)
    f.store.recordPreparedInput(input.id, "Mention the approved file name and finish the planned verification")
    expect(f.store.injectIntoRun(input.id, repair.task.id)).toBe(true)
    expect(f.store.workResultReviewActiveForExecution(repair.task.id)).toBe(true)
    f.store.settle(user.id, "completed", null)
    f.store.recordWorkResultEvidence(repair.task.id, { finalMessageId: "repair-result" })
    f.store.settleRun(repair.task.id, [input.id], "completed", null, "The verification still failed")
    const second = privateReview(f.store)
    const review = f.store.getWorkResultReview(second.id)!
    expect(review).toMatchObject({
      executionTaskId: repair.task.id, requestTaskId: f.task.id, remainingRepairs: 1,
      executionSupplementRequestIds: [input.requestId],
      requests: [
        { id: f.task.id, text: "Approved execution scope" },
        { id: earlier.id, text: earlier.message },
        { id: input.id, text: "Mention the approved file name and finish the planned verification" }
      ]
    })
    const message = (id: string, role: Message["role"], content: string): Message =>
      ({ id, role, content, created_at: new Date() })
    const finalMessageId = review.evidence.at(-1)!.finalMessageId!
    const root = message(repair.task.requestId, "user", "Raw repair input")
    const progress = message("repair-progress", "assistant", "Verification is in progress")
    const final = message(finalMessageId, "assistant", "The verification still failed")
    const reviewProcess = (inputMessage: Message) => {
      const messages = [root, progress, inputMessage, final]
      return projectWorkResultProcess({ messages, total: messages.length, hasMore: true,
        beforeOrdinal: null, beforeMessageId: null }, {
        taskId: review.executionTaskId,
        requestId: review.executionRequestId,
        supplementRequestIds: review.executionSupplementRequestIds,
        finalMessageId,
        earlierExecutions: review.evidence.length > 1
      })
    }
    expect(reviewProcess(message(input.requestId, "user", input.message))).toEqual({
      coverage: "partial", steps: [{ text: progress.content }]
    })
    expect(reviewProcess(message(earlier.requestId, "user", earlier.message))).toEqual({
      coverage: "unavailable", steps: []
    })
    expect(notices(f.store).every(item => item.origin.kind === "work_result" && item.origin.review)).toBe(true)
  })

  it.each([true, false])("admits a newer follow-up before the queued repair, retaining its budget (accepted=%s)", accepted => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "First result")
    const first = privateReview(f.store)
    const decision = {
      kind: "repair" as const, gap: "Check output", instruction: "Run the original verification", evidenceIds: []
    }
    const repair = f.store.commitWorkResultReview(first.id, decision)
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(first.id, "completed", null)
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "new-user", message: "Use the revised format" })
    f.store.transition(user.id, "running")
    f.store.recordPreparedInput(user.id, user.message)
    const next = f.store.sendWork({ taskId: user.id, callId: "send", key: "send" }, f.work.id, user.message)
    f.store.settle(user.id, "completed", null)

    const store = new BotStore(f.db)
    store.recover()
    expect(store.nextQueued([])?.id).toBe(next.id)
    expect(store.canDispatchWorkResultRepair(repair.task.id)).toBe(false)
    store.transition(next.id, "running")
    store.beginInputPreparation(next.id)
    if (!accepted) {
      store.settle(next.id, "failed", null, undefined, undefined, false, { outcome: "error", code: "prompt_blocked" })
      expect(store.nextQueued([])?.id).toBe(repair.task.id)
      expect(store.canDispatchWorkResultRepair(repair.task.id)).toBe(true)
      return
    }
    store.recordPreparedInput(next.id, "Use the approved revised format")
    expect(store.armWorkResultReview(next.id, "incarnation")).toBe(true)
    expect(store.getTask(repair.task.id).state).toBe("cancelled")
    store.settle(next.id, "completed", null, "Revised result")
    const review = privateReview(store)
    expect(store.getWorkResultReview(review.id)).toMatchObject({
      requestTaskId: f.task.id, executionTaskId: next.id, remainingRepairs: 1,
      requests: [{ id: f.task.id, text: "Approved execution scope" }, { id: next.id, text: "Use the approved revised format" }]
    })
    // The old attempt used budget at admission but never ran. Its instruction
    // fingerprint must not falsely claim that the revised result was already repaired.
    expect(store.commitWorkResultReview(review.id, decision)).toMatchObject({ state: "repair" })
  })

  it.each([
    { take: false, accepted: true }, { take: false, accepted: false },
    { take: true, accepted: true }, { take: true, accepted: false }
  ])("checks a newer detail input before resuming old repair (take=$take, accepted=$accepted)", ({ take, accepted }) => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original result")
    const review = privateReview(f.store)
    const repair = f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Check original", instruction: "Continue using the original format", evidenceIds: []
    })
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(review.id, "completed", null)
    const control = (action: "take" | "return") => f.store.changeWorkControl({
      botId: f.bot.id, workId: f.work.id, action, operationId: action,
      ...(action === "return" ? { confirmedTaskIds: f.store.workControlPending(f.bot.id, f.work.id).items.map(item => item.taskId) } : {}),
      expectedVersion: f.store.getWork(f.bot.id, f.work.id).version
    })
    if (take) {
      expect(control("take").userControl?.heldInputs).toBe(1)
      expect(f.store.finishWorkControlHandoffs(new Set())).toBe(true)
    }
    const next = f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "detail-follow-up", message: "Use the revised format" })
    expect(f.store.nextQueued([])?.id).toBe(next.id)
    expect(f.store.canDispatchWorkResultRepair(repair.task.id)).toBe(false)
    f.store.transition(next.id, "running")
    f.store.beginInputPreparation(next.id)
    if (!accepted) {
      f.store.settle(next.id, "failed", null, undefined, undefined, false, { outcome: "error", code: "prompt_blocked" })
      if (take) control("return")
      expect(f.store.nextQueued([f.bot.threadId])?.id).toBe(repair.task.id)
      expect(f.store.canDispatchWorkResultRepair(repair.task.id)).toBe(true)
      return
    }
    f.store.recordPreparedInput(next.id, "Use the approved revised format")
    if (take) {
      expect(f.store.armWorkResultReview(next.id, "incarnation")).toBe(false)
      f.store.settle(next.id, "completed", null, "Revised result")
      expect(f.store.workControlPending(f.bot.id, f.work.id).items.map(item => item.taskId)).toEqual([repair.task.id])
      expect(f.store.withdrawHeldWorkResultRepair(f.store.getTask(repair.task.id))).toBe(true)
      control("return")
      f.store.flushReplies()
      expect(notices(f.store).filter(item => item.state === "queued").map(item => item.origin))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: "work_result", executionTaskId: next.id }),
          expect.objectContaining({ kind: "work_result", review: { requestTaskId: f.task.id, phase: "publish" } })
        ]))
      expect(f.store.nextQueued([f.bot.threadId])).toBeNull()
      return
    }
    expect(f.store.armWorkResultReview(next.id, "incarnation")).toBe(true)
    expect(f.store.getTask(repair.task.id).state).toBe("cancelled")
    f.store.settle(next.id, "completed", null, "Revised result")
    const revised = f.store.getWorkResultReview(privateReview(f.store).id)
    expect(revised).toMatchObject({ executionTaskId: next.id, requestTaskId: f.task.id, remainingRepairs: 1 })
    expect(revised?.requests).toContainEqual({ id: next.id, text: "Use the approved revised format" })
  })

  it.each([false, true])("taking control waits for the original finite command and settles retained results once (stop=%s)", stop => {
    const f = fixture()
    beginVerifiedWork(f)
    const file = { filePath: "/project/report.md", attachmentPath: "/retained/report.md", name: "report.md", size: 8 }
    f.store.recordWorkResultEvidence(f.task.id, { finalMessageId: "final", callId: "file", files: [file] })
    f.store.acceptCommand(f.task.id, { id: "check", threadId: f.work.threadId, command: "check", cwd: "/tmp", startedAt: 1 })
    const held = f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "held", message: "Separate queued input" })
    const took = f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id,
      expectedVersion: f.store.getWork(f.bot.id, f.work.id).version, action: "take", operationId: "take" })
    expect(took.userControl).toMatchObject({ settling: true, heldInputs: 1 })
    if (stop) f.store.stopWorkDispatch(f.bot.id, f.work.id)
    f.store.settle(f.task.id, "completed", null, "Original completed work")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(0)
    f.store.settleCommand({ id: "check", threadId: f.work.threadId, exitCode: 0, output: "Checked", cancelled: false, truncated: false })
    const receipt = f.store.recentTasks().find(task => task.origin.kind === "notification")!
    settle(f.store, receipt, "completed", BOT_ROUTINE_SILENT)
    f.store.flushReplies()
    if (stop) {
      expect(notices(f.store)).toHaveLength(0)
      return
    }
    expect(f.store.getTask(held.id).state).toBe("queued")
    expect(notices(f.store)).toHaveLength(0)
    expect(f.store.finishWorkControlHandoffs(new Set())).toBe(true)
    f.store.flushReplies()
    const [publication] = notices(f.store)
    expect(publication.origin).toMatchObject({ review: { phase: "publish" } })
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject({
      executionTaskId: receipt.id, kind: "reported",
      summary: expect.stringMatching(/原任务返回的结果[\s\S]*Original completed work/),
      attachments: []
    })
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
    f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id,
      expectedVersion: f.store.getWork(f.bot.id, f.work.id).version, action: "return",
      operationId: "return-after-report", confirmedTaskIds: [held.id] })
    const reopened = new BotStore(f.db)
    expect(reopened.getWork(f.bot.id, f.work.id).resultConclusion?.kind).toBe("reported")
    expect(reopened.getTask(held.id).state).toBe("queued")
    expect(resolveBotWorkStatus(reopened.getWork(f.bot.id, f.work.id)).label).toBe("进行中 · 排队中")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(1)
  })

  it("allows only reporting from a running result turn after takeover and settles interruption", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original result")
    const review = privateReview(f.store)
    f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id,
      expectedVersion: f.store.getWork(f.bot.id, f.work.id).version, action: "take", operationId: "take-review" })
    expect(f.store.finishWorkControlHandoffs(new Set([review.threadId]))).toBe(true)
    expect(f.store.getWorkResultReview(review.id)?.remainingRepairs).toBe(0)
    expect(() => f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Late decision", instruction: "Should not run", evidenceIds: []
    }, [], [], undefined, undefined, true)).toThrow("不能自动执行补修")
    f.store.settle(review.id, "cancelled", null)
    f.store.flushReplies()
    expect(notices(f.store).filter(task => task.state === "queued").map(task => task.origin))
      .toEqual([expect.objectContaining({ review: { requestTaskId: f.task.id, phase: "publish" } })])
    const publication = notices(f.store).find(task => task.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)?.kind).toBe("interrupted")
    f.store.settle(publication.id, "completed", null)
    f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id,
      expectedVersion: f.store.getWork(f.bot.id, f.work.id).version, action: "return",
      operationId: "return-report", confirmedTaskIds: [] })
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "resume-report", message: "Continue handling the result" })
    f.store.transition(user.id, "running")
    f.store.recordPreparedInput(user.id, user.message)
    const source = { taskId: user.id, callId: "resume-report", key: "resume-report" }
    expect(f.store.changeWork(f.bot.id, f.work.id, f.store.getWork(f.bot.id, f.work.id).version,
      source.callId, "continue", source).resultReviewState).toBe("waiting")
    f.store.settle(user.id, "completed", null)
    const resumed = privateReview(f.store)
    expect(f.store.getWorkResultReview(resumed.id)?.remainingRepairs).toBe(0)
    expect(f.store.commitWorkResultReview(resumed.id, null, [], [], undefined,
      { messageId: "resumed-report", finalText: "Original result" })).toMatchObject({ state: "publish",
        publication: { kind: "reported", responseMessageId: "resumed-report" } })
    expect(f.store.getTask(f.task.id).state).toBe("completed")
  })

  it("keeps a failed original execution blocked when handing control to the user", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id,
      expectedVersion: f.store.getWork(f.bot.id, f.work.id).version, action: "take", operationId: "take-failed" })
    f.store.settle(f.task.id, "failed", "Execution failed", "Partial result")
    f.store.finishWorkControlHandoffs(new Set())
    f.store.flushReplies()
    const publication = notices(f.store).find(task => task.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject({
      kind: "blocked", summary: expect.stringContaining("Partial result")
    })
  })

  it.each([false, true])("holds the accepted repair through take and return, honoring exact cancellation (%s)", cancelled => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    const repair = f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Check output", instruction: "Inspect the original report", evidenceIds: []
    })
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(review.id, "completed", null)
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "new-main", message: "Wait" })
    f.store.transition(user.id, "running")
    expect(f.store.nextQueued([user.threadId])).toBeNull()
    expect(() => f.store.transition(repair.task.id, "running")).toThrow("自动补修资格")
    const took = f.store.changeWorkControl({
      botId: f.bot.id, workId: f.work.id, expectedVersion: f.store.getWork(f.bot.id, f.work.id).version,
      action: "take", operationId: "take-review"
    })
    expect(took.userControl?.heldInputs).toBe(1)
    f.store.flushReplies()
    expect(f.store.getTask(repair.task.id).state).toBe("queued")
    expect(f.store.finishWorkControlHandoffs(new Set())).toBe(true)
    expect(f.store.getWork(f.bot.id, f.work.id).userControl?.settling).toBe(false)
    const manual = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "manual-status", message: "What is the current status?" })
    f.store.transition(manual.id, "running")
    f.store.beginInputPreparation(manual.id)
    const giveBack = () => f.store.changeWorkControl({
      botId: f.bot.id, workId: f.work.id, expectedVersion: f.store.getWork(f.bot.id, f.work.id).version,
      action: "return", operationId: "return-review", confirmedTaskIds: cancelled ? [] : [repair.task.id]
    })
    expect(giveBack).toThrow("请等当前回复处理完")
    f.store.recordPreparedInput(manual.id, manual.message)
    expect(f.store.armWorkResultReview(manual.id, "incarnation")).toBe(false)
    f.store.settle(manual.id, "cancelled", null)
    expect(f.store.workControlPending(f.bot.id, f.work.id).items.map(item => item.taskId)).toEqual([repair.task.id])
    if (cancelled) f.store.transition(repair.task.id, "cancelled")
    giveBack()
    f.store.settle(user.id, "completed", null)
    f.store.flushReplies()
    expect(f.store.getTask(repair.task.id).state).toBe(cancelled ? "cancelled" : "queued")
    expect(f.store.canDispatchWorkResultRepair(repair.task.id)).toBe(!cancelled)
  })

  it("returns a claimed repair to its original queue if a newer user arrives before preparation", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    const committed = f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Check output", instruction: "Inspect the original report", evidenceIds: []
    })
    if (committed.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(review.id, "completed", null)
    expect(f.store.canDispatchWorkResultRepair(committed.task.id, "wrong")).toBe(false)
    f.store.transition(committed.task.id, "running")
    const newer = f.store.enqueue({ botId: f.bot.id, requestId: "new-main-after-claim", message: "Progress?" })
    f.store.settle(committed.task.id, "superseded", null)
    expect(f.store.getTask(committed.task.id).state).toBe("queued")
    settle(f.store, newer)
    expect(f.store.nextQueued([])?.id).toBe(committed.task.id)
    expect(f.store.canDispatchWorkResultRepair(committed.task.id, "incarnation")).toBe(true)
  })

  it("withdraws a held repair and replays its receipt without retiring a newer review", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    const committed = f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Check output", instruction: "Inspect the original report", evidenceIds: []
    })
    if (committed.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(review.id, "completed", null)
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "withdraw", message: "Stop automatic repair" })
    f.store.transition(user.id, "running")
    f.store.recordPreparedInput(user.id, user.message)
    const take = f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id,
      expectedVersion: f.store.getWork(f.bot.id, f.work.id).version, action: "take", operationId: "take" })
    const pause = { taskId: user.id, callId: "pause", key: "pause" }
    const receipt = f.store.requestWorkReviewPause(pause, f.work.id, take.version)
    expect(receipt.reviewPaused).toBe(true)
    expect(f.store.getTask(committed.task.id).state).toBe("cancelled")
    expect(f.store.getWork(f.bot.id, f.work.id).userControl).toBeDefined()
    f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id,
      expectedVersion: receipt.version, action: "return", operationId: "return" })
    const next = f.store.sendWork({ taskId: user.id, callId: "execute", key: "execute" }, f.work.id, "Revise with the new plan")
    f.store.transition(next.id, "running")
    f.store.recordPreparedInput(next.id, next.message)
    expect(f.store.armWorkResultReview(next.id, "incarnation")).toBe(true)
    expect(f.store.requestWorkReviewPause({ ...pause, callId: "retry" }, f.work.id, take.version)).toEqual(receipt)
    f.store.settle(user.id, "completed", null)
    f.store.settle(next.id, "completed", null, "New plan result")
    expect(f.store.getWorkResultReview(privateReview(f.store).id)?.executionTaskId).toBe(next.id)
  })

  it.each([false, true])("preserves the owed result when pausing a claimed repair (prepared=%s)", prepared => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    const repair = f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Check output", instruction: "Inspect the original report", evidenceIds: []
    })
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(review.id, "completed", null)
    f.store.transition(repair.task.id, "running")
    f.store.beginInputPreparation(repair.task.id)
    if (prepared) f.store.recordPreparedInput(repair.task.id, repair.task.message)

    const user = f.store.enqueue({ botId: f.bot.id, requestId: "pause", message: "Stop automatic checking" })
    f.store.transition(user.id, "running")
    expect(f.store.controlWorkResultReview(user.id, f.work.id, "pause")).toBe(true)
    expect(f.store.getTask(repair.task.id).state).toBe("running")
    expect(f.store.canDispatchWorkResultRepair(repair.task.id)).toBe(false)
    f.store.settle(user.id, "completed", null)
    f.store.flushReplies()
    expect(f.store.nextQueued([])).toBeNull()
    f.store.settle(repair.task.id, prepared ? "completed" : "superseded", null, prepared ? "Prepared repair outcome" : undefined)
    f.store.flushReplies()
    const publication = f.store.nextQueued([])!
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject({
      executionTaskId: prepared ? repair.task.id : f.task.id,
      summary: expect.stringContaining(prepared ? "Prepared repair outcome" : "Original outcome")
    })
  })

  it.each([false, true])("holds a claimed repair before preparation across takeover (%s restart)", restart => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original outcome")
    const review = privateReview(f.store)
    const repair = f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Check output", instruction: "Inspect the original report", evidenceIds: []
    })
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(review.id, "completed", null)
    f.store.transition(repair.task.id, "running")
    f.store.changeWorkControl({
      botId: f.bot.id, workId: f.work.id, expectedVersion: f.store.getWork(f.bot.id, f.work.id).version,
      action: "stop_and_take", operationId: "take-claimed-repair"
    })
    expect(f.store.workControlStops()[0]?.taskIds).not.toContain(repair.task.id)
    const store = restart ? new BotStore(f.db) : f.store
    if (restart) store.recover()
    else store.settle(repair.task.id, "superseded", null)
    store.finishWorkControlHandoffs(new Set())
    const held = store.getWork(f.bot.id, f.work.id)
    expect(held.userControl).toMatchObject({ settling: false, heldInputs: 1 })
    expect(store.getTask(repair.task.id).state).toBe("queued")
    expect(store.nextQueued([])).toBeNull()
    store.changeWorkControl({
      botId: f.bot.id, workId: f.work.id, expectedVersion: held.version,
      action: "return", operationId: "return-claimed-repair", confirmedTaskIds: [repair.task.id]
    })
    expect(store.nextQueued([])?.id).toBe(repair.task.id)
  })

  it("records an interrupted review once, without re-running the original or pretending the outcome was verified", () => {
    const f = fixture()
    beginVerifiedWork(f)
    const file = { filePath: "/work/report.md", attachmentPath: "/retained/report.md", name: "report.md", size: 10 }
    f.store.recordWorkResultEvidence(f.task.id, { callId: "retained-file", files: [file] })
    f.store.settle(f.task.id, "completed", null, "Original output")
    const review = privateReview(f.store)
    const reopened = new BotStore(f.db)
    reopened.recover()
    reopened.flushReplies()
    reopened.recover()
    reopened.flushReplies()
    expect(reopened.getTask(review.id).state).toBe("interrupted")
    expect(reopened.getTask(f.task.id).state).toBe("completed")
    const publication = notices(reopened).find(task => task.state === "queued")!
    reopened.transition(publication.id, "running")
    expect(reopened.getWorkResultPublication(publication.id)).toMatchObject({
      kind: "interrupted", executionTaskId: f.task.id,
      summary: "结果回传中断，已有执行记录和附件仍保留在原任务中。可以查看原任务，或在本对话说「继续处理结果」。",
      attachments: []
    })
    // Without the Host final callback receipt, do not guess a transcript final
    // or turn a partially persisted report into a successful completion.
    expect(reopened.getWorkResultPublication(publication.id)?.responseMessageId).toBeUndefined()
    expect(notices(reopened).filter(task => task.state === "queued" || task.state === "running")).toHaveLength(1)
    expect(reopened.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    reopened.settle(publication.id, "completed", null)
    reopened.recover()
    reopened.flushReplies()
    expect(notices(reopened).filter(task => task.state === "queued" || task.state === "running")).toHaveLength(0)
  })

  it("resumes an interrupted result through the original desktop Continue receipt with its remaining budget", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original output")
    const firstReview = privateReview(f.store)
    const firstDecision = f.store.commitWorkResultReview(firstReview.id, {
      kind: "repair", gap: "Check the original report", instruction: "Verify the report", evidenceIds: []
    })
    if (firstDecision.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(firstReview.id, "completed", null)
    settle(f.store, firstDecision.task, "completed", "Repaired output")
    const interrupted = privateReview(f.store)
    f.store.settle(interrupted.id, "interrupted", null)

    const user = f.store.enqueue({ botId: f.bot.id, requestId: "continue-review", message: "Continue the result check" })
    f.store.transition(user.id, "running")
    f.store.recordPreparedInput(user.id, user.message)
    const before = f.store.getWork(f.bot.id, f.work.id)
    const source = { taskId: user.id, callId: "continue-call", key: "continue-key" }
    const result = f.store.changeWork(f.bot.id, f.work.id, before.version, source.callId, "continue", source)
    expect(result).toMatchObject({ state: "active", resultReviewState: "waiting", version: before.version + 1 })
    expect(f.store.changeWork(f.bot.id, f.work.id, before.version, source.callId, "continue", source)).toEqual(result)
    f.store.flushReplies()
    expect(notices(f.store).filter(item => item.state === "queued" && item.origin.kind === "work_result" &&
      item.origin.review?.phase === "review")).toHaveLength(0)
    f.store.settle(user.id, "completed", null)
    const resumed = privateReview(f.store)
    expect(f.store.getWorkResultReview(resumed.id)).toMatchObject({
      executionTaskId: firstDecision.task.id, requestTaskId: f.task.id, remainingRepairs: 1
    })
    f.store.settle(resumed.id, "interrupted", null)
    const staleUser = f.store.enqueue({ botId: f.bot.id, requestId: "continue-stale", message: "Continue" })
    f.store.transition(staleUser.id, "running")
    f.store.recordPreparedInput(staleUser.id, staleUser.message)
    expect(() => f.store.changeWork(f.bot.id, f.work.id, before.version, "stale", "continue",
      { taskId: staleUser.id, callId: "stale", key: "new-key" })).toThrow("工作状态已变化")
    expect(f.store.getWork(f.bot.id, f.work.id).resultReviewState).toBe("interrupted")
    expect(f.store.getTask(f.task.id).state).toBe("completed")
  })

  it("retains the original background evidence across unrelated command retention and review resumption", () => {
    const f = fixture()
    const { store, work, task, bot } = f
    beginVerifiedWork(f)
    store.acceptCommand(task.id, { id: "original-check", threadId: work.threadId, command: "check", cwd: "/tmp", startedAt: 1 })
    store.settle(task.id, "completed", null, "Validation pending")
    store.settleCommand({ id: "original-check", threadId: work.threadId, exitCode: 7,
      output: "Original assertion failed", cancelled: false, truncated: false })
    const receipt = store.recentTasks().find(item => item.origin.kind === "notification")!
    settle(store, receipt, "completed", "Check failed")
    const review = privateReview(store)
    const commands = store.getWorkResultReview(review.id)!.commands
    expect(commands).toMatchObject([{ id: "original-check", result: { exitCode: 7 } }])
    store.settle(review.id, "interrupted", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)

    const unrelated = store.enqueue({ botId: bot.id, requestId: "other-requests", message: "Separate work" })
    store.transition(unrelated.id, "running")
    for (let i = 0; i < 201; i++) {
      const id = `separate-check-${i}`
      store.acceptCommand(unrelated.id, { id, threadId: bot.threadId, command: "other", cwd: "/tmp", startedAt: i + 1,
        notifyOnComplete: false })
      store.settleCommand({ id, threadId: bot.threadId, exitCode: 0, output: "OK", cancelled: false, truncated: false })
    }
    store.settle(unrelated.id, "completed", null)
    const user = store.enqueue({ botId: bot.id, requestId: "resume-original", message: "Continue checking" })
    store.transition(user.id, "running")
    store.recordPreparedInput(user.id, user.message)
    const source = { taskId: user.id, callId: "resume-original", key: "resume-original" }
    store.changeWork(bot.id, work.id, store.getWork(bot.id, work.id).version, source.callId, "continue", source)
    store.settle(user.id, "completed", null)
    expect(store.getWorkResultReview(privateReview(store).id)?.commands).toEqual(commands)
  })

  it("retains current command receipts when older checks finish after the amended work", () => {
    const f = fixture()
    const { store, work, task, bot } = f
    beginVerifiedWork(f)
    const start = (id: string) => store.acceptCommand(task.id, {
      id, threadId: work.threadId, command: "check", cwd: "/tmp", startedAt: 1
    })
    const complete = (id: string) => {
      store.settleCommand({ id, threadId: work.threadId, exitCode: 0, output: id, cancelled: false, truncated: false })
    }
    const settleCallback = (id: string) => {
      const callback = store.recentTasks().find(item => item.origin.kind === "notification" && item.origin.key === id)!
      settle(store, callback, "completed", BOT_ROUTINE_SILENT)
    }
    const oldIds = Array.from({ length: 7 }, (_, i) => `old-check-${i}`)
    oldIds.forEach(start)
    const input = store.enqueue({ botId: bot.id, workId: work.id, requestId: "corrected", message: "Use the new checks" })
    store.recordPreparedInput(input.id, input.message)
    expect(store.injectIntoRun(input.id, task.id)).toBe(true)
    start("new-first")
    complete("new-first")
    start("new-second")
    complete("new-second")
    store.settleRun(task.id, [input.id], "completed", null, "New report")
    settleCallback("new-first")
    settleCallback("new-second")
    for (const id of oldIds) {
      complete(id)
      settleCallback(id)
    }

    const other = store.enqueue({ botId: bot.id, requestId: "other-commands", message: "Separate work" })
    store.transition(other.id, "running")
    for (let i = 0; i < 201; i++) {
      const id = `separate-check-${i}`
      store.acceptCommand(other.id, { id, threadId: bot.threadId, command: "other", cwd: "/tmp", startedAt: i + 1,
        notifyOnComplete: false })
      store.settleCommand({ id, threadId: bot.threadId, exitCode: 0, output: "OK", cancelled: false, truncated: false })
    }
    store.settle(other.id, "completed", null)
    expect(store.getWorkResultReview(privateReview(store).id)?.commands.map(item => item.id))
      .toEqual(["new-second", "new-first"])
  })

  it.each([false, true])("keeps approved injected input across historical cleanup and resume (rewritten: %s)", rewritten => {
    const f = fixture()
    const { store, work, task, bot } = f
    beginVerifiedWork(f)
    const input = store.enqueue({ botId: bot.id, workId: work.id, requestId: "amended-input", message: "Use Q2 with customer details" })
    const approved = rewritten ? "Use Q2 excluding customer details" : input.message
    store.recordPreparedInput(input.id, approved)
    expect(store.injectIntoRun(input.id, task.id)).toBe(true)
    store.settleRun(task.id, [input.id], "completed", null, "Report ready")
    const earlier = privateReview(store)
    store.settle(earlier.id, "interrupted", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    f.advanceClock(31 * 24 * 60 * 60 * 1000)
    const reopened = new BotStore(f.db, () => 31 * 24 * 60 * 60 * 1000 + 9_000)
    reopened.recover()
    for (let index = 0; index < 105; index++) {
      const other = reopened.enqueue({ botId: bot.id, requestId: `ordinary-${index}`, message: "Separate request" })
      settle(reopened, other)
    }
    reopened.pruneTaskHistory()
    const user = reopened.enqueue({ botId: bot.id, requestId: "resume-report", message: "Continue checking the report" })
    reopened.transition(user.id, "running")
    reopened.recordPreparedInput(user.id, user.message)
    expect(reopened.controlWorkResultReview(user.id, work.id, "resume")).toBe(true)
    reopened.settle(user.id, "completed", null)
    expect(reopened.getWorkResultReview(privateReview(reopened).id)).toMatchObject({
      requests: [{ id: task.id, text: "Approved execution scope" }, { id: input.id, text: approved }],
      executionSupplementRequestIds: [input.requestId]
    })
  })

  it("continues checking an unknown execution using its approved input and retained result", () => {
    const f = fixture()
    const { store, bot, work, task } = f
    beginVerifiedWork(f)
    const file = { filePath: "/project/report.md", attachmentPath: "/retained/report.md",
      name: "report.md", size: 8 }
    store.recordWorkResultEvidence(task.id, { finalMessageId: "saved-result", callId: "deliver", files: [file] })
    store.settle(task.id, "outcome_unknown", "Completion could not be confirmed")
    store.flushReplies()
    const interruption = notices(store).find(item => item.state === "queued")!
    store.transition(interruption.id, "running")
    expect(store.getWorkResultPublication(interruption.id)).toMatchObject({
      executionTaskId: task.id, kind: "interrupted", attachments: []
    })
    expect(store.acknowledgeWorkResultPublication(interruption.id)).toBe(true)
    store.settle(interruption.id, "completed", null)

    const user = store.enqueue({ botId: bot.id, requestId: "continue-unknown",
      message: "Continue checking the retained report without rerunning the task" })
    store.transition(user.id, "running")
    store.recordPreparedInput(user.id, user.message)
    const source = { taskId: user.id, callId: "continue", key: "continue-unknown" }
    const resumed = store.changeWork(bot.id, work.id, store.getWork(bot.id, work.id).version,
      source.callId, "continue", source)
    expect(resumed).toMatchObject({ executionState: "outcome_unknown", resultReviewState: "waiting" })
    store.settle(user.id, "completed", null)

    const review = privateReview(store)
    expect(store.getWorkResultReview(review.id)).toMatchObject({
      requestTaskId: task.id, executionTaskId: task.id,
      requests: [{ id: task.id, text: "Approved execution scope" }],
      outcome: { state: "outcome_unknown", finalMessageId: "saved-result" },
      evidence: [{ taskId: task.id, finalMessageId: "saved-result", deliveries: [{ callId: "deliver", file }] }]
    })
    expect(() => store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Verify report", instruction: "Run the original task again", evidenceIds: []
    })).toThrow("本次结果不能继续自动补修")
    expect(store.commitWorkResultReview(review.id, { ...ready, attachments: ["a".repeat(64)] },
      [{ sourceTaskId: task.id, callId: "deliver", fileIndex: 0 }]).state).toBe("publish")
    store.settle(review.id, "completed", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    expect(publication.requestId).toMatch(/-final$/)
    store.transition(publication.id, "running")
    expect(store.getWorkResultPublication(publication.id)).toMatchObject({
      executionTaskId: task.id, kind: "ready", attachments: [{ file }]
    })
    expect(store.getWork(bot.id, work.id).resultConclusion).toBeUndefined()
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    store.settle(publication.id, "completed", null)
    expect(store.getWork(bot.id, work.id)).toMatchObject({
      executionState: "outcome_unknown", resultConclusion: { kind: "ready", summary: ready.summary }
    })
    expect(store.recentTasks().filter(item => item.workId === work.id).map(item => [item.id, item.state]))
      .toEqual([[task.id, "outcome_unknown"]])
  })

  it.each(["unprepared", "cancelled", "stopped", "wrong-source"] as const)(
    "does not revive verification with this prerequisite: %s", (prerequisite) => {
      const f = fixture()
      const { store, bot, work, task } = f
      if (prerequisite === "unprepared") {
        store.transition(task.id, "running")
        store.beginInputPreparation(task.id)
        expect(store.armWorkResultReview(task.id, "incarnation")).toBe(false)
      } else beginVerifiedWork(f)
      const state = prerequisite === "cancelled" ? "cancelled" : "outcome_unknown"
      store.settle(task.id, state, null)
      if (prerequisite === "stopped") store.stopWorkDispatch(bot.id, work.id)

      const sender = prerequisite === "wrong-source"
        ? store.create({ name: "Other", instructions: "", color: "#234567", modelRef: null }) : bot
      const user = store.enqueue({ botId: sender.id, requestId: "continue-ineligible", message: "Continue the result check" })
      store.transition(user.id, "running")
      store.recordPreparedInput(user.id, user.message)
      const source = { taskId: user.id, callId: "continue", key: "continue-ineligible" }
      const version = store.getWork(bot.id, work.id).version
      const resume = () => store.changeWork(bot.id, work.id, version, source.callId, "continue", source)
      if (prerequisite === "wrong-source") expect(resume).toThrow("工作不属于当前 Bot")
      else expect(resume().resultReviewState).toBeUndefined()
      store.settle(user.id, "completed", null)
      store.flushReplies()
      expect(notices(store).filter(item => item.origin.kind === "work_result" && item.origin.review?.phase === "review"))
        .toEqual([])
      expect(store.getTask(task.id).state).toBe(state)
    }
  )

  it("keeps unprepared or stopped Continue on the original lifecycle path without reviving verification", () => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.settle(f.task.id, "completed", null, "Original output")
    f.store.settle(privateReview(f.store).id, "interrupted", null)
    const user = f.store.enqueue({ botId: f.bot.id, requestId: "unprepared-continue", message: "Continue" })
    f.store.transition(user.id, "running")
    let current = f.store.getWork(f.bot.id, f.work.id)
    expect(f.store.changeWork(f.bot.id, f.work.id, current.version, "unprepared", "continue",
      { taskId: user.id, callId: "unprepared", key: "unprepared" }).resultReviewState).toBe("interrupted")
    f.store.recordPreparedInput(user.id, user.message)
    current = f.store.stopWorkDispatch(f.bot.id, f.work.id)
    const continued = f.store.changeWork(f.bot.id, f.work.id, current.version, "stopped", "continue",
      { taskId: user.id, callId: "stopped", key: "stopped" })
    expect(continued.state).toBe("active")
    expect(continued.dispatchStopped).toBeUndefined()
    expect(continued.resultReviewState).toBeUndefined()
  })

  it("preserves the earlier formal snapshot when a later repair is rejected by its input hook", () => {
    const f = fixture()
    beginVerifiedWork(f)
    const file = { filePath: "/project/report.xlsx", attachmentPath: "/retained/version-1/report.xlsx",
      name: "report.xlsx", size: 200 }
    f.store.recordWorkResultEvidence(f.task.id, {
      callId: "formal-report", assistantMessageId: "report-message", files: [file]
    })
    f.store.settle(f.task.id, "completed", null, "Draft retained; validation still needed.")
    const review = privateReview(f.store)
    const repair = f.store.commitWorkResultReview(review.id, {
      kind: "repair", gap: "Missing agreed validation", instruction: "Run the agreed validation", evidenceIds: []
    })
    expect(repair.state).toBe("repair")
    if (repair.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(review.id, "completed", null)
    f.store.transition(repair.task.id, "running")
    f.store.beginInputPreparation(repair.task.id)
    f.store.settle(repair.task.id, "failed", "PRIVATE_HOOK_DIAGNOSTIC", undefined, undefined, false,
      { outcome: "error", code: "prompt_blocked" })
    f.store.flushReplies()
    const publicationTask = notices(f.store).find(task =>
      task.origin.kind === "work_result" && task.origin.review?.phase === "publish")!
    f.store.transition(publicationTask.id, "running")
    const publication = f.store.getWorkResultPublication(publicationTask.id)!
    expect(publication.kind).toBe("blocked")
    expect(publication.attachments).toEqual([])
    expect(JSON.stringify(publication)).not.toContain("PRIVATE_HOOK_DIAGNOSTIC")
    expect(f.store.acknowledgeWorkResultPublication(publicationTask.id)).toBe(true)
    f.store.settle(publicationTask.id, "completed", null)
    f.store.flushReplies()
    expect(notices(f.store).filter(task => task.state === "queued")).toHaveLength(0)
  })

  it.each([
    { input: "original", callbacks: [] },
    { input: "repair", callbacks: [] },
    { input: "new-input", callbacks: [] },
    { input: "repair", callbacks: ["visible"] },
    { input: "new-input", callbacks: ["visible"] },
    { input: "original", callbacks: ["visible", "visible"] },
    { input: "original", callbacks: ["visible", "failed"] },
    { input: "repair", callbacks: ["visible", "visible"] },
    { input: "repair", callbacks: ["visible", "silent"] },
  ])("anchors carried answers to the actual $input and callbacks $callbacks", ({ input, callbacks }) => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.recordWorkResultEvidence(f.task.id, { finalMessageId: "first-final" })
    let launcher = f.task
    if (input !== "original") {
      f.store.settle(f.task.id, "completed", null, "First result")
      if (input === "repair") {
        const review = privateReview(f.store)
        const repair = f.store.commitWorkResultReview(review.id, {
          kind: "repair", gap: "Missing check", instruction: "Finish the agreed check", evidenceIds: []
        })
        if (repair.state !== "repair") throw new Error("Expected a repair")
        f.store.settle(review.id, "completed", null)
        launcher = repair.task
      } else launcher = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
        requestId: "new-approved-request", message: "Use the new format" })
      f.store.transition(launcher.id, "running")
      f.store.recordPreparedInput(launcher.id, launcher.message)
      if (input === "new-input") expect(f.store.armWorkResultReview(launcher.id, "incarnation")).toBe(true)
      f.store.recordWorkResultEvidence(launcher.id, { finalMessageId: "next-final" })
    }
    const supplement = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "injected-supplement", message: "Keep the selected format" })
    f.store.recordPreparedInput(supplement.id, supplement.message)
    expect(f.store.injectIntoRun(supplement.id, launcher.id)).toBe(true)
    f.store.acceptCommand(launcher.id, { id: "answer-check", threadId: f.work.threadId,
      command: "check", cwd: "/tmp", startedAt: 1 })
    f.store.settleRun(launcher.id, [supplement.id], "completed", null, "Check started")
    f.store.settleCommand({ id: "answer-check", threadId: f.work.threadId, exitCode: 0,
      output: "Passed", cancelled: false, truncated: false })
    const visibleCallbacks: Array<{ taskId: string; requestId: string; finalMessageId: string; supplementRequestIds: string[] }> = []
    let commandId = "answer-check"
    let commandSourceId = launcher.id
    const callbackFor = (key: string) => {
      const callback = f.store.recentTasks().find(item =>
        item.origin.kind === "notification" && item.origin.key === key)!
      expect(callback.origin).toMatchObject({
        // Command profile continuations keep the original user as the
        // command owner. Repairs keep the actual callback launcher.
        sourceTaskId: input === "repair" ? commandSourceId : launcher.id,
        commandReviewSource: { requestTaskId: f.task.id, executionTaskId: launcher.id }
      })
      return callback
    }
    for (const [index, ending] of callbacks.entries()) {
      const callback = callbackFor(commandId)
      const finalMessageId = `callback-final-${index}`
      f.store.transition(callback.id, "running")
      if (ending !== "silent") {
        f.store.recordWorkResultEvidence(callback.id, { finalMessageId })
        visibleCallbacks.push({ taskId: callback.id, requestId: callback.requestId,
          finalMessageId, supplementRequestIds: [] })
      }
      commandId = `answer-check-${index}`
      commandSourceId = callback.id
      f.store.acceptCommand(callback.id, { id: commandId, threadId: f.work.threadId,
        command: "check-again", cwd: "/tmp", startedAt: index + 2 })
      f.store.settle(callback.id, ending === "failed" ? "failed" : "completed",
        ending === "failed" ? "Failed after recording the result" : null,
        ending === "silent" ? BOT_ROUTINE_SILENT : "Check started")
      f.store.settleCommand({ id: commandId, threadId: f.work.threadId, exitCode: 0,
        output: "Passed", cancelled: false, truncated: false })
    }
    const terminal = callbackFor(commandId)
    settle(f.store, terminal, "completed", BOT_ROUTINE_SILENT)
    const context = f.store.getWorkResultReview(privateReview(f.store).id)!
    expect(context.previousProcesses).toEqual([
      ...(input === "repair" ? [{ taskId: f.task.id, requestId: f.task.requestId,
        finalMessageId: "first-final", supplementRequestIds: [] }] : []),
      { taskId: launcher.id, requestId: launcher.requestId,
        finalMessageId: input === "original" ? "first-final" : "next-final",
        supplementRequestIds: [supplement.requestId] },
      ...visibleCallbacks.slice(input === "repair" ? -1 : -2)
    ])
    expect(context.executionTaskId).toBe(terminal.id)
    expect(context.executionSupplementRequestIds).toEqual([])
  })

  it.each([false, true])("retains same-work peer return answers until newer accepted input (corrected=%s)", (corrected) => {
    const f = fixture()
    const { store, work } = f
    const peer = store.create({ name: "Reviewer", instructions: "", color: "#123456", modelRef: null })
    beginVerifiedWork(f)
    store.recordWorkResultEvidence(f.task.id, { finalMessageId: "input-final" })
    const delegated = store.delegate(f.task.id, peer.id, "Review the input", "review-input")
    store.settle(f.task.id, "completed", null, "Waiting for review")
    settle(store, delegated, "completed", "Two export scopes are available")
    store.flushReplies()
    const integration = store.recentTasks().find(task => task.workId === work.id && task.origin.kind === "bot")!
    store.transition(integration.id, "running")
    store.transition(integration.id, "waiting_user")
    store.transition(integration.id, "running")
    store.recordWorkResultEvidence(integration.id, { finalMessageId: "integration-final" })
    store.acceptCommand(integration.id, { id: "peer-check", threadId: work.threadId,
      command: "check", cwd: "/tmp", startedAt: 1 })
    store.settle(integration.id, "completed", null, "Validation is running")
    store.settleCommand({ id: "peer-check", threadId: work.threadId, exitCode: 0,
      output: "Passed", cancelled: false, truncated: false })
    const callback = store.recentTasks().find(task =>
      task.origin.kind === "notification" && task.origin.key === "peer-check")!
    store.transition(callback.id, "running")
    store.recordWorkResultEvidence(callback.id, { finalMessageId: "check-final" })
    store.settle(callback.id, "completed", null, "Validation passed")
    if (corrected) {
      const input = store.enqueue({ botId: f.bot.id, workId: work.id,
        requestId: "revised-export", message: "Use the revised scope instead" })
      store.transition(input.id, "running")
      store.recordPreparedInput(input.id, input.message)
      expect(store.armWorkResultReview(input.id, "incarnation")).toBe(true)
      store.recordWorkResultEvidence(input.id, { finalMessageId: "revised-final" })
      store.settle(input.id, "completed", null, "Revised result")
    }
    const context = store.getWorkResultReview(privateReview(store).id)!
    expect(context.previousProcesses.map(page => page.taskId)).toEqual(corrected ? [] : [f.task.id, integration.id])
    const page = context.previousProcesses.find(page => page.taskId === integration.id)
    if (page) {
      const messages: Message[] = [
        { id: integration.requestId, role: "user", content: "Peer review received", created_at: new Date(1) },
        { id: "question", role: "assistant", content: "", created_at: new Date(2), tool_calls: [{
          id: "scope", name: "request_user_input", args: { questions: [{ id: "scope", question: "Which scope?",
            options: [{ label: "Posted only", description: "Exclude pending invoices" }] }] }
        }] },
        { id: "answer", role: "tool", name: "request_user_input", tool_call_id: "scope", created_at: new Date(3),
          content: JSON.stringify({ status: "submitted", requestId: "peer-scope-request", answers: { scope: {
            type: "option", questionId: "scope", optionIndex: 0, label: "Posted only", description: "Exclude pending invoices"
          } } }) },
        { id: "integration-final", role: "assistant", content: "Validation is running", created_at: new Date(4) }
      ]
      const process = projectWorkResultProcess({ messages, hasMore: false, total: messages.length,
        beforeOrdinal: null, beforeMessageId: null, truncatedMessageIds: [] },
        { ...page, earlierExecutions: true }, true)
      expect(process.steps[0]?.tools?.[0]?.interaction?.answers).toEqual([
        { question: "Which scope?", answer: "Posted only · Exclude pending invoices" }
      ])
    }
  })

  it.each([false, true])("retains submitted-choice pages across both permitted repairs (callback=%s)", (withCallback) => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.recordWorkResultEvidence(f.task.id, { finalMessageId: "input-final" })
    f.store.settle(f.task.id, "completed", null, "Initial output")
    const repairs: BotTask[] = []
    for (let index = 0; index < 2; index++) {
      const review = privateReview(f.store)
      const result = f.store.commitWorkResultReview(review.id, {
        kind: "repair", gap: `Missing check ${index}`, instruction: "Complete the agreed check", evidenceIds: []
      })
      if (result.state !== "repair") throw new Error("Expected a repair")
      f.store.settle(review.id, "completed", null)
      const task = result.task
      repairs.push(task)
      f.store.transition(task.id, "running")
      f.store.recordPreparedInput(task.id, task.message)
      f.store.recordWorkResultEvidence(task.id, { finalMessageId: `repair-${index}-final` })
      if (index === 1 && withCallback) f.store.acceptCommand(task.id, {
        id: "repair-check", threadId: f.work.threadId, command: "check", cwd: "/tmp", startedAt: 1
      })
      f.store.settle(task.id, "completed", null, "Check recorded")
    }
    if (withCallback) {
      f.store.settleCommand({ id: "repair-check", threadId: f.work.threadId, exitCode: 0,
        output: "Passed", cancelled: false, truncated: false })
      const callback = f.store.recentTasks().find(task =>
        task.origin.kind === "notification" && task.origin.key === "repair-check")!
      settle(f.store, callback, "completed", "Final check complete")
    }
    const context = f.store.getWorkResultReview(privateReview(f.store).id)!
    expect(context.remainingRepairs).toBe(0)
    expect(context.previousProcesses.map(page => page.finalMessageId)).toEqual([
      "input-final", "repair-0-final", ...(withCallback ? ["repair-1-final"] : [])
    ])
    expect(context.previousProcesses.map(page => page.taskId)).toEqual([
      f.task.id, repairs[0].id, ...(withCallback ? [repairs[1].id] : [])
    ])
  })

  it.each([
    { afterRepairCallback: false, corrected: false },
    { afterRepairCallback: true, corrected: false },
    { afterRepairCallback: true, corrected: true }
  ])("bounds pre-repair command answers after repair (callback=$afterRepairCallback, corrected=$corrected)", ({
    afterRepairCallback, corrected
  }) => {
    const f = fixture()
    beginVerifiedWork(f)
    f.store.recordWorkResultEvidence(f.task.id, { finalMessageId: "input-final" })
    const callback = (source: BotTask, id: string, consumed: string[] = []) => {
      f.store.acceptCommand(source.id, { id, threadId: f.work.threadId, command: "check", cwd: "/tmp", startedAt: 1 })
      f.store.settleRun(source.id, consumed, "completed", null, "Check started")
      f.store.settleCommand({ id, threadId: f.work.threadId, exitCode: 0,
        output: "Passed", cancelled: false, truncated: false })
      const notification = f.store.recentTasks().find(task =>
        task.origin.kind === "notification" && task.origin.key === id)!
      f.store.transition(notification.id, "running")
      f.store.recordWorkResultEvidence(notification.id, { finalMessageId: `${id}-final` })
      f.store.settle(notification.id, "completed", null, "Result recorded")
      return notification
    }
    const answered = callback(f.task, "before-repair")
    const firstReview = privateReview(f.store)
    const repaired = f.store.commitWorkResultReview(firstReview.id, {
      kind: "repair", gap: "Missing check", instruction: "Finish the agreed check", evidenceIds: []
    })
    if (repaired.state !== "repair") throw new Error("Expected a repair")
    f.store.settle(firstReview.id, "completed", null)
    f.store.transition(repaired.task.id, "running")
    f.store.recordPreparedInput(repaired.task.id, repaired.task.message)
    const consumed: string[] = []
    if (corrected) {
      const newer = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
        requestId: "new-correction", message: "Use the revised format" })
      f.store.recordPreparedInput(newer.id, newer.message)
      expect(f.store.injectIntoRun(newer.id, repaired.task.id)).toBe(true)
      consumed.push(newer.id)
    }
    f.store.recordWorkResultEvidence(repaired.task.id, { finalMessageId: "repair-final" })
    if (afterRepairCallback) callback(repaired.task, "after-repair", consumed)
    else f.store.settleRun(repaired.task.id, consumed, "completed", null, "Finished the check")
    const context = f.store.getWorkResultReview(privateReview(f.store).id)!
    expect(context.previousProcesses.map(item => item.taskId)).toEqual([
      f.task.id, ...(corrected ? [] : [answered.id]), ...(afterRepairCallback ? [repaired.task.id] : [])
    ])
  })

  it.each(["silent", "visible", "stopped"] as const)(
    "settles a finite background command and preserves the visible result source (%s)", (ending) => {
      const f = fixture()
      beginVerifiedWork(f)
      f.store.recordWorkResultEvidence(f.task.id, { finalMessageId: "original-result" })
      f.store.acceptCommand(f.task.id, { id: "command", threadId: f.work.threadId, command: "check", cwd: "/tmp", startedAt: 1 })
      f.store.settle(f.task.id, "completed", null, "The actual work result")
      f.store.flushReplies()
      expect(notices(f.store)).toHaveLength(0)
      f.store.settleCommand({ id: "command", threadId: f.work.threadId, exitCode: 0,
        output: "check passed", cancelled: false, truncated: false })
      const notification = f.store.recentTasks().find(task => task.origin.kind === "notification")!
      expect(notification.origin).toMatchObject({ key: "command" })
      const result = ending === "visible" ? "The check found a new result." : BOT_ROUTINE_SILENT
      f.store.transition(notification.id, "running")
      f.store.recordWorkResultEvidence(notification.id, { finalMessageId: "command-result" })
      f.store.settle(notification.id, "completed", null, result)
      const review = privateReview(f.store)
      expect(f.store.getWorkResultReview(review.id)).toMatchObject({
        executionTaskId: notification.id,
        outcome: { text: ending === "visible" ? result : "The actual work result" },
        remainingRepairs: 2,
        commands: [{ id: "command", sourceTaskId: f.task.id, result: { output: "check passed", exitCode: 0 } }]
      })
      const decision = f.store.commitWorkResultReview(review.id, ready)
      expect(decision).toMatchObject({
        state: "publish",
        publication: {
          requestTaskId: f.task.id,
          executionTaskId: notification.id,
          finalMessageId: ending === "visible" ? "command-result" : "original-result"
        }
      })
      expect(f.store.commitWorkResultReview(review.id, ready)).toEqual(decision)
      f.store.settle(review.id, "completed", null)
      f.store.flushReplies()
      const publication = notices(f.store).find(item => item.state === "queued")!
      if (ending === "stopped") {
        f.store.stopWorkDispatch(f.bot.id, f.work.id)
        expect(f.store.getTask(publication.id).state).toBe("cancelled")
        expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
      } else {
        f.store.transition(publication.id, "running")
        expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
        expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
      }
    }
  )

  it("waits for the peer outbox and integrated work receipt without treating the peer as the human request", () => {
    const f = fixture()
    beginVerifiedWork(f)
    const peer = f.store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null })
    const assignment = f.store.delegate(f.task.id, peer.id, "Review the result", "peer-review")
    f.store.settle(f.task.id, "completed", null, "First result")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(0)
    settle(f.store, assignment, "completed", "Peer evidence is not a new request")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(0)
    const integration = f.store.recentTasks().find(task => task.workId === f.work.id && task.origin.kind === "bot")!
    settle(f.store, integration, "completed", "Integrated evidence")
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)).toMatchObject({
      executionTaskId: integration.id, requests: [{ id: f.task.id, text: "Approved execution scope" }]
    })
  })

  it.each([false, true])("keeps old peer history but uses the current result (delegated after amendment: %s)", current => {
    const f = fixture()
    const { store, task, work, bot } = f
    beginVerifiedWork(f)
    const peer = store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null })
    const input = store.enqueue({ botId: bot.id, workId: work.id, requestId: "corrected", message: "Use the new report" })
    store.recordPreparedInput(input.id, input.message)
    if (current) expect(store.injectIntoRun(input.id, task.id)).toBe(true)
    const assignment = store.delegate(task.id, peer.id, "Review the report", "peer-review")
    if (!current) expect(store.injectIntoRun(input.id, task.id)).toBe(true)
    store.recordWorkResultEvidence(task.id, { finalMessageId: "new-result" })
    store.settleRun(task.id, [input.id], "completed", null, "New result")
    store.flushReplies()
    expect(notices(store)).toHaveLength(0)
    settle(store, assignment, "completed", "Peer evidence")
    store.flushReplies()
    const callback = store.recentTasks().find(item => item.requestId === `reply-${assignment.id}`)!
    store.transition(callback.id, "running")
    store.recordWorkResultEvidence(callback.id, { finalMessageId: "peer-result" })
    store.settle(callback.id, "completed", null, "Integrated peer result")
    expect(store.getTask(callback.id).state).toBe("completed")
    const review = privateReview(store)
    expect(store.getWorkResultReview(review.id)).toMatchObject({
      executionTaskId: current ? callback.id : task.id,
      outcome: current ? { finalMessageId: "peer-result", text: "Integrated peer result" }
        : { finalMessageId: "new-result", text: "New result" }
    })
    expect(notices(store)).toHaveLength(1)
  })

  function serviceResult(verified = false, amendment?: string, beforeSettle?: (f: ReturnType<typeof fixture>) => void) {
    const f = dispatched({ review: "independent", requiredFiles: ["report.txt"] })
    const { store, task, work, bot } = f
    store.acceptCommand(task.id, { id: "preview", threadId: work.threadId, command: "serve", cwd: "/tmp",
      startedAt: 1, notifyOnComplete: false })
    if (verified) {
      store.acceptCommand(task.id, { id: "preview-check", threadId: work.threadId, command: "check", cwd: "/tmp",
        startedAt: 2, notifyOnComplete: false })
      store.settleCommand({ id: "preview-check", threadId: work.threadId, exitCode: 0, output: "ready", cancelled: false, truncated: false })
      store.retainReadyWorkService(task.id, "preview", "preview-check", "Keep the requested preview running")
    }
    const input = amendment ? store.enqueue({ botId: bot.id, workId: work.id, requestId: "amendment", message: amendment }) : undefined
    if (input) {
      store.recordPreparedInput(input.id, input.message)
      expect(store.injectIntoRun(input.id, task.id)).toBe(true)
    }
    const file = { name: "report.txt", filePath: "/work/report.txt", attachmentPath: "/saved/report.txt", size: 5 }
    store.recordWorkResultEvidence(task.id, { callId: "report", files: [file] })
    beforeSettle?.(f)
    store.settleRun(task.id, input ? [input.id] : [], "completed", null, "Requested result")
    return { ...f, file, review: privateReview(store) }
  }

  const exitPreview = (f: ReturnType<typeof serviceResult>) => f.store.settleCommand({
    id: "preview", threadId: f.work.threadId, exitCode: 0, output: "stopped", cancelled: false, truncated: false
  })

  function acknowledgeServiceResult(f: ReturnType<typeof serviceResult>) {
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    f.store.settle(publication.id, "completed", null)
  }

  const serviceProjections = (f: ReturnType<typeof serviceResult>) => [
    f.store.getWork(f.bot.id, f.work.id), f.store.listWorks(f.bot.id).items[0],
    f.store.workSummaries(f.bot.id, [f.work.id])[0], new BotStore(f.db).getWork(f.bot.id, f.work.id)
  ]

  it("selects no old service for an amended offline result", () => {
    const f = serviceResult(false, "Only deliver the offline report; the preview is no longer required")
    expect(f.store.getWorkResultReview(f.review.id)?.services).toMatchObject({ items: [{ id: "preview", state: "accepted" }], truncated: false })
    expect(f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: [] })).toMatchObject({
      state: "publish", publication: { kind: "ready", attachments: [], serviceIds: [] }
    })
    expect(f.store.getWork(f.bot.id, f.work.id).backgroundBusy).toBe(true)
    expect(f.store.getWork(f.bot.id, f.work.id).resultConclusion).toBeUndefined()
    acknowledgeServiceResult(f)
    for (const projected of serviceProjections(f)) {
      expect(projected).toMatchObject({ backgroundBusy: true, executionState: "completed",
        resultConclusion: { kind: "ready", backgroundServicesOnly: true } })
      expect(projected.readyServiceState).toBeUndefined()
      expect(resolveBotWorkStatus(projected)).toMatchObject({ label: "进行中", summary: ready.summary })
    }
  })

  it("shows the delivered result when only its selected service is verified and another silent service remains", () => {
    const f = serviceResult(true, undefined, ({ store, task, work }) => {
      store.acceptCommand(task.id, { id: "unused-preview", threadId: work.threadId, command: "old-serve", cwd: "/tmp",
        startedAt: 3, notifyOnComplete: false })
    })
    f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"] })
    acknowledgeServiceResult(f)
    for (const projected of serviceProjections(f)) {
      expect(projected.backgroundBusy).toBe(true)
      expect(projected.readyServiceState).toBeUndefined()
      expect(projected.resultConclusion?.backgroundServicesOnly).toBe(true)
      expect(resolveBotWorkStatus(projected).label).toBe("进行中")
    }
  })

  it.each(["finite command", "pending notification", "pending reply", "new input"])(
    "keeps a %s ahead of a delivered result with unused silent services", pending => {
      const f = serviceResult(false, "Only deliver the offline report")
      f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: [] })
      acknowledgeServiceResult(f)
      if (pending === "new input") {
        f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "new-input", message: "Revise the report" })
      } else if (pending === "pending reply") {
        f.db.run("INSERT INTO bot_reply_outbox(task_id,target_bot_id,message,origin_json) VALUES (?,?,?,?)",
          ["pending-reply", f.bot.id, "Peer result", JSON.stringify({ rootWorkId: f.work.id, returnWorkId: f.work.id })])
      } else {
        // A separate finite command or its owed notification must not acquire
        // the display exemption merely because an unrelated service remains.
        f.db.run(`INSERT INTO bot_commands(id,bot_id,thread_id,source_task_id,command,cwd,started_at,state,
          updated_at,notify_on_complete,pending_notification,suppressed)
          SELECT 'finite-result',bot_id,thread_id,source_task_id,'build',cwd,started_at,?,updated_at,1,?,0
          FROM bot_commands WHERE id='preview'`,
          [pending === "finite command" ? "accepted" : "completed", pending === "pending notification" ? "Result owed" : null])
      }
      for (const projected of serviceProjections(f)) {
        expect(projected.backgroundBusy).toBe(true)
        expect(projected.resultConclusion?.backgroundServicesOnly).toBeUndefined()
        expect(resolveBotWorkStatus(projected).label).toBe(pending === "new input" ? "进行中 · 排队中" : "进行中 · 正在执行")
      }
    }
  )

  it("blocks an amended result that still selects the unverified old service", () => {
    const f = serviceResult(false, "Keep the same preview server running")
    expect(f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"] })).toMatchObject({
      state: "publish", publication: { kind: "blocked", summary: expect.stringContaining("服务"), attachments: [] }
    })
  })

  const inspectedCheckId = "e".repeat(64)
  const httpCheck = { callId: "http-check", command: "node", startedAt: 2, exitCode: 0,
    output: "ROOT 200 healthy=true; HEALTH 200 healthy=true; REPORT 200 sha256 equal=true", excerpt: false }
  const inspectedForeground = (f: ReturnType<typeof serviceResult>) => ({
    evidenceId: inspectedCheckId, kind: "foreground" as const, sourceTaskId: f.task.id, callId: httpCheck.callId
  })

  it("keeps earlier service checks reachable after the normal delivery checks", () => {
    const f = serviceResult(false, undefined, ({ store, task, work }) => {
      for (const id of ["api", "worker", "admin"])
        store.acceptCommand(task.id, { id, threadId: work.threadId, command: `serve-${id}`, cwd: "/tmp",
          startedAt: 1, notifyOnComplete: false })
      for (const [index, id] of ["preview", "api", "worker", "admin", "part-1", "part-2", "part-3", "part-4", "part-5"].entries()) {
        store.acceptCommand(task.id, { id: `check-${id}`, threadId: work.threadId, command: `node check-${id}.mjs`,
          cwd: "/tmp", startedAt: index + 2, notifyOnComplete: false })
        store.settleCommand({ id: `check-${id}`, threadId: work.threadId, exitCode: 0, output: `${id} checked`,
          cancelled: false, truncated: false })
      }
    })
    expect(f.store.getWorkResultReview(f.review.id)?.commands.map(item => item.id)).toContain("check-preview")
  })

  it("adopts only the cited check assigned to each still-running service", () => {
    const apiCheckId = "a".repeat(64)
    const f = serviceResult(false, undefined, ({ store, task, work }) => {
      store.acceptCommand(task.id, { id: "api", threadId: work.threadId, command: "serve-api", cwd: "/tmp",
        startedAt: 1, notifyOnComplete: false })
      store.recordWorkResultEvidence(task.id, { foregroundCommand: httpCheck })
      store.recordWorkResultEvidence(task.id, { foregroundCommand: { ...httpCheck, callId: "api-check", output: "API /health 200" } })
    })
    const receipt = f.store.commitWorkResultReview(f.review.id, {
      ...ready, serviceIds: ["preview", "api"], evidenceIds: [inspectedCheckId, apiCheckId],
      serviceChecks: { preview: inspectedCheckId, api: apiCheckId }
    }, [], [inspectedForeground(f), { ...inspectedForeground(f), evidenceId: apiCheckId, callId: "api-check" }])
    expect(receipt).toMatchObject({ state: "publish", publication: { kind: "ready" } })
    const records = f.db.exec("SELECT id, service_ready_json FROM bot_commands ORDER BY id")[0].values
    expect(records.map(([id, evidence]) => [id, JSON.parse(String(evidence)).checkId])).toEqual([
      ["api", `foreground-command:${f.task.id}:api-check`],
      ["preview", `foreground-command:${f.task.id}:${httpCheck.callId}`]
    ])
  })

  it.each(["foreground", "background"] as const)("adopts the selected service's inspected successful %s check without another execute", kind => {
    const f = serviceResult(false, undefined, ({ store, task, work }) => {
      if (kind === "foreground") store.recordWorkResultEvidence(task.id, { foregroundCommand: httpCheck })
      else {
        store.acceptCommand(task.id, { id: "http-check", threadId: work.threadId, command: "node check.mjs", cwd: "/tmp",
          startedAt: 2, notifyOnComplete: false })
        store.settleCommand({ id: "http-check", threadId: work.threadId, exitCode: 0, output: httpCheck.output,
          cancelled: false, truncated: false })
      }
    })
    const check = kind === "foreground" ? inspectedForeground(f) : {
      evidenceId: inspectedCheckId, kind: "background" as const, sourceTaskId: f.task.id, commandId: "http-check"
    }
    const decision = { ...ready, serviceIds: ["preview"], evidenceIds: [inspectedCheckId],
      serviceChecks: { preview: inspectedCheckId } }
    const receipt = f.store.commitWorkResultReview(f.review.id, decision, [], [check])
    expect(receipt).toMatchObject({ state: "publish", publication: { kind: "ready", attachments: [{ file: f.file }] } })
    expect(f.store.commitWorkResultReview(f.review.id, decision, [], [check])).toEqual(receipt)
    const saved = JSON.parse(String(f.db.exec("SELECT service_ready_json FROM bot_commands WHERE id='preview'")[0].values[0][0]))
    expect(saved).toMatchObject({ result: { exitCode: 0, output: httpCheck.output }, checkedAt: expect.any(Number) })
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    const prepared = f.store.getWorkResultPublication(publication.id)
    exitPreview(f)
    expect(new BotStore(f.db).getWorkResultPublication(publication.id)).toEqual(prepared)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
  })

  it.each(["foreground", "background", "exact"] as const)(
    "only uses a quiet %s command when the inspection can identify the check", kind => {
      const f = serviceResult(false, undefined, ({ store, task, work }) => {
        if (kind === "background") {
          store.acceptCommand(task.id, { id: "quiet-check", threadId: work.threadId, command: "curl --silent --fail -o /dev/null http://127.0.0.1:8000/health",
            cwd: "/tmp", startedAt: 2, notifyOnComplete: false })
          store.settleCommand({ id: "quiet-check", threadId: work.threadId, exitCode: 0, output: "<no output>",
            cancelled: false, truncated: false })
        } else store.recordWorkResultEvidence(task.id, { foregroundCommand: { ...httpCheck,
          command: kind === "exact" ? "node checks/preview.mjs" : "curl", output: "<no output>",
          ...(kind === "exact" ? { exactCommand: true as const } : {}) } })
      })
      const check = kind === "background" ? {
        evidenceId: inspectedCheckId, kind: "background" as const, sourceTaskId: f.task.id, commandId: "quiet-check"
      } : inspectedForeground(f)
      const receipt = f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"], evidenceIds: [inspectedCheckId],
        serviceChecks: { preview: inspectedCheckId }
      }, [], [check])
      expect(receipt).toMatchObject({ state: "publish", publication: {
        kind: kind === "exact" ? "ready" : "blocked", attachments: [{ file: f.file }]
      } })
    }
  )

  it.each(["unbound", "unread", "uncited", "unknown", "old", "legacy", "failed", "truncated", "foreign", "exited"] as const)(
    "does not turn a %s command into service readiness", scenario => {
      let foreignTaskId: string | undefined
      const f = serviceResult(false, undefined, ({ store, task }) => {
        store.recordWorkResultEvidence(task.id, { foregroundCommand: { ...httpCheck,
          ...(scenario === "old" ? { startedAt: 0 } : {}),
          ...(scenario === "legacy" ? { startedAt: undefined } : {}),
          ...(scenario === "failed" ? { exitCode: 1 } : {}),
          ...(scenario === "truncated" ? { excerpt: true } : {}) } })
        if (scenario === "foreign") {
          const other = store.createWork({ botId: task.botId, operationId: "other-service-work", title: "Other", goal: "Other check" })
          store.transition(other.task.id, "running")
          store.recordPreparedInput(other.task.id, other.task.message)
          expect(store.armWorkResultReview(other.task.id, "other-incarnation")).toBe(true)
          store.recordWorkResultEvidence(other.task.id, { foregroundCommand: httpCheck })
          foreignTaskId = other.task.id
        }
      })
      if (scenario === "exited") exitPreview(f)
      const reference = { ...inspectedForeground(f),
        ...(scenario === "unknown" ? { callId: "not-a-recorded-command" } : {}),
        ...(foreignTaskId ? { sourceTaskId: foreignTaskId } : {}) }
      const decision = { ...ready, serviceIds: ["preview"],
        evidenceIds: scenario === "uncited" ? [] : [inspectedCheckId],
        ...(scenario === "unbound" ? {} : { serviceChecks: { preview: inspectedCheckId } })
      }
      const inspected = scenario === "unread" ? [] : [reference]
      const receipt = f.store.commitWorkResultReview(f.review.id, decision, [], inspected)
      expect(receipt).toMatchObject({ state: "publish", publication: { kind: "blocked", attachments: [{ file: f.file }] } })
      expect(f.db.exec("SELECT service_ready_json FROM bot_commands WHERE id='preview'")[0].values[0][0]).toBeNull()
    }
  )

  it("retains the live service's verified readiness independently when another service exits", () => {
    const f = serviceResult(false, undefined, ({ store, task, work }) => {
      store.acceptCommand(task.id, { id: "exited-preview", threadId: work.threadId, command: "serve second", cwd: "/tmp",
        startedAt: 1, notifyOnComplete: false })
      store.recordWorkResultEvidence(task.id, { foregroundCommand: httpCheck })
    })
    f.store.settleCommand({ id: "exited-preview", threadId: f.work.threadId, exitCode: 0, output: "closed",
      cancelled: false, truncated: false })
    const decision = { ...ready, serviceIds: ["exited-preview", "preview"], evidenceIds: [inspectedCheckId],
      serviceChecks: { preview: inspectedCheckId } }
    const proof = [inspectedForeground(f)]
    expect(f.store.commitWorkResultReview(f.review.id, decision, [], proof)).toMatchObject({
      state: "publish", publication: { kind: "blocked", attachments: [{ file: f.file }] }
    })
    expect(f.db.exec("SELECT id,service_ready_json IS NOT NULL FROM bot_commands ORDER BY id")[0].values)
      .toEqual([["exited-preview", 0], ["preview", 1]])
  })

  it("does not adopt a cancelled command or accept a late readiness result after full Stop", () => {
    const f = serviceResult(false, undefined, ({ store, task, work }) => {
      store.acceptCommand(task.id, { id: "cancelled-check", threadId: work.threadId, command: "node check.mjs", cwd: "/tmp", startedAt: 2 })
      store.settleCommand({ id: "cancelled-check", threadId: work.threadId, exitCode: 0, output: httpCheck.output,
        cancelled: true, truncated: false })
    })
    const decision = { ...ready, serviceIds: ["preview"], evidenceIds: [inspectedCheckId],
      serviceChecks: { preview: inspectedCheckId } }
    expect(f.store.commitWorkResultReview(f.review.id, decision, [], [{ evidenceId: inspectedCheckId,
      kind: "background", sourceTaskId: f.task.id, commandId: "cancelled-check" }])).toMatchObject({
      state: "publish", publication: { kind: "blocked" }
    })
    const stopped = serviceResult(false, undefined, ({ store, task }) => store.recordWorkResultEvidence(task.id, { foregroundCommand: httpCheck }))
    stopped.store.stopWorkDispatch(stopped.bot.id, stopped.work.id)
    expect(() => stopped.store.commitWorkResultReview(stopped.review.id, decision, [], [inspectedForeground(stopped)])).toThrow()
    expect(stopped.db.exec("SELECT service_ready_json FROM bot_commands WHERE id='preview'")[0].values[0][0]).toBeNull()
  })

  it("keeps a bounded service catalogue without blocking an explicit offline selection on overflow", () => {
    const f = fixture()
    beginVerifiedWork(f)
    for (let index = 0; index < 17; index++) {
      const id = `silent-${index}`
      f.store.acceptCommand(f.task.id, { id, threadId: f.work.threadId, command: "inspect", cwd: "/tmp",
        startedAt: index, notifyOnComplete: false })
      f.store.settleCommand({ id, threadId: f.work.threadId, exitCode: 0, output: "done", cancelled: false, truncated: false })
    }
    f.store.settle(f.task.id, "completed", null, "Offline report")
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)?.services).toMatchObject({ truncated: true })
    expect(f.store.getWorkResultReview(review.id)?.services.items).toHaveLength(16)
    expect(f.store.commitWorkResultReview(review.id, { ...ready, serviceIds: [] })).toMatchObject({
      state: "publish", publication: { kind: "ready", serviceIds: [] }
    })
  })

  it.each([false, true])("checks the same work's service from a previously settled request (exited=%s)", exited => {
    const f = serviceResult(true)
    f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"] })
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    f.store.settle(publication.id, "completed", null)
    if (exited) exitPreview(f)
    const next = f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "new-preview-request",
      message: "Revise the same preview and keep its existing server running" })
    f.store.transition(next.id, "running")
    f.store.recordPreparedInput(next.id, next.message)
    expect(f.store.armWorkResultReview(next.id, "incarnation", true)).toBe(true)
    f.store.settle(next.id, "completed", null, "Revised preview")
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)?.services.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "preview", state: exited ? "completed" : "accepted", ready: !exited })
    ]))
    expect(f.store.commitWorkResultReview(review.id, { ...ready, serviceIds: ["preview"] })).toMatchObject({
      state: "publish", publication: { kind: exited ? "blocked" : "ready" }
    })
  })

  it("projects a formerly ready service exit and preserves files when selected at commit", () => {
    const f = serviceResult(true, "Keep the same preview server running")
    exitPreview(f)
    expect(f.store.getWorkResultReview(f.review.id)?.services?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "preview", state: "completed", ready: false })
    ]))
    expect(f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"], attachments: ["a".repeat(64)] },
      [{ sourceTaskId: f.task.id, callId: "report", fileIndex: 0 }])).toMatchObject({
      state: "publish", publication: { kind: "blocked", attachments: [{ file: f.file }] }
    })
  })

  it.each([
    { exit: "never", kind: "ready" },
    { exit: "before commit", kind: "ready" },
    { exit: "before commit", kind: "needs_user" },
    { exit: "before commit", kind: "blocked" },
    { exit: "before write", kind: "ready" },
    { exit: "before write", kind: "needs_user" },
    { exit: "before write", kind: "blocked" }
  ] as const)("preserves an alternative $kind report if the dependency exits $exit", ({ exit, kind }) => {
    const f = serviceResult(true)
    if (exit === "before commit") exitPreview(f)
    const summary = kind === "ready" ? "Offline report verified" : kind === "blocked" ? "The offline report lacks the totals" : "Confirm the totals?"
    const alternate = { decision: { ...ready, kind, summary, serviceIds: [], attachments: ["a".repeat(64)] },
      attachments: [{ sourceTaskId: f.task.id, callId: "report", fileIndex: 0 }] }
    f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"], attachments: [] }, [], [], alternate)
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    if (exit === "before write") exitPreview(f)
    f.store.transition(publication.id, "running")
    const prepared = f.store.getWorkResultPublication(publication.id)
    expect(prepared).toMatchObject(exit === "never"
      ? { kind: "ready", summary: ready.summary, serviceIds: ["preview"], attachments: [] }
      : { kind, summary, attachments: [{ file: f.file }] })
    expect(new BotStore(f.db).getWorkResultPublication(publication.id)).toEqual(prepared)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
  })

  it.each([
    { kind: "ready", exit: "after write" }, { kind: "ready", exit: "before commit" },
    { kind: "ready", exit: "before write" }, { kind: "needs_user", exit: "after write" }
  ] as const)("projects the acknowledged $kind issue during user control ($exit)", ({ kind, exit }) => {
    const f = serviceResult(true, undefined, ({ store, task, work }) => {
      store.acceptCommand(task.id, { id: "monitor", threadId: work.threadId, command: "monitor", cwd: "/tmp",
        startedAt: 1, notifyOnComplete: false })
      store.retainReadyWorkService(task.id, "monitor", "preview-check", "Keep the requested monitor running")
    })
    if (exit === "before commit") exitPreview(f)
    f.store.commitWorkResultReview(f.review.id, kind === "ready" ? { ...ready, serviceIds: ["preview"] }
      : { kind, summary: "Which totals should be adopted?", evidenceIds: [] })
    if (exit === "before write") exitPreview(f)
    acknowledgeServiceResult(f)
    f.store.changeWorkControl({ botId: f.bot.id, workId: f.work.id, action: "take",
      operationId: "keep-monitor", expectedVersion: f.store.getWork(f.bot.id, f.work.id).version })
    f.store.finishWorkControlHandoffs(new Set())
    if (exit === "after write") exitPreview(f)
    for (const work of serviceProjections(f)) {
      expect(work).toMatchObject({ backgroundBusy: true, userControl: { settling: false } })
      if (kind === "ready") expect(work.resultConclusion).toMatchObject({ kind: "blocked", unavailableDependency: true })
      else expect(work.resultNeedsUser).toBe("Which totals should be adopted?")
    }
  })

  it.each(["before write", "after write"] as const)("keeps a dependent question if an independent check fails and the selected service exits %s", exit => {
    const f = serviceResult(true, undefined, ({ store, task, work }) => {
      store.acceptCommand(task.id, { id: "independent-preview", threadId: work.threadId, command: "serve other",
        cwd: "/tmp", startedAt: 1, notifyOnComplete: false })
      store.recordWorkResultEvidence(task.id, { foregroundCommand: httpCheck })
    })
    f.store.settleCommand({ id: "independent-preview", threadId: f.work.threadId, exitCode: 0,
      output: "closed", cancelled: false, truncated: false })
    const question = "Open the preview and choose an export format."
    const alternate = { decision: { kind: "needs_user" as const, summary: question, evidenceIds: [inspectedCheckId],
      serviceIds: ["preview"], serviceChecks: { "independent-preview": inspectedCheckId }, attachments: ["a".repeat(64)] },
    attachments: [{ sourceTaskId: f.task.id, callId: "report", fileIndex: 0 }] }
    f.store.commitWorkResultReview(f.review.id,
      exit === "before write" ? { ...ready, serviceIds: ["preview"], attachments: [] } : alternate.decision,
      exit === "before write" ? [] : alternate.attachments, [inspectedForeground(f)],
      exit === "before write" ? alternate : undefined)
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    if (exit === "before write") exitPreview(f)
    f.store.transition(publication.id, "running")
    const prepared = f.store.getWorkResultPublication(publication.id)
    expect(prepared).toMatchObject({ kind: "needs_user", attachments: [{ file: f.file }],
      summary: exit === "before write" ? expect.stringContaining("服务当前不可用") : question })
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    if (exit === "after write") exitPreview(f)
    expect(f.store.getWork(f.bot.id, f.work.id).resultNeedsUser).toContain("服务当前不可用")
    expect(f.store.getWork(f.bot.id, f.work.id).resultNeedsUser).toContain(question)
    expect(new BotStore(f.db).getWorkResultPublication(publication.id)).toEqual(prepared)
  })

  it("tracks an old preview selected on continuation after its exit removes it from the catalogue", () => {
    const f = serviceResult()
    f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: [] })
    acknowledgeServiceResult(f)
    const next = f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "reuse-preview",
      message: "Open the existing preview to choose a format" })
    f.store.transition(next.id, "running")
    f.store.recordPreparedInput(next.id, next.message)
    expect(f.store.armWorkResultReview(next.id, "incarnation", true)).toBe(true)
    f.store.settle(next.id, "completed", null, "Please choose a format")
    const review = privateReview(f.store)
    expect(f.store.getWorkResultReview(review.id)?.services.items).toMatchObject([{ id: "preview", state: "accepted" }])
    exitPreview(f)
    expect(f.store.getWorkResultReview(review.id)?.services.items).toEqual([])
    const question = "Open the existing preview and choose a format."
    f.store.commitWorkResultReview(review.id, { kind: "needs_user", summary: question, evidenceIds: [], serviceIds: ["preview"] })
    f.store.settle(review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject({ kind: "needs_user", serviceIds: ["preview"],
      unavailableDependency: true, summary: expect.stringContaining(question) })
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.getWork(f.bot.id, f.work.id).resultNeedsUser).toContain("服务当前不可用")
  })

  it("freezes a blocked delivery when a selected service exits before first publication", () => {
    const f = serviceResult(true)
    f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"] })
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    exitPreview(f)
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject({
      kind: "blocked", attachments: [{ file: f.file }]
    })
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.store.getWork(f.bot.id, f.work.id).resultConclusion).toMatchObject({ kind: "blocked" })
  })

  it.each([{ serviceIds: ["preview"] }, { serviceIds: [] }])("reflects exited dependencies $serviceIds without rewriting publication history", ({ serviceIds }) => {
    const f = serviceResult(true)
    f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds })
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    const prepared = f.store.getWorkResultPublication(publication.id)
    expect(prepared).toMatchObject({ kind: "ready", serviceIds, attachments: [{ file: f.file }] })
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    exitPreview(f)
    expect(f.store.getWorkResultPublication(publication.id)).toEqual(prepared)
    expect(f.store.getWork(f.bot.id, f.work.id).resultConclusion).toMatchObject(serviceIds.length
      ? { kind: "blocked", summary: expect.stringContaining("成果所需的服务已停止") }
      : { kind: "ready", summary: ready.summary })
  })

  it.each([true, false])("refreshes a lost dependency only if the message was never written (written=%s)", written => {
    const f = serviceResult(true)
    f.store.commitWorkResultReview(f.review.id, { ...ready, serviceIds: ["preview"] })
    f.store.settle(f.review.id, "completed", null)
    f.store.flushReplies()
    const publication = notices(f.store).find(item => item.state === "queued")!
    f.store.transition(publication.id, "running")
    const prepared = f.store.getWorkResultPublication(publication.id)!
    expect(prepared).toMatchObject({ kind: "ready", serviceIds: ["preview"] })
    exitPreview(f)
    const reopened = new BotStore(f.db)
    const next = reopened.getWorkResultPublication(publication.id, !written)
    if (written) expect(next).toEqual(prepared)
    else expect(next).toMatchObject({ kind: "blocked", unavailableDependency: true, attachments: [{ file: f.file }] })
    expect(reopened.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(reopened.acknowledgeWorkResultPublication(publication.id)).toBe(false)
    expect(reopened.getWorkResultPublication(publication.id, true)).toEqual(next)
    expect(reopened.getWork(f.bot.id, f.work.id).resultPublicationId).toBe(prepared.id)
  })

  it("still requires evidence for a live service kept by an amended request", () => {
    const f = fixture()
    const { store, task, work, bot } = f
    beginVerifiedWork(f)
    store.acceptCommand(task.id, { id: "preview", threadId: work.threadId, command: "serve", cwd: "/tmp",
      startedAt: 1, notifyOnComplete: false })
    const input = store.enqueue({ botId: bot.id, workId: work.id, requestId: "corrected", message: "Keep the same preview server running" })
    store.recordPreparedInput(input.id, input.message)
    expect(store.injectIntoRun(input.id, task.id)).toBe(true)
    store.settleRun(task.id, [input.id], "completed", null, "Preview is ready")
    const review = privateReview(store)
    store.commitWorkResultReview(review.id, { ...ready, serviceIds: ["preview"] })
    store.settle(review.id, "completed", null)
    store.flushReplies()
    const publication = notices(store).find(item => item.state === "queued")!
    store.transition(publication.id, "running")
    expect(store.getWorkResultPublication(publication.id)).toMatchObject({ kind: "blocked", summary: expect.stringContaining("就绪证据") })
    expect(store.getWork(bot.id, work.id).backgroundBusy).toBe(true)
  })

  it.each([true, false])("uses real readiness when the accepted service stays running (%s)", verified => {
    const f = fixture()
    beginVerifiedWork(f)
    const { threadId } = f.work
    f.store.acceptCommand(f.task.id, { id: "service", threadId, command: "serve", cwd: "/tmp", startedAt: 1, notifyOnComplete: false })
    if (verified) {
      f.store.acceptCommand(f.task.id, { id: "check", threadId, command: "check", cwd: "/tmp", startedAt: 2 })
      f.store.settleCommand({ id: "check", threadId, exitCode: 0, output: "service ready", cancelled: false, truncated: false })
      f.store.retainReadyWorkService(f.task.id, "service", "check", "Original request needs the live service")
    }
    f.store.settle(f.task.id, "completed", null, "Service output")
    const notification = f.store.recentTasks().find(task => task.origin.kind === "notification")
    if (notification) settle(f.store, notification, "completed", BOT_ROUTINE_SILENT)
    f.store.flushReplies()
    const [next] = notices(f.store)
    expect(next.origin).toMatchObject({ review: { phase: "review" } })
    f.store.transition(next.id, "running")
    expect(f.store.commitWorkResultReview(next.id, { ...ready, serviceIds: ["service"] })).toMatchObject({ state: "publish" })
    f.store.settle(next.id, "completed", null)
    f.store.flushReplies()
    const publication = f.store.nextQueued([])!
    f.store.transition(publication.id, "running")
    expect(f.store.getWorkResultPublication(publication.id)).toMatchObject(verified
      ? { kind: "ready" }
      : { kind: "blocked", summary: expect.stringContaining("就绪证据") })
    const summary = () => f.store.workSummaries(f.bot.id, [f.work.id])[0]
    expect(summary().readyServiceState).toBe(verified ? "running" : undefined)
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    f.store.settle(publication.id, "completed", null)
    expect(summary().backgroundBusy).toBe(true)
    expect(summary().readyServiceState).toBe(verified ? "result_ready" : undefined)
    if (!verified) return
    expect(f.store.getWork(f.bot.id, f.work.id).readyServiceState).toBe("result_ready")
    expect(f.store.listWorks(f.bot.id).items[0].readyServiceState).toBe("result_ready")
    expect(f.store.listWorks(f.bot.id, undefined, "", "desktop", "model").items[0].readyServiceState).toBeUndefined()

    const followUp = f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "follow-up-preview",
      message: "A separate follow-up on this work" })
    expect(summary()).toMatchObject({ backgroundBusy: true, executionState: "queued", readyServiceState: "running" })
    f.store.transition(followUp.id, "running")
    f.store.acceptCommand(followUp.id, { id: "finite", threadId, command: "finite verification", cwd: "/tmp", startedAt: 3 })
    f.store.transition(followUp.id, "waiting_user")
    expect(summary()).toMatchObject({ backgroundBusy: true, executionState: "waiting_user" })
    expect(summary().readyServiceState).toBeUndefined()
    f.store.settleCommand({ id: "finite", threadId, exitCode: 0, output: "finished", cancelled: false, truncated: false })
    f.store.settle(followUp.id, "failed", "Model failed")
    const finiteNotice = f.store.recentTasks().find(task =>
      task.origin.kind === "notification" && task.origin.key === "finite")
    expect(finiteNotice).toBeDefined()
    settle(f.store, finiteNotice!, "failed")
    expect(summary()).toMatchObject({ backgroundBusy: true, executionState: "failed", readyServiceState: "running" })

    const later = f.store.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "later-preview",
      message: "Check a separate detail" })
    f.store.transition(later.id, "running")
    f.store.recordPreparedInput(later.id, later.message)
    f.store.settle(later.id, "completed", null, "The separate check has finished")
    expect(summary()).toMatchObject({ backgroundBusy: true, executionState: "completed", readyServiceState: "running" })
    f.store.stopWorkDispatch(f.bot.id, f.work.id)
    expect(summary()).toMatchObject({ backgroundBusy: true, dispatchStopped: true })
    expect(summary().readyServiceState).toBeUndefined()
  })
})

describe("independent work result return", () => {
  it("keeps an existing association's metadata for display without making it a target prompt", () => {
    const { store, bot } = fixture()
    const conversation = { kind: "local_thread" as const, threadId: "existing",
      incarnation: { token: null, legacyCreatedAt: 1 } }
    const title = "Original association title", goal = "Original association goal"
    const work = store.conversations.prepare({ botId: bot.id, operationId: "link", title, goal, conversation })
    store.conversations.bound(bot.id, work.id, conversation)
    expect(store.workPromptGoal(bot.id, work.id)).toBeUndefined()
    expect(store.getWork(bot.id, work.id)).toMatchObject({ title, goal })
  })

  it("omits replaced creation metadata from later turns, preserving original history", () => {
    const f = fixture()
    expect(f.store.workPromptGoal(f.bot.id, f.work.id)).toBeUndefined()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, "Approved task brief")
    f.store.settle(f.task.id, "completed", null, "Done")
    const restored = new BotStore(f.db)
    expect(restored.workPromptGoal(f.bot.id, f.work.id)).toBeUndefined()
    expect(restored.getWork(f.bot.id, f.work.id).goal).toBe("安排活动")
    expect(restored.getTask(f.task.id).message).toBe("安排活动")
    const later = restored.enqueue({ botId: f.bot.id, workId: f.work.id, requestId: "later", message: "Follow up" })
    restored.recordPreparedInput(later.id, "Approved follow up")
    expect(restored.workPromptGoal(f.bot.id, f.work.id)).toBeUndefined()
  })

  it.each(["cancelled", "interrupted", "failed"] as const)("does not reinject the unaccepted goal after %s", state => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.settle(f.task.id, state, "Not accepted")
    expect(new BotStore(f.db).workPromptGoal(f.bot.id, f.work.id)).toBeUndefined()
  })

  it("retains unchanged accepted briefs but never restores an explicitly emptied brief", () => {
    const f = fixture()
    f.store.recordPreparedInput(f.task.id, f.task.message)
    expect(f.store.workPromptGoal(f.bot.id, f.work.id)).toBe(f.work.goal)
    f.store.recordPreparedInput(f.task.id, "")
    expect(f.store.workPromptGoal(f.bot.id, f.work.id)).toBeUndefined()
  })

  it("returns only the accepted request body after preparation, including injected inputs and restart", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, "Approved first request")
    const later = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "rewritten-follow-up", message: "REMOVED SUPPLEMENT" })
    f.store.recordPreparedInput(later.id, "Approved supplement")
    expect(f.store.injectIntoRun(later.id, f.task.id)).toBe(true)
    const reopened = new BotStore(f.db)
    reopened.settleRun(f.task.id, [later.id], "completed", null, "Verified result")
    reopened.flushReplies()
    reopened.flushReplies()
    const [notice] = notices(reopened)
    expect(notices(reopened)).toHaveLength(1)
    expect(JSON.parse(notice.message).requestContext.messages).toEqual([
      { text: "Approved first request", truncated: false },
      { text: "Approved supplement", truncated: false }
    ])
    expect(JSON.parse(notice.message)).not.toHaveProperty("executionSource")
    expect(notice.message).not.toMatch(/安排活动|REMOVED SUPPLEMENT/)
    expect(JSON.parse(notice.message).title).toBe("原任务")
    expect(reopened.getTask(f.task.id).message).toBe("安排活动")
    expect(reopened.getTask(later.id).message).toBe("REMOVED SUPPLEMENT")
  })

  it.each([false, true])("marks scheduled result context incomplete and identifies the exact occurrence after editing (blocked: %s)", blocked => {
    const f = fixture()
    settle(f.store, f.task)
    const input = {
      name: "Check receipt",
      message: "Original routine instruction",
      frequency: "once" as const,
      enabled: true,
      runAt: "2030-01-01T00:00:00.000Z"
    }
    const schedule = f.store.saveSchedule(f.bot.id, input, input.runAt, undefined, undefined,
      { workId: f.work.id, operationId: "create-routine" })
    f.store.fireSchedule(schedule, null)
    const trigger = f.store.nextQueued([])!
    expect(trigger).toMatchObject({
      workId: f.work.id, message: input.message, origin: { kind: "schedule", scheduleId: schedule.id }
    })
    f.store.transition(trigger.id, "running")
    if (!blocked) {
      f.store.recordPreparedInput(trigger.id, "Approved routine instruction")
      f.store.recordPreparedInput(trigger.id, null)
    }
    const edited = f.store.saveSchedule(f.bot.id, {
      ...input, message: "Edited routine instruction", enabled: false
    }, null, f.store.schedules()[0])
    expect(edited.id).toBe(schedule.id)
    expect(edited.message).not.toBe(trigger.message)
    if (blocked)
      f.store.settleRun(trigger.id, [], "failed", "Private submit diagnostic", undefined, undefined, false,
        { outcome: "error", code: "prompt_blocked" })
    else
      f.store.settle(trigger.id, "completed", null, "Receipt label is BLUE")
    const reopened = new BotStore(f.db)
    reopened.flushReplies()
    const notice = notices(reopened).find(task => task.requestId === `work-result-${trigger.id}`)!
    expect(notice.origin).toMatchObject({ executionTaskId: trigger.id })
    expect(JSON.parse(notice.message)).toMatchObject({
      executionState: blocked ? "failed" : "completed",
      executionSource: { kind: "schedule", scheduleId: schedule.id, executionTaskId: trigger.id,
        scheduleAtReport: { exists: true, enabled: false, nextRunAt: null, recordedAt: expect.any(String) } },
      requestContext: { messages: [], messagesOmitted: true },
      result: blocked ? expect.stringContaining("输入检查未通过") : "Receipt label is BLUE"
    })
    if (blocked) expect(JSON.parse(notice.message).executionSource).not.toHaveProperty("instruction")
    else expect(JSON.parse(notice.message).executionSource.instruction).toEqual({
      text: "Approved routine instruction", truncated: false
    })
    expect(reopened.getTask(trigger.id).origin).not.toHaveProperty("allowedInputFileIds")
    expect(() => reopened.recordPreparedInput(trigger.id, "late overwrite")).toThrow("已停止")
    expect(notice.message).not.toMatch(/Original routine instruction|Edited routine instruction|Private submit diagnostic/)
  })

  it("preserves the admitted routine instruction after checkpoint recovery without replay", () => {
    const f = fixture()
    settle(f.store, f.task)
    const input = { name: "Read receipt", message: "UNAPPROVED original instruction",
      frequency: "once" as const, enabled: true, runAt: "2030-01-01T00:00:00.000Z" }
    const schedule = f.store.saveSchedule(f.bot.id, input, input.runAt, undefined, undefined,
      { workId: f.work.id, operationId: "checkpoint-routine" })
    f.store.fireSchedule(schedule, null)
    const trigger = f.store.nextQueued([])!
    f.store.transition(trigger.id, "running")
    f.store.recordPreparedInput(trigger.id, "Only read the existing receipt; do not regenerate it.")
    f.store.deferTask(trigger.id, "after-receipt-read")
    const reopened = new BotStore(f.db)
    expect(reopened.taskCheckpoint(trigger.id)).toBe("after-receipt-read")
    reopened.recover()
    reopened.flushReplies()
    reopened.recover()
    reopened.flushReplies()
    expect(reopened.getTask(trigger.id).state).toBe("interrupted")
    const reports = notices(reopened).filter(task => task.requestId === `work-result-${trigger.id}`)
    expect(reports).toHaveLength(1)
    const report = JSON.parse(reports[0].message)
    expect(report.executionState).toBe("interrupted")
    expect(report.executionSource.instruction).toEqual({
      text: "Only read the existing receipt; do not regenerate it.", truncated: false
    })
    expect(reports[0].message).not.toContain("UNAPPROVED original instruction")
    expect(reopened.recentTasks().filter(task => task.origin.kind === "schedule" &&
      task.origin.scheduleId === schedule.id)).toHaveLength(1)
  })

  it.each(["finished", "rearmed", "deleted"] as const)("reports routine state independently of the completed occurrence (%s)", state => {
    const f = fixture()
    settle(f.store, f.task)
    const input = { name: "Routine", message: "Read only", frequency: "once" as const,
      enabled: true, runAt: "2030-01-01T00:00:00.000Z" }
    const schedule = f.store.saveSchedule(f.bot.id, input, input.runAt, undefined, undefined,
      { workId: f.work.id, operationId: "routine" })
    f.store.fireSchedule(schedule, null)
    const trigger = f.store.nextQueued([])!
    f.store.transition(trigger.id, "running")
    f.store.recordPreparedInput(trigger.id, "Admitted scope")
    f.store.settle(trigger.id, "completed", null, "Exists")
    const fired = f.store.schedules()[0]
    const future = "2031-01-01T00:00:00.000Z"
    if (state === "rearmed") f.store.saveSchedule(f.bot.id, { ...input, runAt: future }, future, fired)
    if (state === "deleted") f.store.removeSchedule(fired.id, fired.version)
    f.store.flushReplies()
    const notice = notices(f.store).find(task => task.requestId === `work-result-${trigger.id}`)!
    const report = JSON.parse(notice.message)
    expect(report.pendingExecution).toBe(false)
    expect(report.executionSource.scheduleAtReport).toEqual({
      recordedAt: expect.any(String), exists: state !== "deleted",
      ...(state !== "deleted" ? { frequency: "once", enabled: state === "rearmed",
        nextRunAt: state === "rearmed" ? future : null,
        lastTriggeredAt: state === "rearmed" ? null : fired.lastTriggeredAt } : {})
    })
    expect(report.executionSource.instruction.text).toBe("Admitted scope")
  })

  it("reports the committed automatic pause when a routine's directory is missing", () => {
    const f = fixture()
    settle(f.store, f.task)
    const schedule = f.store.saveSchedule(f.bot.id, {
      name: "Routine", message: "Read only", frequency: "interval", intervalMinutes: 10, enabled: true
    }, "2030-01-01T00:00:00.000Z", undefined, undefined,
      { workId: f.work.id, operationId: "routine" })
    f.store.fireSchedule(schedule, "2030-01-01T00:10:00.000Z")
    const trigger = f.store.nextQueued([])!
    expect(f.store.pauseScheduleForMissingDirectory(trigger.id, f.store.schedules()[0])).toBe(true)
    f.store.flushReplies()
    expect(f.store.getTask(trigger.id).state).toBe("failed")
    const notice = notices(f.store).find(task => task.requestId === `work-result-${trigger.id}`)!
    const report = JSON.parse(notice.message)
    expect(report.result).toContain("例行已暂停")
    expect(report.executionSource.scheduleAtReport).toMatchObject({ exists: true, frequency: "interval",
      enabled: false, nextRunAt: null, lastTriggeredAt: expect.any(String) })
    expect(report.executionSource).not.toHaveProperty("instruction")
  })

  it("retains an explicitly empty prepared body and refuses to change it after cancellation", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, "")
    f.store.settleRun(f.task.id, [], "cancelled", "Stopped")
    expect(() => f.store.recordPreparedInput(f.task.id, "late input")).toThrow("已停止")
    const reopened = new BotStore(f.db)
    reopened.recover()
    reopened.flushReplies()
    expect(JSON.parse(notices(reopened)[0].message).requestContext.messages).toEqual([
      { text: "", truncated: false }
    ])
    expect(notices(reopened)[0].message).not.toContain("安排活动")
    expect(reopened.getTask(f.task.id).message).toBe("安排活动")
  })

  it("does not reintroduce an earlier rewritten title through a later unchanged request", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, "Approved request")
    f.store.settleRun(f.task.id, [], "completed", null, "First result")
    f.store.flushReplies()
    const later = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "later", message: "Normal follow-up" })
    f.store.transition(later.id, "running")
    f.store.recordPreparedInput(later.id, later.message)
    f.store.settleRun(later.id, [], "completed", null, "Next result")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(2)
    expect(notices(f.store).map(task => JSON.parse(task.message).title)).toEqual(["原任务", "原任务"])
    expect(f.store.getWork(f.bot.id, f.work.id).title).toBe("读书会")
  })

  it("keeps the title decision after old execution history is pruned", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, "Approved request")
    f.store.settleRun(f.task.id, [], "completed", null, "First result")
    f.store.flushReplies()
    settle(f.store, notices(f.store)[0])
    // A work retains its latest settlement; let the earlier title-bearing execution expire.
    const revision = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "newer-result", message: "Normal follow-up before retention" })
    f.store.recordPreparedInput(revision.id, revision.message)
    settle(f.store, revision)
    f.store.flushReplies()
    settle(f.store, notices(f.store).find(task => task.origin.kind === "work_result" &&
      task.origin.executionTaskId === revision.id)!)
    f.advanceClock(31 * 24 * 60 * 60 * 1000)
    for (let i = 0; i < 101; i++) {
      const unrelated = f.store.enqueue({ botId: f.bot.id, requestId: `unrelated-${i}`, message: "Other work" })
      settle(f.store, unrelated)
    }
    f.store.pruneTaskHistory()
    expect(() => f.store.getTask(f.task.id)).toThrow()
    const reopened = new BotStore(f.db)
    const later = reopened.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "after-prune", message: "Normal follow-up" })
    reopened.recordPreparedInput(later.id, later.message)
    settle(reopened, later)
    reopened.flushReplies()
    expect(JSON.parse(notices(reopened)[0].message).title).toBe("原任务")
    expect(reopened.getWork(f.bot.id, f.work.id).title).toBe("读书会")
  })

  it("does not let an unconsumed rewritten supplement hide the original work title", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, f.task.message)
    const supplement = f.store.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "cancelled-supplement", message: "Change date" })
    f.store.recordPreparedInput(supplement.id, "Approved date")
    f.store.settle(supplement.id, "cancelled", "Stopped")
    f.store.settleRun(f.task.id, [], "completed", null, "First result")
    f.store.flushReplies()
    const completed = notices(f.store).find(task => task.origin.kind === "work_result" &&
      task.origin.executionTaskId === f.task.id)
    expect(JSON.parse(completed!.message).title).toBe("读书会")
    const reopened = new BotStore(f.db)
    const later = reopened.enqueue({ botId: f.bot.id, workId: f.work.id,
      requestId: "next-normal", message: "Next request" })
    settle(reopened, later)
    reopened.flushReplies()
    const next = notices(reopened).find(task => task.origin.kind === "work_result" &&
      task.origin.executionTaskId === later.id)
    expect(JSON.parse(next!.message).title).toBe("读书会")
  })

  it("keeps full prepared bodies out of inbox previews and avoids duplicating unchanged bodies", () => {
    const f = fixture()
    const raw = "a".repeat(64000)
    const task = f.store.enqueue({ botId: f.bot.id, requestId: "large-input", message: raw })
    f.store.recordPreparedInput(task.id, raw)
    expect(f.store.getTask(task.id).origin).not.toHaveProperty("preparedInput")
    const rewritten = "b".repeat(64000)
    f.store.recordPreparedInput(task.id, rewritten)
    expect(JSON.stringify(f.store.getTask(task.id).origin)).not.toContain(rewritten)
    const preview = f.store.recentTasks(true).find(row => row.id === task.id)!
    expect(preview.message).toHaveLength(600)
    expect(preview.origin).not.toHaveProperty("preparedInput")
    expect(JSON.stringify(preview).length).toBeLessThan(2000)
    expect(JSON.stringify(f.store.messageOrigins(f.bot.id, [task.requestId])).length).toBeLessThan(2000)
  })

  it("persists a sanitized refusal outbox across restart without retrying or losing the result", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.settleRun(f.task.id, [], "failed", "Hook diagnostic containing raw input", "unapproved output", [
      { filePath: "/unapproved/file", name: "unapproved-file", size: 1 }
    ], false, { outcome: "error", code: "prompt_blocked" })
    const reopened = new BotStore(f.db)
    reopened.recover()
    reopened.flushReplies()
    reopened.flushReplies()
    const [notice] = notices(reopened)
    expect(notices(reopened)).toHaveLength(1)
    expect(notice.origin).toMatchObject({ executionState: "failed", workTitle: "原任务" })
    expect(notice.message).not.toMatch(/raw input|unapproved|安排活动|读书会/)
    expect(JSON.parse(notice.message)).toMatchObject({ requestContext: { messages: [], messagesOmitted: true }, files: [] })
    expect(reopened.getTask(f.task.id).state).toBe("failed")
    expect(reopened.getTask(f.task.id).message).toBe("安排活动")
  })

  it.each(["failed", "cancelled", "interrupted"] as const)("keeps ordinary %s semantics and does not classify diagnostic prose as a rejection", (state) => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, f.task.message)
    const error = "Provider diagnostic mentions prompt_blocked"
    f.store.settleRun(f.task.id, [], state, error, undefined, undefined, false,
      { outcome: "error", code: state === "failed" ? "provider_error" : "cancelled" })
    f.store.flushReplies()
    const [notice] = notices(f.store)
    expect(notice.origin).toMatchObject({ executionState: state, workTitle: "读书会" })
    expect(JSON.parse(notice.message)).toMatchObject({
      result: error, requestContext: { messages: [{ text: "安排活动", truncated: false }], messagesOmitted: false }
    })
  })

  it.each(["rejected", "unknown", "started"] as const)("reports a %s attachment without copying it to the Bot", transport => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recordPreparedInput(f.task.id, f.task.message)
    f.db.run(`UPDATE bot_tasks SET origin_json=json_set(origin_json,'$.attachmentDelivery',json('{"version":1}'),
      '$.attachmentTransport',?) WHERE id=?`, [transport, f.task.id])
    const diagnostic = "provider echoed " + f.task.message
    f.store.settle(f.task.id, "failed", diagnostic, "private output")
    const reopened = new BotStore(f.db)
    reopened.recover()
    reopened.flushReplies()
    const [notice] = notices(reopened)
    expect(JSON.parse(notice.message)).toMatchObject({
      executionState: "failed", requestContext: { messages: [], messagesOmitted: true }, files: [],
      result: transport === "rejected" ? "附件请求已被端点拒绝，请在原任务中核对。" : "附件投递尚未确认，请在原任务中核对。"
    })
    expect(notice.message).not.toMatch(/安排活动|读书会|echoed|private output/)
    expect(reopened.getTask(f.task.id)).toMatchObject({ message: f.task.message, error: diagnostic })
  })

  it.each(["cancelled", "interrupted", "failed"] as const)("omits input not yet accepted when a running work becomes %s", (state) => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.settleRun(f.task.id, [], state, "Stopped before input acceptance")
    const reopened = new BotStore(f.db)
    reopened.recover()
    reopened.flushReplies()
    reopened.flushReplies()
    expect(notices(reopened)).toHaveLength(1)
    expect(JSON.parse(notices(reopened)[0].message)).toMatchObject({
      title: "原任务", executionState: state,
      requestContext: { messages: [], messagesOmitted: true }
    })
    expect(notices(reopened)[0].message).not.toMatch(/安排活动|读书会/)
    expect(reopened.getTask(f.task.id).message).toBe("安排活动")
  })

  it("reports a first-input refusal without forwarding rejected content, and preserves the next normal turn", async () => {
    const f = fixture()
    const rejected = "SYNTHETIC-REJECTED-INPUT"
    const created = f.store.createWork({ botId: f.bot.id, operationId: "blocked-work", title: rejected, goal: rejected })
    const received: BotTask[] = []
    const host = new LocalBotHost(f.store, {
      onAvailable: () => () => {},
      acquire: (_bot, task) => ({
        release() {},
        notificationTerminal: () => task.id === created.task.id
          ? { outcome: "error", code: "prompt_blocked", message: `Hook diagnostic: ${rejected}` }
          : { outcome: "success", code: "normal" },
        execute: async () => {
          if (task.origin.kind === "work_result") received.push(task)
          return task.id === created.task.id
            ? { state: "failed", error: `Hook diagnostic: ${rejected}` }
            : { state: "completed", result: "Normal result" }
        }
      })
    })
    hosts.push(host)
    await vi.waitFor(() => expect(received.some(task => task.origin.kind === "work_result" && task.origin.executionTaskId === created.task.id)).toBe(true))
    const notice = received.find(task => task.origin.kind === "work_result" && task.origin.executionTaskId === created.task.id)!
    expect(notice.message).not.toContain(rejected)
    expect(JSON.stringify(notice.origin)).not.toContain(rejected)
    expect(JSON.parse(notice.message)).toMatchObject({
      executionState: "failed", requestContext: { messages: [], messagesOmitted: true },
      files: []
    })
    expect(JSON.parse(notice.message).result).toContain("输入检查未通过")
    // Raw user-visible records survive; only the reporting model's projection is restricted.
    expect(f.store.getWork(f.bot.id, created.work.id).title).toBe(rejected)
    expect(f.store.getTask(created.task.id).message).toBe(rejected)
    const next = host.send({ botId: f.bot.id, workId: created.work.id, requestId: "accepted-later", message: "正常新请求" })
    await vi.waitFor(() => expect(received.some(task => task.origin.kind === "work_result" && task.origin.executionTaskId === next.id)).toBe(true))
    const normal = received.find(task => task.origin.kind === "work_result" && task.origin.executionTaskId === next.id)!
    expect(JSON.parse(normal.message).requestContext.messages).toEqual([{ text: "正常新请求", truncated: false }])
    expect(normal.message).not.toContain(rejected)
    expect(JSON.stringify(normal.origin)).not.toContain(rejected)
    expect(received.filter(task => task.origin.kind === "work_result" && task.origin.executionTaskId === created.task.id)).toHaveLength(1)
  })

  it("atomically queues one result for the same Bot main chat, without completing the business task", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.settle(f.task.id, "completed", null, "实际结果", [
      { filePath: "/private/output/plan.md", name: "plan.md", size: 30 }
    ])
    expect(notices(f.store)).toHaveLength(0)
    // A fresh store drains the existing outbox; it does not replay the source work.
    const reopened = new BotStore(f.db)
    reopened.recover()
    reopened.flushReplies()
    const [notice] = notices(reopened)
    expect(notice).toMatchObject({
      botId: f.bot.id,
      threadId: f.bot.threadId,
      state: "queued",
      origin: {
        kind: "work_result",
        workId: f.work.id,
        executionTaskId: f.task.id,
        executionState: "completed"
      }
    })
    expect(notice.workId).toBeUndefined()
    expect(JSON.parse(notice.message)).toMatchObject({
      result: "实际结果",
      files: [{ name: "plan.md", size: 30 }],
      businessState: "active"
    })
    expect(notice.message).not.toContain("/private/output")
    expect(reopened.getWork(f.bot.id, f.work.id).state).toBe("active")
    reopened.settle(f.task.id, "completed", null, "重复回调")
    reopened.flushReplies()
    expect(notices(reopened).map((t) => t.id)).toEqual([notice.id])
    settle(reopened, notice)
    reopened.flushReplies()
    expect(notices(reopened)).toHaveLength(1)
    expect(reopened.messageOrigins(f.bot.id, [notice.requestId])[0].origin.kind).toBe("work_result")
  })

  it.each(["completed", "failed", "cancelled", "interrupted", "outcome_unknown"] as const)(
    "returns the actual %s outcome and bounded result, not other conversation history",
    (state) => {
      const f = fixture()
      settle(f.store, f.task, state, state === "failed" ? "" : "A".repeat(20000))
      f.store.flushReplies()
      const [notice] = notices(f.store)
      const body = JSON.parse(notice.message)
      expect(notice.origin).toMatchObject({ executionState: state })
      expect(body.result.length).toBeLessThanOrEqual(16000)
      if (state === "failed") expect(body.result).toBe("模型连接失败")
      else expect(body.truncated).toBe(true)
      expect(f.store.getWork(f.bot.id, f.work.id).state).toBe("active")
    }
  )

  it("returns later revisions separately while preserving the same work and thread", () => {
    const f = fixture()
    settle(f.store, f.task)
    f.store.flushReplies()
    const next = f.store.enqueue({
      botId: f.bot.id,
      workId: f.work.id,
      requestId: "revision",
      message: "改到四点"
    })
    settle(f.store, next, "completed", "周日下午四点")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(2)
    expect(
      new Set(notices(f.store).map((t) => t.origin.kind === "work_result" && t.origin.workId))
    ).toEqual(new Set([f.work.id]))
    expect(new Set(notices(f.store).map((t) => t.requestId)).size).toBe(2)
    expect(JSON.parse(notices(f.store)[1].message).requestContext.messages).toEqual([
      { text: "改到四点", truncated: false }
    ])
  })

  it("returns only the physical run result when multiple user messages were consumed together", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    const child = f.store.enqueue({
      botId: f.bot.id,
      workId: f.work.id,
      requestId: "steer",
      message: "改到四点"
    })
    f.db.run("UPDATE bot_tasks SET state='running',injected_into=? WHERE id=?", [
      f.task.id,
      child.id
    ])
    f.store.settleRun(f.task.id, [child.id], "completed", null, "四点的完整结果")
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(1)
    expect(JSON.parse(notices(f.store)[0].message).result).toBe("四点的完整结果")
    expect(
      JSON.parse(notices(f.store)[0].message).requestContext.messages.map(
        (m: { text: string }) => m.text
      )
    ).toEqual(["安排活动", "改到四点"])
  })

  it("binds report context to the completed execution, excluding later queued edits and unrelated conversations", () => {
    const f = fixture()
    f.store.enqueue({ botId: f.bot.id, requestId: "main-private", message: "主对话的其他讨论" })
    const edit = f.store.enqueue({
      botId: f.bot.id,
      workId: f.work.id,
      requestId: "edit-four",
      message: "周日下午四点"
    })
    f.store.enqueue({
      botId: f.bot.id,
      workId: f.work.id,
      requestId: "later-five",
      message: "改到五点"
    })
    settle(f.store, edit, "completed", "四点的通知")
    f.store.flushReplies()
    const context = JSON.parse(notices(f.store)[0].message).requestContext
    expect(context).toEqual({
      messages: [{ text: "周日下午四点", truncated: false }],
      messagesOmitted: false
    })
  })

  it("bounds request context and marks omitted supplements explicitly", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    const consumed: string[] = []
    for (let n = 0; n < 10; n++) {
      const child = f.store.enqueue({
        botId: f.bot.id,
        workId: f.work.id,
        requestId: `s-${n}`,
        message: `${n}:` + "A".repeat(5000)
      })
      f.store.injectIntoRun(child.id, f.task.id)
      consumed.push(child.id)
    }
    f.store.settleRun(f.task.id, consumed, "completed", null, "结果")
    f.store.flushReplies()
    const context = JSON.parse(notices(f.store)[0].message).requestContext
    expect(context.messagesOmitted).toBe(true)
    expect(context.messages).toHaveLength(9)
    expect(context.messages.at(-1).text).toMatch(/^9:/)
    expect(
      context.messages
        .slice(1)
        .every((m: { text: string; truncated: boolean }) => m.text.length === 2000 && m.truncated)
    ).toBe(true)
  })

  it("does not return superseded turns or known quiet internal completion receipts", () => {
    const f = fixture()
    settle(f.store, f.task, "superseded", "")
    const quiet = f.store.enqueue(
      { botId: f.bot.id, workId: f.work.id, requestId: "quiet", message: "cleanup done" },
      { kind: "notification", notificationKind: "command", key: "cleanup", commandSucceeded: true }
    )
    settle(f.store, quiet, "completed", BOT_ROUTINE_SILENT)
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(0)
  })

  it("returns from linked local conversations and drops a result if the link is removed before delivery", () => {
    const f = fixture()
    const ref = {
      kind: "local_thread" as const,
      threadId: "existing-chat",
      incarnation: { token: "token", legacyCreatedAt: 1 }
    }
    const work = f.store.conversations.prepare({
      botId: f.bot.id,
      operationId: "link",
      title: "项目计划",
      goal: "整理计划",
      conversation: ref
    })
    f.store.conversations.bound(f.bot.id, work.id, ref)
    const task = f.store.enqueue({
      botId: f.bot.id,
      workId: work.id,
      requestId: "linked-turn",
      message: "请修改"
    })
    settle(f.store, task)
    f.store.flushReplies()
    expect(notices(f.store)[0].origin).toMatchObject({
      workId: work.id,
      workThreadId: "existing-chat"
    })
    settle(f.store, notices(f.store)[0])
    const next = f.store.enqueue({
      botId: f.bot.id,
      workId: work.id,
      requestId: "another",
      message: "再修改"
    })
    settle(f.store, next)
    const current = f.store.getWork(f.bot.id, work.id)
    f.store.conversations.beginDetach(f.bot.id, work.id, current.version)
    f.store.conversations.detached(f.bot.id, work.id)
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(1)
  })

  it("reports a source interrupted by restart once, without re-running it", () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.recover()
    f.store.flushReplies()
    f.store.recover()
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(1)
    expect(notices(f.store)[0].origin).toMatchObject({ executionState: "interrupted" })
    expect(f.store.getTask(f.task.id).state).toBe("interrupted")
  })

  it("keeps external mock task results in their original audience", () => {
    const f = fixture()
    const binding = f.store.mock.create({
      simulation: true,
      botId: f.bot.id,
      operationId: "bind",
      kind: "dm",
      channelKey: "dm",
      label: "dm",
      allowedSenderIds: ["alice"]
    })
    f.store.mock.inject({
      simulation: true,
      bindingId: binding.id,
      eventId: "event",
      messageId: "message",
      senderId: "alice",
      text: "创建任务",
      mentionsBotIds: []
    })
    const source = f.store.recentTasks().find((t) => t.mockSource)!
    f.store.transition(source.id, "running")
    const work = f.store.createWork(
      { botId: f.bot.id, operationId: "external", title: "渠道计划", goal: "私有渠道内容" },
      { taskId: source.id, callId: "create", key: "create" }
    )
    settle(f.store, work.task)
    f.store.flushReplies()
    expect(notices(f.store)).toHaveLength(0)
  })

  it("queues behind a busy main conversation and never steers the active user turn", async () => {
    const f = fixture()
    const main = f.store.enqueue({
      botId: f.bot.id,
      requestId: "main",
      message: "正在讨论另一件事"
    })
    let release!: () => void
    const executed: BotTask[] = []
    const steer = vi.fn(async (_task: BotTask) => false)
    const yieldToUser = vi.fn()
    const interrupted = vi.fn()
    const host = new LocalBotHost(f.store, {
      onAvailable: () => () => {},
      acquire: (_bot, task) => ({
        release() {},
        steer,
        yieldToUser,
        async execute(signal) {
          signal.addEventListener("abort", interrupted, { once: true })
          executed.push(task)
          if (task.id === main.id)
            await new Promise<void>((resolve) => {
              release = resolve
              signal.addEventListener("abort", () => resolve(), { once: true })
            })
          return { state: "completed", result: "实际回复" }
        }
      })
    })
    hosts.push(host)
    await vi.waitFor(() => expect(executed.some(task => task.id === main.id)).toBe(true))
    host.onSteeringReady(main.id)
    await vi.waitFor(() => expect(notices(f.store)).toHaveLength(1))
    host.onSteeringReady(main.id)
    expect(executed.some((task) => task.origin.kind === "work_result")).toBe(false)
    expect(steer).not.toHaveBeenCalled()
    expect(yieldToUser).not.toHaveBeenCalled()
    expect(interrupted).not.toHaveBeenCalled()
    const next = host.send({ botId: f.bot.id, requestId: "next-user", message: "先回答这一个问题" })
    release()
    await vi.waitFor(() =>
      expect(executed.filter((task) => task.origin.kind === "work_result")).toHaveLength(1)
    )
    expect(executed.findIndex(task => task.id === next.id)).toBeLessThan(
      executed.findIndex(task => task.origin.kind === "work_result")
    )
    expect(steer.mock.calls.every(args => (args[0] as BotTask)?.origin.kind !== "work_result")).toBe(true)
    expect(interrupted).not.toHaveBeenCalled()
  })
})
