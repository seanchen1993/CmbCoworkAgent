import {
  aggregateDesignOperations,
  DESIGN_EVENTS,
  type DesignEventFact,
  type DesignOperationsData
} from "../../shared/design-mode-operations"
import { DASHBOARD_UNCLASSIFIED_ORG } from "./dashboard-org-fields"

export interface DesignModeOperationsRange {
  from: string
  to: string
}

export interface DesignModeOperationsOptions {
  upperOrgLv1?: string | string[] | null
}

export const DESIGN_MODE_EVENT_SOURCE_FIELDS = [
  "eventId",
  "eventName",
  "eventTime",
  "userName",
  "sapId",
  "orgName",
  "pathName",
  "upperOrgLv1",
  "upperOrgLv2",
  "properties.designSessionId",
  "properties.runId",
  "properties.jobId",
  "properties.commandId",
  "properties.artifactRevision",
  "properties.artifactKind",
  "properties.sessionKind",
  "properties.sourceKind",
  "properties.importSource",
  "properties.importMode",
  "properties.entrySurface",
  "properties.requirementId",
  "properties.requirementAttribution",
  "properties.durationMs",
  "properties.errorCode",
  "properties.status",
  "properties.dedupeKey"
] as const

export function buildDesignModeEventQuery(
  filter: Record<string, unknown>[],
  searchAfter?: unknown[]
): Record<string, unknown> {
  return {
    size: 2_000,
    query: { bool: { filter } },
    sort: [{ eventTime: "asc" }, { eventId: "asc" }],
    _source: [...DESIGN_MODE_EVENT_SOURCE_FIELDS],
    ...(searchAfter ? { search_after: searchAfter } : {})
  }
}

export function indexFirstDesignSessionCreations(
  events: DesignEventFact[]
): Map<string, DesignEventFact> {
  const byId = new Map<string, DesignEventFact>()
  for (const event of events) {
    const id = event.properties.designSessionId
    if (id && !byId.has(id)) byId.set(id, event)
  }
  return byId
}

function normalizeDesignModeOrgList(value?: string | string[] | null): string[] {
  const raw = Array.isArray(value) ? value : value != null ? [value] : []
  const cleaned = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
  return Array.from(new Set(cleaned))
}

function mockDesignModeCreatedAt(range: DesignModeOperationsRange, fraction: number): string {
  const from = Date.parse(range.from)
  const to = Date.parse(range.to)
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    return new Date(Date.UTC(2026, 5, 1, 2, 0, 0)).toISOString()
  }
  const span = Math.max(to - from, 1)
  const offset = fraction >= 0 ? span * fraction : fraction * Math.max(span, 24 * 60 * 60 * 1000)
  return new Date(from + offset).toISOString()
}

function makeMockDesignModeOrgOptions(): string[] {
  return ["测试 1 部", "开发二部", "平台三部", DASHBOARD_UNCLASSIFIED_ORG]
}

export function makeMockDesignModeOperations(
  range: DesignModeOperationsRange,
  opts?: DesignModeOperationsOptions
): DesignOperationsData {
  const selected = normalizeDesignModeOrgList(opts?.upperOrgLv1)
  const orgs = makeMockDesignModeOrgOptions()
  const events: DesignEventFact[] = []
  for (let index = 0; index < 72; index++) {
    const org = orgs[index % orgs.length]
    if (selected.length && !selected.includes(org)) continue
    const id = `mock-design-${index + 1}`
    const time = mockDesignModeCreatedAt(range, (index + 1) / 74)
    const base = {
      eventTime: time,
      userName: `设计用户${(index % 10) + 1}`,
      sapId: `mock-design-user-${(index % 10) + 1}`,
      upperOrgLv1: org === DASHBOARD_UNCLASSIFIED_ORG ? "" : org,
      properties: {
        designSessionId: id,
        sessionKind: index % 3 === 0 ? "canvas" : "prompt",
        sourceKind: index % 3 === 0 ? "blank_canvas" : "prompt",
        entrySurface: index % 2 ? "independent" : "local_requirement",
        requirementAttribution: index % 2 ? "independent" : "local_requirement"
      }
    }
    events.push({ ...base, eventName: DESIGN_EVENTS.sessionCreated })
    events.push({
      ...base,
      eventName: DESIGN_EVENTS.runStarted,
      properties: { ...base.properties, runId: `${id}:run` }
    })
    events.push({
      ...base,
      eventName: index % 7 === 0 ? DESIGN_EVENTS.runFailed : DESIGN_EVENTS.runCompleted,
      properties: { ...base.properties, runId: `${id}:run` }
    })
    events.push({
      ...base,
      eventName: DESIGN_EVENTS.artifactCommitted,
      properties: { ...base.properties, artifactRevision: 1, artifactKind: "generated" }
    })
    if (index % 4 === 0) {
      events.push({
        ...base,
        eventName: DESIGN_EVENTS.importCompleted,
        properties: {
          ...base.properties,
          jobId: `${id}:job`,
          importMode: "new_session",
          importSource: "html"
        }
      })
    }
  }
  return aggregateDesignOperations(events, range)
}
