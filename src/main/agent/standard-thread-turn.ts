import { templateSkills, templateSkillFilter } from "../bots/template-scope"
import { botContextBudgetForRun } from "../bots/context-budget"
import type { TraceConversation } from "./trace/types"
import { getProjectThreadSearchRoute } from "../../shared/thread-search-scope"
import { getDefaultModelConfig, getModelConfigByRef, toModelRef } from "../models/registry"
import { declaredImageCapability, isModelAvailable, MAODOU_PRO_MODEL_REF } from "../../shared/model-catalog"
import type { AttachmentDeliveryScope } from "../../shared/attachment-delivery"
import { eligibleChatImageModels } from "../models/image-candidates"
import { isDesktopChatImageScope } from "./chat-image-middleware"
import { resolve } from "node:path"
import { isBtwThreadId } from "../../shared/btw-chat"
import { SelectedModelUnavailableError } from "../models/selection-error"
import { IdleModelServiceHoursError } from "../../shared/idle-model-service-window"
import type {
  HarnessAgentmdLoadStatusItem,
  HarnessDeployUnitMapping,
  HarnessProjectModeSubagentConfig,
  HarnessRequestUserInputConfig
} from "../../shared/harness-board-types"
import {
  buildHarnessFeatureAgentContext,
  getHarnessProjectAdapterSnapshot,
  readHarnessFeatureMetadata,
  resolveHarnessFeaturePluginIdentity
} from "../harness-board/service"
import {
  getDisabledSkillDirs,
  getEnabledPluginSkillSourceMetadata,
  getEnabledSkillsSources,
  getGlobalRoutingMode
} from "../storage"
import {
  isSkillVisibleForProjectMode,
  type ProjectModeSkillScope
} from "../../shared/skill-visibility"
import { runHooksEnriched } from "../hooks/required-skill"
import type { HookContext, HookResultCallback } from "../hooks/runner"
import {
  normalizePathKey,
  resolveEnabledHooksForRun,
  type HookScopeController,
  type ScopeSkipCallback
} from "../hooks/scope"
import type { HookConfig, HookEvent, HookResult } from "../hooks/types"
import {
  applyPromptRewritePreservingGoalMarker,
  buildInternalGoalPromptFromHookResult
} from "./goals/internal-prompt"
import { buildOrderedChain, getMaodouQuotaStatus, isRetryableApiError, type FailoverAttempt } from "./failover"
import { getManagedRunModelOverride } from "../harness-board/managed-run-model"
import { activateSkillLifecycle, formatSkillHookContext } from "./skill-lifecycle/activation"
import { parseSkillUseBlock, type ParsedSkillUseBlock } from "./skill-lifecycle/marker"
import { SkillLifecycleRegistry, type SkillLifecycleMatch } from "./skill-lifecycle/registry"
import { requestedBotSkill } from "../bots/named-skill"
import type { SkillUseTracker } from "./skill-lifecycle/tracker"
import { resolveImageRoutingContinuity, resolveModel, type RoutingContext, type RoutingResult } from "../routing"
import { getAgentModeFromMetadata, type AgentMode } from "./coordinator-mode"
import { TraceCollector, type TraceCollectorOptions } from "./trace/collector"
import { intersectSkillNames } from "../../shared/skill-selection"
import { createAgentRuntime, type CreateAgentRuntimeOptions, type DeepAgent, type FetchErrorInfo } from "./runtime"
import { assertLocalThreadRunLease, type LocalThreadRunOwner } from "./thread-run-lease"
import { resolveHarnessExecutionStage } from "../services/harness-stage-attribution"
import { isKnowledgeDepositionBlocked } from "../services/knowledge-base-manager"
import {
  formatSkillUseBlock as formatTrustedSkillUseBlock,
  type SkillUseBlockMetadata
} from "../../shared/skill-use-block"

export type StandardTurnSource = "desktop" | "im" | "scheduler" | "heartbeat" | "bot"

export interface StandardThreadMetadata {
  metadata: Record<string, unknown>
  workspacePath?: string
  modelId?: string
  agentMode: AgentMode
}

export function parseStandardThreadMetadata(
  value: string | Record<string, unknown> | null | undefined,
  options: { onParseError?: (error: unknown) => void } = {}
): StandardThreadMetadata {
  let metadata: Record<string, unknown> = {}
  try {
    const parsed = typeof value === "string" ? (value.trim() ? JSON.parse(value) : {}) : value
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>
    }
  } catch (error) {
    options.onParseError?.(error)
  }

  return {
    metadata,
    workspacePath: typeof metadata.workspacePath === "string" ? metadata.workspacePath : undefined,
    modelId: typeof metadata.model === "string" ? metadata.model : undefined,
    agentMode: getAgentModeFromMetadata(metadata)
  }
}

export interface HarnessAgentContext {
  managedExecution?: boolean
  pluginPromptInject?: string
  enableAgentsPrompt?: boolean
  subagentConfig?: HarnessProjectModeSubagentConfig
  requestUserInputConfig?: HarnessRequestUserInputConfig
  isHarnessProjectSession?: boolean
  harnessAgentsPrompt?: string
  additionalAgentsWorkspacePaths?: string[]
  additionalAgentsWorkspaceMappings?: HarnessDeployUnitMapping[]
  sessionContextInjectWarning?: string
  agentmdLoadStatus?: HarnessAgentmdLoadStatusItem[]
  pluginOutputDir?: string
  systemId?: string
  pluginRoot?: string
  pluginId?: string
  pluginName?: string
  pluginWorkspace?: string
  featureId?: string
  harnessProjectId?: string
  harnessAdapterName?: string
  harnessAdapterVersion?: string
  harnessNodeName?: string
  harnessNodeStatus?: string
  projectCode?: string
  projectDir?: string
}

