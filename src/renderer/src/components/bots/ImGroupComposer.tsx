import { GroupComposerActions, type GroupExecution } from "./GroupComposerActions"
import { ImGroupMemberPicker } from "./ImGroupMemberPicker"
import type { BotImGroupMember } from "../../../../shared/bots/im-mentions"
import { WorkReferenceChip } from "./BotWorkReference"
import { useEffect, useRef, useState } from "react"
import { FileText, Plus, Reply, UsersRound, X } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation, BotGroupComposerIntent, BotGroupPublicationMode } from "../../../../shared/bots/im-channel"
import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "../../../../shared/file-attachment"
import { BotGroupAudienceMenu } from "./BotGroupAudienceMenu"
import { EMPTY_GROUP_DRAFT, groupDraftDestination, hasProjectGroupPost, imDraftKey, sendImGroupDraft, useBotGroupDrafts } from "@/lib/bot-group-drafts"
import { configurablePublicationMode } from "@/lib/bot-group-publication"
import type { BotChannelHint } from "@/lib/bot-message-channels"
import { botErrorMessage } from "@/lib/bot-error-message"
import { useChatSourceNavigation } from "@/lib/chat-source-navigation"
import { cleanUserAttachmentContentForDisplay } from "../../../../shared/user-attachment-display"

