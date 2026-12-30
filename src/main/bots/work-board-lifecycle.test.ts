import { createHash } from "node:crypto"
import { canonicalBotMessageInput } from "../../shared/bots/message-mentions"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import type { UserInputRequest } from "../types"
import { matchesBotWorkAudience, type BotBoardWorkItem, type BotWorkOutcomeReport } from "../../shared/bots/work"
import type { BotDefinition, BotTask } from "../../shared/bots/contracts"
import { LocalBotHost, type BotRunLease, type BotRunPort } from "./host"
import { BotStore } from "./store"
import { harnessProjectDeleted } from "../harness-board/feature-catalog-lifecycle"
import { botWorkApprovals } from "./work-approvals"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import { BotWorkBoardLifecycle } from "./work-board-lifecycle"
import { botPublicationLease } from "./work-result-settlement"
import { publishWorkResult } from "./work-result-runtime"
import { verifiedWorkResultThread } from "./work-result-thread"
import { createBotWorkTools } from "./work-tools"
import { verifyWorkThreadMetadata } from "./conversation-link-authority"

const native = vi.hoisted(() => ({
  threads: new Map<string, Record<string, unknown>>(),
  write: vi.fn(() => 1),
  attention: vi.fn(),
  notify: vi.fn()
}))
vi.mock("../db", () => ({
  getThreadCore: (id: string) => native.threads.has(id)
    ? { thread_id: id, created_at: 100, metadata: JSON.stringify(native.threads.get(id)) } : null,
  getThreadMessagesByIds: () => [],
  upsertThreadMessages: native.write
}))
vi.mock("../agent/renderer-stream-mirror", () => ({ mirrorStandardTurnStreamToRenderer: vi.fn() }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: native.attention }))
vi.mock("../services/notify", () => ({ notifyIfBackground: native.notify }))
vi.mock("../services/im/remote-grant-store", () => ({ imRemoteGrantStore: { getThreadGrant: vi.fn() } }))
vi.mock("../pet", () => ({ showPetCompletedTaskNotice: vi.fn() }))
const now = 1924992000000
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  native.threads.clear()
  native.write.mockClear()
  native.attention.mockClear()
  native.notify.mockClear()
})

type LeaseResult = Awaited<ReturnType<BotRunLease["execute"]>>
type Control = { task: BotTask; waiting: (value: boolean) => void; resolve: (value: LeaseResult) => void }
const op = (work: { id: string; version: number }, operationId: string) =>
  ({ workId: work.id, expectedVersion: work.version, operationId })

function fixture(options: {
  acquire?: boolean; publication?: boolean; pending?: boolean; gitApproval?: boolean; steer?: boolean
  reviewKind?: "ready" | "blocked"; repairFirstFailure?: boolean
} = {}) {
  const database = new DatabaseSync(":memory:")
  const db = new NativeSqliteAdapter(database)
  let clock = now
  const store = new BotStore(db, () => ++clock)
  const bot = store.create({ name: "交付 Bot", instructions: "", color: "#123456", modelRef: null })
  const projects = [
    { projectId: "alpha", name: "项目甲", projectCode: "a-长B12345678", archived: false },
    { projectId: "beta", name: "项目乙", archived: false }
  ]
  const controls = new Map<string, Control>()
  const resultKnowledge = new Map<string, string[]>()
  const approvals = new Set<string>()
  const questions = new Map<string, UserInputRequest>()
  let approvalChanged: ((id?: string) => void) | undefined
  const prepare = (target: BotDefinition, task: BotTask, work: BotBoardWorkItem) => {
    native.threads.set(task.threadId, { botId: target.id, botHostId: "local", botWorkId: work.id,
      botSpaceId: work.spaceId, botAudienceKey: work.audienceKey, workspacePath: work.workspace?.path ?? "/workspace" })
  }
  const notifyBoardHandoff = vi.fn()
  const runtime: BotRunPort = {
    notifyBoardHandoff,
    onAvailable: () => () => {},
    boardProjects: async () => projects,
    workspaces: {
      resolve: async (_botId, request) => request?.kind === "project"
        ? { kind: "project", path: "/workspace", projectId: request.projectId, projectName: request.projectId }
        : { kind: "default", path: "/workspace" },
      projects: async () => ({ items: [], nextCursor: null })
    },
    prepareProjectMainThread: (bot, config, workspace) => {
      native.threads.set(config.mainThreadId!, { botId: bot.id, botHostId: "local", botSpaceId: config.spaceId, workspacePath: workspace.path })
    },
    pendingUserInput: task => questions.get(task.id) ?? null,
    answerUserInput: response => {
      const task = [...questions].find(([, request]) => request.requestId === response.requestId)?.[0]
      return task !== undefined && questions.delete(task)
    },
    ...(options.gitApproval ? botWorkApprovals : {
      pendingApproval: (_task, ids) => [...ids].find(id => approvals.has(id)),
      subscribeApprovalChanges: listener => { approvalChanged = listener; return () => {} }
    }),
    hasPendingWork: async () => Boolean(options.pending),
    acquire: (target, task) => {
      if (options.acquire === false) return null
      const thread = botPublicationLease(task)
      if (!claimLocalThreadRunLease({ threadId: thread, owner: "bot", runId: task.id }).acquired) return null
      return {
        approvalRequestIds: new Set([options.gitApproval ? "space-git-commit" : "approval"]),
        ...(options.steer ? {
          steer: async (incoming: BotTask, beforeInject: () => boolean) => {
            host.recordPreparedInput(task.id, incoming.id, incoming.message)
            return beforeInject()
          }
        } : {}),
        release: () => { releaseLocalThreadRunLease(thread, "bot", task.id) },
        execute: async (signal, waiting) => {
          if (task.origin.kind === "work_result") {
            if (task.spaceId && task.origin.review) resultKnowledge.set(task.origin.review.phase, host.projectKnowledgeIds(task.id))
            if (task.origin.review?.phase === "publish") {
              await publishWorkResult(host, target, task, signal, () => {})
            } else if (task.origin.review?.phase === "review") {
              const review = options.repairFirstFailure && host.workResultReview(task.id)
              host.commitWorkResultReview(task.id, review && review.outcome.state === "failed" && review.executionTaskId === review.requestTaskId ? {
                kind: "repair", gap: "首次执行失败", instruction: "按原要求重新核查", evidenceIds: []
              } : {
                kind: options.reviewKind ?? "ready",
                summary: "已核对项目交付和审批号 A-19",
                evidenceIds: []
              }, [])
            }
            return { state: "completed", result: "结果已发布" }
          }
          if (task.workId) {
            const work = store.getBoardWork(task.workId)
            prepare(target, task, work)
            store.initializeWorkThread(target.id, work.id)
            if (options.publication) {
              host.recordPreparedInput(task.id, task.id, task.message)
              if (task.origin.kind === "work" && task.origin.dispatch === "repair")
                expect(host.workResultReviewActiveForExecution(task.id)).toBe(true)
              else
                expect(host.armWorkResultReview(task.id, verifiedWorkResultThread(work).incarnation, true)).toBe(work.taskOriginKind === "chat" && work.boardStatus !== "in_review")
            }
          }
          return new Promise<LeaseResult>(resolve => {
            controls.set(task.id, { task, resolve, waiting })
            signal.addEventListener("abort", () => resolve({ state: "completed" }), { once: true })
          })
        }
      }
    }
  }
  const errors = vi.fn()
  const host = new LocalBotHost(store, runtime, 4, errors)
  cleanup.push(async () => { await host.stop(); db.close() })
  const draft = (requestKey: string, extra: Record<string, unknown> = {}) =>
    host.createDraftWork({ requestKey, botId: bot.id, title: "交付检查", goal: "检查审批单 A-19", ...extra })
  const autoDraft = async (requestKey: string, verifierId: string) => {
    const work = await draft(requestKey)
    db.run("UPDATE bot_work_items SET completion_policy='auto_on_criteria',completion_rule_json=? WHERE id=?",
      [JSON.stringify({ kind: "external_verifier", verifierId }), work.id])
    return store.getBoardWork(work.id)
  }
  const ready = async (work: { id: string }) => {
    await vi.waitFor(() => expect([...controls.values()].some(control =>
      control.task.workId === work.id && store.getTask(control.task.id).state === "running")).toBe(true))
    return [...controls.values()].reverse().find(control =>
      control.task.workId === work.id && store.getTask(control.task.id).state === "running")!
  }
  const settle = async (control: Control, report?: BotWorkOutcomeReport) => {
    if (report) host.reportBoardOutcome(control.task.id, report)
    control.resolve({ state: "completed", result: "审批单 A-19 核查结果" })
    await vi.waitFor(() => expect(store.getTask(control.task.id).state).toBe("completed"))
  }
  return { database, db, store, bot, host, notifyBoardHandoff, projects, controls, resultKnowledge, approvals, questions, errors, prepare, draft, autoDraft, ready, settle,
    approvalChanged: () => approvalChanged?.("approval") }
}

const delivery = { status: "in_review", summary: "审阅报告已交付", evidence: "报告编号 A-19" } as const
const complete = { status: "complete_request", summary: "审批单 A-19 已通过", evidence: "流程 A-19 返回终态 APPROVED" } as const

function updateTool(task: BotTask, host: LocalBotHost) {
  return createBotWorkTools(task, () => host, new AbortController().signal, undefined, true)
    .find(t => t.name === "bot_work_update")!
}

