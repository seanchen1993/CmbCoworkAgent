import { assertLiveDeferredImports, documentTickets, rememberQaImport } from "./attachment-qa"
import { cleanIpcError } from "./harness-ipc-error"
import { attachmentV2WriteEnabled, fairTextEnabled, legacyLiteralAttachmentError } from "./attachment-write-rollout"
import { compactDraftText, parseCompactCommand } from "../../../shared/context-compaction-events"
import { releaseDraftText } from "./draft-text"
import { detachFileDraft } from "./submitting-file-draft"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import React from "react"
import { COORDINATOR_SELECTION_ERROR, hasNarrowedAttachmentSelection } from "../../../shared/attachment-selection"
import { chatUploadLabel, MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "../../../shared/file-attachment"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import { canDismissImageReview, canReplayLegacyImageModel, runFrozenImageOutbox, imageDeliveryAction, isActiveImageReceipt } from "./image-outbox"
import { referencedDesignSnapshots } from "./design-attachment-handoff"
import { requireAttachmentRouteFingerprint, validateOrdinaryAttachmentInputs } from "../../../shared/ordinary-attachment-delivery"
import { createElectronStream } from "./electron-stream"
import { THREAD_ATTACHMENT_SURFACES, canAwaitFiles, waitForComposerFiles } from "./composer-file-jobs"
import { InlineComposerSession } from "./inline-composer-session"
import { editQueueLayout, submissionText } from "./ordered-submission"
import { validateBotDraft } from "./bot-draft-sender"
import {
  forgetCompactStopBeforeGuideReply,
  readCompactStopsBeforeGuideReply,
  rememberCompactStopBeforeGuideReply
} from "./compact-tool-preference"
import { createCompactToolProjector, type CompactTurnOutcome } from "./compact-tool-projection"
import { findLegacyApprovalUserMessageId } from "./tool-call-display-state"
import { getWorkerToolUiKey } from "./worker-tool-result-key"
import type { Message, QueuedMessage, ToolCallState } from "../types"
import { botReplyDisplayText } from "../../../shared/bots/message-reply"
import {
  canClaimQueuedMessage,
  getQueuedBotMessageInput,
  getQueuedDisplayContent,
  getQueuedModelContent,
  hasQueuedSelectionReferences,
  nextOrdinaryQueuedMessage,
  SELECTION_REFERENCE_ERROR
} from "./queued-message-content"
import { releaseSubmitInFlightLock, tryAcquireSubmitInFlightLock } from "./submit-in-flight-lock"
import { appendBtwReferences, readBtwReferences } from "../../../shared/btw-references"
import { BUILTIN_BROWSER_COMMAND } from "../features/builtin-browser/builtin-browser"
import {
  BOT_WORK_SLASH_COMMANDS,
  BTW_SLASH_COMMANDS,
  buildSlashPopoverMode,
  isGoalSlashCommandInput
} from "../features/slash-commands/useSlashCommands"

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => children,
  PopoverAnchor: ({ children }: { children: React.ReactNode }) => children,
  PopoverContent: () => null
}))
import { IconPopoverButton } from "../components/ui/icon-popover-button"

const source = ts.createSourceFile(
  "ChatContainer.tsx",
  readFileSync(resolve("src/renderer/src/components/chat/ChatContainer.tsx"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
)

function findCallback(name: string): string {
  let callback: ts.Expression | undefined
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name &&
        node.initializer) {
      if (ts.isCallExpression(node.initializer)) callback = node.initializer.arguments[0]
      if (ts.isArrowFunction(node.initializer)) callback = node.initializer
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!callback) throw new Error(`Cannot find ${name} callback`)
  return callback.getText(source)
}

function findLayoutEffectContaining(marker: string, hook = "useLayoutEffect"): string {
  let callback: ts.Expression | undefined
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === hook &&
        node.arguments[0]?.getText(source).includes(marker)) callback = node.arguments[0]
    if (!callback) ts.forEachChild(node, visit)
  }
  visit(source)
  if (!callback) throw new Error(`Cannot find layout effect containing ${marker}`)
  return callback.getText(source)
}

