export type ConversationSubject = { kind: "thread" | "design"; id: string }

export function conversationSubjectKey(subject: ConversationSubject): string {
  return JSON.stringify([subject.kind, subject.id])
}

export function normalizeConversationSubject(
  target: string | ConversationSubject
): ConversationSubject {
  const subject = typeof target === "string" ? { kind: "thread" as const, id: target } : target
  if (
    !subject ||
    (subject.kind !== "thread" && subject.kind !== "design") ||
    typeof subject.id !== "string" ||
    !subject.id.trim()
  ) {
    throw new Error("无效的会话目标")
  }
  return subject
}
