import type { BrowserWindow } from "electron"
import type { UserInfoConfig } from "./storage"

function loginStatusDocument(body: string): string {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="color-scheme" content="light dark"><title>CMBDevClaw</title></head>
<body><main>${body}</main></body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

function loginRetryLink(loginUrl: string): string {
  const href = loginUrl.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
  return `<a href="${href}">重试登录</a>`
}

function loginWaitingDocument(loginUrl: string): string {
  return loginStatusDocument(
    `<p role="status">正在连接企业登录服务…</p><p>若长时间未响应，请检查网络后${loginRetryLink(loginUrl)}。</p>`
  )
}

function loginOfflineDocument(loginUrl: string): string {
  return loginStatusDocument(
    `<p>无法连接企业登录服务。请检查网络连接后${loginRetryLink(loginUrl)}。</p>`
  )
}

export function isStartupLoginStatus(
  current: string,
  loginEnvironment: string | undefined
): boolean {
  if (!loginEnvironment || !current.startsWith("data:")) return false
  const loginUrl = enterpriseLoginPageUrl(loginEnvironment)
  return current === loginWaitingDocument(loginUrl) || current === loginOfflineDocument(loginUrl)
}

export function isStartupLoginRetry(
  current: string,
  destination: string,
  loginEnvironment: string | undefined
): boolean {
  if (!current.startsWith("data:") || !loginEnvironment) return false
  const loginUrl = enterpriseLoginPageUrl(loginEnvironment)
  return destination === loginUrl && isStartupLoginStatus(current, loginEnvironment)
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
}

export function loadMainWindowStartupDocument(
  window: Pick<BrowserWindow, "loadURL" | "loadFile">,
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
      return window.loadURL(loginWaitingDocument(enterpriseLoginPageUrl(loginEnvironment)))
    }
  }
  return window.loadFile(bundledFile)
}

// A fresh waiting document gets its own attempt, including a manual reload or
// the existing one-shot renderer crash recovery. The offline page waits for a click.
export async function continueStartupLogin(
  window: Pick<BrowserWindow, "loadURL" | "isDestroyed"> & {
    webContents: Pick<
      BrowserWindow["webContents"],
      "getURL" | "on" | "removeListener" | "isCrashed" | "isDestroyed"
    >
  },
  loginEnvironment: string | undefined,
  firstWindowPaint: Promise<void>
): Promise<void> {
  if (!loginEnvironment || window.isDestroyed()) return
  const contents = window.webContents
  const unavailable = () => window.isDestroyed() || contents.isDestroyed() || contents.isCrashed()
  if (unavailable()) return
  const current = contents.getURL()
  if (!current.startsWith("data:")) return
  const loginUrl = enterpriseLoginPageUrl(loginEnvironment)
  if (current !== loginWaitingDocument(loginUrl)) return
  let superseded = false
  let expectedNavigation: string | undefined
  const observeNavigation = (event: {
    isMainFrame: boolean
    isSameDocument: boolean
    url: string
  }) => {
    if (!event.isMainFrame || event.isSameDocument) return
    if (event.url !== expectedNavigation) superseded = true
    expectedNavigation = undefined
  }
  contents.on("did-start-navigation", observeNavigation)
  try {
    await firstWindowPaint
    if (superseded || unavailable() || contents.getURL() !== current) return
    expectedNavigation = loginUrl
    await window.loadURL(loginUrl)
  } catch (error) {
    const failure = error as { code?: string; errno?: number } | null
    if (superseded || unavailable() || failure?.code === "ERR_ABORTED" || failure?.errno === -3)
      return
    await window.loadURL(loginOfflineDocument(loginUrl))
  } finally {
    if (!contents.isDestroyed()) {
      contents.removeListener("did-start-navigation", observeNavigation)
    }
  }
}
