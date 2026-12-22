import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WebContents } from "electron"
import { expect, test, vi } from "vitest"

const views = vi.hoisted(() => new Map<number, WebContents>())

vi.mock("electron", () => ({
  app: { getPath: () => tmpdir(), getName: () => "cmb-test", getVersion: () => "0.0.0" },
  BrowserWindow: { getAllWindows: () => [] },
  webContents: { fromId: (id: number) => views.get(id), getAllWebContents: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined }
}))
vi.mock("./subagent", async (importOriginal) => ({
  ...await importOriginal<typeof import("./subagent")>(),
  runWorkflowSubagent: vi.fn()
}))

import {
  setWorkflowAgentStreamInterest,
  workflowRunManager,
  WORKFLOW_AGENT_STREAM_CHANNEL_PREFIX
} from "./run-manager"
import { generateWorkflowRunId, sha256Hex } from "./run-store"
import { validateWorkflowScript } from "./script"
import { runWorkflowSubagent, type RunWorkflowSubagentRequest } from "./subagent"
import type { WorkflowSubagentResult } from "./types"

let nextViewId = 1

function makeViewer(threadId: string) {
  const events = new EventEmitter()
  const frames: string[] = []
  const contents = Object.assign(events, {
    id: nextViewId++,
    isDestroyed: () => false,
    send(channel: string, payload: { snapshotMessages: { content: string }[] }) {
      if (channel === WORKFLOW_AGENT_STREAM_CHANNEL_PREFIX + threadId) {
        frames.push(payload.snapshotMessages[0].content)
      }
    }
  }) as unknown as WebContents
  views.set(contents.id, contents)
  return { contents, events, frames }
}

test.each([undefined, 100])("keeps full provider usage for budgeted workflows (budget=%s)", async tokenBudget => {
  const workspace = await mkdtemp(join(tmpdir(), "wf-meter-"))
  const threadId = "thread-agent-budget"
  const runId = generateWorkflowRunId()
  const script = 'export const meta = { name: "Budget", description: "Test" }; return await agent("Run")'
  vi.stubEnv("CMB_COWORK_AGENT_HOME", workspace)
  const channels = new Set(["workflow", "text"])
  const observed: Array<ReadonlySet<string> | undefined> = []
  vi.mocked(runWorkflowSubagent).mockImplementationOnce(async deps => {
    observed.push(deps.repetitionChannels?.())
    return { text: "done", structured: undefined, outputTokens: 1200 }
  })
  try {
    await workflowRunManager.prepareLaunch(workspace, threadId)
    const launch = workflowRunManager.launch({
      threadId, workspacePath: workspace, runId, parsed: validateWorkflowScript(script),
      script, scriptSha256: sha256Hex(script), tokenBudget,
      subagentDeps: {
        parentThreadId: threadId, repetitionChannels: () => channels,
        createRuntime: async () => { throw new Error("unexpected runtime") },
        cleanupThread: async () => {}, isResumableStreamFailure: () => false
      }
    })
    await launch.whenInitialPersisted
    await workflowRunManager.waitForRunLifecycle(threadId, runId)
    expect(observed).toEqual([tokenBudget == null ? channels : undefined])
  } finally {
    vi.unstubAllEnvs()
    await rm(workspace, { recursive: true, force: true })
  }
})

test.each(["unsubscribe", "navigation", "crash", "destroy", "another viewer"] as const)(
  "resuming a workflow agent stream after %s never delivers an older queued frame",
  async (departure) => {
    const workspace = await mkdtemp(join(tmpdir(), "wf-agent-stream-"))
    const threadId = "thread-agent-stream"
    const runId = generateWorkflowRunId()
    const viewer = makeViewer(threadId)
    const otherViewer = makeViewer(threadId)
    const started = Promise.withResolvers<RunWorkflowSubagentRequest>()
    const finish = Promise.withResolvers<WorkflowSubagentResult>()
    const script = 'export const meta = { name: "Stream", description: "Test" }; return await agent("Run")'
    vi.stubEnv("CMB_COWORK_AGENT_HOME", workspace)
    vi.mocked(runWorkflowSubagent).mockImplementationOnce((_deps, request) => {
      started.resolve(request)
      return finish.promise
    })

    try {
      await workflowRunManager.prepareLaunch(workspace, threadId)
      const launch = workflowRunManager.launch({
        threadId,
        workspacePath: workspace,
        runId,
        parsed: validateWorkflowScript(script),
        script,
        scriptSha256: sha256Hex(script),
        subagentDeps: {
          parentThreadId: threadId,
          createRuntime: async () => { throw new Error("Unexpected real subagent") },
          cleanupThread: async () => undefined,
          isResumableStreamFailure: () => false
        }
      })
      expect(await launch.whenInitialPersisted).toBe(true)
      const { agentIndex, onValues, runStartedAtMs } = await started.promise
      const reference = workflowRunManager.activeRunReference(threadId)!
      expect(runStartedAtMs).toBe(Date.parse(reference.startedAt))
      expect(onValues).toBeTypeOf("function")
      const setInterest = (interested: boolean, contents = viewer.contents) => {
        setWorkflowAgentStreamInterest(threadId, runId, agentIndex, interested, contents)
      }
      const emit = (content: string) => onValues?.({ messages: [{ type: "ai", content }] })
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      setInterest(true)
      if (departure === "another viewer") setInterest(true, otherViewer.contents)
      emit("A")
      emit("B")

      switch (departure) {
        case "unsubscribe":
        case "another viewer":
          setInterest(false)
          break
        case "navigation":
          viewer.events.emit("did-start-navigation", undefined, "app://renderer", false, true)
          break
        case "crash":
          viewer.events.emit("render-process-gone")
          break
        case "destroy":
          viewer.events.emit("destroyed")
          break
      }
      emit("C")
      setInterest(true)
      expect(viewer.frames).toEqual(["A", "C"])
      if (departure === "another viewer") expect(otherViewer.frames).toEqual(["A"])

      vi.advanceTimersByTime(120)
      if (departure === "another viewer") {
        expect(otherViewer.frames).toEqual(["A", "C"])
        expect(viewer.frames).toEqual(["A", "C", "C"])
      } else {
        expect(viewer.frames).toEqual(["A", "C"])
      }
    } finally {
      vi.useRealTimers()
      for (const { contents, events } of [viewer, otherViewer]) {
        events.emit("destroyed")
        views.delete(contents.id)
      }
      finish.resolve({ text: "Finished", structured: undefined, outputTokens: 0 })
      await workflowRunManager.waitForRunLifecycle(threadId, runId)
      vi.unstubAllEnvs()
      await rm(workspace, { recursive: true, force: true })
    }
  }
)
