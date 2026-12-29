import type { DesignSessionSettings } from "./managed-design-session"
import type {
  CanvasBoardChoice,
  CanvasBoardSelection,
  CanvasSplitOptions
} from "./design-canvas-split"
import type { CanvasPaintInput, CanvasPaintUpdate, CanvasStrokeInput } from "./design-canvas-paint"
export {
  CANVAS_BLEND_MODES,
  CANVAS_GRADIENT_TYPES,
  CANVAS_MAX_GRADIENT_STOPS,
  CANVAS_PAINT_TARGETS,
  canvasGradientStops,
  isCanvasGradientTransform,
  isCanvasGradientType,
  isCanvasPaintInput,
  parseCanvasPaint,
  type CanvasGradientStop,
  type CanvasGradientTransform,
  type CanvasGradientType,
  type CanvasPaintInput,
  type CanvasPaintUpdate,
  type CanvasRgba,
  type CanvasStrokeInput
} from "./design-canvas-paint"
import type {
  CanvasPixsoImportCommit,
  CanvasPixsoImportRequest,
  CanvasPixsoImportStage
} from "./design-canvas-pixso-ipc"
import type { DesignPageAssetMimeType, DesignPageAssetRole } from "./design-assets"
export type {
  CanvasPluginEnvelope,
  CanvasPluginErrorCode,
  CanvasPluginManifest,
  CanvasPluginPermission,
  CanvasPluginRecord,
  CanvasPluginStateEvent,
  CanvasPluginStatus,
  CanvasPluginSource
} from "./design-canvas-plugin"
export {
  CANVAS_PLUGIN_PROTOCOL,
  CANVAS_PLUGIN_PROTOCOL_VERSION,
  CANVAS_PLUGIN_IPC_CHANNELS,
  CANVAS_PLUGIN_PERMISSIONS,
  RESERVED_CANVAS_PLUGIN_IDS
} from "./design-canvas-plugin"
import type {
  CanvasEditorThemeUpdate,
  CanvasThemeSnapshot,
  CanvasThemeUpdate
} from "./design-canvas-theme"
import type { CanvasDomImportSummary, CanvasDomPreviewKind } from "./design-canvas-dom-snapshot"
import type { CanvasLayoutPlan, CanvasViewPlan } from "./design-canvas-plan"
import type { CanvasInteractivePreviewArtifact, CanvasInteractivePreviewRequest } from "./design-canvas-preview-ipc"
export type { CanvasInteractivePreviewArtifact, CanvasInteractivePreviewRequest } from "./design-canvas-preview-ipc"
export const DESIGN_CANVAS_CAPTURE_SCHEME = "design-canvas-capture"
export const DESIGN_CANVAS_SCHEME = "design-canvas"
export const DESIGN_CANVAS_HOST = "editor"
export const DESIGN_CANVAS_ORIGIN = `${DESIGN_CANVAS_SCHEME}://${DESIGN_CANVAS_HOST}`
export const DESIGN_CANVAS_PROTOCOL = "design-canvas/1"

export { DESIGN_CANVAS_CHANNELS } from "./design-canvas-editor-ipc"

export interface CanvasDocumentRef {
  sessionId: string
  engineVersion: string
  revision: number
  documentRef: string
}

export const CANVAS_LAYOUT_MODES = [
  "NONE",
  "HORIZONTAL",
  "VERTICAL",
  "WRAP",
  "VERTICAL_WRAP",
  "GRID"
] as const
export const CANVAS_GRID_TRACK_SIZINGS = ["FIXED", "FR", "AUTO"] as const
export const CANVAS_MAX_GRID_TRACKS = 128
const canvasLayoutContainers = new Set([
  "FRAME",
  "GROUP",
  "SECTION",
  "COMPONENT",
  "COMPONENT_SET",
  "INSTANCE"
])

export function isCanvasLayoutContainer(type: string): boolean {
  return canvasLayoutContainers.has(type)
}

