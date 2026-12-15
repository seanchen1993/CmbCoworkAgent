import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages"
import AdmZip from "adm-zip"
import { afterEach, expect, it, vi } from "vitest"
import { registerThreadHandlers } from "./threads"
import type { SubagentExportTarget } from "../../shared/subagent-session-export"
import { runWorkflowEngine } from "../agent/workflow/engine"
import { workflowRunManager } from "../agent/workflow/run-manager"
import {
  createWorkflowRunStore,
  generateWorkflowRunId,
  loadWorkflowRunForResume,
  sha256Hex
} from "../agent/workflow/run-store"
import { validateWorkflowScript } from "../agent/workflow/script"
import {
  CompactionDiagnostics,
  createCompactionDiagnosticSink
} from "../services/context-compaction-diagnostics"
import { subagentSessionCallbacks, withSubagentSessionCapture } from "../services/subagent-session-capture"

const mocks = vi.hoisted(() => ({ directory: "", output: "", workspace: "/test-workspace" }))
vi.mock("electron", () => ({
  app: { getAppPath: () => "/unused", getVersion: () => "test", isPackaged: false },
  BrowserWindow: {
    fromWebContents: () => null,
    getFocusedWindow: () => null,
    getAllWindows: () => []
  },
  dialog: { showSaveDialog: async () => ({ filePath: mocks.output }) }
}))
vi.mock("../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db")>()),
  getThreadCore: () => ({
    thread_id: "thread-export",
    title: "test",
    created_at: 0,
    updated_at: 0,
    metadata: JSON.stringify({ workspacePath: mocks.workspace })
  }),
  getThreadMessages: () => [
    { id: "user", role: "user", content: "continue", created_at: new Date(0) }
  ]
}))
vi.mock("../agent/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/runtime")>()),
  withCheckpointer: async (_id: string, run: (saver: unknown) => unknown) =>
    run({
      list: async function* () {
        yield* []
      }
    })
}))
vi.mock("../agent/context-history-path", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/context-history-path")>()),
  getProjectThreadDataDirectory: async () => mocks.directory
}))

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  mocks.workspace = "/test-workspace"
  if (mocks.directory) await rm(mocks.directory, { recursive: true, force: true })
})

function registerSessionExport() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerThreadHandlers({
    handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler)
  } as never)
  return (target?: SubagentExportTarget) =>
    handlers.get("threads:exportSession")!({ sender: { id: 1 } }, "thread-export", target)
}

async function captureAgent(target: SubagentExportTarget, content: string, toolStreamKey?: string) {
  await withSubagentSessionCapture(target, "agent", async () => {
    await recordAgentCapture([new HumanMessage(content)])
  }, toolStreamKey)
}

async function recordAgentCapture(messages: BaseMessage[]) {
  const callbacks = subagentSessionCallbacks([])
  if (!Array.isArray(callbacks)) throw new Error("Expected capture callbacks")
  for (const callback of callbacks) {
    await callback.handleChainEnd?.({ messages }, "test-run")
  }
}

it("includes durable compaction failure diagnostics in the real session ZIP export", async () => {
  mocks.directory = await mkdtemp(join(tmpdir(), "cmb-compaction-export-"))
  mocks.output = join(mocks.directory, "session.zip")
  vi.spyOn(console, "log").mockImplementation(() => {})
  const diagnostic = new CompactionDiagnostics({
    reason: "provider_overflow",
    reportedInputTokens: 139_000
  })
  diagnostic.record("summary_error", { error: { message: "maximum context length", status: 485 } })
  await diagnostic.finish(
    "failed",
    createCompactionDiagnosticSink(mocks.directory, {
      threadId: "thread-export",
      modelId: "model",
      model: "deepseek"
    })
  )
  const exportSession = registerSessionExport()
  const result = await exportSession()
  expect(result).toEqual({ success: true, filePath: mocks.output })
  const zip = new AdmZip(mocks.output)
  expect(zip.getEntries().map((entry) => entry.entryName)).toEqual(
    expect.arrayContaining([
      "session.json",
      "session.md",
      "raw_api_call.json",
      "context_compaction.json"
    ])
  )
  expect(JSON.parse(zip.readAsText("context_compaction.json")).lastFailure).toMatchObject({
    status: "failed",
    context: { reportedInputTokens: 139_000, reason: "provider_overflow" }
  })
})