describe("统一任务更新与旧会话", () => {
  it.each(["summary", "both", "answer"] as const)("旧执行只保留一条可见答复，不从文字推断状态：%s", async mode => {
    const f = fixture()
    const work = await f.draft("legacy")
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    f.db.run("UPDATE bot_tasks SET work_update_version=NULL WHERE id=?", [run.task.id])
    if (mode === "both") f.host.addBoardComment(run.task.id, { requestKey: "details", body: "原始评论" })
    await f.settle(run, mode === "answer" ? undefined : delivery)
    const comments = f.store.boardTimeline(work.id).items.filter(e => e.kind === "comment")
    expect(comments.map(e => e.body)).toEqual([
      mode === "both" ? "原始评论" : mode === "answer" ? "审批单 A-19 核查结果" : delivery.summary
    ])
    expect(f.store.getBoardWork(work.id).boardStatus).toBe(mode === "answer" ? "in_progress" : "in_review")
  })

  it.each(["blocked", "newer", "cancelled"] as const)("模型请求发出后任务变化，拒绝迟到的更新且不再催报：%s", async change => {
    const f = fixture()
    const work = await f.draft("update-race")
    await f.host.startWork(op(work, "start"))
    const { task } = await f.ready(work)
    const tools = createBotWorkTools(task, () => f.host, new AbortController().signal, undefined, f.host.canUpdateWork(task.id))
    expect(f.host.needsWorkUpdate(task.id)).toBe(true)
    const status = change === "newer" ? "in_progress" : change
    expect(f.store.transitionBoardStatusWithCas(work.id, task.claimedBoardEpoch!, "in_progress", status, {
      bumpEpoch: change !== "blocked",
      ...(change === "blocked" ? { blocked: { kind: "browser" as const, reason: "需要登录", sinceAt: now } } : {})
    })).toBe(true)
    expect(f.host.canUpdateWork(task.id)).toBe(false)
    expect(f.host.needsWorkUpdate(task.id)).toBe(false)
    for (const [name, args] of [
      ["bot_work_update", delivery], ["bot_work_update", { summary: "迟到的答复" }],
      ["bot_work_comment_add", { requestKey: "late", body: "迟到的评论" }], ["bot_work_report_outcome", delivery]
    ] as const) {
      const tool = tools.find(t => t.name === name)!
      const message = await tool.invoke({ type: "tool_call", name, id: name, args })
      expect(message.status).toBe("error")
      expect(JSON.parse(String(message.content))).toMatchObject({
        ok: false, code: "WORK_UPDATE_UNAVAILABLE", retryable: false, recovery: expect.stringContaining("Do not retry")
      })
    }
    expect(f.store.pendingWorkUpdate(task.id)).toBeUndefined()
    expect(f.store.getBoardWork(work.id).boardStatus).toBe(status)
    expect(f.store.boardTimeline(work.id).commentCount).toBe(0)
  })

  it("同一轮浏览器接管结束后，恢复上报和手动任务的提交提醒", async () => {
    const f = fixture()
    const draft = await f.draft("resume-update")
    await f.host.startWork(op(draft, "start"))
    const run = await f.ready(draft)
    const epoch = run.task.claimedBoardEpoch!
    expect(f.store.transitionBoardStatusWithCas(draft.id, epoch, "in_progress", "blocked", {
      blocked: { kind: "browser", reason: "需要登录", sinceAt: now }
    })).toBe(true)
    expect(f.host.canUpdateWork(run.task.id)).toBe(false)
    expect(f.store.transitionBoardStatusWithCas(draft.id, epoch, "blocked", "in_progress")).toBe(true)
    expect(f.host.canUpdateWork(run.task.id)).toBe(true)
    expect(f.host.needsWorkUpdate(run.task.id)).toBe(true)
    await f.settle(run, delivery)
    expect(f.store.getBoardWork(draft.id).boardStatus).toBe("in_review")
  })

  it("手动交办缺少汇报时保留可见结论，不推断状态或暴露思考过程", async () => {
    const f = fixture()
    const work = await f.draft("missing")
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    expect(f.host.needsWorkUpdate(run.task.id)).toBe(true)
    run.resolve({ state: "completed", result: "<think>内部过程</think>核完清单" })
    await vi.waitFor(() => expect(f.store.getTask(run.task.id).state).toBe("completed"))
    expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_progress")
    expect(f.host.boardTimeline(work.id).items.filter(e => e.kind === "comment").map(e => e.body))
      .toEqual(["核完清单"])
  })

  it("同一轮只结算最新有效结果，重试不重复，审核中答疑保持原交付", async () => {
    const f = fixture()
    const work = await f.draft("update")
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    const update = updateTool(run.task, f.host)
    const call = (id: string, args: Record<string, unknown>) =>
      update.invoke({ type: "tool_call", id, name: update.name, args })
    await call("progress", { status: "in_progress", summary: "草稿", evidence: "记录" })
    await call("submit", { ...delivery, detail: "正式结果", requestKey: "submit" })
    expect(f.host.needsWorkUpdate(run.task.id)).toBe(false)
    await call("retry", { ...delivery, detail: "正式结果", requestKey: "submit" })
    expect((await call("conflict", { ...delivery, detail: "未确认", requestKey: "submit" })).status).toBe("error")
    expect((await call("reuse", { ...delivery, status: "blocked", detail: "正式结果", requestKey: "submit" })).status).toBe("error")
    expect(f.store.pendingWorkUpdate(run.task.id)?.updateNote?.body).toBe("正式结果")
    expect(f.host.boardTimeline(work.id).commentCount).toBe(0)
    await f.settle(run)
    expect(f.store.pendingWorkUpdate(run.task.id)).toBeUndefined()
    const review = f.store.getBoardWork(work.id)
    expect(review).toMatchObject({ boardStatus: "in_review", reviewInfo: { summary: delivery.summary } })
    await f.host.commentBoardWork({ ...op(review, "ask"), message: "金额依据？" })
    await f.settle(await f.ready(work))
    expect(f.store.getBoardWork(work.id).reviewInfo).toEqual(review.reviewInfo)
    expect(f.host.boardTimeline(work.id).items.filter(e => e.kind === "comment").map(e => e.body))
      .toEqual(["正式结果", "金额依据？", "审批单 A-19 核查结果"])
    expect(f.errors).not.toHaveBeenCalled()
  })

  it("提问模式可追加同名附件，保留原附件和验收信息，禁止修改任务状态", async () => {
    const f = fixture()
    const work = await f.draft("review-question")
    await f.host.startWork(op(work, "start"))
    const first = await f.ready(work)
    const file = { name: "清单.csv", filePath: "/清单.csv", size: 1, attachmentPath: "/first/清单.csv" }
    f.host.recordBoardDelivery(first.task.id, { files: [file], callId: "send", messageId: "original" })
    f.host.updateWorkProgress(first.task.id, { status: "in_review", summary: "17+26=43" })
    await f.settle(first)
    const review = await f.host.board.get(work.id)
    await f.host.commentBoardWork({
      ...op(review, "question"),
      questionOnly: true,
      message: "甲批是多少件？请附清单。"
    })
    const answer = await f.ready(work)
    const id = answer.task.id
    expect(f.store.getTask(id).origin).toMatchObject({ boardComment: true, questionOnly: true })
    expect(f.host.needsWorkUpdate(id)).toBe(false)
    expect(() => f.host.setBotWorkFollowup(id, { cancel: true })).toThrow("本轮仅支持提问")
    const update = updateTool(answer.task, f.host)
    for (const status of ["in_review", "in_progress", "blocked"]) {
      const msg = await update.invoke({ type: "tool_call", id: status, name: update.name,
        args: { status, summary: "不能替换" } })
      expect(msg.status).toBe("error")
      expect(JSON.parse(String(msg.content))).toMatchObject({
        ok: false, code: "WORK_UPDATE_UNAVAILABLE", retryable: false, action: "return_final_answer"
      })
    }
    expect(f.store.pendingWorkUpdate(id)).toBeUndefined()
    const supplement = { ...file, attachmentPath: "/answer/清单.csv" }
    f.host.recordBoardDelivery(id, { files: [supplement], callId: "supplement", messageId: "answer" })
    answer.resolve({ state: "completed", result: "17 件" })
    await vi.waitFor(() => expect(f.store.getTask(id).state).toBe("completed"))
    const after = await f.host.board.get(work.id)
    expect(after).toMatchObject({ boardStatus: "in_review", boardEpoch: review.boardEpoch, reviewInfo: review.reviewInfo })
    expect(after.attachments?.map((item) => item.file)).toEqual([supplement, file])
    const { items } = f.host.boardTimeline(work.id)
    const replies = items.filter((e) => e.actor === "bot" && e.kind === "comment")
    expect(replies).toMatchObject([
      { body: "17+26=43", attachments: review.attachments },
      { body: "17 件", attachments: [{ file: supplement }] }
    ])
  })

  it("审核中提问仅补交 Markdown 文件时，项目任务的详情和讨论都包含附件", async () => {
    const f = fixture()
    await f.host.setProjectConfig("alpha", f.bot.id)
    const work = await f.draft("question-file", { projectId: "alpha" })
    await f.host.startWork(op(work, "start"))
    await f.settle(await f.ready(work), delivery)
    const review = await f.host.board.get(work.id)
    await f.host.commentBoardWork({
      ...op(review, "ask"),
      questionOnly: true,
      message: "写成 Markdown 文件"
    })
    const answer = await f.ready(work)
    const file = {
      name: "报告.md",
      filePath: "/报告.md",
      attachmentPath: "/copy/报告.md",
      size: 212
    }
    f.host.recordBoardDelivery(answer.task.id, {
      files: [file],
      callId: "send",
      messageId: "reply"
    })
    answer.resolve({ state: "completed", result: "", files: [file] })
    await vi.waitFor(() => expect(f.store.getTask(answer.task.id).state).toBe("completed"))
    const after = await f.host.board.get(work.id)
    expect(after).toMatchObject({
      boardStatus: "in_review",
      boardEpoch: review.boardEpoch,
      reviewInfo: review.reviewInfo
    })
    const source = {
      threadId: work.threadId,
      projectMainThreadId: work.parentThreadId,
      assistantMessageId: "reply",
      callId: "send",
      fileIndex: 0
    }
    expect(after.attachments).toEqual([{ file, source }])
    const events = f.host.boardTimeline(work.id).items
    expect(events.at(-1)).toMatchObject({ body: "已交付文件", attachments: after.attachments })
    expect(events.filter((event) => event.toStatus === "in_review")).toHaveLength(1)
  })

  it("审核中可直接补交同名文件，刷新验收信息并按轮次显示附件，也能上报阻塞", async () => {
    const f = fixture()
    const work = await f.draft("redelivery")
    await f.host.startWork(op(work, "start"))
    const deliver = async (version: string) => {
      const run = await f.ready(work)
      const file = { name: "报告.md", filePath: "/报告.md", size: 5, attachmentPath: "/" + version + "/报告.md" }
      f.host.recordBoardDelivery(run.task.id, { files: [file], callId: "deliver", messageId: version })
      f.host.updateWorkProgress(run.task.id, { status: "in_review", summary: version })
      await f.settle(run)
      return (await f.host.board.get(work.id))
    }
    const first = await deliver("初稿")
    await f.host.commentBoardWork({ ...op(first, "add"), message: "补附件" })
    const revised = await deliver("修订稿")
    expect(revised).toMatchObject({ boardStatus: "in_review", reviewInfo: { summary: "修订稿" }, lastCheck: { summary: "修订稿" } })
    expect(revised.version).toBeGreaterThan(first.version)
    expect(revised.attachments?.map(item => item.source.assistantMessageId)).toEqual(["修订稿", "初稿"])
    const events = f.host.boardTimeline(work.id).items
    expect(events.filter(item => item.toStatus === "in_review")).toHaveLength(1)
    expect(events.filter(item => item.kind === "comment").map(item => [item.body, item.attachments?.[0].source.assistantMessageId]))
      .toEqual([["初稿", "初稿"], ["补附件", undefined], ["修订稿", "修订稿"]])
    await f.host.commentBoardWork({ ...op(revised, "block"), message: "再查一次" })
    const run = await f.ready(work)
    f.host.updateWorkProgress(run.task.id, { status: "blocked", summary: "需要授权" })
    await f.settle(run)
    expect(f.store.getBoardWork(work.id).boardStatus).toBe("blocked")
  })

  it("任务评论和中途补充后仍保留带附件的回复，正文为空时生成交付说明", async () => {
    const f = fixture({ steer: true })
    const work = await f.draft("supplement")
    const start = await f.host.startWork(op(work, "start"))
    const first = await f.ready(work)
    f.host.updateWorkProgress(first.task.id, delivery)
    await f.host.commentBoardWork({ ...op(start, "more"), message: "补充来源" })
    f.host.onSteeringReady(first.task.id)
    await vi.waitFor(() => expect(f.host.needsWorkUpdate(first.task.id)).toBe(true))
    const file = { name: "表.csv", filePath: "/表.csv", size: 1, attachmentPath: "/copy/表.csv" }
    const finish = async (run: Control, result: string) => {
      f.host.recordBoardDelivery(run.task.id, { files: [file], callId: "file", messageId: run.task.id })
      run.resolve({ state: "completed", result, files: [file] })
      await vi.waitFor(() => expect(f.store.getTask(run.task.id).state).toBe("completed"))
    }
    await finish(first, "<think>内部过程</think>附上来源")
    await f.host.commentBoardWork({ ...op(f.store.getBoardWork(work.id), "next"), message: "再发一份" })
    await finish(await f.ready(work), "")
    const comments = f.host.boardTimeline(work.id).items.filter(e => e.actor === "bot" && e.kind === "comment")
    expect(comments.map(e => e.body)).toEqual(["附上来源", "已交付文件"])
    expect(comments.map(e => e.attachments?.length)).toEqual([1, 1])
    for (const key of ["v1", "v2"]) {
      await f.host.commentBoardWork({ ...op(f.store.getBoardWork(work.id), key), message: "更新表格" })
      const run = await f.ready(work)
      f.host.updateWorkProgress(run.task.id, { status: "in_progress", summary: "已更新表格" })
      await finish(run, "已更新表格")
    }
    const deliveries = f.host.boardTimeline(work.id).items.filter(e => e.body === "已更新表格" && e.attachments?.length)
    expect(deliveries).toHaveLength(2)
  })

  it("独立评论不改审核状态，不转发第二份正文，非法状态组合无副作用", async () => {
    const f = fixture()
    const work = await f.draft("answer")
    await f.host.startWork(op(work, "start"))
    await f.settle(await f.ready(work), delivery)
    const review = f.store.getBoardWork(work.id)
    await f.host.commentBoardWork({ ...op(review, "ask"), message: "依据？" })
    const run = await f.ready(work)
    const update = updateTool(run.task, f.host)
    const call = (id: string, args: object) => update.invoke({ type: "tool_call", name: update.name, id, args })
    expect((await call("invalid", { summary: "不应显示", waitingOn: "审批" })).status).toBe("error")
    const answer = { summary: "答复", detail: "来自审批单" }
    await call("first", answer)
    await call("retry", answer)
    f.host.recordBoardDelivery(run.task.id, { files: [{ name: "表.csv", filePath: "/表.csv", attachmentPath: "/a/表.csv", size: 5 }],
      callId: "file", messageId: "msg" })
    await call("more", { summary: "补充依据" })
    await f.settle(run)
    expect(f.store.getBoardWork(work.id).reviewInfo).toEqual(review.reviewInfo)
    expect(f.host.boardTimeline(work.id).items.filter(e => e.actor === "bot" && e.kind === "comment").map(e => e.body))
      .toEqual(["来自审批单", "补充依据"])
    const last = f.host.boardTimeline(work.id).items.at(-1)!
    expect(last.attachments).toHaveLength(1)
    expect(f.host.boardTimeline(work.id, last.id).items.every(item => !item.attachments)).toBe(true)
  })

  it.each(["ready", "blocked"] as const)("等待主 Bot 核查后再发布，核查结果 %s", async reviewKind => {
    const f = fixture({ publication: true, reviewKind })
    const { work } = await f.host.createWork({ botId: f.bot.id, operationId: "checked", title: "核对", goal: "检查" })
    const run = await f.ready(work)
    f.host.updateWorkProgress(run.task.id, { ...delivery, detail: "需核查的正文" })
    expect(f.host.boardTimeline(work.id).items).toEqual([])
    await f.settle(run)
    await vi.waitFor(() => expect(f.store.getBoardWork(work.id).boardStatus).toBe(reviewKind === "ready" ? "in_review" : "blocked"))
    expect(f.host.boardTimeline(work.id).items.filter(e => e.kind === "comment").map(e => e.body))
      .toEqual(reviewKind === "ready" ? ["需核查的正文"] : [])
    expect(f.errors).not.toHaveBeenCalled()
  })

  it("用户交办的阶段进展可以只有一条摘要，无需另外添加评论或证据", async () => {
    const f = fixture()
    const work = await f.draft("progress")
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    f.host.updateWorkProgress(run.task.id, { status: "in_progress", summary: "已核完甲批" })
    await f.settle(run)
    expect(f.store.getBoardWork(work.id).lastCheck?.status).toBe("progressed")
    expect(f.host.boardTimeline(work.id).items.filter(e => e.kind === "comment").map(e => e.body))
      .toEqual(["已核完甲批"])
  })

  it("核查无变化时静默，重复等待只留一次说明", async () => {
    const f = fixture()
    const work = await f.draft("wait")
    await f.host.startWork(op(work, "start"))
    const first = await f.ready(work)
    f.host.updateWorkProgress(first.task.id, { status: "in_progress", summary: "等待签字", waitingOn: "财务" })
    await f.settle(first)
    for (const [id, extra] of [["repeat", { waitingOn: "财务" }], ["unchanged", {}]] as const) {
      await f.host.checkBoardWorkNow(op(f.store.getBoardWork(work.id), id))
      const run = await f.ready(work)
      f.host.updateWorkProgress(run.task.id, { status: "in_progress", summary: id, ...extra })
      expect(f.host.isQuietTaskWakeup(run.task.id)).toBe(true)
      await f.settle(run)
    }
    expect(f.host.boardTimeline(work.id).commentCount).toBe(1)
    expect(f.store.getBoardWork(work.id).lastCheck?.status).toBe("unchanged")
    expect(f.store.getWork(work.botId, work.id).recentProgress?.summary).toBe("等待签字")
  })
})

