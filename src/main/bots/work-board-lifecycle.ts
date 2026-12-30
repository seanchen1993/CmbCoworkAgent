import { createHash } from "node:crypto"
import { z } from "zod"
import { BotError, type BotTask, type BotTaskState } from "../../shared/bots/contracts"
import type {
  BotBoardCorrection, BotBoardBatchCompleteInput, BotBoardBatchCompleteResult, BotBoardCommentInput,
  BotBoardControlFeatureInput, BotBoardStartWorkInput, BotBoardWorkItem, BotBoardWorkMeta, BotBoardWorkOperation,
  BotWorkBlockedInfo, BotWorkCompletionRule, BotWorkItem, BotWorkLastCheck, BotWorkOutcomeReport, CreateBotDraftWorkInput
} from "../../shared/bots/work"
import type { BotStore, PendingWorkUpdate } from "./store"
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"
import { isBotRoutineSilent } from "../../shared/bots/routine-silence"
import { isBoardCommentTurn, needsBoardResponse } from "./work-result-settlement"
import { matchesBoardExecution } from "./work-update-policy"

export interface BotWorkCompletionVerificationResult {
  verified: boolean
  reason?: string
  evidence?: string
}
export type BotWorkCompletionVerifier = (ctx: {
  work: BotWorkItem
  task: BotTask
  rule: BotWorkCompletionRule
  reportedSummary: string
  reportedEvidence?: string
}) => Promise<BotWorkCompletionVerificationResult> | BotWorkCompletionVerificationResult

export type { BotBoardProject } from "../../shared/bots/work"

const identifier = z.string().trim().min(1).max(512)
const operation = z.object({
  workId: identifier, operationId: identifier, expectedVersion: z.number().int().positive()
})
const metaFields = {
  title: z.string().trim().min(1).max(160).optional(),
  goal: z.string().trim().min(1).max(30000).optional(),
  syncToGroup: z.boolean().optional()
}
const metaSchema = z.object(metaFields).strict()
const draftSchema = z.object({
  ...metaFields, title: metaFields.title.unwrap(), goal: metaFields.goal.unwrap(),
  requestKey: identifier, projectId: identifier.nullable().optional(), botId: identifier.optional(), featureSlug: identifier.nullable().optional()
}).strict()

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new BotError("INVALID_INPUT", "任务看板参数无效")
  return result.data
}

export function parseBoardDraft(input: unknown): CreateBotDraftWorkInput {
  const draft = parse(draftSchema, input)
  if (!draft.projectId && !draft.botId) throw new BotError("INVALID_INPUT", "请选择负责 Bot")
  return draft
}

const modelSelectionSchema = z.enum(["default", "ultra", "idle-ultra"])
const featureOptionsSchema = z.object({
  workspacePath: z.string().trim().min(1).optional(),
  scheduledAt: z.string().trim().min(1).optional(),
  threadId: identifier.optional(),
  modelSelection: modelSelectionSchema.optional(),
  message: z.string().trim().min(1).max(30000).optional()
}).strict()

export function parseBoardOperation(input: unknown): BotBoardWorkOperation {
  return parse(operation.strict(), input)
}
export function parseBoardStartWork(input: unknown): BotBoardStartWorkInput {
  return parse(operation.extend({ featureStart: featureOptionsSchema.extend({ mode: z.enum(["manage", "session"]) }).optional() }).strict(), input)
}
export function parseBoardCorrection(input: unknown): BotBoardCorrection {
  return parse(z.union([
    operation.extend({ status: z.literal("blocked"), reason: z.string().trim().min(1).max(1000) }).strict(),
    operation.extend({ status: z.enum(["in_progress", "in_review"]) }).strict()
  ]), input)
}
export function parseBoardComment(input: unknown): BotBoardCommentInput {
  return parse(operation.extend({
    message: z.string().trim().min(1).max(30000),
    targetThreadId: identifier.optional(),
    keepBlocked: z.boolean().optional(),
    questionOnly: z.boolean().optional()
  }).strict(), input)
}
export function parseBoardControlFeature(input: unknown): BotBoardControlFeatureInput {
  return parse(operation.extend({
    ...featureOptionsSchema.shape,
    action: z.enum(["manage", "session", "stop", "interrupt"])
  }).strict(), input)
}
export function parseBoardMeta(input: unknown) {
  return parse(operation.extend({ meta: metaSchema }).strict(), input)
}
export function parseBoardBatchComplete(input: unknown): BotBoardBatchCompleteInput {
  const parsed = parse(z.object({ workIds: z.array(identifier).min(1).max(100), operationId: identifier }).strict(), input)
  return { ...parsed, workIds: [...new Set(parsed.workIds)] }
}
export function parseBoardRejection(input: unknown) {
  return parse(operation.extend({ feedback: z.string().trim().min(1).max(30000) }).strict(), input)
}

