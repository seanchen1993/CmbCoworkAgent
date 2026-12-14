import { chatScrollInsets } from "@/lib/chat-scroll-insets"
import { hasOpenModalDialog } from "@/lib/modal-dialog"
import {
  finishThreadSearchNavigation,
  isCurrentThreadSearchNavigation,
  type DurableSearchNavigation
} from "@/lib/thread-search-navigation"
/* eslint-disable react-refresh/only-export-components -- colocated search contracts and bounded runtime primitives are tested directly */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { ChevronUp, ChevronDown, X, Search } from "lucide-react"
import { cn } from "@/lib/utils"
import { findChatSearchLocationRange, mapChatSearchDom } from "@/lib/chat-search-dom"
import { chatSearchLocationKey, type ChatSearchLocation,
  type ChatSearchReveal } from "../../../../shared/chat-search-types"
import { GOAL_USER_EVENT_MESSAGE_ID_PREFIX } from "../../../../shared/goal-events"
import {
  createChatSearchMatcher,
  type ChatSearchCorpus,
  type ChatSearchMatch
} from "@/lib/chat-search-matches"

/**
 * In-session keyword search (Ctrl/Cmd+F) for the chat transcript.
 *
 * Highlighting uses the CSS Custom Highlight API (`CSS.highlights`), which paints
 * over live DOM Ranges WITHOUT mutating the DOM. This is essential here: the
 * transcript is React-rendered markdown, so injecting <mark> wrappers would fight
 * React's reconciliation and corrupt the tree. Ranges become stale when React
 * replaces text nodes (e.g. during streaming), so the mounted active row is
 * repainted whenever `recomputeKey` changes. Match discovery itself uses the
 * complete transcript data index and is independent of the bounded DOM window.
 *
 * A data-index match split across rendered element boundaries can still be
 * navigated to, but the CSS highlight is limited to a single text node.
 */

export interface DurableChatSearchOptions {
  beforeOrdinal?: number
  beforeMessageId?: string
  limit?: number
}

export interface DurableChatSearchMatch {
  externalNavigation?: DurableSearchNavigation
  messageId: string
  ordinal: number
  role: "user" | "assistant" | "system" | "tool"
  createdAt: number
  occurrenceCount: number
  preview: string
  occurrenceOffset?: number
  locations?: ChatSearchLocation[]
}

export interface DurableChatSearchPage {
  matches: DurableChatSearchMatch[]
  beforeOrdinal: number | null
  beforeMessageId: string | null
  hasMore: boolean
  scanned?: number
  truncated?: boolean
}

export type SearchDurableMessages = (
  query: string,
  options: DurableChatSearchOptions
) => Promise<DurableChatSearchPage>

export type RevealDurableMessage = (
  match: DurableChatSearchMatch
) => Promise<string | void> | string | void

export interface ChatSearchReadingHit {
  location: ChatSearchLocation
  query: string
  range: Range
}

interface ChatSearchOverlayProps {
  compactSearch?: boolean
  readingHitRef?: RefObject<ChatSearchReadingHit | null>
  sideConversation?: boolean
  externalNavigation?: DurableSearchNavigation
  onExternalNavigationFinished?: (id: number, outcome: boolean | "cancelled") => void
  searchLocalCorpus?: (corpus: ChatSearchCorpus, query: string) => Promise<ChatSearchMatch[]>
  onRevealSearchContext?: (reveal: ChatSearchReveal | null) => void
  onCancelLocalSearch?: () => void
  validateSearchLocation?: (reveal: ChatSearchReveal, signal: AbortSignal) => Promise<boolean>
  open: boolean
  onClose: () => void
  /** Returns the scrollable viewport element to search and scroll within. */
  getViewport: () => HTMLElement | null
  /** Returns the stable-history and live-tail search indexes after the debounce. */
  getSearchCorpus: (signal?: AbortSignal) => ChatSearchCorpus | Promise<ChatSearchCorpus>
  /** Ensures a virtualized message row is mounted before highlighting it. */
  onRevealMessage: (messageId: string) => void
  /** Durable navigation validates the original ID before revealing its visible row. */
  resolveDisplayMessageId?: (messageId: string) => string
  /** Searches durable pages beyond the currently loaded renderer window. */
  searchDurableMessages?: SearchDurableMessages
  /** Loads an unloaded durable result before the overlay asks to paint it. */
  onRevealDurableMessage?: RevealDurableMessage
  onDurableRevealFinished?: (messageId: string) => void
  /** Invalidates an older durable reveal when query/open identity moves on. */
  onCancelDurableReveal?: () => void
  /** Changes whenever the rendered transcript changes, to re-run the search. */
  recomputeKey: unknown
}

export function useChatSearchShortcut(
  chatRoot: RefObject<HTMLElement | null>,
  canOpen: () => boolean,
  setOpen: (open: boolean) => void,
  focusRequired = false
): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.shiftKey || event.altKey || event.isComposing) return
      if (!((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f")) return
      const root = chatRoot.current
      if (!root || root.offsetParent === null || !canOpen()) return
      const path = event.composedPath()
      // Radix renders popovers outside their chat. Its trigger keeps the content ID in aria-controls.
      const popover = path.find(node => node instanceof HTMLElement && node.dataset.slot === "popover-content")
      const targetChat = path.find(node => node instanceof HTMLElement && node.hasAttribute("data-chat-thread-id")) ??
        (popover instanceof HTMLElement && popover.id
          ? document.querySelector(`[aria-controls="${CSS.escape(popover.id)}"]`)?.closest("[data-chat-thread-id]")
          : null)
      const targetSidePane = path.find(node =>
        node instanceof HTMLElement && node.hasAttribute("data-btw-pane"))
      if (targetChat) {
        if (targetChat !== root) return
      } else if (targetSidePane instanceof HTMLElement) {
        if (!focusRequired || !targetSidePane.contains(root)) return
      } else if (focusRequired || path.some(node =>
        node instanceof HTMLElement && node.hasAttribute("data-btw-tab-owner"))) return
      event.preventDefault()
      if (!hasOpenModalDialog()) setOpen(true)
    }
    // Capture the shortcut even when clicking the transcript moved focus to <body>.
    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [canOpen, chatRoot, focusRequired, setOpen])
}

const HIGHLIGHT_NAME = "chat-search"
const ACTIVE_HIGHLIGHT_NAME = "chat-search-active"
const SIDE_HIGHLIGHT_NAME = "side-chat-search"
const SIDE_ACTIVE_HIGHLIGHT_NAME = "side-chat-search-active"
const STYLE_ELEMENT_ID = "chat-search-highlight-style"
const SEARCH_THROTTLE_MS = 120
const SEARCH_THROTTLE_MAX_WAIT_MS = 480
const DURABLE_SEARCH_SETTLE_MS = 120
const DURABLE_SEARCH_PAGE_LIMIT = 100
const DURABLE_SEARCH_MAX_PAGES = 1_000
const SEARCH_REVEAL_MAX_FRAMES = 60
const SEARCH_REVEAL_MAX_MS = 3_000
const SEARCH_REVEAL_STABLE_MS = 120
export const CHAT_SEARCH_RESULT_LIMIT = 1_000
export const CHAT_SEARCH_HIGHLIGHT_RANGE_LIMIT = 1_000
export const CHAT_SEARCH_PREVIEW_LIMIT = 240

export interface OverlayChatSearchMatch extends ChatSearchMatch {
  durableMatch?: DurableChatSearchMatch
}

export interface DurableChatSearchProgress {
  addedMatches: readonly DurableChatSearchMatch[]
  retainedOccurrenceCount: number
  pageCount: number
  scanned: number
  hasMore: boolean
}

export interface DurableChatSearchScanResult {
  matches: DurableChatSearchMatch[]
  retainedOccurrenceCount: number
  pageCount: number
  scanned: number
  truncated: boolean
  cancelled: boolean
}

interface ScanDurableChatSearchOptions {
  query: string
  search: SearchDurableMessages
  maxOccurrences?: number
  pageLimit?: number
  maxPages?: number
  shouldContinue?: () => boolean
  getLocalCoverage?: (messageId: string) => { occurrenceCount: number; authoritative: boolean }
  yieldControl?: () => Promise<void>
  onProgress?: (progress: DurableChatSearchProgress) => void
}

