import { randomUUID } from "node:crypto"
import { type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { z } from "zod"
import type { AttachmentQaTarget } from "../../shared/attachment-qa"
import type { FileJobScope, FileJobTicket } from "../../shared/file-jobs"
import type { FileAttachment } from "../../shared/file-attachment"
import type { FileJobAdapter } from "../file-jobs"
import { hasNarrowedAttachmentSelection } from "../../shared/attachment-selection"
import { orderedAttachmentFiles, type AttachmentPartV2 } from "../../shared/attachment-message-v2"
import type { AttachmentDeliveryScope } from "../../shared/attachment-delivery"
import { captureOrdinaryImageDraft } from "../workspace-chat-image"
import { DESKTOP_PROJECTION_VERSION } from "./indexer"
import { createInlineDocuments, type InlineDocuments } from "./inline"
import { readCitation } from "./citations"
import { getDb } from "../db"
import { fileJobReceiptScope } from "../db/file-job-receipts"
import { enabledSelectionEntry } from "../draft-excerpts"
import { assertChatAttachmentWindow } from "../ipc/chat-attachment-window"
import { getUserInfo } from "../storage"
import { QaHistory, checksum, type QaFile } from "./history"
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
function proof(scope: FileJobScope, adapter: Pick<FileJobAdapter, "receiptOwner">) {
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
function enabled(scope: FileJobScope) {
  return (
    process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED !== "1" &&
    scope.entry !== "bot-new" &&
    !scope.previewOnly &&
    !!enabledSelectionEntry(scope)
  )
}

type Capture = (scope: FileJobScope, event: IpcMainInvokeEvent, check: () => void) => FileJobAdapter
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
  pending?: string
  released?: boolean
}
const hour = 3600000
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
  delivery?: AttachmentDeliveryScope
  files?: FileAttachment[]
  parts?: AttachmentPartV2[]
}

function reopenDesktop(threadId: string, modelId: string, routeFingerprint: string, owner: number, expected: string) {
  return async (check: () => void) => desktop.current?.documents({
    owner, threadId, modelId, routeFingerprint, check
  }, expected)
}

export async function desktopTurnDocuments(turn: Turn) {
  // A missing optional snapshot must never invalidate a normal message.
  try {
    return await desktop.current?.documents(turn)
  } catch {
    console.warn("[Attachments] Original unavailable for this turn")
    return undefined
  }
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
    handle("citation", (event, thread, href) =>
      readCitation(id.parse(thread), id.parse(href), () => assertChatAttachmentWindow(event, this.getWindow)))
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
        expires: Date.now() + hour
      })
      this.used += bytes.length
    } catch {
      return
    }
  }

  publish(t: FileJobTicket, file: FileAttachment, check: () => void) {
    const record = this.drafts.get(t.token)
    if (!record) return
    if (
      !file.draftTextToken ||
      file.image ||
      file.draftImageOnly ||
      file.fileInfoOnly ||
      file.size !== record.bytes.length ||
      file.filename !== record.name
    )
      return this.rollback(t.token)
    record.imageCount = file.embeddedImageCount ?? file.embeddedImages?.length ?? 0
    record.draftToken = file.draftTextToken
    record.ticket = t
    record.validateDraft = check
    file.inlineAvailable = true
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
      if (record.pending) record.released = true
      else this.rollback(t.token)
    }
  }

  discardPending(owner: number, keys: string[]) {
    for (const [token, item] of this.drafts) {
      if (item.owner !== owner || !item.pending || !keys.includes(item.pending)) continue
      if (item.released) this.rollback(token)
      else item.pending = undefined
    }
  }

  rollback(token: string) {
    const record = this.drafts.get(token)
    if (!record) return
    this.used -= record.bytes.length
    this.drafts.delete(token)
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
    this.drafts.clear()
    this.used = 0
  }

  context(event: IpcMainInvokeEvent, raw: unknown) {
    const { scope, recipient } = target.parse(raw) as AttachmentQaTarget
    if (
      !enabled(scope) ||
      (scope.kind === "thread"
        ? !scope.threadId || recipient !== undefined
        : !scope.botId || (scope.groupId && !recipient))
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
    if (!tickets.length || tickets.length > 8) return
    const keys = new Map<string, string>()
    for (const t of tickets) {
      const record = this.drafts.get(t.token)
      const file = files.find((f) => f.attachmentId === t.attachmentId)
      if (
        !record?.accepted ||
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
      const key = record.draftToken && keys.get(record.draftToken)
      if (key) record.pending = key
    }
  }

  async documents(turn: Turn, expected?: string): Promise<InlineDocuments | undefined> {
    const { threadId, modelId, routeFingerprint, files, delivery, messageId, check } = turn
    if (!modelId || !routeFingerprint || process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1")
      return
    const db = getDb()
    // Only the most recent submission can grant continued reading. A restricted
    // replacement, rejected request or removed snapshot cannot revive older files.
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
    const current = () => {
      const now = latest()
      if (
        !enabled(scope) ||
        scope.entry !== entry() ||
        proof(scope, owner) !== stamp ||
        now?.[0] !== submission ||
        (now[1] !== "confirmed" && (!files?.length || (now[1] != null && now[1] !== "pending")))
      )
        throw new Error(denied)
    }
    current()
    if (files?.length && delivery && turn.parts) {
      const ordered = orderedAttachmentFiles(turn.parts, files)
      const records: Retained[] = []
      const entries: { position: number; imageCount: number }[] = []
      for (const [i, file] of ordered.entries()) {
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
          record.imageCount === undefined ||
          records.includes(record)
        )
          throw new Error(denied)
        records.push(record)
        entries.push({ position: i + 1, imageCount: record.imageCount })
      }
      if (
        !records.length ||
        records.length > 8 ||
        records.reduce((sum, r) => sum + r.bytes.length, 0) > 100 * 1024 * 1024
      )
        return
      const images = delivery.capability === "vision" && !delivery.omittedImages
      const incompleteBatch = ordered.some(file => !file.image && !file.selection?.inline)
      const details = {
        incompleteBatch,
        inline: true as const,
        recipient: "当前会话",
        model: modelId,
        images,
        entries,
        messageId: submission
      }
      try {
        await history.create(
          records,
          details,
          {
            route: routeFingerprint,
            version: DESKTOP_PROJECTION_VERSION,
            projection: checksum(JSON.stringify([submission, entries, images, incompleteBatch]))
          },
          null,
          current
        )
      } finally {
        for (const r of records) this.rollback(r.ticket!.token)
      }
    }
    const item = history.inline(submission)
    if (!item || item.model !== modelId || (expected && expected !== item.id)) return
    const seal = {
      route: routeFingerprint,
      version: DESKTOP_PROJECTION_VERSION,
      projection: checksum(JSON.stringify([submission, item.entries, item.images, item.incompleteBatch]))
    }
    const assertCurrent = () => {
      current()
      history.verify(item.id, seal)
    }
    assertCurrent()
    return createInlineDocuments({
      threadId,
      modelId,
      routeFingerprint,
      source: "desktop",
      reopen: expected ? undefined : reopenDesktop(threadId, modelId, routeFingerprint, turn.owner, item.id),
      vision: item.images,
      incompleteBatch: item.incompleteBatch,
      assertCurrent,
      files: item.entries.map((e, i) => ({
        ...e,
        name: item.files[i],
        load: async (signal) =>
          (
            await history.restore(
              item.id,
              () => {
                signal.throwIfAborted()
                assertCurrent()
              },
              i
            )
          )[0].bytes
      }))
    })
  }
}
