import { readFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { ScriptTarget, transpileModule } from "typescript"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph"
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages"
import * as db from "../db"
import { SqlJsSaver } from "../checkpointer/sqljs-saver"
import { getSerializedMessageRole } from "../ipc/stream-transcript-payload"
import {
  checkpointHasInterrupt,
  getCheckpointUserMessageIndex,
  isVisibleTranscriptMessage
} from "../../shared/checkpoint-transcript"
import { getCheckpointId, getForkBoundaryMarker, readInterruptedTurnUserId } from "../../shared/checkpoint-forkability"
import {
  INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY,
  NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY
} from "../../shared/graph-transcript-boundary"
import {
  assertCurrentRunMessagesDurablyPersisted,
  clearCurrentRunMessageQueue,
  createCurrentRunMessageQueueMiddleware,
  isCurrentRunMessageQueueOwner,
  queueCurrentRunMessage,
  setCurrentRunInjectionNotifier,
  setCurrentRunMessageQueueOwner
} from "./current-run-message-queue"

const storage = vi.hoisted(() => ({ path: "" }))
vi.mock("../storage", () => ({
  getDbPath: () => storage.path,
  getMemorySessionOptInMigrationState: () => ({ migrated: true }),
  markMemorySessionOptInMigrated: vi.fn()
}))

const thread = "guided-desktop-turn"
const token = "desktop-run"
const turnId = "initial-prompt"
let directory: string

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "cmb-guide-"))
  storage.path = join(directory, "history.sqlite")
  await db.initializeDatabase()
  db.createThread(thread)
  db.upsertThreadMessages(thread, [{ id: turnId, role: "user", content: "Original", created_at: new Date() }])
  setCurrentRunMessageQueueOwner(thread, token)
})

afterEach(async () => {
  clearCurrentRunMessageQueue(thread)
  await db.closeDatabase()
  rmSync(directory, { recursive: true, force: true })
})

function guideRecord() {
  return db.getDb().exec("SELECT turn,last_guide FROM turn_file_guidance WHERE thread=?", [thread])[0]?.values
}

