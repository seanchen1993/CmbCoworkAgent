import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from "@langchain/core/messages"
import type { DynamicStructuredTool } from "@langchain/core/tools"
import type {
  CanvasContextDocument, CanvasLayoutDiagnostic, CanvasRunProgress, CanvasScenario
} from "../../../../shared/design-canvas"
import type { CanvasLayoutPlan, CanvasPlanningProfile, CanvasViewPlan } from "../../../../shared/design-canvas-plan"
import { isContextCompactionStreamPayload } from "../../../../shared/context-compaction-events"
import {
  extractDesignModelReasoning, extractDesignPublicText, DESIGN_LIVE_TOOL_CALL_LIMIT, type CanvasToolCallProgress
} from "../../../../shared/design-live-output"
import { createDesignProgressNormalizer, type DesignRunEvent } from "../../../../shared/managed-design-session"
import {
  readStreamMessageWireMode, STREAM_MESSAGE_REASONING_MODE_KEY, STREAM_TOOL_CALL_ARGS_MODE_KEY, type StreamMessageWireMode
} from "../../../../shared/stream-message-wire-mode"
import { DesignContextError } from "../context-meter"
import {
  canvasModelToolNames, canvasToolProgressArgs, createCanvasAgentTools, type CanvasAgentAccess
} from "./agent-tools"
import { buildCanvasPrompt, inferCanvasScenario } from "./canvas-prompt"
import { createCanvasDocumentStore } from "./context-documents"
import { checkCanvasLayout, scanCanvasLayout } from "./layout-check"
import { createCanvasReferenceReader, createCanvasVisionContext, type CanvasReferenceReader } from "./vision"

interface CanvasExecutionOptions {
  runId: string
  access: CanvasAgentAccess
  signal: AbortSignal
  vision: boolean
  prompt: string
  resolveImage?: (assetId: string) => Promise<Uint8Array>
  documents?: readonly CanvasContextDocument[]
  referenceImage?: { base64: string; mimeType: "image/webp" }
  referenceImages?: Array<{ base64: string; mimeType: "image/webp" }>
  referenceReader?: CanvasReferenceReader
  continuation?: CanvasRunProgress
  resume?: boolean
  scenario?: CanvasScenario
  preferences?: string | readonly string[]
  designSystemContext?: string
  planningProfile?: CanvasPlanningProfile
  emit: (event: DesignRunEvent) => void
  stream: (options: {
    systemPrompt: string
    tools: DynamicStructuredTool[]
    allowedToolNames: string[]
    vision?: ReturnType<typeof createCanvasVisionContext>
    signal: AbortSignal
  }) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>
}

interface CanvasModelRound {
  scope: string
  messageId?: string
  step?: number
  started?: boolean
  receivedText?: boolean
  completed?: boolean
}

function projectCanvasToolChunks(chunks: unknown, toolNames: ReadonlySet<string>): CanvasToolCallProgress[] {
  if (!Array.isArray(chunks)) return []
  return chunks.slice(0, DESIGN_LIVE_TOOL_CALL_LIMIT).flatMap((chunk, index) => {
    if (!chunk || typeof chunk !== "object") return []
    if (chunk.name && !toolNames.has(chunk.name)) return []
    return [{
      index: Number.isSafeInteger(chunk.index) && chunk.index >= 0 ? chunk.index : undefined,
      position: index,
      id: typeof chunk.id === "string" && chunk.id.length <= 256 ? chunk.id : undefined,
      name: typeof chunk.name === "string" && chunk.name ? chunk.name : undefined,
      argumentChars: typeof chunk.args === "string" ? chunk.args.length : undefined,
      argumentMode: readStreamMessageWireMode(chunk[STREAM_TOOL_CALL_ARGS_MODE_KEY]) ?? "delta"
    }]
  })
}

function isInternalCanvasMessage(message: AIMessage): boolean {
  const source = message.additional_kwargs?.lc_source
  return typeof source === "string" && source.startsWith("summarization")
}

