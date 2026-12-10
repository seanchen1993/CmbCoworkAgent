import { normalizeImageInputLimits } from "../../shared/chat-image-budget"
import { BrowserWindow, powerMonitor } from "electron"
import {
  assertIdleModelServiceHours,
  getIdleModelServiceWindow,
  IDLE_MODEL_OUTSIDE_HOURS_MESSAGE,
  isIdleModelOutsideServiceHours
} from "../../shared/idle-model-service-window"
import {
  MAODOU_PRO_MODEL_ID,
  MAODOU_PRO_MODEL_NAME,
  IDLE_ULTRA_MODEL_ID,
  IDLE_ULTRA_MODEL_NAME,
  MAODOU_PRO_MODEL_DEFAULT_MAX_TOKENS,
  IDLE_ULTRA_MODEL_MAX_TOKENS,
  IDLE_MODEL_NOTICE,
  IDLE_MODEL_UAT_NOTICE,
  IDLE_MODEL_SAP_REQUIRED_MESSAGE,
  isModelAvailable,
  isModelSelectable,
  isValidSapId,
  modelInputModalities,
  type BuiltinModelLockedField,
  type RemoteModelCatalogItem
} from "../../shared/model-catalog"
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  DEFAULT_THINKING_EFFORT,
  DEFAULT_TOP_K,
  DEFAULT_TOP_P,
  MAX_MAX_OUTPUT_TOKENS,
  MAX_MAX_TOKENS,
  MAX_TEMPERATURE,
  MAX_TOP_K,
  MAX_TOP_P,
  MIN_MAX_OUTPUT_TOKENS,
  MIN_MAX_TOKENS,
  MIN_TOP_K,
  getBuiltinModelOverrides,
  getCustomModelConfigs,
  getStoredDefaultModelId,
  getStoredIdleModelUseUat,
  getUserInfo,
  resetBuiltinModelOverride as resetStoredBuiltinModelOverride,
  setStoredDefaultModelId,
  setBuiltinModelOverride as setStoredBuiltinModelOverride,
  type BuiltinModelOverride,
  type StoredBuiltinModelOverride,
  type CustomModelConfig
} from "../storage"
import { calculateSummarizationTriggerTokens } from "../../shared/model-token-budget"

export type ModelSource = "builtin" | "custom"
export type BuiltinModelOrigin = "remote" | "fallback" | "local"
export type ModelRef = `builtin:${string}` | `custom:${string}`

export interface ResolvedModelConfig extends CustomModelConfig {
  ref: ModelRef
  source: ModelSource
  origin?: BuiltinModelOrigin
}

export interface BuiltinModelPublicConfig extends Omit<ResolvedModelConfig, "apiKey"> {
  source: "builtin"
  hasApiKey: boolean
  lockedFields: BuiltinModelLockedField[]
}

interface BuiltinModelDefinition extends CustomModelConfig {
  source: "builtin"
  origin: BuiltinModelOrigin
}

const MAODOU_GATEWAY_MODELS = [
  {
    id: MAODOU_PRO_MODEL_ID,
    name: MAODOU_PRO_MODEL_NAME,
    model: "pro",
    maxTokens: MAODOU_PRO_MODEL_DEFAULT_MAX_TOKENS
  },
  {
    id: IDLE_ULTRA_MODEL_ID,
    name: IDLE_ULTRA_MODEL_NAME,
    model: "ultra",
    maxTokens: IDLE_ULTRA_MODEL_MAX_TOKENS
  }
] as const

let serviceWindowTimer: ReturnType<typeof setTimeout> | null = null
let lastServiceWindowOpen: boolean | undefined

function refreshServiceWindow(): void {
  if (serviceWindowTimer) clearTimeout(serviceWindowTimer)
  const now = Date.now()
  const { available, nextChangeAt } = getIdleModelServiceWindow(now)
  if (
    lastServiceWindowOpen !== undefined &&
    lastServiceWindowOpen !== available &&
    !getStoredIdleModelUseUat()
  ) {
    notifyModelChanges()
  }
  lastServiceWindowOpen = available
  // Check sooner if the system clock moves. Requests check their own admission.
  serviceWindowTimer = setTimeout(
    refreshServiceWindow,
    Math.max(1, Math.min(nextChangeAt - now, 60_000))
  )
  serviceWindowTimer.unref?.()
}

