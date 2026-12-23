import { botGroupReceipt } from "./bot-group-receipt"
import { botHistoryReceipt } from "./bot-history-receipt"
import type { Message, ToolCall, ToolCallState, ToolResult } from "@/types"
import { buildToolResultAssociations, getWorkerToolUiKey, type ToolResultAssociation } from "./worker-tool-result-key"
import { splitBotInlineReasoning } from "./bot-inline-reasoning"
import { botExecutionIssueLabel, botToolResultStatus, isObsoleteBotWorkUpdate } from "./bot-tool-result-status"
import { botScheduleReceipt } from "./bot-schedule-view"
import { botProfileEvent } from "./bot-profile-event"
import { botQuestionHistory } from "./bot-question-history"
import { botBrowserHelpHistory } from "./bot-browser-help-history"
import { delegatedTaskReceipt } from "./bot-exchange-view"
import { parseBotWorkReceipt } from "./bot-work-receipt"
import { parseBotFeatureStopReceipt } from "./bot-feature-receipt"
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
  return Boolean(botToolResultStatus(tool, result)) || !hasBotProductCard(tool, result)
}

function hasBotProductCard(tool: ToolCall, result: Pick<ToolResult, "content" | "is_error">): boolean {
  const schedule = botScheduleReceipt(tool, result)
  return Boolean(
    (tool.args.groupId && botGroupReceipt(tool, result)) ||
    botQuestionHistory(tool, result) ||
    botBrowserHelpHistory(tool, result) ||
    botProfileEvent(tool, result) ||
    parseBotWorkReceipt(tool, result) ||
    parseBotFeatureStopReceipt(tool, result) ||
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
): { hiddenMessages: Set<string>; foldedTools: Set<string>; deliveryRows: Set<string> } {
  const hidden = new Set<string>()
  const foldedTools = new Set<string>()
  const deliveryRows = new Set<string>()
  // A tool can fail before its receipt arrives or while the agent is correcting
  // its inputs. Wait for the whole turn, including inline questions/approvals.
  let activeStart = messages.length
  if (keepActiveTurn) {
    activeStart = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user" && !isWorkflowPlumbingTranscriptContent(messages[i].content)) {
        activeStart = i + 1
        break
      }
    }
  }
  if (showExecutionDetails) {
    // Every blocked call gets a receipt, but all calls in this turn describe one handoff.
    let preparingHandoff = false
    for (const [messageIndex, message] of messages.entries()) {
      if (message.role === "user" && !isWorkflowPlumbingTranscriptContent(message.content)) preparingHandoff = false
      if (message.role !== "assistant" || !message.tool_calls?.length) continue
      let folded = 0
      for (const [index, tool] of message.tool_calls.entries()) {
        const key = getWorkerToolUiKey(message.id, tool.id, index)
        if (cardCallIds.has(tool.id) || approvalKeys?.has(key)) continue
        const result = results.get(key)
        const awaitingReceipt = !result && messageIndex >= activeStart && liveToolStates?.get(key)?.status === "failed"
        const handoff = isBotContinuationReceipt(result)
        if (awaitingReceipt || isObsoleteBotWorkUpdate(tool.name, result) || (handoff && preparingHandoff)) {
          foldedTools.add(key)
          folded++
        }
        if (handoff) preparingHandoff = true
      }
      if (folded === message.tool_calls.length && !message.content.length && !message.reasoning && !message.content_preview_notice)
        hidden.add(message.id)
    }
    return { hiddenMessages: hidden, foldedTools, deliveryRows }
  }
  // At most one notice per unresolved operation. Only native receipt IDs
  // identify retries. An unrelated successful call must not clear a warning.
  const foldedThrough = new Map<string, number>()
  for (const { botReceipt, is_error } of results.values()) {
    if (!botReceipt || botReceipt.kind === "control") continue
    if (botReceipt.kind === "recovery" && is_error) continue
    if (botReceipt.kind === "attempt" && !is_error) continue
    const through = botReceipt.kind === "recovery" ? botReceipt.attempt : botReceipt.attempt - 1
    if (through > (foldedThrough.get(botReceipt.operation) ?? 0)) foldedThrough.set(botReceipt.operation, through)
  }
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return
    const calls = message.tool_calls ?? []
    let deliveries = 0
    for (const [toolIndex, tool] of calls.entries()) {
      if (cardCallIds.has(tool.id)) continue
      const key = getWorkerToolUiKey(message.id, tool.id, toolIndex)
      const status = liveToolStates?.get(key)?.status
      if (approvalKeys?.has(key) || status === "awaiting_approval") continue
      const result = results.get(key)
      if (!result && tool.name === "request_user_input" && tool.id === pendingQuestionCallId) {
        foldedTools.add(key)
        continue
      }
      const outcome = botToolResultStatus(tool, result) ?? status
      if (outcome === "failed" || outcome === "interrupted") {
        // Stopped questions have their own history card.
        if (!result && tool.name === "request_user_input" && outcome === "interrupted") continue
        const attempt = result?.botReceipt
        const superseded = attempt?.kind === "attempt" && (foldedThrough.get(attempt.operation) ?? 0) >= attempt.attempt
        if (
          index >= activeStart ||
          !botExecutionIssueLabel(tool) ||
          superseded ||
          (result && (outcome === "interrupted" || isBotToolControlError(tool, result)))
        )
          foldedTools.add(key)
        continue
      }
      // MessageBubble suppresses ordinary running tools too. Exclude their empty virtual
      // rows, but retain interactive or custom cards.
      if (
        !result &&
        keepActiveTurn &&
        (status === "running" || status === "queued") &&
        isBotExecutionTool(tool)
      ) {
        foldedTools.add(key)
        continue
      }
      if (!result) continue
      if (tool.name === "bot_deliver_files") {
        if (visibleBotDelivery(result.content, message.botHistoryDeliveryScope, desktopWorkId)) deliveries++
        else foldedTools.add(key)
      } else if (!hasBotProductCard(tool, result)) foldedTools.add(key)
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
    const visible = calls.reduce((count, tool, slot) =>
      foldedTools.has(getWorkerToolUiKey(message.id, tool.id, slot)) ? count : count + 1, 0)
    if (!visible) hidden.add(message.id)
    else if (visible === deliveries && !message.is_error && !message.subagent_tool_call_id && !message.content_preview_notice)
      deliveryRows.add(message.id)
  })
  return { hiddenMessages: hidden, foldedTools, deliveryRows }
}

