import { createMiddleware } from "langchain"
import { ToolMessage } from "@langchain/core/messages"
import type { CanvasRunProgress } from "../../../shared/design-canvas"

export type DesignContextErrorCode =
  | "entry_validation"
  | "context_overflow"
  | "output_truncated"
  | "tool_arguments"
  | "cas_conflict"
  | "editor_timeout"
  | "graph_recursion"
  | "model_timeout"
  | "image_request"
  | "unknown"

export class DesignContextError extends Error {
  constructor(
    readonly code: DesignContextErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = "DesignContextError"
  }
}

export function classifyDesignContextError(error: unknown): DesignContextErrorCode {
  if (error instanceof DesignContextError) return error.code
  const value = typeof error === "object" && error ? (error as Record<string, unknown>) : {}
  const text = [String(error), value.code, value.message, value.lc_error_code].join(" ")
  if (/GRAPH_RECURSION_LIMIT|GraphRecursionError|recursion limit.*reached/i.test(text))
    return "graph_recursion"
  if (/Canvas (command|editor).*timed out/i.test(text)) return "editor_timeout"
  if (/image_request_failed|图片请求失败|请求的图片或总大小超限/i.test(text)) return "image_request"
  if (
    /context[_ ](?:length|window).*exceed|maximum context length|prompt is too long|任务上下文超过最大限度|ContextOverflowError/i.test(
      text
    ) ||
    value.status === 413
  )
    return "context_overflow"
  if (
    value.finish_reason === "length" ||
    /finish_reason.*length|truncated output|输出截断/i.test(text)
  )
    return "output_truncated"
  if (value.status === "conflict") return "cas_conflict"
  if (/ToolInputParsingException|invalid tool arguments|tool_arguments/i.test(text))
    return "tool_arguments"
  if (/timeout|timed out/i.test(text)) return "model_timeout"
  return "unknown"
}

const bytes = (value: unknown) =>
  Buffer.byteLength(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
export const CANVAS_REFERENCE_MANIFEST_MARKER = "\n\n[Canvas document manifest]\n"

export function measureDesignRequest(body: string) {
  const parsed = JSON.parse(body)
  const sections = {
    system: 0,
    user: 0,
    attachments: 0,
    toolSchemas: bytes(parsed.tools ?? []),
    toolArguments: 0,
    toolResults: 0,
    images: 0,
    imageCount: 0,
    summary: 0,
    assistant: 0,
    reasoning: 0
  }
  for (const message of parsed.messages ?? []) {
    const content =
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .map((block: Record<string, unknown>) => {
                if (block.type === "image_url") {
                  sections.imageCount++
                  sections.images += bytes(block)
                }
                return block.type === "text" ? String(block.text ?? "") : ""
              })
              .join("")
          : ""
    if (message.role === "system" || message.role === "developer") sections.system += bytes(content)
    if (message.role === "tool") sections.toolResults += bytes(content)
    if (message.role === "assistant") {
      sections.assistant += bytes(content)
      sections.reasoning += bytes(message.reasoning_content ?? "")
      for (const call of message.tool_calls ?? [])
        sections.toolArguments += bytes(call.function?.arguments ?? "")
    }
    if (message.role !== "user") continue
    if (
      /^(?:<summary>|Here is a summary of the conversation|You are in the middle of a conversation that has been summarized)/.test(
        content
      )
    ) {
      sections.summary += bytes(content)
      continue
    }
    const attachment = content.search(
      /\n\n(?:\[Canvas document manifest\]|---\n\[(?:Attached files|Workspace-synced context files|Context file summary))/
    )
    if (attachment >= 0) {
      sections.user += bytes(content.slice(0, attachment))
      sections.attachments += bytes(content.slice(attachment))
    } else sections.user += bytes(content)
  }
  return { requestBytes: bytes(body), ...sections }
}

export type DesignHttpObservation = {
  body?: string
  attempt: number
  purpose?: string
  status?: number
  elapsedMs: number
  code?: DesignContextErrorCode
}

export function createDesignContextMeter(
  runId: string,
  mode: "canvas" | "html",
  modelRef: string | undefined,
  progress?: () => CanvasRunProgress | undefined,
  record = (data: object) => console.info("[DesignContext]", JSON.stringify(data))
) {
  let round = 0
  const report = (stats: object) => {
    const state = progress?.()
    record({
      runId,
      mode,
      modelRef,
      round,
      revision: state?.latestRevision,
      committedSections: state?.completedSections?.length ?? 0,
      ...stats
    })
  }
  return {
    http({ body, ...observation }: DesignHttpObservation) {
      if (observation.attempt <= 1 && observation.purpose !== "context-compaction") round++
      try {
        report({ event: "http", ...observation, ...(body && measureDesignRequest(body)) })
      } catch {
        report({ event: "http", ...observation, requestBytes: bytes(body) })
      }
    },
    middleware: createMiddleware({
      name: "designContextMeter",
      wrapModelCall: async (request, handler) => {
        const start = Date.now()
        try {
          const response = await handler(request)
          const finish = response.response_metadata?.finish_reason
          const usage = response.usage_metadata
          report({
            event: "model",
            elapsedMs: Date.now() - start,
            inputTokens: usage?.input_tokens,
            outputTokens: usage?.output_tokens,
            totalTokens: usage?.total_tokens,
            code: finish === "length" ? "output_truncated" : undefined
          })
          return response
        } catch (error) {
          report({
            event: "model_error",
            elapsedMs: Date.now() - start,
            code: classifyDesignContextError(error)
          })
          throw error
        }
      },
      wrapToolCall: async (request, handler) => {
        const start = Date.now()
        try {
          const result = await handler(request)
          if (ToolMessage.isInstance(result) && typeof result.content === "string") {
            let status: unknown
            try {
              status = JSON.parse(result.content)?.status
            } catch {
              /* Plain-text tool response. */
            }
            const code =
              status === "conflict" ? "cas_conflict" : classifyDesignContextError(result.content)
            report({
              event: "tool",
              tool: request.toolCall.name,
              elapsedMs: Date.now() - start,
              resultBytes: bytes(result.content),
              code: code === "unknown" ? undefined : code
            })
          }
          return result
        } catch (error) {
          report({
            event: "tool_error",
            tool: request.toolCall.name,
            elapsedMs: Date.now() - start,
            code: classifyDesignContextError(error)
          })
          throw error
        }
      }
    })
  }
}
