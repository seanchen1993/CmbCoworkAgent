import { v4 as uuid } from "uuid"
import { getThreadCore, upsertThreadMessages } from "../db"
import {
  startAgentRun,
  type AgentRunDelivery,
  type AgentRunExecutionContext
} from "../agent/agent-run-service"
import { emitAppAttention } from "../app-attention-events"
import { listAllSkills, listPluginSkills } from "../ipc/skills"
import { normalizeSkillId } from "../skills/ids"
import { createThreadService } from "../services/thread-service"
import { materializeHarnessFeatureThreadGrant } from "../services/im/feature-thread-grant"
import type { ImGrantRouteIdentity } from "../services/im/remote-grant-store"
import { generateProjectThreadTitle } from "../services/project-thread-title"
import { getDisabledSkills } from "../storage"
import type { AgentInvokeParams, SkillMetadata, Thread } from "../types"
import { getHarnessProjectAdapterSnapshot } from "./service"
import { getManagedRunModelOption, type ManagedRunModelSelection } from "../../shared/managed-run-model"
import { resolveAgentStreamRequestChannel } from "../../shared/agent-stream-channel"
import { formatSkillUseBlock } from "../../shared/skill-use-block"
import {
  isSkillOwnedByBoundPlugin,
  isSkillVisibleForProjectMode,
  type ProjectModeSkillScope
} from "../../shared/skill-visibility"
import {
  AUTO_MODE_MANAGED_STREAM_STARTED_CHANNEL,
  HARNESS_SOURCE,
  type ManagedAutoSendStreamStartEvent,
  type ManagedRunSessionAction
} from "../../shared/harness-board-types"

interface PreparedHarnessMessage {
  modelMessage: string
  displayMessage: string
  userMessageId: string
  skillName?: string
  skillDescription?: string
}

interface PreparedManagedAgentRun {
  request: AgentInvokeParams & { streamRequestId: string }
  message: PreparedHarnessMessage
  delivery: AgentRunDelivery
}

export class ManagedActionValidationError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string
  ) {
    super(message)
    this.name = "ManagedActionValidationError"
  }
}

export interface CreateManagedHarnessSessionInput {
  botOperationId?: string
  projectId: string
  featureId: string
  runId: string
  nodeId: string
  nextAction: ManagedRunSessionAction
  workspacePath: string
  modelSelection?: ManagedRunModelSelection
  delivery: AgentRunDelivery
  imRoute?: ImGrantRouteIdentity
}

function parseThreadMetadata(threadId: string): Record<string, unknown> {
  const thread = getThreadCore(threadId)
  if (!thread) throw new Error(`未找到会话：${threadId}`)
  if (!thread.metadata) return {}
  try {
    const parsed = JSON.parse(thread.metadata) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    throw new Error(`会话 metadata 无法解析：${threadId}`)
  }
}

function isPluginSkill(skill: SkillMetadata): boolean {
  return Boolean(skill.pluginId?.trim() || skill.pluginName?.trim())
}

function isLocalSkillDisabled(
  skill: SkillMetadata,
  disabledSkillIds: ReadonlySet<string>
): boolean {
  if (isPluginSkill(skill)) return false
  const id = normalizeSkillId(skill.id || skill.relativePath || skill.name)
  const name = normalizeSkillId(skill.name)
  for (const disabledId of disabledSkillIds) {
    if (id && (id === disabledId || id.startsWith(`${disabledId}/`))) return true
  }
  return Boolean(name && disabledSkillIds.has(name))
}

async function resolveHarnessSkill(
  projectId: string,
  slashSkill: string
): Promise<SkillMetadata | null> {
  const normalizedSlashSkill = normalizeSkillId(slashSkill)
  if (!normalizedSlashSkill) return null

  const [localSkills, pluginSkills] = await Promise.all([listAllSkills(), listPluginSkills()])
  const disabledSkillIds = new Set(getDisabledSkills().map(normalizeSkillId))
  const preferredPlugin = await getHarnessProjectAdapterSnapshot(projectId)
  const visibilityScope: ProjectModeSkillScope = {
    projectMode: true,
    boundPluginId: preferredPlugin?.id,
    boundPluginName: preferredPlugin?.name
  }
  const matches = [...localSkills, ...pluginSkills].filter((skill) => {
    if (normalizeSkillId(skill.name) !== normalizedSlashSkill) return false
    if (isLocalSkillDisabled(skill, disabledSkillIds)) return false
    return isSkillVisibleForProjectMode(skill, visibilityScope)
  })
  return (
    matches.find((skill) => isSkillOwnedByBoundPlugin(skill, visibilityScope)) ?? matches[0] ?? null
  )
}

