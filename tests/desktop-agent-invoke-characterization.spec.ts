/**
 * Characterization contract for the existing desktop agent execution path.
 *
 * This suite intentionally tests source shape instead of launching Electron or
 * a model.  The desktop handler is a large stateful orchestration boundary; the
 * assertions below freeze the ownership, preparation, Runtime and cleanup
 * ordering that the unified-bot work must preserve while shared stateless
 * pieces are extracted in later PRs.
 *
 * Run:
 *   npx tsx tests/desktop-agent-invoke-characterization.spec.ts
 */

import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const PROJECT_ROOT = resolve(__dirname, "..")

function read(relativePath: string): string {
  return readFileSync(join(PROJECT_ROOT, relativePath), "utf8").replace(/\r\n/g, "\n")
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function assertIncludes(source: string, expected: string, label: string): void {
  assert(source.includes(expected), `${label}: missing ${JSON.stringify(expected)}`)
}

function assertNotIncludes(source: string, expected: string, label: string): void {
  assert(!source.includes(expected), `${label}: unexpectedly includes ${JSON.stringify(expected)}`)
}

function assertOccurrences(source: string, needle: string, expected: number, label: string): void {
  const actual = source.split(needle).length - 1
  assert(actual === expected, `${label}: expected ${expected} occurrences, got ${actual}`)
}

function assertSourceOrder(source: string, markers: string[], label: string): void {
  let previous = -1
  for (const marker of markers) {
    const current = source.indexOf(marker)
    assert(current >= 0, `${label}: missing ${JSON.stringify(marker)}`)
    assert(current > previous, `${label}: ${JSON.stringify(marker)} is out of order`)
    previous = current
  }
}

function sliceBetween(source: string, start: string, end: string, label: string): string {
  const startIndex = source.indexOf(start)
  const endIndex = source.indexOf(end, startIndex + start.length)
  assert(startIndex >= 0, `${label}: missing start marker ${JSON.stringify(start)}`)
  assert(endIndex > startIndex, `${label}: missing end marker ${JSON.stringify(end)}`)
  return source.slice(startIndex, endIndex)
}

const agentIpc = read("src/main/ipc/agent.ts")
const runtime = read("src/main/agent/runtime.ts")
const standardTurn = read("src/main/agent/standard-thread-turn.ts")
const sandboxIpc = read("src/main/ipc/sandbox.ts")
const approvalBroker = read("src/main/agent/approval-decision-broker.ts")

const invoke = sliceBetween(
  agentIpc,
  "// Handle agent invocation with streaming",
  "// Handle agent resume (after interrupt approval/rejection via useStream)",
  "agent:invoke handler"
)
const resume = sliceBetween(
  agentIpc,
  "// Handle agent resume (after interrupt approval/rejection via useStream)",
  "// Handle HITL interrupt response",
  "agent:resume handler"
)
const interrupt = sliceBetween(
  agentIpc,
  "// Handle HITL interrupt response",
  "// Handle cancellation",
  "agent:interrupt handler"
)
const cancel = sliceBetween(agentIpc, "// Handle cancellation", "\n}\n", "agent:cancel handler")

function testForegroundHandlerInventory(): void {
  assertIncludes(invoke, '"agent:invoke"', "invoke IPC remains registered")
  assertIncludes(resume, '"agent:resume"', "resume IPC remains registered")
  assertIncludes(interrupt, 'ipcMain.on("agent:interrupt"', "interrupt IPC remains registered")
  for (const [name, handler] of [["invoke", invoke], ["resume", resume], ["interrupt", interrupt]]) {
    assertIncludes(handler, "chatWindowForSender(event, getChatWindow)", name + " authenticates the renderer document")
    assertIncludes(handler, "assertChatAttachmentWindow(event, getChatWindow)", name + " revalidates image access")
  }
  assertIncludes(cancel, '"agent:cancel"', "cancel IPC remains registered")
  assertOccurrences(invoke, "invokeRuntimeFactory.create(", 3, "invoke Runtime creation paths")
  assertOccurrences(resume, "resumeRuntimeFactory.create(", 2, "resume Runtime creation paths")
  assertOccurrences(
    interrupt,
    "interruptRuntimeFactory.create(",
    2,
    "interrupt Runtime creation paths"
  )
  assertNotIncludes(agentIpc, "createAgentRuntime(", "desktop IPC uses the controlled factory")
}

function testInvokeReplacementOwnershipOrder(): void {
  assertSourceOrder(
    invoke,
    [
      "withThreadRunMutationLock(threadId",
      "withActiveRunReplacementLock(threadId",
      "invalidateCurrentRunMessagePreparer(threadId)",
      "clearCurrentRunMessageQueue(threadId)",
      "existingController.abort()",
      "await waitForReplacedRunToSettle(threadId)",
      "const nextAbortController = new AbortController()",
      "activeRuns.set(threadId, nextAbortController)",
      "activeRunSettled.set(threadId, nextActiveRunSettledPromise)"
    ],
    "invoke replacement owner handoff"
  )
  assertIncludes(
    invoke,
    "if (initialController && isTrustedCoordinatorNotificationInvoke)",
    "internal coordinator notification does not replace a foreground run"
  )
}

function testFreshTurnGoalAndTranscriptSemantics(): void {
  const ordinaryGoalPreemption = sliceBetween(
    invoke,
    "        } else {\n          const currentGoal = goalManager.get(threadId)",
    "// Abort any existing stream for this thread before starting a new one",
    "ordinary input goal preemption"
  )
  assertSourceOrder(
    ordinaryGoalPreemption,
    [
      'goalManager.pause(threadId, "user message preempted active goal")',
      "LocalSandbox.cancelBackgroundTasks(threadId, { threadRunOwner: runOwner })"
    ],
    "ordinary desktop input pauses an active goal before replacing the run"
  )
  assertSourceOrder(
    invoke,
    [
      "flushPendingStreamTranscriptMessagesForThread(threadId, { throwOnError: true })",
      "const leaseClaim = runExecutionContext.localRunLease",
      ": claimDesktopThreadRunLease(threadId, nextInvokeRunToken)",
      "setCurrentRunMessageQueueOwner(threadId, nextInvokeRunToken)",
      "const nextTurnState = getOrCreateTurnState(",
      "resetTurnStateForNewInvoke(",
      "const nextRunToken = startTurnStateRun(nextTurnState, nextInvokeRunToken)",
      "activeRuns.set(threadId, nextAbortController)",
      "const durableRuntimeTailSetup = await awaitPhysicalStreamRunSetup({",
      "persistVisibleUserTranscriptMessage("
    ],
    "new invoke turn setup"
  )
}

function testPromptSkillHookAndHarnessPreparation(): void {
  const preparation = sliceBetween(
    standardTurn,
    "export async function prepareStandardUserPrompt({",
    "export interface StandardTurnRoutingInput",
    "desktop prompt preparation"
  )
  assertSourceOrder(
    preparation,
    [
      "activateExplicitSkillFromMessage({",
      "isPreparationCurrent && !isPreparationCurrent()",
      '"UserPromptSubmit"',
      "promptSubmitResult?.blocked || promptSubmitResult?.continue === false",
      "updatedInput?.message",
      "onExplicitSkillActivated?.(explicitSkillActivation.skill)"
    ],
    "explicit Skill and UserPromptSubmit lifecycle"
  )
  assertIncludes(
    preparation,
    "applyPromptRewritePreservingGoalMarker",
    "hook rewrites preserve goal markers"
  )
  assertIncludes(
    preparation,
    "explicitSkillActivation.parsed.block",
    "hook rewrites retain the explicit Skill block"
  )
  const sharedFeatureBinding = sliceBetween(
    standardTurn,
    "export async function resolveHarnessFeatureBindingContext(",
    "export async function getHarnessAgentContext(",
    "shared Feature binding preparation"
  )
  assertSourceOrder(
    sharedFeatureBinding,
    ["readHarnessFeatureMetadata(metadata)", "resolveHarnessExecutionStage(binding.projectId, binding.slug)"],
    "shared Feature Harness preparation"
  )
  assertSourceOrder(
    invoke,
    [
      "await resolveHarnessFeatureBindingContext(bindingMetadata)",
      "createStandardTurnTrace({",
      "harnessAgentContext = await getHarnessAgentContext(metadata",
      "const sessionStart = fireSessionStartOnce(",
      "await waitForAbort(sessionStart, abortController.signal)",
      "const preparedPrompt = await prepareUserPromptForCurrentRun"
    ],
    "Feature Harness, trace and prompt preparation"
  )
  assertIncludes(
    invoke,
    "if (!isInternalNotificationTurn)",
    "only real user turns enter UserPromptSubmit preparation"
  )
}

function testRoutingRuntimeCheckpointAndAutoCommit(): void {
  assertSourceOrder(
    invoke,
    [
      "const requiresImages = Boolean(approvedImages.length || resumingBotImages)",
      "const imageRouting = frozenAttachment || request.legacyFrozenImageReplay || requiresImages ?",
      "const autoCommit = await beginAutoCommitTracking(threadId, workspacePath)",
      "const preparedRouting = imageRouting ?? await resolveStandardTurnRouting({",
      "message: routingDecisionMessage || effectiveMessage",
      "historyImages: hasHistoryImages",
      'threadMetadata: runExecutionContext.source === "desktop" ? metadata : undefined',
      "const userHumanMessage = isCoordinatorNotificationTurn",
      "configurable: { thread_id: threadId }",
      "const orderedChain = preparedRouting.orderedModelIds",
      "const invokeRuntimeFactory = prepareStandardThreadRuntimeFactory({",
      "agent = await invokeRuntimeFactory.create(candidateId)",
      "stream = await agent.stream(input, streamConfig)"
    ],
    "desktop Runtime preparation and checkpoint identity"
  )
  const userMessageConstruction = sliceBetween(
    invoke,
    "const userHumanMessage = isCoordinatorNotificationTurn",
    "const humanMessages: BaseMessage[] = [",
    "desktop user message construction"
  )
  assertIncludes(
    userMessageConstruction,
    "id: userMessageId",
    "desktop Runtime preserves the renderer user-message checkpoint identity"
  )
  for (const expected of [
    "currentRunMessageQueueOwnerToken: runToken",
    "abortSignal: abortController.signal",
    "...foregroundToolPolicy(effectiveAgentMode, metadata)",
    "agentMode: effectiveAgentMode",
    "traceContext: runtimeTraceContext",
    "hookTurnId: turnState.turnId",
    "hookScope",
    "skillHookKeys",
    "skillUseTracker",
    "harnessContext: harnessAgentContext",
    "onFileMutation: (filePath, kind) =>",
    "autoCommit.onFileMutation?.(filePath)"
  ]) {
    assertIncludes(invoke, expected, `desktop Runtime option ${expected}`)
  }
  assertIncludes(
    invoke,
    "activeStream = await agent.stream(null, streamConfig)",
    "mid-stream failover resumes from the existing checkpoint"
  )
  assertIncludes(
    runtime,
    "const checkpointer = await getCheckpointer(threadId)",
    "Runtime checkpointer is keyed by its threadId"
  )
}

function testResumeAndInterruptContinueTheSameLogicalTurn(): void {
  for (const [label, handler, runLabel] of [
    ["resume", resume, "nextResumeRunToken"],
    ["interrupt", interrupt, "nextInterruptRunToken"]
  ] as const) {
    assertSourceOrder(
      handler,
      [
        `const ${runLabel} = uuid()`,
        "flushPendingStreamTranscriptMessagesForThread(threadId, { throwOnError: true })",
        `const leaseClaim = claimDesktopThreadRunLease(threadId, ${runLabel})`,
        "invalidateCurrentRunMessagePreparer(threadId)",
        "const nextTurnState = getOrCreateTurnState(threadId)",
        `const nextRunToken = startTurnStateRun(nextTurnState, ${runLabel})`,
        `setCurrentRunMessageQueueOwner(threadId, ${runLabel})`,
        "existingController.abort()",
        "await waitForReplacedRunToSettle(threadId)",
        "activeRuns.set(threadId, nextAbortController)",
        "pruneTurnStateAtInterrupt(turnState",
        `ensureTurnId(turnState, threadId, "${label}")`,
        "reuseSnapshot: turnState.autoCommitSnapshot !== undefined"
      ],
      `${label} ownership and TurnState continuity`
    )
    assertNotIncludes(handler, "resetTurnStateForNewInvoke(", `${label} does not start a new turn`)
    assertIncludes(handler, `...foregroundToolPolicy(${label}AgentMode, metadata)`, `${label} retains structured input`)
    assertIncludes(
      handler,
      "harnessContext: harnessAgentContext",
      `${label} retains Harness context`
    )
  }
  assertIncludes(
    resume,
    "new Command({ resume: resumeValue })",
    "resume continues the HITL checkpoint with the renderer decision"
  )
  assertIncludes(
    interrupt,
    'if (decision.type === "approve")',
    "interrupt retains its legacy approve branch"
  )
  assertIncludes(
    interrupt,
    "intStream = await intAgent.stream(null, interruptStreamConfig)",
    "legacy interrupt approval resumes from the existing checkpoint"
  )
  assertIncludes(
    interrupt,
    '} else if (decision.type === "reject")',
    "interrupt retains its legacy reject branch"
  )
}

function testIdentityFencedCleanupAndCancellation(): void {
  const settlementHelperStart = agentIpc.indexOf("async function settlePhysicalAgentRun({")
  assert(settlementHelperStart >= 0, "shared physical-run settlement helper exists")
  const settlementHelper = agentIpc.slice(settlementHelperStart, settlementHelperStart + 8_000)
  const settlementPhases = settlementHelper.slice(
    settlementHelper.indexOf("await runSettlementPhases({")
  )
  assertSourceOrder(
    settlementPhases,
    [
      "if (activeRuns.get(threadId) === controller) activeRuns.delete(threadId)",
      "if (activeRunSettled.get(threadId) === settledPromise)",
      "activeRunSettled.delete(threadId)",
      "resolveSettlement"
    ],
    "shared identity-fenced cleanup"
  )
  assertIncludes(
    settlementHelper,
    "clearCurrentRunMessageQueue(threadId, runToken)",
    "shared settlement clears only its own queue owner token"
  )

  for (const [label, handler, settledPromise, resolver] of [
    ["invoke", invoke, "activeRunSettledPromise", "resolveActiveRunSettled"],
    ["resume", resume, "resumeRunSettledPromise", "resolveResumeRunSettled"],
    ["interrupt", interrupt, "interruptRunSettledPromise", "resolveInterruptRunSettled"]
  ] as const) {
    assertSourceOrder(
      handler,
      [
        "await settlePhysicalAgentRun({",
        `settledPromise: ${settledPromise}`,
        `resolveSettlement: ${resolver}`
      ],
      `${label} delegates identity-fenced cleanup`
    )
  }
  assertSourceOrder(
    cancel,
    [
      "return withThreadRunMutationLock(threadId",
      "const controller = activeRuns.get(threadId)",
      "const activeRunToken = turnStates.get(threadId)?.runToken",
      'LocalSandbox.cancelBackgroundTasks(threadId, { threadRunOwner: "desktop" })',
      "flushPendingStreamTranscriptMessages(threadId, activeRunToken)",
      "stopDesktopRun(controller)"
    ],
    "desktop cancellation"
  )
  const stop = sliceBetween(agentIpc, "function stopDesktopRun(", "\n}", "desktop run stop")
  assertSourceOrder(
    stop,
    ["userStoppedDesktopSignals.add(controller.signal)", "controller.abort()"],
    "desktop stop records the user cancellation before aborting"
  )
  assertNotIncludes(cancel, "activeRuns.delete(threadId)", "cancel leaves cleanup to run finally")
}

function testApprovalAndStructuredInputRemainDesktopManaged(): void {
  assertIncludes(
    runtime,
    "const APPROVAL_TIMEOUT_MS: number | null = null",
    "desktop approval waits"
  )
  assertIncludes(runtime, "pendingApprovals.set(req.id", "Runtime registers approval ownership")
  assertSourceOrder(
    runtime,
    [
      "const requestApproval = async (",
      "signal = options.abortSignal",
      'rejectPending("abort")',
      "pendingApprovals.set(req.id",
      'approvalDecisionBroker.register(',
      'signal?.addEventListener("abort", onAbort, { once: true })\n      if (signal?.aborted)'
    ],
    "stopping the run rejects its pending approval"
  )
  assertIncludes(
    sandboxIpc,
    'ipcMain.on("sandbox:approvalDecision"',
    "renderer approval decisions remain on sandbox IPC"
  )
  assertIncludes(
    sandboxIpc,
    "approvalDecisionBroker.decide({",
    "renderer approval decisions use the shared broker"
  )
  assertIncludes(
    sandboxIpc,
    'source: { kind: "desktop", webContentsId: event.sender.id }',
    "renderer approval retains its desktop source identity"
  )
  assertIncludes(
    approvalBroker,
    "decision.tool_call_id !== expectedToolCallId",
    "shared approval decisions remain bound to the requested tool call"
  )
  assertIncludes(
    approvalBroker,
    '"approve_permanent"',
    "the desktop broker retains permanent approval decisions"
  )
  assertOccurrences(
    invoke,
    "...foregroundToolPolicy(effectiveAgentMode, metadata)",
    1,
    "the invoke Runtime factory retains request_user_input for every model variant"
  )
}

function testAdvancedDesktopModesStayInsideTheExistingHandler(): void {
  for (const expected of [
    "parseGoalSlashCommand(message, controls)",
    "const metadataAgentMode = parsedThreadMetadata.agentMode",
    'effectiveAgentMode === "coordinator"',
    'metadataAgentMode === "workflow"',
    "coordinatorWorkerManager.restoreWorkersForThread({",
    "workflowRunManager.claimPendingNotificationAsync(",
    "runCompletionHooksWithRevision({"
  ]) {
    assertIncludes(invoke, expected, `advanced desktop behavior ${expected}`)
  }
}

/**
 * The turn-completion gate (src/main/agent/turn-completion-integrity.ts) is a
 * middleware, so it is active on EVERY entry point that passes a run token —
 * invoke, resume and interrupt all build their Runtime through
 * prepareStandardThreadRuntimeFactory with currentRunMessageQueueOwnerToken.
 *
 * That means all three can end a turn holding an unresolved defect, and all
 * three create per-run gate state. An entry point that skips the report keeps
 * emitting task-complete for an empty/truncated reply; one that skips the
 * cleanup leaks its entry in a process-lifetime Map. Freeze both here: this was
 * missed on the first pass and is invisible to the unit tests, which only
 * exercise the middleware.
 */
function testTurnCompletionGateCoversEveryEntryPoint(): void {
  for (const [label, handler] of [
    ["invoke", invoke],
    ["resume", resume],
    ["interrupt", interrupt]
  ] as const) {
    assertIncludes(
      handler,
      "currentRunMessageQueueOwnerToken: runToken",
      `${label} runs under a physical run token (the gate keys off it)`
    )
    assertIncludes(
      handler,
      "readTurnCompletionFailure(threadId, runToken)",
      `${label} consults the completion gate before settling`
    )
    assertIncludes(
      handler,
      "clearTurnCompletionGateState(threadId, runToken)",
      `${label} releases gate state on every exit`
    )
    assertIncludes(
      handler,
      "onTurnCompletionRecovery",
      `${label} surfaces gate retries to the user`
    )
  }
  // 门禁判定必须早于终态与 task-complete，否则判定结果影响不到收尾。
  for (const [label, handler] of [
    ["resume", resume],
    ["interrupt", interrupt]
  ] as const) {
    assertSourceOrder(
      handler,
      [
        "readTurnCompletionFailure(threadId, runToken)",
        "if (!completionFailure) {",
        "await finalizeAutoCommit({",
        "await markLatestForkBoundaryBestEffort({",
        "scheduleDesktopTurnCompletion(threadId, runToken, desktopCompletionCursor)",
        'createAutoModeTerminal("success", "normal")',
        'kind: "task-complete"'
      ],
      `${label} gates the success settlement`
    )
    const successEffects = sliceBetween(
      handler,
      "if (!completionFailure) {",
      "\n            }",
      `${label} success-only side effects`
    )
    for (const effect of [
      "await finalizeAutoCommit({",
      "await markLatestForkBoundaryBestEffort({",
      "scheduleDesktopTurnCompletion(threadId, runToken, desktopCompletionCursor)"
    ]) {
      assertIncludes(successEffects, effect, `${label} skips ${effect} on completion failure`)
    }
  }
}

function testBotPromptReceiptAppliesOnlyAfterAcceptedSubmission(): void {
  assertIncludes(invoke, 'const onBotUserPromptPrepared = runExecutionContext.source === "bot"\n        ? runExecutionContext.onUserPromptPrepared : undefined', "only the trusted Bot source can supply post-submit projections")
  assertSourceOrder(invoke, [
    'rawMessage: onBotUserPromptPrepared ? "" : rootUserPrompt',
    'let memoryUserPrompt = runExecutionContext.source === "bot" ? undefined : rootUserPrompt',
    "if (!preparedPrompt.accepted) {",
    "effectiveMessage = preparedPrompt.content",
    "if (onBotUserPromptPrepared) {",
    'const approvedRequest = runGoalId ? "" : preparedPrompt.submissionContent',
    "const approved = onBotUserPromptPrepared(",
    "tracer.setPreparedUserMessage(approvedRequest)",
    "memoryUserPrompt = runGoalId ? undefined : approved?.memoryUserText || undefined",
    "memoryUserPrompt !== undefined &&",
    "`User: ${memoryUserPrompt}\\n\\nAssistant: ${postRunAssistantText}`"
  ], "ordinary workbench keeps its root prompt and Bot tracing and memory consume only trusted submit receipts")
  assertSourceOrder(invoke, [
    "let botPreparedSystemPrompt: string | undefined",
    "if (!preparedPrompt.accepted) {",
    "effectiveMessage = preparedPrompt.content",
    "botPreparedSystemPrompt = approved?.extraSystemPrompt",
    "extraSystemPrompt: !botTurnContext && botPreparedSystemPrompt",
    "? [runExecutionContext.extraSystemPrompt, botPreparedSystemPrompt].filter(Boolean)",
    ": runExecutionContext.extraSystemPrompt"
  ], "the original system prompt passes through when no accepted Bot receipt adds context")
  assertSourceOrder(invoke, [
    "const submission = beginChatImageSubmission(request)",
    "if (imageAdmission?.recovered) {",
    "effectiveMessage = imageAdmission.recovered.preparedText!",
    "} else if (!isInternalNotificationTurn) {",
    "imageAdmission?.beginHook()",
    "const preparedPrompt = await prepareUserPromptForCurrentRun",
    "imageAdmission?.accept(effectiveMessage, approvedImages)",
    "imageAdmission?.start()",
    "stream = await agent.stream(input, streamConfig)"
  ], "recovered image requests reuse their approved body and fence the first graph invocation")
}

const tests = [
  testForegroundHandlerInventory,
  testTurnCompletionGateCoversEveryEntryPoint,
  testInvokeReplacementOwnershipOrder,
  testFreshTurnGoalAndTranscriptSemantics,
  testPromptSkillHookAndHarnessPreparation,
  testBotPromptReceiptAppliesOnlyAfterAcceptedSubmission,
  testRoutingRuntimeCheckpointAndAutoCommit,
  testResumeAndInterruptContinueTheSameLogicalTurn,
  testIdentityFencedCleanupAndCancellation,
  testApprovalAndStructuredInputRemainDesktopManaged,
  testAdvancedDesktopModesStayInsideTheExistingHandler
]

for (const test of tests) {
  test()
  console.log(`PASS ${test.name}`)
}

console.log(`desktop-agent-invoke-characterization.spec.ts: ${tests.length} passed`)
