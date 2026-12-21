export interface StreamToolCallSnapshot {
  id: string
  name?: string
  args?: Record<string, unknown>
}

export interface StreamToolCallChunk {
  id?: string
  name?: string
  args?: string
  index?: number
  contentMode: "delta" | "snapshot" | "auto"
}

interface AccumulatedToolCall {
  id: string
  name: string
  argsText: string
  args?: Record<string, unknown>
  jsonState: JsonStructureState
  parsedArgsTextLength?: number
}

export interface StreamToolCallAccumulatorState {
  /**
   * Legacy seed buffers kept for structural compatibility with existing callers.
   * `accumulateStreamToolCallChunks` drains them once and retains only compact
   * per-tool state internally, so these arrays no longer grow with the stream.
   */
  snapshots: StreamToolCallSnapshot[]
  chunks: StreamToolCallChunk[]
}

interface JsonStructureState {
  depth: number
  inString: boolean
  escaped: boolean
  started: boolean
  complete: boolean
  invalid: boolean
}

interface IncrementalToolCallState {
  callsById: Map<string, AccumulatedToolCall>
  callsByIndex: Map<number, AccumulatedToolCall>
}

const incrementalAccumulatorStates = new WeakMap<
  StreamToolCallAccumulatorState,
  IncrementalToolCallState
>()

export function streamToolCallContentModeFromMessageMode(
  messageMode: "delta" | "snapshot"
): StreamToolCallChunk["contentMode"] {
  // AIMessageChunk identifies message-content semantics, not whether a provider
  // emits tool args as deltas or cumulative chunks. Keep that case ambiguous.
  return messageMode === "snapshot" ? "snapshot" : "auto"
}

function hasUsefulArgs(args: unknown): args is Record<string, unknown> {
  return !!args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length > 0
}

function createJsonStructureState(): JsonStructureState {
  return {
    depth: 0,
    inString: false,
    escaped: false,
    started: false,
    complete: false,
    invalid: false
  }
}

/**
 * Track just enough JSON structure to know when parsing can possibly succeed.
 * Large tool arguments commonly arrive one small fragment at a time. Calling
 * JSON.parse after every fragment scans the whole accumulated string and turns
 * a large write_file/edit_file call into quadratic main-process work.
 */
function scanJsonStructure(state: JsonStructureState, fragment: string): void {
  for (const character of fragment) {
    if (state.invalid) return

    if (state.complete) {
      if (!/\s/.test(character)) state.invalid = true
      continue
    }

    if (!state.started) {
      if (/\s/.test(character)) continue
      if (character !== "{" && character !== "[") {
        state.invalid = true
        continue
      }
      state.started = true
      state.depth = 1
      continue
    }

    if (state.inString) {
      if (state.escaped) {
        state.escaped = false
      } else if (character === "\\") {
        state.escaped = true
      } else if (character === '"') {
        state.inString = false
      }
      continue
    }

    if (character === '"') {
      state.inString = true
    } else if (character === "{" || character === "[") {
      state.depth += 1
    } else if (character === "}" || character === "]") {
      state.depth -= 1
      if (state.depth < 0) {
        state.invalid = true
      } else if (state.depth === 0) {
        state.complete = true
      }
    }
  }
}

function createAccumulatedToolCall(id: string, name: string = ""): AccumulatedToolCall {
  return {
    id,
    name,
    argsText: "",
    jsonState: createJsonStructureState()
  }
}

function replaceArgsText(call: AccumulatedToolCall, argsText: string): void {
  call.argsText = argsText
  call.jsonState = createJsonStructureState()
  call.parsedArgsTextLength = undefined
  scanJsonStructure(call.jsonState, argsText)
}

function appendArgsText(call: AccumulatedToolCall, fragment: string): void {
  call.argsText = appendStreamToolCallArgs(call.argsText, fragment)
  scanJsonStructure(call.jsonState, fragment)
}

function applyArgsChunk(call: AccumulatedToolCall, chunk: StreamToolCallChunk): void {
  if (typeof chunk.args !== "string" || chunk.args.length === 0) return

  const current = call.argsText
  const next = chunk.args

  if (chunk.contentMode === "snapshot") {
    if (next === current) return
    if (current && next.startsWith(current)) {
      appendArgsText(call, next.slice(current.length))
    } else {
      replaceArgsText(call, next)
    }
    return
  }

  if (chunk.contentMode === "delta") {
    appendArgsText(call, next)
    return
  }

  if (current && next.length > current.length && next.startsWith(current)) {
    appendArgsText(call, next.slice(current.length))
    return
  }

  // An identical complete object is an unambiguous cumulative replay. An
  // identical incomplete fragment can still be legitimate delta data, so it
  // must be appended exactly as before.
  if (next === current && call.parsedArgsTextLength === current.length) return
  appendArgsText(call, next)
}

function parseCompletedArgs(call: AccumulatedToolCall): void {
  if (
    !call.argsText ||
    !call.jsonState.complete ||
    call.jsonState.invalid ||
    call.parsedArgsTextLength === call.argsText.length
  ) {
    return
  }

  try {
    const parsed = JSON.parse(call.argsText)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      call.args = parsed as Record<string, unknown>
      call.parsedArgsTextLength = call.argsText.length
    }
  } catch {
    // Balanced braces are only a cheap parse gate, not a full JSON validator.
    // Keep the most recent complete snapshot if the payload is malformed.
  }
}

