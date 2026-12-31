import { describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { DesignSessionStore } from "./session-store"
import { DesignGateService } from "./design-gates"

describe("design gate checkpoints", () => {
  it("persists, resumes and rejects stale owner answers", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const gates = new DesignGateService(store, () => 100)
      const checkpoint = gates.startGate({ sessionId: "ds_gate", stage: "stage-minus-one", runId: "run-a", payload: { x: 1 }, windowId: 9 })
      expect(gates.resumeGate("ds_gate", "stage-minus-one")).toMatchObject({ requestId: checkpoint.requestId, status: "pending" })
      expect(() => gates.submitGate({ sessionId: "ds_gate", stage: "stage-minus-one", runId: "run-a", requestId: checkpoint.requestId, windowId: 10, answer: "x" })).toThrow()
      expect(gates.submitGate({ sessionId: "ds_gate", stage: "stage-minus-one", runId: "run-a", requestId: checkpoint.requestId, windowId: 9, answer: "Insight Only" }).status).toBe("answered")
    } finally { db.close() }
  })

  it("does not hijack a live owner, while allowing recovery from a dead window", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const alive = new Set([9])
      const gates = new DesignGateService(store, () => 100, (windowId) => alive.has(windowId))
      const first = gates.startGate({
        sessionId: "ds_owner",
        stage: "stage-two",
        runId: "run-owner",
        payload: { pageNames: ["a", "b"] },
        windowId: 9
      })
      expect(gates.resumeGate("ds_owner", "stage-two", 10)).toMatchObject({ ownerWindowId: 9 })
      expect(() => gates.submitGate({
        sessionId: "ds_owner",
        stage: "stage-two",
        runId: "run-owner",
        requestId: first.requestId,
        windowId: 10,
        answer: { pages: ["a"] }
      })).toThrow()

      alive.delete(9)
      const recovered = gates.resumeGate("ds_owner", "stage-two", 10)
      expect(recovered).toMatchObject({ ownerWindowId: 10, requestId: first.requestId })
      expect(gates.submitGate({
        sessionId: "ds_owner",
        stage: "stage-two",
        runId: "run-owner",
        requestId: first.requestId,
        windowId: 10,
        answer: { pages: ["a"] }
      }).status).toBe("answered")
    } finally { db.close() }
  })

  it("rejects a new start from a live owner window and rebinds after it dies", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const alive = new Set([21])
      const gates = new DesignGateService(store, () => 100, (windowId) => alive.has(windowId))
      const first = gates.startGate({
        sessionId: "ds_start_owner",
        stage: "stage-two",
        runId: "run-one",
        payload: { pageNames: ["a", "b"] },
        windowId: 21
      })
      expect(() => gates.startGate({
        sessionId: "ds_start_owner",
        stage: "stage-two",
        runId: "run-two",
        payload: { pageNames: ["c", "d"] },
        windowId: 22
      })).toThrow()
      alive.delete(21)
      const recovered = gates.startGate({
        sessionId: "ds_start_owner",
        stage: "stage-two",
        runId: "run-two",
        payload: { pageNames: ["c", "d"] },
        windowId: 22
      })
      expect(recovered).toMatchObject({ ownerWindowId: 22, requestId: first.requestId, runId: "run-one" })
    } finally { db.close() }
  })
})

