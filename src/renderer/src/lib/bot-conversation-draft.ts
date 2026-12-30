import { botWorkReferenceSchema, type BotWorkReference } from "../../../shared/bots/work-reference"
import { z } from "zod"
import { attachmentSelectionSchema } from "../../../shared/attachment-selection"
import { LOCAL_BOT_HOST_ID, type BotMessageMention } from "../../../shared/bots/contracts"
import type { BotWorkConversationResolution } from "../../../shared/bots/conversation"
import type { BotOrdinaryThreadRef } from "../../../shared/bots/thread-history"
import { parseBotMessageMentions } from "../../../shared/bots/message-mentions"
import { isBotMessageReply } from "../../../shared/bots/message-reply"
import { attachmentImages, type FileAttachment, MAX_ATTACHMENT_PICKER_FILES, MAX_CHAT_IMAGE_REFERENCES } from "../../../shared/file-attachment"
import type { ThreadActions, useThreadContext } from "./thread-context"
import type { FileJobScope } from "../../../shared/file-jobs"
import { hasPendingComposerFileJobs, THREAD_ATTACHMENT_SURFACES } from "./composer-file-jobs"
import { isThreadRetired } from "./store"
import type { Thread } from "../types"
import { normalizeGitWorkspacePathKey } from "../../../shared/workspace-path"
import { threadIncarnationKey } from "../../../shared/thread-incarnation"
import { ownsParkedImageComposer } from "./image-outbox"
import { inlineDisplay, migrateInlineDisplay } from "./inline-composer"
import { botLayoutFromInline, inlineFromBotLayout } from "./inline-bot-transfer"
import { loadBotEditorLayout, saveBotEditorLayout } from "./bot-editor-layout"
import {
  BOT_CONVERSATION_DRAFT_PREFIX,
  ORDINARY_IMAGE_DRAFT_PREFIX,
  botConversationDraftKey,
  projectBotDraftId,
  botThreadDraftKey,
  botDraftContentSchema,
  draftImageRef,
  loadBotDraftRecord,
  saveBotDraftRecord,
  switchReferencedDraft,
  pruneBotDraftRecords
} from "./bot-draft-storage"

type DraftContext = Pick<
  ReturnType<typeof useThreadContext>,
  "initializeThread" | "getThreadState" | "getThreadActions" | "subscribeToThreadState"
>
const inlineSchema = z.object({
  version: z.literal(2), start: z.number().int().nonnegative(), end: z.number().int().nonnegative(),
  parts: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text: z.string().max(200_000) }),
    z.object({ type: z.literal("paste"), text: z.string().max(200_000) }),
    z.object({ type: z.literal("attachment"), attachmentId: z.string().uuid() })
  ]))
})
const draftFields = botDraftContentSchema.extend({
  workReference: botWorkReferenceSchema.optional(),
  inline: inlineSchema.optional(),
  version: z.union([z.literal(1), z.literal(2)]),
  mentions: z.array(z.custom<BotMessageMention>()).optional(),
  skill: z.object({
    name: z.string().min(1).max(160),
    path: z.string().min(1).max(4096)
  }).optional(),
  builtinBrowser: z.boolean().optional(),
  workspaceFiles: z.array(z.object({
    id: z.string().min(1).max(4096),
    displayPath: z.string().min(1).max(4096),
    workspaceFilePath: z.string().min(1).max(4096),
    absolutePath: z.string().min(1).max(4096),
    workspaceKey: z.string().min(1).max(4096),
    filename: z.string().min(1).max(512),
    size: z.number().int().nonnegative().optional(),
    contentChars: z.number().int().nonnegative().optional()
  })).max(MAX_ATTACHMENT_PICKER_FILES).optional(),
  replyTo: z
    .custom<import("../../../shared/bots/contracts").BotMessageReply>(isBotMessageReply)
    .nullable()
    .optional()
})
const schema = draftFields.superRefine((draft, ctx) => {
  if (draft.version !== 2) return
  try { parseBotMessageMentions(draft.text, draft.mentions) }
  catch { ctx.addIssue({ code: z.ZodIssueCode.custom, message: "提及草稿无效" }) }
})
const threadSchema = z.object({
  incarnation: z.object({ token: z.string().min(1).nullable(), legacyCreatedAt: z.number().int() }),
  // A detached draft with local file ownership must go through preserveLinkComposerDraft.
  ordinaryWorkspace: z.never().optional(),
  draft: schema
})

