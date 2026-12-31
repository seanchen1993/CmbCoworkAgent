import type { CanvasAssetRef } from "./design-canvas"
import type {
  AssetRef,
  BaselineResult,
  DesignComponent,
  DesignNode,
  DesignToken,
  Framework,
  Source,
  Styling,
  Summary
} from "./design-codegen"

export const CANVAS_CODEGEN = {
  ready: "design-canvas-codegen:ready",
  request: "design-canvas-codegen:request",
  result: "design-canvas-codegen:result",
  image: "design-canvas-codegen:image"
} as const
export const CANVAS_CODEGEN_IMAGE_CHUNK = 1024 * 1024

export interface CanvasCodegenRequest {
  jobId: string
  source: Source
  sceneJson: string
  images: Record<string, CanvasAssetRef>
  nodeIds?: string[]
  framework?: Framework
  styling?: Styling
  tokenFormat?: "css" | "tailwind" | "dtcg"
  designSystemId?: string
}

export interface CanvasCodegenOutput {
  summary: Summary
  nodes: DesignNode[]
  components: DesignComponent[]
  tokens: DesignToken[]
  assets: Array<{ ref: AssetRef; bytes: Uint8Array }>
  baseline?: BaselineResult
}

export interface CanvasCodegenBridge {
  run(
    epoch: string,
    task: (
      request: CanvasCodegenRequest,
      read: (key: string, offset: number) => Promise<Uint8Array>
    ) => Promise<CanvasCodegenOutput>
  ): void
}
