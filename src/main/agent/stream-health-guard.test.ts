import { mockDecisionTurn, choiceAnswer } from "../decision/test-fixtures"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createAgent } from "langchain"
import { HumanMessage } from "@langchain/core/messages"
import { recentDecisions } from "../decision/policy"
import { getModelInstance } from "./runtime"
import { withModelStreamCancellation } from "./model-stream-cancellation"
import { withModelResponseDiagnostics } from "./model-response-diagnostics"
import {
  createStreamHealthGuard,
  createStreamHealthRetryMiddleware,
  StreamDegenerationError
} from "./stream-health-guard"

beforeEach(() => {
  mockDecisionTurn()
  vi.spyOn(console, "info").mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const verdict = (choice: string, confidence = 0.95) =>
  Response.json({
    model: "flash",
    answers: [
      choiceAnswer("health", choice, confidence, [
        "degraded_repetition",
        "garbled_output",
        "valid_repetitive_content"
      ])
    ]
  })
const sql = "INSERT INTO table1 (field1, field2) VALUES ('a', 'b');\n".repeat(15)

describe("stream health", () => {
  it("samples isolated windows every 192 characters and retains only the tail", () => {
    const rule = vi.fn(() => "none" as const)
    const guard = createStreamHealthGuard(undefined, [rule])!
    for (let i = 0; i < 191; i++)
      guard.delta({
        content: "a",
        reasoning_content: "b",
        tool_calls: [{ index: 0, function: { arguments: "c" } }]
      })
    expect(rule).not.toHaveBeenCalled()
    guard.delta({
      content: "a",
      reasoning: "b",
      tool_calls: [{ index: 0, function: { arguments: "c" } }]
    })
    expect(rule.mock.calls).toEqual([["a".repeat(192)], ["b".repeat(192)], ["c".repeat(192)]])
    guard.delta({ content: "d".repeat(192 * 12) })
    expect(rule).toHaveBeenCalledTimes(15)
    expect(rule).toHaveBeenLastCalledWith("d".repeat(2048))
  })

  it.each(["�".repeat(192), "\u0001".repeat(192), "循环".repeat(300)])(
    "aborts only the dedicated request",
    (content) => {
      const parent = new AbortController()
      const guard = createStreamHealthGuard(parent.signal)!
      const send = vi.fn()
      vi.stubGlobal("fetch", send)
      guard.delta({ content })
      expect(guard.signal.reason).toBeInstanceOf(StreamDegenerationError)
      expect(parent.signal.aborted).toBe(false)
      expect(send).not.toHaveBeenCalled()
    }
  )

  it.each([
    sql,
    "export interface DTO { id: number; label: string }\n".repeat(15),
    'it("saves input", () => expect(save(1)).toEqual(1))\n'.repeat(15)
  ])("reviews repetitive structures once and cools down", async (content) => {
    const send = vi.fn(async () => verdict("valid_repetitive_content"))
    vi.stubGlobal("fetch", send)
    const guard = createStreamHealthGuard()!
    guard.delta({ content, reasoning_content: sql })
    await vi.waitFor(() =>
      expect(recentDecisions().at(-1)?.verdict).toBe("valid_repetitive_content")
    )
    guard.delta({ content: sql })
    expect(send).toHaveBeenCalledOnce()
    expect(guard.signal.aborted).toBe(false)
  })

  it.each([
    ["active", 0.85, true],
    ["active", 0.84, false],
    ["shadow", 1, false]
  ] as const)("respects mode %s and confidence %s", async (mode, confidence, aborted) => {
    mockDecisionTurn(mode)
    vi.stubGlobal("fetch", async () => verdict("degraded_repetition", confidence))
    const guard = createStreamHealthGuard()!
    guard.delta({ reasoning_content: sql })
    await vi.waitFor(() => expect(recentDecisions().at(-1)?.source).toBe("model"))
    expect(guard.signal.aborted).toBe(aborted)
    if (mode === "shadow") {
      guard.delta({ content: "�".repeat(192) })
      expect(guard.signal.aborted).toBe(false)
      expect(recentDecisions().at(-1)?.enforced).toBe(false)
    }
  })

  it("skips disabled checks and preserves local detection during an outage", () => {
    mockDecisionTurn("off")
    expect(createStreamHealthGuard()).toBeUndefined()
    mockDecisionTurn().failure = "http_429"
    const send = vi.fn()
    vi.stubGlobal("fetch", send)
    const guard = createStreamHealthGuard()!
    guard.delta({
      content: sql,
      tool_calls: [{ index: 0, function: { arguments: "�".repeat(192) } }]
    })
    expect(guard.signal.reason).toBeInstanceOf(StreamDegenerationError)
    expect(send).not.toHaveBeenCalled()
  })

  it("stops a stalled SSE read when asynchronous review finds degeneration", async () => {
    const parent = new AbortController()
    const cancel = vi.fn()
    const source = new ReadableStream({
      start(controller) {
        const event = JSON.stringify({ choices: [{ delta: { content: sql } }] })
        const bytes = new TextEncoder().encode("data: " + event + "\r\n\r\n")
        controller.enqueue(bytes.slice(0, 17))
        controller.enqueue(bytes.slice(17))
      },
      cancel
    })
    vi.stubGlobal("fetch", async () => verdict("garbled_output"))
    const guarded = withModelResponseDiagnostics(
      withModelStreamCancellation(async () => new Response(source)),
      { model: "test", purpose: "agent" },
      vi.fn(),
      createStreamHealthGuard
    )
    const response = await guarded("https://model.test", {
      body: JSON.stringify({ stream: true }),
      signal: parent.signal
    })
    await expect(response.text()).rejects.toBeInstanceOf(StreamDegenerationError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(parent.signal.aborted).toBe(false)
  })

  it("drops an expired review without affecting its successor", async () => {
    let resolve!: (value: Response) => void
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((done) => {
          resolve = done
        })
    )
    const guard = createStreamHealthGuard()!
    guard.delta({ content: sql })
    guard.close()
    const next = createStreamHealthGuard()!
    resolve(verdict("garbled_output"))
    await vi.waitFor(() => expect(recentDecisions().at(-1)?.reason).toBe("expired"))
    expect(guard.signal.aborted || next.signal.aborted).toBe(false)
  })
})

function streamResponse(broken: boolean): Response {
  const frames = broken
    ? [
        {
          content: "坏草稿",
          tool_calls: [
            {
              index: 0,
              id: "unfinished",
              type: "function",
              function: { name: "write", arguments: "{" }
            }
          ]
        },
        { content: "�".repeat(192) }
      ]
    : [{ content: "干净结果" }]
  const body = new ReadableStream({
    start(controller) {
      for (const delta of frames) {
        const chunk = {
          id: "same-id",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", ...delta },
              finish_reason: broken ? null : "stop"
            }
          ]
        }
        controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(chunk) + "\n\n"))
      }
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      controller.close()
    }
  })
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

