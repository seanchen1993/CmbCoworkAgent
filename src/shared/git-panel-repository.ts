import type { GitPushRequest } from "./git-push-recovery"
import type { GitPanelFileSummary } from "./git-panel-change-metadata"

export interface GitPanelRepository {
  path: string
  branch: string | null
  source: "workspace" | "authorized" | "bot-work"
}

export interface GitPanelSnapshot {
  panelBindingVersion?: string
  panelRevision?: string
}

export interface GitPanelOperationOptions extends GitPanelSnapshot {
  designReviewId?: string
  designPush?: boolean
  designAutoApproved?: boolean
  worktreePath?: string
  /** Preview only, never accepted as a write authorization. */
  botWorkRepository?: boolean
  panelRepository?: boolean
  knowledgeBaseId?: string
}

export interface GitPanelPushOptions extends GitPanelOperationOptions {
  approvalRequestId?: string
  pushRequest?: GitPushRequest
}

export interface GitPanelRejectOptions extends GitPanelOperationOptions {
  /** File selections from a scoped panel are already relative to its selected checkout. */
  repositoryRelativePaths?: boolean
}

export interface ManualCommitScope {
  worktreePath: string
  panelRepository?: boolean
}

export interface ManualCommitFiles extends GitPanelSnapshot {
  success: boolean
  files: GitPanelFileSummary[]
  branch?: string
  panelCardNumber?: string
  error?: string
}

export interface GitPanelCommitOptions extends GitPanelOperationOptions {
  manualCommitSelection?: boolean
  agentInitiated?: boolean
  approvalRequestId?: string
  commitBindingVersion?: string
  commitPreviewRevision?: string
}

export interface GitPanelCommitResult {
  success: boolean
  commitSha?: string
  error?: string
  warning?: string
}
