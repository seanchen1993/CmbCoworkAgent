import type { BotDefinition, BotSnapshot } from "../../../shared/bots/contracts"
import type { BotImConversation } from "../../../shared/bots/im-channel"
import type { BotProjectConfig } from "../../../shared/bots/work"
import { botChannelPolicy, botSyncPreset, type BotChannelKind } from "../../../shared/bots/channel-policy"
import { syncLabels } from "./bot-group-publication"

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
export type BotChannelHint = { label: string; compact?: string; onOpen(): void }

/** Display the same accepted bindings and publication policies used by the composer.
 * A Bot can serve many separate chats. Only the current thread can mirror this input. */
export function botMessageChannels(
  bot: BotDefinition, snapshot: Pick<BotSnapshot, "imConversations" | "personalIm" | "imSync" | "syncAppChatToGroup">,
  project?: BotProjectConfig
) {
  const sync = snapshot.imSync
  const active = snapshot.imConversations?.filter(c => c.botId === bot.id && c.state === "active" &&
    (project ? c.spaceProjectId === project.projectId : !c.spaceProjectId)) ?? []
  const groupLink = project?.imChannels?.find(link => link.channelType === "group" && link.state === "active")
  const dmLink = project?.imChannels?.find(link => link.channelType === "dm" && link.syncEnabled && link.state === "active")
  const linkedMain = !project && bot.threadContext?.mode === "connect_current"
  const legacy = !project && bot.threadContext?.mode === "reuse_bot_thread"
  const current = project
    ? active.find(c => c.id === groupLink?.bindingId && c.threadId === project.mainThreadId)
    : linkedMain ? active.find(c => c.contextMode === "connect_current" && c.threadId === bot.threadId) : undefined
  const personal = !project && !linkedMain && !legacy
    ? snapshot.personalIm?.find(item => item.botId === bot.id && !item.projectId) : undefined
  const dmPolicy = sync && botChannelPolicy(sync, "dm", personal?.publicationMode)
  const dm: MessageChannel | undefined = dmLink || personal ? {
    kind: "dm", name: "招乎私聊", connected: !!(dmLink ?? personal)?.connected,
    bindingId: dmLink?.externalBindingId ?? personal?.bindingId, version: personal?.bindingVersion,
    mode: dmPolicy ? syncLabels[botSyncPreset(dmPolicy)] : "同步方式待确认"
  } : undefined
  const describeGroup = (conversation?: BotImConversation): MessageChannel => {
    const mode = project ? undefined : conversation?.publicationMode ?? "key_updates"
    const label = sync ? botSyncPreset(botChannelPolicy(sync, "group", mode)) : mode
    return {
      kind: "group", name: groupLink?.label || conversation?.title || "招乎群",
      connected: !!(groupLink ?? conversation)?.connected, mode: label ? syncLabels[label] : "同步方式待确认",
      bindingId: groupLink?.externalBindingId ?? conversation?.bindingId, version: conversation?.bindingVersion,
      conversation
    }
  }
  const group = groupLink || current ? describeGroup(current) : undefined
  const independent = project ? [] : active.filter(c => c.threadId !== bot.threadId &&
    (!c.contextMode || c.contextMode === "independent")).map(describeGroup)
  const summary = ["App", dm && "招乎私聊", group && "招乎群",
    independent.length && `${independent.length} 个独立招乎群`].filter(Boolean).join(" · ")
  const toGroup = !!group && (project ? !!snapshot.syncAppChatToGroup : current?.publicationMode === "sync_conversation")
  const toDm = !!dm && !!dmPolicy?.conversation
  const destinations = [toDm && "本人私聊", toGroup && group?.name].filter(Boolean).join("及")
  const unavailable = (linkedMain && !current) || (!!groupLink && toGroup && !current)
  const unknownDm = !!dm && !dmPolicy
  const label = unavailable || unknownDm ? "查看消息渠道"
    : destinations ? "同步至" + destinations : "在 App 讨论"
  const compact = !unavailable && !unknownDm && toGroup ? toDm ? "私聊及招乎群" : "同步至招乎群" : undefined
  return { dm, group, linkedMain, legacy, independent, summary, label, compact, toGroup, toDm, unavailable, unknownDm,
    attention: project && dm && group && sync ? sync.attention : undefined }
}
