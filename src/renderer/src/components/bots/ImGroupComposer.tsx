import { GroupComposerActions, type GroupExecution } from "./GroupComposerActions"
import { ImGroupMemberPicker } from "./ImGroupMemberPicker"
import type { BotImGroupMember } from "../../../../shared/bots/im-mentions"
import { WorkReferenceChip } from "./BotWorkReference"
import { useEffect, useRef, useState } from "react"
import { Check, ChevronDown, FileText, Plus, Reply, Send, UsersRound, X } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation, BotGroupComposerIntent, BotGroupPublicationMode } from "../../../../shared/bots/im-channel"
import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "../../../../shared/file-attachment"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { EMPTY_GROUP_DRAFT, imDraftKey, sendImGroupDraft, useBotGroupDrafts } from "@/lib/bot-group-drafts"
import { configurablePublicationMode, publicationModeLabels } from "@/lib/bot-group-publication"
import type { BotChannelHint } from "@/lib/bot-message-channels"
import { botErrorMessage } from "@/lib/bot-error-message"
import { useChatSourceNavigation } from "@/lib/chat-source-navigation"
import { cleanUserAttachmentContentForDisplay } from "../../../../shared/user-attachment-display"

const modeHints: Record<BotGroupPublicationMode, string> = {
  key_updates: "在 App 讨论，群里收重要进展",
  sync_conversation: "消息、附件和 Bot 回复都发到群",
  manual: "自己选哪些进展发到群"
}