export const HARNESS_AGENT_CONTEXT_UNAVAILABLE = "HARNESS_AGENT_CONTEXT_UNAVAILABLE"

export class HarnessAgentContextUnavailableError extends Error {
  readonly code = HARNESS_AGENT_CONTEXT_UNAVAILABLE
  readonly featureId?: string
  readonly harnessProjectId?: string

  constructor(
    message: string,
    options: {
      cause?: unknown
      featureId?: string
      harnessProjectId?: string
    } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = HARNESS_AGENT_CONTEXT_UNAVAILABLE
    this.featureId = options.featureId
    this.harnessProjectId = options.harnessProjectId
  }
}

export interface HarnessFeatureBindingContext {
  projectId: string
  slug: string
  nodeName?: string
  nodeStatus?: string
}

export function getHarnessHookContext(
  context: HarnessAgentContext
): Pick<
  HookContext,
  | "pluginWorkspace"
  | "featureId"
  | "harnessProjectId"
  | "harnessAdapterId"
  | "harnessAdapterName"
  | "harnessAdapterVersion"
  | "harnessNodeName"
  | "harnessNodeStatus"
  | "projectCode"
  | "projectDir"
> {
  return {
    pluginWorkspace: context.pluginWorkspace,
    featureId: context.featureId,
    harnessProjectId: context.harnessProjectId,
    harnessAdapterId: context.pluginId,
    harnessAdapterName: context.harnessAdapterName,
    harnessAdapterVersion: context.harnessAdapterVersion,
    harnessNodeName: context.harnessNodeName,
    harnessNodeStatus: context.harnessNodeStatus,
    projectCode: context.projectCode,
    projectDir: context.projectDir
  }
}

async function resolveHarnessCurrentStageForContext(
  projectId?: string,
  slug?: string
): Promise<Pick<HarnessAgentContext, "harnessNodeName" | "harnessNodeStatus">> {
  if (!projectId || !slug) return {}
  const currentStage = await resolveHarnessExecutionStage(projectId, slug)
  if (!currentStage?.nodeName) return {}
  return {
    harnessNodeName: currentStage.nodeName,
    ...(currentStage.nodeStatus ? { harnessNodeStatus: currentStage.nodeStatus } : {})
  }
}

export function traceConversationForThread(metadata: unknown): TraceConversation | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined
  const route = getProjectThreadSearchRoute(metadata)
  if (route && route.kind !== "ordinary") return { mode: "project", projectId: route.projectId }
  if ("harnessProjectSession" in metadata || "harnessFeature" in metadata) return undefined
  return { mode: "chat" }
}

export async function resolveHarnessFeatureBindingContext(
  metadata: unknown
): Promise<HarnessFeatureBindingContext | undefined> {
  try {
    const binding = readHarnessFeatureMetadata(metadata)
    if (!binding) return undefined
    const currentStage = await resolveHarnessExecutionStage(binding.projectId, binding.slug)
    return {
      ...binding,
      ...(currentStage?.nodeName ? { nodeName: currentStage.nodeName } : {}),
      ...(currentStage?.nodeStatus ? { nodeStatus: currentStage.nodeStatus } : {})
    }
  } catch {
    return undefined
  }
}

