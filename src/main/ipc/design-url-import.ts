import { ipcMain, type WebContents } from "electron"
import { randomUUID } from "node:crypto"
import { getGlobalBrowserService } from "../browser/core/browser-service-registry"
import { DesignUrlImportService } from "../services/design/url-import-service"
import { controlDesignFrameInteractionRecording } from "../services/design/interaction-recording"
import {
  DESIGN_IMPORT_PROGRESS_CHANNEL,
  type DesignImportRequest
} from "../../shared/design-url-import"

export function registerDesignUrlImportHandlers(getWorkspace: () => string): () => boolean {
  const service = new DesignUrlImportService()
  const owners = new Set<number>()
  let recordingOwner: number | undefined
  let hasRecording = false
  let recordingChange = { pending: false }
  const clearRecording = (owner: number) => {
    if (recordingOwner !== owner) return
    recordingOwner = undefined
    hasRecording = false
    recordingChange = { pending: false }
    const contents = getGlobalBrowserService()?.getWebContents()
    if (contents) void controlDesignFrameInteractionRecording(contents, "clear").catch(() => {})
  }
  const watch = (sender: WebContents) => {
    if (owners.has(sender.id)) return
    owners.add(sender.id)
    sender.once("destroyed", () => {
      service.cancelOwner(sender.id)
      clearRecording(sender.id)
      owners.delete(sender.id)
    })
    sender.on("render-process-gone", () => {
      service.cancelOwner(sender.id)
      clearRecording(sender.id)
    })
    sender.on("did-start-navigation", (_event, _url, _inPlace, main) => {
      if (main) {
        service.cancelOwner(sender.id)
        clearRecording(sender.id)
      }
    })
  }
  ipcMain.handle("design:import-url", (event, input: Partial<DesignImportRequest> | string) => {
    watch(event.sender)
    const value = typeof input === "string" ? { url: input } : (input ?? {})
    const request: DesignImportRequest = {
      ...value,
      requestId: typeof value.requestId === "string" ? value.requestId : randomUUID(),
      source: value.source ?? "url",
      allowRestrictedPage: value.allowRestrictedPage === true,
      workspacePath:
        typeof value.workspacePath === "string" && value.workspacePath
          ? value.workspacePath
          : getWorkspace()
    }
    return service.run(event.sender.id, request, (progress) => {
      if (event.sender.isDestroyed()) throw new Error("导入窗口已关闭")
      event.sender.send(DESIGN_IMPORT_PROGRESS_CHANNEL, progress)
    })
  })
  ipcMain.handle("design:cancel-url-import", (event, requestId: string) =>
    service.cancel(event.sender.id, requestId)
  )
  ipcMain.handle("design:control-import-interactions", async (event, action: string) => {
    if (!["start", "stop", "clear", "status"].includes(action)) throw new Error("交互录制操作无效")
    watch(event.sender)
    if ((action === "stop" || action === "clear") && recordingOwner !== event.sender.id)
      return { recording: false, count: 0 }
    const contents = getGlobalBrowserService()?.getWebContents()
    if (!contents || !/^https?:\/\//i.test(contents.getURL())) {
      if (action === "clear" || action === "status") {
        if (recordingOwner === event.sender.id) {
          hasRecording = false
          recordingOwner = undefined
          recordingChange = { pending: false }
        }
        return { recording: false, count: 0 }
      }
      throw new Error("请先在内置浏览器打开目标页面")
    }
    if (action === "start") recordingOwner = event.sender.id
    const change = action === "status" ? recordingChange : (recordingChange = { pending: true })
    const canRefresh = action !== "status" || !change.pending
    try {
      const status = await controlDesignFrameInteractionRecording(
        contents,
        action as "start" | "stop" | "clear" | "status"
      )
      if (canRefresh && change === recordingChange && recordingOwner === event.sender.id) {
        hasRecording = status.recording || status.count > 0
      }
      return status
    } finally {
      if (action !== "status" && change === recordingChange) {
        change.pending = false
        if (action === "clear") {
          hasRecording = false
          recordingOwner = undefined
        }
      }
    }
  })
  ipcMain.handle("design:finish-url-import", (event, requestId: string, keep: boolean) =>
    service.finish(event.sender.id, requestId, keep === true)
  )
  ipcMain.handle(
    "design:prepare-url-import-for-editing",
    (event, requestId: string, sessionId: string) =>
      service.prepareForEditing(event.sender.id, requestId, sessionId)
  )
  ipcMain.handle("design:open-import-browser", async (_event, url: string) => {
    try {
      const parsed = new URL(url)
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
        throw new Error("仅支持不含账号密码的 HTTP 或 HTTPS 链接")
      const browser = getGlobalBrowserService()
      if (!browser) throw new Error("内置浏览器尚未初始化")
      // The renderer opens the panel and owns visibility through its bounds.
      // Preparing a target may finish after the user has already closed it.
      await browser.prepareTarget({ visible: false })
      const state = await browser.navigate(parsed.href)
      if (state.error) throw new Error(state.error)
      return { success: true }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "打开内置浏览器失败"
      }
    }
  })
  return () => service.hasActiveOperations() || recordingChange.pending || hasRecording
}