const ordinaryFile = z.object({
  attachmentId: z.string().uuid().optional(),
  draftJobId: z.string().uuid().optional(), draftJobAttempt: z.number().int().positive().optional(),
  draftWorkspaceJob: z.string().max(32_768).optional(),
  draftJobWorkspace: z.string().max(32_768).optional(),
  filename: z.string().min(1).max(512), filePath: z.literal(""), content: z.literal(""),
  size: z.number().int().nonnegative(), truncated: z.literal(false)
})
const ordinaryImageFile = ordinaryFile.extend({
  image: draftImageRef,
  previewImageBytes: z.array(z.number().int().nonnegative().nullable()).max(1).optional(),
  mimeType: z.literal("image/webp")
})
// The main process seals this opaque digest with the card. It cannot replace a live ticket.
const previewOrigin = z.string().regex(/^[a-f0-9]{64}$/).optional()
// A cold draft may restore the card, never its in-memory preview ticket or snapshot.
const deferredEntry = z.enum(["ordinary", "project", "feature"])
const deferredFile = ordinaryFile.extend({
  attachmentId: z.string().uuid(),
  deferredDocument: z.literal(true),
  previewOrigin,
  draftTextToken: z.string().uuid(),
  sourceSeal: z.string().regex(/^[a-f0-9]{64}$/),
  mimeType: z.string().max(256),
  fairText: z.literal(true),
  textSource: z.object({ firstAuthorOffset: z.null() }),
  selectionEntry: deferredEntry,
  selection: attachmentSelectionSchema
}).refine(({ selection, selectionEntry }) =>
  selection.entry === selectionEntry && !selection.inline)
const ordinaryImageDraft = schema.safeExtend({
  attachments: z.array(z.union([ordinaryImageFile, deferredFile, botDraftContentSchema.shape.attachments.element
    .safeExtend({ previewOrigin, sourceSeal: z.string().max(256).optional(), draftTextToken: z.string().uuid().optional(),
      embeddedImages: z.array(draftImageRef).max(MAX_CHAT_IMAGE_REFERENCES).optional() })]))
    .max(MAX_ATTACHMENT_PICKER_FILES)
})
const detachedThreadSchema = threadSchema.extend({
  ordinaryWorkspace: z.string().max(32_768).optional(),
  draft: ordinaryImageDraft
})

function inDraftWorkspace(file: FileAttachment, root: string) {
  const origin = (file as FileAttachment & { draftJobWorkspace?: string }).draftJobWorkspace
  return (!origin || normalizeGitWorkspacePathKey(origin) === root) &&
    attachmentImages(file).every(image => image.draftWorkspace === root)
}

// ThreadActions survives a tab remount but is retired with its thread. Keep unsaved
// edits (including ordinary text, which is not persisted) only for that lifetime.
type OrdinaryDraftScope = {
  key: string
  parked?: boolean
  unsaved: Map<string, ReturnType<typeof composerDraft>["draft"]>
}
const ordinaryScopes = new WeakMap<ThreadActions, OrdinaryDraftScope>()

function switchOrdinaryWorkspace(scope: OrdinaryDraftScope, next: string, actions: ThreadActions) {
  const previous = scope.key
  scope.key = next
  const resident = scope.unsaved.get(previous)
  // A free-standing prompt follows the picker, unless it would hide an existing draft.
  if (resident && !resident.inline && !resident.attachments.length && !resident.workspaceFiles &&
      !scope.unsaved.has(next)) {
    const destination = loadBotDraftRecord(next, ordinaryImageDraft)
    if (!destination.error && !destination.draft) {
      scope.unsaved.delete(previous)
      return
    }
  }
  clearOrdinaryComposer(actions)
}

function clearOrdinaryComposer(actions: ThreadActions) {
  actions.setDraftInput("", undefined, [])
  actions.setDraftMentionedWorkspaceFiles([])
  actions.setDraftSkill(null)
  actions.setDraftBuiltinBrowser(false)
  actions.setDraftBotReplyTo(null)
}

