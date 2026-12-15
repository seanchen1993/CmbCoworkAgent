import { getDb } from "./db"
import { fileJobReceiptScope, matchFileJobHandoffs, type FileJobReceiptOwner, type PendingFileJob } from "./db/file-job-receipts"
import { acceptFileJobs, beginFileJob, recoverPendingFileJobs, rollbackPendingFileJob } from "./file-job-recovery"
import { draftChatImageBytes, discardChatDraftImage, getChatImageSize, stageChatImage } from "./chat-images"
import { captureOrdinaryImageDraft, stageOrdinaryDocument } from "./workspace-chat-image"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { FileJobManager, missingFigureBytes, validateFileJobBudget, type ObservedFileJobBudget, type PreparedFileJob } from "./file-job-manager"
import type { FileJobBudget, FileJobItem, FileJobScope, FileJobTicket } from "../shared/file-jobs"
import { attachmentImages, chatUploadExtensions, isChatImagePath, attachmentFileLimitError, DEFAULT_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_PICKER_FILES, type FileAttachment, type AttachmentFileSelectionResult } from "../shared/file-attachment"
import { openStableFileHandle, readStableFileHandleBounded, type StableFileHandle } from "./services/stable-file-handle"
import { assertChatAttachmentWindow } from "./ipc/chat-attachment-window"
import { normalizeGitWorkspacePathKey } from "../shared/workspace-path"
import { assertOriginalContent } from "./services/market-content"

type BotScope = Extract<FileJobScope, { kind: "bot" }>
type Location = { root: string; path: string }

/** Keep only complete figure anchors and authored text in a shorter, pre-seal excerpt. */
export function fitDocumentExcerpt<T extends FileAttachment>(file: T, maxLength: number): T {
  if (file.content.length <= maxLength) return file
  let end = maxLength
  const partial = file.figureAnchors?.find(anchor => anchor.start < end && end < anchor.end)
  if (partial) end = partial.start
  if (end && /[\uD800-\uDBFF]/.test(file.content[end - 1])) end--
  const offset = file.textSource?.firstAuthorOffset
  return {
    ...file, content: file.content.slice(0, end), truncated: true,
    figureAnchors: file.figureAnchors?.filter(anchor => anchor.end <= end),
    ...(file.figureAnchors?.some(anchor => anchor.end > end) && !file.visualNotice?.includes("部分图片没有对应") ? {
      visualNotice: [file.visualNotice, "正文已截断，部分图片没有对应的正文位置。"].filter(Boolean).join(" ")
    } : {}),
    textSource: { firstAuthorOffset: offset != null && offset < end ? offset : null }
  }
}

export interface FileJobAdapter {
  receiptOwner: FileJobReceiptOwner
  assertCurrent(): void
  textBudget?(images: number): number | Promise<number>
  draftImages?(ids: string[]): { count: number; bytes: number; missing?: string[] }
  measureDraftImages?(ids: string[], signal: AbortSignal): Promise<void>
  workspaceSource(filePath: string): Promise<Location>
  recoverUnaccepted?(job: PendingFileJob): Promise<void>
  run(request: { item: FileJobItem; filename: string; bytes: ArrayBuffer; maxLength: number; jobToken: string;
    textLimitWithImages?: (newImages: number) => Promise<number>;
    signal: AbortSignal; assertCurrent(): void }): Promise<FileAttachment>
  rollback(file: FileAttachment): Promise<void>
}

let captureBot: ((scope: BotScope, event: IpcMainInvokeEvent) => FileJobAdapter) | undefined
export function registerBotFileJobAdapter(capture: NonNullable<typeof captureBot>) { captureBot = capture }

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\0")
}

function fileAuthorityScope(draft: string, scope: FileJobScope) {
  return scope.kind === "bot" ? JSON.stringify([draft, scope.botId, scope.threadId]) : draft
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
    return JSON.stringify([owner, "bot", scope.groupId ?? scope.botId, scope.workId ?? null, !!scope.groupId])
  }
  throw new Error("附件草稿归属无效")
}

