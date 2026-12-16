import { getThreadSubagentBucketIdPage, getThreadSubagentManifestPage } from "../db"
import {
  hydrateSubagentTranscriptManifestPage,
  sliceSubagentTranscriptManifestPage
} from "../services/subagent-transcript-content-store"
import { resultStatus, withExecutionStatus } from "./execution-status"

export interface SubagentPage {
  after?: string
  id?: string
  before?: number
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// Only expose public transcript fields. Never send blob locations, graph state,
// internal prompts, or provider metadata to the HTTP client.
function projectMessage(value: unknown) {
  if (!record(value) || typeof value.id !== "string") return []
  if (value.role !== "assistant" && value.role !== "tool") return []
  const tool_calls = Array.isArray(value.tool_calls)
    ? value.tool_calls.filter(record).map((call) => ({
        id: typeof call.id === "string" ? call.id : undefined,
        name: typeof call.name === "string" ? call.name : undefined,
        args: call.args
      }))
    : undefined
  return [
    {
      id: value.id,
      role: value.role,
      content: typeof value.content === "string" ? value.content : "",
      reasoning: typeof value.reasoning === "string" ? value.reasoning : undefined,
      status: typeof value.status === "string" ? value.status : undefined,
      is_error: value.is_error === true,
      tool_call_id: typeof value.tool_call_id === "string" ? value.tool_call_id : undefined,
      name: typeof value.name === "string" ? value.name : undefined,
      created_at: value.created_at,
      replaces_message_id: value.replaces_message_id,
      tool_calls,
      ...(Boolean(
        value.content_is_projection ||
        value.reasoning_is_projection ||
        value.subagent_startup_projection ||
        value.subagent_startup_tool_calls_projection ||
        (value.tool_calls_ref && !tool_calls)
      ) && { truncated: true })
    }
  ]
}

export async function readSubagentHistory(
  threadId: string,
  tasks: Map<string, string>,
  options: SubagentPage
) {
  const { subagentIds, nextAfterSubagentId } = options.id
    ? { subagentIds: [options.id], nextAfterSubagentId: undefined }
    : getThreadSubagentBucketIdPage(threadId, options.after, 16)
  const subagents: Array<{
    id: string
    tool_call_id: string
    status: string
    messages: ReturnType<typeof projectMessage>
    next_before?: number
    truncated?: boolean
  }> = []
  // Read sequentially to bound concurrent sidecar reads across execution buckets.
  for (const id of subagentIds) {
    const rows = getThreadSubagentManifestPage(threadId, id, options.before, 50)
    if (!rows.messages.length) continue
    const page = sliceSubagentTranscriptManifestPage(
      rows.messages,
      undefined,
      50,
      options.id ? 1024 * 1024 : 128 * 1024
    )
    const hydrated = await hydrateSubagentTranscriptManifestPage(page)
    const messages = hydrated.flatMap(projectMessage)
    const prompt = rows.messages.find((item) => record(item) && item.id === `subagent-prompt-${id}`)
    const callId =
      record(prompt) && typeof prompt.subagent_tool_call_id === "string"
        ? prompt.subagent_tool_call_id
        : id.replace(/::(?:execution-\d+|invocation-[a-z0-9-]+)$/, "")
    const final = messages.find((item) => item.id === `subagent-final-${id}`)
    const status = final ? resultStatus(final) : (tasks.get(callId) ?? "unknown")
    subagents.push({
      id,
      tool_call_id: callId,
      status,
      messages: withExecutionStatus(messages, status === "running" && options.before === undefined)
        .messages,
      next_before: page.start > 0 ? rows.ordinals[page.start] : rows.nextBefore,
      ...(page.deferredHydration && { truncated: true })
    })
  }
  return { subagents, next_subagent_after: nextAfterSubagentId }
}
