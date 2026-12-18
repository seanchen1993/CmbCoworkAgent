import { BrowserWindow, session } from "electron"
import { randomUUID } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import { extname, join, relative } from "node:path"
import { parse, serialize, type DefaultTreeAdapterMap } from "parse5"
import { capturePublicUrl } from "../capture-assets"
import { extractCssReferences } from "../package-dependencies"
import { abortableCapture } from "../page-capture"
import { DESIGN_CANVAS_CAPTURE_SCHEME } from "../../../../shared/design-canvas"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { canvasHash } from "./document-store"
import { publicCaptureMessage } from "./dom-origin"
import { DOM_SCENE_LIMITS } from "./dom-to-scene"
import { DOM_SNAPSHOT_LIMITS, type DomAsset, type DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"
import type { CanvasSplitOptions } from "../../../../shared/design-canvas-split"
import { captureDomStates, menuContentKey } from "./dom-split-capture"
import { extractCanvasDom } from "./dom-snapshot"
import { mayCaptureDomPreview } from "./dom-svg"
import type { CanvasDiagnostic } from "../../../../shared/design-canvas"

type HtmlNode = DefaultTreeAdapterMap["node"]
type HtmlElement = DefaultTreeAdapterMap["element"]
const mime: Record<string, string> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf"
}
const remote = (url: string) => /^https?:\/\//i.test(url)
const csp =
  "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'"

function rasterData(value: string): Buffer | undefined {
  const encoded = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(value)?.[1]
  if (!encoded || encoded.length > DOM_SCENE_LIMITS.asset * 1.34) return
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.length > DOM_SCENE_LIMITS.asset) return
  try {
    checkCanvasImagePixels(bytes)
    return bytes
  } catch {
    return undefined
  }
}

