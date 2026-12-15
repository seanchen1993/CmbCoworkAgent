import type { Message } from "../types"
import { isQuietCoordinatorToolName } from "../../../shared/internal-notification-turn"
import {
  getMessageProviderOccurrence,
  getMessageProviderSourceId
} from "../../../shared/message-role-collision"
import { getWorkerToolUiKey, readToolOwnershipId, resolveToolResultOwnership } from "../../../shared/tool-result-ownership"
import {
  findReplayedToolExchangeAliases,
  getAssistantReplayContent
} from "../../../shared/tool-transcript-replay"
import { reconcileMessageDisplayOrder } from "./message-display-order"

export {
  findReplayedToolExchangeAliases as findDisplayedReplayAliases,
  preserveReplayToolBindings
} from "../../../shared/tool-transcript-replay"

export interface ChatMessageProjection {
  /**
   * The array identity is stable while only live content changes. Individual
   * live slots are replaced in place; consumers that render content must also
   * observe `contentVersion`.
   */
  messages: Message[]
  indexById: ReadonlyMap<string, number>
  changedMessages: readonly Message[]
  contentVersion: number
  structureVersion: number
}

export interface ChatLiveMessageProjectionMetadata {
  changedMessages: readonly Message[]
  contentVersion: number
  structureVersion: number
}

const noReplayAliases: ReadonlyMap<string, string> = new Map()
export const noReplayAssistantContent: ReadonlyMap<string, Message["content"]> = new Map()

function replaySourceKey(message: Message): string | undefined {
  if (message.role === "assistant" || message.role === "tool") {
    return `${message.role}:${getMessageProviderSourceId(message)}`
  }
  return undefined
}

function sameToolSlots(before: Message["tool_calls"], after: Message["tool_calls"]): boolean {
  if (before === after) return true
  const previous = Array.isArray(before) ? before : []
  const next = Array.isArray(after) ? after : []
  return previous.length === next.length && previous.every((call, index) =>
    readToolOwnershipId(call) === readToolOwnershipId(next[index]) &&
    call?.name === next[index]?.name
  )
}

/** Recheck replay proof on order, ownership or evidence changes, including live reasoning. */
export function createChatReplayAliasProjector(): (
  display: ChatMessageProjection,
  retainedTailStart?: number
) => {
  aliases: ReadonlyMap<string, string>
  assistantContent: ReadonlyMap<string, Message["content"]>
} {
  let previousMessages: readonly Message[] | undefined
  let previousStructureVersion = -1
  let previousById = new Map<string, Message>()
  let previousTailStart: number | undefined
  let repeatedSources = new Set<string>()
  let toolReplayAssistantIds = new Set<string>()
  let projection = { aliases: noReplayAliases, assistantContent: noReplayAssistantContent }

  return ({ messages, changedMessages, structureVersion }, retainedTailStart) => {
    let rebuildSources = messages !== previousMessages || structureVersion !== previousStructureVersion
    let evidenceChanged = false
    if (!rebuildSources) {
      for (const message of changedMessages) {
        const previous = previousById.get(message.id)
        if (message === previous) continue
        const source = replaySourceKey(message)
        if (!previous || message.role !== previous.role || source !== replaySourceKey(previous)) {
          rebuildSources = true
          break
        }
        previousById.set(message.id, message)
        if (!source) continue
        evidenceChanged ||= (repeatedSources.has(source) &&
          (message.role === "tool" || toolReplayAssistantIds.has(message.id))) ||
          previous.tool_call_id !== message.tool_call_id ||
          previous.historical_tool_replay_id !== message.historical_tool_replay_id ||
          previous.legacy_checkpoint_replay_of !== message.legacy_checkpoint_replay_of ||
          (message.role === "tool" && previous.name !== message.name) ||
          getMessageProviderOccurrence(previous) !== getMessageProviderOccurrence(message) ||
          !sameToolSlots(previous.tool_calls, message.tool_calls)
      }
    }
    if (rebuildSources) {
      previousMessages = messages
      previousStructureVersion = structureVersion
      previousById = new Map()
      repeatedSources = new Set()
      const sources = new Set<string>()
      for (const message of messages) {
        previousById.set(message.id, message)
        const source = replaySourceKey(message)
        if (!source) continue
        if (sources.has(source)) repeatedSources.add(source)
        sources.add(source)
      }
    }
    if (rebuildSources || evidenceChanged || previousTailStart !== retainedTailStart) {
      previousTailStart = retainedTailStart
      toolReplayAssistantIds = new Set()
      const nextAliases = retainedTailStart === undefined
        ? findReplayedToolExchangeAliases(messages, toolReplayAssistantIds)
        : new Map([
            ...findReplayedToolExchangeAliases(messages.slice(0, retainedTailStart), toolReplayAssistantIds),
            ...findReplayedToolExchangeAliases(messages.slice(retainedTailStart), toolReplayAssistantIds)
          ])
      const assistantContent = getAssistantReplayContent(nextAliases, (id) => previousById.get(id))
      const aliasesChanged = !mapsEqual(nextAliases, projection.aliases)
      if (aliasesChanged || !mapsEqual(assistantContent, projection.assistantContent)) {
        projection = { aliases: aliasesChanged ? nextAliases : projection.aliases, assistantContent }
      }
    }
    return projection
  }
}

