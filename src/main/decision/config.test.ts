import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { BrowserWindow } from "electron"
import {
  registerAgentRunImplementation,
  startAgentRun,
  setCurrentDecisionTurn
} from "../agent/agent-run-service"
import { runWithHookAgentId } from "../hooks/execution-context"
import { withSubagentSessionCapture } from "../services/subagent-session-capture"
import { getDecisionTurn, reviewMode } from "./config"
import { DECISION_TIMEOUT_DEFAULT } from "../../shared/decision-model"

let root: string
const draft = {
  name: "Flash",
  baseUrl: "https://test.invalid/v1/",
  model: "flash",
  apiKey: "private-key",
  timeoutMs: DECISION_TIMEOUT_DEFAULT,
  active: false
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "decision-catalog-"))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", root)
  vi.resetModules()
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it("stores separate credentials and enables at most one model without changing chat defaults", async () => {
  const store = await import("../storage")
  expect(store.getOpenworkDir()).toBe(root)
  expect(store.getActiveDecisionTurn()).toBeUndefined()
  expect(store.getStoredRepetitionGuard()).toBe(true)
  expect(store.getStoredGarbledGuard()).toBe(false)
  store.setStoredRepetitionGuard(false)
  store.setStoredGarbledGuard(true)
  expect(store.getStoredRepetitionGuard()).toBe(false)
  expect(store.getStoredGarbledGuard()).toBe(true)
  const first = store.saveDecisionModel(draft)
  const id = first.models[0].id
  expect(first).toMatchObject({ activeId: null, models: [{ hasApiKey: true }] })
  expect(JSON.stringify(first)).not.toContain(draft.apiKey)
  const enable = { ...draft, apiKey: "", active: true, id }
  store.saveDecisionModel(enable)
  const turn = store.getActiveDecisionTurn()!
  expect(turn.features).toEqual({
    streamReview: false,
    turnCompletion: false,
    tool: false,
    hooks: false
  })
  expect(turn.connection).toMatchObject({ model: "flash", apiKey: draft.apiKey, timeoutMs: 5000 })
  expect(() =>
    store.resolveDecisionConnection({ ...enable, baseUrl: "https://other.invalid" })
  ).toThrow()
  expect(() => store.saveDecisionModel({ ...enable, timeoutMs: 10001 })).toThrow()
  store.setStoredDecisionFeatures({
    streamReview: true,
    turnCompletion: false,
    tool: false,
    hooks: true
  })
  const second = store.saveDecisionModel({ ...draft, name: "Pro", model: "pro", active: true })
  expect(second.models).toHaveLength(2)
  expect(second.activeId).not.toBe(id)
  expect(store.getActiveDecisionTurn()?.connection.model).toBe("pro")
  expect(turn.reviewSignal?.aborted).toBe(true)
  expect(store.getActiveDecisionTurn()?.reviewSignal?.aborted).toBe(false)
  expect(turn.connection.model).toBe("flash")
  expect(turn.features.streamReview).toBe(false)
  expect(store.removeDecisionModel(second.activeId!).activeId).toBeNull()
  expect(store.getActiveDecisionTurn()).toBeUndefined()
  store.saveDecisionModel(enable)
  expect(store.getActiveDecisionTurn()?.features.hooks).toBe(true)
  expect(store.getCustomModelConfigs()).toHaveLength(0)
  expect(readFileSync(join(root, "settings.json"), "utf8")).not.toContain(draft.apiKey)
  store.removeDecisionModel(id)
  expect(readFileSync(store.getEnvFilePath(), "utf8")).not.toContain(draft.apiKey)
})

it("only shadows enabled automatic checks when debugging", async () => {
  const store = await import("../storage")
  store.saveDecisionModel({ ...draft, active: true })
  const features = { streamReview: true, turnCompletion: false, tool: true, hooks: false }
  store.setStoredDecisionFeatures(features)
  vi.stubEnv("CMB_DECISION_SHADOW", "1")
  const turn = store.getActiveDecisionTurn()!
  expect(reviewMode(turn, "streamReview")).toBe("shadow")
  expect(reviewMode(turn, "turnCompletion")).toBe("off")
  expect(turn.features).toEqual(features)
  vi.stubEnv("CMB_DECISION_SHADOW", "")
  expect(reviewMode(store.getActiveDecisionTurn(), "streamReview")).toBe("active")
})

it("isolates desktop turns from workers, nested tools, bots and simultaneous runs", async () => {
  const delivery = { window: {} as BrowserWindow, isAvailable: () => true, send: vi.fn() }
  registerAgentRunImplementation(async (request, _, context) => {
    const turn = {
      features: { streamReview: true, turnCompletion: true, tool: true, hooks: true },
      connection: draft
    }
    setCurrentDecisionTurn(turn)
    await Promise.resolve()
    if (context.source !== "desktop") {
      expect(getDecisionTurn()).toBeUndefined()
      return
    }
    expect(getDecisionTurn(request.threadId)).toBe(turn)
    expect(getDecisionTurn("worker")).toBeUndefined()
    expect(runWithHookAgentId("child", () => getDecisionTurn())).toBeUndefined()
    withSubagentSessionCapture(
      { kind: "multi", threadId: request.threadId, subagentId: "child" },
      "child",
      () => expect(getDecisionTurn()).toBeUndefined()
    )
    expect(getDecisionTurn()).toBe(turn)
  })
  await Promise.all(
    (["desktop", "desktop", "bot", "scheduler", "heartbeat", "im"] as const).map(
      async (source, i) => {
        const handle = await startAgentRun({ threadId: String(i), message: "go" }, delivery, {
          source
        })
        await handle.completion
      }
    )
  )
  expect(getDecisionTurn()).toBeUndefined()
})
