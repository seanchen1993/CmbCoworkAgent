import { createHash } from "node:crypto"
import { z } from "zod"
import { BotError, type BotTask, type BotTaskState } from "../../shared/bots/contracts"
import type {
  BatchCreateFromFeaturesInput, BotBoardBatchCompleteInput, BotBoardBatchCompleteResult, BotBoardCommentInput,
  BotBoardControlFeatureInput, BotBoardStartWorkInput, BotBoardWorkItem, BotBoardWorkMeta, BotBoardWorkOperation,
  BotWorkBlockedInfo, BotWorkCompletionRule, BotWorkItem, BotWorkLastCheck, BotWorkOutcomeReport, CreateBotDraftWorkInput
} from "../../shared/bots/work"
import { isActiveFeatureConstraint } from "./feature-store"
import type { BotStore } from "./store"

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

export function parseBatchCreateFromFeatures(input: unknown): BatchCreateFromFeaturesInput {
  const parsed = parse(z.object({
    projectId: identifier, requestKey: identifier, slugs: z.array(identifier).min(1).max(100)
  }).strict(), input)
  return { ...parsed, slugs: [...new Set(parsed.slugs)] }
}

const modelSelectionSchema = z.enum(["default", "ultra", "idle-ultra"])
const featureStartSchema = z.object({
  mode: z.enum(["manage", "session"]),
  modelSelection: modelSelectionSchema.optional(),
  message: z.string().trim().min(1).max(30000).optional()
}).strict()

