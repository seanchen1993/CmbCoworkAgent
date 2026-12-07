import { useEffect, useState } from "react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation } from "../../../../shared/bots/im-channel"

export function BotGroupPublicationNotice({
  client,
  group
}: {
  client: BotClient
  group: BotImConversation
}) {
  const [open, setOpen] = useState(
    Boolean(
      group.showPublicationUpgrade &&
      !group.spaceProjectId &&
      group.contextMode !== "reuse_bot_thread" &&
      group.state === "active"
    )
  )
  useEffect(() => {
    if (open) void client.im?.dismissPublicationUpgrade?.(group.botId, group.id).catch(() => {})
  }, [client, group.botId, group.id, open])
  return open && (group.publicationMode ?? "key_updates") === "key_updates" ? (
    <p role="status" className="bot-notice">
      已改为「关键更新」。你在 App 发的消息不会逐条发到群里。可在「本群招乎连接」中调整。
      <button type="button" onClick={() => setOpen(false)}>
        知道了
      </button>
    </p>
  ) : null
}
