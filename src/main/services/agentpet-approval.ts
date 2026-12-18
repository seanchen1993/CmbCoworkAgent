import type { ApprovalBrokerRegistration, ApprovalDecisionBroker } from "../agent/approval-decision-broker"
import type { PetApproval } from "./agentpet-bridge"

type Registration = Readonly<ApprovalBrokerRegistration>
type Decision = "approve" | "reject"

export function petApproval(registration: Registration, designOwned: boolean): PetApproval {
  const request = registration.request
  const command = request.command ?? ""
  const cwd = request.cwd ?? ""
  // Git, saved tools, file diffs, and design-owned approvals require their existing detailed UI.
  const quick = !designOwned && request.safety_level === "needs_approval" && !request.retry_reason &&
    (request.operation === "execute" || request.operation == null) &&
    Boolean(command.trim()) && command.length <= 1200 && cwd.length <= 700
  return {
    id: request.id,
    threadId: registration.threadId,
    operation: request.operation ?? "execute",
    command: quick ? command : "",
    cwd: quick ? cwd : "",
    reason: (request.reason ?? request.retry_reason ?? "").slice(0, 240),
    actions: quick ? request.allowed_approval_types.filter((type): type is Decision =>
      type === "approve" || type === "reject") : []
  }
}

export function createPetApprovalController(
  broker: Pick<ApprovalDecisionBroker, "get" | "decide">,
  isDesignOwned: (threadId: string) => boolean,
  confirm: (approval: PetApproval, decision: Decision) => Promise<boolean>
) {
  let active = false
  return async (id: string, threadId: string, type: Decision): Promise<string> => {
    const pending = broker.get(id)
    if (!pending || pending.threadId !== threadId) return "expired"
    const approval = petApproval(pending, isDesignOwned(pending.runtimeThreadId))
    if (!approval.actions.includes(type)) return "open-thread"
    if (active) return "busy"
    active = true
    try {
      // The local bridge may be reachable by same-user code. It cannot itself
      // grant authority: only an explicit CmbDevClaw-owned native prompt can.
      if (!await confirm(approval, type)) return "cancelled"
      const current = broker.get(id)
      if (current !== pending || isDesignOwned(pending.runtimeThreadId)) return "expired"
      const result = broker.decide({
        source: { kind: "agentpet" },
        requestId: id,
        decision: { type, tool_call_id: pending.request.tool_call?.id ?? "" }
      })
      return result.accepted ? "processed" : "expired"
    } finally {
      active = false
    }
  }
}
