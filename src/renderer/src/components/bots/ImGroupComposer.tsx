import { useEffect } from "react"
import { ArrowUp, Loader2 } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation, BotGroupComposerIntent } from "../../../../shared/bots/im-channel"
import { EMPTY_GROUP_DRAFT, imDraftKey, sendImGroupDraft, useBotGroupDrafts } from "@/lib/bot-group-drafts"

export function ImGroupComposer({ client, conversation, intent = "group", botName = "Bot" }: { client: BotClient; conversation: BotImConversation; intent?: BotGroupComposerIntent; botName?: string }) {
  const key = imDraftKey(client.hostId, conversation.id, intent)
  const draft = useBotGroupDrafts(state => state.drafts[key] ?? EMPTY_GROUP_DRAFT)
  useEffect(() => useBotGroupDrafts.getState().restore(key), [key])
  const label = intent === "app" ? `在 App 中和「${botName}」讨论` : intent === "sync" ? `当前交流同步到「${conversation.title}」` : `发到「${conversation.title}」`
  const canSend = (intent !== "group" || conversation.connected) && !draft.sending && !!draft.text.trim()
  const send = () => {
    if (canSend) void sendImGroupDraft(client, conversation.botId, conversation.id, intent)
  }
  return (
    <form className="bot-group-composer bot-im-compose" aria-label={label}
      onSubmit={event => { event.preventDefault(); send() }}>
      <textarea rows={1} maxLength={30000} aria-label={label} placeholder={label}
        value={draft.text} onChange={event => useBotGroupDrafts.getState().edit(key, { text: event.target.value })}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
            event.preventDefault()
            send()
          }
        }} />
      <button className="bot-group-send" type="submit" aria-label={label} disabled={!canSend}>
        {draft.sending ? <Loader2 size={17} className="animate-spin" /> : <ArrowUp size={18} />}
      </button>
      {(draft.error || draft.storageError) && <p role="alert">{draft.error || draft.storageError}</p>}
      {intent === "group" && <p>{label} · 群成员可见</p>}
      {intent === "app" && <p>这里的原话不会自动发群。Bot 回答群成员时，仍可能参考这里聊过的内容。</p>}
      {intent === "sync" && <p>群成员会看到你的原话和 Bot 的回复。</p>}
      {intent !== "app" && !conversation.connected && <p role="status">{intent === "sync" ? "可以继续讨论，连接恢复后同步到群。" : "连接招乎后即可发送。"}</p>}
    </form>
  )
}
