import { MAX_CHAT_IMAGE_REFERENCES } from "../../shared/file-attachment"
import type { PreviewPixels, PreviewQuery, SentDocumentQuery } from "../../shared/attachment-preview"
import { BrowserWindow, type IpcMain, type IpcMainInvokeEvent, type WebContents } from "electron"
import path from "node:path"
import { assertChatAttachmentWindow } from "./chat-attachment-window"
import type { ChatImageOwnerRequest, ChatImageStatusRequest, DraftChatImageRequest } from "../../shared/file-attachment"
import { threadIncarnationKey } from "../../shared/thread-incarnation"
import {
  WORKSPACE_FILE_PREVIEW_CANCELLED,
  WORKSPACE_FILE_PREVIEW_MAX_LANE_LENGTH,
  WORKSPACE_FILE_PREVIEW_MAX_TOKEN_LENGTH,
  type WorkspaceFilePreviewCancelRequest,
  type WorkspaceFilePreviewOpenMediaRequest,
  type WorkspaceFilePreviewOpenMediaResult,
  type WorkspaceFilePreviewReadRequest,
  type WorkspaceFilePreviewReadResult,
  type WorkspaceFilePreviewReleaseRequest,
  type WorkspaceFilePreviewSource,
  type ToolFilePreviewGrantRequest,
  type ToolFilePreviewGrantResult
} from "../../shared/workspace-file-preview"
import { listKnowledgeBases } from "../services/knowledge-base-manager"
import { readThreadWorkspacePathInWorker } from "../thread-metadata-hydration/client"
import {
  resolveExternalFileReadGrant,
  revokeExternalFileReadGrantsForOwner
} from "../services/external-file-read-tokens"
import { authorizeTrustedToolFilePreview } from "../services/trusted-tool-file-preview"
import { openStableFileHandle, type StableFileHandle } from "../services/stable-file-handle"
import { getWorkspaceFilePreviewClient } from "../workspace-file-preview/client"
import { workspaceFilePreviewFailure } from "../workspace-file-preview/errors"
import type { WorkspaceFilePreviewWorkerSource } from "../workspace-file-preview/protocol"
import { mediaPreviewUrl, type MediaPreviewEntry } from "../workspace-file-preview/media-registry"
import { workspaceFilePreviewMediaRegistry } from "../workspace-file-preview/media-protocol"

interface ActivePreviewRequest {
  ownerId: number
  lane: string
  requestToken: string
  latestKey: string
}

const activeRequests = new Map<string, ActivePreviewRequest>()
const cleanupOwners = new Set<number>()

function validBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength
}

function validateSource(source: unknown): source is WorkspaceFilePreviewSource {
  if (!source || typeof source !== "object" || Array.isArray(source)) return false
  const record = source as Record<string, unknown>
  const filePath = validBoundedString(record.filePath, 32_768)
  const hasThreadId = Object.prototype.hasOwnProperty.call(record, "threadId")
  const hasExternalGrant = Object.prototype.hasOwnProperty.call(record, "externalGrant")
  const hasKnowledgeBaseId = Object.prototype.hasOwnProperty.call(record, "knowledgeBaseId")
  if ([hasThreadId, hasExternalGrant, hasKnowledgeBaseId].filter(Boolean).length !== 1) return false
  const projectOwner = record.botProjectOwnerId
  if (projectOwner !== undefined && (!hasThreadId || record.botGroupId !== undefined ||
      !validBoundedString(projectOwner, 128) || !/^[a-zA-Z0-9_-]+$/.test(projectOwner))) return false
  if (record.botProjectWork !== undefined) {
    const work = record.botProjectWork as Record<string, unknown>
    if (!projectOwner || !work || typeof work !== "object" || Array.isArray(work) ||
        ![work.workId, work.parentThreadId].every(id => validBoundedString(id, 128) && /^[a-zA-Z0-9_-]+$/.test(id)))
      return false
  }
  if (hasKnowledgeBaseId) {
    return (
      validBoundedString(record.knowledgeBaseId, 512) &&
      filePath &&
      record.workspacePathKind === undefined &&
      record.botGroupId === undefined
    )
  }
  const workspacePathKind = record.workspacePathKind
  const validWorkspacePathKind =
    workspacePathKind === undefined ||
    workspacePathKind === "relative" ||
    workspacePathKind === "absolute" ||
    workspacePathKind === "auto"
  const groupId = record.botGroupId
  return hasThreadId
    ? validBoundedString(record.threadId, 256) &&
        filePath &&
        validWorkspacePathKind &&
        (groupId === undefined ||
          (validBoundedString(groupId, 160) && /^[a-zA-Z0-9_-]+$/.test(groupId)))
    : validBoundedString(record.externalGrant, 256) &&
        filePath &&
        workspacePathKind === undefined &&
        groupId === undefined
}

