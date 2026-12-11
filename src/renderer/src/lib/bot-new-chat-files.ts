import type { BotClient } from "../../../shared/bots/contracts"
import {
  isChatImagePath,
  isVisualDocumentPath,
  MAX_ATTACHMENT_FILE_BYTES,
  attachmentSourceBudgetError,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_PICKER_FILES,
  type FileAttachment
} from "../../../shared/file-attachment"

export type NewChatFile = File | { kind: "clipboard"; name: string; size: number; token: string } |
  { kind: "reselect"; name: string; size: number }

/** New chat has no destination yet. Persist labels only, never a path or a clipboard capability. */
export function newChatFileLabels(hostId: string, files?: readonly NewChatFile[]): NewChatFile[] {
  const key = "bot-new-chat-files:v1:" + hostId
  try {
    if (files) {
      if (files.length) localStorage.setItem(key, JSON.stringify(files.map(({ name, size }) => ({ name, size }))))
      else localStorage.removeItem(key)
      return []
    }
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    if (!Array.isArray(saved) || saved.length > MAX_ATTACHMENT_PICKER_FILES) return []
    return saved.flatMap(item => typeof item?.name === "string" && item.name.length <= 512 &&
      Number.isSafeInteger(item.size) && item.size >= 0 && item.size <= MAX_ATTACHMENT_FILE_BYTES
      ? [{ kind: "reselect" as const, name: item.name, size: item.size }] : [])
  } catch { return [] }
}
type TransferState = { id: string; attempt: number; phase: "waiting" | "reading" | "ready" | "failed" | "cancelled"; detail?: string; ticket?: import("../../../shared/file-jobs").FileJobTicket }

/** The new-chat picker has browser Files, before the destination can measure their image content. */
export function isNewChatVisualFile(file: NewChatFile): boolean {
  const retainedName = file.name.replace(/[. ]+$/, "")
  return isChatImagePath(retainedName) || isVisualDocumentPath(retainedName)
}

export function validateNewChatFiles(files: readonly NewChatFile[], existingCount = 0, existingBytes = 0): void {
  if (files.length + existingCount > MAX_ATTACHMENT_PICKER_FILES)
    throw new Error(`一次最多添加 ${MAX_ATTACHMENT_PICKER_FILES} 个附件。`)
  const budgetError = attachmentSourceBudgetError(files, existingBytes)
  if (budgetError) throw new Error(budgetError)
  if (files.some((file) => file.size > MAX_ATTACHMENT_FILE_BYTES))
    throw new Error("单个附件不能超过 5 MiB。")
}

/** Only the selected recipient receives bytes. Successful partial imports survive a retry. */
export class BotDraftFileTransfer {
  private scope = ""
  private retained = new Map<NewChatFile, FileAttachment>()
  private states = new Map<NewChatFile, TransferState>()
  private retryContext?: { botId: string; groupId?: string; existing: readonly FileAttachment[]; isCurrent: () => boolean }
  private revision = 0
  private listeners = new Set<() => void>()
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  snapshot = () => this.revision
  state(file: NewChatFile) { return this.states.get(file) }
  private notify() {
    this.revision++
    for (const listener of this.listeners) listener()
  }
  cancel(file: NewChatFile) {
    const state = this.states.get(file)
    if (!state) return
    state.phase = "cancelled"
    this.retained.delete(file)
    const ticket = state.ticket
    if (ticket) void window.api.file.cancelJob(ticket).catch(() => undefined)
    this.notify()
  }
  /** The target has persisted the draft; only its retained inputs survive clearing the source. */
  async accept(): Promise<void> {
    for (const [file, state] of this.states) {
      if (!state.ticket || state.phase !== "ready") continue
      try { await window.api.file.acceptJob(state.ticket); delete state.ticket }
      catch (error) { this.cancel(file); throw error }
    }
  }

  async retry(file: NewChatFile): Promise<void> {
    const scope = this.retryContext
    const previous = this.states.get(file)
    if (!scope || !previous || !["failed", "cancelled"].includes(previous.phase)) return
    if ("kind" in file) throw new Error("剪贴板或原文件需重新选择。")
    const others = [...this.retained.entries()].filter(([other]) => other !== file).map(([, value]) => value)
    await this.retainLocal(scope.botId, scope.groupId, [file], [...scope.existing, ...others], scope.isCurrent)
  }

