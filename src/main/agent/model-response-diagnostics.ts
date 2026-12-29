import { MODEL_STREAM_IDLE_TIMEOUT_MS } from "../../shared/model-retry-settings"
import { MODEL_STREAM_IDLE_TIMEOUT } from "../models/model-fetch-error"
import { extractReasoningFromRecord } from "./interleaved-thinking-completions"
import { repetitionStream } from "./model-repetition-stream"

const MAX_EVENT_CHARS = 64 * 1024

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function hasFunctionOutput(call?: { name?: string; arguments?: string }): boolean {
  return hasText(call?.name) || hasText(call?.arguments)
}

// Only complete events carrying model output extend the deadline. Providers
// may send comments, role-only deltas and usage counters indefinitely.
function hasModelOutput(delta?: Record<string, unknown>): boolean {
  if (!delta) return false
  const { content, tool_calls, function_call } = delta
  return (
    hasText(content) ||
    (Array.isArray(content) && content.some((part) => hasText(part?.text))) ||
    hasText(extractReasoningFromRecord(delta)) ||
    (Array.isArray(tool_calls) &&
      tool_calls.some((call) => hasText(call?.id) || hasFunctionOutput(call?.function))) ||
    (!!function_call && typeof function_call === "object" && hasFunctionOutput(function_call))
  )
}

export interface ModelResponseDiagnostic {
  model: string
  purpose: string
  status: number
  contentType: string | null
  requestId: string | null
  afterTool: boolean
  messageCount: number
  bytes: number
  format: "empty" | "sse" | "json" | "other"
  dataEvents: number
  deltaEvents: number
  messageEvents: number
  errorEvents: number
  doneEvents: number
  uninspectedEvents: number
  idleTimeout?: "first_output" | "between_outputs"
}