function validateBaseRequest(
  request: unknown
): request is WorkspaceFilePreviewReadRequest | WorkspaceFilePreviewOpenMediaRequest {
  if (!request || typeof request !== "object" || Array.isArray(request)) return false
  const record = request as Record<string, unknown>
  return (
    validateSource(record.source) &&
    validBoundedString(record.lane, WORKSPACE_FILE_PREVIEW_MAX_LANE_LENGTH) &&
    validBoundedString(record.requestToken, WORKSPACE_FILE_PREVIEW_MAX_TOKEN_LENGTH)
  )
}

function laneMatchesPrefix(lane: string, prefix: string): boolean {
  return lane === prefix || lane.startsWith(`${prefix}:`)
}

function cleanupOwner(ownerId: number): void {
  const client = getWorkspaceFilePreviewClient()
  for (const [key, active] of activeRequests) {
    if (active.ownerId !== ownerId) continue
    activeRequests.delete(key)
    client.cancelLatest(active.latestKey)
  }
  workspaceFilePreviewMediaRegistry.revokeOwner(ownerId)
  revokeExternalFileReadGrantsForOwner(ownerId)
  cleanupOwners.delete(ownerId)
}

function attachOwnerCleanup(sender: WebContents): void {
  if (cleanupOwners.has(sender.id) || sender.isDestroyed()) return
  cleanupOwners.add(sender.id)
  sender.once("destroyed", () => cleanupOwner(sender.id))
}

function beginRequest(
  sender: WebContents,
  lane: string,
  requestToken: string
): ActivePreviewRequest {
  attachOwnerCleanup(sender)
  const latestKey = `${sender.id}:${lane}`
  const previous = activeRequests.get(latestKey)
  if (previous) getWorkspaceFilePreviewClient().cancelLatest(previous.latestKey)
  const active = { ownerId: sender.id, lane, requestToken, latestKey }
  activeRequests.set(latestKey, active)
  return active
}

function isCurrent(active: ActivePreviewRequest): boolean {
  return activeRequests.get(active.latestKey) === active
}

function finishRequest(active: ActivePreviewRequest): void {
  if (isCurrent(active)) activeRequests.delete(active.latestKey)
}

