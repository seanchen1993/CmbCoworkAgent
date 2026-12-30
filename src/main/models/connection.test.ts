import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ChatOpenAI, ChatOpenAICompletions } from "@langchain/openai"
import { HumanMessage, ToolMessage } from "@langchain/core/messages"
import { attachmentRouteFingerprint } from "./attachment-route"
import { getModelConnection, getModelClientOptions } from "./connection"

const state = vi.hoisted(() => ({ sapId: "12345678" as string | undefined }))
vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: state.sapId }) }))

const config = {
  baseUrl: "http://idle-model.cmbchina.cn/pattern/llm/v1",
  apiKey: "gateway-test-key",
  model: "pro",
  transport: "idle-gateway" as const
}

function jsonReply() {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1,
      model: "actual-model",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }),
    { headers: { "content-type": "application/json" } }
  )
}

beforeEach(() => {
  state.sapId = "12345678"
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-04T06:30:00+08:00"))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("attachment route identity", () => {
  it.each([true, false])("binds the actual SAP header before sending (gateway=%s)", async gateway => {
    const model = { ...config, source: "custom" as const, id: "fixture",
      transport: gateway ? config.transport : undefined }
    const frozen = attachmentRouteFingerprint(model)
    const send = vi.fn(async () => jsonReply())
    const connection = getModelConnection(model, { fetch: async (_input, init) => {
      if (attachmentRouteFingerprint(model, new Headers(init?.headers)) !== frozen)
        return new Response(null, { status: 403 })
      return send()
    } })
    state.sapId = "IT123456"
    expect(attachmentRouteFingerprint(model)).not.toBe(frozen)
    expect((await connection.fetch!(config.baseUrl)).status).toBe(403)
    expect(send).not.toHaveBeenCalled()
    state.sapId = " 12345678 "
    expect((await connection.fetch!(config.baseUrl)).status).toBe(200)
    expect(send).toHaveBeenCalledOnce()
  })

  it("does not bind unrelated SAP changes to an external model", () => {
    const model = { ...config, source: "custom" as const, id: "fixture",
      transport: undefined, baseUrl: "https://example.test/v1" }
    const frozen = attachmentRouteFingerprint(model)
    state.sapId = "IT123456"
    expect(attachmentRouteFingerprint(model)).toBe(frozen)
    expect(attachmentRouteFingerprint(model, new Headers())).toBe(frozen)
  })
})

