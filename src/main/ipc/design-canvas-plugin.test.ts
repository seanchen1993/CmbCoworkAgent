import { describe, expect, it } from "vitest"
import { CANVAS_PLUGIN_IPC_CHANNELS } from "../../shared/design-canvas-plugin"
import { canvasPluginUiSenderMatches, canvasPluginViewVisibleForModal } from "./design-canvas-plugin"

describe("canvas plugin IPC contract", () => {
  it("uses namespaced channels", () => {
    expect(CANVAS_PLUGIN_IPC_CHANNELS.installZip).toBe("canvas-plugin:install-zip")
    expect(CANVAS_PLUGIN_IPC_CHANNELS.openView).toBe("canvas-plugin:open-view")
    expect(canvasPluginViewVisibleForModal(true)).toBe(false)
    expect(canvasPluginViewVisibleForModal(false)).toBe(true)
    const sender = {} as Electron.WebContents
    expect(canvasPluginUiSenderMatches(sender, sender)).toBe(true)
    expect(canvasPluginUiSenderMatches({} as Electron.WebContents, sender)).toBe(false)
  })
})

