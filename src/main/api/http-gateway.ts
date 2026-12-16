import {
  ApiInputError,
  requireObject,
  apiCreateProject,
  apiUpdateProject,
  apiCreateFeature,
  apiCreateFeatureThread,
  apiProjectError
} from "./project-bridge"
/**
 * Remote HTTP API gateway for the agent.
 *
 * Exposes a minimal REST + SSE surface so a remote client (reaching this machine
 * by IP) can create a thread, send it a message, and receive the streamed reply:
 *
 *   GET  /healthz                       -> { ok: true }                (no auth)
 *   POST /v1/threads                    -> Thread                      (body: metadata?)
 *   GET  /v1/threads/:id                -> Thread | 404
 *   GET  /v1/threads/:id/messages       -> { messages, subagents }
 *   POST /v1/threads/:id/messages       -> text/event-stream           (body: { message, modelId? })
 *   POST /v1/threads/:id/cancel         -> { aborted: boolean }
 *   POST /v1/threads/:id/approvals/:approvalId/decision
 *                                      -> resolve one pending approval
 *
 * Built on Node's http module (no framework) to keep the dependency/attack
 * surface small. Non-health requests use optional token auth when configured.
 *
 * SECURITY: API threads default to normal desktop approvals, but callers may
 * explicitly enable yolo. The gateway is network reachable and open unless an
 * optional CMB_API_TOKEN is configured. See config.ts.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "http"
import { timingSafeEqual } from "crypto"
import { registerAgentStreamSink } from "../agent/agent-stream-sinks"
import {
  apiCreateThread,
  apiGetThread,
  apiGetThreadRuntime,
  apiGetThreadMessages,
  apiCancelThread,
  apiDecideThreadApproval,
  runApiAgentTurn
} from "./agent-bridge"
import { readApiGatewayConfig, apiGatewayStartBlockReason, type ApiGatewayConfig } from "./config"
import { createOpenAiStreamEncoder } from "./openai-stream"
import { subscribePendingUserInput } from "../services/user-input"
import { apiSubmitUserInputResponse } from "./user-input"

const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB — messages/metadata only, no uploads.

let server: Server | null = null

function isTerminalPayload(payload: unknown): boolean {
  const type =
    !!payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as { type?: unknown }).type
      : undefined
  return type === "done" || type === "error"
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function extractToken(req: IncomingMessage): string {
  const auth = req.headers["authorization"]
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length).trim()
  }
  const headerToken = req.headers["x-api-token"]
  if (typeof headerToken === "string") return headerToken.trim()
  return ""
}

function isAuthorized(req: IncomingMessage, config: ApiGatewayConfig): boolean {
  // No token configured → open access (auth disabled).
  if (!config.token) return true
  const provided = extractToken(req)
  if (!provided) return false
  return constantTimeEquals(provided, config.token)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text)
  })
  res.end(text)
}

function sendApiFailure(res: ServerResponse, error: unknown): void {
  const failure = apiProjectError(error)
  if (failure.status >= 500) {
    sendJson(res, 500, { error: "internal_error" })
    return
  }
  sendJson(res, failure.status, { error: failure.error, message: failure.message })
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        reject(new ApiInputError(413, "payload_too_large", "Request body too large"))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (tooLarge) return
      if (chunks.length === 0) {
        resolve(undefined)
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")))
      } catch {
        reject(new ApiInputError(400, "invalid_json", "Invalid JSON body"))
      }
    })
    req.on("error", reject)
  })
}

/**
 * Stream one agent turn to the client over Server-Sent Events.
 *
 * `format` controls the wire shape:
 *  - "openai" (default): clean OpenAI chat.completion.chunk stream (text deltas,
 *    tool calls, tool results), ending with `data: [DONE]`.
 *  - "raw": the agent's internal payloads verbatim (debugging / full fidelity).
 */
