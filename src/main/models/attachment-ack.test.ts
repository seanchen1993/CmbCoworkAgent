import { afterEach, describe, expect, it, vi } from "vitest"
import { getModelInstance } from "../agent/runtime"
import { observeAttachmentAck } from "./attachment-ack"

const sse = "text/event-stream; charset=utf-8"
const json = "application/json"
const event = (delta: unknown) => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\r\n\r\n"
const valid = event({ content: "回答" })

function splitResponse(text: string, type: string): Response {
  const bytes = new TextEncoder().encode(text)
  return new Response(
    new ReadableStream({
      start(stream) {
        for (const byte of bytes) stream.enqueue(Uint8Array.of(byte))
        stream.close()
      }
    }),
    { headers: { "content-type": type } }
  )
}

describe("attachment protocol acceptance", () => {
  it.each([
    ["text/html", "<html>login</html>"],
    [json, ""],
    [json, "{}"],
    [json, '{"error":{"message":"error"}}'],
    [sse, ": ping\n\n"],
    [sse, event({ role: "assistant", content: "" }) + "data: [DONE]\n\n"],
    [sse, "event: error\ndata: {}\n\n" + valid],
    [sse, "event: error\r" + valid],
    [sse, "data: invalid\r\r" + valid],
    [sse, "data: [DONE]\n\r" + valid],
    [sse, valid.trimEnd() + "\r\n"],
    [sse, valid.trimEnd() + "\r"],
    [sse, 'data: {"error":"401"}\n\n' + valid],
    [sse, valid.trimEnd()]
  ])("does not acknowledge a non-answer %s %s", async (type, text) => {
    const confirm = vi.fn()
    expect(await observeAttachmentAck(splitResponse(text, type), confirm).text()).toBe(text)
    expect(confirm).not.toHaveBeenCalled()
  })
  it.each(["\r\r", "\n\n", "\r\n\r\n", "\r\n\n", "\n\r", "\r\n\r", "\r\r\n", "\n\r\n"])(
    "recognizes SSE boundary %j across byte chunks without changing the body",
    async (boundary) => {
      const text = ': ping\r\rdata: {"choices":\rdata: [{"delta":{"content":"回答"}}]}' + boundary
      const confirm = vi.fn()
      expect(await observeAttachmentAck(splitResponse(text, sse), confirm).text()).toBe(text)
      expect(confirm).toHaveBeenCalledOnce()
    }
  )
  it.each([
    [json, JSON.stringify({ choices: [{ message: { content: "答案" } }] })],
    [sse, event({ role: "assistant" }) + valid + valid],
    [sse, event({ tool_calls: [{ function: { name: "read_attachment_text" } }] })]
  ])("preserves original bytes and confirms once on %s", async (type, text) => {
    const confirm = vi.fn()
    const result = observeAttachmentAck(splitResponse(text, type), confirm)
    expect(confirm).not.toHaveBeenCalled()
    expect(await result.text()).toEqual(text)
    expect(confirm).toHaveBeenCalledOnce()
  })
  it("keeps acceptance when a later response chunk fails", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const confirm = vi.fn()
    const response = observeAttachmentAck(
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            source = c
          }
        }),
        { headers: { "content-type": sse } }
      ),
      confirm
    )
    source.enqueue(new TextEncoder().encode(valid))
    const reader = response.body!.getReader()
    await reader.read()
    expect(confirm).toHaveBeenCalledOnce()
    source.error(new Error("disconnected"))
    await expect(reader.read()).rejects.toThrow("disconnected")
    expect(confirm).toHaveBeenCalledOnce()
  })
})

describe("frozen attachment stream diagnostics", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([false, true])(
    "keeps response headers private (previously confirmed=%s)",
    async (previouslyConfirmed) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const chunk = {
        id: "reply",
        object: "chat.completion.chunk",
        created: 1,
        model: "test",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
      }
      const body = "data: " + JSON.stringify(chunk) + "\r\rdata: [DONE]\r\r"
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(body, {
              headers: { "content-type": sse + "; echo=PRIVATE_TYPE", "x-request-id": "PRIVATE_ID" }
            })
        )
      )
      const confirmed = vi.fn()
      const model = getModelInstance(
        { id: "test", model: "test", apiKey: "fixture", baseUrl: "http://127.0.0.1/v1" },
        undefined,
        1,
        "agent",
        undefined,
        undefined,
        { mode: "text", previouslyConfirmed, confirmed }
      )
      let answer = ""
      for await (const part of await model.stream("hello")) answer += part.content
      expect(answer).toBe("ok")
      expect(confirmed).toHaveBeenCalledTimes(previouslyConfirmed ? 0 : 1)
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE_TYPE|PRIVATE_ID/)
    }
  )
})
