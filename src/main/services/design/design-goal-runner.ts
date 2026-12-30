import { randomUUID } from "node:crypto"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { basename } from "node:path"
import type {
  DesignGoalControlResult,
  DesignGoalStage,
  DesignGoalState
} from "../../../shared/design-goal"
import {
  parseDesignGoalSlashCommand,
  type DesignGoalProjection
} from "../../../shared/design-goal"
import type { DesignRunRequest, DesignSessionSnapshot } from "../../../shared/managed-design-session"
import { evaluateGoalWithModel, resolveEvaluatorConfig } from "../../agent/goals/evaluator"
import type { GoalEvaluationInput } from "../../agent/goals/evaluator"
import type { GoalJudgeDecision } from "../../agent/goals/types"
import { buildDesignGoalPrompt } from "./generation-prompt"
import { buildCanvasGoalPrompt } from "./canvas/canvas-prompt"
import { DesignGoalManager, designGoalToThreadGoal } from "./design-goal-manager"
import type { DesignRunManager } from "./run-manager"
import { summarizeHtmlChange } from "./html-change-summary"

const MAX_EVIDENCE_ITEMS = 12
const MAX_EVIDENCE_CHARS = 1_500

const clip = (value: unknown, max = MAX_EVIDENCE_CHARS): string =>
  String(value ?? "").trim().slice(0, max)

function layoutCheckFor(snapshot: DesignSessionSnapshot): "passed" | "failed" | "skipped" | "unknown" {
  if (!snapshot.state.canvas) return "skipped"
  const canvasRun = snapshot.state.canvasRun as unknown as { diagnostics?: unknown; layoutChecked?: unknown } | undefined
  const canvasState = snapshot.state.canvas as unknown as { diagnostics?: unknown; layoutChecked?: unknown }
  const diagnostics = canvasRun?.diagnostics ??
    canvasState.diagnostics
  const checked = canvasRun?.layoutChecked === true || canvasState.layoutChecked === true
  if (!checked) return "unknown"
  if (checked && (!Array.isArray(diagnostics) || diagnostics.length === 0)) return "passed"
  const hasError = (diagnostics as unknown[]).some((item) => {
    if (typeof item === "string") return /error|fail|错误|失败/i.test(item)
    if (!item || typeof item !== "object") return false
    const value = item as Record<string, unknown>
    return value.severity === "error" || value.level === "error" || /error|fail|错误|失败/i.test(String(value.message ?? ""))
  })
  return hasError ? "failed" : "passed"
}

function shortSha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16)
}

function previewRefFor(snapshot: DesignSessionSnapshot): string | undefined {
  const state = snapshot.state
  if (!state.canvas) {
    const candidates = [state.artifactPath, state.draftPreview?.draftPath].filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0
    )
    for (const filePath of candidates) {
      try {
        if (existsSync(filePath)) return `${basename(filePath)}#sha256=${shortSha256(readFileSync(filePath))}`
      } catch {
        // Preview refs are best effort metadata and must never fail a checkpoint.
      }
    }
    return undefined
  }
  const canvas = state.canvas as unknown as Record<string, unknown>
  const canvasRun = state.canvasRun as unknown as Record<string, unknown> | undefined
  const revision = Number(canvas.revision ?? canvasRun?.latestRevision ?? 0)
  const digest = {
    revision,
    hash: canvas.sha256 ?? canvas.hash ?? canvas.sceneHash ?? null,
    diagnostics: canvasRun?.diagnostics ?? canvas.diagnostics ?? [],
    sections: canvasRun?.sections ?? []
  }
  return `canvas:rev=${revision}#sha256=${shortSha256(JSON.stringify(digest))}`
}

function htmlValidationEvidence(snapshot: DesignSessionSnapshot): { evidence: string[]; diffSummary?: string } {
  if (snapshot.state.canvas) return { evidence: [] }
  const validation = snapshot.state.messages
    .flatMap((message) => message.executionEvents ?? [])
    .filter((event) => event.kind === "validation")
    .slice(-4)
    .map((event) => {
      const record = event as unknown as Record<string, unknown>
      const status = String(record.status ?? "")
      const detail = String(record.content ?? record.message ?? record.name ?? "").trim().slice(0, 240)
      return `HTML validation ${status || "result"}${detail ? `: ${detail}` : ""}`
    })
  const draftIssues = (snapshot.state.draftPreview as unknown as { issues?: unknown[] } | null)?.issues
  if (Array.isArray(draftIssues) && draftIssues.length)
    validation.push(`HTML validation issues: ${draftIssues.slice(0, 4).map((issue) => String(issue).slice(0, 160)).join("; ")}`)
  const diffSummary = snapshot.state.appliedPatch?.summary ||
    (snapshot.state.html ? `HTML diff: ${summarizeHtmlChange("", snapshot.state.html).summary}` : undefined)
  return {
    evidence: validation.length ? validation : ["HTML validation: no reported issues"],
    ...(diffSummary ? { diffSummary: diffSummary.slice(0, 1_000) } : {})
  }
}

