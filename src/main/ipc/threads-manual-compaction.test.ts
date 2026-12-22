import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AIMessage, HumanMessage } from "@langchain/core/messages"
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint"
import { afterEach, expect, it, vi } from "vitest"
import { registerThreadHandlers } from "./threads"
import { withThreadRunMutationLock } from "./thread-run-mutation-lock"
import { closeCheckpointer, withCheckpointer } from "../agent/runtime"
import { LocalSandbox } from "../agent/local-sandbox"
import { SqlJsSaver } from "../checkpointer/sqljs-saver"
import { workflowRunManager } from "../agent/workflow/run-manager"
import { coordinatorWorkerManager } from "../agent/coordinator-worker-manager"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import * as storage from "../storage"
import type { ManualCompactionRequest } from "../../shared/context-compaction-events"

const state = vi.hoisted(() => ({
  dir: "",
  metadata: {} as Record<string, unknown>,
  work: null as Record<string, unknown> | null,
  bot: { id: "bot", threadId: "private", modelRef: "custom:chosen", archived: false },
  checkIdle: vi.fn()
}))
vi.mock("../bots/local-service", () => ({
  getLocalBotHost: () => ({
    getBot: () => state.bot,
    assertConversationLinkIdle: async () => {},
    conversationLinks: { forThread: () => state.work, assertIdle: state.checkIdle },
    inputProjections: () => new Map()
  })
}))
vi.mock("electron", () => ({
  app: { getAppPath: () => "/unused", getVersion: () => "test", isPackaged: false },
  BrowserWindow: {
    fromWebContents: (webContents: unknown) => ({ webContents }),
    getAllWindows: () => []
  }
}))
vi.mock("../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db")>()),
  getThreadCore: () => ({
    thread_id: "thread",
    created_at: 123,
    metadata: JSON.stringify({ workspacePath: state.dir, ...state.metadata })
  }),
  updateThread: (id: string, update: { metadata: string }) => {
    expect(id).toBe("thread")
    state.metadata = JSON.parse(update.metadata)
    return update
  }
}))
vi.mock("../agent/context-history-path", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/context-history-path")>()),
  getProjectThreadDataDirectory: async () => state.dir
}))
vi.mock("../models/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../models/registry")>()),
  getModelConfigByRef: (ref: string) =>
    ref === "custom:chosen"
      ? {
          model: "deepseek-test",
          baseUrl: "https://example.invalid/v1",
          apiKey: "mock",
          maxTokens: 128000,
          maxOutputTokens: 32000,
          enableThinking: true
        }
      : null
}))

const config = { configurable: { thread_id: "thread", checkpoint_ns: "" } }
const request = {
  threadId: "thread",
  requestId: "first",
  modelId: "custom:chosen",
  instructions: "保留方案 A"
}

async function setup() {
  state.dir = await mkdtemp(join(tmpdir(), "compact-ipc-"))
  vi.spyOn(storage, "getThreadCheckpointPath").mockReturnValue(join(state.dir, "thread.sqlite"))
  const checkpoint = emptyCheckpoint()
  checkpoint.channel_values = {
    messages: [new HumanMessage("任务要求"), new AIMessage("原始回答")]
  }
  await withCheckpointer(request.threadId, (saver) =>
    saver.put(config, checkpoint, { source: "loop", step: 1, parents: {} })
  )
  // Exercise the real cold open and preemption paths, including for Bot work.
  await closeCheckpointer(request.threadId)
  vi.spyOn(workflowRunManager, "isBusyForThreadAsync").mockResolvedValue(false)
  vi.spyOn(coordinatorWorkerManager, "restoreWorkersForThread").mockResolvedValue([])
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  registerThreadHandlers(
    {
      handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, fn)
    } as never,
    undefined,
    () => true
  )
  const sender = Object.assign(new EventEmitter(), { mainFrame: {} })
  const event = { sender, senderFrame: sender.mainFrame }
  return {
    submit: (override?: Partial<ManualCompactionRequest>) =>
      handlers.get("threads:compact")!(event, { ...request, ...override }),
    cancel: (id: string) => handlers.get("threads:cancel-compaction")!(event, request.threadId, id),
    read: () => withCheckpointer(request.threadId, (saver) => saver.getTuple(config)),
    checkpoint
  }
}