export interface CanvasGridTrack {
  sizing: (typeof CANVAS_GRID_TRACK_SIZINGS)[number]
  value: number
}

export interface CanvasGridPosition {
  column: number
  row: number
  columnSpan: number
  rowSpan: number
}

export interface CanvasFontVariation {
  axis: string
  value: number
}

export interface CanvasFontFeature {
  tag: string
  enabled: boolean
}

export interface CanvasStyleRun {
  start: number
  length: number
  style: Record<string, unknown>
}

export function isCanvasGridTrack(value: unknown): value is CanvasGridTrack {
  if (!value || typeof value !== "object") return false
  const track = value as Partial<CanvasGridTrack>
  return (
    CANVAS_GRID_TRACK_SIZINGS.some((sizing) => sizing === track.sizing) &&
    typeof track.value === "number" &&
    Number.isFinite(track.value) &&
    track.value >= 0 &&
    track.value <= 16_384 &&
    (track.sizing !== "FR" || track.value > 0)
  )
}

export function isCanvasGridPosition(value: unknown): value is CanvasGridPosition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const position = value as Partial<CanvasGridPosition>
  return Number.isSafeInteger(position.column) && position.column! >= 0 && position.column! < CANVAS_MAX_GRID_TRACKS &&
    Number.isSafeInteger(position.row) && position.row! >= 0 && position.row! < CANVAS_MAX_GRID_TRACKS &&
    Number.isSafeInteger(position.columnSpan) && position.columnSpan! >= 1 && position.columnSpan! <= CANVAS_MAX_GRID_TRACKS &&
    Number.isSafeInteger(position.rowSpan) && position.rowSpan! >= 1 && position.rowSpan! <= CANVAS_MAX_GRID_TRACKS
}

export interface CanvasProperties {
  name?: string
  x?: number
  y?: number
  width?: number
  height?: number
  cornerRadius?: number
  cornerSmoothing?: number
  layoutMode?: (typeof CANVAS_LAYOUT_MODES)[number]
  itemSpacing?: number
  gridTemplateRows?: CanvasGridTrack[]
  gridTemplateColumns?: CanvasGridTrack[]
  gridRowGap?: number
  gridColumnGap?: number
  gridPosition?: CanvasGridPosition | null
  layoutGrids?: Array<{
    visible?: boolean
    color?: { r: number; g: number; b: number; a: number }
    pattern?: "COLUMNS" | "ROWS" | "GRID" | "STRIPES"
    axis?: "X" | "Y"
    type?: "MIN" | "CENTER" | "MAX" | "STRETCH"
    alignment?: "MIN" | "CENTER" | "MAX" | "STRETCH"
    count?: number | null
    numSections?: number
    offset?: number
    sectionSize?: number
    gutterSize?: number
  }>
  text?: string
  fontSize?: number
  fontFamily?: string
  fontWeight?: number
  textAlignHorizontal?: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED"
  opacity?: number
  visible?: boolean
  locked?: boolean
  paddingTop?: number
  paddingBottom?: number
  paddingLeft?: number
  paddingRight?: number
  fill?: string
  stroke?: string
  strokeWeight?: number
  strokeMiterLimit?: number
  independentStrokeWeights?: boolean
  borderTopWeight?: number
  borderRightWeight?: number
  borderBottomWeight?: number
  borderLeftWeight?: number
  primaryAxisAlign?: "MIN" | "CENTER" | "MAX" | "SPACE_BETWEEN"
  counterAxisAlignContent?: "AUTO" | "SPACE_BETWEEN"
  minWidth?: number | null
  maxWidth?: number | null
  minHeight?: number | null
  maxHeight?: number | null
  layoutPositioning?: "AUTO" | "ABSOLUTE"
  itemReverseZIndex?: boolean
  strokesIncludedInLayout?: boolean
  layoutDirection?: "AUTO" | "LTR" | "RTL"
  shadow?: CanvasShadow
  fills?: CanvasPaintInput[]
  strokes?: CanvasStrokeInput[]
  effects?: CanvasShadow[]
  textAutoResize?: "NONE" | "HEIGHT" | "WIDTH_AND_HEIGHT"
  textTruncation?: "DISABLED" | "ENDING"
  maxLines?: number | null
  textCase?: "ORIGINAL" | "UPPER" | "LOWER" | "TITLE"
  paragraphIndent?: number
  listSpacing?: number
  fontVariations?: CanvasFontVariation[]
  fontFeatures?: CanvasFontFeature[]
  styleRuns?: CanvasStyleRun[]
}

