/** Safe, bounded design-mode operational facts. Never include prompt or document contents. */
export const DESIGN_EVENTS = {
  sessionCreated: "design.session.created",
  runStarted: "design.run.started",
  runCompleted: "design.run.completed",
  runFailed: "design.run.failed",
  runCancelled: "design.run.cancelled",
  runInterrupted: "design.run.interrupted",
  importCompleted: "design.import.completed",
  artifactCommitted: "design.artifact.committed",
  sessionDeleted: "design.session.deleted",
  goalStarted: "design.goal.started",
  goalStageCompleted: "design.goal.stage_completed",
  goalPaused: "design.goal.paused",
  goalResumed: "design.goal.resumed",
  goalBlocked: "design.goal.blocked",
  goalCompleted: "design.goal.completed",
  goalCheckpointCreated: "design.goal.checkpoint_created"
} as const

export type DesignEventName = (typeof DESIGN_EVENTS)[keyof typeof DESIGN_EVENTS]
export type DesignSessionKind = "prompt" | "canvas" | "import" | "group" | "unknown"
export type DesignImportMode = "new_session" | "insert_existing"
export type DesignRequirementAttribution = "local_requirement" | "requirement_space" | "independent"

export interface DesignTelemetryContext {
  entrySurface?: string
  requirementId?: string
  requirementAttribution?: DesignRequirementAttribution
}

export interface DesignEventFact {
  eventName: string
  eventTime: string
  eventId?: string
  userName?: string
  sapId?: string
  orgName?: string
  pathName?: string
  upperOrgLv1?: string
  upperOrgLv2?: string
  properties: {
    designSessionId?: string
    runId?: string
    jobId?: string
    commandId?: string
    artifactRevision?: number
    artifactKind?: string
    sessionKind?: DesignSessionKind | string
    sourceKind?: string
    importSource?: string
    importMode?: DesignImportMode | string
    entrySurface?: string
    requirementId?: string
    requirementAttribution?: DesignRequirementAttribution | string
    dedupeKey?: string
    durationMs?: number
    errorCode?: string
    status?: string
    goalId?: string
    mode?: "html" | "vector" | string
    stage?: string
    turnsUsed?: number
    revision?: number
    verdict?: string
  }
}

export interface DesignOperationCounts {
  sessions: number
  runs: number
  completedRuns: number
  failedRuns: number
  cancelledRuns: number
  interruptedRuns: number
  imports: number
  newSessionImports: number
  insertExistingImports: number
  artifacts: number
  localRequirement: number
  requirementSpace: number
  independent: number
}

export interface DesignSessionDetail {
  id: string
  time: string | null
  user: string | null
  org: string | null
  sessionKind: string | null
  sourceKind: string | null
  entrySurface: string | null
  requirementAttribution: string | null
  deleted: boolean
  artifacts: number
  runs: number
}

export interface DesignUserDetail extends DesignOperationCounts { id: string; name: string }
export interface DesignOrgDetail extends DesignOperationCounts { name: string }
export interface DesignRankingRow { id: string; name: string; count: number }

export interface DesignOperationsData {
  totals: DesignOperationCounts
  users: DesignRankingRow[]
  orgs: Array<{ name: string; count: number }>
  sourceModes: Array<{ name: string; count: number }>
  userDetails: DesignUserDetail[]
  orgDetails: DesignOrgDetail[]
  sessionDetails: DesignSessionDetail[]
}

const emptyCounts = (): DesignOperationCounts => ({
  sessions: 0, runs: 0, completedRuns: 0, failedRuns: 0, cancelledRuns: 0,
  interruptedRuns: 0, imports: 0, newSessionImports: 0, insertExistingImports: 0,
  artifacts: 0, localRequirement: 0,
  requirementSpace: 0, independent: 0
})
const idOf = (event: DesignEventFact): string => event.properties.designSessionId?.trim() || "unknown"
const userOf = (event: DesignEventFact): string => event.sapId?.trim() || event.userName?.trim() || "unknown"
const orgOf = (event: DesignEventFact): string => event.upperOrgLv1?.trim() || event.orgName?.trim() || "未归类"
const attributionOf = (event: DesignEventFact): keyof Pick<DesignOperationCounts, "localRequirement" | "requirementSpace" | "independent"> => {
  const value = event.properties.requirementAttribution || (event.properties.entrySurface === "requirement_space" ? "requirement_space" : undefined)
  return value === "local_requirement" ? "localRequirement" : value === "requirement_space" ? "requirementSpace" : "independent"
}

