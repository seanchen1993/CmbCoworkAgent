import { userAttachmentSpans } from "../../../shared/user-attachment-display"
import type { FileAttachment } from "../../../shared/file-attachment"

export type AttachmentWriteEntry = "ordinary" | "project" | "feature" | "bot-private" | "bot-group" | "bot-new"

/** Only new submissions consult this switch. Receipts, previews and queues keep their frozen version. */
export function attachmentV2WriteEnabled(entry: AttachmentWriteEntry): boolean {
  const disabled = globalThis.window?.api?.disabledAttachmentV2Writes?.split(",").map(name => name.trim()) ?? []
  return !disabled.includes("all") && !disabled.includes(entry)
}

/** Only negotiate new jobs. A restored draft must keep its original identity. */
export function fairTextEnabled(entry: AttachmentWriteEntry): boolean {
  return attachmentV2WriteEnabled(entry) && globalThis.window?.api?.disabledAttachmentD41 === false
}

export function botOnDemandEnabled(entry: "bot-private" | "bot-group" | "bot-new") {
  return !!(fairTextEnabled(entry) && globalThis.window?.api?.attachmentOnDemand &&
    window.api.file?.attachmentQa)
}

/** A shared Bot preview is not a frozen V1 message body. */
export function botPreviewFallbackError(files: readonly FileAttachment[]): string | undefined {
  if (files.some(file => file.fairText && file.botInputId))
    return "当前入口暂时无法核实附件正文，草稿已保留。请重新选择附件后再发送。"
  return undefined
}

export function legacyLiteralAttachmentError(text: string): string | undefined {
  if (!userAttachmentSpans(text).next().done)
    return "当前入口使用旧版附件格式，无法按原文发送含附件标记的正文。草稿已保留。"
  return undefined
}
