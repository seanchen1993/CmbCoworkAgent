import { randomUUID } from "node:crypto"
import { type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { z } from "zod"
import type { AttachmentQaTarget } from "../../shared/attachment-qa"
import type { DraftExcerpt, FileJobScope, FileJobTicket } from "../../shared/file-jobs"
import type { FileAttachment } from "../../shared/file-attachment"
import type { PreviewPixels } from "../../shared/attachment-preview"
import { getProjectThreadSearchRoute } from "../../shared/thread-search-scope"
import type { DeferredSource } from "../deferred-allocation"
import { DeferredPreview } from "../deferred-preview"
import { validatePreviewQuery } from "../attachment-preview"
import type { FileJobAdapter } from "../file-jobs"
import { hasNarrowedAttachmentSelection } from "../../shared/attachment-selection"
import { orderedAttachmentFiles, type AttachmentPartV2 } from "../../shared/attachment-message-v2"
import type { AttachmentDeliveryScope } from "../../shared/attachment-delivery"
import { captureMessageImageHistory, captureOrdinaryImageDraft } from "../workspace-chat-image"
import { DESKTOP_PROJECTION_VERSION } from "./indexer"
import { wordTextVersion } from "./index-projection"
import { createSessionDocuments, type SessionBatch, type InlineDocuments } from "./inline"
import { completeDirectText } from "./review-pages"
import { documentToolsFor } from "../models/document-tools"
import { getDb } from "../db"
import { fileJobReceiptScope } from "../db/file-job-receipts"
import { desktopAttachmentEnabled as enabled, draftExcerpts, isDeferredDocumentEnabled } from "../draft-excerpts"
import { assertChatAttachmentWindow } from "../ipc/chat-attachment-window"
import { getUserInfo } from "../storage"
import { resolveSidebarSession } from "../services/sidebar-session"
import { QaHistory, PENDING_DOCUMENT_LIFETIME, checkHistoryCapacity, checksum, type QaEntry, type QaFile } from "./history"
export const ON_DEMAND_PROJECTION_VERSION = DESKTOP_PROJECTION_VERSION + "-on-demand-1"

export function desktopHistorySeal(
  route: string, submission: string, entries: QaEntry[], images: boolean, incompleteBatch?: boolean
) {
  return {
    route,
    version: entries.some(entry => entry.unscanned) ? ON_DEMAND_PROJECTION_VERSION : DESKTOP_PROJECTION_VERSION,
    projection: checksum(JSON.stringify([submission, entries, images, incompleteBatch]))
  }
}
const denied = "附件权限或文件版本已变更，请检查会话并重新添加文件"
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0]+$/)
const ticket = z.strictObject({ token: id, attachmentId: id, attempt: z.int().positive() })
const target = z.strictObject({
  recipient: id.optional(),
  scope: z.object({
    kind: z.enum(["thread", "bot"]),
    entry: z.enum(["ordinary", "project", "feature", "bot-private", "bot-group"]),
    fairText: z.literal(true),
    modelId: id.optional(),
    workspacePath: z.string().max(32768).nullable().optional(),
    threadId: id.optional(),
    botId: id.optional(),
    workId: id.optional(),
    groupId: id.optional(),
    previewOnly: z.literal(false).optional()
  })
})
export function proof(scope: FileJobScope, adapter: Pick<FileJobAdapter, "receiptOwner">) {
  const user = getUserInfo()
  // An unconfigured local profile has its own domain. A malformed sign-in
  // must not silently acquire that domain.
  if (user !== null && ![user.sapId, user.ystId].some((v) => typeof v === "string" && v.trim()))
    throw new Error(denied)
  return checksum(
    JSON.stringify([
      fileJobReceiptScope(scope, adapter.receiptOwner),
      scope.entry,
      user?.sapId,
      user?.ystId
    ])
  )
}

