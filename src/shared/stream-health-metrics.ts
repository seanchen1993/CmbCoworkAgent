export const STREAM_HEALTH_EVENT = "agent.stream_health.turn_summary"

export const STREAM_HEALTH_COUNT_KEYS = [
  "repetitionHits",
  "garbledHits",
  "repetitionRetries",
  "garbledRetries",
  "modelAllows",
  "modelAborts"
] as const

export type StreamHealthCountKey = (typeof STREAM_HEALTH_COUNT_KEYS)[number]
export type StreamHealthCounts = Record<StreamHealthCountKey, number>
export type StreamHealthMetric = StreamHealthCountKey | "modelReviews"

export type StreamHealthCursor = [number, string]

export interface StreamHealthRow {
  traceId: string
  eventTime: string
  userName: string
  count: number
}

export interface StreamHealthPage {
  rows: StreamHealthRow[]
  nextCursor?: StreamHealthCursor
}
