import { CANVAS_MAX_GRID_TRACKS, isCanvasGridTrack, type CanvasBounds, type CanvasGridTrack } from "../../../../shared/design-canvas"
import type { DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"

type LayoutStyle = DomSnapshotNode["style"]
type Properties = Record<string, unknown>
type LayoutChild = Pick<DomSnapshotNode, "bounds" | "style" | "transform" | "pseudo">

const sides = ["Top", "Right", "Bottom", "Left"] as const
export const domPixels = (value = "") => /^-?(?:\d*\.)?\d+(?:px)?$/.test(value) && (value.endsWith("px") || +value === 0)
  ? parseFloat(value) : 0

export const DOM_LAYOUT_FIELDS = [
  "x", "y", "width", "height", "rotation", "flipX", "flipY", "derivedLayout", "layoutMode", "layoutWrap",
  "layoutDirection", "primaryAxisSizing", "counterAxisSizing", "primaryAxisAlign", "counterAxisAlign",
  "counterAxisAlignContent", "itemSpacing", "counterAxisSpacing", "layoutPositioning", "layoutGrow", "layoutAlignSelf",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "minWidth", "maxWidth", "minHeight", "maxHeight",
  "gridTemplateColumns", "gridTemplateRows", "gridColumnGap", "gridRowGap", "gridPosition"
] as const

export interface DomLayoutState { id: string; bounds: CanvasBounds; worldBounds?: CanvasBounds; fields: Properties }
interface LayoutGraph {
  snapshotLayout(id: string): DomLayoutState[]
  get(id: string): CanvasBounds
  worldBounds?(id: string): CanvasBounds
  update(id: string, properties: Properties): void
  layout(id: string): void
}

interface LayoutPlan { frame: Properties; children: Properties[] }

const mainAlign: Record<string, string> = {
  normal: "MIN", "flex-start": "MIN", start: "MIN", center: "CENTER", "flex-end": "MAX", end: "MAX", "space-between": "SPACE_BETWEEN"
}
const crossAlign: Record<string, string> = {
  normal: "STRETCH", stretch: "STRETCH", "flex-start": "MIN", start: "MIN", center: "CENTER",
  "flex-end": "MAX", end: "MAX", baseline: "BASELINE"
}

function flexPlan(style: LayoutStyle, children: LayoutChild[], common: Properties): LayoutPlan | undefined {
  const main = mainAlign[style.justifyContent]
  const cross = crossAlign[style.alignItems]
  if (!main || !cross || !["row", "column"].includes(style.flexDirection) || style.flexWrap === "wrap-reverse" ||
    (style.alignContent && !["normal", "stretch", "space-between"].includes(style.alignContent))) return
  const row = style.flexDirection === "row"
  return {
    frame: { ...common, layoutMode: row ? "HORIZONTAL" : "VERTICAL", layoutWrap: style.flexWrap === "wrap" ? "WRAP" : "NO_WRAP",
      primaryAxisSizing: "FIXED", counterAxisSizing: "FIXED", primaryAxisAlign: main, counterAxisAlign: cross,
      counterAxisAlignContent: style.alignContent === "space-between" ? "SPACE_BETWEEN" : "AUTO",
      itemSpacing: domPixels(row ? style.columnGap : style.rowGap), counterAxisSpacing: domPixels(row ? style.rowGap : style.columnGap) },
    children: children.map(({ style }) => {
      const grow = Number(style.flexGrow)
      const growFromZero = Number.isFinite(grow) && grow > 0 && /^(0(?:px|%)?|0\.0+(?:px|%)?)$/.test(style.flexBasis ?? "")
      return { layoutPositioning: outOfFlow(style) ? "ABSOLUTE" : "AUTO", layoutAlignSelf: crossAlign[style.alignSelf] ?? "AUTO",
        layoutGrow: growFromZero ? Math.min(grow, 1_000) : 0, ...limits(style) }
    })
  }
}

function limits(style: LayoutStyle) {
  const limit = (value?: string) => /^\d+(?:\.\d+)?px$/.test(value ?? "") ? domPixels(value) : null
  return { minWidth: limit(style.minWidth), maxWidth: limit(style.maxWidth), minHeight: limit(style.minHeight), maxHeight: limit(style.maxHeight) }
}

function tracks(value: string, allowRelative: boolean): CanvasGridTrack[] | undefined {
  const simple = allowRelative ? value.replace(/minmax\(\s*0(?:px)?\s*,\s*((?:\d*\.)?\d+fr)\s*\)/g, "$1") : value
  const expanded = simple.replace(/repeat\(\s*(\d+)\s*,\s*([^()]+)\)/g, (_match, count, body) => {
    const n = Number(count)
    return n > 0 && n <= CANVAS_MAX_GRID_TRACKS ? Array.from({ length: n }, () => body.trim()).join(" ") : "unsupported"
  }).trim().split(/\s+/)
  if (!expanded.length || expanded.length > CANVAS_MAX_GRID_TRACKS) return
  const parsed = expanded.map(part => {
    if (part === "auto" && allowRelative) return { sizing: "AUTO", value: 0 }
    if (/^(?:\d*\.)?\d+fr$/.test(part) && allowRelative) return { sizing: "FR", value: parseFloat(part) }
    if (part === "0" || /^(?:\d*\.)?\d+px$/.test(part)) return { sizing: "FIXED", value: domPixels(part) }
    return undefined
  })
  if (parsed.every(isCanvasGridTrack)) return parsed
  return undefined
}

function gridAxis(start: string, end: string, first: number, last: number, tracks: CanvasGridTrack[], gap: number) {
  const line = (input: string) => /^[1-9]\d*$/.test(input) && +input <= tracks.length + 1 ? +input : undefined
  const span = (input: string) => /^span [1-9]\d*$/.test(input) ? Number(input.slice(5)) : undefined
  if ([start, end].some(value => value !== "auto" && !line(value) && !span(value))) return
  const starts: number[] = []
  const ends: number[] = []
  let at = 0
  for (const track of tracks) {
    starts.push(at)
    at += track.value
    ends.push(at)
    at += gap
  }
  const startLine = line(start) ?? (line(end) && span(start) ? line(end)! - span(start)! : undefined)
  const endLine = line(end) ?? (startLine && span(end) ? startLine + span(end)! : undefined)
  const a = startLine ?? (starts.findIndex(value => Math.abs(value - first) <= 2) + 1)
  const inferredEnd = ends.findIndex(value => Math.abs(value - last) <= 2) + 2
  const b = endLine ?? (span(end) ? a + span(end)! : inferredEnd)
  if (a < 1 || b <= a || b > tracks.length + 1 || (span(start) && b - a !== span(start))) return
  return { start: a, span: b - a }
}

const outOfFlow = (style: LayoutStyle) => /^(absolute|fixed)$/.test(style.position ?? "")

function gridPlan(node: DomSnapshotNode, children: LayoutChild[], common: Properties): LayoutPlan | undefined {
  const { style, bounds } = node
  if (style.direction === "rtl") return
  const measuredColumns = tracks(style.gridTemplateColumns ?? "", false)
  const measuredRows = tracks(style.gridTemplateRows ?? "", false)
  const columns = tracks(node.layout?.gridColumns ?? style.gridTemplateColumns ?? "", true)
  const rows = tracks(node.layout?.gridRows ?? style.gridTemplateRows ?? "", true)
  if (!columns || !rows || !measuredColumns || !measuredRows ||
    columns.length !== measuredColumns.length || rows.length !== measuredRows.length) return
  const columnGap = domPixels(style.columnGap)
  const rowGap = domPixels(style.rowGap)
  const left = bounds.x + domPixels(style.paddingLeft) + domPixels(style.borderLeftWidth)
  const top = bounds.y + domPixels(style.paddingTop) + domPixels(style.borderTopWidth)
  const placements: Properties[] = []
  for (const child of children) {
    if (outOfFlow(child.style)) {
      placements.push({ layoutPositioning: "ABSOLUTE" })
      continue
    }
    const { x, y, width, height } = child.bounds
    const col = gridAxis(child.style.gridColumnStart || "auto", child.style.gridColumnEnd || "auto", x - left, x + width - left, measuredColumns, columnGap)
    const row = gridAxis(child.style.gridRowStart || "auto", child.style.gridRowEnd || "auto", y - top, y + height - top, measuredRows, rowGap)
    if (!col || !row) return
    const trackSize = (list: CanvasGridTrack[], axis: { start: number; span: number }, gap: number) =>
      list.slice(axis.start - 1, axis.start - 1 + axis.span).reduce((total, track) => total + track.value, (axis.span - 1) * gap)
    const stretches = (self: string, items: string) => /^(normal|stretch|)$/.test(self && self !== "auto" ? self : items ?? "")
    const fillX = stretches(child.style.justifySelf, style.justifyItems) && Math.abs(width - trackSize(measuredColumns, col, columnGap)) <= 2
    const fillY = stretches(child.style.alignSelf, style.alignItems) && Math.abs(height - trackSize(measuredRows, row, rowGap)) <= 2
    placements.push({ layoutPositioning: "AUTO", layoutGrow: fillX ? 1 : 0, layoutAlignSelf: fillY ? "STRETCH" : "AUTO",
      gridPosition: { column: col.start, row: row.start, columnSpan: col.span, rowSpan: row.span } })
  }
  return { frame: { ...common, layoutMode: "GRID", gridTemplateColumns: columns, gridTemplateRows: rows,
    gridColumnGap: columnGap, gridRowGap: rowGap }, children: placements }
}

export function planDomLayout(node: DomSnapshotNode, children: LayoutChild[]): LayoutPlan | undefined {
  const { style, bounds } = node
  if (children.some(child => !outOfFlow(child.style) && (child.transform ||
    sides.some(side => child.style[`margin${side}`] === "auto" || domPixels(child.style[`margin${side}`]) !== 0) ||
    child.bounds.x < bounds.x - 2 || child.bounds.y < bounds.y - 2 ||
    child.bounds.x + child.bounds.width > bounds.x + bounds.width + 2 ||
    child.bounds.y + child.bounds.height > bounds.y + bounds.height + 2))) return
  const common = { layoutDirection: style.direction === "rtl" ? "RTL" : "LTR", ...limits(style),
    ...Object.fromEntries(sides.map(side => [`padding${side}`, domPixels(style[`padding${side}`])])) }
  if (/^(inline-)?flex$/.test(style.display)) return flexPlan(style, children, common)
  if (/^(inline-)?grid$/.test(style.display)) return gridPlan(node, children, common)
  return undefined
}

function matches(a: CanvasBounds, b: CanvasBounds) {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y),
    Math.abs(a.x + a.width - b.x - b.width), Math.abs(a.y + a.height - b.y - b.height)) <= 2
}

