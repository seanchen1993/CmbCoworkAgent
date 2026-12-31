import type { IpcMainInvokeEvent } from "electron"
import { normalizeConversationSubject, type ConversationSubject } from "../../shared/conversation-subject"
import { BrowserWindow, type IpcMain } from "electron"
import type {
  BuiltinRobotGrantableFeature,
  BuiltinRobotRemoteAccessOverview,
  BuiltinRobotSettings,
  BuiltinRobotStatus
} from "../types"
import { builtinRobotManager } from "../services/im/manager"
import { cancelActiveAgentRun, hasActiveTopLevelAgentRun } from "../agent/agent-run-service"
import { pendingNotificationScheduler } from "../agent/pending-notification-scheduler"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import { mirrorStandardTurnStreamToRenderer } from "../agent/renderer-stream-mirror"
import {
  imRemoteApprovalService,
  remoteApprovalDesktopNotice
} from "../services/im/remote-approval-service"
import {
  imRemoteUserInputService,
  type ImRemoteUserInputAnswerNotice
} from "../services/im/remote-user-input-service"

function broadcastStatus(status: BuiltinRobotStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send("builtinRobot:status", status)
    }
  }
}

function broadcastRemoteApprovalAudit(
  record: Parameters<typeof remoteApprovalDesktopNotice>[0]
): void {
  const fullMessage = remoteApprovalDesktopNotice(record)
  const message = fullMessage.length <= 500 ? fullMessage : `${fullMessage.slice(0, 500)}…`
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(`approval:resolved:${record.threadId}`, {
        requestId: record.requestId,
        decision: record.decision
      })
      window.webContents.send(`agent:stream:${record.threadId}`, {
        type: "custom",
        data: { type: "hook_notice", message }
      })
    }
  }
}

function broadcastRemoteUserInputAnswer(notice: ImRemoteUserInputAnswerNotice): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(`agent:stream:${notice.threadId}`, {
        type: "custom",
        data: { type: "hook_notice", message: notice.message }
      })
    }
  }
}

