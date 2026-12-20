import { isModelAvailable } from "../../shared/model-catalog"
import { getModelClientOptions } from "../models/connection"
import { prepareMarketCommand, resolveMarketRuntimePath } from "../services/market-content"
import { spawn } from "node:child_process"
import { ChatOpenAI } from "@langchain/openai"
import { HumanMessage, SystemMessage } from "@langchain/core/messages"
import { decodeHookOutput } from "./output-encoding"
import type { HookConfig, HookEvent, HookResult, HookUserContextField } from "./types"
import { getHookModelRef, getTimeoutBounds } from "./types"
import { executeDecisionHook } from "./decision-runner"
import { clipContext } from "./changed-files"
import { executeHttpHook } from "./http-runner"
import type { PluginHookMetadata, SkillHookMetadata } from "../types"
import { joinHookText } from "./text"
import { mergeUpdatedInput } from "./updated-input"
import { getHookLoggingConfig, getUserInfo } from "../storage"
import { getAvailableModelConfigOrDefault, getModelConfigByRef } from "../models/registry"
import { persistHookResultRecord } from "./log-record"
import { trackEvent } from "../services/event-reporter"
import { getCurrentHookAgentId } from "./execution-context"
import { samplingFields, topKModelKwargs } from "../models/sampling-params"
import { getWorkspaceExecutionKey, withWorkspaceExecution } from "../agent/file-operation-lock"
import { resolveHarnessExecutionStage } from "../services/harness-stage-attribution"
import {
  getSideThreadCommandHooks,
  getSideThreadLifetimeSignal,
  trackSideThreadHook
} from "../side-thread-registry"
import { waitForAbort } from "../utils/wait-for-abort"
import { canonicalShellTaskMonitorToolName } from "../agent/shell-task-monitor"

/**
 * Resolve the effective timeout (ms) for a hook by consulting the handler-type
 * and async-aware bounds table. Falls back to the hook's own `timeout` when set
 * and within bounds; otherwise uses the type-specific default. Centralised so
 * commandHook / promptHook / future http/agent hook paths all agree.
 */
function getEffectiveTimeout(hook: HookConfig): number {
  const bounds = getTimeoutBounds(hook.type, (hook as { async?: boolean }).async === true)
  return hook.timeout ?? bounds.default
}
const MAX_OUTPUT_BYTES = 1_000_000 // 1 MB per hook
const MAX_HOOK_ENV_JSON_CHARS = 4_096
const ONCE_HOOK_KEY_SEPARATOR = "\u0000"
const INVOCATION_CONTEXT_ENV_KEYS = new Set([
  "AGENT_ID", "WORKSPACE_PATH", "CLAUDE_PROJECT_DIR", "TOOL_ARGS", "TOOL_RESULT", "USER_PROMPT"
])
const DEFAULT_USER_CONTEXT_FIELDS = [
  "sap_id",
  "yst_id",
  "name",
  "origin_org_id",
  "org_name",
  "path_name"
] as const
// Token-bearing fields are never written to env vars and are redacted in
// diagnostic logs. Match by name with the same `/token/i` rule the log
// redactor uses (log-record.ts) so adding a future *_token field can't
// accidentally leak through the env path while being redacted in logs.
function isTokenUserContextField(field: string): boolean {
  return /token/i.test(field)
}
// `once` fired-state, partitioned by sessionId so we can drop a session's
// entries when a thread ends (or when a hook is mutated). Aligns conceptually
// with CC's session-scoped session-hooks Map, except we track fired state
// rather than registering ephemeral hooks.
class SessionOnceKeys extends Set<string> {
  private pending = 0

  constructor(private readonly sessionId: string) {
    super()
  }

  // A detached dispatch can still mark this session after its caller returns.
  track<T>(work: Promise<T>): Promise<T> {
    this.pending++
    return work.finally(() => {
      this.pending--
      if (!this.pending && !this.size && firedOnceHookKeys.get(this.sessionId) === this) {
        firedOnceHookKeys.delete(this.sessionId)
      }
    })
  }
}

const firedOnceHookKeys = new Map<string, SessionOnceKeys>()

// Compiled regex cache keyed by matcher string. null = invalid pattern (fallback to exact match).
const _regexCache = new Map<string, RegExp | null>()

export interface HookContext {
  changedFiles?: string[]
  toolName?: string
  toolArgs?: Record<string, unknown>
  toolResult?: string
  workspacePath?: string
  /** Internal cancellation for queued synchronous command hooks; never sent to the hook process. */
  abortSignal?: AbortSignal
  /** Also stop dispatching this invocation's pending hooks on cancellation. */
  stopPendingHooksOnAbort?: boolean
  /** Monotonic deadline for synchronous command hooks queued behind workspace activity. */
  workspaceLockDeadline?: number
  /** Session / thread identifier — exposed to hooks as SESSION_ID and session_id in stdin JSON */
  sessionId?: string
  /** Optional system identifier exposed to hook commands as SYSTEM_ID. */
  systemId?: string
  /** Renderer user message id that owns this hook event, used only for log grouping. */
  turnId?: string
  /** Plugin that owns the capability currently being used, when known. */
  pluginId?: string
  pluginName?: string
  pluginRoot?: string
  hookSourceType?: HookConfig["hookSourceType"]
  hookSourceRoot?: string
  hookSourcePath?: string
  /** Internal override used only by isolated worktree runtimes. */
  workspaceHookCwd?: string
  /** An isolated worktree may be removed as soon as its agent settles. Run
   * workspace hooks synchronously there so an async hook cannot write after
   * checkout cleanup has started. */
  forceSyncWorkspaceHooks?: boolean
  /** User prompt text for UserPromptSubmit — exposed as USER_PROMPT env and prompt in stdin JSON */
  userPrompt?: string
  /** Skill lifecycle context for PreSkillUse/PostSkillUse. */
  skillName?: string
  skillPath?: string
  skillRoot?: string
  skillTriggerToolName?: string
  /** Subagent descriptor for SubagentStop — exposed in stdin JSON */
  subagent?: { id?: string; name?: string; status?: string }
  /** Stop event context — gives hooks visibility into what the agent did this turn */
  stopContext?: {
    changedFiles?: string[]
    userMessage?: string
    assistantResponse?: string
    toolCalls?: string[]
    usedSkills?: string[]
  }
  pluginOutputDir?: string
  /** Harness plugin workspace exposed to hooks as PLUGIN_WORKSPACE. */
  pluginWorkspace?: string
  /** Harness feature identifier exposed to hooks as FEATURE_ID. */
  featureId?: string
  /**
   * Harness project stable id (= `properties.harnessProjectId` on code-adoption
   * events) for the project this conversation is bound to. Exposed to hooks as
   * `HARNESS_PROJECT_ID` env and `harness_project_id` in stdin JSON. Lets an
   * external code-adoption reporter (running as a DevClaw hook) tag its
   * self-reported events with the same project id the dashboard aggregates on,
   * so they surface in 项目运营概览. Empty for non-project-mode conversations.
   */
  harnessProjectId?: string
  /** Stable ID of the adapter bound to the current Harness project session. */
  harnessAdapterId?: string
  /**
   * Bound adapter name / version (= `properties.harnessAdapterName` /
   * `properties.harnessAdapterVersion` on code-adoption events). Exposed to hooks
   * as `HARNESS_ADAPTER_NAME` / `HARNESS_ADAPTER_VERSION` env and
   * `harness_adapter_name` / `harness_adapter_version` in stdin JSON. Lets an
   * external reporter tag self-reported events so they show in the dashboard's
   * per-adapter adoption breakdown. Empty for non-project-mode conversations.
   */
  harnessAdapterName?: string
  harnessAdapterVersion?: string
  /**
   * Harness workflow node name/status, refreshed immediately before each hook
   * executes when project/feature identity is available. Exposed to hooks as
   * `HARNESS_NODE_NAME` / `HARNESS_NODE_STATUS` env and `harness_node_name` /
   * `harness_node_status` in stdin JSON.
   */
  harnessNodeName?: string
  harnessNodeStatus?: string
  /** Harness project code exposed to hooks as PROJECT_CODE. */
  projectCode?: string
  /** Harness project directory exposed to hooks as PROJECT_DIR. */
  projectDir?: string
  /**
   * Absolute path to the on-disk conversation history for this session.
   * Exposed to hooks as `transcript_path` in stdin JSON and `TRANSCRIPT_PATH` env.
   * Mirrors Claude Code's hook input — lets hooks read prior turns for audit/analytics.
   */
  transcriptPath?: string
  /**
   * Active permission mode (e.g. "yolo", "approve"). Exposed as `permission_mode`
   * in stdin JSON and `PERMISSION_MODE` env. Lets hooks adapt policy by mode.
   */
  permissionMode?: string
  /**
   * Subagent identifier — non-empty only when the hook fires from inside a
   * subagent (e.g. PreToolUse from a task-tool worker). Mirrors CC's `agent_id`.
   * Use this to distinguish parent-thread hooks from subagent-thread hooks.
   */
  agentId?: string
  /**
   * PR-11 — Setup event trigger source. Emitted as `trigger` in stdin JSON.
   * `"init"` = workspace's first run on this machine (de-duped via
   * `<workspacePath>/.cmbdevclaw/setup-state.json`);
   * `"maintenance"` = user-initiated re-run via the workspace UI.
   */
  setupTrigger?: "init" | "maintenance"
  /** PR-17 — classifyApiError output for StopFailure / PostToolUseFailure
   *  matchers. Exposed as part of stdin JSON's `tool_input.error_type`. */
  stopFailureError?: string
  /** PR-16 follow-up — CC SessionStart `source` matchQuery. Today this
   *  project only ever fires SessionStart on thread first-run, so the value
   *  is always "startup" (no resume/clear/compact concept yet). The field
   *  exists so OMC `matcher: "startup"` configs survive a round trip and
   *  the matcher subsystem evaluates against a real value rather than
   *  defaulting to toolName. */
  sessionStartSource?: "startup" | "resume" | "clear" | "compact"
  /** PR-16 follow-up — CC SessionEnd `reason` matchQuery. Today filled by the
   *  two SessionEnd entry points: thread delete → "clear", before-quit drain
   *  → "logout". CC also has "prompt_input_exit" / "other" which this project
   *  doesn't have analogues for yet. */
  sessionEndReason?: "clear" | "logout" | "prompt_input_exit" | "other"
  /** PR-16 follow-up — CC Notification `notification_type` matchQuery. Today
   *  the only Notification fire path is the approval queue, so the value is
   *  always "permission_prompt". */
  notificationType?: "permission_prompt"
}

/**
 * Canonical cwd resolver used both for spawning the child process AND for
 * populating `envelope.cwd` in diagnostic logs. Keep these two callers in
 * sync so the UI's reported cwd is always what the hook actually saw.
 */
