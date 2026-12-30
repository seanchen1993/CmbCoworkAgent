import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_MODEL_RETRY_SETTINGS,
  MODEL_RETRY_FIXED_DELAY_MS,
  MODEL_RETRY_UNLIMITED,
  type ModelRetryInfo
} from "../../shared/model-retry-settings"
import * as storage from "../storage"
import { FileAccessError } from "../file-runtime/failure"
import { createRetryingFetch, getModelInstance } from "./runtime"
import { runWorkflowSubagent } from "./workflow/subagent"
import { createDesignModel } from "../services/design/model"
import { classifyApiError, extractErrorDetail, getMaodouQuotaStatus, isResumableStreamFailure, isRetryableApiError } from "./failover"

const endpoint = "https://model.example.test/v1/chat/completions"

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("managed session model retries", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 0,
      statusOverrides: { 432: 0, 433: { timeoutMinutes: 1 }, 403: 5 },
      unlimitedTimeoutMinutes: null
    })
  })

  it.each(["agent", "context-compaction"] as const)("keeps ordinary retries until generation starts (%s)", async purpose => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.mocked(storage.getStoredModelRetrySettings).mockReturnValue({ ...DEFAULT_MODEL_RETRY_SETTINGS, maxRetries: 1 })
    vi.spyOn(storage, "getUserInfo").mockReturnValue({ sapId: "12345678" })
    const sessions: string[] = []
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_, init) => {
      sessions.push(new Headers(init?.headers).get("x-session-id")!)
      if (sessions.length === 2) {
        const payload = { choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }
        return purpose === "agent" ? Response.json(payload) : new Response(
          'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } }
        )
      }
      return Response.json({ error: { message: "sensitive upstream detail" } }, { status: 503 })
    }))
    const turn = { runs: 0 }
    const check = vi.fn()
    const client = getModelInstance(
      { id: "test", model: "test", apiKey: "fixture", baseUrl: "https://model.cmbchina.cn/v1" },
      undefined, 2, purpose, "isolated", check,
      { previouslyConfirmed: true, generation: { threadId: "ordinary", turn } }
    )
    const first = client.invoke("hello")
    await vi.advanceTimersByTimeAsync(10000)
    expect((await first).content).toBe("ok")
    expect(sessions).toEqual(["ordinary", "ordinary"])
    expect(check).not.toHaveBeenCalled()
    turn.runs++
    const report = client.invoke([{ role: "tool", tool_call_id: "run", content: "report" }]).catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(10000)
    expect(await report).toMatchObject({ message: expect.stringContaining(purpose === "context-compaction" ? "上下文压缩" : "工具结果回传") })
    expect(sessions).toEqual(["ordinary", "ordinary", "isolated"])
    expect(check).toHaveBeenCalledOnce()
  })

  it.each([
    [485, { returnCode: "LAILAS1485", errorMsg: '输入参数异常.{"returnCode":"LAILGW0429","errorMsg":"PRIVATE"}' }, "请求速率受限，请稍后重试 · HTTP 485 · LAILGW0429"],
    [485, { returnCode: "LAILAS1485", errorMsg: '输入参数异常.{"error":{"param":"temperature","code":"unsupported_parameter","message":"PRIVATE"}}' }, "模型不支持请求参数 temperature · HTTP 485 · LAILAS1485"],
    [485, { returnCode: "XCDZB485", errorMsg: "模型服务内部异常 PRIVATE" }, "模型服务内部异常 · HTTP 485 · XCDZB485"],
    [485, { error: "unsupported tools PRIVATE" }, "模型不支持当前工具调用格式 · HTTP 485"],
    [485, { detail: "invalid_api_key PRIVATE" }, "模型接口认证失败 · HTTP 485"],
    [485, { error: { message: "PRIVATE", code: "PRIVATE", param: "PRIVATE" } }, "未识别出可安全显示的具体原因 · HTTP 485"],
    [400, { error: { message: "Unsupported tools PRIVATE" } }, "模型不支持当前工具调用格式 · HTTP 400"],
    [404, { error: { code: "model_not_found", message: "PRIVATE" } }, "目标模型不存在 · HTTP 404"],
    [400, { error: { code: "idle_model_outside_service_hours", message: "PRIVATE" } }, "当前为非服务时段"],
    [413, { message: "PRIVATE" }, "请求内容超过接口大小限制 · HTTP 413"],
    [503, { message: "PRIVATE" }, "模型服务暂时不可用 · HTTP 503"],
    [307, {}, "已阻止模型接口重定向"],
    [304, {}, "未返回有效响应"]
  ] as const)("shows a safe cause and the current attachment phase for HTTP %i", async (status, payload, reason) => {
    const onFetchError = vi.fn()
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const send = vi.fn(async () => new Response(status === 304 ? null : JSON.stringify({
      ...payload, echo: "data:image/jpeg;base64,PRIVATE https://PRIVATE/?key=PRIVATE"
    }), { status, headers: { "x-request-id": "PRIVATE", location: "https://PRIVATE/" } }))
    vi.stubGlobal("fetch", send)
    const request = createRetryingFetch({ onFetchError }, 3, { delivery: {} })
    const messages = [{ role: "tool", content: "PRIVATE" }, { role: "user", content: "PRIVATE" }]
    const res = await request(endpoint, { body: JSON.stringify({ messages }) })
    const detail = extractErrorDetail({ headers: res.headers })
    expect(detail.reason).toContain("首次请求")
    expect(detail.reason).toContain(reason)
    expect(detail.status).toBe(status)
    expect(JSON.stringify([detail, await res.json(), onFetchError.mock.calls, log.mock.calls])).not.toContain("PRIVATE")
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: "manual" }))
  })

  it.each(["agent", "context-compaction"] as const)("keeps a safe connection failure through the SDK for %s", async purpose => {
    const send = vi.fn().mockRejectedValue(new Error("https://PRIVATE/?prompt=PRIVATE"))
    vi.stubGlobal("fetch", send)
    const client = getModelInstance(
      { id: "test", model: "sample", apiKey: "fixture", baseUrl: "http://internal.test/v1" },
      undefined, 3, purpose, "isolated", () => {}, { previouslyConfirmed: true }
    )
    const result = client.invoke("PRIVATE").catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(10000)
    const detail = extractErrorDetail(await result)
    expect(detail.code).toBe("network_error")
    expect(detail.reason).toBe((purpose === "agent" ? "首次请求" : "上下文压缩") + " · 模型连接失败，请检查网络和接口地址")
    expect(JSON.stringify(detail)).not.toContain("PRIVATE")
    expect(send).toHaveBeenCalledOnce()
    const untrusted = Object.assign(new Error("PRIVATE"), { code: "MODEL_FETCH_RETRIES_EXHAUSTED" })
    expect(extractErrorDetail(new Error("Connection error.", { cause: untrusted })).reason).toBe("Connection error.")
  })

  it("does not expose the network error or repeat an attachment request", async () => {
    const send = vi.fn().mockRejectedValue(Error("https://PRIVATE/"))
    vi.stubGlobal("fetch", send)
    const request = createRetryingFetch({}, 3, { delivery: {} })
    await expect(request(endpoint, { body: JSON.stringify({ messages: [{ role: "tool" }] }) }))
      .rejects.toThrow(/^工具结果回传 · 模型连接失败，请检查网络和接口地址$/)
    expect(send).toHaveBeenCalledOnce()
  })

  it.each([false, true])("never retries an unconfirmed attachment (managed=%s)", async managed => {
    const send = vi.fn(async () => new Response(null, { status: 433 }))
    vi.stubGlobal("fetch", send)
    const delivery = { attempt: vi.fn(), confirmed: vi.fn(), rejected: vi.fn() }
    const onRetry = vi.fn()
    const request = createRetryingFetch({ isManagedSession: () => managed, onRetry }, 4, { delivery })
    expect((await request(endpoint)).status).toBe(433)
    expect(delivery.attempt).toHaveBeenCalledOnce()
    expect(delivery.confirmed).not.toHaveBeenCalled()
    expect(delivery.rejected).toHaveBeenCalledWith(433)
    await expect(request(endpoint)).rejects.toThrow("待核对")
    expect(onRetry).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
  })

  it("blocks historical images on revocation before the first generation run", async () => {
    vi.useRealTimers()
    const send = vi.fn()
    vi.stubGlobal("fetch", send)
    const check = vi.fn(() => { throw new FileAccessError("account") })
    const model = getModelInstance(
      { id: "test", model: "test", apiKey: "fixture", baseUrl: "https://fixture.test/v1", inputModalities: ["text", "image"] },
      undefined, 2, "agent", "isolated", check,
      { previouslyConfirmed: true, generation: { threadId: "ordinary", turn: { runs: 0 } } }
    )
    const result = await model.invoke([
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
      { role: "assistant", content: "ok" },
      { role: "user", content: "continue" }
    ]).catch((error: unknown) => error)
    expect(extractErrorDetail(result)).toMatchObject({ status: 403, statusLabel: "文件任务授权已失效" })
    expect(check).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
  })

  it("does not suggest changing API keys for local file revocations", () => {
    const reason = new FileAccessError("account").message
    for (const error of [new Error("403 " + reason), { status: 403, error: { message: reason } }]) {
      const detail = extractErrorDetail(error)
      expect(detail).toMatchObject({ status: 403, statusLabel: "文件任务授权已失效", reason })
      expect(detail.hint).toBeUndefined()
    }
    expect(extractErrorDetail(new Error("403 Forbidden")).hint).toContain("API Key")
  })

  it("reports a local file revocation without retrying or forwarding arbitrary errors", async () => {
    const send = vi.fn()
    vi.stubGlobal("fetch", send)
    for (const error of [new FileAccessError("account"), new Error("PRIVATE")]) {
      const request = createRetryingFetch(undefined, 2, {
        delivery: { previouslyConfirmed: true },
        validateImageAccess: () => { throw error }
      })
      const result = await request(endpoint)
      expect(result.status).toBe(403)
      const body = await result.text()
      expect(body).toContain(error instanceof FileAccessError ? "登录会话" : "附件接收端")
      expect(body).not.toContain("PRIVATE")
    }
    expect(send).not.toHaveBeenCalled()
  })

  it("blocks automatic managed retries and rechecks each explicit call after the first receipt", async () => {
    const send = vi.fn(async () => new Response(null, { status: 503 }))
    vi.stubGlobal("fetch", send)
    const delivery = { previouslyConfirmed: true, attempt: vi.fn() }
    const validateImageAccess = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => {
      throw new Error("revoked")
    })
    const request = createRetryingFetch({ isManagedSession: () => true }, 1, { delivery, validateImageAccess })
    const result = request(endpoint)
    await vi.runAllTimersAsync()
    expect((await result).status).toBe(503)
    expect(validateImageAccess).toHaveBeenCalledOnce()
    expect((await request(endpoint)).status).toBe(403)
    expect(validateImageAccess).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledOnce()
    expect(delivery.attempt).not.toHaveBeenCalled()
  })

  it.each(["api", "pro", "ultra"])("shares one hour across mixed errors on %s", async (model) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.spyOn(storage, "getUserInfo").mockReturnValue({ sapId: "12345678" })
    let attempts = 0
    const send = vi.fn(async () => {
      const status = [432, 433, 504, 0][attempts++ % 4]
      if (!status) throw new TypeError("fetch failed")
      return new Response(null, { status })
    })
    vi.stubGlobal("fetch", send)
    const onRetry = vi.fn<(info: ModelRetryInfo) => void>()
    const client = getModelInstance(
      {
        id: "test",
        model,
        apiKey: "synthetic",
        baseUrl: endpoint,
        ...(model === "api" ? {} : { transport: "idle-gateway", idleModelEnvironment: "uat" })
      },
      { isManagedSession: () => true, onRetry }
    )
    const startedAt = Date.now()
    const result = client
      .invoke("hello")
      .catch((error) => ({ error, elapsed: Date.now() - startedAt }))
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(await result).toMatchObject({
      elapsed: 60 * 60_000,
      error: { message: expect.stringContaining("60 分钟") }
    })
    expect(attempts).toBeGreaterThan(10)
    expect(onRetry).toHaveBeenCalled()
    for (const [info] of onRetry.mock.calls) {
      expect(info.deadlineAt).toBe(startedAt + 60 * 60_000)
    }
  })

  it("starts a new time limit after every success across hours of managed work", async () => {
    let recovery: number
    const send = vi.fn(
      async () => new Response(null, { status: Date.now() < recovery ? 433 : 200 })
    )
    vi.stubGlobal("fetch", send)
    const clear = vi.fn()
    const request = createRetryingFetch({ isManagedSession: () => true, onRetrySuccess: clear })
    const start = Date.now()
    for (let i = 0; i < 4; i++) {
      recovery = Date.now() + 45 * 60_000
      const result = request(endpoint)
      await vi.runAllTimersAsync()
      expect((await result).status).toBe(200)
    }
    expect(Date.now() - start).toBeGreaterThanOrEqual(3 * 60 * 60_000)
    expect(clear).toHaveBeenCalledTimes(4)
  })

  it.each([403, 434, 435])("does not extend a terminal HTTP %i error", async (status) => {
    const send = vi.fn(async () => new Response(null, { status }))
    vi.stubGlobal("fetch", send)
    const response = await createRetryingFetch({ isManagedSession: () => true })(endpoint)
    expect(response.status).toBe(status)
    expect(send).toHaveBeenCalledOnce()
  })

  it("cancels managed backoff immediately when the chat is stopped", async () => {
    const controller = new AbortController()
    const send = vi.fn(async () => new Response(null, { status: 504 }))
    vi.stubGlobal("fetch", send)
    const result = createRetryingFetch({
      isManagedSession: () => true,
      onRetry: () => setTimeout(() => controller.abort(), 100)
    })(endpoint, { signal: controller.signal })
    const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(100)
    await rejected
    expect(send).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("restores the chat rule before sending a pending retry when management stops", async () => {
    let managed = true
    const send = vi.fn(async () => new Response("limited", { status: 432 }))
    vi.stubGlobal("fetch", send)
    const clear = vi.fn()
    const result = createRetryingFetch({
      isManagedSession: () => managed,
      onRetry: () => {
        managed = false
      },
      onRetrySuccess: clear
    })(endpoint)
    await vi.runAllTimersAsync()
    expect(await (await result).text()).toBe("limited")
    expect(clear).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
  })
})