describe("M1a 任务看板生命周期", () => {
  it("交接按任务去重，已读审核保留，用户验收无自提醒", async () => {
    const f = fixture()
    const work = await f.draft("inbox-review")
    await f.host.startWork(op(work, "start"))
    await f.settle(await f.ready(work), delivery)
    const review = await f.host.board.get(work.id)
    expect(review.unreadEventId).toEqual(expect.any(Number))
    expect(f.notifyBoardHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      workId: work.id, eventId: review.unreadEventId, status: "in_review", summary: delivery.summary
    }))
    f.host.markBoardRead(work.id, review.unreadEventId!)
    expect((await f.host.board.query({ scope: "attention" })).in_review.items[0].unreadEventId).toBeUndefined()
    expect((await f.host.board.sidebar()).attentionCount).toBe(1)
    await f.host.acceptWorkReview(op(review, "accept"))
    expect(await f.host.board.hasAttention()).toBe(false)
    expect(f.notifyBoardHandoff).toHaveBeenCalledTimes(1)
  })

  it.each(["done", "cancelled"] as const)("终态 %s 仅未读时进入收件箱，过期回执不能清除新交接", async status => {
    const f = fixture()
    const work = await f.draft("inbox-terminal")
    const change = (from: BotBoardWorkItem["boardStatus"], to: BotBoardWorkItem["boardStatus"]) =>
      f.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, from, to)
    change("todo", "blocked")
    const prior = f.store.getBoardWork(work.id).unreadEventId!
    change("blocked", "in_progress")
    change("in_progress", status)
    const terminal = f.store.getBoardWork(work.id)
    expect(terminal.unreadEventId).toBeGreaterThan(prior)
    expect(f.store.boardHandoffsSince(prior)).toHaveLength(1)
    f.host.markBoardRead(work.id, prior)
    expect(await f.host.board.hasAttention()).toBe(true)
    expect(await f.host.board.sidebar()).toMatchObject({ allActiveCount: 0, attentionCount: 1 })
    expect((await f.host.board.query({ scope: "attention" }))[status].items).toHaveLength(1)
    f.host.markBoardRead(work.id, terminal.unreadEventId!)
    expect((await f.host.board.query({ scope: "attention" }))[status].items).toHaveLength(0)
    expect(await f.host.board.hasAttention()).toBe(false)
    expect(f.host.boardTimeline(work.id).items).toHaveLength(3)
  })

  it("看板评论直发项目任务子会话，解除暂停，保留代次并唤醒执行", async () => {
    const f = fixture()
    await f.host.setProjectConfig("alpha", f.bot.id)
    const draft = await f.draft("comment", { projectId: "alpha" })
    await f.host.startWork(op(draft, "start"))
    await f.settle(await f.ready(draft), { status: "in_progress", summary: "等待审批" })
    const paused = f.store.stopWorkDispatch(f.bot.id, draft.id)
    expect(paused).toMatchObject({ boardStatus: "in_progress", dispatchStopped: true })
    const input = { ...op(paused, "comment-paused"), message: "  请补查审批单 A-19  " }
    const result = await f.host.commentBoardWork(input)
    expect(result).toMatchObject({ boardStatus: "in_progress", boardEpoch: paused.boardEpoch })
    expect(result.dispatchStopped).toBeUndefined()
    const run = await f.ready(draft)
    expect(run.task).toMatchObject({
      threadId: draft.threadId, workId: draft.id, spaceId: draft.spaceId,
      origin: { kind: "user" }, message: input.message.trim(), claimedBoardEpoch: paused.boardEpoch
    })
    expect(run.task.threadId).not.toBe(draft.parentThreadId)
    expect(await f.host.commentBoardWork(input)).toEqual(result)
    await expect(f.host.commentBoardWork({ ...input, message: "不同内容" })).rejects.toThrow("不同内容")
    expect(f.store.recentTasks().filter(task => task.message === input.message.trim())).toHaveLength(1)
  })

  it.each(["execution_failed", "business", "legacy_needs_user"] as const)(
    "%s 收到看板评论后清空原状态并按新代次入队", async state => {
      const f = fixture({ acquire: false })
      const draft = await f.draft("return")
      const started = await f.host.startWork(op(draft, "start"))
      f.store.transitionBoardStatusWithCas(draft.id, started.boardEpoch, "in_progress", "blocked",
        { blocked: { kind: state, reason: "需要补充", sinceAt: now } })
      const before = f.store.getBoardWork(draft.id)
      const input = { ...op(before, "follow-up"), message: "请根据这个说明继续" }
      const result = await f.host.commentBoardWork(input)
      expect(result).toMatchObject({ boardStatus: "in_progress", boardEpoch: before.boardEpoch + 1,
        reviewInfo: null, blockedInfo: null })
      expect(f.store.recentTasks().find(task => task.message === input.message)).toMatchObject({
        workId: draft.id, threadId: draft.threadId, origin: { kind: "user" }, state: "queued",
        claimedBoardEpoch: result.boardEpoch, boundBoardStatus: "in_progress"
      })
    }
  )

  it("阻塞态以 keepBlocked 提问时保持原阻塞状态，只允许答疑且失败不覆盖原阻塞信息", async () => {
    const f = fixture()
    const draft = await f.draft("blocked-qa")
    const started = await f.host.startWork(op(draft, "start"))
    await f.settle(await f.ready(draft), { status: "blocked", summary: "缺少权限", blockedReason: "缺少查询权限" })
    const before = f.store.getBoardWork(draft.id)
    expect(before.boardStatus).toBe("blocked")
    expect(before.boardEpoch).toBe(started.boardEpoch)

    const asked = await f.host.commentBoardWork({ ...op(before, "ask-1"), message: "需要哪种权限？", keepBlocked: true })
    expect(asked).toMatchObject({ boardStatus: "blocked", boardEpoch: before.boardEpoch, blockedInfo: before.blockedInfo })
    const qa1 = await f.ready(draft)
    expect(() => f.host.updateWorkProgress(qa1.task.id, { status: "in_progress", summary: "擅自恢复" })).toThrow("单纯答疑请省略 status")
    f.host.updateWorkProgress(qa1.task.id, { summary: "需要只读行情权限" })
    const file = {
      name: "权限.md",
      filePath: "/权限.md",
      attachmentPath: "/copy/权限.md",
      size: 12
    }
    f.host.recordBoardDelivery(qa1.task.id, { files: [file], callId: "ask", messageId: "answer" })
    await f.settle(qa1)
    expect(f.store.getBoardWork(draft.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: before.blockedInfo })
    expect(f.host.boardTimeline(draft.id).items.at(-1)).toMatchObject({
      body: "需要只读行情权限",
      attachments: [{ file }]
    })

    await f.host.commentBoardWork({ ...op(f.store.getBoardWork(draft.id), "ask-2"), message: "还有替代方案吗？", keepBlocked: true })
    const qa2 = await f.ready(draft)
    qa2.resolve({ state: "completed", result: "可改用公开收盘价" })
    await vi.waitFor(() => expect(f.store.getTask(qa2.task.id).state).toBe("completed"))
    expect(f.host.boardTimeline(draft.id).items.filter(e => e.actor === "bot" && e.kind === "comment").map(e => e.body))
      .toEqual(["需要只读行情权限", "可改用公开收盘价"])

    await f.host.commentBoardWork({ ...op(f.store.getBoardWork(draft.id), "ask-3"), message: "再确认一次", keepBlocked: true })
    const qa3 = await f.ready(draft)
    qa3.resolve({ state: "failed", error: "临时超时" })
    await vi.waitFor(() => expect(f.store.getTask(qa3.task.id).state).toBe("failed"))
    expect(f.store.getBoardWork(draft.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: before.blockedInfo })
    expect(f.store.recentTasks().some(t => t.origin.kind === "work_result")).toBe(false)
  })

  it("等待回答时评论只入队，原问题仍可回答", async () => {
    const f = fixture()
    const draft = await f.draft("waiting-comment")
    await f.host.startWork(op(draft, "start"))
    const run = await f.ready(draft)
    f.questions.set(run.task.id, {
      requestId: "question", threadId: draft.threadId, botTaskId: run.task.id, questions: [], createdAt: "2031-01-01 08:00:00"
    })
    run.waiting(true)
    const before = f.store.getBoardWork(draft.id)
    expect(before.blockedInfo?.kind).toBe("user_input")
    const input = { ...op(before, "pending-comment"), message: "同时请记录补充信息" }
    const result = await f.host.commentBoardWork(input)
    expect(result).toMatchObject({ boardStatus: "blocked", blockedInfo: before.blockedInfo, boardEpoch: before.boardEpoch })
    const task = f.store.recentTasks().find(task => task.message === input.message)!
    expect(task).toMatchObject({ workId: draft.id, threadId: draft.threadId, state: "queued" })
    expect(f.store.workDispatchToken(task.id)).toBeNull()
    expect(f.questions.get(run.task.id)?.requestId).toBe("question")
  })

  it.each([null, "alpha"])("按任务读取和回答待答问题（项目 %s）", async projectId => {
    const f = fixture()
    if (projectId) await f.host.setProjectConfig(projectId, f.bot.id)
    const draft = await f.draft("board-question", projectId ? { projectId } : {})
    const another = await f.draft("other-board-work")
    await f.host.startWork(op(draft, "start"))
    const run = await f.ready(draft)
    expect(f.host.boardPendingQuestion(draft.id)).toBeNull()
    const request: UserInputRequest = {
      requestId: "question", threadId: draft.threadId, botTaskId: run.task.id, createdAt: "2031-01-01 08:00:00",
      questions: [{ id: "target", header: "范围", question: "检查哪个分组？", options: [] }]
    }
    f.questions.set(run.task.id, request)
    run.waiting(true)
    expect(f.store.getBoardWork(draft.id).boardStatus).toBe("blocked")
    const question = f.host.boardPendingQuestion(draft.id)
    expect(question).toMatchObject({ kind: "question", taskId: run.task.id, workId: draft.id, request })
    expect(f.host.boardPendingQuestion(another.id)).toBeNull()
    expect(f.host.pendingWorkQuestions(f.bot.id)).toEqual(projectId ? [] : [question])
    const response = {
      requestId: request.requestId,
      answers: { target: { type: "other", questionId: "target", text: "核对全部分组" } }
    } as const
    if (projectId) expect(() => f.host.answerWorkQuestion(f.bot.id, run.task.id, response)).toThrow("已处理或已失效")
    expect(() => f.host.boardAnswerQuestion(another.id, run.task.id, response)).toThrow("已处理或已失效")
    expect(() => f.host.boardAnswerQuestion(draft.id, run.task.id, { ...response, requestId: "old" }))
      .toThrow("已处理或已失效")
    const changed = vi.fn()
    const unsubscribe = f.host.subscribe(changed)
    f.host.boardAnswerQuestion(draft.id, run.task.id, response)
    unsubscribe()
    expect(changed).toHaveBeenCalledOnce()
    expect(f.store.getBoardWork(draft.id)).toMatchObject({ boardStatus: "in_progress", blockedInfo: null })
    expect(f.host.boardPendingQuestion(draft.id)).toBeNull()
    expect(() => f.host.boardAnswerQuestion(draft.id, run.task.id, response)).toThrow("该问题已作答或已失效")
  })

  it.each([
    ["todo", "先启动任务"], ["done", "先重新打开任务"], ["cancelled", "已取消"], ["blocked", "完成或跳过浏览器接管"]
  ] as const)("%s 拒绝看板评论且不改动任务或队列", async (state, error) => {
    const f = fixture({ acquire: false })
    const draft = await f.draft("unavailable")
    if (state !== "todo") {
      const started = await f.host.startWork(op(draft, "start"))
      f.store.transitionBoardStatusWithCas(draft.id, started.boardEpoch, "in_progress", state, state === "blocked"
        ? { blocked: { kind: "browser", reason: "等浏览器接管", sinceAt: now } } : {})
    }
    const work = f.store.getBoardWork(draft.id)
    const tasks = f.store.recentTasks()
    await expect(f.host.commentBoardWork({ ...op(work, "comment"), message: "请继续" })).rejects.toThrow(error)
    expect(f.store.getBoardWork(draft.id)).toEqual(work)
    expect(f.store.recentTasks()).toEqual(tasks)
  })

  it("评论校验拒绝空白、超长文本和过时版本", async () => {
    const f = fixture({ acquire: false })
    const draft = await f.draft("validation")
    const started = await f.host.startWork(op(draft, "start"))
    for (const message of ["   ", "文".repeat(30_001)]) {
      expect(() => f.host.commentBoardWork({ ...op(started, "invalid"), message })).toThrow("参数无效")
    }
    await expect(f.host.commentBoardWork({ ...op(draft, "stale"), message: "请继续" })).rejects.toThrow("工作状态已变化")
  })

  it("S01 项目手动任务只在任务内交付", async () => {
    const f = fixture({ publication: true })
    await expect(f.draft("project", { projectId: "alpha" })).rejects.toThrow("绑定负责 Bot")
    let config = await f.host.setProjectConfig("alpha", f.bot.id)
    expect(config.mainThreadId).toBeNull()
    await f.host.setProjectConfig("beta", f.bot.id)
    const other = await f.host.ensureProjectMainThread("beta")
    const work = await f.draft("project", { projectId: "alpha" })
    expect(await f.draft("project", { projectId: "alpha" })).toEqual(work)
    f.db.run("UPDATE bot_work_items SET due_at=? WHERE id=?", [now + 100_000, work.id])
    await expect(f.draft("project", { projectId: "alpha", title: "不同标题" })).rejects.toThrow("不同内容")
    config = f.host.getProjectConfig("alpha")!
    expect(work).toMatchObject({ taskKey: "AB123456-1", boardStatus: "todo", boardEpoch: 1, projectId: "alpha",
      spaceId: config.spaceId, entityType: "harness_project", entityId: "alpha", audienceKey: `space:${config.spaceId}`, parentThreadId: config.mainThreadId, threadInitialized: false,
      taskOriginKind: "manual", completionPolicy: "review_required", syncToGroup: true })
    expect(config).toMatchObject({ hasTaskHistory: true })
    expect(config.spaceId).not.toBe(other.spaceId)
    expect(config.mainThreadId).toMatch(/^bot-space-[a-f0-9]{16}$/)
    expect(config.mainThreadId).not.toBe(other.mainThreadId)
    expect(f.database.prepare("SELECT space_id,entity_type,entity_id FROM bot_space_entities ORDER BY entity_id").all()).toEqual([
      { space_id: config.spaceId, entity_type: "harness_project", entity_id: "alpha" },
      { space_id: other.spaceId, entity_type: "harness_project", entity_id: "beta" }
    ])
    expect(f.store.recentTasks().filter(task => task.workId === work.id)).toHaveLength(0)
    expect(() => f.host.assertWorkCanOpen(work)).toThrow("先从看板启动")
    expect(() => f.host.send({ botId: f.bot.id, workId: work.id, requestId: "before-start", message: "提前执行" }))
      .toThrow("先从看板启动")
    expect(native.threads.get(config.mainThreadId!)).toMatchObject({ botId: f.bot.id, botHostId: "local", botSpaceId: config.spaceId })
    expect(matchesBotWorkAudience(work, undefined, undefined, other.spaceId)).toBe(false)
    expect(matchesBotWorkAudience(work, undefined, undefined, config.spaceId)).toBe(true)
    await expect(f.host.clearProjectConfig("alpha")).rejects.toThrow("任务历史")
    await f.host.startWork(op(work, "start"))
    const execution = await f.ready(work)
    expect(execution.task).toMatchObject({ spaceId: config.spaceId, claimedBoardEpoch: 1, boundBoardStatus: "in_progress" })
    expect(f.host.projectKnowledgeIds(execution.task.id)).toEqual(["alpha"])
    expect(f.host.projectKnowledgeIds(execution.task.id, "beta")).toEqual([])
    const metadata = native.threads.get(work.threadId)!
    native.threads.set(work.threadId, { ...metadata, botSpaceId: other.spaceId })
    expect(() => verifiedWorkResultThread(f.store.getBoardWork(work.id))).toThrow("身份不一致")
    native.threads.set(work.threadId, { ...metadata, botMockBindingId: "revoked" })
    expect(() => verifiedWorkResultThread(f.store.getBoardWork(work.id))).toThrow("身份不一致")
    native.threads.set(work.threadId, metadata)
    const file = { name: "报告.md", filePath: "/workspace/报告.md", attachmentPath: "/retained/报告.md", size: 7 }
    f.host.recordBoardDelivery(execution.task.id, { files: [file], callId: "deliver", messageId: "assistant" })
    await f.settle(execution, delivery)
    expect((await f.host.board.get(work.id)).attachments).toEqual([{ file, source: {
      threadId: work.threadId, assistantMessageId: "assistant", callId: "deliver", fileIndex: 0,
      projectMainThreadId: config.mainThreadId!
    } }])
    expect(native.write).not.toHaveBeenCalled()
    expect(f.resultKnowledge.size).toBe(0)
    expect(f.store.recentTasks().some(task => task.origin.kind === "work_result")).toBe(false)
    const review = f.store.getBoardWork(work.id)
    expect(review).toMatchObject({ boardStatus: "in_review", reviewInfo: { kind: "delivery" } })
    const closed = await f.host.acceptWorkReview(op(review, "accept"))
    expect(closed).toMatchObject({ state: "completed", boardStatus: "done", boardEpoch: 2 })
    const data = f.database.prepare(`SELECT typeof(due_at) AS due,typeof(closed_at) AS closed,
      typeof(json_extract(last_check_json,'$.checkedAt')) AS checked FROM bot_work_items WHERE id=?`).get(work.id)
    expect(data).toEqual({ due: "integer", closed: "integer", checked: "integer" })
    expect(f.errors).not.toHaveBeenCalled()
  })

  it.each(["提交验收", "仅回传", "再次失败"])("主 Bot 补修执行失败的任务后按新一轮结算：%s", async outcome => {
    const f = fixture({ publication: true, repairFirstFailure: true })
    const { work } = await f.host.createWork({ botId: f.bot.id, operationId: "retry", title: "核查", goal: "核查报告" })
    const first = await f.ready(work)
    first.resolve({ state: "failed", error: "首次连接失败" })
    await vi.waitFor(() => expect(f.store.getTask(first.task.id).state).toBe("failed"))
    const retry = await f.ready(work)
    expect(retry.task.origin).toMatchObject({ kind: "work", dispatch: "repair" })
    const resumed = f.store.getBoardWork(work.id)
    expect(resumed).toMatchObject({ boardStatus: "in_progress", blockedInfo: null, boardEpoch: first.task.claimedBoardEpoch! + 1 })
    expect(retry.task).toMatchObject({ boundBoardStatus: "in_progress", claimedBoardEpoch: resumed.boardEpoch })
    expect(new BotWorkBoardLifecycle(f.store).workForSettlement(first.task)).toBeUndefined()
    if (outcome === "再次失败") {
      retry.resolve({ state: "failed", error: "二次连接超时" })
      await vi.waitFor(() => expect(f.store.getBoardWork(work.id)).toMatchObject({
        boardStatus: "blocked", blockedInfo: { kind: "execution_failed", reason: "二次连接超时" }
      }))
    } else {
      if (outcome === "提交验收") {
        expect(f.host.canUpdateWork(retry.task.id)).toBe(true)
        const tool = updateTool(retry.task, f.host)
        for (const id of ["submit", "repeat"]) {
          const result = await tool.invoke({ type: "tool_call", name: tool.name, id, args: delivery })
          expect(JSON.parse(String(result.content))).toMatchObject({ receipt: { recorded: true } })
        }
      }
      await f.settle(retry)
      await vi.waitFor(() => expect(f.store.getBoardWork(work.id)).toMatchObject({
        boardStatus: outcome === "提交验收" ? "in_review" : "in_progress", blockedInfo: null,
        resultConclusion: { kind: "ready" }
      }))
      expect(f.host.boardTimeline(work.id).commentCount).toBe(outcome === "提交验收" ? 1 : 0)
    }
    expect(f.host.boardTimeline(work.id).items.slice(0, 2)).toMatchObject([
      { toStatus: "blocked", body: "首次连接失败" },
      { fromStatus: "blocked", toStatus: "in_progress", actor: "bot" }
    ])
  })

  it.each([true, false])("主 Bot 发布后只提交显式验收申请 %s", async requested => {
    const f = fixture({ publication: true })
    const { work } = await f.host.createWork({ botId: f.bot.id, operationId: "chat", title: "交办", goal: "分析" })
    const run = await f.ready(work)
    f.host.addBoardComment(run.task.id, { requestKey: "report", body: "正式结论" })
    expect(f.host.boardTimeline(work.id).items).toEqual([])
    if (requested) f.host.reportBoardOutcome(run.task.id, delivery)
    expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_progress")
    await f.settle(run)
    await vi.waitFor(() => expect(native.write).toHaveBeenCalled())
    expect(f.host.boardTimeline(work.id).items[0]).toMatchObject({ actor: "bot", body: "正式结论" })
    expect(f.store.getBoardWork(work.id).boardStatus).toBe(requested ? "in_review" : "in_progress")
  })

  it("进行中交办任务的面板评论只在时间线回复，附件同时出现在顶部", async () => {
    const f = fixture()
    const { work } = await f.host.createWork({ botId: f.bot.id, operationId: "chat-file", title: "核对", goal: "准备报表" })
    await f.settle(await f.ready(work))
    const current = f.store.getBoardWork(work.id)
    expect(current).toMatchObject({ boardStatus: "in_progress", taskOriginKind: "chat" })
    await f.host.commentBoardWork({ ...op(current, "follow"), message: "发一下清单" })
    const run = await f.ready(work)
    const file = { name: "清单.csv", filePath: "/清单.csv", attachmentPath: "/copy/清单.csv", size: 3 }
    f.host.recordBoardDelivery(run.task.id, { files: [file], callId: "list", messageId: "assistant" })
    f.host.updateWorkProgress(run.task.id, { summary: "已附清单" })
    await f.settle(run)
    f.store.flushReplies()
    expect(f.store.recentTasks().some(t => t.origin.kind === "work_result" && t.origin.executionTaskId === run.task.id)).toBe(false)
    const attachments = [{ file, source: { threadId: work.threadId, assistantMessageId: "assistant", callId: "list", fileIndex: 0 } }]
    expect((await f.host.board.get(work.id)).attachments).toEqual(attachments)
    expect(f.host.boardTimeline(work.id).items.at(-1)).toMatchObject({ body: "已附清单", attachments })
  })

  it.each(["in_progress", "in_review"] as const)("例行任务面板答疑和漏调兜底不改状态、不唤醒主 Bot：%s", async status => {
    const f = fixture()
    const schedule = f.store.saveSchedule(f.bot.id, {
      name: "核对报告", message: "核对审批", frequency: "once", enabled: true, runAt: "2035-01-01T00:00:00.000Z"
    }, "2035-01-01T00:00:00.000Z")
    const work = f.store.getBoardWork(schedule.workId!)
    expect(work.completionPolicy).toBe("chat_continuous")
    if (status === "in_review") await f.host.correctBoardStatus({ ...op(work, "review"), status })
    for (const key of ["explicit", "fallback"]) {
      await f.host.commentBoardWork({ ...op(f.store.getBoardWork(work.id), key), message: "结果如何" })
      const run = await f.ready(work)
      expect(() => f.host.updateWorkProgress(run.task.id, delivery)).toThrow("单纯答疑请省略 status")
      if (key === "explicit") f.host.updateWorkProgress(run.task.id, { summary: "已核对审批" })
      await f.settle(run)
    }
    f.store.flushReplies()
    expect(f.host.boardTimeline(work.id).items.filter(e => e.actor === "bot" && e.kind === "comment").map(e => e.body))
      .toEqual(["已核对审批", "审批单 A-19 核查结果"])
    expect(f.store.getBoardWork(work.id).boardStatus).toBe(status)
    expect(f.store.recentTasks().some(t => t.origin.kind === "work_result")).toBe(false)
    expect(f.notifyBoardHandoff).not.toHaveBeenCalled()
  })

  it("面板退回后重新提交仍需主 Bot 核查，每次正式交付只通知一次", async () => {
    const f = fixture({ publication: true })
    const { work } = await f.host.createWork({ botId: f.bot.id, operationId: "revise", title: "分析", goal: "报告" })
    await f.settle(await f.ready(work), delivery)
    await vi.waitFor(() => expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_review"))
    await f.host.rejectWorkReview({ ...op(f.store.getBoardWork(work.id), "reject"), feedback: "补充来源" })
    const run = await f.ready(work)
    expect(run.task.requestId).toMatch(/^board-reject-/)
    expect(f.host.workResultReviewActiveForExecution(run.task.id)).toBe(true)
    f.host.updateWorkProgress(run.task.id, { ...delivery, summary: "已补充来源" })
    await f.settle(run)
    await vi.waitFor(() => expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_review"))
    expect(native.write).toHaveBeenCalledTimes(2)
    expect(f.notifyBoardHandoff).toHaveBeenCalledTimes(2)
    expect(f.store.recentTasks().some(t => t.origin.kind === "work_result" && !t.origin.review)).toBe(false)
  })

  it("聊天交办在审核中答疑不替换成果，明确开工后才重新核查", async () => {
    const f = fixture({ publication: true })
    const { work } = await f.host.createWork({ botId: f.bot.id, operationId: "qa", title: "分析", goal: "分析报告" })
    await f.settle(await f.ready(work), delivery)
    await vi.waitFor(() => expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_review"))
    const first = f.store.getBoardWork(work.id)
    expect(first.resultConclusion).toBeDefined()
    await f.host.commentBoardWork({ ...op(first, "ask"), message: "请解释依据" })
    const answer = await f.ready(work)
    expect(f.host.canUpdateWork(answer.task.id)).toBe(true)
    f.host.addBoardComment(answer.task.id, { requestKey: "answer", body: "参考审批单" })
    await f.settle(answer)
    const after = f.store.getBoardWork(work.id)
    expect(after.reviewInfo).toEqual(first.reviewInfo)
    expect(after.resultConclusion).toEqual(first.resultConclusion)
    expect(f.host.boardTimeline(work.id).hasResultComment).toBeFalsy()
    expect(native.write).toHaveBeenCalledTimes(1)
    expect(f.store.recentTasks().some(task => task.origin.kind === "work_result" && !task.origin.review)).toBe(false)
    await f.host.commentBoardWork({ ...op(after, "revise"), message: "补上附录" })
    const revise = await f.ready(work)
    f.host.reportBoardOutcome(revise.task.id, { status: "in_progress", summary: "正在修改" })
    expect(f.host.canUpdateWork(revise.task.id)).toBe(true)
    expect(f.host.workResultReviewActiveForExecution(revise.task.id)).toBe(true)
    f.host.addBoardComment(revise.task.id, { requestKey: "revision", body: "已补附录" })
    expect(f.host.boardTimeline(work.id).commentCount).toBe(3)
    await f.settle(revise, delivery)
    await vi.waitFor(() => expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_review"))
    expect(f.host.boardTimeline(work.id).commentCount).toBe(4)
    const result = f.store.getBoardWork(work.id).resultConclusion!
    f.store.recordBoardComment(work.id, "bot", "published", result.detail ?? result.summary)
    for (let i = 0; i < 50; i++) f.store.recordBoardComment(work.id, "user", "later" + i, "后续讨论")
    expect(f.host.boardTimeline(work.id).hasResultComment).toBe(true)
  })

  it("待核查的阻塞说明在发布后与阻塞节点一起出现", async () => {
    const f = fixture({ publication: true })
    const { work } = await f.host.createWork({ botId: f.bot.id, operationId: "blocked", title: "核对", goal: "检查" })
    const run = await f.ready(work)
    f.host.addBoardComment(run.task.id, { requestKey: "block", body: "需要登录" })
    expect(f.host.boardTimeline(work.id).items).toEqual([])
    await f.settle(run, { status: "blocked", summary: "登录过期", actionHint: "重新登录" })
    await vi.waitFor(() => expect(f.store.getBoardWork(work.id).boardStatus).toBe("blocked"))
    expect(f.host.boardTimeline(work.id).items.map(e => e.toStatus || e.body)).toEqual(["需要登录", "blocked"])
    expect(f.notifyBoardHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: "登录过期" }))
  })

  it("正式评论即时可见且重试不重复，审核中答疑保留原交付", async () => {
    const f = fixture()
    const work = await f.draft("timeline")
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    const tools = createBotWorkTools(run.task, () => f.host, new AbortController().signal, undefined, true)
    const comment = tools.find(t => t.name === "bot_work_comment_add")!
    const args = { requestKey: "a", body: "交付摘要" }
    await comment.invoke({ type: "tool_call", id: "a", name: comment.name, args })
    expect(f.host.boardTimeline(work.id).commentCount).toBe(1)
    f.host.addBoardComment(run.task.id, args)
    expect(() => f.host.addBoardComment(run.task.id, { ...args, body: "其他内容" })).toThrow("不同内容")
    expect(() => f.host.reportBoardOutcome(run.task.id, complete)).toThrow("请提交审核")
    await f.settle(run, delivery)
    const review = f.store.getBoardWork(work.id)
    const input = { ...op(review, "ask"), message: "依据是什么？" }
    await f.host.commentBoardWork(input)
    await f.host.commentBoardWork(input)
    const answer = await f.ready(work)
    f.host.addBoardComment(answer.task.id, { requestKey: "answer", body: "审批单 A-19" })
    await f.settle(answer)
    expect(f.store.getBoardWork(work.id).reviewInfo).toEqual(review.reviewInfo)
    f.store.flushReplies()
    expect(f.store.recentTasks().some(task => task.origin.kind === "work_result")).toBe(false)
    expect(f.host.boardTimeline(work.id).items.map(e => e.toStatus ?? e.body))
      .toEqual(["in_progress", "交付摘要", "in_review", "依据是什么？", "审批单 A-19"])
  })

  it("时间线按事件编号翻页，事务撤销不产生记录和未读", async () => {
    const f = fixture()
    const work = await f.draft("pages")
    expect(() => f.store.boardCommand("rollback", {}, () => {
      f.store.recordBoardComment(work.id, "user", "discard", "撤销")
      f.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "todo", "blocked")
      throw new Error("rollback")
    })).toThrow("rollback")
    expect(f.store.boardHandoffsSince(0)).toEqual([])
    expect(f.host.boardTimeline(work.id).items).toEqual([])
    for (let i = 0; i < 51; i++) f.store.recordBoardComment(work.id, "bot", String(i), "评论" + i)
    const page = f.host.boardTimeline(work.id)
    expect(page.commentCount).toBe(51)
    expect(page.items).toHaveLength(50)
    f.store.recordBoardComment(work.id, "bot", "later", "新评论")
    expect(f.host.boardTimeline(work.id, page.beforeId!)).toMatchObject({
      items: [{ body: "评论0" }], beforeId: null, commentCount: 52
    })
    expect(() => f.host.markBoardRead(work.id, -1)).toThrow("事件编号无效")
  })

  it("手动纠偏受执行和版本约束，用户操作不会产生未读", async () => {
    const f = fixture()
    const draft = await f.draft("correct")
    await f.host.startWork(op(draft, "start"))
    const run = await f.ready(draft)
    await expect(f.host.correctBoardStatus({ ...op(f.store.getBoardWork(draft.id), "busy"), status: "in_review" }))
      .rejects.toThrow("请先处理")
    await f.settle(run)
    const work = f.store.getBoardWork(draft.id)
    const blocked = await f.host.correctBoardStatus({ ...op(work, "block"), status: "blocked", reason: "等凭证" })
    expect(blocked.unreadEventId).toBeUndefined()
    expect(blocked.blockedInfo?.reason).toBe("等凭证")
    const open = await f.host.correctBoardStatus({ ...op(blocked, "resume"), status: "in_progress" })
    expect(open.blockedInfo).toBeNull()
    const reviewing = await f.host.correctBoardStatus({ ...op(open, "toReview"), status: "in_review" })
    expect(reviewing.boardStatus).toBe("in_review")
    expect(reviewing.unreadEventId).toBeUndefined()
    await expect(f.host.correctBoardStatus({ ...op(open, "late"), status: "blocked", reason: "迟到" }))
      .rejects.toThrow("刷新")
  })

  it("S02 区分草稿交付、普通聊天继续和无校验器的结单申请", async () => {
    const f = fixture()
    const draft = await f.draft("review")
    expect(draft).toMatchObject({ completionPolicy: "review_required", taskOriginKind: "manual", syncToGroup: true })
    await f.host.startWork(op(draft, "start"))
    await f.settle(await f.ready(draft), delivery)
    const review = f.store.getBoardWork(draft.id)
    const rejected = await f.host.rejectWorkReview({ ...op(review, "reject"), feedback: "请补齐审批附件" })
    expect(rejected).toMatchObject({ boardStatus: "in_progress", boardEpoch: 2 })
    await f.settle(await f.ready(draft), delivery)
    await f.host.acceptWorkReview(op(f.store.getBoardWork(draft.id), "accept"))
    const chat = await f.host.createWork({ botId: f.bot.id, operationId: "chat", title: "普通交办", goal: "准备文档" })
    const chatRun = await f.ready(chat.work)
    expect(createBotWorkTools(chatRun.task, () => f.host, new AbortController().signal, undefined, true).map(tool => tool.name))
      .toContain("bot_work_report_outcome")
    f.host.recordBoardDelivery(chatRun.task.id)
    await f.settle(chatRun)
    const ordinary = f.store.getBoardWork(chat.work.id)
    expect(ordinary).toMatchObject({ completionPolicy: "review_required", boardStatus: "in_progress", taskOriginKind: "chat" })
    expect(await f.host.completeWorkManually(op(ordinary, "manual"))).toMatchObject({ boardStatus: "done", state: "completed" })
    const auto = await f.autoDraft("auto", "missing")
    await f.host.startWork(op(auto, "auto"))
    await f.settle(await f.ready(auto), complete)
    expect(f.store.getBoardWork(auto.id)).toMatchObject({ boardStatus: "in_progress", state: "active" })
  })

  it("keeps explicit skills, mentions, retries and their receipts in the originating project", async () => {
    const { host, bot, store, db } = fixture({ acquire: false })
    const peer = store.create({ name: "Peer", instructions: "", color: "#112233", modelRef: null })
    await host.setProjectConfig("alpha", bot.id)
    await host.setProjectConfig("beta", bot.id)
    const a = await host.ensureProjectMainThread("alpha")
    const b = await host.ensureProjectMainThread("beta")
    const input = { botId: bot.id, requestId: "project-mention", message: "@Peer 核对",
      mentions: [{ start: 0, end: 5, botId: peer.id, label: "Peer" }],
      explicitSkill: { name: "review", path: "/skills/review/SKILL.md" } }
    const task = await host.sendProjectMessage("alpha", input, a.mainThreadId!)
    expect(task).toMatchObject({ threadId: a.mainThreadId, spaceId: a.spaceId,
      origin: { kind: "user", mentions: input.mentions, explicitSkill: input.explicitSkill } })
    expect((await host.sendProjectMessage("alpha", input, a.mainThreadId!)).id).toBe(task.id)
    const check = { requestId: input.requestId, messageHash: createHash("sha256").update(
      canonicalBotMessageInput(input.message, input.mentions, undefined, input.explicitSkill)).digest("hex") }
    expect(host.requestReceipts(bot.id, [check], undefined, a.mainThreadId!)[0].state).toBe("accepted")
    expect(host.requestReceipts(bot.id, [check], undefined, b.mainThreadId!)[0].state).toBe("conflict")
    expect(host.requestReceipts(bot.id, [check])[0].state).toBe("conflict")
    await expect(host.sendProjectMessage("beta", { ...input, requestId: "stale" }, a.mainThreadId!)).rejects.toThrow("归属")
    await expect(host.sendProjectMessage("alpha", { ...input, workId: "mixed" })).rejects.toThrow("任务对话")

    // Plain text is pruned without needing a copy in bot_exchange_archive.
    const text = await host.sendProjectMessage("alpha", { botId: bot.id, requestId: "simple-text", message: "核对" })
    const textCheck = { requestId: text.requestId, messageHash: createHash("sha256").update(text.message).digest("hex") }
    for (const row of [task, text]) {
      store.transition(row.id, "running")
      store.settle(row.id, "completed", null)
    }
    db.run("UPDATE bot_tasks SET updated_at=? WHERE id IN (?,?)", [now - 31 * 86400000, task.id, text.id])
    for (let index = 0; index < 100; index++) {
      const tail = store.enqueue({ botId: bot.id, requestId: `recent-${index}`, message: "recent" })
      store.transition(tail.id, "cancelled")
    }
    expect(store.pruneTaskHistory()).toBe(2)
    const checks = [check, textCheck]
    expect(host.requestReceipts(bot.id, checks, undefined, a.mainThreadId!).map(r => r.state)).toEqual(["accepted", "accepted"])
    expect(host.requestReceipts(bot.id, checks).map(r => r.state)).toEqual(["conflict", "conflict"])
  })

  it("scopes project sidebar assignments, previews, search and activity cursors to the active project", async () => {
    const { host, bot, store } = fixture({ acquire: false })
    await host.setProjectConfig("alpha", bot.id)
    await host.setProjectConfig("beta", bot.id)
    const a = (await host.ensureProjectMainThread("alpha")).mainThreadId!
    const b = (await host.ensureProjectMainThread("beta")).mainThreadId!
    const input = { botId: bot.id, operationId: "sidebar", projectMainThreadId: a, title: "目录核对", goal: "检查" }
    const { work, task } = await host.createWork(input)
    expect(work).toMatchObject({ parentThreadId: a, projectId: "alpha", workspace: { kind: "project", projectId: "alpha" } })
    expect(task).toMatchObject({ workId: work.id, botId: bot.id, spaceId: work.spaceId })
    expect(store.getBoardWork(work.id)).toMatchObject({ syncToGroup: false, completionPolicy: "review_required" })
    expect((await host.createWork(input)).work.id).toBe(work.id)
    await expect(host.createWork({ ...input, projectMainThreadId: b })).rejects.toThrow()
    await expect(host.createWork({ ...input, operationId: "mismatch", workspace: { kind: "project", projectId: "beta" } })).rejects.toThrow()
    await expect(host.createWork({ ...input, operationId: "foreign", projectMainThreadId: bot.threadId })).rejects.toThrow("归属")
    const other = await host.createWork({ ...input, projectMainThreadId: b, operationId: "another" })
    expect(host.getWork(bot.id, work.id, a).id).toBe(work.id)
    expect(() => host.getWork(bot.id, work.id, b)).toThrow("当前项目")
    const wakeups = [work, other.work].map(item => host.saveBoardWorkWakeup({
      workId: item.id, frequency: "interval", intervalMinutes: 5, mode: "check_in", enabled: true
    }))
    const snapshot = host.snapshot().schedules
    for (const [i, item] of [work, other.work].entries()) {
      expect(snapshot.filter(s => s.audienceKey === item.audienceKey))
        .toMatchObject([{ id: wakeups[i].id, workId: item.id, workTitle: item.title }])
    }
    expect(host.workSummaries(bot.id, [work.id], true, a)[0].threadInitialized).toBe(work.threadInitialized)
    const ids = [work.id, other.work.id]
    expect(host.workSummaries(bot.id, ids, true, a).map(w => w.id)).toEqual([work.id])
    expect(() => host.workSummaries(bot.id, ids, undefined, b)).toThrow()
    expect(host.listWorks(bot.id, undefined, "目录", a).items.map(w => w.id)).toEqual([work.id])
    expect(host.listWorks(bot.id).items).toEqual([])
    for (let i = 0; i < 15; i++) await host.createWork({ ...input, operationId: `page-${i}` })
    const first = host.workActivityPage(bot.id, undefined, undefined, a)
    expect(first.items).toHaveLength(15)
    expect(first.nextCursor).toBeTruthy()
    const second = host.workActivityPage(bot.id, undefined, first.nextCursor!, a)
    expect(second.items.map(w => w.id)).toEqual([work.id])
    expect(() => host.workActivityPage(bot.id, undefined, first.nextCursor!, b)).toThrow("游标")
    expect(() => host.workActivityPage(bot.id, "group", undefined, a)).toThrow("冲突")
    expect(host.workActivityPage(bot.id, undefined, undefined, b).items.map(w => w.id)).toEqual([other.work.id])
    expect(host.workActivityPage(bot.id).items).toEqual([])
  })

  it("limits the skill destination list, new task and existing task to the current project", async () => {
    const { host, bot } = fixture({ acquire: false })
    await host.setProjectConfig("alpha", bot.id)
    await host.setProjectConfig("beta", bot.id)
    const a = await host.ensureProjectMainThread("alpha")
    const b = await host.ensureProjectMainThread("beta")
    const input = { botId: bot.id, operationId: "project-create", title: "设计核对", goal: "核对",
      projectMainThreadId: a.mainThreadId!, workspace: { kind: "project" as const, projectId: "alpha" },
      explicitSkill: { name: "review", path: "/skills/review/SKILL.md" } }
    const { work, task } = await host.createWork(input)
    expect(work).toMatchObject({ parentThreadId: a.mainThreadId, spaceId: a.spaceId, projectId: "alpha" })
    expect(task.origin).toMatchObject({ kind: "user", explicitSkill: input.explicitSkill })
    expect((await host.createWork(input)).work.id).toBe(work.id)
    expect(host.listWorks(bot.id, undefined, "设计", a.mainThreadId!).items.map(w => w.id)).toEqual([work.id])
    expect(host.listWorks(bot.id, undefined, "", b.mainThreadId!).items).toEqual([])
    expect(host.listWorks(bot.id).items).toEqual([])
    await expect(host.createWork({ ...input, operationId: "mismatch", projectMainThreadId: b.mainThreadId! })).rejects.toThrow()
    await expect(host.createWork({ ...input, operationId: "no-project", workspace: undefined })).rejects.toThrow()
    const next = { botId: bot.id, requestId: "retarget", workId: work.id, message: "继续",
      explicitSkill: input.explicitSkill, skillDraftFromMain: true as const, skillDraftSourceThreadId: a.mainThreadId! }
    expect(await host.sendDesktopMessage(next)).toMatchObject({ workId: work.id, spaceId: a.spaceId })
    for (const skillDraftSourceThreadId of [b.mainThreadId!, bot.threadId])
      expect(() => host.sendDesktopMessage({ ...next, skillDraftSourceThreadId })).toThrow("来源")
  })

  it("S01 项目主会话交办继承项目身份，请求回执与任务查询隔离", async () => {
    const f = fixture()
    await f.host.setProjectConfig("alpha", f.bot.id)
    await f.host.setProjectConfig("beta", f.bot.id)
    const input = { botId: f.bot.id, requestId: "same-request", message: "检查本项目的交付" }
    const main = await f.host.sendProjectMessage("alpha", input)
    const config = f.host.getProjectConfig("alpha")!
    expect(main).toMatchObject({ spaceId: config.spaceId, threadId: config.mainThreadId })
    await expect(f.host.sendProjectMessage("beta", input)).rejects.toThrow("请求标识")
    await vi.waitFor(() => expect(f.controls.has(main.id)).toBe(true))
    const receipt = await f.host.createWork({
      botId: f.bot.id, operationId: "chat-assignment", title: "交付检查", goal: "检查审批单"
    }, { taskId: main.id, callId: "dispatch", key: "dispatch" })
    expect(receipt.work).toMatchObject({ projectId: "alpha", spaceId: config.spaceId, entityType: "harness_project", entityId: "alpha", audienceKey: `space:${config.spaceId}`, taskOriginKind: "chat",
      parentThreadId: main.threadId, completionPolicy: "bot_review" })
    expect(f.store.getTask(receipt.task.id).spaceId).toBe(config.spaceId)
    const other = await f.host.sendProjectMessage("beta", { ...input, requestId: "other-request" })
    await vi.waitFor(() => expect(f.controls.has(other.id)).toBe(true))
    expect(() => f.store.assertWorkAudience(f.store.getTask(other.id), receipt.work.id)).toThrow("受众")
    expect(f.host.workTargets(other.id).items).toEqual([])
    const manual = await f.draft("same-name", { projectId: "alpha" })
    const otherCard = await f.draft("same-name-other", { projectId: "beta" })
    expect(f.store.namedWorksForModel("different-bot", `space:${config.spaceId}`, ["交付检查"]).items.map(item => item.workId))
      .toEqual([manual.id, receipt.work.id])
    expect(f.store.namedWorksForModel(f.bot.id, `space:${other.spaceId}`, ["交付检查"]).items.map(item => item.workId))
      .toEqual([otherCard.id])
  })

  it.each(["desktop", "forwarded"] as const)("S02 审核中经 %s 追问：直聊保留审核，主聊天 bot_work_send 自动流转回进行中", async (route) => {
    const f = fixture()
    const draft = await f.draft("follow-up")
    await f.host.startWork(op(draft, "start"))
    const original = await f.ready(draft)
    await f.settle(original, delivery)
    const review = f.store.getBoardWork(draft.id)
    let submit: () => BotTask | Promise<BotTask>
    if (route === "desktop") {
      submit = () => f.host.sendDesktopMessage({
        botId: f.bot.id, workId: draft.id, requestId: "review-follow-up", message: "请补齐附件"
      })
    } else {
      const source = f.host.send({ botId: f.bot.id, requestId: "parent", message: "请转达补齐附件" })
      await vi.waitFor(() => expect(f.store.getTask(source.id).state).toBe("running"))
      submit = () => f.host.sendWork({ taskId: source.id, callId: "forward", key: "forward" },
        draft.id, "请补齐附件", review.version)
    }
    const queued = await submit()
    if (route === "desktop") {
      expect(queued).toMatchObject({ claimedBoardEpoch: 1, boundBoardStatus: "in_review" })
      expect(f.store.getBoardWork(draft.id).reviewInfo).toEqual(review.reviewInfo)
    } else {
      expect(queued).toMatchObject({ claimedBoardEpoch: 2, boundBoardStatus: "in_progress" })
      expect(f.store.getBoardWork(draft.id)).toMatchObject({ boardStatus: "in_progress", boardEpoch: 2, reviewInfo: null })
      expect((await submit()).id).toBe(queued.id)
    }
    const revision = await f.ready(draft)
    expect(revision.task.id).toBe(queued.id)
    if (route === "desktop") {
      f.host.reportBoardOutcome(queued.id, { status: "in_progress", summary: "开始补齐附件" })
    }
    new BotWorkBoardLifecycle(f.store).settle(original.task, "completed", now, delivery)
    expect(f.store.getBoardWork(draft.id)).toMatchObject({ boardStatus: "in_progress", boardEpoch: 2, reviewInfo: null })
    await f.settle(revision, delivery)
    expect(f.store.getBoardWork(draft.id).boardStatus).toBe("in_review")
  })

  it("未启动草稿可安全读取、取消和删除，活动与未读状态保持为空", async () => {
    const f = fixture()
    await f.host.setProjectConfig("alpha", f.bot.id)
    const draft = await f.draft("never-started", { projectId: "alpha" })
    expect(native.threads.has(draft.threadId)).toBe(false)
    expect(await f.host.board.get(draft.id)).toMatchObject({ threadInitialized: false, boardStatus: "todo" })
    const page = await f.host.board.query({ scope: "project", projectId: "alpha" })
    expect(page.todo.items).toMatchObject([{ id: draft.id, boardStatus: "todo" }])
    expect(page.todo.items[0].activity).toBeUndefined()
    expect(await f.host.board.sidebar()).toMatchObject({ allActiveCount: 1, runningCount: 0, attentionCount: 0 })
    expect(() => verifiedWorkResultThread(draft)).toThrow("原任务会话已变化")
    expect(() => verifyWorkThreadMetadata(draft, native.threads.get(draft.parentThreadId)!)).toThrow("身份不一致")
    const cancelled = await f.host.cancelWork(op(draft, "cancel-draft"))
    expect(cancelled).toMatchObject({ boardStatus: "cancelled", threadInitialized: false })
    const deleted = await f.host.removeWork({
      botId: f.bot.id, workId: cancelled.id, threadId: cancelled.threadId,
      audienceKey: cancelled.audienceKey, version: cancelled.version, incarnation: null
    }, async (readWork, ready) => {
      expect(readWork().threadInitialized).toBe(false)
      ready()
      return undefined
    }, () => {})
    expect(deleted).toEqual({ botId: f.bot.id, workId: draft.id, state: "deleted" })
    expect((await f.host.board.query({ scope: "all" })).cancelled.items).toEqual([])
    expect(f.store.recentTasks().filter(task => task.workId === draft.id)).toEqual([])
    expect(native.threads.has(draft.threadId)).toBe(false)
  })

  it("草稿可修改目标，启动后只允许改标题或同步开关", async () => {
    const f = fixture()
    const draft = await f.draft("goal")
    await expect(f.draft("advanced", { allowedSkillNames: [] })).rejects.toThrow("参数无效")
    const edited = await f.host.updateBoardWorkMeta({ ...op(draft, "edit-goal"), meta: { goal: "更正任务目标" } })
    expect(edited.goal).toBe("更正任务目标")
    await f.host.startWork(op(edited, "start"))
    const current = f.store.getBoardWork(draft.id)
    await expect(f.host.updateBoardWorkMeta({ ...op(current, "goal"), meta: { goal: "再次更正" } })).rejects.toThrow("新消息")
    expect(() => f.host.updateBoardWorkMeta({ ...op(current, "skills"), meta: { allowedSkillNames: [] } })).toThrow("参数无效")
    expect(f.store.getBoardWork(draft.id).goal).toBe("更正任务目标")
  })

  it.each(["APPROVED", "ACCEPTED", "wrong_project", "stale_success"])("S03 仅结单于本轮确定性证据 %s", async outcome => {
    const f = fixture()
    const verifier = vi.fn(() => outcome === "APPROVED"
      ? { verified: true, evidence: "实时查询确认项目甲审批单 A-19 已批准" }
      : { verified: false, reason: `实时核验未通过：${outcome}` })
    f.host.registerCompletionVerifier("approvals", verifier)
    const work = await f.autoDraft("auto", "approvals")
    await f.host.startWork(op(work, "start"))
    let lastSuccessAt: number | undefined
    if (outcome === "stale_success") {
      await f.settle(await f.ready(work), { status: "in_progress", summary: "上轮读取审批成功，仍在受理" })
      lastSuccessAt = f.store.getBoardWork(work.id).lastCheck!.lastSuccessAt
      f.host.send({ botId: f.bot.id, workId: work.id, requestId: "retry-verification", message: "再次查询" })
    }
    await f.settle(await f.ready(work), complete)
    expect(verifier).toHaveBeenCalledOnce()
    const current = f.store.getBoardWork(work.id)
    expect(current.boardStatus).toBe(outcome === "APPROVED" ? "done" : "in_progress")
    expect(current.boardEpoch).toBe(1)
    expect(current.lastCheck?.status).toBe(outcome === "APPROVED" ? "ready_for_review" : "failed")
    if (outcome === "stale_success") expect(current.lastCheck?.lastSuccessAt).toBe(lastSuccessAt)
  })

  it("S03 校验器确认通过但未返回依据时，使用本轮上报的有效依据结单", async () => {
    const f = fixture()
    const verifier = vi.fn(() => ({ verified: true }))
    f.host.registerCompletionVerifier("approvals", verifier)
    const work = await f.autoDraft("reported-evidence", "approvals")
    await f.host.startWork(op(work, "start"))
    await f.settle(await f.ready(work), complete)
    expect(verifier).toHaveBeenCalledWith(expect.objectContaining({ reportedEvidence: complete.evidence }))
    expect(f.store.getBoardWork(work.id)).toMatchObject({
      boardStatus: "done", state: "completed", lastCheck: { evidence: complete.evidence }
    })
  })

  it("S03 存在未完成后台工作时保留核查而不结单", async () => {
    const f = fixture({ pending: true })
    f.host.registerCompletionVerifier("approvals", () => ({ verified: true, evidence: "项目甲 A-19 实时终态核验" }))
    const work = await f.autoDraft("pending", "approvals")
    await f.host.startWork(op(work, "start"))
    await f.settle(await f.ready(work), complete)
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardStatus: "in_progress", lastCheck: { status: "failed" } })
  })

  it("S04 改名和同步开关保持代次，取消拒绝迟到结算和旧聊天继续", async () => {
    const f = fixture()
    const work = await f.draft("cancel")
    await f.host.startWork(op(work, "start"))
    const control = await f.ready(work)
    const changed = await f.host.updateBoardWorkMeta({ ...op(f.store.getBoardWork(work.id), "meta"),
      meta: { title: "更新标题", syncToGroup: false } })
    expect(changed.boardEpoch).toBe(1)
    await f.settle(control, delivery)
    const review = f.store.getBoardWork(work.id)
    expect(review).toMatchObject({ boardEpoch: 1, boardStatus: "in_review", title: "更新标题", syncToGroup: false })
    const cancelled = await f.host.cancelWork(op(review, "cancel"))
    expect(await f.host.cancelWork(op(review, "cancel"))).toEqual(cancelled)
    new BotWorkBoardLifecycle(f.store).settle(control.task, "completed", now, complete)
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardStatus: "cancelled", boardEpoch: 2, state: "completed" })
    expect(() => f.store.changeWork(f.bot.id, work.id, cancelled.version, "continue", "continue")).toThrow("任务已取消")
    const source = f.host.send({ botId: f.bot.id, requestId: "follow-up", message: "继续" })
    await vi.waitFor(() => expect(f.store.getTask(source.id).state).toBe("running"))
    expect(() => f.store.sendWork({ taskId: source.id, callId: "send", key: "send" },
      work.id, "继续", cancelled.version)).toThrow("任务已取消")
  })

  it("S04 取消发生在外部校验返回前，迟到的已验证结果保留取消终态", async () => {
    const f = fixture()
    let finishVerification!: (result: { verified: boolean; evidence: string }) => void
    const verifier = vi.fn(() => new Promise<{ verified: boolean; evidence: string }>(resolve => { finishVerification = resolve }))
    f.host.registerCompletionVerifier("approvals", verifier)
    const work = await f.autoDraft("late", "approvals")
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    f.host.reportBoardOutcome(run.task.id, complete)
    run.resolve({ state: "completed", result: "有待校验的结论" })
    await vi.waitFor(() => expect(verifier).toHaveBeenCalledOnce())
    await f.host.cancelWork(op(f.store.getBoardWork(work.id), "cancel"))
    finishVerification({ verified: true, evidence: "远程审批单 A-19 已批准" })
    await vi.waitFor(() => expect(f.store.getTask(run.task.id).state).toBe("cancelled"))
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardEpoch: 2, boardStatus: "cancelled", lastCheck: null })
  })

  it("将项目任务的 Git 提交确认留在进行中并计入待我介入", async () => {
    const f = fixture({ gitApproval: true })
    await f.host.setProjectConfig("alpha", f.bot.id)
    const work = await f.draft("git-approval", { projectId: "alpha" })
    await f.host.startWork(op(work, "start-git"))
    const { task } = await f.ready(work)
    const requestId = "space-git-commit"
    const threadId = task.threadId
    const resolve = vi.fn()
    approvalDecisionBroker.register({
      threadId, runtimeThreadId: threadId, resolve,
      request: {
        id: requestId, operation: "git_commit", tool_call: { id: "git", name: "execute", args: {} },
        allowed_decisions: ["approve", "reject"], allowed_approval_types: ["approve", "reject"],
        cwd: "/workspace", safety_level: "needs_approval"
      }
    })
    try {
      expect(await f.host.board.get(work.id)).toMatchObject({ boardStatus: "in_progress", pendingApprovalRequestId: requestId })
      expect(await f.host.board.sidebar()).toMatchObject({ attentionCount: 1, runningCount: 0 })
      expect(f.host.pendingWorkQuestions(f.bot.id)).toEqual([])
      approvalDecisionBroker.claimGitCommit(threadId, requestId)!.complete("fix: approved")
      expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ commitResult: { success: true, commitMessage: "fix: approved" } }))
      expect(await f.host.board.get(work.id)).toMatchObject({ boardStatus: "in_progress", pendingApprovalRequestId: null })
      expect(await f.host.board.sidebar()).toMatchObject({ attentionCount: 0 })
    } finally {
      approvalDecisionBroker.unregister(requestId)
    }
  })

  it.each([true, false])("S05 审批用实时角标，待答问题保留阻塞，先提问=%s", async questionFirst => {
    const f = fixture()
    const work = await f.draft("wait")
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    const question = () => {
      f.questions.set(run.task.id, {
        requestId: "question", threadId: run.task.threadId, botTaskId: run.task.id, questions: [], createdAt: "2031-01-01 08:00:00"
      })
      run.waiting(true)
    }
    const approval = () => { f.approvals.add("approval"); f.approvalChanged(); run.waiting(true) }
    if (questionFirst) {
      question()
      expect(f.store.getBoardWork(work.id).blockedInfo?.kind).toBe("user_input")
      approval()
    } else {
      approval()
      const attention = await f.host.board.query({ scope: "attention" })
      expect(attention.in_progress.items).toMatchObject([{ id: work.id, pendingApprovalRequestId: "approval" }])
      expect(await f.host.board.get(work.id)).toMatchObject({
        boardStatus: "in_progress", reviewInfo: null, pendingApprovalRequestId: "approval", boardEpoch: 1
      })
      expect(await f.host.board.sidebar()).toMatchObject({ attentionCount: 1, runningCount: 0 })
      question()
    }
    expect(await f.host.board.get(work.id)).toMatchObject({
      boardStatus: "blocked", blockedInfo: { kind: "user_input", requestId: "question" },
      pendingApprovalRequestId: "approval", boardEpoch: 1
    })
    expect((await f.host.board.sidebar()).attentionCount).toBe(1)

    const queued = await f.host.sendDesktopMessage({
      botId: f.bot.id, workId: work.id, requestId: "while-waiting", message: "另一个补充说明"
    })
    expect(f.store.workDispatchToken(queued.id)).toBeNull()
    expect(f.store.getTask(queued.id).state).toBe("queued")
    expect(f.questions.get(run.task.id)?.requestId).toBe("question")
    f.approvals.clear()
    f.approvalChanged()
    run.waiting(false)
    expect(await f.host.board.get(work.id)).toMatchObject({
      boardStatus: "blocked", blockedInfo: { kind: "user_input", requestId: "question" },
      pendingApprovalRequestId: null, boardEpoch: 1
    })
    f.questions.clear()
    run.waiting(false)
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardStatus: "in_progress", boardEpoch: 1, blockedInfo: null })
    expect(f.store.workDispatchToken(queued.id)).not.toBeNull()
    await f.settle(run)
    const resumed = await f.ready(work)
    expect(resumed.task).toMatchObject({ id: queued.id, claimedBoardEpoch: 1, boundBoardStatus: "in_progress" })
    await f.settle(resumed, delivery)
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardStatus: "in_review", boardEpoch: 1 })
  })

  it("S05 等待外部与 unchanged 保留进行中，异常执行落入阻塞", async () => {
    const f = fixture({ publication: true })
    await f.host.setProjectConfig("alpha", f.bot.id)
    const work = await f.draft("external", { projectId: "alpha" })
    await f.host.startWork(op(work, "start"))
    const run = await f.ready(work)
    const tool = createBotWorkTools(run.task, () => f.host, new AbortController().signal, undefined, true)
      .find(t => t.name === "bot_work_report_outcome")!
    const response = await tool.invoke({ type: "tool_call", name: tool.name, id: "wait", args: {
      status: "in_progress", summary: "等待审批人确认", waitingExternal: true, waitingOn: "财务审批"
    } })
    expect(JSON.stringify(response)).toContain("recorded")
    await f.settle(run)
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardStatus: "in_progress",
      lastCheck: { status: "waiting_external", waitingOn: "财务审批" } })
    expect(f.store.getBoardWork(work.id).resultConclusion).toBeUndefined()
    expect(native.write).not.toHaveBeenCalled()
    expect((await f.host.board.sidebar()).attentionCount).toBe(0)
    const unchanged = await f.draft("unchanged")
    await f.host.startWork(op(unchanged, "unchanged"))
    await f.settle(await f.ready(unchanged), { status: "in_progress", summary: "今日无变化" })
    expect(f.store.getBoardWork(unchanged.id).boardStatus).toBe("in_progress")
    const failure = await f.draft("failure")
    await f.host.startWork(op(failure, "failure"))
    const failed = await f.ready(failure)
    failed.resolve({ state: "failed", error: "连接超时" })
    await vi.waitFor(() => expect(f.store.getBoardWork(failure.id)).toMatchObject({
      boardStatus: "blocked", blockedInfo: { kind: "execution_failed", reason: "连接超时" }
    }))
  })

  it("distinguishes empty Feature inspections from project deletion and releases only a history-free owner", async () => {
    const f = fixture({ acquire: false })
    await f.host.setProjectConfig("alpha", f.bot.id)
    const config = await f.host.ensureProjectMainThread("alpha")
    f.host.reconcileProjectFeatures("alpha", new Set())
    expect(f.host.getProjectConfig("alpha")).toEqual(config)
    const inFlight = f.host.setProjectConfig("alpha", f.bot.id)
    // An in-flight project lookup may still return its pre-deletion view.
    harnessProjectDeleted("alpha")
    f.host.reconcileProjectFeatures("alpha", new Set(), true)
    await expect(inFlight).rejects.toThrow("删除")
    f.projects.shift()
    expect(f.host.getProjectConfig("alpha")).toBeNull()
    // A binding left by older versions can also be explicitly released after deletion.
    f.store.setProjectConfig("alpha", f.bot.id)
    await f.host.clearProjectConfig("alpha")
    await expect(f.host.remove(f.bot.id, f.bot.version, async () => {})).resolves.toBeUndefined()
  })

  it("S06 归档与移出项目列表保留调度、队列及任务操作，Bot 删除仍受保护", async () => {
    const f = fixture({ acquire: false })
    await f.host.setProjectConfig("alpha", f.bot.id)
    const work = await f.draft("history", { projectId: "alpha" })
    await f.host.startWork(op(work, "start"))
    expect(() => f.store.beginDeletion(f.bot.id, f.bot.version)).toThrow("仍绑定项目")
    const schedule = { id: "schedule", botId: f.bot.id, workId: work.id, version: 1, enabled: true,
      nextRunAt: null, frequency: "interval" }
    f.db.run("INSERT INTO bot_schedules(id,bot_id,payload) VALUES(?,?,?)", [schedule.id, f.bot.id, JSON.stringify(schedule)])
    f.store.transitionBoardStatusWithCas(work.id, 1, "in_progress", "blocked",
      { blocked: { kind: "business", reason: "需要确认", sinceAt: now } })
    expect((await f.host.board.sidebar()).attentionCount).toBe(1)
    f.projects[0].archived = true
    expect(f.store.schedules()).toEqual([schedule])
    expect(await f.host.board.sidebar()).toMatchObject({ attentionCount: 0,
      historyProjects: [{ projectId: "alpha", archived: true }] })
    expect((await f.host.board.query({ scope: "project", projectId: "alpha" })).blocked.items[0].id).toBe(work.id)
    f.projects.shift()
    f.host.reconcileProjectFeatures("alpha", new Set(), true)
    expect(f.host.getProjectConfig("alpha")?.hasTaskHistory).toBe(true)
    const history = await f.host.board.query({ scope: "archived_history", projectId: "alpha" })
    expect(history.blocked.items[0]).toMatchObject({ id: work.id, taskKey: "PROJ-1" })
    expect(f.store.recentTasks().find(task => task.workId === work.id)?.state).toBe("queued")
    expect(f.store.schedules()).toEqual([schedule])
    const renamed = await f.host.updateBoardWorkMeta({ ...op(f.store.getBoardWork(work.id), "historical"),
      meta: { title: "历史项目交付" } })
    expect(renamed).toMatchObject({ title: "历史项目交付", taskKey: "PROJ-1", boardStatus: "blocked" })
  })

  it("项目聊天任务附件补齐 projectMainThreadId，外部 IM 群任务跳过，手动任务定时/通知来源也保存附件", async () => {
    const file = { name: "项目报告.md", filePath: "/workspace/项目报告.md", attachmentPath: "/retained/项目报告.md", size: 12 }
    const f = fixture({ publication: true })
    await f.host.setProjectConfig("alpha", f.bot.id)
    const main = await f.host.sendProjectMessage("alpha", { botId: f.bot.id, requestId: "proj-chat-attach", message: "生成项目报告" })
    await vi.waitFor(() => expect(f.controls.has(main.id)).toBe(true))
    f.host.recordPreparedInput(main.id, main.id, main.message)
    const { work } = await f.host.createWork(
      { botId: f.bot.id, operationId: "proj-chat-attach", title: "项目报告", goal: "输出项目报告" },
      { taskId: main.id, callId: "create-report", key: "create-report", delivery: { requiredFiles: [file.name] } }
    )
    f.controls.get(main.id)!.resolve({ state: "completed", result: "已派工" })
    await vi.waitFor(() => expect(f.store.getTask(main.id).state).toBe("completed"))
    const run = await f.ready(work)
    f.store.recordWorkResultEvidence(run.task.id, { callId: "deliver-proj", files: [file], assistantMessageId: "assistant-proj" })
    f.host.addBoardComment(run.task.id, { requestKey: "report", body: "项目报告已生成" })
    expect((await f.host.board.get(work.id)).attachments).toBeUndefined()
    expect(f.host.boardTimeline(work.id).items).toEqual([])
    await f.settle(run, delivery)
    await vi.waitFor(() => expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_review"))
    const config = f.host.getProjectConfig("alpha")!
    const boardWork = await f.host.board.get(work.id)
    expect(boardWork.attachments).toEqual([{
      file,
      source: {
        threadId: work.threadId, assistantMessageId: "assistant-proj", callId: "deliver-proj", fileIndex: 0,
        projectMainThreadId: config.mainThreadId!
      }
    }])
    expect(f.store.desktopDeliveryWorks(work.threadId, boardWork.attachments![0].source.projectMainThreadId).map(w => w.id))
      .toContain(work.id)
    expect(f.host.boardTimeline(work.id).items[0]).toMatchObject({ body: "项目报告已生成", attachments: boardWork.attachments })
    await f.host.commentBoardWork({ ...op(boardWork, "sources"), message: "附上来源" })
    const answer = await f.ready(work)
    const extra = { ...file, attachmentPath: "/retained/new/项目报告.md" }
    f.host.recordBoardDelivery(answer.task.id, { files: [extra], callId: "more", messageId: "extra" })
    await f.settle(answer)
    const all = (await f.host.board.get(work.id)).attachments
    expect(all?.map(item => item.file)).toEqual([extra, file])
    expect(all?.[0].source.projectMainThreadId).toBe(config.mainThreadId)
    expect(f.host.boardTimeline(work.id).items.at(-1)?.attachments).toEqual(all?.slice(0, 1))
    expect(f.store.boardAttachments({
      ...boardWork,
      source: {
        transport: "im", bindingId: "b", grantVersion: 1, conversationId: "c",
        audienceKey: "im:b", eventId: "e", messageId: "m", senderId: "s"
      }
    })).toBeUndefined()

    const manual = await f.draft("manual-origin-attachments")
    await f.host.startWork(op(manual, "start"))
    await f.settle(await f.ready(manual))
    for (const origin of [
      { kind: "schedule" as const, scheduleId: "sched-1" },
      { kind: "notification" as const, notificationKind: "command" as const, key: "cmd-1" }
    ]) {
      const queued = f.store.enqueue({ botId: f.bot.id, workId: manual.id, requestId: `origin-${origin.kind}`, message: "保存附件" }, origin)
      f.store.transition(queued.id, "running")
      f.store.settle(queued.id, "completed", null, "已生成附件")
      const savedFile = { name: `${origin.kind}.md`, filePath: `/workspace/${origin.kind}.md`, attachmentPath: `/retained/${origin.kind}.md`, size: 5 }
      const savedSource = { threadId: manual.threadId, assistantMessageId: `msg-${origin.kind}`, callId: `call-${origin.kind}`, fileIndex: 0 }
      new BotWorkBoardLifecycle(f.store).settle(f.store.getTask(queued.id), "completed", now, undefined, {
        attachments: [{ file: savedFile, source: savedSource }]
      })
      const attachments = (await f.host.board.get(manual.id)).attachments
      expect(attachments?.[0]).toEqual({ file: savedFile, source: savedSource })
      expect(attachments).toHaveLength(origin.kind === "schedule" ? 1 : 2)
    }
  })

  it("暂存评论支持新 requestKey 覆盖更新，运行中途 steering 重置暂存评论与结单意图", async () => {
    const f1 = fixture({ publication: true })
    const { work: w1 } = await f1.host.createWork({ botId: f1.bot.id, operationId: "overwrite-comment", title: "覆盖", goal: "输出分析" })
    const run1 = await f1.ready(w1)
    f1.host.addBoardComment(run1.task.id, { requestKey: "k1", body: "初版评论" })
    expect(() => f1.host.addBoardComment(run1.task.id, { requestKey: "k1", body: "同 key 冲突" })).toThrow("不同内容")
    f1.host.addBoardComment(run1.task.id, { requestKey: "k2", body: "修正后评论" })
    await f1.settle(run1, delivery)
    await vi.waitFor(() => expect(f1.store.getBoardWork(w1.id).boardStatus).toBe("in_review"))
    expect(f1.host.boardTimeline(w1.id).items.map(e => e.toStatus || e.body)).toEqual(["修正后评论", "in_review"])

    native.write.mockClear()
    const f2 = fixture({ publication: true, steer: true })
    const { work: w2 } = await f2.host.createWork({ botId: f2.bot.id, operationId: "steer-reset", title: "分析", goal: "输出分析" })
    const run2 = await f2.ready(w2)
    f2.host.addBoardComment(run2.task.id, { requestKey: "k1", body: "转向前的旧评论" })
    f2.store.recordBoardReviewIntent(run2.task, "ready_for_review", "转向前的旧结论")
    const supplement = f2.host.send({
      botId: f2.bot.id, workId: w2.id, requestId: "steer-msg", message: "顺便补充第三章"
    })
    f2.host.onSteeringReady(run2.task.id)
    await vi.waitFor(() => expect(f2.store.getTask(supplement.id).injectedInto).toBe(run2.task.id))
    await f2.settle(run2)
    await vi.waitFor(() => expect(native.write).toHaveBeenCalled())
    expect(f2.host.boardTimeline(w2.id).items).toEqual([])
    expect(f2.store.getBoardWork(w2.id).boardStatus).toBe("in_progress")
  })

  it.each(["failed", "interrupted", "outcome_unknown"] as const)(
    "in_review 答疑遇到 %s 时保持审核中与原交付信息，不流转为已阻塞", async state => {
      const f = fixture()
      const work = await f.draft(`qa-fail-${state}`)
      await f.host.startWork(op(work, "start"))
      await f.settle(await f.ready(work), delivery)
      const before = f.store.getBoardWork(work.id)
      await f.host.commentBoardWork({ ...op(before, "ask"), message: "请解释第二条" })
      const qa = await f.ready(work)
      if (state === "interrupted") {
        new BotWorkBoardLifecycle(f.store).settle(qa.task, state, now, undefined, { error: "临时中断" })
        qa.resolve({ state: "completed" })
        await vi.waitFor(() => expect(f.store.getTask(qa.task.id).state).toBe("completed"))
      } else {
        qa.resolve({ state, error: "临时中断" })
        await vi.waitFor(() => expect(f.store.getTask(qa.task.id).state).toBe(state))
      }
      const after = f.store.getBoardWork(work.id)
      expect(after.boardStatus).toBe("in_review")
      expect(after.reviewInfo).toEqual(before.reviewInfo)
      expect(after.blockedInfo).toBeNull()
    }
  )

  it("子会话主动报阻塞时释放暂存评论，主 Bot 驳回误判完成草稿时不释放评论", async () => {
    const f1 = fixture({ publication: true, reviewKind: "blocked" })
    const { work: w1 } = await f1.host.createWork({ botId: f1.bot.id, operationId: "self-blocked", title: "自报阻塞", goal: "核对" })
    const run1 = await f1.ready(w1)
    f1.host.addBoardComment(run1.task.id, { requestKey: "block-note", body: "缺少接口权限，请授权" })
    await f1.settle(run1, { status: "blocked", summary: "缺少权限", blockedReason: "缺少接口权限", actionHint: "开通权限" })
    await vi.waitFor(() => expect(f1.store.getBoardWork(w1.id).boardStatus).toBe("blocked"))
    expect(f1.host.boardTimeline(w1.id).items.map(e => e.toStatus || e.body)).toEqual(["缺少接口权限，请授权", "blocked"])

    const f2 = fixture({ publication: true, reviewKind: "blocked" })
    const { work: w2 } = await f2.host.createWork({ botId: f2.bot.id, operationId: "rejected-draft", title: "被驳回草稿", goal: "核对" })
    const run2 = await f2.ready(w2)
    f2.host.addBoardComment(run2.task.id, { requestKey: "bad-draft", body: "误判完成的草稿评论" })
    await f2.settle(run2, delivery)
    await vi.waitFor(() => expect(f2.store.getBoardWork(w2.id).boardStatus).toBe("blocked"))
    expect(f2.host.boardTimeline(w2.id).items.map(e => e.toStatus || e.body)).toEqual(["blocked"])
  })

  it("publishWorkResult 触发看板里程碑时抑制主聊天重复通知，未触发里程碑时保留主聊天兜底通知", async () => {
    const f1 = fixture({ publication: true })
    const { work: w1 } = await f1.host.createWork({ botId: f1.bot.id, operationId: "milestone-dedupe", title: "交付", goal: "交付" })
    await f1.settle(await f1.ready(w1), delivery)
    await vi.waitFor(() => expect(f1.store.getBoardWork(w1.id).boardStatus).toBe("in_review"))
    expect(f1.notifyBoardHandoff).toHaveBeenCalledTimes(1)
    expect(native.attention).not.toHaveBeenCalled()
    expect(native.notify).not.toHaveBeenCalled()

    native.attention.mockClear()
    native.notify.mockClear()
    const f2 = fixture({ publication: true })
    const { work: w2 } = await f2.host.createWork({ botId: f2.bot.id, operationId: "no-milestone", title: "阶段汇报", goal: "汇报" })
    await f2.settle(await f2.ready(w2))
    await vi.waitFor(() => expect(native.write).toHaveBeenCalledTimes(2))
    expect(f2.store.getBoardWork(w2.id).boardStatus).toBe("in_progress")
    expect(f2.notifyBoardHandoff).not.toHaveBeenCalled()
    expect(native.attention).toHaveBeenCalledTimes(1)
    expect(native.notify).toHaveBeenCalledTimes(1)
  })
})