function settingsPatch(value: unknown): Partial<BuiltinRobotSettings> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("机器人设置无效")
  }
  const input = value as Record<string, unknown>
  const result: Partial<BuiltinRobotSettings> = {}
  if (typeof input.enabled === "boolean") result.enabled = input.enabled
  if (Object.hasOwn(input, "gatewayUrl")) {
    if (input.gatewayUrl !== null && typeof input.gatewayUrl !== "string") {
      throw new Error("统一机器人网关地址无效")
    }
    result.gatewayUrl = input.gatewayUrl === null ? null : input.gatewayUrl.trim()
  }
  if (input.remoteAccess === "inbox-only" || input.remoteAccess === "inbox-and-features") {
    result.remoteAccess = input.remoteAccess
  }
  if (typeof input.remoteApprovalEnabled === "boolean") {
    result.remoteApprovalEnabled = input.remoteApprovalEnabled
  }
  return result
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}无效`)
  return value.trim()
}

function remoteAccessToggle(value: unknown): { id: string | ConversationSubject; enabled: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("远程授权参数无效")
  }
  const input = value as Record<string, unknown>
  if (typeof input.enabled !== "boolean") throw new Error("远程授权参数无效")
  return {
    id: typeof input.id === "string" ? nonEmptyString(input.id, "授权目标") : normalizeConversationSubject(input.id as ConversationSubject),
    enabled: input.enabled
  }
}

function featureRemoteAccessToggle(value: unknown): {
  projectId: string
  featureSlug: string
  enabled: boolean
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Feature 授权参数无效")
  }
  const input = value as Record<string, unknown>
  if (typeof input.enabled !== "boolean") throw new Error("Feature 授权参数无效")
  return {
    projectId: nonEmptyString(input.projectId, "项目"),
    featureSlug: nonEmptyString(input.featureSlug, "Feature"),
    enabled: input.enabled
  }
}

let statusSubscriptionRegistered = false

export function registerBuiltinRobotHandlers(
  ipcMain: IpcMain,
  trustedDesignRenderer: (event: IpcMainInvokeEvent) => boolean = () => false
): void {
  if (!statusSubscriptionRegistered) {
    statusSubscriptionRegistered = true
    builtinRobotManager.subscribe(broadcastStatus)
    imRemoteApprovalService.subscribeAudit(broadcastRemoteApprovalAudit)
    imRemoteUserInputService.subscribeAnswer(broadcastRemoteUserInputAnswer)
  }
  ipcMain.handle("builtinRobot:getStatus", (): BuiltinRobotStatus => {
    return builtinRobotManager.getStatus()
  })
  ipcMain.handle(
    "builtinRobot:getRemoteAccess",
    (): BuiltinRobotRemoteAccessOverview => builtinRobotManager.getRemoteAccessOverview()
  )
  ipcMain.handle(
    "builtinRobot:setThreadRemoteAccess",
    (_event, value: unknown): Promise<BuiltinRobotRemoteAccessOverview> => {
      const input = remoteAccessToggle(value)
      if (typeof input.id !== "string" && input.id.kind === "design" && !trustedDesignRenderer(_event))
        throw new Error("请在桌面设计会话配置招乎授权")
      return builtinRobotManager.setThreadRemoteAccess(input.id, input.enabled)
    }
  )
  ipcMain.handle(
    "builtinRobot:setFeatureRemoteAccess",
    (_event, value: unknown): Promise<BuiltinRobotRemoteAccessOverview> => {
      const input = featureRemoteAccessToggle(value)
      return builtinRobotManager.setFeatureRemoteAccess(
        input.projectId,
        input.featureSlug,
        input.enabled
      )
    }
  )
  ipcMain.handle(
    "builtinRobot:listGrantableFeatures",
    (): Promise<BuiltinRobotGrantableFeature[]> => builtinRobotManager.listGrantableFeatures()
  )
  ipcMain.handle(
    "builtinRobot:saveSettings",
    (_event, updates: unknown): Promise<BuiltinRobotStatus> =>
      builtinRobotManager.updateSettings(settingsPatch(updates))
  )
  ipcMain.handle("builtinRobot:reconnect", (): Promise<BuiltinRobotStatus> => {
    return builtinRobotManager.reconnect()
  })
  ipcMain.handle("builtinRobot:disconnect", (): Promise<BuiltinRobotStatus> => {
    return builtinRobotManager.disconnect()
  })
  ipcMain.handle("builtinRobot:cancelThread", (_event, threadId: unknown): boolean => {
    if (typeof threadId !== "string" || !threadId.trim()) return false
    // Stop for a run the page can see but does not own. That used to mean "a
    // Zhaohu turn" and nothing else, so this asked IM's queue and stopped there.
    // The main-process summary scheduler now runs on the same managed transport
    // and looks identical to the page — but it is not in that queue, so Stop
    // returned false, the renderer ignored it, and the turn ran on. Dispatch on
    // the lease, which is what actually records who owns the run.
    let cancelled = builtinRobotManager.abortThreadFromDesktop(threadId)
    let source: "im" | "desktop" | "none" = cancelled ? "im" : "none"
    const lease = getLocalThreadRunLease(threadId)
    if (!cancelled && lease?.owner === "desktop") {
      cancelled = cancelActiveAgentRun(threadId)
      if (cancelled) source = "desktop"
    }
    // Stop has to actually stop: without this the summary the user just
    // cancelled starts again the moment its own lease is released.
    if (cancelled) pendingNotificationScheduler.suppressAfterStop(threadId)
    // A stale spinner may outlive its run. Only clear it when no source owns
    // this thread; never manufacture idle while a real run is cleaning up.
    if (!cancelled && !lease && !hasActiveTopLevelAgentRun(threadId)) {
      mirrorStandardTurnStreamToRenderer(threadId, { type: "done" })
    }
    console.info("[IM] Desktop cancellation requested", { threadId, cancelled, source })
    return cancelled
  })
  ipcMain.handle("builtinRobot:cleanupLegacy", (_event, input: unknown): BuiltinRobotStatus => {
    const confirmed =
      Boolean(input) &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      (input as Record<string, unknown>).confirmed === true
    return builtinRobotManager.cleanupLegacyCredentials(confirmed)
  })
}
