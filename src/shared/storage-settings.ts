import type {
  StorageCleanupPreview,
  StorageCleanupResult,
  StorageUsageReport
} from "./storage-management"

export interface StorageSettingsState {
  root: string
  source: "environment" | "selection" | "default"
  windows: boolean
  profile: string
  temporary: string
  oldCopies: { id: string; source: string; remainingFiles?: number }[]
  migration: {
    phase: string
    source?: string
    target?: string
    remainingFiles?: number
    error?: string
    warning?: string
  }
}

export interface StorageSettingsApi {
  requirementMoves(): import("./requirement-storage-path").RequirementStorageMove[]
  state(): Promise<StorageSettingsState>
  scan(): Promise<StorageUsageReport>
  cancelScan(): Promise<void>
  previewCleanup(): Promise<StorageCleanupPreview>
  clean(token: string): Promise<StorageCleanupResult | null>
  move(): Promise<void>
  cancelMove(): Promise<void>
  release(id: string): Promise<{
    removedFiles: number
    releasedBytes: number
    preservedFiles: number
    unverifiedTargetFiles: number
  } | null>
}