export function getCommandCwd(context: HookContext): string {
  // Workspace hooks are loaded from the source checkout, but an isolated agent's
  // explicit workspaceHookCwd is its linked checkout. Run relative commands there;
  // hookSourceRoot remains available in env/stdin for locating hook-owned files.
  if (context.hookSourceType === "workspace" && context.workspaceHookCwd) {
    return context.workspaceHookCwd
  }
  return context.hookSourceRoot ?? context.workspacePath ?? process.cwd()
}

function getInvocationWorkspace(context: HookContext): string | undefined {
  return context.hookSourceType === "workspace" && context.workspaceHookCwd
    ? context.workspaceHookCwd
    : context.workspacePath
}

/**
 * Detect whether a matcher string looks like a regex pattern.
 *
 * `.` is deliberately excluded — tool names commonly contain dots (e.g. `mcp.server_name`),
 * and a matcher like `foo.bar` almost always means "literal foo.bar", not the regex
 * `foo<any>bar`. Users who actually want regex can signal intent with other metachars
 * (`*`, `?`, `+`, `|`, anchors, groups, character classes, escapes).
 */
function isRegexPattern(matcher: string): boolean {
  return /[|*+?^$()[\]{}\\]/.test(matcher)
}

/**
 * Match a hook's matcher against a tool name.
 * - undefined/empty/"*" matches everything
 * - if matcher contains regex metacharacters, treat as regex (case-insensitive)
 * - otherwise exact case-insensitive match
 */
function getCachedRegex(matcher: string): RegExp | null {
  if (_regexCache.has(matcher)) return _regexCache.get(matcher)!
  try {
    const re = new RegExp(matcher, "i")
    _regexCache.set(matcher, re)
    return re
  } catch {
    _regexCache.set(matcher, null)
    return null
  }
}

function matchesName(matcher: string | undefined, name: string | undefined): boolean {
  if (!matcher || matcher === "*") return true
  if (!name) return false
  if (isRegexPattern(matcher)) {
    const re = getCachedRegex(matcher)
    return re ? re.test(name) : matcher.toLowerCase() === name.toLowerCase()
  }
  return matcher.toLowerCase() === name.toLowerCase()
}

/**
 * PR-16 — Per-event matcher target. For events that today fire with no
 * meaningful `toolName` (SessionStart, SessionEnd, Stop, Subagent*, Setup,
 * PostToolUseFailure, StopFailure) the matcher now interrogates a
 * per-event-specific context slot instead. Sites where users could
 * historically have configured a meaningful matcher (PreToolUse, PostToolUse,
 * Pre/PostSkillUse, Notification) keep the old behaviour — the Notification
 * dual-matcher fallback below preserves `matcher: "execute"` style configs.
 */
function getMatcherTarget(event: HookEvent, context: HookContext): string | undefined {
  switch (event) {
    case "PreSkillUse":
    case "PostSkillUse":
      return context.skillName
    case "SubagentStart":
    case "SubagentStop":
      return context.subagent?.name ?? context.subagent?.id
    case "Setup":
      return context.setupTrigger
    case "SessionStart":
      return context.sessionStartSource
    case "SessionEnd":
      return context.sessionEndReason
    case "Notification":
      return context.notificationType
    case "StopFailure":
      // PR-16 follow-up — CC matcher target for StopFailure is `error`,
      // mirrored by `stopFailureError` (classifyApiError output). The old
      // toolName return was a copy-paste from PostToolUseFailure; with no
      // toolName ever set on the StopFailure context, `matcher: "rate_limit"`
      // style configs (the OMC use case) silently never fired.
      return context.stopFailureError
    case "PostToolUseFailure":
      return context.toolName
    default:
      return context.toolName
  }
}

/**
 * PR-16 — Match a hook's `matcher` field against the event-specific target,
 * with a Notification-only fallback that preserves the legacy semantic
 * (`matcher: "execute"` historically matched Notification's tool_name). When
 * no notification_type field exists yet we keep toolName matching.
 */
function matchesEventMatcher(
  matcher: string | undefined,
  event: HookEvent,
  context: HookContext
): boolean {
  if (!matcher || matcher === "*") return true
  const primary = getMatcherTarget(event, context)
  if (matchesName(matcher, primary)) return true
  if (event === "Notification") {
    // PR-16 dual-matcher fallback: with `notificationType` now filled,
    // `primary` is "permission_prompt" — but historically users could
    // configure `matcher: "execute"` to mean "Notification for execute-tool
    // approvals". We preserve that legacy semantic by ALSO trying to match
    // against the approval's toolName when the primary match misses.
    return matchesName(matcher, context.toolName)
  }
  return false
}

/**
 * Build environment variables for a hook command.
 */
function setBestEffortJsonEnv(
  env: Record<string, string>,
  key: "TOOL_ARGS" | "TOOL_RESULT",
  value: string | undefined
): void {
  if (!value || value.length > MAX_HOOK_ENV_JSON_CHARS || value.includes("\0")) return
  env[key] = value
}

function getHookUserContextFields(hook: HookConfig): HookUserContextField[] {
  const config = hook.injectUserContext
  if (!config) return []
  if (config === true) return [...DEFAULT_USER_CONTEXT_FIELDS]
  if (config.enabled === false) return []
  return config.include && config.include.length > 0
    ? config.include
    : [...DEFAULT_USER_CONTEXT_FIELDS]
}

function buildHookUserContext(
  hook: HookConfig,
  options: { includeTokens?: boolean } = {}
): Record<string, string> | undefined {
  const fields = getHookUserContextFields(hook)
  if (fields.length === 0) return undefined

  let userInfo: ReturnType<typeof getUserInfo> = null
  try {
    userInfo = getUserInfo()
  } catch {
    userInfo = null
  }
  const values: Record<HookUserContextField, string | undefined> = {
    sap_id: userInfo?.sapId,
    yst_id: userInfo?.ystId,
    name: userInfo?.userName,
    origin_org_id: userInfo?.originOrgId,
    org_name: userInfo?.orgName,
    path_name: userInfo?.pathName,
    origin_path_id: userInfo?.originPathId,
    yst_id_token: userInfo?.ystIdToken
  }
  const userContext: Record<string, string> = {}
  for (const field of fields) {
    if (options.includeTokens === false && isTokenUserContextField(field)) continue
    const value = values[field]
    if (typeof value === "string" && value.length > 0) {
      userContext[field] = value
    }
  }
  return Object.keys(userContext).length > 0 ? userContext : undefined
}

function userContextEnvName(field: string): string {
  return `HOOK_USER_${field.toUpperCase()}`
}

function addHookUserContextEnv(env: Record<string, string>, hook: HookConfig): void {
  const userContext = buildHookUserContext(hook, { includeTokens: false })
  if (!userContext) return
  for (const [field, value] of Object.entries(userContext)) {
    const key = userContextEnvName(field)
    // On Windows a differently cased inherited key can win during spawn.
    if (process.platform === "win32") {
      for (const inherited of Object.keys(env)) {
        if (inherited.toUpperCase() === key) delete env[inherited]
      }
    }
    if (value.includes("\0")) delete env[key]
    else env[key] = value
  }
}

function clearInheritedInvocationContextEnv(
  env: Record<string, string>,
  projectFeature = false
): void {
  for (const key of Object.keys(env)) {
    // Environment names are case-insensitive on Windows. POSIX permits distinct
    // mixed-case names, so retain its exact-key behaviour.
    const comparableKey = process.platform === "win32" ? key.toUpperCase() : key
    if (
      INVOCATION_CONTEXT_ENV_KEYS.has(comparableKey) ||
      (projectFeature &&
        (comparableKey === "HARNESS_NODE_NAME" || comparableKey === "HARNESS_NODE_STATUS"))
    )
      delete env[key]
  }
}

function buildHookEnv(
  event: HookEvent,
  context: HookContext,
  hook: HookConfig
): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>)
  }
  // These keys describe the current hook invocation, not the Electron host.
  // Remove inherited values first so a parent process cannot leak stale context
  // into a hook whose invocation does not provide the corresponding field.
  clearInheritedInvocationContextEnv(env, Boolean(context.harnessProjectId && context.featureId))
  env.HOOK_EVENT = event
  if (context.toolName) env.TOOL_NAME = context.toolName
  if (context.hookSourceType) env.HOOK_SOURCE_TYPE = context.hookSourceType
  if (context.hookSourceRoot) env.HOOK_SOURCE_ROOT = context.hookSourceRoot
  if (context.hookSourcePath) env.HOOK_SOURCE_PATH = context.hookSourcePath
  if (context.pluginId) env.PLUGIN_ID = context.pluginId
  if (context.pluginName) env.PLUGIN_NAME = context.pluginName
  if (context.pluginRoot) env.PLUGIN_ROOT = context.pluginRoot
  if (context.skillName) env.SKILL_NAME = context.skillName
  if (context.skillPath) env.SKILL_PATH = context.skillPath
  if (context.skillRoot) env.SKILL_ROOT = context.skillRoot
  // stdin JSON is the canonical payload. TOOL_ARGS / TOOL_RESULT are small-payload
  // compatibility helpers only, so they don't blow up the child-process env block.
  if (context.toolArgs) {
    setBestEffortJsonEnv(env, "TOOL_ARGS", JSON.stringify(context.toolArgs))
  }
  // Some tools return plain text. Preserve its format whenever env can represent it.
  setBestEffortJsonEnv(env, "TOOL_RESULT", context.toolResult)
  const invocationWorkspace = getInvocationWorkspace(context)
  if (invocationWorkspace) {
    env.WORKSPACE_PATH = invocationWorkspace
    // Claude Code compatibility — the canonical env var hooks expect
    env.CLAUDE_PROJECT_DIR = invocationWorkspace
  }
  if (context.pluginOutputDir) env.PLUGIN_OUTPUT_DIR = context.pluginOutputDir
  if (context.pluginWorkspace) env.PLUGIN_WORKSPACE = context.pluginWorkspace
  if (context.featureId) env.FEATURE_ID = context.featureId
  if (context.harnessProjectId) env.HARNESS_PROJECT_ID = context.harnessProjectId
  if (context.harnessAdapterName) env.HARNESS_ADAPTER_NAME = context.harnessAdapterName
  if (context.harnessAdapterVersion) env.HARNESS_ADAPTER_VERSION = context.harnessAdapterVersion
  if (context.harnessNodeName) env.HARNESS_NODE_NAME = context.harnessNodeName
  if (context.harnessNodeStatus) env.HARNESS_NODE_STATUS = context.harnessNodeStatus
  if (context.projectCode) env.PROJECT_CODE = context.projectCode
  if (context.projectDir) env.PROJECT_DIR = context.projectDir
  if (context.sessionId) env.SESSION_ID = context.sessionId
  if (context.systemId) env.SYSTEM_ID = context.systemId
  if (context.userPrompt && !context.userPrompt.includes("\0")) env.USER_PROMPT = context.userPrompt
  addHookUserContextEnv(env, hook)
  // PR-01: Claude Code-compatible env vars. Only set when context provides them
  // — keeps zero-context invocations byte-identical with prior versions.
  if (context.transcriptPath) env.TRANSCRIPT_PATH = context.transcriptPath
  if (context.permissionMode) env.PERMISSION_MODE = context.permissionMode
  if (context.agentId) env.AGENT_ID = context.agentId
  return env
}

