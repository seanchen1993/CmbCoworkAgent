import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { CanvasPluginRuntimeBridge, type PluginRequest } from "./plugin-runtime-bridge"

/** Canvas-side SDK entrypoint. The public Figma/Pixso/board names are resolved by the bridge. */
export function createCanvasPluginSdk(adapter: ReturnType<typeof createOpenPencilAdapter>, editorEpoch: string): CanvasPluginRuntimeBridge {
  const bridge = new CanvasPluginRuntimeBridge(adapter, editorEpoch)
  adapter.setPluginRequestHandler((request) => bridge.execute(request))
  return bridge
}

export type { PluginRequest }

