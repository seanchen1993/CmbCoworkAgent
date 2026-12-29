import { mkdtempSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest"
import type { ScheduledTask } from "../types"
import { IDLE_MODEL_OUTSIDE_HOURS_MESSAGE } from "../../shared/idle-model-service-window"

const fixture = vi.hoisted(() => ({
  path: "",
  task: {} as ScheduledTask,
  routingMode: "pinned" as "pinned" | "auto",
  resolveModel: vi.fn(),
  ultra: {
    id: "maodou-ultra",
    ref: "builtin:maodou-ultra",
    source: "builtin",
    model: "ultra",
    transport: "idle-gateway",
    idleModelEnvironment: "production",
    apiKey: "test-key"
  },
  stream: undefined as
    | undefined
    | ((input: { messages: HumanMessage[] }) => AsyncIterable<unknown>),
  events: [] as Array<{ channel: string; data: Record<string, unknown> }>,
  terminalMessages: [] as Array<{ content: unknown; reasoning?: string }>,
  result: vi.fn(),
  createAgentRuntime: vi.fn(),
  close: vi.fn(async () => {})
}))
vi.mock("../storage", () => ({
  getDbPath: () => fixture.path,
  getMemorySessionOptInMigrationState: () => ({ migrated: true }),
  markMemorySessionOptInMigrated: vi.fn(),
  getScheduledTasks: () => [fixture.task],
  getGlobalRoutingMode: () => fixture.routingMode,
  updateScheduledTaskRunResult: fixture.result,
  setScheduledTaskEnabled: vi.fn(),
  addTaskRunRecord: vi.fn(),
  purgeThreadCheckpointArtifacts: vi.fn()
}))
vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: () => [
      {
        webContents: {
          send: (channel: string, data: Record<string, unknown>) => {
            fixture.events.push({ channel, data })
            if (channel.startsWith("scheduler:stream:") && data.type === "done") {
              fixture.terminalMessages = db.getThreadMessages(
                channel.slice("scheduler:stream:".length)
              )
            }
          }
        }
      }
    ]
  }
}))
vi.mock("../models/registry", () => ({
  getModelConfigByRef: (ref: string) => (ref === fixture.ultra.ref ? fixture.ultra : null),
  getModelByTier: (tier: string) => ({ ref: `custom:${tier}` }),
  getModelConfigs: () => [fixture.ultra],
  toModelRef: (config: typeof fixture.ultra) => config.ref
}))
vi.mock("../routing", () => ({
  resolveModel: fixture.resolveModel,
  rememberRoutingDecision: vi.fn(),
  rememberRoutingFeedback: vi.fn()
}))
vi.mock("../agent/trace/collector", () => ({
  TraceCollector: class {
    setModelId = vi.fn()
    setModelName = vi.fn()
    setRoutingTrace = vi.fn()
    finish = async () => {}
  }
}))
vi.mock("../agent/runtime", () => ({
  createAgentRuntime: fixture.createAgentRuntime,
  pinCheckpointer: () => () => {},
  closeCheckpointer: fixture.close,
  retireThreadCheckpointers: vi.fn()
}))
vi.mock("./notify", () => ({ notifyAlways: vi.fn(), stripThink: (text: string) => text }))
vi.mock("../pet", () => ({ showPetCompletedTaskNotice: vi.fn() }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
vi.mock("./im/inbox-scheduler", () => ({ executeImInboxScheduledTask: vi.fn() }))
vi.mock("./trusted-tool-file-preview", () => ({
  clearTrustedToolFilePreviewSourcesForThread: vi.fn()
}))

import * as db from "../db"
import { cancelTask, isTaskRunning, runTaskNow, startScheduler, stopScheduler } from "./scheduler"
import { ManagedRunScheduleStore } from "../db/managed-run-schedules"
import { ManagedRunScheduler } from "../harness-board/managed-run-scheduler"
import type { ManagedRunSummary } from "../../shared/harness-board-types"

beforeAll(async () => {
  fixture.path = join(mkdtempSync(join(tmpdir(), "cmb-scheduler-transcript-")), "threads.sqlite")
  await db.initializeDatabase()
})
afterAll(async () => {
  await db.closeDatabase()
})
beforeEach(() => {
  vi.restoreAllMocks()
  fixture.resolveModel.mockReset().mockResolvedValue(null)
  fixture.routingMode = "pinned"
  fixture.ultra.idleModelEnvironment = "production"
  fixture.events = []
  fixture.terminalMessages = []
  fixture.result.mockClear()
  fixture.createAgentRuntime.mockReset().mockResolvedValue({
    stream: async (input: { messages: HumanMessage[] }) => fixture.stream!(input)
  })
  fixture.close.mockClear()
  fixture.task = {
    id: crypto.randomUUID(),
    name: "transcript",
    description: "fixture",
    prompt: "question",
    enabled: true,
    frequency: "manual",
    taskType: "action",
    workDir: "fixture",
    modelId: null,
    imDeliveryContext: null
  } as ScheduledTask
})

function currentThreadId(): string {
  return fixture.events
    .find((event) => event.channel.startsWith("scheduler:stream:"))!
    .channel.slice("scheduler:stream:".length)
}

it.each([
  ["action", "pinned", "production", "21:59:59", false],
  ["action", "auto", "production", "22:00:00", true],
  ["reminder", "pinned", "production", "06:59:59", true],
  ["reminder", "auto", "production", "07:00:00", false],
  ["action", "auto", "uat", "12:00:00", true]
] as const)(
  "checks Ultra on %s execution with %s routing in %s at %s",
  async (kind, mode, env, time, allowed) => {
    const routing = await vi.importActual<typeof import("../routing")>("../routing")
    fixture.resolveModel.mockImplementationOnce(routing.resolveModel)
    fixture.routingMode = mode
    fixture.ultra.idleModelEnvironment = env
    fixture.task.modelId = fixture.ultra.ref
    fixture.task.modelSource = "user"
    fixture.task.taskType = kind
    fixture.stream = async function* () {
      yield ["messages", [new AIMessageChunk({ id: "a", content: "done" }), {}]]
    }
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date(`2026-11-04T${time}+08:00`))
      await runTaskNow(fixture.task.id)
      if (allowed) {
        expect(fixture.createAgentRuntime).toHaveBeenCalledWith(
          expect.objectContaining({ modelId: fixture.ultra.ref })
        )
        expect(fixture.result).toHaveBeenCalledWith(fixture.task.id, "ok", null)
      } else {
        expect(fixture.createAgentRuntime).not.toHaveBeenCalled()
        expect(fixture.result).toHaveBeenCalledWith(
          fixture.task.id,
          "error",
          IDLE_MODEL_OUTSIDE_HOURS_MESSAGE
        )
      }
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each(["conversation", undefined] as const)(
  "routes a one-time daytime reminder normally for an inherited or legacy Ultra id (source=%s)",
  async (modelSource) => {
    const routing = await vi.importActual<typeof import("../routing")>("../routing")
    fixture.resolveModel.mockImplementationOnce(routing.resolveModel)
    fixture.routingMode = "auto"
    Object.assign(fixture.task, {
      modelId: fixture.ultra.ref, modelSource, taskType: "reminder", frequency: "once"
    })
    fixture.stream = async function* () {
      yield ["messages", [new AIMessageChunk({ id: "a", content: "done" }), {}]]
    }
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2026-11-04T09:00:00+08:00"))
      await runTaskNow(fixture.task.id)
      expect(fixture.createAgentRuntime).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: "custom:economy" })
      )
      expect(fixture.result).toHaveBeenCalledWith(fixture.task.id, "ok", null)
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each(["builtin:idle-ultra", "custom:maodou-ultra"])(
  "keeps global routing for %s",
  async (modelId) => {
    fixture.routingMode = "auto"
    fixture.task.modelId = modelId
    fixture.task.modelSource = "user"
    fixture.stream = async function* () {
      yield ["messages", [new AIMessageChunk({ id: "a", content: "done" }), {}]]
    }
    await runTaskNow(fixture.task.id)
    expect(fixture.resolveModel).toHaveBeenCalledWith(
      expect.objectContaining({ routingMode: "auto" })
    )
    expect(fixture.result).toHaveBeenCalledWith(fixture.task.id, "ok", null)
  }
)

it.each(["complete", "cancel", "error"])(
  "persists displayed answer and reasoning before %s settles an already hydrated task",
  async (ending) => {
    fixture.stream = async function* ({ messages: [user] }) {
      user.id ??= "fixture-user"
      yield ["values", { messages: [user] }]
      // Opening a running conversation can finish migration at this checkpoint.
      const threadId = currentThreadId()
      db.upsertThreadMessages(threadId, [
        {
          id: user.id,
          role: "user",
          content: String(user.content),
          created_at: new Date()
        }
      ])
      db.getDb().run(
        "INSERT INTO legacy_checkpoint_transcript_migrations (thread_id, checkpoint_id, total_messages, next_index, status, updated_at) VALUES (?, 'early', 1, 1, 'complete', ?)",
        [threadId, Date.now()]
      )
      yield [
        "messages",
        [
          new AIMessageChunk({
            id: "answer",
            content: "displayed answer",
            additional_kwargs: { reasoning_content: "displayed reasoning" }
          }),
          {}
        ]
      ]
      if (ending === "cancel") {
        cancelTask(fixture.task.id)
        throw Object.assign(new Error("aborted"), { name: "AbortError" })
      }
      if (ending === "error") throw new Error("controlled model failure")
      yield [
        "values",
        {
          messages: [
            user,
            new AIMessage({
              id: "answer",
              content: "displayed answer",
              additional_kwargs: { reasoning_content: "displayed reasoning" }
            })
          ]
        }
      ]
    }
    await runTaskNow(fixture.task.id)
    expect(fixture.createAgentRuntime).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ autoBackgroundHandoff: false, threadId: currentThreadId() })
    )
    expect(fixture.createAgentRuntime.mock.calls[0][0]).not.toHaveProperty("managedExecution")
    expect(db.getThreadMessages(currentThreadId()).at(-1)).toMatchObject({
      role: "assistant",
      content: "displayed answer",
      reasoning: "displayed reasoning"
    })
    if (ending !== "error")
      expect(fixture.terminalMessages.at(-1)).toMatchObject({
        content: "displayed answer",
        reasoning: "displayed reasoning"
      })
    expect(isTaskRunning(fixture.task.id)).toBe(false)
    expect(fixture.result).toHaveBeenLastCalledWith(
      fixture.task.id,
      ending === "complete" ? "ok" : "error",
      ending === "complete" ? null : expect.any(String)
    )
  }
)