export interface LeadingTrailingThrottle<T> {
  schedule(value: T): void
  cancel(): void
  flush(): void
}

/**
 * Expand a clipped user body before collecting DOM ranges. A freshly mounted bubble may not have
 * completed its overflow effect yet; in that case the data threshold plus scrollHeight requests
 * another animation frame without adding a subscription to every message row.
 */
export function prepareUserContentForSearchHighlight(row: HTMLElement): boolean {
  const content = row.querySelector<HTMLElement>(
    "[data-chat-search-user-content-collapse-threshold]"
  )
  if (content) {
    const button = row.querySelector<HTMLButtonElement>(
      "[data-chat-search-expand-user-content]"
    )
    if (button?.getAttribute("aria-expanded") === "false") {
      button.click()
      return true
    }
    if (button) return false
    const threshold = Number(content.dataset.chatSearchUserContentCollapseThreshold)
    return Number.isFinite(threshold) && content.scrollHeight > threshold + 8
  }
  return false
}

/** User clipping already has bounded DOM; Markdown must never be automatically expanded. */
export function prepareChatContentForSearchHighlight(row: HTMLElement): boolean {
  return prepareUserContentForSearchHighlight(row)
}

/** A message or paragraph can be taller than the viewport; center the actual text range. */
export function scrollChatSearchRangeIntoView(viewport: HTMLElement, range: Range): void {
  // Code blocks have a separate horizontal scrollport inside the transcript.
  for (let element = range.startContainer?.parentElement; element && element !== viewport;
    element = element.parentElement) {
    if (element.scrollWidth <= element.clientWidth || !/^(auto|scroll)$/.test(getComputedStyle(element).overflowX))
      continue
    const rect = range.getBoundingClientRect()
    const left = element.getBoundingClientRect().left + element.clientLeft
    const right = left + element.clientWidth
    if (rect.left >= left && rect.right <= right) continue
    element.scrollLeft += (rect.left + rect.right - left - right) / 2
  }
  const rect = range.getBoundingClientRect()
  if (rect.height <= 0) return
  const viewportRect = viewport.getBoundingClientRect()
  const inset = chatScrollInsets(viewport)
  const visibleHeight = Math.max(1, viewport.clientHeight - inset.top - inset.bottom)
  const target =
    viewport.scrollTop +
    rect.top -
    viewportRect.top -
    viewport.clientTop -
    inset.top -
    (visibleHeight - Math.min(rect.height, visibleHeight)) / 2
  viewport.scrollTo({
    top: Math.max(0, Math.min(target, viewport.scrollHeight - viewport.clientHeight)),
    behavior: "auto"
  })
}

export function isChatSearchRangeVisible(viewport: HTMLElement, range: Range): boolean {
  const viewportBox = viewport.getBoundingClientRect()
  let left = viewportBox.left + viewport.clientLeft
  let right = left + viewport.clientWidth
  let top = viewportBox.top + viewport.clientTop
  let bottom = top + viewport.clientHeight
  for (let element = range.startContainer.parentElement; element && element !== viewport;
    element = element.parentElement) {
    const style = getComputedStyle(element)
    const clip = /^(auto|scroll|hidden|clip)$/
    const clipHorizontal = clip.test(style.overflowX) && element.scrollWidth > element.clientWidth
    const clipVertical = clip.test(style.overflowY) && element.scrollHeight > element.clientHeight
    if (!clipHorizontal && !clipVertical) continue
    const box = element.getBoundingClientRect()
    if (clipHorizontal) {
      left = Math.max(left, box.left + element.clientLeft)
      right = Math.min(right, box.left + element.clientLeft + element.clientWidth)
    }
    if (clipVertical) {
      top = Math.max(top, box.top + element.clientTop)
      bottom = Math.min(bottom, box.top + element.clientTop + element.clientHeight)
    }
  }
  if (right <= left || bottom <= top) return false
  const rect = range.getBoundingClientRect()
  return rect.height > 0 && rect.width > 0 &&
    Math.min(rect.right, right) - Math.max(rect.left, left) >= Math.min(rect.width, right - left) - 1 &&
    Math.min(rect.bottom, bottom) - Math.max(rect.top, top) >= Math.min(rect.height, bottom - top) - 1
}

/**
 * Leading/trailing throttle with a fixed max-wait boundary. Unlike a debounce,
 * a continuously streaming transcript cannot postpone the callback forever.
 */
export function createLeadingTrailingThrottle<T>(
  callback: (value: T) => void,
  waitMs = SEARCH_THROTTLE_MS,
  maxWaitMs = SEARCH_THROTTLE_MAX_WAIT_MS
): LeadingTrailingThrottle<T> {
  let active = false
  let queued = false
  let latestValue: T | undefined
  let quietTimer: ReturnType<typeof setTimeout> | null = null
  let maxTimer: ReturnType<typeof setTimeout> | null = null

  const clearTimers = (): void => {
    if (quietTimer !== null) clearTimeout(quietTimer)
    if (maxTimer !== null) clearTimeout(maxTimer)
    quietTimer = null
    maxTimer = null
  }

  const finish = (invokeTrailing: boolean): void => {
    const value = latestValue
    const shouldInvoke = invokeTrailing && queued && value !== undefined
    clearTimers()
    active = false
    queued = false
    latestValue = undefined
    if (shouldInvoke) callback(value)
  }

  const scheduleQuietTimer = (): void => {
    if (quietTimer !== null) clearTimeout(quietTimer)
    quietTimer = setTimeout(() => finish(true), Math.max(0, waitMs))
  }

  return {
    schedule(value): void {
      latestValue = value
      if (!active) {
        active = true
        queued = false
        maxTimer = setTimeout(() => finish(true), Math.max(0, maxWaitMs))
        scheduleQuietTimer()
        callback(value)
        return
      }

      queued = true
      scheduleQuietTimer()
    },
    cancel(): void {
      clearTimers()
      active = false
      queued = false
      latestValue = undefined
    },
    flush(): void {
      finish(true)
    }
  }
}

export function boundDurableSearchPreview(
  rawPreview: string,
  limit = CHAT_SEARCH_PREVIEW_LIMIT
): string {
  const normalized = rawPreview.replace(/\s+/g, " ").trim()
  const safeLimit = Math.max(0, Math.floor(limit))
  if (normalized.length <= safeLimit) return normalized
  if (safeLimit === 0) return ""
  if (safeLimit === 1) return "…"
  return `${normalized.slice(0, safeLimit - 1)}…`
}

