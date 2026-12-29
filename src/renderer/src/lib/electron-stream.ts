import type { Message } from "@langchain/langgraph-sdk"
import type { UseStreamCustom, UseStreamTransport } from "@langchain/langgraph-sdk/react"
import {
  MessageTupleManager,
  StreamManager,
  toMessageDict,
  type EventStreamEvent
} from "@langchain/langgraph-sdk/ui"
import { extractVisibleReasoning } from "../../../shared/model-reasoning"
import { replaceLiveStreamMessageId, type LiveStreamMessage } from "./live-stream-messages"
import { captureModelRetryBaseline, hasModelRetryProgress, hasNewRetryToolCall, type RetryBaseline } from "./model-retry-indicator"

type StreamValues = Record<string, unknown>
type SubmitOptions = NonNullable<Parameters<UseStreamCustom<StreamValues>["submit"]>[1]> & {
  /** Keep compact work attribution for the lifetime of this submission. */
  trackCompactOutcome?: boolean
  /** Renderer transcript anchor for a submitted prompt whose transport has no hook turn ID. */
  visibleUserMessageId?: string
  onPromptAccepted?: (workspacePath?: string) => void
  /** The optional ID identifies the visible work affected by the failure. */
  onSubmitError?: (error: unknown, userMessageId?: string) => void
  /** The image outbox learns the durable outcome after the stream closes. */
  onCompactWorkFinished?: (userMessageId: string | undefined) => void
}
type AssistantSnapshot = Extract<Message, { type: "ai" }> & { id: string }

export interface ElectronStreamOptions {
  transport: UseStreamTransport & { readonly protectedStream?: AbortSignal }
  threadId: string
  onTurnStart?: () => void
  compactOutcomeEnabled?: () => boolean
  onCustomEvent?: (data: unknown) => void
  onError?: (error: unknown, userMessageId?: string) => void
}

const EMPTY_MESSAGES: Message[] = []

function hasVisibleAssistantWork(message: Message): boolean {
  if (message.type === "tool") return true
  if (message.type !== "ai") return false
  return Boolean(message.tool_calls?.length) ||
    (typeof message.content === "string"
      ? /\S/.test(message.content)
      : Array.isArray(message.content) && message.content.some(
        (block) => block?.type === "text" && typeof block.text === "string" && /\S/.test(block.text)
      )) ||
    /\S/.test(extractVisibleReasoning(message))
}

function findToolRequestReplacedByResults(
  previous: readonly Message[],
  incoming: readonly Message[]
): string | undefined {
  // An incremental values frame can begin at its first tool result. Match it
  // to the exact visible request before the frame displaces that request.
  if (incoming[0]?.type !== "tool") return undefined
  const callIds = new Set(incoming.flatMap((message) => message.type === "tool" ? [message.tool_call_id] : []))
  return previous.findLast((message) =>
    message.type === "ai" && message.tool_calls?.some((call) => call.id && callIds.has(call.id))
  )?.id
}

function resolveGuidedWorkUserMessageId(
  messages: readonly Message[],
  initialUserId: string,
  guideId: string,
  workUserIds: ReadonlySet<string>,
  tuples: MessageTupleManager,
  initialToolRequestId?: string
): string {
  const guideIndex = messages.findLastIndex((message) => message.type === "human" && message.id === guideId)
  if (guideIndex === -1) return guideId
  const workIndex = messages.findLastIndex(hasVisibleAssistantWork)
  if (workIndex >= guideIndex) return guideId
  if (workIndex === -1) return initialToolRequestId ? initialUserId : guideId
  for (let index = workIndex - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type === "human") {
      return message.id && workUserIds.has(message.id) ? message.id : guideId
    }
  }
  // The stream can omit its initial prompt and replace its request with the
  // first result. Either that exchange or a live chunk proves ownership.
  return initialToolRequestId || tuples.get(messages[workIndex].id)?.chunk ? initialUserId : guideId
}

function sanitizeSnapshotMessages(messages: unknown[]): Message[] {
  const isMessage = (message: unknown): message is Message =>
    message !== null &&
    typeof message === "object" &&
    !Array.isArray(message) &&
    "id" in message &&
    typeof message.id === "string" &&
    message.id.length > 0
  // findIndex visits holes; filter alone would hide whether the wire was malformed.
  if (messages.findIndex((message) => !isMessage(message)) < 0) return messages as Message[]
  const valid = messages.filter(isMessage)
  console.warn("[ElectronStream] Ignored invalid snapshot entries", messages.length - valid.length)
  return valid
}

