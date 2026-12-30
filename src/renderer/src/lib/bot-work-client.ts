import { BotError, type BotClient } from "../../../shared/bots/contracts"
import { botWorkBrowserScope, type BotWorkItem } from "../../../shared/bots/work"
import type { BotReactionTarget } from "../../../shared/bots/message-reactions"

/** The original beta client and ChatContainer retain their behavior, bound to one real target. */
export function botWorkClient(client: BotClient, work: Pick<BotWorkItem, "id" | "botId" | "threadId">): BotClient {
  const owner = (botId: string, groupId?: string) => {
    if (botId !== work.botId || groupId) throw new BotError("INVALID_INPUT", "工作会话目标不一致")
  }
  const browser = (botId: string) => {
    owner(botId)
    return botWorkBrowserScope(work.id, work.botId)
  }
  const reactionTarget = (target: BotReactionTarget): BotReactionTarget => {
    if (target.kind !== "bot" || target.botId !== work.botId ||
      (target.workId !== undefined && target.workId !== work.id))
      throw new BotError("INVALID_INPUT", "工作会话目标不一致")
    return { kind: "bot", botId: work.botId, workId: work.id }
  }
  const overrides = {
    open: async (botId) => {
      owner(botId)
      const receipt = await client.open(botId, work.id)
      if (receipt.threadId !== work.threadId) throw new BotError("CONFLICT", "工作会话回执不一致")
      return receipt
    },
    preflightAttachments: (input) => {
      owner(input.botId ?? "", input.groupId)
      if (input.workId !== undefined && input.workId !== work.id)
        throw new BotError("INVALID_INPUT", "工作会话目标不一致")
      return client.preflightAttachments({ ...input, workId: work.id })
    },
    send: async (input) => {
      owner(input.botId)
      if (input.workId && input.workId !== work.id)
        throw new BotError("INVALID_INPUT", "工作会话目标不一致")
      const receipt = await client.send({ ...input, workId: work.id })
      if (receipt.workId !== work.id || receipt.threadId !== work.threadId)
        throw new BotError("CONFLICT", "工作发送回执不一致")
      return receipt
    },
    requestReceipts: (botId, checks) => {
      owner(botId)
      return client.requestReceipts(botId, checks, work.id)
    },
    ...(client.cancelQueuedImageInput ? {
      cancelQueuedImageInput: (botId: string, check: import("../../../shared/bots/contracts").BotRequestCheck, workId?: string) => {
        owner(botId)
        if (workId !== undefined && workId !== work.id)
          throw new BotError("INVALID_INPUT", "工作会话目标不一致")
        return client.cancelQueuedImageInput!(botId, check, work.id)
      }
    } : {}),
    messageReply: (botId, messageId) => {
      owner(botId)
      return client.messageReply(botId, messageId, work.id)
    },
    messageReactions: (target, messageIds) =>
      client.messageReactions(reactionTarget(target), messageIds),
    setMessageReaction: (target, messageId, emoji, present) =>
      client.setMessageReaction(reactionTarget(target), messageId, emoji, present),
    stopConversation: (botId, groupId, _workId, scope) => {
      owner(botId, groupId)
      return scope ? client.stopConversation(botId, undefined, work.id, scope)
        : client.stopConversation(botId, undefined, work.id)
    },
    messageOrigins: (botId, ids, groupId) => {
      owner(botId, groupId)
      return client.messageOrigins(botId, ids, undefined, work.id)
    },
    exchange: (botId, taskId, groupId) => {
      owner(botId, groupId)
      return client.exchange(botId, taskId, undefined, work.id)
    },
    exchangeHistory: (botId, taskId, groupId, before) => {
      owner(botId, groupId)
      return client.exchangeHistory(botId, taskId, undefined, before, work.id)
    },
    listFiles: (botId, cursor, groupId) => {
      owner(botId, groupId)
      return client.listFiles(botId, cursor, undefined, work.id)
    },
    importFiles: (botId, groupId, maxFiles) => {
      owner(botId, groupId)
      return client.importFiles(botId, undefined, maxFiles, work.id)
    },
    attachFiles: (botId, maxFiles, maxChars, groupId) => {
      owner(botId, groupId)
      return client.attachFiles(botId, maxFiles, maxChars, undefined, work.id)
    },
    attachFileBytes: (botId, files, maxChars, groupId) => {
      owner(botId, groupId)
      return client.attachFileBytes(botId, files, maxChars, undefined, work.id)
    },
    ...(client.previewDocument ? {
      previewDocument: (scope: import("../../../shared/attachment-preview").BotPreviewScope,
        query: import("../../../shared/attachment-preview").SentDocumentQuery) => {
        if (scope.kind !== "message" || (scope.workId !== undefined && scope.workId !== work.id))
          throw new BotError("INVALID_INPUT", "工作会话目标不一致")
        owner(scope.botId)
        return client.previewDocument!({ ...scope, workId: work.id }, query)
      }
    } : {}),
    ...(client.previewFigures ? {
      previewFigures: (scope: import("../../../shared/attachment-preview").BotPreviewScope,
        query: import("../../../shared/attachment-preview").PreviewQuery) => {
        if (scope.kind === "group-message" || (scope.workId !== undefined && scope.workId !== work.id))
          throw new BotError("INVALID_INPUT", "工作会话目标不一致")
        owner(scope.botId, scope.kind === "draft" ? scope.groupId : undefined)
        return client.previewFigures!({ ...scope, workId: work.id }, query)
      }
    } : {}),
    ...(client.readAttachmentImages ? {
      readAttachmentImages: (botId: string, inputId: string, groupId?: string, requestedWorkId?: string, messageId?: string) => {
        owner(botId, groupId)
        if (requestedWorkId !== undefined && requestedWorkId !== work.id)
          throw new BotError("INVALID_INPUT", "工作会话目标不一致")
        return client.readAttachmentImages!(botId, inputId, undefined, work.id, messageId)
      }
    } : {}),
    ...(client.inspectWorkspaceMention ? {
      inspectWorkspaceMention: (botId: string, threadId: string, fileId: string, maxChars: number,
        _workId?: string, existingBytes?: number) => {
        owner(botId)
        if (threadId !== work.threadId) throw new BotError("INVALID_INPUT", "工作会话目标不一致")
        return client.inspectWorkspaceMention!(botId, threadId, fileId, maxChars, work.id, existingBytes)
      }
    } : {}),
    ...(client.attachWorkspaceFile ? {
      attachWorkspaceFile: (botId: string, threadId: string, fileId: string, maxChars: number) => {
        owner(botId)
        if (threadId !== work.threadId) throw new BotError("INVALID_INPUT", "工作会话目标不一致")
        return client.attachWorkspaceFile!(botId, threadId, fileId, maxChars, work.id)
      }
    } : {}),
    exportFile: (botId, fileId, groupId, _workId, suggestedName) => {
      owner(botId, groupId)
      return client.exportFile(botId, fileId, undefined, work.id, suggestedName)
    },
    shareFile: (botId, fileId, targetId, groupId) => {
      owner(botId, groupId)
      return client.shareFile(botId, fileId, targetId, undefined, work.id)
    },
    browserPreview: (botId, pageId, mode) => mode
      ? client.browserPreview(browser(botId), pageId, mode)
      : client.browserPreview(browser(botId), pageId),
    takeOverBrowser: (botId, pageId) => client.takeOverBrowser(browser(botId), pageId),
    giveBackBrowser: (botId, generation, outcome) =>
      outcome === undefined
        ? client.giveBackBrowser(browser(botId), generation)
        : client.giveBackBrowser(browser(botId), generation, outcome),
    navigateBrowser: (botId, pageId, url) => client.navigateBrowser(browser(botId), pageId, url),
    operateBrowser: (botId, action, generation) =>
      client.operateBrowser(browser(botId), action, generation)
  } satisfies Partial<BotClient>
  // Registry and contextBridge clients need not have enumerable properties.
  // Use a separate facade so frozen methods can be overridden and class methods keep their receiver.
  const methods = new Map<PropertyKey, unknown>()
  return new Proxy({} as BotClient, {
    get(_target, key) {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return Reflect.get(overrides, key)
      const value = Reflect.get(client, key, client)
      if (typeof value !== "function") return value
      if (!methods.has(key)) methods.set(key, value.bind(client))
      return methods.get(key)
    }
  })
}