// Bind picker and reservation before copying bytes, then recheck active draft policy on every use.
export function captureDeferredRegistration(
  scope: Extract<FileJobScope, { kind: "thread" }>,
  draft: ReturnType<typeof captureOrdinaryImageDraft>
) {
  const owner = { receiptOwner: {
    threadId: scope.threadId, workspacePath: draft.root, incarnation: draft.identity
  } }
  const identity = () => {
    const route = getProjectThreadSearchRoute(JSON.parse(draft.assertCurrent().metadata || "{}"))
    const entry = route?.kind === "featureSession" ? "feature" : route ? "project" : "ordinary"
    if (!isDeferredDocumentEnabled(scope) || entry !== scope.entry) throw new Error(denied)
    // Include the transient login generation only for in-memory drafts. The
    // persistent proof must remain stable across a normal application restart.
    return JSON.stringify([route, proof(scope, owner), resolveSidebarSession(getUserInfo()).session])
  }
  const captured = identity()
  return () => {
    if (identity() !== captured) throw new Error(denied)
  }
}

type Capture = (scope: FileJobScope, event: IpcMainInvokeEvent, check: () => void) => FileJobAdapter
type ExcerptGrant = {
  draft: string
  entry: NonNullable<FileJobScope["entry"]>
  authority: string
}
type Retained = QaFile & {
  owner: number
  proof: string
  expires: number
  ticket?: FileJobTicket
  accepted?: boolean
  validateOwner: () => void
  validateDraft?: () => void
  draftToken?: string
  imageCount?: number
  wordDrawingOrder?: FileAttachment["wordDrawingOrder"]
  pending?: string
  released?: boolean
  deferred?: boolean
  excerptGrant?: ExcerptGrant
  delivery?: AbortController
  preview?: DeferredPreview
}
const desktop: { current?: DesktopQuestions } = {}

export function releaseTurnDocuments(owner: number, files: FileAttachment[]) {
  desktop.current?.discardPending(
    owner,
    files.flatMap((f) => (f.inlineKey ? [f.inlineKey] : []))
  )
}

type Turn = {
  owner: number
  threadId: string
  modelId: string
  routeFingerprint: string
  check(): void
  messageId?: string
  resume?: { directoryKey?: string; submission?: string }
  delivery?: AttachmentDeliveryScope
  files?: FileAttachment[]
  parts?: AttachmentPartV2[]
}

export async function desktopTurnDocuments(turn: Turn) {
  if (turn.files?.some(file => file.onDemand)) {
    const documents = await desktop.current?.documents(turn)
    if (!documents) throw new Error(denied)
    return documents
  }
  // A missing optional snapshot must never invalidate a normal message.
  try {
    return await desktop.current?.documents(turn)
  } catch {
    console.warn("[Attachments] Original unavailable for this turn")
    return undefined
  }
}

function projectIdentity(draft: ReturnType<typeof captureOrdinaryImageDraft>) {
  const route = getProjectThreadSearchRoute(JSON.parse(draft.assertCurrent().metadata || "{}"))
  return checksum(JSON.stringify(route))
}

// Local previews use the original route, even before the live turn receives its
// first reply. This does not grant model access to an unconfirmed submission.
export async function restoreSentSource(
  threadId: string, submission: string, position: number, filename: string, check: () => void,
  readOriginal: () => Promise<Uint8Array>,
  sending: () => boolean = () => false
) {
  // A local Bot work may now own this thread. Its ordinary history remains
  // readable, but the work does not inherit the user's model or draft grants.
  const draft = captureMessageImageHistory(threadId, undefined, check)
  const entry = () => {
    const route = getProjectThreadSearchRoute(JSON.parse(draft.assertCurrent().metadata || "{}"))
    return route?.kind === "featureSession" ? "feature" : route ? "project" : "ordinary"
  }
  const scope: FileJobScope = {
    kind: "thread", threadId, workspacePath: draft.root, entry: entry(), fairText: true
  }
  const owner = { receiptOwner: { threadId, workspacePath: draft.root, incarnation: draft.identity } }
  const stamp = proof(scope, owner)
  const session = resolveSidebarSession(getUserInfo()).session
  const db = getDb()
  const history = new QaHistory(db, { thread: threadId, domain: checksum(JSON.stringify([stamp, undefined])) })
  // The sent card can mount just before history.create publishes its manifest.
  let item = history.inline(submission, true)
  for (let retry = 0; !item && retry < 20 && sending(); retry++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    check()
    item = history.inline(submission, true)
  }
  if (!item) throw new Error(denied)
  const index = item.entries.findIndex(value => value.position === position)
  const source = item.entries[index]
  if (!source?.unscanned || source.name !== filename || item.files[index] !== filename)
    throw new Error(denied)
  const current = () => {
    if (entry() !== scope.entry || source.project !== projectIdentity(draft) ||
        proof(scope, owner) !== stamp ||
        resolveSidebarSession(getUserInfo()).session !== session) throw new Error(denied)
    const route = db.exec(
      `SELECT json_extract(images_json,'$.attachmentDelivery.routeFingerprint')
       FROM chat_image_messages WHERE thread_id=? AND json_extract(images_json,'$.submissionId')=?
       AND (json_extract(images_json,'$.deliveryStatus')='confirmed'
         OR (? AND coalesce(json_extract(images_json,'$.deliveryStatus'),'pending')='pending'))`,
      [threadId, submission, Number(sending())]
    )[0]?.values[0]?.[0]
    if (typeof route !== "string" || !route) throw new Error(denied)
    history.verify(item.id, desktopHistorySeal(route, submission, item.entries,
      item.images, item.incompleteBatch), true)
  }
  current()
  const bytes = await readOriginal()
  current()
  if (source.size !== bytes.length || source.sha256 !== checksum(bytes)) throw new Error(denied)
  return { bytes, check: current }
}

