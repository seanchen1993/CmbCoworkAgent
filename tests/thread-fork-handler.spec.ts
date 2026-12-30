/**
 * Regression tests for the threads:fork handler path.
 *
 * Run:
 *   npx tsx tests/thread-fork-handler.spec.ts
 */

import assert from "assert"
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "fs/promises"
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages"
import { tmpdir } from "os"
import { join } from "path"
import type { Checkpoint, CheckpointMetadata, PendingWrite } from "@langchain/langgraph-checkpoint"
import type { Message } from "../src/main/types.ts"
import { WORKFLOW_NOTIFICATION_TURN_PROMPT } from "../src/shared/checkpoint-transcript.ts"
import {
  FORK_BOUNDARY_MARKER_VERSION,
  FORK_BOUNDARY_THREAD_METADATA_KEY,
  FORK_DURABLE_TAIL_KEY
} from "../src/shared/checkpoint-forkability.ts"
import {
  buildMessageRoleCollisionId,
  buildMessageSameRoleDuplicateId,
  MESSAGE_PROVIDER_OCCURRENCE_METADATA_KEY,
  MESSAGE_PROVIDER_SOURCE_ID_METADATA_KEY
} from "../src/shared/message-role-collision.ts"

type IpcHandler = (_event: unknown, ...args: unknown[]) => unknown

async function withTempHome(run: () => Promise<void>): Promise<void> {
  const previousHome = process.env.HOME
  const previousUserProfile = process.env.USERPROFILE
  const home = await mkdtemp(join(tmpdir(), "cmb-thread-fork-handler-"))
  process.env.HOME = home
  process.env.USERPROFILE = home
  try {
    await run()
  } finally {
    // Native SQLite keeps Windows file handles until both the runtime
    // checkpointer cache and the global DB are explicitly closed.
    try {
      const { closeRuntime } = await import("../src/main/agent/runtime.ts")
      await closeRuntime()
    } catch {
      // Preserve the test's original failure; this is best-effort harness cleanup.
    }
    try {
      const db = await import("../src/main/db/index.ts")
      await db.closeDatabase()
    } catch {
      // Preserve the test's original failure.
    }
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousUserProfile
    await rm(home, { recursive: true, force: true })
  }
}

async function closeAndDeleteThreadCheckpoint(
  threadId: string,
  deleteCheckpoint: (threadId: string) => void
): Promise<void> {
  const { closeCheckpointer } = await import("../src/main/agent/runtime.ts")
  await closeCheckpointer(threadId)
  deleteCheckpoint(threadId)
}

function makeCheckpoint(id: string, ts = "2026-07-08T01:00:00.000Z"): Checkpoint {
  return {
    v: 1,
    id,
    ts,
    channel_values: {
      messages: [
        { id: "user-1", type: "human", content: "fork source prompt" },
        {
          id: "assistant-1",
          type: "ai",
          content: "checkpoint final answer",
          tool_calls: [{ id: "tool-1", name: "inspect", args: { target: "fork" } }]
        }
      ]
    },
    channel_versions: { messages: 1 },
    versions_seen: {},
    pending_sends: []
  } as Checkpoint
}

function makeCheckpointWithVisiblePair(input: {
  id: string
  ts: string
  userId: string
  userText: string
  assistantId: string
  assistantText: string
}): Checkpoint {
  const checkpoint = makeCheckpoint(input.id, input.ts)
  ;(checkpoint.channel_values as Record<string, unknown>).messages = [
    { id: input.userId, type: "human", content: input.userText },
    { id: input.assistantId, type: "ai", content: input.assistantText }
  ]
  return checkpoint
}

function makeCheckpointWithVisibleMessages(
  id: string,
  ts: string,
  messages: Array<{ id: string; type: "human" | "ai" | "tool"; content: string }>
): Checkpoint {
  const checkpoint = makeCheckpoint(id, ts)
  ;(checkpoint.channel_values as Record<string, unknown>).messages = messages
  return checkpoint
}

function makeHiddenTailCheckpoint(id: string): Checkpoint {
  const checkpoint = makeCheckpoint(id, "2026-07-08T01:00:02.000Z")
  ;(checkpoint.channel_values as Record<string, unknown>).messages = [
    { id: "user-1", type: "human", content: "fork source prompt" },
    { id: "assistant-1", type: "ai", content: "checkpoint final answer" },
    { id: "wf-trigger", type: "human", content: WORKFLOW_NOTIFICATION_TURN_PROMPT }
  ]
  return checkpoint
}

function makeInterruptedToolTailCheckpoint(id: string): Checkpoint {
  const checkpoint = makeCheckpoint(id, "2026-07-08T01:00:02.000Z")
  ;(checkpoint.channel_values as Record<string, unknown>).messages = [
    { id: "user-1", type: "human", content: "fork source prompt" },
    {
      id: "assistant-1",
      type: "ai",
      content: "I will inspect the workspace.",
      tool_calls: [{ id: "tool-1", name: "inspect", args: { target: "fork" } }]
    },
    {
      id: "tool-result-1",
      type: "tool",
      content: "partial inspect output before user interrupted",
      tool_call_id: "tool-1",
      name: "inspect"
    }
  ]
  return checkpoint
}

function makeForkBoundaryMetadata(
  checkpointId: string,
  lastVisibleMessageId = "assistant-1"
): CheckpointMetadata {
  return {
    source: "loop",
    step: 1,
    writes: {},
    parents: {},
    cmb_fork_boundary: {
      version: 1,
      kind: "turn_complete",
      boundaryId: `turn_complete:source-thread:${checkpointId}`,
      completedAt: "2026-07-08T01:00:01.000Z",
      source: "agent_run_complete",
      lastVisibleMessageId
    }
  } as CheckpointMetadata
}

function makeInterruptedForkBoundaryMetadata(
  checkpointId: string,
  lastVisibleMessageId = "assistant-1",
  turnId?: string
): CheckpointMetadata {
  const metadata = makeForkBoundaryMetadata(checkpointId, lastVisibleMessageId) as Record<
    string,
    unknown
  >
  metadata.cmb_fork_boundary = {
    ...(metadata.cmb_fork_boundary as Record<string, unknown>),
    boundaryId: `turn_interrupted:source-thread:${checkpointId}`,
    source: "agent_run_interrupted",
    outcome: "interrupted",
    ...(turnId && { turnId })
  }
  return metadata as CheckpointMetadata
}

function makePlainMetadata(): CheckpointMetadata {
  return {
    source: "loop",
    step: 1,
    writes: {},
    parents: {}
  } as CheckpointMetadata
}

function registerTestThreadHandlers(
  registerThreadHandlers: (ipcMain: { handle: (channel: string, handler: IpcHandler) => void }) => void
): Map<string, IpcHandler> {
  const handlers = new Map<string, IpcHandler>()
  registerThreadHandlers({
    handle: (channel, handler) => {
      handlers.set(channel, handler)
    }
  })
  return handlers
}