afterEach(async () => {
  await closeCheckpointer(request.threadId)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  state.metadata = {}
  state.work = null
  state.checkIdle.mockReset()
  state.bot.modelRef = "custom:chosen"
  state.bot.archived = false
  if (state.dir) await rm(state.dir, { recursive: true, force: true })
})

function mockSummary(onRequest?: () => void) {
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
    onRequest?.()
    const event = {
      id: "s",
      object: "chat.completion.chunk",
      model: "deepseek-test",
      created: 1,
      choices: [
        { index: 0, delta: { role: "assistant", content: "方案 A 已确认" }, finish_reason: "stop" }
      ]
    }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" }
    })
  })
  vi.stubGlobal("fetch", fetch)
  return fetch
}

it("opens a cold checkpoint, submits one non-thinking summary request and saves its transcript", async () => {
  const { submit, read } = await setup()
  const fetch = mockSummary()
  await expect(submit()).resolves.toBe("completed")
  expect(fetch).toHaveBeenCalledOnce()
  const body = JSON.parse(String(fetch.mock.calls[0][1].body))
  expect(body).toMatchObject({
    model: "deepseek-test",
    stream: true,
    max_tokens: 20000,
    thinking: { type: "disabled" }
  })
  expect(body.tools).toBeUndefined()
  expect(body.messages.at(-1).content).toContain(request.instructions)
  const saved = (await read())!.checkpoint.channel_values._summarizationEvent as {
    filePath: string
  }
  const history = await readFile(saved.filePath, "utf8")
  expect(history).toContain("原始回答")
  expect(history).not.toContain(request.instructions)
})

it("saves only successful display boundaries, without passing the anchor to the model", async () => {
  const { submit } = await setup()
  state.metadata = { compactionAnchors: ["older"], title: "Original" }
  const fetch = mockSummary(() => { state.metadata.title = "Renamed" })
  await expect(submit({ afterMessageId: "assistant-display-id" })).resolves.toBe("completed")
  expect(state.metadata).toMatchObject({
    title: "Renamed", compactionAnchors: ["older", "assistant-display-id"]
  })
  expect(fetch.mock.calls[0][1].body).not.toContain("assistant-display-id")
  await expect(submit({ afterMessageId: "empty-turn" })).resolves.toBe("empty")
  expect(state.metadata.compactionAnchors).toEqual(["older", "assistant-display-id"])
  expect(fetch).toHaveBeenCalledOnce()
})

it.each([
  { remoteState: "historical" },
  { targetKind: "inbox", remoteReadOnly: true },
  { targetKind: "inbox" },
  { remoteReadOnly: true }
])("blocks read-only desktop compaction before model access (%j)", async (metadata) => {
  state.metadata = metadata
  const { submit, read, checkpoint } = await setup()
  const fetch = mockSummary()
  await expect(submit()).rejects.toThrow("只读")
  expect(fetch).not.toHaveBeenCalled()
  expect((await read())?.checkpoint.id).toBe(checkpoint.id)
})

it("discards the summary when a writable remote thread becomes historical", async () => {
  state.metadata = { remoteState: "active", remoteReadOnly: false }
  const { submit, read, checkpoint } = await setup()
  const stage = vi.spyOn(LocalSandbox.prototype, "stageInternalArtifact")
  const fetch = mockSummary(() => { state.metadata.remoteState = "historical" })
  await expect(submit()).rejects.toThrow("只读")
  expect(fetch).toHaveBeenCalledOnce()
  expect(stage).not.toHaveBeenCalled()
  expect((await read())?.checkpoint.id).toBe(checkpoint.id)
})

