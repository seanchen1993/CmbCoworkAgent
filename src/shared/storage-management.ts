export interface StorageUsageCategory {
  key: string
  bytes: number
}

export interface StorageLocationUsage {
  /** Consumer names sharing this physical directory, including the independent trace override. */
  stores: string[]
  path: string
  bytes: number
  skippedEntries: number
  includedIn?: string
}

export interface StorageUsageReport {
  root: string
  scannedAt: number
  logicalBytes: number
  uniqueBytes: number
  largestFileBytes: number
  worktreeBlocker?: string
  freeBytes: number | null
  skippedEntries: number
  categories: StorageUsageCategory[]
  /** At most 100 largest identifiable checkpoint families and their associated files. */
  threads: { threadId: string; bytes: number }[]
  ready: { count: number; oldestAt: number | null }
  externalTraces: { path: string; bytes: number; skippedEntries: number } | null
  additionalLocations: StorageLocationUsage[]
}

export interface StorageCleanupPreview {
  token: string
  expiresAt: number
  retentionDays: number
  eligibleCount: number
  eligibleBytes: number
  skippedEntries: number
}

export interface StorageCleanupResult {
  removedCount: number
  /** Logical bytes unlinked by this operation, including any partially completed snapshot. */
  removedBytes: number
  skippedCount: number
  failedCount: number
  freeBytesBefore: number | null
  freeBytesAfter: number | null
}
