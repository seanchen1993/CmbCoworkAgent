import { LOCAL_BOT_HOST_ID } from "../../shared/bots/contracts"
import type { BrowserWindow } from "electron"
import { createBrowserWindowAgentRunDelivery } from "../agent/agent-run-service"

let windowForProject: (() => BrowserWindow | null) | undefined
export function configureBotFeatureWindow(resolve: () => BrowserWindow | null) {
  windowForProject = resolve
}
export function openBoardHandoff(workId: string, eventId: number): void {
  const window = windowForProject?.()
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  window.webContents.send("bots:board:open", LOCAL_BOT_HOST_ID, workId, eventId)
}

export function featureDelivery() {
  const window = windowForProject?.()
  if (!window || window.isDestroyed() || window.webContents.isDestroyed())
    throw new Error("请先打开 App 主窗口")
  return createBrowserWindowAgentRunDelivery(window)
}
