import type { Message, ToolCall } from "../types"
import type { CompactToolReadingStore } from "./compact-tool-reading"
import { getWorkerToolUiKey } from "./worker-tool-result-key"
import { getCreatedTime, getMessageEndTime } from "./message-bubble-timing"
import { hasVisibleReasoningText } from "./message-display-visibility"
import { areToolCallRenderFieldsEqual } from "./message-render-stability"
import { resolveResourcePreviewPaths } from "./resource-preview-paths"
import { isBtwThreadId } from "../../../shared/btw-chat"
import { splitBotInlineReasoning } from "../../../shared/bots/inline-reasoning"
import { NOTIFICATION_ASSISTANT_ID_PREFIX } from "../../../shared/graph-transcript-boundary"
import { stripThinkBlocksForDisplay } from "../../../shared/think-block-display"
import { normalizeGitWorkspacePathKey } from "../../../shared/workspace-path"

export type CompactCategory = "explore" | "run" | "change" | "reasoning"
export type CompactTurnOutcome = "interrupted" | "failed" | "retried"
export interface CompactSearchDismissal {
  version: number
  scope: "history" | "group"
}

/** A manual close applies only to the selected match, including passive index refreshes. */
export function compactSearchDismissalScope(
  navigationVersion: number | undefined,
  dismissal?: CompactSearchDismissal
): CompactSearchDismissal["scope"] | undefined {
  return dismissal && dismissal.version === navigationVersion ? dismissal.scope : undefined
}

export function setCompactHistoryOpen(
  current: ReadonlySet<string> | undefined,
  key: string,
  open: boolean
): ReadonlySet<string> | undefined {
  if (Boolean(current?.has(key)) === open) return current
  const next = new Set(current)
  if (open) next.add(key)
  else next.delete(key)
  return next.size ? next : undefined
}

export interface CompactItem {
  key: string
  messageIndex: number
  /** -1 refers to the message's reasoning, all other slots index the original tool_calls. */
  slot: number
  category: CompactCategory
  reasoningTiming?: CompactReasoningTiming
}
interface CompactReasoningTiming {
  startedAt: number
  endedAt?: number
}
export interface CompactGroup {
  kind: "group"
  key: string
  items: CompactItem[]
  running: boolean
  statistics: string
  representative: CompactItem
  windowsPaths?: boolean
  workspacePath?: string | null
  changeFiles?: CompactItem[][]
}
export interface CompactHistory {
  key: string
  open: boolean
  collapsible: boolean
  headMessageIndex: number
  durationMs?: number
  interrupted?: boolean
}
type OriginalSlot = { kind: "original"; slot: number }
export interface CompactMessageLayout {
  finalBody?: true
  preserveAssistantHead?: true
  /** A hidden trailing task update can own the same turn's file summary. */
  fileSummarySourceIndex?: number
  history?: CompactHistory
  showBody: boolean
  hideReasoning: boolean
  beforeBody: CompactGroup[]
  afterBody: (CompactGroup | OriginalSlot)[]
}
export interface CompactToolProjection {
  visibleMessageIndexes: number[]
  rows: Map<number, CompactMessageLayout>
  /** Values are original indexes of actually rendered owners (not virtual list offsets). */
  ownerByMessageId: Map<string, number>
  ownerByGroupKey: Map<string, number>
  groupByToolKey: Map<string, string>
  groupContentVersions: Map<number, number>
  historyByMessageId: Map<string, string>
  historyUserByKey: Map<string, string>
  workflowSites?: Map<string, { anchor: number; turnId?: string; ordinal?: number; pendingResumeRunId?: string }>
}

