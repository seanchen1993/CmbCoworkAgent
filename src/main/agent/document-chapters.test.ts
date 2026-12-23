import { expect, it, vi } from "vitest"
import { chapterReceipt, reviewInContext, type ReviewPlan } from "./document-chapters"

function fixture(n = 12): ReviewPlan {
  return {
    pages: Array.from({ length: n }, (_, i) => ({
      position: 3, first: i + 1, last: i + 1, total: n,
      text: "核".repeat(15000) + "ID" + (i + 1), continuation: i !== 0
    })),
    files: [{ position: 3 }],
    question: "请逐段核对全文",
    inputBudget: 40000,
    remaining: 8000,
    signal: new AbortController().signal,
    check: vi.fn(),
    progress: vi.fn(),
    run: vi.fn(async body => "摘录" + body.match(/ID\d+/g)?.join("-"))
  }
}

it("reviews every section, keeps positions in order and exposes no raw chapter to the final request", async () => {
  const plan = fixture()
  const output = await reviewInContext(plan)
  expect(output).toMatch(/ID1-ID2.*ID11-ID12/)
  expect(output).not.toContain("核核核")
  expect(plan.run).toHaveBeenCalledTimes(6)
  expect(plan.progress).toHaveBeenLastCalledWith(expect.stringContaining("交叉检查"))
})

it("groups adjacent notes before synthesis without crossing document boundaries", async () => {
  const plan = fixture()
  plan.remaining = 1250
  plan.run = vi.fn(async prompt => prompt.startsWith("合并") ? "merged" : "核".repeat(310))
  expect(await reviewInContext(plan)).toContain("merged")
  expect(plan.run).toHaveBeenCalledTimes(7)
})

it.each(["empty", "error", "abort", "revoked", "gap"])("stops on %s and never synthesizes a partial review", async fault => {
  const plan = fixture()
  const controller = new AbortController()
  plan.signal = controller.signal
  let revoked = false
  if (fault === "gap") plan.pages.at(-1)!.first++
  plan.check = () => { if (revoked) throw new Error("revoked") }
  plan.run = vi.fn(async () => {
    if (fault === "error") throw new Error("PRIVATE")
    if (fault === "abort") controller.abort()
    revoked = fault === "revoked"
    return fault === "empty" ? "" : "ok"
  })
  await expect(reviewInContext(plan)).rejects.toThrow(/核对|aborted|revoked/)
  expect(plan.run).toHaveBeenCalledTimes(fault === "gap" ? 0 : 1)
})

it.each(["primary", "first", "later", "final", "success"])("tracks %s response without retrying a partial submission", outcome => {
  const events: string[] = []
  const { part, primary } = chapterReceipt({
    onAttachmentDeliveryAttempt: () => events.push("pending"),
    onAttachmentDeliveryRejected: () => events.push("rejected"),
    onAttachmentDeliveryConfirmed: () => events.push("confirmed")
  })
  if (outcome !== "primary") part.attempt()
  if (outcome === "first") part.rejected(400)
  else if (outcome === "later") {
    part.attempt()
    part.rejected(400)
  } else {
    primary.attempt()
    if (outcome === "success") primary.confirmed!()
    else primary.rejected(400)
  }
  expect(events).toEqual(outcome === "primary" || outcome === "first" ? ["pending", "rejected"]
    : outcome === "success" ? ["pending", "confirmed"] : ["pending"])
})
