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

export interface ThreadLibraryState {
  defaultRoot: string
  libraries: { root: string; online: boolean }[]
  retainedCopies: string[]
  abandoned: { id: string; target: string; kind: "source" | "destination"; sources: string[] }[]
}

export interface ThreadStorageUsage {
  id: string
  title: string
  bytes: number
  root: string
  blocker?: string
}

export interface StorageSettingsApi {
  threadLibraries(): Promise<ThreadLibraryState>
  registerLibrary(): Promise<void>
  defaultLibrary(root: string): Promise<void>
  listThreadStorage(): Promise<ThreadStorageUsage[]>
  moveThreads(ids: string[], target: string): Promise<void>
  keepThreadCopies(id: string): Promise<void>
  cleanThreadReceipt(id: string): Promise<void>
  managedMoves(): import("./managed-storage-path").ManagedStorageMove[]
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