it("persists unopened tasks, user input and values-only tool cycles with reused provider IDs", async () => {
  fixture.stream = async function* ({ messages: [user] }) {
    yield [
      "values",
      {
        messages: [
          user,
          new AIMessage({
            id: "same",
            content: "first",
            tool_calls: [{ id: "call", name: "echo", args: {} }]
          }),
          new ToolMessage({ id: "tool", tool_call_id: "call", content: "result" }),
          new AIMessage({
            id: "same",
            content: "final",
            additional_kwargs: { reasoning_content: "final reasoning" }
          })
        ]
      }
    ]
  }
  await runTaskNow(fixture.task.id)
  const messages = db.getThreadMessages(currentThreadId())
  expect(messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "tool",
    "assistant"
  ])
  expect(messages.map((message) => message.content)).toEqual([
    "question",
    "first",
    "result",
    "final"
  ])
  expect(new Set(messages.map((message) => message.id)).size).toBe(4)
  expect(messages.at(-1)?.reasoning).toBe("final reasoning")
})

it.each(["disk unavailable", "transaction aborted"])(
  "reports failed persistence (%s) without issuing a successful terminal reload",
  async (error) => {
    const original = db.upsertThreadMessages
    vi.spyOn(db, "upsertThreadMessages").mockImplementation((id, messages, options) => {
      if (messages.some((message) => message.role === "assistant")) throw new Error(error)
      return original(id, messages, options)
    })
    fixture.stream = async function* () {
      yield ["messages", [new AIMessageChunk({ id: "a", content: "visible partial" }), {}]]
    }
    await runTaskNow(fixture.task.id)
    expect(fixture.events.some(({ data }) => data?.type === "message-delta")).toBe(true)
    expect(fixture.events.some(({ data }) => data?.type === "done")).toBe(false)
    expect(fixture.events.find(({ data }) => data?.type === "error")?.data).toMatchObject({
      error,
      transcriptPersisted: false
    })
    expect(fixture.result).toHaveBeenLastCalledWith(fixture.task.id, "error", error)
    expect(isTaskRunning(fixture.task.id)).toBe(false)
  }
)

