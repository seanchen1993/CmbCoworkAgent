export type Framework = "react" | "vue" | "html"
export type Styling = "css" | "tailwind"
export type Scalar = string | number | boolean | null
export type Section = "nodes" | "components" | "tokens" | "assets"

export interface Source {
  sessionId: string
  revision: number
  pageId: string
  nodeIds: string[]
  snapshotSha256: string
}

export interface Diagnostic {
  code: string
  severity: "info" | "warning" | "error"
  message: string
  nodeId?: string
  path?: string
}

export interface Summary {
  source: Source
  pageName: string
  designSystemId?: string
  referenceAssetId?: string
  diagnostics: Diagnostic[]
}

export interface DesignNode {
  id: string
  parentId?: string
  childIds: string[]
  type: string
  name: string
  visible: boolean
  bounds: { x: number; y: number; width: number; height: number }
  layout?: {
    kind: "absolute" | "horizontal" | "vertical" | "grid"
    spacing?: number
    padding?: { top: number; right: number; bottom: number; left: number }
    horizontalSizing?: "fixed" | "hug" | "fill"
    verticalSizing?: "fixed" | "hug" | "fill"
    horizontalConstraint?: "start" | "end" | "center" | "stretch" | "scale"
    verticalConstraint?: "start" | "end" | "center" | "stretch" | "scale"
  }
  text?: string
  css?: Record<string, string>
  component?: { id: string; key?: string; variants?: Record<string, string> }
  tokenBindings?: Record<string, string>
  assetIds?: string[]
}

export interface DesignComponent {
  id: string
  key?: string
  name: string
  variantValues: Record<string, string[]>
  slots: string[]
  instanceNodeIds: string[]
  propCandidates?: Array<{ name: string; type: "text" | "boolean" | "variant" | "slot" }>
}

export interface DesignToken {
  key: string
  name: string
  collection: string
  defaultMode: string
  cssName?: string
  type: "color" | "number" | "string" | "boolean"
  valuesByMode: Record<string, Scalar | { alias: string }>
}

export interface AssetRef {
  assetId: string
  mimeType: string
  byteLength: number
  sha256: string
  suggestedPath?: string
}

export interface Page<T> {
  items: T[]
  nextCursor?: string
}

export type ContextSection =
  | { section: "summary"; value: Summary }
  | { section: "nodes"; value: Page<DesignNode> }
  | { section: "components"; value: Page<DesignComponent> }
  | { section: "tokens"; value: Page<DesignToken> }
  | { section: "assets"; value: Page<AssetRef> }

export type FileContent = { type: "text"; text: string } | { type: "asset"; assetId: string }

export interface BaselineFile {
  path: string
  content: FileContent
  rootNodeIds?: string[]
  elementNodeIds?: Array<string | null>
}

export interface Dependency {
  name: string
  versionRange?: string
  kind: "runtime" | "build"
}

export interface BaselineResult {
  source: Source
  framework: Framework
  styling: Styling
  entryPaths: string[]
  files: BaselineFile[]
  assets: AssetRef[]
  dependencies: Dependency[]
  diagnostics: Diagnostic[]
}

export type ErrorCode =
  | "UNSUPPORTED_VERSION"
  | "INVALID_INPUT"
  | "UNSUPPORTED_FORMAT"
  | "ACCESS_DENIED"
  | "CONTEXT_EXPIRED"
  | "NOT_FOUND"
  | "LIMIT_EXCEEDED"
  | "TIMEOUT"
  | "CANCELLED"
  | "UNAVAILABLE"

export type Result<T> =
  | { ok: true; data: T }
  | {
      ok: false
      error: { code: ErrorCode; message: string; retryable: boolean }
    }

export const CODEGEN_LIMITS = {
  pageDefault: 100,
  pageMax: 250,
  assetChunk: 256 * 1024
} as const

export interface AssetChunk {
  base64: string
  offset: number
  nextOffset?: number
  asset: AssetRef
}

export class CodegenError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryable = false
  ) {
    super(message)
    this.name = "CodegenError"
  }
}

export type CodegenScope =
  | { kind: "selected-layers"; nodeIds: string[] }
  | { kind: "selected-artboards"; nodeIds: string[] }

export interface CodegenCanvasScope {
  pageId: string
  revision: number
  selection: string[]
  artboards: Array<{ id: string; name: string }>
}