export interface CanvasShadow {
  color: string
  x: number
  y: number
  blur: number
  kind?: "DROP_SHADOW" | "INNER_SHADOW"
}

export type CanvasVariableType = "COLOR" | "FLOAT" | "BOOLEAN" | "STRING"

interface CanvasCreate {
  parentId: string
  binding?: string
  properties?: CanvasProperties
}

export type CanvasOperation =
  | CanvasPaintUpdate
  | (CanvasCreate & { type: "create_frame" })
  | (CanvasCreate & { type: "create_shape"; shape: "RECTANGLE" | "ELLIPSE" | "LINE" })
  | (CanvasCreate & { type: "create_text"; properties: CanvasProperties & { text: string } })
  | { type: "update_node"; nodeId: string; properties: CanvasProperties }
  | { type: "set_prototype_link"; nodeId: string; targetNodeId: string | null }
  | { type: "set_prototype_view"; nodeId: string; metadata: Record<string, unknown> }
  | { type: "set_prototype_action"; nodeId: string; action: Record<string, unknown>; index?: number }
  | { type: "remove_prototype_action"; nodeId: string; index: number }
  | { type: "delete_node"; nodeId: string }
  | (CanvasCreate & { type: "create_vector"; svg: string })
  | { type: "image_fill"; nodeId: string; bytes: Uint8Array; fillIndex?: number }
  | { type: "move_node"; nodeId: string; parentId: string; index?: number }
  | { type: "duplicate_node"; nodeId: string; parentId?: string; binding?: string }
  | { type: "bind_variable"; nodeId: string; field: string; variableId: string }
  | { type: "create_variable_collection"; name: string; binding?: string }
  | { type: "create_variable_mode"; collectionId: string; name: string; binding?: string }
  | {
      type: "create_variable"
      collectionId: string
      name: string
      variableType: CanvasVariableType
      value: string | number | boolean
      binding?: string
    }
  | { type: "set_variable"; variableId: string; modeId: string; value: string | number | boolean }
  | { type: "apply_variable_mode"; nodeId: string; collectionId: string; modeId: string }

export const CANVAS_BATCH_LIMIT = 25
export const CANVAS_SECTION_BATCH_LIMIT = 80
export const CANVAS_BATCH_MAX_BYTES = 1024 * 1024

export interface CanvasBatchRequest {
  protocol: typeof DESIGN_CANVAS_PROTOCOL
  commandId: string
  baseRevision: number
  operations: CanvasOperation[]
  sectionId?: string
}

export type CanvasBatchResult =
  | { status: "committed"; revision: number; bindings: Record<string, string> }
  | { status: "conflict" | "busy" | "unavailable" | "cancelled"; revision: number }
  | { status: "rejected"; revision: number; message: string }

export function isCanvasBatchSizeAllowed(batch: CanvasBatchRequest): boolean {
  if (
    batch.sectionId !== undefined &&
    (typeof batch.sectionId !== "string" || !/^[\w-]{1,64}$/.test(batch.sectionId))
  )
    return false
  if (
    !Array.isArray(batch.operations) ||
    !batch.operations.length ||
    batch.operations.length > (batch.sectionId ? CANVAS_SECTION_BATCH_LIMIT : CANVAS_BATCH_LIMIT)
  )
    return false
  let assetBytes = 0
  const json = JSON.stringify(batch.operations, (_key, value: unknown) => {
    if (!(value instanceof Uint8Array)) return value
    assetBytes += value.byteLength
    return undefined
  })
  return (
    assetBytes <= 8 * CANVAS_BATCH_MAX_BYTES &&
    new TextEncoder().encode(json).byteLength <= CANVAS_BATCH_MAX_BYTES
  )
}

