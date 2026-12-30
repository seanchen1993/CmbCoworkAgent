import { releaseDraftDocuments } from "./draft-document-tickets"
import { assertBotDocumentSubmission, withBotDocumentScope } from "./attachment-qa"
import type { BotWorkReference } from "../../../shared/bots/work-reference"
import type { BotGroupComposerIntent } from "../../../shared/bots/im-channel"
import type { BotImMessageReply } from "../../../shared/bots/message-reply"
import { AttachmentSendCancelled } from "./attachment-confirmation"
import { attachmentVisualCount } from "../../../shared/attachment-delivery"
import { botAttachmentSelections } from "../../../shared/attachment-selection"
import { hasPendingComposerFileJobs } from "./composer-file-jobs"
import { attachmentV2WriteEnabled, botPreviewFallbackError, legacyLiteralAttachmentError } from "./attachment-write-rollout"
import { botPreflightFiles, botSubmissionParts, clearBotEditorLayout } from "./bot-editor-layout"
import { authorizeAttachmentDelivery, confirmTextDelivery, reviewBotDocumentDelivery } from "./attachment-preflight"
import type { BotAttachmentRecipient } from "../../../shared/bots/contracts"
import { botAttachmentIdentity } from "../../../shared/bots/input-files"
import {
  rebaseGroupMentions,
  validGroupMentions,
  groupMessageRecipients,
  type BotGroupMention
} from "./bot-group-mentions"
import { botErrorMessage } from "./bot-error-message"
import { create } from "zustand"
import type { BotClient, BotGroup, SendBotGroupMessageInput } from "../../../shared/bots/contracts"
import { attachmentFallbackText, type FileAttachment } from "../../../shared/file-attachment"
import { buildAttachmentMessageParts } from "../../../shared/attachment-message-parts"
import { type ImMentionSelection, loadGroupDraft, saveGroupDraft, pruneSavedGroupDrafts, switchGroupReference } from "./bot-group-draft-storage"
import { parseGroupMessage } from "../../../shared/bots/validation"

interface GroupDraft {
  workReference?: BotWorkReference
  imReply?: BotImMessageReply
  imMembers?: ImMentionSelection
  /** The group binding selected for this single project post, independent of the request revision. */
  projectPostVersion?: number
  text: string
  targets: string[] | null
  mentions: BotGroupMention[]
  replyTo: { id: string; ordinal: number; text: string; authorBotId: string | null } | null
  attachments: FileAttachment[]
  revision: number
  sending: boolean
  error: string | null
  storageError: string | null
  request: {
    id: string
    text: string
    targets: string
    inputFileIds?: string[]
    imIntent?: BotGroupComposerIntent
    mentionMemberRefs?: string[]
    imReply?: BotImMessageReply
    workReference?: BotWorkReference
    referenceInParent?: true
    literalAttachments?: true
    inputImageIds?: string[]
    attachmentSubmission?: SendBotGroupMessageInput["attachmentSubmission"]
    mentions?: string
    replyToId?: string
    revision: number
  } | null
}

export const EMPTY_GROUP_DRAFT: GroupDraft = {
  text: "",
  targets: null,
  mentions: [],
  replyTo: null,
  attachments: [],
  revision: 0,
  sending: false,
  error: null,
  storageError: null,
  request: null
}
export const groupDraftKey = (hostId: string, groupId: string) => JSON.stringify([hostId, groupId])

function persistDraft(key: string, draft: GroupDraft): GroupDraft {
  return { ...draft, storageError: saveGroupDraft(key, draft) }
}

const prunedGroupSets = new Map<string, string>()