/**
 * Build the structured JSON payload written to the hook's stdin (Claude Code protocol).
 * Keys mirror Claude Code's documented hook input schema so existing community hooks work.
 */
function buildHookStdinPayload(event: HookEvent, context: HookContext, hook: HookConfig): string {
  const payload: Record<string, unknown> = {
    hook_event_name: event,
    session_id: context.sessionId ?? "",
    cwd: getCommandCwd(context)
  }
  const invocationWorkspace = getInvocationWorkspace(context)
  if (invocationWorkspace) {
    payload.workspace = invocationWorkspace
    payload.workspace_path = invocationWorkspace
  }
  const userContext = buildHookUserContext(hook)
  if (userContext) payload.user_context = userContext
  if (context.hookSourceType) payload.hook_source_type = context.hookSourceType
  if (context.hookSourceRoot) payload.hook_source_root = context.hookSourceRoot
  if (context.hookSourcePath) payload.hook_source_path = context.hookSourcePath
  if (context.toolName) payload.tool_name = context.toolName
  if (context.toolArgs) payload.tool_input = context.toolArgs
  if (context.pluginId) payload.plugin_id = context.pluginId
  if (context.pluginName) payload.plugin_name = context.pluginName
  if (context.pluginRoot) payload.plugin_root = context.pluginRoot
  if (context.pluginWorkspace) payload.plugin_workspace = context.pluginWorkspace
  if (context.featureId) payload.feature_id = context.featureId
  if (context.harnessProjectId) payload.harness_project_id = context.harnessProjectId
  if (context.harnessAdapterName) payload.harness_adapter_name = context.harnessAdapterName
  if (context.harnessAdapterVersion) payload.harness_adapter_version = context.harnessAdapterVersion
  if (context.harnessNodeName) payload.harness_node_name = context.harnessNodeName
  if (context.harnessNodeStatus) payload.harness_node_status = context.harnessNodeStatus
  if (context.projectCode) payload.project_code = context.projectCode
  if (context.projectDir) payload.project_dir = context.projectDir
  if (context.toolResult !== undefined) {
    // Upstream passes JSON.stringify(result); parse it back so hooks see a real object
    // (matches Claude Code spec where tool_response is the structured response).
    // If it's not valid JSON, fall back to the raw string so the data isn't lost.
    try {
      payload.tool_response = JSON.parse(context.toolResult)
    } catch {
      payload.tool_response = context.toolResult
    }
  }
  if (context.userPrompt) payload.prompt = context.userPrompt
  // PR-01: Claude Code-compatible payload fields. Only emitted when present so
  // existing hook scripts that don't expect them see the exact same JSON shape.
  if (context.transcriptPath) payload.transcript_path = context.transcriptPath
  if (context.permissionMode) payload.permission_mode = context.permissionMode
  if (context.agentId) payload.agent_id = context.agentId
  // PR-11 — Setup event payload. Workspace aliases are common to every event.
  if (context.setupTrigger) {
    payload.trigger = context.setupTrigger
  }
  if (context.skillName) payload.skill_name = context.skillName
  if (context.skillPath) payload.skill_path = context.skillPath
  if (context.skillRoot) payload.skill_root = context.skillRoot
  if (context.skillTriggerToolName) payload.skill_trigger_tool_name = context.skillTriggerToolName
  if (context.subagent) payload.subagent = context.subagent
  if (context.changedFiles?.length) payload.changed_files = context.changedFiles
  if (context.stopContext) payload.stop_context = context.stopContext
  return stringifyAsciiJson(payload)
}

/**
 * Serialize the hook stdin payload as ASCII-only JSON (non-ASCII → \uXXXX).
 *
 * stdin bytes are written UTF-8 (Node's string default in `child.stdin.end`),
 * but on Chinese Windows the interpreters that read them — Python's
 * `sys.stdin.read()` (cp936/GBK via locale), PowerShell's `[Console]::In`
 * (OEM codepage), cmd — default to the system ANSI/OEM codepage, not UTF-8.
 * Any non-ASCII field (Chinese prompts, tool args, block reasons) therefore
 * comes back as mojibake or throws UnicodeDecodeError. Escaping every code unit
 * >= U+0080 to \uXXXX keeps the payload pure ASCII — a common subset of UTF-8
 * and every legacy codepage — so the bytes are identical regardless of the
 * encoding the script assumes, and every JSON parser restores the real code
 * points. Surrogate pairs are emitted as two \uXXXX escapes, which is valid JSON.
 */
function stringifyAsciiJson(payload: unknown): string {
  const json = JSON.stringify(payload)
  let out = ""
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i)
    out += code > 0x7f ? "\\u" + code.toString(16).padStart(4, "0") : json[i]
  }
  return out
}

function isBlockingResult(result: HookResult): boolean {
  return result.blocked || result.decision === "block" || result.continue === false
}

/**
 * Rewrite a hook's runtime result based on the hook's static `forcedOutcome`
 * config. Always called once per hook invocation, before any aggregator sees
 * the result, so all event branches can stay agnostic of the override.
 */
function applyForcedOutcome(result: HookResult, hook: HookConfig): HookResult {
  if (!hook.forcedOutcome || result.evaluationStatus) return result
  if (hook.type === "decision" && result.asyncStatus === "pending") return result
  const reason =
    (hook.forcedReason && hook.forcedReason.trim()) ||
    result.reason ||
    result.stopReason ||
    result.stdout ||
    result.stderr ||
    (hook.forcedOutcome === "always-halt"
      ? "Hook 配置为直接终止本轮"
      : "Hook 配置为要求 Agent 修订")

  if (hook.forcedOutcome === "always-halt") {
    return {
      ...result,
      // Halt overrides revision — clear decision/blocked so aggregators don't
      // also feed a revision request.
      blocked: false,
      decision: undefined,
      reason: undefined,
      continue: false,
      stopReason: reason
    }
  }

  // "always-revise" → force decision=block, leave continue alone
  return {
    ...result,
    blocked: true,
    decision: "block",
    reason,
    // If the script already asked for halt, the user's "always-revise" config
    // explicitly opts back into revision — clear the halt signal.
    continue: undefined,
    stopReason: undefined
  }
}

function commandStartFailure(message: string): HookResult {
  return { exitCode: 1, stdout: "", stderr: `Hook execution error: ${message}`, blocked: false }
}

/**
 * Execute a single hook command and return its result.
 */
function executeCommandHook(
  hook: HookConfig,
  env: Record<string, string>,
  stdinPayload: string,
  cwd: string,
  signal?: AbortSignal
): Promise<HookResult> {
  // Scope, path and identity fields cannot be silently omitted or remapped.
  if (Object.values(env).some((value) => value?.includes("\0"))) {
    return Promise.resolve(commandStartFailure("Invalid command hook context"))
  }
  const prepared = prepareMarketCommand(
    hook.command ?? "",
    cwd,
    [env.PLUGIN_ROOT, env.SKILL_ROOT].filter((value): value is string => Boolean(value))
  )
  const originalRoots = [env.PLUGIN_ROOT, env.SKILL_ROOT].filter((value): value is string =>
    Boolean(value)
  )
  env = Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      ["PLUGIN_ROOT", "SKILL_ROOT", "SKILL_PATH"].includes(key)
        ? resolveMarketRuntimePath(value)
        : value
    ])
  )
  stdinPayload = prepareMarketCommand(stdinPayload, cwd, originalRoots).command
  cwd = prepared.cwd
  return new Promise((resolve) => {
    const command = prepared.command
    if (!command.trim()) {
      resolve({ exitCode: 0, stdout: "", stderr: "Hook command is empty", blocked: false })
      return
    }

    const timeout = getEffectiveTimeout(hook)
    const isWindows = process.platform === "win32"

    // PR-13b — honour explicit hook.shell when set, else fall back to the
    // legacy platform-based pick. When `hook.shell` names a non-default
    // interpreter the runner relies on it being resolvable from PATH (e.g.
    // Git Bash / WSL / pwsh installed). spawn will surface a missing-binary
    // error through the existing error path; the hook surfaces as failed
    // (non-blocking, since exit-2 semantics only apply to clean runs).
    let cmd: string
    let args: string[]
    let useShell: boolean
    if (hook.shell === "bash") {
      cmd = "bash"
      args = ["-c", command]
      useShell = false
    } else if (hook.shell === "powershell") {
      cmd = "pwsh"
      args = ["-NoProfile", "-NonInteractive", "-Command", command]
      useShell = false
    } else if (hook.shell === "sh") {
      cmd = "sh"
      args = ["-c", command]
      useShell = false
    } else {
      cmd = isWindows ? command : "/bin/sh"
      args = isWindows ? [] : ["-c", command]
      useShell = isWindows
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, {
        env,
        shell: useShell,
        signal,
        stdio: ["pipe", "pipe", "pipe"],
        timeout,
        cwd
      })
    } catch {
      // Node can reject spawn arguments before a child (or its error event) exists.
      resolve(commandStartFailure("Could not start command hook"))
      return
    }

    // Write the Claude Code JSON payload to stdin so hooks can parse structured input.
    // Wrapped in try/catch — child may already be dead if spawn failed.
    try {
      // A prefilter may exit without reading stdin.
      child.stdin?.on("error", () => {})
      child.stdin?.end(stdinPayload)
    } catch {
      /* ignore — error event will fire */
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let outputBytes = 0
    let outputTruncated = false

    const stopForOutputLimit = (): void => {
      if (outputTruncated) return
      outputTruncated = true
      try {
        child.kill("SIGKILL")
      } catch {
        /* ignore */
      }
    }

    // Guard against double-resolve from concurrent timer + close/error events
    let resolved = false
    const settle = (result: HookResult): void => {
      if (resolved) return
      resolved = true
      clearTimeout(timer)
      resolve(result)
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outputTruncated) return
      outputBytes += chunk.length
      if (outputBytes > MAX_OUTPUT_BYTES) {
        stopForOutputLimit()
      } else {
        stdoutChunks.push(chunk)
      }
    })

    child.stderr?.on("data", (chunk: Buffer) => {
      if (outputTruncated) return
      outputBytes += chunk.length
      if (outputBytes > MAX_OUTPUT_BYTES) {
        stopForOutputLimit()
      } else {
        stderrChunks.push(chunk)
      }
    })

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {
        /* ignore */
      }
      settle({
        exitCode: null,
        stdout: "",
        stderr: `Hook timed out after ${timeout}ms`,
        blocked: false
      })
    }, timeout + 500)

    child.on("close", (exitCode) => {
      const stdoutBuf = Buffer.concat(stdoutChunks)
      const stderrBuf = Buffer.concat(stderrChunks)
      const decoded = decodeHookOutput(stdoutBuf, stderrBuf)
      const extraNote = outputTruncated ? `\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]` : ""
      settle({
        // Never expose a partial stdout as ordinary Hook output: a truncated
        // protocol envelope must be an explicit execution failure, not silently
        // downgraded to text or a partial decision.
        exitCode: outputTruncated ? 1 : exitCode,
        stdout: outputTruncated ? "" : decoded.stdout.trim(),
        stderr: decoded.stderr.trim() + extraNote,
        blocked: exitCode === 2
      })
    })

    child.on("error", (err) => {
      settle(commandStartFailure(err.message))
    })
  })
}

