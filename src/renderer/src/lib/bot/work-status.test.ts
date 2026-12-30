import { describe, expect, it } from "vitest"
import type { BotWorkSummary } from "../../../../shared/bots/work"
import { boardRuntimeLabel, canCompleteFromPreview, resolveBotWorkStatus } from "./work-status"

const work: BotWorkSummary = {
  spaceId: null, projectId: null,
  id: "work",
  botId: "bot",
  threadId: "work-thread",
  parentThreadId: "bot-thread",
  title: "Codex 源码分析",
  state: "active",
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  executionState: null,
  pendingPeers: 0,
  backgroundBusy: false
}

describe("resolveBotWorkStatus", () => {
  it("offers completion only on an idle, open chat assignment", () => {
    const chat = { ...work, taskOriginKind: "chat" as const, boardStatus: "in_review" as const }
    expect(canCompleteFromPreview(chat)).toBe(true)
    expect(canCompleteFromPreview({ ...chat, boardStatus: "in_progress" })).toBe(true)
    for (const fields of [
      { taskOriginKind: "manual" }, { featureSlug: "feature" }, { boardStatus: "blocked" },
      { boardStatus: "done" }, { boardStatus: "cancelled" }, { boardStatus: "todo" }, { dispatchStopped: true },
      { executionState: "running" }, { pendingApprovalRequestId: "approval" }, { resultReviewState: "checking" },
      { executionState: "queued" }, { pendingPeers: 1 }, { backgroundBusy: true }, { deletionPending: true }
    ] satisfies Partial<BotWorkSummary>[]) expect(canCompleteFromPreview({ ...chat, ...fields })).toBe(false)
  })

  it("shows board cancellation ahead of older completion and execution states", () => {
    for (const state of ["active", "completed"] as const) {
      expect(resolveBotWorkStatus({ ...work, state, boardStatus: "cancelled", executionState: "running" }))
        .toEqual({ label: "已取消", tone: "idle", icon: "stopped" })
    }
  })

  it.each([
    ["<think>Internal assessment</think>Files delivered.", "Files delivered."],
    ["<think>All verified: import.mjs fix present, 44 pass / 0 fail", ""],
    ["Files delivered.", "Files delivered."]
  ])("keeps inline reasoning out of result summaries: %s", (raw, visible) => {
    for (const kind of ["reported", "ready", "blocked"] as const) {
      const resultConclusion = { kind, summary: raw }
      const current = { ...work, executionState: "completed" as const, resultConclusion }
      expect(resolveBotWorkStatus(current).summary).toBe(visible)
      expect(resolveBotWorkStatus({ ...current, resultConclusion: { ...resultConclusion, unavailableDependency: true } }).summary)
        .toBe(visible)
      if (kind === "blocked") {
        expect(resolveBotWorkStatus({ ...current, executionState: "failed" }).summary).toBe(visible)
        expect(resolveBotWorkStatus({ ...current, backgroundBusy: true }).summary).toBe(visible)
      }
      expect(resultConclusion.summary).toBe(raw)
    }
  })

  it.each([
    [{ executionState: "running" }, "正在执行"],
    [{ pendingPeers: 1 }, "正在执行"],
    [{ backgroundBusy: true }, "正在执行"],
    [{ resultReviewState: "checking" }, "核查中"],
    [{ resultReviewState: "waiting" }, "等待核查"],
    [{ resultReviewState: "waiting", combiningResults: true }, "等待汇总"],
    [{ resultReviewState: "checking", combiningResults: true }, "正在汇总"],
    [{ executionState: "queued" }, "排队中"],
    [{ userControl: { settling: false, heldInputs: 1 } }, "排队中"],
    [{ executionState: "waiting_user" }, "待你处理"],
    [{ pendingApprovalRequestId: "a", executionState: "running" }, "待你处理"],
    [{ resultNeedsUser: "需要你确认" }, "待你处理"]
  ] satisfies [Partial<BotWorkSummary>, string][])("仅附加当前运行提示 %j", (patch, runtime) => {
    expect(resolveBotWorkStatus({ ...work, ...patch }).label).toBe("进行中 · " + runtime)
  })

  it.each(["completed", "failed", "interrupted", "outcome_unknown"] as const)(
    "执行状态 %s 不改变业务状态", executionState => {
      const resultConclusion = { kind: "reported" as const, summary: "已整理文件" }
      expect(resolveBotWorkStatus({ ...work, executionState, resultConclusion })).toMatchObject({
        label: "进行中", summary: resultConclusion.summary, icon: executionState === "completed" ? "idle" : "alert"
      })
    }
  )

  it("后台服务不产生执行提示，空闲审核与阻塞无重复待处理文案，新的问答不提前结束审核", () => {
    const resultConclusion = { kind: "ready" as const, summary: "报告", backgroundServicesOnly: true as const }
    const current = { ...work, backgroundBusy: true, resultConclusion }
    expect(resolveBotWorkStatus(current)).toMatchObject({ label: "进行中", summary: "报告" })
    expect(boardRuntimeLabel({ ...current, boardStatus: "in_review" })).toBeUndefined()
    expect(resolveBotWorkStatus({ ...current, boardStatus: "in_review" })).toMatchObject({ label: "审核中", tone: "attention", icon: "review" })
    expect(boardRuntimeLabel({ ...work, boardStatus: "blocked", blockedInfo: { kind: "business", reason: "缺权限", sinceAt: 1 } }))
      .toBeUndefined()
    expect(resolveBotWorkStatus({ ...work, boardStatus: "blocked", blockedInfo: { kind: "business", reason: "缺权限", sinceAt: 1 } }))
      .toMatchObject({ label: "已阻塞", tone: "attention", icon: "blocked" })
    expect(resolveBotWorkStatus({ ...current, boardStatus: "in_review", executionState: "running" }))
      .toMatchObject({ label: "审核中 · 正在执行", icon: "running" })
    expect(resolveBotWorkStatus({ ...work, boardStatus: "blocked", executionState: "waiting_user" }))
      .toMatchObject({ label: "已阻塞 · 待你处理", icon: "waiting" })
    expect(resolveBotWorkStatus({ ...current, boardStatus: "in_review", executionState: "queued" }).label)
      .toBe("审核中 · 排队中")
    expect(resolveBotWorkStatus({ ...current, boardStatus: "done" }).label).toBe("已完成")
  })
})