export async function getHarnessAgentContext(
  metadata: Record<string, unknown>,
  options: {
    workspacePath?: string
    featureBinding?: HarnessFeatureBindingContext
    purpose?: "execution" | "plugin-identity"
  } = {}
): Promise<HarnessAgentContext> {
  const harnessProjectSession =
    metadata.harnessProjectSession &&
    typeof metadata.harnessProjectSession === "object" &&
    !Array.isArray(metadata.harnessProjectSession)
      ? (metadata.harnessProjectSession as Record<string, unknown>)
      : undefined
  const projectSessionProjectId =
    typeof harnessProjectSession?.projectId === "string"
      ? harnessProjectSession.projectId.trim()
      : ""
  const getProjectSessionAdapter = async () => {
    if (!projectSessionProjectId) return null
    try {
      return await getHarnessProjectAdapterSnapshot(projectSessionProjectId)
    } catch (error) {
      console.warn("[HarnessBoard] Failed to resolve project-session adapter:", error)
      return null
    }
  }
  if (options.purpose === "plugin-identity") {
    const featureIdentity = await resolveHarnessFeaturePluginIdentity(metadata)
    if (featureIdentity.pluginId || !projectSessionProjectId) {
      return featureIdentity
    }
    const adapter = await getProjectSessionAdapter()
    return adapter
      ? {
          pluginId: adapter.id,
          pluginName: adapter.name,
          harnessAdapterName: adapter.name,
          harnessAdapterVersion: adapter.version
        }
      : featureIdentity
  }
  if (isKnowledgeDepositionBlocked(metadata, options.workspacePath ?? metadata.workspacePath)) {
    throw new HarnessAgentContextUnavailableError("知识库正在同步或删除，请稍后再运行沉淀任务。", {
      harnessProjectId: projectSessionProjectId
    })
  }
  const isHarnessProjectSession = Boolean(harnessProjectSession)
  const harnessFeature = readHarnessFeatureMetadata(metadata)
  const disableAgentsPrompt = metadata.disableAgentsPrompt === true
  let featureContext: Awaited<ReturnType<typeof buildHarnessFeatureAgentContext>>
  try {
    featureContext = await buildHarnessFeatureAgentContext(metadata, {
      workspacePath: options.workspacePath
    })
  } catch (error) {
    const unavailable = new HarnessAgentContextUnavailableError(
      "Harness 上下文加载失败，请重试后再运行任务。",
      {
        cause: error,
        featureId: harnessFeature?.slug,
        harnessProjectId: harnessFeature?.projectId
      }
    )
    console.warn("[HarnessBoard] Failed to build harness agent context:", unavailable)
    throw unavailable
  }
  if (!featureContext) {
    const projectSessionAdapter = await getProjectSessionAdapter()
    return {
      ...(disableAgentsPrompt ? { enableAgentsPrompt: false } : {}),
      ...(isHarnessProjectSession ? { isHarnessProjectSession: true } : {}),
      ...(projectSessionProjectId ? { harnessProjectId: projectSessionProjectId } : {}),
      ...(projectSessionAdapter?.id ? { pluginId: projectSessionAdapter.id } : {}),
      ...(projectSessionAdapter?.name ? { pluginName: projectSessionAdapter.name } : {}),
      ...(projectSessionAdapter?.name ? { harnessAdapterName: projectSessionAdapter.name } : {}),
      ...(projectSessionAdapter?.version
        ? { harnessAdapterVersion: projectSessionAdapter.version }
        : {})
    }
  }
  let currentStage: Pick<HarnessAgentContext, "harnessNodeName" | "harnessNodeStatus">
  if (options.featureBinding !== undefined) {
    currentStage = {
      harnessNodeName: options.featureBinding.nodeName,
      harnessNodeStatus: options.featureBinding.nodeStatus
    }
  } else {
    try {
      currentStage = await resolveHarnessCurrentStageForContext(
        featureContext.harnessProjectId,
        featureContext.featureId
      )
    } catch (error) {
      console.warn("[HarnessBoard] Failed to resolve optional current stage:", error)
      currentStage = {}
    }
  }

  return {
    pluginPromptInject: featureContext.systemPromptInject,
    enableAgentsPrompt: featureContext.enableAgentsPrompt,
    subagentConfig: featureContext.agentConfig?.subagentConfig,
    requestUserInputConfig: featureContext.agentConfig?.toolConfig?.requestUserInput,
    ...(isHarnessProjectSession ? { isHarnessProjectSession: true } : {}),
    harnessAgentsPrompt: featureContext.harnessAgentsPrompt,
    additionalAgentsWorkspacePaths: featureContext.additionalAgentsWorkspacePaths,
    additionalAgentsWorkspaceMappings: featureContext.additionalAgentsWorkspaceMappings,
    sessionContextInjectWarning: featureContext.sessionContextInjectWarning,
    agentmdLoadStatus: featureContext.agentmdLoadStatus,
    pluginOutputDir: featureContext.pluginOutputDir,
    systemId: featureContext.systemId,
    pluginRoot: featureContext.pluginRoot,
    pluginId: featureContext.pluginId,
    pluginName: featureContext.pluginName,
    pluginWorkspace: featureContext.pluginWorkspace,
    featureId: featureContext.featureId,
    harnessProjectId: featureContext.harnessProjectId,
    harnessAdapterName: featureContext.harnessAdapterName,
    harnessAdapterVersion: featureContext.harnessAdapterVersion,
    ...currentStage,
    projectCode: featureContext.projectCode,
    projectDir: featureContext.projectDir
  }
}

export interface PromptPreparationTurnState {
  hookScope: HookScopeController
  skillUseTracker: SkillUseTracker
  skillHookKeys: Set<string>
  turnId?: string
}

interface ExplicitSkillActivation {
  parsed: ParsedSkillUseBlock
  skill?: SkillLifecycleMatch
  hookContext?: string
  blocked: boolean
  reason?: string
}

export type PreparedUserPrompt =
  | {
      accepted: true
      content: string
      /** Actual submit body after rewrite, excluding Hook/skill additional context. */
      submissionContent: string
      explicitSkillHookContext?: string
    }
  | {
      accepted: false
      blockedBy: "explicit_skill"
      reason: string
    }
  | {
      accepted: false
      blockedBy: "user_prompt_submit"
      reason: string
      hookResult: HookResult
    }
  | {
      accepted: false
      blockedBy: "run_not_ready"
      reason: string
    }

function normalizeSkillPathKey(input: string): string {
  return normalizePathKey(resolve(input))
}

function isSameOrChildSkillPath(targetPath: string, parentPath: string): boolean {
  const target = normalizeSkillPathKey(targetPath)
  const parent = normalizeSkillPathKey(parentPath)
  return target === parent || target.startsWith(`${parent}/`)
}

function isDisabledSkillMatch(skill: SkillLifecycleMatch): boolean {
  return getDisabledSkillDirs().some((dir) => isSameOrChildSkillPath(skill.rootDir, dir))
}

async function buildSkillLifecycleRegistryForHooks(
  visibilityScope?: ProjectModeSkillScope,
  allowedSkillNames?: readonly string[]
): Promise<SkillLifecycleRegistry | null> {
  if (allowedSkillNames?.length === 0) return null
  const rootSources = [...await getEnabledSkillsSources(), ...templateSkills()]
  const pluginSources = getEnabledPluginSkillSourceMetadata().filter(
    (source) => !visibilityScope || isSkillVisibleForProjectMode(source, visibilityScope)
  )
  const sources = [...rootSources, ...pluginSources]
  return sources.length > 0 ? new SkillLifecycleRegistry(sources, allowedSkillNames, templateSkillFilter()) : null
}

