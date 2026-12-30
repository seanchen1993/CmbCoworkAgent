import { rememberDraftDocument } from "./draft-document-tickets"
import { rememberQaImport } from "./attachment-qa"
import { initializeDraftSelection } from "./draft-selection"
import { cleanIpcError } from "./harness-ipc-error"
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react"
import type { FileAttachment } from "../../../shared/file-attachment"
import { attachmentFileByteLimit, attachmentFileLimitError, MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS,
  attachmentImages, attachmentSourceBudgetError, isChatImagePath } from "../../../shared/file-attachment"
import type { FileJobBudget, FileJobItem, FileJobScope, FileJobTicket } from "../../../shared/file-jobs"
import { FILE_JOB_DRAFT_PREFIX } from "./bot-draft-storage"
import { readFileJobBytes } from "../../../shared/read-file-job"
import { botMentionTextBudgets } from "../features/mentions/atFileAttachments"
import { DEFAULT_ATTACHMENT_BUDGET_POLICY, type AttachmentBudgetPolicy } from "../../../shared/attachment-budget-policy"

export const THREAD_ATTACHMENT_SURFACES: readonly string[] = [
  "default", "requirement-session", "harness-project", "harness-feature-session"
]

/** Check the complete batch before reading a browser File into an ArrayBuffer. */
export function browserFileBudgetError(files: readonly { name: string; size: number }[], existingBytes = 0, policy: AttachmentBudgetPolicy = DEFAULT_ATTACHMENT_BUDGET_POLICY) {
  const totalError = attachmentSourceBudgetError(files, existingBytes)
  if (totalError) return totalError
  for (const file of files) {
    // Apply both limits to the filename that will be retained on disk.
    const retainedName = file.name.replace(/[. ]+$/, "")
    const image = isChatImagePath(retainedName)
    const maxBytes = image ? policy.maxImageBytes : policy.maxDocumentBytes
    const limit = maxBytes < attachmentFileByteLimit(retainedName) && file.size > maxBytes
      ? `${image ? "单张图片" : "单个文档"}不能超过 ${maxBytes / (1024 * 1024)} MiB`
      : attachmentFileLimitError(retainedName, file.size)
    if (limit) return `文件“${file.name}”${limit}`
  }
  return undefined
}

type ClipboardImage = { filename: string; token: string; size: number }
export type ComposerFileInput = { kind: "file"; file: File } |
  { kind: "clipboard-request"; metadata: Promise<ClipboardImage | null> } |
  { kind: "clipboard"; filename: string; token: string; size: number } |
  { kind: "selected"; filePath: string; grant: string } | { kind: "workspace"; filePath: string; maxChars?: number }
interface WorkspaceSubmission {
  replacedCount: number
  claim: () => void
}
type Budget = FileJobBudget

export function draftFigureBudget(files: readonly FileAttachment[], bot: boolean) {
  if (!bot) return { imageRefs: files.flatMap(file => attachmentImages(file).map(image => image.id)) }
  const visual = files.filter(file => file.botInputId && (isChatImagePath(file.filename) || file.embeddedImageCount))
  return { imageRefs: visual.map(file => file.botInputId!) }
}
type JobState = "waiting" | "reading" | "saving" | "ready" | "failed" | "cancelled"
export interface ComposerFileRow {
  id: string
  filename: string
  state: JobState
  attempt: number
  error?: string
  canRetry?: boolean
  receiptToken?: string
  receiptScope?: FileJobScope
}
type TaggedFile = FileAttachment & { draftJobId?: string; draftJobAttempt?: number; draftWorkspaceJob?: string; draftJobWorkspace?: string }
export function fileJobId(file: FileAttachment) { return (file as TaggedFile).draftJobId }
export function matchesDraftJob(file: FileAttachment, id: string, attempt?: number) {
  return fileJobId(file) === id && (attempt === undefined || (file as TaggedFile).draftJobAttempt === attempt)
}
export function holdsFileJob(files: readonly FileAttachment[], ticket: FileJobTicket) {
  return files.some(file => matchesDraftJob(file, ticket.attachmentId, ticket.attempt))
}
export function canAwaitFiles(rows: readonly ComposerFileRow[]) {
  return rows.some(row => row.state !== "ready") &&
    rows.every(row => row.state !== "failed" && row.state !== "cancelled")
}

