import {
  type DesignDocument,
  type WebFontFaceAsset,
  type WebFontFaceRequest
} from "@open-pencil/dom-css/export"
import { loadOfflineFace } from "./offline-fonts"
import type { CanvasDiagnostic } from "../../../src/shared/design-canvas"
import type { CanvasInteractivePreviewRequest } from "../../../src/shared/design-canvas-preview-ipc"

declare global {
  interface Window {
    canvasPreview?: {
      run?: (epoch: string, task: (request: CanvasInteractivePreviewRequest) => Promise<unknown>) => void
      requestFont?: (family: string, style: string) => Promise<{
        status: string
        bytes?: Uint8Array
        family?: string
        style?: string
        weight?: number
        italic?: boolean
        match?: string
      }>
    }
  }
}

function fontStyle(request: WebFontFaceRequest): string {
  return request.style === "italic" ? "Italic" : request.weight >= 600 ? "Bold" : "Regular"
}

function mimeFormat(bytes: Uint8Array): { format: WebFontFaceAsset["format" ]; mimeType: string; ext: string } {
  if (bytes.length > 4 && bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32)
    return { format: "woff2", mimeType: "font/woff2", ext: "woff2" }
  if (bytes.length > 4 && bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x46)
    return { format: "woff", mimeType: "font/woff", ext: "woff" }
  return { format: "truetype", mimeType: "font/ttf", ext: "ttf" }
}

function designFontRequests(document: DesignDocument): WebFontFaceRequest[] {
  const requests = new Map<string, WebFontFaceRequest>()
  const walk = (node: (typeof document.children)[number]) => {
    if (node.type === "text") return
    const source = node.sourceSceneNode
    if (source?.type === "TEXT") {
      const family = source.fontFamily
      const style = source.italic ? "italic" : "normal"
      requests.set(`${family}|${source.fontWeight}|${style}`, { family, weight: source.fontWeight, style })
    }
    node.children.forEach(walk)
  }
  document.children.forEach(walk)
  return [...requests.values()]
}

function fontFaceStylesheet(assets: readonly WebFontFaceAsset[]): string {
  return assets.map((asset) => `@font-face{font-family:${JSON.stringify(asset.family)};src:url(${JSON.stringify(asset.path)}) format(${JSON.stringify(asset.format)});font-weight:${asset.weight};font-style:${asset.style === "Regular" ? "normal" : asset.style === "Italic" ? "italic" : asset.style};font-display:swap}`).join("")
}

export async function resolveOfflineWebFonts(document: DesignDocument): Promise<{
  assets: WebFontFaceAsset[]
  css: string
  diagnostics: CanvasDiagnostic[]
}> {
  const diagnostics: CanvasDiagnostic[] = []
  const requests = designFontRequests(document)
  const assets: WebFontFaceAsset[] = []
  for (const request of requests) {
    let result: { status: string; bytes?: Uint8Array; family?: string; style?: string } | undefined
    try {
      result = await window.canvasPreview?.requestFont?.(request.family, fontStyle(request))
    } catch {
      result = undefined
    }
    let bytes = result?.bytes ? Uint8Array.from(result.bytes) : undefined
    let family = result?.family ?? request.family
    const rawStyle = result?.style ?? request.style ?? "normal"
    const style = rawStyle === "Regular" || rawStyle === "normal" ? "normal" : rawStyle === "Italic" || rawStyle === "italic" ? "italic" : rawStyle
    if (!bytes) {
      try {
        const loaded = await loadOfflineFace(request.family, fontStyle(request))
        bytes = loaded ? Uint8Array.from(loaded instanceof ArrayBuffer ? new Uint8Array(loaded) : loaded) : undefined
      } catch { bytes = undefined }
      if (bytes) {
        diagnostics.push({ code: "FONT_SUBSTITUTED", severity: "warning", message: `字体 ${request.family} 使用离线字体回退` })
        family = request.family
      }
    }
    if (!bytes) {
      diagnostics.push({ code: "FONT_MISSING", severity: "warning", message: `无法加载字体 ${request.family}` })
      continue
    }
    const info = mimeFormat(bytes)
    assets.push({
      family,
      weight: request.weight,
      style,
      format: info.format,
      path: `preview-assets/fonts/${assets.length + 1}.${info.ext}`,
      content: bytes
    })
  }
  return { assets, css: fontFaceStylesheet(assets), diagnostics }
}
