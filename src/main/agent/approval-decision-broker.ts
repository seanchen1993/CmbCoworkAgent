import type { WebContents } from "electron"
import type { ApprovalDecision, ApprovalDecisionType, ApprovalRequest } from "../types"

export type ApprovalDecisionSource =
  | { kind: "desktop"; webContentsId: number }
  | {
      kind: "im"
      principalId: string
      conversationKey: string
    }

export interface ApprovalBrokerRegistration {
  request: ApprovalRequest
  desktopOwnerId?: number
  threadId: string
  runtimeThreadId: string
  /** Register during dispatch, including notices that direct the owner back to the desktop. */
  trackRemoteDelivery?: (delivery: Promise<boolean>) => void
  resolve: (decision: ApprovalDecision) => void
}

export type ApprovalBrokerDecisionResult =
  | { accepted: true; request: ApprovalRequest; threadId: string }
  | {
      accepted: false
      reasonCode:
        | "APPROVAL_NOT_FOUND"
        | "APPROVAL_DECISION_INVALID"
        | "APPROVAL_TOOL_CALL_MISMATCH"
        | "APPROVAL_COMMIT_IN_PROGRESS"
        | "REMOTE_APPROVAL_DECISION_UNSUPPORTED"
        | "REMOTE_APPROVAL_TYPE_NOT_ALLOWED"
    }

const DESKTOP_DECISION_TYPES = new Set<ApprovalDecisionType>([
  "approve",
  "approve_session",
  "approve_permanent",
  "reject",
  "error"
])

type PendingListener = (registration: Readonly<ApprovalBrokerRegistration>) => void
type RemovedListener = (requestId: string) => void

export class ApprovalDecisionBroker {
  /** Set by the main process. Auxiliary windows cannot display approvals. */
  getDesktopRecipient: () => Pick<WebContents, "id" | "send"> | null = () => null

  private readonly pending = new Map<string, ApprovalBrokerRegistration>()
  private readonly committing = new Map<string, { skipOnFailure?: () => boolean }>()
  private readonly pendingListeners = new Set<PendingListener>()
  private readonly removedListeners = new Set<RemovedListener>()

  register(registration: ApprovalBrokerRegistration): void {
    const requestId = registration.request.id?.trim()
    if (!requestId) throw new Error("approval request id is required")
    if (this.pending.has(requestId)) {
      throw new Error(`approval request is already registered: ${requestId}`)
    }
    this.pending.set(requestId, registration)
    for (const listener of this.pendingListeners) {
      try {
        listener(registration)
      } catch (error) {
        console.warn("[ApprovalBroker] Pending listener failed:", error)
      }
    }
  }

  unregister(requestId: string): void {
    if (!this.pending.delete(requestId)) return
    this.committing.delete(requestId)
    for (const listener of this.removedListeners) {
      try {
        listener(requestId)
      } catch (error) {
        console.warn("[ApprovalBroker] Removed listener failed:", error)
      }
    }
  }

  get(requestId: string): Readonly<ApprovalBrokerRegistration> | null {
    return this.pending.get(requestId) ?? null
  }

  list(threadId?: string): Readonly<ApprovalBrokerRegistration>[] {
    const registrations = [...this.pending.values()]
    return threadId ? registrations.filter((entry) => entry.threadId === threadId) : registrations
  }

  subscribePending(listener: PendingListener): () => void {
    this.pendingListeners.add(listener)
    return () => this.pendingListeners.delete(listener)
  }

  subscribeRemoved(listener: RemovedListener): () => void {
    this.removedListeners.add(listener)
    return () => this.removedListeners.delete(listener)
  }

  /** Claim the exact desktop form before Git can stage or write anything. */
  claimGitCommit(threadId: string, requestId: string) {
    const entry = this.pending.get(requestId)
    if (
      !entry ||
      entry.threadId !== threadId ||
      entry.request.operation !== "git_commit" ||
      this.committing.has(requestId)
    )
      return null
    const claim: { skipOnFailure?: () => boolean } = {}
    this.committing.set(requestId, claim)
    return {
      isCurrent: () => this.committing.get(requestId) === claim,
      complete: (commitMessage: string) => {
        if (this.committing.get(requestId) !== claim) return
        this.settle(entry, {
          type: "approve",
          tool_call_id: entry.request.tool_call.id,
          commitResult: { success: true, commitMessage }
        })
      },
      release: () => {
        if (this.committing.get(requestId) !== claim) return
        this.committing.delete(requestId)
        if (claim.skipOnFailure?.()) this.skipPendingGitCommit(entry)
      }
    }
  }

  /** A new instruction can decline an unconfirmed commit, never authorize one. */
  skipGitCommitForInput(threadId: string, requestId: string, stillPending: () => boolean): void {
    const entry = this.pending.get(requestId)
    if (
      !entry ||
      entry.threadId !== threadId ||
      entry.runtimeThreadId !== threadId ||
      entry.request.operation !== "git_commit" ||
      !stillPending()
    )
      return
    const claim = this.committing.get(requestId)
    if (claim) claim.skipOnFailure = stillPending
    else this.skipPendingGitCommit(entry)
  }

  private skipPendingGitCommit(entry: ApprovalBrokerRegistration): void {
    this.settle(entry, {
      type: "reject",
      tool_call_id: entry.request.tool_call.id,
      commitResult: {
        success: false,
        error: "已收到这项任务的新要求，本次未提交。请按最新要求继续。"
      }
    })
  }

  private settle(entry: ApprovalBrokerRegistration, decision: ApprovalDecision): void {
    this.unregister(entry.request.id)
    entry.resolve(decision)
  }

  decide(input: {
    source: ApprovalDecisionSource
    requestId: string
    decision: ApprovalDecision
  }): ApprovalBrokerDecisionResult {
    const registration = this.pending.get(input.requestId)
    if (!registration) return { accepted: false, reasonCode: "APPROVAL_NOT_FOUND" }
    if (registration.desktopOwnerId !== undefined && (input.source.kind !== "desktop" ||
      registration.desktopOwnerId !== input.source.webContentsId))
      return { accepted:false,reasonCode:"APPROVAL_NOT_FOUND" }
    if (this.committing.has(input.requestId))
      return { accepted: false, reasonCode: "APPROVAL_COMMIT_IN_PROGRESS" }
    const decision = input.decision
    if (!decision || !DESKTOP_DECISION_TYPES.has(decision.type)) {
      return { accepted: false, reasonCode: "APPROVAL_DECISION_INVALID" }
    }
    const expectedToolCallId = registration.request.tool_call?.id
    if (
      expectedToolCallId &&
      (!decision.tool_call_id || decision.tool_call_id !== expectedToolCallId)
    ) {
      return { accepted: false, reasonCode: "APPROVAL_TOOL_CALL_MISMATCH" }
    }
    if (input.source.kind === "im") {
      if (decision.type !== "approve" && decision.type !== "reject") {
        return { accepted: false, reasonCode: "REMOTE_APPROVAL_DECISION_UNSUPPORTED" }
      }
      if (!registration.request.allowed_approval_types.includes(decision.type)) {
        return { accepted: false, reasonCode: "REMOTE_APPROVAL_TYPE_NOT_ALLOWED" }
      }
    }

    // Consume ownership before invoking the resolver. Runtime resolvers normally
    // unregister themselves as part of resolveOnce, but the broker must remain
    // single-shot even when another transport registers a simpler resolver.
    this.settle(registration, decision)
    return {
      accepted: true,
      request: registration.request,
      threadId: registration.threadId
    }
  }
}

export const approvalDecisionBroker = new ApprovalDecisionBroker()