export interface CompactProjectionInput {
  enabled: boolean
  threadId: string
  messages: readonly Message[]
  visibleMessageIndexes: readonly number[]
  changedMessages: readonly Message[]
  structureVersion: number
  contentVersion?: number
  pendingApprovalToolCallKeys?: ReadonlySet<string>
  completedTodoKeys?: ReadonlySet<string>
  deliveredFileKeys?: ReadonlySet<string>
  revealToolCallKey?: string
  assistantReplayContent?: ReadonlyMap<string, Message["content"]>
  gapIndex?: number | null
  workspacePath?: string | null
  isLoading: boolean
  activeWorkUserMessageIds?: ReadonlySet<string>
  interrupted?: boolean
  failed?: boolean
  turnOutcomes?: ReadonlyMap<string, CompactTurnOutcome>
  openHistoryKeys?: ReadonlySet<string>
  /** The last visible reply in a partial or unsuccessful agent turn may only be progress. */
  keepLastTurnOpen?: boolean
  /** A completed agent's submitted result stays visible outside its work history. */
  finalSubmissionKey?: string
  /** Identities for groups and history headers the reader interacted with in an earlier window. */
  reading?: CompactToolReadingStore
  revealMessageId?: string | null
  /** Summary anchor IDs. True marks the original turn's end before a detached notification. */
  fileAnchors?: ReadonlyMap<string, boolean>
}

export function compactReasoningKey(messageId: string): string {
  return `${messageId}::cmb-reasoning`
}

// Only these families share an inner summary. Other calls keep their native details.
function categoryOf(name: string): CompactCategory | undefined {
  switch (name) {
    case "read_attachment_text":
    case "view_attachment_image":
    case "read_file":
    case "ls":
    case "grep":
    case "glob":
    case "web_fetch":
    case "web_search":
      return "explore"
    case "execute":
    case "code_exec":
      return "run"
    case "write_file":
    case "edit_file":
      return "change"
    default:
      return undefined
  }
}

interface ToolShape {
  key: string
  category?: CompactCategory
  attachment?: boolean
  path?: string
  workflow?: boolean
  resumeRunId?: string
}
interface MessageShape {
  body: boolean
  reasoning: boolean
  directReasoning?: string
  inlineReasoning?: string
  reasoningEnded: boolean
  workflowOrdinal?: number
  calls: ToolShape[]
  sourceCalls: Message["tool_calls"]
}

function compactFilePlatform(workspacePath?: string | null): NodeJS.Platform {
  const platform = globalThis.window?.electron?.process?.platform ?? globalThis.process?.platform ?? "linux"
  if (workspacePath && (/^[a-z]:[/\\]|^\\\\/i.test(workspacePath) ||
      (platform === "win32" && workspacePath.startsWith("//")))) return "win32"
  return platform === "win32" && workspacePath?.startsWith("/") ? "linux" : platform
}

function fileKey(call: ToolCall, workspacePath?: string | null): string | undefined {
  const value = call.args?.path ?? call.args?.file_path
  if (typeof value !== "string" || !value) return undefined
  return compactFilePathKey(value, workspacePath)
}

export function compactFilePathKey(value: string, workspacePath?: string | null, verifiedPath = false): string {
  const platform = compactFilePlatform(workspacePath)
  if (platform === "win32") {
    // A successful tool can have written two distinct files in a case-sensitive Windows directory.
    if (verifiedPath) return value.replace(/\\/g, "/")
    return resolveResourcePreviewPaths(value, workspacePath ?? null, platform).fullPath.toLowerCase()
  }

  // File arguments use native filesystem spelling. Spaces and backslashes are
  // literal POSIX filename characters, including in a relative path.
  const path = !value.startsWith("/") && workspacePath?.startsWith("/")
    ? `${workspacePath}/${value}` : value
  const root = path.startsWith("/") ? "/" : ""
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    if (part !== "..") parts.push(part)
    else if (parts.length && parts.at(-1) !== "..") parts.pop()
    else if (!root) parts.push(part)
  }
  const absoluteOrRelative = root + parts.join("/")
  return platform === "darwin" ? normalizeGitWorkspacePathKey(absoluteOrRelative) : absoluteOrRelative
}

