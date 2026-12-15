import { afterEach, describe, expect, it, vi } from "vitest"
import { getModelInstance } from "./runtime"
import * as storage from "../storage"
import { getMaodouQuotaStatus } from "./failover"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function stubFetchCapturingBody(bodies: Array<Record<string, unknown>>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1,
          model: "test-model",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    })
  )
}

const baseConfig = {
  id: "test",
  baseUrl: "https://example.test/v1",
  apiKey: "test-key"
}

async function requestBodyFor(model: string, sampling: Pick<storage.CustomModelConfig, "temperature" | "topP" | "topK"> = {}): Promise<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = []
  stubFetchCapturingBody(bodies)
  await getModelInstance({ ...baseConfig, model, ...sampling }, undefined, 1).invoke("hi")
  expect(bodies).toHaveLength(1)
  return bodies[0]
}

describe("model sampling on the wire", () => {
  it.each([[434, "码豆余额不足"], [435, "码豆使用达到限额"]] as const)(
    "recognizes quota status %i through the actual agent fetch pipeline without resending",
    async (status, errorMsg) => {
      vi.spyOn(storage, "getUserInfo").mockReturnValue({ sapId: "12345678" })
      const send = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toContain("/chat/completions")
        expect(init?.method).toBe("POST")
        return new Response(JSON.stringify({ returnCode: `XCDZB${status}`, errorMsg }), {
          status,
          headers: { "content-type": "application/json", "x-request-id": "quota-test" }
        })
      })
      vi.stubGlobal("fetch", send)
      const onFetchError = vi.fn()
      const model = getModelInstance(
        { ...baseConfig, model: "pro", transport: "idle-gateway" },
        { onFetchError },
        6,
        "agent",
        "agent-thread"
      )
      const error = await model.invoke("hi").catch((failure: unknown) => failure)
      expect(error).toMatchObject({
        status,
        message: expect.stringContaining(errorMsg)
      })
      expect(getMaodouQuotaStatus(error, onFetchError.mock.calls[0]?.[0])).toBe(status)
      expect(send).toHaveBeenCalledTimes(1)
      expect(onFetchError).toHaveBeenCalledWith(
        expect.objectContaining({ status, requestId: "quota-test" })
      )
      expect(new Headers(send.mock.calls[0][1]?.headers).get("x-session-id")).toBe("agent-thread")
    }
  )
  it.each(["pro", "ultra", "deepseek-v4-flash", "MiniMax-M2.7", "qwen3"])(
    "omits all unset fields and sends only configured fields for %s", async model => {
      const defaults = await requestBodyFor(model)
      expect(defaults).not.toHaveProperty("temperature")
      expect(defaults).not.toHaveProperty("top_p")
      expect(defaults).not.toHaveProperty("top_k")
      const partial = await requestBodyFor(model, { topP: 0.8 })
      expect(partial.top_p).toBe(0.8)
      expect(partial).not.toHaveProperty("temperature")
      expect(partial).not.toHaveProperty("top_k")
      const explicit = await requestBodyFor(model, { temperature: 0.1, topP: 0.95, topK: 0 })
      expect(explicit).toMatchObject({ temperature: 0.1, top_p: 0.95, top_k: 0 })
    }
  )

  it("leaves the rest of the request protocol untouched", async () => {
    // Only the three sampling params are dropped — model, token budget and the
    // thinking/tool-call kwargs must still go out exactly as before.
    const body = await requestBodyFor("deepseek-v4-flash")
    expect(body.model).toBe("deepseek-v4-flash")
    expect(body.max_tokens).toBeTypeOf("number")
    expect(body.parallel_tool_calls).toBe(true)
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
  })

})