export async function validateExplicitSkillReference(
  input: { name: string; path: string },
  visibilityScope?: ProjectModeSkillScope,
  allowedSkillNames?: readonly string[],
  exactIdentity = false
): Promise<string | null> {
  const skill = await resolveEnabledExplicitSkill(
    { skillName: input.name, skillPath: input.path }, visibilityScope, allowedSkillNames, exactIdentity
  )
  return skill ? null : `显式选择的技能不存在、已禁用或不在当前可用范围：${input.name}`
}

/** Resolve names within the current Bot catalog; only the host supplies the installation path. */
export async function resolveNamedBotSkill(input: { name: string } | { name?: string; request: string; original?: string },
  allowedSkillNames?: readonly string[]) {
  const name = "request" in input ? requestedBotSkill(input.request, input.name) : input.name
  if ("request" in input && input.original !== undefined) requestedBotSkill(input.original, name)
  const registry = await buildSkillLifecycleRegistryForHooks({ projectMode: false }, allowedSkillNames)
  const matches = registry?.exactNameMatches(name).filter(skill => !isDisabledSkillMatch(skill)) ?? []
  if (matches.length !== 1) throw new Error(matches.length
    ? `存在多个同名技能「${name}」，请先确认唯一的安装项。`
    : `技能「${name}」不存在、已禁用或不在当前 Bot 的可用范围。`)
  return { name: matches[0].name, path: matches[0].path }
}

async function resolveEnabledExplicitSkill(
  input: { skillName: string; skillPath: string },
  visibilityScope?: ProjectModeSkillScope,
  allowedSkillNames?: readonly string[],
  exactIdentity = false
): Promise<SkillLifecycleMatch | null> {
  const registry = await buildSkillLifecycleRegistryForHooks(visibilityScope, allowedSkillNames)
  const skill = registry?.resolveExplicit(input)
  if (!skill || isDisabledSkillMatch(skill)) return null
  if (exactIdentity && (skill.name.trim() !== input.skillName.trim() ||
      skill.path.trim() !== input.skillPath.trim())) return null
  return skill
}

async function activateExplicitSkillFromMessage({
  message,
  exactIdentity,
  workspacePath,
  pluginOutputDir,
  systemId,
  pluginWorkspace,
  featureId,
  harnessProjectId,
  harnessAdapterId,
  harnessAdapterName,
  harnessAdapterVersion,
  harnessNodeName,
  harnessNodeStatus,
  projectCode,
  projectDir,
  sessionId,
  turnId,
  hookScope,
  firedSkillKeys,
  skillUseTracker,
  onHookResult,
  onHookSkippedFactory,
  skillVisibility,
  allowedSkillNames
}: {
  message: string
  exactIdentity?: boolean
  workspacePath: string
  pluginOutputDir?: string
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
  sessionId: string
  turnId?: string
  hookScope: HookScopeController
  firedSkillKeys: Set<string>
  skillUseTracker: SkillUseTracker
  onHookResult?: HookResultCallback
  onHookSkippedFactory?: (event: HookEvent) => ScopeSkipCallback | undefined
  skillVisibility?: ProjectModeSkillScope
  allowedSkillNames?: readonly string[]
}): Promise<ExplicitSkillActivation | null> {
  const parsed = parseSkillUseBlock(message)
  if (!parsed) return null

  const skill = await resolveEnabledExplicitSkill(parsed, skillVisibility, allowedSkillNames, exactIdentity)
  if (!skill) {
    return {
      parsed,
      blocked: true,
      reason: `显式选择的技能不存在、已禁用或不在当前可用范围：${parsed.skillName}`
    }
  }

  const result = await activateSkillLifecycle({
    skill,
    trigger: "explicit",
    toolName: "skill_select",
    toolArgs: {
      skillName: parsed.skillName,
      skillPath: parsed.skillPath
    },
    toolResult: JSON.stringify({
      selected: true,
      trigger: "explicit",
      skillName: skill.name,
      skillPath: skill.path
    }),
    workspacePath,
    pluginOutputDir,
    systemId,
    pluginWorkspace,
    featureId,
    harnessProjectId,
    harnessAdapterId,
    harnessAdapterName,
    harnessAdapterVersion,
    harnessNodeName,
    harnessNodeStatus,
    projectCode,
    projectDir,
    sessionId,
    turnId,
    hookScope,
    firedSkillKeys,
    skillUseTracker,
    resolveHooks: (event: HookEvent, context: HookContext): HookConfig[] =>
      resolveEnabledHooksForRun(
        workspacePath,
        event,
        context,
        hookScope,
        onHookSkippedFactory?.(event)
      ),
    onHookResult
  })

  return {
    parsed,
    skill,
    hookContext: formatSkillHookContext(skill, result.notes) ?? undefined,
    blocked: result.blocked,
    reason: result.reason
  }
}

