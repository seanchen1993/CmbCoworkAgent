import type { Editor } from "@open-pencil/core"
import { exportBounds, headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import { getAxisAlignedBoundsInParent, getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import type { SceneNode } from "@open-pencil/scene-graph"
import type {
  CanvasAgentNode, CanvasInspection, CanvasInspectionValue, CanvasLayoutNode
} from "../../../src/shared/design-canvas"

const ARTBOARDS = new Set(["FRAME", "SECTION", "COMPONENT", "COMPONENT_SET"])
const MAX_LAYOUT_NODES = 2500
const MAX_TEXT_MEASUREMENTS = 350
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024

function *subtree(editor: Editor, root: SceneNode, depth: number): Generator<{ node: SceneNode; level: number }> {
  const pending = [{ node: root, level: 0 }]
  const seen = new Set<string>()
  while (pending.length) {
    const item = pending.pop()!
    if (seen.has(item.node.id)) continue
    seen.add(item.node.id)
    yield item
    if (item.level >= depth) continue
    for (let i = item.node.childIds.length - 1; i >= 0; i--) {
      const child = editor.graph.getNode(item.node.childIds[i])
      if (child) pending.push({ node: child, level: item.level + 1 })
    }
  }
}

function paintColor(color?: { r: number; g: number; b: number }) {
  return color ? "#" + [color.r, color.g, color.b]
    .map((value) => Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, "0")).join("") : undefined
}

function describe(editor: Editor, node: SceneNode, detail = false, textOffset = 0): CanvasAgentNode {
  const { id, parentId, type, layoutMode, x, y, width, height, locked, visible } = node
  const name = node.name.slice(0, 240)
  const start = Math.min(textOffset, node.text.length)
  let end = Math.min(start + (detail ? 180 : 72), node.text.length)
  if (/[\uDC00-\uDFFF]/.test(node.text[end] ?? "")) end--
  const text = node.text.slice(start, end)
  const { opacity, cornerRadius, itemSpacing, paddingBottom, paddingLeft, paddingRight, paddingTop } = node
  return { id, parentId, type, name, text, layoutMode, x, y, width, height, locked, visible,
    bounds: getAxisAlignedWorldBounds(node, editor.graph), childCount: node.childIds.length,
    ...(detail && end < node.text.length && { nextTextOffset: end }),
    ...(detail && { properties: {
      opacity, cornerRadius,
      fill: paintColor(node.fills.find((paint) => paint.type === "SOLID" && paint.visible)?.color),
      stroke: paintColor(node.strokes.find((paint) => paint.type === "SOLID" && paint.visible)?.color),
      strokeWeight: node.strokeWeight,
      ...(type === "FRAME" ? { layoutMode: layoutMode === "GRID" ? undefined : node.layoutWrap === "WRAP" ? "WRAP" : layoutMode,
        itemSpacing, paddingBottom, paddingLeft, paddingRight, paddingTop } : {}),
      ...(type === "TEXT" ? { fontSize: node.fontSize, fontFamily: node.fontFamily,
        fontWeight: node.fontWeight, textAlignHorizontal: node.textAlignHorizontal } : {})
    } })
  }
}

export function inspectCanvas(editor: Editor, revision: number, query: CanvasInspection): CanvasInspectionValue {
  const graph = editor.graph
  const pageId = editor.state.currentPageId
  const currentPage = graph.getNode(pageId)
  if (currentPage?.type !== "CANVAS") throw new Error("当前画布没有页面")
  const context = { kind: query.kind, revision, pageId }
  if (query.kind === "state") {
    const pageChildren = graph.getChildren(pageId)
    const artboards = pageChildren.filter((node) => ARTBOARDS.has(node.type) && node.visible)
    const occupying = pageChildren.filter((node) => node.visible && node.opacity > 0)
    return { ...context, selection: [...editor.state.selectedIds].slice(0, 100),
      pages: graph.getPages().slice(0, 100).map((node) => ({
        id: node.id, name: node.name.slice(0, 240), childCount: node.childIds.length
      })),
      nodeCount: graph.nodes.size, artboardCount: artboards.length,
      artboards: artboards.slice(0, 60).map((node) => ({
        id: node.id, name: node.name.slice(0, 240), bounds: getAxisAlignedWorldBounds(node, graph)
      })),
      occupiedBounds: occupying.map((node) => getAxisAlignedWorldBounds(node, graph)),
      variables: {
        collections: Array.from(graph.variableCollections.values()).slice(0, 30).map((collection) => ({
          id: collection.id, name: collection.name.slice(0, 120),
          modes: collection.modes.slice(0, 20).map(({ modeId, name }) => ({ id: modeId, name: name.slice(0, 120) }))
        })),
        variables: Array.from(graph.variables.values()).slice(0, 60).map(({ id, collectionId, name, type }) => ({
          id, collectionId, name: name.slice(0, 120), type
        }))
      }
    }
  }
  if (query.kind === "selection") {
    const selection = [...editor.state.selectedIds]
    return { ...context, selection: selection.slice(0, 100), truncated: selection.length > 50,
      nodes: selection.slice(0, 50).flatMap((id) => {
        const node = graph.getNode(id)
        return node ? [describe(editor, node)] : []
      }) }
  }
  const rootId = query.kind === "nodes" ? query.parentId : query.nodeId
  const root = rootId ? graph.getNode(rootId) : currentPage
  if (!root || root.id === graph.rootId) throw new Error("目标图层不存在")
  if (query.kind === "nodes") {
    const nodes: CanvasAgentNode[] = []
    const detail = query.detail === true && Boolean(query.nodeIds?.length && query.nodeIds.length <= 3)
    const limit = query.limit ?? 12
    const offset = query.offset ?? 0
    let matched = 0
    const pattern = query.namePattern?.toLocaleLowerCase()
    const seen = new Set(query.nodeIds)
    const entries = query.nodeIds && !query.parentId && query.depth === undefined
      ? query.nodeIds.flatMap((id) => {
          const node = graph.getNode(id)
          return node && node.id !== graph.rootId ? [{ node, level: 1 }] : []
        })
      : subtree(editor, root, query.depth === undefined ? 128 : query.depth + 1)
    for (const { node, level } of entries) {
      if (level === 0 || (query.nodeIds && !seen.delete(node.id)) ||
        (pattern && !node.name.toLocaleLowerCase().includes(pattern))) continue
      if (matched++ < offset) continue
      if (nodes.length >= limit) return { ...context, nodes, truncated: true, nextOffset: offset + nodes.length }
      nodes.push(describe(editor, node, detail, query.textOffset))
    }
    return { ...context, nodes }
  }

  // Rendering and Taffy both consume the live node geometry. Layout commits complete
  // before these bounds are read, including the positions of Auto Layout children.
  const layout: CanvasLayoutNode[] = []
  let inspectedText = 0
  for (const { node } of subtree(editor, root, 128)) {
    if (layout.length >= MAX_LAYOUT_NODES) return { ...context, layout, truncated: true }
    const bounds = getAxisAlignedWorldBounds(node, graph)
    const parent = node.parentId ? graph.getNode(node.parentId) : undefined
    let visible = node.visible && node.opacity > 0
    let clippedBy: string | undefined
    for (let ancestor = parent; ancestor && ancestor.type !== "CANVAS"; ancestor = ancestor.parentId ? graph.getNode(ancestor.parentId) : undefined) {
      visible &&= ancestor.visible && ancestor.opacity > 0
      if (!clippedBy && ancestor.clipsContent) {
        const relative = getAxisAlignedBoundsInParent([node], ancestor.id, graph)
        if (relative.x < -1 || relative.y < -1 || relative.x + relative.width > ancestor.width + 1 ||
          relative.y + relative.height > ancestor.height + 1) clippedBy = ancestor.id
      }
    }
    let textTruncated = false
    let textOverflow = false
    if (visible && node.type === "TEXT" && node.text && node.width > 0 && editor.renderer &&
      inspectedText++ < MAX_TEXT_MEASUREMENTS) {
      const paragraph = editor.renderer.buildParagraph(node)
      try {
        paragraph.layout(node.width)
        textTruncated = paragraph.didExceedMaxLines()
        textOverflow = node.textAutoResize === "NONE" && (paragraph.getHeight() > node.height + 1 ||
          paragraph.getLongestLine() > node.width + 1)
      } finally { paragraph.delete() }
    }
    layout.push({ id: node.id, parentId: node.parentId, type: node.type, name: node.name.slice(0, 150),
      bounds, boundsInParent: parent ? getAxisAlignedBoundsInParent([node], parent.id, graph) : undefined,
      layoutSize: { width: node.width, height: node.height },
      layoutMode: node.layoutMode, absolute: node.layoutPositioning === "ABSOLUTE",
      clipsContent: node.clipsContent, masked: node.isMask, visible, textTruncated, textOverflow, clippedBy })
  }
  return { ...context, layout, truncated: inspectedText > MAX_TEXT_MEASUREMENTS }
}

export async function captureCanvasTarget(editor: Editor, nodeId: string | undefined, signal: AbortSignal) {
  const graph = editor.graph
  const node = graph.getNode(nodeId ?? editor.state.currentPageId)
  let page = node
  while (page && page.type !== "CANVAS") page = page.parentId ? graph.getNode(page.parentId) : undefined
  if (!node || !page) throw new Error("截图目标不存在")
  const ids = node.id === page.id ? page.childIds : [node.id]
  const bounds = exportBounds(graph, ids)
  if (!bounds) throw new Error("截图范围内没有可见内容")
  const length = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, 1)
  let scale = Math.min(1, 1024 / length)
  for (let attempt = 0; attempt < 2; attempt++, scale /= 2) {
    signal.throwIfAborted()
    const bytes = await headlessRenderNodes(graph, page.id, ids, { format: "PNG", scale })
    signal.throwIfAborted()
    if (bytes && bytes.byteLength <= MAX_SCREENSHOT_BYTES) return bytes
  }
  throw new Error("画布截图未能在大小限制内生成")
}
