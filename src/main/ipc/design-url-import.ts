import type { DesignImportBaselineRef } from "../../shared/requirement-design-source"
import { BrowserWindow, ipcMain, type WebContents } from "electron"
import { randomUUID } from "node:crypto"
import { getGlobalBrowserService } from "../browser/core/browser-service-registry"
import { DesignUrlImportService } from "../services/design/url-import-service"
import { controlDesignFrameInteractionRecording } from "../services/design/interaction-recording"
import {
  DESIGN_IMPORT_PROGRESS_CHANNEL,
  type DesignImportRequest,
  type DesignUrlImportCommit,
} from "../../shared/design-url-import"
import type { DesignSessionSnapshot } from "../../shared/managed-design-session"

export function registerDesignUrlImportHandlers(
  getWorkspace: () => string,
  adopt?: (ownerId: number, input: DesignUrlImportCommit,
    paths: { artifactPath: string; editingPath?: string; baseline?: DesignImportBaselineRef }) => DesignSessionSnapshot,
  isOwner?: (window: BrowserWindow) => boolean
): void {
  const service = new DesignUrlImportService()
  const owners = new Set<number>()
  let recordingOwner: number | undefined
  let releaseRecording: (() => void) | undefined
  const endRecording = () => {
    releaseRecording?.()
    releaseRecording = undefined
    recordingOwner = undefined
  }
  const clearRecording = (owner: number) => {
    if (recordingOwner !== owner) return
    endRecording()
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
    const browser = getGlobalBrowserService()
    const contents = browser?.getWebContents()
    if (!browser || !contents || !/^https?:\/\//i.test(contents.getURL())) {
      if (action === "clear") endRecording()
      if (action === "clear" || action === "status") return { recording: false, count: 0 }
      throw new Error("请先在内置浏览器打开目标页面")
    }
    // Stopping keeps the recording in the page until the user imports or clears it.
    if (action === "start" || action === "clear") endRecording()
    if (action === "start") {
      recordingOwner = event.sender.id
      const finish = browser.beginAutomation()
      const release = () => {
        contents.off("destroyed", endRecording)
        contents.off("did-navigate", endRecording)
        finish()
      }
      releaseRecording = release
      contents.once("destroyed", endRecording)
      contents.once("did-navigate", endRecording)
      try {
        return await controlDesignFrameInteractionRecording(contents, "start")
      } catch (error) {
        if (releaseRecording === release) endRecording()
        throw error
      }
    }
    return controlDesignFrameInteractionRecording(contents, action as "stop" | "clear" | "status")
  })
  ipcMain.handle("design:finish-url-import", (event, requestId: string, keep: boolean) =>
    service.finish(event.sender.id, requestId, keep === true)
  )
  ipcMain.handle("design:commit-url-import", (event, requestId: string, commit: DesignUrlImportCommit) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!adopt || !owner || owner.isDestroyed() || owner.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame || (isOwner && !isOwner(owner)))
      throw new Error("导入请求来自无效窗口")
    return service.adopt(event.sender.id, requestId, (paths) => adopt(event.sender.id, commit, paths))
  })
  ipcMain.handle(
    "design:prepare-url-import-for-editing",
    (event, requestId: string, sessionId: string) =>
      service.prepareForEditing(event.sender.id, requestId, sessionId)
  )
  let browserOpenRequest = 0
  ipcMain.handle("design:open-import-browser", async (_event, url: string) => {
    try {
      const parsed = new URL(url)
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
        throw new Error("仅支持不含账号密码的 HTTP 或 HTTPS 链接")
      const browser = getGlobalBrowserService()
      if (!browser) throw new Error("内置浏览器尚未初始化")
      // The renderer opens the panel and owns visibility through its bounds.
      // Preparing a target may finish after the user has already closed it.
      const request = ++browserOpenRequest
      const preparation = browser.prepareTarget({ visible: false })
      const contents = browser.getWebContents()
      await preparation
      if (request !== browserOpenRequest || browser.getWebContents() !== contents)
        throw new Error("打开网页的请求已结束")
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
}