function evaluatorFailureReason(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) return "cancelled"
  const raw = error instanceof Error ? error.message : String(error)
  const safe = raw.replace(/[\r\n]+/g, " ").trim().slice(0, 300)
  return `evaluator failed: ${safe || "unknown error"}`
}

function snapshotWithGoalModel(snapshot: DesignSessionSnapshot, modelId: string | undefined): DesignSessionSnapshot {
  if (!modelId || snapshot.state.selectedModelId?.trim() === modelId) return snapshot
  return { ...snapshot, state: { ...snapshot.state, selectedModelId: modelId } }
}

function deriveStage(snapshot: DesignSessionSnapshot): DesignGoalStage {
  const state = snapshot.state
  if (!state.canvas && !state.html.trim() && !state.draftPreview) return "brief"
  if (state.canvas) {
    const progress = state.canvasRun
    if (!progress?.sections?.length) return "structure"
    if ((progress.completedSections?.length ?? 0) < progress.sections.length) return "visual"
    return "validation"
  }
  if (state.draftPreview?.sections?.length && state.draftPreview.completedSections.length < state.draftPreview.sections.length)
    return "structure"
  if (state.artifactRevision && state.retryIsIteration) return "validation"
  return state.html.trim() ? "audit" : "content"
}

function evidenceFromSnapshot(snapshot: DesignSessionSnapshot): string[] {
  const state = snapshot.state
  const evidence: string[] = []
  const assistant = state.messages.findLast((message) => message.role === "assistant" && !message.isStreaming)
  if (assistant?.content.trim()) evidence.push(`Assistant: ${clip(assistant.content)}`)
  if (state.artifactRevision !== undefined)
    evidence.push(`artifactRevision=${state.artifactRevision}`)
  if (state.tweaks?.revision !== undefined) evidence.push(`tweakRevision=${state.tweaks.revision}`)
  if (state.canvas?.revision !== undefined) evidence.push(`canvasRevision=${state.canvas.revision}`)
  if (state.canvasRun?.sections?.length)
    evidence.push(`canvasSections=${state.canvasRun.completedSections?.length ?? 0}/${state.canvasRun.sections.length}`)
  if (state.draftPreview?.sections?.length)
    evidence.push(`htmlSections=${state.draftPreview.completedSections.length}/${state.draftPreview.sections.length}`)
  return evidence.slice(-MAX_EVIDENCE_ITEMS)
}

export interface DesignGoalRunnerDependencies {
  manager: DesignRunManager
  goals?: DesignGoalManager
  getSession: (sessionId: string) => DesignSessionSnapshot
  canStartRun?: (snapshot: DesignSessionSnapshot) => void
  startRun?: (request: DesignRunRequest, snapshot: DesignSessionSnapshot) => Promise<DesignSessionSnapshot>
  evaluateGoal?: typeof evaluateGoalWithModel
  resolveEvaluatorConfig?: typeof resolveEvaluatorConfig
}

export class DesignGoalRunner {
  private readonly goals: DesignGoalManager
  private readonly controlLocks = new Map<string, Promise<void>>()

  constructor(private readonly deps: DesignGoalRunnerDependencies) {
    this.goals = deps.goals ?? new DesignGoalManager()
  }

  get manager(): DesignGoalManager {
    return this.goals
  }

  events(sessionId: string, limit = 200) {
    return this.goals.events(sessionId, limit)
  }

  projection(sessionId: string): DesignGoalProjection {
    return this.goals.projection(sessionId)
  }

  async control(sessionId: string, message: string, options?: { modelId?: string }): Promise<DesignGoalControlResult> {
    const previous = this.controlLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.controlLocks.set(sessionId, current)
    await previous
    try {
      return await this.controlUnlocked(sessionId, message, options)
    } finally {
      release()
      if (this.controlLocks.get(sessionId) === current) this.controlLocks.delete(sessionId)
    }
  }