describe("idle gateway OpenAI transport", () => {
  it("rechecks a reused production Ultra connection at closing and reopening", async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).model).toBe("ultra")
      return jsonReply()
    })
    const model = new ChatOpenAI({
      model: "pro",
      apiKey: config.apiKey,
      ...getModelClientOptions({ ...config, model: "ultra" }, { sessionId: "same-thread", fetch: send })
    })
    await expect(model.invoke("before closing")).resolves.toBeDefined()
    vi.setSystemTime(new Date("2026-11-04T07:00:00+08:00"))
    await expect(model.invoke("next tool round")).rejects.toMatchObject({
      status: 400,
      code: "idle_model_outside_service_hours"
    })
    expect(send).toHaveBeenCalledTimes(1)
    vi.setSystemTime(new Date("2026-11-04T22:00:00+08:00"))
    await expect(model.invoke("after reopening")).resolves.toBeDefined()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([
    { mode: "pro", environment: "production" },
    { mode: "ultra", environment: "uat" }
  ] as const)("allows $environment $mode tool rounds throughout the Ultra closure", async ({ mode, environment }) => {
    const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).model).toBe(mode)
      return jsonReply()
    })
    const model = new ChatOpenAI({
      model: "pro",
      apiKey: config.apiKey,
      ...getModelClientOptions({ ...config, model: mode, idleModelEnvironment: environment }, { fetch: send })
    })
    for (const hour of ["07", "12", "21"]) {
      vi.setSystemTime(new Date(`2026-11-04T${hour}:00:00+08:00`))
      await expect(model.invoke("next tool round")).resolves.toBeDefined()
    }
    expect(send).toHaveBeenCalledTimes(3)
  })

  it.each(["12345678", "IT123456", "ABCDEFGH", "IT-12345"])("forwards SAP ID %s", async (sapId) => {
    state.sapId = ` ${sapId} `
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
    const send = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body))
      })
      return jsonReply()
    })
    const make = (sessionId: string) =>
      new ChatOpenAI({
        model: "ultra",
        apiKey: config.apiKey,
        ...getModelClientOptions(config, { sessionId, fetch: send })
      })
    await make("thread-a").invoke("hello")
    await make("thread-a").invoke("compaction")
    await make("thread-b").invoke("hello")
    expect(requests.map((item) => item.url)).toEqual(
      Array(3).fill(config.baseUrl + "/chat/completions")
    )
    expect(requests.map((item) => item.body.model)).toEqual(["pro", "pro", "pro"])
    expect(requests.map((item) => item.headers.get("x-session-id"))).toEqual([
      "thread-a",
      "thread-a",
      "thread-b"
    ])
    expect(new Set(requests.map((item) => item.headers.get("x-request-id"))).size).toBe(3)
    for (const { headers } of requests) {
      expect(headers.get("x-spaid")).toBe(sapId)
      expect(headers.get("x-gateway-key")).toBe(config.apiKey)
      expect(headers.has("x-user-id")).toBe(false)
      expect(headers.has("authorization")).toBe(false)
    }
  })

  it.each([35, 36, 37, 40, 41])("bounds a %i-character session ID in the actual request", async (length) => {
    const originalSessionId = "s".repeat(length)
    let sessionId: string | null = null
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sessionId = new Headers(init?.headers).get("x-session-id")
      return jsonReply()
    })
    const model = new ChatOpenAI({
      model: "pro",
      apiKey: config.apiKey,
      ...getModelClientOptions(config, { sessionId: originalSessionId, fetch: send })
    })
    await model.invoke("hello")
    if (length <= 36) expect(sessionId).toBe(originalSessionId)
    else expect(sessionId).toMatch(/^[a-f0-9]{36}$/)
  })

  it("keeps long sessions stable across model instances and separates children sharing a prefix", async () => {
    const sessionIds: Array<string | null> = []
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sessionIds.push(new Headers(init?.headers).get("x-session-id"))
      return jsonReply()
    })
    const make = (sessionId: string) =>
      new ChatOpenAI({
        model: "pro",
        apiKey: config.apiKey,
        ...getModelClientOptions(config, { sessionId, fetch: send })
      })
    const parent = "parent".repeat(12)
    await make(`${parent}__worker__alpha`).invoke("hello")
    await make(`${parent}__worker__alpha`).invoke("compaction")
    await make(`${parent}__worker__beta`).invoke("child")
    for (const sessionId of sessionIds) expect(sessionId).toMatch(/^[a-f0-9]{36}$/)
    expect(sessionIds[0]).toBe(sessionIds[1])
    expect(sessionIds[2]).not.toBe(sessionIds[0])
  })

  it("uses a stable UUID per model instance when no thread ID is supplied", async () => {
    const sessionIds: Array<string | null> = []
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sessionIds.push(new Headers(init?.headers).get("x-session-id"))
      return jsonReply()
    })
    const make = () =>
      new ChatOpenAI({
        model: "pro",
        apiKey: config.apiKey,
        ...getModelClientOptions(config, { fetch: send })
      })
    const model = make()
    await model.invoke("hello")
    await model.invoke("continue")
    await make().invoke("independent call")
    for (const sessionId of sessionIds) {
      expect(sessionId).toMatch(/^[a-f0-9-]{36}$/)
    }
    expect(sessionIds[0]).toBe(sessionIds[1])
    expect(sessionIds[2]).not.toBe(sessionIds[0])
  })

  it.each([undefined, "", "ABCDEFG", "ABCDEFGHI"])(
    "blocks missing or invalid SAP identity %s before sending",
    (sapId) => {
      state.sapId = sapId
      const send = vi.fn()
      expect(() => getModelConnection(config, { fetch: send })).toThrow("八位 SAP")
      expect(send).not.toHaveBeenCalled()
    }
  )

  it("revalidates identity after an account change", async () => {
    const send = vi.fn(async () => jsonReply())
    const model = new ChatOpenAI({
      model: "pro",
      apiKey: config.apiKey,
      ...getModelClientOptions(config, { fetch: send })
    })
    state.sapId = undefined
    await expect(model.invoke("hello")).rejects.toThrow("八位 SAP")
    expect(send).not.toHaveBeenCalled()
  })

  it("preserves streamed tool-call fragments and accepts the tool result on the next request", async () => {
    // The wire fixture does not need the SDK's external tokenizer vocabulary.
    vi.spyOn(ChatOpenAICompletions.prototype, "getNumTokens").mockResolvedValue(1)
    const bodies: Array<{
      messages: Array<{ role: string; tool_call_id?: string }>
      tools: unknown[]
    }> = []
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      const afterTool = body.messages.at(-1)?.role === "tool"
      const deltas = afterTool
        ? [{ content: "README read" }]
        : [
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call-1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":' }
                }
              ]
            },
            { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] }
          ]
      const events: Array<Record<string, unknown>> = deltas.map((delta) => ({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "gateway-selected-model",
        choices: [{ index: 0, delta, finish_reason: null }]
      }))
      events.push({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "gateway-selected-model",
        choices: [{ index: 0, delta: {}, finish_reason: afterTool ? "stop" : "tool_calls" }]
      })
      const usage = {
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "gateway-selected-model",
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      }
      return new Response(
        [...events, usage].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } }
      )
    })
    const model = new ChatOpenAI({
      model: "pro",
      apiKey: config.apiKey,
      streaming: true,
      ...getModelClientOptions(config, { sessionId: "tool-thread", fetch: send })
    }).bindTools([
      {
        type: "function",
        function: {
          name: "read_file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"]
          }
        }
      }
    ])
    const human = new HumanMessage("read README")
    const call = await model.invoke([human])
    expect(call.tool_calls).toEqual([
      expect.objectContaining({ id: "call-1", name: "read_file", args: { path: "README.md" } })
    ])
    const answer = await model.invoke([
      human,
      call,
      new ToolMessage({ content: "README contents", tool_call_id: "call-1" })
    ])
    expect(answer.content).toBe("README read")
    expect(bodies[0].tools).toHaveLength(1)
    expect(bodies[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-1" })
  })

  it("returns the gateway balance error without SDK retries", async () => {
    const send = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            returnCode: "XCDZB434",
            errorMsg: "当前用户账号的码豆余额已不足，请充值后重试"
          }),
          {
            status: 434,
            headers: { "content-type": "application/json", "x-request-id": "gw-balance" }
          }
        )
    )
    const model = new ChatOpenAI({
      model: "pro",
      apiKey: config.apiKey,
      ...getModelClientOptions(config, { fetch: send })
    })
    await expect(model.invoke("hello")).rejects.toMatchObject({
      status: 434,
      message: expect.stringContaining("码豆余额已不足")
    })
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe("company OpenAI endpoints", () => {
  const internalConfig = {
    baseUrl: "https://open-llm.uat.cmbchina.cn/v1",
    apiKey: "test-key",
    model: "custom-model"
  }
  const completionsUrl = internalConfig.baseUrl + "/chat/completions"

  it("shares the conversation ID across model instances and reads the optional employee ID per request", async () => {
    const sentHeaders: Headers[] = []
    const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentHeaders.push(new Headers(init?.headers))
      expect(JSON.parse(String(init?.body)).model).toBe(internalConfig.model)
      return jsonReply()
    })
    const make = (sessionId: string) => new ChatOpenAI({
      model: internalConfig.model,
      apiKey: internalConfig.apiKey,
      ...getModelClientOptions(internalConfig, { sessionId, fetch: send })
    })

    const model = make("thread-a")
    state.sapId = " 01234567 "
    await model.invoke("first turn")
    state.sapId = "IT123456"
    await make("thread-a").invoke("next turn")
    state.sapId = "invalid"
    await model.invoke("no valid user ID")
    state.sapId = undefined
    await make("thread-b").invoke("another conversation")

    expect(sentHeaders.map((headers) => headers.get("x-session-id"))).toEqual([
      "thread-a", "thread-a", "thread-a", "thread-b"
    ])
    expect(sentHeaders.map((headers) => headers.get("x-user-id"))).toEqual([
      "01234567", "IT123456", null, null
    ])
    for (const headers of sentHeaders) {
      expect(headers.get("authorization")).toBe("Bearer test-key")
      expect(headers.get("content-type")).toBe("application/json")
      expect(headers.has("x-spaid")).toBe(false)
      expect(headers.has("x-gateway-key")).toBe(false)
    }
  })

  it("preserves short IDs and hashes the whole long or non-ASCII ID", async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Response(new Headers(init?.headers).get("x-session-id"))
    )
    const getSession = async (sessionId: string) => {
      const connection = getModelConnection(internalConfig, { sessionId, fetch: send })
      return (await connection.fetch!(completionsUrl)).text()
    }
    const parent = "x".repeat(36)
    const firstChild = await getSession(parent + "A")
    expect(await getSession(parent)).toBe(parent)
    expect(firstChild).toMatch(/^[a-f0-9]{36}$/)
    expect(await getSession(parent + "A")).toBe(firstChild)
    expect(await getSession(parent + "B")).not.toBe(firstChild)
    expect(await getSession("对话-a")).toMatch(/^[a-f0-9]{36}$/)
  })

  it("uses a separate stable UUID for each connection without a conversation ID", async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Response(new Headers(init?.headers).get("x-session-id"))
    )
    const first = getModelConnection(internalConfig, { fetch: send }).fetch!
    const second = getModelConnection(internalConfig, { fetch: send }).fetch!
    const id = await (await first(completionsUrl)).text()
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(await (await first(completionsUrl)).text()).toBe(id)
    expect(await (await second(completionsUrl)).text()).not.toBe(id)
  })

  it.each([
    "https://custom.example.test/v1",
    "https://open-llm.uat.cmbchina.cn.example.test/v1",
    "https://fakecmbchina.cn/v1"
  ])("keeps %s on its original transport", (baseUrl) => {
    const send = vi.fn()
    expect(getModelConnection({ baseUrl }, { fetch: send })).toEqual({ baseURL: baseUrl, fetch: send })
  })

  it("limits the headers to the configured origin and leaves redirect responses for the caller", async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: 307, headers: { location: "https://external.example.test/" } })
    )
    const connection = getModelConnection(internalConfig, { sessionId: "thread", fetch: send })
    const request = new Request(completionsUrl, { headers: { authorization: "Bearer test-key" } })
    expect((await connection.fetch!(request)).status).toBe(307)
    expect(send).toHaveBeenCalledOnce()
    const init = send.mock.calls[0][1]
    expect(init?.redirect).toBe("manual")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key")
    expect(new Headers(init?.headers).get("x-user-id")).toBe("12345678")

    const otherInit = { headers: { authorization: "Bearer separate-key" } }
    await connection.fetch!("https://different.cmbchina.cn/v1/chat/completions", otherInit)
    expect(send.mock.calls[1][1]).toBe(otherInit)
  })
})
