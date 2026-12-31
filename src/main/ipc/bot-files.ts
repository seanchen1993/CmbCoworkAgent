import { prepareBotFileJob, recoverUnacceptedBotFileJob } from "../bots/file-job-recovery"
import { managedRoot, BotImageImportBatch, measureBotDraftImages, previewBotDocument, previewBotFigures, readBotAttachmentImages, readBotMessageAttachmentImages, readBotMessageImages, readBotImageSelection, readVerifiedBotInput, withBotImagePreview } from "../bots/image-import"
import type { BotPreviewScope, PreviewQuery, SentDocumentQuery } from "../../shared/attachment-preview"
import { decodeChatImage } from "../chat-image-decoder"
import { botReaderOwner } from "../bots/attachment-delivery"
import { deferredReaderKey, matchesReader } from "../bots/deferred-plans"
import { infoOnlyChatFile } from "../chat-document"
import { isDeferredBotEnabled } from "../draft-excerpts"
import { getUserInfo } from "../storage"
import { resolveSidebarSession } from "../services/sidebar-session"
import { assertChatAttachmentWindow } from "./chat-attachment-window"
import { fitDocumentExcerpt, registerBotFileJobAdapter } from "../file-jobs"

import { botImageMime, botInputImageCount, storedBotFigureSizes, type BotInputFile } from "../../shared/bots/input-files"

