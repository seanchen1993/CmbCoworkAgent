import type { BrowserWindow } from "electron"
import type { ApprovalRequest } from "../types"

let chatWindow: () => BrowserWindow | null = () => null

export function setShellApprovalWindowProvider(provider: () => BrowserWindow | null): void {
  chatWindow = provider
}

export function getShellApprovalWindow(): BrowserWindow | null {
  const window = chatWindow()
  if (
    !window ||
    window.isDestroyed() ||
    window.webContents.isDestroyed() ||
    window.webContents.isCrashed()
  )
    return null
  return window
}

interface RemoteChannel {
  canPublish(threadId: string, request: ApprovalRequest): boolean
  trackHeadlessApproval(id: string, unavailable: () => void): () => void
}

/** Keep a pending Shell decision only while a desktop or IM recipient can answer. */
export function prepareShellApprovalDelivery(
  threadId: string,
  request: ApprovalRequest,
  remote: RemoteChannel | undefined,
  unavailable: () => void
) {
  const contents = getShellApprovalWindow()?.webContents
  let desktopAvailable = Boolean(contents)
  let remoteAvailable = Boolean(remote?.canPublish(threadId, request))
  const check = () => {
    if (!desktopAvailable && !remoteAvailable) unavailable()
  }
  const desktopLost = () => {
    desktopAvailable = false
    check()
  }
  const documentChanged = () => {
    if (getShellApprovalWindow()?.webContents !== contents) desktopLost()
  }
  contents?.on("did-navigate", documentChanged)
  contents?.once("render-process-gone", desktopLost)
  contents?.once("destroyed", desktopLost)
  const stopRemote = remoteAvailable
    ? remote?.trackHeadlessApproval(request.id, () => {
        remoteAvailable = false
        check()
      })
    : undefined
  return {
    targetIds: contents ? [contents.id] : [],
    send() {
      if (desktopAvailable && contents) {
        try {
          if (getShellApprovalWindow()?.webContents === contents) {
            contents.send(`approval:request:${threadId}`, request)
          } else {
            desktopAvailable = false
          }
        } catch {
          desktopAvailable = false
        }
      }
      check()
    },
    dispose() {
      contents?.removeListener("did-navigate", documentChanged)
      contents?.removeListener("render-process-gone", desktopLost)
      contents?.removeListener("destroyed", desktopLost)
      stopRemote?.()
    }
  }
}
