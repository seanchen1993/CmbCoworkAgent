import type { Editor } from "@open-pencil/core"
import type { SceneGraph } from "@open-pencil/scene-graph"
import { parsePrototypeData } from "./components/PrototypeInteractionEditor"

export interface PlayModeSavedState {
  tool: Editor["state"]["activeTool"]
  selection: string[]
  panX: number
  panY: number
  zoom: number
  currentPageId: string
}

function topLevelFrameId(graph: SceneGraph, nodeId: string, pageId: string): string | undefined {
  let node = graph.getNode(nodeId)
  let frameId: string | undefined
  while (node && node.id !== pageId) {
    if (node.type === "FRAME") frameId = node.id
    if (!node.parentId || node.parentId === pageId)
      return node.type === "FRAME" ? node.id : frameId
    node = graph.getNode(node.parentId)
  }
  return frameId
}

export function resolvePlayTargetNodeId(graph: SceneGraph, nodeId: string, pageId: string): string | undefined {
  return topLevelFrameId(graph, nodeId, pageId)
}

export function resolvePlayStartNodeId(
  graph: SceneGraph,
  pageId: string,
  explicitNodeId?: string,
  selectedNodeIds: readonly string[] = []
): string {
  const explicit = explicitNodeId ? topLevelFrameId(graph, explicitNodeId, pageId) : undefined
  if (explicit) return explicit
  for (const selectedId of selectedNodeIds) {
    const selected = topLevelFrameId(graph, selectedId, pageId)
    if (selected) return selected
  }
  const pageFlows = [...graph.getAllNodes()]
    .filter((node) => node.type === "FRAME" && graph.pageOf(node.id) === pageId && parsePrototypeData(node).flowStartingPoint)
    .map((node) => topLevelFrameId(graph, node.id, pageId))
    .filter((id, index, all): id is string => Boolean(id) && all.indexOf(id) === index)
  if (pageFlows[0]) return pageFlows[0]
  const documentFlow = [...graph.getAllNodes()]
    .filter((node) => node.type === "FRAME" && parsePrototypeData(node).flowStartingPoint)
    .map((node) => {
      const ownerPage = graph.pageOf(node.id)
      return ownerPage ? topLevelFrameId(graph, node.id, ownerPage) : undefined
    })
    .filter((id, index, all): id is string => Boolean(id) && all.indexOf(id) === index)
  if (documentFlow[0]) return documentFlow[0]
  return graph.getChildren(pageId).find((node) => node.type === "FRAME")?.id ?? pageId
}

export function restorePlayModeState(editor: Editor, saved: PlayModeSavedState) {
  editor.setTool(saved.tool)
  editor.select(saved.selection)
  editor.zoomToLevel(saved.zoom)
  editor.pan(saved.panX - editor.state.panX, saved.panY - editor.state.panY)
}
