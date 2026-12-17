// Shared by direct transcript reads and the read-only hydration worker. Private
// attachment snapshots and Bot grants require separate, authorized lookups.
export const THREAD_TRANSCRIPT_COLUMNS = [
  "thread_id", "message_id", "provider_source_id", "provider_occurrence", "role",
  "content_json", "reasoning", "tool_calls_json", "tool_call_id", "name", "status",
  "is_error", "content_priority", "stream_authority", "recovery_integrity", "goal_id",
  "active_window_id", "created_at", "start_at", "end_at", "ordinal", "fork_replay_key"
] as const
