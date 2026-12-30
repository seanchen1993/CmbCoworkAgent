import { randomUUID } from "node:crypto"
import { basename, isAbsolute } from "node:path"
import type { ParsedDocument } from "./file-parser"
import { documentImageLabel } from "./document-attachment-images"
import { ordinaryDocumentSeal } from "./ordinary-attachment-provenance"
import { displayedFigureNumber, type ChatImageRef, type FileAttachment } from "../shared/file-attachment"
import { getThreadCore } from "./db"
import { findBotWorkThreadOwner, verifyWorkConversationThread } from "./bots/conversation-link-authority"
import { hasOrdinaryBotConversationShape } from "./bots/ordinary-thread-policy"
import { discardChatDraftImage, stageChatImage } from "./chat-images"
import { captureThreadIncarnation, matchesThreadIncarnation } from "./services/thread-incarnation"
import { openStableFileHandle, readStableFileHandleBounded } from "./services/stable-file-handle"
import { resolveWorkspacePreviewCandidate } from "./workspace-file-preview/reader"
import { isChatImagePath, isVisualDocumentPath, attachmentFileByteLimit, attachmentFileLimitError, attachmentSourceBudgetError, MAX_ATTACHMENT_TOTAL_CHARS,
  type WorkspaceChatImageRequest } from "../shared/file-attachment"
import { isSameGitWorkspacePath, normalizeGitWorkspacePathKey } from "../shared/workspace-path"
import { getProjectThreadSearchRoute } from "../shared/thread-search-scope"

function hasDesktopImageConversationShape(metadata: Record<string, unknown>): boolean {
  if (hasOrdinaryBotConversationShape(metadata)) return true
  if (!getProjectThreadSearchRoute(metadata)) return false
  // Project threads use desktop attachments while retaining the other ownership restrictions.
  return hasOrdinaryBotConversationShape({
    ...metadata,
    harnessFeature: undefined,
    harnessProjectSession: undefined
  })
}

export function captureOrdinaryImageDraft(
  threadId: string, workspacePath: string | null | undefined, assertSender: () => void
) {
  return captureDesktopImageScope(threadId, workspacePath, assertSender, false)
}

/** A bound local desktop work keeps its ordinary prefix in the same native thread. */
export function captureMessageImageHistory(
  threadId: string, workspacePath: string | null | undefined, assertSender: () => void
) {
  return captureDesktopImageScope(threadId, workspacePath, assertSender, true)
}

function captureDesktopImageScope(threadId: string, workspacePath: string | null | undefined,
  assertSender: () => void, history: boolean) {
  if (typeof threadId !== "string" || !threadId || threadId.length > 256)
    throw new Error("图片所属会话无效")
  function readScope() {
    assertSender()
    const row = getThreadCore(threadId)
    const metadata = row?.metadata && JSON.parse(row.metadata)
    const root = typeof metadata?.workspacePath === "string" ? metadata.workspacePath : null
    const work = findBotWorkThreadOwner(threadId)
    if (!row || !metadata || (workspacePath !== undefined &&
        !(root === workspacePath || isSameGitWorkspacePath(root, workspacePath))))
      throw new Error("@图片所属会话或工作区已变更，请重新选择。")
    if (work || !hasDesktopImageConversationShape(metadata)) {
      if (!history || !work || work.source || work.audienceKey !== "desktop" ||
          work.threadId !== threadId || work.conversation?.ref.kind !== "local_thread" ||
          work.conversation.ref.threadId !== threadId || work.conversation.state !== "bound" ||
          ["remoteState", "remoteReadOnly", "remoteThread", "remoteImContext", "imDeliveryContext", "targetKind"]
            .some(key => metadata[key] != null))
        throw new Error("@图片所属会话或工作区已变更，请重新选择。")
      verifyWorkConversationThread(work, row, metadata)
    }
    return { row, root, ownerId: work?.id }
  }
  const { row, root, ownerId } = readScope()
  const identity = captureThreadIncarnation(row)
  const assertCurrent = () => {
    const current = readScope()
    if (current.root !== root || current.ownerId !== ownerId || !matchesThreadIncarnation(current.row, identity)) throw new Error("@图片所属会话已变更")
    return current.row
  }
  return { root, assertCurrent, identity }
}

export async function stageOrdinaryDocument(
  threadId: string, parsed: ParsedDocument, scope?: ReturnType<typeof captureOrdinaryImageDraft>, maxLength?: number,
  signal?: AbortSignal, fileJobToken?: string
): Promise<FileAttachment> {
  const { documentImages, ...attachment } = parsed
  if (attachment.fileInfoOnly) {
    delete attachment.sourceSeal
    return { ...attachment, filePath: "" }
  }
  if (maxLength === 0 && attachment.content.length) {
    attachment.content = ""
    attachment.truncated = true
    attachment.textSource = { firstAuthorOffset: null }
  }
  if (!documentImages?.length) {
    if (attachment.embeddedImageCount) throw new Error("请先选择会话再上传含图文档")
    if (scope && attachment.textSource && (isVisualDocumentPath(attachment.filename) || /\.xls$/i.test(attachment.filename))) {
      scope.assertCurrent()
      attachment.sourceSeal = ordinaryDocumentSeal(threadId, scope, attachment)
    }
    return attachment
  }
  if (!scope) throw new Error("请先选择会话再上传含图文档")
  const { root, assertCurrent } = scope
  const draftWorkspace = normalizeGitWorkspacePathKey(root ?? "")
  const staged: ChatImageRef[] = []
  try {
    for (const image of documentImages) {
      assertCurrent()
      const result = await stageChatImage(threadId, "embedded" + image.extension, image.bytes,
        { beforePublish: assertCurrent, draftWorkspace, signal, fileJobToken })
      if (!result.image) throw new Error("文档内嵌图片解码失败")
      staged.push({ ...result.image, filename: documentImageLabel(attachment.filename,
        displayedFigureNumber(attachment, image.index) - 1), draftWorkspace })
    }
    assertCurrent()
    const result = { ...attachment, embeddedImages: staged }
    if (result.textSource) result.sourceSeal = ordinaryDocumentSeal(threadId, scope, result)
    return result
  } catch (error) {
    await Promise.allSettled(staged.map(image => discardChatDraftImage(threadId, root, image.id)))
    throw error
  }
}