async function prepareHarnessMessage(
  projectId: string,
  nextAction: ManagedRunSessionAction
): Promise<PreparedHarnessMessage> {
  const userMessage = nextAction.userMessage.trim()
  const slashSkill = nextAction.slashSkill.trim()
  if (!slashSkill) {
    throw new ManagedActionValidationError(
      "next_action_missing_slash_skill",
      "当前节点的 nextAction 缺少 slashSkill"
    )
  }
  if (!userMessage) {
    throw new ManagedActionValidationError(
      "next_action_missing_user_message",
      "当前节点的 nextAction 缺少 userMessage"
    )
  }
  let skillBlock = ""
  const skill = await resolveHarnessSkill(projectId, slashSkill)
  if (!skill) {
    throw new ManagedActionValidationError(
      "next_action_skill_unavailable",
      `未找到当前 Harness 插件或本地可用的 Skill：${slashSkill}`
    )
  }
  skillBlock = formatSkillUseBlock({
    name: skill.name,
    path: skill.path,
    description: skill.description,
    metadata: skill.metadata,
    allowedTools: skill.allowedTools
  })
  const modelMessage = [userMessage, skillBlock].filter(Boolean).join("\n\n")
  return {
    modelMessage,
    displayMessage: modelMessage,
    userMessageId: uuid(),
    skillName: skill.name,
    skillDescription: skill.description
  }
}

function requireAvailableDelivery(preferred: AgentRunDelivery): AgentRunDelivery {
  if (preferred.isAvailable()) return preferred
  throw new Error("没有可用的应用主窗口，无法启动托管 Agent")
}

function buildManagedAgentRunRequest(
  threadId: string,
  message: PreparedHarnessMessage
): AgentInvokeParams {
  const metadata = parseThreadMetadata(threadId)
  const modelId = typeof metadata.model === "string" ? metadata.model.trim() : ""
  const agentMode =
    metadata.agentMode === "normal" ||
    metadata.agentMode === "coordinator" ||
    metadata.agentMode === "workflow"
      ? metadata.agentMode
      : undefined
  return {
    threadId,
    streamRequestId: `managed-${uuid()}`,
    message: message.modelMessage,
    userMessageId: message.userMessageId,
    managedExecution: true,
    ...(modelId ? { modelId } : {}),
    ...(agentMode ? { agentMode } : {})
  }
}

export function prepareManagedAgentRun(
  threadId: string,
  prepared: PreparedHarnessMessage,
  delivery: AgentRunDelivery
): PreparedManagedAgentRun {
  const request = buildManagedAgentRunRequest(threadId, prepared)
  const resolvedDelivery = requireAvailableDelivery(delivery)
  if (!request.streamRequestId) {
    throw new Error(`托管 Agent 缺少流请求标识：${threadId}`)
  }
  return {
    request: { ...request, streamRequestId: request.streamRequestId },
    message: prepared,
    delivery: resolvedDelivery
  }
}

/** The caller must finish preparation before entering this side-effecting submission step. */
export async function startPreparedManagedAgentRun(
  input: PreparedManagedAgentRun,
  context?: AgentRunExecutionContext,
  botOperationId?: string
): Promise<void> {
  const { request, message: prepared, delivery: resolvedDelivery } = input
  const threadId = request.threadId
  const streamRequestId = request.streamRequestId
  const requestChannel = resolveAgentStreamRequestChannel(`agent:stream:${threadId}`, streamRequestId)
  let streamStarted = false
  let cancelled = false
  const execution: AgentRunExecutionContext = {
    source: "desktop",
    ...context,
    onRunCancelled: () => {
      cancelled = true
      context?.onRunCancelled?.()
    }
  }
  const startStream = () => {
    const persistedCount = upsertThreadMessages(threadId, [
      {
        id: prepared.userMessageId,
        role: "user",
        content: prepared.displayMessage,
        created_at: new Date()
      }
    ])
    if (persistedCount !== 1) throw new Error(`无法保存托管用户消息：${threadId}`)
    const streamStartEvent: ManagedAutoSendStreamStartEvent = {
      runId: streamRequestId,
      threadId,
      streamRequestId,
      ...(request.agentMode ? { agentMode: request.agentMode } : {})
    }
    resolvedDelivery.send(AUTO_MODE_MANAGED_STREAM_STARTED_CHANNEL, streamStartEvent)
    streamStarted = true
  }

  let handle: Awaited<ReturnType<typeof startAgentRun>>
  try {
    const features = botOperationId ? await import("../bots/feature-service") : undefined
    if (features && botOperationId &&
      (request.managedExecution === false || !features.useNativeManagedFeatureExecution(botOperationId))) {
      handle = await features.startFeatureTurn(botOperationId, request, resolvedDelivery, execution, startStream)
    } else {
      startStream()
      handle = await startAgentRun(request, resolvedDelivery, execution)
    }
  } catch (error) {
    if (!streamStarted) throw error
    resolvedDelivery.send(requestChannel, {
      type: "error",
      error: error instanceof Error ? error.message : String(error)
    })
    throw error
  }
  // A main-process stop does not abort the renderer's observer. Close only this
  // request after cleanup, even if the same thread already has a new run.
  void handle.completion.then(() => {
    if (cancelled && streamStarted) resolvedDelivery.send(requestChannel, { type: "done" })
  }).catch((error) => {
    if (streamStarted) resolvedDelivery.send(requestChannel, {
      type: "error", error: error instanceof Error ? error.message : String(error)
    })
    console.error(`[AutoMode] Managed Agent run failed for thread ${handle.threadId}:`, error)
    emitAppAttention({
      kind: "task-error",
      threadId: handle.threadId,
      key: `managed-mode-run:${prepared.userMessageId}`
    })
  })
}