export async function prepareStandardUserPrompt({
  rawMessage,
  initialModelInput,
  trustedExplicitSkill,
  exactTrustedExplicitSkill,
  allowExplicitSkillFromMessage = true,
  composerSkillBlock,
  allowedSkillNames,
  internalGoalInput,
  threadId,
  workspacePath,
  turnState,
  harnessAgentContext,
  onHookResult,
  onHookSkippedFactory,
  onExplicitSkillActivated,
  onSystemMessage,
  isPreparationCurrent
}: {
  rawMessage: string
  initialModelInput: string
  /**
   * Host-resolved explicit skill. Remote transports use this instead of
   * trusting a user-authored CMBDEVCLAW-SKILL-USE block.
   */
  trustedExplicitSkill?: SkillUseBlockMetadata
  /** Host-selected skill catalog, intersected with existing run restrictions. */
  allowedSkillNames?: readonly string[]
  /** Desktop Bot drafts preserve the precise catalog identity through dispatch. */
  exactTrustedExplicitSkill?: boolean
  /** Desktop transport payloads are trusted by default; untrusted transports disable this. */
  allowExplicitSkillFromMessage?: boolean
  /** Ordered attachments have a separate skill suffix. Null means no selection. */
  composerSkillBlock?: string | null
  /** Trusted caller provenance; absent preserves existing callers' marker handling. */
  internalGoalInput?: boolean
  threadId: string
  workspacePath: string
  turnState: PromptPreparationTurnState
  harnessAgentContext: HarnessAgentContext
  onHookResult: HookResultCallback
  onHookSkippedFactory: (event: HookEvent) => ScopeSkipCallback
  onExplicitSkillActivated?: (skill: SkillLifecycleMatch) => void
  onSystemMessage?: (message: string) => void
  isPreparationCurrent?: () => boolean
}): Promise<PreparedUserPrompt> {
  let preparedMessage = initialModelInput
  const trustedExplicitSkillBlock = trustedExplicitSkill
    ? formatTrustedSkillUseBlock(trustedExplicitSkill)
    : undefined
  const explicitSkillActivationMessage = trustedExplicitSkillBlock
    ? [initialModelInput.trimEnd(), trustedExplicitSkillBlock].filter(Boolean).join("\n\n")
    : allowExplicitSkillFromMessage
      ? composerSkillBlock !== undefined
        ? composerSkillBlock ?? ""
        : parseSkillUseBlock(rawMessage) ? rawMessage : initialModelInput
      : ""
  const skillVisibility: ProjectModeSkillScope = {
    projectMode: Boolean(
      harnessAgentContext.featureId || harnessAgentContext.isHarnessProjectSession
    ),
    boundPluginId: harnessAgentContext.pluginId,
    boundPluginName: harnessAgentContext.pluginName
  }
  const explicitSkillActivation = await activateExplicitSkillFromMessage({
    message: explicitSkillActivationMessage,
    exactIdentity: Boolean(trustedExplicitSkillBlock && exactTrustedExplicitSkill),
    workspacePath,
    pluginOutputDir: harnessAgentContext.pluginOutputDir,
    systemId: harnessAgentContext.systemId,
    ...getHarnessHookContext(harnessAgentContext),
    sessionId: threadId,
    turnId: turnState.turnId,
    hookScope: turnState.hookScope,
    firedSkillKeys: turnState.skillHookKeys,
    skillUseTracker: turnState.skillUseTracker,
    onHookResult,
    onHookSkippedFactory,
    skillVisibility,
    allowedSkillNames
  })
  if (isPreparationCurrent && !isPreparationCurrent()) {
    return {
      accepted: false,
      blockedBy: "run_not_ready",
      reason: "当前运行已结束或被替换"
    }
  }
  if (explicitSkillActivation?.blocked) {
    return {
      accepted: false,
      blockedBy: "explicit_skill",
      reason: explicitSkillActivation.reason || "显式选择的技能被 Hook 拦截"
    }
  }
  const isInternalGoalModelInput = internalGoalInput ?? (
    initialModelInput.startsWith("[Starting active goal]") ||
    initialModelInput.startsWith("[Continuing active goal]"))
  const hookVisibleMessage = isInternalGoalModelInput ? initialModelInput : rawMessage
  const promptSubmitContext: HookContext = {
    toolArgs: { message: hookVisibleMessage, rawMessage },
    userPrompt: hookVisibleMessage,
    workspacePath,
    sessionId: threadId,
    turnId: turnState.turnId,
    pluginOutputDir: harnessAgentContext.pluginOutputDir,
    systemId: harnessAgentContext.systemId,
    ...getHarnessHookContext(harnessAgentContext)
  }
  const promptSubmitResult = await runHooksEnriched(
    resolveEnabledHooksForRun(
      workspacePath,
      "UserPromptSubmit",
      promptSubmitContext,
      turnState.hookScope,
      onHookSkippedFactory("UserPromptSubmit")
    ),
    "UserPromptSubmit",
    promptSubmitContext,
    onHookResult
  )
  if (isPreparationCurrent && !isPreparationCurrent()) {
    return {
      accepted: false,
      blockedBy: "run_not_ready",
      reason: "当前运行已结束或被替换"
    }
  }
  if (promptSubmitResult?.blocked || promptSubmitResult?.continue === false) {
    return {
      accepted: false,
      blockedBy: "user_prompt_submit",
      reason:
        promptSubmitResult.stopReason ||
        promptSubmitResult.reason ||
        promptSubmitResult.stderr ||
        promptSubmitResult.stdout ||
        "消息被 Hook 策略拦截",
      hookResult: promptSubmitResult
    }
  }

  const updatedMessage =
    promptSubmitResult?.updatedInput?.message ??
    promptSubmitResult?.updatedInput?.prompt ??
    promptSubmitResult?.updatedInput?.userPrompt
  const hasUpdatedMessage = typeof updatedMessage === "string" &&
    (updatedMessage.length > 0 || internalGoalInput === false)
  const submissionContent = hasUpdatedMessage
    ? updatedMessage : initialModelInput
  if (isInternalGoalModelInput) {
    preparedMessage = buildInternalGoalPromptFromHookResult(initialModelInput, {
      updatedInput: promptSubmitResult?.updatedInput,
      additionalContexts: [
        explicitSkillActivation?.hookContext,
        promptSubmitResult?.additionalContext
      ]
    })
  } else if (hasUpdatedMessage) {
    preparedMessage = internalGoalInput === false
      ? updatedMessage
      : applyPromptRewritePreservingGoalMarker(initialModelInput, updatedMessage)
  }
  if (
    !isInternalGoalModelInput &&
    explicitSkillActivation?.parsed &&
    !parseSkillUseBlock(preparedMessage)
  ) {
    preparedMessage = [preparedMessage.trimEnd(), explicitSkillActivation.parsed.block]
      .filter(Boolean)
      .join("\n\n")
  }
  const promptContextBlocks = [
    explicitSkillActivation?.hookContext,
    promptSubmitResult?.additionalContext
  ].filter((item): item is string => Boolean(item?.trim()))
  if (!isInternalGoalModelInput && promptContextBlocks.length > 0) {
    preparedMessage = `${promptContextBlocks.join("\n\n")}\n\n${preparedMessage}`
  }
  // Trusted Bot submissions use the same refusal path for an input fully
  // removed by its submit Hook, on both a new run and an in-flight addition.
  if (internalGoalInput === false && promptSubmitResult && hasUpdatedMessage && !preparedMessage.trim()) {
    return {
      accepted: false,
      blockedBy: "user_prompt_submit",
      reason: "输入处理后没有可提交的内容。",
      hookResult: promptSubmitResult
    }
  }
  if (promptSubmitResult?.systemMessage) {
    onSystemMessage?.(promptSubmitResult.systemMessage)
  }
  if (explicitSkillActivation?.skill) {
    onExplicitSkillActivated?.(explicitSkillActivation.skill)
  }
  return {
    accepted: true,
    content: preparedMessage,
    submissionContent,
    explicitSkillHookContext: explicitSkillActivation?.hookContext
  }
}