it("rejects an older workflow attempt after its capture slot is replaced on resume", async () => {
  mocks.directory = await mkdtemp(join(tmpdir(), "cmb-workflow-export-"))
  mocks.output = join(mocks.directory, "session.zip")
  const exportSession = registerSessionExport()
  const agent = { kind: "workflow", threadId: "thread-export", runId: "wf_export", agentIndex: 0 } as const
  const original = { ...agent, runStartedAtMs: Date.parse("2026-10-14T00:00:00.000Z") }
  const resumed = { ...agent, runStartedAtMs: Date.parse("2026-10-14T00:01:00.000Z") }
  await captureAgent(original, "original")
  expect(await exportSession(original)).toEqual({ success: true, filePath: mocks.output })
  await captureAgent(resumed, "resumed")
  expect(await exportSession(original)).toMatchObject({ success: false })
  expect(await exportSession({ ...agent, runStartedAtMs: NaN })).toMatchObject({
    success: false,
    error: "无效的子代理导出目标"
  })

  for (const target of [resumed, agent]) {
    expect(await exportSession(target)).toEqual({ success: true, filePath: mocks.output })
    const zip = new AdmZip(mocks.output)
    expect(zip.getEntries().map((entry) => entry.entryName)).toEqual([
      "raw_api_call.json", "session.json", "session.md"
    ])
    const session = zip.readAsText("session.json")
    expect(JSON.parse(session)).toMatchObject({
      version: 1,
      thread: { threadId: JSON.stringify([agent.kind, agent.threadId, agent.runId, agent.agentIndex]) },
      messages: [{ content: "resumed" }]
    })
    expect(session).not.toContain("runStartedAtMs")
  }
})