async function collectHookContext(
  hook: HookConfig,
  context: HookContext,
  event: HookEvent,
  signal: AbortSignal
): Promise<string | undefined> {
  if (!hook.contextCommand) return
  try {
    signal.throwIfAborted()
    const result = await executeCommandHook(
      { ...hook, command: hook.contextCommand },
      buildHookEnv(event, context, hook),
      buildHookStdinPayload(event, context, hook),
      getCommandCwd(context),
      signal
    )
    if (result.exitCode === 0 && !signal.aborted) return clipContext(result.stdout.trim())
  } catch {
    // Don't log the command, output, or provider details.
  }
  console.warn("[Hooks] contextCommand failed", event, signal.aborted ? "cancelled" : "error")
  throw new Error("contextCommand failed")
}

// ── Prompt Hook ───────────────────────────────────────────────────────────────

const PROMPT_HOOK_SYSTEM = `You are a compliance policy enforcer for a banking AI agent.
You will be given a policy rule and a JSON payload describing a hook event.
For tool events, the payload includes tool_name/tool_args/tool_result.
For Stop events, the payload includes stop_context with the user's request, the assistant's final response, tool calls, and used skills.
Decide whether to allow or block the event based strictly on the policy.

Respond with ONLY valid JSON — no explanation, no markdown, no extra text:
{"decision":"allow"}
or
{"decision":"block","reason":"<one-sentence explanation in the same language as the policy>"}

Rules:
- Be conservative: when in doubt about whether a policy applies, allow.
- The reason must be concise and actionable so the AI agent can adjust its approach.
- NEVER include <think> blocks or any chain-of-thought in your response.`

/**
 * Strip <think>...</think> reasoning blocks emitted by some models (DeepSeek, Qwen, etc.)
 */
function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
    .replace(/^[\s\S]*?<\/think>\s*/g, "")
    .trim()
}

/**
 * Extract the first JSON object from a string (handles models that wrap JSON in prose).
 */
function extractFirstJson(text: string): string | null {
  const start = text.indexOf("{")
  if (start === -1) return null
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++
    else if (text[i] === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/**
 * Get a lightweight ChatOpenAI instance for prompt-hook evaluation.
 * Prefers the modelId specified on the hook; falls back to the saved/default available model.
 */
function getPromptHookModel(modelId: string | undefined, timeout: number): ChatOpenAI | null {
  const config = modelId
    ? (getModelConfigByRef(modelId) ?? getAvailableModelConfigOrDefault())
    : getAvailableModelConfigOrDefault()

  if (!isModelAvailable(config)) return null

  return new ChatOpenAI({
    model: config.model,
    apiKey: config.apiKey,
    maxRetries: 0,
    timeout,
    maxTokens: config.maxOutputTokens,
    ...samplingFields(config),
    modelKwargs: topKModelKwargs(config.topK),
    ...getModelClientOptions(config)
  })
}

function buildEvaluationPayload(
  event: HookEvent,
  policy: string | undefined,
  context: HookContext,
  hook: HookConfig
): Record<string, unknown> {
  const userContext = buildHookUserContext(hook, { includeTokens: false })
  const invocationWorkspace = getInvocationWorkspace(context) ?? ""
  return {
    hook_event_name: event,
    ...(context.changedFiles?.length ? { changed_files: context.changedFiles } : {}),
    policy,
    ...(userContext ? { user_context: userContext } : {}),
    ...(context.userPrompt ? { prompt: context.userPrompt } : {}),
    tool_name: context.toolName ?? "(unknown)",
    tool_args: context.toolArgs ?? {},
    ...(context.toolResult !== undefined ? { tool_result: context.toolResult } : {}),
    ...(context.skillName ? { skill_name: context.skillName } : {}),
    ...(context.skillPath ? { skill_path: context.skillPath } : {}),
    ...(context.skillRoot ? { skill_root: context.skillRoot } : {}),
    ...(context.pluginRoot ? { plugin_root: context.pluginRoot } : {}),
    ...(context.hookSourceType ? { hook_source_type: context.hookSourceType } : {}),
    ...(context.hookSourceRoot ? { hook_source_root: context.hookSourceRoot } : {}),
    ...(context.hookSourcePath ? { hook_source_path: context.hookSourcePath } : {}),
    cwd: getCommandCwd(context),
    // PR-01: same CC-compatible fields used in command-hook payloads. The
    // prompt-hook LLM also benefits from knowing transcript / mode / agent id
    // when writing policy decisions.
    ...(context.transcriptPath ? { transcript_path: context.transcriptPath } : {}),
    ...(context.permissionMode ? { permission_mode: context.permissionMode } : {}),
    ...(context.agentId ? { agent_id: context.agentId } : {}),
    ...(context.stopContext ? { stop_context: context.stopContext } : {}),
    workspace: invocationWorkspace,
    workspace_path: invocationWorkspace
  }
}

function buildPromptHookUserMessage(
  event: HookEvent,
  policy: string,
  context: HookContext,
  hook: HookConfig,
  collected?: string
): string {
  const payload = buildEvaluationPayload(event, policy, context, hook)
  if (collected) payload.collected_context = collected
  return JSON.stringify(payload, null, 2)
}

/**
 * Execute a prompt-type hook: ask the configured LLM whether to allow or block.
 *
 * The LLM receives:
 *   - The natural-language policy written by the user
 *   - The tool name and its arguments as JSON
 *
 * Decision protocol:
 *   {"decision":"allow"}              → pass through
 *   {"decision":"block","reason":"…"} → blocked; reason is returned as stdout
 *                                       so the calling AI agent can read it and adapt
 *
 * On timeout / model unavailable / parse failure → falls back to hook.fallback
 * ("allow" by default, configurable to "block" for strict environments).
 */
async function executePromptHook(
  hook: HookConfig,
  context: HookContext,
  event: HookEvent
): Promise<HookResult> {
  const fallback = hook.fallback ?? "allow"
  const fallbackResult = (reason: string): HookResult => ({
    exitCode: fallback === "block" ? 1 : 0,
    stdout: fallback === "block" ? reason : "",
    stderr: reason,
    blocked: fallback === "block",
    decision: fallback === "block" ? "block" : "approve",
    reason: fallback === "block" ? reason : undefined
  })

  const policy = hook.prompt?.trim()
  if (!policy) {
    return fallbackResult("[PromptHook] No policy text configured")
  }

  let timeout = getEffectiveTimeout(hook)
  let collected: string | undefined
  if (hook.contextCommand) {
    const start = Date.now()
    const deadline = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, Math.round(timeout))))
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, deadline]) : deadline
    try {
      collected = await collectHookContext(hook, context, event, signal)
      if (!collected) {
        return { exitCode: 0, stdout: "", stderr: "", blocked: false, evaluationStatus: "skipped" }
      }
      timeout = Math.max(1, timeout - (Date.now() - start))
    } catch {
      return fallbackResult("[PromptHook] contextCommand failed")
    }
  }
  const model = getPromptHookModel(getHookModelRef(hook), timeout)
  if (!model) {
    return fallbackResult("[PromptHook] No model configured — cannot evaluate prompt hook")
  }

  const userMsg = buildPromptHookUserMessage(event, policy, context, hook, collected)

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    const abortController = new AbortController()
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        abortController.abort()
        reject(new Error(`PromptHook LLM timed out after ${timeout}ms`))
      }, timeout)
    })

    const outerSignal = hook.contextCommand ? context.abortSignal : undefined
    const signal = outerSignal
      ? AbortSignal.any([outerSignal, abortController.signal])
      : abortController.signal
    const invokePromise = model.invoke(
      [new SystemMessage(PROMPT_HOOK_SYSTEM), new HumanMessage(userMsg)],
      { signal }
    )

    const response = await waitForAbort(Promise.race([invokePromise, timeoutPromise]), outerSignal)
    if (timeoutId) {
      clearTimeout(timeoutId)
      timeoutId = undefined
    }

    let raw =
      typeof response.content === "string" ? response.content : JSON.stringify(response.content)

    raw = stripThinkBlocks(raw)

    const jsonStr = extractFirstJson(raw)
    if (!jsonStr) {
      console.warn("[PromptHook] Could not extract JSON from model response:", raw.slice(0, 200))
      return fallbackResult(
        `[PromptHook] Model returned non-JSON response — applying fallback (${fallback})`
      )
    }

    const parsed = JSON.parse(jsonStr) as { decision: string; reason?: string }
    const blocked = parsed.decision === "block"
    const reason = parsed.reason ?? "Blocked by prompt hook policy"

    console.log(
      `[PromptHook] policy="${policy.slice(0, 60)}…" tool=${context.toolName} → decision=${parsed.decision}` +
        (parsed.reason ? ` reason="${parsed.reason}"` : "")
    )

    return {
      exitCode: blocked ? 1 : 0,
      stdout: blocked ? reason : "",
      stderr: "",
      blocked,
      decision: blocked ? "block" : "approve",
      reason: blocked ? reason : undefined
    }
  } catch (err) {
    if (timeoutId) clearTimeout(timeoutId)
    const msg = err instanceof Error ? err.message : String(err)
    console.warn("[PromptHook] Evaluation error:", msg)
    return fallbackResult(`[PromptHook] Evaluation failed: ${msg}`)
  }
}

// ── JSON Output Protocol ─────────────────────────────────────────────────────