function defaultYieldControl(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Scan newest-to-oldest durable pages while retaining only bounded results. */
export async function scanDurableChatSearch({
  query,
  search,
  maxOccurrences = CHAT_SEARCH_RESULT_LIMIT,
  pageLimit = DURABLE_SEARCH_PAGE_LIMIT,
  maxPages = DURABLE_SEARCH_MAX_PAGES,
  shouldContinue = () => true,
  getLocalCoverage = () => ({ occurrenceCount: 0, authoritative: false }),
  yieldControl = defaultYieldControl,
  onProgress
}: ScanDurableChatSearchOptions): Promise<DurableChatSearchScanResult> {
  const retained: DurableChatSearchMatch[] = []
  const seenMessageIds = new Set<string>()
  const occurrenceLimit = Math.max(0, Math.floor(maxOccurrences))
  const boundedPageLimit = Math.max(1, Math.floor(pageLimit))
  const boundedMaxPages = Math.max(1, Math.floor(maxPages))
  let retainedOccurrenceCount = 0
  let pageCount = 0
  let scanned = 0
  let beforeOrdinal: number | undefined
  let beforeMessageId: string | undefined
  let truncated = occurrenceLimit === 0

  const result = (cancelled: boolean): DurableChatSearchScanResult => ({
    matches: retained,
    retainedOccurrenceCount,
    pageCount,
    scanned,
    truncated,
    cancelled
  })

  const normalizedQuery = query.trim()
  if (!normalizedQuery || occurrenceLimit === 0) return result(false)

  while (pageCount < boundedMaxPages) {
    if (!shouldContinue()) return result(true)
    const page = await search(normalizedQuery, {
      ...(beforeOrdinal === undefined ? {} : { beforeOrdinal }),
      ...(beforeMessageId === undefined ? {} : { beforeMessageId }),
      limit: boundedPageLimit
    })
    if (!shouldContinue()) return result(true)

    pageCount += 1
    if (page.truncated) truncated = true
    if (Number.isFinite(page.scanned)) scanned += Math.max(0, Math.floor(page.scanned ?? 0))
    const addedMatches: DurableChatSearchMatch[] = []

    for (let matchIndex = 0; matchIndex < page.matches.length; matchIndex += 1) {
      const match = page.matches[matchIndex]
      if (!match.messageId || seenMessageIds.has(match.messageId)) continue
      seenMessageIds.add(match.messageId)
      const requestedOccurrences = Math.max(1, Math.floor(match.occurrenceCount || 1))
      const localCoverage = getLocalCoverage(match.messageId)
      const localOccurrenceCount = Math.max(
        0,
        Math.floor(localCoverage.occurrenceCount || 0)
      )
      if (localCoverage.authoritative) continue
      // Disjoint local ranges are not a prefix. Never infer missing positions from their count.
      if (localOccurrenceCount > 0) continue
      const missingOccurrences = requestedOccurrences
      if (missingOccurrences === 0) continue
      const remaining = occurrenceLimit - retainedOccurrenceCount
      if (remaining <= 0) {
        truncated = true
        break
      }
      const retainedOccurrences = Math.min(missingOccurrences, remaining)
      const boundedMatch: DurableChatSearchMatch = {
        ...match,
        occurrenceCount: retainedOccurrences,
        ...(match.locations ? { locations: match.locations.slice(0, retainedOccurrences) } : {}),
        preview: boundDurableSearchPreview(match.preview)
      }
      retained.push(boundedMatch)
      addedMatches.push(boundedMatch)
      retainedOccurrenceCount += retainedOccurrences

      if (retainedOccurrences < missingOccurrences) truncated = true
      if (retainedOccurrenceCount >= occurrenceLimit) {
        if (matchIndex < page.matches.length - 1 || page.hasMore) truncated = true
        break
      }
    }

    onProgress?.({
      addedMatches,
      retainedOccurrenceCount,
      pageCount,
      scanned,
      hasMore: page.hasMore
    })

    if (retainedOccurrenceCount >= occurrenceLimit || !page.hasMore) return result(false)

    const nextOrdinal = page.beforeOrdinal
    const nextMessageId = page.beforeMessageId
    if (
      nextOrdinal === null ||
      nextMessageId === null ||
      (nextOrdinal === beforeOrdinal && nextMessageId === beforeMessageId)
    ) {
      // A malformed/non-advancing cursor must not spin the renderer forever.
      truncated = true
      return result(false)
    }
    beforeOrdinal = nextOrdinal
    beforeMessageId = nextMessageId
    await yieldControl()
  }

  truncated = true
  return result(false)
}

function searchMatchKey(match: ChatSearchMatch): string {
  return `${match.messageId}\u0000${match.location
    ? chatSearchLocationKey(match.location) : match.occurrenceIndex}`
}

export function mergeChatSearchResults(
  localMatches: readonly ChatSearchMatch[],
  durableMatches: readonly DurableChatSearchMatch[],
  limit = CHAT_SEARCH_RESULT_LIMIT
): { matches: OverlayChatSearchMatch[]; truncated: boolean } {
  const cap = Math.max(0, Math.floor(limit))
  const localIds = new Set(localMatches.map((match) => match.messageId))
  const candidates: OverlayChatSearchMatch[] = [...localMatches.slice(0, cap + 1)]
  let truncated = localMatches.length > cap
  const durableCapacity = Math.max(0, cap - Math.min(localMatches.length, cap))
  let added = 0
  const seen = new Set<string>()
  for (const durable of [...durableMatches].sort((a, b) => a.ordinal - b.ordinal ||
    a.messageId.localeCompare(b.messageId))) {
    // A resident snapshot owns its row. Never attach positions from a different projection.
    if (localIds.has(durable.messageId) || seen.has(durable.messageId)) continue
    seen.add(durable.messageId)
    const count = durable.locations?.length ?? Math.min(cap, durable.occurrenceCount)
    for (let index = 0; index < count; index += 1) {
      if (added >= durableCapacity) { truncated = true; break }
      candidates.push({ messageId: durable.messageId, sortIndex: durable.ordinal,
        occurrenceIndex: index, location: durable.locations?.[index], durableMatch: durable })
      added += 1
    }
  }
  candidates.sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0) ||
    a.messageId.localeCompare(b.messageId) || a.occurrenceIndex - b.occurrenceIndex)
  return { matches: candidates.slice(0, cap), truncated: truncated || candidates.length > cap }
}

/** Return non-overlapping match offsets without allocating beyond `limit`. */
export function collectNeedleOffsets(
  rawText: string,
  rawQuery: string,
  limit = CHAT_SEARCH_HIGHLIGHT_RANGE_LIMIT
): number[] {
  const text = rawText.toLowerCase()
  const query = rawQuery.toLowerCase()
  const boundedLimit = Math.max(0, Math.floor(limit))
  if (!query || boundedLimit === 0) return []

  const offsets: number[] = []
  let from = 0
  let index = text.indexOf(query, from)
  while (index >= 0 && offsets.length < boundedLimit) {
    offsets.push(index)
    from = index + query.length
    index = text.indexOf(query, from)
  }
  return offsets
}

// The CSS Custom Highlight API types are not in this project's TS lib yet.
type HighlightCtor = new (...ranges: Range[]) => { priority: number }
interface HighlightRegistry {
  set(name: string, highlight: object): void
  delete(name: string): void
}

function getHighlightRegistry(): HighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS
  return css?.highlights ?? null
}

function getHighlightCtor(): HighlightCtor | null {
  return (globalThis as { Highlight?: HighlightCtor }).Highlight ?? null
}

function supportsHighlightApi(): boolean {
  return getHighlightRegistry() !== null && getHighlightCtor() !== null
}

/** Inject the highlight colors once. ::highlight() can't be set via inline style. */
function ensureHighlightStyle(): void {
  if (document.getElementById(STYLE_ELEMENT_ID)) return
  const style = document.createElement("style")
  style.id = STYLE_ELEMENT_ID
  style.textContent = `
    ::highlight(${HIGHLIGHT_NAME}), ::highlight(${SIDE_HIGHLIGHT_NAME}) {
      background-color: rgba(250, 204, 21, 0.45);
      color: inherit;
    }
    ::highlight(${ACTIVE_HIGHLIGHT_NAME}), ::highlight(${SIDE_ACTIVE_HIGHLIGHT_NAME}) {
      background-color: #f97316;
      color: #ffffff;
    }
    .compact-entry [data-chat-search-context-hit],
    .compact-entry ::highlight(${ACTIVE_HIGHLIGHT_NAME}),
    .compact-entry ::highlight(${SIDE_ACTIVE_HIGHLIGHT_NAME}) {
      background-color: var(--compact-subtle);
      color: var(--background);
    }
  `
  document.head.appendChild(style)
}

/** Keep the DOM Range corpus identical to the text projection used by the data index. */
export function isSearchableChatTextNode(node: Node, row: HTMLElement): boolean {
  const value = node.nodeValue
  if (!value || !value.trim()) return false
  const parent = (node as Text).parentElement
  if (!parent) return false
  const searchArea = parent.closest<HTMLElement>("[data-chat-search-text]")
  if (!searchArea || !row.contains(searchArea)) return false
  const ignoredArea = parent.closest<HTMLElement>("[data-chat-search-ignore]")
  if (ignoredArea && ignoredArea !== searchArea && row.contains(ignoredArea)) return false
  const tag = parent.tagName
  return tag !== "SCRIPT" && tag !== "STYLE" && tag !== "NOSCRIPT"
}