function shapeOf(
  input: CompactProjectionInput,
  message: Message,
  earlier?: MessageShape
): MessageShape {
  const content = input.assistantReplayContent?.get(message.id) ?? message.content
  const inline =
    typeof content === "string" && isBtwThreadId(input.threadId)
      ? splitBotInlineReasoning(content)
      : undefined
  const reasoning = hasVisibleReasoningText(message.reasoning) || !!inline?.reasoning
  const visibleText = (text: string) =>
    /\S/.test(reasoning ? stripThinkBlocksForDisplay(text) : text)
  const body =
    Boolean(message.content_preview_notice) ||
    (typeof content === "string"
      ? visibleText(inline?.body ?? content)
      : Array.isArray(content) &&
        content.some(
          (block) =>
            block.type === "text" && typeof block.text === "string" && visibleText(block.text)
        ))
  const calls =
    earlier && earlier.sourceCalls === message.tool_calls
      ? earlier.calls
      : (message.tool_calls ?? []).map((call, slot) => {
          const category = categoryOf(call.name)
          const shape: ToolShape = {
            key: getWorkerToolUiKey(message.id, call.id, slot),
            category,
            path: category === "change" ? fileKey(call, input.workspacePath) : undefined
          }
          if (call.name === "read_attachment_text" || call.name === "view_attachment_image")
            shape.attachment = true
          if (call.name === "workflow") {
            shape.workflow = true
            const resume = call.args?.resumeFromRunId
            if (typeof resume === "string") shape.resumeRunId = resume.trim()
          }
          return shape
        })
  return {
    body,
    reasoning,
    directReasoning: message.reasoning,
    inlineReasoning: inline?.reasoning,
    reasoningEnded: Boolean(message.end_at),
    workflowOrdinal: calls.some(call => call.workflow) ? message.ordinal : undefined,
    calls,
    sourceCalls: message.tool_calls
  }
}

function sameShape(left: MessageShape, right: MessageShape): boolean {
  return (
    left.body === right.body &&
    left.reasoning === right.reasoning &&
    left.workflowOrdinal === right.workflowOrdinal &&
    (left.calls === right.calls ||
      (left.calls.length === right.calls.length &&
        left.calls.every((call, i) => {
          const next = right.calls[i]
          return next.key === call.key && next.category === call.category && next.path === call.path &&
            next.attachment === call.attachment && next.workflow === call.workflow && next.resumeRunId === call.resumeRunId
        })))
  )
}

const priority: Record<CompactCategory, number> = { reasoning: 0, explore: 1, run: 2, change: 3 }
function buildGroup(
  key: string,
  items: CompactItem[],
  shapes: ReadonlyMap<number, MessageShape>,
  running: boolean,
  windowsPaths: boolean,
  workspacePath?: string | null
): CompactGroup {
  let reads = 0
  let attachments = 0
  let runs = 0
  let changes = 0
  let representative = items[0]
  const files = new Map<string, CompactItem[]>()
  for (const item of items) {
    if (priority[item.category] > priority[representative.category]) representative = item
    if (item.category === "explore") {
      reads++
      if (shapes.get(item.messageIndex)?.calls[item.slot].attachment) attachments++
    }
    if (item.category === "run") runs++
    if (item.category === "change") {
      changes++
      const path = shapes.get(item.messageIndex)?.calls[item.slot].path
      if (path) {
        const calls = files.get(path)
        if (calls) calls.push(item)
        else files.set(path, [item])
      }
    }
  }
  const labels = [
    reads && `${running ? "查阅" : "已查阅"} ${attachments === reads ? `附件 ${reads} 次` : `${reads} 项`}`,
    runs && `${running ? "执行" : "已执行"} ${runs} 命令`,
    changes && `${running ? "修改" : "已修改"} ${changes} 次`
  ].filter(Boolean)
  return {
    kind: "group",
    key,
    items,
    running,
    statistics: labels.join("，") || "思考",
    representative,
    windowsPaths,
    workspacePath,
    changeFiles: !reads && !runs && files.size ? [...files.values()] : undefined
  }
}

function newLayout(): CompactMessageLayout {
  return { showBody: true, hideReasoning: true, beforeBody: [], afterBody: [] }
}

interface HistoryTimingSource {
  edge: "start" | "end"
  time: number | null
}

type ProjectionWithReasoningTail = CompactToolProjection & {
  reasoningTail?: { messageId: string; item: CompactItem }
}