function mapsEqual<T>(left: ReadonlyMap<string, T>, right: ReadonlyMap<string, T>): boolean {
  if (left.size !== right.size) return false
  for (const [id, value] of left) if (right.get(id) !== value) return false
  return true
}

/** A live row may have the only surviving copy of renderer-only reasoning. */
export function resolveChatReplayAliases(
  replayAliases: ReadonlyMap<string, string>,
  liveMessages: readonly Message[],
  display: ChatMessageProjection,
  liveMessageIds?: ReadonlySet<string>
): ReadonlyMap<string, string> {
  if (replayAliases.size === 0) return replayAliases
  const carriesUniqueReasoning = (id: string, canonical: string): boolean => {
    const index = display.indexById.get(id)
    const canonicalIndex = display.indexById.get(canonical)
    if (index === undefined) return false
    const reasoning = display.messages[index].reasoning
    return Boolean(reasoning &&
      (canonicalIndex === undefined || display.messages[canonicalIndex].reasoning !== reasoning))
  }
  if (liveMessageIds && replayAliases.size < liveMessages.length) {
    for (const [id, canonical] of replayAliases) {
      if (liveMessageIds.has(id) && carriesUniqueReasoning(id, canonical)) return noReplayAliases
    }
    return replayAliases
  }
  for (const live of liveMessages) {
    const canonical = replayAliases.get(live.id)
    if (canonical && carriesUniqueReasoning(live.id, canonical)) return noReplayAliases
  }
  return replayAliases
}

function liveStructureKey(messages: readonly Message[]): string {
  return messages
    .map(
      (message) =>
        `${message.id}\u0000${message.role}\u0000${message.tool_call_id ?? ""}\u0000${
          message.provider_occurrence ?? ""
        }`
    )
    .join("\u0001")
}

/**
 * `useStream().messages` may be a fresh content snapshot for every token. Its
 * length and boundary ids are enough to invalidate the cached layout for the
 * structural changes that are not already represented by `liveStructureKey`.
 * Internal live reorders are covered by that key; persisted reorders replace
 * the baseline array.
 */
function orderHintStructureKey(
  messages: ReadonlyArray<{ id?: string }> | undefined
): string {
  if (!messages?.length) return "0"
  return `${messages.length}\u0000${messages[0]?.id ?? ""}\u0000${
    messages[messages.length - 1]?.id ?? ""
  }`
}

function resolveBaselineLiveMessage(baseline: Message, live: Message): Message {
  if (baseline.role !== "assistant" || live.role !== "assistant") return baseline

  const reasoning =
    !baseline.reasoning && typeof live.reasoning === "string" && live.reasoning.trim()
      ? live.reasoning
      : undefined
  // Durable data remains authoritative when it explicitly contains an array,
  // including [] as a clear. A live non-empty value only fills a missing field.
  const toolCalls =
    !Array.isArray(baseline.tool_calls) &&
    Array.isArray(live.tool_calls) &&
    live.tool_calls.length > 0
      ? live.tool_calls
      : undefined

  if (reasoning === undefined && toolCalls === undefined) return baseline
  return {
    ...baseline,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {})
  }
}