export function ImGroupComposer({
  client, conversation, intent = "group", botName = "Bot", execution, channelHint
}: {
  client: BotClient
  conversation: BotImConversation
  intent?: BotGroupComposerIntent
  botName?: string
  execution?: GroupExecution
  channelHint?: BotChannelHint
}) {
  const key = imDraftKey(client.hostId, conversation.id, intent)
  const draft = useBotGroupDrafts(state => state.drafts[key] ?? EMPTY_GROUP_DRAFT)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [directOnce, setDirectOnce] = useState(false)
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
    if (previousReference.current && previousReference.current.workId !== reference?.workId) setDirectOnce(false)
    previousReference.current = reference
    if (reference) input.current?.focus({ preventScroll: true })
  }, [reference])
  const mode = intent !== "group" && configurablePublicationMode(conversation, !!client.im?.setPublicationMode)
  const appGroup = intent === "app" && conversation.contextMode === "connect_current" ? conversation.title : undefined
  const retryIntent = draft.request?.revision === draft.revision ? draft.request?.imIntent : undefined
  const destination = retryIntent ?? (directOnce ? "group" : intent)
  const oneOff = destination === "group" && intent !== "group"
  const audienceLabel = oneOff ? "仅本条发群" :
    channelHint?.label ?? (destination === "sync" ? "同步到群" : "在 App 讨论")
  const audienceText = channelHint?.compact && !oneOff ? <>
    <span className="bot-channel-wide truncate">{audienceLabel}</span>
    <span className="bot-channel-compact">{channelHint.compact}</span>
  </> : <span className="truncate">{audienceLabel}</span>
  const label = reference ? "询问进展，或补充要求…" : destination === "app" ? `给 ${botName} 发消息…` : `发到「${conversation.title}」`
  const offline = destination === "group" && !conversation.connected
  const busy = saving || draft.sending
  const selection = draft.imMembers
  const search = client.im?.searchGroupMembers
  const staleMembers = selection && (selection.bindingId !== conversation.id || selection.bindingVersion !== conversation.bindingVersion)
  const memberError = !selection ? "" : staleMembers ? "群连接已变化，请移除后重新选择提醒对象。"
    : destination === "app" ? "在 App 讨论不会提醒群成员。请先选择“仅这条发到群”，或移除提醒对象。"
    : !search ? "当前版本不支持 @ 招乎群成员，请升级或移除提醒对象。"
    : !draft.text.trim() && draft.attachments.length ? "请填写要发给群成员的消息。" : ""
  const hasContent = !!draft.text.trim() || draft.attachments.length > 0
  const canSend = !busy && !offline && !staleQuote && !memberError && hasContent
  const canPick = destination !== "app" && conversation.connected && !staleMembers && !busy && !!search

  function selectMembers(members: BotImGroupMember[]) {
    const at = picker?.at
    // Keep a literal @ on dismissal. Only an explicit choice creates a recipient.
    const consume = at !== undefined && draft.text[at] === "@"
    useBotGroupDrafts.getState().edit(key, {
      imMembers: members.length ? {
        ...(selection ?? { bindingId: conversation.id, bindingVersion: conversation.bindingVersion }), members
      } : undefined,
      ...(consume ? { text: draft.text.slice(0, at) + draft.text.slice(at + 1) } : {})
    })
    if (consume) setPicker({})
  }
  async function send() {
    if (!canSend) return
    setError("")
    await sendImGroupDraft(client, conversation.botId, conversation.id, intent, directOnce, conversation.bindingVersion)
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
    <form ref={form} className="bot-group-composer bot-im-compose" aria-label={label}
      data-audience={!!mode || !!channelHint || undefined}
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
      {selection && <div className="bot-im-mentions" aria-label="提醒对象" role="group">
        {selection.members.map(member => <button key={member.memberRef} type="button" disabled={busy}
          title={member.nickname ? member.name + " · " + member.nickname : member.name}
          aria-label={`取消提醒 ${member.name}${member.nickname ? " · " + member.nickname : ""}`}
          onClick={() => selectMembers(selection.members.filter(m => m.memberRef !== member.memberRef))}>
          <span>@{member.name}{member.nickname && member.nickname !== member.name && <small> · {member.nickname}</small>}</span>
          <X size={12} aria-hidden />
        </button>)}
      </div>}
      <div className="bot-im-compose-actions">
        {client.im?.attachFiles && <button className="bot-icon-button" type="button" aria-label="添加文件" title="添加文件"
          disabled={busy || draft.attachments.length >= MAX_ATTACHMENT_PICKER_FILES} onClick={() => void attach()}><Plus size={19}/></button>}
        {destination !== "app" && search && <ImGroupMemberPicker
          anchor={form} bindingId={conversation.id} search={search} selected={selection?.members ?? []}
          disabled={!canPick} open={!!picker && canPick} onChange={selectMembers}
          onOpenChange={open => setPicker(open ? {} : null)}
          onDone={() => input.current?.focus({ preventScroll: true })} />}
      </div>
      <textarea ref={input} rows={1} maxLength={30000} aria-label={label} placeholder={offline ? "招乎离线，可以先写草稿" : label}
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
      {!mode && channelHint && <button className="bot-im-audience bot-channel-reach" type="button"
        aria-haspopup="dialog" aria-label={audienceLabel} title={`${audienceLabel} · 查看消息渠道`} onClick={channelHint.onOpen}>
        {audienceText}<ChevronDown size={13}/>
      </button>}
      {mode && <DropdownMenu>
        <DropdownMenuTrigger asChild><button className={channelHint ? "bot-im-audience bot-channel-reach" : "bot-im-audience"} type="button" aria-label="发群方式"
          title={channelHint ? audienceLabel : appGroup ? `${publicationModeLabels[mode]} · ${appGroup}` : publicationModeLabels[mode]} disabled={busy || !!retryIntent}>
          {audienceText}<ChevronDown size={13}/>
        </button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top" className="bot-im-audience-menu">
          {channelHint && <><DropdownMenuItem onSelect={channelHint.onOpen}>查看消息渠道</DropdownMenuItem><DropdownMenuSeparator /></>}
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
          {conversation.contextMode === "connect_current" && mode === "sync_conversation" ?
            <div className="px-2.5 py-1.5 text-xs text-muted-foreground">在设置的「通过招乎接收」中，可关闭「Bot 对话」的群聊开关。</div> :
            (Object.keys(modeHints) as BotGroupPublicationMode[]).filter(value =>
              conversation.contextMode !== "connect_current" || value !== "sync_conversation"
            ).map(value => <DropdownMenuItem key={value} onSelect={() => void changeMode(value)}>
            <span><strong>{publicationModeLabels[value]}</strong><small>{modeHints[value]}</small></span>
            {value === mode && !directOnce && <Check size={15} aria-label="已选"/>}
          </DropdownMenuItem>)}
          {intent === "app" && <><DropdownMenuSeparator/><DropdownMenuItem disabled={!conversation.connected}
            onSelect={() => { setDirectOnce(!directOnce); input.current?.focus() }}><Send size={15}/><span>{directOnce ? "取消本条发群" : "仅这条发到群"}
              {search && !directOnce && <small>可 @ 招乎群成员</small>}</span></DropdownMenuItem></>}
        </DropdownMenuContent>
      </DropdownMenu>}
      <GroupComposerActions execution={execution} hasContent={hasContent} canSend={canSend}
        sending={draft.sending} label={label} />
      {(memberError || draft.error || draft.storageError || error) && <p role="alert">{memberError || error || draft.error || draft.storageError}</p>}
      {destination === "sync" && !conversation.connected && <p role="status">连接恢复后，消息和附件会同步到群。</p>}
    </form>
  )
}
