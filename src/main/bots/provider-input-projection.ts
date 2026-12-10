import { getDb } from "../db"
import { getChatImageHistoryProjections, getUnconfirmedDesktopAttachmentMessageIds } from "../chat-images"
import type { ThreadIncarnationRow } from "../services/thread-incarnation"
import { readForkInputProjections } from "./fork-input-projection"
import { botHistoryInputProjection } from "./history-input-projection"

export type ProviderInputProjection = (ids: readonly string[], knownBotAttachments?: readonly string[]) =>
  ReadonlyMap<string, string | null>

/** A temporarily unavailable Bot control database cannot authorize its recorded attachment messages. */
export function providerInputProjection(threadId: string, row?: ThreadIncarnationRow | null,
  current?: { botId: string; workId?: string }, currentInputs?: ProviderInputProjection): ProviderInputProjection {
  let lookup: ((ids: readonly string[]) => ReadonlyMap<string, string | null>) | undefined
  return (ids, knownBotAttachments = []) => {
    if (!ids.length) return new Map()
    try {
      lookup ??= (row && botHistoryInputProjection(threadId, row, current)) || currentInputs
      if (lookup) return lookup(ids)
    } catch {
      // Retry discovery on the next request; the native message DB can still prove omissions.
      lookup = undefined
    }
    const decisions = readForkInputProjections(threadId, ids)
    for (const [id, receipt] of getChatImageHistoryProjections(threadId, ids))
      if (receipt === null || receipt.source === "bot") decisions.set(id, null)
    for (const id of knownBotAttachments) decisions.set(id, null)
    return decisions
  }
}

/** Bot tools reading a previous turn have no active delivery exemption, including quotes and search. */
export function deliveredHistoryInputs(threadId: string, ids: readonly string[],
  botInputs: (ids: readonly string[]) => ReadonlyMap<string, string | null>): ReadonlyMap<string, string | null> {
  if (!ids.length) return new Map()
  const aliases = getDb().exec(`SELECT message_id, provider_source_id FROM thread_messages
    WHERE thread_id=? AND role='user' AND message_id IN (SELECT value FROM json_each(?))
    AND provider_source_id IS NOT NULL`, [threadId, JSON.stringify(ids)])[0]?.values ?? []
  const keys = [...new Set([...ids, ...aliases.map(([, source]) => String(source))])]
  const decisions = new Map(botInputs(keys))
  for (const id of getUnconfirmedDesktopAttachmentMessageIds(threadId, keys)) decisions.set(id, null)
  for (const [id, source] of aliases) {
    if (decisions.get(String(source)) === null) decisions.set(String(id), null)
  }
  return decisions
}