async function testResolveMessageForkSkipsHiddenRawTailCheckpoint(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-hidden-tail-source"
  const boundaryCheckpointId = "fork-boundary-old"
  const hiddenTailCheckpointId = "fork-hidden-tail-new"

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Hidden tail source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(boundaryCheckpointId, "2026-07-08T01:00:00.000Z"),
      makeForkBoundaryMetadata(boundaryCheckpointId)
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: boundaryCheckpointId
        }
      },
      makeHiddenTailCheckpoint(hiddenTailCheckpointId),
      makeForkBoundaryMetadata(hiddenTailCheckpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "assistant-1"
    })
    assert.equal(
      resolved?.checkpointId,
      boundaryCheckpointId,
      "message resolver should skip newer checkpoints with hidden raw tail messages"
    )

    await assert.rejects(
      () =>
        forkThread({
          sourceThreadId,
          checkpointId: hiddenTailCheckpointId,
          messageId: "assistant-1"
        }),
      /该消息不是稳定完成边界/,
      "explicit message fork should reject checkpoints with hidden raw tails"
    )
  } finally {
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testResolveMessageForkReturnsNewestStableCheckpoint(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-newest-match-source"
  const olderCheckpointId = "fork-boundary-older"
  const newerCheckpointId = "fork-boundary-newer"

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Newest match source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(olderCheckpointId, "2026-07-08T01:00:00.000Z"),
      makeForkBoundaryMetadata(olderCheckpointId)
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: olderCheckpointId
        }
      },
      makeCheckpoint(newerCheckpointId, "2026-07-08T01:00:03.000Z"),
      makeForkBoundaryMetadata(newerCheckpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "assistant-1"
    })
    assert.equal(
      resolved?.checkpointId,
      newerCheckpointId,
      "message resolver should return the newest stable checkpoint from SqlJsSaver.list()"
    )
  } finally {
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testResolveAndForkRoleCollisionAssistantBoundary(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-role-collision-source"
  const checkpointId = "fork-role-collision-cp"
  const sharedId = "fork-shared-provider-id"
  const assistantRenderId = buildMessageRoleCollisionId(sharedId, "assistant")
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Role collision fork source",
      agentMode: "normal"
    })

    const checkpoint = makeCheckpoint(checkpointId)
    ;(checkpoint.channel_values as Record<string, unknown>).messages = [
      {
        id: sharedId,
        type: "human",
        content: "hidden coordinator state",
        additional_kwargs: { cmb_internal_coordinator_notification: true }
      },
      { id: sharedId, type: "human", content: "collision question" },
      { id: sharedId, type: "ai", content: "collision answer" }
    ]
    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      checkpoint,
      makeForkBoundaryMetadata(checkpointId, sharedId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: assistantRenderId,
      message: {
        id: assistantRenderId,
        role: "assistant",
        content: "collision answer"
      }
    })
    assert.equal(resolved?.checkpointId, checkpointId)
    assert.equal(
      resolved?.resolvedMessageId,
      assistantRenderId,
      "message resolver should retain the render id needed to select the exact duplicate occurrence"
    )

    const forked = await forkThread({
      sourceThreadId,
      checkpointId: resolved!.checkpointId,
      messageId: resolved!.resolvedMessageId,
      title: "Fork from role collision assistant"
    })
    targetThreadId = forked.thread.thread_id
    const targetMessages = db.getThreadMessages(targetThreadId)
    assert.deepEqual(
      targetMessages.map((message) => [message.role, message.content]),
      [
        ["user", "collision question"],
        ["assistant", "collision answer"]
      ],
      "forking the synthetic assistant id must not truncate at the earlier user with the same raw id"
    )
    assert.equal(new Set(targetMessages.map((message) => message.id)).size, 2)
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testResolveAndForkSameRoleDuplicateAssistantBoundary(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-same-role-duplicate-source"
  const checkpointId = "fork-same-role-duplicate-cp"
  const sharedId = "fork-same-role-provider-id"
  const duplicateRenderId = buildMessageSameRoleDuplicateId(sharedId, "assistant")
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Same-role duplicate fork source",
      agentMode: "normal"
    })

    const checkpoint = makeCheckpoint(checkpointId)
    ;(checkpoint.channel_values as Record<string, unknown>).messages = [
      { id: sharedId, type: "ai", content: "first assistant chunk" },
      { id: sharedId, type: "ai", content: "second assistant chunk" }
    ]
    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      checkpoint,
      makeForkBoundaryMetadata(checkpointId, sharedId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: duplicateRenderId,
      message: {
        id: duplicateRenderId,
        role: "assistant",
        content: "second assistant chunk"
      }
    })
    assert.equal(resolved?.checkpointId, checkpointId)
    assert.equal(resolved?.resolvedMessageId, duplicateRenderId)

    const forked = await forkThread({
      sourceThreadId,
      checkpointId: resolved!.checkpointId,
      messageId: resolved!.resolvedMessageId,
      title: "Fork from same-role duplicate assistant"
    })
    targetThreadId = forked.thread.thread_id
    const targetMessages = db.getThreadMessages(targetThreadId)
    assert.deepEqual(
      targetMessages.map((message) => [message.id, message.content]),
      [
        [sharedId, "first assistant chunk"],
        [duplicateRenderId, "second assistant chunk"]
      ],
      "forking a same-role duplicate boundary must preserve both durable rows"
    )
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testResolveMessageForkMapsLiveSnapshotToCheckpointMessageId(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-live-id-snapshot-source"
  const checkpointId = "fork-live-id-snapshot-cp"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Live id snapshot source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(checkpointId),
      makeForkBoundaryMetadata(checkpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "live-assistant-id",
      message: {
        id: "live-assistant-id",
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tool-1", name: "inspect", args: { target: "fork" } }]
      }
    })
    assert.equal(
      resolved?.checkpointId,
      checkpointId,
      "message resolver should use the snapshot when the live UI id differs from checkpoint id"
    )
    assert.equal(
      resolved?.resolvedMessageId,
      "assistant-1",
      "message resolver should return the checkpoint message id for the final fork call"
    )

    const forked = await forkThread({
      sourceThreadId,
      checkpointId: resolved!.checkpointId,
      messageId: resolved!.resolvedMessageId,
      title: "Fork from resolved live id"
    })
    targetThreadId = forked.thread.thread_id
    assert.equal(forked.sourceCheckpointId, checkpointId)
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testResolveMessageForkMatchesSparseToolAssistantSnapshot(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { registerThreadHandlers, resolveForkCheckpointForMessage } = await import(
    "../src/main/ipc/threads.ts"
  )

  const sourceThreadId = "fork-sparse-tool-assistant-source"
  const checkpointId = "fork-sparse-tool-assistant-cp"

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Sparse tool assistant source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(checkpointId),
      makeForkBoundaryMetadata(checkpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const listForkableCheckpoints = handlers.get("threads:list-forkable-checkpoints")
    assert(listForkableCheckpoints, "listForkableCheckpoints handler should be registered")
    const listed = (await listForkableCheckpoints(null, sourceThreadId)) as Array<{
      checkpointId: string
    }>
    assert.deepEqual(
      listed.map((checkpoint) => checkpoint.checkpointId),
      [checkpointId],
      "right-click checkpoint list should include the sparse tool assistant checkpoint"
    )

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "live-sparse-tool-assistant",
      message: {
        id: "live-sparse-tool-assistant",
        role: "assistant",
        content: ""
      }
    })
    assert.equal(
      resolved?.checkpointId,
      checkpointId,
      "message resolver should align sparse live assistant snapshots with listed tool checkpoints"
    )
    assert.equal(resolved?.resolvedMessageId, "assistant-1")
  } finally {
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testResolveMessageForkUsesCheckpointModeForInterruptedToolTail(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { closeCheckpointer } = await import("../src/main/agent/runtime.ts")
  const { forkThread, registerThreadHandlers, resolveForkCheckpointForMessage } = await import(
    "../src/main/ipc/threads.ts"
  )

  const sourceThreadId = "fork-interrupted-tool-tail-source"
  const checkpointId = "fork-interrupted-tool-tail-cp"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Interrupted tool tail source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeInterruptedToolTailCheckpoint(checkpointId),
      makeInterruptedForkBoundaryMetadata(checkpointId, "tool-result-1")
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const listForkableCheckpoints = handlers.get("threads:list-forkable-checkpoints")
    assert(listForkableCheckpoints, "listForkableCheckpoints handler should be registered")
    const listed = (await listForkableCheckpoints(null, sourceThreadId)) as Array<{
      checkpointId: string
      messageForkMode?: string
    }>
    assert.deepEqual(
      listed.map((checkpoint) => checkpoint.checkpointId),
      [checkpointId],
      "right-click checkpoint list should include the interrupted tool-tail checkpoint"
    )
    assert.equal(
      listed[0].messageForkMode,
      "checkpoint",
      "right-click checkpoint list should mark interrupted tool-tail fork as whole-checkpoint mode"
    )

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "assistant-1",
      message: {
        id: "assistant-1",
        role: "assistant",
        content: "I will inspect the workspace.",
        tool_calls: [{ id: "tool-1", name: "inspect", args: { target: "fork" } }]
      }
    })
    assert.equal(
      resolved?.checkpointId,
      checkpointId,
      "message resolver should find the interrupted checkpoint for an assistant tool cluster"
    )
    assert.equal(
      resolved?.messageForkMode,
      "checkpoint",
      "interrupted assistant tool clusters should fork the whole checkpoint instead of truncating"
    )
    assert.equal(
      resolved?.resolvedMessageId,
      undefined,
      "checkpoint-mode message fork should not pass a truncate message id"
    )

    const sparseLiveResolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "live-tool-only-assistant",
      message: {
        id: "live-tool-only-assistant",
        role: "assistant",
        content: ""
      }
    })
    assert.equal(
      sparseLiveResolved?.checkpointId,
      checkpointId,
      "message resolver should align sparse tool-only live assistant snapshots with the interrupted checkpoint"
    )
    assert.equal(sparseLiveResolved?.messageForkMode, "checkpoint")

    const forked = await forkThread({
      sourceThreadId,
      checkpointId: resolved!.checkpointId,
      title: "Fork interrupted tool cluster"
    })
    targetThreadId = forked.thread.thread_id

    const targetMessages = db.getThreadMessages(targetThreadId)
    assert.deepEqual(
      targetMessages.map((message) => message.id),
      ["user-1", "assistant-1", "tool-result-1"],
      "checkpoint-mode interrupted fork should preserve the assistant tool cluster"
    )
  } finally {
    if (targetThreadId) {
      await closeCheckpointer(targetThreadId)
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    await closeCheckpointer(sourceThreadId)
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testResolveAndForkLegacyMessageBeforeFirstMarker(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-legacy-before-marker-source"
  const legacyCheckpointId = "fork-legacy-before-marker-old"
  const markedCheckpointId = "fork-legacy-before-marker-marked"
  const currentUnmarkedCheckpointId = "fork-legacy-before-marker-current"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Legacy before marker source",
      agentMode: "normal",
      [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpointWithVisiblePair({
        id: legacyCheckpointId,
        ts: "2026-07-08T01:00:00.000Z",
        userId: "user-legacy",
        userText: "legacy prompt",
        assistantId: "assistant-legacy",
        assistantText: "legacy answer"
      }),
      makePlainMetadata()
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: legacyCheckpointId
        }
      },
      makeCheckpointWithVisiblePair({
        id: markedCheckpointId,
        ts: "2026-07-08T01:00:02.000Z",
        userId: "user-marked",
        userText: "marked prompt",
        assistantId: "assistant-marked",
        assistantText: "marked answer"
      }),
      makeForkBoundaryMetadata(markedCheckpointId, "assistant-marked")
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: markedCheckpointId
        }
      },
      makeCheckpointWithVisiblePair({
        id: currentUnmarkedCheckpointId,
        ts: "2026-07-08T01:00:03.000Z",
        userId: "user-current",
        userText: "current prompt",
        assistantId: "assistant-current",
        assistantText: "current answer"
      }),
      makePlainMetadata()
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const legacyResolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "assistant-legacy"
    })
    assert.equal(
      legacyResolved?.checkpointId,
      legacyCheckpointId,
      "message resolver should allow legacy checkpoints older than the first marker"
    )
    assert.equal(legacyResolved?.boundarySource, "legacy_historical_idle_fallback")

    const currentResolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "assistant-current"
    })
    assert.equal(
      currentResolved,
      null,
      "message resolver should still reject unmarked checkpoints newer than a marker"
    )

    const forked = await forkThread({
      sourceThreadId,
      checkpointId: legacyCheckpointId,
      messageId: "assistant-legacy",
      title: "Fork legacy history"
    })
    targetThreadId = forked.thread.thread_id
    assert.equal(forked.sourceCheckpointId, legacyCheckpointId)
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testUnmarkedCheckpointBetweenMarkersIsNotForkable(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, registerThreadHandlers, resolveForkCheckpointForMessage } = await import(
    "../src/main/ipc/threads.ts"
  )

  const sourceThreadId = "fork-unmarked-between-markers-source"
  const olderMarkedCheckpointId = "fork-between-markers-old"
  const unmarkedCheckpointId = "fork-between-markers-unmarked"
  const newerMarkedCheckpointId = "fork-between-markers-new"

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Unmarked between markers source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 4
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpointWithVisiblePair({
        id: olderMarkedCheckpointId,
        ts: "2026-07-08T01:00:00.000Z",
        userId: "user-old-marker",
        userText: "old marked prompt",
        assistantId: "assistant-old-marker",
        assistantText: "old marked answer"
      }),
      makeForkBoundaryMetadata(olderMarkedCheckpointId, "assistant-old-marker")
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: olderMarkedCheckpointId
        }
      },
      makeCheckpointWithVisiblePair({
        id: unmarkedCheckpointId,
        ts: "2026-07-08T01:00:01.000Z",
        userId: "user-unmarked",
        userText: "unmarked prompt",
        assistantId: "assistant-unmarked",
        assistantText: "unmarked answer"
      }),
      makePlainMetadata()
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: unmarkedCheckpointId
        }
      },
      makeCheckpointWithVisiblePair({
        id: newerMarkedCheckpointId,
        ts: "2026-07-08T01:00:02.000Z",
        userId: "user-new-marker",
        userText: "new marked prompt",
        assistantId: "assistant-new-marker",
        assistantText: "new marked answer"
      }),
      makeForkBoundaryMetadata(newerMarkedCheckpointId, "assistant-new-marker")
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const listForkableCheckpoints = handlers.get("threads:list-forkable-checkpoints")
    assert(listForkableCheckpoints, "listForkableCheckpoints handler should be registered")
    const listed = (await listForkableCheckpoints(null, sourceThreadId)) as Array<{
      checkpointId: string
    }>
    assert.deepEqual(
      listed.map((checkpoint) => checkpoint.checkpointId),
      [newerMarkedCheckpointId, olderMarkedCheckpointId],
      "right-click checkpoint list should not expose unmarked checkpoints between markers"
    )

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "assistant-unmarked",
      message: {
        id: "assistant-unmarked",
        role: "assistant",
        content: "unmarked answer"
      }
    })
    assert.equal(
      resolved,
      null,
      "message resolver should not expose unmarked checkpoints between markers"
    )

    await assert.rejects(
      () =>
        forkThread({
          sourceThreadId,
          checkpointId: unmarkedCheckpointId,
          messageId: "assistant-unmarked",
          title: "Unmarked between markers fork"
        }),
      /稳定完成边界/,
      "direct fork should reject unmarked checkpoints between stable markers"
    )
  } finally {
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkWaitsForQueuedRendererThreadMutations(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, registerThreadHandlers } = await import("../src/main/ipc/threads.ts")
  const { withThreadRunMutationLock } = await import("../src/main/ipc/thread-run-mutation-lock.ts")

  const sourceThreadId = "fork-waits-renderer-mut-source"
  const checkpointId = "fork-waits-renderer-mut-cp"
  let targetThreadId: string | undefined
  let releaseLock: (() => void) | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Queued mutation source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(checkpointId),
      makeForkBoundaryMetadata(checkpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const appendMessages = handlers.get("threads:appendMessages")
    const mergeThreadValues = handlers.get("threads:mergeThreadValues")
    assert(appendMessages, "appendMessages handler should be registered")
    assert(mergeThreadValues, "mergeThreadValues handler should be registered")

    let lockAcquired!: () => void
    const lockAcquiredPromise = new Promise<void>((resolve) => {
      lockAcquired = resolve
    })
    const releaseLockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const lockHolder = withThreadRunMutationLock(sourceThreadId, async () => {
      lockAcquired()
      await releaseLockPromise
    })
    await lockAcquiredPromise

    const appendPromise = appendMessages(null, {
      threadId: sourceThreadId,
      messages: [
        {
          id: "assistant-1",
          role: "assistant",
          content: "late renderer transcript",
          goal_id: "goal-after-done",
          created_at: new Date("2026-07-08T01:00:04.000Z")
        } as Message
      ]
    }) as Promise<{ count: number }>
    const mergePromise = mergeThreadValues(null, {
      threadId: sourceThreadId,
      patch: {
        messageTimes: {
          "assistant-1": { created_at: "2026-07-08T01:00:04.000Z" }
        },
        messageTimeOrder: ["assistant-1"]
      }
    }) as Promise<unknown>
    const forkPromise = forkThread({ sourceThreadId, title: "Queued mutation fork" })

    releaseLock?.()
    await lockHolder
    assert.equal((await appendPromise).count, 1, "queued append should run before fork")
    await mergePromise
    const forked = await forkPromise
    targetThreadId = forked.thread.thread_id

    const targetMessages = db.getThreadMessages(targetThreadId)
    const targetAssistant = targetMessages.find((message) => message.id === "assistant-1")
    assert.equal(
      targetAssistant?.goal_id,
      "goal-after-done",
      "fork should see queued renderer message metadata before copying messages"
    )

    const targetValues = JSON.parse(db.getThread(targetThreadId)?.thread_values ?? "{}") as {
      messageTimes?: Record<string, unknown>
      messageTimeOrder?: Array<{ id?: string }>
    }
    assert.equal(
      targetValues.messageTimes,
      undefined,
      "fork should not copy deprecated lifetime message-time maps"
    )
    assert.equal(
      targetValues.messageTimeOrder,
      undefined,
      "durable message rows replace the legacy message-time order"
    )
    assert.equal(
      targetAssistant?.created_at.toISOString(),
      "2026-07-08T01:00:04.000Z",
      "fork should preserve queued renderer row-level message timing"
    )
  } finally {
    releaseLock?.()
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testQueuedRendererPersistenceRejectsSameIdReplacement(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { registerThreadHandlers } = await import("../src/main/ipc/threads.ts")
  const { withThreadRunMutationLock } = await import(
    "../src/main/ipc/thread-run-mutation-lock.ts"
  )

  const threadId = "queued-renderer-persistence-incarnation"
  const originalNow = Date.now
  let releaseLock!: () => void
  Date.now = () => 777_777
  await db.initializeDatabase()
  try {
    db.createThread(threadId, { workspacePath: "C:/same", agentMode: "normal" })
    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const appendMessages = handlers.get("threads:appendMessages")
    const persistSubagentTranscripts = handlers.get("threads:persistSubagentTranscripts")
    const replaceMessageId = handlers.get("threads:replaceMessageId")
    const updateThread = handlers.get("threads:update")
    const mergeThreadValues = handlers.get("threads:mergeThreadValues")
    const listForkable = handlers.get("threads:list-forkable-checkpoints")
    const resolveFork = handlers.get("threads:resolve-fork-checkpoint-for-message")
    const fork = handlers.get("threads:fork")
    const bootstrap = handlers.get("threads:bootstrap-legacy-checkpoint-transcript")
    assert(appendMessages, "appendMessages handler should be registered")
    assert(
      persistSubagentTranscripts,
      "persistSubagentTranscripts handler should be registered"
    )
    assert(replaceMessageId, "replaceMessageId handler should be registered")
    assert(updateThread, "update handler should be registered")
    assert(mergeThreadValues, "mergeThreadValues handler should be registered")
    assert(listForkable, "listForkable handler should be registered")
    assert(resolveFork, "resolveFork handler should be registered")
    assert(fork, "fork handler should be registered")
    assert(bootstrap, "bootstrap handler should be registered")

    let lockAcquired!: () => void
    const lockAcquiredPromise = new Promise<void>((resolve) => {
      lockAcquired = resolve
    })
    const releaseLockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const lockHolder = withThreadRunMutationLock(threadId, async () => {
      lockAcquired()
      await releaseLockPromise
    })
    await lockAcquiredPromise

    const appendPromise = appendMessages(null, {
      threadId,
      messages: [
        {
          id: "stale-main-row",
          role: "assistant",
          content: "must not reach replacement",
          created_at: new Date("2026-07-08T01:00:04.000Z")
        } as Message
      ]
    }) as Promise<{ count: number }>
    const persistPromise = persistSubagentTranscripts(null, {
      threadId,
      transcripts: {
        worker: [
          {
            id: "stale-subagent-row",
            role: "assistant",
            content: "must not reach replacement"
          }
        ]
      }
    }) as Promise<Record<string, unknown>>
    const persistRejected = assert.rejects(
      persistPromise,
      /Thread changed while the request was queued/
    )
    const replaceRejected = assert.rejects(
      replaceMessageId(null, {
        threadId,
        fromId: "replacement-message",
        toId: "stale-renamed-message"
      }) as Promise<unknown>,
      /Thread changed while the request was queued/
    )
    const updateRejected = assert.rejects(
      updateThread(null, {
        threadId,
        updates: { title: "stale-title" }
      }) as Promise<unknown>,
      /Thread changed while the request was queued/
    )
    const mergeRejected = assert.rejects(
      mergeThreadValues(null, {
        threadId,
        patch: { staleValue: true }
      }) as Promise<unknown>,
      /Thread changed while the request was queued/
    )
    const listRejected = assert.rejects(
      listForkable(null, threadId) as Promise<unknown>,
      /Thread changed while the request was queued/
    )
    const resolveRejected = assert.rejects(
      resolveFork(null, {
        threadId,
        messageId: "replacement-message",
        message: { id: "replacement-message", role: "assistant", content: "replacement" }
      }) as Promise<unknown>,
      /Thread changed while the request was queued/
    )
    const forkRejected = assert.rejects(
      fork(null, { sourceThreadId: threadId, title: "stale fork" }) as Promise<unknown>,
      /Thread changed while the request was queued/
    )
    let bootstrapSettled = false
    const queuedBootstrap = Promise.resolve(bootstrap({ sender: { id: 129 } }, threadId)).then(
      (result) => {
        bootstrapSettled = true
        return result
      }
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(bootstrapSettled, false, "Legacy migration waits on the original thread lease")

    // Both handlers captured the original row before queuing on the mutation lock.
    // Recreate with the same id, timestamp and metadata before either can commit.
    db.deleteThread(threadId)
    db.createThread(threadId, { workspacePath: "C:/same", agentMode: "normal" })
    db.updateThread(threadId, {
      title: "replacement-title",
      thread_values: JSON.stringify({ replacementValue: true })
    })
    db.upsertThreadMessages(threadId, [
      {
        id: "replacement-message",
        role: "assistant",
        content: "replacement",
        created_at: new Date("2026-07-08T01:00:05.000Z")
      } as Message
    ])
    releaseLock()
    await lockHolder

    assert.equal((await appendPromise).count, 0)
    assert.equal(await queuedBootstrap, null, "An old bootstrap cannot hydrate a same-ID replacement")
    await Promise.all([
      persistRejected,
      replaceRejected,
      updateRejected,
      mergeRejected,
      listRejected,
      resolveRejected,
      forkRejected
    ])
    assert.deepEqual(
      db.getThreadMessages(threadId).map((message) => message.id),
      ["replacement-message"]
    )
    const replacement = db.getThread(threadId)
    assert.equal(replacement?.title, "replacement-title")
    assert.deepEqual(JSON.parse(replacement?.thread_values ?? "{}"), {
      replacementValue: true
    })
    assert.equal(
      db.getThreadSubagentManifestPage(threadId, "worker", undefined, 100).total,
      0,
      "queued persistence from the deleted row must not contaminate its replacement"
    )
  } finally {
    releaseLock?.()
    Date.now = originalNow
    db.deleteThread(threadId)
    await db.closeDatabase()
  }
}

async function testForkThreadCopiesCheckpointThreadRowAndTranscript(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-source-thread"
  const checkpointId = "fork-checkpoint-1"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Source thread",
      model: "test-model",
      memoryEnabled: true,
      conciseModeEnabled: true,
      outputStyle: "learning",
      agentMode: "normal"
    })
    db.updateThread(sourceThreadId, {
      thread_values: JSON.stringify({
        messageTimes: {
          "user-1": { created_at: "2026-07-08T01:00:00.000Z" },
          "assistant-1": { created_at: "2026-07-08T01:00:01.000Z" },
          hidden: { created_at: "2026-07-08T01:00:02.000Z" }
        },
        messageTimeOrder: ["user-1", "assistant-1", "hidden"]
      })
    })
    db.upsertThreadMessages(sourceThreadId, [
      {
        id: "assistant-1",
        role: "assistant",
        content: "checkpoint",
        goal_id: "goal-1",
        active_window_id: "window-1",
        created_at: new Date("2026-07-08T01:00:01.000Z")
      } as Message
    ])

    const sourceCheckpoint = makeCheckpoint(checkpointId)
    ;(sourceCheckpoint.channel_values as Record<string, unknown>)._summarizationSessionId =
      "session_source"
    ;(sourceCheckpoint.channel_values as Record<string, unknown>)._cmbSummarizationOwner =
      "source-owner"
    ;(sourceCheckpoint.channel_values as Record<string, unknown>)._summarizationEvent = {
      cutoffIndex: 1,
      filePath: "/source-thread/conversation_history/session_source.md",
      summaryMessage: {
        type: "human",
        content:
          "The full conversation history has been saved to /source-thread/conversation_history/session_source.md"
      }
    }
    ;(sourceCheckpoint.channel_versions as Record<string, number>)._summarizationSessionId = 1
    ;(sourceCheckpoint.channel_versions as Record<string, number>)._cmbSummarizationOwner = 1
    ;(sourceCheckpoint.channel_versions as Record<string, number>)._summarizationEvent = 1

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      sourceCheckpoint,
      makeForkBoundaryMetadata(checkpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const sourceBeforeForkVerifier = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    const sourceBeforeFork = await sourceBeforeForkVerifier.getTuple({
      configurable: { thread_id: sourceThreadId, checkpoint_ns: "" }
    })
    await sourceBeforeForkVerifier.close()
    assert.equal(
      (sourceBeforeFork?.checkpoint.channel_values as Record<string, unknown>)
        ._summarizationSessionId,
      "session_source",
      "test source checkpoint must contain the summarization state being sanitized"
    )

    const forked = await forkThread({ sourceThreadId, title: "Forked thread" })
    targetThreadId = forked.thread.thread_id

    assert.notEqual(targetThreadId, sourceThreadId, "fork should create a distinct target thread")
    assert.equal(forked.sourceThreadId, sourceThreadId, "response should identify the source")
    assert.equal(forked.sourceCheckpointId, checkpointId, "response should identify checkpoint")
    assert.equal(forked.sourceCheckpointNs, "", "fork should stay in the root checkpoint namespace")
    assert.equal(
      forked.thread.metadata?.conciseModeEnabled,
      true,
      "fork should preserve an explicitly enabled concise mode"
    )
    assert.equal(
      forked.thread.metadata?.outputStyle,
      "learning",
      "fork should preserve a valid explicit output style"
    )

    const targetRow = db.getThread(targetThreadId)
    assert(targetRow, "target thread row should exist")
    assert.equal(
      forked.thread.updated_at.toISOString(),
      new Date(targetRow!.updated_at).toISOString(),
      "response thread should match the final target row timestamp"
    )

    const targetSaver = new SqlJsSaver(getThreadCheckpointPath(targetThreadId))
    const targetTuple = await targetSaver.getTuple({
      configurable: { thread_id: targetThreadId, checkpoint_ns: "" }
    })
    await targetSaver.close()
    assert.equal(targetTuple?.checkpoint.id, checkpointId, "target checkpoint should be persisted")
    const targetChannelValues = targetTuple?.checkpoint.channel_values as
      | Record<string, unknown>
      | undefined
    assert.equal(
      targetChannelValues?._summarizationEvent,
      undefined,
      "fork must not retain a summary event that references the source thread history"
    )
    assert.equal(
      targetChannelValues?._summarizationSessionId,
      undefined,
      "fork must create its own summarization session"
    )
    assert.equal(
      targetChannelValues?._cmbSummarizationOwner,
      undefined,
      "fork must not retain source-private summarization ownership"
    )
    assert.equal(
      Array.isArray(targetChannelValues?.messages),
      true,
      "fork must retain the raw messages needed for independent recompaction"
    )

    const sourceVerifier = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    const sourceTuple = await sourceVerifier.getTuple({
      configurable: { thread_id: sourceThreadId, checkpoint_ns: "" }
    })
    await sourceVerifier.close()
    assert.equal(
      (sourceTuple?.checkpoint.channel_values as Record<string, unknown>)._summarizationSessionId,
      "session_source",
      "fork sanitization must not mutate the source checkpoint"
    )

    const targetMessages = db.getThreadMessages(targetThreadId)
    assert.deepEqual(
      targetMessages.map((message) => message.id),
      ["user-1", "assistant-1"],
      "fork should copy the visible transcript up to the checkpoint boundary"
    )
    assert.equal(
      targetMessages[1].content,
      "checkpoint final answer",
      "checkpoint content should remain authoritative over stale DB transcript"
    )
    assert.equal(targetMessages[1].goal_id, "goal-1", "DB-only transcript metadata should survive")
    assert.equal(
      targetMessages[1].active_window_id,
      "window-1",
      "active window transcript metadata should survive"
    )
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkInheritsCheckpointSummaries(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { getConversationHistoryDirectory } =
    await import("../src/main/agent/context-history-path.ts")
  const { buildSummaryMessage, createCmbSummarizationMiddleware, SummarizationEventSchema } =
    await import("../src/main/agent/context-summarization-middleware.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")
  const sourceThreadId = "fork-summarized-source"
  const oldId = "fork-summarized-old"
  const latestId = "fork-summarized-latest"
  const workspacePath = await mkdtemp(join(tmpdir(), "cmb-fork-summary-workspace-"))
  const targetThreadIds: string[] = []
  await db.initializeDatabase()

  const loadState = async (threadId: string, checkpointId?: string) => {
    const saver = new SqlJsSaver(getThreadCheckpointPath(threadId))
    try {
      const tuple = await saver.getTuple({
        configurable: { thread_id: threadId, checkpoint_ns: "", checkpoint_id: checkpointId }
      })
      assert(tuple)
      return tuple.checkpoint.channel_values
    } finally {
      await saver.close()
    }
  }

  try {
    db.createThread(sourceThreadId, {
      title: "Summarized source",
      workspacePath,
      agentMode: "normal"
    })
    const sourceHistory = await getConversationHistoryDirectory(workspacePath, sourceThreadId)
    const sourceArchive = join(sourceHistory, "session_source.md")
    await mkdir(sourceHistory, { recursive: true })
    await writeFile(sourceArchive, "SOURCE_ARCHIVE_FUTURE_CONTENT")
    const oldMessages: BaseMessage[] = [
      new HumanMessage({ id: "user-1", content: "INITIAL_ANCHOR" }),
      new AIMessage({ id: "assistant-1", content: "ORIGINAL_RAW_PREFIX " + "x".repeat(12_000) }),
      new HumanMessage({ id: "user-2", content: "SECOND_TURN_EVIDENCE" }),
      new AIMessage({
        id: "assistant-2",
        content: "second answer",
        usage_metadata: { input_tokens: 200_000, output_tokens: 10, total_tokens: 200_010 }
      })
    ]
    const latestMessages = [
      ...oldMessages,
      new HumanMessage({ id: "user-3", content: "LATEST_TAIL" }),
      new AIMessage({ id: "assistant-3", content: "latest answer" })
    ]
    const saver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    try {
      for (const [index, id, messages, summary] of [
        [1, oldId, oldMessages, "OLDER_HANDOFF"],
        [2, latestId, latestMessages, "LATEST_HANDOFF"]
      ] as const) {
        const checkpoint = makeCheckpoint(id, "2026-07-08T01:00:0" + index + ".000Z")
        checkpoint.channel_values = {
          messages,
          _summarizationEvent: {
            cutoffIndex: index * 2,
            summaryMessage: buildSummaryMessage(summary, sourceArchive, "INITIAL_ANCHOR"),
            filePath: sourceArchive
          },
          _summarizationSessionId: "session_source"
        }
        await saver.put(
          {
            configurable: {
              thread_id: sourceThreadId,
              checkpoint_ns: "",
              ...(index === 2 && { checkpoint_id: oldId })
            }
          },
          checkpoint,
          makeForkBoundaryMetadata(id, "assistant-" + (index + 1))
        )
      }
      await saver.flushStrict()
    } finally {
      await saver.close()
    }

    const savedList = SqlJsSaver.prototype.list
    SqlJsSaver.prototype.list = () => {
      throw new Error("A missing explicit ID must not hydrate retained checkpoints")
    }
    try {
      await assert.rejects(
        () => forkThread({ sourceThreadId, checkpointId: "pruned-checkpoint" }),
        /没有可 fork 的 checkpoint/
      )
    } finally {
      SqlJsSaver.prototype.list = savedList
    }
    const fork = await forkThread({ sourceThreadId })
    const target = fork.thread.thread_id
    targetThreadIds.push(target)
    const state = await loadState(target)
    const event = SummarizationEventSchema.parse(state._summarizationEvent)
    assert.equal(event.cutoffIndex, 4)
    assert.equal(event.usageStartIndex, latestMessages.length)
    assert.notEqual(state._summarizationSessionId, "session_source")
    assert.equal(state._cmbSummarizationOwner, undefined)
    assert.equal((state.messages as BaseMessage[]).length, latestMessages.length)
    assert.match(String(event.summaryMessage.content), /INITIAL_ANCHOR[\s\S]*LATEST_HANDOFF/)
    assert(event.filePath)
    const targetHistory = await getConversationHistoryDirectory(workspacePath, target)
    assert.deepEqual(await readdir(targetHistory), [state._summarizationSessionId + ".md"])
    const archived = await readFile(event.filePath, "utf8")
    assert.match(archived, /ORIGINAL_RAW_PREFIX[\s\S]*SECOND_TURN_EVIDENCE/)
    assert.doesNotMatch(archived, /LATEST_TAIL|SOURCE_ARCHIVE_FUTURE_CONTENT/)
    assert(!String(event.summaryMessage.content).includes(sourceArchive))
    const original = SummarizationEventSchema.parse(
      (await loadState(sourceThreadId))._summarizationEvent
    )
    assert.equal(original.filePath, sourceArchive)
    assert.equal(await readFile(sourceArchive, "utf8"), "SOURCE_ARCHIVE_FUTURE_CONTENT")

    const retained = SummarizationEventSchema.parse(
      (await loadState(target, oldId))._summarizationEvent
    )
    assert.equal(retained.filePath, null)
    assert.match(String(retained.summaryMessage.content), /OLDER_HANDOFF/)
    assert.doesNotMatch(String(retained.summaryMessage.content), /LATEST_HANDOFF/)

    // A request cancelled before the first graph write is only a durable row.
    db.upsertThreadMessages(sourceThreadId, [
      {
        id: "cancelled-original-user",
        role: "user",
        content: "INITIAL_ANCHOR",
        created_at: new Date("2026-07-08T00:59:00.000Z")
      },
      ...latestMessages.map((message, index): Message => ({
        id: index === 0 ? buildMessageRoleCollisionId(message.id!, "user") : message.id!,
        ...(index === 0 && { provider_source_id: message.id!, provider_occurrence: 1 }),
        role: index % 2 === 0 ? "user" : "assistant",
        content: String(message.content),
        created_at: new Date(Date.parse("2026-07-08T01:00:00.000Z") + index)
      }))
    ])
    const forkAfterCancellation = await forkThread({ sourceThreadId })
    targetThreadIds.push(forkAfterCancellation.thread.thread_id)
    assert(SummarizationEventSchema.safeParse(
      (await loadState(forkAfterCancellation.thread.thread_id))._summarizationEvent
    ).success)

    // A durable exchange preceding the surviving checkpoint instead indicates
    // that a legacy repair removed a prefix, even when the request text repeats.
    db.upsertThreadMessages(sourceThreadId, [{
      id: "lost-original-assistant",
      role: "assistant",
      content: "first answer before the retained raw prefix",
      created_at: new Date("2026-07-08T00:59:01.000Z")
    }])
    db.getDb().run(
      `UPDATE thread_messages SET ordinal = 1 WHERE thread_id = ? AND message_id = ?`,
      [sourceThreadId, "lost-original-assistant"]
    )
    const repairedFork = await forkThread({ sourceThreadId })
    targetThreadIds.push(repairedFork.thread.thread_id)
    const repairedState = await loadState(repairedFork.thread.thread_id)
    assert.equal(repairedState._summarizationEvent, undefined)
    assert.equal((repairedState.messages as BaseMessage[]).length, latestMessages.length)

    await rm(sourceArchive)
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)

    const nestedFork = await forkThread({ sourceThreadId: target, checkpointId: oldId })
    targetThreadIds.push(nestedFork.thread.thread_id)
    const nestedState = await loadState(nestedFork.thread.thread_id)
    const nested = SummarizationEventSchema.parse(nestedState._summarizationEvent)
    assert(nested.filePath)
    const nestedArchive = await readFile(nested.filePath, "utf8")
    assert.match(nestedArchive, /ORIGINAL_RAW_PREFIX/)
    assert.doesNotMatch(
      nestedArchive,
      /SECOND_TURN_EVIDENCE|LATEST_TAIL|SOURCE_ARCHIVE_FUTURE_CONTENT/
    )

    let summaryCalls = 0
    const middleware = createCmbSummarizationMiddleware({
      model: {
        invoke: async () => {
          summaryCalls += 1
          return new AIMessage("Fresh continuation handoff")
        }
      } as never,
      backend: { write: async (filePath: string) => ({ path: filePath }) } as never,
      trigger: { type: "tokens", value: 1_000 },
      keep: { type: "messages", value: 1 }
    }) as unknown as {
      wrapModelCall: (
        request: { messages: BaseMessage[]; state: Record<string, unknown>; tools: [] },
        handler: (request: { messages: BaseMessage[] }) => Promise<AIMessage>
      ) => Promise<unknown>
    }
    const followup = new HumanMessage("continue in fork")
    const restored = nestedState.messages as BaseMessage[]
    await middleware.wrapModelCall(
      { messages: [...restored, followup], tools: [], state: nestedState },
      async (request) => {
        assert.match(String(request.messages[0].content), /OLDER_HANDOFF/)
        assert.deepEqual(
          request.messages.slice(1).map((message) => message.content),
          ["SECOND_TURN_EVIDENCE", "second answer", "continue in fork"]
        )
        return new AIMessage("handled")
      }
    )
    assert.equal(summaryCalls, 0, "copied provider usage must not cause recompaction")
    const freshReply = new AIMessage({
      content: "new response",
      usage_metadata: { input_tokens: 2_000, output_tokens: 1, total_tokens: 2_001 }
    })
    await middleware.wrapModelCall(
      { messages: [...restored, followup, freshReply, followup], tools: [], state: nestedState },
      async () => new AIMessage("handled")
    )
    assert.equal(summaryCalls, 1, "provider usage from the fork must still drive compaction")

    // The sidebar forks the latest checkpoint without an explicit checkpoint id.
    const { compactIdleThread } = await import("../src/main/agent/manual-compaction.ts")
    const { withCheckpointer } = await import("../src/main/agent/runtime.ts")
    const { LocalSandbox } = await import("../src/main/agent/local-sandbox.ts")
    const { FakeListChatModel } = await import("@langchain/core/utils/testing")
    const result = await withCheckpointer(target, saver =>
      compactIdleThread(saver, target, "", new AbortController().signal, async () => ({
        model: new FakeListChatModel({ responses: ["MANUAL_HANDOFF"] }),
        historyPathPrefix: targetHistory,
        backend: new LocalSandbox({ rootDir: workspacePath, internalArtifactRoots: [targetHistory] })
      }))
    )
    assert.equal(result, "completed")
    const compactedFork = await forkThread({ sourceThreadId: target })
    targetThreadIds.push(compactedFork.thread.thread_id)
    assert.notEqual(compactedFork.sourceCheckpointId, latestId)
    const compacted = await loadState(compactedFork.thread.thread_id)
    const handoff = SummarizationEventSchema.parse(compacted._summarizationEvent)
    assert.equal(handoff.cutoffIndex, latestMessages.length)
    assert.match(String(handoff.summaryMessage.content), /MANUAL_HANDOFF/)
    assert(handoff.filePath)
    assert.match(await readFile(handoff.filePath, "utf8"), /LATEST_TAIL/)
  } finally {
    for (const target of [sourceThreadId, ...targetThreadIds]) {
      if (db.getThread(target)) db.deleteThread(target)
      await closeAndDeleteThreadCheckpoint(target, deleteThreadCheckpoint)
    }
    await db.closeDatabase()
    await rm(workspacePath, { recursive: true, force: true })
  }
}

async function testForkCopiesOnlyReferencedLargeToolResults(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { closeCheckpointer } = await import("../src/main/agent/runtime.ts")
  const { getProjectThreadDataDirectory } =
    await import("../src/main/agent/context-history-path.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-large-result-source"
  const checkpointId = "fork-large-result-checkpoint"
  const workspace = await mkdtemp(join(tmpdir(), "cmb-fork-large-result-workspace-"))
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      workspacePath: workspace,
      title: "Large result source",
      [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
    })

    const historicalCheckpointId = "fork-large-result-historical-checkpoint"
    const historicalCheckpoint = makeCheckpoint(
      historicalCheckpointId,
      "2026-07-08T01:00:00.000Z"
    )
    ;(historicalCheckpoint.channel_values as Record<string, unknown>).messages = [
      { id: "user-old", type: "human", content: "inspect the older large result" },
      {
        id: "assistant-old-tool-call",
        type: "ai",
        content: "I will inspect the older result.",
        tool_calls: [{ id: "call-old", name: "inspect", args: { target: "older" } }]
      },
      {
        id: "tool-result-old",
        type: "tool",
        tool_call_id: "call-old",
        name: "inspect",
        content:
          "Tool result too large, the result of this tool call call-old was saved in the filesystem at this path: /large_tool_results/call-old\nRead it in chunks."
      },
      { id: "assistant-old-final", type: "ai", content: "The older inspection is complete." }
    ]

    const checkpoint = makeCheckpoint(checkpointId, "2026-07-08T01:00:02.000Z")
    ;(checkpoint.channel_values as Record<string, unknown>).messages = [
      { id: "user-1", type: "human", content: "inspect the large result" },
      {
        id: "assistant-tool-call",
        type: "ai",
        content: "I will inspect it.",
        tool_calls: [{ id: "call-fork", name: "inspect", args: { target: "large" } }]
      },
      {
        id: "tool-result",
        type: "tool",
        tool_call_id: "call-fork",
        name: "inspect",
        content:
          "Tool result too large, the result of this tool call call-fork was saved in the filesystem at this path: /large_tool_results/call-fork\nRead it in chunks."
      },
      { id: "assistant-final", type: "ai", content: "The inspection is complete." }
    ]

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      historicalCheckpoint,
      makeForkBoundaryMetadata(historicalCheckpointId, "assistant-old-final")
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: historicalCheckpointId
        }
      },
      checkpoint,
      makeForkBoundaryMetadata(checkpointId, "assistant-final")
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const sourceVerifier = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    const sourceTuple = await sourceVerifier.getTuple({
      configurable: { thread_id: sourceThreadId, checkpoint_ns: "" }
    })
    await sourceVerifier.close()
    assert.equal(sourceTuple?.checkpoint.id, checkpointId)
    assert.equal(
      ((sourceTuple?.checkpoint.channel_values as { messages?: unknown[] }).messages ?? []).length,
      4,
      "native checkpoint reopen must hydrate the external tool-result transcript"
    )

    const sourceDataDirectory = await getProjectThreadDataDirectory(workspace, sourceThreadId)
    const sourceLargeResultsDirectory = join(sourceDataDirectory, "large_tool_results")
    const sourceLegacyLargeResultsDirectory = join(
      workspace,
      ".cmbdevclaw",
      "large_tool_results"
    )
    await mkdir(sourceLargeResultsDirectory, { recursive: true })
    await mkdir(sourceLegacyLargeResultsDirectory, { recursive: true })
    await writeFile(join(sourceLargeResultsDirectory, "call-fork"), "complete fork evidence")
    await writeFile(
      join(sourceLegacyLargeResultsDirectory, "call-old"),
      "historical legacy fork evidence"
    )
    await writeFile(join(sourceLargeResultsDirectory, "not-referenced"), "must not be copied")

    const forked = await forkThread({ sourceThreadId, title: "Large result fork" })
    targetThreadId = forked.thread.thread_id
    const targetDataDirectory = await getProjectThreadDataDirectory(workspace, targetThreadId)
    const copiedResultPath = join(targetDataDirectory, "large_tool_results", "call-fork")
    const copiedHistoricalResultPath = join(targetDataDirectory, "large_tool_results", "call-old")
    const unreferencedResultPath = join(targetDataDirectory, "large_tool_results", "not-referenced")

    assert.equal(
      await readFile(copiedResultPath, "utf8"),
      "complete fork evidence",
      "fork must copy the complete result referenced by its checkpoint"
    )
    assert.equal(
      await readFile(copiedHistoricalResultPath, "utf8"),
      "historical legacy fork evidence",
      "fork must copy legacy results referenced only by an older retained checkpoint"
    )
    await assert.rejects(
      access(unreferencedResultPath),
      "fork must not copy large results outside the retained checkpoint history"
    )

    await rm(sourceDataDirectory, { recursive: true, force: true })
    await rm(sourceLegacyLargeResultsDirectory, { recursive: true, force: true })
    assert.equal(
      await readFile(copiedResultPath, "utf8"),
      "complete fork evidence",
      "forked large results must remain readable after the source data is removed"
    )
    assert.equal(
      await readFile(copiedHistoricalResultPath, "utf8"),
      "historical legacy fork evidence",
      "historical legacy fork results must remain readable after the source data is removed"
    )
  } finally {
    if (targetThreadId) {
      await closeCheckpointer(targetThreadId)
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    await closeCheckpointer(sourceThreadId)
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await rm(workspace, { recursive: true, force: true })
    await db.closeDatabase()
  }
}

