import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { AgentToolBatch } from "../../../../shared/tool-phase"
import { agentToolStates } from "@/lib/live-tool-phases"
import type { Message, ToolCallState } from "@/types"
import { workflowAgentLayoutMessages } from "@/lib/workflow-agent-message-projection"
import { createCompactToolProjector, type CompactGroup } from "@/lib/compact-tool-projection"
import { buildToolResultAssociations, getWorkerToolUiKey } from "@/lib/worker-tool-result-key"
import { buildVisibleMessageLayout, messageRendersNothing } from "@/lib/message-display-visibility"
import { getCompactToolResultStatus } from "@/lib/tool-call-display-state"
import type { CompactBubblePresentation } from "./MessageBubble"

const plainCompactReply: CompactBubblePresentation = { hideAssistantHead: true }

const CompactToolGroup = lazy(() =>
  import("./CompactToolGroup").then((module) => ({ default: module.CompactToolGroup }))
)
const CompactWorkedHeader = lazy(() =>
  import("./CompactToolGroup").then((module) => ({ default: module.CompactWorkedHeader }))
)

export function useAgentStreamPresentation({
  liveBatch, workerTurn, compact, messages, scope, threadId, workspacePath, isRunning, isCompleted, isTailWindow, resultIsString,
  durationMs, useRecordedDuration, nextMessageRole, toolResultMessages, transcriptFilePreview, openAgentFile, hasExtraRow
}: {
  liveBatch?: AgentToolBatch
  workerTurn?: number
  compact: boolean
  messages: Message[]
  scope: string
  threadId: string
  workspacePath?: string | null
  isRunning: boolean
  isCompleted: boolean
  isTailWindow: boolean
  resultIsString?: boolean
  durationMs?: number
  useRecordedDuration?: boolean
  nextMessageRole?: Message["role"]
  toolResultMessages?: Message[]
  transcriptFilePreview?: "workspace" | "tool"
  openAgentFile?: (path: string, trigger: HTMLButtonElement | null) => void
  hasExtraRow?: (message: Message) => boolean
}) {
  const previousLayout = useRef<Message[] | undefined>(undefined)
  const liveCompact = compact && isRunning
  const layoutMessages = liveCompact ? workflowAgentLayoutMessages(previousLayout.current, messages, isTailWindow) : messages
  useLayoutEffect(() => {
    previousLayout.current = liveCompact ? layoutMessages : undefined
  }, [liveCompact, layoutMessages])
  const resultSource = toolResultMessages ?? layoutMessages
  const toolResults = useMemo(() => buildToolResultAssociations(resultSource), [resultSource])
  const { visibleMessageLayout, visibleIndexes } = useMemo(() => {
    const visibleIndexes: number[] = []
    const visibleMessageLayout = buildVisibleMessageLayout(layoutMessages, (message, index) => {
      if (messageRendersNothing(message) && !hasExtraRow?.(message)) return false
      visibleIndexes.push(index)
      return true
    })
    return { visibleIndexes, visibleMessageLayout }
  }, [layoutMessages, hasExtraRow])
  const toolCallStates = useMemo(() =>
    isRunning && isTailWindow ? agentToolStates(layoutMessages, liveBatch, toolResults, workerTurn) : undefined,
  [isRunning, isTailWindow, layoutMessages, liveBatch, toolResults, workerTurn])
  const compactToolStates = useMemo(() => {
    if (!compact) return undefined
    const activeBatch = isRunning && isTailWindow ? layoutMessages[visibleMessageLayout.lastVisibleMessageIndex] : undefined
    if (!toolResults.size && !activeBatch?.tool_calls?.length) return toolCallStates
    let states: Map<string, ToolCallState> | undefined
    for (const message of toolResults.size ? layoutMessages : [activeBatch!]) {
      message.tool_calls?.forEach((call, slot) => {
        const key = getWorkerToolUiKey(message.id, call.id, slot)
        const result = toolResults.get(key)
        // An independent tool closes the preceding group even while siblings await receipts.
        const status = result ? getCompactToolResultStatus(call, result) : message === activeBatch ? "running" : undefined
        if (status) {
          (states ??= new Map()).set(key, { id: call.id, status, updatedAt: message.created_at })
        }
      })
    }
    toolCallStates?.forEach((state, key) => (states ??= new Map()).set(key, state))
    return states
  }, [toolCallStates, compact, isRunning, isTailWindow, layoutMessages, toolResults, visibleMessageLayout.lastVisibleMessageIndex])
  const [openHistory, setOpenHistory] = useState<{ scope: string; keys: ReadonlySet<string> }>()
  const openHistoryKeys = openHistory?.scope === scope ? openHistory.keys : undefined
  const keepLastTurnOpen = isTailWindow ? !isCompleted : nextMessageRole !== "user"
  // A schema-bound workflow agent ends on the accepted submission, without a text reply.
  let finalSubmissionKey: string | undefined
  let submissionText: string | undefined
  if (compact && isCompleted && isTailWindow && !isRunning) {
    const last = layoutMessages[visibleMessageLayout.lastVisibleMessageIndex]
    const calls = last?.tool_calls
    const call = calls?.at(-1)
    // Earlier sibling tools are work. Multiple submissions in one batch are ambiguous.
    if (call?.name === "structured_output" && calls && calls.findIndex(c => c.name === call.name) === calls.length - 1) {
      const key = getWorkerToolUiKey(last.id, call.id, calls.length - 1)
      const result = toolResults.get(key)
      if (result && !getCompactToolResultStatus(call, result)) {
        finalSubmissionKey = key
        // Only a JSON-encoded string result confirms a scalar wrapper. {value: "..."} can itself be the requested object.
        if (resultIsString) {
          const values = Object.values(call.args ?? {})
          if (values.length === 1 && typeof values[0] === "string") submissionText = values[0]
        }
      }
    }
  }
  const projectTools = useMemo(
    () => compact ? createCompactToolProjector() : undefined,
    [compact, scope]
  )
  const compactProjection = useMemo(() => projectTools?.({
    enabled: true,
    threadId,
    messages: layoutMessages,
    visibleMessageIndexes: visibleIndexes,
    changedMessages: [],
    workspacePath,
    structureVersion: 0,
    isLoading: isRunning && isTailWindow,
    openHistoryKeys,
    finalSubmissionKey,
    keepLastTurnOpen
  }), [openHistoryKeys, finalSubmissionKey, keepLastTurnOpen, threadId, isRunning, isTailWindow, layoutMessages, projectTools, visibleIndexes, workspacePath])
  const compactBubbles = useMemo(() => {
    if (!compactProjection) return undefined
    const toggleHistory = (key: string): void => {
      const keys = new Set(openHistoryKeys)
      if (keys.has(key)) keys.delete(key)
      else keys.add(key)
      setOpenHistory({ scope, keys })
    }
    const renderGroup = (group: CompactGroup) => (
      <Suspense key={JSON.stringify([scope, group.key])} fallback={null}>
        <CompactToolGroup
          group={group}
          messages={layoutMessages}
          threadId={threadId}
          toolStates={compactToolStates}
          toolResults={toolResults}
          onOpenAgentFile={openAgentFile}
          transcriptFilePreview={transcriptFilePreview}
        />
      </Suspense>
    )
    const bubbles = new Map<number, CompactBubblePresentation>()
    // A user row just beyond the page confirms its last turn is complete.
    // Otherwise only turns before the last resident user have a known end.
    const incompleteTurnStart = useRecordedDuration && !isTailWindow && nextMessageRole !== "user"
      ? layoutMessages.findLastIndex(message => message.role === "user")
      : layoutMessages.length
    for (const index of compactProjection.visibleMessageIndexes) {
      const layout = compactProjection.rows.get(index)
      if (!layout) {
        const message = layoutMessages[index]
        if (message.role === "assistant") {
          const firstReply = index > 0 && layoutMessages[index - 1].role === "user"
          bubbles.set(index, firstReply && durationMs !== undefined ? {
            hideAssistantHead: true,
            beforeContent: <Suspense fallback={null}><CompactWorkedHeader expanded durationMs={durationMs} /></Suspense>
          } : plainCompactReply)
        }
        continue
      }
      const slots = new Map<number, React.ReactNode>()
      const toolOrder = layout.afterBody.map((block) => {
        if (block.kind === "original") return block.slot
        const slot = block.items[0].slot
        slots.set(slot, renderGroup(block))
        return slot
      })
      const { history } = layout
      bubbles.set(index, {
        submissionText: index === visibleMessageLayout.lastVisibleMessageIndex ? submissionText : undefined,
        finalBody: layout.finalBody,
        hideBody: !layout.showBody,
        hideReasoning: layout.hideReasoning,
        hideAssistantHead: true,
        tools: toolOrder.length ? slots : "hide",
        toolOrder,
        beforeContent: (
          <>
            {history && (
              <Suspense fallback={null}>
                <CompactWorkedHeader
                  expanded={history.open}
                  durationMs={durationMs ?? (useRecordedDuration && index < incompleteTurnStart ? history.durationMs : undefined)}
                  onToggle={history.collapsible ? () => toggleHistory(history.key) : undefined}
                />
              </Suspense>
            )}
            {layout.beforeBody.map(renderGroup)}
          </>
        )
      })
    }
    return bubbles
  }, [openHistoryKeys, durationMs, useRecordedDuration, isTailWindow, nextMessageRole, compactProjection, compactToolStates, threadId, scope, layoutMessages, openAgentFile, transcriptFilePreview, toolResults, submissionText, visibleMessageLayout.lastVisibleMessageIndex])

  return { compactProjection, compactBubbles, toolCallStates, toolResults, visibleMessageLayout, visibleIndexes }
}