  clear(): void {
    this.scope = ""
    this.retryContext = undefined
    for (const file of this.states.keys()) this.cancel(file)
    this.states.clear()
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
    isCurrent: () => boolean
  ): Promise<FileAttachment[]> {
    if (files.some(file => "kind" in file && file.kind === "reselect")) throw new Error("请重新选择附件原件。")
    validateNewChatFiles(files, existing.length, existing.reduce((total, file) => total + file.size, 0))
    const scope = JSON.stringify([client.hostId, groupId ? "group" : "bot", groupId ?? botId])
    if (scope !== this.scope) {
      this.clear()
      this.scope = scope
    }
    // Removed files must not keep their blobs alive for the rest of the workspace session.
    this.keep(files)
    if (client.hostId === "local" && typeof window !== "undefined" && typeof window.api?.file?.reserveJobs === "function") {
      this.retryContext = { botId, groupId, existing, isCurrent }
      return this.retainLocal(botId, groupId, files, existing, isCurrent)
    }
    let remaining = Math.max(0, MAX_ATTACHMENT_TOTAL_CHARS - existing.reduce((sum, file) => sum + file.content.length, 0))
    const result: FileAttachment[] = []
    for (const file of files) {
      if (!isCurrent()) throw new Error("收件人已切换，请重新选择。")
      if (remaining === 0 && !isNewChatVisualFile(file))
        throw new Error("附件正文字数已达上限，可添加图片或含图文档。")
      let attachment = this.retained.get(file)
      if (!attachment) {
        if ("kind" in file) throw new Error("剪贴板图片需在本机会话中重新粘贴。")
        const bytes = await file.arrayBuffer()
        if (!isCurrent()) throw new Error("收件人已切换，请重新选择。")
        const imported = await client.attachFileBytes(
          botId,
          [{ fileName: file.name, bytes }],
          remaining,
          groupId
        )
        if (!isCurrent()) throw new Error("收件人已切换，请重新选择。")
        attachment = imported[0]
        if (imported.length !== 1 || !attachment) throw new Error("附件未能保留，请重试。")
        this.retained.set(file, attachment)
      }
      if (attachment.content.length > remaining)
        throw new Error("附件正文超过 24,000 字符，请减少附件后重试。")
      remaining -= attachment.content.length
      result.push(attachment)
    }
    return result
  }

  private async retainLocal(botId: string, groupId: string | undefined, files: readonly NewChatFile[],
    existing: readonly FileAttachment[], isCurrent: () => boolean): Promise<FileAttachment[]> {
    const api = window.api.file
    const needed = files.filter(file => !this.retained.has(file))
    const states = needed.map(file => {
      const last = this.states.get(file)
      const state: TransferState = { id: last?.id ?? crypto.randomUUID(), attempt: (last?.attempt ?? 0) + 1, phase: "waiting" }
      this.states.set(file, state)
      return state
    })
    this.notify()
    const live = (file: NewChatFile, s: TransferState) => isCurrent() && this.states.get(file) === s && s.phase !== "cancelled"
    const used = () => [...existing, ...files.flatMap(file => this.retained.get(file) ?? [])]
    const budget = () => used().reduce((n, f) => ({
      count: n.count + 1, bytes: n.bytes + f.size, chars: n.chars + f.content.length,
      images: n.images + (isChatImagePath(f.filename) ? 1 : f.embeddedImageCount ?? 0),
      imageBytes: n.imageBytes + (f.previewImageBytes?.reduce<number>((a, b) => a + (b ?? 0), 0) ?? 0)
    }), { count: 0, bytes: 0, chars: 0, images: 0, imageBytes: 0 })
    if (needed.length) {
      let tickets
      try {
        tickets = await api.reserveJobs({ kind: "bot", botId, groupId }, needed.map((file,i) => ({
          attachmentId: states[i].id, attempt: states[i].attempt,
          source: { kind: "bytes", filename: file.name, size: file.size }
        })), budget())
      } catch (error) {
        for (const state of states) if (state.phase !== "cancelled") state.phase = "failed"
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
          if ("kind" in file && file.kind === "reselect") throw new Error("请重新选择附件原件。")
          const bytes = "kind" in file ? await api.readClipboardImage(file.token, ticket) : await file.arrayBuffer()
          check()
          const result = await api.runJob(ticket, bytes, Math.max(0, MAX_ATTACHMENT_TOTAL_CHARS - budget().chars))
          check()
          this.retained.set(file, result)
          state.phase = "ready"
        } catch (error) {
          await api.cancelJob(ticket).catch(() => undefined)
          if (state.phase !== "cancelled") {
            state.phase = "failed"
            state.detail = error instanceof Error ? error.message : "读取失败"
          }
          throw error
        } finally { this.notify() }
      }))
      const failed = outcomes.find(result => result.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
    }
    if (!isCurrent() || files.some(file => !this.retained.has(file))) throw new Error("文件已变更，请重新选择")
    return files.map(file => this.retained.get(file)!)
  }
}
