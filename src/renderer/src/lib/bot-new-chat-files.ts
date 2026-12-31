import { AttachmentSendCancelled } from "./attachment-confirmation"
import { releaseDraftDocuments, rememberDraftDocument } from "./draft-document-tickets"
import type { BotClient } from "../../../shared/bots/contracts"
import { readFileJobBytes } from "../../../shared/read-file-job"
import type { FileJobScope, FileJobTicket } from "../../../shared/file-jobs"
import { botDraftContentSchema } from "./bot-draft-storage"
import { rememberQaImport } from "./attachment-qa"
import { botOnDemandEnabled, fairTextEnabled } from "./attachment-write-rollout"
import { initializeDraftSelection } from "./draft-selection"
import { loadBotEditorLayout, restoreTransferredBotLayout, type BotEditorLayout } from "./bot-editor-layout"
import { browserFileBudgetError, draftFigureBudget, fileJobId, waitForFilePreparation, type ComposerFileInput } from "./composer-file-jobs"
import {
  presentationImageNotice,
  isChatImagePath,
  isVisualDocumentPath,
  attachmentFileLimitError,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_PICKER_FILES,
  type FileAttachment
} from "../../../shared/file-attachment"

export type NewChatFile = File | { kind: "clipboard"; name: string; size: number; token: string } |
  { kind: "reselect"; name: string; size: number; detail?: string } |
  { kind: "paste-pending"; name: string; size: number }
export type EditNewChatFiles = (update: (current: NewChatFile[]) => NewChatFile[]) => boolean

/** Insert at the gesture, then resolve that same position even if another input finishes first. */
export async function addNewChatPaste(inputs: Promise<ComposerFileInput[]>, edit: EditNewChatFiles): Promise<void> {
  const slot = { kind: "paste-pending" as const, name: "剪贴板附件", size: 0 }
  edit(files => [...files, slot])
  const added: NewChatFile[] = []
  try {
    for (const input of await inputs) {
      if (input.kind === "file") added.push(input.file)
      else {
        const image = input.kind === "clipboard-request" ? await input.metadata : input.kind === "clipboard" ? input : null
        if (!image) throw new Error("剪贴板图片已不可用")
        added.push({ kind: "clipboard", name: image.filename, size: image.size, token: image.token })
      }
    }
    if (!added.length) throw new Error("剪贴板中没有可用的附件")
    if (added.length) labelIds.set(added[0], labelId(slot))
    let found = false
    const saved = edit(files => {
      found = files.includes(slot)
      return found ? files.flatMap(file => file === slot ? added : [file]) : files
    })
    if (saved && found) return
    throw new Error("无法添加剪贴板附件，请检查文件大小和数量")
  } catch (error) {
    const detail = error instanceof Error ? error.message : "剪贴板附件读取失败"
    edit(files => files.includes(slot) ? files.map(file => file === slot ? replaceNewChatFile(slot, { ...slot, kind: "reselect", detail }) : file) : files)
  }
  for (const file of added) if ("kind" in file && file.kind === "clipboard") window.api.file.forgetClipboardImage(file.token)
}

const labelIds = new WeakMap<NewChatFile, string>()
export function reselectNewChatFile(id: string, name: string): NewChatFile {
  const file = { kind: "reselect" as const, name, size: 0 }
  labelIds.set(file, id)
  return file
}

export function replaceNewChatFile(previous: NewChatFile, replacement: NewChatFile): NewChatFile {
  labelIds.set(replacement, labelId(previous))
  return replacement
}

export function labelId(file: NewChatFile) {
  const id = labelIds.get(file) ?? crypto.randomUUID()
  labelIds.set(file, id)
  return id
}