it("checks detached file receipts after hydration without installing a second draft writer", async () => {
  const recoverHandoffs = vi.fn()
  const bindOrdinaryImageDraft = vi.fn()
  const bindings = {
    managedTurn: undefined, readOnly: false, historyOnly: false, restoredBotDraft: true, restoredBotDraftError: null,
    historyLoading: false, currentThread: { metadata: { workspacePath: "/work" } }, workspacePath: "/work",
    normalizeGitWorkspacePathKey: (value: string) => value, fileJobs: { controller: { recoverHandoffs } },
    bindOrdinaryImageDraft, threadId: "active", inlineEnabled: true, inline: {},
    threadContext: { getThreadState: () => ({ workspacePath: "/elsewhere" }) },
    window: { api: { workspace: { get: vi.fn(async () => "/work") } } }
  }
  const effect = findLayoutEffectContaining("fileJobs.controller.recoverHandoffs()", "useEffect")
  const js = ts.transpileModule(`const callback = ${effect}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const run = new Function(...Object.keys(bindings), js + "\nreturn callback()")
  for (const guard of [{ historyLoading: true }, { historyOnly: true }, { inlineEnabled: false },
    { managedTurn: {} }, { readOnly: true },
    { restoredBotDraftError: "暂时无法恢复" }, { workspacePath: "/elsewhere" },
    { currentThread: { metadata: { workspacePath: "/work", botId: "linked" } } }]) {
    run(...Object.values({ ...bindings, ...guard }))
  }
  await Promise.resolve()
  expect(bindings.window.api.workspace.get).toHaveBeenCalledWith("active")
  expect(recoverHandoffs).not.toHaveBeenCalled()
  run(...Object.values(bindings))
  expect(recoverHandoffs).toHaveBeenCalledOnce()
  expect(bindOrdinaryImageDraft).not.toHaveBeenCalled()
  run(...Object.values({ ...bindings, restoredBotDraft: false }))
  expect(bindOrdinaryImageDraft).toHaveBeenCalledOnce()
  expect(recoverHandoffs).toHaveBeenCalledTimes(2)
  bindings.window.api.workspace.get.mockResolvedValue("/elsewhere")
  const switched = { ...bindings, workspacePath: "/elsewhere", restoredBotDraft: false }
  const cancel = run(...Object.values(switched))
  cancel()
  await Promise.resolve()
  expect(bindOrdinaryImageDraft).toHaveBeenCalledOnce()
  run(...Object.values(switched))
  await Promise.resolve()
  expect(bindOrdinaryImageDraft).toHaveBeenCalledTimes(2)
  expect(recoverHandoffs).toHaveBeenCalledTimes(3)
})

it.each([false, true])("waits for transcript hydration before reading a missing chat anchor (failed=%s)", async failed => {
  const threadId = "reading-thread"
  const pendingChatSessionAnchorRef = { current: { threadId, messageId: "reading-anchor", loadingWindow: false } }
  const clearPendingChatSessionAnchor = vi.fn()
  const loadMessageWindowAround = vi.fn(async () => "reading-anchor")
  const setChatSessionAnchorPhase = vi.fn()
  const bindings = {
    pendingChatSessionAnchorRef, threadId, scrollParent: {}, chatSessionAnchorPhase: "restoring",
    historyLoading: false, historyPageLoading: false, restoringChatSessionAnchor: true,
    clearPendingChatSessionAnchor, resolveDisplayMessageId: (messageId: string) => messageId,
    getRenderedId: (messageId: string) => messageId, getRenderedIndex: () => undefined,
    surface: "default", historyHasMore: true, historyWindowGap: null,
    chatViewMountedRef: { current: true }, loadMessageWindowAround, setChatSessionAnchorPhase
  }
  const effect = findLayoutEffectContaining("const restoringLayout = chatSessionAnchorPhase")
  const code = ts.transpileModule(`const run = (historyRestorationPending: boolean, historyRestorationFailed: boolean) => (${effect})();`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const run = new Function(...Object.keys(bindings), `${code}\nreturn run`)(...Object.values(bindings)) as
    (historyRestorationPending: boolean, historyRestorationFailed: boolean) => void

  run(true, false)
  expect(loadMessageWindowAround).not.toHaveBeenCalled()
  expect(clearPendingChatSessionAnchor).not.toHaveBeenCalled()

  run(false, failed)
  await Promise.resolve()
  if (failed) {
    expect(loadMessageWindowAround).not.toHaveBeenCalled()
    expect(clearPendingChatSessionAnchor).toHaveBeenCalledOnce()
  } else {
    expect(loadMessageWindowAround).toHaveBeenCalledExactlyOnceWith(
      { messageId: "reading-anchor" }, undefined, expect.any(Function)
    )
    expect(setChatSessionAnchorPhase).toHaveBeenCalledExactlyOnceWith("window-loaded")
    expect(clearPendingChatSessionAnchor).not.toHaveBeenCalled()
  }
})

it.each([true, false])("persists an empty-guide stop only after foreground confirmation (%s)", async cancelled => {
  const threadId = "thread-stop-guide"
  const persisted = new Map<string, string>()
  const window = {
    localStorage: { getItem: (key: string) => persisted.get(key), setItem: (key: string, value: string) => persisted.set(key, value) },
    api: { agent: { cancel: async () => cancelled } }
  }
  vi.stubGlobal("window", window)
  try {
    const stream = createElectronStream({ threadId, transport: {
      async stream({ signal }) {
        return (async function* () {
          yield { event: "custom", data: { type: "user_prompt_accepted" } }
          yield { event: "custom", data: { type: "current_run_user_injected", messages: [{ id: "first-guide", content: "first guide" }] } }
          yield { event: "custom", data: { type: "current_run_user_injected", messages: [{ id: "guide", content: "guide" }] } }
          yield { event: "values", data: { messages: [
            { type: "human", id: "prompt", content: "question" },
            { type: "human", id: "first-guide", content: "first guide" },
            { type: "ai", id: "read", content: "", tool_calls: [{ id: "read-call", name: "read_file", args: { path: "a.txt" } }] },
            { type: "ai", id: "progress", content: "before guide" },
            { type: "human", id: "guide", content: "guide" }
          ] } }
          if (!signal.aborted) {
            await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
          }
        })()
      }
    } })
    const submit = (id: string) => stream.submit(null, {
      trackCompactOutcome: true, config: { configurable: { hook_turn_id: id } }
    })
    const running = submit("prompt")
    await vi.waitFor(() => expect(stream.messages.at(-1)?.id).toBe("guide"))
    const recordCompactTurnOutcome = vi.fn()
    const bindings = {
      threadId, stream, window, recordCompactTurnOutcome, rememberCompactStopBeforeGuideReply,
      isLoading: true, imageReceiptCandidates: [],
      managedTurn: null, scheduledTaskLoading: false, goalUi: {}, isManagedRunSessionActive: false, compactEnabled: false,
      threadContext: { suppressCoordinatorNotificationAutoRun: vi.fn() }, setQueueAutoDrainSuppressed: vi.fn()
    }
    const script = ts.transpileModule("const stop = " + findCallback("handleCancel"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const stop = new Function(...Object.keys(bindings), script + "\nreturn stop")(...Object.values(bindings))
    await stop({ preventDefault: vi.fn(), stopPropagation: vi.fn() })
    await running
    if (cancelled) expect(recordCompactTurnOutcome).toHaveBeenCalledExactlyOnceWith("first-guide", "interrupted")
    else expect(recordCompactTurnOutcome).not.toHaveBeenCalled()

    const subsequentStream = createElectronStream({ threadId, transport: {
      async stream({ config }) {
        return (async function* () {
          if (config?.configurable?.hook_turn_id === "prompt" && !accepted) return
          yield { event: "custom", data: { type: "user_prompt_accepted" } }
        })()
      }
    } })
    let accepted = false
    const submitAgain = (id: string) => subsequentStream.submit(null, {
      onPromptAccepted: () => { forgetCompactStopBeforeGuideReply(threadId, id) },
      config: { configurable: { hook_turn_id: id } }
    })
    await submitAgain("follow-up")
    await submitAgain("prompt")
    const restored = readCompactStopsBeforeGuideReply(threadId)
    expect(restored).toEqual(cancelled ? ["first-guide"] : [])
    const created_at = new Date(0)
    const messages: Message[] = [
      { role: "user", id: "prompt", content: "question", created_at },
      { role: "user", id: "first-guide", content: "first guide", created_at },
      { role: "assistant", id: "read", content: "", created_at,
        tool_calls: [{ id: "read-call", name: "read_file", args: { path: "a.txt" } }] },
      { role: "assistant", id: "progress", content: "before guide", created_at },
      { role: "user", id: "guide", content: "guide", created_at },
      { role: "user", id: "follow-up", content: "next question", created_at },
      { role: "assistant", id: "answer", content: "normal answer", created_at }
    ]
    const projection = createCompactToolProjector()({
      enabled: true, threadId, messages, visibleMessageIndexes: messages.map((_, index) => index),
      changedMessages: [], structureVersion: 1, isLoading: false,
      turnOutcomes: new Map<string, CompactTurnOutcome>(restored.map(id => [id, "interrupted"]))
    })
    expect(projection?.rows.get(2)?.history).toMatchObject({ interrupted: cancelled, open: cancelled })
    expect(readCompactStopsBeforeGuideReply("another-thread")).toEqual([])
    accepted = true
    await submitAgain("prompt")
    expect(readCompactStopsBeforeGuideReply(threadId)).toEqual([])
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([
  ["latest pending call", 0, "awaiting_approval", false, "second-prompt"],
  ["approval outside the resident tail", 3, "awaiting_approval", false, undefined],
  ["already settled call", 0, "completed", false, undefined],
  ["approval predating a newer prompt", 0, "awaiting_approval", true, undefined]
] as const)("resumes a legacy %s with the verified transcript anchor", async (_scenario, tailStart, status, laterPrompt, expected) => {
  const created_at = new Date(0)
  const user = (id: string): Message => ({ id, role: "user", content: id, created_at })
  const toolCall = { id: "reused-call", name: "read_file", args: { path: "sample.txt" } }
  const work = (id: string): Message => ({ id, role: "assistant", content: "", tool_calls: [toolCall], created_at })
  const messages = [user("first-prompt"), work("first-work"), user("second-prompt"), work("second-work")]
  if (laterPrompt) messages.push(user("third-prompt"))
  const key = getWorkerToolUiKey("second-work", toolCall.id, 0)
  const toolStates = new Map<string, ToolCallState>([[key, { id: toolCall.id, status, updatedAt: created_at }]])
  const readUserMessageId = () => findLegacyApprovalUserMessageId(messages, new Set([key]), toolStates, tailStart)
  const transport = vi.fn(async ({ signal }: { signal: AbortSignal }) =>
    (async function* () {
      yield { event: "messages", data: [{ type: "ai", id: "partial", content: "resumed" }, {}] }
      if (!signal.aborted) {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      }
    })())
  const stream = createElectronStream({ threadId: "thread", transport: { stream: transport } })
  const pendingApproval = { id: "approval", tool_call: toolCall, pendingCount: 1, allowRuntimeRestoredCheckpointResume: true }
  const bindings = {
    historyOnly: false, pendingApproval, stream, threadId: "thread", currentModel: "model", agentMode: "normal",
    legacyApprovalOwnerRef: { current: { request: pendingApproval, readUserMessageId, trackCompactOutcome: true } },
    setToolCallState: vi.fn(), removePendingApproval: vi.fn()
  }
  const script = ts.transpileModule("const approve = " + findCallback("handleApprovalDecision"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const approve = new Function(...Object.keys(bindings), script + "\nreturn approve")(...Object.values(bindings))
  const resumed = approve("approve")
  await vi.waitFor(() => expect(stream.messages[0]?.id).toBe("partial"))
  expect(transport).toHaveBeenCalledWith(expect.objectContaining({
    command: { resume: { decision: "approve", pendingCount: 1, allowRuntimeRestoredCheckpointResume: true } },
    config: { configurable: { thread_id: "thread", model_id: "model", agent_mode: "normal" } }
  }))
  await expect(stream.stopWithOutcome()).resolves.toBe(expected)
  await resumed
})

it("keeps a classic legacy approval resume attributable after switching to compact", async () => {
  const threadId = "thread"
  const created_at = new Date(0)
  const toolCall = { id: "read-call", name: "read_file", args: { path: "sample.txt" } }
  const displayMessages: Message[] = [
    { role: "user", id: "prompt", content: "question", created_at },
    { role: "assistant", id: "approval-work", content: "", tool_calls: [toolCall], created_at }
  ]
  const key = getWorkerToolUiKey("approval-work", toolCall.id, 0)
  const pendingApproval = { id: "approval", tool_call: toolCall, pendingCount: 1 }
  let compact = false
  const stream = createElectronStream({ threadId, compactOutcomeEnabled: () => compact, transport: {
    async stream({ signal }) {
      return (async function* () {
        yield { event: "messages", data: [{ type: "ai", id: "resumed", content: "resumed work" }, {}] }
        yield { event: "custom", data: { type: "current_run_user_injected", messages: [{ id: "guide", content: "guide" }] } }
        yield { event: "messages", data: [{ type: "ai", id: "guided-work", content: "guided work" }, {}] }
        if (!signal.aborted) {
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
        }
      })()
    }
  } })
  const submit = vi.spyOn(stream, "submit")
  const findOwner = vi.fn(findLegacyApprovalUserMessageId)
  const bindings = {
    compactEnabled: compact, surface: "default", presentedApproval: pendingApproval,
    historyWindowGap: false, historyGapMessageIndex: undefined, displayMessages, findLegacyApprovalUserMessageId: findOwner,
    pendingApprovalToolCallKeys: new Set([key]),
    toolCallDisplayStates: new Map<string, ToolCallState>([[key, { id: toolCall.id, status: "awaiting_approval", updatedAt: created_at }]]),
    legacyApprovalOwnerRef: { current: null }, historyOnly: false, pendingApproval, stream, threadId,
    currentModel: "model", agentMode: "normal", setToolCallState: vi.fn(), removePendingApproval: vi.fn()
  }
  const recordOwner = findLayoutEffectContaining("legacyApprovalOwnerRef.current =")
  const script = ts.transpileModule(`(${recordOwner})(); return ${findCallback("handleApprovalDecision")}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const approve = new Function(...Object.keys(bindings), script)(...Object.values(bindings))
  expect(findOwner).not.toHaveBeenCalled()
  const resumed = approve("approve")
  try {
    await vi.waitFor(() => expect(stream.messages.at(-1)?.id).toBe("guided-work"))
    expect(findOwner).toHaveBeenCalledOnce()
    expect(stream.getActiveUserMessageId()).toBeUndefined()
    compact = true
    expect(stream.getActiveWorkUserMessageIds()).toEqual(new Set(["prompt", "guide"]))
    await expect(stream.stopWithOutcome()).resolves.toBe("guide")
    expect(submit).toHaveBeenCalledExactlyOnceWith(null, {
      trackCompactOutcome: false,
      visibleUserMessageId: "prompt",
      command: { resume: { decision: "approve", pendingCount: 1, allowRuntimeRestoredCheckpointResume: false } },
      config: { configurable: { thread_id: threadId, model_id: "model", agent_mode: "normal" } }
    })
  } finally {
    await stream.stop()
    await resumed
  }
})

it.each([
  ["accepted", "old-A", "succeeded", undefined, true, false],
  ["missing", "old-A", "succeeded", undefined, true, false],
  ["missing", "old-A", "unknown", "committed-guide", true, false],
  ["missing", undefined, "succeeded", undefined, true, false],
  ["accepted", "old-A", "failed", undefined, true, false],
  ["failed", undefined, "failed", undefined, true, false],
  ["accepted", "old-A", "failed", "committed-guide", true, false],
  ["accepted", "old-A", "cancelled", "committed-guide", true, false],
  ["accepted", "old-A", "failed", "committed-guide", false, false],
  ["failed", undefined, "repetition", undefined, true, false],
  ["accepted", "old-A", "repetition", "committed-guide", true, false],
  ["accepted", "old-A", "repetition", "committed-guide", false, false],
  ["accepted", "old-A", "repetition", "committed-guide", true, false, true],
  ["accepted", "old-A", "hook-halt", "committed-guide", false, false],
  ["accepted", "old-A", "hook-halt", "committed-guide", true, false],
  ["missing", "old-A", "succeeded", undefined, true, true],
  ["accepted", "old-A", "succeeded", undefined, true, false, true],
  ["missing", "old-A", "succeeded", undefined, true, false, true]
] as const)("reconciles image receipt %s with frozen model %s and outcome %s (guide %s, starts compact %s, stale design %s, selected %s)", async (initialStatus, modelId, terminal, guideId, startsCompact, staleDesign, selected?: boolean) => {
  const terminalStatus = terminal === "hook-halt" || terminal === "repetition" ? "failed" : terminal
  const now = new Date()
  const attachmentDelivery = selected ? { version: 1, mode: "images", capability: "vision",
    modelId: "old-A", omittedImages: 0, routeFingerprint: "a".repeat(64) } : undefined
  const frozen = { modelId: "old-A", mode: "workflow", message: "original prepared message", attachmentDelivery }
  const text = staleDesign ? "请基于设计快照 da802b90-28e1-4450-9f97-79451405f563 继续" : "original"
  const queued = { id: "queue-1", created_at: now, updated_at: now, text, modelId: "old-A",
    ...(selected ? { attachmentInputs: { userText: text, allowTextOnly: false,
      partsV2: [{ type: "text", text }, { type: "attachment", attachmentId: "report" }],
      files: [{ attachmentId: "report", filename: "report.docx", content: "",
        filePath: "", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        size: 500, truncated: true, fairText: true, textSource: { firstAuthorOffset: null },
        embeddedImageCount: 1, embeddedImages: [{ id: "image", filename: "x.png", width: 10, height: 10 }],
        selectionEntry: "ordinary", selectionLocation: "不含正文 · 图 1", sourceSeal: "a".repeat(64),
        selection: { entry: "ordinary", text: "none", figures: [1] } }] } } : {}),
    botReplyTo: { role: "user" }, chatImages: [{ id: "image", filename: "x.png", slot: 0 }],
    imageDelivery: { workspacePath: "/work", incarnation: "inc", source: "", frozen } }
  let status: string = initialStatus
  let current = queued
  let compact = startsCompact
  const stream = createElectronStream({
    threadId: "thread",
    compactOutcomeEnabled: () => compact,
    transport: {
      async stream() {
        return (async function* () {
          if (guideId) {
            yield { event: "custom", data: { type: "user_prompt_accepted" } }
            yield { event: "custom", data: { type: "current_run_user_injected", messages: [{ id: guideId, content: "guide" }] } }
            yield { event: "messages", data: [{ type: "ai", id: "partial", content: "partial after guide" }, {}] }
            compact = true
          }
          status = terminalStatus
          // Repetition failure is reported before a normal IPC done. Its late
          // image receipt must not replace the specific error with a generic one.
          if (terminal === "repetition") return
          if (terminal === "hook-halt") {
            yield { event: "custom", data: { type: "hook_blocked", action: "halt", reason: "test hook" } }
            return
          }
          if (guideId || status === "failed") yield { event: "error", data: { error: "provider unavailable" } }
        })()
      }
    }
  })
  const send = vi.fn(stream.submit)
  const deleted = vi.fn()
  const recordCompactTurnOutcome = vi.fn()
  const bindings = { referencedDesignSnapshots,
    validateDesignDraft: vi.fn().mockResolvedValue("设计快照已过期，请续期后重试"),
    setRejectedDesignDraft: vi.fn(),
    threadId: "thread", workspacePath: "/work", currentThread: {}, hasDefaultTitle: false, managedTurn: null, compactEnabled: startsCompact,
    nextOrdinaryQueuedMessage,
    threadContext: { getThreadState: () => ({
      queuedMessages: [current],
      failedRepetitionMessageId: terminal === "repetition" ? queued.id : undefined
    }) },
    isBtwSubmissionBlocked: () => false,
    currentThreadIdRef: { current: "thread" }, chatViewMountedRef: { current: true }, readOnlyRef: { current: false },
    parseCompactCommand,
    managedTurnRef: { current: null }, getQueuedMessage: () => current, stream: { submit: send },
    workspacePathRef: { current: "/work" },
    useAppStore: { getState: () => ({ threads: [{ thread_id: "thread" }] }) },
    window: { api: { file: { chatImageSubmissionStatus: async () => status, updateImageOwners: vi.fn() } } },
    updateQueuedMessage: (_id: string, edits: Partial<typeof queued>, callback: (error: null) => void) => {
      current = { ...current, ...edits }
      callback(null)
    }, canClaimQueuedMessage,
    threadDraftIncarnation: () => ({}), threadIncarnationKey: () => "inc", isSameGitWorkspacePath: (a: string, b: string) => a === b,
    imageDeliveryAction, runFrozenImageOutbox, canReplayLegacyImageModel,
    hasNarrowedAttachmentSelection, hasQueuedSelectionReferences, SELECTION_REFERENCE_ERROR,
    LEGACY_FROZEN_MODEL_ERROR: "legacy frozen model unavailable",
    deleteQueuedMessage: deleted, setActiveTurnStartTime: vi.fn(), syncDurableTranscript: vi.fn(),
    queueSendPhases: new Map(), editingImageIds: new Set(), setQueuePumpTick: vi.fn(),
    isActiveImageReceipt, setObservedImageReceipt: vi.fn(), setImageQueueError: vi.fn(), markImageReview: vi.fn(),
    clearFinishedWorkflowRun: vi.fn(), setError: vi.fn(), recordCompactTurnOutcome,
    currentModel: "new-B", models: [
      { id: "new-B", available: true, inputModalities: ["text", "image"] },
      { id: "old-A", available: initialStatus === "missing" && Boolean(modelId), inputModalities: ["text", "image"] }
    ],
    guardCoordinatorPlainText: (text: string) => text, getQueuedDisplayContent: () => queued.text,
    appendVisibleUserMessageWithTime: vi.fn(), threadMessages: [],
    revalidateOrdinaryBotReply: vi.fn(() => { throw new Error("Unexpected first-submit quote validation") }),
    loadResolvedAgentMode: vi.fn(() => { throw new Error("Unexpected mode hydration") }) }
  const script = ts.transpileModule(`
    const reportQueuedImageFailure = ${findCallback("reportQueuedImageFailure")};
    const submit = ${findCallback("submitQueuedMessage")};
  `, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const submit = new Function(...Object.keys(bindings), script + "\nreturn submit")(...Object.values(bindings))
  if (staleDesign) {
    await expect(submit(queued)).rejects.toThrow("设计快照已过期")
    expect(send).not.toHaveBeenCalled()
    expect(deleted).not.toHaveBeenCalled()
    expect(bindings.setRejectedDesignDraft).toHaveBeenCalledWith(expect.objectContaining({ queuedId: queued.id }))
    return
  }
  await submit(queued)
  if (initialStatus === "missing" && selected) {
    expect(bindings.setError).toHaveBeenCalledWith(SELECTION_REFERENCE_ERROR)
    expect(send).not.toHaveBeenCalled()
    expect(deleted).not.toHaveBeenCalled()
    expect(current).toBe(queued)
    return
  }
  if (initialStatus === "missing" && !modelId) {
    expect(bindings.setImageQueueError).toHaveBeenCalledWith(queued.id, bindings.LEGACY_FROZEN_MODEL_ERROR)
    expect(send).not.toHaveBeenCalled()
    expect(deleted).not.toHaveBeenCalled()
    expect(current).toBe(queued)
    return
  }
  if (modelId) {
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith({ messages: [{ type: "human", content: frozen.message }] },
      expect.objectContaining({ config: { configurable: { thread_id: "thread", hook_turn_id: queued.id,
        model_id: modelId, agent_mode: "workflow", legacy_frozen_image_replay: selected ? undefined : true,
        attachment_delivery: attachmentDelivery, attachment_inputs: queued.attachmentInputs,
        chat_images: queued.chatImages } } }))
  } else expect(send).not.toHaveBeenCalled()
  if (terminalStatus === "unknown") {
    await submit(queued)
    expect(send).toHaveBeenCalledOnce()
    expect(bindings.markImageReview).toHaveBeenCalledWith(queued.id, true)
    expect(bindings.setImageQueueError).not.toHaveBeenCalled()
    expect(bindings.setError).not.toHaveBeenCalled()
    expect(deleted).not.toHaveBeenCalled()
    return
  }
  if (terminal === "repetition") {
    // The stream has already marked the work owner. The delayed image
    // receipt only knows the original prompt and must not mark it again.
    expect(recordCompactTurnOutcome).not.toHaveBeenCalled()
    expect(bindings.setError).not.toHaveBeenCalled()
  } else if (terminalStatus === "failed") {
    expect(recordCompactTurnOutcome).toHaveBeenCalledExactlyOnceWith(guideId ?? queued.id, "failed")
    expect(bindings.setError).toHaveBeenCalledWith("图片消息已接纳，但本次运行失败，请查看会话记录。")
  } else expect(recordCompactTurnOutcome).not.toHaveBeenCalled()
  expect(bindings.revalidateOrdinaryBotReply).not.toHaveBeenCalled()
  expect(bindings.loadResolvedAgentMode).not.toHaveBeenCalled()
  expect(bindings.syncDurableTranscript).toHaveBeenCalledTimes(selected ? 1 : 0)
  expect(deleted).toHaveBeenCalledWith(queued.id)
})

it.each(["unknown", "running", "rejected", "cancelled", "stale", "offline"] as const)(
  "rechecks the scoped receipt before acknowledging a disconnected submission (%s)", async result => {
    const message = { id: "frozen", attachmentInputs: { files: [{ inlineKey: "saved-doc" }] },
      chatImages: [{ id: "history-asset" }], imageDelivery: {
      workspacePath: "/work", incarnation: "inc", frozen: { attachmentDelivery: {} }
    } }
    const currentThreadIdRef = { current: "thread" }
    const status = vi.fn(async () => {
      if (result === "stale") currentThreadIdRef.current = "other"
      if (result === "offline") throw Error("private transport diagnostics")
      return result === "stale" ? "unknown" : result
    })
    const updateImageOwners = vi.fn()
    const bindings = {
      canDismissImageReview, currentThreadIdRef, threadId: "thread", managedTurn: undefined,
      imageReceiptCandidates: [message], unconfirmedImageIds: new Set([message.id]),
      workspacePath: "/work", workspacePathRef: { current: "/work" }, managedTurnRef: { current: null },
      isSameGitWorkspacePath: (a: string, b: string) => a === b, isActiveImageReceipt,
      readOnlyRef: { current: false }, chatViewMountedRef: { current: true },
      editingImageIds: new Set(), parkingImageIds: new Set(), queueSendPhases: new Map(),
      getQueuedMessage: () => message, setError: vi.fn(), setQueuePumpTick: vi.fn(),
      markImageReview: vi.fn(), setCheckedImageReceiptKey: vi.fn(), clearImageQueueError: vi.fn(),
      threadContext: { getThreadState: () => ({ draftAttachments: [] }) }, attachmentImages: vi.fn(),
      toast: { error: vi.fn(), message: vi.fn() },
      deleteQueuedMessage: vi.fn((_id: string, callback: () => void) => callback()),
      window: { api: { file: { chatImageSubmissionStatus: status, updateImageOwners, releaseDraftText: vi.fn(async () => {}) } } }
    }
    const script = ts.transpileModule(`const releaseQueuedOriginals = ${findCallback("releaseQueuedOriginals")}
      const remove = ${findCallback("handleDeleteQueuedMessage")}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const remove = new Function(...Object.keys(bindings), script + "\nreturn remove")(...Object.values(bindings))
    await remove(message, true)
    const scope = { threadId: "thread", workspacePath: "/work", incarnation: "inc", messageId: message.id }
    expect(status).toHaveBeenCalledExactlyOnceWith(scope)
    expect(bindings.window.api.file.releaseDraftText.mock.calls).toEqual(result === "unknown" ? [[["saved-doc"]]] : [])
    expect(bindings.editingImageIds.size).toBe(0)
    expect(bindings.setError).not.toHaveBeenCalled()
    if (result === "unknown") {
      expect(bindings.deleteQueuedMessage).toHaveBeenCalledOnce()
      expect(updateImageOwners).toHaveBeenCalledExactlyOnceWith({ ...scope, action: "unpin" })
    } else {
      expect(bindings.deleteQueuedMessage).not.toHaveBeenCalled()
      expect(updateImageOwners).not.toHaveBeenCalled()
    }
    if (result === "offline") expect(bindings.toast.error).toHaveBeenCalledWith("无法更新附件状态，请稍后再试。")
    else expect(bindings.toast.error).not.toHaveBeenCalled()
  })

it.each([
  ["/goal", false], ["/goal", true], ["/compact", false], ["/compact", true]
] as const)("keeps a restored ordinary %s draft out of automatic submission (attachment first=%s)", async (command, ordered) => {
  const bindings = {
    threadId: "thread", managedTurn: null, managedTurnRef: { current: null }, isBtwSubmissionBlocked: () => false,
    stream: { submit: vi.fn() }, referencedDesignSnapshots, models: [], isGoalSlashCommandInput, parseCompactCommand,
    hasNarrowedAttachmentSelection, getQueuedModelContent, deleteQueuedMessage: vi.fn(), setError: vi.fn()
  }
  const script = ts.transpileModule(`const submit = ${findCallback("submitQueuedMessage")};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const submit = new Function(...Object.keys(bindings), script + "\nreturn submit")(...Object.values(bindings))
  const text = ordered ? `${command} 新的目标` : `${command} clear`
  const attachmentInputs = ordered ? {
    files: [{ filename: "test.txt", content: "hello", attachmentId: "a" }], userText: text, allowTextOnly: false,
    partsV2: [{ type: "attachment", attachmentId: "a" }, { type: "text", text }]
  } : undefined
  await submit({ id: "restored", text, attachmentInputs })
  expect(bindings.setError).toHaveBeenCalledWith(expect.stringContaining(command))
  expect(bindings.deleteQueuedMessage).not.toHaveBeenCalled()
  expect(bindings.stream.submit).not.toHaveBeenCalled()
})

it.each([[false, 20_000], [true, 20_000], [true, 24_001]] as const)(
  "keeps queued text when the replacement model is smaller (V2=%s, chars=%s)", async (ordered, chars) => {
  const file = { filename: "report.txt", content: "x".repeat(chars), attachmentId: "source" }
  const inputs = {
    files: [file], userText: "summary", allowTextOnly: false,
    ...(ordered ? { partsV2: [{ type: "attachment", attachmentId: "source" }] } : {})
  }
  const queued = { id: "long", text: "summary", modelId: "removed", attachmentInputs: inputs }
  const preflight = vi.fn().mockRejectedValue(new Error("当前模型的上下文不足"))
  const bindings = {
    referencedDesignSnapshots, hasNarrowedAttachmentSelection, cleanIpcError, parseCompactCommand,
    threadId: "thread", workspacePath: "/work", managedTurn: null, managedTurnRef: { current: null },
    isBtwSubmissionBlocked: () => false, stream: { submit: vi.fn() }, currentModel: "small",
    models: [{ id: "small", available: true }], getQueuedMessage: () => queued,
    getQueuedModelContent: () => file.content, isGoalSlashCommandInput, deleteQueuedMessage: vi.fn(), setError: vi.fn(),
    window: { api: { file: { preflightAttachmentDelivery: preflight } } },
    threadContext: { getThreadState: () => ({ tokenUsage: { inputTokens: 12345 } }) }
  }
  const script = ts.transpileModule(`const submit = ${findCallback("submitQueuedMessage")};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const submit = new Function(...Object.keys(bindings), script + "\nreturn submit")(...Object.values(bindings))
  await submit(queued)
  expect(preflight).toHaveBeenCalledExactlyOnceWith({
    ...inputs, threadId: "thread", workspacePath: "/work", modelId: "small", usedInputTokens: 12345
  })
  expect(bindings.setError).toHaveBeenCalledWith("当前模型的上下文不足")
  expect(bindings.deleteQueuedMessage).not.toHaveBeenCalled()
  expect(bindings.stream.submit).not.toHaveBeenCalled()
})

describe("ordinary selected text routing", () => {
  const original = "a".repeat(64)
  it.each([
    [original, original, true],
    [original, original, false, true],
    [original, original, true, false, undefined, "ready"],
    [original, "b".repeat(64), false, false, undefined, "ready"],
    [original, original, false, true, undefined, "ready"],
    [original, original, false, false, undefined, "disabled"],
    [original, original, false, false, undefined, "wrong-entry"],
    [original, original, true, false, "assistant"],
    [original, original, true, false, "user"],
    [original, original, true, false, "side"],
    [original, "b".repeat(64), false],
    [original, undefined, false],
    [undefined, original, false],
    ["malformed", "malformed", false]
  ] as const)("checks the frozen endpoint before claiming a queued selection (%s -> %s, send=%s, coordinator=%s, reference=%s)", async (
    saved, current, send, coordinator?: boolean, reference?: "assistant" | "user" | "side",
    deferred?: "ready" | "disabled" | "wrong-entry"
  ) => {
    const file = deferred ? {
      filename: "report.txt", content: "", attachmentId: "source", mimeType: "text/plain",
      filePath: "", size: 100_000, truncated: false, onDemand: true as const,
      selection: { entry: "ordinary" as const, text: "auto" as const, figures: [], inline: true as const },
      inlineKey: crypto.randomUUID(), deferredRoute: original
    } : { filename: "report.txt", content: "excerpt", attachmentId: "source",
      mimeType: "text/plain", filePath: "", size: 7, truncated: false,
      selection: { entry: "ordinary" as const, text: "tail" as const, figures: [] } }
    const question = deferred ? "" : "summary"
    const inputs: QueuedMessage["attachmentInputs"] = {
      files: [file], userText: question, allowTextOnly: false, routeFingerprint: saved,
      partsV2: [{ type: "text", text: question }, { type: "attachment", attachmentId: "source" }] }
    const side = [{ text: "previous answer" }]
    let queued: QueuedMessage = {
      id: "excerpt", modelId: "same", attachmentInputs: inputs, created_at: new Date(), updated_at: new Date(),
      text: reference === "side" ? appendBtwReferences("summary", side) : question,
      ...(reference === "side" ? { attachmentSideReferences: side } : reference
        ? { botReplyTo: { role: reference, id: "old", ordinal: 1, text: "previous answer" } } : {})
    }
    const preflight = vi.fn().mockResolvedValue({ modelId: "same", routeFingerprint: current })
    const bindings = {
      referencedDesignSnapshots, requireAttachmentRouteFingerprint, canClaimQueuedMessage, isGoalSlashCommandInput, cleanIpcError, parseCompactCommand,
      COORDINATOR_SELECTION_ERROR, hasNarrowedAttachmentSelection,
      hasQueuedSelectionReferences, SELECTION_REFERENCE_ERROR,
      persistedAgentModeRef: { current: coordinator ? "coordinator" : "normal" },
      threadId: "thread", workspacePath: "/work", managedTurn: null, managedTurnRef: { current: null },
      isBtwSubmissionBlocked: () => false, stream: { submit: vi.fn() }, currentModel: "same",
      models: [{ id: "same", available: true }], getQueuedMessage: () => queued,
      updateQueuedMessage: (_id: string, patch: Partial<QueuedMessage>, onPersist: (error: null) => void) => {
        queued = { ...queued, ...patch }
        onPersist(null)
      },
      getQueuedModelContent, deleteQueuedMessage: vi.fn(), setError: vi.fn(),
      window: { api: { file: { preflightAttachmentDelivery: preflight, attachmentQa: {} } } },
      selectionEntry: deferred === "wrong-entry" ? "project" : "ordinary",
      fairTextEnabled: () => deferred !== "disabled",
      threadContext: { getThreadState: () => ({ queuedMessages: [queued] }) },
      nextOrdinaryQueuedMessage, chatViewMountedRef: { current: true },
      currentThreadIdRef: { current: "thread" }, readOnlyRef: { current: false },
      latestModelSelection: { current: "same" }, getQueuedDisplayContent,
      guardCoordinatorPlainText: (text: string) => text, agentModeSaveRef: { current: null },
      disableCoordinatorModeOption: !coordinator, disableWorkflowModeOption: true, agentMode: "normal",
      agentModeHydratedRef: { current: true }, threadMessages: [{}], appendVisibleUserMessageWithTime: vi.fn(),
      setActiveTurnStartTime: vi.fn(), clearFinishedWorkflowRun: vi.fn(), projectedCompactTurnOutcomes: null,
      compactEnabled: false, sideComposer: false
    }
    const script = ts.transpileModule(`
      const remove = ${findCallback("removeQueuedSelectionReferences")};
      const coordinatorBlocksSelection = ${findCallback("coordinatorBlocksSelection")};
      const submit = ${findCallback("submitQueuedMessage")};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const { submit, remove } = new Function(...Object.keys(bindings), script + "\nreturn { submit, remove }")(...Object.values(bindings))
    if (reference) {
      await submit(queued)
      expect(bindings.setError).toHaveBeenCalledExactlyOnceWith(SELECTION_REFERENCE_ERROR)
      expect(preflight).not.toHaveBeenCalled()
      expect(bindings.deleteQueuedMessage).not.toHaveBeenCalled()
      expect(bindings.stream.submit).not.toHaveBeenCalled()
      await remove(queued)
      expect(queued.text).toBe("summary")
      bindings.setError.mockClear()
    }
    await submit(queued)
    if (coordinator || (deferred && deferred !== "ready")) {
      expect(bindings.setError).toHaveBeenCalledWith(expect.stringContaining("消息已保留在队列中"))
      expect(preflight).not.toHaveBeenCalled()
      expect(bindings.deleteQueuedMessage).not.toHaveBeenCalled()
      expect(bindings.stream.submit).not.toHaveBeenCalled()
      return
    }
    expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ ...inputs, modelId: "same" }))
    if (send) {
      expect(bindings.setError).not.toHaveBeenCalled()
      expect(bindings.stream.submit.mock.calls[0][1].config.configurable.attachment_inputs).toEqual(inputs)
      const content = bindings.stream.submit.mock.calls[0][0].messages[0].content
      if (deferred) {
        expect(content).toContain("用户仅附文件")
        expect(content).not.toContain(file.inlineKey)
      } else expect(content).toBe("summary\n\nreport.txt\nexcerpt")
    } else {
      expect(bindings.setError).toHaveBeenCalledWith(expect.stringContaining("接收端"))
      expect(bindings.deleteQueuedMessage).not.toHaveBeenCalled()
      expect(bindings.stream.submit).not.toHaveBeenCalled()
    }
  })

  it("accepts missing legacy routes but rejects invalid fingerprints at the shared input boundary", () => {
    const inputs = { userText: "", allowTextOnly: false, files: [{
      filename: "a.txt", filePath: "/work/a.txt", content: "x", mimeType: "text/plain", size: 1, truncated: false
    }] }
    expect(() => validateOrdinaryAttachmentInputs(inputs)).not.toThrow()
    expect(() => validateOrdinaryAttachmentInputs({ ...inputs, routeFingerprint: original })).not.toThrow()
    for (const bad of ["", "f".repeat(63), "x".repeat(64), "a".repeat(65)])
      expect(() => validateOrdinaryAttachmentInputs({ ...inputs, routeFingerprint: bad })).toThrow(/接收端/)
  })
})

