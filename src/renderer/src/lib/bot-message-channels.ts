import type { BotDefinition, BotSnapshot } from "../../../shared/bots/contracts"
import type { BotImBinding, BotImConversation, BotImReplacement } from "../../../shared/bots/im-channel"
import type { BotProjectConfig } from "../../../shared/bots/work"
import { botChannelPolicy, type BotChannelKind } from "../../../shared/bots/channel-policy"
import { noGroupPostLabel, publicationModeLabels } from "./bot-group-publication"

/** A successful revoke can leave no live DM after an interrupted switch.
 * A different live grant always needs fresh consent, even on dialog reopen. */
export function canRetryDmBinding(
  previous: BotImReplacement | null | undefined,
  current?: Pick<BotImBinding, "id" | "botId" | "version">
) {
  return !current || (previous?.bindingId === current.id &&
    previous.botId === current.botId && previous.version === current.version)
}

export interface MessageChannel {
  kind: BotChannelKind
  name: string
  connected: boolean
  mode: string
  bindingId?: string
  version?: number
  conversation?: BotImConversation
}

export type BotMessageChannels = ReturnType<typeof botMessageChannels>
export type BotChannelHint = { label: string; compact?: string }

/** Display the same accepted bindings and publication policies used by the composer.
 * A Bot can serve many separate chats. Only the current thread can mirror this input. */
export function botMessageChannels(
  bot: BotDefinition, snapshot: Pick<BotSnapshot, "imConversations" | "personalIm" | "imAttention">,
  project?: BotProjectConfig
) {
  const active = snapshot.imConversations?.filter(c => c.botId === bot.id && c.state === "active" &&
    (project ? c.spaceProjectId === project.projectId : !c.spaceProjectId)) ?? []
  const groupLink = project?.imChannels?.find(link => link.channelType === "group" && link.state === "active")
  const dmLink = project?.imChannels?.find(link => link.channelType === "dm" && link.syncEnabled && link.state === "active")
  const linkedMain = !project && bot.threadContext?.mode === "connect_current"
  const legacy = !project && bot.threadContext?.mode === "reuse_bot_thread"
  const current = project
    ? active.find(c => c.id === groupLink?.bindingId && c.threadId === project.mainThreadId)
    : linkedMain ? active.find(c => c.contextMode === "connect_current" && c.threadId === bot.threadId) : undefined
  const personal = !linkedMain && !legacy ? snapshot.personalIm?.find(item =>
    item.botId === bot.id && !item.dmGroup && item.projectId === project?.projectId &&
    (!project || (dmLink && item.bindingId === dmLink.externalBindingId))) : undefined
  const dm: MessageChannel | undefined = dmLink || personal ? {
    kind: "dm", name: "招乎私聊", connected: !!(dmLink ?? personal)?.connected,
    bindingId: dmLink?.externalBindingId ?? personal?.bindingId, version: personal?.bindingVersion ?? dmLink?.bindingVersion,
    mode: "接收 Bot 回复、任务进展和交付文件"
  } : undefined
  const describeGroup = (conversation?: BotImConversation): MessageChannel => {
    const mode = conversation?.publicationMode ?? groupLink?.publicationMode
    return {
      kind: "group", name: groupLink?.label || conversation?.title || "招乎群",
      connected: !!(groupLink ?? conversation)?.connected, mode: mode ? publicationModeLabels[mode] : "同步方式待确认",
      bindingId: groupLink?.externalBindingId ?? conversation?.bindingId, version: conversation?.bindingVersion,
      conversation
    }
  }
  const group = groupLink || current ? describeGroup(current) : undefined
  const independent = project ? [] : active.filter(c => c.threadId !== bot.threadId &&
    (!c.contextMode || c.contextMode === "independent")).map(describeGroup)
  const summary = ["App", dm && "招乎私聊", group && "招乎群",
    independent.length && `${independent.length} 个独立招乎群`].filter(Boolean).join(" · ")
  const toGroup = !!group && botChannelPolicy(current?.publicationMode ?? groupLink?.publicationMode).conversation
  const toDm = !!dm
  const unavailable = (linkedMain && !current) || (!!groupLink && toGroup && !current)
  // A DM or a separate group belongs in the channel list, not the send controls.
  const label = unavailable ? "群连接不可用"
    : !group ? undefined : toGroup ? "同步至" + group.name : noGroupPostLabel
  const compact = !unavailable && toGroup ? "同步至招乎群" : undefined
  return { dm, group, linkedMain, legacy, independent, summary, label, compact, toGroup, toDm, unavailable,
    attention: project && dm && group ? snapshot.imAttention : undefined }
}
