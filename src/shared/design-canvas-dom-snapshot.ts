import type { CanvasBounds } from "./design-canvas"

export const DOM_SNAPSHOT_LIMITS = {
  nodes: 8_000,
  depth: 64,
  text: 600_000,
  textPerNode: 16_384,
  fragments: 12_000,
  fragmentsPerNode: 64
} as const

export interface DomSemanticHints {
  overlay?: "dialog" | "menu"
  tooltip?: boolean
  itemState?: string
  moduleLabel?: string
  triggerKey?: string
  targetKey?: string
  linkKey?: string
  role?: string
  ariaLabel?: string
  alt?: string
  title?: string
  placeholder?: string
  inputType?: string
  label?: string
  headingLevel?: number
  landmark?: string
  button?: boolean
  link?: boolean
  card?: boolean
  badge?: boolean
}

export interface DomCssCustomProperty {
  name: string
  value: string
}

export interface DomSnapshotPaint {
  stackingContext?: boolean
  zIndex?: number
  clipX?: boolean
  clipY?: boolean
  generatedContent?: boolean
  topLayer?: boolean
}

export interface DomControlSnapshot {
  type: string
  checked?: boolean
  disabled?: boolean
  sensitive?: boolean
  value?: string
  placeholder?: string
  contentBounds?: CanvasBounds
  indicatorBounds?: CanvasBounds
  textStyle?: Record<string, string>
  placeholderStyle?: Record<string, string>
  accentColor?: string
  nativeAppearance?: boolean
}

export interface DomTransform {
  rotation: number
  flipX: boolean
  flipY: boolean
  x: number
  y: number
  originX: number
  originY: number
}

export interface DomTextRun {
  start: number
  length: number
  style: Record<string, string>
}

export interface DomSnapshotNode {
  kind: "box" | "text" | "svg"
  name: string
  bounds: CanvasBounds
  style: Record<string, string>
  tokenRefs?: Record<string, string>
  children?: DomSnapshotNode[]
  text?: string
  svg?: string
  rasterSvg?: string
  asset?: string
  backgroundAsset?: string
  backgroundAssets?: Array<string | null>
  assetMissing?: boolean
  rasterized?: boolean
  paintBounds?: CanvasBounds
  fallback?: string
  sourceId?: string
  tag?: string
  semanticHints?: DomSemanticHints
  sourceOrder?: number
  layoutBounds?: CanvasBounds
  fragments?: CanvasBounds[]
  runs?: DomTextRun[]
  lineBreak?: boolean
  paint?: DomSnapshotPaint
  layout?: { display: string; position: string; gridColumns?: string; gridRows?: string }
  intrinsicSize?: Pick<CanvasBounds, "width" | "height">
  transform?: DomTransform
  tableCell?: { columnSpan: number; rowSpan: number }
  control?: DomControlSnapshot
  pseudo?: "before" | "after" | "marker"
}

export interface CanvasDomSnapshot {
  schemaVersion?: 1
  viewport?: Pick<CanvasBounds, "width" | "height">
  title: string
  bounds: CanvasBounds
  children: DomSnapshotNode[]
  sensitiveRects?: CanvasBounds[]
  customProperties?: DomCssCustomProperty[]
  alternates?: import("./design-canvas-split").DomSplitState[]
  splitLimited?: boolean
  splitSkippedHints?: boolean
}

export interface DomAsset {
  hash: string
  bytes: Uint8Array
}

export interface CanvasDomImportSummary {
  editableTexts: number
  frames: number
  shapes: number
  images: number
  vectors: number
  layoutFallbacks: number
  rasterizedNodes: number
  placeholders: number
  collapsedWrappers: number
  components?: number
  instances?: number
  variables?: number
  variableBindings?: number
}

export type CanvasDomPreviewKind = "canvas" | "screenshot"
