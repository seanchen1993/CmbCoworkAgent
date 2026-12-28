import type { BotGroupPublicationMode, BotImConversation } from "../../../shared/bots/im-channel"

export const publicationModeLabels = {
  key_updates: "关键更新",
  sync_conversation: "同步工作交流",
  manual: "手动汇报"
} satisfies Record<BotGroupPublicationMode, string>

export const syncLabels = { ...publicationModeLabels, custom: "仅同步对话" }

export function configurablePublicationMode(group: BotImConversation, canSave: boolean) {
  if (!canSave || group.state !== "active" || group.spaceProjectId || group.contextMode === "reuse_bot_thread")
    return undefined
  return group.publicationMode ?? "key_updates"
}