export function ImGroupComposer({
  client, conversation, intent = "group", botName = "Bot", execution, channelHint, onClearRecipients
}: {
  client: BotClient
  conversation: BotImConversation
  intent?: BotGroupComposerIntent
  botName?: string
  execution?: GroupExecution
  channelHint?: BotChannelHint
  onClearRecipients?(): void
}) {
  const key = imDraftKey(client.hostId, conversation.id, intent)
  const draft = useBotGroupDrafts(state => state.drafts[key] ?? EMPTY_GROUP_DRAFT)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [localOnce, setLocalOnce] = useState(false)
  const projectOnce = !!onClearRecipients && hasProjectGroupPost(draft)
  const stalePost = projectOnce && (!draft.projectPostVersion || draft.projectPostVersion !== conversation.bindingVersion)
  const directOnce = localOnce || projectOnce
  const form = useRef<HTMLFormElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const [picker, setPicker] = useState<{ at?: number } | null>(null)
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
    if (previousReference.current && previousReference.current.workId !== reference?.workId) setLocalOnce(false)
    previousReference.current = reference
    if (reference) input.current?.focus({ preventScroll: true })
  }, [reference])
  const mode = intent !== "group" || (conversation.spaceProjectId && channelHint)
    ? configurablePublicationMode(conversation, !!client.im?.setPublicationMode, !!channelHint) : undefined
  const retryIntent = draft.request?.revision === draft.revision ? draft.request?.imIntent : undefined
  const destination = groupDraftDestination(draft, intent, directOnce)
  const oneOff = destination === "group" && intent !== "group"
  const label = reference ? "询问进展，或补充要求…" : destination === "app" ? `给 ${botName} 发消息…` : `发到「${conversation.title}」`
  const offline = destination === "group" && !conversation.connected
  const busy = saving || draft.sending
  const selection = draft.imMembers
  const search = client.im?.searchGroupMembers
  const staleMembers = selection && (selection.bindingId !== conversation.id || selection.bindingVersion !== conversation.bindingVersion)
  const memberError = stalePost ? "请取消本轮同步，再确认要发送的群。" : !selection ? "" : staleMembers ? "群连接已变化，请移除后重新选择成员。"
    : !search ? "当前版本不支持 @ 招乎群成员，请升级或移除所选成员。"
    : !draft.text.trim() && draft.attachments.length ? "请填写消息内容。" : ""
  const hasContent = !!draft.text.trim() || draft.attachments.length > 0
  const canSend = !busy && !offline && !staleQuote && !memberError && hasContent
  const canPick = conversation.connected && !!conversation.bindingVersion && !stalePost && !staleMembers && !busy && !!search

  function selectMembers(members: BotImGroupMember[]) {
    if (!members.length && onClearRecipients && !projectOnce) return onClearRecipients()
    const at = picker?.at
    // Keep a literal @ on dismissal. Only an explicit choice creates a reference.
    const consume = at !== undefined && draft.text[at] === "@"
    useBotGroupDrafts.getState().edit(key, {
      imMembers: members.length ? {
        ...(selection ?? { bindingId: conversation.id, bindingVersion: conversation.bindingVersion }), members
      } : undefined,
      ...(consume ? { text: draft.text.slice(0, at) + draft.text.slice(at + 1) } : {})
    })
    if (consume) setPicker({})
  }
  function setSyncOnce(enabled: boolean) {
    if (!onClearRecipients) setLocalOnce(enabled)
    else if (!enabled && !selection) onClearRecipients()
    else useBotGroupDrafts.getState().edit(key, { projectPostVersion: enabled ? conversation.bindingVersion : undefined })
  }
  async function send() {
    if (!canSend) return
    setError("")
    await sendImGroupDraft(client, conversation.botId, conversation.id, intent, directOnce, conversation.bindingVersion)
    if (mounted.current && !useBotGroupDrafts.getState().drafts[key]?.error) {
      setLocalOnce(false)
    }
  }
  async function changeMode(value: BotGroupPublicationMode) {
    if (!client.im?.setPublicationMode) return
    setSaving(true)
    setError("")
    try {
      if (value !== mode) await client.im.setPublicationMode(conversation.botId, conversation.id, value)
      if (directOnce) setSyncOnce(false)
    } catch (e) { if (mounted.current) setError(botErrorMessage(e)) }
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
    <form ref={form} className="bot-group-composer bot-im-compose" aria-label={label}
      data-audience={!!mode || !!channelHint || oneOff || undefined}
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
      {oneOff && <span className="bot-im-once-target truncate" title={conversation.title}>
        <UsersRound size={13} aria-hidden="true" />{conversation.title}
      </span>}
      {selection && <div className="bot-im-mentions" aria-label="已选成员" role="group">
        {selection.members.map(member => <button key={member.memberRef} type="button" disabled={busy}
          title={member.nickname ? member.name + " · " + member.nickname : member.name}
          aria-label={`移除成员 ${member.name}${member.nickname ? " · " + member.nickname : ""}`}
          onClick={() => selectMembers(selection.members.filter(m => m.memberRef !== member.memberRef))}>
          <span>@{member.name}{member.nickname && member.nickname !== member.name && <small> · {member.nickname}</small>}</span>
          <X size={12} aria-hidden />
        </button>)}
      </div>}
      <div className="bot-im-compose-actions">
        {client.im?.attachFiles && <button className="bot-icon-button" type="button" aria-label="添加文件" title="添加文件"
          disabled={busy || draft.attachments.length >= MAX_ATTACHMENT_PICKER_FILES} onClick={() => void attach()}><Plus size={19}/></button>}
        {search && <ImGroupMemberPicker
          anchor={form} bindingId={conversation.id} search={search} selected={selection?.members ?? []}
          disabled={!canPick} open={!!picker && canPick} onChange={selectMembers}
          onOpenChange={open => setPicker(open ? {} : null)}
          onDone={() => input.current?.focus({ preventScroll: true })} />}
      </div>
      <textarea ref={input} rows={1} maxLength={30000} autoFocus={!!onClearRecipients}
        readOnly={!!onClearRecipients && draft.sending} aria-label={label} placeholder={offline ? "招乎离线，可以先写草稿" : label}
        value={draft.text} onChange={event => {
          const { value, selectionStart } = event.target
          const at = selectionStart - 1
          const native = event.nativeEvent as InputEvent
          if (canPick && !native.isComposing && native.data === "@" &&
              (at === 0 || !/[a-zA-Z0-9._+-]/.test(value[at - 1])) && !value.slice(selectionStart).trim())
            setPicker({ at })
          useBotGroupDrafts.getState().edit(key, { text: value })
        }}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
            event.preventDefault()
            void send()
          }
        }} />
      <BotGroupAudienceMenu conversation={conversation} mode={mode} channelHint={channelHint}
        intent={intent} disabled={busy || (!!retryIntent && !stalePost)} oneOff={oneOff} onChange={changeMode}
        onToggleOnce={intent === "app" ? () => {
          setSyncOnce(!directOnce)
          input.current?.focus()
        } : undefined} />
      <GroupComposerActions execution={execution} hasContent={hasContent} canSend={canSend}
        sending={draft.sending} label={label} />
      {(memberError || draft.error || draft.storageError || error) && <p role="alert">{memberError || error || draft.error || draft.storageError}</p>}
      {destination === "sync" && !conversation.connected && <p role="status">连接恢复后，消息和附件会同步到群。</p>}
    </form>
  )
}