export class DesktopQuestions {
  private drafts = new Map<string, Retained>()
  private used = 0
  private scanning = false
  constructor(
    ipc: IpcMain,
    private getWindow: () => BrowserWindow | null,
    private capture: Capture
  ) {
    const handle = (
      method: string,
      run: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    ) => {
      ipc.handle("file-jobs:qa-" + method, async (event, ...args) => {
        try {
          assertChatAttachmentWindow(event, this.getWindow)
          return await run(event, ...args)
        } catch {
          throw new Error("无法访问本机会话附件，请检查会话或重新打开")
        }
      })
    }
    handle("list", (event, t) => this.context(event, t).history.list())
    handle("read", (event, t, key) => this.context(event, t).history.read(z.uuid().parse(key)))
    handle("remove", (event, t, key) => {
      const ctx = this.context(event, t)
      const id = z.uuid().parse(key)
      ctx.history.read(id)
      ctx.history.remove(id)
    })
    desktop.current = this
    handle("release", (event, input) => this.release(event.sender.id, ticket.parse(input)))
  }

  retain(
    owner: number,
    scope: FileJobScope,
    adapter: FileJobAdapter,
    token: string,
    name: string,
    bytes: Uint8Array
  ) {
    if (!enabled(scope) || !bytes.length || this.drafts.has(token)) return
    if (
      scope.kind !== "thread" ||
      this.drafts.size >= 512 ||
      this.used + bytes.length > 128 * 1024 * 1024
    )
      return
    // This optional staging copy must never turn a direct-send job into a failure.
    try {
      const stamp = proof(scope, adapter)
      this.drafts.set(token, {
        owner,
        proof: stamp,
        validateOwner: () => {
          adapter.assertCurrent()
          if (!enabled(scope) || proof(scope, adapter) !== stamp) throw new Error(denied)
        },
        name,
        bytes: Uint8Array.from(bytes),
        expires: Date.now() + PENDING_DOCUMENT_LIFETIME
      })
      this.used += bytes.length
      return true
    } catch {
      return
    }
  }

  publish(t: FileJobTicket, file: FileAttachment, check: () => void, excerptGrant?: ExcerptGrant) {
    const record = this.drafts.get(t.token)
    if (!record) {
      if (file.deferredDocument) throw new Error(denied)
      return
    }
    if (
      !file.draftTextToken ||
      file.image ||
      file.draftImageOnly ||
      file.fileInfoOnly ||
      file.size !== record.bytes.length ||
      file.filename !== record.name
    ) {
      this.rollback(t.token)
      if (file.deferredDocument) throw new Error(denied)
      return
    }
    record.imageCount = file.embeddedImageCount ?? file.embeddedImages?.length ?? 0
    record.wordDrawingOrder = file.wordDrawingOrder
    record.draftToken = file.draftTextToken
    record.ticket = t
    record.validateDraft = check
    if (file.deferredDocument) {
      record.deferred = true
      record.excerptGrant = excerptGrant
      record.delivery = new AbortController()
    }
    else file.inlineAvailable = true
  }

