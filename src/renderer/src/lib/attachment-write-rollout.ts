import { userAttachmentSpans } from "../../../shared/user-attachment-display"

export type AttachmentWriteEntry = "ordinary" | "project" | "feature" | "bot-private" | "bot-group" | "bot-new"

/** Only new submissions consult this switch. Receipts, previews and queues keep their frozen version. */
export function attachmentV2WriteEnabled(entry: AttachmentWriteEntry): boolean {
  const disabled = globalThis.window?.api?.disabledAttachmentV2Writes?.split(",").map(name => name.trim()) ?? []
  return !disabled.includes("all") && !disabled.includes(entry)
}

export function legacyLiteralAttachmentError(text: string): string | undefined {
  if (!userAttachmentSpans(text).next().done)
    return "当前入口使用旧版附件格式，无法按原文发送含附件标记的正文。草稿已保留。"
  return undefined
}