async function testForkThreadCopiesHistoricalForkableCheckpoints(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { closeCheckpointer } = await import("../src/main/agent/runtime.ts")
  const { forkThread, registerThreadHandlers, resolveForkCheckpointForMessage } = await import(
    "../src/main/ipc/threads.ts"
  )

  const sourceThreadId = "fork-history-source"
  const olderCheckpointId = "fork-history-old"
  const unstableMiddleCheckpointId = "fork-history-unstable-middle"
  const newerCheckpointId = "fork-history-new"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "History source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 4
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpointWithVisiblePair({
        id: olderCheckpointId,
        ts: "2026-07-08T01:00:00.000Z",
        userId: "user-old",
        userText: "old prompt",
        assistantId: "assistant-old",
        assistantText: "old answer"
      }),
      makeForkBoundaryMetadata(olderCheckpointId, "assistant-old")
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: olderCheckpointId
        }
      },
      makeCheckpointWithVisibleMessages(
        unstableMiddleCheckpointId,
        "2026-07-08T01:00:01.000Z",
        [
          { id: "user-old", type: "human", content: "old prompt" },
          { id: "assistant-old", type: "ai", content: "old answer" },
          { id: "user-middle", type: "human", content: "middle prompt" },
          { id: "assistant-middle", type: "ai", content: "middle answer" }
        ]
      ),
      makePlainMetadata()
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: unstableMiddleCheckpointId
        }
      },
      makeCheckpointWithVisibleMessages(newerCheckpointId, "2026-07-08T01:00:02.000Z", [
        { id: "user-old", type: "human", content: "old prompt" },
        { id: "assistant-old", type: "ai", content: "old answer" },
        { id: "user-middle", type: "human", content: "middle prompt" },
        { id: "assistant-middle", type: "ai", content: "middle answer" },
        { id: "user-new", type: "human", content: "new prompt" },
        { id: "assistant-new", type: "ai", content: "new answer" }
      ]),
      makeForkBoundaryMetadata(newerCheckpointId, "assistant-new")
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const forked = await forkThread({ sourceThreadId, title: "History fork" })
    targetThreadId = forked.thread.thread_id

    const targetSaver = new SqlJsSaver(getThreadCheckpointPath(targetThreadId))
    const targetCheckpoints: Array<{ id: string; parentId?: string }> = []
    for await (const tuple of targetSaver.list({
      configurable: { thread_id: targetThreadId, checkpoint_ns: "" }
    })) {
      targetCheckpoints.push({
        id: tuple.checkpoint.id,
        parentId: tuple.parentConfig?.configurable?.checkpoint_id
      })
    }
    await targetSaver.close()
    assert.deepEqual(
      targetCheckpoints.map((checkpoint) => checkpoint.id),
      [newerCheckpointId, olderCheckpointId],
      "fork target should retain only stable historical root checkpoints up to the selected checkpoint"
    )
    const targetCheckpointIds = new Set(targetCheckpoints.map((checkpoint) => checkpoint.id))
    assert.equal(
      targetCheckpoints.every(
        (checkpoint) => !checkpoint.parentId || targetCheckpointIds.has(checkpoint.parentId)
      ),
      true,
      "copied checkpoint history must not contain dangling parent references"
    )

    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const listForkableCheckpoints = handlers.get("threads:list-forkable-checkpoints")
    assert(listForkableCheckpoints, "listForkableCheckpoints handler should be registered")
    const listed = (await listForkableCheckpoints(null, targetThreadId)) as Array<{
      checkpointId: string
    }>
    assert.deepEqual(
      listed.map((checkpoint) => checkpoint.checkpointId),
      [newerCheckpointId, olderCheckpointId],
      "forked thread right-click checkpoint list should keep previous checkpoints"
    )

    const resolvedOld = await resolveForkCheckpointForMessage({
      threadId: targetThreadId,
      messageId: "assistant-old",
      message: {
        id: "assistant-old",
        role: "assistant",
        content: "old answer"
      }
    })
    assert.equal(
      resolvedOld?.checkpointId,
      olderCheckpointId,
      "message fork in a forked thread should resolve historical assistant checkpoints"
    )

    const resolvedUnstableMiddle = await resolveForkCheckpointForMessage({
      threadId: targetThreadId,
      messageId: "assistant-middle",
      message: {
        id: "assistant-middle",
        role: "assistant",
        content: "middle answer"
      }
    })
    assert.equal(
      resolvedUnstableMiddle,
      null,
      "message fork in a forked thread should not resurrect copied unstable checkpoints"
    )
  } finally {
    if (targetThreadId) {
      await closeCheckpointer(targetThreadId)
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    await closeCheckpointer(sourceThreadId)
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkedBranchesRemainIndependentWhenForkedAgain(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { closeCheckpointer } = await import("../src/main/agent/runtime.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-branch-source"
  const rootCheckpointId = "fork-branch-root"
  const sourceCheckpointId = "fork-branch-source-latest"
  const branchCheckpointId = "fork-branch-child-latest"
  let branchThreadId: string | undefined
  let sourceForkThreadId: string | undefined
  let branchForkThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Fork branch source",
      agentMode: "normal"
    })
    db.upsertThreadMessages(sourceThreadId, [
      {
        id: "user-root",
        role: "user",
        content: "root prompt",
        created_at: new Date("2026-07-08T01:00:00.000Z")
      },
      {
        id: "assistant-root",
        role: "assistant",
        content: "root answer",
        created_at: new Date("2026-07-08T01:00:01.000Z")
      }
    ])

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpointWithVisibleMessages(rootCheckpointId, "2026-07-08T01:00:01.000Z", [
        { id: "user-root", type: "human", content: "root prompt" },
        { id: "assistant-root", type: "ai", content: "root answer" }
      ]),
      makeForkBoundaryMetadata(rootCheckpointId, "assistant-root")
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const branch = await forkThread({ sourceThreadId, title: "Fork branch child" })
    branchThreadId = branch.thread.thread_id

    db.upsertThreadMessages(sourceThreadId, [
      {
        id: "user-source-only",
        role: "user",
        content: "source branch prompt",
        created_at: new Date("2026-07-08T01:01:00.000Z")
      },
      {
        id: "assistant-source-only",
        role: "assistant",
        content: "source branch answer",
        created_at: new Date("2026-07-08T01:01:01.000Z")
      }
    ])
    const continuedSourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await continuedSourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: rootCheckpointId
        }
      },
      makeCheckpointWithVisibleMessages(sourceCheckpointId, "2026-07-08T01:01:01.000Z", [
        { id: "user-root", type: "human", content: "root prompt" },
        { id: "assistant-root", type: "ai", content: "root answer" },
        { id: "user-source-only", type: "human", content: "source branch prompt" },
        { id: "assistant-source-only", type: "ai", content: "source branch answer" }
      ]),
      makeForkBoundaryMetadata(sourceCheckpointId, "assistant-source-only")
    )
    await continuedSourceSaver.flushStrict()
    await continuedSourceSaver.close()

    db.upsertThreadMessages(branchThreadId, [
      {
        id: "user-child-only",
        role: "user",
        content: "child branch prompt",
        created_at: new Date("2026-07-08T01:02:00.000Z")
      },
      {
        id: "assistant-child-only",
        role: "assistant",
        content: "child branch answer",
        created_at: new Date("2026-07-08T01:02:01.000Z")
      }
    ])
    const branchSaver = new SqlJsSaver(getThreadCheckpointPath(branchThreadId))
    await branchSaver.put(
      {
        configurable: {
          thread_id: branchThreadId,
          checkpoint_ns: "",
          checkpoint_id: rootCheckpointId
        }
      },
      makeCheckpointWithVisibleMessages(branchCheckpointId, "2026-07-08T01:02:01.000Z", [
        { id: "user-root", type: "human", content: "root prompt" },
        { id: "assistant-root", type: "ai", content: "root answer" },
        { id: "user-child-only", type: "human", content: "child branch prompt" },
        { id: "assistant-child-only", type: "ai", content: "child branch answer" }
      ]),
      makeForkBoundaryMetadata(branchCheckpointId, "assistant-child-only")
    )
    await branchSaver.flushStrict()
    await branchSaver.close()

    const sourceFork = await forkThread({ sourceThreadId, title: "Fork source branch again" })
    sourceForkThreadId = sourceFork.thread.thread_id
    const branchFork = await forkThread({
      sourceThreadId: branchThreadId,
      title: "Fork child branch again"
    })
    branchForkThreadId = branchFork.thread.thread_id

    assert.equal(
      sourceFork.thread.metadata?.forkedFromThreadId,
      sourceThreadId,
      "source branch fork metadata must point to the source branch"
    )
    assert.equal(
      branchFork.thread.metadata?.forkedFromThreadId,
      branchThreadId,
      "child branch fork metadata must point to the child branch"
    )
    assert.deepEqual(
      db.getThreadMessages(sourceForkThreadId).map((message) => message.id),
      ["user-root", "assistant-root", "user-source-only", "assistant-source-only"],
      "forking the source branch must not include child branch messages"
    )
    assert.deepEqual(
      db.getThreadMessages(branchForkThreadId).map((message) => message.id),
      ["user-root", "assistant-root", "user-child-only", "assistant-child-only"],
      "forking the child branch must not include source branch messages"
    )
  } finally {
    for (const threadId of [branchForkThreadId, sourceForkThreadId, branchThreadId, sourceThreadId]) {
      if (!threadId) continue
      await closeCheckpointer(threadId)
      db.deleteThread(threadId)
      await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    }
    await db.closeDatabase()
  }
}