function applyToolCallUpdates(
  state: IncrementalToolCallState,
  snapshots: readonly StreamToolCallSnapshot[],
  chunks: readonly StreamToolCallChunk[],
  watchTask = false
): Set<AccumulatedToolCall> | undefined {
  let changed: Set<AccumulatedToolCall> | undefined
  snapshots.forEach((snapshot, index) => {
    if (!snapshot?.id) return
    const call = state.callsById.get(snapshot.id) ?? createAccumulatedToolCall(snapshot.id)
    state.callsByIndex.set(index, call)
    if (snapshot.name) call.name = snapshot.name
    if (hasUsefulArgs(snapshot.args)) call.args = snapshot.args
    state.callsById.set(snapshot.id, call)
  })

  for (const chunk of chunks) {
    if (watchTask && chunk.id && (typeof chunk.id !== "string" || chunk.id.trim() !== chunk.id)) continue
    const index = typeof chunk.index === "number" ? chunk.index : undefined
    const indexed = index === undefined ? undefined : state.callsByIndex.get(index)
    const id = chunk.id || indexed?.id
    // A task name can precede its ID. Keep that fragment in its existing slot
    // but never publish or assign it a synthetic tool ID.
    if (!id && !(watchTask && index !== undefined && (chunk.name === "task" || indexed))) continue
    const call = (id ? state.callsById.get(id) : undefined) ??
      (indexed && !indexed.id ? indexed : createAccumulatedToolCall(id ?? ""))
    if (index !== undefined) state.callsByIndex.set(index, call)
    const wasTask = watchTask && !!call.id && call.name === "task"
    const wasComplete = !!call.args
    if (wasTask && call.args) continue
    if (id && !call.id) call.id = id
    if (chunk.name) call.name = chunk.name
    applyArgsChunk(call, chunk)
    parseCompletedArgs(call)
    if (!id) continue
    // Preview task identities immediately and each sibling once its arguments close.
    if (watchTask && ((call.name === "task" && !wasTask) || (call.name && call.args && !wasComplete))) {
      changed ??= new Set()
      changed.add(call)
    }
    state.callsById.set(id, call)
  }
  return changed
}

function materializeToolCalls(
  calls: Iterable<AccumulatedToolCall>
): Array<{ id: string; name: string; args: Record<string, unknown> }> {
  return [...calls].map((call) => ({
    id: call.id,
    name: call.name,
    args: call.args ?? {}
  }))
}

export function appendStreamToolCallArgs(existing: string, nextChunk: string): string {
  return `${existing}${nextChunk}`
}

/** Shared live/durable policy for explicit deltas, snapshots, and ambiguous provider chunks. */
export function mergeStreamToolCallArgs(
  accumulated: string,
  chunk: string,
  contentMode: "delta" | "snapshot" | "auto" = "auto"
): string {
  if (contentMode === "snapshot") return chunk
  // AIMessageChunk tool_call_chunks are deltas. Append them byte-for-byte: a
  // repeated boundary can be legitimate data ("bana" + "nana"), so overlap
  // inference would silently corrupt the JSON argument value.
  if (contentMode === "delta") return appendStreamToolCallArgs(accumulated, chunk)
  // Provider chunks without an explicit mode keep only unambiguous cumulative
  // cases: prefix growth or a repeated complete JSON object. Everything else
  // fails closed as delta bytes.
  if (accumulated && chunk.length > accumulated.length && chunk.startsWith(accumulated)) {
    return chunk
  }
  if (chunk === accumulated) {
    try {
      const parsed = JSON.parse(chunk)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return accumulated
    } catch {
      // An incomplete identical fragment can be legitimate delta data.
    }
  }
  return appendStreamToolCallArgs(accumulated, chunk)
}

/** Rebuild complete tool calls from ordered message-mode snapshots and chunks. */
export function mergeStreamToolCallChunks(
  snapshots: readonly StreamToolCallSnapshot[],
  chunks: readonly StreamToolCallChunk[]
): Array<{ id: string; name: string; args: Record<string, unknown> }> {
  const state: IncrementalToolCallState = {
    callsById: new Map(),
    callsByIndex: new Map()
  }
  applyToolCallUpdates(state, snapshots, chunks)
  return materializeToolCalls(state.callsById.values())
}

/**
 * Incrementally retain one compact state per tool call across debounce flushes.
 * Raw history is deliberately not retained: replaying it on every fragment was
 * quadratic and caused large file edits to block Electron's main process.
 */
export function accumulateStreamToolCallChunks(
  state: StreamToolCallAccumulatorState,
  snapshots: readonly StreamToolCallSnapshot[],
  chunks: readonly StreamToolCallChunk[],
  taskPreview = false
): ReturnType<typeof mergeStreamToolCallChunks> {
  let incrementalState = incrementalAccumulatorStates.get(state)
  if (!incrementalState) {
    incrementalState = {
      callsById: new Map(),
      callsByIndex: new Map()
    }
    incrementalAccumulatorStates.set(state, incrementalState)
    applyToolCallUpdates(incrementalState, state.snapshots, state.chunks)
    state.snapshots.length = 0
    state.chunks.length = 0
  }

  const changed = applyToolCallUpdates(incrementalState, snapshots, chunks, taskPreview)
  if (taskPreview) return changed ? materializeToolCalls(changed) : []
  return materializeToolCalls(incrementalState.callsById.values())
}