export function notifyModelChanges(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("models:changed")
    }
  }
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
}

function requireUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("baseUrl 不能为空")
  const normalized = value.trim()
  const parsed = new URL(normalized)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("baseUrl 必须使用 http/https")
  }
  return normalized
}

function optionalNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = false,
  exclusiveMin = false
): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("模型数值参数必须是有限数字")
  }
  const normalized = integer ? Math.floor(value) : value
  if ((exclusiveMin ? normalized <= min : normalized < min) || normalized > max) {
    throw new Error(`模型数值参数超出范围 ${exclusiveMin ? `(${min}, ${max}]` : `${min}~${max}`}`)
  }
  return normalized
}

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "boolean") throw new Error("模型布尔参数必须是 true 或 false")
  return value
}

function modelPreset(
  model: string
): Required<
  Pick<
    CustomModelConfig,
    | "maxTokens"
    | "maxOutputTokens"
    | "temperature"
    | "topP"
    | "topK"
    | "interleavedThinking"
    | "enableThinking"
    | "enableThinkingEffort"
    | "thinkingEffort"
    | "tier"
  >
> {
  const isMiniMax = /minimax/i.test(model)
  const isDeepSeekFlash = /deepseek.*flash/i.test(model)
  return {
    maxTokens: DEFAULT_MAX_TOKENS,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: isMiniMax ? 1 : DEFAULT_TEMPERATURE,
    topP: DEFAULT_TOP_P,
    topK: DEFAULT_TOP_K,
    enableThinking: isMiniMax,
    enableThinkingEffort: false,
    interleavedThinking: isMiniMax,
    thinkingEffort: DEFAULT_THINKING_EFFORT,
    tier: isDeepSeekFlash ? "economy" : "premium"
  }
}

function normalizeDefinition(
  item: RemoteModelCatalogItem,
  origin: BuiltinModelOrigin
): BuiltinModelDefinition {
  if (!item || typeof item !== "object") throw new Error("模型配置必须是对象")
  const model = typeof item.model === "string" ? item.model.trim() : ""
  if (!model) throw new Error("model 不能为空")
  const id = (typeof item.id === "string" ? item.id.trim() : "") || slugify(model)
  if (!id) throw new Error("无法生成稳定模型 ID")
  const preset = modelPreset(model)
  const enableThinking = optionalBoolean(item.enableThinking, preset.enableThinking)
  const enableThinkingEffort =
    enableThinking && optionalBoolean(item.enableThinkingEffort, preset.enableThinkingEffort)
  const interleavedThinking =
    enableThinking &&
    /minimax/i.test(model) &&
    optionalBoolean(item.interleavedThinking, preset.interleavedThinking)
  const apiKey =
    typeof item.apiKey === "string" && item.apiKey.trim() ? item.apiKey.trim() : undefined

  const definition: BuiltinModelDefinition = {
    id,
    name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : model,
    baseUrl: requireUrl(item.baseUrl),
    inputModalities: modelInputModalities(item.inputModalities),
    inputModalitiesDeclared: Array.isArray(item.inputModalities) &&
      (item.inputModalities.includes("text") || item.inputModalities.includes("image")),
    imageInputLimits: normalizeImageInputLimits(item.imageInputLimits),
    model,
    apiKey,
    maxTokens: optionalNumber(
      item.maxTokens,
      preset.maxTokens,
      MIN_MAX_TOKENS,
      MAX_MAX_TOKENS,
      true
    ),
    maxOutputTokens: optionalNumber(
      item.maxOutputTokens,
      preset.maxOutputTokens,
      MIN_MAX_OUTPUT_TOKENS,
      MAX_MAX_OUTPUT_TOKENS,
      true
    ),
    temperature: optionalNumber(
      item.temperature,
      preset.temperature,
      0,
      MAX_TEMPERATURE,
      false,
      true
    ),
    topP: optionalNumber(item.topP, preset.topP, 0, MAX_TOP_P, false, true),
    topK: optionalNumber(item.topK, preset.topK, MIN_TOP_K, MAX_TOP_K, true),
    enableThinking,
    enableThinkingEffort,
    interleavedThinking,
    thinkingEffort:
      item.thinkingEffort === "low" ||
      item.thinkingEffort === "high" ||
      item.thinkingEffort === "max"
        ? item.thinkingEffort
        : preset.thinkingEffort,
    tier: item.tier === "economy" ? "economy" : item.tier === "premium" ? "premium" : preset.tier,
    source: "builtin",
    origin
  }
  calculateSummarizationTriggerTokens(definition.maxTokens!, definition.maxOutputTokens!)
  return definition
}

