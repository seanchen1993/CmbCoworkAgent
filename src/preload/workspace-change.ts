import {
  normalizeWorkspaceFilesChangedPayload,
  type WorkspaceFilesChangedPayload
} from "../shared/workspace-files-changed"

// Each subscriber shares ipcRenderer's event emitter. Keep one bad listener
// from interrupting delivery to the remaining panels.
export async function deliverWorkspaceChange(
  data: unknown,
  callback: (data: WorkspaceFilesChangedPayload) => void
): Promise<void> {
  try {
    const payload = normalizeWorkspaceFilesChangedPayload(data)
    if (payload) await callback(payload)
  } catch {
    console.error("[WindowHealth] workspace listener failed")
  }
}
