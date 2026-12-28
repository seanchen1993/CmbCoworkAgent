import { useState } from "react"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotClient, BotTask } from "../../../../shared/bots/contracts"
import type { BotImConversation } from "../../../../shared/bots/im-channel"

/** A connected main chat can share a thread with the group. Scope controls to the binding. */
export function useImGroupExecution(
  client: BotClient,
  conversation: BotImConversation | undefined,
  tasks: BotTask[],
  appView: boolean,
  backgroundBusy: boolean,
  setError: (error: string | null) => void
) {
  const [stoppingId, setStoppingId] = useState<string>()
  const groupTasks = conversation ? tasks.filter(
    (task) =>
      ((task.mockSource?.transport === "im" && task.mockSource.bindingId === conversation.id) ||
        (appView && (task.origin.kind === "user" || task.origin.kind === "mock") &&
          task.origin.appGroupBindingId === conversation.id && task.threadId === conversation.threadId)) &&
      task.botId === conversation.botId &&
      !task.workId &&
      !("rootWorkId" in task.origin && task.origin.rootWorkId)
  ) : []
  const activeTasks = groupTasks.filter((task) =>
    ["queued", "running", "waiting_user"].includes(task.state)
  )
  const stopping = !!conversation && stoppingId === conversation.id
  const stop = async () => {
    if (!conversation || stopping || !client.im?.stopConversation) return
    setStoppingId(conversation.id)
    setError(null)
    try {
      await client.im.stopConversation(conversation.botId, conversation.id)
    } catch (cause) {
      setError(botErrorMessage(cause))
    } finally {
      setStoppingId(id => id === conversation.id ? undefined : id)
    }
  }
  const status = backgroundBusy || activeTasks.some(task => task.state === "running")
    ? "正在处理"
    : activeTasks.some(task => task.state === "waiting_user") ? "等待你处理" : "等待执行"
  const execution = conversation && client.im?.stopConversation && (backgroundBusy || activeTasks.length > 0)
    ? { label: "停止群内执行", status, stopping, stop }
    : undefined
  return { groupTasks, activeTasks, execution, stop }
}