function getBaseDefinitions(): BuiltinModelDefinition[] {
  const environment = getStoredIdleModelUseUat()
    ? {
        idleModelEnvironment: "uat" as const,
        baseUrl: import.meta.env.MAIN_VITE_IDLE_MODEL_UAT_BASE_URL,
        apiKey: import.meta.env.MAIN_VITE_IDLE_MODEL_UAT_API_KEY
      }
    : {
        idleModelEnvironment: "production" as const,
        baseUrl: import.meta.env.MAIN_VITE_IDLE_MODEL_PROD_BASE_URL,
        apiKey: import.meta.env.MAIN_VITE_IDLE_MODEL_PROD_API_KEY
      }
  const baseUrl = (environment.baseUrl ?? "").trim()
  if (!baseUrl) return []
  return MAODOU_GATEWAY_MODELS.map((preset) => ({
    ...normalizeDefinition(
      {
        ...preset,
        baseUrl,
        apiKey: environment.apiKey,
        enableThinking: true,
        enableThinkingEffort: true,
        thinkingEffort: "high",
        tier: "premium"
      },
      "local"
    ),
    transport: "idle-gateway",
    idleModelEnvironment: environment.idleModelEnvironment,
    notice:
      environment.idleModelEnvironment === "uat"
        ? IDLE_MODEL_UAT_NOTICE
        : preset.model === "ultra" ? IDLE_MODEL_NOTICE : undefined
  }))
}

function getLockedContextWindow(config: CustomModelConfig): number | undefined {
  return config.transport === "idle-gateway" && config.model === "ultra" ? config.maxTokens : undefined
}

function getProContextOverrideField(config: CustomModelConfig): "maxTokens" | "productionMaxTokens" | undefined {
  if (config.transport !== "idle-gateway" || config.model !== "pro") return undefined
  return config.idleModelEnvironment === "uat" ? "maxTokens" : "productionMaxTokens"
}

function normalizeOverride(
  override: BuiltinModelOverride | undefined,
  base: BuiltinModelDefinition
): BuiltinModelOverride {
  if (!override) return {}
  const enableThinking = optionalBoolean(override.enableThinking, base.enableThinking ?? false)
  const normalized: BuiltinModelOverride = {
    ...(base.transport !== "idle-gateway" && typeof override.name === "string" && override.name.trim()
      ? { name: override.name.trim() }
      : {}),
    maxTokens: optionalNumber(
      override.maxTokens,
      base.maxTokens!,
      MIN_MAX_TOKENS,
      MAX_MAX_TOKENS,
      true
    ),
    maxOutputTokens: optionalNumber(
      override.maxOutputTokens,
      base.maxOutputTokens!,
      MIN_MAX_OUTPUT_TOKENS,
      MAX_MAX_OUTPUT_TOKENS,
      true
    ),
    temperature: optionalNumber(
      override.temperature,
      base.temperature!,
      0,
      MAX_TEMPERATURE,
      false,
      true
    ),
    topP: optionalNumber(override.topP, base.topP!, 0, MAX_TOP_P, false, true),
    topK: optionalNumber(override.topK, base.topK!, MIN_TOP_K, MAX_TOP_K, true),
    enableThinking,
    enableThinkingEffort:
      enableThinking &&
      optionalBoolean(override.enableThinkingEffort, base.enableThinkingEffort ?? false),
    interleavedThinking:
      enableThinking &&
      /minimax/i.test(base.model) &&
      optionalBoolean(override.interleavedThinking, base.interleavedThinking ?? false),
    thinkingEffort:
      override.thinkingEffort === "low" ||
      override.thinkingEffort === "high" ||
      override.thinkingEffort === "max"
        ? override.thinkingEffort
        : base.thinkingEffort,
    tier:
      override.tier === "economy" ? "economy" : override.tier === "premium" ? "premium" : base.tier
  }
  calculateSummarizationTriggerTokens(normalized.maxTokens!, normalized.maxOutputTokens!)
  return normalized
}

