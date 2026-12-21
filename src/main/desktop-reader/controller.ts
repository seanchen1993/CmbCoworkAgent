import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { z } from "zod"
import type { AttachmentQaTarget, AttachmentQaTurn } from "../../shared/attachment-qa"
import type { FileJobScope, FileJobTicket } from "../../shared/file-jobs"
import type { FileAttachment } from "../../shared/file-attachment"
import type { FileJobAdapter } from "../file-jobs"
import type { GrantedDocument } from "../attachment-reader/round"
import type { ReaderReceipt } from "../attachment-reader/transport"
import type { ReaderModel } from "./model"
import { getDb } from "../db"
import { fileJobReceiptScope } from "../db/file-job-receipts"
import { enabledSelectionEntry } from "../draft-excerpts"
import { assertChatAttachmentWindow } from "../ipc/chat-attachment-window"
import { getUserInfo } from "../storage"
import { QaHistory, checksum, type QaFile, type QaSeal } from "./history"

const denied = "附件问答权限或文件版本已变更，请检查会话并重新添加文件"
const expired = "附件问答已结束，请重新打开"
const unavailable = "附件问答不可用，请检查会话、文件和模型配置"
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0]+$/)
const ticket = z.strictObject({ token: id, attachmentId: id, attempt: z.int().positive() })
const source = z.union([
  z.strictObject({ tickets: z.array(ticket).min(1).max(8) }),
  z.strictObject({ id: z.uuid() })
])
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
function proof(scope: FileJobScope, adapter: FileJobAdapter) {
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
  validate?: () => void
}
type Context = ReturnType<DesktopQuestions["context"]>
type Prepared = {
  ctx: Context
  model: ReaderModel
  check: () => void
  files: readonly QaFile[]
  documents: readonly GrantedDocument[]
  seal: QaSeal
  missing: string[]
  record?: string
  images?: boolean
  approved?: boolean
}
type Session = {
  key: string
  owner: number
  tokens: string[]
  signal: AbortController
  expires: number
  check: () => void
  data?: Prepared
  pending?: Promise<unknown>
  sequence: number
}
const hour = 3600000
const maxQuestionLength = 4096
const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 160)

function signalError(error: unknown) {
  // Never forward arbitrary SQLite, provider, parser, or filesystem messages over IPC.
  if (
    error instanceof Error &&
    /^(附件问答|附件索引|附件原始大小合计|无法核实附件正文或图片|文件解析版本|当前模型|模型路线|请检查当前 Bot|未授权|本组问答|请先结束|图片超出模型|该问答|部分附件)/u.test(
      error.message
    )
  )
    return new Error(error.message.slice(0, 160))
  return new Error(unavailable)
}