/** Persist a label identity, never the original path or clipboard capability. */
export function newChatFileLabels(hostId: string, files?: readonly NewChatFile[]): NewChatFile[] {
  const key = "bot-new-chat-files:v1:" + hostId
  try {
    if (files) {
      if (files.length) localStorage.setItem(key, JSON.stringify(files.map(file => ({ id: labelId(file), name: file.name, size: file.size }))))
      else localStorage.removeItem(key)
      return []
    }
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    if (!Array.isArray(saved) || saved.length > MAX_ATTACHMENT_PICKER_FILES) return []
    return saved.flatMap(item => {
      if (typeof item?.name !== "string" || item.name.length > 512 || !Number.isSafeInteger(item.size) ||
          attachmentFileLimitError(item.name.replace(/[. ]+$/, ""), item.size)) return []
      const file = { kind: "reselect" as const, name: item.name, size: item.size }
      if (typeof item.id === "string") labelIds.set(file, item.id)
      return [file]
    })
  } catch { return [] }
}
/** A local attachment draft needs its exact text to reopen the matching editor layout. */
export function newChatFileText(hostId: string, text?: string, recovered = false): string {
  if (hostId !== "local") return ""
  const key = "bot-new-chat-file-text:v1:" + hostId
  try {
    if (text === undefined) return localStorage.getItem(key) ?? ""
    if (text) localStorage.setItem(key, text)
    else localStorage.removeItem(key)
  } catch (error) {
    if (recovered) throw error
    // Keep the live draft editable when browser storage is unavailable.
  }
  return text ?? ""
}

type HandoffEdit = {
  sourceText: string
  previousText?: string
  previousLayout?: BotEditorLayout
  stagedText?: string
  replaced?: FileAttachment[]
}

export type NewChatHandoff = {
  scope: Extract<FileJobScope, { kind: "bot" }>
  threadId?: string
  queuedId?: string
  edit?: HandoffEdit
  items: { label: string; inputId: string; ticket: FileJobTicket }[]
}
const handoffKey = "bot-new-chat-handoff:v1:local"

export class NewChatHandoffPendingError extends Error {
  constructor() { super("未能确认附件移交结果，请核对后继续。") }
}

export function pendingNewChatHandoff(): NewChatHandoff | null {
  try {
    const raw = localStorage.getItem(handoffKey)
    if (!raw || raw.length > 1_000_000) return null
    const record = JSON.parse(raw)
    const id = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\0")
    if (record?.scope?.kind !== "bot" || !id(record.scope.botId) || record.scope.threadId || record.scope.workId ||
        (record.scope.groupId ? !id(record.scope.groupId) || record.threadId || record.queuedId : !id(record.threadId)) ||
        (record.queuedId !== undefined && !id(record.queuedId))) return null
    if (record.edit !== undefined) {
      const edit = record.edit
      if (!edit || typeof edit.sourceText !== "string" ||
          [edit.sourceText, edit.stagedText, edit.previousText].some(value => value !== undefined &&
            (typeof value !== "string" || value.length > 200_000))) return null
      if (edit.replaced !== undefined) {
        const replaced = botDraftContentSchema.shape.attachments.safeParse(edit.replaced)
        if (!replaced.success) return null
        edit.replaced = replaced.data
      }
      const layout = edit.previousLayout
      if (layout !== undefined && (!layout || layout.text !== edit.previousText ||
        layout.doc?.type !== "doc" || !Array.isArray(layout.parts) || !Array.isArray(layout.mentions))) return null
    }
    return Array.isArray(record.items) && record.items.length > 0 && record.items.length <= MAX_ATTACHMENT_PICKER_FILES &&
      record.items.every((item: NewChatHandoff["items"][number]) => id(item?.ticket?.token) &&
        id(item.ticket.attachmentId) && Number.isSafeInteger(item.ticket.attempt) && item.ticket.attempt > 0 &&
        id(item.label) && id(item.inputId)) ? record : null
  } catch { return null }
}