it("exports cached agents before and after a resumed attempt reaches disk", async () => {
  mocks.directory = await mkdtemp(join(tmpdir(), "cmb-workflow-cached-export-"))
  mocks.workspace = mocks.directory
  mocks.output = join(mocks.directory, "session.zip")
  vi.stubEnv("CMB_COWORK_AGENT_HOME", join(mocks.directory, "data"))
  const exportSession = registerSessionExport()
  const runId = generateWorkflowRunId()
  const threadId = "thread-export"
  const originalTime = "2026-10-14T00:00:00.000Z"
  const resumedTime = "2026-10-14T00:01:00.000Z"
  const target = (agentIndex: number, time: string) => ({
    kind: "workflow", threadId, runId, agentIndex, runStartedAtMs: Date.parse(time)
  } as const)
  const script = `export const meta = { name: "Cached export", description: "Replay a concurrent pipeline" }
const results = await pipeline(["A", "B"],
  (item) => agent("s1:" + item),
  (previous, item) => agent("s2:" + item))
if (args?.pauseAfterReplay) await writeFile("replay-complete.txt", "ready")
return results`
  const parsed = validateWorkflowScript(script)
  const scriptSha256 = sha256Hex(script)
  const sourceIndexes = new Map<string, number>()
  const sourceKeys = new Map<string, string>()
  const secondStageB = Promise.withResolvers<void>()
  const original = await runWorkflowEngine({
    parsed,
    runStore: createWorkflowRunStore({
      workspacePath: mocks.workspace,
      threadId,
      initial: {
        version: 1, runId, threadId, workflowName: parsed.meta.name, script, scriptSha256,
        status: "running", phases: [], currentPhase: null, agents: [], worktrees: [], logs: [], journal: [],
        resumed: false, startedAt: originalTime, updatedAt: originalTime,
        stats: { agentsTotal: 0, agentsCached: 0, agentsFailed: 0, outputTokens: 0, durationMs: 0 }
      }
    }),
    async subagentRunner({ prompt, agentIndex, toolStreamKey }) {
      sourceIndexes.set(prompt, agentIndex)
      sourceKeys.set(prompt, toolStreamKey)
      await captureAgent(target(agentIndex, originalTime), prompt, toolStreamKey)
      if (prompt === "s1:A") await secondStageB.promise
      if (prompt === "s2:B") secondStageB.resolve()
      return { text: prompt, structured: undefined, outputTokens: 1 }
    },
    emit: () => {},
    signal: new AbortController().signal,
    agentProfiles: [],
    workspacePath: mocks.workspace
  })
  expect(original.status).toBe("completed")
  expect([...sourceIndexes]).toEqual([["s1:A", 1], ["s1:B", 2], ["s2:B", 3], ["s2:A", 4]])
  const saved = loadWorkflowRunForResume(mocks.workspace, threadId, runId)
  expect(saved?.journal).toHaveLength(4)
  const verifyExports = async () => {
    for (const [agentIndex, expected] of [[1, "s1:A"], [3, "s2:A"], [4, "s2:B"]] as const) {
      expect(await exportSession(target(agentIndex, resumedTime))).toEqual({ success: true, filePath: mocks.output })
      const session = JSON.parse(new AdmZip(mocks.output).readAsText("session.json"))
      expect(session).toMatchObject({
        version: 1,
        thread: { threadId: JSON.stringify(["workflow", threadId, runId, agentIndex]) },
        messages: [{ content: expected }]
      })
    }
  }

  const replayed = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const createRuntime = vi.fn(async () => { throw new Error("Unexpected cached agent rerun") })
  await workflowRunManager.prepareLaunch(mocks.workspace, threadId)
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  vi.setSystemTime(new Date(resumedTime))
  try {
    const launch = workflowRunManager.launch({
      threadId, workspacePath: mocks.workspace, runId, script, scriptSha256, parsed,
      args: { pauseAfterReplay: true }, resumed: true, resumeJournal: saved!.journal,
      subagentDeps: {
        parentThreadId: threadId, createRuntime, cleanupThread: async () => undefined,
        isResumableStreamFailure: () => false
      },
      runExclusiveFileWrite: async (write) => {
        replayed.resolve()
        await finish.promise
        return write()
      }
    })
    expect(await launch.whenInitialPersisted).toBe(true)
    await replayed.promise
    expect(loadWorkflowRunForResume(mocks.workspace, threadId, runId)).toMatchObject({
      startedAt: resumedTime, status: "running", agents: []
    })
    await verifyExports()
  } finally {
    finish.resolve()
    await workflowRunManager.waitForRunLifecycle(threadId, runId)
    vi.useRealTimers()
  }
  expect(loadWorkflowRunForResume(mocks.workspace, threadId, runId)).toMatchObject({
    status: "completed", stats: { agentsCached: 4 }
  })
  expect(createRuntime).not.toHaveBeenCalled()
  await verifyExports()

  const unavailable = { success: false, error: "该子代理会话已不在内存中，无法导出" }
  await captureAgent(target(4, originalTime), "replacement", "different-key")
  expect(await exportSession(target(3, resumedTime))).toEqual(unavailable)
  for (let i = 0; i < 10; i++) {
    await captureAgent({ kind: "multi", threadId, subagentId: `evict-cached-export-${i}` }, "other session")
  }
  await captureAgent({ ...target(1, originalTime), threadId: "other-thread" }, "other thread", sourceKeys.get("s1:A"))
  await captureAgent({ ...target(1, originalTime), runId: generateWorkflowRunId() }, "other run", sourceKeys.get("s1:A"))
  expect(await exportSession(target(1, resumedTime))).toEqual(unavailable)
})

