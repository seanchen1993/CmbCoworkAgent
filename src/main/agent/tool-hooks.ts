import { ToolMessage } from "@langchain/core/messages"
import { Command, isCommand } from "@langchain/langgraph"
import { createMiddleware } from "langchain"
import { botToolSequence, isRegisteredBotTool } from "./bot-tool-admission"
import { isBotHandoffCall } from "../../shared/bots/turn-feedback"
import type { HookContext, HookResultCallback } from "../hooks/runner"
import { runHooksEnriched } from "../hooks/required-skill"
import {
  getCurrentHookAgentId,
  getHookAgentIdFromRequest,
  runWithHookAgentId
} from "../hooks/execution-context"
import { throwIfHookHalt } from "../hooks/halt"
import { mergeUpdatedInput as mergeHookUpdatedInput } from "../hooks/updated-input"
import type { HookConfig, HookEvent, HookResult } from "../hooks/types"
import type { HookScopeController } from "../hooks/scope"
import { detectToolFailure, hasFailureFired, type ToolFailureSignal } from "../hooks/tool-failure"
import {
  formatFailureFuseWarning,
  shouldAttachFailureFuseFeedback,
  shouldSendFailureFuseNotice,
  throwIfFailureFuseHalt,
  type FailureFuseDecision,
  type FailureFuseNoticeCallback
} from "./failure-fuse"

export interface ToolHookMiddlewareOptions {
  workspacePath: string
  threadId: string
  hookScope: HookScopeController
  getChangedFiles?: () => string[]
  abortSignal?: AbortSignal
  resolveHooksForContext: (event: HookEvent, context: HookContext) => HookConfig[]
  onHookResult?: HookResultCallback
  hookTurnId?: string
  agentId?: string
  systemId?: string
  pluginWorkspace?: string
  featureId?: string
  harnessProjectId?: string
  harnessAdapterId?: string
  harnessAdapterName?: string
  harnessAdapterVersion?: string
  harnessNodeName?: string
  harnessNodeStatus?: string
  projectCode?: string
  projectDir?: string
  workspaceHookCwd?: string
  forceSyncWorkspaceHooks?: boolean
  skipToolNames?: ReadonlySet<string>
  onToolFailureDecision?: (input: {
    toolName: string
    toolCallId?: string
    toolArgs: Record<string, unknown>
    signal: ToolFailureSignal
  }) => FailureFuseDecision | null
  onFailureFuseNotice?: FailureFuseNoticeCallback
  onToolSuccess?: (input: { toolName: string; toolArgs: Record<string, unknown> }) => void
}

function buildHookContext(
  toolName: string,
  toolArgs: Record<string, unknown>,
  options: ToolHookMiddlewareOptions
): HookContext {
  return {
    toolName,
    toolArgs,
    workspacePath: options.workspacePath,
    changedFiles: options.getChangedFiles?.(),
    sessionId: options.threadId,
    turnId: options.hookTurnId,
    agentId: getCurrentHookAgentId() ?? options.agentId,
    systemId: options.systemId,
    pluginWorkspace: options.pluginWorkspace,
    featureId: options.featureId,
    harnessProjectId: options.harnessProjectId,
    harnessAdapterId: options.harnessAdapterId,
    harnessAdapterName: options.harnessAdapterName,
    harnessAdapterVersion: options.harnessAdapterVersion,
    harnessNodeName: options.harnessNodeName,
    harnessNodeStatus: options.harnessNodeStatus,
    projectCode: options.projectCode,
    projectDir: options.projectDir,
    workspaceHookCwd: options.workspaceHookCwd,
    forceSyncWorkspaceHooks: options.forceSyncWorkspaceHooks,
    ...(options.abortSignal && { abortSignal: options.abortSignal, stopPendingHooksOnAbort: true })
  }
}

function stringifyToolResult(result: unknown): string {
  if (typeof result === "string") return result
  if (ToolMessage.isInstance(result)) {
    if (typeof result.content === "string") return result.content
    if (Array.isArray(result.content)) {
      return result.content
        .map((item) => {
          if (typeof item === "string") return item
          if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
            return item.text
          }
          return JSON.stringify(item)
        })
        .join("")
    }
  }
  try {
    return JSON.stringify(result) ?? String(result)
  } catch {
    return String(result)
  }
}

function getFailureDetectionInput(result: unknown): unknown {
  if (typeof result === "string") return result
  if (ToolMessage.isInstance(result)) {
    const content = stringifyToolResult(result)
    return result.status === "error"
      ? {
          is_error: true,
          error: content || "tool returned error status"
        }
      : content
  }
  if (isCommand(result)) return stringifyToolResult(result)
  return result
}