function bindQueuedEdit(text: string, sideComposer = true, extra: Record<string, unknown> = {}) {
  const declarations: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (node.name.text === "MAX_INPUT_CHARS") declarations.push(`const ${node.getText(source)};`)
      if (["startEditingQueuedMessage", "changeEditingQueueText", "saveEditingQueuedMessage"].includes(node.name.text) &&
          ts.isCallExpression(node.initializer)) {
        declarations.push(`const ${node.name.text} = ${node.initializer.arguments[0].getText(source)};`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  const code = ts.transpileModule(`
    const parseCompactCommand = ${parseCompactCommand.toString()};
    const message = { id: "queued", text, ...extra };
    const getQueuedMessage = () => message;
    const managedTurn = undefined;
    const guidingQueuedMessageIdsRef = { current: new Set() };
    let editingQueueId = null;
    let editingQueueText = "";
    let queueEdit;
    const queueSelection = { current: undefined };
    const queueSendPhases = new Map();
    const setQueueEdit = edit => { queueEdit = edit; editingQueueId = edit?.id; editingQueueText = edit?.text ?? ""; };
    const replaceQueuedDraft = (original, next) => {
      const patch = { text: next.text };
      for (const field of Object.keys(next)) {
        if (field !== "updated_at" && next[field] !== original[field]) patch[field] = next[field];
      }
      const error = updateQueuedMessage(original.id, patch);
      if (!error) setQueueEdit(undefined);
      return error;
    };
    ${declarations.join("\n")}
    return {
      open: () => { startEditingQueuedMessage(message); return editingQueueText; },
      current: () => editingQueueText,
      save: saveEditingQueuedMessage,
      setText: (text, caret = text.length, selection) => {
        queueSelection.current = selection;
        changeEditingQueueText(text, caret);
      }
    };
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const updateQueuedMessage = vi.fn()
  const toast = { error: vi.fn(), message: vi.fn() }
  const edit = new Function("text", "sideComposer", "appendBtwReferences", "readBtwReferences", "updateQueuedMessage", "toast",
    "extra", "editQueueLayout", "submissionText", "isGoalSlashCommandInput", code)
  return { ...edit(text, sideComposer, appendBtwReferences, readBtwReferences, updateQueuedMessage, toast,
    extra, editQueueLayout, submissionText, isGoalSlashCommandInput), updateQueuedMessage, toast }
}

describe("queued auxiliary edits", () => {
  it.each(["leftright", "left@photo.pngright"])(
    "edits authored V2 text independently of queue display %s", async display => {
      const left = { type: "text", text: "  left" }
      const photo = { type: "attachment", attachmentId: "photo" }
      const right = { type: "text", text: "right  " }
      const edit = bindQueuedEdit(display, false, { attachmentInputs: {
        files: [{ attachmentId: "photo" }], partsV2: [left, photo, right], userText: "  leftright  ",
        routeFingerprint: "f".repeat(64)
      } })
      expect(edit.open()).toBe("  leftright  ")
      edit.setText("  leftright  !")
      await edit.save()
      const updated = edit.updateQueuedMessage.mock.calls[0][1]
      expect(updated.attachmentInputs.partsV2).toEqual([left, photo, { type: "text", text: "right  !" }])
      expect(updated.attachmentInputs.userText).toBe("  leftright  !")
      expect(updated.attachmentInputs.routeFingerprint).toBe("f".repeat(64))
    }
  )
  it("keeps a manual command out of queue edits", async () => {
    const edit = bindQueuedEdit("original", false)
    edit.open()
    edit.setText("/compact 仅保留测试结论")
    await edit.save()
    expect(edit.updateQueuedMessage).not.toHaveBeenCalled()
    expect(edit.toast.error).toHaveBeenCalledOnce()
  })
  it("keeps an ordered Bot draft between repeated characters on a suffix edit", async () => {
    const text = { type: "text", text: "aa" }
    const photo = { type: "attachment", attachmentId: "photo" }
    const edit = bindQueuedEdit("aaaa", false, { botAttachmentSubmission: {
      parts: [text, photo, text], userText: "aaaa"
    } })
    expect(edit.open()).toBe("aaaa")
    edit.setText("aaaa!")
    await edit.save()
    expect(edit.updateQueuedMessage.mock.calls[0][1].botAttachmentSubmission.parts)
      .toEqual([text, photo, { type: "text", text: "aa!" }])
  })

  it.each([false, true])("tracks successive queue edits on both sides of the same file (Bot=%s)", async bot => {
    const photo = { type: "attachment", attachmentId: "photo" }
    const parts = [{ type: "text", text: "aa" }, photo, { type: "text", text: "aa" }]
    const edit = bindQueuedEdit("aaaa", false, bot
      ? { botAttachmentSubmission: { parts, userText: "aaaa" } }
      : { attachmentInputs: { partsV2: parts, userText: "aaaa", files: [{}] } })
    expect(edit.open()).toBe("aaaa")
    edit.setText("aaaaa", 2)
    edit.setText("aaaaa!", 6)
    await edit.save()
    const patch = edit.updateQueuedMessage.mock.calls[0][1]
    expect(bot ? patch.botAttachmentSubmission.parts : patch.attachmentInputs.partsV2).toEqual([
      { type: "text", text: "aaa" }, photo, { type: "text", text: "aa!" }
    ])
    expect(parts[0]).toEqual({ type: "text", text: "aa" })
  })

  it("does not replace the frozen layout or consent on an unchanged queue edit", async () => {
    const partsV2 = [{ type: "attachment", attachmentId: "photo" }]
    const edit = bindQueuedEdit("photo.png", false, {
      attachmentInputs: { partsV2, userText: "", files: [{}] }
    })
    expect(edit.open()).toBe("")
    await edit.save()
    expect(edit.updateQueuedMessage).toHaveBeenCalledExactlyOnceWith("queued", { text: "photo.png" })
  })

  it("uses the actual queue selection when replacement repeats the first character", async () => {
    const photo = { type: "attachment", attachmentId: "photo" }
    const partsV2 = [{ type: "text", text: "aa" }, photo, { type: "text", text: "aa" }]
    const edit = bindQueuedEdit("aaaa", false, { attachmentInputs: { files: [{}], partsV2 } })
    edit.open()
    edit.setText("a", 1, { start: 0, end: 4 })
    await edit.save()
    expect(edit.updateQueuedMessage.mock.calls[0][1].attachmentInputs.partsV2)
      .toEqual([photo, { type: "text", text: "a" }])
  })

  it.each(["", "  "])("sends a Bot attachment after clearing the queue body to %j", async text => {
    const photo = { type: "attachment", attachmentId: "photo" }
    const edit = bindQueuedEdit("ask", false, { botAttachmentSubmission: {
      parts: [{ type: "text", text: "ask" }, photo], userText: "ask"
    } })
    edit.open()
    edit.setText(text)
    await edit.save()
    const updated = edit.updateQueuedMessage.mock.calls[0][1]
    expect(validateBotDraft(updated)).toBeNull()
    const input = getQueuedBotMessageInput(updated)
    expect(input.message).toBe("📎 附件")
    expect(input.attachmentSubmission?.userText).toBe("")
    expect(submissionText(input.attachmentSubmission!.parts!)).toBe(text)
  })

  it.each([true, false])("only preserves untouched queued Bot mention IDs (retyped=%s)", async retyped => {
    const parts = [{ type: "text", text: "  @A x" }, { type: "attachment", attachmentId: "photo" }]
    const mention = { start: 0, end: 2, label: "A", botId: "selected-id" }
    const edit = bindQueuedEdit("@A x", false, {
      botAttachmentSubmission: { parts, userText: "@A x" }, botMentions: [mention]
    })
    expect(edit.open()).toBe("  @A x")
    if (retyped) edit.setText("   x", 2, { start: 2, end: 4 })
    edit.setText("  new @A x", retyped ? 8 : 6)
    await edit.save()
    const updated = edit.updateQueuedMessage.mock.calls[0][1]
    expect(validateBotDraft(updated)).toBeNull()
    expect(getQueuedBotMessageInput(updated).mentions ?? [])
      .toEqual(retyped ? [] : [{ ...mention, start: 4, end: 6 }])
  })

  it("does not guide an old draft when editing starts during design validation", async () => {
    const draft = { id: "design", text: "old" }
    const state: { queueEdit?: typeof draft } = {}
    const bindings = {
      threadId: "thread", isBtwSubmissionBlocked: () => false, hasActiveGoalRunning: false,
      getQueuedMessage: () => draft, referencedDesignSnapshots: () => ["snapshot"], parseCompactCommand,
      validateDesignDraft: vi.fn().mockResolvedValue(null),
      threadContext: { getThreadState: () => state },
      guidingQueuedMessageIdsRef: { current: new Set() }, updateQueuedMessage: vi.fn()
    }
    const script = ts.transpileModule("const guide = " + findCallback("handleGuideQueuedMessage"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const guide = new Function(...Object.keys(bindings), script + "\nreturn guide")(...Object.values(bindings))
    const pending = guide(draft)
    state.queueEdit = { ...draft, text: "new" }
    await pending
    expect(bindings.validateDesignDraft).toHaveBeenCalledOnce()
    expect(bindings.updateQueuedMessage).not.toHaveBeenCalled()
  })

  it("keeps unsaved edits through a failed save and refuses a change into a goal command", async () => {
    const edit = bindQueuedEdit("old", false)
    edit.open()
    edit.setText("/goal clear")
    await edit.save()
    expect(edit.updateQueuedMessage).not.toHaveBeenCalled()
    expect(edit.current()).toBe("/goal clear")
    edit.setText("new")
    edit.updateQueuedMessage.mockReturnValueOnce("not persisted")
    await edit.save()
    expect(edit.toast.error).toHaveBeenCalledWith("not persisted")
    expect(edit.current()).toBe("new")
    await edit.save()
    expect(edit.current()).toBe("")
  })
  it("validates the body separately and preserves long references on save", async () => {
    const body = "问".repeat(12000)
    const refs = [{ text: "甲".repeat(7000) }, { text: "乙".repeat(7000) }]
    const encoded = appendBtwReferences(body, refs)
    expect(encoded.length).toBeGreaterThan(24000)
    const edit = bindQueuedEdit(encoded)
    expect(edit.open()).toBe(body)
    edit.setText("问".repeat(24001))
    await edit.save()
    expect(edit.toast.error).toHaveBeenCalledOnce()
    expect(edit.updateQueuedMessage).not.toHaveBeenCalled()
    edit.setText(body)
    await edit.save()
    expect(edit.updateQueuedMessage).toHaveBeenLastCalledWith("queued", { text: encoded })
    edit.open()
    edit.setText("改问这一句")
    await edit.save()
    expect(edit.updateQueuedMessage).toHaveBeenLastCalledWith("queued", { text: appendBtwReferences("改问这一句", refs) })
  })

  it("saves a reference-only side draft and leaves the ordinary editor unchanged", async () => {
    const encoded = appendBtwReferences("", [{ text: "引用" }])
    const side = bindQueuedEdit(encoded)
    expect(side.open()).toBe("")
    await side.save()
    expect(side.updateQueuedMessage).toHaveBeenCalledWith("queued", { text: encoded })

    const main = bindQueuedEdit(encoded, false)
    expect(main.open()).toBe(encoded)
    main.setText("更新正文")
    await main.save()
    expect(main.updateQueuedMessage).toHaveBeenCalledWith("queued", { text: "更新正文" })
  })
})

// Render the production controls and their actual initializer dependencies, not a copy of
// the guard formula. Derived names and inline/parenthesized expressions are unrestricted.
// The rest of ChatContainer (streams, history, tools) is outside this composer contract.
function renderComposer(overrides: Record<string, unknown> = {}): string {
  const bindings: Record<string, unknown> = {
    React,
    chatUploadLabel,
    fairTextEnabled,
    THREAD_ATTACHMENT_SURFACES,
    MAX_ATTACHMENT_PICKER_FILES,
    MAX_ATTACHMENT_TOTAL_CHARS,
    IconPopoverButton,
    documentScope: null,
    Plus: () => null,
    Reply: () => null, X: () => null, botReplyDisplayText, cancelBotReply: vi.fn(),
    useHarnessNotifications: () => [],
    threadId: "thread",
    surface: "default",
    managedTurn: undefined,
    botReplyActions: undefined,
    draftBotReplyTo: null,
    historyOnly: false,
    historyLoading: false,
    historyRestorationFailed: false,
    historyRestorationPending: false,
    inputDisabled: false,
    composerControlsDisabled: false,
    firstSideQuestionPending: false,
    contextCompaction: null,
    contextReminderPending: false,
    readOnly: false,
    input: "",
    inputPlaceholder: "输入消息",
    compactDraftText,
    draftInline: undefined,
    attachments: [],
    mentionedFiles: [],
    selectedSkill: null,
    selectedBuiltinBrowser: false,
    inputRef: { current: null },
    inline: new InlineComposerSession(),
    attachmentV2WriteEnabled, legacyLiteralAttachmentError, compositionDraft: { current: null }, compositionText: null,
    promptHistory: { cancelPending: () => undefined },
    handleKeyDown: () => undefined,
    handleAttachClick: () => undefined,
    attachmentLoading: false,
    totalPendingFileCount: 0,
    totalPendingFileChars: 0,
    hasPendingFilePayload: false,
    composerRightClearanceClass: "",
    isDraftCreation: false,
    cn: (...values: unknown[]) => values.filter((value) => typeof value === "string").join(" "),
    ...overrides
  }
  const initializers = new Map<string, ts.Expression>()
  const controls: ts.JsxSelfClosingElement[] = []
  let reply: ts.JsxExpression | undefined
  const component = source.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "ChatContainer")
  if (!component?.body) throw new Error("ChatContainer function was not found")
  // Eager JSX bindings resolve in component scope, not inside asynchronous event handlers.
  for (const statement of [...source.statements, ...component.body.statements]) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer)
        initializers.set(declaration.name.text, declaration.initializer)
    }
  }
  function visit(node: ts.Node): void {
    if (ts.isJsxExpression(node) && node.expression && ts.isBinaryExpression(node.expression) &&
        node.getText(source).includes('className="bot-group-reply-draft"')) reply = node
    if (ts.isJsxSelfClosingElement(node)) {
      const text = node.getText(source)
      if (
        (node.tagName.getText(source) === "textarea" && text.includes("composer-textarea")) ||
        (node.tagName.getText(source) === "IconPopoverButton" &&
          text.includes('aria-label="添加文件"'))
      ) {
        controls.push(node)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (controls.length !== 2 || !reply) throw new Error("Composer input/attachment/reply control was not found")
  const declarations: string[] = []
  const included = new Set<string>(Object.keys(bindings))
  function dependencies(node: ts.Node): void {
    if (
      ts.isIdentifier(node) &&
      ((ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
        (ts.isPropertyAssignment(node.parent) && node.parent.name === node))
    )
      return
    if (ts.isIdentifier(node) && !included.has(node.text)) {
      const expression = initializers.get(node.text)
      if (expression) {
        included.add(node.text)
        dependencies(expression)
        declarations.push(`const ${node.text} = ${expression.getText(source)};`)
      }
    }
    ts.forEachChild(node, dependencies)
  }
  // Only eager JSX values need evaluating. Event-handler closures are not invoked by SSR.
  for (const control of controls) {
    for (const attribute of control.attributes.properties) {
      if (
        ts.isJsxAttribute(attribute) &&
        !attribute.name.getText(source).startsWith("on") &&
        attribute.initializer
      ) {
        dependencies(attribute.initializer)
      }
    }
  }
  const code = ts.transpileModule(
    `${declarations.join("\n")} return <>${reply.getText(source)}${controls.map((node) => node.getText(source)).join("\n")}</>;`,
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        module: ts.ModuleKind.None
      }
    }
  ).outputText
  function ComposerSlice(): React.ReactElement {
    return new Function(...Object.keys(bindings), code)(...Object.values(bindings))
  }
  return renderToStaticMarkup(React.createElement(ComposerSlice))
}

function expectAvailability(markup: string, blocked: boolean): void {
  const textarea = markup.match(/<textarea\b[^>]*>/u)?.[0]
  const attachment = markup.match(/<button\b[^>]*aria-label="添加文件"[^>]*>/u)?.[0]
  expect(textarea).toBeDefined()
  expect(attachment).toBeDefined()
  expect(/\sdisabled=""/u.test(textarea!)).toBe(blocked)
  expect(attachment).toContain(`aria-disabled="${blocked}"`)
}

function bindSideSubmit(overrides: Record<string, unknown>, route: Record<string, unknown> = {}) {
  const openSideQuestion = vi.fn()
  const error = vi.fn()
  const bindings = {
    submissionBlocked: false,
    input: "/btw What changed?",
    parseCompactCommand,
    contextCompaction: null,
    isLoading: false,
    pendingApproval: null,
    pendingUserInput: null,
    approvalQueue: [],
    queuedMessages: [],
    activeImageReceipt: null,
    imageReceiptCheckPending: false,
    submitInFlightRef: { current: new Set<string>() },
    currentThreadIdRef: { current: "thread" },
    toast: { info: vi.fn(), error },
    presentedDelivery: { current: undefined },
    surface: "default",
    desktopBtw: true,
    workspacePath: "/project",
    workspaceFiles: [],
    loadMoreWorkspaceMentionFiles: vi.fn(),
    inputCaret: 0,
    botCaret: 0,
    draftBotMentions: [],
    hasPendingFilePayload: false,
    selectedSkill: null,
    selectedBuiltinBrowser: false,
    draftBotReplyTo: null,
    draftInline: undefined,
    compactDraftText,
    mentionedFiles: [],
    managedTurn: undefined,
    managedTurnRef: { current: undefined },
    attachments: [],
    fileJobs: { hasUnresolved: () => false },
    uploadDraft: {},
    restoredBotDraft: null,
    restoredBotDraftError: null,
    readOnly: false,
    composerReadOnly: false,
    historyLoading: false,
    contextReminderPending: false,
    bizRetryPending: false,
    sideReferences: [],
    sideRestoring: false,
    sideSlash: null,
    threadId: "thread",
    useAppStore: (select: (state: Record<string, unknown>) => unknown) =>
      select({ mainView: "thread", currentThreadId: "thread", ...route }),
    promptHistory: { browsing: false },
    enabledSkillsForSlash: [],
    inline: new InlineComposerSession(),
    THREAD_ATTACHMENT_SURFACES, attachmentV2WriteEnabled, legacyLiteralAttachmentError,
    hasNarrowedAttachmentSelection, SELECTION_REFERENCE_ERROR,
    fairTextEnabled: () => true, selectionEntry: "ordinary",
    useSlashCommands: (params: Parameters<typeof buildSlashPopoverMode>[0]) => ({ mode: buildSlashPopoverMode(params) }),
    useAtFileMentions: (params: { disabled: boolean }) => params,
    BUILTIN_BROWSER_COMMAND,
    BOT_WORK_SLASH_COMMANDS,
    BTW_SLASH_COMMANDS,
    isBtwSubmissionBlocked: () => false,
    getSideQuestion: () => undefined,
    liveSubmitPreparingThreads: new Set<string>(),
    openSideQuestion,
    setError: error,
    ...overrides
  }
  const predicateNames = [
    "manualCompactionRunning",
    "compactDraft",
    "SIDE_COMPOSER_SLASH_COMMANDS",
    "sideComposer",
    "sideParentAvailable",
    "sideEntryAvailable",
    "btwAvailable",
    "isBtwInput",
    "slash",
    "desktopImageSurface", "managedUpload", "inlineEnabled", "writeEntry", "v2WriteEnabled",
    "allowWorkspaceImages",
    "inspectBotMention",
    "atFileMentions"
  ]
  const predicates: string[] = []
  let submit: ts.ArrowFunction | undefined
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (predicateNames.includes(node.name.text)) predicates.push(`const ${node.getText(source)};`)
      if (node.name.text === "handleSubmit" && node.initializer && ts.isArrowFunction(node.initializer)) {
        submit = node.initializer
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!submit || !ts.isBlock(submit.body)) throw new Error("Composer submit handler was not found")
  const parentStart = submit.body.statements.findIndex(statement => /^(?:const|let) submittedHistoryWorkspace\b/.test(statement.getText(source)))
  if (parentStart < 0) throw new Error("Ordinary submission boundary was not found")
  const routing = submit.body.statements.slice(0, parentStart).map(statement => statement.getText(source))
  const evaluate = new Function(...Object.keys(bindings), "referencedDesignSnapshots", `
    ${predicates.join("\n")}
    return { v2WriteEnabled, sideEntryAvailable, isBtwInput, slashMode: slash.mode, mentionPickerDisabled: atFileMentions.disabled, submit: async (e, defaultText = "") => {
      ${routing.join("\n")}
      return "parent";
    } };
  `)
  return { ...evaluate(...Object.values(bindings), referencedDesignSnapshots), openSideQuestion, error }
}

it("allocates live deferred @paths on submit while excluding legacy typed excerpts", async () => {
  let scope = "", allocation = ""
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "importScope")
      scope = node.initializer!.getText(source)
    if (ts.isTryStatement(node) && node.tryBlock.getText(source).includes("await window.api.file.allocateDraft("))
      allocation = ts.transpile(node.tryBlock.getText(source), { target: ts.ScriptTarget.ESNext })
    ts.forEachChild(node, visit)
  }
  visit(source)
  const allocateDraft = vi.fn()
  const window = { api: { file: { attachmentQa: {}, allocateDraft } } }
  const fileJobScope = { kind: "thread" as const, threadId: "ordinary", workspacePath: null }
  const expected = { ...fileJobScope, fairText: true as const, entry: "ordinary" as const }
  const ticket = { token: crypto.randomUUID(), attachmentId: crypto.randomUUID(), attempt: 1 }
  const file = { attachmentId: ticket.attachmentId, inlineAvailable: true as const, filename: "demo.txt", size: 5, content: "hello",
    filePath: "", mimeType: "text/plain", truncated: false, fairText: true as const,
    selectionEntry: expected.entry, selection: { entry: expected.entry, text: "auto" as const, figures: [] } }
  vi.stubGlobal("window", window)
  try {
    rememberQaImport(file, ticket, expected)
    const bind = new Function("fileJobScope", "window", "documentTickets", "assertLiveDeferredImports", `
      const currentModel = "m", authoredInput = "q", threadId = "ordinary"
      const threadContext = { getThreadState: () => ({}) }, canUseReader = true
      const fairText = true, selectionEntry = "ordinary", importScope = ${scope}
      return async (resolvedAttachments, attachments, coordinatorBlocksSelection = () => false) => ${allocation}
    `)(fileJobScope, window, documentTickets, assertLiveDeferredImports)
    await bind([file], [file])
    expect(allocateDraft).toHaveBeenCalledWith(expect.objectContaining(expected), [file], [ticket])
    await bind([file], [])
    expect(allocateDraft).toHaveBeenLastCalledWith(expect.objectContaining(expected), [file], undefined)
    const lazy = { ...file, inlineAvailable: undefined, deferredDocument: true as const, content: "" }
    rememberQaImport(lazy, ticket, expected)
    await bind([lazy], [])
    expect(allocateDraft).toHaveBeenLastCalledWith(expect.objectContaining(expected), [lazy], [ticket])
    expect(allocateDraft.mock.calls.at(-1)?.[0]).not.toHaveProperty("directDocumentsOnly")
    await bind([lazy], [lazy], () => true)
    expect(allocateDraft).toHaveBeenLastCalledWith(expect.objectContaining({ ...expected, directDocumentsOnly: true }), [lazy], undefined)
    await expect(bind([{ ...lazy }], [lazy])).rejects.toThrow("重新添加")
    expect(allocateDraft).toHaveBeenCalledTimes(4)
  } finally {
    vi.unstubAllGlobals()
  }
})

it("keeps a pending Bot draft for manual submission without scheduling a desktop handoff", async () => {
  const info = vi.fn()
  const setWaitingForFiles = vi.fn()
  const draft = bindSideSubmit({
    surface: "bot", input: "检查", hasPendingFilePayload: true, mayWaitForFiles: false,
    fileJobs: { hasUnresolved: () => true }, toast: { info }, setWaitingForFiles
  })
  expect(await draft.submit({ preventDefault: vi.fn() })).toBeUndefined()
  expect(info).toHaveBeenCalledWith(expect.stringContaining("请等待读取完成"))
  expect(setWaitingForFiles).not.toHaveBeenCalled()
})

it.each(["ready", "edit", "hidden", "stop", "new-model", "switch-to-bot", "bot", "bot-edit", "bot-composing"])(
  "only resubmits the unchanged visible draft after a pending file handoff (%s)", async change => {
    const row = { id: "a", attempt: 1, filename: "report.pdf", state: "reading" as const }
    const setWaitingForFiles = vi.fn()
    const draft = bindSideSubmit({
      input: "检查", hasPendingFilePayload: true, mayWaitForFiles: true,
      fileJobs: { hasUnresolved: () => true, controller: { snapshot: () => [row] } },
      queuedDraftPreparationLock: { current: new Set() }, fileSubmitVersion: () => "v",
      canAwaitFiles, waitForComposerFiles, setWaitingForFiles
    })
    expect(await draft.submit({ preventDefault: vi.fn() })).toBeUndefined()
    const waitingForFiles = setWaitingForFiles.mock.calls[0][0]
    if (change === "stop") waitingForFiles.cancel()
    const requestSubmit = vi.fn()
    const attachments = [{ draftJobId: "a", draftJobAttempt: 1 }]
    const bindings = {
      waitingForFiles, setWaitingForFiles, mayWaitForFiles: change !== "hidden", threadId: "t",
      surface: change.startsWith("bot") ? "bot" : "ordinary",
      inputRef: { current: change.startsWith("bot") || change === "switch-to-bot" ? null :
        { form: { requestSubmit }, value: change === "edit" ? "新草稿" : "检查" } },
      // A pending desktop submit must not move to the newly visible Bot editor.
      botInputRef: { current: { form: { requestSubmit }, composing: change === "bot-composing",
        value: change === "bot-edit" ? "新草稿" : "检查" } },
      compositionDraft: { current: null }, input: "检查", attachments,
      threadContext: { getThreadState: () => ({ draftAttachments: attachments }) },
      fileJobs: { controller: { snapshot: () => [{ ...row, state: "ready" }] } },
      fileSubmitVersion: () => change === "new-model" ? "v2" : "v"
    }
    const effect = new Function(...Object.keys(bindings),
      `return ${findLayoutEffectContaining("waitingForFiles.check")}`)(...Object.values(bindings))
    effect()
    effect()
    expect(requestSubmit).toHaveBeenCalledTimes(change === "ready" || change === "bot" ? 1 : 0)
    expect(setWaitingForFiles).toHaveBeenLastCalledWith(undefined)
  }
)

it("keeps one active composer while legacy attachment records are available", async () => {
  expect(source.text).not.toMatch(/attachmentQa\.active|useAttachmentQa/)
  const { submit } = bindSideSubmit({ input: "请总结附件" })
  expect(await submit({ preventDefault: vi.fn() })).toBe("parent")
})

it("shows the restored quote and cancellation control without Bot actions", () => {
  const markup = renderComposer({ draftBotReplyTo: { role: "assistant", id: "old", text: "旧结论" } })
  expect(markup).toContain("旧结论")
  expect(markup).toContain('aria-label="取消回复"')
})

it.each(["ordinary", "project", "feature"])("routes a %s document without a question only when the entry is enabled", async entry => {
  const fields = {
    input: "", hasPendingFilePayload: true, selectionEntry: entry,
    attachments: [{ deferredDocument: true, selection: { entry, text: "auto", figures: [] } }]
  }
  const draft = bindSideSubmit(fields)
  expect(await draft.submit({ preventDefault: vi.fn() })).toBe("parent")
  expect(draft.error).not.toHaveBeenCalled()
  expect(draft.openSideQuestion).not.toHaveBeenCalled()
  const disabled = bindSideSubmit({ ...fields, fairTextEnabled: () => false })
  expect(await disabled.submit({ preventDefault: vi.fn() })).toBeUndefined()
  expect(disabled.error).toHaveBeenCalledWith(expect.stringContaining("草稿已保留"))
})

it.each(["reply", "side"])("keeps a narrowed ordinary draft until the %s reference is removed", async kind => {
  const file = { selection: { entry: "ordinary", text: "head", figures: [] } }
  const base = { input: "检查", attachments: [file], hasPendingFilePayload: true }
  const extra = kind === "reply" ? { draftBotReplyTo: { role: "user", text: "原文" } }
    : { sideReferences: [{ text: "原文" }] }
  const blocked = bindSideSubmit({ ...base, ...extra })
  expect(await blocked.submit({ preventDefault: vi.fn() })).toBeUndefined()
  expect(blocked.error).toHaveBeenCalledWith(expect.stringContaining(SELECTION_REFERENCE_ERROR))
  expect(await bindSideSubmit(base).submit({ preventDefault: vi.fn() })).toBe("parent")
})

function bindSideReceipt(keepDesignDraft = false, ordinary = false) {
  const declarations = new Map<string, string>()
  let send = ""
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
        ["clearSubmittedReply", "clearClaimedDraft", "sidePromptAccepted", "designPromptAccepted", "pendingFileDraft"].includes(node.name.text)) {
      declarations.set(node.name.text, node.parent.parent.getText(source))
    }
    if (ts.isTryStatement(node) && node.tryBlock.statements.some(statement =>
      statement.getText(source).startsWith("history?.preview()"))) send = node.getText(source)
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!send || declarations.size !== 5) throw new Error("Composer receipt handler was not found")
  const input = "发送的草稿"
  const submittedReference = { text: "已经发送的引用" }
  const references = [submittedReference]
  const clearBtwReferences = vi.fn((_threadId, consumed: typeof references) => {
    for (const ref of consumed) references.splice(references.indexOf(ref), 1)
  })
  const claimedAttachments = [{ path: "/project/a.png" }]
  const claimedMentionedFiles = [{ path: "/project/a.ts" }]
  const draft = { draftInput: input, workspacePath: "/project",
    draftAttachments: claimedAttachments, draftMentionedWorkspaceFiles: claimedMentionedFiles }
  const setInput = vi.fn((value: string) => { draft.draftInput = value })
  const confirmBtwMessageDurable = vi.fn<(_threadId: string, _messageId: string) => Promise<boolean | undefined>>()
  const stream = { submit: vi.fn<(_value: unknown, options: {
    onPromptAccepted: (workspace: string) => void
    onSubmitError?: () => void
    config: { configurable: { hook_turn_id: string } }
  }) => Promise<void>>() }
  const isBtwSubmissionBlocked = vi.fn(() => false)
  const appendVisibleUserMessageWithTime = vi.fn()
  const history = { preview: vi.fn(), accept: vi.fn(), discard: vi.fn() }
  const setError = vi.fn()
  const bindings = {
    input,
    surface: ordinary ? "default" : "btw",
    inlineEnabled: false,
    compactEnabled: keepDesignDraft,
    sideComposer: !ordinary && !keepDesignDraft,
    deferredUserMessageId: ordinary ? undefined : "message-id",
    keepDesignDraft,
    designReferences: ["design-id"],
    currentThreadIdRef: { current: "side-id" },
    clearRejectedDesignDraft: vi.fn(),
    setRejectedDesignDraft: vi.fn(),
    releaseDraftText,
    keepComposerDraft: ordinary || keepDesignDraft,
    defaultText: "",
    threadId: "side-id",
    submitsSideReferences: true,
    sideReferences: [submittedReference],
    clearBtwReferences,
    claimedReply: null,
    threadContext: { getThreadState: () => draft, getThreadActions: () => ({
      setDraftInput: (text: string, _cursor: unknown, files: typeof claimedAttachments) => {
        draft.draftInput = text
        draft.draftAttachments = files
      },
      setDraftMentionedWorkspaceFiles: (files: typeof claimedMentionedFiles) => { draft.draftMentionedWorkspaceFiles = files }
    }) },
    detachFileDraft,
    releaseInlineFiles: vi.fn(),
    releaseImageSource: vi.fn(),
    unsubmittedOriginals: [],
    liveComposerSource: () => input,
    trimmedInput: input,
    managedTurn: undefined,
    keepImageDraft: false,
    imageSource: ordinary ? input : undefined,
    composedDraft: {},
    claimedAttachments,
    claimedMentionedFiles,
    setAttachments: (files: typeof claimedAttachments) => { draft.draftAttachments = files },
    setMentionedFiles: (files: typeof claimedMentionedFiles) => { draft.draftMentionedWorkspaceFiles = files },
    selectedSkill: null,
    browser: false,
    setInput,
    stream,
    confirmBtwMessageDurable,
    isBtwSubmissionBlocked,
    appendVisibleUserMessageWithTime,
    displayContent: input,
    fullMessage: input,
    hookTurnId: "message-id",
    currentModel: "model-id",
    submitAgentMode: "normal",
    liveSubmitPreparingThreads: new Set(["side-id"]),
    setActiveTurnStartTime: vi.fn(),
    submittedHistoryWorkspace: draft.workspacePath,
    isSameGitWorkspacePath: (left: string, right: string) => left === right,
    setError,
    history
  }
  const code = `return async () => { ${[...declarations.values()].join("\n")}\n${send} }`
  const submit = new Function(...Object.keys(bindings), code)(...Object.values(bindings)) as () => Promise<void>
  return { ...bindings, submit, draft, references }
}

function bindQueuedReceipt(
  sideComposer = true,
  { useDesign = false, compactStopRestorePending = false } = {}
) {
  let submit = ""
  let recovery = ""
  let pump = ""
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (node.name.text === "submitQueuedMessage" && ts.isCallExpression(node.initializer)) {
        const callback = node.initializer.arguments[0]
        if (ts.isArrowFunction(callback) && ts.isBlock(callback.body)) {
          const start = callback.body.statements.findIndex(statement => statement.getText(source).startsWith("const startTime ="))
          if (start >= 0) submit = callback.body.statements.slice(start).map(statement => statement.getText(source)).join("\n")
        }
      }
      if (node.name.text === "recoverQueuedSubmission") recovery = node.parent.parent.getText(source)
    }
    if (ts.isExpressionStatement(node) && node.getText(source).startsWith("submitQueuedMessage(next)")) pump = node.getText(source)
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!submit || !recovery || !pump) throw new Error("Queue receipt handler was not found")
  const state = { error: null as string | null, queueAutoDrainSuppressed: false }
  const next = { id: "queued-id", modelId: "model-id", text: "排队消息" }
  const reconcile = vi.fn<typeof window.api.agent.reconcileCurrentRunQueuedMessages>().mockResolvedValue({
    durableIds: [], pendingIds: [], injectedIds: []
  })
  const bindings = {
    next,
    sideComposer,
    compactEnabled: compactStopRestorePending,
    projectedCompactTurnOutcomes: new Map<string, "failed" | "interrupted">(),
    forgetCompactStopBeforeGuideReply: vi.fn<() => string[]>().mockReturnValue([]),
    recordCompactTurnOutcome: vi.fn(),
    setRestoredCompactStops: vi.fn(),
    compactStopRestorePending,
    threadId: "side-id",
    stream: { submit: vi.fn<(_value: unknown, options: {
      onPromptAccepted?: () => void
      onSubmitError?: () => void
    }) => Promise<void>>().mockResolvedValue(undefined) },
    window: { api: { agent: { reconcileCurrentRunQueuedMessages: reconcile } } },
    console: { warn: vi.fn() },
    threadContext: { getThreadState: () => state },
    isBtwSubmissionBlocked: vi.fn(() => false),
    setError: vi.fn(),
    fullMessage: "排队消息",
    currentModel: next.modelId,
    queuedModelId: next.modelId,
    submitAgentMode: "normal",
    queued: next,
    draftForSubmission: next,
    designReferences: useDesign ? ["design-id"] : [],
    currentThreadIdRef: { current: "side-id" },
    clearRejectedDesignDraft: vi.fn(),
    setRejectedDesignDraft: vi.fn(),
    getQueuedMessage: () => next,
    deleteQueuedMessage: vi.fn(),
    appendQueued: vi.fn(),
    queueSendPhases: new Map(),
    models: [{ id: next.modelId, available: true }],
    setActiveTurnStartTime: vi.fn(),
    clearFinishedWorkflowRun: vi.fn(),
    removeLocalMessage: vi.fn(),
    prependQueuedMessage: vi.fn(),
    submitInFlightRef: { current: new Set(["side-id"]) },
    releaseSubmitInFlightLock: vi.fn()
  }
  const code = ts.transpileModule(`
    const submitQueuedMessage = async () => { ${submit} };
    ${recovery}
    return () => ${pump};
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const drain = new Function(...Object.keys(bindings), code)(...Object.values(bindings)) as () => Promise<void>
  return { ...bindings, drain, reconcile, state }
}

it("keeps the Bot audience control beside submit inside the native composer", () => {
  const placements: string[] = []
  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "composerSendAction") {
      const bar = ts.findAncestor(node, parent => ts.isJsxElement(parent) &&
        parent.openingElement.attributes.properties.some(attr =>
          ts.isJsxAttribute(attr) && attr.name.getText(source) === "data-composer-actions"))
      const side = ts.findAncestor(node, ts.isJsxElement)
      if (bar && side && side !== bar) placements.push(side.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  expect(placements).toHaveLength(1)
  expect(placements[0]).toContain('type="submit"')
})

it.each([false, true])("resumes the main queue after leaving fullscreen preview (compact: %s)", async compactEnabled => {
  const app = ts.createSourceFile("App.tsx", readFileSync(new URL("../App.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let mainMount: ts.Expression | undefined
  function findMainMount(node: ts.Node): void {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(app) === "TabbedPanel") {
      const condition = ts.findAncestor(node, ancestor => ts.isBinaryExpression(ancestor) &&
        ancestor.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        ancestor.left.getText(app).includes("previewFullscreen"))
      if (condition && ts.isBinaryExpression(condition)) mainMount = condition.left
    }
    if (!mainMount) ts.forEachChild(node, findMainMount)
  }
  findMainMount(app)
  if (!mainMount) throw new Error("Main chat's fullscreen mount condition was not found")
  const isMounted = new Function("isAgentFocusActive", "previewFullscreen", "renderedMainView",
    `return ${mainMount.getText(app)}`) as (agentFocus: boolean, fullscreen: boolean, view: string) => boolean

  let effect: ts.ArrowFunction | undefined
  function findQueueDrain(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect") {
      const callback = node.arguments[0]
      if (ts.isArrowFunction(callback) && callback.getText(source).includes("const recoverQueuedSubmission")) {
        effect = callback
      }
    }
    if (!effect) ts.forEachChild(node, findQueueDrain)
  }
  findQueueDrain(source)
  if (!effect) throw new Error("Ordinary queue drain effect was not found")
  const draft = { id: "queued-draft", text: "Write the follow-up file" }
  const submitQueuedMessage = vi.fn(async () => true)
  const submitInFlightRef = { current: new Set<string>() }
  const bindings = {
    compactEnabled, submitQueuedMessage, submitInFlightRef, tryAcquireSubmitInFlightLock,
    releaseSubmitInFlightLock, nextOrdinaryQueuedMessage, isBtwSubmissionBlocked: () => false,
    threadId: "main", stream: {}, queuedMessages: [draft], queueSendPhases: new Map(),
    managedTurn: undefined, sideRestoring: false, queueAutoDrainSuppressed: false,
    pendingApproval: undefined, threadError: null, historyLoading: false, readOnly: false,
    contextReminderPending: false, bizRetryPending: false, hasActiveGoalRunning: false,
    activeImageReceipt: false, imageReceiptCheckPending: false, parkingImageIds: new Set(), editingImageIds: new Set()
  }
  const code = ts.transpileModule(`const run = (isLoading: boolean, editingQueueId?: string) => (${effect.getText(source)})();`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const drain = new Function(...Object.keys(bindings), `${code}\nreturn run`)(...Object.values(bindings)) as
    (isLoading: boolean, editingQueueId?: string) => void
  const updateChat = (fullscreen: boolean, isLoading: boolean): void => {
    if (isMounted(false, fullscreen, "thread")) drain(isLoading)
  }

  updateChat(false, true)
  updateChat(true, true)
  updateChat(true, false)
  drain(false, draft.id)
  expect(submitQueuedMessage).not.toHaveBeenCalled()
  updateChat(false, false)
  expect(submitQueuedMessage).toHaveBeenCalledExactlyOnceWith(draft)
  await vi.waitFor(() => expect(submitInFlightRef.current.size).toBe(0))
})

describe("Chat composer rendered decision guards", () => {
  it("blocks keyboard submission while draft skills are preparing without disabling input", async () => {
    const pending = bindSideSubmit({ input: "我的需求", submissionBlocked: true })
    expect(await pending.submit({ preventDefault: vi.fn() })).toBeUndefined()
    expect(pending.openSideQuestion).not.toHaveBeenCalled()
    const ready = bindSideSubmit({ input: "我的需求", submissionBlocked: false })
    expect(await ready.submit({ preventDefault: vi.fn() })).toBe("parent")
  })
  it("blocks resuming a paused queue while any visible draft is being edited", () => {
    const click = source.text.indexOf("onClick={() => resumeRepetitionQueue(")
    const button = source.text.slice(source.text.lastIndexOf("<button", click),
      source.text.indexOf("</button>", click) + "</button>".length)
    const code = ts.transpileModule(`return ${button}`, {
      compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 }
    }).outputText
    const render = new Function("React", "visibleQueuedMessages", "editingQueueId", code)
    const queue = [{ id: "first" }, { id: "second" }]
    expect(render(React, queue, "first").props.disabled).toBe(true)
    expect(render(React, queue, "second").props.disabled).toBe(true)
    expect(render(React, queue, null).props.disabled).toBe(false)
    expect(render(React, queue, "removed").props.disabled).toBe(false)
  })

  it("keeps the existing decision guards when a Bot adds its composer callbacks", () => {
    const managedTurn = { submitDraft: async () => {}, attachFiles: async () => {} }
    expectAvailability(renderComposer({ managedTurn }), false)
    expectAvailability(renderComposer({ managedTurn, historyLoading: true }), true)
    expectAvailability(renderComposer({ managedTurn, readOnly: true }), true)
    expectAvailability(renderComposer({ managedTurn, contextReminderPending: true }), true)
    const notifications = [{ type: "biz_retry", status: "pending", sourceThreadId: "thread" }]
    expectAvailability(
      renderComposer({ managedTurn, useHarnessNotifications: () => notifications }),
      true
    )
  })
  it("disables both controls for a pending Biz Retry and releases them when it disappears", () => {
    const notifications = [{ type: "biz_retry", status: "pending", sourceThreadId: "thread" }]
    expectAvailability(renderComposer({ useHarnessNotifications: () => notifications }), true)
    expectAvailability(renderComposer(), false)
  })

  it("keeps the main attachment picker available for images when the text budget is exhausted", () => {
    const budget = { totalPendingFileChars: MAX_ATTACHMENT_TOTAL_CHARS }
    expectAvailability(renderComposer(budget), false)

    const sideMarkup = renderComposer({ ...budget, surface: "btw" })
    expect(sideMarkup.match(/<button\b[^>]*aria-label="添加文件"[^>]*>/u)?.[0])
      .toContain('aria-disabled="true"')
  })

  it("waits for the first auxiliary question to be accepted before enabling the composer", () => {
    expectAvailability(renderComposer({ surface: "btw", firstSideQuestionPending: true }), true)
    expectAvailability(renderComposer({ surface: "btw" }), false)
  })

  it.each(["historyRestorationFailed", "historyRestorationPending"])("locks a side composer until recovery completes: %s", flag => {
    expectAvailability(renderComposer({ surface: "btw", [flag]: true }), true)
    expectAvailability(renderComposer({ [flag]: true }), false)
  })

  it.each([
    { hasPendingFilePayload: true },
    { selectedSkill: { name: "review" } },
    { selectedBuiltinBrowser: true },
    { draftBotReplyTo: {} },
    { desktopBtw: false },
    { surface: "harness-project" },
    { managedTurn: { ownerConversation: true } },
    { workspacePath: null }
  ])("keeps text and its existing payload on the original route when auxiliary entry is unavailable: %j", async overrides => {
    const { isBtwInput, slashMode, submit, openSideQuestion, error } = bindSideSubmit(overrides)
    expect(isBtwInput).toBe(false)
    expect(slashMode.kind).toBe("closed")
    expect(await submit({ preventDefault: vi.fn() })).toBe("parent")
    expect(openSideQuestion).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it("uses the project and feature rollout keys for the board's actual chat surfaces", () => {
    const board = readFileSync(resolve("src/renderer/src/components/harness-board/HarnessBoardView.tsx"), "utf8")
    const surfaces = /chatSurface=\{featureSlug \? "([^"]+)" : "([^"]+)"\}/.exec(board)
    expect(surfaces).toBeTruthy()
    const [, featureSurface, projectSurface] = surfaces!
    for (const [entry, surface, other] of [["feature", featureSurface, projectSurface], ["project", projectSurface, featureSurface]]) {
      const enabled = (key: string) => key !== entry
      expect(bindSideSubmit({ surface, attachmentV2WriteEnabled: enabled }).v2WriteEnabled).toBe(false)
      expect(bindSideSubmit({ surface: other, attachmentV2WriteEnabled: enabled }).v2WriteEnabled).toBe(true)
    }
  })

  it.each([{ desktopBtw: false }, { hasPendingFilePayload: true }])(
    "retains an existing /side skill when auxiliary entry is unavailable: %j",
    overrides => {
      const skill = { name: "side", source: "project", path: "/project/side/SKILL.md" }
      const parent = bindSideSubmit({ ...overrides, input: "/side", enabledSkillsForSlash: [skill] })
      expect(parent.isBtwInput).toBe(false)
      expect(parent.slashMode).toMatchObject({ kind: "slash", commands: [], skills: [skill] })
    }
  )

  it.each([
    "/btw 请读 @notes.txt 后回答",
    '/side Check @"release notes.md"',
    "/btw Compare @Makefile and the current build",
    "/btw How do I use @types/node?"
  ])("routes plain side questions to workspace file validation: %s", async input => {
    const { submit, openSideQuestion, error, mentionPickerDisabled } = bindSideSubmit({ input })
    expect(mentionPickerDisabled).toBe(true)
    expect(bindSideSubmit({ input, desktopBtw: false }).mentionPickerDisabled).toBe(false)
    await submit({ preventDefault: vi.fn() })
    expect(openSideQuestion).toHaveBeenCalledExactlyOnceWith(input.slice(input.indexOf(" ") + 1))
    expect(error).not.toHaveBeenCalled()
  })

  it("treats an email address in a side question as plain text", async () => {
    const side = bindSideSubmit({ input: "/btw Ask name@example.com for the report" })
    await side.submit({ preventDefault: vi.fn() })
    expect(side.openSideQuestion).toHaveBeenCalledExactlyOnceWith("Ask name@example.com for the report")
    expect(side.error).not.toHaveBeenCalled()
  })

  it("opens an eligible side command and leaves ordinary prompts on the parent submit path", async () => {
    const side = bindSideSubmit({ input: "/side What changed?" })
    expect(side.isBtwInput).toBe(true)
    expect(await side.submit({ preventDefault: vi.fn() })).toBeUndefined()
    expect(side.openSideQuestion).toHaveBeenCalledExactlyOnceWith("What changed?")
    expect(bindSideSubmit({ input: "/btw" }).slashMode).toMatchObject({
      kind: "slash", commands: [{ id: "btw" }]
    })
    for (const input of ["What changed?", "/goal status"]) {
      const parent = bindSideSubmit({ input })
      expect(parent.isBtwInput).toBe(false)
      expect(await parent.submit({ preventDefault: vi.fn() })).toBe("parent")
      expect(parent.error).not.toHaveBeenCalled()
    }
    expect(await side.submit({ preventDefault: vi.fn() }, "Suggested prompt")).toBe("parent")
    expect(side.openSideQuestion).toHaveBeenCalledOnce()
  })

  it.each(["workerFocusView", "subagentFocusView", "workflowAgentFocusView"])(
    "keeps auxiliary actions out of the active parent focus split: %s",
    async (focusView) => {
      const focused = { [focusView]: { threadId: "thread" } }
      const side = bindSideSubmit({}, focused)
      expect(side.sideEntryAvailable).toBe(false)
      expect(side.isBtwInput).toBe(false)
      expect(await side.submit({ preventDefault: vi.fn() })).toBe("parent")
      expect(side.openSideQuestion).not.toHaveBeenCalled()
      expect(side.error).not.toHaveBeenCalled()
      const other = bindSideSubmit({}, { [focusView]: { threadId: "another-thread" } })
      expect(other.sideEntryAvailable).toBe(true)
    }
  )

  it.each([{ currentThreadId: "another-thread" }, { mainView: "dashboard" }, { showCustomizeView: true }])(
    "only offers auxiliary chat for the active thread route: %j", route => {
      const parent = bindSideSubmit({ input: "/" }, route)
      expect(parent.sideEntryAvailable).toBe(false)
      expect(parent.slashMode).toMatchObject({
        kind: "slash", commands: [{ id: "goal" }, { id: BUILTIN_BROWSER_COMMAND.id }, { id: "compact" }]
      })
    }
  )

  it("keeps pasted or dropped files out of the text-only command editor", () => {
    const script = ts.transpileModule(`const guard = ${findCallback("guardCompactTransfer")}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const guard = new Function("toast", "setDragOver", script + "\nreturn guard")({ info: vi.fn() }, vi.fn())
    for (const key of ["clipboardData", "dataTransfer"]) {
      const plain = { files: [], items: [], types: ["text/plain"] }
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() }
      guard({ ...event, [key]: plain })
      expect(event.preventDefault).not.toHaveBeenCalled()
      for (const data of [{ files: [{}] }, { items: [{ kind: "file" }] }, { types: ["image/png", "text/plain"] }]) {
        guard({ ...event, [key]: { ...plain, ...data } })
      }
      expect(event.preventDefault).toHaveBeenCalledTimes(3)
      expect(event.stopPropagation).toHaveBeenCalledTimes(3)
    }
  })

  it("shows only editable instructions after selection and hides the command while compressing", () => {
    const input = "/compact 保留文件名和待办"
    const ready = renderComposer({ input })
    expect(ready).toContain("保留文件名和待办")
    expect(ready).not.toContain("/compact")
    expect(ready).toContain('aria-disabled="true"')
    const running = renderComposer({ input, contextCompaction: { phase: "started", manualThreadId: "thread" } })
    expectAvailability(running, true)
    expect(running).not.toContain("保留文件名和待办")
    expect(renderComposer({ input: "/compactly 保留原文" })).toContain("/compactly 保留原文")
    expect(renderComposer({ input, surface: "bot", managedTurn: {} })).toContain(input)
  })

  it.each([["/compact", ""], ["/compact 保留文件名和待办", "保留文件名和待办"]])(
    "routes %s to compaction without submitting a chat turn", async (input, focus) => {
      const compactContext = vi.fn(async () => "completed")
      const setInput = vi.fn()
      const chat = bindSideSubmit({
        input, compactContext, setInput, threadContext: { getThreadState: () => ({ draftInput: input }) }
      })
      expect(await chat.submit({ preventDefault: vi.fn() })).toBeUndefined()
      expect(compactContext).toHaveBeenCalledExactlyOnceWith(focus)
      expect(setInput).toHaveBeenCalledExactlyOnceWith("")
    }
  )

  it.each(["/compact", "/compact 保留报错原文"])("handles %s locally in the Bot work composer", async input => {
    const compactContext = vi.fn(async () => "completed")
    const setInput = vi.fn()
    const managedTurn = {
      manualCompactionWorkId: "work-1", submitDraft: vi.fn(),
      mentionOptions: { filesOnly: true, bots: [], groups: [] }
    }
    const surface = "bot"
    expect(bindSideSubmit({ surface, managedTurn, input: "/" }).slashMode).toMatchObject({
      kind: "slash", commands: [{ id: "compact" }]
    })
    const chat = bindSideSubmit({
      input, surface, managedTurn, compactContext, setInput,
      threadContext: { getThreadState: () => ({ draftInput: input }) }
    })
    expect(await chat.submit({ preventDefault: vi.fn() })).toBeUndefined()
    expect(compactContext).toHaveBeenCalledExactlyOnceWith(input.slice(8).trim(), "work-1")
    expect(managedTurn.submitDraft).not.toHaveBeenCalled()
    expect(setInput).toHaveBeenCalledExactlyOnceWith("")
  })

  it.each([undefined, {}, { ownerConversation: true }, { manualCompactionWorkId: "work-1" },
    { manualCompactionWorkId: "work-1", ownerConversation: true }])(
    "does not offer the workbench browser on Bot surfaces: %j", managedTurn => {
      for (const input of ["/browser", "/内置浏览器", "/网页操作"]) {
        const { slashMode } = bindSideSubmit({ surface: "bot", managedTurn, input })
        expect(slashMode).toMatchObject({ kind: "slash", commands: [] })
      }
    }
  )

  it.each([{}, { ownerConversation: true }, { mentionOptions: { bots: [], groups: [] } }])(
    "keeps /compact out of other Bot composers: %j", async managedTurn => {
      const compactContext = vi.fn()
      expect(bindSideSubmit({ surface: "bot", managedTurn, input: "/" }).slashMode)
        .toMatchObject({ kind: "slash", commands: [] })
      const chat = bindSideSubmit({ surface: "bot", managedTurn, input: "/compact", compactContext })
      expect(chat.slashMode).toMatchObject({ kind: "slash", commands: [] })
      expect(await chat.submit({ preventDefault: vi.fn() })).toBeUndefined()
      expect(compactContext).not.toHaveBeenCalled()
    }
  )

  it.each([{ isLoading: true }, { pendingApproval: {} }, { pendingUserInput: {} }, { queuedMessages: [{}] },
    { selectedSkill: {} }, { hasPendingFilePayload: true }, { managedTurn: {} }, { surface: "btw" }])(
    "never sends or queues blocked /compact commands: %j", async guard => {
      const compactContext = vi.fn()
      const chat = bindSideSubmit({ input: "/compact 重点保留结论", compactContext, ...guard })
      expect(await chat.submit({ preventDefault: vi.fn() })).toBeUndefined()
      expect(compactContext).not.toHaveBeenCalled()
    }
  )

  it("blocks a stale side submit handler as soon as closing begins", async () => {
    const side = bindSideSubmit({ surface: "btw", isBtwSubmissionBlocked: () => true, input: "后续问题" })
    expect(await side.submit({ preventDefault: vi.fn() })).toBeUndefined()
    expect(side.openSideQuestion).not.toHaveBeenCalled()
  })

  it.each([
    { accepted: true, edited: false }, { accepted: true, edited: true },
    { accepted: false, edited: false }, { accepted: false, edited: true }
  ])("detaches an ordinary file draft before admission and protects subsequent edits %o", async ({ accepted, edited }) => {
    const live = bindSideReceipt(false, true)
    const replacement = [{ path: "/project/next.pdf" }]
    live.stream.submit.mockImplementation(async (_input, options) => {
      expect(live.draft).toMatchObject({ draftInput: "", draftAttachments: [], draftMentionedWorkspaceFiles: [] })
      expect(live.releaseInlineFiles).not.toHaveBeenCalled()
      live.currentThreadIdRef.current = "other"
      if (edited) {
        live.draft.draftInput = "继续"
        live.draft.draftAttachments = replacement
      }
      if (accepted) options.onPromptAccepted("/project")
    })
    await live.submit()
    expect(live.draft.draftInput).toBe(edited ? "继续" : accepted ? "" : live.input)
    expect(live.draft.draftAttachments).toEqual(edited ? replacement : accepted ? [] : live.claimedAttachments)
    expect(live.draft.draftMentionedWorkspaceFiles).toEqual(edited || accepted ? [] : live.claimedMentionedFiles)
    expect(live.releaseInlineFiles).toHaveBeenCalledTimes(edited || accepted ? 1 : 0)
  })

  it("consumes a side draft on its stream receipt without another lookup", async () => {
    const side = bindSideReceipt()
    side.stream.submit.mockImplementation(async (_input, options) => options.onPromptAccepted("/project"))
    await side.submit()
    expect(side.confirmBtwMessageDurable).not.toHaveBeenCalled()
    expect(side.appendVisibleUserMessageWithTime).toHaveBeenCalledExactlyOnceWith(side.input, { id: "message-id" })
    expect(side.draft.draftInput).toBe("")
    expect(side.references).toEqual([])
  })

  it.each([false, true])("checks a lost side receipt by ID and consumes only the submitted draft (edited: %s)", async edited => {
    const side = bindSideReceipt()
    side.stream.submit.mockImplementation(async (_input, options) => {
      expect(options.config?.configurable.hook_turn_id).toBe("message-id")
      if (edited) {
        side.draft.draftInput += " "
        side.references.push({ text: "新引用" })
      }
    })
    side.confirmBtwMessageDurable.mockResolvedValue(true)
    await side.submit()
    expect(side.confirmBtwMessageDurable).toHaveBeenCalledExactlyOnceWith("side-id", "message-id")
    expect(side.appendVisibleUserMessageWithTime).not.toHaveBeenCalled()
    expect(side.history.accept).toHaveBeenCalledOnce()
    expect(side.draft.draftInput).toBe(edited ? side.input + " " : "")
    expect(side.references).toEqual(edited ? [{ text: "新引用" }] : [])
  })

  it("keeps only new attachments when a side receipt arrives after further editing", async () => {
    const side = bindSideReceipt()
    const nextImage = { path: "/project/b.png" }
    const nextMention = { path: "/project/b.ts" }
    side.stream.submit.mockImplementation(async (_input, options) => {
      side.draft.draftAttachments = [...side.draft.draftAttachments, nextImage]
      side.draft.draftMentionedWorkspaceFiles = [...side.draft.draftMentionedWorkspaceFiles, nextMention]
      options.onPromptAccepted("/project")
    })
    await side.submit()
    expect(side.draft.draftAttachments).toEqual([nextImage])
    expect(side.draft.draftMentionedWorkspaceFiles).toEqual([nextMention])
  })

  it.each([false, undefined])("keeps an unconfirmed side draft and its references (durable: %s)", async durable => {
    const side = bindSideReceipt()
    side.stream.submit.mockResolvedValue(undefined)
    side.confirmBtwMessageDurable.mockResolvedValue(durable)
    await side.submit()
    expect(side.setInput).not.toHaveBeenCalled()
    expect(side.clearBtwReferences).not.toHaveBeenCalled()
    expect(side.history.accept).not.toHaveBeenCalled()
    if (durable === undefined) expect(side.setError).toHaveBeenCalledWith(expect.stringContaining("核对对话记录"))
    else expect(side.setError).not.toHaveBeenCalled()
  })

  it("leaves the side draft untouched when its tab closes during receipt recovery", async () => {
    const side = bindSideReceipt()
    side.stream.submit.mockResolvedValue(undefined)
    side.confirmBtwMessageDurable.mockImplementation(async () => {
      side.isBtwSubmissionBlocked.mockReturnValue(true)
      return true
    })
    await side.submit()
    expect(side.setInput).not.toHaveBeenCalled()
    expect(side.clearBtwReferences).not.toHaveBeenCalled()
    expect(side.setError).not.toHaveBeenCalled()
  })

  it.each([false, true])("reconciles a stopped side queue entry by its stable ID (durable: %s)", async durable => {
    const queue = bindQueuedReceipt()
    queue.state.queueAutoDrainSuppressed = true
    queue.reconcile.mockResolvedValue({ pendingIds: [], injectedIds: [], durableIds: durable ? [queue.next.id] : [] })
    await queue.drain()
    expect(queue.reconcile).toHaveBeenCalledExactlyOnceWith("side-id", [queue.next.id])
    expect(queue.setError).not.toHaveBeenCalled()
    if (durable) {
      expect(queue.removeLocalMessage).not.toHaveBeenCalled()
      expect(queue.prependQueuedMessage).not.toHaveBeenCalled()
    } else {
      expect(queue.removeLocalMessage).toHaveBeenCalledExactlyOnceWith(queue.next.id)
      expect(queue.prependQueuedMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(queue.next))
    }
    expect(queue.releaseSubmitInFlightLock).toHaveBeenCalledOnce()
  })

  it("parks an ambiguous side queue entry for reconciliation and does not mutate a closing tab", async () => {
    const queue = bindQueuedReceipt()
    queue.reconcile.mockRejectedValue(new Error("disconnected"))
    await queue.drain()
    expect(queue.prependQueuedMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...queue.next, handoffRequestedAt: expect.any(Date)
    }))
    const closing = bindQueuedReceipt()
    closing.reconcile.mockImplementation(async () => {
      closing.isBtwSubmissionBlocked.mockReturnValue(true)
      return { pendingIds: [], injectedIds: [], durableIds: [] }
    })
    await closing.drain()
    expect(closing.removeLocalMessage).not.toHaveBeenCalled()
    expect(closing.prependQueuedMessage).not.toHaveBeenCalled()
    expect(closing.setError).not.toHaveBeenCalled()
  })

  it.each([false, true])("offers composer recovery only when a design send was unaccepted (accepted: %s)", async accepted => {
    const composer = bindSideReceipt(true)
    composer.stream.submit.mockImplementation(async (_input, options) => {
      if (accepted) options.onPromptAccepted("/project")
      options.onSubmitError?.()
    })
    await composer.submit()
    expect(composer.stream.submit).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ trackCompactOutcome: true })
    )
    if (accepted) {
      expect(composer.clearRejectedDesignDraft).toHaveBeenCalledExactlyOnceWith(composer.input)
      expect(composer.setRejectedDesignDraft).not.toHaveBeenCalled()
      expect(composer.draft.draftInput).toBe("")
    } else {
      expect(composer.setRejectedDesignDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        threadId: "side-id", text: composer.input
      }))
      expect(composer.draft.draftInput).toBe(composer.input)
    }
  })

  it.each([false, true])("offers queue recovery only when a design send was unaccepted (accepted: %s)", async accepted => {
    const queue = bindQueuedReceipt(false, { useDesign: true, compactStopRestorePending: true })
    queue.stream.submit.mockImplementation(async (_input, options) => {
      if (accepted) options.onPromptAccepted?.()
      options.onSubmitError?.()
    })
    await queue.drain()
    if (accepted) {
      expect(queue.clearRejectedDesignDraft).toHaveBeenCalledExactlyOnceWith(queue.next.text, queue.next.id)
      expect(queue.setRejectedDesignDraft).not.toHaveBeenCalled()
      expect(queue.deleteQueuedMessage).toHaveBeenCalledExactlyOnceWith(queue.next.id)
      expect(queue.recordCompactTurnOutcome).toHaveBeenCalledExactlyOnceWith(queue.next.id, "retried")
    } else {
      expect(queue.recordCompactTurnOutcome).not.toHaveBeenCalled()
      expect(queue.setRejectedDesignDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        threadId: "side-id", queuedId: queue.next.id
      }))
      expect(queue.deleteQueuedMessage).not.toHaveBeenCalled()
    }
  })

  it("hides design recovery on a thread switch, after editing, or after removing a queue item", () => {
    const start = source.text.indexOf("const visibleRejectedDesignDraft =")
    const end = source.text.indexOf("  useEffect", start)
    const visible = new Function("rejectedDesignDraft", "threadId", "queuedMessages", "previewInput",
      source.text.slice(start, end) + "return visibleRejectedDesignDraft")
    const draft = { threadId: "origin", text: "原始设计请求", ids: ["design-id"] }
    const queuedDraft = { ...draft, queuedId: "queue-id" }
    expect(visible(draft, "origin", [], " 原始设计请求 ")).toBe(draft)
    expect(visible(draft, "other", [], draft.text)).toBeUndefined()
    expect(visible(draft, "origin", [], "已编辑")).toBeUndefined()
    expect(visible(queuedDraft, "origin", [{ id: "queue-id", text: draft.text }], "")).toBe(queuedDraft)
    expect(visible(queuedDraft, "origin", [{ id: "queue-id", text: "已编辑" }], "")).toBeUndefined()
    expect(visible(queuedDraft, "origin", [], draft.text)).toBeUndefined()
  })

  it("skips queue recovery for a side receipt and preserves ordinary queue handling", async () => {
    const side = bindQueuedReceipt()
    side.stream.submit.mockImplementation(async (_input, options) => options.onPromptAccepted?.())
    await side.drain()
    const ordinary = bindQueuedReceipt(false)
    await ordinary.drain()
    expect(side.reconcile).not.toHaveBeenCalled()
    expect(ordinary.reconcile).not.toHaveBeenCalled()
  })

  it.each(["failed", "interrupted"] as const)(
    "clears the previous %s state only when the retried draft is accepted",
    async (outcome) => {
      const queue = bindQueuedReceipt(false)
      queue.projectedCompactTurnOutcomes.set(queue.next.id, outcome)
      await queue.drain()
      expect(queue.recordCompactTurnOutcome).not.toHaveBeenCalled()
      queue.stream.submit.mockImplementation(async (_input, options) => options.onPromptAccepted?.())
      await queue.drain()
      expect(queue.recordCompactTurnOutcome).toHaveBeenCalledExactlyOnceWith(queue.next.id, "retried")
      const [update] = queue.setRestoredCompactStops.mock.calls[0]
      expect(update({ threadId: queue.threadId, userMessageIds: [queue.next.id, "sibling"] })).toEqual({
        threadId: queue.threadId,
        userMessageIds: ["sibling"]
      })
    }
  )

  it("suppresses an unresolved historical stop once the draft has been accepted", async () => {
    const queue = bindQueuedReceipt(false, { compactStopRestorePending: true })
    queue.stream.submit.mockImplementation(async (_input, options) => options.onPromptAccepted?.())
    await queue.drain()
    expect(queue.recordCompactTurnOutcome).toHaveBeenCalledExactlyOnceWith(queue.next.id, "retried")
  })

  it("clears a stopped guide when its original queued prompt is accepted again", async () => {
    const queue = bindQueuedReceipt(false)
    queue.forgetCompactStopBeforeGuideReply.mockReturnValue(["first-guide"])
    await queue.drain()
    expect(queue.forgetCompactStopBeforeGuideReply).not.toHaveBeenCalled()
    expect(queue.recordCompactTurnOutcome).not.toHaveBeenCalled()
    queue.stream.submit.mockImplementation(async (_input, options) => options.onPromptAccepted?.())
    await queue.drain()
    expect(queue.recordCompactTurnOutcome.mock.calls).toEqual([
      [queue.next.id, "retried"], ["first-guide", "retried"]
    ])
    const [update] = queue.setRestoredCompactStops.mock.calls[0]
    expect(update({ threadId: queue.threadId, userMessageIds: ["first-guide", "sibling"] })).toEqual({
      threadId: queue.threadId, userMessageIds: ["sibling"]
    })
  })

  it.each([[true, true], [true, false], [false, true]] as const)(
    "uses the appropriate Stop path for compact=%s and cancelled=%s", async (compactEnabled, cancelled) => {
    const text = source.getFullText()
    const start = text.indexOf("  const handleCancel = async")
    const end = text.indexOf("  const cancelFocusedTurn", start)
    const code = ts.transpileModule(text.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText
    const main = Promise.withResolvers<boolean>()
    const browser = Promise.withResolvers<string>()
    const bindings = {
      managedTurn: undefined,
      scheduledTaskLoading: false,
      threadId: "thread",
      threadContext: { suppressCoordinatorNotificationAutoRun: vi.fn() },
      isLoading: true,
      imageReceiptCandidates: [],
      setQueueAutoDrainSuppressed: vi.fn(),
      compactEnabled,
      stream: { getActiveUserMessageId: () => undefined, stop: vi.fn(async () => {}), stopWithOutcome: vi.fn(() => browser.promise) },
      window: { api: { agent: { cancel: vi.fn(() => main.promise) } } },
      isManagedRunSessionActive: false,
      goalUi: {},
      recordCompactTurnOutcome: vi.fn()
    }
    const cancel = new Function(...Object.keys(bindings), `${code}\nreturn handleCancel;`)(
      ...Object.values(bindings)
    ) as (event: { preventDefault: () => void; stopPropagation: () => void }) => Promise<void>
    const stopping = cancel({ preventDefault: vi.fn(), stopPropagation: vi.fn() })
    expect(bindings.setQueueAutoDrainSuppressed).toHaveBeenCalledWith(true)
    expect(bindings.window.api.agent.cancel).toHaveBeenCalledWith(
      "thread", compactEnabled ? { reportForeground: true } : undefined
    )
    expect(bindings.stream.stop).toHaveBeenCalledTimes(compactEnabled ? 0 : 1)
    expect(bindings.stream.stopWithOutcome).toHaveBeenCalledTimes(compactEnabled ? 1 : 0)
    main.resolve(cancelled)
    await Promise.resolve()
    expect(bindings.recordCompactTurnOutcome).not.toHaveBeenCalled()
    if (compactEnabled) browser.resolve("committed-guide")
    await stopping
    if (compactEnabled && cancelled) {
      expect(bindings.recordCompactTurnOutcome).toHaveBeenCalledExactlyOnceWith("committed-guide", "interrupted")
    } else {
      expect(bindings.recordCompactTurnOutcome).not.toHaveBeenCalled()
    }
  })

  function bindSideOpen(openBtw: (parentId: string, modelId: string, first?: { text: string }) => Promise<string>) {
    const moduleDeclarations: string[] = []
    const composerDeclarations: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isVariableStatement(node) && node.declarationList.declarations.some(
        declaration => declaration.name.getText(source) === "openingSideRequests"
      )) {
        const scope = node.parent === source ? moduleDeclarations : composerDeclarations
        scope.push(node.getText(source))
      }
      if (ts.isFunctionDeclaration(node) &&
        (node.name?.text === "openSideQuestion" || node.name?.text === "addSideSelection")) {
        composerDeclarations.push(node.getText(source))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    const { outputText } = ts.transpileModule(`
      ${moduleDeclarations.join("\n")}
      return ({ threadId, input, threadContext, setInput }) => {
        ${composerDeclarations.join("\n")}
        return { openSideQuestion, addSideSelection };
      };
    `, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } })
    const addBtwReference = vi.fn()
    const completeFocus = vi.fn()
    const preparePromptHistory = vi.fn(() => ({ accept: vi.fn(), discard: vi.fn() }))
    const bindings = {
      preparePromptHistory,
      historyWorkspace: "/project",
      isSameGitWorkspacePath: (left: string, right?: string) => left === right,
      useRef: (current: unknown) => ({ current }),
      currentModel: "model",
      models: [{ id: "model", available: true }],
      MAX_INPUT_CHARS: 16000,
      useAppStore: { getState: () => ({ rightModule: "work" }) },
      useBtwChat: { getState: () => ({ selected: {}, tabs: [] }) },
      prepareBtwComposerFocus: () => completeFocus,
      toast: { error: vi.fn() },
      openBtw,
      isBtwSubmissionBlocked: () => false,
      addBtwReference
    }
    const mount = new Function(...Object.keys(bindings), outputText)(...Object.values(bindings))
    return { mount, addBtwReference, completeFocus, preparePromptHistory }
  }

  it("deduplicates the same command across composer remounts while allowing a different question", async () => {
    const completions: Array<(id: string) => void> = []
    const openBtw = vi.fn(() => new Promise<string>(resolve => { completions.push(resolve) }))
    const { mount } = bindSideOpen(openBtw)
    const draft = { draftInput: "/btw First question" }
    const setInput = vi.fn((input: string) => { draft.draftInput = input })
    const threadContext = { getThreadState: () => draft }
    const initial = mount({ threadId: "parent", input: draft.draftInput, setInput, threadContext })
    const first = initial.openSideQuestion("First question")
    const remounted = mount({ threadId: "parent", input: draft.draftInput, setInput, threadContext })
    const repeated = remounted.openSideQuestion("First question")
    expect(openBtw).toHaveBeenCalledOnce()

    draft.draftInput = "/btw Second question"
    const changed = mount({ threadId: "parent", input: draft.draftInput, setInput, threadContext })
    const second = changed.openSideQuestion("Second question")
    expect(openBtw).toHaveBeenCalledTimes(2)
    completions[0]("first-tab")
    await expect(first).resolves.toBe("first-tab")
    await expect(repeated).resolves.toBe("first-tab")
    expect(draft.draftInput).toBe("/btw Second question")
    completions[1]("second-tab")
    await expect(second).resolves.toBe("second-tab")
    expect(draft.draftInput).toBe("")

    const reopened = remounted.openSideQuestion("First question")
    expect(openBtw).toHaveBeenCalledTimes(3)
    completions[2]("reopened-tab")
    await expect(reopened).resolves.toBe("reopened-tab")
  })

  it("keeps the parent draft and discards its history receipt when file validation refuses a side question", async () => {
    const { mount, preparePromptHistory } = bindSideOpen(vi.fn().mockRejectedValue(new Error("当前草稿已保留")))
    const draft = { draftInput: "/btw Please read @notes.txt" }
    const setInput = vi.fn()
    const { openSideQuestion } = mount({ threadId: "parent", input: draft.draftInput, setInput,
      threadContext: { getThreadState: () => draft } })

    await expect(openSideQuestion("Please read @notes.txt")).resolves.toBeUndefined()
    expect(setInput).not.toHaveBeenCalled()
    expect(preparePromptHistory.mock.results[0].value.discard).toHaveBeenCalledOnce()
  })

  it("consumes a submitted alias without creating another tab for the same question", async () => {
    let finishOpening!: (id: string) => void
    const openBtw = vi.fn(() => new Promise<string>(resolve => { finishOpening = resolve }))
    const { mount, completeFocus, preparePromptHistory } = bindSideOpen(openBtw)
    const draft = { draftInput: "/btw First question" }
    const setInput = vi.fn((input: string) => { draft.draftInput = input })
    const threadContext = { getThreadState: () => draft }
    const submit = () => mount({ threadId: "parent", input: draft.draftInput, setInput, threadContext })
      .openSideQuestion("First question")

    const first = submit()
    draft.draftInput = "/side First question"
    const alias = submit()
    expect(preparePromptHistory).toHaveBeenCalledExactlyOnceWith("/project", "/btw First question")
    expect(openBtw).toHaveBeenCalledOnce()
    finishOpening("side")
    await expect(Promise.all([first, alias])).resolves.toEqual(["side", "side"])
    expect(setInput).toHaveBeenCalledExactlyOnceWith("")
    expect(completeFocus).toHaveBeenLastCalledWith("side")
  })

  it("adds both transcript selections when the first side tab is still opening", async () => {
    let finishOpening!: (id: string) => void
    const openBtw = vi.fn(() => new Promise<string>(resolve => { finishOpening = resolve }))
    const { mount, addBtwReference } = bindSideOpen(openBtw)
    const { addSideSelection } = mount({ threadId: "parent", threadContext: { getThreadState: () => ({}) } })
    const first = { parentId: "parent", rowId: "one", role: "assistant", text: "First quote" }
    const second = { parentId: "parent", rowId: "two", role: "assistant", text: "Second quote" }
    const additions = [addSideSelection(first), addSideSelection(second)]
    expect(openBtw).toHaveBeenCalledOnce()
    finishOpening("side")
    await Promise.all(additions)
    expect(addBtwReference.mock.calls).toEqual([["side", first], ["side", second]])
  })

  it("consumes a submitted side command when a transcript selection is opening the tab", async () => {
    let finishOpening!: (id: string) => void
    const openBtw = vi.fn(() => new Promise<string>(resolve => { finishOpening = resolve }))
    const { mount, addBtwReference, completeFocus } = bindSideOpen(openBtw)
    const draft = { draftInput: "" }
    const setInput = vi.fn((input: string) => { draft.draftInput = input })
    const threadContext = { getThreadState: () => draft }
    const composer = () => mount({ threadId: "parent", input: draft.draftInput, setInput, threadContext })
    const reference = { parentId: "parent", rowId: "one", role: "assistant", text: "Quoted text" }

    const selection = composer().addSideSelection(reference)
    draft.draftInput = "/btw"
    const command = composer().openSideQuestion("")
    expect(openBtw).toHaveBeenCalledOnce()
    finishOpening("side")
    await Promise.all([selection, command])
    expect(addBtwReference).toHaveBeenCalledExactlyOnceWith("side", reference)
    expect(setInput).toHaveBeenCalledExactlyOnceWith("")
    expect(completeFocus).toHaveBeenLastCalledWith("side")
  })

  it.each([
    { type: "biz_retry", status: "pending", sourceThreadId: "other-thread" },
    { type: "biz_retry", status: "resolved", sourceThreadId: "thread" },
    { type: "human_gate", status: "pending", sourceThreadId: "thread" }
  ])(
    "does not treat unrelated or completed notifications as a Biz Retry blocker: %j",
    (notification) => {
      expectAvailability(renderComposer({ useHarnessNotifications: () => [notification] }), false)
    }
  )

  it.each(["readOnly", "contextReminderPending"])("retains the independent %s guard", (guard) => {
    expectAvailability(renderComposer({ [guard]: true }), true)
  })

  it("retains the independent input and attachment runtime guards", () => {
    const input = renderComposer({ inputDisabled: true })
    expect(input.match(/<textarea\b[^>]*>/u)?.[0]).toContain('disabled=""')
    expect(input.match(/<button\b[^>]*aria-label="添加文件"[^>]*>/u)?.[0]).toContain(
      'aria-disabled="false"'
    )
    const controls = renderComposer({ composerControlsDisabled: true })
    expect(controls.match(/<textarea\b[^>]*>/u)?.[0]).not.toContain('disabled=""')
    expect(controls.match(/<button\b[^>]*aria-label="添加文件"[^>]*>/u)?.[0]).toContain(
      'aria-disabled="true"'
    )
  })
})