/** Walk the mounted active row and collect paint ranges matching `query`. */
export function collectMatchRanges(viewport: HTMLElement, query: string): Range[] {
  return mapChatSearchDom(viewport, query).ranges.map((entry) => entry.range)
}

export function formatChatSearchStatus(
  hasQuery: boolean,
  matchCount: number,
  activeIndex: number,
  scanning: boolean,
  truncated: boolean,
  failed: boolean
): string {
  if (!hasQuery) return ""
  const countLabel = matchCount <= 0 ? "" : activeIndex < 0
    ? `${matchCount} 个结果` : `${activeIndex + 1}/${matchCount}`
  if (scanning) return countLabel ? `${countLabel} · 扫描中` : "扫描中…"
  if (failed) return countLabel ? `${countLabel} · 历史搜索失败` : "历史搜索失败"
  if (truncated) return countLabel ? `${countLabel} · 已截断` : "结果已截断"
  return countLabel || "无结果"
}

export function ChatSearchOverlay({
  compactSearch = false,
  readingHitRef,
  sideConversation,
  externalNavigation,
  onExternalNavigationFinished,
  searchLocalCorpus,
  onRevealSearchContext,
  onCancelLocalSearch,
  validateSearchLocation,
  resolveDisplayMessageId,
  open,
  onClose,
  getViewport,
  getSearchCorpus,
  onRevealMessage,
  searchDurableMessages,
  onRevealDurableMessage,
  onDurableRevealFinished,
  onCancelDurableReveal,
  recomputeKey
}: ChatSearchOverlayProps): React.JSX.Element | null {
  const highlightName = sideConversation ? SIDE_HIGHLIGHT_NAME : HIGHLIGHT_NAME
  const activeHighlightName = sideConversation ? SIDE_ACTIVE_HIGHLIGHT_NAME : ACTIVE_HIGHLIGHT_NAME
  const clearHighlights = useCallback(() => {
    if (readingHitRef) readingHitRef.current = null
    const registry = getHighlightRegistry()
    registry?.delete(highlightName)
    registry?.delete(activeHighlightName)
  }, [highlightName, activeHighlightName, readingHitRef])
  const [query, setQuery] = useState("")
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [externalLocated, setExternalLocated] = useState(false)
  const [durableScanning, setDurableScanning] = useState(false)
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [durableSearchFailed, setDurableSearchFailed] = useState(false)
  const localScanStateRef = useRef({ scanning: false, truncated: false, failed: false })
  const localRequestRef = useRef(0)
  const localCorpusAbortRef = useRef<AbortController | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const externalRef = useRef<DurableSearchNavigation | undefined>(undefined)
  const externalCallback = useRef(onExternalNavigationFinished)
  const externalMatchRef = useRef<OverlayChatSearchMatch | null>(null)
  const externalMatchValidation = useRef<AbortController | null>(null)
  const startedExternalRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    externalRef.current = externalNavigation
    externalCallback.current = onExternalNavigationFinished
  }, [externalNavigation, onExternalNavigationFinished])
  const matchesRef = useRef<OverlayChatSearchMatch[]>([])
  const localMatchesRef = useRef<ChatSearchMatch[]>([])
  const localOccurrenceCountsRef = useRef<ReadonlyMap<string, number>>(new Map())
  const localDocumentCoverageRef = useRef<ReadonlyMap<string, boolean>>(new Map())
  const durableMatchesRef = useRef<DurableChatSearchMatch[]>([])
  const durableScanStateRef = useRef({ scanning: false, truncated: false, failed: false })
  const highlightFrameRef = useRef<number | null>(null)
  const highlightGenerationRef = useRef(0)
  const pendingNavigationRef = useRef<number | null>(null)
  const validationAbortRef = useRef<AbortController | null>(null)
  const contextRevealRef = useRef<ChatSearchReveal | null>(null)
  const contextRefreshFrameRef = useRef<number | null>(null)
  const loadedReplayTargetsRef = useRef(new Map<string, string>())
  const revealCallbacksRef = useRef({
    onCancelDurableReveal,
    onRevealMessage,
    onRevealDurableMessage,
    onDurableRevealFinished,
    onRevealSearchContext,
    validateSearchLocation,
    resolveDisplayMessageId
  })
  useLayoutEffect(() => {
    // A durable page replaces the parent's visible-index map. Async continuations must use
    // the callbacks from that commit, not the map captured before hydration began.
    revealCallbacksRef.current = {
      onCancelDurableReveal,
      onRevealMessage,
      onRevealDurableMessage,
      onDurableRevealFinished,
      onRevealSearchContext,
      validateSearchLocation,
      resolveDisplayMessageId
    }
  }, [onCancelDurableReveal, onRevealMessage, onRevealDurableMessage, onDurableRevealFinished, onRevealSearchContext,
    validateSearchLocation, resolveDisplayMessageId])

  const displayIdFor = useCallback((messageId: string): string => {
    const target = loadedReplayTargetsRef.current.get(messageId) ?? messageId
    return revealCallbacksRef.current.resolveDisplayMessageId?.(target) ?? target
  }, [])

  const searchGenerationRef = useRef(0)
  const searchMatcherRef = useRef(createChatSearchMatcher(CHAT_SEARCH_RESULT_LIMIT + 1))
  const autoRevealedQueryRef = useRef("")
  const durableRevealIdentityRef = useRef({ query: "", compactSearch })
  const selectionBeforeModeChangeRef = useRef<{
    key: string
    index: number
    keepBodyExcerpt: boolean
  } | null>(null)
  const getSearchCorpusRef = useRef(getSearchCorpus)
  const searchLocalCorpusRef = useRef(searchLocalCorpus)
  const localSearchThrottleRef = useRef<
    LeadingTrailingThrottle<{ generation: number; query: string }> | null
  >(null)
  const publishMatchesRef = useRef<
    (rawQuery: string, repaint: boolean, allowAutoReveal: boolean) => void
  >(() => undefined)
  // Mirror of activeIndex so navigation can compute the next index without a
  // setState updater — keeps updaters pure (no side effects) for StrictMode /
  // concurrent rendering, where an impure updater would run twice.
  const activeIndexRef = useRef(0)
  const apiSupported = useMemo(() => supportsHighlightApi(), [])

  useEffect(() => {
    if (!open) return
    const viewport = getViewport()
    if (!viewport) return
    const cancelNavigationFromInput = (): void => {
      if (pendingNavigationRef.current === null) return
      highlightGenerationRef.current += 1
      pendingNavigationRef.current = null
      validationAbortRef.current?.abort()
      if (highlightFrameRef.current !== null) {
        cancelAnimationFrame(highlightFrameRef.current)
        highlightFrameRef.current = null
      }
      revealCallbacksRef.current.onCancelDurableReveal?.()
      if (externalRef.current) {
        externalMatchRef.current = null
        finishThreadSearchNavigation(externalRef.current.id)
      }
    }
    viewport.addEventListener("wheel", cancelNavigationFromInput, { passive: true })
    viewport.addEventListener("touchstart", cancelNavigationFromInput, { passive: true })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
        cancelNavigationFromInput()
      }
    }
    viewport.addEventListener("keydown", onKeyDown)
    viewport.addEventListener("pointerdown", cancelNavigationFromInput, { passive: true })
    return () => {
      viewport.removeEventListener("wheel", cancelNavigationFromInput)
      viewport.removeEventListener("touchstart", cancelNavigationFromInput)
      viewport.removeEventListener("keydown", onKeyDown)
      viewport.removeEventListener("pointerdown", cancelNavigationFromInput)
    }
  }, [getViewport, open])

  const setActive = useCallback((next: number): void => {
    activeIndexRef.current = next
    setActiveIndex(next)
  }, [])

  // Paint matches within the mounted active row. The global match count comes
  // from the data index, so transcript virtualization never hides results.
  const applyHighlights = useCallback((
    ranges: Range[],
    active: number,
    location: ChatSearchLocation | undefined,
    query: string
  ): void => {
    const registry = getHighlightRegistry()
    const HighlightImpl = getHighlightCtor()
    if (!registry || !HighlightImpl) return

    if (ranges.length === 0) {
      clearHighlights()
      return
    }

    ensureHighlightStyle()
    registry.set(highlightName, new HighlightImpl(...ranges))

    const activeRange = ranges[active]
    if (readingHitRef) {
      readingHitRef.current = location?.kind === "body" && activeRange && (
        compactSearch || activeRange.startContainer.parentElement?.closest("[data-chat-search-context-key]")
      )
        ? { location, query, range: activeRange } : null
    }
    if (activeRange) {
      const activeHighlight = new HighlightImpl(activeRange)
      // Paint the active match on top of the base highlight.
      activeHighlight.priority = 1
      registry.set(activeHighlightName, activeHighlight)
    } else {
      registry.delete(activeHighlightName)
    }
  }, [highlightName, activeHighlightName, clearHighlights, compactSearch, readingHitRef])

  const revealAndHighlight = useCallback(
    (match: OverlayChatSearchMatch, rawQuery: string, scroll: boolean): void => {
      let messageId = match.messageId
      const findRow = (): { viewport: HTMLElement; row: HTMLElement } | null => {
        const viewport = getViewport()
        const displayId = displayIdFor(messageId)
        // A grouped tool may render in a different message's row. Prefer the
        // exact, revealed slot when its source message also has a body row.
        const compactRow = compactSearch && match.location?.kind === "summary" && viewport
          ? Array.from(viewport.querySelectorAll<HTMLElement>("[data-compact-search-hit]"))
              .find(candidate => candidate.dataset.compactSourceMessageId === displayId)
          : undefined
        const row = compactRow ?? (viewport
          ? Array.from(viewport.querySelectorAll<HTMLElement>("[data-chat-message-id]")).find(
              (candidate) => candidate.dataset.chatMessageId === displayId
            )
          : undefined)
        return viewport && row ? { viewport, row } : null
      }
      if (!scroll) {
        // Token refreshes only repaint a mounted row. They must neither cancel a pending
        // navigation nor mount an offscreen result and pull a detached reader back to it.
        if (pendingNavigationRef.current !== null) return
        const mounted = findRow()
        const range =
          mounted && match.location
            ? findChatSearchLocationRange(mounted.row, match.location, rawQuery)
            : null
        const ranges = match.location
          ? range
            ? [range]
            : []
          : mounted
            ? collectMatchRanges(mounted.row, rawQuery.trim())
            : []
        applyHighlights(ranges, match.location ? 0 : match.occurrenceIndex, match.location, rawQuery)
        return
      }
      const generation = highlightGenerationRef.current + 1
      const searchGeneration = searchGenerationRef.current
      const request = match.durableMatch?.externalNavigation
      if (readingHitRef) readingHitRef.current = null
      highlightGenerationRef.current = generation
      pendingNavigationRef.current = generation
      validationAbortRef.current?.abort()
      const validation = new AbortController()
      validationAbortRef.current = validation
      revealCallbacksRef.current.onRevealSearchContext?.(null)
      contextRevealRef.current = null
      if (highlightFrameRef.current !== null) {
        cancelAnimationFrame(highlightFrameRef.current)
        highlightFrameRef.current = null
      }

      const finish = (success = false): void => {
        if (!success) clearHighlights()
        if (match.durableMatch) revealCallbacksRef.current.onDurableRevealFinished?.(messageId)
        if (request) {
          if (match.durableMatch) match.durableMatch.externalNavigation = undefined
          if (!success) externalMatchRef.current = null
          setExternalLocated(success)
          externalCallback.current?.(request.id, success)
        }
        if (pendingNavigationRef.current === generation) pendingNavigationRef.current = null
        highlightFrameRef.current = null
      }
      const isCurrent = (): boolean => {
        if (
          highlightGenerationRef.current !== generation ||
          searchGenerationRef.current !== searchGeneration
        ) return false
        if (!request || isCurrentThreadSearchNavigation(request.id)) return true
        validation.abort()
        finish()
        return false
      }
      let stableSince: number | null = null
      let revealStarted: number | null = null
      let previousRow: HTMLElement | null = null
      let previousSeekTop = -1
      let previousSeekHeight = -1
      let contextRequested = false
      let cachedRange: Range | null = null
      const tryHighlight = (attempt: number): void => {
        if (!isCurrent()) return
        const now = performance.now()
        revealStarted ??= now
        const timedOut = now - revealStarted >= SEARCH_REVEAL_MAX_MS ||
          (!match.durableMatch && attempt >= SEARCH_REVEAL_MAX_FRAMES)
        const mounted = findRow()
        if (!mounted) {
          stableSince = null
          previousRow = null
          cachedRange = null
          clearHighlights()
          if (timedOut) {
            finish()
            return
          }
          const viewport = getViewport()
          if (viewport && (viewport.scrollTop !== previousSeekTop || viewport.scrollHeight !== previousSeekHeight)) {
            previousSeekTop = viewport.scrollTop
            previousSeekHeight = viewport.scrollHeight
            revealCallbacksRef.current.onRevealMessage(messageId)
          }
          highlightFrameRef.current = requestAnimationFrame(() => tryHighlight(attempt + 1))
          return
        }

        const { viewport, row } = mounted
        if (!match.location && row.querySelector("[data-chat-search-expand-markdown]")) {
          // A legacy count-only reply cannot identify a position across folded gaps.
          clearHighlights()
          finish()
          return
        }
        if (prepareChatContentForSearchHighlight(row)) {
          stableSince = null
          if (timedOut) {
            finish()
            return
          }
          highlightFrameRef.current = requestAnimationFrame(() => tryHighlight(attempt + 1))
          return
        }

        if (
          cachedRange &&
          (!row.contains(cachedRange.startContainer) || !row.contains(cachedRange.endContainer) ||
            !cachedRange.toString().toLowerCase().includes(rawQuery.trim().toLowerCase()))
        )
          cachedRange = null
        const locationRange = match.location
          ? (cachedRange ?? findChatSearchLocationRange(row, match.location, rawQuery))
          : null
        if (match.location && !locationRange && !contextRequested) {
          if (attempt === 0 && compactSearch && match.location.kind === "body") {
            // The history header is already mounted, but its newly expanded prose may not be.
            highlightFrameRef.current = requestAnimationFrame(() => tryHighlight(attempt + 1))
            return
          }
          contextRequested = true
          const reveal = { messageId: displayIdFor(messageId), location: match.location, navigationVersion: generation }
          contextRevealRef.current = reveal
          revealCallbacksRef.current.onRevealSearchContext?.(reveal)
          highlightFrameRef.current = requestAnimationFrame(() => tryHighlight(attempt + 1))
          return
        }
        const ranges = match.location
          ? locationRange
            ? [locationRange]
            : []
          : collectMatchRanges(row, rawQuery.trim())
        const activeOccurrence = match.location ? 0 : match.occurrenceIndex
        const activeRange = ranges[activeOccurrence]
        cachedRange = activeRange ?? null
        let visible = false
        if (activeRange) {
          const wasVisible = isChatSearchRangeVisible(viewport, activeRange)
          if (previousRow !== row || !wasVisible) {
            scrollChatSearchRangeIntoView(viewport, activeRange)
          }
          // A new or unmounted row starts a new sample. Layout changes outside
          // the hit are harmless as long as its connected Range remains visible.
          visible = row.isConnected && isChatSearchRangeVisible(viewport, activeRange)
          if (!visible) stableSince = null
          else if (previousRow !== row || !wasVisible || stableSince === null) stableSince = now
          previousRow = row
          previousSeekTop = -1
          previousSeekHeight = -1
        } else {
          stableSince = null
          previousRow = null
        }
        const settled = stableSince !== null && now - stableSince >= SEARCH_REVEAL_STABLE_MS
        if (settled || timedOut) {
          if (settled && visible && apiSupported) applyHighlights(ranges, activeOccurrence, match.location, rawQuery)
          finish(settled && visible && apiSupported)
        } else {
          highlightFrameRef.current = requestAnimationFrame(() => tryHighlight(attempt + 1))
        }
      }

      const highlightValidatedRow = (): void => {
        if (compactSearch && match.location) {
          // The original tool row may be folded out of the virtual list. Supply its slot
          // before seeking so the parent can open the history and reveal the correct group.
          const reveal = {
            messageId: displayIdFor(messageId),
            location: match.location,
            navigationVersion: generation,
            expandHistoryOnly: match.location.kind === "body"
          }
          contextRevealRef.current = reveal
          revealCallbacksRef.current.onRevealSearchContext?.(reveal)
          contextRequested = !reveal.expandHistoryOnly
        }
        tryHighlight(0)
      }

      const revealMountedRow = (): void => {
        if (!isCurrent()) return
        revealCallbacksRef.current.onRevealMessage(messageId)
        const validate = revealCallbacksRef.current.validateSearchLocation
        if (match.location && validate) {
          void validate({ messageId: displayIdFor(messageId), location: match.location }, validation.signal)
            .then((valid) => {
              if (!isCurrent() || validation.signal.aborted) return
              if (valid) highlightValidatedRow()
              else {
                clearHighlights()
                finish()
              }
            })
            .catch(() => {
              if (isCurrent()) {
                clearHighlights()
                finish()
              }
            })
        } else highlightValidatedRow()
      }

      const revealDurable = revealCallbacksRef.current.onRevealDurableMessage
      if (match.durableMatch && !revealDurable) {
        // The bounded preview is still useful when the caller deliberately avoids hydrating a
        // non-contiguous history page. Do not spend 60 animation frames polling for a row that
        // cannot be mounted in this mode.
        clearHighlights()
        finish()
        return
      }
      if (match.durableMatch && revealDurable) {
        void Promise.resolve()
          .then(() => isCurrent() && revealDurable(match.durableMatch as DurableChatSearchMatch))
          .then((canonical) => {
            if (!isCurrent()) return
            if (typeof canonical === "string") {
              messageId = canonical
              if (canonical !== match.messageId) loadedReplayTargetsRef.current.set(match.messageId, canonical)
              if (request && externalMatchRef.current?.messageId === match.messageId)
                externalMatchRef.current = { ...externalMatchRef.current, messageId }
            }
            revealMountedRow()
          })
          .catch(() => {
            if (isCurrent()) {
              clearHighlights()
              finish()
            }
          })
        return
      }
      revealMountedRow()
    },
    [apiSupported, applyHighlights, clearHighlights, compactSearch, displayIdFor, getViewport, readingHitRef]
  )

  const publishMatches = useCallback(
    (rawQuery: string, repaint: boolean, allowAutoReveal: boolean): void => {
      const previousMatch = matchesRef.current[activeIndexRef.current]
      const savedSelection = selectionBeforeModeChangeRef.current
      const previousKey = savedSelection?.key ?? (previousMatch ? searchMatchKey(previousMatch) : "")
      const merged = mergeChatSearchResults(
        localMatchesRef.current,
        durableMatchesRef.current.filter(
          (match) => !localDocumentCoverageRef.current.get(displayIdFor(match.messageId))
        )
      )
      let explicitMatch = externalMatchRef.current
      const explicitKey = explicitMatch ? searchMatchKey(explicitMatch) : ""
      const explicitIndex = explicitKey
        ? merged.matches.findIndex((match) => searchMatchKey(match) === explicitKey)
        : -1
      if (!explicitMatch) setExternalLocated(false)
      if (
        explicitMatch && explicitIndex < 0 && !externalRef.current &&
        localDocumentCoverageRef.current.get(explicitMatch.messageId)
      ) {
        const clearExternalMatch = () => {
          externalMatchRef.current = null
          setExternalLocated(false)
          if (!compactSearch || pendingNavigationRef.current !== null) {
            contextRevealRef.current = null
            revealCallbacksRef.current.onRevealSearchContext?.(null)
          }
          clearHighlights()
        }
        const wasCapped = localMatchesRef.current.length > CHAT_SEARCH_RESULT_LIMIT ||
          localScanStateRef.current.truncated || merged.truncated
        const location = explicitMatch.location
        const validate = revealCallbacksRef.current.validateSearchLocation
        if (wasCapped) {
          if (repaint && location && validate) {
            externalMatchValidation.current?.abort()
            const controller = new AbortController()
            externalMatchValidation.current = controller
            const pinned = explicitMatch
            void validate({ messageId: displayIdFor(pinned.messageId), location }, controller.signal)
              .then((valid) => {
                if (controller.signal.aborted || externalMatchRef.current !== pinned || externalRef.current) return
                if (!valid) {
                  clearExternalMatch()
                  publishMatchesRef.current(rawQuery, false, false)
                }
              })
              .catch(() => {})
          }
        } else {
          explicitMatch = null
          clearExternalMatch()
        }
      }
      matchesRef.current = merged.matches

      let nextIndex = explicitMatch ? explicitIndex : 0
      if (previousKey && !explicitMatch) {
        const retainedIndex = merged.matches.findIndex((match) => searchMatchKey(match) === previousKey)
        nextIndex =
          retainedIndex >= 0
            ? retainedIndex
            : Math.min(savedSelection?.index ?? activeIndexRef.current, Math.max(0, merged.matches.length - 1))
      }
      setMatchCount(merged.matches.length)
      setActive(nextIndex)

      const scanState = durableScanStateRef.current
      const localState = localScanStateRef.current
      const scanning = scanState.scanning || localState.scanning
      if (!scanning) selectionBeforeModeChangeRef.current = null
      setDurableScanning(scanning)
      setSearchTruncated(merged.truncated || scanState.truncated || localState.truncated)
      setDurableSearchFailed(scanState.failed || localState.failed)

      const activeMatch = merged.matches[nextIndex] ?? explicitMatch
      const retainedSelection = activeMatch && savedSelection &&
        searchMatchKey(activeMatch) === savedSelection.key
      const keepBodyExcerpt = savedSelection?.keepBodyExcerpt && retainedSelection
      if (savedSelection?.keepBodyExcerpt && !keepBodyExcerpt) {
        // An empty intermediate page should not remove a mounted folded-answer excerpt.
        if (scanning) return
        contextRevealRef.current = null
        revealCallbacksRef.current.onRevealSearchContext?.(null)
      }
      const previousContext = contextRevealRef.current
      const activeDisplayId = activeMatch ? displayIdFor(activeMatch.messageId) : ""
      if (
        compactSearch && previousContext && pendingNavigationRef.current === null &&
        (!activeMatch || previousContext.messageId !== activeDisplayId ||
          previousContext.location.kind !== activeMatch.location?.kind ||
          previousContext.location.blockIndex !== activeMatch.location?.blockIndex ||
          previousContext.location.segmentOccurrence !== activeMatch.location?.segmentOccurrence)
      ) {
        // Updating the search index must not move the reader or collapse the work they opened.
        if (!previousContext.expandHistoryOnly) {
          const reveal = { ...previousContext, expandHistoryOnly: true }
          contextRevealRef.current = reveal
          revealCallbacksRef.current.onRevealSearchContext?.(reveal)
        }
        clearHighlights()
        return
      }
      if (!activeMatch) {
        contextRevealRef.current = null
        revealCallbacksRef.current.onRevealSearchContext?.(null)
        clearHighlights()
        return
      }
      const location = activeMatch.location
      const restoreSelectedContext = compactSearch && retainedSelection && !scanning &&
        !externalRef.current && !activeMatch.durableMatch
      if (location && pendingNavigationRef.current === null && (
        restoreSelectedContext || (repaint && previousContext && (
          previousContext.messageId !== activeDisplayId ||
          (previousContext.expandHistoryOnly && location.kind !== "body") ||
          chatSearchLocationKey(previousContext.location) !== chatSearchLocationKey(location)
        ))
      )) {
        const reveal = {
          ...previousContext, messageId: activeDisplayId, location,
          expandHistoryOnly: location.kind === "body" && !keepBodyExcerpt &&
            (restoreSelectedContext || previousContext?.expandHistoryOnly)
        }
        contextRevealRef.current = reveal
        revealCallbacksRef.current.onRevealSearchContext?.(reveal)
        if (contextRefreshFrameRef.current !== null)
          cancelAnimationFrame(contextRefreshFrameRef.current)
        const generation = searchGenerationRef.current
        contextRefreshFrameRef.current = requestAnimationFrame(() => {
          contextRefreshFrameRef.current = null
          if (searchGenerationRef.current === generation)
            revealAndHighlight(activeMatch, rawQuery, false)
        })
      }

      const normalizedQuery = rawQuery.trim().toLowerCase()
      if (externalRef.current) return
      if (allowAutoReveal && autoRevealedQueryRef.current !== normalizedQuery) {
        autoRevealedQueryRef.current = normalizedQuery
        revealAndHighlight(activeMatch, rawQuery, true)
      } else if ((repaint && !activeMatch.durableMatch) || (savedSelection && !scanning)) {
        revealAndHighlight(activeMatch, rawQuery, false)
      }
    },
    [clearHighlights, compactSearch, displayIdFor, revealAndHighlight, setActive]
  )

  useEffect(() => {
    getSearchCorpusRef.current = getSearchCorpus
    searchLocalCorpusRef.current = searchLocalCorpus
    publishMatchesRef.current = publishMatches
  }, [getSearchCorpus, publishMatches, searchLocalCorpus])

  useEffect(() => {
    const throttle = createLeadingTrailingThrottle<{ generation: number; query: string }>(
      (task) => {
        const request = ++localRequestRef.current
        localCorpusAbortRef.current?.abort()
        const controller = new AbortController()
        localCorpusAbortRef.current = controller
        void (async () => {
          if (searchGenerationRef.current !== task.generation) return
          localScanStateRef.current = { scanning: true, truncated: false, failed: false }
          publishMatchesRef.current(task.query, false, false)
          const corpus = await getSearchCorpusRef.current(controller.signal)
          if (
            searchGenerationRef.current !== task.generation ||
            localRequestRef.current !== request
          )
            return
          const matches = searchLocalCorpusRef.current
            ? await searchLocalCorpusRef.current(corpus, task.query)
            : searchMatcherRef.current(corpus, task.query)
          if (
            searchGenerationRef.current !== task.generation ||
            localRequestRef.current !== request
          )
            return
          // Keep one sentinel past the cap so the UI can report truncation.
          localMatchesRef.current = matches.slice(0, CHAT_SEARCH_RESULT_LIMIT + 1)
          const occurrenceCounts = new Map<string, number>()
          for (const match of localMatchesRef.current) {
            occurrenceCounts.set(match.messageId, (occurrenceCounts.get(match.messageId) ?? 0) + 1)
          }
          localOccurrenceCountsRef.current = occurrenceCounts
          const coverage = new Map<string, boolean>()
          for (const document of corpus.stableDocuments) {
            coverage.set(
              document.messageId,
              Boolean(document.durableAuthoritative) || !document.truncated
            )
          }
          for (const document of corpus.dynamicDocuments) {
            coverage.set(
              document.messageId,
              Boolean(document.durableAuthoritative) || !document.truncated
            )
          }
          localDocumentCoverageRef.current = coverage
          localScanStateRef.current = {
            scanning: false,
            failed: false,
            truncated:
              Boolean(corpus.truncated) ||
              [...corpus.stableDocuments, ...corpus.dynamicDocuments].some((doc) => doc.truncated)
          }
          publishMatchesRef.current(task.query, true, true)
        })().catch((error: unknown) => {
          if (
            searchGenerationRef.current !== task.generation ||
            localRequestRef.current !== request
          )
            return
          console.warn("[ChatSearch] Local index request failed", error)
          localScanStateRef.current = { scanning: false, truncated: true, failed: true }
          publishMatchesRef.current(task.query, false, false)
        })
      }
    )
    localSearchThrottleRef.current = throttle
    return () => {
      throttle.cancel()
      localSearchThrottleRef.current = null
    }
  }, [])

  const normalizedQuery = query.trim()

  // Query/open identity owns the durable scan generation. Streaming content
  // updates do not restart the database scan; they only schedule local work.
  useEffect(() => {
    const nextRevealIdentity = open && normalizedQuery ? normalizedQuery : ""
    const previousRevealIdentity = durableRevealIdentityRef.current
    const presentationChanged = previousRevealIdentity.compactSearch !== compactSearch
    const sameQueryModeChange = Boolean(nextRevealIdentity) && presentationChanged &&
      previousRevealIdentity.query === nextRevealIdentity
    const interruptedNavigation = presentationChanged && pendingNavigationRef.current !== null
    if (previousRevealIdentity.query !== nextRevealIdentity || interruptedNavigation) {
      revealCallbacksRef.current.onCancelDurableReveal?.()
    }
    const external = externalRef.current
    if (interruptedNavigation && external && external.id === startedExternalRef.current) {
      // Global history navigation uses a single-use ticket. Keep the local query open.
      externalCallback.current?.(external.id, "cancelled")
    }
    if (sameQueryModeChange) {
      // Hold the selection through empty and partial results from the two new scans.
      autoRevealedQueryRef.current = normalizedQuery.toLowerCase()
      const match = matchesRef.current[activeIndexRef.current]
      const savedSelection = selectionBeforeModeChangeRef.current
      if (interruptedNavigation) {
        selectionBeforeModeChangeRef.current = null
      } else if (savedSelection) {
        if (readingHitRef?.current === null) savedSelection.keepBodyExcerpt = false
      } else if (match) {
        const context = contextRevealRef.current
        const keepBodyExcerpt = match.location?.kind === "body" &&
          (!readingHitRef || readingHitRef.current !== null) &&
          context?.messageId === displayIdFor(match.messageId) && !context.expandHistoryOnly &&
          chatSearchLocationKey(context.location) === chatSearchLocationKey(match.location)
        selectionBeforeModeChangeRef.current = {
          key: searchMatchKey(match), index: activeIndexRef.current, keepBodyExcerpt
        }
      }
    } else {
      autoRevealedQueryRef.current = ""
      selectionBeforeModeChangeRef.current = null
    }
    durableRevealIdentityRef.current = { query: nextRevealIdentity, compactSearch }

    const generation = searchGenerationRef.current + 1
    onCancelLocalSearch?.()
    searchGenerationRef.current = generation
    localRequestRef.current += 1
    localCorpusAbortRef.current?.abort()
    validationAbortRef.current?.abort()
    if (!selectionBeforeModeChangeRef.current?.keepBodyExcerpt) {
      contextRevealRef.current = null
      revealCallbacksRef.current.onRevealSearchContext?.(null)
    }
    if (contextRefreshFrameRef.current !== null) cancelAnimationFrame(contextRefreshFrameRef.current)
    localScanStateRef.current = { scanning: sameQueryModeChange, truncated: false, failed: false }
    localSearchThrottleRef.current?.cancel()
    highlightGenerationRef.current += 1
    pendingNavigationRef.current = null
    externalMatchRef.current = null
    externalMatchValidation.current?.abort()
    loadedReplayTargetsRef.current.clear()
    localMatchesRef.current = []
    localOccurrenceCountsRef.current = new Map()
    localDocumentCoverageRef.current = new Map()
    durableMatchesRef.current = []
    durableScanStateRef.current = {
      scanning: sameQueryModeChange && Boolean(searchDurableMessages), truncated: false, failed: false
    }
    searchMatcherRef.current = createChatSearchMatcher(CHAT_SEARCH_RESULT_LIMIT + 1)
    publishMatchesRef.current(normalizedQuery, false, false)

    if (!open || !normalizedQuery || !searchDurableMessages) {
      if (!normalizedQuery) clearHighlights()
      return
    }

    let active = true
    const timer = window.setTimeout(() => {
      if (!active || searchGenerationRef.current !== generation) return
      durableScanStateRef.current = { scanning: true, truncated: false, failed: false }
      publishMatchesRef.current(normalizedQuery, false, false)

      void scanDurableChatSearch({
        query: normalizedQuery,
        search: searchDurableMessages,
        maxOccurrences: Math.max(
          0,
          CHAT_SEARCH_RESULT_LIMIT -
            Math.min(localMatchesRef.current.length, CHAT_SEARCH_RESULT_LIMIT)
        ),
        shouldContinue: () => active && searchGenerationRef.current === generation,
        getLocalCoverage: (messageId) => ({
          occurrenceCount: localOccurrenceCountsRef.current.get(displayIdFor(messageId)) ?? 0,
          authoritative: localDocumentCoverageRef.current.get(displayIdFor(messageId)) ?? false
        }),
        onProgress: ({ addedMatches }) => {
          if (!active || searchGenerationRef.current !== generation) return
          if (addedMatches.length === 0) return
          durableMatchesRef.current.push(...addedMatches)
          publishMatchesRef.current(normalizedQuery, false, true)
        }
      })
        .then((result) => {
          if (!active || result.cancelled || searchGenerationRef.current !== generation) return
          durableMatchesRef.current = result.matches
          durableScanStateRef.current = {
            scanning: false,
            truncated: result.truncated,
            failed: false
          }
          publishMatchesRef.current(normalizedQuery, false, true)
        })
        .catch((error: unknown) => {
          if (!active || searchGenerationRef.current !== generation) return
          console.warn("[ChatSearch] Durable history request failed", error)
          durableScanStateRef.current = { scanning: false, truncated: false, failed: true }
          publishMatchesRef.current(normalizedQuery, false, false)
        })
    }, DURABLE_SEARCH_SETTLE_MS)

    return () => {
      active = false
      window.clearTimeout(timer)
      externalMatchValidation.current?.abort()
    }
  }, [clearHighlights, compactSearch, displayIdFor, normalizedQuery, onCancelLocalSearch,
    open, readingHitRef, searchDurableMessages])

  // Leading/trailing max-wait throttling guarantees progress during an
  // uninterrupted token stream while still coalescing the hot path.
  useEffect(() => {
    if (!open || !normalizedQuery) return
    localSearchThrottleRef.current?.schedule({
      generation: searchGenerationRef.current,
      query: normalizedQuery
    })
  }, [compactSearch, normalizedQuery, open, recomputeKey])

  useEffect(() => {
    if (!externalNavigation || !open) return
    const frame = requestAnimationFrame(() => {
      if (externalRef.current?.id !== externalNavigation.id) return
      setQuery(externalNavigation.query)
      inputRef.current?.focus()
      inputRef.current?.select()
      if (normalizedQuery !== externalNavigation.query.trim() ||
          startedExternalRef.current === externalNavigation.id) return
      startedExternalRef.current = externalNavigation.id
      selectionBeforeModeChangeRef.current = null
      const target = externalNavigation.target
      const messageId = target.kind === "durableMessage" ? target.messageId
        : `${GOAL_USER_EVENT_MESSAGE_ID_PREFIX}${target.eventId}`
      const ordinal = target.ordinalHint ?? 0
      const durableMatch: DurableChatSearchMatch = { messageId, ordinal,
        role: "assistant", createdAt: 0, occurrenceCount: 1, preview: target.location.context,
        locations: [target.location], externalNavigation }
      const match: OverlayChatSearchMatch = { messageId, occurrenceIndex: 0,
        sortIndex: ordinal, location: target.location, durableMatch }
      externalMatchRef.current = match
      autoRevealedQueryRef.current = normalizedQuery.toLowerCase()
      publishMatchesRef.current(normalizedQuery, false, false)
      revealAndHighlight(match, normalizedQuery, true)
    })
    return () => cancelAnimationFrame(frame)
  }, [externalNavigation, open, normalizedQuery, revealAndHighlight])

  // Focus the input when opened; seed it with the current text selection.
  useEffect(() => {
    if (!open || externalRef.current) return
    const selection = window.getSelection()?.toString().trim() ?? ""
    const frame = requestAnimationFrame(() => {
      // Deferred into the frame callback so we don't call setState synchronously
      // inside the effect body (avoids a cascading-render lint/perf warning).
      if (selection && selection.length <= 80) {
        setQuery(selection)
      }
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  // Clear highlights whenever the overlay is closed or unmounts.
  useEffect(() => {
    if (open) return
    revealCallbacksRef.current.onRevealSearchContext?.(null)
    highlightGenerationRef.current += 1
    pendingNavigationRef.current = null
    if (highlightFrameRef.current !== null) {
      cancelAnimationFrame(highlightFrameRef.current)
      highlightFrameRef.current = null
    }
    clearHighlights()
  }, [clearHighlights, open])

  useEffect(() => {
    return () => {
      searchGenerationRef.current += 1
      localCorpusAbortRef.current?.abort()
      validationAbortRef.current?.abort()
      if (contextRefreshFrameRef.current !== null) cancelAnimationFrame(contextRefreshFrameRef.current)
      highlightGenerationRef.current += 1
      if (highlightFrameRef.current !== null) {
        cancelAnimationFrame(highlightFrameRef.current)
      }
      clearHighlights()
    }
  }, [clearHighlights])

  const goToMatch = useCallback(
    (direction: 1 | -1): void => {
      if (externalRef.current) return
      externalMatchRef.current = null
      externalMatchValidation.current?.abort()
      setExternalLocated(false)
      const matches = matchesRef.current
      if (matches.length === 0) return
      selectionBeforeModeChangeRef.current = null
      const next = activeIndexRef.current < 0
        ? (direction === 1 ? 0 : matches.length - 1)
        : (activeIndexRef.current + direction + matches.length) % matches.length
      setActive(next)
      const match = matches[next]
      revealAndHighlight(match, query, true)
    },
    [query, revealAndHighlight, setActive]
  )

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.nativeEvent.isComposing) return
      if (event.key === "Enter" && event.target === inputRef.current) {
        event.preventDefault()
        goToMatch(event.shiftKey ? -1 : 1)
      } else if (event.key === "Escape") {
        event.preventDefault()
        onClose()
      }
    },
    [goToMatch, onClose]
  )

  if (!open) return null

  const statusText = activeIndex < 0 && externalLocated
    ? (durableScanning ? "已定位 · 扫描中" : "已定位")
    : activeIndex < 0 && externalNavigation ? "正在定位…"
    : formatChatSearchStatus(
    Boolean(query.trim()),
    matchCount,
    activeIndex,
    durableScanning,
    searchTruncated,
    durableSearchFailed
  )

  return (
    <div
      data-chat-search-overlay
      onKeyDown={handleKeyDown}
      className={cn(
        "absolute top-3 z-30 flex flex-col rounded-xl border border-border/70 bg-background/95 px-2 py-1.5 shadow-lg shadow-black/10 backdrop-blur-sm",
        sideConversation ? "right-3 w-[calc(100%-1.5rem)] max-w-[26rem]" : "right-4 max-w-[34rem]"
      )}
    >
      <div className={sideConversation
        ? "grid grid-cols-[minmax(0,1fr)_repeat(3,auto)] items-center gap-x-0.5"
        : "flex items-center gap-1.5"}>
        {!sideConversation && <Search className="ml-1 size-4 shrink-0 text-muted-foreground" />}
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            if (externalRef.current) externalCallback.current?.(externalRef.current.id, "cancelled")
            setQuery(event.target.value)
          }}
          placeholder="在当前会话中搜索"
          className={cn(
            "bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground",
            sideConversation ? "min-w-0 w-full" : "w-44"
          )}
          spellCheck={false}
        />
        <span
          aria-live="polite"
          className={cn(
            "text-xs tabular-nums text-muted-foreground",
            sideConversation ? "order-last col-span-full break-words" : "min-w-[5rem] shrink-0 text-center"
          )}
        >
          {statusText}
        </span>
        <button
          type="button"
          aria-label="上一个匹配"
          disabled={matchCount === 0}
          onClick={() => goToMatch(-1)}
          className={cn(
            "flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
            matchCount === 0 && "cursor-not-allowed opacity-40 hover:bg-transparent"
          )}
        >
          <ChevronUp className="size-4" />
        </button>
        <button
          type="button"
          aria-label="下一个匹配"
          disabled={matchCount === 0}
          onClick={() => goToMatch(1)}
          className={cn(
            "flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
            matchCount === 0 && "cursor-not-allowed opacity-40 hover:bg-transparent"
          )}
        >
          <ChevronDown className="size-4" />
        </button>
        <button
          type="button"
          aria-label="关闭搜索"
          onClick={onClose}
          className="flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>
    </div>
  )
}
