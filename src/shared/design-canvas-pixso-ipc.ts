import type { DesignCanvasCreationOptions, CanvasAttachment, CanvasImportPageSummary } from "./design-canvas"
import { CANVAS_SCENE_BYTES } from "./design-canvas-scene"

const MiB = 1024 * 1024
export const PIXSO_LIMITS = {
  zip: 100 * MiB,
  expanded: 256 * MiB,
  entries: 2048,
  json: 100 * MiB,
  imageBytes: 4 * MiB,
  imageTotalBytes: 24 * MiB,
  imageCount: 256,
  imagePixels: 40_000_000,
  nodes: 50_000,
  depth: 128,
  scene: CANVAS_SCENE_BYTES,
  diagnostics: 150,
  timeout: 60_000
} as const

export function normalizePixsoImageHash(hash: string): string {
  return hash.normalize("NFC").toLowerCase()
}

export const PIXSO_IMPORT_PLUGIN_ID = "cmb.design-canvas.pixso"

export function pixsoFallbackData(type: string, reason: string) {
  return [
    { pluginId: PIXSO_IMPORT_PLUGIN_ID, key: "originalType", value: type.slice(0, 64) },
    { pluginId: PIXSO_IMPORT_PLUGIN_ID, key: "fallbackReason", value: reason.slice(0, 64) }
  ]
}

export type CanvasPixsoImportFile = { name: string; bytes: ArrayBuffer }

export type CanvasPixsoImportRequest = { requestId: string; file?: CanvasPixsoImportFile } & (
  | { mode: "new"; workspacePath?: string; workspaceParentPath?: string }
  | ({ mode: "insert" } & CanvasAttachment)
)

export type CanvasPixsoImportCommit = { jobId: string; commandId: string } & (
  | ({ mode: "new"; title?: string } & DesignCanvasCreationOptions)
  | ({ mode: "insert"; baseRevision: number; sourcePageId?: string } & CanvasAttachment)
)

export type CanvasPixsoImportStage = CanvasImportPageSummary

export interface PixsoDecoderInput {
  kind: "pixso"
  json: string
  title: string
  images?: Record<string, Uint8Array>
}
