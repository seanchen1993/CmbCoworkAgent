export interface CanvasPluginEventChange {
  type: "selectionchange" | "documentchange" | "currentpagechange" | "node:created" | "node:updated" | "node:deleted" | "context-lost"
  nodeId?: string
  changes?: string[]
  nodeIds?: string[]
  flags?: string[]
  revision?: number
}

export type CanvasPluginEventListener = (event: CanvasPluginEventChange) => void

