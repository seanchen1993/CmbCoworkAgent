export const DESIGN_ASSET_SCHEME = "design-asset"
export const DESIGN_ASSET_RUNTIME_PATH = "__cmb_runtime__/canvas.js"

export type DesignArtifactPackageSourceKind = "html" | "zip" | "prototype_zip"

export interface DesignArtifactPackageRef {
  version: string
  entryPath: string
  assetCount: number
  sourceKind: DesignArtifactPackageSourceKind
}

export interface DesignPackageStageResult {
  workspacePath?: string
  success: boolean
  canceled?: boolean
  stageId?: string
  sourceKind?: "html" | "zip"
  label?: string
  defaultTitle?: string
  pages?: string[]
  defaultEntryPath?: string
  error?: string
}

export interface DesignPackageStageRequest {
  requestId: string
  workspacePath?: string
  workspaceParentPath?: string
  expectedWorkspaceRevision?: number
  sessionId?: string
}

export interface DesignPackageCommitParams {
  stageId: string
  commandId?: string
  entryPath: string
  sessionId?: string | null
  createNew: boolean
  workspacePath?: string
  designSystemId?: string | null
  preserveComposerDraft?: boolean
  title?: string
}

export type DesignPreviewVariationId = "a" | "b" | null

export interface DesignAssetPreviewTicket {
  variationId?: DesignPreviewVariationId
  url: string
  origin: string
  token: string
  previewInstanceId: string
  revision: number
}
