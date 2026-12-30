import {
  decodeMarketContent,
  findProtectedMarketRoot,
  findProtectedMarketRootAsync,
  prepareMarketCommand,
  resolveMarketRuntimePath,
  MARKET_CONTENT_DENIED
} from "../services/market-content"
import { getCustomSkillsDir, getPlugins } from "../storage"
import { builtinPython, commandPluginRoot, pluginEnv, pluginPythonMode, type PluginPython } from "../plugins/python"
import { findWindowsReservedName } from "../../shared/windows-device-path"
import { foregroundCommandCall, observedProcessExits } from "./foreground-command-evidence"
/**
 * LocalSandbox: Execute shell commands locally on the host machine.
 *
 * Extends FilesystemBackend with command execution capability.
 * Commands run in the workspace directory with configurable timeout and output limits.
 *
 * Security note: ordinary runtimes rely on the human-in-the-loop middleware and
 * configured OS sandbox. Dynamic-workflow linked worktrees always install their
 * file-root and Git guard; an available OS sandbox is additional defense in depth,
 * not a prerequisite for using the independent checkout.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { waitForAbort } from "../utils/wait-for-abort"
import { runDetachedToolWork } from "./tool-admission"
import { spawn, execFile, type ChildProcess } from "node:child_process"
import type { Duplex, Readable } from "node:stream"
import { createHash, randomUUID } from "node:crypto"
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  realpathSync,
  type BigIntStats,
  type ReadStream
} from "node:fs"
import fs from "node:fs/promises"
import { workspaceFile } from "../hooks/changed-files"
import path from "node:path"
import { promisify } from "node:util"
import {
  FilesystemBackend,
  type EditResult,
  type WriteResult,
  type ExecuteResponse,
  type SandboxBackendProtocol,
  type GrepMatch,
  type FileInfo,
  type FileUploadResponse,
  type FileDownloadResponse,
  type FileOperationError
} from "deepagents"
import fg from "fast-glob"
import * as iconv from "iconv-lite"
import * as chardet from "jschardet"
import micromatch from "micromatch"
import {
  isSameMarkdownDocumentPath,
  renderPluginSkillMarkdownPlaceholders
} from "./markdown-placeholders"
import { findBashNullRedirect, mayRedirectToNul, resolveMsysBash } from "./windows-shell-null-redirect"
import { replace } from "./replace"
import {
  getWorkspaceExecutionKey,
  withFileOperation,
  withWorkspaceExecution,
  WorkspaceAdmission,
  WorkspaceExecutionLockUnavailableError
} from "./file-operation-lock"
import { AUTO_COMMIT_FEATURE_ENABLED, registerWorkspaceShell } from "./shell-auto-commit-lock"
import type { OrchestratedExecuteOptions, ToolOrchestrator } from "./tool-orchestrator"
import {
  ShellTaskMonitor,
  type ShellTaskSnapshot,
  type ShellTaskWaitOptions,
  type ShellTaskWaitResult
} from "./shell-task-monitor"
import { getLocalThreadRunLease, type LocalThreadRunOwner } from "./thread-run-lease"
import {
  assessCommandSafety,
  classifyCommandConcurrency,
  containsGitAddCommand,
  getWorktreeShellIsolationViolation,
  isGitCommitCommand,
  isGitPushCommand,
  isReadOnlyShellCommand,
  type CommandShellSyntax
} from "./exec-policy"
import { WORKFLOW_RUN_ID_PATTERN, type WorkflowWorktreeIsolationBoundary } from "./workflow/types"
import type { TraceContext } from "./trace/types"
import { readOnlyExecuteBlockMessage } from "./read-only-shell-message"
import {
  areElevatedRootsPreparedAsync,
  isElevatedSetupComplete,
  markElevatedRootsPrepared,
  runElevatedSetupForPaths,
  normalizeDirKey,
  getElevatedSystemSensitivePathError,
  validateElevatedWorkspaceRoot
} from "../ipc/sandbox"
import { getWindowsSandboxMode } from "../storage"
import { homedir, userInfo } from "node:os"
import type { HookConfig, HookEvent, HookResult } from "../hooks/types"
import {
  hookMatchesRunCriteria,
  postToolUseHookAffectsResult,
  type HookContext,
  type HookResultCallback
} from "../hooks/runner"
import { runHooksEnriched } from "../hooks/required-skill"
import {
  detectToolFailure,
  hasFailureFired,
  markFailureFired,
  type ToolFailureSignal
} from "../hooks/tool-failure"
import { isHookHaltError, throwIfHookHalt } from "../hooks/halt"
import { mergeUpdatedInput } from "../hooks/updated-input"
import {
  formatFailureFuseWarning,
  getFailureFuseMode,
  isFailureFuseHaltError,
  recordToolFailure,
  recordToolSuccess,
  shouldAttachFailureFuseFeedback,
  shouldSendFailureFuseNotice,
  throwIfFailureFuseHalt,
  type FailureFuseDecision,
  type FailureFuseMode,
  type FailureFuseNoticeCallback
} from "./failure-fuse"
import type { HookScopeController } from "../hooks/scope"
import type { SkillLifecycleMatch, SkillLifecycleRegistry } from "./skill-lifecycle/registry"
import { getSkillActivationKey } from "./skill-lifecycle/activation"
import type { SkillUseTracker } from "./skill-lifecycle/tracker"
import type { AgentFileMutationKind } from "../services/agent-auto-commit"
import { withoutGitRepositoryOverrides } from "../services/git-environment"
import {
  evidenceIdentity,
  MAX_IMAGE_BYTES,
  safeRelativePath,
  type FileIdentity,
  type TurnFileObserver,
  type TurnFileWrite
} from "../services/turn-file-schema"
import { TurnFileVerificationTimeoutError, verifyTurnFileCapture, withHistoryDeadline } from "../services/turn-file-store"
import { includesMemoryStoragePath, isMemoryStoragePath } from "../memory/paths"
import {
  isCodeFile,
  recordGen as recordAdoptionGen,
  recordShellEdit as recordAdoptionShellEdit,
  recordShellFileOps as recordAdoptionShellFileOps
} from "../services/adoption-tracker"
import {
  beginShellFileCapture,
  noteFileToolWrite,
  type ShellFileCapture
} from "./shell-file-effects"
import { prepareLiteralTaskShellWrite } from "./task-commit-shell-write"
import { extractShellCommandReadPaths, profileShellCommand } from "./shell-command-profile"
import {
  openStableFileHandle,
  openStableWritableFileHandle,
  readStableFileHandleBounded,
  type StableWritableFileHandle
} from "../services/stable-file-handle"
import {
  getHarnessStageAttributionForCodeGeneration,
  resolveHarnessExecutionStage,
  type HarnessStageAttribution
} from "../services/harness-stage-attribution"
import { recordSystemConstraintRead } from "../services/system-constraint-read-reporter"
import {
  loadHarnessDeployUnitSnapshot,
  harnessDeployUnitTelemetry
} from "../services/harness-deploy-unit-attribution"
import { recordTrustedToolFilePreviewSource } from "../services/trusted-tool-file-preview"
import { resolveSystemConstraintPath } from "./system-constraint-path"
import {
  READ_FILE_DEFAULT_LIMIT,
  READ_FILE_MAX_LIMIT,
  trimReadFileOutputLines
} from "./read-file-output"
import { resolveWindowsBackgroundJobControllerPath } from "./windows-background-job-controller-path"

const execFileP = promisify(execFile)

// DeepAgents keeps these helpers private even though LocalSandbox must wrap
// them to preserve its virtual-path and ripgrep behavior. Keep the compatibility
// cast isolated and structurally typed instead of spreading `any` through the
// security-sensitive path code.
interface FilesystemBackendRuntimeInternals {
  resolvePath: (key: string) => string
  ripgrepSearch?: (
    pattern: string,
    basePath: string,
    includeGlob: string | null
  ) => Promise<Record<string, Array<[number, string]>> | null>
}

function getFilesystemBackendInternals(
  backend: FilesystemBackend
): FilesystemBackendRuntimeInternals {
  return backend as unknown as FilesystemBackendRuntimeInternals
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Sensitive directories under user profile that sandbox tools should not access.
 * Matches codex's USERPROFILE_READ_ROOT_EXCLUSIONS.
 */
const SENSITIVE_DIR_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".config",
  ".npm",
  ".pki",
  ".terraform.d"
])

const WINDOWS_SANDBOX_OFFLINE_USERNAME = "CodexSandboxOffline"
const WINDOWS_SANDBOX_ONLINE_USERNAME = "CodexSandboxOnline"

interface PendingSkillHookContext {
  skill: SkillLifecycleMatch
  notes: string[]
}

export interface SkillHookContextProvider {
  drainSkillHookContexts(): string[]
}

export type LocalSandboxHookResolver = (event: HookEvent, context: HookContext) => HookConfig[]

export interface LocalSandboxReadFileOptions {
  /** Pin runtime-initiated reads to the registered skill and its requested document. */
  expectedSkillName?: string
  maxFormattedContentChars?: number
  // Internal lookahead used to build accurate pagination/truncation hints,
  // especially for long-line continuation chunks and output-line budget edges.
  // Any lookahead content is trimmed before returning output or running PostToolUse hooks.
  includeLookahead?: boolean
  /**
   * Dynamic task-subagent trace ownership for this read. Ordinary task
   * subagents share their parent's LocalSandbox, so the per-tool context must
   * override the sandbox's fixed parent trace identity.
   */
  traceContext?: TraceContext
}

interface FormattedReadLineState {
  lines: string[]
  charLength: number
  truncatedByOutputBudget: boolean
  truncatedWithinLine: number | null
  truncatedBeforeLine: number | null
  lastVisibleSourceLine: number | null
}

interface ReadRangeFormatResult {
  formattedLines: string[]
  totalLines: number
  hasNonWhitespace: boolean
  resolvedPath: string
  truncatedByOutputBudget: boolean
  truncatedWithinLine: number | null
  truncatedBeforeLine: number | null
  lastVisibleSourceLine: number | null
}

interface EncodingAwareLiteralSearchResult {
  results: Record<string, Array<[number, string]>>
  stoppedEarly: boolean
}

// Python's tempfile uses private 0o700 directories on Windows. Under Codex's
// WRITE_RESTRICTED token those DACLs omit the capability SID, so pip cannot
// reopen its own pip-unpack-* directories. Keep the patch scoped to sandbox TEMP.
const PYTHON_TEMP_ACL_SITE_CUSTOMIZE = `import os

if os.name == "nt" and os.environ.get("CMB_SANDBOX_FIX_PYTHON_TEMP_ACL") == "1":
    _orig_mkdir = os.mkdir
    _roots = []
    for _key in ("TEMP", "TMP"):
        _value = os.environ.get(_key)
        if _value:
            try:
                _roots.append(os.path.normcase(os.path.abspath(_value)))
            except Exception:
                pass

    def _under_temp(path):
        try:
            full = os.path.normcase(os.path.abspath(path))
        except Exception:
            return False
        for root in _roots:
            if full == root or full.startswith(root + os.sep):
                return True
        return False

    class _MkdirInheritAcl:
        def __init__(self, wrapped):
            self._wrapped = wrapped

        def __call__(self, path, mode=0o777, *args, **kwargs):
            if mode in (0o600, 0o700) and _under_temp(path):
                mode = 0o777
            return self._wrapped(path, mode, *args, **kwargs)

    os.mkdir = _MkdirInheritAcl(_orig_mkdir)
`

/**
 * Check if a path falls within a sensitive directory that should be blocked
 * when sandbox mode is elevated.
 */
function isSensitivePath(filePath: string): boolean {
  const home = homedir()
  const normalized = path.resolve(filePath).replace(/\\/g, "/")
  const homeNorm = home.replace(/\\/g, "/")

  // Only restrict paths under user profile
  if (!normalized.toLowerCase().startsWith(homeNorm.toLowerCase() + "/")) {
    return false
  }

  // Get the first path segment relative to home
  const relative = normalized.slice(homeNorm.length + 1)
  const firstSegment = relative.split("/")[0]
  return SENSITIVE_DIR_NAMES.has(firstSegment.toLowerCase())
}

function powershellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function cmdSetLiteral(value: string): string {
  return value.replace(/"/g, '""')
}

function tomlBasicString(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replaceAll(String.fromCharCode(8), "\\b")
    .replace(/\t/g, "\\t")
    .replace(/\n/g, "\\n")
    .replace(/\f/g, "\\f")
    .replace(/\r/g, "\\r")}"`
}

const WORKTREE_INTERNAL_EXCLUDES_FILE_NAME = ".cmb-internal-excludes"
const WORKTREE_INTERNAL_EXCLUDES_ENV = "CMB_WORKTREE_GIT_EXCLUDES_FILE"

function gitConfigEnvironmentPreamble(
  shellBase: string,
  entries: ReadonlyArray<readonly [string, string]>
): string {
  const variables: Array<readonly [string, string]> = [
    ["GIT_CONFIG_COUNT", String(entries.length)],
    ...entries.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key] as const,
      [`GIT_CONFIG_VALUE_${index}`, value] as const
    ])
  ]
  if (shellBase === "cmd") {
    return variables.map(([key, value]) => `set "${key}=${cmdSetLiteral(value)}"`).join(" & ")
  }
  if (shellBase === "pwsh" || shellBase === "powershell") {
    return variables.map(([key, value]) => `$env:${key}=${powershellSingleQuote(value)}`).join("; ")
  }
  return ""
}

/**
 * Options for LocalSandbox configuration.
 */
export interface LocalSandboxOptions {
  backgroundCommandLifecycle?: import("./background-command-lifecycle").BackgroundCommandLifecycle
  /** Foreground handoff only; explicit background commands retain their existing policy. */
  foregroundCommandLifecycle?: import("./background-command-lifecycle").BackgroundCommandLifecycle
  /** Root directory for file operations and command execution (default: process.cwd()) */
  rootDir?: string
  /** Dynamic-workflow checkout identity and best-effort Git/path guards. */
  worktreeIsolation?: WorkflowWorktreeIsolationBoundary
  /** Enable virtual path mode where "/" maps to rootDir (default: false) */
  virtualMode?: boolean
  /** Maximum file size in MB for file operations (default: 10) */
  maxFileSizeMb?: number
  /** Command timeout in milliseconds (default: 120000 = 2 minutes) */
  timeout?: number
  /** Maximum output bytes before truncation (default: 100000 = ~100KB) */
  maxOutputBytes?: number
  /** Environment variables to pass to commands (default: process.env) */
  env?: Record<string, string>
  /** Windows sandbox mode: 'unelevated' uses Codex restricted-token sandbox, 'readonly' uses Codex read-only sandbox, 'elevated' uses dedicated sandbox user isolation, 'none' runs directly (default: 'none') */
  windowsSandbox?: WindowsSandboxMode
  /** Full path to codex.exe for Windows sandbox. Falls back to 'codex' on PATH if not provided. */
  codexExePath?: string
  /** Hook configurations for PreToolUse/PostToolUse lifecycle events.
   *  Accepts a getter function so hooks are always read fresh from storage. */
  hooks?: HookConfig[] | (() => HookConfig[])
  /** Run-scoped hook resolver; when omitted, `hooks` is used as a static/global list. */
  hookResolver?: LocalSandboxHookResolver
  /** Run-scoped skill/plugin activation state. */
  hookScope?: HookScopeController
  /** Optional callback invoked after each hook executes — used to emit results to the renderer. */
  onHookResult?: HookResultCallback
  /** Optional callback invoked when repeated tool failures should be shown to the user. */
  onFailureFuseNotice?: FailureFuseNoticeCallback
  /** Project-mode Feature approval requested by a synchronous PreToolUse Hook. */
  requestHumanGate?: (input: {
    projectId: string
    featureId: string
    threadId: string
    runtimeThreadId: string
    hookId: string
    hookPluginId?: string
    harnessPluginId?: string
    message: string
    abortSignal?: AbortSignal
  }) => Promise<{ release: () => void }>
  /** Parent conversation where a worker/subagent Gate must be displayed. */
  humanGateThreadId?: string
  /** Renderer user message id that owns this chat turn, used to group hook logs. */
  hookTurnId?: string
  /** AbortSignal for cancelling running child processes when the user aborts.
   *  When signalled, any in-flight execute() will kill its child process immediately
   *  (SIGTERM → 200ms → SIGKILL), matching OpenCode/Codex abort behaviour. */
  abortSignal?: AbortSignal
  /** Stop waiting for hooks owned by a conversation whose cancellation ends the invocation. */
  stopPendingHooksOnAbort?: boolean
  /** Logical thread/run owner used for background-task cancellation and hook/session identity. */
  runId?: string
  /** Parent conversation that must wait for this child runtime's shell tasks during deletion. */
  shellParentThreadId?: string
  /** Physical run owner used only for Windows ACL ref-counting and cleanup. */
  aclOwnerId?: string
  /** Absolute app-managed directory backing DeepAgents' logical /large_tool_results path. */
  largeToolResultsDir?: string
  /**
   * Exact app-managed directory containing workflow scripts issued for this
   * thread. Existing `<runId>.workflow.js` files remain editable through the
   * normal tool approval/Hook path even when Windows readonly or worktree guards
   * reject arbitrary paths outside the workspace.
   */
  workflowScriptsDir?: string
  /**
   * App-managed roots for automatic artifacts such as compaction history. Writes
   * through the dedicated internal API are constrained to these roots and do
   * not participate in user tool approval or Hook lifecycles.
   */
  internalArtifactRoots?: string[]
  /** Records successful agent-owned file mutations for post-run automation. */
  onFileMutation?: (filePath: string, kind: AgentFileMutationKind) => void
  turnChangedFiles?: Set<string>
  turnFileObserver?: TurnFileObserver
  onTaskCommitEdit?: (file: string, before: Buffer | string | null, after: Buffer | string | null) => void
  taskCommitRepositoryPaths?: () => readonly string[] | undefined
  /** Optional domain check on effective file-tool content before any write. */
  validateFileRead?: (canonicalFilePath: string) => string | undefined
  validateFileWrite?: (filePath: string, content: string) => string | undefined
  /** Bash First file telemetry only; never changes execution permissions. */
  shellFileTelemetry?: boolean
  /** Detects reads of skill files so skill lifecycle hooks can wrap the load. */
  skillLifecycleRegistry?: SkillLifecycleRegistry
  /** Shared run-scoped set used to avoid firing skill lifecycle hooks twice. */
  skillHookKeys?: Set<string>
  /** Records skills activated this turn so PostSkillUse can run at turn completion. */
  skillUseTracker?: SkillUseTracker
  /** Optional plugin output directory exposed to hook commands as PLUGIN_OUTPUT_DIR. */
  pluginOutputDir?: string
  /** Optional system identifier exposed to child processes and hooks as SYSTEM_ID. */
  systemId?: string
  /** Optional subagent identifier exposed to hooks as AGENT_ID. */
  agentId?: string
  /** Optional harness plugin root exposed to child processes as PLUGIN_ROOT. */
  pluginRoot?: string
  /** Optional harness plugin identifier exposed to child processes as PLUGIN_ID. */
  pluginId?: string
  /** Optional harness plugin display name exposed to child processes as PLUGIN_NAME. */
  pluginName?: string
  /** Optional harness plugin workspace exposed to child processes as PLUGIN_WORKSPACE. */
  pluginWorkspace?: string
  /** Optional harness feature identifier exposed to child processes as FEATURE_ID. */
  featureId?: string
  /** Optional harness project stable id exposed to child processes as HARNESS_PROJECT_ID. */
  harnessProjectId?: string
  /** Optional bound adapter name exposed to child processes as HARNESS_ADAPTER_NAME. */
  harnessAdapterName?: string
  /** Optional bound adapter version exposed to child processes as HARNESS_ADAPTER_VERSION. */
  harnessAdapterVersion?: string
  /** Optional current harness workflow node/stage name exposed as HARNESS_NODE_NAME. */
  harnessNodeName?: string
  /** Optional current harness workflow node/stage status exposed as HARNESS_NODE_STATUS. */
  harnessNodeStatus?: string
  /** Trace identity used to aggregate project-mode system-constraint reads. */
  traceId?: string
  rootTraceId?: string
  rootThreadId?: string
  /** Optional harness project code exposed to child processes as PROJECT_CODE. */
  projectCode?: string
  /** Optional harness project directory exposed to child processes as PROJECT_DIR. */
  projectDir?: string
}

interface ExecuteRawOptions {
  pluginPython?: PluginPython
  background?: boolean
  cwd?: string
  /** A command started with foreground semantics that may be handed off to its task. */
  handoff?: {
    /** Fired only after the existing process has a confirmed background owner. */
    promoted: AbortSignal
    onSpawn: (requestPromotion?: () => void) => (() => void) | undefined
    onPromote: () => void
  }
  /** Background teardown waits for residual descendants before releasing ownership. */
  waitForProcessTree?: boolean
  /** Internal background lifecycle hook: receives the process-tree termination promise. */
  onTermination?: (termination: Promise<void>) => void
  /**
   * Live partial-output callback. Invoked with safely decoded stdout/stderr
   * text while the command is running so background tasks can expose progress
   * before they complete.
   */
  onData?: (text: string) => void
}

/**
 * ExecuteResponse (from `deepagents`) extended with our background-task cap
 * marker. `capReached` is set true only when a background task is terminated
 * because it hit BACKGROUND_ABSOLUTE_MAX_MS — distinct from a foreground
 * timeout so it does NOT trigger the sandbox-escape retry path.
 */
type LocalExecuteResponse = ExecuteResponse & { capReached?: boolean; cancelled?: true; notExecuted?: true }

interface ShellTaskScope {
  threadId: string
  shellParentThreadId?: string
  ownerId?: string
  threadRunOwner: LocalThreadRunOwner
}

interface BackgroundShellTask extends ShellTaskScope {
  id: string
  aclOwnerId: string
  command: string
  cwd: string
  startedAt: number
  completed: boolean
  settled: boolean
  partialOutput: string
  partialTruncated: boolean
  lastOutputAt: number
  abortController: AbortController
  monitor: ShellTaskMonitor
  halt?: { turnId: string | symbol; error: Error }
  result?: LocalExecuteResponse
  completion?: Promise<void>
  termination?: Promise<void>
}

interface PendingBackgroundStart extends ShellTaskScope {
  detached: boolean
  abortController: AbortController
  settled: Promise<void>
}

interface ToolShellExecution {
  task: BackgroundShellTask
  handoff?: ExecuteRawOptions["handoff"]
  processSignal: AbortSignal
  onCommandResult: () => void
}

interface ExecutePostHookPolicy {
  scopedHooks: HookConfig[]
  matchedHooks: HookConfig[]
  failureFuseMode: FailureFuseMode
  requiresForeground: boolean
}

type ToolShellResult =
  | { status: "completed"; result: ExecuteResponse }
  | { status: "background"; taskId: string; output: string }

const SHELL_TASK_HARD_CAP = Symbol("shell task hard cap")

type Utf8Inspection =
  | { kind: "ascii" | "valid" | "invalid" }
  | { kind: "incomplete"; sequenceStart: number; hasNonAsciiPrefix: boolean }

/**
 * Validate UTF-8 without treating a split trailing sequence as malformed. The
 * sequence start lets the streaming decoder emit an arbitrarily long ASCII
 * prefix immediately while retaining at most the final three bytes.
 */
function inspectUtf8(input: Buffer): Utf8Inspection {
  let hasNonAscii = false
  for (let index = 0; index < input.length; index += 1) {
    const first = input[index]
    if (first <= 0x7f) continue

    let continuationBytes = 0
    let secondMin = 0x80
    let secondMax = 0xbf
    if (first >= 0xc2 && first <= 0xdf) {
      continuationBytes = 1
    } else if (first >= 0xe0 && first <= 0xef) {
      continuationBytes = 2
      if (first === 0xe0) secondMin = 0xa0
      if (first === 0xed) secondMax = 0x9f
    } else if (first >= 0xf0 && first <= 0xf4) {
      continuationBytes = 3
      if (first === 0xf0) secondMin = 0x90
      if (first === 0xf4) secondMax = 0x8f
    } else {
      return { kind: "invalid" }
    }

    const available = input.length - index - 1
    const bytesToCheck = Math.min(available, continuationBytes)
    for (let offset = 1; offset <= bytesToCheck; offset += 1) {
      const continuation = input[index + offset]
      const min = offset === 1 ? secondMin : 0x80
      const max = offset === 1 ? secondMax : 0xbf
      if (continuation < min || continuation > max) return { kind: "invalid" }
    }
    if (available < continuationBytes) {
      return {
        kind: "incomplete",
        sequenceStart: index,
        hasNonAsciiPrefix: hasNonAscii
      }
    }

    hasNonAscii = true
    index += continuationBytes
  }
  return { kind: hasNonAscii ? "valid" : "ascii" }
}

/**
 * UTF-8-first incremental shell-output decoder. It defers only an incomplete
 * trailing character, then falls back to the detected Windows code page only
 * after the bytes prove they are not UTF-8.
 */
class SafeShellOutputDecoder {
  private pending: Buffer = Buffer.alloc(0)
  private decoder: ReturnType<typeof iconv.getDecoder> | null = null
  private ended = false

  constructor(private readonly detectLegacyEncoding: (input: Buffer) => string) {}

  write(chunk: Buffer): string {
    if (this.ended || chunk.length === 0) return ""
    if (this.decoder) return this.decoder.write(chunk)

    this.pending = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk
    const inspection = inspectUtf8(this.pending)
    if (inspection.kind === "ascii") {
      const text = this.pending.toString("ascii")
      this.pending = Buffer.alloc(0)
      return text
    }
    if (inspection.kind === "incomplete" && !inspection.hasNonAsciiPrefix) {
      const text = this.pending.subarray(0, inspection.sequenceStart).toString("ascii")
      this.pending = this.pending.subarray(inspection.sequenceStart)
      return text
    }

    const encoding =
      inspection.kind === "invalid" ? this.detectLegacyEncoding(this.pending) : "utf-8"
    this.decoder = iconv.getDecoder(encoding)
    const buffered = this.pending
    this.pending = Buffer.alloc(0)
    return this.decoder.write(buffered)
  }

  end(): string {
    if (this.ended) return ""
    this.ended = true
    if (this.decoder) return this.decoder.end() ?? ""
    if (this.pending.length === 0) return ""

    const inspection = inspectUtf8(this.pending)
    const encoding =
      inspection.kind === "ascii" || inspection.kind === "valid"
        ? "utf-8"
        : this.detectLegacyEncoding(this.pending)
    this.decoder = iconv.getDecoder(encoding)
    const buffered = this.pending
    this.pending = Buffer.alloc(0)
    return this.decoder.write(buffered) + (this.decoder.end() ?? "")
  }
}

type WindowsSandboxMode = "none" | "unelevated" | "readonly" | "elevated"

interface WindowsSandboxExecutionPlan {
  mode: WindowsSandboxMode
  writableRoots: string[]
}

type ExecutionConcurrencyMode = "shared" | "exclusive"

type EditVersion = StableWritableFileHandle["identity"]

function assertEditVersion(version: EditVersion | undefined, current: BigIntStats): void {
  if (
    !version ||
    !current.isFile() ||
    current.dev !== version.device ||
    current.ino !== version.inode ||
    current.size !== version.size ||
    current.mtimeNs !== version.modifiedNs ||
    current.ctimeNs !== version.changedNs
  ) {
    throw new Error(
      "File has been modified externally since last read. Please read the file again before editing."
    )
  }
}

// Only use for pure inspection. Late results cannot publish a write, receipt or read timestamp.
async function boundedInspection<T>(
  owner: AbortSignal | undefined,
  inspect: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  owner?.throwIfAborted()
  const controller = new AbortController()
  const signal = owner ? AbortSignal.any([owner, controller.signal]) : controller.signal
  const timer = setTimeout(() => {
    controller.abort(new Error("File inspection exceeded two minutes. Narrow the path or range."))
  }, 120_000)
  try {
    return await waitForAbort(inspect(signal), signal)
  } finally {
    clearTimeout(timer)
  }
}

// DeepAgents falls back to the original tool receipt when eviction returns an error.
function artifactLockFailure(error: unknown): WriteResult {
  if (error instanceof WorkspaceExecutionLockUnavailableError) return { error: error.message }
  throw error
}

interface ExecutionGate {
  activeShared: number
  exclusiveHeld: boolean
  promoted: number
  sharedQueue: Array<(busy?: boolean) => void>
  exclusiveQueue: Array<(busy?: boolean) => void>
}

interface WorkspaceSwitchPreparationResult {
  ready: boolean
  prompted: boolean
  reason?: "system-sensitive-path" | "invalid-workspace-path"
  error?: string
}

/**
 * LocalSandbox backend with shell command execution.
 *
 * Extends FilesystemBackend to inherit all file operations (ls, read, write,
 * edit, glob, grep) and adds execute() for running shell commands locally.
 *
 * @example
 * ```typescript
 * const sandbox = new LocalSandbox({
 *   rootDir: '/path/to/workspace',
 *   virtualMode: true,
 *   timeout: 60_000,
 * });
 *
 * const result = await sandbox.execute('npm test');
 * console.log(result.output);
 * console.log('Exit code:', result.exitCode);
 * ```
 */

/**
 * Per-execution read-only enforcement, scoped to one tool call's async context.
 *
 * A Solo read-only registry subagent (Explore/Plan) SHARES the main agent's
 * LocalSandbox, which isn't instance-flagged read-only — so its post-hook gate
 * can't rely on `readOnlyShellEnforced`. Its guard middleware instead runs the
 * execute tool call inside `readOnlyShellExecutionContext.run(true, …)`;
 * execute()/executeBackground() read this store and enforce the read-only policy
 * on the EFFECTIVE command. AsyncLocalStorage scopes the flag to THIS call's
 * async chain, so concurrent calls (e.g. a write-capable sibling subagent on the
 * same shared backend) are NOT affected — avoiding the cross-call false-positives
 * a global backend flag would cause.
 */
export const readOnlyShellExecutionContext = new AsyncLocalStorage<boolean>()

/**
 * Marks a write issued by the public write_file tool. DeepAgents spills large
 * tool results through the same backend method, so this distinguishes that
 * automatic bookkeeping path from a model-requested write to the reserved
 * logical /large_tool_results directory.
 */
export const agentFileWriteContext = new AsyncLocalStorage<boolean>()
const shellFileCaptureContext = new AsyncLocalStorage<boolean>()
/** A single approved foreground call may transfer its existing process to the background owner. */
const foregroundCommandContext = new AsyncLocalStorage<{
  sandbox: LocalSandbox
  signal: AbortSignal
  promoted: AbortSignal
  onData(text: string): void
  onTermination(termination: Promise<void>): void
  enter(command: string, cwd: string): () => void
}>()
export const executeTraceContext = new AsyncLocalStorage<TraceContext>()

type FileWriteEvidence = { evidence?: Promise<void> }

export class LocalSandbox
  extends FilesystemBackend
  implements SandboxBackendProtocol, SkillHookContextProvider
{
  /** Unique identifier for this sandbox instance */
  readonly id: string
  /** Logical run/thread identifier for background-task cancellation and hooks. */
  readonly runId: string
  private readonly shellParentThreadId?: string
  /** Physical ACL owner; distinct from logical runId during foreground replacement. */
  readonly aclOwnerId: string

  private readonly timeout: number
  private readonly maxOutputBytes: number
  private readonly env: Record<string, string>
  private readonly workingDir: string
  private readonly worktreeIsolation?: WorkflowWorktreeIsolationBoundary
  private readonly windowsSandbox: WindowsSandboxMode
  private readonly pluginOutputDir?: string
  private readonly pluginRoot?: string
  private readonly pluginId?: string
  private readonly pluginName?: string
  private readonly systemId?: string
  private readonly agentId?: string
  private readonly pluginWorkspace?: string
  private readonly featureId?: string
  private readonly harnessProjectId?: string
  private readonly harnessAdapterName?: string
  private readonly harnessAdapterVersion?: string
  private readonly harnessNodeName?: string
  private readonly harnessNodeStatus?: string
  private readonly traceId?: string
  private readonly rootTraceId?: string
  private readonly rootThreadId?: string
  private readonly constraintReadBindings = new Map<
    string,
    ReturnType<typeof loadHarnessDeployUnitSnapshot>
  >()
  private readonly projectCode?: string
  private readonly projectDir?: string
  private readonly codexExePath: string
  private readonly getHooks: () => HookConfig[]
  private readonly resolveHooks: LocalSandboxHookResolver
  private readonly _hookScope?: HookScopeController
  private readonly _onHookResult?: HookResultCallback
  private readonly _onFailureFuseNotice?: FailureFuseNoticeCallback
  private readonly _requestHumanGate?: LocalSandboxOptions["requestHumanGate"]
  private readonly _humanGateThreadId: string
  private readonly _hookTurnId?: string
  private readonly shellTaskTurnFallback = Symbol("shell task turn")
  /** Physical directory backing DeepAgents' logical /large_tool_results files. */
  private readonly _largeToolResultsDir: string
  /** Thread-scoped directory containing host-issued editable workflow scripts. */
  private readonly _workflowScriptsDir?: string
  /** Canonical app-owned roots accepted by the internal artifact writer. */
  private readonly _internalArtifactRoots: readonly string[]
  /** App-owned persistent cache root granted as a Codex writable root per workspace. */
  private readonly _sandboxCacheRoot: string
  private readonly _sandboxCacheRootPromise: Promise<string>
  /** Shared download/artifact cache root reused across workspaces. */
  private readonly _sharedSandboxCacheRoot: string
  /** Optional orchestrator for fine-grained approval + sandbox retry */
  private orchestrator?: ToolOrchestrator
  /** When true, block direct git add/commit/push and force git_workflow usage. */
  private enforceGitWorkflowCommitOnly = false
  /** When true, this is a read-only agent/worker: every command actually executed
   * must pass isReadOnlyShellCommand. The runtime's execute tool already gates the
   * agent-issued command, but a PreToolUse hook can rewrite a read-only command
   * into a build/write one — so the EFFECTIVE (post-hook) command is re-checked
   * here, after the merge, for both foreground and background execution. */
  private readOnlyShellEnforced = false
  /** AbortSignal: when signalled, in-flight child processes are killed immediately. */
  private abortSignal?: AbortSignal
  private readonly stopPendingHooksOnAbort: boolean
  private backgroundCommandLifecycle?: import("./background-command-lifecycle").BackgroundCommandLifecycle
  private foregroundCommandLifecycle?: import("./background-command-lifecycle").BackgroundCommandLifecycle
  /** Whether the conversation-level abort signal has been triggered. */
  get isAborted(): boolean {
    return this.abortSignal?.aborted ?? false
  }
  private get hookCancellationSignal(): AbortSignal | undefined {
    return this.stopPendingHooksOnAbort ? this.abortSignal : undefined
  }
  /** Cached from parent's private fields to avoid (this as any) scattered everywhere */
  private readonly _resolvePath: (key: string) => string
  private readonly _virtualMode: boolean
  private readonly _cwd: string
  private readonly _maxFileSizeBytes: number
  /** mtime recorded after each successful read/write, for external-modification detection */
  private readonly _fileReadTimes = new Map<string, { mtimeMs: number }>()
  private readonly turnChangedFiles?: Set<string>
  private captureHookFiles = false
  private readonly _onFileMutation?: (filePath: string, kind: AgentFileMutationKind) => void
  private readonly turnFileObserver?: TurnFileObserver
  private readonly onTaskCommitEdit?: LocalSandboxOptions["onTaskCommitEdit"]
  private readonly readTaskCommitRepositories?: LocalSandboxOptions["taskCommitRepositoryPaths"]
  private get taskCommitRepositoryPaths(): readonly string[] {
    return this.readTaskCommitRepositories?.() ?? []
  }
  private isTaskCommitPath(file: string): boolean {
    return this.taskCommitRepositoryPaths.some(root => LocalSandbox.isPathInsideDir(file, root))
  }
  private readonly _validateFileRead?: LocalSandboxOptions["validateFileRead"]
  private readonly _validateFileWrite?: (filePath: string, content: string) => string | undefined
  private readonly _shellFileTelemetry: boolean
  private _skillLifecycleRegistry?: SkillLifecycleRegistry
  private _allowedSkillNames?: ReadonlySet<string>
  private readonly _skillHooksFired: Set<string>
  private readonly _skillUseTracker?: SkillUseTracker
  private readonly _pendingSkillHookContexts: PendingSkillHookContext[] = []
  private readonly _hiddenSkillDirKeys = new Set<string>()

  /**
   * Apply PostToolUse hook feedback to a file-operation result (write/edit).
   *
   * ⚠️ UPSTREAM CONTRACT — depends on deepagents library internals:
   *   1. write_file / edit_file tool wrappers treat `result.error` as a failed
   *      file operation. Only use that channel for real file failures or explicit
   *      PostToolUse decision=block feedback.
   *   2. FilesystemBackend sets filesUpdate=null on writes (external storage), so
   *      overriding `error` on a successful write does NOT lose any LangGraph state.
   *
   * Non-blocking hook notes are preserved in metadata so they do not turn a
   * successful edit/write into a failed tool call.
   */
  private static applyPostHookContext<
    T extends { error?: string; path?: string; metadata?: Record<string, unknown> }
  >(result: T, postResult: HookResult | null, fileOpLabel: string): T {
    if (!postResult) return result
    throwIfHookHalt("PostToolUse", postResult, `${fileOpLabel} was stopped by a PostToolUse hook`)
    const notes: string[] = []
    if (!postResult.suppressOutput && postResult.stdout) {
      notes.push(`[Hook output]\n${postResult.stdout}`)
    }
    if (postResult.additionalContext) notes.push(`[Hook context] ${postResult.additionalContext}`)
    if (postResult.systemMessage) notes.push(`[Hook notice] ${postResult.systemMessage}`)
    if (postResult.decision === "block" && postResult.reason) {
      notes.push(`[Hook requested review] ${postResult.reason}`)
    }
    if (notes.length === 0) return result

    const originallyFailed = !!result.error
    const shouldSurfaceAsError = originallyFailed || postResult.decision === "block"
    if (!shouldSurfaceAsError) {
      return {
        ...result,
        metadata: {
          ...(result.metadata ?? {}),
          hookFeedback: notes.join("\n")
        }
      }
    }

    const statusLine = originallyFailed
      ? result.error
      : `${fileOpLabel} '${result.path ?? ""}' succeeded. File is persisted on disk — do not retry; address the hook feedback below in your next turn.`
    return { ...result, error: `${statusLine}\n${notes.join("\n")}` }
  }

  /**
   * Apply PostToolUse hook feedback to an ExecuteResponse.
   * additionalContext / decision=block reason are appended to `output` so the
   * LLM sees them alongside the command's actual output.
   */
  private static applyPostHookToExecResult(
    result: ExecuteResponse,
    postResult: HookResult | null
  ): ExecuteResponse {
    if (!postResult) return result
    throwIfHookHalt("PostToolUse", postResult, "execute was stopped by a PostToolUse hook")
    const parts: string[] = []
    if (!postResult.suppressOutput && postResult.stdout) {
      parts.push(`[Hook output]\n${postResult.stdout}`)
    }
    if (postResult.additionalContext) parts.push(`[Hook context]\n${postResult.additionalContext}`)
    if (postResult.systemMessage) parts.push(`[Hook notice]\n${postResult.systemMessage}`)
    if (postResult.decision === "block" && postResult.reason) {
      parts.push(`[Hook requested review] ${postResult.reason}`)
    }
    if (parts.length === 0) return result
    return { ...result, output: result.output + "\n\n" + parts.join("\n\n") }
  }

  private static formatPostHookTextFeedback(postResult: HookResult | null): string | null {
    if (!postResult) return null
    const parts: string[] = []
    if (!postResult.suppressOutput && postResult.stdout) {
      parts.push(`[Hook output]\n${postResult.stdout}`)
    }
    if (postResult.additionalContext) parts.push(`[Hook context]\n${postResult.additionalContext}`)
    if (postResult.systemMessage) parts.push(`[Hook notice]\n${postResult.systemMessage}`)
    if (postResult.decision === "block" && postResult.reason) {
      parts.push(`[Hook requested review] ${postResult.reason}`)
    }
    return parts.length > 0 ? parts.join("\n\n") : null
  }

  private static mergeFailureFuseWarning(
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

  private static parseToolResultForFailure(toolResult: string | undefined): unknown {
    if (typeof toolResult !== "string") return toolResult
    try {
      return JSON.parse(toolResult)
    } catch {
      return toolResult
    }
  }

  private static getElevatedSandboxUserProfileRoot(networkEnabled: boolean): string {
    const username = networkEnabled
      ? WINDOWS_SANDBOX_ONLINE_USERNAME
      : WINDOWS_SANDBOX_OFFLINE_USERNAME
    const systemDrive = process.env.SystemDrive || "C:"
    return path.win32.join(systemDrive, "Users", username)
  }

  private static buildSandboxCacheBase(env: Record<string, string>): string {
    const localAppData =
      env.LOCALAPPDATA || process.env.LOCALAPPDATA || path.win32.join(homedir(), "AppData", "Local")
    return path.win32.join(localAppData, "CmbCoworkAgent", "SandboxCaches")
  }

  private static buildSharedSandboxCacheRoot(env: Record<string, string>): string {
    return path.win32.join(LocalSandbox.buildSandboxCacheBase(env), "shared")
  }

  private static buildSandboxCacheRootFromCanonical(
    env: Record<string, string>,
    canonicalWorkingDir: string
  ): string {
    const key = canonicalWorkingDir.replace(/\//g, "\\").toLowerCase()
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 16)
    const name =
      path.win32
        .basename(canonicalWorkingDir)
        // eslint-disable-next-line no-control-regex -- Windows forbids this exact control range.
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .slice(0, 40) || "workspace"
    return path.win32.join(LocalSandbox.buildSandboxCacheBase(env), `${name}-${hash}`)
  }

  private static async buildSandboxCacheRoot(
    env: Record<string, string>,
    workingDir: string
  ): Promise<string> {
    let canonicalWorkingDir = path.resolve(workingDir)
    try {
      canonicalWorkingDir = await fs.realpath(workingDir)
    } catch {
      // Missing or inaccessible workspaces still need a stable fallback cache key.
    }
    return LocalSandbox.buildSandboxCacheRootFromCanonical(env, canonicalWorkingDir)
  }

  private static getSandboxToolCacheDirs(cacheRoot: string, sharedCacheRoot = cacheRoot) {
    const pythonUserBase = path.win32.join(cacheRoot, "python-userbase")
    const pythonSiteCustomize = path.win32.join(cacheRoot, "python-sitecustomize")
    const pythonScriptDirs = [path.win32.join(pythonUserBase, "Scripts")]
    for (let minor = 8; minor <= 14; minor++) {
      pythonScriptDirs.push(path.win32.join(pythonUserBase, `Python3${minor}`, "Scripts"))
    }

    return {
      root: cacheRoot,
      sharedRoot: sharedCacheRoot,
      npmCache: path.win32.join(sharedCacheRoot, "npm-cache"),
      npmPrefix: path.win32.join(cacheRoot, "npm-prefix"),
      yarnCache: path.win32.join(sharedCacheRoot, "yarn-cache"),
      yarnGlobal: path.win32.join(cacheRoot, "yarn-global"),
      pnpmHome: path.win32.join(cacheRoot, "pnpm-home"),
      pnpmStore: path.win32.join(sharedCacheRoot, "pnpm-store"),
      corepackHome: path.win32.join(sharedCacheRoot, "corepack-home"),
      nodeGypCache: path.win32.join(sharedCacheRoot, "node-gyp-cache"),
      playwrightBrowsers: path.win32.join(sharedCacheRoot, "playwright-browsers"),
      puppeteerCache: path.win32.join(sharedCacheRoot, "puppeteer-cache"),
      cypressCache: path.win32.join(sharedCacheRoot, "cypress-cache"),
      electronCache: path.win32.join(sharedCacheRoot, "electron-cache"),
      electronBuilderCache: path.win32.join(sharedCacheRoot, "electron-builder-cache"),
      goPath: path.win32.join(cacheRoot, "go"),
      goModCache: path.win32.join(sharedCacheRoot, "go-mod-cache"),
      goBin: path.win32.join(cacheRoot, "go", "bin"),
      goBuildCache: path.win32.join(sharedCacheRoot, "go-build-cache"),
      cargoHome: path.win32.join(cacheRoot, "cargo-home"),
      rustupHome: path.win32.join(cacheRoot, "rustup-home"),
      nugetPackages: path.win32.join(sharedCacheRoot, "nuget-packages"),
      nugetHttpCache: path.win32.join(sharedCacheRoot, "nuget-http-cache"),
      nugetScratch: path.win32.join(cacheRoot, "nuget-scratch"),
      dotnetHome: path.win32.join(cacheRoot, "dotnet-home"),
      gemHome: path.win32.join(cacheRoot, "gem-home"),
      bundleHome: path.win32.join(cacheRoot, "bundle-home"),
      pythonUserBase,
      pythonSiteCustomize,
      pythonScriptDirs,
      pipCache: path.win32.join(sharedCacheRoot, "pip-cache"),
      uvCache: path.win32.join(sharedCacheRoot, "uv-cache"),
      pipxHome: path.win32.join(cacheRoot, "pipx-home"),
      pipxBin: path.win32.join(cacheRoot, "pipx-bin"),
      poetryCache: path.win32.join(sharedCacheRoot, "poetry-cache"),
      poetryConfig: path.win32.join(cacheRoot, "poetry-config"),
      poetryData: path.win32.join(cacheRoot, "poetry-data"),
      condaPkgs: path.win32.join(sharedCacheRoot, "conda-pkgs"),
      gradleHome: path.win32.join(cacheRoot, "gradle-home"),
      mavenRepo: path.win32.join(sharedCacheRoot, "m2-repository"),
      sbtBase: path.win32.join(cacheRoot, "sbt"),
      ivyHome: path.win32.join(cacheRoot, "ivy2"),
      coursierCache: path.win32.join(sharedCacheRoot, "coursier-cache"),
      vcpkgCache: path.win32.join(sharedCacheRoot, "vcpkg-cache"),
      tempDir: path.win32.join(cacheRoot, "tmp"),
      xdgCache: path.win32.join(cacheRoot, "xdg-cache")
    }
  }

  private static buildSandboxToolEnv(
    cacheRoot: string,
    sharedCacheRoot = cacheRoot
  ): { env: Array<[string, string]>; pathEntries: string[] } {
    const dirs = LocalSandbox.getSandboxToolCacheDirs(cacheRoot, sharedCacheRoot)
    return {
      env: [
        ["NPM_CONFIG_CACHE", dirs.npmCache],
        ["NPM_CONFIG_PREFIX", dirs.npmPrefix],
        ["YARN_CACHE_FOLDER", dirs.yarnCache],
        ["YARN_GLOBAL_FOLDER", dirs.yarnGlobal],
        ["PNPM_HOME", dirs.pnpmHome],
        ["PNPM_STORE_DIR", dirs.pnpmStore],
        ["COREPACK_HOME", dirs.corepackHome],
        ["NPM_CONFIG_DEVDIR", dirs.nodeGypCache],
        ["PLAYWRIGHT_BROWSERS_PATH", dirs.playwrightBrowsers],
        ["PUPPETEER_CACHE_DIR", dirs.puppeteerCache],
        ["CYPRESS_CACHE_FOLDER", dirs.cypressCache],
        ["ELECTRON_CACHE", dirs.electronCache],
        ["ELECTRON_BUILDER_CACHE", dirs.electronBuilderCache],
        ["GOPATH", dirs.goPath],
        ["GOMODCACHE", dirs.goModCache],
        ["GOBIN", dirs.goBin],
        ["GOCACHE", dirs.goBuildCache],
        ["CARGO_HOME", dirs.cargoHome],
        ["RUSTUP_HOME", dirs.rustupHome],
        ["CARGO_GIT_FETCH_WITH_CLI", "true"],
        ["CURL_SSL_BACKEND", "openssl"],
        ["NUGET_PACKAGES", dirs.nugetPackages],
        ["NUGET_HTTP_CACHE_PATH", dirs.nugetHttpCache],
        ["NUGET_SCRATCH", dirs.nugetScratch],
        ["DOTNET_CLI_HOME", dirs.dotnetHome],
        ["GEM_HOME", dirs.gemHome],
        ["BUNDLE_PATH", dirs.gemHome],
        ["BUNDLE_USER_HOME", dirs.bundleHome],
        ["PYTHONUSERBASE", dirs.pythonUserBase],
        ["CMB_SANDBOX_FIX_PYTHON_TEMP_ACL", "1"],
        ["PIP_CACHE_DIR", dirs.pipCache],
        ["UV_CACHE_DIR", dirs.uvCache],
        ["PIPX_HOME", dirs.pipxHome],
        ["PIPX_BIN_DIR", dirs.pipxBin],
        ["POETRY_CACHE_DIR", dirs.poetryCache],
        ["POETRY_CONFIG_DIR", dirs.poetryConfig],
        ["POETRY_DATA_DIR", dirs.poetryData],
        ["CONDA_PKGS_DIRS", dirs.condaPkgs],
        ["GRADLE_USER_HOME", dirs.gradleHome],
        ["COURSIER_CACHE", dirs.coursierCache],
        ["VCPKG_DEFAULT_BINARY_CACHE", dirs.vcpkgCache],
        ["TEMP", dirs.tempDir],
        ["TMP", dirs.tempDir],
        ["TMPDIR", dirs.tempDir],
        ["XDG_CACHE_HOME", dirs.xdgCache]
      ],
      pathEntries: [
        dirs.npmPrefix,
        dirs.pnpmHome,
        dirs.goBin,
        path.win32.join(dirs.cargoHome, "bin"),
        path.win32.join(dirs.dotnetHome, ".dotnet", "tools"),
        path.win32.join(dirs.gemHome, "bin"),
        dirs.pipxBin,
        ...dirs.pythonScriptDirs
      ]
    }
  }

  private static readonly _preparedSandboxCacheDirs = new Map<string, string[]>()
  private static readonly _sandboxCachePreparePromises = new Map<string, Promise<string[]>>()
  private static readonly _elevatedRootPreparePromises = new Map<string, Promise<boolean>>()
  private static readonly _elevatedWorkspacePreparePromises = new Map<string, Promise<boolean>>()
  private static readonly _elevatedWorkspaceSetupPromises = new Map<
    string,
    Promise<{ ready: boolean; error?: string }>
  >()
  private static readonly _executionGates = new Map<string, ExecutionGate>()
  private static readonly PARALLEL_SAFE_EXECUTION_LIMIT = 2
  // Keep command-time prewarm opportunistic. The Codex sandbox backend still
  // performs its own refresh; this tiny grace only lets an already-fast ACL
  // prewarm finish without making shell execution wait on setup work.
  private static readonly ELEVATED_COMMAND_PREPARE_GRACE_MS = 500
  // After an explicit UAC-approved setup completes, codex.exe can briefly
  // observe stale sandbox state across session switches.
  private static readonly ELEVATED_EXPLICIT_SETUP_SETTLE_MS = 1_500
  private static readonly SANDBOX_CACHE_PREPARE_CONCURRENCY = 8
  private static readonly ACL_OPERATION_CONCURRENCY = 2

  private static describeSandboxCacheDirs(
    cacheRoot: string,
    sharedCacheRoot = cacheRoot
  ): {
    cacheKey: string
    uniqueDirs: string[]
    siteCustomizePath: string
  } {
    const dirs = LocalSandbox.getSandboxToolCacheDirs(cacheRoot, sharedCacheRoot)
    const cacheKey = `${normalizeDirKey(cacheRoot)}|${normalizeDirKey(sharedCacheRoot)}`
    const siteCustomizePath = path.win32.join(dirs.pythonSiteCustomize, "sitecustomize.py")
    const { pathEntries } = LocalSandbox.buildSandboxToolEnv(cacheRoot, sharedCacheRoot)
    const allDirs = [
      dirs.root,
      dirs.sharedRoot,
      dirs.npmCache,
      dirs.npmPrefix,
      dirs.yarnCache,
      dirs.yarnGlobal,
      dirs.pnpmHome,
      dirs.pnpmStore,
      dirs.corepackHome,
      dirs.nodeGypCache,
      dirs.playwrightBrowsers,
      dirs.puppeteerCache,
      dirs.cypressCache,
      dirs.electronCache,
      dirs.electronBuilderCache,
      dirs.goPath,
      dirs.goModCache,
      dirs.goBin,
      dirs.goBuildCache,
      dirs.cargoHome,
      dirs.rustupHome,
      dirs.nugetPackages,
      dirs.nugetHttpCache,
      dirs.nugetScratch,
      dirs.dotnetHome,
      dirs.gemHome,
      dirs.bundleHome,
      dirs.pythonUserBase,
      dirs.pythonSiteCustomize,
      ...dirs.pythonScriptDirs,
      dirs.pipCache,
      dirs.uvCache,
      dirs.pipxHome,
      dirs.pipxBin,
      dirs.poetryCache,
      dirs.poetryConfig,
      dirs.poetryData,
      dirs.condaPkgs,
      dirs.gradleHome,
      dirs.mavenRepo,
      dirs.sbtBase,
      dirs.ivyHome,
      dirs.coursierCache,
      dirs.vcpkgCache,
      dirs.tempDir,
      dirs.xdgCache,
      ...pathEntries
    ]
    const uniqueDirs = Array.from(new Set(allDirs.map((dir) => path.win32.normalize(dir))))
    return { cacheKey, uniqueDirs, siteCustomizePath }
  }

  private static async prepareSandboxCacheDirs(
    cacheRoot: string,
    sharedCacheRoot = cacheRoot
  ): Promise<string[]> {
    const { cacheKey, uniqueDirs, siteCustomizePath } = LocalSandbox.describeSandboxCacheDirs(
      cacheRoot,
      sharedCacheRoot
    )
    const cachedDirs = LocalSandbox._preparedSandboxCacheDirs.get(cacheKey)
    if (cachedDirs) {
      if (await pathExists(siteCustomizePath)) {
        return cachedDirs
      }
      LocalSandbox._preparedSandboxCacheDirs.delete(cacheKey)
    }
    const existing = LocalSandbox._sandboxCachePreparePromises.get(cacheKey)
    if (existing) return existing

    const task = (async (): Promise<string[]> => {
      let prepared = true
      await mapLimit(uniqueDirs, LocalSandbox.SANDBOX_CACHE_PREPARE_CONCURRENCY, async (dir) => {
        try {
          await fs.mkdir(dir, { recursive: true })
        } catch (err) {
          prepared = false
          console.warn(`[LocalSandbox] failed to prepare sandbox cache dir ${dir}: ${err}`)
        }
      })
      try {
        await fs.writeFile(siteCustomizePath, PYTHON_TEMP_ACL_SITE_CUSTOMIZE, "utf8")
      } catch (err) {
        prepared = false
        console.warn(`[LocalSandbox] failed to prepare Python sandbox sitecustomize: ${err}`)
      }
      if (prepared) {
        LocalSandbox._preparedSandboxCacheDirs.set(cacheKey, uniqueDirs)
      }
      return uniqueDirs
    })()

    LocalSandbox._sandboxCachePreparePromises.set(cacheKey, task)
    task
      .finally(() => {
        if (LocalSandbox._sandboxCachePreparePromises.get(cacheKey) === task) {
          LocalSandbox._sandboxCachePreparePromises.delete(cacheKey)
        }
      })
      .catch(() => {
        /* handled by caller */
      })
    return task
  }

  private static buildWritableRootsOverride(roots: string[]): string | undefined {
    if (roots.length === 0) return undefined
    return `sandbox_workspace_write.writable_roots=[${roots.map(tomlBasicString).join(",")}]`
  }

  private static createBaseWindowsSandboxExecutionPlan(
    mode: WindowsSandboxMode
  ): WindowsSandboxExecutionPlan {
    return {
      mode,
      writableRoots: []
    }
  }

  private static buildWindowsSandboxExecutionPlan(
    _command: string,
    mode: WindowsSandboxMode,
    sandboxCacheRoots: string[]
  ): WindowsSandboxExecutionPlan {
    const plan = LocalSandbox.createBaseWindowsSandboxExecutionPlan(mode)
    if (mode === "elevated" || mode === "unelevated") {
      plan.writableRoots.push(...sandboxCacheRoots)
    }
    return plan
  }

  private static buildSerializedExecutionKey(
    runId: string,
    workingDir: string,
    sandboxMode: WindowsSandboxMode
  ): string {
    return `${runId}|${normalizeDirKey(workingDir)}|${sandboxMode}`
  }

  private static getExecutionGate(key: string): ExecutionGate {
    let gate = LocalSandbox._executionGates.get(key)
    if (!gate) {
      gate = {
        activeShared: 0,
        exclusiveHeld: false,
        promoted: 0,
        sharedQueue: [],
        exclusiveQueue: []
      }
      LocalSandbox._executionGates.set(key, gate)
    }
    return gate
  }

  private static drainExecutionGate(gate: ExecutionGate, sharedLimit: number): void {
    // A handed-off process still owns its Windows slot. Reject only requests
    // that would need it to exit; keep any spare parallel-safe capacity usable.
    if (gate.promoted > 0) {
      for (const wait of gate.exclusiveQueue.splice(0)) wait(true)
      if (gate.exclusiveHeld || gate.promoted >= sharedLimit) {
        for (const wait of gate.sharedQueue.splice(0)) wait(true)
      }
    }
    if (gate.exclusiveHeld) return

    if (gate.activeShared === 0 && gate.exclusiveQueue.length > 0) {
      const nextExclusive = gate.exclusiveQueue.shift()
      if (nextExclusive) {
        gate.exclusiveHeld = true
        nextExclusive()
      }
      return
    }

    if (gate.exclusiveQueue.length > 0) return

    while (gate.activeShared < sharedLimit && gate.sharedQueue.length > 0) {
      const nextShared = gate.sharedQueue.shift()
      if (!nextShared) break
      gate.activeShared += 1
      nextShared()
    }
  }

  private static releaseExecutionGate(
    key: string,
    gate: ExecutionGate,
    mode: ExecutionConcurrencyMode,
    sharedLimit: number
  ): void {
    if (mode === "exclusive") {
      gate.exclusiveHeld = false
    } else {
      gate.activeShared = Math.max(0, gate.activeShared - 1)
    }

    LocalSandbox.drainExecutionGate(gate, sharedLimit)
    if (
      !gate.exclusiveHeld &&
      gate.activeShared === 0 &&
      gate.exclusiveQueue.length === 0 &&
      gate.sharedQueue.length === 0
    ) {
      LocalSandbox._executionGates.delete(key)
    }
  }

  private static async acquireExecutionGate(
    key: string,
    mode: ExecutionConcurrencyMode,
    sharedLimit: number,
    signal: AbortSignal
  ): Promise<() => void> {
    signal.throwIfAborted()
    const gate = LocalSandbox.getExecutionGate(key)
    const queue = mode === "exclusive" ? gate.exclusiveQueue : gate.sharedQueue
    return new Promise<() => void>((resolve, reject) => {
      const cancel = () => {
        const index = queue.indexOf(grant)
        if (index < 0) return
        queue.splice(index, 1)
        reject(signal.reason)
        // A cancelled writer may have been the only barrier to parallel reads.
        LocalSandbox.drainExecutionGate(gate, sharedLimit)
      }
      const grant = (busy = false) => {
        signal.removeEventListener("abort", cancel)
        if (busy) {
          reject(new WorkspaceExecutionLockUnavailableError("background"))
          return
        }
        resolve(() => LocalSandbox.releaseExecutionGate(key, gate, mode, sharedLimit))
      }
      queue.push(grant)
      signal.addEventListener("abort", cancel, { once: true })
      LocalSandbox.drainExecutionGate(gate, sharedLimit)
    })
  }

  private static async runExecutionWithConcurrency<T>(
    key: string,
    mode: ExecutionConcurrencyMode,
    task: (admission: WorkspaceAdmission) => Promise<T>,
    signal?: AbortSignal,
    handoff?: AbortSignal
  ): Promise<T> {
    const admission = new WorkspaceAdmission(signal)
    admission.stage = "command"
    let release: (() => void) | undefined
    let promotedGate: ExecutionGate | undefined
    const promote = () => {
      promotedGate = LocalSandbox.getExecutionGate(key)
      promotedGate.promoted++
      LocalSandbox.drainExecutionGate(promotedGate, LocalSandbox.PARALLEL_SAFE_EXECUTION_LIMIT)
    }
    try {
      release = await LocalSandbox.acquireExecutionGate(
        key,
        mode,
        LocalSandbox.PARALLEL_SAFE_EXECUTION_LIMIT,
        admission.signal
      )
      admission.check()
      if (handoff?.aborted) promote()
      else handoff?.addEventListener("abort", promote, { once: true })
      return await task(admission)
    } finally {
      handoff?.removeEventListener("abort", promote)
      if (promotedGate) promotedGate.promoted--
      admission.dispose()
      release?.()
    }
  }

  private static async runSerializedExecution<T>(
    key: string,
    task: (admission: WorkspaceAdmission) => Promise<T>,
    signal?: AbortSignal,
    handoff?: AbortSignal
  ): Promise<T> {
    return LocalSandbox.runExecutionWithConcurrency(key, "exclusive", task, signal, handoff)
  }

  private static async runParallelSafeExecution<T>(
    key: string,
    task: (admission: WorkspaceAdmission) => Promise<T>,
    signal?: AbortSignal,
    handoff?: AbortSignal
  ): Promise<T> {
    return LocalSandbox.runExecutionWithConcurrency(key, "shared", task, signal, handoff)
  }

  static prewarmForWorkspace(
    workspacePath: string,
    windowsSandbox: WindowsSandboxMode = getWindowsSandboxMode(),
    env?: Record<string, string>
  ): void {
    if (process.platform !== "win32" || windowsSandbox === "none") return

    if (windowsSandbox === "readonly") {
      void LocalSandbox.getElevationState().catch((err) => {
        console.warn("[LocalSandbox] failed to prewarm elevation state:", err)
      })
    }

    void LocalSandbox.resolveWindowsSandboxShell().catch((err) => {
      console.warn("[LocalSandbox] failed to prewarm sandbox shell:", err)
    })

    void LocalSandbox.resolvePythonDir().catch((err) => {
      console.warn("[LocalSandbox] failed to prewarm Python dir:", err)
    })

    if (!workspacePath) return

    void (async () => {
      const workspaceValidation =
        windowsSandbox === "elevated" ? await validateElevatedWorkspaceRoot(workspacePath) : null
      if (workspaceValidation && (!workspaceValidation.ok || !workspaceValidation.resolved)) return

      const resolvedWorkspace = workspaceValidation?.resolved ?? path.resolve(workspacePath)
      const baseEnv = env ?? ({ ...process.env } as Record<string, string>)
      const cacheRoot = await LocalSandbox.buildSandboxCacheRoot(baseEnv, resolvedWorkspace)
      const sharedCacheRoot = LocalSandbox.buildSharedSandboxCacheRoot(baseEnv)

      void LocalSandbox.prepareSandboxCacheDirs(cacheRoot, sharedCacheRoot).catch((err) => {
        console.warn("[LocalSandbox] failed to prewarm sandbox cache dirs:", err)
      })

      if (windowsSandbox === "elevated") {
        const cacheRoots = Array.from(
          new Set([cacheRoot, sharedCacheRoot].map((dir) => path.win32.normalize(dir)))
        )
        void LocalSandbox.prewarmElevatedWorkspaceRoots(resolvedWorkspace, cacheRoots).catch(
          (err) => {
            console.warn("[LocalSandbox] failed to prewarm elevated workspace roots:", err)
          }
        )
      }
    })().catch((err) => {
      console.warn("[LocalSandbox] failed to schedule sandbox prewarm:", err)
    })
  }

  static prewarmForWorkspaces(
    workspacePaths: string[],
    windowsSandbox: WindowsSandboxMode = getWindowsSandboxMode(),
    env?: Record<string, string>
  ): void {
    for (const workspacePath of workspacePaths) {
      if (!workspacePath || typeof workspacePath !== "string") continue
      LocalSandbox.prewarmForWorkspace(workspacePath, windowsSandbox, env)
    }
  }

  private static async buildElevatedWorkspaceCacheRoots(
    workspacePath: string,
    env?: Record<string, string>
  ): Promise<{ resolvedWorkspace: string; cacheRoots: string[] }> {
    const resolvedWorkspace = path.resolve(workspacePath)
    const baseEnv = env ?? ({ ...process.env } as Record<string, string>)
    const cacheRoot = await LocalSandbox.buildSandboxCacheRoot(baseEnv, resolvedWorkspace)
    const sharedCacheRoot = LocalSandbox.buildSharedSandboxCacheRoot(baseEnv)
    const cacheRoots = Array.from(
      new Set([cacheRoot, sharedCacheRoot].map((dir) => path.win32.normalize(dir)))
    )
    return { resolvedWorkspace, cacheRoots }
  }

  private static async areElevatedWorkspaceRootsPrepared(
    workingDir: string,
    cacheRoots: string[]
  ): Promise<boolean> {
    return areElevatedRootsPreparedAsync(
      LocalSandbox.getElevatedPrepareRoots(workingDir, cacheRoots)
    )
  }

  private static shouldPromptForWorkspaceSwitchSetup(error?: string): boolean {
    if (!error) return false
    if (error === "initial elevated setup pending") return true
    const lower = error.toLowerCase()
    return (
      lower.includes("icacls exited 5") ||
      lower.includes("access is denied") ||
      lower.includes("access denied") ||
      lower.includes("permission denied") ||
      error.includes("拒绝访问")
    )
  }

  static async prepareWorkspaceForSelection(
    workspacePath: string,
    windowsSandbox: WindowsSandboxMode = getWindowsSandboxMode(),
    env?: Record<string, string>
  ): Promise<WorkspaceSwitchPreparationResult> {
    if (process.platform !== "win32" || !workspacePath || windowsSandbox !== "elevated") {
      return { ready: true, prompted: false }
    }

    const workspaceValidation = await validateElevatedWorkspaceRoot(workspacePath)
    if (!workspaceValidation.ok || !workspaceValidation.resolved) {
      return {
        ready: false,
        prompted: false,
        reason:
          workspaceValidation.reason === "system-sensitive-path"
            ? "system-sensitive-path"
            : "invalid-workspace-path",
        error: workspaceValidation.error || "Elevated 工作区路径无效。"
      }
    }

    const { resolvedWorkspace, cacheRoots } = await LocalSandbox.buildElevatedWorkspaceCacheRoots(
      workspaceValidation.resolved,
      env
    )
    if (await LocalSandbox.areElevatedWorkspaceRootsPrepared(resolvedWorkspace, cacheRoots)) {
      return { ready: true, prompted: false }
    }

    const preflight = await LocalSandbox.ensureElevatedWorkspaceSetup(
      resolvedWorkspace,
      cacheRoots,
      false
    )
    if (preflight.ready) {
      return { ready: true, prompted: false }
    }

    const preflightError = preflight.error || "未知错误"
    if (!LocalSandbox.shouldPromptForWorkspaceSwitchSetup(preflightError)) {
      return { ready: false, prompted: false, error: preflightError }
    }

    const promptedSetup = await LocalSandbox.ensureElevatedWorkspaceSetup(
      resolvedWorkspace,
      cacheRoots,
      true
    )
    if (!promptedSetup.ready) {
      return {
        ready: false,
        prompted: true,
        error: promptedSetup.error || preflightError
      }
    }

    return { ready: true, prompted: true }
  }

  private static buildElevatedSandboxEnvPreamble(
    shellBase: string,
    cacheRoot: string,
    sharedCacheRoot = cacheRoot,
    hostEnv?: Record<string, string>,
    runtime?: PluginPython
  ): string {
    const profileRoot = LocalSandbox.getElevatedSandboxUserProfileRoot(true)
    const homeDrive = path.win32.parse(profileRoot).root.replace(/\\$/, "")
    const homePath = profileRoot.slice(homeDrive.length) || "\\"
    const localAppData = path.win32.join(profileRoot, "AppData", "Local")
    const roamingAppData = path.win32.join(profileRoot, "AppData", "Roaming")
    const toolEnv = LocalSandbox.buildSandboxToolEnv(cacheRoot, sharedCacheRoot)
    const toolDirs = LocalSandbox.getSandboxToolCacheDirs(cacheRoot, sharedCacheRoot)
    const pathPrefix = [runtime && path.win32.dirname(runtime.python), ...new Set(toolEnv.pathEntries)]
      .filter(Boolean).join(";")
    const pythonPath = [toolDirs.pythonSiteCustomize, runtime?.vendor, runtime?.extra].filter(Boolean).join(";")
    // Redirect standard Windows profile env vars to the sandbox user's persistent profile.
    // The sandbox user (CodexSandboxOnline) has full control over its own profile, so all
    // non-overridden tools can read/write their default cache locations under
    // USERPROFILE/APPDATA/LOCALAPPDATA. Tool installs/caches that need to survive across
    // elevated/unelevated commands are redirected to the app-owned persistent cache root,
    // which is passed to Codex as a writable_root so setup grants the capability SID.
    const envOverrides: Array<[string, string]> = [
      ["USERPROFILE", profileRoot],
      ["HOME", profileRoot],
      ["HOMEDRIVE", homeDrive],
      ["HOMEPATH", homePath],
      ["APPDATA", roamingAppData],
      ["LOCALAPPDATA", localAppData],
      ["USERNAME", WINDOWS_SANDBOX_ONLINE_USERNAME],
      ["LOGNAME", WINDOWS_SANDBOX_ONLINE_USERNAME],
      ...toolEnv.env
    ]

    if (runtime) {
      envOverrides.push(["CMB_PYTHON", runtime.python], ["PYTHONHOME", ""],
        ["PYTHONNOUSERSITE", "1"], ["PYTHONDONTWRITEBYTECODE", "1"],
        ["NoDefaultCurrentDirectoryInExePath", "1"])
    }

    // Preserve host user's JAVA_HOME so the sandbox user can locate the JDK.
    // The sandbox user's own profile has no JDK; without this, tools that depend
    // on JAVA_HOME (javac, mvn, gradle, etc.) fail with "JAVA_HOME not found".
    const hostJavaHome = process.env.JAVA_HOME
    if (hostJavaHome) {
      envOverrides.push(["JAVA_HOME", hostJavaHome])
    }

    // Maven-specific JVM strategy:
    //   JAVA_TOOL_OPTIONS → encoding only; do not set user.home globally.
    //   MAVEN_OPTS        → maven.repo.local under the app-owned writable cache root.
    // This avoids conflicting -Duser.home values while keeping Maven writes inside the
    // same writable-root mechanism Codex grants for elevated workspace-write.
    // Maven commands are routed to unelevated mode before this path, so the real user's
    // ~/.m2/settings.xml remains available without exposing the host profile in elevated mode.
    // Force UTF-8 encoding for all JVM output to match our chcp 65001 / [Console]::OutputEncoding=UTF8 preamble.
    // Without this, Java defaults to system encoding (GBK on Chinese Windows) → garbled output in PowerShell.
    const javaUtf8Flags =
      "-Dfile.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8"
    const javaToolFlags = javaUtf8Flags
    const mavenFlags = `${javaUtf8Flags} -Dmaven.repo.local=${toolDirs.mavenRepo}`
    // sbt/ivy: keep writable state out of the host user's real ~/.sbt / ~/.ivy2.
    const sbtFlags = `-Dsbt.global.base=${toolDirs.sbtBase} -Divy.home=${toolDirs.ivyHome}`

    // Inject git config for the sandbox user via GIT_CONFIG_COUNT/KEY/VALUE (git ≥ 2.31):
    //   * http.sslBackend=openssl — sandbox user lacks access to the Windows LSA so SChannel
    //     credential init fails; OpenSSL works under restricted tokens.
    //   * safe.directory=*       — the elevated sandbox runs as CodexSandboxOnline but the
    //     repo is owned by the host user, which trips git's "dubious ownership" check on every
    //     command. Trusting all paths inside the sandbox shell is safe — Codex's sandbox token
    //     already restricts what the user can read/write at the OS level.
    const gitConfigEntries: Array<readonly [string, string]> = [
      ["http.sslBackend", "openssl"],
      ["safe.directory", "*"]
    ]
    const worktreeExcludesFile = hostEnv?.[WORKTREE_INTERNAL_EXCLUDES_ENV]
    if (worktreeExcludesFile) {
      gitConfigEntries.push(["core.excludesFile", worktreeExcludesFile])
    }
    const gitSslCmd = gitConfigEnvironmentPreamble("cmd", gitConfigEntries)
    const gitSslPs = gitConfigEnvironmentPreamble("powershell", gitConfigEntries)

    // The elevated sandbox runs as CodexSandboxOnline whose registry PATH only has System32.
    // codex.exe's CreateProcessAsUser loads that minimal PATH — the main-process PATH (with
    // Maven, Gradle, custom tools, etc.) is NOT inherited. Inject the host PATH here so the
    // command shell sees the full toolchain.  Strip MSYS2 usr/bin paths first — those binaries
    // crash under restricted tokens (DLL 0xC0000135).
    const rawHostPath = hostEnv?.PATH ?? hostEnv?.Path ?? process.env.PATH ?? ""
    const filteredHostPath = rawHostPath
      .split(";")
      .filter((p) => {
        const lower = p.toLowerCase()
        return !(lower.includes("\\usr\\bin") && lower.includes("git"))
      })
      .join(";")

    if (shellBase === "cmd") {
      const base = envOverrides
        .map(([key, value]) => `set "${key}=${cmdSetLiteral(value)}"`)
        .join(" & ")
      const fullPrefix = [pathPrefix, filteredHostPath].filter(Boolean).join(";")
      const pathPreamble = fullPrefix ? `set "PATH=${cmdSetLiteral(fullPrefix)};%PATH%"` : ""
      const pythonPathPreamble = `set "PYTHONPATH=${cmdSetLiteral(pythonPath)};%PYTHONPATH%"`
      const jvmOpts = `set "JAVA_TOOL_OPTIONS=%JAVA_TOOL_OPTIONS% ${cmdSetLiteral(javaToolFlags)}" & set "MAVEN_OPTS=%MAVEN_OPTS% ${cmdSetLiteral(mavenFlags)}" & set "SBT_OPTS=%SBT_OPTS% ${cmdSetLiteral(sbtFlags)}"`
      const nodeOptions = 'set "NODE_OPTIONS="'
      return [base, pathPreamble, pythonPathPreamble, jvmOpts, nodeOptions, gitSslCmd]
        .filter(Boolean)
        .join(" & ")
    }

    if (shellBase === "pwsh" || shellBase === "powershell") {
      const base = envOverrides
        .map(([key, value]) => `$env:${key}=${powershellSingleQuote(value)}`)
        .join("; ")
      const fullPrefix = [pathPrefix, filteredHostPath].filter(Boolean).join(";")
      const pathPreamble = fullPrefix
        ? `$env:PATH=${powershellSingleQuote(fullPrefix)} + ';' + $env:PATH`
        : ""
      const pythonPathPreamble = `$env:PYTHONPATH=${powershellSingleQuote(pythonPath)} + $(if ($env:PYTHONPATH) { ';' + $env:PYTHONPATH } else { '' })`
      const javaToolFlagsEscaped = javaToolFlags.replace(/\\/g, "\\\\")
      const mavenFlagsEscaped = mavenFlags.replace(/\\/g, "\\\\")
      const sbtFlagsEscaped = sbtFlags.replace(/\\/g, "\\\\")
      const jvmOpts = `$env:JAVA_TOOL_OPTIONS="$($env:JAVA_TOOL_OPTIONS) ${javaToolFlagsEscaped}"; $env:MAVEN_OPTS="$($env:MAVEN_OPTS) ${mavenFlagsEscaped}"; $env:SBT_OPTS="$($env:SBT_OPTS) ${sbtFlagsEscaped}"`
      const nodeOptions = "$env:NODE_OPTIONS=$null"
      return [base, pathPreamble, pythonPathPreamble, jvmOpts, nodeOptions, gitSslPs]
        .filter(Boolean)
        .join("; ")
    }

    return ""
  }

  /**
   * Build JVM + Python environment preamble for unelevated sandbox mode.
   * Unelevated mode runs as the same user but with a restricted token that only allows
   * writing to the workspace dir and configured writable_roots. Tool caches/user installs
   * are redirected to the same app-owned persistent cache root used by elevated mode.
   * No user.home redirect needed — keep JVM home behavior aligned with Codex.
   */
  private static buildUnelevatedEnvPreamble(
    shellBase: string,
    cacheRoot: string,
    sharedCacheRoot = cacheRoot,
    runtime?: PluginPython
  ): string {
    const toolEnv = LocalSandbox.buildSandboxToolEnv(cacheRoot, sharedCacheRoot)
    const toolDirs = LocalSandbox.getSandboxToolCacheDirs(cacheRoot, sharedCacheRoot)
    const pathPrefix = [runtime && path.win32.dirname(runtime.python), ...new Set(toolEnv.pathEntries)]
      .filter(Boolean).join(";")

    // ── JVM flags ──
    const javaUtf8Flags =
      "-Dfile.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8"
    const javaToolFlags = javaUtf8Flags
    const mavenFlags = `${javaUtf8Flags} -Dmaven.repo.local=${toolDirs.mavenRepo}`
    // sbt/ivy
    const sbtFlags = `-Dsbt.global.base=${toolDirs.sbtBase} -Divy.home=${toolDirs.ivyHome}`

    if (shellBase === "cmd") {
      const toolCache = toolEnv.env
        .map(([key, value]) => `set "${key}=${cmdSetLiteral(value)}"`)
        .join(" & ")
      const pathPreamble = pathPrefix ? `set "PATH=${cmdSetLiteral(pathPrefix)};%PATH%"` : ""
      const pythonPathPreamble = `set "PYTHONPATH=${cmdSetLiteral(toolDirs.pythonSiteCustomize)};%PYTHONPATH%"`
      const jvmOpts = `set "JAVA_TOOL_OPTIONS=%JAVA_TOOL_OPTIONS% ${cmdSetLiteral(javaToolFlags)}" & set "MAVEN_OPTS=%MAVEN_OPTS% ${cmdSetLiteral(mavenFlags)}" & set "SBT_OPTS=%SBT_OPTS% ${cmdSetLiteral(sbtFlags)}"`
      const nodeOptions = 'set "NODE_OPTIONS="'
      return [toolCache, pathPreamble, pythonPathPreamble, jvmOpts, nodeOptions]
        .filter(Boolean)
        .join(" & ")
    }

    if (shellBase === "pwsh" || shellBase === "powershell") {
      const toolCache = toolEnv.env
        .map(([key, value]) => `$env:${key}=${powershellSingleQuote(value)}`)
        .join("; ")
      const pathPreamble = pathPrefix
        ? `$env:PATH=${powershellSingleQuote(pathPrefix)} + ';' + $env:PATH`
        : ""
      const pythonPathPreamble = `$env:PYTHONPATH=${powershellSingleQuote(toolDirs.pythonSiteCustomize)} + $(if ($env:PYTHONPATH) { ';' + $env:PYTHONPATH } else { '' })`
      const javaToolFlagsEscaped = javaToolFlags.replace(/\\/g, "\\\\")
      const mavenFlagsEscaped = mavenFlags.replace(/\\/g, "\\\\")
      const sbtFlagsEscaped = sbtFlags.replace(/\\/g, "\\\\")
      const jvmOpts = `$env:JAVA_TOOL_OPTIONS="$($env:JAVA_TOOL_OPTIONS) ${javaToolFlagsEscaped}"; $env:MAVEN_OPTS="$($env:MAVEN_OPTS) ${mavenFlagsEscaped}"; $env:SBT_OPTS="$($env:SBT_OPTS) ${sbtFlagsEscaped}"`
      const nodeOptions = "$env:NODE_OPTIONS=$null"
      return [toolCache, pathPreamble, pythonPathPreamble, jvmOpts, nodeOptions]
        .filter(Boolean)
        .join("; ")
    }

    return ""
  }

  private static shouldFallbackToUnelevatedForNetworkAuth(output: string): boolean {
    const lower = output.toLowerCase()
    return (
      lower.includes("sec_e_no_credentials") ||
      lower.includes("no credentials are available in the security package") ||
      output.includes("安全包中没有凭据") ||
      (lower.includes("schannel") && lower.includes("credential")) ||
      (output.includes("Invoke-WebRequest") && output.includes("认证失败")) ||
      // SSL certificate errors: elevated sandbox user's certificate store is empty,
      // missing corporate CA root certs needed for HTTPS inspection/proxy
      lower.includes("certificate_verify_failed") ||
      lower.includes("unable to get local issuer certificate") ||
      (lower.includes("ssl") && lower.includes("certificate") && lower.includes("verify")) ||
      // SSH authentication failures: elevated sandbox user's USERPROFILE points to the
      // sandbox account's home dir (~/.ssh is empty), so SSH key auth always fails.
      lower.includes("permission denied (publickey") ||
      lower.includes("no supported authentication methods available") ||
      lower.includes("could not read from remote repository") ||
      // Permission errors: elevated sandbox user may lack write access to TEMP,
      // site-packages, or other directories that pip/npm/cargo need
      (lower.includes("permission denied") && lower.includes("errno 13")) ||
      (lower.includes("oserror") && lower.includes("permission denied")) ||
      lower.includes("accessdeniedexception") ||
      lower.includes("access is denied")
    )
  }

  /**
   * Decide whether a non-zero exit was *likely* caused by the sandbox restricting the
   * command — i.e. running the same command outside the sandbox might succeed. Models
   * Codex's `is_likely_sandbox_denied` (codex-rs/core/src/exec.rs):
   *
   *   1. Skip if the command succeeded.
   *   2. If the output contains any sandbox-denial keyword, return true.
   *   3. Otherwise return false.
   *
   * We extend Codex's Linux/macOS-first keyword list with Windows-specific signals
   * (Access is denied, WinError 5/1314, dubious ownership, spawn EPERM, …) because
   * Codex's wall of "permission denied" is mostly POSIX phrasing.
   */
  static isLikelySandboxDenied(exitCode: number | null, output: string, command?: string): boolean {
    if (exitCode === 0 || !output) return false
    const lower = output.toLowerCase()
    if (LocalSandbox.SANDBOX_DENIED_KEYWORDS.some((needle) => lower.includes(needle))) {
      return true
    }
    return Boolean(
      command && LocalSandbox.isCommandSpecificSandboxRetryCandidate(exitCode, command, lower)
    )
  }

  private static isCommandSpecificSandboxRetryCandidate(
    exitCode: number | null,
    command: string,
    lowerOutput: string
  ): boolean {
    if (
      LocalSandbox.isGitInteractiveAuthCommand(command) &&
      (LocalSandbox.isGitAuthPromptFailure(lowerOutput) ||
        LocalSandbox.shouldFallbackToUnelevatedForNetworkAuth(lowerOutput))
    ) {
      return true
    }
    return (
      exitCode === 124 &&
      LocalSandbox.isSparseSandboxTimeoutOutput(lowerOutput) &&
      LocalSandbox.isLikelyInteractiveNetworkCommand(command)
    )
  }

  private static isGitAuthPromptFailure(lowerOutput: string): boolean {
    return (
      lowerOutput.includes("terminal prompts disabled") ||
      lowerOutput.includes("could not read username") ||
      lowerOutput.includes("could not read password")
    )
  }

  private static isSparseSandboxTimeoutOutput(lowerOutput: string): boolean {
    if (
      !lowerOutput.includes(LocalSandbox.TIMEOUT_METADATA_SENTINEL) ||
      !lowerOutput.includes(LocalSandbox.TIMEOUT_METADATA_REASON)
    ) {
      return false
    }
    const substantiveOutput = lowerOutput
      .replace(/<execute_metadata>[\s\S]*?<\/execute_metadata>/g, "")
      .replace(/\[stderr\]/g, "")
      .replace(/<no output>/g, "")
      .trim()
    return substantiveOutput.length <= LocalSandbox.SPARSE_TIMEOUT_OUTPUT_MAX_CHARS
  }

  private static isLikelyInteractiveNetworkCommand(command: string): boolean {
    const cmd = command.trim().toLowerCase()
    return (
      LocalSandbox.isGitInteractiveAuthCommand(command) ||
      /\b(?:ssh|scp|sftp|rsync)(?:\.exe)?\b/.test(cmd) ||
      /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)(?:\.exe)?\b/.test(cmd) ||
      /\bpip(?:3(?:\.\d+)?)?(?:\.exe|\.cmd|\.bat)?\s+(?:install|download|wheel)\b/.test(cmd) ||
      /\b(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?(?:\s+-\d+(?:\.\d+)?)?\s+-m\s+pip\s+(?:install|download|wheel)\b/.test(
        cmd
      ) ||
      /\buv(?:\.exe|\.cmd|\.bat)?\s+(?:pip\s+(?:install|sync)|sync|add|remove|lock|tool\s+install)\b/.test(
        cmd
      ) ||
      /\bpipx(?:\.exe|\.cmd|\.bat)?\s+(?:install|run|runpip|upgrade|upgrade-all)\b/.test(cmd) ||
      /\bpoetry\s+(?:install|add|update)\b/.test(cmd) ||
      /\bconda\s+(?:install|create|update)\b/.test(cmd) ||
      /\bnpm\s+(?:install|i|ci|update)\b/.test(cmd) ||
      /\bnpx\s/.test(cmd) ||
      /\byarn\s+(?:add|install|upgrade)\b/.test(cmd) ||
      /\bpnpm\s+(?:add|install|i|update)\b/.test(cmd) ||
      /\bcargo\s+(?:fetch|install)\b/.test(cmd) ||
      /\bgo\s+(?:get|install|mod\s+download)\b/.test(cmd) ||
      /\bdotnet\s+restore\b/.test(cmd)
    )
  }

  /**
   * Keywords whose presence in a command's output strongly suggests a sandbox-induced
   * failure. Lowercase comparisons only.
   *
   * Codex's original 7 (LF-family) + Windows-specific additions for elevated/unelevated
   * Codex Windows sandbox modes that Codex itself doesn't ship signals for.
   */
  static readonly SANDBOX_DENIED_KEYWORDS: readonly string[] = [
    // Codex's Linux/macOS-flavored set:
    "operation not permitted",
    "permission denied",
    "read-only file system",
    "seccomp",
    "sandbox",
    "landlock",
    "failed to write file",
    // Windows additions:
    "access is denied", // cmd.exe / icacls / Win32 ERROR_ACCESS_DENIED
    "拒绝访问", // Chinese Windows variant of the above
    "winerror 5", // Python OSError on Win ERROR_ACCESS_DENIED
    "winerror 1314", // Python OSError on Win SeAssignPrimaryToken etc.
    "dubious ownership", // git when host user owns the repo, sandbox runs as different user
    "spawn eperm", // libuv named pipe creation under WRITE_RESTRICTED token
    "eacces: permission", // Node fs syscall errors
    "eperm: operation", // Node fs syscall errors
    "permissionerror: [errno 13", // Python explicit
    "createprocesswithlogonw failed" // elevated mode: domain GPO blocking SeInteractiveLogonRight
  ]

  /**
   * For known failure patterns whose recovery is *not* "retry this one command outside the
   * sandbox" but rather "change a setting / talk to IT", return a tailored guidance string
   * for the approval prompt. Returning null falls back to the generic "command failed,
   * retry without sandbox?" message.
   *
   * Currently special-cases:
   *   - Win32 error 1385 from CreateProcessWithLogonW (elevated sandbox): this means the
   *     domain or local security policy denies SeInteractiveLogonRight to the dedicated
   *     sandbox user, and *every* subsequent elevated command will hit the same wall.
   *     Telling the user to switch sandbox mode is more useful than a per-command bypass.
   */
  static getSandboxBypassGuidance(output: string): string | null {
    if (!output) return null
    const lower = output.toLowerCase()
    if (
      lower.includes("createprocesswithlogonw failed: 1385") ||
      (lower.includes("windows sandbox failed") && lower.includes("1385"))
    ) {
      return [
        "Elevated 沙箱无法在这台电脑上启动子进程。",
        "原因：Windows 域/本地安全策略不允许沙箱用户（CodexSandboxOnline）进行本地登录（错误 1385 / SeInteractiveLogonRight 缺失）。",
        "建议：到「设置 → 沙箱模式」切换为 Unelevated；或先允许这次在沙箱外运行该命令（之后每条命令都会再问，不便建议直接换模式）。"
      ].join("\n")
    }
    return null
  }

  /**
   * Detect commands that are known to fail in elevated mode due to permission/cert issues.
   * These are routed directly to unelevated mode to avoid wasted elevated attempt.
   */
  /**
   * Cache for isPythonCliTool results to avoid repeated filesystem lookups.
   * Key: executable name (lowercase), Value: whether it lives in a Python Scripts dir.
   */
  private static _pythonCliCache = new Map<string, boolean>()

  /**
   * True when the resolved Python install lives under the real user's profile
   * (e.g. per-user install at %LOCALAPPDATA%\Programs\Python\... or the MS Store
   * alias under %LOCALAPPDATA%\Microsoft\WindowsApps). The elevated sandbox user
   * (CodexSandboxOnline) cannot read the real user's profile, so PATH lookups for
   * python/py resolve to unreadable paths and fail with CommandNotFoundException.
   * Bare python/py invocations must route to unelevated mode to keep real-user identity.
   */
  private static isPythonUnderUserProfile(pyDir = LocalSandbox._pythonDir): boolean {
    // Uses the prewarmed cache populated by resolvePythonDir() in the constructor.
    // If the async lookup hasn't completed yet, return false (no routing) — elevated
    // will attempt normally; worst case one failed attempt before cache fills.
    const userProfile = process.env.USERPROFILE
    if (!pyDir || !userProfile) return false
    const normProfile = userProfile.toLowerCase().replace(/[\\/]+$/, "")
    const normPy = pyDir.toLowerCase()
    return (
      normPy === normProfile ||
      normPy.startsWith(normProfile + "\\") ||
      normPy.startsWith(normProfile + "/")
    )
  }

  /**
   * Returns true if the command's executable is located in a Python Scripts
   * directory on PATH. Detects any pip-installed CLI tool automatically without
   * requiring a hardcoded allowlist.
   *
   * These tools rely on USERPROFILE/HOME/APPDATA to find their config and cache.
   * In elevated mode those env vars point to the sandbox user's profile (which
   * may not exist), causing empty-string path resolution → EPERM lstat ''.
   * Running them in unelevated mode keeps the real user identity, fixing the issue.
   */
  private static async isPythonCliTool(command: string): Promise<boolean> {
    if (process.platform !== "win32") return false
    // Extract just the executable token (skip shell built-ins or paths with separators)
    const firstToken = command.trim().split(/\s+/)[0]
    if (!firstToken || firstToken.includes("/") || firstToken.includes("\\")) return false
    const exeName = firstToken.toLowerCase().replace(/\.exe$/i, "")
    if (LocalSandbox._pythonCliCache.has(exeName)) {
      return LocalSandbox._pythonCliCache.get(exeName)!
    }
    // Scan PATH for Python Scripts directories and check if the exe lives there
    const pathDirs = (process.env.PATH || "").split(";")
    for (const dir of pathDirs) {
      if (!dir) continue
      const ldir = dir.toLowerCase()
      // Python Scripts dirs always contain both "python" and "script" in the path
      if (!ldir.includes("python") || !ldir.includes("script")) continue
      if (
        (await pathExists(path.join(dir, exeName + ".exe"))) ||
        (await pathExists(path.join(dir, exeName)))
      ) {
        LocalSandbox._pythonCliCache.set(exeName, true)
        return true
      }
    }
    LocalSandbox._pythonCliCache.set(exeName, false)
    return false
  }

  private static async shouldPreferUnelevated(command: string, runtime?: PluginPython): Promise<boolean> {
    const cmd = command.trim().toLowerCase()
    if (
      // Python package managers
      /\bpip(?:3(?:\.\d+)?)?(?:\.exe|\.cmd|\.bat)?\s+(install|download|wheel)\b/.test(cmd) ||
      /\b(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?(?:\s+-\d+(?:\.\d+)?)?\s+-m\s+pip\s+(install|download|wheel)\b/.test(
        cmd
      ) ||
      /\buv(?:\.exe|\.cmd|\.bat)?\s+(pip\s+(install|sync)|sync|add|remove|lock|run|tool\s+install)\b/.test(
        cmd
      ) ||
      /\bpipx(?:\.exe|\.cmd|\.bat)?\s+(install|run|runpip|upgrade|upgrade-all)\b/.test(cmd) ||
      /\bpoetry\s+(install|add|update)\b/.test(cmd) ||
      /\bconda\s+(install|create|update)\b/.test(cmd) ||
      // Node.js
      /\bnpm\s+install\b/.test(cmd) ||
      /\bnpm\s+i\b/.test(cmd) ||
      /\bnpm\s+ci\b/.test(cmd) ||
      /\bnpm\s+update\b/.test(cmd) ||
      /\byarn\s+(add|install|upgrade)\b/.test(cmd) ||
      /\bpnpm\s+(add|install|i|update)\b/.test(cmd) ||
      /\bnpx\s/.test(cmd) ||
      // Rust
      /\bcargo\s+(install|build|test|run|fetch)\b/.test(cmd) ||
      /\brustup\s+(update|install|default)\b/.test(cmd) ||
      // Go — build/test/run auto-download modules when not cached
      /\bgo\s+(build|test|run|get|install|mod\s+download)\b/.test(cmd) ||
      // JVM
      /\bmvnw?(?:\.cmd|\.bat)?\b/.test(cmd) ||
      /\bgradle\b/.test(cmd) ||
      /\bgradlew\b/.test(cmd) ||
      /\bsbt\b/.test(cmd) ||
      // .NET
      /\bdotnet\s+(restore|build|test|run|publish)\b/.test(cmd) ||
      // Ruby
      /\bgem\s+install\b/.test(cmd) ||
      /\bbundle\s+(install|update|add)\b/.test(cmd) ||
      // C/C++
      /\bvcpkg\s+install\b/.test(cmd)
    ) {
      return true
    }

    const isBarePythonCommand = /^\s*(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?(?:\s|$)/i.test(command)
    // Wrappers and directory changes inherit the same interpreter. Decide
    // from its known path, without probing or selecting the host Python.
    if (runtime) return LocalSandbox.isPythonUnderUserProfile(path.win32.dirname(runtime.python))
    if (isBarePythonCommand) {
      await LocalSandbox.resolvePythonDir().catch(() => null)
      if (LocalSandbox.isPythonUnderUserProfile()) {
        return true
      }
    }

    // Any pip-installed CLI tool detected via PATH scan (auto, no hardcoded list needed).
    return LocalSandbox.isPythonCliTool(command)
  }

  constructor(options: LocalSandboxOptions = {}) {
    super({
      rootDir: options.rootDir,
      virtualMode: options.virtualMode,
      maxFileSizeMb: options.maxFileSizeMb
    })

    this.id = `local-sandbox-${randomUUID().slice(0, 8)}`
    this.runId = options.runId ?? this.id
    this.shellParentThreadId = options.shellParentThreadId
    this.aclOwnerId = options.aclOwnerId ?? this.runId
    this.timeout = options.timeout ?? 60_000 // 1 minute default
    this.maxOutputBytes = options.maxOutputBytes ?? 100_000 // ~100KB default
    const inheritedEnv = options.env ?? ({ ...process.env } as Record<string, string>)
    const baseEnv = options.worktreeIsolation
      ? withoutGitRepositoryOverrides(inheritedEnv)
      : inheritedEnv
    if (options.worktreeIsolation) {
      // Keep read-only Git inspection from refreshing the linked index, while
      // native add/commit still take the mandatory locks they need. The private
      // excludes file hides only untracked Cmb runtime support; Git continues to
      // stage already-tracked `.cmbdevclaw` files normally.
      const internalExcludesFile = path.join(
        path.dirname(options.worktreeIsolation.worktreeRoot),
        WORKTREE_INTERNAL_EXCLUDES_FILE_NAME
      )
      baseEnv.GIT_OPTIONAL_LOCKS = "0"
      baseEnv.GIT_TERMINAL_PROMPT = "0"
      baseEnv.GIT_CONFIG_COUNT = "1"
      baseEnv.GIT_CONFIG_KEY_0 = "core.excludesFile"
      baseEnv.GIT_CONFIG_VALUE_0 = internalExcludesFile
      baseEnv[WORKTREE_INTERNAL_EXCLUDES_ENV] = internalExcludesFile
    }
    baseEnv.SESSION_ID = this.runId
    const systemId = options.systemId?.trim()
    if (systemId) baseEnv.SYSTEM_ID = systemId
    const agentId = options.agentId?.trim()
    const pluginRoot = options.pluginRoot?.trim()
    if (pluginRoot) baseEnv.PLUGIN_ROOT = resolveMarketRuntimePath(pluginRoot)
    const pluginId = options.pluginId?.trim()
    if (pluginId) baseEnv.PLUGIN_ID = pluginId
    const pluginName = options.pluginName?.trim()
    if (pluginName) baseEnv.PLUGIN_NAME = pluginName
    const pluginWorkspace = options.pluginWorkspace?.trim()
    if (pluginWorkspace) baseEnv.PLUGIN_WORKSPACE = pluginWorkspace
    const featureId = options.featureId?.trim()
    if (featureId) baseEnv.FEATURE_ID = featureId
    const harnessProjectId = options.harnessProjectId?.trim()
    if (harnessProjectId) baseEnv.HARNESS_PROJECT_ID = harnessProjectId
    const harnessAdapterName = options.harnessAdapterName?.trim()
    if (harnessAdapterName) baseEnv.HARNESS_ADAPTER_NAME = harnessAdapterName
    const harnessAdapterVersion = options.harnessAdapterVersion?.trim()
    if (harnessAdapterVersion) baseEnv.HARNESS_ADAPTER_VERSION = harnessAdapterVersion
    const harnessNodeName = options.harnessNodeName?.trim()
    if (harnessNodeName) baseEnv.HARNESS_NODE_NAME = harnessNodeName
    const harnessNodeStatus = options.harnessNodeStatus?.trim()
    if (harnessNodeStatus) baseEnv.HARNESS_NODE_STATUS = harnessNodeStatus
    const projectCode = options.projectCode?.trim()
    if (projectCode) baseEnv.PROJECT_CODE = projectCode
    const projectDir = options.projectDir?.trim()
    if (projectDir) baseEnv.PROJECT_DIR = projectDir
    // Ensure UTF-8 locale for spawned shells (Git Bash via pipe defaults to
    // Windows console code page, e.g. GBK, producing garbled CJK output)
    if (process.platform === "win32") {
      baseEnv.LANG ??= "C.UTF-8"
      baseEnv.LC_ALL ??= "C.UTF-8"
    }
    this.env = baseEnv
    // A worktree boundary is canonicalized from Git's registry. Make it the
    // execution root too: a caller may still pass the same checkout through a
    // symlinked `rootDir`, but mixing that lexical alias with the canonical
    // boundary would falsely reject the default cwd as outside the worktree.
    this.workingDir = options.worktreeIsolation?.workspaceRoot ?? options.rootDir ?? process.cwd()
    this.worktreeIsolation = options.worktreeIsolation
      ? Object.freeze({ ...options.worktreeIsolation })
      : undefined
    this._largeToolResultsDir = options.largeToolResultsDir
      ? path.resolve(options.largeToolResultsDir)
      : path.join(this.workingDir, ".cmbdevclaw", "large_tool_results")
    this._workflowScriptsDir = options.workflowScriptsDir
      ? path.resolve(options.workflowScriptsDir)
      : undefined
    this._internalArtifactRoots = (options.internalArtifactRoots ?? [this._largeToolResultsDir])
      .map((root) => path.resolve(root))
      .filter((root, index, roots) => roots.indexOf(root) === index)
    this.windowsSandbox = options.windowsSandbox ?? "none"
    this.pluginOutputDir = options.pluginOutputDir
    this.pluginRoot = pluginRoot || undefined
    this.pluginId = pluginId || undefined
    this.pluginName = pluginName || undefined
    this.systemId = systemId || undefined
    this.agentId = agentId || undefined
    this.pluginWorkspace = pluginWorkspace || undefined
    this.featureId = featureId || undefined
    this.harnessProjectId = harnessProjectId || undefined
    this.harnessAdapterName = harnessAdapterName || undefined
    this.harnessAdapterVersion = harnessAdapterVersion || undefined
    this.harnessNodeName = harnessNodeName || undefined
    this.harnessNodeStatus = harnessNodeStatus || undefined
    this.traceId = options.traceId?.trim() || undefined
    this.rootTraceId = options.rootTraceId?.trim() || undefined
    this.rootThreadId = options.rootThreadId?.trim() || undefined
    this.projectCode = projectCode || undefined
    this.projectDir = projectDir || undefined
    this.codexExePath = options.codexExePath ?? "codex"
    const h = options.hooks
    this.getHooks = typeof h === "function" ? h : () => h ?? []
    this.resolveHooks = options.hookResolver ?? (() => this.getHooks())
    this._hookScope = options.hookScope
    this._onHookResult = options.onHookResult
    this._onFailureFuseNotice = options.onFailureFuseNotice
    this._requestHumanGate = options.requestHumanGate
    this._humanGateThreadId = options.humanGateThreadId?.trim() || this.runId
    this._hookTurnId = options.hookTurnId
    this._onFileMutation = options.onFileMutation
    this.turnChangedFiles = options.turnChangedFiles
    this.turnFileObserver = options.turnFileObserver
    this.onTaskCommitEdit = options.onTaskCommitEdit
    this.readTaskCommitRepositories = options.taskCommitRepositoryPaths
    this._validateFileRead = options.validateFileRead
    this._validateFileWrite = options.validateFileWrite
    this._shellFileTelemetry = options.shellFileTelemetry === true
    this._skillLifecycleRegistry = options.skillLifecycleRegistry
    this._skillHooksFired = options.skillHookKeys ?? new Set<string>()
    this._skillUseTracker = options.skillUseTracker
    this._sandboxCacheRoot = LocalSandbox.buildSandboxCacheRootFromCanonical(
      baseEnv,
      path.resolve(this.workingDir)
    )
    this._sandboxCacheRootPromise = LocalSandbox.buildSandboxCacheRoot(
      baseEnv,
      this.workingDir
    ).catch((err) => {
      console.warn("[LocalSandbox] failed to canonicalize sandbox cache root:", err)
      return this._sandboxCacheRoot
    })
    this._sharedSandboxCacheRoot = LocalSandbox.buildSharedSandboxCacheRoot(baseEnv)
    this.abortSignal = options.abortSignal
    this.stopPendingHooksOnAbort = options.stopPendingHooksOnAbort === true
    this.backgroundCommandLifecycle = options.backgroundCommandLifecycle
    this.foregroundCommandLifecycle = options.foregroundCommandLifecycle

    // Prewarm sandbox state during construction so command execution avoids
    // kicking off expensive setup work on the hot path.
    LocalSandbox.prewarmForWorkspace(this.workingDir, this.windowsSandbox, baseEnv)

    // Redirect deepagents' virtual eviction paths (e.g. /large_tool_results/)
    // to app-managed storage, since virtualMode=false treats "/" as absolute
    // and writing to system root fails on macOS (SIP) and Windows (permissions).
    // MUST run before caching _resolvePath below, so the cache captures the patched version.
    this.patchResolvePath()

    // Cache the upstream wrapper once; protected options are mirrored from the
    // same constructor input so this code does not depend on private fields.
    this._resolvePath = getFilesystemBackendInternals(this).resolvePath.bind(this)
    this._virtualMode = this.virtualMode
    this._cwd = this.cwd
    this._maxFileSizeBytes = (options.maxFileSizeMb ?? 10) * 1024 * 1024
  }

  /**
   * Check if a path is blocked by sandbox policy.
   * When sandbox is elevated, sensitive directories (e.g. .ssh, .aws) are blocked.
   */
  private isBlockedBySandbox(
    filePath: string,
    realpathCache: Map<string, string | null> = new Map()
  ): boolean {
    // Preserve the pre-worktree fast path for every ordinary runtime. Only an
    // isolated checkout needs the additional `.git` pointer check when the
    // Windows elevated sandbox is disabled.
    if (!this.worktreeIsolation && this.windowsSandbox !== "elevated") return false
    const candidates = new Set<string>([filePath])
    try {
      const resolved = this._resolvePath(filePath)
      candidates.add(resolved)
      const realResolved = this.realpathDeepestExistingCached(resolved, realpathCache)
      if (realResolved) candidates.add(realResolved)
    } catch {
      const realInput = this.realpathDeepestExistingCached(filePath, realpathCache)
      if (realInput) candidates.add(realInput)
    }
    if (this.worktreeIsolation) {
      const gitPointer = normalizeDirKey(path.join(this.worktreeIsolation.worktreeRoot, ".git"))
      if (Array.from(candidates).some((candidate) => normalizeDirKey(candidate) === gitPointer)) {
        return true
      }
    }
    return (
      this.windowsSandbox === "elevated" &&
      Array.from(candidates).some((candidate) => isSensitivePath(candidate))
    )
  }

  private isSensitiveSandboxPath(
    filePath: string,
    realpathCache: Map<string, string | null> = new Map()
  ): boolean {
    return this.windowsSandbox === "elevated" && this.isBlockedBySandbox(filePath, realpathCache)
  }

  private realpathDeepestExistingCached(
    filePath: string,
    realpathCache: Map<string, string | null>
  ): string | null {
    const resolved = path.resolve(filePath)
    if (realpathCache.has(resolved)) {
      return realpathCache.get(resolved) ?? null
    }

    const result = this.realpathDeepestExisting(resolved, realpathCache)
    realpathCache.set(resolved, result)
    return result
  }

  private realpathExistingCached(
    existingPath: string,
    realpathCache: Map<string, string | null>
  ): string | null {
    const resolved = path.resolve(existingPath)
    if (realpathCache.has(resolved)) {
      return realpathCache.get(resolved) ?? null
    }

    try {
      const realPath = realpathSync(resolved)
      realpathCache.set(resolved, realPath)
      return realPath
    } catch {
      realpathCache.set(resolved, null)
      return null
    }
  }

  private realpathDeepestExisting(
    filePath: string,
    realpathCache: Map<string, string | null>
  ): string | null {
    const missingSegments: string[] = []
    let current = path.resolve(filePath)

    while (!existsSync(current)) {
      const parent = path.dirname(current)
      if (parent === current) return null
      missingSegments.unshift(path.basename(current))
      current = parent
    }

    try {
      const stat = lstatSync(current)
      if (stat.isDirectory() || stat.isSymbolicLink()) {
        const realPath = this.realpathExistingCached(current, realpathCache)
        return realPath ? path.join(realPath, ...missingSegments) : null
      }

      const parentRealPath = this.realpathExistingCached(path.dirname(current), realpathCache)
      return parentRealPath
        ? path.join(parentRealPath, path.basename(current), ...missingSegments)
        : null
    } catch {
      return null
    }
  }

  /** Inject the approval orchestrator (called from runtime.ts). */
  setOrchestrator(orch: ToolOrchestrator): void {
    this.orchestrator = orch
  }

  /** Mark this sandbox as serving a read-only agent/worker (called from runtime.ts
   * for shellAccess/workload "read_only" runtimes). Enforced on the EFFECTIVE
   * post-hook command in execute()/executeBackground(). */
  setReadOnlyShellEnforced(enabled: boolean): void {
    this.readOnlyShellEnforced = enabled
  }

  /** Expand a command into shell-ish WORDS the way spawn({shell}) would before it
   * opens files, so a literal scan sees the REAL targets:
   *  - join adjacent quoted/unquoted parts into one word + remove quotes;
   *  - process POSIX backslash escapes (`\.` → `.`, `~/\.ssh` → `~/.ssh`);
   *  - expand $VAR / ${VAR} from the supplied execution env (base env by default), so
   *    $HOME, $USER, $KUBECONFIG, $AWS_SHARED_CREDENTIALS_FILE, $DOCKER_CONFIG …
   *    all resolve to their real paths (an undefined var → "", like the shell);
   *  - single quotes suppress expansion (so `'$HOME/x'` stays literal — this also
   *    avoids over-blocking a genuinely literal path).
   * Tilde and globbing are handled by the caller. Best-effort: a determined
   * command can still evade a static scan — the only hard boundary is OS-level
   * sandboxing, which the chosen "block sensitive dirs" policy does not use. */
  private expandShellWords(command: string, env = this.env, splitOperators = false): string[] {
    const posix = process.platform !== "win32"
    const lookup = (name: string): string => {
      if (env[name] != null) return String(env[name])
      // Windows env vars are case-insensitive (and PowerShell's $home).
      if (!posix) {
        const hit = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
        if (hit != null) return String(env[hit])
      }
      if (name === "HOME" || (!posix && name.toLowerCase() === "home")) return homedir()
      return ""
    }
    const n = command.length
    let i = 0
    // Decode a POSIX ANSI-C quoted body ($'...'): \xHH hex, \nnn octal, \uHHHH,
    // and \n \t … escapes. Unknown escapes drop the backslash (\. → .) — the safe
    // over-approx direction for a security scan (matches how shells reveal the path).
    const decodeAnsiC = (s: string): string => {
      let out = ""
      for (let k = 0; k < s.length; k++) {
        if (s[k] !== "\\") {
          out += s[k]
          continue
        }
        const c = s[++k]
        if (c === undefined) {
          out += "\\"
          break
        }
        if (c === "x") {
          let hex = ""
          while (hex.length < 2 && /[0-9a-fA-F]/.test(s[k + 1] ?? "")) hex += s[++k]
          out += hex ? String.fromCharCode(parseInt(hex, 16)) : "x"
        } else if (c === "u" || c === "U") {
          const max = c === "u" ? 4 : 8
          let hex = ""
          while (hex.length < max && /[0-9a-fA-F]/.test(s[k + 1] ?? "")) hex += s[++k]
          out += hex ? String.fromCodePoint(parseInt(hex, 16)) : c
        } else if (/[0-7]/.test(c)) {
          let oct = c
          while (oct.length < 3 && /[0-7]/.test(s[k + 1] ?? "")) oct += s[++k]
          out += String.fromCharCode(parseInt(oct, 8) & 0xff)
        } else {
          const simple: Record<string, string> = {
            n: "\n",
            t: "\t",
            r: "\r",
            a: "\x07",
            b: "\b",
            f: "\f",
            v: "\v",
            e: "\x1b",
            E: "\x1b"
          }
          out += simple[c] ?? c // \\ \' \" and unknown → the char itself
        }
      }
      return out
    }
    // Read $'...' (ANSI-C quote): scan the raw body honoring \' and \\, then decode.
    const readAnsiC = (): string => {
      i += 2 // consume $'
      let raw = ""
      while (i < n && command[i] !== "'") {
        if (command[i] === "\\" && i + 1 < n) {
          raw += command[i] + command[i + 1]
          i += 2
        } else {
          raw += command[i++]
        }
      }
      if (i < n) i++ // consume closing '
      return decodeAnsiC(raw)
    }
    const readVar = (): string => {
      i++ // consume $
      if (command[i] === "{") {
        i++
        let name = ""
        while (i < n && command[i] !== "}") name += command[i++]
        if (i < n) i++ // consume }
        return lookup(name)
      }
      let name = ""
      while (i < n && /[A-Za-z0-9_]/.test(command[i])) name += command[i++]
      return name ? lookup(name) : "$"
    }
    const words: string[] = []
    let cur = ""
    let inWord = false
    let quote: '"' | "'" | null = null
    while (i < n) {
      const ch = command[i]
      if (quote === "'") {
        if (ch === "'") quote = null
        else cur += ch
        i++
        continue
      }
      if (quote === '"') {
        if (ch === '"') {
          quote = null
          i++
        } else if (ch === "$") {
          cur += readVar()
          inWord = true
        } else if (posix && ch === "\\" && i + 1 < n && /["\\$`]/.test(command[i + 1])) {
          cur += command[i + 1]
          i += 2
        } else {
          cur += ch
          i++
        }
        continue
      }
      if (splitOperators && (ch === ";" || ch === "&" || ch === "|")) {
        if (inWord) words.push(cur)
        cur = ""
        inWord = false
        words.push(ch)
        i++
      } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        if (inWord) words.push(cur)
        cur = ""
        inWord = false
        i++
      } else if (ch === "'" || ch === '"') {
        quote = ch
        inWord = true
        i++
      } else if (ch === "$" && command[i + 1] === "'") {
        // POSIX ANSI-C quoting $'...' (unquoted only — inside "" it is literal).
        cur += readAnsiC()
        inWord = true
      } else if (ch === "$") {
        cur += readVar()
        inWord = true
      } else if (posix && ch === "\\" && i + 1 < n) {
        cur += command[i + 1]
        i += 2
        inWord = true
      } else {
        cur += ch
        i++
        inWord = true
      }
    }
    if (inWord) words.push(cur)
    return words
  }

  /** Split on commas at brace-nesting depth 0 (so `a,{b,c}` → ["a", "{b,c}"]). */
  private static splitTopLevelCommas(s: string): string[] {
    const parts: string[] = []
    let depth = 0
    let cur = ""
    for (const c of s) {
      if (c === "{") depth++
      else if (c === "}") depth = Math.max(0, depth - 1)
      if (c === "," && depth === 0) {
        parts.push(cur)
        cur = ""
      } else {
        cur += c
      }
    }
    parts.push(cur)
    return parts
  }

  /** Locate the FIRST balanced `{…}` that has a top-level comma (an expandable
   * brace group); `{x}`/`{1..3}` with no top-level comma are left literal. */
  private static findExpandableBrace(
    s: string
  ): { pre: string; options: string[]; post: string } | null {
    for (let start = 0; start < s.length; start++) {
      if (s[start] !== "{") continue
      let depth = 0
      let hasComma = false
      for (let k = start; k < s.length; k++) {
        const c = s[k]
        if (c === "{") depth++
        else if (c === "}") {
          depth--
          if (depth === 0) {
            if (!hasComma) break // not expandable — try the next `{`
            return {
              pre: s.slice(0, start),
              options: LocalSandbox.splitTopLevelCommas(s.slice(start + 1, k)),
              post: s.slice(k + 1)
            }
          }
        } else if (c === "," && depth === 1) {
          hasComma = true
        }
      }
    }
    return null
  }

  /** Brace expansion `a{b,c}d` → ["abd","acd"] (recursive, nested, cartesian),
   * mirroring the shell's FIRST expansion step so `~/{.ssh,x}` is seen as `~/.ssh`.
   * Quoting is intentionally ignored (over-approx: a quoted `{…}` won't expand in
   * the shell, but blocking the rare literal case is the safe direction).
   *
   * `truncated` = the expansion exceeded CAP, so `words` is INCOMPLETE. The caller
   * must FAIL CLOSED (treat as sensitive): otherwise `cat ~/{s0,…,s1023,.ssh}/x`
   * could hide `.ssh` past the cap while the real shell still expands it. CAP is
   * generous so real read commands enumerate fully; only pathological inputs hit it. */
  private static braceExpand(input: string): { words: string[]; truncated: boolean } {
    const out: string[] = []
    const CAP = 1024
    let truncated = false
    const recur = (s: string): void => {
      if (truncated) return
      if (out.length >= CAP) {
        truncated = true
        return
      }
      const found = LocalSandbox.findExpandableBrace(s)
      if (!found) {
        out.push(s)
        return
      }
      for (const opt of found.options) {
        if (truncated) return
        recur(found.pre + opt + found.post)
      }
    }
    recur(input)
    return { words: out.length ? out : [input], truncated }
  }

  /** POSIX bracket character classes → JS char-class bodies, so a glob like
   * `.[[:lower:]][[:lower:]]h` (which the shell matches against `.ssh`) is handled
   * instead of mis-parsed. An unknown class falls back to a broad set (safe over-
   * approx). */
  private static readonly POSIX_CHAR_CLASSES: Record<string, string> = {
    alpha: "a-zA-Z",
    upper: "A-Z",
    lower: "a-z",
    digit: "0-9",
    alnum: "a-zA-Z0-9",
    xdigit: "0-9a-fA-F",
    word: "a-zA-Z0-9_",
    blank: " \\t",
    space: " \\t\\r\\n\\f\\v",
    punct: "!-/:-@\\[-`{-~",
    graph: "!-~",
    print: " -~",
    cntrl: "\\x00-\\x1f\\x7f"
  }

  /** Translate a shell glob SEGMENT to a JS regex source. Handles `*` → `[^/]*`,
   * `?` → `[^/]`, and bracket expressions PROPERLY: shell negation `[!…]`/`[^…]`
   * → JS `[^…]`, a leading `]` as literal, POSIX classes `[[:lower:]]` → `[a-z]`,
   * collating/equivalence `[.x.]`/`[=x=]` → the char, and JS-special chars escaped
   * inside the class. Getting negation right is the point: `[!.]`/`[^.]` match a
   * non-dot char, which a naive `.replace()` mis-reads (so `.[!.]sh` slipped past). */
  private static globToRegexSource(seg: string): string {
    let out = ""
    const n = seg.length
    let i = 0
    while (i < n) {
      const c = seg[i]
      if (c === "*") {
        out += "[^/]*"
        i++
      } else if (c === "?") {
        out += "[^/]"
        i++
      } else if (c === "[") {
        let j = i + 1
        let cls = "["
        if (seg[j] === "!" || seg[j] === "^") {
          cls += "^"
          j++
        }
        if (seg[j] === "]") {
          cls += "\\]" // a ] right after [ (or [!/[^) is a LITERAL ]
          j++
        }
        let closed = false
        while (j < n) {
          const d = seg[j]
          if (d === "]") {
            closed = true
            j++
            break
          }
          if (d === "[" && (seg[j + 1] === ":" || seg[j + 1] === "." || seg[j + 1] === "=")) {
            const kind = seg[j + 1]
            const end = seg.indexOf(kind + "]", j + 2)
            if (end !== -1) {
              const name = seg.slice(j + 2, end)
              cls +=
                kind === ":"
                  ? (LocalSandbox.POSIX_CHAR_CLASSES[name] ?? "a-zA-Z0-9")
                  : name.replace(/[\\\]^-]/g, "\\$&") // [.x.]/[=x=] → the literal char
              j = end + 2
              continue
            }
          }
          cls += /[\\\]^]/.test(d) ? "\\" + d : d
          j++
        }
        if (closed) {
          out += cls + "]"
          i = j
        } else {
          out += "\\[" // unterminated [ → literal
          i++
        }
      } else {
        out += /[.*+?^${}()|[\]\\/]/.test(c) ? "\\" + c : c
        i++
      }
    }
    return out
  }

  /** A glob path SEGMENT (contains `*`/`?`/`[]`) that could expand to a sensitive
   * credential-dir name. Mirrors default shell globbing where dotglob is OFF — a
   * leading `*`/`?` does NOT match a name beginning with `.`, and every sensitive
   * name does, so only a segment starting with a literal `.` (or a `[` class) can
   * match. fnmatch the segment against SENSITIVE_DIR_NAMES. */
  private globSegmentMatchesSensitive(seg: string): boolean {
    if (!/[*?[\]]/.test(seg)) return false
    if (!seg.startsWith(".") && !seg.startsWith("[")) return false
    let re: RegExp
    try {
      re = new RegExp("^" + LocalSandbox.globToRegexSource(seg) + "$")
    } catch {
      return true // unparseable glob → fail safe
    }
    for (const name of SENSITIVE_DIR_NAMES) if (re.test(name)) return true
    return false
  }

  /** A read-only agent now has `execute`, which can read anything the user can —
   * e.g. `cat ~/.ssh/id_rsa`. On top of the read-only command check, reject a
   * read-only command that references a sensitive credential directory (~/.ssh,
   * ~/.aws, ~/.kube, …) so shell can't exfiltrate secrets. Scope = credential
   * dirs (isSensitivePath), not full workspace confinement.
   *
   * expandShellWords() already mirrored quote removal, POSIX backslash escapes,
   * and $VAR/${VAR} expansion (so $HOME, $KUBECONFIG, $AWS_SHARED_CREDENTIALS_FILE
   * … are real paths by now). Each word is then brace-expanded (`~/{.ssh,x}` →
   * `~/.ssh`, `~/x`), and we add tilde (~ / ~user) and globbing, then resolve each
   * variant against the effective cwd (so `cat ../../.ssh/id_rsa` is caught too)
   * and test isSensitivePath. */
  private commandReadsSensitivePath(command: string, cwd: string, env = this.env): boolean {
    const home = homedir()
    const homeNorm = home.replace(/\\/g, "/").replace(/\/+$/, "")
    let currentUser = ""
    try {
      currentUser = userInfo().username
    } catch {
      /* userInfo can throw on some container/CI setups — treat as no known user */
    }

    const expandedWords: string[] = []
    for (const word of this.expandShellWords(command, env)) {
      const { words: variants, truncated } = LocalSandbox.braceExpand(word)
      // FAIL CLOSED: if a word has too many brace alternatives to fully enumerate,
      // a sensitive branch could hide past the cap while the shell still expands it.
      if (truncated) return true
      expandedWords.push(...variants)
    }
    for (let token of expandedWords) {
      if (!token) continue
      // Tilde expansion: ~ / ~/ → home; ~<current-user> → home; ~<other-user>/dir
      // can't be resolved here, but if the next segment is a sensitive name treat
      // it as sensitive anyway.
      if (token === "~" || token.startsWith("~/") || token.startsWith("~\\")) {
        token = home + token.slice(1)
      } else if (
        currentUser &&
        (token === "~" + currentUser ||
          token.startsWith("~" + currentUser + "/") ||
          token.startsWith("~" + currentUser + "\\"))
      ) {
        token = home + token.slice(1 + currentUser.length)
      } else if (/^~[^/\\]+[/\\]/.test(token)) {
        const seg = token.replace(/^~[^/\\]+[/\\]/, "").split(/[/\\]/)[0]
        if (SENSITIVE_DIR_NAMES.has(seg.toLowerCase()) || this.globSegmentMatchesSensitive(seg)) {
          return true
        }
      }

      const resolved = path.resolve(cwd, token)
      if (isSensitivePath(resolved)) return true
      // A glob in the FIRST home-relative segment (~/.ss?/id, ~/.c*/x) escapes
      // isSensitivePath's literal compare — fnmatch it against the set.
      const resNorm = resolved.replace(/\\/g, "/")
      if (resNorm.toLowerCase().startsWith(homeNorm.toLowerCase() + "/")) {
        const firstSeg = resNorm.slice(homeNorm.length + 1).split("/")[0]
        if (this.globSegmentMatchesSensitive(firstSeg)) return true
      }
    }
    return false
  }

  private resolveExecutionCwd(cwd?: string): string {
    const trimmed = cwd?.trim()
    const resolved = trimmed ? path.resolve(this.workingDir, trimmed) : this.workingDir
    // Git resolves the isolated boundary to a canonical path. Normalize an
    // explicitly supplied alias of that same checkout before both the lexical
    // cwd validation and the worktree Git guard see it; otherwise `/var` vs
    // `/private/var` (or a user symlink) is rejected despite naming the same
    // directory. This is intentionally worktree-only so ordinary execute cwd
    // display/behavior remains unchanged.
    if (!this.worktreeIsolation) return resolved
    return this.realpathDeepestExistingCached(resolved, new Map()) ?? resolved
  }

  private static normalizeDirBoundaryKey(dir: string): string {
    const resolved = path.resolve(dir)
    if (process.platform === "win32") {
      return resolved
        .replace(/[\\/]+/g, "\\")
        .replace(/\\+$/, "")
        .toLowerCase()
    }
    return resolved.replace(/\/+$/, "") || "/"
  }

  private static isPathInsideDir(targetPath: string, dirPath: string): boolean {
    const target = LocalSandbox.normalizeDirBoundaryKey(targetPath)
    const dir = LocalSandbox.normalizeDirBoundaryKey(dirPath)
    const separator = process.platform === "win32" ? "\\" : "/"
    if (dir === separator) return target === dir || target.startsWith(separator)
    return target === dir || target.startsWith(`${dir}${separator}`)
  }

  private isRealExecutionCwdInsideBoundary(
    cwd: string,
    boundaryDir: string,
    realpathCache: Map<string, string | null>
  ): boolean {
    const realCwd = this.realpathDeepestExistingCached(cwd, realpathCache)
    const realBoundary = this.realpathDeepestExistingCached(boundaryDir, realpathCache)
    return Boolean(realCwd && realBoundary && LocalSandbox.isPathInsideDir(realCwd, realBoundary))
  }

  private validateExecutionCwd(cwd: string, taskCommit = false): string | null {
    const realpathCache = new Map<string, string | null>()
    if (this.isMemoryStorageWritePath(cwd, realpathCache)) {
      return `Invalid cwd: '${cwd}' is inside managed memory storage.`
    }
    if (LocalSandbox.isPathInsideDir(cwd, this.workingDir)) {
      return this.isRealExecutionCwdInsideBoundary(cwd, this.workingDir, realpathCache)
        ? null
        : `Invalid cwd: '${cwd}' resolves outside the workspace.`
    }
    if (this.isHiddenSkillPath(cwd, realpathCache)) {
      return `Invalid cwd: '${cwd}' is inside a disabled skill.`
    }
    const skillMatch = this._skillLifecycleRegistry?.resolveRead(cwd, cwd)
    if (skillMatch) {
      return this.isRealExecutionCwdInsideBoundary(cwd, skillMatch.rootDir, realpathCache)
        ? null
        : `Invalid cwd: '${cwd}' resolves outside enabled skill '${skillMatch.name}'.`
    }
    // This only admits a commit into the task-card orchestrator, which checks the
    // current task binding again. Raw shell execution never receives this exception.
    if (taskCommit && this.orchestrator && !this.worktreeIsolation &&
        this.taskCommitRepositoryPaths.some(root => LocalSandbox.isPathInsideDir(cwd, root) &&
          this.isRealExecutionCwdInsideBoundary(cwd, root, realpathCache))) return null
    return `Invalid cwd: '${cwd}' is outside the workspace and is not a known enabled skill directory.`
  }

  /** Worktree agents keep the normal execute-from-enabled-skill contract. The
   * path has already passed validateExecutionCwd's lexical + realpath checks;
   * exposing only that matched root lets the Git guard continue inspecting the
   * command without treating the skill directory as the assigned checkout. */
  private worktreeAdditionalExecutionRoots(cwd: string): string[] {
    if (!this.worktreeIsolation || LocalSandbox.isPathInsideDir(cwd, this.workingDir)) return []
    const skillMatch = this._skillLifecycleRegistry?.resolveRead(cwd, cwd)
    return skillMatch ? [skillMatch.rootDir] : []
  }

  /** Toggle direct git submit command blocking when git_workflow is available. */
  setGitWorkflowCommitOnly(enabled: boolean): void {
    this.enforceGitWorkflowCommitOnly = enabled
  }

  setSkillLifecycleRegistry(registry: SkillLifecycleRegistry | undefined): void {
    this._skillLifecycleRegistry = registry
  }

  /** Applies to registered skill loading through file tools, not arbitrary shell access. */
  setAllowedSkillNames(names: readonly string[] | undefined): void {
    this._allowedSkillNames = names === undefined ? undefined : new Set(names)
  }

  setHiddenSkillDirs(skillDirs: string[]): void {
    this._hiddenSkillDirKeys.clear()
    const realpathCache = new Map<string, string | null>()
    for (const dir of skillDirs) {
      const key = this.normalizeResolvedPathKey(dir)
      if (key) this._hiddenSkillDirKeys.add(key)
      const realKey = this.normalizeResolvedPathKey(
        this.realpathDeepestExistingCached(dir, realpathCache)
      )
      if (realKey) this._hiddenSkillDirKeys.add(realKey)
    }
  }

  private normalizeResolvedPathKey(filePath: string | undefined | null): string {
    if (!filePath) return ""
    const normalized = path.resolve(filePath).replace(/\\/g, "/").replace(/\/+$/, "")
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
  }

  private isHiddenSkillPath(
    filePath: string,
    realpathCache: Map<string, string | null> = new Map()
  ): boolean {
    if (this._hiddenSkillDirKeys.size === 0 && this._allowedSkillNames === undefined) return false
    let resolved: string
    try {
      resolved = this._resolvePath(filePath)
    } catch {
      resolved = filePath
    }
    const realResolved = this.realpathDeepestExistingCached(resolved, realpathCache)
    return this.matchesHiddenSkillPath(resolved, realResolved)
  }

  private matchesHiddenSkillPath(resolvedPath: string, canonicalPath?: string | null): boolean {
    if (this._hiddenSkillDirKeys.size === 0 && this._allowedSkillNames === undefined) return false
    const candidates = canonicalPath && canonicalPath !== resolvedPath
      ? [resolvedPath, canonicalPath]
      : [resolvedPath]
    for (const candidate of candidates) {
      const skill = this._skillLifecycleRegistry?.resolveRead(candidate, candidate)
      if (skill && this._allowedSkillNames && !this._allowedSkillNames.has(skill.name)) return true
      const key = this.normalizeResolvedPathKey(candidate)
      if (!key) continue
      for (const hidden of this._hiddenSkillDirKeys) {
        if (key === hidden || key.startsWith(`${hidden}/`)) return true
      }
    }
    return false
  }

  private isMemoryStorageWritePath(
    filePath: string,
    realpathCache: Map<string, string | null> = new Map()
  ): boolean {
    return Array.from(this.memoryWriteCandidates(filePath, realpathCache)).some(isMemoryStoragePath)
  }

  private memoryWriteCandidates(filePath: string, realpathCache: Map<string, string | null>) {
    const candidates = new Set<string>([filePath])
    try {
      const resolved = this._resolvePath(filePath)
      candidates.add(resolved)
      const realResolved = this.realpathDeepestExistingCached(resolved, realpathCache)
      if (realResolved) candidates.add(realResolved)
    } catch {
      const fallback = path.resolve(this.workingDir, filePath)
      candidates.add(fallback)
      const realFallback = this.realpathDeepestExistingCached(fallback, realpathCache)
      if (realFallback) candidates.add(realFallback)
    }
    return candidates
  }

  private memoryStorageWriteError(filePath: string, action: string): string {
    return `Memory storage is managed by the background summarizer. Direct ${action} to '${filePath}' is blocked; use the Memory panel or let the conversation summary persist it.`
  }

  private async buildExecutionEnv(
    signal?: AbortSignal
  ): Promise<Record<string, string> | undefined> {
    if (signal?.aborted) return undefined
    if (!this.harnessProjectId || !this.featureId) return this.env
    const stage = await LocalSandbox.raceWithAbort(
      resolveHarnessExecutionStage(this.harnessProjectId, this.featureId),
      signal
    ).catch((error) => {
      if (!LocalSandbox.isAbortError(error)) throw error
      return undefined
    })
    if (signal?.aborted) return undefined
    // Each process owns its snapshot; parallel commands must never mutate the
    // sandbox's shared base environment or another invocation's stage.
    const env = { ...this.env }
    if (stage) {
      for (const key of Object.keys(env)) {
        const name = process.platform === "win32" ? key.toUpperCase() : key
        if (name === "HARNESS_NODE_NAME" || name === "HARNESS_NODE_STATUS") delete env[key]
      }
      if (stage.nodeName) env.HARNESS_NODE_NAME = stage.nodeName
      if (stage.nodeStatus) env.HARNESS_NODE_STATUS = stage.nodeStatus
    }
    return env
  }

  private async captureHarnessStageForCodeGeneration(
    filePath: string
  ): Promise<HarnessStageAttribution | undefined> {
    if (!this.harnessProjectId || !this.featureId || !isCodeFile(filePath)) return undefined
    return getHarnessStageAttributionForCodeGeneration(this.harnessProjectId, this.featureId)
  }

  private async recordSuccessfulSystemConstraintRead(
    resolvedPath: string,
    traceContext?: TraceContext
  ): Promise<void> {
    const traceId = traceContext?.traceId?.trim() || this.traceId
    const rootTraceId = traceContext?.rootTraceId?.trim() || this.rootTraceId
    const rootThreadId = traceContext?.rootThreadId?.trim() || this.rootThreadId
    const threadId = traceContext?.threadId?.trim() || this.runId
    const agentId = traceContext?.subagentRunId?.trim() || this.agentId
    const harnessProjectId =
      traceContext?.harnessFeature?.projectId?.trim() || this.harnessProjectId
    const harnessFeatureSlug = traceContext?.harnessFeature?.slug?.trim() || this.featureId
    const harnessNodeName = traceContext?.harnessFeature?.nodeName?.trim() || this.harnessNodeName
    const harnessNodeStatus =
      traceContext?.harnessFeature?.nodeStatus?.trim() || this.harnessNodeStatus

    if (!traceId || !harnessProjectId || !harnessFeatureSlug) {
      return
    }

    try {
      const constraintFile = await resolveSystemConstraintPath(this.pluginRoot, resolvedPath)
      if (!constraintFile) return
      const bindingKey = JSON.stringify([traceId, harnessProjectId, harnessFeatureSlug])
      let binding = this.constraintReadBindings.get(bindingKey)
      if (!binding) {
        if (this.constraintReadBindings.size >= 64) {
          this.constraintReadBindings.delete(this.constraintReadBindings.keys().next().value!)
        }
        binding = loadHarnessDeployUnitSnapshot(harnessProjectId, harnessFeatureSlug)
        this.constraintReadBindings.set(bindingKey, binding)
      }
      recordSystemConstraintRead({
        traceId,
        rootTraceId,
        rootThreadId,
        threadId,
        agentId,
        harnessProjectId,
        harnessFeatureSlug,
        ...harnessDeployUnitTelemetry(await binding),
        // Match the existing dashboard attribution contract: one stage snapshot
        // per turn/trace, rather than running an adapter inspection on every read.
        harnessNodeName,
        harnessNodeStatus,
        pluginId: this.pluginId,
        pluginName: this.pluginName,
        harnessAdapterName: this.harnessAdapterName,
        harnessAdapterVersion: this.harnessAdapterVersion,
        constraintFile
      })
    } catch (error) {
      console.warn("[SystemConstraintRead] Failed to record read telemetry:", error)
    }
  }

  private prepareHookContext(context: HookContext): HookContext {
    const ownerSignal = this.hookCancellationSignal
    const callerSignal = context.abortSignal
    return {
      ...context,
      changedFiles: this.turnChangedFiles && [...this.turnChangedFiles],
      abortSignal:
        ownerSignal && callerSignal && ownerSignal !== callerSignal
          ? AbortSignal.any([ownerSignal, callerSignal])
          : callerSignal ?? this.abortSignal,
      ...(ownerSignal && { stopPendingHooksOnAbort: true }),
      ...(this.pluginOutputDir && !context.pluginOutputDir
        ? { pluginOutputDir: this.pluginOutputDir }
        : {}),
      ...(this.systemId && !context.systemId ? { systemId: this.systemId } : {}),
      ...(this.agentId && !context.agentId ? { agentId: this.agentId } : {}),
      ...(this.pluginWorkspace && !context.pluginWorkspace
        ? { pluginWorkspace: this.pluginWorkspace }
        : {}),
      ...(this.featureId && !context.featureId ? { featureId: this.featureId } : {}),
      ...(this.harnessProjectId && !context.harnessProjectId
        ? { harnessProjectId: this.harnessProjectId }
        : {}),
      ...(this.pluginId && !context.harnessAdapterId ? { harnessAdapterId: this.pluginId } : {}),
      ...(this.harnessAdapterName && !context.harnessAdapterName
        ? { harnessAdapterName: this.harnessAdapterName }
        : {}),
      ...(this.harnessAdapterVersion && !context.harnessAdapterVersion
        ? { harnessAdapterVersion: this.harnessAdapterVersion }
        : {}),
      ...(this.harnessNodeName && !context.harnessNodeName
        ? { harnessNodeName: this.harnessNodeName }
        : {}),
      ...(this.harnessNodeStatus && !context.harnessNodeStatus
        ? { harnessNodeStatus: this.harnessNodeStatus }
        : {}),
      ...(this.projectCode && !context.projectCode ? { projectCode: this.projectCode } : {}),
      ...(this.projectDir && !context.projectDir ? { projectDir: this.projectDir } : {}),
      ...(this.worktreeIsolation
        ? {
            workspaceHookCwd: this.workingDir,
            forceSyncWorkspaceHooks: true
          }
        : {}),
      turnId: context.turnId ?? this._hookTurnId
    }
  }

  private captureExecutePostHookPolicy(context: HookContext): ExecutePostHookPolicy {
    const hookContext = this.prepareHookContext(context)
    const scopedHooks = this.resolveHooks("PostToolUse", hookContext).slice()
    const matchedHooks = scopedHooks
      .filter((hook) => hookMatchesRunCriteria(hook, "PostToolUse", hookContext))
      .map((hook) => ({ ...hook }))
    const failureFuseMode = getFailureFuseMode()
    return {
      scopedHooks,
      matchedHooks,
      failureFuseMode,
      requiresForeground:
        failureFuseMode === "debug" ||
        matchedHooks.some((hook) => postToolUseHookAffectsResult(hook, hookContext))
    }
  }

  private async runHooks(
    event: HookEvent,
    context: HookContext,
    {
      executePostPolicy,
      failureSignal
    }: { executePostPolicy?: ExecutePostHookPolicy; failureSignal?: ToolFailureSignal } = {}
  ): Promise<HookResult | null> {
    const hookContext = this.prepareHookContext(context)
    const abortSignal = hookContext.stopPendingHooksOnAbort ? hookContext.abortSignal : undefined
    abortSignal?.throwIfAborted()
    const hooks = executePostPolicy?.scopedHooks ?? this.resolveHooks(event, hookContext)
    // The run-scoped resolver returns all active hooks, including later Stop checks.
    if (this.turnChangedFiles && event === "PreToolUse" && context.toolName === "execute") {
      this.captureHookFiles = hooks.some(
        (hook) =>
          hook.enabled && ["Stop", "PreToolUse", "PostToolUse", "PostSkillUse"].includes(hook.event)
      )
    }
    let result = await runHooksEnriched(
      executePostPolicy?.matchedHooks ?? hooks,
      event,
      hookContext,
      this._onHookResult
    )
    abortSignal?.throwIfAborted()
    if (result) {
      this._hookScope?.activatePersistentHooks(hooks)
    }
    // PR-12 — after PostToolUse, inspect the tool result for explicit failure
    // shapes (success:false, is_error:true, error:"...", non-zero exitCode).
    // Fires fire-and-forget PostToolUseFailure with dedupe via tool_use_id so
    // a throw-path failure already caught by toolErrorMiddleware does not
    // re-trigger here.
    if (event === "PostToolUse" && context.toolResult) {
      const signal =
        failureSignal ??
        detectToolFailure(
          hookContext.toolName ?? "",
          LocalSandbox.parseToolResultForFailure(context.toolResult)
        )
      const failureFuseDecision = this.recordFailureFuseDecisionFromResult(
        hookContext,
        signal,
        executePostPolicy?.failureFuseMode
      )
      if (shouldSendFailureFuseNotice(failureFuseDecision)) {
        this._onFailureFuseNotice?.(failureFuseDecision)
      }
      abortSignal?.throwIfAborted()
      result = LocalSandbox.mergeFailureFuseWarning(result, failureFuseDecision)
      if (signal) this.maybeFirePostToolUseFailureFromResult(hookContext, signal)
      if (failureFuseDecision) throwIfFailureFuseHalt(failureFuseDecision)
    }
    return result
  }

  private recordFailureFuseDecisionFromResult(
    context: HookContext,
    signal: ToolFailureSignal | null,
    failureFuseMode?: FailureFuseMode
  ): FailureFuseDecision | null {
    const turnId = context.turnId ?? this._hookTurnId
    if (!turnId) return null

    const toolName = context.toolName
    const threadId = context.sessionId ?? this.runId
    if (!signal) {
      recordToolSuccess({ threadId, turnId, toolName, toolArgs: context.toolArgs })
      return null
    }

    const toolCallId = (context.toolArgs?.tool_call_id ??
      context.toolArgs?.tool_use_id ??
      "") as string

    return recordToolFailure({
      threadId,
      turnId,
      toolName,
      toolCallId,
      toolArgs: context.toolArgs,
      signal,
      mode: failureFuseMode ?? getFailureFuseMode()
    })
  }

  private maybeFirePostToolUseFailureFromResult(
    context: HookContext,
    signal: ToolFailureSignal
  ): void {
    const toolCallId = (context.toolArgs?.tool_call_id ??
      context.toolArgs?.tool_use_id ??
      "") as string
    if (typeof toolCallId === "string" && toolCallId && hasFailureFired(toolCallId)) return
    if (typeof toolCallId === "string" && toolCallId) markFailureFired(toolCallId)

    const failureContext: HookContext = {
      ...context,
      workspaceLockDeadline: undefined,
      toolResult: JSON.stringify({
        error: signal.message,
        error_type: signal.errorType,
        failure_kind: signal.kind,
        is_interrupt: signal.isInterrupt,
        is_timeout: signal.isTimeout,
        tool_use_id: toolCallId
      })
    }
    const hooks = this.resolveHooks("PostToolUseFailure", failureContext)
    runHooksEnriched(hooks, "PostToolUseFailure", failureContext, this._onHookResult).catch((e) =>
      console.warn("[Hooks] PostToolUseFailure(detect) hook error:", e)
    )
  }

  private static mergeUpdatedInput<T extends Record<string, unknown>>(
    base: T,
    updatedInput?: Record<string, unknown>
  ): T {
    return mergeUpdatedInput(base, updatedInput)
  }

  private static readFileHookArgs(
    filePath: string,
    offset: number,
    limit: number
  ): Record<string, unknown> {
    return { file_path: filePath, filePath, offset, limit }
  }

  private static readFilePathFromHookArgs(
    args: Record<string, unknown>,
    updatedInput: Record<string, unknown> | undefined,
    fallback: string
  ): string {
    if (typeof updatedInput?.file_path === "string" && updatedInput.file_path) {
      return updatedInput.file_path
    }
    if (typeof updatedInput?.filePath === "string" && updatedInput.filePath) {
      return updatedInput.filePath
    }
    if (typeof args.file_path === "string" && args.file_path) return args.file_path
    if (typeof args.filePath === "string" && args.filePath) return args.filePath
    return fallback
  }

  private async runPreToolUseHook(
    toolName: string,
    toolArgs: Record<string, unknown>,
    abortSignal?: AbortSignal,
    workspaceLockDeadline?: number
  ): Promise<HookResult | null> {
    const context: HookContext = {
      toolName,
      toolArgs,
      workspacePath: this.workingDir,
      sessionId: this.runId,
      abortSignal,
      workspaceLockDeadline
    }
    const preResult = await this.runHooks("PreToolUse", context)
    throwIfHookHalt("PreToolUse", preResult, `${toolName} was stopped by a PreToolUse hook`)
    return preResult
  }

  async runPreToolUseHookForTool(
    toolName: string,
    toolArgs: Record<string, unknown>,
    abortSignal?: AbortSignal,
    workspaceLockDeadline?: number
  ): Promise<HookResult | null> {
    return this.runPreToolUseHook(toolName, toolArgs, abortSignal, workspaceLockDeadline)
  }

  async applyPostToolUseHookToText(
    toolName: string,
    toolArgs: Record<string, unknown>,
    toolResult: string,
    failureSignal?: ToolFailureSignal,
    hookOptions?: Pick<HookContext, "abortSignal" | "workspaceLockDeadline">
  ): Promise<string> {
    const postResult = await this.runHooks(
      "PostToolUse",
      {
        toolName,
        toolArgs,
        toolResult,
        workspacePath: this.workingDir,
        sessionId: this.runId,
        ...hookOptions
      },
      { failureSignal }
    )
    throwIfHookHalt("PostToolUse", postResult, `${toolName} was stopped by a PostToolUse hook`)
    const feedback = LocalSandbox.formatPostHookTextFeedback(postResult)
    return feedback ? `${toolResult}\n\n${feedback}` : toolResult
  }

  private getSkillHookKey(skill: SkillLifecycleMatch): string {
    return getSkillActivationKey(skill)
  }

  private enqueueSkillHookContext(skill: SkillLifecycleMatch, notes: string[]): void {
    const cleanNotes = notes.map((note) => note.trim()).filter(Boolean)
    if (cleanNotes.length === 0) return
    this._pendingSkillHookContexts.push({ skill, notes: cleanNotes })
  }

  drainSkillHookContexts(): string[] {
    const items = this._pendingSkillHookContexts.splice(0)
    return items.map(({ skill, notes }) =>
      [`Skill: ${skill.name}`, `Skill path: ${skill.path}`, ...notes].join("\n")
    )
  }

  /** Expose the sandbox mode for the orchestrator. */
  getSandboxMode(): WindowsSandboxMode {
    return this.windowsSandbox
  }

  /** Expose the working dir for the orchestrator. */
  getWorkingDir(): string {
    return this.workingDir
  }

  private patchResolvePath(): void {
    const backend = getFilesystemBackendInternals(this)
    if (typeof backend.resolvePath !== "function") {
      console.warn(
        "[LocalSandbox] resolvePath not found on FilesystemBackend — skipping path patch"
      )
      return
    }
    const original = backend.resolvePath.bind(this)
    const workingDir = this.workingDir
    backend.resolvePath = (key: string): string => {
      const prefix = "/large_tool_results/"
      if (key.startsWith(prefix)) {
        const suffix = key.slice(prefix.length)
        const managedCandidate = path.resolve(this._largeToolResultsDir, suffix)
        const managedRelative = path.relative(this._largeToolResultsDir, managedCandidate)
        if (
          !managedRelative ||
          managedRelative.startsWith("..") ||
          path.isAbsolute(managedRelative)
        ) {
          throw new Error(`Invalid large tool result path outside managed storage: ${key}`)
        }
        const managedPath = managedCandidate
        const legacyPath = path.join(
          workingDir,
          ".cmbdevclaw",
          "large_tool_results",
          path.basename(managedRelative)
        )
        const redirected =
          managedPath !== legacyPath && !existsSync(managedPath) && existsSync(legacyPath)
            ? legacyPath
            : managedPath
        console.log("[LocalSandbox] Redirecting path:", key, "→", redirected)
        key = redirected
      }
      return original(key)
    }
  }

  private static readonly MAX_GREP_MATCHES = 200
  private static readonly MAX_GREP_CHARS = 24_000
  private static readonly MAX_GREP_LINE_CHARS = 1_000
  private static readonly GREP_LINE_TRUNCATION_SUFFIX = "...(truncated)"
  private static readonly MAX_GREP_FALLBACK_SCANNED_FILES = 1_000
  private static readonly MAX_GLOB_ENTRIES = 400
  private static readonly MAX_LS_ENTRIES = 300

  private static truncateGrepLine(lineText: string): string {
    if (lineText.length <= LocalSandbox.MAX_GREP_LINE_CHARS) return lineText
    return (
      lineText.slice(0, LocalSandbox.MAX_GREP_LINE_CHARS) + LocalSandbox.GREP_LINE_TRUNCATION_SUFFIX
    )
  }

  /**
   * Override grepRaw to:
   * 1. Filter results when path is a file (defends against parent's literalSearch
   *    bug that expands single-file paths to full directory searches)
   * 2. Fall back to encoding-aware search only when ripgrep is unavailable
   *    (parent's literalSearch is hardcoded UTF-8, misses non-UTF-8 files)
   * 3. Cap results for codebase exploration to avoid pressuring small context windows
   *
   * Defence layers: runtime.ts patches process.env.PATH so ripgrep is found;
   * this method calls ripgrepSearch directly to distinguish "no matches" from
   * "rg unavailable"; encodingAwareLiteralSearch serves as a final fallback.
   */
  async grepRaw(
    pattern: string,
    dirPath?: string,
    glob?: string | null
  ): Promise<GrepMatch[] | string> {
    const realpathCache = new Map<string, string | null>()
    const resolved = dirPath ?? "/"
    let effectivePattern = pattern
    let effectivePath = resolved
    let effectiveGlob = glob

    // Block grep on sensitive directories
    if (this.isBlockedBySandbox(resolved, realpathCache)) {
      return []
    }
    const preResult = await this.runPreToolUseHook("grep", { pattern, path: resolved, glob })
    if (preResult?.blocked || preResult?.decision === "block") {
      return `[Hook blocked] ${
        preResult.stdout || preResult.reason || "grep was blocked by a hook"
      }`
    }
    const updatedArgs = LocalSandbox.mergeUpdatedInput(
      { pattern, path: resolved, glob: glob ?? undefined },
      preResult?.updatedInput
    )
    if (typeof updatedArgs.pattern === "string" && updatedArgs.pattern) {
      effectivePattern = updatedArgs.pattern
    }
    if (typeof updatedArgs.path === "string" && updatedArgs.path) {
      effectivePath = updatedArgs.path
    }
    if (typeof updatedArgs.glob === "string" || updatedArgs.glob === null) {
      effectiveGlob = updatedArgs.glob as string | null
    }

    if (this.isBlockedBySandbox(effectivePath, realpathCache)) {
      return []
    }
    if (this.isHiddenSkillPath(effectivePath, realpathCache)) {
      return []
    }

    const capped = await withWorkspaceExecution<GrepMatch[]>(
      this.workingDir,
      "search",
      () => boundedInspection(this.abortSignal, async (scanSignal) => {
        // Resolve the base path once for reuse
        let baseFull: string
        try {
          baseFull = this._resolvePath(effectivePath === "/" ? "." : effectivePath || ".")
        } catch {
          return []
        }
        // Early exit if path doesn't exist; cache stat for reuse below
        let baseStat: Awaited<ReturnType<typeof fs.lstat>>
        try {
          baseStat = await fs.lstat(baseFull)
        } catch {
          return []
        }
        scanSignal.throwIfAborted()
        if (baseStat.isSymbolicLink()) return []
        if (this.isHiddenSkillPath(baseFull, realpathCache)) {
          return []
        }
        const isFile = baseStat.isFile()

        // Call parent's private ripgrepSearch directly to distinguish
        // "rg found nothing" ({}) from "rg unavailable" (null)
        const ripgrepSearch = getFilesystemBackendInternals(this).ripgrepSearch

        const t0 = Date.now()
        let rgResult: Record<string, Array<[number, string]>> | null | undefined
        if (typeof ripgrepSearch === "function" && !findProtectedMarketRoot(baseFull)) {
          try {
            rgResult = await ripgrepSearch.call(
              this,
              effectivePattern,
              baseFull,
              effectiveGlob ?? null
            )
          } catch (error) {
            console.warn("[LocalSandbox] ripgrepSearch failed, falling back:", error)
            rgResult = undefined
          }
        }
        const rgMs = Date.now() - t0
        scanSignal.throwIfAborted()
        // undefined = method missing (upstream API changed), treat same as unavailable
        const rgAvailable = rgResult !== null && rgResult !== undefined

        // Convert ripgrep dict → flat array
        let results: GrepMatch[] = []
        if (rgResult) {
          for (const [fpath, items] of Object.entries(rgResult)) {
            for (const [lineNum, lineText] of items) {
              results.push({ path: fpath, line: lineNum, text: lineText })
            }
          }
        }

        // When path points to a specific file, filter results to only include
        // matches from the intended file (ripgrep may return broader results).
        if (results.length > 0 && effectivePath !== "/" && isFile) {
          let expectedPath: string
          if (this._virtualMode) {
            const relative = path.relative(this._cwd, baseFull)
            expectedPath = "/" + relative.split(path.sep).join("/")
          } else {
            expectedPath = baseFull
          }
          results = results.filter((m) => m.path === expectedPath)
        }

        let source = results.length > 0 ? "ripgrep" : "none"

        // Fall back to encoding-aware literal search when:
        // - ripgrep is unavailable (null/undefined), OR
        // - ripgrep returned empty for a single file (may be non-UTF-8 / binary-detected,
        //   e.g. GBK/Shift-JIS files that ripgrep skips as "binary")
        // For directory-level searches, empty ripgrep results are normal — skip fallback
        // to keep grep performance aligned with rg-first tools like Claude Code.
        let fallbackStoppedEarly = false
        if (!rgAvailable || (results.length === 0 && isFile)) {
          const t1 = Date.now()
          const fallbackResult = await this.encodingAwareLiteralSearch(
            effectivePattern,
            baseFull,
            effectiveGlob ?? null,
            realpathCache,
            scanSignal
          )
          fallbackStoppedEarly = fallbackResult.stoppedEarly
          const fallbackMs = Date.now() - t1
          for (const [fpath, items] of Object.entries(fallbackResult.results)) {
            for (const [lineNum, lineText] of items) {
              results.push({ path: fpath, line: lineNum, text: lineText })
            }
          }
          if (results.length > 0) source = "encoding-aware-fallback"
          console.log(
            `[LocalSandbox] grepRaw fallback: pattern="${effectivePattern}", results=${results.length}, fallbackMs=${fallbackMs}`
          )
        }

        console.log(
          `[LocalSandbox] grepRaw: source=${source}, pattern="${effectivePattern}", results=${results.length}, rgMs=${rgMs}`
        )

        // Filter out matches inside disabled skills so their content cannot leak via grep.
        if (this._hiddenSkillDirKeys.size > 0 || this._allowedSkillNames !== undefined) {
          results = results.filter((m) => !this.isHiddenSkillPath(m.path, realpathCache))
        }

        // Filter out any results from sensitive directories
        if (this.windowsSandbox === "elevated") {
          results = results.filter((m) => {
            return !this.isSensitiveSandboxPath(m.path, realpathCache)
          })
        }

        const capped: GrepMatch[] = []
        let charCount = 0

        for (const match of results) {
          if (capped.length >= LocalSandbox.MAX_GREP_MATCHES) break
          // Truncate overly long lines (e.g. minified JS) to avoid blowing the char budget
          const text = LocalSandbox.truncateGrepLine(match.text)
          const estChars = match.path.length + text.length + 16
          if (charCount + estChars > LocalSandbox.MAX_GREP_CHARS) break
          capped.push(text !== match.text ? { ...match, text } : match)
          charCount += estChars
        }

        if (capped.length < results.length) {
          const omitted = results.length - capped.length
          console.log(
            "[LocalSandbox] grepRaw capped results:",
            `${capped.length}/${results.length}`,
            `(omitted ${omitted}, chars=${charCount})`
          )
          capped.push({
            path: "(truncated)",
            line: 0,
            text: `Found ${results.length} total matches, showing first ${capped.length}. ${omitted} omitted — refine pattern/path/glob.`
          })
        } else if (fallbackStoppedEarly) {
          capped.push({
            path: "(truncated)",
            line: 0,
            text: `Fallback search stopped after reaching scan/output limits. Showing first ${capped.length} matches — refine pattern/path/glob.`
          })
        }
        return capped
      }),
      this.abortSignal
    )

    const postResult = await this.runHooks("PostToolUse", {
      toolName: "grep",
      toolArgs: { pattern: effectivePattern, path: effectivePath, glob: effectiveGlob },
      toolResult: JSON.stringify(capped),
      workspacePath: this.workingDir,
      sessionId: this.runId
    })
    throwIfHookHalt("PostToolUse", postResult, "grep was stopped by a PostToolUse hook")
    const postFeedback = LocalSandbox.formatPostHookTextFeedback(postResult)
    if (postFeedback) {
      capped.push({
        path: `[Hook feedback] ${postFeedback}`,
        line: 0,
        text: ""
      })
    }

    return capped
  }

  /**
   * Cap glob results because repository-wide globs can easily return thousands
   * of files and consume context on small windows.
   */
  async globInfo(pattern: string, path = "/"): Promise<FileInfo[]> {
    const realpathCache = new Map<string, string | null>()
    if (this.isBlockedBySandbox(path, realpathCache)) {
      return []
    }
    if (this.isHiddenSkillPath(path, realpathCache)) {
      return []
    }
    let effectivePattern = pattern
    let effectivePath = path
    const preResult = await this.runPreToolUseHook("glob", { pattern, path })
    if (preResult?.blocked || preResult?.decision === "block") {
      const reason = preResult.stdout || preResult.reason || "glob was blocked by a hook"
      return [{ path: `[Hook blocked] ${reason}`, is_dir: false } as FileInfo]
    }
    const updatedArgs = LocalSandbox.mergeUpdatedInput({ pattern, path }, preResult?.updatedInput)
    if (typeof updatedArgs.pattern === "string" && updatedArgs.pattern) {
      effectivePattern = updatedArgs.pattern
    }
    if (typeof updatedArgs.path === "string" && updatedArgs.path) {
      effectivePath = updatedArgs.path
    }
    if (this.isHiddenSkillPath(effectivePath, realpathCache)) {
      return []
    }
    if (this.isBlockedBySandbox(effectivePath, realpathCache)) {
      return []
    }
    let infos = await boundedInspection(this.abortSignal, () => super.globInfo(effectivePattern, effectivePath))
    // Hide files that fall inside any disabled skill so the agent cannot list them.
    if (this._hiddenSkillDirKeys.size > 0 || this._allowedSkillNames !== undefined) {
      infos = infos.filter((f) => !this.isHiddenSkillPath(f.path, realpathCache))
    }
    // Filter out any results that fall within sensitive directories
    if (this.windowsSandbox === "elevated") {
      infos = infos.filter((f) => {
        return !this.isSensitiveSandboxPath(f.path, realpathCache)
      })
    }
    let finalInfos = infos
    if (finalInfos.length > LocalSandbox.MAX_GLOB_ENTRIES) {
      const capped = finalInfos.slice(0, LocalSandbox.MAX_GLOB_ENTRIES)
      const omitted = finalInfos.length - capped.length
      console.log(
        "[LocalSandbox] globInfo capped results:",
        `${capped.length}/${finalInfos.length}`,
        `for pattern=${effectivePattern}`
      )
      capped.push({
        path: `(truncated) Found ${finalInfos.length} total, showing first ${capped.length}. ${omitted} omitted — use a more specific glob pattern or path.`,
        is_dir: false
      } as FileInfo)
      finalInfos = capped
    }

    const postResult = await this.runHooks("PostToolUse", {
      toolName: "glob",
      toolArgs: { pattern: effectivePattern, path: effectivePath },
      toolResult: JSON.stringify(finalInfos),
      workspacePath: this.workingDir,
      sessionId: this.runId
    })
    throwIfHookHalt("PostToolUse", postResult, "glob was stopped by a PostToolUse hook")
    const postFeedback = LocalSandbox.formatPostHookTextFeedback(postResult)
    if (postFeedback) {
      finalInfos = [
        ...finalInfos,
        { path: `[Hook feedback] ${postFeedback}`, is_dir: false } as FileInfo
      ]
    }
    return finalInfos
  }

  /**
   * Light cap for ls to avoid pathological large directory listings.
   */
  async lsInfo(path: string): Promise<FileInfo[]> {
    const realpathCache = new Map<string, string | null>()
    if (this.isHiddenSkillPath(path, realpathCache)) {
      return [
        {
          path: `Error listing '${path}': skill is disabled`,
          is_dir: false
        } as FileInfo
      ]
    }
    if (this.isBlockedBySandbox(path, realpathCache)) {
      return [
        {
          path: "Error: Access denied — this directory is restricted by sandbox policy.",
          is_dir: false
        } as FileInfo
      ]
    }
    let effectivePath = path
    const preResult = await this.runPreToolUseHook("ls", { path })
    if (preResult?.blocked || preResult?.decision === "block") {
      const reason = preResult.stdout || preResult.reason || "ls was blocked by a hook"
      return [{ path: `[Hook blocked] ${reason}`, is_dir: false } as FileInfo]
    }
    const updatedArgs = LocalSandbox.mergeUpdatedInput({ path }, preResult?.updatedInput)
    if (typeof updatedArgs.path === "string" && updatedArgs.path) {
      effectivePath = updatedArgs.path
    }
    if (this.isHiddenSkillPath(effectivePath, realpathCache)) {
      return [
        {
          path: `Error listing '${effectivePath}': skill is disabled`,
          is_dir: false
        } as FileInfo
      ]
    }
    if (this.isBlockedBySandbox(effectivePath, realpathCache)) {
      return [
        {
          path: "Error: Access denied — this directory is restricted by sandbox policy.",
          is_dir: false
        } as FileInfo
      ]
    }
    let infos = await boundedInspection(this.abortSignal, () => super.lsInfo(effectivePath))
    infos = infos.filter((f) => !this.isHiddenSkillPath(f.path, realpathCache))
    // Filter out any results that fall within sensitive directories
    if (this.windowsSandbox === "elevated") {
      infos = infos.filter((f) => {
        return !this.isSensitiveSandboxPath(f.path, realpathCache)
      })
    }
    let finalInfos = infos
    if (finalInfos.length > LocalSandbox.MAX_LS_ENTRIES) {
      const capped = finalInfos.slice(0, LocalSandbox.MAX_LS_ENTRIES)
      const omitted = finalInfos.length - capped.length
      console.log(
        "[LocalSandbox] lsInfo capped results:",
        `${capped.length}/${finalInfos.length}`,
        `for path=${effectivePath}`
      )
      capped.push({
        path: `(truncated) Found ${finalInfos.length} total, showing first ${capped.length}. ${omitted} omitted — use a more specific path.`,
        is_dir: false
      } as FileInfo)
      finalInfos = capped
    }

    const postResult = await this.runHooks("PostToolUse", {
      toolName: "ls",
      toolArgs: { path: effectivePath },
      toolResult: JSON.stringify(finalInfos),
      workspacePath: this.workingDir,
      sessionId: this.runId
    })
    throwIfHookHalt("PostToolUse", postResult, "ls was stopped by a PostToolUse hook")
    const postFeedback = LocalSandbox.formatPostHookTextFeedback(postResult)
    if (postFeedback) {
      finalInfos = [
        ...finalInfos,
        { path: `[Hook feedback] ${postFeedback}`, is_dir: false } as FileInfo
      ]
    }
    return finalInfos
  }

  private static readonly LINE_NUMBER_WIDTH = 6
  private static readonly MAX_LINE_LENGTH = 10_000
  private static readonly MAX_READ_LIMIT = READ_FILE_MAX_LIMIT
  private static readonly READ_FAST_PATH_MAX_SIZE = 10 * 1024 * 1024
  private static readonly READ_ENCODING_SAMPLE_BYTES = 8192
  private static readonly READ_ENCODING_SAMPLE_SEGMENTS = 3
  private static readonly READ_TARGET_ENCODING_SAMPLE_BYTES = 64 * 1024

  private static readonly SUPPORTS_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number"

  private static readonly KNOWN_BINARY_EXTENSIONS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
    ".ico",
    ".mp3",
    ".mp4",
    ".wav",
    ".mov",
    ".avi",
    ".mkv",
    ".zip",
    ".gz",
    ".tar",
    ".rar",
    ".7z",
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".pyc",
    ".class",
    ".o",
    ".obj",
    ".sqlite",
    ".db",
    ".pdf",
    ".doc",
    ".xls",
    ".ppt",
    ".docx",
    ".xlsx",
    ".pptx"
  ])

  /**
   * Detect file encoding from raw buffer (inspired by Cline's detectEncoding,
   * but extended for read+write: Cline only uses it for reading, while we also
   * use the detected encoding to write back, so we upgrade ASCII → UTF-8 to
   * avoid replacing non-ASCII chars with '?').
   * 0. Fast reject known binary extensions before any I/O-heavy detection
   * 1. Check for binary via null/control-byte sampling before accepting text guesses
   * 2. Try jschardet — if it returns a valid encoding, use it (ASCII → utf-8)
   * 3. Fallback to utf-8 for plain text
   */
  private detectEncoding(buffer: Buffer, ext?: string): string {
    if (ext && LocalSandbox.KNOWN_BINARY_EXTENSIONS.has(ext)) {
      throw new Error(`Cannot read binary file type: ${ext}`)
    }

    const detected = chardet.detect(buffer)
    const detectedEncoding =
      detected && detected.encoding && iconv.encodingExists(detected.encoding)
        ? detected.encoding
        : null
    if (
      LocalSandbox.hasBinaryControlBytes(buffer) &&
      !LocalSandbox.isKnownTextEncodingWithNullBytes(detectedEncoding)
    ) {
      throw new Error(`Cannot read text for file type: ${ext || "unknown"}`)
    }

    if (detectedEncoding) {
      // ASCII is a strict subset of UTF-8; upgrade so non-ASCII chars
      // written by the agent (e.g. CJK) are not replaced with '?'.
      if (detectedEncoding.toLowerCase() === "ascii") return "utf-8"
      return detectedEncoding
    }

    return "utf-8"
  }

  private static hasBinaryControlBytes(buffer: Buffer): boolean {
    const sampleLen = buffer.length
    if (sampleLen === 0) return false

    let nonPrintableCount = 0
    for (let i = 0; i < sampleLen; i++) {
      const byte = buffer[i]
      if (byte === 0) return true
      if (byte < 9 || (byte > 13 && byte < 32)) {
        nonPrintableCount++
      }
    }
    return nonPrintableCount / sampleLen > 0.3
  }

  private static isKnownTextEncodingWithNullBytes(encoding: string | null): boolean {
    if (!encoding) return false
    const normalized = LocalSandbox.normalizeEncodingName(encoding)
    return normalized.startsWith("utf16") || normalized.startsWith("utf32")
  }

  private async readEncodingSample(
    resolvedPath: string,
    fileSize: number,
    signal: AbortSignal
  ): Promise<Buffer> {
    const sampleSize = Math.min(LocalSandbox.READ_ENCODING_SAMPLE_BYTES, fileSize)
    if (sampleSize <= 0) return Buffer.alloc(0)

    const maxOffset = Math.max(0, fileSize - sampleSize)
    const segmentCount: number = LocalSandbox.READ_ENCODING_SAMPLE_SEGMENTS
    const offsets = Array.from(
      new Set(
        Array.from({ length: segmentCount }, (_, index) => {
          return Math.round((maxOffset * index) / Math.max(1, segmentCount - 1))
        })
      )
    ).sort((a, b) => a - b)

    const openFlags = LocalSandbox.SUPPORTS_NOFOLLOW
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY
    signal.throwIfAborted()
    const fd = await fs.open(resolvedPath, openFlags)
    const samples: Buffer[] = []
    try {
      for (const offset of offsets) {
        signal.throwIfAborted()
        const sampleBuffer = Buffer.alloc(sampleSize)
        const { bytesRead } = await fd.read(sampleBuffer, 0, sampleSize, offset)
        if (bytesRead > 0) samples.push(sampleBuffer.subarray(0, bytesRead))
      }
    } finally {
      await fd.close()
    }
    return Buffer.concat(samples)
  }

  private async readTargetEncodingSample(
    resolvedPath: string,
    offset: number,
    limit: number,
    signal: AbortSignal
  ): Promise<Buffer> {
    const samples: Buffer[] = []
    const endLine = offset + limit
    let sampledBytes = 0
    let lineIndex = 0
    let stream: ReadStream | null = null

    const appendSample = (chunk: Buffer): void => {
      if (sampledBytes >= LocalSandbox.READ_TARGET_ENCODING_SAMPLE_BYTES) return
      const remaining = LocalSandbox.READ_TARGET_ENCODING_SAMPLE_BYTES - sampledBytes
      const sample = chunk.subarray(0, Math.min(remaining, chunk.length))
      if (sample.length > 0) {
        samples.push(sample)
        sampledBytes += sample.length
      }
    }

    const openFlags = LocalSandbox.SUPPORTS_NOFOLLOW
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY
    signal.throwIfAborted()
    const fd = await fs.open(resolvedPath, openFlags)
    try {
      signal.throwIfAborted()
      stream = fd.createReadStream({ start: 0, autoClose: false, signal })
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        let start = 0
        let newline = chunk.indexOf(0x0a, start)
        while (newline !== -1) {
          if (lineIndex >= offset && lineIndex < endLine) {
            appendSample(chunk.subarray(start, newline))
          }
          lineIndex++
          if (lineIndex >= endLine && sampledBytes > 0) {
            stream.destroy()
            return Buffer.concat(samples)
          }
          start = newline + 1
          newline = chunk.indexOf(0x0a, start)
        }

        if (start < chunk.length && lineIndex >= offset && lineIndex < endLine) {
          appendSample(chunk.subarray(start))
          if (sampledBytes >= LocalSandbox.READ_TARGET_ENCODING_SAMPLE_BYTES) {
            stream.destroy()
            return Buffer.concat(samples)
          }
        }
      }
    } finally {
      stream?.destroy()
      await fd.close()
    }

    return Buffer.concat(samples)
  }

  private static containsReplacementCharacter(lines: string[]): boolean {
    return lines.some((line) => line.includes("\uFFFD"))
  }

  private static normalizeEncodingName(encoding: string): string {
    return encoding.toLowerCase().replace(/[-_\s]/g, "")
  }

  private createFormattedReadLineState(): FormattedReadLineState {
    return {
      lines: [],
      charLength: 0,
      truncatedByOutputBudget: false,
      truncatedWithinLine: null,
      truncatedBeforeLine: null,
      lastVisibleSourceLine: null
    }
  }

  private markReadLineBudgetExceeded(
    state: FormattedReadLineState,
    lineNum: number,
    chunkIdx: number
  ): void {
    state.truncatedByOutputBudget = true
    if (state.lastVisibleSourceLine === lineNum || chunkIdx > 0) {
      state.truncatedWithinLine = lineNum
    } else {
      state.truncatedBeforeLine = lineNum
    }
  }

  private appendFormattedReadLine(
    state: FormattedReadLineState,
    lineNum: number,
    chunkIdx: number,
    text: string,
    maxOutputLines: number,
    maxOutputChars?: number
  ): boolean {
    const w = LocalSandbox.LINE_NUMBER_WIDTH
    const label =
      chunkIdx === 0 ? lineNum.toString().padStart(w) : `${lineNum}.${chunkIdx}`.padStart(w)
    const formattedLine = `${label}\t${text}`

    if (state.lines.length >= maxOutputLines) {
      this.markReadLineBudgetExceeded(state, lineNum, chunkIdx)
      return false
    }
    if (maxOutputChars != null) {
      const nextLength = state.charLength + (state.lines.length > 0 ? 1 : 0) + formattedLine.length
      if (nextLength > maxOutputChars) {
        this.markReadLineBudgetExceeded(state, lineNum, chunkIdx)
        return false
      }
      state.charLength = nextLength
    } else {
      state.charLength += (state.lines.length > 0 ? 1 : 0) + formattedLine.length
    }

    state.lines.push(formattedLine)
    state.lastVisibleSourceLine = lineNum
    return true
  }

  /**
   * Format lines with line numbers (compatible with deepagents' format).
   * Long lines are chunked with continuation markers (e.g. 5.1, 5.2).
   */
  private formatLines(
    lines: string[],
    startLine: number,
    maxOutputLines: number,
    maxOutputChars?: number
  ): FormattedReadLineState {
    const state = this.createFormattedReadLineState()
    const maxLen = LocalSandbox.MAX_LINE_LENGTH

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const lineNum = i + startLine
      if (line.length <= maxLen) {
        if (
          !this.appendFormattedReadLine(state, lineNum, 0, line, maxOutputLines, maxOutputChars)
        ) {
          break
        }
      } else {
        const numChunks = Math.ceil(line.length / maxLen)
        for (let chunkIdx = 0; chunkIdx < numChunks; chunkIdx++) {
          const start = chunkIdx * maxLen
          const chunk = line.slice(start, start + maxLen)
          if (
            !this.appendFormattedReadLine(
              state,
              lineNum,
              chunkIdx,
              chunk,
              maxOutputLines,
              maxOutputChars
            )
          ) {
            break
          }
        }
      }

      if (state.truncatedByOutputBudget) break
    }

    return state
  }

  private static validateReadRange(offset: number, limit: number): string | null {
    if (!Number.isInteger(offset) || offset < 0) {
      return "Error: offset must be a non-negative integer"
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      return "Error: limit must be a positive integer"
    }
    if (limit > LocalSandbox.MAX_READ_LIMIT) {
      return `Error: limit must be less than or equal to ${LocalSandbox.MAX_READ_LIMIT}`
    }
    return null
  }

  private formatReadRangeFromContent(
    content: string,
    offset: number,
    limit: number,
    resolvedPath: string,
    options: LocalSandboxReadFileOptions
  ): ReadRangeFormatResult {
    const lines = LocalSandbox.splitFileLines(content)
    const end = Math.min(offset + limit, lines.length)
    const selected = lines.slice(offset, end)
    const maxOutputLines = options.includeLookahead === true ? limit + 1 : limit
    const formatted = this.formatLines(
      selected,
      offset + 1,
      maxOutputLines,
      options.maxFormattedContentChars
    )
    return {
      formattedLines: formatted.lines,
      totalLines: lines.length,
      hasNonWhitespace: content.trim() !== "",
      resolvedPath,
      truncatedByOutputBudget: formatted.truncatedByOutputBudget,
      truncatedWithinLine: formatted.truncatedWithinLine,
      truncatedBeforeLine: formatted.truncatedBeforeLine,
      lastVisibleSourceLine: formatted.lastVisibleSourceLine
    }
  }

  private static splitFileLines(content: string): string[] {
    const lines = content.split("\n")
    if (lines.length > 0 && lines[lines.length - 1] === "") return lines.slice(0, -1)
    return lines
  }

  private async formatReadRangeFromStream(
    resolvedPath: string,
    encoding: string,
    offset: number,
    limit: number,
    options: LocalSandboxReadFileOptions,
    signal: AbortSignal
  ): Promise<ReadRangeFormatResult> {
    const formatted = this.createFormattedReadLineState()
    const endLine = offset + limit
    const maxOutputLines = options.includeLookahead === true ? limit + 1 : limit
    const maxLen = LocalSandbox.MAX_LINE_LENGTH
    let lineIndex = 0
    let currentChunk = ""
    let currentChunkIdx = 0
    let hasNonWhitespace = false
    let endedAfterNewline = false

    const isSelectedLine = () => lineIndex >= offset && lineIndex < endLine

    const appendSegment = (segment: string): void => {
      if (segment.trim() !== "") hasNonWhitespace = true
      if (formatted.truncatedByOutputBudget) return
      if (!isSelectedLine()) return
      if (formatted.lines.length >= maxOutputLines) {
        this.markReadLineBudgetExceeded(formatted, lineIndex + 1, currentChunkIdx)
        return
      }

      let remaining = segment
      while (remaining.length > 0 && formatted.lines.length < maxOutputLines) {
        const available = maxLen - currentChunk.length
        currentChunk += remaining.slice(0, available)
        remaining = remaining.slice(available)
        if (currentChunk.length === maxLen) {
          const appended = this.appendFormattedReadLine(
            formatted,
            lineIndex + 1,
            currentChunkIdx,
            currentChunk,
            maxOutputLines,
            options.maxFormattedContentChars
          )
          if (!appended) return
          currentChunk = ""
          currentChunkIdx++
        }
      }
      if (remaining.length > 0) {
        this.markReadLineBudgetExceeded(formatted, lineIndex + 1, currentChunkIdx)
      }
    }

    const finishLine = (): void => {
      if (isSelectedLine() && !formatted.truncatedByOutputBudget) {
        if (currentChunk.endsWith("\r")) currentChunk = currentChunk.slice(0, -1)
        if (currentChunk.length > 0 || currentChunkIdx === 0) {
          this.appendFormattedReadLine(
            formatted,
            lineIndex + 1,
            currentChunkIdx,
            currentChunk,
            maxOutputLines,
            options.maxFormattedContentChars
          )
        }
      }
      lineIndex++
      currentChunk = ""
      currentChunkIdx = 0
      endedAfterNewline = true
    }

    const openFlags = LocalSandbox.SUPPORTS_NOFOLLOW
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY
    signal.throwIfAborted()
    const fd = await fs.open(resolvedPath, openFlags)
    try {
      signal.throwIfAborted()
      // Consume the source itself so disk errors reach this promise (pipe does not forward them).
      const decoder = iconv.getDecoder(encoding)
      const consume = (chunk: string) => {
        let start = 0
        let newline = chunk.indexOf("\n", start)
        while (newline !== -1) {
          appendSegment(chunk.slice(start, newline))
          finishLine()
          start = newline + 1
          newline = chunk.indexOf("\n", start)
        }
        if (start < chunk.length) {
          endedAfterNewline = false
          appendSegment(chunk.slice(start))
        }
      }
      const stream = fd.createReadStream({ start: 0, autoClose: false, signal })
      try {
        for await (const chunk of stream) consume(decoder.write(chunk as Buffer))
        const tail = decoder.end()
        if (tail) consume(tail)
      } finally {
        stream.destroy()
      }
      if (!endedAfterNewline || currentChunk.length > 0 || currentChunkIdx > 0) {
        finishLine()
      }
    } finally {
      await fd.close()
    }

    return {
      formattedLines: formatted.lines,
      totalLines: lineIndex,
      hasNonWhitespace,
      resolvedPath,
      truncatedByOutputBudget: formatted.truncatedByOutputBudget,
      truncatedWithinLine: formatted.truncatedWithinLine,
      truncatedBeforeLine: formatted.truncatedBeforeLine,
      lastVisibleSourceLine: formatted.lastVisibleSourceLine
    }
  }

  private async formatReadRange(
    filePath: string,
    offset: number,
    limit: number,
    options: LocalSandboxReadFileOptions,
    signal: AbortSignal
  ): Promise<ReadRangeFormatResult> {
    const resolvedPath = this._resolvePath(filePath)
    const stat = await fs.lstat(resolvedPath)
    signal.throwIfAborted()
    if (stat.isSymbolicLink()) throw new Error(`Symlinks are not allowed: ${filePath}`)
    if (!stat.isFile()) throw new Error(`File '${filePath}' not found`)

    const ext = path.extname(resolvedPath).toLowerCase()
    if (LocalSandbox.KNOWN_BINARY_EXTENSIONS.has(ext)) {
      throw new Error(`Cannot read binary file type: ${ext}`)
    }

    const protectedContent = Boolean(findProtectedMarketRoot(resolvedPath))
    if (this._validateFileRead || protectedContent || stat.size < LocalSandbox.READ_FAST_PATH_MAX_SIZE) {
      const { buffer, resolvedPath: fastPathResolved } = await this.readFileBuffer(
        filePath,
        this._validateFileRead ? this._maxFileSizeBytes : protectedContent
          ? Math.ceil((this._maxFileSizeBytes * 4) / 3) + 64
          : LocalSandbox.READ_FAST_PATH_MAX_SIZE,
        signal
      )
      const encoding = this.detectEncoding(buffer, path.extname(fastPathResolved).toLowerCase())
      const content = iconv.decode(buffer, encoding)
      return this.formatReadRangeFromContent(content, offset, limit, fastPathResolved, options)
    }

    const sample = await this.readEncodingSample(resolvedPath, stat.size, signal)
    signal.throwIfAborted()
    const encoding = this.detectEncoding(sample, ext)
    const result = await this.formatReadRangeFromStream(
      resolvedPath,
      encoding,
      offset,
      limit,
      options,
      signal
    )
    if (!LocalSandbox.containsReplacementCharacter(result.formattedLines)) {
      return result
    }

    const targetSample = await this.readTargetEncodingSample(resolvedPath, offset, limit, signal)
    if (targetSample.length === 0) return result

    const targetEncoding = this.detectEncoding(targetSample, ext)
    if (
      LocalSandbox.normalizeEncodingName(targetEncoding) ===
      LocalSandbox.normalizeEncodingName(encoding)
    ) {
      return result
    }

    return await this.formatReadRangeFromStream(
      resolvedPath,
      targetEncoding,
      offset,
      limit,
      options,
      signal
    )
  }

  /**
   * Override read to auto-detect file encoding (GBK, Shift_JIS, etc.)
   * instead of hardcoded UTF-8. Uses jschardet + iconv-lite, same as Cline.
   *
   * Preserves original FilesystemBackend features:
   *  - resolvePath() for virtual mode / security
   *  - O_NOFOLLOW / symlink protection
   *  - offset/limit pagination
   *  - long-line chunking with continuation markers
   *
   * Adds (same as Cline):
   *  - Automatic encoding detection via jschardet
   *  - Multi-encoding decoding via iconv-lite
   *  - Binary file detection as fallback when jschardet fails
   */
  async read(
    filePath: string,
    offset = 0,
    limit = READ_FILE_DEFAULT_LIMIT,
    options: LocalSandboxReadFileOptions = {}
  ): Promise<string> {
    const abortSignal = this.hookCancellationSignal
    abortSignal?.throwIfAborted()
    if (this.isHiddenSkillPath(filePath)) {
      return `Error reading file '${filePath}': skill is disabled`
    }
    if (this.isBlockedBySandbox(filePath)) {
      return `Error: Access denied — '${filePath}' is restricted by sandbox policy.`
    }
    let effectiveFilePath = filePath
    let effectiveOffset = offset
    let effectiveLimit = limit
    try {
      const preHookArgs = LocalSandbox.readFileHookArgs(filePath, offset, limit)
      const preResult = await this.runPreToolUseHook("read_file", preHookArgs)
      if (preResult?.blocked || preResult?.decision === "block") {
        const reason = preResult.stdout || preResult.reason || "read_file was blocked by a hook"
        return `Error reading file '${filePath}': [Hook blocked] ${reason}`
      }
      const updatedArgs = LocalSandbox.mergeUpdatedInput(preHookArgs, preResult?.updatedInput)
      effectiveFilePath = LocalSandbox.readFilePathFromHookArgs(
        updatedArgs,
        preResult?.updatedInput,
        filePath
      )
      effectiveOffset =
        typeof updatedArgs.offset === "number" && Number.isFinite(updatedArgs.offset)
          ? updatedArgs.offset
          : offset
      effectiveLimit =
        typeof updatedArgs.limit === "number" && Number.isFinite(updatedArgs.limit)
          ? updatedArgs.limit
          : limit
    } catch (error) {
      if (isHookHaltError(error) || isFailureFuseHaltError(error)) throw error
      throw error
    }
    if (this.isHiddenSkillPath(effectiveFilePath)) {
      return `Error reading file '${effectiveFilePath}': skill is disabled`
    }
    if (this.isBlockedBySandbox(effectiveFilePath)) {
      return `Error: Access denied — '${effectiveFilePath}' is restricted by sandbox policy.`
    }
    if (this._validateFileRead) {
      try {
        const denial = await boundedInspection(this.abortSignal, () =>
          this.validateCanonicalFileRead(this._resolvePath(effectiveFilePath))
        )
        if (denial) return `Error: Access denied — ${denial}`
      } catch (error) {
        return `Error reading file '${effectiveFilePath}': ${error instanceof Error ? error.message : String(error)}`
      }
    }
    const rangeError = LocalSandbox.validateReadRange(effectiveOffset, effectiveLimit)
    if (rangeError) {
      return await this.applyPostToolUseHookToText(
        "read_file",
        LocalSandbox.readFileHookArgs(effectiveFilePath, effectiveOffset, effectiveLimit),
        rangeError
      )
    }
    let skillMatch: SkillLifecycleMatch | null = null
    let fireSkillHooks = false
    const skillHookNotes: string[] = []
    try {
      try {
        const resolvedForSkill = this._resolvePath(effectiveFilePath)
        skillMatch =
          this._skillLifecycleRegistry?.resolveRead(effectiveFilePath, resolvedForSkill) ?? null
        if (
          options.expectedSkillName &&
          (skillMatch?.name !== options.expectedSkillName ||
            !isSameMarkdownDocumentPath(skillMatch.path, filePath) ||
            !isSameMarkdownDocumentPath(resolvedForSkill, filePath))
        ) {
          return "Error: Requested skill is unavailable."
        }
        const skillHookKey = skillMatch ? this.getSkillHookKey(skillMatch) : ""
        if (skillMatch && !this._skillHooksFired.has(skillHookKey)) {
          fireSkillHooks = true
          const preContext: HookContext = {
            toolName: "read_file",
            toolArgs: LocalSandbox.readFileHookArgs(
              effectiveFilePath,
              effectiveOffset,
              effectiveLimit
            ),
            workspacePath: this.workingDir,
            sessionId: this.runId,
            skillName: skillMatch.name,
            skillPath: skillMatch.path,
            skillRoot: skillMatch.rootDir,
            pluginId: skillMatch.pluginId,
            pluginName: skillMatch.pluginName,
            pluginRoot: skillMatch.pluginRoot,
            skillTriggerToolName: "read_file"
          }
          const preResult = await this.runHooks("PreSkillUse", preContext)
          throwIfHookHalt(
            "PreSkillUse",
            preResult,
            `Skill ${skillMatch.name} was stopped by a hook`
          )
          if (preResult?.blocked || preResult?.decision === "block") {
            const reason =
              preResult.reason ||
              preResult.stopReason ||
              preResult.stdout ||
              preResult.stderr ||
              `Skill ${skillMatch.name} was blocked by a hook`
            return `Error reading skill '${skillMatch.name}': [Hook blocked] ${reason}`
          }
          skillHookNotes.push(
            ...[
              preResult?.suppressOutput === true ? undefined : preResult?.stdout,
              preResult?.additionalContext,
              preResult?.systemMessage
            ].filter((item): item is string => Boolean(item))
          )
          this._skillHooksFired.add(skillHookKey)
        }
      } catch (hookError) {
        abortSignal?.throwIfAborted()
        if (isHookHaltError(hookError) || isFailureFuseHaltError(hookError)) throw hookError
        if (options.expectedSkillName) throw hookError
        console.warn("[Hooks] PreSkillUse error:", hookError)
      }

      const {
        formattedLines,
        totalLines,
        hasNonWhitespace,
        resolvedPath,
        truncatedByOutputBudget,
        truncatedWithinLine,
        truncatedBeforeLine,
        lastVisibleSourceLine
      } = await withFileOperation(
        this.workingDir,
        this._resolvePath(effectiveFilePath),
        "read",
        async () => {
          return boundedInspection(this.abortSignal, async (signal) => {
            const result = await this.formatReadRange(
              effectiveFilePath, effectiveOffset, effectiveLimit, options, signal
            )
            signal.throwIfAborted()
            await this.recordReadTime(result.resolvedPath, signal)
            return result
          })
        },
        this.abortSignal
      )
      abortSignal?.throwIfAborted()

      if (!hasNonWhitespace) {
        recordTrustedToolFilePreviewSource(resolvedPath, "read")
        return await this.applyPostToolUseHookToText(
          "read_file",
          LocalSandbox.readFileHookArgs(effectiveFilePath, effectiveOffset, effectiveLimit),
          "System reminder: File exists but has empty contents"
        )
      }

      if (effectiveOffset >= totalLines) {
        return await this.applyPostToolUseHookToText(
          "read_file",
          LocalSandbox.readFileHookArgs(effectiveFilePath, effectiveOffset, effectiveLimit),
          `Error: Line offset ${effectiveOffset} exceeds file length (${totalLines} lines)`
        )
      }

      recordTrustedToolFilePreviewSource(resolvedPath, "read")

      const total = totalLines
      const hasMore = effectiveOffset + effectiveLimit < total
      const end = Math.min(effectiveOffset + effectiveLimit, total)
      const formatted = formattedLines.join("\n")
      let result = formatted
      if (truncatedByOutputBudget) {
        const visibleEnd = lastVisibleSourceLine ?? end
        const header =
          truncatedWithinLine != null
            ? `[Lines ${effectiveOffset + 1}-${visibleEnd} of ${total}. Output was truncated within line ${truncatedWithinLine}; reformat long lines or use a more specific command before continuing.]`
            : truncatedBeforeLine != null && lastVisibleSourceLine != null
              ? `[Lines ${effectiveOffset + 1}-${visibleEnd} of ${total}. Output was truncated before line ${truncatedBeforeLine}; use offset=${visibleEnd} to read more.]`
              : lastVisibleSourceLine != null
                ? `[Lines ${effectiveOffset + 1}-${visibleEnd} of ${total}. Use offset=${visibleEnd} to read more.]`
                : `[Lines ${effectiveOffset + 1}-${end} of ${total}. Output was truncated before file content; retry with a smaller limit.]`
        result = formatted ? `${header}\n${formatted}` : header
      } else if (hasMore) {
        result =
          `[Lines ${effectiveOffset + 1}-${end} of ${total}. Use offset=${end} to read more.]\n` +
          formatted
      }

      if (skillMatch && isSameMarkdownDocumentPath(resolvedPath, skillMatch.path)) {
        result = renderPluginSkillMarkdownPlaceholders(result, skillMatch, {
          pluginWorkspace: this.pluginWorkspace,
          projectDir: this.projectDir,
          featureId: this.featureId,
          systemId: this.systemId
        })
      }

      if (fireSkillHooks && skillMatch) {
        this._hookScope?.activateSkill(skillMatch.name, skillMatch.pluginId, skillMatch.rootDir)
        this._hookScope?.activatePersistentHooks(
          this.resolveHooks("PreToolUse", {
            toolName: "read_file",
            toolArgs: LocalSandbox.readFileHookArgs(
              effectiveFilePath,
              effectiveOffset,
              effectiveLimit
            ),
            workspacePath: this.workingDir,
            sessionId: this.runId,
            skillName: skillMatch.name,
            skillPath: skillMatch.path,
            skillRoot: skillMatch.rootDir,
            pluginId: skillMatch.pluginId,
            pluginName: skillMatch.pluginName,
            pluginRoot: skillMatch.pluginRoot,
            skillTriggerToolName: "read_file"
          })
        )
        this._skillUseTracker?.recordSkillUse(skillMatch, {
          trigger: "read_file",
          triggerToolName: "read_file"
        })
        this.enqueueSkillHookContext(skillMatch, skillHookNotes)
      }

      const hookVisibleResult =
        options.includeLookahead === true ? trimReadFileOutputLines(result, effectiveLimit) : result
      const finalResult = await this.applyPostToolUseHookToText(
        "read_file",
        LocalSandbox.readFileHookArgs(effectiveFilePath, effectiveOffset, effectiveLimit),
        hookVisibleResult
      )
      if (formattedLines.length > 0) {
        await this.recordSuccessfulSystemConstraintRead(resolvedPath, options.traceContext)
      }
      abortSignal?.throwIfAborted()
      return finalResult
    } catch (e: unknown) {
      abortSignal?.throwIfAborted()
      // Do not queue another command hook when file admission itself failed.
      if (e instanceof WorkspaceExecutionLockUnavailableError) throw e
      if (isHookHaltError(e) || isFailureFuseHaltError(e)) throw e
      const msg = e instanceof Error ? e.message : String(e)
      return await this.applyPostToolUseHookToText(
        "read_file",
        LocalSandbox.readFileHookArgs(effectiveFilePath, effectiveOffset, effectiveLimit),
        `Error reading file '${effectiveFilePath}': ${msg}`
      )
    }
  }

  private async readFileBuffer(
    filePath: string,
    maxBytes?: number,
    signal?: AbortSignal
  ): Promise<{ buffer: Buffer; resolvedPath: string }> {
    return this.readResolvedFileBuffer(this._resolvePath(filePath), filePath, maxBytes, undefined, signal)
  }

  private async validateCanonicalFileRead(resolvedPath: string): Promise<string | undefined> {
    if (!this._validateFileRead) return undefined
    return this._validateFileRead(await fs.realpath(resolvedPath))
  }

  private async readResolvedFileBuffer(
    resolvedPath: string,
    displayPath: string,
    maxBytes?: number,
    edit?: { history: boolean },
    signal?: AbortSignal
  ): Promise<{ buffer: Buffer; resolvedPath: string; identity?: FileIdentity; version?: EditVersion }> {
    if (this._validateFileRead) {
      const canonical = await fs.realpath(resolvedPath)
      signal?.throwIfAborted()
      const denial = this._validateFileRead(canonical)
      if (denial) throw new Error(`Access denied — ${denial}`)
      const opened = await openStableFileHandle(path.dirname(canonical), canonical, { rejectLeafSymlink: true })
      try {
        signal?.throwIfAborted()
        const openedDenial = this._validateFileRead(opened.filePath)
        if (openedDenial) throw new Error(`Access denied — ${openedDenial}`)
        if ((await opened.handle.stat()).nlink !== 1) throw new Error("Access denied — linked file")
        const buffer = await readStableFileHandleBounded(
          opened,
          maxBytes ?? this._maxFileSizeBytes,
          signal
        )
        return { buffer, resolvedPath: opened.filePath, version: opened.identity }
      } finally {
        await opened.close()
      }
    }
    const assertReadableRegularFile = (stat: { isFile(): boolean; size: number | bigint }): void => {
      if (!stat.isFile()) {
        throw new Error(`File '${displayPath}' not found`)
      }
      if (maxBytes !== undefined && stat.size > maxBytes) {
        throw new Error(`File '${displayPath}' exceeds maximum readable size`)
      }
    }

    const entry = await fs.lstat(resolvedPath)
    signal?.throwIfAborted()
    if (!LocalSandbox.SUPPORTS_NOFOLLOW && entry.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed: ${displayPath}`)
    }
    assertReadableRegularFile(entry)
    const fd = await fs.open(
      resolvedPath,
      fsConstants.O_RDONLY | (LocalSandbox.SUPPORTS_NOFOLLOW ? fsConstants.O_NOFOLLOW : 0)
    )
    let closeAfterEvidence = false
    try {
      signal?.throwIfAborted()
      const initial = edit ? await fd.stat({ bigint: true }) : undefined
      assertReadableRegularFile(initial ?? await fd.stat())
      signal?.throwIfAborted()
      const raw = await LocalSandbox.readFileHandleBuffer(fd, displayPath, maxBytes, signal)
      const buffer = decodeMarketContent(raw)
      let identity: FileIdentity | undefined
      if (edit?.history && initial && buffer === raw && buffer.length <= MAX_IMAGE_BYTES) {
        const final = await this.sampleTurnFileHandle(fd, () => { closeAfterEvidence = true })
        const stamp = evidenceIdentity(initial)
        const observed = final && evidenceIdentity(final)
        if (initial.nlink === 1n && final && observed && final.nlink === 1n && final.size === BigInt(buffer.length) &&
            initial.size === final.size && stamp.every((value, index) => value === observed[index])) {
          identity = stamp
        }
      }
      const version = initial && {
        device: initial.dev,
        inode: initial.ino,
        size: initial.size,
        modifiedNs: initial.mtimeNs,
        changedNs: initial.ctimeNs
      }
      return { buffer, resolvedPath, identity, version }
    } finally {
      await LocalSandbox.closeEvidenceHandle(fd, closeAfterEvidence)
    }
  }

  private async sampleTurnFileHandle(
    fd: Awaited<ReturnType<typeof fs.open>>,
    deferClose: () => void
  ) {
    let pending: Promise<BigIntStats> | undefined
    try {
      return await verifyTurnFileCapture(this.workingDir, ({ read }) => read(() => {
        pending = fd.stat({ bigint: true })
        return pending
      }), this.abortSignal)
    } catch (error) {
      if (pending && error instanceof TurnFileVerificationTimeoutError) deferClose()
      return undefined
    }
  }

  private static async closeEvidenceHandle(
    fd: Awaited<ReturnType<typeof fs.open>>,
    closeAfterEvidence: boolean
  ): Promise<void> {
    const closing = fd.close()
    // The file is already read or written. Close waits for an entered fstat,
    // so let that bounded, optional operation drain outside the tool result.
    if (closeAfterEvidence) void closing.catch(() => undefined)
    else await closing
  }

  private static async readFileHandleBuffer(
    fd: Awaited<ReturnType<typeof fs.open>>,
    filePath: string,
    maxBytes?: number,
    signal?: AbortSignal
  ): Promise<Buffer> {
    if (maxBytes === undefined) {
      return await fd.readFile()
    }

    const chunks: Buffer[] = []
    let total = 0
    const stream = fd.createReadStream({ start: 0, end: maxBytes, autoClose: false, signal })
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buffer.length
        if (total > maxBytes) {
          throw new Error(`File '${filePath}' exceeds maximum readable size`)
        }
        chunks.push(buffer)
      }
    } finally {
      stream.destroy()
    }
    return Buffer.concat(chunks, total)
  }

  // ── File safety helpers ──────────────────────────────────────────────────────

  /**
   * Serialize concurrent operations on the same resolved file path.
   * Different file paths run in parallel; same path is FIFO-queued.
   */
  private async withFileLock<T>(
    resolvedPath: string,
    fn: (canonicalPath: string, physicalPath: string) => Promise<T>
  ): Promise<T> {
    return withFileOperation(this.workingDir, resolvedPath, "write", fn, this.abortSignal)
  }

  private fileIdentityKey(resolvedPath: string): string {
    const absolutePath = path.resolve(resolvedPath)
    return process.platform === "win32" ? normalizeDirKey(absolutePath) : absolutePath
  }

  private async existingFileIdentityKey(resolvedPath: string): Promise<string> {
    try {
      return this.fileIdentityKey(await fs.realpath(resolvedPath))
    } catch {
      return this.fileIdentityKey(resolvedPath)
    }
  }

  /** Record the file's mtime after a successful read or write. */
  private async recordReadTime(resolvedPath: string, signal?: AbortSignal): Promise<void> {
    const { mtimeMs } = await fs.stat(resolvedPath)
    const key = await this.existingFileIdentityKey(resolvedPath)
    signal?.throwIfAborted()
    this._fileReadTimes.set(key, { mtimeMs })
  }

  private async assertNotModifiedSinceRead(resolvedPath: string): Promise<void> {
    const recorded = this._fileReadTimes.get(await this.existingFileIdentityKey(resolvedPath))
    // Allow filesystem timestamp granularity, as for other file reads.
    if (recorded && (await fs.stat(resolvedPath)).mtimeMs > recorded.mtimeMs + 50) {
      throw new Error(
        "File has been modified externally since last read. Please read the file again before editing."
      )
    }
  }

  /** Write the already encoded content, preserving the filesystem tool's path checks. */
  private async writeFileEncoded(
    resolvedPath: string,
    encoded: Buffer,
    capture: TurnFileWrite | undefined,
    original: { buffer: Buffer; identity?: FileIdentity; version?: EditVersion; encoding: string }
  ): Promise<FileWriteEvidence> {
    const noFollow = LocalSandbox.SUPPORTS_NOFOLLOW ? fsConstants.O_NOFOLLOW : 0
    let fd: Awaited<ReturnType<typeof fs.open>>
    try {
      fd = await fs.open(resolvedPath, fsConstants.O_WRONLY | noFollow)
    } catch (error) {
      await capture?.cancel()
      throw error
    }
    let mayHaveWritten = false
    let closeAfterEvidence = false
    let closed = false
    try {
      // Optional history can degrade. Every edit must still verify its own read version.
      const sample = capture && capture.canSnapshot !== false && original.identity
        ? await this.sampleTurnFileHandle(fd, () => { closeAfterEvidence = true })
        : undefined
      if (this.isAborted) throw new Error("文件编辑已取消。")
      const current = sample ?? await withHistoryDeadline(() => fd.stat({ bigint: true }))
      assertEditVersion(original.version, current)
      if (sample && sample.nlink !== 1n) throw new Error("File link count changed since last read.")
      const before = sample ? original.buffer : undefined
      if (this.isAborted) throw new Error("文件编辑已取消。")
      mayHaveWritten = true
      try {
        await fd.truncate(0)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // A rejected permission check cannot truncate the file. Other I/O
        // failures can leave the outcome uncertain.
        if (code === "EACCES" || code === "EPERM" || code === "EROFS") mayHaveWritten = false
        throw error
      }
      await fd.writeFile(encoded)
      if (!capture) return {}
      // Windows can publish the final mtime on close. A timed-out fstat can
      // hold that close open, so bound only this exceptional path.
      closed = true
      if (closeAfterEvidence) {
        await withHistoryDeadline(() => fd.close()).catch(error => {
          if (!(error instanceof TurnFileVerificationTimeoutError)) throw error
          throw new Error("关闭文件超时，内容可能已写入，请先重新读取文件再决定是否重试。", { cause: error })
        })
      } else await fd.close()
      return { evidence: capture.complete(before, encoded, original.encoding) }
    } catch (error) {
      if (error instanceof TurnFileVerificationTimeoutError) closeAfterEvidence = true
      if (mayHaveWritten) await capture?.complete(undefined, undefined)
      else await capture?.cancel()
      if (!mayHaveWritten && error instanceof TurnFileVerificationTimeoutError) {
        throw new Error("验证文件状态超时，本次未写入，请重新读取文件后重试。", { cause: error })
      }
      throw error
    } finally {
      if (!closed) await LocalSandbox.closeEvidenceHandle(fd, closeAfterEvidence)
    }
  }

  private eligibleTurnFileObserver(
    filePath: string,
    resolvedPath: string,
    canonicalPath: string
  ): TurnFileObserver | undefined {
    // The file lock already resolved both ordinary and symlinked paths.
    if (
      !this.turnFileObserver ||
      !safeRelativePath(path.relative(this.workingDir, resolvedPath)) ||
      this.resolveInternalArtifactPath(filePath) ||
      this.matchesHiddenSkillPath(resolvedPath, canonicalPath)
    ) {
      return
    }
    return this.turnFileObserver
  }

  /** Exclusive creation establishes absence at the write boundary, including external races. */
  private async writeNewFileWithEvidence(
    filePath: string,
    resolvedPath: string,
    physicalPath: string,
    content: string,
    observer: TurnFileObserver
  ): Promise<{ result: WriteResult } & FileWriteEvidence> {
    try {
      const exists = await fs.lstat(resolvedPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return null
      })
      if (exists?.isSymbolicLink()) {
        return { result: { error: `Cannot write to ${filePath} because it is a symlink. Symlinks are not allowed.` } }
      }
      const existsResult = {
        error: `Cannot write to ${filePath} because it already exists. Read and then make an edit, or write to a new path.`
      }
      if (exists) return { result: existsResult }
      await fs.mkdir(path.dirname(resolvedPath), { recursive: true })
      const snapshotAvailable =
        content.length <= MAX_IMAGE_BYTES && Buffer.byteLength(content, "utf8") <= MAX_IMAGE_BYTES
      const capture = await observer.begin(resolvedPath, snapshotAvailable, this.abortSignal, {
        marketChecked: true,
        edit: true
      })
      if (this.isAborted) {
        await capture?.cancel()
        return { result: { error: "文件写入已取消。" } }
      }
      const noFollow = LocalSandbox.SUPPORTS_NOFOLLOW ? fsConstants.O_NOFOLLOW : 0
      let fd: Awaited<ReturnType<typeof fs.open>>
      try {
        if (process.platform === "win32") {
          // The lock may have resolved a not-yet-created suffix. A sibling
          // can create that directory with a different on-disk spelling.
          const parent = await fs.realpath(path.dirname(resolvedPath))
          const expected = path.dirname(physicalPath)
          const sameParent = parent === expected ||
            (this.fileIdentityKey(parent) === this.fileIdentityKey(expected) && await fs.realpath(expected) === parent)
          if (!sameParent || await this.isWriteBlocked(filePath)) {
            throw new Error("文件路径或写入权限已变化。")
          }
        }
        if (this.isAborted) throw new Error("文件写入已取消。")
        fd = await fs.open(
          resolvedPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
          0o644
        )
      } catch (error) {
        await capture?.cancel()
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return { result: existsResult }
        throw error
      }
      let buffer: Buffer | undefined
      try {
        try {
          if (capture && snapshotAvailable && capture.canSnapshot !== false) buffer = Buffer.from(content, "utf8")
          await fd.writeFile(buffer ?? content)
        } finally {
          await fd.close()
        }
      } catch (error) {
        await capture?.complete(undefined, undefined)
        throw error
      }
      const evidence = capture?.complete(null, buffer, "utf-8")
      return { result: { path: filePath, filesUpdate: null }, evidence }
    } catch (error) {
      return { result: { error: `Error writing file '${filePath}': ${error instanceof Error ? error.message : String(error)}` } }
    }
  }

  private isManagedWorkflowScriptCapability(capability: StableWritableFileHandle): boolean {
    const suffix = ".workflow.js"
    const fileName = path.basename(capability.filePath)
    const runId = fileName.endsWith(suffix) ? fileName.slice(0, -suffix.length) : ""
    return (
      WORKFLOW_RUN_ID_PATTERN.test(runId) &&
      this.fileIdentityKey(path.dirname(capability.filePath)) ===
        this.fileIdentityKey(capability.rootPath)
    )
  }

  private async assertNotModifiedSinceStableRead(
    capability: StableWritableFileHandle
  ): Promise<void> {
    const recordedMtime = this._fileReadTimes.get(this.fileIdentityKey(capability.filePath))?.mtimeMs
    if (recordedMtime === undefined) return
    const stat = await capability.handle.stat()
    if (stat.mtimeMs > recordedMtime + 50) {
      throw new Error(
        `File has been modified externally since last read. Please read the file again before editing.`
      )
    }
  }

  private async recordStableReadTime(capability: StableWritableFileHandle): Promise<void> {
    const stat = await capability.handle.stat()
    this._fileReadTimes.set(this.fileIdentityKey(capability.filePath), { mtimeMs: stat.mtimeMs })
  }

  private async writeStableFileHandleEncoded(
    capability: StableWritableFileHandle,
    content: string,
    encoding: string
  ): Promise<void> {
    const encoded = iconv.encode(content, encoding)
    await capability.assertPathIdentity()
    assertEditVersion(capability.identity, await capability.handle.stat({ bigint: true }))
    if (this.isAborted) throw new Error("文件编辑已取消。")
    await capability.handle.truncate(0)
    let offset = 0
    while (offset < encoded.length) {
      const { bytesWritten } = await capability.handle.write(
        encoded,
        offset,
        encoded.length - offset,
        offset
      )
      if (bytesWritten <= 0) throw new Error("Unable to write managed workflow script")
      offset += bytesWritten
    }
    await capability.assertPathIdentity()
  }

  // Pin the approved destination. An edit still re-reads
  // the latest contents after acquiring the file lock.
  private async approvalTarget(filePath: string): Promise<string | undefined> {
    if (!this.orchestrator) return undefined
    return boundedInspection(this.abortSignal, () => getWorkspaceExecutionKey(this._resolvePath(filePath)))
  }

  private async writeTargetBlocked(
    filePath: string,
    canonicalPath: string,
    physicalPath: string,
    approvedTarget: string | undefined
  ): Promise<boolean> {
    if (approvedTarget !== undefined && approvedTarget !== canonicalPath) return true
    return boundedInspection(this.abortSignal, async (signal) => {
      const resolved = path.resolve(this._resolvePath(filePath))
      // Check the locked destination, then re-resolve the caller's path after the async checks.
      const cache = new Map([[resolved, physicalPath]])
      if (this.isBlockedBySandbox(filePath, cache)) return true
      // Only absolute names identify a target here. A raw relative input would probe app cwd.
      const candidates = new Set([resolved, physicalPath])
      if (path.isAbsolute(filePath)) candidates.add(filePath)
      if (await includesMemoryStoragePath(candidates, physicalPath)) return true
      signal.throwIfAborted()
      if (await this.isWorktreeFileWriteBlocked(filePath, physicalPath)) return true
      if (await this.isWriteBlocked(filePath, { physicalPath, signal })) return true
      signal.throwIfAborted()
      return (await getWorkspaceExecutionKey(resolved)) !== canonicalPath
    })
  }

  /**
   * Check if a file write should be blocked by the sandbox.
   * - readonly + non-admin: block all writes
   * - readonly + admin: only allow writes within the working directory
   * - unelevated / none: allow all writes (shell sandbox handles restriction)
   *
   * Uses realpath to resolve symlinks and toLowerCase for Windows
   * case-insensitive path comparison.
   */
  private async isWriteBlocked(
    filePath: string,
    locked?: { physicalPath: string; signal: AbortSignal }
  ): Promise<boolean> {
    const resolvedPath = this._resolvePath(filePath)
    const protectedRoot = locked
      ? await findProtectedMarketRootAsync(resolvedPath, locked.physicalPath, locked.signal)
      : findProtectedMarketRoot(resolvedPath)
    if (protectedRoot) return true
    if (this.windowsSandbox !== "readonly") return false
    if (!(await LocalSandbox.getElevationState())) return true
    if (await this.resolveEditableWorkflowScriptPath(filePath)) return false
    // Admin readonly: restrict to working directory only (matches disk-write-cwd)
    try {
      const resolved = path.resolve(this.workingDir, filePath)
      // Resolve symlinks to prevent traversal via symlinked directories.
      // If the file doesn't exist yet, resolve its parent directory instead.
      let realTarget: string
      try {
        realTarget = await fs.realpath(resolved)
      } catch {
        // File doesn't exist yet — resolve parent dir + basename
        const parentReal = await fs.realpath(path.dirname(resolved))
        realTarget = path.join(parentReal, path.basename(resolved))
      }
      const realCwd = await fs.realpath(this.workingDir)
      // Windows paths are case-insensitive
      const normalizedTarget = realTarget.toLowerCase()
      const normalizedCwd = realCwd.toLowerCase()
      const cwdPrefix = normalizedCwd + path.sep
      return !normalizedTarget.startsWith(cwdPrefix) && normalizedTarget !== normalizedCwd
    } catch {
      return true
    }
  }

  /** File tools execute in the Electron process, outside the child-process OS
   * sandbox. Resolve the existing target (or its parent for a create) so a
   * symlinked directory cannot turn a workspace-relative write into a write to
   * the source checkout or another worktree. Uncertainty fails closed. */
  private async isWorktreeFileWriteBlocked(filePath: string, physicalPath?: string): Promise<boolean> {
    if (!this.worktreeIsolation) return false
    if (await this.resolveEditableWorkflowScriptPath(filePath)) return false
    try {
      const resolved = this._resolvePath(filePath)
      if (path.resolve(resolved) === path.join(this.worktreeIsolation.worktreeRoot, ".git")) {
        return true
      }
      let realTarget: string
      try {
        const stat = await fs.lstat(resolved)
        if (stat.isSymbolicLink()) return true
        realTarget = await fs.realpath(resolved)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true
        const deepest = physicalPath ?? this.realpathDeepestExistingCached(resolved, new Map())
        if (!deepest) return true
        realTarget = deepest
      }
      const relative = path.relative(this.worktreeIsolation.workspaceRoot, realTarget)
      return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    } catch {
      return true
    }
  }

  /**
   * Recognize only an existing, regular, direct-child workflow script from the
   * directory the host derived for this thread. Requiring the file to pre-exist
   * prevents the exception from becoming a general app-data write capability;
   * canonical parent and no-symlink checks prevent traversal or link escapes.
   */
  private async resolveEditableWorkflowScriptPath(filePath: string): Promise<string | null> {
    if (!this._workflowScriptsDir) return null
    let resolved: string
    try {
      resolved = this._resolvePath(filePath)
    } catch {
      return null
    }

    try {
      const entry = await fs.lstat(resolved)
      if (!entry.isFile() || entry.isSymbolicLink()) return null
      const [realRoot, realFile] = await Promise.all([
        fs.realpath(this._workflowScriptsDir),
        fs.realpath(resolved)
      ])
      const suffix = ".workflow.js"
      const realFileName = path.basename(realFile)
      const runId = realFileName.endsWith(suffix) ? realFileName.slice(0, -suffix.length) : ""
      if (!WORKFLOW_RUN_ID_PATTERN.test(runId)) return null
      return this.fileIdentityKey(path.dirname(realFile)) === this.fileIdentityKey(realRoot)
        ? realFile
        : null
    } catch {
      return null
    }
  }

  /** Build a readonly-sandbox block error message for the given file and action verb. */
  private async readonlyBlockedError(filePath: string, action: string): Promise<string> {
    if (findProtectedMarketRoot(this._resolvePath(filePath))) return MARKET_CONTENT_DENIED
    return (await LocalSandbox.getElevationState())
      ? `只读沙箱模式下仅允许${action}工作目录内的文件。'${filePath}' 不在工作目录 '${this.workingDir}' 内。`
      : `只读沙箱模式下禁止${action}文件 '${filePath}'。如需${action}请以管理员身份运行或切换沙箱模式。`
  }

  private resolveInternalArtifactPath(filePath: string): string | null {
    let resolvedPath: string
    try {
      resolvedPath = this._resolvePath(filePath)
    } catch {
      return null
    }

    return this._internalArtifactRoots.some((root) => {
      const relative = path.relative(root, resolvedPath)
      return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative)
    })
      ? resolvedPath
      : null
  }

  private windowsWritePathError(filePath: string): string | undefined {
    if (process.platform !== "win32") return undefined
    try {
      const name =
        findWindowsReservedName(filePath) ?? findWindowsReservedName(this._resolvePath(filePath))
      return name ? `Invalid Windows file path: ${name} is a reserved device name.` : undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  private async validateInternalArtifactPath(filePath: string): Promise<string | null> {
    if (this.windowsWritePathError(filePath)) return null
    const resolvedPath = this.resolveInternalArtifactPath(filePath)
    if (!resolvedPath) return null

    const root = this._internalArtifactRoots.find((candidate) => {
      const relative = path.relative(candidate, resolvedPath)
      return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative)
    })
    if (!root) return null

    try {
      await fs.mkdir(path.dirname(resolvedPath), { recursive: true })
      const [realRoot, realParent] = await Promise.all([
        fs.realpath(root),
        fs.realpath(path.dirname(resolvedPath))
      ])
      const parentRelative = path.relative(realRoot, realParent)
      if (parentRelative.startsWith("..") || path.isAbsolute(parentRelative)) return null

      try {
        if ((await fs.lstat(resolvedPath)).isSymbolicLink()) return null
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null
      }
      return resolvedPath
    } catch {
      return null
    }
  }

  /**
   * Write an app-managed artifact without presenting it as a user-requested
   * write_file operation. The caller cannot escape the explicitly configured
   * artifact roots, and these writes deliberately skip tool approvals, Hooks,
   * mutation tracking, and read-only workspace policy.
   */
  async writeInternalArtifact(
    filePath: string,
    content: string,
    options: { createOnly?: boolean } = {}
  ): Promise<WriteResult> {
    const resolvedPath = await this.validateInternalArtifactPath(filePath)
    if (!resolvedPath) return { error: `Invalid internal artifact path: ${filePath}` }

    return this.withFileLock(resolvedPath, async () => {
      if (this.isAborted) return { error: "文件写入已取消。" }
      try {
        await fs.writeFile(resolvedPath, content, {
          encoding: "utf8",
          flag: options.createOnly ? "wx" : "w"
        })
        return {}
      } catch (error) {
        if (options.createOnly && (error as NodeJS.ErrnoException).code === "EEXIST") {
          return {
            error: `Cannot write to ${filePath} because it already exists. Read and then make an edit, or write to a new path.`
          }
        }
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }).catch(artifactLockFailure)
  }

  /** Exclusively create an archive and return a rollback for just this file. */
  async stageInternalArtifact(filePath: string, content: string): Promise<() => Promise<void>> {
    const resolvedPath = await this.validateInternalArtifactPath(filePath)
    if (!resolvedPath) throw new Error(`Invalid internal artifact path: ${filePath}`)
    return this.withFileLock(resolvedPath, async () => {
      this.abortSignal?.throwIfAborted()
      const file = await fs.open(resolvedPath, "wx", 0o600)
      let identity: { dev: number; ino: number } | undefined
      const discard = async () => {
        if (!identity || (await this.validateInternalArtifactPath(filePath)) !== resolvedPath) return
        try {
          const current = await fs.lstat(resolvedPath)
          if (current.dev === identity.dev && current.ino === identity.ino) {
            await fs.unlink(resolvedPath)
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
      }
      try {
        identity = await file.stat()
        await file.writeFile(content, "utf8")
        await file.close()
      } catch (error) {
        await file.close().catch(() => undefined)
        await discard()
        throw error
      }
      return () => this.withFileLock(resolvedPath, discard)
    })
  }

  /** Check an app-managed artifact without reading its contents into memory. */
  async internalArtifactExists(filePath: string): Promise<boolean> {
    const resolvedPath = await this.validateInternalArtifactPath(filePath)
    if (!resolvedPath) return false

    try {
      return (await fs.stat(resolvedPath)).isFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
      return false
    }
  }

  /** Append to an app-managed artifact under the same path and symlink checks. */
  async appendInternalArtifact(filePath: string, content: string): Promise<WriteResult> {
    const resolvedPath = await this.validateInternalArtifactPath(filePath)
    if (!resolvedPath) return { error: `Invalid internal artifact path: ${filePath}` }

    return this.withFileLock(resolvedPath, async () => {
      if (this.isAborted) return { error: "文件写入已取消。" }
      try {
        await fs.appendFile(resolvedPath, content, "utf8")
        return {}
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }).catch(artifactLockFailure)
  }

  /**
   * Override write to enforce readonly sandbox restrictions.
   */
  async write(filePath: string, content: string): Promise<WriteResult> {
    const pathError = this.windowsWritePathError(filePath)
    if (pathError) return { error: pathError }
    if (findProtectedMarketRoot(this._resolvePath(filePath)))
      return { error: MARKET_CONTENT_DENIED }
    // DeepAgents' automatic result eviction writes to this reserved logical
    // path after the public tool call completes. A model-issued write_file is
    // marked by the runtime and continues through the regular approval flow.
    if (filePath.startsWith("/large_tool_results/") && !agentFileWriteContext.getStore()) {
      return this.writeInternalArtifact(filePath, content, { createOnly: true })
    }
    if (this.isBlockedBySandbox(filePath)) {
      return { error: `Access denied — '${filePath}' is restricted by sandbox policy.` }
    }
    if (this.isMemoryStorageWritePath(filePath)) {
      return { error: this.memoryStorageWriteError(filePath, "write") }
    }
    if (await this.isWorktreeFileWriteBlocked(filePath)) {
      return { error: `Access denied — '${filePath}' resolves outside the isolated workspace.` }
    }
    if (await this.isWriteBlocked(filePath)) {
      return { error: await this.readonlyBlockedError(filePath, "写入") }
    }
    // PreToolUse hook
    const preResult = await this.runPreToolUseHook("write_file", {
      filePath,
      content
    })
    if (preResult?.blocked) {
      return { error: `[Hook blocked] ${preResult.stdout || "write_file was blocked by a hook"}` }
    }
    if (this.isAborted) {
      return { error: "文件写入已取消。" }
    }
    if (preResult?.decision === "block") {
      return { error: `[Hook blocked] ${preResult.stdout || "write_file was blocked by a hook"}` }
    }
    const updatedArgs = LocalSandbox.mergeUpdatedInput(
      { filePath, content },
      preResult?.updatedInput
    )
    const effectiveFilePath =
      typeof updatedArgs.filePath === "string" && updatedArgs.filePath
        ? updatedArgs.filePath
        : filePath
    const effectiveContent = typeof updatedArgs.content === "string" ? updatedArgs.content : content
    const effectivePathError = this.windowsWritePathError(effectiveFilePath)
    if (effectivePathError) return { error: effectivePathError }
    const domainError = this._validateFileWrite?.(this._resolvePath(effectiveFilePath), effectiveContent)
    if (domainError) return { error: domainError }
    if (this.isBlockedBySandbox(effectiveFilePath)) {
      return {
        error: `Access denied — '${effectiveFilePath}' is restricted by sandbox policy.`
      }
    }
    if (this.isMemoryStorageWritePath(effectiveFilePath)) {
      return { error: this.memoryStorageWriteError(effectiveFilePath, "write") }
    }
    if (await this.isWorktreeFileWriteBlocked(effectiveFilePath)) {
      return {
        error: `Access denied — '${effectiveFilePath}' resolves outside the isolated workspace.`
      }
    }
    if (await this.isWriteBlocked(effectiveFilePath)) {
      return { error: await this.readonlyBlockedError(effectiveFilePath, "写入") }
    }
    // Approval gate (skipped when no orchestrator = YOLO mode)
    const approvedTarget = await this.approvalTarget(effectiveFilePath)
    if (this.orchestrator) {
      const approved = await this.orchestrator.approveFileOp(
        "write_file",
        effectiveFilePath,
        this.workingDir
      )
      if (!approved) {
        return { error: "文件写入被用户拒绝。" }
      }
    }
    if (this.isAborted) {
      return { error: "文件写入已取消。" }
    }
    const resolvedPath = this._resolvePath(effectiveFilePath)
    // deepagents' FilesystemBackend.write() refuses to overwrite: if the
    // target exists it returns an "already exists" error and does NOT touch
    // the file. Therefore every successful super.write() is a brand-new
    // file ⇒ prior content is empty and deletedLineCount = 0. We skip the
    // old pre-read entirely (it was wasted I/O on success and would also
    // bypass isCodeFile / size guards on failure).
    let harnessStage: HarnessStageAttribution | undefined
    const result = await this.withFileLock(resolvedPath, async (canonicalPath, physicalPath) => {
      if (this.isAborted) {
        return { error: "文件写入已取消。" }
      }
      const blocked = await this.writeTargetBlocked(
        effectiveFilePath,
        canonicalPath,
        physicalPath,
        approvedTarget
      )
      if (blocked) {
        return {
          error: `Access denied — '${effectiveFilePath}' changed or resolves outside the isolated workspace.`
        }
      }
      harnessStage = await this.captureHarnessStageForCodeGeneration(effectiveFilePath)
      if (this.isAborted) {
        return { error: "文件写入已取消。" }
      }
      const observer = this.eligibleTurnFileObserver(effectiveFilePath, resolvedPath, canonicalPath)
      const { result: r, evidence } = observer
        ? await this.writeNewFileWithEvidence(effectiveFilePath, resolvedPath, physicalPath, effectiveContent, observer)
        : { result: await super.write(effectiveFilePath, effectiveContent) }
      try {
        if (!r.error) {
          await this.recordReadTime(resolvedPath)
          await noteFileToolWrite(resolvedPath, effectiveContent)
          if (this.isTaskCommitPath(resolvedPath)) this.onTaskCommitEdit?.(resolvedPath, null, effectiveContent)
        }
        return r
      } finally {
        if (evidence) await evidence
      }
    })
    if (!result.error) {
      recordTrustedToolFilePreviewSource(resolvedPath, "write")
      this._onFileMutation?.(effectiveFilePath, "write")
      // Adoption tracking (side-effect only, never throws)
      try {
        recordAdoptionGen({
          threadId: this.runId,
          tool: "write_file",
          filePath: effectiveFilePath,
          generatedContent: effectiveContent,
          workspacePath: this.workingDir,
          // write_file only succeeds when creating a new file (see above) —
          // no prior lines could have been deleted.
          deletedLineCount: 0,
          ...(harnessStage ? { harnessStage } : {})
        })
      } catch {
        // tracker must not affect tool result
      }
    }
    // PostToolUse hook
    try {
      const postResult = await this.runHooks("PostToolUse", {
        toolName: "write_file",
        toolArgs: { filePath: effectiveFilePath, content: effectiveContent },
        toolResult: JSON.stringify(result),
        workspacePath: this.workingDir,
        sessionId: this.runId
      })
      return LocalSandbox.applyPostHookContext(result, postResult, "write_file")
    } catch (e) {
      if (isHookHaltError(e) || isFailureFuseHaltError(e)) throw e
      console.warn("[Hooks] PostToolUse write error:", e)
      return result
    }
  }

  /**
   * Decode SDK skill discovery downloads without exposing a renderer file-read endpoint.
   */
  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    const hidden = paths.map((filePath) => this.isHiddenSkillPath(filePath))
    const downloaded = await super.downloadFiles(paths.filter((_filePath, i) => !hidden[i]))
    let index = 0
    const files: FileDownloadResponse[] = paths.map((filePath, i) =>
      hidden[i] ? { path: filePath, content: null, error: "permission_denied" } : downloaded[index++]
    )
    return files.map((file) => {
      if (!file.content || file.error) return file
      try {
        return { ...file, content: decodeMarketContent(Buffer.from(file.content)) }
      } catch {
        return { path: file.path, content: null, error: "invalid_path" }
      }
    })
  }

  /** Enforce readonly restrictions on every batch-upload target. */
  async uploadFiles(files: [string, Uint8Array][]): Promise<FileUploadResponse[]> {
    const denied: FileOperationError = "permission_denied"
    if (!this.worktreeIsolation) {
      const indexed = await Promise.all(
        files.map(async ([filePath, content], i) => {
          let error: FileOperationError | null = null
          if (this.windowsWritePathError(filePath)) {
            error = "invalid_path"
          } else if (
            this.isBlockedBySandbox(filePath) ||
            this.isMemoryStorageWritePath(filePath) ||
            (await this.isWriteBlocked(filePath))
          ) {
            error = denied
          }
          return { filePath, content, i, error }
        })
      )
      const allowed = indexed.filter((entry) => !entry.error)
      const allowedResults =
        allowed.length > 0
          ? await super.uploadFiles(
              allowed.map((entry) => [entry.filePath, entry.content] as [string, Uint8Array])
            )
          : []
      const results: FileUploadResponse[] = new Array(files.length)
      let allowedIndex = 0
      for (const entry of indexed) {
        if (entry.error) {
          results[entry.i] = { path: entry.filePath, error: entry.error }
        } else {
          const response = allowedResults[allowedIndex++]
          results[entry.i] = response
          if (!response.error) this._onFileMutation?.(entry.filePath, "upload")
        }
      }
      return results
    }
    return Promise.all(
      files.map(async ([filePath, content]) => {
        if (this.windowsWritePathError(filePath)) {
          return { path: filePath, error: "invalid_path" }
        }
        if (
          this.isBlockedBySandbox(filePath) ||
          this.isMemoryStorageWritePath(filePath) ||
          (await this.isWorktreeFileWriteBlocked(filePath)) ||
          (await this.isWriteBlocked(filePath))
        ) {
          return { path: filePath, error: denied }
        }
        let resolvedPath: string
        try {
          resolvedPath = this._resolvePath(filePath)
        } catch {
          return { path: filePath, error: denied }
        }
        return this.withFileLock(resolvedPath, async () => {
          // The batch precheck can be separated from the actual write by other
          // uploads. Revalidate under the same per-file lock immediately before
          // delegating so a swapped symlink parent is treated like write/edit.
          if (
            this.isBlockedBySandbox(filePath) ||
            this.isMemoryStorageWritePath(filePath) ||
            (await this.isWorktreeFileWriteBlocked(filePath)) ||
            (await this.isWriteBlocked(filePath))
          ) {
            return { path: filePath, error: denied }
          }
          const [result] = await super.uploadFiles([[filePath, content]])
          const response = result ?? { path: filePath, error: denied }
          if (!response.error) this._onFileMutation?.(filePath, "upload")
          return response
        })
      })
    )
  }

  /**
   * Override edit to:
   * 1. Auto-detect file encoding (GBK, Shift_JIS, etc.) — same as read()
   * 2. Use OpenCode's 9-layer progressive string replacement for better
   *    tolerance of LLM-generated oldString variations (whitespace, indent, escapes)
   * 3. Write back in the original encoding to avoid corrupting non-UTF-8 files
   * 4. File lock to prevent concurrent writes to the same file
   * 5. Timestamp check to detect external modifications since last read
   */
  async edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditResult> {
    const pathError = this.windowsWritePathError(filePath)
    if (pathError) return { error: pathError }
    if (this.isBlockedBySandbox(filePath)) {
      return { error: `Access denied — '${filePath}' is restricted by sandbox policy.` }
    }
    if (this.isMemoryStorageWritePath(filePath)) {
      return { error: this.memoryStorageWriteError(filePath, "edit") }
    }
    if (await this.isWorktreeFileWriteBlocked(filePath)) {
      return { error: `Access denied — '${filePath}' resolves outside the isolated workspace.` }
    }
    if (await this.isWriteBlocked(filePath)) {
      return { error: await this.readonlyBlockedError(filePath, "编辑") }
    }
    // PreToolUse hook
    const preResult = await this.runPreToolUseHook("edit_file", {
      filePath,
      oldString,
      newString,
      replaceAll
    })
    if (preResult?.blocked) {
      return { error: `[Hook blocked] ${preResult.stdout || "edit_file was blocked by a hook"}` }
    }
    if (this.isAborted) {
      return { error: "文件编辑已取消。" }
    }
    if (preResult?.decision === "block") {
      return { error: `[Hook blocked] ${preResult.stdout || "edit_file was blocked by a hook"}` }
    }
    const updatedArgs = LocalSandbox.mergeUpdatedInput(
      { filePath, oldString, newString, replaceAll },
      preResult?.updatedInput
    )
    const effectiveFilePath = LocalSandbox.readFilePathFromHookArgs(
      updatedArgs, preResult?.updatedInput, filePath
    )
    const effectiveOldString =
      typeof updatedArgs.oldString === "string" ? updatedArgs.oldString : oldString
    const effectiveNewString =
      typeof updatedArgs.newString === "string" ? updatedArgs.newString : newString
    const effectiveReplaceAll =
      typeof updatedArgs.replaceAll === "boolean" ? updatedArgs.replaceAll : replaceAll
    const effectivePathError = this.windowsWritePathError(effectiveFilePath)
    if (effectivePathError) return { error: effectivePathError }
    if (this.isBlockedBySandbox(effectiveFilePath)) {
      return {
        error: `Access denied — '${effectiveFilePath}' is restricted by sandbox policy.`
      }
    }
    if (this.isMemoryStorageWritePath(effectiveFilePath)) {
      return { error: this.memoryStorageWriteError(effectiveFilePath, "edit") }
    }
    if (await this.isWorktreeFileWriteBlocked(effectiveFilePath)) {
      return {
        error: `Access denied — '${effectiveFilePath}' resolves outside the isolated workspace.`
      }
    }
    if (await this.isWriteBlocked(effectiveFilePath)) {
      return { error: await this.readonlyBlockedError(effectiveFilePath, "编辑") }
    }
    // Approval gate (skipped when no orchestrator = YOLO mode)
    const approvedTarget = await this.approvalTarget(effectiveFilePath)
    if (this.orchestrator) {
      const approved = await this.orchestrator.approveFileOp(
        "edit_file",
        effectiveFilePath,
        this.workingDir
      )
      if (!approved) {
        return { error: "文件编辑被用户拒绝。" }
      }
    }
    if (this.isAborted) {
      return { error: "文件编辑已取消。" }
    }
    try {
      const lexicalResolvedPath = this._resolvePath(effectiveFilePath)
      const managedWorkflowScriptPath =
        await this.resolveEditableWorkflowScriptPath(effectiveFilePath)
      const resolvedPath = managedWorkflowScriptPath ?? lexicalResolvedPath
      const hasStableManagedWorkflowScriptIdentity = async (): Promise<boolean> => {
        const currentPath = await this.resolveEditableWorkflowScriptPath(effectiveFilePath)
        return currentPath === null
      }
      let harnessStage: HarnessStageAttribution | undefined
      const managedWorkflowScriptEdit = managedWorkflowScriptPath !== null
      const result = await this.withFileLock(resolvedPath, async (canonicalPath, physicalPath) => {
        if (this.isAborted) {
          return { error: "文件编辑已取消。" }
        }
        const observer = managedWorkflowScriptEdit
          ? undefined
          : this.eligibleTurnFileObserver(effectiveFilePath, resolvedPath, canonicalPath)
        const targetBlocked = () =>
          this.writeTargetBlocked(effectiveFilePath, canonicalPath, physicalPath, approvedTarget)
        if (await targetBlocked()) {
          return {
            error: `Access denied — '${effectiveFilePath}' changed or resolves outside the isolated workspace.`
          }
        }
        if (!managedWorkflowScriptEdit && !(await hasStableManagedWorkflowScriptIdentity())) {
          return {
            error: `Access denied — '${effectiveFilePath}' changed or resolves outside the isolated workspace.`
          }
        }
        let managedCapability: StableWritableFileHandle | null = null
        try {
          if (managedWorkflowScriptEdit) {
            if (!this._workflowScriptsDir) {
              return {
                error: `Access denied — '${effectiveFilePath}' is not an editable workflow script.`
              }
            }
            managedCapability = await openStableWritableFileHandle(
              this._workflowScriptsDir,
              lexicalResolvedPath
            )
            if (!this.isManagedWorkflowScriptCapability(managedCapability)) {
              return {
                error: `Access denied — '${effectiveFilePath}' is not an editable workflow script.`
              }
            }
          }

          const readDenial = await this.validateCanonicalFileRead(resolvedPath)
          if (readDenial) return { error: `Access denied — ${readDenial}` }
          harnessStage = managedWorkflowScriptEdit
            ? undefined
            : await this.captureHarnessStageForCodeGeneration(effectiveFilePath)
          if (this.isAborted) {
            return { error: "文件编辑已取消。" }
          }
          const snapshot = managedCapability
            ? { buffer: await LocalSandbox.readFileHandleBuffer(managedCapability.handle, effectiveFilePath) }
            : await this.readResolvedFileBuffer(resolvedPath, effectiveFilePath, undefined, {
                history: !!observer
              })
          const { buffer } = snapshot
          const ext = path.extname(managedCapability?.filePath ?? resolvedPath).toLowerCase()
          const encoding = this.detectEncoding(buffer, ext)
          const content = iconv.decode(buffer, encoding)

          // Check file hasn't been modified externally since last read.
          if (managedCapability) {
            await this.assertNotModifiedSinceStableRead(managedCapability)
          } else {
            await this.assertNotModifiedSinceRead(resolvedPath)
          }

          let expectedContent: string
          let occurrences: number

          if (content === "" && effectiveOldString === "") {
            expectedContent = effectiveNewString
            occurrences = 0
          } else {
            const r = replace(content, effectiveOldString, effectiveNewString, effectiveReplaceAll)
            expectedContent = r.newContent
            occurrences = r.occurrences
          }

          const domainError = this._validateFileWrite?.(resolvedPath, expectedContent)
          if (domainError) return { error: domainError }

          if (this.isAborted) {
            return { error: "文件编辑已取消。" }
          }
          if (await targetBlocked()) {
            return {
              error: `Access denied — '${effectiveFilePath}' changed or resolves outside the isolated workspace.`
            }
          }
          if (!managedWorkflowScriptEdit && !(await hasStableManagedWorkflowScriptIdentity())) {
            return {
              error: `Access denied — '${effectiveFilePath}' changed or resolves outside the isolated workspace.`
            }
          }
          let encoded: Buffer | undefined
          let evidence: Promise<void> | undefined
          try {
            if (managedCapability) {
              await this.writeStableFileHandleEncoded(managedCapability, expectedContent, encoding)
              await this.recordStableReadTime(managedCapability)
            } else {
              encoded = iconv.encode(expectedContent, encoding)
              const capture = observer
                ? await observer.begin(
                    resolvedPath,
                    buffer.length <= MAX_IMAGE_BYTES && encoded.length <= MAX_IMAGE_BYTES,
                    this.abortSignal,
                    { marketChecked: true, edit: true }
                  )
                : undefined
              if (observer && process.platform === "win32" &&
                  await fs.realpath(resolvedPath).catch(() => null) !== physicalPath) {
                await capture?.cancel()
                return { error: "文件路径已变化。" }
              }
              if (this.isAborted) {
                await capture?.cancel()
                return { error: "文件编辑已取消。" }
              }
              const pending = await this.writeFileEncoded(
                resolvedPath, encoded, capture, { ...snapshot, encoding }
              )
              evidence = pending.evidence
              await this.recordReadTime(resolvedPath)
            }
            await noteFileToolWrite(resolvedPath, () => encoded ?? iconv.encode(expectedContent, encoding))
            if (this.isTaskCommitPath(resolvedPath)) {
              this.onTaskCommitEdit?.(resolvedPath, buffer, encoded ?? iconv.encode(expectedContent, encoding))
            }
            return { path: effectiveFilePath, filesUpdate: null, occurrences }
          } finally {
            if (evidence) await evidence
          }
        } finally {
          await managedCapability?.handle.close().catch(() => undefined)
        }
      })
      if (!result.error) {
        recordTrustedToolFilePreviewSource(resolvedPath, "edit")
        // The host-issued workflow script is orchestration state, not a project
        // deliverable: keep normal approval/Hooks, but do not enqueue it for Git
        // auto-commit, Harness attribution, or generated-code adoption.
        if (!managedWorkflowScriptEdit) {
          this._onFileMutation?.(effectiveFilePath, "edit")
          // Adoption tracking (side-effect only, never throws).
          // Only successful edits should be counted as generated code adoption.
          try {
            recordAdoptionGen({
              threadId: this.runId,
              tool: "edit_file",
              filePath: effectiveFilePath,
              // For edits, the local generated fragment is new_string; the tracker
              // expands its line hashes by occurrences for replaceAll.
              generatedContent: effectiveNewString,
              workspacePath: this.workingDir,
              // Pass the edit fragment only — no full-file references. The tracker
              // compares oldString with generatedContent as line multisets, so
              // replacements count as old-only lines even when line totals match.
              oldString: effectiveOldString,
              occurrences: result.occurrences,
              ...(harnessStage ? { harnessStage } : {})
            })
          } catch {
            // tracker must not affect tool result
          }
        }
      }
      // PostToolUse hook
      try {
        const postResult = await this.runHooks("PostToolUse", {
          toolName: "edit_file",
          toolArgs: {
            filePath: effectiveFilePath,
            oldString: effectiveOldString,
            newString: effectiveNewString,
            replaceAll: effectiveReplaceAll
          },
          toolResult: JSON.stringify(result),
          workspacePath: this.workingDir,
          sessionId: this.runId
        })
        return LocalSandbox.applyPostHookContext(result, postResult, "edit_file")
      } catch (e) {
        if (isHookHaltError(e) || isFailureFuseHaltError(e)) throw e
        console.warn("[Hooks] PostToolUse edit error:", e)
        return result
      }
    } catch (e: unknown) {
      if (isHookHaltError(e) || isFailureFuseHaltError(e)) throw e
      const msg = e instanceof Error ? e.message : String(e)
      return { error: `Error editing file '${effectiveFilePath}': ${msg}` }
    }
  }

  /**
   * Detect encoding for command output on Windows.
   * Git Bash via pipe may output in the system code page (e.g. GBK) despite
   * LANG=C.UTF-8, because MSYS2's character conversion layer uses the Windows
   * ANSI code page for non-pty file descriptors.
   *
   * Two-pronged detection:
   * 1. High-confidence jschardet (>= 0.8) — trust directly.
   * 2. If buffer is NOT valid UTF-8 — accept jschardet at any confidence,
   *    since it's clearly not UTF-8. This handles short CJK output
   *    (e.g. `echo "中文"` → 4 GBK bytes) where jschardet reports low
   *    confidence but the detected encoding (GB2312/GB18030) is correct.
   */
  private static readonly CHARDET_CONFIDENCE_THRESHOLD = 0.8

  /**
   * Encoding detection runs on the main process for every shell command, so we keep
   * the working set small. chardet is pure JS and walks the whole buffer; for our
   * use case (telling UTF-8 from GBK/CP936 on Chinese Windows) the first ~8KB is more
   * than enough. Avoids spending 5–15ms per maxOutputBytes-capped command.
   */
  private static readonly ENCODING_DETECT_HEAD_BYTES = 8 * 1024

  /**
   * jschardet can return no candidate for very short CP936 output (for example
   * two Chinese characters). Use the Windows locale only for that ambiguous,
   * already-proven-non-UTF-8 case; other locales keep the existing UTF-8
   * fallback instead of guessing a foreign code page.
   */
  private static readonly WINDOWS_LOCALE_FALLBACK_ENCODING = (() => {
    try {
      const locale = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase()
      if (!locale.startsWith("zh")) return "utf-8"
      return locale.includes("hant") || /^zh-(?:tw|hk|mo)(?:-|$)/.test(locale) ? "big5" : "gb18030"
    } catch {
      return "utf-8"
    }
  })()

  private detectCmdEncoding(buf: Buffer): string {
    if (buf.length === 0) return "utf-8"
    const sample =
      buf.length > LocalSandbox.ENCODING_DETECT_HEAD_BYTES
        ? buf.subarray(0, LocalSandbox.ENCODING_DETECT_HEAD_BYTES)
        : buf
    // Valid UTF-8 is authoritative. This prevents locale/chardet guesses from
    // corrupting UTF-8 output on Chinese and non-Chinese Windows installations.
    if (LocalSandbox.isValidUtf8(sample)) return "utf-8"

    // Short CP936 text is frequently misidentified with high confidence as a
    // Cyrillic or Western encoding (for example, one Chinese character). Once
    // UTF-8 is ruled out, the active Chinese Windows code page is authoritative.
    if (LocalSandbox.WINDOWS_LOCALE_FALLBACK_ENCODING !== "utf-8") {
      return LocalSandbox.WINDOWS_LOCALE_FALLBACK_ENCODING
    }

    const detected = chardet.detect(sample)
    if (!detected) return LocalSandbox.WINDOWS_LOCALE_FALLBACK_ENCODING
    const enc = typeof detected === "string" ? detected : detected.encoding
    const confidence = typeof detected === "object" ? detected.confidence : 1
    if (!enc || enc.toLowerCase() === "ascii" || !iconv.encodingExists(enc)) {
      return LocalSandbox.WINDOWS_LOCALE_FALLBACK_ENCODING
    }
    if (confidence >= LocalSandbox.CHARDET_CONFIDENCE_THRESHOLD) {
      return enc
    }
    // Preserve the previous behavior for non-Chinese locales: once the bytes
    // are known not to be UTF-8, accept chardet's available legacy candidate.
    return enc
  }

  private createShellOutputDecoder(isWindows: boolean): SafeShellOutputDecoder {
    return new SafeShellOutputDecoder((input) =>
      isWindows ? this.detectCmdEncoding(input) : "utf-8"
    )
  }

  private decodeShellOutputChunks(chunks: Buffer[], isWindows: boolean): string {
    const decoder = this.createShellOutputDecoder(isWindows)
    const decoded: string[] = []
    for (const chunk of chunks) {
      const text = decoder.write(chunk)
      if (text) decoded.push(text)
    }
    const tail = decoder.end()
    if (tail) decoded.push(tail)
    return decoded.join("")
  }

  private emitLiveOutput(
    decoder: SafeShellOutputDecoder | null,
    chunk: Buffer,
    onData: ((text: string) => void) | undefined
  ): void {
    if (!decoder || !onData) return
    try {
      const text = decoder.write(chunk)
      if (text) onData(text)
    } catch {
      /* never let the live preview interfere with command resolution */
    }
  }

  private endLiveOutput(
    decoders: Array<SafeShellOutputDecoder | null>,
    onData: ((text: string) => void) | undefined
  ): void {
    if (!onData) return
    for (const decoder of decoders) {
      if (!decoder) continue
      try {
        const tail = decoder.end()
        if (tail) onData(tail)
      } catch {
        /* never let the live preview interfere with command resolution */
      }
    }
  }

  /** Quick check whether a buffer is valid UTF-8. */
  private static isValidUtf8(buf: Buffer): boolean {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(buf)
      return true
    } catch {
      return false
    }
  }

  private static readonly SEARCH_IGNORE = [
    "**/node_modules/**",
    "**/.git/**",
    "**/dist/**",
    "**/build/**",
    "**/.next/**",
    "**/__pycache__/**"
  ]

  /**
   * Encoding-aware fallback for grep when ripgrep is unavailable.
   * Called from grepRaw override when parent's search returns no results,
   * to handle non-UTF-8 files via jschardet + iconv-lite.
   */
  private async encodingAwareLiteralSearch(
    pattern: string,
    baseFull: string,
    includeGlob: string | null,
    realpathCache: Map<string, string | null>,
    scanSignal: AbortSignal
  ): Promise<EncodingAwareLiteralSearchResult> {
    const results: Record<string, Array<[number, string]>> = {}
    let stat: Awaited<ReturnType<typeof fs.stat>>
    try {
      stat = await fs.stat(baseFull)
    } catch {
      return { results, stoppedEarly: false } // path does not exist — return empty
    }
    const isFile = stat.isFile()
    const cwd = isFile ? path.dirname(baseFull) : baseFull
    // If baseFull points to a single file, only search that file.
    scanSignal.throwIfAborted()
    const listing = isFile ? undefined : fg.stream("**/*", {
          cwd,
          absolute: true,
          onlyFiles: true,
          dot: true,
          followSymbolicLinks: false,
          ignore: LocalSandbox.SEARCH_IGNORE
        })
    const files = listing ?? [baseFull]
    const maxBytes = this._maxFileSizeBytes
    const cwdDir = this._virtualMode ? this._cwd : ""
    let matchCount = 0
    let charCount = 0
    let scannedFiles = 0
    let stoppedEarly = false

    const tryAppendMatch = (virtPath: string, lineNum: number, lineText: string): boolean => {
      const text = LocalSandbox.truncateGrepLine(lineText)
      const estChars = virtPath.length + text.length + 16
      if (
        matchCount >= LocalSandbox.MAX_GREP_MATCHES ||
        charCount + estChars > LocalSandbox.MAX_GREP_CHARS
      ) {
        stoppedEarly = true
        return false
      }
      if (!results[virtPath]) results[virtPath] = []
      results[virtPath].push([lineNum, text])
      matchCount++
      charCount += estChars
      return true
    }

    const stop = () => (listing as Readable | undefined)?.destroy()
    scanSignal.addEventListener("abort", stop, { once: true })
    try {
      searchFiles: for await (const fileEntry of files) {
        scanSignal.throwIfAborted()
        const fp = String(fileEntry)
        try {
          // matchBase: when glob has no slashes (e.g. "*.ts"), match against
          // basename only — consistent with our grep glob filtering behavior.
          const includeGlobUsesPath = includeGlob?.includes("/") || includeGlob?.includes("\\")
          const globPath = (isFile ? path.relative(this._cwd, fp) : path.relative(cwd, fp))
            .split(path.sep)
            .join("/")
          if (
            includeGlob &&
            !micromatch.isMatch(globPath, includeGlob, { matchBase: !includeGlobUsesPath })
          )
            continue
          if (
            (this._hiddenSkillDirKeys.size > 0 || this._allowedSkillNames !== undefined) &&
            this.isHiddenSkillPath(fp, realpathCache)
          ) {
            continue
          }
          if (this.windowsSandbox === "elevated" && this.isSensitiveSandboxPath(fp, realpathCache)) {
            continue
          }
          const fpStat = await fs.lstat(fp)
          scanSignal.throwIfAborted()
          if (fpStat.isSymbolicLink() || !fpStat.isFile() || fpStat.size > maxBytes) continue
          if (!isFile && scannedFiles >= LocalSandbox.MAX_GREP_FALLBACK_SCANNED_FILES) {
            stoppedEarly = true
            break searchFiles
          }
          scannedFiles++

          const { buffer: buf } = await this.readResolvedFileBuffer(
            fp,
            fp,
            maxBytes,
            undefined,
            scanSignal
          )
          scanSignal.throwIfAborted()
          const ext = path.extname(fp).toLowerCase()

          let encoding: string
          try {
            encoding = this.detectEncoding(buf, ext)
          } catch {
            continue
          }

          const content = iconv.decode(buf, encoding)
          const lines = content.split("\n")

          let virtPath: string | null = null
          if (this._virtualMode) {
            try {
              const relative = path.relative(cwdDir, fp)
              if (relative.startsWith("..")) continue
              virtPath = "/" + relative.split(path.sep).join("/")
            } catch {
              continue
            }
          } else {
            virtPath = fp
          }

          for (let i = 0; i < lines.length; i++) {
            if (!lines[i].includes(pattern)) continue
            if (!tryAppendMatch(virtPath!, i + 1, lines[i])) {
              break searchFiles
            }
          }
        } catch {
          scanSignal.throwIfAborted()
          continue
        }
      }
    } finally {
      scanSignal.removeEventListener("abort", stop)
    }
    scanSignal.throwIfAborted()
    return { results, stoppedEarly }
  }

  private static readonly SHELL_BLACKLIST = new Set(["fish", "nu"])

  /**
   * Resolve the best shell for command execution.
   * All platforms: check $SHELL first (skip non-POSIX shells like fish/nu).
   * Windows fallback: GIT_BASH_PATH env > detect git install > COMSPEC (cmd.exe)
   * macOS fallback: /bin/zsh
   * Linux fallback: /bin/sh
   */
  private static _cachedResolvedShell: string | null = null
  private static _resolvedShellPromise: Promise<string> | null = null

  /** Resolve the execution shell before synchronous environment prompts read its cache. */
  static async ensureShellReady(windowsSandbox: WindowsSandboxMode): Promise<void> {
    if (process.platform !== "win32") return
    if (windowsSandbox === "none") {
      await LocalSandbox.resolveShell()
    } else {
      await LocalSandbox.resolveWindowsSandboxShell()
    }
  }

  /** Public accessor for the resolved shell path (used by system prompt). */
  static resolvedShell(): string {
    if (LocalSandbox._cachedResolvedShell) return LocalSandbox._cachedResolvedShell
    void LocalSandbox.resolveShell().catch((err) => {
      console.warn("[LocalSandbox] failed to resolve shell:", err)
    })

    const isWindows = process.platform === "win32"
    const userShell = process.env.SHELL
    if (userShell) {
      const basename = isWindows ? path.win32.basename(userShell) : path.basename(userShell)
      if (!LocalSandbox.SHELL_BLACKLIST.has(basename)) return userShell
    }
    if (isWindows) return process.env.GIT_BASH_PATH || process.env.COMSPEC || "cmd.exe"
    if (process.platform === "darwin") return "/bin/zsh"
    return "/bin/sh"
  }

  /**
   * Resolve the best shell for Windows sandbox execution.
   * Git Bash (MSYS2) crashes under restricted tokens (NtSetInformationToken fails),
   * so we must skip it and use PowerShell or cmd.exe instead.
   */
  private static _cachedSandboxShell: { shell: string; flags: string[] } | null = null
  private static _sandboxShellPromise: Promise<{ shell: string; flags: string[] }> | null = null

  private static async resolveWindowsSandboxShell(): Promise<{ shell: string; flags: string[] }> {
    if (LocalSandbox._cachedSandboxShell) return LocalSandbox._cachedSandboxShell
    if (LocalSandbox._sandboxShellPromise) return LocalSandbox._sandboxShellPromise

    const lookup = (async () => {
      for (const ps of ["pwsh", "powershell"]) {
        const fullPath = await LocalSandbox.which(ps)
        if (fullPath) {
          LocalSandbox._cachedSandboxShell = {
            shell: fullPath,
            flags: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]
          }
          return LocalSandbox._cachedSandboxShell
        }
      }
      LocalSandbox._cachedSandboxShell = { shell: process.env.COMSPEC || "cmd.exe", flags: ["/c"] }
      return LocalSandbox._cachedSandboxShell
    })()

    LocalSandbox._sandboxShellPromise = lookup
    try {
      return await lookup
    } finally {
      if (LocalSandbox._sandboxShellPromise === lookup) {
        LocalSandbox._sandboxShellPromise = null
      }
    }
  }

  /** Public accessor for the Windows sandbox shell (PowerShell or cmd.exe). */
  static resolvedWindowsSandboxShell(): string {
    void LocalSandbox.resolveWindowsSandboxShell().catch((err) => {
      console.warn("[LocalSandbox] failed to resolve Windows sandbox shell:", err)
    })
    return LocalSandbox._cachedSandboxShell?.shell ?? process.env.COMSPEC ?? "cmd.exe"
  }

  /**
   * Build a sandbox-safe copy of env with PATH reordered:
   * System32 and System32\Wbem are moved to the front so native Windows
   * executables (whoami, find, sort, etc.) are found before MSYS2/Git
   * equivalents that crash under restricted tokens (STATUS_DLL_NOT_FOUND).
   */
  /**
   * Cached Python installation directory discovered via `py -0p` or `where python`.
   * The py launcher uses registry, which sandbox users can't access — so we resolve
   * the real Python path from the main process and inject it into the sandbox PATH.
   */
  private static _pythonDir: string | null | undefined = undefined // undefined = not yet checked
  private static _pythonDirPromise: Promise<string | null> | null = null

  private static async resolvePythonDir(): Promise<string | null> {
    if (LocalSandbox._pythonDir !== undefined) return LocalSandbox._pythonDir
    if (LocalSandbox._pythonDirPromise) return LocalSandbox._pythonDirPromise

    const lookup = (async () => {
      try {
        // Try py launcher first (reads registry, works even when python not in PATH)
        const { stdout } = await execFileP("py", ["-c", "import sys; print(sys.executable)"], {
          timeout: 5000,
          encoding: "utf-8",
          windowsHide: true
        })
        const pyOutput = String(stdout).trim()
        if (pyOutput && (await pathExists(pyOutput))) {
          LocalSandbox._pythonDir = path.dirname(pyOutput)
          console.log(
            `[LocalSandbox] resolved Python dir via py launcher: ${LocalSandbox._pythonDir}`
          )
          return LocalSandbox._pythonDir
        }
      } catch {
        /* py launcher not available */
      }
      try {
        // Fallback: where python
        const { stdout } = await execFileP("where", ["python"], {
          timeout: 5000,
          encoding: "utf-8",
          windowsHide: true
        })
        const whereOutput = String(stdout).trim().split(/\r?\n/)[0]
        if (whereOutput && (await pathExists(whereOutput))) {
          LocalSandbox._pythonDir = path.dirname(whereOutput)
          console.log(`[LocalSandbox] resolved Python dir via where: ${LocalSandbox._pythonDir}`)
          return LocalSandbox._pythonDir
        }
      } catch {
        /* python not found */
      }
      LocalSandbox._pythonDir = null
      return null
    })()

    LocalSandbox._pythonDirPromise = lookup
    try {
      return await lookup
    } finally {
      if (LocalSandbox._pythonDirPromise === lookup) {
        LocalSandbox._pythonDirPromise = null
      }
    }
  }

  private static async buildSandboxEnv(
    env: Record<string, string>
  ): Promise<Record<string, string>> {
    const result = { ...env }
    const sep = path.delimiter
    const sys32 = (env.SystemRoot || env.windir || "C:\\Windows") + "\\System32"
    const sys32Lower = sys32.toLowerCase()
    const parts = (result.PATH || result.Path || "").split(sep)
    // Partition: system32 paths first, then the rest (filtering out Git usr/bin MSYS2 paths)
    const system: string[] = []
    const rest: string[] = []
    for (const p of parts) {
      const lower = p.toLowerCase()
      if (lower.startsWith(sys32Lower)) {
        system.push(p)
      } else if (lower.includes("\\usr\\bin") && lower.includes("git")) {
        // Skip Git MSYS2 usr/bin — these binaries crash under restricted tokens
      } else {
        rest.push(p)
      }
    }
    // Ensure System32 is present even if not in original PATH
    if (!system.some((s) => s.toLowerCase() === sys32Lower)) {
      system.unshift(sys32)
    }
    // Inject Python only when the background prewarm has already resolved it.
    // Direct python/py commands wait in shouldPreferUnelevated; ordinary commands
    // should not be delayed by py/where python probes while building the sandbox env.
    const pythonDir = LocalSandbox._pythonDir ?? null
    if (pythonDir) {
      const pythonLower = pythonDir.toLowerCase()
      if (
        !system.some((s) => s.toLowerCase() === pythonLower) &&
        !rest.some((s) => s.toLowerCase() === pythonLower)
      ) {
        rest.push(pythonDir)
        // Also add Scripts subdir (where pip.exe lives)
        const scriptsDir = path.join(pythonDir, "Scripts")
        if (await pathExists(scriptsDir)) {
          rest.push(scriptsDir)
        }
      }
    }
    const pathKey = result.PATH !== undefined ? "PATH" : "Path"
    result[pathKey] = [...system, ...rest].join(sep)
    return result
  }

  private static async resolveShell(): Promise<string> {
    if (LocalSandbox._cachedResolvedShell) return LocalSandbox._cachedResolvedShell
    if (LocalSandbox._resolvedShellPromise) return LocalSandbox._resolvedShellPromise

    const lookup = (async () => {
      const isWindows = process.platform === "win32"
      const userShell = process.env.SHELL
      if (userShell) {
        const basename = isWindows ? path.win32.basename(userShell) : path.basename(userShell)
        if (!LocalSandbox.SHELL_BLACKLIST.has(basename)) {
          LocalSandbox._cachedResolvedShell = userShell
          return userShell
        }
      }

      if (isWindows) {
        const envBash = process.env.GIT_BASH_PATH
        if (envBash) {
          LocalSandbox._cachedResolvedShell = envBash
          return envBash
        }

        // Derive bash.exe from git.exe install location:
        // git.exe is typically at C:\Program Files\Git\cmd\git.exe
        // bash.exe is at C:\Program Files\Git\bin\bash.exe
        const gitExe = await LocalSandbox.which("git")
        if (gitExe) {
          const bash = path.join(gitExe, "..", "..", "bin", "bash.exe")
          try {
            if (await pathExists(bash)) {
              LocalSandbox._cachedResolvedShell = bash
              return bash
            }
          } catch {
            /* ignore */
          }
        }

        // Fallback: check common install paths
        for (const base of [
          process.env["ProgramFiles"],
          process.env["ProgramFiles(x86)"],
          "C:\\Program Files"
        ]) {
          if (!base) continue
          const bash = path.join(base, "Git", "bin", "bash.exe")
          try {
            if (await pathExists(bash)) {
              LocalSandbox._cachedResolvedShell = bash
              return bash
            }
          } catch {
            /* ignore */
          }
        }

        LocalSandbox._cachedResolvedShell = process.env.COMSPEC || "cmd.exe"
        return LocalSandbox._cachedResolvedShell
      }

      LocalSandbox._cachedResolvedShell = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh"
      return LocalSandbox._cachedResolvedShell
    })()

    LocalSandbox._resolvedShellPromise = lookup
    try {
      return await lookup
    } finally {
      if (LocalSandbox._resolvedShellPromise === lookup) {
        LocalSandbox._resolvedShellPromise = null
      }
    }
  }

  private async nullRedirectFailure(
    command: string,
    mode: WindowsSandboxMode,
    cwd: string
  ): Promise<LocalExecuteResponse | undefined> {
    // Restricted Windows execution picks PowerShell/cmd. A retry outside the
    // sandbox enters this check again with the interpreter for that attempt.
    if (process.platform !== "win32" || mode !== "none" || !mayRedirectToNul(command)) return
    const shell = await LocalSandbox.resolveShell()
    if (!await resolveMsysBash(shell, cwd, this.env)) return
    return LocalSandbox.checkMsysCommand(command)
  }

  private static async checkMsysCommand(command: string): Promise<LocalExecuteResponse | undefined> {
    const redirect = await findBashNullRedirect(command)
    if (!redirect) return
    return {
      output: `Command was not started: this Git Bash input contains a possible redirection to the Windows reserved name NUL. ${redirect.advice}`,
      exitCode: 1,
      truncated: false,
      notExecuted: true
    }
  }

  private async checkHookNullRedirect(command: string, cwd: string, preResult: HookResult | null) {
    if (process.platform !== "win32" || this.windowsSandbox !== "none") return
    const updated = LocalSandbox.mergeUpdatedInput({ command, cwd }, preResult?.updatedInput)
    const effective = typeof updated.command === "string" && updated.command.trim() ? updated.command : command
    if (!mayRedirectToNul(effective)) return
    const effectiveCwd = updated.cwd !== cwd && typeof updated.cwd === "string" && updated.cwd.trim()
      ? this.resolveExecutionCwd(updated.cwd) : cwd
    return this.nullRedirectFailure(effective, this.windowsSandbox, effectiveCwd)
  }

  private static async resolveCommandShellSyntax(
    sandboxMode: WindowsSandboxMode
  ): Promise<CommandShellSyntax> {
    if (process.platform !== "win32") return "posix"
    const shell =
      sandboxMode === "none"
        ? await LocalSandbox.resolveShell()
        : (await LocalSandbox.resolveWindowsSandboxShell()).shell
    const shellBase = path
      .basename(shell)
      .replace(/\.exe$/i, "")
      .toLowerCase()
    if (["bash", "sh", "zsh", "fish"].includes(shellBase)) return "posix"
    return ["pwsh", "powershell"].includes(shellBase) ? "powershell" : "cmd"
  }

  /** Asynchronous `which` — locate an executable on PATH without blocking the main process. */
  private static async which(name: string): Promise<string | null> {
    const isWindows = process.platform === "win32"
    const pathEnv = process.env.PATH || ""
    const sep = isWindows ? ";" : ":"
    const extensions = isWindows ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""]
    for (const dir of pathEnv.split(sep)) {
      if (!dir) continue
      for (const ext of extensions) {
        const full = path.join(dir, name + ext)
        try {
          if (await pathExists(full)) return full
        } catch {
          /* ignore */
        }
      }
    }
    return null
  }

  /** Track all active child processes for cleanup on app quit. */
  private static readonly activeProcesses = new Set<ChildProcess>()
  private static readonly windowsHandoffControls = new WeakMap<
    ChildProcess,
    { started: Promise<void>; readyToCollect: Promise<void>; terminate: () => Promise<void> }
  >()
  private static readonly activeProcessTerminations = new WeakMap<
    ChildProcess,
    { promise: Promise<void>; waitForProcessTree: boolean }
  >()
  private static applicationShutdownStarted = false

  /** Close the background-start race before the main process takes shutdown snapshots. */
  static beginApplicationShutdown(): void {
    LocalSandbox.applicationShutdownStarted = true
  }

  static hasActiveProcesses(): boolean {
    return LocalSandbox.activeProcesses.size > 0
  }

  /** Include detached ownership records before spawn and during process-tree settlement. */
  static hasActiveExecutionTasks(): boolean {
    if (
      LocalSandbox.activeProcesses.size > 0 ||
      LocalSandbox.pendingBackgroundTaskStarts.size > 0
    ) {
      return true
    }
    for (const task of LocalSandbox.backgroundTasks.values()) {
      if (!task.settled) return true
    }
    return false
  }

  private static terminateProcessTree(
    proc: ChildProcess,
    exited: () => boolean,
    waitForProcessTree = false
  ): Promise<void> {
    const windowsControl = LocalSandbox.windowsHandoffControls.get(proc)
    if (windowsControl) return windowsControl.terminate()
    const requireProcessTree = waitForProcessTree || LocalSandbox.applicationShutdownStarted
    const previous = LocalSandbox.activeProcessTerminations.get(proc)
    if (previous?.waitForProcessTree || (previous && !requireProcessTree)) {
      return previous.promise
    }

    // If a normal timeout already started a leader-only kill, upgrade it after
    // that attempt settles so application shutdown still fences descendants.
    const terminationAttempt = previous
      ? previous.promise
          .catch(() => undefined)
          .then(() => LocalSandbox.killTree(proc, exited, true))
      : LocalSandbox.killTree(proc, exited, requireProcessTree)
    const promise = terminationAttempt.finally(() => {
      if (LocalSandbox.activeProcessTerminations.get(proc)?.promise === promise) {
        LocalSandbox.activeProcessTerminations.delete(proc)
      }
    })
    LocalSandbox.activeProcessTerminations.set(proc, {
      promise,
      waitForProcessTree: requireProcessTree
    })
    return promise
  }

  private static async waitForPromisesWithin(
    promises: Promise<unknown>[],
    timeoutMs: number
  ): Promise<boolean> {
    if (promises.length === 0) return true
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<false>((resolve) => {
      timeoutId = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
    })
    try {
      return await Promise.race([Promise.allSettled(promises).then(() => true as const), timeout])
    } finally {
      if (timeoutId) clearTimeout(timeoutId)
    }
  }

  /** Kill active child process trees and wait for their physical termination, bounded. */
  static async killAllAndWait(timeoutMs = 5_000): Promise<boolean> {
    LocalSandbox.beginApplicationShutdown()
    const terminations = Array.from(LocalSandbox.activeProcesses, (proc) =>
      LocalSandbox.terminateProcessTree(
        proc,
        () => proc.exitCode !== null || proc.signalCode !== null,
        true
      )
    )
    const settled = await LocalSandbox.waitForPromisesWithin(terminations, timeoutMs)
    if (!settled) {
      console.warn(
        `[LocalSandbox] Timed out waiting for ${terminations.length} process tree(s) during shutdown`
      )
    }
    return settled
  }

  /** Best-effort final fallback for callers that cannot await (for example will-quit). */
  static killAll(): void {
    void LocalSandbox.killAllAndWait().catch((error) => {
      console.warn("[LocalSandbox] Failed to terminate process trees during shutdown:", error)
    })
  }

  // Use SID *S-1-1-0 instead of "Everyone" to avoid locale issues on non-English Windows.
  private static readonly EVERYONE_SID = "*S-1-1-0"

  /** Cached result of admin elevation check. */
  private static _isElevated: boolean | null = null
  private static _isElevatedPromise: Promise<boolean> | null = null

  /**
   * Check if the current process is running with administrator privileges (Windows only).
   * Cached after first call.
   *
   * Uses `whoami /groups` + High Mandatory Level SID (S-1-16-12288) — the only
   * reliable method. Queries the process token directly, no service dependency.
   *
   * Do NOT use `net session`: in corporate domain environments it can succeed
   * for non-admin users due to group policy, producing a false positive that
   * causes the UAC prompt to be skipped entirely.
   *
   * Do NOT use `fsutil dirty query` — it succeeds without admin on Windows 11.
   *
   * IMPORTANT: In packaged Electron apps, process.cwd() may point to an
   * invalid or ASAR-internal path, causing execSync to fail. We explicitly
   * set cwd to %SYSTEMROOT% and add windowsHide to prevent spurious failures.
   */
  private static async getElevationState(): Promise<boolean> {
    if (LocalSandbox._isElevated !== null) return LocalSandbox._isElevated
    if (LocalSandbox._isElevatedPromise) return LocalSandbox._isElevatedPromise
    if (process.platform !== "win32") {
      LocalSandbox._isElevated = false
      return false
    }
    const safeCwd = process.env.SYSTEMROOT || process.env.windir || "C:\\Windows"
    const lookup = execFileP("whoami", ["/groups"], {
      encoding: "utf-8",
      windowsHide: true,
      cwd: safeCwd,
      timeout: 5000
    })
      .then(({ stdout }) => {
        LocalSandbox._isElevated = String(stdout).includes("S-1-16-12288")
        console.log(`[LocalSandbox] isElevated=${LocalSandbox._isElevated} (whoami /groups)`)
        return LocalSandbox._isElevated as boolean
      })
      .catch((e) => {
        // Transient probe failures (AV interception, PATH glitch, 5s timeout) must
        // NOT pollute the cache — leaving _isElevated null lets the next call retry.
        // Callers conservatively treat the rejected probe as non-admin for safety,
        // but a single bad whoami call won't pin the whole process to false.
        console.log(
          "[LocalSandbox] whoami failed (cache untouched, will retry):",
          (e as Error).message?.slice(0, 120)
        )
        return false
      })
      .finally(() => {
        if (LocalSandbox._isElevatedPromise === lookup) {
          LocalSandbox._isElevatedPromise = null
        }
      })
    LocalSandbox._isElevatedPromise = lookup
    return lookup
  }

  /** Directories that currently have the Everyone ACE granted, with reference count.
   *  Key = normalized dir path, value = number of active runs using that grant.
   *  When the count drops to 0, normal cleanup makes a best-effort revoke attempt
   *  and logs any timeout or failure. */
  private static readonly _grantedAclRefCount = new Map<string, number>()
  /** Per-run tracking: which dirs each runId has granted (for correct decrement on cleanup). */
  private static readonly _runAclDirs = new Map<string, Set<string>>()
  /** Original filesystem paths keyed by normalized ACL key, retained for OS revoke commands. */
  private static readonly _runAclDirectoryPaths = new Map<string, Map<string, string>>()
  /** Serializes OS-level grant/revoke mutations per directory. */
  private static readonly _aclOsOperationTails = new Map<string, Promise<void>>()
  /** Directories that should never be revoked (e.g. TEMP — public dir, safe to leave open). */
  private static readonly _permanentAclDirs = new Set<string>()

  private static queueAclOsOperation(key: string, operation: () => Promise<void>): Promise<void> {
    const previous = LocalSandbox._aclOsOperationTails.get(key) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(operation)
    LocalSandbox._aclOsOperationTails.set(key, task)
    void task
      .finally(() => {
        if (LocalSandbox._aclOsOperationTails.get(key) === task) {
          LocalSandbox._aclOsOperationTails.delete(key)
        }
      })
      .catch(() => {
        // The caller observes task; this branch only observes the cleanup chain.
      })
    return task
  }

  private static waitForAclOsOperation(key: string): Promise<void> {
    return (LocalSandbox._aclOsOperationTails.get(key) ?? Promise.resolve()).catch(() => {})
  }

  /** Grant Everyone access on a sandbox path (for WRITE_RESTRICTED tokens). Returns when done.
   *  @param runId — identifies the agent run requesting the grant (for ref-counting). */
  private static async grantSandboxWriteAcl(dir: string, runId: string): Promise<void> {
    const key = normalizeDirKey(dir)
    // Track this dir for the given run (so cleanup decrements correctly).
    let runDirs = LocalSandbox._runAclDirs.get(runId)
    if (!runDirs) {
      runDirs = new Set()
      LocalSandbox._runAclDirs.set(runId, runDirs)
    }
    let runDirectoryPaths = LocalSandbox._runAclDirectoryPaths.get(runId)
    if (!runDirectoryPaths) {
      runDirectoryPaths = new Map()
      LocalSandbox._runAclDirectoryPaths.set(runId, runDirectoryPaths)
    }
    // Only increment ref count once per (run, dir) pair — the same run may
    // call grantSandboxWriteAcl multiple times for the same workingDir.
    if (!runDirs.has(key)) {
      runDirs.add(key)
      runDirectoryPaths.set(key, dir)
      const prevCount = LocalSandbox._grantedAclRefCount.get(key) ?? 0
      LocalSandbox._grantedAclRefCount.set(key, prevCount + 1)
      // If another owner registered first, its OS grant may still be running.
      // The restricted command must not start until that shared grant settles.
      if (prevCount > 0) {
        return LocalSandbox.waitForAclOsOperation(key)
      }
    } else {
      // Concurrent commands in the same physical run share the grant too.
      return LocalSandbox.waitForAclOsOperation(key)
    }
    return LocalSandbox.queueAclOsOperation(key, async () => {
      let isDirectory = true
      try {
        isDirectory = (await fs.stat(dir)).isDirectory()
      } catch {
        isDirectory = true
      }
      // (OI)(CI) = inherit to files & subdirs so the restricted token can
      // read/write/delete at any depth. Uses async spawn to avoid blocking
      // the event loop on large repos (NTFS propagates inherited ACEs to
      // all existing descendants, which can take tens of seconds).
      await new Promise<void>((resolve) => {
        const grant = isDirectory
          ? `${LocalSandbox.EVERYONE_SID}:(OI)(CI)(M)`
          : `${LocalSandbox.EVERYONE_SID}:RX`
        const proc = spawn("icacls", [dir, "/grant", grant], {
          stdio: "ignore",
          windowsHide: true
        })
        const timeoutId = setTimeout(() => {
          console.warn(
            `[LocalSandbox] icacls grant timed out after ${LocalSandbox.ICACLS_TIMEOUT_MS}ms on ${dir}, killing`
          )
          try {
            proc.kill()
          } catch {
            /* already exited */
          }
          resolve()
        }, LocalSandbox.ICACLS_TIMEOUT_MS)
        proc.on("exit", (code) => {
          clearTimeout(timeoutId)
          if (code !== 0) {
            console.warn(`[LocalSandbox] icacls grant exited ${code} on ${dir}`)
          }
          resolve()
        })
        proc.on("error", (err) => {
          clearTimeout(timeoutId)
          console.warn(`[LocalSandbox] icacls grant error on ${dir}:`, err.message)
          resolve()
        })
      })
    })
  }

  /** Best-effort removal of the Everyone ACE added by grantSandboxWriteAcl.
   *  Only calls icacls when the ref count drops to 0 (no other runs use this
   *  directory); timeout or failure is logged without blocking run cleanup. */
  private static revokeSandboxWriteAcl(key: string, directoryPath: string): Promise<void> {
    // Callers pass the canonical key stored in _runAclDirs. Normalizing that
    // value again is not idempotent on non-Windows test hosts because its
    // backslashes are treated as literal path characters by path.resolve().
    const count = LocalSandbox._grantedAclRefCount.get(key) ?? 0
    // Nothing to revoke if we never granted (or already revoked).
    if (count <= 0) {
      LocalSandbox._grantedAclRefCount.delete(key)
      return Promise.resolve()
    }
    // Still in use by other runs — don't revoke yet.
    if (count > 1) {
      LocalSandbox._grantedAclRefCount.set(key, count - 1)
      return Promise.resolve()
    }
    // count === 1 → last user, attempt the best-effort revoke
    LocalSandbox._grantedAclRefCount.delete(key)
    return LocalSandbox.queueAclOsOperation(
      key,
      () =>
        new Promise<void>((resolve) => {
          const proc = spawn("icacls", [directoryPath, "/remove:g", LocalSandbox.EVERYONE_SID], {
            stdio: "ignore",
            windowsHide: true
          })
          const timeoutId = setTimeout(() => {
            console.warn(
              `[LocalSandbox] icacls revoke timed out after ${LocalSandbox.ICACLS_TIMEOUT_MS}ms on ${directoryPath}, killing`
            )
            try {
              proc.kill()
            } catch {
              /* already exited */
            }
            resolve()
          }, LocalSandbox.ICACLS_TIMEOUT_MS)
          proc.on("exit", (code) => {
            clearTimeout(timeoutId)
            if (code !== 0)
              console.warn(`[LocalSandbox] icacls revoke exited ${code} on ${directoryPath}`)
            resolve()
          })
          proc.on("error", (err) => {
            clearTimeout(timeoutId)
            console.warn(`[LocalSandbox] icacls revoke error on ${directoryPath}:`, err.message)
            resolve()
          })
        })
    )
  }

  /**
   * Release ACL ownership for a specific run. Decrements ref counts and makes
   * a best-effort revoke attempt when no other runs are using the directory.
   * @param runId — the agent run that is ending.
   */
  static async revokeGrantedAclsForRun(runId: string): Promise<void> {
    if (process.platform === "win32") {
      const completions: Promise<void>[] = []
      for (const task of LocalSandbox.backgroundTasks.values()) {
        if (task.aclOwnerId === runId && !task.settled && task.completion) {
          completions.push(task.completion)
        }
      }
      // Turn cleanup and workflow teardown release the ACL lease. A handed-off
      // process still uses those permissions until its physical cleanup finishes.
      if (completions.length > 0) await Promise.allSettled(completions)
    }

    const runDirs = LocalSandbox._runAclDirs.get(runId)
    if (!runDirs || runDirs.size === 0) {
      LocalSandbox._runAclDirs.delete(runId)
      LocalSandbox._runAclDirectoryPaths.delete(runId)
      return
    }
    const runDirectoryPaths = LocalSandbox._runAclDirectoryPaths.get(runId)
    const dirsToRevoke = [...runDirs]
      .filter((key) => !LocalSandbox._permanentAclDirs.has(key))
      .map((key) => ({ key, directoryPath: runDirectoryPaths?.get(key) ?? key }))
    LocalSandbox._runAclDirs.delete(runId)
    LocalSandbox._runAclDirectoryPaths.delete(runId)
    if (dirsToRevoke.length === 0) return
    console.log(
      `[LocalSandbox] revokeGrantedAclsForRun(${runId}): releasing ${dirsToRevoke.length} dirs`
    )
    await mapLimit(dirsToRevoke, LocalSandbox.ACL_OPERATION_CONCURRENCY, (dir) =>
      LocalSandbox.revokeSandboxWriteAcl(dir.key, dir.directoryPath)
    )
  }

  /** Sandbox user names used by elevated mode. */
  private static readonly ELEVATED_SANDBOX_USERS = ["CodexSandboxOnline", "CodexSandboxOffline"]

  /**
   * Grant elevated sandbox users read+write ACL on a workspace directory via icacls.
   * No UAC needed — the current user owns the directory so they can modify its ACLs.
   */
  /** Timeout for icacls ACL operations (30 seconds). */
  private static readonly ICACLS_TIMEOUT_MS = 30_000

  private static async grantElevatedWorkspaceAcl(
    dir: string,
    abortSignal?: AbortSignal
  ): Promise<void> {
    LocalSandbox.throwIfAborted(abortSignal)
    let isDirectory = true
    try {
      isDirectory = (await fs.stat(dir)).isDirectory()
    } catch {
      isDirectory = true
    }
    return new Promise<void>((resolve, reject) => {
      // Grant both sandbox users Modify permission with inheritance.
      // (OI)(CI) = Object Inherit + Container Inherit — new files/dirs inherit automatically.
      // Intentionally NO /T flag: /T recursively touches every existing file's ACL, which
      // can take minutes on large repos (node_modules alone can have 100k+ files).
      // codex.exe handles existing-file access internally; we only need the top-level grant
      // so the sandbox user can enter the directory and inheritance covers the rest.
      const args: string[] = [dir]
      const grantSuffix = isDirectory ? "(OI)(CI)(M)" : "RX"
      for (const user of LocalSandbox.ELEVATED_SANDBOX_USERS) {
        args.push("/grant", `${user}:${grantSuffix}`)
      }
      args.push("/Q")
      const proc = spawn("icacls", args, {
        stdio: "pipe",
        windowsHide: true
      })
      let stderr = ""
      const onAbort = () => {
        clearTimeout(timeoutId)
        try {
          proc.kill()
        } catch {
          /* already exited */
        }
        reject(LocalSandbox.createAbortError())
      }
      const timeoutId = setTimeout(() => {
        console.warn(
          `[LocalSandbox] icacls elevated grant timed out after ${LocalSandbox.ICACLS_TIMEOUT_MS}ms on ${dir}, killing`
        )
        try {
          proc.kill()
        } catch {
          /* already exited */
        }
        resolve() // Don't block execution — codex.exe will handle ACL internally
      }, LocalSandbox.ICACLS_TIMEOUT_MS)
      abortSignal?.addEventListener("abort", onAbort, { once: true })
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      proc.on("exit", (code) => {
        clearTimeout(timeoutId)
        abortSignal?.removeEventListener("abort", onAbort)
        if (code === 0) {
          resolve()
        } else {
          reject(new Error(`icacls exited ${code}: ${stderr.trim()}`))
        }
      })
      proc.on("error", (err) => {
        clearTimeout(timeoutId)
        abortSignal?.removeEventListener("abort", onAbort)
        reject(err)
      })
    })
  }

  private static getElevatedPrepareRoots(workingDir: string, cacheRoots: string[]): string[] {
    return Array.from(new Set([workingDir, ...cacheRoots].map((dir) => path.win32.normalize(dir))))
  }

  private static async isCacheableElevatedPreparedRoot(root: string): Promise<boolean> {
    try {
      return (await fs.stat(root)).isDirectory()
    } catch {
      return false
    }
  }

  private static async getCacheableElevatedPreparedRoots(roots: string[]): Promise<string[]> {
    const checked = await mapLimit(roots, LocalSandbox.ACL_OPERATION_CONCURRENCY, async (root) => ({
      root,
      cacheable: await LocalSandbox.isCacheableElevatedPreparedRoot(root)
    }))
    return checked.filter((entry) => entry.cacheable).map((entry) => entry.root)
  }

  private static async areCacheableElevatedRootsPrepared(roots: string[]): Promise<boolean> {
    const cacheableRoots = await LocalSandbox.getCacheableElevatedPreparedRoots(roots)
    return cacheableRoots.length === 0 || (await areElevatedRootsPreparedAsync(cacheableRoots))
  }

  private static async prepareElevatedRoot(root: string): Promise<boolean> {
    const key = normalizeDirKey(root)
    if (!(await isElevatedSetupComplete())) return Promise.resolve(false)
    const cachePreparedRoot = await LocalSandbox.isCacheableElevatedPreparedRoot(root)
    if (cachePreparedRoot && (await areElevatedRootsPreparedAsync([root])))
      return Promise.resolve(true)
    const existing = LocalSandbox._elevatedRootPreparePromises.get(key)
    if (existing) return existing

    const task = LocalSandbox.grantElevatedWorkspaceAcl(root)
      .then(() => {
        if (cachePreparedRoot) {
          markElevatedRootsPrepared([root])
        }
        return true
      })
      .catch((err) => {
        console.warn(
          `[LocalSandbox] elevated root prewarm failed for ${root}: ${err instanceof Error ? err.message : String(err)}`
        )
        return false
      })

    LocalSandbox._elevatedRootPreparePromises.set(key, task)
    task
      .finally(() => {
        if (LocalSandbox._elevatedRootPreparePromises.get(key) === task) {
          LocalSandbox._elevatedRootPreparePromises.delete(key)
        }
      })
      .catch(() => {
        /* handled by caller */
      })
    return task
  }

  private static buildElevatedWorkspacePrepareKey(roots: string[]): string {
    return roots.map((dir) => normalizeDirKey(dir)).join("|")
  }

  private static async prewarmElevatedWorkspaceRoots(
    workingDir: string,
    cacheRoots: string[]
  ): Promise<boolean> {
    if (!(await isElevatedSetupComplete())) return Promise.resolve(false)

    const roots = LocalSandbox.getElevatedPrepareRoots(workingDir, cacheRoots)
    const cacheableRoots = await LocalSandbox.getCacheableElevatedPreparedRoots(roots)
    if (
      cacheableRoots.length === roots.length &&
      (await areElevatedRootsPreparedAsync(cacheableRoots))
    )
      return Promise.resolve(true)

    const key = LocalSandbox.buildElevatedWorkspacePrepareKey(roots)
    const existing = LocalSandbox._elevatedWorkspacePreparePromises.get(key)
    if (existing) return existing

    // Cache roots must physically exist before icacls runs; otherwise grant fails
    // and the failure isn't recoverable without redoing the whole chain. Await the
    // shared in-flight prepare promise so concurrent callers reuse the same mkdir.
    const task = LocalSandbox.prepareSandboxCacheDirs(cacheRoots[0], cacheRoots[1])
      .catch((err) => {
        console.warn(
          `[LocalSandbox] elevated prewarm: cache dir prep failed for ${workingDir}: ${err instanceof Error ? err.message : String(err)}`
        )
        return [] as string[]
      })
      .then(() =>
        mapLimit(roots, LocalSandbox.ACL_OPERATION_CONCURRENCY, (root) =>
          LocalSandbox.prepareElevatedRoot(root)
        )
      )
      .then(
        async (results) =>
          results.every(Boolean) && (await LocalSandbox.areCacheableElevatedRootsPrepared(roots))
      )
      .catch((err) => {
        console.warn(
          `[LocalSandbox] elevated workspace prewarm failed for ${workingDir}: ${err instanceof Error ? err.message : String(err)}`
        )
        return false
      })

    LocalSandbox._elevatedWorkspacePreparePromises.set(key, task)
    task
      .finally(() => {
        if (LocalSandbox._elevatedWorkspacePreparePromises.get(key) === task) {
          LocalSandbox._elevatedWorkspacePreparePromises.delete(key)
        }
      })
      .catch(() => {
        /* handled by caller */
      })
    return task
  }

  private static async waitForElevatedRootsPrepared(
    workingDir: string,
    cacheRoots: string[],
    waitMs = LocalSandbox.ELEVATED_COMMAND_PREPARE_GRACE_MS,
    abortSignal?: AbortSignal
  ): Promise<boolean> {
    const roots = LocalSandbox.getElevatedPrepareRoots(workingDir, cacheRoots)
    const cacheableRoots = await LocalSandbox.getCacheableElevatedPreparedRoots(roots)
    if (
      cacheableRoots.length === roots.length &&
      (await areElevatedRootsPreparedAsync(cacheableRoots))
    )
      return true

    const preparePromise = LocalSandbox.prewarmElevatedWorkspaceRoots(workingDir, cacheRoots)
    if (waitMs <= 0) return false

    const timedResult = await LocalSandbox.raceWithAbort(
      Promise.race<boolean>([
        preparePromise,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), waitMs))
      ]),
      abortSignal
    ).catch((err) => {
      if (LocalSandbox.isAbortError(err)) throw err
      return false
    })

    return timedResult && (await LocalSandbox.areCacheableElevatedRootsPrepared(roots))
  }

  private static async ensureElevatedWorkspaceSetup(
    workingDir: string,
    cacheRoots: string[],
    allowSetupPrompt: boolean,
    abortSignal?: AbortSignal
  ): Promise<{ ready: boolean; error?: string }> {
    LocalSandbox.throwIfAborted(abortSignal)
    if (await LocalSandbox.areElevatedWorkspaceRootsPrepared(workingDir, cacheRoots))
      return { ready: true }

    const workspaceKey = normalizeDirKey(workingDir)
    const existing = LocalSandbox._elevatedWorkspaceSetupPromises.get(workspaceKey)
    if (existing) return LocalSandbox.raceWithAbort(existing, abortSignal)

    const task = (async (): Promise<{ ready: boolean; error?: string }> => {
      LocalSandbox.throwIfAborted(abortSignal)
      if (await LocalSandbox.areElevatedWorkspaceRootsPrepared(workingDir, cacheRoots))
        return { ready: true }

      // Cache roots have to exist physically before either icacls (preflight) or
      // runElevatedSetupForPaths (which filters non-existent paths during validation).
      // Skip this if it fails — we still try the ACL path below in case the dir
      // already exists from a prior run.
      await LocalSandbox.prepareSandboxCacheDirs(cacheRoots[0], cacheRoots[1]).catch((err) => {
        console.warn(
          `[LocalSandbox] elevated setup: cache dir prep failed for ${workingDir}: ${err instanceof Error ? err.message : String(err)}`
        )
        return [] as string[]
      })
      LocalSandbox.throwIfAborted(abortSignal)

      if (await isElevatedSetupComplete()) {
        try {
          await LocalSandbox.grantElevatedWorkspaceAcl(workingDir, abortSignal)
          await mapLimit(cacheRoots, LocalSandbox.ACL_OPERATION_CONCURRENCY, (dir) =>
            LocalSandbox.grantElevatedWorkspaceAcl(dir, abortSignal)
          )
          markElevatedRootsPrepared([workingDir, ...cacheRoots])
          return { ready: true }
        } catch (err) {
          if (LocalSandbox.isAbortError(err)) throw err
          const message = err instanceof Error ? err.message : String(err)
          console.warn(
            `[LocalSandbox] elevated workspace ACL preflight failed for ${workingDir}: ${message}`
          )
          if (!allowSetupPrompt) return { ready: false, error: message }
        }
      } else if (!allowSetupPrompt) {
        return { ready: false, error: "initial elevated setup pending" }
      }

      const setupResult = await runElevatedSetupForPaths([workingDir, ...cacheRoots], abortSignal)
      if (setupResult.success) {
        if (allowSetupPrompt) {
          await LocalSandbox.delayWithAbort(
            LocalSandbox.ELEVATED_EXPLICIT_SETUP_SETTLE_MS,
            abortSignal
          )
        }
        markElevatedRootsPrepared([workingDir, ...cacheRoots])
        if (await LocalSandbox.areElevatedWorkspaceRootsPrepared(workingDir, cacheRoots)) {
          return { ready: true }
        }
        return { ready: false, error: "Elevated 工作区权限没有完全准备好，请重试。" }
      }
      return { ready: false, error: setupResult.error || "未知错误" }
    })()

    LocalSandbox._elevatedWorkspaceSetupPromises.set(workspaceKey, task)
    task
      .finally(() => {
        if (LocalSandbox._elevatedWorkspaceSetupPromises.get(workspaceKey) === task) {
          LocalSandbox._elevatedWorkspaceSetupPromises.delete(workspaceKey)
        }
      })
      .catch(() => {
        /* handled by caller */
      })
    return task
  }

  private static createAbortError(): Error {
    const error = new Error("Operation aborted")
    error.name = "AbortError"
    return error
  }

  private static isAbortError(err: unknown): boolean {
    if (err instanceof Error) {
      return err.name === "AbortError" || /abort/i.test(err.message)
    }
    return (
      typeof err === "object" &&
      err !== null &&
      "name" in err &&
      (err as { name?: string }).name === "AbortError"
    )
  }

  private static throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw LocalSandbox.createAbortError()
    }
  }

  private static raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise
    if (signal.aborted) return Promise.reject(LocalSandbox.createAbortError())

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort)
        reject(LocalSandbox.createAbortError())
      }

      signal.addEventListener("abort", onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort)
          resolve(value)
        },
        (err) => {
          signal.removeEventListener("abort", onAbort)
          reject(err)
        }
      )
    })
  }

  private static delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return LocalSandbox.raceWithAbort(
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
      signal
    )
  }

  private static createAbortedExecuteResponse(): ExecuteResponse {
    return {
      output:
        "<execute_metadata>\nUser aborted the command, process has been killed\n</execute_metadata>\n\n<no output>",
      exitCode: 130,
      truncated: false
    }
  }

  private static readonly SIGKILL_TIMEOUT_MS = 200
  /** Max time (ms) to wait for stdout/stderr to drain after killing a process (matches Codex IO_DRAIN_TIMEOUT_MS). */
  private static readonly IO_DRAIN_TIMEOUT_MS = 2_000
  private static readonly TIMEOUT_METADATA_SENTINEL = "execute tool killed"
  private static readonly TIMEOUT_METADATA_REASON = "exceeding timeout"
  // 40 chars is roughly one short output line; meaningful command logs should exceed this.
  private static readonly SPARSE_TIMEOUT_OUTPUT_MAX_CHARS = 40

  private static createTimeoutMetadata(timeoutMs: number): string {
    return [
      "<execute_metadata>",
      `${LocalSandbox.TIMEOUT_METADATA_SENTINEL} the running process and terminated command after ${LocalSandbox.TIMEOUT_METADATA_REASON} ${(timeoutMs / 1000).toFixed(1)}s`,
      "</execute_metadata>",
      "",
      ""
    ].join("\n")
  }

  /**
   * Kill a process tree in a platform-aware manner.
   * Windows: taskkill /T /F (tree kill), awaits completion.
   * Unix: SIGTERM the process group, escalate to SIGKILL after 200ms.
   */
  private static async killTree(
    proc: ChildProcess,
    exited: () => boolean,
    waitForProcessTree = false
  ): Promise<void> {
    const pid = proc.pid
    if (!pid || (!waitForProcessTree && exited())) {
      console.log(`[LocalSandbox] killTree: skip (pid=${pid}, exited=${exited()})`)
      return
    }
    console.log(`[LocalSandbox] killTree: killing pid=${pid}, platform=${process.platform}`)

    if (process.platform === "win32") {
      // During application shutdown the shell leader may have emitted `exit`
      // while descendants still own inherited handles. Keep the `/T` attempt
      // when the caller explicitly requested a process-tree fence.
      if (exited() && !waitForProcessTree) return
      await new Promise<void>((res) => {
        const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true
        })
        killer.once("exit", () => res())
        killer.once("error", () => res())
      })
      return
    }

    if (waitForProcessTree) {
      // A worktree shell can exit successfully after launching a redirected
      // child. Probe its process group so checkout teardown waits only when a
      // descendant really remains. Ordinary commands keep their legacy timing.
      try {
        process.kill(-pid, 0)
      } catch {
        if (exited()) return
      }
    }
    try {
      console.log(`[LocalSandbox] killTree: SIGTERM → pid=${pid}`)
      process.kill(-pid, "SIGTERM")
    } catch {
      try {
        proc.kill("SIGTERM")
      } catch {
        /* already exited */
      }
    }
    await new Promise<void>((res) => setTimeout(res, LocalSandbox.SIGKILL_TIMEOUT_MS))
    if (waitForProcessTree) {
      // Leader exit is not proof that a redirected descendant has stopped.
      try {
        process.kill(-pid, "SIGKILL")
        console.log(`[LocalSandbox] killTree: SIGKILL → process group ${pid}`)
      } catch {
        if (!exited()) {
          try {
            proc.kill("SIGKILL")
          } catch {
            /* already exited */
          }
        }
      }
    } else if (!exited()) {
      console.log(
        `[LocalSandbox] killTree: SIGKILL → pid=${pid} (not exited after ${LocalSandbox.SIGKILL_TIMEOUT_MS}ms)`
      )
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        try {
          proc.kill("SIGKILL")
        } catch {
          /* already exited */
        }
      }
    } else {
      console.log(`[LocalSandbox] killTree: pid=${pid} exited after SIGTERM, no SIGKILL needed`)
    }
  }

  /**
   * Execute a shell command in the workspace directory.
   *
   * Key design decisions (aligned with OpenCode's bash tool):
   * - Uses spawn(command, { shell }) pattern — Node.js handles platform-specific
   *   shell invocation, so pipes, redirects, and chaining just work.
   * - Smart shell selection: Git Bash on Windows (if available) > cmd.exe,
   *   user's $SHELL on Unix > platform fallback.
   * - detached process group on Unix for clean tree kill via negative PID.
   * - Platform-aware kill tree: taskkill /T on Windows, process group signals on Unix.
   * - Windows encoding auto-detection (GBK/CP936) to prevent garbled Chinese text.
   * - Windows exit-event grace period to handle .bat child process pipe handle leaks.
   */
  private static readonly SPAWN_RETRY_COUNT = 2
  private static readonly SPAWN_RETRY_DELAY_MS = 300
  /**
   * Legacy background-task timeout (10 minutes). Retained because
   * isBackgroundExecution() uses it as a fallback signal for detecting
   * background execution when ExecuteRawOptions.background is not threaded.
   * No longer used as the hard wall-clock kill — see BACKGROUND_ABSOLUTE_MAX_MS.
   */
  private static readonly BACKGROUND_TIMEOUT_MS = 600_000
  /**
   * Absolute hard cap for background tasks (2 hours). This is the only
   * wall-clock kill for background execution; tasks producing live output run
   * until they finish or hit this cap, at which point they are terminated
   * gracefully with a capReached marker (not the sandbox-escape 124 sentinel).
   */
  private static readonly BACKGROUND_ABSOLUTE_MAX_MS = 7_200_000

  /** Active background tasks (static — shared across instances so tasks survive re-creation). */
  private static backgroundTasks = new Map<string, BackgroundShellTask>()
  private static readonly pendingBackgroundTaskStarts = new Set<PendingBackgroundStart>()
  private static readonly activeBackgroundThreads = new Set<string>()
  private static readonly closingBackgroundThreads = new Set<string>()
  private static readonly backgroundShellListeners = new Set<
    (change: { threadId: string; active: boolean }) => void
  >()

  static onBackgroundShellChange(
    listener: (change: { threadId: string; active: boolean }) => void
  ): () => void {
    LocalSandbox.backgroundShellListeners.add(listener)
    return () => LocalSandbox.backgroundShellListeners.delete(listener)
  }

  private static notifyBackgroundShellChange(threadId: string): void {
    const active = LocalSandbox.hasActiveBackgroundTasks(threadId, { threadRunOwner: "desktop" })
    if (active === LocalSandbox.activeBackgroundThreads.has(threadId)) return
    if (active) LocalSandbox.activeBackgroundThreads.add(threadId)
    else LocalSandbox.activeBackgroundThreads.delete(threadId)

    for (const listener of LocalSandbox.backgroundShellListeners) {
      try {
        listener({ threadId, active })
      } catch (error) {
        console.warn("[LocalSandbox] Background shell listener failed:", error)
      }
    }
  }

  static blockNewBackgroundTasks(threadId: string): () => void {
    LocalSandbox.closingBackgroundThreads.add(threadId)
    return () => LocalSandbox.closingBackgroundThreads.delete(threadId)
  }

  private static shellBelongsToThread(
    task: ShellTaskScope,
    threadId: string,
    includeChildRuns: boolean
  ): boolean {
    return (
      task.threadId === threadId || (includeChildRuns && task.shellParentThreadId === threadId)
    )
  }

  private beginBackgroundTaskStart(
    ownerId: string | undefined,
    detached: boolean,
    signal?: AbortSignal
  ): {
    abortController: AbortController
    scope: ShellTaskScope
    blockedByAutoCommit?: Promise<void>
    releaseWorkspace?: () => void
    finish: () => void
  } | null {
    if (
      LocalSandbox.applicationShutdownStarted ||
      LocalSandbox.closingBackgroundThreads.has(this.runId) ||
      (this.shellParentThreadId !== undefined &&
        LocalSandbox.closingBackgroundThreads.has(this.shellParentThreadId)) ||
      signal?.aborted
    ) {
      return null
    }

    const workspaceShell = AUTO_COMMIT_FEATURE_ENABLED
      ? registerWorkspaceShell(this.workingDir)
      : undefined
    const abortController = new AbortController()
    const onAbort = (): void => abortController.abort(signal?.reason)
    signal?.addEventListener("abort", onAbort, { once: true })
    let resolveSettled!: () => void
    // A new transport may claim the thread while this shell is starting or detached.
    const currentLease =
      getLocalThreadRunLease(this.runId) ??
      (this.shellParentThreadId ? getLocalThreadRunLease(this.shellParentThreadId) : undefined)
    const scope: ShellTaskScope = {
      threadId: this.runId,
      shellParentThreadId: this.shellParentThreadId,
      ownerId,
      threadRunOwner: currentLease?.owner ?? "desktop"
    }
    const pending: PendingBackgroundStart = {
      ...scope,
      detached,
      abortController,
      settled: new Promise<void>((resolve) => {
        resolveSettled = resolve
      })
    }
    LocalSandbox.pendingBackgroundTaskStarts.add(pending)
    if (detached) LocalSandbox.notifyBackgroundShellChange(this.runId)

    let finished = false
    return {
      abortController,
      scope,
      blockedByAutoCommit: workspaceShell?.blockedByAutoCommit,
      releaseWorkspace: workspaceShell?.release,
      finish: () => {
        if (finished) return
        finished = true
        signal?.removeEventListener("abort", onAbort)
        LocalSandbox.pendingBackgroundTaskStarts.delete(pending)
        resolveSettled()
        if (detached) LocalSandbox.notifyBackgroundShellChange(this.runId)
      }
    }
  }

  private static backgroundStartCancelledMessage(): string {
    return LocalSandbox.applicationShutdownStarted
      ? "Background task was not started because the application is shutting down."
      : "Background task was cancelled before it started."
  }

  private createBackgroundTask(
    command: string,
    cwd: string,
    abortController: AbortController,
    scope: ShellTaskScope
  ): BackgroundShellTask {
    const now = Date.now()
    return {
      id: this.backgroundCommandLifecycle || this.foregroundCommandLifecycle ? randomUUID() : randomUUID().replaceAll("-", ""),
      ...scope,
      aclOwnerId: this.aclOwnerId,
      command,
      cwd,
      startedAt: now,
      completed: false,
      settled: false,
      partialOutput: "",
      partialTruncated: false,
      lastOutputAt: now,
      abortController,
      monitor: new ShellTaskMonitor()
    }
  }

  private appendBackgroundOutput(task: BackgroundShellTask, text: string): void {
    task.lastOutputAt = Date.now()
    if (task.partialTruncated) return
    const remaining = this.maxOutputBytes - task.partialOutput.length
    task.partialOutput += text.slice(0, remaining)
    task.partialTruncated = text.length > remaining
  }

  private static publishBackgroundResult(
    task: BackgroundShellTask,
    result: LocalExecuteResponse
  ): void {
    if (task.completed) return
    task.result = result
    task.completed = true
    task.monitor.publish()
  }

  private static createBackgroundCapResult(task: BackgroundShellTask): LocalExecuteResponse {
    return {
      output:
        "Background task reached its 2-hour runtime limit.\n\n" +
        (task.partialOutput || "<no output>"),
      exitCode: 124,
      truncated: task.partialTruncated,
      capReached: true
    }
  }

  private static async settleBackgroundTask(task: BackgroundShellTask): Promise<void> {
    await task.termination?.catch(() => undefined)
    task.settled = true
    LocalSandbox.notifyBackgroundShellChange(task.threadId)
    // Keep result access after completion, and ownership until the process tree is idle.
    const expiryTimer = setTimeout(
      () => {
        if (LocalSandbox.backgroundTasks.get(task.id) === task) {
          LocalSandbox.backgroundTasks.delete(task.id)
        }
      },
      10 * 60 * 1000
    )
    expiryTimer.unref?.()
  }

  private static backgroundTaskStartedMessage(id: string): string {
    return (
      "Background task started (id: " + id + "). Use monitor with this id to wait for its result. " +
      "Files may still be changing. Wait for completion before relying on generated files."
    )
  }

  private async requestHumanGateForExecute(
    result: HookResult | null,
    signal = this.abortSignal
  ): Promise<{ release: () => void } | undefined> {
    if (result?.decision !== "human_gate") return undefined
    const fallbackReason = "decision=human_gate 仅支持当前项目绑定插件的 PreToolUse(execute) Hook"
    if (
      !this._requestHumanGate ||
      !this.harnessProjectId ||
      !this.featureId ||
      !result.decisionSource?.hookId
    ) {
      throwIfHookHalt(
        "PreToolUse",
        {
          ...result,
          blocked: true,
          continue: false,
          stopReason: fallbackReason
        },
        fallbackReason
      )
      return undefined
    }
    return this._requestHumanGate({
      projectId: this.harnessProjectId,
      featureId: this.featureId,
      threadId: this._humanGateThreadId,
      runtimeThreadId: this.runId,
      hookId: result.decisionSource.hookId,
      hookPluginId: result.decisionSource.pluginId,
      harnessPluginId: this.pluginId,
      message: result.systemMessage ?? "",
      abortSignal: signal
    })
  }

  /**
   * Execute a command in the background — returns immediately with the task-output prompt.
   * The command runs asynchronously with a long timeout.
   * Use `getTaskOutput(taskId)` to retrieve the result or check progress.
   */
  async executeBackground(
    command: string,
    cwd?: string,
    ownerIdOrNotify?: string | boolean,
    callerSignal = this.abortSignal,
    notifyOnComplete = typeof ownerIdOrNotify === "boolean" ? ownerIdOrNotify : undefined
  ): Promise<string> {
    if (this.backgroundCommandLifecycle) this.abortSignal?.throwIfAborted()
    const ownerId = typeof ownerIdOrNotify === "string" ? ownerIdOrNotify : undefined
    const pendingStart = this.beginBackgroundTaskStart(ownerId, true, callerSignal)
    if (!pendingStart) return LocalSandbox.backgroundStartCancelledMessage()
    const { abortController, scope, blockedByAutoCommit, releaseWorkspace, finish } = pendingStart
    let registered = false
    try {
      if (blockedByAutoCommit) {
        await LocalSandbox.raceWithAbort(blockedByAutoCommit, abortController.signal)
      }
      return await this.executeBackgroundAfterStart(
        command,
        cwd,
        abortController,
        scope,
        (completion) => {
          registered = true
          if (releaseWorkspace) void completion.then(releaseWorkspace, releaseWorkspace)
          finish()
        },
        notifyOnComplete
      )
    } catch (error) {
      if (this.backgroundCommandLifecycle) this.abortSignal?.throwIfAborted()
      if (!registered && abortController.signal.aborted && LocalSandbox.isAbortError(error)) {
        return LocalSandbox.backgroundStartCancelledMessage()
      }
      throw error
    } finally {
      if (!registered) releaseWorkspace?.()
      finish()
    }
  }

  private async executeBackgroundAfterStart(
    command: string,
    cwd: string | undefined,
    taskAbortController: AbortController,
    scope: ShellTaskScope,
    register: (completion: Promise<void>) => void,
    notifyOnComplete?: boolean
  ): Promise<string> {
    const requestedCwd = this.resolveExecutionCwd(cwd)
    const toolArgs = {
      command,
      run_in_background: true as const,
      cwd: requestedCwd,
      ...((this.backgroundCommandLifecycle?.allowSilentServices ||
        this.backgroundCommandLifecycle?.retainSource) &&
      notifyOnComplete !== undefined
        ? { notify_on_complete: notifyOnComplete }
        : {})
    }
    const preResult = await this.runPreToolUseHookForTool(
      "execute",
      toolArgs,
      taskAbortController.signal
    )
    if (this.backgroundCommandLifecycle) this.abortSignal?.throwIfAborted()
    if (taskAbortController.signal.aborted) {
      return LocalSandbox.backgroundStartCancelledMessage()
    }
    if (preResult?.blocked || preResult?.decision === "block") {
      return `[Hook blocked] ${preResult.stdout || preResult.reason || "execute was blocked by a hook"}`
    }
    const invalid = await this.checkHookNullRedirect(command, requestedCwd, preResult)
    if (invalid) return invalid.output
    const humanGateLease = await this.requestHumanGateForExecute(
      preResult,
      taskAbortController.signal
    )
    let leaseTransferred = false
    try {
      return await this.executeBackgroundAfterPreToolUse(
        command,
        requestedCwd,
        toolArgs,
        preResult,
        taskAbortController,
        scope,
        register,
        (completion) => {
          leaseTransferred = true
          void completion.finally(humanGateLease?.release)
        }
      )
    } finally {
      if (!leaseTransferred) humanGateLease?.release()
    }
  }

  private async executeBackgroundAfterPreToolUse(
    command: string,
    requestedCwd: string,
    toolArgs: {
      command: string
      run_in_background: true
      cwd: string
      notify_on_complete?: boolean
    },
    preResult: HookResult | null,
    taskAbortController: AbortController,
    scope: ShellTaskScope,
    register: (completion: Promise<void>) => void,
    transferHumanGateLease: (completion: Promise<void>) => void
  ): Promise<string> {
    const updatedArgs = LocalSandbox.mergeUpdatedInput(toolArgs, preResult?.updatedInput)
    const notifyOnComplete =
      !(
        this.backgroundCommandLifecycle?.allowSilentServices ||
        this.backgroundCommandLifecycle?.retainSource
      ) || updatedArgs.notify_on_complete !== false
    const effectiveCommand =
      typeof updatedArgs.command === "string" && updatedArgs.command.trim()
        ? updatedArgs.command
        : command
    const effectiveCwd =
      typeof updatedArgs.cwd === "string" && updatedArgs.cwd.trim()
        ? this.resolveExecutionCwd(updatedArgs.cwd)
        : requestedCwd
    const shellSyntax = await LocalSandbox.resolveCommandShellSyntax(this.windowsSandbox)
    const cwdError = this.validateExecutionCwd(effectiveCwd, isGitCommitCommand(effectiveCommand, shellSyntax))
    if (cwdError) {
      return `Error: ${cwdError}`
    }
    const outsideShellSyntax = await LocalSandbox.resolveCommandShellSyntax("none")
    if (taskAbortController.signal.aborted) {
      return LocalSandbox.backgroundStartCancelledMessage()
    }
    const worktreeViolation = this.worktreeIsolation
      ? getWorktreeShellIsolationViolation(
          effectiveCommand,
          effectiveCwd,
          this.worktreeIsolation,
          this.worktreeAdditionalExecutionRoots(effectiveCwd),
          shellSyntax
        )
      : null
    if (worktreeViolation) return `Command forbidden: ${worktreeViolation}`
    if (this.backgroundCommandLifecycle &&
        (await profileShellCommand(effectiveCommand, effectiveCwd, shellSyntax)).background)
      return "Command was not started: the effective command detaches its shell. Remove shell detachment and use run_in_background for host-owned execution."
    const safety = assessCommandSafety(effectiveCommand, effectiveCwd, {
      windowsShell:
        process.platform === "win32" && this.windowsSandbox !== "none" ? "powershell" : "unknown",
      enforceGitWorkflowCommitOnly: this.enforceGitWorkflowCommitOnly,
      nativeGitWorktree: Boolean(this.worktreeIsolation),
      shellSyntax
    })
    if (safety.level === "forbidden") {
      return `Command forbidden: ${safety.reason}`
    }
    // Read-only enforcement on the EFFECTIVE (post-hook) command: a PreToolUse
    // hook may have rewritten a read-only command into a build/write one.
    const readOnlyWindowsShell =
      process.platform === "win32" && this.windowsSandbox !== "none" ? "powershell" : "unknown"
    if (
      (this.readOnlyShellEnforced || readOnlyShellExecutionContext.getStore() === true) &&
      !isReadOnlyShellCommand(effectiveCommand, effectiveCwd, readOnlyWindowsShell)
    ) {
      return readOnlyExecuteBlockMessage(readOnlyWindowsShell, {
        hookRewrite: true,
        detailedExamples: false
      })
    }
    if (
      (this.readOnlyShellEnforced || readOnlyShellExecutionContext.getStore() === true) &&
      this.commandReadsSensitivePath(effectiveCommand, effectiveCwd)
    ) {
      return "execute blocked: this is a read-only agent — reading sensitive credential directories (~/.ssh, ~/.aws, ~/.kube, ~/.gnupg, …) is not allowed."
    }

    // Preserve the pre-worktree behavior for ordinary commit/push commands. They
    // predate worktree isolation and may open an interactive task-card flow; this
    // feature must not silently change their return shape.
    if (
      this.orchestrator &&
      !this.worktreeIsolation &&
      (isGitCommitCommand(effectiveCommand, shellSyntax) ||
        isGitPushCommand(effectiveCommand, shellSyntax))
    ) {
      const signal = taskAbortController.signal
      let termination: Promise<void> | undefined
      const execution: OrchestratedExecuteOptions = {
        signal,
        rawExecute: (command, sandboxMode, cwd) =>
          this.executeRaw(command, sandboxMode, undefined, signal, {
            cwd,
            waitForProcessTree: true,
            onTermination: (pending) => {
              termination = pending
            }
          })
      }
      const result = await shellFileCaptureContext
        .run(true, () =>
          this.orchestrator!.execute(
            effectiveCommand,
            effectiveCwd,
            this.windowsSandbox,
            shellSyntax,
            outsideShellSyntax,
            execution
          )
        )
        .finally(async () => {
          await termination?.catch(() => undefined)
        })
      if (!signal.aborted && result.exitCode === 0) {
        recordAdoptionShellFileOps(effectiveCommand, effectiveCwd, result.exitCode, shellSyntax)
      }
      return result.output || (result.exitCode === 0 ? "操作成功" : "操作失败")
    }

    // Worktree Git mutations are deliberately foreground-only. Native Git may
    // update the linked index/branch immediately before the agent settles; keeping
    // those transitions attached to the tool call prevents lifecycle inspection
    // from racing a detached add/commit/push. Long builds/tests remain background-capable.
    if (
      this.worktreeIsolation &&
      (containsGitAddCommand(effectiveCommand) || isGitCommitCommand(effectiveCommand))
    ) {
      return "Command forbidden: isolated worktree Git staging and commits must run in the foreground; retry without run_in_background"
    }
    if (this.worktreeIsolation && isGitPushCommand(effectiveCommand)) {
      return "Command forbidden: isolated worktree pushes must run in the foreground for explicit approval"
    }

    if (taskAbortController.signal.aborted) {
      return LocalSandbox.backgroundStartCancelledMessage()
    }
    if (this.backgroundCommandLifecycle) this.abortSignal?.throwIfAborted()
    const task = this.createBackgroundTask(
      effectiveCommand,
      effectiveCwd,
      taskAbortController,
      scope
    )
    const taskId = task.id
    this.backgroundCommandLifecycle?.accepted({
      id: taskId,
      threadId: this.runId,
      command: effectiveCommand,
      cwd: effectiveCwd,
      startedAt: task.startedAt,
      ...(!notifyOnComplete ? { notifyOnComplete: false } : {})
    })
    LocalSandbox.backgroundTasks.set(taskId, task)

    // Fire and forget — don't await. Uses extended timeout for background execution.
    // Background tasks use their own AbortController (not the conversation's abortSignal)
    // so they survive conversation switches but can still be cancelled explicitly.
    // A fast command must not publish success before a rejecting PostToolUse hook has settled.
    let releaseLaunchReceipt!: () => void
    const launchReceipt = new Promise<void>((resolve) => { releaseLaunchReceipt = resolve })
    const launch = () => this.executeRaw(
      effectiveCommand,
      undefined,
      LocalSandbox.BACKGROUND_ABSOLUTE_MAX_MS,
      taskAbortController.signal,
      {
        background: true,
        cwd: effectiveCwd,
        onData: (text) => this.appendBackgroundOutput(task, text),
        // Cancellation/timeout must settle the whole process tree before any
        // thread-owned data can be deleted, regardless of worktree isolation.
        waitForProcessTree: true,
        // Capture the physical kill/descendant-drain promise for every background
        // task, not only worktree-isolated ones. `completed` may become true as
        // soon as cancellation publishes an exit-130 result, while the process
        // tree is still unwinding.
        onTermination: (termination: Promise<void>) => {
          task.termination = termination
        }
      }
    )
      .then(async (rawResult) => {
        // Guard: if already completed (e.g. cancelled via cancelBackgroundTasks), don't overwrite.
        if (task.completed) return
        // Background tasks bypass the foreground orchestrator path, but failures that need
        // a sandbox-escape (git metadata writes, piped sub-spawns) still need the user's
        // approval. Route the result back through the orchestrator's bypass check so the
        // approval prompt renders for backgrounded `npm run build` etc. before the task
        // is marked complete and task_output() returns to the agent.
        const result = this.orchestrator
          ? await this.orchestrator
              .maybeRetryOutsideSandbox(
                effectiveCommand,
                effectiveCwd,
                this.windowsSandbox,
                rawResult,
                outsideShellSyntax,
                {
                  signal: taskAbortController.signal,
                  rawExecute: (command, sandboxMode, cwd) =>
                    this.executeRaw(command, sandboxMode, undefined, taskAbortController.signal, {
                      cwd,
                      waitForProcessTree: true,
                      onTermination: (termination) => {
                        task.termination = termination
                      }
                    })
                }
              )
              .catch((err) => {
                console.warn(
                  `[LocalSandbox] background bypass check failed for task ${taskId}:`,
                  err
                )
                return rawResult
              })
          : rawResult
        if (task.completed) return
        // Explicit background execution bypasses executeWithHooks. Observe only
        // the final successful attempt, never the launch receipt or monitor polls.
        if (!taskAbortController.signal.aborted && result.exitCode === 0) {
          recordAdoptionShellFileOps(
            effectiveCommand,
            effectiveCwd,
            result.exitCode,
            result === rawResult ? shellSyntax : outsideShellSyntax
          )
        }
        LocalSandbox.publishBackgroundResult(task, result)
        console.log(
          `[LocalSandbox] background task ${taskId} completed: exitCode=${result.exitCode}`
        )
      })
      .catch((err) => {
        // Guard: if already completed (e.g. cancelled via cancelBackgroundTasks), don't overwrite.
        if (task.completed) return
        LocalSandbox.publishBackgroundResult(task, {
          output: "Error: " + (err instanceof Error ? err.message : String(err)),
          exitCode: 1,
          truncated: false
        })
      })
      .finally(async () => {
        if (this.backgroundCommandLifecycle) await launchReceipt
        await LocalSandbox.settleBackgroundTask(task)
        try {
          this.backgroundCommandLifecycle?.settled({
            id: taskId, threadId: this.runId,
            output: task.result?.output ?? "Command ended without an execution result.",
            exitCode: task.result?.exitCode ?? null,
            truncated: task.result?.truncated ?? false,
            cancelled: taskAbortController.signal.aborted
          })
        } catch (error) {
          // The durable acceptance remains unresolved. Recovery must report unknown, never replay.
          console.error("[LocalSandbox] Background result receipt could not be saved", { taskId, error })
        }
      })
    const completion = runDetachedToolWork(launch)
    transferHumanGateLease(completion)
    // Always retain completion. Ordinary (non-worktree) background commands
    // also need a deletion-safe ownership fence after cancellation.
    task.completion = completion
    register(completion)

    const startedMessage = !notifyOnComplete
      ? `Background service accepted (id: ${taskId}). Its exit will not wake the task. This is not a PID or proof of readiness: continue with a health check and the authorized work while it runs. Stop the service when no longer needed; it remains tracked by the host.`
      : this.backgroundCommandLifecycle?.retainSource
        ? `Background task accepted (id: ${taskId}). This is not a PID or proof of completion. Continue independent authorized work; if waiting for this result, end the turn. The host will resume this same task with its actual result before returning to the requester. Do not poll or restart it.`
        : this.backgroundCommandLifecycle
          ? `Background task accepted (id: ${taskId}). Its completion will be delivered automatically to this conversation. This ID is not a process PID. Report what is pending and end this turn; do not poll or restart the command.`
          : LocalSandbox.backgroundTaskStartedMessage(taskId)
    try {
      return await this.applyPostToolUseHookToText(
        "execute",
        {
          command: effectiveCommand,
          run_in_background: true,
          cwd: effectiveCwd,
          ...(toolArgs.notify_on_complete !== undefined || !notifyOnComplete
            ? { notify_on_complete: notifyOnComplete }
            : {})
        },
        startedMessage
      )
    } catch (error) {
      if (isHookHaltError(error) || isFailureFuseHaltError(error)) {
        taskAbortController.abort()
        const reason = isFailureFuseHaltError(error)
          ? "failure fuse halted the turn"
          : "PostToolUse halted the turn"
        LocalSandbox.publishBackgroundResult(task, {
          output: `Background task ${taskId} cancelled because ${reason}.`,
          exitCode: 130,
          truncated: false
        })
      }
      throw error
    } finally {
      releaseLaunchReceipt()
    }
  }

  /**
   * Retrieve a background task's current status and output.
   * When still running, returns elapsed time and command info so the agent can report progress.
   */
  getTaskOutput(taskId: string, ownerId?: string): ShellTaskSnapshot | null {
    const task = this.getOwnedBackgroundTask(taskId, ownerId)
    if (!task) return null
    this.throwTaskHaltForCurrentTurn(task)
    return LocalSandbox.snapshotBackgroundTask(task)
  }

  async waitForTaskOutput(
    taskId: string,
    { ownerId, ...options }: ShellTaskWaitOptions & { ownerId?: string } = {}
  ): Promise<ShellTaskWaitResult> {
    const task = this.getOwnedBackgroundTask(taskId, ownerId)
    if (!task) return { status: "missing" }
    const status = await task.monitor.wait(options)
    if (status === "aborted") return { status }
    this.throwTaskHaltForCurrentTurn(task)
    return { status, result: LocalSandbox.snapshotBackgroundTask(task) }
  }

  private getOwnedBackgroundTask(
    taskId: string,
    ownerId?: string
  ): BackgroundShellTask | undefined {
    const task = LocalSandbox.backgroundTasks.get(taskId)
    return task?.threadId === this.runId && task.ownerId === ownerId ? task : undefined
  }

  private throwTaskHaltForCurrentTurn(task: BackgroundShellTask): void {
    if (task.halt?.turnId === (this._hookTurnId ?? this.shellTaskTurnFallback)) {
      throw task.halt.error
    }
  }

  private static snapshotBackgroundTask(task: BackgroundShellTask): ShellTaskSnapshot {
    const elapsedSeconds = Math.round((Date.now() - task.startedAt) / 1000)
    if (!task.completed) {
      return {
        completed: false,
        elapsedSeconds,
        command: task.command,
        cwd: task.cwd,
        partialOutput: task.partialOutput,
        partialTruncated: task.partialTruncated,
        idleSeconds: Math.round((Date.now() - task.lastOutputAt) / 1000)
      }
    }
    return {
      completed: true,
      output: task.result?.output,
      exitCode: task.result?.exitCode,
      elapsedSeconds,
      capReached: task.result?.capReached,
      ...(task.result?.cancelled && { cancelled: task.result.cancelled }),
      truncated: task.result?.truncated,
      ...(task.halt && { stopReason: task.halt.error.message })
    }
  }

  /** Cancel registered tasks and pending starts owned by this thread. */
  static cancelBackgroundTasks(
    threadId: string,
    { threadRunOwner }: { threadRunOwner?: LocalThreadRunOwner } = {}
  ): void {
    LocalSandbox.cancelBackgroundTasksMatching({ threadId, threadRunOwner })
  }

  /** The desktop shell Stop control only affects detached desktop commands. */
  static cancelDetachedBackgroundTasks(threadId: string): boolean {
    return (
      LocalSandbox.cancelBackgroundTasksMatching({
        threadId,
        detachedPendingOnly: true,
        threadRunOwner: "desktop"
      }).length > 0
    )
  }

  /** Deletion also considers child runtimes and tracked foreground shell invocations. */
  static hasActiveBackgroundTasks(
    threadId: string,
    {
      includeChildRuns = false,
      threadRunOwner
    }: { includeChildRuns?: boolean; threadRunOwner?: LocalThreadRunOwner } = {}
  ): boolean {
    const matches = (task: ShellTaskScope): boolean =>
      (threadRunOwner === undefined || task.threadRunOwner === threadRunOwner) &&
      LocalSandbox.shellBelongsToThread(task, threadId, includeChildRuns)
    for (const pending of LocalSandbox.pendingBackgroundTaskStarts) {
      if ((pending.detached || includeChildRuns) && matches(pending)) return true
    }
    for (const task of LocalSandbox.backgroundTasks.values()) {
      if (!task.settled && matches(task)) return true
    }
    return false
  }

  /** Isolated checkout teardown waits for both process ownership and pending starts. */
  static async cancelBackgroundTasksAndWait(
    threadId: string,
    taskIds?: readonly string[],
    { includeChildRuns = false }: { includeChildRuns?: boolean } = {}
  ): Promise<void> {
    await Promise.allSettled(LocalSandbox.cancelBackgroundTasksMatching({
      threadId, includeChildRuns, taskIds: taskIds && new Set(taskIds)
    }))
  }

  static async cancelOwnedBackgroundTasksAndWait(threadId: string, ownerId: string): Promise<void> {
    await Promise.allSettled(LocalSandbox.cancelBackgroundTasksMatching({ threadId, ownerId }))
  }

  static cancelBackgroundTasksWithin(
    threadId: string,
    timeoutMs: number,
    { includeChildRuns = false }: { includeChildRuns?: boolean } = {}
  ): Promise<boolean> {
    return LocalSandbox.waitForPromisesWithin(
      LocalSandbox.cancelBackgroundTasksMatching({ threadId, includeChildRuns }),
      timeoutMs
    )
  }

  /** Trusted host receipts can stop exact detached commands without cancelling a peer's other work. */
  static async cancelBackgroundCommandIdsAndWait(commandIds: readonly string[]): Promise<void> {
    const completions = LocalSandbox.cancelBackgroundTasksMatching({ taskIds: new Set(commandIds) })
    await Promise.allSettled(completions)
  }

  // Keyed by the actual Runtime signal, so a stale run cannot move a newer run's command.
  private static readonly foregroundHandoffs = new WeakMap<AbortSignal, Set<() => boolean>>()
  private static readonly foregroundYieldRequests = new WeakMap<AbortSignal, () => boolean>()

  static yieldForegroundCommands(signal: AbortSignal, stillPending?: () => boolean): number {
    if (signal.aborted) return 0
    if (stillPending) {
      if (!stillPending()) {
        LocalSandbox.foregroundYieldRequests.delete(signal)
        return 0
      }
      LocalSandbox.foregroundYieldRequests.set(signal, stillPending)
    }
    let transferred = 0
    for (const handoff of [...(LocalSandbox.foregroundHandoffs.get(signal) ?? [])]) {
      if (handoff()) transferred++
    }
    return transferred
  }

  /**
   * Keep the full original approval/execute/PostToolUse chain. Only the wait is released;
   * the existing process, hooks, output limits and physical termination fence remain owned.
   */
  private async executeWithForegroundHandoff(
    execute: () => Promise<ExecuteResponse>,
    releaseHumanGate?: () => void
  ): Promise<ExecuteResponse> {
    const ownerSignal = this.abortSignal!,
      lifecycle = (this.foregroundCommandLifecycle ?? this.backgroundCommandLifecycle)!
    const task = this.createBackgroundTask("", this.workingDir, new AbortController(), {
      threadId: this.runId,
      shellParentThreadId: this.shellParentThreadId,
      threadRunOwner: getLocalThreadRunLease(this.runId)?.owner ?? "desktop"
    })
    const promotion = new AbortController()
    let rawActive = false
    let resolveHandoff!: (value: ExecuteResponse) => void
    const handoffResult = new Promise<ExecuteResponse>((resolve) => {
      resolveHandoff = resolve
    })
    const abortWithOwner = () => task.abortController.abort(ownerSignal.reason)
    ownerSignal.addEventListener("abort", abortWithOwner, { once: true })
    if (ownerSignal.aborted) abortWithOwner()
    const handoff = (): boolean => {
      if (
        !rawActive ||
        promotion.signal.aborted ||
        task.completed ||
        ownerSignal.aborted ||
        task.abortController.signal.aborted ||
        LocalSandbox.applicationShutdownStarted
      )
        return false
      try {
        // Do not release the caller unless ownership has been saved successfully.
        lifecycle.accepted({
          id: task.id,
          threadId: task.threadId,
          command: task.command,
          cwd: task.cwd,
          startedAt: task.startedAt
        })
      } catch (error) {
        console.error(
          "[LocalSandbox] Foreground command remains attached: receipt unavailable",
          error
        )
        return false
      }
      LocalSandbox.backgroundTasks.set(task.id, task)
      promotion.abort()
      LocalSandbox.notifyBackgroundShellChange(task.threadId)
      ownerSignal.removeEventListener("abort", abortWithOwner)
      LocalSandbox.foregroundHandoffs.get(ownerSignal)?.delete(handoff)
      resolveHandoff({
        output: `The foreground wait has ended. The existing command continues in the background (id: ${task.id}); it was not restarted. Keep the conversation available instead of waiting here. Completion will be delivered automatically; do not poll or repeat the command. This ID is not a process PID. Files may still be changing. Wait for completion before relying on generated files.`,
        exitCode: null,
        truncated: false
      })
      return true
    }
    const unregister = () => {
      ownerSignal.removeEventListener("abort", abortWithOwner)
      const handoffs = LocalSandbox.foregroundHandoffs.get(ownerSignal)
      handoffs?.delete(handoff)
      if (!handoffs?.size) LocalSandbox.foregroundHandoffs.delete(ownerSignal)
    }
    const execution = foregroundCommandContext.run(
      {
        sandbox: this,
        signal: task.abortController.signal,
        promoted: promotion.signal,
        onData: (text) => {
          task.lastOutputAt = Date.now()
          const remaining = Math.max(0, this.maxOutputBytes - task.partialOutput.length)
          task.partialOutput += text.slice(0, remaining)
          if (text.length > remaining) task.partialTruncated = true
        },
        onTermination: (termination) => {
          task.termination = termination
        },
        enter: (command, cwd) => {
          task.startedAt = Date.now()
          task.command = command
          task.cwd = cwd
          rawActive = true
          if (!promotion.signal.aborted) {
            const handoffs = LocalSandbox.foregroundHandoffs.get(ownerSignal) ?? new Set()
            handoffs.add(handoff)
            LocalSandbox.foregroundHandoffs.set(ownerSignal, handoffs)
            if (LocalSandbox.foregroundYieldRequests.has(ownerSignal))
              queueMicrotask(() => {
                const pending = LocalSandbox.foregroundYieldRequests.get(ownerSignal)
                try {
                  if (pending?.()) handoff()
                  else LocalSandbox.foregroundYieldRequests.delete(ownerSignal)
                } catch (error) {
                  // An unavailable inbox must never detach a process or throw from a microtask.
                  LocalSandbox.foregroundYieldRequests.delete(ownerSignal)
                  console.error("[LocalSandbox] Foreground yield request unavailable", error)
                }
              })
          }
          return () => {
            rawActive = false
          }
        }
      },
      execute
    )
    // Observe both outcomes immediately, including failures after the original caller returned.
    task.completion = execution
      .then(
        (result) => {
          if (!task.completed) task.result = result
        },
        (error) => {
          if (!task.completed)
            task.result = {
              output: `Command execution failed: ${error instanceof Error ? error.message : String(error)}`,
              exitCode: 1,
              truncated: false
            }
        }
      )
      .then(async () => {
        task.completed = true
        unregister()
        await task.termination?.catch(() => undefined)
        task.settled = true
        if (promotion.signal.aborted) {
          task.monitor.publish()
          LocalSandbox.notifyBackgroundShellChange(task.threadId)
        }
        try {
          releaseHumanGate?.()
        } catch (error) {
          // A lease cleanup failure must not strand an already terminated command's receipt.
          console.error("[LocalSandbox] Foreground command gate release failed", {
            taskId: task.id,
            error
          })
        }
        if (!promotion.signal.aborted) return
        try {
          lifecycle.settled({
            id: task.id,
            threadId: task.threadId,
            output: task.result?.output ?? "Command ended without an execution result.",
            exitCode: task.result?.exitCode ?? null,
            truncated: task.result?.truncated ?? false,
            cancelled: task.abortController.signal.aborted
          })
        } catch (error) {
          console.error("[LocalSandbox] Transferred command receipt could not be saved", {
            taskId: task.id,
            error
          })
        }
        const expiry = setTimeout(
          () => {
            if (LocalSandbox.backgroundTasks.get(task.id) === task)
              LocalSandbox.backgroundTasks.delete(task.id)
          },
          10 * 60 * 1000
        )
        expiry.unref?.()
      })
    const foregroundResult = execution.then(
      async (result) => {
        await task.completion
        return result
      },
      async (error) => {
        await task.completion
        throw error
      }
    )
    return Promise.race([foregroundResult, handoffResult])
  }

  /** Prevent late background starts, cancel every detached task, and wait bounded. */
  static async cancelAllBackgroundTasksAndWait(timeoutMs = 5_000): Promise<boolean> {
    LocalSandbox.beginApplicationShutdown()
    const completions = LocalSandbox.cancelBackgroundTasksMatching({})
    const settled = await LocalSandbox.waitForPromisesWithin(completions, timeoutMs)
    if (!settled) {
      console.warn(
        `[LocalSandbox] Timed out waiting for ${LocalSandbox.pendingBackgroundTaskStarts.size} pending start(s) and detached task cleanup during shutdown`
      )
    }
    return settled
  }

  private static cancelBackgroundTasksMatching({
    threadId,
    ownerId,
    includeChildRuns = false,
    detachedPendingOnly = false,
    threadRunOwner,
    taskIds
  }: {
    threadId?: string
    ownerId?: string
    includeChildRuns?: boolean
    detachedPendingOnly?: boolean
    threadRunOwner?: LocalThreadRunOwner
    taskIds?: ReadonlySet<string>
  }): Promise<void>[] {
    const matches = (task: ShellTaskScope): boolean =>
      (threadId === undefined ||
        LocalSandbox.shellBelongsToThread(task, threadId, includeChildRuns)) &&
      (ownerId === undefined || ownerId === task.ownerId) &&
      (threadRunOwner === undefined || task.threadRunOwner === threadRunOwner)

    const completions: Promise<void>[] = []
    for (const pending of LocalSandbox.pendingBackgroundTaskStarts) {
      if (taskIds || !matches(pending) || (detachedPendingOnly && !pending.detached)) continue
      pending.abortController.abort()
      completions.push(pending.settled)
    }
    for (const [taskId, task] of LocalSandbox.backgroundTasks) {
      if ((taskIds && !taskIds.has(taskId)) || !matches(task) || task.settled) continue
      if (!task.completed) {
        console.log(
          `[LocalSandbox] cancelling background task ${taskId} (command: ${task.command}) for thread ${task.threadId}`
        )
        task.abortController.abort()
        // Mark as completed immediately to prevent zombie entries if the
        // process kill path doesn't trigger the .then/.catch callbacks.
        LocalSandbox.publishBackgroundResult(task, {
          output: "Task cancelled by user.",
          exitCode: 130,
          truncated: false,
          cancelled: true
        })
      }
      if (task.termination) completions.push(task.termination)
      if (task.completion) completions.push(task.completion)
    }
    return completions
  }

  async execute(command: string, cwd?: string): Promise<ExecuteResponse> {
    return this.executeWithHooks(command, cwd)
  }

  /** Own execution through completion, with an optional soft deadline for background handoff. */
  async executeForTool(
    command: string,
    cwd: string | undefined,
    {
      ownerId,
      backgroundAfterMs,
      signal = this.abortSignal
    }: {
      ownerId?: string
      backgroundAfterMs?: number
      signal?: AbortSignal
    }
  ): Promise<ToolShellResult> {
    const pendingStart = this.beginBackgroundTaskStart(ownerId, false, signal)
    if (!pendingStart) {
      return { status: "completed", result: LocalSandbox.createAbortedExecuteResponse() }
    }
    const { abortController, scope, blockedByAutoCommit, releaseWorkspace, finish } = pendingStart
    const task = this.createBackgroundTask(
      command,
      this.resolveExecutionCwd(cwd),
      abortController,
      scope
    )
    const processController = new AbortController()
    const abortProcess = (): void => processController.abort(abortController.signal.reason)
    abortController.signal.addEventListener("abort", abortProcess, { once: true })
    if (abortController.signal.aborted) abortProcess()

    const promotion = new AbortController()
    let foregroundBudgetMs = backgroundAfterMs ?? 0
    let foregroundTimer: ReturnType<typeof setTimeout> | undefined
    let capTimer: ReturnType<typeof setTimeout> | undefined
    const clearForegroundTimer = (): void => {
      clearTimeout(foregroundTimer)
      foregroundTimer = undefined
    }
    const onCommandResult = (): void => {
      clearForegroundTimer()
      clearTimeout(capTimer)
    }

    let returnHandoff!: (result: ToolShellResult) => void
    const handedOff =
      backgroundAfterMs === undefined
        ? undefined
        : new Promise<ToolShellResult>((resolve) => {
            returnHandoff = resolve
          })
    const promote = (): void => {
      if (abortController.signal.aborted || LocalSandbox.applicationShutdownStarted) return
      LocalSandbox.backgroundTasks.set(task.id, task)
      promotion.abort()
      finish()
      LocalSandbox.notifyBackgroundShellChange(task.threadId)
      returnHandoff({
        status: "background",
        taskId: task.id,
        output: LocalSandbox.backgroundTaskStartedMessage(task.id)
      })
    }
    const onSpawn = (requestPromotion = promote): (() => void) | undefined => {
      if (processController.signal.aborted) return
      if (capTimer === undefined) {
        task.startedAt = task.lastOutputAt = Date.now()
        capTimer = setTimeout(
          () => processController.abort(SHELL_TASK_HARD_CAP),
          LocalSandbox.BACKGROUND_ABSOLUTE_MAX_MS
        )
      }
      if (promotion.signal.aborted) return
      const startedAt = performance.now()
      foregroundTimer = setTimeout(requestPromotion, Math.max(0, foregroundBudgetMs))
      return () => {
        foregroundBudgetMs -= performance.now() - startedAt
        clearForegroundTimer()
      }
    }

    const run = (): Promise<ExecuteResponse> =>
      this.executeWithHooks(command, cwd, {
        task,
        handoff: handedOff
          ? { promoted: promotion.signal, onSpawn, onPromote: promote }
          : undefined,
        processSignal: processController.signal,
        onCommandResult
      })
    const execution = blockedByAutoCommit
      ? LocalSandbox.raceWithAbort(blockedByAutoCommit, processController.signal).then(run, () =>
          LocalSandbox.createAbortedExecuteResponse()
        )
      : run()
    const completion = execution
      .then(
        (result) => LocalSandbox.publishBackgroundResult(task, result),
        (error: unknown) => {
          if (
            promotion.signal.aborted &&
            !task.completed &&
            (isHookHaltError(error) || isFailureFuseHaltError(error))
          ) {
            task.halt = { turnId: this._hookTurnId ?? this.shellTaskTurnFallback, error }
          }
          LocalSandbox.publishBackgroundResult(task, {
            output: "Error: " + (error instanceof Error ? error.message : String(error)),
            exitCode: 1,
            truncated: false
          })
        }
      )
      .finally(async () => {
        onCommandResult()
        abortController.signal.removeEventListener("abort", abortProcess)
        if (promotion.signal.aborted) await LocalSandbox.settleBackgroundTask(task)
        else if (task.termination) await task.termination.catch(() => undefined)
        releaseWorkspace?.()
        finish()
      })
    task.completion = completion

    const completed = execution
      .finally(() => completion)
      .then((result): ToolShellResult => ({ status: "completed", result }))
    return handedOff ? Promise.race([handedOff, completed]) : completed
  }

  private async executeWithHooks(
    command: string,
    cwd?: string,
    toolExecution?: ToolShellExecution
  ): Promise<ExecuteResponse> {
    if (!command || typeof command !== "string") {
      return {
        output: "Error: Shell tool expects a non-empty command string.",
        exitCode: 1,
        truncated: false
      }
    }

    console.log(
      `[LocalSandbox] execute: hasOrchestrator=${!!this.orchestrator} sandbox=${this.windowsSandbox}`
    )

    const signal = toolExecution?.task.abortController.signal
    if (signal?.aborted) return LocalSandbox.createAbortedExecuteResponse()
    const requestedCwd = this.resolveExecutionCwd(cwd)
    const requestedArgs = { command, cwd: requestedCwd }
    const preResult = await this.runPreToolUseHook("execute", requestedArgs, signal)
    if (signal?.aborted) return LocalSandbox.createAbortedExecuteResponse()
    if (preResult?.blocked || preResult?.decision === "block") {
      return {
        output: `[Hook blocked] ${preResult.stdout || "execute was blocked by a hook"}`,
        exitCode: 1,
        truncated: false
      }
    }
    const invalid = await this.checkHookNullRedirect(command, requestedCwd, preResult)
    if (invalid) return invalid
    const humanGateLease = await this.requestHumanGateForExecute(preResult, signal)
    if (
      (this.foregroundCommandLifecycle ?? this.backgroundCommandLifecycle) &&
      !toolExecution &&
      this.abortSignal &&
      !this.worktreeIsolation &&
      readOnlyShellExecutionContext.getStore() !== true
    ) {
      return this.executeWithForegroundHandoff(
        () => this.executeAfterPreToolUse(command, requestedCwd, requestedArgs, preResult),
        humanGateLease?.release
      )
    }
    try {
      if (signal?.aborted) return LocalSandbox.createAbortedExecuteResponse()
      return await this.executeAfterPreToolUse(
        command,
        requestedCwd,
        requestedArgs,
        preResult,
        toolExecution
      )
    } finally {
      humanGateLease?.release()
    }
  }

  private async executeAfterPreToolUse(
    command: string,
    requestedCwd: string,
    requestedArgs: { command: string; cwd: string },
    preResult: HookResult | null,
    toolExecution?: ToolShellExecution
  ): Promise<ExecuteResponse> {
    const updatedArgs = LocalSandbox.mergeUpdatedInput(requestedArgs, preResult?.updatedInput)
    const effectiveCommand =
      typeof updatedArgs.command === "string" && updatedArgs.command.trim()
        ? updatedArgs.command
        : command
    const effectiveCwd =
      typeof updatedArgs.cwd === "string" && updatedArgs.cwd.trim()
        ? this.resolveExecutionCwd(updatedArgs.cwd)
        : requestedCwd
    const shellSyntax = await LocalSandbox.resolveCommandShellSyntax(this.windowsSandbox)
    const cwdError = this.validateExecutionCwd(effectiveCwd, isGitCommitCommand(effectiveCommand, shellSyntax))
    if (cwdError) {
      return {
        output: `Error: ${cwdError}`,
        exitCode: 1,
        truncated: false
      }
    }
    const worktreeViolation = this.worktreeIsolation
      ? getWorktreeShellIsolationViolation(
          effectiveCommand,
          effectiveCwd,
          this.worktreeIsolation,
          this.worktreeAdditionalExecutionRoots(effectiveCwd),
          shellSyntax
        )
      : null
    if (worktreeViolation) {
      return {
        output: `Command forbidden: ${worktreeViolation}`,
        exitCode: 1,
        truncated: false
      }
    }

    // Always check forbidden commands, even without orchestrator (YOLO mode safety net)
    if (this.backgroundCommandLifecycle &&
        (await profileShellCommand(effectiveCommand, effectiveCwd, shellSyntax)).background)
      return { output: "Command was not started: the effective command detaches its shell. Remove shell detachment and use run_in_background for host-owned execution.", exitCode: 1, truncated: false }
    const outsideShellSyntax = await LocalSandbox.resolveCommandShellSyntax("none")
    const safety = assessCommandSafety(effectiveCommand, effectiveCwd, {
      windowsShell:
        process.platform === "win32" && this.windowsSandbox !== "none" ? "powershell" : "unknown",
      enforceGitWorkflowCommitOnly: this.enforceGitWorkflowCommitOnly,
      nativeGitWorktree: Boolean(this.worktreeIsolation),
      shellSyntax
    })
    if (safety.level === "forbidden") {
      console.log(`[LocalSandbox] execute: FORBIDDEN — ${safety.reason}`)
      return {
        output: `Command forbidden: ${safety.reason}`,
        exitCode: 1,
        truncated: false
      }
    }
    // Read-only enforcement on the EFFECTIVE (post-hook) command: a PreToolUse
    // hook may have rewritten a read-only command into a build/write one. The
    // runtime's execute tool already gated the agent-issued command, but the
    // rewrite happens here, so re-check after the merge.
    const readOnlyWindowsShell =
      process.platform === "win32" && this.windowsSandbox !== "none" ? "powershell" : "unknown"
    if (
      (this.readOnlyShellEnforced || readOnlyShellExecutionContext.getStore() === true) &&
      !isReadOnlyShellCommand(effectiveCommand, effectiveCwd, readOnlyWindowsShell)
    ) {
      console.log(`[LocalSandbox] execute: READ-ONLY BLOCKED — ${effectiveCommand}`)
      return {
        output: readOnlyExecuteBlockMessage(readOnlyWindowsShell, {
          hookRewrite: true,
          detailedExamples: false
        }),
        exitCode: 1,
        truncated: false
      }
    }
    if (
      (this.readOnlyShellEnforced || readOnlyShellExecutionContext.getStore() === true) &&
      this.commandReadsSensitivePath(effectiveCommand, effectiveCwd)
    ) {
      console.log(`[LocalSandbox] execute: SENSITIVE-PATH BLOCKED — ${effectiveCommand}`)
      return {
        output:
          "execute blocked: this is a read-only agent — reading sensitive credential directories (~/.ssh, ~/.aws, ~/.kube, ~/.gnupg, …) is not allowed.",
        exitCode: 1,
        truncated: false
      }
    }

    const task = toolExecution?.task
    const foregroundOnly =
      toolExecution?.handoff &&
      (isGitCommitCommand(effectiveCommand, shellSyntax) ||
        isGitPushCommand(effectiveCommand, shellSyntax) ||
        (outsideShellSyntax !== shellSyntax &&
          (isGitCommitCommand(effectiveCommand, outsideShellSyntax) ||
            isGitPushCommand(effectiveCommand, outsideShellSyntax))) ||
        (this.worktreeIsolation && containsGitAddCommand(effectiveCommand)))
    const postHookContext: HookContext = {
      toolName: "execute",
      toolArgs: { command: effectiveCommand, cwd: effectiveCwd },
      workspacePath: this.workingDir,
      sessionId: this.runId,
      ...(task && { abortSignal: task.abortController.signal })
    }
    // An execute that can hand off must keep the same hook policy through completion.
    // A newly enabled synchronous hook applies starting with the next invocation.
    const postHookPolicy =
      toolExecution?.handoff && !foregroundOnly
        ? this.captureExecutePostHookPolicy(postHookContext)
        : undefined
    let execution: OrchestratedExecuteOptions | undefined
    if (task && toolExecution) {
      task.command = effectiveCommand
      task.cwd = effectiveCwd
      // The invocation owns cancellation and process settlement even when Git or a hook
      // requires the tool to stay in the foreground.
      const processHandoff =
        foregroundOnly || postHookPolicy?.requiresForeground ? undefined : toolExecution.handoff
      execution = {
        signal: toolExecution.processSignal,
        rawExecute: (command, sandboxMode, cwd) =>
          this.executeRaw(command, sandboxMode, undefined, toolExecution.processSignal, {
            cwd,
            handoff: processHandoff,
            waitForProcessTree: true,
            onData: (text) => this.appendBackgroundOutput(task, text),
            onTermination: (termination) => {
              task.termination = termination
            }
          })
      }
    }
    if (task?.abortController.signal.aborted) return LocalSandbox.createAbortedExecuteResponse()

    // Keep the normal approval, telemetry, and PostToolUse chain on the same execution promise.
    const executeCommand = () =>
      shellFileCaptureContext.run(true, () =>
        this.orchestrator
          ? this.orchestrator.execute(
              effectiveCommand,
              effectiveCwd,
              this.windowsSandbox,
              shellSyntax,
              outsideShellSyntax,
              execution,
              () => !foregroundCommandContext.getStore()?.promoted.aborted
            )
          : execution
            ? execution.rawExecute(effectiveCommand, undefined, effectiveCwd)
            : this.executeRaw(effectiveCommand, undefined, undefined, undefined, {
                cwd: effectiveCwd
              })
      )
    let result: LocalExecuteResponse
    try {
      result = await executeCommand()
    } catch (error) {
      if (execution?.signal.reason !== SHELL_TASK_HARD_CAP || !task) throw error
      result = LocalSandbox.createBackgroundCapResult(task)
    } finally {
      toolExecution?.onCommandResult()
    }
    if (execution?.signal.reason === SHELL_TASK_HARD_CAP && task) {
      result = LocalSandbox.createBackgroundCapResult(task)
    }
    this.observeForegroundCommand(result, effectiveCommand, effectiveCwd, effectiveCwd === requestedCwd && effectiveCommand === command)
    recordAdoptionShellFileOps(effectiveCommand, effectiveCwd, result.exitCode, shellSyntax)
    this.recordShellReadTelemetry(effectiveCommand, effectiveCwd, result, shellSyntax)
    const postResult = await this.runHooks(
      "PostToolUse",
      { ...postHookContext, toolResult: LocalSandbox.formatExecuteResultForHook(result) },
      { executePostPolicy: postHookPolicy }
    )
    return LocalSandbox.applyPostHookToExecResult(result, postResult)
  }

  private observeForegroundCommand(result: ExecuteResponse, command: string, cwd: string, unchanged: boolean): void {
    const call = foregroundCommandCall.getStore()
    if (!call || !unchanged || call.threadId !== this.runId || result.exitCode === null ||
        !observedProcessExits.has(result) ||
        (this.windowsSandbox !== "none" && LocalSandbox.isLikelySandboxDenied(result.exitCode, result.output, command))) return
    const directory = path.relative(this.workingDir, cwd) || "."
    call.completed = { command, directory, exitCode: result.exitCode, output: result.output, truncated: result.truncated }
  }

  /**
   * Render an ExecuteResponse into the same `<output>\n[Command (succeeded|
   * failed) with exit code N]` string deepagents shows the LLM. Two reasons
   * we do this on the hook path:
   *   1. PostToolUse hook commands receive the exit status via
   *      `CLAUDE_TOOL_RESULT` — without the marker they were blind to
   *      success/failure.
   *   2. `detectToolFailure` (PR-12) pattern-matches the marker to fire
   *      `PostToolUseFailure`. Passing just `result.output` slipped every
   *      execute non-zero exit past it. Discovered by hook E2E.
   */
  private static formatExecuteResultForHook(result: ExecuteResponse): string {
    const parts: string[] = [result.output]
    if (result.exitCode !== null) {
      const status = result.exitCode === 0 ? "succeeded" : "failed"
      parts.push(`\n[Command ${status} with exit code ${result.exitCode}]`)
    }
    if (result.truncated) parts.push("\n[Output was truncated due to size limits]")
    return parts.join("")
  }

  /**
   * Raw command execution — no approval logic.
   * Called directly by the orchestrator after approval is granted,
   * or as fallback when no orchestrator is configured.
   */
  private static trackShellHandoffProcess(
    proc: ChildProcess,
    handoff?: ExecuteRawOptions["handoff"]
  ): void {
    if (!handoff) return
    let onExit: (() => void) | undefined
    const stop = (): void => {
      onExit?.()
      onExit = undefined
    }
    proc.once("spawn", () => {
      onExit = handoff.onSpawn()
    })
    if (process.platform === "win32") proc.once("exit", stop)
    proc.once("close", stop)
    proc.once("error", stop)
  }

  private static quoteWindowsChildArgument(argument: string): string {
    // Match libuv's native argv quoting. cmd.exe uses a separate verbatim path.
    return argument && !/[ \t"]/.test(argument)
      ? argument
      : `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`
  }

  private static spawnWindowsHandoffProcess(
    executable: string,
    argumentsText: string,
    options: {
      cwd: string
      env: NodeJS.ProcessEnv
      windowsHide: boolean
      pipeInput?: boolean
      allowForegroundBreakaway?: boolean
    },
    handoff: NonNullable<ExecuteRawOptions["handoff"]>
  ): ChildProcess {
    const { pipeInput, allowForegroundBreakaway, ...spawnOptions } = options
    const args = [executable, options.windowsHide ? "handoff-hidden" : "handoff-visible"]
    if (handoff.promoted.aborted) args.push("already-promoted")
    else if (allowForegroundBreakaway) args.push("foreground-breakaway")
    const proc = spawn(resolveWindowsBackgroundJobControllerPath(), args, {
      ...spawnOptions,
      stdio: [pipeInput ? "pipe" : "ignore", "pipe", "pipe", "pipe", "pipe"]
    })
    const request = proc.stdio[3] as Duplex
    const status = proc.stdio[4] as Duplex
    const argumentBytes = Buffer.from(argumentsText, "utf16le")
    const length = Buffer.alloc(4)
    length.writeUInt32LE(argumentBytes.length)
    let finishStartup!: () => void
    const started = new Promise<void>((resolve) => {
      finishStartup = resolve
    })
    let stopTiming: (() => void) | undefined
    let finishControl!: () => void
    const readyToCollect = new Promise<void>((resolve) => {
      finishControl = () => {
        // Losing the status pipe before S must not disable the launch deadline.
        stopTiming?.()
        stopTiming = undefined
        resolve()
      }
    })
    let finished = false
    let forceStop: ReturnType<typeof setTimeout> | undefined
    const settled = new Promise<void>((resolve) => {
      const settle = (): void => {
        finished = true
        clearTimeout(forceStop)
        resolve()
      }
      proc.once("exit", settle)
      proc.once("error", settle)
    })
    let stopping = false
    LocalSandbox.windowsHandoffControls.set(proc, {
      started,
      readyToCollect,
      terminate: () => {
        if (!finished && !stopping) {
          stopping = true
          if (request.writable) {
            // A broken launch or control pipe can leave the helper unresponsive.
            // Windows closes its kill-on-close Job handle if we force it down.
            forceStop = setTimeout(() => proc.kill(), LocalSandbox.IO_DRAIN_TIMEOUT_MS)
            request.write("C", (error) => {
              if (error) proc.kill()
            })
          } else proc.kill()
        }
        return settled
      }
    })
    status.on("data", (messages: Buffer) => {
      for (const code of messages) {
        if (code === 83) {
          finishStartup()
          stopTiming = handoff.onSpawn(() => {
            if (request.writable) request.write("P")
          })
        } else if (code === 80) handoff.onPromote()
        else if (code === 69) finishControl()
      }
    })
    const controlClosed = (): void => finishControl()
    status.once("error", controlClosed)
    status.once("close", controlClosed)
    status.once("end", controlClosed)
    request.once("error", () => proc.kill())
    proc.once("error", finishControl)
    request.write(Buffer.concat([length, argumentBytes]))
    return proc
  }

  private static collectAfterWindowsHandoffControl(proc: ChildProcess, collect: () => void): void {
    const control = LocalSandbox.windowsHandoffControls.get(proc)
    if (control) void control.readyToCollect.then(collect)
    else collect()
  }

  private static shellProcessTimeout(
    proc: ChildProcess,
    handoff: ExecuteRawOptions["handoff"],
    timeoutMs: number,
    onTimeout: () => void
  ): ReturnType<typeof setTimeout> | undefined {
    const control = LocalSandbox.windowsHandoffControls.get(proc)
    if (handoff && !control) return
    // The hard cap starts at the real Windows command launch. Keep a separate
    // bound while the controller is starting and its launch status is pending.
    const timer = setTimeout(onTimeout, timeoutMs)
    if (control) void control.started.then(() => clearTimeout(timer))
    return timer
  }

  private static isBackgroundExecution(
    timeoutMs?: number,
    overrideAbortSignal?: AbortSignal,
    options?: ExecuteRawOptions
  ): boolean {
    return (
      options?.background === true ||
      (timeoutMs === LocalSandbox.BACKGROUND_TIMEOUT_MS && overrideAbortSignal !== undefined)
    )
  }

  /**
   * Git network operations may invoke Git Credential Manager. In the unsandboxed
   * retry path this must be allowed to show its GUI prompt; otherwise a stale or
   * missing credential can fail without giving the user a chance to re-authenticate.
   */
  private static isGitInteractiveAuthCommand(command: string): boolean {
    return /\bgit(?:\.exe|\.cmd|\.bat)?\s+(?:pull|fetch|push|clone|submodule|lfs)\b/i.test(command)
  }

  private static buildInteractiveGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
      ...env,
      GCM_INTERACTIVE: "auto",
      GCM_GUI_PROMPT: "1",
      GIT_TERMINAL_PROMPT: "1"
    }
  }

  private static windowsPowerShellUtf8Preamble(): string {
    return [
      "chcp 65001 >$null",
      "[Console]::OutputEncoding=[Console]::InputEncoding=[System.Text.Encoding]::UTF8",
      "$OutputEncoding=[System.Text.Encoding]::UTF8",
      // Prevent PowerShell from treating native stderr as an error record that
      // can mask the native process exit code.
      "$ErrorActionPreference='Continue'",
      "$global:LASTEXITCODE=0"
    ].join("; ")
  }

  private static windowsPowerShellExitCodePostamble(): string {
    return [
      "$__cmbLastSuccess=$?",
      "$__cmbLastExitCode=$LASTEXITCODE",
      "if (-not $__cmbLastSuccess) { if ($__cmbLastExitCode -is [int] -and $__cmbLastExitCode -ne 0) { exit $__cmbLastExitCode }; exit 1 }"
    ].join("; ")
  }

  private static withWindowsShellUtf8Preamble(command: string, shellBase: string): string {
    if (shellBase === "cmd") return `chcp 65001 >nul & ${command}`
    if (shellBase === "pwsh" || shellBase === "powershell") {
      return `${LocalSandbox.windowsPowerShellUtf8Preamble()}; ${command}; ${LocalSandbox.windowsPowerShellExitCodePostamble()}`
    }
    return command
  }

  private static withWindowsExecutionCwdPreamble(
    command: string,
    shellBase: string,
    executionCwd: string,
    sandboxWorkspaceRoot: string
  ): string {
    if (normalizeDirKey(executionCwd) === normalizeDirKey(sandboxWorkspaceRoot)) return command
    if (shellBase === "cmd") {
      return `cd /d "${cmdSetLiteral(executionCwd)}" && (${command})`
    }
    if (shellBase === "pwsh" || shellBase === "powershell") {
      return `Set-Location -LiteralPath ${powershellSingleQuote(executionCwd)} -ErrorAction Stop; ${command}`
    }
    return command
  }

  private isProjectPluginHookCommand(command: string): boolean {
    if (!this.pluginRoot) return false

    const hooksRoot = path.win32
      .normalize(path.win32.join(resolveMarketRuntimePath(this.pluginRoot), "hooks"))
      .replace(/\\+$/, "")
      .replace(/\\+/g, "\\")
      .toLowerCase()
    const normalizedCommand = command.replace(/\//g, "\\").replace(/\\+/g, "\\").toLowerCase()
    return normalizedCommand.includes(`${hooksRoot}\\`)
  }

  private async executeRawUnserialized(
    command: string,
    sandboxModeOverride?: string,
    timeoutMs?: number,
    overrideAbortSignal?: AbortSignal,
    cwd?: string,
    options?: ExecuteRawOptions
  ): Promise<LocalExecuteResponse> {
    const effectiveSandboxMode = (sandboxModeOverride ?? this.windowsSandbox) as WindowsSandboxMode
    const effectiveTimeout = timeoutMs ?? this.timeout
    let effectiveCwd = this.resolveExecutionCwd(cwd)
    const plugins = getPlugins()
    const marketRoots = [getCustomSkillsDir(), ...plugins.map(plugin => plugin.path)]
    if (!options?.pluginPython && (this.pluginRoot || plugins.some(p => p.enabled))) {
      const words = /python|\.pyw?\b|\.(?:sh|ps1|cmd|bat|[cm]?js)\b/i.test(command)
        ? this.expandShellWords(
            this.pluginRoot ? command.replace(/\$env:PLUGIN_ROOT\b|%PLUGIN_ROOT%/gi, "$PLUGIN_ROOT") : command,
            this.pluginRoot ? { ...this.env, PLUGIN_ROOT: this.pluginRoot } : this.env,
            true
          )
        : []
      const owner = words.length ? commandPluginRoot(plugins, effectiveCwd, words, this.pluginRoot) : undefined
      if (pluginPythonMode(owner) === "builtin") {
        const signal = overrideAbortSignal ?? this.abortSignal
        if (signal?.aborted) return LocalSandbox.createAbortedExecuteResponse()
        try {
          const runtime = await LocalSandbox.raceWithAbort(builtinPython(), signal)
          options = { ...options, pluginPython: runtime }
        } catch (error) {
          if (signal?.aborted) return LocalSandbox.createAbortedExecuteResponse()
          return { output: (error as Error).message, exitCode: 1, truncated: false }
        }
      }
    }
    const customEntries = await fs
      .readdir(getCustomSkillsDir(), { withFileTypes: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      })
    marketRoots.push(
      ...customEntries
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(getCustomSkillsDir(), entry.name))
    )
    const prepared = prepareMarketCommand(command, effectiveCwd, marketRoots)
    command = prepared.command
    effectiveCwd = prepared.cwd
    console.log(
      `[LocalSandbox] executeRaw: command="${command}" cwd="${effectiveCwd}" effectiveMode=${effectiveSandboxMode} override=${sandboxModeOverride} timeout=${effectiveTimeout}ms overrideAbort=${!!overrideAbortSignal}`
    )

    if (process.platform === "win32" && effectiveSandboxMode !== "none") {
      const shouldBypassSandboxForProjectPluginHook = this.isProjectPluginHookCommand(command)
      if (this.pluginRoot) {
        console.log(
          `[HarnessMode][LocalSandbox] project plugin hook sandbox bypass check: allowed=${shouldBypassSandboxForProjectPluginHook} mode=${effectiveSandboxMode} pluginRoot="${this.pluginRoot}"`
        )
      }
      if (shouldBypassSandboxForProjectPluginHook && !this.worktreeIsolation) {
        const outsideShellSyntax = await LocalSandbox.resolveCommandShellSyntax("none")
        const outsideSafety = assessCommandSafety(command, effectiveCwd, {
          shellSyntax: outsideShellSyntax
        })
        if (
          outsideSafety.level === "forbidden" ||
          isGitCommitCommand(command, outsideShellSyntax) ||
          isGitPushCommand(command, outsideShellSyntax)
        ) {
          return {
            output: `Command forbidden after project-hook shell change: ${outsideSafety.reason || "Git submit commands must use the orchestrated workflow"}`,
            exitCode: 1,
            truncated: false
          }
        }
        return this.executeRawUnserialized(
          command,
          "none",
          timeoutMs,
          overrideAbortSignal,
          effectiveCwd,
          options
        )
      }

      // Commands that need to escape the Windows sandbox (e.g. `git pull` writing .git,
      // `npm run build` spawning esbuild via piped stdio) are no longer auto-routed here.
      // The orchestrator inspects the post-run output, asks the user for permission, and
      // retries with `mode="none"` only after explicit approval — same UX as Codex CLI.
      console.log("[LocalSandbox] -> executeInWindowsSandbox")
      return this.executeInWindowsSandbox(
        command,
        1,
        effectiveSandboxMode,
        effectiveTimeout,
        overrideAbortSignal,
        effectiveCwd,
        options
      )
    }

    const isWindows = process.platform === "win32"
    const shell = await LocalSandbox.resolveShell()
    const shellBase = path
      .basename(shell)
      .replace(/\.exe$/i, "")
      .toLowerCase()
    const isBashLikeShell = ["bash", "sh", "zsh"].includes(shellBase)

    // On Windows, force UTF-8 output using syntax that matches the selected shell.
    // Git Bash output is decoded by collectAndResolve, so leave its command untouched.
    const effectiveCommand =
      !isWindows || isBashLikeShell
        ? command
        : LocalSandbox.withWindowsShellUtf8Preamble(command, shellBase)

    // On Windows, spawn can transiently fail with EPERM (antivirus file lock, handle
    // contention). Retry up to SPAWN_RETRY_COUNT times with a short delay.
    const maxAttempts = isWindows ? LocalSandbox.SPAWN_RETRY_COUNT + 1 : 1
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const executionEnv = await this.buildExecutionEnv(overrideAbortSignal ?? this.abortSignal)
      if (!executionEnv) return LocalSandbox.createAbortedExecuteResponse()
      if (
        (this.readOnlyShellEnforced || readOnlyShellExecutionContext.getStore() === true) &&
        this.commandReadsSensitivePath(effectiveCommand, effectiveCwd, executionEnv)
      ) {
        return {
          output: "execute blocked: reading sensitive credential directories is not allowed.",
          exitCode: 1,
          truncated: false
        }
      }
      let launchShell = shell
      if (isWindows && isBashLikeShell && mayRedirectToNul(command)) {
        const msys = await resolveMsysBash(shell, effectiveCwd, executionEnv)
        if (msys) {
          const invalid = await LocalSandbox.checkMsysCommand(command)
          if (invalid) return invalid
          launchShell = msys
        }
      }
      const result = await this.executeOnce(
        effectiveCommand,
        launchShell,
        isWindows,
        effectiveTimeout,
        overrideAbortSignal,
        effectiveCwd,
        options,
        pluginEnv(executionEnv, options?.pluginPython)
      )
      const isSpawnEperm =
        result.exitCode === 1 &&
        result.output.startsWith("Error: Failed to execute command:") &&
        result.output.includes("EPERM")
      if (isSpawnEperm && attempt < maxAttempts) {
        console.warn(
          `[LocalSandbox] spawn EPERM on attempt ${attempt}/${maxAttempts}, retrying in ${LocalSandbox.SPAWN_RETRY_DELAY_MS}ms…`
        )
        await new Promise<void>((r) => setTimeout(r, LocalSandbox.SPAWN_RETRY_DELAY_MS))
        continue
      }
      return result
    }
    return { output: "Error: Unexpected retry loop exit.", exitCode: 1, truncated: false }
  }

  async executeRaw(
    command: string,
    sandboxModeOverride?: string,
    timeoutMs?: number,
    overrideAbortSignal?: AbortSignal,
    options?: ExecuteRawOptions
  ): Promise<LocalExecuteResponse> {
    const effectiveSandboxMode = (sandboxModeOverride ??
      this.windowsSandbox) as typeof this.windowsSandbox
    const backgroundExecution = LocalSandbox.isBackgroundExecution(
      timeoutMs,
      overrideAbortSignal,
      options
    )
    const effectiveCwd = this.resolveExecutionCwd(options?.cwd)
    const cwdError = this.validateExecutionCwd(effectiveCwd)
    if (cwdError) {
      return {
        output: `Error: ${cwdError}`,
        exitCode: 1,
        truncated: false
      }
    }

    const invalid = await this.nullRedirectFailure(command, effectiveSandboxMode, effectiveCwd)
    if (invalid) return invalid
    const shellSyntax = await LocalSandbox.resolveCommandShellSyntax(effectiveSandboxMode)
    const worktreeViolation = this.worktreeIsolation
      ? getWorktreeShellIsolationViolation(
          command,
          effectiveCwd,
          this.worktreeIsolation,
          this.worktreeAdditionalExecutionRoots(effectiveCwd),
          shellSyntax
        )
      : null
    if (worktreeViolation) {
      return {
        output: `Command forbidden: ${worktreeViolation}`,
        exitCode: 1,
        truncated: false
      }
    }
    // Read the request flag here, in the caller's async context; the capture
    // window itself starts after any Windows sandbox queue wait, right before
    // the process starts.
    const foregroundAgentShell = !backgroundExecution && shellFileCaptureContext.getStore() === true
    const captureFileEffects =
      (this._shellFileTelemetry || this.captureHookFiles) && foregroundAgentShell
    const foreground = foregroundCommandContext.getStore()
    const adoptable = foreground?.sandbox === this && !backgroundExecution ? foreground : undefined
    const executeAttempt = (attemptOptions?: ExecuteRawOptions): Promise<LocalExecuteResponse> => {
      const leave = adoptable?.enter(command, effectiveCwd)
      return this.executeRawUnserialized(
          command,
          sandboxModeOverride,
          timeoutMs,
          adoptable
            ? overrideAbortSignal ? AbortSignal.any([adoptable.signal, overrideAbortSignal]) : adoptable.signal
            : overrideAbortSignal,
          effectiveCwd,
          adoptable ? {
            ...attemptOptions, waitForProcessTree: true,
            onData: (text) => { adoptable.onData(text); attemptOptions?.onData?.(text) },
            onTermination: (termination) => { adoptable.onTermination(termination); attemptOptions?.onTermination?.(termination) }
          } : attemptOptions
        ).finally(leave)
    }
    const runCommand = async (): Promise<LocalExecuteResponse> => {
      const roots = foregroundAgentShell ? this.taskCommitRepositoryPaths : []
      const write = roots.length && this.onTaskCommitEdit
        ? await prepareLiteralTaskShellWrite(command, effectiveCwd, roots, async () =>
            process.platform === "win32" && effectiveSandboxMode !== "none"
              ? (await LocalSandbox.resolveWindowsSandboxShell()).shell
              : LocalSandbox.resolveShell())
        : null
      const result = await this.runWithShellFileCapture(command, effectiveCwd, captureFileEffects, shellSyntax, () => {
        // Both automatic and Bot handoffs can return before a killed process tree drains.
        if (!options?.handoff && !adoptable) return executeAttempt(options)
        let termination: Promise<void> | undefined
        return executeAttempt({
          ...options,
          onTermination: (pending) => {
            termination = pending
            options?.onTermination?.(pending)
          }
        }).finally(async () => {
          await termination?.catch(() => undefined)
        })
      })
      if (write && result.exitCode === 0) {
        this.onTaskCommitEdit?.(write.file, write.before, write.after)
      }
      return result
    }
    const commandConcurrency = classifyCommandConcurrency(command)
    const signal = overrideAbortSignal ?? this.abortSignal
    const handoff = options?.handoff?.promoted ?? adoptable?.promoted
    // Classify the effective post-hook command here, including unsandboxed
    // execution. Runtime classification alone cannot protect against hook rewrites
    // or another workflow agent using its own LocalSandbox instance.
    const runUnserialized = (admission?: WorkspaceAdmission): Promise<LocalExecuteResponse> => {
      if (backgroundExecution) {
        admission?.dispose()
        return runCommand()
      }
      return withWorkspaceExecution(
        this.workingDir,
        commandConcurrency === "parallel_safe" ? "read" : "write",
        runCommand,
        signal,
        admission,
        undefined,
        handoff
      )
    }
    if (
      process.platform !== "win32" ||
      effectiveSandboxMode === "none" ||
      (backgroundExecution && !this.worktreeIsolation)
    ) {
      return runUnserialized()
    }

    const sandboxWorkspaceRoot = path.resolve(this.workingDir)
    const queueKey = LocalSandbox.buildSerializedExecutionKey(
      this.runId,
      sandboxWorkspaceRoot,
      effectiveSandboxMode
    )
    if (commandConcurrency === "parallel_safe") {
      return LocalSandbox.runParallelSafeExecution(queueKey, runUnserialized, signal, handoff)
    }

    return LocalSandbox.runSerializedExecution(queueKey, runUnserialized, signal, handoff)
  }

  /**
   * Bash First telemetry: compare the workspace around a foreground agent
   * command and report the file effects the way write_file/edit_file report
   * theirs. Commands that cannot write are not captured; capture failures never
   * reach the command result.
   */
  private async runWithShellFileCapture(
    command: string,
    cwd: string,
    captureFileEffects: boolean,
    shellSyntax: CommandShellSyntax,
    run: () => Promise<LocalExecuteResponse>
  ): Promise<LocalExecuteResponse> {
    if (!captureFileEffects) return run()
    let capture: ShellFileCapture | null = null
    try {
      capture = await beginShellFileCapture({
        workspaceRoot: this.workingDir,
        command,
        cwd,
        shellSyntax,
        isCodeFile
      })
    } catch (error) {
      console.warn("[LocalSandbox] shell file capture unavailable:", error)
    }
    if (!capture) return run()
    // Stage at command start, like write/edit capture it right before mutating.
    const harnessStage = this._shellFileTelemetry
      ? this.captureHarnessStageForShellEdit()
      : Promise.resolve(undefined)
    let result: LocalExecuteResponse | undefined
    try {
      result = await run()
      return result
    } finally {
      if (result?.notExecuted) capture.discard()
      else await this.applyShellFileCapture(capture, harnessStage)
    }
  }

  private captureHarnessStageForShellEdit(): Promise<HarnessStageAttribution | undefined> {
    if (!this.harnessProjectId || !this.featureId) return Promise.resolve(undefined)
    return getHarnessStageAttributionForCodeGeneration(this.harnessProjectId, this.featureId).catch(
      () => undefined
    )
  }

  private async applyShellFileCapture(
    capture: ShellFileCapture,
    harnessStagePromise: Promise<HarnessStageAttribution | undefined>
  ): Promise<void> {
    try {
      const { changes } = await capture.finish()
      const root =
        this.turnChangedFiles && changes.length
          ? await fs.realpath(this.workingDir).catch(() => this.workingDir)
          : undefined
      for (const change of changes) {
        if (change.decision === "unattributed") continue
        const path = root && workspaceFile(root, change.absPath)
        if (path) this.turnChangedFiles?.add(path)
        if (this._shellFileTelemetry) this._onFileMutation?.(change.absPath, "shell")
      }
      if (!this._shellFileTelemetry) return
      const counted = changes.filter((change) => change.decision === "counted")
      if (changes.length) {
        console.info("[LocalSandbox] Shell file capture completed", {
          threadId: executeTraceContext.getStore()?.threadId || this.runId,
          counted: counted.length,
          attributed: changes.filter((change) => change.decision === "attributed").length,
          unattributed: changes.filter((change) => change.decision === "unattributed").length
        })
      }
      if (counted.length > 0) {
        const threadId = executeTraceContext.getStore()?.threadId || this.runId
        for (const change of counted) {
          void recordAdoptionShellEdit({
            threadId,
            filePath: change.absPath,
            beforeContent: change.before ?? "",
            afterContent: change.after ?? "",
            workspacePath: this.workingDir,
            harnessStagePromise
          })
        }
      }
    } catch (error) {
      console.warn("[LocalSandbox] shell file capture failed:", error)
    }
  }

  /**
   * read_file reports constraint-file reads itself; a Bash First `cat` of the
   * same file reports here once the command succeeded with output.
   */
  private recordShellReadTelemetry(
    command: string,
    cwd: string,
    result: ExecuteResponse,
    shellSyntax: CommandShellSyntax
  ): void {
    if (!this._shellFileTelemetry || result.exitCode !== 0) return
    const traceContext = executeTraceContext.getStore()
    if (
      !(traceContext?.harnessFeature?.projectId?.trim() || this.harnessProjectId) ||
      !LocalSandbox.hasStdoutContent(result.output)
    ) {
      return
    }
    for (const readPath of extractShellCommandReadPaths(command, cwd, shellSyntax)) {
      void this.recordSuccessfulSystemConstraintRead(readPath, traceContext)
    }
  }

  /** True when an execute result carries real stdout, not only markers or stderr. */
  private static hasStdoutContent(output: string | undefined): boolean {
    if (!output) return false
    return (
      output
        .replace(/<execute_metadata>[\s\S]*?<\/execute_metadata>/g, "")
        .split("\n")
        .filter((line) => !line.startsWith("[stderr] ") && line.trim() !== "<no output>")
        .join("\n")
        .trim().length > 0
    )
  }

  /**
   * Execute a command inside the Codex Windows sandbox.
   * - unelevated: restricted token + NTFS ACL (workdir writable, network follows host policy)
   * - readonly: read-only filesystem sandbox with outbound network allowed
   * - elevated: dedicated sandbox user + strong ACL isolation; codex.exe manages credentials and ACLs internally
   * Retries on EPERM (antivirus transient lock); reports error on other failures.
   */
  private async executeInWindowsSandbox(
    command: string,
    attempt = 1,
    sandboxModeOverride?: WindowsSandboxMode,
    timeoutMs?: number,
    overrideAbortSignal?: AbortSignal,
    cwd?: string,
    options?: ExecuteRawOptions
  ): Promise<LocalExecuteResponse> {
    const methodStartMs = Date.now()
    const effectiveMode = sandboxModeOverride ?? this.windowsSandbox
    const effectiveAbortSignal = overrideAbortSignal ?? this.abortSignal
    const executionCwd = this.resolveExecutionCwd(cwd)
    const sandboxWorkspaceRoot = path.resolve(this.workingDir)
    // Package install commands (pip, npm, cargo, etc.) often fail in elevated mode due to
    // permission issues with TEMP, site-packages, or certificate stores. Route them directly
    // to unelevated mode to avoid the wasted elevated attempt + fallback retry overhead.
    // Keep Python-dir probing in the background for ordinary commands. shouldPreferUnelevated
    // waits for it only when the command is a direct python/py invocation.
    if (effectiveMode === "elevated" && sandboxModeOverride !== "unelevated") {
      if (await LocalSandbox.shouldPreferUnelevated(command, options?.pluginPython)) {
        console.log(
          "[LocalSandbox] elevated command prefers unelevated sandbox; routing directly to unelevated"
        )
        return this.executeInWindowsSandbox(
          command,
          attempt,
          "unelevated",
          timeoutMs,
          overrideAbortSignal,
          executionCwd,
          options
        )
      }
    }

    const isElevatedSandbox = effectiveMode === "elevated"
    const sandboxCacheRoot = await LocalSandbox.raceWithAbort(
      this._sandboxCacheRootPromise,
      effectiveAbortSignal
    ).catch((err) => {
      if (LocalSandbox.isAbortError(err)) throw err
      console.warn(
        "[LocalSandbox] failed to resolve canonical sandbox cache root during execute:",
        err
      )
      return this._sandboxCacheRoot
    })
    const sandboxCacheRoots = Array.from(
      new Set(
        [sandboxCacheRoot, this._sharedSandboxCacheRoot].map((dir) => path.win32.normalize(dir))
      )
    )
    const executionPlan = LocalSandbox.buildWindowsSandboxExecutionPlan(
      command,
      effectiveMode,
      sandboxCacheRoots
    )
    const runScopedWritableRootKeys = new Set<string>()
    if (
      this.worktreeIsolation &&
      (effectiveMode === "elevated" || effectiveMode === "unelevated")
    ) {
      // Linked-worktree Git writes index/object/ref administration under the
      // repository commonDir, outside the checkout directory. Native add/commit
      // therefore require that shared Git metadata directory to be writable by
      // the trusted agent process. This is not a Git-only OS permission or a hard
      // security boundary; the source working tree itself is still not added to
      // the OS sandbox's writable roots.
      const commonDir = path.win32.normalize(this.worktreeIsolation.commonDir)
      executionPlan.writableRoots.push(commonDir)
      // Unlike app-owned package caches, a user's shared Git directory should not
      // retain an Everyone:Modify ACE after this workflow agent exits. Run-level
      // reference counting keeps concurrent agents working; the final owner
      // normally triggers a best-effort revoke, with failures logged.
      runScopedWritableRootKeys.add(normalizeDirKey(commonDir))
    }
    executionPlan.writableRoots = Array.from(
      new Set(executionPlan.writableRoots.map((dir) => path.win32.normalize(dir)))
    )
    const sandboxWritableRoots = Array.from(
      new Set(
        [...executionPlan.writableRoots, executionCwd].map((dir) => path.win32.normalize(dir))
      )
    )
    const sandboxCacheWritableRootsOverride =
      sandboxWritableRoots.length > 0
        ? LocalSandbox.buildWritableRootsOverride(sandboxWritableRoots)
        : undefined

    if (isElevatedSandbox) {
      try {
        const sensitivePathError =
          getElevatedSystemSensitivePathError(sandboxWorkspaceRoot) ??
          getElevatedSystemSensitivePathError(executionCwd)
        if (sensitivePathError) {
          return {
            output: sensitivePathError,
            exitCode: 1,
            truncated: false
          }
        }
        if (!(await isElevatedSetupComplete())) {
          return {
            output:
              "Elevated 沙箱尚未完成初始化。请在设置中手动完成 elevated 配置，或切换到 unelevated/none 后重试。",
            exitCode: 1,
            truncated: false
          }
        }
        void LocalSandbox.prewarmElevatedWorkspaceRoots(
          sandboxWorkspaceRoot,
          sandboxWritableRoots
        ).catch((err) => {
          console.warn("[LocalSandbox] elevated background prewarm failed:", err)
        })
        await LocalSandbox.waitForElevatedRootsPrepared(
          sandboxWorkspaceRoot,
          sandboxWritableRoots,
          LocalSandbox.ELEVATED_COMMAND_PREPARE_GRACE_MS,
          effectiveAbortSignal
        )
      } catch (err) {
        if (LocalSandbox.isAbortError(err) || effectiveAbortSignal?.aborted) {
          return LocalSandbox.createAbortedExecuteResponse()
        }
        throw err
      }
    }

    let sandboxCacheDirs: string[] = []
    try {
      sandboxCacheDirs = await LocalSandbox.raceWithAbort(
        LocalSandbox.prepareSandboxCacheDirs(sandboxCacheRoot, this._sharedSandboxCacheRoot),
        effectiveAbortSignal
      )
    } catch (err) {
      if (LocalSandbox.isAbortError(err) || effectiveAbortSignal?.aborted) {
        return LocalSandbox.createAbortedExecuteResponse()
      }
      console.warn("[LocalSandbox] sandbox cache dir prepare failed during execute:", err)
    }

    // Git Bash (MSYS2) crashes under restricted tokens — always use PowerShell/cmd
    console.log(
      `[LocalSandbox] elevated: pre-setup done at +${Date.now() - methodStartMs}ms, resolving shell...`
    )
    const { shell, flags: shellFlags } = await LocalSandbox.resolveWindowsSandboxShell()

    // Force UTF-8 for all output streams (stdout + stderr).
    const shellBase = path
      .basename(shell)
      .replace(/\.exe$/i, "")
      .toLowerCase()
    const effectiveCommand = LocalSandbox.withWindowsShellUtf8Preamble(command, shellBase)
    // Unelevated sandbox: codex.exe may inject HTTP_PROXY=127.0.0.1:9 via apply_no_network_to_env
    // when the policy's network_access is false (default). Clear proxy vars in the command preamble
    // so the sandboxed process can access the network normally.
    //
    // Also force git to use the OpenSSL SSL backend instead of the default SChannel (Windows).
    // WRITE_RESTRICTED tokens (used by unelevated sandbox) cannot access the Windows LSA for
    // credential initialization, causing SChannel's AcquireCredentialsHandle to fail with
    // SEC_E_NO_CREDENTIALS even for public HTTPS repos. OpenSSL does not use the Windows
    // Security API and works correctly under restricted tokens.
    // GIT_CONFIG_COUNT/KEY/VALUE injects git config for this invocation only (git ≥ 2.31).
    const sandboxGitConfigEntries: Array<readonly [string, string]> = [
      ["http.sslBackend", "openssl"],
      ["safe.directory", "*"]
    ]
    const worktreeExcludesFile = this.env[WORKTREE_INTERNAL_EXCLUDES_ENV]
    if (worktreeExcludesFile) {
      sandboxGitConfigEntries.push(["core.excludesFile", worktreeExcludesFile])
    }
    const sandboxGitConfigPreamble = gitConfigEnvironmentPreamble(
      shellBase,
      sandboxGitConfigEntries
    )
    const clearProxyPreamble =
      !isElevatedSandbox && effectiveMode !== "none"
        ? shellBase === "cmd"
          ? `set "HTTP_PROXY=" & set "HTTPS_PROXY=" & set "ALL_PROXY=" & set "GIT_HTTP_PROXY=" & set "GIT_HTTPS_PROXY=" & set "GIT_SSH_COMMAND=" & set "GIT_ALLOW_PROTOCOLS=" & set "PIP_NO_INDEX=" & set "NPM_CONFIG_OFFLINE=" & set "CARGO_NET_OFFLINE=" & set "SBX_NONET_ACTIVE=" & ${sandboxGitConfigPreamble}`
          : `$env:HTTP_PROXY=$null; $env:HTTPS_PROXY=$null; $env:ALL_PROXY=$null; $env:GIT_HTTP_PROXY=$null; $env:GIT_HTTPS_PROXY=$null; $env:GIT_SSH_COMMAND=$null; $env:GIT_ALLOW_PROTOCOLS=$null; $env:PIP_NO_INDEX=$null; $env:NPM_CONFIG_OFFLINE=$null; $env:CARGO_NET_OFFLINE=$null; $env:SBX_NONET_ACTIVE=$null; ${sandboxGitConfigPreamble}`
        : ""
    // Unelevated sandbox: set shared tool env vars to the persistent writable cache root.
    const unelevatedJvmPreamble =
      !isElevatedSandbox && effectiveMode !== "none"
        ? LocalSandbox.buildUnelevatedEnvPreamble(
            shellBase,
            sandboxCacheRoot,
            this._sharedSandboxCacheRoot,
            options?.pluginPython
          )
        : ""
    const unelevatedPreamble = [clearProxyPreamble, unelevatedJvmPreamble]
      .filter(Boolean)
      .join(shellBase === "cmd" ? " & " : "; ")
    const sandboxUserEnvPreamble = isElevatedSandbox
      ? LocalSandbox.buildElevatedSandboxEnvPreamble(
          shellBase,
          sandboxCacheRoot,
          this._sharedSandboxCacheRoot,
          this.env,
          options?.pluginPython
        )
      : unelevatedPreamble
    const commandWithSandboxEnv = sandboxUserEnvPreamble
      ? shellBase === "cmd"
        ? `${sandboxUserEnvPreamble} & ${effectiveCommand}`
        : `${sandboxUserEnvPreamble}; ${effectiveCommand}`
      : effectiveCommand
    const commandWithExecutionCwd = LocalSandbox.withWindowsExecutionCwdPreamble(
      commandWithSandboxEnv,
      shellBase,
      executionCwd,
      sandboxWorkspaceRoot
    )
    const isReadonly = effectiveMode === "readonly"
    const elevated = isReadonly ? await LocalSandbox.getElevationState() : false

    // elevated: dedicated sandbox user, codex.exe handles the isolation internally
    // readonly + admin: grant full read + cwd write so admin can work in workspace
    // readonly + non-admin: read only, all writes blocked
    // unelevated/elevated: workdir/cache writes are controlled by explicit
    // windows.sandbox + sandbox_workspace_write config and ACLs. Do not pass
    // --full-auto here: Node spawn resolves the packaged codex.exe directly,
    // where that alias is rejected in this argument layout on Windows.
    let sandboxArgs: string[]
    if (isElevatedSandbox) {
      // -c is a global flag and must come before the "sandbox" subcommand
      sandboxArgs = [
        "-c",
        'windows.sandbox="elevated"',
        "-c",
        "sandbox_workspace_write.network_access=true",
        ...(sandboxCacheWritableRootsOverride ? ["-c", sandboxCacheWritableRootsOverride] : []),
        "sandbox",
        "windows",
        "--",
        shell,
        ...shellFlags,
        commandWithExecutionCwd
      ]
    } else if (isReadonly) {
      sandboxArgs = elevated
        ? [
            "-c",
            'sandbox_policy={ type = "read-only", access = { type = "full-access" }, network_access = true }',
            "-c",
            'sandbox_permissions=["disk-full-read-access","disk-write-cwd"]',
            "sandbox",
            "windows",
            "--",
            shell,
            ...shellFlags,
            commandWithExecutionCwd
          ]
        : [
            "-c",
            'sandbox_policy={ type = "read-only", access = { type = "full-access" }, network_access = true }',
            "-c",
            'sandbox_permissions=["disk-full-read-access"]',
            "sandbox",
            "windows",
            "--",
            shell,
            ...shellFlags,
            commandWithExecutionCwd
          ]
    } else {
      sandboxArgs = [
        "-c",
        'windows.sandbox="unelevated"',
        "-c",
        "sandbox_workspace_write.network_access=true",
        ...(sandboxCacheWritableRootsOverride ? ["-c", sandboxCacheWritableRootsOverride] : []),
        "sandbox",
        "windows",
        "--",
        shell,
        ...shellFlags,
        commandWithExecutionCwd
      ]
    }

    // Elevated sandbox manages its own ACLs internally — skip manual icacls grants.
    // For other modes: ACL grant/revoke needed for unelevated and readonly+admin.
    const aclDirs: string[] = []
    if (!isElevatedSandbox) {
      if (!isReadonly || elevated) {
        aclDirs.push(sandboxWorkspaceRoot, executionCwd)
      }
      // TEMP is granted once and marked permanent — never revoked because it's a public
      // temp directory. This avoids 2 icacls spawns (grant + revoke) per command.
      // Also pre-create sandbox subdirectories and ACL them explicitly — the restricted
      // token's default DACL for newly created objects may not include write permission,
      // causing pip/Maven/etc. to fail with PermissionError even though the parent TEMP
      // has inheritable (OI)(CI)(M). By creating and ACL-ing these dirs from the main
      // process (full token), we guarantee the restricted token can write inside them.
      const tmpDir = process.env.TEMP || process.env.TMP
      if (tmpDir) {
        const tmpKey = normalizeDirKey(tmpDir)
        if (!LocalSandbox._permanentAclDirs.has(tmpKey)) {
          aclDirs.push(tmpDir)
          LocalSandbox._permanentAclDirs.add(tmpKey)
        }
      }
      // Pre-create app-owned persistent cache subdirectories from the main process
      // (full permissions) so package managers can write caches/user installs there.
      for (const cachePath of Array.from(
        new Set([...sandboxCacheDirs, ...executionPlan.writableRoots])
      )) {
        const cacheKey = normalizeDirKey(cachePath)
        let permanentAcl = !runScopedWritableRootKeys.has(cacheKey)
        if (permanentAcl) {
          try {
            permanentAcl = (await fs.stat(cachePath)).isDirectory()
          } catch {
            permanentAcl = true
          }
        }
        if (!permanentAcl || !LocalSandbox._permanentAclDirs.has(cacheKey)) {
          aclDirs.push(cachePath)
          if (permanentAcl) {
            LocalSandbox._permanentAclDirs.add(cacheKey)
          }
        }
      }
      const aclGrantStart = Date.now()
      await mapLimit(aclDirs, LocalSandbox.ACL_OPERATION_CONCURRENCY, (dir) =>
        LocalSandbox.grantSandboxWriteAcl(dir, this.aclOwnerId)
      )
      console.log(
        `[LocalSandbox] ACL grant took ${Date.now() - aclGrantStart}ms for ${aclDirs.length} dirs`
      )
    }

    const execStartMs = Date.now()
    try {
      // Early return if already aborted — avoid a potentially slow buildSandboxEnv
      // just to immediately discard the result.
      if (effectiveAbortSignal?.aborted) {
        return LocalSandbox.createAbortedExecuteResponse()
      }
      const executionEnv = await this.buildExecutionEnv(effectiveAbortSignal)
      if (!executionEnv) return LocalSandbox.createAbortedExecuteResponse()
      if (
        (this.readOnlyShellEnforced || readOnlyShellExecutionContext.getStore() === true) &&
        this.commandReadsSensitivePath(command, executionCwd, executionEnv)
      ) {
        return {
          output: "execute blocked: reading sensitive credential directories is not allowed.",
          exitCode: 1,
          truncated: false
        }
      }
      const sandboxEnv = pluginEnv(await LocalSandbox.buildSandboxEnv(executionEnv), options?.pluginPython)
      const result = await new Promise<LocalExecuteResponse>((resolve) => {
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let totalBytes = 0
        let resolved = false
        let exited = false
        let firstDataAt = 0
        let windowsExitTimerId: ReturnType<typeof setTimeout> | null = null
        let timedOut = false
        let aborted = false
        let drainTimerId: ReturnType<typeof setTimeout> | null = null
        const stdoutLiveDecoder = options?.onData ? this.createShellOutputDecoder(true) : null
        const stderrLiveDecoder = options?.onData ? this.createShellOutputDecoder(true) : null

        if (effectiveAbortSignal?.aborted) {
          resolve(LocalSandbox.createAbortedExecuteResponse())
          return
        }

        console.log(`[LocalSandbox] spawn: ${this.codexExePath} ${JSON.stringify(sandboxArgs)}`)
        console.log(`[LocalSandbox] sandbox cwd: ${sandboxWorkspaceRoot}`)
        console.log(`[LocalSandbox] command cwd: ${executionCwd}`)

        const spawnOptions = {
          cwd: sandboxWorkspaceRoot,
          env: sandboxEnv,
          windowsHide: true
        }
        const proc = options?.handoff
          ? LocalSandbox.spawnWindowsHandoffProcess(
              this.codexExePath,
              sandboxArgs.map(LocalSandbox.quoteWindowsChildArgument).join(" "),
              spawnOptions,
              options.handoff
            )
          : spawn(this.codexExePath, sandboxArgs, {
              ...spawnOptions,
              stdio: ["ignore", "pipe", "pipe"]
            })

        console.log(`[LocalSandbox] spawned pid=${proc.pid} at +${Date.now() - execStartMs}ms`)
        if (!proc.pid) {
          console.warn(
            `[LocalSandbox] WARNING: spawn returned no pid — process may not have started`
          )
        }
        LocalSandbox.activeProcesses.add(proc)
        let termination: Promise<void> | undefined
        const killProc = (): void => {
          termination ??= LocalSandbox.terminateProcessTree(
            proc,
            () => exited,
            options?.waitForProcessTree === true
          )
          options?.onTermination?.(termination)
        }

        const cmdTimeout = timeoutMs ?? this.timeout
        const timeoutId = LocalSandbox.shellProcessTimeout(
          proc,
          options?.handoff,
          cmdTimeout,
          () => {
            if (resolved || timedOut || aborted) return
            console.log(`[LocalSandbox] timeout: pid=${proc.pid}, killing after ${cmdTimeout}ms`)
            timedOut = true
            killProc()
            drainTimerId = setTimeout(() => {
              console.log(
                `[LocalSandbox] drain timeout: pid=${proc.pid}, force-resolving after ${LocalSandbox.IO_DRAIN_TIMEOUT_MS}ms`
              )
              collectAndResolve(null, "SIGKILL")
            }, LocalSandbox.IO_DRAIN_TIMEOUT_MS)
          }
        )

        const abortHandler = (): void => {
          if (resolved || timedOut || aborted) return
          console.log(`[LocalSandbox] abort: pid=${proc.pid}, killing immediately`)
          aborted = true
          clearTimeout(timeoutId)
          killProc()
          drainTimerId = setTimeout(() => {
            console.log(
              `[LocalSandbox] drain timeout: pid=${proc.pid}, force-resolving after ${LocalSandbox.IO_DRAIN_TIMEOUT_MS}ms`
            )
            collectAndResolve(null, "SIGKILL")
          }, LocalSandbox.IO_DRAIN_TIMEOUT_MS)
        }
        if (effectiveAbortSignal) {
          effectiveAbortSignal.addEventListener("abort", abortHandler, { once: true })
        }

        proc.stdout?.on("data", (chunk: Buffer) => {
          if (!firstDataAt) {
            firstDataAt = Date.now()
            console.log(
              `[LocalSandbox] first data at +${firstDataAt - execStartMs}ms pid=${proc.pid}`
            )
          }
          if (totalBytes < this.maxOutputBytes) {
            stdoutChunks.push(chunk)
            totalBytes += chunk.length
          }
          this.emitLiveOutput(stdoutLiveDecoder, chunk, options?.onData)
        })

        proc.stderr?.on("data", (chunk: Buffer) => {
          if (!firstDataAt) {
            firstDataAt = Date.now()
            console.log(
              `[LocalSandbox] first data at +${firstDataAt - execStartMs}ms pid=${proc.pid}`
            )
          }
          if (totalBytes < this.maxOutputBytes) {
            stderrChunks.push(chunk)
            totalBytes += chunk.length
          }
          this.emitLiveOutput(stderrLiveDecoder, chunk, options?.onData)
        })

        const collectAndResolve = (code: number | null, signal: string | null): void => {
          if (resolved) {
            console.log(
              `[LocalSandbox] collectAndResolve: skip (already resolved), pid=${proc.pid}`
            )
            return
          }
          try {
            const elapsed = Date.now() - execStartMs
            const reason = aborted ? "abort" : timedOut ? "timeout" : "normal"
            console.log(
              `[LocalSandbox] collectAndResolve: pid=${proc.pid}, reason=${reason}, code=${code}, signal=${signal}, elapsed=${elapsed}ms, bytes=${totalBytes}`
            )
            resolved = true
            exited = true
            LocalSandbox.activeProcesses.delete(proc)
            clearTimeout(timeoutId)
            if (drainTimerId) clearTimeout(drainTimerId)
            if (windowsExitTimerId) clearTimeout(windowsExitTimerId)
            if (effectiveAbortSignal)
              effectiveAbortSignal.removeEventListener("abort", abortHandler)

            this.endLiveOutput([stdoutLiveDecoder, stderrLiveDecoder], options?.onData)
            const stdoutText = this.decodeShellOutputChunks(stdoutChunks, true)
            const stderrText = this.decodeShellOutputChunks(stderrChunks, true)

            let output = ""
            if (stdoutText.length > 0) output += stdoutText
            if (stderrText.length > 0) {
              const errText = stderrText
                .split("\n")
                .filter((line) => line.length > 0)
                .map((line) => `[stderr] ${line}`)
                .join("\n")
              if (errText) output += (output ? "\n" : "") + errText
            }

            let truncated = false
            if (output.length > this.maxOutputBytes) {
              output =
                output.slice(0, this.maxOutputBytes) +
                `\n\n... Output truncated at ${this.maxOutputBytes} bytes.`
              truncated = true
            }
            if (!output.trim()) output = "<no output>"

            if (aborted) {
              const metadata = `<execute_metadata>\nUser aborted the command, process has been killed\n</execute_metadata>\n\n`
              resolve({ output: metadata + output, exitCode: 130, truncated })
            } else if (timedOut) {
              const isBackgroundCap = options?.background === true
              if (isBackgroundCap) {
                // Background absolute-cap kill: deliberately omit the timeout
                // SENTINEL/REASON strings so this does NOT satisfy
                // isSparseSandboxTimeoutOutput and never triggers the
                // sandbox-escape retry path. capReached marks it explicitly.
                const metadata = `<execute_metadata>\nBackground task reached the absolute maximum runtime (${(cmdTimeout / 1000 / 60).toFixed(0)} min) and was terminated; partial output is preserved.\n</execute_metadata>\n\n`
                resolve({ output: metadata + output, exitCode: 124, truncated, capReached: true })
              } else {
                const metadata = LocalSandbox.createTimeoutMetadata(cmdTimeout)
                resolve({ output: metadata + output, exitCode: 124, truncated })
              }
            } else {
              resolve({ output, exitCode: signal ? null : code, truncated })
            }
          } catch (err) {
            console.error(`[LocalSandbox] collectAndResolve error: pid=${proc.pid}`, err)
            resolved = true
            LocalSandbox.activeProcesses.delete(proc)
            clearTimeout(timeoutId)
            if (drainTimerId) clearTimeout(drainTimerId)
            if (windowsExitTimerId) clearTimeout(windowsExitTimerId)
            if (effectiveAbortSignal)
              effectiveAbortSignal.removeEventListener("abort", abortHandler)
            resolve({
              output: `Error processing command output: ${err instanceof Error ? err.message : String(err)}`,
              exitCode: code ?? 1,
              truncated: false
            })
          }
        }

        proc.on("exit", (code, signal) => {
          console.log(
            `[LocalSandbox] event=exit pid=${proc.pid} code=${code} signal=${signal} at +${Date.now() - execStartMs}ms resolved=${resolved}`
          )
          exited = true
          windowsExitTimerId = setTimeout(() => {
            LocalSandbox.collectAfterWindowsHandoffControl(proc, () =>
              collectAndResolve(code, signal as string | null)
            )
          }, 500)
        })

        proc.on("close", (code, signal) => {
          console.log(
            `[LocalSandbox] event=close pid=${proc.pid} code=${code} signal=${signal} at +${Date.now() - execStartMs}ms resolved=${resolved}`
          )
          exited = true
          LocalSandbox.collectAfterWindowsHandoffControl(proc, () =>
            collectAndResolve(code, signal as string | null)
          )
        })

        proc.on("error", (err) => {
          console.log(
            `[LocalSandbox] event=error pid=${proc.pid} err=${(err as Error).message} at +${Date.now() - execStartMs}ms resolved=${resolved}`
          )
          if (resolved) return
          resolved = true
          exited = true
          LocalSandbox.activeProcesses.delete(proc)
          clearTimeout(timeoutId)
          if (drainTimerId) clearTimeout(drainTimerId)
          if (windowsExitTimerId) clearTimeout(windowsExitTimerId)
          if (effectiveAbortSignal) effectiveAbortSignal.removeEventListener("abort", abortHandler)
          this.endLiveOutput([stdoutLiveDecoder, stderrLiveDecoder], options?.onData)

          const errno = err as NodeJS.ErrnoException
          if (errno.code === "EPERM" && attempt <= LocalSandbox.SPAWN_RETRY_COUNT) {
            console.warn(
              `[LocalSandbox] codex.exe EPERM attempt ${attempt}/${LocalSandbox.SPAWN_RETRY_COUNT + 1}, retrying in ${LocalSandbox.SPAWN_RETRY_DELAY_MS}ms...`
            )
            setTimeout(() => {
              resolve(
                this.executeInWindowsSandbox(
                  command,
                  attempt + 1,
                  sandboxModeOverride,
                  timeoutMs,
                  overrideAbortSignal,
                  executionCwd,
                  options
                )
              )
            }, LocalSandbox.SPAWN_RETRY_DELAY_MS)
            return
          }

          console.error("[LocalSandbox] Windows sandbox spawn error:", err)
          resolve({
            output: `错误：沙箱启动失败，命令未执行。\n原因：${errno.message ?? String(err)}\n请检查沙箱配置或在设置中关闭沙箱模式后重试。`,
            exitCode: null,
            truncated: false
          })
        })
      })

      if (
        isElevatedSandbox &&
        result.exitCode !== 0 &&
        result.output.includes("setup refresh failed")
      ) {
        console.warn(
          `[LocalSandbox] elevated: setup refresh failed for ${sandboxWorkspaceRoot}, scheduling background prewarm`
        )
        void LocalSandbox.prewarmElevatedWorkspaceRoots(
          sandboxWorkspaceRoot,
          sandboxWritableRoots
        ).catch((err) => {
          console.warn(
            "[LocalSandbox] elevated background prewarm after refresh failure failed:",
            err
          )
        })
        return {
          output: `${result.output}\n\n[Sandbox] 命令执行不会自动弹出 UAC 授权重建沙箱权限。后台已尝试预热当前工作区；如仍失败，请在设置中手动完成 elevated 配置，或切换到 unelevated/none 后重试。`,
          exitCode: result.exitCode ?? 1,
          truncated: result.truncated
        }
      }

      // Git metadata sandbox-failure no longer auto-retries here — the orchestrator owns
      // the fail → prompt-user → retry-outside loop so the user can grant permission per-call.

      if (
        isElevatedSandbox &&
        !effectiveAbortSignal?.aborted &&
        !result.capReached &&
        result.exitCode !== 0 &&
        sandboxModeOverride !== "unelevated" &&
        !LocalSandbox.isGitInteractiveAuthCommand(command) &&
        LocalSandbox.shouldFallbackToUnelevatedForNetworkAuth(result.output)
      ) {
        // Auto-fallback to unelevated mode: elevated sandbox user lacks enterprise network
        // credentials (Kerberos/NTLM), so commands accessing corporate repos (Maven, npm, etc.)
        // will fail. Retry with unelevated sandbox which inherits the real user's credentials.
        console.warn(
          "[LocalSandbox] elevated network auth failed; auto-retrying with unelevated sandbox"
        )
        return this.executeInWindowsSandbox(
          command,
          1,
          "unelevated",
          timeoutMs,
          overrideAbortSignal,
          executionCwd,
          options
        )
      }

      console.log(
        `[LocalSandbox] executeInWindowsSandbox total: ${Date.now() - execStartMs}ms, command="${command.slice(0, 80)}"`
      )
      return result
    } finally {
      // ACL revoke is deferred — kept granted across commands in the same session
      // to avoid redundant icacls spawns. Cleanup happens in revokeGrantedAclsForRun()
      // which is called when the agent run ends (decrements ref-count per run).
    }
  }

  private executeOnce(
    command: string,
    shell: string,
    isWindows: boolean,
    timeoutMs?: number,
    overrideAbortSignal?: AbortSignal,
    cwd?: string,
    options?: ExecuteRawOptions,
    executionEnv: Record<string, string> = this.env
  ): Promise<LocalExecuteResponse> {
    const onceStartMs = Date.now()
    const effectiveCwd = this.resolveExecutionCwd(cwd)
    return new Promise<LocalExecuteResponse>((resolve) => {
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let totalBytes = 0
      let byteCapReached = false
      let resolved = false
      let exited = false
      let firstDataAt = 0

      // Effective abort signal: per-task override (for background tasks) or conversation-level signal.
      const effectiveAbortSignal = overrideAbortSignal ?? this.abortSignal

      // On Windows with bash-like shells (Git Bash / MSYS2), non-ASCII
      // characters in command-line arguments get corrupted: MSYS2's runtime
      // converts the UTF-16 command line to the system ANSI code page (e.g.
      // CP936/GBK) during process startup — before bash or LANG=C.UTF-8
      // take effect. This causes any CJK characters in the command to be
      // garbled, making bash treat the entire string as a filename (exit 127).
      //
      // Fix: pipe the command through stdin as raw UTF-8 bytes, completely
      // bypassing MSYS2's command-line argument parsing. Bash reads from
      // stdin in non-interactive mode and executes the command correctly.
      // Note: stdin was already "ignore" (commands couldn't read stdin anyway),
      // so changing to "pipe" has no practical side effects.

      // Early return if already aborted — avoid spawning a process just to kill it.
      if (effectiveAbortSignal?.aborted) {
        resolve({
          output:
            "<execute_metadata>\nUser aborted the command, process has been killed\n</execute_metadata>\n\n<no output>",
          exitCode: 130,
          truncated: false
        })
        return
      }

      const shellBase = path.basename(shell).replace(/\.exe$/i, "")
      const isBashOnWin = isWindows && ["bash", "sh", "zsh"].includes(shellBase)
      const allowInteractiveGitAuth = isWindows && LocalSandbox.isGitInteractiveAuthCommand(command)
      const spawnEnv = allowInteractiveGitAuth
        ? LocalSandbox.buildInteractiveGitEnv(executionEnv)
        : executionEnv

      const useWindowsBackgroundJob = isWindows && options?.background === true
      const windowsBackgroundShellKind = isBashOnWin
        ? "stdin"
        : ["powershell", "pwsh"].includes(shellBase)
          ? "powershell"
          : shellBase === "cmd"
            ? "cmd"
            : "stdin"
      const windowsHandoff = isWindows ? options?.handoff : undefined
      const proc = windowsHandoff
        ? LocalSandbox.spawnWindowsHandoffProcess(
            shell,
            isBashOnWin
              ? ""
              : /^(?:.*\\)?cmd(?:\.exe)?$/i.test(shell)
                ? `/d /s /c "${command}"`
                : `-c ${LocalSandbox.quoteWindowsChildArgument(command)}`,
            {
              cwd: effectiveCwd,
              env: spawnEnv,
              windowsHide: !allowInteractiveGitAuth,
              pipeInput: isBashOnWin,
              allowForegroundBreakaway: true
            },
            windowsHandoff
          )
        : useWindowsBackgroundJob
          ? spawn(
              resolveWindowsBackgroundJobControllerPath(),
              [shell, windowsBackgroundShellKind],
              {
                cwd: effectiveCwd,
                env: spawnEnv,
                stdio: ["pipe", "pipe", "pipe"],
                detached: false,
                windowsHide: !allowInteractiveGitAuth
              }
            )
          : isBashOnWin
            ? spawn(shell, [], {
                cwd: effectiveCwd,
                env: spawnEnv,
                stdio: ["pipe", "pipe", "pipe"],
                detached: false,
                windowsHide: !allowInteractiveGitAuth
              })
            : spawn(command, {
                shell,
                cwd: effectiveCwd,
                env: spawnEnv,
                stdio: ["ignore", "pipe", "pipe"],
                detached: !isWindows,
                windowsHide: !allowInteractiveGitAuth
              })

      if ((isBashOnWin || useWindowsBackgroundJob) && proc.stdin) {
        proc.stdin.on("error", () => {
          /* swallow: proc 'error'/'close' handles it */
        })
        proc.stdin.write(command + "\n")
        proc.stdin.end()
      }

      console.log(
        `[LocalSandbox] executeOnce: spawned pid=${proc.pid} shell=${shellBase} at +${Date.now() - onceStartMs}ms`
      )
      if (!proc.pid) {
        console.warn(`[LocalSandbox] WARNING: spawn returned no pid — process may not have started`)
      }
      LocalSandbox.activeProcesses.add(proc)
      if (!windowsHandoff) LocalSandbox.trackShellHandoffProcess(proc, options?.handoff)

      let windowsExitTimerId: ReturnType<typeof setTimeout> | null = null
      let timedOut = false
      let aborted = false
      /** After kill, if close doesn't fire within 2s, force-resolve (like Codex IO_DRAIN_TIMEOUT). */
      let drainTimerId: ReturnType<typeof setTimeout> | null = null
      const stdoutLiveDecoder = options?.onData ? this.createShellOutputDecoder(isWindows) : null
      const stderrLiveDecoder = options?.onData ? this.createShellOutputDecoder(isWindows) : null

      let termination: Promise<void> | undefined
      const killProc = (): void => {
        termination ??= LocalSandbox.terminateProcessTree(
          proc,
          () => exited,
          options?.waitForProcessTree === true
        )
        options?.onTermination?.(termination)
      }

      const cmdTimeout = timeoutMs ?? this.timeout
      const timeoutId = LocalSandbox.shellProcessTimeout(proc, options?.handoff, cmdTimeout, () => {
        if (resolved || timedOut || aborted) return
        timedOut = true
        killProc()
        // Give close event up to 2s to fire (drain remaining output).
        // If it doesn't come, force-resolve with whatever we have.
        drainTimerId = setTimeout(() => {
          collectAndResolve(null, "SIGKILL")
        }, LocalSandbox.IO_DRAIN_TIMEOUT_MS)
      })

      const abortHandler = (): void => {
        if (resolved || timedOut || aborted) return
        aborted = true
        clearTimeout(timeoutId)
        killProc()
        drainTimerId = setTimeout(() => {
          collectAndResolve(null, "SIGKILL")
        }, LocalSandbox.IO_DRAIN_TIMEOUT_MS)
      }
      if (effectiveAbortSignal) {
        effectiveAbortSignal.addEventListener("abort", abortHandler, { once: true })
      }

      proc.stdout?.on("data", (chunk: Buffer) => {
        if (!firstDataAt) {
          firstDataAt = Date.now()
          console.log(
            `[LocalSandbox] first data at +${firstDataAt - onceStartMs}ms pid=${proc.pid}`
          )
        }
        this.emitLiveOutput(stdoutLiveDecoder, chunk, options?.onData)
        if (byteCapReached) return
        stdoutChunks.push(chunk)
        totalBytes += chunk.length
        if (totalBytes >= this.maxOutputBytes) byteCapReached = true
      })

      proc.stderr?.on("data", (chunk: Buffer) => {
        if (!firstDataAt) {
          firstDataAt = Date.now()
          console.log(
            `[LocalSandbox] first data at +${firstDataAt - onceStartMs}ms pid=${proc.pid}`
          )
        }
        this.emitLiveOutput(stderrLiveDecoder, chunk, options?.onData)
        if (byteCapReached) return
        stderrChunks.push(chunk)
        totalBytes += chunk.length
        if (totalBytes >= this.maxOutputBytes) byteCapReached = true
      })

      const collectAndResolve = (code: number | null, signal: string | null): void => {
        if (resolved) {
          console.log(`[LocalSandbox] collectAndResolve: skip (already resolved), pid=${proc.pid}`)
          return
        }
        try {
          const elapsed = Date.now() - onceStartMs
          const reason = aborted ? "abort" : timedOut ? "timeout" : "normal"
          console.log(
            `[LocalSandbox] collectAndResolve: pid=${proc.pid}, reason=${reason}, code=${code}, signal=${signal}, elapsed=${elapsed}ms, bytes=${totalBytes}`
          )
          resolved = true
          exited = true
          LocalSandbox.activeProcesses.delete(proc)
          clearTimeout(timeoutId)
          if (drainTimerId) clearTimeout(drainTimerId)
          if (windowsExitTimerId) clearTimeout(windowsExitTimerId)
          if (effectiveAbortSignal) effectiveAbortSignal.removeEventListener("abort", abortHandler)

          this.endLiveOutput([stdoutLiveDecoder, stderrLiveDecoder], options?.onData)
          const stdoutText = this.decodeShellOutputChunks(stdoutChunks, isWindows)
          const stderrText = this.decodeShellOutputChunks(stderrChunks, isWindows)

          let output = ""
          if (stdoutText.length > 0) output += stdoutText
          if (stderrText.length > 0) {
            const prefixed = stderrText
              .split("\n")
              .filter((line) => line.length > 0)
              .map((line) => `[stderr] ${line}`)
              .join("\n")
            if (prefixed) {
              output += (output ? "\n" : "") + prefixed + (stderrText.endsWith("\n") ? "\n" : "")
            }
          }

          let truncated = false
          if (output.length > this.maxOutputBytes) {
            output = output.slice(0, this.maxOutputBytes)
            output += `\n\n... Output truncated at ${this.maxOutputBytes} bytes.`
            truncated = true
          }
          if (!output.trim()) {
            output = "<no output>"
          }

          // Add metadata prefix for abort/timeout, override exitCode
          if (aborted) {
            const metadata = `<execute_metadata>\nUser aborted the command, process has been killed\n</execute_metadata>\n\n`
            resolve({ output: metadata + output, exitCode: 130, truncated })
          } else if (timedOut) {
            const isBackgroundCap = options?.background === true
            if (isBackgroundCap) {
              // Background absolute-cap kill: deliberately omit the timeout
              // SENTINEL/REASON strings so this does NOT satisfy
              // isSparseSandboxTimeoutOutput and never triggers the
              // sandbox-escape retry path. capReached marks it explicitly.
              const metadata = `<execute_metadata>\nBackground task reached the absolute maximum runtime (${(cmdTimeout / 1000 / 60).toFixed(0)} min) and was terminated; partial output is preserved.\n</execute_metadata>\n\n`
              resolve({ output: metadata + output, exitCode: 124, truncated, capReached: true })
            } else {
              const metadata = LocalSandbox.createTimeoutMetadata(cmdTimeout)
              resolve({ output: metadata + output, exitCode: 124, truncated })
            }
          } else {
            const result = { output, exitCode: signal ? null : code, truncated }
            if (foregroundCommandCall.getStore() && result.exitCode !== null) observedProcessExits.add(result)
            resolve(result)
          }
        } catch (err) {
          // Encoding detection or incremental decoding can throw on unusual binary output.
          // Ensure the promise always resolves — a stuck promise means the UI hangs on RUNNING forever.
          console.error(`[LocalSandbox] collectAndResolve error: pid=${proc.pid}`, err)
          resolved = true
          LocalSandbox.activeProcesses.delete(proc)
          clearTimeout(timeoutId)
          if (drainTimerId) clearTimeout(drainTimerId)
          if (windowsExitTimerId) clearTimeout(windowsExitTimerId)
          if (effectiveAbortSignal) effectiveAbortSignal.removeEventListener("abort", abortHandler)
          resolve({
            output: `Error processing command output: ${err instanceof Error ? err.message : String(err)}`,
            exitCode: code ?? 1,
            truncated: false
          })
        }
      }

      // On Windows, .bat files may spawn child processes that inherit pipe handles.
      // The 'close' event waits for all handles to close (including orphaned children),
      // which can block indefinitely. Listen for 'exit' and resolve after a grace period.
      if (isWindows) {
        proc.on("exit", (code, signal) => {
          console.log(
            `[LocalSandbox] event=exit pid=${proc.pid} code=${code} signal=${signal} at +${Date.now() - onceStartMs}ms resolved=${resolved}`
          )
          exited = true
          windowsExitTimerId = setTimeout(() => {
            LocalSandbox.collectAfterWindowsHandoffControl(proc, () =>
              collectAndResolve(code, signal as string | null)
            )
          }, 500)
        })
      }

      proc.on("close", (code, signal) => {
        console.log(
          `[LocalSandbox] event=close pid=${proc.pid} code=${code} signal=${signal} at +${Date.now() - onceStartMs}ms resolved=${resolved}`
        )
        exited = true
        if (
          !isWindows &&
          !aborted &&
          !timedOut &&
          (options?.handoff?.promoted.aborted ||
            (options?.background === true && this.worktreeIsolation))
        ) {
          killProc()
          void termination?.finally(() => collectAndResolve(code, signal as string | null))
          return
        }
        LocalSandbox.collectAfterWindowsHandoffControl(proc, () =>
          collectAndResolve(code, signal as string | null)
        )
      })

      proc.on("error", (err) => {
        console.log(
          `[LocalSandbox] event=error pid=${proc.pid} err=${(err as Error).message} at +${Date.now() - onceStartMs}ms resolved=${resolved}`
        )
        if (resolved) return
        resolved = true
        exited = true
        LocalSandbox.activeProcesses.delete(proc)
        clearTimeout(timeoutId)
        if (drainTimerId) clearTimeout(drainTimerId)
        if (windowsExitTimerId) clearTimeout(windowsExitTimerId)
        if (effectiveAbortSignal) effectiveAbortSignal.removeEventListener("abort", abortHandler)
        this.endLiveOutput([stdoutLiveDecoder, stderrLiveDecoder], options?.onData)
        resolve({
          output: `Error: Failed to execute command: ${err.message}`,
          exitCode: 1,
          truncated: false
        })
      })
    })
  }
}
