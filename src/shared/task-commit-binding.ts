import type { ConversationSubject } from "./conversation-subject"
import { isBtwThreadId } from "./btw-chat"
import { hasOrdinaryLocalConversationShape } from "./thread-search-scope"

export function isOrdinaryTaskCommitThread(
  threadId: string,
  metadata: Record<string, unknown>
): boolean {
  return (
    threadId !== "heartbeat" &&
    !threadId.startsWith("heartbeat-") &&
    !threadId.includes("__wf_") &&
    !isBtwThreadId(threadId) &&
    hasOrdinaryLocalConversationShape(metadata)
  )
}

export function isValidTaskCommitCard(card: string): boolean {
  return (
    card.length > 0 &&
    card.length <= 256 &&
    !/[\s#]/u.test(card) &&
    !Array.from(card).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
}

export interface TaskCommitBinding {
  version: string
  workspacePath: string
  /** An empty card requires the user to select a card for each commit. */
  cardNumber: string
  repositoryPaths: string[]
}

export interface TaskCommitBindingEditor {
  token: string
  cardNumber: string
  repositories: string[]
  selected: string[]
  active: boolean
  warning?: string
}

export interface TaskCommitBindingApi {
  onChanged(callback: (threadId: string) => void): () => void
  read(target: string | ConversationSubject): Promise<TaskCommitBinding | null>
  open(target: string | ConversationSubject): Promise<TaskCommitBindingEditor>
  close(token: string): Promise<void>
  choose(token: string): Promise<string[]>
  save(token: string, cardNumber: string, repositories: string[]): Promise<TaskCommitBinding>
  revoke(token: string): Promise<void>
}
