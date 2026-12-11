import { setCompactHistoryOpen, type CompactToolProjection } from "./compact-tool-projection"
import { hashString } from "./stream-message-ids"

export interface CompactGroupScrollAnchor {
  key: string
  offset: number
  heights?: ReadonlyMap<string, number>
}

export interface CompactGroupReadingState {
  sourceKey: string
  expanded: boolean
  openDetails: ReadonlySet<string>
  scroll: { anchor?: CompactGroupScrollAnchor }
}

export const MAX_COMPACT_READING_CHOICES = 128

const noopUnsubscribe = (): void => {}
export const subscribeWithoutCompactReading = (): (() => void) => noopUnsubscribe
export const readWithoutCompactReading = (): undefined => undefined

/** Saves reader actions only. Scroll writes have no React subscribers. */
export class CompactToolReadingStore {
  private histories: ReadonlySet<string> | undefined
  private historyKeysByMessage = new Map<string, string>()
  private groups = new Map<string, CompactGroupReadingState>()
  private groupKeysByItem = new Map<string, string>()
  private expandedMarkdown = new Map<string, { messageId: string; length: number; hash: string }>()
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readHistories = (): ReadonlySet<string> | undefined => this.histories
  readGroups = (): ReadonlyMap<string, CompactGroupReadingState> => this.groups
  historyKeyFor = (messageId: string): string | undefined => this.historyKeysByMessage.get(messageId)
  groupKeyFor = (itemKey: string): string | undefined => this.groupKeysByItem.get(itemKey)

  private publish(): void {
    for (const listener of this.listeners) listener()
  }

  revealMessageBody(projection: CompactToolProjection, messageId: string, index: number): boolean {
    if (projection.rows.get(index)?.showBody !== false) return false
    const key = projection.historyByMessageId.get(messageId)
    if (!key || this.histories?.has(key)) return false
    this.setHistoryOpen(key, true, messageId)
    return true
  }

  setHistoryOpen(key: string, open: boolean, messageId: string): void {
    let next = setCompactHistoryOpen(this.histories, key, open)
    if (next === this.histories) return
    if (next && next.size > MAX_COMPACT_READING_CHOICES) {
      next = setCompactHistoryOpen(next, next.values().next().value!, false)
    }
    this.histories = next
    if (open) this.historyKeysByMessage.set(messageId, key)
    this.pruneHistoryKeys()
    this.publish()
  }

  private pruneHistoryKeys(): void {
    for (const [messageId, key] of this.historyKeysByMessage) {
      if (!this.histories?.has(key)) this.historyKeysByMessage.delete(messageId)
    }
  }

  private replaceGroups(groups: Map<string, CompactGroupReadingState>): void {
    this.groups = groups
    this.groupKeysByItem.clear()
    for (const [key, group] of groups) this.groupKeysByItem.set(group.sourceKey, key)
  }

  setGroupOpen(key: string, sourceKey: string, expanded: boolean, openDetails: ReadonlySet<string>): void {
    const previous = this.groups.get(key)
    if (!previous && !expanded && !openDetails.size) return
    if (previous?.expanded === expanded && previous.openDetails === openDetails) return
    const next = new Map(this.groups)
    // Keep the same scroll record while the group closes and its list unmounts.
    next.delete(key)
    next.set(key, {
      sourceKey,
      expanded,
      openDetails: openDetails.size <= MAX_COMPACT_READING_CHOICES
        ? openDetails : new Set([...openDetails].slice(-MAX_COMPACT_READING_CHOICES)),
      scroll: previous?.scroll ?? {}
    })
    if (next.size > MAX_COMPACT_READING_CHOICES) next.delete(next.keys().next().value!)
    this.replaceGroups(next)
    this.publish()
  }

  setGroupDetails(key: string, sourceKey: string, openDetails: ReadonlySet<string>): void {
    this.setGroupOpen(key, sourceKey, this.groups.get(key)?.expanded ?? false, openDetails)
  }

  isMarkdownExpanded(messageId: string, blockIndex: number, text: string): boolean {
    const saved = this.expandedMarkdown.get(JSON.stringify([messageId, blockIndex]))
    return saved?.length === text.length && saved.hash === hashString(text)
  }

  setMarkdownExpanded(messageId: string, blockIndex: number, text: string, expanded: boolean): void {
    const key = JSON.stringify([messageId, blockIndex])
    this.expandedMarkdown.delete(key)
    if (!expanded) return
    this.expandedMarkdown.set(key, { messageId, length: text.length, hash: hashString(text) })
    if (this.expandedMarkdown.size > MAX_COMPACT_READING_CHOICES) {
      this.expandedMarkdown.delete(this.expandedMarkdown.keys().next().value!)
    }
  }

  discardMessages(messageIds: ReadonlySet<string>): void {
    if (!messageIds.size) return
    for (const [key, entry] of this.expandedMarkdown) {
      if (messageIds.has(entry.messageId)) this.expandedMarkdown.delete(key)
    }
    if (!this.histories && !this.groups.size) return
    const hasDiscardedPrefix = (key: string, separator: string, start = 0) => {
      for (let end = key.indexOf(separator, start); end >= 0; end = key.indexOf(separator, end + 1)) {
        // A source ID can also contain a separator. Check each boundary in the key.
        if (messageIds.has(key.slice(start, end))) return true
      }
      return false
    }
    const isDiscardedTool = (key: string) =>
      hasDiscardedPrefix(key, "::cmb-tool-call:") || hasDiscardedPrefix(key, "::cmb-reasoning")
    const historyPrefix = "history:"
    const discardedHistories = this.histories && [...this.histories].filter(key =>
      key.startsWith(historyPrefix) && (messageIds.has(key.slice(historyPrefix.length)) ||
        hasDiscardedPrefix(key, ":split", historyPrefix.length))
    )
    const histories = this.histories && new Set(this.histories)
    for (const key of discardedHistories ?? []) histories?.delete(key)
    for (const id of messageIds) this.historyKeysByMessage.delete(id)
    let next: Map<string, CompactGroupReadingState> | undefined
    for (const [key, group] of this.groups) {
      if (isDiscardedTool(key) || isDiscardedTool(group.sourceKey)) {
        next ??= new Map(this.groups)
        next.delete(key)
        continue
      }
      const openDetails = [...group.openDetails].filter(key => !isDiscardedTool(key))
      if (openDetails.length !== group.openDetails.size ||
          (group.scroll.anchor && isDiscardedTool(group.scroll.anchor.key))) {
        next ??= new Map(this.groups)
        next.set(key, {
          ...group,
          openDetails: new Set(openDetails),
          scroll: {}
        })
      }
    }
    if (next || discardedHistories?.length) {
      if (next) this.replaceGroups(next)
      this.histories = histories?.size ? histories : undefined
      this.pruneHistoryKeys()
      this.publish()
    }
  }
}