/** Composer state only; Runtime messages/checkpoints remain authoritative after submission. */
export const useBotGroupDrafts = create<{
  drafts: Record<string, GroupDraft>
  restore(key: string): void
  edit(
    key: string,
    patch: Partial<Pick<GroupDraft, "workReference" | "text" | "targets" | "attachments" | "mentions" | "replyTo" | "imReply" | "imMembers" | "projectPostVersion">>
  ): void
  prune(hostId: string, groupIds: readonly string[]): void
}>()((set) => ({
  drafts: {},
  restore: (key) =>
    set((state) => {
      if (state.drafts[key]) return state
      const saved = loadGroupDraft(key)
      return {
        drafts: {
          ...state.drafts,
          [key]: {
            ...EMPTY_GROUP_DRAFT,
            ...saved.draft,
            mentions: saved.draft?.mentions ?? [],
            replyTo: saved.draft?.replyTo
              ? { ...saved.draft.replyTo, authorBotId: saved.draft.replyTo.authorBotId ?? null }
              : null,
            sending: false,
            error: saved.draft?.request
              ? "上次发送结果尚未确认；重试同一份消息不会重复交办。"
              : null,
            storageError: saved.error ?? null
          }
        }
      }
    }),
  edit: (key, patch) =>
    set((state) => {
      let previous = state.drafts[key] ?? EMPTY_GROUP_DRAFT
      if ("workReference" in patch) {
        if (previous.sending || hasUnchangedGroupRequest(previous)) return state
        if (patch.workReference) {
          const switched = switchGroupReference(key, previous, patch.workReference)
          if (!switched.draft) return { drafts: { ...state.drafts, [key]: { ...previous, storageError: switched.error } } }
          const next = switched.draft
          previous = {
            ...EMPTY_GROUP_DRAFT, ...next, revision: previous.revision, mentions: next.mentions ?? [],
            replyTo: next.replyTo ? { ...next.replyTo, authorBotId: next.replyTo.authorBotId ?? null } : null
          }
        }
      }
      const text = patch.text ?? previous.text
      const mentions = validGroupMentions(
        text,
        patch.mentions ?? rebaseGroupMentions(previous.text, text, previous.mentions)
      )
      return {
        drafts: {
          ...state.drafts,
          [key]: persistDraft(key, {
            ...previous,
            ...patch,
            // Preflight errors describe only the previous draft. A missing ACK
            // still belongs to its frozen request, even after further edits.
            error: previous.request ? previous.error : null,
            ...("projectPostVersion" in patch && !patch.projectPostVersion && !previous.sending
              ? { request: null, error: null } : {}),
            mentions,
            revision: previous.revision + 1
          })
        }
      }
    }),
  prune: (hostId, groupIds) =>
    set((state) => {
      const ids = groupIds.flatMap(id => [id, id + ":app", id + ":sync"])
      const signature = JSON.stringify(ids.sort())
      if (prunedGroupSets.get(hostId) !== signature) {
        try {
          pruneSavedGroupDrafts(hostId, ids)
          prunedGroupSets.set(hostId, signature)
        } catch {
          // Retry on the next authoritative snapshot; never drop an in-memory draft here.
        }
      }
      const keep = new Set(ids.map((id) => groupDraftKey(hostId, id)))
      const prefix = JSON.stringify([hostId]).slice(0, -1) + ","
      const entries = Object.entries(state.drafts).filter(
        ([key]) => !key.startsWith(prefix) || keep.has(key)
      )
      return entries.length === Object.keys(state.drafts).length
        ? state
        : { drafts: Object.fromEntries(entries) }
    })
}))

/** A retry keeps the accepted request's payload, independently of later membership changes. */
export function hasUnchangedGroupRequest(draft: Pick<GroupDraft, "request" | "revision">): boolean {
  return draft.request !== null && draft.request.revision === draft.revision
}