export function finishNewChatHandoff(record: NewChatHandoff) {
  if (pendingNewChatHandoff()?.items[0]?.ticket.token !== record.items[0].ticket.token) return
  localStorage.removeItem(handoffKey)
  void window.api.file.forgetAcceptedJobs?.(record.scope, record.items.map(item => item.ticket)).catch(() => undefined)
}

export function finishAcceptedNewChatHandoff(record: NewChatHandoff) {
  const saved = newChatFileLabels("local")
  if (remainingNewChatFiles(saved, record).length !== saved.length) {
    throw new NewChatHandoffPendingError()
  }
  finishNewChatHandoff(record)
}

function destinationLayoutKey(record: NewChatHandoff) {
  return record.scope.groupId
    ? JSON.stringify(["local", record.scope.groupId])
    : "private:" + record.threadId
}

/** Replay the same merge rollback as a live rejection, including later edits to either end. */
export function rollbackRecordedNewChatHandoff(record: NewChatHandoff, current: NewChatTarget): NewChatTarget {
  const before = { text: record.edit?.previousText ?? current.text, attachments: record.edit?.replaced ?? [] }
  const staged = { text: record.edit?.stagedText ?? current.text, attachments: [] }
  const added = current.attachments.filter(file => record.items.some(item => item.inputId === file.botInputId))
  const restored = added.length ? rollbackNewChatHandoff(before, staged, current, added) : current
  if (record.edit?.stagedText !== undefined && restored.text === record.edit.previousText)
    restoreTransferredBotLayout(destinationLayoutKey(record), record.edit.stagedText,
      record.items[0].label, record.edit.previousLayout)
  return restored
}

export function remainingNewChatFiles(files: NewChatFile[], record: NewChatHandoff) {
  const consumed = new Set(record.items.map(item => item.label))
  return files.filter(file => !consumed.has(labelId(file)))
}

type TransferState = {
  id: string
  attempt: number
  phase: "waiting" | "reading" | "ready" | "failed" | "cancelled"
  controller: AbortController
  detail?: string
  ticket?: FileJobTicket
  finished?: Promise<void>
}

/** The new-chat picker has browser Files, before the destination can measure their image content. */
export function isNewChatVisualFile(file: NewChatFile): boolean {
  const retainedName = file.name.replace(/[. ]+$/, "")
  return isChatImagePath(retainedName) || isVisualDocumentPath(retainedName)
}

export function needsNewChatReview(
  hostId: string, files: readonly NewChatFile[], target: "bot-private" | "bot-group"
) {
  const deferred = hostId === "local" && botOnDemandEnabled("bot-new") && botOnDemandEnabled(target)
  return files.some(file => isNewChatVisualFile(file) &&
    (!deferred || isChatImagePath(file.name.replace(/[. ]+$/, ""))))
}

/** Only the parsed receipt knows whether a new chat can send the content. */
export function newChatInfoNotice(files: readonly FileAttachment[]) {
  const names = files.filter(file => file.fileInfoOnly).map(file => file.filename)
  const notices: string[] = []
  if (files.some(file => /\.pp[ts][xm]$/i.test(file.filename) && file.embeddedImageCount))
    notices.push(presentationImageNotice)
  if (names.length) notices.push("以下文件仅发送文件名和大小，模型看不到文件内容。\n" + names.join("\n"))
  return notices.length ? notices.join("\n") : undefined
}

export function validateNewChatFiles(files: readonly NewChatFile[], existingCount = 0, existingBytes = 0): void {
  if (files.length + existingCount > MAX_ATTACHMENT_PICKER_FILES)
    throw new Error(`一次最多添加 ${MAX_ATTACHMENT_PICKER_FILES} 个附件。`)
  const budgetError = browserFileBudgetError(files, existingBytes)
  if (budgetError) throw new Error(budgetError)
}

type NewChatTarget = { text: string; attachments: FileAttachment[] }