it.each(["explicit cancel", "foreground mutation", "shared Bot cancel"])(
  "rejects overlap and releases the cold checkpoint lock after %s",
  async (kind) => {
    const { submit, cancel, read, checkpoint } = await setup()
    let resolveSignal!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>((resolve) => {
      resolveSignal = resolve
    })
    vi.stubGlobal(
      "fetch",
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          resolveSignal(signal)
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        })
    )
    if (kind === "shared Bot cancel") {
      desktopWork()
      delete state.work!.userControl
    }
    const operation = submit({ afterMessageId: "cancelled", ...(kind === "shared Bot cancel" && { botWorkId: "work" }) })
    const signal = await started
    await expect(submit()).rejects.toThrow("会话仍在运行")
    await cancel("different")
    expect(signal.aborted).toBe(false)
    const laterWrite =
      kind === "foreground mutation"
        ? withThreadRunMutationLock(request.threadId, async () => "acquired")
        : cancel(request.requestId)
    await expect(operation).resolves.toBe("cancelled")
    expect(state.metadata.compactionAnchors).toBeUndefined()
    expect(signal.aborted).toBe(true)
    expect(getLocalThreadRunLease("thread")).toBeUndefined()
    expect(await laterWrite).toBe(kind === "foreground mutation" ? "acquired" : undefined)
    expect((await read())?.checkpoint.id).toBe(checkpoint.id)
  }
)

function desktopWork(origin?: "created" | "existing") {
  state.metadata = {
    botHostId: "local",
    botWorkId: "work",
    botId: "bot",
    botAudienceKey: "desktop",
    model: origin ? "custom:chosen" : "custom:stale",
    ...(origin && {
      botLocalConversation: true,
      botWorkOrigin: origin,
      botWorkModelRoutingMode: "pinned"
    })
  }
  state.work = {
    id: "work",
    botId: "bot",
    threadId: "thread",
    threadInitialized: true,
    state: "active",
    audienceKey: "desktop",
    userControl: { settling: false, heldInputs: 0 },
    ...(origin && {
      conversation: {
        origin,
        state: "bound",
        ref: {
          kind: "local_thread",
          threadId: "thread",
          incarnation: { token: null, legacyCreatedAt: 123 }
        }
      }
    })
  }
  if (origin) state.bot.modelRef = "custom:other"
}

it.each([
  [undefined, false, false], ["created", false, false], ["existing", false, false],
  [undefined, true, false], ["created", true, false], ["existing", true, false],
  [undefined, false, true], ["existing", false, true]
] as const)(
  "uses the owned work's full model budget (link origin=%s, legacy takeover=%s, done=%s)",
  async (origin, legacy, done) => {
    const { submit, read } = await setup()
    desktopWork(origin)
    if (!legacy) delete state.work!.userControl
    if (done) Object.assign(state.work!, { state: "completed", boardStatus: "done" })
    const budget = vi.spyOn(storage, "getStoredBotContextBudget").mockReturnValue(16000)
    const options = vi.spyOn(await import("../agent/runtime"), "manualCompactionOptions")
    const fetch = mockSummary(() => {
      expect(getLocalThreadRunLease("thread")?.owner).toBe("bot")
    })
    await expect(submit({ botWorkId: "work", modelId: "custom:untrusted", afterMessageId: "bot-reply" })).resolves.toBe(
      "completed"
    )
    expect(state.metadata.compactionAnchors).toEqual(["bot-reply"])
    expect(budget).not.toHaveBeenCalled()
    await expect(options.mock.results[0].value).resolves.toMatchObject({
      postCompactionInputBudgetTokens: 95000
    })
    expect(fetch).toHaveBeenCalledOnce()
    const body = JSON.parse(String(fetch.mock.calls[0][1].body))
    expect(body.model).toBe("deepseek-test")
    expect(body.messages.at(-1).content).toContain("保留方案 A")
    expect(getLocalThreadRunLease("thread")).toBeUndefined()
    expect((await read())?.checkpoint.channel_values._summarizationEvent).toMatchObject({
      cutoffIndex: 2
    })
  }
)