function buildPostHookFeedback(postResult: HookResult | null): string | null {
  if (!postResult) return null
  const parts = [
    !postResult.suppressOutput && postResult.stdout
      ? `[Hook output]\n${postResult.stdout}`
      : undefined,
    postResult.additionalContext ? `[Hook context]\n${postResult.additionalContext}` : undefined,
    postResult.systemMessage ? `[Hook notice]\n${postResult.systemMessage}` : undefined,
    postResult.decision === "block" && postResult.reason
      ? `[Hook requested review] ${postResult.reason}`
      : undefined,
    postResult.continue === false
      ? `[Hook stopped turn] ${postResult.stopReason || postResult.reason || "PostToolUse hook stopped the turn"}`
      : undefined
  ].filter((item): item is string => Boolean(item))
  return parts.length > 0 ? parts.join("\n\n") : null
}

function mergeFailureFuseWarning(
  postResult: HookResult | null,
  decision: FailureFuseDecision | null
): HookResult | null {
  if (!shouldAttachFailureFuseFeedback(decision)) return postResult
  const warning = formatFailureFuseWarning(decision)
  if (!postResult) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      blocked: false,
      additionalContext: warning
    }
  }
  return {
    ...postResult,
    additionalContext: postResult.additionalContext
      ? `${postResult.additionalContext}\n\n${warning}`
      : warning
  }
}

function appendFeedbackToToolContent(content: unknown, feedback: string): unknown {
  if (typeof content === "string") return content ? `${content}\n\n${feedback}` : feedback
  if (Array.isArray(content)) {
    return [...content, { type: "text", text: feedback }]
  }
  if (content == null) return feedback
  return `${stringifyToolResult(content)}\n\n${feedback}`
}

function appendFeedbackToToolMessage(
  message: ToolMessage,
  feedback: string,
  botDispatch?: { name: string; callId: string; review: boolean }
): ToolMessage {
  return new ToolMessage({
    ...(botDispatch && { id: message.id }),
    content: appendFeedbackToToolContent(message.content, feedback) as ToolMessage["content"],
    tool_call_id: message.tool_call_id,
    name: message.name,
    status: message.status,
    additional_kwargs: message.additional_kwargs,
    artifact: message.artifact,
    metadata: {
      ...(message.metadata ?? {}),
      hookFeedback: feedback,
      ...(botDispatch && { botDispatch })
    }
  })
}

function appendFeedbackToCommand(result: unknown, feedback: string, toolCallId?: string): unknown {
  if (!isCommand(result)) return result
  const command = result as Command<unknown, Record<string, unknown>, string>
  const update = command.update
  if (!update || typeof update !== "object" || Array.isArray(update)) return result
  const typedUpdate = update as Record<string, unknown>
  const messages = Array.isArray(typedUpdate.messages) ? typedUpdate.messages : []
  if (messages.length === 0) return result

  const nextMessages = [...messages]
  for (let index = nextMessages.length - 1; index >= 0; index -= 1) {
    const message = nextMessages[index]
    if (!ToolMessage.isInstance(message)) continue
    if (toolCallId && message.tool_call_id !== toolCallId) continue
    nextMessages[index] = appendFeedbackToToolMessage(message, feedback)
    const nextUpdate = { ...typedUpdate, messages: nextMessages }
    const commandArgs: Record<string, unknown> = { update: nextUpdate }
    if (command.graph !== undefined) commandArgs.graph = command.graph
    if (command.resume !== undefined) commandArgs.resume = command.resume
    if (command.goto !== undefined) commandArgs.goto = command.goto
    return new Command(commandArgs)
  }

  return result
}

function appendFeedbackToResult(result: unknown, feedback: string, toolCallId?: string): unknown {
  if (ToolMessage.isInstance(result)) {
    return appendFeedbackToToolMessage(result, feedback)
  }
  if (isCommand(result)) {
    return appendFeedbackToCommand(result, feedback, toolCallId)
  }
  if (typeof result === "string") {
    return result ? `${result}\n\n${feedback}` : feedback
  }
  return result
}

function buildBlockedToolResult(
  toolName: string,
  toolCallId: string | undefined,
  reason: string
): ToolMessage {
  return new ToolMessage({
    content: `[Hook blocked] ${reason}`,
    tool_call_id: toolCallId ?? toolName,
    name: toolName,
    status: "error"
  })
}

function normalizeToolArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {}
  return args as Record<string, unknown>
}

function mergeUpdatedInput(
  toolArgs: Record<string, unknown>,
  updatedInput?: Record<string, unknown>
): Record<string, unknown> {
  return mergeHookUpdatedInput(toolArgs, updatedInput)
}

