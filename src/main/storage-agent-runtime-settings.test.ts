import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_MODEL_RETRY_TIMEOUT_MINUTES } from "../shared/model-retry-settings"
import {
  AGENT_GRAPH_RECURSION_LIMIT_DEFAULT,
  WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT,
  WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT
} from "../shared/agent-runtime-limits"

const storeMock = vi.hoisted(() => ({
  constructorError: null as Error | null,
  get: vi.fn(),
  set: vi.fn()
}))

vi.mock("electron", () => ({
  app: {}
}))

vi.mock("electron-store", () => ({
  default: class MockStore {
    constructor() {
      if (storeMock.constructorError) throw storeMock.constructorError
    }

    get(key: string): unknown {
      return storeMock.get(key)
    }

    set(key: string, value: unknown): void {
      storeMock.set(key, value)
    }
  }
}))

describe("stored agent runtime settings", () => {
  beforeEach(() => {
    storeMock.constructorError = null
    storeMock.get.mockReset()
    storeMock.set.mockReset()
    vi.resetModules()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("defaults new chats to Maodou and persists the priority independently of the saved model", async () => {
    const settings = new Map<string, unknown>([["defaultModel", "custom:chosen"]])
    storeMock.get.mockImplementation(key => settings.get(key))
    storeMock.set.mockImplementation((key, value) => settings.set(key, value))
    const storage = await import("./storage")
    expect(storage.getNewThreadModelPriority()).toBe("maodou")
    settings.set("newThreadModelPriority", "invalid")
    expect(storage.getNewThreadModelPriority()).toBe("maodou")
    expect(storage.setNewThreadModelPriority("default")).toBe("default")
    expect(() => storage.setNewThreadModelPriority(true)).toThrow("Invalid new thread model priority")
    vi.resetModules()
    const reopened = await import("./storage")
    expect(reopened.getNewThreadModelPriority()).toBe("default")
    expect(reopened.setNewThreadModelPriority("maodou")).toBe("maodou")
    expect(reopened.getStoredDefaultModelId()).toBe("custom:chosen")
  })

  it("falls back to defaults when the settings store cannot be opened", async () => {
    storeMock.constructorError = new SyntaxError("invalid settings.json")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const storage = await import("./storage")

    expect(storage.getStoredAgentGraphRecursionLimit()).toBe(AGENT_GRAPH_RECURSION_LIMIT_DEFAULT)
    expect(storage.getStoredAgentToolStrategy()).toBe("standard")
    expect(storage.getStoredBotContextBudget()).toBe(500000)
    expect(storage.getStoredWorkflowWorktreeTimeoutMinutes()).toBe(
      WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT
    )
    expect(storage.getStoredWorkflowWorktreeRemoveTimeoutMinutes()).toBe(
      WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT
    )
    expect(warn).toHaveBeenCalledTimes(5)
  })

  it("falls back to defaults when reading the settings store fails", async () => {
    storeMock.get.mockImplementation(() => {
      throw Object.assign(new Error("settings temporarily unreadable"), { code: "EACCES" })
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const storage = await import("./storage")

    expect(storage.getStoredAgentGraphRecursionLimit()).toBe(AGENT_GRAPH_RECURSION_LIMIT_DEFAULT)
    expect(storage.getStoredAgentToolStrategy()).toBe("standard")
    expect(storage.getStoredBotContextBudget()).toBe(500000)
    expect(storage.getStoredWorkflowWorktreeTimeoutMinutes()).toBe(
      WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT
    )
    expect(storage.getStoredWorkflowWorktreeRemoveTimeoutMinutes()).toBe(
      WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT
    )
    expect(warn).toHaveBeenCalledTimes(5)
  })

  it("keeps old/invalid stored settings off, and validates before writing", async () => {
    const storage = await import("./storage")
    for (const value of [undefined, null, {}, true, "strict", ""]) {
      storeMock.get.mockReturnValue(value)
      expect(storage.getStoredAgentToolStrategy()).toBe("standard")
      expect(() => storage.setStoredAgentToolStrategy(value)).toThrow("Invalid agent tool strategy")
    }
    expect(storeMock.set).not.toHaveBeenCalled()
    for (const value of ["standard", "shell-first", "shell-first-relaxed"]) {
      storeMock.get.mockReturnValue(value)
      expect(storage.getStoredAgentToolStrategy()).toBe(value)
      expect(storage.setStoredAgentToolStrategy(value)).toBe(value)
      expect(storeMock.set).toHaveBeenLastCalledWith("agentToolStrategy", value)
    }
  })

  it("propagates persistence failure without reporting a saved strategy", async () => {
    storeMock.set.mockImplementation(() => {
      throw new Error("disk full")
    })
    const storage = await import("./storage")
    expect(() => storage.setStoredAgentToolStrategy("shell-first")).toThrow("disk full")
  })

  it("persists default and per-status model retry limits together", async () => {
    const storage = await import("./storage")
    expect(storage.getStoredModelRetrySettings()).toEqual({
      maxRetries: null, statusOverrides: {}, unlimitedTimeoutMinutes: null
    })
    const settings = { maxRetries: 8, statusOverrides: { 422: { timeoutMinutes: 30 }, 429: { timeoutMinutes: 5 }, 432: 0 }, unlimitedTimeoutMinutes: null }
    expect(storage.setStoredModelRetrySettings(settings)).toEqual(settings)
    expect(storeMock.set).toHaveBeenLastCalledWith("modelRetry", settings)
    expect(storage.getStoredModelRetrySettings()).toEqual(settings)
    expect(() => storage.setStoredModelRetrySettings({
      maxRetries: 2,
      statusOverrides: { 200: -1 }
    })).toThrow("Invalid model retry settings")
    expect(storage.getStoredModelRetrySettings()).toEqual(settings)
  })

  it("migrates a shared timeout into each previously timed HTTP rule", async () => {
    storeMock.get.mockReturnValue({ maxRetries: 10, statusOverrides: { 422: -1, 429: -1, 432: 0 }, unlimitedTimeoutMinutes: 30 })
    const storage = await import("./storage")
    expect(storage.getStoredModelRetrySettings(true)).toEqual({
      maxRetries: 10, statusOverrides: { 422: { timeoutMinutes: 30 }, 429: { timeoutMinutes: 30 }, 432: 0 }, unlimitedTimeoutMinutes: null
    })
    for (const invalid of [0, 1.5, "5", MAX_MODEL_RETRY_TIMEOUT_MINUTES + 1, null]) {
      expect(() => storage.setStoredModelRetrySettings({
        maxRetries: -1, unlimitedTimeoutMinutes: 30, statusOverrides: { 422: { timeoutMinutes: invalid } }
      })).toThrow("Invalid model retry settings")
    }
    expect(storeMock.set).not.toHaveBeenCalled()
  })

  it("shows stored legacy settings but requires a time limit before saving an unlimited rule", async () => {
    const legacy = { maxRetries: -1, statusOverrides: { 432: 2 } }
    storeMock.get.mockReturnValue(legacy)
    const storage = await import("./storage")
    expect(storage.getStoredModelRetrySettings(true)).toEqual({ ...legacy, unlimitedTimeoutMinutes: null })
    expect(() => storage.setStoredModelRetrySettings(legacy)).toThrow("require a time limit")
    expect(() => storage.setStoredModelRetrySettings({
      maxRetries: 2, statusOverrides: { 432: -1 }, unlimitedTimeoutMinutes: null
    })).toThrow("require a time limit")
    expect(storeMock.set).not.toHaveBeenCalled()
  })

  it("reports unreadable model retry settings to the UI and keeps the runtime fallback", async () => {
    storeMock.get.mockImplementation(() => { throw new Error("read failed") })
    const storage = await import("./storage")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(storage.getStoredModelRetrySettings().maxRetries).toBeNull()
    expect(() => storage.getStoredModelRetrySettings(true)).toThrow("read failed")
    expect(storeMock.set).not.toHaveBeenCalled()
  })

  it("retains existing rules when reading the former maximum time limit", async () => {
    const previous = { maxRetries: -1, statusOverrides: { 432: 3 },
      unlimitedTimeoutMinutes: MAX_MODEL_RETRY_TIMEOUT_MINUTES + 1 }
    storeMock.get.mockReturnValue(previous)
    const storage = await import("./storage")
    expect(storage.getStoredModelRetrySettings(true)).toEqual({
      ...previous, unlimitedTimeoutMinutes: MAX_MODEL_RETRY_TIMEOUT_MINUTES
    })
    expect(() => storage.setStoredModelRetrySettings(previous)).toThrow("Invalid model retry settings")
  })
})
