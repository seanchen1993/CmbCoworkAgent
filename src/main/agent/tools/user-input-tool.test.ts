import { beforeEach, describe, expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({
  request: vi.fn<typeof import("../../services/user-input").requestUserInput>()
}))
vi.mock("../../services/user-input", () => ({
  requestUserInput: fixture.request,
  UserInputRequestRejectedError: class extends Error {}
}))
import { createRequestUserInputTool } from "./user-input-tool"

beforeEach(() => {
  fixture.request.mockReset().mockResolvedValue({
    requestId: "pending",
    ignored: true,
    answers: {},
    submittedAt: "2026-10-18T00:00:00.000Z"
  })
})

describe("Original user-input option normalization", () => {
  it("supports the AskUserQuestion compatibility alias", () => {
    expect(createRequestUserInputTool({ threadId: "alias", toolName: "AskUserQuestion" }).name).toBe("AskUserQuestion")
  })

  it("emits a normalized receipt for the compatibility alias", async () => {
    const receipts: unknown[] = []
    await createRequestUserInputTool({
      threadId: "receipt",
      toolName: "AskUserQuestion",
      onResolved: (receipt) => receipts.push(receipt)
    }).invoke({ questions: [{ id: "mode", header: "模式", question: "选择模式", options: [{ label: "A", description: "A" }, { label: "B", description: "B" }] }] })
    expect(receipts[0]).toMatchObject({ requestId: "pending", questionIds: ["mode"], toolName: "request_user_input" })
  })

  it.each(["owner", "caller"])("queues same-thread questions and skips a cancelled %s", async mode => {
    const input = { questions: [{
      id: "q", header: "Test", question: "Choose",
      options: ["Yes", "No"].map(label => ({ label, description: label }))
    }] }
    const hold = Promise.withResolvers<Awaited<ReturnType<typeof fixture.request>>>()
    fixture.request.mockReturnValueOnce(hold.promise)
    const ask = (threadId: string, abortSignal?: AbortSignal) =>
      createRequestUserInputTool({ threadId, abortSignal }).invoke(input)
    const first = ask("same")
    await vi.waitFor(() => expect(fixture.request).toHaveBeenCalledOnce())
    const stop = new AbortController()
    const cancelled = createRequestUserInputTool({
      threadId: "same",
      abortSignal: mode === "owner" ? stop.signal : new AbortController().signal
    }).invoke(input, { signal: mode === "caller" ? stop.signal : undefined }).catch(() => "cancelled")
    const next = ask("same")
    try {
      await ask("other")
      expect(fixture.request.mock.calls.map(([req]) => req.threadId)).toEqual(["same", "other"])
      stop.abort()
      await cancelled
    } finally {
      hold.resolve({ requestId: "first", ignored: true, answers: {} })
      await Promise.all([first, next])
    }
    expect(fixture.request.mock.calls.map(([req]) => req.threadId)).toEqual(["same", "other", "same"])
  })

  it("offers native multi and one-to-six choices only for trusted Bot callers", async () => {
    const question = {
      id: "formats",
      header: "格式",
      question: "需要哪些格式？",
      allowMultiple: true,
      options: ["CSV", "Markdown", "JSON"].map((label) => ({ label, description: "说明" }))
    }
    await createRequestUserInputTool({ threadId: "bot", enableBotQuestionOptions: true }).invoke({
      questions: [question]
    })
    expect(fixture.request.mock.lastCall?.[0].questions).toEqual([question])
    await createRequestUserInputTool({ threadId: "ordinary" }).invoke({ questions: [question] })
    expect(fixture.request.mock.lastCall?.[0].questions[0]).not.toHaveProperty("allowMultiple")
    const one = { ...question, options: question.options.slice(0, 1) }
    await createRequestUserInputTool({ threadId: "bot", enableBotQuestionOptions: true }).invoke({
      questions: [one]
    })
    await expect(
      createRequestUserInputTool({ threadId: "ordinary" }).invoke({ questions: [one] })
    ).rejects.toThrow()
    const six = {
      ...question,
      options: Array.from({ length: 6 }, (_, i) => ({ label: String(i), description: "说明" }))
    }
    await createRequestUserInputTool({ threadId: "bot", enableBotQuestionOptions: true }).invoke({
      questions: [six]
    })
    await expect(
      createRequestUserInputTool({ threadId: "ordinary" }).invoke({ questions: [six] })
    ).rejects.toThrow()
    const labelsOnly = { ...one, options: [{ label: "不填备注" }] }
    await createRequestUserInputTool({ threadId: "bot", enableBotQuestionOptions: true }).invoke({
      questions: [labelsOnly]
    })
    expect(fixture.request.mock.lastCall?.[0].questions[0].options).toEqual([
      { label: "不填备注", description: "" }
    ])
    await expect(
      createRequestUserInputTool({ threadId: "ordinary" }).invoke({ questions: [labelsOnly] })
    ).rejects.toThrow()
    await expect(
      createRequestUserInputTool({ threadId: "ordinary" }).invoke({
        questions: [{ ...question, options: [{ label: "CSV" }, { label: "JSON" }] }]
      })
    ).rejects.toThrow()
  })
  it("passes only a verified deadline to the owning Bot and always registers the original question", async () => {
    const beforeGroupQuestion = vi.fn(async () => { throw Error("optional publication unavailable") })
    const onWaitStart = vi.fn()
    const tool = createRequestUserInputTool({ threadId: "group-work", enableBotQuestionOptions: true,
      interactionWaitHooks: { beforeGroupQuestion, onWaitStart, onWaitEnd: vi.fn() } })
    const questions = [{ id: "batch", header: "数量", question: "第二批多少件？", options: [{ label: "三件" }] }]
    for (const changedDeadline of ["今天 16:30", null, undefined]) await tool.invoke({ questions, changedDeadline })
    expect(beforeGroupQuestion.mock.calls).toEqual([["group-work", "今天 16:30"], ["group-work", null], ["group-work", null]])
    expect(fixture.request).toHaveBeenCalledTimes(3)
    expect(fixture.request.mock.calls[0][0]).toMatchObject({ requestId: onWaitStart.mock.calls[0][0].id, threadId: "group-work" })
    expect(fixture.request.mock.calls[0][0]).not.toHaveProperty("changedDeadline")
  })
  it.each([true, false])(
    "keeps filtering and ignored receipts with auto resolution %s",
    async (allowAutoResolution) => {
      const options = ["其他", "完整报告", "只看合计", "我来补充", "以上都不是"].map((label) => ({
        label,
        description: "合成说明"
      }))
      const question = { id: "format", header: "格式", question: "需要哪种格式？", options }
      const result = await createRequestUserInputTool({
        threadId: "original-thread",
        requestUserInputConfig: { allowAutoResolution, autoResolutionType: "user_message" }
      }).invoke({ questions: [question] })
      expect(fixture.request).toHaveBeenCalledOnce()
      expect(fixture.request.mock.calls[0][0].questions).toEqual([
        { ...question, options: options.slice(1, 3) }
      ])
      expect(options).toHaveLength(5)
      if (typeof result !== "string") throw new Error("Expected the original string receipt")
      expect(JSON.parse(result)).toMatchObject({ status: "ignored", answers: {} })
    }
  )
  it("passes the Design owner binding while leaving ordinary Bot requests unchanged", async () => {
    const question = { id: "choice", header: "选择", question: "选一个", options: [{ label: "A", description: "A" }, { label: "B", description: "B" }] }
    await createRequestUserInputTool({
      threadId: "design-thread",
      enableBotQuestionOptions: true,
      designBinding: { sessionId: "ds", runId: "run-1", windowId: 7 }
    }).invoke({ questions: [question] })
    expect(fixture.request.mock.lastCall?.[0].designBinding).toEqual({ sessionId: "ds", runId: "run-1", windowId: 7 })
    await createRequestUserInputTool({ threadId: "bot", enableBotQuestionOptions: true }).invoke({ questions: [question] })
    expect(fixture.request.mock.lastCall?.[0].designBinding).toBeUndefined()
  })
})