/** Remove only this handoff from a draft that may have changed while its IPC was pending. */
export function rollbackNewChatHandoff(
  previous: NewChatTarget, staged: NewChatTarget, current: NewChatTarget, added: readonly FileAttachment[]
): NewChatTarget {
  let text = current.text
  if (text === staged.text) text = previous.text
  else if (staged.text && text.startsWith(staged.text)) text = previous.text + text.slice(staged.text.length)
  else if (previous.text && staged.text.startsWith(previous.text) && staged.text !== previous.text) {
    const append = staged.text.slice(previous.text.length)
    if (text.endsWith(append)) text = text.slice(0, -append.length)
  }
  const includes = (files: readonly FileAttachment[], file: FileAttachment) =>
    files.some(item => item === file || Boolean(file.botInputId && file.botInputId === item.botInputId))
  const remaining = current.attachments.filter(file => !includes(added, file))
  const replaced = previous.attachments.filter(file => !includes(staged.attachments, file) && !includes(remaining, file))
  return { text, attachments: [...replaced, ...remaining] }
}

/** Only the selected recipient receives bytes. Successful partial imports survive a retry. */
export class BotDraftFileTransfer {
  private scope = ""
  private accepting = new Set<NewChatFile>()
  isAccepting(file: NewChatFile) { return this.accepting.has(file) }

  /** Write the recovery intent before touching the destination draft or its durable queue. */
  beginHandoff(files: NewChatFile[], edit: HandoffEdit, threadId?: string, queuedId?: string): NewChatHandoff | undefined {
    const context = this.retryContext
    if (context?.client.hostId !== "local" || !window.api.file.acceptedJobIds) return
    const items = files.flatMap(file => {
      const ticket = this.state(file)?.ticket
      const inputId = this.retained.get(file)?.botInputId
      return ticket && inputId ? [{ label: labelId(file), inputId, ticket }] : []
    })
    if (!items.length) return
    if (items.length !== files.length || pendingNewChatHandoff()) throw new Error("请先核对待移交的附件。")
    const scope = { kind: "bot" as const, botId: context.botId, groupId: context.groupId }
    const record = { scope, threadId, queuedId, items, edit }
    if (!queuedId && edit.previousText !== undefined)
      edit.previousLayout = loadBotEditorLayout(destinationLayoutKey(record), edit.previousText)
    localStorage.setItem(handoffKey, JSON.stringify(record))
    if (pendingNewChatHandoff()?.items[0]?.ticket.token !== items[0].ticket.token) {
      localStorage.removeItem(handoffKey)
      throw new Error("附件移交记录无法保存，请检查草稿后重试。")
    }
    return record
  }
  private retained = new Map<NewChatFile, FileAttachment>()
  private states = new Map<NewChatFile, TransferState>()
  private retryContext?: { userTextChars: number; client: BotClient; botId: string; groupId?: string; existing: readonly FileAttachment[]; isCurrent: () => boolean }
  private waiting?: AbortController
  get waitingForFiles() { return !!this.waiting }
  stopWaiting() { this.waiting?.abort() }
  private revision = 0
  private listeners = new Set<() => void>()
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  snapshot = () => this.revision
  state(file: NewChatFile) { return this.states.get(file) }
  blocked(files: readonly NewChatFile[]): boolean {
    return files.some(file => {
      const state = this.states.get(file)
      return ("kind" in file && file.kind !== "clipboard") || Boolean(state && state.phase !== "ready")
    })
  }
  private begin(file: NewChatFile): TransferState {
    const last = this.states.get(file)
    const state: TransferState = {
      id: last?.id ?? labelId(file), attempt: (last?.attempt ?? 0) + 1,
      phase: "waiting", controller: new AbortController()
    }
    this.states.set(file, state)
    return state
  }
  private notify() {
    this.revision++
    for (const listener of this.listeners) listener()
  }
  cancel(file: NewChatFile) {
    const state = this.states.get(file)
    if (!state || this.accepting.has(file)) return
    this.stopWaiting()
    state.phase = "cancelled"
    state.controller.abort()
    const removed = this.retained.get(file)
    if (state.ticket && removed) releaseDraftDocuments([removed], [])
    this.retained.delete(file)
    const ticket = state.ticket
    if (ticket) {
      delete state.ticket
      void window.api.file.cancelJob(ticket).catch(() => undefined)
    }
    this.notify()
  }
  /** The target has persisted the draft; only its retained inputs survive clearing the source. */
  async accept(record?: NewChatHandoff): Promise<void> {
    if (this.blocked([...this.states.keys()])) throw new Error("附件尚未就绪，无法移交。")
    const entries = [...this.states].filter(([, state]) => state.ticket && state.phase === "ready")
    if (!entries.length) return
    for (const [file] of entries) this.accepting.add(file)
    try {
      const tickets = entries.map(([, state]) => state.ticket!)
      try { await window.api.file.acceptJobs(tickets, Boolean(record)) }
      catch (error) {
        if (!record || !window.api.file.acceptedJobIds) throw error
        const accepted = await window.api.file.acceptedJobIds(record.scope, tickets)
          .catch(() => { throw new NewChatHandoffPendingError() })
        if (!accepted.length) throw error
        if (!tickets.every(ticket => accepted.includes(ticket.attachmentId))) throw new NewChatHandoffPendingError()
      }
      for (const [, state] of entries) delete state.ticket
    } catch (error) {
      if (error instanceof NewChatHandoffPendingError) throw error
      this.accepting.clear()
      for (const [file, state] of entries) if (this.states.get(file) === state) this.cancel(file)
      throw error
    } finally { this.accepting.clear() }
  }

