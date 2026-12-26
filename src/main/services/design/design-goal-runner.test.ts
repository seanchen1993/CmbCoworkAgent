import { describe, expect, it, vi } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { createDesignState, type DesignSessionSnapshot } from "../../../shared/managed-design-session"
import { parseDesignGoalSlashCommand } from "../../../shared/design-goal"
import { recordGoalDecisionState } from "../../agent/goals/goal-state-machine"
import { DesignGoalManager } from "./design-goal-manager"
import { DesignGoalStore } from "./design-goal-store"
import { DesignGoalRunner } from "./design-goal-runner"
import { buildDesignGoalPrompt } from "./generation-prompt"
import * as evaluator from "../../agent/goals/evaluator"
import { designModeTelemetry } from "./design-mode-telemetry"

function snapshot(): DesignSessionSnapshot {
  return {
    id: "ds_runner",
    seq: 1,
    meta: { id: "ds_runner", title: "设计", createdAt: 1, updatedAt: 1 },
    state: { ...createDesignState(), html: "<main></main>", artifactRevision: 2 },
    workspacePath: "/workspace",
    activeRunId: null,
    lastSeenSeq: 1,
    settings: { memoryEnabled: false, outputStyle: "default" },
    settingsRevision: 0,
    workspaceRevision: 0
  }
}

function makeHarness(options: { canvas?: boolean; pending?: "approval" | "input" | "brief" } = {}) {
  let current = snapshot()
  if (options.canvas) {
    current = {
      ...current,
      state: { ...current.state, canvas: { source: "blank", revision: 2 }, html: "", artifactRevision: 0 }
    }
  }
  const requests: Array<import("../../../shared/managed-design-session").DesignRunRequest> = []
  const manager = {
    start: vi.fn((request: import("../../../shared/managed-design-session").DesignRunRequest) => {
      requests.push(request)
      current = { ...current, activeRunId: `run-${requests.length}` }
      return current
    }),
    waitForRunCompletion: vi.fn(async () => {
      const run = current.activeRunId ?? `run-${requests.length}`
      current = {
        ...current,
        activeRunId: null,
        state: {
          ...current.state,
          generationState: options.pending === "input" ? "asking" : "done",
          pendingApproval: options.pending === "approval" ? { operation: "审批" } : null,
          pendingUserInput: options.pending === "input" ? ({ id: "input" } as never) : null,
          brief: options.pending === "brief" ? ({ status: "pending" } as never) : current.state.brief,
          artifactRevision: current.state.canvas ? 0 : (current.state.artifactRevision ?? 0) + 1,
          messages: [...current.state.messages, { id: run, role: "assistant", content: "已完成一轮" }]
        }
      }
      return current
    }),
    stop: vi.fn(),
    get: vi.fn(() => current)
  }
  const store = new DesignGoalStore(new NativeSqliteAdapter(new DatabaseSync(":memory:")))
  const goals = new DesignGoalManager(store)
  const runner = new DesignGoalRunner({ manager: manager as never, goals, getSession: () => current })
  return { current: () => current, manager, goals, runner, requests }
}

