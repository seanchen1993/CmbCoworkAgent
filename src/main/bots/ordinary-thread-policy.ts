import { resolveAgentModeFromMetadata } from "../../shared/agent-mode-metadata"
import { hasOrdinaryLocalConversationShape } from "../../shared/thread-search-scope"

export { hasOrdinaryLocalConversationShape as hasOrdinaryBotConversationShape }

/** Admission for new Bot operations; reading does not require a live directory. */
export function isOrdinaryBotConversation(metadata: Record<string, unknown>): boolean {
  return resolveAgentModeFromMetadata(metadata) === "normal" && hasOrdinaryLocalConversationShape(metadata)
}