  async resolveHandoff(record: NewChatHandoff, accepted: boolean) {
    for (const [file, state] of this.states) {
      const ticket = state.ticket
      if (!ticket || !record.items.some(item => item.ticket.token === ticket.token)) continue
      if (!accepted) await window.api.file.cancelJob(ticket)
      delete state.ticket
      if (!accepted) this.cancel(file)
    }
  }

  async retry(file: NewChatFile): Promise<void> {
    const scope = this.retryContext
    const previous = this.states.get(file)
    if (!previous || !["failed", "cancelled"].includes(previous.phase)) return
    if ("kind" in file) throw new Error("剪贴板或原文件需重新选择。")
    await previous.finished
    if (this.states.get(file) !== previous || this.retryContext !== scope) return
    if (!scope || !scope.isCurrent()) {
      this.states.delete(file)
      this.notify()
      return
    }
    const others = [...this.retained.entries()].filter(([other]) => other !== file).map(([, value]) => value)
    await this.prepare(scope.client, scope.botId, scope.groupId, [file], [...scope.existing, ...others], scope.isCurrent, scope.userTextChars)
  }

  clear(): void {
    this.keep([])
    this.scope = ""
    this.retryContext = undefined
  }

  close(): void {
    this.stopWaiting()
    this.retryContext = undefined
    for (const [file, state] of this.states) {
      if (this.accepting.has(file)) continue
      if (state.phase === "waiting" || state.phase === "reading") this.cancel(file)
      if (state.phase === "ready" && state.ticket) {
        this.cancel(file)
        this.states.delete(file)
      }
    }
  }

  resetDestination(): void {
    this.scope = ""
    this.retryContext = undefined
    for (const [file, state] of this.states) {
      if (state.phase === "failed" || state.phase === "cancelled") continue
      const ready = state.phase === "ready"
      this.cancel(file)
      if (ready) this.states.delete(file)
    }
    this.retained.clear()
  }

  keep(files: readonly NewChatFile[]): void {
    for (const file of this.states.keys()) {
      if (files.includes(file)) continue
      this.cancel(file)
      this.states.delete(file)
    }
    for (const file of this.retained.keys()) if (!files.includes(file)) this.retained.delete(file)
  }

