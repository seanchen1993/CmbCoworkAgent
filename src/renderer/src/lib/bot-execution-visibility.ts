import { botGroupReceipt } from "./bot-group-receipt"
import { botHistoryReceipt } from "./bot-history-receipt"
import type { Message, ToolCall, ToolCallState, ToolResult } from "@/types"
import { buildToolResultAssociations, getWorkerToolUiKey, type ToolResultAssociation } from "./worker-tool-result-key"
import { splitBotInlineReasoning } from "./bot-inline-reasoning"
import { botToolResultStatus } from "./bot-tool-result-status"
import { botScheduleReceipt } from "./bot-schedule-view"
import { botProfileEvent } from "./bot-profile-event"
import { botQuestionHistory } from "./bot-question-history"
import { botBrowserHelpHistory } from "./bot-browser-help-history"
import { delegatedTaskReceipt } from "./bot-exchange-view"
import { parseBotWorkReceipt } from "./bot-work-receipt"
import { parseBotFileDelivery, parseBotHistoryFileDelivery } from "../../../shared/bots/file-delivery"
import { isBotContinuationReceipt, isBotToolControlError } from "../../../shared/bots/turn-feedback"
import { isWorkflowPlumbingTranscriptContent } from "../../../shared/transcript-visibility"

export function visibleBotDelivery(content: unknown, scope: Message["botHistoryDeliveryScope"], desktopWorkId?: string) {
  return desktopWorkId ? parseBotHistoryFileDelivery(content, scope, desktopWorkId) : parseBotFileDelivery(content)
}

/** Default Bot chat shows product presentations, never a generic tool transcript. */
export function isBotExecutionTool(
  tool: ToolCall,
  result?: Pick<ToolResult, "content" | "is_error">
): boolean {
  // Questions and handoff controls have a live presentation. Approvals and custom
  // cards are protected separately by the caller, independently of the tool name.
  if (!result)
    return !(
      tool.name === "request_user_input" ||
      tool.name === "bot_request_browser_help" ||
      (tool.name === "bot_browser" && tool.args?.action === "request_help")
    )
  if (botToolResultStatus(tool, result)) return true
  const schedule = botScheduleReceipt(tool, result)
  return !(
    (tool.args.groupId && botGroupReceipt(tool, result)) ||
    botQuestionHistory(tool, result) ||
    botBrowserHelpHistory(tool, result) ||
    botProfileEvent(tool, result) ||
    parseBotWorkReceipt(tool, result) ||
    botHistoryReceipt(tool, result)?.entries.length ||
    (schedule && schedule.action !== "list") ||
    (tool.name === "bot_deliver_files" && parseBotFileDelivery(result.content)) ||
    delegatedTaskReceipt(tool, result)
  )
}

/** Default Bot chat preserves user actions, unresolved issues and product cards. */
export function projectBotExecution(
  messages: readonly Message[],
  keepActiveTurn: boolean,
  cardCallIds: ReadonlySet<string> = new Set(),
  pendingQuestionCallId: string | null = null,
  liveToolStates?: ReadonlyMap<string, Pick<ToolCallState, "status">>,
  desktopWorkId?: string,
  { results = buildToolResultAssociations(messages), approvalKeys, showExecutionDetails = false }: {
    results?: ReadonlyMap<string, ToolResultAssociation>
    approvalKeys?: ReadonlySet<string>
    showExecutionDetails?: boolean
  } = {}
): { hiddenMessages: Set<string>; foldedTools: Set<string> } {
  const hidden = new Set<string>()
  const foldedTools = new Set<string>()
  if (showExecutionDetails) {
    // Every blocked call gets a receipt, but all calls in this turn describe one handoff.
    let preparingHandoff = false
    for (const message of messages) {
      if (message.role === "user" && !isWorkflowPlumbingTranscriptContent(message.content)) preparingHandoff = false
      if (message.role !== "assistant" || !message.tool_calls?.length) continue
      let duplicates = 0
      for (const [index, tool] of message.tool_calls.entries()) {
        const key = getWorkerToolUiKey(message.id, tool.id, index)
        if (cardCallIds.has(tool.id) || approvalKeys?.has(key) || !isBotContinuationReceipt(results.get(key))) continue
        if (preparingHandoff) {
          foldedTools.add(key)
          duplicates++
        }
        preparingHandoff = true
      }
      if (duplicates === message.tool_calls.length && !message.content.length && !message.reasoning && !message.content_preview_notice)
        hidden.add(message.id)
    }
    return { hiddenMessages: hidden, foldedTools }
  }
  const recovered = new Map<string, number>()
  for (const { botReceipt, is_error } of results.values()) {
    if (botReceipt?.kind === "recovery" && !is_error)
      recovered.set(botReceipt.operation, Math.max(recovered.get(botReceipt.operation) ?? 0, botReceipt.attempt))
  }
  // Streaming can publish "failed" before the host's receipt reaches the transcript.
  // Only defer that current step. A finished turn without a receipt stays inspectable.
  let activeStart = -1
  if (keepActiveTurn && !pendingQuestionCallId && !approvalKeys?.size) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const boundary = messages[i]
      if (boundary.role === "user") {
        activeStart = i
        break
      }
      if (boundary.role === "assistant" && !boundary.tool_calls?.length && boundary.content?.length) break
    }
  }
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return
    const calls = message.tool_calls ?? []
    for (const [toolIndex, tool] of calls.entries()) {
      if (cardCallIds.has(tool.id)) continue
      const key = getWorkerToolUiKey(message.id, tool.id, toolIndex)
      const status = liveToolStates?.get(key)?.status
      if (approvalKeys?.has(key) || status === "awaiting_approval") continue
      const result = results.get(key)
      const attempt = result?.botReceipt
      const retryableFailure = result?.is_error && attempt?.kind === "attempt"
      const awaitingOutcome = activeStart >= 0 && index > activeStart && ((!result && status === "failed") || retryableFailure)
      const confirmedRecovery = retryableFailure && (recovered.get(attempt.operation) ?? 0) >= attempt.attempt
      if (awaitingOutcome || confirmedRecovery || (result && isBotToolControlError(tool, result))) {
        foldedTools.add(key)
        continue
      }
      if (!result && tool.name === "request_user_input" && tool.id === pendingQuestionCallId) {
        foldedTools.add(key)
        continue
      }
      // MessageBubble suppresses ordinary running tools too. Exclude their empty virtual
      // rows, but retain approval/failed/interrupted states and interactive or custom cards.
      if (
        !result &&
        keepActiveTurn &&
        (status === "running" || status === "queued") &&
        isBotExecutionTool(tool)
      ) {
        foldedTools.add(key)
        continue
      }
      if (
        result &&
        !botToolResultStatus(tool, result) &&
        (tool.name === "bot_deliver_files" && desktopWorkId
          ? !visibleBotDelivery(result.content, message.botHistoryDeliveryScope, desktopWorkId)
          : isBotExecutionTool(tool, result) || botScheduleReceipt(tool, result)?.action === "list")
      )
        foldedTools.add(key)
    }
    const blocks =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content
    if (
      blocks?.some(
        (block) => block.type !== "text" || splitBotInlineReasoning(block.text ?? "").body.trim()
      )
    )
      return
    if (
      calls.every((tool, toolIndex) =>
        foldedTools.has(getWorkerToolUiKey(message.id, tool.id, toolIndex))
      )
    )
      hidden.add(message.id)
  })
  return { hiddenMessages: hidden, foldedTools }
}
