import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotFeatureSession } from "../../../../shared/bots/feature"
import type {
  BotBoardClient,
  BotBoardWorkItem,
  BotBoardWorkOperation,
  BotBoardWorkSummary,
  BotProjectConfig,
  BotWorkFeatureSnapshot,
  BotWorkQuestion
} from "../../../../shared/bots/work"
import type { ManagedRunModelSelection } from "../../../../shared/managed-run-model"
import { isBotRoutineSilent } from "../../../../shared/bots/routine-silence"
import { projectCoordinatorTranscriptNoise } from "../../../../shared/internal-notification-turn"
import { isVisibleTranscriptMessage } from "../../../../shared/transcript-visibility"
import type { Message, UserInputResponse } from "@/types"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import { buildManagedSessionPreview } from "@/lib/managed-session-preview"
import { hasUnfinishedBoardExecution, isAgedChatWork } from "./board-format"

export interface BoardPreferences {
  search: string
  hideChatOrigin: boolean
  selectedWorkId: string | null
  showClosedColumns?: boolean
}

export const EMPTY_BOARD_PREFERENCES: BoardPreferences = {
  search: "",
  hideChatOrigin: false,
  selectedWorkId: null,
  showClosedColumns: false
}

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

export const NEW_FEATURE_SESSION_TARGET = "__new__"

export const FEATURE_SESSION_PHASE_LABELS: Record<BotFeatureSession["phase"], string> = {
  idle: "空闲",
  running: "执行中",
  question: "待回答",
  approval: "待审批",
  decision: "待项目确认",
  interrupted: "已中断",
  failed: "执行失败",
  unavailable: "不可用",
  unknown: "状态暂不可用"
}

export const FEATURE_MODEL_OPTIONS: ReadonlyArray<{ value: ManagedRunModelSelection; label: string }> = [
  { value: "default", label: "默认模型" },
  { value: "ultra", label: "Pro 模型" },
  { value: "idle-ultra", label: "闲时模型" }
]

const PRIORITY_FEATURE_SESSION_PHASES = new Set<BotFeatureSession["phase"]>([
  "running",
  "question",
  "approval",
  "decision"
])

export function isFeatureBoardWork(work: Pick<BotBoardWorkSummary, "projectId" | "featureSlug">): boolean {
  return Boolean(work.projectId && work.featureSlug)
}

export function mergeFeatureSnapshot(
  work: Pick<BotBoardWorkSummary, "projectId" | "featureSlug" | "featureSnapshot">,
  detail?: BotWorkFeatureSnapshot | null
): BotWorkFeatureSnapshot | null {
  if (!work.projectId || !work.featureSlug) return null
  const projected = work.featureSnapshot ?? null
  const current = projected && (!detail || projected.updatedAt >= detail.updatedAt) ? projected : detail
  return {
    projectId: work.projectId,
    slug: work.featureSlug,
    attentions: current?.attentions ?? [],
    updatedAt: current?.updatedAt ?? 0,
    ...current,
    title: detail?.title ?? current?.title,
    sessions: detail?.sessions ?? current?.sessions
  }
}

export function resolveDefaultFeatureTargetThreadId(
  snapshot: Pick<BotWorkFeatureSnapshot, "managedRun" | "sessions"> | null | undefined
): string {
  const managed = snapshot?.managedRun
  if (managed?.status === "running" && managed.currentThreadId) {
    return managed.currentThreadId
  }
  const sessions = (snapshot?.sessions ?? []).filter(session => session.phase !== "unavailable")
  if (!sessions.length) return NEW_FEATURE_SESSION_TARGET
  const priority = sessions.find(session => PRIORITY_FEATURE_SESSION_PHASES.has(session.phase))
  return priority?.threadId ?? sessions[0].threadId
}

export function resolveEffectiveFeatureTarget(
  snapshot: Pick<BotWorkFeatureSnapshot, "managedRun" | "sessions"> | null | undefined,
  selectedThreadId?: string | null
): { targetThreadId: string; locked: boolean } {
  const managed = snapshot?.managedRun
  if (managed?.status === "running") {
    return {
      targetThreadId: managed.currentThreadId ?? resolveDefaultFeatureTargetThreadId(snapshot),
      locked: true
    }
  }
  if (selectedThreadId === NEW_FEATURE_SESSION_TARGET) {
    return { targetThreadId: NEW_FEATURE_SESSION_TARGET, locked: false }
  }
  const sessions = (snapshot?.sessions ?? []).filter(session => session.phase !== "unavailable")
  if (selectedThreadId && sessions.some(session => session.threadId === selectedThreadId)) {
    return { targetThreadId: selectedThreadId, locked: false }
  }
  return { targetThreadId: resolveDefaultFeatureTargetThreadId(snapshot), locked: false }
}

export function resolveFeatureOpenThreadId(
  snapshot: Pick<BotWorkFeatureSnapshot, "managedRun" | "sessions" | "attentions"> | null | undefined
): string | undefined {
  if (!snapshot) return undefined
  const managed = snapshot.managedRun
  if (managed?.status === "running" && managed.currentThreadId) return managed.currentThreadId
  const sessions = (snapshot.sessions ?? []).filter(session => session.phase !== "unavailable")
  const priority = sessions.find(session => PRIORITY_FEATURE_SESSION_PHASES.has(session.phase))
  if (priority) return priority.threadId
  if (sessions[0]) return sessions[0].threadId
  if (managed?.currentThreadId) return managed.currentThreadId
  return snapshot.attentions?.find(attention => Boolean(attention.threadId))?.threadId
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