/** Restore the file composer for this incarnation and workspace, including unready jobs. */
export function bindOrdinaryImageDraft(context: DraftContext,
  row: Pick<Thread, "thread_id" | "created_at" | "metadata">, workspace: string | null,
  onError: (error: string | null) => void,
  jobs?: { hasUnresolved(): boolean; subscribe(listener: () => void): () => void },
  inline?: import("./inline-composer-session").InlineComposerSession): () => void {
  const id = row.thread_id
  const root = normalizeGitWorkspacePathKey(workspace ?? "")
  const incarnation = threadIncarnationKey(threadDraftIncarnation(row))
  const keyFor = (path: string) => ORDINARY_IMAGE_DRAFT_PREFIX + JSON.stringify([id, incarnation, path])
  const key = keyFor(root)
  const actions = context.getThreadActions(id)
  const scope: OrdinaryDraftScope = ordinaryScopes.get(actions) ?? { key, unsaved: new Map() }
  ordinaryScopes.set(actions, scope)
  scope.parked = false
  let saved = false
  const state = context.getThreadState(id)
  // The previous tab may have unmounted before the workspace changed. The new
  // inline session may already have adopted its anchors in a layout effect.
  if (scope.key !== key) {
    inline?.clear()
    switchOrdinaryWorkspace(scope, key, actions)
  } else if (state.draftAttachments.some(file => !inDraftWorkspace(file, root))) {
    inline?.clear()
    clearOrdinaryComposer(actions)
  }
  const restore = () => {
    const unsaved = scope.unsaved.get(key)
    const record = unsaved ? { draft: unsaved } : loadBotDraftRecord(key, ordinaryImageDraft)
    let loaded = false
    const error = restoreDraft(context, id, () => {
      saved = Boolean(record.draft)
      loaded = saved
      return record
    })
    const restored = context.getThreadState(id)
    if (restored.draftInline && inlineDisplay(restored.draftInline.parts) === restored.draftInput) {
      // Caret-only changes live in the session, not ThreadState. Equal visible
      // text alone cannot prove that an old layout belongs to this composer.
      const stored = record.draft?.inline
      const sameParts = !loaded && stored && record.draft?.text === restored.draftInput &&
        JSON.stringify(stored.parts) === JSON.stringify(restored.draftInline.parts)
      inline?.restore(sameParts ? stored : restored.draftInline)
    }
    // Older outbox receipts include the numbered display text in their source.
    const parked = (draftInput: string) => ownsParkedImageComposer({ ...restored, draftInput },
      restored.queuedMessages ?? [], workspace, incarnation, inline?.semanticParts(restored.draftInput))
    if (!error && loaded && !jobs?.hasUnresolved() && (parked(restored.draftInput) ||
        (record.draft && record.draft.text !== restored.draftInput && parked(record.draft.text)))) {
      inline?.clear()
      clearOrdinaryComposer(actions)
    }
    return error
  }
  let pending = jobs?.hasUnresolved() ?? false
  const save = () => {
    if (scope.parked || isThreadRetired(id) ||
        normalizeGitWorkspacePathKey(context.getThreadState(id).workspacePath ?? "") !== root)
      return null
    const { draft, empty } = composerDraft(context, id)
    const orderedDraft = inline?.semanticParts(draft.text) ? inline.current(draft.text) : draft.inline
    const hasStagedFiles = Boolean(orderedDraft || draft.workspaceFiles) || pending || draft.attachments.some(file =>
      ("draftJobId" in file && Boolean(file.draftJobId)) || attachmentImages(file).some(image => image.draftWorkspace === root))
    const next = { ...draft, inline: orderedDraft }
    const error = !hasStagedFiles && !saved ? null : saveBotDraftRecord<unknown>(key,
      hasStagedFiles ? next : { version: 2, text: "", attachments: [] }, ordinaryImageDraft, !hasStagedFiles)
    if ((error || !hasStagedFiles) && (!empty || orderedDraft)) scope.unsaved.set(key, next)
    else scope.unsaved.delete(key)
    if (!error) saved = hasStagedFiles
    return error
  }
  const stopDraft = bindDraft(context, id, restore, save, onError, inline)
  const stopJobs = jobs?.subscribe(() => {
    const next = jobs.hasUnresolved()
    if (pending === next) return
    pending = next
    onError(save())
  })
  if (inline) inline.onSelectionChange = () => onError(save())
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    if (inline) inline.onSelectionChange = undefined
    stopJobs?.()
    stopDraft()
    stopScope()
  }
  // Draft changes are saved synchronously above. Stop all writers before clearing
  // the old composer, even if the next workspace metadata has not yet arrived.
  const stopScope = context.subscribeToThreadState(id, () => {
    const path = context.getThreadState(id).workspacePath
    if (path === workspace) return
    const next = normalizeGitWorkspacePathKey(path ?? "")
    if (next === root) return
    stop()
    inline?.clear()
    switchOrdinaryWorkspace(scope, keyFor(next), actions)
  })
  return stop
}

function sameIncarnation(a: BotOrdinaryThreadRef["incarnation"], b: BotOrdinaryThreadRef["incarnation"]): boolean {
  return a.token !== null || b.token !== null
    ? a.token !== null && a.token === b.token
    : a.legacyCreatedAt === b.legacyCreatedAt
}

