export const isHtmlPreviewFile = (path: string): boolean => /\.html?$/i.test(path)

export function resolveHtmlPreviewBrowserUrl(
  browserUrl: string,
  workspacePath?: string | null,
  platform = window.electron.process.platform
): string {
  const windows = platform === "win32"
  const drivePath = /^[a-zA-Z]:[\\/]/.test(browserUrl)
  if (!drivePath && /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(browserUrl)) return browserUrl

  const normalize = (path: string) => windows ? path.replace(/\\/g, "/") : path
  const normalizedFile = normalize(browserUrl)
  const isAbsolute = drivePath || normalizedFile.startsWith("/")
  if (!isAbsolute && !workspacePath) return browserUrl
  const absolutePath = isAbsolute
    ? normalizedFile
    : `${normalize(workspacePath!).replace(/\/+$/, "")}/${normalizedFile.replace(/^\/+/, "")}`
  const encoded = encodeURI(absolutePath).replace(/#/g, "%23").replace(/\?/g, "%3F")
  if (windows && absolutePath.startsWith("//")) return `file:${encoded}`
  return /^[a-zA-Z]:\//.test(absolutePath) ? `file:///${encoded}` : `file://${encoded}`
}
