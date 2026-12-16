import { useCallback, useEffect, useRef, useState } from "react"
import { runChatGitPush } from "@/lib/chat-git-push"
import type { DesignCommitReview } from "../../../../shared/managed-design-session"
import type { DesignApprovalDecision, DesignApprovalRequest } from "./types"

export function useDesignApprovalPresentation({
  sessionId,
  runId,
  approval,
  autoApprove,
  report
}: {
  sessionId: string | null
  runId?: string | null
  approval: DesignApprovalRequest | null
  autoApprove: boolean
  report: (message: string) => void
}) {
  const requestId = approval?._orchestratorRequestId
  const [review, setReview] = useState<{ sessionId: string; value: DesignCommitReview } | null>(
    null
  )
  const [working, setWorking] = useState<string | null>(null)
  const inFlight = useRef(new Set<string>())
  const autoAttempted = useRef<string>(undefined)
  const visibleSession = useRef(sessionId)
  const dismissed = useRef<string>(undefined)
  const currentRequest = useRef(requestId)
  visibleSession.current = sessionId
  currentRequest.current = requestId

  const startReview = useCallback(
    async (artifactRevision?: number) => {
      if (!sessionId) return
      const source = artifactRevision === undefined ? "approval" : "artifact"
      const key = requestId ?? sessionId
      if (inFlight.current.has(key)) return
      inFlight.current.add(key)
      setWorking(key)
      try {
        const result = await window.api.design.sessions.openCommitReview?.({
          id: sessionId,
          source,
          requestId: source === "approval" ? requestId : undefined,
          expectedArtifactRevision: artifactRevision
        })
        if (
          result &&
          visibleSession.current === sessionId &&
          (source === "artifact" || currentRequest.current === requestId)
        ) {
          setReview({ sessionId, value: result })
        }
      } catch (error) {
        if (visibleSession.current === sessionId)
          report(error instanceof Error ? error.message : String(error))
      } finally {
        inFlight.current.delete(key)
        setWorking((value) => (value === key ? null : value))
      }
    },
    [report, requestId, sessionId]
  )

  useEffect(() => {
    if (approval?.operation !== "git_commit" || !requestId || dismissed.current === requestId)
      return
    dismissed.current = requestId
    void startReview()
  }, [approval?.operation, requestId, startReview])

  const decide = useCallback(
    async (decision: DesignApprovalDecision, receiptId?: string, automatic = false) => {
      const toolCallId = approval?.tool_call?.id
      if (!sessionId || !runId || !requestId || !toolCallId || inFlight.current.has(requestId))
        return
      inFlight.current.add(requestId)
      setWorking(requestId)
      try {
        let outcome: DesignApprovalDecision | "error" = decision
        if (approval?.operation === "git_push" && decision === "approve") {
          const result = await runChatGitPush({
            threadId: sessionId,
            requestId,
            autoApproved: automatic,
            design: true,
            visibleThread: visibleSession,
            worktreePath: approval.suggestedGitWorktreePath,
            approvalThreadId: approval.approvalThreadId,
            interrupt: () => {}
          })
          if (!result) return
          if (automatic && result.kind === "stale") {
            if (visibleSession.current === sessionId && result.error) report(result.error)
            return
          }
          outcome = result.success ? "approve" : "error"
          if (!result.success && visibleSession.current === sessionId && result.error)
            report(result.error)
        }
        const result = await window.api.design.sessions.decideApproval?.({
          id: sessionId,
          runId,
          requestId,
          toolCallId,
          decision: outcome,
          receiptId
        })
        if (
          !result?.accepted &&
          visibleSession.current === sessionId &&
          currentRequest.current === requestId
        )
          report("审批未确认，请重试或等待会话状态刷新")
      } catch (error) {
        if (visibleSession.current === sessionId)
          report(error instanceof Error ? error.message : String(error))
      } finally {
        inFlight.current.delete(requestId)
        setWorking((value) => (value === requestId ? null : value))
      }
    },
    [approval, requestId, report, runId, sessionId]
  )

  const shouldAutoApprove =
    approval?.operation === "git_push" &&
    autoApprove &&
    Boolean(requestId && autoAttempted.current !== requestId)

  useEffect(() => {
    if (!shouldAutoApprove || !requestId) return
    autoAttempted.current = requestId
    void decide("approve", undefined, true)
  }, [decide, requestId, shouldAutoApprove])

  const activeReview =
    review?.sessionId === sessionId &&
    (requestId ? review?.value.requestId === requestId : !review?.value.requestId)
      ? review?.value
      : undefined

  return {
    activeReview,
    startReview,
    decide,
    markCommitPublished: () =>
      setReview((current) =>
        current ? { ...current, value: { ...current.value, committed: true } } : current
      ),
    dismissReview: () => setReview(null),
    working: working === requestId || (Boolean(sessionId) && working === sessionId),
    shouldAutoApprove
  }
}
