export type CanvasPlanningProfile = "default" | "requirement-prototype"

export type CanvasViewKind =
  | "screen"
  | "dialog"
  | "drawer"
  | "popover"
  | "menu"
  | "state_matrix"
  | "module"

export type CanvasViewPresentation = "artboard" | "nested"

export interface CanvasViewPlanItem {
  id: string
  title: string
  kind: CanvasViewKind
  baseScreenId?: string
  triggerLabel?: string
  dedupeKey: string
  width: number
  height: number
  presentation: CanvasViewPresentation
}

export interface CanvasViewPlan {
  version: 1
  profile: CanvasPlanningProfile
  items: CanvasViewPlanItem[]
}

export interface CanvasShellSpec {
  viewId: string
  parentId: string
  baseScreenId?: string
  title: string
  x: number
  y: number
  width: number
  height: number
  /** Full frame in page coordinates. The artboard title is rendered above it. */
  contentBounds: { x: number; y: number; width: number; height: number }
  overlay?: {
    kind: Extract<CanvasViewKind, "dialog" | "drawer" | "popover" | "menu">
    backdrop: boolean
    anchorLabel?: string
    anchorRect?: { x: number; y: number; width: number; height: number }
  }
}

export interface CanvasLayoutPlan {
  version: 1
  pageId: string
  baseRevision: number
  bounds: { x: number; y: number; width: number; height: number }
  shells: CanvasShellSpec[]
}

export interface CanvasViewPlanDraftItem {
  id: string
  title: string
  kind: CanvasViewKind
  baseScreenId?: string
  triggerLabel?: string
  dedupeKey?: string
  width?: number
  height?: number
  presentation?: CanvasViewPresentation
}

export const CANVAS_VIEW_PLAN_LIMITS = {
  maxItems: 24,
  maxScreens: 6,
  maxOverlays: 12
} as const

const overlayKinds = new Set<CanvasViewKind>(["dialog", "drawer", "popover", "menu"])

export function isCanvasOverlayKind(kind: CanvasViewKind): kind is Extract<CanvasViewKind, "dialog" | "drawer" | "popover" | "menu"> {
  return overlayKinds.has(kind)
}

function defaultSize(kind: CanvasViewKind) {
  if (kind === "screen") return { width: 1440, height: 900 }
  if (isCanvasOverlayKind(kind)) return { width: 560, height: 420 }
  if (kind === "state_matrix") return { width: 760, height: 360 }
  return { width: 900, height: 560 }
}

function validDimension(value: number) {
  return Number.isFinite(value) && value > 0 && value <= 16_384
}

export function normalizeCanvasViewPlan(input: {
  profile: CanvasPlanningProfile
  items: readonly CanvasViewPlanDraftItem[]
  existing?: CanvasViewPlan
}): CanvasViewPlan {
  const source = input.existing?.items ? [...input.existing.items, ...input.items] : [...input.items]
  const byId = new Map<string, CanvasViewPlanItem>()
  const byDedupe = new Map<string, CanvasViewPlanItem>()

  for (const draft of source) {
    const title = draft.title.trim()
    const id = draft.id.trim()
    if (!id || !title) throw new Error("视图计划缺少 id 或 title")
    const size = defaultSize(draft.kind)
    const width = draft.width ?? size.width
    const height = draft.height ?? size.height
    if (!validDimension(width) || !validDimension(height)) throw new Error(`视图 ${id} 的尺寸无效`)
    if (isCanvasOverlayKind(draft.kind) && (!draft.baseScreenId?.trim() || !draft.triggerLabel?.trim()))
      throw new Error(`浮层 ${id} 必须提供 baseScreenId 和 triggerLabel`)
    const item: CanvasViewPlanItem = {
      id,
      title,
      kind: draft.kind,
      ...(draft.baseScreenId?.trim() ? { baseScreenId: draft.baseScreenId.trim() } : {}),
      ...(draft.triggerLabel?.trim() ? { triggerLabel: draft.triggerLabel.trim() } : {}),
      dedupeKey: draft.dedupeKey?.trim() || `${draft.kind}:${draft.baseScreenId ?? "root"}:${title}`,
      width,
      height,
      presentation: draft.presentation ?? "artboard"
    }
    const duplicate = byDedupe.get(item.dedupeKey)
    if (duplicate) {
      if (duplicate.kind !== item.kind)
        throw new Error(`dedupeKey ${item.dedupeKey} 不能合并不同类型的视图`)
      if (item.triggerLabel && item.triggerLabel !== duplicate.triggerLabel) {
        duplicate.triggerLabel = [duplicate.triggerLabel, item.triggerLabel]
          .filter((value, index, values) => values.indexOf(value) === index)
          .join("、")
      }
      continue
    }
    if (byId.has(item.id)) throw new Error(`视图计划 id 重复：${item.id}`)
    byId.set(item.id, item)
    byDedupe.set(item.dedupeKey, item)
  }

  const items = [...byId.values()]
  const screens = items.filter((item) => item.kind === "screen")
  const overlays = items.filter((item) => isCanvasOverlayKind(item.kind))
  const screenIds = new Set(screens.map((item) => item.id))
  for (const overlay of overlays) {
    if (!screenIds.has(overlay.baseScreenId!))
      throw new Error(`浮层 ${overlay.id} 引用了不存在的主屏 ${overlay.baseScreenId}`)
    const base = screens.find((item) => item.id === overlay.baseScreenId)
    if (base && overlay.width >= base.width && overlay.height >= base.height)
      throw new Error(`浮层 ${overlay.id} 不能使用主屏尺寸`)
  }
  if (input.profile === "requirement-prototype") {
    if (items.length > CANVAS_VIEW_PLAN_LIMITS.maxItems) throw new Error("需求视图计划超过 24 项")
    if (screens.length > CANVAS_VIEW_PLAN_LIMITS.maxScreens) throw new Error("需求主屏超过 6 个")
    if (overlays.length > CANVAS_VIEW_PLAN_LIMITS.maxOverlays) throw new Error("需求浮层超过 12 个")
  }
  return { version: 1, profile: input.profile, items }
}