const vague = /^(?:完成|已完成|已通过|通过|成功|无|done|complete(?:d)?|success|approved|ok|n\/a)[.!。！\s]*$/i
function meaningful(value?: string): value is string {
  return Boolean(value?.trim() && !vague.test(value.trim()))
}

export class BotWorkBoardLifecycle {
  private readonly verifiers = new Map<string, BotWorkCompletionVerifier>()

  constructor(private readonly store: BotStore) {}

  registerCompletionVerifier(id: string, verifier: BotWorkCompletionVerifier): void {
    if (!id.trim() || this.verifiers.has(id)) throw new BotError("CONFLICT", "结单校验器标识无效或已注册")
    this.verifiers.set(id, verifier)
  }

  receipt<T>(action: string, input: BotBoardWorkOperation): T | undefined {
    return this.store.boardCommandReceipt<T>(`${action}:${input.operationId}`, input)
  }

  apply(
    action: string, input: BotBoardWorkOperation, change: (work: BotBoardWorkItem) => void
  ): BotBoardWorkItem {
    return this.store.boardCommand(`${action}:${input.operationId}`, input, () => {
      const work = this.store.getBoardWork(input.workId)
      if (work.version !== input.expectedVersion) throw new BotError("CONFLICT", "工作状态已变化，请刷新")
      if (work.deletionPending || work.deletionCommitted)
        throw new BotError("CONFLICT", "任务正在删除或已删除")
      if (work.featureSlug && ["cancel", "acceptReview", "rejectReview", "reopen"].includes(action))
        throw new BotError("CONFLICT", "特性卡状态由项目模式管理")
      change(work)
      return this.store.getBoardWork(work.id)
    })
  }