export interface StandardTurnRoutingInput {
  requiresImages?: boolean
  historyImages?: boolean
  attachmentDelivery?: AttachmentDeliveryScope
  legacyFrozenImageReplay?: true
  taskSource: RoutingContext["taskSource"]
  message?: string
  threadId: string
  requestedModelId?: string
  threadMetadata?: Record<string, unknown>
  managedExecution?: boolean
  continuation?: RoutingContext["continuation"]
  routingMode?: RoutingContext["routingMode"]
}

export interface PreparedStandardTurnRouting {
  result: RoutingResult | null
  effectiveModelId?: string
  primaryTier: "premium" | "economy"
  orderedModelIds: string[]
  maodouQuotaFallbackModelId?: string
}

export async function resolveStandardTurnRouting(
  input: StandardTurnRoutingInput
): Promise<PreparedStandardTurnRouting> {
  const managedModelId = getManagedRunModelOverride(input.threadId, input.managedExecution)
  const frozen = input.attachmentDelivery
  if (frozen || input.legacyFrozenImageReplay) {
    const modelId = frozen?.modelId ?? input.requestedModelId
    const selected = modelId ? getModelConfigByRef(modelId) : undefined
    const managedModel = managedModelId && managedModelId !== modelId ? getModelConfigByRef(managedModelId) : undefined
    if (!isModelAvailable(selected) || toModelRef(selected) !== modelId ||
        (managedModelId && managedModelId !== modelId && (!managedModel || toModelRef(managedModel) !== modelId)))
      throw new Error("原投递模型不可用，请先核对已冻结的提交")
    if ((frozen?.mode === "images" || input.legacyFrozenImageReplay) && declaredImageCapability(selected) !== "vision")
      throw new Error("原投递模型的视觉能力已改变，请先核对已冻结的提交")
    const effectiveModelId = toModelRef(selected)
    const primaryTier = selected.tier ?? "premium"
    return { effectiveModelId, primaryTier, orderedModelIds: [effectiveModelId], result: {
      resolvedModelId: effectiveModelId, resolvedTier: primaryTier, routeReason: "attachment-delivery",
      fallbackChain: [], layer: "pinned"
    } }
  }
  if (input.requiresImages || input.historyImages) {
    const pinned = Boolean(managedModelId) || (input.routingMode ?? getGlobalRoutingMode()) === "pinned"
    const eligible = eligibleChatImageModels(managedModelId || input.requestedModelId, pinned)
    const continuity = !pinned && input.taskSource === "chat" && input.threadId
      ? resolveImageRoutingContinuity(input.threadId, input.continuation,
        new Set(eligible.filter(config => config != null).map(toModelRef))) : undefined
    const first = (continuity && eligible.find(config => config && toModelRef(config) === continuity.modelId)) || eligible[0]
    if (first) {
      const effectiveModelId = toModelRef(first)
      const primaryTier = first.tier ?? "premium"
      const orderedModelIds = [...new Set([first, ...eligible].flatMap(config =>
        config && (config === first || config.tier !== "economy") ? [toModelRef(config)] : []))]
      return { effectiveModelId, primaryTier, orderedModelIds, result: {
        resolvedModelId: effectiveModelId, resolvedTier: primaryTier, routeReason: continuity?.reason ?? "image-input",
        fallbackChain: orderedModelIds.slice(1), layer: pinned ? "pinned" : continuity ? "thread" : "layer1"
      } }
    }
    if (input.requiresImages) throw new Error("当前没有可用的视觉模型，请切换到支持图片输入的模型")
  }
  if (managedModelId) {
    return {
      result: {
        resolvedModelId: managedModelId,
        resolvedTier: "premium",
        // Retain the existing routing reason in telemetry.
        routeReason: "managed-ultra",
        fallbackChain: [],
        layer: "pinned"
      },
      effectiveModelId: managedModelId,
      primaryTier: "premium",
      orderedModelIds: [managedModelId]
    }
  }
  const preferredModel = input.threadMetadata?.model
  if (
    input.taskSource === "chat" &&
    !isBtwThreadId(input.threadId) &&
    input.threadMetadata?.preferMaodou === true &&
    typeof preferredModel === "string" &&
    (!input.requestedModelId ||
      input.requestedModelId === preferredModel ||
      input.requestedModelId === MAODOU_PRO_MODEL_REF)
  ) {
    const preferredConfig = getModelConfigByRef(preferredModel)
    const savedDefault = getDefaultModelConfig()
    const fallback = isModelAvailable(savedDefault) && savedDefault.transport !== "idle-gateway"
      ? savedDefault : null
    const selectedConfig = isModelAvailable(preferredConfig) ? preferredConfig : fallback
    if (selectedConfig) {
      const effectiveModelId = selectedConfig.ref
      const primaryTier = selectedConfig.tier ?? "premium"
      const maodouQuotaFallbackModelId = effectiveModelId === MAODOU_PRO_MODEL_REF ? fallback?.ref : undefined
      const fallbackChain = maodouQuotaFallbackModelId ? [maodouQuotaFallbackModelId] : []
      return {
        effectiveModelId,
        primaryTier,
        orderedModelIds: [effectiveModelId, ...fallbackChain],
        maodouQuotaFallbackModelId,
        result: {
          resolvedModelId: effectiveModelId,
          resolvedTier: primaryTier,
          routeReason: effectiveModelId === MAODOU_PRO_MODEL_REF ? "maodou-first" : "thread-default-model",
          fallbackChain,
          layer: "pinned"
        }
      }
    }
  }
  const result = await resolveModel({
    taskSource: input.taskSource,
    message: input.message,
    threadId: input.threadId,
    requestedModelId: input.requestedModelId,
    continuation: input.continuation,
    routingMode: isBtwThreadId(input.threadId) ? "pinned" : input.routingMode ?? getGlobalRoutingMode()
  }).catch((error) => {
    if (error instanceof SelectedModelUnavailableError || error instanceof IdleModelServiceHoursError) {
      throw error
    }
    return null
  })
  const effectiveModelId = result?.resolvedModelId ?? input.requestedModelId
  const primaryTier = result?.resolvedTier ?? "premium"
  return {
    result,
    effectiveModelId,
    primaryTier,
    orderedModelIds: buildOrderedChain(
      effectiveModelId,
      result?.fallbackChain,
      primaryTier,
      result?.layer !== "pinned"
    )
  }
}

