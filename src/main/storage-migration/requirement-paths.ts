import {
  relocateRequirementPath,
  type RequirementStorageMove
} from "../../shared/requirement-storage-path"
import { windowsStorageLocation } from "../storage-management/runtime-location"

export function activeRequirementStorageMoves(): RequirementStorageMove[] {
  return process.platform === "win32" ? (windowsStorageLocation().requirementMoves ?? []) : []
}

export function relocateStoredRequirementPath(path: string, requirementId: string): string {
  return relocateRequirementPath(path, requirementId, activeRequirementStorageMoves())
}
