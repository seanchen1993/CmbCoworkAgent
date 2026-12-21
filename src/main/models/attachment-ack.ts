// Observe the same bytes the SDK consumes. Never clone or drain a second SSE branch.
const MAX_PROBE = 4 * 1024 * 1024

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function nonempty(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function hasOutput(value: unknown): boolean {
  if (!object(value) || (value.role != null && value.role !== "assistant")) return false
  if ([value.content, value.reasoning_content, value.reasoning, value.refusal].some(nonempty))
    return true
  if (
    Array.isArray(value.content) &&
    value.content.some((part) => object(part) && part.type === "text" && nonempty(part.text))
  )
    return true
  return (
    Array.isArray(value.tool_calls) &&
    value.tool_calls.some(
      (tool) => object(tool) && object(tool.function) && nonempty(tool.function.name)
    )
  )
}

function inspect(data: string, streaming: boolean): "accept" | "stop" | "wait" {
  if (data.trim() === "[DONE]") return "stop"
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return "stop"
  }
  if (!object(value) || value.error || value.type === "error") return "stop"
  if (!Array.isArray(value.choices)) return "wait"
  for (const choice of value.choices) {
    if (!object(choice) || choice.error || choice.finish_reason === "error") return "stop"
    if (hasOutput(streaming ? choice.delta : choice.message)) return "accept"
  }
  return "wait"
}

/** The runtime's chat-completions adapter accepts JSON and SSE. Unknown protocols fail closed. */
export function observeAttachmentAck(response: Response, confirm: () => void): Response {
  if (!response.ok || !response.body || response.redirected) return response
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  const streaming = mime === "text/event-stream"
  if (!streaming && mime !== "application/json") return response

  const decoder = new TextDecoder("utf-8", { fatal: true })
  let buffer = ""
  let previousWasCR = false
  let remaining = MAX_PROBE
  let done = false
  function inspectFrame(frame: string): void {
    let data = frame
    if (streaming) {
      const lines = frame.split("\n")
      if (lines.some((line) => /^event:\s*error\s*$/i.test(line))) {
        done = true
        return
      }
      data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5))
        .join("\n")
      if (!data.trim()) return
    }
    const result = inspect(data, streaming)
    done = result !== "wait"
    if (result === "accept") confirm()
  }

  function consumeSse(text: string): void {
    if (!text) return
    // Normalize only the probe. A CR ends a line even if its optional LF arrives later.
    if (previousWasCR && text.startsWith("\n")) text = text.slice(1)
    previousWasCR = text.endsWith("\r")
    const start = Math.max(0, buffer.length - 1)
    buffer += text.replace(/\r\n?/g, "\n")
    let boundary = buffer.indexOf("\n\n", start)
    while (boundary !== -1) {
      inspectFrame(buffer.slice(0, boundary))
      if (done) return
      buffer = buffer.slice(boundary + 2)
      boundary = buffer.indexOf("\n\n")
    }
  }

  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (!done) {
          remaining -= chunk.byteLength
          if (remaining < 0) done = true
          if (!done) {
            let text = ""
            try {
              text = decoder.decode(chunk, { stream: true })
            } catch {
              done = true
            }
            if (streaming) consumeSse(text)
            else buffer += text
          }
          if (done) buffer = ""
        }
        controller.enqueue(chunk)
      },
      flush() {
        if (done || streaming) return
        try {
          buffer += decoder.decode()
        } catch {
          return
        }
        inspectFrame(buffer)
      }
    })
  )
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
}