export function prepareManagedBizRetryRun(
  threadId: string,
  delivery: AgentRunDelivery,
  message = "继续当前任务"
): PreparedManagedAgentRun {
  const normalizedMessage = message.trim() || "继续当前任务"
  return prepareManagedAgentRun(
    threadId,
    {
      modelMessage: normalizedMessage,
      displayMessage: normalizedMessage,
      userMessageId: uuid()
    },
    delivery
  )
}

export async function createAndStartManagedHarnessSession(
  input: CreateManagedHarnessSessionInput
): Promise<{ threadId: string; thread: Thread }> {
  const prepared = await prepareManagedHarnessSession(input)
  const thread = await createManagedHarnessSession(
    input,
    prepared.skillName,
    prepared.skillDescription
  )
  await startManagedHarnessSession(input, thread.threadId, prepared)
  return thread
}

export async function prepareManagedHarnessSession(
  input: CreateManagedHarnessSessionInput
): Promise<PreparedHarnessMessage> {
  const prepared = await prepareHarnessMessage(input.projectId, input.nextAction)
  // Fail before creating a thread; startup checks availability again after async grant creation.
  requireAvailableDelivery(input.delivery)
  return prepared
}

export async function prepareManagedHarnessSessionGrant(
  input: CreateManagedHarnessSessionInput,
  threadId: string
): Promise<void> {
  if (input.botOperationId) {
    const { bindManagedFeatureSession, useNativeManagedFeatureExecution } = await import("../bots/feature-service")
    if (!useNativeManagedFeatureExecution(input.botOperationId)) {
      bindManagedFeatureSession(input, threadId, input.botOperationId)
      return
    }
  }
  const grant = await materializeHarnessFeatureThreadGrant({
    projectId: input.projectId,
    featureId: input.featureId,
    threadId,
    route: input.imRoute
  })
  if (grant.required && !grant.granted) {
    throw new Error(grant.error || `无法为 ManagedRun 会话 ${threadId} 创建招乎授权`)
  }
}

export async function startManagedHarnessSession(
  input: CreateManagedHarnessSessionInput,
  threadId: string,
  prepared: PreparedHarnessMessage
): Promise<void> {
  await prepareManagedHarnessSessionGrant(input, threadId)
  try {
    await startPreparedManagedAgentRun(
      prepareManagedAgentRun(threadId, prepared, input.delivery),
      undefined,
      input.botOperationId
    )
  } catch (error) {
    throw new Error(
      `无法启动 ManagedRun 会话 ${threadId}：${error instanceof Error ? error.message : String(error)}`
    )
  }
}

export async function createManagedHarnessSession(
  input: CreateManagedHarnessSessionInput,
  skillName?: string,
  skillDescription?: string
): Promise<{ threadId: string; thread: Thread }> {
  const model = getManagedRunModelOption(input.modelSelection).ref
  const titleSource = input.nextAction.userMessage?.trim() ?? ""
  const title = titleSource
    ? await generateProjectThreadTitle(
        titleSource,
        skillName,
        { projectId: input.projectId, slug: input.featureId },
        skillDescription
      )
    : undefined
  const thread = await createThreadService(
    {
      workspacePath: input.workspacePath,
      ...(model ? { model } : {}),
      ...(title ? { title } : {}),
      harnessFeature: {
        projectId: input.projectId,
        slug: input.featureId,
        source: HARNESS_SOURCE,
        runId: input.runId,
        nodeId: input.nodeId
      }
    },
    { managedWorkspace: true }
  )
  return { threadId: thread.thread_id, thread }
}
