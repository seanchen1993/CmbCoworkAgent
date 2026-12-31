export const DESIGN_PAGE_ASSET_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const
export const DESIGN_PAGE_ASSET_MAX_BYTES = 10 * 1024 * 1024
export const DESIGN_PAGE_ASSET_MAX_PIXELS = 40_000_000
export const DESIGN_PAGE_ASSET_MAX_FILES = 8
export const DESIGN_PAGE_ASSET_SESSION_QUOTA = 100 * 1024 * 1024

export type DesignPageAssetRole = "content-image" | "brand-logo" | "product-photo" | "decorative"
export type DesignPageAssetMimeType = (typeof DESIGN_PAGE_ASSET_MIME_TYPES)[number]

export interface ResolvedDesignPageAsset {
  relativeSrc: string
  filename: string
  mimeType: DesignPageAssetMimeType
  width: number
  height: number
  bytes: number
  role?: DesignPageAssetRole
  note?: string
}

export interface DesignPageAssetRef extends ResolvedDesignPageAsset {
  assetId: string
}

export interface DesignPageAsset extends DesignPageAssetRef {
  sha256: string
}

export interface DesignImportPageAssetsRequest {
  sessionId: string
  expectedArtifactRevision: number
  multiple?: boolean
}

export interface DesignImportPageAssetsResult {
  success: boolean
  canceled?: boolean
  assets?: DesignPageAssetRef[]
  error?: string
}