function project(
  input: CompactProjectionInput,
  shapes: ReadonlyMap<number, MessageShape>,
  timingSources: Map<string, HistoryTimingSource>,
  reasoningTimings: ReadonlyMap<string, CompactReasoningTiming>,
  previous?: CompactToolProjection
): ProjectionWithReasoningTail {
  const result: ProjectionWithReasoningTail = {
    visibleMessageIndexes: [],
    rows: new Map(),
    ownerByMessageId: new Map(),
    ownerByGroupKey: new Map(),
    groupByToolKey: new Map(),
    groupContentVersions: new Map(),
    historyByMessageId: new Map(),
    historyUserByKey: new Map()
  }
  const { messages } = input
  const rememberedGroupKeyFor = input.reading?.readGroups().size ? input.reading.groupKeyFor : undefined
  const rememberedHistoryKeyFor = input.openHistoryKeys?.size ? input.reading?.historyKeyFor : undefined
  const windowsPaths = compactFilePlatform(input.workspacePath) === "win32"
  const tailStart = input.gapIndex ?? 0
  const abnormalTurn = !input.isLoading && Boolean(input.interrupted || input.failed)
  const lastUserIndex = abnormalTurn || input.keepLastTurnOpen
    ? messages.findLastIndex((message) => message.role === "user") : -1
  const lastAssistantIndex = abnormalTurn && input.interrupted
    ? input.visibleMessageIndexes.findLast((index) => messages[index].role === "assistant")
    : undefined
  let section: number[] = []
  let precedingUser: string | undefined
  let turnUser: string | undefined
  let sectionStart: Message | undefined
  let inNotification = false
  let notificationAnswered = false
  let stoppedHistory: { history: CompactHistory; textOnly?: boolean } | undefined
  let pendingGroup: CompactItem[] = []
  const usedGroupKeys = new Set<string>()
  const usedHistoryKeys = new Set<string>()
  const omitTodo = (call: ToolShape) =>
    input.completedTodoKeys?.has(call.key) && call.key !== input.revealToolCallKey &&
    !input.pendingApprovalToolCallKeys?.has(call.key)
  // A turn split by a notice gets one stopped label, on its last visible section.
  function finishStoppedText() {
    if (!stoppedHistory?.textOnly) return
    const { history } = stoppedHistory
    const layout = result.rows.get(history.headMessageIndex) ?? newLayout()
    layout.history = history
    result.rows.set(history.headMessageIndex, layout)
  }
  function startTurn(userMessage?: Message) {
    finishStoppedText()
    precedingUser = userMessage?.id
    turnUser = userMessage?.id
    sectionStart = userMessage
    inNotification = false
    notificationAnswered = false
    stoppedHistory = undefined
  }
  function placeStoppedHistory(history: CompactHistory, textOnly?: boolean) {
    if (stoppedHistory && !stoppedHistory.textOnly) {
      stoppedHistory.history.interrupted = false
    }
    stoppedHistory = { history, textOnly }
  }
  function finishGroup(open: boolean, head: number, running: boolean) {
    if (!pendingGroup.length) return
    const items = pendingGroup
    pendingGroup = []
    // Prepending a history page can change the group's first source row. Inherit at
    // most one previous group identity across a merge/split, preserving an open group.
    let key: string | undefined
    if (rememberedGroupKeyFor) {
      for (const item of items) {
        const remembered = rememberedGroupKeyFor(item.key)
        if (remembered !== undefined && !usedGroupKeys.has(remembered)) {
          key = remembered
          break
        }
      }
    }
    for (const item of items) {
      if (key !== undefined) break
      const old = previous?.groupByToolKey.get(item.key)
      if (old !== undefined && !usedGroupKeys.has(old)) {
        key = old
        break
      }
    }
    key ??= items[0].key
    while (usedGroupKeys.has(key)) key += ":split"
    usedGroupKeys.add(key)
    const first = items[0]
    const owner = open ? first.messageIndex : head
    result.ownerByGroupKey.set(key, owner)
    for (const item of items) {
      result.groupByToolKey.set(item.key, key)
      const id = messages[item.messageIndex].id
      if (!result.ownerByMessageId.has(id)) result.ownerByMessageId.set(id, owner)
    }
    if (open) {
      const group = buildGroup(key, items, shapes, running, windowsPaths, input.workspacePath)
      const layout = result.rows.get(owner)!
      if (first.slot < 0) layout.beforeBody.push(group)
      else layout.afterBody.push(group)
      const tail = items.at(-1)!
      if (running && tail.slot < 0) {
        result.reasoningTail = { messageId: messages[tail.messageIndex].id, item: tail }
      }
    }
  }

  function finishSection(isLiveTail: boolean) {
    if (!section.length) return
    const indices = section
    section = []
    const start = sectionStart
    sectionStart = undefined
    const head = indices[0]
    const tail = indices[indices.length - 1]
    const isPinned = (call: ToolShape) =>
      input.pendingApprovalToolCallKeys?.has(call.key) ||
      input.deliveredFileKeys?.has(call.key)
    let hasWork = false
    let hasOmitted = false
    let hasVisibleTools = false
    let firstBodyIndex: number | undefined
    let lastContentIndex = tail
    let lastWorkIndex = head
    for (const i of indices) {
      const shape = shapes.get(i)!
      if (shape.body) firstBodyIndex ??= i
      let hasCall = false
      for (const call of shape.calls) {
        if (omitTodo(call)) hasOmitted = true
        else {
          hasVisibleTools = true
          hasCall = true
          if (!isPinned(call)) hasWork = true
        }
      }
      if (shape.reasoning) hasWork = true
      if (hasCall || shape.reasoning || shape.body) lastContentIndex = i
      if (shape.calls.length || shape.reasoning || shape.body) lastWorkIndex = i
    }
    const live = input.isLoading && (isLiveTail ||
      (turnUser !== undefined && input.activeWorkUserMessageIds?.has(turnUser) === true))
    // System notices end work groups, but a turn can own several groups.
    const outcome = !live && turnUser ? input.turnOutcomes?.get(turnUser) : undefined
    const abnormal = outcome === "interrupted" || outcome === "failed" ||
      (abnormalTurn && head >= tailStart && head > lastUserIndex)
    const interrupted = outcome === "interrupted" || (abnormal && tail === lastAssistantIndex)
    if (!hasWork && !hasVisibleTools && firstBodyIndex !== undefined && turnUser && interrupted) {
      placeStoppedHistory({
        key: `history:${messages[firstBodyIndex].id}`,
        headMessageIndex: firstBodyIndex,
        open: true,
        collapsible: false,
        interrupted: true
      }, true)
    }
    if (!hasWork && !hasOmitted) {
      for (const i of indices) {
        if (inNotification && !hasVisibleTools && shapes.get(i)?.body) {
          result.rows.set(i, { ...newLayout(), preserveAssistantHead: true })
        }
        result.visibleMessageIndexes.push(i)
        result.ownerByMessageId.set(messages[i].id, i)
      }
      return
    }
    let historyKey = `history:${precedingUser ?? messages[head].id}`
    if (!live && (previous || rememberedHistoryKeyFor)) {
      // A partial history can gain its head and user when an earlier page loads.
      // Keep the choice attached to the shared assistant rows and respect known user boundaries.
      let previousKey: string | undefined
      for (const i of indices) {
        const id = messages[i].id
        const remembered = rememberedHistoryKeyFor?.(id)
        if (remembered && !usedHistoryKeys.has(remembered)) {
          historyKey = remembered
          previousKey = undefined
          break
        }
        if (previousKey) continue
        const oldKey = previous?.historyByMessageId.get(id)
        if (!oldKey || usedHistoryKeys.has(oldKey)) continue
        const oldUser = previous?.historyUserByKey.get(oldKey)
        if (oldUser && precedingUser && oldUser !== precedingUser) continue
        if (!rememberedHistoryKeyFor) {
          historyKey = oldKey
          break
        }
        previousKey = oldKey
      }
      historyKey = previousKey ?? historyKey
    }
    while (usedHistoryKeys.has(historyKey)) historyKey += ":split"
    const tailShape = shapes.get(lastContentIndex)!
    // Text preceding a tool call is progress. An accepted submission is itself the
    // result and keeps its original slot outside the folded steps.
    const tailIsReply = tailShape.body && !tailShape.calls.some(call => !omitTodo(call))
    const finalTextIndex = !live && tailIsReply ? lastContentIndex : undefined
    const hasPrior = input.finalSubmissionKey && tailShape.calls.at(-1)?.key === input.finalSubmissionKey
      ? lastContentIndex !== head || tailShape.reasoning || tailShape.body || tailShape.calls.length > 1
      : finalTextIndex !== undefined && (finalTextIndex !== head || shapes.get(head)!.reasoning)
    const collapsible = hasWork && !live && hasPrior && !abnormal &&
      !(input.keepLastTurnOpen && head > lastUserIndex)
    const revealed =
      input.revealMessageId && indices.some((i) =>
        messages[i].id === input.revealMessageId && (i !== finalTextIndex || !!input.revealToolCallKey))
    const open = !collapsible || !!revealed || !!input.openHistoryKeys?.has(historyKey)
    for (const i of indices) result.rows.set(i, newLayout())
    if (!live && hasWork) {
      usedHistoryKeys.add(historyKey)
      const historyUser = precedingUser ?? previous?.historyUserByKey.get(historyKey)
      if (historyUser) result.historyUserByKey.set(historyKey, historyUser)
      let durationMs: number | undefined
      // Only the segment with a resident user start has a known start time. Keep
      // detached replies and notices outside the completed segment's elapsed time.
      if (start && !abnormal) {
        const end = messages[lastWorkIndex]
        const startTime = getCreatedTime(start)
        const endTime = getMessageEndTime(end)
        timingSources.set(start.id, { edge: "start", time: startTime })
        timingSources.set(end.id, { edge: "end", time: endTime })
        if (startTime !== null && endTime !== null && endTime >= startTime) {
          durationMs = endTime - startTime
        }
      }
      const history: CompactHistory = {
        key: historyKey,
        headMessageIndex: head,
        open,
        collapsible,
        durationMs,
        interrupted
      }
      if (outcome === "interrupted") placeStoppedHistory(history)
      result.rows.get(head)!.history = history
    }
    let inHistory = true
    for (const i of indices) {
      const id = messages[i].id
      const shape = shapes.get(i)!
      const layout = result.rows.get(i)!
      if (inHistory && !live && hasWork) result.historyByMessageId.set(id, historyKey)
      if (shape.reasoning) {
        const item: CompactItem = {
          key: compactReasoningKey(id),
          messageIndex: i,
          slot: -1,
          category: "reasoning"
        }
        const timing = reasoningTimings.get(id)
        if (timing) item.reasoningTiming = timing
        pendingGroup.push(item)
      }
      if (shape.body) {
        finishGroup(!inHistory || open, head, false)
        if (i === finalTextIndex) {
          layout.finalBody = true
          inHistory = false
        }
        layout.showBody = !inHistory || open
      }
      for (const [slot, call] of shape.calls.entries()) {
        if (call.workflow) {
          ;(result.workflowSites ??= new Map()).set(call.key, {
            anchor: tailIsReply ? lastContentIndex : i,
            turnId: precedingUser ?? undefined,
            ordinal: shape.workflowOrdinal,
            pendingResumeRunId: call.resumeRunId
          })
        }
        if (omitTodo(call)) continue
        if (call.category && !input.pendingApprovalToolCallKeys?.has(call.key)) {
          pendingGroup.push({ key: call.key, messageIndex: i, slot, category: call.category })
        } else {
          finishGroup(!inHistory || open, head, false)
          if (open || !inHistory || isPinned(call) || call.key === input.finalSubmissionKey) {
            layout.afterBody.push({ kind: "original", slot })
          }
        }
      }
    }
    finishGroup(!inHistory || open, head, live && isLiveTail)
    for (const i of indices) {
      const id = messages[i].id
      const layout = result.rows.get(i)!
      if (finalTextIndex !== undefined && i > finalTextIndex && input.fileAnchors?.has(id) &&
          shapes.get(i)!.calls.some(omitTodo)) {
        result.rows.get(finalTextIndex)!.fileSummarySourceIndex = i
        result.ownerByMessageId.set(id, finalTextIndex)
        continue
      }
      const show =
        layout.history ||
        (layout.showBody && shapes.get(i)!.body) ||
        layout.beforeBody.length ||
        layout.afterBody.length ||
        (i === lastContentIndex && !live && (!hasOmitted || shapes.get(i)!.body || layout.afterBody.length)) ||
        input.fileAnchors?.has(id)
      if (show) {
        result.visibleMessageIndexes.push(i)
        result.ownerByMessageId.set(id, i)
      } else if (!result.ownerByMessageId.has(id)) {
        if (hasWork && !live) result.ownerByMessageId.set(id, head)
        else if (finalTextIndex !== undefined) result.ownerByMessageId.set(id, finalTextIndex)
      }
    }
  }

  let last = -1
  for (const i of input.visibleMessageIndexes) {
    for (let j = last + 1; j <= i; j++) {
      if (
        j === input.gapIndex ||
        (j !== i && (messages[j].role === "user" || messages[j].role === "system"))
      ) {
        finishSection(false)
        if (j === input.gapIndex) startTurn()
        else if (messages[j].role === "user") startTurn(messages[j])
        else precedingUser = undefined
      }
    }
    last = i
    const row = messages[i]
    if (row.role === "assistant") {
      const notification = row.id.startsWith(NOTIFICATION_ASSISTANT_ID_PREFIX)
      if (notification || inNotification) {
        const shape = shapes.get(i)!
        const hasVisibleCalls = shape.calls.some(call => !omitTodo(call))
        const hiddenTaskUpdate = shape.calls.length > 0 && !hasVisibleCalls && !shape.body && !shape.reasoning
        // Internal prompts are absent from the transcript. Model execution IDs
        // still identify their assistants, live and after hydration. A standalone
        // reply closes the preceding work before the next report or revision.
        if (notification !== inNotification || (notificationAnswered && !hiddenTaskUpdate)) {
          finishSection(false)
          startTurn()
          inNotification = notification
        }
        if (notification && shape.body && !hasVisibleCalls) notificationAnswered = true
      }
      section.push(i)
      if (input.fileAnchors?.get(row.id)) {
        finishSection(false)
        startTurn()
      }
    } else {
      finishSection(false)
      if (row.role === "user") startTurn(row)
      else precedingUser = undefined
      result.visibleMessageIndexes.push(i)
      result.ownerByMessageId.set(row.id, i)
    }
  }
  // Only treat the final section as the live tail when visible rows actually reach past any gap.
  finishSection(input.gapIndex == null || last >= input.gapIndex)
  finishStoppedText()
  return result
}

