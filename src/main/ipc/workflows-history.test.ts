import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import type { ArchivedWorkflowCard } from "../../shared/workflow-card"
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createWorkflowRunStore,
  getWorkflowRunsDir,
  getLegacyWorkflowRunsDir,
  loadWorkflowRunForResumeAsync,
  persistAgentToolStream,
  readAgentToolStream,
  setBeforeAgentToolStreamReadForTest,
  setBeforeWorkflowRunPointReadForTest,
  resetWorkflowRunIndexCacheForTest
} from "../agent/workflow/run-store"
import type { PersistedWorkflowRun } from "../agent/workflow/types"
import { registerWorkflowHandlers } from "./workflows"

type WorkflowLaunchEvidence = ReturnType<typeof import("../db").getThreadWorkflowLaunchEvidence>

const state = vi.hoisted(() => ({
  workspacePath: "",
  activeRunId: null as string | null,
  activeRunStartedAt: "",
  flushFailedRun: undefined as PersistedWorkflowRun | undefined,
  interest: vi.fn(),
  retryWriteback: vi.fn<() => Promise<boolean>>(),
  launchEvidence: vi.fn<(threadId: string, callOrdinal: number, receiptOrdinal: number) => WorkflowLaunchEvidence>()
}))
vi.mock("electron", () => ({ ipcMain: {} }))
vi.mock("../db", () => ({
  getThreadCore: () => ({ metadata: JSON.stringify({ workspacePath: state.workspacePath }) }),
  getThreadWorkflowLaunchEvidence: state.launchEvidence
}))
vi.mock("../agent/pending-notification-scheduler", () => ({ pendingNotificationScheduler: {} }))
vi.mock("../harness-board/auto-mode-controller", () => ({ handleAutoModeAgentCancelled: vi.fn() }))
vi.mock("../services/git-worktree", () => ({ identifyRepository: async () => null }))
vi.mock("../agent/workflow/run-manager", () => ({
  setWorkflowAgentStreamInterest: state.interest,
  workflowRunManager: {
    activeRunId: () => state.activeRunId,
    activeRunReference: () => state.activeRunId && ({ runId: state.activeRunId, startedAt: state.activeRunStartedAt }),
    getFlushFailedRun: (id: string) => state.flushFailedRun?.runId === id ? state.flushFailedRun : undefined,
    retryPersistFlushFailedRun: state.retryWriteback,
    listFlushFailedRuns: () => []
  }
}))

const threadId = "workflow-history-thread"
const runId = "wf_history01"
const toolStreamKey = "completed_c0"
const messages = [{ type: "ai", content: "Earlier agent completed successfully" }]
const startedAt = "2026-10-14T00:00:00.000Z"
const resumeAttempt = { callOrdinal: 10, receiptOrdinal: 12, resumed: true }