async function testInterruptedDurableTailForkIsConsistentAndComplete(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { getDurableRuntimeTail, captureInterruptedForkReply, preserveForkDurableTail } =
    await import("../src/main/ipc/thread-runtime-tail.ts")
  const { forkThread, registerThreadHandlers, resolveForkCheckpointForMessage } = await import(
    "../src/main/ipc/threads.ts"
  )

  const sourceThreadId = "fork-durable-tail-source"
  const checkpointId = "fork-durable-tail-cp"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Durable tail source",
      agentMode: "normal",
      [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
    })
    db.upsertThreadMessages(sourceThreadId, [
      {
        id: "user-1",
        role: "user",
        content: "fork source prompt",
        created_at: new Date("2026-07-08T01:00:00.000Z")
      },
      {
        id: "assistant-tail",
        provider_source_id: "reused-tail-provider",
        provider_occurrence: 2,
        role: "assistant",
        content: "I will inspect the durable tail.",
        tool_calls: [{ id: "tail-tool-1", name: "inspect", args: { target: "tail" } }],
        created_at: new Date("2026-07-08T01:00:01.000Z")
      }
    ])

    const checkpoint = makeCheckpointWithVisibleMessages(
      checkpointId,
      "2026-07-08T01:00:00.000Z",
      [{ id: "user-1", type: "human", content: "fork source prompt" }]
    )
    checkpoint.channel_values._summarizationEvent = {
      cutoffIndex: 3,
      filePath: null,
      summaryMessage: new HumanMessage({
        content: "A corrupted summary that claims to include the durable tail",
        additional_kwargs: { lc_source: "summarization" }
      })
    }
    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    const config = { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } }
    await sourceSaver.put(
      config,
      checkpoint,
      makePlainMetadata()
    )
    const stoppedTuple = await sourceSaver.getTuple(config)
    assert(stoppedTuple)
    assert.equal(captureInterruptedForkReply(sourceThreadId, stoppedTuple, "unrelated-turn"), undefined)
    assert.equal(captureInterruptedForkReply(sourceThreadId, stoppedTuple, "user-1"), undefined)
    db.upsertThreadMessages(sourceThreadId, [{
      id: "tool-tail", role: "tool", content: "partial output persisted before interruption",
      tool_call_id: "tail-tool-1", name: "inspect",
      created_at: new Date("2026-07-08T01:00:02.000Z")
    }])
    const stoppedReply = captureInterruptedForkReply(sourceThreadId, stoppedTuple, "user-1")
    assert(stoppedReply)
    assert.equal(stoppedReply.replyId, "tool-tail")
    await sourceSaver.updateCheckpointMetadata(stoppedTuple.config, () => ({
      ...makeInterruptedForkBoundaryMetadata(checkpointId, stoppedReply.replyId, "user-1"),
      [FORK_DURABLE_TAIL_KEY]: stoppedReply.durableTail
    }))
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    db.upsertThreadMessages(sourceThreadId, [
      {
        id: "unproven-output", role: "assistant", content: "unrelated delayed output",
        created_at: new Date("2026-07-08T01:00:03.000Z")
      },
      {
        id: "next-user", role: "user", content: "cancelled following turn",
        created_at: new Date("2026-07-08T01:00:04.000Z")
      }
    ])
    assert.equal(await resolveForkCheckpointForMessage({
      threadId: sourceThreadId, messageId: "unproven-output"
    }), null)
    await assert.rejects(forkThread({ sourceThreadId }), /未写入 checkpoint 的新一轮消息/)

    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const listForkableCheckpoints = handlers.get("threads:list-forkable-checkpoints")
    assert(listForkableCheckpoints, "listForkableCheckpoints handler should be registered")
    const listed = (await listForkableCheckpoints(null, sourceThreadId)) as Array<{
      checkpointId: string
      messageCount: number
      messageForkMode?: string
    }>
    assert.deepEqual(
      listed.map((entry) => entry.checkpointId),
      [checkpointId],
      "right-click fork should expose the materialized interrupted checkpoint"
    )
    assert.equal(listed[0]?.messageCount, 3, "right-click summary should include the durable tail")
    assert.equal(listed[0]?.messageForkMode, "checkpoint")

    const resolved = await resolveForkCheckpointForMessage({
      threadId: sourceThreadId,
      messageId: "assistant-tail",
      message: {
        id: "assistant-tail",
        role: "assistant",
        content: "I will inspect the durable tail.",
        tool_calls: [{ id: "tail-tool-1", name: "inspect", args: { target: "tail" } }]
      }
    })
    assert.equal(
      resolved?.checkpointId,
      checkpointId,
      "message fork and right-click fork should resolve the same checkpoint"
    )
    assert.equal(resolved?.messageForkMode, "checkpoint")

    const forked = await forkThread({
      sourceThreadId,
      checkpointId,
      title: "Fork complete interrupted tail"
    })
    targetThreadId = forked.thread.thread_id
    assert.deepEqual(
      db.getThreadMessages(targetThreadId).map((message) => message.id),
      ["user-1", "assistant-tail", "tool-tail"],
      "right-click checkpoint fork must not drop durable tail messages"
    )

    const targetSaver = new SqlJsSaver(getThreadCheckpointPath(targetThreadId))
    const targetTuple = await targetSaver.getTuple({
      configurable: { thread_id: targetThreadId, checkpoint_ns: "" }
    })
    await targetSaver.close()
    const targetMessages = (
      targetTuple?.checkpoint.channel_values as
        | {
            messages?: Array<{
              id?: string
              additional_kwargs?: Record<string, unknown>
            }>
          }
        | undefined
    )?.messages
    assert.deepEqual(
      targetMessages?.map((message) => message.id),
      ["user-1", "assistant-tail", "tool-tail"],
      "fork runtime checkpoint must contain the complete transcript"
    )
    assert.equal(
      targetTuple?.checkpoint.channel_values._summarizationEvent,
      undefined,
      "replaying the tail must not legitimize a cutoff outside the persisted checkpoint"
    )
    const targetAssistantTail = targetMessages?.find(
      (message) => message.id === "assistant-tail"
    )
    assert.equal(
      targetAssistantTail?.additional_kwargs?.[MESSAGE_PROVIDER_SOURCE_ID_METADATA_KEY],
      "reused-tail-provider",
      "fork runtime checkpoint must preserve durable-tail provider source identity"
    )
    assert.equal(
      targetAssistantTail?.additional_kwargs?.[MESSAGE_PROVIDER_OCCURRENCE_METADATA_KEY],
      2,
      "fork runtime checkpoint must preserve durable-tail provider occurrence"
    )
    const targetRuntimeTail = await getDurableRuntimeTail(targetThreadId)
    assert.equal(
      targetRuntimeTail.persistedMessages.length,
      0,
      "materialized fork messages must not be replayed a second time as runtime tail"
    )
    const targetListed = (await listForkableCheckpoints(null, targetThreadId)) as Array<{
      checkpointId: string
      messageCount: number
    }>
    assert.deepEqual(
      targetListed.map((entry) => [entry.checkpointId, entry.messageCount]),
      [[checkpointId, 3]],
      "a forked thread should preserve the materialized boundary for subsequent forks"
    )

    const nextSetup = await getDurableRuntimeTail(sourceThreadId)
    assert(nextSetup.checkpointTuple?.metadata)
    assert(nextSetup.persistedMessages.some(({ id }) => id === "unproven-output"))
    const { [FORK_DURABLE_TAIL_KEY]: exact, ...beforeStopProof } =
      nextSetup.checkpointTuple.metadata as Record<string, unknown>
    const staleSetup = {
      ...nextSetup,
      checkpointTuple: { ...nextSetup.checkpointTuple, metadata: beforeStopProof as CheckpointMetadata }
    }
    const writer = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, { maxRootCheckpoints: 3 })
    try {
      const allowFork = { activeRun: false, pendingApproval: false }
      await preserveForkDurableTail(writer, nextSetup, allowFork, () => true)
      await preserveForkDurableTail(writer, staleSetup, allowFork, () => true)
      const original = await writer.getTuple(stoppedTuple.config)
      assert.deepEqual((original?.metadata as Record<string, unknown>)[FORK_DURABLE_TAIL_KEY], exact)
      const input = makeCheckpointWithVisibleMessages("next-input", "2026-07-08T01:01:00.000Z", [
        { id: "user-1", type: "human", content: "fork source prompt" }
      ])
      input.channel_values.__start__ = { messages: [
        { id: "new-turn", type: "human", content: "start another turn" }
      ] }
      await writer.put(stoppedTuple.config, input, { ...makePlainMetadata(), source: "input" })
      assert.equal(await resolveForkCheckpointForMessage({
        threadId: sourceThreadId, messageId: "unproven-output"
      }), null)
    } finally {
      await writer.close()
    }
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testUnsafeLatestDurableTailDoesNotHideHistoricalForks(
  unsafeTail: "tool" | "count" | "bytes",
  legacy: boolean | "completed" | "captured" | "resumed" = false
): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, registerThreadHandlers } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-unsafe-tail-source"
  const olderCheckpointId = "fork-unsafe-tail-old"
  const graphInputCheckpointId = "fork-unsafe-tail-graph-input"
  const inProgressCheckpointId = "fork-unsafe-tail-in-progress"
  const latestCheckpointId = "fork-unsafe-tail-latest"
  const targetThreadIds: string[] = []

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Unsafe durable tail source",
      agentMode: "normal",
      ...(legacy && { [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION })
    })
    const tailRows: Message[] =
      unsafeTail === "tool"
        ? [
            {
              id: "unsafe-tool-tail",
              role: "tool",
              content: "tool result without tool_call_id",
              created_at: new Date("2026-07-08T01:01:02.000Z")
            }
          ]
        : Array.from({ length: unsafeTail === "count" ? 1_001 : 28 }, (_, index) => ({
            id: "unsafe-tail-" + index,
            role: "assistant",
            content: unsafeTail === "bytes" ? "界".repeat(110_000) : "partial output",
            created_at: new Date(Date.parse("2026-07-08T01:01:02.000Z") + index)
          }))
    db.upsertThreadMessages(sourceThreadId, [
      {
        id: "user-old",
        role: "user",
        content: "old prompt",
        created_at: new Date("2026-07-08T01:00:00.000Z")
      },
      {
        id: "assistant-old",
        role: "assistant",
        content: "old answer",
        created_at: new Date("2026-07-08T01:00:01.000Z")
      },
      {
        id: "user-new",
        role: "user",
        content: "new prompt",
        created_at: new Date("2026-07-08T01:01:00.000Z")
      },
      {
        id: "assistant-new",
        role: "assistant",
        content: "new answer",
        created_at: new Date("2026-07-08T01:01:01.000Z")
      },
      ...tailRows
    ])

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 4
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpointWithVisiblePair({
        id: olderCheckpointId,
        ts: "2026-07-08T01:00:00.000Z",
        userId: "user-old",
        userText: "old prompt",
        assistantId: "assistant-old",
        assistantText: "old answer"
      }),
      legacy ? makePlainMetadata() : makeForkBoundaryMetadata(olderCheckpointId, "assistant-old")
    )
    if (legacy === "captured") await sourceSaver.captureLegacyForkCheckpointIds(sourceThreadId)
    const prefix: Array<{ id: string; type: "human" | "ai"; content: string }> = [
      { id: "user-old", type: "human", content: "old prompt" },
      { id: "assistant-old", type: "ai", content: "old answer" },
      { id: "user-new", type: "human", content: "new prompt" }
    ]
    if (legacy === "resumed") {
      const graphInput = makeCheckpointWithVisibleMessages(
        graphInputCheckpointId, "2026-07-08T01:01:00.100Z", prefix.slice(0, -1)
      )
      graphInput.channel_values.__start__ = { messages: [prefix.at(-1)] }
      await sourceSaver.put(
        { configurable: { thread_id: sourceThreadId, checkpoint_ns: "", checkpoint_id: olderCheckpointId } },
        graphInput,
        { ...makePlainMetadata(), source: "input" }
      )
    }
    if (legacy === true || legacy === "resumed") {
      prefix.push({ id: "assistant-in-progress", type: "ai", content: "partial answer" })
      await sourceSaver.put(
        {
          configurable: {
            thread_id: sourceThreadId,
            checkpoint_ns: "",
            checkpoint_id: legacy === "resumed" ? graphInputCheckpointId : olderCheckpointId
          }
        },
        makeCheckpointWithVisibleMessages(
          inProgressCheckpointId, "2026-07-08T01:01:00.500Z", prefix.slice()
        ),
        makePlainMetadata()
      )
      prefix.push({ id: "user-steer", type: "human", content: "continue the same new turn" })
    }
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id:
            legacy === true || legacy === "resumed" ? inProgressCheckpointId : olderCheckpointId
        }
      },
      makeCheckpointWithVisibleMessages(latestCheckpointId, "2026-07-08T01:01:01.000Z", [
        ...prefix,
        { id: "assistant-new", type: "ai", content: "new answer" }
      ]),
      legacy === "completed"
        ? makeForkBoundaryMetadata(latestCheckpointId, "assistant-new")
        : legacy === "captured"
          ? makePlainMetadata()
          : makeInterruptedForkBoundaryMetadata(
              latestCheckpointId,
              "assistant-new",
              legacy === "resumed" ? `resume:${sourceThreadId}:1760000000000` : "user-new"
            )
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const listForkableCheckpoints = handlers.get("threads:list-forkable-checkpoints")
    assert(listForkableCheckpoints, "listForkableCheckpoints handler should be registered")
    const listed = (await listForkableCheckpoints(null, sourceThreadId)) as Array<{
      checkpointId: string
    }>
    assert.deepEqual(
      listed.map((entry) => entry.checkpointId),
      [olderCheckpointId],
      "an unsafe latest tail should not hide older stable checkpoints"
    )
    const resolveMessage = handlers.get("threads:resolve-fork-checkpoint-for-message")
    assert(resolveMessage)
    const resolved = (await resolveMessage(null, {
      threadId: sourceThreadId,
      messageId: "assistant-old"
    })) as { checkpointId: string } | null
    assert.equal(resolved?.checkpointId, olderCheckpointId)
    if (legacy === true || legacy === "resumed") {
      assert.equal(await resolveMessage(null, {
        threadId: sourceThreadId,
        messageId: "assistant-in-progress"
      }), null)
      await assert.rejects(
        () => forkThread({ sourceThreadId, checkpointId: inProgressCheckpointId }),
        /完整消息边界/
      )
    }
    const latestError =
      unsafeTail === "tool" ? /无法安全恢复/ : unsafeTail === "count" ? /消息过多/ : /数据过大/
    await assert.rejects(
      () =>
        forkThread({
          sourceThreadId,
          checkpointId: latestCheckpointId,
          title: "Unsafe latest should reject"
        }),
      latestError,
      "direct API calls must not silently fork an unsafe latest durable tail"
    )
    await assert.rejects(() => forkThread({ sourceThreadId }), latestError)

    const forkedOlder = await forkThread({
      sourceThreadId,
      checkpointId: olderCheckpointId,
      title: "Fork older despite unsafe latest"
    })
    const targetThreadId = forkedOlder.thread.thread_id
    targetThreadIds.push(targetThreadId)
    assert.deepEqual(
      db.getThreadMessages(targetThreadId).map((message) => message.id),
      ["user-old", "assistant-old"],
      "forking a listed historical checkpoint must not be blocked by an unsafe latest tail"
    )
    if (legacy === "resumed") {
      db.getDb().run("DELETE FROM thread_messages WHERE thread_id = ? AND message_id = ?", [
        sourceThreadId, "unsafe-tool-tail"
      ])
      const forkedLatest = await forkThread({ sourceThreadId, checkpointId: latestCheckpointId })
      const child = forkedLatest.thread.thread_id
      targetThreadIds.push(child)
      const listedChild = await listForkableCheckpoints(null, child) as Array<{ checkpointId: string }>
      assert.deepEqual(listedChild.map((point) => point.checkpointId), [latestCheckpointId, olderCheckpointId])
      const nestedSelection = await resolveMessage(null, {
        threadId: child, messageId: "assistant-old"
      }) as { checkpointId: string } | null
      assert.equal(nestedSelection?.checkpointId, olderCheckpointId)
      const nested = await forkThread({
        sourceThreadId: child,
        checkpointId: olderCheckpointId,
        messageId: "assistant-old"
      })
      targetThreadIds.push(nested.thread.thread_id)
      assert.deepEqual(db.getThreadMessages(nested.thread.thread_id).map((row) => row.id), [
        "user-old", "assistant-old"
      ])
    }
  } finally {
    for (const targetThreadId of targetThreadIds.reverse()) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testEarlyStopKeepsThePreviousLatestForkBoundary(
  legacy = false,
  withDurableReply = false
): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { createNewGoal, SqlGoalStore } = await import("../src/main/agent/goals/goal-store.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, registerThreadHandlers } = await import("../src/main/ipc/threads.ts")
  const { getDurableRuntimeTail, materializeSavedForkTails, preserveForkDurableTail } =
    await import("../src/main/ipc/thread-runtime-tail.ts")
  const sourceThreadId = "fork-early-stop-source"
  const checkpointId = "previously-forkable"
  const user = { id: "previous-user", role: "user", content: "prior request" } as const
  const assistant = { id: "previous-answer", role: "assistant", content: "prior answer" } as const
  const sparseLegacyTranscript = legacy && withDurableReply
  const targets: string[] = []
  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, { agentMode: "normal" })
    const priorCheckpoint = makeCheckpointWithVisiblePair({
      id: checkpointId, ts: "2026-07-08T01:00:01.000Z",
      userId: user.id, userText: user.content,
      assistantId: assistant.id, assistantText: assistant.content
    })
    if (sparseLegacyTranscript) {
      priorCheckpoint.channel_values.messages = [
        { id: user.id, type: "human", content: user.content }
      ]
    }
    const saver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    try {
      await saver.put(
        { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
        priorCheckpoint,
        legacy ? makePlainMetadata() : makeForkBoundaryMetadata(checkpointId, assistant.id)
      )
    } finally {
      await saver.close()
    }
    if (!sparseLegacyTranscript) {
      db.upsertThreadMessages(sourceThreadId, [user, assistant].map((message, index) => ({
        ...message, created_at: new Date(Date.UTC(2026, 6, 8, 1, 0, index))
      })))
    }
    const selectedMessageId = withDurableReply ? "prior-durable-final" : assistant.id
    if (withDurableReply) {
      db.upsertThreadMessages(sourceThreadId, [{
        id: selectedMessageId,
        role: "assistant",
        content: "durable final reply of the prior turn",
        created_at: new Date("2026-07-08T01:00:02.000Z")
      }])
    }
    const goalStore = new SqlGoalStore()
    const oldTime = Date.parse("2026-07-08T01:00:00.000Z")
    const futureTime = Date.parse("2026-07-08T01:01:00.000Z")
    const goal = createNewGoal({
      threadId: sourceThreadId, text: "goal at the old boundary", maxTurns: 6, now: oldTime
    })
    goalStore.upsert({ ...goal, turnsUsed: 2, updatedAt: futureTime })
    db.addThreadGoalEvent(sourceThreadId, "old progress", goal.goalId, oldTime)
    db.addThreadGoalEvent(sourceThreadId, "future progress", goal.goalId, futureTime)
    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const list = handlers.get("threads:list-forkable-checkpoints")!
    const resolve = handlers.get("threads:resolve-fork-checkpoint-for-message")!
    const assertPriorFork = async () => {
      const listed = await list(null, sourceThreadId) as Array<{ checkpointId: string; messageCount: number }>
      assert.deepEqual(listed.map((point) => [point.checkpointId, point.messageCount]), [
        [checkpointId, withDurableReply && !sparseLegacyTranscript ? 3 : 2]
      ])
      const resolved = await resolve(null, { threadId: sourceThreadId, messageId: selectedMessageId }) as {
        checkpointId: string
      } | null
      assert.equal(resolved?.checkpointId, checkpointId)
      assert.equal(await resolve(null, { threadId: sourceThreadId, messageId: "stopped-partial-0" }), null)
      const forked = await forkThread({ sourceThreadId, checkpointId, messageId: selectedMessageId })
      targets.push(forked.thread.thread_id)
      assert.deepEqual(db.getThreadMessages(forked.thread.thread_id).map((row) => row.id), [
        user.id,
        ...(sparseLegacyTranscript ? [] : [assistant.id]),
        ...(withDurableReply ? [selectedMessageId] : [])
      ])
      assert.equal(goalStore.get(forked.thread.thread_id), null)
      assert.deepEqual(db.getThreadGoalEvents(forked.thread.thread_id).map((event) => event.message), [
        "old progress"
      ])
    }
    if (legacy && withDurableReply) {
      const before = await resolve(null, { threadId: sourceThreadId, messageId: selectedMessageId })
      assert(before)
      const tail = await getDurableRuntimeTail(sourceThreadId)
      const writer = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
      try {
        const replay = await preserveForkDurableTail(writer, tail, {
          activeRun: false, pendingApproval: false, legacyFallbackMode: "all"
        }, () => true)
        assert(replay)
        await writer.captureLegacyForkCheckpointIds(
          sourceThreadId, undefined, () => true,
          (tuples) => materializeSavedForkTails(sourceThreadId, tuples)
        )
      } finally {
        await writer.close()
      }
      db.updateThread(sourceThreadId, {
        metadata: JSON.stringify({
          agentMode: "normal",
          [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
        })
      })
    }
    for (const messages of [
      [{ id: "stopped-user", role: "user" as const, content: "request before the first graph tick" }],
      Array.from({ length: withDurableReply ? 1_001 : 1 }, (_, index) => ({
        id: "stopped-partial-" + index, role: "assistant" as const, content: "partial new output"
      }))
    ]) {
      db.upsertThreadMessages(sourceThreadId, messages.map((message) => ({
        ...message, created_at: new Date("2026-07-08T01:01:00.000Z")
      })))
      await assertPriorFork()
      await assert.rejects(() => forkThread({ sourceThreadId }), /未写入 checkpoint/)
    }
    if (withDurableReply) {
      if (!legacy) {
        // The input snapshot proves only the recorded reply. A row imported
        // later into that ordinal range must never join the historical fork.
        db.upsertThreadMessages(sourceThreadId, [{
          id: "not-in-graph-input", role: "assistant", content: "unrelated durable row",
          created_at: new Date("2026-07-08T01:00:01.500Z")
        }])
        db.getDb().run(
          "UPDATE thread_messages SET ordinal = 2 WHERE thread_id = ? AND message_id = ?",
          [sourceThreadId, "not-in-graph-input"]
        )
      }
      const writer = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
        maxRootCheckpoints: 1, maxRootForkBoundaryCheckpoints: 2
      })
      const raw = makeCheckpointWithVisibleMessages(
        "stopped-input", "2026-07-08T01:01:00.000Z",
        priorCheckpoint.channel_values.messages as Array<{ id: string; type: "human" | "ai"; content: string }>
      )
      raw.channel_values.__start__ = {
        messages: [
          { id: selectedMessageId, type: "ai", content: "durable final reply of the prior turn" },
          { id: "stopped-user", type: "human", content: "request before the first graph tick" }
        ]
      }
      try {
        await writer.put(
          { configurable: { thread_id: sourceThreadId, checkpoint_ns: "", checkpoint_id: checkpointId } },
          raw, { ...makePlainMetadata(), source: "input" }
        )
        // The bookmark must still work after retention removes the source input row.
        if (legacy) {
          const next = makeCheckpointWithVisibleMessages(
            "newest-input", "2026-07-08T01:02:00.000Z",
            [{ id: "next-user", type: "human", content: "next request" }]
          )
          await writer.put(
            { configurable: { thread_id: sourceThreadId, checkpoint_ns: "", checkpoint_id: "stopped-input" } },
            next, { ...makePlainMetadata(), source: "input" }
          )
          assert(!(await writer.hasCheckpoint(sourceThreadId, "stopped-input")))
        }
      } finally {
        await writer.close()
      }
      await assertPriorFork()
    }
  } finally {
    for (const id of [...targets, sourceThreadId]) {
      db.deleteThread(id)
      await closeAndDeleteThreadCheckpoint(id, deleteThreadCheckpoint)
    }
    await db.closeDatabase()
  }
}