async function prepareWorkerSource(
  source: WorkspaceFilePreviewSource,
  event: IpcMainInvokeEvent
): Promise<{
  source: WorkspaceFilePreviewWorkerSource
  workspacePath?: string
  trustedRootPath: string
  assertCurrent?(): Promise<void>
}> {
  if (source.knowledgeBaseId !== undefined) {
    const item = (await listKnowledgeBases()).knowledgeBases.find(
      (candidate) => candidate.idKey === source.knowledgeBaseId
    )
    if (!item) throw new Error("知识库配置不存在")
    return {
      source: { knowledgeBaseRootPath: item.localPath, filePath: source.filePath },
      trustedRootPath: item.localPath
    }
  }
  if ("externalGrant" in source) {
    const resolved = await resolveExternalFileReadGrant(
      source.externalGrant,
      event.sender.id,
      source.filePath
    )
    if ("error" in resolved) throw new Error(resolved.error)
    return {
      source: {
        externalFullPath: resolved.filePath,
        trustedRootPath: resolved.rootPath
      },
      trustedRootPath: resolved.rootPath
    }
  }
  if (source.botProjectOwnerId) {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !BrowserWindow.fromWebContents(event.sender))
      throw new Error("Access denied: Bot project previews require a local desktop window")
    const { getLocalBotHost } = await import("../bots/local-service")
    const { projectResourceWorkspace } = await import("../bots/project-resource")
    const host = getLocalBotHost()
    const { botProjectWork: target, botProjectOwnerId: botId } = source
    const project = projectResourceWorkspace(host, botId, target?.parentThreadId ?? source.threadId)
    const { workspace } = project
    const validateLive = async () => {
      await project.validateLive()
      if (!target) return
      const work = host.getWork(botId, target.workId, target.parentThreadId)
      host.assertWorkNotDeleting(work)
      if (work.threadId !== source.threadId || work.source || work.workspace?.path !== workspace)
        throw new Error("Access denied: Bot task does not belong to this project workspace")
    }
    await validateLive()
    return { source: { threadId: source.threadId, filePath: source.filePath, workspacePathKind: source.workspacePathKind ?? "relative" },
      workspacePath: workspace, trustedRootPath: workspace, assertCurrent: validateLive }
  }
  const workspacePath = source.botGroupId
    ? (await import("../bots/local-service")).getBotGroupFileWorkspace(source.botGroupId)
    : await readThreadWorkspacePathInWorker(source.threadId)
  if (!workspacePath) throw new Error("No workspace folder linked")
  return {
    source: {
      threadId: source.threadId,
      filePath: source.filePath,
      workspacePathKind: source.workspacePathKind ?? "relative"
    },
    workspacePath,
    trustedRootPath: workspacePath
  }
}

async function prepareBotDeliveryImage(
  event: IpcMainInvokeEvent,
  request: WorkspaceFilePreviewOpenMediaRequest
) {
  const assertDesktop = () => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        !BrowserWindow.fromWebContents(event.sender))
      throw new Error("Access denied: Bot delivery images require a local desktop window")
  }
  assertDesktop()
  const {
    parseBotDeliveredFileSource,
    readDesktopBotDelivery,
    revalidateDesktopBotDelivery,
    verifyDesktopBotDeliveryImage
  } = await import("../bots/delivery-receipt")
  const source = parseBotDeliveredFileSource(request.botDeliveryImage)
  const image = request.source
  if (image.threadId !== source.threadId || image.workspacePathKind !== "absolute" || image.botProjectOwnerId !== undefined ||
      image.botGroupId !== undefined)
    throw new Error("Access denied: Bot delivery image belongs to another source")
  if (!mimeTypeForPath(image.filePath).startsWith("image/"))
    throw new Error("Access denied: Bot delivery dependencies must be images")
  const host = (await import("../bots/local-service")).getLocalBotHost()
  const receipt = readDesktopBotDelivery(host, source)
  const workspace = receipt.markdownWorkspace
  if (!workspace) throw new Error("Access denied: Bot delivery no longer has its original workspace")
  const snapshot = receipt.markdownImageSnapshot(image.filePath)
  if (!snapshot && !receipt.allowMarkdownWorkspaceFallback)
    throw new Error("Access denied: Only images in the original Bot delivery are available")
  return {
    source: snapshot
      ? { externalFullPath: snapshot.path, trustedRootPath: snapshot.root }
      : { threadId: source.threadId, filePath: image.filePath, workspacePathKind: "absolute" as const },
    workspacePath: snapshot ? undefined : workspace,
    trustedRootPath: snapshot?.root ?? workspace,
    verifySnapshot: snapshot
      ? (file: StableFileHandle, assertActive: () => void) => verifyDesktopBotDeliveryImage(file, snapshot, assertActive)
      : undefined,
    assertCurrent: () => {
      assertDesktop()
      const current = revalidateDesktopBotDelivery(host, source, receipt)
      if (current.markdownWorkspace !== workspace || current.resultId !== receipt.resultId ||
          (!snapshot && !current.allowMarkdownWorkspaceFallback))
        throw new Error("Access denied: Bot delivery workspace changed")
      const currentSnapshot = current.markdownImageSnapshot(image.filePath)
      if (currentSnapshot?.path !== snapshot?.path || currentSnapshot?.root !== snapshot?.root ||
          currentSnapshot?.file.size !== snapshot?.file.size)
        throw new Error("Access denied: Bot delivery image changed")
    }
  }
}

