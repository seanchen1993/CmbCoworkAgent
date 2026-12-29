import { beforeEach, expect, it, vi } from "vitest"
import type { BotImEvent } from "../../../shared/bots/im-channel"

const io = vi.hoisted(() => ({
  retry: vi.fn(),
  gate: vi.fn(),
  approval: vi.fn(),
  enqueue: vi.fn(),
  ensure: vi.fn(),
  setMode: vi.fn(),
  resend: vi.fn()
}))
vi.mock("./remote-user-input-service", () => ({
  imRemoteUserInputService: {
    resolveAnswer: vi.fn(),
    resendPendingAsText: async () => ({ resent: 0, failed: 0 })
  }
}))
vi.mock("./remote-approval-service", () => ({
  imRemoteApprovalService: {
    resolveCode: io.approval,
    resendPendingAsText: async () => ({ resent: 0, failed: 0 })
  }
}))
vi.mock("./human-gate-adapter", () => ({
  imHumanGateAdapter: {
    resolveCode: io.gate,
    resendPendingAsText: async () => ({ resent: 0, failed: 0 })
  }
}))
vi.mock("./biz-retry-adapter", () => ({
  imBizRetryAdapter: { resolveCode: io.retry, resendPendingAsText: io.resend }
}))
vi.mock("./conversation-state", () => ({
  imConversationStateStore: {
    ensureConversation: io.ensure,
    getReplyMode: () => "card",
    setReplyMode: io.setMode
  }
}))
vi.mock("./event-store", () => ({ imEventStore: { enqueueProactiveReplies: io.enqueue } }))
import { handleBotImInteractionCommand } from "./bot-interaction-command"

beforeEach(() => {
  vi.clearAllMocks()
  io.retry.mockResolvedValue("已处理")
  io.resend.mockResolvedValue({ resent: 1, failed: 0 })
  io.enqueue.mockResolvedValue([])
})
const send = (text: string, isCurrent?: () => boolean, kind: "group" | "dm" = "group") =>
  handleBotImInteractionCommand(
    {
      event: { conversationKey: "group", message: { text } },
      route: { kind, senderId: "member" }
    } as BotImEvent,
    "owner",
    "message",
    isCurrent
  )

it.each([
  ["停止托管运行", "stop"],
  ["在当前会话继续托管", "continue"],
  ["开启新会话继续托管", "new_thread"]
])("handles %s without running the model", async (command, choice) => {
  await send(`/${command} AABB01`)
  expect(io.retry).toHaveBeenCalledWith({
    principalId: "owner",
    conversationKey: "group",
    code: "AABB01",
    choice
  })
  expect(io.enqueue.mock.calls[0][0][0]).toMatchObject({
    conversationKey: "group",
    message: { content: "已处理" }
  })
})

it("preserves multiline instructions and rejects messages attached to stop/new-thread", async () => {
  await send("/在当前会话继续托管 AABB01 保留这一行\n以及  两个空格")
  expect(io.retry.mock.calls[0][0].message).toBe("保留这一行\n以及  两个空格")
  await send("/停止托管运行 AABB01 顺便再改代码")
  expect(io.retry).toHaveBeenCalledOnce()
  expect(JSON.stringify(io.enqueue.mock.calls.at(-1))).toContain("附加消息仅用于")
})

it("does not grant local operation approval from a group text event", async () => {
  await send("/批准 AABB01")
  expect(io.approval).not.toHaveBeenCalled()
  expect(JSON.stringify(io.enqueue.mock.calls)).toContain("绑定 Bot 的本人")
})

it.each([
  ["批准", "dm", io.approval],
  ["门禁拒绝", "group", io.gate],
  ["停止托管运行", "group", io.retry]
] as const)("passes the command lease into %s and suppresses late receipts", async (command, kind, resolve) => {
  let current = true
  const isCurrent = () => current
  resolve.mockImplementationOnce(async () => {
    current = false
    return "未执行"
  })
  await send(`/${command} AABB01`, isCurrent, kind)
  expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ isCurrent }))
  expect(io.enqueue).not.toHaveBeenCalled()
  await send(`/${command} AABB01`, isCurrent, kind)
  expect(resolve).toHaveBeenCalledOnce()
})

it.each(["ensure", "setMode"] as const)("stops a text-mode switch revoked during %s", async step => {
  let current = true
  io[step].mockImplementationOnce(async () => { current = false })
  await send("/文字模式 开", () => current)
  expect(io.setMode).toHaveBeenCalledTimes(step === "ensure" ? 0 : 1)
  expect(io.resend).not.toHaveBeenCalled()
  expect(io.enqueue).not.toHaveBeenCalled()
})

it("resends a waiting managed decision when a group switches to text", async () => {
  await send("/文字模式 开")
  expect(io.resend).toHaveBeenCalledWith("group")
})

it("acknowledges text mode and offers a retry when a pending notice cannot be resent", async () => {
  io.resend.mockRejectedValueOnce(new Error("unavailable"))
  await send("/文字模式 开")
  expect(io.enqueue.mock.calls[0][0][0].message.content).toContain("请再次发送 /文字模式 开")
})
