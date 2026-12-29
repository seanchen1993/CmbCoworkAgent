import type { CanvasDiagnostic } from "./design-canvas"
import { prototypePlugin } from "./design-canvas-split"

/** Structural scene types keep shared contracts independent from the canvas bundle. */
export interface PrototypePluginDataEntry {
  pluginId: string
  key: string
  value: string
}

export interface PrototypeSceneNode {
  id: string
  visible: boolean
  type: string
  name?: string
  width?: number
  height?: number
  childIds: string[]
  pluginData?: PrototypePluginDataEntry[]
}

export interface PrototypeSceneGraph {
  getPages(): PrototypeSceneNode[]
  getNode(id: string): PrototypeSceneNode | undefined
}

export const PROTOTYPE_DATA_KEY = "design-canvas.prototype.v1"
export const PROTOTYPE_VIEW_KEY = "view"
export const PROTOTYPE_INTERACTION_KEY = "interaction"
export const PROTOTYPE_MANIFEST_KEY = "manifest"
export const PROTOTYPE_MAX_JSON_BYTES = 512 * 1024

export type PrototypeEvent = "click" | "pointerdown" | "hover" | "focus" | "keydown" | "change"
export type PrototypePlacement = "center" | "anchor" | "top" | "bottom" | "left" | "right" | "manual"
export type PrototypeDismiss = "backdrop" | "outside" | "escape" | "none"
export type PrototypeOverlayKind = "dialog" | "drawer" | "popover" | "menu"
export type PrototypeOverlayScope = "screen" | "global"
export type PrototypeTransition = "instant" | "fade" | "slide-left" | "slide-right" | "slide-up" | "slide-down"

export type PrototypeAction =
  | { type: "navigate"; targetScreenId: string; transition?: PrototypeTransition }
  | { type: "back" }
  | { type: "reset" }
  | { type: "open-overlay"; overlayId: string; placement?: PrototypePlacement }
  | { type: "close-overlay"; overlayId?: string }
  | { type: "swap-overlay"; overlayId: string }
  | { type: "toggle-dropdown"; overlayId: string }
  | { type: "select-option"; optionId: string; value: string | number | boolean; stateKey?: string; textNodeId?: string }
  | { type: "set-state"; stateKey: string; value: string | number | boolean; scope?: "screen" | "flow" | "global" }
  | { type: "set-text"; nodeId: string; value: string }
  | { type: "scroll-to"; nodeId?: string; x?: number; y?: number }

export interface PrototypeTrigger {
  id: string
  sourceNodeId: string
  event: PrototypeEvent
  key?: string
  condition?: { stateKey: string; equals: string | number | boolean }
  actions: PrototypeAction[]
}

export interface PrototypeAnchorBinding {
  screenId: string
  anchorNodeId: string
}

export interface PrototypeOverlay {
  id: string
  canvasPageId: string
  nodeId: string
  kind: PrototypeOverlayKind
  scope: PrototypeOverlayScope
  baseScreenIds: string[]
  placement: PrototypePlacement
  anchorBindings?: PrototypeAnchorBinding[]
  manualRect?: { x: number; y: number; width: number; height: number }
  backdrop: boolean
  dismiss: PrototypeDismiss[]
  scrollable: boolean
  fixed?: boolean
  ownerOverlayId?: string
}

export interface PrototypeScreen {
  id: string
  canvasPageId: string
  nodeId: string
  title: string
  width: number
  height: number
  order: number
}

export interface PrototypeStateBinding {
  stateKey: string
  nodeId: string
  property: "visible" | "text" | "checked" | "selected" | "variant"
  /** Explicitly selects a state tier. Omitted keeps screen > flow > global precedence. */
  scope?: "screen" | "flow" | "global"
  valueMap?: Record<string, string | number | boolean>
}

export interface PrototypeFlow {
  id: string
  name: string
  startScreenId: string
}

export interface PrototypeSuggestion {
  id: string
  kind: "screen" | "overlay" | "trigger" | "state"
  sourceNodeId: string
  targetNodeId?: string
  reason: string
  confidence: number
}

export interface PrototypeManifest {
  version: 1
  sourceRevision: number
  canvasPages: Array<{ id: string; name: string; order: number }>
  flows: PrototypeFlow[]
  screens: PrototypeScreen[]
  overlays: PrototypeOverlay[]
  triggers: PrototypeTrigger[]
  stateBindings: PrototypeStateBinding[]
  suggestions?: PrototypeSuggestion[]
  diagnostics: CanvasDiagnostic[]
}

export interface PrototypeViewMetadata {
  version: 1
  /** Optional CanvasViewPlan id used to resolve AI-created shell references. */
  planId?: string
  kind: "screen" | "dialog" | "drawer" | "popover" | "menu" | "state_matrix" | "module"
  baseScreenId?: string
  baseScreenIds?: string[]
  triggerLabel?: string
  backdrop?: boolean
  anchorRect?: { x: number; y: number; width: number; height: number }
  placement?: PrototypePlacement
  scope?: PrototypeOverlayScope
  anchorNodeId?: string
  dismiss?: PrototypeDismiss[]
  scrollable?: boolean
  fixed?: boolean
}

export interface PrototypeManifestMetadata {
  version: 1
  flows?: PrototypeFlow[]
  stateBindings?: PrototypeStateBinding[]
}

export interface LegacyPrototypeInteraction {
  id: string
  trigger: "ON_CLICK" | "ON_HOVER" | "ON_PRESS" | "ON_DELAY"
  action: "NAVIGATE" | "OPEN_OVERLAY" | "CLOSE_OVERLAY" | "BACK" | "SWAP_OVERLAY" | "SCROLL_TO"
  destinationId?: string
  transition?: string
  overlay?: { placement?: string; backdrop?: boolean }
  scrollBehavior?: string
}

