import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resolveLegacyBotWorkModelRef } from "../../shared/bots/model-policy"
import { IDLE_MODEL_OUTSIDE_HOURS_MESSAGE } from "../../shared/idle-model-service-window"

const state = vi.hoisted(() => ({
  overrides: {} as Record<string, Record<string, unknown>>,
  customConfigs: [] as Array<Record<string, unknown>>,
  storedDefault: "",
  sapId: "12345678" as string | undefined,
  idleModelUseUat: false,
  send: vi.fn(),
  powerOn: vi.fn<(_event: string, listener: () => void) => void>(),
  powerOff: vi.fn()
}))

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: state.send }
      }
    ]
  },
  powerMonitor: { on: state.powerOn, removeListener: state.powerOff }
}))

vi.mock("../storage", () => ({
  DEFAULT_MAX_TOKENS: 128_000,
  MIN_MAX_TOKENS: 32_000,
  MAX_MAX_TOKENS: 1_000_000,
  DEFAULT_MAX_OUTPUT_TOKENS: 8_192,
  MIN_MAX_OUTPUT_TOKENS: 1,
  MAX_MAX_OUTPUT_TOKENS: 100_000,
  DEFAULT_TEMPERATURE: 0.1,
  MAX_TEMPERATURE: 2,
  DEFAULT_TOP_P: 0.95,
  MAX_TOP_P: 1,
  DEFAULT_TOP_K: 40,
  MIN_TOP_K: 0,
  MAX_TOP_K: 1_000,
  DEFAULT_THINKING_EFFORT: "high",
  getBuiltinModelOverrides: () => state.overrides,
  setBuiltinModelOverride: (id: string, value: Record<string, unknown>) => {
    state.overrides[id] = value
  },
  resetBuiltinModelOverride: (id: string) => {
    delete state.overrides[id]
  },
  getCustomModelConfigs: () => state.customConfigs,
  getStoredDefaultModelId: () => state.storedDefault,
  getStoredIdleModelUseUat: () => state.idleModelUseUat,
  getUserInfo: () => ({ sapId: state.sapId })
}))

import {
  getAvailableModelConfigOrDefault,
  getBuiltinModelConfigs,
  getBuiltinModelPublicConfigs,
  getDefaultModelConfig,
  getModelConfigByRef,
  getModelConfigs,
  getModelByTier,
  getSelectableModelConfigOrDefault,
  resetBuiltinModelOverride,
  startBuiltinModelAvailabilityRefresh,
  stopBuiltinModelAvailabilityRefresh,
  updateBuiltinModelOverride
} from "./registry"
import { getDesignModelConfig } from "../services/design/model-config"

beforeEach(() => {
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_PROD_BASE_URL", "")
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_PROD_API_KEY", "")
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_UAT_BASE_URL", "")
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_UAT_API_KEY", "")
  state.idleModelUseUat = false
  state.sapId = "12345678"
  stopBuiltinModelAvailabilityRefresh()
  state.overrides = {}
  state.customConfigs = []
  state.storedDefault = ""
  vi.restoreAllMocks()
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-03T22:30:00+08:00"))
  state.send.mockClear()
  state.powerOn.mockClear()
  state.powerOff.mockClear()
})

afterEach(() => {
  stopBuiltinModelAvailabilityRefresh()
  vi.useRealTimers()
})

function configureIdleModel() {
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_PROD_BASE_URL", "http://idle.example.test/pattern/llm/v1")
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_PROD_API_KEY", "idle-test-key")
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_UAT_BASE_URL", "http://idle-uat.example.test/pattern/llm/v1")
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_UAT_API_KEY", "idle-uat-test-key")
}

