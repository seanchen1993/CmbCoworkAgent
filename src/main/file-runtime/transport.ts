import { FileModelError } from "../models/model-fetch-error"
import { fileRequestError, fileRequestStage, maskedRequestId, readFileErrorBody } from "../models/file-request-error"
import { fileProgramEndpoint } from "../../shared/model-catalog"
import { getModelConnection } from "../models/connection"
import type { ResolvedModelConfig } from "../models/registry"

// Keep even malformed responses and reasoning out of SDK event emitters.
async function rejected(response: Response, body: unknown) {
  const text = await readFileErrorBody(response)
  const id = maskedRequestId(response.headers)
  const message = fileRequestError(response.status, text, fileRequestStage(body))
  return new FileModelError(id ? message + " · 请求 ID " + id : message)
}

export function privateCompletion(
  model: ResolvedModelConfig,
  signal: AbortSignal,
  check: (headers?: Headers) => void
) {
  const connection = getModelConnection(model, {
    fetch: async (url, init) => {
      check(new Headers(init?.headers))
      const response = await fetch(url, { ...init, redirect: "manual", signal }).catch(() => {
        signal.throwIfAborted()
        throw new FileModelError(fileRequestStage(init?.body) + " · 模型连接失败，请检查网络和接口地址")
      })
      // Reject before the idle gateway wrapper clones/parses its error body.
      if (!response.ok) {
        throw await rejected(response, init?.body)
      }
      return response
    }
  })
  const endpoint = new URL(connection.baseURL.replace(/\/+$/, "") + "/chat/completions")
  if (!fileProgramEndpoint(endpoint.href)) throw Error("route")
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
    if (!res.ok) throw await rejected(res, request.messages)
    if (!res.body) throw new FileModelError(fileRequestStage(request.messages) + " · 模型返回空响应")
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