  private assertLive(t: FileJobTicket, record: Retained) {
    if (this.drafts.get(t.token) !== record || record.released) throw new Error(denied)
    try {
      if (record.expires <= Date.now() || !record.validateDraft)
        throw new Error(denied)
      record.validateOwner()
      record.validateDraft()
    } catch {
      this.rollback(t.token)
      throw new Error(denied)
    }
  }

  assertPrepared(t: FileJobTicket) {
    const record = this.drafts.get(t.token)
    if (!record?.deferred) throw new Error(denied)
    this.assertLive(t, record)
  }

  // A draft seal authenticates the immutable source. Only a separate matching
  // import ticket can turn that source into an automatic reading grant.
  validateDeferredDrafts(
    owner: number, scope: FileJobScope, adapter: FileJobAdapter, files: FileAttachment[], raw?: unknown
  ) {
    const tickets = raw === undefined ? [] : z.array(ticket).max(256).parse(raw)
    const deferred = new Map([...this.drafts.values()].filter(record =>
      record.deferred && record.owner === owner && record.accepted
    ).map(record => [record.draftToken, record]))
    const sources = new Map<string, DeferredSource>()
    for (const file of files) {
      if (!file.deferredDocument) continue
      const token = file.draftTextToken
      const record = deferred.get(token)
      if (!token || !record?.ticket || !record.delivery ||
          record.ticket.attachmentId !== file.attachmentId || file.fairText !== true ||
          !file.selection || file.selection.inline || file.inlineKey !== undefined ||
          file.onDemand !== undefined || file.deferredRoute !== undefined ||
          file.sourceSeal !== adapter.seal!(file) || record.proof !== proof(scope, adapter))
        throw new Error(denied)
      deferred.delete(token)
      const t = record.ticket
      const check = () => {
        this.assertLive(t, record)
        if (record.pending && !scope.previewOnly) throw new Error("该文档已准备发送，请勿重复提交。")
      }
      check()
      sources.set(token, {
        owner, bytes: record.bytes, check, signal: record.delivery.signal,
        authorized: tickets.some(value => value.token === t.token && value.attempt === t.attempt &&
          value.attachmentId === t.attachmentId)
      })
    }
    return sources
  }

  private previewRecord(owner: number, raw: FileJobTicket) {
    const parsed = ticket.safeParse(raw)
    if (!parsed.success) return
    const t = parsed.data
    const record = this.drafts.get(t.token)
    if (!record?.deferred || !record.accepted || record.owner !== owner ||
        record.ticket?.attachmentId !== t.attachmentId || record.ticket.attempt !== t.attempt) return
    this.assertLive(t, record)
    return record
  }

  canPreview(owner: number, ticket: FileJobTicket) {
    return !!this.previewRecord(owner, ticket)
  }

  private previewAccess(owner: number, t: FileJobTicket, open = false) {
    const record = this.previewRecord(owner, t)
    if (!record) return
    const current = () => this.assertLive(t, record)
    if (open) record.preview ??= new DeferredPreview(record.name, record.bytes, current)
    const preview = record.preview
    if (!preview) return
    return {
      record,
      preview,
      check() {
        if (record.preview !== preview) throw new Error(denied)
        current()
      }
    }
  }

  async readDocument(owner: number, t: FileJobTicket) {
    const access = this.previewAccess(owner, t, true)
    if (!access) return null
    const { record } = access
    let excerpt: DraftExcerpt | undefined
    const document = await access.preview.read(record.excerptGrant ? value => { excerpt = value } : undefined)
    access.check()
    // Closing the panel cancels a pending read. A successfully opened excerpt
    // belongs to the live draft so the user may close the panel before sending.
    if (excerpt && record.excerptGrant && !document.unavailable) {
      draftExcerpts.remember({
        ...record.excerptGrant, owner, ticket: t, assertCurrent: () => this.assertPrepared(t)
      }, { draftTextToken: record.draftToken }, excerpt)
    }
    return document
  }

