import { trackEvent } from "../event-reporter"
import {
  DESIGN_EVENTS,
  type DesignEventName,
  type DesignTelemetryContext,
  type DesignImportMode,
  type DesignSessionKind
} from "../../../shared/design-mode-operations"

export interface DesignModeTelemetryBase extends DesignTelemetryContext {
  designSessionId: string
  sessionKind?: DesignSessionKind | string
  sourceKind?: string
}

export interface DesignModeTelemetry {
  sessionCreated(input: DesignModeTelemetryBase & { sourceKind?: string }): void
  runStarted(input: DesignModeTelemetryBase & { runId: string }): void
  runFinished(input: DesignModeTelemetryBase & { runId: string; status: "completed" | "failed" | "cancelled" | "interrupted"; durationMs?: number; errorCode?: string }): void
  importCompleted(input: DesignModeTelemetryBase & { requestId?: string; jobId?: string; commandId?: string; importSource?: string; importMode: DesignImportMode }): void
  artifactCommitted(input: DesignModeTelemetryBase & { artifactRevision: number; artifactKind?: string }): void
  sessionDeleted(input: DesignModeTelemetryBase): void
}

const safe = (value: unknown, max = 160): string | undefined => {
  if (typeof value !== "string") return undefined
  const result = Array.from(value.trim())
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join("")
    .slice(0, max)
  return result || undefined
}
const safeContext = (input: DesignModeTelemetryBase) => ({
  ...(safe(input.entrySurface) ? { entrySurface: safe(input.entrySurface) } : {}),
  ...(safe(input.requirementId) ? { requirementId: safe(input.requirementId) } : {}),
  ...(safe(input.requirementAttribution) ? { requirementAttribution: safe(input.requirementAttribution) } : {})
})

function emit(eventName: DesignEventName, input: DesignModeTelemetryBase, extra: Record<string, unknown> = {}): void {
  try {
    const properties = {
      designSessionId: safe(input.designSessionId, 120),
      ...(safe(input.sessionKind) ? { sessionKind: safe(input.sessionKind) } : {}),
      ...(safe(input.sourceKind) ? { sourceKind: safe(input.sourceKind) } : {}),
      ...safeContext(input),
      ...extra
    }
    if (!properties.designSessionId) return
    trackEvent(eventName, "design", properties)
  } catch (error) {
    console.warn(`[DesignTelemetry] suppressed emission failure: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const stablePart = (value: unknown, fallback = "unknown"): string =>
  safe(value, 120) || fallback

export function createDesignModeTelemetry(): DesignModeTelemetry {
  return {
    sessionCreated(input) {
      const sessionId = stablePart(input.designSessionId)
      emit(DESIGN_EVENTS.sessionCreated, input, { dedupeKey: `session:${sessionId}` })
    },
    runStarted(input) {
      const sessionId = stablePart(input.designSessionId)
      const runId = stablePart(input.runId)
      emit(DESIGN_EVENTS.runStarted, input, { runId, dedupeKey: `run:${sessionId}:${runId}:${DESIGN_EVENTS.runStarted}` })
    },
    runFinished(input) {
      const name = input.status === "completed" ? DESIGN_EVENTS.runCompleted : input.status === "failed" ? DESIGN_EVENTS.runFailed : input.status === "cancelled" ? DESIGN_EVENTS.runCancelled : DESIGN_EVENTS.runInterrupted
      const sessionId = stablePart(input.designSessionId)
      const runId = stablePart(input.runId)
      emit(name, input, { runId, dedupeKey: `run:${sessionId}:${runId}:${name}`, ...(Number.isFinite(input.durationMs) ? { durationMs: Math.max(0, Math.min(input.durationMs!, 86_400_000)) } : {}), ...(safe(input.errorCode, 80) ? { errorCode: safe(input.errorCode, 80) } : {}) })
    },
    importCompleted(input) {
      const fallbackRequestId = safe(input.requestId, 120)
      const sessionId = stablePart(input.designSessionId)
      const jobId = safe(input.jobId, 120) || fallbackRequestId || "unknown"
      const commandId = safe(input.commandId, 120) || fallbackRequestId || "unknown"
      emit(DESIGN_EVENTS.importCompleted, input, {
        jobId,
        commandId,
        importSource: safe(input.importSource, 80),
        importMode: input.importMode,
        dedupeKey: `import:${sessionId}:${jobId}:${commandId}:${input.importMode}`
      })
    },
    artifactCommitted(input) {
      const sessionId = stablePart(input.designSessionId)
      const artifactRevision = Math.max(0, Math.floor(input.artifactRevision))
      emit(DESIGN_EVENTS.artifactCommitted, input, { artifactRevision, artifactKind: safe(input.artifactKind, 80) || "design", dedupeKey: `artifact:${sessionId}:${artifactRevision}` })
    },
    sessionDeleted(input) {
      const sessionId = stablePart(input.designSessionId)
      emit(DESIGN_EVENTS.sessionDeleted, input, { dedupeKey: `session:${sessionId}` })
    }
  }
}

export const designModeTelemetry = createDesignModeTelemetry()