function mimeTypeForPath(filePath: string, requestedMimeType?: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  const known: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    ico: "image/x-icon",
    avif: "image/avif",
    pdf: "application/pdf",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    avi: "video/x-msvideo",
    mkv: "video/x-matroska",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    m4a: "audio/mp4",
    flac: "audio/flac"
  }
  if (known[ext]) return known[ext]
  const safeRequestedMimeTypes = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
    "image/x-icon",
    "image/avif",
    "application/pdf",
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/x-msvideo",
    "video/x-matroska",
    "audio/mpeg",
    "audio/wav",
    "audio/ogg",
    "audio/mp4",
    "audio/flac"
  ])
  if (requestedMimeType && safeRequestedMimeTypes.has(requestedMimeType)) {
    return requestedMimeType
  }
  return "application/octet-stream"
}

function inlineMediaPolicy(mimeType: string, size: number): { allowed: boolean; reason?: string } {
  if (mimeType.startsWith("video/") || mimeType.startsWith("audio/")) {
    return { allowed: true }
  }
  if (mimeType === "application/pdf") {
    return size <= 64 * 1024 * 1024
      ? { allowed: true }
      : { allowed: false, reason: "PDF 超过 64 MiB，不在应用内嵌入" }
  }
  if (mimeType.startsWith("image/")) {
    return size <= 32 * 1024 * 1024
      ? { allowed: true }
      : { allowed: false, reason: "图片超过 32 MiB，不在应用内解码" }
  }
  return { allowed: false, reason: "该二进制格式不支持应用内预览" }
}

