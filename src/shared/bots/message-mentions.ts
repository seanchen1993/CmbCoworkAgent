import { BotError, type BotDefinition, type BotGroup, type BotMessageMention } from "./contracts"
import type { BotGroupTarget } from "./im-channel"
import { parseBotInputFileIds } from "./input-files"

/** The private @ picker and bot_list_groups must expose the same App memberships. */
export function privateAppGroupTargets(
  bot: Pick<BotDefinition, "id" | "hostId">,
  groups: readonly BotGroup[],
  bots: readonly BotDefinition[]
): BotGroupTarget[] {
  const allowed = groups.filter(group =>
    !group.deleting && group.hostId === bot.hostId && group.memberIds.includes(bot.id))
  if (!allowed.length) return []
  const names = new Map(bots
    .filter(peer => peer.hostId === bot.hostId && !peer.archived && !peer.deleting)
    .map(peer => [peer.id, peer.name]))
  return allowed.map(group => ({
    id: group.id,
    source: "app",
    name: group.name,
    description: group.memberIds.map(id => names.get(id)).filter(Boolean).join("、"),
    available: true
  }))
}

/** Validate selected identities against exact text, never infer identity from an @name. */
export function parseBotMessageMentions(
  message: string,
  input: unknown,
  leading = 0
): BotMessageMention[] {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > 128)
    throw new BotError("INVALID_INPUT", "Bot 提及格式无效")
  let previousEnd = 0
  return input.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new BotError("INVALID_INPUT", "Bot 提及格式无效")
    const item = value as Record<string, unknown>
    const start = Number(item.start) - leading,
      end = Number(item.end) - leading
    const group = item.kind === "group"
    const id = group ? item.groupId : item.botId
    if (item.groupSource !== undefined && (!group || !["app", "zhaohu"].includes(String(item.groupSource))))
      throw new BotError("INVALID_INPUT", "群聊来源无效")
    if (
      !Number.isSafeInteger(item.start) ||
      !Number.isSafeInteger(item.end) ||
      start < previousEnd ||
      end <= start ||
      end > message.length ||
      typeof id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
      (group ? "botId" in item : item.kind !== undefined || "groupId" in item) ||
      typeof item.label !== "string" ||
      !item.label ||
      item.label.length > 200 ||
      item.label !== item.label.trim() ||
      item.label.includes("\0") ||
      message.slice(start, end) !== `@${item.label}`
    )
      throw new BotError("INVALID_INPUT", "Bot 提及与原消息不一致，请重新选择")
    previousEnd = end
    return group
      ? { start, end, kind: "group", groupId: id, ...(item.groupSource === undefined ? {} : { groupSource: item.groupSource as "app" | "zhaohu" }), label: item.label }
      : { start, end, botId: id, label: item.label }
  })
}

/** Old sends retain their exact digest bytes. New sends bind both text and selected identities. */
export function canonicalBotMessageInput(
  message: string,
  mentions?: readonly BotMessageMention[],
  inputFileIds?: readonly string[],
  explicitSkill?: import("./skill-selection").BotSkillSelection,
  submission?: import("./contracts").BotAttachmentSubmission,
  reference?: import("./work-reference").BotWorkReference
): string {
  const selected = parseBotMessageMentions(message, mentions)
  const files = parseBotInputFileIds(inputFileIds)
  if (submission) return "\0bot-delivery-v1:" + JSON.stringify([
    canonicalBotMessageInput(message, mentions, inputFileIds, explicitSkill, undefined, reference),
      submission.userText, !!submission.allowTextOnly,
      ...(submission.parts ? [["parts-v2", submission.parts]] : []),
      // A live card appends inline last, whereas IPC parsing puts it after entry.
      // Give both receipt writers the same order without changing legacy digests.
      ...(submission.selections ? [["selections", submission.selections.map(item => {
        const { entry, text, figures, inline } = item.selection
        return inline ? { inputId: item.inputId, selection: { entry, inline, text, figures } } : item
      })]] : []),
    [...submission.recipients].sort((a, b) => a.botId.localeCompare(b.botId)).map(({ botId, scope }) =>
      [botId, scope.version, scope.mode, scope.modelId, scope.capability, scope.omittedImages,
        ...(scope.routeFingerprint ? [scope.routeFingerprint] : []),
        ...(scope.textPlan ? [scope.textPlan.chars, scope.textPlan.digest, scope.textPlan.partial] : [])]),
    ...(submission.excerpts?.length ? [submission.excerpts.map(e =>
      [e.position, e.filename, e.mimeType, e.size, e.truncated, e.content, !!e.literalXml])] : [])
  ])
  // A rename must not break reconciliation. Another quoted task is a different request.
  if (reference) return "\0bot-reference-v1:" + JSON.stringify([
    message, selected, files, explicitSkill?.name, explicitSkill?.path, reference.workId,
    reference.threadId, reference.parentThreadId, reference.group?.id, reference.group?.version
  ])
  if (explicitSkill) return "\0bot-skill-v1:" + JSON.stringify([message, selected, files, explicitSkill.name, explicitSkill.path])
  // NUL is forbidden in a real message, so literal JSON prose cannot alias a
  // structured attachment request. Preserve the pre-existing no-file bytes.
  if (files.length) return "\0bot-input-v1:" + JSON.stringify([message, selected, files])
  return selected.length ? JSON.stringify([message, selected]) : message
}
