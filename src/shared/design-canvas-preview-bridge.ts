import type { CanvasInteractivePreviewArtifact, CanvasPreviewOverlayArtifact, CanvasPreviewScreenArtifact } from "./design-canvas-preview-ipc"

export const DESIGN_PROTOTYPE_MESSAGE_TYPES = {
  command: "__design_prototype_command",
  mountScreen: "__design_prototype_mount_screen",
  ready: "__design_prototype_ready",
  event: "__design_prototype_event",
  error: "__design_prototype_error",
  requestRoot: "__design_prototype_request_root",
  updateArtifact: "__design_prototype_update_artifact",
  escape: "__design_prototype_escape"
} as const

export type PrototypeCommandMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.command
  previewInstanceId: string
  command: "back" | "reset" | "set-flow" | "select-screen" | "set-scroll" | "set-hotspots" | "set-zoom"
  flowId?: string
  screenId?: string
  x?: number
  y?: number
  enabled?: boolean
  zoom?: number
}

export type PrototypeMountScreenMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.mountScreen
  previewInstanceId: string
  screen?: CanvasPreviewScreenArtifact
  overlay?: CanvasPreviewOverlayArtifact
}

export type PrototypeReadyMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.ready
  previewInstanceId: string
  revision: number
  flowId: string
  screenId: string
}

export type PrototypeEventMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.event
  previewInstanceId: string
  screenId: string
  sourceNodeId: string
  actionType: string
}

export type PrototypeErrorMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.error
  previewInstanceId: string
  code: string
  message: string
}

export type PrototypeRequestRootMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.requestRoot
  previewInstanceId: string
  kind: "screen" | "overlay"
  id: string
}

export type PrototypeUpdateArtifactMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.updateArtifact
  previewInstanceId: string
  revision: number
  manifest: CanvasInteractivePreviewArtifact["manifest"]
  screensById: Record<string, CanvasPreviewScreenArtifact>
  overlaysById: Record<string, CanvasPreviewOverlayArtifact>
  shellCss: string
}

export type PrototypeEscapeMessage = {
  type: typeof DESIGN_PROTOTYPE_MESSAGE_TYPES.escape
  previewInstanceId: string
}

export type DesignPrototypeMessage = PrototypeCommandMessage | PrototypeMountScreenMessage | PrototypeReadyMessage | PrototypeEventMessage | PrototypeErrorMessage | PrototypeRequestRootMessage | PrototypeUpdateArtifactMessage | PrototypeEscapeMessage

export function isDesignPrototypeMessage(value: unknown): value is DesignPrototypeMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const message = value as Partial<DesignPrototypeMessage>
  if (typeof message.type !== "string" || typeof message.previewInstanceId !== "string") return false
  return Object.values(DESIGN_PROTOTYPE_MESSAGE_TYPES).includes(message.type as never)
}

export function isPrototypeCommandMessage(value: unknown): value is PrototypeCommandMessage {
  return isDesignPrototypeMessage(value) && value.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.command && ["back", "reset", "set-flow", "select-screen", "set-scroll", "set-hotspots", "set-zoom"].includes(value.command)
}

export type PreviewArtifactEnvelope = Pick<CanvasInteractivePreviewArtifact, "revision" | "manifest">
