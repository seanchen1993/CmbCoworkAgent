import { useCallback, useLayoutEffect, useRef } from "react"
import { toast } from "sonner"
import { botErrorMessage } from "@/lib/bot-error-message"
import { imDraftKey, useBotGroupDrafts } from "@/lib/bot-group-drafts"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotGroupComposerIntent, BotImConversation } from "../../../../shared/bots/im-channel"

export interface ImComposerTarget {
  conversation: BotImConversation
  intent: BotGroupComposerIntent
}

/** The transcript can be read-only while its separately owned IM composer accepts replies. */
export function useImGroupReply(client: BotClient, botId: string, threadId: string | null, target?: ImComposerTarget) {
  const group = target?.conversation
  const bindingId = group?.id
  const version = group?.bindingVersion
  const resolve = client.im?.messageReply
  const key = target && group?.state === "active" && group.botId === botId && group.threadId === threadId &&
    group.contextMode !== "reuse_bot_thread" && client.im?.sendConversation && resolve
    ? imDraftKey(client.hostId, group.id, target.intent) : null
  const selection = useRef(0)
  useLayoutEffect(() => () => { selection.current++ }, [key, version, botId, threadId])

  const select = useCallback(async (messageId: string) => {
    if (!key || !resolve || !bindingId) return
    const request = ++selection.current
    const before = useBotGroupDrafts.getState().drafts[key]
    if (before?.sending) return
    try {
      const quote = await resolve(botId, bindingId, messageId)
      if (request !== selection.current) return
      if (quote.bindingId !== bindingId || quote.threadId !== threadId ||
          (version !== undefined && quote.bindingVersion !== version) || quote.reply.id !== messageId)
        throw new Error("群会话已变化，请重新选择原消息。")
      const drafts = useBotGroupDrafts.getState()
      const current = drafts.drafts[key]
      // A completed send can already have cleared the request and reset the input.
      if (!current || current.sending) return
      if (current !== before) {
        toast.info("草稿已变化，请重新选择要引用的消息。")
        return
      }
      drafts.edit(key, { imReply: quote })
    } catch (error) {
      if (request === selection.current) toast.error(botErrorMessage(error, "无法引用原消息"))
    }
  }, [key, resolve, bindingId, version, botId, threadId])
  return key ? select : undefined
}
