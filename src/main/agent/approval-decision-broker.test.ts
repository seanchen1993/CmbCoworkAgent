import { expect, it, vi } from "vitest"
import type { ApprovalRequest } from "../types"
import { ApprovalDecisionBroker } from "./approval-decision-broker"

function fixture(operation: ApprovalRequest["operation"] = "git_commit", runtimeThreadId = "work") {
  const broker = new ApprovalDecisionBroker()
  const request: ApprovalRequest = {
    id: "form",
    operation,
    tool_call: { id: "tool", name: "execute", args: {} },
    allowed_decisions: ["approve", "reject"],
    allowed_approval_types: ["approve", "reject"],
    cwd: "work",
    safety_level: "needs_approval"
  }
  const resolve = vi.fn()
  broker.register({ threadId: "work", runtimeThreadId, request, resolve })
  return { broker, resolve }
}

it("withdraws only a live, unconfirmed Git commit in the exact runtime", () => {
  for (const operation of ["execute", "git_push", "write_file"] as const) {
    const { broker, resolve } = fixture(operation)
    broker.skipGitCommitForInput("work", "form", () => true)
    expect(resolve).not.toHaveBeenCalled()
    expect(broker.claimGitCommit("work", "form")).toBeNull()
  }
  const child = fixture("git_commit", "work__other")
  child.broker.skipGitCommitForInput("work", "form", () => true)
  expect(child.resolve).not.toHaveBeenCalled()
  const { broker, resolve } = fixture()
  broker.skipGitCommitForInput("other", "form", () => true)
  broker.skipGitCommitForInput("work", "form", () => false)
  expect(resolve).not.toHaveBeenCalled()
  expect(broker.claimGitCommit("other", "form")).toBeNull()
  broker.skipGitCommitForInput("work", "form", () => true)
  broker.skipGitCommitForInput("work", "form", () => true)
  expect(resolve).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "reject", tool_call_id: "tool" })
  )
  expect(broker.claimGitCommit("work", "form")).toBeNull()
})

it.each(["success", "failure", "withdrawn"] as const)(
  "arbitrates confirmation versus new input on %s",
  (outcome) => {
    const { broker, resolve } = fixture()
    const claim = broker.claimGitCommit("work", "form")!
    expect(broker.claimGitCommit("work", "form")).toBeNull()
    let inputPending = true
    broker.skipGitCommitForInput("work", "form", () => inputPending)
    expect(
      broker.decide({
        source: { kind: "desktop", webContentsId: 1 },
        requestId: "form",
        decision: { type: "reject", tool_call_id: "tool" }
      })
    ).toMatchObject({ accepted: false })
    expect(resolve).not.toHaveBeenCalled()
    if (outcome === "success") claim.complete("fix: example")
    if (outcome === "withdrawn") inputPending = false
    claim.release()
    claim.complete("stale")
    expect(claim.isCurrent()).toBe(false)
    if (outcome === "withdrawn") {
      expect(resolve).not.toHaveBeenCalled()
      expect(broker.claimGitCommit("work", "form")).toBeTruthy()
    } else {
      expect(resolve).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: outcome === "success" ? "approve" : "reject" })
      )
      expect(broker.get("form")).toBeNull()
    }
  }
)
