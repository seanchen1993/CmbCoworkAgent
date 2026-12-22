import { attachmentDisplayBlock, cleanUserAttachmentContentForDisplay, maskFramedAttachmentBodies } from "../../../shared/user-attachment-display"
import { parseBotMessageReply } from "../../../shared/bots/message-reply"
import { botTaskGroupId, usesBotAttachmentLayout, type BotDefinition, type BotTask } from "../../../shared/bots/contracts"
import { projectVisibleChatSearchContent } from "../../../shared/chat-search-visible-content"
import { projectMarkdownVisibleText } from "../../../shared/markdown-visible-text"
import type { ThreadStateSummary } from "./thread-context"
import { BOT_REPLY_FILES_PREFIX } from "../../../shared/bots/file-delivery"
import { stripSkillUseBlockForDisplay } from "../../../shared/skill-use-block"
import { botWorkResultLabel } from "../../../shared/bots/work-result"

export const BOT_TASK_STATE_LABELS: Record<BotTask["state"], string> = {
  queued: "等待执行",
  running: "正在处理",
  waiting_user: "等待你确认",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已停止",
  interrupted: "已中断",
  superseded: "已由新消息接续",
  outcome_unknown: "需要核对结果"
}

/** Background work outlives the launching Bot turn; reuse the Runtime's sidebar summary. */
export function botConversationState(
  tasks: readonly BotTask[],
  summary?: Pick<
    ThreadStateSummary,
    "hasPendingApproval" | "hasPendingUserInput" | "workflowRunning" | "hasRunningCoordinatorWorker"
  >,
  nativeCommandRunning = false
): "waiting_user" | "running" | "queued" | null {
  if (
    summary?.hasPendingApproval ||
    summary?.hasPendingUserInput ||
    tasks.some((task) => task.state === "waiting_user")
  )
    return "waiting_user"
  if (
    nativeCommandRunning ||
    summary?.workflowRunning ||
    summary?.hasRunningCoordinatorWorker ||
    tasks.some((task) => task.state === "running")
  )
    return "running"
  return tasks.some((task) => task.state === "queued") ? "queued" : null
}

/** Transport confirmation is an HTTP receipt, not completion of the answer. */
export function botAttachmentProgress(task?: BotTask): string | undefined {
  if (task?.state !== "running" || task.origin.kind !== "user") return
  const { attachmentDelivery, attachmentDeliveryConfirmed, attachmentTransport,
    attachmentTargetTaskId, imageAdmission } = task.origin
  if (!attachmentDelivery || attachmentTargetTaskId || imageAdmission === "withdrawn") return
  if (attachmentDeliveryConfirmed) return "正在生成回复"
  if (attachmentTransport === "started") return "正在等待模型响应"
  return attachmentTransport ? undefined : "正在准备附件"
}

/** A freshly submitted task passes through queued before the scheduler first
 * runs. Only advertise a queue after the send returns or on a restored draft. */
export function botVisualAdmissions(
  tasks: readonly BotTask[],
  threadId: string,
  receipts: ReadonlyMap<string, "queued" | "admitting">,
  sending: ReadonlySet<string>
) {
  const states = new Map(receipts)
  for (const task of tasks) {
    if (task.threadId !== threadId) continue
    if (task.origin.kind !== "user" || task.origin.imageAdmission !== "pending")
      states.delete(task.requestId)
    else if (task.state === "queued") {
      if (!sending.has(task.requestId)) states.set(task.requestId, "queued")
    } else if (task.state === "running" || task.state === "waiting_user")
      states.set(task.requestId, "admitting")
    else states.delete(task.requestId)
  }
  return states
}

/** File scans follow settled turns, not token updates or unrelated Bot activity. */
export function botFileRefreshKey(tasks: readonly BotTask[]): string {
  return tasks
    .filter((task) => !["queued", "running", "waiting_user"].includes(task.state))
    .map((task) => `${task.id}:${task.state}:${task.updatedAt}`)
    .join("|")
}

export function botTaskPreview(task: BotTask): string {
  if (task.origin.kind === "work_result")
    return botWorkResultLabel(task.origin.executionState) + " · " + task.origin.workTitle
  let text = task.message
  if (task.origin.kind === "user" && task.origin.replyTo)
    text = parseBotMessageReply(text)?.message ?? text
  if (task.origin.kind === "user") {
    if (usesBotAttachmentLayout(task.origin))
      return projectVisibleChatSearchContent("user", [attachmentDisplayBlock(text)]).replace(/\s+/g, " ").trim()
    text = maskFramedAttachmentBodies(text)
    text = stripSkillUseBlockForDisplay(text)?.rest ?? text
    // Snapshots are bounded before reaching the UI: their final attachment may be partial.
    const opening = text.lastIndexOf("<attachment ")
    if (opening > text.lastIndexOf("</attachment>")) {
      const name = /^<attachment\s+filename="([^"]*)"/.exec(text.slice(opening))?.[1]
      text = text.slice(0, opening) + (name ? `<attachment filename="${name}"></attachment>` : "")
    }
    return projectMarkdownVisibleText(
      projectVisibleChatSearchContent("user", cleanUserAttachmentContentForDisplay(text))
    ).text
      .replace(/\s+/g, " ")
      .trim()
  }
  if (task.origin.kind === "bot" && !task.origin.expectsReply) {
    const prefix = `${task.origin.fromBotName ?? "其他 Bot"} 的协作任务已结束（`
    if (text.startsWith(prefix)) {
      const end = text.indexOf("）。\n", prefix.length)
      if (end >= 0) text = text.slice(end + 3)
    }
    const appendix = text.indexOf(BOT_REPLY_FILES_PREFIX)
    if (appendix >= 0) text = text.slice(0, appendix)
    text = `${task.origin.fromBotName ?? "其他 Bot"}：${text}`
  }
  return projectMarkdownVisibleText(text).text
}

/** Private conversation controls must never display or cancel a member's group work. */
export function privateBotTasksByBot(
  bots: readonly BotDefinition[],
  tasks: readonly BotTask[]
): Map<string, BotTask[]> {
  const threads = new Map(bots.map((bot) => [bot.id, bot.threadId]))
  const result = new Map<string, BotTask[]>()
  for (const task of tasks) {
    if (botTaskGroupId(task) || threads.get(task.botId) !== task.threadId) continue
    const entries = result.get(task.botId) ?? []
    entries.push(task)
    result.set(task.botId, entries)
  }
  return result
}
