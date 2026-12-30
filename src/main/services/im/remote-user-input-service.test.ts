import { afterEach, expect, it, vi } from "vitest"
import { tmpdir } from "node:os"
import type { UserInputResponse } from "../../types"

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => tmpdir() }
}))
vi.mock("../../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
import { requestUserInput, getPendingUserInputForThread, submitUserInputResponse, cancelUserInputsForThread } from "../user-input"
import { botInteractionRoutes } from "./bot-interaction-route"
import { ImRemoteUserInputService, imRemoteUserInputService } from "./remote-user-input-service"
import { buildQuestionCard } from "./card-builder"

imRemoteUserInputService.dispose()

it("keeps the original form intact if the optional recipient label would exceed the card limit", () => {
  const input = { targetLabel: "测试任务", group: true, tag: "short",
    questions: [{ key: "q0", header: "范围", question: "", options: [{label:"全部"}] }] }
  const remaining = 15000 - Array.from(JSON.stringify(buildQuestionCard(input))).length
  input.questions[0].question = "问".repeat(remaining)
  const plain = buildQuestionCard(input)
  expect(buildQuestionCard({ ...input, mentionLabel: "@王宁" })).toEqual(plain)
  expect(plain.at(-1)).toMatchObject({ type: "interactive", submitStatus: 0 })
})

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()))

async function pending(multiple: boolean, group = false, resultConfirmation = false, textOnly = false) {
  const threadId = `im-choice-${Math.random()}`
  const submitted: UserInputResponse[] = []
  const notices: string[] = []
  const publish = vi.fn(async () => null)
  const service = new ImRemoteUserInputService({
    getSettings: () => ({ enabled: true }) as never,
    getThread: () => null,
    createCode: () => "AABB01",
    cards: { publish, interactions: { findByRequestRef: () => null }, resolveDetached: vi.fn() } as never,
    events: { enqueueProactiveReplies: async (replies) => { notices.push(JSON.stringify(replies)); return [] }, markOutboxFailed: async () => {} } as never,
    submitResponse: (response, options) => {
      const accepted = submitUserInputResponse(response, options)
      if (accepted) submitted.push(response)
      return accepted
    }
  })
  const releaseTransport = botInteractionRoutes.setTransport(() => !textOnly)
  const releaseRoute = botInteractionRoutes.register({
    principalId: "p", conversationKey: "c", realm: "r", kind: group ? "group" : "dm", prefix: "Bot", threadId, isCurrent: () => true,
    ...(group ? {botBindingRef:"binding:room:1", ...(resultConfirmation ? { senderId: "original-member" } : {})} : {}),
    ...(textOnly ? { workId: "group-work", sendAppApprovalNotice: () => false,
      sendQuestionText: async (_id: string, text: string) => { notices.push(text); return true } } : {})
  })
  cleanups.push(() => { service.dispose(); releaseRoute(); releaseTransport(); cancelUserInputsForThread(threadId, "cleanup") })
  const question = { id: "format", header: "格式", question: "选择格式", allowMultiple: multiple || undefined,
    options: [{ label: "CSV", description: "数据" }, { label: "JSON", description: "结构" }] }
  const result = requestUserInput({ threadId, questions: [question], allowDeferredRenderer: true,
    ...(resultConfirmation ? { kind: "bot_result_confirmation" as const, originalGroupSenderOnly: group } : {}) })
  void result.catch(() => {})
  await vi.waitFor(() => expect(notices).toHaveLength(1))
  const request = getPendingUserInputForThread(threadId)!
  const answer = (text: string) => service.resolveAnswer({ principalId: "p", conversationKey: "c", argument: `AABB01 ${text}` })
  const card = (value: string, other?: string) => service.resolveCardAnswers({
    principalId: "p", conversationKey: "c", requestId: request.requestId,
    feedback: [{ key: "q0", value }, ...(other ? [{ key: "q0__other", value: other }] : [])]
  })
  return { service, answer, card, result, request, submitted, question, publish }
}

it.each([false, true])("requires the original authenticated group member to confirm this delivery (text-only=%s)", async textOnly => {
  const ctx = await pending(false, true, true, textOnly)
  const reply = (botSenderId: string) => ctx.service.resolveAnswer({ principalId: "p", conversationKey: "c",
    botSenderId, argument: "AABB01 1" })
  expect(await ctx.service.resolveAnswer({ principalId: "p", conversationKey: "other-group", botSenderId: "original-member", argument: "AABB01 1" })).toContain("不属于")
  expect(await reply("different-member")).toContain("群成员")
  expect(ctx.submitted).toHaveLength(0)
  expect(submitUserInputResponse({ requestId: ctx.request.requestId, answers: {} }, { desktopMainFrame: true })).toBe(false)
  expect(await reply("original-member")).toContain("任务将继续")
  expect((await ctx.result).answers.format).toMatchObject({ type: "option", optionIndex: 0 })
  expect(await reply("original-member")).not.toContain("任务将继续")
  expect(ctx.submitted).toHaveLength(1)
})

