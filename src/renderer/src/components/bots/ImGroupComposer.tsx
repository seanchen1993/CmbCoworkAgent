import { useEffect } from "react"
import { ArrowUp, Loader2 } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation } from "../../../../shared/bots/im-channel"
import { EMPTY_GROUP_DRAFT, groupDraftKey, sendImGroupDraft, useBotGroupDrafts } from "@/lib/bot-group-drafts"

export function ImGroupComposer({ client, conversation }: { client: BotClient; conversation: BotImConversation }) {
  const key = groupDraftKey(client.hostId, conversation.id)
  const draft = useBotGroupDrafts(state => state.drafts[key] ?? EMPTY_GROUP_DRAFT)
  useEffect(() => useBotGroupDrafts.getState().restore(key), [key])
  const label = `发到「${conversation.title}」`
  const canSend = conversation.connected && !draft.sending && !!draft.text.trim()
  const send = () => {
    if (canSend) void sendImGroupDraft(client, conversation.botId, conversation.id)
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
      <button className="bot-group-send" type="submit" aria-label={`发送到${conversation.title}`} disabled={!canSend}>
        {draft.sending ? <Loader2 size={17} className="animate-spin" /> : <ArrowUp size={18} />}
      </button>
      {(draft.error || draft.storageError) && <p role="alert">{draft.error || draft.storageError}</p>}
      {!conversation.connected && <p role="status">连接招乎后即可发送。</p>}
    </form>
  )
}
