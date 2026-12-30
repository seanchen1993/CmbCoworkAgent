import { inheritModelFetchError } from "./model-fetch-error"
import { createHash, randomUUID } from "node:crypto"
import {
  IDLE_ULTRA_MODEL_NAME,
  MAODOU_PRO_MODEL_NAME,
  isValidSapId
} from "../../shared/model-catalog"
import {
  IdleModelServiceHoursError,
  isIdleModelOutsideServiceHours,
  type IdleModelServiceHoursConfig
} from "../../shared/idle-model-service-window"
import { getUserInfo } from "../storage"

interface ModelConnectionConfig extends IdleModelServiceHoursConfig {
  baseUrl: string
  apiKey?: string
}

interface ModelConnectionOptions {
  sessionId?: string
  fetch?: typeof fetch
}

const MAX_MODEL_SESSION_ID_LENGTH = 36

function modelSessionId(sessionId?: string): string {
  const id = sessionId || randomUUID()
  // Hash the whole ID so child threads with the same parent keep distinct sessions.
  return id.length <= MAX_MODEL_SESSION_ID_LENGTH && /^[\x21-\x7e]+$/.test(id)
    ? id
    : createHash("sha256").update(id).digest("hex").slice(0, MAX_MODEL_SESSION_ID_LENGTH)
}

function internalModelOrigin(input: RequestInfo | URL): string | undefined {
  try {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.protocol !== "http:" && url.protocol !== "https:") return
    const host = url.hostname.replace(/\.$/, "")
    return host === "cmbchina.cn" || host.endsWith(".cmbchina.cn") ? url.origin : undefined
  } catch {
    return undefined
  }
}

/** Identity actually used on the wire. External custom connections omit it. */
export function attachmentConnectionIdentity(
  config: Pick<ModelConnectionConfig, "baseUrl" | "transport">,
  headers?: Headers
): string | undefined {
  const key = config.transport === "idle-gateway" ? "x-spaid"
    : internalModelOrigin(config.baseUrl) ? "x-user-id" : undefined
  if (!key) return undefined
  if (headers) return headers.get(key) ?? ""
  const sapId = getUserInfo()?.sapId
  return isValidSapId(sapId) ? sapId.trim() : ""
}

/** Return a local bad request before dispatching to the gateway. */
export function getIdleModelServiceHoursRejection(
  config: IdleModelServiceHoursConfig
): Response | undefined {
  if (!isIdleModelOutsideServiceHours(config)) return
  const { message, code, status } = new IdleModelServiceHoursError()
  return new Response(
    JSON.stringify({ error: { message, code, type: "invalid_request_error" } }),
    { status, headers: { "content-type": "application/json" } }
  )
}

export function getModelClientOptions(
  config: ModelConnectionConfig,
  options: ModelConnectionOptions = {}
) {
  return {
    configuration: getModelConnection(config, options),
    ...(config.transport === "idle-gateway" ? { maxRetries: 0 } : {})
  }
}

function requireIdleModelSapId(name: string): string {
  const sapId = getUserInfo()?.sapId
  if (!isValidSapId(sapId)) {
    throw new Error(`${name}需要当前登录用户的八位 SAP 员工编号，请完善用户信息后重试。`)
  }
  return sapId.trim()
}

/** Shared by agent, compaction, background calls, and the connection test. */
export function getModelConnection(
  config: ModelConnectionConfig,
  options: ModelConnectionOptions = {}
): { baseURL: string; fetch?: typeof fetch } {
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  if (config.transport !== "idle-gateway") {
    const origin = internalModelOrigin(config.baseUrl)
    if (!origin) return { baseURL: config.baseUrl, ...(options.fetch ? { fetch: options.fetch } : {}) }
    const sessionId = modelSessionId(options.sessionId)
    return {
      baseURL: config.baseUrl,
      fetch: (input, init) => {
        if (internalModelOrigin(input) !== origin) return send(input, init)
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
        headers.set("x-session-id", sessionId)
        headers.delete("x-user-id")
        try {
          const sapId = getUserInfo()?.sapId
          if (isValidSapId(sapId)) headers.set("x-user-id", sapId.trim())
        } catch {
          // The optional identity header cannot prevent a model request.
        }
        // Keep the employee ID on the configured origin even if it redirects.
        return send(input, { ...init, headers, redirect: "manual" })
      }
    }
  }
  const model = config.model === "ultra" ? "ultra" : "pro"
  const name = model === "ultra" ? IDLE_ULTRA_MODEL_NAME : MAODOU_PRO_MODEL_NAME
  requireIdleModelSapId(name)
  if (!config.apiKey) throw new Error(`${name}网关密钥未配置`)
  const sessionId = modelSessionId(options.sessionId)
  return {
    baseURL: config.baseUrl,
    fetch: async (input, init) => {
      const rejection = getIdleModelServiceHoursRejection(config)
      if (rejection) return rejection
      let sapId: string
      try {
        sapId = requireIdleModelSapId(name)
      } catch (error) {
        // A local identity failure is a bad request, not a retryable network error.
        return new Response(
          JSON.stringify({
            error: {
              message: error instanceof Error ? error.message : "缺少八位 SAP 员工编号",
              type: "invalid_request_error",
              code: "sap_id_required"
            }
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        )
      }
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined)
      )
      headers.delete("Authorization")
      headers.set("x-gateway-key", config.apiKey!)
      headers.set("x-spaid", sapId)
      headers.set("x-session-id", sessionId)
      headers.set("x-request-id", randomUUID())
      let body = init?.body
      if (typeof body === "string") {
        const payload = JSON.parse(body)
        payload.model = model
        body = JSON.stringify(payload)
      }
      const response = await send(input, { ...init, headers, body })
      if (response.ok) return response
      // Preserve gateway details for SDK consumers that only understand error.message.
      try {
        const payload = await response.clone().json()
        if (typeof payload.errorMsg !== "string" || payload.error) return response
        const responseHeaders = new Headers(response.headers)
        responseHeaders.delete("content-length")
        responseHeaders.delete("content-encoding")
        return inheritModelFetchError(response, new Response(
          JSON.stringify({
            ...payload,
            error: { message: payload.errorMsg, code: payload.returnCode, type: "gateway_error" }
          }),
          { status: response.status, statusText: response.statusText, headers: responseHeaders }
        ))
      } catch {
        return response
      }
    }
  }
}
