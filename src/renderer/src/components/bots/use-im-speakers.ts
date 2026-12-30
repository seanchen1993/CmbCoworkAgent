import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation } from "../../../../shared/bots/im-channel"
import { imSpeakerDirectory, onImMemberRoles } from "@/lib/bot-im-speakers"

/** Bind to an explicitly displayed group. A Bot's other bindings never supply a speaker. */
export function useImSpeakers(client: BotClient, conversation?: BotImConversation) {
  const bindingId = conversation?.state === "active" && !conversation.spaceProjectId &&
    conversation.contextMode !== "reuse_bot_thread" ? conversation.id : undefined
  const bindingVersion = conversation?.bindingVersion
  const revision = conversation?.memberRevision
  const scope = useMemo(() => {
    const lookup = client.im?.groupSpeakers
    if (!bindingId || !bindingVersion || !lookup) return
    const directory = imSpeakerDirectory(ids => lookup(bindingId, bindingVersion, ids))
    return { client, bindingId, bindingVersion, directory, connected: conversation?.connected }
  }, [client, bindingId, bindingVersion, conversation?.connected])

  useEffect(() => {
    if (!scope) return
    return onImMemberRoles(change => {
      if (change.bindingId === scope.bindingId && change.bindingVersion === scope.bindingVersion)
        scope.directory.setRoles(change.memberRef, change.roles)
    })
  }, [scope])
  useEffect(() => { scope?.directory.refresh() }, [scope, revision])
  return scope
}

export type SpeakerScope = ReturnType<typeof useImSpeakers>

export function useImSpeaker(scope: SpeakerScope, id?: string) {
  const directory = scope?.directory
  return useSyncExternalStore(
    useCallback((update: () => void) => directory && id
      ? directory.subscribe(id, update) : () => {}, [directory, id]),
    () => directory?.read(id), () => undefined
  )
}