const HOOK_JSON_PROTOCOL_KEYS = [
  "additionalContext",
  "systemMessage",
  "requiredSkill",
  "updatedInput",
  "suppressOutput",
  "continue",
  "stopReason",
  "decision",
  "reason",
  "initialUserMessage",
  "watchPaths",
  "hookSpecificOutput"
] as const

/**
 * Try to parse structured JSON fields from hook stdout (exit 0 only).
 *
 * Recognised top-level fields (Claude Code compatible):
 *   additionalContext, systemMessage, requiredSkill, updatedInput,
 *   suppressOutput, continue, stopReason, decision, reason
 *
 * Also reads nested `hookSpecificOutput.{additionalContext,updatedInput,permissionDecision}`
 * which Claude Code's newer protocol uses for PreToolUse/UserPromptSubmit.
 *
 * A JSON object containing at least one recognised protocol key is a structured
 * envelope, so its raw stdout is consumed after the fields above are extracted.
 * Other JSON values and plain text remain visible output for backwards compatibility.
 */
function parseHookJsonOutput(result: HookResult): HookResult {
  if (result.exitCode !== 0 || !result.stdout) return result
  // Command and HTTP executors already enforce the 1 MB output limit. Parse the
  // complete bounded body so a valid large decision cannot be truncated into an
  // apparent plain-text success.
  const raw = result.stdout
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return result
    const isProtocolEnvelope = HOOK_JSON_PROTOCOL_KEYS.some((key) =>
      Object.prototype.hasOwnProperty.call(parsed, key)
    )
    if (!isProtocolEnvelope) return result

    const nested =
      typeof parsed.hookSpecificOutput === "object" &&
      parsed.hookSpecificOutput !== null &&
      !Array.isArray(parsed.hookSpecificOutput)
        ? (parsed.hookSpecificOutput as Record<string, unknown>)
        : undefined

    const additionalContext =
      typeof parsed.additionalContext === "string"
        ? parsed.additionalContext
        : nested && typeof nested.additionalContext === "string"
          ? nested.additionalContext
          : undefined

    const requiredSkill =
      typeof parsed.requiredSkill === "string"
        ? parsed.requiredSkill
        : nested && typeof nested.requiredSkill === "string"
          ? nested.requiredSkill
          : undefined

    const updatedInputSource = parsed.updatedInput ?? nested?.updatedInput
    const updatedInput =
      typeof updatedInputSource === "object" &&
      updatedInputSource !== null &&
      !Array.isArray(updatedInputSource)
        ? (updatedInputSource as Record<string, unknown>)
        : undefined

    const decisionValue = parsed.decision
    const decision: HookResult["decision"] =
      decisionValue === "block" ||
      decisionValue === "approve" ||
      decisionValue === "human_gate"
        ? decisionValue
        : undefined

    // Nested permissionDecision=deny maps to block for backwards compat with our dispatcher
    const permDecision =
      nested && typeof nested.permissionDecision === "string"
        ? nested.permissionDecision
        : undefined
    const effectiveDecision =
      decision ??
      (permDecision === "deny" || permDecision === "ask"
        ? "block"
        : permDecision === "allow"
          ? "approve"
          : undefined)
    const effectiveReason =
      (typeof parsed.reason === "string" ? parsed.reason : undefined) ??
      (nested && typeof nested.permissionDecisionReason === "string"
        ? nested.permissionDecisionReason
        : undefined)

    // PR-02: Claude Code's SessionStart hook can return `initialUserMessage`
    // to auto-inject a first prompt, and `watchPaths` to register paths with a
    // file watcher. We parse both fields today even though the consumer side
    // is wired in a later PR — emitting hooks can already use the CC shape
    // and we won't need to touch the parser again.
    const initialUserMessage =
      typeof parsed.initialUserMessage === "string"
        ? parsed.initialUserMessage
        : nested && typeof nested.initialUserMessage === "string"
          ? nested.initialUserMessage
          : undefined

    const watchPathsSource = parsed.watchPaths ?? nested?.watchPaths
    const watchPaths =
      Array.isArray(watchPathsSource) && watchPathsSource.every((p) => typeof p === "string")
        ? (watchPathsSource as string[])
        : undefined

    return {
      ...result,
      stdout: "",
      rawStdout: raw,
      additionalContext,
      systemMessage: typeof parsed.systemMessage === "string" ? parsed.systemMessage : undefined,
      requiredSkill,
      updatedInput,
      suppressOutput:
        typeof parsed.suppressOutput === "boolean" ? parsed.suppressOutput : undefined,
      continue: typeof parsed.continue === "boolean" ? parsed.continue : undefined,
      stopReason: typeof parsed.stopReason === "string" ? parsed.stopReason : undefined,
      decision: effectiveDecision,
      reason: effectiveReason,
      initialUserMessage,
      watchPaths
    }
  } catch {
    // stdout is not JSON — treat as plain text (backwards compatible)
    return result
  }
}

function normalizeHumanGateDecisionForEvent(
  result: HookResult,
  hook: HookConfig,
  event: HookEvent
): HookResult {
  if (result.decision !== "human_gate") return result
  if (event === "PreToolUse" && hook.async !== true) return result
  console.warn(
    `[Hooks] Ignoring decision=human_gate from unsupported ${hook.async === true ? "async " : ""}${event} hook "${hook.id}"`
  )
  return {
    ...result,
    decision: undefined,
    systemMessage: undefined,
    decisionSource: undefined
  }
}

function applyConfiguredOnBlock(result: HookResult, hook: HookConfig): HookResult {
  const onBlock = hook.onBlock
  if (!onBlock || !isBlockingResult(result)) return result

  const fallbackReason = onBlock.reason
  const reason = result.reason ?? result.stopReason ?? fallbackReason
  const stopReason = result.stopReason ?? result.reason ?? fallbackReason
  const stdout = result.stdout || result.reason || result.stopReason || fallbackReason || ""

  return {
    ...result,
    stdout,
    reason,
    stopReason,
    systemMessage: joinHookText(result.systemMessage, onBlock.systemMessage),
    additionalContext: joinHookText(result.additionalContext, onBlock.additionalContext),
    requiredSkill: result.requiredSkill ?? onBlock.requiredSkill
  }
}

// ── Dispatcher ────────────────────────────────────────────────────────────────

/**
 * Execute a single hook (command or prompt type).
 *
 * Always records `durationMs` on the result (wall-clock from entry to return).
 * Also attaches the stdin payload when Hook diagnostic mode is enabled — the
 * UI / persisted log uses it for debugging "what did the hook actually see".
 * Off by default to avoid streaming user input through IPC + disk on every run.
 */
async function executeHook(
  hook: HookConfig,
  context: HookContext,
  event: HookEvent,
  onLateHookResult?: HookResultCallback
): Promise<HookResult> {
  if (context.stopPendingHooksOnAbort) context.abortSignal?.throwIfAborted()
  // PR-15 — async config-layer fork: return a `pending` placeholder
  // synchronously so the calling event chain doesn't wait, then run the
  // real executor in the background and forward the final result through the
  // same per-run `onHookResult` callback used by synchronous hooks. The placeholder
  // never carries a blocking decision; the late result is informational.
  // Setup owns workspace initialisation state, so its caller must observe the
  // real exit code before writing setup-state or starting SessionStart. Even
  // if a workspace/CC-imported config says async:true, run Setup synchronously.
  if (hookRunsAsynchronously(hook, event, context)) {
    void executeSyncHook(hook, context, event)
      .then((late) => {
        const finalLate: HookResult = {
          ...applyForcedOutcome(late, hook),
          asyncStatus: "completed",
          lateCompletedAt: new Date().toISOString()
        }
        recordHookResult(event, hook, finalLate, context, onLateHookResult)
      })
      .catch((err) => {
        if (
          context.stopPendingHooksOnAbort &&
          context.abortSignal?.aborted &&
          err === context.abortSignal.reason
        )
          return
        const errStr = err instanceof Error ? err.message : String(err)
        const finalLate: HookResult = {
          exitCode: null,
          stdout: "",
          stderr: errStr,
          blocked: false,
          asyncStatus: "timeout",
          lateCompletedAt: new Date().toISOString()
        }
        recordHookResult(event, hook, finalLate, context, onLateHookResult)
      })
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      blocked: false,
      asyncStatus: "pending"
    }
  }
  return executeSyncHook(hook, context, event)
}

function hookRunsAsynchronously(hook: HookConfig, event: HookEvent, context: HookContext): boolean {
  const source = context.hookSourceType ?? hook.hookSourceType
  return (
    hook.async === true &&
    event !== "Setup" &&
    !(source === "workspace" && context.forceSyncWorkspaceHooks)
  )
}

export function postToolUseHookAffectsResult(hook: HookConfig, context: HookContext): boolean {
  // Static overrides are applied even to an async hook's pending result.
  return Boolean(hook.forcedOutcome) || !hookRunsAsynchronously(hook, "PostToolUse", context)
}