function captureAdapter(scope: FileJobScope, event: IpcMainInvokeEvent, checkWindow: () => void): FileJobAdapter {
  checkWindow()
  if (scope.kind === "bot") {
    if (!captureBot) throw new Error("Bot 文件入口不可用")
    return captureBot(scope, event)
  }
  const draft = captureOrdinaryImageDraft(scope.threadId, scope.workspacePath, checkWindow)
  const threadId = scope.threadId
  return {
    receiptOwner: { threadId, workspacePath: draft.root, incarnation: draft.identity },
    assertCurrent: draft.assertCurrent,
    async textBudget(images) {
      const { ordinaryAttachmentTextBudget } = await import("./ordinary-attachment-delivery")
      return ordinaryAttachmentTextBudget(threadId, draft, scope, images)
    },
    draftImages: ids => ({ count: ids.length, bytes: draftChatImageBytes(threadId, ids) }),
    async workspaceSource(filePath) {
      if (!draft.root) throw new Error("请先选择工作区")
      const { resolveWorkspacePreviewCandidate } = await import("./workspace-file-preview/reader")
      return { path: resolveWorkspacePreviewCandidate(filePath, draft.root, "relative").candidate, root: draft.root }
    },
    async run({ item, filename, bytes, maxLength, signal, assertCurrent, jobToken, textLimitWithImages }) {
      const source = item.source
      const filePath = source.kind === "selected" ? source.filePath : source.kind === "workspace" && draft.root
        ? (await import("./workspace-file-preview/reader")).resolveWorkspacePreviewCandidate(source.filePath, draft.root, "relative").candidate : filename
      const options = { beforePublish: assertCurrent, signal, draftWorkspace: normalizeGitWorkspacePathKey(draft.root ?? ""), fileJobToken: jobToken }
      let result: FileAttachment
      if (isChatImagePath(filename)) {
        result = await stageChatImage(threadId, filename, bytes, options)
      } else {
        const { getFileAttachmentParserClient } = await import("./file-attachment-parser/client")
        const parseName = source.kind === "workspace" && !chatUploadExtensions.includes(path.extname(filename).toLowerCase())
          ? filename + ".txt" : filename
        if (parseName !== filename && new Uint8Array(bytes).subarray(0, 8192).includes(0))
          throw new Error("工作区文件无法作为文本读取")
        const parsed = await getFileAttachmentParserClient().parse({ kind: "bytes", fileName: parseName, bytes,
          ...(source.kind === "workspace" ? { allowHtmlSource: true as const } : {}) }, maxLength || 1,
          "file-job:" + randomUUID(), true, signal)
        assertCurrent()
        if (!maxLength && !parsed.embeddedImageCount)
          throw new Error("没有剩余的附件正文额度，请减少附件或切换模型后重试")
        const fitted = textLimitWithImages && parsed.embeddedImageCount
          ? fitDocumentExcerpt(parsed, await textLimitWithImages(parsed.embeddedImageCount)) : parsed
        result = await stageOrdinaryDocument(threadId, { ...fitted, filename, filePath }, {
          ...draft, assertCurrent: () => { assertCurrent(); return draft.assertCurrent() }
        }, maxLength, signal, jobToken)
      }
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

function fingerprint(file: StableFileHandle) {
  const stat = file.identity
  return [file.rootIdentity.device, file.rootIdentity.inode, stat.device, stat.inode, stat.size, stat.modifiedNs, stat.changedNs].join(":")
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
  type Pick = Awaited<ReturnType<typeof snapshot>> & { owner: number; draft: string; assertCurrent(): void; expires: number }
  const picks = new Map<string, Pick>()
  const watched = new Set<number>()
  // Bound reservations while paths are being authorized, before they enter the execution queue.
  let preparing = 0
  const expire = () => {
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
        for (const [key, pick] of picks) if (pick.owner === owner) picks.delete(key)
        void jobs.sweep(owner)
      }
      event.sender.on("render-process-gone", clear)
      event.sender.on("did-start-navigation", details => { if (details.isMainFrame && !details.isSameDocument) clear() })
      event.sender.once("destroyed", () => { clear(); watched.delete(owner) })
    }
  }
  const win = (event: IpcMainInvokeEvent) => assertChatAttachmentWindow(event, getWindow)

  ipc.handle("file-jobs:allow-paste", event => { win(event) })
  ipc.handle("file-jobs:allow-clipboard-bytes", (event, ticket: FileJobTicket, size: number) => {
    win(event)
    jobs.assertActiveBytes(event.sender.id, ticket, size)
  })
  ipc.handle("file-jobs:select", async (event, scope: FileJobScope): Promise<AttachmentFileSelectionResult> => {
    const window = win(event)
    watch(event)
    const owner = event.sender.id, draft = scopeKey(owner, scope)
    const adapter = await captureAdapter(scope, event, () => { win(event) })
    const selection = await dialog.showOpenDialog(window, { title: "选择附件", properties: ["openFile", "multiSelections"],
      ...(scope.kind === "thread" ? { filters: [{ name: "支持的文件", extensions: chatUploadExtensions.map(ext => ext.slice(1)) }] } : {}) })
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
          owner, draft: fileAuthorityScope(draft, scope), assertCurrent: adapter.assertCurrent, expires: Date.now() + 300_000 })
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

  ipc.handle("file-jobs:reserve", async (event, scope: FileJobScope, items: FileJobItem[], existing: FileJobBudget) => {
    win(event)
    watch(event)
    const owner = event.sender.id, draft = scopeKey(owner, scope)
    if (!Array.isArray(items) || !items.length || items.length > MAX_ATTACHMENT_PICKER_FILES ||
        preparing + items.length > 512) throw new Error("文件作业队列已满")
    const adapter = captureAdapter(scope, event, () => { win(event) })
    existing = trustedDraftBudget(adapter, existing)
    const releaseBudget = jobs.prepareReservation(draft, existing)
    preparing += items.length
    try {
      const check = () => { win(event); adapter.assertCurrent() }
      const tasks: PreparedFileJob[] = []
      const usedPicks = new Set<string>()
      for (const item of items) {
        if (!validId(item?.attachmentId) || !Number.isSafeInteger(item.attempt) || item.attempt < 1)
          throw new Error("文件作业标识无效")
        const source = item.source
        let snap: Awaited<ReturnType<typeof snapshot>> | undefined
        if (source?.kind === "selected") {
          const pick = picks.get(source.grant)
          if (!pick || pick.owner !== owner || pick.draft !== fileAuthorityScope(draft, scope) || pick.expires <= Date.now() ||
              pick.location.path !== source.filePath || usedPicks.has(source.grant))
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
            (!nativePick && filename.includes("\\")) ||
            (scope.kind === "thread" && source.kind !== "workspace" &&
              !chatUploadExtensions.includes(path.extname(filename).toLowerCase()))) throw new Error("附件格式或大小无效")
        const sizeError = attachmentFileLimitError(filename, size)
        if (sizeError) throw new Error(sizeError)
        const saved = snap
        tasks.push({ item, size, imageOnly: isChatImagePath(filename), textBudget: images => adapter.textBudget?.(images) ?? DEFAULT_ATTACHMENT_TOTAL_CHARS,
          trustedBudget: budget => trustedDraftBudget(adapter, budget), handoffScope: fileAuthorityScope(draft, scope), assertCurrent: check, rollback: file => adapter.rollback(file),
          begin: token => beginFileJob({ token, scope, owner: adapter.receiptOwner }),
          releasePending: token => rollbackPendingFileJob(token, adapter.recoverUnaccepted),
          recordHandoff: (tickets, durable) => acceptFileJobs({ scope, owner: adapter.receiptOwner }, tickets, durable),
          async run(input, maxLength, signal, jobToken, textLimitWithImages) {
            const assertCurrent = () => { signal.throwIfAborted(); check() }
            assertCurrent()
            if (saved) {
              if (input !== undefined) throw new Error("所选原件不能替换为外部字节")
              const location = source.kind === "workspace" ? await adapter.workspaceSource(source.filePath) : saved.location
              const opened = await openStableFileHandle(location.root, location.path)
              try {
                if (fingerprint(opened) !== saved.identity) throw new Error("文件已变更，请重新选择")
                const raw = await readStableFileHandleBounded(opened, saved.size, signal)
                assertCurrent()
                const attachment = await adapter.run({ item, filename, bytes: Uint8Array.from(raw).buffer, maxLength, signal, assertCurrent, jobToken, textLimitWithImages })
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
            return adapter.run({ item, filename, bytes: input, maxLength, signal, assertCurrent, jobToken, textLimitWithImages })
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
  return () => { clearInterval(timer); clearInterval(retryRollback) }
}