export function workComposerDraftRef(
  hostId: string, botId: string, work: BotWorkConversationResolution["work"] | null | undefined
): BotOrdinaryThreadRef | undefined {
  const link = work?.conversation
  if (hostId === LOCAL_BOT_HOST_ID && work?.botId === botId && !work.source &&
      work.audienceKey === "desktop" && (link?.state === "bound" || link?.state === "detaching") &&
      link.ref.kind === "local_thread" && link.ref.threadId === work.threadId) return link.ref
  return undefined
}

/** Move only the known original work key. A failed write leaves the old record intact. */
export function migrateBotWorkDraft(botId: string, workId: string, ref: BotOrdinaryThreadRef): string | null {
  if (isThreadRetired(ref.threadId)) return "原会话已关闭，无法保留草稿。"
  const oldKey = botConversationDraftKey(LOCAL_BOT_HOST_ID, botId, workId)
  const old = loadBotDraftRecord(oldKey, schema)
  if (old.error || !old.draft) return old.error ?? null
  const key = botThreadDraftKey(ref.threadId)
  const error = saveBotDraftRecord(key, { incarnation: ref.incarnation, draft: old.draft }, threadSchema, false)
  if (error) return error
  return saveBotDraftRecord(oldKey, old.draft, schema, true)
}

/** A cold unlink can have an older work-key draft even when no composer is mounted. */
export function preserveUnlinkComposerDraft(
  context: DraftContext, link: BotWorkConversationResolution, unexposedRef?: BotOrdinaryThreadRef
) {
  const { bot, work } = link
  const ref = unexposedRef ?? workComposerDraftRef(bot.hostId, bot.id, work)
  if (!ref) return
  if (!unexposedRef) {
    const migrationError = migrateBotWorkDraft(bot.id, work.id, ref)
    if (migrationError) throw new Error(migrationError)
    const { draft, empty } = composerDraft(context, ref.threadId)
    if (!empty) writeThreadComposerDraft(ref, draft)
    return
  }
  // A failed native unlink leaves its work-key composer in use. Keep the
  // original until the detach is confirmed, with an exact-copy rollback.
  const { draft, empty } = composerDraft(context, ref.threadId)
  const stored = loadBotConversationDraft(bot.hostId, bot.id, work.id)
  if (stored.error) throw new Error(stored.error)
  const next = empty ? stored.draft : draft
  const storage = globalThis.localStorage
  if (!next || !storage) return
  const workKey = botConversationDraftKey(bot.hostId, bot.id, work.id)
  const threadKey = botThreadDraftKey(ref.threadId)
  const original = storage.getItem(workKey)
  const previous = storage.getItem(threadKey)
  writeThreadComposerDraft(ref, next)
  const written = storage.getItem(threadKey)
  return {
    commit() {
      if (original != null && storage.getItem(workKey) === original) storage.removeItem(workKey)
    },
    rollback() {
      if (storage.getItem(threadKey) !== written) return
      if (previous == null) storage.removeItem(threadKey)
      else storage.setItem(threadKey, previous)
    }
  }
}

export function matchesBotThreadDraftRef(row: Thread | null, ref: BotOrdinaryThreadRef): boolean {
  return Boolean(row && row.thread_id === ref.threadId && !isThreadRetired(ref.threadId) &&
    sameIncarnation(ref.incarnation, threadDraftIncarnation(row)))
}

export function threadDraftIncarnation(row: Pick<Thread, "created_at" | "metadata">): BotOrdinaryThreadRef["incarnation"] {
  const token = row.metadata?.cmb_thread_incarnation
  return {
    token: typeof token === "string" && token.length ? token : null,
    legacyCreatedAt: new Date(row.created_at).getTime()
  }
}

function writeThreadComposerDraft(ref: BotOrdinaryThreadRef, draft: z.infer<typeof schema>) {
  const error = saveBotDraftRecord(
    botThreadDraftKey(ref.threadId), { incarnation: ref.incarnation, draft }, threadSchema, false
  )
  if (error) throw new Error(error)
}

export function chatFileJobDraftKey(surface: string, threadId: string, workspacePath: string | null | undefined,
  scope: FileJobScope | null, incarnation: BotOrdinaryThreadRef["incarnation"] | null) {
  return JSON.stringify([surface, threadId, workspacePath, scope, incarnation])
}

