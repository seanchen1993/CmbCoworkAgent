import { AIMessage, ToolMessage } from "@langchain/core/messages"
import type { DynamicStructuredTool } from "@langchain/core/tools"
import type { CanvasScenario } from "../../../../shared/design-canvas"
import { extractDesignPublicText } from "../../../../shared/design-live-output"
import type { DesignRunEvent } from "../../../../shared/managed-design-session"
import {
  createCanvasAgentTools, createCanvasVisionContext, type CanvasAgentAccess
} from "./agent-tools"
import { buildCanvasPrompt, inferCanvasScenario } from "./canvas-prompt"
import { checkCanvasLayout } from "./layout-check"

interface CanvasExecutionOptions {
  runId: string
  access: CanvasAgentAccess
  signal: AbortSignal
  vision: boolean
  prompt: string
  resolveImage?: (assetId: string) => Promise<Uint8Array>
  resume?: boolean
  scenario?: CanvasScenario
  preferences?: string
  designSystemContext?: string
  emit: (event: DesignRunEvent) => void
  stream: (options: {
    systemPrompt: string
    tools: DynamicStructuredTool[]
    vision?: ReturnType<typeof createCanvasVisionContext>
    signal: AbortSignal
  }) => Promise<AsyncIterable<unknown>>
}

export async function executeCanvasAgent(options: CanvasExecutionOptions) {
  const signal = AbortSignal.any([options.access.signal, options.signal])
  const vision = options.vision ? createCanvasVisionContext() : undefined
  try {
    signal.throwIfAborted()
    const selection = await options.access.inspect({ kind: "selection" }, signal)
    const layout = await options.access.inspect({ kind: "layout" }, signal)
    signal.throwIfAborted()
    if (("status" in selection && selection.status === "unavailable") ||
      ("status" in layout && layout.status === "unavailable")) throw new Error("当前画布不可用")
    const tools = createCanvasAgentTools({ access: options.access, runId: options.runId, signal, vision, resolveImage: options.resolveImage })
    const systemPrompt = buildCanvasPrompt({
      selection: "nodes" in selection ? selection.nodes : undefined,
      diagnostics: "layout" in layout ? checkCanvasLayout(layout.layout ?? []) : undefined,
      scenario: options.scenario ?? inferCanvasScenario(options.prompt),
      designSystemContext: options.designSystemContext, preferences: options.preferences,
      resume: options.resume, vision: options.vision
    })
    const seenCalls = new Set<string>()
    const seenResults = new Set<string>()
    let summary = ""
    const stream = await options.stream({ systemPrompt, tools, vision, signal })
    for await (const chunk of stream) {
      signal.throwIfAborted()
      // The runtime returns latest graph values; filter repeated accumulated tool events.
      const messages = (chunk as { messages?: unknown[] }).messages ?? []
      for (const message of messages) {
        if (AIMessage.isInstance(message)) {
          if (!message.tool_calls?.length) {
            summary = extractDesignPublicText(message.content).slice(0, 4000) || summary
          }
          for (const call of message.tool_calls ?? []) {
            if (!call.id || seenCalls.has(call.id)) continue
            seenCalls.add(call.id)
            options.emit({ type: "execution", event: {
              kind: "tool_call", id: call.id, toolCallId: call.id, name: call.name,
              timestamp: Date.now(), status: "running"
            } })
          }
        } else if (ToolMessage.isInstance(message) && !seenResults.has(message.tool_call_id)) {
          seenResults.add(message.tool_call_id)
          options.emit({ type: "execution", event: {
            kind: "tool_result", id: message.tool_call_id + ":result", toolCallId: message.tool_call_id,
            name: message.name, status: message.status === "error" ? "error" : "success",
            isError: message.status === "error", timestamp: Date.now()
          } })
        }
      }
    }
    signal.throwIfAborted()
    options.emit({ type: "done", canvasSummary: summary })
  } catch (error) {
    if (signal.aborted) options.emit({ type: "cancelled" })
    else throw error
  }
}
