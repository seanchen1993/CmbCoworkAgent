import { afterEach, describe, expect, it, vi } from "vitest"
import type { UserInputResponse } from "../types"

const windows = vi.hoisted(() => vi.fn<() => unknown[]>(() => []))
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: windows } }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
import {
  requestUserInput,
  summarizePendingUserInputForRuntimeThread,
  getPendingUserInputForThread,
  submitUserInputResponse,
  submitUserInputResponseWithResult,
  cancelUserInputsForThread
} from "./user-input"

const questions = [
  {
    id: "format",
    header: "格式",
    question: "选择格式",
    allowMultiple: true,
    options: [
      { label: "CSV", description: "数据" },
      { label: "JSON", description: "结构" }
    ]
  }
]
const threads: string[] = []
function pending(multiple = true, autoResolutionMs?: number) {
  const threadId = `multi-${threads.length}`
  threads.push(threadId)
  const result = requestUserInput({
    threadId,
    questions: questions.map((q) => ({ ...q, allowMultiple: multiple || undefined })),
    allowDeferredRenderer: true,
    autoResolutionMs,
    autoResolution: { type: "select_first" }
  })
  void result.catch(() => {})
  return { result, request: getPendingUserInputForThread(threadId)! }
}
const answer = {
  type: "options" as const,
  questionId: "format",
  options: questions[0].options.map((option, optionIndex) => ({ optionIndex, ...option }))
}
afterEach(() => {
  windows.mockReset()
  for (const thread of threads) cancelUserInputsForThread(thread, "test cleanup")
  threads.length = 0
  vi.useRealTimers()
})