/** SDK 1.8 keeps tuple indexes across values snapshots. Validate against the
 * current frame, with a lazy ID index for snapshot replacements. Token updates
 * read only the affected slot and retain all stable prefix object references.
 * Keep chunk buffers across ordinary snapshots: our transport emits deltas and
 * values can be partial/lagging. Only an explicit retry or new run resets them.
 */
class SnapshotMessageTupleManager extends MessageTupleManager {
  private frame: Message[] = EMPTY_MESSAGES
  private indexes: Map<string, number> | null = null
  private writtenId: string | null = null
  private authoritativeContentIds = new Set<string>()

  readFrame(frame: Message[]): Message[] {
    if (frame !== this.frame) {
      this.frame = frame
      this.indexes = null
    }
    return frame
  }

  commitFrame(frame: Message[]): void {
    if (this.writtenId && this.authoritativeContentIds.has(this.writtenId)) {
      const index = super.get(this.writtenId)?.index
      if (index !== undefined && frame[index]?.id === this.writtenId) {
        // Keep subsequent chunks at the same authority as the replacement;
        // otherwise the live merger would permanently prefer the old snapshot.
        const prioritized = { ...frame[index], content_priority: 1 }
        frame[index] = prioritized
      }
    }
    if (frame.length < this.frame.length) {
      this.indexes = null
    } else if (this.writtenId && this.indexes) {
      const index = super.get(this.writtenId)?.index
      if (index !== undefined) this.indexes.set(this.writtenId, index)
    }
    this.frame = frame
    this.writtenId = null
  }

  replaceAssistantContent(frame: Message[], snapshot: AssistantSnapshot): Message[] {
    // The transport owns canonical IDs. A malformed snapshot must never replace
    // another role's tuple, even when that message is absent from a partial frame.
    if (frame.some((message) => message.id === snapshot.id && message.type !== "ai")) return frame
    const index = frame.findIndex((message) => message.id === snapshot.id && message.type === "ai")
    const tuple = super.get(snapshot.id)
    if (tuple?.chunk && tuple.chunk.getType() !== "ai") return frame
    const merged = {
      ...(index >= 0 ? frame[index] : undefined),
      // An ordinary values frame may have omitted this message. Its buffered
      // tool arguments still belong to the run and must survive a text rewrite.
      ...(tuple?.chunk ? toMessageDict(tuple.chunk) : undefined),
      ...snapshot
    }
    // Use the public SDK converter through a fresh manager, then replace only
    // this tuple's seed. Clearing all tuples would lose interleaved tool streams.
    const seed = new MessageTupleManager()
    if (Object.hasOwn(snapshot, "tool_calls"))
      delete (merged as { tool_call_chunks?: unknown }).tool_call_chunks
    seed.add(merged, undefined)
    if (tuple) tuple.chunk = seed.get(snapshot.id)?.chunk
    else super.add(merged, undefined)
    this.authoritativeContentIds.add(snapshot.id)
    const messages = frame.slice()
    const replacement = { ...merged, content_priority: 1 }
    if (index >= 0) messages[index] = replacement
    else messages.push(replacement)
    return messages
  }

  /** Rekey both the cumulative frame and the SDK chunk seed at a steer boundary.
   * Rekeying only ThreadContext leaves the provider row in subsequent frames. */
  renameAssistant(
    frame: Message[],
    fromId: string,
    toId: string,
    providerSourceId?: string,
    providerOccurrence?: number
  ): Message[] {
    if (!fromId || !toId || fromId === toId) return frame
    const source = frame.find((message) => message.id === fromId)
    const target = frame.find((message) => message.id === toId)
    const sourceTuple = super.get(fromId)
    const targetTuple = super.get(toId)
    if (
      (source && source.type !== "ai") ||
      (target && target.type !== "ai") ||
      (sourceTuple?.chunk && sourceTuple.chunk.getType() !== "ai") ||
      (targetTuple?.chunk && targetTuple.chunk.getType() !== "ai")
    )
      return frame
    const renamed = replaceLiveStreamMessageId(
      frame as LiveStreamMessage[],
      fromId,
      toId,
      providerSourceId,
      providerOccurrence
    ) as Message[]
    const replacement = renamed.find((message) => message.id === toId)
    if (replacement) {
      const seed = new MessageTupleManager()
      seed.add(replacement, targetTuple?.metadata ?? sourceTuple?.metadata)
      this.chunks[toId] = seed.get(toId)!
      delete this.chunks[fromId]
      if (this.authoritativeContentIds.delete(fromId)) this.authoritativeContentIds.add(toId)
    }
    this.indexes = null
    this.writtenId = null
    return renamed
  }

