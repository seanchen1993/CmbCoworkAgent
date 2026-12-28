import { IDLE_MODEL_OUTSIDE_HOURS_CODE, IDLE_MODEL_OUTSIDE_HOURS_MESSAGE } from "../../shared/idle-model-service-window"
import { getStatusInfo } from "../agent/failover"
import { parseLailasErrorDetail, readLailasFailure } from "./lailas-error"

// Inspect the last outgoing message, never a prior turn's tool receipts.
export function fileRequestStage(body: unknown, purpose?: string): string {
  if (purpose === "context-compaction") return "上下文压缩"
  if (purpose === "bot-skill-dispatch") return "Bot 任务分派"
  try {
    const messages = typeof body === "string" ? JSON.parse(body).messages : body
    if (Array.isArray(messages)) {
      const last = messages.at(-1)
      if (last?.role === "tool") return "工具结果回传"
      if (last?.role === "user") return "首次请求"
    }
  } catch { /* An unrecognized request has no reliable phase. */ }
  return "模型请求"
}

// Only emit fixed descriptions and recognized gateway codes. Never interpolate
// provider messages, arbitrary field names, paths, headers or encoded content.
export function fileRequestError(
  status: number, raw: string | undefined, stage: string, overflow?: string
) {
  const text = raw?.slice(0, 16384) ?? ""
  let body
  try { body = JSON.parse(text) } catch { /* plain text */ }
  const code = body?.returnCode ?? body?.error?.code ?? body?.code
  const rateLimited = status === 485 && readLailasFailure(text)?.rateLimited
  const gateway = rateLimited ? "LAILGW0429" :
    typeof code === "string" && /^(?:LAILAS\d{4}|LAILGW\d{4}|XCDZB\d{3})$/.test(code) ? code : undefined
  let nested
  if (status === 485) {
    try {
      const detail = typeof body?.errorMsg === "string" ? body.errorMsg : text
      nested = parseLailasErrorDetail(detail)?.error
    } catch { /* No valid nested provider error. */ }
  }
  const message = [nested?.message, nested?.code, body?.error?.message, body?.errorMsg, body?.message,
    body?.msg, body?.error, body?.detail, body?.error?.code, body?.code]
    .filter(value => typeof value === "string").join(" ") || (body ? "" : text)
  const param = nested?.param ?? body?.error?.param ?? body?.param
  const field = typeof param === "string" &&
    /^(tools|tool_choice|parallel_tool_calls|messages|temperature|top_p|max_tokens|max_completion_tokens|model|response_format|stream)$/.test(param)
    ? param : undefined

  const reason = () => {
    if (overflow) return overflow
    if (status === 304) return "模型接口未返回有效响应"
    if (status >= 300 && status < 400) return "已阻止模型接口重定向，请核对接口地址"
    if (status === 400 && code === IDLE_MODEL_OUTSIDE_HOURS_CODE) return IDLE_MODEL_OUTSIDE_HOURS_MESSAGE
    if (status === 400 && code === "sap_id_required") return "请完善当前登录用户的员工编号"
    if ([400, 404, 422, 485].includes(status) && /model_not_found|model does not exist|模型不存在/i.test(message))
      return "目标模型不存在"
    if (status === 413) return "请求内容超过接口大小限制"
    if (status === 503) return "模型服务暂时不可用"
    if (status !== 485 && status !== 400 && status !== 422 && getStatusInfo(status))
      return getStatusInfo(status)?.label
    if (rateLimited || /rate[_ ]limit|too many requests|请求频率过高|请求限流/i.test(message)) return "请求速率受限，请稍后重试"
    if (/context_length_exceeded|任务上下文超过最大限度|maximum context length/i.test(message)) return "模型上下文超限，请缩小处理范围"
    if (/tool_call_id.*(?:mismatch|missing|not found)|tool_calls.*(?:must be followed|response)|工具调用.*不匹配/i.test(message)) return "工具调用与返回结果不匹配"
    if (/unsupported|not support|not allowed|不支持|不允许/i.test(message)) {
      if (field) return "模型不支持请求参数 " + field
      if (/tool[s_ ]|function calling|工具调用/i.test(message)) return "模型不支持当前工具调用格式"
      if (/image|vision|图片|图像/i.test(message)) return "模型不支持当前图片输入"
    }
    if (/invalid[_ ]image|图片格式错误/i.test(message)) return "图片格式无效"
    if (/payload too large|request entity too large|请求体过大/i.test(message)) return "请求内容超过接口大小限制"
    if (/invalid_api_key|invalid api key|认证失败/i.test(message)) return "模型接口认证失败"
    if (/模型服务内部异常|internal server error/i.test(message)) return "模型服务内部异常"
    if (/service unavailable|服务暂时不可用/i.test(message)) return "模型服务暂时不可用"
    if (field) return "接口拒绝了参数 " + field
    if (status === 485 && !/输入参数异常|invalid[_ ]request|invalid[_ ]param/i.test(message))
      return "网关拒绝请求，未识别出可安全显示的具体原因"
    return getStatusInfo(status)?.label ?? "模型接口请求失败"
  }
  return [stage, reason(), "HTTP " + status, gateway].filter(Boolean).join(" · ")
}

// A free-form request ID can echo a prompt or image. Retain only a masked
// suffix of trace identifiers in standard UUID / 128-bit hex format.
export function maskedRequestId(headers: Headers) {
  const id = headers.get("x-request-id")
  if (id && /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(id))
    return "…" + id.slice(-8)
  return undefined
}

// Only read a bounded prefix. The raw provider response never goes to the SDK.
export async function readFileErrorBody(response: Response) {
  const reader = response.body?.getReader()
  let text = ""
  if (reader) {
    const decoder = new TextDecoder()
    try {
      let remaining = 16384
      while (remaining > 0) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value.subarray(0, remaining), { stream: true })
        remaining -= value.byteLength
      }
    } catch { /* An interrupted error body still has an HTTP status. */ }
    finally { void reader.cancel().catch(() => {}) }
  }
  return text
}