/** Save the existing composer before acknowledging a link, even when its chat is unmounted. */
export function preserveLinkComposerDraft(context: DraftContext, ref: BotOrdinaryThreadRef,
  workspace?: string | null): (() => void) | undefined {
  const current = composerDraft(context, ref.threadId)
  const jobScope = { kind: "thread" as const, threadId: ref.threadId, workspacePath: workspace ?? null }
  const { token, legacyCreatedAt } = ref.incarnation
  if (THREAD_ATTACHMENT_SURFACES.some(surface =>
    hasPendingComposerFileJobs(chatFileJobDraftKey(surface, ref.threadId, workspace, jobScope, { token, legacyCreatedAt }))))
    throw new Error("普通聊天仍有未确认的附件，请先处理或移除，再关联 Bot。")
  const root = normalizeGitWorkspacePathKey(workspace ?? "")
  const key = botThreadDraftKey(ref.threadId)
  const previous = loadBotDraftRecord(key, detachedThreadSchema)
  if (previous.error) throw new Error(previous.error)
  if (previous.draft && !sameIncarnation(previous.draft.incarnation, ref.incarnation))
    throw new Error("本机草稿属于其他会话身份，未改变原记录。")
  if (previous.draft?.ordinaryWorkspace !== undefined && previous.draft.ordinaryWorkspace !== root)
    throw new Error("原草稿的附件属于其他工作区，请先返回原工作区处理。")
  const ordinaryKey = ORDINARY_IMAGE_DRAFT_PREFIX + JSON.stringify([ref.threadId, threadIncarnationKey(ref.incarnation), root])
  const cold = current.empty && !previous.draft && workspace !== undefined
    ? loadBotDraftRecord(ordinaryKey, ordinaryImageDraft) : undefined
  if (cold?.error) throw Error(cold.error)
  const saved = previous.draft?.draft ?? cold?.draft
  if (current.empty && !saved) return
  const draft = current.empty && saved ? { ...saved, attachments: saved.attachments as FileAttachment[] } : current.draft
  if (draft.attachments.some(file => file.deferredDocument))
    throw new Error("草稿中的按需文档无法转交给 Bot。请先发送或移除文档，再关联 Bot。")
  if (draft.attachments.some(file => file.selection && !file.botInputId &&
      (file.selection.text !== "auto" || file.selection.figures.length || file.embeddedImageCount)))
    throw new Error("此草稿的附件发送范围无法转交给 Bot。请先发送或移除附件，再关联 Bot。")
  if (draft.attachments.some(file => attachmentImages(file).length))
    throw new Error("普通聊天草稿包含图片，请先发送或移除，再关联 Bot。")
  if (draft.inline) botLayoutFromInline(draft.inline, draft.attachments)
  const storage = globalThis.localStorage
  const original = storage.getItem(key)
  const actions = context.getThreadActions(ref.threadId)
  const scope = ordinaryScopes.get(actions)
  if (!current.empty && workspace !== undefined && scope && scope.key !== ordinaryKey)
    throw new Error("原草稿的附件属于其他工作区，请先返回原工作区处理。")
  const resident = scope?.key === ordinaryKey && !current.empty ? scope : undefined
  const source = cold?.draft || resident ? storage.getItem(ordinaryKey) : null
  const unsaved = resident?.unsaved.get(ordinaryKey)
  const attachments = draft.attachments.some(file => !file.botInputId && !file.originalUnavailable)
    ? draft.attachments.map(file => {
        if (file.botInputId || file.originalUnavailable) return file
        // POSIX names can contain backslashes or line breaks. Excerpts require a single path-free label.
        const excerpt: FileAttachment = {
          ...file, filename: file.filename.replace(/[\\\r\n]/g, "_"), originalUnavailable: true as const
        }
        // The linked Bot owns only this excerpt, never an ordinary draft's expansion capability.
        delete excerpt.draftTextToken
        delete excerpt.fairText
        delete excerpt.sourceSeal
        delete excerpt.previewOrigin
        delete excerpt.selectionEntry
        delete excerpt.selection
        delete excerpt.selectionLocation
        if (!file.embeddedImageCount) return excerpt
        return { ...excerpt, embeddedImageCount: undefined,
          visualNotice: "草稿只转入了文档文字，请在 Bot 会话中重新上传原件以读取图片。" }
      })
    : draft.attachments
  writeThreadComposerDraft(ref, { ...draft, attachments })
  const written = storage.getItem(key)
  // Move only this workspace's copy after the thread record is durable. A lost
  // link reply keeps the draft parked. An explicitly rejected link rolls it back.
  let moved = false
  const rollback = () => {
    if (resident) resident.parked = false
    if (storage.getItem(key) !== written) return
    if (moved && source !== null && storage.getItem(ordinaryKey) === null)
      storage.setItem(ordinaryKey, source)
    if (unsaved && resident && !resident.unsaved.has(ordinaryKey))
      resident.unsaved.set(ordinaryKey, unsaved)
    if (attachments !== draft.attachments && context.getThreadState(ref.threadId).draftAttachments === attachments)
      actions.setDraftAttachments(draft.attachments)
    if (original === null) storage.removeItem(key)
    else storage.setItem(key, original)
  }
  try {
    if (source !== null && storage.getItem(ordinaryKey) === source) {
      storage.removeItem(ordinaryKey)
      moved = true
    }
    if (resident) {
      // The ordinary editor can still be mounted when we convert the files.
      resident.parked = true
      resident.unsaved.delete(ordinaryKey)
    }
    if (!current.empty && attachments !== draft.attachments)
      actions.setDraftAttachments(attachments)
  } catch (error) {
    rollback()
    throw error
  }
  return rollback
}

