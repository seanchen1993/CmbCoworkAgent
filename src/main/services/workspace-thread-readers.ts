import type { BrowserWindow } from "electron"
import type { Worker } from "node:worker_threads"

type WorkbenchWindow = Pick<BrowserWindow, "isDestroyed" | "isVisible" | "isMinimized">
type IdleReaderState = "unbound" | "visible" | "hidden"

let getIdleState: (() => IdleReaderState) | undefined
const releasedDatabases = new WeakSet<Worker>()

export function configureWorkspaceThreadReaders(
  getWindow: () => WorkbenchWindow | null,
  hasActiveWorkspaceWatcher: () => boolean
): void {
  getIdleState = () => {
    if (!hasActiveWorkspaceWatcher()) return "unbound"
    const window = getWindow()
    if (!window || window.isDestroyed()) return "unbound"
    return window.isVisible() && !window.isMinimized() ? "visible" : "hidden"
  }
}

/** A bound workspace can read in the background or immediately after restore. */
export function retainIdleWorkspaceThreadReader(worker: Worker): boolean {
  const state = getIdleState?.()
  if (!state || state === "unbound") return false
  if (state === "hidden" && !releasedDatabases.has(worker)) {
    // The reader releases SQLite pages and handles, retaining only its loaded code.
    // Reads and release travel on the same port. The next read reopens its own path.
    try {
      worker.postMessage({ type: "release-database" })
    } catch {
      // A broken port cannot serve the next read. Let the owner retire it now.
      return false
    }
    releasedDatabases.add(worker)
    worker.once("message", () => releasedDatabases.delete(worker))
  }
  return true
}