export interface LegacyPrototypeDataV1 {
  version: 1
  interactions: LegacyPrototypeInteraction[]
  flowStartingPoint?: boolean
}

function jsonEntry(node: Pick<PrototypeSceneNode, "pluginData"> | undefined, key: string): unknown {
  const value = node?.pluginData?.find((entry) => entry.pluginId === prototypePlugin && entry.key === key)?.value
  if (typeof value !== "string" || value.length > PROTOTYPE_MAX_JSON_BYTES) return undefined
  try { return JSON.parse(value) } catch { return undefined }
}

export function readPrototypeMetadata<T = unknown>(node: Pick<PrototypeSceneNode, "pluginData"> | undefined, key: string): T | undefined {
  return jsonEntry(node, key) as T | undefined
}

export function readPrototypeView(node: Pick<PrototypeSceneNode, "pluginData"> | undefined): PrototypeViewMetadata | undefined {
  const value = readPrototypeMetadata<Partial<PrototypeViewMetadata>>(node, PROTOTYPE_VIEW_KEY)
  if (!value || value.version !== 1 || typeof value.kind !== "string") return undefined
  return value as PrototypeViewMetadata
}

export function readLegacyPrototypeData(node: Pick<PrototypeSceneNode, "pluginData"> | undefined): LegacyPrototypeDataV1 {
  const value = readPrototypeMetadata<Partial<LegacyPrototypeDataV1>>(node, PROTOTYPE_DATA_KEY)
  if (value?.version === 1 && Array.isArray(value.interactions)) {
    return { version: 1, interactions: value.interactions as LegacyPrototypeInteraction[], flowStartingPoint: value.flowStartingPoint === true }
  }
  const target = node?.pluginData?.find((entry) => entry.pluginId === prototypePlugin && entry.key === "target")?.value
  return { version: 1, interactions: target ? [{ id: "legacy-target", trigger: "ON_CLICK", action: "NAVIGATE", destinationId: target }] : [] }
}

export function screenId(canvasPageId: string, nodeId: string): string {
  return `${canvasPageId}:${nodeId}`
}

export function normalizePrototypeAction(value: unknown, diagnostics: CanvasDiagnostic[], nodeId?: string): PrototypeAction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const action = value as Record<string, unknown>
  const type = action.type
  if (type === "back" || type === "reset") return { type }
  if (typeof type !== "string") return undefined
  const id = (key: string) => typeof action[key] === "string" && action[key] ? String(action[key]) : undefined
  if (type === "navigate") {
    const targetScreenId = id("targetScreenId") ?? id("destinationId")
    return targetScreenId ? { type, targetScreenId, ...(typeof action.transition === "string" ? { transition: action.transition as PrototypeTransition } : {}) } : undefined
  }
  if (type === "open-overlay" || type === "swap-overlay" || type === "toggle-dropdown") {
    const overlayId = id("overlayId") ?? id("destinationId")
    return overlayId ? { type, overlayId } : undefined
  }
  if (type === "close-overlay") return { type, ...(id("overlayId") ? { overlayId: id("overlayId") } : {}) }
  if (type === "scroll-to") return { type, ...(id("nodeId") ? { nodeId: id("nodeId") } : {}), ...(typeof action.x === "number" ? { x: action.x } : {}), ...(typeof action.y === "number" ? { y: action.y } : {}) }
  if (type === "set-text" && id("nodeId") && typeof action.value === "string") return { type, nodeId: id("nodeId")!, value: action.value }
  if (type === "set-state" && id("stateKey") && ["string", "number", "boolean"].includes(typeof action.value)) return { type, stateKey: id("stateKey")!, value: action.value as string | number | boolean, ...(action.scope === "screen" || action.scope === "flow" || action.scope === "global" ? { scope: action.scope } : {}) }
  if (type === "select-option" && id("optionId") && ["string", "number", "boolean"].includes(typeof action.value)) return { type, optionId: id("optionId")!, value: action.value as string | number | boolean, ...(id("stateKey") ? { stateKey: id("stateKey") } : {}), ...(id("textNodeId") ? { textNodeId: id("textNodeId") } : {}) }
  diagnostics.push({ code: "prototype-invalid-action", severity: "warning", message: `无法识别原型动作 ${type}`, nodeId })
  return undefined
}

export function hasPrototypeCycle(manifest: Pick<PrototypeManifest, "screens" | "triggers">): boolean {
  const edges = new Map<string, string[]>()
  for (const trigger of manifest.triggers) {
    const from = manifest.screens.find((screen) => screen.nodeId === trigger.sourceNodeId)?.id
    if (!from) continue
    for (const action of trigger.actions) if (action.type === "navigate") (edges.get(from) ?? edges.set(from, []).get(from)!).push(action.targetScreenId)
  }
  const active = new Set<string>(), done = new Set<string>()
  const visit = (id: string): boolean => {
    if (active.has(id)) return true
    if (done.has(id)) return false
    active.add(id)
    for (const next of edges.get(id) ?? []) if (visit(next)) return true
    active.delete(id); done.add(id); return false
  }
  return [...edges.keys()].some(visit)
}

export function collectPrototypeRoots(graph: PrototypeSceneGraph): { pages: PrototypeSceneNode[]; roots: PrototypeSceneNode[] } {
  const pages = graph.getPages()
  const roots = pages.flatMap((page) => page.childIds.map((id) => graph.getNode(id)).filter((node): node is PrototypeSceneNode => Boolean(node && node.visible && node.type === "FRAME")))
  return { pages, roots }
}
