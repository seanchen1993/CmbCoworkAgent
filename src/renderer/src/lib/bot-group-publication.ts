import type { BotChannelMode, BotGroupPublicationMode, BotImConversation } from "../../../shared/bots/im-channel"

export const publicationModeLabels = {
  key_updates: "关键更新",
  sync_conversation: "同步工作交流",
  manual: "手动汇报",
  conversation_only: "仅同步对话"
} satisfies Record<BotChannelMode, string>

export const noGroupPostLabel = "仅本人"
export const groupMentionHint = "在 App 里 @ 成员不会改变同步方式。消息发到群里时才会提醒对方。"
export const botMentionHint = "请 Bot 代为 @ 时，群里会收到对应的回复或提问。"

export function groupPublicationOptions(group: BotImConversation): ReadonlyArray<readonly [BotGroupPublicationMode, string]> {
  if (!group.spaceProjectId && (!group.contextMode || group.contextMode === "independent")) {
    return [
      ["key_updates", "自动同步任务结果、交付文件和协作请求"],
      ["sync_conversation", "同步日常对话、任务进展和附件"],
      ["manual", "由你选择发群内容，群内交办仍会回复"]
    ]
  }
  const source = group.contextMode === "connect_current" && !group.spaceProjectId
    ? "App 主对话" : "App 和关联的招乎私聊"
  return [
    ["key_updates", group.spaceProjectId
      ? "允许发群的任务有重要进展时，Bot 会通知大家。日常对话不自动发群。"
      : "同步群内交办的任务结果和交付文件"],
    ["sync_conversation", `也同步 ${source}的消息、附件和回复`],
    ["manual", "手动分享进展，群内任务仍自动汇报结果"]
  ]
}

export function configurablePublicationMode(group: BotImConversation, canSave: boolean, inProjectConversation = false) {
  if (!canSave || group.state !== "active" || (group.spaceProjectId && !inProjectConversation) || group.contextMode === "reuse_bot_thread")
    return undefined
  return group.publicationMode ?? "key_updates"
}
