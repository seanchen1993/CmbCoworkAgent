import { expect, it } from "vitest"
import type { BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkSummary } from "../../../../shared/bots/work"
import { botRecentActivity, recentConversationTurns } from "./recent-activity"

const states = { completed: "已完成" } as Record<BotTask["state"], string>
const work = {
  botId: "bot", id: "w", threadId: "task", parentThreadId: "main", title: "检查部署",
  resultConclusion: { kind: "reported", summary: "<think>不展示</think>已核对 **3 个**页面" },
  state: "active", executionState: "completed", updatedAt: 10
} as BotWorkSummary
const result = {
  id: "result", botId: "bot", threadId: "main", updatedAt: 16, state: "completed",
  message: "任务有新结果 · 原任务", origin: { kind: "work_result", workId: work.id, workTitle: "原任务" }
} as BotTask

it("combines review and publication into one current, navigable result even for identical titles", () => {
  const other = { ...work, id: "w2", threadId: "task2", activity: { updatedAt: 12, preview: "校验中" } } as BotWorkSummary
  const turns = recentConversationTurns([
    { ...result, id: "review", updatedAt: 11 }, result,
    { ...result, id: "user", message: "进展如何", origin: { kind: "user" }, updatedAt: 14 }
  ], "bot", "main", "desktop")
  expect(turns).toHaveLength(2)
  const entries = botRecentActivity(turns, [work, other, work], "bot", "main", "desktop", states)
  expect(entries.map(entry => entry.id)).toEqual(["w", "user", "w2"])
  expect(entries[0]).toMatchObject({ title: "检查部署", time: 16, work, detail: "已核对 3 个页面" })
  expect(entries[1].title).toBe("进展如何")
  expect(entries[1].work).toBeUndefined()
})

it("does not expose internal events, detached tasks or unrelated groups when a result is missing", () => {
  const turns = recentConversationTurns([result, { ...result, threadId: "other" }], "bot", "main", "desktop")
  const group = { ...work, threadContext: { groupScopeId: "pay" } } as BotWorkSummary
  expect(botRecentActivity(turns, [group, { ...work, botId: "other" }, { ...work, parentThreadId: "other" },
    { ...work, deletionCommitted: true }], "bot", "main", "desktop", states)).toEqual([])
  const groupTurns = recentConversationTurns([{ ...result, threadContext: group.threadContext }], "bot", "main", "im:pay")
  expect(botRecentActivity(groupTurns, [work, group], "bot", "main", "im:pay", states)[0].work).toBe(group)
  expect(botRecentActivity(groupTurns, [group], "bot", "main", "im:other", states)).toEqual([])
})

it("keeps a question about a task on its existing activity, not a second completed job", () => {
  const question: BotTask = { ...result, id: "question", updatedAt: 25, message: "进展如何？",
    origin: { kind: "user", workReference: { botId: "bot", workId: work.id, threadId: work.threadId,
      parentThreadId: "main", title: work.title } } }
  const turns = recentConversationTurns([result, question], "bot", "main", "desktop")
  const entries = botRecentActivity(turns, [work], "bot", "main", "desktop", states)
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({ work, time: 25, title: work.title, detail: "已核对 3 个页面" })
})