function sameKeys(left?: ReadonlySet<string>, right?: ReadonlySet<string>): boolean {
  if (left === right) return true
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false
  if (left) for (const key of left) if (!right?.has(key)) return false
  return true
}

function markGroupContentChanged(projection: CompactToolProjection, itemKey: string): void {
  const groupKey = projection.groupByToolKey.get(itemKey)
  const owner = groupKey === undefined ? undefined : projection.ownerByGroupKey.get(groupKey)
  if (owner === undefined) return
  const row = projection.rows.get(owner)
  const visible = row?.beforeBody.some(group => group.key === groupKey) ||
    row?.afterBody.some(block => block.kind === "group" && block.key === groupKey)
  if (!visible) return
  const versions = projection.groupContentVersions
  versions.set(owner, (versions.get(owner) ?? 0) + 1)
}

/** One renderer-local cache per mounted conversation. The disabled path also releases its cache.
 * Pure body/reasoning token frames inspect just changed source rows and reuse the group layout. */
export function createCompactToolProjector(now = () => performance.now()) {
  let previous: CompactProjectionInput | undefined
  let projection: ProjectionWithReasoningTail | undefined
  let shapesByMessage = new WeakMap<Message, MessageShape>()
  const shapes = new Map<number, MessageShape>()
  const indexesById = new Map<string, number>()
  const timingSources = new Map<string, HistoryTimingSource>()
  // Keep only timings observed while live and still represented in this message window.
  const reasoningTimings = new Map<string, CompactReasoningTiming>()
  let activeReasoningId: string | undefined
  return (input: CompactProjectionInput): CompactToolProjection | undefined => {
    if (!input.enabled) {
      if (previous) {
        previous = undefined
        projection = undefined
        shapesByMessage = new WeakMap()
        shapes.clear()
        indexesById.clear()
        timingSources.clear()
        reasoningTimings.clear()
        activeReasoningId = undefined
      }
      return undefined
    }
    const reset = !previous || previous.threadId !== input.threadId
    if (reset) {
      reasoningTimings.clear()
      activeReasoningId = undefined
    }
    const resetShapes =
      reset ||
      previous?.workspacePath !== input.workspacePath ||
      previous?.assistantReplayContent !== input.assistantReplayContent
    let rebuild =
      resetShapes ||
      previous!.structureVersion !== input.structureVersion ||
      previous!.visibleMessageIndexes !== input.visibleMessageIndexes
    if (rebuild) {
      if (previous && resetShapes) shapesByMessage = new WeakMap()
      shapes.clear()
      indexesById.clear()
      for (const i of input.visibleMessageIndexes) {
        const row = input.messages[i]
        if (row.role === "assistant") {
          // Tool results can change the transcript structure without changing resident assistant rows.
          let shape = shapesByMessage.get(row)
          if (!shape) {
            shape = shapeOf(input, row)
            shapesByMessage.set(row, shape)
          }
          shapes.set(i, shape)
          indexesById.set(row.id, i)
        }
      }
    } else if (
      previous!.contentVersion !== input.contentVersion ||
      previous!.changedMessages !== input.changedMessages
    ) {
      for (const row of input.changedMessages) {
        const timing = timingSources.get(row.id)
        if (timing && timing.time !== (
          timing.edge === "start" ? getCreatedTime(row) : getMessageEndTime(row)
        )) rebuild = true
        const index = indexesById.get(row.id)
        if (index === undefined) continue
        const earlier = shapes.get(index)!
        const next = shapeOf(input, row, earlier)
        if (!sameShape(earlier, next)) rebuild = true
        if (!rebuild && projection) {
          // A reused transcript array can change a member while the row that renders
          // the group keeps its own message and tool state, including across original slots.
          if (next.reasoning && (
            earlier.directReasoning !== next.directReasoning ||
            earlier.inlineReasoning !== next.inlineReasoning ||
            earlier.reasoningEnded !== next.reasoningEnded
          )) {
            markGroupContentChanged(projection, compactReasoningKey(row.id))
          }
          if (earlier.sourceCalls !== next.sourceCalls) {
            for (const [slot, call] of next.calls.entries()) {
              if (call.category && !areToolCallRenderFieldsEqual(earlier.sourceCalls?.[slot], next.sourceCalls?.[slot])) {
                markGroupContentChanged(projection, call.key)
              }
            }
          }
        }
        shapes.set(index, next)
        shapesByMessage.set(row, next)
      }
    }
    if (
      rebuild ||
      previous!.isLoading !== input.isLoading ||
      !sameKeys(previous!.activeWorkUserMessageIds, input.activeWorkUserMessageIds) ||
      previous!.gapIndex !== input.gapIndex ||
      previous!.openHistoryKeys !== input.openHistoryKeys ||
      previous!.keepLastTurnOpen !== input.keepLastTurnOpen ||
      previous!.finalSubmissionKey !== input.finalSubmissionKey ||
      previous!.reading !== input.reading ||
      previous!.revealMessageId !== input.revealMessageId ||
      previous!.fileAnchors !== input.fileAnchors ||
      previous!.interrupted !== input.interrupted ||
      previous!.failed !== input.failed ||
      previous!.turnOutcomes !== input.turnOutcomes ||
      !sameKeys(previous!.pendingApprovalToolCallKeys, input.pendingApprovalToolCallKeys) ||
      !sameKeys(previous!.completedTodoKeys, input.completedTodoKeys) ||
      !sameKeys(previous!.deliveredFileKeys, input.deliveredFileKeys) ||
      previous!.revealToolCallKey !== input.revealToolCallKey
    ) {
      timingSources.clear()
      if (rebuild) {
        for (const id of reasoningTimings.keys()) {
          const index = indexesById.get(id)
          if (index === undefined || !shapes.get(index)?.reasoning) reasoningTimings.delete(id)
        }
      }
      projection = project(input, shapes, timingSources, reasoningTimings, reset ? undefined : projection)
    }
    const tail = projection?.reasoningTail
    const live = tail && !shapes.get(tail.item.messageIndex)?.reasoningEnded ? tail : undefined
    if (activeReasoningId !== live?.messageId) {
      const observedAt = now()
      const earlier = activeReasoningId === undefined ? undefined : reasoningTimings.get(activeReasoningId)
      if (earlier) earlier.endedAt = observedAt
      activeReasoningId = live?.messageId
      if (live) {
        const timing = { startedAt: observedAt }
        live.item.reasoningTiming = timing
        reasoningTimings.set(live.messageId, timing)
      }
    }
    previous = input
    return projection
  }
}