/** The submitted workspace is a consistency check. Only the stored thread root grants access. */
export async function stageWorkspaceChatImage(request: WorkspaceChatImageRequest, assertSender: () => void): Promise<FileAttachment>
export async function stageWorkspaceChatImage(request: WorkspaceChatImageRequest, assertSender: () => void,
  inspect: { modelId?: string }): Promise<import("../shared/file-attachment").WorkspaceMentionInspection>
export async function stageWorkspaceChatImage(request: WorkspaceChatImageRequest, assertSender: () => void,
  inspect?: { modelId?: string }): Promise<FileAttachment | import("../shared/file-attachment").WorkspaceMentionInspection> {
  if (!request || typeof request.filePath !== "string" || request.filePath.length > 32_768 ||
      (!inspect && !(isChatImagePath(request.filePath) || isVisualDocumentPath(request.filePath))) ||
      (request.maxLength !== undefined && (!Number.isSafeInteger(request.maxLength) ||
        request.maxLength < 0 || request.maxLength > MAX_ATTACHMENT_TOTAL_CHARS)) || typeof request.workspacePath !== "string" ||
      !isAbsolute(request.workspacePath)) throw new Error("@图片请求无效")
  const { threadId, workspacePath, filePath } = request
  const scope = captureOrdinaryImageDraft(threadId, workspacePath, assertSender)
  const { root, assertCurrent, identity } = scope
  if (!root) throw new Error("请先选择工作区")
  const { candidate } = resolveWorkspacePreviewCandidate(filePath, root, "relative")
  const opened = await openStableFileHandle(root, candidate)
  try {
    const error = attachmentFileLimitError(candidate, opened.size) ??
      attachmentSourceBudgetError([opened], request.existingBytes)
    if (error) throw new Error(error)
    const resolveEndpoint = inspect && await (await import("./ordinary-attachment-delivery")).ordinaryAttachmentEndpoint(threadId, scope, inspect.modelId)
    // The mention preview uses this endpoint only if the whole draft contains images.
    const endpoint = resolveEndpoint?.(true)
    assertCurrent()
    // Typing a workspace reference must not start parsing a container. A real
    // registration later pins its own handle, bytes and permissions via file-jobs.
    if (endpoint && !isChatImagePath(candidate) && process.env.CMB_ATTACHMENT_ON_DEMAND === "1") {
      const { isDeferredDocumentEnabled } = await import("./draft-excerpts")
      await opened.assertPathIdentity()
      const metadata = JSON.parse(assertCurrent().metadata || "{}")
      const route = getProjectThreadSearchRoute(metadata)
      const entry = route?.kind === "featureSession" ? "feature" : route ? "project" : "ordinary"
      if (isDeferredDocumentEnabled({ kind: "thread", threadId, workspacePath, entry, fairText: true }))
        return {
          deferredDocument: true as const, filename: basename(candidate), size: opened.size,
          mimeType: "application/octet-stream", chars: 0, firstAuthorOffset: null, imageCount: 0, endpoint
        }
    }
    const bytes = await readStableFileHandleBounded(opened, attachmentFileByteLimit(candidate))
    assertCurrent()
    if (isVisualDocumentPath(candidate) || (endpoint && !isChatImagePath(candidate))) {
      const { getFileAttachmentParserClient } = await import("./file-attachment-parser/client")
      const parsed = await getFileAttachmentParserClient(inspect ? "preview" : undefined).parse({
        kind: "bytes", fileName: basename(candidate), chatFile: true, bytes: Uint8Array.from(bytes).buffer, allowHtmlSource: true
      }, request.maxLength === 0 ? 1 : request.maxLength, "workspace-document:" + randomUUID(), !inspect)
      assertCurrent()
      if (endpoint) return { ...(parsed.fileInfoOnly ? { fileInfoOnly: true as const } : {}), filename: parsed.filename, mimeType: parsed.mimeType, size: parsed.size,
        chars: request.maxLength === 0 ? 0 : parsed.content.length,
        firstAuthorOffset: request.maxLength === 0 ? null : parsed.textSource?.firstAuthorOffset ?? null,
        imageCount: parsed.embeddedImageCount ?? 0, endpoint }
      return stageOrdinaryDocument(threadId, { ...parsed, filePath: candidate }, { root, assertCurrent, identity }, request.maxLength)
    }
    if (endpoint) return { filename: basename(candidate), mimeType: /\.png$/i.test(candidate) ? "image/png" :
      /\.webp$/i.test(candidate) ? "image/webp" : "image/jpeg", size: bytes.length,
      chars: 0, firstAuthorOffset: null, imageCount: 1, endpoint }
    const attachment = await stageChatImage(threadId, basename(candidate), Uint8Array.from(bytes).buffer,
      { beforePublish: assertCurrent, draftWorkspace: normalizeGitWorkspacePathKey(root) })
    assertCurrent()
    return attachment
  } finally {
    await opened.handle.close()
  }
}