export function loadBotConversationDraft(hostId: string, botId: string, workId?: string) {
  return loadBotDraftRecord(botConversationDraftKey(hostId, botId, workId), schema)
}

export function restoreBotConversationDraft(
  context: DraftContext,
  hostId: string,
  botId: string,
  threadId: string,
  workId?: string
): string | null {
  return restoreDraft(context, threadId, () => loadBotConversationDraft(hostId, botId, workId))
}

function restoreDraft(context: DraftContext, threadId: string, load: () => ReturnType<typeof loadBotConversationDraft>): string | null {
  if (isThreadRetired(threadId)) return null
  // The original initializer restores its persisted queue only before a state
  // exists. Restore that queue before draft actions create a default state.
  context.initializeThread(threadId)
  const current = context.getThreadState(threadId)
  if (
    current.draftBotWorkReference || current.draftInput || current.draftAttachments.length || current.draftBotReplyTo ||
    current.draftMentionedWorkspaceFiles.length || current.draftSkill || current.draftBuiltinBrowser
  ) return null
  const saved = load()
  if (saved.error) return saved.error
  if (saved.draft) {
    const actions = context.getThreadActions(threadId)
    if (saved.draft.version === 2 && saved.draft.mentions?.length)
      actions.setDraftBotInput(saved.draft.text, saved.draft.mentions)
    else if (saved.draft.inline) {
      const { text, inline } = migrateInlineDisplay(saved.draft.text, saved.draft.inline)
      actions.setDraftInput(text, undefined, undefined, inline)
    } else actions.setDraftInput(saved.draft.text)
    actions.setDraftAttachments(saved.draft.attachments)
    if (saved.draft.replyTo) actions.setDraftBotReplyTo(saved.draft.replyTo)
    if (saved.draft.workReference && !current.draftBotWorkReference)
      actions.setDraftBotWorkReference(saved.draft.workReference)
    if (saved.draft.workspaceFiles?.length) {
      actions.setDraftMentionedWorkspaceFiles(saved.draft.workspaceFiles)
    }
    if (saved.draft.skill) actions.setDraftSkill({ ...saved.draft.skill, restored: true })
    else if (saved.draft.builtinBrowser) actions.setDraftBuiltinBrowser(true)
  }
  return null
}

export function referenceBotConversationDraft(
  context: DraftContext, hostId: string, ref: BotWorkReference, projectMainThreadId?: string
): string | null {
  const { botId, parentThreadId } = ref
  if (projectMainThreadId && (ref.group || parentThreadId !== projectMainThreadId))
    return "任务所属项目已变化，请重新选择。"
  const draftId = projectMainThreadId ? projectBotDraftId(projectMainThreadId) : undefined
  if (isThreadRetired(parentThreadId)) return "原对话已不可用。"
  const error = restoreBotConversationDraft(context, hostId, botId, parentThreadId, draftId)
  if (error) return error
  const { draft, hasContent } = composerDraft(context, parentThreadId)
  const switched = switchReferencedDraft<z.infer<typeof schema>>(
    botConversationDraftKey(hostId, botId, draftId), schema, draft, { version: 2, text: "", attachments: [] }, hasContent, ref
  )
  if (!switched.draft) return switched.error
  const next = switched.draft
  // Adding a first reference keeps the live skill object and file identities.
  context.getThreadActions(parentThreadId).setDraftBotWorkReference(ref, switched.replace ? {
    draftInput: next.text,
    draftBotMentions: next.mentions,
    draftBotReplyTo: next.replyTo ?? null,
    draftAttachments: next.attachments,
    draftMentionedWorkspaceFiles: next.workspaceFiles ?? [],
    draftSkill: next.skill ? { ...next.skill, restored: true } : null,
    draftBuiltinBrowser: !!next.builtinBrowser
  } : undefined)
  return null
}