  async retain(
    client: BotClient,
    botId: string,
    groupId: string | undefined,
    files: readonly NewChatFile[],
    existing: readonly FileAttachment[],
    isCurrent: () => boolean,
    userTextChars = 0
  ): Promise<FileAttachment[]> {
    if (this.blocked(files)) throw new Error("请等待附件就绪，或逐项重试、重新选择或移除。")
    validateNewChatFiles(files, existing.length, existing.reduce((total, file) => total + file.size, 0))
    const scope = JSON.stringify([client.hostId, groupId ? "group" : "bot", groupId ?? botId])
    if (scope !== this.scope) {
      this.resetDestination()
      this.scope = scope
    }
    // Removed files must not keep their blobs alive for the rest of the workspace session.
    this.keep(files)
    this.retryContext = { client, botId, groupId, existing, isCurrent, userTextChars }
    const pending = this.prepare(client, botId, groupId, files, existing, isCurrent, userTextChars)
    if (!files.length || client.hostId !== "local" || !botOnDemandEnabled("bot-new") ||
        !botOnDemandEnabled(groupId ? "bot-group" : "bot-private")) return pending
    // Stop only this handoff. The user can keep editing while the same inputs
    // finish preparing. A later send must explicitly reclaim the ready cards.
    this.waiting = new AbortController()
    this.notify()
    try {
      const ready = await waitForFilePreparation(pending, this.waiting.signal)
      if (!ready || this.waiting.signal.aborted) throw new AttachmentSendCancelled()
      return ready
    } finally {
      this.waiting = undefined
      this.notify()
    }
  }

  private async prepare(client: BotClient, botId: string, groupId: string | undefined, files: readonly NewChatFile[],
    existing: readonly FileAttachment[], isCurrent: () => boolean, userTextChars: number): Promise<FileAttachment[]> {
    if (client.hostId === "local" && typeof window !== "undefined" && typeof window.api?.file?.reserveJobs === "function") {
      return this.retainLocal(botId, groupId, files, existing, isCurrent, userTextChars)
    }
    let remaining = Math.max(0, MAX_ATTACHMENT_TOTAL_CHARS - existing.reduce((sum, file) => sum + file.content.length, 0))
    const result: FileAttachment[] = []
    for (const file of files) {
      if (!isCurrent()) throw new Error("收件人已切换，请重新选择。")
      if (remaining === 0 && !isNewChatVisualFile(file))
        throw new Error("附件正文字数已达上限，可添加图片或含图文档。")
      let attachment = this.retained.get(file)
      if (!attachment) {
        const state = this.begin(file)
        state.phase = "reading"
        this.notify()
        const check = () => {
          if (state.controller.signal.aborted || !isCurrent()) throw new Error("文件已取消或收件人已切换，请重新选择。")
        }
        try {
          if ("kind" in file) throw new Error("剪贴板图片需在本机会话中重新粘贴。")
          const bytes = await readFileJobBytes(file, state.controller.signal)
          check()
          const imported = await client.attachFileBytes(botId, [{ fileName: file.name, bytes }], remaining, groupId)
          check()
          attachment = imported[0]
          if (imported.length !== 1 || !attachment) throw new Error("附件未能保留，请重试。")
          attachment = { ...attachment, attachmentId: labelId(file) }
          this.retained.set(file, attachment)
          state.phase = "ready"
        } catch (error) {
          if (!state.controller.signal.aborted) state.phase = "failed"
          throw error
        } finally { this.notify() }
      }
      if (attachment.content.length > remaining)
        throw new Error("附件正文超过 96,000 字符，请减少附件后重试。")
      remaining -= attachment.content.length
      result.push(attachment)
    }
    return result
  }

