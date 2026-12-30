import { mkdtemp, readFile, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("electron", () => ({
  app: {}
}))

describe("stored model token budgets", () => {
  let tempHome: string
  let previousHome: string | undefined
  let previousUserProfile: string | undefined

  beforeEach(async () => {
    previousHome = process.env.HOME
    previousUserProfile = process.env.USERPROFILE
    tempHome = await mkdtemp(join(tmpdir(), "cmb-model-budget-"))
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
    vi.resetModules()
  })

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousUserProfile
    await rm(tempHome, { recursive: true, force: true })
  })

  it("keeps positive document tool declarations only on the same custom route", async () => {
    const storage = await import("./storage")
    const base = { id: "demo", name: "Demo", baseUrl: "http://127.0.0.1:3210/v1", model: "demo" }
    storage.upsertCustomModelConfig({ ...base, inputModalities: ["image"], documentTools: "text" })
    expect(storage.getCustomModelPublicConfigById(base.id)?.documentTools).toBe("text")
    storage.upsertCustomModelConfig(base)
    vi.resetModules()
    const again = await import("./storage")
    expect(again.getCustomModelPublicConfigById(base.id)?.documentTools).toBe("text")
    again.upsertCustomModelConfig({ ...base, model: "changed" })
    expect(again.getCustomModelPublicConfigById(base.id)?.documentTools).toBeUndefined()
  })

  it("retains a hidden opt-out through model and URL edits until explicitly re-enabled", async () => {
    const storage = await import("./storage")
    const base = { id: "demo", name: "Demo", baseUrl: "https://host.test/v1", model: "demo" }
    storage.upsertCustomModelConfig({ ...base, documentTools: "none" })
    storage.upsertCustomModelConfig({ ...base, baseUrl: "http://other.test/v1" })
    storage.upsertCustomModelConfig({ ...base, model: "changed" })
    vi.resetModules()
    const again = await import("./storage")
    expect(again.getCustomModelPublicConfigById(base.id)?.documentTools).toBe("none")
    again.upsertCustomModelConfig({ ...base, model: "changed", documentTools: "text" })
    expect(again.getCustomModelPublicConfigById(base.id)?.documentTools).toBe("text")
  })

  it("rejects new non-UI configurations that leave no room for retained context", async () => {
    const storage = await import("./storage")

    expect(() =>
      storage.upsertCustomModelConfig({
        name: "Invalid budget",
        baseUrl: "https://example.com/v1",
        model: "invalid-budget",
        maxTokens: 32_000,
        maxOutputTokens: 28_000,
        temperature: 0.1,
        topP: 0.95,
        topK: 40
      })
    ).toThrow("compaction trigger 3000 must exceed retained context 3200")
  })

  it("clamps an existing invalid output budget instead of breaking runtime creation", async () => {
    const storage = await import("./storage")
    const openworkDir = storage.getOpenworkDir()
    await writeFile(
      join(openworkDir, "custom-models.json"),
      JSON.stringify([
        {
          id: "legacy-budget",
          name: "Legacy budget",
          baseUrl: "https://example.com/v1",
          model: "legacy-budget",
          maxTokens: 32_000,
          maxOutputTokens: 28_000,
          temperature: 0.1,
          topP: 0.95,
          topK: 40
        }
      ])
    )

    expect(storage.getCustomModelConfigById("legacy-budget")).toMatchObject({
      maxTokens: 32_000,
      maxOutputTokens: 27_799
    })
    expect(storage.getCustomModelPublicConfigById("legacy-budget")).toMatchObject({
      maxTokens: 32_000,
      maxOutputTokens: 27_799
    })
  })

  it("retains the distinction between a legacy text default, declared text, and a failed catalog read", async () => {
    const storage = await import("./storage")
    const path = join(storage.getOpenworkDir(), "custom-models.json")
    const legacy = { id: "old", name: "old", baseUrl: "https://example.test/v1", model: "old", inputModalities: ["text"] }
    await writeFile(path, JSON.stringify([legacy]))
    expect(storage.getCustomModelConfigs(true)[0].inputModalitiesDeclared).toBe(false)
    storage.upsertCustomModelConfig({ ...legacy, inputModalities: ["text"] })
    expect(storage.getCustomModelConfigs(true)[0].inputModalitiesDeclared).toBe(true)
    await writeFile(path, "{")
    expect(() => storage.getCustomModelConfigs(true)).toThrow()
    await writeFile(path, JSON.stringify([legacy]))
    expect(storage.getCustomModelConfigs(true)[0].inputModalitiesDeclared).toBe(false)
  })

  it("keeps malformed modality fields undeclared without hiding other models", async () => {
    const storage = await import("./storage")
    const configs = [{}, false, "image", ["image"]].map((inputModalities, index) => ({
      id: "model-" + index, name: "Model " + index, model: "model-" + index,
      baseUrl: "https://example.test/v1", inputModalities, inputModalitiesDeclared: index < 3
    }))
    await writeFile(join(storage.getOpenworkDir(), "custom-models.json"), JSON.stringify(configs))
    const models = storage.getCustomModelConfigs(true)
    expect(models).toHaveLength(4)
    for (const { id } of configs) {
      const expected = id === "model-3"
        ? { inputModalitiesDeclared: true, inputModalities: ["text", "image"] }
        : { inputModalitiesDeclared: false, inputModalities: ["text"] }
      expect(models.find(model => model.id === id)).toMatchObject(expected)
      expect(storage.getCustomModelPublicConfigById(id)).toMatchObject(expected)
    }
  })

  it("round trips optional image limits through persisted and public model projections", async () => {
    const storage = await import("./storage")
    const imageInputLimits = {
      maxImages: 8,
      maxImageBytes: 1024,
      maxRequestBytes: 8192,
      estimatedTokensPerImage: 2048
    }
    const config = {
      name: "Vision",
      baseUrl: "https://example.com/v1",
      model: "vision",
      inputModalities: ["text", "image"] as ("text" | "image")[],
      imageInputLimits
    }
    const id = storage.upsertCustomModelConfig(config)
    vi.resetModules()
    const reloaded = await import("./storage")
    expect(
      reloaded.getCustomModelConfigs().find((item) => item.id === id)?.imageInputLimits
    ).toEqual(imageInputLimits)
    expect(reloaded.getCustomModelConfigById(id)?.imageInputLimits).toEqual(imageInputLimits)
    expect(reloaded.getCustomModelPublicConfigById(id)?.imageInputLimits).toEqual(imageInputLimits)
    reloaded.upsertCustomModelConfig({ ...config, id, imageInputLimits: undefined })
    expect(reloaded.getCustomModelConfigById(id)?.imageInputLimits).toBeUndefined()
  })

  it("normalizes invalid persisted image limits independently", async () => {
    const storage = await import("./storage")
    const id = storage.upsertCustomModelConfig({
      name: "Malformed vision",
      baseUrl: "https://example.com/v1",
      model: "vision",
      imageInputLimits: {
        maxImages: -3,
        maxImageBytes: 1.5,
        maxRequestBytes: Infinity,
        estimatedTokensPerImage: 8192
      }
    })
    expect(storage.getCustomModelConfigById(id)?.imageInputLimits).toEqual({
      estimatedTokensPerImage: 8192
    })
    expect(storage.getCustomModelPublicConfigById(id)?.imageInputLimits).toEqual({
      estimatedTokensPerImage: 8192
    })
  })

  it("resets all legacy sampling values, then preserves explicit settings across restart", async () => {
    const storage = await import("./storage")
    const root = storage.getOpenworkDir()
    const model = {
      id: "legacy", name: "Legacy", baseUrl: "https://example.test/v1", model: "qwen",
      inputModalities: ["text", "image"] as ("text" | "image")[],
      imageInputLimits: { maxImages: 3 }
    }
    const legacy = { temperature: 0.7, topP: 0.8, topK: 100, enableThinking: true }
    await writeFile(join(root, "custom-models.json"), JSON.stringify([{ ...model, ...legacy }]))
    await writeFile(join(root, "settings.json"), JSON.stringify({ builtinModelOverrides: { pro: legacy } }))
    expect(storage.getBuiltinModelOverrides().pro).toEqual({ enableThinking: true })
    expect(storage.getCustomModelConfigById(model.id)).toMatchObject({
      temperature: undefined, topP: undefined, topK: undefined, enableThinking: true
    })
    expect(JSON.parse(await readFile(join(root, "custom-models.json"), "utf8"))[0]).toEqual({
      ...model, enableThinking: true
    })
    storage.setBuiltinModelOverride("pro", { temperature: 0.1 })
    storage.upsertCustomModelConfig({ ...model, topP: 0.95, topK: 0 })
    vi.resetModules()
    const restarted = await import("./storage")
    expect(restarted.getBuiltinModelOverrides().pro.temperature).toBe(0.1)
    expect(restarted.getCustomModelPublicConfigById(model.id)).toMatchObject({
      temperature: undefined, topP: 0.95, topK: 0, imageInputLimits: { maxImages: 3 },
      inputModalities: ["text", "image"], inputModalitiesDeclared: true
    })
    restarted.upsertCustomModelConfig(model)
    expect(restarted.getCustomModelConfigById(model.id)?.topP).toBeUndefined()
  })

})