  async readFigures(owner: number, t: FileJobTicket, query: PreviewPixels) {
    validatePreviewQuery(query)
    const access = this.previewAccess(owner, t)
    if (!access || !["thumbnail", "full"].includes(query.kind)) throw new Error(denied)
    const figures = await access.preview.pixels(query)
    access.check()
    return figures
  }

  closePreview(owner: number, t: FileJobTicket) {
    const access = this.previewAccess(owner, t)
    if (!access) return
    access.record.preview = undefined
    access.preview.dispose()
  }

  accept(tickets: FileJobTicket[]) {
    for (const t of tickets) {
      const record = this.drafts.get(t.token)
      if (
        record?.ticket &&
        record.ticket.attempt === t.attempt &&
        record.ticket.attachmentId === t.attachmentId
      )
        record.accepted = true
    }
  }

  release(owner: number, t?: FileJobTicket) {
    const record = t && this.drafts.get(t.token)
    if (
      t &&
      record?.owner === owner &&
      record.ticket?.attachmentId === t.attachmentId &&
      record.ticket.attempt === t.attempt
    ) {
      if (record.pending) {
        record.released = true
        record.preview?.dispose()
        record.preview = undefined
        this.clearExcerpt(record)
      } else this.rollback(t.token)
    }
  }

  private clearExcerpt(record: Retained) {
    if (!record.excerptGrant || !record.draftToken) return
    record.excerptGrant = undefined
    draftExcerpts.releaseText(record.owner, record.draftToken)
  }

  discardPending(owner: number, keys: string[]) {
    for (const [token, item] of this.drafts) {
      if (item.owner !== owner) continue
      if (item.draftToken && keys.includes(item.draftToken)) this.clearExcerpt(item)
      if (!item.pending || !keys.includes(item.pending)) continue
      if (item.released) this.rollback(token)
      else item.pending = undefined
    }
  }

  rollback(token: string) {
    const record = this.drafts.get(token)
    if (!record) return
    this.used -= record.bytes.length
    this.drafts.delete(token)
    this.clearExcerpt(record)
    record.delivery?.abort()
    record.preview?.dispose()
  }

  // Background tabs can disappear without a renderer release. Scan only
  // accepted tickets, yielding between small batches of local lease checks.
  private scanDrafts() {
    if (this.scanning || !this.drafts.size) return
    this.scanning = true
    const tokens = [...this.drafts.keys()]
    const batch = () => {
      const until = performance.now() + 4
      for (let i = 0; i < 16 && tokens.length; i++) {
        const token = tokens.pop()!
        const item = this.drafts.get(token)
        if (!item?.accepted) continue
        try {
          item.validateOwner()
          if (!item.pending) item.validateDraft?.()
        } catch {
          this.rollback(token)
        }
        if (performance.now() >= until) break
      }
      if (tokens.length && this.drafts.size) setImmediate(batch)
      else this.scanning = false
    }
    batch()
  }

  sweep(owner?: number) {
    for (const [token, item] of this.drafts) {
      if (item.owner === owner || item.expires <= Date.now()) this.rollback(token)
    }
    if (owner === undefined) this.scanDrafts()
  }

  dispose() {
    if (desktop.current === this) desktop.current = undefined
    for (const token of this.drafts.keys()) this.rollback(token)
  }

