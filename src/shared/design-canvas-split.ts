import type { CanvasDomSnapshot, DomSnapshotNode } from "./design-canvas-dom-snapshot"

export const splitLabels = {
  page: "完整页面",
  state: "页面状态",
  dialog: "弹窗与抽屉",
  menu: "下拉菜单与浮层",
  module: "页面模块"
} as const
export type SplitKind = keyof typeof splitLabels
export type SplitMode = "auto" | "record" | "mixed"
export type CanvasSplitOptions = Record<SplitKind, boolean> & { mode: SplitMode }
export const defaultSplitOptions: CanvasSplitOptions = {
  page: true,
  state: true,
  dialog: true,
  menu: true,
  module: true,
  mode: "mixed"
}
export const splitPageLimit = 8
export const prototypePlugin = "design.web.prototype"
export interface CanvasBoardChoice {
  id: string
  kind: SplitKind
  name: string
  width: number
  height: number
  preview?: Uint8Array
  initiallySelected?: boolean
  signature: string
}
export interface CanvasBoardSelection {
  jobId: string
  ids: string[]
}
export interface DomBoard {
  choice: CanvasBoardChoice
  snapshot: CanvasDomSnapshot
  /** Scoped to this capture. Never persist page URLs or HTML IDs in the scene. */
  scope: string
  triggers: string[]
  pageKey?: string
  /** Other captures that refer to this same board after preview deduplication. */
  aliases?: Pick<DomBoard, "scope" | "triggers" | "pageKey">[]
}
export interface DomSplitState {
  name: string
  trigger?: string
  additionalTriggers?: string[]
  kind: "state" | "dialog" | "menu"
  children: DomSnapshotNode[]
  bounds: CanvasDomSnapshot["bounds"]
}