describe("builtin model registry", () => {
  it("defaults to production and switches the idle URL and credential together", () => {
    configureIdleModel()
    expect(getModelConfigByRef("builtin:idle-ultra")).toMatchObject({
      baseUrl: "http://idle.example.test/pattern/llm/v1",
      apiKey: "idle-test-key",
      model: "pro",
      idleModelEnvironment: "production",
      maxTokens: 200_000,
      enableThinking: true,
      enableThinkingEffort: true,
      thinkingEffort: "high"
    })
    state.idleModelUseUat = true
    expect(getModelConfigByRef("builtin:idle-ultra")).toMatchObject({
      baseUrl: "http://idle-uat.example.test/pattern/llm/v1",
      apiKey: "idle-uat-test-key",
      idleModelEnvironment: "uat",
      model: "pro",
      enableThinking: true,
      enableThinkingEffort: true,
      thinkingEffort: "high",
      notice: "当前使用 UAT 测试环境。",
      maxTokens: 200_000
    })
    state.idleModelUseUat = false
    expect(getModelConfigByRef("builtin:idle-ultra")?.apiKey).toBe("idle-test-key")
    expect(getModelConfigByRef("ultra")?.ref).toBe("builtin:maodou-ultra")
  })

  it("keeps saved Pro thinking overrides", () => {
    configureIdleModel()
    updateBuiltinModelOverride("idle-ultra", {
      enableThinking: false,
      thinkingEffort: "max"
    })
    expect(getModelConfigByRef("builtin:idle-ultra")).toMatchObject({
      enableThinking: false,
      enableThinkingEffort: false,
      thinkingEffort: "max"
    })
  })

  it.each([false, true])("does not borrow credentials across environments (UAT %s)", (useUat) => {
    configureIdleModel()
    state.idleModelUseUat = useUat
    vi.stubEnv(
      useUat ? "MAIN_VITE_IDLE_MODEL_UAT_API_KEY" : "MAIN_VITE_IDLE_MODEL_PROD_API_KEY",
      ""
    )
    expect(getModelConfigByRef("builtin:idle-ultra")?.apiKey).toBeUndefined()
    expect(getBuiltinModelPublicConfigs().find((item) => item.id === "idle-ultra")?.hasApiKey).toBe(
      false
    )
    expect(getAvailableModelConfigOrDefault()).toBeNull()
  })

  it.each([false, true])("does not fall back to another environment's URL (UAT %s)", (useUat) => {
    configureIdleModel()
    state.idleModelUseUat = useUat
    vi.stubEnv(
      useUat ? "MAIN_VITE_IDLE_MODEL_UAT_BASE_URL" : "MAIN_VITE_IDLE_MODEL_PROD_BASE_URL",
      ""
    )
    expect(getBuiltinModelConfigs()).toEqual([])
    expect(getAvailableModelConfigOrDefault()).toBeNull()
  })

  it("uses text for Maodou and preserves image input for custom models", () => {
    configureIdleModel()
    state.customConfigs = [
      {
        id: "vision",
        name: "Custom Vision",
        model: "vision",
        baseUrl: "https://custom.example.test/v1",
        inputModalities: ["text", "image"],
        imageInputLimits: { maxImages: 12, estimatedTokensPerImage: 8192 }
      }
    ]

    expect(getBuiltinModelConfigs().map((model) => model.inputModalities)).toEqual([
      ["text"],
      ["text"]
    ])
    expect(getModelConfigByRef("custom:vision")?.inputModalities).toEqual(["text", "image"])
    expect(getModelConfigByRef("custom:vision")?.imageInputLimits).toEqual({
      maxImages: 12,
      estimatedTokensPerImage: 8192
    })
  })

  it("publishes canonical Maodou names and locks their display name and request model", () => {
    configureIdleModel()
    state.overrides["idle-ultra"] = { name: "旧 Pro 名称", maxTokens: 256_000 }
    state.overrides["maodou-ultra"] = { name: "旧 Ultra 名称" }
    expect(getBuiltinModelConfigs().filter((item) => item.id === "idle-ultra")).toEqual([
      expect.objectContaining({
        name: "码豆模型PRO",
        model: "pro",
        maxTokens: 200_000,
        apiKey: "idle-test-key",
        transport: "idle-gateway",
        origin: "local"
      })
    ])
    const configs = getBuiltinModelPublicConfigs()
    const pro = configs.find((item) => item.id === "idle-ultra")!
    const ultra = configs.find((item) => item.id === "maodou-ultra")!
    expect(pro.lockedFields).toEqual(["baseUrl", "model", "apiKey", "name"])
    expect(pro.notice).toBeUndefined()
    expect(pro).not.toHaveProperty("apiKey")
    expect(ultra).toMatchObject({
      name: "闲时模型 Ultra",
      model: "ultra",
      maxTokens: 128_000,
      enableThinking: true,
      enableThinkingEffort: true,
      thinkingEffort: "high",
      lockedFields: ["baseUrl", "model", "apiKey", "name", "maxTokens"],
      notice: expect.stringContaining("北京时间 22:00 至次日 07:00")
    })
    for (const id of ["idle-ultra", "maodou-ultra"]) {
      expect(() => updateBuiltinModelOverride(id, { name: "新的显示名称" })).toThrow("显示名称由系统管理")
    }
  })

  it("edits and resets Pro context per environment, including saved UAT overrides", () => {
    configureIdleModel()
    const id = "idle-ultra"
    const ref = "builtin:idle-ultra"
    state.overrides[id] = { maxTokens: 256_000 }
    expect(getBuiltinModelPublicConfigs().find((model) => model.id === id)).toMatchObject({
      maxTokens: 200_000,
      lockedFields: ["baseUrl", "model", "apiKey", "name"]
    })
    expect(() => updateBuiltinModelOverride(id, { maxTokens: 31_999 })).toThrow("32000~1000000")
    expect(() =>
      updateBuiltinModelOverride(id, { maxTokens: 32_000, maxOutputTokens: 28_000 })
    ).toThrow("compaction trigger")
    updateBuiltinModelOverride(id, { maxTokens: 240_000 })
    expect(getAvailableModelConfigOrDefault(ref)?.maxTokens).toBe(240_000)
    expect(state.overrides[id]).toEqual({ maxTokens: 256_000, productionMaxTokens: 240_000 })
    expect(getModelConfigByRef("builtin:maodou-ultra")?.maxTokens).toBe(128_000)

    state.idleModelUseUat = true
    expect(getAvailableModelConfigOrDefault(ref)?.maxTokens).toBe(256_000)
    updateBuiltinModelOverride(id, { maxTokens: 260_000 })
    expect(state.overrides[id]).toEqual({ maxTokens: 260_000, productionMaxTokens: 240_000 })
    resetBuiltinModelOverride(id)
    expect(getAvailableModelConfigOrDefault(ref)?.maxTokens).toBe(200_000)
    expect(state.overrides[id]).toEqual({ productionMaxTokens: 240_000 })
    updateBuiltinModelOverride(id, { maxTokens: 256_000 })

    state.idleModelUseUat = false
    expect(getAvailableModelConfigOrDefault(ref)?.maxTokens).toBe(240_000)
    resetBuiltinModelOverride(id)
    expect(getAvailableModelConfigOrDefault(ref)?.maxTokens).toBe(200_000)
    expect(state.overrides[id]).toEqual({ maxTokens: 256_000 })
  })

  it.each([false, true])("locks Ultra at 128k with a stale context override (UAT %s)", (useUat) => {
    configureIdleModel()
    state.idleModelUseUat = useUat
    const id = "maodou-ultra"
    state.overrides[id] = { maxTokens: 256_000, temperature: 0.3 }

    expect(getAvailableModelConfigOrDefault(`builtin:${id}`)).toMatchObject({
      maxTokens: 128_000,
      temperature: 0.3
    })
    expect(getBuiltinModelPublicConfigs().find((model) => model.id === id)?.lockedFields).toContain("maxTokens")
    expect(() => updateBuiltinModelOverride(id, { maxTokens: 200_000 })).toThrow("固定为 128k")

    updateBuiltinModelOverride(id, { maxTokens: 128_000, temperature: 0.4 })
    expect(state.overrides[id]).toEqual({ temperature: 0.4 })
  })

  it("defaults to Pro with a retired MiniMax preference and lists only Maodou built-ins", () => {
    configureIdleModel()
    const proRef = "builtin:idle-ultra"
    const minimaxRef = "builtin:minimax-m2p5-229b-w8a8"

    expect(getBuiltinModelPublicConfigs().map((model) => model.ref)).toEqual([proRef, "builtin:maodou-ultra"])
    expect(getModelConfigs()[0]?.ref).toBe(proRef)
    expect(getDefaultModelConfig()?.ref).toBe(proRef)
    expect(getModelByTier("premium")?.ref).toBe(proRef)
    expect(getModelConfigByRef(minimaxRef)).toBeNull()
    expect(getAvailableModelConfigOrDefault(minimaxRef)?.ref).toBe(proRef)

    state.storedDefault = minimaxRef
    expect(getDefaultModelConfig()?.ref).toBe(proRef)
    expect(getModelByTier("premium")?.ref).toBe(proRef)

    state.sapId = undefined
    expect(getAvailableModelConfigOrDefault()).toBeNull()
    expect(getModelByTier("premium")).toBeNull()
  })

  it("keeps production Pro available when Ultra closes and preserves saved pins", () => {
    configureIdleModel()
    const proRef = "builtin:idle-ultra"
    const ultraRef = "builtin:maodou-ultra"
    state.sapId = "ABCDEFGH"
    state.storedDefault = ultraRef
    expect(getAvailableModelConfigOrDefault(ultraRef)?.ref).toBe(ultraRef)

    vi.setSystemTime(new Date("2026-11-04T07:00:00+08:00"))
    expect(getBuiltinModelPublicConfigs().find((item) => item.ref === ultraRef)).toMatchObject({
      unavailableReason: IDLE_MODEL_OUTSIDE_HOURS_MESSAGE
    })
    expect(() => getAvailableModelConfigOrDefault(ultraRef)).toThrow(IDLE_MODEL_OUTSIDE_HOURS_MESSAGE)
    expect(getAvailableModelConfigOrDefault(proRef)?.ref).toBe(proRef)
    expect(getAvailableModelConfigOrDefault()?.ref).toBe(proRef)
    expect(getModelByTier("premium")?.ref).toBe(proRef)
    expect(getDefaultModelConfig()?.ref).toBe(ultraRef)
  })

  it("selects a configured Ultra for an idle conversation outside service hours", () => {
    configureIdleModel()
    vi.setSystemTime(new Date("2026-11-04T12:00:00+08:00"))
    const ultraRef = "builtin:maodou-ultra"
    state.storedDefault = ultraRef

    expect(getSelectableModelConfigOrDefault(ultraRef)).toMatchObject({
      ref: ultraRef,
      maxTokens: 128_000,
      unavailableReason: IDLE_MODEL_OUTSIDE_HOURS_MESSAGE
    })
    expect(getSelectableModelConfigOrDefault()?.ref).toBe("builtin:idle-ultra")
    expect(() => getAvailableModelConfigOrDefault(ultraRef)).toThrow(IDLE_MODEL_OUTSIDE_HOURS_MESSAGE)

    state.sapId = undefined
    expect(getSelectableModelConfigOrDefault(ultraRef)).toBeNull()
  })

  it("notifies the UI at closing and on resume, then releases the timer and listener", async () => {
    configureIdleModel()
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    vi.setSystemTime(new Date("2026-11-04T06:59:59.990+08:00"))
    startBuiltinModelAvailabilityRefresh()
    startBuiltinModelAvailabilityRefresh()
    expect(state.powerOn).toHaveBeenCalledTimes(1)
    state.send.mockClear()
    await vi.advanceTimersByTimeAsync(10)
    expect(state.send).toHaveBeenCalledWith("models:changed")
    expect(getModelConfigByRef("builtin:maodou-ultra")?.unavailableReason).toBe(IDLE_MODEL_OUTSIDE_HOURS_MESSAGE)

    state.send.mockClear()
    vi.setSystemTime(new Date("2026-11-04T22:00:00+08:00"))
    const resume = state.powerOn.mock.calls.find(([event]) => event === "resume")![1]
    resume()
    expect(state.send).toHaveBeenCalledTimes(1)
    expect(getModelConfigByRef("builtin:maodou-ultra")?.unavailableReason).toBeUndefined()

    stopBuiltinModelAvailabilityRefresh()
    expect(state.powerOff).toHaveBeenCalledWith("resume", resume)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps both UAT models available all day with a letter-only SAP ID", () => {
    configureIdleModel()
    state.idleModelUseUat = true
    state.sapId = "ABCDEFGH"
    state.storedDefault = "builtin:idle-ultra"
    for (const hour of ["00", "07", "12", "21", "22"]) {
      vi.setSystemTime(new Date(`2026-10-28T${hour}:00:00+08:00`))
      expect(getAvailableModelConfigOrDefault("builtin:idle-ultra")?.model).toBe("pro")
      expect(getAvailableModelConfigOrDefault("builtin:maodou-ultra")?.model).toBe("ultra")
      expect(getAvailableModelConfigOrDefault()?.id).toBe("idle-ultra")
      expect(getModelByTier("premium")?.id).toBe("idle-ultra")
    }
    state.sapId = undefined
    expect(getModelConfigByRef("builtin:idle-ultra")?.unavailableReason).toContain("SAP")
    expect(getAvailableModelConfigOrDefault("builtin:idle-ultra")).toBeNull()
    expect(getDefaultModelConfig()?.id).toBe("idle-ultra")
  })

  it("stores only user fields that differ from the managed defaults", () => {
    configureIdleModel()
    updateBuiltinModelOverride("idle-ultra", {
      name: "码豆模型PRO",
      temperature: 0.4,
      maxTokens: 200_000
    })

    expect(state.overrides["idle-ultra"]).toEqual({ temperature: 0.4 })
    expect(getModelConfigByRef("builtin:idle-ultra")?.temperature).toBe(0.4)
  })

  it("ignores a corrupted local override instead of hiding the managed model", () => {
    configureIdleModel()
    state.overrides["idle-ultra"] = { productionMaxTokens: "invalid" }

    expect(getModelConfigByRef("builtin:idle-ultra")).toMatchObject({
      maxTokens: 200_000,
      origin: "local"
    })
  })

  it("keeps explicit custom and builtin references distinct when their IDs collide", () => {
    configureIdleModel()
    state.customConfigs = [
      {
        id: "idle-ultra",
        name: "Custom collision",
        baseUrl: "https://custom.example.com/v1",
        model: "custom-collision-model",
        apiKey: "custom-key"
      }
    ]

    expect(getModelConfigByRef("custom:idle-ultra")).toMatchObject({
      source: "custom",
      model: "custom-collision-model"
    })
    expect(getModelConfigByRef("builtin:idle-ultra")).toMatchObject({
      source: "builtin",
      model: "pro"
    })
  })

  it("orders the saved custom default before managed models", () => {
    configureIdleModel()
    state.customConfigs = [
      {
        id: "saved-default",
        name: "Saved Default",
        baseUrl: "https://custom.example.com/v1",
        model: "saved-default",
        apiKey: "custom-key"
      }
    ]
    state.storedDefault = "custom:saved-default"

    expect(getModelConfigs()[0]).toMatchObject({
      ref: "custom:saved-default",
      source: "custom"
    })
    expect(getDefaultModelConfig()).toMatchObject({ ref: "custom:saved-default" })
  })

  it("keeps Bot legacy alias restoration consistent with execution when the display default reorders providers", () => {
    const configs = [
      { id: "provider-a", model: "same-api-model", apiKey: "a", name: "A", baseUrl: "https://a.example.com" },
      { id: "provider-b", model: "same-api-model", apiKey: "b", name: "B", baseUrl: "https://b.example.com" }
    ]
    state.customConfigs = configs
    state.storedDefault = "custom:provider-b"
    expect(getModelConfigs()[0].ref).toBe("custom:provider-b")
    const restored = resolveLegacyBotWorkModelRef("custom:same-api-model", configs)
    expect(restored).toBe("custom:provider-a")
    expect(getModelConfigByRef(restored)).toEqual(getModelConfigByRef("custom:same-api-model"))
  })

  it("can still select a user's custom MiniMax configuration", () => {
    state.customConfigs = [
      {
        id: "my-minimax",
        name: "Custom MiniMax",
        baseUrl: "https://custom.example.com/v1",
        model: "minimax-m2p5-229b-w8a8",
        apiKey: "custom-key"
      }
    ]
    state.storedDefault = "custom:my-minimax"

    expect(getAvailableModelConfigOrDefault("builtin:minimax-m2p5-229b-w8a8")).toMatchObject({
      ref: "custom:my-minimax",
      source: "custom"
    })
  })

  it("rejects zero-valued sampling parameters consistently", () => {
    configureIdleModel()

    expect(() => updateBuiltinModelOverride("idle-ultra", { temperature: 0 })).toThrow("(0, 2]")
    expect(() => updateBuiltinModelOverride("idle-ultra", { topP: 0 })).toThrow("(0, 1]")
    expect(() =>
      updateBuiltinModelOverride("idle-ultra", {
        enableThinking: "false" as unknown as boolean
      })
    ).toThrow("true 或 false")
  })

  it("rejects builtin overrides whose output budget prevents compaction", () => {
    configureIdleModel()

    expect(() =>
      updateBuiltinModelOverride("idle-ultra", {
        maxTokens: 32_000,
        maxOutputTokens: 28_000
      })
    ).toThrow("compaction trigger 3000 must exceed retained context 3200")
  })
})

