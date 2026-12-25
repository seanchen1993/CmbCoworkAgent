import { getModelConnection } from "../models/connection"
import type { ResolvedModelConfig } from "../models/registry"

// Keep even malformed responses and reasoning out of SDK event emitters.
export function privateCompletion(
  model: ResolvedModelConfig,
  signal: AbortSignal,
  check: (headers?: Headers) => void
) {
  const connection = getModelConnection(model, {
    fetch: async (url, init) => {
      check(new Headers(init?.headers))
      const response = await fetch(url, { ...init, redirect: "error", signal })
      // Reject before the idle gateway wrapper clones/parses its error body.
      if (!response.ok) {
        await response.body?.cancel()
        throw Error("model")
      }
      return response
    }
  })
  const endpoint = new URL(connection.baseURL.replace(/\/+$/, "") + "/chat/completions")
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error("route")
  return async (request: { messages: unknown[]; tools: unknown[] }) => {
    const body = JSON.stringify({
      ...request,
      model: model.model,
      stream: false,
      parallel_tool_calls: false
    })
    // Byte count is a conservative ceiling for byte-tokenized prompts.
    if (Buffer.byteLength(body) + 2048 > (model.maxTokens ?? 32000)) throw Error("budget")
    check()
    const res = await connection.fetch!(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + model.apiKey
      },
      body,
      signal
    })
    if (!res.ok || !res.body) {
      await res.body?.cancel()
      throw Error("model")
    }
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 1024 * 1024) throw Error("limit")
        chunks.push(value)
      }
    } finally {
      await reader.cancel()
    }
    check()
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
  }
}
