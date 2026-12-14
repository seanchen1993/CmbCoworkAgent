import { mkdtemp, rm, writeFile } from "fs/promises"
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
})
