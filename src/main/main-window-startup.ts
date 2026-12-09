import type { BrowserWindow } from "electron"
import type { UserInfoConfig } from "./storage"

function loginStatusDocument(body: string): string {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="color-scheme" content="light dark"><title>CMBDevClaw</title></head>
<body><main>${body}</main></body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

const loginWaitingDocument = loginStatusDocument(
  '<p role="status">正在连接企业登录服务…</p><p>若长时间未响应，请检查企业网络连接。</p>'
)

function loginOfflineDocument(loginUrl: string): string {
  const href = loginUrl.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
  return loginStatusDocument(
    `<p>无法连接企业登录服务。请检查网络连接后<a href="${href}">重试登录</a>。</p>`
  )
}

export function isStartupLoginStatus(
  current: string,
  loginEnvironment: string | undefined
): boolean {
  return (
    current === loginWaitingDocument ||
    Boolean(
      loginEnvironment &&
      current.startsWith("data:") &&
      current === loginOfflineDocument(enterpriseLoginPageUrl(loginEnvironment))
    )
  )
}

export function isStartupLoginRetry(
  current: string,
  destination: string,
  loginEnvironment: string | undefined
): boolean {
  if (!current.startsWith("data:") || !loginEnvironment) return false
  const loginUrl = enterpriseLoginPageUrl(loginEnvironment)
  return destination === loginUrl && current === loginOfflineDocument(loginUrl)
}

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
  firstWindowPaint: Promise<void>
}

export async function loadMainWindowStartupDocument(
  window: Pick<BrowserWindow, "loadURL" | "loadFile" | "isDestroyed"> & {
    webContents: Pick<BrowserWindow["webContents"], "getURL" | "on" | "removeListener">
  },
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
      // Let the existing ready-to-show handler paint in this window while the
      // first SSO response is pending. Neither status page loads the workbench.
      let superseded = false
      const observeNavigation = (event: {
        isMainFrame: boolean
        isSameDocument: boolean
        url: string
      }) => {
        if (event.isMainFrame && !event.isSameDocument && event.url !== loginWaitingDocument) {
          superseded = true
        }
      }
      window.webContents.on("did-start-navigation", observeNavigation)
      try {
        await window.loadURL(loginWaitingDocument)
        await options.firstWindowPaint
      } finally {
        if (!window.isDestroyed()) {
          window.webContents.removeListener("did-start-navigation", observeNavigation)
        }
      }
      if (
        window.isDestroyed() ||
        superseded ||
        window.webContents.getURL() !== loginWaitingDocument
      ) {
        return
      }
      const loginUrl = enterpriseLoginPageUrl(loginEnvironment)
      try {
        return await window.loadURL(loginUrl)
      } catch (error) {
        // Login redirects and callbacks can supersede this navigation. Only
        // recover a real navigation failure (e.g. offline) on the same window.
        const failure = error as { code?: string; errno?: number } | null
        if (window.isDestroyed() || failure?.code === "ERR_ABORTED" || failure?.errno === -3) return
        return window.loadURL(loginOfflineDocument(loginUrl))
      }
    }
  }
  await window.loadFile(bundledFile)
}