import { BrowserWindow, dialog, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { getFileAttachmentParserClient } from "../file-attachment-parser/client"
import type { CaptureDraftPreview } from "../file-attachment-parser/protocol"
import { checkAttachmentSource, fingerprint } from "../preview-origin"
import { openStableFileHandle, readStableFileHandleBounded, type StableFileHandle } from "../services/stable-file-handle"
import {
  attachmentFileByteLimit,
  chatDocumentMime,
  attachmentFileLimitError,
  DEFAULT_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_DOCUMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  attachmentSourceBudgetError,
  isSupportedAttachmentExtension,
  isPagedChatDocument,
  isVisualDocumentPath,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  type DraftAttachmentImage,
  type FileAttachment
} from "../../shared/file-attachment"
import { basename, dirname, extname, join, relative } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { botDirectory } from "../bots/paths"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import type { LocalBotHost } from "../bots/host"
import { BotError } from "../../shared/bots/contracts"
import { isDesktopOrSpaceWork, type BotWorkItem } from "../../shared/bots/work"
import { botImExternalId, type BotImFileScope } from "../../shared/bots/im-channel"
import { imFileContext, imLibraryPath, parseImFileScope, sendImGroupFile } from "../bots/im-group-files"
import { botIdentifier } from "../../shared/bots/validation"
import { getThreadCore } from "../db"
import { verifyWorkConversationThread } from "../bots/conversation-link-authority"
import { prepareBotThread } from "../bots/runtime-adapter"
import { projectResourceWorkspace } from "../bots/project-resource"
import { resolveBotWorkspaceFile } from "../bots/workspace-file"
import {
  botImportDestination, botImportFilename, copyBotFile, copyBotFileBytes, exportBotFile, hashBotFile,
  publishStagedBotDeliveryFile, publishStagedBotImport, snapshotBotDeliveryFile,
  withBotDeliverySnapshotBatch
} from "../bots/file-copy"
import { botSnapshotSourceRoot, usesManagedWorkAttachmentStorage, withStagedWorkAttachments, workAttachmentStorage } from "../bots/attachment-storage"
import { parseBotDeliveredFileSource, readDesktopBotDelivery, revalidateDesktopBotDelivery } from "../bots/delivery-receipt"
import { EXTERNAL_FILE_READ_GRANT_TTL_MS, issueExternalFileReadGrant, revokeExternalFileReadGrantsForOwner } from "../services/external-file-read-tokens"
import { isThreadMutationLeaseCurrent, requireThreadMutationLease, withThreadMutationLeaseLock, type ThreadMutationLease } from "./thread-run-mutation-lock"
import {
  cancelWorkspaceFileScan,
  cancelWorkspaceFileScansForOwner,
  openWorkspaceFileScan,
  readWorkspaceFileScanPage
} from "../workspace-file-scan/manager"

function fileId(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0"))
    throw new BotError("INVALID_INPUT", "文件标识无效")
  return value
}
function cursor(value: unknown): { scanId: string; continuation?: string } {
  if (typeof value !== "string" || value.length > 6000 || !/^[a-zA-Z0-9_-]+$/.test(value))
    throw new BotError("INVALID_INPUT", "资料分页标识无效")
  const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >
  const scanId = botIdentifier(parsed.scanId)
  if (
    parsed.continuation !== undefined &&
    (typeof parsed.continuation !== "string" || parsed.continuation.length > 4096)
  )
    throw new BotError("INVALID_INPUT", "资料分页标识无效")
  return { scanId, continuation: parsed.continuation as string | undefined }
}

function retainedAttachmentReference(path: string, managed = false): string {
  return managed
    ? `Original file retained at ${JSON.stringify(path)}.`
    : `Original file retained in your workspace: ${JSON.stringify(path)}.`
}

type AttachmentBatch = { storage: string; staging: string; managed: boolean }
type StagedAttachment = {
  index: number
  attachment: FileAttachment
  editablePath?: string
  snapshotPath?: string
  snapshotReference?: boolean
  privateBytes?: ArrayBuffer
}

function finalSnapshotReference(attachment: FileAttachment, filePath: string, managed: boolean) {
  if (filePath === attachment.filePath) return attachment
  const reference = retainedAttachmentReference(attachment.filePath, managed)
  const actual = retainedAttachmentReference(filePath, managed)
  const content = attachment.content.startsWith(reference)
    ? actual + attachment.content.slice(reference.length) : actual.slice(0, attachment.content.length)
  const offset = attachment.textSource?.firstAuthorOffset
  return { ...attachment, filePath, content,
    ...(attachment.figureAnchors ? { figureAnchors: attachment.figureAnchors.map(a => ({ ...a,
      start: a.start + actual.length - reference.length, end: a.end + actual.length - reference.length })) } : {}),
    ...(offset != null
    ? { textSource: { firstAuthorOffset: offset + actual.length - reference.length } } : {}) }
}

function checkChatSource(filename: string, size: number) {
  const error = attachmentFileLimitError(filename, size)
  if (error) throw new BotError("INVALID_INPUT", error)
}

// Match the live reader's audience. Project threads and uncontrolled work
// use their existing direct attachment flow, never a private reader grant.
function supportsBotReader(projectThread: string | undefined, work?: BotWorkItem | null) {
  return !projectThread && (!work || (work.audienceKey === "desktop" && !work.source &&
    !!work.userControl && !work.userControl.stopping))
}

function deferredMime(filename: string) {
  const ext = extname(filename).toLowerCase()
  return chatDocumentMime(ext)
}

type AttachmentText = Pick<FileAttachment, "fileInfoOnly" | "content" | "mimeType" | "truncated" |
  "embeddedImageCount" | "embeddedImageSources" | "previewImageBytes" | "visualNotice" | "textSource" | "figureAnchors">

function visualOnlyBudgetError() {
  return new BotError("INVALID_INPUT", "附件正文字数已达上限，可添加图片或含图文档。")
}

function assertCanAttachWithoutText(maxChars: number, names: readonly string[], desktopImages: boolean) {
  if (maxChars > 0) return
  if (!desktopImages || names.some(name => {
    const filename = name.replace(/[. ]+$/, "")
    return !botImageMime(filename, 1) && !isVisualDocumentPath(filename)
  })) throw visualOnlyBudgetError()
}

/** Picker, drop and workspace selection use the same reference and text budget. */
async function retainedAttachment(input: {
  target: { id: string; path: string }
  filename: string
  size: number
  maxChars: number
  owner: number
  managed?: boolean
  privateGroupInput?: boolean
  assertVisualInput?: () => void
  visualOnly?: boolean
  signal?: AbortSignal
  lane?: string
  onPreview?: CaptureDraftPreview
  localExcerpt?: true
} & ({ readBytes: () => Promise<ArrayBuffer> } | { readText: (maxChars: number) => Promise<AttachmentText> })): Promise<FileAttachment> {
  const privateDocument = input.assertVisualInput && isPagedChatDocument(input.filename)
  const reference = input.privateGroupInput || privateDocument ? "" : retainedAttachmentReference(input.target.id, input.managed)
  const prefix = reference ? reference + "\n\n" : ""
  const imageMime = botImageMime(input.filename, input.size)
  let attachment: FileAttachment = {
    filename: input.filename,
    filePath: input.target.id,
    content: reference,
    textSource: { firstAuthorOffset: null },
    mimeType: imageMime ?? "application/octet-stream",
    size: input.size,
    truncated: false
  }
  const budget = Math.max(0, input.maxChars - prefix.length)
  checkChatSource(input.filename, input.size)
  const chatFile = Boolean(input.assertVisualInput)
  const canParse = chatFile || isSupportedAttachmentExtension(extname(input.filename))
  const discoverVisual = Boolean(input.assertVisualInput && canParse && isVisualDocumentPath(input.filename))
  if (!imageMime && (chatFile || (budget > 0 && ("readText" in input || canParse)))) {
    let parsed: AttachmentText
    if ("readText" in input) parsed = await input.readText(budget)
    else {
      const client = getFileAttachmentParserClient()
      const source = { kind: "bytes" as const, fileName: input.filename, bytes: await input.readBytes(),
        ...(input.localExcerpt ? { fairText: true as const, localExcerpt: true as const } : {}),
        ...(chatFile ? { chatFile: true as const } : {}) }
      const lane = input.lane ?? "bot-attachment:" + input.owner
      // Always classify a desktop selection, even if the path prefix used up its text budget.
      const limit = Math.max(1, budget)
      const request = input.signal
        ? client.parse(source, limit, lane, discoverVisual, input.signal, input.onPreview)
        : discoverVisual ? client.parse(source, limit, lane, true) : client.parse(source, limit, lane)
      const { documentImages, ...document } = await request
      if (discoverVisual && (document.embeddedImageCount ?? 0) !== (documentImages?.length ?? 0))
        throw new Error("文档内嵌图片读取不完整，请重新添加。")
      const previewImageBytes: number[] = []
      if (documentImages?.length) {
        input.assertVisualInput?.()
        for (const image of documentImages) {
          try {
            const decoded = await decodeChatImage("embedded" + image.extension, image.bytes, undefined, input.signal)
            previewImageBytes.push(decoded.normalizedBytes)
          } catch (cause) {
            throw new Error(input.filename + " 的内嵌图片无法解码，请检查原文件后重新添加。", { cause })
          }
        }
      }
      parsed = documentImages?.length ? { ...document,
        embeddedImageSources: documentImages.map(image => image.sourceIndex), previewImageBytes } : document
    }
    if (parsed.fileInfoOnly) return {
      ...attachment, fileInfoOnly: true, filePath: "", content: "", mimeType: "application/octet-stream"
    }
    attachment = {
      ...parsed,
      filename: input.filename,
      filePath: privateDocument ? "" : input.target.id,
      size: input.size,
      content: budget ? prefix + parsed.content : reference,
      ...(parsed.figureAnchors ? { figureAnchors: parsed.figureAnchors.filter(a => a.end <= budget)
        .map(a => ({ ...a, start: a.start + prefix.length, end: a.end + prefix.length })) } : {}),
      textSource: { firstAuthorOffset: parsed.textSource?.firstAuthorOffset != null &&
          parsed.textSource.firstAuthorOffset < budget
        ? prefix.length + parsed.textSource.firstAuthorOffset : null }
    }
  }
  if (input.visualOnly && !imageMime && !attachment.embeddedImageCount) throw visualOnlyBudgetError()
  if (attachment.content.length > input.maxChars) {
    attachment.content = attachment.content.slice(0, input.maxChars)
    attachment.truncated = true
  }
  return attachment
}

async function stageSelectedAttachment(input: {
  batch: AttachmentBatch
  index: number
  name: string
  maxChars: number
  visualOnly: boolean
  owner: number
  group: boolean
  retain: boolean
  snapshotReference: boolean
  assertCurrent: () => void
  assertVisualInput?: () => void
  source: { path: string; verify: (file: StableFileHandle) => Promise<void> } | { bytes: ArrayBuffer }
}): Promise<StagedAttachment> {
  const { batch, name, source } = input
  const target = await botImportDestination(batch.staging, name)
  input.assertCurrent()
  const filename = "path" in source ? basename(name) : basename(target.path)
  if ("path" in source) {
    await copyBotFile(dirname(source.path), source.path, target.path, undefined, attachmentFileByteLimit(filename), source.verify)
  } else await copyBotFileBytes(target.path, source.bytes)

  const signal = new AbortController().signal
  const retainSnapshot = () => snapshotBotDeliveryFile(batch.staging, target.path, signal)
  const snapshot = input.retain ? await retainSnapshot() : undefined
  const path = input.snapshotReference && snapshot
    ? join(batch.storage, relative(batch.staging, snapshot.attachmentPath)) : target.id
  const opened = await openStableFileHandle(batch.staging, snapshot?.attachmentPath ?? target.path)
  let attachment: FileAttachment
  let privateBytes: ArrayBuffer | undefined

  try {
    attachment = await retainedAttachment({
      target: { id: path, path }, filename, size: opened.size, maxChars: input.maxChars,
      owner: input.owner, managed: batch.managed, visualOnly: input.visualOnly, privateGroupInput: input.group,
      assertVisualInput: input.assertVisualInput,
      readBytes: async () => {
        const raw = Uint8Array.from(await readStableFileHandleBounded(opened, MAX_ATTACHMENT_DOCUMENT_BYTES)).buffer
        if (!input.retain || (isVisualDocumentPath(filename) && !isPagedChatDocument(filename)) || /\.xls$/i.test(filename)) return raw
        privateBytes = raw
        return raw.slice(0)
      }
    })
  } finally {
    await opened.handle.close().catch(() => undefined)
  }
  input.assertCurrent()
  if (attachment.fileInfoOnly || (input.retain && isPagedChatDocument(filename))) {
    if (!privateBytes) throw new Error("无法核对文件信息，请重新选择")
    return { index: input.index, attachment, privateBytes }
  }
  if (input.group) return { index: input.index, snapshotPath: snapshot!.attachmentPath,
    attachment: { ...attachment, filePath: "" } }

  return {
    index: input.index, attachment, snapshotReference: input.snapshotReference,
    editablePath: batch.managed ? undefined : target.path, snapshotPath: snapshot?.attachmentPath
  }
}

export function registerBotFileHandlers(
  ipcMain: IpcMain,
  hostFor: (id: unknown) => LocalBotHost,
  getMainWindow?: () => BrowserWindow | null
): void {
  const context = (hostId: unknown, botId: unknown, groupId: unknown, workId?: unknown,
    projectMainThreadId?: string, purpose: "library" | "composer" = "composer") => {
    const host = hostFor(hostId),
      id = botIdentifier(botId)
    const group = groupId === undefined ? undefined : botIdentifier(groupId)
    const workKey = workId === undefined ? undefined : botIdentifier(workId)
    if (group && workKey) throw new BotError("INVALID_INPUT", "工作与群会话不能混用")
    if (projectMainThreadId) {
      if (group || workKey) throw new BotError("INVALID_INPUT", "项目主会话不能与任务或群聊混用")
      return { host, ...projectResourceWorkspace(host, id, projectMainThreadId, purpose),
        group: undefined, work: undefined,
        storageOwner: { kind: "project-main" as const, threadId: projectMainThreadId } }
    }
    const work = workKey ? host.getWork(id, workKey) : undefined
    const validate = () => {
      if (workKey) {
        const current = host.getWork(id, workKey)
        host.assertWorkNotDeleting?.(current)
        if (current.spaceId && !current.conversation && !current.workspace?.path)
          throw new BotError("CONFLICT", "项目任务工作目录不可用")
        if (current.source && current.source.transport !== "im")
          throw new BotError("CONFLICT", "模拟渠道仅支持文字，尚不开放本机文件和附件")
        if (current.conversation) {
          const row = getThreadCore(current.threadId)
          if (!row || current.conversation.state !== "bound")
            throw new BotError("CONFLICT", "任务会话关联已变化，请重新打开资料库。")
          verifyWorkConversationThread(current, row, JSON.parse(row.metadata || "{}"))
        }
      }
      return group ? host.getGroupMember(group, id) : host.getBot(id)
    }
    const bot = validate()
    const workspace = prepareBotThread(
      bot,
      group
        ? {
            threadId: `group-${group}-${bot.id}`,
            origin: { kind: "group", groupId: group, messageId: "files" }
          }
        : work
          ? { threadId: work.threadId, origin: { kind: "user" } }
          : undefined,
      work
    )
    if (work) host.initializeWorkThread(id, work.id)
    const validateLive = work?.spaceId ? () => host.assertProjectWorkspace(id, work.parentThreadId, workspace) : undefined
    return { host, bot, workspace, group, work, validate, validateLive, storageOwner: work }
  }
  const cleanupOwners = new Set<number>()
  const withAttachmentStorage = <T>(
    work: Parameters<typeof workAttachmentStorage>[1],
    workspace: string,
    validate: () => unknown,
    operation: (batch: AttachmentBatch) => Promise<T>,
    lease?: ThreadMutationLease
  ): Promise<T> => {
    const managed = usesManagedWorkAttachmentStorage(work)
    const run = () => {
      validate()
      const storage = managed ? workAttachmentStorage(workspace, work)! : workspace
      return withStagedWorkAttachments(storage, staging => operation({ storage, staging, managed }))
    }
    const lock = lease ?? (managed ? requireThreadMutationLease(work.threadId) : undefined)
    return lock ? withThreadMutationLeaseLock(lock, run) : run()
  }

  const publishSelection = async (
    batch: AttachmentBatch, staged: readonly StagedAttachment[], images: BotImageImportBatch,
    validate: () => { archived: boolean },
    retain: (inputs: Parameters<LocalBotHost["retainImageSelection"]>[3]) => FileAttachment[]
  ) => {
    const undoEditableCopies: Array<() => Promise<void>> = []
    const attachments: FileAttachment[] = []
    const signal = new AbortController().signal
    try {
      if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
      for (const item of staged) {
        if (item.editablePath)
          undoEditableCopies.push(await publishStagedBotImport(batch.storage, batch.staging, item.editablePath))
        if (item.privateBytes)
          await images.addManaged(item.index, item.attachment, item.privateBytes)
      }
      const sources = staged.flatMap((item) => (item.snapshotPath ? [item.snapshotPath] : []))
      return await withBotDeliverySnapshotBatch(
        batch.storage,
        async (publication) => {
          for (const {
            index,
            attachment,
            snapshotPath,
            snapshotReference,
            privateBytes
          } of staged) {
            if (privateBytes) continue
            if (!snapshotPath) {
              attachments.push(attachment)
              continue
            }
            const path = await publishStagedBotDeliveryFile(
              publication,
              batch.staging,
              snapshotPath,
              signal
            )
            const published = snapshotReference
              ? finalSnapshotReference(attachment, path, batch.managed)
              : attachment
            images.addRetained(index, published, path)
          }
          if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
          return images.commit(attachments, retain)
        },
        { staging: batch.staging, sources, signal }
      )
    } catch (error) {
      await Promise.allSettled(undoEditableCopies.map(undo => undo()))
      throw error
    }
  }
  const attachCleanup = (event: IpcMainInvokeEvent) => {
    const owner = event.sender.id
    if (cleanupOwners.has(owner)) return
    cleanupOwners.add(owner)
    event.sender.once("destroyed", () => {
      cleanupOwners.delete(owner)
      revokeExternalFileReadGrantsForOwner(owner)
      void cancelWorkspaceFileScansForOwner(owner)
      getFileAttachmentParserClient().cancelLatest(`bot-attachment:${owner}`)
    })
  }
  const listFiles = async (
    event: IpcMainInvokeEvent,
    workspace: string,
    next: unknown,
    validate: () => unknown = () => undefined,
    validateLive?: () => Promise<void>
  ) => {
    const owner = event.sender.id
    attachCleanup(event)
    if (validateLive) await validateLive()
    const scan = next == null ? await openWorkspaceFileScan(owner, workspace) : cursor(next)
    try {
      validate()
      const page = await readWorkspaceFileScanPage(
        owner,
        scan.scanId,
        "continuation" in scan ? scan.continuation : undefined
      )
      if (validateLive) await validateLive()
      validate()
      if (page.workspacePath !== workspace) {
        throw new BotError("CONFLICT", "资料分页不属于此 Bot")
      }
      return {
        files: page.files,
        cursor: page.done
          ? null
          : Buffer.from(
              JSON.stringify({ scanId: scan.scanId, continuation: page.continuation })
            ).toString("base64url")
      }
    } catch (error) {
      await cancelWorkspaceFileScan(owner, scan.scanId)
      throw error
    }
  }
  const libraryThread = (event: IpcMainInvokeEvent, value: unknown) => {
    if (value === undefined) return undefined
    desktopWindow(event)
    return botIdentifier(value)
  }
  ipcMain.handle(
    "bots:files:list",
    async (
      event,
      hostId: unknown,
      botId: unknown,
      next: unknown,
      groupId: unknown,
      workId: unknown,
      projectThread?: unknown
    ) => {
      const { workspace, validate, validateLive } = context(hostId, botId, groupId, workId, libraryThread(event, projectThread), "library")
      return listFiles(event, workspace, next, validate, validateLive)
    }
  )
  ipcMain.handle("bots:files:cancel", async (event, hostId: unknown, value: unknown) => {
    hostFor(hostId)
    await cancelWorkspaceFileScan(event.sender.id, cursor(value).scanId)
  })
  const importFiles = async (
    event: IpcMainInvokeEvent,
    hostId: unknown,
    botId: unknown,
    { groupId, maxFiles, asAttachments, maxChars = DEFAULT_ATTACHMENT_TOTAL_CHARS,
      workId, imBindingId, projectMainThreadId, imLibrary }: {
      groupId?: unknown
      maxFiles?: unknown
      asAttachments: boolean
      maxChars?: unknown
      workId?: unknown
      imBindingId?: string
      projectMainThreadId?: string
      imLibrary?: BotImFileScope
    }
  ): Promise<string[] | FileAttachment[]> => {
    const limit = maxFiles === undefined ? 20 : maxFiles
    const maxLimit = asAttachments ? MAX_ATTACHMENT_PICKER_FILES : 20
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > maxLimit)
      throw new BotError("INVALID_INPUT", `文件数量限制必须为 1 到 ${maxLimit}`)
    if (
      typeof maxChars !== "number" ||
      !Number.isSafeInteger(maxChars) ||
      maxChars < 0 ||
      maxChars > MAX_ATTACHMENT_TOTAL_CHARS
    )
      throw new BotError("INVALID_INPUT", "附件字符预算无效")
    const host = hostFor(hostId), id = botIdentifier(botId)
    const library = imLibrary && imFileContext(host, imLibrary)
    const im = imBindingId ? host.imAttachmentContext(id, imBindingId) : undefined
    const { bot, workspace, group, work, validate, validateLive, storageOwner } = im && imBindingId ? {
      validateLive: undefined,
      bot: host.getBot(id), group: undefined, work: undefined, storageOwner: undefined,
      workspace: botDirectory(join(getCmbCoworkAgentDataRoot(), "bots"), "workspaces", im.workspaceId),
      validate: () => {
        if (host.imAttachmentContext(id, imBindingId).scope !== im.scope)
          throw new BotError("CONFLICT", "本群连接已变化，请重新添加文件。")
        return host.getBot(id)
      }
    } : library ? {
      bot: host.getBot(id), workspace: library.workspace, group: undefined, work: undefined,
      validateLive: undefined, storageOwner: undefined,
      validate: () => { imageWindow(event); library.validate(); return host.getBot(id) }
    } : context(hostId, botId, groupId, workId, projectMainThreadId, asAttachments ? "composer" : "library")
    if (bot.archived) throw new BotError("CONFLICT", "请先恢复 Bot")
    if (!asAttachments && validateLive) await validateLive()
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) throw new Error("操作窗口已关闭")
    const selected = await dialog.showOpenDialog(window, {
      title: `${projectMainThreadId && !asAttachments ? "复制文件到当前项目目录" : "添加工作资料"}（最多 ${limit} 个文件）`,
      properties: ["openFile", "multiSelections"]
    })
    if (selected.canceled) return []
    if (selected.filePaths.length > limit)
      throw new BotError("INVALID_INPUT", `一次最多添加 ${limit} 个文件`)
    const current = validate()
    if (current.archived) throw new BotError("CONFLICT", "Bot 已归档")
    if (asAttachments) assertCanAttachWithoutText(maxChars, selected.filePaths, !work?.source)
    const assertCurrent = () => {
      if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
    }
    attachCleanup(event)
    if (!asAttachments) {
      const imported: string[] = []
      for (const source of selected.filePaths) {
        if (validateLive) await validateLive()
        assertCurrent()
        const target = await botImportDestination(workspace, source)
        assertCurrent()
        await copyBotFile(dirname(source), source, target.path)
        imported.push(target.id)
      }
      return imported
    }
    const sizes: { size: number }[] = []
    // Legacy picker paths can change before their private copies are made.
    // Recheck the running batch against the actual staged sizes before publishing.
    const checkSize = (index: number, size: number) => {
      checkChatSource(basename(selected.filePaths[index]), size)
      sizes[index] = { size }
      const budgetError = attachmentSourceBudgetError(sizes)
      if (budgetError) throw new BotError("INVALID_INPUT", budgetError)
    }
    const checks: ((file: StableFileHandle) => Promise<void>)[] = []
    for (const [index, source] of selected.filePaths.entries()) {
      const opened = await openStableFileHandle(dirname(source), source)
      try {
        checkSize(index, opened.size)
        await checkAttachmentSource(source, opened)
        const identity = fingerprint(opened)
        const physical = opened.filePath
        checks.push(async file => {
          assertCurrent()
          if (file.filePath !== physical || fingerprint(file) !== identity)
            throw new BotError("CONFLICT", "文件已变更，请重新选择")
          await checkAttachmentSource(source, file)
        })
      } finally { await opened.handle.close() }
    }
    let remainingChars = maxChars
    const retain = !work?.source
    const images = new BotImageImportBatch()
    try {
      const storage = group && selected.filePaths.some(source => !botImageMime(source, 1))
        ? await images.createSelectionDirectory() : workspace
      return await withAttachmentStorage(retain ? storageOwner : undefined, storage, validate, async batch => {
        const staged: StagedAttachment[] = []
        for (const [index, source] of selected.filePaths.entries()) {
          if (!work?.source && botImageMime(source, 1)) {
            imageWindow(event)
            const bytes = await readBotImageSelection(dirname(source), source, undefined, checks[index])
            checkSize(index, bytes.byteLength)
            await images.add(index, basename(source), bytes)
            continue
          }
          assertCurrent()
          const item = await stageSelectedAttachment({
            batch, index, name: source, maxChars: remainingChars, visualOnly: maxChars === 0,
            owner: event.sender.id, group: Boolean(group), retain, snapshotReference: Boolean(im || storageOwner && retain),
            assertCurrent, assertVisualInput: work?.source ? undefined : () => imageWindow(event),
            source: { path: source, verify: checks[index] }
          })
          checkSize(index, item.attachment.size)
          staged.push(item)
          remainingChars -= item.attachment.content.length
        }
        return publishSelection(batch, staged, images, validate, inputs => {
          if (inputs.some(({ attachment }) => attachment.embeddedImageCount ||
              botImageMime(attachment.filename, attachment.size))) imageWindow(event)
          return im && imBindingId ? host.retainImSelection(id, imBindingId, im.scope, inputs)
            : host.retainImageSelection(bot.id, group, work?.id, inputs, projectMainThreadId)
        })
      })
    } finally { await images.close() }
  }
  ipcMain.handle("bots:im:attach-files", (event, hostId, botId, bindingId, count, chars) => {
    desktopWindow(event)
    if (!Number.isInteger(count) || count < 1 || count > MAX_ATTACHMENT_PICKER_FILES)
      throw new BotError("INVALID_INPUT", "每条消息最多添加 3 个文件。")
    return importFiles(event, hostId, botId, {
      maxFiles: count, asAttachments: true, maxChars: chars, imBindingId: botIdentifier(bindingId)
    })
  })
  ipcMain.handle("bots:files:import", (event, hostId, botId, groupId, maxFiles, workId, projectThread) =>
    importFiles(event, hostId, botId, {
      groupId, maxFiles, asAttachments: false, workId, projectMainThreadId: libraryThread(event, projectThread)
    })
  )
  ipcMain.handle("bots:files:attach", (event, hostId, botId, maxFiles, maxChars, groupId, workId, projectThread) =>
    importFiles(event, hostId, botId, {
      groupId, maxFiles, asAttachments: true, maxChars, workId,
      projectMainThreadId: projectThread === undefined ? undefined : botIdentifier(projectThread)
    })
  )
  ipcMain.handle("bots:files:attach-workspace", async (event, hostId: unknown, botId: unknown,
    threadId: unknown, value: unknown, maxChars: unknown, workId: unknown, inspectOnly?: boolean, existingBytes?: number) => {
    desktopWindow(event)
    const id = fileId(value)
    if (botImageMime(id, 1)) imageWindow(event)
    if (id.startsWith("/") || id.includes("\\") || /^[a-z]:/i.test(id) ||
        id.split("/").some(part => !part || part === "." || part === "..") ||
        typeof maxChars !== "number" || !Number.isSafeInteger(maxChars) || maxChars < 0 || maxChars > MAX_ATTACHMENT_TOTAL_CHARS)
      throw new BotError("INVALID_INPUT", "工作区文件引用或附件字符预算无效")
    const host = hostFor(hostId)
    const owner = host.getBot(botIdentifier(botId))
    const selectedWork = workId === undefined ? undefined : host.getWork(owner.id, botIdentifier(workId))
    if (typeof threadId !== "string" || owner.archived ||
        (selectedWork && (threadId !== selectedWork.threadId || !isDesktopOrSpaceWork(selectedWork))))
      throw new BotError("CONFLICT", "文件不属于当前桌面 Bot 会话")
    const projectMainThreadId = !selectedWork && threadId !== owner.threadId ? botIdentifier(threadId) : undefined
    if (projectMainThreadId && !host.projectConfigForThread?.(projectMainThreadId, owner.id))
      throw new BotError("CONFLICT", "文件不属于当前桌面 Bot 会话")
    const deferredInspection = inspectOnly === true && supportsBotReader(projectMainThreadId, selectedWork) && isDeferredBotEnabled({
      kind: "bot", botId: owner.id, workId: selectedWork?.id, fairText: true, entry: "bot-private"
    })
    if (!deferredInspection) assertCanAttachWithoutText(maxChars, [id], true)
    const lease = requireThreadMutationLease(threadId)
    const { bot, workspace, work, validate, storageOwner } = context(hostId, botId, undefined, workId, projectMainThreadId)
    const verify = (file: StableFileHandle) => checkAttachmentSource(join(workspace, id), file)
    if (inspectOnly === true) return withBotImagePreview(async () => {
      const validateInspection = () => {
        desktopWindow(event)
        if (!isThreadMutationLeaseCurrent(lease)) throw new BotError("CONFLICT", "工作区已更改，请重新选择附件")
        if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
        if (isVisualDocumentPath(id) || botImageMime(id, 1)) imageWindow(event)
      }
      validateInspection()
      const source = await resolveBotWorkspaceFile(workspace, id)
      const opened = await openStableFileHandle(workspace, source)
      try {
        await verify(opened)
        const size = opened.size
        const filename = basename(id)
        checkChatSource(filename, size)
        const budgetError = attachmentSourceBudgetError([opened], existingBytes)
        if (budgetError) throw new BotError("INVALID_INPUT", budgetError)
        const mime = botImageMime(id, size)
        const endpoint = host.workspaceMentionEndpoint(bot.id, work?.id)
        if (!mime && botImageMime(id, 1))
          throw new BotError("INVALID_INPUT", "请选择非空且不超过 20 MiB 的图片")
        if (mime) {
          validateInspection()
          return { filename, mimeType: mime, size, chars: 0, firstAuthorOffset: null, imageCount: 1, endpoint }
        }
        if (deferredInspection) {
          validateInspection()
          return { filename, mimeType: deferredMime(filename), size, chars: 0,
            firstAuthorOffset: null, imageCount: 0, endpoint, deferredDocument: true }
        }
        const managed = usesManagedWorkAttachmentStorage(storageOwner)
        const path = storageOwner ? join(workAttachmentStorage(workspace, storageOwner, false) ?? workspace, ".bot-deliveries",
          "0".repeat(64), filename) : join(workspace, id)
        const prefix = isPagedChatDocument(filename) ? "" : retainedAttachmentReference(path, managed)
        const prefixLength = prefix ? prefix.length + 2 : 0
        const budget = Math.max(0, maxChars - prefixLength)
        const parsed = await getFileAttachmentParserClient("preview").parse({
          kind: "bytes", fileName: filename, chatFile: true,
          bytes: Uint8Array.from(await readStableFileHandleBounded(opened, MAX_ATTACHMENT_DOCUMENT_BYTES)).buffer
        }, Math.max(1, budget), "bot-mention-preview:" + randomUUID(), false)
        validateInspection()
        if (maxChars === 0 && !parsed?.embeddedImageCount) throw visualOnlyBudgetError()
        if (parsed.fileInfoOnly) return { filename, size, mimeType: parsed.mimeType, fileInfoOnly: true,
          chars: 0, firstAuthorOffset: null, imageCount: 0, endpoint }
        const offset = parsed?.textSource?.firstAuthorOffset
        return { filename, mimeType: parsed?.mimeType ?? "application/octet-stream", size,
          chars: Math.min(maxChars, budget ? prefixLength + parsed.content.length : prefix.length),
          firstAuthorOffset: offset != null && offset < budget ? prefixLength + offset : null,
          imageCount: parsed?.embeddedImageCount ?? 0, endpoint }
      } finally { await opened.handle.close() }
    })
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    event.sender.once("destroyed", cancel)
    try {
      return await withAttachmentStorage(storageOwner, workspace, validate, async batch => {
        signal.throwIfAborted()
        if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
        const source = await resolveBotWorkspaceFile(workspace, id)
        if (botImageMime(id, 1)) {
          const images = new BotImageImportBatch()
          try {
            await images.add(0, basename(id), await readBotImageSelection(workspace, source, signal, verify))
            return images.commit([], inputs => {
              signal.throwIfAborted()
              imageWindow(event)
              if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
              return host.retainImageSelection(bot.id, undefined, work?.id, inputs, projectMainThreadId)
            })[0]
          } finally { await images.close() }
        }
        const root = batch.staging
        const snapshot = await snapshotBotDeliveryFile(root, source, signal, workspace,
          MAX_ATTACHMENT_DOCUMENT_BYTES, undefined, verify)
        const path = storageOwner ? join(batch.storage, relative(batch.staging, snapshot.attachmentPath)) : join(workspace, id)
        const opened = await openStableFileHandle(root, snapshot.attachmentPath)
        const bytes = await readStableFileHandleBounded(opened, MAX_ATTACHMENT_DOCUMENT_BYTES, signal)
          .finally(() => opened.handle.close())
        const attachment = await retainedAttachment({
          target: { id: path, path }, filename: basename(id), size: snapshot.size, maxChars,
          owner: event.sender.id, managed: batch.managed, signal,
          assertVisualInput: () => imageWindow(event), visualOnly: maxChars === 0,
          readBytes: async () => Uint8Array.from(bytes).buffer
        })
        if (attachment.fileInfoOnly || isPagedChatDocument(attachment.filename)) {
          const images = new BotImageImportBatch()
          try {
            await images.addManaged(0, attachment, Uint8Array.from(bytes).buffer)
            signal.throwIfAborted()
            if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
            return images.commit([], inputs => host.retainImageSelection(bot.id, undefined, work?.id, inputs, projectMainThreadId))[0]
          } finally { await images.close() }
        }
        if (attachment.embeddedImageCount) imageWindow(event)
        signal.throwIfAborted()
        if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
        return withBotDeliverySnapshotBatch(
          batch.storage,
          async (publication) => {
            signal.throwIfAborted()
            if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
            const published = await publishStagedBotDeliveryFile(
              publication,
              batch.staging,
              snapshot.attachmentPath,
              signal
            )
            signal.throwIfAborted()
            if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
            return host.retainInputFile(
              bot.id,
              storageOwner
                ? finalSnapshotReference(attachment, published, batch.managed)
                : attachment,
              published,
              work?.id,
              projectMainThreadId
            )
          },
          { staging: batch.staging, sources: [snapshot.attachmentPath], signal }
        )
      }, lease)
    } finally {
      event.sender.removeListener("destroyed", cancel)
    }
  })
  ipcMain.handle(
    "bots:files:attach-bytes",
    async (
      event,
      hostId: unknown,
      botId: unknown,
      values: unknown,
      maxChars: unknown,
      groupId: unknown,
      workId: unknown,
      projectThread?: unknown
    ) => {
      if (
        !Array.isArray(values) ||
        values.length < 1 ||
        values.length > MAX_ATTACHMENT_PICKER_FILES
      )
        throw new BotError("INVALID_INPUT", `一次最多添加 ${MAX_ATTACHMENT_PICKER_FILES} 个文件`)
      if (
        typeof maxChars !== "number" ||
        !Number.isSafeInteger(maxChars) ||
        maxChars < 0 ||
        maxChars > MAX_ATTACHMENT_TOTAL_CHARS
      )
        throw new BotError("INVALID_INPUT", "附件字符预算无效")
      const files = values.map((value) => {
        if (!value || typeof value !== "object") throw new BotError("INVALID_INPUT", "拖入文件无效")
        const { fileName, bytes } = value as { fileName?: unknown; bytes?: unknown }
        if (
          typeof fileName !== "string" ||
          !fileName ||
          fileName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH ||
          /[\0/\\]/.test(fileName) ||
          !(bytes instanceof ArrayBuffer)
        )
          throw new BotError("INVALID_INPUT", "拖入文件无效")
        checkChatSource(fileName.replace(/[. ]+$/, ""), bytes.byteLength)
        return { fileName, bytes }
      })
      const budgetError = attachmentSourceBudgetError(files.map(file => ({ size: file.bytes.byteLength })))
      if (budgetError) throw new BotError("INVALID_INPUT", budgetError)
      const projectMainThreadId = projectThread === undefined ? undefined : botIdentifier(projectThread)
      const { host, bot, workspace, group, work, validate, storageOwner } = context(hostId, botId, groupId, workId, projectMainThreadId)
      if (bot.archived) throw new BotError("CONFLICT", "请先恢复 Bot")
      assertCanAttachWithoutText(maxChars, files.map(file => file.fileName), !work?.source)
      if (!work?.source && files.some(file => botImageMime(file.fileName, file.bytes.byteLength)))
        imageWindow(event)
      attachCleanup(event)
      let remainingChars = maxChars
      const retain = !work?.source
      const assertCurrent = () => {
        if (validate().archived) throw new BotError("CONFLICT", "Bot 已归档")
      }
      const images = new BotImageImportBatch()
      try {
        const storage = group && files.some(file => !botImageMime(file.fileName.replace(/[. ]+$/, ""), file.bytes.byteLength))
          ? await images.createSelectionDirectory() : workspace
        return await withAttachmentStorage(retain ? storageOwner : undefined, storage, validate, async batch => {
          const staged: StagedAttachment[] = []
          for (const [index, { fileName, bytes }] of files.entries()) {
            const imageName = fileName.replace(/[. ]+$/, "")
            if (!work?.source && botImageMime(imageName, 1)) {
              imageWindow(event)
              await images.add(index, imageName, bytes)
              continue
            }
            assertCurrent()
            const item = await stageSelectedAttachment({
              batch, index, name: fileName, maxChars: remainingChars, visualOnly: maxChars === 0,
              owner: event.sender.id, group: Boolean(group), retain, snapshotReference: Boolean(storageOwner && retain),
              assertCurrent, assertVisualInput: work?.source ? undefined : () => imageWindow(event),
              source: { bytes }
            })
            staged.push(item)
            remainingChars -= item.attachment.content.length
          }
          return publishSelection(batch, staged, images, validate, inputs => {
            if (inputs.some(({ attachment }) => attachment.embeddedImageCount ||
                botImageMime(attachment.filename, attachment.size))) imageWindow(event)
            return host.retainImageSelection(bot.id, group, work?.id, inputs, projectMainThreadId)
          })
        })
      } finally { await images.close() }
    }
  )
  registerBotFileJobAdapter((scope, event) => {
    desktopWindow(event)
    const projectMainThreadId = !scope.groupId && !scope.workId && scope.threadId &&
      scope.threadId !== hostFor("local").getBot(scope.botId).threadId ? botIdentifier(scope.threadId) : undefined
    const { host, bot, workspace, group, work, validate, storageOwner } =
      context("local", scope.botId, scope.groupId, scope.workId, projectMainThreadId)
    const threadId = group ? `group-${group}-${bot.id}` : storageOwner?.threadId ?? bot.threadId
    if ((scope.threadId !== undefined && scope.threadId !== threadId) ||
        (work && !isDesktopOrSpaceWork(work)))
      throw new BotError("CONFLICT", "附件不属于当前桌面 Bot 会话")
    const lease = requireThreadMutationLease(threadId)
    const readerSupported = supportsBotReader(projectMainThreadId, work)
    const deferDocuments = readerSupported && isDeferredBotEnabled(scope)
    const session = deferDocuments && resolveSidebarSession(getUserInfo()).session
    const readerOwner = deferDocuments || (readerSupported && scope.entry && scope.entry !== "bot-new" && !scope.previewOnly)
      ? botReaderOwner() : undefined
    const assertOwner = () => {
      desktopWindow(event)
      if (deferDocuments && (!readerOwner || !isDeferredBotEnabled(scope) ||
          resolveSidebarSession(getUserInfo()).session !== session))
        throw new BotError("CONFLICT", "附件授权已变化，请重新添加。")
      const current = validate()
      if (current.archived || current.deleting || !isThreadMutationLeaseCurrent(lease))
        throw new BotError("CONFLICT", "附件所属会话或工作区已变更，请重新选择")
      if (projectMainThreadId) return // validate() already verified this exact project thread and workspace.
      const currentWork = work && host.getWork(bot.id, work.id)
      if (currentWork && (!isDesktopOrSpaceWork(currentWork) || currentWork.audienceKey !== work?.audienceKey ||
          currentWork.threadId !== threadId || currentWork.workspace?.path !== work?.workspace?.path))
        throw new BotError("CONFLICT", "工作区已变更，请重新选择附件")
      const currentThread = prepareBotThread(current, group
        ? { threadId, origin: { kind: "group", groupId: group, messageId: "files" } }
        : work ? { threadId, origin: { kind: "user" } } : undefined, currentWork, undefined, true)
      if (currentThread !== workspace) throw new BotError("CONFLICT", "工作区已变更，请重新选择附件")
    }
    assertOwner()
    const lookupDraftInput = (id: string) => {
      assertOwner()
      imageWindow(event)
      return host.desktopAttachmentPreviewInput(bot.id, botIdentifier(id), group, work?.id, undefined, projectMainThreadId)
    }
    return {
      receiptOwner: { threadId, workspacePath: workspace, incarnation: lease.incarnation },
      deferDocuments,
      releaseBotDraft: id => host.releaseBotDraft(id),
      botSessionLive() {
        try { return resolveSidebarSession(getUserInfo()).session === session }
        catch { return false }
      },
      async loadBotPreview(id) {
        const input = lookupDraftInput(id)
        const file = input.attachment
        if (!deferDocuments || !file?.deferredDocument || file.botDocumentVersion !== 2 ||
            file.selection || file.selectionEntry !== scope.entry || !readerOwner ||
            !matchesReader(input, readerOwner) || input.id !== id)
          throw new BotError("CONFLICT", "附件已不属于当前会话")
        return new Uint8Array(await readVerifiedBotInput(input))
      },
      assertCurrent: assertOwner,
      qaRecipient(recipient) {
        assertOwner()
        host.assertDesktopReaderReady()
        const target = recipient ?? bot.id
        const room = group && host.getGroup(group)
        const member = host.getBot(target)
        const current = work && host.getWork(bot.id, work.id)
        if (member.archived || member.deleting || member.hostId !== "local" ||
            (room ? room.deleting || !room.memberIds.includes(target) || !room.memberIds.includes(bot.id)
              : target !== bot.id) ||
            (current && (!current.userControl || current.userControl.stopping ||
              current.deletionCommitted || current.deletionPending || current.source ||
              current.audienceKey !== "desktop" ||
              (current.conversation && current.conversation.state !== "bound"))))
          throw new Error("请检查当前 Bot 成员和会话控制权")
        return { name: member.name }
      },
      assertPreviewInput(id) {
        if (!id || !lookupDraftInput(id)) throw new BotError("CONFLICT", "附件已不属于当前会话")
      },
      textBudget: images => host.attachmentTextBudget(bot.id, group, work?.id, images, scope.userTextChars),
      measureDraftImages: (ids, signal) => measureBotDraftImages(ids, lookupDraftInput,
        (file, sizes) => host.rememberPreviewSizes(file, sizes), signal),
      draftImages: ids => {
        let bytes = 0, count = 0
        const missing: string[] = []
        for (const id of ids) {
          const file = lookupDraftInput(id)
          count += botInputImageCount(file)
          const sizes = storedBotFigureSizes(file)
          if (sizes) bytes += sizes.reduce((sum, size) => sum + size, 0)
          else missing.push(id)
        }
        return { count, bytes, missing }
      },
      workspaceSource: async value => {
        assertOwner()
        if (group || scope.threadId !== threadId)
          throw new BotError("INVALID_INPUT", "文件引用不属于此 Bot 工作区")
        const id = fileId(value)
        return { root: workspace, path: await resolveBotWorkspaceFile(workspace, id), originalPath: join(workspace, id) }
      },
      async run({ item, filename: sourceName, bytes, maxLength, signal, assertCurrent, jobToken, textLimitWithImages, fairText, selectionEntry, onPreview }) {
        const check = () => { signal.throwIfAborted(); assertCurrent(); assertOwner() }
        check()
        const filename = item.source.kind === "bytes" ? botImportFilename(sourceName) : sourceName
        const name = botImportFilename(filename)
        checkChatSource(filename, bytes.byteLength)
        assertCanAttachWithoutText(maxLength, [filename], true)
        const directImage = !!botImageMime(filename, 1)
        const deferred = deferDocuments && selectionEntry && !directImage
        const infoOnly = deferred && infoOnlyChatFile(new Uint8Array(bytes), extname(filename).toLowerCase())
        // Classify before choosing storage. A metadata-only receipt must never create
        // a workspace copy. The parser takes ownership of its transfer buffer.
        const document = !deferred && !directImage && !isVisualDocumentPath(filename) && !/\.xls$/i.test(filename)
          ? await getFileAttachmentParserClient().parse({
              kind: "bytes", fileName: filename, bytes: bytes.slice(0), chatFile: true, fairText,
              ...(selectionEntry ? { localExcerpt: true as const } : {})
            }, maxLength, "bot-file-job:" + jobToken, false, signal, onPreview)
          : undefined
        check()
        // A later selection may narrow the upload. Do not publish a workspace copy first.
        const privateInput = !!selectionEntry || directImage || !!group ||
          isPagedChatDocument(filename) || !!document?.fileInfoOnly
        const locked = <T>(op: () => Promise<T>): Promise<T> => storageOwner
          ? withThreadMutationLeaseLock(lease, async () => { check(); return op() }) : op()
        const managed = usesManagedWorkAttachmentStorage(storageOwner)
        const storage = privateInput ? await managedRoot(true)
          : await locked(async () => workAttachmentStorage(workspace, storageOwner) ?? workspace)
        // Keep the existing receipt and recovery transaction, with no original bytes for metadata.
        const prepared = await prepareBotFileJob(jobToken, storage, name, infoOnly ? new ArrayBuffer(0) : bytes,
          { privateInput, editable: !privateInput && !managed && item.source.kind !== "workspace" }, signal)
        const reference = privateInput ? "" : storageOwner ? prepared.snapshot : item.source.kind === "workspace"
          ? join(workspace, item.source.filePath) : prepared.editableId
        let attachment: FileAttachment
        if (deferred) {
          attachment = { filename, filePath: "", size: bytes.byteLength, content: "", truncated: false,
            textSource: { firstAuthorOffset: null }, ...(infoOnly
              ? { fileInfoOnly: true, mimeType: "application/octet-stream" }
              : { mimeType: deferredMime(filename), botDocumentVersion: 2, fairText: true,
                  selectionEntry, deferredDocument: true, botInlineReader: readerOwner!(deferredReaderKey(prepared.inputId, filename)) }) }
        } else if (document?.fileInfoOnly) {
          attachment = { ...document, filename, filePath: "" }
        } else if (directImage) {
          check()
          imageWindow(event)
          const mimeType = botImageMime(filename, bytes.byteLength)
          if (!mimeType) throw new Error("请选择非空且不超过 20 MiB 的 PNG、JPEG 或 WebP 图片")
          const { normalizedBytes } = await decodeChatImage(filename, bytes, undefined, signal)
          attachment = { filename, filePath: "", mimeType, size: prepared.size, content: "", truncated: false,
            ...(deferDocuments ? { askOnEmpty: true as const } : {}),
            textSource: { firstAuthorOffset: null }, previewImageBytes: [normalizedBytes] }
        } else {
          attachment = await retainedAttachment({
            target: { id: reference, path: prepared.path }, filename, size: prepared.size, maxChars: maxLength,
            owner: event.sender.id, signal, lane: "bot-file-job:" + jobToken, onPreview, managed, privateGroupInput: privateInput || fairText,
            localExcerpt: selectionEntry ? true : undefined,
            visualOnly: maxLength === 0, assertVisualInput: () => { check(); imageWindow(event) },
            ...(document
              ? { readText: async (budget: number) => fitDocumentExcerpt(document, budget) }
              : { readBytes: async () => bytes })
          })
          if (fairText && !attachment.fileInfoOnly) attachment.fairText = true
          if (selectionEntry && !attachment.fileInfoOnly) {
            attachment.selectionEntry = selectionEntry
            attachment.botDocumentVersion = 1
            attachment.botInlineReader = readerOwner?.(prepared.inputId)
          }
          if (textLimitWithImages && attachment.embeddedImageCount) {
            const limit = await textLimitWithImages(attachment.embeddedImageCount)
            const prefix = reference ? retainedAttachmentReference(reference, managed).length : 0
            attachment = fitDocumentExcerpt(attachment, limit < prefix ? 0 : limit)
          }
        }
        return locked(async () => {
          await prepared.publish(check)
          const file = host.retainImageSelection(bot.id, group, work?.id, [{ attachment, path: prepared.snapshot,
            inputId: prepared.inputId }], projectMainThreadId)[0]
          return file.deferredDocument && selectionEntry
            ? { ...file, selection: { entry: selectionEntry, text: "auto" as const, figures: [] } } : file
        })
      },
      recoverUnaccepted: job => recoverUnacceptedBotFileJob(job, host),
      async rollback() { /* releasePending rolls back the registered input, including incomplete imports. */ }
    }
  })
  const exportFile = async (
    event: IpcMainInvokeEvent,
    workspace: string,
    id: unknown,
    validate: () => unknown,
    suggestedName?: unknown,
    validateLive?: () => Promise<void>
  ) => {
    if (suggestedName !== undefined &&
        (typeof suggestedName !== "string" || !suggestedName ||
          suggestedName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH ||
          suggestedName === "." || suggestedName === ".." || /[\0/\\]/.test(suggestedName)))
      throw new BotError("INVALID_INPUT", "保存文件名无效")
    if (validateLive) await validateLive()
    const source = await resolveBotWorkspaceFile(workspace, fileId(id), { allowAbsolute: true })
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) throw new Error("操作窗口已关闭")
    const destination = await dialog.showSaveDialog(window, {
      title: "保存工作成果",
      defaultPath: typeof suggestedName === "string" ? suggestedName : basename(source)
    })
    if (destination.canceled || !destination.filePath) return false
    if (validateLive) await validateLive()
    validate()
    await exportBotFile(workspace, source, destination.filePath)
    return true
  }
  const desktopWindow = (event: IpcMainInvokeEvent) => {
    const window = event.senderFrame && event.senderFrame === event.sender.mainFrame
      ? BrowserWindow.fromWebContents(event.sender) : null
    if (!window) throw new BotError("CONFLICT", "此操作仅支持本机桌面窗口")
    return window
  }
  const imageWindow = (event: IpcMainInvokeEvent) =>
    getMainWindow ? assertChatAttachmentWindow(event, getMainWindow) : desktopWindow(event)
  ipcMain.handle("bots:im:files:list", (event, hostId, target, next) => {
    imageWindow(event)
    const { workspace, validate } = imFileContext(hostFor(hostId), target)
    return listFiles(event, workspace, next, () => { imageWindow(event); validate() })
  })
  ipcMain.handle("bots:im:files:preview", async (event, hostId, target, id) => {
    imageWindow(event)
    const { scope, workspace, validate } = imFileContext(hostFor(hostId), target)
    const filePath = await imLibraryPath(workspace, fileId(id))
    imageWindow(event)
    validate()
    attachCleanup(event)
    // The grant registry reuses a scope. Opening a second file must not retarget an earlier grant.
    const key = createHash("sha256").update(JSON.stringify([scope, filePath])).digest("hex")
    const grant = issueExternalFileReadGrant(workspace, event.sender.id, [relative(workspace, filePath)],
      `bot-im-file:${key}`, { ownerThreadId: scope.threadId })
    if ("error" in grant) throw new BotError("CONFLICT", grant.error)
    return { filePath, grant: grant.grant }
  })
  ipcMain.handle("bots:im:files:export", async (event, hostId, target, id) => {
    imageWindow(event)
    const { workspace, validate } = imFileContext(hostFor(hostId), target)
    const path = await imLibraryPath(workspace, fileId(id))
    return exportFile(event, workspace, path, () => { imageWindow(event); validate() })
  })
  ipcMain.handle("bots:im:files:import", (event, hostId, target) => {
    imageWindow(event)
    const scope = parseImFileScope(target)
    return importFiles(event, hostId, scope.botId, { asAttachments: false, imLibrary: scope })
  })
  ipcMain.handle("bots:im:files:send", (event, hostId, target, source) => {
    imageWindow(event)
    return sendImGroupFile(hostFor(hostId), target, source, () => imageWindow(event))
  })
  ipcMain.handle("bots:im:files:statuses", (event, hostId, target, files, callId) => {
    imageWindow(event)
    if (!Array.isArray(files) || files.length > 8 || typeof callId !== "string" || !callId || callId.length > 40000)
      throw new BotError("INVALID_INPUT", "附件交付标识无效")
    return hostFor(hostId).imGroupFileStatuses(parseImFileScope(target), files.map(file => ({
      filePath: fileId(file?.filePath), attachmentPath: fileId(file?.attachmentPath)
    })), callId)
  })
  const readImagePreview = (event: IpcMainInvokeEvent, read: () => Promise<DraftAttachmentImage[]>) => {
    imageWindow(event)
    return withBotImagePreview(async () => {
      imageWindow(event)
      const images = await read()
      imageWindow(event)
      return images
    })
  }
  const previewInputs = (files: BotInputFile[]) => {
    if (files.some(file => file.attachment?.botDocumentVersion === 2)) {
      const owner = botReaderOwner()
      if (!owner || files.some(file => file.attachment?.botDocumentVersion === 2 &&
          !matchesReader(file, owner)))
        throw new BotError("CONFLICT", "消息附件不属于当前用户")
    }
    return files
  }
  ipcMain.handle("bots:files:preview-document", (event, hostId, scope: BotPreviewScope, query: SentDocumentQuery) => {
    imageWindow(event)
    return previewBotDocument(() => {
      imageWindow(event)
      const host = hostFor(hostId)
      if (scope?.kind === "group-message")
        return previewInputs(host.groupMessageImageInputs(botIdentifier(scope.groupId), botIdentifier(scope.messageId), "document"))
      if (scope?.kind !== "message") throw new BotError("INVALID_INPUT", "无效的消息文档预览来源")
      const work = scope.workId === undefined ? undefined : botIdentifier(scope.workId)
      return previewInputs(host.desktopMessagePreviewInputs(botIdentifier(scope.botId), botIdentifier(scope.messageId), work, "document",
        scope.projectMainThreadId === undefined ? undefined : botIdentifier(scope.projectMainThreadId)))
    }, query)
  })
  ipcMain.handle("bots:files:preview-figures", (event, hostId, scope: BotPreviewScope, query: PreviewQuery) => {
    imageWindow(event)
    return previewBotFigures(() => {
      imageWindow(event)
      const host = hostFor(hostId)
      if (scope?.kind === "group-message")
        return previewInputs(host.groupMessageImageInputs(botIdentifier(scope.groupId), botIdentifier(scope.messageId)))
      const work = scope?.workId === undefined ? undefined : botIdentifier(scope.workId)
      const project = scope?.projectMainThreadId === undefined ? undefined : botIdentifier(scope.projectMainThreadId)
      if (scope?.kind === "message")
        return previewInputs(host.desktopMessagePreviewInputs(botIdentifier(scope.botId), botIdentifier(scope.messageId), work, undefined, project))
      if (scope?.kind !== "draft") throw new BotError("INVALID_INPUT", "无效的附件预览来源")
      const group = scope.groupId === undefined ? undefined : botIdentifier(scope.groupId)
      if (group && work) throw new BotError("INVALID_INPUT", "工作与群会话不能混用")
      return previewInputs([host.desktopAttachmentPreviewInput(botIdentifier(scope.botId), botIdentifier(scope.inputId), group, work, undefined, project)])
    }, query, (file, sizes) => hostFor(hostId).rememberPreviewSizes(file, sizes), scope?.kind === "draft")
  })
  ipcMain.handle("bots:files:read-group-message-images", async (
    event, hostId: unknown, group: unknown, message: unknown
  ) => readImagePreview(event, async () => {
    const host = hostFor(hostId)
    const groupId = botIdentifier(group), messageId = botIdentifier(message)
    const lookup = () => previewInputs(host.groupMessageImageInputs(groupId, messageId))
    const files = lookup()
    const images = await readBotMessageImages(files)
    const current = lookup()
    if (current.length !== files.length || current.some((file, i) =>
      file.id !== files[i].id || file.file.filePath !== files[i].file.filePath))
      throw new BotError("CONFLICT", "群消息附件已变更")
    return images
  }))
  ipcMain.handle("bots:files:read-attachment-images", async (
    event, hostId: unknown, botId: unknown, input: unknown, groupId?: unknown, workId?: unknown, messageId?: unknown
  ) => readImagePreview(event, async () => {
    const host = hostFor(hostId)
    const bot = botIdentifier(botId), inputId = botIdentifier(input)
    const group = groupId === undefined ? undefined : botIdentifier(groupId)
    const work = workId === undefined ? undefined : botIdentifier(workId)
    if (group && work) throw new BotError("INVALID_INPUT", "工作与群会话不能混用")
    const message = messageId === undefined ? undefined : botIdentifier(messageId)
    if (group && message) throw new BotError("INVALID_INPUT", "请通过群消息预览群图片")
    const lookup = () => previewInputs([host.desktopAttachmentPreviewInput(bot, inputId, group, work, message)])[0]
    const file = lookup()
    if (message) {
      if (!botInputImageCount(file)) return []
      return readBotMessageAttachmentImages(() => {
        imageWindow(event)
        return previewInputs(host.desktopMessagePreviewInputs(bot, message, work))
      }, inputId, (original, sizes) => host.rememberPreviewSizes(original, sizes))
    }
    const images = await readBotAttachmentImages(file, "bot-attachment-preview:" + inputId)
    if (JSON.stringify(lookup()) !== JSON.stringify(file))
      throw new BotError("CONFLICT", "附件已变更，请重新添加")
    return images
  }))
  ipcMain.handle("bots:files:authorize-delivery", async (event, hostId: unknown, input: unknown) => {
    desktopWindow(event)
    const host = hostFor(hostId)
    const source = parseBotDeliveredFileSource(input)
    const receipt = readDesktopBotDelivery(host, source)
    if (receipt.file.attachmentRoot) {
      const opened = await openStableFileHandle(receipt.root, receipt.path)
      try {
        if (opened.filePath !== receipt.path || opened.size !== receipt.file.size)
          throw new BotError("CONFLICT", "原交付附件的字节已变化。")
      } finally {
        await opened.handle.close()
      }
    }
    // Managed snapshots are writable by the local user too. Authorize the same
    // bytes that formal export validates, not merely the same path and length.
    if (await hashBotFile(receipt.root, receipt.path, new AbortController().signal) !== receipt.digest) {
      throw new BotError("CONFLICT", "原交付附件的字节已变化。")
    }
    desktopWindow(event)
    const current = revalidateDesktopBotDelivery(host, source, receipt)
    attachCleanup(event)
    const scope = createHash("sha256").update(JSON.stringify([receipt.receiptKey, source])).digest("hex")
    const issuedAt = Date.now()
    const authorization = issueExternalFileReadGrant(receipt.root, event.sender.id,
      [relative(receipt.root, receipt.path)], `bot-delivery:${scope}`)
    if ("error" in authorization) throw new BotError("CONFLICT", authorization.error)
    return {
      filePath: receipt.path,
      grant: authorization.grant,
      expiresAt: issuedAt + EXTERNAL_FILE_READ_GRANT_TTL_MS,
      ...(current.markdownWorkspace ? { markdownBasePath: current.file.filePath } : {})
    }
  })
  ipcMain.handle("bots:files:export-delivery", async (event, hostId: unknown, input: unknown) => {
    const window = desktopWindow(event)
    const host = hostFor(hostId)
    const source = parseBotDeliveredFileSource(input)
    const receipt = readDesktopBotDelivery(host, source)
    const destination = await dialog.showSaveDialog(window, {
      title: "保存工作成果",
      defaultPath: basename(receipt.path)
    })
    if (destination.canceled || !destination.filePath) return false
    const beforeCommit = () => {
      desktopWindow(event)
      revalidateDesktopBotDelivery(host, source, receipt)
    }
    beforeCommit()
    await exportBotFile(receipt.root, receipt.path, destination.filePath, undefined, {
      digest: receipt.digest, size: receipt.file.size, beforeCommit
    })
    return true
  })
  ipcMain.handle("bots:files:export-im-delivery", async (event, hostId, botId, bindingId, receiptId, snapshot) => {
    const window = desktopWindow(event)
    const host = hostFor(hostId)
    const bot = botIdentifier(botId), binding = botIdentifier(bindingId), receipt = botImExternalId(receiptId)
    const path = fileId(snapshot)
    const read = () => host.imDeliveredFile(bot, binding, receipt, path)
    const file = read()
    const digest = basename(dirname(path)), directory = dirname(dirname(path))
    if (basename(directory) !== ".bot-deliveries" || !/^[a-f0-9]{64}$/.test(digest))
      throw new BotError("CONFLICT", "此附件没有可验证的交付副本。")
    const root = botSnapshotSourceRoot(file, dirname(directory))
    const destination = await dialog.showSaveDialog(window, { title: "保存工作成果", defaultPath: basename(path) })
    if (destination.canceled || !destination.filePath) return false
    const beforeCommit = () => {
      desktopWindow(event)
      const current = read()
      if (current.size !== file.size || botSnapshotSourceRoot(current, dirname(directory)) !== root)
        throw new BotError("CONFLICT", "附件已变化，请重新打开。")
    }
    beforeCommit()
    await exportBotFile(root, path, destination.filePath, undefined, { digest, size: file.size, beforeCommit })
    return true
  })
  const groupContext = (hostId: unknown, groupId: unknown) => {
    const host = hostFor(hostId),
      group = botIdentifier(groupId)
    const validate = () => host.getGroup(group)
    validate()
    const workspace = botDirectory(
      join(getCmbCoworkAgentDataRoot(), "bots"),
      "workspaces",
      `group-${group}`
    )
    return { workspace, validate }
  }
  ipcMain.handle(
    "bots:files:group-workspace",
    (_event, hostId: unknown, groupId: unknown) => groupContext(hostId, groupId).workspace
  )
  ipcMain.handle(
    "bots:files:list-group",
    (event, hostId: unknown, groupId: unknown, next: unknown) => {
      const { workspace, validate } = groupContext(hostId, groupId)
      return listFiles(event, workspace, next, validate)
    }
  )
  ipcMain.handle(
    "bots:files:export-group",
    async (event, hostId: unknown, groupId: unknown, id: unknown, suggestedName?: unknown) => {
      const { workspace, validate } = groupContext(hostId, groupId)
      return exportFile(event, workspace, id, validate, suggestedName)
    }
  )
  ipcMain.handle(
    "bots:files:export-im",
    async (
      event,
      hostId: unknown,
      botId: unknown,
      conversationId: unknown,
      id: unknown,
      workId?: unknown,
      suggestedName?: unknown
    ) => {
      const host = hostFor(hostId),
        bot = botIdentifier(botId),
        bindingId = botIdentifier(conversationId)
      const workKey = workId === undefined ? undefined : botIdentifier(workId)
      const defaultWorkspace = botDirectory(
        join(getCmbCoworkAgentDataRoot(), "bots"),
        "workspaces",
        `mock-${bindingId}`
      )
      const validate = () => {
        host.getBot(bot)
        const route = host.imGateway.binding(bindingId)
        if (!route || route.binding.botId !== bot || route.binding.kind !== "group")
          throw new BotError("NOT_FOUND", "招乎群会话不存在")
        if (workKey) {
          const work = host.getWork(bot, workKey)
          if (
            work.botId !== bot ||
            work.source?.transport !== "im" ||
            work.source.bindingId !== bindingId ||
            work.source.personal
          )
            throw new BotError("NOT_FOUND", "任务不属于当前 Bot 和招乎群")
          // Read the host-pinned directory, never a workspace supplied by the renderer.
          return work.workspace?.path ?? defaultWorkspace
        }
        return defaultWorkspace
      }
      // Local retained history remains readable after revoke; this grants no IM execution.
      const workspace = validate()
      return exportFile(event, workspace, id, () => {
        if (validate() !== workspace)
          throw new BotError("CONFLICT", "任务工作目录已变化，请重新打开附件")
      }, suggestedName)
    }
  )
  ipcMain.handle(
    "bots:files:export",
    async (
      event,
      hostId: unknown,
      botId: unknown,
      id: unknown,
      groupId: unknown,
      workId: unknown,
      suggestedName?: unknown,
      projectThread?: unknown
    ) => {
      const { workspace, validate, validateLive } = context(hostId, botId, groupId, workId, libraryThread(event, projectThread), "library")
      return exportFile(event, workspace, id, validate, suggestedName, validateLive)
    }
  )
  ipcMain.handle(
    "bots:files:share",
    async (
      _event,
      hostId: unknown,
      botId: unknown,
      id: unknown,
      targetId: unknown,
      groupId: unknown,
      workId: unknown
    ) => {
      const {
        host,
        bot: sourceBot,
        workspace,
        group,
        validate
      } = context(hostId, botId, groupId, workId)
      const targetBot = host.getBot(botIdentifier(targetId))
      if (targetBot.archived || (!group && sourceBot.id === targetBot.id))
        throw new BotError("CONFLICT", "请选择另一个未归档的 Bot")
      const source = await resolveBotWorkspaceFile(workspace, fileId(id))
      const target = await botImportDestination(prepareBotThread(targetBot), source)
      validate()
      if (host.getBot(targetBot.id).archived) throw new BotError("CONFLICT", "目标 Bot 已归档")
      await copyBotFile(workspace, source, target.path)
      return target.id
    }
  )
}