it.each([false, true])("accepts one or several real Bot multi choices through card=%s", async (card) => {
  for (const value of ["1", "1,2"]) {
    const ctx = await pending(true)
    expect(await (card ? ctx.card(value) : ctx.answer(value))).toContain("任务将继续")
    expect((await ctx.result).answers.format).toEqual({ type: "options", questionId: "format",
      options: ctx.question.options.slice(0, value === "1" ? 1 : 2).map((option, optionIndex) => ({ ...option, optionIndex })) })
    expect(getPendingUserInputForThread(ctx.request.threadId)).toBeNull()
    expect(await ctx.answer(value)).toContain("不存在")
    expect(ctx.submitted).toHaveLength(1)
    ctx.service.dispose()
  }
})

it("skips a blank submitted private question but keeps malformed choices and result approvals open", async () => {
  const ctx = await pending(true)
  expect(await ctx.card("1,1")).toContain("不重复")
  expect(await ctx.service.resolveCardAnswers({
    principalId: "p", conversationKey: "c", requestId: ctx.request.requestId,
    feedback: [{ key: "unrelated", value: "1" }]
  })).toContain("无法识别")
  expect(getPendingUserInputForThread(ctx.request.threadId)).toEqual(ctx.request)
  expect(await ctx.card("  ", "  ")).toContain("已全部跳过")
  await expect(ctx.result).resolves.toMatchObject({ ignored: true, answers: {} })
  expect(await ctx.answer("1")).toContain("不存在")
  expect(ctx.submitted).toHaveLength(1)
  ctx.service.dispose()

  const approval = await pending(false, false, true)
  expect(await approval.card("")).toContain("没有作答")
  expect(await approval.service.resolveCardAnswers({
    principalId: "p", conversationKey: "c", requestId: approval.request.requestId,
    feedback: [{ key: "q0", value: "1" }, { key: "q0", value: "0" }]
  })).toContain("无法识别")
  expect(approval.submitted).toHaveLength(0)
  expect(getPendingUserInputForThread(approval.request.threadId)).toEqual(approval.request)
  expect(await approval.card("0")).toContain("任务将继续")
  await approval.result
})

it("rejects malformed multi answers without consuming the pending request or short code", async () => {
  const ctx = await pending(true)
  for (const value of ["0", "3", "1,1", "1,x", "1,", "[]"]) {
    await ctx.answer(value)
    expect(getPendingUserInputForThread(ctx.request.threadId)?.requestId).toBe(ctx.request.requestId)
    expect(ctx.submitted).toHaveLength(0)
  }
  expect(await ctx.answer("1，2")).toContain("任务将继续")
  await ctx.result
})

it.each([false, true])("preserves single choice, free text and desktop completion (card=%s)", async (card) => {
  const single = await pending(false)
  expect(await (card ? single.card("0") : single.answer("1"))).toContain("任务将继续")
  expect((await single.result).answers.format).toMatchObject({ type: "option", optionIndex: 0 })
  single.service.dispose()
  const custom = await pending(true)
  expect(await (card ? custom.card("1,2", "其他格式") : custom.answer("其他 其他格式"))).toContain("任务将继续")
  expect((await custom.result).answers.format).toMatchObject({ type: "other", text: "其他格式" })
  custom.service.dispose()
  const desktop = await pending(true)
  expect(submitUserInputResponse({ requestId: desktop.request.requestId, ignored: true, answers: {} })).toBe(true)
  await desktop.result
  expect(await desktop.answer("1")).toContain("不存在")
})

