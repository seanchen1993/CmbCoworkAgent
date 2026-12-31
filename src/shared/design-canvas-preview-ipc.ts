import type { CanvasDiagnostic } from "./design-canvas"
import type { PrototypeManifest } from "./design-canvas-prototype"

export const CANVAS_PREVIEW = {
  ready: "design-canvas-preview:ready",
  request: "design-canvas-preview:request",
  result: "design-canvas-preview:result",
  fontRequest: "design-canvas-preview:font-request",
  fontResult: "design-canvas-preview:font-result"
} as const

export type InteractivePreviewCompileMode = "manifest" | "roots"

export interface CanvasInteractivePreviewRequest {
  sessionId: string
  revision?: number
  flowId?: string
  mode?: InteractivePreviewCompileMode
  screenIds?: string[]
  overlayIds?: string[]
  /** Used only by the hidden compiler host. Renderer callers must omit these fields. */
  sceneJson?: string
  images?: Record<string, Uint8Array>
}

export interface CanvasInteractivePreviewAsset {
  id: string
  path: string
  sha256: string
  mimeType: string
  bytes: Uint8Array
}

export interface CanvasPreviewScreenArtifact {
  screenId: string
  canvasPageId: string
  nodeId: string
  html: string
  width: number
  height: number
  assetIds: string[]
  diagnostics: CanvasDiagnostic[]
}

export interface CanvasPreviewOverlayArtifact {
  overlayId: string
  html: string
  width: number
  height: number
  assetIds: string[]
  diagnostics: CanvasDiagnostic[]
}

export interface CanvasInteractivePreviewArtifact {
  protocol: "design-canvas-preview/1"
  sessionId: string
  revision: number
  manifest: PrototypeManifest
  shellCss: string
  screensById: Record<string, CanvasPreviewScreenArtifact>
  overlaysById: Record<string, CanvasPreviewOverlayArtifact>
  assets: CanvasInteractivePreviewAsset[]
  diagnostics: CanvasDiagnostic[]
  partial?: {
    pendingScreenIds: string[]
    completedScreenIds: string[]
  }
}

export interface CanvasPreviewFontRequest {
  epoch: string
  requestId: string
  family: string
  style: string
}

export function isCanvasInteractivePreviewRequest(value: unknown): value is CanvasInteractivePreviewRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const request = value as Partial<CanvasInteractivePreviewRequest>
  return typeof request.sessionId === "string" && request.sessionId.length > 0 &&
    (request.revision === undefined || Number.isSafeInteger(request.revision)) &&
    (request.mode === undefined || request.mode === "manifest" || request.mode === "roots") &&
    (request.screenIds === undefined || Array.isArray(request.screenIds)) &&
    (request.overlayIds === undefined || Array.isArray(request.overlayIds))
}
