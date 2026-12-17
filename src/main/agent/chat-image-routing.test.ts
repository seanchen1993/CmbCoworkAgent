import { beforeEach, expect, it, vi } from "vitest"
import { resolveStandardTurnRouting } from "./standard-thread-turn"

const state = vi.hoisted(() => ({
  models: [
    { id: "text", apiKey: "fixture", source: "custom", tier: "premium", inputModalities: ["text"] },
    { id: "a", apiKey: "fixture", source: "custom", tier: "premium", inputModalities: ["text", "image"] },
    { id: "b", apiKey: "fixture", source: "custom", tier: "premium", inputModalities: ["text", "image"] }
  ],
  routing: { lastResolvedModelId: "", failoverStickyModelId: "", failoverStickyUntil: 0 },
  managed: ""
}))
vi.mock("../db", () => ({ getThreadCore: () => ({ metadata: JSON.stringify({ routingState: state.routing }) }) }))
vi.mock("../models/registry", () => ({
  getModelConfigs: () => state.models,
  getModelConfigByRef: (ref: string) => state.models.find(model => "custom:" + model.id === ref),
  toModelRef: (model: { id: string }) => "custom:" + model.id
}))
vi.mock("../harness-board/managed-run-model", () => ({ getManagedRunModelOverride: () => state.managed }))
vi.mock("./runtime", () => ({ createAgentRuntime: vi.fn() }))

const input = { taskSource: "chat", threadId: "thread", requiresImages: true,
  requestedModelId: "custom:a", routingMode: "auto" } as const

beforeEach(() => {
  state.routing.lastResolvedModelId = "custom:b"
  state.routing.failoverStickyModelId = "custom:b"
  state.routing.failoverStickyUntil = Date.now() + 60000
  state.models[1].apiKey = "fixture"
  state.models[2].apiKey = "fixture"
  state.managed = ""
})

it.each(["resume", "interrupt"] as const)("continues on the last eligible visual model for %s", async continuation => {
  state.routing.failoverStickyModelId = "custom:a"
  const result = await resolveStandardTurnRouting({ ...input, continuation })
  expect(result.orderedModelIds).toEqual(["custom:b", "custom:a"])
  expect(result.result?.layer).toBe("thread")
})

it("honors an unexpired failover preference, checking credentials and image capability again", async () => {
  expect((await resolveStandardTurnRouting(input)).effectiveModelId).toBe("custom:b")
  state.routing.failoverStickyUntil = Date.now() - 1000
  expect((await resolveStandardTurnRouting(input)).effectiveModelId).toBe("custom:a")
  state.models[2].apiKey = ""
  state.routing.failoverStickyModelId = "custom:text"
  state.routing.failoverStickyUntil = Date.now() + 60000
  expect((await resolveStandardTurnRouting({ ...input, continuation: "resume" })).orderedModelIds).toEqual(["custom:a"])
})

it.each([undefined, "resume", "interrupt"] as const)("keeps the frozen endpoint on %s despite visual history", async continuation => {
  const attachmentDelivery = { version: 1, modelId: "custom:text", capability: "text", mode: "text",
    omittedImages: 20 } as const
  const route = await resolveStandardTurnRouting({ ...input, continuation, attachmentDelivery, historyImages: true })
  expect(route.orderedModelIds).toEqual(["custom:text"])
  await expect(resolveStandardTurnRouting({ ...input, attachmentDelivery: { ...attachmentDelivery, mode: "images" } }))
    .rejects.toThrow("视觉能力")
})

it("never reroutes a frozen legacy image ID to a sticky, fallback or managed replacement", async () => {
  const request = { ...input, legacyFrozenImageReplay: true as const }
  const replay = await resolveStandardTurnRouting(request)
  expect(replay.orderedModelIds).toEqual(["custom:a"])
  expect(replay.result).toMatchObject({ resolvedModelId: "custom:a", fallbackChain: [], layer: "pinned" })
  await expect(resolveStandardTurnRouting({ ...request, requestedModelId: undefined })).rejects.toThrow("原投递模型不可用")
  await expect(resolveStandardTurnRouting({ ...request, requestedModelId: "custom:removed" })).rejects.toThrow("原投递模型不可用")
  await expect(resolveStandardTurnRouting({ ...request, requestedModelId: "custom:text" })).rejects.toThrow("视觉能力")
  state.managed = "custom:b"
  await expect(resolveStandardTurnRouting(request)).rejects.toThrow("原投递模型不可用")
  state.managed = ""
  state.models[1].apiKey = ""
  await expect(resolveStandardTurnRouting(request)).rejects.toThrow("原投递模型不可用")
})

it("keeps an explicit or managed pin regardless of continuity", async () => {
  expect((await resolveStandardTurnRouting({ ...input, routingMode: "pinned" })).orderedModelIds).toEqual(["custom:a"])
  state.managed = "custom:text"
  await expect(resolveStandardTurnRouting(input)).rejects.toThrow("视觉模型")
})