/** Keep the in-flight lock and retry identity outside the mounted conversation. */
export async function sendGroupDraft(client: BotClient, group: BotGroup,
  confirm: (recipients: BotAttachmentRecipient[]) => boolean | Promise<boolean> = confirmTextDelivery,
  showPlan?: (recipients: BotAttachmentRecipient[]) => void | Promise<void>, entry: "bot-group" | "bot-new" = "bot-group",
  memberName?: (id: string) => string): Promise<void> {
  const key = groupDraftKey(client.hostId, group.id)
  const draft = useBotGroupDrafts.getState().drafts[key] ?? EMPTY_GROUP_DRAFT
  if (draft.sending) return
  let retry = hasUnchangedGroupRequest(draft) ? draft.request : null
  if (!retry && hasPendingComposerFileJobs("bot-group:" + key)) {
    useBotGroupDrafts.setState(state => ({ drafts: { ...state.drafts,
      [key]: { ...draft, error: "请先完成、重选或移除待处理的群附件。" } } }))
    return
  }
  if (!retry && draft.request?.inputImageIds?.length) {
    // An edit changes the semantic request. Settle the earlier parent before allocating an ID.
    try {
      const previous = await client.queryGroupAttachmentSubmission(group.id, draft.request.id)
      if (useBotGroupDrafts.getState().drafts[key] !== draft) return
      if (previous === "accepted") retry = draft.request
    } catch (cause) {
      useBotGroupDrafts.setState(state => state.drafts[key] !== draft ? state : {
        drafts: { ...state.drafts, [key]: { ...draft, error: botErrorMessage(cause, "原群消息结果待核对，草稿已保留。") } }
      })
      return
    }
  }
  let request: NonNullable<GroupDraft["request"]>
  let input: SendBotGroupMessageInput
  if (retry) {
    request = retry
    try {
      // Do not recompute recipients or metadata: the Host may already have accepted this request.
      input = parseGroupMessage({
        groupId: group.id,
        requestId: request.id,
        ...(request.literalAttachments ? { literalAttachments: true } : {}),
        ...(request.attachmentSubmission ? { attachmentSubmission: request.attachmentSubmission } : {}),
        text: request.text,
        targetBotIds: JSON.parse(request.targets),
        ...(request.inputImageIds?.length ? { inputImageIds: request.inputImageIds } : {}),
        ...(request.replyToId ? { replyToId: request.replyToId } : {}),
        // Pre-upgrade requests omitted mention metadata; preserve that wire contract too.
        ...(request.mentions !== undefined ? { mentions: JSON.parse(request.mentions) } : {})
      })
    } catch (cause) {
      useBotGroupDrafts.setState((state) => ({
        drafts: {
          ...state.drafts,
          [key]: { ...draft, error: botErrorMessage(cause, "原发送记录无效，请编辑后重新发送。") }
        }
      }))
      return
    }
  } else {
    const visual = draft.attachments.some(attachmentVisualCount)
    const writeV2 = attachmentV2WriteEnabled(entry)
    const literalError = !writeV2 && legacyLiteralAttachmentError(draft.text)
    if (literalError) {
      useBotGroupDrafts.setState(state => ({ drafts: { ...state.drafts, [key]: { ...draft, error: literalError } } }))
      return
    }
    const parts = writeV2 && typeof client.preflightAttachments === "function" ? botSubmissionParts(key, draft.text, draft.attachments) : undefined
    const fallbackError = !parts && botPreviewFallbackError(draft.attachments)
    if (fallbackError) {
      useBotGroupDrafts.setState(state => ({ drafts: { ...state.drafts, [key]: { ...draft, error: fallbackError } } }))
      return
    }
    const literal = writeV2 && !draft.attachments.length && /<\/?attachment\b/i.test(draft.text)
    const text = parts ? draft.text.trim() || "📎 附件" :
      `${draft.text.trim() || (visual ? "" : attachmentFallbackText(draft.attachments))}${buildAttachmentMessageParts(draft.attachments).attachmentModelBlocks}`.trim()
    const mentions = validGroupMentions(draft.text, draft.mentions)
    const recipients = groupMessageRecipients(mentions, group.memberIds, {
      targets: draft.targets,
      replyAuthorId: draft.replyTo?.authorBotId
    })
    if (recipients.error) {
      useBotGroupDrafts.setState((state) => ({
        drafts: { ...state.drafts, [key]: { ...draft, error: recipients.error } }
      }))
      return
    }
    const targetBotIds = [...new Set(recipients.ids)].sort()
    if (!text || !targetBotIds.length) return
    if (text.length > 30_000) {
      useBotGroupDrafts.setState((state) => ({
        drafts: {
          ...state.drafts,
          [key]: { ...draft, error: "消息和附件内容合计超过 30,000 字符，请减少内容后重试。" }
        }
      }))
      return
    }
    const leading = draft.text.length - draft.text.trimStart().length
    const sentMentions = mentions.map((mention) => ({
      ...mention,
      start: mention.start - leading,
      end: mention.end - leading
    }))
    const inputImageIds = draft.attachments.flatMap(file => file.botInputId ? [file.botInputId] : [])
    let attachmentSubmission: SendBotGroupMessageInput["attachmentSubmission"]
    if (visual || parts || draft.attachments.some(file => file.fileInfoOnly)) {
      try {
        assertBotDocumentSubmission(draft.attachments, entry)
        const userText = draft.text.trim()
        const selections = botAttachmentSelections(withBotDocumentScope(draft.attachments))
        const check = (allowTextOnly: boolean) => client.preflightAttachments({
          groupId: group.id, inputIds: botPreflightFiles(draft.attachments, parts).flatMap(f => f.botInputId ? [f.botInputId] : []),
          userText, targetBotIds, mentions: sentMentions, allowTextOnly, ...selections
        })
        const outcome = await authorizeAttachmentDelivery(check, recipients =>
          useBotGroupDrafts.getState().drafts[key] === draft && confirm(recipients), async recipients => {
            if (useBotGroupDrafts.getState().drafts[key] !== draft) return
            if (draft.attachments.some(file => file.deferredDocument))
              return reviewBotDocumentDelivery(recipients, memberName, entry === "bot-new")
            if (visual || recipients.some(r => r.scope.textPlan?.partial ||
                (entry === "bot-group" && r.scope.routeFingerprint))) await showPlan?.(recipients)
          })
        if (useBotGroupDrafts.getState().drafts[key] !== draft) return
        attachmentSubmission = { userText, ...(parts ? { parts } : {}), ...selections,
          recipients: outcome.recipients, ...(outcome.allowTextOnly ? { allowTextOnly: true } : {}) }
      } catch (cause) {
        if (cause instanceof AttachmentSendCancelled) return
        useBotGroupDrafts.setState(state => state.drafts[key] !== draft ? state : {
          drafts: { ...state.drafts, [key]: { ...draft, error: botErrorMessage(cause) } }
        })
        return
      }
    }
    request = {
      ...(literal ? { literalAttachments: true } : {}),
      ...(attachmentSubmission ? { attachmentSubmission } : {}),
      ...(inputImageIds.length ? { inputImageIds } : {}),
      id: crypto.randomUUID(),
      text,
      targets: JSON.stringify(targetBotIds),
      mentions: JSON.stringify(sentMentions),
      ...(draft.replyTo ? { replyToId: draft.replyTo.id } : {}),
      revision: draft.revision
    }
    input = {
      groupId: group.id,
      requestId: request.id,
      ...(literal ? { literalAttachments: true } : {}),
      ...(attachmentSubmission ? { attachmentSubmission } : {}),
      ...(inputImageIds.length ? { inputImageIds } : {}),
      text,
      targetBotIds,
      ...(request.replyToId ? { replyToId: request.replyToId } : {}),
      ...(sentMentions.length ? { mentions: sentMentions } : {})
    }
  }
  return deliverGroupDraft(key, draft, request, () => client.sendGroup(input), entry)
}