/** An import can start inside Send (typed @path or a newly bound Bot).
 * Release the submit lock on Stop without discarding the still-running import. */
export function waitForFilePreparation<T>(pending: Promise<T>, signal: AbortSignal) {
  const stop = Promise.withResolvers<undefined>()
  const cancel = () => stop.resolve(undefined)
  if (signal.aborted) cancel()
  else signal.addEventListener("abort", cancel, { once: true })
  return Promise.race([pending, stop.promise]).finally(() => signal.removeEventListener("abort", cancel))
}

/** Wait only for the exact attempts present when Send was pressed. No retry,
 * edit, persisted draft or replacement can inherit this one-shot intent. */
export function waitForComposerFiles(
  rows: readonly ComposerFileRow[], files: readonly FileAttachment[], version: string
) {
  const pending = rows.filter(row => row.state !== "ready")
  let live = canAwaitFiles(rows)
  return {
    cancel() { live = false },
    check(current: readonly ComposerFileRow[], attachments: readonly FileAttachment[], key: string) {
      if (!live) return "cancel" as const
      live = false
      if (key !== version || current.length !== rows.length ||
          current.some((row, i) => row.id !== rows[i].id || row.attempt !== rows[i].attempt ||
            row.state === "failed" || row.state === "cancelled") ||
          files.some(file => !attachments.includes(file)) ||
          attachments.some(file => !files.includes(file) && (
            (file.selection && file.selection.text !== "auto") ||
            !pending.some(row => matchesDraftJob(file, row.id, row.attempt))
          ))) return "cancel" as const
      if (canAwaitFiles(current)) {
        live = true
        return "waiting" as const
      }
      return pending.every(row => attachments.some(file => matchesDraftJob(file, row.id, row.attempt)))
        ? "send" as const : "cancel" as const
    }
  }
}

interface JobOptions {
  scope: FileJobScope | null
  key: string
  /** Keep changing observations out of the stable draft key and handoff receipt. */
  context?(): Pick<FileJobScope, "modelId" | "usedInputTokens" | "userTextChars">
  budget(): Budget
  holds?(ticket: FileJobTicket): boolean
  deferRecovery?: boolean
  workspacePath?: string | null
  retract(id: string, attempt?: number): void
  publish(file: FileAttachment, insert: (files: readonly FileAttachment[]) => FileAttachment[]): void | Promise<void>
  onError?(id: string, error: Error): void
  validate?(file: FileAttachment): void
  policy?: AttachmentBudgetPolicy
}
const pendingMessage = "读取尚未完成，请重新选择原文件。"

/** The workspace suggestion index uses a leading slash as a display marker.
 * The Bot host accepts relative file IDs. Adjust only indexed candidates, never IPC grants. */
export function workspaceCandidateInput(filePath: string, scope: FileJobScope): ComposerFileInput {
  const relative = scope.kind === "bot" && /^\/(?![\\/])/.test(filePath) ? filePath.slice(1) : filePath
  return { kind: "workspace", filePath: relative }
}

function inputName(input: ComposerFileInput) {
  if (input.kind === "clipboard-request") return "剪贴板图片"
  if (input.kind === "clipboard") return input.filename
  if (input.kind === "selected" && input.filePath.startsWith("/") && window.electron?.process?.platform !== "win32")
    return input.filePath.slice(input.filePath.lastIndexOf("/") + 1)
  return input.kind === "file" ? input.file.name : input.filePath.split(/[\\/]/).pop() || input.filePath
}
function forgetPaste(inputs: readonly ComposerFileInput[]) {
  for (const input of inputs) {
    if (input.kind === "clipboard") window.api.file.forgetClipboardImage(input.token)
    if (input.kind === "clipboard-request") void input.metadata.then(image => {
      if (image) window.api.file.forgetClipboardImage(image.token)
    }).catch(() => undefined)
  }
}
function source(input: ComposerFileInput): FileJobItem["source"] {
  if (input.kind === "clipboard-request") throw new Error("尚未取得粘贴图片")
  if (input.kind === "file") return { kind: "bytes", filename: input.file.name, size: input.file.size }
  if (input.kind === "clipboard") return { kind: "bytes", filename: input.filename, size: input.size }
  if (input.kind === "workspace") return { kind: "workspace", filePath: input.filePath }
  return input
}

