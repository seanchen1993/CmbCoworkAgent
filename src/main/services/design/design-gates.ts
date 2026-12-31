import { randomUUID } from "node:crypto"
import type { DesignGateAnswer, DesignGateCheckpoint, DesignGateStage } from "../../../shared/design-gates"
import {
  KEEP_ALL_PAGES_OPTION,
  parseInsightSolutionMode,
  validateStageTwoSelection
} from "../../../shared/design-question-gates"

export interface DesignGateStore {
  getGateCheckpoint(sessionId: string, stage: DesignGateStage): DesignGateCheckpoint | null
  saveGateCheckpoint(checkpoint: DesignGateCheckpoint): DesignGateCheckpoint
  updateGateCheckpoint(sessionId: string, stage: DesignGateStage, patch: Partial<DesignGateCheckpoint>): DesignGateCheckpoint
}

export interface DesignGateOwner {
  sessionId: string
  runId: string
  requestId: string
  windowId: number
}

export class DesignGateService {
  private readonly owners = new Map<string, number>()
  constructor(
    private readonly store: DesignGateStore,
    private readonly now = () => Date.now(),
    private readonly isWindowAlive: (windowId: number) => boolean = () => true
  ) {}

  private canRebind(previousOwner: number | undefined): boolean {
    return previousOwner === undefined || previousOwner <= 0 || !this.isWindowAlive(previousOwner)
  }

  startGate(input: { sessionId: string; stage: DesignGateStage; runId: string; payload: unknown; windowId: number }): DesignGateCheckpoint {
    const existing = this.store.getGateCheckpoint(input.sessionId, input.stage)
    if (existing?.status === "pending") {
      if (existing.ownerWindowId !== input.windowId && !this.canRebind(existing.ownerWindowId))
        throw new Error("设计门控已由另一个窗口处理")
      if (existing.ownerWindowId !== input.windowId && this.canRebind(existing.ownerWindowId)) {
        const rebound = this.store.updateGateCheckpoint(input.sessionId, input.stage, {
          ownerWindowId: input.windowId,
          updatedAt: this.now()
        })
        this.owners.set(`${input.sessionId}:${input.stage}`, input.windowId)
        return rebound
      }
      this.owners.set(`${input.sessionId}:${input.stage}`, existing.ownerWindowId ?? input.windowId)
      return existing
    }
    const checkpoint: DesignGateCheckpoint = {
      sessionId: input.sessionId,
      stage: input.stage,
      runId: input.runId,
      requestId: randomUUID(),
      status: "pending",
      payload: input.payload,
      revision: (existing?.revision ?? 0) + 1,
      createdAt: this.now(),
      updatedAt: this.now(),
      ownerWindowId: input.windowId
    }
    const saved = this.store.saveGateCheckpoint(checkpoint)
    this.owners.set(`${input.sessionId}:${input.stage}`, input.windowId)
    return saved
  }

  resumeGate(sessionId: string, stage: DesignGateStage, ownerWindowId?: number): DesignGateCheckpoint | null {
    const checkpoint = this.store.getGateCheckpoint(sessionId, stage)
    if (!checkpoint || checkpoint.status !== "pending") return null
    if (
      ownerWindowId !== undefined &&
      ownerWindowId > 0 &&
      checkpoint.ownerWindowId !== ownerWindowId &&
      this.canRebind(checkpoint.ownerWindowId)
    ) {
      const rebound = this.store.updateGateCheckpoint(sessionId, stage, {
        ownerWindowId,
        updatedAt: this.now()
      })
      this.owners.set(`${sessionId}:${stage}`, ownerWindowId)
      return rebound
    }
    if (checkpoint.ownerWindowId !== undefined)
      this.owners.set(`${sessionId}:${stage}`, checkpoint.ownerWindowId)
    return checkpoint
  }

