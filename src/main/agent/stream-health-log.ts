import type { DecisionObservation } from "../decision/policy"
import type { DetectorKind } from "./stream-health-guard"

type StreamEvent =
  | "local_hit"
  | "review_started"
  | "fallback"
  | "discard"
  | "retry"
  | "recovered"
  | "retry_exhausted"

interface Fields {
  streamId: string
  detector?: DetectorKind
  lane?: string
  windowChars?: number
  brokenChars?: number
  compressionRatio?: number
  localWouldAbort?: boolean
  reason?: string
  actionSource?: "model" | "local_rule"
  action?: "abort" | "allow"
  stepRetries?: number
  maxStepRetries?: number
  turnRetries?: number
  maxTurnRetries?: number
}

// Shared by the streams of one turn, including its resends and child runs.
// Only pass diagnostic fields here, never a stream hit (it contains text).
export class StreamHealthLog {
  private readonly counts = {
    garbledHits: 0,
    repetitionHits: 0,
    modelReviews: 0,
    modelAllows: 0,
    modelAborts: 0,
    fallbacks: 0,
    discards: 0,
    retries: 0,
    recoveries: 0,
    retryExhausted: false
  }
  private pending = 0
  private closing = false
  private finished = false

  constructor(
    readonly ids: { threadId: string; runId: string },
    private readonly mode: DecisionObservation["mode"]
  ) {}

  record(event: StreamEvent, fields: Fields): void {
    const counts = this.counts
    if (event === "local_hit") {
      if (fields.detector === "garbled") counts.garbledHits++
      else counts.repetitionHits++
    } else if (event === "review_started") {
      counts.modelReviews++
      this.pending++
    } else if (event === "fallback") counts.fallbacks++
    else if (event === "discard") counts.discards++
    else if (event === "retry") counts.retries++
    else if (event === "recovered") counts.recoveries++
    else if (event === "retry_exhausted") counts.retryExhausted = true
    console.info("[Decision]", {
      timestamp: Date.now(),
      policyId: "stream_health",
      ...this.ids,
      mode: this.mode,
      event,
      ...fields,
      hitCount: counts.garbledHits + counts.repetitionHits,
      reviewCount: counts.modelReviews
    })
  }

  reviewed(result: DecisionObservation): void {
    if (result.source === "model" && result.reason !== "refusal") {
      if (result.action === "abort") this.counts.modelAborts++
      else this.counts.modelAllows++
    }
    this.pending--
    if (this.closing) this.finish()
  }

  // Shadow reviews can settle after the turn. Never delay the next turn for logging.
  finish(): void {
    this.closing = true
    if (this.finished || this.pending) return
    this.finished = true
    const { garbledHits, repetitionHits, discards } = this.counts
    if (!garbledHits && !repetitionHits && !discards) return
    console.info("[Decision]", {
      timestamp: Date.now(),
      policyId: "stream_health",
      ...this.ids,
      mode: this.mode,
      event: "turn_summary",
      ...this.counts
    })
  }
}