export function saveBotConversationDraft(
  context: DraftContext,
  hostId: string,
  botId: string,
  threadId: string,
  workId?: string
): string | null {
  // Cleanup of a committed thread publishes an empty state even when its Bot
  // work still needs a retry. Only the work deletion receipt clears that draft.
  if (isThreadRetired(threadId)) return null
  const { draft, empty } = composerDraft(context, threadId)
  return saveBotDraftRecord<z.infer<typeof schema>>(
    botConversationDraftKey(hostId, botId, workId),
    draft, schema, empty
  )
}

function composerDraft(context: DraftContext, threadId: string) {
  const current = context.getThreadState(threadId)
  const workspaceFiles = current.draftMentionedWorkspaceFiles
  const skill = current.draftSkill
  // Selecting a skill updates the two chips in sequence. Persist only the new selection.
  const builtinBrowser = current.draftBuiltinBrowser && !skill
  const hasContent = Boolean(current.draftInput || current.draftAttachments.length || current.draftBotReplyTo ||
    workspaceFiles.length || skill || builtinBrowser)
  return {
    draft: {
      version: 2 as const,
      ...(current.draftBotMentions?.length ? { mentions: current.draftBotMentions } : {}),
      ...(workspaceFiles.length ? { workspaceFiles } : {}),
      ...(skill ? { skill: { name: skill.name, path: skill.path } } : {}),
      ...(builtinBrowser ? { builtinBrowser } : {}),
      text: current.draftInput,
      ...(current.draftInline?.parts.some(part => part.type !== "text") ? { inline: current.draftInline } : {}),
      attachments: current.draftAttachments,
      ...(current.draftBotWorkReference ? { workReference: current.draftBotWorkReference } : {}),
      replyTo: current.draftBotReplyTo ?? null
    },
    hasContent,
    empty: !current.draftBotWorkReference && !hasContent
  }
}

/** Observe only draft changes in the original store; token/stream updates never write storage. */
export function bindBotConversationDraft(
  context: DraftContext,
  hostId: string,
  botId: string,
  threadId: string,
  onError: (error: string | null) => void,
  workId?: string,
  ref?: BotOrdinaryThreadRef
): () => void {
  if (ref && workId && ref.threadId === threadId) {
    const error = migrateBotWorkDraft(botId, workId, ref)
    if (!error) return bindThreadDraft(context, ref, onError)
    // Keep editing and saving in the legacy key if migration could not complete.
    return bindDraft(context, threadId, () => restoreBotConversationDraft(context, hostId, botId, threadId, workId),
      () => saveBotConversationDraft(context, hostId, botId, threadId, workId), cause => onError(cause ?? error))
  }
  return bindDraft(context, threadId, () => restoreBotConversationDraft(context, hostId, botId, threadId, workId),
    () => saveBotConversationDraft(context, hostId, botId, threadId, workId), onError)
}

function bindDraft(
  context: DraftContext,
  threadId: string,
  restore: () => string | null,
  saveDraft: () => string | null,
  onError: (error: string | null) => void,
  inline?: import("./inline-composer-session").InlineComposerSession
) {
  const restoreError = restore()
  let {
    draftInput: previousText,
    draftInline: previousInline,
    draftAttachments: previousAttachments,
    draftMentionedWorkspaceFiles: previousWorkspaceFiles,
    draftBotWorkReference: previousWorkReference,
    draftBotReplyTo: previousReply,
    draftBotMentions: previousMentions,
    draftSkill: previousSkill,
    draftBuiltinBrowser: previousBuiltinBrowser
  } = context.getThreadState(threadId)
  const save = () => onError(saveDraft())
  if (restoreError) onError(restoreError)
  else save()
  return context.subscribeToThreadState(threadId, () => {
    const current = context.getThreadState(threadId)
    if (
      current.draftInput === previousText &&
      current.draftInline === previousInline &&
      current.draftAttachments === previousAttachments &&
      current.draftMentionedWorkspaceFiles === previousWorkspaceFiles &&
      current.draftBotWorkReference === previousWorkReference &&
      current.draftBotReplyTo === previousReply &&
      current.draftBotMentions === previousMentions &&
      current.draftSkill === previousSkill &&
      current.draftBuiltinBrowser === previousBuiltinBrowser
    )
      return
    // An earlier mount can consume a file-only draft without changing its visible text.
    // Clear the currently bound editor before it can persist the removed positions again.
    if (previousInline && !current.draftInline && !current.draftInput) inline?.clear()
    previousText = current.draftInput
    previousInline = current.draftInline
    previousAttachments = current.draftAttachments
    previousWorkspaceFiles = current.draftMentionedWorkspaceFiles
    previousWorkReference = current.draftBotWorkReference
    previousReply = current.draftBotReplyTo
    previousMentions = current.draftBotMentions
    previousSkill = current.draftSkill
    previousBuiltinBrowser = current.draftBuiltinBrowser
    save()
  })
}

