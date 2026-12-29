import { describe, expect, it } from "vitest"
import type { BrowserWindow } from "electron"
import { BrowserService, deviceViewportMatchesRequested } from "./browser-service"

describe("deviceViewportMatchesRequested", () => {
  it("accepts a renderer-recomputed preview scale for the requested CSS viewport", () => {
    expect(
      deviceViewportMatchesRequested(
        { width: 390, height: 844, scale: 0.7 },
        { width: 390, height: 844 }
      )
    ).toBe(true)
  })

  it("does not accept a different emulated viewport size", () => {
    expect(
      deviceViewportMatchesRequested(
        { width: 393, height: 852, scale: 0.625 },
        { width: 390, height: 844 }
      )
    ).toBe(false)
  })

  it("requires both sides to be absent when there is no device preview", () => {
    expect(deviceViewportMatchesRequested(null, undefined)).toBe(false)
    expect(deviceViewportMatchesRequested(undefined, undefined)).toBe(true)
  })
})

describe("BrowserService device viewport lifecycle", () => {
  it("finishes a repeated resize when the active viewport already matches", async () => {
    const viewport = { width: 1920, height: 1080 }
    const window = {
      isDestroyed: () => false,
      webContents: { send: () => undefined }
    } as unknown as BrowserWindow
    const service = new BrowserService(() => window)
    Object.assign(service, {
      emitState: () => undefined,
      activeSession: {
        id: "browser",
        view: {
          webContents: {
            isDestroyed: () => false,
            getURL: () => "",
            getTitle: () => "",
            isLoading: () => false,
            navigationHistory: { canGoBack: () => false, canGoForward: () => false }
          },
          getVisible: () => true
        },
        consoleEntries: [],
        deviceViewport: { ...viewport, scale: 0.5 }
      }
    })

    service.requestPanel(undefined, undefined, false, viewport)
    expect(service.getState().pendingDeviceViewport).toBeUndefined()
    await expect(service.waitForDeviceViewport(viewport)).resolves.toBeUndefined()
  })

  it("discards a session whose webContents was released externally", () => {
    const service = new BrowserService(() => null)
    const view = {
      webContents: undefined,
      setVisible: () => undefined
    }
    Object.assign(service, {
      activeSession: { id: "browser", view, isAttached: false }
    })

    expect(service.getState().created).toBe(false)
    expect(service.getWebContents()).toBeNull()
  })

  it("clears an unacknowledged replay viewport when returning home", () => {
    const window = {
      isDestroyed: () => false,
      webContents: { send: () => undefined }
    } as unknown as BrowserWindow
    const service = new BrowserService(() => window)

    service.requestPanel(undefined, undefined, false, {
      width: 390,
      height: 844
    })
    expect(service.getState().pendingDeviceViewport).toEqual({
      width: 390,
      height: 844
    })

    expect(service.detach().pendingDeviceViewport).toBeUndefined()
  })

  it("stops waiting for viewport synchronization as soon as playback is cancelled", async () => {
    const service = new BrowserService(() => null)

    await expect(
      service.waitForDeviceViewport({ width: 390, height: 844 }, () => true)
    ).resolves.toBeUndefined()
  })

  it("does not accept an old matching viewport while a new panel request is pending", async () => {
    const service = new BrowserService(() => null)
    const viewport = { width: 1920, height: 1080 }
    const contents = { isDestroyed: () => false }
    Object.assign(service, {
      activeSession: { view: { webContents: contents }, deviceViewport: { ...viewport, scale: 0.5 } },
      pendingDeviceViewport: viewport
    })
    let cancelled = false
    let completed = false
    const waiting = service.waitForDeviceViewport(viewport, () => cancelled).then(() => {
      completed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(completed).toBe(false)
    cancelled = true
    await waiting
    expect(cancelled).toBe(true)
  })
})
