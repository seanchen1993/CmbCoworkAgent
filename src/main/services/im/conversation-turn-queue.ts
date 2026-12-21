import { conversationSubjectKey, type ConversationSubject } from "../../../shared/conversation-subject"
import { onDesignSessionIdle } from "../design/conversation-execution"
import {
  imEventStore,
  isTerminalImEventState,
  type ImEventRecord,
  type ImEventStore
} from "./event-store"
import { onLocalThreadRunLeaseReleased } from "../../agent/thread-run-lease"

export type ImTurnQueueHandler = (event: ImEventRecord, signal: AbortSignal) => Promise<void>

interface ImCurrentThreadRun {
  eventId: string
  conversationKey: string
  threadId: string
  abortController: AbortController
}

export class ImConversationTurnQueue {
  private readonly pumps = new Map<string, Promise<void>>()
  private readonly pendingNotifications = new Set<string>()
  private readonly currentRuns = new Map<string, ImCurrentThreadRun>()
  private readonly unregisterLeaseReleaseListener: () => void
  private readonly unregisterDesignIdle: () => void
  private stopped = false

  constructor(
    private readonly handler: ImTurnQueueHandler,
    private readonly eventStore: ImEventStore = imEventStore
  ) {
    this.unregisterLeaseReleaseListener = onLocalThreadRunLeaseReleased((lease) => {
      void this.notifyQueuedForThread({ kind: "thread", id: lease.threadId }).catch((error) => {
        console.error("[IM] Failed to wake queue after Thread lease release:", error)
      })
    })
    this.unregisterDesignIdle = onDesignSessionIdle((id) => {
      void this.notifyQueuedForThread({ kind: "design", id }).catch((error) => {
        console.error("[IM] Failed to wake design queue:", error)
      })
    })
  }

  notify(conversationKey: string): Promise<void> {
    if (this.stopped) return Promise.resolve()
    const subjects = new Map<string, ConversationSubject>()
    for (const event of this.eventStore.listQueuedEvents(conversationKey)) {
      const target = event.targetSnapshot
      if (!target?.threadId) continue
      const subject: ConversationSubject = {
        id: target.threadId, kind: target.kind === "thread" ? target.subjectKind ?? "thread" : "thread"
      }
      subjects.set(conversationSubjectKey(subject), subject)
    }
    return Promise.all([...subjects.values()].map((subject) => this.notifyThread(subject))).then(() => undefined)
  }

  private notifyThread(subject: ConversationSubject): Promise<void> {
    if (this.stopped) return Promise.resolve()
    const key = conversationSubjectKey(subject)
    const existing = this.pumps.get(key)
    if (existing) {
      this.pendingNotifications.add(key)
      return existing
    }
    const pump = this.pumpThread(subject).finally(() => {
      if (this.pumps.get(key) !== pump) return
      this.pumps.delete(key)
      if (this.pendingNotifications.delete(key) && !this.stopped) {
        void this.notifyThread(subject).catch((error) => {
          console.error("[IM] Thread queue re-pump failed:", error)
        })
      }
    })
    this.pumps.set(key, pump)
    return pump
  }

  async recoverAndStart(onRecovered?: (eventIds: string[]) => Promise<void>): Promise<string[]> {
    const recovered = await this.eventStore.recoverInterruptedEvents()
    await onRecovered?.(recovered)
    await Promise.all(this.eventStore.listQueuedConversationKeys().map((key) => this.notify(key)))
    return recovered
  }

  abortCurrentImEvent(conversationKey: string, eventId?: string, threadId?: string, subjectKind: ConversationSubject["kind"] = "thread"): boolean {
    const current = eventId
      ? [...this.currentRuns.values()].find(
          (candidate) =>
            candidate.conversationKey === conversationKey && candidate.eventId === eventId
        )
      : threadId
        ? this.currentRuns.get(conversationSubjectKey({ kind: subjectKind, id: threadId }))
        : [...this.currentRuns.values()].find(
            (candidate) => candidate.conversationKey === conversationKey
          )
    if (!current || current.conversationKey !== conversationKey) return false
    current.abortController.abort()
    return true
  }

  getCurrentEventId(conversationKey: string, threadId?: string, subjectKind: ConversationSubject["kind"] = "thread"): string | null {
    if (threadId) {
      const current = this.currentRuns.get(conversationSubjectKey({ kind: subjectKind, id: threadId }))
      return current?.conversationKey === conversationKey ? current.eventId : null
    }
    return (
      [...this.currentRuns.values()].find(
        (candidate) => candidate.conversationKey === conversationKey
      )?.eventId ?? null
    )
  }

  abortThreadFromDesktop(threadId: string): boolean {
    const current = this.currentRuns.get(conversationSubjectKey({ kind: "thread", id: threadId }))
    if (!current) return false
    return this.abortCurrentImEvent(current.conversationKey, current.eventId, threadId)
  }

  hasActiveRuns(): boolean {
    return this.currentRuns.size > 0
  }

  async waitForIdle(conversationKey: string, timeoutMs = 5_000): Promise<boolean> {
    const hasConversationRun = (): boolean =>
      [...this.currentRuns.values()].some((current) => current.conversationKey === conversationKey)
    if (!hasConversationRun()) return true
    const deadline = Date.now() + Math.max(0, timeoutMs)
    return new Promise<boolean>((resolve) => {
      const poll = (): void => {
        if (!hasConversationRun()) {
          resolve(true)
          return
        }
        if (Date.now() >= deadline) {
          resolve(false)
          return
        }
        setTimeout(poll, 25)
      }
      poll()
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.unregisterLeaseReleaseListener()
    this.unregisterDesignIdle()
    this.pendingNotifications.clear()
    for (const current of this.currentRuns.values()) current.abortController.abort()
    await Promise.allSettled(this.pumps.values())
  }

  private async notifyQueuedForThread(subject: ConversationSubject): Promise<void> {
    if (this.stopped) return
    if (!this.eventStore.getNextQueuedEventForThread(subject.id, subject.kind)) return
    await this.notifyThread(subject)
  }

  private async pumpThread(subject: ConversationSubject): Promise<void> {
    const key = conversationSubjectKey(subject)
    while (!this.stopped) {
      const event = this.eventStore.getNextQueuedEventForThread(subject.id, subject.kind)
      if (!event) return
      const abortController = new AbortController()
      this.currentRuns.set(key, {
        eventId: event.eventId,
        conversationKey: event.conversationKey,
        threadId: subject.id,
        abortController
      })
      try {
        await this.handler(event, abortController.signal)
      } finally {
        const current = this.currentRuns.get(key)
        if (current?.eventId === event.eventId) this.currentRuns.delete(key)
      }

      const updated = this.eventStore.getEvent(event.eventId)
      if (!updated || !isTerminalImEventState(updated.state)) {
        // A busy Thread keeps only its own lane. A later state/lease notification
        // explicitly wakes this Thread without blocking other targets.
        return
      }
    }
  }
}