it("keeps long questions and numbered choices in the card body when control titles are clipped", () => {
  const headings = [
    "问题一", "问题二", "问题三", "问题四", "问题五",
    "问题六", "问题七", "问题八", "问题九", "问题十"
  ]
  const questions = headings.map((_, index) => ({
    key: `q${index}`, header: `口径 ${index + 1}`,
    question: `第 ${index + 1} 题采用哪种口径？\n${"请按实际情况选择。".repeat(12)}`,
    allowMultiple: index === 5,
    options: [{ label: "周期可含未来日期", description: "按日历周期统计，结束日期可以在当前日期之后".repeat(3) }, { label: "仅统计已发生数据" }]
  }))
  const card = buildQuestionCard({ group: true, targetLabel: "群任务", questions, tag: "test" })
  expect(card.filter((component) => component.type === "interactive")).toHaveLength(1)
  expect(card[3].list).toEqual([{ content: "显示不全？在本群 @机器人 发送 /文字模式 开" }])
  const form = card.at(-1)!
  expect(form.type).toBe("interactive")
  const controls = form.inputControlArray as Record<string, unknown>[]
  expect(controls).toHaveLength(questions.length * 2)
  for (const [index, question] of questions.entries()) {
    const title = `${headings[index]}：${question.header}`
    expect(card[4 + 2 * index]).toMatchObject({ type: "content", list: [{ type: [1], content: title }] })
    expect(card[5 + 2 * index]).toMatchObject({
      type: "content",
      list: [
        { content: question.question },
        { type: [1], content: "\n1. " },
        { content: `周期可含未来日期（${question.options[0].description}）` },
        { type: [1], content: "\n2. " },
        { content: "仅统计已发生数据" }
      ]
    })
    const control = controls[index * 2]
    expect(control).toMatchObject({ title, feedbackKey: question.key })
    expect(controls[index * 2 + 1]).toMatchObject({
      title: `${title} · 其他`,
      feedbackKey: `${question.key}__other`
    })
    if (question.allowMultiple) {
      expect(control).toMatchObject({
        subType: "inputBox",
        promptText: expect.stringContaining("多个编号")
      })
    } else {
      expect(control).toMatchObject({
        subType: "listSelector", isMultiple: false,
        optionArray: [{ text: "1. 周期可含未来日期", value: "0" }, { text: "2. 仅统计已发生数据", value: "1" }]
      })
    }
  }
})


it.each([false,true])("answers a desktop-origin group question through card=%s with its binding grant", async card => {
  const ctx = await pending(false,true)
  expect(ctx.publish).toHaveBeenCalledWith(expect.objectContaining({botBindingRef:"binding:room:1",conversationKey:"c"}))
  expect(await (card ? ctx.card("0") : ctx.answer("1"))).toContain("任务将继续")
  expect((await ctx.result).answers.format).toMatchObject({type:"option",optionIndex:0})
  expect(ctx.submitted).toHaveLength(1)
})

it("C01 assigns separate short codes to two Bot works in the same project group", async () => {
  const codes = ["AABB01", "AABB01", "AABB02"]
  const notices: string[] = []
  const service = new ImRemoteUserInputService({
    getSettings: () => ({ enabled: true }) as never,
    getThread: () => null,
    createCode: () => codes.shift()!,
    cards: { publish: async () => null, interactions: { findByRequestRef: () => null }, resolveDetached: vi.fn() } as never,
    events: { enqueueProactiveReplies: async (replies) => {
      notices.push(replies[0].message.content)
      return []
    }, markOutboxFailed: async () => {} } as never
  })
  cleanups.push(() => service.dispose(), botInteractionRoutes.setTransport(() => true))
  const request = (workId: string) => {
    const threadId = `space-work-${workId}`
    cleanups.push(botInteractionRoutes.register({
      principalId: "owner", conversationKey: "same-room", realm: "realm", kind: "group",
      prefix: workId, threadId, workId, spaceId: "same-space", isCurrent: () => true
    }))
    const waiting = requestUserInput({ threadId, allowDeferredRenderer: true,
      questions: [{ id: "question", header: "说明", question: "接受？", options: [{ label: "接受", description: "继续" }] }] })
    void waiting.catch(() => {})
    cleanups.push(() => { cancelUserInputsForThread(threadId, "cleanup") })
    return { waiting, threadId }
  }
  const first = request("first-bot-work")
  const second = request("second-bot-work")
  await vi.waitFor(() => expect(notices).toHaveLength(2))
  expect(notices[0]).toContain("AABB01")
  expect(notices[1]).toContain("AABB02")
  expect(await service.resolveAnswer({ principalId: "owner", conversationKey: "same-room", argument: "AABB02 1" }))
    .toContain("任务将继续")
  expect((await second.waiting).answers.question).toMatchObject({ label: "接受" })
  expect(getPendingUserInputForThread(first.threadId)).not.toBeNull()
  expect(await service.resolveAnswer({ principalId: "owner", conversationKey: "same-room", argument: "AABB01 1" }))
    .toContain("任务将继续")
  expect((await first.waiting).answers.question).toMatchObject({ label: "接受" })
})

const originalGroup = {
  id: "local-room", binding: { id: "room", botId: "bot", kind: "group" as const, label: "交付组",
    version: 1, state: "active" as const, conversationKey: "c", createdAt: "", expiresAt: "" },
  conversationKey: "c", realm: "r", principal: "p", title: "交付核对"
}

