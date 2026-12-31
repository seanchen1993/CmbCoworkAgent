import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HumanMessage } from "@langchain/core/messages"
import { ChatOpenAICompletions } from "@langchain/openai"
import * as storage from "../storage"
import { createRetryingFetch, getModelInstance } from "./runtime"
import { isRetryableApiError, isRetryableManagedProviderError } from "./failover"

const config = {
  id: "maodou-ultra",
  model: "ultra",
  apiKey: "test-key",
  baseUrl: "http://idle.example.test/pattern/llm/v1",
  transport: "idle-gateway" as const
}

function reply(streaming = false): Response {
  if (streaming) {
    const chunk = {
      id: "reply",
      object: "chat.completion.chunk",
      created: 1,
      model: "pro",
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
    }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" }
    })
  }
  return new Response(
    JSON.stringify({
      id: "reply",
      object: "chat.completion",
      created: 1,
      model: "pro",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }),
    { headers: { "content-type": "application/json" } }
  )
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-04T06:59:59.990+08:00"))
  vi.spyOn(storage, "getUserInfo").mockReturnValue({ sapId: "12345678" })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("frozen attachment HTTP receipt", () => {
  it("continues an acknowledged turn with its original authorization and no second receipt", async () => {
    const callbacks = { previouslyConfirmed: true, mode: "text" as const, attempt: vi.fn(), confirmed: vi.fn() }
    const validateImageAccess = vi.fn()
    const send = vi.fn(async () => reply())
    vi.stubGlobal("fetch", send)
    const fetch = createRetryingFetch(undefined, 1, { delivery: callbacks, validateImageAccess })
    await fetch("http://localhost", {})
    expect(validateImageAccess).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
    expect(callbacks.attempt).not.toHaveBeenCalled()
    expect(callbacks.confirmed).not.toHaveBeenCalled()
  })

  it.each(["unknown", "rejected", "confirmed"])("records %s without automatic re-dispatch", async outcome => {
    const callbacks = { attempt: vi.fn(), confirmed: vi.fn(), rejected: vi.fn() }
    const send = vi.fn(async () => {
      if (outcome === "unknown") throw new TypeError("connection lost")
      return new Response("fixture", { status: outcome === "rejected" ? 400 : 200 })
    })
    vi.stubGlobal("fetch", send)
    const fetch = createRetryingFetch(undefined, 4, { delivery: callbacks })
    if (outcome === "unknown") await expect(fetch("http://localhost", {})).rejects.toThrow("connection lost")
    else await fetch("http://localhost", {})
    expect(callbacks.attempt).toHaveBeenCalledTimes(1)
    expect(callbacks.confirmed).toHaveBeenCalledTimes(outcome === "confirmed" ? 1 : 0)
    expect(callbacks.rejected).toHaveBeenCalledTimes(outcome === "rejected" ? 1 : 0)
    if (outcome !== "confirmed") await expect(fetch("http://localhost", {})).rejects.toThrow("待核对")
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe("Maodou model runtime availability", () => {
  it("preserves the local service-hours reason for image requests", async () => {
    const send = vi.fn(async () => new Response("temporary failure", { status: 503 }))
    vi.stubGlobal("fetch", send)
    vi.spyOn(Math, "random").mockReturnValue(0)
    const onFetchError = vi.fn()
    const onRetry = vi.fn(() => vi.setSystemTime(new Date("2026-11-04T07:00:01+08:00")))
    const model = getModelInstance({ ...config, inputModalities: ["text", "image"] },
      { onFetchError, onRetry }, 2)
    const message = new HumanMessage({ content: [
      { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }
    ] })
    await expect(model.invoke([message])).rejects.toMatchObject({ code: "idle_model_outside_service_hours" })
    expect(send).toHaveBeenCalledTimes(1)
    expect(onFetchError.mock.calls[0][0].rawBody).toContain("idle_model_outside_service_hours")
  })

  it.each(["HTTP", "network"])(
    "blocks a %s retry when backoff crosses 07:00",
    async (failure) => {
      const send = vi.fn(async () => {
        if (failure === "network") throw new TypeError("fetch failed")
        return new Response(JSON.stringify({ error: { message: "temporary failure" } }), {
          status: 503,
          headers: { "content-type": "application/json" }
        })
      })
      vi.stubGlobal("fetch", send)
      vi.spyOn(Math, "random").mockReturnValue(0)
      const onRetry = vi.fn(() => vi.setSystemTime(new Date("2026-11-04T07:00:00+08:00")))
      const onRetrySuccess = vi.fn()
      const model = getModelInstance(config, { onRetry, onRetrySuccess }, 2, "agent", "thread")
      const error = await model.invoke("hello").catch((error) => error)
      expect(error).toMatchObject({ status: 400, code: "idle_model_outside_service_hours" })
      expect(isRetryableApiError(error)).toBe(false)
      expect(isRetryableManagedProviderError(error)).toBe(false)
      expect(send).toHaveBeenCalledTimes(1)
      expect(onRetry).toHaveBeenCalledTimes(1)
      expect(onRetrySuccess).toHaveBeenCalledTimes(1)
    }
  )

  it.each([
    ["pro", "production", "agent"],
    ["pro", "production", "context-compaction"],
    ["ultra", "uat", "agent"],
    ["ultra", "uat", "context-compaction"]
  ] as const)(
    "sends %s %s %s requests during the day",
    async (mode, environment, purpose) => {
      vi.spyOn(ChatOpenAICompletions.prototype, "getNumTokens").mockResolvedValue(1)
      vi.setSystemTime(new Date("2026-11-04T12:00:00+08:00"))
      const send = vi.fn<typeof fetch>(async () => reply(purpose === "context-compaction"))
      vi.stubGlobal("fetch", send)
      const thinkingConfig = {
        ...config,
        model: mode,
        idleModelEnvironment: environment,
        enableThinking: true,
        enableThinkingEffort: true,
        thinkingEffort: "high" as const
      }
      const model = getModelInstance(thinkingConfig, undefined, 2, purpose, "thread")
      expect((await model.invoke("daytime request")).content).toBe("ok")
      expect(send).toHaveBeenCalledTimes(1)
      const payload = JSON.parse(String(send.mock.calls[0][1]?.body))
      expect(payload.model).toBe(mode)
      expect(payload.chat_template_kwargs).toEqual(
        purpose === "agent"
          ? { enable_thinking: true, reasoning_effort: "high" }
          : { enable_thinking: false }
      )
    }
  )

  it("lets an existing SSE stream finish after 07:00 and blocks its next round", async () => {
    vi.spyOn(ChatOpenAICompletions.prototype, "getNumTokens").mockResolvedValue(1)
    let stream!: ReadableStreamDefaultController<Uint8Array>
    let requestSignal: AbortSignal | undefined
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller
      }
    })
    const send = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined
      markStarted()
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    })
    vi.stubGlobal("fetch", send)
    const model = getModelInstance(config, undefined, 2, "context-compaction", "thread")
    const result = model.invoke("already sent")
    await started
    vi.setSystemTime(new Date("2026-11-04T07:00:01+08:00"))
    const chunk = {
      id: "stream",
      object: "chat.completion.chunk",
      created: 1,
      model: "pro",
      choices: [
        { index: 0, delta: { role: "assistant", content: "finished" }, finish_reason: "stop" }
      ]
    }
    stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`))
    stream.close()
    expect((await result).content).toBe("finished")
    expect(requestSignal?.aborted).toBe(false)
    await expect(model.invoke("next tool round")).rejects.toMatchObject({
      status: 400,
      code: "idle_model_outside_service_hours"
    })
    expect(send).toHaveBeenCalledTimes(1)
  })
})