describe("Design model configuration", () => {
  beforeEach(() => {
    configureIdleModel()
    state.customConfigs = [{
      id: "idle-ultra", model: "custom-design", baseUrl: "https://custom.example.com/v1",
      apiKey: "custom-test-key", maxTokens: 128_000
    }]
  })

  it("uses the selected builtin's endpoint and credential even with a same-ID custom model", () => {
    expect(getDesignModelConfig("builtin:idle-ultra")).toMatchObject({
      ref: "builtin:idle-ultra", model: "pro",
      baseUrl: "http://idle.example.test/pattern/llm/v1", apiKey: "idle-test-key"
    })
    expect(getDesignModelConfig("custom:idle-ultra")).toMatchObject({
      ref: "custom:idle-ultra", model: "custom-design", apiKey: "custom-test-key"
    })
  })

  it("recovers corrupted builtin refs and legacy bare custom IDs", () => {
    expect(getDesignModelConfig("custom:builtin:idle-ultra")?.ref).toBe("builtin:idle-ultra")
    expect(getDesignModelConfig("idle-ultra")?.ref).toBe("custom:idle-ultra")
  })

  it("uses the saved builtin default when no model was selected", () => {
    state.storedDefault = "builtin:maodou-ultra"
    expect(getDesignModelConfig()?.ref).toBe("builtin:maodou-ultra")
  })

  it("does not silently send to another model when the selected model is missing or has no key", () => {
    vi.stubEnv("MAIN_VITE_IDLE_MODEL_PROD_API_KEY", "")
    expect(getDesignModelConfig("builtin:idle-ultra")).toBeNull()
    expect(getDesignModelConfig("builtin:minimax-m2p5-229b-w8a8")).toBeNull()
    expect(getDesignModelConfig("custom:removed")).toBeNull()
    expect(getDesignModelConfig("custom:idle-ultra")?.ref).toBe("custom:idle-ultra")
  })

  it("requires a SAP ID for an explicit Maodou selection", () => {
    state.sapId = undefined
    expect(getDesignModelConfig("builtin:idle-ultra")).toBeNull()
    expect(getDesignModelConfig("custom:idle-ultra")?.ref).toBe("custom:idle-ultra")
  })
})
