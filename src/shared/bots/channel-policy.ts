import type { BotChannelMode } from "./im-channel"

export type BotChannelKind = "group" | "dm"

export function botChannelMode(kind: BotChannelKind, saved: unknown): BotChannelMode {
  // The owner DM follows its App conversation, regardless of a previously saved preference.
  if (kind === "dm") return "sync_conversation"
  if (saved == null) return "key_updates"
  if (saved === "sync_conversation" || saved === "key_updates" || saved === "conversation_only") return saved
  return "manual"
}

/** Applies only to optional publications. Direct answers retain their original grant. */
export function botChannelPolicy(mode?: BotChannelMode) {
  return {
    conversation: mode === "sync_conversation" || mode === "conversation_only",
    // A final report and its selected files share one publication policy.
    results: mode === "sync_conversation" || mode === "key_updates",
    progress: mode === "sync_conversation"
  }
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
