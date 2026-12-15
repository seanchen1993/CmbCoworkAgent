import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"

const PLUGIN = "cmb-design-canvas"
const KEY = "page-gradient-rect"

export function anchorPageGradient(graph: SceneGraph, page: SceneNode) {
  const isAnchor = (entry: SceneNode["pluginData"][number]) =>
    entry.pluginId === PLUGIN && entry.key === KEY
  const previous = page.pluginData.find(isAnchor)
  if (previous) {
    try {
      const rect = JSON.parse(previous.value)
      if (
        [rect.x, rect.y, rect.width, rect.height].every(
          (value) => Number.isFinite(value) && Math.abs(value) <= 1e7
        ) &&
        rect.width > 0 &&
        rect.height > 0
      )
        return
    } catch {
      /* Replace old or malformed anchor metadata. */
    }
  }
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const child of graph.getChildren(page.id)) {
    if (!child.visible) continue
    const { x, y, width, height } = getAxisAlignedWorldBounds(child, graph)
    if (![x, y, width, height].every(Number.isFinite)) continue
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + width)
    bottom = Math.max(bottom, y + height)
  }
  const rect = Number.isFinite(left)
    ? { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) }
    : { x: 0, y: 0, width: 1200, height: 800 }
  graph.updateNode(page.id, {
    pluginData: [
      ...page.pluginData.filter((entry) => !isAnchor(entry)),
      { pluginId: PLUGIN, key: KEY, value: JSON.stringify(rect) }
    ]
  })
}
