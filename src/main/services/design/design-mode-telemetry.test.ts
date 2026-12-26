import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDesignModeTelemetry } from "./design-mode-telemetry"
import { trackEvent } from "../event-reporter"
vi.mock("../event-reporter", () => ({ trackEvent: vi.fn() }))
beforeEach(() => vi.clearAllMocks())
describe("design mode telemetry", () => {
  it("emits bounded safe properties and never throws", () => {
    const telemetry = createDesignModeTelemetry()
    telemetry.sessionCreated({ designSessionId: "ds_a", entrySurface: "  local\nrequirement  " })
    expect(trackEvent).toHaveBeenCalledWith("design.session.created", "design", expect.objectContaining({ designSessionId: "ds_a", entrySurface: "localrequirement", dedupeKey: "session:ds_a" }))
    expect(() => telemetry.runFinished({ designSessionId: "ds_a", runId: "r", status: "failed", errorCode: "x" })).not.toThrow()
  })

  it("uses stable event-specific dedupe keys for runs, imports, and artifacts", () => {
    const telemetry = createDesignModeTelemetry()
    telemetry.runStarted({ designSessionId: "ds_a", runId: "run-1" })
    telemetry.runFinished({ designSessionId: "ds_a", runId: "run-1", status: "completed" })
    telemetry.importCompleted({ designSessionId: "ds_a", jobId: "job", commandId: "command", importMode: "insert_existing" })
    telemetry.artifactCommitted({ designSessionId: "ds_a", artifactRevision: 3 })
    expect(trackEvent).toHaveBeenNthCalledWith(1, "design.run.started", "design", expect.objectContaining({ dedupeKey: "run:ds_a:run-1:design.run.started" }))
    expect(trackEvent).toHaveBeenNthCalledWith(2, "design.run.completed", "design", expect.objectContaining({ dedupeKey: "run:ds_a:run-1:design.run.completed" }))
    expect(trackEvent).toHaveBeenNthCalledWith(3, "design.import.completed", "design", expect.objectContaining({ dedupeKey: "import:ds_a:job:command:insert_existing" }))
    expect(trackEvent).toHaveBeenNthCalledWith(4, "design.artifact.committed", "design", expect.objectContaining({ dedupeKey: "artifact:ds_a:3" }))
  })
})