it.each([true, false])(
  "retries one isolated graph call and discards incomplete tool arguments (second failure %s)",
  async (twice) => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(streamResponse(true))
      .mockResolvedValueOnce(streamResponse(twice))
    vi.stubGlobal("fetch", send)
    const hooks = { onRetry: vi.fn(), onRetrySuccess: vi.fn() }
    const model = getModelInstance(
      { id: "test", model: "test", baseUrl: "https://model.test/v1", apiKey: "synthetic" },
      hooks
    )
    const agent = createAgent({
      model,
      tools: [],
      middleware: [createStreamHealthRetryMiddleware(hooks)]
    })
    const parent = new AbortController()
    const events: unknown[] = []
    async function run() {
      const stream = await agent.stream(
        { messages: [new HumanMessage("go")] },
        {
          signal: parent.signal,
          streamMode: ["values", "messages", "custom"]
        }
      )
      for await (const [mode, data] of stream) {
        if (mode === "custom" || mode === "values") events.push(data)
      }
    }
    if (twice) await expect(run()).rejects.toThrow("持续重复或乱码")
    else await run()
    expect(send).toHaveBeenCalledTimes(2)
    expect(hooks.onRetry).toHaveBeenCalledOnce()
    expect(hooks.onRetrySuccess).toHaveBeenCalledOnce()
    expect(parent.signal.aborted).toBe(false)
    expect(events).toContainEqual({ type: "stream_health_reset" })
    expect(JSON.stringify(events)).not.toMatch(/坏草稿|unfinished|�/)
    if (!twice) expect(JSON.stringify(events)).toContain("干净结果")
  }
)