it.each([
  "private",
  "group",
  "missing",
  "wrong-work",
  "stopped",
  "cancelled",
  "todo",
  "deleted",
  "space",
  "returning",
  "switching",
  "im",
  "archived",
  "busy",
  "stale-link"
])("blocks %s without sending model input or changing the checkpoint", async (kind) => {
  const { submit, read, checkpoint } = await setup()
  desktopWork(kind === "stale-link" ? "created" : undefined)
  if (kind === "private") state.metadata = { botHostId: "local", botId: "bot" }
  if (kind === "group") state.metadata.botGroupId = "group"
  if (kind === "missing") state.work = null
  if (kind === "wrong-work") state.work!.id = "other"
  if (kind === "stopped") state.work!.dispatchStopped = true
  if (kind === "cancelled" || kind === "todo") state.work!.boardStatus = kind
  if (kind === "deleted") state.work!.deletionPending = true
  if (kind === "space") state.work!.spaceId = "space"
  if (kind === "returning") state.work!.userControl = { stopping: true }
  if (kind === "switching") state.work!.userControl = { settling: true }
  if (kind === "im") state.work!.source = { transport: "im" }
  if (kind === "archived") state.bot.archived = true
  if (kind === "busy")
    state.checkIdle.mockImplementation(() => {
      throw new Error("busy")
    })
  if (kind === "stale-link") state.metadata.cmb_thread_incarnation = "new-thread"
  const fetch = mockSummary()
  await expect(submit()).rejects.toThrow()
  await expect(submit({ botWorkId: "work" })).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
  expect((await read())?.checkpoint.id).toBe(checkpoint.id)
  expect(getLocalThreadRunLease("thread")).toBeUndefined()
})

it("does not publish the handoff after the user returns control to the Bot", async () => {
  const { submit, read, checkpoint } = await setup()
  desktopWork()
  const stage = vi.spyOn(LocalSandbox.prototype, "stageInternalArtifact")
  mockSummary(() => {
    delete state.work!.userControl
  })
  await expect(submit({ botWorkId: "work" })).rejects.toThrow("控制")
  expect(stage).not.toHaveBeenCalled()
  expect((await read())?.checkpoint.id).toBe(checkpoint.id)
  expect(getLocalThreadRunLease("thread")).toBeUndefined()
})

it.each(["cancel", "lost control", "put failed", "prune failed"])(
  "preserves earlier archives and rolls back only unpublished files on %s",
  async (kind) => {
    const { submit, cancel, read, checkpoint } = await setup()
    desktopWork()
    mockSummary()
    const dir = join(state.dir, "conversation_history")
    await mkdir(dir)
    await writeFile(join(dir, "prior.md"), "previous")
    const stage = LocalSandbox.prototype.stageInternalArtifact
    const staged = vi
      .spyOn(LocalSandbox.prototype, "stageInternalArtifact")
      .mockImplementationOnce(async function (this: LocalSandbox, path, content) {
        const discard = await stage.call(this, path, content)
        if (kind === "cancel") await cancel(request.requestId)
        if (kind === "lost control") delete state.work!.userControl
        return discard
      })
    const put = SqlJsSaver.prototype.put
    const publish = vi.spyOn(SqlJsSaver.prototype, "put")
    if (kind === "put failed") publish.mockRejectedValueOnce(new Error("put failed"))
    if (kind === "prune failed")
      publish.mockImplementationOnce(async function (this: SqlJsSaver, ...args) {
        await put.apply(this, args)
        throw new Error("prune failed")
      })
    const result = submit({ botWorkId: "work" })
    if (kind === "cancel") await expect(result).resolves.toBe("cancelled")
    else if (kind === "prune failed") await expect(result).resolves.toBe("completed")
    else await expect(result).rejects.toThrow(kind === "lost control" ? "控制" : "put failed")
    expect(staged).toHaveBeenCalledOnce()
    expect(getLocalThreadRunLease("thread")).toBeUndefined()
    expect(await readFile(join(dir, "prior.md"), "utf8")).toBe("previous")
    const latest = (await read())!.checkpoint
    if (kind === "prune failed") {
      expect(latest.id).not.toBe(checkpoint.id)
      const event = latest.channel_values._summarizationEvent as { filePath: string }
      expect(await readFile(event.filePath, "utf8")).toContain("原始回答")
    } else {
      expect(latest.id).toBe(checkpoint.id)
      expect(await readdir(dir)).toEqual(["prior.md"])
    }
  }
)
