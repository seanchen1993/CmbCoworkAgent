export interface ConversationRounds {
  total: number
  ordinary: number
  project: number
  botChat: number
  unknown: number
  bot: number
  feature: number
  botFeature: number
}

/** Both the projected and the raw overview response use the same fixed-size buckets. */
export function readConversationRounds(raw: unknown): ConversationRounds | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const agg = raw as Record<string, { doc_count?: number } | undefined>
  const total = (raw as { doc_count?: number }).doc_count
  const ordinary = agg.ordinary?.doc_count
  const project = agg.project?.doc_count
  const botChat = agg.bot_chat?.doc_count
  const bot = agg.bot?.doc_count
  const feature = agg.feature?.doc_count
  const botFeature = agg.bot_feature?.doc_count
  const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0
  if (!isCount(total) || !isCount(ordinary) || !isCount(project) || !isCount(botChat) ||
      !isCount(bot) || !isCount(feature) || !isCount(botFeature)) return undefined
  const unknown = total - ordinary - project - botChat
  if (unknown < 0 || bot > total || feature > project || botFeature > Math.min(bot, feature)) return undefined
  return { total, ordinary, project, botChat, unknown, bot, feature, botFeature }
}
