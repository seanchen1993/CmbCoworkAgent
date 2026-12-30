import { getDb } from "./db"
import { captureDeferredRegistration, DesktopQuestions } from "./desktop-reader/controller"
import { infoOnlyChatFile } from "./chat-document"
import { BotDraftPreviews } from "./bots/deferred-preview"
import type { PreviewPixels } from "../shared/attachment-preview"
import { fileJobReceiptScope, matchFileJobHandoffs, registerPendingDesignAsset, type FileJobReceiptOwner, type PendingFileJob } from "./db/file-job-receipts"
import { acceptFileJobs, beginFileJob, recoverPendingFileJobs, rollbackPendingFileJob } from "./file-job-recovery"
import { assertImageInputOwner, draftChatImageBytes, discardChatDraftImage, getChatImageSize, stageChatImage } from "./chat-images"
import { captureOrdinaryImageDraft, stageOrdinaryDocument } from "./workspace-chat-image"
import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { fitDocumentExcerpt } from "./attachment-allocation"
import { allocateDeferred, type DeliveryBudget } from "./deferred-allocation"
import { DraftTextCandidates } from "./draft-text-candidates"
import { pendingDocumentPreviews } from "./sent-document"
import { DraftDocumentSnapshots } from "./draft-document-snapshots"
import { draftExcerpts, enabledSelectionEntry, isDeferredDocumentEnabled } from "./draft-excerpts"
import { searchDraft } from "./draft-search"
import type { CaptureDraftPreview } from "./file-attachment-parser/protocol"
import { ordinaryDocumentSeal } from "./ordinary-attachment-provenance"
import { validateOrdinaryAttachmentInputs } from "../shared/ordinary-attachment-delivery"
import { attachmentVisualCount } from "../shared/attachment-delivery"
import { threadIncarnationKey } from "../shared/thread-incarnation"
import path from "node:path"
import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { FileJobManager, missingFigureBytes, validateFileJobBudget, type ObservedFileJobBudget, type PreparedFileJob } from "./file-job-manager"
import type { DraftDocumentSnapshot, DraftExcerpt, FileJobBudget, FileJobItem, FileJobScope, FileJobTicket } from "../shared/file-jobs"
import { attachmentImages, isChatImagePath, attachmentFileLimitError, DEFAULT_ATTACHMENT_TOTAL_CHARS,
  chatDocumentMime,
  MAX_ATTACHMENT_PICKER_FILES, type FileAttachment, type AttachmentFileSelectionResult } from "../shared/file-attachment"
import { fingerprint, rememberOrigin, draftOrigin, canPreviewOriginal, sentOrigin, botOrigin,
  readPreviewOriginal, originalDraftMatches } from "./preview-origin"
import { localFilePreview } from "./workspace-file-preview/local-file"
import { withPreviewRead } from "./attachment-preview"
import { openStableFileHandle, readStableFileHandleBounded } from "./services/stable-file-handle"
import { assertChatAttachmentWindow } from "./ipc/chat-attachment-window"
import { normalizeGitWorkspacePathKey } from "../shared/workspace-path"
import { assertOriginalContent } from "./services/market-content"
import { designAttachmentImageBytes, stageDesignAttachment, releaseDesignAttachment, type DesignAttachmentScope } from "./services/design/design-attachment-store"

type BotScope = Extract<FileJobScope, { kind: "bot" }>
type DesignScope = Extract<FileJobScope, { kind: "design" | "design-draft" }>
type Location = { root: string; path: string }

export { fitDocumentExcerpt } from "./attachment-allocation"

export interface FileJobAdapter {
  receiptOwner: FileJobReceiptOwner
  deferDocuments?: boolean
  qaRecipient?(recipient?: string): {
    name: string
  }
  seal?(file: FileAttachment): string
  assertCurrent(): void
  assertPreviewInput?(id: string | undefined): void
  loadBotPreview?(id: string): Promise<Uint8Array>
  releaseBotDraft?(id: string): Promise<void>
  botSessionLive?(): boolean
  textBudget?(images: number): number | Promise<number>
  textPlan?(images: number): Promise<DeliveryBudget>
  draftImages?(ids: string[]): { count: number; bytes: number; missing?: string[] }
  measureDraftImages?(ids: string[], signal: AbortSignal): Promise<void>
  workspaceSource(filePath: string): Promise<Location>
  recoverUnaccepted?(job: PendingFileJob): Promise<void>
  run(request: { item: FileJobItem; filename: string; bytes: ArrayBuffer; maxLength: number; jobToken: string;
    fairText?: true
    selectionEntry?: FileJobScope["entry"]
    onPreview?: CaptureDraftPreview
    textLimitWithImages?: (newImages: number) => Promise<number>;
    signal: AbortSignal; assertCurrent(): void }): Promise<FileAttachment>
  rollback(file: FileAttachment): Promise<void>
}

let captureBot: ((scope: BotScope, event: IpcMainInvokeEvent) => FileJobAdapter) | undefined
export function registerBotFileJobAdapter(capture: NonNullable<typeof captureBot>) { captureBot = capture }

function designAttachmentScope(scope: DesignScope): DesignAttachmentScope {
  return scope.kind === "design"
    ? { kind: "design", id: scope.designSessionId }
    : { kind: "design-draft", id: scope.draftId }
}