function bindThreadDraft(context: DraftContext, ref: BotOrdinaryThreadRef,
  onError: (error: string | null) => void, detached?: { root: string; onConsumed: () => void }
) {
  const key = botThreadDraftKey(ref.threadId)
  let consumed = false
  return bindDraft(context, ref.threadId, () => {
    const error = restoreDraft(context, ref.threadId, () => {
      const stored = detached ? loadBotDraftRecord(key, detachedThreadSchema) : loadBotDraftRecord(key, threadSchema)
      if (stored.error) return { error: stored.error }
      return { draft: stored.draft && sameIncarnation(stored.draft.incarnation, ref.incarnation)
        ? stored.draft.draft : undefined }
    })
    if (error) return error
    const state = context.getThreadState(ref.threadId)
    const editorKey = "private:" + ref.threadId
    const actions = context.getThreadActions(ref.threadId)
    try {
      if (!detached && state.draftInline && inlineDisplay(state.draftInline.parts) === state.draftInput) {
        const layout = botLayoutFromInline(state.draftInline, state.draftAttachments)
        const writeError = saveBotEditorLayout(editorKey, layout)
        if (writeError) return writeError
        actions.setDraftInput(layout.text)
      } else if (detached && !state.draftInline && !state.draftBotMentions?.length) {
        const layout = loadBotEditorLayout(editorKey, state.draftInput)
        if (layout) {
          const inline = inlineFromBotLayout(layout.doc, state.draftInput, state.draftAttachments)
          actions.setDraftInput(inlineDisplay(inline.parts), undefined, undefined, inline)
        }
      }
    } catch (cause) { return cause instanceof Error ? cause.message : "无法恢复附件位置，请重新选择。" }
    return null
  }, () => {
    if (consumed || isThreadRetired(ref.threadId)) return null
    const { draft, empty } = composerDraft(context, ref.threadId)
    const ordinary = detached && draft.attachments.some(file => attachmentImages(file).length ||
      (!file.botInputId && !file.originalUnavailable))
    if (ordinary && draft.attachments.some(file => !file.botInputId && !inDraftWorkspace(file, detached.root)))
      return "原草稿的附件属于其他工作区，请先返回原工作区处理。"
    const record = { incarnation: ref.incarnation, draft }
    const error = ordinary
      ? saveBotDraftRecord<unknown>(key, { ...record, ordinaryWorkspace: detached.root }, detachedThreadSchema, empty)
      : saveBotDraftRecord<z.infer<typeof threadSchema>>(key, record, threadSchema, empty)
    if (!error && empty && detached) {
      consumed = true
      detached.onConsumed()
    }
    return error
  }, onError)
}

export function hasBotThreadDraft(threadId: string): boolean {
  try { return globalThis.localStorage?.getItem(botThreadDraftKey(threadId)) != null }
  catch { return false }
}

/** Restore only a Bot-origin draft belonging to this now ordinary native thread. */
export function bindDetachedBotThreadDraft(
  context: DraftContext, threadId: string, row: Thread,
  onError: (error: string | null) => void, onConsumed: () => void
): (() => void) | undefined {
  if (row.thread_id !== threadId || row.metadata?.botId != null || row.metadata?.botWorkId != null ||
      row.metadata?.botLocalConversation === true ||
      isThreadRetired(threadId)) return
  const incarnation = threadDraftIncarnation(row)
  const stored = loadBotDraftRecord(botThreadDraftKey(threadId), detachedThreadSchema)
  if (stored.error) {
    onError(stored.error)
    return
  }
  if (!stored.draft || !sameIncarnation(stored.draft.incarnation, incarnation)) return
  const root = normalizeGitWorkspacePathKey(typeof row.metadata?.workspacePath === "string" ? row.metadata.workspacePath : "")
  if ((stored.draft.ordinaryWorkspace !== undefined && stored.draft.ordinaryWorkspace !== root) ||
      stored.draft.draft.attachments.some(file => !("botInputId" in file && file.botInputId) && !inDraftWorkspace(file, root))) {
    onError("原草稿的附件属于其他工作区，请先返回原工作区处理。")
    return
  }
  return bindThreadDraft(context, { kind: "local_thread", threadId, incarnation }, onError, { root, onConsumed })
}

let lastPruned = ""
export function pruneBotConversationDrafts(hostId: string, botIds: readonly string[]): void {
  const signature = JSON.stringify([hostId, [...botIds].sort()])
  if (signature === lastPruned) return
  pruneBotDraftRecords(BOT_CONVERSATION_DRAFT_PREFIX, hostId, botIds)
  lastPruned = signature
}