function handleSendMessage(
  res: ServerResponse,
  threadId: string,
  message: string,
  modelId: string | undefined,
  format: "openai" | "raw"
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  })

  const encoder =
    format === "openai" ? createOpenAiStreamEncoder(threadId, Math.floor(Date.now() / 1000)) : null
  // Prime both formats before waiting for renderer submission or model output.
  // SSE comments open the connection without inventing a model response.
  if (encoder) {
    res.write(": open\n\n")
  } else {
    res.write(`event: open\ndata: ${JSON.stringify({ threadId })}\n\n`)
  }

  let ended = false
  const heartbeat = setInterval(() => {
    if (!ended) res.write(": ping\n\n")
  }, 15000)
  // Safety cap: the turn runs asynchronously (renderer-driven), so the response
  // stays open until a terminal payload arrives. Bound it so a stuck run can't
  // hold the connection forever.
  const maxTimer = setTimeout(
    () => {
      if (ended) return
      fail("Agent turn timed out after 15 minutes; check the desktop submission and approval state")
      apiCancelThread(threadId)
    },
    15 * 60 * 1000
  )

  const end = (): void => {
    if (ended) return
    ended = true
    clearInterval(heartbeat)
    clearTimeout(maxTimer)
    unsubscribe()
    unsubscribeUserInput()
    res.end()
  }

  const fail = (message: string): void => {
    if (ended) return
    res.write(
      encoder
        ? encoder.error(message)
        : `data: ${JSON.stringify({ type: "error", error: message })}\n\n`
    )
    end()
  }

  const unsubscribe = registerAgentStreamSink(threadId, (_channel, payload) => {
    if (ended) return
    const p = payload as { type?: string; error?: unknown }
    if (encoder) {
      if (p?.type === "done") {
        res.write(encoder.finish())
        end()
        return
      }
      if (p?.type === "error") {
        res.write(encoder.error(String(p.error ?? "error")))
        end()
        return
      }
      const frame = encoder.encode(payload)
      if (frame) res.write(frame)
    } else {
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
      if (isTerminalPayload(payload)) end()
    }
  })

  const unsubscribeUserInput = subscribePendingUserInput((request) => {
    if (ended || request.threadId !== threadId) return
    res.write(
      `event: user_input_required\ndata: ${JSON.stringify({
        thread_id: threadId,
        request_id: request.requestId,
        questions: request.questions,
        ...(request.autoResolutionMs !== undefined
          ? { auto_resolution_ms: request.autoResolutionMs }
          : {})
      })}\n\n`
    )
  })

  // IncomingMessage.close reports POST-body completion, not response disconnects.
  // Observe the response so a real client hangup releases the sink and run.
  res.on("close", () => {
    if (ended) return
    apiCancelThread(threadId)
    end()
  })

  // Kick off the turn. The stream is delivered via the sink above and closed on
  // its terminal payload — NOT when this promise resolves (renderer-driven turns
  // resolve immediately after handing off). Only a failure to start ends here.
  runApiAgentTurn(threadId, message, modelId).catch((err) => {
    fail(String(err instanceof Error ? err.message : err))
  })
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  config: ApiGatewayConfig
): Promise<void> {
  const method = req.method ?? "GET"
  const url = new URL(req.url ?? "/", "http://localhost")
  const path = url.pathname

  // Liveness probe — intentionally unauthenticated.
  if (method === "GET" && path === "/healthz") {
    sendJson(res, 200, { ok: true })
    return
  }

  if (!isAuthorized(req, config)) {
    sendJson(res, 401, { error: "unauthorized" })
    return
  }

  const projectMatch = path.match(/^\/v1\/projects\/([^/]+)(\/features)?$/)
  if (
    (method === "POST" && path === "/v1/projects") ||
    (projectMatch &&
      ((method === "PUT" && !projectMatch[2]) || (method === "POST" && projectMatch[2])))
  ) {
    try {
      const body = requireObject(await readJsonBody(req))
      const projectId = projectMatch ? decodeURIComponent(projectMatch[1]) : undefined
      const result = !projectId
        ? await apiCreateProject(body)
        : method === "PUT"
          ? await apiUpdateProject(projectId, body)
          : await apiCreateFeature(projectId, body)
      sendJson(res, method === "PUT" ? 200 : 201, result)
    } catch (error) {
      sendApiFailure(res, error)
    }
    return
  }

  // POST /v1/threads — accepts explicit workspacePath / model / agentMode / title
  // (and/or a nested `metadata` object). agentMode ∈ normal|coordinator|workflow.
  if (method === "POST" && path === "/v1/threads") {
    let input: Record<string, unknown>
    try {
      input = requireObject((await readJsonBody(req)) ?? {})
      const threadType = input.threadType === undefined ? "normal" : input.threadType
      if (threadType !== "normal" && threadType !== "feature")
        throw new ApiInputError(400, "invalid_thread_type")
      if (threadType === "feature") {
        if ("metadata" in input) throw new ApiInputError(400, "metadata_not_allowed")
        sendJson(res, 201, await apiCreateFeatureThread(input))
        return
      }
      if (
        "projectId" in input ||
        "featureId" in input ||
        (input.metadata && typeof input.metadata === "object" && "harnessFeature" in input.metadata)
      ) {
        throw new ApiInputError(
          400,
          "feature_requires_thread_type",
          "特性绑定必须通过 threadType=feature 和顶层 ID 指定"
        )
      }
    } catch (error) {
      sendApiFailure(res, error)
      return
    }
    const body = input as {
      metadata?: Record<string, unknown>
      workspacePath?: unknown
      model?: unknown
      agentMode?: unknown
      title?: unknown
      yolo?: unknown
      sandbox?: unknown
    }
    const metadata: Record<string, unknown> = { ...(body.metadata ?? {}) }
    if (typeof body.workspacePath === "string") metadata.workspacePath = body.workspacePath
    if (typeof body.model === "string") metadata.model = body.model
    if (typeof body.agentMode === "string") metadata.agentMode = body.agentMode
    if (typeof body.title === "string") metadata.title = body.title
    // yolo: auto-approve all tools (default OFF → approvals surface in the app).
    if (typeof body.yolo === "boolean") metadata.yolo = body.yolo
    // sandbox: keep the (Windows) sandbox on. Default: OFF on Windows.
    if (typeof body.sandbox === "boolean") metadata.sandbox = body.sandbox
    const thread = await apiCreateThread(metadata)
    sendJson(res, 201, thread)
    return
  }

  const userInputMatch = path.match(/^\/v1\/threads\/([^/]+)\/user-input\/([^/]+)\/response$/)
  if (method === "POST" && userInputMatch) {
    const threadId = decodeURIComponent(userInputMatch[1])
    const requestId = decodeURIComponent(userInputMatch[2])
    if (!apiGetThread(threadId)) {
      sendJson(res, 404, { error: "thread_not_found" })
      return
    }
    try {
      const result = apiSubmitUserInputResponse(threadId, requestId, await readJsonBody(req))
      sendJson(res, 200, result)
    } catch (error) {
      sendApiFailure(res, error)
    }
    return
  }

  const approvalMatch = path.match(/^\/v1\/threads\/([^/]+)\/approvals\/([^/]+)\/decision$/)
  if (method === "POST" && approvalMatch) {
    const threadId = decodeURIComponent(approvalMatch[1])
    const approvalId = decodeURIComponent(approvalMatch[2])
    if (!apiGetThread(threadId)) {
      sendJson(res, 404, { error: "thread_not_found" })
      return
    }
    try {
      const body = requireObject(await readJsonBody(req))
      const action = body.action
      if (action !== "approve" && action !== "reject") {
        throw new ApiInputError(400, "invalid_approval_action", "action 必须是 approve 或 reject")
      }
      const result = apiDecideThreadApproval(threadId, approvalId, action)
      if (!result.accepted) {
        sendJson(res, result.status, { error: result.error, message: result.message })
        return
      }
      sendJson(res, 200, result)
    } catch (error) {
      sendApiFailure(res, error)
    }
    return
  }

  const threadMatch = path.match(/^\/v1\/threads\/([^/]+)(\/messages|\/cancel)?$/)
  if (threadMatch) {
    const threadId = decodeURIComponent(threadMatch[1])
    const sub = threadMatch[2]

    if (method === "GET" && !sub) {
      const thread = apiGetThread(threadId)
      if (!thread) {
        sendJson(res, 404, { error: "thread_not_found" })
        return
      }
      sendJson(res, 200, { ...thread, runtime: apiGetThreadRuntime(threadId) })
      return
    }

    if (method === "GET" && sub === "/messages") {
      if (!apiGetThread(threadId)) {
        sendJson(res, 404, { error: "thread_not_found" })
        return
      }
      const id = url.searchParams.get("subagent_id") ?? undefined
      const after = url.searchParams.get("subagent_after") ?? undefined
      const cursor = url.searchParams.get("subagent_before")
      const before = cursor === null ? undefined : Number(cursor)
      if (
        (id !== undefined && (!id.trim() || after !== undefined)) ||
        (cursor !== null && (!id || !/^\d+$/.test(cursor) || !Number.isSafeInteger(before)))
      ) {
        sendJson(res, 400, { error: "invalid_subagent_cursor" })
        return
      }
      sendJson(res, 200, await apiGetThreadMessages(threadId, { id, after, before }))
      return
    }

    if (method === "POST" && sub === "/messages") {
      if (!apiGetThread(threadId)) {
        sendJson(res, 404, { error: "thread_not_found" })
        return
      }
      let body: { message?: unknown; modelId?: unknown } | null
      try {
        const value = await readJsonBody(req)
        body = value && typeof value === "object" && !Array.isArray(value) ? value : null
      } catch (error) {
        sendApiFailure(res, error)
        return
      }
      const message = typeof body?.message === "string" ? body.message : ""
      if (!message.trim()) {
        sendJson(res, 400, { error: "message_required" })
        return
      }
      const modelId = typeof body?.modelId === "string" ? body.modelId : undefined
      // Clean OpenAI-style stream by default; ?format=raw for the internal stream.
      const format = url.searchParams.get("format") === "raw" ? "raw" : "openai"
      handleSendMessage(res, threadId, message, modelId, format)
      return
    }

    if (method === "POST" && sub === "/cancel") {
      const aborted = apiCancelThread(threadId)
      sendJson(res, 200, { aborted })
      return
    }
  }

  sendJson(res, 404, { error: "not_found" })
}

