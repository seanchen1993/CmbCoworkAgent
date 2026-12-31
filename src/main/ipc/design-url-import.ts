import { withDesignSessionMutationLock } from "../services/design/conversation-execution"
import type { DesignImportBaselineRef } from "../../shared/requirement-design-source"
import { BrowserWindow, ipcMain, type WebContents } from "electron"
import { randomUUID } from "node:crypto"
import { getGlobalBrowserService } from "../browser/core/browser-service-registry"
import { DesignUrlImportService } from "../services/design/url-import-service"
import { controlDesignFrameInteractionRecording } from "../services/design/interaction-recording"
import {
  DESIGN_IMPORT_PROGRESS_CHANNEL,
  type DesignImportRequest,
  type DesignImportStartRequest,
  type DesignUrlImportCommit,
} from "../../shared/design-url-import"
import { designCreationKey, type DesignSessionSnapshot } from "../../shared/managed-design-session"

export function registerDesignUrlImportHandlers(
  getWorkspace: () => string,
  adopt?: (sender: WebContents, input: DesignUrlImportCommit,
    paths: { artifactPath: string; editingPath?: string; baseline?: DesignImportBaselineRef }) => DesignSessionSnapshot,
  isOwner?: (window: BrowserWindow) => boolean,
  workspaces?: {
    withGroupCreation: <T>(groupId: string | null | undefined, work: () => Promise<T>) => Promise<T>
    start: (owner: number, requestId: string, request: Partial<DesignImportStartRequest>) =>
      { workspacePath: string; designSessionId?: string }
    verify: (owner: number, requestId: string, commit: DesignUrlImportCommit) => void
    verifyEditing: (owner: number, requestId: string, sessionId: string) => void
    release: (owner: number, requestId: string, committed?: boolean) => void
    releaseOwner: (owner: number) => void
  }
): (owner: number, id: string) => string | undefined {
  const service = new DesignUrlImportService()
  const owners = new Set<number>()
  const receipts = new WeakMap<WebContents, Map<string, {
    fingerprint: string
    result: Promise<DesignSessionSnapshot>
    completed: boolean
  }>>()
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
      workspaces?.releaseOwner(sender.id)
      receipts.delete(sender)
      clearRecording(sender.id)
      owners.delete(sender.id)
    })
    sender.on("render-process-gone", () => {
      service.cancelOwner(sender.id)
      workspaces?.releaseOwner(sender.id)
      receipts.delete(sender)
      clearRecording(sender.id)
    })
    sender.on("did-start-navigation", (_event, _url, _inPlace, main) => {
      if (main) {
        service.cancelOwner(sender.id)
        workspaces?.releaseOwner(sender.id)
        receipts.delete(sender)
        clearRecording(sender.id)
      }
    })
  }
  ipcMain.handle("design:import-url", async (event, input: Partial<DesignImportStartRequest> | string) => {
    watch(event.sender)
    const value = typeof input === "string" ? { url: input } : (input ?? {})
    const requestId = typeof value.requestId === "string" ? value.requestId : randomUUID()
    if (workspaces) {
      const owner = BrowserWindow.fromWebContents(event.sender)
      if (!owner || owner.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame ||
          (isOwner && !isOwner(owner))) throw new Error("导入请求来自无效窗口")
    }
    if (receipts.get(event.sender)?.has(requestId)) throw new Error("网页导入请求 ID 已使用")
    const scope = workspaces?.start(event.sender.id, requestId, value)
    const request: DesignImportRequest = {
      ...value,
      requestId,
      source: value.source ?? "url",
      allowRestrictedPage: value.allowRestrictedPage === true,
      workspacePath: scope?.workspacePath ?? value.workspacePath ?? getWorkspace()
    }
    try {
      const result = await service.run(event.sender.id, request, (progress) => {
        if (event.sender.isDestroyed()) throw new Error("导入窗口已关闭")
        event.sender.send(DESIGN_IMPORT_PROGRESS_CHANNEL, progress)
      })
      if (!result.success) workspaces?.release(event.sender.id, requestId)
      return { ...result, ...scope }
    } catch (error) {
      workspaces?.release(event.sender.id, requestId)
      throw error
    }
  })
  ipcMain.handle("design:cancel-url-import", async (event, requestId: string) => {
    const canceled = service.cancel(event.sender.id, requestId)
    await service.finish(event.sender.id, requestId, false)
    workspaces?.release(event.sender.id, requestId)
    return canceled
  })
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
  ipcMain.handle("design:finish-url-import", async (event, requestId: string, keep: boolean) => {
    const finished = await service.finish(event.sender.id, requestId, keep === true)
    workspaces?.release(event.sender.id, requestId, keep === true)
    return finished
  })
  ipcMain.handle("design:commit-url-import", async (event, requestId: string, commit: DesignUrlImportCommit) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!adopt || !owner || owner.isDestroyed() || owner.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame || (isOwner && !isOwner(owner)))
      throw new Error("导入请求来自无效窗口")
    const adoptCapture = async () => service.adopt(event.sender.id, requestId, (paths) => {
      workspaces?.verify(event.sender.id, requestId, commit)
      return adopt(event.sender, commit, paths)
    })
    const id = commit.mode === "create" ? commit.seed.id : commit.sessionId
    const run = () => workspaces ? withDesignSessionMutationLock(id, adoptCapture) : adoptCapture()
    if (commit.mode !== "create") {
      const snapshot = await run()
      workspaces?.release(event.sender.id, requestId, true)
      return snapshot
    }
    const fingerprint = JSON.stringify([id, commit.seed.workspacePath, designCreationKey({
      groupId: commit.groupId, initialSettings: commit.initialSettings,
      designSystemId: commit.seed.state.selectedDesignSystemId ?? commit.seed.meta.designSystemId,
      preferredModelId: commit.seed.state.selectedModelId
    })])
    const commands = receipts.get(event.sender) ?? new Map()
    receipts.set(event.sender, commands)
    const previous = commands.get(requestId)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error("网页导入请求已绑定其他创建参数")
      return previous.result
    }
    if (commands.size >= 8) {
      const completed = [...commands].find(([, receipt]) => receipt.completed)
      if (!completed) throw new Error("请先完成其他网页导入")
      commands.delete(completed[0])
    }
    // Keep the request identity on the commit so the owning manager can emit the
    // import fact exactly once at its durable commit boundary. This handler does
    // not emit telemetry itself.
    const enrichedCommit = {
      ...commit,
      telemetry: {
        ...commit.telemetry,
        requestId,
        importSource: commit.telemetry?.importSource ?? "url",
        importMode: "new_session" as const
      }
    }
    const enrichedRun = async () => {
      const originalAdopt = adopt
      if (!originalAdopt) throw new Error("网页导入提交处理器不可用")
      return service.adopt(event.sender.id, requestId, (paths) => {
        workspaces?.verify(event.sender.id, requestId, enrichedCommit)
        return originalAdopt(event.sender, enrichedCommit, paths)
      })
    }
    const receipt = { fingerprint, completed: false,
      result: workspaces ? workspaces.withGroupCreation(enrichedCommit.groupId, enrichedRun) : enrichedRun() }
    commands.set(requestId, receipt)
    try {
      const snapshot = await receipt.result
      receipt.completed = true
      workspaces?.release(event.sender.id, requestId, true)
      return snapshot
    } catch (error) {
      commands.delete(requestId)
      throw error
    }
  })
  ipcMain.handle(
    "design:prepare-url-import-for-editing",
    (event, requestId: string, sessionId: string) => {
      workspaces?.verifyEditing(event.sender.id, requestId, sessionId)
      return service.prepareForEditing(event.sender.id, requestId, sessionId)
    }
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
  return (owner, id) => service.preparedPreviewPath(owner, id)
}
