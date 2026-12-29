import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImClient, BotImConversation } from "../../../../shared/bots/im-channel"
import type { BotImGroupMember } from "../../../../shared/bots/im-mentions"
import { hasUnchangedGroupRequest, imDraftKey, useBotGroupDrafts } from "@/lib/bot-group-drafts"
import { configurablePublicationMode } from "@/lib/bot-group-publication"
import type { BotChannelHint } from "@/lib/bot-message-channels"
import { botErrorMessage } from "@/lib/bot-error-message"
import { BotGroupAudienceMenu } from "./BotGroupAudienceMenu"
import type { useThreadContext } from "@/lib/thread-context"
import { ImGroupMemberPicker } from "./ImGroupMemberPicker"

// Project drafts may contain private skills, file grants and quotes. Keep those
// in the native composer. Only plain editable text can move into a group draft.
export function useProjectGroupMention(client: BotClient, group: BotImConversation | undefined,
  threadId: string, context: ReturnType<typeof useThreadContext>, channelHint?: BotChannelHint) {
  const key = group && imDraftKey(client.hostId, group.id, "app")
  const active = useBotGroupDrafts(state => {
    const draft = key && state.drafts[key]
    if (!draft) return false
    if (draft.imMembers) return true
    if (!channelHint) return false
    return (!!draft.projectPostVersion && draft.projectPostVersion === group?.bindingVersion) ||
      (hasUnchangedGroupRequest(draft) && draft.request?.imIntent === "group")
  })
  useEffect(() => {
    if (key) useBotGroupDrafts.getState().restore(key)
  }, [key])

  function plainDraft() {
    const draft = context.getThreadState(threadId)
    if (draft.draftAttachments.length || draft.draftSkill || draft.draftBuiltinBrowser ||
        draft.draftBotReplyTo || draft.draftBotWorkReference || draft.draftBotMentions?.length ||
        draft.draftMentionedWorkspaceFiles.length || draft.draftInline?.parts.some(part => part.type !== "text"))
      return undefined
    return draft.draftInput
  }

  function start(members?: BotImGroupMember[]) {
    if (!key || !group?.bindingVersion || !group.connected || members?.length === 0) return
    const drafts = useBotGroupDrafts.getState()
    const previous = drafts.drafts[key]
    if (previous && (previous.sending || previous.imMembers || hasUnchangedGroupRequest(previous))) return
    const text = plainDraft()
    const move = text !== undefined && !previous?.text && !previous?.attachments.length
    drafts.edit(key, {
      ...(move ? { text } : {}),
      imMembers: members && { bindingId: group.id, bindingVersion: group.bindingVersion, members },
      projectPostVersion: members ? undefined : group.bindingVersion
    })
    if (useBotGroupDrafts.getState().drafts[key]?.storageError) return
    if (move && text) context.getThreadActions(threadId).setDraftInput("")
    if (text === undefined || (!move && text)) toast.info("已保留原项目草稿，本条只发送群输入框中的内容。")
  }

  function cancel() {
    if (!key) return
    const drafts = useBotGroupDrafts.getState()
    const draft = drafts.drafts[key]
    if (!draft || draft.sending) return
    const move = plainDraft() === "" && !draft.attachments.length && !draft.imReply
    if (move && draft.text) context.getThreadActions(threadId).setDraftInput(draft.text)
    drafts.edit(key, { imMembers: undefined, projectPostVersion: undefined, ...(move ? { text: "" } : {}) })
    if (!move && (draft.text || draft.attachments.length)) toast.info("群草稿已保留，下次发群时可以继续编辑。")
  }

  const search = client.im?.searchGroupMembers
  const action = group && search && client.im?.sendConversation &&
    <ProjectMentionButton key={JSON.stringify([group.id, group.bindingVersion])} group={group} search={search} start={start} />
  const saveMode = client.im?.setPublicationMode
  const mode = group && configurablePublicationMode(group, !!saveMode, true)
  const sendAction = group && channelHint && client.im?.sendConversation &&
    <BotGroupAudienceMenu conversation={group} mode={mode} intent="app" channelHint={channelHint}
      onToggleOnce={group.bindingVersion ? () => start() : undefined}
      onChange={async value => {
        if (!saveMode || value === mode) return
        try { await saveMode(group.botId, group.id, value) }
        catch (error) { toast.error(botErrorMessage(error)) }
      }} />
  return { active, action, sendAction, cancel }
}

function ProjectMentionButton({ group, search, start }: {
  group: BotImConversation
  search: NonNullable<BotImClient["searchGroupMembers"]>
  start(members: BotImGroupMember[]): void
}) {
  const anchor = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [members, setMembers] = useState<BotImGroupMember[]>([])
  return <div ref={anchor} className="bot-im-compose-actions">
    <ImGroupMemberPicker anchor={anchor} bindingId={group.id} search={search} selected={members}
      open={open} disabled={!group.connected || !group.bindingVersion}
      onOpenChange={value => { if (value) setMembers([]); setOpen(value) }}
      onChange={setMembers} onDone={() => start(members)} />
  </div>
}