describe("Bot multiple choice on the existing pending-input lifecycle", () => {
  it("settles even if renderer notification throws after pending state is removed", async () => {
    windows.mockReturnValue([{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: () => { throw new Error("gone") } }
    }])
    const { request, result } = pending()
    const response = { requestId: request.requestId, answers: { format: answer } } as UserInputResponse
    expect(submitUserInputResponse(response, { notifyRenderer: true })).toBe(true)
    await expect(result).resolves.toMatchObject(response)
    const cancelled = pending()
    cancelUserInputsForThread(cancelled.request.threadId, "stopped")
    await expect(cancelled.result).rejects.toThrow()
    await expect(requestUserInput({threadId: "lost", questions})).rejects.toMatchObject({code:"no_renderer_window"})
    expect(getPendingUserInputForThread("lost")).toBeFalsy()
  })

  it("reports live parent/child questions, bounds descriptions and clears answered/cancelled requests", async () => {
    const root = "work-status"
    for (const id of [root, `${root}__child`, `${root}-sibling`]) {
      threads.push(id)
      void requestUserInput({ threadId: id, questions, allowDeferredRenderer: true }).catch(
        () => {}
      )
    }
    expect(summarizePendingUserInputForRuntimeThread(root)).toEqual({
      count: 2,
      questions: ["选择格式", "选择格式"]
    })
    const request = getPendingUserInputForThread(root)!
    expect(
      submitUserInputResponse({
        requestId: request.requestId,
        answers: { format: answer }
      } as UserInputResponse)
    ).toBe(true)
    expect(summarizePendingUserInputForRuntimeThread(root).count).toBe(1)
    cancelUserInputsForThread(`${root}__child`, "stopped")
    expect(summarizePendingUserInputForRuntimeThread(root)).toEqual({ count: 0, questions: [] })
    expect(summarizePendingUserInputForRuntimeThread(`${root}-sibling`).count).toBe(1)
    for (let i = 0; i < 6; i++) {
      const id = `${root}__${i}`
      threads.push(id)
      void requestUserInput({
        threadId: id,
        questions: [{ ...questions[0], question: "a".repeat(1000) }],
        allowDeferredRenderer: true
      }).catch(() => {})
    }
    const summary = summarizePendingUserInputForRuntimeThread(root)
    expect(summary.count).toBe(6)
    expect(summary.questions).toHaveLength(3)
    expect(summary.questions.every((q) => q.length === 500)).toBe(true)
  })
  it("settles a real selection once, preserving both selected options", async () => {
    const { request, result } = pending()
    const response = {
      requestId: request.requestId,
      answers: { format: answer }
    } as UserInputResponse
    expect(submitUserInputResponse(response)).toBe(true)
    expect(await result).toMatchObject(response)
    expect(getPendingUserInputForThread(request.threadId)).toBeNull()
    expect(submitUserInputResponse(response)).toBe(false)
  })
  it("rejects forged and incomplete selections without consuming the pending request", () => {
    const { request } = pending()
    for (const bad of [
      null,
      { ...answer, options: [] },
      { ...answer, options: [answer.options[0], answer.options[0]] },
      { ...answer, questionId: "other" },
      { ...answer, options: [{ ...answer.options[0], optionIndex: 9 }] },
      { ...answer, options: [{ ...answer.options[0], label: "伪造" }] },
      { ...answer, options: [null] },
      { type: "option", questionId: "format", ...answer.options[0] }
    ]) {
      expect(
        submitUserInputResponse({
          requestId: request.requestId,
          answers: { format: bad }
        } as UserInputResponse)
      ).toBe(false)
      expect(getPendingUserInputForThread(request.threadId)?.requestId).toBe(request.requestId)
    }
    expect(submitUserInputResponse({ requestId: request.requestId, answers: {} })).toBe(false)
    expect(
      submitUserInputResponse({ requestId: request.requestId, ignored: true, answers: {} })
    ).toBe(true)
  })
  it("does not enable a multi answer for an ordinary single-choice request", () => {
    const { request } = pending(false)
    expect(
      submitUserInputResponse({
        requestId: request.requestId,
        answers: { format: answer }
      } as UserInputResponse)
    ).toBe(false)
    expect(
      submitUserInputResponse({
        requestId: request.requestId,
        answers: {
          format: {
            type: "option",
            questionId: "format",
            ...answer.options[0]
          }
        }
      })
    ).toBe(true)
  })
  it("keeps automatic choice distinct from manual multi submission", async () => {
    vi.useFakeTimers()
    const { result } = pending(true, 30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await result).toMatchObject({
      autoResolved: true,
      answers: {
        format: {
          type: "options",
          options: [answer.options[0]]
        }
      }
    })
  })

  it("rejects a design-bound response until a live window has rebound the request", () => {
    const threadId = "design-bound"
    threads.push(threadId)
    void requestUserInput({
      threadId,
      kind: "design_skill_question",
      questions,
      allowDeferredRenderer: true,
      designBinding: { sessionId: "ds_a", runId: "run_a", windowId: 0 }
    }).catch(() => {})
    const request = getPendingUserInputForThread(threadId)!
    expect(
      submitUserInputResponse(
        {
          requestId: request.requestId,
          answers: { format: answer },
          designBinding: { sessionId: "ds_a", runId: "run_a", windowId: 0 }
        },
        { windowId: 0 }
      )
    ).toBe(false)
    expect(getPendingUserInputForThread(threadId)?.requestId).toBe(request.requestId)
  })

  it("requires complete valid answers for design skill questions", () => {
    const threadId = "design-complete"
    threads.push(threadId)
    void requestUserInput({
      threadId,
      kind: "design_skill_question",
      questions: [
        { id: "first", header: "一", question: "一", options: [{ label: "A", description: "a" }] },
        { id: "second", header: "二", question: "二", options: [{ label: "B", description: "b" }] }
      ],
      allowDeferredRenderer: true
    }).catch(() => {})
    const request = getPendingUserInputForThread(threadId)!
    expect(
      submitUserInputResponseWithResult({
        requestId: request.requestId,
        answers: {
          first: {
            type: "option",
            questionId: "first",
            optionIndex: 0,
            label: "A",
            description: "a"
          }
        }
      })
    ).toEqual({ accepted: false, code: "incomplete_answers" })
    expect(
      submitUserInputResponseWithResult({
        requestId: request.requestId,
        answers: {
          first: {
            type: "option",
            questionId: "first",
            optionIndex: 0,
            label: "forged",
            description: "a"
          },
          second: {
            type: "option",
            questionId: "second",
            optionIndex: 0,
            label: "B",
            description: "b"
          }
        }
      })
    ).toEqual({ accepted: false, code: "invalid_answers" })
  })

  it("returns structured binding rejection codes", () => {
    const threadId = "design-binding-code"
    threads.push(threadId)
    void requestUserInput({
      threadId,
      kind: "design_skill_question",
      questions,
      allowDeferredRenderer: true,
      designBinding: { sessionId: "ds_code", runId: "run_code", windowId: 9 }
    }).catch(() => {})
    const request = getPendingUserInputForThread(threadId)!
    expect(
      submitUserInputResponseWithResult(
        {
          requestId: request.requestId,
          answers: { format: answer },
          designBinding: { sessionId: "other", runId: "run_code", windowId: 9 }
        },
        { windowId: 9 }
      )
    ).toEqual({ accepted: false, code: "invalid_binding" })
  })

  it("returns a stable rejection code for a lost or stale design request", () => {
    const result = submitUserInputResponseWithResult({
      requestId: "missing-request",
      answers: {}
    })
    expect(result).toEqual({ accepted: false, code: "expired" })
  })

  it("returns structured design validation codes and requires every answer", () => {
    const threadId = "design-validation"
    threads.push(threadId)
    void requestUserInput({
      threadId,
      kind: "design_skill_question",
      questions: [
        { ...questions[0], allowMultiple: undefined },
        {
          id: "tone",
          header: "语气",
          question: "选择语气",
          options: [{ label: "简洁", description: "短句" }]
        }
      ],
      allowDeferredRenderer: true
    }).catch(() => {})
    const request = getPendingUserInputForThread(threadId)!
    expect(
      submitUserInputResponseWithResult({
        requestId: request.requestId,
        answers: {
          format: {
            type: "option",
            questionId: "format",
            optionIndex: 0,
            label: "CSV",
            description: "数据"
          }
        }
      })
    ).toEqual({ accepted: false, code: "incomplete_answers" })
  })
})
