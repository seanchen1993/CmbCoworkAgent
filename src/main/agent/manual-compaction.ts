import { isDeepStrictEqual } from "node:util"
import { coerceMessageLikeToMessage, type BaseMessageLike } from "@langchain/core/messages"
import {
  copyCheckpoint,
  maxChannelVersion,
  uuid6,
  type BaseCheckpointSaver,
  type CheckpointMetadata,
  type CheckpointTuple
} from "@langchain/langgraph-checkpoint"
import {
  FORK_DURABLE_TAIL_KEY,
  checkpointHasPendingGraphWork,
  getForkBoundaryMarker,
  readForkDurableTail,
  readSoleModelRequestError
} from "../../shared/checkpoint-forkability"
import { checkpointEndsWithAssistantToolCalls, checkpointHasInterrupt } from "../../shared/checkpoint-transcript"
import {
  prepareManualCompaction,
  type CmbSummarizationMiddlewareOptions
} from "./context-summarization-middleware"
import type { LocalSandbox } from "./local-sandbox"

export type ManualCompactionOptions = CmbSummarizationMiddlewareOptions & {
  backend: Pick<LocalSandbox, "stageInternalArtifact">
}

function isIdleCheckpoint({ checkpoint, metadata, pendingWrites }: CheckpointTuple): boolean {
  return metadata?.source !== "input" && !pendingWrites?.length &&
    !checkpointHasInterrupt(checkpoint) && !checkpointHasPendingGraphWork(checkpoint) &&
    !checkpointEndsWithAssistantToolCalls(checkpoint)
}

function compactionMetadata(tuple: CheckpointTuple, checkpointId: string): CheckpointMetadata {
  // This is the same turn with a new checkpoint, not a new completion boundary.
  const boundary = getForkBoundaryMarker(tuple)
  const tail = readForkDurableTail(tuple.metadata)
  return {
    source: "update",
    step: (tuple.metadata?.step ?? 0) + 1,
    parents: tuple.metadata?.parents ?? {},
    ...(boundary && { cmb_fork_boundary: { ...boundary, checkpointId } }),
    ...(tail && { [FORK_DURABLE_TAIL_KEY]: tail })
  }
}

/** The caller owns the thread mutation lock until the new snapshot has been committed. */
export async function compactIdleThread(
  saver: BaseCheckpointSaver,
  threadId: string,
  instructions: string,
  signal: AbortSignal,
  options: () => Promise<ManualCompactionOptions>,
  assertCurrent?: () => void
): Promise<"completed" | "empty"> {
  signal.throwIfAborted()
  const config = { configurable: { thread_id: threadId, checkpoint_ns: "" } }
  const tuple = await saver.getTuple(config)
  if (!tuple) return "empty"
  const { checkpoint, pendingWrites } = tuple
  const modelError = readSoleModelRequestError(tuple)
  if (!modelError && !isIdleCheckpoint(tuple))
    throw new Error("会话有尚未结束的操作，请处理后再压缩。")
  const state = checkpoint.channel_values
  if (!Array.isArray(state.messages) || !state.messages.length) return "empty"
  const messages = state.messages.map((message) =>
    coerceMessageLikeToMessage(message as BaseMessageLike)
  )
  const settings = await options()
  assertCurrent?.()
  const prepared = await prepareManualCompaction(settings, state, messages, instructions, signal)
  if (!prepared) return "empty"

  const verify = async () => {
    signal.throwIfAborted()
    const latest = await saver.getTuple(config)
    signal.throwIfAborted()
    if (
      latest?.checkpoint.id !== checkpoint.id ||
      !isDeepStrictEqual(latest.pendingWrites ?? [], pendingWrites ?? []) ||
      (modelError ? readSoleModelRequestError(latest) !== modelError : !isIdleCheckpoint(latest))
    )
      throw new Error("会话内容已变化，请重新压缩。")
    assertCurrent?.()
  }

  const next = copyCheckpoint(checkpoint)
  const currentVersion = maxChannelVersion(0, ...Object.values(next.channel_versions))
  if (typeof currentVersion !== "number") throw new Error("暂不支持此会话的检查点版本。")
  const version = saver.getNextVersion(currentVersion)
  const versions = { _summarizationEvent: version, _summarizationSessionId: version }
  const { update, archiveContent } = prepared
  // Keep the failed call and its error on the original checkpoint for diagnostics.
  // The next user turn must not replay its pending model trigger.
  if (modelError) delete next.channel_values["branch:to:model_request"]
  Object.assign(next.channel_values, update)
  Object.assign(next.channel_versions, versions)

  await verify()
  const rollback = await settings.backend
    .stageInternalArtifact(update._summarizationEvent.filePath, archiveContent)
    .catch((cause: unknown) => {
      throw new Error("无法保存会话历史，本次压缩未生效。", { cause })
    })
  let committing = false
  try {
    await verify()
    next.id = uuid6(-2)
    next.ts = new Date().toISOString()
    const metadata = compactionMetadata(tuple, next.id)
    committing = true
    await saver.put(tuple.config, next, metadata, versions)
  } catch (error) {
    // SqlJsSaver may fail during pruning after the transaction has committed.
    // Never remove a transcript referenced by an already published checkpoint.
    if (committing) {
      const saved = await saver.getTuple({
        configurable: { ...config.configurable, checkpoint_id: next.id }
      })
      if (
        saved?.checkpoint.channel_values._summarizationSessionId === update._summarizationSessionId
      )
        return "completed"
    }
    await rollback().catch((cause) => console.warn("[Compaction] Failed to discard archive", cause))
    throw error
  }
  return "completed"
}
