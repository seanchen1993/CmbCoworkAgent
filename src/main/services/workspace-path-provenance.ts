import type Store from "electron-store"
import { getRendererReadableThreadWorkspacePaths } from "../db"
import { readGlobalWorkspacePathProvenance } from "../storage"
import { canonicalPathKey, readPathProvenance, type PathProvenance } from "./workspace-metadata"

export function findPersistedWorkspacePathProvenance(
  workspacePath: string,
  canonicalPath: string | undefined,
  store?: Pick<Store, "store">
): PathProvenance | undefined {
  if (!canonicalPath) return undefined
  const key = canonicalPathKey(canonicalPath)
  const matches = (source: PathProvenance | undefined) =>
    source !== undefined && canonicalPathKey(source.canonicalPath) === key

  try {
    if (matches(readGlobalWorkspacePathProvenance(store))) {
      return readPathProvenance(workspacePath, { path: workspacePath, canonicalPath })
    }
  } catch {
    // A settings failure does not invalidate database bindings.
  }
  try {
    if (getRendererReadableThreadWorkspacePaths().some(matches)) {
      return readPathProvenance(workspacePath, { path: workspacePath, canonicalPath })
    }
  } catch {
    // Workspace binding itself can proceed without renderer-read provenance.
  }
  return undefined
}