it("holds the task busy until transcript and checkpoint settlement finish", async () => {
  let release!: () => void
  const closing = new Promise<void>((resolve) => {
    release = resolve
  })
  fixture.close.mockImplementationOnce(async () => closing)
  fixture.stream = async function* () {
    yield ["messages", [new AIMessageChunk({ id: "a", content: "final" }), {}]]
  }
  const running = runTaskNow(fixture.task.id)
  await vi.waitFor(() => expect(fixture.close).toHaveBeenCalledTimes(1))
  expect(isTaskRunning(fixture.task.id)).toBe(true)
  expect(db.getThreadMessages(currentThreadId()).at(-1)?.content).toBe("final")
  await expect(runTaskNow(fixture.task.id)).rejects.toThrow("already running")
  release()
  await running
  expect(isTaskRunning(fixture.task.id)).toBe(false)
})

it("starts SQLite-backed managed reservations on the shared minute tick and stops checking on shutdown", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-10-28T13:59:30Z"))
  const managed = new ManagedRunScheduler(new ManagedRunScheduleStore(() => db.getDb()))
  const start = vi.fn(async () => ({ status: "running" }) as ManagedRunSummary)
  const onTick = vi.fn((now: Date) => managed.tick(now))
  managed.initialize({ start, changed: vi.fn() })
  managed.create({
    projectId: "minute-tick-project",
    featureId: "feature",
    workspacePath: "fixture",
    scheduledAt: "2026-10-28 22:00:00"
  })
  try {
    startScheduler(onTick)
    expect(start).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(start).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(start).toHaveBeenCalledTimes(1)
    expect(managed.get("minute-tick-project", "feature")).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(start).toHaveBeenCalledTimes(1)
    stopScheduler()
    const count = onTick.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(onTick).toHaveBeenCalledTimes(count)
  } finally {
    stopScheduler()
    managed.removeProject("minute-tick-project")
    vi.useRealTimers()
  }
})

it("continues minute checks when additional scheduled work fails", async () => {
  vi.useFakeTimers()
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
  const onTick = vi.fn(async () => {
    throw new Error("database unavailable")
  })
  try {
    startScheduler(onTick)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onTick).toHaveBeenCalledTimes(2)
    expect(errorLog).toHaveBeenCalledWith(
      "[Scheduler] Additional scheduled work failed:",
      expect.any(Error)
    )
  } finally {
    stopScheduler()
    vi.useRealTimers()
    errorLog.mockRestore()
  }
})