export interface CanvasNodeSummary {
  id: string
  parentId: string | null
  type: string
  name: string
  text: string
  layoutMode: string
  x: number
  y: number
  width: number
  height: number
  imageFillIndex?: number
  visible?: boolean
  locked?: boolean
}

export interface CanvasRunTarget {
  startRevision: number
  pageId: string
  selectedNodeIds: string[]
}

export interface CanvasState {
  revision: number
  pageId: string
  nodes: CanvasNodeSummary[]
  selection: string[]
  editing?: boolean
  saving?: boolean
  canUndo: boolean
  canRedo: boolean
}

export interface CanvasLayerSelection {
  pageId: string
  selectedNodeIds: string[]
}

export type CanvasImportFocus = "page" | { nodeIds: string[] }

export type CanvasCommand =
  | {
      type:
        | "get_state"
        | "flush_edit"
        | "lock_dom_insert"
        | "unlock_dom_insert"
        | "undo"
        | "redo"
        | "export_scene_json"
        | "export_fig"
        | "capture_png"
        | "dispose"
    }
  | { type: "batch_edit"; batch: CanvasBatchRequest }
  | { type: "inspect_canvas"; query: CanvasInspection }
  | { type: "capture_target_png"; nodeId?: string }
  | {
      type: "load_scene_json"
      json: string
      images?: CanvasBinaryImages
      durable?: boolean
      documentId?: string
      canUndo?: boolean
      canRedo?: boolean
      message?: string
      preserveView?: boolean
      restoreSelection?: CanvasLayerSelection
      fitImport?: CanvasImportFocus
      diagnostics?: CanvasDiagnostic[]
      preservePluginIncarnation?: boolean
    }
  | { type: "set_read_only"; value: boolean }
  | { type: "set_target"; pageId: string; selectedNodeIds: string[] }
  | { type: "set_viewport"; viewport: CanvasViewportState }
  | { type: "ack_edit"; revision: number; canUndo: boolean; canRedo: boolean; message?: string }
  | {
      type: "plugin_request"
      pluginId: string
      requestId: number
      path: string
      method: string
      values: unknown[]
      permissions?: import("./design-canvas-plugin").CanvasPluginPermission[]
      editorEpoch?: string
      incarnation?: number
    }
  | {
      type: "plugin_start"
      pluginId: string
      source: string
      html?: string
      command?: string
      permissions: import("./design-canvas-plugin").CanvasPluginPermission[]
      editorEpoch: string
      incarnation: number
    }
  | { type: "plugin_stop"; pluginId: string }
  | { type: "plugin_ui_message"; pluginId: string; value: unknown }
  | { type: "plugin_event"; pluginId?: string; value: unknown }
  | { type: "import_fig"; bytes: Uint8Array }

export interface CanvasCommandRequest {
  editorEpoch: string
  requestId: string
  command: CanvasCommand
}

export type CanvasCommandValue =
  | CanvasState
  | CanvasBatchResult
  | CanvasInspectionValue
  | { revision: number; bytes: Uint8Array }
  | { json: string; images: CanvasBinaryImages }
  | { bytes: Uint8Array }
  | { state: CanvasState; diagnostics: string[] }
  | { pluginResult: unknown }
  | { disposed: true }

export type CanvasCommandResponse = {
  editorEpoch: string
  requestId: string
} & ({ ok: true; value: CanvasCommandValue } | { ok: false; error: string })

