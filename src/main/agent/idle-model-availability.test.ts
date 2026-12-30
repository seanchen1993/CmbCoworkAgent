import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import { once } from "node:events"
import { checkpointAttachmentBoundary, checkpointFileContext } from "../../shared/checkpoint-transcript"
import { HumanMessage } from "@langchain/core/messages"
import { ChatOpenAICompletions } from "@langchain/openai"
import * as storage from "../storage"
import { createAgentRuntime, createRetryingFetch, getModelInstance } from "./runtime"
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
  it("uses only the initiating desktop checkpoint hint, never Bot, selected or synthetic turns", () => {
    const key = "a".repeat(64)
    const human = (id: string, fields: Record<string, unknown>) => ({
      id, type: "human", content: "question", additional_kwargs: { cmb_file_context: key, ...fields }
    })
    const checkpoint = { channel_values: { messages: [
      human("first", {}), human("generate", { cmb_file_context: "generate" }),
      human("bot", { cmb_chat_images_source: "bot" }), human("subset", { cmb_selected_attachment: true }),
      human("bad", { cmb_file_context: "untrusted" }), { type: "ai", id: "answer", content: "ok" }
    ] } }
    expect(checkpointFileContext(checkpoint, "first")).toBe(key)
    expect(checkpointFileContext(checkpoint, "generate")).toBe("generate")
    for (const id of ["bot", "subset", "bad", "answer", "resume:synthetic"])
      expect(checkpointFileContext(checkpoint, id)).toBeUndefined()
  })

  it("blocks coordinator context and tool setup for a selected checkpoint before model or summary work", async () => {
    const checkpoint = { channel_values: { messages: [
      { id: "selected", type: "human", content: "part", additional_kwargs: { cmb_selected_attachment: true } }
    ] } }
    const onFinalSystemPrompt = vi.fn()
    const onContextCompaction = vi.fn()
    const onCoordinatorNotificationAction = vi.fn()
    for (const coordinatorTurnPrompt of [undefined, "OLD_WORKER_RESULT"]) {
      await expect(createAgentRuntime({
        threadId: "coordinator", workspacePath: process.cwd(), agentMode: "coordinator",
        ...checkpointAttachmentBoundary(checkpoint, "selected"),
        coordinatorTurnPrompt, onFinalSystemPrompt, onContextCompaction, onCoordinatorNotificationAction
      })).rejects.toThrow("Agent Team")
    }
    expect(onFinalSystemPrompt).not.toHaveBeenCalled()
    expect(onContextCompaction).not.toHaveBeenCalled()
    expect(onCoordinatorNotificationAction).not.toHaveBeenCalled()
  })

  it.each([{}, { botGroupId: "group" }])(
    "keeps idle Bot checkpoints on the host even after lease release (%j)", async extra => {
      const { assertWorkConversationEntry } = await import("../bots/conversation-link-authority")
      const id = "no-live-bot-lease"
      const metadata = { botHostId: "local", botId: "owner", workspacePath: process.cwd(), ...extra }
      expect(() => assertWorkConversationEntry(id, null, metadata)).toThrow("Bot 原任务")
      expect(() => assertWorkConversationEntry(id, null, metadata, { source: "bot" })).not.toThrow()
      expect(() => assertWorkConversationEntry(id, null, { workspacePath: process.cwd() })).not.toThrow()
      const checkpoint = { channel_values: { messages: [
        { type: "human", id: "selected", content: "tail", additional_kwargs: {
          cmb_selected_attachment: true, cmb_chat_images_source: "bot"
        } },
        { type: "ai", content: "response" }
      ] } }
      expect(() => checkpointAttachmentBoundary(checkpoint, "selected")).toThrow("Bot 原任务")
      expect(() => checkpointAttachmentBoundary(checkpoint, "resume:synthetic")).toThrow("选段所属消息")
      expect(() => checkpointAttachmentBoundary(checkpoint)).toThrow("选段所属消息")
      expect(checkpointAttachmentBoundary({ channel_values: { messages: [
        ...checkpoint.channel_values.messages, { type: "human", id: "next", content: "other" }
      ] } }, "resume:synthetic")).toBeUndefined()
    }
  )

  it("preserves the exact selected turn on continuation without accepting image rights", () => {
    const delivery = { version: 1, mode: "text", modelId: "route", capability: "text", omittedImages: 0 }
    const meta = { cmb_selected_attachment: true,
      cmb_attachment_delivery: { ...delivery, private: "never" } }
    const checkpoint = { channel_values: { messages: [
      { type: "human", id: "old", content: "previous" },
      { type: "human", id: "selected", content: "part", additional_kwargs: meta }
    ] } }
    expect(checkpointAttachmentBoundary(checkpoint, "old")).toBeUndefined()
    expect(checkpointAttachmentBoundary(checkpoint, "selected")).toEqual({
      selectedTurnId: "selected"
    })
    meta.cmb_attachment_delivery.mode = "images"
    expect(checkpointAttachmentBoundary(checkpoint, "selected")).toEqual({ selectedTurnId: "selected" })
  })

  it.each([307, 308, 503, 0])("keeps text attachments on the original route with status %i", async status => {
    const urls: string[] = []
    const server = createServer((req, res) => {
      urls.push(req.url!)
      req.resume()
      if (!status) { res.destroy(); return }
      res.writeHead(status, { location: "/other", "content-type": "text/plain" }).end("PRIVATE_TEXT")
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("loopback")
      const url = "http://127.0.0.1:" + address.port + "/original"
      const onHttpAttempt = vi.fn()
      const request = createRetryingFetch({ onHttpAttempt }, 4, { delivery: { mode: "text" } })
      const sent = request(url, { method: "POST", body: "PRIVATE_TEXT" })
      if (status) expect(await (await sent).text()).not.toContain("PRIVATE_TEXT")
      else await expect(sent).rejects.toThrow()
      await expect(request(url)).rejects.toThrow("待核对")
      expect(urls).toEqual(["/original"])
      expect(JSON.stringify(onHttpAttempt.mock.calls)).not.toContain("PRIVATE_TEXT")
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it.each([
    ["text/html", "<html>login</html>", 200],
    ["application/json", "", 200],
    ["text/event-stream", ": heartbeat\n\n", 200],
    ["text/event-stream", 'data: {"error":"failed"}\n\n', 200],
    ["text/html", "redirect", 307]
  ] as const)("leaves non-protocol replies unresolved for %s %s", async (mime, text, status) => {
    const send = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
      new Response(text, { status, headers: { "content-type": mime } }))
    vi.stubGlobal("fetch", send)
    const delivery = { attempt: vi.fn(), confirmed: vi.fn() }
    const onHttpAttempt = vi.fn()
    const request = createRetryingFetch({ onHttpAttempt }, 4, { delivery })
    await (await request("http://localhost", { body: "PRIVATE" })).text()
    expect(send.mock.calls[0][1]?.redirect).toBe("manual")
    expect(delivery.attempt).toHaveBeenCalledOnce()
    expect(delivery.confirmed).not.toHaveBeenCalled()
    expect(onHttpAttempt).toHaveBeenCalled()
    expect(JSON.stringify(onHttpAttempt.mock.calls)).not.toContain("PRIVATE")
    await expect(request("http://localhost")).rejects.toThrow("待核对")
    expect(send).toHaveBeenCalledOnce()
  })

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

  it.each([503, 0])("never retries a tool follow-up after first acceptance (%i)", async status => {
    const delivery = { attempt: vi.fn(), confirmed: vi.fn() }
    const send = vi.fn(async () => {
      if (!status) throw new TypeError("disconnected")
      return new Response(null, { status })
    }).mockResolvedValueOnce(Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] }))
    vi.stubGlobal("fetch", send)
    const request = createRetryingFetch(undefined, 4, { delivery })
    await (await request("http://localhost")).text()
    expect(delivery.confirmed).toHaveBeenCalledOnce()
    if (status) expect((await request("http://localhost")).status).toBe(503)
    else await expect(request("http://localhost")).rejects.toThrow(/^模型请求 · 模型连接失败，请检查网络和接口地址$/)
    expect(send).toHaveBeenCalledTimes(2)
    expect(delivery.attempt).toHaveBeenCalledOnce()
  })

  it.each(["unknown", "rejected", "confirmed"])("records %s without automatic re-dispatch", async outcome => {
    const callbacks = { attempt: vi.fn(), confirmed: vi.fn(), rejected: vi.fn() }
    const send = vi.fn(async () => {
      if (outcome === "unknown") throw new TypeError("connection lost")
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] },
        { status: outcome === "rejected" ? 400 : 200 })
    })
    vi.stubGlobal("fetch", send)
    const fetch = createRetryingFetch(undefined, 4, { delivery: callbacks })
    if (outcome === "unknown") await expect(fetch("http://localhost", {})).rejects.toThrow(/^模型请求 · 模型连接失败，请检查网络和接口地址$/)
    else await (await fetch("http://localhost", {})).text()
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