describe("DesignGoalRunner contracts", () => {
  it("parses commands before design skill routing and escapes untrusted prompt blocks", () => {
    expect(parseDesignGoalSlashCommand("/goal status")).toEqual({ type: "status" })
    expect(parseDesignGoalSlashCommand("/goal 完成 <main>" ).type).toBe("set")
    const manager = new DesignGoalManager(new DesignGoalStore(new NativeSqliteAdapter(new DatabaseSync(":memory:"))))
    const goal = manager.set(snapshot(), "完成 <main> & 登录")
    const prompt = buildDesignGoalPrompt("继续 <script>alert(1)</script>", goal)
    expect(prompt).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(prompt).toContain("<untrusted_objective>")
  })

  it("blocks cleanly when the global evaluator is missing and rejects stale windows", async () => {
    const manager = new DesignGoalManager(new DesignGoalStore(new NativeSqliteAdapter(new DatabaseSync(":memory:"))))
    const current = snapshot()
    const fakeRunManager = { start: vi.fn(), waitForRunCompletion: vi.fn(), get: vi.fn(() => current) }
    const runner = new DesignGoalRunner({
      manager: fakeRunManager as never,
      goals: manager,
      getSession: () => current
    })
    const result = await runner.control(current.id, "/goal 完成页面")
    expect(result.handled).toBe(true)
    expect(result.notice).toMatch(/evaluator|评估器/i)
    const goal = manager.set(current, "完成页面")
    expect(recordGoalDecisionState(goal as never, {
      verdict: "complete",
      reason: "stale",
      blockerType: "other",
      ledgerPatch: {}
    }, { expectedActiveWindowId: "stale-window" })).toBeNull()
  })

  it("runs a continue decision into a hidden continuation turn and records the final checkpoint", async () => {
    const harness = makeHarness()
    const goal = harness.goals.set(harness.current(), "完成登录页")
    const evaluate = vi.spyOn(evaluator, "evaluateGoalWithModel")
      .mockResolvedValueOnce({ verdict: "continue", reason: "还需验证", nextPrompt: "检查表单校验" })
      .mockResolvedValueOnce({ verdict: "complete", reason: "页面已完成" })
    try {
      await harness.runner.runTurn(harness.current().id, goal, goal.objective, false)
      expect(harness.requests).toHaveLength(2)
      expect(harness.requests[1].goalTurn?.hiddenContinuation).toBe(true)
      expect(harness.requests[1].prompt).toContain("检查表单校验")
      expect(harness.goals.get(harness.current().id)?.status).toBe("complete")
      expect(harness.runner.projection(harness.current().id).latestCheckpoint).toMatchObject({
        verdict: "complete",
        reason: "页面已完成"
      })
    } finally {
      evaluate.mockRestore()
    }
  })

  it("pauses cleanly when the evaluator rejects", async () => {
    const harness = makeHarness()
    const goal = harness.goals.set(harness.current(), "完成页面")
    const evaluate = vi.spyOn(evaluator, "evaluateGoalWithModel").mockRejectedValueOnce(new Error("network timeout"))
    try {
      await harness.runner.runTurn(harness.current().id, goal, goal.objective, false)
      expect(harness.goals.get(harness.current().id)).toMatchObject({
        status: "paused",
        pausedReason: "evaluator failed: network timeout"
      })
    } finally {
      evaluate.mockRestore()
    }
  })

  it("routes Vector Goal runs through the injected canvas start path", async () => {
    const harness = makeHarness({ canvas: true })
    const goal = harness.goals.set(harness.current(), "完成画布布局")
    const startRun = vi.fn(async (request: import("../../../shared/managed-design-session").DesignRunRequest) => {
      return harness.manager.start({
        ...request,
        canvasTarget: { startRevision: 2, pageId: "page-1", selectedNodeIds: ["node-1"] }
      })
    })
    const runner = new DesignGoalRunner({ manager: harness.manager as never, goals: harness.goals, getSession: harness.current, startRun })
    const evaluate = vi.spyOn(evaluator, "evaluateGoalWithModel").mockResolvedValueOnce({ verdict: "complete", reason: "画布已完成" })
    try {
      await runner.runTurn(harness.current().id, goal, goal.objective, false)
      expect(startRun).toHaveBeenCalledTimes(1)
      expect(harness.manager.start.mock.calls[0][0].canvasTarget).toMatchObject({ pageId: "page-1" })
    } finally {
      evaluate.mockRestore()
    }
  })

  it("maps pending approval and pending user input to needs_user_input pauses", async () => {
    for (const pending of ["approval", "input", "brief"] as const) {
      const harness = makeHarness({ pending })
      const goal = harness.goals.set(harness.current(), "完成页面")
      await harness.runner.runTurn(harness.current().id, goal, goal.objective, false)
      expect(harness.goals.get(harness.current().id)?.pausedReason).toMatch(/^needs_user_input:/)
    }
  })

  it("records blocked telemetry when the turn budget is exhausted", async () => {
    const harness = makeHarness()
    const goal = harness.goals.set(harness.current(), "完成页面", { maxTurns: 1 })
    const evaluate = vi.spyOn(evaluator, "evaluateGoalWithModel").mockResolvedValueOnce({ verdict: "continue", reason: "继续" })
    const blocked = vi.spyOn(designModeTelemetry, "goalBlocked")
    try {
      await harness.runner.runTurn(harness.current().id, goal, goal.objective, false)
      expect(harness.goals.get(harness.current().id)?.status).toBe("paused")
      expect(blocked).toHaveBeenCalled()
    } finally {
      evaluate.mockRestore()
      blocked.mockRestore()
    }
  })

  it("rejects stale goal windows and pauses on a changed baseline", async () => {
    const harness = makeHarness()
    const goal = harness.goals.set(harness.current(), "完成页面")
    await harness.runner.runTurn(harness.current().id, { ...goal, activeWindowId: "stale-window" }, goal.objective, true)
    expect(harness.manager.start).not.toHaveBeenCalled()
    harness.current().state.artifactRevision = 99
    await harness.runner.runTurn(harness.current().id, goal, goal.objective, false)
    expect(harness.goals.get(harness.current().id)?.pausedReason).toMatch(/baseline is stale/i)
  })

  it("blocks after consecutive evaluator parse failures and emits blocked telemetry", async () => {
    const harness = makeHarness()
    const goal = harness.goals.set(harness.current(), "完成页面", { maxTurns: 10 })
    const evaluate = vi.spyOn(evaluator, "evaluateGoalWithModel")
      .mockResolvedValue({ verdict: "continue", reason: "无法解析", parseFailed: true })
    const blocked = vi.spyOn(designModeTelemetry, "goalBlocked")
    try {
      await harness.runner.runTurn(harness.current().id, goal, goal.objective, false)
      expect(harness.goals.get(harness.current().id)?.status).toBe("paused")
      expect(harness.goals.get(harness.current().id)?.pausedReason).toMatch(/invalid JSON/i)
      expect(blocked).toHaveBeenCalled()
    } finally {
      evaluate.mockRestore()
      blocked.mockRestore()
    }
  })
})
