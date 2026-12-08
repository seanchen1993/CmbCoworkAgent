import type { BrowserWindow } from "electron"

type WorkbenchWindow = Pick<BrowserWindow, "isDestroyed" | "isVisible" | "isMinimized">

let keepWarm: (() => boolean) | undefined

/** Only the two existing workbench readers consult this check, at idle expiry. */
export function configureForegroundThreadReaders(
  getWindow: () => WorkbenchWindow | null,
  hasActiveWorkspaceWatcher: () => boolean
): void {
  keepWarm = () => {
    if (!hasActiveWorkspaceWatcher()) return false
    const window = getWindow()
    return Boolean(window && !window.isDestroyed() && window.isVisible() && !window.isMinimized())
  }
}

export function shouldKeepForegroundThreadReaders(): boolean {
  return keepWarm?.() ?? false
}