describe.each([undefined, "desktop", "managed"] as const)(
  "workflow IPC persisted reads (notification owner: %s)",
  (notificationOwner) => {
    let root: string
    let previousHome: string | undefined
    const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>()
    let historyOwner = {} as IpcMainInvokeEvent
    const invoke = async (channel: string, payload = {}): Promise<unknown> =>
      handlers.get(channel)!(historyOwner, { threadId, runId, ...payload })

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "workflow-ipc-history-"))
      state.workspacePath = join(root, "worktree")
      mkdirSync(state.workspacePath)
      previousHome = process.env.CMB_COWORK_AGENT_HOME
      process.env.CMB_COWORK_AGENT_HOME = join(root, "data")
      state.activeRunId = runId
      state.activeRunStartedAt = startedAt
      state.flushFailedRun = undefined
      state.retryWriteback.mockReset()
      state.launchEvidence.mockReset()
      handlers.clear()
      registerWorkflowHandlers({
        handle: (channel, listener) => {
          handlers.set(channel, listener)
        }
      } as IpcMain, (event, id) => event === historyOwner && id === threadId)
    })

    afterEach(() => {
      if (previousHome === undefined) delete process.env.CMB_COWORK_AGENT_HOME
      else process.env.CMB_COWORK_AGENT_HOME = previousHome
      rmSync(root, { recursive: true, force: true })
    })

    it("requires thread access before subscribing to live agent snapshots and phases", async () => {
      const channel = "workflow:set-agent-stream-interest"
      const request = { agentIndex: 0, interested: true }
      state.interest.mockClear()
      expect(await invoke(channel, { ...request, threadId: "unowned" })).toBe(false)
      expect(handlers.get(channel)!({} as IpcMainInvokeEvent, { ...request, threadId, runId })).toBe(false)
      expect(state.interest).not.toHaveBeenCalled()
      expect(await invoke(channel, request)).toBe(true)
      expect(state.interest).toHaveBeenCalledWith(threadId, runId, 0, true, historyOwner.sender)
      expect(await invoke(channel, { ...request, interested: false })).toBe(true)
      expect(state.interest).toHaveBeenLastCalledWith(threadId, runId, 0, false, historyOwner.sender)
    })

    async function persistRun(scriptKiB: number): Promise<void> {
      const initial: PersistedWorkflowRun = {
        version: 1,
        runId,
        threadId,
        workflowName: "Persisted history",
        // Both sizes are valid scripts. Only the larger one uses the Worker reader.
        script: `export const meta = { name: "History", description: "Regression" };\n/*${"x".repeat(scriptKiB * 1024)}*/`,
        scriptSha256: "history-regression",
        resumed: false,
        status: state.activeRunId ? "running" : "completed",
        phases: [],
        currentPhase: null,
        agents: [
          {
            index: 0,
            label: "Earlier agent",
            phase: null,
            status: "completed",
            outputTokens: 5,
            toolStreamKey,
            startedAt: "2026-10-14T00:00:00.000Z"
          },
          {
            index: 1,
            label: "Later agent",
            phase: null,
            status: state.activeRunId ? "running" : "completed",
            outputTokens: 0,
            startedAt: "2026-10-14T00:00:01.000Z"
          }
        ],
        logs: [],
        journal: [],
        stats: {
          agentsTotal: 2,
          agentsCached: 0,
          agentsFailed: 0,
          outputTokens: 5,
          durationMs: 1000
        },
        startedAt,
        updatedAt: "2026-10-14T00:00:02.000Z",
        notificationDelivered: true,
        notificationOwner
      }
      const store = createWorkflowRunStore({
        workspacePath: state.workspacePath,
        threadId,
        initial
      })
      expect(await store.whenInitialPersisted).toBe(true)
      expect(await store.flush()).toBe(true)
      persistAgentToolStream(state.workspacePath, threadId, runId, toolStreamKey, { messages })
      // Drain the sidecar write before cleanup, even when the IPC regression fails.
      expect(
        await readAgentToolStream(state.workspacePath, threadId, runId, toolStreamKey)
      ).toMatchObject(messages)
    }

    function launchEvidence(resumeFromRunId?: string): WorkflowLaunchEvidence {
      return {
        callStartedAt: Date.parse(startedAt) - 10,
        receiptObservedAt: Date.parse(startedAt) + 10,
        resumeFromRunId,
        receipt: JSON.stringify({
          status: "launched",
          runId,
          scriptPath: join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.workflow.js`)
        })
      }
    }

    it("refreshes a missing card only after the overview's existing write-back succeeds", async () => {
      state.activeRunId = null
      await persistRun(2)
      const path = join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.json`)
      state.flushFailedRun = JSON.parse(readFileSync(path, "utf8")) as PersistedWorkflowRun
      let finishWrite!: (succeeded: boolean) => void
      state.retryWriteback.mockImplementation(() => new Promise(resolve => { finishWrite = resolve }))
      const read = (afterOverview = false, attempts?: unknown) =>
        invoke("workflow:archived-cards", { runIds: [runId], afterOverview, attempts })
      await expect(read(true)).resolves.toEqual([])
      expect(state.retryWriteback).not.toHaveBeenCalled()
      await expect(invoke("workflow:get-run")).resolves.toMatchObject({ runId, status: "completed" })
      const failed = read(true)
      await expect(read()).resolves.toEqual([])
      finishWrite(false)
      await expect(failed).resolves.toEqual([])

      await invoke("workflow:get-run")
      const previousDocument = read(true)
      historyOwner = {} as IpcMainInvokeEvent
      const refreshed = read(true)
      const wrongAttempt = read(true, { [runId]: resumeAttempt })
      state.flushFailedRun = undefined
      finishWrite(true)
      await expect(previousDocument).resolves.toEqual([])
      await expect(refreshed).resolves.toMatchObject([{ runId, status: "completed" }])
      await expect(wrongAttempt).resolves.toEqual([])
      expect(state.retryWriteback).toHaveBeenCalledTimes(2)
    })

    it("withholds archived cards when the requesting document loses history access during the read", async () => {
      state.activeRunId = null
      await persistRun(2)
      setBeforeWorkflowRunPointReadForTest(() => { historyOwner = {} as IpcMainInvokeEvent })
      try {
        await expect(invoke("workflow:archived-cards", { runIds: [runId] })).resolves.toEqual([])
      } finally {
        setBeforeWorkflowRunPointReadForTest()
      }
    })

    it("reads a small original terminal card without touching the run or its worktree state", async () => {
      state.activeRunId = null
      await persistRun(2)
      const path = join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.json`)
      const before = readFileSync(path, "utf8")
      const read = (attempts?: unknown) => invoke("workflow:archived-cards", { runIds: [runId, runId], attempts })
      const result = await read() as Array<Record<string, unknown>>
      expect(result).toHaveLength(1)
      await expect(handlers.get("workflow:archived-cards")!({} as IpcMainInvokeEvent, {
        threadId, runIds: [runId]
      })).resolves.toEqual([])
      expect(result[0]).toMatchObject({ runId, status: "completed", agents: [{ label: "Earlier agent" }, { label: "Later agent" }] })
      expect(result[0]).not.toHaveProperty("script")
      expect(result[0]).not.toHaveProperty("journal")
      expect(readFileSync(path, "utf8")).toBe(before)
      await expect(read({ [runId]: resumeAttempt })).resolves.toEqual([])
      expect(state.launchEvidence).not.toHaveBeenCalled()
      const run = JSON.parse(before)
      run.agents[0].resultPreview = JSON.stringify("验收通过")
      run.agents[1].resultPreview = JSON.stringify({ value: "验收通过" })
      writeFileSync(path, JSON.stringify(run))
      const [card] = await read() as ArchivedWorkflowCard[]
      expect(card.agents.map(agent => agent.resultIsString)).toEqual([true, false])
      for (const agent of card.agents) expect(agent).not.toHaveProperty("resultPreview")
      for (const override of [{ status: "running" }, { agents: [{ ...run.agents[0], endedAt: { toString: 0 } }] }]) {
        writeFileSync(path, JSON.stringify({ ...run, ...override }))
        await expect(read()).resolves.toEqual([])
      }
      const roster = Array.from({ length: 100 }, (_, index) => ({
        ...run.agents[0], index, label: `Agent ${index}`, promptPreview: "private preview"
      }))
      const hundred = JSON.stringify({ ...run, resumed: true, agents: roster, script: "x".repeat(300 * 1024) })
      writeFileSync(path, hundred)
      state.launchEvidence.mockReturnValue(launchEvidence(runId))
      const attempts = { [runId]: resumeAttempt }
      const expanded = await read(attempts) as ArchivedWorkflowCard[]
      expect(expanded[0]?.agents).toHaveLength(100)
      expect(expanded[0]?.resumed).toBe(true)
      expect(expanded[0]?.agents[0]).not.toHaveProperty("promptPreview")
      const oversized = JSON.stringify({ ...run, logs: Array(64).fill("x".repeat(18 * 1024)) })
      // A large secondary copy can obscure the worktree count but cannot replace the primary roster.
      const legacy = getLegacyWorkflowRunsDir(state.workspacePath, threadId)
      mkdirSync(legacy, { recursive: true })
      writeFileSync(join(legacy, `${runId}.json`), oversized)
      const partial = await read(attempts) as ArchivedWorkflowCard[]
      expect(partial[0]?.agents).toHaveLength(100)
      expect(partial[0]?.worktreeCount).toBeUndefined()
      // A large primary cannot be replaced with the smaller backup of a prior attempt.
      writeFileSync(path + ".bak", before)
      writeFileSync(path, oversized)
      await expect(read(attempts)).resolves.toEqual([])
    })

    it("requires native launch evidence for resumed and older archived runs", async () => {
      state.activeRunId = null
      await persistRun(2)
      const path = join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.json`)
      const run = JSON.parse(readFileSync(path, "utf8"))
      const read = (attempts?: unknown) => invoke("workflow:archived-cards", { runIds: [runId], attempts })
      const attempts = { [runId]: resumeAttempt }
      const evidence = launchEvidence(runId)!
      for (const resumed of [true, undefined]) {
        writeFileSync(path, JSON.stringify({ ...run, resumed }))
        await expect(read()).resolves.toEqual([])
        state.launchEvidence.mockReturnValue(undefined)
        await expect(read(attempts)).resolves.toEqual([])
        const rejected = [
          { ...evidence, callStartedAt: Date.parse(startedAt) + 1 },
          { ...evidence, receiptObservedAt: Date.parse(startedAt) - 1 },
          { ...evidence, resumeFromRunId: "wf_other" },
          { ...evidence, receipt: evidence.receipt.replace(threadId, "fork-parent") },
          { ...evidence, receipt: evidence.receipt.replace('"launched"', '"rejected"') }
        ]
        for (const invalid of rejected) {
          state.launchEvidence.mockReturnValue(invalid)
          await expect(read(attempts)).resolves.toEqual([])
        }
        state.launchEvidence.mockReturnValue({ ...evidence, receipt: evidence.receipt + "\n\n[Hook feedback]" })
        await expect(read(attempts)).resolves.toMatchObject([{ runId, resumed: true }])
        expect(state.launchEvidence).toHaveBeenLastCalledWith(threadId, resumeAttempt.callOrdinal, resumeAttempt.receiptOrdinal)
      }
      state.launchEvidence.mockReturnValue(launchEvidence())
      await expect(read({ [runId]: { ...resumeAttempt, resumed: false } })).resolves.toMatchObject([{ runId, resumed: false }])
      state.launchEvidence.mockClear()
      await expect(read({ [runId]: { ...resumeAttempt, receiptOrdinal: resumeAttempt.callOrdinal } })).resolves.toEqual([])
      expect(state.launchEvidence).not.toHaveBeenCalled()
    })

    it("rejects a superseded agent if the workflow resumes during a sidecar read", async () => {
      await persistRun(2)
      const path = join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.json`)
      setBeforeAgentToolStreamReadForTest(() => {
        const run = JSON.parse(readFileSync(path, "utf8"))
        writeFileSync(path, JSON.stringify({ ...run, startedAt: "2026-10-14T00:05:00.000Z" }))
        state.activeRunId = null
      })
      try {
        await expect(invoke("workflow:get-agent-toolstream", { agentIndex: 0, runStartedAtMs: Date.parse(startedAt) })).resolves.toBe("superseded")
      } finally {
        setBeforeAgentToolStreamReadForTest()
      }
    })

    it("retries the active attempt when disk still holds the previous attempt", async () => {
      state.activeRunId = null
      await persistRun(2)
      const path = join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.json`)
      const previous = JSON.parse(readFileSync(path, "utf8")) as PersistedWorkflowRun
      const resumedAt = "2026-10-14T00:05:00.000Z"
      state.activeRunId = runId
      state.activeRunStartedAt = resumedAt
      const previousTab = { agentIndex: 0, runStartedAtMs: Date.parse(startedAt) }
      const resumedTab = { agentIndex: 0, runStartedAtMs: Date.parse(resumedAt) }
      const sidecarRead = vi.fn()
      setBeforeAgentToolStreamReadForTest(sidecarRead)
      try {
        await expect(invoke("workflow:get-agent-toolstream", resumedTab)).resolves.toBeNull()
        await expect(invoke("workflow:get-agent-toolstream", previousTab)).resolves.toBe("superseded")
        expect(sidecarRead).not.toHaveBeenCalled()

        const store = createWorkflowRunStore({
          workspacePath: state.workspacePath,
          threadId,
          initial: {
            ...previous,
            status: "running",
            agents: [{ ...previous.agents[0], status: "cached" }],
            startedAt: resumedAt,
            updatedAt: resumedAt,
            resumed: true
          }
        })
        expect(await store.flush()).toBe(true)
        await expect(invoke("workflow:get-agent-toolstream", resumedTab)).resolves.toMatchObject(messages)
        expect(sidecarRead).toHaveBeenCalledOnce()
        await expect(invoke("workflow:get-agent-toolstream", previousTab)).resolves.toBe("superseded")
      } finally {
        setBeforeAgentToolStreamReadForTest()
      }
    })

    it("rechecks ownership and the terminal fallback when an attempt settles during sidecar verification", async () => {
      state.activeRunId = null
      await persistRun(2)
      const path = join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.json`)
      const previous = JSON.parse(readFileSync(path, "utf8")) as PersistedWorkflowRun
      const resumedAt = "2026-10-14T00:05:00.000Z"
      const resumed = { ...previous, resumed: true, startedAt: resumedAt, updatedAt: resumedAt }
      const previousTab = { agentIndex: 0, runStartedAtMs: Date.parse(startedAt) }
      const resumedTab = { agentIndex: 0, runStartedAtMs: Date.parse(resumedAt) }
      try {
        state.activeRunId = runId
        state.activeRunStartedAt = resumedAt
        setBeforeWorkflowRunPointReadForTest((candidate) => {
          if (candidate !== path) return
          state.flushFailedRun = resumed
          state.activeRunId = null
        })
        await expect(invoke("workflow:get-agent-toolstream", resumedTab)).resolves.toMatchObject(messages)

        setBeforeWorkflowRunPointReadForTest()
        state.flushFailedRun = undefined
        setBeforeAgentToolStreamReadForTest(() => {
          state.activeRunId = runId
          setBeforeWorkflowRunPointReadForTest((candidate) => {
            if (candidate !== path) return
            state.flushFailedRun = resumed
            state.activeRunId = null
          })
        })
        await expect(invoke("workflow:get-agent-toolstream", previousTab)).resolves.toBe("superseded")

        setBeforeAgentToolStreamReadForTest()
        setBeforeWorkflowRunPointReadForTest()
        state.flushFailedRun = { ...resumed, threadId: "other-thread" }
        await expect(invoke("workflow:get-agent-toolstream", previousTab)).resolves.toMatchObject(messages)
      } finally {
        setBeforeAgentToolStreamReadForTest()
        setBeforeWorkflowRunPointReadForTest()
      }
    })

    it.each([200, 300])("loads earlier agents while a %i KiB run is active", async (scriptKiB) => {
      await persistRun(scriptKiB)
      await expect(
        invoke("workflow:get-agent-toolstream", { agentIndex: 0 })
      ).resolves.toMatchObject(messages)
      await expect(invoke("workflow:get-agent-toolstream", { agentIndex: 0, runStartedAtMs: Date.parse(startedAt) })).resolves.toMatchObject(messages)
      await expect(invoke("workflow:get-agent-toolstream", { agentIndex: 0, runStartedAtMs: Date.parse(startedAt) - 1 })).resolves.toBe("superseded")
      await expect(invoke("workflow:get-run")).resolves.toMatchObject({
        runId,
        status: "running",
        ...(notificationOwner ? { notificationOwner } : {})
      })
    })

    it.each([200, 300])(
      "restores a completed %i KiB run in history after restart",
      async (scriptKiB) => {
        state.activeRunId = null
        await persistRun(scriptKiB)
        // Simulate cold discovery with a stale summary/index, requiring a real run read.
        const runPath = join(getWorkflowRunsDir(state.workspacePath, threadId), `${runId}.json`)
        const newer = new Date(Date.now() + 2000)
        utimesSync(runPath, newer, newer)
        resetWorkflowRunIndexCacheForTest(state.workspacePath, threadId)
        await expect(invoke("workflow:list-runs")).resolves.toMatchObject({
          runs: [{ runId, status: "completed" }],
          nextCursor: null
        })
        await expect(invoke("workflow:hydrate")).resolves.toMatchObject({
          latestRun: {
            runId,
            status: "completed",
            ...(notificationOwner ? { notificationOwner } : {})
          },
          activeRunId: null
        })
        await expect(
          loadWorkflowRunForResumeAsync(state.workspacePath, threadId, runId)
        ).resolves.toMatchObject({ runId, ...(notificationOwner ? { notificationOwner } : {}) })
      }
    )
  }
)
