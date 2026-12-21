import { randomUUID } from "node:crypto"
import { createMiddleware } from "langchain"
import { getDecisionTurn } from "../decision/config"
import { recordDecision, runDecisionPolicy } from "../decision/policy"
import type { ModelRetryInfo } from "../../shared/model-retry-settings"
import { hasRepetitiveTail } from "./turn-completion-integrity"

const WINDOW = 2048
const STEP = 192
type Lane = "text" | "reasoning" | "toolArgs"
type Severity = "none" | "definite_degenerate" | "suspect_degenerate"
export type HealthRule = (text: string) => Severity

const garbled: HealthRule = (text) => {
  const tail = text.slice(-STEP)
  let broken = 0
  for (const char of tail) {
    const n = char.charCodeAt(0)
    if (char === "\uFFFD" || (n < 32 && !"\n\r\t".includes(char)) || n === 127) broken++
  }
  if (broken >= 32) return "definite_degenerate"
  return broken >= 8 ? "suspect_degenerate" : "none"
}

const repetitive: HealthRule = (text) => {
  if (text.length < 512) return "none"
  if (hasRepetitiveTail(text, 8) && !/[\s{}()[\],;:=]/.test(text.slice(-512))) {
    return "definite_degenerate"
  }
  if (hasRepetitiveTail(text)) return "suspect_degenerate"
  const grams = new Set<string>()
  const limit = (text.length - 11) * 0.38
  for (let i = 0; i <= text.length - 12; i++) {
    grams.add(text.slice(i, i + 12))
    if (grams.size > limit) return "none"
  }
  return "suspect_degenerate"
}

export class StreamDegenerationError extends Error {
  constructor(readonly streamId: string) {
    super("检测到持续重复或乱码，已自动中止。请重试或切换模型。")
    this.name = "StreamDegenerationError"
  }
}

export function createStreamHealthGuard(
  parent?: AbortSignal | null,
  rules: HealthRule[] = [garbled, repetitive]
) {
  const config = getDecisionTurn()
  if (!config || config.features.mode === "off") return undefined
  const streamId = randomUUID()
  const request = new AbortController()
  const signal = parent ? AbortSignal.any([parent, request.signal]) : request.signal
  const review = new AbortController()
  const reviewSignal = AbortSignal.any([signal, review.signal])
  const laneState = () => ({ text: "", pending: 0, cooldown: 0 })
  const lanes = { text: laneState(), reasoning: laneState(), toolArgs: laneState() }
  let toolIndex = 0
  let reviewing = false

  const sample = (lane: Lane): void => {
    const window = lanes[lane]
    let severity: Severity = "none"
    for (const rule of rules) {
      const level = rule(window.text)
      if (level !== "none") severity = level
      if (level === "definite_degenerate") break
    }
    if (severity === "none") return
    const definite = severity === "definite_degenerate"
    const context = {
      policyId: "stream_health",
      mode: config.features.mode,
      chars: window.text.length,
      streamId,
      lane
    }
    const local = recordDecision(context, "local_rule", {
      verdict: severity,
      confidence: definite ? 1 : null,
      action: definite ? "abort" : "review",
      reason: definite
        ? "local_threshold"
        : reviewing || window.cooldown > 0
          ? "throttled"
          : "suspect"
    })
    if (local.enforced) request.abort(new StreamDegenerationError(streamId))
    if (definite || config.failure || reviewing || window.cooldown > 0) return
    reviewing = true
    void runDecisionPolicy(
      config,
      context,
      { streamId, lane, tail: window.text },
      [
        {
          name: "health",
          type: "choice",
          instructions:
            "判断流式输出末尾是否已陷入无意义循环或乱码。代码、表格和批量数据的结构重复属于正常输出。",
          choices: [
            { value: "degraded_repetition", description: "无意义复读，没有信息进展" },
            { value: "garbled_output", description: "编码崩坏或无法阅读的乱码" },
            {
              value: "valid_repetitive_content",
              description: "正常内容，包括结构重复、仍有进展或无法确定"
            }
          ]
        }
      ],
      ([health]) => {
        if (health.type !== "choice") return
        return {
          verdict: String(health.choice),
          confidence: health.confidence,
          action:
            health.choice !== "valid_repetitive_content" && health.confidence >= 0.85
              ? "abort"
              : "allow",
          reason: "semantic_review"
        }
      },
      reviewSignal
    ).then((event) => {
      reviewing = false
      if (reviewSignal.aborted || window !== lanes[lane]) return
      window.cooldown = 1024
      if (event.enforced) request.abort(new StreamDegenerationError(streamId))
    })
  }

  function append(lane: Lane, value: unknown): void {
    if (typeof value !== "string") return
    const window = lanes[lane]
    let offset = 0
    while (offset < value.length && !reviewSignal.aborted) {
      const size = Math.min(STEP - window.pending, value.length - offset)
      window.text = (window.text + value.slice(offset, offset + size)).slice(-WINDOW)
      offset += size
      window.cooldown = Math.max(0, window.cooldown - size)
      window.pending += size
      if (window.pending === STEP) {
        window.pending = 0
        sample(lane)
      }
    }
  }

  return {
    signal,
    close: () => review.abort(),
    delta(delta: Record<string, unknown>) {
      append("text", delta.content)
      append("reasoning", delta.reasoning_content ?? delta.reasoning ?? delta.thinking)
      if (!Array.isArray(delta.tool_calls)) return
      for (const call of delta.tool_calls) {
        if (typeof call?.index === "number" && call.index !== toolIndex) {
          toolIndex = call.index
          lanes.toolArgs = laneState()
        }
        append("toolArgs", call?.function?.arguments)
      }
    }
  }
}

// Retry the entire invoke so LangChain starts with a fresh message accumulator.
export function createStreamHealthRetryMiddleware(
  hooks?: { onRetry?: (info: ModelRetryInfo) => void; onRetrySuccess?: () => void },
  nested = false
) {
  return createMiddleware({
    name: "streamHealthRetry",
    wrapModelCall: async (request, handler) => {
      try {
        return await handler(request)
      } catch (error) {
        if (!(error instanceof StreamDegenerationError) || request.runtime.signal?.aborted)
          throw error
        if (!nested) request.runtime.writer?.({ type: "stream_health_reset" })
        recordDecision(
          { policyId: "stream_health", mode: "active", chars: 0, streamId: error.streamId },
          "local_rule",
          { action: "retry", verdict: "degenerate", reason: "retry_once", confidence: null }
        )
        hooks?.onRetry?.({
          attempt: 1,
          maxRetries: 1,
          reason: "检测到重复或乱码，正在重试",
          delayMs: 0
        })
        try {
          return await handler(request)
        } catch (retryError) {
          if (retryError instanceof StreamDegenerationError) {
            recordDecision(
              {
                policyId: "stream_health",
                mode: "active",
                chars: 0,
                streamId: retryError.streamId
              },
              "local_rule",
              { action: "stop", verdict: "degenerate", reason: "retry_exhausted", confidence: null }
            )
          }
          throw retryError
        } finally {
          hooks?.onRetrySuccess?.()
        }
      }
    }
  })
}