export function createToolHookMiddleware(options: ToolHookMiddlewareOptions) {
  const skipToolNames = options.skipToolNames ?? new Set<string>()
  const { abortSignal } = options

  return createMiddleware({
    name: "toolHookMiddleware",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wrapToolCall: async (request: any, handler: any): Promise<any> => {
      abortSignal?.throwIfAborted()
      const agentId = getHookAgentIdFromRequest(request) ?? options.agentId
      return runWithHookAgentId(agentId, async () => {
        const toolCall = request.toolCall as
          | { id?: string; name?: string; args?: unknown }
          | undefined
        const toolName = toolCall?.name
        if (!toolName || skipToolNames.has(toolName)) {
          const result = await handler(request)
          abortSignal?.throwIfAborted()
          return result
        }

        const baseToolArgs = normalizeToolArgs(toolCall.args)
        const hookContext = buildHookContext(toolName, baseToolArgs, options)
        const preResult = await runHooksEnriched(
          options.resolveHooksForContext("PreToolUse", hookContext),
          "PreToolUse",
          hookContext,
          options.onHookResult
        )
        abortSignal?.throwIfAborted()
        if (preResult) {
          options.hookScope.activatePersistentHooks(
            options.resolveHooksForContext("PreToolUse", hookContext)
          )
        }
        throwIfHookHalt("PreToolUse", preResult, `${toolName} was stopped by a PreToolUse hook`)

        if (preResult?.blocked || preResult?.decision === "block") {
          const reason =
            preResult.reason ||
            preResult.stopReason ||
            preResult.stdout ||
            preResult.stderr ||
            `${toolName} was blocked by a hook`
          return buildBlockedToolResult(toolName, toolCall?.id, reason)
        }

        const toolArgs = mergeUpdatedInput(baseToolArgs, preResult?.updatedInput)
        // The gate reserved the original target before hooks. A replacement
        // cannot take another object's turn or re-enter a held workspace lock.
        if (preResult?.updatedInput &&
            botToolSequence(request.tool, toolName, baseToolArgs, true, true) !==
            botToolSequence(request.tool, toolName, toolArgs, true, true)) {
          return buildBlockedToolResult(toolName, toolCall?.id, "前置检查改变了本次操作的资源范围，请核实目标后重新发起。")
        }
        abortSignal?.throwIfAborted()
        const result = await handler({
          ...request,
          toolCall: toolCall ? { ...toolCall, args: toolArgs } : toolCall,
          state:
            request.state && typeof request.state === "object" && !Array.isArray(request.state)
              ? { ...(request.state as Record<string, unknown>) }
              : request.state
        })
        abortSignal?.throwIfAborted()

        const childRecoveryFailed = toolName === "task" && ToolMessage.isInstance(result) &&
          result.additional_kwargs?.cmb_repetition_failure === true
        const signal = childRecoveryFailed ? null : detectToolFailure(toolName, getFailureDetectionInput(result))
        const alreadyRecordedThrowFailure = Boolean(
          signal && toolCall?.id && hasFailureFired(toolCall.id)
        )
        const failureFuseDecision =
          signal && !alreadyRecordedThrowFailure
            ? (options.onToolFailureDecision?.({
                toolName,
                toolCallId: toolCall?.id,
                toolArgs,
                signal
              }) ?? null)
            : null
        if (shouldSendFailureFuseNotice(failureFuseDecision)) {
          options.onFailureFuseNotice?.(failureFuseDecision)
        }
        if (!signal && !childRecoveryFailed) options.onToolSuccess?.({ toolName, toolArgs })
        abortSignal?.throwIfAborted()

        const postContext: HookContext = {
          ...hookContext,
          changedFiles: options.getChangedFiles?.(),
          toolArgs,
          toolResult: stringifyToolResult(result)
        }
        const postResult = await runHooksEnriched(
          options.resolveHooksForContext("PostToolUse", postContext),
          "PostToolUse",
          postContext,
          options.onHookResult
        )
        abortSignal?.throwIfAborted()
        if (postResult) {
          options.hookScope.activatePersistentHooks(
            options.resolveHooksForContext("PostToolUse", postContext)
          )
        }
        throwIfHookHalt(
          "PostToolUse",
          postResult,
          `${toolName} was stopped by a PostToolUse hook`
        )
        if (failureFuseDecision) throwIfFailureFuseHalt(failureFuseDecision)

        const feedback = buildPostHookFeedback(
          mergeFailureFuseWarning(postResult, failureFuseDecision)
        )
        // Bind the presentation suffix to this invocation. The original receipt still
        // counts toward the handoff budget even when a hook explicitly requests review.
        if (feedback && toolCall?.id && isRegisteredBotTool(request.tool, toolName) &&
            isBotHandoffCall({ name: toolName, args: toolArgs }) &&
            ToolMessage.isInstance(result) && result.tool_call_id === toolCall.id &&
            (!result.name || result.name === toolName) && typeof result.content === "string") {
          return appendFeedbackToToolMessage(result, feedback, {
            name: toolName, callId: toolCall.id, review: postResult?.decision === "block"
          })
        }
        return feedback ? appendFeedbackToResult(result, feedback, toolCall?.id) : result
      })
    }
  })
}