export interface CanvasEditorReadyPayload {
  editorEpoch: string
  engineVersion: string
  canvasKitLoaded: boolean
  loadedFonts: string[]
  error?: string
}

export interface DesignCanvasBridge {
  change(payload: CanvasEditorChange & { editorEpoch: string }): void
  requestPreviewMode?(mode: "preview" | "editor"): void
  requestFonts(editorEpoch: string, family?: string, style?: string): Promise<CanvasFontResult>
  ready(payload: CanvasEditorReadyPayload): void
  onCommand(listener: (request: CanvasCommandRequest) => void): () => void
  sendResult(response: CanvasCommandResponse): void
  cancel(listener: (requestId: string) => void): () => void
  onTheme?(listener: (update: CanvasEditorThemeUpdate) => void): () => void
  onPluginState?(listener: (event: import("./design-canvas-plugin").CanvasPluginStateEvent) => void): () => void
  openPluginManager?(): void
  listPlugins?(): Promise<import("./design-canvas-plugin").CanvasPluginRecord[]>
  startPlugin?(pluginId: string, command?: string): Promise<unknown>
  stopPlugin?(pluginId: string): Promise<unknown>
  restartPlugin?(pluginId: string, command?: string): Promise<unknown>
  setPluginModalVisibility?(visible: boolean): void
  emitPluginEvent?(event: unknown): void
  setPluginIncarnation?(incarnation: number): void
  openPluginView?(pluginId: string, options?: { html?: string; width?: number; height?: number; visible?: boolean }): Promise<unknown>
  closePluginView?(pluginId: string): Promise<unknown>
  setPluginViewVisibility?(pluginId: string, visible: boolean): Promise<unknown>
  pluginStorageGet?(pluginId: string, key: string): Promise<import("./design-canvas-plugin").CanvasPluginStorageValue | null>
  pluginStorageSet?(pluginId: string, key: string, value: import("./design-canvas-plugin").CanvasPluginStorageValue): Promise<void>
  pluginStorageDelete?(pluginId: string, key: string): Promise<void>
  pluginStorageKeys?(pluginId: string): Promise<string[]>
  emitPluginUiMessage?(pluginId: string, value: unknown): void
  emitPluginLog?(pluginId: string, level: "info" | "warn" | "error", message: string): void
  emitPluginCrash?(pluginId: string, error: { message: string; stack?: string }): void
}

/** Sort object keys so a replay does not depend on IPC caller property order. */
export function canvasBatchFingerprint(batch: CanvasBatchRequest): string {
  return JSON.stringify(batch, (_key, value: unknown) =>
    value instanceof Uint8Array
      ? Array.from(value)
      : value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value
  )
}

export type CanvasSourceKind = "blank" | "fig" | "html" | "url" | "pixso_zip"

export interface CanvasSessionMeta {
  source: CanvasSourceKind
  revision: number
  previewRevision?: number
}

export interface SerializedCanvasScene {
  version: 1
  revision: number
  pageId: string
  graph: Record<string, unknown>
}

export type CanvasBinaryImages = Record<string, Uint8Array>

export interface CanvasSceneTransfer {
  json: string
  images?: CanvasBinaryImages
}

export interface CanvasSceneBundle {
  scene: SerializedCanvasScene
  images: CanvasBinaryImages
}

export interface CanvasAssetRef {
  sha256: string
  ext: "png" | "jpg" | "gif" | "webp" | "bin"
  bytes: number
}

export interface CanvasDocument {
  schemaVersion: 1
  engineVersion: string
  sessionId: string
  revision: number
  scene: SerializedCanvasScene
  assets: Record<string, CanvasAssetRef>
}

export interface CanvasDiagnostic {
  code: string
  severity: "info" | "warning" | "error"
  message: string
  nodeId?: string
  pageId?: string
}

export type CanvasDiagnosticSource = "pixso" | "fig" | "scene" | "sketch"

