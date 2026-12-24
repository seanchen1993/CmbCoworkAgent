export type KnowledgeBaseVisibility = "visible" | "unavailable"
export type KnowledgeBaseType = 0 | 1
export type KnowledgeWorkspaceRole = "read" | "write"
export type KnowledgeWorkspaceStatus = "not_downloaded" | "success" | "failed" | "blocked"

export function knowledgeLoginUrl(repoUrl: string): URL | null {
  const url = URL.parse(repoUrl)
  return url?.protocol === "https:" && !url.username && !url.password ? url : null
}

export interface KnowledgeGitLogin {
  operationId: string
  mode: "system" | "terminal" | "terminal-basic"
  repoUrl: string
}

export type KnowledgeAuthIssue = "required" | "rejected"

export interface KnowledgeWorkspaceState {
  authIssue?: KnowledgeAuthIssue
  role: KnowledgeWorkspaceRole
  status: KnowledgeWorkspaceStatus
  lastError: string | null
}

export interface KnowledgeBaseStateItem {
  idKey: string
  type: "public"
  knowledgeType: KnowledgeBaseType
  name: string
  description: string
  ownerId: string
  ownerName: string
  repoUrl: string
  sshUrl: string | null
  gitRef: string
  visibility: KnowledgeBaseVisibility
  lastSuccessfulSyncAt?: string
  workspaces: KnowledgeWorkspaceState[]
}

export function knowledgeCredentialTarget(item: KnowledgeBaseStateItem): URL | null {
  return item.visibility === "visible" &&
    item.workspaces.some((workspace) => workspace.status === "failed")
    ? knowledgeLoginUrl(item.repoUrl)
    : null
}

export interface KnowledgeBaseState {
  schemaVersion: 1
  knowledgeBases: KnowledgeBaseStateItem[]
}

export interface KnowledgeWorkspaceListItem extends KnowledgeWorkspaceState {
  localPath: string
  localValid: boolean
  inUse: boolean
  syncing: boolean
}

export interface KnowledgeBaseListItem extends KnowledgeBaseStateItem {
  workspaces: KnowledgeWorkspaceListItem[]
  /** In-memory preview revision after processing write workspace synchronization. */
  previewRevision: number
  /** Write workspace path for knowledge base previews and opening the folder. */
  localPath: string
  localValid: boolean
}

export interface KnowledgeBaseListResult {
  ready: boolean
  knowledgeBases: KnowledgeBaseListItem[]
  refreshing: boolean
  syncingIds: string[]
  writeSyncingIds: string[]
  deletingId: string | null
  queryError: string | null
}

export interface KnowledgeWorkspaceSyncResult {
  authIssue?: KnowledgeAuthIssue
  role: KnowledgeWorkspaceRole
  status: "downloaded" | "up_to_date" | "paused" | "failed"
  message: string
}

export interface KnowledgeBaseSyncResult {
  idKey: string
  status: "downloaded" | "up_to_date" | "paused" | "partial" | "failed" | "cancelled"
  message: string
  credentialsNotSaved?: true
  workspaces: KnowledgeWorkspaceSyncResult[]
}

export interface KnowledgeDepositionWorkspace {
  path: string
  warning?: string
}
