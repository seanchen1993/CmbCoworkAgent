import { readFileSync } from "fs"
import { resolve } from "path"
import { describe, expect, it } from "vitest"
import ts from "typescript"
import {
  configureAgentToolStrategy,
  configureDecisionFeatures,
  getDecisionFeatures,
  getReviewFeatureSignals,
  isDecisionFeatures,
  normalizeDecisionFeatures,
  getAgentGraphRecursionLimit,
  getAgentToolStrategy,
  isAgentToolStrategy
} from "./agent-runtime-limits"

const readRepositoryFile = (path: string): string =>
  readFileSync(resolve(process.cwd(), path), "utf8").replace(/\r\n/g, "\n")

const sourceBetween = (source: string, start: string, end: string): string => {
  const startIndex = source.indexOf(start)
  const endIndex = source.indexOf(end, startIndex + start.length)
  expect(startIndex).toBeGreaterThanOrEqual(0)
  expect(endIndex).toBeGreaterThan(startIndex)
  return source.slice(startIndex, endIndex)
}

describe("agent runtime settings integration", () => {
  const defaults = { streamReview: false, turnCompletion: false, tool: false, hooks: false }
  const mainProcess = readRepositoryFile("src/main/index.ts")
  const storage = readRepositoryFile("src/main/storage.ts")
  const preload = readRepositoryFile("src/preload/index.ts")
  const preloadTypes = readRepositoryFile("src/preload/index.d.ts")
  const generalPanel = readRepositoryFile("src/renderer/src/components/customize/GeneralPanel.tsx")
  const customizeView = readRepositoryFile(
    "src/renderer/src/components/customize/CustomizeView.tsx"
  )

  it("validates the actual tool-strategy IPC handler and restricts it to the main window", () => {
    const registration = sourceBetween(
      mainProcess,
      "ipcMain.handle(\n      AGENT_TOOL_STRATEGY_SET_CHANNEL,",
      "ipcMain.on(CLOSE_TO_TRAY_PROMPT_RESPONSE_CHANNEL"
    )
    let handler: (event: { sender: { id: number } }, value: unknown) => unknown
    let persisted: unknown
    const compiled = ts.transpile(registration, { target: ts.ScriptTarget.ES2022 })
    new Function(
      "ipcMain",
      "AGENT_TOOL_STRATEGY_SET_CHANNEL",
      "mainWindow",
      "isAgentToolStrategy",
      "setStoredAgentToolStrategy",
      "configureAgentToolStrategy",
      "getDecisionFeatures",
      "getAgentGraphRecursionLimit",
      "getWorkflowWorktreeTimeoutMinutes",
      "getWorkflowWorktreeRemoveTimeoutMinutes",
      compiled
    )(
      {
        handle: (_channel: string, fn: typeof handler) => {
          handler = fn
        }
      },
      "app:set-agent-tool-strategy",
      { isDestroyed: () => false, webContents: { id: 7 } },
      isAgentToolStrategy,
      (value: unknown) => {
        persisted = value
        return value
      },
      configureAgentToolStrategy,
      getDecisionFeatures,
      getAgentGraphRecursionLimit,
      () => 3,
      () => 1
    )
    try {
      expect(() => handler!({ sender: { id: 8 } }, "shell-first")).toThrow("main window")
      expect(() => handler!({ sender: { id: 7 } }, "bogus")).toThrow("Invalid")
      expect(persisted).toBeUndefined()
      expect(getAgentToolStrategy()).toBe("standard")
      expect(handler!({ sender: { id: 7 } }, "shell-first")).toEqual({
        toolStrategy: "shell-first",
        decisionFeatures: defaults,
        recursionLimit: 4_000,
        workflowWorktreeTimeoutMinutes: 3,
        workflowWorktreeRemoveTimeoutMinutes: 1
      })
      expect(persisted).toBe("shell-first")
      expect(getAgentToolStrategy()).toBe("shell-first")
    } finally {
      configureAgentToolStrategy("standard")
    }
    const runtimeHandlers = sourceBetween(
      mainProcess,
      "ipcMain.handle(AGENT_RUNTIME_SETTINGS_GET_CHANNEL",
      "ipcMain.on(CLOSE_TO_TRAY_PROMPT_RESPONSE_CHANNEL"
    )
    expect(runtimeHandlers.match(/toolStrategy: getAgentToolStrategy\(\)/g)).toHaveLength(5)
    expect(preload).toContain("setAgentToolStrategy: (value: AgentToolStrategy)")
    expect(preloadTypes).toContain("setAgentToolStrategy: (value: AgentToolStrategy)")
    expect(generalPanel).toContain("下次运行生效，当前任务不受影响")
    expect(generalPanel.indexOf("await window.electron.setAgentToolStrategy(value)")).toBeLessThan(
      generalPanel.indexOf("setToolStrategy(settings.toolStrategy)")
    )
  })

  it("persists decision features through the main window and renders the saved selection", () => {
    const registration = sourceBetween(
      mainProcess,
      "ipcMain.handle(DECISION_FEATURES_SET_CHANNEL,",
      "ipcMain.handle(\n      AGENT_TOOL_STRATEGY_SET_CHANNEL,"
    )
    const stored = new Map<string, unknown>()
    const dependencies = {
      DECISION_FEATURES_SET_CHANNEL: "app:set-decision-features",
      DECISION_FEATURES_KEY: "decisionFeatures",
      getSettingsStore: () => stored,
      mainWindow: { isDestroyed: () => false, webContents: { id: 7 } },
      isDecisionFeatures,
      normalizeDecisionFeatures,
      configureDecisionFeatures,
      getAgentToolStrategy,
      getAgentGraphRecursionLimit,
      getWorkflowWorktreeTimeoutMinutes: () => 3,
      getWorkflowWorktreeRemoveTimeoutMinutes: () => 1
    }
    const store = sourceBetween(
      storage,
      "export function getStoredDecisionFeatures",
      "export function getStoredAgentToolStrategy"
    )
    const compiled = ts.transpile(store.replaceAll("export ", "") + registration, {
      target: ts.ScriptTarget.ES2022
    })
    let handler: (
      event: { sender: { id: number } },
      value: unknown
    ) => { decisionFeatures: unknown }
    const read = new Function(
      "ipcMain",
      ...Object.keys(dependencies),
      compiled + "\nreturn getStoredDecisionFeatures"
    )(
      {
        handle: (_: string, fn: typeof handler) => {
          handler = fn
        }
      },
      ...Object.values(dependencies)
    )
    try {
      expect(read()).toEqual({ ...defaults, streamReview: true })
      expect(() => handler!({ sender: { id: 8 } }, "off")).toThrow("main window")
      expect(() => handler!({ sender: { id: 7 } }, "bogus")).toThrow("Invalid")
      expect(stored.size).toBe(0)
      stored.set("decisionFeatures", { mode: "active", tool: true, hooks: true })
      expect(read()).toEqual(defaults)
      for (let flags = 0; flags < 16; flags++) {
        const value = {
          streamReview: !!(flags & 1),
          turnCompletion: !!(flags & 2),
          tool: !!(flags & 4),
          hooks: !!(flags & 8)
        }
        expect(handler!({ sender: { id: 7 } }, value).decisionFeatures).toEqual(value)
        expect(read()).toEqual(value)
        expect(getDecisionFeatures()).toEqual(value)
      }
    } finally {
      configureDecisionFeatures(undefined)
    }
    expect(mainProcess).toContain("configureDecisionFeatures(getStoredDecisionFeatures())")
    for (const bridge of [preload, preloadTypes])
      expect(bridge).toContain("setDecisionFeatures: (value: DecisionFeatures)")
    expect(generalPanel).toContain("await window.electron.setDecisionFeatures(value)")
    const detection = sourceBetween(generalPanel, ">异常检测与自动恢复</h2>", ">决策模型调用</h2>")
    expect(detection).toContain("使用决策模型复核")
    expect(detection).toContain(
      "checked={hasDecisionModel && localDetection && decisionFeatures.streamReview}"
    )
    expect(detection).toContain("任务提前停止检测")
    expect(generalPanel).not.toContain("仅观察记录")
    const access = sourceBetween(generalPanel, ">决策模型调用</h2>", "<ModelRetryPanel")
    expect(access).toContain("允许智能体调用决策模型")
    expect(access).toContain("允许钩子调用决策模型")
  })

  it.each(["streamReview", "turnCompletion"] as const)(
    "stops only %s without reviving existing requests on re-enable",
    (feature) => {
      const enabled = { ...defaults, streamReview: true, turnCompletion: true }
      const other = feature === "streamReview" ? "turnCompletion" : "streamReview"
      try {
        configureDecisionFeatures(enabled)
        const signals = getReviewFeatureSignals()
        configureDecisionFeatures({ ...enabled, tool: true, hooks: true })
        expect(signals[feature]?.aborted).toBe(false)
        configureDecisionFeatures({ ...enabled, [feature]: false })
        expect(signals[feature]?.aborted).toBe(true)
        expect(signals[other]?.aborted).toBe(false)
        configureDecisionFeatures(enabled)
        expect(getReviewFeatureSignals()[feature]?.aborted).toBe(false)
        expect(signals[feature]?.aborted).toBe(true)
      } finally {
        configureDecisionFeatures(undefined)
      }
    }
  )

  it("validates unknown renderer input before persisting or applying it", () => {
    expect(mainProcess).toContain("(event, value: unknown): AgentRuntimeSettings")
    expect(mainProcess).toContain("if (!isAgentGraphRecursionLimit(value))")
    expect(mainProcess).toContain("if (!isWorkflowWorktreeTimeoutMinutes(value))")
    expect(mainProcess).toContain("if (!isWorkflowWorktreeRemoveTimeoutMinutes(value))")
    expect(mainProcess.indexOf("if (!isAgentGraphRecursionLimit(value))")).toBeLessThan(
      mainProcess.indexOf("setStoredAgentGraphRecursionLimit(value)")
    )
    expect(storage).toContain("if (!isAgentGraphRecursionLimit(value))")
    expect(storage).toContain("if (!isWorkflowWorktreeTimeoutMinutes(value))")
    expect(storage).toContain("if (!isWorkflowWorktreeRemoveTimeoutMinutes(value))")
  })

  it("keeps the renderer bridge narrow and typed", () => {
    expect(preload).toContain("getAgentRuntimeSettings")
    expect(preload).toContain("setAgentRuntimeRecursionLimit")
    expect(preload).toContain("setWorkflowWorktreeTimeoutMinutes")
    expect(preload).toContain("setWorkflowWorktreeRemoveTimeoutMinutes")
    expect(preloadTypes).toContain("getAgentRuntimeSettings: () => Promise<AgentRuntimeSettings>")
    expect(preloadTypes).toContain(
      "setAgentRuntimeRecursionLimit: (value: number) => Promise<AgentRuntimeSettings>"
    )
    expect(preloadTypes).toContain(
      "setWorkflowWorktreeTimeoutMinutes: (value: number) => Promise<AgentRuntimeSettings>"
    )
    expect(preloadTypes).toContain(
      "setWorkflowWorktreeRemoveTimeoutMinutes: (value: number) => Promise<AgentRuntimeSettings>"
    )
  })

  it("exposes the bounded graph-step setting in General settings", () => {
    expect(generalPanel).toContain("单次任务运行上限")
    expect(generalPanel).toContain("isAgentGraphRecursionLimit(value)")
    expect(generalPanel).toContain("任务异常时也可能运行更久")
    expect(generalPanel).toContain("setAgentRuntimeRecursionLimit(value)")
    expect(generalPanel).toContain("Git 操作等待时间")
    expect(generalPanel).toContain("不限制 Agent")
    expect(generalPanel).toContain("setWorkflowWorktreeTimeoutMinutes(value)")
    expect(generalPanel).toContain(">Worktree</h2>")
    expect(generalPanel).toContain("删除等待时间")
    expect(generalPanel).toContain("setWorkflowWorktreeRemoveTimeoutMinutes(value)")
  })

  it("routes scale-sensitive worktree create, merge, and save operations through the configured timeout", () => {
    const worktreeService = readRepositoryFile("src/main/services/git-worktree.ts")
    expect(worktreeService).toContain("getWorkflowWorktreeTimeoutMs()")
    expect(worktreeService).toContain("getWorkflowWorktreeRemoveTimeoutMs()")
    expect(worktreeService).not.toContain("GIT_CREATE_TIMEOUT_MS")
    expect(worktreeService).not.toContain("GIT_REMOVE_TIMEOUT_MS")
    expect(worktreeService).not.toContain("180_000")

    const scaleSensitiveHelpers = [
      [
        "async function assertWorkflowWorktreeDeliverablePathsInScope(",
        "function assertGitPathsInScope("
      ],
      ["async function listChangedGitPaths(", "async function assertNoGitlinkChanges("],
      ["async function assertNoGitlinkChanges(", "function gitPathBatches("],
      ["async function assertNoIgnoredSourceCollisions(", "// ── Per-repository serialization"],
      ["async function inspectWorkspaceStatus(", "interface SourceWorkspaceSnapshot"],
      ["async function inspectSourceWorkspaceForProvisioning(", "/** Resolve a path"],
      ["export async function inspectWorkflowWorktree(", "interface WorkflowWorktreeDiff"]
    ] as const
    for (const [start, end] of scaleSensitiveHelpers) {
      const helper = sourceBetween(worktreeService, start, end)
      expect(helper).toContain("timeoutMs = GIT_QUERY_TIMEOUT_MS")
      expect(helper).toContain("signal?: AbortSignal")
      expect(helper.match(/\btimeoutMs\b/g)?.length ?? 0).toBeGreaterThan(1)
    }

    const provisioning = sourceBetween(
      worktreeService,
      "export async function prepareWorkflowWorktreeSource(",
      "export async function createWorkflowWorktree("
    )
    expect(provisioning).toContain("getWorkflowWorktreeTimeoutMs()")
    expect(provisioning).toContain("signal?: AbortSignal")

    const mergeFinalization = sourceBetween(
      worktreeService,
      "async function finishMergedWorkflowWorktree(",
      "export async function diffWorkflowWorktree("
    )
    expect(mergeFinalization).toContain("operationTimeoutMs: number")
    expect(mergeFinalization).toContain("signal?: AbortSignal")
    expect(mergeFinalization).toMatch(/operationTimeoutMs,\r?\n\s+signal/)

    const merge = sourceBetween(
      worktreeService,
      "export async function mergeWorkflowWorktree(",
      "interface WorktreeListEntry"
    )
    expect(merge).toContain("const operationTimeoutMs = getWorkflowWorktreeTimeoutMs()")
    expect(merge.match(/\boperationTimeoutMs\b/g)?.length ?? 0).toBeGreaterThan(10)
    expect(merge).not.toMatch(/git\(record\.sourceRoot, \["write-tree"\]\)/)
    expect(merge).toMatch(/operationTimeoutMs,\r?\n\s+input\.signal/)

    const runtime = readRepositoryFile("src/main/agent/runtime.ts")
    expect(runtime).toMatch(
      /timeout:\s*managedExecution\s*\?\s*MANAGED_EXECUTE_TIMEOUT_MS\s*:\s*options\.worktreeIsolation\s*\?\s*getWorkflowWorktreeTimeoutMs\(\)\s*:\s*60_000/
    )
  })

  it("opens General by default while preserving explicit deep links", () => {
    expect(customizeView).toContain('(customizeInitialTab as CustomizeTab) || "general"')
    expect(customizeView).toContain('customizeInitialTab === "commitPolicy"')
  })

  it("routes every explicit main, background, workflow, and subagent stream through one getter", () => {
    const runtimeOwners = [
      "src/main/agent/runtime.ts",
      "src/main/agent/workflow/subagent.ts",
      "src/main/ipc/agent.ts",
      "src/main/ipc/design.ts",
      "src/main/services/im/remote-runner.ts",
      "src/main/services/heartbeat.ts",
      "src/main/services/scheduler.ts"
    ]

    for (const path of runtimeOwners) {
      const sites = (readRepositoryFile(path).match(/recursionLimit:[^\r\n]*/g) ?? []).map((site) =>
        site.trim().replace(/,$/, "")
      )
      expect(sites.length, `${path}: 找不到 recursionLimit 调用点`).toBeGreaterThan(0)
      // 逐个调用点断言，而不是「文件里存在一处 getter」。agent.ts 有 invoke /
      // resume / interrupt 三处，40faca27 合并时前两处被带回硬编码 1000、第三处
      // 仍是 getter，旧写法的 toContain 照样通过。逐处断言可以覆盖任意硬编码值。
      for (const site of sites) {
        expect(site, path).toBe("recursionLimit: getAgentGraphRecursionLimit()")
      }
    }
  })
})
