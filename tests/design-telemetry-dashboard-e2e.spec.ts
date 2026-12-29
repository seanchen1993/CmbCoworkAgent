import assert from "node:assert/strict"
import { setEventReporter, getEventReporter, type CoworkEvent } from "../src/main/services/event-reporter"
import { createDesignModeTelemetry } from "../src/main/services/design/design-mode-telemetry"
import { aggregateDesignOperations, DESIGN_EVENTS, type DesignEventFact } from "../src/shared/design-mode-operations"

async function main() {
  const captured: CoworkEvent[] = []
  const previous = getEventReporter()
  setEventReporter({
    async report(event) {
      captured.push(event)
      return { ok: true, status: 200 }
    }
  })
  try {
  const telemetry = createDesignModeTelemetry()
  const context = {
    designSessionId: "ds_telemetry_e2e",
    sessionKind: "group",
    sourceKind: "import_html",
    entrySurface: "requirement_space",
    requirementId: "req-1",
    requirementAttribution: "requirement_space" as const
  }
  telemetry.sessionCreated(context)
  telemetry.sessionCreated(context)
  telemetry.artifactCommitted({ ...context, artifactRevision: 1, artifactKind: "group_expansion" })
  await new Promise((resolve) => setImmediate(resolve))

  const created = captured.filter((event) => event.eventName === DESIGN_EVENTS.sessionCreated)
  assert.equal(created.length, 2)
  assert.equal(created[0]?.properties?.dedupeKey, "session:ds_telemetry_e2e")
  assert.equal(created[0]?.properties?.entrySurface, "requirement_space")
  assert.equal(created[0]?.properties?.requirementAttribution, "requirement_space")
  assert.equal(captured.find((event) => event.eventName === DESIGN_EVENTS.artifactCommitted)?.properties?.artifactKind, "group_expansion")

  const events: DesignEventFact[] = [
    ...created.map((event, index) => ({
      eventName: event.eventName,
      eventTime: `2026-12-26T00:00:0${index}Z`,
      userName: "设计用户",
      sapId: "100001",
      orgName: "设计部",
      upperOrgLv1: "设计中心",
      properties: event.properties ?? {}
    })),
    {
      eventName: DESIGN_EVENTS.artifactCommitted,
      eventTime: "2026-12-26T00:00:02Z",
      userName: "设计用户",
      sapId: "100001",
      upperOrgLv1: "设计中心",
      properties: {
        designSessionId: "ds_telemetry_e2e",
        artifactRevision: 1,
        artifactKind: "group_expansion",
        dedupeKey: "artifact:ds_telemetry_e2e:1"
      }
    },
    {
      eventName: DESIGN_EVENTS.sessionCreated,
      eventTime: "2026-12-01T00:00:00Z",
      properties: { designSessionId: "outside-range", dedupeKey: "session:outside-range" }
    }
  ]
  const operations = aggregateDesignOperations(events, { from: "2026-12-25T00:00:00Z", to: "2026-12-27T00:00:00Z" })
  assert.equal(operations.totals.sessions, 1)
  assert.equal(operations.totals.artifacts, 1)
  assert.equal(operations.totals.requirementSpace, 1)
  assert.equal(operations.users[0]?.name, "设计用户")
  assert.equal(operations.orgs[0]?.name, "设计中心")
  console.log("design telemetry and dashboard E2E passed")
  } finally {
    setEventReporter(previous)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