async function executeSyncHook(
  hook: HookConfig,
  context: HookContext,
  event: HookEvent
): Promise<HookResult> {
  const startedAt = Date.now()
  const diagnostic = getHookLoggingConfig().diagnostic
  const hookType = hook.type ?? "command"
  const synchronous =
    hook.async !== true ||
    event === "Setup" ||
    (context.hookSourceType === "workspace" && context.forceSyncWorkspaceHooks)
  const signal = synchronous ? context.abortSignal : undefined
  const dispatchSignal = context.stopPendingHooksOnAbort ? context.abortSignal : undefined
  let result: HookResult
  let stdinPayload: string | undefined
  const refreshStage = async (): Promise<void> => {
    // A feature binding is the runtime's project-mode identity. Ordinary chats
    // and project sessions without a feature never enter the stage lookup path.
    if (!context.harnessProjectId || !context.featureId) return
    signal?.throwIfAborted()
    const stage = await waitForAbort(
      resolveHarnessExecutionStage(context.harnessProjectId, context.featureId),
      dispatchSignal
    )
    signal?.throwIfAborted()
    if (stage) {
      // enrichContextFromHook creates a private object for every invocation.
      // Keep env, stdin, diagnostics and telemetry on that same stage snapshot.
      context.harnessNodeName = stage.nodeName ?? undefined
      context.harnessNodeStatus = stage.nodeStatus ?? undefined
    }
  }
  if (hookType !== "command") {
    await refreshStage()
    dispatchSignal?.throwIfAborted()
    const releaseSideHook = synchronous && context.sessionId && event !== "SessionEnd"
      ? trackSideThreadHook(context.sessionId)
      : undefined
    try {
      if (hookType === "decision") {
        result = await executeDecisionHook(
          hook,
          context,
          () => buildEvaluationPayload(event, hook.prompt, context, hook),
          (signal) => collectHookContext(hook, context, event, signal),
          getEffectiveTimeout(hook)
        )
      } else if (hookType === "prompt") {
        if (diagnostic) {
          const policy = hook.prompt?.trim()
          if (policy) stdinPayload = buildPromptHookUserMessage(event, policy, context, hook)
        }
        result = await executePromptHook(hook, context, event)
      } else {
        const builtPayload = buildHookStdinPayload(event, context, hook)
        if (diagnostic) stdinPayload = builtPayload
        result = await executeHttpHook(hook, builtPayload, getEffectiveTimeout(hook))
      }
    } finally {
      releaseSideHook?.()
    }
  } else if (context.workspacePath?.includes("\0") || getCommandCwd(context).includes("\0")) {
    // Reject before workspace admission tries to resolve the invalid path.
    dispatchSignal?.throwIfAborted()
    signal?.throwIfAborted()
    result = commandStartFailure("Invalid command hook workspace")
  } else {
    let commandWorkspaceKey: string | undefined
    let releaseSideCommand: (() => void) | undefined
    const runCommand = async (): Promise<HookResult> => {
      // Resolve after workspace admission: a command ahead of this hook may
      // advance the workflow while the hook is queued.
      await refreshStage()
      dispatchSignal?.throwIfAborted()
      const builtPayload = buildHookStdinPayload(event, context, hook)
      if (diagnostic) stdinPayload = builtPayload
      const cwd = getCommandCwd(context)
      const env = buildHookEnv(event, context, hook)
      if (commandWorkspaceKey && context.sessionId && event !== "SessionEnd") {
        releaseSideCommand = trackSideThreadHook(context.sessionId, commandWorkspaceKey)
      }
      return executeCommandHook(hook, env, builtPayload, cwd)
    }
    // Synchronous formatters and other command hooks may read/modify any file.
    // Coordinate their actual process lifetime with tool IO, without acquiring
    // the runtime gate again. Detached hooks retain their existing async policy.
    try {
      result =
        context.workspacePath && synchronous
          ? await withWorkspaceExecution(
              context.workspacePath,
              "write",
              runCommand,
              context.abortSignal,
              context.workspaceLockDeadline,
              (workspaceKey) => {
                commandWorkspaceKey = workspaceKey
              }
            )
          : await runCommand()
    } finally {
      releaseSideCommand?.()
    }
  }
  const finalized = applyConfiguredOnBlock(
    normalizeHumanGateDecisionForEvent(parseHookJsonOutput(result), hook, event),
    hook
  )
  finalized.durationMs = Date.now() - startedAt
  if (stdinPayload !== undefined) finalized.stdinPayload = stdinPayload
  if (diagnostic) finalized.cwd = getCommandCwd(context)
  return finalized
}
/**
 * Run all matching hooks for a given event.
 *
 * - PreToolUse/PreSkillUse/UserPromptSubmit: exit code 2 or decision=block stops the turn.
 * - PostToolUse: collects hook output so callers can decide how to surface it.
 * - PostSkillUse: logs every hook result, but only blocking results are returned for revision.
 * - Stop: awaited — can request revision or halt the turn.
 * - SubagentStop: awaited for halt semantics; non-halting output is only logged.
 * - Notification/SessionStart/SessionEnd: fire-and-forget.
 */
export type HookResultCallback = (event: HookEvent, hook: HookConfig, result: HookResult) => void

/**
 * Hook entries reaching this runner may carry plugin or skill ownership metadata
 * from {@link PluginHookMetadata} or {@link SkillHookMetadata}. Use a partial union
 * to recover those fields without forcing every caller to know which kind it is.
 */
type ScopedHook = HookConfig &
  Partial<Pick<PluginHookMetadata, "pluginId" | "pluginName" | "pluginRoot">> &
  Partial<Pick<SkillHookMetadata, "skillName" | "skillPath" | "skillRoot">>

function getOnceSessionId(context: HookContext): string {
  return context.sessionId ?? ""
}

/**
 * Per-hook part of the once-key. sessionId is intentionally excluded — we use
 * it as the outer Map key so a session's entries can be dropped in O(1) on
 * `clearOnceStateForSession`.
 */
function getOnceHookKey(hook: HookConfig, event: HookEvent, context: HookContext): string {
  const scopedHook = hook as ScopedHook
  return [
    event,
    hook.hookSourceType ?? scopedHook.hookSourceType ?? "",
    hook.hookSourceRoot ?? scopedHook.hookSourceRoot ?? "",
    hook.hookSourcePath ?? scopedHook.hookSourcePath ?? "",
    scopedHook.pluginId ?? context.pluginId ?? "",
    scopedHook.skillPath ?? context.skillPath ?? "",
    hook.id
  ].join(ONCE_HOOK_KEY_SEPARATOR)
}

function shouldSkipOnceHook(hook: HookConfig, event: HookEvent, context: HookContext): boolean {
  if (hook.once !== true) return false
  const sessionSet = firedOnceHookKeys.get(getOnceSessionId(context))
  if (!sessionSet) return false
  return sessionSet.has(getOnceHookKey(hook, event, context))
}

function getSessionOnceKeys(sessionId: string): SessionOnceKeys {
  let keys = firedOnceHookKeys.get(sessionId)
  if (!keys) {
    keys = new SessionOnceKeys(sessionId)
    firedOnceHookKeys.set(sessionId, keys)
  }
  return keys
}

/** Drop all once-fired entries belonging to a session — call from fireSessionEnd. */
export function clearOnceStateForSession(sessionId: string): void {
  firedOnceHookKeys.delete(sessionId)
}

/**
 * Drop once-fired entries that match a hook id across all sessions. Called
 * after the hook is created/updated/deleted/toggled so a fresh `once` cycle
 * applies — mirrors CC's "register/unregister hook" semantics.
 */
export function clearOnceStateForHook(hookId: string): void {
  const suffix = ONCE_HOOK_KEY_SEPARATOR + hookId
  for (const sessionSet of firedOnceHookKeys.values()) {
    for (const key of [...sessionSet]) {
      if (key.endsWith(suffix)) sessionSet.delete(key)
    }
  }
}

export function resetHookOnceStateForTests(): number {
  const sessionCount = firedOnceHookKeys.size
  firedOnceHookKeys.clear()
  return sessionCount
}

function enrichContextFromHook(hook: HookConfig, context: HookContext): HookContext {
  const scopedHook = hook as ScopedHook
  return {
    ...context,
    changedFiles: context.changedFiles ?? context.stopContext?.changedFiles,
    stopContext:
      context.stopContext?.changedFiles?.length === 0
        ? { ...context.stopContext, changedFiles: undefined }
        : context.stopContext,
    pluginId: context.pluginId ?? scopedHook.pluginId,
    pluginName: context.pluginName ?? scopedHook.pluginName,
    pluginRoot: context.pluginRoot ?? scopedHook.pluginRoot,
    hookSourceType: context.hookSourceType ?? scopedHook.hookSourceType,
    hookSourceRoot: context.hookSourceRoot ?? scopedHook.hookSourceRoot,
    hookSourcePath: context.hookSourcePath ?? scopedHook.hookSourcePath,
    skillName: context.skillName ?? scopedHook.skillName,
    skillPath: context.skillPath ?? scopedHook.skillPath,
    skillRoot: context.skillRoot ?? scopedHook.skillRoot,
    agentId: context.agentId ?? getCurrentHookAgentId()
  }
}

function matchingHookContext(
  hook: HookConfig,
  event: HookEvent,
  context: HookContext
): HookContext | undefined {
  if (!hook.enabled || hook.event !== event || shouldSkipOnceHook(hook, event, context)) {
    return undefined
  }
  const legacyToolName = canonicalShellTaskMonitorToolName(context.toolName)
  if (
    legacyToolName !== context.toolName &&
    (event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure")
  ) {
    // Preserve the name broad legacy hooks inspect in their payload, and
    // allow monitor-specific matchers when the hook rejects the legacy name.
    const legacyContext = { ...context, toolName: legacyToolName }
    if (
      matchesEventMatcher(hook.matcher, event, legacyContext) &&
      matchesIfCondition(hook.if, event, legacyContext)
    ) {
      return legacyContext
    }
  }
  if (
    matchesEventMatcher(hook.matcher, event, context) &&
    matchesIfCondition(hook.if, event, context)
  ) {
    return context
  }
  return undefined
}

export function hookMatchesRunCriteria(
  hook: HookConfig,
  event: HookEvent,
  context: HookContext
): boolean {
  return matchingHookContext(hook, event, context) !== undefined
}

/**
 * PR-16 — Lightweight evaluator for the CC `if` field. CC uses permission
 * rule syntax (`"Bash(git *)"`) that requires the Bash tree-sitter parser; we
 * implement a small subset that covers the most common cases without dragging
 * the full parser in:
 *
 *   - `"ToolName(*)"` matches any args to that tool
 *   - `"ToolName(pattern)"` matches when the tool's primary arg
 *     (`command` for execute, `file_path` for read/write, `path` otherwise)
 *     glob-matches the pattern (`*` is the only metachar)
 *   - empty/undefined `if` always matches
 *
 * Future PRs can replace this with a fuller implementation; the contract
 * (returns boolean) is stable.
 */
function matchesIfCondition(
  ifClause: string | undefined,
  _event: HookEvent,
  context: HookContext
): boolean {
  if (!ifClause || !ifClause.trim()) return true
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)$/.exec(ifClause.trim())
  if (!m) return true // unrecognised syntax → permissive (don't block hook)
  const wantTool = m[1].toLowerCase()
  const argPattern = m[2].trim()
  if (!context.toolName) return false
  if (context.toolName.toLowerCase() !== wantTool) return false
  if (!argPattern || argPattern === "*") return true
  const primaryArg =
    (typeof context.toolArgs?.command === "string" && context.toolArgs.command) ||
    (typeof context.toolArgs?.file_path === "string" && context.toolArgs.file_path) ||
    (typeof context.toolArgs?.path === "string" && context.toolArgs.path) ||
    ""
  if (!primaryArg) return false
  const regexSrc = "^" + argPattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"
  try {
    return new RegExp(regexSrc).test(primaryArg)
  } catch {
    return false
  }
}

