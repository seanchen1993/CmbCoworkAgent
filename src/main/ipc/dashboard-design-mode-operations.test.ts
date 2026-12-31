import { describe, expect, it, vi } from "vitest"
import { buildDesignModeEventQuery, indexFirstDesignSessionCreations, makeMockDesignModeOperations, DESIGN_MODE_EVENT_SOURCE_FIELDS } from "./dashboard-design-mode-operations"
import { aggregateDesignOperations, DESIGN_EVENTS, type DesignEventFact } from "../../shared/design-mode-operations"
import { DASHBOARD_UNCLASSIFIED_ORG } from "./dashboard-org-fields"

vi.mock("electron", () => {
  throw new Error("dashboard-design-mode-operations must not import electron")
})

describe("dashboard design-mode operations contract", () => {
  it("keeps the ES event contract and attribution buckets deterministic", () => {
    const event: DesignEventFact = {
      eventName: DESIGN_EVENTS.sessionCreated,
      eventTime: "2026-12-10T00:00:00Z",
      properties: { designSessionId: "ds_1", requirementAttribution: "requirement_space" }
    }
    const data = aggregateDesignOperations([event], { from: "2026-12-01", to: "2026-12-31" })
    expect(data.totals.sessions).toBe(1)
    expect(data.totals.requirementSpace).toBe(1)
  })

  it("builds the design ES query with stable pagination and enrichment fields", () => {
    const query = buildDesignModeEventQuery([
      { term: { eventCategory: "design" } },
      { terms: { "properties.designSessionId": ["ds_1"] } }
    ], ["2026-12-10T00:00:00Z", "event-1"])
    expect(query).toMatchObject({
      size: 2_000,
      sort: [{ eventTime: "asc" }, { eventId: "asc" }],
      search_after: ["2026-12-10T00:00:00Z", "event-1"],
      query: { bool: { filter: [{ term: { eventCategory: "design" } }, { terms: { "properties.designSessionId": ["ds_1"] } }] } }
    })
    expect(query._source).toEqual(expect.arrayContaining([
      "properties.artifactKind",
      "properties.dedupeKey",
      "properties.designSessionId"
    ]))
    expect(DESIGN_MODE_EVENT_SOURCE_FIELDS).toContain("properties.artifactKind")
  })

  it("maps the unclassified development org to the empty ES org value in the mock", () => {
    const data = makeMockDesignModeOperations(
      { from: "2026-12-01T00:00:00Z", to: "2026-12-31T23:59:59Z" },
      { upperOrgLv1: [DASHBOARD_UNCLASSIFIED_ORG] }
    )
    expect(data.orgs.length).toBeGreaterThan(0)
    expect(data.orgs.some((row) => row.name === "未归类")).toBe(true)
  })

  it("keeps the earliest session creation during metadata enrichment", () => {
    const first: DesignEventFact = {
      eventName: DESIGN_EVENTS.sessionCreated,
      eventTime: "2026-12-01T00:00:00Z",
      properties: { designSessionId: "ds_1", sourceKind: "prompt" }
    }
    const later: DesignEventFact = {
      eventName: DESIGN_EVENTS.sessionCreated,
      eventTime: "2026-12-02T00:00:00Z",
      properties: { designSessionId: "ds_1", sourceKind: "import_html" }
    }
    expect(indexFirstDesignSessionCreations([first, later]).get("ds_1")?.properties.sourceKind).toBe("prompt")
  })
})
