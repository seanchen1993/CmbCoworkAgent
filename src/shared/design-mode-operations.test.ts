import { describe, expect, it } from "vitest"
import { aggregateDesignOperations, DESIGN_EVENTS, type DesignEventFact } from "./design-mode-operations"
const range = { from: "2026-12-01T00:00:00+08:00", to: "2026-12-31T23:59:59+08:00" }
const fact = (eventName: string, properties: DesignEventFact["properties"]): DesignEventFact => ({ eventName, eventTime: "2026-12-10T12:00:00+08:00", sapId: "u1", userName: "甲", upperOrgLv1: "一室", properties })
describe("aggregateDesignOperations", () => {
  it("deduplicates session, run, import and artifact facts", () => {
    const events = [
      fact(DESIGN_EVENTS.sessionCreated, { designSessionId: "ds_a", sessionKind: "prompt", requirementAttribution: "local_requirement" }),
      fact(DESIGN_EVENTS.sessionCreated, { designSessionId: "ds_a", sessionKind: "prompt" }),
      fact(DESIGN_EVENTS.runStarted, { designSessionId: "ds_a", runId: "r1" }),
      fact(DESIGN_EVENTS.runStarted, { designSessionId: "ds_a", runId: "r1" }),
      fact(DESIGN_EVENTS.artifactCommitted, { designSessionId: "ds_a", artifactRevision: 1 }),
      fact(DESIGN_EVENTS.artifactCommitted, { designSessionId: "ds_a", artifactRevision: 1 }),
      fact(DESIGN_EVENTS.importCompleted, { designSessionId: "ds_a", jobId: "j", commandId: "c", importMode: "new_session" }),
      fact(DESIGN_EVENTS.importCompleted, { designSessionId: "ds_a", jobId: "j", commandId: "c", importMode: "new_session" }),
      fact(DESIGN_EVENTS.sessionDeleted, { designSessionId: "ds_a" })
    ]
    const result = aggregateDesignOperations(events, range)
    expect(result.totals).toMatchObject({ sessions: 1, runs: 1, artifacts: 1, imports: 1, newSessionImports: 1, insertExistingImports: 0, localRequirement: 1 })
    expect(result.sessionDetails[0]).toMatchObject({ deleted: true, runs: 1, artifacts: 1 })
    expect(result.sourceModes).toEqual([{ name: "prompt", count: 1 }])
  })

  it("tracks import modes, terminal run outcomes, attribution, and excludes out-of-range facts", () => {
    const events = [
      fact(DESIGN_EVENTS.sessionCreated, { designSessionId: "ds_b", requirementAttribution: "requirement_space" }),
      fact(DESIGN_EVENTS.importCompleted, { designSessionId: "ds_b", jobId: "j1", commandId: "c1", importMode: "new_session" }),
      fact(DESIGN_EVENTS.importCompleted, { designSessionId: "ds_b", jobId: "j2", commandId: "c2", importMode: "insert_existing" }),
      fact(DESIGN_EVENTS.runStarted, { designSessionId: "ds_b", runId: "r1" }),
      fact(DESIGN_EVENTS.runFailed, { designSessionId: "ds_b", runId: "r1" }),
      fact(DESIGN_EVENTS.runStarted, { designSessionId: "ds_b", runId: "r2" }),
      fact(DESIGN_EVENTS.runCancelled, { designSessionId: "ds_b", runId: "r2" }),
      fact(DESIGN_EVENTS.runStarted, { designSessionId: "ds_b", runId: "r3" }),
      fact(DESIGN_EVENTS.runInterrupted, { designSessionId: "ds_b", runId: "r3" }),
      fact(DESIGN_EVENTS.sessionCreated, { designSessionId: "ds_out", requirementAttribution: "independent" }),
      { ...fact(DESIGN_EVENTS.sessionCreated, { designSessionId: "ds_before", requirementAttribution: "independent" }), eventTime: "2026-11-30T12:00:00+08:00" }
    ]
    const result = aggregateDesignOperations(events, range)
    expect(result.totals).toMatchObject({ sessions: 2, imports: 2, newSessionImports: 1, insertExistingImports: 1, runs: 3, failedRuns: 1, cancelledRuns: 1, interruptedRuns: 1, requirementSpace: 1, independent: 1 })
    expect(result.sessionDetails.map((row) => row.id)).not.toContain("ds_before")
  })

  it("keeps unknown session events in aggregate totals without throwing", () => {
    const result = aggregateDesignOperations([
      fact(DESIGN_EVENTS.runStarted, { runId: "unknown-run" }),
      fact(DESIGN_EVENTS.artifactCommitted, { artifactRevision: 1 })
    ], range)
    expect(result.totals).toMatchObject({ runs: 1, artifacts: 1 })
    expect(result.sessionDetails).toEqual([])
  })
})
