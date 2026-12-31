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
      已改为「关键更新」。{group.contextMode === "connect_current" ? "群内交办的" : ""}任务结果和交付文件会发到群里。可在「招乎群设置」中调整。
      <button type="button" onClick={() => setOpen(false)}>
        知道了
      </button>
    </p>
  ) : null
}
