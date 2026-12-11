import { BotAttachmentHistoryUnavailableError } from "../agent/agent-run-service"
import { getDb } from "../db"
import { getChatImageHistoryProjections, getUnconfirmedDesktopAttachmentMessageIds } from "../chat-images"
import type { ThreadIncarnationRow } from "../services/thread-incarnation"
import { readForkInputProjections } from "./fork-input-projection"
import { botHistoryInputProjection } from "./history-input-projection"

export type ProviderInputProjection = (ids: readonly string[], knownBotAttachments?: readonly string[],
  ambiguousLegacyInputs?: readonly string[]) =>
  ReadonlyMap<string, string | null>

/** A temporarily unavailable Bot control database cannot authorize its recorded attachment messages. */
export function providerInputProjection(threadId: string, row?: ThreadIncarnationRow | null,
  current?: { botId: string; workId?: string }, currentInputs?: ProviderInputProjection): ProviderInputProjection {
  return resolveProviderInputs(threadId, row, false, current, currentInputs)
}

export function forkProviderInputProjection(threadId: string, row: ThreadIncarnationRow): ProviderInputProjection {
  return resolveProviderInputs(threadId, row, true)
}

function resolveProviderInputs(threadId: string, row: ThreadIncarnationRow | null | undefined,
  forFork: boolean, current?: { botId: string; workId?: string }, currentInputs?: ProviderInputProjection): ProviderInputProjection {
  return (ids, knownBotAttachments = [], ambiguousLegacyInputs = []) => {
    if (!ids.length) return new Map()
    try {
      const lookup = (row && botHistoryInputProjection(threadId, row, current)) || currentInputs
      if (lookup) return lookup(ids)
    } catch {
      // Retry discovery on the next request; the native message DB can still prove omissions.
    }
    const decisions = readForkInputProjections(threadId, ids)
    const known = new Set(knownBotAttachments)
    for (const [id, receipt] of getChatImageHistoryProjections(threadId, ids))
      if (receipt === null) decisions.set(id, null)
      else if (receipt.source === "bot") known.add(id)
    // A live request can omit a known attachment until its delivery is verified. A fork
    // would make that transient omission permanent. XML alone cannot even prove attachment identity.
    for (const id of [...ambiguousLegacyInputs, ...(forFork ? known : [])])
      if (!decisions.has(id)) throw new BotAttachmentHistoryUnavailableError()
    for (const id of known) if (!decisions.has(id)) decisions.set(id, null)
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
