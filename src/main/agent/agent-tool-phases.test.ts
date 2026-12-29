import { expect, it, vi } from "vitest"
import { createAgentToolPhases, createWorkerToolViews } from "./agent-tool-phases"

it("isolates attempts, drops late callbacks and keeps only the active batch", () => {
  const send = vi.fn()
  const feed = createAgentToolPhases(send)
  const first = { parentId: "one", callId: "read", slot: 0 }
  const slow = feed.observe(first)
  slow("running")
  feed.observe({ ...first, slot: 1, callId: "fast" })("settled")
  expect(send.mock.calls[0][0].slots).toHaveLength(1)
  expect(send.mock.calls[1][0].slots).toHaveLength(2)
  feed.observe({ ...first, parentId: "two" })("admitting")
  slow("settled")
  expect(send).toHaveBeenCalledTimes(3)
  feed.reset()
  expect(send).toHaveBeenLastCalledWith(null)
  send.mockImplementation(() => { throw new Error("destroyed") })
  expect(() => feed.observe(first)("running")).not.toThrow()
})

it("does not send unbounded or transformed wire identities", () => {
  const send = vi.fn()
  const feed = createAgentToolPhases(send)
  for (const id of ["x".repeat(513), "cmb-workflow-id:sha256:fake"]) {
    feed.observe({ parentId: id, slot: 0, callId: "x" })("running")
    feed.observe({ parentId: "id", slot: 0, callId: id })("running")
  }
  feed.observe({ parentId: "id", slot: 128, callId: "x" })("running")
  expect(send).not.toHaveBeenCalled()
})

it("keeps only the running worker's batch for focus catch-up, even if an old runner finishes late", () => {
  const send = vi.fn()
  const views = createWorkerToolViews(send)
  const old = new AbortController()
  const current = new AbortController()
  const input = { workerThreadId: "worker", parentThreadId: "p", workerTurn: 1, abortSignal: old.signal }
  const first = views.open(input)!
  const call = { parentId: "a", slot: 0, callId: "read" }
  const stale = first.observe(call)
  stale("admitting")
  expect(views.current("worker")?.batch?.slots[0].phase).toBe("admitting")
  const next = views.open({ ...input, workerTurn: 2, abortSignal: current.signal })!
  const live = next.observe(call)
  live("running")
  stale("settled")
  old.abort()
  expect(send).toHaveBeenCalledTimes(2)
  expect(views.current("worker")?.view.workerTurn).toBe(2)
  next.reset()
  live("settled")
  expect(views.current("worker")?.batch).toBeNull()
  current.abort()
  expect(views.current("worker")).toBeUndefined()
  expect(views.open(input)).toBeUndefined()
})