export function getBuiltinModelConfigs(): ResolvedModelConfig[] {
  const overrides = getBuiltinModelOverrides()
  return getBaseDefinitions().map((base) => {
    let override: BuiltinModelOverride = {}
    try {
      const stored = overrides[base.id]
      const lockedMaxTokens = getLockedContextWindow(base)
      const contextField = getProContextOverrideField(base) ?? "maxTokens"
      override = normalizeOverride(
        stored ? { ...stored, maxTokens: lockedMaxTokens ?? stored[contextField] } : undefined,
        base
      )
    } catch (error) {
      console.warn(`[Models] Ignoring invalid local override for ${base.id}:`, error)
    }
    return {
      ...base,
      ...override,
      ...(!isValidSapId(getUserInfo()?.sapId)
        ? { unavailableReason: IDLE_MODEL_SAP_REQUIRED_MESSAGE }
        : isIdleModelOutsideServiceHours(base)
          ? { unavailableReason: IDLE_MODEL_OUTSIDE_HOURS_MESSAGE }
          : {}),
      ref: `builtin:${base.id}`,
      source: "builtin",
      origin: base.origin
    }
  })
}

export function getBuiltinModelPublicConfigs(): BuiltinModelPublicConfig[] {
  return getBuiltinModelConfigs().map(({ apiKey, ...config }) => ({
    ...config,
    source: "builtin",
    hasApiKey: Boolean(apiKey),
    lockedFields: [
      "baseUrl",
      "model",
      "apiKey",
      ...(config.transport === "idle-gateway" ? ["name" as const] : []),
      ...(getLockedContextWindow(config) !== undefined ? ["maxTokens" as const] : [])
    ]
  }))
}

function collectModelConfigs(strict = false): ResolvedModelConfig[] {
  const custom = getCustomModelConfigs(strict).map(
    (config): ResolvedModelConfig => ({
      ...config,
      ref: `custom:${config.id}`,
      source: "custom"
    })
  )
  return [...getBuiltinModelConfigs(), ...custom]
}

export function resolveModelConfigFromList(
  configs: ResolvedModelConfig[],
  value: string | undefined | null
): ResolvedModelConfig | null {
  const raw = value?.trim()
  if (!raw) return null
  if (raw.startsWith("builtin:")) {
    const id = raw.slice("builtin:".length)
    return configs.find((config) => config.source === "builtin" && config.id === id) ?? null
  }
  if (raw.startsWith("custom:")) {
    const id = raw.slice("custom:".length)
    return (
      configs.find((config) => config.source === "custom" && config.id === id) ??
      configs.find((config) => config.source === "custom" && config.model === id) ??
      null
    )
  }
  return (
    configs.find((config) => config.source === "custom" && config.id === raw) ??
    configs.find((config) => config.source === "custom" && config.model === raw) ??
    configs.find((config) => config.id === raw || config.model === raw) ??
    null
  )
}

/** All effective models, with the saved default first for list consumers. */
export function getModelConfigs(strict = false): ResolvedModelConfig[] {
  const configs = collectModelConfigs(strict)
  const selectedDefault =
    resolveModelConfigFromList(configs, getStoredDefaultModelId()) ??
    configs.find(isModelAvailable) ??
    configs[0]
  if (!selectedDefault) return configs
  const defaultRef = toModelRef(selectedDefault)
  return [selectedDefault, ...configs.filter((config) => toModelRef(config) !== defaultRef)]
}

export function toModelRef(config: Pick<ResolvedModelConfig, "id" | "source">): ModelRef {
  return `${config.source}:${config.id}`
}

export function getModelConfigByRef(value: string | undefined | null): ResolvedModelConfig | null {
  return resolveModelConfigFromList(collectModelConfigs(), value)
}

export function normalizeModelRef(value: string): ModelRef | "" {
  const resolved = getModelConfigByRef(value)
  return resolved ? toModelRef(resolved) : ""
}

export function setDefaultModelRef(value: string): ModelRef | "" {
  const normalized = normalizeModelRef(value)
  setStoredDefaultModelId(normalized)
  notifyModelChanges()
  return normalized
}

export function getDefaultModelConfig(): ResolvedModelConfig | null {
  const configs = collectModelConfigs()
  if (configs.length === 0) return null
  return (
    resolveModelConfigFromList(configs, getStoredDefaultModelId()) ??
    configs.find(isModelAvailable) ??
    configs[0] ??
    null
  )
}

