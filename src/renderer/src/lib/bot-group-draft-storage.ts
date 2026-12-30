import { MAX_GROUP_MENTIONS, isMemberRef } from "../../../shared/bots/im-mentions"
import { botWorkReferenceSchema, type BotWorkReference } from "../../../shared/bots/work-reference"
import { isBotImMessageReply, type BotImMessageReply } from "../../../shared/bots/message-reply"
import { z } from "zod"
import { botAttachmentSelectionsSchema } from "../../../shared/attachment-selection"
import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "../../../shared/file-attachment"
import { pruneBotEditorLayouts } from "./bot-editor-layout"
import {
  FILE_JOB_DRAFT_PREFIX,
  botDraftContentSchema,
  BOT_GROUP_DRAFT_PREFIX as prefix,
  loadBotDraftRecord,
  saveBotDraftRecord,
  switchReferencedDraft,
  pruneBotDraftRecords
} from "./bot-draft-storage"

const identifier = z.string().min(1).max(128)
const imReply = z.custom<BotImMessageReply>(isBotImMessageReply).optional()
const memberRef = z.custom<string>(isMemberRef)
const imMembers = z.object({
  bindingId: z.string().min(1),
  bindingVersion: z.number().int().positive().optional(),
  members: z.array(z.object({
    memberRef, name: z.string().min(1).max(256), nickname: z.string().max(256).optional(),
    role: z.enum(["owner", "admin", "member"])
  })).min(1).max(MAX_GROUP_MENTIONS)
})
export type ImMentionSelection = z.infer<typeof imMembers>

const savedDraft = botDraftContentSchema.extend({
  version: z.union([z.literal(1), z.literal(2)]),
  workReference: botWorkReferenceSchema.optional(),
  imReply,
  imMembers: imMembers.optional(),
  projectPostVersion: z.number().int().positive().optional(),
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
      inputFileIds: z.array(identifier).max(3).optional(),
      workReference: botWorkReferenceSchema.optional(),
      imReply,
      referenceInParent: z.literal(true).optional(),
      mentionMemberRefs: z.array(memberRef).min(1).max(MAX_GROUP_MENTIONS).optional(),
      imIntent: z.enum(["app", "sync", "group"]).optional(),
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

// Older clients must not restore a mention draft as an ordinary unaddressed post.
function draftVersion(draft: SavedGroupDraft): 1 | 2 {
  return draft.imMembers || draft.request?.mentionMemberRefs?.length ? 2 : 1
}

export function switchGroupReference(key: string, current: SavedGroupDraft, target: BotWorkReference) {
  const revision = current.revision
  const active = { ...current, version: draftVersion(current), request: null }
  const empty = { version: 1 as const, text: "", attachments: [], mentions: [], replyTo: null, targets: null, request: null, revision }
  return switchReferencedDraft<z.input<typeof savedDraft>>(prefix + key, savedDraft, active, empty,
    Boolean(current.text || current.attachments.length || current.replyTo || current.imReply || current.imMembers), target)
}

/** Same per-conversation local storage strategy as the original pending-message queue.
 * Save only the edited group; never serialize every draft on each keystroke.
 * Attachments already point at retained originals in the group workspace.
 */
export function saveGroupDraft(key: string, draft: SavedGroupDraft): string | null {
  return saveBotDraftRecord<z.input<typeof savedDraft>>(
    prefix + key,
    // An unsent one-off choice stays in memory. A pending group send must
    // restore its binding even after edits invalidate the retry identity.
    { ...draft, version: draftVersion(draft),
      projectPostVersion: draft.request?.imIntent === "group" ? draft.projectPostVersion : undefined },
    savedDraft,
    !draft.text &&
      !draft.attachments.length &&
      draft.targets === null &&
      !draft.request &&
      !draft.workReference && !draft.replyTo && !draft.imReply && !draft.imMembers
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
