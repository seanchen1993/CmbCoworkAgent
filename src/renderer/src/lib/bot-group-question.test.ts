import { describe, expect, it } from "vitest"
import { usesBotGroupMemberThread, type BotTask, type BotTaskState } from "../../../shared/bots/contracts"
import type { UserInputRequest } from "@/types"
import {
  botGroupActiveTasks,
  botGroupBackgroundMembers,
  botGroupQuestion,
  botGroupThreadsById
} from "./bot-group-question"

const task: BotTask = {
  id: "task",
  botId: "member",
  threadId: "group-room-member",
  requestId: "user-turn",
  message: "Choose a format",
  state: "waiting_user",
  error: null,
  createdAt: 1,
  updatedAt: 1,
  origin: { kind: "group", groupId: "room", messageId: "message" }
}
const request: UserInputRequest = {
  requestId: "question",
  threadId: task.threadId,
  createdAt: "2026-10-19T00:00:00Z",
  questions: [{ id: "format", header: "Format", question: "Which format?", options: [] }]
}

describe("group question ownership", () => {
  const group = { id: "room", memberIds: ["member"] }
  const execution: BotTask = {
    ...task,
    threadId: "group-room-member-work-task",
    origin: {
      ...task.origin,
      collaborationExecution: { parentThreadId: task.threadId, title: "审核", goal: "审核第一批" }
    }
  }
  it("keeps member and independent questions separate, including background continuations", () => {
    const other: BotTask = {
      ...execution, id: "other", botId: "former", threadId: "group-room-former-work-other"
    }
    const caller = { ...task, state: "running" as const }
    const resumed: BotTask = {
      ...execution, id: "callback",
      origin: { kind: "notification", notificationKind: "command", sourceTaskId: execution.id, groupId: group.id, key: "done" }
    }
    expect(usesBotGroupMemberThread(task)).toBe(true)
    for (const owner of [execution, resumed]) {
      const inbox = { ...request, botTaskId: owner.id, threadId: owner.threadId }
      expect(usesBotGroupMemberThread(owner)).toBe(false)
      expect(botGroupQuestion(group.id, owner, inbox)).toBe(inbox)
      expect(botGroupQuestion(group.id, caller, inbox)).toBeNull()
      expect(botGroupActiveTasks(group.id, [caller, owner])).toEqual([caller, owner])
      const threads = botGroupThreadsById([group], [caller, owner, other, { ...execution, threadId: "private" }])
      expect([...threads.get(group.id)!]).toEqual([task.threadId, execution.threadId])
    }
  })

  it("keeps a group stoppable beyond the recent task window without following another room or former member", () => {
    const foreign = ["group-other-member-work-task", "group-room-former-work-task", "private"]
    expect(botGroupBackgroundMembers(group, foreign, [])).toEqual([])
    expect(botGroupBackgroundMembers(group, [...foreign, execution.threadId], [])).toEqual([
      { botId: task.botId, threadId: execution.threadId, collaborating: false }
    ])
    const threads = botGroupThreadsById([group], [], [...foreign, execution.threadId])
    expect([...threads.get(group.id)!]).toEqual([task.threadId, execution.threadId])
  })

  it.each(["running", "waiting_user"] as const)(
    "keeps the %s owner selectable after consuming an ordinary group message",
    state => {
      const owner: BotTask = { ...task, id: "owner", state }
      const input: BotTask = { ...task, id: "input", state: "running", injectedInto: owner.id }
      expect(botGroupActiveTasks("room", [input, owner])).toEqual([owner])
      expect(botGroupActiveTasks("room", [owner, input])).toEqual([owner])
      expect(botGroupActiveTasks("room", [input])).toEqual([])
    }
  )

  it.each(["queued", "running", "waiting_user"] as const)(
    "selects the real %s owner instead of its consumed internal feedback",
    (state) => {
      const owner: BotTask = { ...task, id: "owner", state }
      const feedback: BotTask = {
        ...task,
        id: "feedback",
        state: "running",
        origin: {
          kind: "bot",
          fromBotId: "reviewer",
          sourceTaskId: "review",
          rootTaskId: "owner",
          depth: 1,
          expectsReply: false,
          groupId: "room",
          feedbackForTaskId: "owner"
        }
      }
      expect(botGroupActiveTasks("room", [feedback, owner])).toEqual([owner])
      expect(botGroupActiveTasks("room", [owner, feedback])).toEqual([owner])
      expect(botGroupActiveTasks("room", [feedback])).toEqual([])
    }
  )

  it("shows one activity per member and never masks an active question with a queued receipt", () => {
    const queued = { ...task, id: "queued", state: "queued" as const }
    const running = { ...task, id: "running", state: "running" as const }
    const other = { ...task, id: "other", botId: "other-member", threadId: "group-room-other-member" }
    expect(botGroupActiveTasks("room", [queued, running, task, other])).toEqual([task, other])
    expect(botGroupActiveTasks("room", [task, running, queued])).toEqual([task])
  })

  it("does not mix other rooms, private tasks or terminal receipts into room activity", () => {
    expect(
      botGroupActiveTasks("room", [
        { ...task, origin: { kind: "user" } },
        { ...task, origin: { kind: "group", groupId: "other-room", messageId: "m" } },
        { ...task, state: "completed" },
        { ...task, state: "cancelled" },
        { ...task, state: "failed" }
      ])
    ).toEqual([])
  })
  it("reuses the exact live request during the Host waiting-state transition", () => {
    expect(botGroupQuestion("room", task, request)).toBe(request)
    expect(botGroupQuestion("room", { ...task, state: "running" }, request)).toBe(request)
    expect(botGroupQuestion("room", task, null)).toBeNull()
  })

  it("does not expose a private, different-member or different-room question", () => {
    expect(botGroupQuestion("another-room", task, request)).toBeNull()
    expect(botGroupQuestion("room", { ...task, origin: { kind: "user" } }, request)).toBeNull()
    expect(botGroupQuestion("room", { ...task, botId: "another-member" }, request)).toBeNull()
    expect(botGroupQuestion("room", task, { ...request, threadId: "private" })).toBeNull()
    expect(botGroupQuestion("room", task, { ...request, botTaskId: "previous-run" })).toBeNull()
  })

  it.each<BotTaskState>([
    "queued",
    "completed",
    "cancelled",
    "failed",
    "interrupted",
    "superseded",
    "outcome_unknown"
  ])("hides a retained request when its task is %s", (state) => {
    expect(botGroupQuestion("room", { ...task, state }, request)).toBeNull()
  })
})