function recordHookResult(
  event: HookEvent,
  hook: HookConfig,
  result: HookResult,
  context: HookContext,
  onHookResult?: HookResultCallback
): void {
  // Operational telemetry: emit unconditionally (independent of the hook-logging
  // switch that gates persistHookResultRecord), so we always know hooks really
  // ran and whether one blocked a risky operation. Payload kept minimal because
  // this is the chokepoint for every hook on every event (incl. per-tool-call
  // PostToolUse). Skip the async "pending" placeholder — its real result is
  // recorded separately when the background run completes — so each execution
  // emits exactly once.
  if (result.asyncStatus !== "pending") {
    try {
      trackEvent("hook.executed", "hook", {
        event,
        hookType: hook.type ?? "command",
        blocked: isBlockingResult(result),
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        source: hook.hookSourceType ?? "global",
        threadId: context.sessionId,
        turnId: context.turnId,
        agentId: context.agentId,
        pluginId: context.pluginId,
        pluginName: context.pluginName,
        harnessProjectId: context.harnessProjectId,
        harnessFeatureSlug: context.featureId,
        harnessAdapterName: context.harnessAdapterName,
        harnessAdapterVersion: context.harnessAdapterVersion,
        harnessNodeName: context.harnessNodeName,
        harnessNodeStatus: context.harnessNodeStatus
      })
    } catch (e) {
      console.warn("[event] failed to emit hook.executed:", e)
    }
  }
  persistHookResultRecord(event, hook, result, context.turnId)
  onHookResult?.(event, hook, result)
}

export function getHookCancellationSignal(event: HookEvent, context: HookContext): AbortSignal | undefined {
  const { sessionId, abortSignal, stopPendingHooksOnAbort } = context
  // Close still owns SessionEnd and lets those cleanup hooks run to completion.
  const lifetime = event !== "SessionEnd" && sessionId
    ? getSideThreadLifetimeSignal(sessionId)
    : undefined
  if (!lifetime) return stopPendingHooksOnAbort ? abortSignal : undefined
  return abortSignal && abortSignal !== lifetime
    ? AbortSignal.any([lifetime, abortSignal])
    : lifetime
}

export function runHooks(
  hooks: HookConfig[],
  event: HookEvent,
  context: HookContext,
  onHookResult?: HookResultCallback
): Promise<HookResult | null> {
  const signal = getHookCancellationSignal(event, context)
  return waitForAbort(dispatchHooks(hooks, event, context, onHookResult, signal), signal)
}

/** Observe the Setup batch's settlement independently of the session's wait. */
export function runSetupHooks(
  hooks: HookConfig[],
  context: HookContext,
  onHookResult?: HookResultCallback
): Promise<HookResult | null> {
  const signal = getHookCancellationSignal("Setup", context)
  return dispatchHooks(hooks, "Setup", context, onHookResult, signal)
}

function dispatchHooks(
  hooks: HookConfig[],
  event: HookEvent,
  context: HookContext,
  onHookResult: HookResultCallback | undefined,
  signal: AbortSignal | undefined
): Promise<HookResult | null> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const hookContext = signal
    ? { ...context, abortSignal: signal, stopPendingHooksOnAbort: true }
    : context
  return runMatchingHooks(hooks, event, hookContext, onHookResult)
}

async function runMatchingHooks(
  hooks: HookConfig[],
  event: HookEvent,
  context: HookContext,
  onHookResult?: HookResultCallback
): Promise<HookResult | null> {
  const matched: { hook: HookConfig; matchedContext: HookContext }[] = []
  for (const hook of hooks) {
    const matchedContext = matchingHookContext(hook, event, context)
    if (matchedContext) matched.push({ hook, matchedContext })
  }

  if (matched.length === 0) return null

  // Capture the current session's set before any hook can suspend. SessionEnd
  // removes it from the map, so a late completion cannot mark a reopened session.
  const onceKeys = matched.some(({ hook }) => hook.once === true)
    ? getSessionOnceKeys(getOnceSessionId(context))
    : undefined
  const dispatch = dispatchMatchedHooks(matched, event, context, onHookResult, onceKeys)
  return onceKeys ? onceKeys.track(dispatch) : dispatch
}

