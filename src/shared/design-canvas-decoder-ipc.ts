import type { PixsoDecoderInput } from "./design-canvas-pixso-ipc"

export const CANVAS_DECODER_CHANNELS = {
  ready: "design:canvas-decoder-ready",
  decode: "design:canvas-decoder-decode",
  result: "design:canvas-decoder-result"
} as const

export type CanvasDecoderRequest = { kind: "fig"; bytes: Uint8Array } | PixsoDecoderInput