function installNotifier(options: { flush: () => Promise<void>; beforeUpsert?: () => void }) {
  const runtime = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8")
  const begin = runtime.indexOf("setCurrentRunInjectionNotifier(async (threadId, messages, context) => {")
  const end = runtime.indexOf("\nconst BASE_PROMPT", begin)
  const agent = readFileSync(new URL("../ipc/agent.ts", import.meta.url), "utf8")
  const flushBegin = agent.indexOf("setCurrentRunTranscriptFlushBeforeInjection((threadId, runToken) => {")
  const flushEnd = agent.indexOf("\nfunction discardPendingStreamTranscriptMessages(", flushBegin)
  expect(begin).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(begin)
  expect(flushBegin).toBeGreaterThan(0)
  expect(flushEnd).toBeGreaterThan(flushBegin)

  let flushTranscriptBeforeCurrentRunInjection: unknown
  const send = vi.fn(() => true)
  const dependencies = {
    setCurrentRunInjectionNotifier,
    setCurrentRunTranscriptFlushBeforeInjection: (flush: unknown) => {
      flushTranscriptBeforeCurrentRunInjection = flush
    },
    isCurrentRunMessageQueueOwner,
    getLocalThreadRunLease: () => ({ owner: "desktop" }),
    turnStates: new Map([[thread, { runToken: token, fileChangeTurnId: turnId }]]),
    flushPendingStreamTranscriptMessages: () => {},
    pendingStreamTranscriptKey: () => "transcript-key",
    streamTranscriptAssistantIdentities: new Map(),
    streamTranscriptBoundaries: new Map(),
    discardStreamTranscriptToolCallAccumulators: () => {},
    getThreadMessageIdentityContext: () => {
      options.beforeUpsert?.()
      return []
    },
    upsertThreadMessages: db.upsertThreadMessages,
    moveThreadMessagesAfterLastNonAssistant: db.moveThreadMessagesAfterLastNonAssistant,
    flushStrict: options.flush,
    assertCurrentRunMessagesDurablyPersisted,
    sendCurrentAgentRunStreamEvent: send,
    BrowserWindow: { getAllWindows: () => [] }
  }
  const bind = (body: string, bindings: Record<string, unknown>) => {
    const js = transpileModule(body, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText
    new Function(...Object.keys(bindings), js)(...Object.values(bindings))
  }
  // Loading the full IPC module would bring in Electron and unrelated services.
  bind(agent.slice(flushBegin, flushEnd), dependencies)
  bind(runtime.slice(begin, end), { ...dependencies, flushTranscriptBeforeCurrentRunInjection })
  return send
}

function inject(id: string, onInjected: () => void) {
  queueCurrentRunMessage(thread, { id, content: "Actual user guidance", onInjected }, token)
  const beforeModel = createCurrentRunMessageQueueMiddleware(token).beforeModel!
  const hook = typeof beforeModel === "function" ? beforeModel : beforeModel.hook
  return hook({ messages: [] } as never, { configurable: { thread_id: thread } } as never)
}

it("publishes and injects guidance before a writer acquired after transcript flush can replace the run", async () => {
  const writer = new DatabaseSync(storage.path)
  let unlock: ReturnType<typeof setTimeout> | undefined
  let replacement: ReturnType<typeof setTimeout> | undefined
  const replaced = vi.fn(() => setCurrentRunMessageQueueOwner(thread, "replacement"))
  const send = installNotifier({
    async flush() {
      await db.flushStrict()
      writer.exec("BEGIN IMMEDIATE")
      unlock = setTimeout(() => writer.exec("ROLLBACK"), 700)
      replacement = setTimeout(replaced, 150)
    }
  })
  const acknowledged = vi.fn()
  try {
    await expect(inject("guide", acknowledged)).resolves.toMatchObject({ messages: [{ id: "guide" }] })
    expect(acknowledged).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledExactlyOnceWith(thread, expect.objectContaining({
      data: expect.objectContaining({ type: "current_run_user_injected" })
    }))
    expect(replaced).not.toHaveBeenCalled()
    expect(writer.isTransaction).toBe(true)
    expect(writer.prepare("SELECT turn,last_guide FROM turn_file_guidance WHERE thread=?").get(thread))
      .toEqual({ turn: turnId, last_guide: "guide" })
    expect(db.getDb().exec("SELECT count(*) FROM turn_file_changes")[0]?.values).toEqual([[0]])
  } finally {
    clearTimeout(replacement)
    clearTimeout(unlock)
    writer.close()
  }
})

it("does not replace the current guide after the original run loses ownership", async () => {
  installNotifier({ flush: db.flushStrict })
  await inject("first", () => {})
  await inject("current", () => {})
  expect(guideRecord()).toEqual([[turnId, "current"]])
  const send = installNotifier({
    flush: db.flushStrict,
    beforeUpsert: () => setCurrentRunMessageQueueOwner(thread, "replacement")
  })
  const acknowledged = vi.fn()
  await expect(inject("stale", acknowledged)).rejects.toMatchObject({ name: "AbortError" })
  expect(acknowledged).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(guideRecord()).toEqual([[turnId, "current"]])
})

it("delivers user guidance when only the optional file-summary anchor cannot be stored", async () => {
  db.getDb().run(`CREATE TRIGGER reject_card_anchor BEFORE INSERT ON turn_file_guidance
    BEGIN SELECT RAISE(ABORT, 'anchor unavailable'); END`)
  const send = installNotifier({ flush: db.flushStrict })
  const acknowledged = vi.fn()
  await expect(inject("keep-guide", acknowledged)).resolves.toMatchObject({ messages: [{ id: "keep-guide" }] })
  expect(acknowledged).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  expect(guideRecord() ?? []).toEqual([])
})

it.each([
  { name: "first turn", expected: turnId },
  { name: "another durable user", extra: "durable", readsArchive: true },
  { name: "another graph user", extra: "graph" },
  { name: "marked turn owner", extra: "both", marked: true, expected: turnId },
  { name: "later ordinary turn", prior: "completed", readsArchive: true, expected: turnId },
  { name: "later steering", prior: "completed", extra: "both", readsArchive: true },
  { name: "later internal input", prior: "completed", extra: "graph", readsArchive: true },
  { name: "detached notification", prior: "completed", notification: true },
  { name: "unmarked prior turn", prior: "unmarked", readsArchive: true }
])(
  "recovers a pruned legacy approval's file owner only with proof ($name)",
  async (conversation) => {
    const recoveryThread = "legacy-approval"
    db.createThread(recoveryThread)
    const checkpointPath = join(directory, "legacy-checkpoints.sqlite")
    const open = () => new SqlJsSaver(checkpointPath, undefined, {
      maxRootCheckpoints: 3, maxRootForkBoundaryCheckpoints: 30
    })
    const source = readFileSync(new URL("../ipc/agent.ts", import.meta.url), "utf8")
    const begin = source.indexOf("async function recoverLegacyFileChangeTurnId(")
    const end = source.indexOf("\n/**", begin)
    const hiddenBegin = source.indexOf("function getCheckpointInitialNotificationUserMessageId(")
    const hiddenEnd = source.indexOf("\nsetCurrentRunTranscriptFlushBeforeInjection(", hiddenBegin)
    const code = transpileModule(source.slice(begin, end) + source.slice(hiddenBegin, hiddenEnd), {
      compilerOptions: { target: ScriptTarget.ES2022 }
    }).outputText
    const bindings = {
      asPlainRecord: (value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value) ? value : undefined,
      checkpointHasInterrupt,
      getCheckpointId,
      getCheckpointUserMessageIndex,
      getDb: db.getDb,
      getForkBoundaryMarker,
      getSerializedMessageRole,
      getThreadMessagesByIds: db.getThreadMessagesByIds,
      hasOrderedThreadGraphTranscriptBoundaries: db.hasOrderedThreadGraphTranscriptBoundaries,
      INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY,
      isVisibleTranscriptMessage,
      NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY,
      readInterruptedTurnUserId,
      withCheckpointer: (_thread: string, read: (saver: SqlJsSaver) => Promise<unknown>) => read(reopened)
    }
    const restore = new Function(...Object.keys(bindings), `${code}\nreturn restoreFileChangeTurnId`)(
      ...Object.values(bindings)
    )
    const priorUser = { id: "prior-user", content: "Previous request" }
    const priorReply = { id: "prior-reply", content: "Previous reply" }
    if (conversation.prior) {
      db.upsertThreadMessages(recoveryThread, [
        { ...priorUser, role: "user", created_at: new Date(1) },
        { ...priorReply, role: "assistant", created_at: new Date(2) }
      ])
    }
    const prompt = { id: turnId, content: "Original" }
    const extra = { id: "extra-user", content: "Additional input" }
    if (!conversation.notification) {
      db.upsertThreadMessages(recoveryThread, [{ ...prompt, role: "user", created_at: new Date(3) }])
    }
    if (conversation.extra === "durable" || conversation.extra === "both") {
      db.upsertThreadMessages(recoveryThread, [{ ...extra, role: "user", created_at: new Date(4) }])
    }
    const notificationId = "notification-graph-input"
    if (conversation.notification) db.reserveThreadGraphTranscriptBoundary(recoveryThread, notificationId)
    const messages = [conversation.notification
      ? new HumanMessage({
          id: notificationId,
          content: "A background task completed",
          additional_kwargs: {
            [NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY]: true,
            [INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_METADATA_KEY]: notificationId
          }
        })
      : new HumanMessage(prompt)]
    if (conversation.extra === "graph" || conversation.extra === "both") {
      messages.push(new HumanMessage(extra))
    }
    const config = { configurable: { thread_id: recoveryThread, checkpoint_ns: "" } }
    const approved = vi.fn()
    const state = Annotation.Root({
      messages: Annotation<BaseMessage[]>({
        reducer: (before, after) => [...before, ...after], default: () => []
      }),
      needsApproval: Annotation<boolean>(),
      step: Annotation<number>()
    })
    const graph = (checkpointer: SqlJsSaver) => new StateGraph(state)
      .addNode("read", () => ({ step: 1 }))
      .addNode("plan", () => ({ step: 2 }))
      .addNode("prepare", () => ({ step: 3 }))
      .addNode("approval", ({ needsApproval }) => {
        if (!needsApproval) return { messages: [new AIMessage(priorReply)], step: 4 }
        interrupt("Confirm a file write")
        approved()
        return { step: 4 }
      })
      .addEdge(START, "read")
      .addEdge("read", "plan")
      .addEdge("plan", "prepare")
      .addEdge("prepare", "approval")
      .addEdge("approval", END)
      .compile({ checkpointer })

    const saver = open()
    let priorCheckpointId: string | undefined
    try {
      await saver.captureLegacyForkCheckpointIds(recoveryThread)
      const original = graph(saver)
      if (conversation.prior) {
        await original.invoke({ messages: [new HumanMessage(priorUser)], needsApproval: false }, config)
        const prior = await saver.getTuple(config)
        if (conversation.prior === "completed" && prior) {
          priorCheckpointId = prior.checkpoint.id
          await saver.updateCheckpointMetadata(prior.config, (metadata) => ({
            ...metadata,
            cmb_fork_boundary: {
              kind: "turn_complete", source: "agent_run_complete", outcome: "completed",
              lastVisibleMessageId: priorReply.id, turnId: priorUser.id
            }
          }))
        }
      }
      await original.invoke({ messages, needsApproval: true }, config)
    } finally {
      await saver.close()
    }
    const reopened = open()
    try {
      const tuple = await reopened.getTuple(config)
      expect(tuple?.pendingWrites?.some(([, channel]) => channel === "__interrupt__")).toBe(true)
      const graphUserId = conversation.notification ? notificationId : turnId
      expect(getCheckpointUserMessageIndex(tuple?.checkpoint, graphUserId)).toBe(conversation.prior ? 2 : 0)
      if (priorCheckpointId) {
        const prior = await reopened.getTuple({ configurable: { ...config.configurable, checkpoint_id: priorCheckpointId } })
        expect(getForkBoundaryMarker(prior!)).toMatchObject({ lastVisibleMessageId: priorReply.id })
      }
      const recovered = await reopened.getForkTurnUserId(recoveryThread, tuple!.checkpoint.id)
      expect(recovered).toBeUndefined()
      const readArchive = vi.spyOn(reopened, "getPreviousForkBoundary")
      const loadCheckpoints = vi.spyOn(reopened, "list")
      const owner = await restore(recoveryThread, {}, {}, conversation.marked ? {
        ...tuple,
        metadata: {
          ...tuple?.metadata,
          cmb_fork_boundary: { kind: "turn_complete", outcome: "interrupted", turnUserMessageId: turnId }
        }
      } : tuple, recovered)
      expect(owner).toBe(conversation.expected)
      expect(loadCheckpoints).not.toHaveBeenCalled()
      expect(readArchive).toHaveBeenCalledTimes(conversation.readsArchive ? 1 : 0)
      await graph(reopened).invoke(new Command({ resume: "approve" }), config)
      expect(approved).toHaveBeenCalledOnce()
    } finally {
      await reopened.close()
    }
  }
)