export function tryDomLayout(graph: LayoutGraph, id: string, children: string[], plan: LayoutPlan | undefined) {
  if (plan) {
    const before = graph.snapshotLayout(id)
    let matchesBrowser = false
    try {
      graph.update(id, plan.frame)
      children.forEach((child, i) => graph.update(child, plan.children[i]))
      graph.layout(id)
      matchesBrowser = before.every(node => matches(graph.get(node.id), node.bounds) &&
        (!node.worldBounds || !graph.worldBounds || matches(graph.worldBounds(node.id), node.worldBounds)))
    } catch {
      // Restore the accepted layouts and measurements of nested frames when the trial fails.
    }
    if (matchesBrowser) return true
    for (const saved of before) graph.update(saved.id, { ...saved.fields, ...saved.bounds })
  }
  graph.update(id, { layoutMode: "NONE", layoutWrap: "NO_WRAP" })
  for (const child of children) graph.update(child, { layoutPositioning: "ABSOLUTE" })
  return false
}

export function collapsedTableBorders(nodes: DomSnapshotNode[]) {
  interface Edge { from: number; to: number; weight: number; style: string; color: string; priority: number }
  const groups = new Map<string, { vertical: boolean; at: number; edges: Edge[] }>()
  const priorities = ["none", "inset", "groove", "outset", "ridge", "dotted", "dashed", "solid", "double", "hidden"]
  for (const node of nodes) {
    const { x, y, width, height } = node.bounds
    for (const [index, side] of sides.entries()) {
      const style = node.style[`border${side}Style`] ?? node.style.borderTopStyle ?? "none"
      const weight = domPixels(node.style[`border${side}Width`])
      const color = node.style[`border${side}Color`]
      if ((weight <= 0 && style !== "hidden") || !color || style === "none") continue
      const vertical = index % 2 === 1
      const at = [y, x + width, y + height, x][index]
      const from = vertical ? y : x
      const to = from + (vertical ? height : width)
      const key = `${vertical}:${Math.round(at * 4)}`
      if (!groups.has(key)) groups.set(key, { vertical, at, edges: [] })
      groups.get(key)!.edges.push({ from, to, weight, style, color, priority: priorities.indexOf(style) })
    }
  }
  const segments: { bounds: CanvasBounds; color: string }[] = []
  for (const { vertical, at, edges } of groups.values()) {
    const events = edges.flatMap(edge => [{ at: edge.from, start: true, edge }, { at: edge.to, start: false, edge }])
      .sort((a, b) => a.at - b.at || Number(a.start) - Number(b.start))
    const active = new Set<Edge>()
    let last = events[0].at
    for (const event of events) {
      if (event.at > last && active.size) {
        let best: Edge | undefined
        for (const edge of active) {
          if (!best || edge.style === "hidden" || (best.style !== "hidden" &&
            (edge.weight > best.weight || (edge.weight === best.weight && edge.priority > best.priority)))) best = edge
          if (best.style === "hidden") break
        }
        if (best && best.style !== "hidden") {
          const w = best.weight
          segments.push({ color: best.color, bounds: vertical ? { x: at - w / 2, y: last, width: w, height: event.at - last }
            : { x: last, y: at - w / 2, width: event.at - last, height: w } })
        }
      }
      if (event.start) active.add(event.edge)
      else active.delete(event.edge)
      last = event.at
    }
  }
  return segments
}
