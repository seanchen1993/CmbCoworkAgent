import { parseCreateZhaohuGroup, parseImGroupSelection } from "./bot-group-creation"
import { botWorkReferenceSchema } from "../../shared/bots/work-reference"
import type { BuiltinRobotManager } from "../services/im/manager"
import { botThreadOwners } from "../bots/work-owners"
import { BrowserWindow, powerMonitor, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { broadcastToRenderers } from "../agent/renderer-stream-mirror"
import { botImExternalId } from "../../shared/bots/im-channel"
import { botWorkBrowserScope } from "../../shared/bots/work"
import type { BotBoardQuery } from "../../shared/bots/work"
import {
  BotError,
  LOCAL_BOT_HOST_ID,
  type BotBrowserHumanAction
} from "../../shared/bots/contracts"
import {
  botIdentifier,
  harnessProjectId,
  botBrowserScopeIdentifier,
  parseCreateBot,
  parseSendBotMessage,
  parseUpdateBot,
  parseWriteBotMemory,
  memoryVersion,
  parseSchedule,
  parseExistingVersion,
  parseGroup,
  parseGroupMessage,
  parseGroupHistoryCursor,
  parseBotRequestChecks,
  parseCreateBotWork,
  parseBotSkillWorkspaceTarget,
  parseBotWorkLifecycle,
  parseBotWorkControl,
  parseBotScheduleEdit,
  parseBotDesktopWorkScheduleBinding
} from "../../shared/bots/validation"
import { prepareBotThread } from "../bots/runtime-adapter"
import { verifyUnexposedWorkUnlinkThread } from "../bots/conversation-link-authority"
import { setBotConversationDeletionService } from "../bots/conversation-tool-management"
import {
  initializeBotNotificationDispatch,
  refreshBotFeatureProjects,
  getLocalBotHost,
  getBotMemoryService,
  getBotBrowserService
} from "../bots/local-service"
import { parseBotAttachmentPreflight } from "../../shared/bots/validation"
import { getThreadCore, getThreadHydrationCore, getThreadMessagesByIds } from "../db"
import { toThreadDirectorySummary } from "../thread-metadata-hydration/reader"
import { botHistoryInputProjection } from "../bots/history-input-projection"
import { matchesThreadIncarnation } from "../services/thread-incarnation"
import { attachmentDisplayText, admittedTranscriptContent, cleanUserAttachmentContentForDisplay } from "../../shared/user-attachment-display"
import { projectVisibleChatSearchContent } from "../../shared/chat-search-visible-content"
import type { ThreadDeletionService } from "./threads"
import { assertChatAttachmentWindow, chatWindowForSender } from "./chat-attachment-window"
import { registerBotFileHandlers } from "./bot-files"
import { configureBotFeatureWindow } from "../bots/feature-window"
import { isUserInputResponse } from "./user-input"
import {
  exposeWorkConversation,
  linkExistingConversation,
  resolveWorkConversation,
  unlinkWorkConversation,
  unlinkDeletingWorkConversation
} from "../bots/conversation-link-service"
import { localWorkConversationRef } from "../bots/conversation-link-validation"
import {
  finishBotConversationTransition,
  listenBotConversationTransitions
} from "../bots/conversation-transition"
import { isBotImMessageReply, isBotMessageReply, isBotThreadMessageId } from "../../shared/bots/message-reply"
import {
  parseBotReactionTarget,
  parseBotReactionMessageIds,
  parseBotReactionMessageId,
  parseBotReactionEmoji,
  parseBotReactionPresent
} from "../../shared/bots/message-reactions"

function localHost(id: unknown) {
  if (id !== LOCAL_BOT_HOST_ID) throw new BotError("UNSUPPORTED_HOST", "此版本仅支持本机 Bot")
  return getLocalBotHost()
}

function userInputResponse(response: unknown) {
  if (!isUserInputResponse(response)) throw new BotError("INVALID_INPUT", "问题答复无效")
  botIdentifier(response.requestId)
  return response
}

function boardQuestionTaskIdentifier(value: unknown): string {
  if (typeof value === "string" && value.startsWith("feature-thread:")) {
    return `feature-thread:${botIdentifier(value.slice("feature-thread:".length))}`
  }
  return botIdentifier(value)
}

export function registerBotHandlers(
  ipcMain: IpcMain,
  deleteThread?: ThreadDeletionService,
  im?: Pick<BuiltinRobotManager, "setBotHostResolver" | "botChannelStatus" | "requireBotChannel"> &
    Partial<Pick<BuiltinRobotManager, "searchUsers" | "directoryScope">>,
  getFeatureWindow?: () => BrowserWindow | null,
  getChatWindow = getFeatureWindow
): void {
  if (getFeatureWindow) configureBotFeatureWindow(getFeatureWindow)
  setBotConversationDeletionService(deleteThread)
  initializeBotNotificationDispatch()
  im?.setBotHostResolver(getLocalBotHost)
  ipcMain.handle("userDirectory:search", async (event, keyword) => {
    if (!getChatWindow || !im?.searchUsers || !chatWindowForSender(event, getChatWindow))
      throw new Error("请在 App 主窗口查询通讯录。")
    const page = await im.searchUsers(keyword)
    if (!chatWindowForSender(event, getChatWindow)) throw new Error("窗口已变化，请重新查询通讯录。")
    return page
  })
  const imChannel = () => {
    if (!im) throw new BotError("CONFLICT", "IM 接入尚未初始化")
    return im.requireBotChannel()
  }
  let subscribedHost: ReturnType<typeof getLocalBotHost> | undefined
  const hostFor = (id: unknown) => {
    const host = localHost(id)
    if (!subscribedHost) {
      host.subscribe((event) => {
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed())
            window.webContents.send("bots:changed", event)
        }
      })
      subscribedHost = host
    }
    return host
  }
  // Optional workspace initialization must not prevent the existing workbench from opening.
  try {
    const featureHost = hostFor(LOCAL_BOT_HOST_ID)
    const projects = featureHost.listProjectConfigs().map(config => config.projectId)
    const unfinished = featureHost.featureStore.unfinished()
    if (projects.length || unfinished.length)
      void refreshBotFeatureProjects(projects)
        .then(async () => {
          if (unfinished.length)
            (await import("../bots/feature-service")).recoverFeatureOperations(featureHost, unfinished)
        })
        .catch((error) => console.warn("[BotFeatures] 项目交办恢复失败", error))
  } catch (error) {
    console.error("[Bots] Local host unavailable", error)
  }

  registerBotFileHandlers(ipcMain, hostFor, getChatWindow)
  const desktopHost = (event: IpcMainInvokeEvent, hostId: unknown) => {
    if (
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      !BrowserWindow.fromWebContents(event.sender)
    )
      throw new BotError("CONFLICT", "此操作仅支持本机桌面窗口")
    return hostFor(hostId)
  }
  for (const action of ["choices","catalog","chooseAssets","reviewExport","exportZip","chooseZip","pending","configure","refreshPreview","releasePreview","discard","install","list","download","publish","remove"] as const) {
    ipcMain.handle("bots:templates:" + action, async (event, hostId, ...args: unknown[]) => {
      if (!getChatWindow) throw new BotError("CONFLICT", "请在 App 主窗口管理 Bot 模板")
      const window = assertChatAttachmentWindow(event, getChatWindow)
      const host = desktopHost(event, hostId)
      const { templateOperations } = await import("./bot-templates")
      assertChatAttachmentWindow(event, getChatWindow)
      const operations = templateOperations(host, window)
      return Reflect.apply(operations[action], operations, args)
    })
  }
  ipcMain.handle("bots:projectConfig:get", (event, hostId, projectId) =>
    desktopHost(event, hostId).getProjectConfig(botIdentifier(projectId)))
  ipcMain.handle("bots:projectConfig:list", (event, hostId) => desktopHost(event, hostId).listProjectConfigs())
  ipcMain.handle("bots:projectConfig:set", (event, hostId, projectId, botId) =>
    desktopHost(event, hostId).setProjectConfig(botIdentifier(projectId), botIdentifier(botId)))
  ipcMain.handle("bots:projectConfig:clear", (event, hostId, projectId) =>
    desktopHost(event, hostId).clearProjectConfig(botIdentifier(projectId)))
  ipcMain.handle("bots:projectConfig:ensureMainThread", (event, hostId, projectId) =>
    desktopHost(event, hostId).ensureProjectMainThread(botIdentifier(projectId)))
  ipcMain.handle("bots:projectConfig:setSpaceImDmSync", (event, hostId, projectId, enabled) => {
    if (typeof enabled !== "boolean") throw new BotError("INVALID_INPUT", "私聊同步选项无效")
    return desktopHost(event, hostId).setSpaceImDmSync(botIdentifier(projectId), enabled)
  })
  ipcMain.handle("bots:projectConfig:unbindSpaceImChannel", (event, hostId, projectId, kind) => {
    desktopHost(event, hostId)
    if (kind !== "group" && kind !== "dm") throw new BotError("INVALID_INPUT", "项目渠道无效")
    return imChannel().unbindSpaceImChannel(botIdentifier(projectId), kind)
  })
  ipcMain.handle("bots:board:sidebar", (event, hostId, ids?: string[]) => desktopHost(event, hostId).board.sidebar(ids))
  ipcMain.handle("bots:board:hasAttention", (event, hostId) => desktopHost(event, hostId).board.hasAttention())
  ipcMain.handle("bots:board:projectActiveCount", (event, hostId, projectId) => desktopHost(event, hostId).board.projectActiveCount(projectId))
  ipcMain.handle("bots:board:bots", (event, hostId) => desktopHost(event, hostId).board.bots())
  ipcMain.handle("bots:board:query", (event, hostId, input: BotBoardQuery) =>
    desktopHost(event, hostId).board.query(input))
  ipcMain.handle("bots:board:get", (event, hostId, workId) =>
    desktopHost(event, hostId).board.get(botIdentifier(workId)))
  ipcMain.handle("bots:board:features:detail", (event, hostId, workId) =>
    desktopHost(event, hostId).getBoardWorkFeatureDetail(workId))
  ipcMain.handle("bots:board:wakeups:list", (event, hostId, workId) =>
    desktopHost(event, hostId).listBoardWorkWakeups(workId))
  ipcMain.handle("bots:board:wakeups:save", (event, hostId, input) =>
    desktopHost(event, hostId).saveBoardWorkWakeup(input))
  ipcMain.handle("bots:board:wakeups:delete", (event, hostId, input) =>
    desktopHost(event, hostId).deleteBoardWorkWakeup(input))
  ipcMain.handle("bots:board:checkNow", (event, hostId, input) =>
    desktopHost(event, hostId).checkBoardWorkNow(input))
  ipcMain.handle("bots:board:pendingQuestion", (event, hostId, workId) =>
    desktopHost(event, hostId).boardPendingQuestion(botIdentifier(workId)))
  ipcMain.handle("bots:board:answerQuestion", (event, hostId, workId, taskId, response: unknown) => {
    const host = desktopHost(event, hostId)
    const reply = userInputResponse(response)
    return host.boardAnswerQuestion(botIdentifier(workId), boardQuestionTaskIdentifier(taskId), reply)
  })
  ipcMain.handle("bots:board:pendingApproval", (event, hostId, workId) =>
    desktopHost(event, hostId).boardPendingApproval(botIdentifier(workId)))
  ipcMain.handle("bots:board:decideApproval", (event, hostId, workId, requestId: unknown, decision: unknown) => {
    const host = desktopHost(event, hostId)
    if (decision !== "approve" && decision !== "reject")
      throw new BotError("INVALID_INPUT", "审批决策无效")
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_.:-]{1,256}$/.test(requestId))
      throw new BotError("INVALID_INPUT", "审批请求标识无效")
    return host.boardDecideApproval(botIdentifier(workId), requestId, decision, event.sender.id)
  })
  ipcMain.handle("bots:board:createDraft", (event, hostId, input) => desktopHost(event, hostId).createDraftWork(input))
  ipcMain.handle("bots:board:start", (event, hostId, input) => desktopHost(event, hostId).startWork(input))
  ipcMain.handle("bots:board:correctStatus", (event, hostId, input) => desktopHost(event, hostId).correctBoardStatus(input))
  ipcMain.handle("bots:board:markRead", (event, hostId, id, through) =>
    desktopHost(event, hostId).markBoardRead(id, through))
  ipcMain.handle("bots:board:timeline", (event, hostId, id, beforeId) =>
    desktopHost(event, hostId).boardTimeline(id, beforeId))
  ipcMain.handle("bots:board:comment", (event, hostId, input) => desktopHost(event, hostId).commentBoardWork(input))
  ipcMain.handle("bots:board:controlFeature", (event, hostId, input) => desktopHost(event, hostId).controlFeatureWork(input))
  ipcMain.handle("bots:board:updateMeta", (event, hostId, input) => desktopHost(event, hostId).updateBoardWorkMeta(input))
  ipcMain.handle("bots:board:complete", (event, hostId, input) => desktopHost(event, hostId).completeWorkManually(input))
  ipcMain.handle("bots:board:batchComplete", (event, hostId, input) => desktopHost(event, hostId).batchComplete(input))
  ipcMain.handle("bots:board:acceptReview", (event, hostId, input) => desktopHost(event, hostId).acceptWorkReview(input))
  ipcMain.handle("bots:board:rejectReview", (event, hostId, input) => desktopHost(event, hostId).rejectWorkReview(input))
  ipcMain.handle("bots:board:cancel", (event, hostId, input) => desktopHost(event, hostId).cancelWork(input))
  ipcMain.handle("bots:board:reopen", (event, hostId, input) => desktopHost(event, hostId).reopenWork(input))
  ipcMain.handle("bots:board:delete", (event, hostId, input) =>
    desktopHost(event, hostId).boardDeleteWork(
      input,
      deleteThread
        ? async (threadId) => {
            await deleteThread(event, threadId, { requireIdle: true })
            broadcastToRenderers("threads:changed", undefined)
          }
        : undefined
    ))
  const desktopAttachmentHost = (event: IpcMainInvokeEvent, hostId: unknown) => {
    if (getChatWindow) assertChatAttachmentWindow(event, getChatWindow)
    return desktopHost(event, hostId)
  }
  const historyCursor = (value: unknown): string | undefined => {
    if (value === undefined) return undefined
    if (typeof value !== "string" || value.length > 1024)
      throw new BotError("INVALID_INPUT", "会话游标无效")
    return value
  }
  const featureCatalog = async (audience: string) => {
    const { desktopFeatureCatalog, imFeatureBindingService } =
      await import("../services/im/feature-binding-service")
    return audience === "desktop" || audience.startsWith("space:") ? desktopFeatureCatalog : imFeatureBindingService
  }
  const featureScope = (
    host: ReturnType<typeof getLocalBotHost>,
    botId: unknown,
    groupId: unknown
  ) =>
    host.featureScope(
      botIdentifier(botId),
      groupId === undefined ? undefined : botIdentifier(groupId)
    )
  ipcMain.handle("bots:feature:projects", async (event, hostId, botId, groupId, forGroupSetup, summaryIds) => {
    const host = desktopHost(event, hostId)
    const scope = featureScope(host, botId, groupId)
    const catalog = await featureCatalog(forGroupSetup === true ? "im" : scope.audience)
    if (typeof forGroupSetup === "boolean") {
      if (summaryIds !== undefined && (!Array.isArray(summaryIds) || summaryIds.length > 2))
        throw new BotError("INVALID_INPUT", "项目摘要最多显示两个项目。")
      return catalog.listRemoteProjects(undefined, { ids: summaryIds?.map(harnessProjectId) })
    }
    const choices = host.projectChoices(scope)
    const projects = await catalog.listRemoteProjects(undefined, choices ? { ids: choices } : undefined)
    const current = host.projectChoices(scope)
    const allowed = current && new Set(current)
    return allowed ? projects.filter(project => allowed.has(project.id)) : projects
  })
  ipcMain.handle("bots:conversation:listen", (event, hostId: unknown, listening: unknown) => {
    desktopHost(event, hostId)
    if (typeof listening !== "boolean") throw new BotError("INVALID_INPUT", "监听参数无效")
    listenBotConversationTransitions(event.sender, listening)
  })
  ipcMain.handle(
    "bots:conversation:finish-transition",
    (event, hostId: unknown, id: unknown, error: unknown) => {
      desktopHost(event, hostId)
      if (error !== undefined && (typeof error !== "string" || error.length > 1000))
        throw new BotError("INVALID_INPUT", "草稿核对结果无效")
      return finishBotConversationTransition(event.sender.id, botIdentifier(id), error, event)
    }
  )
  ipcMain.handle("bots:conversation:resolve", (event, hostId, threadId) =>
    resolveWorkConversation(desktopHost(event, hostId), botIdentifier(threadId))
  )
  ipcMain.handle("bots:conversation:owners", (event, hostId, threadIds) => {
    const host = desktopHost(event, hostId)
    if (!Array.isArray(threadIds) || threadIds.length > 64 || new Set(threadIds).size !== threadIds.length)
      throw new BotError("INVALID_INPUT", "会话归属查询批次无效")
    return botThreadOwners(host, threadIds.map(id => botIdentifier(id)))
  })
  ipcMain.handle("bots:conversation:revalidate-draft-reply", (event, hostId, conversation, reply: unknown) => {
    desktopHost(event, hostId)
    const ref = localWorkConversationRef(conversation)
    if (!isBotMessageReply(reply) || reply.role !== "user")
      throw new BotError("INVALID_INPUT", "原草稿的引用无效。")
    const row = getThreadCore(ref.threadId)
    if (!row || !matchesThreadIncarnation(row, ref.incarnation))
      throw new BotError("CONFLICT", "原会话身份已变化。请取消回复后继续发送。")
    const [message] = getThreadMessagesByIds(ref.threadId, [reply.id])
    if (message?.id !== reply.id || message.role !== reply.role || message.ordinal !== reply.ordinal)
      throw new BotError("CONFLICT", "找不到原引用消息。请取消回复后继续发送。")
    const content = botHistoryInputProjection(ref.threadId, row)?.([reply.id], "reply").get(reply.id)
    if (content === undefined) return reply
    const text = content === null ? "" :
      projectVisibleChatSearchContent("user", attachmentDisplayText(message.content) === undefined
        ? cleanUserAttachmentContentForDisplay(content) : admittedTranscriptContent(message.content, content)).slice(0, 8_000)
    const projected = { id: reply.id, ordinal: reply.ordinal, role: reply.role, text,
      ...(attachmentDisplayText(message.content) !== undefined ? { attachmentLayoutVersion: 2 as const } : {}) }
    if (!isBotMessageReply(projected))
      throw new BotError("CONFLICT", "原消息没有可引用的放行内容。请取消回复后继续发送。")
    return projected
  })
  ipcMain.handle("bots:conversation:resolve-history", (event, hostId, botId, source) => {
    const host = desktopHost(event, hostId)
    const ref = localWorkConversationRef(source?.conversation)
    if (typeof source?.messageId !== "string" || !source.messageId || source.messageId.length > 512)
      throw new BotError("INVALID_INPUT", "消息来源无效")
    return host.resolveOrdinaryThreadSource(botIdentifier(botId), { conversation: ref, messageId: source.messageId })
  })
  ipcMain.handle("bots:conversation:expose", async (event, hostId, botId, workId) => {
    const host = desktopHost(event, hostId),
      bot = host.getBot(botIdentifier(botId)),
      work = host.getWork(bot.id, botIdentifier(workId))
    host.assertWorkNotDeleting(work)
    if (work.source && work.source.transport !== "im")
      throw new BotError("CONFLICT", "模拟渠道任务不能在对话模式打开。")
    if (!work.conversation) {
      prepareBotThread(bot, { threadId: work.threadId, origin: { kind: "user" } }, work)
      host.initializeWorkThread(bot.id, work.id)
    }
    return exposeWorkConversation(host, bot.id, work.id)
  })
  ipcMain.handle("bots:conversation:link", (event, hostId, input) => {
    const host = desktopHost(event, hostId)
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (key) => !["botId", "operationId", "title", "goal", "conversation"].includes(key)
      ) ||
      typeof input.title !== "string" ||
      (input.goal !== undefined && typeof input.goal !== "string")
    )
      throw new BotError("INVALID_INPUT", "关联参数无效")
    return linkExistingConversation(host, {
      botId: botIdentifier(input.botId),
      operationId: botIdentifier(input.operationId),
      title: input.title,
      goal: input.goal ?? "",
      conversation: localWorkConversationRef(input.conversation)
    })
  })
  ipcMain.handle("bots:conversation:unlink", (event, hostId, botId, workId, version) => {
    if (!Number.isSafeInteger(version) || version < 1)
      throw new BotError("INVALID_INPUT", "任务版本无效")
    return unlinkWorkConversation(
      desktopHost(event, hostId),
      botIdentifier(botId),
      botIdentifier(workId),
      version
    )
  })
  ipcMain.handle("bots:conversation:unlink-has-open-pages", (event, hostId, botId, workId) => {
    const host = desktopHost(event, hostId)
    const work = host.getWork(botIdentifier(botId), botIdentifier(workId))
    host.assertWorkNotDeleting(work)
    if (work.source || work.audienceKey !== "desktop" || (work.conversation &&
        work.conversation.state !== "bound" && work.conversation.state !== "detaching"))
      throw new BotError("CONFLICT", "原任务关联已变化，请重新核对。")
    if (!work.conversation) {
      const row = getThreadCore(work.threadId)
      if (!row) throw new BotError("CONFLICT", "原会话不存在。")
      verifyUnexposedWorkUnlinkThread(work, row, JSON.parse(row.metadata || "{}"))
    }
    return getBotBrowserService().hasOpenPages(botWorkBrowserScope(work.id, work.botId))
  })
  ipcMain.handle("bots:im:notifications", (event, hostId) => desktopHost(event, hostId).getImNotificationSettings())
  function dmGroupTarget(value: unknown) {
    if (value === undefined) return
    const target = value as { id: string; version: number }
    if (!target || !Number.isSafeInteger(target.version) || target.version < 1)
      throw new BotError("INVALID_INPUT", "请重新选择群专属会话。")
    return { id: botIdentifier(target.id), version: target.version }
  }
  ipcMain.handle("bots:im:move-personal", (event, hostId, current, group, projectId) => {
    const host = desktopHost(event, hostId)
    if (!current || !Number.isSafeInteger(current.version) || current.version < 1 || (group && projectId))
      throw new BotError("INVALID_INPUT", "请核对当前私聊绑定。")
    return host.movePersonal({
      id: botImExternalId(current.id), botId: botIdentifier(current.botId), version: current.version,
      dmGroup: dmGroupTarget(current.dmGroup),
      spaceProjectId: current.spaceProjectId === undefined ? undefined : botIdentifier(current.spaceProjectId)
    }, dmGroupTarget(group), projectId === undefined ? undefined : botIdentifier(projectId))
  })
  ipcMain.handle("bots:im:set-notification", (event, hostId, kind, channel, enabled) => {
    const host = desktopHost(event, hostId)
    if ((kind === "attention" ? enabled !== true : kind !== "featureProgress" && kind !== "featureReply") ||
        (channel !== "group" && channel !== "dm") || typeof enabled !== "boolean")
      throw new BotError("INVALID_INPUT", "招乎通知选项无效")
    return host.setImNotification(kind, channel, enabled)
  })
  ipcMain.handle("bots:im:file-statuses", (event, hostId, botId, threadId, callId) => {
    if (typeof callId !== "string" || !callId || callId.length > 40000)
      throw new BotError("INVALID_INPUT", "附件交付标识无效")
    return desktopHost(event, hostId).imFileStatuses(botIdentifier(botId), botIdentifier(threadId), callId)
  })
  ipcMain.handle("bots:im:file-retry", (event, hostId, botId, id, bindingId) =>
    desktopHost(event, hostId).retryImFile(botIdentifier(botId), botImExternalId(id), bindingId === undefined ? undefined : botIdentifier(bindingId))
  )
  ipcMain.handle("bots:im:group-text-retry", (event, hostId, botId, bindingId, id) =>
    desktopHost(event, hostId).retryImGroupText(botIdentifier(botId), botIdentifier(bindingId), botImExternalId(id))
  )
  ipcMain.handle("bots:im:status", (event, hostId) => {
    desktopHost(event, hostId)
    return im?.botChannelStatus() ?? { connected: false, available: false }
  })
  ipcMain.handle("bots:im:list", (event, hostId, botId, before) => {
    desktopHost(event, hostId).getBot(botIdentifier(botId))
    if (before !== undefined && (typeof before !== "string" || !/^[1-9]\d{0,18}$/.test(before)))
      throw new BotError("INVALID_INPUT", "IM 绑定游标无效")
    return imChannel().list(botId, before)
  })
  ipcMain.handle("bots:im:conversation-binding", (event, hostId, botId, id, receiptId) => {
    desktopHost(event, hostId).getBot(botIdentifier(botId))
    return imChannel().conversationBinding(botId, botIdentifier(id), receiptId === undefined ? undefined : botImExternalId(receiptId))
  })
  ipcMain.handle("bots:im:history", (event, hostId, botId, id, before) => {
    desktopHost(event, hostId).getBot(botIdentifier(botId))
    return imChannel().history(botId, botImExternalId(id), historyCursor(before))
  })
  ipcMain.handle("bots:im:message-reply", (event, hostId, botId, id, messageId) => {
    if (!isBotThreadMessageId(messageId)) throw new BotError("INVALID_INPUT", "消息标识无效")
    return desktopHost(event, hostId).imMessageReply(botIdentifier(botId), botIdentifier(id), messageId)
  })
  ipcMain.handle("bots:im:group-members", (event, hostId, bindingId, keyword, offset, businessRole) => {
    desktopHost(event, hostId)
    return imChannel().searchGroupMembers(botIdentifier(bindingId), keyword, offset, businessRole)
  })
  ipcMain.handle("bots:im:member-roles", (event, hostId, bindingId, version, memberRef, roles) => {
    desktopHost(event, hostId)
    return imChannel().setMemberRoles(botIdentifier(bindingId), version, memberRef, roles)
  })
  ipcMain.handle("bots:im:group-speakers", (event, hostId, bindingId, version, ids) => {
    const host = desktopHost(event, hostId)
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every(isBotThreadMessageId))
      throw new BotError("INVALID_INPUT", "群消息标识无效")
    const id = botIdentifier(bindingId)
    const channel = imChannel()
    const group = channel.requireMemberGroup(id, version)
    const { speakers, missing } = host.groupSpeakers(group.botId, id, version, ids)
    if (missing.length) channel.warmGroupMembers(id, version, missing)
    return speakers
  })
  ipcMain.handle("bots:im:conversation-send", (event, hostId, botId, id, requestId, text, intent, inputFileIds, reference, quote, mentionMemberRefs, mentionLabels, selectionVersion) => {
    const host = desktopHost(event, hostId)
    const args = [botIdentifier(botId), botIdentifier(id), botIdentifier(requestId), text, intent, inputFileIds] as const
    if (quote !== undefined && (!isBotImMessageReply(quote) || quote.bindingId !== id))
      throw new BotError("INVALID_INPUT", "引用的消息不属于本群，请重新选择。")
    const parsed = reference === undefined ? undefined : botWorkReferenceSchema.safeParse(reference)
    if (parsed && (!parsed.success || parsed.data.botId !== botId || parsed.data.group?.id !== id))
      throw new BotError("INVALID_INPUT", "引用的任务不属于本群，请重新选择。")
    if (mentionMemberRefs !== undefined) return host.sendImConversation(...args, parsed?.data, quote, mentionMemberRefs, mentionLabels, selectionVersion)
    if (quote) return host.sendImConversation(...args, parsed?.data, quote)
    return parsed ? host.sendImConversation(...args, parsed.data) : host.sendImConversation(...args)
  })
  ipcMain.handle("bots:im:publication-mode", (event, hostId, botId, id, mode) => {
    if (mode !== "key_updates" && mode !== "sync_conversation" && mode !== "manual")
      throw new BotError("INVALID_INPUT", "请选择有效的群消息设置。")
    return desktopHost(event, hostId).setGroupPublicationMode(botIdentifier(botId), botIdentifier(id), mode)
  })
  ipcMain.handle("bots:im:publication-seen", (event, hostId, botId, id) =>
    desktopHost(event, hostId).setGroupPublicationMode(botIdentifier(botId), botIdentifier(id)))
  const stageSource = (source: Partial<import("../../shared/bots/im-channel").BotGroupStageSource> | null) => {
    if (!isBotThreadMessageId(source?.threadId) || source.threadId.length > 256 || !isBotThreadMessageId(source.messageId))
      throw new BotError("INVALID_INPUT", "请选择要分享的回复。")
    return { threadId: source.threadId, messageId: source.messageId,
      ...(source.workId === undefined ? {} : { workId: botIdentifier(source.workId) }) }
  }
  ipcMain.handle("bots:im:question-group-share", async (event, hostId, rawTaskId, rawRequestId, send) => {
    const host = desktopHost(event, hostId)
    if (typeof send !== "boolean") throw new BotError("INVALID_INPUT", "请选择有效的问题操作。")
    const taskId = botIdentifier(rawTaskId), requestId = botIdentifier(rawRequestId)
    const source = host.pendingQuestionGroupTarget(taskId, requestId)
    if (!source) return null
    const { imRemoteUserInputService } = await import("../services/im/remote-user-input-service")
    if (source.directed) return (await imRemoteUserInputService.addressedQuestionStatus(source.request)) ?? null
    const state = await imRemoteUserInputService.shareGroupQuestion(source.request, source.target,
      () => {
        const current = host.pendingQuestionGroupTarget(taskId, requestId)?.target
        return current?.id === source.target.id && current.binding.version === source.target.binding.version &&
          current.conversationKey === source.target.conversationKey && current.principal === source.target.principal &&
          current.realm === source.target.realm
      }, send)
    return state && { state, groupName: source.target.binding.peerLabel || source.target.binding.label }
  })
  ipcMain.handle("bots:im:stage-details", (event, hostId, botId, source) =>
    desktopHost(event, hostId).stageDetails(botIdentifier(botId), stageSource(source)))
  ipcMain.handle("bots:im:share-stage", (event, hostId, botId, source, bindingId, version, fingerprint) => {
    if (!Number.isSafeInteger(version) || version < 1 || typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint))
      throw new BotError("INVALID_INPUT", "请重新选择回复和目标群。")
    return desktopHost(event, hostId).shareStage(botIdentifier(botId), stageSource(source), botIdentifier(bindingId), version, fingerprint)
  })
  ipcMain.handle("bots:im:share-details", (event, hostId, botId, workId, messageId) => {
    if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 512)
      throw new BotError("INVALID_INPUT", "请选择要分享的任务结果。")
    return desktopHost(event, hostId).shareDetails(botIdentifier(botId), botIdentifier(workId), messageId)
  })
  ipcMain.handle("bots:im:share-result", (event, hostId, botId, workId, messageId, bindingId, indexes, expectedVersion) => {
    if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 512)
      throw new BotError("INVALID_INPUT", "请选择要发送的任务结果。")
    return desktopHost(event, hostId).shareWorkResult(botIdentifier(botId), botIdentifier(workId), messageId, botIdentifier(bindingId), indexes, expectedVersion)
  })
  ipcMain.handle("bots:im:conversation-stop", (event, hostId, botId, id) =>
    desktopHost(event, hostId).stopImConversation(botIdentifier(botId), botIdentifier(id))
  )
  ipcMain.handle("bots:im:conversation-history", (event, hostId, botId, id, before) =>
    desktopHost(event, hostId).imConversationHistory(
      botIdentifier(botId),
      botIdentifier(id),
      historyCursor(before)
    )
  )
  ipcMain.handle("bots:im:conversation-works", (event, hostId, botId, id, cursor, query) => {
    if (query !== undefined && (typeof query !== "string" || query.length > 160))
      throw new BotError("INVALID_INPUT", "任务搜索内容无效")
    return desktopHost(event, hostId).imConversationWorks(
      botIdentifier(botId),
      botIdentifier(id),
      historyCursor(cursor),
      query
    )
  })
  ipcMain.handle("bots:im:replacement-targets", (event, hostId, kind) => {
    desktopHost(event, hostId)
    if (kind !== "dm" && kind !== "group") throw new BotError("INVALID_INPUT", "IM 受众无效")
    return imChannel().replacementTargets(kind)
  })
  ipcMain.handle("bots:im:create-group", (event, hostId, raw) => {
    const host = desktopHost(event, hostId)
    const input = parseCreateZhaohuGroup(raw)
    host.getBot(input.botId)
    if (input.directoryScope && input.directoryScope !== im?.directoryScope?.())
      throw new BotError("CONFLICT", "登录账号或招乎环境已变化，请重新选择群成员。")
    if (input.expectedScope !== im?.botChannelStatus().scope)
      throw new BotError("CONFLICT", "招乎账号已变化，请重新确认建群信息。")
    return imChannel().createGroup(input)
  })
  ipcMain.handle("bots:im:create", (event, hostId, botId, kind, operationId, replace, selection, conversationId, dmGroup) => {
    const host = desktopHost(event, hostId)
    host.getBot(botIdentifier(botId))
    if (kind !== "dm" && kind !== "group") throw new BotError("INVALID_INPUT", "IM 受众无效")
    let target: import("../../shared/bots/im-channel").BotImReplacement | null | undefined
    if (kind === "dm" && replace === null) target = null
    else if (replace !== undefined) {
      if (
        !replace ||
        typeof replace !== "object" ||
        Array.isArray(replace) ||
        Object.keys(replace).some((key) => !["botId", "bindingId", "version"].includes(key)) ||
        !Number.isSafeInteger(replace.version) ||
        replace.version < 1
      )
        throw new BotError("INVALID_INPUT", "换绑目标无效")
      target = {
        botId: botIdentifier(replace.botId),
        bindingId: botImExternalId(replace.bindingId),
        version: replace.version
      }
      host.getBot(target.botId)
    }
    const choice = parseImGroupSelection(selection)
    if (kind !== "group" && choice && (choice.mode !== "space_connect" || choice.replaceBindingId))
      throw new BotError("INVALID_INPUT", "私聊接入目标选择无效")
    return imChannel().create(botId, kind, botIdentifier(operationId), target, choice,
      conversationId === undefined ? undefined : botIdentifier(conversationId), dmGroupTarget(dmGroup))
      .catch((error: unknown) => {
        // Electron drops custom properties on thrown errors. Only an explicit
        // binding conflict invalidates the retry, never an unknown delivery result.
        if (kind === "dm" && error instanceof BotError && error.code === "DM_BINDING_CHANGED")
          return { kind: "dm_conflict", message: error.message }
        throw error
      })
  })
  ipcMain.handle("bots:im:remove", (event, hostId, botId, id) => {
    desktopHost(event, hostId).getBot(botIdentifier(botId))
    return imChannel().remove(botId, botImExternalId(id))
  })
  ipcMain.handle("bots:im:revoke", (event, hostId, botId, id, version, conversationId) => {
    desktopHost(event, hostId).getBot(botIdentifier(botId))
    if (!Number.isSafeInteger(version) || version < 1)
      throw new BotError("INVALID_INPUT", "IM 绑定版本无效")
    return imChannel().revoke(botId, botImExternalId(id), version, conversationId === undefined ? undefined : botIdentifier(conversationId))
  })
  const browserScope = (event: IpcMainInvokeEvent, hostId: unknown, id: unknown) => {
    const scope = botBrowserScopeIdentifier(id)
    return (scope.startsWith("project-") ? desktopHost(event, hostId) : hostFor(hostId)).browserScope(scope)
  }
  ipcMain.handle(
    "bots:browser:preview",
    (event, hostId: unknown, id: unknown, pageId: unknown, mode?: unknown) => {
      const scope = browserScope(event, hostId, id)
      if (mode !== undefined && mode !== "thumbnail" && mode !== "status" && !(mode === "list" && pageId == null) &&
          (typeof mode !== "boolean" || (mode && !pageId)))
        throw new BotError("INVALID_INPUT", "请选择要打开的网页")
      const result = getBotBrowserService().preview(
        scope,
        pageId == null ? undefined : botIdentifier(pageId),
        ...(mode ? [mode] as const : [])
      )
      if (typeof id !== "string" || !id.startsWith("project-")) return result
      return result.then(frame => {
        browserScope(event, hostId, id)
        return frame
      })
    }
  )
  ipcMain.handle(
    "bots:browser:takeover",
    (event, hostId: unknown, id: unknown, pageId: unknown) => {
      const scope = browserScope(event, hostId, id)
      return getBotBrowserService().takeOver(
        scope,
        pageId == null ? undefined : botIdentifier(pageId)
      )
    }
  )
  ipcMain.handle(
    "bots:browser:give-back",
    (event, hostId: unknown, id: unknown, generation: unknown, outcome: unknown) => {
      const scope = browserScope(event, hostId, id)
      if (
        generation !== undefined &&
        (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)
      )
        throw new BotError("INVALID_INPUT", "浏览器控制版本无效")
      if (outcome !== undefined && outcome !== "skipped")
        throw new BotError("INVALID_INPUT", "浏览器归还方式无效")
      if (outcome === "skipped" && generation === undefined)
        throw new BotError("INVALID_INPUT", "跳过协助须提供当前浏览器控制版本")
      return outcome === undefined
        ? getBotBrowserService().giveBack(scope, generation as number | undefined)
        : getBotBrowserService().giveBack(scope, generation as number | undefined, outcome)
    }
  )
  ipcMain.handle(
    "bots:browser:navigate",
    (event, hostId: unknown, id: unknown, pageId: unknown, url: unknown) => {
      const scope = browserScope(event, hostId, id)
      if (typeof url !== "string" || url.length > 4096 || url.includes("\0"))
        throw new BotError("INVALID_INPUT", "网页地址无效")
      return getBotBrowserService().navigateAsHuman(scope, botIdentifier(pageId), url)
    }
  )
  ipcMain.handle(
    "bots:browser:operate",
    (event, hostId: unknown, id: unknown, input: unknown, generation: unknown) => {
      const scope = browserScope(event, hostId, id)
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)
        throw new BotError("INVALID_INPUT", "浏览器控制版本无效")
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => key !== "action" && key !== "pageId")
      )
        throw new BotError("INVALID_INPUT", "浏览器操作无效")
      const value = input as Record<string, unknown>
      if (
        typeof value.action !== "string" ||
        !["back", "forward", "reload", "new", "close"].includes(value.action) ||
        (value.action === "new" && value.pageId !== undefined)
      )
        throw new BotError("INVALID_INPUT", "浏览器操作无效")
      const action: BotBrowserHumanAction = {
        action: value.action as BotBrowserHumanAction["action"],
        ...(value.action === "new" ? {} : { pageId: botIdentifier(value.pageId) })
      }
      return getBotBrowserService().operateAsHuman(scope, action, generation)
    }
  )
  ipcMain.handle("bots:group:remove", (event, hostId: unknown, id: unknown, version: unknown) => {
    const host = hostFor(hostId),
      target = parseExistingVersion({ id, version })!
    if (!deleteThread) throw new BotError("CONFLICT", "会话清理服务尚未就绪")
    return host.removeGroup(target.id, target.version, async (threadIds) => {
      for (const threadId of threadIds) {
        const thread = getThreadCore(threadId)
        if (!thread) continue
        const metadata = JSON.parse(thread.metadata || "{}") as Record<string, unknown>
        if (metadata?.botGroupId !== target.id || metadata.botHostId !== LOCAL_BOT_HOST_ID)
          throw new BotError("CONFLICT", "群成员会话归属已改变，已停止删除")
        await deleteThread(event, threadId, { requireIdle: true })
      }
      await getBotBrowserService().removeGroup(target.id)
    })
  })
  ipcMain.handle("bots:group:save", (_event, hostId: unknown, input: unknown, existing: unknown) =>
    // An empty member array is structurally valid here. The Store permits it only
    // when the authoritative, version-checked group is already empty.
    hostFor(hostId).saveGroup(parseGroup(input, true), parseExistingVersion(existing))
  )
  ipcMain.handle("bots:group:messages", (_event, hostId: unknown, id: unknown, cursor: unknown) =>
    hostFor(hostId).groupMessages(botIdentifier(id), parseGroupHistoryCursor(cursor))
  )
  ipcMain.handle("bots:attachments:preflight", (event, hostId: unknown, input: unknown) =>
    desktopAttachmentHost(event, hostId).preflightAttachments(parseBotAttachmentPreflight(input),
      () => { desktopAttachmentHost(event, hostId) }))
  ipcMain.handle("bots:attachments:group-receipt", (event, hostId, groupId, requestId) =>
    desktopAttachmentHost(event, hostId).queryGroupAttachmentSubmission(botIdentifier(groupId), botIdentifier(requestId)))
  ipcMain.handle("bots:attachments:retry", (event, hostId, groupId, messageId, botId, attempt) => {
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw new BotError("INVALID_INPUT", "投递次数无效")
    desktopAttachmentHost(event, hostId).retryGroupAttachment(botIdentifier(groupId), botIdentifier(messageId), botIdentifier(botId), attempt)
  })
  ipcMain.handle("bots:group:send", (event, hostId: unknown, input: unknown) => {
    const request = parseGroupMessage(input)
    const host = request.inputImageIds?.length ? desktopAttachmentHost(event, hostId) : hostFor(hostId)
    return host.sendGroup(request)
  })
  powerMonitor.on("resume", () => subscribedHost?.resume())
  ipcMain.handle(
    "bots:work:list",
    (event, hostId: unknown, botId: unknown, cursor: unknown, query: unknown, projectThread?: unknown) => {
      if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 1024))
        throw new BotError("INVALID_INPUT", "工作游标无效")
      if (query !== undefined && typeof query !== "string")
        throw new BotError("INVALID_INPUT", "工作搜索无效")
      const host = projectThread === undefined ? hostFor(hostId) : desktopHost(event, hostId)
      return host.listWorks(
        botIdentifier(botId),
        cursor as string | undefined,
        query as string | undefined,
        ...(projectThread === undefined ? [] : [botIdentifier(projectThread)])
      )
    }
  )
  ipcMain.handle("bots:work:activity-page", (event, hostId, botId, groupId, cursor, projectThread?: unknown) =>
    desktopHost(event, hostId).workActivityPage(
      botIdentifier(botId), groupId === undefined ? undefined : botIdentifier(groupId), historyCursor(cursor),
      ...(projectThread === undefined ? [] : [botIdentifier(projectThread)])
    )
  )
  ipcMain.handle("bots:work:recent-for-group-import", (event, hostId, botId) =>
    desktopHost(event, hostId).recentWorksForGroupImport(botIdentifier(botId))
  )
  ipcMain.handle("bots:work:eligible-for-group-import", (event, hostId, botId, ids: unknown) => {
    if (!Array.isArray(ids) || ids.length > 80 || new Set(ids).size !== ids.length)
      throw new BotError("INVALID_INPUT", "任务批次无效")
    return desktopHost(event, hostId).eligibleWorksForGroupImport(botIdentifier(botId), ids.map(botIdentifier))
  })
  ipcMain.handle("bots:work:summaries", (event, hostId: unknown, botId: unknown, ids: unknown, allowMissing: unknown, projectThread?: unknown) => {
    if (!Array.isArray(ids) || ids.length > 40 || new Set(ids).size !== ids.length ||
        (allowMissing !== undefined && allowMissing !== true))
      throw new BotError("INVALID_INPUT", "工作摘要批次无效")
    const host = projectThread === undefined ? hostFor(hostId) : desktopHost(event, hostId)
    return host.workSummaries(botIdentifier(botId), ids.map(botIdentifier), allowMissing,
      ...(projectThread === undefined ? [] : [botIdentifier(projectThread)]))
  })
  ipcMain.handle(
    "bots:work:mark-all-read",
    (_event, hostId: unknown, botId: unknown, version: unknown) => {
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)
        throw new BotError("INVALID_INPUT", "工作已读位置无效")
      return hostFor(hostId).markWorksRead(botIdentifier(botId), version)
    }
  )
  ipcMain.handle("bots:work:associations", (event, hostId, botId) =>
    desktopHost(event, hostId).associatedWorks(botIdentifier(botId))
  )
  ipcMain.handle("bots:work:pending-questions", (event, hostId, botId, groupId, workId) =>
    desktopHost(event, hostId).pendingWorkQuestions(botIdentifier(botId), groupId === undefined ? undefined : botIdentifier(groupId),
      workId === undefined ? undefined : botIdentifier(workId))
  )
  ipcMain.handle("bots:work:answer-question", (event, hostId, botId, taskId, response: unknown, groupId) => {
    const host = desktopHost(event, hostId)
    const reply = userInputResponse(response)
    return host.answerWorkQuestion(botIdentifier(botId), botIdentifier(taskId), reply, groupId === undefined ? undefined : botIdentifier(groupId))
  })
  ipcMain.handle("bots:work:source", (event, hostId, botId, source, projectMainThreadId) => {
    if (
      !source ||
      typeof source !== "object" ||
      ["workId", "messageId", "incarnation"].some(
        (key) => typeof source[key] !== "string" || !source[key] || source[key].length > 512
      )
    )
      throw new BotError("INVALID_INPUT", "历史来源无效")
    return desktopHost(event, hostId).resolveWorkHistorySource(botIdentifier(botId), {
      workId: botIdentifier(source.workId),
      messageId: source.messageId,
      incarnation: source.incarnation
    }, projectMainThreadId === undefined ? undefined : botIdentifier(projectMainThreadId))
  })
  ipcMain.handle("bots:work:get", (event, hostId: unknown, botId: unknown, workId: unknown, projectThread?: unknown) => {
    const host = projectThread === undefined ? hostFor(hostId) : desktopHost(event, hostId)
    return host.getWork(botIdentifier(botId), botIdentifier(workId),
      ...(projectThread === undefined ? [] : [botIdentifier(projectThread)]))
  })
  ipcMain.handle("bots:work:validate-skill-workspace", (event, hostId: unknown, botId: unknown, target: unknown) =>
    desktopHost(event, hostId).validateSkillWorkspace(botIdentifier(botId), parseBotSkillWorkspaceTarget(target))
  )
  ipcMain.handle("bots:work:create", (event, hostId: unknown, input: unknown) => {
    const request = parseCreateBotWork(input)
    const host = request.inputFileIds?.length ? desktopAttachmentHost(event, hostId)
      : request.explicitSkill || request.imConversationId || request.projectMainThreadId ? desktopHost(event, hostId) : hostFor(hostId)
    return host.createWork(request)
  })
  ipcMain.handle("bots:work:lifecycle", (_event, hostId: unknown, input: unknown) => {
    const v = parseBotWorkLifecycle(input)
    return hostFor(hostId).changeWork(v.botId, v.workId, v.expectedVersion, v.operationId, v.action)
  })
  ipcMain.handle("bots:work:stop", (event, hostId, botId, workId) =>
    desktopHost(event, hostId).stopWork(botIdentifier(botId), botIdentifier(workId))
  )
  ipcMain.handle("bots:work:control", (event, hostId: unknown, input: unknown) =>
    desktopHost(event, hostId).changeWorkControl(parseBotWorkControl(input))
  )
  ipcMain.handle("bots:work:control-pending", (event, hostId: unknown, botId: unknown, workId: unknown, taskId: unknown) =>
    desktopHost(event, hostId).workControlPending(botIdentifier(botId), botIdentifier(workId),
      taskId === undefined ? undefined : botIdentifier(taskId))
  )
  ipcMain.handle("bots:open", (_event, hostId: unknown, id: unknown, workId: unknown) => {
    const host = hostFor(hostId),
      bot = host.getBot(botIdentifier(id)),
      work = workId == null ? undefined : host.getWork(bot.id, botIdentifier(workId))
    if (work) host.assertWorkCanOpen(work)
    prepareBotThread(
      bot,
      work ? { threadId: work.threadId, origin: { kind: "user" } } : undefined,
      work
    )
    if (work) host.initializeWorkThread(bot.id, work.id)
    else host.introduce(bot.id)
    const threadId = work?.threadId ?? bot.threadId
    const row = getThreadHydrationCore(threadId)
    return { threadId, threadSummary: row ? toThreadDirectorySummary(row) ?? undefined : undefined }
  })
  ipcMain.handle("bots:snapshot", (_event, hostId: unknown) => hostFor(hostId).snapshot())
  ipcMain.handle("bots:workspace-catalog", (_event, hostId: unknown) => hostFor(hostId).workspaceCatalog())
  ipcMain.handle("bots:has-unread", (_event, hostId: unknown) => hostFor(hostId).hasUnread())
  ipcMain.handle(
    "bots:exchange",
    (event, hostId: unknown, botId: unknown, taskId: unknown, groupId: unknown, workId: unknown, imConversationId: unknown, projectThread?: unknown) =>
      (projectThread === undefined ? hostFor(hostId) : desktopHost(event, hostId)).exchange(
        botIdentifier(botId),
        botIdentifier(taskId),
        groupId == null ? undefined : botIdentifier(groupId),
        workId == null ? undefined : botIdentifier(workId),
        imConversationId == null ? undefined : botIdentifier(imConversationId),
        ...(projectThread === undefined ? [] : [botIdentifier(projectThread)])
      )
  )
  ipcMain.handle(
    "bots:exchange-history",
    (
      event,
      hostId: unknown,
      botId: unknown,
      taskId: unknown,
      groupId: unknown,
      before: unknown,
      workId: unknown,
      imConversationId: unknown,
      projectThread?: unknown
    ) =>
      (projectThread === undefined ? hostFor(hostId) : desktopHost(event, hostId)).exchangeHistory(
        botIdentifier(botId),
        botIdentifier(taskId),
        groupId == null ? undefined : botIdentifier(groupId),
        before == null ? undefined : botIdentifier(before),
        workId == null ? undefined : botIdentifier(workId),
        imConversationId == null ? undefined : botIdentifier(imConversationId),
        ...(projectThread === undefined ? [] : [botIdentifier(projectThread)])
      )
  )
  ipcMain.handle(
    "bots:message-origins",
    (event, hostId: unknown, botId: unknown, ids: unknown, groupId: unknown, workId: unknown, imConversationId: unknown, projectMainThreadId?: unknown) => {
      if (!Array.isArray(ids) || ids.length > 100)
        throw new BotError("INVALID_INPUT", "消息来源查询无效")
      const messageIds = ids.map((id) => {
        // Transcript IDs include host notification namespaces. Never use them as filesystem owners.
        if (typeof id !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,511}$/.test(id))
          throw new BotError("INVALID_INPUT", "消息标识格式无效")
        return id
      })
      if (projectMainThreadId !== undefined) {
        if (groupId != null || workId != null || imConversationId != null)
          throw new BotError("INVALID_INPUT", "交流会话范围冲突")
        return desktopHost(event, hostId).projectMessageOrigins(botIdentifier(botId), messageIds, botIdentifier(projectMainThreadId))
      }
      if (imConversationId != null) {
        if (groupId != null || workId != null) throw new BotError("INVALID_INPUT", "交流会话范围冲突")
        return desktopHost(event, hostId).imMessageOrigins(botIdentifier(botId), messageIds, botIdentifier(imConversationId))
      }
      return hostFor(hostId).messageOrigins(
        botIdentifier(botId), messageIds, groupId == null ? undefined : botIdentifier(groupId),
        workId == null ? undefined : botIdentifier(workId)
      )
    }
  )
  ipcMain.handle("bots:mark-unread", (_event, hostId: unknown, kind: unknown, id: unknown) => {
    if (kind !== "bot" && kind !== "group") throw new BotError("INVALID_INPUT", "会话类型无效")
    return hostFor(hostId).markUnread(kind, botIdentifier(id))
  })
  ipcMain.handle(
    "bots:request-receipts",
    (event, hostId: unknown, botId: unknown, checks: unknown, workId: unknown, projectThread?: unknown) =>
      (projectThread === undefined ? hostFor(hostId) : desktopHost(event, hostId)).requestReceipts(
        botIdentifier(botId),
        parseBotRequestChecks(checks),
        workId == null ? undefined : botIdentifier(workId),
        ...(projectThread === undefined ? [] : [botIdentifier(projectThread)])
      )
  )
  ipcMain.handle(
    "bots:cancel-queued-image-input",
    (event, hostId: unknown, botId: unknown, check: unknown, workId: unknown, projectThread?: unknown) =>
      desktopAttachmentHost(event, hostId).cancelQueuedImageInput(
        botIdentifier(botId),
        parseBotRequestChecks([check])[0],
        workId == null ? undefined : botIdentifier(workId),
        ...(projectThread === undefined ? [] : [botIdentifier(projectThread)])
      )
  )
  ipcMain.handle(
    "bots:stop-conversation",
    (_event, hostId: unknown, botId: unknown, groupId: unknown, workId: unknown, scope: unknown) => {
      if (scope !== undefined && scope !== "background") throw new BotError("INVALID_INPUT", "停止范围无效")
      const host = hostFor(hostId)
      const owner = botIdentifier(botId)
      const group = groupId === undefined ? undefined : botIdentifier(groupId)
      const work = workId == null ? undefined : botIdentifier(workId)
      return scope ? host.stopConversation(owner, group, work, scope) : host.stopConversation(owner, group, work)
    }
  )
  ipcMain.handle(
    "bots:stop-group",
    (_event, hostId: unknown, groupId: unknown) =>
      hostFor(hostId).stopGroup(botIdentifier(groupId))
  )
  ipcMain.handle(
    "bots:mark-read",
    (_event, hostId: unknown, kind: unknown, id: unknown, version: unknown) => {
      if (
        (kind !== "bot" && kind !== "group" && kind !== "work" && kind !== "im" && kind !== "work-bot" && kind !== "project") ||
        !Number.isSafeInteger(version) ||
        Number(version) < 1
      )
        throw new BotError("INVALID_INPUT", "已读位置无效")
      return hostFor(hostId).markRead(kind, botIdentifier(id), Number(version))
    }
  )
  // The main thread authenticates the current binding. A renderer-supplied scope
  // alone must never let another project read, move, or delete an existing entry.
  const memoryAccess = (event: IpcMainInvokeEvent, hostId: unknown, id: unknown, projectThread?: unknown) => {
    const host = projectThread === undefined ? hostFor(hostId) : desktopHost(event, hostId)
    const botId = host.getBot(botIdentifier(id)).id
    const projectGroup = projectThread === undefined ? undefined
      : `space:${host.requireProjectThread(botId, botIdentifier(projectThread)).spaceId}`
    const list = (groupId?: unknown) => {
      if (projectGroup) {
        if (groupId != null && groupId !== projectGroup)
          throw new BotError("CONFLICT", "记忆范围与当前项目不一致")
        return getBotMemoryService().list(botId, { groupId: projectGroup })
      }
      // Keep retained IM/group memories manageable even after leaving a group.
      const context = groupId == null ? undefined : host.memoryContext(botId, botIdentifier(groupId))
      return getBotMemoryService().list(botId, context)
        .filter(({ scope }) => scope?.kind !== "group" || !scope.groupId.startsWith("space:"))
    }
    const requireEntry = (entryId: string) => {
      if (!list().some(entry => entry.id === entryId))
        throw new BotError("NOT_FOUND", "当前会话没有这条记忆")
    }
    return { host, botId, projectGroup, list, requireEntry }
  }
  ipcMain.handle("bots:memory:list", (event, hostId, id, groupId, projectThread) =>
    memoryAccess(event, hostId, id, projectThread).list(groupId))
  ipcMain.handle("bots:memory:write", (event, hostId, id, input, projectThread) => {
    const { host, botId, projectGroup, requireEntry } = memoryAccess(event, hostId, id, projectThread)
    const parsed = parseWriteBotMemory(input)
    if (parsed.id) requireEntry(parsed.id)
    if (projectGroup) {
      if (!parsed.id && !parsed.scope) parsed.scope = { kind: "group", groupId: projectGroup }
      if (parsed.scope && parsed.scope.kind !== "shared" &&
          (parsed.scope.kind !== "group" || parsed.scope.groupId !== projectGroup))
        throw new BotError("CONFLICT", "记忆范围与当前项目不一致")
    } else if (parsed.scope?.kind === "group") {
      const scope = host.memoryContext(botId, botIdentifier(parsed.scope.groupId))
      if (scope.groupId) parsed.scope = { kind: "group", groupId: scope.groupId }
    }
    return getBotMemoryService().write(botId, parsed)
  })
  ipcMain.handle("bots:memory:remove", (event, hostId, owner, id, version, projectThread) => {
    const { botId, requireEntry } = memoryAccess(event, hostId, owner, projectThread)
    const entryId = botIdentifier(id)
    requireEntry(entryId)
    return getBotMemoryService().remove(botId, entryId, memoryVersion(version))
  })
  ipcMain.handle("bots:create", (_event, hostId: unknown, input: unknown) => {
    const host = hostFor(hostId)
    const bot = parseCreateBot(input)
    return host.create(bot)
  })
  ipcMain.handle(
    "bots:memory:share",
    (event, hostId: unknown, botId: unknown, id: unknown, version: unknown, targetId: unknown) => {
      const { host, botId: sourceId, requireEntry } = memoryAccess(event, hostId, botId)
      const target = host.getBot(botIdentifier(targetId))
      if (target.archived) throw new BotError("CONFLICT", "请先恢复接收记忆的 Bot")
      const entryId = botIdentifier(id), expected = memoryVersion(version)
      requireEntry(entryId)
      return getBotMemoryService().share(sourceId, entryId, expected, target.id)
    }
  )
  ipcMain.handle("bots:remove", (event, hostId: unknown, id: unknown, version: unknown) => {
    const host = hostFor(hostId)
    const target = parseExistingVersion({ id, version })!
    if (!deleteThread) throw new BotError("CONFLICT", "会话清理服务尚未就绪")
    return host.remove(target.id, target.version, async (threadIds) => {
      for (const work of host.conversationLinks.forBot(target.id)) {
        if (work.conversation?.origin === "existing" && work.conversation.state !== "detached")
          await unlinkDeletingWorkConversation(host, target.id, work.id, work.version)
      }
      for (const threadId of threadIds) {
        const thread = getThreadCore(threadId)
        if (!thread) continue // Retry after an earlier thread was already removed.
        const metadata = JSON.parse(thread.metadata || "{}") as Record<string, unknown>
        if (metadata?.botId !== target.id || metadata.botHostId !== LOCAL_BOT_HOST_ID)
          throw new BotError("CONFLICT", "会话归属已改变，已停止删除")
        await deleteThread(event, threadId, { requireIdle: true })
      }
      await getBotBrowserService().removeBot(target.id)
      await getBotMemoryService().removeBot(target.id)
      // Workspace deliverables are user files: retain them, as stated in the confirmation UI.
    })
  })
  ipcMain.handle("bots:update", (_event, hostId: unknown, input: unknown) =>
    hostFor(hostId).update(parseUpdateBot(input))
  )
  ipcMain.handle("bots:send", (event, hostId: unknown, input: unknown, projectId?: unknown, projectThread?: unknown) => {
    const request = parseSendBotMessage(input)
    if (projectId !== undefined) {
      const host = request.inputFileIds?.length ? desktopAttachmentHost(event, hostId) : desktopHost(event, hostId)
      return host.sendProjectMessage(botIdentifier(projectId), request, projectThread === undefined ? undefined : botIdentifier(projectThread))
    }
    const host = request.inputFileIds?.length ? desktopAttachmentHost(event, hostId)
      : request.explicitSkill || request.workId ? desktopHost(event, hostId) : hostFor(hostId)
    return host.sendDesktopMessage(request)
  })
  ipcMain.handle(
    "bots:message-reply",
    (event, hostId: unknown, botId: unknown, messageId: unknown, workId: unknown, projectMainThreadId?: unknown) => {
      if (!isBotThreadMessageId(messageId)) throw new BotError("INVALID_INPUT", "消息标识无效")
      if (projectMainThreadId !== undefined) {
        if (workId != null) throw new BotError("INVALID_INPUT", "交流会话范围冲突")
        return desktopHost(event, hostId).messageReply(botIdentifier(botId), messageId, undefined, botIdentifier(projectMainThreadId))
      }
      return hostFor(hostId).messageReply(
        botIdentifier(botId),
        messageId,
        workId == null ? undefined : botIdentifier(workId)
      )
    }
  )
  ipcMain.handle("bots:cancel", (_event, hostId: unknown, taskId: unknown) =>
    hostFor(hostId).cancel(botIdentifier(taskId))
  )
  ipcMain.handle(
    "bots:message-reactions",
    (_event, hostId: unknown, target: unknown, messageIds: unknown) =>
      hostFor(hostId).messageReactions(
        parseBotReactionTarget(target),
        parseBotReactionMessageIds(messageIds)
      )
  )
  ipcMain.handle(
    "bots:set-message-reaction",
    (
      _event,
      hostId: unknown,
      target: unknown,
      messageId: unknown,
      emoji: unknown,
      present: unknown
    ) =>
      hostFor(hostId).setMessageReaction(
        parseBotReactionTarget(target),
        parseBotReactionMessageId(messageId),
        parseBotReactionEmoji(emoji),
        parseBotReactionPresent(present)
      )
  )
  const requireScheduleScope = (event: IpcMainInvokeEvent, hostId: unknown, id: string, projectThread?: unknown) => {
    const host = hostFor(hostId)
    const prior = host.findSchedule(id)
    if (projectThread !== undefined || prior?.audienceKey?.startsWith("space:")) {
      desktopHost(event, hostId)
      if (!prior || projectThread === undefined ||
          prior.audienceKey !== `space:${host.requireProjectThread(prior.botId, botIdentifier(projectThread)).spaceId}`)
        throw new BotError("CONFLICT", "例行任务不属于当前项目")
    } else if (prior && (prior.desktopWork || prior.workMonitor || prior.fixedReminder || prior.explicitSkill))
      desktopHost(event, hostId)
    return host
  }
  ipcMain.handle(
    "bots:schedule:save",
    (event, hostId: unknown, botId: unknown, input: unknown, existing: unknown, desktopWork: unknown) => {
      const binding = parseBotDesktopWorkScheduleBinding(desktopWork)
      const current = parseBotScheduleEdit(existing)
      const desktopOnly = binding || current?.expiresAt || current?.workMonitor || current?.withdrawTaskId
      const host = desktopOnly ? desktopHost(event, hostId) : hostFor(hostId)
      if (current) requireScheduleScope(event, hostId, current.id, current.projectMainThreadId)
      const owner = botIdentifier(botId), schedule = parseSchedule(input)
      if (binding?.projectMainThreadId && !current) return host.saveProjectSchedule(owner, schedule, binding)
      return host.saveSchedule(owner, schedule, current, undefined, binding)
    }
  )
  ipcMain.handle(
    "bots:schedule:remove",
    (event, hostId: unknown, id: unknown, version: unknown, projectThread?: unknown) => {
      const existing = parseExistingVersion({ id, version })!
      const host = requireScheduleScope(event, hostId, existing.id, projectThread)
      host.removeSchedule(existing.id, existing.version)
    }
  )
}