  override get(id: string | null | undefined, defaultIndex?: number) {
    const tuple = super.get(id)
    if (!tuple || id == null || defaultIndex == null) return tuple
    if (tuple.index === undefined || this.frame[tuple.index]?.id !== id) {
      if (!this.indexes) {
        this.indexes = new Map()
        this.frame.forEach((message, index) => {
          if (message?.id) this.indexes!.set(message.id, index)
        })
      }
      tuple.index = this.indexes.get(id) ?? this.frame.length
    }
    this.writtenId = id
    return tuple
  }

  override clear(): void {
    super.clear()
    this.frame = EMPTY_MESSAGES
    this.indexes = null
    this.writtenId = null
    this.authoritativeContentIds.clear()
  }
}

type StreamCallbacks = Pick<ElectronStreamOptions, "onTurnStart" | "onCustomEvent" | "onError">

/** The app uses a fixed thread and custom IPC transport, not the SDK's HTTP
 * history/branch hook. Keep its streaming engine and callbacks, while owning
 * the snapshot boundary through public SDK APIs (no node_modules patch).
 */
export function createElectronStream(options: ElectronStreamOptions) {
  let callbacks: StreamCallbacks = options
  const tuples = new SnapshotMessageTupleManager()
  const manager = new StreamManager<StreamValues>(tuples, { throttle: false })
  let authoritativeOrder: Array<string | undefined> = []
  let messageOrderRevision = 0
  type ActiveSubmission = {
    startedCompact: boolean
    visibleUserMessageId?: string
    workUserMessageIds?: ReadonlySet<string>
    stopRequested?: boolean
    stoppedUserMessageId?: string
    stoppedBeforeGuideReplyOrigin?: string
    settled?: Promise<void>
  }
  let activeSubmission: ActiveSubmission | undefined
  const readMessages = (values: StreamValues | null): Message[] =>
    Array.isArray(values?.messages) ? values.messages : EMPTY_MESSAGES

  const submit = async (input: StreamValues | null | undefined, submitOptions?: SubmitOptions) => {
    const turnId = submitOptions?.config?.configurable?.hook_turn_id
    const trackCompactOutcome = submitOptions?.trackCompactOutcome ??
      (typeof turnId === "string" && options.compactOutcomeEnabled?.() === true)
    // A display change may occur after a guide was delivered. Its origin belongs
    // to the submission, independently of the presentation in use when it began.
    const initialUserMessageId = submitOptions?.visibleUserMessageId ?? (typeof turnId === "string" ? turnId : undefined)
    const submission: ActiveSubmission = { visibleUserMessageId: initialUserMessageId, startedCompact: trackCompactOutcome }
    // IPC values can replace the frame with only a tool result. Retain the
    // user segment of each observed assistant row for stop/error attribution.
    let assistantWorkOwners: Map<string, string> | undefined
    let initialToolRequestId: string | undefined
    const rememberAssistantWork = (message: Message, userId = submission.visibleUserMessageId) => {
      if (assistantWorkOwners && userId && message.type === "ai" && message.id &&
          !assistantWorkOwners.has(message.id) && hasVisibleAssistantWork(message)) {
        assistantWorkOwners.set(message.id, userId)
      }
    }
    const getVisibleWorkUserMessageId = (): string | undefined => {
      const { visibleUserMessageId, workUserMessageIds } = submission
      if (!initialUserMessageId || !visibleUserMessageId ||
          visibleUserMessageId === initialUserMessageId || !workUserMessageIds) return visibleUserMessageId
      const owners = new Set(assistantWorkOwners?.values())
      const latestGuidedWork = Array.from(workUserMessageIds).findLast(
        (id) => id !== initialUserMessageId && owners.has(id)
      )
      if (latestGuidedWork) return latestGuidedWork
      return resolveGuidedWorkUserMessageId(
        readMessages(manager.values), initialUserMessageId, visibleUserMessageId, workUserMessageIds,
        tuples, initialToolRequestId
      )
    }
    const getCompactWorkUserMessageId = () =>
      trackCompactOutcome || options.compactOutcomeEnabled?.() ? getVisibleWorkUserMessageId() : undefined
    const settled = manager.start(
      async (signal) => {
        // Reset prior errors when this queued submission actually starts. A
        // loading-state effect can run after a fast failure from this turn.
        callbacks.onTurnStart?.()
        // StreamManager queues submissions. Stop must refer to the one that actually started.
        activeSubmission = initialUserMessageId || trackCompactOutcome ? submission : undefined
        tuples.clear()
        authoritativeOrder = []
        messageOrderRevision++
        const optimistic = submitOptions?.optimisticValues
        manager.setStreamValues(
          typeof optimistic === "function" ? optimistic({}) : (optimistic ?? {})
        )
        const events = await options.transport.stream({
          input,
          context: submitOptions?.context,
          command: submitOptions?.command,
          signal,
          config: {
            ...submitOptions?.config,
            configurable: { thread_id: options.threadId, ...submitOptions?.config?.configurable }
          }
        })
        return (async function* () {
          let retryBaseline: RetryBaseline | undefined
          for await (const transportEvent of events) {
            // ElectronIPCTransport owns the wire conversion. As with the SDK's
            // custom hook, bridge its open event name to StreamManager's union here.
            let event = transportEvent as EventStreamEvent<
              StreamValues,
              Partial<StreamValues>,
              unknown
            >
            const custom =
              event.event === "custom" && event.data && typeof event.data === "object"
                ? (event.data as Record<string, unknown>)
                : undefined
            if (custom?.type === "user_prompt_accepted") {
              if (trackCompactOutcome && submission.visibleUserMessageId && !submission.workUserMessageIds) {
                submission.workUserMessageIds = new Set([submission.visibleUserMessageId])
              }
              submitOptions?.onPromptAccepted?.(typeof custom.workspacePath === "string" ? custom.workspacePath : undefined)
              continue
            }
            if (custom?.type === "current_run_user_injected" && Array.isArray(custom.messages)) {
              // A committed guide establishes an owner even when approval resumed without a prompt ID.
              let workUserMessageIds: Set<string> | undefined
              for (const guide of custom.messages) {
                if (!guide || typeof guide !== "object" || typeof guide.id !== "string" ||
                    !guide.id || typeof guide.content !== "string") continue
                if (!assistantWorkOwners && initialUserMessageId) {
                  // Establish a baseline once, before assigning any work to a guide.
                  assistantWorkOwners = new Map()
                  for (const message of readMessages(manager.values)) rememberAssistantWork(message)
                  if (typeof custom.completedAssistantId === "string" && custom.completedAssistantId) {
                    assistantWorkOwners.set(custom.completedAssistantId, initialUserMessageId)
                  }
                }
                if (!workUserMessageIds) {
                  workUserMessageIds = new Set(submission.workUserMessageIds)
                  if (submission.visibleUserMessageId) workUserMessageIds.add(submission.visibleUserMessageId)
                }
                workUserMessageIds.add(guide.id)
                submission.visibleUserMessageId = guide.id
              }
              if (workUserMessageIds) submission.workUserMessageIds = workUserMessageIds
            }
            if (custom?.type === "repetition_failed") {
              // The failed draft may already be gone. Its latest guide or resume
              // still owns the failure. Keep the admitted prompt id for image receipts.
              const workUserMessageId = submission.visibleUserMessageId
              if (workUserMessageId && workUserMessageId !== custom.userMessageId) {
                yield { event: "custom", data: { ...custom, workUserMessageId } }
                continue
              }
            }
            if (
              custom?.type === "model_retry" &&
              typeof custom.attempt === "number" &&
              typeof custom.maxRetries === "number"
            ) {
              if (custom.phase !== "requesting") {
                retryBaseline = captureModelRetryBaseline(
                  readMessages(manager.values),
                  custom.retryKind === "completion_gate" || custom.retryKind === "repetition"
                )
              } else if (retryBaseline?.completionGate) {
                retryBaseline = undefined
              }
              yield event
              continue
            }
            if (custom?.type === "model_retry_clear") retryBaseline = undefined

            let snapshotProgress = false
            const previousMessages = retryBaseline ? readMessages(manager.values) : undefined
            if (event.event === "values" && event.data && typeof event.data === "object") {
              // IPC also emits todos/workspace-only values; absence of messages
              // means no message update, whereas messages: [] is an explicit reset.
              const data = { ...manager.values, ...event.data }
              if (Array.isArray(event.data.messages)) {
                const messages = sanitizeSnapshotMessages(event.data.messages)
                if (assistantWorkOwners) {
                  const workUserIds = submission.workUserMessageIds
                  let owner = workUserIds && messages.some((message) =>
                    message.type === "human" && message.id && workUserIds.has(message.id)
                  ) ? initialUserMessageId : submission.visibleUserMessageId
                  for (const message of messages) {
                    if (message.type === "human" && message.id && workUserIds?.has(message.id)) owner = message.id
                    rememberAssistantWork(message, owner)
                  }
                } else if (initialUserMessageId && !initialToolRequestId) {
                  initialToolRequestId = findToolRequestReplacedByResults(
                    readMessages(manager.values), messages
                  )
                }
                if (messages.length !== authoritativeOrder.length ||
                    messages.some((message, index) => message.id !== authoritativeOrder[index])) {
                  authoritativeOrder = messages.map((message) => message.id)
                  messageOrderRevision++
                }
                data.messages = messages
              }
              yield { ...event, data }
            } else {
              if (
                custom?.type === "message_id_alias" &&
                custom.role === "assistant" &&
                typeof custom.fromId === "string" &&
                typeof custom.toId === "string"
              ) {
                const { fromId, toId, providerSourceId, providerOccurrence } = custom
                if (fromId === initialToolRequestId) initialToolRequestId = toId
                const workOwner = assistantWorkOwners?.get(fromId)
                if (assistantWorkOwners && workOwner) {
                  assistantWorkOwners.delete(fromId)
                  if (!assistantWorkOwners.has(toId)) assistantWorkOwners.set(toId, workOwner)
                }
                // Let the renderer rekey its accumulator first; the next frame
                // must already carry the same identity, not reintroduce the old one.
                yield event
                const messages = tuples.renameAssistant(
                  readMessages(manager.values),
                  fromId,
                  toId,
                  typeof providerSourceId === "string" ? providerSourceId : undefined,
                  typeof providerOccurrence === "number" ? providerOccurrence : undefined
                )
                // Rekeying an existing reply must not look like new assistant output.
                const previous = retryBaseline?.messages.get(fromId)
                if (previous) retryBaseline?.messages.set(toId, previous)
                manager.setStreamValues({ ...manager.values, messages })
                continue
              }
              if (custom?.type === "stream_retry_reset") {
                tuples.clear()
                if (Array.isArray(custom.discardedMessageIds)) {
                  for (const id of custom.discardedMessageIds) {
                    if (id === initialToolRequestId) initialToolRequestId = undefined
                    if (typeof id === "string") assistantWorkOwners?.delete(id)
                  }
                }
                // Every reset belongs to the latest accepted prompt or guide.
                if (submission.visibleUserMessageId) {
                  event = { event: "custom", data: { ...custom, workUserMessageId: submission.visibleUserMessageId } }
                }
              }
              if (custom?.type === "coordinator_ai_snapshot_message") {
                const snapshot = custom.assistantMessage as Partial<Message> | undefined
                // Reasoning-only snapshots may omit content while still replacing the visible reasoning.
                if (retryBaseline?.completionGate && snapshot?.type === "ai") {
                  snapshotProgress = hasModelRetryProgress(retryBaseline, [snapshot])
                }
                if (
                  snapshot?.type === "ai" &&
                  typeof snapshot.id === "string" &&
                  snapshot.id &&
                  (typeof snapshot.content === "string" ||
                    Array.isArray(snapshot.content) ||
                    typeof (snapshot as { reasoning?: unknown }).reasoning === "string")
                ) {
                  rememberAssistantWork(snapshot as AssistantSnapshot)
                  manager.setStreamValues({
                    ...manager.values,
                    messages: tuples.replaceAssistantContent(
                      readMessages(manager.values),
                      snapshot as AssistantSnapshot
                    )
                  })
                }
              }
              if (event.event === "messages") rememberAssistantWork(event.data[0])
              yield event
            }
            if (retryBaseline) {
              // The SDK has applied the frame by the time the generator resumes.
              const messages = readMessages(manager.values)
              const toolCallStarted = custom?.type === "tool_call" && typeof custom.messageId === "string" &&
                Array.isArray(custom.tool_calls) && hasNewRetryToolCall(retryBaseline, custom.messageId, custom.tool_calls)
              if (snapshotProgress || toolCallStarted || (messages !== previousMessages && hasModelRetryProgress(retryBaseline, messages))) {
                retryBaseline = undefined
                yield { event: "custom", data: { type: "model_retry_clear" } }
              }
            }
          }
        })()
      },
      {
        initialValues: {},
        getMessages: (values) => tuples.readFrame(readMessages(values)),
        setMessages: (values, messages) => {
          tuples.commitFrame(messages)
          return { ...values, messages }
        },
        callbacks: { onCustomEvent: (data) => callbacks.onCustomEvent?.(data) },
        onSuccess: () => undefined,
        onFinish: () => {
          submitOptions?.onCompactWorkFinished?.(getCompactWorkUserMessageId())
          if (!submission.stopRequested) return
          // Resolve with this submission's drained frame before a queued successor replaces it.
          submission.stoppedUserMessageId = getVisibleWorkUserMessageId()
          if (submission.stoppedUserMessageId !== submission.visibleUserMessageId) {
            submission.stoppedBeforeGuideReplyOrigin = initialUserMessageId
          }
        },
        onError: (error) => {
          const userMessageId = getCompactWorkUserMessageId()
          const reportError = submitOptions?.onSubmitError ?? callbacks.onError
          if (userMessageId) reportError?.(error, userMessageId)
          else reportError?.(error)
        }
      }
    )
    if (!initialUserMessageId && !trackCompactOutcome) return settled
    submission.settled = settled
    await settled.finally(() => {
      if (activeSubmission === submission) activeSubmission = undefined
    })
  }

  const stop = async (cancel?: () => Promise<unknown>) => {
    // Main flushes the retained draft or sends stream_retry_reset before
    // acknowledging Stop. Keep this subscription until that ordering point.
    const pending = options.transport.protectedStream
    if (pending && cancel) {
      await cancel().catch(() => {})
      if (options.transport.protectedStream !== pending) return
    }
    await manager.stop({}, {})
  }
  return {
    subscribe: manager.subscribe,
    setCallbacks(next: StreamCallbacks) {
      callbacks = next
    },
    getSnapshot: manager.getSnapshot,
    get messages() {
      return readMessages(manager.values)
    },
    get messageOrderRevision() {
      return messageOrderRevision
    },
    get values() {
      return manager.values ?? {}
    },
    get isLoading() {
      return manager.isLoading
    },
    get error() {
      return manager.error
    },
    getActiveUserMessageId: () => manager.isLoading && activeSubmission &&
      (activeSubmission.startedCompact || options.compactOutcomeEnabled?.())
      ? activeSubmission.visibleUserMessageId : undefined,
    getActiveWorkUserMessageIds: () => manager.isLoading ? activeSubmission?.workUserMessageIds : undefined,
    submit,
    stop,
    stopWithOutcome: async (
      onStoppedBeforeGuideReply?: (id: string, originId: string) => void,
      cancel?: () => Promise<unknown>
    ) => {
      const submission = manager.isLoading ? activeSubmission : undefined
      if (submission) submission.stopRequested = true
      await stop(cancel)
      // The transport drains durable prompt/steer receipts queued before abort.
      await submission?.settled?.catch(() => {})
      if (submission?.stoppedBeforeGuideReplyOrigin && submission.stoppedUserMessageId) {
        onStoppedBeforeGuideReply?.(submission.stoppedUserMessageId, submission.stoppedBeforeGuideReplyOrigin)
      }
      return submission?.stoppedUserMessageId ?? submission?.visibleUserMessageId
    },
    clear: manager.clear
  }
}
