import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { setEventReporter, getEventReporter, type CoworkEvent } from "../src/main/services/event-reporter.ts"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter.ts"
import { DesignSessionStore } from "../src/main/services/design/session-store.ts"
import { DesignRunManager } from "../src/main/services/design/run-manager.ts"
import { DesignGoalStore } from "../src/main/services/design/design-goal-store.ts"
import { DesignGoalManager } from "../src/main/services/design/design-goal-manager.ts"
import { DesignGoalRunner } from "../src/main/services/design/design-goal-runner.ts"
import { createDesignState, type DesignRunRequest, type DesignSessionSnapshot } from "../src/shared/managed-design-session.ts"
import { parseDesignGoalSlashCommand } from "../src/shared/design-goal.ts"
import type { DesignGoalCheckpoint } from "../src/shared/design-goal.ts"

type EvaluatorDecision = {
  verdict: "complete" | "continue" | "blocked"
  reason: string
  nextPrompt?: string
  parseFailed?: boolean
}

const html = (label: string) =>
  `<!doctype html><html><head><style>section{color:var(--primary)}</style><script type="application/design-tweaks+json">{"defaults":{"primary":"#123456"},"schema":{"primary":{"type":"color","label":"主色"}},"bindings":{"primary":[{"type":"css-var","name":"--primary"}]}}</script></head><body><section data-design-node="hero" data-design-section="hero">${label}</section></body></html>`

function makeDb(filePath?: string) {
  const native = new DatabaseSync(filePath ?? ":memory:")
  return { native, db: new NativeSqliteAdapter(native) }
}

function makeSnapshot(id: string, mode: "html" | "vector", workspacePath: string): DesignSessionSnapshot {
  const state = createDesignState()
  if (mode === "html") {
    state.html = html("baseline")
    state.artifactRevision = 0
  } else {
    state.canvas = { source: "blank", revision: 0 }
    state.outputMode = "vector"
  }
  state.selectedModelId = "design-model"
  return {
    id,
    seq: 0,
    meta: { id, title: id, kind: mode === "vector" ? "canvas" : "prompt", createdAt: 1, updatedAt: 1 },
    state,
    workspacePath,
    activeRunId: null,
    lastSeenSeq: 0
  }
}

interface RuntimeHarness {
  db: NativeSqliteAdapter
  native: DatabaseSync
  sessionStore: DesignSessionStore
  goalStore: DesignGoalStore
  goals: DesignGoalManager
  manager: DesignRunManager
  runner: DesignGoalRunner
  session: DesignSessionSnapshot
  requests: DesignRunRequest[]
  close(): void
}

