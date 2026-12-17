import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import type { BuiltinRobotRemoteAccessOverview, Thread } from "@/types"
import { BOT_WORK_REMOTE_ACCESS_BLOCKED } from "../../../shared/bots/conversation"
import type { ConversationSubject } from "../../../shared/conversation-subject"

export function botWorkRemoteAccessBlockedReason(
  thread: Pick<Thread, "metadata"> | null | undefined
): string | null {
  const metadata = thread?.metadata
  return metadata?.botHostId === "local" && typeof metadata.botWorkId === "string"
    ? BOT_WORK_REMOTE_ACCESS_BLOCKED
    : null
}

export function isBuiltinRobotThreadRemoteAccessEligible(
  thread: Pick<Thread, "metadata"> | null | undefined
): boolean {
  if (!thread) return false

  const metadata = thread.metadata ?? {}
  const workspacePath = metadata.workspacePath
  return (
    (metadata.remoteThread !== true || metadata.targetKind === "feature") &&
    metadata.targetKind !== "inbox" &&
    typeof workspacePath === "string" &&
    workspacePath.trim().length > 0
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function accessForThread(
  overview: BuiltinRobotRemoteAccessOverview,
  threadId: string,
  kind: ConversationSubject["kind"]
) {
  return {
    threadId,
    kind,
    grant: overview.threadGrants.find(
      (grant) => grant.threadId === threadId && (grant.subjectKind ?? "thread") === kind
    ),
    routeAvailable: overview.routeAvailable,
    routeReason: overview.routeReason
  }
}

// Keep the rail and the menu on the same grant even while the popover is unmounted.
export function useThreadRemoteAccess(
  currentThread: Pick<Thread, "thread_id" | "metadata"> | null
) {
  const threadId = isBuiltinRobotThreadRemoteAccessEligible(currentThread)
    ? currentThread?.thread_id
    : undefined
  return useConversationRemoteAccess("thread", threadId, botWorkRemoteAccessBlockedReason(currentThread))
}

export function useDesignRemoteAccess(sessionId: string | undefined) {
  return useConversationRemoteAccess("design", sessionId, null)
}

function useConversationRemoteAccess(
  kind: ConversationSubject["kind"],
  threadId: string | undefined,
  botWorkBlocked: string | null
) {
  const [snapshot, setSnapshot] = useState<ReturnType<typeof accessForThread> | null>(null)
  const [loading, setLoading] = useState(false)
  const [pending, setPending] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const sessionRef = useRef<{ version: number } | null>(null)

  useEffect(() => {
    setSnapshot(null)
    setLoadError(null)
    setPending(false)
    if (!threadId) return

    const session = { version: 0 }
    sessionRef.current = session
    const refresh = async (): Promise<void> => {
      const request = ++session.version
      setLoading(true)
      try {
        const next = await window.api.builtinRobot.getRemoteAccess()
        if (request !== session.version) return
        setSnapshot(accessForThread(next, threadId, kind))
        setLoadError(null)
      } catch (error) {
        if (request !== session.version) return
        setSnapshot(null)
        setLoadError(errorMessage(error))
      } finally {
        if (request === session.version) setLoading(false)
      }
    }

    void refresh()
    const unsubscribe = window.api.builtinRobot.onStatus(refresh)
    return () => {
      sessionRef.current = null
      session.version++
      unsubscribe()
    }
  }, [kind, threadId])

  if (!threadId) return null

  const access = snapshot?.threadId === threadId && snapshot.kind === kind ? snapshot : null
  const grant = access?.grant
  const enabled = grant?.state === "active"
  const routeAvailable = access?.routeAvailable === true
  const toggleDisabled =
    pending || loading || (!enabled && (!routeAvailable || Boolean(botWorkBlocked)))

  const setRemoteAccess = async (nextEnabled: boolean): Promise<void> => {
    const session = sessionRef.current
    if (!session || toggleDisabled) return
    setPending(true)
    try {
      const next = await window.api.builtinRobot.setThreadRemoteAccess(
        kind === "design" ? { kind, id: threadId } : threadId,
        nextEnabled
      )
      if (session !== sessionRef.current) return
      setSnapshot(accessForThread(next, threadId, kind))
      setLoadError(null)
      toast.success(nextEnabled ? "当前会话已接入招乎" : "当前会话已停止接入招乎")
    } catch (error) {
      if (session === sessionRef.current) {
        toast.error(`更新招乎接入失败：${errorMessage(error)}`)
      }
    } finally {
      if (session === sessionRef.current) setPending(false)
    }
  }

  return {
    enabled,
    grant,
    routeAvailable,
    routeReason: access?.routeReason,
    botWorkBlocked,
    loading,
    pending,
    loadError,
    toggleDisabled,
    setRemoteAccess
  }
}