/** Scoped binding IDs keep desktop posts and their retry receipts in the audience that owns them. */
export const imDraftKey = (hostId: string, bindingId: string, intent: BotGroupComposerIntent) =>
  groupDraftKey(hostId, intent === "group" ? bindingId : bindingId + ":" + intent)

/** Keep the editor mounted for an unresolved project post, including older unversioned retries. */
export function hasProjectGroupPost(draft: GroupDraft): boolean {
  return draft.projectPostVersion !== undefined || draft.request?.imIntent === "group"
}

/** A selected recipient publishes only this draft. A retry keeps its frozen destination. */
export function groupDraftDestination(draft: GroupDraft, intent: BotGroupComposerIntent, directOnce: boolean) {
  if (hasUnchangedGroupRequest(draft) && draft.request?.imIntent) return draft.request.imIntent
  return directOnce || (intent === "app" && draft.imMembers?.members.length) ? "group" : intent
}

export async function sendImGroupDraft(client: BotClient, botId: string, bindingId: string, intent: BotGroupComposerIntent = "group", directOnce = false, bindingVersion?: number): Promise<void> {
  const send = client.im?.sendConversation
  const key = imDraftKey(client.hostId, bindingId, intent)
  const draft = useBotGroupDrafts.getState().drafts[key] ?? EMPTY_GROUP_DRAFT
  const text = draft.text.trim()
  if (!send || (!text && !draft.attachments.length) || draft.sending) return
  if (draft.projectPostVersion !== undefined && draft.projectPostVersion !== bindingVersion) return
  const request = hasUnchangedGroupRequest(draft) && draft.request ? draft.request : {
    ...(draft.attachments.length ? { inputFileIds: draft.attachments.map(file => file.botInputId!) } : {}),
    id: crypto.randomUUID(), text, targets: "[]", revision: draft.revision, imIntent: groupDraftDestination(draft, intent, directOnce),
    ...(draft.imReply ? { imReply: draft.imReply } : {}),
    ...(draft.imMembers ? { mentionMemberRefs: draft.imMembers.members.map(m => m.memberRef) } : {}),
    ...(draft.workReference ? { workReference: draft.workReference, referenceInParent: true as const } : {})
  }
  const destination = request.imIntent ?? intent
  const reference = request.workReference
  if (reference || request.imReply || request.mentionMemberRefs || draft.imMembers) {
    return deliverGroupDraft(key, draft, request, async () => {
      // An older pending direct send never consented to publishing a group message.
      if (reference && !request.referenceInParent)
        throw new Error("旧版引用消息的发送结果待确认，请核对原任务后重新引用。")
      if (reference && (reference.botId !== botId || reference.group?.id !== bindingId))
        throw new Error("引用的任务不属于本群，请重新选择。")
      if (request.imReply && request.imReply.bindingId !== bindingId)
        throw new Error("引用的消息不属于本群，请重新选择。")
      if (request.mentionMemberRefs || draft.imMembers) {
        const chosen = draft.imMembers
        if (destination === "app") throw new Error("在 App 讨论不会提醒群成员，请先选择发到群。")
        if (!client.im?.searchGroupMembers) throw new Error("当前版本不支持 @ 招乎群成员。")
        if (!request.text) throw new Error("请填写要发给群成员的消息。")
        if (!chosen || chosen.bindingId !== bindingId || chosen.bindingVersion !== bindingVersion ||
            !request.mentionMemberRefs?.length || request.mentionMemberRefs.length !== chosen.members.length ||
            request.mentionMemberRefs.some((ref, index) => chosen.members[index].memberRef !== ref))
          throw new Error("群连接或提醒对象已变化，请移除后重新选择。")
        return send(botId, bindingId, request.id, request.text, destination, request.inputFileIds,
          reference, request.imReply, request.mentionMemberRefs, chosen.members.map(m => m.name))
      }
      if (request.imReply) {
        return send(botId, bindingId, request.id, request.text, destination, request.inputFileIds, reference, request.imReply)
      }
      await send(botId, bindingId, request.id, request.text, destination, request.inputFileIds, reference)
    })
  }
  return deliverGroupDraft(key, draft, request, () => request.inputFileIds?.length
    ? send(botId, bindingId, request.id, request.text, destination, request.inputFileIds)
    : destination === "group" ? send(botId, bindingId, request.id, request.text) : send(botId, bindingId, request.id, request.text, destination))
}

