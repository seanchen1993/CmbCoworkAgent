import { describe, expect, it } from "vitest"
import {
  BOARD_COLUMNS, BOARD_LABELS, ORIGIN_LABELS,
  formatBoardRelativeTime, formatBoardTime, isAgedChatWork, projectBoardCard
} from "./board-format"
import { boardMoveAction } from "./board-actions"
import { boardWork } from "./board-test-fixture"

describe("任务看板展示", () => {
  it("按约定顺序使用六列和三种来源", () => {
    expect(BOARD_COLUMNS.map(status => [status, BOARD_LABELS[status]])).toEqual([
      ["todo", "待办"], ["in_progress", "进行中"], ["in_review", "审核中"],
      ["blocked", "已阻塞"], ["done", "已完成"], ["cancelled", "已取消"]
    ])
    expect(ORIGIN_LABELS).toEqual({ chat: "Bot 创建", manual: "手动创建", feature: "特性卡" })
  })

  it("已结单卡片不再使用审核阶段的摘要", () => {
    for (const boardStatus of ["done", "cancelled"] as const) {
      const card = boardWork({ state: "completed", boardStatus, reviewInfo: { kind: "delivery", summary: "等待验收", sinceAt: 1 } })
      expect(projectBoardCard(card).subtitle).toBe(BOARD_LABELS[boardStatus])
    }
  })

  it("按北京时间格式化午夜和相对日期", () => {
    const midnight = Date.UTC(2026, 11, 1, 16)
    expect(formatBoardTime(midnight + 3_000)).toBe("2026-12-02 00:00:03")
    expect(formatBoardRelativeTime(midnight - 60_000, midnight)).toBe("昨天")
    expect(formatBoardRelativeTime(midnight + 60_000, midnight + 4 * 60_000)).toBe("3 分钟前")
    expect(formatBoardRelativeTime(midnight - 2 * 86_400_000, midnight)).toBe("2 天前")
  })

  it("到满七天仍正常显示，超过七天才收纳聊天交办", () => {
    const updatedAt = Date.UTC(2026, 11, 1)
    const boundary = updatedAt + 7 * 86_400_000
    expect(isAgedChatWork(boardWork({ updatedAt }), boundary)).toBe(false)
    expect(isAgedChatWork(boardWork({ updatedAt }), boundary + 1)).toBe(true)
    for (const taskOriginKind of ["manual", "feature"] as const) {
      expect(isAgedChatWork(boardWork({ updatedAt, taskOriginKind }), boundary + 1)).toBe(false)
    }
  })

  it("本机审批保留进行中，优先于运行副行", () => {
    const work = boardWork({ pendingApprovalRequestId: "approval", executionState: "running" })
    expect(projectBoardCard(work)).toMatchObject({
      approval: "待你批准操作", subtitle: "待你批准本机操作", running: false
    })
    expect(work.boardStatus).toBe("in_progress")
    expect(projectBoardCard({ ...work, pendingApprovalRequestId: null })).toMatchObject({
      approval: null, subtitle: "暂无进展", running: true
    })
  })

  it("展示等待外部、核查、验收、人工控制和阻塞原因", () => {
    const lastCheck = { checkedAt: 1, status: "waiting_external" as const, summary: "待批复", waitingOn: "财务审批" }
    expect(projectBoardCard(boardWork({ lastCheck })).subtitle).toBe("待批复")
    expect(projectBoardCard(boardWork({ lastCheck: { ...lastCheck, status: "progressed" } })).subtitle)
      .toBe("待批复")
    expect(projectBoardCard(boardWork({ boardStatus: "in_review" })).subtitle).toBe("待你验收")
    expect(projectBoardCard(boardWork({ boardStatus: "in_review", reviewInfo: { kind: "delivery", sinceAt: 1, summary: "已经提交报告" } })).subtitle)
      .toBe("已经提交报告")
    for (const [kind, subtitle] of [
      ["user_input", "需要你回答问题"], ["browser", "浏览器等待接管"], ["business", "等待业务确认"]
    ] as const) {
      expect(projectBoardCard(boardWork({ boardStatus: "blocked", blockedInfo: { kind, reason: "等待业务确认", sinceAt: 1 } })).subtitle).toBe(subtitle)
    }
    expect(projectBoardCard(boardWork({ dispatchStopped: true })).subtitle).toBe("已暂停")
    expect(projectBoardCard(boardWork({ userControl: { settling: false, heldInputs: 0 } })).subtitle).toBe("人工接管中")
  })
})

it("拖拽和下拉共用状态操作，不能绕过审批、运行或用户接管", () => {
  const review = boardWork({ boardStatus: "in_review" })
  expect(boardMoveAction(review, "in_progress")).toBe("revise")
  expect(boardMoveAction(review, "done")).toBe("acceptReview")
  expect(boardMoveAction({ ...review, executionState: "running" }, "done")).toBeNull()
  expect(boardMoveAction(boardWork({ pendingApprovalRequestId: "a" }), "done")).toBeNull()
  expect(boardMoveAction(boardWork({ boardStatus: "done" }), "in_progress")).toBe("reopen")
  expect(boardMoveAction(boardWork({ boardStatus: "cancelled" }), "in_progress")).toBeNull()
  expect(boardMoveAction(boardWork({ boardStatus: "blocked",
    blockedInfo: { kind: "browser", reason: "接管", sinceAt: 1 } }), "in_progress")).toBeNull()
})
