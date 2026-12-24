import { finished } from "node:stream"
import { AsyncLocalStorageProviderSingleton as langchain } from "@langchain/core/singletons"
import { inheritModelFetchError } from "../models/model-fetch-error"
import { repetitionStream } from "./model-repetition-stream"

/** Keep cancellation attached to the body after the first-byte retry watchdog releases it. */
export function withModelStreamCancellation(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    // Undici's shared timers can outlive the request. Keep the draft and the
    // LangGraph run out of those timers, but preserve other scopes (e.g. child export).
    const current = repetitionStream.getStore()
    const response = current
      ? await repetitionStream.run(undefined, () =>
          langchain.getInstance().run(undefined, () => fetchImpl(input, init))
        )
      : await fetchImpl(input, init)
    if (!response.body || !init?.signal) return response
    const attempt = response.ok ? current : undefined
    let inspect: ((chunk: Uint8Array) => void) | undefined
    let inspectedOnWrite = false
    const pipe = new TransformStream<Uint8Array, Uint8Array>(
      attempt
        ? {
            transform(chunk, controller) {
              // The first write can precede diagnostics attachment.
              if (!inspectedOnWrite) inspect?.(chunk)
              controller.enqueue(chunk)
            }
          }
        : undefined,
      attempt?.options.channels
        ? {
            // A normal write fills the queue. A split event leaves room for one
            // more buffered chunk to complete a tool or error, without waiting.
            highWaterMark: 2,
            size(chunk) {
              inspectedOnWrite = !!inspect
              inspect?.(chunk)
              return attempt.partialEvent ? 1 : 2
            }
          }
        : undefined
    )
    // An aborted write under backpressure can reject pipeTo and release
    // its reader without cancelling the HTTP body. Once unlocked, cancel
    // the response on user stop or draft discard. Closed streams ignore cancel().
    if (attempt) {
      const source = response.body
      if (attempt.options.channels) {
        attempt.attachDiagnostics = (body, scan) => {
          if (body !== pipe.readable) return false
          inspect = scan
          return true
        }
        // pipeTo can report a disconnect late while heartbeats are queued.
        // Node >=18.14 supports Web Streams here without taking another reader.
        try {
          finished(source as unknown as NodeJS.ReadableStream, attempt.end)
        } catch {
          // An incompatible stream still belongs to the SDK.
          attempt.end()
        }
      }
      const signal = init.signal
      void source.pipeTo(pipe.writable, { signal }).then(attempt.end, (reason) => {
        attempt.end()
        if (signal.aborted || attempt.draft.discarded) void source.cancel(reason).catch(() => {})
      })
    }
    const body = attempt ? pipe.readable : response.body.pipeThrough(pipe, { signal: init.signal })
    return inheritModelFetchError(
      response,
      new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      })
    )
  }
}