  assertGateOwner(checkpoint: DesignGateCheckpoint, owner: DesignGateOwner): void {
    if (
      checkpoint.sessionId !== owner.sessionId || checkpoint.runId !== owner.runId ||
      checkpoint.requestId !== owner.requestId || checkpoint.ownerWindowId !== owner.windowId || owner.windowId <= 0
    ) throw new Error("设计门控请求所有者无效或已过期")
  }

  submitGate(input: DesignGateAnswer): DesignGateCheckpoint {
    const checkpoint = this.store.getGateCheckpoint(input.sessionId, input.stage)
    if (!checkpoint) throw new Error("设计门控不存在")
    this.assertGateOwner(checkpoint, input)
    if (checkpoint.status !== "pending") throw new Error("设计门控已结束")
    if (input.stage === "stage-minus-one") {
      const value = typeof input.answer === "object" && input.answer !== null
        ? (input.answer as Record<string, unknown>).mode ?? (input.answer as Record<string, unknown>).output_mode
        : input.answer
      parseInsightSolutionMode(value)
    }
    if (input.stage === "stage-two") {
      const payload = checkpoint.payload && typeof checkpoint.payload === "object"
        ? checkpoint.payload as Record<string, unknown>
        : {}
      const pageNames = Array.isArray(payload.pageNames)
        ? payload.pageNames
        : Array.isArray(payload.questions)
          ? ((payload.questions as Array<Record<string, unknown>>)
              .flatMap((question) => Array.isArray(question.options) ? question.options : [])
              .map((option) => option && typeof option === "object" ? (option as Record<string, unknown>).value : undefined)
              .filter((value): value is string => typeof value === "string" && value !== KEEP_ALL_PAGES_OPTION))
          : []
      const value = typeof input.answer === "object" && input.answer !== null
        ? (input.answer as Record<string, unknown>).pages
        : input.answer
      validateStageTwoSelection(value, pageNames.filter((item): item is string => typeof item === "string"))
    }
    const saved = this.store.updateGateCheckpoint(input.sessionId, input.stage, {
      status: "answered", answer: input.answer, updatedAt: this.now(), revision: checkpoint.revision + 1
    })
    this.owners.delete(`${input.sessionId}:${input.stage}`)
    return saved
  }

  cancelGate(sessionId: string, stage: DesignGateStage, owner?: DesignGateOwner): DesignGateCheckpoint {
    const checkpoint = this.store.getGateCheckpoint(sessionId, stage)
    if (!checkpoint) throw new Error("设计门控不存在")
    if (owner) this.assertGateOwner(checkpoint, owner)
    this.owners.delete(`${sessionId}:${stage}`)
    return this.store.updateGateCheckpoint(sessionId, stage, { status: "cancelled", updatedAt: this.now() })
  }

  invalidateGate(sessionId: string, stage: DesignGateStage, status: "expired" | "failed" = "expired"): DesignGateCheckpoint {
    this.owners.delete(`${sessionId}:${stage}`)
    return this.store.updateGateCheckpoint(sessionId, stage, { status, updatedAt: this.now() })
  }

  invalidateWindow(windowId: number): void {
    for (const [key, ownerWindowId] of this.owners) {
      if (ownerWindowId !== windowId) continue
      const [sessionId, stage] = key.split(":") as [string, DesignGateStage]
      try { this.invalidateGate(sessionId, stage, "expired") } catch { this.owners.delete(key) }
    }
  }

  invalidateSession(sessionId: string, status: "expired" | "failed" = "expired"): void {
    const getCheckpoint = (this.store as Partial<DesignGateStore>).getGateCheckpoint
    if (typeof getCheckpoint !== "function") return
    for (const stage of ["stage-minus-one", "stage-two"] as const) {
      const checkpoint = getCheckpoint.call(this.store, sessionId, stage)
      if (!checkpoint || checkpoint.status !== "pending") continue
      try {
        this.invalidateGate(sessionId, stage, status)
      } catch {
        this.owners.delete(`${sessionId}:${stage}`)
      }
    }
  }
}

