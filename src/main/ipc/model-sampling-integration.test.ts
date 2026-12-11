import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IpcMain } from "electron"
import { expect, it, vi } from "vitest"

it("uses only the selected model's explicit sampling on chat and connection-test requests", async () => {
  const root = mkdtempSync(join(tmpdir(), "cmb-sampling-wire-"))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", root)
  try {
    const legacy = {
      id: "legacy",
      name: "Legacy",
      model: "deepseek",
      baseUrl: "https://gateway.example.test/v1",
      temperature: 0.7,
      topP: 0.9,
      topK: 60
    }
    writeFileSync(join(root, "custom-models.json"), JSON.stringify([legacy]))
    const storage = await import("../storage")
    const { registerModelHandlers } = await import("./models")
    const { resolveModel } = await import("../routing")
    const { getModelConfigByRef } = await import("../models/registry")
    const { getModelInstance } = await import("../agent/runtime")

    const handle = vi.fn()
    registerModelHandlers({ handle, on: vi.fn() } as unknown as IpcMain)
    const testConnection = handle.mock.calls.find(([name]) => name === "models:testConnection")![1]
    let body: Record<string, unknown> = {}
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      body = JSON.parse(String(init.body))
      return Response.json({
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }
        ]
      })
    })

    const legacyRef = "custom:legacy"
    const other = {
      id: "other",
      name: "Other",
      model: "minimax",
      baseUrl: legacy.baseUrl,
      apiKey: "test"
    }
    // Test the upgraded legacy record before any form has been saved.
    expect((await testConnection({}, { id: legacyRef, apiKey: "test" })).success).toBe(true)
    expect(body).not.toHaveProperty("temperature")
    expect(body).not.toHaveProperty("top_p")
    expect(body).not.toHaveProperty("top_k")

    storage.upsertCustomModelConfig({ ...other, topP: 0.8 })
    storage.upsertCustomModelConfig({
      ...legacy,
      apiKey: "test",
      temperature: 0.6,
      topP: undefined,
      topK: undefined
    })
    for (const ref of ["custom:other", legacyRef]) {
      const route = await resolveModel({
        taskSource: "chat",
        routingMode: "pinned",
        requestedModelId: ref
      })
      const selected = getModelConfigByRef(route.resolvedModelId!)!
      await getModelInstance(selected, undefined, 1).invoke("test")
      expect(body.model).toBe(selected.model)
      expect(body.temperature).toBe(ref === legacyRef ? 0.6 : undefined)
      expect(body.top_p).toBe(ref === legacyRef ? undefined : 0.8)
      expect(body).not.toHaveProperty("top_k")
    }
    expect((await testConnection({}, { id: "custom:other" })).success).toBe(true)
    expect(body.top_p).toBe(0.8)
    expect((await testConnection({}, { id: "custom:other", topP: undefined })).success).toBe(true)
    expect(body).not.toHaveProperty("top_p")
    storage.upsertCustomModelConfig(other)
    expect((await testConnection({}, { id: "custom:other" })).success).toBe(true)
    expect(body).not.toHaveProperty("top_p")
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