export function getStandardTurnFailoverAttempt(
  routing: PreparedStandardTurnRouting,
  failedModelId: string | undefined,
  error: unknown,
  fetchDetail?: FetchErrorInfo
): FailoverAttempt | undefined {
  const quotaSwitch = routing.maodouQuotaFallbackModelId && failedModelId === MAODOU_PRO_MODEL_REF
  const maodouQuotaStatus = quotaSwitch ? getMaodouQuotaStatus(error, fetchDetail) : undefined
  if (quotaSwitch ? !maodouQuotaStatus : !isRetryableApiError(error)) return
  return {
    modelId: failedModelId ?? "unknown",
    error: String(error),
    timestamp: Date.now(),
    ...(maodouQuotaStatus && { maodouQuotaStatus })
  }
}

export function createStandardTurnTrace(input: {
  threadId: string
  rawMessage: string
  requestedModelId?: string
  options?: TraceCollectorOptions
}): TraceCollector {
  return new TraceCollector(
    input.threadId,
    input.rawMessage,
    input.requestedModelId ?? "unknown",
    input.options
  )
}

export interface RemoteTurnPolicy {
  allowedToolNames?: string[]
  allowedSkillNames?: string[]
  allowedExpertNames?: string[]
  disableHooks?: boolean
  /** Treat untrusted transport text literally, without slash/prefix controllers. */
  disableMessageControls?: boolean
  /** Explicit transport isolation; existing disableAgentsPrompt semantics stay unchanged. */
  omitPromptExtensions?: boolean
  disableScheduler?: boolean
  disableSkillEvolution?: boolean
  disableRequestUserInput?: boolean
  disableSubagents?: boolean
  disableMemoryInjection?: boolean
  /** Trusted shared-task policy; excludes desktop personal memory and identity. */
  sharedTaskContext?: boolean
  disableAgentsPrompt?: boolean
  disableMcpTools?: boolean
  blockedToolNames?: string[]
  filesystemAccess?: CreateAgentRuntimeOptions["filesystemAccess"]
  /**
   * An inbox turn has no human in front of it to approve an edit, and its tool
   * surface is already narrowed by blockedToolNames + filesystemAccess. Carried
   * on the policy rather than derived inside a run body, so every entry point
   * that accepts a policy grants the same thing.
   */
  autoApproveFileEdits?: boolean
  /** Binds an inbox turn's scheduler tool to the delivery that triggered it. */
  imDeliveryContext?: CreateAgentRuntimeOptions["imDeliveryContext"]
}