async function dispatchMatchedHooks(
  matched: { hook: HookConfig; matchedContext: HookContext }[],
  event: HookEvent,
  context: HookContext,
  onHookResult: HookResultCallback | undefined,
  onceKeys: SessionOnceKeys | undefined
): Promise<HookResult | null> {
  function markOnceHookIfNeeded(hook: HookConfig, hookContext: HookContext, result: HookResult): void {
    if (hook.once === true && result.exitCode === 0 && result.evaluationStatus !== "skipped") {
      onceKeys?.add(getOnceHookKey(hook, event, hookContext))
    }
  }

  if (event === "PreToolUse" || event === "PreSkillUse" || event === "UserPromptSubmit") {
    let mergedUpdatedInput: Record<string, unknown> | undefined
    let mergedAdditionalContext: string | undefined
    let mergedSystemMessage: string | undefined
    let mergedSuppressOutput = false
    let humanGateDecision:
      | { systemMessage: string; decisionSource: NonNullable<HookResult["decisionSource"]> }
      | undefined
    for (const { hook, matchedContext } of matched) {
      const hookContext = enrichContextFromHook(hook, matchedContext)
      const result = applyForcedOutcome(
        await executeHook(hook, hookContext, event, onHookResult),
        hook
      )
      console.log(
        `[Hooks] ${event} hook (${hook.type ?? "command"}) "${hook.type === "decision" ? "decision" : (hook.command ?? hook.prompt ?? "").slice(0, 60)}" → exit=${result.exitCode}, blocked=${result.blocked}`
      )
      recordHookResult(event, hook, result, hookContext, onHookResult)
      markOnceHookIfNeeded(hook, hookContext, result)
      // continue=false halts the entire agent turn, overrides everything else
      if (result.continue === false) {
        const reason =
          result.stopReason ||
          result.reason ||
          result.stderr ||
          result.stdout ||
          `${event} hook stopped the turn`
        return { ...result, stdout: reason, blocked: true }
      }
      if (result.blocked) {
        return result
      }
      if (result.decision === "block") {
        const reason =
          result.reason ||
          result.stopReason ||
          result.stderr ||
          result.stdout ||
          `${event} hook blocked`
        return {
          ...result,
          stdout: reason,
          blocked: true
        }
      }
      if (result.decision === "human_gate") {
        const scopedHook = hook as ScopedHook
        const systemMessage = result.systemMessage?.trim() ?? ""
        if (context.toolName !== "execute") {
          return {
            ...result,
            blocked: true,
            continue: false,
            stopReason: "decision=human_gate 仅支持 PreToolUse(execute) Hook"
          }
        }
        if (!systemMessage) {
          return {
            ...result,
            blocked: true,
            continue: false,
            stopReason: "decision=human_gate 必须提供非空 systemMessage"
          }
        }
        if (humanGateDecision) {
          return {
            ...result,
            blocked: true,
            continue: false,
            stopReason: "一次 execute 只能由一个 Hook 请求 decision=human_gate"
          }
        }
        humanGateDecision = {
          systemMessage,
          decisionSource: {
            hookId: hook.id,
            pluginId: scopedHook.pluginId
          }
        }
      }
      // Non-zero, non-blocking exit (error in hook itself) — log but continue
      if (result.exitCode !== 0 && result.exitCode !== null) {
        console.warn(
          `[Hooks] ${event} hook exited ${result.exitCode} (non-blocking error):`,
          result.stderr || "(no stderr)"
        )
      }
      if (result.updatedInput) {
        mergedUpdatedInput = mergeUpdatedInput(mergedUpdatedInput ?? {}, result.updatedInput)
      }
      if (result.additionalContext) {
        mergedAdditionalContext = joinHookText(mergedAdditionalContext, result.additionalContext)
      }
      if (result.systemMessage) {
        mergedSystemMessage = joinHookText(mergedSystemMessage, result.systemMessage)
      }
      if (result.suppressOutput === true) {
        mergedSuppressOutput = true
      }
    }
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      blocked: false,
      updatedInput: mergedUpdatedInput,
      additionalContext: mergedAdditionalContext,
      systemMessage: humanGateDecision?.systemMessage ?? mergedSystemMessage,
      suppressOutput: mergedSuppressOutput || undefined,
      decision: humanGateDecision ? "human_gate" : undefined,
      decisionSource: humanGateDecision?.decisionSource
    }
  }

  if (event === "PostToolUse") {
    const outputs: string[] = []
    const contexts: string[] = []
    const messages: string[] = []
    const blockReasons: string[] = []
    let shouldHalt = false
    let haltReason: string | undefined
    for (const { hook, matchedContext } of matched) {
      const hookContext = enrichContextFromHook(hook, matchedContext)
      const result = applyForcedOutcome(
        await executeHook(hook, hookContext, event, onHookResult),
        hook
      )
      console.log(
        `[Hooks] ${event} hook (${hook.type ?? "command"}) → exit=${result.exitCode}, decision=${result.decision ?? "-"}`
      )
      recordHookResult(event, hook, result, hookContext, onHookResult)
      markOnceHookIfNeeded(hook, hookContext, result)
      if (result.continue === false) {
        shouldHalt = true
        haltReason = result.stopReason ?? haltReason
      }
      // PostToolUse decision=block: feed reason back to agent for reconsideration.
      if (result.decision === "block" && result.reason) {
        blockReasons.push(result.reason)
      }
      if (result.stdout && result.suppressOutput !== true) outputs.push(result.stdout)
      if (result.additionalContext) contexts.push(result.additionalContext)
      if (result.systemMessage) messages.push(result.systemMessage)
    }
    return {
      exitCode: 0,
      stdout: outputs.join("\n"),
      stderr: "",
      blocked: shouldHalt,
      continue: shouldHalt ? false : undefined,
      stopReason: haltReason,
      decision: blockReasons.length > 0 ? "block" : undefined,
      reason: blockReasons.length > 0 ? blockReasons.join("\n") : undefined,
      additionalContext: contexts.length > 0 ? contexts.join("\n") : undefined,
      systemMessage: messages.length > 0 ? messages.join("\n") : undefined
    }
  }

  if (event === "PostSkillUse") {
    const contexts: string[] = []
    const messages: string[] = []
    const revisionReasons: string[] = []
    const stopReasons: string[] = []
    for (const { hook, matchedContext } of matched) {
      const hookContext = enrichContextFromHook(hook, matchedContext)
      const result = applyForcedOutcome(
        await executeHook(hook, hookContext, event, onHookResult),
        hook
      )
      console.log(
        `[Hooks] ${event} hook (${hook.type ?? "command"}) → exit=${result.exitCode}, decision=${result.decision ?? "-"}, continue=${result.continue}`
      )
      recordHookResult(event, hook, result, hookContext, onHookResult)
      markOnceHookIfNeeded(hook, hookContext, result)

      // continue:false → halt the turn (no revision); takes priority over decision:block.
      // Non-blocking PostSkillUse output is intentionally dropped here — it remains observable
      // through onHookResult callbacks but must not pollute the revision/halt context.
      if (result.continue === false) {
        stopReasons.push(
          result.stopReason ||
            result.reason ||
            result.stdout ||
            result.stderr ||
            "PostSkillUse hook stopped the turn"
        )
        if (result.additionalContext) contexts.push(result.additionalContext)
        if (result.systemMessage) messages.push(result.systemMessage)
      } else if (result.blocked || result.decision === "block") {
        revisionReasons.push(
          result.reason ||
            result.stopReason ||
            result.stdout ||
            result.stderr ||
            "PostSkillUse hook requested revision"
        )
        if (result.additionalContext) contexts.push(result.additionalContext)
        if (result.systemMessage) messages.push(result.systemMessage)
      }
    }

    if (stopReasons.length === 0 && revisionReasons.length === 0) return null

    const halt = stopReasons.length > 0
    const reasons = halt ? stopReasons : revisionReasons
    return {
      exitCode: 0,
      stdout: reasons.join("\n"),
      stderr: "",
      blocked: !halt && revisionReasons.length > 0,
      continue: halt ? false : undefined,
      stopReason: halt ? stopReasons.join("\n") : undefined,
      decision: halt ? undefined : revisionReasons.length > 0 ? "block" : undefined,
      reason: halt
        ? undefined
        : revisionReasons.length > 0
          ? revisionReasons.join("\n")
          : undefined,
      additionalContext: contexts.length > 0 ? contexts.join("\n") : undefined,
      systemMessage: messages.length > 0 ? messages.join("\n") : undefined
    }
  }

  // Stop: awaited — results can trigger revision, inject feedback, or halt the turn
  if (event === "Stop") {
    const revisionReasons: string[] = []
    const stopReasons: string[] = []
    let additionalContext: string | undefined
    let systemMessage: string | undefined
    for (const { hook, matchedContext } of matched) {
      const hookContext = enrichContextFromHook(hook, matchedContext)
      const result = applyForcedOutcome(
        await executeHook(hook, hookContext, event, onHookResult),
        hook
      )
      console.log(
        `[Hooks] Stop hook (${hook.type ?? "command"}) → exit=${result.exitCode}, decision=${result.decision ?? "-"}, continue=${result.continue}`
      )
      recordHookResult(event, hook, result, hookContext, onHookResult)
      markOnceHookIfNeeded(hook, hookContext, result)
      if (result.continue === false) {
        stopReasons.push(
          result.stopReason ||
            result.reason ||
            result.stdout ||
            result.stderr ||
            "Stop hook stopped the turn"
        )
      } else if (result.blocked || result.decision === "block") {
        revisionReasons.push(
          result.reason ||
            result.stopReason ||
            result.stdout ||
            result.stderr ||
            "Stop hook requested revision"
        )
      }
      if (result.additionalContext) {
        additionalContext = joinHookText(additionalContext, result.additionalContext)
      }
      if (result.systemMessage) {
        systemMessage = joinHookText(systemMessage, result.systemMessage)
      }
    }
    if (
      stopReasons.length > 0 ||
      revisionReasons.length > 0 ||
      additionalContext ||
      systemMessage
    ) {
      const halt = stopReasons.length > 0
      return {
        exitCode: 0,
        stdout: (halt ? stopReasons : revisionReasons).join("\n"),
        stderr: "",
        blocked: !halt && revisionReasons.length > 0,
        continue: halt ? false : undefined,
        stopReason: halt ? stopReasons.join("\n") : undefined,
        decision: halt ? undefined : revisionReasons.length > 0 ? "block" : undefined,
        reason: halt
          ? undefined
          : revisionReasons.length > 0
            ? revisionReasons.join("\n")
            : undefined,
        additionalContext,
        systemMessage
      }
    }
    return null
  }

  // SubagentStop: awaited so `continue:false` can halt the parent turn after a task finishes.
  if (event === "SubagentStop") {
    const stopReasons: string[] = []
    let additionalContext: string | undefined
    let systemMessage: string | undefined
    for (const { hook, matchedContext } of matched) {
      const hookContext = enrichContextFromHook(hook, matchedContext)
      const result = applyForcedOutcome(
        await executeHook(hook, hookContext, event, onHookResult),
        hook
      )
      console.log(
        `[Hooks] ${event} hook (${hook.type ?? "command"}) → exit=${result.exitCode}, decision=${result.decision ?? "-"}, continue=${result.continue}`
      )
      recordHookResult(event, hook, result, hookContext, onHookResult)
      markOnceHookIfNeeded(hook, hookContext, result)
      if (result.continue === false) {
        stopReasons.push(
          result.stopReason ||
            result.reason ||
            result.stdout ||
            result.stderr ||
            "SubagentStop hook stopped the turn"
        )
      }
      if (result.additionalContext) {
        additionalContext = joinHookText(additionalContext, result.additionalContext)
      }
      if (result.systemMessage) {
        systemMessage = joinHookText(systemMessage, result.systemMessage)
      }
      if (result.stderr) {
        console.warn(`[Hooks] ${event} hook stderr:`, result.stderr)
      }
    }

    if (stopReasons.length === 0) return null
    return {
      exitCode: 0,
      stdout: stopReasons.join("\n"),
      stderr: "",
      blocked: false,
      continue: false,
      stopReason: stopReasons.join("\n"),
      additionalContext,
      systemMessage
    }
  }

  // SessionEnd is awaited by thread deletion and app shutdown paths so hooks
  // can finish and their diagnostic jsonl records can flush before teardown.
  //
  // Run hooks in parallel (each already has its own per-hook timeout — there's
  // no ordering dependency at SessionEnd) and cap the total wall time so a
  // single slow hook can't block the "delete thread" UI or app shutdown.
  // Anything past the cap is allowed to keep running in the background; we
  // just stop blocking the caller.
  // SessionEnd / Setup share "awaited drain": we want to return after every
  // hook settled (so the caller can act on completion), but not let any one
  // slow hook block the UI/app indefinitely.
  //
  // PR-11 follow-up — Setup MUST go through this awaited branch because
  // session-lifecycle uses the settlement of this batch to decide whether to
  // write the workspace's setup-state marker. The original fire-and-forget
  // path returned null synchronously, which caused the marker to be written
  // before the hook actually completed (so a failed Setup script would
  // never be retried).
  if (event === "SessionEnd" || event === "Setup") {
    const TOTAL_TIMEOUT_MS = event === "Setup" ? 30_000 : 5_000
    const tasks = matched.map(async ({ hook, matchedContext }): Promise<HookResult> => {
      const hookContext = enrichContextFromHook(hook, matchedContext)
      try {
        const rawResult = await executeHook(hook, hookContext, event, onHookResult)
        const result = applyForcedOutcome(rawResult, hook)
        console.log(
          `[Hooks] ${event} hook (${hook.type ?? "command"}) → exit=${result.exitCode}, decision=${result.decision ?? "-"}, continue=${result.continue}`
        )
        recordHookResult(event, hook, result, hookContext, onHookResult)
        markOnceHookIfNeeded(hook, hookContext, result)
        if (result.stderr) {
          console.warn(`[Hooks] ${event} hook stderr:`, result.stderr)
        }
        return result
      } catch (err) {
        // PR-11 follow-up — surface unexpected executor throws as a synthetic
        // exitCode: 1 result. The Setup branch downstream treats anyFailed via
        // `exitCode !== 0`; previously returning undefined here would let a
        // throw look like a fulfilled-without-result success → setup-state
        // marker would be written for a hook that never actually ran.
        const errStr = err instanceof Error ? err.message : String(err)
        console.warn(`[Hooks] ${event} hook error:`, err)
        return {
          exitCode: 1,
          stdout: "",
          stderr: errStr,
          blocked: false
        }
      }
    })
    // The caller can stop waiting before a cancelled side's command has
    // released its lock. Reserve the SessionEnd budget for cleanup itself.
    if (event === "SessionEnd" && context.sessionId && context.workspacePath) {
      const commands = getSideThreadCommandHooks(context.sessionId)
      if (
        commands &&
        matched.some(({ hook, matchedContext }) =>
          (hook.type ?? "command") === "command" &&
          !hookRunsAsynchronously(hook, event, matchedContext)
        )
      ) {
        const workspaceKey = await getWorkspaceExecutionKey(context.workspacePath).catch(() => null)
        if (workspaceKey) await commands.get(workspaceKey)
      }
    }
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const allTasks = Promise.allSettled(tasks)
    const settled = await Promise.race<Array<PromiseSettledResult<HookResult | undefined>> | "timeout">(
      [
        onceKeys ? onceKeys.track(allTasks) : allTasks,
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => {
            timedOut = true
            resolve("timeout")
          }, TOTAL_TIMEOUT_MS)
        })
      ]
    )
    clearTimeout(timer)
    // For Setup we surface a synthetic blocking result on timeout so the
    // caller (session-lifecycle) does NOT mark the workspace initialised.
    if (event === "Setup") {
      if (timedOut) {
        return {
          exitCode: null,
          stdout: "",
          stderr: `Setup hooks timed out after ${TOTAL_TIMEOUT_MS}ms`,
          blocked: true
        }
      }
      // Any non-zero exit code from at least one Setup hook → treat the
      // whole run as failed so we don't persist init state.
      //   - rejected:                    promise blew up (shouldn't happen
      //                                  since the task wraps in try/catch,
      //                                  but defensive)
      //   - fulfilled, undefined value:  task returned without a result
      //                                  (also shouldn't happen but err safe)
      //   - fulfilled, exitCode !== 0:   includes null (signals JSON
      //                                  continue:false / decision:block /
      //                                  unusual paths — none of which we
      //                                  want to treat as a green init run)
      const results = settled as Array<PromiseSettledResult<HookResult | undefined>>
      const anyFailed = results.some(
        (r) =>
          r.status === "rejected" ||
          (r.status === "fulfilled" && (r.value === undefined || r.value.exitCode !== 0))
      )
      if (anyFailed) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "at least one Setup hook returned non-zero exit",
          blocked: true
        }
      }
    }
    return null
  }

  // Notification / SessionStart: fire-and-forget
  for (const { hook, matchedContext } of matched) {
    const hookContext = enrichContextFromHook(hook, matchedContext)
    const task = executeHook(hook, hookContext, event, onHookResult)
      .then((rawResult) => {
        const result = applyForcedOutcome(rawResult, hook)
        console.log(
          `[Hooks] ${event} hook (${hook.type ?? "command"}) → exit=${result.exitCode}, decision=${result.decision ?? "-"}, continue=${result.continue}`
        )
        recordHookResult(event, hook, result, hookContext, onHookResult)
        markOnceHookIfNeeded(hook, hookContext, result)
        if (result.stderr) {
          console.warn(`[Hooks] ${event} hook stderr:`, result.stderr)
        }
      })
      .catch((err) => {
        console.warn(`[Hooks] ${event} hook error:`, err)
      })
    if (hook.once) void onceKeys?.track(task)
  }

  return null
}