  context(event: IpcMainInvokeEvent, raw: unknown) {
    const { scope, recipient } = target.parse(raw) as AttachmentQaTarget
    if (
      !enabled(scope) ||
      (scope.kind === "thread"
        ? !scope.threadId || recipient !== undefined
        : scope.kind !== "bot" || !scope.botId || (scope.groupId && !recipient))
    )
      throw new Error(denied)
    const window = () => assertChatAttachmentWindow(event, this.getWindow)
    const adapter = this.capture(scope, event, window)
    const stamp = proof(scope, adapter)
    const bot = scope.kind === "bot" ? scope : undefined
    const targetId = recipient ?? bot?.botId
    const who = () => {
      if (!bot) return
      const value = adapter.qaRecipient?.(targetId)
      if (!value) throw new Error(denied)
      return value
    }
    const label = who()?.name ?? "当前会话"
    const check = () => {
      window()
      adapter.assertCurrent()
      if (
        !enabled(scope) ||
        proof(scope, adapter) !== stamp ||
        (who()?.name ?? "当前会话") !== label
      )
        throw new Error(denied)
    }
    check()
    // A group's first visible member may change on reorder. Bind durable history
    // to the actual recipient's thread, while the import proof stays with the picker.
    const receiver =
      bot?.groupId && targetId && targetId !== bot.botId
        ? { ...bot, botId: targetId, threadId: undefined }
        : scope
    const receiverAdapter = receiver === scope ? adapter : this.capture(receiver, event, window)
    receiverAdapter.assertCurrent()
    const domain = checksum(JSON.stringify([proof(receiver, receiverAdapter), targetId]))
    const history = new QaHistory(getDb(), {
      domain,
      thread: receiverAdapter.receiptOwner.threadId,
      project: scope.kind === "thread"
        ? projectIdentity(captureOrdinaryImageDraft(scope.threadId, scope.workspacePath, window))
        : undefined,
      bot: bot?.botId,
      group: bot?.groupId,
      work: bot?.workId,
      recipient: targetId,
      importerAllowed: bot?.groupId
        ? (id) => {
            try {
              return !!adapter.qaRecipient?.(id)
            } catch {
              return false
            }
          }
        : undefined
    })
    return { history }
  }

  // The renderer cannot elevate a projected excerpt with an id or a file name.
  // The live import ticket and the exact signed parser preview must both match.
  allocate(
    owner: number,
    scope: FileJobScope,
    adapter: FileJobAdapter,
    files: FileAttachment[],
    raw: unknown
  ) {
    if (!raw || scope.kind !== "thread" || !enabled(scope) || hasNarrowedAttachmentSelection(files))
      return
    const tickets = z.array(ticket).max(256).parse(raw)
    if (!tickets.length || (tickets.length > 8 && !files.some(file => file.deferredDocument))) return
    const keys = new Map<string, string>()
    for (const t of tickets) {
      const record = this.drafts.get(t.token)
      const file = files.find((f) => f.attachmentId === t.attachmentId)
      if (
        !record?.accepted ||
        record.deferred ||
        record.released ||
        !record.ticket ||
        !record.draftToken ||
        record.owner !== owner ||
        record.ticket.attachmentId !== t.attachmentId ||
        record.ticket.attempt !== t.attempt ||
        record.expires <= Date.now() ||
        file?.draftTextToken !== record.draftToken ||
        file.selection?.text !== "auto" ||
        file.selection.figures.length ||
        file.selection.entry !== scope.entry ||
        record.proof !== proof(scope, adapter)
      )
        continue
      record.validateOwner()
      record.validateDraft?.()
      keys.set(record.draftToken, randomUUID())
    }
    return keys
  }

  // Called synchronously after both candidate allocation and final input validation.
  bind(keys?: Map<string, string>) {
    if (!keys?.size) return
    for (const record of this.drafts.values()) {
      if (record.deferred && record.pending && record.draftToken && keys.has(record.draftToken))
        throw new Error("该文档已准备发送，请勿重复提交。")
    }
    // Fail before consuming the draft. create() checks again for concurrent senders.
    const selected = [...this.drafts.values()].filter(r => r.draftToken && keys.has(r.draftToken))
    if (selected.length) checkHistoryCapacity(getDb(), checksum(JSON.stringify([selected[0].proof, undefined])),
      selected.reduce((sum, r) => sum + r.bytes.length, 0))
    for (const record of this.drafts.values()) {
      const key = record.draftToken && keys.get(record.draftToken)
      if (key) record.pending = key
    }
  }

