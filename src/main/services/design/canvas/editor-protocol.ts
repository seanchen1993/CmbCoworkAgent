import { app, session, type Session } from "electron"
import { extname, join } from "node:path"
import manifest from "../../../../../scripts/design-canvas-manifest.cjs"
import { DESIGN_CANVAS_HOST, DESIGN_CANVAS_SCHEME } from "../../../../shared/design-canvas-poc"

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".svg": "image/svg+xml",
  ".png": "image/png"
}

const CANVAS_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' blob:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ")

export interface CanvasEditorProtocol {
  session: Session
  attemptedExternalUrls: string[]
  recordExternalAttempt(url: string): void
  dispose(): void
}

export function installCanvasEditorProtocol(
  resourcesDir = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "out"),
  partition = "design-canvas-editor",
  strictOffline = false
): CanvasEditorProtocol {
  const entries = manifest.verifyDesignCanvasResources(resourcesDir)
  const root = join(resourcesDir, "design-canvas")
  const target = session.fromPartition(partition, { cache: false })
  const attemptedExternalUrls: string[] = []
  const recordExternalAttempt = (url: string) => {
    if (attemptedExternalUrls.length < 256) attemptedExternalUrls.push(url)
  }
  target.protocol.handle(DESIGN_CANVAS_SCHEME, (request) => {
    const url = new URL(request.url)
    if (
      url.host !== DESIGN_CANVAS_HOST ||
      url.username ||
      url.password ||
      request.method !== "GET" ||
      url.pathname.includes("%")
    ) {
      return new Response(null, { status: 403 })
    }
    const entry = entries.get(url.pathname.slice(1))
    const mime = entry && MIME_TYPES[extname(entry.path)]
    if (!entry || !mime) return new Response(null, { status: 404 })
    try {
      const bytes = manifest.readVerifiedCanvasAsset(root, entry)
      return new Response(Uint8Array.from(bytes), {
        headers: {
          "Content-Type": mime,
          "Content-Security-Policy": CANVAS_CSP,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store"
        }
      })
    } catch {
      return new Response(null, { status: 500 })
    }
  })
  target.webRequest.onBeforeRequest(
    { urls: strictOffline ? ["<all_urls>"] : ["http://*/*", "https://*/*"] },
    ({ url }, callback) => {
      if (strictOffline && (url.startsWith(`${DESIGN_CANVAS_SCHEME}://${DESIGN_CANVAS_HOST}/`) ||
        url.startsWith("blob:") || url.startsWith("data:"))) return callback({})
      recordExternalAttempt(url)
      callback({ cancel: true })
    }
  )
  target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  target.setPermissionCheckHandler(() => false)
  return {
    session: target,
    attemptedExternalUrls,
    recordExternalAttempt,
    dispose() {
      target.protocol.unhandle(DESIGN_CANVAS_SCHEME)
      target.webRequest.onBeforeRequest(null)
    }
  }
}
