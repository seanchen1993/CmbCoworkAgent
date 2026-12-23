import { z } from "zod"
import { attachmentSelectionEntrySchema, attachmentSelectionSchema } from "../../../shared/attachment-selection"
import {
  isWordDrawingOrder,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "../../../shared/file-attachment"
import { BOT_INPUT_FILE_ID_PATTERN } from "../../../shared/bots/input-files"

export const BOT_CONVERSATION_DRAFT_PREFIX = "cmb-bot-conversation-draft-v1:"
export const ORDINARY_IMAGE_DRAFT_PREFIX = "cmb-ordinary-image-draft-v1:"
export const FILE_JOB_DRAFT_PREFIX = "attachment-jobs:v1:"

export function clearOrdinaryImageDrafts(threadId: string): void {
  const storage = globalThis.localStorage
  if (!storage) return
  const prefix = ORDINARY_IMAGE_DRAFT_PREFIX + JSON.stringify([threadId]).slice(0, -1) + ","
  for (let i = storage.length - 1; i >= 0; i--) {
    const key = storage.key(i)
    if (key?.startsWith(prefix)) storage.removeItem(key)
    if (key?.startsWith(FILE_JOB_DRAFT_PREFIX + "[")) {
      try {
        const identity = JSON.parse(key.slice(FILE_JOB_DRAFT_PREFIX.length))
        if (identity[1] === threadId) storage.removeItem(key)
      } catch { /* Other draft identities have separate cleanup paths. */ }
    }
  }
}

export function botConversationDraftKey(hostId: string, botId: string, workId?: string): string {
  return BOT_CONVERSATION_DRAFT_PREFIX + JSON.stringify(workId ? [hostId, botId, workId] : [hostId, botId])
}

export function botThreadDraftKey(threadId: string): string {
  return `${BOT_CONVERSATION_DRAFT_PREFIX}thread:${threadId}`
}

export const draftImageRef = z.object({
  id: z.string().uuid(), filename: z.string().min(1).max(512),
  width: z.number().int().positive().max(8192), height: z.number().int().positive().max(8192),
  draftWorkspace: z.string().max(32_768)
})

export const botDraftContentSchema = z.object({
  text: z.string().max(200_000),
  attachments: z
    .array(
      z.object({
        filename: z.string().max(512),
        attachmentId: z.string().uuid().optional(),
        figureAnchors: z.array(z.object({ index: z.number().int().nonnegative(), start: z.number().int().nonnegative(),
          end: z.number().int().nonnegative() })).max(MAX_CHAT_IMAGE_REFERENCES).optional(),
        embeddedImageSources: z.array(z.number().int().nonnegative()).max(MAX_CHAT_IMAGE_REFERENCES).optional(),
        wordDrawingOrder: z.custom<NonNullable<FileAttachment["wordDrawingOrder"]>>(isWordDrawingOrder).optional(),
        draftJobId: z.string().uuid().optional(),
        draftJobAttempt: z.number().int().positive().optional(),
        draftWorkspaceJob: z.string().max(32_768).optional(),
        draftJobWorkspace: z.string().max(32_768).optional(),
        previewImageBytes: z.array(z.number().int().nonnegative().nullable()).max(MAX_CHAT_IMAGE_REFERENCES).optional(),
        filePath: z.string().max(4096),
        // Retain the parsed excerpt, never the original file bytes.
        content: z.string().max(MAX_ATTACHMENT_TOTAL_CHARS),
        mimeType: z.string().max(256),
        size: z.number().int().nonnegative(),
        truncated: z.boolean(),
        fairText: z.literal(true).optional(),
        draftImageOnly: z.literal(true).optional(),
        selectionEntry: attachmentSelectionEntrySchema.optional(),
        selection: attachmentSelectionSchema.optional(),
        fileInfoOnly: z.literal(true).optional(),
        textSource: z.object({ firstAuthorOffset: z.number().int().nonnegative().nullable() }).optional(),
        embeddedImageCount: z.number().int().min(1).max(MAX_CHAT_IMAGE_REFERENCES).optional(),
        visualNotice: z.string().max(1024).optional(),
        // Save the descriptor for display, never the live reader proof.
        deferredDocument: z.literal(true).optional(),
        botDocumentVersion: z.union([z.literal(1), z.literal(2)]).optional(),
        botInputId: z.string().regex(BOT_INPUT_FILE_ID_PATTERN).optional(),
        originalUnavailable: z.literal(true).optional()
      // The Host retains originals for all private group inputs under their stable IDs.
      }).refine(file => Boolean(file.filePath || file.botInputId || (file.fileInfoOnly && !file.content &&
        file.mimeType === "application/octet-stream" && file.textSource?.firstAuthorOffset === null)))
        .refine(file => !file.wordDrawingOrder ||
          file.wordDrawingOrder.filter(reason => reason === null).length === (file.embeddedImageCount ?? 0))
    )
    .max(MAX_ATTACHMENT_PICKER_FILES)
})

const MAX_DRAFT_RECORD_CHARS = 1_000_000

/** Per-conversation records only; no transcript, checkpoints or file bytes. */
export function saveBotDraftRecord<T>(
  key: string,
  record: T,
  schema: z.ZodType<T>,
  empty: boolean
): string | null {
  try {
    const storage = globalThis.localStorage
    if (!storage) return null
    const value = schema.parse(record)
    if (empty) storage.removeItem(key)
    else {
      const serialized = JSON.stringify(value)
      if (serialized.length > MAX_DRAFT_RECORD_CHARS)
        return "草稿过大，暂未保存到本机。请保留当前窗口，缩短内容后重试。"
      storage.setItem(key, serialized)
    }
    return null
  } catch {
    return "草稿暂未保存到本机，请保留当前窗口并重试。"
  }
}

export function loadBotDraftRecord<T>(
  key: string,
  schema: z.ZodType<T>
): {
  draft?: T
  error?: string
} {
  try {
    const value = globalThis.localStorage?.getItem(key)
    if (!value) return {}
    if (value.length > MAX_DRAFT_RECORD_CHARS) throw new Error("Oversized draft")
    return { draft: schema.parse(JSON.parse(value)) }
  } catch {
    return { error: "未能恢复这份草稿，本机记录仍保留；请先检查后再继续编辑。" }
  }
}

export function pruneBotDraftRecords(prefix: string, hostId: string, ids: readonly string[]): void {
  const storage = globalThis.localStorage
  if (!storage) return
  const hostPrefix = prefix + JSON.stringify([hostId]).slice(0, -1) + ","
  const keep = new Set(ids.map((id) => prefix + JSON.stringify([hostId, id])))
  const removed: string[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key?.startsWith(hostPrefix) && !keep.has(key)) {
      let ownsWork = false
      try {
        const identity = JSON.parse(key.slice(prefix.length))
        ownsWork =
          Array.isArray(identity) &&
          identity.length === 3 &&
          identity[0] === hostId &&
          ids.includes(identity[1]) &&
          typeof identity[2] === "string"
      } catch {
        /* Malformed records remain eligible for cleanup. */
      }
      if (!ownsWork) removed.push(key)
    }
  }
  for (const key of removed) storage.removeItem(key)
}