/** Only file labels and relative row order survive restart. Bytes, paths and tickets never do. */
function restoreRows(key: string): ComposerFileRow[] {
  try {
    const saved = JSON.parse(localStorage.getItem(FILE_JOB_DRAFT_PREFIX + key) ?? "[]")
    if (!Array.isArray(saved) || saved.length > MAX_ATTACHMENT_PICKER_FILES) return []
    return saved.filter(row => typeof row.id === "string" && typeof row.filename === "string" &&
      Number.isSafeInteger(row.attempt)).map(row => ({
        id: row.id, filename: row.filename, attempt: row.attempt,
      state: row.state === "ready" ? "ready" : typeof row.receiptToken === "string" ? "saving" : "failed",
      receiptToken: typeof row.receiptToken === "string" ? row.receiptToken : undefined,
      receiptScope: row.receiptScope,
      error: row.state === "ready" ? undefined : pendingMessage
      }))
  } catch { return [] }
}

export function hasPendingComposerFileJobs(key: string) {
  return restoreRows(key).some(row => row.state !== "ready")
}

export function orderedComposerFileRows(files: readonly FileAttachment[], rows: readonly ComposerFileRow[], transferring = false):
  Array<{ file: FileAttachment; index: number } | { job: ComposerFileRow }> {
  const byId = new Map(files.map((file, index) => [(file as TaggedFile).draftJobId, { file, index }]))
  const ids = new Set(rows.map(row => row.id))
  const ordered: Array<{ file: FileAttachment; index: number } | { job: ComposerFileRow }> =
    files.map((file, index) => ({ file, index })).filter(({ file }) => !ids.has((file as TaggedFile).draftJobId ?? ""))
  for (const row of rows) {
    const ready = byId.get(row.id)
    if (ready && (row.state === "ready" || transferring)) ordered.push(ready)
    else if (row.state !== "ready") ordered.push({ job: row })
  }
  return ordered
}

