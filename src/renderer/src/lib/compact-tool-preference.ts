import { useEffect, useEffectEvent, useState } from "react"

const key = "cmbdevclaw.compactToolDisplay"
const stopHistoryKey = "cmbdevclaw.compactStopsBeforeGuideReply"
const stopHistoryLimit = 64

type StopBeforeGuideReply = [threadId: string, userMessageId: string, originId?: string]

function isStopId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 1024
}

function readStopHistory(): StopBeforeGuideReply[] {
  try {
    const stored = window.localStorage.getItem(stopHistoryKey)
    if (!stored) return []
    const entries: unknown = JSON.parse(stored)
    return Array.isArray(entries) ? entries.slice(-stopHistoryLimit).filter(
      (entry): entry is StopBeforeGuideReply => Array.isArray(entry) &&
        (entry.length === 2 || (entry.length === 3 && isStopId(entry[2]))) &&
        isStopId(entry[0]) && isStopId(entry[1])
    ) : []
  } catch {
    return []
  }
}

function writeStopHistory(entries: StopBeforeGuideReply[]): void {
  try {
    window.localStorage.setItem(stopHistoryKey, JSON.stringify(entries.slice(-stopHistoryLimit)))
  } catch {
    // An unavailable profile should not affect the stop or retry itself.
  }
}

export function readCompactStopsBeforeGuideReply(threadId: string): string[] {
  return readStopHistory().filter(([thread]) => thread === threadId).map(([, user]) => user)
}

export function rememberCompactStopBeforeGuideReply(threadId: string, userMessageId: string, originId: string): void {
  if (!isStopId(threadId) || !isStopId(userMessageId) || !isStopId(originId)) return
  const remaining = readStopHistory().filter(([thread, user]) => thread !== threadId || user !== userMessageId)
  const entry: StopBeforeGuideReply = originId === userMessageId
    ? [threadId, userMessageId] : [threadId, userMessageId, originId]
  writeStopHistory([...remaining, entry])
}

export function forgetCompactStopBeforeGuideReply(threadId: string, submissionId: string): string[] {
  const previous = readStopHistory()
  const removed: string[] = []
  const remaining = previous.filter(([thread, user, origin]) => {
    if (thread !== threadId || (user !== submissionId && origin !== submissionId)) return true
    removed.push(user)
    return false
  })
  if (removed.length) writeStopHistory(remaining)
  return removed
}

export function isCompactToolDisplayEnabled(): boolean {
  try {
    return window.localStorage.getItem(key) !== "false"
  } catch {
    return true
  }
}

export function setCompactToolDisplay(enabled: boolean): void {
  window.localStorage.setItem(key, String(enabled))
  window.dispatchEvent(new Event(key))
}

export function useCompactToolDisplay(onBeforeChange?: () => void): boolean {
  const [enabled, setEnabled] = useState(isCompactToolDisplayEnabled)
  const updatePreference = useEffectEvent(() => {
    const next = isCompactToolDisplayEnabled()
    if (next !== enabled) onBeforeChange?.()
    setEnabled(next)
  })
  useEffect(() => {
    const update = (): void => updatePreference()
    const onStorage = (event: StorageEvent): void => {
      if (event.key === key || event.key === null) update()
    }
    window.addEventListener(key, update)
    window.addEventListener("storage", onStorage)
    update()
    return () => {
      window.removeEventListener(key, update)
      window.removeEventListener("storage", onStorage)
    }
  }, [])
  return enabled
}
