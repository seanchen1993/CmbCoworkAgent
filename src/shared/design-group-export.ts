import type { DesignPageRole } from "./design-group-route"

export interface DesignGroupExportRequest {
  groupId: string
  format: "zip" | "folder"
  destinationPath?: string
}

export interface DesignGroupDeliverable {
  id?: string
  groupId?: string
  relativePath: string
  mimeType: string
  contentHash?: string
  sourceRunId?: string
  content?: string
  createdAt?: number
  updatedAt?: number
}

export interface DesignGroupExportManifest {
  groupId: string
  revision: string
  routes: Array<{
    routePath: string
    sessionId: string
    pageRole: DesignPageRole
  }>
  deliverables: DesignGroupDeliverable[]
}

export interface DesignGroupExportResult {
  success: boolean
  format: "zip" | "folder"
  filePath?: string
  folderPath?: string
  canceled?: boolean
  manifest?: DesignGroupExportManifest
  error?: string
}
