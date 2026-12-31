import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
import { BUILTIN_DECISION_ID, DECISION_TIMEOUT_DEFAULT } from "../../shared/decision-model"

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
  vi.stubEnv("MAIN_VITE_DECISION_MODEL_UAT_BASE_URL", "")
  vi.stubEnv("MAIN_VITE_DECISION_MODEL_UAT_API_KEY", "")
  vi.resetModules()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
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
    streamReview: true,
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
    streamReview: false,
    turnCompletion: false,
    tool: false,
    hooks: true
  })
  const second = store.saveDecisionModel({ ...draft, name: "Pro", model: "pro", active: true })
  expect(second.models).toHaveLength(2)
  expect(second.activeId).not.toBe(id)
  expect(store.getActiveDecisionTurn()?.connection.model).toBe("pro")
  expect(store.getActiveDecisionTurn()?.features.streamReview).toBe(false)
  expect(turn.reviewSignal?.aborted).toBe(true)
  expect(store.getActiveDecisionTurn()?.reviewSignal?.aborted).toBe(false)
  expect(turn.connection.model).toBe("flash")
  expect(turn.features.streamReview).toBe(true)
  expect(store.removeDecisionModel(second.activeId!).activeId).toBeNull()
  expect(store.getActiveDecisionTurn()).toBeUndefined()
  store.saveDecisionModel(enable)
  expect(store.getActiveDecisionTurn()?.features.hooks).toBe(true)
  expect(store.getActiveDecisionTurn()?.features.streamReview).toBe(false)
  expect(store.getCustomModelConfigs()).toHaveLength(0)
  expect(readFileSync(join(root, "settings.json"), "utf8")).not.toContain(draft.apiKey)
  store.removeDecisionModel(id)
  expect(readFileSync(store.getEnvFilePath(), "utf8")).not.toContain(draft.apiKey)
})

const builtinUrl = "http://test.invalid/llm/decision-model-flash/v1"
function configureBuiltin() {
  vi.stubEnv("MAIN_VITE_DECISION_MODEL_UAT_BASE_URL", builtinUrl + "/")
  vi.stubEnv("MAIN_VITE_DECISION_MODEL_UAT_API_KEY", "builtin-test-key")
}

it.each([false, true])("keeps Flash opt-in with idleModelUseUat=%s", async (uat) => {
  configureBuiltin()
  const settings = join(root, "settings.json")
  writeFileSync(settings, JSON.stringify({ idleModelUseUat: uat }))
  const store = await import("../storage")
  const catalog = store.getDecisionCatalog()
  expect(catalog.activeId).toBeNull()
  expect(store.getActiveDecisionTurn()).toBeUndefined()
  expect(catalog.models).toEqual([
    {
      id: BUILTIN_DECISION_ID,
      name: "[内置]decision-model-flash",
      model: "decision-model-flash",
      baseUrl: builtinUrl,
      timeoutMs: 5000,
      hasApiKey: true
    }
  ])
  const input = { ...catalog.models[0], active: false, apiKey: "", timeoutMs: 200 }
  const send = vi.fn<typeof fetch>(async () =>
    Response.json({
      model: "decision-model-flash",
      answers: [{ name: "test", type: "predicate", probability: 1 }]
    })
  )
  vi.stubGlobal("fetch", send)
  const { requestDecision } = await import("./client")
  const result = await requestDecision(store.resolveDecisionConnection(input), "test", [
    { type: "predicate", name: "test", instructions: "test" }
  ])
  expect(result.ok).toBe(true)
  const [url, init] = send.mock.calls[0]
  expect(url).toBe(builtinUrl + "/decisions")
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer builtin-test-key")
  expect(JSON.parse(String(init?.body)).model).toBe("decision-model-flash")
  expect(store.getActiveDecisionTurn()).toBeUndefined()
  const saved = store.saveDecisionModel({ ...input, active: true })
  expect(saved.activeId).toBe(BUILTIN_DECISION_ID)
  expect(store.getActiveDecisionTurn()?.features.streamReview).toBe(true)
  expect(store.getActiveDecisionTurn()?.connection).toMatchObject({
    apiKey: "builtin-test-key",
    timeoutMs: 200,
    baseUrl: builtinUrl
  })
  expect(JSON.stringify(saved)).not.toContain("builtin-test-key")
  expect(readFileSync(settings, "utf8")).not.toContain("builtin-test-key")
  expect(store.saveDecisionModel(input).activeId).toBeNull()
  expect(store.getActiveDecisionTurn()).toBeUndefined()
})

it("locks the built-in connection for both testing and saving", async () => {
  configureBuiltin()
  const store = await import("../storage")
  const input = { ...store.getDecisionCatalog().models[0], active: true }
  for (const edit of [
    { name: "other" },
    { baseUrl: "https://other.invalid" },
    { model: "other" },
    { apiKey: "other" },
    { timeoutMs: 199 }
  ]) {
    expect(() => store.resolveDecisionConnection({ ...input, ...edit })).toThrow()
    expect(() => store.saveDecisionModel({ ...input, ...edit })).toThrow()
  }
  expect(() => store.removeDecisionModel(BUILTIN_DECISION_ID)).toThrow()
  expect(store.getActiveDecisionTurn()).toBeUndefined()
})

it("keeps custom credentials separate and never switches on missing built-in config", async () => {
  configureBuiltin()
  const store = await import("../storage")
  const custom = store.saveDecisionModel({
    ...draft,
    name: "decision-model-flash",
    model: "decision-model-flash",
    active: true
  })
  expect(custom.models.map((item) => item.name)).toEqual([
    "[内置]decision-model-flash",
    "decision-model-flash"
  ])
  const builtin = { ...custom.models[0], active: true, timeoutMs: 900 }
  const other = { ...custom.models[1], active: true }
  const previous = store.getActiveDecisionTurn()!
  expect(previous.connection.apiKey).toBe(draft.apiKey)
  store.saveDecisionModel(builtin)
  expect(previous.reviewSignal?.aborted).toBe(true)
  expect(store.getActiveDecisionTurn()?.connection.apiKey).toBe("builtin-test-key")
  expect(store.saveDecisionModel(other).activeId).toBe(other.id)
  expect(store.getActiveDecisionTurn()?.connection.apiKey).toBe(draft.apiKey)
  expect(store.removeDecisionModel(other.id)).toEqual({
    models: [{ ...custom.models[0], timeoutMs: 900 }],
    activeId: null
  })
  store.saveDecisionModel(builtin)
  expect(readFileSync(store.getEnvFilePath(), "utf8")).not.toContain("builtin-test-key")
  vi.stubEnv("MAIN_VITE_DECISION_MODEL_UAT_API_KEY", "")
  expect(store.getDecisionCatalog()).toEqual({ models: [], activeId: null })
  expect(store.getActiveDecisionTurn()).toBeUndefined()
  expect(() => store.resolveDecisionConnection(builtin)).toThrow()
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