export async function executeCanvasAgent(options: CanvasExecutionOptions) {
  const signal = AbortSignal.any([options.access.signal, options.signal])
  const initialRefUrls = options.vision && !options.continuation?.referenceObserved
    ? (options.referenceImages?.length ? options.referenceImages : options.referenceImage ? [options.referenceImage] : [])
        .map(image => `data:${image.mimeType};base64,${image.base64}`)
    : []
  const referenceReader = options.vision
    ? options.referenceReader ?? (options.referenceImage ? createCanvasReferenceReader(options.referenceImage) : undefined)
    : undefined
  const vision = options.vision ? createCanvasVisionContext(initialRefUrls, referenceReader,
    () => options.emit({ type: "canvas_reference_observed" })) : undefined
  const documentStore = options.documents?.length ? createCanvasDocumentStore(options.documents) : undefined
  try {
    signal.throwIfAborted()
    const selection = await options.access.inspect({ kind: "selection" }, signal)
    const layout = await options.access.inspect({ kind: "layout" }, signal)
    const state = await options.access.inspect({ kind: "state" }, signal)
    signal.throwIfAborted()
    if (("status" in selection && selection.status === "unavailable") ||
      ("status" in layout && layout.status === "unavailable") ||
      ("status" in state && state.status === "unavailable")) throw new Error("当前画布不可用")

    let plannedSections = options.continuation?.sections?.length ? [...options.continuation.sections] : undefined
    const completedSections = new Set<string>(options.continuation?.completedSections ?? [])
    let viewPlan: CanvasViewPlan | undefined = options.continuation?.viewPlan
    let layoutPlan: CanvasLayoutPlan | undefined = options.continuation?.layoutPlan
    let attemptedEdit = false
    let latestRevision = "pageId" in layout ? layout.revision : options.continuation?.latestRevision ?? 0
    const startRevision = latestRevision
    let lastLayoutCheck: { revision: number; complete: boolean; diagnostics: CanvasLayoutDiagnostic[] } | undefined
    const hasActiveSelection = "selection" in selection && Boolean(selection.selection?.length)
    const existingArtboardCount = "artboardCount" in state ? state.artboardCount ?? 0 : 0
    const requiresInitialViewPlan = options.planningProfile === "requirement-prototype" && existingArtboardCount === 0

    const trackedAccess: CanvasAgentAccess = {
      ...options.access,
      applyBatch: async (batch, batchSignal, runId) => {
        attemptedEdit = true
        const result = await options.access.applyBatch(batch, batchSignal, runId)
        if (result.status === "committed") {
          latestRevision = Math.max(latestRevision, result.revision)
          if (batch.sectionId) completedSections.add(batch.sectionId)
        }
        return result
      }
    }

    const tools = createCanvasAgentTools({
      access: trackedAccess,
      runId: options.runId,
      signal,
      vision,
      resolveImage: options.resolveImage,
      documents: documentStore,
      planningProfile: options.planningProfile,
      requiresInitialViewPlan,
      hasActiveSelection,
      pageId: "pageId" in state ? state.pageId : undefined,
      initialViewPlan: viewPlan,
      initialLayoutPlan: layoutPlan,
      completedSections: () => completedSections,
      onViewPlan: (plan) => {
        if (viewPlan && JSON.stringify(viewPlan) === JSON.stringify(plan)) return false
        viewPlan = plan
        plannedSections = plan.items.map((item) => item.id)
        options.emit({ type: "canvas_view_plan", canvasViewPlan: plan, canvasSections: plannedSections })
        return true
      },
      onLayoutPlan: (plan) => {
        layoutPlan = plan
        options.emit({ type: "canvas_layout_plan", canvasLayoutPlan: plan })
        return true
      },
      onPlan: (sections, referenceNotes) => {
        if (plannedSections?.length) return false
        plannedSections = [...sections]
        options.emit({ type: "canvas_plan", canvasSections: plannedSections, canvasReferenceNotes: referenceNotes })
        return true
      },
      allowSection: (sectionId) => Boolean(plannedSections?.includes(sectionId)),
      onLayout: (diagnostics, revision, complete) => {
        lastLayoutCheck = { revision, complete, diagnostics }
      }
    })
    const allowedToolNames = canvasModelToolNames(tools, { vision: options.vision })
    const systemPrompt = buildCanvasPrompt({
      selection: "nodes" in selection ? selection.nodes : undefined,
      diagnostics: "layout" in layout ? checkCanvasLayout(layout.layout ?? []) : undefined,
      scenario: options.scenario ?? inferCanvasScenario(options.prompt),
      planningProfile: options.planningProfile,
      existingArtboardCount,
      designSystemContext: options.designSystemContext,
      designSystemManifest: documentStore?.manifest("design-system"),
      continuation: options.continuation,
      hasDocuments: Boolean(documentStore),
      hasReferenceImage: Boolean(referenceReader),
      preferences: options.preferences,
      resume: options.resume,
      vision: options.vision
    })
    const seenCalls = new Set<string>()
    const seenResults = new Set<string>()
    const seenValues = new Set<string>()
    const roundsById = new Map<string, CanvasModelRound>()
    const progressToolNames = new Set(tools.map(({ name }) => name))
    let liveRound: CanvasModelRound | undefined
    let roundNumber = 0
    let recordedFirstModelChunk = false
    let summary = ""
    let terminalOutputTruncated = false

    const createRound = (messageId?: string, step?: number): CanvasModelRound => {
      const scope = `${options.runId}:${++roundNumber}${messageId ? `:${messageId}` : ""}`
      return { scope, messageId, step }
    }
    const emitModelActivity = (message: AIMessage, round: CanvasModelRound, mode: StreamMessageWireMode, completed = false, chunks?: unknown) => {
      if (!recordedFirstModelChunk) {
        recordedFirstModelChunk = true
        options.emit({ type: "metrics", metrics: { firstModelChunkAt: Date.now() } })
      }
      if (!completed) round.started = true
      const reasoning = extractDesignModelReasoning(message, completed, true)
      options.emit({ type: "model_activity", activity: {
        scope: round.scope,
        ...(reasoning ? { reasoning, reasoningMode: mode } : {}),
        ...(completed ? { completed: true } : {}),
        ...(chunks ? { canvasToolCallChunks: projectCanvasToolChunks(chunks, progressToolNames) } : {})
      } })
    }
    const emitToken = (message: AIMessage, round: CanvasModelRound) => {
      const token = extractDesignPublicText(message.content)
      if (token) {
        round.receivedText = true
        options.emit({ type: "token", token })
      }
    }
    const stream = await options.stream({ systemPrompt, tools, allowedToolNames, vision, signal })
    for await (const chunk of stream) {
      signal.throwIfAborted()
      const [mode, payload] = Array.isArray(chunk) ? chunk : ["values", chunk]
      if (mode === "messages") {
        if (!Array.isArray(payload) || isContextCompactionStreamPayload(mode, payload)) continue
        const [message, metadata] = payload as [unknown, Record<string, unknown> | undefined]
        if (!AIMessage.isInstance(message) || isInternalCanvasMessage(message)) continue
        const knownRound = message.id ? roundsById.get(message.id) : undefined
        if (knownRound?.completed || (knownRound && knownRound !== liveRound)) continue
        const step = typeof metadata?.langgraph_step === "number" ? metadata.langgraph_step : undefined
        if (!liveRound || liveRound.completed ||
            (message.id && liveRound.messageId && message.id !== liveRound.messageId) ||
            (step !== undefined && liveRound.step !== undefined && step !== liveRound.step))
          liveRound = createRound(message.id, step)
        liveRound.messageId ??= message.id
        liveRound.step ??= step
        if (message.id) roundsById.set(message.id, liveRound)
        if (AIMessageChunk.isInstance(message)) {
          const reasoningMode = readStreamMessageWireMode(metadata?.[STREAM_MESSAGE_REASONING_MODE_KEY]) ?? "delta"
          emitModelActivity(message, liveRound, reasoningMode, false, message.tool_call_chunks)
          emitToken(message, liveRound)
        } else if (!liveRound.started) {
          emitModelActivity(message, liveRound, "snapshot")
          emitToken(message, liveRound)
        }
        continue
      }
      if (mode !== "values" || !payload || typeof payload !== "object") continue
      const { messages } = payload as { messages?: unknown[] }
      if (!Array.isArray(messages)) continue
      // Values hold complete messages, including providers that use AIMessageChunk
      // for the aggregated node result. Skip earlier turns and repeated snapshots.
      const start = messages.findLastIndex(HumanMessage.isInstance) + 1
      const lastAssistant = messages.findLastIndex((message) => AIMessage.isInstance(message) && !isInternalCanvasMessage(message))
      for (let index = start; index < messages.length; index++) {
        const message = messages[index]
        if (AIMessage.isInstance(message)) {
          if (isInternalCanvasMessage(message)) continue
          const key = message.id ? `id:${message.id}` : `index:${index}`
          if (seenValues.has(key)) continue
          seenValues.add(key)
          const round = (message.id ? roundsById.get(message.id) : undefined) ??
            (index === lastAssistant && !liveRound?.completed ? liveRound : undefined) ?? createRound(message.id)
          if (message.id) roundsById.set(message.id, round)
          if (!round.completed) {
            // An older completed message can reconcile its transcript without
            // replacing the scope of a newer response already on screen.
            if (!round.started && (!liveRound || liveRound.completed || liveRound === round)) {
              liveRound = round
              emitModelActivity(message, round, "snapshot")
            }
            if (liveRound === round && !round.receivedText) emitToken(message, round)
            emitModelActivity(message, round, "snapshot", true)
            round.completed = true
          }
          terminalOutputTruncated = message.response_metadata?.finish_reason === "length"
          if (!message.tool_calls?.length) {
            const normalize = createDesignProgressNormalizer({ includeCode: true, filterToolMarkup: true })
            summary = normalize(extractDesignPublicText(message.content)).trim().slice(0, 4000) || summary
          }
          for (const call of message.tool_calls ?? []) {
            if (!call.id || seenCalls.has(call.id)) continue
            seenCalls.add(call.id)
            options.emit({ type: "execution", event: {
              kind: "tool_call", id: call.id, toolCallId: call.id, name: call.name,
              args: canvasToolProgressArgs(call.name, call.args),
              timestamp: Date.now(), status: "running"
            } })
          }
        } else if (ToolMessage.isInstance(message) && !seenResults.has(message.tool_call_id)) {
          seenResults.add(message.tool_call_id)
          options.emit({ type: "execution", event: {
            kind: "tool_result", id: message.tool_call_id + ":result", toolCallId: message.tool_call_id,
            name: message.name, status: message.status === "error" ? "error" : "success",
            isError: message.status === "error", timestamp: Date.now()
          } })
        }
      }
    }
    signal.throwIfAborted()
    if (terminalOutputTruncated) throw new DesignContextError("output_truncated", "模型输出截断，已保存的画布修改可以继续生成。")
    const hasPendingSections = Boolean(plannedSections?.some((section) => !completedSections.has(section)))
    const wrote = latestRevision > startRevision
    const completedWork = wrote || completedSections.size > 0
    if (completedWork && !hasPendingSections && lastLayoutCheck?.revision !== latestRevision) {
      const checked = await options.access.inspect({ kind: "layout" }, signal)
      signal.throwIfAborted()
      if ("layout" in checked && checked.layout) {
        const result = scanCanvasLayout(checked.layout, { pageId: checked.pageId, limit: 1, plannedLayout: layoutPlan })
        lastLayoutCheck = {
          revision: checked.revision,
          complete: !checked.truncated && !result.scanTruncated && result.counts.error === 0,
          diagnostics: result.diagnostics
        }
      }
    }
    const verified = lastLayoutCheck?.revision === latestRevision && lastLayoutCheck.complete
    const canvasOutcome: CanvasRunProgress["outcome"] = hasPendingSections ||
      (completedWork && !verified) || (attemptedEdit && !completedWork)
      ? "partial"
      : completedWork ? "completed" : "inspection"
    options.emit({
      type: "done",
      canvasSummary: summary,
      canvasOutcome,
      canvasLayoutChecked: Boolean(lastLayoutCheck),
      canvasLayoutDiagnostics: lastLayoutCheck?.diagnostics ?? []
    })
  } catch (error) {
    if (signal.aborted) options.emit({ type: "cancelled" })
    else throw error
  }
}