describe("model HTTP retry settings", () => {
  it.each(["socket", "dns", "timeout", "http"] as const)("hands an exhausted %s request to routing without a checkpoint replay", async (failure) => {
    vi.useRealTimers()
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 0, statusOverrides: {}, unlimitedTimeoutMinutes: null
    })
    const send = vi.fn(async () => {
      if (failure === "http") {
        return Response.json({ error: { message: "socket hang up" } }, { status: 503 })
      }
      if (failure === "timeout") throw new DOMException("Per-attempt timeout", "TimeoutError")
      const code = failure === "socket" ? "ECONNRESET" : "ENOTFOUND"
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) })
    })
    vi.stubGlobal("fetch", send)
    const model = getModelInstance({ id: "test", model: "test", apiKey: "fixture", baseUrl: endpoint })
    const error = await model.invoke("hello").catch((cause: unknown) => cause)
    expect(send).toHaveBeenCalledOnce()
    expect(isResumableStreamFailure(error)).toBe(false)
    expect(isRetryableApiError(error)).toBe(true)
    expect(classifyApiError(error)).toBe(failure === "http" ? "server_error" : "network_error")
  })

  it("does not start a fresh workflow session for a final HTTP error mentioning structured_output", async () => {
    vi.useRealTimers()
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 0, statusOverrides: {}, unlimitedTimeoutMinutes: null
    })
    const send = vi.fn(async () => Response.json({ error: { message: "structured_output rate limit" } }, { status: 429 }))
    vi.stubGlobal("fetch", send)
    const model = getModelInstance({ id: "test", model: "test", apiKey: "fixture", baseUrl: endpoint })
    const createRuntime = vi.fn(async () => ({
      stream: async () => {
        await model.invoke("hello")
        throw new Error("expected the model to reject the request")
      }
    }))
    await expect(runWorkflowSubagent({
      parentThreadId: "test", defaultModelId: "test", createRuntime,
      cleanupThread: async () => {}, isResumableStreamFailure
    }, {
      runId: "wf_retry", agentIndex: 0, prompt: "hello", label: "test", schema: { type: "object" },
      signal: new AbortController().signal
    })).rejects.toMatchObject({ status: 429 })
    expect(send).toHaveBeenCalledOnce()
    expect(createRuntime).toHaveBeenCalledOnce()
  })

  it.each([[undefined, 11], [3, 3]])(
    "uses the default or caller-provided attempt count %s when no retry settings were saved",
    async (maxAttempts, totalRequests) => {
      vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue(DEFAULT_MODEL_RETRY_SETTINGS)
      const fetchModel = vi.fn(async () => new Response(null, { status: 432 }))
      vi.stubGlobal("fetch", fetchModel)
      const request = createRetryingFetch(undefined, maxAttempts)(endpoint)
      await vi.runAllTimersAsync()
      expect((await request).status).toBe(432)
      expect(fetchModel).toHaveBeenCalledTimes(totalRequests)
    }
  )

  it.each([[432, 4], [429, 1], [503, 3], [480, 2]])(
    "applies the status override before the default for HTTP %i",
    async (status, attempts) => {
      vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
        maxRetries: 2,
        statusOverrides: { 432: 3, 429: 0, 480: 1 },
        unlimitedTimeoutMinutes: null
      })
      const fetchModel = vi.fn(async () => new Response(null, { status }))
      vi.stubGlobal("fetch", fetchModel)
      const request = createRetryingFetch()(endpoint)
      await vi.runAllTimersAsync()
      expect((await request).status).toBe(status)
      expect(fetchModel).toHaveBeenCalledTimes(attempts)
    }
  )

  it("retries until success with a fixed delay after the sixth retry", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 0,
      statusOverrides: { 432: MODEL_RETRY_UNLIMITED },
      unlimitedTimeoutMinutes: 5
    })
    let attempts = 0
    const fetchModel = vi.fn(async () => new Response(null, { status: ++attempts > 8 ? 200 : 432 }))
    const onRetry = vi.fn<(info: ModelRetryInfo) => void>()
    const onRetryStart = vi.fn<(info: ModelRetryInfo) => void>()
    const onRetrySuccess = vi.fn()
    vi.stubGlobal("fetch", fetchModel)
    const request = createRetryingFetch({ onRetry, onRetryStart, onRetrySuccess })(endpoint)
    await vi.runAllTimersAsync()
    expect((await request).status).toBe(200)
    expect(fetchModel).toHaveBeenCalledTimes(9)
    expect(onRetry.mock.calls.map(([info]) => info.delayMs)).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000,
      MODEL_RETRY_FIXED_DELAY_MS, MODEL_RETRY_FIXED_DELAY_MS
    ])
    expect(onRetry.mock.calls.every(([info]) => info.maxRetries === MODEL_RETRY_UNLIMITED)).toBe(true)
    expect(onRetryStart).toHaveBeenCalledTimes(8)
    expect(onRetryStart).toHaveBeenLastCalledWith(expect.objectContaining({
      attempt: 8, phase: "requesting", delayMs: 0
    }))
    expect(onRetrySuccess).toHaveBeenCalledOnce()
  })

  it("cancels unlimited retries while waiting in the fixed-delay phase", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: MODEL_RETRY_UNLIMITED,
      statusOverrides: {},
      unlimitedTimeoutMinutes: 5
    })
    const controller = new AbortController()
    const fetchModel = vi.fn(async () => new Response(null, { status: 429 }))
    vi.stubGlobal("fetch", fetchModel)
    const request = createRetryingFetch({
      onRetry: ({ attempt }) => {
        if (attempt === 7) setTimeout(() => controller.abort(), 250)
      }
    })(new Request(endpoint, { signal: controller.signal }))
    const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" })
    await vi.runAllTimersAsync()
    await rejected
    expect(fetchModel).toHaveBeenCalledTimes(7)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("stops at the time limit when the next fixed or exponential wait would run past it", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: MODEL_RETRY_UNLIMITED,
      statusOverrides: {},
      unlimitedTimeoutMinutes: 1
    })
    const fetchModel = vi.fn(async () => new Response(null, { status: 429 }))
    const onRetry = vi.fn<(info: ModelRetryInfo) => void>()
    vi.stubGlobal("fetch", fetchModel)
    const startedAt = Date.now()
    const request = createRetryingFetch({ onRetry })(endpoint)
    await vi.runAllTimersAsync()
    const response = await request
    expect(Date.now() - startedAt).toBe(60_000)
    expect(fetchModel).toHaveBeenCalledTimes(6)
    expect(onRetry).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: "waiting",
      attempt: 6,
      delayMs: 29_000,
      retryAt: startedAt + 63_000,
      deadlineAt: startedAt + 60_000
    }))
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      error: { code: "model_retry_time_limit_exceeded", message: expect.stringContaining("1 分钟") }
    })
  })

  it.each([
    [422, 422, 30], [429, 429, 5], [422, 429, 5], [429, 422, 30],
    [503, 429, 5], [429, 503, 10]
  ])("uses the matched time limit on HTTP %i followed by %i", async (first, next, minutes) => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: MODEL_RETRY_UNLIMITED,
      unlimitedTimeoutMinutes: 10,
      statusOverrides: { 422: { timeoutMinutes: 30 }, 429: { timeoutMinutes: 5 } }
    })
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: first }))
      .mockImplementation(async () => new Response(null, { status: next }))
    vi.stubGlobal("fetch", send)
    const onRetry = vi.fn<(info: ModelRetryInfo) => void>()
    const start = Date.now()
    const request = createRetryingFetch({ onRetry })(endpoint)
    await vi.runAllTimersAsync()
    const response = await request
    expect(Date.now() - start).toBe(minutes * 60_000)
    expect(onRetry).toHaveBeenLastCalledWith(expect.objectContaining({ deadlineAt: start + minutes * 60_000 }))
    expect(response.status).toBe(next)
    expect(await response.json()).toMatchObject({ error: { message: `模型重试已达到最长时限（${minutes} 分钟）。` } })
  })

  it("releases the timed deadline when the next HTTP rule has a retry count", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 10, statusOverrides: { 429: { timeoutMinutes: 1 }, 503: 10 }, unlimitedTimeoutMinutes: null
    })
    const statuses = [429, 503, 503, 503, 503, 503, 200]
    const send = vi.fn(async () => new Response(null, { status: statuses.shift() }))
    const onRetry = vi.fn<(info: ModelRetryInfo) => void>()
    vi.stubGlobal("fetch", send)
    const request = createRetryingFetch({ onRetry })(endpoint)
    await vi.runAllTimersAsync()
    expect((await request).status).toBe(200)
    expect(send).toHaveBeenCalledTimes(7)
    expect(onRetry.mock.calls[0][0].deadlineAt).toBeDefined()
    expect(onRetry.mock.calls.slice(1).every(([info]) => info.deadlineAt === undefined)).toBe(true)
  })

  it("restores the parent's retry notice after cancelling a child during network backoff", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue(DEFAULT_MODEL_RETRY_SETTINGS)
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => { throw new Error(String(input)) }))
    const hooks = { onRetry: vi.fn<(info: ModelRetryInfo) => void>(), onRetrySuccess: vi.fn() }
    const parent = new AbortController()
    const child = new AbortController()
    const parentRequest = createRetryingFetch(hooks)("parent", { signal: parent.signal })
    const childRequest = createRetryingFetch(hooks)("child", { signal: child.signal })
    await vi.advanceTimersByTimeAsync(0)
    child.abort()
    await expect(childRequest).rejects.toMatchObject({ name: "AbortError" })
    expect(hooks.onRetrySuccess).not.toHaveBeenCalled()
    expect(hooks.onRetry.mock.calls.map(([info]) => info.reason)).toEqual(["parent", "child", "parent"])
    parent.abort()
    await expect(parentRequest).rejects.toMatchObject({ name: "AbortError" })
    expect(hooks.onRetrySuccess).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("associates the raw gateway response only with the SDK error from that request", async () => {
    vi.useRealTimers()
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 0, statusOverrides: {}, unlimitedTimeoutMinutes: null
    })
    const upstream = (code: string, message: string) => Response.json({ returnCode: code, errorMsg: message }, {
      status: 434, headers: { "x-request-id": "same-id" }
    })
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(upstream("XCDZB434", "quota reached"))
      .mockResolvedValueOnce(upstream("OTHER", "second request"))
      .mockRejectedValueOnce(new TypeError("fetch failed")))
    const model = getModelInstance({ id: "test", model: "test", apiKey: "fixture", baseUrl: endpoint })
    const invoke = () => model.invoke("hello").catch((error: unknown) => error)
    const [quota, other] = await Promise.all([invoke(), invoke()])
    const network = await invoke()
    expect(extractErrorDetail(network)).toMatchObject({ code: "network_error" })
    expect(extractErrorDetail(network).rawBody).toBeUndefined()
    expect(extractErrorDetail(network).status).toBeUndefined()
    expect(extractErrorDetail(network).requestId).toBeUndefined()
    const wrapped = new Error("wrapped", { cause: quota })
    expect(getMaodouQuotaStatus(wrapped)).toBe(434)
    expect(getMaodouQuotaStatus(other)).toBeUndefined()
    expect(extractErrorDetail(wrapped)).toMatchObject({ rawBody: expect.stringContaining("quota reached"), requestId: "same-id" })
    expect(extractErrorDetail(other).rawBody).toContain("second request")
  })

  it("aborts an in-flight request at the same time limit", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 0,
      statusOverrides: { 432: MODEL_RETRY_UNLIMITED },
      unlimitedTimeoutMinutes: 1
    })
    const fetchModel = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 432, headers: { "x-request-id": "first" } }))
      .mockImplementationOnce(async (_input, init) => new Promise((_resolve, reject) => {
        const signal = init!.signal!
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      }))
    vi.stubGlobal("fetch", fetchModel)
    const startedAt = Date.now()
    const request = createRetryingFetch()(endpoint)
    await vi.runAllTimersAsync()
    const response = await request
    expect(Date.now() - startedAt).toBe(60_000)
    expect(fetchModel).toHaveBeenCalledTimes(2)
    expect(fetchModel.mock.calls[1][1]?.signal?.aborted).toBe(true)
    expect(response.status).toBe(432)
    expect(response.headers.get("x-request-id")).toBe("first")
    expect(await response.json()).toMatchObject({ error: { code: "model_retry_time_limit_exceeded" } })
  })

  it.each(["agent", "design"] as const)("honors a 15 minute retry limit through the %s SDK", async (surface) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: MODEL_RETRY_UNLIMITED, statusOverrides: {}, unlimitedTimeoutMinutes: 15
    })
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429 })))
    const config = { id: "test", model: "model", apiKey: "synthetic", baseUrl: endpoint }
    const model = surface === "agent" ? getModelInstance(config) : createDesignModel(config, createRetryingFetch())
    const started = Date.now()
    const result = model.invoke("hello").then(() => null, error => ({ error, elapsed: Date.now() - started }))
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(await result).toMatchObject({
      elapsed: 15 * 60_000, error: { message: expect.stringContaining("15 分钟") }
    })
  })

  it("counts earlier finite retries toward a later timed HTTP rule", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: 10, statusOverrides: { 429: MODEL_RETRY_UNLIMITED }, unlimitedTimeoutMinutes: 1
    })
    let attempts = 0
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: ++attempts <= 5 ? 503 : 429 })))
    const started = Date.now()
    const request = createRetryingFetch()(endpoint)
    await vi.runAllTimersAsync()
    expect(await (await request).json()).toMatchObject({ error: { code: "model_retry_time_limit_exceeded" } })
    expect(Date.now() - started).toBe(60_000)
    expect(attempts).toBe(6)
  })

  it("aborts a stalled JSON body even after the gateway has sent successful headers", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: -1, statusOverrides: {}, unlimitedTimeoutMinutes: 1
    })
    const cancel = vi.fn()
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), {
        headers: { "content-type": "application/json" }
      })))
    const started = Date.now()
    const result = createRetryingFetch()(endpoint)
    await vi.runAllTimersAsync()
    expect(Date.now() - started).toBe(60_000)
    expect(await (await result).json()).toMatchObject({ error: { code: "model_retry_time_limit_exceeded" } })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("hands a live SSE body to its consumer as soon as retry headers arrive", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: -1, statusOverrides: {}, unlimitedTimeoutMinutes: 1
    })
    const live = new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } })
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(live))
    const result = createRetryingFetch()(endpoint)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await result).toBe(live)
    expect(vi.getTimerCount()).toBe(0)
    await live.body?.cancel()
  })

  it("uses the finite defaults for a legacy unlimited setting without a time limit", async () => {
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: MODEL_RETRY_UNLIMITED,
      statusOverrides: { 432: MODEL_RETRY_UNLIMITED },
      unlimitedTimeoutMinutes: null
    })
    const fetchModel = vi.fn(async () => new Response(null, { status: 432 }))
    vi.stubGlobal("fetch", fetchModel)
    const request = createRetryingFetch(undefined, 3)(endpoint)
    await vi.runAllTimersAsync()
    expect((await request).status).toBe(432)
    expect(fetchModel).toHaveBeenCalledTimes(3)
  })

  it.each([
    [434, { returnCode: "XCDZB434" }],
    [435, { returnCode: "XCDZB435" }],
    [434, { error: { code: "XCDZB434" } }],
    [435, { error: { code: "XCDZB435" } }],
    [485, { returnCode: "LAILAS1485", errorMsg: "输入参数异常" }],
    [580, { returnCode: "XCDZB580", errorMsg: "任务上下文超过最大限度" }]
  ])("preserves special gateway handling with an unlimited rule for HTTP %i", async (status, body) => {
    vi.useRealTimers()
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
      maxRetries: MODEL_RETRY_UNLIMITED,
      statusOverrides: { [status]: MODEL_RETRY_UNLIMITED },
      unlimitedTimeoutMinutes: 5
    })
    const fetchModel = vi.fn(async () => Response.json(body, { status }))
    vi.stubGlobal("fetch", fetchModel)
    // Abort if a regression attempts to retry instead of returning the response.
    const controller = new AbortController()
    const response = await createRetryingFetch({ onRetry: () => controller.abort() })(
      endpoint, { signal: controller.signal }
    )
    expect(response.status).toBe(status)
    expect(fetchModel).toHaveBeenCalledOnce()
  })

  it.each([
    { returnCode: "XCDZB434", errorMsg: "data:image/png;base64,AAAA" },
    { error: { code: "XCDZB434", message: "data:image/png;base64,AAAA" } }
  ])("preserves the exact quota code when removing image data from upstream envelopes", async (body) => {
    vi.useRealTimers()
    vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue(DEFAULT_MODEL_RETRY_SETTINGS)
    const fetchModel = vi.fn(async () => Response.json(body, { status: 434 }))
    const onFetchError = vi.fn()
    vi.stubGlobal("fetch", fetchModel)
    const response = await createRetryingFetch({ onFetchError })(endpoint)
    expect(response.status).toBe(434)
    expect(await response.json()).toEqual({ error: { code: "XCDZB434", message: "模型请求 · 码豆余额不足 · HTTP 434 · XCDZB434" } })
    expect(onFetchError).toHaveBeenCalledWith(expect.objectContaining({
      status: 434,
      rawBody: JSON.stringify({ error: { code: "XCDZB434", message: "模型请求 · 码豆余额不足 · HTTP 434 · XCDZB434" } })
    }))
  })
})