  startWork(input: BotBoardStartWorkInput): BotBoardWorkItem {
    return this.apply("start", input, work => {
      this.requireStatus(work, "todo")
      if (work.featureSlug) return
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "todo", "in_progress", { actor: "user" })
      this.enqueue(work, work.goal, "start", input.operationId)
    })
  }

  commentWork(input: BotBoardCommentInput): BotBoardWorkItem {
    return this.apply("comment", input, work => {
      const status = work.boardStatus
      if (status === "cancelled")
        throw new BotError("CONFLICT", "任务已取消，无法发送评论")
      if (work.featureSlug) return
      if (status === "todo")
        throw new BotError("CONFLICT", "请先启动任务，或直接编辑任务要求")
      if (status === "done")
        throw new BotError("CONFLICT", "请先重新打开任务")
      if (status === "blocked" && work.blockedInfo?.kind === "browser")
        throw new BotError("CONFLICT", "请先在上方完成或跳过浏览器接管")

      if ((input.questionOnly && status !== "in_review") || (input.keepBlocked && status !== "blocked"))
        throw new BotError("CONFLICT", "任务状态已变化，请刷新后重新提问")
      this.store.recordBoardComment(work.id, "user", "comment:" + input.operationId, input.message)
      // The queued user turn stays behind the original question until it is answered.
      if (status === "blocked" && work.blockedInfo?.kind !== "user_input" && !input.keepBlocked) {
        this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, status, "in_progress",
          { actor: "user", bumpEpoch: true, clearDispatchStop: true })
      } else if (status === "in_progress" && work.dispatchStopped) {
        this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, status, status,
          { clearDispatchStop: true })
      }
      this.enqueue(work, input.message, "comment", input.operationId, input)
    })
  }

  prepareControlFeatureWork(input: BotBoardControlFeatureInput): BotBoardWorkItem {
    return this.apply("controlFeature", input, work => {
      if (!work.projectId || !work.featureSlug)
        throw new BotError("CONFLICT", "仅特性卡支持此操作")
      if (work.boardStatus === "cancelled") throw new BotError("CONFLICT", "任务已取消，无法操控特性")
    })
  }

  updateBoardWorkMeta(input: BotBoardWorkOperation & { meta: BotBoardWorkMeta }): BotBoardWorkItem {
    return this.apply("meta", input, work => {
      const meta = input.meta
      if (work.featureSlug && meta.title !== undefined)
        throw new BotError("CONFLICT", "特性名称由项目模式管理")
      if (work.boardStatus !== "todo" && !(work.featureSlug && work.boardStatus === "in_progress") && meta.goal !== undefined)
        throw new BotError("CONFLICT", "任务已启动，请通过新消息补充任务要求")
      this.store.updateBoardMetadata(work, meta)
    })
  }

  correctStatus(input: BotBoardCorrection): BotBoardWorkItem {
    return this.apply("correctStatus", input, work => {
      if (work.featureSlug) throw new BotError("CONFLICT", "特性卡状态由项目模式管理")
      this.requireIdle(work)
      const sinceAt = this.store.boardTimestamp()
      const options = { actor: "user" as const, bumpEpoch: true }
      if (input.status === "in_progress") {
        this.requireStatus(work, "blocked")
        if (work.blockedInfo?.kind === "user_input" || work.blockedInfo?.kind === "browser")
          throw new BotError("CONFLICT", "请先处理当前问题或浏览器接管")
        this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "blocked", "in_progress",
          { ...options, clearDispatchStop: true })
        return
      }
      this.requireStatus(work, "in_progress")
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", input.status,
        input.status === "blocked"
          ? { ...options, blocked: { kind: "business", reason: input.reason, sinceAt } }
          : { ...options, review: { kind: "delivery", sinceAt,
              summary: work.lastCheck?.summary ?? work.latestComment?.summary ?? work.resultConclusion?.summary } })
    })
  }

  private requireIdle(work: BotBoardWorkItem): void {
    if (this.store.boardWorkPending(work)) throw new BotError("CONFLICT", "请先处理待办或停止当前执行")
  }

  completeWorkManually(input: BotBoardWorkOperation, pending: boolean): BotBoardWorkItem {
    return this.apply("complete", input, work => this.complete(work, pending))
  }

  batchCompleteReceipt(input: BotBoardBatchCompleteInput): BotBoardBatchCompleteResult | undefined {
    return this.store.boardCommandReceipt(`batchComplete:${input.operationId}`, input)
  }

  batchComplete(input: BotBoardBatchCompleteInput, idleVersions: ReadonlyMap<string, number>): BotBoardBatchCompleteResult {
    return this.store.boardCommand(`batchComplete:${input.operationId}`, input, () => {
      const result: BotBoardBatchCompleteResult = { completedIds: [], skippedIds: [] }
      for (const workId of input.workIds) {
        const version = idleVersions.get(workId)
        try {
          if (version !== undefined) {
            const work = this.store.getBoardWork(workId)
            if (work.version === version && !work.deletionPending && !work.deletionCommitted) {
              this.complete(work, false)
              result.completedIds.push(workId)
              continue
            }
          }
        } catch (error) {
          if (!(error instanceof BotError) || (error.code !== "NOT_FOUND" && error.code !== "CONFLICT")) throw error
        }
        result.skippedIds.push(workId)
      }
      return result
    })
  }

  private complete(work: BotBoardWorkItem, pending: boolean): void {
    if (work.featureSlug) throw new BotError("CONFLICT", "特性卡状态由项目模式管理")
    this.requireStatus(work, "in_progress")
    if (pending || this.store.boardWorkPending(work))
      throw new BotError("CONFLICT", "请先处理待办或停止当前执行后再完成工作")
    this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", "done", { actor: "user", bumpEpoch: true })
  }

  acceptWorkReview(input: BotBoardWorkOperation): BotBoardWorkItem {
    return this.apply("acceptReview", input, work => {
      this.requireDeliveryReview(work)
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_review", "done", { actor: "user", bumpEpoch: true })
    })
  }

  rejectWorkReview(input: BotBoardWorkOperation & { feedback: string }): BotBoardWorkItem {
    return this.apply("rejectReview", input, work => {
      this.requireDeliveryReview(work)
      this.store.recordBoardComment(work.id, "user", "reject:" + input.operationId, input.feedback)
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_review", "in_progress",
        { actor: "user", bumpEpoch: true, clearDispatchStop: true })
      this.enqueue(work, input.feedback, "reject", input.operationId)
    })
  }

  reopenWork(input: BotBoardWorkOperation): BotBoardWorkItem {
    return this.apply("reopen", input, work => {
      this.requireStatus(work, "done")
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "done", "in_progress",
        { actor: "user", bumpEpoch: true, clearDispatchStop: true })
    })
  }

  cancelWork(input: BotBoardWorkOperation): BotBoardWorkItem {
    return this.apply("cancel", input, work => {
      if (work.boardStatus === "done" || work.boardStatus === "cancelled")
        throw new BotError("CONFLICT", "只能取消未结单的任务")
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, work.boardStatus, "cancelled", { actor: "user", bumpEpoch: true })
      this.store.cancelBoardQueue(work)
    })
  }

  private enqueue(work: BotBoardWorkItem, message: string, action: string, operationId: string, comment?: BotBoardCommentInput): void {
    const key = createHash("sha256").update(operationId).digest("hex")
    this.store.enqueue({ botId: work.botId, workId: work.id, message,
      requestId: action === "start" ? `work-start-${work.id}` : `board-${action}-${key}` },
      { kind: "user", ...(comment && { boardComment: true as const }),
        ...(comment?.keepBlocked && { keepBlocked: true as const }),
        ...(comment?.questionOnly && { questionOnly: true as const }) })
  }

  private requireStatus(work: BotBoardWorkItem, expected: BotBoardWorkItem["boardStatus"]): void {
    if (work.boardStatus !== expected) throw new BotError("CONFLICT", "任务当前状态不支持此操作")
  }

  private requireDeliveryReview(work: BotBoardWorkItem): void {
    this.requireStatus(work, "in_review")
    this.requireIdle(work)
    if (!work.reviewInfo) throw new BotError("CONFLICT", "当前任务没有待验收交付")
  }

  workForSettlement(task: BotTask): BotBoardWorkItem | undefined {
    const workId = task.workId ?? (task.origin.kind === "work_result" ? task.origin.workId : undefined)
    if (!workId || task.claimedBoardEpoch == null) return
    const work = this.store.boardSettlementWork(workId, task.botId)
    return work && matchesBoardExecution(task, work) ? work : undefined
  }

  async verifyCompletion(task: BotTask, report: BotWorkOutcomeReport | undefined) {
    const work = this.workForSettlement(task)
    const rule = work?.completionRule
    if (!work || !rule || work.completionPolicy !== "auto_on_criteria" || report?.status !== "complete_request") return
    const id = rule.verifierId ?? (rule.kind === "feature_all_done" ? rule.kind : undefined)
    const verifier = id && this.verifiers.get(id)
    if (!verifier) return
    if (!meaningful(report.summary) || !meaningful(report.evidence))
      return { verified: false, reason: "结单申请缺少明确结论或依据" }
    try {
      return await verifier({ work, task, rule, reportedSummary: report.summary, reportedEvidence: report.evidence })
    } catch {
      return { verified: false, reason: "本轮结单核验失败，请查看核查记录" }
    }
  }

  settle(
    task: BotTask, state: BotTaskState, now: number, report?: BotWorkOutcomeReport,
    options: { attachments?: BotBoardWorkItem["attachments"]; reviewPending?: boolean;
      updateNote?: PendingWorkUpdate["updateNote"]; answer?: string; boardComment?: boolean
      error?: string | null; verification?: BotWorkCompletionVerificationResult; runtimePending?: boolean } = {}
  ): void {
    const work = this.workForSettlement(task)
    if (!work) return
    const { reviewPending, verification, runtimePending, error } = options
    const transition = (to: BotBoardWorkItem["boardStatus"], fields?: {
      lastCheck?: BotWorkLastCheck
      blocked?: BotWorkBlockedInfo
      review?: NonNullable<BotBoardWorkItem["reviewInfo"]>
    }) => this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, work.boardStatus, to,
      { ...fields, actor: state === "completed" ? "bot" : "system" })
    if (state === "failed" || state === "interrupted" || state === "outcome_unknown") {
      if (work.boardStatus === "in_review" || work.boardStatus === "blocked") return
      const summary = error || "执行未正常结束，请检查已有结果"
      const keepLastCheck = state === "failed" && (work.lastCheck?.lastSuccessAt != null ||
        (task.origin.kind === "schedule" && task.origin.taskWakeup?.mode === "check_in"))
      transition("blocked", {
        blocked: { kind: state === "failed" ? "execution_failed" : state, reason: summary, sinceAt: now },
        ...(keepLastCheck ? {
          lastCheck: { checkedAt: now, status: "failed", summary, lastSuccessAt: work.lastCheck?.lastSuccessAt }
        } : {})
      })
      return
    }
    if (state !== "completed") return
    // Keep attachments on their reply independently of permission to change the review.
    if (options.attachments?.length && !reviewPending && !task.mockSource && !work.featureSlug &&
        (work.boardStatus === "in_progress" || work.boardStatus === "in_review" ||
          (work.boardStatus === "blocked" && isBoardCommentTurn(task))) &&
        ((work.taskOriginKind === "manual" && ["user", "schedule", "notification"].includes(task.origin.kind)) ||
          (work.taskOriginKind === "chat" && isBoardCommentTurn(task))))
      this.store.saveBoardAttachments(task.id, options.attachments)
    if (!report) {
      // Preserve the final answer without inferring a status or duplicating a posted comment.
      if (!reviewPending && !options.boardComment && needsBoardResponse(task, work)) {
        const answer = splitBotInlineReasoning(options.answer ?? "").body.trim()
        const body = answer && !isBotRoutineSilent(answer) ? answer :
          options.attachments?.length ? "已交付文件" : ""
        if (body)
          this.store.recordWorkUpdateNote(task, { key: "answer", body: body.length <= 30000 ? body :
            body.slice(0, 29970) + "\n\n…其余内容见完整对话。" }, false)
      }
      return
    }
    // Older executions had separate status and comment tools. A submitted result
    // still needs one visible note when the comment tool was omitted.
    const note = options.updateNote ?? (task.legacyWorkUpdates && !options.boardComment &&
      report.status === "in_review" && needsBoardResponse(task, work)
      ? { key: "answer", body: report.summary } : undefined)
    const explicitProgress = note && task.origin.kind !== "schedule"
    const check: BotWorkLastCheck = {
      checkedAt: now, summary: verification?.reason || report.summary,
      status: verification?.verified === false || report.status === "blocked" ? "failed"
        : report.waitingExternal ? "waiting_external"
        : report.status === "in_review" || report.status === "complete_request" ? "ready_for_review"
        : report.evidence || explicitProgress ? "progressed" : "unchanged",
      ...(verification?.evidence || report.evidence ? { evidence: verification?.evidence || report.evidence } : {}),
      ...(report.waitingOn ? { waitingOn: report.waitingOn } : {}),
      ...(verification?.verified === false || report.status === "blocked"
        ? work.lastCheck?.lastSuccessAt == null ? {} : { lastSuccessAt: work.lastCheck.lastSuccessAt }
        : { lastSuccessAt: now })
    }
    // An unchanged check only refreshes the clock. An external wait gets a
    // single visible entry even if a later check rephrases the same wait.
    const previous = work.lastCheck
    const repeated = previous?.status === check.status && previous.waitingOn === check.waitingOn &&
      (check.status === "waiting_external" || previous.summary === check.summary)
    if (note && report.status !== "complete_request" &&
        (options.attachments?.length || report.status !== "in_progress" || (check.status !== "unchanged" && !repeated)))
      this.store.recordWorkUpdateNote(task, note, !!reviewPending)
    if (report.status === "blocked") {
      if (reviewPending) {
        this.store.recordBoardReviewIntent(task, "blocked", report.blockedReason || report.summary, report.actionHint)
        return
      }
      transition("blocked", { lastCheck: check, blocked: { kind: "business",
        reason: report.blockedReason || report.summary, actionHint: report.actionHint, sinceAt: now } })
      return
    }
    if (report?.waitingExternal || verification?.verified === false) {
      if (reviewPending && report?.waitingExternal) this.store.recordBoardReviewIntent(task, "waiting_external")
      transition("in_progress", { lastCheck: check })
      return
    }
    if (report?.status === "complete_request" && work.completionPolicy === "auto_on_criteria" && verification) {
      if (verification.verified && meaningful(verification.evidence ?? report.evidence) && !runtimePending &&
          !this.store.boardWorkPending(work, task.id)) {
        if (note) this.store.recordWorkUpdateNote(task, note, !!reviewPending)
        transition("done", { lastCheck: check })
      } else {
        transition("in_progress", { lastCheck: { ...check, status: "failed",
          summary: "结单条件尚未全部满足", lastSuccessAt: work.lastCheck?.lastSuccessAt } })
      }
      return
    }
    if (report.status === "complete_request") {
      transition("in_progress", { lastCheck: { ...check, status: "failed",
        summary: "未配置有效的完成校验器", lastSuccessAt: work.lastCheck?.lastSuccessAt } })
      return
    }
    if (report.status === "in_review") {
      if (reviewPending) {
        this.store.recordBoardReviewIntent(task, "ready_for_review", report.summary)
        return
      }
      const peerSubmission = this.store.peerSubmission(task, work)
      transition("in_review", { lastCheck: check, review: {
        kind: "delivery", summary: report.summary, sinceAt: now, ...(peerSubmission ? { peerSubmission } : {})
      } })
    } else {
      transition("in_progress", { lastCheck: check })
    }
  }
}