it.each(["fails", "succeeds"] as const)(
  "rejects ambiguous cached exports when a live call %s after reusing the original cache key",
  async (outcome) => {
    mocks.directory = await mkdtemp(join(tmpdir(), "cmb-workflow-cached-collision-"))
    mocks.workspace = mocks.directory
    mocks.output = join(mocks.directory, "session.zip")
    vi.stubEnv("CMB_COWORK_AGENT_HOME", join(mocks.directory, "data"))
    const exportSession = registerSessionExport()
    const threadId = "thread-export"
    const runId = generateWorkflowRunId()
    const script = `export const meta = { name: "Cached export", description: "Replay repeated calls" }
const mode = await readFile("mode.txt")
if (mode === "original") await agent("B")
const result = await agent("A")
if (mode === "resumed") await agent("A")
if (mode === "verify") await writeFile("replay-complete.txt", "ready")
return result`
    const parsed = validateWorkflowScript(script)
    const scriptSha256 = sha256Hex(script)
    const startTime = (minute: number) => Date.UTC(2026, 9, 14, 0, minute)
    const exportAgent = (minute: number, agentIndex: number) => exportSession({
      kind: "workflow", threadId, runId, agentIndex, runStartedAtMs: startTime(minute)
    })
    const readRun = () => loadWorkflowRunForResume(mocks.workspace, threadId, runId)!
    const launch = async (
      mode: "original" | "resumed" | "verify",
      minute: number,
      runExclusiveFileWrite?: <T>(write: () => Promise<T>) => Promise<T>
    ) => {
      await writeFile(join(mocks.workspace, "mode.txt"), mode)
      await workflowRunManager.prepareLaunch(mocks.workspace, threadId)
      vi.setSystemTime(startTime(minute))
      const started = workflowRunManager.launch({
        threadId, workspacePath: mocks.workspace, runId, script, scriptSha256, parsed,
        resumed: mode !== "original", resumeJournal: mode === "original" ? undefined : readRun().journal,
        runExclusiveFileWrite,
        subagentDeps: {
          parentThreadId: threadId,
          async createRuntime() {
            if (mode === "verify") throw new Error("Unexpected cached agent rerun")
            return {
              stream: async (input) => (async function* () {
                const messages = [...(input as { messages: HumanMessage[] }).messages]
                const reply = new AIMessage(`${mode} ${messages[0].content}`)
                await recordAgentCapture([...messages, reply])
                if (mode === "resumed" && outcome === "fails") throw new Error("Transient agent failure")
                yield ["values", { messages: [...messages, reply] }]
              })()
            }
          },
          cleanupThread: async () => undefined,
          isResumableStreamFailure: () => false
        }
      })
      expect(await started.whenInitialPersisted).toBe(true)
    }
    const unavailable = { success: false, error: "该子代理会话已不在内存中，无法导出" }
    const replayed = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      await launch("original", 0)
      await workflowRunManager.waitForRunLifecycle(threadId, runId)
      const originalSource = readRun().agents[1]
      expect(originalSource).toMatchObject({ index: 2, status: "completed", resultPreview: "original A" })

      await launch("resumed", 1)
      await workflowRunManager.waitForRunLifecycle(threadId, runId)
      expect(readRun().agents).toMatchObject([
        { index: 1, status: "cached", resultPreview: "original A", toolStreamKey: originalSource.toolStreamKey },
        { index: 2, status: outcome === "fails" ? "error" : "completed", toolStreamKey: originalSource.toolStreamKey }
      ])
      expect(await exportAgent(1, 2)).toEqual({ success: true, filePath: mocks.output })
      const session = JSON.parse(new AdmZip(mocks.output).readAsText("session.json"))
      expect(session.messages).toMatchObject([{ content: "A" }, { content: "resumed A" }])

      await launch("verify", 2, async (write) => {
        replayed.resolve()
        await finish.promise
        return write()
      })
      await replayed.promise
      expect(await exportAgent(2, 1)).toEqual(unavailable)
    } finally {
      finish.resolve()
      await workflowRunManager.waitForRunLifecycle(threadId, runId)
      vi.useRealTimers()
    }
    expect(readRun().agents).toMatchObject([
      { index: 1, status: "cached", resultPreview: outcome === "fails" ? "original A" : "resumed A" }
    ])
    expect(await exportAgent(2, 1)).toEqual(unavailable)
  }
)