function captureDesignFileJobAdapter(scope: DesignScope, _event: IpcMainInvokeEvent, checkWindow: () => void): FileJobAdapter {
  const attachmentScope = designAttachmentScope(scope)
  const pseudoId = scope.kind === "design" ? scope.designSessionId : scope.draftId
  const owner = scope.kind === "design" ? { designSessionId: scope.designSessionId } : { draftId: scope.draftId }
  return {
    receiptOwner: {
      threadId: `${scope.kind}:${pseudoId}`,
      workspacePath: scope.kind === "design" ? scope.workspacePath : scope.workspacePath ?? null,
      incarnation: { token: `${scope.kind}:${pseudoId}`, legacyCreatedAt: 0 },
      kind: scope.kind,
      ...owner
    },
    assertCurrent: () => checkWindow(),
    draftImages: ids => designAttachmentImageBytes(attachmentScope, ids),
    async workspaceSource(filePath) {
      throw new Error(`设计附件不允许使用工作区路径：${filePath}`)
    },
    async run({ item, filename, bytes, maxLength, signal, assertCurrent, jobToken, textLimitWithImages, fairText, onPreview }) {
      assertCurrent()
      if (isChatImagePath(filename)) {
        const parsed: FileAttachment = {
          filename, filePath: "", content: "", mimeType: "image/webp", size: bytes.byteLength,
          truncated: false
        }
        const staged = await stageDesignAttachment(attachmentScope, filename, bytes, { ...parsed, image: undefined }, [], item.attachmentId)
        if (jobToken && staged.attachmentId) registerPendingDesignAsset(getDb(), jobToken, staged.attachmentId)
        return staged
      }
      if (maxLength <= 0) throw new Error("附件正文额度已用尽，请减少附件或切换模型后重试")
      const { getFileAttachmentParserClient } = await import("./file-attachment-parser/client")
      const parsed = await getFileAttachmentParserClient().parse({
        // The parser transfers source.bytes to its worker. Keep the original bytes for attachment storage.
        kind: "bytes", fileName: filename, bytes: bytes.slice(0), chatFile: true, fairText,
        ...(scope.kind === "design" || scope.kind === "design-draft"
          ? { allowHtmlSource: true as const }
          : {})
      }, maxLength || 1, "design-file-job:" + randomUUID(), true, signal, onPreview)
      assertCurrent()
      const fitted = textLimitWithImages && parsed.embeddedImageCount
        ? fitDocumentExcerpt(parsed, await textLimitWithImages(parsed.embeddedImageCount))
        : parsed
      const staged = await stageDesignAttachment(attachmentScope, filename, bytes, fitted, parsed.documentImages ?? [], item.attachmentId)
      if (jobToken && staged.attachmentId) registerPendingDesignAsset(getDb(), jobToken, staged.attachmentId)
      return staged
    },
    async rollback(file) {
      if (file.attachmentId) await releaseDesignAttachment(attachmentScope, file.attachmentId)
    }
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\0")
}

function fileAuthorityScope(draft: string, scope: FileJobScope) {
  if (scope.kind === "bot") return JSON.stringify([draft, scope.botId, scope.threadId])
  if (scope.kind === "design") return JSON.stringify([draft, "design", scope.designSessionId])
  if (scope.kind === "design-draft") return JSON.stringify([draft, "design-draft", scope.draftId])
  return draft
}

function registrationKey(owner: number, scope: FileJobScope) {
  if (scope?.previewOnly !== undefined || (scope?.fairText !== undefined && scope.fairText !== true))
    throw new Error("附件注册参数无效")
  return scopeKey(owner, scope)
}

function scopeKey(owner: number, scope: FileJobScope) {
  if ((scope?.modelId !== undefined && !validId(scope.modelId)) ||
      [scope?.usedInputTokens, scope?.userTextChars].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)))
    throw new Error("附件上下文信息无效")
  if (scope?.kind === "thread" && validId(scope.threadId) &&
      (scope.workspacePath === null || typeof scope.workspacePath === "string" && scope.workspacePath.length <= 32768))
    return JSON.stringify([owner, "thread", scope.threadId, normalizeGitWorkspacePathKey(scope.workspacePath ?? "")])
  if (scope?.kind === "bot" && validId(scope.botId) && [scope.groupId, scope.workId, scope.threadId]
    .every(id => id === undefined || validId(id)) && !(scope.groupId && scope.workId)) {
    // A group draft has one budget even when a different member handles the import.
    return JSON.stringify([owner, "bot", scope.groupId ?? scope.botId, scope.workId ?? (scope.groupId ? null : scope.threadId ?? null), !!scope.groupId])
  }
  if (scope?.kind === "design" && validId(scope.designSessionId) &&
      (scope.workspacePath === null || typeof scope.workspacePath === "string" && scope.workspacePath.length <= 32768))
    return JSON.stringify([owner, "design", scope.designSessionId, normalizeGitWorkspacePathKey(scope.workspacePath ?? "")])
  if (scope?.kind === "design-draft" && validId(scope.draftId) &&
      (scope.workspacePath === undefined || scope.workspacePath === null || typeof scope.workspacePath === "string" && scope.workspacePath.length <= 32768))
    return JSON.stringify([owner, "design-draft", scope.draftId, normalizeGitWorkspacePathKey(scope.workspacePath ?? "")])
  throw new Error("附件草稿归属无效")
}

