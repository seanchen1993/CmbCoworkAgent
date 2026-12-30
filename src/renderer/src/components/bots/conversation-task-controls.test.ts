import { describe, expect, it } from "vitest"
import { getConversationTaskLifecycleAction } from "@/lib/bot/work-status"

describe("旧会话任务菜单", () => {
  it("已取消的任务即使已停止或已完成也没有继续处理动作", () => {
    for (const state of ["active", "completed"] as const) {
      expect(getConversationTaskLifecycleAction({ boardStatus: "cancelled", dispatchStopped: true, state })).toBeNull()
    }
  })

  it("保留其他旧会话的完成和续跑操作", () => {
    expect(getConversationTaskLifecycleAction({ state: "active" })).toBe("complete")
    expect(getConversationTaskLifecycleAction({ state: "active", dispatchStopped: true })).toBe("continue")
    expect(getConversationTaskLifecycleAction({ state: "completed" })).toBe("continue")
  })
})