export function registerWorkspaceFilePreviewHandlers(
  ipcMain: IpcMain,
  getMainWindow: () => BrowserWindow | null = () => null,
  canReadThreadHistory: (event: IpcMainInvokeEvent, threadId: string) => boolean = () => false
): void {
  ipcMain.handle("workspace:attachChatImage", async (event, request) => {
    assertChatAttachmentWindow(event, getMainWindow)
    const { stageWorkspaceChatImage } = await import("../workspace-chat-image")
    return stageWorkspaceChatImage(request, () => { assertChatAttachmentWindow(event, getMainWindow) })
  })
  ipcMain.handle("workspace:inspectMentionAttachment", async (event, request, modelId?: string) => {
    const assertWindow = () => { assertChatAttachmentWindow(event, getMainWindow) }
    assertWindow()
    if (modelId !== undefined && (typeof modelId !== "string" || modelId.length > 512)) throw new Error("无效的模型标识")
    const { stageWorkspaceChatImage } = await import("../workspace-chat-image")
    const { withPreviewRead } = await import("../attachment-preview")
    return withPreviewRead(() => stageWorkspaceChatImage(request, assertWindow, { modelId }))
  })
  ipcMain.handle("workspace:readDraftChatImage", async (event, request: DraftChatImageRequest) => {
    const assertWindow = () => assertChatAttachmentWindow(event, getMainWindow)
    assertWindow()
    if (!request || !(request.workspacePath === null || typeof request.workspacePath === "string"))
      throw new Error("图片草稿所属工作区无效")
    const { captureOrdinaryImageDraft } = await import("../workspace-chat-image")
    const { readDraftChatImage } = await import("../chat-images")
    const { assertCurrent } = captureOrdinaryImageDraft(request.threadId, request.workspacePath, assertWindow)
    const { withPreviewRead } = await import("../attachment-preview")
    return withPreviewRead(() => readDraftChatImage(request.threadId, request.imageId, assertCurrent))
  })
  ipcMain.handle("workspace:preflightAttachmentDelivery", async (event, request: import("../../shared/ordinary-attachment-delivery").AttachmentPreflightRequest) => {
    const assertWindow = () => { assertChatAttachmentWindow(event, getMainWindow) }
    assertWindow()
    const { preflightOrdinaryAttachmentDelivery } = await import("../ordinary-attachment-delivery")
    return preflightOrdinaryAttachmentDelivery(request, assertWindow)
  })
  ipcMain.handle("workspace:previewDraftFigures", async (event, request: Omit<DraftChatImageRequest, "imageId">, query: PreviewPixels) => {
    const assertWindow = () => assertChatAttachmentWindow(event, getMainWindow)
    assertWindow()
    if (!request || !(request.workspacePath === null || typeof request.workspacePath === "string"))
      throw new Error("图片草稿所属工作区无效")
    const { captureOrdinaryImageDraft } = await import("../workspace-chat-image")
    const { previewDraftFigures } = await import("../chat-images")
    const { assertCurrent } = captureOrdinaryImageDraft(request.threadId, request.workspacePath, assertWindow)
    return previewDraftFigures(request.threadId, query, assertCurrent)
  })
  const messageImages = async (event: IpcMainInvokeEvent, request: ChatImageStatusRequest, query?: PreviewQuery, document?: SentDocumentQuery) => {
    const assertWindow = () => assertChatAttachmentWindow(event, getMainWindow)
    assertWindow()
    if (!request || !validBoundedString(request.messageId, 1024) ||
        !(request.workspacePath === null || typeof request.workspacePath === "string"))
      throw new Error("图片消息身份无效")
    const { captureMessageImageHistory } = await import("../workspace-chat-image")
    const { assertCurrent, identity } = captureMessageImageHistory(request.threadId, request.workspacePath, assertWindow)
    if (threadIncarnationKey(identity) !== request.incarnation) throw new Error("图片所属会话已变更")
    const { historicalMessageImageSelection, historicalMessageImageInputs, historicalMessageDocumentInputs, rememberHistoricalPreviewSizes } =
      await import("../bots/history-input-projection")
    const selection = () => historicalMessageImageInputs(request.threadId, assertCurrent(), request.messageId)
    const historical = () => historicalMessageImageSelection(request.threadId, assertCurrent(), request.messageId)
    if (document) {
      const { validateSentDocumentQuery } = await import("../attachment-preview")
      validateSentDocumentQuery(document)
      const inputs = () => historicalMessageDocumentInputs(request.threadId, assertCurrent(), request.messageId)
      if (inputs().length) {
        const { previewBotDocument } = await import("../bots/image-import")
        return previewBotDocument(inputs, document)
      }
      const { previewMessageDocument } = await import("../chat-images")
      return previewMessageDocument(request.threadId, request.messageId, document, () => {
        if (inputs().length || historical()) throw new Error("消息附件授权已变更")
      })
    }
    if (query !== undefined) {
      if (historical()) {
        const { previewBotFigures } = await import("../bots/image-import")
        return previewBotFigures(selection, query, rememberHistoricalPreviewSizes)
      }
      const { previewMessageFigures } = await import("../chat-images")
      return previewMessageFigures(request.threadId, request.messageId, query, () => {
        if (historical()) throw new Error("图片消息已变更")
      })
    }
    const files = selection()
    if (files.length) {
      const { readBotMessageImages, withBotImagePreview } = await import("../bots/image-import")
      const assertSelection = () => {
        if (JSON.stringify(files) !== JSON.stringify(selection())) throw new Error("图片消息已变更")
      }
      return withBotImagePreview(async () => {
        assertSelection()
        const images = await readBotMessageImages(files)
        assertSelection()
        return images
      })
    }
    const { readMessageChatImages } = await import("../chat-images")
    const { withPreviewRead } = await import("../attachment-preview")
    return withPreviewRead(() => readMessageChatImages(request.threadId, request.messageId, assertCurrent))
  }
  ipcMain.handle("workspace:readMessageChatImages", (event, request) => messageImages(event, request))
  ipcMain.handle("workspace:previewMessageDocument", (event, request, document) => {
    if (!document) throw new Error("缺少文档预览请求")
    return messageImages(event, request, undefined, document)
  })
  ipcMain.handle("workspace:previewMessageFigures", (event, request, query) => {
    if (!query) throw new Error("缺少预览请求")
    return messageImages(event, request, query)
  })
  ipcMain.handle("workspace:updateChatImageOwners", async (event, request: ChatImageOwnerRequest) => {
    const assertWindow = () => { assertChatAttachmentWindow(event, getMainWindow) }
    assertWindow()
    if (!request || !(request.workspacePath === null || typeof request.workspacePath === "string"))
      throw new Error("图片草稿所属工作区无效")
    const { captureOrdinaryImageDraft } = await import("../workspace-chat-image")
    const { abandonOldWorkspaceChatImages, discardChatDraftImage, pinQueuedChatImages,
      unpinQueuedChatImages, getChatImageSubmissionStatus } = await import("../chat-images")
    if (request.action === "abandon") {
      const { identity } = captureOrdinaryImageDraft(request.threadId, undefined, assertWindow)
      if (request.incarnation !== threadIncarnationKey(identity)) throw new Error("图片所属会话已变更")
      return abandonOldWorkspaceChatImages(request.threadId, request.workspacePath, request.incarnation, request.messageId)
    }
    const { root, assertCurrent, identity } = captureOrdinaryImageDraft(request.threadId, request.workspacePath, assertWindow)
    if (request.incarnation !== undefined && request.incarnation !== threadIncarnationKey(identity))
      throw new Error("图片所属会话已变更")
    if (request.action === "pin") {
      if (request.previousMessageId && !["missing", "rejected"].includes(getChatImageSubmissionStatus(request.threadId, request.previousMessageId)))
        throw new Error("原消息尚未明确拒收，请先核对记录")
      return pinQueuedChatImages(request.threadId, root, request.messageId, request.ids, request.previousMessageId)
    }
    if (request.action === "unpin") return unpinQueuedChatImages(request.threadId, request.messageId, root)
    if (request.action !== "discard" || !Array.isArray(request.ids) || request.ids.length > MAX_CHAT_IMAGE_REFERENCES)
      throw new Error("图片草稿请求无效")
    for (const id of request.ids) {
      assertCurrent()
      await discardChatDraftImage(request.threadId, root, id)
    }
  })
  ipcMain.handle("workspace:chatImageSubmissionStatus", async (event, request: ChatImageStatusRequest) => {
    const assertWindow = () => { assertChatAttachmentWindow(event, getMainWindow) }
    assertWindow()
    if (!request || typeof request.messageId !== "string" || !/^[0-9a-f-]{36}$/i.test(request.messageId) ||
        !(typeof request.workspacePath === "string" || request.workspacePath === null))
      throw new Error("图片消息身份无效")
    const { captureOrdinaryImageDraft } = await import("../workspace-chat-image")
    const { getChatImageSubmissionStatus } = await import("../chat-images")
    const { identity } = captureOrdinaryImageDraft(request.threadId, request.workspacePath, assertWindow)
    if (threadIncarnationKey(identity) !== request.incarnation) throw new Error("图片所属会话已变更")
    return getChatImageSubmissionStatus(request.threadId, request.messageId)
  })
  ipcMain.handle(
    "workspace:authorizeToolFilePreview",
    async (event, request: ToolFilePreviewGrantRequest): Promise<ToolFilePreviewGrantResult> => {
      if (
        !request ||
        typeof request !== "object" ||
        !validBoundedString(request.threadId, 256) ||
        !validBoundedString(request.toolCallId, 1_024)
      ) {
        return { success: false, error: "Invalid tool file preview authorization request" }
      }

      if (!canReadThreadHistory(event, request.threadId)) {
        return { success: false, error: "Access denied: tool file preview history is unavailable" }
      }
      const workspacePath = await readThreadWorkspacePathInWorker(request.threadId).catch(
        () => null
      )
      // Navigation or side-chat teardown can revoke access while the worker reads.
      if (!canReadThreadHistory(event, request.threadId)) {
        return { success: false, error: "Access denied: tool file preview history is unavailable" }
      }
      const issued = authorizeTrustedToolFilePreview(
        request.threadId,
        request.toolCallId,
        event.sender.id,
        workspacePath
      )
      if (!issued.success) return issued
      if (issued.external) attachOwnerCleanup(event.sender)
      return issued
    }
  )

  ipcMain.handle(
    "workspace:filePreviewRead",
    async (
      event,
      request: WorkspaceFilePreviewReadRequest
    ): Promise<WorkspaceFilePreviewReadResult> => {
      if (!validateBaseRequest(request)) {
        return {
          success: false,
          error: "Invalid workspace file preview request",
          errorCode: "invalid-request"
        }
      }
      const offset = request.offset ?? 0
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        (request.officePreview !== undefined && request.officePreview !== true)
      ) {
        return {
          success: false,
          error: "Invalid workspace file preview request: offset or Office option",
          errorCode: "invalid-request"
        }
      }

      const active = beginRequest(event.sender, request.lane, request.requestToken)
      const client = getWorkspaceFilePreviewClient()
      try {
        const prepared = await prepareWorkerSource(request.source, event)
        if (!isCurrent(active))
          throw Object.assign(new Error("Preview superseded"), {
            name: WORKSPACE_FILE_PREVIEW_CANCELLED
          })
        const page = await client.readText(
          prepared.source,
          prepared.workspacePath,
          offset,
          active.latestKey,
          request.officePreview
        )
        if (prepared.assertCurrent) await prepared.assertCurrent()
        if (!isCurrent(active))
          throw Object.assign(new Error("Preview superseded"), {
            name: WORKSPACE_FILE_PREVIEW_CANCELLED
          })
        return page.result
      } catch (error) {
        return workspaceFilePreviewFailure(error)
      } finally {
        finishRequest(active)
      }
    }
  )

  ipcMain.handle(
    "workspace:filePreviewOpenMedia",
    async (
      event,
      request: WorkspaceFilePreviewOpenMediaRequest
    ): Promise<WorkspaceFilePreviewOpenMediaResult> => {
      if (!validateBaseRequest(request)) {
        return {
          success: false,
          error: "Invalid workspace media preview request",
          errorCode: "invalid-request"
        }
      }
      const active = beginRequest(event.sender, request.lane, request.requestToken)
      const client = getWorkspaceFilePreviewClient()
      try {
        const botImage = request.botDeliveryImage !== undefined
          ? await prepareBotDeliveryImage(event, request)
          : undefined
        const prepared = botImage ?? await prepareWorkerSource(request.source, event)
        if (!isCurrent(active))
          throw Object.assign(new Error("Preview superseded"), {
            name: WORKSPACE_FILE_PREVIEW_CANCELLED
          })
        const inspected = await client.inspect(
          prepared.source,
          prepared.workspacePath,
          active.latestKey
        )
        if (!isCurrent(active))
          throw Object.assign(new Error("Preview superseded"), {
            name: WORKSPACE_FILE_PREVIEW_CANCELLED
          })
        const stableFile = await openStableFileHandle(
          prepared.trustedRootPath,
          inspected.resolvedPath
        )
        if (!isCurrent(active)) {
          await stableFile.handle.close().catch(() => undefined)
          throw Object.assign(new Error("Preview superseded"), {
            name: WORKSPACE_FILE_PREVIEW_CANCELLED
          })
        }
        let transferred = false
        try {
          const displayPath = botImage || "externalGrant" in request.source
            ? stableFile.filePath : request.source.filePath
          const mimeType = mimeTypeForPath(displayPath, botImage ? undefined : request.mimeType)
          if (botImage && !mimeType.startsWith("image/"))
            throw new Error("Access denied: Bot delivery dependencies must be images")
          const inlinePolicy = inlineMediaPolicy(mimeType, stableFile.size)
          if (botImage?.verifySnapshot) {
            if (!inlinePolicy.allowed) throw new Error(inlinePolicy.reason)
            await botImage.verifySnapshot(stableFile, () => {
              if (!isCurrent(active))
                throw Object.assign(new Error("Preview superseded"), {
                  name: WORKSPACE_FILE_PREVIEW_CANCELLED
                })
            })
          }
          if (prepared.assertCurrent) await prepared.assertCurrent()
          if (!isCurrent(active)) throw Object.assign(new Error("Preview superseded"), { name: WORKSPACE_FILE_PREVIEW_CANCELLED })
          const entry = workspaceFilePreviewMediaRegistry.issue({
            ownerId: event.sender.id,
            lane: request.lane,
            requestToken: request.requestToken,
            fileHandle: stableFile.handle,
            filePath: stableFile.filePath,
            fileName: path.basename(displayPath),
            mimeType,
            size: stableFile.size,
            modified_at: stableFile.modified_at
          } satisfies Omit<MediaPreviewEntry, "token" | "createdAt" | "lastAccessAt">)
          transferred = true
          return {
            success: true,
            ...(!botImage && "threadId" in prepared.source
              ? {
                  canonicalWorkspacePath: path.relative(stableFile.rootPath, stableFile.filePath),
                  canonicalWorkspaceRoot: stableFile.rootPath
                }
              : {}),
            previewUrl: mediaPreviewUrl(entry),
            inlineAllowed: inlinePolicy.allowed,
            inlineBlockedReason: inlinePolicy.reason,
            size: entry.size,
            modified_at: entry.modified_at,
            mimeType: entry.mimeType
          }
        } finally {
          if (!transferred) await stableFile.handle.close().catch(() => undefined)
        }
      } catch (error) {
        return workspaceFilePreviewFailure(error)
      } finally {
        finishRequest(active)
      }
    }
  )

  ipcMain.handle(
    "workspace:filePreviewCancel",
    (event, request: WorkspaceFilePreviewCancelRequest): { success: boolean } => {
      if (
        !request ||
        !validBoundedString(request.lanePrefix, WORKSPACE_FILE_PREVIEW_MAX_LANE_LENGTH) ||
        !validBoundedString(request.requestToken, WORKSPACE_FILE_PREVIEW_MAX_TOKEN_LENGTH)
      ) {
        return { success: false }
      }
      const client = getWorkspaceFilePreviewClient()
      for (const [key, active] of activeRequests) {
        if (
          active.ownerId !== event.sender.id ||
          active.requestToken !== request.requestToken ||
          !laneMatchesPrefix(active.lane, request.lanePrefix)
        ) {
          continue
        }
        activeRequests.delete(key)
        client.cancelLatest(active.latestKey)
      }
      workspaceFilePreviewMediaRegistry.revokeLane(
        event.sender.id,
        request.lanePrefix,
        request.requestToken
      )
      return { success: true }
    }
  )

  ipcMain.handle(
    "workspace:filePreviewRelease",
    (event, request: WorkspaceFilePreviewReleaseRequest): { success: boolean } => ({
      success:
        !!request &&
        typeof request.previewUrl === "string" &&
        workspaceFilePreviewMediaRegistry.revokeUrl(event.sender.id, request.previewUrl)
    })
  )
}
