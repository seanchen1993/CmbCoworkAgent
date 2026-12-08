import type { ManagedStorageMove } from "../../shared/managed-storage-path"
import { windowsStorageLocation } from "../storage-management/runtime-location"

export function activeManagedStorageMoves(): ManagedStorageMove[] {
  return process.platform === "win32" ? (windowsStorageLocation().managedMoves ?? []) : []
}
