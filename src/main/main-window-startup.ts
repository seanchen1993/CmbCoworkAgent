import type { BrowserWindow } from "electron"
import type { UserInfoConfig } from "./storage"

export function enterpriseLoginPageUrl(loginEnvironment: string | undefined): string {
  const callback = `https://cmbdevclawweb.paas.${loginEnvironment}.cn/login.html`
  return (
    `https://oa-auth.paas.${loginEnvironment}.com/auth/sso-login` +
    "?client_id=5221ab160e0145d9b0736c2f8fb84229" +
    `&redirect_uri=${encodeURIComponent(callback)}&response_type=code`
  )
}

interface StartupDocumentOptions {
  packaged: boolean
  devServerUrl?: string
  rendererUrl?: string
  loginEnvironment?: string
  bundledFile: string
  getUserInfo: () => UserInfoConfig | null
}

export async function loadMainWindowStartupDocument(
  window: Pick<BrowserWindow, "loadURL" | "loadFile" | "isDestroyed">,
  options: StartupDocumentOptions
): Promise<void> {
  const { packaged, devServerUrl, rendererUrl, loginEnvironment, bundledFile } = options
  const remote = (!packaged && devServerUrl) || rendererUrl
  if (remote) return window.loadURL(remote)

  if (packaged && loginEnvironment) {
    let signedOut = false
    try {
      // App.initUser sends these profiles straight to SSO. All users with a
      // stored identity still go through the renderer's online validation.
      const user = options.getUserInfo()
      signedOut = user === null || (typeof user === "object" && !Array.isArray(user) && !user.sapId)
    } catch {
      // Preserve the normal renderer startup when the profile cannot be read.
    }
    if (signedOut) {
      try {
        return await window.loadURL(enterpriseLoginPageUrl(loginEnvironment))
      } catch (error) {
        // Login redirects and callbacks can supersede this navigation. Only
        // recover a real navigation failure (e.g. offline) on the same window.
        const failure = error as { code?: string; errno?: number } | null
        if (window.isDestroyed() || failure?.code === "ERR_ABORTED" || failure?.errno === -3) return
      }
    }
  }
  await window.loadFile(bundledFile)
}
