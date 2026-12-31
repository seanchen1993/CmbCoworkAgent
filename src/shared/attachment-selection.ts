import { z } from "zod"
import { parseSheetRange } from "./sheet-range"
import {
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "./file-attachment"

// Thread previews can display a later range than the per-message text budget.
// The main process additionally checks the actual captured preview length.
const maxPreviewOffset = 1024 * 1024

export const ON_DEMAND_LOCATION = "按需读取"
export const INLINE_DOCUMENT_LOCATION = "首轮按额度附上正文，后续可按需读取"
export const attachmentSelectionEntrySchema = z.enum([
  "ordinary", "project", "feature", "bot-private", "bot-group", "bot-new"
])

/** The displayed character offsets are UTF-16, and figure numbers are one-based. */
export const attachmentSelectionSchema = z.strictObject({
  entry: attachmentSelectionEntrySchema,
  inline: z.literal(true).optional(),
  text: z.union([
    z.enum(["auto", "all", "head", "tail", "none"]),
    z.strictObject({
      start: z.int().nonnegative(),
      end: z.int().positive().max(maxPreviewOffset)
    }).refine(range => range.start < range.end && range.end - range.start <= MAX_ATTACHMENT_TOTAL_CHARS),
    z.strictObject({
      kind: z.literal("search"),
      start: z.int().nonnegative(),
      end: z.int().positive()
    }).refine(range => range.start < range.end),
    z.strictObject({
      sheet: z.int().positive(),
      range: z.string().max(21).refine(value => !!parseSheetRange(value))
    })
  ]),
  figures: z.array(z.int().positive().max(MAX_CHAT_IMAGE_REFERENCES))
    .max(MAX_CHAT_IMAGE_REFERENCES)
    .refine(values => values.every((value, i) => !i || value > values[i - 1]))
}).refine(({ entry, text }) => !entry.startsWith("bot-") || typeof text !== "object" ||
  !("start" in text) || "kind" in text || text.end <= MAX_ATTACHMENT_TOTAL_CHARS)
  .refine(value => !value.inline || (value.text === "auto" && !value.figures.length))

export type AttachmentSelection = z.infer<typeof attachmentSelectionSchema>

export function usesDraftExcerpt(text: AttachmentSelection["text"]) {
  return text === "head" || text === "tail" ||
    (typeof text === "object" && ("sheet" in text || "kind" in text))
}

/** Only a complete parse can establish that no authored text follows the figures. */
export function automaticFigureCount(file: FileAttachment) {
  if (file.textSource?.firstAuthorOffset !== null || (file.truncated && file.draftImageOnly !== true))
    return 0
  return file.embeddedImageCount ?? file.embeddedImages?.length ?? 0
}

export const COORDINATOR_SELECTION_ERROR =
  "Agent Team 无法隔离以往的协作记录，暂不支持只发选段或选图。请切换到 Solo 或 Multi 模式，并移除消息开头的协调指令后重试。"

export function hasNarrowedAttachmentSelection(files: readonly Pick<FileAttachment, "selection">[]) {
  return files.some(({ selection }) =>
    selection && selection.text !== "auto" && selection.text !== "all")
}

export const botAttachmentSelectionsSchema = z.array(z.strictObject({
  inputId: z.string().regex(/^input-[a-f0-9-]{36}$/),
  selection: attachmentSelectionSchema
})).min(1).max(MAX_ATTACHMENT_PICKER_FILES)
  .refine(values => new Set(values.map(value => value.inputId)).size === values.length)

export type BotAttachmentSelections = z.infer<typeof botAttachmentSelectionsSchema>

export function botAttachmentSelections(files: readonly FileAttachment[]): {
  selections?: BotAttachmentSelections
} {
  const selections = files.flatMap(file => {
    if (!file.selection) return []
    if (!file.botInputId) throw new Error("附件选区缺少原始文件，请重新选择")
    return [{ inputId: file.botInputId, selection: file.selection }]
  })
  return selections.length ? { selections } : {}
}