function createHarness(
  mode: "html" | "vector",
  decisions: EvaluatorDecision[],
  options: {
    filePath?: string
    layout?: "passed" | "failed" | "unknown"
    holdRun?: boolean
    pending?: "brief"
    evaluatorError?: Error
  } = {}
): RuntimeHarness {
  const workspace = options.filePath ? `${options.filePath}.workspace` : mkdtempSync(join(tmpdir(), "design-goal-workspace-"))
  const { native, db } = makeDb(options.filePath)
  const sessionStore = new DesignSessionStore(db)
  const goalStore = new DesignGoalStore(db)
  const goals = new DesignGoalManager(goalStore)
  const requests: DesignRunRequest[] = []
  const session = makeSnapshot(mode === "html" ? "ds_goal_html" : "ds_goal_canvas", mode, workspace)
  if (options.pending === "brief") session.state.brief = { status: "pending" } as never
  let manager!: DesignRunManager
  manager = new DesignRunManager(sessionStore, {
    execute: async (request, _runId, emit) => {
      requests.push(request)
      if (options.holdRun) {
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (!manager.get(request.designSessionId).activeRunId) {
              clearInterval(timer)
              resolve()
            }
          }, 10)
        })
        return
      }
      if (request.kind === "canvas") {
        const diagnostics = options.layout === "failed"
          ? [{ nodeId: "hero", kind: "overflow", severity: "error", bounds: { x: 0, y: 0, width: 1, height: 1 }, message: "overflow" }]
          : []
        emit({
          type: "done",
          canvasSummary: "画布运行完成",
          canvasOutcome: "inspection",
          canvasLayoutChecked: options.layout !== "unknown",
          canvasLayoutDiagnostics: diagnostics
        })
        return
      }
      if (request.kind === "answer") {
        emit({ type: "done", answer: "只读回答" })
        return
      }
      const artifactPath = join(workspace, `${request.goalTurn?.turn ?? 1}.html`)
      const output = html(`turn-${request.goalTurn?.turn ?? 1}`)
      writeFileSync(artifactPath, output, "utf8")
      emit({ type: "execution", event: { kind: "validation", id: "validation", status: "success", content: "HTML validation passed", timestamp: Date.now() } })
      emit({ type: "done", html: output, artifactPath })
    },
    abort: () => undefined,
    finalize: (event) => event,
    publish: () => undefined,
    onRuntimeRestore: () => goals.pauseActiveGoalsForRuntimeRestore("runtime restore", Date.now())
  })
  manager.create(session)
  const runner = new DesignGoalRunner({
    manager,
    goals,
    getSession: (id) => manager.get(id),
    resolveEvaluatorConfig: () => ({ modelId: "goal-evaluator" } as never),
    evaluateGoal: async () => {
      if (options.evaluatorError) throw options.evaluatorError
      return decisions.shift() ?? { verdict: "complete", reason: "默认完成" }
    },
    startRun: mode === "vector"
      ? async (request, snapshot) => manager.start({
          ...request,
          canvasTarget: { startRevision: snapshot.state.canvas?.revision ?? 0, pageId: "page-1", selectedNodeIds: ["hero"] },
          canvasReferences: { text: "reference" }
        })
      : undefined
  })
  return {
    db,
    native,
    sessionStore,
    goalStore,
    goals,
    manager,
    runner,
    session: manager.get(session.id),
    requests,
    close() {
      try { db.close() } catch { /* already closed */ }
      if (!options.filePath) rmSync(workspace, { recursive: true, force: true })
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("E2E wait timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function assertMetadataOnly(event: CoworkEvent): void {
  const serialized = JSON.stringify(event)
  assert.equal(/data:image|base64|<!doctype|<html|canvasJson|raw prompt/i.test(serialized), false)
  const allowed = new Set([
    "designSessionId", "sessionKind", "sourceKind", "entrySurface", "requirementId", "requirementAttribution",
    "goalId", "mode", "stage", "turnsUsed", "revision", "verdict", "errorCode", "dedupeKey"
  ])
  for (const key of Object.keys(event.properties ?? {})) assert.equal(allowed.has(key), true, `unexpected telemetry key ${key}`)
}

async function testHtmlMultiTurn(): Promise<void> {
  const harness = createHarness("html", [
    { verdict: "continue", reason: "还需检查校验", nextPrompt: "请继续检查表单校验" },
    { verdict: "complete", reason: "页面已完成" }
  ])
  try {
    const result = await harness.runner.control(harness.session.id, "/goal 完成登录页面")
    assert.equal(result.startedRun, true)
    await waitFor(() => harness.goals.get(harness.session.id)?.status === "complete")
    assert.equal(harness.requests.length, 2)
    assert.equal(harness.requests[1].goalTurn?.hiddenContinuation, true)
    assert.match(harness.requests[1].prompt, /请继续检查表单校验/)
    const current = harness.manager.get(harness.session.id)
    assert.equal(current.state.messages.some((message) => message.role === "user" && message.content.includes("请继续检查表单校验")), false)
    const checkpoint = harness.goalStore.latestCheckpoint(harness.session.id)
    assert.equal(checkpoint?.layoutCheck, "skipped")
    assert.equal(checkpoint?.verdict, "complete")
    assert.equal(checkpoint?.reason, "页面已完成")
    assert.ok(checkpoint?.previewRef?.includes("#sha256="))
    assert.equal(/data:image|base64|<!doctype|<html/i.test(JSON.stringify(checkpoint)), false)
    assert.match(checkpoint?.diffSummary ?? "", /HTML diff|页面结构/)
    assert.ok(checkpoint?.evidence.some((item) => /HTML validation passed/.test(item)))
  } finally {
    harness.close()
  }
}

async function testVectorCanvas(): Promise<void> {
  for (const layout of ["passed", "failed", "unknown"] as const) {
    const harness = createHarness("vector", [{ verdict: "complete", reason: `${layout} layout` }], { layout })
    try {
      await harness.runner.control(harness.session.id, "/goal 完成画布布局")
      await waitFor(() => harness.goals.get(harness.session.id)?.status === "complete")
      assert.equal(harness.requests[0].kind, "canvas")
      assert.deepEqual(harness.requests[0].canvasTarget, { startRevision: 0, pageId: "page-1", selectedNodeIds: ["hero"] })
      const checkpoint = harness.goalStore.latestCheckpoint(harness.session.id)
      assert.equal(checkpoint?.layoutCheck, layout)
      assert.ok(checkpoint?.previewRef?.startsWith("canvas:rev=0#sha256="))
      assert.equal(/data:image|base64/i.test(JSON.stringify(checkpoint)), false)
      assert.equal(checkpoint?.verdict, "complete")
      assert.equal(checkpoint?.reason, `${layout} layout`)
    } finally {
      harness.close()
    }
  }
}

async function testRuntimeBlockingAndStaleGuards(): Promise<void> {
  const pendingBrief = createHarness("html", [], { pending: "brief" })
  try {
    const goal = pendingBrief.goals.set(pendingBrief.manager.get(pendingBrief.session.id), "等待设计澄清")
    await pendingBrief.runner.runTurn(pendingBrief.session.id, goal, goal.objective, false)
    assert.equal(pendingBrief.goals.get(pendingBrief.session.id)?.status, "paused")
    assert.match(pendingBrief.goals.get(pendingBrief.session.id)?.pausedReason ?? "", /^needs_user_input:/)
  } finally {
    pendingBrief.close()
  }

  const failedEvaluator = createHarness("html", [], { evaluatorError: new Error("model timeout") })
  try {
    const goal = failedEvaluator.goals.set(failedEvaluator.manager.get(failedEvaluator.session.id), "评估器失败")
    await failedEvaluator.runner.runTurn(failedEvaluator.session.id, goal, goal.objective, false)
    assert.equal(failedEvaluator.goals.get(failedEvaluator.session.id)?.status, "paused")
    assert.match(failedEvaluator.goals.get(failedEvaluator.session.id)?.pausedReason ?? "", /^evaluator failed: model timeout$/)
  } finally {
    failedEvaluator.close()
  }

  const stale = createHarness("html", [])
  try {
    const goal = stale.goals.set(stale.manager.get(stale.session.id), "检测过期窗口")
    await stale.runner.runTurn(stale.session.id, { ...goal, activeWindowId: "stale-window" }, goal.objective, true)
    assert.equal(stale.requests.length, 0)
    stale.manager.patch(stale.session.id, { html: html("stale revision") })
    await stale.runner.runTurn(stale.session.id, goal, goal.objective, false)
    assert.match(stale.goals.get(stale.session.id)?.pausedReason ?? "", /baseline is stale/i)
  } finally {
    stale.close()
  }
}

async function testAtomicAlignment(): Promise<void> {
  const harness = createHarness("html", [])
  try {
    const before = harness.manager.get(harness.session.id)
    const goal = harness.goals.set(before, "保持原子提交")
    const changed = { ...before, state: { ...before.state, inputValue: "should rollback" }, seq: before.seq + 1 }
    assert.throws(() => harness.sessionStore.save(changed, [{ type: "edited" }], undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      afterSaveInTransaction: () => {
        harness.goalStore.saveTransitionInTransaction({ ...goal, status: "paused", pausedReason: "rollback", updatedAt: Date.now() })
        throw new Error("goal write failed")
      }
    }), /goal write failed/)
    assert.equal(harness.manager.get(harness.session.id).state.inputValue, before.state.inputValue)
    assert.equal(harness.goalStore.get(harness.session.id)?.status, "active")
  } finally {
    harness.close()
  }
}

async function testManualInterventionAndResume(): Promise<void> {
  const harness = createHarness("html", [])
  try {
    let pauseReason = ""
    const pauseOnMutation = (reason: string) => {
      pauseReason = reason
      harness.goals.pause(harness.session.id, reason, harness.manager.get(harness.session.id))
    }
    harness.goals.set(harness.manager.get(harness.session.id), "允许人工介入")
    assert.throws(() => harness.manager.tweak(harness.session.id, { scope: "artifact", baseRevision: 0, operation: "set", key: "missing", value: "#fff" } as never))
    assert.equal(harness.goals.get(harness.session.id)?.status, "active")

    const running = createHarness("html", [], { holdRun: true })
    try {
      const runningGoal = running.goals.set(running.manager.get(running.session.id), "运行中被用户打断")
      const started = running.manager.start({
        requestId: "goal-owned-run", designSessionId: running.session.id, kind: "agent", prompt: "goal turn",
        goalTurn: { goalId: runningGoal.goalId, activeWindowId: runningGoal.activeWindowId, turn: 1, hiddenContinuation: false }
      })
      const owned = running.manager.getActiveRun(running.session.id)
      assert.equal(owned?.request.goalTurn?.goalId, runningGoal.goalId)
      running.goals.pause(running.session.id, "ordinary Design message requires explicit /goal resume", running.manager.get(running.session.id))
      if (owned?.request.goalTurn) running.manager.stop(running.session.id)
      assert.equal(running.manager.get(running.session.id).activeRunId, null)
      assert.equal(running.goals.get(running.session.id)?.status, "paused")
      void started
    } finally {
      running.close()
    }

    harness.goals.pause(harness.session.id, "ordinary message", harness.manager.get(harness.session.id))
    const pausedBaseline = harness.goals.get(harness.session.id)!.baseline
    const readOnly = harness.manager.start({ requestId: "paused-read-only", designSessionId: harness.session.id, kind: "answer", prompt: "页面现在是什么颜色？" })
    await harness.manager.waitForRunCompletion(harness.session.id, readOnly.activeRunId!)
    assert.deepEqual(harness.goals.get(harness.session.id)?.baseline, pausedBaseline)
    assert.equal(harness.manager.get(harness.session.id).state.artifactRevision, pausedBaseline.artifactRevision)

    harness.manager.patch(harness.session.id, { html: html("latest manual revision") })
    const latestRevisionBeforeResume = harness.manager.get(harness.session.id).state.artifactRevision
    const resumeControl = await harness.runner.control(harness.session.id, "/goal resume")
    assert.equal(resumeControl.startedRun, true)
    const resumedFromSlash = harness.goals.get(harness.session.id)
    assert.equal(resumedFromSlash?.status, "active")
    assert.equal(resumedFromSlash?.baseline.artifactRevision, latestRevisionBeforeResume)
    await waitFor(() => harness.manager.get(harness.session.id).activeRunId === null)
    await waitFor(() => harness.goals.get(harness.session.id)?.status === "complete")
    harness.goals.clear(harness.session.id)
    harness.goals.set(harness.manager.get(harness.session.id), "恢复后验证人工介入")
    assert.throws(() => harness.manager.patchHistory(harness.session.id, "undo", 0))
    assert.equal(harness.goals.get(harness.session.id)?.status, "active")
    await assert.rejects(() => harness.manager.edit(harness.session.id, { protocol: "design-edit/1" } as never), /命令无效/)
    assert.equal(harness.goals.get(harness.session.id)?.status, "active")

    const activeManager = new DesignRunManager(harness.sessionStore, {
      execute: async () => undefined,
      abort: () => undefined,
      finalize: (event) => event,
      publish: () => undefined,
      beforeUserMutation: (_id, reason) => pauseOnMutation(reason)
    })
    activeManager.patch(harness.session.id, { html: html("tweak") })
    harness.goals.clear(harness.session.id)
    harness.goals.set(activeManager.get(harness.session.id), "测试微调")
    activeManager.tweak(harness.session.id, { scope: "artifact", baseRevision: activeManager.get(harness.session.id).state.tweaks!.revision, operation: "set", key: "primary", value: "#ffffff" })
    assert.equal(pauseReason, "design tweak")
    assert.equal(harness.goals.get(harness.session.id)?.status, "paused")
    const resumed = harness.goals.resume(harness.session.id, activeManager.get(harness.session.id))
    assert.equal(resumed?.status, "active")
    assert.equal(resumed?.baseline.artifactRevision, activeManager.get(harness.session.id).state.artifactRevision)

    const document = await activeManager.inspectEditable(harness.session.id)
    const node = document.nodes.find((candidate) => candidate.text.length > 0)
    assert.ok(node)
    harness.goals.clear(harness.session.id)
    harness.goals.set(activeManager.get(harness.session.id), "测试直接编辑")
    await activeManager.edit(harness.session.id, {
      protocol: "design-edit/1", commandId: "edit-valid-1", baseRevision: activeManager.get(harness.session.id).state.artifactRevision ?? 0,
      variationId: null,
      operations: [{ type: "set_text", nodeId: node!.id, expectedHash: node!.hash, textSlotId: node!.text[0].id, value: "人工编辑" }]
    })
    assert.equal(harness.goals.get(harness.session.id)?.status, "paused")
    harness.goals.clear(harness.session.id)
    harness.goals.set(activeManager.get(harness.session.id), "测试历史回退")
    activeManager.patchHistory(harness.session.id, "undo", activeManager.get(harness.session.id).state.artifactRevision ?? 0)
    assert.equal(harness.goals.get(harness.session.id)?.status, "paused")

    harness.goals.clear(harness.session.id)
    const canvasGoal = harness.goals.set(harness.manager.get(harness.session.id), "测试画布人工修改")
    const beforeBaseline = canvasGoal.baseline
    pauseOnMutation("user canvas mutation revision 5")
    assert.equal(harness.goals.get(harness.session.id)?.status, "paused")
    assert.deepEqual(harness.goals.get(harness.session.id)?.baseline, beforeBaseline)
    const pausedAfterCanvasMutation = harness.goals.get(harness.session.id)!.baseline
    harness.goals.resume(harness.session.id, { ...harness.manager.get(harness.session.id), state: { ...harness.manager.get(harness.session.id).state, artifactRevision: 9 } })
    assert.equal(harness.goals.get(harness.session.id)?.baseline.artifactRevision, 9)
    assert.notDeepEqual(harness.goals.get(harness.session.id)?.baseline, pausedAfterCanvasMutation)

    harness.goals.clear(harness.session.id)
    harness.goals.set(harness.manager.get(harness.session.id), "测试远程消息")
    harness.goals.pause(harness.session.id, "remote Design message preempted the active goal", harness.manager.get(harness.session.id))
    assert.match(harness.goals.get(harness.session.id)?.pausedReason ?? "", /remote Design message/)
  } finally {
    harness.close()
  }
}

async function testRuntimeRestoreAndHydration(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "design-goal-db-"))
  const filePath = join(dir, "design.sqlite")
  const captured: CoworkEvent[] = []
  const previousReporter = getEventReporter()
  setEventReporter({ report: async (event) => { captured.push(event); return { ok: true, status: 200 } } })
  try {
    const harness = createHarness("html", [], { filePath, holdRun: true })
    const checkpoint: DesignGoalCheckpoint = {
      id: "restore-checkpoint", designSessionId: harness.session.id, goalId: "restore-goal", activeWindowId: "restore-window",
      runId: "restore-run", turn: 1, stage: "audit", verdict: "continue", reason: "保留检查点",
      artifactRevision: 1, tweakRevision: 0, canvasRevision: 0, layoutCheck: "skipped", evidence: ["safe evidence"], createdAt: Date.now()
    }
    const goal = harness.goals.set(harness.manager.get(harness.session.id), "恢复后继续")
    harness.goals.recordCheckpoint(harness.session.id, { ...checkpoint, goalId: goal.goalId, activeWindowId: goal.activeWindowId })
    const run = harness.manager.start({ requestId: "restore-run", designSessionId: harness.session.id, kind: "agent", prompt: "run", goalTurn: { goalId: goal.goalId, activeWindowId: goal.activeWindowId, turn: 1, hiddenContinuation: false } })
    assert.ok(run.activeRunId)
    harness.manager.interruptAll()
    assert.equal(harness.manager.get(harness.session.id).activeRunId, null)
    assert.equal(harness.goals.get(harness.session.id)?.status, "paused")
    harness.close()

    const reopened = makeDb(filePath)
    const reopenedGoals = new DesignGoalStore(reopened.db)
    assert.equal(reopenedGoals.get(harness.session.id)?.status, "paused")
    assert.equal(reopenedGoals.latestCheckpoint(harness.session.id)?.id, "restore-checkpoint")
    assert.ok(reopenedGoals.getEvents(harness.session.id).some((event) => event.kind === "runtime_restored"))
    reopened.db.close()
    for (const event of captured.filter((item) => item.eventName.startsWith("design.goal."))) assertMetadataOnly(event)
    assert.ok(captured.some((event) => event.eventName === "design.goal.paused"))
  } finally {
    setEventReporter(previousReporter)
    rmSync(dir, { recursive: true, force: true })
  }
}

