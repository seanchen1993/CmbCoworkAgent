import { z } from "zod"
import { botAttachmentSelectionsSchema } from "../../../shared/attachment-selection"
import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "../../../shared/file-attachment"
import { pruneBotEditorLayouts } from "./bot-editor-layout"
import {
  FILE_JOB_DRAFT_PREFIX,
  botDraftContentSchema,
  loadBotDraftRecord,
  saveBotDraftRecord,
  pruneBotDraftRecords
} from "./bot-draft-storage"

const prefix = "cmb-bot-group-draft-v1:"
const identifier = z.string().min(1).max(128)
const savedDraft = botDraftContentSchema.extend({
  version: z.literal(1),
  targets: z.array(identifier).max(8).nullable(),
  replyTo: z
    .object({
      id: identifier,
      ordinal: z.number().int().positive(),
      authorBotId: identifier.nullable().default(null),
      text: z.string().max(1000)
    })
    .nullable()
    .default(null),
  mentions: z
    .array(
      z.object({
        start: z.number().int().min(0).max(30_000),
        end: z.number().int().min(1).max(30_000),
        botId: identifier.nullable(),
        label: z.string().min(1).max(200)
      })
    )
    .max(128)
    .default([]),
  revision: z.number().int().nonnegative(),
  request: z
    .object({
      id: identifier,
      text: z.string().max(30_000),
      targets: z.string().max(4096),
      literalAttachments: z.literal(true).optional(),
      attachmentSubmission: z.object({
        selections: botAttachmentSelectionsSchema.optional(),
        userText: z.string().max(30_000),
        parts: z.array(z.discriminatedUnion("type", [
          z.object({ type: z.literal("text"), text: z.string().max(30_000) }),
          z.object({ type: z.literal("attachment"), attachmentId: identifier })
        ])).max(2 * MAX_ATTACHMENT_PICKER_FILES + 1).optional(),
        allowTextOnly: z.boolean().optional(),
        recipients: z.array(z.object({ botId: identifier, scope: z.object({
          version: z.literal(1), mode: z.enum(["images", "text"]), modelId: z.string().min(1),
          capability: z.enum(["vision", "text", "undeclared", "catalog-unavailable"]),
          routeFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
          omittedImages: z.number().int().nonnegative(),
          textPlan: z.object({
            chars: z.number().int().min(0).max(MAX_ATTACHMENT_TOTAL_CHARS),
            digest: z.string().regex(/^[a-f0-9]{64}$/),
            partial: z.boolean()
          }).optional()
        }) })).max(8)
      }).optional(),
      inputImageIds: z.array(identifier).max(MAX_ATTACHMENT_PICKER_FILES).optional(),
      mentions: z.string().max(64_000).optional(),
      replyToId: identifier.optional(),
      revision: z.number().int().nonnegative()
    })
    .nullable()
})
export type SavedGroupDraft = Omit<z.input<typeof savedDraft>, "version">

/** Same per-conversation local storage strategy as the original pending-message queue.
 * Save only the edited group; never serialize every draft on each keystroke.
 * Attachments already point at retained originals in the group workspace.
 */
export function saveGroupDraft(key: string, draft: SavedGroupDraft): string | null {
  return saveBotDraftRecord(
    prefix + key,
    { ...draft, version: 1 as const },
    savedDraft,
    !draft.text &&
      !draft.attachments.length &&
      draft.targets === null &&
      !draft.request &&
      !draft.replyTo
  )
}

export function loadGroupDraft(key: string): { draft?: SavedGroupDraft; error?: string } {
  return loadBotDraftRecord(prefix + key, savedDraft)
}

export function pruneSavedGroupDrafts(hostId: string, groupIds: readonly string[]): void {
  pruneBotEditorLayouts(hostId, groupIds)
  pruneBotDraftRecords(prefix, hostId, groupIds)
  pruneBotDraftRecords(FILE_JOB_DRAFT_PREFIX + "bot-group:", hostId, groupIds)
}