async function testHistoricalGraphReplaySurvivesCaptureAndPrune(
  legacy: boolean,
  removeInvalidMarker = false
): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { materializeSavedForkTails } = await import("../src/main/ipc/thread-runtime-tail.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")
  const threadId = "fork-old-graph-proof-" + legacy
  const user = { id: "u-one", type: "human" as const, content: "earlier prompt" }
  const reply = { id: "a-one", type: "ai" as const, content: "earlier durable reply" }
  const later = { id: "u-two", type: "human" as const, content: "later input" }
  const at = (minute: number) => new Date(Date.UTC(2026, 6, 8, 0, minute)).toISOString()
  const config = (id?: string) => ({ configurable: {
    thread_id: threadId, checkpoint_ns: "", ...(id && { checkpoint_id: id })
  } })
  await db.initializeDatabase()
  try {
    db.createThread(threadId, {
      agentMode: "normal",
      ...(removeInvalidMarker && { [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION })
    })
    db.upsertThreadMessages(threadId, [user, reply, later].map((message, index) => ({
      id: message.id,
      role: message.type === "human" ? "user" as const : "assistant" as const,
      content: message.content,
      created_at: new Date(at(index))
    })))
    const file = getThreadCheckpointPath(threadId)
    let saver = new SqlJsSaver(file, undefined, { maxRootCheckpoints: 3 })
    try {
      await saver.put(
        config(), makeCheckpointWithVisibleMessages("old-reply", at(0), [user]),
        legacy ? makePlainMetadata() : makeInterruptedForkBoundaryMetadata("old-reply", user.id, user.id)
      )
      const nextInput = makeCheckpointWithVisibleMessages("proof-input", at(2), [user])
      nextInput.channel_values.__start__ = { messages: [reply, later] }
      await saver.put(config("old-reply"), nextInput, { ...makePlainMetadata(), source: "input" })
      if (removeInvalidMarker) {
        await saver.put(
          config("proof-input"),
          makeCheckpointWithVisibleMessages("invalid-stop", at(3), [user, reply, later]),
          makeInterruptedForkBoundaryMetadata("invalid-stop", later.id, later.id)
        )
      }
      assert.equal(
        (await resolveForkCheckpointForMessage({ threadId, messageId: reply.id }))?.checkpointId,
        "old-reply"
      )
      await saver.close()
      saver = new SqlJsSaver(file, undefined, {
        maxRootCheckpoints: 3, maxRootForkBoundaryCheckpoints: 30
      })
      if (legacy && !removeInvalidMarker) {
        await saver.captureLegacyForkCheckpointIds(
          threadId, undefined, () => true, (tuples) => materializeSavedForkTails(threadId, tuples)
        )
        assert.deepEqual(await saver.getLegacyForkCheckpointIds(threadId), new Set(["old-reply"]))
        db.updateThread(threadId, { metadata: JSON.stringify({
          agentMode: "normal",
          [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
        }) })
        assert.equal(
          (await resolveForkCheckpointForMessage({ threadId, messageId: reply.id }))?.checkpointId,
          "old-reply"
        )
      }
      for (let step = 4; step <= 7; step += 1) {
        await saver.put(
          config(), makeCheckpointWithVisibleMessages("step-" + step, at(step), [user, reply, later]),
          makePlainMetadata()
        )
      }
      assert(!(await saver.hasCheckpoint(threadId, "proof-input")))
      assert(await saver.hasCheckpoint(threadId, "old-reply"))
      if (removeInvalidMarker) {
        assert(!(await saver.hasCheckpoint(threadId, "invalid-stop")))
        assert.deepEqual(await saver.getLegacyForkCheckpointIds(threadId), new Set(["old-reply"]))
      }
      assert.equal(
        (await resolveForkCheckpointForMessage({ threadId, messageId: reply.id }))?.checkpointId,
        "old-reply"
      )
    } finally {
      await saver.close()
    }
  } finally {
    db.deleteThread(threadId)
    await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testHistoricalGraphReplayRejectsADifferentReplyWithTheSameId(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")
  const threadId = "fork-graph-mismatched-reply"
  const config = { configurable: { thread_id: threadId, checkpoint_ns: "" } }
  const user = { id: "user-1", type: "human" as const, content: "earlier request" }
  const reply = { id: "reply-1", type: "ai" as const, content: "earlier reply" }
  const later = { id: "user-2", type: "human" as const, content: "following request" }
  const at = (minute: number) => new Date(Date.UTC(2026, 6, 8, 1, minute)).toISOString()
  await db.initializeDatabase()
  const path = getThreadCheckpointPath(threadId)
  let saver = new SqlJsSaver(path, undefined, { maxRootCheckpoints: 2 })
  try {
    db.createThread(threadId, {
      agentMode: "normal",
      [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
    })
    db.upsertThreadMessages(threadId, [
      { id: user.id, role: "user", content: user.content, created_at: new Date(at(0)) },
      { id: later.id, role: "user", content: later.content, created_at: new Date(at(1)) },
      {
        id: reply.id, role: "assistant", content: "earlier reply with an unrelated later suffix",
        created_at: new Date(at(2))
      }
    ])
    const stop = makeCheckpointWithVisibleMessages("stop", at(0), [user])
    const saved = await saver.put(
      config, stop, makeInterruptedForkBoundaryMetadata(stop.id, reply.id, user.id)
    )
    const input = makeCheckpointWithVisibleMessages("input", at(1), [user])
    input.channel_values.__start__ = { messages: [reply, later] }
    await saver.put(saved, input, { ...makePlainMetadata(), source: "input" })
    const resolve = () => resolveForkCheckpointForMessage({ threadId, messageId: reply.id })
    assert.equal(await resolve(), null, "the live input must not replay the unrelated durable row")

    await saver.close()
    saver = new SqlJsSaver(path, undefined, { maxRootCheckpoints: 1, maxRootForkBoundaryCheckpoints: 4 })
    await saver.put(config, makeCheckpointWithVisibleMessages("active", at(2), [later]), makePlainMetadata())
    assert(!(await saver.hasCheckpoint(threadId, input.id)))
    assert(await saver.hasCheckpoint(threadId, stop.id))
    assert.equal(await resolve(), null, "pruning the input must retain the payload check")
  } finally {
    await saver.close()
    db.deleteThread(threadId)
    await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkReplayDoesNotBindAStaleSnapshotToAReusedId(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { getDurableRuntimeTail, preserveForkDurableTail } = await import("../src/main/ipc/thread-runtime-tail.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")
  const threadId = "fork-replay-stale-snapshot"
  const marker = "stopped"
  const draft = "assistant-draft"
  const canonical = "reused-canonical"
  const user = { id: "user-1", type: "human" as const, content: "request" }
  const config = { configurable: { thread_id: threadId, checkpoint_ns: "" } }
  const timestamp = "2026-07-08T01:00:00.000Z"
  await db.initializeDatabase()
  const saver = new SqlJsSaver(getThreadCheckpointPath(threadId), undefined, { maxRootCheckpoints: 2 })
  try {
    db.createThread(threadId, { agentMode: "normal" })
    db.upsertThreadMessages(threadId, [
      { id: user.id, role: "user", content: user.content, created_at: new Date(timestamp) },
      { id: draft, role: "assistant", content: "stopped response", created_at: new Date(timestamp) }
    ])
    assert(db.replaceThreadMessageId(threadId, draft, canonical, "assistant"))
    const saved = await saver.put(config, makeCheckpointWithVisibleMessages(marker, timestamp, [user]),
      makeInterruptedForkBoundaryMetadata(marker, canonical, user.id))
    const tail = await getDurableRuntimeTail(threadId)
    assert.deepEqual(tail.persistedMessages.map(({ id }) => id), [canonical])
    db.upsertThreadMessages(threadId, [{
      id: canonical, role: "tool", content: "later tool output", tool_call_id: "unrelated",
      created_at: new Date("2026-07-08T01:00:01.000Z")
    }])
    assert.equal(db.getThreadMessagesByIds(threadId, [canonical])[0]?.role, "tool")
    assert(await preserveForkDurableTail(saver, tail, { activeRun: false, pendingApproval: false }, () => true))
    const later = { id: "user-2", type: "human" as const, content: "later request" }
    const input = makeCheckpointWithVisibleMessages("input", "2026-07-08T01:01:00.000Z", [user])
    input.channel_values.__start__ = { messages: [later] }
    await saver.put(saved, input, { ...makePlainMetadata(), source: "input" })
    assert.equal((await resolveForkCheckpointForMessage({ threadId, messageId: draft }))?.checkpointId, marker)
    assert.equal(await resolveForkCheckpointForMessage({ threadId, messageId: canonical }), null)
  } finally {
    await saver.close()
    db.deleteThread(threadId)
    await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkReplaySurvivesDurableMessageRenames(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { captureInterruptedForkReply } = await import("../src/main/ipc/thread-runtime-tail.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread, resolveForkCheckpointForMessage } = await import("../src/main/ipc/threads.ts")
  const threadId = "fork-replay-renamed-reply"
  const config = { configurable: { thread_id: threadId, checkpoint_ns: "" } }
  const user = { id: "user-1", type: "human" as const, content: "original request" }
  const output = "durable stopped reply"
  const createdAt = (seconds: number) => new Date(Date.UTC(2026, 6, 8, 1, 0, seconds))
  await db.initializeDatabase()
  const saver = new SqlJsSaver(getThreadCheckpointPath(threadId), undefined, {
    maxRootCheckpoints: 1,
    maxRootForkBoundaryCheckpoints: 4
  })
  let forkId: string | undefined
  try {
    db.createThread(threadId, {
      agentMode: "normal",
      [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
    })
    db.upsertThreadMessages(threadId, [
      { id: user.id, role: "user", content: user.content, created_at: createdAt(0) },
      { id: "provisional", role: "assistant", content: output, created_at: createdAt(1) }
    ])
    const stopped = makeCheckpointWithVisibleMessages("stop", "2026-07-08T01:00:00.000Z", [user])
    const stoppedConfig = await saver.put(config, stopped, makePlainMetadata())
    const tuple = await saver.getTuple(stoppedConfig)
    assert(tuple)
    const reply = captureInterruptedForkReply(threadId, tuple, user.id)
    assert(reply)
    assert.deepEqual(reply.durableTail.map(({ id }) => id), ["provisional"])
    const updated = await saver.updateCheckpointMetadata(stoppedConfig, () => ({
      ...makeInterruptedForkBoundaryMetadata("stop", "provisional", user.id),
      [FORK_DURABLE_TAIL_KEY]: reply.durableTail
    }))
    assert(updated)
    const later = { id: "user-2", type: "human" as const, content: "next request" }
    const input = makeCheckpointWithVisibleMessages("later", "2026-07-08T01:01:00.000Z", [user])
    input.channel_values.__start__ = { messages: [later] }
    await saver.put(stoppedConfig, input, { ...makePlainMetadata(), source: "input" })
    db.upsertThreadMessages(threadId, [
      { id: later.id, role: "user", content: later.content, created_at: createdAt(60) }
    ])
    await saver.flushStrict()
    const resolve = (messageId: string) => resolveForkCheckpointForMessage({ threadId, messageId })
    assert.equal((await resolve("provisional"))?.checkpointId, "stop")

    assert(db.replaceThreadMessageId(threadId, "provisional", "canonical-a", "assistant"))
    db.upsertThreadMessages(threadId, [
      { id: "canonical-b", role: "assistant", content: output, created_at: createdAt(61) }
    ])
    assert(db.replaceThreadMessageId(threadId, "canonical-a", "canonical-b", "assistant"))
    db.upsertThreadMessages(threadId, [
      { id: "reordered", role: "system", content: "system message", created_at: createdAt(62) }
    ])
    assert(db.moveThreadMessagesAfterAnchor(threadId, user.id, ["reordered"]))
    await db.closeDatabase()
    await db.initializeDatabase()
    assert(await saver.hasCheckpoint(threadId, "stop"))
    assert.equal((await resolve("canonical-b"))?.checkpointId, "stop")
    forkId = (await forkThread({ sourceThreadId: threadId, checkpointId: "stop" })).thread.thread_id
    assert.deepEqual(db.getThreadMessages(forkId).map(({ id }) => id), [user.id, "canonical-b"])

    db.upsertThreadMessages(threadId, [
      { id: "provisional", role: "assistant", content: "later reply", created_at: createdAt(63) }
    ])
    assert.equal(db.getThreadMessagesByIds(threadId, ["provisional"])[0]?.content, "later reply")
    assert.equal((await resolve("provisional"))?.checkpointId, undefined)
    assert.equal((await resolve("canonical-b"))?.checkpointId, "stop")

    const secondStop = makeCheckpointWithVisibleMessages(
      "second-stop", "2026-07-08T01:02:00.000Z", [user, later]
    )
    const nextConfig = await saver.put(config, secondStop, makePlainMetadata())
    const nextTuple = await saver.getTuple(nextConfig)
    assert(nextTuple)
    const secondReply = captureInterruptedForkReply(threadId, nextTuple, later.id)
    assert(secondReply)
    await saver.updateCheckpointMetadata(nextConfig, () => ({
      ...makeInterruptedForkBoundaryMetadata(secondStop.id, secondReply.replyId, later.id),
      [FORK_DURABLE_TAIL_KEY]: secondReply.durableTail
    }))
    assert(db.replaceThreadMessageId(threadId, "provisional", "canonical-c", "assistant"))
    await db.closeDatabase()
    await db.initializeDatabase()
    assert.equal((await resolve("canonical-b"))?.checkpointId, "stop")
    assert.equal((await resolve("canonical-c"))?.checkpointId, "second-stop")
  } finally {
    await saver.close()
    if (forkId) {
      db.deleteThread(forkId)
      await closeAndDeleteThreadCheckpoint(forkId, deleteThreadCheckpoint)
    }
    db.deleteThread(threadId)
    await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkLatestAllowsUserInterruptedPendingWritesBoundary(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-interrupted-pending-writes-source"
  const checkpointId = "fork-interrupted-pending-writes-cp"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Interrupted pending writes source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    const savedConfig = await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(checkpointId),
      makeInterruptedForkBoundaryMetadata(checkpointId)
    )
    const abandonedWrites: PendingWrite[] = [["messages", { abandonedToolResult: true }]]
    await sourceSaver.putWrites(savedConfig, abandonedWrites, "tools-task-1")
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const forked = await forkThread({
      sourceThreadId,
      title: "Fork interrupted pending writes"
    })
    targetThreadId = forked.thread.thread_id
    assert.equal(
      forked.sourceCheckpointId,
      checkpointId,
      "latest fork should accept a user-interrupted boundary with abandoned pending writes"
    )

    const targetSaver = new SqlJsSaver(getThreadCheckpointPath(targetThreadId))
    const targetTuple = await targetSaver.getTuple({
      configurable: { thread_id: targetThreadId, checkpoint_ns: "" }
    })
    await targetSaver.close()
    assert.equal(
      targetTuple?.pendingWrites?.length ?? 0,
      0,
      "fork target must not copy abandoned source pending writes"
    )
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkLatestRejectsUnmarkedCheckpointAfterMarkerEra(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-unmarked-marker-era-source"
  const markedCheckpointId = "fork-marker-era-marked"
  const unmarkedCheckpointId = "fork-marker-era-unmarked"

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Marker era source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 3
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(markedCheckpointId, "2026-07-08T01:00:00.000Z"),
      makeForkBoundaryMetadata(markedCheckpointId)
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: markedCheckpointId
        }
      },
      makeCheckpoint(unmarkedCheckpointId, "2026-07-08T01:00:03.000Z"),
      makePlainMetadata()
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    await assert.rejects(
      () => forkThread({ sourceThreadId, title: "Unmarked latest should fail" }),
      /稳定完成边界/,
      "latest fork should not use legacy fallback after marker-era checkpoints exist"
    )
  } finally {
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkLatestRejectsThreadMarkerEraWithoutCheckpointMarker(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-thread-marker-era-source"
  const checkpointId = "fork-thread-marker-era-cp"

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Thread marker era source",
      agentMode: "normal",
      [FORK_BOUNDARY_THREAD_METADATA_KEY]: FORK_BOUNDARY_MARKER_VERSION
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(checkpointId),
      makePlainMetadata()
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    await assert.rejects(
      () => forkThread({ sourceThreadId, title: "Thread marker era should fail" }),
      /稳定完成边界/,
      "current-version threads should not use legacy fallback when checkpoint marker is absent"
    )
  } finally {
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkPreservesOnlyApprovedWorkspaceProvenance(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")
  const root = await mkdtemp(join(tmpdir(), "fork-workspace-provenance-"))
  const approved = join(root, "approved")
  const unapproved = join(root, "unapproved")
  const sourceThreadId = "fork-workspace-provenance"
  const checkpointId = "provenance-checkpoint"
  const targets: string[] = []
  await mkdir(approved)
  await mkdir(unapproved)
  await db.initializeDatabase()
  try {
    const proof = { path: approved, canonicalPath: await realpath(approved) }
    db.createThread(sourceThreadId, {
      title: "Workspace provenance", agentMode: "normal",
      workspacePath: approved, workspacePathProvenance: proof
    })
    const saver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await saver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(checkpointId),
      makeForkBoundaryMetadata(checkpointId)
    )
    await saver.flushStrict()
    await saver.close()

    for (const workspacePath of [undefined, approved, unapproved]) {
      const forked = await forkThread({
        sourceThreadId, ...(workspacePath ? { overrides: { workspacePath } } : {})
      })
      const target = forked.thread.thread_id
      targets.push(target)
      const metadata = JSON.parse(db.getThreadCore(target)?.metadata ?? "{}")
      assert.equal(metadata.workspacePath, workspacePath ?? approved)
      assert.deepEqual(metadata.workspacePathProvenance, workspacePath === unapproved ? undefined : proof)
    }
  } finally {
    for (const threadId of [sourceThreadId, ...targets]) {
      db.deleteThread(threadId)
      await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    }
    await db.closeDatabase()
    await rm(root, { recursive: true, force: true })
  }
}

async function testForkOverrideValidationRejectsInconsistentTargetMetadata(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-override-validation-source"
  const checkpointId = "fork-override-validation-cp"

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Override validation source",
      agentMode: "normal"
    })

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpoint(checkpointId),
      makeForkBoundaryMetadata(checkpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    await assert.rejects(
      () =>
        forkThread({
          sourceThreadId,
          overrides: { agentMode: "workflow" }
        }),
      /workflow\/coordinator 模式必须提供有效工作区/,
      "workflow fork overrides must include a usable workspace"
    )
    await assert.rejects(
      () =>
        forkThread({
          sourceThreadId,
          overrides: { workspacePath: "   " } as unknown as NonNullable<
            Parameters<typeof forkThread>[0]["overrides"]
          >
        }),
      /workspacePath override/,
      "workspacePath override must be a non-empty string or null"
    )
    await assert.rejects(
      () =>
        forkThread({
          sourceThreadId,
          overrides: { agentMode: "invalid-mode" } as unknown as NonNullable<
            Parameters<typeof forkThread>[0]["overrides"]
          >
        }),
      /agentMode override 无效/,
      "agentMode override must be one of the supported modes"
    )
  } finally {
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testForkCopiesGoalStateAndEvents(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { createNewGoal, SqlGoalStore } = await import("../src/main/agent/goals/goal-store.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-goal-source"
  const checkpointId = "fork-goal-cp"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Goal source",
      agentMode: "normal"
    })
    const goal = createNewGoal({
      threadId: sourceThreadId,
      text: "完成 fork goal 状态复制",
      maxTurns: 4,
      now: new Date("2026-07-08T01:00:00.000Z").getTime()
    })
    const goalStore = new SqlGoalStore()
    goalStore.upsert({
      ...goal,
      turnsUsed: 1,
      ledger: {
        progress: ["fork started"],
        evidence: ["goal state exists"],
        blockers: []
      }
    })
    db.addThreadGoalEvent(
      sourceThreadId,
      "[Goal user message] /goal 完成 fork goal 状态复制",
      goal.goalId,
      new Date("2026-07-08T01:00:00.000Z").getTime(),
      goal.activeWindowId
    )

    const checkpoint = makeCheckpoint(checkpointId)
    ;(checkpoint.channel_values as Record<string, unknown>).messages = [
      {
        id: "goal-internal",
        type: "human",
        content:
          "[Starting active goal]\n<untrusted_objective>完成 fork goal 状态复制</untrusted_objective>\n<completion_condition>目标状态复制完成</completion_condition>"
      },
      { id: "user-1", type: "human", content: "fork source prompt" },
      { id: "assistant-1", type: "ai", content: "checkpoint final answer" }
    ]

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId))
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      checkpoint,
      makeForkBoundaryMetadata(checkpointId)
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const forked = await forkThread({ sourceThreadId, title: "Goal fork" })
    targetThreadId = forked.thread.thread_id

    const targetGoal = goalStore.get(targetThreadId)
    assert(targetGoal, "fork target should receive goal state")
    assert.equal(targetGoal!.goalId, goal.goalId, "goal id should be preserved for dedupe")
    assert.equal(targetGoal!.threadId, targetThreadId, "goal should belong to target thread")
    assert.equal(targetGoal!.turnsUsed, 1, "goal progress state should be copied")

    const targetEvents = db.getThreadGoalEvents(targetThreadId)
    assert.equal(targetEvents.length, 1, "goal events should be copied to target thread")
    assert.equal(targetEvents[0].goal_id, goal.goalId, "goal event goal id should be preserved")
    assert.equal(
      targetEvents[0].active_window_id,
      goal.activeWindowId,
      "goal event active window id should be preserved"
    )
  } finally {
    if (targetThreadId) {
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testHistoricalForkDoesNotCopyFutureGoalStateAndEvents(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { createNewGoal, SqlGoalStore } = await import("../src/main/agent/goals/goal-store.ts")
  const { deleteThreadCheckpoint, getThreadCheckpointPath } = await import("../src/main/storage.ts")
  const { closeCheckpointer } = await import("../src/main/agent/runtime.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")

  const sourceThreadId = "fork-goal-history-source"
  const olderCheckpointId = "fork-goal-history-old"
  const newerCheckpointId = "fork-goal-history-new"
  let targetThreadId: string | undefined

  await db.initializeDatabase()
  try {
    db.createThread(sourceThreadId, {
      title: "Historical goal fork source",
      agentMode: "normal"
    })
    const goalStore = new SqlGoalStore()
    const goal = createNewGoal({
      threadId: sourceThreadId,
      text: "历史 fork 不带入未来 goal 状态",
      maxTurns: 6,
      now: new Date("2026-07-08T01:00:00.000Z").getTime()
    })
    goalStore.upsert({
      ...goal,
      turnsUsed: 3,
      ledger: {
        progress: ["old progress", "future progress"],
        evidence: ["future evidence"],
        blockers: []
      },
      updatedAt: new Date("2026-07-08T01:05:00.000Z").getTime()
    })
    db.addThreadGoalEvent(
      sourceThreadId,
      "[Goal user message] /goal 历史 fork 不带入未来 goal 状态",
      goal.goalId,
      new Date("2026-07-08T01:00:00.000Z").getTime(),
      goal.activeWindowId
    )
    db.addThreadGoalEvent(
      sourceThreadId,
      "未来 checkpoint 之后的 goal 进展",
      goal.goalId,
      new Date("2026-07-08T01:06:00.000Z").getTime(),
      goal.activeWindowId
    )

    const sourceSaver = new SqlJsSaver(getThreadCheckpointPath(sourceThreadId), undefined, {
      maxRootCheckpoints: 2
    })
    await sourceSaver.put(
      { configurable: { thread_id: sourceThreadId, checkpoint_ns: "" } },
      makeCheckpointWithVisiblePair({
        id: olderCheckpointId,
        ts: "2026-07-08T01:02:00.000Z",
        userId: "user-old-goal",
        userText: "old goal prompt",
        assistantId: "assistant-old-goal",
        assistantText: "old goal answer"
      }),
      makeForkBoundaryMetadata(olderCheckpointId, "assistant-old-goal")
    )
    await sourceSaver.put(
      {
        configurable: {
          thread_id: sourceThreadId,
          checkpoint_ns: "",
          checkpoint_id: olderCheckpointId
        }
      },
      makeCheckpointWithVisibleMessages(newerCheckpointId, "2026-07-08T01:07:00.000Z", [
        { id: "user-old-goal", type: "human", content: "old goal prompt" },
        { id: "assistant-old-goal", type: "ai", content: "old goal answer" },
        { id: "user-new-goal", type: "human", content: "new goal prompt" },
        { id: "assistant-new-goal", type: "ai", content: "new goal answer" }
      ]),
      makeForkBoundaryMetadata(newerCheckpointId, "assistant-new-goal")
    )
    await sourceSaver.flushStrict()
    await sourceSaver.close()

    const forked = await forkThread({
      sourceThreadId,
      checkpointId: olderCheckpointId,
      title: "Historical goal fork"
    })
    targetThreadId = forked.thread.thread_id

    assert.equal(
      goalStore.get(targetThreadId),
      null,
      "historical fork must not copy a goal state updated after the selected checkpoint"
    )
    const targetEvents = db.getThreadGoalEvents(targetThreadId)
    assert.deepEqual(
      targetEvents.map((event) => event.message),
      ["[Goal user message] /goal 历史 fork 不带入未来 goal 状态"],
      "historical fork should copy only goal events at or before the selected checkpoint"
    )
  } finally {
    if (targetThreadId) {
      await closeCheckpointer(targetThreadId)
      db.deleteThread(targetThreadId)
      await closeAndDeleteThreadCheckpoint(targetThreadId, deleteThreadCheckpoint)
    }
    await closeCheckpointer(sourceThreadId)
    db.deleteThread(sourceThreadId)
    await closeAndDeleteThreadCheckpoint(sourceThreadId, deleteThreadCheckpoint)
    await db.closeDatabase()
  }
}

async function testSessionTranscriptMergeKeepsDurableTailBeyondCheckpoint(): Promise<void> {
  const { mergeCheckpointAndPersistedThreadMessagesForSession } = await import(
    "../src/main/ipc/threads.ts"
  )

  const merged = mergeCheckpointAndPersistedThreadMessagesForSession(makeCheckpoint("cp-old"), [
    {
      id: "assistant-1",
      role: "assistant",
      content: "checkpoint",
      goal_id: "goal-1",
      created_at: new Date("2026-07-08T01:00:01.500Z")
    },
    {
      id: "user-2",
      role: "user",
      content: "question after old checkpoint",
      created_at: new Date("2026-07-08T01:02:00.000Z")
    },
    {
      id: "assistant-2",
      role: "assistant",
      content: "answer after old checkpoint",
      created_at: new Date("2026-07-08T01:02:01.000Z")
    }
  ] as Message[])

  assert.deepEqual(
    merged.map((message) => message.id),
    ["user-1", "assistant-1", "user-2", "assistant-2"],
    "session transcript merge must keep durable messages beyond the checkpoint"
  )
  assert.equal(
    merged[1].content,
    "checkpoint final answer",
    "checkpoint content should remain authoritative for overlapping messages"
  )
  assert.equal(merged[1].goal_id, "goal-1", "durable metadata should enrich checkpoint messages")
}

async function testSessionTranscriptMergeExcludesHiddenCoordinatorIdCollision(): Promise<void> {
  const { mergeCheckpointAndPersistedThreadMessagesForSession } = await import(
    "../src/main/ipc/threads.ts"
  )
  const sharedId = "hidden-coordinator-shared-id"
  const checkpoint = makeCheckpoint("cp-hidden-coordinator-collision")
  ;(checkpoint.channel_values as Record<string, unknown>).messages = [
    {
      id: sharedId,
      type: "human",
      content: "hidden coordinator state",
      additional_kwargs: { cmb_internal_coordinator_notification: true }
    },
    { id: sharedId, type: "ai", content: "visible assistant answer" }
  ]

  const merged = mergeCheckpointAndPersistedThreadMessagesForSession(checkpoint, [])

  assert.deepEqual(
    merged.map((message) => [message.role, message.content]),
    [["assistant", "visible assistant answer"]],
    "session export must filter checkpoint records by their exact raw occurrence"
  )
}

async function testSessionTranscriptMergeRestoresCurrentRunProviderOccurrence(): Promise<void> {
  const { mergeCheckpointAndPersistedThreadMessagesForSession } = await import(
    "../src/main/ipc/threads.ts"
  )
  const providerId = "session-reused-provider"
  const stableId = "current-run-assistant:session-stable"
  const guidedId = buildMessageSameRoleDuplicateId(providerId, "assistant", 3)
  const checkpoint = makeCheckpoint("cp-current-run-provider-occurrence")
  ;(checkpoint.channel_values as Record<string, unknown>).messages = [
    { id: "session-user-1", type: "human", content: "first" },
    { id: providerId, type: "ai", content: "old answer" },
    { id: "session-user-2", type: "human", content: "second" },
    {
      id: stableId,
      type: "ai",
      content: "first final",
      additional_kwargs: {
        cmb_internal_provider_source_id: providerId,
        cmb_internal_provider_occurrence: 2
      }
    },
    { id: "session-user-3", type: "human", content: "guide" },
    { id: providerId, type: "ai", content: "guided answer" }
  ]
  const persisted = [
    { id: "session-user-1", role: "user", content: "first" },
    { id: providerId, role: "assistant", content: "old answer" },
    { id: "session-user-2", role: "user", content: "second" },
    {
      id: stableId,
      provider_source_id: providerId,
      provider_occurrence: 2,
      role: "assistant",
      content: "first final"
    },
    { id: "session-user-3", role: "user", content: "guide" },
    {
      id: guidedId,
      provider_source_id: providerId,
      provider_occurrence: 3,
      role: "assistant",
      content: "guided answer"
    }
  ].map((message, index) => ({
    ...message,
    created_at: new Date(`2026-07-22T02:00:0${index}.000Z`)
  })) as Message[]

  const merged = mergeCheckpointAndPersistedThreadMessagesForSession(checkpoint, persisted)

  assert.equal(merged.length, 6, "session hydrate must not duplicate the guided provider reply")
  assert.deepEqual(
    merged.map((message) => [message.id, message.provider_occurrence ?? 1]),
    [
      ["session-user-1", 1],
      [providerId, 1],
      ["session-user-2", 1],
      [stableId, 2],
      ["session-user-3", 1],
      [guidedId, 3]
    ],
    "checkpoint and DB transcripts must agree on completed and guided occurrences"
  )
}

async function testForkPreservesBotHistoryProjection(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { getThreadCheckpointPath, deleteThreadCheckpoint } = await import("../src/main/storage.ts")
  const { forkThread, registerThreadHandlers } = await import("../src/main/ipc/threads.ts")
  const { captureThreadIncarnation } = await import("../src/main/services/thread-incarnation.ts")
  const { botHistoryHidesTitle, decorateBotHistoryPage, setBotHistoryInputSource } = await import("../src/main/bots/history-input-projection.ts")
  const { readForkInputProjections, readForkReplyOrigins } = await import("../src/main/bots/fork-input-projection.ts")
  const { formatBotMessageReply } = await import("../src/shared/bots/message-reply.ts")
  const { createBotOrdinaryThreads } = await import("../src/main/bots/ordinary-threads.ts")
  const reply = { id: "old-message", ordinal: 0, role: "assistant" as const, text: "OLD_REFERENCE_ONLY " + "x".repeat(7600) }
  const quoted = formatBotMessageReply("CURRENT_REQUIREMENT", reply)
  const id = "bot-work-work", title = "Removed original request"
  const ids = [id]
  await db.initializeDatabase()
  try {
    const row = db.createThread(id, { title, agentMode: "normal", botId: "bot", botWorkId: "work",
      botHostId: "local", botAudienceKey: "desktop", workspacePath: "/isolated/native-fork" })
    let existingAssociation = false
    setBotHistoryInputSource({
      forkInputs: readForkInputProjections,
      works: threadId => threadId === id ? [{ id: "work", botId: "bot", threadId: id, audienceKey: "desktop",
        omitResultTitle: true, threadInitialized: true, title,
        ...(existingAssociation ? { conversation: { origin: "existing", state: "bound", ref: {
          kind: "local_thread", threadId: id, incarnation: captureThreadIncarnation(row)
        } } } : {}) }] : [],
      inputs: (_bot, _thread, requestIds) => new Map(requestIds.flatMap(requestId =>
        requestId === "rejected-tail" ? [[requestId, null] as const] : [])),
      origins: (_thread, _incarnation, requestIds) => requestIds.includes("quoted-user") ? [{
        id: "quoted-task", requestId: "quoted-user", state: "completed" as const,
        origin: { kind: "user" as const, replyTo: reply }
      }] : []
    })
    const checkpoint = makeCheckpoint("fork-bot-stable")
    ;(checkpoint.channel_values as Record<string, unknown>).messages = [
      { type: "human", id: "user-1", content: "Admitted body", additional_kwargs: {
        cmb_visible_user_message: "Original body", cmb_bot_prepared_user_request: "Admitted body"
      } },
      { type: "ai", id: "assistant-1", content: "Actual response" },
      { type: "human", id: "legacy-hook-user", content: "Legacy admitted body", additional_kwargs: {
        cmb_visible_user_message: "LEGACY_RAW_HOOK_INPUT"
      } },
      { type: "ai", id: "legacy-hook-answer", content: "Legacy reply" },
      { type: "human", id: "quoted-user", content: quoted, additional_kwargs: { cmb_bot_prepared_user_request: quoted } },
      { type: "ai", id: "assistant-2", content: "Done" },
      { type: "human", id: "literal-user", content: quoted, additional_kwargs: { cmb_bot_prepared_user_request: quoted } },
      { type: "ai", id: "assistant-3", content: "Literal received" }
    ]
    const saver = new SqlJsSaver(getThreadCheckpointPath(id))
    await saver.put({ configurable: { thread_id: id, checkpoint_ns: "" } }, checkpoint,
      makeForkBoundaryMetadata(checkpoint.id, "assistant-3"))
    await saver.flushStrict(); await saver.close()
    db.upsertThreadMessages(id, [
      { id: "user-1", role: "user", content: "Original body", created_at: new Date() },
      { id: "assistant-1", role: "assistant", content: "Actual response", created_at: new Date() },
      { id: "legacy-hook-user", role: "user", content: "LEGACY_RAW_HOOK_INPUT", created_at: new Date() },
      { id: "legacy-hook-answer", role: "assistant", content: "Legacy reply", created_at: new Date() },
      { id: "quoted-user", role: "user", content: quoted, created_at: new Date() },
      { id: "assistant-2", role: "assistant", content: "Done", created_at: new Date() },
      { id: "literal-user", role: "user", content: quoted, created_at: new Date() },
      { id: "assistant-3", role: "assistant", content: "Literal received", created_at: new Date() }
    ])
    const fork = await forkThread({ sourceThreadId: id })
    ids.push(fork.thread.thread_id)
    const forkRow = db.getThreadCore(fork.thread.thread_id)!
    assert.equal(forkRow.title, title)
    assert.equal(botHistoryHidesTitle(forkRow.thread_id, forkRow), true)
    assert.deepEqual(readForkInputProjections(forkRow.thread_id, ["user-1"]),
      new Map([["user-1", "Admitted body"]]))
    assert.deepEqual(readForkInputProjections(forkRow.thread_id, ["quoted-user", "literal-user"]),
      new Map([["quoted-user", "CURRENT_REQUIREMENT"]]))
    assert.equal(db.getThreadMessagesByIds(forkRow.thread_id, ["quoted-user"])[0].content, quoted)
    const checkReference = async (threadId: string) => {
      const page = await decorateBotHistoryPage(threadId, db.getThreadMessagesPage(threadId), () => db.getThreadCore(threadId), readForkReplyOrigins)
      assert.deepEqual(page.messages.find(message => message.id === "quoted-user")?.botHistoryInputOrigin?.replyTo,
        { id: reply.id, ordinal: reply.ordinal, role: reply.role })
      assert.equal(page.messages.find(message => message.id === "literal-user")?.botHistoryInputOrigin, undefined)
      assert.deepEqual(db.searchThreadMessages(threadId, "OLD_REFERENCE_ONLY", {}, ids => readForkReplyOrigins(threadId, ids))
        .matches.map(match => match.messageId), ["literal-user"])
    }
    await checkReference(forkRow.thread_id)
    assert.equal(db.getThreadMessagesByIds(forkRow.thread_id, ["legacy-hook-user"])[0].content, "LEGACY_RAW_HOOK_INPUT")
    assert.deepEqual(readForkInputProjections(forkRow.thread_id, ["legacy-hook-user"]), new Map([["legacy-hook-user", null]]))
    const service = createBotOrdinaryThreads(() => ({ conversationLinks: { forThread: () => null },
      ordinaryThreadInputProjections: readForkInputProjections } as never))
    const conversation = { kind: "local_thread" as const, threadId: forkRow.thread_id, incarnation: captureThreadIncarnation(forkRow) }
    const located = await service.read({ conversation, query: "CURRENT_REQUIREMENT" })
    assert.equal(located.entries.find(entry => entry.source.messageId === "quoted-user")?.text, "CURRENT_REQUIREMENT")
    const searched = await service.read({ conversation, query: "OLD_REFERENCE_ONLY" })
    assert.equal(searched.entries.some(entry => entry.source.messageId === "quoted-user"), false)
    assert.equal(searched.entries.some(entry => entry.source.messageId === "literal-user"), true)
    assert.equal((await service.read({ conversation, query: "LEGACY_RAW_HOOK_INPUT" })).entries.length, 0)
    const again = await forkThread({ sourceThreadId: forkRow.thread_id })
    ids.push(again.thread.thread_id)
    assert.equal(botHistoryHidesTitle(again.thread.thread_id, db.getThreadCore(again.thread.thread_id)!), true)
    assert.deepEqual(readForkInputProjections(again.thread.thread_id, ["quoted-user"]),
      new Map([["quoted-user", "CURRENT_REQUIREMENT"]]))
    assert.deepEqual(readForkInputProjections(again.thread.thread_id, ["legacy-hook-user"]), new Map([["legacy-hook-user", null]]))
    await checkReference(again.thread.thread_id)
    existingAssociation = true
    const linked = await forkThread({ sourceThreadId: id })
    ids.push(linked.thread.thread_id)
    assert.equal(db.getThreadMessagesByIds(linked.thread.thread_id, ["legacy-hook-user"])[0].content, "LEGACY_RAW_HOOK_INPUT")
    assert.equal(readForkInputProjections(linked.thread.thread_id, ["legacy-hook-user"]).size, 0,
      "Associating an ordinary conversation must not suppress prior users' messages")
    existingAssociation = false
    const handlers = registerTestThreadHandlers(registerThreadHandlers)
    const rename = (next: string) => handlers.get("threads:update")!({} as never,
      { threadId: forkRow.thread_id, updates: { title: next } })
    await rename(title)
    assert.equal(botHistoryHidesTitle(forkRow.thread_id, db.getThreadCore(forkRow.thread_id)!), true)
    await rename("Explicit interim title")
    await rename(title)
    assert.equal(botHistoryHidesTitle(forkRow.thread_id, db.getThreadCore(forkRow.thread_id)!), false)
    const afterRename = await forkThread({ sourceThreadId: forkRow.thread_id })
    ids.push(afterRename.thread.thread_id)
    assert.equal(botHistoryHidesTitle(afterRename.thread.thread_id, db.getThreadCore(afterRename.thread.thread_id)!), false)
    const renamed = await forkThread({ sourceThreadId: forkRow.thread_id, title: "Explicit fork title" })
    ids.push(renamed.thread.thread_id)
    assert.equal(botHistoryHidesTitle(renamed.thread.thread_id, db.getThreadCore(renamed.thread.thread_id)!), false)
    db.upsertThreadMessages(id, [{ id: "rejected-tail", role: "user", content: "Rejected visible request", created_at: new Date() }])
    await assert.rejects(() => forkThread({ sourceThreadId: id }), /当前会话存在未写入 checkpoint 的新一轮消息/)
    db.deleteThread(id)
    db.deleteThread(forkRow.thread_id)
    await checkReference(again.thread.thread_id)
  } finally {
    setBotHistoryInputSource(undefined)
    for (const threadId of ids) {
      db.deleteThread(threadId)
      await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    }
  }
}

async function testForkBotAttachmentIdentity(): Promise<void> {
  const db = await import("../src/main/db/index.ts")
  const { DatabaseSync } = await import("node:sqlite")
  const { NativeSqliteAdapter } = await import("../src/main/db/native-sqlite-adapter.ts")
  const { BotStore } = await import("../src/main/bots/store.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { getThreadCheckpointPath, deleteThreadCheckpoint } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")
  const { setBotHistoryInputSource } = await import("../src/main/bots/history-input-projection.ts")
  const { readForkInputProjections } = await import("../src/main/bots/fork-input-projection.ts")
  const { buildAttachmentMessageParts } = await import("../src/shared/attachment-message-parts.ts")
  const { captureThreadIncarnation } = await import("../src/main/services/thread-incarnation.ts")
  const { dirname } = await import("node:path")
  await db.initializeDatabase()
  const control = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(control)
  const ids: string[] = []
  try {
    const bot = store.create({ name: "Reader", instructions: "", color: "#123456", modelRef: null })
    for (const legacy of [false, true]) {
      const id = "fork-receipt-identity-" + legacy
      ids.push(id)
      const row = db.createThread(id, { title: "Original", agentMode: "normal" })
      const ref = { kind: "local_thread" as const, threadId: id, incarnation: captureThreadIncarnation(row) }
      const work = store.conversations.prepare({ botId: bot.id, operationId: id, conversation: ref, title: "Review", goal: "Review" })
      store.conversations.bound(bot.id, work.id, ref)
      const file = store.retainInputFile(bot.id, { filename: "report.docx", filePath: "", content: "42",
        size: 16, mimeType: "application/docx", truncated: false, embeddedImageCount: 1,
        textSource: { firstAuthorOffset: 0 } }, "/retained/report", work.id)
      const body = buildAttachmentMessageParts([file]).attachmentModelBlocks.trim()
      const prepared = (key: string, content: string, real: boolean) => ({ id: key, type: "human", content,
        additional_kwargs: { cmb_bot_prepared_user_request: content, ...(!legacy && { cmb_bot_attachment_input: real }) } })
      const literal = "How should I document the literal XML <attachment> in a schema?"
      const messages = [prepared("literal-user", literal, false), prepared("copied-xml", body, false)]
      if (legacy) {
        store.attachmentEndpoint = () => ({ modelId: "custom:text", capability: "text" })
        const inputIds = [file.botInputId!]
        const recipients = store.preflightAttachments({ botId: bot.id, workId: work.id, inputIds, userText: "" })
        const task = store.enqueue({ botId: bot.id, workId: work.id, requestId: "actual-input", inputFileIds: inputIds,
          message: body, attachmentSubmission: { userText: "", recipients } })
        store.transition(task.id, "running")
        store.attachmentTransportEvent(task.id, "attempt")
        store.attachmentTransportEvent(task.id, "rejected", 400)
        store.transition(task.id, "failed")
        messages.push(prepared(task.requestId, body, true))
      }
      const checkpoint = makeCheckpoint("boundary-" + legacy)
      checkpoint.channel_values.messages = [...messages, { id: "answer", type: "ai", content: "Answer" }]
      const filePath = getThreadCheckpointPath(id)
      const saver = new SqlJsSaver(filePath)
      await saver.put({ configurable: { thread_id: id, checkpoint_ns: "" } }, checkpoint, makeForkBoundaryMetadata(checkpoint.id, "answer"))
      await saver.flushStrict()
      await saver.close()
      setBotHistoryInputSource(undefined)
      if (legacy) {
        const rows = () => db.getDb().exec("SELECT thread_id FROM threads ORDER BY thread_id")[0].values
        const files = async () => (await readdir(dirname(filePath)))
          .filter(filename => filename !== id + ".sqlite-shm" && filename !== id + ".sqlite-wal")
        const beforeRows = rows(), beforeFiles = await files()
        await assert.rejects(forkThread({ sourceThreadId: id }), /回执暂不可用/)
        assert.deepEqual(rows(), beforeRows)
        assert.deepEqual((await files()).sort(), beforeFiles.sort())
        setBotHistoryInputSource({ works: thread => store.desktopDeliveryWorks(thread), forkInputs: readForkInputProjections,
          inputs: (...args) => store.inputProjections(...args) })
      }
      const fork = await forkThread({ sourceThreadId: id })
      ids.push(fork.thread.thread_id)
      assert.deepEqual(readForkInputProjections(fork.thread.thread_id, ["literal-user", "copied-xml", "actual-input"]),
        new Map(legacy ? [["actual-input", null]] : []))
      assert.equal(db.getThreadMessagesByIds(fork.thread.thread_id, ["literal-user"])[0].content, literal)
      assert.equal(db.getThreadMessagesByIds(fork.thread.thread_id, ["copied-xml"])[0].content, body)
    }
  } finally {
    setBotHistoryInputSource(undefined)
    for (const id of ids) {
      db.deleteThread(id)
      await closeAndDeleteThreadCheckpoint(id, deleteThreadCheckpoint)
    }
    control.close()
  }
}

async function testNativeWorkForkTitleBeforeOpeningAndAfterRename(): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite")
  const { NativeSqliteAdapter } = await import("../src/main/db/native-sqlite-adapter.ts")
  const { BotStore } = await import("../src/main/bots/store.ts")
  const { LocalBotHost } = await import("../src/main/bots/host.ts")
  const { prepareBotThread } = await import("../src/main/bots/runtime-adapter.ts")
  const { exposeWorkConversation, unlinkWorkConversation } = await import("../src/main/bots/conversation-link-service.ts")
  const { renameBotWorkThread } = await import("../src/main/bots/work-management.ts")
  const { botHistoryHidesTitle, setBotHistoryInputSource } = await import("../src/main/bots/history-input-projection.ts")
  const { createBotOrdinaryThreads } = await import("../src/main/bots/ordinary-threads.ts")
  const db = await import("../src/main/db/index.ts")
  const { SqlJsSaver } = await import("../src/main/checkpointer/sqljs-saver.ts")
  const { getThreadCheckpointPath, deleteThreadCheckpoint } = await import("../src/main/storage.ts")
  const { forkThread } = await import("../src/main/ipc/threads.ts")
  const { captureThreadIncarnation } = await import("../src/main/services/thread-incarnation.ts")
  const controlDb = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(controlDb)
  const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
  const ids: string[] = []
  await db.initializeDatabase()
  try {
    const bot = store.create({ name: "Fork title owner", modelRef: "fork-test-model", instructions: "", color: "#123456" })
    const parent = store.enqueue({ botId: bot.id, requestId: "fork-title-parent", message: "Verify a release" })
    store.transition(parent.id, "running")
    const { work, task } = store.createWork({ botId: bot.id, operationId: "fork-title-work",
      title: "Removed creation detail", goal: "Original task input" },
      { taskId: parent.id, callId: "fork-title-create", key: "fork-title-work" })
    ids.push(work.threadId)
    prepareBotThread(bot, task, work)
    store.initializeWorkThread(bot.id, work.id)
    store.transition(task.id, "running")
    store.beginInputPreparation(task.id)
    store.recordPreparedInput(task.id, "Admitted task input")
    store.settle(task.id, "completed", null, "Done")
    store.settle(parent.id, "completed", null, "Assigned")
    const checkpoint = makeCheckpoint("native-title-stable")
    ;(checkpoint.channel_values as Record<string, unknown>).messages = [
      { type: "human", id: task.requestId, content: "Admitted task input", additional_kwargs: {
        cmb_visible_user_message: task.message, cmb_bot_prepared_user_request: "Admitted task input"
      } }, { type: "ai", id: "assistant-1", content: "Done" }
    ]
    const saver = new SqlJsSaver(getThreadCheckpointPath(work.threadId))
    await saver.put({ configurable: { thread_id: work.threadId, checkpoint_ns: "" } }, checkpoint,
      makeForkBoundaryMetadata(checkpoint.id))
    await saver.flushStrict(); await saver.close()
    db.upsertThreadMessages(work.threadId, [
      { id: task.requestId, role: "user", content: task.message, created_at: new Date() },
      { id: "assistant-1", role: "assistant", content: "Done", created_at: new Date() }
    ])
    setBotHistoryInputSource({ works: id => store.desktopDeliveryWorks(id),
      inputs: (...args) => store.inputProjections(...args) })
    const readTitle = async (threadId: string) => {
      const row = db.getThreadCore(threadId)!
      return (await createBotOrdinaryThreads(() => host).read({ conversation: {
        kind: "local_thread", threadId, incarnation: captureThreadIncarnation(row)
      }, query: "absent-title-test-text" })).thread.title
    }
    assert.equal(store.getWork(bot.id, work.id).conversation, undefined)
    await renameBotWorkThread(host, store.getWork(bot.id, work.id),
      () => store.renameDesktopWork(store.getWork(bot.id, work.id), work.title))
    assert.equal(botHistoryHidesTitle(work.threadId, db.getThreadCore(work.threadId)!), true)
    const first = await forkThread({ sourceThreadId: work.threadId })
    ids.push(first.thread.thread_id)
    assert.equal(first.thread.title, work.title)
    assert.equal(await readTitle(first.thread.thread_id), "原任务")
    const exposed = await exposeWorkConversation(host, bot.id, work.id)
    const renamed = await renameBotWorkThread(host, exposed, () => store.renameDesktopWork(exposed, "Explicit safe name"))
    const second = await forkThread({ sourceThreadId: work.threadId })
    ids.push(second.thread.thread_id)
    assert.equal(await readTitle(second.thread.thread_id), renamed.title)
    await unlinkWorkConversation(host, bot.id, work.id, renamed.version)
    assert.equal(await readTitle(work.threadId), renamed.title)
    // Preserve this decision when the deleted Bot's detached owner moves to the existing archive.
    const deleted = store.beginDeletion(bot.id, store.getBot(bot.id).version)
    store.finishDeletion(bot.id, deleted)
    assert.equal(await readTitle(work.threadId), renamed.title)
    const row = db.getThreadCore(work.threadId)!
    db.updateThread(work.threadId, { title: "Ordinary sidebar rename",
      metadata: JSON.stringify({ ...JSON.parse(row.metadata || "{}"), title: "Ordinary sidebar rename" }) })
    assert.equal(await readTitle(work.threadId), "Ordinary sidebar rename")
    const third = await forkThread({ sourceThreadId: work.threadId })
    ids.push(third.thread.thread_id)
    assert.equal(await readTitle(third.thread.thread_id), "Ordinary sidebar rename")
  } finally {
    setBotHistoryInputSource(undefined)
    for (const threadId of ids) {
      db.deleteThread(threadId)
      await closeAndDeleteThreadCheckpoint(threadId, deleteThreadCheckpoint)
    }
    await host.stop()
    controlDb.close()
  }
}

async function main(): Promise<void> {
  // These handler tests run in Node; native Bot thread creation also broadcasts to windows.
  const { createRequire } = await import("node:module")
  const requireElectron = createRequire(import.meta.url)
  const electronPath = requireElectron.resolve("electron")
  const previousElectron = requireElectron("electron")
  requireElectron.cache[electronPath]!.exports = { BrowserWindow: { getAllWindows: () => [] } }
  try {
    await withTempHome(async () => {
      const { setLegacySubagentMigrationParserForTests } = await import(
        "../src/main/legacy-subagent-migration/coordinator.ts"
      )
      const restoreMigrationParser = setLegacySubagentMigrationParserForTests({
        async parse() {
          return {
            inputBytes: 0,
            batchCount: 0,
            rowCount: 0,
            maxBatchBytes: 0,
            maxResponseBytes: 0,
            finalization: "absent"
          }
        }
      })
      try {
        await testForkBotAttachmentIdentity()
        await testForkPreservesBotHistoryProjection()
        await testNativeWorkForkTitleBeforeOpeningAndAfterRename()
        await testForkThreadCopiesCheckpointThreadRowAndTranscript()
        await testForkInheritsCheckpointSummaries()
        await testForkCopiesOnlyReferencedLargeToolResults()
        await testInterruptedDurableTailForkIsConsistentAndComplete()
        await testUnsafeLatestDurableTailDoesNotHideHistoricalForks("tool")
        await testUnsafeLatestDurableTailDoesNotHideHistoricalForks("tool", true)
        await testUnsafeLatestDurableTailDoesNotHideHistoricalForks("tool", "completed")
        await testUnsafeLatestDurableTailDoesNotHideHistoricalForks("tool", "captured")
        await testUnsafeLatestDurableTailDoesNotHideHistoricalForks("tool", "resumed")
        await testUnsafeLatestDurableTailDoesNotHideHistoricalForks("count", true)
        await testUnsafeLatestDurableTailDoesNotHideHistoricalForks("bytes", true)
        await testEarlyStopKeepsThePreviousLatestForkBoundary()
        await testEarlyStopKeepsThePreviousLatestForkBoundary(true)
        await testEarlyStopKeepsThePreviousLatestForkBoundary(false, true)
        await testEarlyStopKeepsThePreviousLatestForkBoundary(true, true)
        await testHistoricalGraphReplaySurvivesCaptureAndPrune(true)
        await testHistoricalGraphReplaySurvivesCaptureAndPrune(false)
        await testHistoricalGraphReplaySurvivesCaptureAndPrune(true, true)
        await testHistoricalGraphReplayRejectsADifferentReplyWithTheSameId()
        await testForkReplayDoesNotBindAStaleSnapshotToAReusedId()
        await testForkReplaySurvivesDurableMessageRenames()
        await testForkLatestAllowsUserInterruptedPendingWritesBoundary()
        await testForkLatestRejectsUnmarkedCheckpointAfterMarkerEra()
        await testForkLatestRejectsThreadMarkerEraWithoutCheckpointMarker()
        await testForkPreservesOnlyApprovedWorkspaceProvenance()
        await testForkOverrideValidationRejectsInconsistentTargetMetadata()
        await testForkCopiesGoalStateAndEvents()
        await testHistoricalForkDoesNotCopyFutureGoalStateAndEvents()
        await testSessionTranscriptMergeKeepsDurableTailBeyondCheckpoint()
        await testSessionTranscriptMergeExcludesHiddenCoordinatorIdCollision()
        await testSessionTranscriptMergeRestoresCurrentRunProviderOccurrence()
        await testResolveMessageForkReturnsNewestStableCheckpoint()
        await testResolveAndForkRoleCollisionAssistantBoundary()
        await testResolveAndForkSameRoleDuplicateAssistantBoundary()
        await testResolveMessageForkMapsLiveSnapshotToCheckpointMessageId()
        await testResolveMessageForkMatchesSparseToolAssistantSnapshot()
        await testResolveMessageForkUsesCheckpointModeForInterruptedToolTail()
        await testResolveAndForkLegacyMessageBeforeFirstMarker()
        await testUnmarkedCheckpointBetweenMarkersIsNotForkable()
        await testResolveMessageForkSkipsHiddenRawTailCheckpoint()
        await testForkWaitsForQueuedRendererThreadMutations()
        await testQueuedRendererPersistenceRejectsSameIdReplacement()
        await testForkThreadCopiesHistoricalForkableCheckpoints()
        await testForkedBranchesRemainIndependentWhenForkedAgain()
      } finally {
        restoreMigrationParser()
      }
    })
  } finally {
    requireElectron.cache[electronPath]!.exports = previousElectron
  }
  console.log("thread-fork-handler.spec.ts passed")
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