export function parseBoardOperation(input: unknown): BotBoardWorkOperation {
  return parse(operation.strict(), input)
}
export function parseBoardStartWork(input: unknown): BotBoardStartWorkInput {
  return parse(operation.extend({ featureStart: featureStartSchema.optional() }).strict(), input)
}
export function parseBoardComment(input: unknown): BotBoardCommentInput {
  return parse(operation.extend({
    message: z.string().trim().min(1).max(30000),
    targetThreadId: identifier.optional()
  }).strict(), input)
}
export function parseBoardControlFeature(input: unknown): BotBoardControlFeatureInput {
  return parse(operation.extend({
    action: z.enum(["manage", "session", "stop", "interrupt"]),
    modelSelection: modelSelectionSchema.optional(),
    threadId: identifier.optional(),
    message: z.string().trim().min(1).max(30000).optional()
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
      change(work)
      return this.store.getBoardWork(work.id)
    })
  }

  startWork(input: BotBoardStartWorkInput): BotBoardWorkItem {
    return this.apply("start", input, work => {
      this.requireStatus(work, "todo")
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "todo", "in_progress")
      if (!work.featureSlug) {
        this.enqueue(work, work.goal, "start", input.operationId)
      }
    })
  }

  commentWork(input: BotBoardCommentInput): BotBoardWorkItem {
    return this.apply("comment", input, work => {
      const status = work.boardStatus
      if (status === "todo")
        throw new BotError("CONFLICT", "请先启动任务，或直接编辑目标说明")
      if (status === "done")
        throw new BotError("CONFLICT", "请先重新打开任务")
      if (status === "cancelled")
        throw new BotError("CONFLICT", "任务已取消，无法发送评论")
      if (status === "blocked" && work.blockedInfo?.kind === "browser")
        throw new BotError("CONFLICT", "请先在上方完成或跳过浏览器接管")

      // The queued user turn stays behind the original question until it is answered.
      if (status === "in_review" || (status === "blocked" && (Boolean(work.featureSlug) || work.blockedInfo?.kind !== "user_input"))) {
        this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, status, "in_progress",
          { bumpEpoch: true, clearDispatchStop: true })
      } else if (status === "in_progress" && work.dispatchStopped) {
        this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, status, status,
          { clearDispatchStop: true })
      }
      if (!work.featureSlug) {
        this.enqueue(work, input.message, "comment", input.operationId)
      }
    })
  }

  prepareControlFeatureWork(input: BotBoardControlFeatureInput): BotBoardWorkItem {
    return this.apply("controlFeature", input, work => {
      if (!work.projectId || !work.featureSlug)
        throw new BotError("CONFLICT", "仅特性卡支持此操作")
      if (input.action === "manage" || input.action === "session") {
        const status = work.boardStatus
        if (status === "done" || status === "cancelled")
          throw new BotError("CONFLICT", "任务已结单，请先重新打开任务")
        if (status === "todo") {
          this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "todo", "in_progress")
        } else if (status === "in_review" || status === "blocked") {
          this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, status, "in_progress",
            { bumpEpoch: true, clearDispatchStop: true })
        } else if (status === "in_progress" && work.dispatchStopped) {
          this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, status, status,
            { clearDispatchStop: true })
        }
      }
    })
  }

  updateBoardWorkMeta(input: BotBoardWorkOperation & { meta: BotBoardWorkMeta }): BotBoardWorkItem {
    return this.apply("meta", input, work => {
      const meta = input.meta
      if (work.boardStatus !== "todo" && meta.goal !== undefined)
        throw new BotError("CONFLICT", "任务已启动，请通过新消息补充目标说明")
      this.store.updateBoardMetadata(work, meta)
    })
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
    this.requireStatus(work, "in_progress")
    if (pending || this.store.boardWorkPending(work))
      throw new BotError("CONFLICT", "请先处理待办或停止当前执行后再完成工作")
    this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", "done", { bumpEpoch: true })
  }

  acceptWorkReview(input: BotBoardWorkOperation): BotBoardWorkItem {
    return this.apply("acceptReview", input, work => {
      this.requireDeliveryReview(work)
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_review", "done", { bumpEpoch: true })
    })
  }

  rejectWorkReview(input: BotBoardWorkOperation & { feedback: string }): BotBoardWorkItem {
    return this.apply("rejectReview", input, work => {
      this.requireDeliveryReview(work)
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_review", "in_progress",
        { bumpEpoch: true, clearDispatchStop: true })
      if (!work.featureSlug) {
        this.enqueue(work, input.feedback, "reject", input.operationId)
      }
    })
  }

  reopenWork(input: BotBoardWorkOperation): BotBoardWorkItem {
    return this.apply("reopen", input, work => {
      this.requireStatus(work, "done")
      const active = work.projectId && work.featureSlug && this.store.activeFeatureWork(work.projectId, work.featureSlug)
      if (active && active.id !== work.id)
        throw new BotError("CONFLICT", "该特性已有活跃看板任务，无法重复打开旧任务")
      try {
        this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "done", "in_progress",
          { bumpEpoch: true, clearDispatchStop: true })
      } catch (error) {
        if (work.featureSlug && isActiveFeatureConstraint(error))
          throw new BotError("CONFLICT", "该特性已有活跃看板任务，无法重复打开旧任务")
        throw error
      }
    })
  }

  cancelWork(input: BotBoardWorkOperation): BotBoardWorkItem {
    return this.apply("cancel", input, work => {
      if (work.boardStatus === "done" || work.boardStatus === "cancelled")
        throw new BotError("CONFLICT", "只能取消未结单的任务")
      this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, work.boardStatus, "cancelled", { bumpEpoch: true })
      this.store.cancelBoardQueue(work)
    })
  }

  private enqueue(work: BotBoardWorkItem, message: string, action: string, operationId: string): void {
    const key = createHash("sha256").update(operationId).digest("hex")
    this.store.enqueue({ botId: work.botId, workId: work.id, message,
      requestId: action === "start" ? `work-start-${work.id}` : `board-${action}-${key}` }, { kind: "user" })
  }

  private requireStatus(work: BotBoardWorkItem, expected: BotBoardWorkItem["boardStatus"]): void {
    if (work.boardStatus !== expected) throw new BotError("CONFLICT", "任务当前状态不支持此操作")
  }

  private requireDeliveryReview(work: BotBoardWorkItem): void {
    this.requireStatus(work, "in_review")
    if (!work.reviewInfo) throw new BotError("CONFLICT", "当前任务没有待验收交付")
  }

  workForSettlement(task: BotTask): BotBoardWorkItem | undefined {
    const workId = task.workId ?? (task.origin.kind === "work_result" ? task.origin.workId : undefined)
    if (!workId || task.claimedBoardEpoch == null) return
    const work = this.store.boardSettlementWork(workId, task.botId)
    if (!work) return undefined
    if (!work.deletionPending && !work.deletionCommitted && task.claimedBoardEpoch === work.boardEpoch &&
        task.boundBoardStatus === "in_progress" && work.boardStatus === "in_progress") return work
    return undefined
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
    options: { delivered?: boolean; reviewPending?: boolean; output?: boolean;
      error?: string | null; verification?: BotWorkCompletionVerificationResult; runtimePending?: boolean } = {}
  ): void {
    const work = this.workForSettlement(task)
    if (!work) return
    const { delivered, reviewPending, output, verification, runtimePending, error } = options
    const transition = (to: BotBoardWorkItem["boardStatus"], fields?: {
      lastCheck?: BotWorkLastCheck
      blocked?: BotWorkBlockedInfo
      review?: NonNullable<BotBoardWorkItem["reviewInfo"]>
    }) => this.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", to, fields)
    if (state === "failed" || state === "interrupted" || state === "outcome_unknown") {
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
    const check: BotWorkLastCheck | undefined = report && {
      checkedAt: now, summary: verification?.reason || report.summary,
      status: verification?.verified === false || report.status === "blocked" ? "failed"
        : report.waitingExternal ? "waiting_external"
        : report.status === "in_review" || report.status === "complete_request" ? "ready_for_review"
        : report.evidence ? "progressed" : "unchanged",
      ...(verification?.evidence || report.evidence ? { evidence: verification?.evidence || report.evidence } : {}),
      ...(report.waitingOn ? { waitingOn: report.waitingOn } : {}),
      ...(verification?.verified === false || report.status === "blocked"
        ? work.lastCheck?.lastSuccessAt == null ? {} : { lastSuccessAt: work.lastCheck.lastSuccessAt }
        : { lastSuccessAt: now })
    }
    if (report?.status === "blocked") {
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
        transition("done", { lastCheck: check })
      } else if (check) {
        transition("in_progress", { lastCheck: { ...check, status: "failed",
          summary: "结单条件尚未全部满足", lastSuccessAt: work.lastCheck?.lastSuccessAt } })
      }
      return
    }
    const requiresEvidence = work.completionPolicy === "auto_on_criteria" && report?.status === "complete_request"
    const requested = work.completionPolicy !== "chat_continuous" &&
      (report?.status === "in_review" || report?.status === "complete_request") &&
      (!requiresEvidence || meaningful(report?.evidence))
    if (reviewPending) {
      if (requested) this.store.recordBoardReviewIntent(task, "ready_for_review")
      if (check) transition("in_progress", { lastCheck: check })
      return
    }
    const hasFollowup = work.completionPolicy === "review_required" && this.store.boardWorkHasSchedule(work.id)
    if (requested || (work.completionPolicy === "review_required" && !hasFollowup && delivered)) {
      transition("in_review", { lastCheck: check,
        review: { kind: "delivery", summary: report?.summary, sinceAt: now } })
    } else if (check) {
      transition("in_progress", { lastCheck: requiresEvidence
        ? { ...check, status: "failed", summary: "结单申请缺少明确依据" } : check })
    } else if (!output && !delivered && task.workId &&
        work.completionPolicy === "review_required" && !hasFollowup) {
      transition("blocked", { blocked: { kind: "execution_failed", reason: "本轮未产生有效结果", sinceAt: now } })
    }
  }
}