export interface CanvasDiagnosticsState {
  items: CanvasDiagnostic[]
  source: CanvasDiagnosticSource
  truncated: boolean
}

export interface CanvasImportPageSummary {
  jobId: string
  fileName: string
  defaultTitle: string
  pages: Array<{ id: string; name: string }>
}

export type CanvasImportStageSummary = CanvasImportPageSummary

export interface DesignCanvasCreationOptions {
  groupId?: string
  groupPosition?: number
  initialSettings?: Partial<DesignSessionSettings>
  designSystemId?: string | null
  preferredModelId?: string
}

export interface DesignCanvasCreateRequest extends DesignCanvasCreationOptions {
  requestId: string
  designSystemId?: string
  workspaceParentPath?: string
  workspacePath?: string
}

export interface CanvasFigImportCommit extends DesignCanvasCreationOptions {
  jobId: string
  commandId: string
  title?: string
}

export type CanvasAvailabilityStatus =
  | { status: "ready"; attachmentId: string; editorEpoch: string; revision: number }
  | { status: "unavailable"; message: string }

export interface CanvasViewportState {
  x: number
  y: number
  zoom: number
}

export interface CanvasAttachment {
  sessionId: string
  attachmentId: string
}

export interface CanvasBounds {
  x: number
  y: number
  width: number
  height: number
}

export type CanvasEditorChange =
  | { type: "dirty" | "context-lost" }
  | {
      type: "commit"
      json: string
      images?: CanvasBinaryImages
      commandId: string
      baseRevision: number
    }
  | { type: "history"; action: "undo" | "redo"; commandId: string; baseRevision: number }
  | { type: "viewport"; viewport: CanvasViewportState }
  | { type: "image-selection"; canReplace: boolean; selection: CanvasLayerSelection }

export type CanvasFontResult =
  | {
      status: "catalog"
      platform: string
      complete: boolean
      fonts: Array<{
        family: string
        faces: Array<{ style: string; weight: number; italic: boolean }>
      }>
    }
  | {
      status: "face"
      bytes: Uint8Array
      family: string
      style: string
      weight: number
      italic: boolean
      match: "exact" | "closest"
    }
  | { status: "missing" | "oversized" | "invalid" }
  | { status: "retryable"; reason: "scanning" | "busy" | "timeout" | "changed" }

export type CanvasSessionStatus = {
  sessionId: string
  attachmentId: string
  status: "saving" | "committed" | "recovering" | "unavailable" | "error" | "image-selection"
  canReplaceImage?: boolean
  revision?: number
  message?: string
}

export { CANVAS_API } from "./design-canvas-app-ipc"

export const DESIGN_CONVERSION_HTML_MAX_BYTES = 15 * 1024 * 1024

export type CanvasDomSource =
  | { type: "local" }
  | { type: "url"; url: string }
  | { type: "current-browser"; allowRestrictedPage?: boolean; documentGeneration?: number }
  | { type: "staged-package"; stageId: string; entryPath: string }
  | {
      type: "html-session"
      sessionId: string
      expectedArtifactRevision: number
      expectedWorkspaceRevision?: number
      expectedTweakRevision?: number
      variationId: import("./design-package").DesignPreviewVariationId
      renderedPreview?: {
        html: string
        width: number
        height: number
        hasLiveControlState?: boolean
      }
    }
export interface CanvasDomImportRequest {
  requestId: string
  source: CanvasDomSource
  split?: CanvasSplitOptions
  workspacePath?: string
  workspaceParentPath?: string
  targetSessionId?: string
  expectedWorkspaceRevision?: number
}
export type CanvasDomImportStage =
  | { status: "choose-entry"; jobId: string; entries: string[]; defaultEntry: string }
  | {
      status: "ready"
      boards?: CanvasBoardChoice[]
      jobId: string
      title: string
      width: number
      height: number
      diagnostics: CanvasDiagnostic[]
      preview: Uint8Array
      summary?: CanvasDomImportSummary
      previewKind?: CanvasDomPreviewKind
    }
  | { status: "needs_user_action"; error: string }
  | { status: "cancelled" }
