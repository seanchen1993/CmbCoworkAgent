import type { CanvasAttachment, CanvasDiagnostic, CanvasDomImportCommit } from "./design-canvas"

const MiB = 1024 * 1024
export const PIXSO_LIMITS = {
  zip: 32 * MiB,
  expanded: 128 * MiB,
  entries: 2048,
  json: 8 * MiB,
  nodes: 50_000,
  depth: 128,
  scene: 32 * MiB,
  diagnostics: 150,
  timeout: 60_000
} as const

export type CanvasPixsoImportRequest = { requestId: string } & (
  | { mode: "new"; workspacePath?: string }
  | ({ mode: "insert" } & CanvasAttachment)
)

export type CanvasPixsoImportCommit = CanvasDomImportCommit

export interface CanvasPixsoImportStage {
  jobId: string
  fileName: string
  rootCount: number
  diagnostics: CanvasDiagnostic[]
  preview?: Uint8Array
}

export interface PixsoDecoderInput {
  kind: "pixso"
  json: string
  title: string
}