  private async controlUnlocked(sessionId: string, message: string, options?: { modelId?: string }): Promise<DesignGoalControlResult> {
    const command = parseDesignGoalSlashCommand(message)
    let snapshot = this.deps.getSession(sessionId)
    if (command.type === "none")
      return { handled: false, notice: "", projection: this.goals.projection(sessionId) }
    if (command.type === "status") {
      const goal = this.goals.get(sessionId)
      return {
        handled: true,
        notice: goal ? this.statusLine(goal) : "当前设计会话没有 active goal。",
        projection: this.goals.projection(sessionId)
      }
    }
    if (command.type === "clear") {
      if (snapshot.activeRunId) {
        this.deps.manager.stop(sessionId)
        await this.deps.manager.waitForCanvas?.(sessionId)
        snapshot = this.deps.getSession(sessionId)
      }
      this.goals.clear(sessionId)
      return { handled: true, notice: "Design Goal 已清除。", projection: this.goals.projection(sessionId) }
    }
    if (command.type === "pause") {
      if (snapshot.activeRunId) {
        this.deps.manager.stop(sessionId)
        await this.deps.manager.waitForCanvas?.(sessionId)
        snapshot = this.deps.getSession(sessionId)
      }
      const paused = this.goals.pause(sessionId, "user-paused", snapshot)
      return {
        handled: true,
        notice: paused ? "Design Goal 已暂停。" : "当前设计会话没有 active goal。",
        projection: this.goals.projection(sessionId)
      }
    }

    const current = this.goals.get(sessionId)
    const effectiveModelId = options?.modelId?.trim() || snapshot.state.selectedModelId?.trim() || current?.modelId?.trim() || undefined
    if (!(this.deps.resolveEvaluatorConfig ?? resolveEvaluatorConfig)(effectiveModelId)) {
      return {
        handled: true,
        notice: "Goal evaluator model is not configured. Please configure a valid goal evaluator model before starting or resuming a Design Goal.",
        projection: this.goals.projection(sessionId)
      }
    }
    if (command.type === "set") {
      if (snapshot.activeRunId) {
        return { handled: true, notice: "当前设计仍在运行，请等待完成后再设置 Design Goal。", projection: this.goals.projection(sessionId) }
      }
      const goalSnapshot = snapshotWithGoalModel(snapshot, effectiveModelId)
      const goal = this.goals.set(goalSnapshot, command.text)
      void this.runTurn(sessionId, goal, command.text, false, undefined, { evaluatorModelOverride: options?.modelId?.trim() }).catch((error) => {
        console.warn(`[DesignGoal] initial turn failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      return { handled: true, notice: "Design Goal 已启动。", projection: this.goals.projection(sessionId), startedRun: true }
    }

    if (command.type === "resume") {
      if (!current) return { handled: true, notice: "当前设计会话没有可恢复的 Goal。", projection: this.goals.projection(sessionId) }
      if (snapshot.activeRunId) return { handled: true, notice: "当前设计仍在运行，请等待完成后再恢复 Goal。", projection: this.goals.projection(sessionId) }
      const goalSnapshot = snapshotWithGoalModel(snapshot, effectiveModelId)
      const goal = this.goals.resume(sessionId, goalSnapshot)
      if (!goal) return { handled: true, notice: "当前设计会话没有可恢复的 Goal。", projection: this.goals.projection(sessionId) }
      void this.runTurn(sessionId, goal, goal.objective, true, undefined, { evaluatorModelOverride: options?.modelId?.trim() }).catch((error) => {
        console.warn(`[DesignGoal] resume turn failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      return { handled: true, notice: "Design Goal 已恢复，正在继续。", projection: this.goals.projection(sessionId), startedRun: true }
    }

    return { handled: true, notice: "Design Goal 命令未处理。", projection: this.goals.projection(sessionId) }
  }

  pauseForIntervention(sessionId: string, reason: string, snapshot?: DesignSessionSnapshot): DesignGoalState | null {
    return this.goals.pause(sessionId, reason, snapshot)
  }

  async runTurn(
    sessionId: string,
    goal: DesignGoalState,
    instruction: string,
    continuation: boolean,
    signal?: AbortSignal,
    options?: { evaluatorModelOverride?: string }
  ): Promise<DesignSessionSnapshot> {
    const before = this.deps.getSession(sessionId)
    const latest = this.goals.get(sessionId)
    if (!latest || latest.goalId !== goal.goalId || latest.activeWindowId !== goal.activeWindowId || latest.status !== "active")
      return before
    const currentBaseline = {
      artifactRevision: before.state.artifactRevision ?? 0,
      tweakRevision: before.state.tweaks?.revision ?? 0,
      canvasRevision: before.state.canvas?.revision ?? 0
    }
    if (
      currentBaseline.artifactRevision !== latest.baseline.artifactRevision ||
      currentBaseline.tweakRevision !== latest.baseline.tweakRevision ||
      currentBaseline.canvasRevision !== latest.baseline.canvasRevision
    ) {
      this.goals.pause(sessionId, "Design Goal baseline is stale; send /goal resume to rebuild it.", before)
      return before
    }
    try {
      this.deps.canStartRun?.(before)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const reason = /brief|澄清|question|门控|gate/i.test(message)
        ? `needs_user_input: ${message}`
        : `Design Goal run failed: ${message}`
      this.goals.pause(sessionId, reason, before)
      return before
    }
    const isVectorDesign = before.state.canvas || before.state.outputMode === "vector"
    const isNewDesign = !isVectorDesign &&
      !before.state.html.trim() &&
      !before.state.draftPreview?.html?.trim()
    const prompt = isVectorDesign
      ? buildCanvasGoalPrompt(instruction, latest, continuation)
      : buildDesignGoalPrompt(instruction, latest, { continuation, isNewDesign })
    const requestId = randomUUID()
    const cleanUserMsg = instruction.trim()
    const request: DesignRunRequest = {
      requestId,
      designSessionId: sessionId,
      kind: isVectorDesign ? "canvas" : "agent",
      intent: isNewDesign ? undefined : "modify",
      prompt,
      modelId: before.state.selectedModelId ?? latest.modelId ?? undefined,
      skill: isVectorDesign ? undefined : before.state.selectedSkill ?? undefined,
      skillPersistence: isVectorDesign || !before.state.selectedSkill ? undefined : "session",
      isIteration: Boolean(before.state.html.trim() || before.state.draftPreview?.html?.trim() || isVectorDesign),
      firstTurn: isNewDesign,
      ...(continuation
        ? { clearComposerOnStart: false }
        : {
            cleanUserMsg,
            submittedUserMessage: { id: requestId, role: "user", content: cleanUserMsg },
            clearComposerOnStart: true
          }),
      goalTurn: {
        goalId: latest.goalId,
        activeWindowId: latest.activeWindowId,
        turn: latest.turnsUsed + 1,
        baselineArtifactRevision: latest.baseline.artifactRevision,
        baselineTweakRevision: latest.baseline.tweakRevision,
        baselineCanvasRevision: latest.baseline.canvasRevision,
        hiddenContinuation: continuation
      }
    }
    let started: DesignSessionSnapshot
    try {
      started = this.deps.startRun
        ? await this.deps.startRun(request, before)
        : this.deps.manager.start(request)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const reason = /brief|澄清|question|门控|gate/i.test(message)
        ? `needs_user_input: ${message}`
        : `Design Goal run failed: ${message}`
      this.goals.pause(sessionId, reason, before)
      return before
    }
    const runId = started.activeRunId
    if (!runId) return this.deps.getSession(sessionId)
    let completed: DesignSessionSnapshot
    try {
      completed = await this.deps.manager.waitForRunCompletion(sessionId, runId, signal)
      await this.deps.manager.waitForCanvas?.(sessionId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const reason = signal?.aborted ? "cancelled" : `Design Goal run failed: ${message}`
      this.goals.pause(sessionId, reason, this.deps.getSession(sessionId))
      return this.deps.getSession(sessionId)
    }
    const current = this.goals.get(sessionId)
    if (!current || current.goalId !== latest.goalId || current.activeWindowId !== latest.activeWindowId) return completed
    if (completed.activeRunId || completed.state.pendingApproval) {
      this.goals.pause(sessionId, "needs_user_input: design approval is required", completed)
      return completed
    }
    if (
      completed.state.pendingUserInput ||
      completed.state.pendingUserInputs?.length ||
      completed.state.brief?.status === "pending" ||
      (["asking", "questions_ready"].includes(completed.state.generationState) &&
        (completed.state.questions?.length ?? 0) > 0)
    ) {
      this.goals.pause(sessionId, "needs_user_input: design clarification is required", completed)
      return completed
    }
    if (completed.state.generationState !== "done") {
      this.goals.pause(sessionId, `设计运行未完成：${completed.state.generationState}`, completed)
      return completed
    }
    const stage = deriveStage(completed)
    this.goals.updateStage(sessionId, stage, completed)
    const evidence = evidenceFromSnapshot(completed)
    const assistantResponse = completed.state.messages.findLast((message) => message.role === "assistant" && !message.isStreaming)?.content ?? ""
    const evaluationInput: GoalEvaluationInput = {
      goal: designGoalToThreadGoal(current),
      assistantResponse,
      toolCalls: [],
      toolEvidence: evidence,
      usedSkills: completed.state.selectedSkill?.name ? [completed.state.selectedSkill.name] : []
    }
    let decision: GoalJudgeDecision
    const effectiveModelId = options?.evaluatorModelOverride?.trim() || completed.state.selectedModelId?.trim() || latest.modelId?.trim() || current.modelId?.trim() || undefined
    try {
      decision = await (this.deps.evaluateGoal ?? evaluateGoalWithModel)(evaluationInput, {
        modelId: effectiveModelId,
        abortSignal: signal
      })
    } catch (error) {
      const latestAfterFailure = this.goals.get(sessionId)
      if (
        latestAfterFailure &&
        latestAfterFailure.goalId === latest.goalId &&
        latestAfterFailure.activeWindowId === latest.activeWindowId &&
        latestAfterFailure.status === "active"
      ) {
        this.goals.pause(sessionId, evaluatorFailureReason(error, signal), completed)
      }
      return this.deps.getSession(sessionId)
    }
    const latestAfterEvaluation = this.goals.get(sessionId)
    if (
      !latestAfterEvaluation ||
      latestAfterEvaluation.goalId !== latest.goalId ||
      latestAfterEvaluation.activeWindowId !== latest.activeWindowId ||
      latestAfterEvaluation.status !== "active"
    ) {
      return this.deps.getSession(sessionId)
    }
    const checkpoint = {
      id: randomUUID(),
      designSessionId: sessionId,
      goalId: latestAfterEvaluation.goalId,
      activeWindowId: latestAfterEvaluation.activeWindowId,
      runId,
      turn: latestAfterEvaluation.turnsUsed + 1,
      stage,
      verdict: decision.verdict,
      reason: clip(decision.reason, 1_200),
      artifactRevision: completed.state.artifactRevision ?? 0,
      tweakRevision: completed.state.tweaks?.revision ?? 0,
      canvasRevision: completed.state.canvas?.revision ?? 0,
      layoutCheck: layoutCheckFor(completed),
      evidence: [...evidence, ...htmlValidationEvidence(completed).evidence].slice(-MAX_EVIDENCE_ITEMS),
      diffSummary: htmlValidationEvidence(completed).diffSummary,
      previewRef: previewRefFor(completed),
      createdAt: Date.now()
    }
    this.goals.recordCheckpoint(sessionId, checkpoint)
    const outcome = this.goals.recordDecision(sessionId, decision, {
      expectedGoalId: latestAfterEvaluation.goalId,
      expectedActiveWindowId: latestAfterEvaluation.activeWindowId,
      snapshot: completed
    })
    if (outcome?.shouldContinue && outcome.continuationPrompt) {
      const next = this.goals.get(sessionId)
      if (
        next?.status === "active" &&
        next.goalId === latestAfterEvaluation.goalId &&
        next.activeWindowId === latestAfterEvaluation.activeWindowId
      ) {
        await this.runTurn(sessionId, next, outcome.continuationPrompt, true, signal, options)
      }
    }
    return this.deps.getSession(sessionId)
  }

  private statusLine(goal: DesignGoalState): string {
    return [
      `Design Goal ${goal.status === "active" ? "进行中" : goal.status === "paused" ? "已暂停" : "已完成"}`,
      `${goal.turnsUsed}/${goal.maxTurns} 轮`,
      `阶段：${goal.currentStage ?? "brief"}`,
      `目标：${goal.objective}`,
      ...(goal.lastReason ? [`最近评估：${goal.lastReason}`] : []),
      ...(goal.pausedReason ? [`暂停原因：${goal.pausedReason}`] : [])
    ].join("\n")
  }
}
