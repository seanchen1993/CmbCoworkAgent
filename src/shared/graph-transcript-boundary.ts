// The Goal marker also appears in checkpoints written by older builds.
export const GOAL_CONTINUATION_BOUNDARY_METADATA_KEY = "cmb_internal_goal_continuation_boundary"
export const NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY =
  "cmb_internal_notification_transcript_boundary"
export const INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY =
  "cmb_internal_initial_notification_transcript_boundary"
// Only the graph input that starts a detached notification gets this namespace.
export const INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX = "notification-boundary:"
// Desktop notification model executions use the same ID for live and saved assistant rows.
export const NOTIFICATION_ASSISTANT_ID_PREFIX = "cmb-notification-assistant:"

export function hasScopedGraphTranscriptBoundary(
  metadata: Record<string, unknown> | undefined
): boolean {
  return (
    metadata?.[GOAL_CONTINUATION_BOUNDARY_METADATA_KEY] === true ||
    metadata?.[NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY] === true
  )
}