async function testBlockedGuards(): Promise<void> {
  const maxTurns = createHarness("html", [{ verdict: "continue", reason: "仍需检查" }])
  try {
    const goal = maxTurns.goals.set(maxTurns.manager.get(maxTurns.session.id), "最大轮次", { maxTurns: 1 })
    await maxTurns.runner.runTurn(maxTurns.session.id, goal, goal.objective, false)
    assert.equal(maxTurns.goals.get(maxTurns.session.id)?.status, "paused")
    assert.match(maxTurns.goals.get(maxTurns.session.id)?.pausedReason ?? "", /turn|max/i)
  } finally { maxTurns.close() }

  const parseFailures = createHarness("html", [
    { verdict: "continue", reason: "parse 1", parseFailed: true },
    { verdict: "continue", reason: "parse 2", parseFailed: true },
    { verdict: "continue", reason: "parse 3", parseFailed: true },
    { verdict: "continue", reason: "parse 4", parseFailed: true }
  ])
  try {
    const goal = parseFailures.goals.set(parseFailures.manager.get(parseFailures.session.id), "解析失败")
    await parseFailures.runner.runTurn(parseFailures.session.id, goal, goal.objective, false)
    assert.equal(parseFailures.goals.get(parseFailures.session.id)?.status, "paused")
    assert.match(parseFailures.goals.get(parseFailures.session.id)?.pausedReason ?? "", /invalid JSON|parse/i)
  } finally { parseFailures.close() }
}

async function main(): Promise<void> {
  await testHtmlMultiTurn()
  await testVectorCanvas()
  await testRuntimeBlockingAndStaleGuards()
  await testAtomicAlignment()
  await testManualInterventionAndResume()
  await testRuntimeRestoreAndHydration()
  await testBlockedGuards()
  assert.deepEqual(parseDesignGoalSlashCommand("/goal status"), { type: "status" })
  assert.equal(parseDesignGoalSlashCommand("/goal 完成页面").type, "set")
  console.log("design-goal runtime IPC E2E passed")
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