  private async retainLocal(botId: string, groupId: string | undefined, files: readonly NewChatFile[],
    existing: readonly FileAttachment[], isCurrent: () => boolean, userTextChars: number): Promise<FileAttachment[]> {
    const api = window.api.file
    const needed = files.filter(file => !this.retained.has(file))
    const states = needed.map(file => this.begin(file))
    const completion = states.map(state => {
      const settled = Promise.withResolvers<void>()
      state.finished = settled.promise
      return settled.resolve
    })
    this.notify()
    const live = (file: NewChatFile, s: TransferState) => isCurrent() && this.states.get(file) === s && s.phase !== "cancelled"
    const used = () => [...existing, ...files.flatMap(file => this.retained.get(file) ?? [])]
    const budget = () => {
      const attachments = used()
      const included = new Set(attachments)
      const jobIds = new Set(attachments.flatMap(file => fileJobId(file) ?? []))
      for (const [input, attachment] of this.retained) {
        const state = this.states.get(input)
        if (state && included.has(attachment)) jobIds.add(state.id)
      }
      return attachments.reduce((n, f) => ({
        ...n, count: n.count + 1, bytes: n.bytes + f.size, chars: n.chars + f.content.length,
        images: n.images + (isChatImagePath(f.filename) ? 1 : f.embeddedImageCount ?? 0),
        imageBytes: n.imageBytes + (f.previewImageBytes?.reduce<number>((a, b) => a + (b ?? 0), 0) ?? 0)
      }), { ...draftFigureBudget(attachments, true), jobIds: [...jobIds], count: 0, bytes: 0, chars: 0, images: 0, imageBytes: 0 })
    }
    if (needed.length) {
      const fairText = fairTextEnabled("bot-new")
      const scope = { kind: "bot" as const, botId, groupId, userTextChars,
        ...(fairText ? { fairText: true as const, entry: "bot-new" as const } : {}) }
      let tickets
      try {
        if (!isCurrent()) throw new Error("草稿已变更，请重新选择附件")
        tickets = await api.reserveJobs(scope, needed.map((file,i) => ({
          attachmentId: states[i].id, attempt: states[i].attempt,
          source: { kind: "bytes", filename: file.name, size: file.size }
        })), budget(), needed.map(file => "kind" in file ? null : file))
      } catch (error) {
        for (const state of states) if (state.phase !== "cancelled") state.phase = "failed"
        for (const finish of completion) finish()
        this.notify()
        throw error
      }
      const outcomes = await Promise.allSettled(tickets.map(async (ticket,i) => {
        const file = needed[i], state = states[i]
        const check = () => { if (!live(file, state)) throw new Error("文件作业已取消或收件人已变更") }
        state.ticket = ticket
        try {
          check()
          await api.activateJob(ticket)
          check()
          state.phase = "reading"
          this.notify()
          if ("kind" in file && file.kind !== "clipboard") throw new Error("请重新选择附件原件。")
          const bytes = "kind" in file ? await api.readClipboardImage(file.token, ticket) : await readFileJobBytes(file, state.controller.signal)
          check()
          const currentBudget = budget()
          const maxLength = fairText ? MAX_ATTACHMENT_TOTAL_CHARS :
            Math.max(0, MAX_ATTACHMENT_TOTAL_CHARS - currentBudget.chars)
          const result = await api.runJob(ticket, bytes, maxLength, currentBudget)
          check()
          const tagged = { ...initializeDraftSelection(result, scope), attachmentId: labelId(file) }
          rememberDraftDocument(tagged, ticket)
          if (tagged.deferredDocument) rememberQaImport(tagged, ticket, scope)
          this.retained.set(file, tagged)
          state.phase = "ready"
        } catch (error) {
          await api.cancelJob(ticket).catch(() => undefined)
          if (state.phase !== "cancelled") {
            state.phase = "failed"
            state.detail = error instanceof Error ? error.message : "读取失败"
          }
          throw error
        } finally { completion[i](); this.notify() }
      }))
      const failed = outcomes.find(result => result.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
    }
    if (!isCurrent() || files.some(file => !this.retained.has(file))) throw new Error("文件已变更，请重新选择")
    return files.map(file => this.retained.get(file)!)
  }
}