/** Keep each receipt's original message identity for file access, replies and reactions.
 * Only reorder the visible rows of an independent task, never its transcript or tool results. */
export function orderWorkDeliveryRows(
  messages: readonly Message[],
  visible: readonly number[],
  deliveryRows: ReadonlySet<string>,
  foldedTools: ReadonlySet<string>,
  activeRequestId?: string,
  historyGap?: number
): readonly number[] {
  if (!deliveryRows.size) return visible
  const ordered: number[] = []
  const pending: number[] = []
  const flush = () => {
    for (const index of pending) ordered.push(index)
    pending.length = 0
  }
  let active = false
  let cursor = 0
  for (const [index, message] of messages.entries()) {
    // Hidden user turns and missing history also separate deliveries.
    if (index === historyGap || (message.role === "user" && !isWorkflowPlumbingTranscriptContent(message.content))) {
      flush()
      active = message.role === "user" && message.id === activeRequestId
    }
    if (visible[cursor] !== index) continue
    cursor++
    if (deliveryRows.has(message.id)) {
      pending.push(index)
      continue
    }
    // Don't move files past an error, an approval or another interactive card.
    if (pending.length && (message.role !== "assistant" || message.is_error || message.subagent_tool_call_id ||
      message.tool_calls?.some((tool, slot) => !foldedTools.has(getWorkerToolUiKey(message.id, tool.id, slot))))) {
      flush()
    }
    ordered.push(index)
  }
  // Avoid flashing files above the streaming reply. A file-only turn still shows them at rest.
  if (!active) flush()
  return ordered
}
