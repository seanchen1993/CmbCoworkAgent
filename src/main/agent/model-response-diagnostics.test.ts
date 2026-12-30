import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { withModelResponseDiagnostics } from "./model-response-diagnostics"
import { withModelStreamCancellation } from "./model-stream-cancellation"

function observe(body: string, contentType = "text/event-stream") {
  const report = vi.fn()
  const wrapped = withModelResponseDiagnostics(
    async () =>
      new Response(body, {
        headers: { "content-type": contentType, "x-request-id": "test-request" }
      }),
    { model: "test-model", purpose: "agent" },
    report
  )
  return {
    report,
    response: wrapped("https://example.test", {
      body: JSON.stringify({
        stream: true,
        messages: [{ role: "tool", content: "private tool result" }]
      })
    })
  }
}

describe("model response protocol diagnostics", () => {
  it("distinguishes JSON answers from empty SSE without logging their contents", async () => {
    const body = JSON.stringify({ choices: [{ message: { content: "private answer" } }] })
    const { response, report } = observe(body, "application/json")
    expect(await (await response).text()).toBe(body)
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "json",
        afterTool: true,
        bytes: body.length,
        deltaEvents: 0,
        requestId: "test-request",
        messageCount: 1
      })
    )
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/private|choices/)
  })

  it("distinguishes contentless DONE streams from zero-byte responses", async () => {
    for (const body of ["", "data: [DONE]\n\n"]) {
      const { response, report } = observe(body)
      expect(await (await response).text()).toBe(body)
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({
          bytes: body.length,
          format: body ? "sse" : "empty",
          doneEvents: body ? 1 : 0,
          deltaEvents: 0
        })
      )
    }
  })

  it("counts tool deltas, incompatible messages and stream errors by structure", async () => {
    const body =
      [
        { choices: [{ delta: { tool_calls: [{ function: { arguments: "private args" } }] } }] },
        { choices: [{ message: { content: "private answer" } }] },
        { error: { message: "private error" } }
      ]
        .map((value) => `data: ${JSON.stringify(value)}\r\n\r\n`)
        .join("") + "data: [DONE]\n\n"
    const { response, report } = observe(body)
    expect(await (await response).text()).toBe(body)
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        dataEvents: 4,
        deltaEvents: 1,
        messageEvents: 1,
        errorEvents: 1,
        doneEvents: 1
      })
    )
    expect(JSON.stringify(report.mock.calls)).not.toContain("private")
  })

  it("bounds retained event data and still forwards oversized tool arguments", async () => {
    const body = `data: ${JSON.stringify({ choices: [{ delta: { content: "a".repeat(100_000) } }] })}\n\ndata: [DONE]\n\n`
    const { response, report } = observe(body)
    expect(await (await response).text()).toBe(body)
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ uninspectedEvents: 1, doneEvents: 1 })
    )
  })

  it.each(["\r", "\r\n", "\n"])(
    "counts SSE events with %j line endings across chunks",
    async (newline) => {
      const body = `data: {"choices":[{"delta":{"content":"private"}}]}${newline}${newline}data: [DONE]${newline}${newline}`
      const report = vi.fn()
      const wrapped = withModelResponseDiagnostics(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (const byte of new TextEncoder().encode(body))
                  controller.enqueue(new Uint8Array([byte]))
                controller.close()
              }
            })
          ),
        { model: "test", purpose: "agent" },
        report
      )
      expect(
        await (await wrapped("https://example.test", { body: '{"stream":true}' })).text()
      ).toBe(body)
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ dataEvents: 2, deltaEvents: 1, doneEvents: 1 })
      )
      expect(JSON.stringify(report.mock.calls)).not.toContain("private")
    }
  )

  it("handles UTF-8 split across byte chunks and does not break on a logging failure", async () => {
    const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"中文"}}]}\n\n')
    const report = vi.fn(() => {
      throw new Error("log unavailable")
    })
    const wrapped = withModelResponseDiagnostics(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
              controller.close()
            }
          })
        ),
      { model: "test", purpose: "agent" },
      report
    )
    const response = await wrapped("https://example.test", { body: '{"stream":true}' })
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ deltaEvents: 1, bytes: bytes.length })
    )
  })

  it("preserves stream failure and downstream cancellation", async () => {
    const failure = new Error("transport failure")
    const report = vi.fn()
    const cancel = vi.fn()
    const wrapped = withModelResponseDiagnostics(
      async () => new Response(new ReadableStream({ cancel })),
      { model: "test", purpose: "agent" },
      report
    )
    const response = await wrapped("https://example.test", { body: '{"stream":true}' })
    await response.body!.cancel("user stopped")
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("user stopped"))
    const failing = withModelResponseDiagnostics(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(failure)
            }
          })
        ),
      { model: "test", purpose: "agent" },
      report
    )
    await expect(
      (await failing("https://example.test", { body: '{"stream":true}' })).text()
    ).rejects.toBe(failure)
    expect(report).not.toHaveBeenCalled()
  })
})

