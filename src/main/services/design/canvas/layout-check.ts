import type { CanvasBounds, CanvasLayoutDiagnostic, CanvasLayoutNode } from "../../../../shared/design-canvas"

interface LayoutOptions {
  nodeId?: string
  limit?: number
  tolerance?: number
}

const usable = (bounds: CanvasBounds) =>
  [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
    bounds.width >= 0 && bounds.height >= 0

function outside(child: CanvasBounds, parent: CanvasBounds, tolerance: number) {
  return child.x < parent.x - tolerance || child.y < parent.y - tolerance ||
    child.x + child.width > parent.x + parent.width + tolerance ||
    child.y + child.height > parent.y + parent.height + tolerance
}

function intersection(a: CanvasBounds, b: CanvasBounds): CanvasBounds {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x,
    height: Math.min(a.y + a.height, b.y + b.height) - y }
}

const CONSTRAINS_CHILDREN = new Set(["FRAME", "COMPONENT", "INSTANCE", "COMPONENT_SET"])
const IGNORE_OVERLAP = new Set(["CANVAS", "SECTION", "GROUP", "LINE", "CONNECTOR", "BOOLEAN_OPERATION"])

export function checkCanvasLayout(
  graphOrNodes: readonly CanvasLayoutNode[] | { nodes: readonly CanvasLayoutNode[] },
  options: LayoutOptions = {}
): CanvasLayoutDiagnostic[] {
  return scanCanvasLayout(graphOrNodes, options).diagnostics
}

export function scanCanvasLayout(
  graphOrNodes: readonly CanvasLayoutNode[] | { nodes: readonly CanvasLayoutNode[] },
  options: LayoutOptions = {}
) {
  const nodes: readonly CanvasLayoutNode[] = "nodes" in graphOrNodes ? graphOrNodes.nodes : graphOrNodes
  const limit = Math.max(1, Math.min(200, options.limit ?? 80))
  const tolerance = Math.max(0, Math.min(10, options.tolerance ?? 1))
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const children = new Map<string | null, CanvasLayoutNode[]>()
  for (const node of nodes) {
    const siblings = children.get(node.parentId) ?? []
    if (!children.has(node.parentId)) children.set(node.parentId, siblings)
    siblings.push(node)
  }

  const selected = options.nodeId ? byId.get(options.nodeId) : undefined
  const counts = { error: 0, warning: 0, clip: 0, overflow: 0, overlap: 0, text_truncation: 0 }
  if (options.nodeId && !selected) return { diagnostics: [], counts, scanTruncated: false }
  const queue = selected ? [selected] : nodes.filter((node) => !node.parentId || !byId.has(node.parentId))
  const seen = new Set<string>()
  const hard: CanvasLayoutDiagnostic[] = []
  const soft: CanvasLayoutDiagnostic[] = []
  let scanTruncated = false
  const report = (node: CanvasLayoutNode, kind: CanvasLayoutDiagnostic["kind"],
    severity: CanvasLayoutDiagnostic["severity"], message: string, relatedNodeId?: string,
    bounds = node.bounds) => {
    const results = severity === "error" ? hard : soft
    counts[severity]++
    counts[kind]++
    if (results.length < limit)
      results.push({ nodeId: node.id, relatedNodeId, kind, severity, bounds, message })
  }

  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]
    if (seen.has(node.id) || node.visible === false || !usable(node.bounds)) continue
    seen.add(node.id)
    const parent = node.parentId ? byId.get(node.parentId) : undefined
    if (node.clippedBy) {
      report(node, "clip", "error", "图层越过裁剪容器的边缘", node.clippedBy)
    } else if (parent && (parent.clipsContent || CONSTRAINS_CHILDREN.has(parent.type))) {
      const bounds = node.boundsInParent ?? node.bounds
      const parentBounds = node.boundsInParent ? { ...parent.bounds, ...parent.layoutSize, x: 0, y: 0 } : parent.bounds
      if (outside(bounds, parentBounds, tolerance)) {
        if (parent.clipsContent) report(node, "clip", "error", "图层越过裁剪容器的边缘", parent.id)
        else if (!node.absolute) report(node, "overflow", "error", "图层超出所属容器", parent.id)
        else report(node, "overflow", "warning", "绝对定位图层超出所属容器，请确认意图", parent.id)
      }
    }
    if (node.textTruncated)
      report(node, "text_truncation", "warning", "文字触发行数限制或省略截断")
    else if (node.textOverflow)
      report(node, "text_truncation", "warning", "实测文字高度超过固定文本框")

    const descendants = children.get(node.id) ?? []
    queue.push(...descendants)
    // Absolute layers, masks, lines, groups and section labels are frequently intentional overlays.
    const boxes = descendants.filter((child) => child.visible !== false && !child.absolute &&
      !child.masked && !IGNORE_OVERLAP.has(child.type) && usable(child.bounds))
      .map((child) => ({ child, bounds: child.boundsInParent ?? child.bounds }))
      .sort((a, b) => a.bounds.x - b.bounds.x)
    let compared = 0
    for (let left = 0; left < boxes.length && compared < 20_000; left++) {
      const a = boxes[left]
      for (let right = left + 1; right < boxes.length && compared < 20_000; right++) {
        const b = boxes[right]
        if (b.bounds.x >= a.bounds.x + a.bounds.width - tolerance) break
        compared++
        const overlap = intersection(a.bounds, b.bounds)
        const smallerArea = Math.min(a.bounds.width * a.bounds.height, b.bounds.width * b.bounds.height)
        // Full containment is commonly a background rectangle under editable text.
        const ratio = overlap.width * overlap.height / smallerArea
        if (overlap.width > tolerance && overlap.height > tolerance && ratio >= 0.05 && ratio < 0.98)
          report(b.child, "overlap", "warning", "同级图层部分重叠，请确认位置", a.child.id)
      }
    }
    scanTruncated ||= compared >= 20_000
  }
  return { diagnostics: [...hard, ...soft].slice(0, limit), counts, scanTruncated }
}