/** Report protocol structure only, without prompts, tool arguments or response text. */
export function withModelResponseDiagnostics(
  fetchImpl: typeof fetch,
  context: { model: string; purpose: string },
  report: (diagnostic: ModelResponseDiagnostic) => void
): typeof fetch {
  return async (input, init) => {
    let request: { stream?: boolean; messages?: Array<{ role?: string }> }
    try {
      request = JSON.parse(typeof init?.body === "string" ? init.body : "null")
    } catch {
      return fetchImpl(input, init)
    }
    if (!request?.stream) return fetchImpl(input, init)
    const response = await fetchImpl(input, init)
    if (!response.ok) return response
    const attempt = repetitionStream.getStore()
    const observer = attempt?.observeResponse() ? attempt : undefined
    const diagnostic: ModelResponseDiagnostic = {
      ...context,
      status: response.status,
      contentType: response.headers.get("content-type"),
      requestId: response.headers.get("x-request-id"),
      afterTool: request.messages?.at(-1)?.role === "tool",
      messageCount: request.messages?.length ?? 0,
      bytes: 0,
      format: "empty",
      dataEvents: 0,
      deltaEvents: 0,
      messageEvents: 0,
      errorEvents: 0,
      doneEvents: 0,
      uninspectedEvents: 0
    }
    const safeReport = (): void => {
      try {
        report(diagnostic)
      } catch {
        // Diagnostics must never turn a successful response into a failed request.
      }
    }
    if (!response.body) {
      observer?.end()
      safeReport()
      return response
    }

    // The OpenAI SDK decodes each SSE line separately. Preserve BOMs here
    // so an active observer can strip exactly one per line, including line one.
    const decoder = new TextDecoder("utf-8", { ignoreBOM: !!observer })
    let line = ""
    let event = ""
    let named = false
    let oversized = false
    let prefix = ""
    let previousWasCR = false
    let idleTimer: NodeJS.Timeout | undefined
    let receivedOutput = false
    const clearIdleTimer = (): void => {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    const finishEvent = (): void => {
      // A named event without data reaches the SDK as invalid JSON.
      if (named && !event) observer?.end()
      named = false
      if (oversized) {
        observer?.end()
        diagnostic.uninspectedEvents += 1
      }
      else if (event) {
        diagnostic.dataEvents += 1
        if (event.trim() === "[DONE]") {
          observer?.end()
          diagnostic.doneEvents += 1
        }
        else {
          try {
            const parsed = JSON.parse(event)
            observer?.networkEvent(parsed)
            const choice = parsed?.choices?.[0]
            if (idleTimer && !diagnostic.doneEvents && hasModelOutput(choice?.delta)) {
              receivedOutput = true
              idleTimer.refresh()
            }
            if (choice?.delta) diagnostic.deltaEvents += 1
            if (choice?.message) diagnostic.messageEvents += 1
            if (parsed?.error) diagnostic.errorEvents += 1
          } catch {
            observer?.end()
            diagnostic.uninspectedEvents += 1
          }
        }
      }
      event = ""
      oversized = false
    }
    const consumeLine = (): void => {
      const value = observer && line.startsWith("\uFEFF") ? line.slice(1) : line
      // Chat Completions yields ordinary named deltas unchanged. Thread
      // events are wrapped by the SDK and cannot be counted the same way.
      if (observer && value.startsWith("event:")) {
        named = true
        if (/^event: ?(?:thread\.|error$)/.test(value)) observer.end()
      }
      if (observer && (value === "data" || value === "data:" || value === "data: ")) observer.end()
      if (!value) finishEvent()
      else if (value.startsWith("data:") && !oversized) {
        const data = value.slice(5).replace(/^ /, "")
        if (event.length + data.length > MAX_EVENT_CHARS) oversized = true
        else event += `${event ? "\n" : ""}${data}`
      }
      line = ""
    }
    const consume = (text: string): void => {
      if (prefix.length < 32) {
        prefix = (prefix + text).slice(0, 32)
        const start = prefix.trimStart()
        diagnostic.format = !start
          ? "empty"
          : /^[{[]/.test(start)
            ? "json"
            : /^(data:|event:|:)/.test(start)
              ? "sse"
              : "other"
      }
      // A non-SSE response is still forwarded byte-for-byte; only its format is recorded.
      if (diagnostic.format === "json") return
      for (const char of text) {
        // Treat CRLF as one separator even when its bytes arrive in separate chunks.
        // The SDK also accepts bare CR, so diagnostics must count the same events.
        const followsCR = previousWasCR
        previousWasCR = char === "\r"
        if (char === "\n" && followsCR) continue
        if (char === "\n" || char === "\r") consumeLine()
        else if (line.length < MAX_EVENT_CHARS) line += char
        else oversized = true
      }
    }
    const inspect = (chunk: Uint8Array): void => {
      diagnostic.bytes += chunk.byteLength
      consume(decoder.decode(chunk, { stream: true }))
      if (observer)
        observer.partialEvent = !!(named || event || oversized || (line && line[0] !== ":"))
    }
    // Attach before reading. The cancellation transform can already hold the
    // next block while the SDK is processing this one. Scan each block once.
    const upstream = observer?.attachDiagnostics?.(response.body, inspect)
    const signal = init?.signal
    const pipe = new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        if (!/^text\/event-stream\b/i.test(diagnostic.contentType ?? "")) return
        idleTimer = setTimeout(() => {
          clearIdleTimer()
          if (signal?.aborted) return
          observer?.end()
          // The SDK drains the HTTP body even after [DONE]. A missing EOF
          // should not cause a completed answer to be generated again.
          if (diagnostic.doneEvents) {
            controller.terminate()
          } else {
            diagnostic.idleTimeout = receivedOutput ? "between_outputs" : "first_output"
            controller.error(
              Object.assign(new Error("模型响应超时"), { code: MODEL_STREAM_IDLE_TIMEOUT })
            )
          }
          safeReport()
        }, MODEL_STREAM_IDLE_TIMEOUT_MS)
        idleTimer.unref()
      },
      transform(chunk, controller) {
        if (!upstream) inspect(chunk)
        controller.enqueue(chunk)
      },
      flush() {
        clearIdleTimer()
        observer?.end()
        consume(decoder.decode())
        if (line) consumeLine()
        if (event || oversized) finishEvent()
        safeReport()
      }
    })
    // Erroring the transform cancels the HTTP reader, without aborting the
    // parent turn. Also disarm on disconnect or downstream cancellation.
    void response.body.pipeTo(pipe.writable).then(clearIdleTimer, clearIdleTimer)
    return new Response(pipe.readable, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    })
  }
}