function captureAdapter(scope: FileJobScope, event: IpcMainInvokeEvent, checkWindow: () => void): FileJobAdapter {
  checkWindow()
  if (scope.kind === "bot") {
    if (!captureBot) throw new Error("Bot 文件入口不可用")
    return captureBot(scope, event)
  }
  if (scope.kind === "design" || scope.kind === "design-draft") return captureDesignFileJobAdapter(scope, event, checkWindow)
  const draft = captureOrdinaryImageDraft(scope.threadId, scope.workspacePath, checkWindow)
  const threadId = scope.threadId
  const deferredCheck = isDeferredDocumentEnabled(scope) ? captureDeferredRegistration(scope, draft) : undefined
  return {
    receiptOwner: { threadId, workspacePath: draft.root, incarnation: draft.identity },
    seal: file => ordinaryDocumentSeal(threadId, draft, file),
    deferDocuments: !!deferredCheck,
    assertCurrent: deferredCheck ?? draft.assertCurrent,
    async textBudget(images) { return (await this.textPlan!(images)).chars },
    async textPlan(images) {
      const { ordinaryAttachmentTextBudget } = await import("./ordinary-attachment-delivery")
      return ordinaryAttachmentTextBudget(threadId, draft, scope, images)
    },
    draftImages: ids => ({ count: ids.length, bytes: draftChatImageBytes(threadId, ids) }),
    async workspaceSource(filePath) {
      if (!draft.root) throw new Error("请先选择工作区")
      const { resolveWorkspacePreviewCandidate } = await import("./workspace-file-preview/reader")
      return { path: resolveWorkspacePreviewCandidate(filePath, draft.root, "relative").candidate, root: draft.root }
    },
    async run({ item, filename, bytes, maxLength, signal, assertCurrent, jobToken, textLimitWithImages, fairText, selectionEntry, onPreview }) {
      const source = item.source
      const filePath = source.kind === "selected" ? source.filePath : source.kind === "workspace" && draft.root
        ? (await import("./workspace-file-preview/reader")).resolveWorkspacePreviewCandidate(source.filePath, draft.root, "relative").candidate : filename
      const options = { beforePublish: assertCurrent, signal, draftWorkspace: normalizeGitWorkspacePathKey(draft.root ?? ""), fileJobToken: jobToken }
      let result: FileAttachment
      if (isChatImagePath(filename)) {
        result = await stageChatImage(threadId, filename, bytes, options)
      } else {
        const { getFileAttachmentParserClient } = await import("./file-attachment-parser/client")
        const parsed = await getFileAttachmentParserClient().parse({ kind: "bytes", fileName: filename, bytes, chatFile: true, fairText,
          ...(selectionEntry ? { localExcerpt: true as const } : {}),
          ...(source.kind === "workspace" ? { allowHtmlSource: true as const } : {}) }, maxLength || 1,
          "file-job:" + randomUUID(), true, signal, onPreview)
        assertCurrent()
        if (!maxLength && !parsed.embeddedImageCount)
          throw new Error("没有剩余的附件正文额度，请减少附件或切换模型后重试")
        const fitted = textLimitWithImages && parsed.embeddedImageCount
          ? fitDocumentExcerpt(parsed, await textLimitWithImages(parsed.embeddedImageCount)) : parsed
        result = await stageOrdinaryDocument(threadId, { ...fitted, filename, filePath: fitted.fileInfoOnly ? "" : filePath }, {
          ...draft, assertCurrent: () => { assertCurrent(); return draft.assertCurrent() }
        }, maxLength, signal, jobToken)
      }
      if (deferredCheck && result.image) result.askOnEmpty = true
      const images = attachmentImages(result)
      if (images.length) result.previewImageBytes = images.map(image => getChatImageSize(threadId, image.id) ?? null)
      return result
    },
    async rollback(file) {
      for (const ref of attachmentImages(file)) await discardChatDraftImage(threadId, draft.root, ref.id)
    }
  }
}

function validateImageRefs(ids: string[]) {
  if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENT_PICKER_FILES || new Set(ids).size !== ids.length ||
      Array.from(ids).some(id => !validId(id))) throw new Error("草稿图片引用无效")
}

function trustedDraftBudget(adapter: FileJobAdapter, budget: FileJobBudget): ObservedFileJobBudget {
  validateFileJobBudget(budget)
  if (budget.imageRefs === undefined) {
    // Previous bridges supplied no identity. A normalized figure cannot exceed 2 MiB.
    return { ...budget, imageBytes: Math.max(budget.imageBytes ?? 0, budget.images * 2 * 1024 * 1024) }
  }
  validateImageRefs(budget.imageRefs)
  adapter.assertCurrent()
  const sizes = budget.imageRefs.length ? adapter.draftImages?.(budget.imageRefs) : { count: 0, bytes: 0 }
  if (!sizes || sizes.count !== budget.images) throw new Error("草稿图片不完整，请重新选择附件")
  const missing = sizes.missing
  if (!missing?.length) return { ...budget, imageBytes: sizes.bytes }
  return { ...budget, imageBytes: sizes.bytes, [missingFigureBytes]: async signal => {
    if (!adapter.measureDraftImages) throw new Error("草稿原件尺寸尚未核实")
    await adapter.measureDraftImages(missing, signal)
    signal.throwIfAborted()
    adapter.assertCurrent()
    const measured = adapter.draftImages!(missing)
    if (measured.missing?.length) throw new Error("草稿原件尺寸尚未核实")
    return measured.bytes
  } }
}

async function snapshot(location: Location) {
  assertOriginalContent(location.path)
  const file = await openStableFileHandle(location.root, location.path)
  try {
    assertOriginalContent(file.filePath)
    const sizeError = attachmentFileLimitError(file.filePath, file.size)
    if (sizeError) throw new Error(sizeError)
    return { location, filename: path.basename(file.filePath), size: file.size, identity: fingerprint(file) }
  } finally { await file.close() }
}

