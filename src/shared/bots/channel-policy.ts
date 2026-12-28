import type { BotGroupPublicationMode, BotImNotificationSettings } from "./im-channel"

export type BotChannelKind = "group" | "dm"
export type BotSyncSettings = Pick<BotImNotificationSettings, "appChat" | "taskProgress" | "attention">

/** Only optional publications use these switches. Direct responses keep their verified source. */
export function botChannelPolicy(
  defaults: BotSyncSettings,
  channel: BotChannelKind,
  mode?: BotGroupPublicationMode
) {
  return applyBotSyncMode(
    { conversation: defaults.appChat[channel], progress: defaults.taskProgress[channel] },
    channel, mode
  )
}

export function applyBotSyncMode(
  defaults: { conversation: boolean; progress: boolean },
  channel: BotChannelKind,
  mode?: BotGroupPublicationMode | null
) {
  if (!mode) return defaults
  // A dedicated group has its own composer. A personal override can only narrow global consent.
  return {
    conversation: mode === "sync_conversation" && (channel === "group" || defaults.conversation),
    progress: mode !== "manual" && defaults.progress
  }
}

export function botSyncPreset(policy: ReturnType<typeof botChannelPolicy>): BotGroupPublicationMode | "custom" {
  if (policy.conversation) return policy.progress ? "sync_conversation" : "custom"
  return policy.progress ? "key_updates" : "manual"
}

/** A missing original DM never gives permission to fall back to the project group. */
export function botWorkTargetAllowed(
  ownerBinding: string | undefined,
  route: { id: string; binding: { kind: BotChannelKind } }
): boolean {
  return ownerBinding === undefined || (route.binding.kind === "dm" && route.id === ownerBinding)
}

/** Select at most one authorized destination. Never migrate an already displayed question. */
export function botAttentionTarget<T extends { id: string; binding: { kind: BotChannelKind } }>(
  targets: readonly T[],
  preferred: BotChannelKind,
  ownerBinding?: string
): T | undefined {
  const allowed = targets.filter(target => botWorkTargetAllowed(ownerBinding, target))
  return allowed.find(target => target.binding.kind === preferred) ?? allowed[0]
}