/** Resolve a requested model, falling back to the saved/default available model. */
export function getAvailableModelConfigOrDefault(
  value?: string | null
): ResolvedModelConfig | null {
  const requested = getModelConfigByRef(value)
  assertIdleModelServiceHours(requested)
  if (isModelAvailable(requested)) return requested
  return getAvailableDefaultModelConfig()
}

/** Resolve a model for a conversation before it sends a request. */
export function getSelectableModelConfigOrDefault(value?: string | null): ResolvedModelConfig | null {
  const requested = getModelConfigByRef(value)
  if (requested && isModelSelectable(requested)) return requested
  return getAvailableDefaultModelConfig()
}

function getAvailableDefaultModelConfig(): ResolvedModelConfig | null {
  const selectedDefault = getDefaultModelConfig()
  if (isModelAvailable(selectedDefault)) return selectedDefault
  return getModelConfigs().find(isModelAvailable) ?? null
}

export function getModelByTier(tier: "premium" | "economy"): ResolvedModelConfig | null {
  const configs = getModelConfigs().filter(isModelAvailable)
  return configs.find((config) => (config.tier ?? "premium") === tier) ?? configs[0] ?? null
}

export function updateBuiltinModelOverride(id: string, input: BuiltinModelOverride): void {
  const base = getBaseDefinitions().find((item) => item.id === id)
  if (!base) throw new Error("未找到内置模型")
  if (base.transport === "idle-gateway" && input.name !== undefined && input.name !== base.name) {
    throw new Error(`${base.name}的显示名称由系统管理`)
  }
  const lockedMaxTokens = getLockedContextWindow(base)
  if (
    lockedMaxTokens !== undefined &&
    input.maxTokens !== undefined &&
    input.maxTokens !== lockedMaxTokens
  ) {
    throw new Error(`${base.name}的上下文窗口固定为 ${lockedMaxTokens / 1_000}k，不能修改`)
  }
  const normalized = normalizeOverride(input, base)
  const diff: BuiltinModelOverride = {}
  const keys: Array<keyof BuiltinModelOverride> = [
    "name",
    "maxTokens",
    "maxOutputTokens",
    "temperature",
    "topP",
    "topK",
    "interleavedThinking",
    "enableThinking",
    "enableThinkingEffort",
    "thinkingEffort",
    "tier"
  ]
  for (const key of keys) {
    if (normalized[key] !== undefined && normalized[key] !== base[key]) {
      ;(diff as Record<string, unknown>)[key] = normalized[key]
    }
  }
  persistBuiltinModelOverride(base, diff)
}

function persistBuiltinModelOverride(
  base: BuiltinModelDefinition,
  override: BuiltinModelOverride
): void {
  const stored: StoredBuiltinModelOverride = { ...override }
  const contextField = getProContextOverrideField(base)
  if (contextField) {
    const otherContextField = contextField === "maxTokens" ? "productionMaxTokens" : "maxTokens"
    const otherContextWindow = getBuiltinModelOverrides()[base.id]?.[otherContextField]
    delete stored.maxTokens
    if (override.maxTokens !== undefined) stored[contextField] = override.maxTokens
    if (otherContextWindow !== undefined) stored[otherContextField] = otherContextWindow
  }
  if (Object.keys(stored).length === 0) {
    resetStoredBuiltinModelOverride(base.id)
  } else {
    setStoredBuiltinModelOverride(base.id, stored)
  }
  notifyModelChanges()
}

export function resetBuiltinModelOverride(id: string): void {
  const base = getBaseDefinitions().find((item) => item.id === id)
  if (!base) throw new Error("未找到内置模型")
  persistBuiltinModelOverride(base, {})
}

export function startBuiltinModelAvailabilityRefresh(): void {
  if (serviceWindowTimer) return
  refreshServiceWindow()
  powerMonitor.on("resume", refreshServiceWindow)
}

export function stopBuiltinModelAvailabilityRefresh(): void {
  if (serviceWindowTimer) clearTimeout(serviceWindowTimer)
  serviceWindowTimer = null
  if (lastServiceWindowOpen !== undefined) powerMonitor.removeListener("resume", refreshServiceWindow)
  lastServiceWindowOpen = undefined
}