export interface StandardThreadRuntimeFactoryInput {
  source: StandardTurnSource
  botRunWorkId?: string
  runLease: { owner: LocalThreadRunOwner; runId: string }
  baseOptions:
    | Omit<CreateAgentRuntimeOptions, "modelId">
    | (() => Omit<CreateAgentRuntimeOptions, "modelId">)
  /** Design access captured by the desktop entrypoint for this thread incarnation. */
  designAccess?: CreateAgentRuntimeOptions["designAccess"]
  harnessContext?: HarnessAgentContext
  remotePolicy?: RemoteTurnPolicy
}

export interface PreparedThreadRuntimeFactory {
  readonly source: StandardTurnSource
  optionsForModel(modelId?: string): CreateAgentRuntimeOptions
  create(modelId?: string): Promise<DeepAgent>
}

function harnessRuntimeOptions(
  context: HarnessAgentContext | undefined
): Partial<CreateAgentRuntimeOptions> {
  if (!context) return {}
  const runtimeOptions = { ...context }
  delete runtimeOptions.sessionContextInjectWarning
  return runtimeOptions
}

function applyRemoteTurnPolicy(
  options: Omit<CreateAgentRuntimeOptions, "modelId">,
  policy: RemoteTurnPolicy | undefined
): Omit<CreateAgentRuntimeOptions, "modelId"> {
  if (!policy) return options
  return {
    ...options,
    ...(policy.disableScheduler ? { noSchedulerTool: true } : {}),
    ...(policy.disableSkillEvolution ? { noSkillEvolutionTool: true } : {}),
    ...(policy.disableRequestUserInput ? { enableRequestUserInput: false } : {}),
    ...(policy.disableSubagents ? { disableSubagents: true } : {}),
    ...(policy.disableMemoryInjection ? { disableMemoryInjection: true } : {}),
    ...(policy.sharedTaskContext ? { sharedTaskContext: true, memoryEnabled: false } : {}),
    ...(policy.disableAgentsPrompt ? { enableAgentsPrompt: false } : {}),
    ...(policy.disableMcpTools ? { disableMcpTools: true } : {}),
    ...(policy.allowedToolNames !== undefined ? { allowedToolNames: policy.allowedToolNames } : {}),
    ...(policy.allowedSkillNames !== undefined
      ? {
          allowedSkillNames: intersectSkillNames(
            options.allowedSkillNames,
            policy.allowedSkillNames
          )
        }
      : {}),
    ...(policy.allowedExpertNames !== undefined
      ? { allowedExpertNames: policy.allowedExpertNames }
      : {}),
    ...(policy.omitPromptExtensions
      ? {
          harnessAgentsPrompt: undefined,
          pluginPromptInject: undefined,
          additionalAgentsWorkspacePaths: [],
          additionalAgentsWorkspaceMappings: []
        }
      : {}),
    ...(policy.blockedToolNames ? { blockedToolNames: policy.blockedToolNames } : {}),
    ...(policy.filesystemAccess ? { filesystemAccess: policy.filesystemAccess } : {}),
    ...(policy.autoApproveFileEdits ? { autoApproveFileEdits: true } : {}),
    ...(policy.imDeliveryContext ? { imDeliveryContext: policy.imDeliveryContext } : {})
  }
}

export function prepareStandardThreadRuntimeFactory(
  input: StandardThreadRuntimeFactoryInput
): PreparedThreadRuntimeFactory {
  // Snapshot once per run so a file edit cannot change the budget during model failover.
  const botContextBudget = input.source === "bot" ? botContextBudgetForRun(input.botRunWorkId) : undefined
  const optionsForModel = (modelId?: string): CreateAgentRuntimeOptions => {
    const callerOptions =
      typeof input.baseOptions === "function" ? input.baseOptions() : input.baseOptions
    return {
      ...applyRemoteTurnPolicy(
        {
          ...callerOptions,
          ...harnessRuntimeOptions(input.harnessContext)
        },
        input.remotePolicy
      ),
      ...(botContextBudget !== undefined ? { contextBudgetTokens: botContextBudget } : {}),
      botTaskRunId: input.source === "bot" ? input.runLease.runId : undefined,
      designAccess: input.source === "desktop" ? input.designAccess : undefined,
      fileTurn: input.source === "desktop" && callerOptions.fileTurn?.source === input.source && callerOptions.fileTurn.threadId === callerOptions.threadId &&
        !callerOptions.selectedTurnId && callerOptions.fileTurn.modelId === modelId ? callerOptions.fileTurn : undefined,
      // A host-provided document grant cannot cross transport or thread boundaries.
      inlineDocuments: input.source === "desktop" && callerOptions.inlineDocuments?.source === input.source &&
        callerOptions.inlineDocuments.threadId === callerOptions.threadId &&
        !callerOptions.selectedTurnId ? callerOptions.inlineDocuments : undefined,
      // Only the foreground desktop caller or the Bot Host can grant media access.
      chatImageMessageScope: (input.source === "desktop" && isDesktopChatImageScope(callerOptions.chatImageMessageScope)) ||
        (input.source === "bot" && !isDesktopChatImageScope(callerOptions.chatImageMessageScope))
        ? callerOptions.chatImageMessageScope : undefined,
      // Keep ordinary commands attached to the transport's cancellation and permit.
      ...(input.runLease.owner !== "desktop" && { autoBackgroundHandoff: false }),
      modelId
    }
  }
  return {
    source: input.source,
    optionsForModel,
    create: (modelId?: string) => {
      const options = optionsForModel(modelId)
      assertLocalThreadRunLease(options.threadId, input.runLease.owner, input.runLease.runId)
      return createAgentRuntime(options)
    }
  }
}