function cleanCss(css: string, report: (url: string) => void) {
  for (const url of extractCssReferences(css)) report(url)
  // Keep supported data images and blank unsupported URL payloads before replay.
  return css.replace(/data:[^"'\s)]+/gi, (value) => (rasterData(value) ? value : "about:blank"))
}

export function cleanCanvasReplayHtml(html: string, report: (url: string) => void, script: () => void, recordings = false) {
  const doc = parse(html)
  const pending: HtmlNode[] = [doc]
  while (pending.length) {
    const node = pending.pop()!
    if (!("childNodes" in node)) continue
    node.childNodes = node.childNodes.filter((child) => {
      if (!("tagName" in child)) return true
      const el: HtmlElement = child
      const get = (name: string) => el.attrs.find((attr) => attr.name === name)?.value ?? ""
      if (el.tagName === "template") {
        if (!recordings || (get("data-design-interaction") !== "click" && !/^(before|after)$/.test(get("data-state")))) return false
        if (!("content" in el)) return false
        pending.push((el as DefaultTreeAdapterMap["template"]).content)
      }
      if (el.tagName === "script") script()
      const rel = get("rel").toLowerCase().split(/\s+/)
      for (const attr of el.attrs) {
        if (attr.name === "style") attr.value = cleanCss(attr.value, report)
        if (
          ["src", "poster", "href", "background"].includes(attr.name) &&
          /^data:/i.test(attr.value) &&
          !rasterData(attr.value)
        )
          attr.value = "about:blank"
        if (attr.name === "srcset") attr.value = cleanCss(attr.value, report)
        if (
          ["src", "poster"].includes(attr.name) ||
          (attr.name === "href" && rel.includes("stylesheet"))
        )
          report(attr.value)
      }
      if (el.tagName === "style") {
        for (const part of el.childNodes)
          if ("value" in part && part.nodeName === "#text")
            part.value = cleanCss(String(part.value), report)
      }
      if (
        ["script", "base", "object", "embed"].includes(el.tagName) ||
        el.attrs.some(({ name }) => ["data-design-host-runtime", "data-design-editor-mode", "data-design-host-overlay"].includes(name)) ||
        (el.tagName === "meta" && get("http-equiv")) ||
        (el.tagName === "link" && !rel.includes("stylesheet"))
      )
        return false
      const scrub =
        el.tagName === "input" && ["file", "hidden", "password"].includes(get("type").toLowerCase())
      el.attrs = el.attrs.filter(
        (attr) =>
          !/^on/i.test(attr.name) &&
          !["srcdoc", "autofocus", "action", "formaction", "ping"].includes(attr.name) &&
          !(scrub && attr.name === "value")
      )
      if (el.tagName === "iframe") {
        el.attrs = el.attrs.filter((attr) => attr.name !== "sandbox")
        el.attrs.push({ name: "sandbox", value: "allow-same-origin" })
      }
      return true
    })
    pending.push(...node.childNodes)
  }
  return serialize(doc)
}

export async function captureOfflineDom(
  input: {
    directory: string
    files: readonly string[]
    entry: string
    title: string
    split?: CanvasSplitOptions
    maxEntryBytes?: number
    viewport?: { width: number; height: number }
  },
  signal: AbortSignal
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  deadline.throwIfAborted()
  const partition = "canvas-dom-replay-" + randomUUID()
  const isolated = session.fromPartition(partition, { cache: false })
  const origin = DESIGN_CANVAS_CAPTURE_SCHEME + "://package"
  const allowed = new Set(input.files)
  const diagnostics: CanvasDiagnostic[] = []
  const reported = new Set<string>()
  const warn = (code: string, message: string) => {
    const key = code + message
    if (diagnostics.length >= 80 || reported.has(key)) return
    reported.add(key)
    diagnostics.push({ code, severity: "warning", message })
  }
  const report = (url: string) => {
    if (url.startsWith("//")) url = "https:" + url
    if (remote(url)) warn("missing_external_asset", "已阻止远程资源：" + capturePublicUrl(url))
  }
  const resource = (value: string) => {
    const url = new URL(value)
    if (
      url.protocol !== DESIGN_CANVAS_CAPTURE_SCHEME + ":" ||
      url.host !== "package" ||
      url.username ||
      url.password
    )
      return
    const name = url.pathname
      .slice(1)
      .split("/")
      .map((part) => {
        const decoded = decodeURIComponent(part)
        if (
          !decoded ||
          decoded === "." ||
          decoded === ".." ||
          /[\\/:]/.test(decoded) ||
          decoded.includes("\0")
        )
          throw new Error("路径无效")
        return decoded
      })
      .join("/")
    if (!allowed.has(name)) return
    const file = join(input.directory, name)
    if (relative(input.directory, file).replaceAll("\\", "/") !== name) return
    return { name, file, type: mime[extname(name).toLowerCase()] }
  }
  const dimension = (n: number) => Math.max(320, Math.min(3840, Math.round(n)))
  const window = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: dimension(input.viewport?.width ?? 1440),
    height: dimension(input.viewport?.height ?? 1000),
    webPreferences: {
      session: isolated,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false
    }
  })
  const contents = window.webContents
  const destroy = () => {
    if (!window.isDestroyed()) window.destroy()
  }
  const download = (event: Electron.Event) => event.preventDefault()
  try {
    isolated.webRequest.onBeforeRequest((details, callback) => {
      report(details.url)
      const local = details.url.startsWith(origin + "/")
      callback({
        cancel: !(local || details.url === "about:blank" || details.url.startsWith("data:image/"))
      })
    })
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    isolated.on("will-download", download)
    isolated.protocol.handle(DESIGN_CANVAS_CAPTURE_SCHEME, async (request) => {
      if (request.method !== "GET") return new Response(null, { status: 405 })
      try {
        deadline.throwIfAborted()
        const file = resource(request.url)
        if (!file?.type) {
          warn("missing_local_asset", "部分本地资源不可读取")
          return new Response(null, { status: 404 })
        }
        const stat = await lstat(file.file)
        const maxBytes = (file.name === input.entry ? input.maxEntryBytes : undefined) ?? 10 * 1024 * 1024
        if (!stat.isFile() || stat.size > maxBytes)
          return new Response(null, { status: 404 })
        let bytes = await readFile(file.file, { signal: deadline })
        if (file.type === "text/html")
          bytes = Buffer.from(
            cleanCanvasReplayHtml(bytes.toString("utf8"), report,
              () => warn("static_html", "离线画布仅使用 HTML 和样式，页面脚本已停用"),
              Boolean(input.split && input.split.mode !== "auto"))
          )
        if (file.type === "text/css") bytes = Buffer.from(cleanCss(bytes.toString("utf8"), report))
        if (file.type.startsWith("image/") && file.type !== "image/svg+xml")
          checkCanvasImagePixels(bytes)
        if (
          file.type === "image/svg+xml" &&
          (bytes.length > DOM_SCENE_LIMITS.svg ||
            (bytes.toString("utf8").match(/</g)?.length ?? 0) > 1000)
        )
          return new Response(null, { status: 413 })
        return new Response(Uint8Array.from(bytes), {
          headers: {
            "Content-Type": file.type + (file.type.startsWith("text/") ? "; charset=utf-8" : ""),
            "Content-Security-Policy": csp,
            "X-Content-Type-Options": "nosniff",
            "X-DNS-Prefetch-Control": "off",
            "Cache-Control": "no-store"
          }
        })
      } catch {
        warn("local_asset_unavailable", "部分本地资源超限或无法读取")
        return new Response(null, { status: 400 })
      }
    })
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    contents.on("will-frame-navigate", (event) => {
      if (!event.url.startsWith(origin + "/")) {
        report(event.url)
        event.preventDefault()
      }
    })
    contents.on("will-redirect", (event) => {
      report(event.url)
      event.preventDefault()
    })
    contents.on("console-message", (event) => {
      if (!event.message.includes("Content Security Policy")) return
      const url = event.message.match(/['"](https?:\/\/[^'"\s]+)['"]/i)?.[1]
      if (url) report(url)
    })
    deadline.addEventListener("abort", destroy, { once: true })
    deadline.throwIfAborted()
    await abortableCapture(
      window.loadURL(origin + "/" + input.entry.split("/").map(encodeURIComponent).join("/")),
      deadline
    )
    const snapshot = await abortableCapture<Awaited<ReturnType<typeof extractCanvasDom>>>(
      contents.executeJavaScriptInIsolatedWorld(998, [
        {
          code: input.split
            ? `(${captureDomStates.toString()})(${extractCanvasDom.toString()},${JSON.stringify(DOM_SNAPSHOT_LIMITS)},${JSON.stringify(input.split)},${menuContentKey.toString()})`
            : `(${extractCanvasDom.toString()})(${DOM_SNAPSHOT_LIMITS.nodes}, ${DOM_SNAPSHOT_LIMITS.depth}, ${JSON.stringify(DOM_SNAPSHOT_LIMITS)})`
        }
      ]),
      deadline
    )
    snapshot.title = publicCaptureMessage(snapshot.title || input.title)
    const assets: Record<string, DomAsset> = Object.create(null)
    const references = new Map<string, string | undefined>()
    let assetBytes = 0
    function add(bytes: Uint8Array) {
      checkCanvasImagePixels(bytes)
      const hash = canvasHash(bytes)
      if (!assets[hash]) {
        if (
          bytes.length > DOM_SCENE_LIMITS.asset ||
          assetBytes + bytes.length > DOM_SCENE_LIMITS.captureAssets
        )
          throw new Error("图片超出资源限制")
        assetBytes += bytes.length
        assets[hash] = { hash, bytes: Uint8Array.from(bytes) }
      }
      return hash
    }
    async function load(url: string | undefined) {
      if (!url) return
      if (references.has(url)) return references.get(url)
      let result: string | undefined
      try {
        if (remote(url)) report(url)
        const file = resource(url)
        const data = rasterData(url)
        if (data) result = add(data)
        else if (
          file?.type?.startsWith("image/") &&
          file.type !== "image/svg+xml" &&
          (await lstat(file.file)).size <= DOM_SCENE_LIMITS.asset
        )
          result = add(await readFile(file.file, { signal: deadline }))
      } catch {
        deadline.throwIfAborted()
      }
      references.set(url, result)
      return result
    }
    if (snapshot.splitLimited) warn("split_limit", "部分交互或选项超过采集上限，可分次录制导入")
    const pending: DomSnapshotNode[] = [...(snapshot.alternates ?? []).flatMap(state => state.children), ...snapshot.children]
    let svgBytes = 0
    const svgs = new Map<string, string | undefined>()
    while (pending.length) {
      deadline.throwIfAborted()
      const node = pending.pop()!
      const original = node.asset
      node.asset = await load(original)
      node.backgroundAsset = await load(node.backgroundAsset)
      if (node.backgroundAssets) {
        node.backgroundAssets = await Promise.all(node.backgroundAssets.slice(0, 16).map(async url =>
          url ? await load(url) ?? null : null
        ))
      }
      pending.push(...(node.children ?? []))
      if (original && !node.asset && !node.svg && !node.rasterSvg) {
        const file = resource(original)
        if (file?.type === "image/svg+xml") {
          if (!svgs.has(original)) {
            const size = (await lstat(file.file).catch(() => undefined))?.size ?? Infinity
            svgs.set(original, size <= DOM_SCENE_LIMITS.svg && svgBytes + size <= DOM_SCENE_LIMITS.captureAssets
              ? await readFile(file.file, { encoding: "utf8", signal: deadline }).catch(() => undefined) : undefined)
          }
          const source = svgs.get(original)
          if (source && svgBytes + Buffer.byteLength(source) <= DOM_SCENE_LIMITS.captureAssets) {
            svgBytes += Buffer.byteLength(source)
            node.kind = "svg"
            node.svg = source
          }
        }
      }
      if (original && !node.asset && !node.svg && !node.rasterSvg) {
        node.assetMissing = true
        warn("missing_image", "部分图片无法读取，已保留图层位置")
      }
    }
    // SVG fallback rendering uses asset pixels only. The only remaining page screenshot is the optional preview.
    const preview = mayCaptureDomPreview(snapshot) ? Uint8Array.from(
      (await abortableCapture(contents.capturePage(), deadline)).resize({ width: 640 }).toPNG()
    ) : undefined
    return { snapshot, assets, diagnostics, preview }
  } finally {
    deadline.removeEventListener("abort", destroy)
    destroy()
    isolated.protocol.unhandle(DESIGN_CANVAS_CAPTURE_SCHEME)
    isolated.webRequest.onBeforeRequest(null)
    isolated.removeListener("will-download", download)
  }
}