export class ComposerFileJobs {
  // A remounted composer must observe the original handoff until its host ACK settles.
  private static readonly saving = new Map<string, ComposerFileJobs>()
  static forDraft(key: string) { return this.saving.get(key) ?? new ComposerFileJobs(key) }
  static rekey(from: string, to: string, nextScope?: FileJobScope) {
    if (from === to) return
    try {
      const sourceKey = FILE_JOB_DRAFT_PREFIX + from
      const targetKey = FILE_JOB_DRAFT_PREFIX + to
      const source = localStorage.getItem(sourceKey)
      if (source) {
        let value = source
        if (nextScope) {
          try {
            const rows = JSON.parse(source)
            if (Array.isArray(rows))
              value = JSON.stringify(rows.map(row => row && typeof row === "object" && row.receiptToken
                ? { ...row, receiptScope: nextScope }
                : row))
          } catch { /* Keep the original durable descriptor for recovery. */ }
        }
        localStorage.setItem(targetKey, value)
        localStorage.removeItem(sourceKey)
      }
    } catch { /* A disabled browser store still permits the active handoff. */ }
    const controller = this.saving.get(from)
    if (controller) {
      this.saving.delete(from)
      this.saving.set(to, controller)
    }
  }
  private rows: ComposerFileRow[]
  private readonly listeners = new Set<() => void>()
  private readonly inputs = new Map<string, ComposerFileInput>()
  private readonly tickets = new Map<string, FileJobTicket>()
  private readonly transfers = new Map<string, () => void>()
  private readonly reservations = new Map<string, Promise<void>>()
  private readonly reads = new Map<string, AbortController>()
  private recovering = false
  private live = true
  private bound?: JobOptions
  configure(options: JobOptions) { this.bound = options }
  private options() { if (!this.bound) throw new Error("草稿尚未就绪"); return this.bound }
  constructor(private readonly key: string) {
    this.rows = restoreRows(key)
  }
  async recoverHandoffs() {
    const options = this.options()
    if (!this.live || this.recovering) return
    const tickets = this.rows.filter(row => row.receiptToken && !this.transfers.has(row.id)).map(row => ({
      token: row.receiptToken!, attachmentId: row.id, attempt: row.attempt
    }))
    if (!tickets.length) return
    this.recovering = true
    try {
      for (const ticket of tickets) {
        const row = this.rows.find(row => row.id === ticket.attachmentId && row.receiptToken === ticket.token)
        if (!row) continue
        const scope = row.receiptScope ?? options.scope
        if (!scope) throw new Error("原草稿不可用")
        this.patch(ticket.attachmentId, { state: "saving", canRetry: false })
        const accepted = await window.api.file.acceptedJobIds?.(scope, [ticket]) ?? []
        if (!this.live) return
        const id = ticket.attachmentId
        const held = options.holds?.(ticket) ?? false
        if (held && accepted.includes(id)) this.patch(id, { state: "ready", receiptToken: undefined, error: undefined })
        else {
          if (!accepted.includes(id)) await window.api.file.cancelJob(ticket)
          if (!this.live) return
          options.retract(id, ticket.attempt)
          this.patch(id, { state: "failed", error: pendingMessage, receiptToken: undefined, canRetry: false })
        }
        this.forgetReceipts(scope, [ticket])
      }
    } catch (error) {
      if (this.live) for (const row of this.rows.filter(row => row.receiptToken && !this.transfers.has(row.id))) {
        const failure = error instanceof Error ? error : new Error("未能确认附件保存结果，请重试核对。")
        this.patch(row.id, { state: "failed", error: failure.message, canRetry: true })
        try { options.onError?.(row.id, failure) } catch { /* Error reporting must not change job state. */ }
      }
    } finally { this.recovering = false }
  }
  private forgetReceipts(scope: FileJobScope, tickets: FileJobTicket[]) {
    // A failed storage write may leave the marker on disk for a later recovery.
    try {
      const rows = JSON.parse(localStorage.getItem(FILE_JOB_DRAFT_PREFIX + this.key) ?? "[]")
      if (!Array.isArray(rows) || rows.some(row => tickets.some(ticket => ticket.token === row?.receiptToken))) return
    } catch { return }
    void window.api.file.forgetAcceptedJobs?.(scope, tickets).catch(() => undefined)
  }
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  snapshot = () => this.rows
  hasUnresolved = () => this.rows.some(row => row.state !== "ready")
  private update(rows: ComposerFileRow[], persist = true) {
    this.rows = rows
    try {
      if (persist && this.hasUnresolved()) localStorage.setItem(FILE_JOB_DRAFT_PREFIX + this.key,
        JSON.stringify(rows.map(({ id, filename, state, attempt, receiptToken, receiptScope }) =>
          ({ id, filename, state, attempt, receiptToken, receiptScope: receiptToken ? receiptScope : undefined }))))
      else localStorage.removeItem(FILE_JOB_DRAFT_PREFIX + this.key)
    } catch { /* A disabled browser store still permits the current draft. */ }
    for (const fn of this.listeners) fn()
  }
  private patch(id: string, change: Partial<ComposerFileRow>) {
    this.update(this.rows.map(row => row.id === id ? { ...row, ...change } : row))
  }
  private current(id: string, attempt: number) {
    return this.live && this.rows.some(row => row.id === id && row.attempt === attempt &&
      (row.state === "waiting" || row.state === "reading"))
  }
  private release(id: string) {
    if (this.transfers.has(id)) return
    this.reads.get(id)?.abort()
    this.reads.delete(id)

    const ticket = this.tickets.get(id)
    this.tickets.delete(id)
    if (ticket) {
      const old = this.reservations.get(id)
      const released = Promise.all([old, window.api.file.cancelJob(ticket).catch(() => undefined)]).then(() => {})
      this.reservations.set(id, released)
      void released.then(() => { if (this.reservations.get(id) === released) this.reservations.delete(id) })
    }
  }
  mount() { this.live = true }
  dispose() {
    this.live = false
    for (const id of this.tickets.keys()) this.release(id)
    for (const input of this.inputs.values()) if (input.kind === "clipboard") window.api.file.forgetClipboardImage(input.token)
    this.inputs.clear()
    if (this.hasUnresolved()) this.update(this.rows.map(row => row.state === "ready" || row.state === "saving" ? row :
      { ...row, state: "failed", error: pendingMessage, canRetry: false }), restoreRows(this.key).length > 0)
  }
  restoreUnready(id: string, filename: string, attempt = 1) {
    if (!this.live || this.rows.some(row => row.id === id)) return
    this.update([...this.rows, { id, filename, attempt, state: "failed", error: pendingMessage }])
  }
  cancel = (id: string) => {
    if (!this.rows.some(row => row.id === id && ["waiting", "reading"].includes(row.state))) return
    this.release(id)
    const input = this.inputs.get(id)
    const canRetry = input?.kind === "file" || input?.kind === "workspace"
    if (input?.kind === "clipboard") window.api.file.forgetClipboardImage(input.token)
    if (!canRetry) this.inputs.delete(id)
    this.patch(id, { state: "cancelled", error: "已取消", canRetry })
  }
  remove = (id: string) => {
    if (this.transfers.has(id)) return
    const row = this.rows.find(row => row.id === id)
    if (row?.receiptToken) {
      if (row.state !== "failed") return
      // Removal is local even when the original group member is gone. The host may
      // release a still-prepared job for this window, but an accepted ticket owns no job.
      this.options().retract(id, row.attempt)
      void window.api.file.cancelJob({ token: row.receiptToken, attachmentId: id, attempt: row.attempt }).catch(() => undefined)
    }
    this.release(id)
    const input = this.inputs.get(id)
    if (input?.kind === "clipboard") window.api.file.forgetClipboardImage(input.token)
    this.inputs.delete(id)
    this.update(this.rows.filter(row => row.id !== id))
  }
  discard = (id: string) => {
    if (this.transfers.has(id)) return
    const row = this.rows.find((item) => item.id === id)
    if (!row) return
    this.options().retract(id, row.attempt)
    if (row.receiptToken)
      void window.api.file.cancelJob({ token: row.receiptToken, attachmentId: id, attempt: row.attempt }).catch(() => undefined)
    this.release(id)
    const input = this.inputs.get(id)
    if (input?.kind === "clipboard") window.api.file.forgetClipboardImage(input.token)
    this.inputs.delete(id)
    this.update(this.rows.filter((item) => item.id !== id))
  }
  retry = async (id: string) => {
    if (this.rows.some(row => row.id === id && row.receiptToken)) return this.recoverHandoffs()
    const input = this.inputs.get(id)
    if (input) await this.reselect(id, input)
  }
  reselect = async (id: string, input: ComposerFileInput) => {
    const row = this.rows.find(row => row.id === id)
    if (!row || row.receiptToken || !this.live || !["failed", "cancelled"].includes(row.state)) return
    this.release(id)
    const next: ComposerFileRow = { id, state: "waiting", attempt: row.attempt + 1, filename: inputName(input) }
    this.inputs.set(id, input)
    this.patch(id, next)
    await this.start([next])
  }
  /** Keep the detached excerpt as the only published card until the host accepts
   * the new private input. The editor anchor survives, the file grant does not. */
  async pickBotReplacement(old: FileAttachment, maxChars: number, current: () => boolean) {
    const { scope, context, budget, validate } = this.options()
    if (scope?.kind !== "bot" || scope.groupId || !old.originalUnavailable || old.botInputId ||
        !this.live || !current()) return []
    const api = window.api.file
    const result = await api.select(scope)
    if (result.error) throw new Error(result.error)
    if (result.canceled || !this.live || !current()) return []
    if (result.files.length !== 1) throw new Error("请为该项重新选择一个文件。")
    const totals = budget()
    const remaining = { ...totals, count: Math.max(0, totals.count - 1),
      bytes: Math.max(0, totals.bytes - old.size), chars: Math.max(0, totals.chars - old.content.length),
      jobIds: totals.jobIds?.filter(id => id !== fileJobId(old)) }
    const attachmentId = old.attachmentId ?? crypto.randomUUID()
    const [ticket] = await api.reserveJobs({ ...scope, ...context?.() }, [{
      attachmentId, attempt: 1, source: { kind: "selected", ...result.files[0] }
    }], remaining)
    let accepted = false
    try {
      if (!this.live || !current()) return []
      await api.activateJob(ticket)
      const file = await api.runJob(ticket, undefined, scope.fairText ? MAX_ATTACHMENT_TOTAL_CHARS : maxChars, remaining)
      if (!this.live || !current()) return []
      validate?.(file)
      if (!file.botInputId) throw new Error("未能保留所选原文件，原草稿已保留。")
      const picked = { ...initializeDraftSelection(file, scope), attachmentId }
      await api.acceptJob(ticket)
      accepted = true
      if (!this.live || !current()) return []
      rememberDraftDocument(picked, ticket)
      rememberQaImport(picked, ticket, scope)
      return [picked]
    } finally {
      if (!accepted) await api.cancelJob(ticket).catch(() => undefined)
    }
  }