/** Aggregate by stable session/run/artifact keys. Deletion is lifecycle-only. */
export function aggregateDesignOperations(events: DesignEventFact[], range: { from: string; to: string }): DesignOperationsData {
  const from = Date.parse(range.from), to = Date.parse(range.to)
  const inRange = (event: DesignEventFact) => { const at = Date.parse(event.eventTime); return at >= from && at <= to }
  const totals = emptyCounts()
  const sessions = new Map<string, DesignSessionDetail>()
  const users = new Map<string, DesignUserDetail>()
  const orgs = new Map<string, DesignOrgDetail>()
  const seen = new Set<string>()
  const count = (event: DesignEventFact, key: keyof DesignOperationCounts, dedup: string): boolean => {
    if (seen.has(dedup)) return false
    seen.add(dedup)
    totals[key]++
    const userId = userOf(event), org = orgOf(event)
    const user = users.get(userId) ?? { id: userId, name: event.userName?.trim() || userId, ...emptyCounts() }
    user[key]++
    users.set(userId, user)
    const orgRow = orgs.get(org) ?? { name: org, ...emptyCounts() }
    orgRow[key]++
    orgs.set(org, orgRow)
    return true
  }
  for (const event of events) {
    if (!inRange(event)) continue
    const id = idOf(event)
    if (id !== "unknown") {
      const row = sessions.get(id) ?? { id, time: event.eventTime, user: event.userName?.trim() || event.sapId?.trim() || null, org: orgOf(event), sessionKind: null, sourceKind: null, entrySurface: null, requirementAttribution: null, deleted: false, artifacts: 0, runs: 0 }
      row.entrySurface ||= event.properties.entrySurface?.trim() || null
      row.requirementAttribution ||= event.properties.requirementAttribution?.trim() || null
      if (event.properties.sessionKind) row.sessionKind = event.properties.sessionKind
      if (event.properties.sourceKind) row.sourceKind = event.properties.sourceKind
      if (event.eventName === DESIGN_EVENTS.sessionCreated) row.sessionKind ||= event.properties.sessionKind || null
      if (event.eventName === DESIGN_EVENTS.sessionDeleted) row.deleted = true
      sessions.set(id, row)
    }
    switch (event.eventName) {
      case DESIGN_EVENTS.sessionCreated: {
        if (count(event, "sessions", event.properties.dedupeKey || `session:${id}`)) {
          const attribution = attributionOf(event)
          totals[attribution]++
          users.get(userOf(event))![attribution]++
          orgs.get(orgOf(event))![attribution]++
        }
        break
      }
      case DESIGN_EVENTS.runStarted:
        if (count(event, "runs", event.properties.dedupeKey || `run:${id}:${event.properties.runId || "unknown"}:${event.eventName}`)) {
          const row = sessions.get(id)
          if (row) row.runs++
        }
        break
      case DESIGN_EVENTS.runCompleted: count(event, "completedRuns", event.properties.dedupeKey || `run:${id}:${event.properties.runId || "unknown"}:${event.eventName}`); break
      case DESIGN_EVENTS.runFailed: count(event, "failedRuns", event.properties.dedupeKey || `run:${id}:${event.properties.runId || "unknown"}:${event.eventName}`); break
      case DESIGN_EVENTS.runCancelled: count(event, "cancelledRuns", event.properties.dedupeKey || `run:${id}:${event.properties.runId || "unknown"}:${event.eventName}`); break
      case DESIGN_EVENTS.runInterrupted: count(event, "interruptedRuns", event.properties.dedupeKey || `run:${id}:${event.properties.runId || "unknown"}:${event.eventName}`); break
      case DESIGN_EVENTS.importCompleted: {
        const importKey = event.properties.dedupeKey || `import:${id}:${event.properties.jobId || "unknown"}:${event.properties.commandId || "unknown"}:${event.properties.importMode || "unknown"}`
        if (count(event, "imports", importKey)) {
          const breakdown = event.properties.importMode === "new_session" ? "newSessionImports" : event.properties.importMode === "insert_existing" ? "insertExistingImports" : null
          if (breakdown) {
            totals[breakdown]++
            users.get(userOf(event))![breakdown]++
            orgs.get(orgOf(event))![breakdown]++
          }
        }
        break
      }
      case DESIGN_EVENTS.artifactCommitted:
        if (count(event, "artifacts", event.properties.dedupeKey || `artifact:${id}:${event.properties.artifactRevision ?? "unknown"}`)) {
          const row = sessions.get(id)
          if (row) row.artifacts++
        }
        break
    }
  }
  const sourceModes = new Map<string, number>()
  for (const row of sessions.values()) {
    const name = row.sourceKind || row.sessionKind || "unknown"
    sourceModes.set(name, (sourceModes.get(name) ?? 0) + 1)
  }
  return {
    totals,
    users: [...users.values()].sort((a, b) => b.sessions - a.sessions || a.id.localeCompare(b.id)).map(({ id, name, sessions }) => ({ id, name, count: sessions })),
    orgs: [...orgs.values()].sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name)).map(({ name, sessions }) => ({ name, count: sessions })),
    sourceModes: [...sourceModes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count })),
    userDetails: [...users.values()].sort((a, b) => b.sessions - a.sessions || a.id.localeCompare(b.id)),
    orgDetails: [...orgs.values()].sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name)),
    sessionDetails: [...sessions.values()].sort((a, b) => (b.time || "").localeCompare(a.time || "") || a.id.localeCompare(b.id))
  }
}

export function enrichDesignEventMetadata(event: DesignEventFact, context?: DesignTelemetryContext): DesignEventFact {
  if (!context) return event
  return { ...event, properties: { ...event.properties, ...(context.entrySurface ? { entrySurface: context.entrySurface } : {}), ...(context.requirementId ? { requirementId: context.requirementId } : {}), ...(context.requirementAttribution ? { requirementAttribution: context.requirementAttribution } : {}) } }
}