// Skip empty or duplicated hint IDs while keeping their slots as interval boundaries.
function buildOrderHintRank(
  hints: ReadonlyArray<{ id?: string }>,
  skipIds?: ReadonlySet<string>
): Map<string | undefined, number> {
  const counts = new Map<string, number>()
  for (const row of hints) {
    if (row.id) counts.set(row.id, (counts.get(row.id) ?? 0) + 1)
  }
  const rank = new Map<string | undefined, number>()
  let index = 0
  for (const row of hints) {
    if (row.id && counts.get(row.id) === 1) {
      if (skipIds?.has(row.id)) continue
      rank.set(row.id, index)
    }
    index += 1
  }
  return rank
}

// Only move complete exchanges. Unknown snapshot rows, unloaded history and
// live-only calls are boundaries: their position cannot establish ownership.
function orderRetainedPage(
  page: Message[], rank: ReadonlyMap<string | undefined, number>
): Message[] {
  if (page.length < 2 || !page.some(row => rank.has(row.id))) return page
  const ordered = page.slice()
  const stored = resolveToolResultOwnership(page)
  const receiptTurn = new Map<Message, number>()
  function orderTurn(start: number, end: number) {
    const spans = new Map<string, { first: number; last: number }>()
    const turnPositions = new Map<Message, number>()
    for (let i = start; i < end; i++) turnPositions.set(page[i], i)
    let hintStart = start
    while (hintStart < end && !rank.has(page[hintStart].id)) hintStart++
    const pinned = new Set<Message>()
    for (let i = start; i < end; i++) {
      const row = page[i]
      for (const [slot, call] of (row.tool_calls ?? []).entries()) {
        const receipt = stored.get(getWorkerToolUiKey(row.id, call.id, slot))
        if (receipt) {
          receiptTurn.set(receipt, start)
          const receiptIndex = turnPositions.get(receipt)
          if (receiptIndex === undefined) pinned.add(row)
          // A call already settled before this snapshot cannot consume a later result.
          else if (i < hintStart && receiptIndex < hintStart) continue
        }
        const span = spans.get(call.id)
        if (span) span.last = i
        else spans.set(call.id, { first: i, last: i })
      }
      const span = row.tool_call_id && spans.get(row.tool_call_id)
      if (span) span.last = i
    }
    // Consecutive snapshot positions on this turn form one independently verifiable range.
    const positions = [...turnPositions.keys()].flatMap(row => {
      const position = rank.get(row.id)
      return position !== undefined && !pinned.has(row) && (receiptTurn.get(row) ?? start) === start
        ? [position] : []
    }).sort((a, b) => a - b)
    const rangeAt = new Map<number, number>()
    let range = -1
    for (const position of positions) {
      if (!rangeAt.has(position - 1)) range = position
      rangeAt.set(position, range)
    }
    let runStart = start
    while (runStart < end) {
      const range = rangeAt.get(rank.get(page[runStart].id) ?? -1)
      let stop = runStart + 1
      while (range !== undefined && stop < end && rangeAt.get(rank.get(page[stop].id) ?? -1) === range) stop++
      if (stop - runStart > 1) {
        const run = page.slice(runStart, stop)
        const enclosed = (id: string) => {
          const span = spans.get(id)
          return span && span.first >= runStart && span.last < stop
        }
        const complete = run.every(row => (!row.tool_call_id || enclosed(row.tool_call_id)) &&
          (row.tool_calls ?? []).every(call => enclosed(call.id)))
        if (complete) {
          const candidate = run.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
          const width = rank.get(candidate.at(-1)!.id)! - rank.get(candidate[0].id)! + 1
          const claimed = new Set(resolveToolResultOwnership(candidate).values())
          if (width === run.length && run.every(row => !receiptTurn.has(row) || claimed.has(row))) {
            for (let j = 0; j < run.length; j++) ordered[runStart + j] = candidate[j]
          }
        }
      }
      runStart = stop
    }
  }
  let turnStart = 0
  for (let i = 0; i <= page.length; i++) {
    if (i < page.length && page[i].role !== "user") continue
    if (turnStart < i) orderTurn(turnStart, i)
    turnStart = i + 1
  }
  return ordered
}

