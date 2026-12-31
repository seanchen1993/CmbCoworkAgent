import type { CanvasBounds } from "../../../../shared/design-canvas"
import {
  isCanvasOverlayKind,
  type CanvasLayoutPlan,
  type CanvasShellSpec,
  type CanvasViewPlanItem
} from "../../../../shared/design-canvas-plan"

export function locateCanvasSpace(
  occupied: readonly CanvasBounds[],
  width: number,
  height: number,
  padding = 48
): { x: number; y: number } | null {
  const usable = occupied.filter(
    (box) =>
      [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
      box.width >= 0 &&
      box.height >= 0
  )
  let right = 0
  let bottom = 0
  for (const box of usable) {
    right = Math.max(right, box.x + box.width + padding)
    bottom = Math.max(bottom, box.y + box.height + padding)
  }
  const sorted = usable.sort((a, b) => a.y - b.y || a.x - b.x).slice(0, 64)
  const candidates = [
    { x: 0, y: 0 },
    ...sorted.flatMap((box) => [
      { x: Math.max(0, Math.ceil(box.x + box.width + padding)), y: Math.max(0, Math.floor(box.y)) },
      { x: Math.max(0, Math.floor(box.x)), y: Math.max(0, Math.ceil(box.y + box.height + padding)) }
    ]),
    { x: Math.ceil(right), y: 0 },
    { x: 0, y: Math.ceil(bottom) }
  ]
  return (
    candidates.find(
      ({ x, y }) =>
        x <= 100_000 &&
        y <= 100_000 &&
        usable.every(
          (box) =>
            x >= box.x + box.width + padding ||
            x + width + padding <= box.x ||
            y >= box.y + box.height + padding ||
            y + height + padding <= box.y
        )
    ) ?? null
  )
}

const GRID_GAP = 96
export const CANVAS_ARTBOARD_TITLE_HEIGHT = 56
const VERTICAL_GAP = GRID_GAP + CANVAS_ARTBOARD_TITLE_HEIGHT

function shell(
  item: CanvasViewPlanItem,
  x: number,
  y: number,
  pageId: string
): CanvasShellSpec {
  return {
    viewId: item.id,
    parentId: pageId,
    ...(item.baseScreenId ? { baseScreenId: item.baseScreenId } : {}),
    title: item.title,
    x,
    y,
    width: item.width,
    height: item.height,
    contentBounds: { x, y, width: item.width, height: item.height },
    ...(isCanvasOverlayKind(item.kind)
      ? {
          overlay: {
            kind: item.kind,
            backdrop: item.kind === "dialog" || item.kind === "drawer",
            anchorLabel: item.triggerLabel
          }
        }
      : {})
  }
}

export function locateCanvasLayout(
  occupied: readonly CanvasBounds[],
  items: readonly CanvasViewPlanItem[],
  pageId: string,
  baseRevision: number,
  existingShells: readonly CanvasShellSpec[] = []
): CanvasLayoutPlan | null {
  const retained = existingShells.filter((spec) => spec.parentId === pageId)
  const baseShells = new Map(retained.map((spec) => [spec.viewId, spec]))
  const blocked = [...occupied, ...retained].filter((box) =>
    [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width >= 0 && box.height >= 0
  )
  const additions = items.filter((item) => !baseShells.has(item.id))
  const positioned = new Map<string, CanvasShellSpec>()
  const local = new Map<string, CanvasShellSpec>()
  const screens = additions.filter((item) => item.kind === "screen")
  let rowY = 0
  let rowHeight = 0
  let cursorX = 0
  for (const [index, screen] of screens.entries()) {
    if (index > 0 && index % 3 === 0) {
      rowY += rowHeight + VERTICAL_GAP
      rowHeight = 0
      cursorX = 0
    }
    const related = additions.filter((item) => item.baseScreenId === screen.id)
    const overlays = related.filter((item) => isCanvasOverlayKind(item.kind))
    const matrices = related.filter((item) => item.kind === "state_matrix")
    const mainWidth = Math.max(screen.width, ...matrices.map((item) => item.width))
    const overlayX = cursorX + mainWidth + GRID_GAP
    local.set(screen.id, shell(screen, cursorX, rowY, pageId))

    let overlayBottom = rowY
    for (const overlay of overlays) {
      local.set(overlay.id, shell(overlay, overlayX, overlayBottom, pageId))
      overlayBottom += overlay.height + VERTICAL_GAP
    }
    let matrixBottom = rowY + screen.height + VERTICAL_GAP
    for (const matrix of matrices) {
      local.set(matrix.id, shell(matrix, cursorX, matrixBottom, pageId))
      matrixBottom += matrix.height + VERTICAL_GAP
    }
    const overlayWidth = overlays.length ? GRID_GAP + Math.max(...overlays.map((item) => item.width)) : 0
    cursorX += mainWidth + overlayWidth + GRID_GAP
    rowHeight = Math.max(rowHeight, matrixBottom - rowY - VERTICAL_GAP, overlayBottom - rowY - VERTICAL_GAP)
  }

  // Keep additions next to their existing screen whenever the corresponding lane is free.
  for (const item of additions) {
    if (local.has(item.id) || !item.baseScreenId) continue
    const base = baseShells.get(item.baseScreenId)
    const overlay = isCanvasOverlayKind(item.kind)
    if (!base || (!overlay && item.kind !== "state_matrix")) continue
    const x = overlay ? base.x + base.width + GRID_GAP : base.x
    let y = overlay ? base.y : base.y + base.height + VERTICAL_GAP
    for (const spec of [...retained, ...positioned.values()]) {
      if (spec.baseScreenId === item.baseScreenId && Boolean(spec.overlay) === overlay)
        y = Math.max(y, spec.y + spec.height + VERTICAL_GAP)
    }
    // Only obstacles that reach this column can affect the next position in the lane.
    const obstacles = blocked.filter((box) =>
      x < box.x + box.width + GRID_GAP && x + item.width + GRID_GAP > box.x
    ).sort((left, right) => left.y - right.y)
    for (const box of obstacles) {
      if (y + item.height + VERTICAL_GAP <= box.y) break
      y = Math.max(y, box.y + box.height + VERTICAL_GAP)
    }
    if (Math.abs(x) > 100_000 || Math.abs(y) > 100_000) return null
    const spec = shell(item, x, y, pageId)
    positioned.set(item.id, spec)
    blocked.push(spec)
  }

  let moduleY = screens.length ? rowY + rowHeight + VERTICAL_GAP : 0
  for (const item of additions) {
    if (local.has(item.id) || positioned.has(item.id)) continue
    local.set(item.id, shell(item, 0, moduleY, pageId))
    moduleY += item.height + VERTICAL_GAP
  }
  if (local.size) {
    const width = Math.max(...Array.from(local.values(), (spec) => spec.x + spec.width))
    const height = Math.max(...Array.from(local.values(), (spec) => spec.y + spec.height))
    const anchor = locateCanvasSpace(blocked, width, height, VERTICAL_GAP)
    if (!anchor) return null
    for (const item of additions) {
      const spec = local.get(item.id)
      if (!spec) continue
      const x = anchor.x + spec.x
      const y = anchor.y + spec.y
      if (x > 100_000 || y > 100_000) return null
      positioned.set(item.id, shell(item, x, y, pageId))
    }
  }

  const shells = [...retained, ...additions.map((item) => positioned.get(item.id)!)]
  if (!shells.length) return null
  const x = Math.min(...shells.map((spec) => spec.x))
  const y = Math.min(...shells.map((spec) => spec.y))
  return {
    version: 1,
    pageId,
    baseRevision,
    bounds: {
      x, y,
      width: Math.max(...shells.map((spec) => spec.x + spec.width)) - x,
      height: Math.max(...shells.map((spec) => spec.y + spec.height)) - y
    },
    shells
  }
}
