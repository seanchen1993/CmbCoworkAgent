import { normalizeConversationSubject, type ConversationSubject } from "../../shared/conversation-subject"
import { AsyncLocalStorage } from "node:async_hooks"

/** Provider-issued identity follows one execute invocation through the sandbox. */
interface CallBinding {
  version: string
  repositoryPaths: string[]
}
export const taskCommitCall = new AsyncLocalStorage<{
  threadId: string
  callId: string
  subject?: ConversationSubject
  binding?: CallBinding | null
}>()

export async function withTaskCommitCall<T>(
  threadId: string,
  callId: string,
  invoke: () => T | Promise<T>,
  subject: ConversationSubject = normalizeConversationSubject(threadId)
) {
  const { getDb } = await import("../db")
  let binding: CallBinding | null = null
  try {
    // Ordinary tasks pay one indexed existence probe, without hydrating thread metadata.
    if (
      getDb().exec("SELECT 1 FROM task_commit_bindings WHERE subject_kind=? AND thread_id=? AND card IS NOT NULL", [
        subject.kind, subject.id
      ])[0]?.values.length
    ) {
      const current = await (
        await import("../services/task-commit-binding")
      ).readTaskCommitBinding(subject)
      if (current) binding = { version: current.version, repositoryPaths: current.repositoryPaths }
    }
  } catch {
    // Missing or unreadable authorization disables capture for this invocation.
  }
  return taskCommitCall.run({ threadId, callId, binding, subject }, invoke)
}