  add = async (inputs: ComposerFileInput[], mentions?: WorkspaceSubmission, admitted?: (ids: string[]) => unknown) => {
    if (!inputs.length || !this.live || !this.options().scope) { forgetPaste(inputs); return [] }
    const budget = this.options().budget()
    const pending = this.rows.filter(row => row.state !== "ready")
    const published = new Set(budget.jobIds)
    const unpublished = pending.filter(row => !published.has(row.id))
    const policy = this.options().policy ?? DEFAULT_ATTACHMENT_BUDGET_POLICY
    if (inputs.length + budget.count - (mentions?.replacedCount ?? 0) + unpublished.length > policy.maxFiles) {
      forgetPaste(inputs)
      throw new Error(`附件超过客户端处理上限（${policy.maxFiles} 个）`)
    }
    const bytes = inputs.flatMap((input): { name: string; size: number }[] =>
      input.kind === "file" ? [input.file] :
        input.kind === "clipboard" ? [{ name: input.filename, size: input.size }] : [])
    const error = browserFileBudgetError(bytes, budget.bytes, policy)
    if (error) {
      forgetPaste(inputs)
      throw new Error(error)
    }
    // Earlier ready entries are already in the draft in selection order.
    const retained = pending.length ? this.rows : []
    const rows = inputs.map(input => {
      const id = crypto.randomUUID()
      this.inputs.set(id, input)
      return { id, filename: inputName(input), attempt: 1, state: "waiting" as const }
    })
    this.update([...retained, ...rows])
    // Before admission the old chips remain intact. Once claimed, each source has a
    // durable placeholder and a retryable workspace job, including host reservation failures.
    mentions?.claim()
    if (admitted?.(rows.map(row => row.id)) === false) {
      // A saving attachment intersected the replacement. No new atom was inserted.
      for (const row of rows) this.remove(row.id)
      forgetPaste(inputs.filter(input => input.kind === "clipboard-request"))
      return []
    }
    await this.start(rows, Boolean(mentions && this.options().scope?.kind === "bot"))
    return rows.map(row => row.id)
  }
  private async start(rows: ComposerFileRow[], shareMentionText = false) {
    const { scope, budget } = this.options()
    if (!scope) return
    const reservable: ComposerFileRow[] = []
    for (const row of rows) {
      const input = this.inputs.get(row.id)
      if (input?.kind === "clipboard-request") {
        try {
          const image = await input.metadata
          if (!this.current(row.id, row.attempt)) {
            if (image) window.api.file.forgetClipboardImage(image.token)
            continue
          }
          if (!image) {
            this.fail(row.id, new Error("剪贴板图片不可用，请重新选择或移除。"))
            continue
          }
          this.inputs.set(row.id, { kind: "clipboard", ...image })
          this.patch(row.id, { filename: image.filename })
        } catch (e) {
          if (this.current(row.id, row.attempt)) this.fail(row.id, e)
          continue
        }
      }
      if (this.current(row.id, row.attempt)) reservable.push(row)
    }
    if (!reservable.length) return
    // A cancelled reservation may still be stat'ing a selected original. Wait for
    // its ticket to be returned and revoked only when retrying that same row.
    const prior = reservable.flatMap(row => this.reservations.get(row.id) ?? [])
    let releaseReservation!: () => void
    const reserved = new Promise<void>(resolve => { releaseReservation = resolve })
    for (const row of reservable) this.reservations.set(row.id, reserved)
    const running: Promise<void>[] = []
    try {
      if (prior.length) await Promise.all(prior)
      const current = reservable.filter(row => this.current(row.id, row.attempt))
      if (!current.length) return
      const paths = shareMentionText && !scope.fairText ? current.flatMap(row => {
        const input = this.inputs.get(row.id)
        return input?.kind === "workspace" ? [input.filePath] : []
      }) : []
      const policy = this.options().policy ?? DEFAULT_ATTACHMENT_BUDGET_POLICY
      let remaining = Math.max(0, policy.maxTextChars - budget().chars)
      const nextBudget = paths.length ? botMentionTextBudgets(paths, remaining) : undefined
      const tickets = await window.api.file.reserveJobs({ ...scope, ...this.options().context?.() }, current.map(row => ({
        attachmentId: row.id, attempt: row.attempt, source: source(this.inputs.get(row.id)!)
      })), budget(), current.map(row => {
        const input = this.inputs.get(row.id)
        return input?.kind === "file" ? input.file : null
      }))
      let priorText = Promise.resolve()
      await Promise.all(tickets.map(async ticket => {
        if (!this.current(ticket.attachmentId, ticket.attempt)) {
          await window.api.file.cancelJob(ticket).catch(() => undefined)
          return
        }
        this.tickets.set(ticket.attachmentId, ticket)
        const input = this.inputs.get(ticket.attachmentId)
        if (nextBudget && input?.kind === "workspace" && !isChatImagePath(input.filePath)) {
          // These excerpts share one ordered character budget. Return a short excerpt's
          // unused space to the next file, using the same policy as the A2 inspection.
          priorText = priorText.then(async () => {
            const cap = nextBudget(input.filePath, remaining)
            input.maxChars = cap
            const used = await this.run(ticket, scope)
            remaining -= used ?? (this.inputs.has(ticket.attachmentId) ? cap : 0)
          })
          running.push(priorText)
        } else {
          if (nextBudget && input?.kind === "workspace") input.maxChars = 0
          running.push(this.run(ticket, scope).then(() => undefined))
        }
      }))
    } catch (e) {
      for (const row of reservable) if (this.current(row.id, row.attempt)) this.fail(row.id, e)
    } finally {
      releaseReservation()
      for (const row of reservable)
        if (this.reservations.get(row.id) === reserved) this.reservations.delete(row.id)
    }
    await Promise.all(running)
  }
  private fail(id: string, error: unknown) {
    const failure = error instanceof Error ? error : new Error(String(error || "文件解析失败"))
    const input = this.inputs.get(id)
    if (input?.kind === "clipboard") window.api.file.forgetClipboardImage(input.token)
    const canRetry = input?.kind === "file" || input?.kind === "workspace"
    if (!canRetry) this.inputs.delete(id)
    const message = cleanIpcError(failure).split(/\r?\n/, 1)[0]
    this.patch(id, { state: "failed", error: message || "文件准备失败", canRetry, receiptToken: undefined })
    try { this.options().onError?.(id, failure) } catch { /* Error reporting must not change job state. */ }
  }
  private async run(ticket: FileJobTicket, scope: FileJobScope) {
    const { attachmentId: id, attempt } = ticket
    const api = window.api.file
    if (!this.current(id, attempt)) { await api.cancelJob(ticket).catch(() => undefined); return }
    this.tickets.set(id, ticket)
    try {
      await api.activateJob(ticket)
      if (!this.current(id, attempt)) return
      this.patch(id, { state: "reading" })
      if (!this.current(id, attempt)) return
      const input = this.inputs.get(id)!
      let bytes: ArrayBuffer | undefined
      if (input.kind === "file") {
        const read = new AbortController()
        this.reads.set(id, read)
        try { bytes = await readFileJobBytes(input.file, read.signal) }
        finally { if (this.reads.get(id) === read) this.reads.delete(id) }
      } else if (input.kind === "clipboard") bytes = await api.readClipboardImage(input.token, ticket)
      if (!this.current(id, attempt)) return
      const currentBudget = this.options().budget()
      const available = Math.max(0, MAX_ATTACHMENT_TOTAL_CHARS - currentBudget.chars)
      const policy = this.options().policy ?? DEFAULT_ATTACHMENT_BUDGET_POLICY
      const maxLength = scope.fairText ? policy.maxTextChars :
        input.kind === "workspace" ? Math.min(input.maxChars ?? available, available) : available
      const result = await api.runJob(ticket, bytes, maxLength, currentBudget)
      if (!this.current(id, attempt)) return
      this.options().validate?.(result)
      const { workspacePath, publish, retract } = this.options()
      const tagged: TaggedFile = { ...initializeDraftSelection(result, scope),
        attachmentId: result.attachmentId ?? id, draftJobId: id, draftJobAttempt: attempt }
      if (workspacePath && input.kind === "workspace") {
        tagged.draftWorkspaceJob = workspacePath.replace(/[/\\]+$/, "") + "/" + input.filePath.replace(/^[/\\]+/, "")
        tagged.draftJobWorkspace = workspacePath
      }
      rememberDraftDocument(tagged, ticket)
      rememberQaImport(tagged, ticket, scope)
      this.transfers.set(id, () => retract(id))
      ComposerFileJobs.saving.set(this.key, this)
      this.patch(id, { state: "saving", receiptToken: ticket.token, receiptScope: scope })
      if (!this.live) throw new Error("草稿已关闭，请重新选择附件。")
      await publish(tagged, files => {
        const ordered = orderedComposerFileRows([...files, tagged], this.rows, true)
        return ordered.flatMap(row => "file" in row ? [row.file] : [])
      })
      if (!restoreRows(this.key).some(row => row.id === id && row.receiptToken === ticket.token)) {
        throw new Error("无法保存文件接管记录，请检查草稿存储后重试。")
      }
      const recoverable = Boolean(this.options().holds && api.acceptedJobIds && api.forgetAcceptedJobs)
      try { await api.acceptJob(ticket, recoverable) }
      catch (error) {
        if (!api.acceptedJobIds) throw error
        let accepted: string[]
        try { accepted = await api.acceptedJobIds(scope, [ticket]) }
        catch {
          // The commit result is unknown. Keep its original descriptor and proof until verified.
          this.transfers.delete(id)
          this.tickets.delete(id)
          const failure = new Error("未能确认附件保存结果，请重试核对。")
          this.patch(id, { state: "failed", error: failure.message, canRetry: true })
          try { this.options().onError?.(id, failure) } catch { /* Error reporting must not change job state. */ }
          return
        }
        if (!accepted.includes(id)) throw error
      }
      this.transfers.delete(id)
      this.tickets.delete(id)
      this.inputs.delete(id)
      this.patch(id, { state: "ready", error: undefined, canRetry: false, receiptToken: undefined })
      if (recoverable) this.forgetReceipts(scope, [ticket])
      return result.content.length
    } catch (e) {
      const retract = this.transfers.get(id)
      if ((retract && this.rows.some(row => row.id === id && row.attempt === attempt)) || this.current(id, attempt)) {
        this.transfers.delete(id)
        if (retract) retract()
        this.release(id)
        this.fail(id, e)
        // The original draft's persistence subscription may already be unmounted. Its next
        // hydration must remove any rejected descriptor left on disk before offering a retry.
        if (retract && !this.live) this.patch(id, { state: "saving", receiptToken: ticket.token, receiptScope: scope })
      }
    } finally {
      if (!this.transfers.size && ComposerFileJobs.saving.get(this.key) === this) ComposerFileJobs.saving.delete(this.key)
    }
    return undefined
  }
}

