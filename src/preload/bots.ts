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
  projectConfig: {
    get: (id) => ipcRenderer.invoke("bots:projectConfig:get", LOCAL_BOT_HOST_ID, id),
    list: () => ipcRenderer.invoke("bots:projectConfig:list", LOCAL_BOT_HOST_ID),
    set: (id, botId) => ipcRenderer.invoke("bots:projectConfig:set", LOCAL_BOT_HOST_ID, id, botId),
    clear: (id) => ipcRenderer.invoke("bots:projectConfig:clear", LOCAL_BOT_HOST_ID, id),
    ensureMainThread: (id) => ipcRenderer.invoke("bots:projectConfig:ensureMainThread", LOCAL_BOT_HOST_ID, id),
    setSpaceImDmSync: (id, enabled) => ipcRenderer.invoke("bots:projectConfig:setSpaceImDmSync", LOCAL_BOT_HOST_ID, id, enabled),
    unbindSpaceImChannel: (id, kind) => ipcRenderer.invoke("bots:projectConfig:unbindSpaceImChannel", LOCAL_BOT_HOST_ID, id, kind)
  },
  board: {
    correctStatus: input => ipcRenderer.invoke("bots:board:correctStatus", LOCAL_BOT_HOST_ID, input),
    markRead: (id, through) => ipcRenderer.invoke("bots:board:markRead", LOCAL_BOT_HOST_ID, id, through),
    timeline: (id, beforeId) => ipcRenderer.invoke("bots:board:timeline", LOCAL_BOT_HOST_ID, id, beforeId),
    getFeatureDetail: (workId) => ipcRenderer.invoke("bots:board:features:detail", LOCAL_BOT_HOST_ID, workId),
    sidebar: (ids) => ipcRenderer.invoke("bots:board:sidebar", LOCAL_BOT_HOST_ID, ids),
    hasAttention: () => ipcRenderer.invoke("bots:board:hasAttention", LOCAL_BOT_HOST_ID),
    projectActiveCount: id => ipcRenderer.invoke("bots:board:projectActiveCount", LOCAL_BOT_HOST_ID, id),
    bots: () => ipcRenderer.invoke("bots:board:bots", LOCAL_BOT_HOST_ID),
    query: (input) => ipcRenderer.invoke("bots:board:query", LOCAL_BOT_HOST_ID, input),
    get: (id) => ipcRenderer.invoke("bots:board:get", LOCAL_BOT_HOST_ID, id),
    listWakeups: (workId) => ipcRenderer.invoke("bots:board:wakeups:list", LOCAL_BOT_HOST_ID, workId),
    saveWakeup: (input) => ipcRenderer.invoke("bots:board:wakeups:save", LOCAL_BOT_HOST_ID, input),
    deleteWakeup: (input) => ipcRenderer.invoke("bots:board:wakeups:delete", LOCAL_BOT_HOST_ID, input),
    checkNow: (input) => ipcRenderer.invoke("bots:board:checkNow", LOCAL_BOT_HOST_ID, input),
    pendingQuestion: (workId) => ipcRenderer.invoke("bots:board:pendingQuestion", LOCAL_BOT_HOST_ID, workId),
    answerQuestion: (workId, taskId, response) =>
      ipcRenderer.invoke("bots:board:answerQuestion", LOCAL_BOT_HOST_ID, workId, taskId, response),
    pendingApproval: (workId) => ipcRenderer.invoke("bots:board:pendingApproval", LOCAL_BOT_HOST_ID, workId),
    decideApproval: (workId, requestId, decision) =>
      ipcRenderer.invoke("bots:board:decideApproval", LOCAL_BOT_HOST_ID, workId, requestId, decision),
    createDraft: (input) => ipcRenderer.invoke("bots:board:createDraft", LOCAL_BOT_HOST_ID, input),
    start: (input) => ipcRenderer.invoke("bots:board:start", LOCAL_BOT_HOST_ID, input),
    comment: (input) => ipcRenderer.invoke("bots:board:comment", LOCAL_BOT_HOST_ID, input),
    controlFeature: (input) => ipcRenderer.invoke("bots:board:controlFeature", LOCAL_BOT_HOST_ID, input),
    updateMeta: (input) => ipcRenderer.invoke("bots:board:updateMeta", LOCAL_BOT_HOST_ID, input),
    complete: (input) => ipcRenderer.invoke("bots:board:complete", LOCAL_BOT_HOST_ID, input),
    batchComplete: (input) => ipcRenderer.invoke("bots:board:batchComplete", LOCAL_BOT_HOST_ID, input),
    acceptReview: (input) => ipcRenderer.invoke("bots:board:acceptReview", LOCAL_BOT_HOST_ID, input),
    rejectReview: (input) => ipcRenderer.invoke("bots:board:rejectReview", LOCAL_BOT_HOST_ID, input),
    cancel: (input) => ipcRenderer.invoke("bots:board:cancel", LOCAL_BOT_HOST_ID, input),
    reopen: (input) => ipcRenderer.invoke("bots:board:reopen", LOCAL_BOT_HOST_ID, input),
    delete: (input) => ipcRenderer.invoke("bots:board:delete", LOCAL_BOT_HOST_ID, input)
  },
  features: {
    projects: (botId, groupId, forGroupSetup, summaryIds) =>
      ipcRenderer.invoke("bots:feature:projects", LOCAL_BOT_HOST_ID, botId, groupId, forGroupSetup, summaryIds)
  },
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
    getNotificationSettings: () => ipcRenderer.invoke("bots:im:notifications", LOCAL_BOT_HOST_ID),
    movePersonal: (current, group, projectId) =>
      ipcRenderer.invoke("bots:im:move-personal", LOCAL_BOT_HOST_ID, current, group, projectId),
    personalSync: (botId, externalId, version, mode) =>
      ipcRenderer.invoke("bots:im:personal-sync", LOCAL_BOT_HOST_ID, botId, externalId, version, mode),
    setNotification: (kind, channel, enabled) =>
      ipcRenderer.invoke("bots:im:set-notification", LOCAL_BOT_HOST_ID, kind, channel, enabled),
    searchGroupMembers: (bindingId, keyword, offset, businessRole) =>
      ipcRenderer.invoke("bots:im:group-members", LOCAL_BOT_HOST_ID, bindingId, keyword, offset, businessRole),
    setMemberRoles: (bindingId, version, ref, roles) =>
      ipcRenderer.invoke("bots:im:member-roles", LOCAL_BOT_HOST_ID, bindingId, version, ref, roles),
    groupSpeakers: (bindingId, version, ids) =>
      ipcRenderer.invoke("bots:im:group-speakers", LOCAL_BOT_HOST_ID, bindingId, version, ids),
    listGroupFiles: (scope, cursor) => ipcRenderer.invoke("bots:im:files:list", LOCAL_BOT_HOST_ID, scope, cursor),
    importGroupFiles: (scope) => ipcRenderer.invoke("bots:im:files:import", LOCAL_BOT_HOST_ID, scope),
    previewGroupFile: (scope, fileId) => ipcRenderer.invoke("bots:im:files:preview", LOCAL_BOT_HOST_ID, scope, fileId),
    exportGroupFile: (scope, fileId) => ipcRenderer.invoke("bots:im:files:export", LOCAL_BOT_HOST_ID, scope, fileId),
    sendGroupFile: (scope, source) => ipcRenderer.invoke("bots:im:files:send", LOCAL_BOT_HOST_ID, scope, source),
    groupFileStatuses: (scope, files, callId) => ipcRenderer.invoke("bots:im:files:statuses", LOCAL_BOT_HOST_ID, scope, files, callId),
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
    sendConversation: (botId, id, requestId, text, intent, inputFileIds, reference, quote, mentionMemberRefs, mentionLabels) =>
      ipcRenderer.invoke("bots:im:conversation-send", LOCAL_BOT_HOST_ID, botId, id, requestId, text, intent, inputFileIds,
        ...(mentionMemberRefs ? [reference, quote, mentionMemberRefs, mentionLabels] : quote ? [reference, quote] : reference ? [reference] : [])),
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
    createGroup: input => ipcRenderer.invoke("bots:im:create-group", LOCAL_BOT_HOST_ID, input),
    conversationBinding: (botId, id, receiptId) =>
      ipcRenderer.invoke("bots:im:conversation-binding", LOCAL_BOT_HOST_ID, botId, id, receiptId),
    list: (botId, before) => ipcRenderer.invoke("bots:im:list", LOCAL_BOT_HOST_ID, botId, before),
    replacementTargets: (kind) =>
      ipcRenderer.invoke("bots:im:replacement-targets", LOCAL_BOT_HOST_ID, kind),
    create: (botId, kind, operationId, replace, selection, conversationId, dmGroup) =>
      ipcRenderer.invoke("bots:im:create", LOCAL_BOT_HOST_ID, botId, kind, operationId, replace, selection, conversationId, dmGroup),
    remove: (botId, bindingId) =>
      ipcRenderer.invoke("bots:im:remove", LOCAL_BOT_HOST_ID, botId, bindingId),
    revoke: (botId, bindingId, version, conversationId) =>
      ipcRenderer.invoke("bots:im:revoke", LOCAL_BOT_HOST_ID, botId, bindingId, version, conversationId)
  },
  works: {
    eligibleForGroupImport: (botId, ids) => ipcRenderer.invoke("bots:work:eligible-for-group-import", LOCAL_BOT_HOST_ID, botId, ids),
    activityPage: (botId, groupId, cursor, projectMainThreadId) =>
      ipcRenderer.invoke("bots:work:activity-page", LOCAL_BOT_HOST_ID, botId, groupId, cursor, ...(projectMainThreadId ? [projectMainThreadId] : [])),
    recentForGroupImport: (botId) => ipcRenderer.invoke("bots:work:recent-for-group-import", LOCAL_BOT_HOST_ID, botId),
    pendingQuestions: (botId, groupId, workId) => ipcRenderer.invoke("bots:work:pending-questions", LOCAL_BOT_HOST_ID, botId, groupId, workId),
    answerQuestion: (botId, taskId, response, groupId) =>
      ipcRenderer.invoke("bots:work:answer-question", LOCAL_BOT_HOST_ID, botId, taskId, response, groupId),
    control: (input) => ipcRenderer.invoke("bots:work:control", LOCAL_BOT_HOST_ID, input),
    controlPending: (botId, workId, taskId) => ipcRenderer.invoke("bots:work:control-pending", LOCAL_BOT_HOST_ID, botId, workId, taskId),
    associations: (botId) => ipcRenderer.invoke("bots:work:associations", LOCAL_BOT_HOST_ID, botId),
    resolveSource: (botId, source, projectMainThreadId) =>
      ipcRenderer.invoke("bots:work:source", LOCAL_BOT_HOST_ID, botId, source, projectMainThreadId),
    markAllRead: (botId, version) =>
      ipcRenderer.invoke("bots:work:mark-all-read", LOCAL_BOT_HOST_ID, botId, version),
    summaries: (botId, workIds, allowMissing, projectMainThreadId) =>
      ipcRenderer.invoke("bots:work:summaries", LOCAL_BOT_HOST_ID, botId, workIds, allowMissing, ...(projectMainThreadId ? [projectMainThreadId] : [])),
    list: (botId, cursor, query, projectMainThreadId) =>
      ipcRenderer.invoke("bots:work:list", LOCAL_BOT_HOST_ID, botId, cursor, query, ...(projectMainThreadId ? [projectMainThreadId] : [])),
    get: (botId, workId, projectMainThreadId) =>
      ipcRenderer.invoke("bots:work:get", LOCAL_BOT_HOST_ID, botId, workId, ...(projectMainThreadId ? [projectMainThreadId] : [])),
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
  listFiles: (botId, cursor, groupId, workId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:files:list", LOCAL_BOT_HOST_ID, botId, cursor, groupId, workId, projectMainThreadId),
  listGroupFiles: (groupId, cursor) =>
    ipcRenderer.invoke("bots:files:list-group", LOCAL_BOT_HOST_ID, groupId, cursor),
  cancelFileList: (cursor) => ipcRenderer.invoke("bots:files:cancel", LOCAL_BOT_HOST_ID, cursor),
  importFiles: (botId, groupId, maxFiles, workId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:files:import", LOCAL_BOT_HOST_ID, botId, groupId, maxFiles, workId, projectMainThreadId),
  attachFiles: (botId, maxFiles, maxChars, groupId, workId, projectMainThreadId) =>
    ipcRenderer.invoke(
      "bots:files:attach",
      LOCAL_BOT_HOST_ID,
      botId,
      maxFiles,
      maxChars,
      groupId,
      workId,
      projectMainThreadId
    ),
  attachFileBytes: (botId, files, maxChars, groupId, workId, projectMainThreadId) =>
    ipcRenderer.invoke(
      "bots:files:attach-bytes",
      LOCAL_BOT_HOST_ID,
      botId,
      files,
      maxChars,
      groupId,
      workId,
      projectMainThreadId
    ),
  previewDocument: (scope, query) => ipcRenderer.invoke("bots:files:preview-document", LOCAL_BOT_HOST_ID, scope, query),
  previewFigures: (scope, query) => ipcRenderer.invoke("bots:files:preview-figures", LOCAL_BOT_HOST_ID, scope, query),
  readGroupMessageImages: (groupId, messageId) =>
    ipcRenderer.invoke("bots:files:read-group-message-images", LOCAL_BOT_HOST_ID, groupId, messageId),
  readAttachmentImages: (botId, inputId, groupId, workId, messageId) =>
    ipcRenderer.invoke("bots:files:read-attachment-images", LOCAL_BOT_HOST_ID, botId, inputId, groupId, workId, messageId),
  inspectWorkspaceMention: (botId, threadId, fileId, maxChars, workId, existingBytes) =>
    ipcRenderer.invoke("bots:files:attach-workspace", LOCAL_BOT_HOST_ID, botId, threadId, fileId, maxChars, workId, true, existingBytes),
  attachWorkspaceFile: (botId, threadId, fileId, maxChars, workId) =>
    ipcRenderer.invoke("bots:files:attach-workspace", LOCAL_BOT_HOST_ID, botId, threadId, fileId, maxChars, workId),
  exportFile: (botId, fileId, groupId, workId, suggestedName, projectMainThreadId) =>
    ipcRenderer.invoke("bots:files:export", LOCAL_BOT_HOST_ID, botId, fileId, groupId, workId, suggestedName, projectMainThreadId),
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
  preflightAttachments: (input) => ipcRenderer.invoke("bots:attachments:preflight", LOCAL_BOT_HOST_ID, input),
  queryGroupAttachmentSubmission: (groupId, requestId) =>
    ipcRenderer.invoke("bots:attachments:group-receipt", LOCAL_BOT_HOST_ID, groupId, requestId),
  retryGroupAttachment: (groupId, messageId, botId, attempt) =>
    ipcRenderer.invoke("bots:attachments:retry", LOCAL_BOT_HOST_ID, groupId, messageId, botId, attempt),
  open: (id, workId) => ipcRenderer.invoke("bots:open", LOCAL_BOT_HOST_ID, id, workId),
  listMemory: (id, groupId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:memory:list", LOCAL_BOT_HOST_ID, id, groupId,
      ...(projectMainThreadId !== undefined ? [projectMainThreadId] : [])),
  writeMemory: (id, input, projectMainThreadId) => ipcRenderer.invoke("bots:memory:write", LOCAL_BOT_HOST_ID, id, input,
      ...(projectMainThreadId !== undefined ? [projectMainThreadId] : [])),
  removeMemory: (botId, id, version, projectMainThreadId) =>
    ipcRenderer.invoke("bots:memory:remove", LOCAL_BOT_HOST_ID, botId, id, version,
      ...(projectMainThreadId !== undefined ? [projectMainThreadId] : [])),
  shareMemory: (botId, id, version, targetBotId) =>
    ipcRenderer.invoke("bots:memory:share", LOCAL_BOT_HOST_ID, botId, id, version, targetBotId),
  saveSchedule: (botId, input, existing, desktopWork) =>
    ipcRenderer.invoke(
      "bots:schedule:save", LOCAL_BOT_HOST_ID, botId, input, existing,
      ...(desktopWork ? [desktopWork] : [])
    ),
  removeSchedule: (id, version, projectMainThreadId) =>
    ipcRenderer.invoke("bots:schedule:remove", LOCAL_BOT_HOST_ID, id, version,
      ...(projectMainThreadId !== undefined ? [projectMainThreadId] : [])),
  snapshot: () => ipcRenderer.invoke("bots:snapshot", LOCAL_BOT_HOST_ID),
  workspaceCatalog: () => ipcRenderer.invoke("bots:workspace-catalog", LOCAL_BOT_HOST_ID),
  hasUnread: () => ipcRenderer.invoke("bots:has-unread", LOCAL_BOT_HOST_ID),
  exchange: (botId, taskId, groupId, workId, imConversationId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:exchange", LOCAL_BOT_HOST_ID, botId, taskId, groupId, workId, imConversationId,
      ...(projectMainThreadId !== undefined ? [projectMainThreadId] : [])),
  messageOrigins: (botId, ids, groupId, workId, imConversationId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:message-origins", LOCAL_BOT_HOST_ID, botId, ids, groupId, workId,
      ...(projectMainThreadId !== undefined ? [imConversationId, projectMainThreadId] : imConversationId ? [imConversationId] : [])),
  messageReply: (botId, messageId, workId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:message-reply", LOCAL_BOT_HOST_ID, botId, messageId, workId,
      ...(projectMainThreadId !== undefined ? [projectMainThreadId] : [])),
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
  requestReceipts: (botId, checks, workId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:request-receipts", LOCAL_BOT_HOST_ID, botId, checks, workId, ...(projectMainThreadId ? [projectMainThreadId] : [])),
  cancelQueuedImageInput: (botId, check, workId, projectMainThreadId) =>
    ipcRenderer.invoke("bots:cancel-queued-image-input", LOCAL_BOT_HOST_ID, botId, check, workId, ...(projectMainThreadId ? [projectMainThreadId] : [])),
  exchangeHistory: (botId, taskId, groupId, before, workId, imConversationId, projectMainThreadId) =>
    ipcRenderer.invoke(
      "bots:exchange-history",
      LOCAL_BOT_HOST_ID,
      botId,
      taskId,
      groupId,
      before,
      workId,
      imConversationId,
      ...(projectMainThreadId !== undefined ? [projectMainThreadId] : [])
    ),
  markUnread: (kind, id) => ipcRenderer.invoke("bots:mark-unread", LOCAL_BOT_HOST_ID, kind, id),
  markRead: (kind, id, version) =>
    ipcRenderer.invoke("bots:mark-read", LOCAL_BOT_HOST_ID, kind, id, version),
  create: (input) => ipcRenderer.invoke("bots:create", LOCAL_BOT_HOST_ID, input),
  update: (input) => ipcRenderer.invoke("bots:update", LOCAL_BOT_HOST_ID, input),
  remove: (id, version) => ipcRenderer.invoke("bots:remove", LOCAL_BOT_HOST_ID, id, version),
  send: (input, projectId, projectMainThreadId) => ipcRenderer.invoke("bots:send", LOCAL_BOT_HOST_ID, input, ...(projectId === undefined ? [] : [projectId, projectMainThreadId])),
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
