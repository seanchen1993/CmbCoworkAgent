export interface GitPushRequest {
  retryId?: string
  mode?: "system" | "terminal" | "terminal-basic"
  operationId?: string
}

export type GitPushFailureKind =
  | "auth-required"
  | "auth-failed"
  | "permission"
  | "protected"
  | "submodule-unpublished"
  | "non-fast-forward"
  | "partial"
  | "network"
  | "unknown-result"
  | "cancelled"
  | "stale"
  | "busy"
  | "failed"

export interface GitPushOutcome {
  success: boolean
  error?: string
  kind?: GitPushFailureKind
  retryId?: string
}