export type CanvasDomImportCommit = {
  jobId: string
  commandId: string
  selections?: CanvasBoardSelection[]
} & (
  | ({ mode: "new"; title?: string } & DesignCanvasCreationOptions)
  | ({ mode: "insert"; baseRevision: number; expectedWorkspacePath?: string } & CanvasAttachment)
)
export type CanvasDomInsertResult = { status: "inserted" | "conflict" | "busy"; revision: number }
export type CanvasDomCommitResult<Session> = (
  | { status: "created"; session: Session }
  | CanvasDomInsertResult
) & {
  additionalSessions?: Session[]
}
export interface CanvasDomImportProgress {
  jobId: string
  message: string
}

export interface CanvasImageRef {
  assetId: string
  filename: string
  mimeType: DesignPageAssetMimeType
  width: number
  height: number
  bytes: number
  role?: DesignPageAssetRole
  note?: string
}

export type CanvasImageInput = Pick<CanvasImageRef, "assetId" | "role" | "note">

export type CanvasImagePlacementTarget =
  | { kind: "insert" }
  | { kind: "replace"; nodeId: string; fillIndex: number }
export interface CanvasImagePlacement extends CanvasAttachment {
  commandId: string
  baseRevision: number
  pageId: string
  assetId: string
  target: CanvasImagePlacementTarget
}

export type CanvasImagePickerResult =
  | { status: "cancelled" }
  | {
      status: "ready"
      assets: CanvasImageRef[]
      placement?: Pick<CanvasImagePlacement, "baseRevision" | "pageId" | "target">
    }

export interface DesignCanvasApi<Session> {
  pickImageAssets(
    request: CanvasAttachment & { intent: "attach" | "insert" | "replace" }
  ): Promise<CanvasImagePickerResult>
  placeImage(request: CanvasImagePlacement): Promise<CanvasBatchResult>
  create(request: DesignCanvasCreateRequest): Promise<Session>
  attach(request: {
    sessionId: string
    bounds: CanvasBounds
    viewportSeq: number
    theme?: CanvasThemeSnapshot
  }): Promise<CanvasAvailabilityStatus>
  setTheme(request: CanvasAttachment & CanvasThemeUpdate): Promise<{ applied: boolean }>
  setViewport(
    request: CanvasAttachment & { bounds: CanvasBounds; viewportSeq: number; visible: boolean }
  ): Promise<{ applied: boolean }>
  refresh(request: CanvasAttachment): Promise<void>
  flush(request: CanvasAttachment): Promise<void>
  inspect(request: { sessionId: string; selection?: string[] }): Promise<unknown>
  detach(request: CanvasAttachment): Promise<void>
  getPreview(request: { sessionId: string; revision?: number }): Promise<Uint8Array | null>
  getInteractivePreview(request: CanvasInteractivePreviewRequest): Promise<CanvasInteractivePreviewArtifact>
  history(
    request: CanvasAttachment & { action: "undo" | "redo"; commandId: string; baseRevision: number }
  ): Promise<number>
  stageImport(request: {
    workspacePath?: string
    workspaceParentPath?: string
    requestId: string
  }): Promise<CanvasImportStageSummary | null>
  commitImport(request: CanvasFigImportCommit): Promise<Session>
  stagePixsoImport(request: CanvasPixsoImportRequest): Promise<CanvasPixsoImportStage | null>
  commitPixsoImport(request: CanvasPixsoImportCommit): Promise<CanvasDomCommitResult<Session>>
  cancelJob(request: { jobId: string }): Promise<void>
  stageDomImport(request: CanvasDomImportRequest): Promise<CanvasDomImportStage>
  renderDomImport(request: { jobId: string; entry: string }): Promise<CanvasDomImportStage>
  commitDomImport(request: CanvasDomImportCommit): Promise<CanvasDomCommitResult<Session>>
  cancelDomImport(request: { jobId: string }): Promise<void>
  onDomImportProgress(listener: (progress: CanvasDomImportProgress) => void): () => void
  onStatus(listener: (status: CanvasSessionStatus) => void): () => void
  onJobProgress(
    listener: (progress: { jobId: string; phase: "choosing" | "decoding" | "ready" }) => void
  ): () => void
}

