import { WorkReferenceChip } from "./BotWorkReference"
import { useEffect, useRef, useState } from "react"
import { ArrowUp, Check, ChevronDown, FileText, Loader2, Plus, Reply, Send, UsersRound, X } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation, BotGroupComposerIntent, BotGroupPublicationMode } from "../../../../shared/bots/im-channel"
import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "../../../../shared/file-attachment"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { EMPTY_GROUP_DRAFT, imDraftKey, sendImGroupDraft, useBotGroupDrafts } from "@/lib/bot-group-drafts"
import { configurablePublicationMode, publicationModeLabels } from "@/lib/bot-group-publication"
import { botErrorMessage } from "@/lib/bot-error-message"
import { useChatSourceNavigation } from "@/lib/chat-source-navigation"
import { cleanUserAttachmentContentForDisplay } from "../../../../shared/user-attachment-display"

const modeHints: Record<BotGroupPublicationMode, string> = {
  key_updates: "在 App 讨论，群里收重要进展",
  sync_conversation: "消息、附件和 Bot 回复都发到群",
  manual: "自己选哪些进展发到群"
}

export function ImGroupComposer({ client, conversation, intent = "group", botName = "Bot" }: { client: BotClient; conversation: BotImConversation; intent?: BotGroupComposerIntent; botName?: string }) {
  const key = imDraftKey(client.hostId, conversation.id, intent)
  const draft = useBotGroupDrafts(state => state.drafts[key] ?? EMPTY_GROUP_DRAFT)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [directOnce, setDirectOnce] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    useBotGroupDrafts.getState().restore(key)
    return () => { mounted.current = false }
  }, [key])
  const reference = draft.workReference
  const quote = draft.imReply
  const reply = quote?.reply
  const staleQuote = quote && (quote.bindingId !== conversation.id || quote.threadId !== conversation.threadId ||
    (conversation.bindingVersion !== undefined && quote.bindingVersion !== conversation.bindingVersion))
  useEffect(() => {
    if (reply) input.current?.focus({ preventScroll: true })
  }, [reply])
  const previousReference = useRef(reference)
  useEffect(() => {
    if (previousReference.current && previousReference.current.workId !== reference?.workId) setDirectOnce(false)
    previousReference.current = reference
    if (reference) input.current?.focus({ preventScroll: true })
  }, [reference])
  const mode = intent !== "group" && configurablePublicationMode(conversation, !!client.im?.setPublicationMode)
  const appGroup = intent === "app" && conversation.contextMode === "connect_current" ? conversation.title : undefined
  const retryIntent = draft.request?.revision === draft.revision ? draft.request?.imIntent : undefined
  const destination = retryIntent ?? (directOnce ? "group" : intent)
  const label = reference ? "询问进展，或补充要求…" : destination === "app" ? `给 ${botName} 发消息…` : `发到「${conversation.title}」`
  const offline = destination === "group" && !conversation.connected
  const busy = saving || draft.sending
  const canSend = !busy && !offline && !staleQuote && (!!draft.text.trim() || !!draft.attachments.length)
  async function send() {
    if (!canSend) return
    setError("")
    await sendImGroupDraft(client, conversation.botId, conversation.id, intent, directOnce)
    if (mounted.current && !useBotGroupDrafts.getState().drafts[key]?.error) {
      setDirectOnce(false)
    }
  }
  async function changeMode(value: BotGroupPublicationMode) {
    setDirectOnce(false)
    if (!client.im?.setPublicationMode || value === mode) return
    setSaving(true)
    setError("")
    try { await client.im.setPublicationMode(conversation.botId, conversation.id, value) }
    catch (e) { if (mounted.current) setError(botErrorMessage(e)) }
    finally { if (mounted.current) setSaving(false) }
  }
  async function attach() {
    if (busy || !client.im?.attachFiles) return
    setSaving(true)
    setError("")
    try {
      const added = await client.im.attachFiles(conversation.botId, conversation.id,
        MAX_ATTACHMENT_PICKER_FILES - draft.attachments.length,
        Math.max(0, MAX_ATTACHMENT_TOTAL_CHARS - draft.attachments.reduce((sum, file) => sum + file.content.length, 0)))
      if (added.length && mounted.current) {
        const drafts = useBotGroupDrafts.getState()
        if (drafts.drafts[key]?.workReference !== reference) {
          setError("引用已变化，请在目标任务中重新添加文件。")
          return
        }
        drafts.edit(key, { attachments: [...draft.attachments, ...added] })
      }
    } catch (e) { if (mounted.current) setError(botErrorMessage(e, "文件添加失败，请重试。")) }
    finally { if (mounted.current) { setSaving(false); input.current?.focus() } }
  }
  return (
    <form className="bot-group-composer bot-im-compose" aria-label={label}
      onSubmit={event => { event.preventDefault(); void send() }}>
      {reference && <WorkReferenceChip reference={reference} disabled={busy || !!retryIntent} onClear={() => {
        useBotGroupDrafts.getState().edit(key, { workReference: undefined })
        input.current?.focus()
      }} />}
      {quote && reply && (
        <div className="bot-group-reply-draft">
          <button type="button" className="bot-group-reply-preview" disabled={staleQuote}
            aria-label="跳转到被回复的消息"
            onClick={() => useChatSourceNavigation.getState().request({
              threadId: quote.threadId, messageId: reply.id, ordinal: reply.ordinal
            })}>
            <Reply size={15} aria-hidden="true" />
            <span>{staleQuote ? "原会话已变化，请取消引用后重新选择。" : cleanUserAttachmentContentForDisplay(reply.preview ?? reply.text)}</span>
          </button>
          <button type="button" className="bot-icon-button" aria-label="取消回复" title="取消回复" disabled={busy}
            onClick={() => {
              useBotGroupDrafts.getState().edit(key, { imReply: undefined })
              input.current?.focus()
            }}>
            <X size={15} />
          </button>
        </div>
      )}
      {draft.attachments.length > 0 && <div className="bot-im-compose-files">
        {draft.attachments.map((file, i) => <span key={file.botInputId} title={file.filename}>
          <FileText size={15}/><span>{file.filename}</span>
          <button type="button" aria-label={`移除 ${file.filename}`} disabled={busy}
            onClick={() => useBotGroupDrafts.getState().edit(key, {attachments: draft.attachments.filter((_, n) => n !== i)})}><X size={14}/></button>
        </span>)}
      </div>}
      {client.im?.attachFiles && <button className="bot-icon-button" type="button" aria-label="添加文件" title="添加文件"
        disabled={busy || draft.attachments.length >= MAX_ATTACHMENT_PICKER_FILES} onClick={() => void attach()}><Plus size={19}/></button>}
      <textarea ref={input} rows={1} maxLength={30000} aria-label={label} placeholder={offline ? "招乎离线，可以先写草稿" : label}
        value={draft.text} onChange={event => useBotGroupDrafts.getState().edit(key, { text: event.target.value })}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
            event.preventDefault()
            void send()
          }
        }} />
      {mode && <DropdownMenu>
        <DropdownMenuTrigger asChild><button className="bot-im-audience" type="button" aria-label="发群方式"
          title={appGroup ? `${publicationModeLabels[mode]} · ${appGroup}` : publicationModeLabels[mode]} disabled={busy || !!retryIntent}>
          {destination === "group" ? "仅本条发群" : destination === "sync" ? "同步到群" : "在 App 讨论"}<ChevronDown size={13}/>
        </button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top" className="bot-im-audience-menu">
          {appGroup && <>
            <div className="px-2.5 py-1.5 text-xs text-muted-foreground">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <UsersRound size={14} aria-hidden="true" />
                <span className="max-w-56 truncate" title={appGroup}>{appGroup}</span>
              </div>
              <p className="mt-1">Bot 回复群消息时可能参考这里的讨论。</p>
            </div>
            <DropdownMenuSeparator />
          </>}
          {(Object.keys(modeHints) as BotGroupPublicationMode[]).map(value => <DropdownMenuItem key={value} onSelect={() => void changeMode(value)}>
            <span><strong>{publicationModeLabels[value]}</strong><small>{modeHints[value]}</small></span>
            {value === mode && !directOnce && <Check size={15} aria-label="已选"/>}
          </DropdownMenuItem>)}
          {intent === "app" && <><DropdownMenuSeparator/><DropdownMenuItem disabled={!conversation.connected}
            onSelect={() => { setDirectOnce(!directOnce); input.current?.focus() }}><Send size={15}/>{directOnce ? "取消本条发群" : "仅这条发到群"}</DropdownMenuItem></>}
        </DropdownMenuContent>
      </DropdownMenu>}
      <button className="bot-group-send" type="submit" aria-label={label} title={label} disabled={!canSend}>
        {draft.sending ? <Loader2 size={17} className="animate-spin"/> : <ArrowUp size={18}/>}
      </button>
      {(draft.error || draft.storageError || error) && <p role="alert">{error || draft.error || draft.storageError}</p>}
      {destination === "sync" && !conversation.connected && <p role="status">连接恢复后，消息和附件会同步到群。</p>}
    </form>
  )
}
