import type { AttachmentQaApi, AttachmentQaTarget } from "../../../shared/attachment-qa"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope, FileJobTicket } from "../../../shared/file-jobs"
import { automaticDraftSelection } from "./draft-selection"

// A restored draft (even a byte-for-byte copy) and undo after removal have no proof.
// This is deliberately independent of the longer-lived preview/selection ticket.
const proofs = new WeakMap<FileAttachment, FileJobTicket>()

export function rememberQaImport(file: FileAttachment, ticket: FileJobTicket, scope: FileJobScope) {
  if (scope.entry && scope.entry !== "bot-new" && scope.fairText && !file.fileInfoOnly)
    proofs.set(file, ticket)
}

export function releaseQaImports(
  previous: readonly FileAttachment[],
  files: readonly FileAttachment[]
) {
  const retained = new Set(files)
  for (const file of previous) {
    const ticket = proofs.get(file)
    if (ticket && !retained.has(file)) {
      proofs.delete(file)
      void window.api.file.attachmentQa?.release(ticket).catch(() => undefined)
    }
  }
}

function checkImport(file: FileAttachment, entry: FileJobScope["entry"]) {
  if (file.fileInfoOnly) return "仅文件信息，无法读取正文"
  if (file.selectionEntry === "bot-new") return "请在当前 Bot 聊天中重新添加"
  if (file.botInputId && !file.selectionEntry && !proofs.has(file))
    return "原件转交或旧附件，请重新添加普通附件"
  if (file.selection) {
    const { text, figures } = file.selection
    const automatic = automaticDraftSelection(file, file.selection.entry)
    if (text !== "auto" || JSON.stringify(automatic.figures) !== JSON.stringify(figures))
      return "已指定发送范围，不能用于整份问答。请另行添加原文件"
  }
  const ticket = proofs.get(file)
  if (
    !ticket ||
    file.attachmentId !== ticket.attachmentId ||
    (file.selectionEntry && file.selectionEntry !== entry) ||
    file.originalUnavailable
  )
    return "没有本次导入凭证，请在此会话重新添加"
  return ticket
}

export function qaDraft(files: readonly FileAttachment[], entry: FileJobScope["entry"]) {
  const tickets: FileJobTicket[] = []
  const problems: string[] = []
  if (!files.length) problems.push("请先添加附件，或查看本会话的问答历史。")
  if (files.length > 8) problems.push("每次问答最多 8 份，请先移除多余附件。")
  files.forEach((file, index) => {
    const result = checkImport(file, entry)
    if (typeof result === "string") problems.push(`${index + 1}. ${file.filename} · ${result}`)
    else tickets.push(result)
  })
  return { tickets: problems.length ? [] : tickets, problems }
}

// Only one index may be live. A fast switch (including unmount/remount) must wait
// for the previous close, but need not wait for a late prepare or ask response.
let closing = Promise.resolve()

export class AttachmentQaSession {
  private readonly id = crypto.randomUUID()
  private sequence = 0
  private closed = false
  private busy = false
  private started = false
  private ready = false

  constructor(private api: AttachmentQaApi) {}

  async prepare(target: AttachmentQaTarget, source: { tickets: FileJobTicket[] } | { id: string }) {
    await closing
    if (this.closed || this.started) return
    this.started = true
    const ready = await this.api.prepare(target, this.id, source)
    this.ready = true
    return this.closed ? undefined : ready
  }

  async ask(question: string, images: boolean) {
    if (this.closed || !this.ready || this.busy) return
    this.busy = true
    try {
      const result = await this.api.ask(this.id, ++this.sequence, question, images)
      return this.closed ? undefined : result
    } finally {
      this.busy = false
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    if (this.started) closing = this.api.close(this.id).catch(() => undefined)
  }
}
