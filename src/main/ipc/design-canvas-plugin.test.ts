import { describe, expect, it } from "vitest"
import { CANVAS_PLUGIN_IPC_CHANNELS } from "../../shared/design-canvas-plugin"
import { canvasPluginAppRendererMatches, canvasPluginUiSenderMatches, canvasPluginViewVisibleForModal } from "./design-canvas-plugin"

describe("canvas plugin IPC contract", () => {
  it("uses namespaced channels", () => {
    expect(CANVAS_PLUGIN_IPC_CHANNELS.installZip).toBe("canvas-plugin:install-zip")
    expect(CANVAS_PLUGIN_IPC_CHANNELS.openView).toBe("canvas-plugin:open-view")
    expect(CANVAS_PLUGIN_IPC_CHANNELS.registerSurfaceHost).toBe("canvas-plugin:register-surface-host")
    expect(CANVAS_PLUGIN_IPC_CHANNELS.setViewVisibility).toBe("canvas-plugin:set-view-visibility")
    expect(CANVAS_PLUGIN_IPC_CHANNELS.uiClose).toBe("canvas-plugin:ui-close")
    expect(canvasPluginViewVisibleForModal(true)).toBe(false)
    expect(canvasPluginViewVisibleForModal(false)).toBe(true)
    const sender = {} as Electron.WebContents
    expect(canvasPluginUiSenderMatches(sender, sender)).toBe(true)
    expect(canvasPluginUiSenderMatches({} as Electron.WebContents, sender)).toBe(false)
  })

  it("authorizes only the top-level app renderer", () => {
    const appFrame = {} as Electron.WebFrameMain
    const appContents = { mainFrame: appFrame } as Electron.WebContents
    const owner = { webContents: appContents, isDestroyed: () => false } as Electron.BrowserWindow
    const resolveOwner = () => owner
    expect(canvasPluginAppRendererMatches({ sender: appContents, senderFrame: appFrame } as Electron.IpcMainInvokeEvent, resolveOwner)).toBe(true)

    const childContents = { mainFrame: appFrame } as Electron.WebContents
    expect(canvasPluginAppRendererMatches({ sender: childContents, senderFrame: appFrame } as Electron.IpcMainInvokeEvent, resolveOwner)).toBe(false)
  })
})