it("manually shares just the live question, coalesces concurrent clicks, and resumes on the original group's answer", async () => {
  const threadId = "app-group-question"
  let current = true
  const publish = vi.fn(async () => ({ tag: "test-card" }))
  const service = new ImRemoteUserInputService({
    getSettings: () => ({ enabled: true }) as never, getThread: () => null, warn: vi.fn(),
    cards: { publish, interactions: { findByRequestRef: () => null } } as never,
    conversations: { getReplyMode: () => "card" } as never
  })
  cleanups.push(() => service.dispose(), botInteractionRoutes.setTransport(() => true),
    () => { cancelUserInputsForThread(threadId, "cleanup") })
  const question = { id: "q", header: "范围", question: "选择范围", options: [{ label: "本周", description: "周一至今" }] }
  const ask = () => requestUserInput({ threadId, questions: [question], allowDeferredRenderer: true })
  const result = ask()
  void result.catch(() => {})
  const request = getPendingUserInputForThread(threadId)!
  const share = (send: boolean) => service.shareGroupQuestion(request, originalGroup, () => current, send)
  expect(await share(false)).toBe("ready")
  expect(publish).not.toHaveBeenCalled()
  expect(await Promise.all([share(true), share(true), share(false)])).toEqual(["sent", "sent", "sent"])
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    conversationKey: "c", principalId: "p", botBindingRef: "binding:room:1", requestRef: request.requestId
  }))
  const answer = (conversationKey: string) => service.resolveCardAnswers({ requestId: request.requestId,
    principalId: "p", conversationKey, feedback: [{ key: "q0", value: "0" }] })
  expect(await answer("another-room")).toContain("不属于")
  current = false
  expect(await answer("c")).toContain("连接已变化")
  current = true
  expect(await answer("c")).toContain("任务将继续")
  expect((await result).answers.q).toMatchObject({ label: "本周" })
  expect(submitUserInputResponse({ requestId: request.requestId, answers: {} })).toBe(false)
  const next = ask()
  void next.catch(() => {})
  expect(await share(true)).toBeNull()
  expect(publish).toHaveBeenCalledTimes(1)
})

it("recognizes a question already posted automatically and keeps private or sender-only decisions out of group sharing", async () => {
  const posted = await pending(false, true)
  expect(await posted.service.shareGroupQuestion(posted.request, originalGroup, () => true, true)).toBe("sent")
  expect(posted.publish).toHaveBeenCalledTimes(1)
  posted.service.dispose()
  const personal = await pending(false)
  expect(await personal.service.shareGroupQuestion(personal.request, originalGroup, () => true, true)).toBeNull()
  personal.service.dispose()
  const confirmation = await pending(false, true, true)
  expect(await confirmation.service.shareGroupQuestion(confirmation.request, originalGroup, () => true, true)).toBeNull()
})

it("retries an unconfirmed group text with the same delivery and short code", async () => {
  const threadId = "manual-text"
  const sendText = vi.fn<(id: string, delivery: string, text: string) => Promise<boolean>>().mockResolvedValue(false)
  const publish = vi.fn()
  const service = new ImRemoteUserInputService({
    getSettings: () => ({ enabled: true }) as never, getThread: () => null, warn: vi.fn(),
    cards: { publish, interactions: { findByRequestRef: () => null } } as never
  })
  cleanups.push(() => service.dispose(), botInteractionRoutes.setTransport(() => false),
    botInteractionRoutes.setWorkInputs({ sendText, hasCode: () => false, reserveReference: () => {}, feedback: () => null }),
    () => { cancelUserInputsForThread(threadId, "cleanup") })
  const waiting = requestUserInput({ threadId, allowDeferredRenderer: true, questions: [
    { id: "q", header: "范围", question: "确认范围？", options: [{ label: "确认", description: "继续" }] }
  ] })
  void waiting.catch(() => {})
  const request = getPendingUserInputForThread(threadId)!
  const share = (send: boolean) => service.shareGroupQuestion(request, originalGroup, () => true, send)
  await expect(share(true)).rejects.toThrow("未能送达")
  expect(await share(false)).toBe("ready")
  sendText.mockResolvedValueOnce(true)
  expect(await share(true)).toBe("sent")
  expect(sendText).toHaveBeenCalledTimes(2)
  expect(sendText.mock.calls[0].slice(0, 3)).toEqual(sendText.mock.calls[1].slice(0, 3))
  expect(publish).not.toHaveBeenCalled()
  const code = sendText.mock.calls[0][2].match(/\/回答 ([A-F0-9]{6}) /u)![1]
  expect(await service.resolveAnswer({ principalId: "p", conversationKey: "c", argument: code + " 1" })).toContain("任务将继续")
  expect((await waiting).answers.q).toMatchObject({ label: "确认" })
})
