/** The live grant belongs to this application run. Enabling control still requires
 * a restart. Disabling it revokes even previously advertised actions immediately. */
let active = false

export function initializeBrowserControl(enabled: boolean): void {
  active = enabled
}

export function isBrowserControlEnabled(): boolean {
  return active
}

export function disableBrowserControl(): void {
  active = false
}

export function requireBrowserControl(): void {
  if (!active) throw new Error("请先开启内置浏览器控制并重启应用")
}
