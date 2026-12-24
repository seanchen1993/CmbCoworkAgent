import type { CompiledDomScene } from "../main/services/design/canvas/dom-to-scene"
import type { CanvasDomPreviewKind, CanvasDomSnapshot, DomAsset } from "./design-canvas-dom-snapshot"
import type { CanvasBinaryImages, SerializedCanvasScene } from "./design-canvas"

export const CANVAS_DOM_COMPILER = {
  ready: "design:canvas-dom-compiler-ready",
  request: "design:canvas-dom-compiler-request",
  result: "design:canvas-dom-compiler-result"
} as const

export type CanvasDomCompilerRequest =
  | { type: "compile"; boards?: import("./design-canvas-split").DomBoard[]; thumbnails?: boolean; snapshot: CanvasDomSnapshot; assets: Record<string, DomAsset>; screenshotAvailable?: boolean }
  | { type: "merge"; target: SerializedCanvasScene; targetImages: CanvasBinaryImages; imported: CompiledDomScene; commandId: string }
  | { type: "merge-roots"; target: SerializedCanvasScene; targetImages: CanvasBinaryImages; imported: Pick<CompiledDomScene, "scene" | "images" | "diagnostics">; commandId: string; sourcePageId?: string }
export type CanvasDomCompilerResult = CompiledDomScene & {
  thumbnails?: (Uint8Array | undefined)[]
  preview?: Uint8Array
  previewKind?: CanvasDomPreviewKind
}