export function registerFileJobs(ipc: IpcMain, getWindow: () => BrowserWindow | null) {
  const jobs = new FileJobManager()
  const questions = new DesktopQuestions(ipc, getWindow, (scope, event, check) => {
    scopeKey(event.sender.id, scope)
    watch(event)
    return captureAdapter(scope, event, check)
  })
  const candidates = new DraftTextCandidates()
  const documents = new DraftDocumentSnapshots()
  const botPreviews = new BotDraftPreviews()
  type Pick = Awaited<ReturnType<typeof snapshot>> & {
    owner: number
    draft: string
    selectionEntry?: FileJobScope["entry"]
    deferred: boolean
    assertCurrent(): void
    expires: number
  }
  const picks = new Map<string, Pick>()
  const watched = new Set<number>()
  const activeViewer = new Map<number, { origin: string; controller: AbortController }>()
  const cancelViewer = (owner: number, origin?: string) => {
    const active = activeViewer.get(owner)
    if (!active || (origin !== undefined && active.origin !== origin)) return
    activeViewer.delete(owner)
    active.controller.abort()
  }
  // Bound reservations while paths are being authorized, before they enter the execution queue.
  let preparing = 0
  const expire = () => {
    questions.sweep()
    candidates.expire()
    pendingDocumentPreviews.expire()
    documents.expire()
    botPreviews.expire()
    draftExcerpts.expire()
    for (const [key, pick] of picks) if (pick.expires <= Date.now()) picks.delete(key)
    void jobs.sweep()
  }
  const timer = setInterval(expire, 5_000)
  timer.unref()
  const retryRollback = setInterval(() => {
    void recoverPendingFileJobs().catch(error => console.warn("[FileJob] 未能检查附件清理记录", error?.code))
  }, 60_000)
  retryRollback.unref()
  const watch = (event: IpcMainInvokeEvent) => {
    const owner = event.sender.id
    if (!watched.has(owner)) {
      watched.add(owner)
      const clear = () => {
        cancelViewer(owner)
        questions.sweep(owner)
        candidates.clearOwner(owner)
        pendingDocumentPreviews.expire(Date.now(), owner)
        documents.expire(Date.now(), owner)
        botPreviews.expire(Date.now(), owner)
        draftExcerpts.expire(Date.now(), owner)
        for (const [key, pick] of picks) if (pick.owner === owner) picks.delete(key)
        void jobs.sweep(owner)
      }
      event.sender.on("render-process-gone", clear)
      event.sender.on("did-start-navigation", details => { if (details.isMainFrame && !details.isSameDocument) clear() })
      event.sender.once("destroyed", () => { clear(); watched.delete(owner) })
    }
  }
  const win = (event: IpcMainInvokeEvent) => assertChatAttachmentWindow(event, getWindow)

  ipc.handle("file-jobs:preview-original", async (event, ticket: FileJobTicket | undefined,
    scope: FileJobScope | undefined, file: FileAttachment) => {
    win(event)
    watch(event)
    const owner = event.sender.id
    if (!file?.attachmentId || file.image || file.fileInfoOnly) return null
    let origin: string | undefined
    let authorized: () => boolean
    if (ticket) {
      if (ticket.attachmentId !== file.attachmentId) return null
      origin = draftOrigin(owner, ticket)
      authorized = () => botPreviews.canPreview(owner, ticket) || questions.canPreview(owner, ticket) ||
        !!documents.read(owner, ticket)
    } else {
      if (!scope || file.deferredDocument) return null
      scopeKey(owner, scope)
      const adapter = captureAdapter(scope, event, () => { win(event) })
      if (scope.kind === "thread") {
        if (file.botInputId || !file.sourceSeal || file.sourceSeal !== adapter.seal?.(file)) return null
        origin = sentOrigin(adapter.receiptOwner.threadId, file.attachmentId)
      } else {
        if (!file.botInputId || !adapter.assertPreviewInput) return null
        origin = botOrigin(file.botInputId)
      }
      authorized = () => {
        adapter.assertCurrent()
        if (scope.kind === "bot") adapter.assertPreviewInput!(file.botInputId)
        return true
      }
    }
    if (!origin || !authorized() || !originalDraftMatches(origin, file, !ticket)) return null
    cancelViewer(owner)
    const controller = new AbortController()
    const { signal } = controller
    activeViewer.set(owner, { origin, controller })
    const live = () => !signal.aborted && !!win(event) && authorized()
    try {
      return await withPreviewRead(async () => {
        if (!live()) return null
        const bytes = await readPreviewOriginal(origin).catch(() => null)
        if (!bytes || !live()) return null
        const preview = await localFilePreview(file.filename, bytes, signal)
        return !signal.aborted && await canPreviewOriginal(origin) && live() &&
          originalDraftMatches(origin, file, !ticket) ? preview : null
      })
    } catch {
      return null
    } finally {
      if (activeViewer.get(owner)?.controller === controller) activeViewer.delete(owner)
    }
  })

  // Closing the panel must also cancel an open still waiting on the filesystem,
  // before either deferred reader has created its own abort controller.
  const opening = new Map<string, Promise<boolean>>()
  ipc.handle("file-jobs:read-document", async (event, ticket: FileJobTicket) => {
    win(event)
    const origin = draftOrigin(event.sender.id, ticket)
    const check = canPreviewOriginal(origin)
    opening.set(origin, check)
    try {
      if (!await check || opening.get(origin) !== check) return null
    } finally {
      if (opening.get(origin) === check) opening.delete(origin)
    }
    win(event)
    const bot = botPreviews.find(event.sender.id, ticket)
    // Each reader performs its own final synchronous ticket/owner check. No async
    // file operations may follow it: a release or navigation can revoke the ticket.
    if (bot) return botPreviews.read(bot)
    return documents.read(event.sender.id, ticket) ?? questions.readDocument(event.sender.id, ticket)
  })
  ipc.handle("file-jobs:read-figures", async (event, ticket: FileJobTicket, query: PreviewPixels) => {
    win(event)
    if (!await canPreviewOriginal(draftOrigin(event.sender.id, ticket))) return []
    win(event)
    const bot = botPreviews.find(event.sender.id, ticket)
    if (bot) return botPreviews.figures(bot, query)
    return questions.readFigures(event.sender.id, ticket, query)
  })
  ipc.handle("file-jobs:close-preview", (event, ticket: FileJobTicket) => {
    win(event)
    opening.delete(draftOrigin(event.sender.id, ticket))
    cancelViewer(event.sender.id, draftOrigin(event.sender.id, ticket))
    questions.closePreview(event.sender.id, ticket)
    botPreviews.close(event.sender.id, ticket)
  })
  ipc.handle("file-jobs:release-document", (event, ticket: FileJobTicket) => {
    win(event)
    opening.delete(draftOrigin(event.sender.id, ticket))
    cancelViewer(event.sender.id, draftOrigin(event.sender.id, ticket))
    questions.release(event.sender.id, ticket)
    documents.release(event.sender.id, ticket)
    botPreviews.release(event.sender.id, ticket)
    draftExcerpts.releaseDocument(event.sender.id, ticket)
  })
  ipc.handle("file-jobs:allow-paste", event => { win(event) })
  ipc.handle("file-jobs:allow-clipboard-bytes", (event, ticket: FileJobTicket, size: number) => {
    win(event)
    jobs.assertActiveBytes(event.sender.id, ticket, size)
  })
  ipc.handle("file-jobs:select", async (event, scope: FileJobScope): Promise<AttachmentFileSelectionResult> => {
    const window = win(event)
    watch(event)
    const owner = event.sender.id, draft = registrationKey(owner, scope)
    const adapter = await captureAdapter(scope, event, () => { win(event) })
    const selectionEntry = enabledSelectionEntry(scope)
    if (scope.entry !== undefined && !selectionEntry) throw new Error("当前入口不支持附件选段")
    const title = "选择附件"
    const selection = await dialog.showOpenDialog(window, { title, properties: ["openFile", "multiSelections"] })
    if (selection.canceled) return { canceled: true, files: [] }
    if (selection.filePaths.length > MAX_ATTACHMENT_PICKER_FILES || picks.size + selection.filePaths.length > 512)
      throw new Error("文件选择数量超过上限")
    const { isProtectedPath } = await import("./services/external-file-read-tokens")
    const { findProtectedMarketRoot } = await import("./services/market-content")
    const pending: Pick[] = []
    let totalBytes = 0
    for (const filePath of selection.filePaths) {
      const location = { root: path.dirname(filePath), path: filePath }
      const file = await openStableFileHandle(location.root, location.path)
      try {
        if ([filePath, file.filePath].some(p => isProtectedPath(p) || findProtectedMarketRoot(p)))
          throw new Error("无法导入受保护的文件")
        totalBytes += file.size
        const sizeError = attachmentFileLimitError(file.filePath, file.size)
        if (sizeError) throw new Error(sizeError)
        validateFileJobBudget({ count: pending.length + 1, bytes: totalBytes, chars: 0, images: 0 })
        pending.push({ location, size: file.size, filename: path.basename(filePath), identity: fingerprint(file),
          owner, selectionEntry, deferred: !!adapter.deferDocuments, draft: fileAuthorityScope(draft, scope), assertCurrent: adapter.assertCurrent, expires: Date.now() + 300_000 })
      } finally { await file.close() }
    }
    win(event)
    adapter.assertCurrent()
    if (picks.size + pending.length > 512) throw new Error("文件选择数量超过上限")
    return { canceled: false, files: pending.map(pick => {
      const grant = randomUUID()
      picks.set(grant, pick)
      return { filePath: pick.location.path, grant }
    }) }
  })

  const candidateDraft = (draft: string, adapter: FileJobAdapter) =>
    JSON.stringify([draft, threadIncarnationKey(adapter.receiptOwner.incarnation)])
  const excerptAuthority = (draft: string, scope: FileJobScope, adapter: FileJobAdapter) =>
    JSON.stringify([candidateDraft(draft, adapter), adapter.receiptOwner.threadId,
      scope.kind === "bot" ? scope.botId : null])
  const readExcerpt = (event: IpcMainInvokeEvent, scope: FileJobScope, file: FileAttachment) => {
    win(event)
    const owner = event.sender.id, draft = scopeKey(owner, scope)
    const entry = enabledSelectionEntry(scope)
    if (!entry || !file?.fairText || file.selectionEntry !== entry) return null
    const adapter = captureAdapter(scope, event, () => { win(event) })
    adapter.assertCurrent()
    if (scope.kind === "thread") {
      if (!validId(file.draftTextToken) || file.botInputId || !file.sourceSeal ||
          adapter.seal!(file) !== file.sourceSeal) return null
    } else if (!validId(file.botInputId) || file.draftTextToken) return null
    return draftExcerpts.read(file, { owner, entry, authority: excerptAuthority(draft, scope, adapter) })
  }
  ipc.handle("file-jobs:read-excerpt", (event, scope: FileJobScope, file: FileAttachment) => {
    const excerpt = readExcerpt(event, scope, file)
    if (!excerpt) return null
    const display = { ...excerpt }
    delete display.search
    return display
  })
  ipc.handle("file-jobs:search-draft", (event, scope: FileJobScope, file: FileAttachment, request) => {
    const index = readExcerpt(event, scope, file)?.search
    return index ? searchDraft(index, request) : null
  })
  ipc.handle("file-jobs:allocate", async (event, scope: FileJobScope, files: FileAttachment[], tickets?: FileJobTicket[]) => {
    win(event)
    const owner = event.sender.id, draft = scopeKey(owner, scope)
    if (scope.kind !== "thread") throw new Error("仅普通或项目会话可重排草稿正文")
    watch(event)
    const adapter = captureAdapter(scope, event, () => { win(event) })
    validateOrdinaryAttachmentInputs({ files, userText: "", allowTextOnly: false })
    if (files.some(file => file.selectionEntry && file.selectionEntry !== scope.entry))
      throw new Error("附件选区不属于当前入口，请重新选择")
    const direct = files.filter(file => !file.deferredDocument)
    const deferred = direct.length !== files.length
    const sendDeferred = deferred && scope.previewOnly !== true
    if (sendDeferred && !adapter.deferDocuments)
      throw new Error("附件权限已变更，请重新选择文件。")
    if (files.some(file => file.onDemand || file.deferredDelivery !== undefined))
      throw new Error("不能重用已提交的读取授权，请重新添加文件。")
    const images = files.reduce((sum, file) =>
      sum + (file.selection?.figures?.length ?? attachmentVisualCount(file)), 0)
    const plan = direct.length || sendDeferred ? await adapter.textPlan!(images) : { chars: 0, textOnly: true }
    adapter.assertCurrent()
    const sources = deferred ? questions.validateDeferredDrafts(owner, scope, adapter, files, tickets) : undefined
    if (deferred && !sendDeferred && !direct.length) return files
    // Only an explicit direct-only submission opts out. Missing or invalid
    // tickets on an ordinary tool request must still fail closed.
    if (scope.directDocumentsOnly === true && tickets !== undefined)
      throw new Error("直接发送正文时不能同时授权读取原件。")
    const keys = questions.allocate(owner, scope, adapter, files, tickets) ?? new Map<string, string>()
    const legacy = (budget: number, preview: boolean) => candidates.allocate(owner,
      candidateDraft(draft, adapter), direct, budget, adapter.seal!, preview, plan.textOnly,
      pendingDocumentPreviews, keys, { threadId: scope.threadId, check: assertImageInputOwner })
    if (sendDeferred && sources) {
      const result = await allocateDeferred(files, sources, adapter,
        { ...plan, directDocumentsOnly: scope.directDocumentsOnly === true }, keys, legacy,
        typeof scope.documentQuery === "string" ? scope.documentQuery.slice(0, 2048) : undefined)
      questions.bind(keys)
      return result
    }
    const allocated = legacy(plan.chars, scope.previewOnly === true)
    let index = 0
    const result = direct.length === files.length ? allocated :
      files.map(file => file.deferredDocument ? file : allocated[index++])
    validateOrdinaryAttachmentInputs({ files: result, userText: "", allowTextOnly: false })
    questions.bind(keys)
    return result
  })
  ipc.handle("file-jobs:release-text", (event, tokens: string[]) => {
    win(event)
    if (!Array.isArray(tokens) || tokens.length > MAX_ATTACHMENT_PICKER_FILES ||
        tokens.some(token => !validId(token))) throw new Error("无效的附件草稿版本")
    questions.discardPending(event.sender.id, tokens)
    for (const token of tokens) {
      candidates.release(event.sender.id, token)
      draftExcerpts.releaseText(event.sender.id, token)
    }
  })

  ipc.handle("file-jobs:reserve", async (event, scope: FileJobScope, items: FileJobItem[], existing: FileJobBudget, paths?: string[]) => {
    win(event)
    watch(event)
    const owner = event.sender.id, draft = registrationKey(owner, scope)
    const assertSelectionEntry = () => {
      if (scope.entry !== undefined && !enabledSelectionEntry(scope))
        throw new Error("当前入口不支持附件选段，请保留草稿或重新选择。")
    }
    // A request for scoped import must never silently take the legacy editable-copy path.
    assertSelectionEntry()
    if (!Array.isArray(items) || !items.length || items.length > MAX_ATTACHMENT_PICKER_FILES ||
        preparing + items.length > 512) throw new Error("文件作业队列已满")
    const adapter = captureAdapter(scope, event, () => { win(event) })
    existing = trustedDraftBudget(adapter, existing)
    const releaseBudget = jobs.prepareReservation(draft, existing)
    preparing += items.length
    try {
      const check = () => { win(event); assertSelectionEntry(); adapter.assertCurrent() }
      const tasks: PreparedFileJob[] = []
      const usedPicks = new Set<string>()
      for (const [index, item] of items.entries()) {
        if (!validId(item?.attachmentId) || !Number.isSafeInteger(item.attempt) || item.attempt < 1)
          throw new Error("文件作业标识无效")
        const source = item.source
        let snap: Awaited<ReturnType<typeof snapshot>> | undefined
        if (source?.kind === "selected") {
          const pick = picks.get(source.grant)
          if (!pick || pick.owner !== owner || pick.draft !== fileAuthorityScope(draft, scope) || pick.expires <= Date.now() ||
              pick.deferred !== !!adapter.deferDocuments || pick.selectionEntry !== scope.entry || pick.location.path !== source.filePath || usedPicks.has(source.grant))
            throw new Error("文件选择已失效，请重新选择")
          pick.assertCurrent()
          usedPicks.add(source.grant)
          snap = pick
        } else if (source?.kind === "workspace") {
          if (typeof source.filePath !== "string" || !source.filePath || source.filePath.length > 32768)
            throw new Error("无效的工作区文件")
          snap = await snapshot(await adapter.workspaceSource(source.filePath))
        } else if (source?.kind !== "bytes") throw new Error("无效的附件来源")
        const filename = snap?.filename ?? (source.kind === "bytes" ? source.filename : "")
        const size = snap?.size ?? (source.kind === "bytes" ? source.size : -1)
        // Only a native picker grant supplies a host-verified basename with literal POSIX backslashes.
        const nativePick = source.kind === "selected" && process.platform !== "win32"
        if (!filename || typeof filename !== "string" || filename.length > 512 || /[/\0]/.test(filename) ||
            (!nativePick && filename.includes("\\")) || /[\r\n]/.test(filename) ||
            filename === "." || filename === ".." || !filename.trim()) throw new Error("附件名称无效")
        const sizeError = attachmentFileLimitError(filename, size)
        if (sizeError) throw new Error(sizeError)
        const saved = snap
        let original = saved
        const dropped = source.kind === "bytes" && paths?.[index]
        if (source.kind === "bytes") {
          const { isProtectedPath } = await import("./services/external-file-read-tokens")
          if (isProtectedPath("/" + filename)) throw new Error("无法导入受保护的文件")
          if (dropped && typeof dropped === "string" && path.isAbsolute(dropped)) {
            const { findProtectedMarketRootAsync } = await import("./services/market-content")
            const physical = await realpath(dropped).catch(() => undefined)
            if (isProtectedPath(dropped) || (physical && isProtectedPath(physical)) ||
                await findProtectedMarketRootAsync(dropped, physical))
              throw new Error("无法导入受保护的文件")
          }
        }
        const fairText = scope.fairText === true && process.env.CMB_ATTACHMENT_D41_DISABLED !== "1"
          && !isChatImagePath(filename) ? true : undefined
        const selectionEntry = fairText && enabledSelectionEntry(scope)
        const deferred = selectionEntry && adapter.deferDocuments
        let pending: DraftDocumentSnapshot | undefined
        let excerpt: DraftExcerpt | undefined
        let published: FileJobTicket | undefined
        const onPreview: CaptureDraftPreview = ({ content, truncated, figureAnchors, visualNotice, excerpt: passages }, pdf) => {
          pending = { content, truncated, figureAnchors, visualNotice, pdf }
          if (selectionEntry) excerpt = passages
        }
        tasks.push({ item, size, imageOnly: isChatImagePath(filename),
          textBudget: deferred ? undefined : images => adapter.textBudget?.(images) ?? DEFAULT_ATTACHMENT_TOTAL_CHARS,
          publishPreview(ticket, file) {
            // Sign the actual import before the renderer can queue or reorder the draft.
            if (original && scope.kind === "thread" && !file.image && !file.fileInfoOnly) {
              file.attachmentId = ticket.attachmentId
              file.previewOrigin = draftOrigin(owner, ticket)
              file.sourceSeal = adapter.seal!(file)
            }
            if (scope.kind === "thread" || scope.kind === "bot")
              rememberOrigin(owner, ticket, adapter.receiptOwner.threadId, file, original)
            const input = file.botInputId
            const ids = attachmentImages(file).map(ref => ref.id)
            const assertCurrent = () => {
              check()
              adapter.assertPreviewInput?.(input)
              if (ids.length && scope.kind === "thread") draftChatImageBytes(scope.threadId, ids)
            }
            if (scope.kind === "bot" && file.deferredDocument) {
              if (!input || !selectionEntry || !deferred || !adapter.loadBotPreview)
                throw new Error("无法核对 Bot 附件权限，请重新添加。")
              botPreviews.remember({ owner, draft, ticket, assertCurrent, entry: selectionEntry,
                authority: excerptAuthority(draft, scope, adapter) }, file.filename, input,
                () => adapter.loadBotPreview!(input), {
                  assertOwner: check, sessionLive: adapter.botSessionLive,
                  release: adapter.releaseBotDraft && (() => adapter.releaseBotDraft!(input))
                })
              published = ticket
              return
            }
            if (scope.kind === "thread") questions.publish(ticket, file, assertCurrent, file.deferredDocument && selectionEntry
              ? { draft, entry: selectionEntry, authority: excerptAuthority(draft, scope, adapter) }
              : undefined)
            if (file.deferredDocument) published = ticket
            if (!pending || file.image || file.fileInfoOnly) return
            documents.remember(owner, ticket, pending, assertCurrent)
            if (excerpt && selectionEntry) {
              draftExcerpts.remember({ owner, draft, ticket, assertCurrent, entry: selectionEntry,
                authority: excerptAuthority(draft, scope, adapter) }, file, excerpt)
              excerpt = undefined
            }
            pending = undefined
            published = ticket
          },
          previewText: fairText ? (file, limit) => scope.kind === "bot"
            ? fitDocumentExcerpt(file, limit, "preview")
            : candidates.preview(owner, candidateDraft(draft, adapter),
              { ...file, attachmentId: item.attachmentId, ...(selectionEntry ? { selectionEntry } : {}) },
              limit, adapter.seal!) : undefined,
          trustedBudget: budget => trustedDraftBudget(adapter, budget), handoffScope: fileAuthorityScope(draft, scope),
          assertCurrent() {
            if (scope.kind === "thread" && deferred && published) questions.assertPrepared(published)
            else check()
          },
          rollback: file => {
            if (published) {
              documents.release(owner, published)
              botPreviews.release(owner, published)
              draftExcerpts.releaseDocument(owner, published)
            }
            if (file.draftTextToken) candidates.release(owner, file.draftTextToken)
            return adapter.rollback(file)
          },
          begin: token => beginFileJob({ token, scope, owner: adapter.receiptOwner }),
          releasePending: token => {
            if (scope.kind === "thread") questions.rollback(token)
            return rollbackPendingFileJob(token, adapter.recoverUnaccepted)
          },
          recordHandoff: (tickets, durable) => {
            acceptFileJobs({ scope, owner: adapter.receiptOwner }, tickets, durable)
            if (scope.kind === "thread") questions.accept(tickets)
            else botPreviews.accept(tickets)
          },
          async run(input, maxLength, signal, jobToken, textLimitWithImages) {
            const assertCurrent = () => { signal.throwIfAborted(); check() }
            assertCurrent()
            const prepare = async (raw: Uint8Array): Promise<FileAttachment> => {
              if (scope.kind === "thread" && deferred) {
                const ext = path.extname(filename).toLowerCase()
                const card = { filename, size, content: "", filePath: "", truncated: false,
                  textSource: { firstAuthorOffset: null } }
                if (infoOnlyChatFile(raw, ext))
                  return { ...card, fileInfoOnly: true, mimeType: "application/octet-stream" }
                if (!questions.retain(owner, scope, adapter, jobToken, filename, raw))
                  throw new Error("无法在本机保留这份文档，请减少草稿附件后重新选择。")
                const mimeType = chatDocumentMime(ext)
                return { ...card, mimeType, deferredDocument: true }
              }
              if (scope.kind === "thread" && !isChatImagePath(filename))
                questions.retain(owner, scope, adapter, jobToken, filename, raw)
              return adapter.run({ item, filename, bytes: input ?? Uint8Array.from(raw).buffer,
                maxLength, signal, assertCurrent, jobToken, textLimitWithImages, fairText, selectionEntry, onPreview })
            }
            if (saved) {
              if (input !== undefined) throw new Error("所选原件不能替换为外部字节")
              const location = source.kind === "workspace" ? await adapter.workspaceSource(source.filePath) : saved.location
              const opened = await openStableFileHandle(location.root, location.path)
              try {
                if (fingerprint(opened) !== saved.identity) throw new Error("文件已变更，请重新选择")
                const raw = await readStableFileHandleBounded(opened, saved.size, signal)
                assertCurrent()
                const attachment = await prepare(raw)
                try {
                  await opened.assertPathIdentity()
                  const current = await opened.handle.stat({ bigint: true })
                  if (current.ctimeNs !== opened.identity.changedNs || current.mtimeNs !== opened.identity.modifiedNs)
                    throw new Error("文件已变更，请重新选择")
                  assertCurrent()
                  return attachment
                }
                catch (error) { await adapter.rollback(attachment); throw error }
              } finally { await opened.close() }
            }
            if (!(input instanceof ArrayBuffer) || input.byteLength !== size) throw new Error("附件大小已变更，请重新选择")
            if (dropped && typeof dropped === "string" && path.isAbsolute(dropped) &&
                path.basename(dropped) === filename && !isChatImagePath(filename)) {
              // Bind only the exact bytes the user dropped. Failure removes preview,
              // never converts a path supplied with a bytes job into a read grant.
              const { isProtectedPath } = await import("./services/external-file-read-tokens")
              const { findProtectedMarketRoot } = await import("./services/market-content")
              const location = { root: path.dirname(dropped), path: dropped }
              const handle = await openStableFileHandle(location.root, location.path).catch(() => null)
              if (handle) {
                try {
                  if (isProtectedPath(handle.filePath) || findProtectedMarketRoot(handle.filePath))
                    throw new Error("无法导入受保护的文件")
                  const data = handle.size === size
                    ? await readStableFileHandleBounded(handle, size, signal).catch(() => null) : null
                  if (data?.equals(Buffer.from(input)))
                    original = { location, identity: fingerprint(handle), filename, size }
                } finally { await handle.close() }
              }
              assertCurrent()
            }
            return prepare(new Uint8Array(input))
          } })
      }
      await jobs.waitForCancelled(draft, items)
      check()
      // Another concurrent reservation may have consumed the same single-use picker grant.
      if ([...usedPicks].some(key => !picks.has(key))) throw new Error("文件选择已失效，请重新选择")
      const tickets = jobs.reserve(owner, draft, tasks, existing.jobIds === undefined ? existing : undefined)
      for (const key of usedPicks) picks.delete(key)
      return tickets
    } finally {
      preparing -= items.length
      releaseBudget()
    }
  })
  ipc.handle("file-jobs:activate", (event, ticket: FileJobTicket) => { win(event); return jobs.activate(event.sender.id, ticket) })
  ipc.handle("file-jobs:run", (event, ticket: FileJobTicket, bytes?: ArrayBuffer, maxLength?: number, existing?: FileJobBudget) => {
    win(event)
    return jobs.run(event.sender.id, ticket, bytes, maxLength, existing)
  })
  ipc.handle("file-jobs:cancel", (event, ticket: FileJobTicket) => { win(event); return jobs.cancel(event.sender.id, ticket) })
  ipc.handle("file-jobs:accept", (event, ticket: FileJobTicket, durable?: boolean) => { win(event); return jobs.accept(event.sender.id, ticket, durable === true) })
  ipc.handle("file-jobs:accept-batch", (event, tickets: FileJobTicket[], durable?: boolean) => {
    win(event)
    return jobs.acceptJobs(event.sender.id, tickets, durable === true)
  })
  const receipts = (event: IpcMainInvokeEvent, scope: FileJobScope, tickets: FileJobTicket[], forget: boolean) => {
    win(event)
    scopeKey(event.sender.id, scope)
    const adapter = captureAdapter(scope, event, () => { win(event) })
    adapter.assertCurrent()
    return matchFileJobHandoffs(getDb(), fileJobReceiptScope(scope, adapter.receiptOwner), tickets, forget)
  }
  ipc.handle("file-jobs:accepted", (event, scope, tickets) => receipts(event, scope, tickets, false))
  ipc.handle("file-jobs:forget-accepted", (event, scope, tickets) => { receipts(event, scope, tickets, true) })
  return () => {
    clearInterval(timer)
    clearInterval(retryRollback)
    questions.dispose()
    botPreviews.expire(Infinity)
    for (const owner of watched) {
      pendingDocumentPreviews.expire(Date.now(), owner)
      draftExcerpts.expire(Date.now(), owner)
    }
  }
}