export class DesktopQuestions {
  private drafts = new Map<string, Retained>()
  private used = 0
  private active?: Session
  private draining?: Promise<void>
  private recent = new Set<string>()
  private scanning = false
  private capacityMisses = new Set<string>()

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
        } catch (error) {
          throw signalError(error)
        }
      })
    }
    handle("list", (event, t) => this.context(event, t).history.list())
    handle("read", (event, t, key) => this.context(event, t).history.read(z.uuid().parse(key)))
    handle("remove", (event, t, key) => {
      const ctx = this.context(event, t)
      const id = z.uuid().parse(key)
      ctx.history.read(id)
      if (this.active?.data?.record === id) void this.stop(this.active)
      ctx.history.remove(id)
    })
    handle("prepare", (event, t, key, input) =>
      this.open(event, t, z.uuid().parse(key), source.parse(input))
    )
    handle("ask", (event, key, n, q, images) => {
      const s = this.active
      if (
        !s ||
        s.owner !== event.sender.id ||
        key !== s.key ||
        s.pending ||
        !s.data ||
        n !== s.sequence + 1 ||
        typeof q !== "string" ||
        !q.trim() ||
        q.length > maxQuestionLength ||
        typeof images !== "boolean"
      )
        throw new Error(expired)
      s.sequence++
      return this.run(s, this.ask(s, s.data, q.trim(), images))
    })
    handle("close", (event, key) => {
      const s = this.active
      if (s && s.key === key && s.owner === event.sender.id) return this.stop(s)
      return undefined
    })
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
    if (this.drafts.size >= 512 || this.used + bytes.length > 128 * 1024 * 1024) {
      if (this.capacityMisses.size >= 512)
        this.capacityMisses.delete(this.capacityMisses.values().next().value!)
      this.capacityMisses.add(token)
      return
    }
    // This optional staging copy must never turn a direct-send job into a failure.
    try {
      const stamp = proof(scope, adapter)
      this.drafts.set(token, {
        owner,
        proof: stamp,
        validate: () => {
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
    if (file.fileInfoOnly || file.size !== record.bytes.length) return this.rollback(t.token)
    record.ticket = t
    const identity = record.validate
    record.validate = () => {
      identity?.()
      check()
    }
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
    )
      this.rollback(t.token)
  }

  rollback(token: string) {
    this.capacityMisses.delete(token)
    const record = this.drafts.get(token)
    if (!record) return
    this.used -= record.bytes.length
    this.drafts.delete(token)
    if (this.active?.tokens.includes(token)) void this.stop(this.active)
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
          item.validate?.()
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
    const s = this.active
    if (s) {
      try {
        if (owner === s.owner || s.expires <= Date.now()) throw new Error(expired)
        s.check()
      } catch {
        void this.stop(s)
      }
    }
  }

  dispose() {
    if (this.active) void this.stop(this.active)
    this.drafts.clear()
    this.capacityMisses.clear()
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
    return {
      stamp,
      history,
      check: () => {
        check()
        if (receiverAdapter !== adapter) receiverAdapter.assertCurrent()
      },
      window,
      label,
      route: async () => {
        const current = bot ? () => who()!.endpoint() : await adapter.qaModel?.()
        if (!current) throw new Error(denied)
        return current
      }
    }
  }

  private async run<T>(s: Session, pending: Promise<T>) {
    s.pending = pending
    try {
      return await pending
    } finally {
      s.pending = undefined
    }
  }

  private stop(s: Session) {
    if (this.active !== s) return this.draining
    this.active = undefined
    s.signal.abort()
    this.draining = s.pending?.then(
      () => {},
      () => {}
    )
    return this.draining
  }

  private async open(
    event: IpcMainInvokeEvent,
    t: unknown,
    key: string,
    input: z.infer<typeof source>
  ) {
    if (this.active || this.recent.has(key)) throw new Error("请先结束已有的附件问答")
    const ctx = this.context(event, t)
    const s: Session = {
      key,
      owner: event.sender.id,
      tokens: [],
      signal: new AbortController(),
      expires: Date.now() + hour,
      check: ctx.check,
      sequence: 0
    }
    this.active = s
    this.recent.add(key)
    if (this.recent.size > 1024) this.recent.delete(this.recent.values().next().value!)
    try {
      return await this.run(s, this.prepare(s, ctx, input))
    } catch (error) {
      void this.stop(s)
      throw error
    }
  }

  private async prepare(s: Session, ctx: Context, input: z.infer<typeof source>) {
    const validate: Array<() => void> = []
    s.check = () => {
      s.signal.signal.throwIfAborted()
      if (this.active !== s || Date.now() >= s.expires) throw new Error(expired)
      ctx.check()
      for (const check of validate) check()
    }
    await this.draining
    s.check()
    const [{ resolveReaderModel }, { indexDesktopDocuments, DESKTOP_PROJECTION_VERSION }] =
      await Promise.all([import("./model"), import("./indexer")])
    const route = await ctx.route()
    const model = resolveReaderModel(route())
    validate.push(() => {
      if (resolveReaderModel(route()).fingerprint !== model.fingerprint) throw new Error(denied)
    })
    s.check()
    let files: QaFile[]
    let history
    if ("id" in input) {
      history = ctx.history.read(input.id)
      files = await ctx.history.restore(input.id, s.check)
    } else {
      files = input.tickets.map((t) => {
        const item = this.drafts.get(t.token)
        if (!item && this.capacityMisses.has(t.token))
          throw new Error(
            "附件问答临时空间已满（128 MiB 或 512 份），请先移除不用的草稿附件，再重新添加此文件。仍可直接发送。"
          )
        if (
          !item?.accepted ||
          !item.ticket ||
          !item.validate ||
          s.tokens.includes(t.token) ||
          item.ticket.attachmentId !== t.attachmentId ||
          item.ticket.attempt !== t.attempt ||
          item.proof !== ctx.stamp ||
          item.owner !== s.owner
        )
          throw new Error(denied)
        s.tokens.push(t.token)
        validate.push(() => {
          if (this.drafts.get(t.token) !== item || Date.now() >= item.expires)
            throw new Error(denied)
          item.validate!()
        })
        return { name: item.name, bytes: item.bytes }
      })
    }
    s.check()
    const indexed = await indexDesktopDocuments(files, s.signal.signal)
    const seal = {
      route: model.fingerprint,
      projection: indexed.commitment,
      version: DESKTOP_PROJECTION_VERSION
    }
    const data: Prepared = {
      ctx,
      model,
      check: s.check,
      files,
      seal,
      documents: indexed.documents,
      missing: indexed.missing,
      record: history?.id,
      images: history?.images
    }
    validate.push(() => {
      if (data.record) ctx.history.verify(data.record, seal)
    })
    s.check()
    s.data = data
    return {
      files: files.map((f) => f.name),
      recipient: ctx.label,
      model: model.label,
      vision: model.vision,
      hasImages: indexed.documents.some((doc) => doc.figures.length > 0),
      hasText: indexed.documents.every((doc) => doc.passages.length > 0),
      missing: indexed.missing,
      history
    }
  }

  private async approve(data: Prepared, question: string, images: boolean) {
    const { ctx, model, documents } = data
    const materials = documents
      .map(
        (doc, i) =>
          `${i + 1}. ${clean(doc.name)}  [${doc.sha256.slice(0, 10)}]  ${doc.passages.length} 段` +
          (images ? `、${doc.figures.length} 张图` : "")
      )
      .join("\n")
    const decision = await dialog.showMessageBox(ctx.window(), {
      type: "question",
      title: "附件问答",
      message: "允许当前模型按问题读取以下完整材料？",
      detail: [
        clean(ctx.label) +
          " · " +
          clean(model.label) +
          " · " +
          model.origin +
          " [" +
          model.fingerprint.slice(0, 10) +
          "]",
        images ? "允许读取全部可提取正文和图片。" : "只允许读取全部可提取正文，不提供图片。",
        "此授权独立于普通发送的选段。本次问答期间可多次请求，可能计费。",
        data.record
          ? "继续已保存的问答，可能附带同一问答中的近期内容。"
          : "原件和问答将保留在本机 30 天，可在附件问答历史中删除。",
        materials,
        ...data.missing.map(clean),
        "问题：" + question.replace(/[\p{Cc}\p{Cf}]/gu, " ")
      ].join("\n"),
      buttons: ["取消", "允许本次问答"],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    data.check()
    if (decision.response !== 1) throw new Error("未授权附件问答，未发送问题")
    data.approved = true
    data.images = images
  }

  private async ask(s: Session, data: Prepared, question: string, images: boolean) {
    const { ctx, documents, model, check } = data
    check()
    if (data.images !== undefined && images !== data.images) throw new Error(denied)
    if (images && (!model.vision || !documents.some((d) => d.figures.length)))
      throw new Error(denied)
    if (!images && documents.some((d) => !d.passages.length))
      throw new Error("部分附件仅有图片，请允许看图并选择视觉模型，或移除此文件")
    const { askDesktopModel } = await import("./model")
    check()
    if (!data.approved) await this.approve(data, question, images)
    check()
    s.expires = Date.now() + hour
    let number = 1
    const history = data.record ? ctx.history.read(data.record).turns : []
    if (data.record) number = ctx.history.begin(data.record, question)
    else {
      data.record = await ctx.history.create(
        data.files,
        { model: model.label, recipient: ctx.label, images },
        data.seal,
        question,
        check
      )
    }
    const id = data.record
    const log = new Map<number, ReaderReceipt>()
    const turn: AttachmentQaTurn = { question, status: "unknown", evidence: [] }
    try {
      check()
      turn.answer = await askDesktopModel({
        model,
        documents,
        question,
        images,
        assertCurrent: check,
        signal: s.signal.signal,
        history: history.flatMap((turn) =>
          turn.status === "answered" && turn.answer
            ? [{ question: turn.question, answer: turn.answer }]
            : []
        ),
        record: (r) => {
          log.set(r.sequence, r)
        }
      })
      check()
      turn.status = "answered"
    } catch {
      delete turn.answer
      if (![...log.values()].some((r) => r.status === "attempted" || r.status === "unknown"))
        turn.status = s.signal.signal.aborted ? "stopped" : "failed"
    }
    turn.evidence = evidence(documents, log)
    ctx.history.finish(id, number, turn)
    check()
    return ctx.history.read(id)
  }
}

function evidence(documents: readonly GrantedDocument[], log: Map<number, ReaderReceipt>) {
  const results: string[] = []
  for (const r of log.values()) {
    const n = documents.findIndex((d) => d.revision === r.revision)
    const name =
      r.kind === "directory" || n < 0
        ? "文件目录"
        : "附件 " +
          (n + 1) +
          (r.kind === "figure" ? " · 图 " : " · " + (r.partial ? "检索摘录 " : "")) +
          r.positions
            .slice(0, 4)
            .map((pos) =>
              r.kind === "figure"
                ? String(pos)
                : (documents[n].passages[pos - 1]?.location ?? "片段 " + pos)
            )
            .join("、") +
          (r.positions.length > 4 ? " 等 " + r.positions.length + " 处" : "")
    const status =
      r.status === "confirmed" ? "已确认" : r.status === "rejected" ? "已拒绝" : "结果待核对"
    results.push(name.slice(0, 256) + " · " + status)
  }
  if (!results.length) results.push("未发出请求")
  else if (![...log.values()].some((r) => r.kind !== "directory" && r.positions.length))
    results.push("未提供正文或图片")
  return results
}