export { CANVAS_DECODER_CHANNELS } from "./design-canvas-decoder-ipc"

export interface CanvasDecodeResult {
  scene: string
  images?: CanvasBinaryImages
  pages: Array<{ id: string; name: string; frames: Array<{ id: string; name: string }> }>
  diagnostics: CanvasDiagnostic[]
  preview?: Uint8Array
}

export interface CanvasRunProgress {
  runId: string
  startRevision: number
  latestRevision: number
  committedBatches: number
  documentIds?: string[]
  sections?: string[]
  completedSections?: string[]
  referenceObserved?: boolean
  referenceNotes?: string
  viewPlan?: CanvasViewPlan
  layoutPlan?: CanvasLayoutPlan
  /** Latest canvas_check_layout result retained for Goal checkpoints. */
  diagnostics?: CanvasLayoutDiagnostic[]
  layoutChecked?: boolean
  outcome?: "completed" | "inspection" | "partial"
}

export interface CanvasContextDocument {
  documentId: string
  filename: string
  kind: "design-system" | "requirement" | "instruction"
  text: string
  truncated?: boolean
}

export type CanvasScenario = "web" | "dashboard" | "mobile" | "poster" | "slide"

export interface CanvasAgentNode extends CanvasNodeSummary {
  bounds: CanvasBounds
  childCount: number
  locked: boolean
  visible: boolean
  properties?: CanvasProperties
  nextTextOffset?: number
}

export interface CanvasLayoutNode {
  id: string
  parentId: string | null
  type: string
  name: string
  bounds: CanvasBounds
  boundsInParent?: CanvasBounds
  layoutSize?: Pick<CanvasBounds, "width" | "height">
  layoutMode?: string
  absolute?: boolean
  clipsContent?: boolean
  masked?: boolean
  visible?: boolean
  textTruncated?: boolean
  textOverflow?: boolean
  clippedBy?: string
}

export interface CanvasLayoutDiagnostic {
  nodeId: string
  relatedNodeId?: string
  kind: "overlap" | "clip" | "overflow" | "text_truncation"
  severity: "error" | "warning"
  bounds: CanvasBounds
  message: string
}

export interface CanvasNodeQuery {
  nodeIds?: string[]
  parentId?: string
  namePattern?: string
  depth?: number
  limit?: number
  offset?: number
  detail?: boolean
  textOffset?: number
}

export type CanvasInspection =
  | { kind: "state" }
  | { kind: "selection" }
  | ({ kind: "nodes" } & CanvasNodeQuery)
  | { kind: "layout"; nodeId?: string }

export interface CanvasPageSummary {
  id: string
  name: string
  childCount: number
}

export interface CanvasInspectionValue {
  kind: CanvasInspection["kind"]
  revision: number
  pageId: string
  selection?: string[]
  pages?: CanvasPageSummary[]
  artboards?: Array<{ id: string; name: string; bounds: CanvasBounds }>
  nodeCount?: number
  artboardCount?: number
  occupiedBounds?: CanvasBounds[]
  variables?: {
    collections: Array<{ id: string; name: string; modes: Array<{ id: string; name: string }> }>
    variables: Array<{ id: string; collectionId: string; name: string; type: string }>
  }
  nodes?: CanvasAgentNode[]
  layout?: CanvasLayoutNode[]
  truncated?: boolean
  nextOffset?: number
}

export type CanvasAccessFailure = { status: "unavailable" | "busy" | "cancelled"; revision: number }