/**
 * Builds the complete display order only when message identity/order changes.
 * A content-only token frame touches the (normally tiny) live suffix and swaps
 * those slots in the existing array, avoiding a copy or traversal of the
 * persisted history.
 */
export function createChatMessageProjector(): (
  baseline: readonly Message[],
  liveMessages: readonly Message[],
  orderHintMessages: ReadonlyArray<{ id?: string }> | undefined,
  baselineContentVersion?: number,
  liveProjection?: ChatLiveMessageProjectionMetadata,
  valuesOrderRevision?: number,
  retainedTailStart?: number,
  loadedHistory?: { messages: readonly Message[]; tailStart: number }
) => ChatMessageProjection {
  let previousBaseline: readonly Message[] | null = null
  let previousBaselineContentVersion = 0
  let previousBaselineTailSnapshot: Message | undefined
  let previousLiveStructureKey = ""
  let previousLiveProjectionContentVersion = -1
  let previousLiveProjectionStructureVersion = -1
  let previousUsedLiveProjection = false
  let previousOrderHintStructureKey = ""
  let previousRawTailStart: number | undefined
  let previousRetainedTailStart: number | undefined
  let previousValuesOrderRevision = 0
  let baselineIndexById = new Map<string, number>()
  let liveIndexById = new Map<string, number>()
  let messages: Message[] = []
  let indexById = new Map<string, number>()
  let contentVersion = 0
  let structureVersion = 0

  return (
    baseline,
    liveMessages,
    orderHintMessages,
    baselineContentVersion = 0,
    liveProjection,
    valuesOrderRevision = 0,
    retainedTailStart,
    loadedHistory
  ) => {
    const usesLiveProjection = Boolean(liveProjection)
    const nextLiveStructureKey = usesLiveProjection ? "" : liveStructureKey(liveMessages)
    const nextOrderHintStructureKey = orderHintStructureKey(orderHintMessages)
    const baselineContentChanged =
      baselineContentVersion !== previousBaselineContentVersion
    const rawTailStart = retainedTailStart === undefined ? undefined : loadedHistory?.tailStart
    let structureChanged =
      rawTailStart !== previousRawTailStart ||
      retainedTailStart !== previousRetainedTailStart ||
      baseline !== previousBaseline ||
      usesLiveProjection !== previousUsedLiveProjection ||
      (liveProjection
        ? liveProjection.structureVersion !== previousLiveProjectionStructureVersion
        : nextLiveStructureKey !== previousLiveStructureKey) ||
      valuesOrderRevision !== previousValuesOrderRevision ||
      nextOrderHintStructureKey !== previousOrderHintStructureKey

    const changedMessages: Message[] = []

    if (
      !structureChanged &&
      baselineContentChanged
    ) {
      const nextTail = baseline.at(-1)
      const previousTail = previousBaselineTailSnapshot
      const displayIndex = previousTail ? indexById.get(previousTail.id) : undefined
      if (
        nextTail &&
        previousTail &&
        displayIndex !== undefined &&
        nextTail.id === previousTail.id &&
        nextTail.role === previousTail.role &&
        nextTail.tool_call_id === previousTail.tool_call_id
      ) {
        const liveIndex = liveIndexById.get(nextTail.id)
        const live = liveIndex === undefined ? undefined : liveMessages[liveIndex]
        const nextMessage = live ? resolveBaselineLiveMessage(nextTail, live) : nextTail
        messages[displayIndex] = nextMessage
        changedMessages.push(nextMessage)
        contentVersion += 1
      } else {
        structureChanged = true
      }
    }

    if (structureChanged) {
      baselineIndexById = new Map(baseline.map((message, index) => [message.id, index]))
      liveIndexById = new Map(liveMessages.map((message, index) => [message.id, index]))
      const merged = baseline.map((message) => {
        const liveIndex = liveIndexById.get(message.id)
        const live = liveIndex === undefined ? undefined : liveMessages[liveIndex]
        return live ? resolveBaselineLiveMessage(message, live) : message
      })
      for (const live of liveMessages) {
        if (!baselineIndexById.has(live.id)) merged.push(live)
      }

      if (retainedTailStart !== undefined && orderHintMessages?.length) {
        const rank = buildOrderHintRank(orderHintMessages)
        const hiddenOnPage = [new Set<string>(), new Set<string>()]
        if (loadedHistory && loadedHistory.messages.length > baseline.length) {
          for (const [index, row] of loadedHistory.messages.entries()) {
            if (baselineIndexById.has(row.id) || liveIndexById.has(row.id)) continue
            const quiet = row.role === "tool" ? isQuietCoordinatorToolName(row.name)
              : row.role === "assistant" && row.tool_calls?.length &&
                row.tool_calls.every(call => isQuietCoordinatorToolName(call.name))
            if (quiet) hiddenOnPage[loadedHistory.tailStart < 0 || index < loadedHistory.tailStart ? 0 : 1].add(row.id)
          }
        }
        // A hidden poll in this page can be skipped. Unknown or other-page hints remain boundaries.
        const [olderRank, newerRank] = hiddenOnPage.map(ids => ids.size
          ? buildOrderHintRank(orderHintMessages, ids)
          : rank)
        messages = orderRetainedPage(merged.slice(0, retainedTailStart), olderRank).concat(
          orderRetainedPage(merged.slice(retainedTailStart, baseline.length), newerRank),
          reconcileMessageDisplayOrder(merged.slice(baseline.length), orderHintMessages)
        )
      } else {
        messages = reconcileMessageDisplayOrder(merged, orderHintMessages)
      }
      previousRawTailStart = rawTailStart
      previousRetainedTailStart = retainedTailStart
      indexById = new Map(messages.map((message, index) => [message.id, index]))
      previousBaseline = baseline
      previousBaselineContentVersion = baselineContentVersion
      previousBaselineTailSnapshot = baseline.at(-1)
      previousLiveStructureKey = nextLiveStructureKey
      previousLiveProjectionContentVersion = liveProjection?.contentVersion ?? -1
      previousLiveProjectionStructureVersion = liveProjection?.structureVersion ?? -1
      previousUsedLiveProjection = usesLiveProjection
      previousOrderHintStructureKey = nextOrderHintStructureKey
      previousValuesOrderRevision = valuesOrderRevision
      contentVersion += 1
      structureVersion += 1
      return {
        messages,
        indexById,
        changedMessages: messages,
        contentVersion,
        structureVersion
      }
    }

    let contentChanged = false
    const liveMessagesToUpdate =
      liveProjection &&
      liveProjection.contentVersion !== previousLiveProjectionContentVersion
        ? liveProjection.changedMessages
        : liveProjection
          ? []
          : liveMessages
    for (const live of liveMessagesToUpdate) {
      const displayIndex = indexById.get(live.id)
      if (displayIndex === undefined) continue
      const baselineIndex = baselineIndexById.get(live.id)
      const nextMessage =
        baselineIndex === undefined
          ? live
          : resolveBaselineLiveMessage(baseline[baselineIndex], live)
      if (messages[displayIndex] === nextMessage) continue
      messages[displayIndex] = nextMessage
      changedMessages.push(nextMessage)
      contentChanged = true
    }
    if (contentChanged) contentVersion += 1
    if (baselineContentChanged) {
      previousBaselineContentVersion = baselineContentVersion
      previousBaselineTailSnapshot = baseline.at(-1)
    }

    previousLiveProjectionContentVersion = liveProjection?.contentVersion ?? -1
    previousLiveProjectionStructureVersion = liveProjection?.structureVersion ?? -1
    previousUsedLiveProjection = usesLiveProjection

    return { messages, indexById, changedMessages, contentVersion, structureVersion }
  }
}
