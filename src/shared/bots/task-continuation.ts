/** Host-only transcript namespace. This is a display/source lookup, never authorization. */
export function botContinuationTaskId(messageId: string): string | undefined {
  return /^bot-continuation:([A-Za-z0-9_-]{1,128}):[a-f0-9]{64}$/.exec(messageId)?.[1]
}

/** A pre-publication review can run on the task thread while its receipt
 * belongs to the parent. Match both the host ID and envelope before hydration. */
export function isBotWorkReviewInput(messageId: string, content: unknown): boolean {
  if (!/^work-result-review-[a-f0-9-]{36}-[1-9]\d*$/.test(messageId)) return false
  const text = Array.isArray(content) ? content.find(part => part?.type === "text")?.text : content
  return typeof text === "string" && text.startsWith('{"kind":"host_work_result",')
}

/** Canonical Host receipt ID; renderer request IDs cannot contain colons. */
export function isBotCommandNotificationMessageId(messageId: string): boolean {
  return /^notification:[A-Za-z0-9_-]{1,256}:command:[A-Za-z0-9_-]{1,128}$/.test(messageId)
}

/** Human reaction feedback is internal context, including before origin hydration. */
export function isBotReactionNotificationMessageId(messageId: string): boolean {
  return /^notification:[A-Za-z0-9_-]{1,256}:reaction:[a-f0-9-]{36}$/.test(messageId)
}
