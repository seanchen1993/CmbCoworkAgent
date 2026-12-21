import { ArrowUp, Loader2, Plus, X } from "lucide-react"
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react"
import type { BotDefinition, BotGroup } from "../../../../shared/bots/contracts"
import { addNewChatPaste, isNewChatVisualFile, labelId, replaceNewChatFile, type EditNewChatFiles, type NewChatFile, type BotDraftFileTransfer } from "@/lib/bot-new-chat-files"
import { BotPrivateMentionInput, type BotGroupInputControl } from "./BotGroupMentionInput"
import { readComposerPaste } from "@/lib/composer-file-jobs"
import { BotUndoFiles } from "@/lib/bot-undo-files"
import { observeBotLayoutReset } from "@/lib/bot-editor-layout"
import { reselectNewChatFile } from "@/lib/bot-new-chat-files"
import { fairTextEnabled } from "@/lib/attachment-write-rollout"
import { BotChatRecipientPicker } from "./BotChatRecipientPicker"
import { BotAvatar } from "./BotAvatar"
import { botChatRecipientKey, type BotChatRecipient } from "@/lib/bot-chat-recipients"

/** A recipient is selected before the existing conversation composer takes over. */
export function BotNewChat({
  bots,
  groups,
  hostId = "local",
  recipients,
  draft,
  files,
  transfer,
  onFileError,
  busy,
  error,
  onDraft,
  onFiles,
  onSelect,
  onRemoveRecipient,
  onCommit,
  onSend,
  onClose
}: {
  hostId?: string
  bots: BotDefinition[]
  groups: BotGroup[]
  recipients: BotChatRecipient[]
  draft: string
  files: NewChatFile[]
  transfer: BotDraftFileTransfer
  onFileError(message: string): void
  busy: boolean
  error: string | null
  onDraft(value: string): void
  onFiles: EditNewChatFiles
  onSelect(value: string, name?: string): void
  onRemoveRecipient(id: string): void
  onCommit(): void
  onSend(): void
  onClose(): void
}) {
  useSyncExternalStore(transfer.subscribe, transfer.snapshot)
  const picker = useRef<HTMLInputElement>(null)
  const rich = hostId === "local" && typeof window.api?.file?.reserveJobs === "function"
  const editor = useRef<BotGroupInputControl>(null)
  const previous = useRef(files)
  const shelved = useRef(new BotUndoFiles<NewChatFile>())
  useLayoutEffect(() => {
    const cache = shelved.current
    const stop = observeBotLayoutReset("new:" + hostId, () => cache.clear())
    return () => { stop(); cache.clear() }
  }, [hostId])
  useLayoutEffect(() => {
    if (!rich || !editor.current) return
    const old = new Set(previous.current.map(labelId))
    const now = new Set(files.map(labelId))
    for (const id of old) if (!now.has(id)) editor.current.removeAttachment?.(id)
    const added = [...now].filter(id => !old.has(id))
    if (added.length) editor.current.insertAttachments?.(added)
    previous.current = files
  }, [files, rich])
  const replaceFile = useRef<NewChatFile | null>(null)
  const edit = useRef(onFiles)
  useLayoutEffect(() => { edit.current = onFiles }, [onFiles])
  useLayoutEffect(() => () => {
    transfer.close()
    const expired = (file: NewChatFile) => "kind" in file && file.kind !== "reselect" && !transfer.isAccepting(file)
    edit.current(current => current.some(expired) ? current.map(file => expired(file) ?
      replaceNewChatFile(file, { kind: "reselect", name: file.name, size: file.size }) : file) : current)
  }, [transfer])
  const processing = files.some(file => ["waiting", "reading"].includes(transfer.state(file)?.phase ?? ""))
  const blocked = transfer.blocked(files)
  const reviewAttachments = files.some(isNewChatVisualFile)
  const primaryAction = reviewAttachments ? onCommit : onSend
  const selectedIds = useMemo(
    () => recipients.flatMap((recipient) => (recipient.kind === "bot" ? [recipient.id] : [])),
    [recipients]
  )
  const pendingNames = useMemo(
    () => recipients.flatMap((recipient) => (recipient.kind === "new" ? [recipient.name] : [])),
    [recipients]
  )
  const nameOf = (recipient: BotChatRecipient) =>
    recipient.kind === "new"
      ? recipient.name
      : (bots.find((bot) => bot.id === recipient.id)?.name ?? "成员已不可用")
  return (
    <section className="bot-new-chat" aria-label="新建聊天" aria-busy={busy}>
      <header className="bot-new-chat-header">
        <span className="text-muted-foreground">收件人：</span>
        <div className="bot-new-chat-recipients">
          {recipients.map((recipient) => {
            const bot =
              recipient.kind === "bot"
                ? bots.find((candidate) => candidate.id === recipient.id)
                : undefined
            const key = botChatRecipientKey(recipient)
            return (
              <span key={key} className="bot-new-chat-recipient">
                {bot && <BotAvatar color={bot.color} shape={bot.shape} size={20} />}
                {recipient.kind === "new" && (
                  <span className="bot-new-chat-pending" aria-hidden="true">
                    <Plus size={14} />
                  </span>
                )}
                <span>{nameOf(recipient)}</span>
                <button
                  type="button"
                  className="bot-icon-button"
                  aria-label={`移除 ${nameOf(recipient)}`}
                  disabled={busy}
                  onClick={() => onRemoveRecipient(key)}
                >
                  <X size={14} />
                </button>
              </span>
            )
          })}
          <BotChatRecipientPicker
            bots={bots}
            groups={groups}
            selectedIds={selectedIds}
            pendingNames={pendingNames}
            selectedCount={recipients.length}
            disabled={busy || blocked}
            onSelect={onSelect}
            onCommit={onCommit}
            onRemoveLast={() => {
              const last = recipients[recipients.length - 1]
              if (last) onRemoveRecipient(botChatRecipientKey(last))
            }}
          />
        </div>
        <button
          className="bot-icon-button"
          aria-label="关闭新聊天"
          onClick={onClose}
          disabled={busy}
        >
          <X size={19} />
        </button>
      </header>
      {error && (
        <p role="alert" className="bot-notice">
          {error}
        </p>
      )}
      <div className="flex min-h-0 flex-1 items-center justify-center" role="status">
        {busy && (
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" />
            正在准备聊天…
          </span>
        )}
      </div>
      <div
        className="bot-new-chat-draft"
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault()
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return
          event.preventDefault()
          const dropped = Array.from(event.dataTransfer.files)
          if (!busy) onFiles(current => [...current, ...dropped])
        }}
      >
        {files.length > 0 && (
          <div className="flex w-full flex-wrap gap-2" aria-label="新聊天附件">
            {files.map((file, index) => (
              <span
                key={`${file.name}:${index}`}
                className="inline-flex max-w-full items-center gap-2 rounded-xl bg-muted px-3 py-1.5 text-xs"
              >
                <span className="truncate">{file.name}</span>
                {transfer.state(file) && <span role="status">{{
                  waiting: "等待处理", reading: "读取或解析中", failed: "读取失败", cancelled: "已取消", ready: "已就绪"
                }[transfer.state(file)!.phase]}</span>}
                {["waiting", "reading"].includes(transfer.state(file)?.phase ?? "") &&
                  <button type="button" aria-label={`取消读取 ${file.name}`} onClick={() => transfer.cancel(file)}>取消</button>}
                {"kind" in file && file.kind === "paste-pending" && <span role="status">正在读取剪贴板…</span>}
                {"kind" in file && file.kind === "reselect" && <span role="status">{file.detail ?? "原件需重新选择"}</span>}
                {!busy && !("kind" in file) && ["failed", "cancelled"].includes(transfer.state(file)?.phase ?? "") &&
                  <button type="button" onClick={() => { void transfer.retry(file).catch(cause =>
                    onFileError(cause instanceof Error ? cause.message : "文件重试失败")) }}>重试</button>}
                {!busy && (("kind" in file && file.kind === "reselect") ||
                  ["failed", "cancelled"].includes(transfer.state(file)?.phase ?? "")) &&
                  <button type="button" onClick={() => { replaceFile.current = file; picker.current?.click() }}>重新选择</button>}
                <button
                  type="button"
                  aria-label={`移除附件 ${file.name}`}
                  disabled={busy}
                  onClick={() => {
                    if (!rich || !editor.current?.removeAttachment?.(labelId(file)))
                      onFiles(current => current.filter(item => item !== file))
                  }}
                >
                  <X size={14} />
                </button>
              </span>
            ))}
          </div>
        )}
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const selected = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ""
            const replace = replaceFile.current
            replaceFile.current = null
            if (!busy && selected.length) onFiles(current => replace === null ? [...current, ...selected] :
              current.map(item => item === replace ? replaceNewChatFile(item, selected[0]) : item))
          }}
        />
        <button
          className="bot-icon-button"
          aria-label="添加新聊天附件"
          disabled={busy}
          onClick={() => { replaceFile.current = null; picker.current?.click() }}
        >
          <Plus size={20} />
        </button>
        {rich ? <BotPrivateMentionInput
          key={hostId} layoutKey={"new:" + hostId} ariaLabel="新聊天草稿"
          text={draft} mentions={[]} members={[]} inputRef={editor} pendingAttachmentIds={files.map(labelId)}
          placeholder={recipients.length ? `发消息给 ${recipients.map(nameOf).join("和")}…` : "发消息给 Bot…"}
          onEdit={({ text }) => { if (text !== draft) onDraft(text) }}
          pendingRemoved={id => {
            const file = files.find(f => labelId(f) === id)
            if (!file) return
            // Removing a clipboard file revokes its token; undo may safely restore its label.
            const recoverable = "kind" in file && file.kind !== "reselect" ? reselectNewChatFile(id, file.name) : file
            shelved.current.remember(id, recoverable, recoverable.size)
            onFiles(current => current.filter(f => f !== file))
            return file.name
          }}
          pendingRestored={(id, name) => {
            const file = shelved.current.take(id) ?? reselectNewChatFile(id, name)
            onFiles(current => current.some(value => labelId(value) === id) ? current : [...current, file])
          }}
          onCancelReply={() => false} onPasteFiles={added => onFiles(current => [...current, ...added])}
          onPasteError={onFileError} onPasteInputs={inputs => { void addNewChatPaste(Promise.resolve(inputs), onFiles) }}
          privateChat={{ groups: [], files: [], disabled: busy && !processing, onSelectFile: () => {}, onCaret: () => {},
            onKeyDown: event => {
              if (event.key !== "Enter" || event.shiftKey) return
              event.preventDefault()
              if (!busy && !blocked && recipients.length && (draft.trim() || files.length)) primaryAction()
            } }}
        /> : <textarea
          aria-label="新聊天草稿"
          placeholder={
            recipients.length ? `发消息给 ${recipients.map(nameOf).join("和")}…` : "发消息给 Bot…"
          }
          value={draft}
          disabled={busy && !processing}
          onChange={(event) => onDraft(event.target.value)}
          onPaste={event => {
            if (busy) return
            const paste = readComposerPaste(event.clipboardData, event.nativeEvent.isTrusted)
            if (!paste.handled) return
            event.preventDefault()
            if (paste.text) {
              const element = event.currentTarget
              const start = element.selectionStart
              const end = element.selectionEnd
              onDraft(element.value.slice(0, start) + paste.text + element.value.slice(end))
              queueMicrotask(() => element.setSelectionRange(start + paste.text.length, start + paste.text.length))
            }
            void addNewChatPaste(paste.inputs, onFiles)
          }}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            )
              return
            event.preventDefault()
            if (!busy && !blocked && recipients.length && (draft.trim() || files.length)) primaryAction()
          }}
          rows={1}
        />}
        {rich && !reviewAttachments && files.length > 0 && fairTextEnabled("bot-new") && (
          <button type="button" disabled={busy || blocked || !recipients.length}
            title="先将附件保存到目标聊天，在文档预览中查找和选段"
            onClick={onCommit}
            className="shrink-0 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted disabled:opacity-40">
            先选段
          </button>
        )}
        <button
          type="button"
          className={reviewAttachments
            ? "shrink-0 rounded-full bg-foreground px-3 py-2 text-xs text-background disabled:opacity-30"
            : "bot-group-send"}
          aria-label={reviewAttachments ? "查看附件发送范围" : "发送新聊天消息"}
          disabled={busy || blocked || !recipients.length || (!draft.trim() && !files.length)}
          onClick={primaryAction}
        >
          {reviewAttachments ? "查看附件发送范围" : <ArrowUp size={20} />}
        </button>
      </div>
    </section>
  )
}
