import type { BotClient } from "../../../../shared/bots/contracts"
import type {
  BotBoardClient,
  BotBoardWorkItem,
  BotBoardWorkOperation,
  BotBoardWorkSummary,
  BotProjectConfig,
  BotWorkQuestion
} from "../../../../shared/bots/work"
import { isBotRoutineSilent } from "../../../../shared/bots/routine-silence"
import { projectCoordinatorTranscriptNoise } from "../../../../shared/internal-notification-turn"
import { isVisibleTranscriptMessage } from "../../../../shared/transcript-visibility"
import type { Message, UserInputResponse } from "@/types"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import { buildManagedSessionPreview } from "@/lib/managed-session-preview"
import { hasUnfinishedBoardExecution, isAgedChatWork } from "./board-format"

export const EMPTY_BOARD_PREFERENCES = { search: "", hideChatOrigin: false, selectedWorkId: null as string | null }

export type BoardPreferences = typeof EMPTY_BOARD_PREFERENCES

export function boardCreationState(projectId: string | undefined, config: BotProjectConfig | null | undefined, deleted = false) {
  if (!projectId) return "ready"
  if (deleted) return "unavailable"
  if (config === undefined) return "loading"
  return config ? "ready" : "bind"
}

export function splitBoardColumn(items: BotBoardWorkSummary[], hideChatOrigin: boolean, now = Date.now()) {
  const visible: BotBoardWorkSummary[] = []
  const aged: BotBoardWorkSummary[] = []
  for (const work of items) {
    if (hideChatOrigin && work.taskOriginKind === "chat") continue
    if (work.boardStatus === "in_progress" && work.pendingApprovalRequestId == null &&
        !hasUnfinishedBoardExecution(work) && isAgedChatWork(work, now)) aged.push(work)
    else visible.push(work)
  }
  return { visible, aged }
}

export async function completeAgedBoardWorks(board: Pick<BotBoardClient, "batchComplete">, aged: BotBoardWorkSummary[]) {
  let completed = 0
  let skipped = 0
  for (let index = 0; index < aged.length; index += 100) {
    const result = await board.batchComplete({
      workIds: aged.slice(index, index + 100).map(work => work.id),
      operationId: crypto.randomUUID()
    })
    completed += result.completedIds.length
    skipped += result.skippedIds.length
  }
  return { completed, skipped }
}

export function taskDraftFields(title: string, goal: string, botId: string, projectId?: string) {
  if (!title.trim()) return { error: "请填写任务标题。" } as const
  if (!goal.trim()) return { error: "请填写目标说明。" } as const
  if (!projectId && !botId) return { error: "请选择负责 Bot。" } as const
  return { input: { title: title.trim(), goal: goal.trim(), ...(projectId ? { projectId } : { botId }) } } as const
}

export type OpenWorkThread = (work: BotBoardWorkItem, target?: "execution" | "parent") => void

export function openBoardExecution(work: BotBoardWorkItem, open: OpenWorkThread): void {
  if (work.threadInitialized) open(work)
}

export function boardOperation(work: Pick<BotBoardWorkItem, "id" | "version">): BotBoardWorkOperation {
  return { workId: work.id, expectedVersion: work.version, operationId: crypto.randomUUID() }
}

export async function readBoardQuestion(
  client: Pick<BotClient, "board" | "works">, workId: string, botId: string, requestId?: string
): Promise<BotWorkQuestion | null> {
  if (client.board?.pendingQuestion) return client.board.pendingQuestion(workId)
  const interactions = await client.works?.pendingQuestions?.(botId)
  return interactions?.find((item): item is BotWorkQuestion => item.kind === "question" && item.workId === workId &&
    (!requestId || item.request.requestId === requestId)) ?? null
}

export async function answerBoardQuestion(
  client: Pick<BotClient, "board" | "works">, work: Pick<BotBoardWorkItem, "id" | "botId">,
  taskId: string, response: UserInputResponse
): Promise<void> {
  if (client.board?.answerQuestion) return client.board.answerQuestion(work.id, taskId, response)
  if (client.works?.answerQuestion) return client.works.answerQuestion(work.botId, taskId, response)
  throw new Error("无法提交回答。")
}

export async function sendBoardProgress(
  question: BotWorkQuestion | null, message: string, answerQuestion: (response: UserInputResponse) => Promise<void>,
  postComment: () => Promise<BotBoardWorkItem>
): Promise<string> {
  if (question?.request.questions.length === 1) {
    const questionId = question.request.questions[0].id
    await answerQuestion({ requestId: question.request.requestId,
      answers: { [questionId]: { type: "other", questionId, text: message } } })
    return "回答已提交。"
  }
  const result = await postComment()
  return result.blockedInfo?.kind === "user_input"
    ? "评论已排队。回答当前问题后，Bot 会继续处理。"
    : "评论已发送。"
}

export const BOARD_COMMENT_HISTORY_LIMIT = 20

export function projectBoardCommentHistory(messages: Message[]) {
  const publicMessages = messages.flatMap(message => {
    if ((message.role !== "user" && message.role !== "assistant") || message.subagent_tool_call_id ||
        !isVisibleTranscriptMessage(message.role, message.content)) return []
    const visible = projectCoordinatorTranscriptNoise(message.role, message.content, message.tool_calls)
    return visible.hidden ? [] : [visible.contentChanged ? { ...message, content: visible.contentText } : message]
  })
  return buildManagedSessionPreview(publicMessages, BOARD_COMMENT_HISTORY_LIMIT).flatMap(message => {
    const content = splitBotInlineReasoning(message.content).body
    if (!content.trim() || (message.role === "assistant" && isBotRoutineSilent(content))) return []
    return [{ ...message, content }]
  })
}
