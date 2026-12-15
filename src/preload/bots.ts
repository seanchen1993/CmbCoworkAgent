import { ipcRenderer, type IpcRendererEvent } from "electron"
import { LOCAL_BOT_HOST_ID, type BotChangeEvent, type BotClient } from "../shared/bots/contracts"
import type { BotConversationTransitionRequest } from "../shared/bots/conversation"

/** Narrow named operations only; no generic IPC invocation is exposed to renderer code. */
export const localBotsApi: BotClient = {
  templates: {
    choices: (id) => ipcRenderer.invoke("bots:templates:choices", LOCAL_BOT_HOST_ID, id),
    catalog: (id) => ipcRenderer.invoke("bots:templates:catalog", LOCAL_BOT_HOST_ID, id),
    chooseAssets: () => ipcRenderer.invoke("bots:templates:chooseAssets", LOCAL_BOT_HOST_ID),
    reviewExport: (input) => ipcRenderer.invoke("bots:templates:reviewExport", LOCAL_BOT_HOST_ID, input),
    exportZip: (input) => ipcRenderer.invoke("bots:templates:exportZip", LOCAL_BOT_HOST_ID, input),
    chooseZip: () => ipcRenderer.invoke("bots:templates:chooseZip", LOCAL_BOT_HOST_ID),
    configure: (id, selections) => ipcRenderer.invoke("bots:templates:configure", LOCAL_BOT_HOST_ID, id, selections),
    refreshPreview: (id) => ipcRenderer.invoke("bots:templates:refreshPreview", LOCAL_BOT_HOST_ID, id),
    releasePreview: (id) => ipcRenderer.invoke("bots:templates:releasePreview", LOCAL_BOT_HOST_ID, id),
    pending: () => ipcRenderer.invoke("bots:templates:pending", LOCAL_BOT_HOST_ID),
    discard: (id) => ipcRenderer.invoke("bots:templates:discard", LOCAL_BOT_HOST_ID, id),
    install: (id, connections, changes) => ipcRenderer.invoke("bots:templates:install", LOCAL_BOT_HOST_ID, id, connections, changes),
    list: () => ipcRenderer.invoke("bots:templates:list", LOCAL_BOT_HOST_ID),
    download: (item) => ipcRenderer.invoke("bots:templates:download", LOCAL_BOT_HOST_ID, item),
    publish: (input, update) => ipcRenderer.invoke("bots:templates:publish", LOCAL_BOT_HOST_ID, input, update),
    remove: (item) => ipcRenderer.invoke("bots:templates:remove", LOCAL_BOT_HOST_ID, item),
  },
  features: {
    targets: (feature) => ipcRenderer.invoke("bots:feature:targets", LOCAL_BOT_HOST_ID, feature),
    projectPage: (botId, group, input) =>
      ipcRenderer.invoke("bots:feature:project-page", LOCAL_BOT_HOST_ID, botId, group, input),
    projects: (botId, groupId, forGroupSetup, summaryIds) =>
      ipcRenderer.invoke("bots:feature:projects", LOCAL_BOT_HOST_ID, botId, groupId, forGroupSetup, summaryIds),
    catalog: (botId, projectId, groupId) =>
      ipcRenderer.invoke("bots:feature:catalog", LOCAL_BOT_HOST_ID, botId, projectId, groupId),
    follow: (botId, projectId, slug, groupId) =>
      ipcRenderer.invoke("bots:feature:follow", LOCAL_BOT_HOST_ID, botId, projectId, slug, groupId),
    page: (botId, groupId, input) => ipcRenderer.invoke("bots:feature:page", LOCAL_BOT_HOST_ID, botId, groupId, input),
    list: (botId, groupId) =>
      ipcRenderer.invoke("bots:feature:list", LOCAL_BOT_HOST_ID, botId, groupId),
    lifecycle: (botId, id, action, version, groupId) =>
      ipcRenderer.invoke(
        "bots:feature:lifecycle",
        LOCAL_BOT_HOST_ID,
        botId,
        id,
        action,
        version,
        groupId
      ),
    detail: (botId, id, groupId) =>
      ipcRenderer.invoke("bots:feature:detail", LOCAL_BOT_HOST_ID, botId, id, groupId),
    link: (botId, id, threadId, groupId) =>
      ipcRenderer.invoke("bots:feature:link", LOCAL_BOT_HOST_ID, botId, id, threadId, groupId)
  },
  changeThreadProject: (botId,version,projectIds,threadId) => ipcRenderer.invoke("bots:thread:project", LOCAL_BOT_HOST_ID,botId,version,projectIds,threadId),
  hostId: LOCAL_BOT_HOST_ID,
  conversations: {
    onTransition(listener) {
      const receive = (_event: IpcRendererEvent, request: BotConversationTransitionRequest) =>
        listener(request)
      const listen = (listening: boolean) => {
        void ipcRenderer
          .invoke("bots:conversation:listen", LOCAL_BOT_HOST_ID, listening)
          .catch((error) => console.warn("[Bots] Conversation transition subscription failed:", error))
      }
      ipcRenderer.on("bots:conversation:transition", receive)
      listen(true)
      return () => {
        ipcRenderer.removeListener("bots:conversation:transition", receive)
        listen(false)
      }
    },
    onTransitionDismissed(listener) {
      const receive = (_event: IpcRendererEvent, id: string) => listener(id)
      ipcRenderer.on("bots:conversation:transition-dismissed", receive)
      return () => ipcRenderer.removeListener("bots:conversation:transition-dismissed", receive)
    },
    finishTransition: (id, error) =>
      ipcRenderer.invoke("bots:conversation:finish-transition", LOCAL_BOT_HOST_ID, id, error),
    owners: (threadIds) => ipcRenderer.invoke("bots:conversation:owners", LOCAL_BOT_HOST_ID, threadIds),
    revalidateDraftReply: (conversation, reply) =>
      ipcRenderer.invoke("bots:conversation:revalidate-draft-reply", LOCAL_BOT_HOST_ID, conversation, reply),
    resolveHistory: (botId, source) => ipcRenderer.invoke("bots:conversation:resolve-history", LOCAL_BOT_HOST_ID, botId, source),
    resolve: (threadId) =>
      ipcRenderer.invoke("bots:conversation:resolve", LOCAL_BOT_HOST_ID, threadId),
    link: (input) => ipcRenderer.invoke("bots:conversation:link", LOCAL_BOT_HOST_ID, input),
    expose: (botId, workId) =>
      ipcRenderer.invoke("bots:conversation:expose", LOCAL_BOT_HOST_ID, botId, workId),
    unlinkHasOpenPages: (botId, workId) =>
      ipcRenderer.invoke("bots:conversation:unlink-has-open-pages", LOCAL_BOT_HOST_ID, botId, workId),
    unlink: (botId, workId, version) =>
      ipcRenderer.invoke("bots:conversation:unlink", LOCAL_BOT_HOST_ID, botId, workId, version)
  },
  im: {
    fileStatuses: (botId, threadId, callId) => ipcRenderer.invoke("bots:im:file-statuses", LOCAL_BOT_HOST_ID, botId, threadId, callId),
    retryFile: (botId, id, bindingId) => ipcRenderer.invoke("bots:im:file-retry", LOCAL_BOT_HOST_ID, botId, id, bindingId),
    retryGroupText: (botId, bindingId, id) => ipcRenderer.invoke("bots:im:group-text-retry", LOCAL_BOT_HOST_ID, botId, bindingId, id),
    exportDeliveredFile: (botId, bindingId, receiptId, snapshot) =>
      ipcRenderer.invoke("bots:files:export-im-delivery", LOCAL_BOT_HOST_ID, botId, bindingId, receiptId, snapshot),
    exportFile: (botId, id, fileId, workId, suggestedName) =>
      ipcRenderer.invoke("bots:files:export-im", LOCAL_BOT_HOST_ID, botId, id, fileId, workId, suggestedName),
    attachFiles: (botId, id, count, chars) =>
      ipcRenderer.invoke("bots:im:attach-files", LOCAL_BOT_HOST_ID, botId, id, count, chars),
    messageReply: (botId, id, messageId) =>
      ipcRenderer.invoke("bots:im:message-reply", LOCAL_BOT_HOST_ID, botId, id, messageId),
    sendConversation: (botId, id, requestId, text, intent, inputFileIds, reference, quote) =>
      ipcRenderer.invoke("bots:im:conversation-send", LOCAL_BOT_HOST_ID, botId, id, requestId, text, intent, inputFileIds,
        ...(quote ? [reference, quote] : reference ? [reference] : [])),
    setPublicationMode: (botId, id, mode) => ipcRenderer.invoke("bots:im:publication-mode", LOCAL_BOT_HOST_ID, botId, id, mode),
    dismissPublicationUpgrade: (botId, id) => ipcRenderer.invoke("bots:im:publication-seen", LOCAL_BOT_HOST_ID, botId, id),
    questionGroupShare: (taskId, requestId, send) =>
      ipcRenderer.invoke("bots:im:question-group-share", LOCAL_BOT_HOST_ID, taskId, requestId, send),
    stageDetails: (botId, source) => ipcRenderer.invoke("bots:im:stage-details", LOCAL_BOT_HOST_ID, botId, source),
    shareStage: (botId, source, bindingId, version, fingerprint) =>
      ipcRenderer.invoke("bots:im:share-stage", LOCAL_BOT_HOST_ID, botId, source, bindingId, version, fingerprint),
    shareDetails: (botId, workId, messageId) => ipcRenderer.invoke("bots:im:share-details", LOCAL_BOT_HOST_ID, botId, workId, messageId),
    shareWorkResult: (botId, workId, messageId, bindingId, indexes, expectedVersion) =>
      ipcRenderer.invoke("bots:im:share-result", LOCAL_BOT_HOST_ID, botId, workId, messageId, bindingId, indexes, expectedVersion),
    stopConversation: (botId, id) => ipcRenderer.invoke("bots:im:conversation-stop", LOCAL_BOT_HOST_ID, botId, id),
    conversationWorks: (botId, id, cursor, query) =>
      ipcRenderer.invoke("bots:im:conversation-works", LOCAL_BOT_HOST_ID, botId, id, cursor, query),
    conversationHistory: (botId, id, before) =>
      ipcRenderer.invoke("bots:im:conversation-history", LOCAL_BOT_HOST_ID, botId, id, before),
    history: (botId, id, before) =>
      ipcRenderer.invoke("bots:im:history", LOCAL_BOT_HOST_ID, botId, id, before),
    status: () => ipcRenderer.invoke("bots:im:status", LOCAL_BOT_HOST_ID),
    conversationBinding: (botId, id, receiptId) =>
      ipcRenderer.invoke("bots:im:conversation-binding", LOCAL_BOT_HOST_ID, botId, id, receiptId),
    list: (botId, before) => ipcRenderer.invoke("bots:im:list", LOCAL_BOT_HOST_ID, botId, before),
    replacementTargets: (kind) =>
      ipcRenderer.invoke("bots:im:replacement-targets", LOCAL_BOT_HOST_ID, kind),
    create: (botId, kind, operationId, replace, selection, conversationId) =>
      ipcRenderer.invoke("bots:im:create", LOCAL_BOT_HOST_ID, botId, kind, operationId, replace, selection, conversationId),
    remove: (botId, bindingId) =>
      ipcRenderer.invoke("bots:im:remove", LOCAL_BOT_HOST_ID, botId, bindingId),
    revoke: (botId, bindingId, version, conversationId) =>
      ipcRenderer.invoke("bots:im:revoke", LOCAL_BOT_HOST_ID, botId, bindingId, version, conversationId)
  },
  works: {
    activityPage: (botId, groupId, cursor) =>
      ipcRenderer.invoke("bots:work:activity-page", LOCAL_BOT_HOST_ID, botId, groupId, cursor),
    recentForGroupImport: (botId) => ipcRenderer.invoke("bots:work:recent-for-group-import", LOCAL_BOT_HOST_ID, botId),
    pendingQuestions: (botId, groupId, workId) => ipcRenderer.invoke("bots:work:pending-questions", LOCAL_BOT_HOST_ID, botId, groupId, workId),
    answerQuestion: (botId, taskId, response, groupId) =>
      ipcRenderer.invoke("bots:work:answer-question", LOCAL_BOT_HOST_ID, botId, taskId, response, groupId),
    control: (input) => ipcRenderer.invoke("bots:work:control", LOCAL_BOT_HOST_ID, input),
    controlPending: (botId, workId, taskId) => ipcRenderer.invoke("bots:work:control-pending", LOCAL_BOT_HOST_ID, botId, workId, taskId),
    associations: (botId) => ipcRenderer.invoke("bots:work:associations", LOCAL_BOT_HOST_ID, botId),
    resolveSource: (botId, source) =>
      ipcRenderer.invoke("bots:work:source", LOCAL_BOT_HOST_ID, botId, source),
    markAllRead: (botId, version) =>
      ipcRenderer.invoke("bots:work:mark-all-read", LOCAL_BOT_HOST_ID, botId, version),
    summaries: (botId, workIds, allowMissing) =>
      ipcRenderer.invoke("bots:work:summaries", LOCAL_BOT_HOST_ID, botId, workIds, allowMissing),
    list: (botId, cursor, query) =>
      ipcRenderer.invoke("bots:work:list", LOCAL_BOT_HOST_ID, botId, cursor, query),
    get: (botId, workId) => ipcRenderer.invoke("bots:work:get", LOCAL_BOT_HOST_ID, botId, workId),
    validateSkillWorkspace: (botId, target) =>
      ipcRenderer.invoke("bots:work:validate-skill-workspace", LOCAL_BOT_HOST_ID, botId, target),
    create: (input) => ipcRenderer.invoke("bots:work:create", LOCAL_BOT_HOST_ID, input),
    stop: (botId, workId) => ipcRenderer.invoke("bots:work:stop", LOCAL_BOT_HOST_ID, botId, workId),
    lifecycle: (input) => ipcRenderer.invoke("bots:work:lifecycle", LOCAL_BOT_HOST_ID, input)
  },
  filePreview: {
    readFilePreview: (request) => ipcRenderer.invoke("workspace:filePreviewRead", request),
    openMediaPreview: (request) => ipcRenderer.invoke("workspace:filePreviewOpenMedia", request),
    cancelFilePreview: (request) => ipcRenderer.invoke("workspace:filePreviewCancel", request),
    releaseFilePreview: (request) => ipcRenderer.invoke("workspace:filePreviewRelease", request)
  },
  listFiles: (botId, cursor, groupId, workId) =>
    ipcRenderer.invoke("bots:files:list", LOCAL_BOT_HOST_ID, botId, cursor, groupId, workId),
  listGroupFiles: (groupId, cursor) =>
    ipcRenderer.invoke("bots:files:list-group", LOCAL_BOT_HOST_ID, groupId, cursor),
  cancelFileList: (cursor) => ipcRenderer.invoke("bots:files:cancel", LOCAL_BOT_HOST_ID, cursor),
  importFiles: (botId, groupId, maxFiles, workId) =>
    ipcRenderer.invoke("bots:files:import", LOCAL_BOT_HOST_ID, botId, groupId, maxFiles, workId),
  attachFiles: (botId, maxFiles, maxChars, groupId, workId) =>
    ipcRenderer.invoke(
      "bots:files:attach",
      LOCAL_BOT_HOST_ID,
      botId,
      maxFiles,
      maxChars,
      groupId,
      workId
    ),
  attachFileBytes: (botId, files, maxChars, groupId, workId) =>
    ipcRenderer.invoke(
      "bots:files:attach-bytes",
      LOCAL_BOT_HOST_ID,
      botId,
      files,
      maxChars,
      groupId,
      workId
    ),
  readGroupMessageImages: (groupId, messageId) =>
    ipcRenderer.invoke("bots:files:read-group-message-images", LOCAL_BOT_HOST_ID, groupId, messageId),
  readAttachmentImages: (botId, inputId, groupId, workId, messageId) =>
    ipcRenderer.invoke("bots:files:read-attachment-images", LOCAL_BOT_HOST_ID, botId, inputId, groupId, workId, messageId),
  attachWorkspaceFile: (botId, threadId, fileId, maxChars, workId) =>
    ipcRenderer.invoke("bots:files:attach-workspace", LOCAL_BOT_HOST_ID, botId, threadId, fileId, maxChars, workId),
  exportFile: (botId, fileId, groupId, workId, suggestedName) =>
    ipcRenderer.invoke("bots:files:export", LOCAL_BOT_HOST_ID, botId, fileId, groupId, workId, suggestedName),
  authorizeDeliveredFile: (source) =>
    ipcRenderer.invoke("bots:files:authorize-delivery", LOCAL_BOT_HOST_ID, source),
  exportDeliveredFile: (source) =>
    ipcRenderer.invoke("bots:files:export-delivery", LOCAL_BOT_HOST_ID, source),
  exportGroupFile: (groupId, fileId, suggestedName) =>
    ipcRenderer.invoke("bots:files:export-group", LOCAL_BOT_HOST_ID, groupId, fileId, suggestedName),
  groupFileWorkspace: (groupId) =>
    ipcRenderer.invoke("bots:files:group-workspace", LOCAL_BOT_HOST_ID, groupId),
  shareFile: (botId, fileId, targetBotId, groupId, workId) =>
    ipcRenderer.invoke(
      "bots:files:share",
      LOCAL_BOT_HOST_ID,
      botId,
      fileId,
      targetBotId,
      groupId,
      workId
    ),
  browserPreview: (botId, pageId, mode) =>
    ipcRenderer.invoke("bots:browser:preview", LOCAL_BOT_HOST_ID, botId, pageId, mode),
  takeOverBrowser: (botId, pageId) =>
    ipcRenderer.invoke("bots:browser:takeover", LOCAL_BOT_HOST_ID, botId, pageId),
  giveBackBrowser: (botId, expectedGeneration, outcome) =>
    outcome === undefined
      ? ipcRenderer.invoke("bots:browser:give-back", LOCAL_BOT_HOST_ID, botId, expectedGeneration)
      : ipcRenderer.invoke(
          "bots:browser:give-back",
          LOCAL_BOT_HOST_ID,
          botId,
          expectedGeneration,
          outcome
        ),
  navigateBrowser: (botId, pageId, url) =>
    ipcRenderer.invoke("bots:browser:navigate", LOCAL_BOT_HOST_ID, botId, pageId, url),
  operateBrowser: (botId, action, expectedGeneration) =>
    ipcRenderer.invoke(
      "bots:browser:operate",
      LOCAL_BOT_HOST_ID,
      botId,
      action,
      expectedGeneration
    ),
  saveGroup: (input, existing) =>
    ipcRenderer.invoke("bots:group:save", LOCAL_BOT_HOST_ID, input, existing),
  removeGroup: (id, version) =>
    ipcRenderer.invoke("bots:group:remove", LOCAL_BOT_HOST_ID, id, version),
  groupMessages: (id, cursor) =>
    ipcRenderer.invoke("bots:group:messages", LOCAL_BOT_HOST_ID, id, cursor),
  sendGroup: (input) => ipcRenderer.invoke("bots:group:send", LOCAL_BOT_HOST_ID, input),
  open: (id, workId) => ipcRenderer.invoke("bots:open", LOCAL_BOT_HOST_ID, id, workId),
  listMemory: (id, groupId) =>
    ipcRenderer.invoke("bots:memory:list", LOCAL_BOT_HOST_ID, id, groupId),
  writeMemory: (id, input) => ipcRenderer.invoke("bots:memory:write", LOCAL_BOT_HOST_ID, id, input),
  removeMemory: (botId, id, version) =>
    ipcRenderer.invoke("bots:memory:remove", LOCAL_BOT_HOST_ID, botId, id, version),
  shareMemory: (botId, id, version, targetBotId) =>
    ipcRenderer.invoke("bots:memory:share", LOCAL_BOT_HOST_ID, botId, id, version, targetBotId),
  saveSchedule: (botId, input, existing, desktopWork) =>
    ipcRenderer.invoke(
      "bots:schedule:save", LOCAL_BOT_HOST_ID, botId, input, existing,
      ...(desktopWork ? [desktopWork] : [])
    ),
  removeSchedule: (id, version) =>
    ipcRenderer.invoke("bots:schedule:remove", LOCAL_BOT_HOST_ID, id, version),
  snapshot: () => ipcRenderer.invoke("bots:snapshot", LOCAL_BOT_HOST_ID),
  workspaceCatalog: () => ipcRenderer.invoke("bots:workspace-catalog", LOCAL_BOT_HOST_ID),
  hasUnread: () => ipcRenderer.invoke("bots:has-unread", LOCAL_BOT_HOST_ID),
  exchange: (botId, taskId, groupId, workId, imConversationId) =>
    ipcRenderer.invoke("bots:exchange", LOCAL_BOT_HOST_ID, botId, taskId, groupId, workId, imConversationId),
  messageOrigins: (botId, ids, groupId, workId, imConversationId) =>
    ipcRenderer.invoke("bots:message-origins", LOCAL_BOT_HOST_ID, botId, ids, groupId, workId,
      ...(imConversationId ? [imConversationId] : [])),
  messageReply: (botId, messageId, workId) =>
    ipcRenderer.invoke("bots:message-reply", LOCAL_BOT_HOST_ID, botId, messageId, workId),
  messageReactions: (target, messageIds) =>
    ipcRenderer.invoke("bots:message-reactions", LOCAL_BOT_HOST_ID, target, messageIds),
  setMessageReaction: (target, messageId, emoji, present) =>
    ipcRenderer.invoke(
      "bots:set-message-reaction",
      LOCAL_BOT_HOST_ID,
      target,
      messageId,
      emoji,
      present
    ),
  requestReceipts: (botId, checks, workId) =>
    ipcRenderer.invoke("bots:request-receipts", LOCAL_BOT_HOST_ID, botId, checks, workId),
  cancelQueuedImageInput: (botId, check, workId) =>
    ipcRenderer.invoke("bots:cancel-queued-image-input", LOCAL_BOT_HOST_ID, botId, check, workId),
  exchangeHistory: (botId, taskId, groupId, before, workId, imConversationId) =>
    ipcRenderer.invoke(
      "bots:exchange-history",
      LOCAL_BOT_HOST_ID,
      botId,
      taskId,
      groupId,
      before,
      workId,
      imConversationId
    ),
  markUnread: (kind, id) => ipcRenderer.invoke("bots:mark-unread", LOCAL_BOT_HOST_ID, kind, id),
  markRead: (kind, id, version) =>
    ipcRenderer.invoke("bots:mark-read", LOCAL_BOT_HOST_ID, kind, id, version),
  create: (input) => ipcRenderer.invoke("bots:create", LOCAL_BOT_HOST_ID, input),
  update: (input) => ipcRenderer.invoke("bots:update", LOCAL_BOT_HOST_ID, input),
  remove: (id, version) => ipcRenderer.invoke("bots:remove", LOCAL_BOT_HOST_ID, id, version),
  send: (input) => ipcRenderer.invoke("bots:send", LOCAL_BOT_HOST_ID, input),
  stopConversation: (botId, groupId, workId, scope) =>
    ipcRenderer.invoke("bots:stop-conversation", LOCAL_BOT_HOST_ID, botId, groupId, workId, scope),
  stopGroup: (groupId) => ipcRenderer.invoke("bots:stop-group", LOCAL_BOT_HOST_ID, groupId),
  cancel: (taskId) => ipcRenderer.invoke("bots:cancel", LOCAL_BOT_HOST_ID, taskId),
  subscribe(listener) {
    const receive = (_event: IpcRendererEvent, payload: BotChangeEvent) => listener(payload)
    ipcRenderer.on("bots:changed", receive)
    return () => ipcRenderer.removeListener("bots:changed", receive)
  }
}