describe("model SSE idle deadline", () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  async function openStream(contentType = "text/event-stream; charset=utf-8") {
    const report = vi.fn()
    const cancel = vi.fn()
    const parent = new AbortController()
    let source!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(controller) { source = controller },
      cancel
    })
    const request = withModelResponseDiagnostics(
      withModelStreamCancellation(async () => new Response(body, { headers: { "content-type": contentType } })),
      { model: "test", purpose: "agent" },
      report
    )
    const response = await request("https://example.test", {
      body: JSON.stringify({ stream: true, messages: [{ role: "tool" }] }),
      signal: parent.signal
    })
    const send = (text: string) => source.enqueue(new TextEncoder().encode(text))
    return { source, parent, send, cancel, response, report }
  }

  const event = (delta: object) => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"

  it("times out after headers even with heartbeat bytes, metadata and incomplete events", async () => {
    const { response, send, report, parent, cancel } = await openStream()
    const result = response.text().catch(error => error)
    await vi.advanceTimersByTimeAsync(30_000)
    send(": keepalive\n\ndata: \n\ndata: {}\n\ndata: {\"choices\":[],\"usage\":{\"total_tokens\":1}}\n\n")
    send(event({ role: "assistant", content: "" }) + event({ content: "  " }) + event({ tool_calls: [{ index: 0 }] }))
    send(event({ content: "unfinished" }).slice(0, -1))
    await vi.advanceTimersByTimeAsync(29_999)
    expect(cancel).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const error = await result
    expect(error).toMatchObject({ code: "MODEL_STREAM_IDLE_TIMEOUT" })
    expect(cancel).toHaveBeenCalledWith(error)
    expect(parent.signal.aborted).toBe(false)
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ idleTimeout: "first_output", afterTool: true }))
    expect(vi.getTimerCount()).toBe(0)
  })

  it("allows long active replies and times out 60s after the last meaningful delta", async () => {
    const { response, send, report, cancel } = await openStream()
    const result = response.text().catch(error => error)
    for (const delta of [
      { reasoning_content: "reasoning" },
      { reasoning_details: [{ text: "more reasoning" }] },
      { content: "answer" },
      { tool_calls: [{ index: 0, id: "call", function: { name: "lookup" } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"text":' } }] }
    ]) {
      await vi.advanceTimersByTimeAsync(59_000)
      const data = event(delta)
      send(data.slice(0, 12))
      send(data.slice(12))
    }
    await vi.advanceTimersByTimeAsync(40_000)
    send(": ping\n\n" + event({ content: "" }))
    await vi.advanceTimersByTimeAsync(19_999)
    expect(cancel).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ code: "MODEL_STREAM_IDLE_TIMEOUT" })
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ idleTimeout: "between_outputs" }))
    expect(JSON.stringify(report.mock.calls)).not.toContain("reasoning")
  })

  it("tracks Responses output and completion without counting lifecycle metadata as output", async () => {
    const { response, send, report, cancel } = await openStream()
    const result = response.text()
    const emit = (type: string, delta?: string) =>
      send(`event: ${type}\ndata: ${JSON.stringify({ type, delta })}\n\n`)
    for (const type of ["response.output_text.delta", "response.reasoning_summary_text.delta", "response.function_call_arguments.delta"]) {
      await vi.advanceTimersByTimeAsync(59_000)
      emit(type, "progress")
    }
    await vi.advanceTimersByTimeAsync(59_000)
    expect(cancel).not.toHaveBeenCalled()
    emit("response.completed")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await result).toContain("response.completed")
    expect(report.mock.calls[0][0].idleTimeout).toBeUndefined()
  })

  it("does not keep a stalled request alive with metadata alone", async () => {
    const { response, send, report } = await openStream()
    const result = response.text().catch(error => error)
    await vi.advanceTimersByTimeAsync(59_000)
    send(event({ tool_calls: [{ index: 0, id: "unchanged" }] }))
    send('data: {"type":"response.in_progress","response":{"id":"keepalive"}}\n\n')
    send('data: {"type":"response.output_text.delta","delta":""}\n\n')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ idleTimeout: "first_output" }))
    expect(await result).toMatchObject({ code: "MODEL_STREAM_IDLE_TIMEOUT" })
  })

  it("releases a connection left open after DONE without retrying the completed reply", async () => {
    const { response, send, cancel } = await openStream()
    const result = response.text()
    const data = event({ content: "done" }) + "data: [DONE]\n\n"
    send(data)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await result).toBe(data)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("keeps concurrent attempts independent and releases timers on stop and normal EOF", async () => {
    const stopped = await openStream()
    const active = await openStream()
    const cancelled = stopped.response.text().catch(error => error)
    const answer = active.response.text()
    await vi.advanceTimersByTimeAsync(59_000)
    stopped.parent.abort()
    active.send(event({ content: "ok" }))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await cancelled).toMatchObject({ name: "AbortError" })
    expect(stopped.report).not.toHaveBeenCalled()
    active.source.close()
    expect(await answer).toBe(event({ content: "ok" }))
    expect(vi.getTimerCount()).toBe(0)
  })

  it("leaves non-SSE response bodies under the original fetch policy", async () => {
    const { response, send, source } = await openStream("application/json")
    const result = response.text()
    await vi.advanceTimersByTimeAsync(90_000)
    send("{}")
    source.close()
    expect(await result).toBe("{}")
  })
})