  async documents(turn: Turn): Promise<InlineDocuments | undefined> {
    const { threadId, modelId, routeFingerprint, files, delivery, messageId, check } = turn
    if (!modelId || !routeFingerprint || process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1")
      return
    const db = getDb()
    // Anchor this run to its latest receipt. Older versions need independent grants.
    const latest = () =>
      db.exec(
        `SELECT json_extract(images_json,'$.submissionId'),
      json_extract(images_json,'$.deliveryStatus') FROM chat_image_messages
      WHERE thread_id=? ORDER BY rowid DESC LIMIT 1`,
        [threadId]
      )[0]?.values[0]
    const row = latest()
    if (!row || typeof row[0] !== "string") return
    const submission = row[0]
    if (turn.resume && (turn.resume.submission ? turn.resume.submission !== submission : !turn.resume.directoryKey)) return
    if (
      files?.length
        ? !turn.parts ||
          !delivery ||
          messageId !== submission ||
          delivery.modelId !== modelId ||
          delivery.routeFingerprint !== routeFingerprint ||
          hasNarrowedAttachmentSelection(files)
        : delivery || row[1] !== "confirmed"
    )
      return
    const draft = captureOrdinaryImageDraft(threadId, undefined, check)
    const entry = () => {
      const meta = JSON.parse(draft.assertCurrent().metadata || "{}")
      return meta.harnessFeature ? "feature" : meta.harnessProjectSession ? "project" : "ordinary"
    }
    const scope: FileJobScope = {
      kind: "thread",
      threadId,
      workspacePath: draft.root,
      fairText: true,
      entry: entry()
    }
    const owner = {
      receiptOwner: { threadId, workspacePath: draft.root, incarnation: draft.identity }
    }
    const stamp = proof(scope, owner)
    const history = new QaHistory(db, {
      thread: threadId,
      domain: checksum(JSON.stringify([stamp, undefined]))
    })
    const session = resolveSidebarSession(getUserInfo()).session
    const project = projectIdentity(draft)
    let onDemand = files?.some(file => file.onDemand)
    let pendingUntil: number | undefined
    const current = () => {
      const now = latest()
      if (
        !enabled(scope) ||
        (onDemand && (project !== projectIdentity(draft) || !isDeferredDocumentEnabled(scope) || documentToolsFor(modelId) === "none" ||
          resolveSidebarSession(getUserInfo()).session !== session)) ||
        scope.entry !== entry() ||
        proof(scope, owner) !== stamp ||
        now?.[0] !== submission ||
        (pendingUntil !== undefined && now[1] !== "confirmed" && Date.now() >= pendingUntil) ||
        (now[1] !== "confirmed" && (!files?.length || (now[1] != null && now[1] !== "pending")))
      )
        throw new Error(denied)
    }
    current()
    if (files?.length && delivery && turn.parts) {
      const ordered = orderedAttachmentFiles(turn.parts, files)
      const records: Retained[] = []
      const entries: QaEntry[] = []
      for (const [i, file] of ordered.entries()) {
        if (file.onDemand && (!file.inlineKey || !file.selection?.inline || file.deferredRoute !== routeFingerprint))
          throw new Error(denied)
        if (!file.inlineKey || !file.selection?.inline) continue
        const record = [...this.drafts.values()].find((r) => r.pending === file.inlineKey)
        if (
          !record ||
          record.proof !== stamp ||
          record.owner !== turn.owner ||
          record.expires <= Date.now() ||
          record.ticket?.attachmentId !== file.attachmentId ||
          record.name !== file.filename ||
          record.bytes.length !== file.size ||
          !!record.deferred !== !!file.onDemand ||
          record.imageCount === undefined ||
          records.includes(record)
        )
          throw new Error(denied)
        records.push(record)
        entries.push(record.deferred ? {
          position: i + 1, imageCount: 0, unscanned: true, size: file.size,
          name: record.name, sha256: checksum(record.bytes), project, wordText: wordTextVersion(record.name)
        } : { position: i + 1, imageCount: record.imageCount, wordDrawingOrder: record.wordDrawingOrder })
      }
      if (
        !records.length ||
        records.length > 8 ||
        records.reduce((sum, r) => sum + r.bytes.length, 0) > 100 * 1024 * 1024
      )
        return
      const images = delivery.capability === "vision" && !delivery.omittedImages &&
        (!onDemand || documentToolsFor(modelId) === "image")
      if (onDemand) entries[0].batchSize = ordered.length
      // Direct text participates in this message only. Seal its presence without
      // archiving its bytes or preventing access to separately granted originals.
      const outside = ordered.filter(file => !file.image && !file.selection?.inline)
      const incompleteBatch = outside.some(file => !onDemand || !file.deferredDelivery || !completeDirectText(file))
      if (!incompleteBatch && outside.length) entries[0].hasDirectText = true
      const details = {
        incompleteBatch,
        inline: true as const,
        recipient: "当前会话",
        model: modelId,
        images,
        entries,
        messageId: submission
      }
      const pending = new Map(records.map(record => [record, record.pending]))
      const checkPending = () => {
        current()
        for (const record of records) {
          if (!record.deferred) continue
          if (record.expires <= Date.now() || !record.pending ||
              this.drafts.get(record.ticket!.token) !== record ||
              pending.get(record) !== record.pending)
            throw new Error(denied)
          record.validateOwner()
        }
      }
      await history.create(
        records, details,
        desktopHistorySeal(routeFingerprint, submission, entries, images, incompleteBatch),
        null, checkPending
      )
      for (const record of records) this.rollback(record.ticket!.token)
    }
    const item = history.inline(submission)
    if (!item || item.model !== modelId) return
    onDemand = item.entries.some(entry => entry.unscanned)
    if (onDemand) pendingUntil = item.created + PENDING_DOCUMENT_LIFETIME
    if (item.entries.some((entry, index) => entry.unscanned &&
        (entry.project !== project || entry.name !== item.files[index])))
      throw new Error(denied)
    const seal = desktopHistorySeal(routeFingerprint, submission, item.entries, item.images, item.incompleteBatch)
    const assertCurrent = () => {
      current()
      if (onDemand && item.images && documentToolsFor(modelId) !== "image") throw new Error(denied)
      history.verify(item.id, seal)
    }
    assertCurrent()
    const previous = () => history.previous(submission, modelId, routeFingerprint)
    // Older receipts did not reserve direct or image positions after the last tool file.
    const rows = onDemand && item.entries[0]?.batchSize ? previous() : []
    const verify = () => {
      assertCurrent()
      if (!rows.length) return
      const now = previous()
      if (rows.length !== now.length || rows.some(([info, seal], index) =>
        info !== now[index][0] || seal !== now[index][1])) throw new Error(denied)
    }
    const batch = (item: NonNullable<ReturnType<QaHistory["inline"]>>, submission: string): SessionBatch => ({
      submission,
      currentSlots: item.entries[0]?.batchSize,
      threadId,
      modelId,
      routeFingerprint,
      source: "desktop",
      vision: item.images,
      incompleteBatch: item.incompleteBatch,
      hasDirectText: item.entries[0]?.hasDirectText,
      assertCurrent: verify,
      files: item.entries.map((e, i) => ({
        position: e.position,
        imageCount: e.imageCount,
        ...(e.wordDrawingOrder ? { wordDrawingOrder: e.wordDrawingOrder } : {}),
        ...(e.unscanned ? { unscanned: true as const, size: e.size } : {}),
        name: item.files[i],
        legacyWord: !!e.unscanned && e.wordText !== "word-text-2" &&
          e.wordText !== wordTextVersion(item.files[i]),
        wordPictures: e.wordText === "word-images-3",
        load: async (signal) => {
          const [source] = await history.restore(item.id, () => {
            signal.throwIfAborted()
            assertCurrent()
          }, i)
          verify()
          if (e.unscanned && (e.name !== source.name || e.size !== source.bytes.length ||
              e.sha256 !== checksum(source.bytes))) throw new Error(denied)
          return source.bytes
        }
      }))
    })
    const batches = [batch(item, submission)]
    for (const [info, savedSeal] of rows) {
      const prior = JSON.parse(String(info)) as typeof item & { messageId: string }
      if (!prior.entries.every((entry, i) => entry.unscanned && entry.project === project &&
          entry.name === prior.files[i]) || (prior.images && documentToolsFor(modelId) !== "image")) continue
      const expected = desktopHistorySeal(routeFingerprint, prior.messageId, prior.entries,
        prior.images, prior.incompleteBatch)
      if (savedSeal === JSON.stringify(expected)) batches.push(batch(prior, prior.messageId))
    }
    const directoryKey = checksum(JSON.stringify(batches.map(batch => [
      batch.submission, batch.currentSlots, batch.files.map(file => file.position)
    ])))
    if (turn.resume?.directoryKey && turn.resume.directoryKey !== directoryKey) return
    const documents = createSessionDocuments(batches)
    if (documents) documents.directoryKey = directoryKey
    return documents
  }
}
