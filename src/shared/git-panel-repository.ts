import type { GitPushRequest } from "./git-push-recovery"

export interface GitPanelRepository {
  path: string
  branch: string | null
  source: "workspace" | "authorized"
}

export interface GitPanelSnapshot {
  panelBindingVersion?: string
  panelRevision?: string
}

export interface GitPanelOperationOptions extends GitPanelSnapshot {
  worktreePath?: string
  panelRepository?: boolean
}

export interface GitPanelPushOptions extends GitPanelOperationOptions {
  approvalRequestId?: string
  pushRequest?: GitPushRequest
}

export interface GitPanelRejectOptions extends GitPanelOperationOptions {
  /** File selections from a scoped panel are already relative to its selected checkout. */
  repositoryRelativePaths?: boolean
}