/** Production request handler, also exposed for route-level tests on an ephemeral port. */
export function createApiGatewayRequestHandler(
  config: ApiGatewayConfig
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    route(req, res, config).catch((error) => {
      console.error("[ApiGateway] request error:", error)
      if (!res.headersSent) {
        sendApiFailure(res, error)
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  }
}

/**
 * Start the HTTP API gateway if enabled and its security preconditions are met.
 * Returns true when the server started listening. Safe to call once at startup.
 */
export function startApiGateway(): boolean {
  if (server) return true
  const config = readApiGatewayConfig()
  const blockReason = apiGatewayStartBlockReason(config)
  if (blockReason) {
    console.warn(`[ApiGateway] not starting: ${blockReason}`)
    return false
  }

  server = createServer(createApiGatewayRequestHandler(config))

  server.on("error", (err) => {
    console.error("[ApiGateway] server error:", err)
  })

  server.listen(config.port, config.host, () => {
    const authNote = config.token
      ? "token auth ON"
      : "NO AUTH — open to anyone who can reach this port (set CMB_API_TOKEN to require a token)"
    console.warn(
      `[ApiGateway] listening on http://${config.host}:${config.port} — ${authNote}. ` +
        `API threads default to yolo OFF (tool approvals surface in the app); ` +
        `create with yolo:true to auto-approve. Reachable from the network; ` +
        `restrict exposure accordingly.`
    )
  })
  return true
}

/** Stop the gateway (called on app quit). */
export function stopApiGateway(): void {
  if (!server) return
  server.close()
  server = null
}