async function deliverGroupDraft(
  key: string, draft: GroupDraft, request: NonNullable<GroupDraft["request"]>, send: () => Promise<unknown>,
  entry?: "bot-group" | "bot-new"
): Promise<void> {
  const pending = persistDraft(key, { ...draft, request, sending: true, error: null })
  if (pending.storageError) {
    pending.sending = false
    pending.error = "发送标识未能保存，请重试后再发送，避免重复交办。"
  }
  useBotGroupDrafts.setState((state) => ({ drafts: { ...state.drafts, [key]: pending } }))
  if (pending.storageError) return
  let error: string | null = null
  try {
    await send()
  } catch (cause) {
    error = botErrorMessage(cause, "发送失败，请重试。")
  }
  useBotGroupDrafts.setState((state) => {
    const current = state.drafts[key]
    // A deleted group must not be resurrected by a late response.
    if (!current || current.request?.id !== request.id) return state
    // A newly created group can send before its composer ever mounts.
    if (!error && entry === "bot-new") releaseDraftDocuments(
      draft.attachments.filter(file => file.botInputId && request.inputImageIds?.includes(file.botInputId)), []
    )
    if (!error && current.revision === request.revision) clearBotEditorLayout(key)
    return {
      drafts: {
        ...state.drafts,
        [key]: persistDraft(key, {
          ...current,
          sending: false,
          error,
          workReference: !error && current.revision === request.revision ? undefined : current.workReference,
          imReply: !error && current.revision === request.revision ? undefined : current.imReply,
          imMembers: !error && current.imMembers === draft.imMembers ? undefined : current.imMembers,
          projectPostVersion: error ? current.projectPostVersion : undefined,
          text: !error && current.revision === request.revision ? "" : current.text,
          mentions: !error && current.revision === request.revision ? [] : current.mentions,
          replyTo: !error && current.revision === request.revision ? null : current.replyTo,
          attachments: error
            ? current.attachments
            : current.attachments.filter(file => request.inputImageIds?.length
                ? !file.botInputId || !request.inputImageIds?.includes(file.botInputId)
                : !draft.attachments.some(sent => botAttachmentIdentity(sent) === botAttachmentIdentity(file))),
          request: error ? request : null
        })
      }
    }
  })
}