export function useComposerFileJobs(options: JobOptions) {
  const key = options.key
  const controller = useMemo(() => ComposerFileJobs.forDraft(key), [key])
  useLayoutEffect(() => { controller.configure(options) })
  useLayoutEffect(() => { controller.mount(); return () => controller.dispose() }, [controller])
  useLayoutEffect(() => { if (!options.deferRecovery) void controller.recoverHandoffs() }, [controller, options.deferRecovery])
  const rows = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot)
  return { controller, rows, blocked: controller.hasUnresolved(), hasUnresolved: controller.hasUnresolved,
    add: controller.add, retry: controller.retry, cancel: controller.cancel, remove: controller.remove, discard: controller.discard, reselect: controller.reselect }
}

export function readComposerPaste(data: DataTransfer, trusted: boolean) {
  // Match the textarea's LF value before computing any offsets or folding text.
  const text = data.getData("text/plain").replace(/\r\n?/g, "\n")
  const list = Array.from(data.files ?? [])
  // Choose one clipboard representation, then give every file in it a job.
  // Filtering individual entries could silently send only part of the batch.
  const useList = list.length > 0
  const itemFiles = useList ? [] : Array.from(data.items ?? []).flatMap(item => {
    const file = item.kind === "file" ? item.getAsFile() : null
    return file ? [file] : []
  })
  const files = useList ? list : itemFiles
  if (files.length)
    return { handled: true, inputs: Promise.resolve(files.map(file => ({ kind: "file" as const, file }))), text }
  const types = Array.from(data.types ?? [])
  const bitmap = trusted && (types.some(type => /^image\//i.test(type)) || (!text && !types.length))
  const inputs: ComposerFileInput[] = bitmap ? [{ kind: "clipboard-request", metadata: window.api.file.clipboardImage() }] :
    []
  return { handled: inputs.length > 0, inputs: Promise.resolve(inputs), text }
}
