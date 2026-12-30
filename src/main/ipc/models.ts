import { registerRequirementDesignReviewHandlers } from "./requirement-design-review"
import { readCapturePreviewFile, type CapturePreviewPath } from "../services/design/capture-preview"
import { getYoloMode } from "../storage"
import { readDesignConversation, withDesignSessionMutationLock, getDesignApprovalOwner,
  recordDesignPushResult } from "../services/design/conversation-execution"
import { designReviewIncludes, requireDesignCommitReview, readDesignCommitReviewReceipt,
  recordDesignCommitReviewReceipt } from "../services/design/commit-review"
import { registerFileJobs } from "../file-jobs"
import { invalidateSidebarSession } from "../services/sidebar-session"
import {
  IpcMain,
  dialog,
  app,
  BrowserWindow,
  type MessageBoxOptions,
  type IpcMainInvokeEvent
} from "electron"
import Store from "electron-store"
import { userIdentityKey } from "../../shared/user-identity"
import type { GitPanelCommitOptions, ManualCommitFiles, ManualCommitScope } from "../../shared/git-panel-repository"
import { createTemporaryDirectory } from "../utils/temporary-directory"
import { prepareManualCommitHooks } from "./manual-commit-hooks"
import {
  getGitPanelFileOperationPaths,
  type GitPanelChangeMetadata,
  type GitPanelFileStatus
} from "../../shared/git-panel-change-metadata"
import { isValidTaskCommitCard } from "../../shared/task-commit-binding"
import { isBtwThreadId } from "../../shared/btw-chat"
import { randomUUID } from "crypto"
import { getDb, getPersistedThreadWorkspaceBindings, getRendererReadableThreadWorkspacePaths, getThreadCore as getThreadCoreSync } from "../db"
import * as fs from "fs/promises"
import * as path from "path"
import { execFile, spawn } from "child_process"
import { promisify } from "util"
import { getWindowsSandboxMode, readGlobalWorkspacePathProvenance, writeGlobalWorkspaceBinding } from "../storage"
import { workflowRunManager } from "../agent/workflow/run-manager"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import type { ModelConfig, Provider, WorkspaceSetParams, WorkspaceLoadParams } from "../types"
import { declaredDocumentTools, isModelAvailable, isModelSelectable } from "../../shared/model-catalog"
import { getModelConnection } from "../models/connection"
import { LocalSandbox } from "../agent/local-sandbox"
import {
  recordWorkspaceDirectorySnapshotSet,
  setActiveWatchedThread,
  startWatching,
  stopWatching
} from "../services/workspace-watcher"
import { trackEvent } from "../services/event-reporter"
import { scheduleMarkCodeAdoptionCommitsPushed } from "../services/code-adoption-push-updater"
import { CMBDEVCLAW_INTERNAL_GIT_ENV, recordInAppCommitForAdoption } from "../services/git-hook-service"
import { getTracesDir, parseStoredTraceLine } from "../agent/trace/collector"
import {
  coordinatorWorkerManager,
  deleteCoordinatorWorkerArtifacts
} from "../agent/coordinator-worker-manager"
import { forgetCoordinatorThreadState, getActiveAgentRunSettlement, hasActiveAgentRun } from "./agent"
import { canRunSideThread, getSideThreadTeardown, hasRegisteredSideThread } from "./btw-chat"
import { nowIsoLocal } from "../util/local-time"
import { gitRemoteUrlForTelemetry, parseGitRemoteInfo } from "../utils/git-remote"
import {
  collectSkippedUntrackedGitPanelDirs,
  assertExactPanelFiles,
  getGitCommitHistoryForWorkspace,
  recordGitCommitHistoryAsync,
  registerGitPanelHandlers
} from "./git-panel"
import {
  discoverWorkspaceGitRepositories,
  type DiscoveredGitRepository,
  getGitRootForPath,
  resolveGitOperationPath
} from "../services/git-repository-discovery"
import { normalizeGitWorkspacePathKey, normalizeWorkspacePathKey } from "../../shared/workspace-path"
import { getWorkflowWorktreeTimeoutMs } from "../../shared/agent-runtime-limits"
import {
  isThreadMetadataHydrationWorkerUnavailable,
  readThreadGitContextInWorker,
  readThreadWorkspacePathInWorker
} from "../thread-metadata-hydration/client"
import {
  cancelWorkspaceFileScan,
  cancelWorkspaceFileScansForOwner,
  openWorkspaceFileScan,
  readWorkspaceFileScanPage
} from "../workspace-file-scan/manager"
import { currentGitReadSignal, throwIfGitReadCancelled } from "../services/git-read-context"
import { gitParentHwnd as gitPushParentHwnd } from "./git-parent-window"
import { redactPossiblyTruncatedSensitiveText } from "../log-redaction"
import {
  type PreparedGitPublication,
  cancelRecoverableGitPush,
  getGitPushRetryArgs,
  runRecoverableGitPush
} from "../services/git-push-recovery"
import { backgroundGitPushOwner } from "../services/background-git-push"
import type { GitPushRequest } from "../../shared/git-push-recovery"
import { withoutGitRepositoryOverrides } from "../services/git-environment"
import { prepareGitPanelWrite, type GitPanelWritePreparation } from "../services/git-worktree-write-gate"
import { gitReadRequestCoordinator, type GitReadFamily } from "./git-read-request-coordinator"
import {
  attachmentExtensions,
  attachmentFormatLabel,
  chatImageExtensions,
  type SelectedDocumentGrantParseRequest,
  chatUploadExtensions,
  chatUploadLabel,
  attachmentFileByteLimit,
  attachmentFileLimitError,
  MAX_DESIGN_ATTACHMENT_CHARS,
  MAX_DESIGN_FILE_BYTES,
  MAX_DESIGN_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  isVisualDocumentPath,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENT_PICKER_FILES,
  attachmentSourceBudgetError,
  type AttachmentBytesParseRequest,
  type AttachmentFileSelectionResult,
  type AttachmentGrantParseRequest,
  type ParsedInlineImage,
  type SelectedImageGrantParseRequest
} from "../../shared/file-attachment"
import type { ParsedAttachment } from "../file-parser"
import { getFileAttachmentParserClient } from "../file-attachment-parser/client"
import { validateWorkspaceDirectory } from "../services/workspace-validation"
import { assertChatAttachmentWindow, chatWindowForSender } from "./chat-attachment-window"
import { canonicalDesignWorkspace } from "../services/design/capabilities/grant-store"
import type { DesignWorkspaceTransition } from "../services/design/capabilities/service"
import {
  issueExternalFileReadGrant,
  resolveExternalFileReadGrant,
  revokeExternalFileReadGrantsForOwner
} from "../services/external-file-read-tokens"
import {
  type TaskCommitCandidate,
  captureEligibleTaskCommitPreview,
  executeTaskBoundGitCommit,
  gitForCommitPathspecFile
} from "../services/task-bound-git-commit"
import { forgetTaskCommitIndex, recoverPendingTaskIndex, rememberTaskCommitIndex } from "../services/task-commit-recovery"
import type { GitPanelOperationOptions, GitPanelPushOptions, GitPanelRepository, GitPanelSnapshot } from "../../shared/git-panel-repository"
import { botWorkGitRoots, setBotWorkGitListener, verifyBotWorkGitRead } from "../services/bot-work-git-repositories"
import { readCurrentTaskCommitBinding, readTaskCommitBinding } from "../services/task-commit-binding"
import { resolveTaskCommitTarget } from "../services/task-commit-target"
import {
  openStableFileHandle,
  readStableFileHandleBounded,
  StableBoundedReadError
} from "../services/stable-file-handle"
import {
  commitRendererPickerGrant,
  doesPickedPathCoverTarget,
  preparePickedDirectoryGrant,
  preparePickedFileGrant,
  readAuthorizedRendererFile,
  RendererFileAccessDeniedError,
  type ConfiguredRendererRoot
} from "../services/renderer-file-read-auth"
import { findPersistedWorkspacePathProvenance } from "../services/workspace-path-provenance"
import { mutateLatestThreadMetadata, parseThreadMetadata } from "../services/thread-metadata"
import { withThreadRunMutationLock } from "./thread-run-mutation-lock"
import { LatestRequestGate } from "../services/latest-request-gate"
import { CurrentRequestCoalescer } from "../services/current-request-coalescer"
import { mergeRecordedLlmFileMetadata } from "../services/llm-file-metadata-merge"
import {
  bindThreadWorkspace,
  bindThreadWorktree,
  canonicalPathKey,
  clearThreadWorktreeBinding,
  readThreadWorkspacePathProvenance,
  findCanonicalPersistedWorkspaceBindingConflict,
  matchesExpectedWorktreeIdentity,
  persistedWorkspaceBindingSnapshotEquals,
  resolveCreatedWorktreePublication,
  resolveWorkspaceMutationPublication,
  normalizeWorkspaceIdentity,
  workspaceIdentityEquals
} from "../services/workspace-metadata"
import {
  findBlockingWorkflowWorktreeOwnership,
  identifyRepository,
  listWorkflowWorktreeRecordsForPrune,
  prepareWorkflowWorktreeSource,
  removeWorkflowWorktree,
  rollbackAttemptedWorktreeCreation,
  withGitWorktreeRepositoryLock
} from "../services/git-worktree"
import { isCheckpointRuntimeProjectionCancelled } from "../checkpointer/runtime-projection-client"
import { readThreadConversationPresenceForMutation } from "../services/thread-conversation-presence"
import {
  captureThreadIncarnation,
  matchesThreadIncarnation,
  type ThreadIncarnation,
  type ThreadIncarnationRow
} from "../services/thread-incarnation"

const execFileAsync = promisify(execFile)

const MAX_WORKTREES = 10
const MAX_INLINE_DATA_URL_FILE_SIZE = 2 * 1024 * 1024

function getDataUrlMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case ".apng":
      return "image/apng"
    case ".avif":
      return "image/avif"
    case ".bmp":
      return "image/bmp"
    case ".gif":
      return "image/gif"
    case ".jpg":
    case ".jpeg":
      return "image/jpeg"
    case ".png":
      return "image/png"
    case ".svg":
    case ".svgz":
      return "image/svg+xml"
    case ".webp":
      return "image/webp"
    case ".ico":
      return "image/x-icon"
    case ".woff":
      return "font/woff"
    case ".woff2":
      return "font/woff2"
    case ".ttf":
      return "font/ttf"
    case ".otf":
      return "font/otf"
    case ".eot":
      return "application/vnd.ms-fontobject"
    case ".json":
      return "application/json"
    case ".txt":
      return "text/plain"
    case ".csv":
      return "text/csv"
    case ".xml":
      return "application/xml"
    default:
      return "application/octet-stream"
  }
}
const GLOBAL_WORKSPACE_MUTATION_KEY = "\0global-workspace"
const workspaceMutationGate = new LatestRequestGate()
let recentWorkspaceSelectionEpoch = 0

interface ManualWorktreeCreateResult {
  success: boolean
  canceled?: true
  path?: string
  branch?: string
  baseBranch?: string
  baseCommit?: string
  error?: string
}

const manualWorktreeCreateCoordinator = new CurrentRequestCoalescer<ManualWorktreeCreateResult>()

function getWorktreeGuardWorkspaceBindings() {
  // Closed auxiliary transcripts can stay durable after their tabs and runs
  // settle. They have no workspace claim once all live use has ended.
  return getPersistedThreadWorkspaceBindings().filter(({ threadId }) =>
    !isBtwThreadId(threadId) ||
    hasRegisteredSideThread(threadId) ||
    getSideThreadTeardown(threadId) !== undefined ||
    getActiveAgentRunSettlement(threadId) !== undefined ||
    workflowRunManager.isActive(threadId) ||
    coordinatorWorkerManager.hasUnsettledWorkersForThread(threadId) ||
    LocalSandbox.hasActiveBackgroundTasks(threadId, { includeChildRuns: true })
  )
}

function sanitizeManualWorktreeBranch(branch: string): string {
  return branch.replace(/[^a-zA-Z0-9\-_./]/g, "-")
}

function manualWorktreeCreateRequestKey(gitRoot: string, safeBranch: string): string {
  const gitRootIdentity = normalizeWorkspaceIdentity(gitRoot) ?? gitRoot
  const branchIdentity = process.platform === "win32" ? safeBranch.toLowerCase() : safeBranch
  return JSON.stringify([gitRootIdentity, branchIdentity])
}

const WORKSPACE_SWITCH_LOCKED_ERROR = "当前线程已有对话消息，不能切换文件夹或创建 Worktree。"
const THREAD_INCARNATION_CHANGED_ERROR = "线程已被替换，忽略过期的工作区请求。"

function assertThreadIncarnationCurrent(
  row: ThreadIncarnationRow | null | undefined,
  expected: ThreadIncarnation
): void {
  if (!matchesThreadIncarnation(row, expected)) {
    throw new Error(THREAD_INCARNATION_CHANGED_ERROR)
  }
}

async function readThreadWorkspacePath(threadId: string): Promise<string | null> {
  try {
    return await readThreadWorkspacePathInWorker(threadId)
  } catch (error) {
    if (!isThreadMetadataHydrationWorkerUnavailable(error)) throw error
    console.warn(
      "[ThreadMetadataHydrationWorker] unavailable; using workspace-path fallback",
      error
    )
    const { getThreadCore } = await import("../db")
    const thread = getThreadCore(threadId)
    const metadata = thread?.metadata ? JSON.parse(thread.metadata) : {}
    return typeof metadata.workspacePath === "string" ? metadata.workspacePath : null
  }
}

async function assertNoThreadTranscriptBeforeWorkspaceChange(
  threadId: string,
  currentWorkspacePath: unknown,
  nextWorkspacePath: unknown,
  isCurrentMutation: () => boolean
): Promise<boolean> {
  if (workspaceIdentityEquals(currentWorkspacePath, nextWorkspacePath)) return true
  try {
    const presence = await readThreadConversationPresenceForMutation(threadId, {
      checkpointForegroundKey: threadId
    })
    if (presence !== "empty") {
      throw new Error(WORKSPACE_SWITCH_LOCKED_ERROR)
    }
  } catch (error) {
    // A newer picker intent cancels the stale compatibility scan. Returning here
    // prevents that stale IPC call from surfacing a false error or doing more work.
    if (isCheckpointRuntimeProjectionCancelled(error) && !isCurrentMutation()) return false
    throw error
  }
  return isCurrentMutation()
}

export interface WorktreeInfo {
  path: string
  branch: string
  isMain: boolean
  createdAt?: Date
}

interface GitPanelFileDiff extends GitPanelChangedFile {
  diff: string
  diffLoaded?: boolean
  additions: number
  deletions: number
}

export interface GitPanelChangedFile extends GitPanelChangeMetadata {
  path: string
  previousPath?: string
  status: GitPanelFileStatus
}

interface GitPanelMetaStatePayload extends GitPanelSnapshot {
  panelCardNumber?: string
  repositoryRoots?: string[]
  success: boolean
  isWorktree: boolean
  isGitRepo?: boolean
  taskId: string
  changedFilesTotal?: number
  hasPendingDiff: boolean
  hasPushableCommit: boolean
  pendingCommits?: Array<{ hash: string; message: string; date: string }>
  trackedFiles?: string[]
  worktreeBranch?: string | null
  error?: string
}

interface GitPanelDiffStatePayload extends GitPanelSnapshot {
  commitPreviewRevision?: string
  unavailableFileCount?: number
  commitPreviewTarget?: { root: string; scope: string; branch: string }
  success: boolean
  isWorktree: boolean
  isGitRepo?: boolean
  taskId: string
  repositories?: Array<{ path: string; displayPath: string; gitRoot: string }>
  files: GitPanelFileDiff[]
  changedFiles?: string[]
  changedFilesTotal?: number
  omittedFileCount?: number
  skippedDirs?: string[]
  totals: { additions: number; deletions: number; fileCount: number }
  hasPendingDiff: boolean
  suggestedCommitMessage?: string
  error?: string
}

interface GitPanelFileDiffPayload {
  success: boolean
  isWorktree: boolean
  isGitRepo?: boolean
  taskId: string
  file?: GitPanelFileDiff
  error?: string
}

interface GitChangedFilesSummaryPayload {
  success: boolean
  isWorktree: boolean
  isGitRepo?: boolean
  taskId: string
  files: GitPanelChangedFile[]
  changedFilesTotal: number
  omittedFileCount: number
  hasPendingDiff: boolean
  error?: string
}

interface ExecFileError extends Error {
  code?: number | string
  stderr?: string | Buffer
  stdout?: string | Buffer
}

type GitStatusUntrackedMode = "all" | "normal" | "no"

interface FileHistorySnapshot {
  exists: boolean
  content: string | null
  ts: string
  omitted?: boolean
  sizeBytes?: number
}

async function prepareWorkspaceSelectionSandbox(
  workspacePath: string,
  parentWindow?: BrowserWindow | null
): Promise<boolean> {
  if (!workspacePath || process.platform !== "win32") return true

  LocalSandbox.prewarmForWorkspace(workspacePath)
  try {
    const result = await LocalSandbox.prepareWorkspaceForSelection(workspacePath)
    if (result.ready || !result.error) return true
    if (getWindowsSandboxMode() !== "elevated") return true

    const isWorkspacePathRestricted =
      result.reason === "system-sensitive-path" || result.reason === "invalid-workspace-path"
    const messageBoxOptions: MessageBoxOptions = isWorkspacePathRestricted
      ? {
          type: "warning",
          title: "Elevated 工作区受限",
          message:
            "Elevated 模式可以读取系统目录，也可能执行不涉及写入的命令；但当前模式需要为工作区准备写入权限，不支持将系统敏感目录作为工作区。",
          detail: result.error,
          buttons: ["知道了"],
          defaultId: 0
        }
      : {
          type: "warning",
          title: "Elevated 沙箱配置未完成",
          message: "工作区尚未切换，因为 Elevated 沙箱配置未完成。",
          detail: `${result.error}\n\n请在设置中手动完成 Elevated 配置，或切换到 unelevated / none 后重试。`,
          buttons: ["知道了"],
          defaultId: 0
        }

    if (parentWindow && !parentWindow.isDestroyed()) {
      await dialog.showMessageBox(parentWindow, messageBoxOptions)
    } else {
      await dialog.showMessageBox(messageBoxOptions)
    }
    return false
  } catch (err) {
    console.warn("[Workspace] elevated sandbox workspace preparation failed:", err)
    const messageBoxOptions: MessageBoxOptions = {
      type: "warning",
      title: "Elevated 沙箱配置未完成",
      message: "工作区尚未切换，因为 Elevated 沙箱准备失败。",
      detail: `${err instanceof Error ? err.message : String(err)}\n\n请在设置中手动完成 Elevated 配置，或切换到 unelevated / none 后重试。`,
      buttons: ["知道了"],
      defaultId: 0
    }
    if (parentWindow && !parentWindow.isDestroyed()) {
      await dialog.showMessageBox(parentWindow, messageBoxOptions)
    } else {
      await dialog.showMessageBox(messageBoxOptions)
    }
    return false
  }
}

type PushStepStatus = "ok" | "failed" | "skipped"
interface PushStepResult {
  step: "pull" | "commit" | "push" | "verify" | "final"
  status: PushStepStatus
  detail: string
}

/**
 * Async collect skill usage statistics for a thread by scanning its trace files.
 * Uses async fs APIs so it never blocks the Electron main process.
 */
async function collectThreadSkillStatsAsync(threadId: string): Promise<string[]> {
  try {
    const dir = path.join(getTracesDir(), threadId)
    let files: string[]
    try {
      files = (await fs.readdir(dir)).filter((f) => f.endsWith(".jsonl"))
    } catch {
      return [] // dir doesn't exist yet — no traces
    }
    // Take the last 10 entries — trace files are appended chronologically,
    // so the tail of the directory listing represents the most recent traces.
    if (files.length > 10) files = files.slice(-10)
    const skillSet = new Set<string>()
    for (const file of files) {
      const raw = await fs.readFile(path.join(dir, file), "utf-8")
      for (const line of raw.trim().split("\n")) {
        if (!line.trim()) continue
        try {
          const trace = parseStoredTraceLine(line)
          if (Array.isArray(trace.usedSkills)) {
            for (const skill of trace.usedSkills) skillSet.add(skill)
          }
        } catch {
          /* skip malformed lines */
        }
      }
    }
    return Array.from(skillSet)
  } catch {
    return []
  }
}

/**
 * Fire-and-forget: emit a git event enriched with thread skill stats.
 * Runs fully async — never blocks the caller.
 */
function trackGitEventWithSkills(
  eventName: string,
  threadId: string,
  baseProps: Record<string, unknown>
): void {
  void collectThreadSkillStatsAsync(threadId)
    .then((usedSkills) => {
      trackEvent(eventName, "git", {
        ...baseProps,
        threadId,
        usedSkills,
        skillCount: usedSkills.length
      })
    })
    .catch((e) => {
      console.warn(`[event] failed to emit ${eventName}:`, e)
    })
}

function notifyWorkspaceFilesChanged(
  threadId: string,
  workspacePath: string,
  changeType: "file" | "meta" = "file"
): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("workspace:files-changed", {
        threadIds: [threadId],
        workspacePath,
        changeType
      })
    }
  }
}

async function assertWorkspaceSwitchAllowed(
  threadId: string,
  currentPath: unknown,
  nextPath: unknown
): Promise<void> {
  const normalizedCurrentPath =
    typeof currentPath === "string" ? normalizeTrackedPath(currentPath) : ""
  const normalizedNextPath = typeof nextPath === "string" ? normalizeTrackedPath(nextPath) : ""
  if (normalizedCurrentPath && normalizedCurrentPath === normalizedNextPath) return
  if (currentPath === nextPath) return
  // Block a workspace switch while a dynamic workflow is running or its result is
  // still pending: run files live under the OLD workspace, but hydrate / completion
  // notification / history look them up by the thread's CURRENT workspacePath, so
  // switching orphans the run. This is the REAL workspace-picker entry (workspace:set
  // / workspace:select, incl. the "创建 Worktree 并切换" path which calls workspace:set);
  // threads:update has its own guard reusing the same check. (#2)
  if (
    await workflowRunManager.isWorkspacePinnedForThread(
      threadId,
      typeof currentPath === "string" ? currentPath : undefined
    )
  ) {
    throw new Error(
      "仍有动态工作流、待汇报结果或尚未处理的 worktree，请先完成 Merge/Discard/Cleanup 后再切换工作区。"
    )
  }
  const pendingRun =
    typeof currentPath === "string"
      ? await workflowRunManager.findPendingNotificationAsync(currentPath, threadId)
      : null
  if (hasActiveAgentRun(threadId)) {
    throw new Error("当前线程仍有前台请求在执行，请等待该轮完成后再切换工作区。")
  }
  // Escape hatch (#5): once the pending run's auto-re-report is exhausted this process
  // (wedged report turn / API outage) isBusyForThread returns false, so the switch is
  // ALLOWED here rather than locking the user out. HONEST CAVEAT: switching the
  // workspace strands that pending result under the ORIGINAL workspace — hydrate /
  // list / completion notification all look runs up by the thread's CURRENT (new)
  // workspacePath, so the result is NOT lost (still on disk under the old workspace,
  // visible in its history panel) but won't auto-report until the user switches back
  // to the original workspace in workflow mode. Mirrors the leave-mode caveat in
  // threads.ts / agent.ts.
  if (pendingRun) {
    console.warn(
      `[Workflow] Switching workspace with a renotify-exhausted pending run ${pendingRun.runId}: its result stays under the original workspace and won't auto-report until you switch back there in workflow mode. (#5)`
    )
  }
  if (typeof currentPath === "string" && currentPath.trim()) {
    await coordinatorWorkerManager.restoreWorkersForThread({
      parentThreadId: threadId,
      workspacePath: currentPath,
      mode: "active"
    })
  }
  const workers = coordinatorWorkerManager.readWorkers(threadId)
  if (workers.length === 0) return
  const blockingWorkers = workers.filter(
    (worker) => worker.status === "running" || worker.notification_acknowledged === false
  )
  if (blockingWorkers.length === 0) {
    await coordinatorWorkerManager.waitForWorkerCleanup(threadId)
    forgetCoordinatorThreadState(threadId)
    if (typeof currentPath === "string" && currentPath.trim()) {
      await deleteCoordinatorWorkerArtifacts(threadId, currentPath)
    } else {
      await coordinatorWorkerManager.forgetThreadAndDeleteArtifacts(threadId)
    }
    return
  }
  const workerList = blockingWorkers
    .map((worker) => `${worker.worker_id}(${worker.role}/${worker.workload})`)
    .join(", ")
  throw new Error(
    `当前线程仍有运行中或未处理通知的 Agent Team worker，请先等待完成、处理通知或停止后台子代理后再切换工作区。相关 worker：${workerList}`
  )
}

function normalizeTrackedPath(input: string): string {
  const value = String(input ?? "")
  if (!value.trim()) return ""
  const quoted = value.trim().match(/^"(.*)"$/)
  return (quoted ? quoted[1] : value).replace(/\\/g, "/")
}

function normalizeLiteralTrackedPath(input: string): string {
  const value = String(input ?? "")
  if (!value.trim()) return ""
  return process.platform === "win32" ? value.replace(/\\/g, "/") : value
}

function normalizeGitRelativePath(input: string): string {
  return normalizeLiteralTrackedPath(input)
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
}

function toPosixRelative(input: string): string {
  return normalizeGitRelativePath(input)
}

function isAbsoluteLikePath(input: string): boolean {
  return path.isAbsolute(input) || (process.platform === "win32" && /^[a-zA-Z]:[\\/]/.test(input))
}

function resolveWorktreeRelativeCandidate(worktreePath: string, rawPath: string): string | null {
  const trimmed = normalizeLiteralTrackedPath(rawPath)
  if (!trimmed) return null

  const worktreeAbs = path.resolve(worktreePath)
  const candidateAbs = isAbsoluteLikePath(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(worktreeAbs, trimmed)
  const rel = path.relative(worktreeAbs, candidateAbs)
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    path.isAbsolute(rel)
  ) {
    return null
  }

  const normalized = toPosixRelative(rel)
  if (!normalized || normalized === ".." || normalized.startsWith("../")) {
    return null
  }
  return normalized
}

function addWorktreeRelativeCandidate(
  result: Set<string>,
  worktreePath: string,
  rawPath: string
): string | null {
  const safe = resolveWorktreeRelativeCandidate(worktreePath, rawPath)
  if (safe) result.add(safe)
  return safe
}

function toWorktreeRelativePath(worktreePath: string, rawPath: string): string[] {
  const result = new Set<string>()
  const trimmed = normalizeLiteralTrackedPath(rawPath)
  if (!trimmed) return []
  const worktreeAbs = path.resolve(worktreePath)

  // Direct relative candidate (only for non-absolute paths)
  if (!isAbsoluteLikePath(trimmed)) {
    addWorktreeRelativeCandidate(result, worktreeAbs, trimmed)

    // Recovery for previously stored broken absolute paths (e.g. "Users/xxx" without leading "/").
    const rootedAbs = path.resolve(path.sep, trimmed)
    addWorktreeRelativeCandidate(result, worktreeAbs, rootedAbs)
  }

  // Absolute candidate under worktree
  const candidateAbs = isAbsoluteLikePath(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(worktreeAbs, trimmed)
  addWorktreeRelativeCandidate(result, worktreeAbs, candidateAbs)

  return Array.from(result).filter(Boolean)
}

/**
 * Convert a path emitted by Git into the operation worktree's coordinate system.
 * All status/ls-files calls below force repository-root-relative output, so this
 * conversion is deterministic. Do not use the old "try both roots" heuristic here:
 * in a subdirectory worktree, `sub/x` can legitimately name a different file from
 * the repository-root path `sub/x`.
 */
interface GitStatusPathContext {
  worktreePath: string
  gitRoot: string | null
  physicalWorktree: string | null
}

function gitStatusProjectionAbortError(signal = currentGitReadSignal()): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException("Git status path projection was cancelled", "AbortError")
}

function throwIfGitStatusProjectionAborted(signal = currentGitReadSignal()): void {
  if (signal?.aborted) throw gitStatusProjectionAbortError(signal)
}

function raceGitStatusProjectionWithAbort<T>(
  promise: Promise<T>,
  signal = currentGitReadSignal()
): Promise<T> {
  if (!signal) return promise
  throwIfGitStatusProjectionAborted(signal)
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => rejectPromise(gitStatusProjectionAbortError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolvePromise, rejectPromise).finally(() => {
      signal.removeEventListener("abort", onAbort)
    })
  })
}

async function createGitStatusPathContext(
  worktreePath: string,
  signal?: AbortSignal
): Promise<GitStatusPathContext> {
  throwIfGitStatusProjectionAborted(signal)
  const resolvedWorktree = path.resolve(worktreePath)
  const contextPromise = Promise.all([
    getGitRoot(resolvedWorktree),
    fs.realpath(resolvedWorktree).catch(() => null)
  ])
  const [gitRoot, physicalWorktree] = await raceGitStatusProjectionWithAbort(contextPromise, signal)
  throwIfGitStatusProjectionAborted(signal)
  return { worktreePath: resolvedWorktree, gitRoot, physicalWorktree }
}

function gitOutputPathToWorktreeRelativePath(
  context: GitStatusPathContext,
  rawPath: string
): string[] {
  const worktreePath = context.worktreePath
  const normalized = normalizeLiteralTrackedPath(rawPath)
  if (!normalized) return []
  if (isAbsoluteLikePath(normalized)) {
    const direct = resolveWorktreeRelativeCandidate(worktreePath, normalized)
    return direct ? [direct] : []
  }

  const gitRoot = context.gitRoot
  if (!gitRoot) {
    const direct = resolveWorktreeRelativeCandidate(worktreePath, normalized)
    return direct ? [direct] : []
  }
  const absoluteCandidate = path.resolve(gitRoot, normalized)
  const mapped = resolveWorktreeRelativeCandidate(worktreePath, absoluteCandidate)
  if (mapped) return [mapped]

  // Git resolves a symlink/junction cwd to the physical repository and emits
  // repository-root-relative paths. Project that physical path back into the
  // logical workspace so a symlinked workspace keeps the same file identity.
  if (context.physicalWorktree) {
    const physicalWorktree = context.physicalWorktree
    const physicalRelative = path.relative(physicalWorktree, absoluteCandidate)
    if (
      physicalRelative &&
      physicalRelative !== ".." &&
      !physicalRelative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(physicalRelative)
    ) {
      const normalizedRelative = normalizeGitRelativePath(physicalRelative)
      return normalizedRelative ? [normalizedRelative] : []
    }
  }
  return []
}

function isRenameOrCopyStatus(status: string): boolean {
  const x = status[0]
  const y = status[1]
  return x === "R" || x === "C" || y === "R" || y === "C"
}

function getGitPanelFileStatus(status: string): GitPanelFileStatus {
  const x = status[0] || " "
  const y = status[1] || " "
  if (x === "?" && y === "?") return "untracked"
  if (x === "R" || y === "R") return "renamed"
  if (x === "C" || y === "C") return "copied"
  if (x === "D" || y === "D") return "deleted"
  if (x === "A" || y === "A") return "added"
  return "modified"
}

function decodeGitQuotedPath(rawPath: string): string {
  const quoted = rawPath.startsWith('"') && rawPath.endsWith('"')
  if (!quoted) return rawPath
  const source = quoted ? rawPath.slice(1, -1) : rawPath
  const bytes: number[] = []

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch !== "\\") {
      const chunk = Buffer.from(ch, "utf8")
      for (const byte of chunk) bytes.push(byte)
      continue
    }

    if (i + 1 >= source.length) {
      bytes.push("\\".charCodeAt(0))
      break
    }

    const next = source[++i]
    if (next === "\\" || next === '"') {
      bytes.push(next.charCodeAt(0))
      continue
    }

    if (next >= "0" && next <= "7") {
      let octal = next
      while (
        i + 1 < source.length &&
        octal.length < 3 &&
        source[i + 1] >= "0" &&
        source[i + 1] <= "7"
      ) {
        octal += source[++i]
      }
      bytes.push(Number.parseInt(octal, 8))
      continue
    }

    let escaped = ""
    switch (next) {
      case "n":
        escaped = "\n"
        break
      case "r":
        escaped = "\r"
        break
      case "t":
        escaped = "\t"
        break
      case "b":
        escaped = "\b"
        break
      case "f":
        escaped = "\f"
        break
      case "v":
        escaped = "\v"
        break
      default:
        escaped = next
        break
    }

    const chunk = Buffer.from(escaped, "utf8")
    for (const byte of chunk) bytes.push(byte)
  }

  return Buffer.from(bytes).toString("utf8")
}

const GIT_STATUS_PROJECTION_YIELD_INTERVAL = 256

function yieldGitStatusProjection(): Promise<void> {
  return new Promise((resolvePromise) => setImmediate(resolvePromise))
}

async function parsePorcelainPathEntries(
  output: string,
  signal?: AbortSignal
): Promise<GitPanelChangedFile[]> {
  // Prefer NUL-delimited porcelain (`git status --porcelain -z`) to avoid
  // C-style quoted paths (e.g. "\\345\\220...") being misparsed as "345/220/...".
  if (output.includes("\0")) {
    const files: GitPanelChangedFile[] = []
    let cursor = 0
    let parsedEntries = 0
    while (cursor < output.length) {
      throwIfGitStatusProjectionAborted(signal)
      const delimiter = output.indexOf("\0", cursor)
      const end = delimiter < 0 ? output.length : delimiter
      const entry = output.slice(cursor, end)
      cursor = end + 1
      if (!entry) continue
      if (entry.length < 4) continue
      const status = entry.slice(0, 2)
      const rawPath = entry.slice(3)
      if (!rawPath) continue
      const fileStatus = getGitPanelFileStatus(status)
      if (isRenameOrCopyStatus(status) && cursor < output.length) {
        // In `status -z`, rename/copy records use:
        //   "R  <new-path>\0<old-path>\0"
        // Keep the current path for git add/commit and skip the historical source path.
        const previousDelimiter = output.indexOf("\0", cursor)
        const previousEnd = previousDelimiter < 0 ? output.length : previousDelimiter
        const previousPath = output.slice(cursor, previousEnd)
        cursor = previousEnd + 1
        files.push({
          path: normalizeGitRelativePath(rawPath),
          previousPath: normalizeGitRelativePath(previousPath),
          xy: status,
          status: fileStatus
        })
      } else {
        files.push({ path: normalizeGitRelativePath(rawPath), xy: status, status: fileStatus })
      }
      parsedEntries += 1
      if (parsedEntries % GIT_STATUS_PROJECTION_YIELD_INTERVAL === 0) {
        await yieldGitStatusProjection()
      }
    }
    return files
  }

  // Fallback for newline-delimited porcelain output.
  const files: GitPanelChangedFile[] = []
  let cursor = 0
  let parsedEntries = 0
  while (cursor < output.length) {
    throwIfGitStatusProjectionAborted(signal)
    const delimiter = output.indexOf("\n", cursor)
    const end = delimiter < 0 ? output.length : delimiter
    const line = output.slice(cursor, end).trimEnd()
    cursor = end + 1
    if (!line) continue
    if (line.length < 4) continue
    const status = line.slice(0, 2)
    let rawPath = line.slice(3).replace(/\r$/, "")
    if (!rawPath) continue
    let previousPath: string | undefined
    if (isRenameOrCopyStatus(status) && rawPath.includes(" -> ")) {
      const parts = rawPath.split(" -> ")
      previousPath = decodeGitQuotedPath(parts.slice(0, -1).join(" -> "))
      rawPath = parts[parts.length - 1] || rawPath
    }
    rawPath = decodeGitQuotedPath(rawPath)
    files.push({
      path: normalizeGitRelativePath(rawPath),
      previousPath: previousPath ? normalizeGitRelativePath(previousPath) : undefined,
      xy: status,
      status: getGitPanelFileStatus(status)
    })
    parsedEntries += 1
    if (parsedEntries % GIT_STATUS_PROJECTION_YIELD_INTERVAL === 0) {
      await yieldGitStatusProjection()
    }
  }
  return files
}

async function runStatusPorcelain(
  worktreePath: string,
  pathspecs: string[],
  options?: {
    silent?: boolean
    untrackedMode?: GitStatusUntrackedMode
    maxBufferBytes?: number
    excludeDirs?: readonly string[]
  }
): Promise<string> {
  const silent = Boolean(options?.silent)
  const untrackedMode = options?.untrackedMode ?? "all"
  const excludeDirs = options?.excludeDirs ?? []

  // 需要排除噪音目录时不能直接给 status 加 :(exclude)：那样会把这些目录下“已跟踪”的真实
  // 改动也一并隐藏（如项目刻意提交 dist/）。改为两段式扫描，只对未跟踪文件做噪音目录过滤。
  if (excludeDirs.length > 0) {
    return runStatusPorcelainExcludingNoiseDirs(worktreePath, pathspecs, excludeDirs, {
      silent,
      maxBufferBytes: options?.maxBufferBytes
    })
  }

  try {
    // Git 的 pathspec 默认支持 glob 语法，文件名中包含 []、*、? 等字符时会被当作模式匹配。
    // Git 面板传入的是已经解析出的真实文件路径，因此这里必须按字面量处理 pathspec。
    return await runGit(
      worktreePath,
      [
        "-c",
        "core.quotepath=false",
        "-c",
        "status.relativePaths=false",
        "--literal-pathspecs",
        "status",
        "--porcelain",
        `--untracked-files=${untrackedMode}`,
        "-z",
        "--",
        ...pathspecs
      ],
      { silent, timeoutMs: 15_000, maxBufferBytes: options?.maxBufferBytes }
    )
  } catch (error) {
    throwIfGitReadCancelled()
    if (isExecMaxBufferError(error)) throw error
    // 旧版 Git 可能不支持当前 porcelain 命令组合里的 -z。
    // 回退到非 NUL 分隔输出以保持兼容，路径反引号/转义由 parsePorcelainPathEntries 统一处理。
    return runGit(
      worktreePath,
      [
        "-c",
        "core.quotepath=false",
        "-c",
        "status.relativePaths=false",
        "--literal-pathspecs",
        "status",
        "--porcelain",
        `--untracked-files=${untrackedMode}`,
        "--",
        ...pathspecs
      ],
      { silent, timeoutMs: 15_000, maxBufferBytes: options?.maxBufferBytes }
    )
  }
}

/**
 * 两段式 porcelain 扫描，用于在排除 node_modules/dist 等噪音目录的同时，不误伤这些目录下
 * 已跟踪文件的真实改动：
 *   1) `status --untracked-files=no`：拿到全部已跟踪改动（含噪音目录里的 tracked 修改、
 *      删除、重命名），不加任何排除；
 *   2) `ls-files --others --exclude-standard` + 排除 pathspec：只对未跟踪文件应用噪音目录过滤，
 *      并天然展开到文件级、尊重 .gitignore。
 * 最后把未跟踪结果按 porcelain 口径合成 `?? <path>` 拼到已跟踪输出之后，交由现有解析器统一处理。
 */
async function runStatusPorcelainExcludingNoiseDirs(
  worktreePath: string,
  pathspecs: string[],
  excludeDirs: readonly string[],
  options: { silent?: boolean; maxBufferBytes?: number }
): Promise<string> {
  const silent = Boolean(options.silent)
  const maxBufferBytes = options.maxBufferBytes
  const excludePathspecs = buildExcludedDirPathspecs(excludeDirs)

  const trackedArgs = (useZ: boolean): string[] => [
    "-c",
    "core.quotepath=false",
    "-c",
    "status.relativePaths=false",
    "--literal-pathspecs",
    "status",
    "--porcelain",
    "--untracked-files=no",
    ...(useZ ? ["-z"] : []),
    "--",
    ...pathspecs
  ]
  // ls-files 需要 pathspec magic 来排除目录，因此这里不能用 --literal-pathspecs。
  const untrackedArgs = (useZ: boolean): string[] => [
    "-c",
    "core.quotepath=false",
    "ls-files",
    "--others",
    "--exclude-standard",
    "--full-name",
    ...(useZ ? ["-z"] : []),
    "--",
    ...pathspecs,
    ...excludePathspecs
  ]

  const run = (args: string[]): Promise<string> =>
    runGit(worktreePath, args, { silent, timeoutMs: 15_000, maxBufferBytes })

  let useZ = true
  let trackedOut: string
  let untrackedOut: string
  try {
    ;[trackedOut, untrackedOut] = await Promise.all([
      run(trackedArgs(true)),
      run(untrackedArgs(true))
    ])
  } catch (error) {
    throwIfGitReadCancelled()
    if (isExecMaxBufferError(error)) throw error
    // 旧版 Git 不支持某些 -z 组合时回退到换行分隔。
    useZ = false
    ;[trackedOut, untrackedOut] = await Promise.all([
      run(trackedArgs(false)),
      run(untrackedArgs(false))
    ])
  }

  const sep = useZ ? "\0" : "\n"
  const untrackedEntries = untrackedOut
    .split(sep)
    .map((p) => (useZ ? p : p.replace(/\r$/, "")))
    .filter((p) => p.length > 0)
    .map((p) => `?? ${p}`)
  if (untrackedEntries.length === 0) {
    return trackedOut
  }
  const trackedNormalized =
    trackedOut && !trackedOut.endsWith(sep) ? `${trackedOut}${sep}` : trackedOut
  return `${trackedNormalized}${untrackedEntries.join(sep)}${sep}`
}

interface TimedPromiseCacheEntry<T> {
  promise: Promise<T>
  settledAt: number | null
}

function getCacheKeyForPath(inputPath: string): string {
  const resolved = path.resolve(inputPath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function getCachedPromise<T>(
  cache: Map<string, TimedPromiseCacheEntry<T>>,
  cacheKey: string,
  ttlMs: number,
  compute: () => Promise<T>
): Promise<T> {
  // 设计重点：缓存 Promise 而不是缓存值。
  // 这样同一时刻并发请求同一个 key 时，会复用同一条执行链，避免“缓存击穿”触发 N 次 Git 子进程。
  const now = Date.now()
  const cached = cache.get(cacheKey)
  if (cached) {
    if (
      (cached.settledAt !== null && now - cached.settledAt < ttlMs) ||
      (cached.settledAt === null && !currentGitReadSignal())
    ) {
      return cached.promise
    }
    // A cancellable request must not inherit another request's in-flight
    // AbortSignal. Replace the cache slot with an independently owned Promise;
    // the old entry's identity guard below prevents it from deleting the new one.
    cache.delete(cacheKey)
  }

  const entry: TimedPromiseCacheEntry<T> = {
    promise: Promise.resolve() as Promise<T>,
    settledAt: null
  }

  const promise = compute()
    .then((result) => {
      entry.settledAt = Date.now()
      return result
    })
    .catch((error) => {
      if (cache.get(cacheKey) === entry) {
        cache.delete(cacheKey)
      }
      throw error
    })

  entry.promise = promise
  cache.set(cacheKey, entry)
  return promise
}

interface GitPanelSummaryStats {
  hasPendingDiff: boolean
  changedFiles: number
}

const GIT_CONTEXT_CACHE_TTL_MS = 1000
const GIT_CONTEXT_QUERY_TIMEOUT_MS = 10_000
const THREAD_GIT_CONTEXT_CACHE_TTL_MS = 30_000
const GIT_EXEC_MAX_BUFFER_BYTES = 20 * 1024 * 1024
const GIT_PANEL_DIFF_EXEC_MAX_BUFFER_BYTES = 768 * 1024
const GIT_PANEL_NUMSTAT_MAX_BUFFER_BYTES = 2 * 1024 * 1024
const GIT_PANEL_STATUS_SUMMARY_MAX_BUFFER_BYTES = 2 * 1024 * 1024
const GIT_PANEL_MAX_REPOSITORIES = 64
// 合成新文件 diff 时的内存保护阈值，避免一次性读取超大文件导致主进程内存抖动。
const MAX_SYNTHETIC_DIFF_BYTES = 256 * 1024
const LLM_FILE_HISTORY_MAX_SNAPSHOT_BYTES = 256 * 1024
const LLM_FILE_HISTORY_MAX_SNAPSHOTS_PER_FILE = 6
// 进入 GitPanel 时仅返回前 N 个文件，避免大仓库一次性把海量数据塞进渲染层导致卡顿。
const GIT_PANEL_MAX_VISIBLE_FILES = 200
// 单文件 diff 通过 IPC 回传的上限，避免超大 patch 让序列化/渲染线程阻塞。
const GIT_PANEL_MAX_DIFF_CHARS = 200_000
const GIT_PANEL_MAX_PENDING_COMMITS = 50
const GIT_PANEL_MOVE_DETECTION_MAX_CANDIDATES = 80
const GIT_PANEL_MULTI_REPO_SCAN_CONCURRENCY = 4
// Git 面板是“评审改动”的界面：依赖目录与构建产物属于噪音，且体量巨大（node_modules
// 动辄上万文件）。即使工作区漏配 .gitignore，也不应把它们灌进评审列表——否则既是噪音，
// 又会把面板和后续 commit 拖垮。这里在 status 扫描阶段按 pathspec 直接排除掉这些目录
// （任意层级），同时其它未跟踪目录仍以 --untracked-files=all 展开到文件级。
const GIT_PANEL_EXCLUDED_UNTRACKED_DIRS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".gradle",
  ".turbo",
  ".parcel-cache",
  "coverage",
  ".playwright-cli",
  ".playwright",
  ".agent-browser",
  ".idea",
  ".cmbdevclaw",
  ".devagent",
  ".devagentrules",
  ".github",
  ".vscode",
  ".codex",
  ".claude"
] as const

// 把排除目录名转成 git pathspec：`:(exclude)<dir>` 命中顶层目录及其内容，
// `:(glob,exclude)**/<dir>/**` 再补齐任意嵌套层级。
// 注意：这些 magic pathspec 与 --literal-pathspecs 互斥，仅可用于“按 . 列目录”的场景。
function buildExcludedDirPathspecs(dirs: readonly string[]): string[] {
  return dirs.flatMap((dir) => [`:(exclude)${dir}`, `:(glob,exclude)**/${dir}/**`])
}

const gitRootCache = new Map<string, TimedPromiseCacheEntry<string | null>>()
const worktreeCache = new Map<string, TimedPromiseCacheEntry<boolean>>()
const summaryCache = new Map<string, TimedPromiseCacheEntry<GitPanelSummaryStats>>()
const branchCache = new Map<string, TimedPromiseCacheEntry<string | null>>()
const headCommitCache = new Map<string, TimedPromiseCacheEntry<string | null>>()

export function invalidateGitPanelHeadCaches(): void {
  // These short-lived entries may be keyed by different subdirectories of the same worktree.
  branchCache.clear()
  headCommitCache.clear()
  summaryCache.clear()
}

type ThreadGitContextCache = {
  isGitRepo: boolean
  isWorktreePath: boolean
  gitRoot: string | null
}

/**
 * 清理线程 metadata 中的 Git 探测缓存。
 *
 * 新版缓存统一放在 `metadata.gitContext` 对象里；旧版曾经把同一组信息拆成
 * `cachedIsGitRepo` / `cachedIsWorktreePath` / `cachedGitRoot` 等多个顶层字段。
 * 这里同时删除新旧字段，确保工作区切换、worktree context 清理等场景不会留下过期状态。
 */
/**
 * 读取线程级 Git context 缓存。
 *
 * 返回值只代表“可复用的探测结果”，因此会做三层校验：
 * - 必须和当前 workspacePath 匹配；
 * - 必须在 TTL 内，避免长期使用陈旧仓库状态；
 * - 至少包含 isGitRepo / isWorktreePath / gitRoot 中的一项有效信息。
 *
 * 读取顺序是新版 `metadata.gitContext` 优先，旧版 `cached*` 顶层字段作为兼容 fallback。
 */
function readThreadGitContextCache(
  metadata: Record<string, unknown>,
  workspacePath: string | null
): ThreadGitContextCache | null {
  if (!workspacePath) return null
  // 优先读取新版结构：所有 Git 探测结果都收敛在 metadata.gitContext 中。
  const gitContext =
    metadata.gitContext &&
    typeof metadata.gitContext === "object" &&
    !Array.isArray(metadata.gitContext)
      ? (metadata.gitContext as Record<string, unknown>)
      : null
  if (gitContext) {
    // 缓存必须属于当前 workspacePath。路径不一致说明线程后来切换过工作区，不能复用。
    const contextWorkspacePath =
      typeof gitContext.workspacePath === "string" ? gitContext.workspacePath : null
    if (!contextWorkspacePath || contextWorkspacePath !== workspacePath) {
      return null
    }

    // Git context 是探测结果缓存，只用于减少短时间内的重复 rev-parse/worktree 查询。
    const checkedAtRaw =
      typeof gitContext.checkedAt === "string" ? Date.parse(gitContext.checkedAt) : Number.NaN
    if (!Number.isFinite(checkedAtRaw)) {
      return null
    }
    if (Date.now() - checkedAtRaw > THREAD_GIT_CONTEXT_CACHE_TTL_MS) {
      return null
    }

    // 字段级别做宽松读取：老数据或手工编辑 metadata 时，缺字段也不会抛错。
    const isGitRepo = typeof gitContext.isGitRepo === "boolean" ? gitContext.isGitRepo : null
    const isWorktreePath =
      typeof gitContext.isWorktreePath === "boolean" ? gitContext.isWorktreePath : null
    const gitRoot =
      typeof gitContext.gitRoot === "string" && gitContext.gitRoot.trim()
        ? gitContext.gitRoot
        : null

    if (isGitRepo === null && isWorktreePath === null && !gitRoot) {
      return null
    }

    return {
      isGitRepo: isGitRepo ?? Boolean(gitRoot),
      isWorktreePath: isWorktreePath ?? false,
      gitRoot
    }
  }

  // 兼容旧 metadata：新写入都会使用 metadata.gitContext 对象。
  const cachedWorkspacePath =
    typeof metadata.cachedGitContextWorkspacePath === "string"
      ? metadata.cachedGitContextWorkspacePath
      : null
  if (!cachedWorkspacePath || cachedWorkspacePath !== workspacePath) {
    return null
  }

  const cachedAtRaw =
    typeof metadata.cachedGitContextAt === "string"
      ? Date.parse(metadata.cachedGitContextAt)
      : Number.NaN
  if (!Number.isFinite(cachedAtRaw)) {
    return null
  }
  if (Date.now() - cachedAtRaw > THREAD_GIT_CONTEXT_CACHE_TTL_MS) {
    return null
  }

  const cachedIsGitRepo =
    typeof metadata.cachedIsGitRepo === "boolean" ? metadata.cachedIsGitRepo : null
  const cachedIsWorktreePath =
    typeof metadata.cachedIsWorktreePath === "boolean" ? metadata.cachedIsWorktreePath : null
  const cachedGitRoot =
    typeof metadata.cachedGitRoot === "string" && metadata.cachedGitRoot.trim()
      ? metadata.cachedGitRoot
      : null

  if (cachedIsGitRepo === null && cachedIsWorktreePath === null && !cachedGitRoot) {
    return null
  }

  return {
    isGitRepo: cachedIsGitRepo ?? Boolean(cachedGitRoot),
    isWorktreePath: cachedIsWorktreePath ?? false,
    gitRoot: cachedGitRoot
  }
}

function pickBestWorktreeRelativePath(worktreePath: string, candidates: string[]): string | null {
  for (const candidate of candidates) {
    const safe = resolveWorktreeRelativeCandidate(worktreePath, candidate)
    if (safe) return safe
  }
  return null
}

export async function collectChangedFileEntriesFromStatus(
  worktreePath: string,
  statusOutput: string,
  trackedFiles: string[],
  options?: {
    filterByTracked?: boolean
    signal?: AbortSignal
    combineMoves?: boolean
    silent?: boolean
    checkCommitRenameSources?: boolean
  }
): Promise<GitPanelChangedFile[]> {
  const signal = options?.signal
  const pathContext = await createGitStatusPathContext(worktreePath, signal)
  const trackedSet = new Set<string>()
  for (const tracked of trackedFiles) {
    for (const rel of toWorktreeRelativePath(worktreePath, tracked)) {
      trackedSet.add(rel)
    }
  }

  const filterByTracked = Boolean(options?.filterByTracked) && trackedSet.size > 0
  const changedMap = new Map<string, GitPanelChangedFile>()
  const indexedRenames: Array<{ file: GitPanelChangedFile; source: string; destinationXY: string }> = []
  const parsedEntries = await parsePorcelainPathEntries(statusOutput, signal)

  for (let index = 0; index < parsedEntries.length; index += 1) {
    throwIfGitStatusProjectionAborted(signal)
    if (index > 0 && index % GIT_STATUS_PROJECTION_YIELD_INTERVAL === 0) {
      await yieldGitStatusProjection()
      throwIfGitStatusProjectionAborted(signal)
    }
    const entry = parsedEntries[index]
    const pathCandidates = gitOutputPathToWorktreeRelativePath(pathContext, entry.path)
    if (pathCandidates.length === 0) continue

    const previousPathCandidates = entry.previousPath
      ? gitOutputPathToWorktreeRelativePath(pathContext, entry.previousPath)
      : []
    const mappedPreviousPath =
      pickBestWorktreeRelativePath(worktreePath, previousPathCandidates) ?? undefined

    const selectedPath = filterByTracked
      ? pathCandidates.find((candidate) => trackedSet.has(candidate))
      : pickBestWorktreeRelativePath(worktreePath, pathCandidates)
    if (!selectedPath) continue
    // Keep the existing last-record operation semantics when an untracked file replaces
    // a staged deletion. Its independent index state still belongs on the same visible row.
    const existing = changedMap.get(selectedPath)
    const projected = { ...entry, path: selectedPath, previousPath: mappedPreviousPath }
    if (existing?.xy && existing.xy !== entry.xy) projected.companionXY = existing.xy
    changedMap.set(selectedPath, projected)
    if (projected.xy?.[0] === "R" && projected.previousPath) {
      indexedRenames.push({
        file: projected,
        source: projected.previousPath,
        destinationXY: "A" + projected.xy[1]
      })
    }
  }

  if (options?.checkCommitRenameSources) {
    // The caller sends physical paths, so a stale rename selection that expanded to
    // both names is indistinguishable from selecting both rows. Fail before staging
    // an untracked replacement, including ignored files omitted from normal status.
    for (const paths of chunkGitPathspecs(indexedRenames.map((rename) => rename.source))) {
      const untracked = await runGitWithLiteralPathspecs(
        worktreePath, ["ls-files", "--others", "--directory", "-z"], paths, { silent: true }
      )
      if (untracked) throw new Error("重命名的原路径已有新内容。请分别选择文件提交，或先移走原路径的新内容后刷新")
    }
  }
  // A staged rename and an untracked replacement at its old name share a path.
  // Show what Git would report for each path on its own so selecting the destination
  // never stages or restores the unrelated replacement. Keep both out of move inference.
  const separateRenames = indexedRenames.filter((rename) => {
    const source = changedMap.get(rename.source)
    if (source?.xy !== "??") return false
    source.companionXY = "D "
    return true
  })
  const entries = Array.from(changedMap.values())
  const files = options?.combineMoves
    ? await combineFilesystemMovesForDisplay(worktreePath, entries, { silent: options.silent })
    : entries
  for (const { file, destinationXY } of separateRenames) {
    file.xy = destinationXY
    file.status = getGitPanelFileStatus(destinationXY)
    delete file.previousPath
  }
  return files
}

async function getHeadBlobHash(
  worktreePath: string,
  relPath: string,
  options?: { silent?: boolean }
): Promise<string | null> {
  try {
    const out = await runGitWithLiteralPathspecs(worktreePath, ["ls-files", "-s"], [relPath], {
      silent: Boolean(options?.silent),
      timeoutMs: 10_000
    })
    const match = out.match(/^\d+\s+([0-9a-f]{40,64})\s+\d+\t/)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

async function getWorktreeBlobHash(
  worktreePath: string,
  relPath: string,
  options?: { silent?: boolean }
): Promise<string | null> {
  try {
    const out = await runGitWithLiteralPathspecs(worktreePath, ["hash-object"], [relPath], {
      silent: Boolean(options?.silent),
      timeoutMs: 10_000
    })
    const hash = out.trim()
    return /^[0-9a-f]{40,64}$/i.test(hash) ? hash : null
  } catch {
    return null
  }
}

async function combineFilesystemMovesForDisplay(
  worktreePath: string,
  entries: GitPanelChangedFile[],
  options?: { silent?: boolean }
): Promise<GitPanelChangedFile[]> {
  // One inferred move can only represent one simple new path and one simple deletion.
  // Compound, unmerged and same-path records each have independent changes to expose.
  const deletedEntries: GitPanelChangedFile[] = []
  const newEntries: GitPanelChangedFile[] = []
  for (const entry of entries) {
    if (entry.previousPath || entry.companionXY) continue
    if (entry.xy === " D" || entry.xy === "D ") deletedEntries.push(entry)
    else if (entry.xy === "??" || entry.xy === " A" || entry.xy === "A ") newEntries.push(entry)
  }
  if (deletedEntries.length === 0 || newEntries.length === 0) {
    return entries
  }
  if (deletedEntries.length + newEntries.length > GIT_PANEL_MOVE_DETECTION_MAX_CANDIDATES) {
    return entries
  }

  const matches = new Map<string, {
    deleted: GitPanelChangedFile
    added?: GitPanelChangedFile
    ambiguous?: boolean
  }>()
  await Promise.all(
    deletedEntries.map(async (entry) => {
      const hash = await getHeadBlobHash(worktreePath, entry.path, options)
      if (!hash) return
      const match = matches.get(hash)
      if (match) match.ambiguous = true
      else matches.set(hash, { deleted: entry })
    })
  )

  for (const entry of newEntries) {
    const hash = await getWorktreeBlobHash(worktreePath, entry.path, options)
    if (!hash) continue
    const match = matches.get(hash)
    if (!match || match.ambiguous) continue
    if (match.added) match.ambiguous = true
    else match.added = entry
  }

  const matchedDeleted = new Set<string>()
  const replacements = new Map<string, GitPanelChangedFile>()
  for (const { deleted, added, ambiguous } of matches.values()) {
    if (ambiguous || !added) continue
    matchedDeleted.add(deleted.path)
    replacements.set(added.path, {
      ...added,
      previousPath: deleted.path,
      inferredMove: true,
      status: "renamed"
    })
  }

  if (matchedDeleted.size === 0) {
    return entries
  }

  return entries
    .filter((entry) => !matchedDeleted.has(entry.path))
    .map((entry) => replacements.get(entry.path) ?? entry)
}

function parseNumstatTotals(output: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)

  for (const line of lines) {
    const parts = line.split("\t")
    if (parts.length < 2) continue
    const added = Number.parseInt(parts[0], 10)
    const deleted = Number.parseInt(parts[1], 10)
    if (Number.isFinite(added)) additions += added
    if (Number.isFinite(deleted)) deletions += deleted
  }

  return { additions, deletions }
}

// numstat 对重命名/移动会把路径渲染成 `old => new` 或带公共前后缀的
// `pre{old => new}post` 形式。这里取重命名后的新路径，使其与 status 解析出的
// `entry.path` 口径一致，能在折叠态正确命中行数。
function extractNumstatRenameTarget(pathField: string): string {
  if (!pathField.includes("=>")) return pathField
  const braceMatch = pathField.match(/^(.*)\{.* => (.*)\}(.*)$/)
  if (braceMatch) {
    const [, prefix, newMid, suffix] = braceMatch
    return `${prefix}${newMid}${suffix}`.replace(/\/{2,}/g, "/")
  }
  const arrowParts = pathField.split(" => ")
  return arrowParts[arrowParts.length - 1] || pathField
}

function parseNumstatByPath(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>()
  const lines = output
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0)

  for (const line of lines) {
    const parts = line.split("\t")
    if (parts.length < 3) continue
    const pathRaw = parts.slice(2).join("\t")
    if (pathRaw.length === 0) continue

    // numstat 默认会对非 ASCII 路径做 C 风格八进制转义并加引号（core.quotepath=true）。
    // 必须先按 status 同款逻辑解码，否则 normalizeGitRelativePath 的 `\\ -> /` 规则会把
    // `"docs/\346..."` 破坏成 `docs/346/...`，导致折叠态 numstat 命中不到对应文件、
    // 行数回退成全文件估算（展开后才用 parseNumstatTotals 修正回来）。
    // 这里不能 trim path 字段：文件名可以合法地以空格开头/结尾，剥掉后同样会命中失败。
    const normalizedPath = normalizeGitRelativePath(
      extractNumstatRenameTarget(decodeGitQuotedPath(pathRaw))
    )
    if (!normalizedPath) continue

    const additions = Number.parseInt(parts[0], 10)
    const deletions = Number.parseInt(parts[1], 10)
    const prev = map.get(normalizedPath) || { additions: 0, deletions: 0 }
    if (Number.isFinite(additions)) prev.additions += additions
    if (Number.isFinite(deletions)) prev.deletions += deletions
    map.set(normalizedPath, prev)
  }

  return map
}

function getExecErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error || "")
  const execError = error as ExecFileError
  const stderr =
    typeof execError.stderr === "string"
      ? execError.stderr
      : execError.stderr
        ? execError.stderr.toString("utf-8")
        : ""
  const stdout =
    typeof execError.stdout === "string"
      ? execError.stdout
      : execError.stdout
        ? execError.stdout.toString("utf-8")
        : ""
  return [stderr, stdout, execError.message].filter(Boolean).join("\n").trim()
}

function isExecMaxBufferError(error: unknown): boolean {
  return (
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") ||
    getExecErrorText(error).toLowerCase().includes("maxbuffer")
  )
}

function isMaxBufferExceededError(error: unknown): boolean {
  const text = getExecErrorText(error).toLowerCase()
  return text.includes("maxbuffer") || text.includes("max buffer")
}

function isDubiousOwnershipError(error: unknown): boolean {
  return getExecErrorText(error).toLowerCase().includes("detected dubious ownership")
}

function quoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

function formatGitCommand(worktreePath: string, args: string[]): string {
  return `git -C ${quoteArg(worktreePath)} ${args.map((arg) => quoteArg(arg)).join(" ")}`
}

const GIT_BASE_ENV: NodeJS.ProcessEnv = {
  ...withoutGitRepositoryOverrides(process.env, "workspace"),
  // 避免内部状态查询为了可选锁阻塞用户正在执行的 Git 操作。
  GIT_OPTIONAL_LOCKS: "0",
  // 禁用 LFS smudge，避免与面板状态/差异无关的网络或大文件拉取开销。
  GIT_LFS_SKIP_SMUDGE: "1",
  // 禁止 Git 在缺凭据时弹终端交互：否则 push/fetch 等会无限挂起一个隐藏的 git.exe。
  GIT_TERMINAL_PROMPT: "0",
  // DevClaw 自己发起的 Git 操作已有采纳统计链路，hook 只采集外部 IDEA/bash 等入口。
  [CMBDEVCLAW_INTERNAL_GIT_ENV]: "1"
}

// Windows 上 spawn git.exe 默认会弹出一个控制台窗口（一闪而过），GitPanel 每次刷新会发起多条
// git 命令，于是表现为“后台不停弹出 Git for Windows 窗口”。统一隐藏子进程窗口。
const GIT_SPAWN_OPTIONS = { windowsHide: true } as const

async function addSafeDirectory(worktreePath: string): Promise<void> {
  const signal = currentGitReadSignal()
  throwIfGitReadCancelled(signal)
  console.log(`[GitPanel][exec] git config --global --add safe.directory ${quoteArg(worktreePath)}`)
  await execFileAsync("git", ["config", "--global", "--add", "safe.directory", worktreePath], {
    signal,
    timeout: 20_000,
    ...GIT_SPAWN_OPTIONS
  })
  throwIfGitReadCancelled(signal)
}

async function runGit(
  worktreePath: string,
  args: string[],
  options?: {
    silent?: boolean
    timeoutMs?: number
    maxBufferBytes?: number
    env?: NodeJS.ProcessEnv
    signal?: AbortSignal
    executable?: string
  }
): Promise<string> {
  const signal = options?.signal ?? currentGitReadSignal()
  throwIfGitReadCancelled(signal)
  const silent = Boolean(options?.silent)
  const maxBufferBytes = options?.maxBufferBytes ?? GIT_EXEC_MAX_BUFFER_BYTES
  const baseArgs = ["-C", worktreePath, ...args]
  const command = formatGitCommand(worktreePath, args)
  if (!silent) console.log(`[GitPanel][exec] ${command}`)
  try {
    const { stdout } = await execFileAsync(options?.executable ?? "git", baseArgs, {
      env: { ...GIT_BASE_ENV, ...options?.env },
      timeout: options?.timeoutMs ?? (signal ? 20_000 : undefined),
      maxBuffer: maxBufferBytes,
      signal,
      ...GIT_SPAWN_OPTIONS
    })
    throwIfGitReadCancelled(signal)
    if (!silent) console.log(`[GitPanel][exec][ok] ${command}`)
    return stdout
  } catch (error) {
    throwIfGitReadCancelled(signal)
    if (!isDubiousOwnershipError(error)) {
      if (!silent) console.error(`[GitPanel][exec][fail] ${command}\n${getExecErrorText(error)}`)
      throw error
    }
    if (!silent) console.warn(`[GitPanel][exec][retry-safe-directory] ${command}`)
    // 自动修复一次 safe.directory 后重试：
    // 保证正常用户路径能自愈，同时限制为“仅一次重试”避免无限循环。
    await addSafeDirectory(worktreePath)
    const { stdout } = await execFileAsync(options?.executable ?? "git", baseArgs, {
      env: { ...GIT_BASE_ENV, ...options?.env },
      timeout: options?.timeoutMs ?? (signal ? 20_000 : undefined),
      maxBuffer: maxBufferBytes,
      signal,
      ...GIT_SPAWN_OPTIONS
    })
    throwIfGitReadCancelled(signal)
    if (!silent) console.log(`[GitPanel][exec][ok-after-retry] ${command}`)
    return stdout
  }
}

function reserveGitPanelWrite(
  worktreePath: string,
  preparation: GitPanelWritePreparation
): Promise<() => void> {
  return preparation.reserve(
    worktreePath,
    runGit(worktreePath, ["rev-parse", "--git-dir"], {
      silent: true,
      timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS
    })
  )
}

async function runGitWithLiteralPathspecs(
  worktreePath: string,
  args: string[],
  pathspecs: string[],
  options?: {
    env?: NodeJS.ProcessEnv
    silent?: boolean
    timeoutMs?: number
    maxBufferBytes?: number
    signal?: AbortSignal
  }
): Promise<string> {
  // 提交面板里的文件列表来自 git status / diff 结果，语义上是“文件名”而不是“匹配模式”。
  // 使用 --literal-pathspecs 可以避免带方括号、星号或问号的真实文件名触发 pathspec 匹配失败。
  return runGit(worktreePath, ["--literal-pathspecs", ...args, "--", ...pathspecs], options)
}

async function getGitAddEntry(worktreePath: string, relPath: string) {
  try {
    // Git tracks the symlink directory entry itself. stat() follows the target and
    // therefore misclassifies a dangling symlink as a deletion; lstat() preserves
    // Git's filesystem semantics and lets `git add` stage the link value.
    return await fs.lstat(path.join(worktreePath, relPath))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw error
  }
}

export async function pathExistsForGitAdd(worktreePath: string, relPath: string): Promise<boolean> {
  return Boolean(await getGitAddEntry(worktreePath, relPath))
}

async function assertCommitFileSelection(
  worktreePath: string, files: string[], directories: string[], env?: NodeJS.ProcessEnv
): Promise<void> {
  const refuse = (file: string): never => {
    throw new Error(`文件与目录的变更范围重叠，请先分开处理再提交：${file}`)
  }
  // A Git submodule is a single index entry despite having a directory on disk.
  for (const paths of chunkGitPathspecs(directories)) {
    const entries = await runGitWithLiteralPathspecs(
      worktreePath, ["ls-files", "--stage", "-z"], paths, { env, silent: true }
    )
    const gitlinks = new Set(entries.split("\0")
      .filter(row => row.startsWith("160000 "))
      .map(row => row.slice(row.indexOf("\t") + 1)))
    for (const file of paths) if (!gitlinks.has(file)) refuse(file)
  }

  // Git add/commit can silently replace an ancestor file or an entire tracked tree,
  // even with --literal-pathspecs. Inspect both index and worktree changes before
  // touching the real index. Untracked directory traversal and rename detection are unnecessary.
  const selected = new Set(files)
  const parents = new Set<string>()
  for (const file of files) {
    for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) parents.add(file.slice(0, i))
  }
  const roots = new Set(files.map(file => file.split("/", 1)[0]))
  const context = await createGitStatusPathContext(worktreePath)
  for (const paths of chunkGitPathspecs([...roots])) {
    const status = await runGitWithLiteralPathspecs(
      worktreePath, ["-c", "status.renames=false", "status", "--porcelain", "-z", "--untracked-files=no"],
      paths, { env, silent: true }
    )
    for (const record of status.split("\0")) {
      if (!record) continue
      const [changed] = gitOutputPathToWorktreeRelativePath(context, record.slice(3))
      if (!changed || selected.has(changed)) continue
      if (parents.has(changed)) refuse(changed)
      for (let i = changed.indexOf("/"); i >= 0; i = changed.indexOf("/", i + 1)) {
        if (selected.has(changed.slice(0, i))) refuse(changed)
      }
    }
  }
}

/**
 * 暂存 GitPanel 中用户勾选的文件。
 *
 * 这里不能简单使用 `git add .`，因为 GitPanel 支持“只提交已勾选文件”；
 * 也不能把所有 path 都直接交给 `git add -- <path>`，因为删除文件或移动文件的旧路径
 * 在工作区中已经不存在，Windows Git/WebStorm 场景下可能报：
 *
 *   fatal: pathspec 'test/maxSubArray.js' did not match any files
 *
 * 因此按路径是否仍存在拆成两类：
 *
 * 1. 新增/修改/移动后的新路径：
 *
 *   git -C <repo> --literal-pathspecs add -- test/fibonacci.js
 *
 * 2. 删除文件或移动前的旧路径：
 *
 *   git -C <repo> --literal-pathspecs update-index --remove -- fibonacci.js
 *
 * 移动文件本质上是“删除旧路径 + 新增新路径”。例如：
 *
 *   fibonacci.js -> test/fibonacci.js
 *
 * 会分解为：
 *
 *   git -C <repo> --literal-pathspecs add -- test/fibonacci.js
 *   git -C <repo> --literal-pathspecs update-index --remove -- fibonacci.js
 *
 * 最后 commit 时仍带上用户勾选的 pathspec，保证只提交本次选择范围内的变更。
 */
async function stageFilesForCommit(
  worktreePath: string,
  pathspecs: string[],
  env?: NodeJS.ProcessEnv
): Promise<{ existingPathspecs: string[]; removedPathspecs: string[] }> {
  const normalizedPathspecs = Array.from(
    new Set(pathspecs.map(normalizeGitRelativePath).filter(Boolean))
  )
  const existingPathspecs: string[] = []
  const removedPathspecs: string[] = []
  const directories: string[] = []

  await Promise.all(
    normalizedPathspecs.map(async (pathspec) => {
      const entry = await getGitAddEntry(worktreePath, pathspec)
      if (entry) {
        existingPathspecs.push(pathspec)
        if (entry.isDirectory()) directories.push(pathspec)
      } else {
        removedPathspecs.push(pathspec)
      }
    })
  )
  await assertCommitFileSelection(worktreePath, normalizedPathspecs, directories, env)

  if (existingPathspecs.length > 0) {
    // 示例：git -C <repo> --literal-pathspecs add -- test/fibonacci.js
    for (const chunk of chunkGitPathspecs(existingPathspecs)) {
      await runGitWithLiteralPathspecs(worktreePath, ["add"], chunk, { env })
    }
  }

  if (removedPathspecs.length > 0) {
    // 示例：git -C <repo> --literal-pathspecs update-index --remove -- fibonacci.js
    for (const chunk of chunkGitPathspecs(removedPathspecs)) {
      await runGitWithLiteralPathspecs(worktreePath, ["update-index", "--remove"], chunk, { env })
    }
  }

  return { existingPathspecs, removedPathspecs }
}

/** Git rewrites this working copy of the index during both staging and commit.
 * Hold the native index lock so another writer cannot lose its staging when the
 * successful commit's index is installed. A rejected native commit leaves the
 * actual index byte-for-byte unchanged, including partially staged files.
 */
async function commitPanelSelectionWithIndexLock(
  worktreePath: string,
  files: string[],
  message: string,
  assertCurrent: (() => Promise<void>) | undefined,
  manualSelection = false
): Promise<{ sha: string; warning?: string }> {
  const gitIndex = (await runGit(worktreePath, ["rev-parse", "--git-path", "index"], { silent: true }))
    .replace(/\r?\n$/, "")
  const index = path.resolve(worktreePath, gitIndex)
  const lock = index + ".lock"
  const reservation = await fs.open(lock, "wx")
  const candidate = index + ".panel-" + randomUUID()
  const env = { GIT_INDEX_FILE: candidate }
  let temporary: string | undefined
  let legacyPathspecArgv = false
  let committed = false
  let sha = ""
  let warning: string | undefined
  const identity = await reservation.stat({ bigint: true })
  const ownsLock = async () => {
    const current = await fs.lstat(lock, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    return current?.dev === identity.dev && current.ino === identity.ino &&
      current.birthtimeNs === identity.birthtimeNs
  }
  try {
    try {
      await fs.copyFile(index, candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      // An unborn checkout can legitimately have no index yet.
    }
    await stageFilesForCommit(worktreePath, files, env)
    let commitArgs = ["--literal-pathspecs", "commit", "-m", message, "--", ...files]
    let executable: string | undefined
    let commitEnv: NodeJS.ProcessEnv = env
    const usePathspecFile = exceedsGitPathspecBudget(files)
    if (manualSelection || usePathspecFile) {
      temporary = await createTemporaryDirectory(path.dirname(index), "manual-commit-")
      if (usePathspecFile) {
        const pathspecGit = await gitForCommitPathspecFile(worktreePath)
        if (pathspecGit) {
          executable = pathspecGit
          const input = path.join(temporary, "selection")
          await fs.writeFile(input, files.join("\0") + "\0", { flag: "wx" })
          commitArgs = [
            "--literal-pathspecs", "commit", "-m", message,
            "--pathspec-from-file=" + input, "--pathspec-file-nul"
          ]
        } else {
          legacyPathspecArgv = true
        }
      }
      if (manualSelection) {
        const root = await getGitRootForPath(worktreePath)
        if (!root) throw new Error("目标仓库已不可用")
        const hookPath = await runGit(root, ["rev-parse", "--git-path", "hooks"], { silent: true })
        const hooks = path.resolve(root, hookPath.trimEnd())
        const config = await prepareManualCommitHooks(hooks, temporary)
        commitEnv = { ...env, CMB_MANUAL_COMMIT_TMP: temporary, CMB_MANUAL_COMMIT_HOOKS: hooks }
        commitArgs = [...config, ...commitArgs]
      }
    }
    await assertCurrent?.()
    if (!(await ownsLock())) throw new Error("暂存区锁已更换，请刷新后重试")
    await runGit(worktreePath, commitArgs, { env: commitEnv, executable })
    committed = true
    sha = (await runGit(worktreePath, ["rev-parse", "HEAD"], { silent: true }).catch(() => "")).trim()
    if (!(await ownsLock())) throw new Error("暂存区锁已更换")
    await fs.rename(candidate, index)
  } catch (error) {
    if (legacyPathspecArgv && !committed && (error as NodeJS.ErrnoException).code === "E2BIG") {
      throw new Error("所选文件的提交参数超过系统限制。请使用 Git 2.25 或更高版本一次提交所有选定文件。")
    }
    if (!committed) throw error
    warning = `提交已创建，安装暂存区失败。请保留 ${candidate} 以恢复暂存区。`
  } finally {
    if (temporary) await fs.rm(temporary, { recursive: true, force: true }).catch(error =>
      console.warn("[GitPanel] failed to remove manual commit scratch directory", error))
    try {
      if (await ownsLock()) await fs.unlink(lock)
      if (!committed) await fs.rm(candidate, { force: true })
    } catch (error) {
      console.warn("[GitPanel] failed to clean up manual commit index", error)
      if (committed) warning ??= `提交已创建，清理暂存区锁失败，请检查 ${lock}。`
    } finally {
      await reservation.close().catch((error) => console.warn("[GitPanel] failed to close index lock", error))
    }
  }
  return { sha, warning }
}

function isGitDirWorktree(gitDir: string): boolean {
  const normalized = gitDir.trim().replace(/\\/g, "/")
  return /\/\.git\/worktrees\//.test(normalized)
}

async function detectIsWorktreePath(folderPath: string): Promise<boolean> {
  const cacheKey = getCacheKeyForPath(folderPath)
  return getCachedPromise(worktreeCache, cacheKey, GIT_CONTEXT_CACHE_TTL_MS, async () => {
    try {
      const stdout = await runGit(folderPath, ["rev-parse", "--git-dir"], {
        silent: true,
        timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS
      })
      return isGitDirWorktree(stdout)
    } catch {
      return false
    }
  })
}

function logGitStep(threadId: string, action: string, detail: string): void {
  console.log(`[GitPanel][${threadId}][${action}] ${detail}`)
}

async function readCurrentBranch(worktreePath: string, silent: boolean): Promise<string | null> {
  let ref: string
  try {
    ref = await runGit(worktreePath, ["symbolic-ref", "--quiet", "HEAD"], {
      silent,
      timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS
    })
  } catch (error) {
    // `git symbolic-ref --quiet` uses 1 for a detached HEAD.
    if ((error as ExecFileError).code === 1) return null
    throw error
  }
  const branchRef = ref.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "")
  const localPrefix = "refs/heads/"
  if (!branchRef.startsWith(localPrefix) || branchRef.length === localPrefix.length) {
    throw new Error("无法确定当前 Git 分支")
  }
  return branchRef.slice(localPrefix.length)
}

async function getCurrentBranchCached(
  worktreePath: string,
  options?: { silent?: boolean }
): Promise<string | null> {
  const cacheKey = getCacheKeyForPath(worktreePath)
  return getCachedPromise(branchCache, cacheKey, GIT_CONTEXT_CACHE_TTL_MS, () =>
    readCurrentBranch(worktreePath, Boolean(options?.silent)).catch(() => null)
  )
}

async function getHeadCommitCached(
  worktreePath: string,
  options?: { silent?: boolean; forceRefresh?: boolean }
): Promise<string | null> {
  const cacheKey = getCacheKeyForPath(worktreePath)
  if (options?.forceRefresh) {
    headCommitCache.delete(cacheKey)
  }
  // 与分支缓存配套：提交/回滚后可 forceRefresh，其他路径默认复用短缓存减少 rev-parse 频次。
  return getCachedPromise(headCommitCache, cacheKey, GIT_CONTEXT_CACHE_TTL_MS, async () => {
    try {
      const head = (
        await runGit(worktreePath, ["rev-parse", "HEAD"], {
          silent: Boolean(options?.silent),
          timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS
        })
      ).trim()
      return head || null
    } catch {
      return null
    }
  })
}

async function resolvePushBaseRef(
  worktreePath: string,
  branch: string,
  options?: { silent?: boolean; originBranchOnly?: boolean }
): Promise<string | null> {
  const silent = Boolean(options?.silent)

  const originRef = `refs/remotes/origin/${branch}`
  const candidates = options?.originBranchOnly ? [originRef] : ["@{upstream}", originRef]

  for (const candidate of candidates) {
    try {
      await runGit(worktreePath, ["rev-parse", "--verify", candidate], { silent })
      return candidate
    } catch {
      // try next candidate
    }
  }

  return null
}

async function getConfiguredUpstreamRef(
  worktreePath: string,
  options?: { silent?: boolean }
): Promise<string | null> {
  try {
    const upstream = (
      await runGit(
        worktreePath,
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
        { silent: Boolean(options?.silent), timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS }
      )
    ).trim()
    return upstream || null
  } catch {
    return null
  }
}

export function shouldUseDefaultGitPush(upstreamRef: string | null, branch: string): boolean {
  const upstream = String(upstreamRef || "").trim()
  const branchName = String(branch || "").trim()
  return Boolean(branchName && branchName !== "HEAD" && upstream === `origin/${branchName}`)
}

function parseCommitLog(raw: string): Array<{ hash: string; message: string; date: string }> {
  if (!raw) return []
  return raw
    .split("\n")
    .map((line) => {
      const [hash, message, date] = line.split("\x1f")
      return { hash: hash?.trim() ?? "", message: message?.trim() ?? "", date: date?.trim() ?? "" }
    })
    .filter((c) => c.hash)
}

async function getPushabilityForRevisions(
  worktreePath: string,
  revisionArgs: string[],
  options?: { silent?: boolean }
): Promise<{
  hasPushableCommit: boolean
  pendingCommits: Array<{ hash: string; message: string; date: string }>
}> {
  const silent = Boolean(options?.silent)
  const logFormat = "%H\x1f%s\x1f%ci"
  const [countRaw, logRaw] = await Promise.all([
    runGit(worktreePath, ["rev-list", "--count", ...revisionArgs], { silent }),
    runGit(
      worktreePath,
      ["log", `-${GIT_PANEL_MAX_PENDING_COMMITS}`, ...revisionArgs, `--format=${logFormat}`],
      { silent }
    )
  ])
  const count = Number.parseInt(countRaw.trim(), 10)
  return {
    hasPushableCommit: Number.isFinite(count) && count > 0,
    pendingCommits: parseCommitLog(logRaw.trim())
  }
}

async function getPushabilitySnapshot(
  worktreePath: string,
  branch: string,
  baseCommit: string | null,
  options?: { silent?: boolean; originBranchOnly?: boolean }
): Promise<{
  hasPushableCommit: boolean
  pendingCommits: Array<{ hash: string; message: string; date: string }>
}> {
  const silent = Boolean(options?.silent)
  const pushBaseRef = await resolvePushBaseRef(worktreePath, branch, options)

  if (pushBaseRef) {
    try {
      return await getPushabilityForRevisions(worktreePath, [`${pushBaseRef}..HEAD`], { silent })
    } catch {
      // fall through to baseCommit fallback
    }
  }

  try {
    // 首次推送分支时既没有 @{upstream}，也没有 refs/remotes/origin/<branch>。
    // 这时不能只展示最后一次提交，否则 IDEA/终端里先提交、应用里再提交时，
    // Push 弹窗会看起来“只识别应用 commit”。这个范围表示：HEAD 可达但 origin
    // 任意远端跟踪分支都还没有的提交，基本等价于本次 push 会发布的新提交集合。
    const unpublished = await getPushabilityForRevisions(
      worktreePath,
      ["HEAD", "--not", "--remotes=origin"],
      { silent }
    )
    if (unpublished.hasPushableCommit || unpublished.pendingCommits.length > 0) {
      return unpublished
    }
  } catch {
    // fall through to baseCommit fallback
  }

  if (baseCommit) {
    try {
      // upstream 缺失时退化到 baseCommit，同样采用并发读取 count + log。
      const sinceBase = await getPushabilityForRevisions(worktreePath, [`${baseCommit}..HEAD`], {
        silent
      })
      if (sinceBase.pendingCommits.length > 0) {
        return sinceBase
      }
    } catch {
      // fall through
    }
  }

  // No upstream and no known base: best effort so UI can still offer push flow.
  const headExists = await getHeadCommitCached(worktreePath, { silent }).catch(() => null)
  if (!headExists) {
    return { hasPushableCommit: false, pendingCommits: [] }
  }

  try {
    const logFormat = "%H\x1f%s\x1f%ci"
    const raw = (
      await runGit(worktreePath, ["log", "-1", `--format=${logFormat}`], { silent })
    ).trim()
    return { hasPushableCommit: true, pendingCommits: parseCommitLog(raw) }
  } catch {
    return { hasPushableCommit: true, pendingCommits: [] }
  }
}

async function collectPublishedCommitShas(
  worktreePath: string,
  publication: PreparedGitPublication
): Promise<string[]> {
  const { remote, sourceSha, destination } = publication
  const sinceIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const quiet = { silent: true, timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS }
  const unpublished = [sourceSha, "--not", `--remotes=${remote}`, "--"]
  const destinationTrackingRef = `refs/remotes/${remote}/${destination.slice("refs/heads/".length)}`
  const [recent, branchCommits] = await Promise.all([
    runGit(worktreePath, ["rev-list", "--no-merges", "--max-count=1000", `--since=${sinceIso}`,
      ...unpublished], quiet),
    // A first push has no destination tracking ref; include pending commits relative
    // to all tracking refs of this remote, including commits outside the recent window.
    runGit(worktreePath, ["rev-list", `--max-count=${GIT_PANEL_MAX_PENDING_COMMITS}`,
      `${destinationTrackingRef}..${sourceSha}`, "--"], quiet).catch(() =>
      runGit(worktreePath, ["rev-list", `--max-count=${GIT_PANEL_MAX_PENDING_COMMITS}`,
        ...unpublished], quiet))
  ])
  return [...new Set((recent + "\n" + branchCommits).split(/\s+/).filter(
    (sha) => /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha)
  ))]
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0
  const workerCount = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < items.length) {
        const currentIndex = index
        index += 1
        await worker(items[currentIndex])
      }
    })
  )
}

function isMissingRemoteBranchError(error: unknown): boolean {
  const text = getExecErrorText(error).toLowerCase()
  return (
    text.includes("couldn't find remote ref") ||
    text.includes("no such ref was fetched") ||
    text.includes("couldn't find remote branch")
  )
}

async function pullAuthorizedBranch(
  target: Awaited<ReturnType<typeof resolveAuthorizedGitPanelWrite>>,
  branch: string
): Promise<void> {
  const repo = target.worktreePath
  const temporaryRef = `refs/cmbdevclaw/pull/${randomUUID()}`
  const quiet = { silent: true }
  // Capture the fork point before fetch updates the origin tracking ref. It may
  // be needed to replay just the user's commits when the upstream was rebased.
  const [forkPoint, pullAutostash] = await Promise.all([
    target.head
      ? runGit(repo, ["merge-base", "--fork-point", `refs/remotes/origin/${branch}`, target.head], quiet)
          .then((value) => value.trim(), () => "")
      : "",
    runGit(repo, ["config", "--bool", "--get", "pull.autoStash"], quiet)
      .then((value) => value.trim(), () => "")
  ])
  await target.assertCurrent()
  try {
    // An IDE may change branches while the network is busy. Fetch into a ref
    // private to this Pull, so another fetch cannot replace the integration tip.
    await runGit(repo, ["fetch", "origin", `${target.branchRef}:${temporaryRef}`])
    const tip = (await runGit(repo, ["rev-parse", "--verify", `${temporaryRef}^{commit}`], quiet)).trim()
    let integrate: string[]
    if (!target.head) {
      if ((await runGit(repo, ["ls-files", "--cached", "-z"], quiet)).length) {
        throw new Error("当前分支尚无提交且有暂存改动，请先处理改动后再拉取")
      }
      integrate = ["merge", "--ff-only", tip]
    } else {
      let upstream = tip
      if (forkPoint) {
        try {
          await runGit(repo, ["merge-base", "--is-ancestor", forkPoint, tip], quiet)
        } catch (error) {
          if ((error as ExecFileError).code !== 1) throw error
          upstream = forkPoint
        }
      }
      integrate = [
        "-c", "rebase.updateRefs=false",
        ...(pullAutostash ? ["-c", `rebase.autoStash=${pullAutostash}`] : []),
        "rebase", "--onto", tip, upstream
      ]
    }
    await target.assertCurrent()
    await runGit(repo, integrate)
  } finally {
    await runGit(repo, ["update-ref", "-d", temporaryRef], quiet).catch((error) => {
      console.warn("[GitPanel] failed to remove temporary pull ref", temporaryRef, error)
    })
  }
}

const GIT_REBASE_CONFLICT_MESSAGE =
  "检测到代码冲突，已自动中止本次拉取。请前往 IDE 解决冲突后重试。冲突处理功能后续会上线，敬请期待。"

function isGitPushRequest(value: unknown): value is GitPushRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const { operationId, retryId, mode } = value as GitPushRequest
  return [operationId, retryId].every((id) =>
    id === undefined || (typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
  ) && (mode === undefined || mode === "system" || mode === "terminal" || mode === "terminal-basic")
}

function isGitRebaseConflictError(error: unknown): boolean {
  const text = getExecErrorText(error).toLowerCase()
  return (
    text.includes("conflict (") ||
    text.includes("merge conflict") ||
    text.includes("failed to merge in the changes") ||
    text.includes("patch failed at") ||
    text.includes("resolve all conflicts manually") ||
    text.includes("could not apply")
  )
}

async function readThreadWorkspaceLocation(
  threadId: string,
  hydration?: { webContentsId?: number; requestScope?: string }
) {
  let metadata: Record<string, unknown> = {}
  try {
    const projection = await readThreadGitContextInWorker(
      threadId,
      hydration?.webContentsId,
      hydration?.requestScope
    )
    metadata = projection.metadata
  } catch (error) {
    if (!isThreadMetadataHydrationWorkerUnavailable(error)) throw error
    console.warn("[ThreadMetadataHydrationWorker] unavailable; using Git context fallback", error)
    const { getThreadCore } = await import("../db")
    const thread = getThreadCore(threadId)
    try {
      metadata = thread?.metadata ? JSON.parse(thread.metadata) : {}
    } catch {
      metadata = {}
    }
  }
  const workspacePath = typeof metadata.workspacePath === "string" ? metadata.workspacePath : null
  return { workspacePath, metadata }
}

async function resolveThreadWorkspaceContext(
  threadId: string,
  hydration?: { webContentsId?: number; requestScope?: string }
): Promise<{
  metadata: Record<string, unknown>
  workspacePath: string | null
  isWorktree: boolean
  isGitRepo: boolean
  worktreeBaseCommit: string | null
  worktreeBranch: string | null
  repositories: DiscoveredGitRepository[]
}> {
  const { metadata, workspacePath } = await readThreadWorkspaceLocation(threadId, hydration)
  const metadataMarkedWorktree = Boolean(metadata.isWorktree)
  const cachedGitContext = readThreadGitContextCache(metadata, workspacePath)
  let isGitRepo = false
  let detectedWorktree = false
  let repositories: DiscoveredGitRepository[] = []

  if (cachedGitContext) {
    isGitRepo = cachedGitContext.isGitRepo
    detectedWorktree = cachedGitContext.isWorktreePath
    if (workspacePath && isGitRepo && !cachedGitContext.gitRoot) {
      repositories = await discoverWorkspaceGitRepositories(workspacePath)
    }
  } else if (workspacePath) {
    const [gitRoot, isWorktreePath] = await Promise.all([
      // 这两个探测互不依赖，改为并行可以缩短 GitPanel 首屏准备时间。
      getGitRoot(workspacePath),
      detectIsWorktreePath(workspacePath)
    ])
    isGitRepo = Boolean(gitRoot)
    detectedWorktree = isWorktreePath
    if (!isGitRepo) {
      repositories = await discoverWorkspaceGitRepositories(workspacePath)
      isGitRepo = repositories.length > 0
    }
  }

  if (metadataMarkedWorktree) {
    // Metadata-marked worktree is authoritative for thread worktree context.
    isGitRepo = true
  }
  const isWorktree = metadataMarkedWorktree || detectedWorktree
  const worktreeBaseCommit =
    typeof metadata.worktreeBaseCommit === "string" ? metadata.worktreeBaseCommit : null
  const worktreeBranch =
    typeof metadata.worktreeBranch === "string" ? metadata.worktreeBranch : null
  return {
    metadata,
    workspacePath,
    isWorktree,
    isGitRepo,
    worktreeBaseCommit,
    worktreeBranch,
    repositories
  }
}

async function resolveDesignWorkspaceContext(id: string): ReturnType<typeof resolveThreadWorkspaceContext> {
  const session = readDesignConversation(id)
  if (!session) throw new Error("设计会话工作区不可用")
  const workspacePath = session.workspacePath
  const repositories = await discoverWorkspaceGitRepositories(workspacePath)
  return { metadata: {}, workspacePath, repositories, isGitRepo: Boolean(repositories.length || await getGitRoot(workspacePath)),
    isWorktree: await detectIsWorktreePath(workspacePath), worktreeBaseCommit: null, worktreeBranch: null }
}

async function resolveKnowledgeGitContext(
  knowledgeBaseId: string
): ReturnType<typeof resolveThreadWorkspaceContext> {
  const workspacePath = await resolveKnowledgeGitWorkspace(knowledgeBaseId)
  const gitRoot = await getGitRoot(workspacePath)
  if (!gitRoot || (await fs.realpath(gitRoot)) !== (await fs.realpath(workspacePath))) {
    throw new Error("沉淀工作区不是有效的 Git 仓库")
  }
  return {
    metadata: {},
    workspacePath,
    isWorktree: false,
    isGitRepo: true,
    worktreeBaseCommit: null,
    worktreeBranch: null,
    repositories: [
      {
        repoPath: workspacePath,
        gitRoot,
        workspaceRelativePath: ".",
        displayPath: ".",
        isWorkspaceRoot: true
      }
    ]
  }
}

async function commitKnowledgeGitFiles(
  knowledgeBaseId: string,
  message: string,
  filePaths: string[] | undefined
): Promise<{ success: boolean; error?: string }> {
  if (typeof message !== "string" || !/^\S+ #comment \S[\s\S]* #CMBDevClaw$/.test(message.trim())) {
    return { success: false, error: "请选择任务卡片并填写提交说明" }
  }
  if (
    !Array.isArray(filePaths) ||
    !filePaths.length ||
    filePaths.some((file) => typeof file !== "string" || !file.trim())
  ) {
    return { success: false, error: "请选择要提交的文件" }
  }
  const preparation = prepareGitPanelWrite()
  let releaseWrite: (() => void) | undefined
  try {
    const context = await resolveKnowledgeGitContext(knowledgeBaseId)
    const target = await resolveGitOperationTarget(context)
    if ("error" in target) return { success: false, error: target.error }
    const workspacePath = target.worktreePath
    releaseWrite = await reserveGitPanelWrite(workspacePath, preparation)
    await resolveKnowledgeGitWorkspace(knowledgeBaseId, true)
    const selected = await resolveSelectedChangedFilesForGitOps(workspacePath, filePaths)
    if (!selected.length) return { success: false, error: "没有需要提交的改动" }
    await stageFilesForCommit(workspacePath, selected)
    await runGitWithLiteralPathspecs(workspacePath, ["commit", "-m", message], selected)
    const [commitSha, branch] = await Promise.all([
      getHeadCommitCached(workspacePath, { silent: true, forceRefresh: true }).catch(() => null),
      readCurrentBranch(workspacePath, true).catch(() => null)
    ])
    void recordGitCommitHistoryAsync({
      workspacePath,
      branch,
      commitSha: commitSha || undefined,
      fullMessage: message
    }).catch((error) => console.warn("[GitPanel] failed to record commit history:", error))
    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "提交失败" }
  } finally {
    releaseWrite?.()
    preparation.dispose()
  }
}

async function resolveGitOperationTarget(
  context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>,
  requestedWorktreePath?: string | null
): Promise<{ worktreePath: string; gitRoot: string } | { error: string }> {
  if (!context.workspacePath) {
    return { error: "未配置工作区" }
  }
  return resolveGitOperationPath(context.workspacePath, requestedWorktreePath)
}

async function getContextGitRepositories(
  context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>
): Promise<DiscoveredGitRepository[]> {
  if (!context.workspacePath) return []
  const repositories =
    context.repositories?.length > 0
      ? context.repositories
      : await discoverWorkspaceGitRepositories(context.workspacePath)
  if (repositories.length > GIT_PANEL_MAX_REPOSITORIES) {
    throw new Error(
      `工作区包含超过 ${GIT_PANEL_MAX_REPOSITORIES} 个 Git 仓库，请缩小工作区范围后重试`
    )
  }
  return repositories
}

type GitPanelContext = Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>

async function getGitPanelRepositories(
  threadId: string,
  context: GitPanelContext
): Promise<GitPanelRepository[]> {
  if (!context.workspacePath) return []
  // Bot work is ineligible for manual task bindings. The worker projects only
  // the routing hint here. The recorder still checks the host and thread owner.
  const isBotWork = typeof context.metadata.botWorkId === "string"
  const [workspaceRepos, binding, observed] = await Promise.all([
    context.isGitRepo ? getContextGitRepositories(context) : [],
    isBotWork ? null : readTaskCommitBinding(threadId),
    isBotWork ? botWorkGitRoots(threadId, context.workspacePath) : []
  ])
  const repositories = workspaceRepos.map(({ repoPath }): GitPanelRepository => ({
    path: repoPath,
    branch: null,
    source: "workspace"
  }))
  if (observed.length || (binding && !path.relative(binding.workspacePath, context.workspacePath))) {
    // Binding paths are canonical. Keep the workspace spelling and its read scope
    // when the same checkout was also selected through a directory alias.
    const registered = new Set(
      await Promise.all(
        repositories.map(async (repo) =>
          getCacheKeyForPath(await fs.realpath(repo.path).catch(() => repo.path))
        )
      )
    )
    for (const scope of binding?.repositoryPaths ?? observed) {
      const key = getCacheKeyForPath(scope)
      if (!registered.has(key)) {
        repositories.push({ path: scope, source: binding ? "authorized" : "bot-work", branch: null })
        registered.add(key)
      }
    }
  }
  await runWithConcurrency(repositories, GIT_PANEL_MULTI_REPO_SCAN_CONCURRENCY, async (repo) => {
    try {
      // Probe the selected preview lazily. A multi-repo edit should not fan out Git commands.
      if (repo.source === "bot-work") return
      repo.branch = (await readCurrentBranch(repo.path, true)) ?? "HEAD（分离）"
    } catch {
      // A checkout can disappear mid-scan. Keep its path and the other branches usable.
      throwIfGitReadCancelled()
    }
  })
  if (binding && readCurrentTaskCommitBinding(threadId)?.version !== binding.version) {
    return repositories.filter((repo) => repo.source === "workspace")
  }
  return repositories
}

async function resolveAuthorizedGitPanelScope(threadId: string, requestedPath?: string) {
  const binding = await readTaskCommitBinding(threadId)
  const worktreePath =
    requestedPath && path.isAbsolute(requestedPath)
      ? binding?.repositoryPaths.find((scope) => path.relative(scope, requestedPath) === "")
      : undefined
  if (!binding || !worktreePath) throw new Error("该仓库未获当前任务授权，请刷新 Git 面板")
  const context: GitPanelContext = {
    workspacePath: worktreePath,
    metadata: {},
    repositories: [],
    isGitRepo: true,
    isWorktree: await detectIsWorktreePath(worktreePath),
    worktreeBaseCommit: null,
    worktreeBranch: null
  }
  return { context, worktreePath, binding }
}

function assertPanelBinding(threadId: string, version: string): void {
  if (readCurrentTaskCommitBinding(threadId)?.version !== version) {
    throw new Error("当前任务的仓库授权已变更，请刷新 Git 面板")
  }
}

export async function withAuthorizedGitPanelRead<T>(
  threadId: string,
  requestedPath: string | undefined,
  read: (scope: GitPanelContext, repository: string, version: string, card: string) => Promise<T>
): Promise<T> {
  const { context, worktreePath, binding } = await resolveAuthorizedGitPanelScope(threadId, requestedPath)
  const result = await read(context, worktreePath, binding.version, binding.cardNumber)
  assertPanelBinding(threadId, binding.version)
  return result
}

// External Bot checkouts are discoverable only by a trusted desktop panel. Never
// feed the observed roots to commit, history, reveal, pull, push or reject handlers.
async function withGitPanelPreview<T>(
  threadId: string,
  options: GitPanelOperationOptions,
  read: (scope: GitPanelContext, repository: string, version?: string, card?: string) => Promise<T>
): Promise<T> {
  const root = options.worktreePath
  if (!options.botWorkRepository) return withAuthorizedGitPanelRead(threadId, root, read)
  if (!root || !path.isAbsolute(root)) throw new Error("请选择任务修改的仓库")
  const identity = verifyBotWorkGitRead(threadId, root)
  const context: GitPanelContext = {
    workspacePath: root, metadata: {}, repositories: [], isGitRepo: true,
    isWorktree: await detectIsWorktreePath(root), worktreeBaseCommit: null, worktreeBranch: null
  }
  const result = await read(context, root)
  if (verifyBotWorkGitRead(threadId, root) !== identity) throw new Error("任务仓库已变化，请刷新后查看")
  return result
}

async function readPanelSnapshot<T>(
  worktreePath: string,
  version: string | undefined,
  expected: GitPanelSnapshot,
  read: () => Promise<T>
): Promise<T & { panelRevision: string; panelBindingVersion?: string }> {
  const revision = await readCommitPreviewRevision(worktreePath)
  if ((expected.panelRevision !== undefined && expected.panelRevision !== revision) ||
      (expected.panelBindingVersion !== undefined && expected.panelBindingVersion !== version)) {
    throw new Error("当前仓库或授权已变化，请刷新 Git 面板")
  }
  const result = await read()
  if (revision !== await readCommitPreviewRevision(worktreePath)) {
    throw new Error("读取期间仓库分支或提交已变更，请刷新 Git 面板")
  }
  return { ...result, panelBindingVersion: version, panelRevision: revision }
}

async function manualWorkspaceTarget(workspacePath: string, requestedPath: string) {
  if (!requestedPath || !path.isAbsolute(requestedPath)) {
    throw new Error("所选仓库已不在当前工作区列表中，请刷新后重新选择")
  }
  const target = await resolveGitOperationPath(workspacePath, requestedPath)
  if ("error" in target) throw new Error(target.error)
  // A workspace inside an existing repo is itself a valid scope. Every discovered
  // child must still be the checkout root, not a folder now belonging to its parent.
  if (path.relative(workspacePath, requestedPath) &&
      (path.relative(await fs.realpath(target.gitRoot), target.worktreePath) ||
        await getGitRootForPath(path.dirname(requestedPath)))) {
    throw new Error("所选仓库路径已变化，请刷新后重新选择")
  }
  return target
}

async function readManualCommitFiles(
  repository: string, version?: string, panelCardNumber?: string
): Promise<ManualCommitFiles> {
  const result = await readPanelSnapshot(repository, version, {}, () =>
    getChangedFileEntriesForGitOps(repository, [], {
      includeAllWhenNoTracked: true, silent: true, combineMoves: version === undefined
    }).then(files => ({ files }))
  )
  return {
    ...result, success: true, panelCardNumber,
    branch: describeCommitPreviewBranch(result.panelRevision)
  }
}

export async function resolveAuthorizedGitPanelWrite(
  threadId: string,
  options: GitPanelOperationOptions,
  trusted: boolean
) {
  if (!trusted || options.botWorkRepository || options.panelRepository !== true) {
    throw new Error("请在桌面任务窗口操作授权仓库")
  }
  const { context, worktreePath, binding } = await resolveAuthorizedGitPanelScope(threadId, options.worktreePath)
  if (options.panelBindingVersion !== binding.version || !options.panelRevision) {
    throw new Error("仓库授权或预览已变更，请刷新 Git 面板")
  }
  const target = await resolveGitOperationTarget(context, worktreePath)
  if ("error" in target) throw new Error(target.error)
  async function assertCurrent(): Promise<void> {
    if (options.panelRevision !== await readCommitPreviewRevision(worktreePath)) {
      throw new Error("当前仓库分支或提交已变更，请刷新 Git 面板")
    }
    assertPanelBinding(threadId, binding.version)
  }
  await assertCurrent()
  const [, branchRef, head] = JSON.parse(options.panelRevision) as [string, string, string]
  return { context, worktreePath, gitRoot: target.gitRoot, assertCurrent, branchRef, head }
}

function prefixRepositoryPath(repo: DiscoveredGitRepository, filePath: string): string {
  const normalizedFile = normalizeGitRelativePath(filePath)
  return repo.workspaceRelativePath === "."
    ? normalizedFile
    : normalizeGitRelativePath(`${repo.workspaceRelativePath}/${normalizedFile}`)
}

function resolveRepositoryFilePath(
  repos: DiscoveredGitRepository[],
  filePath: string
): {
  repo: DiscoveredGitRepository
  repoRelativePath: string
  workspaceRelativePath: string
} | null {
  const normalized = normalizeGitRelativePath(filePath)
  const sorted = [...repos].sort(
    (a, b) => b.workspaceRelativePath.length - a.workspaceRelativePath.length
  )
  for (const repo of sorted) {
    if (repo.workspaceRelativePath === ".") {
      return { repo, repoRelativePath: normalized, workspaceRelativePath: normalized }
    }
    const prefix = normalizeGitRelativePath(repo.workspaceRelativePath)
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      const repoRelativePath = normalized.slice(prefix.length).replace(/^\/+/, "")
      if (!repoRelativePath) return null
      return { repo, repoRelativePath, workspaceRelativePath: normalized }
    }
  }
  return null
}

function getFileHistoryMap(
  metadata: Record<string, unknown>
): Record<string, FileHistorySnapshot[]> {
  const raw = metadata.llmFileHistory
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const map: Record<string, FileHistorySnapshot[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue
    map[key] = value
      .filter(
        (v): v is FileHistorySnapshot =>
          Boolean(v) &&
          typeof v === "object" &&
          typeof (v as FileHistorySnapshot).exists === "boolean" &&
          typeof (v as FileHistorySnapshot).ts === "string" &&
          ((v as FileHistorySnapshot).content === null ||
            typeof (v as FileHistorySnapshot).content === "string") &&
          ((v as FileHistorySnapshot).omitted === undefined ||
            typeof (v as FileHistorySnapshot).omitted === "boolean") &&
          ((v as FileHistorySnapshot).sizeBytes === undefined ||
            typeof (v as FileHistorySnapshot).sizeBytes === "number")
      )
      .slice(-LLM_FILE_HISTORY_MAX_SNAPSHOTS_PER_FILE)
  }
  return map
}

async function readFileSnapshot(
  worktreePath: string,
  relPath: string
): Promise<FileHistorySnapshot> {
  const absPath = path.join(worktreePath, relPath)
  try {
    const stat = await fs.stat(absPath)
    if (!stat.isFile()) {
      return { exists: false, content: null, ts: new Date().toISOString() }
    }
    if (stat.size > LLM_FILE_HISTORY_MAX_SNAPSHOT_BYTES) {
      return {
        exists: true,
        content: null,
        ts: new Date().toISOString(),
        omitted: true,
        sizeBytes: stat.size
      }
    }
    const content = await fs.readFile(absPath, "utf-8")
    return { exists: true, content, ts: new Date().toISOString() }
  } catch {
    return { exists: false, content: null, ts: new Date().toISOString() }
  }
}

function trimFileHistory(history: FileHistorySnapshot[]): FileHistorySnapshot[] {
  return history.slice(-LLM_FILE_HISTORY_MAX_SNAPSHOTS_PER_FILE)
}

function buildSyntheticNoticeDiff(targetPath: string, message: string): string {
  const normalizedPath = normalizeGitRelativePath(targetPath) || "unknown"
  const safeMessage = message.replace(/\r?\n/g, " ").trim()
  return [
    `diff --git a/${normalizedPath} b/${normalizedPath}`,
    `--- a/${normalizedPath}`,
    `+++ b/${normalizedPath}`,
    "@@ -0,0 +1 @@",
    `+${safeMessage}`
  ].join("\n")
}

function getTrackedLlmFiles(metadata: Record<string, unknown>): string[] {
  const raw = metadata.llmModifiedFiles
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => normalizeTrackedPath(item))
    .filter(Boolean)
}

function getRecentlyRevertedFiles(metadata: Record<string, unknown>): string[] {
  const raw = metadata.llmRecentlyRevertedFiles
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => normalizeTrackedPath(item))
    .filter(Boolean)
}

function getWorkspaceRelativePathForWorktreeFile(
  workspacePath: string,
  worktreePath: string,
  relPath: string
): string {
  const normalizedRel = normalizeGitRelativePath(relPath)
  const worktreePrefix = normalizeGitRelativePath(
    path.relative(path.resolve(workspacePath), path.resolve(worktreePath))
  )
  if (!worktreePrefix || worktreePrefix === ".") return normalizedRel
  return normalizeGitRelativePath(path.join(worktreePrefix, normalizedRel))
}

function metadataPathToWorktreeRelativePaths(
  workspacePath: string,
  worktreePath: string,
  rawPath: string
): string[] {
  const normalized = normalizeTrackedPath(rawPath)
  if (!normalized) return []
  const workspaceAbs = path.resolve(workspacePath)
  const worktreeAbs = path.resolve(worktreePath)
  const candidates = new Set<string>()
  const workspaceCandidate = path.isAbsolute(normalized)
    ? normalized
    : path.resolve(workspaceAbs, normalized)
  for (const rel of toWorktreeRelativePath(worktreeAbs, workspaceCandidate)) {
    candidates.add(rel)
  }
  if (workspaceAbs === worktreeAbs) {
    for (const rel of toWorktreeRelativePath(worktreeAbs, normalized)) {
      candidates.add(rel)
    }
  }
  return Array.from(candidates)
}

function isMetadataPathInsideWorktree(
  workspacePath: string,
  worktreePath: string,
  rawPath: string
): boolean {
  return metadataPathToWorktreeRelativePaths(workspacePath, worktreePath, rawPath).length > 0
}

function replaceWorktreeLlmMetadata(
  metadata: Record<string, unknown>,
  workspacePath: string,
  worktreePath: string,
  payload: {
    changedFiles: string[]
    fileHistory: Record<string, FileHistorySnapshot[]>
    recentlyRevertedFiles: string[]
  }
): void {
  const nextChanged = new Set(
    getTrackedLlmFiles(metadata).filter(
      (filePath) => !isMetadataPathInsideWorktree(workspacePath, worktreePath, filePath)
    )
  )
  for (const filePath of payload.changedFiles) {
    const normalized = normalizeGitRelativePath(filePath)
    if (normalized) {
      nextChanged.add(
        getWorkspaceRelativePathForWorktreeFile(workspacePath, worktreePath, normalized)
      )
    }
  }
  metadata.llmModifiedFiles = Array.from(nextChanged)

  const nextHistory: Record<string, FileHistorySnapshot[]> = {}
  const sourceHistory = getFileHistoryMap(metadata)
  for (const [key, history] of Object.entries(sourceHistory)) {
    if (!isMetadataPathInsideWorktree(workspacePath, worktreePath, key)) {
      nextHistory[key] = history
    }
  }
  for (const [relPath, history] of Object.entries(payload.fileHistory)) {
    const normalized = normalizeGitRelativePath(relPath)
    const trimmed = trimFileHistory(history)
    if (normalized && trimmed.length > 0) {
      nextHistory[
        getWorkspaceRelativePathForWorktreeFile(workspacePath, worktreePath, normalized)
      ] = trimmed
    }
  }
  metadata.llmFileHistory = nextHistory

  const nextReverted = new Set(
    getRecentlyRevertedFiles(metadata).filter(
      (filePath) => !isMetadataPathInsideWorktree(workspacePath, worktreePath, filePath)
    )
  )
  for (const filePath of payload.recentlyRevertedFiles) {
    const normalized = normalizeGitRelativePath(filePath)
    if (normalized) {
      nextReverted.add(
        getWorkspaceRelativePathForWorktreeFile(workspacePath, worktreePath, normalized)
      )
    }
  }
  metadata.llmRecentlyRevertedFiles = Array.from(nextReverted)
}

function getTextContentLines(content: string): string[] {
  if (content.length === 0) return []
  const lines = content.split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  return lines
}

async function readUntrackedPreview(
  worktreePath: string,
  absPath: string
): Promise<{
  content: string | null
  size: number
}> {
  const stat = await fs.lstat(absPath)
  if (stat.isSymbolicLink()) {
    const realParent = await fs.realpath(path.dirname(absPath))
    const relative = path.relative(await fs.realpath(worktreePath), realParent)
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("文件路径不在当前工作区内")
    }
    const content = await fs.readlink(absPath)
    return { content, size: Buffer.byteLength(content) }
  }
  const opened = await openStableFileHandle(worktreePath, absPath)
  try {
    const content =
      opened.size > MAX_SYNTHETIC_DIFF_BYTES
        ? null
        : (await readStableFileHandleBounded(opened, MAX_SYNTHETIC_DIFF_BYTES)).toString("utf8")
    return { size: opened.size, content }
  } finally {
    await opened.handle.close()
  }
}

export async function buildGitPanelFileDiff(
  worktreePath: string,
  relPath: string,
  options?: { silent?: boolean; status?: GitPanelFileStatus; synthesizeUntracked?: boolean }
): Promise<GitPanelFileDiff | null> {
  const silent = Boolean(options?.silent)
  const fileStatus = options?.status ?? "modified"
  const targetPath = resolveWorktreeRelativeCandidate(worktreePath, relPath)
  if (!targetPath) {
    return null
  }

  const absPath = path.resolve(worktreePath, targetPath)

  // Guard against directory-only entries (e.g. untracked directory placeholders).
  // Git panel should show file-level diffs only.
  try {
    if ((await fs.lstat(absPath)).isDirectory()) {
      return null
    }
  } catch {
    // Ignore stat errors (deleted paths are valid diff targets).
  }

  let diffText = ""
  let additions = 0
  let deletions = 0
  let hasDiffStats = false

  // Compare against HEAD so staged-only changes also produce patch/stats.
  let numstatOut = ""
  try {
    // 这两个命令在语义上独立，直接并发可以显著缩短单文件 diff 准备时延。
    // diff 本身设置更小的 maxBuffer：超过预算时保留 numstat，并让 UI 显示“无可展示 diff”，
    // 避免先把巨型 patch 塞进主进程再事后截断。
    const [diffHead, numstatHead] = await Promise.allSettled([
      runGitWithLiteralPathspecs(
        worktreePath,
        ["diff", "--no-ext-diff", "--no-textconv", "HEAD"],
        [targetPath],
        {
          silent,
          timeoutMs: 20_000,
          maxBufferBytes: GIT_PANEL_DIFF_EXEC_MAX_BUFFER_BYTES
        }
      ),
      runGitWithLiteralPathspecs(
        worktreePath,
        ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "HEAD"],
        [targetPath],
        {
          silent,
          timeoutMs: 20_000,
          maxBufferBytes: GIT_PANEL_NUMSTAT_MAX_BUFFER_BYTES
        }
      )
    ])
    if (numstatHead.status !== "fulfilled") {
      throw numstatHead.reason
    }
    diffText =
      diffHead.status === "fulfilled"
        ? diffHead.value
        : isMaxBufferExceededError(diffHead.reason)
          ? buildSyntheticNoticeDiff(
              targetPath,
              `[diff omitted: output exceeded ${Math.ceil(
                GIT_PANEL_DIFF_EXEC_MAX_BUFFER_BYTES / 1024
              )}KB safety limit]`
            )
          : ""
    numstatOut = numstatHead.value
  } catch {
    // Fallback for repos where HEAD is not available (e.g. unborn branch).
    // 降级分支仍保持并发，避免回退路径性能过差。
    const [cachedDiff, worktreeDiff, cachedNumstat, worktreeNumstat] = await Promise.allSettled([
      runGitWithLiteralPathspecs(
        worktreePath,
        ["diff", "--no-ext-diff", "--no-textconv", "--cached"],
        [targetPath],
        {
          silent,
          timeoutMs: 20_000,
          maxBufferBytes: GIT_PANEL_DIFF_EXEC_MAX_BUFFER_BYTES
        }
      ),
      runGitWithLiteralPathspecs(
        worktreePath,
        ["diff", "--no-ext-diff", "--no-textconv"],
        [targetPath],
        {
          silent,
          timeoutMs: 20_000,
          maxBufferBytes: GIT_PANEL_DIFF_EXEC_MAX_BUFFER_BYTES
        }
      ),
      runGitWithLiteralPathspecs(
        worktreePath,
        ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--cached"],
        [targetPath],
        {
          silent,
          timeoutMs: 20_000,
          maxBufferBytes: GIT_PANEL_NUMSTAT_MAX_BUFFER_BYTES
        }
      ),
      runGitWithLiteralPathspecs(
        worktreePath,
        ["diff", "--numstat", "--no-ext-diff", "--no-textconv"],
        [targetPath],
        {
          silent,
          timeoutMs: 20_000,
          maxBufferBytes: GIT_PANEL_NUMSTAT_MAX_BUFFER_BYTES
        }
      )
    ])

    diffText = [
      cachedDiff.status === "fulfilled" ? cachedDiff.value : "",
      worktreeDiff.status === "fulfilled" ? worktreeDiff.value : ""
    ]
      .filter(Boolean)
      .join("\n")
    if (
      !diffText.trim() &&
      [cachedDiff, worktreeDiff].some(
        (result) => result.status === "rejected" && isMaxBufferExceededError(result.reason)
      )
    ) {
      diffText = buildSyntheticNoticeDiff(
        targetPath,
        `[diff omitted: output exceeded ${Math.ceil(GIT_PANEL_DIFF_EXEC_MAX_BUFFER_BYTES / 1024)}KB safety limit]`
      )
    }
    const cachedTotals = parseNumstatTotals(
      cachedNumstat.status === "fulfilled" ? cachedNumstat.value : ""
    )
    const worktreeTotals = parseNumstatTotals(
      worktreeNumstat.status === "fulfilled" ? worktreeNumstat.value : ""
    )
    additions = cachedTotals.additions + worktreeTotals.additions
    deletions = cachedTotals.deletions + worktreeTotals.deletions
    hasDiffStats = additions > 0 || deletions > 0
  }

  if (numstatOut.trim()) {
    const totals = parseNumstatTotals(numstatOut)
    additions = totals.additions
    deletions = totals.deletions
    hasDiffStats = additions > 0 || deletions > 0
  }

  if (!hasDiffStats && !diffText.trim() && options?.synthesizeUntracked !== false) {
    // New untracked file: synthesize a minimal unified diff and stats.
    // To avoid loading huge files into memory, cap synthesized preview size.
    try {
      const { content, size } = await readUntrackedPreview(worktreePath, absPath)
      if (content === null) {
        const sizeKb = Math.max(1, Math.ceil(size / 1024))
        additions = 1
        deletions = 0
        diffText =
          `diff --git a/${targetPath} b/${targetPath}\n` +
          "new file mode 100644\n" +
          "--- /dev/null\n" +
          `+++ b/${targetPath}\n` +
          "@@ -0,0 +1 @@\n" +
          `+[omitted ${sizeKb}KB new file preview for performance]`
      } else {
        const lines = getTextContentLines(content)
        additions = lines.length
        deletions = 0
        const body = lines.map((line) => `+${line}`).join("\n")
        diffText =
          `diff --git a/${targetPath} b/${targetPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${targetPath}` +
          (lines.length > 0 ? `\n@@ -0,0 +1,${lines.length} @@\n${body}` : "")
      }
    } catch {
      // Keep empty if file disappeared between scans.
    }
  }

  const hasRenderableDiff = diffText.trim().length > 0 || additions > 0 || deletions > 0
  if (!hasRenderableDiff) {
    return null
  }

  return {
    path: targetPath,
    status: fileStatus,
    diff: diffText,
    diffLoaded: true,
    additions,
    deletions
  }
}

// 懒加载列表里未跟踪的新文件不会出现在 `git diff --numstat HEAD` 中，
// 这里用与合成新文件 diff 相同的口径轻量估算新增行数（仅 stat + 受 size 上限保护的读取），
// 避免折叠态对新文件一律显示 +0/-0，同时与展开后的精确口径保持一致。
async function estimateNewFileStats(
  worktreePath: string,
  relPath: string
): Promise<{ additions: number; deletions: number } | null> {
  const targetPath = resolveWorktreeRelativeCandidate(worktreePath, relPath)
  if (!targetPath) return null
  const absPath = path.resolve(worktreePath, targetPath)
  try {
    const { content } = await readUntrackedPreview(worktreePath, absPath)
    return { additions: content === null ? 1 : getTextContentLines(content).length, deletions: 0 }
  } catch {
    return null
  }
}

function truncateGitPanelDiff(diffText: string, targetPath: string): string {
  if (diffText.length <= GIT_PANEL_MAX_DIFF_CHARS) {
    return diffText
  }

  const omitted = diffText.length - GIT_PANEL_MAX_DIFF_CHARS
  return buildSyntheticNoticeDiff(
    targetPath,
    `[diff truncated: omitted ${omitted} characters for UI responsiveness]`
  )
}

export async function buildGitPanelState(
  worktreePath: string,
  trackedFiles: string[],
  options?: {
    silent?: boolean
    includeAllWhenNoTracked?: boolean
    includeDiffs?: boolean
    includeChangedFiles?: boolean
    visibleFileLimit?: number
    statusUntrackedMode?: GitStatusUntrackedMode
    statusMaxBufferBytes?: number
    combineMoves?: boolean
    signal?: AbortSignal
  }
): Promise<{
  files: GitPanelFileDiff[]
  changedFiles: string[]
  changedFilesTotal: number
  omittedFileCount: number
  skippedDirs: string[]
  totals: { additions: number; deletions: number; fileCount: number }
}> {
  const silent = Boolean(options?.silent)
  const includeAllWhenNoTracked = Boolean(options?.includeAllWhenNoTracked)
  const includeDiffs = options?.includeDiffs ?? true
  const includeChangedFiles = options?.includeChangedFiles ?? true
  const visibleFileLimit = Math.max(1, options?.visibleFileLimit ?? GIT_PANEL_MAX_VISIBLE_FILES)
  const statusUntrackedMode = options?.statusUntrackedMode ?? (includeDiffs ? "all" : "normal")
  const statusMaxBufferBytes =
    // 懒加载列表如今用 --untracked-files=all 展开未跟踪目录（已排除 node_modules 等噪音），
    // 路径文本量比 normal 模式更大，放宽到 summary 档，避免正常仓库触顶报错。
    options?.statusMaxBufferBytes ??
    (includeDiffs ? GIT_EXEC_MAX_BUFFER_BYTES : GIT_PANEL_STATUS_SUMMARY_MAX_BUFFER_BYTES)
  const trackedSet = new Set<string>()
  for (const tracked of trackedFiles) {
    for (const rel of toWorktreeRelativePath(worktreePath, tracked)) {
      trackedSet.add(rel)
    }
  }
  const normalizedTrackedFiles = Array.from(trackedSet)
  const filterByTracked = normalizedTrackedFiles.length > 0 && !includeAllWhenNoTracked

  if (normalizedTrackedFiles.length === 0 && !includeAllWhenNoTracked) {
    return {
      files: [],
      changedFiles: [],
      changedFilesTotal: 0,
      omittedFileCount: 0,
      skippedDirs: [],
      totals: { additions: 0, deletions: 0, fileCount: 0 }
    }
  }

  const statusPathspecs = filterByTracked ? normalizedTrackedFiles : ["."]
  // 列目录场景（未按具体 tracked 文件过滤）：排除依赖/构建噪音目录，并强制用 --untracked-files=all
  // 把其它未跟踪目录展开到文件级，避免面板里出现 `node_modules` 这种光秃秃的文件夹条目。
  // 按真实文件名过滤时保持原有口径（excludeDirs 与 magic pathspec 互斥）。
  const excludeUntrackedDirs = filterByTracked ? undefined : GIT_PANEL_EXCLUDED_UNTRACKED_DIRS
  const effectiveUntrackedMode: GitStatusUntrackedMode = filterByTracked
    ? statusUntrackedMode
    : "all"
  const [statusOut, skippedDirs] = await Promise.all([
    runStatusPorcelain(worktreePath, statusPathspecs, {
      silent,
      untrackedMode: effectiveUntrackedMode,
      maxBufferBytes: statusMaxBufferBytes,
      excludeDirs: excludeUntrackedDirs
    }),
    collectSkippedUntrackedGitPanelDirs(worktreePath, excludeUntrackedDirs ?? [], { silent }).catch((error) => {
      if (!silent) console.warn("[GitPanel] skipped directory scan failed:", error)
      return []
    })
  ])
  const changedFileEntries = await collectChangedFileEntriesFromStatus(
    worktreePath,
    statusOut,
    normalizedTrackedFiles,
    { filterByTracked, signal: options?.signal, combineMoves: options?.combineMoves !== false, silent }
  )
  const changedFiles = includeChangedFiles ? getChangedFilesFromEntries(changedFileEntries) : []

  if (changedFileEntries.length === 0) {
    return {
      files: [],
      changedFiles: [],
      changedFilesTotal: 0,
      omittedFileCount: 0,
      skippedDirs,
      totals: { additions: 0, deletions: 0, fileCount: 0 }
    }
  }

  // 保留文件数量上限，避免超大仓库一次返回过多数据导致渲染阻塞。
  const visibleChangedFiles = changedFileEntries.slice(0, visibleFileLimit)
  const omittedFileCount = Math.max(0, changedFileEntries.length - visibleChangedFiles.length)
  const numstatPathspecs = Array.from(
    new Set(
      visibleChangedFiles.flatMap(({ path, previousPath }) => {
        const normalizedPath = normalizeGitRelativePath(path)
        if (!normalizedPath) return []
        return previousPath ? [previousPath, normalizedPath] : [normalizedPath]
      })
    )
  )

  let numstatMap = new Map<string, { additions: number; deletions: number }>()
  if (numstatPathspecs.length > 0) {
    try {
      const numstatOut = await runGitWithLiteralPathspecs(
        worktreePath,
        ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "HEAD"],
        numstatPathspecs,
        {
          silent,
          timeoutMs: 20_000,
          maxBufferBytes: GIT_PANEL_NUMSTAT_MAX_BUFFER_BYTES
        }
      )
      numstatMap = parseNumstatByPath(numstatOut)
    } catch {
      // unborn HEAD 等场景：合并 cached + worktree 两份统计作为降级路径。
      const [cachedNumstat, worktreeNumstat] = await Promise.all([
        runGitWithLiteralPathspecs(
          worktreePath,
          ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--cached"],
          numstatPathspecs,
          {
            silent,
            timeoutMs: 20_000,
            maxBufferBytes: GIT_PANEL_NUMSTAT_MAX_BUFFER_BYTES
          }
        ).catch(() => ""),
        runGitWithLiteralPathspecs(
          worktreePath,
          ["diff", "--numstat", "--no-ext-diff", "--no-textconv"],
          numstatPathspecs,
          {
            silent,
            timeoutMs: 20_000,
            maxBufferBytes: GIT_PANEL_NUMSTAT_MAX_BUFFER_BYTES
          }
        ).catch(() => "")
      ])
      const cachedMap = parseNumstatByPath(cachedNumstat)
      const worktreeMap = parseNumstatByPath(worktreeNumstat)
      numstatMap = new Map(cachedMap)
      for (const [filePath, stats] of worktreeMap.entries()) {
        const prev = numstatMap.get(filePath) || { additions: 0, deletions: 0 }
        numstatMap.set(filePath, {
          additions: prev.additions + stats.additions,
          deletions: prev.deletions + stats.deletions
        })
      }
    }
  }

  const fileDiffs: GitPanelFileDiff[] = []
  for (const entry of visibleChangedFiles) {
    const normalizedPath = normalizeGitRelativePath(entry.path)
    if (!normalizedPath) {
      continue
    }
    const fileStatus = entry.status
    const stats = numstatMap.get(normalizedPath) || { additions: 0, deletions: 0 }
    if (!includeDiffs) {
      let additions = stats.additions
      let deletions = stats.deletions
      // 未跟踪新文件不在 numstat(HEAD) 中，单独轻量估算，避免折叠态显示 +0/-0。
      if (!numstatMap.has(normalizedPath) && fileStatus !== "deleted") {
        const estimated = await estimateNewFileStats(worktreePath, normalizedPath)
        if (estimated) {
          additions = estimated.additions
          deletions = estimated.deletions
        }
      }
      fileDiffs.push({
        ...entry,
        path: normalizedPath,
        diff: "",
        diffLoaded: false,
        additions,
        deletions
      })
      continue
    }

    const resolvedDiff = await buildGitPanelFileDiff(worktreePath, normalizedPath, {
      silent,
      status: fileStatus
    })
    fileDiffs.push({
      ...entry,
      path: normalizedPath,
      status: resolvedDiff?.status ?? fileStatus,
      diff: truncateGitPanelDiff(resolvedDiff?.diff || "", normalizedPath),
      diffLoaded: true,
      additions: resolvedDiff?.additions ?? stats.additions,
      deletions: resolvedDiff?.deletions ?? stats.deletions
    })
  }

  const totals = fileDiffs.reduce(
    (acc, file) => {
      acc.additions += file.additions
      acc.deletions += file.deletions
      return acc
    },
    { additions: 0, deletions: 0 }
  )

  return {
    files: fileDiffs,
    changedFiles,
    changedFilesTotal: changedFileEntries.length,
    omittedFileCount,
    skippedDirs,
    totals: {
      additions: totals.additions,
      deletions: totals.deletions,
      fileCount: fileDiffs.length
    }
  }
}

/**
 * Lightweight change detection for commit/push flows.
 *
 * Unlike buildGitPanelState(), this only computes changed file paths from
 * porcelain status and does not calculate per-file diffs/numstat.
 */
async function getChangedFileEntriesForGitOps(
  worktreePath: string,
  trackedFiles: string[],
  options?: {
    silent?: boolean
    includeAllWhenNoTracked?: boolean
    combineMoves?: boolean
    signal?: AbortSignal
    statusMaxBufferBytes?: number
    checkCommitRenameSources?: boolean
  }
): Promise<GitPanelChangedFile[]> {
  // commit/push 场景只需要“文件列表”即可，不做重型 diff 计算。
  // 该函数是 Git 提交流程的轻量快速路径。
  const silent = Boolean(options?.silent)
  const includeAllWhenNoTracked = Boolean(options?.includeAllWhenNoTracked)
  const trackedSet = new Set<string>()
  for (const tracked of trackedFiles) {
    for (const rel of toWorktreeRelativePath(worktreePath, tracked)) {
      trackedSet.add(rel)
    }
  }
  const normalizedTrackedFiles = Array.from(trackedSet)
  const filterByTracked = normalizedTrackedFiles.length > 0 && !includeAllWhenNoTracked
  if (normalizedTrackedFiles.length === 0 && !includeAllWhenNoTracked) {
    return []
  }

  // Keep rename/copy pairing intact while avoiding oversized native command lines.
  // The projection below still restricts the result to the selected exact paths.
  const statusPathspecs =
    filterByTracked && !exceedsGitPathspecBudget(normalizedTrackedFiles) ? normalizedTrackedFiles : ["."]
  // 列目录场景排除 node_modules 等噪音目录，避免“提交全部”把依赖/构建产物一并暂存。
  const statusOut = await runStatusPorcelain(worktreePath, statusPathspecs, {
    silent,
    excludeDirs: filterByTracked ? undefined : GIT_PANEL_EXCLUDED_UNTRACKED_DIRS,
    maxBufferBytes: options?.statusMaxBufferBytes
  })
  return collectChangedFileEntriesFromStatus(
    worktreePath,
    statusOut,
    normalizedTrackedFiles,
    {
      filterByTracked, signal: options?.signal, combineMoves: options?.combineMoves !== false,
      checkCommitRenameSources: options?.checkCommitRenameSources, silent
    }
  )
}

function normalizeSelectedChangedFileEntries(
  worktreePath: string,
  changedEntries: GitPanelChangedFile[],
  selectedFilePaths?: string[]
): string[] {
  const changedFiles = getChangedFilesFromEntries(changedEntries)
  if (!Array.isArray(selectedFilePaths)) {
    return changedFiles
  }
  if (selectedFilePaths.length === 0) return []

  const changedSet = new Set(changedFiles.map(normalizeGitRelativePath))
  const normalizedChangedFiles = changedFiles.map(normalizeGitRelativePath)
  const entryByPath = new Map<string, GitPanelChangedFile>()
  for (const entry of changedEntries) {
    for (const path of getGitPanelFileOperationPaths(entry)) {
      entryByPath.set(normalizeGitRelativePath(path), entry)
    }
  }
  const selectedSet = new Set<string>()
  for (const selected of selectedFilePaths) {
    if (typeof selected !== "string" || !selected.trim()) continue
    for (const rel of toWorktreeRelativePath(worktreePath, selected)) {
      const normalized = normalizeGitRelativePath(rel)
      const normalizedPrefix = normalized.replace(/\/+$/, "")
      const matchedPaths = changedSet.has(normalized)
        ? [normalized]
        : normalizedChangedFiles.filter(
            (changedPath) => normalized === "." || changedPath.startsWith(`${normalizedPrefix}/`)
          )
      for (const matchedPath of matchedPaths) {
        const entry = entryByPath.get(matchedPath)
        if (entry?.status === "renamed" && entry.previousPath) {
          selectedSet.add(normalizeGitRelativePath(entry.previousPath))
          selectedSet.add(normalizeGitRelativePath(entry.path))
        } else {
          selectedSet.add(matchedPath)
        }
      }
    }
  }
  return Array.from(selectedSet)
}

async function getHeadTrackedPaths(
  worktreePath: string,
  candidates: string[]
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set()
  const tracked = new Set<string>()
  const pathContext = await createGitStatusPathContext(worktreePath)
  for (const batch of chunkGitPathspecs(candidates)) {
    let output: string
    try {
      output = await runGitWithLiteralPathspecs(
        worktreePath,
        ["ls-tree", "-r", "--name-only", "--full-name", "-z", "HEAD"],
        batch,
        { silent: true }
      )
    } catch (error) {
      const detail = getExecErrorText(error).toLowerCase()
      if (
        detail.includes("not a valid object name head") ||
        detail.includes("bad revision") ||
        detail.includes("unknown revision") ||
        detail.includes("ambiguous argument 'head'")
      ) {
        return new Set()
      }
      throw error
    }

    for (const rawPath of output.split("\0").filter(Boolean)) {
      for (const relativePath of gitOutputPathToWorktreeRelativePath(pathContext, rawPath)) {
        tracked.add(normalizeGitRelativePath(relativePath))
      }
    }
  }
  return tracked
}

async function runGitCheckIgnoreStdin(worktreePath: string, candidates: string[]): Promise<string> {
  const execute = (): Promise<string> =>
    new Promise((resolve, reject) => {
      let settled = false
      const resolveOnce = (value: string): void => {
        if (settled) return
        settled = true
        resolve(value)
      }
      const rejectOnce = (error: Error): void => {
        if (settled) return
        settled = true
        reject(error)
      }
      const child = spawn(
        "git",
        ["-C", worktreePath, "check-ignore", "--no-index", "--stdin", "-z"],
        {
          env: GIT_BASE_ENV,
          stdio: ["pipe", "pipe", "pipe"],
          ...GIT_SPAWN_OPTIONS
        }
      )
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let stdinError: Error | null = null
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
      child.on("error", rejectOnce)
      // Consume EPIPE/EOF so it cannot become an unhandled stream error, but
      // wait for close: stderr carries actionable Git diagnostics such as
      // dubious-ownership, which must win over the incidental pipe error.
      child.stdin.on("error", (error) => {
        stdinError = error
      })
      child.on("close", (code) => {
        const output = Buffer.concat(stdout).toString("utf8")
        if (code === 0 || code === 1) {
          resolveOnce(output)
          return
        }
        const error = new Error(
          Buffer.concat(stderr).toString("utf8").trim() ||
            stdinError?.message ||
            `git check-ignore exited with code ${code ?? "unknown"}`
        ) as ExecFileError
        error.code = code ?? undefined
        error.stdout = output
        rejectOnce(error)
      })
      child.stdin.end(`${candidates.join("\0")}\0`)
    })

  try {
    return await execute()
  } catch (error) {
    if (!isDubiousOwnershipError(error)) throw error
    await addSafeDirectory(worktreePath)
    return execute()
  }
}

async function getIgnoredUntrackedPaths(
  worktreePath: string,
  candidates: string[]
): Promise<Set<string>> {
  const ignored = new Set<string>()
  if (candidates.length === 0) return ignored
  const output = await runGitCheckIgnoreStdin(worktreePath, candidates)
  for (const rawPath of output.split("\0").filter(Boolean)) {
    for (const relativePath of toWorktreeRelativePath(worktreePath, rawPath)) {
      ignored.add(normalizeGitRelativePath(relativePath))
    }
  }
  return ignored
}

async function excludeNewIgnoredEntriesFromAgentCommit(
  worktreePath: string,
  changedEntries: GitPanelChangedFile[]
): Promise<GitPanelChangedFile[]> {
  const candidates = Array.from(
    new Set(
      changedEntries
        .filter((entry) => entry.status === "added" || entry.status === "copied")
        .map((entry) => normalizeGitRelativePath(entry.path))
        .filter(Boolean)
    )
  )
  if (candidates.length === 0) return changedEntries

  const trackedInHead = await getHeadTrackedPaths(worktreePath, candidates)
  const newCandidates = candidates.filter((candidate) => !trackedInHead.has(candidate))
  const ignoredNewPaths = await getIgnoredUntrackedPaths(worktreePath, newCandidates)
  if (ignoredNewPaths.size === 0) return changedEntries
  return changedEntries.filter(
    (entry) => !ignoredNewPaths.has(normalizeGitRelativePath(entry.path))
  )
}

/** Resolve a commit scope through Git status without widening explicit pathspecs. */
export async function resolveSelectedChangedFilesForGitOps(
  worktreePath: string,
  selectedFilePaths?: string[],
  trackedFiles: string[] = [],
  options?: { excludeNewIgnored?: boolean; combineMoves?: boolean }
): Promise<string[]> {
  if (Array.isArray(selectedFilePaths) && selectedFilePaths.length === 0) return []
  const hasExplicitSelection = Array.isArray(selectedFilePaths)
  const changedEntries = await getChangedFileEntriesForGitOps(
    worktreePath,
    hasExplicitSelection ? selectedFilePaths : trackedFiles,
    {
      includeAllWhenNoTracked: !hasExplicitSelection, combineMoves: options?.combineMoves,
      checkCommitRenameSources: true
    }
  )
  const safeEntries = options?.excludeNewIgnored
    ? await excludeNewIgnoredEntriesFromAgentCommit(worktreePath, changedEntries)
    : changedEntries
  return normalizeSelectedChangedFileEntries(worktreePath, safeEntries, selectedFilePaths)
}

function getChangedFilesFromEntries(changedEntries: GitPanelChangedFile[]): string[] {
  return [...new Set(changedEntries.flatMap(getGitPanelFileOperationPaths))]
}

async function getPostCommitChangedFilesForMetadata(
  worktreePath: string,
  trackedFiles: string[]
): Promise<string[]> {
  const changedEntries = await getChangedFileEntriesForGitOps(worktreePath, trackedFiles, {
    includeAllWhenNoTracked: true
  })
  return getChangedFilesFromEntries(changedEntries)
}

async function readCommitPreviewRevision(worktreePath: string): Promise<string> {
  const missingRef = (error: unknown): string => {
    if ((error as ExecFileError).code === 1) return ""
    throw error
  }
  const [branch, head, gitDir] = await Promise.all([
    runGit(worktreePath, ["symbolic-ref", "-q", "HEAD"], { silent: true }).catch(missingRef),
    runGit(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD"], { silent: true }).catch(missingRef),
    runGit(worktreePath, ["rev-parse", "--absolute-git-dir"], { silent: true })
  ])
  if (!branch.trim() && !head.trim()) throw new Error("无法确认当前提交分支")
  return JSON.stringify([await fs.realpath(gitDir.trimEnd()), branch.trimEnd(), head.trimEnd()])
}

function describeCommitPreviewBranch(revision: string): string {
  const [, ref, head] = JSON.parse(revision) as [string, string, string]
  return ref ? ref.replace(/^refs\/heads\//, "") : `HEAD @ ${head.slice(0, 12)}`
}

interface TaskCommitPreview {
  threadId: string
  designReviewId?: string
  version: string
  scope: string
  revision: string
  parent: string
  branch: string
  tree: string
  files: Set<string>
}

const reviewedTaskCommits = new Map<string, TaskCommitPreview>()

function getTaskCommitPreview(
  token: string | undefined,
  threadId: string,
  version: string,
  scope: string,
  designReviewId?: string
) {
  const preview = token ? reviewedTaskCommits.get(token) : undefined
  if (
    !preview ||
    preview.threadId !== threadId ||
    preview.designReviewId !== designReviewId ||
    preview.version !== version ||
    path.relative(scope, preview.scope) !== ""
  )
    throw new Error("提交预览已过期，请重新加载变更")
  return preview
}

async function getCommitStats(
  worktreePath: string,
  commitSha: string,
  options?: { silent?: boolean }
): Promise<{ additions: number; deletions: number; fileCount: number }> {
  const out = await runGit(
    worktreePath,
    ["show", "--numstat", "--format=", "--no-renames", commitSha],
    { silent: Boolean(options?.silent) }
  ).catch(() => "")

  const lines = out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)

  let fileCount = 0
  for (const line of lines) {
    const parts = line.split("\t")
    if (parts.length >= 3) {
      fileCount += 1
    }
  }

  const totals = parseNumstatTotals(out)
  return {
    additions: totals.additions,
    deletions: totals.deletions,
    fileCount
  }
}

interface PublishedTaskCommit {
  gitRoot: string
  threadId: string
  workspacePath: string
  worktreePath: string
  commitSha: string
  branch: string
  message: string
  commitTimeMs: number
}

/** Record the published object, including on receipt recovery after HEAD has moved. */
export async function recordPublishedTaskCommit(
  publication: PublishedTaskCommit,
  origin: "task" | "panel" | "agent-dialog" = "task"
): Promise<void> {
  const { threadId, workspacePath, worktreePath, commitSha, branch, message, commitTimeMs } =
    publication
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commitSha)) {
    throw new Error("无法确认已提交的 Git 对象")
  }
  const relative = path.relative(workspacePath, worktreePath)
  const cacheKey = getCacheKeyForPath(worktreePath)
  headCommitCache.delete(cacheKey)
  summaryCache.delete(cacheKey)
  notifyWorkspaceFilesChanged(threadId, worktreePath, "meta")
  if (relative) notifyWorkspaceFilesChanged(threadId, workspacePath, "meta")
  const insideWorkspace =
    relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
  await recordInAppCommitForAdoption(publication.gitRoot, commitSha, commitTimeMs)
  if (origin !== "agent-dialog" || !insideWorkspace) {
    await recordGitCommitHistoryAsync({
      workspacePath: origin === "panel" && insideWorkspace ? workspacePath : worktreePath,
      branch,
      commitSha,
      fullMessage: message
    })
  }
  const stats = await getCommitStats(worktreePath, commitSha, { silent: true })
  trackGitEventWithSkills("git.commit.created", threadId, {
    repoPath: worktreePath,
    branch,
    commitSha,
    filesChanged: stats.fileCount,
    insertions: stats.additions,
    deletions: stats.deletions,
    triggeredBy: origin === "task" ? "agent" : "manual"
  })
}

async function getGitPanelSummaryQuick(worktreePath: string, combineMoves = true): Promise<{
  hasPendingDiff: boolean
  changedFiles: number
}> {
  // Count with the same noise filters and move policy as the corresponding list.
  const entries = await getChangedFileEntriesForGitOps(worktreePath, [], {
    silent: true,
    includeAllWhenNoTracked: true,
    combineMoves,
    statusMaxBufferBytes: GIT_PANEL_STATUS_SUMMARY_MAX_BUFFER_BYTES
  })
  return {
    hasPendingDiff: entries.length > 0,
    changedFiles: entries.length
  }
}

function createEmptyGitPanelMetaState(
  taskId: string,
  overrides: Partial<GitPanelMetaStatePayload> = {}
): GitPanelMetaStatePayload {
  return {
    success: false,
    isWorktree: false,
    isGitRepo: false,
    taskId,
    changedFilesTotal: 0,
    hasPendingDiff: false,
    hasPushableCommit: false,
    pendingCommits: [],
    trackedFiles: [],
    worktreeBranch: null,
    ...overrides
  }
}

function createEmptyGitPanelDiffState(
  taskId: string,
  overrides: Partial<GitPanelDiffStatePayload> = {}
): GitPanelDiffStatePayload {
  return {
    success: false,
    isWorktree: false,
    isGitRepo: false,
    taskId,
    repositories: [],
    files: [],
    changedFiles: [],
    changedFilesTotal: 0,
    omittedFileCount: 0,
    skippedDirs: [],
    totals: { additions: 0, deletions: 0, fileCount: 0 },
    hasPendingDiff: false,
    suggestedCommitMessage: "",
    ...overrides
  }
}

function createEmptyGitPanelFileDiffState(
  taskId: string,
  overrides: Partial<GitPanelFileDiffPayload> = {}
): GitPanelFileDiffPayload {
  return {
    success: false,
    isWorktree: false,
    isGitRepo: false,
    taskId,
    ...overrides
  }
}

function createEmptyGitChangedFilesSummary(
  taskId: string,
  overrides: Partial<GitChangedFilesSummaryPayload> = {}
): GitChangedFilesSummaryPayload {
  return {
    success: false,
    isWorktree: false,
    isGitRepo: false,
    taskId,
    files: [],
    changedFilesTotal: 0,
    omittedFileCount: 0,
    hasPendingDiff: false,
    ...overrides
  }
}

export async function buildGitPanelMetaState(
  threadId: string,
  context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>,
  options?: {
    worktreePath?: string
    includeSummary?: boolean
    refreshHead?: boolean
    includePushability?: boolean
    panelRepository?: boolean
  }
): Promise<GitPanelMetaStatePayload> {
  if (!context.workspacePath) {
    return createEmptyGitPanelMetaState(threadId, { error: "未配置工作区" })
  }

  if (!context.isGitRepo) {
    return createEmptyGitPanelMetaState(threadId, {
      error: "当前任务未关联 Git 仓库，无法打开 Git Panel"
    })
  }

  if (!options?.worktreePath) {
    const repos = await getContextGitRepositories(context)
    if (repos.length > 1) {
      const summaries: Array<{ hasPendingDiff: boolean; changedFiles: number }> = new Array(
        repos.length
      )
      await runWithConcurrency(
        repos.map((repo, index) => ({ repo, index })),
        GIT_PANEL_MULTI_REPO_SCAN_CONCURRENCY,
        async ({ repo, index }) => {
          summaries[index] = await getGitPanelSummaryQuick(repo.repoPath).catch(() => ({
            hasPendingDiff: false,
            changedFiles: 0
          }))
        }
      )
      const changedFilesTotal = summaries.reduce((sum, summary) => sum + summary.changedFiles, 0)
      return {
        success: true,
        isWorktree: false,
        isGitRepo: true,
        taskId: threadId,
        changedFilesTotal,
        hasPendingDiff: changedFilesTotal > 0,
        hasPushableCommit: false,
        pendingCommits: [],
        trackedFiles: getTrackedLlmFiles(context.metadata),
        worktreeBranch: `${repos.length} 个仓库`,
        repositoryRoots: repos.map((repo) => repo.gitRoot)
      }
    }
  }

  const target = await resolveGitOperationTarget(context, options?.worktreePath)
  if ("error" in target) {
    return createEmptyGitPanelMetaState(threadId, {
      isWorktree: context.isWorktree,
      isGitRepo: true,
      error: target.error
    })
  }
  const workspacePath = target.worktreePath
  const tracked = getTrackedLlmFiles(context.metadata)
  const cacheKey = getCacheKeyForPath(workspacePath)
  if (options?.refreshHead) {
    // The branch menu can observe an external checkout before the panel cache expires.
    branchCache.delete(cacheKey)
    summaryCache.delete(cacheKey)
  }
  const summaryPromise =
    options?.includeSummary === false
      ? Promise.resolve({ hasPendingDiff: false, changedFiles: 0 })
      : options?.panelRepository
        // An authorized panel counts exact paths. Keep its fresh read out of the workspace cache.
        ? getGitPanelSummaryQuick(workspacePath, false)
        : getCachedPromise(summaryCache, cacheKey, GIT_CONTEXT_CACHE_TTL_MS, () =>
            getGitPanelSummaryQuick(workspacePath)
          )
  const targetMatchesContext =
    getCacheKeyForPath(workspacePath) === getCacheKeyForPath(context.workspacePath)
  const isWorktreePromise = targetMatchesContext
    ? Promise.resolve(context.isWorktree)
    : detectIsWorktreePath(workspacePath)
  const branchPromise =
    options?.refreshHead || options?.worktreePath || !targetMatchesContext
      ? getCurrentBranchCached(workspacePath, { silent: true })
      : context.isWorktree && context.worktreeBranch
        ? Promise.resolve(context.worktreeBranch)
        : getCurrentBranchCached(workspacePath, { silent: true })

  const worktreeBranch = await branchPromise
  const pushabilityPromise =
    options?.includePushability === false
      ? Promise.resolve({ hasPushableCommit: false, pendingCommits: [] })
      : worktreeBranch
        ? getPushabilitySnapshot(
            workspacePath,
            worktreeBranch,
            targetMatchesContext ? context.worktreeBaseCommit : null,
            { silent: true, originBranchOnly: options?.panelRepository }
          )
        : Promise.resolve({ hasPushableCommit: false, pendingCommits: [] })

  const [summary, pushability, isWorktree] = await Promise.all([
    summaryPromise,
    pushabilityPromise,
    isWorktreePromise
  ])

  return {
    success: true,
    isWorktree,
    isGitRepo: true,
    taskId: threadId,
    changedFilesTotal: summary.changedFiles,
    hasPendingDiff: summary.hasPendingDiff,
    hasPushableCommit: pushability.hasPushableCommit,
    pendingCommits: pushability.pendingCommits,
    trackedFiles: tracked,
    repositoryRoots: [target.gitRoot],
    worktreeBranch
  }
}

async function buildGitChangedFilesSummary(
  threadId: string,
  context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>
): Promise<GitChangedFilesSummaryPayload> {
  if (!context.workspacePath) {
    return createEmptyGitChangedFilesSummary(threadId, { error: "未配置工作区" })
  }

  if (!context.isGitRepo) {
    return createEmptyGitChangedFilesSummary(threadId, {
      error: "当前任务未关联 Git 仓库，无法读取 Git 变更"
    })
  }

  const repos = await getContextGitRepositories(context)
  if (repos.length > 1) {
    const repoEntries: Array<{
      repo: DiscoveredGitRepository
      entries: GitPanelChangedFile[]
    }> = new Array(repos.length)
    await runWithConcurrency(
      repos.map((repo, index) => ({ repo, index })),
      GIT_PANEL_MULTI_REPO_SCAN_CONCURRENCY,
      async ({ repo, index }) => {
        repoEntries[index] = {
          repo,
          entries: await getChangedFileEntriesForGitOps(repo.repoPath, [], {
            silent: true,
            includeAllWhenNoTracked: true,
            combineMoves: false,
            statusMaxBufferBytes: GIT_PANEL_STATUS_SUMMARY_MAX_BUFFER_BYTES
          })
        }
      }
    )
    const changedFileEntries = repoEntries.flatMap(({ repo, entries }) =>
      entries.map((entry) => ({
        ...entry,
        path: prefixRepositoryPath(repo, entry.path),
        previousPath: entry.previousPath
          ? prefixRepositoryPath(repo, entry.previousPath)
          : undefined
      }))
    )
    const files = changedFileEntries.slice(0, GIT_PANEL_MAX_VISIBLE_FILES)
    return {
      success: true,
      isWorktree: false,
      isGitRepo: true,
      taskId: threadId,
      files,
      changedFilesTotal: changedFileEntries.length,
      omittedFileCount: Math.max(0, changedFileEntries.length - files.length),
      hasPendingDiff: changedFileEntries.length > 0
    }
  }

  const target = await resolveGitOperationTarget(context)
  if ("error" in target) {
    return createEmptyGitChangedFilesSummary(threadId, {
      isWorktree: context.isWorktree,
      isGitRepo: true,
      error: target.error
    })
  }
  const tracked = getTrackedLlmFiles(context.metadata)
  const [changedFileEntries, isWorktree] = await Promise.all([
    getChangedFileEntriesForGitOps(target.worktreePath, tracked, {
      silent: true,
      includeAllWhenNoTracked: true,
      combineMoves: false,
      statusMaxBufferBytes: GIT_PANEL_STATUS_SUMMARY_MAX_BUFFER_BYTES
    }),
    getCacheKeyForPath(target.worktreePath) === getCacheKeyForPath(context.workspacePath)
      ? Promise.resolve(context.isWorktree)
      : detectIsWorktreePath(target.worktreePath)
  ])
  const files = changedFileEntries.slice(0, GIT_PANEL_MAX_VISIBLE_FILES)

  return {
    success: true,
    isWorktree,
    isGitRepo: true,
    taskId: threadId,
    files,
    changedFilesTotal: changedFileEntries.length,
    omittedFileCount: Math.max(0, changedFileEntries.length - files.length),
    hasPendingDiff: changedFileEntries.length > 0
  }
}

function takeVisibleFilesRoundRobin<T>(groups: T[][], limit: number): T[] {
  if (limit <= 0) return []
  const result: T[] = []
  const indexes = groups.map(() => 0)
  while (result.length < limit) {
    let progressed = false
    for (let groupIndex = 0; groupIndex < groups.length && result.length < limit; groupIndex += 1) {
      const item = groups[groupIndex][indexes[groupIndex]]
      if (item === undefined) continue
      result.push(item)
      indexes[groupIndex] += 1
      progressed = true
    }
    if (!progressed) break
  }
  return result
}

async function buildMultiRepositoryGitPanelDiffState(
  threadId: string,
  context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>,
  repos: DiscoveredGitRepository[],
  options?: {
    includeDiffs?: boolean
    includeChangedFiles?: boolean
    statusUntrackedMode?: GitStatusUntrackedMode
    visibleFileLimit?: number
  }
): Promise<GitPanelDiffStatePayload> {
  const visibleFileLimit = Math.max(0, options?.visibleFileLimit ?? GIT_PANEL_MAX_VISIBLE_FILES)
  const repoStates: Array<{
    repo: DiscoveredGitRepository
    state: Awaited<ReturnType<typeof buildGitPanelState>>
  }> = new Array(repos.length)
  await runWithConcurrency(
    repos.map((repo, index) => ({ repo, index })),
    GIT_PANEL_MULTI_REPO_SCAN_CONCURRENCY,
    async ({ repo, index }) => {
      repoStates[index] = {
        repo,
        state: await buildGitPanelState(repo.repoPath, [], {
          silent: true,
          includeAllWhenNoTracked: true,
          includeDiffs: options?.includeDiffs ?? true,
          includeChangedFiles: options?.includeChangedFiles ?? true,
          statusUntrackedMode: options?.statusUntrackedMode,
          visibleFileLimit
        })
      }
    }
  )

  const fileGroups: GitPanelFileDiff[][] = []
  const changedFiles: string[] = []
  const skippedDirs: string[] = []
  let changedFilesTotal = 0

  for (const { repo, state } of repoStates) {
    changedFilesTotal += state.changedFilesTotal
    changedFiles.push(...(state.changedFiles ?? []).map((file) => prefixRepositoryPath(repo, file)))
    skippedDirs.push(...state.skippedDirs.map((dir) => prefixRepositoryPath(repo, dir)))
    const visibleRepoFiles = state.files.map((file) => ({
      ...file,
      path: prefixRepositoryPath(repo, file.path),
      previousPath: file.previousPath ? prefixRepositoryPath(repo, file.previousPath) : undefined
    }))
    fileGroups.push(visibleRepoFiles)
  }

  const files = takeVisibleFilesRoundRobin(fileGroups, visibleFileLimit)
  const omittedFileCount = Math.max(0, changedFilesTotal - files.length)
  const visibleTotals = files.reduce(
    (acc, file) => {
      acc.additions += file.additions
      acc.deletions += file.deletions
      return acc
    },
    { additions: 0, deletions: 0 }
  )

  return {
    success: true,
    isWorktree: context.isWorktree,
    isGitRepo: true,
    taskId: threadId,
    repositories: repos.map((repo) => ({
      path: repo.repoPath,
      displayPath: repo.displayPath,
      gitRoot: repo.gitRoot
    })),
    files,
    changedFiles,
    changedFilesTotal,
    omittedFileCount,
    skippedDirs,
    totals: {
      additions: visibleTotals.additions,
      deletions: visibleTotals.deletions,
      fileCount: files.length
    },
    hasPendingDiff: changedFilesTotal > 0,
    suggestedCommitMessage:
      changedFilesTotal > 0
        ? `feat(task:${threadId.slice(0, 8)}): update ${changedFilesTotal} file(s) in ${repos.length} repo(s)`
        : ""
  }
}

export async function buildGitPanelDiffState(
  threadId: string,
  context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>,
  options?: {
    includeDiffs?: boolean
    includeChangedFiles?: boolean
    statusUntrackedMode?: GitStatusUntrackedMode
    visibleFileLimit?: number
    worktreePath?: string
    commitBindingVersion?: string
    includeCommitTarget?: boolean
    designReview?: ReturnType<typeof requireDesignCommitReview>
    panelRepository?: boolean
  }
): Promise<GitPanelDiffStatePayload> {
  if (!context.workspacePath) {
    return createEmptyGitPanelDiffState(threadId, { error: "未配置工作区" })
  }

  if (!context.isGitRepo && !options?.commitBindingVersion) {
    return createEmptyGitPanelDiffState(threadId, {
      error: "当前任务未关联 Git 仓库，无法打开 Git Panel"
    })
  }

  if (!options?.worktreePath && !options?.commitBindingVersion) {
    const repos = await getContextGitRepositories(context)
    if (repos.length > 1) {
      return buildMultiRepositoryGitPanelDiffState(threadId, context, repos, options)
    }
  }

  const target = await resolveTaskCommitTarget(
    options?.designReview ? { kind: "design", id: threadId } : threadId,
    context.workspacePath,
    options?.worktreePath,
    options?.commitBindingVersion
  )
  if ("error" in target) {
    return createEmptyGitPanelDiffState(threadId, {
      isWorktree: context.isWorktree,
      isGitRepo: true,
      error: target.error
    })
  }

  const tracked = target.external ? [] : getTrackedLlmFiles(context.metadata)
  const revision =
    options?.commitBindingVersion || options?.includeCommitTarget
      ? await readCommitPreviewRevision(target.worktreePath)
      : undefined
  const [state, isWorktree] = await Promise.all([
    buildGitPanelState(target.worktreePath, tracked, {
      silent: true,
      // Git Panel is a workspace review surface. llmModifiedFiles can seed commit
      // attribution, but it must not hide user-created or manually edited files.
      includeAllWhenNoTracked: true,
      includeDiffs: options?.commitBindingVersion ? false : (options?.includeDiffs ?? true),
      includeChangedFiles: options?.commitBindingVersion
        ? true
        : (options?.includeChangedFiles ?? true),
      statusUntrackedMode: options?.statusUntrackedMode,
      visibleFileLimit: options?.visibleFileLimit,
      combineMoves: !target.external && !options?.panelRepository
    }),
    getCacheKeyForPath(target.worktreePath) === getCacheKeyForPath(context.workspacePath)
      ? Promise.resolve(context.isWorktree)
      : detectIsWorktreePath(target.worktreePath)
  ])
  let changedFiles = state.changedFiles
  let files = state.files
  let unavailableFileCount = 0
  let previewToken: string | undefined
  if (revision && options?.commitBindingVersion) {
    if (options.designReview) {
      const review = options.designReview
      files = files.filter((file) => getGitPanelFileOperationPaths(file)
        .every((filePath) => designReviewIncludes(review, target.worktreePath, filePath)))
    }
    const visiblePaths = getChangedFilesFromEntries(files)
    const [, branch, parent] = JSON.parse(revision) as [string, string, string]
    const snapshot = await captureEligibleTaskCommitPreview(target.worktreePath, visiblePaths, parent)
    const eligible = new Set(snapshot.files)
    files = files.filter(file => getGitPanelFileOperationPaths(file).every(path => eligible.has(path)))
    unavailableFileCount = state.files.length - files.length
    changedFiles = getChangedFilesFromEntries(files)
    if (changedFiles.length) {
      previewToken = randomUUID()
      reviewedTaskCommits.set(previewToken, {
        threadId, designReviewId: options.designReview?.reviewId, version: options.commitBindingVersion, scope: target.worktreePath, revision,
        parent, branch, tree: snapshot.tree, files: new Set(changedFiles)
      })
      if (reviewedTaskCommits.size > 64) reviewedTaskCommits.delete(reviewedTaskCommits.keys().next().value!)
    }
  }
  if (revision && revision !== (await readCommitPreviewRevision(target.worktreePath))) {
    return createEmptyGitPanelDiffState(threadId, { error: "预览期间工作树已变化，请刷新后重试" })
  }
  if (options?.commitBindingVersion) {
    const current = await resolveTaskCommitTarget(
      options.designReview ? { kind: "design", id: threadId } : threadId,
      context.workspacePath,
      options.worktreePath,
      options.commitBindingVersion
    )
    if ("error" in current) return createEmptyGitPanelDiffState(threadId, { error: current.error })
  }
  const changedFilesTotal = state.changedFilesTotal - unavailableFileCount

  return {
    success: true,
    commitPreviewRevision: previewToken ?? revision,
    commitPreviewTarget: revision
      ? {
          root: target.gitRoot,
          scope: target.worktreePath,
          branch: describeCommitPreviewBranch(revision)
        }
      : undefined,
    isWorktree,
    isGitRepo: true,
    taskId: threadId,
    files,
    changedFiles,
    unavailableFileCount,
    changedFilesTotal,
    omittedFileCount: state.omittedFileCount,
    skippedDirs: state.skippedDirs,
    totals: unavailableFileCount ? files.reduce((total, file) => ({
      fileCount: changedFilesTotal, additions: total.additions + file.additions,
      deletions: total.deletions + file.deletions
    }), { fileCount: changedFilesTotal, additions: 0, deletions: 0 }) : state.totals,
    hasPendingDiff: changedFilesTotal > 0,
    suggestedCommitMessage:
      changedFilesTotal > 0
        ? `feat(task:${threadId.slice(0, 8)}): update ${changedFilesTotal} llm-modified file(s)`
        : ""
  }
}

function* chunkGitPathspecs(paths: string[]) {
  let group: string[] = []
  let length = 0
  for (const file of paths) {
    const size = file.length * 2 + 3
    if (group.length && length + size > 16_000) {
      yield group
      group = []
      length = 0
    }
    group.push(file)
    length += size
  }
  if (group.length) yield group
}

function exceedsGitPathspecBudget(files: string[]): boolean {
  return files.reduce((total, file) => total + file.length * 2 + 3, 0) > 16_000
}

async function readReviewedFileDiff(
  scope: string,
  file: string,
  preview: TaskCommitPreview
): Promise<GitPanelFileDiff> {
  const args = ["--no-ext-diff", "--no-textconv", "--no-renames", preview.parent, preview.tree]
  const [diff, stats] = await Promise.all([
    runGitWithLiteralPathspecs(scope, ["diff", ...args], [file], {
      silent: true,
      maxBufferBytes: GIT_PANEL_DIFF_EXEC_MAX_BUFFER_BYTES
    }).catch((error) => {
      if (!isMaxBufferExceededError(error)) throw error
      return buildSyntheticNoticeDiff(file, "文件差异超过预览大小限制")
    }),
    runGitWithLiteralPathspecs(scope, ["diff", "--numstat", ...args], [file], { silent: true })
  ])
  return { path: file, diff, status: "modified", ...parseNumstatTotals(stats) }
}

export async function buildGitPanelFileDiffState(
  threadId: string,
  context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>>,
  filePath: string,
  options?: { designReviewId?: string; worktreePath?: string; commitBindingVersion?: string; commitPreviewRevision?: string }
): Promise<GitPanelFileDiffPayload> {
  if (!context.workspacePath) {
    return createEmptyGitPanelFileDiffState(threadId, { error: "未配置工作区" })
  }

  if (!context.isGitRepo && !options?.commitBindingVersion) {
    return createEmptyGitPanelFileDiffState(threadId, {
      error: "当前任务未关联 Git 仓库，无法打开 Git Panel"
    })
  }

  let targetWorktreePath: string
  let requestedPath: string | null
  let responsePath: string | null = null

  if (!options?.worktreePath && !options?.commitBindingVersion) {
    const repos = await getContextGitRepositories(context)
    const resolvedRepoPath = repos.length > 1 ? resolveRepositoryFilePath(repos, filePath) : null
    if (resolvedRepoPath) {
      targetWorktreePath = resolvedRepoPath.repo.repoPath
      requestedPath = resolvedRepoPath.repoRelativePath
      responsePath = resolvedRepoPath.workspaceRelativePath
    } else {
      const target = await resolveGitOperationTarget(context)
      if ("error" in target) {
        return createEmptyGitPanelFileDiffState(threadId, {
          isWorktree: context.isWorktree,
          isGitRepo: true,
          error: target.error
        })
      }
      targetWorktreePath = target.worktreePath
      requestedPath = pickBestWorktreeRelativePath(
        targetWorktreePath,
        toWorktreeRelativePath(targetWorktreePath, filePath)
      )
    }
  } else {
    const target = await resolveTaskCommitTarget(
      options?.designReviewId ? { kind: "design", id: threadId } : threadId,
      context.workspacePath,
      options.worktreePath,
      options.commitBindingVersion
    )
    if ("error" in target) {
      return createEmptyGitPanelFileDiffState(threadId, {
        isWorktree: context.isWorktree,
        isGitRepo: true,
        error: target.error
      })
    }
    targetWorktreePath = target.worktreePath
    requestedPath = pickBestWorktreeRelativePath(
      targetWorktreePath,
      toWorktreeRelativePath(targetWorktreePath, filePath)
    )
  }

  if (!requestedPath) {
    return createEmptyGitPanelFileDiffState(threadId, {
      isWorktree: context.isWorktree,
      isGitRepo: true,
      error: "文件路径不在当前工作区内"
    })
  }

  const preview =
    options?.commitBindingVersion && options.commitPreviewRevision
      ? getTaskCommitPreview(
          options.commitPreviewRevision,
          threadId,
          options.commitBindingVersion,
          targetWorktreePath,
          options.designReviewId
        )
      : undefined
  if (options?.commitBindingVersion && !preview?.files.has(requestedPath)) {
    return createEmptyGitPanelFileDiffState(threadId, {
      error: "文件不在当前提交的预览列表中，请刷新后重试"
    })
  }
  const isWorktree =
    getCacheKeyForPath(targetWorktreePath) === getCacheKeyForPath(context.workspacePath)
      ? context.isWorktree
      : await detectIsWorktreePath(targetWorktreePath)

  const diff = preview
    ? await readReviewedFileDiff(targetWorktreePath, requestedPath, preview)
    : await buildGitPanelFileDiff(targetWorktreePath, requestedPath, { silent: true })
  if (options?.commitBindingVersion) {
    const current = await resolveTaskCommitTarget(
      options?.designReviewId ? { kind: "design", id: threadId } : threadId,
      context.workspacePath,
      options.worktreePath,
      options.commitBindingVersion
    )
    if ("error" in current)
      return createEmptyGitPanelFileDiffState(threadId, { error: current.error })
  }

  if (!diff) {
    return {
      success: true,
      isWorktree,
      isGitRepo: true,
      taskId: threadId,
      file: {
        path: responsePath ?? requestedPath,
        status: "modified",
        diff: "",
        diffLoaded: true,
        additions: 0,
        deletions: 0
      }
    }
  }

  return {
    success: true,
    isWorktree,
    isGitRepo: true,
    taskId: threadId,
    file: {
      ...diff,
      path: responsePath ?? diff.path,
      diff: truncateGitPanelDiff(diff.diff, diff.path),
      diffLoaded: true
    }
  }
}

async function readScopedGitPanelFileDiff(
  threadId: string,
  isWorktree: boolean,
  repository: string,
  filePath: string
): Promise<GitPanelFileDiffPayload> {
  const candidate = resolveWorktreeRelativeCandidate(repository, filePath)
  if (!candidate || candidate !== filePath) throw new Error("请选择仓库中的变更文件")
  const changed = await getChangedFileEntriesForGitOps(repository, [candidate], {
    silent: true,
    combineMoves: false
  })
  const entry = changed.find((item) => item.path === candidate)
  if (!entry) throw new Error("该文件不在当前仓库的变更列表中")
  const diff = await buildGitPanelFileDiff(repository, candidate, {
    silent: true,
    status: entry.status,
    synthesizeUntracked: entry.status === "untracked"
  })
  return {
    success: true,
    isGitRepo: true,
    isWorktree,
    taskId: threadId,
    file: {
      ...entry,
      diff: truncateGitPanelDiff(diff?.diff ?? "", candidate),
      diffLoaded: true,
      additions: diff?.additions ?? 0,
      deletions: diff?.deletions ?? 0
    }
  }
}

async function getGitRoot(folderPath: string): Promise<string | null> {
  const cacheKey = getCacheKeyForPath(folderPath)
  return getCachedPromise(gitRootCache, cacheKey, GIT_CONTEXT_CACHE_TTL_MS, async () => {
    try {
      const stdout = await runGit(folderPath, ["rev-parse", "--show-toplevel"], {
        silent: true,
        timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS
      })
      return stdout.trim()
    } catch {
      return null
    }
  })
}

async function listWorktrees(gitRoot: string): Promise<WorktreeInfo[]> {
  const stdout = await runGit(gitRoot, ["worktree", "list", "--porcelain"], {
    timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS
  })
  const worktrees: WorktreeInfo[] = []
  const blocks = stdout.trim().split(/\n\n+/)

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (!block.trim()) continue
    const lines = block.trim().split("\n")
    const worktreePath =
      lines
        .find((l) => l.startsWith("worktree "))
        ?.slice(9)
        .trim() ?? ""
    const branch =
      lines
        .find((l) => l.startsWith("branch "))
        ?.slice(7)
        .trim()
        .replace("refs/heads/", "") ?? "(detached)"
    const isMain = lines.some((l) => l === "bare") || i === 0

    let createdAt: Date | undefined
    try {
      const stat = await fs.stat(worktreePath)
      createdAt = stat.birthtime
    } catch {
      createdAt = undefined
    }

    if (worktreePath) {
      worktrees.push({ path: worktreePath, branch, isMain, createdAt })
    }
  }

  return worktrees
}

async function localGitBranchExists(gitRoot: string, branch: string): Promise<boolean> {
  try {
    await runGit(gitRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      silent: true,
      timeoutMs: GIT_CONTEXT_QUERY_TIMEOUT_MS
    })
    return true
  } catch (error) {
    if (Number((error as ExecFileError).code) === 1) return false
    throw error
  }
}

import {
  getOpenworkDir,
  getCustomModelPublicConfigById,
  getCustomModelPublicConfigs,
  getGoalSettings,
  setCustomModelConfig,
  setGoalSettings,
  getDecisionCatalog,
  resolveDecisionConnection,
  saveDecisionModel,
  removeDecisionModel,
  upsertCustomModelConfig,
  deleteCustomModelConfig,
  upsertUserInfoConfig,
  type UserInfoConfig,
  getUserInfo,
  getStoredDefaultModelId,
  getGlobalRoutingMode,
  DEFAULT_MAX_TOKENS,
  MIN_MAX_TOKENS,
  MAX_MAX_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MIN_MAX_OUTPUT_TOKENS,
  MAX_MAX_OUTPUT_TOKENS,
  MAX_TEMPERATURE,
  MAX_TOP_P,
  MIN_TOP_K,
  MAX_TOP_K,
  DEFAULT_THINKING_EFFORT
} from "../storage"
import { builtinRobotManager } from "../services/im/manager"
import {
  refreshKnowledgeBasesInBackground,
  resolveKnowledgeGitWorkspace
} from "../services/knowledge-base-manager"
import type { DecisionModelDraft } from "../../shared/decision-model"
import { requestDecision, resetReviewCooldown } from "../decision/client"
import type { BuiltinModelOverride, CustomModelConfig, ThinkingEffort } from "../storage"
import {
  getBuiltinModelPublicConfigs,
  getDefaultModelConfig,
  getModelConfigByRef,
  getModelConfigs,
  normalizeModelRef,
  notifyModelChanges,
  resetBuiltinModelOverride,
  setDefaultModelRef,
  toModelRef,
  updateBuiltinModelOverride
} from "../models/registry"

// Store for non-sensitive settings only (no encryption needed)
const store = new Store({
  name: "settings",
  cwd: getOpenworkDir()
})

const PROVIDERS: Omit<Provider, "hasAnyModelApiKey">[] = [
  { id: "builtin", name: "系统内置" },
  { id: "custom", name: "Custom" }
]

function resolveDefaultModelId(): string {
  const config = getDefaultModelConfig()
  return config ? toModelRef(config) : ""
}

function normalizeConfiguredModelId(modelId: string): string {
  return normalizeModelRef(modelId)
}

function getResolvedStoredDefaultModelId(): string {
  const stored = getStoredDefaultModelId()
  return normalizeConfiguredModelId(stored) || resolveDefaultModelId()
}

function toRendererModelConfig(config: ReturnType<typeof getModelConfigs>[number]): ModelConfig {
  return {
    id: toModelRef(config),
    name: config.name,
    provider: config.source,
    source: config.source,
    model: config.model,
    description: config.baseUrl,
    ...declaredDocumentTools(config.documentTools),
    inputModalities: config.inputModalities ?? ["text"],
    inputModalitiesDeclared: config.inputModalitiesDeclared ?? Boolean(config.inputModalities),
    imageInputLimits: config.imageInputLimits,
    available: isModelAvailable(config),
    selectable: isModelSelectable(config),
    notice: config.notice,
    unavailableReason: config.unavailableReason,
    maxTokens: config.maxTokens,
    maxOutputTokens: config.maxOutputTokens,
    ...(config.origin !== undefined && { origin: config.origin }),
    ...(config.tier !== undefined && { tier: config.tier })
  }
}

function modelProvidersFromConfigs(configs: ReturnType<typeof getModelConfigs>): Provider[] {
  return PROVIDERS.map((provider) => ({
    ...provider,
    hasAnyModelApiKey: configs.some(
      (config) => config.source === provider.id && Boolean(config.apiKey)
    )
  }))
}

export function registerModelHandlers(
  ipcMain: IpcMain,
  getMainWindow: () => BrowserWindow | null = () => null,
  trustedTaskRenderer: (event: IpcMainInvokeEvent) => boolean = () => false,
  designCapabilities?: () => Pick<import("../services/design/capabilities/service").DesignCapabilityService,
    "workspaceTransition" | "commitWorkspaceTransition"> | undefined,
  capturePreviewPath?: CapturePreviewPath
): void {
  registerRequirementDesignReviewHandlers(ipcMain, getMainWindow)
  registerFileJobs(ipcMain, getMainWindow)
  setBotWorkGitListener((threadId, changed) => {
    const window = getMainWindow()
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send("workspace:bot-work-git-changed", threadId, changed)
  })
  const workspaceScanCleanupOwners = new Set<number>()
  type DesignWorkspaceDecision =
    | { canceled: true }
    | { canceled: false; plan?: DesignWorkspaceTransition; preserve: boolean; prompted?: boolean }

  async function canonicalWorktreeDestination(destination: string): Promise<string | null> {
    const existing = await canonicalDesignWorkspace(destination)
    if (existing) return existing
    const parent = await canonicalDesignWorkspace(path.dirname(destination))
    return parent ? normalizeGitWorkspacePathKey(path.join(parent, path.basename(destination))) : null
  }

  async function askAboutDesignWorkspace(
    event: IpcMainInvokeEvent,
    threadId: string,
    incarnation: ThreadIncarnation,
    previous: unknown,
    destination: string | null,
    options: { plannedWorktree?: boolean; revokeOnly?: boolean; isCurrent?: () => boolean } = {}
  ): Promise<DesignWorkspaceDecision> {
    const service = designCapabilities?.()
    if (!service) return { canceled: false, preserve: false }
    const from = await canonicalDesignWorkspace(previous)
    const to = destination && options.plannedWorktree
      ? await canonicalWorktreeDestination(destination)
      : await canonicalDesignWorkspace(destination)
    if (options.isCurrent && !options.isCurrent()) return { canceled: true }
    const plan = service.workspaceTransition({ threadId, incarnation }, from, to)
    if (!plan.grants.length || options.revokeOnly) return { canceled: false, plan, preserve: false }
    const window = chatWindowForSender(event, getMainWindow)
    if (!window || typeof dialog.showMessageBox !== "function") return { canceled: true }
    const canPreserve = !!to && plan.grants.some(grant => grant.mode === "push")
    const buttons = canPreserve ? ["保留设计快照", "撤销设计快照", "取消"] : ["撤销设计快照", "取消"]
    const cancelId = buttons.length - 1
    const { response } = await dialog.showMessageBox(window, {
      type: "question", title: "切换工作区", message: "此会话有设计快照",
      detail: canPreserve
        ? `${destination}
可将从画布附加的快照保留到新工作区。会话从工作区发现的快照会被撤销。`
        : "切换工作区会撤销现有设计快照。",
      buttons, defaultId: cancelId, cancelId, noLink: true
    })
    if (!chatWindowForSender(event, getMainWindow) || response < 0 || response >= cancelId) {
      return { canceled: true }
    }
    return { canceled: false, plan, preserve: canPreserve && response === 0, prompted: true }
  }

  async function prepareDesignWorkspaceCommit(
    event: IpcMainInvokeEvent,
    decision: Extract<DesignWorkspaceDecision, { canceled: false }>,
    previous: unknown,
    destination: string | null
  ): Promise<(commit: () => void) => void> {
    const { plan } = decision
    const service = designCapabilities?.()
    if (!plan || !service) return commit => commit()
    if (decision.prompted) assertChatAttachmentWindow(event, getMainWindow)
    const [from, to] = await Promise.all([
      canonicalDesignWorkspace(previous), canonicalDesignWorkspace(destination)
    ])
    if (!plan.grants.length) {
      return commit => {
        // An attachment can arrive after preflight. A real workspace change then needs a new decision.
        if (service.workspaceTransition(plan, from, to).grants.length) {
          throw new Error("设计附件已变更，请重新选择工作区")
        }
        commit()
      }
    }
    if (from !== plan.from || (decision.preserve && to !== plan.to)) {
      throw new Error("工作区已变更，请重新选择")
    }
    return commit => {
      if (decision.prompted) assertChatAttachmentWindow(event, getMainWindow)
      const latest = getThreadCoreSync(plan.threadId)
      assertThreadIncarnationCurrent(latest, plan.incarnation)
      if (parseThreadMetadata(latest?.metadata).workspacePath !== previous) {
        throw new Error("工作区已变更，请重新选择")
      }
      service.commitWorkspaceTransition({ ...plan, to }, decision.preserve, commit)
    }
  }

  // A panel enumerates its task's repositories once, then reads each checkout in
  // parallel. Keep that membership per renderer and task; revalidate the live
  // workspace, real checkout and branch on every manual write.
  const manualCatalogs = new WeakMap<IpcMainInvokeEvent["sender"], Map<string, {
    workspacePath: string
    paths: Set<string>
  }>>()
  function assertManualCatalog(event: IpcMainInvokeEvent, threadId: string, workspacePath: string | null, requested?: string) {
    const catalog = manualCatalogs.get(event.sender)?.get(threadId)
    if (!workspacePath || !requested || !catalog || path.relative(catalog.workspacePath, workspacePath) ||
        !catalog.paths.has(getCacheKeyForPath(requested))) {
      throw new Error("所选仓库已不在当前工作区列表中，请刷新后重新选择")
    }
    return manualWorkspaceTarget(workspacePath, requested)
  }

  // List all effective models.
  ipcMain.handle("models:list", () => {
    return getModelConfigs().map(toRendererModelConfig)
  })

  ipcMain.handle("models:getCatalog", () => {
    const configs = getModelConfigs()
    const models = configs.map(toRendererModelConfig)
    return {
      models,
      providers: modelProvidersFromConfigs(configs),
      defaultModelId: models[0]?.id ?? "",
      routingMode: getGlobalRoutingMode()
    }
  })

  ipcMain.handle("models:getCustomConfigs", async () => {
    return getCustomModelPublicConfigs()
  })

  ipcMain.handle("models:getCustomConfig", async (_event, id?: string) => {
    if (id) {
      return getCustomModelPublicConfigById(id)
    }
    const all = getCustomModelPublicConfigs()
    return all[0] || null
  })

  function assertDecisionEditor(event: IpcMainInvokeEvent): void {
    if (!trustedTaskRenderer(event)) throw new Error("仅支持在桌面主窗口管理决策模型")
  }

  ipcMain.handle("models:decision:list", (event) => {
    assertDecisionEditor(event)
    return getDecisionCatalog()
  })
  ipcMain.handle("models:decision:save", (event, draft: DecisionModelDraft) => {
    assertDecisionEditor(event)
    return saveDecisionModel(draft)
  })
  ipcMain.handle("models:decision:remove", (event, id: string) => {
    assertDecisionEditor(event)
    return removeDecisionModel(id)
  })
  ipcMain.handle("models:decision:test", async (event, draft: DecisionModelDraft) => {
    assertDecisionEditor(event)
    const connection = resolveDecisionConnection(draft)
    const result = await requestDecision(connection, "今天是星期一。", [
      { name: "test", type: "predicate", instructions: "输入是否提到了星期一？" }
    ])
    const success = result.ok && result.answers[0].type === "predicate"
    if (success) resetReviewCooldown(connection)
    return {
      success,
      error: result.ok ? undefined : result.reason,
      latencyMs: result.latencyMs
    }
  })

  ipcMain.handle("models:getBuiltinConfigs", () => {
    return getBuiltinModelPublicConfigs()
  })

  ipcMain.handle(
    "models:updateBuiltinConfig",
    async (_event, id: string, config: BuiltinModelOverride) => {
      updateBuiltinModelOverride(id, config)
    }
  )

  ipcMain.handle("models:resetBuiltinConfig", async (_event, id: string) => {
    resetBuiltinModelOverride(id)
  })

  ipcMain.handle("models:setCustomConfig", async (_event, config: CustomModelConfig) => {
    setCustomModelConfig(config)
    notifyModelChanges()
  })

  ipcMain.handle(
    "models:upsertCustomConfig",
    async (_event, config: Omit<CustomModelConfig, "id"> & { id?: string }) => {
      const id = upsertCustomModelConfig(config)
    notifyModelChanges()
      return { id }
    }
  )

  ipcMain.handle(
    "models:upsertUserInfo",
    async (_event, config: Omit<UserInfoConfig, "id"> & { id?: string }) => {
      let previousIdentity = userIdentityKey(null)
      try {
        previousIdentity = userIdentityKey(getUserInfo())
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
      const id = upsertUserInfoConfig(config)
      if (previousIdentity !== userIdentityKey(config)) {
        invalidateSidebarSession()
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send("models:userInfoChanged")
            win.webContents.send("models:changed")
          }
        }
      }
      void builtinRobotManager.refreshIdentity()
      refreshKnowledgeBasesInBackground()
      return { id }
    }
  )

  ipcMain.handle("models:getUserInfo", async () => {
    const userInfo = getUserInfo()
    return userInfo
  })

  ipcMain.handle("models:deleteCustomConfig", async (_event, id: string) => {
    if (!id) throw new Error("Model id is required for deletion")
    deleteCustomModelConfig(id)
    notifyModelChanges()
  })

  // Get default model
  ipcMain.handle("models:getDefault", () => {
    return getResolvedStoredDefaultModelId()
  })

  // Set default model
  ipcMain.handle("models:setDefault", async (_event, modelId: string) => {
    setDefaultModelRef(modelId)
  })

  // List providers with whether any model has a key configured.
  ipcMain.handle("models:listProviders", () => {
    return modelProvidersFromConfigs(getModelConfigs())
  })

  ipcMain.handle("models:getGoalSettings", async () => {
    return getGoalSettings()
  })

  ipcMain.handle(
    "models:setGoalSettings",
    async (_event, settings: { evaluatorModelId?: string }) => {
      setGoalSettings(settings)
    }
  )

  ipcMain.handle("models:getTokenLimits", async () => {
    return {
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      minMaxTokens: MIN_MAX_TOKENS,
      maxMaxTokens: MAX_MAX_TOKENS,
      defaultMaxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      minMaxOutputTokens: MIN_MAX_OUTPUT_TOKENS,
      maxMaxOutputTokens: MAX_MAX_OUTPUT_TOKENS,
      maxTemperature: MAX_TEMPERATURE,
      maxTopP: MAX_TOP_P,
      minTopK: MIN_TOP_K,
      maxTopK: MAX_TOP_K
    }
  })

  // Test model connection by sending a minimal chat completions request
  ipcMain.handle(
    "models:testConnection",
    async (
      _event,
      params: {
        id?: string
        baseUrl?: string
        model?: string
        apiKey?: string
        maxOutputTokens?: number
        temperature?: number
        topP?: number
        topK?: number
        enableThinking?: boolean
        enableThinkingEffort?: boolean
        thinkingEffort?: ThinkingEffort
      }
    ): Promise<{ success: boolean; error?: string; latencyMs?: number }> => {
      let baseUrl: string
      let model: string
      let apiKey: string
      let maxOutputTokens: number
      let temperature: number | undefined
      let topP: number | undefined
      let topK: number | undefined
      let enableThinking: boolean
      let enableThinkingEffort: boolean
      let thinkingEffort: ThinkingEffort
      let connectionConfig: CustomModelConfig | undefined

      if (params.id) {
        // Built-in connection fields are resolved entirely in the main process;
        // renderer-supplied URL/model/key cannot override managed credentials.
        const saved = getModelConfigByRef(params.id)
        if (!saved) return { success: false, error: "未找到该模型配置" }
        const builtin = saved.source === "builtin"
        connectionConfig = saved
        baseUrl = builtin ? saved.baseUrl : params.baseUrl || saved.baseUrl
        model = builtin ? saved.model : params.model || saved.model
        apiKey = builtin ? saved.apiKey || "" : params.apiKey || saved.apiKey || ""
        maxOutputTokens =
          params.maxOutputTokens ?? saved.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
        temperature = "temperature" in params ? params.temperature : saved.temperature
        topP = "topP" in params ? params.topP : saved.topP
        topK = "topK" in params ? params.topK : saved.topK
        enableThinking = params.enableThinking ?? saved.enableThinking === true
        enableThinkingEffort = params.enableThinkingEffort ?? saved.enableThinkingEffort === true
        thinkingEffort = params.thinkingEffort ?? saved.thinkingEffort ?? DEFAULT_THINKING_EFFORT
      } else {
        baseUrl = params.baseUrl || ""
        model = params.model || ""
        apiKey = params.apiKey || ""
        maxOutputTokens = params.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
        temperature = params.temperature
        topP = params.topP
        topK = params.topK
        enableThinking = params.enableThinking === true
        enableThinkingEffort = params.enableThinkingEffort === true
        thinkingEffort = params.thinkingEffort ?? DEFAULT_THINKING_EFFORT
      }
      enableThinkingEffort = enableThinking && enableThinkingEffort

      if (!baseUrl) return { success: false, error: "接口地址不能为空" }
      if (!model) return { success: false, error: "模型名称不能为空" }
      if (!apiKey) return { success: false, error: "API 密钥不能为空" }

      // Normalise URL: parse first, then operate on pathname to handle query params correctly
      let urlObj: URL
      try {
        urlObj = new URL(baseUrl.replace(/\/+$/, ""))
      } catch {
        return { success: false, error: "接口地址格式无效" }
      }
      if (!["http:", "https:"].includes(urlObj.protocol)) {
        return { success: false, error: "仅支持 http/https 协议" }
      }
      urlObj.pathname =
        urlObj.pathname.replace(/\/chat\/completions\/?$/, "").replace(/\/+$/, "") +
        "/chat/completions"
      const url = urlObj.toString()

      const start = Date.now()
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 30_000)
      try {
        const connection = getModelConnection({ ...connectionConfig, baseUrl, apiKey })
        const res = await (connection.fetch ?? fetch)(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Hi" }],
            max_tokens: maxOutputTokens,
            temperature,
            top_p: topP,
            top_k: topK,
            chat_template_kwargs: {
              enable_thinking: enableThinking,
              ...(enableThinkingEffort ? { reasoning_effort: thinkingEffort } : {})
            },
            ...(enableThinking ? { thinking: { type: "enabled" } } : {}),
            stream: false
          }),
          signal: controller.signal
        })

        const latencyMs = Date.now() - start

        if (!res.ok) {
          const body = await res.text().catch(() => "")
          let detail = ""
          try {
            const json = JSON.parse(body)
            detail = json.error?.message || json.errorMsg || json.message || ""
          } catch {
            detail = body.slice(0, 200)
          }
          return {
            success: false,
            error: `HTTP ${res.status}${detail ? ": " + detail : ""}`,
            latencyMs
          }
        }

        return { success: true, latencyMs }
      } catch (e) {
        const latencyMs = Date.now() - start
        const msg =
          e instanceof Error
            ? e.name === "AbortError"
              ? "连接超时（30 秒）"
              : e.message
            : "未知错误"
        return { success: false, error: msg, latencyMs }
      } finally {
        clearTimeout(timeout)
      }
    }
  )

  // Sync version info
  ipcMain.on("app:version", (event) => {
    event.returnValue = app.getVersion()
  })

  registerGitPanelHandlers(ipcMain, {
    authorizeWrite: (event, id, options) =>
      resolveAuthorizedGitPanelWrite(id, options, trustedTaskRenderer(event)),
    readHistory: (event, id, scope) => {
      if (!trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口查看仓库")
      return withAuthorizedGitPanelRead(id, scope, (_context, repository) =>
        getGitCommitHistoryForWorkspace(repository)
      )
    }
  })

  // Get workspace path for a thread (from thread metadata)
  ipcMain.handle("workspace:get", async (_event, threadId?: string) => {
    if (!threadId) {
      // Fallback to global setting for backwards compatibility
      return store.get("workspacePath", null) as string | null
    }

    return readThreadWorkspacePath(threadId)
  })

  // Set workspace path for a thread (stores in thread metadata)
  ipcMain.handle(
    "workspace:set",
    async (event, { threadId, path: newPath, designAttachmentPolicy }: WorkspaceSetParams) => {
      const mutationKey = threadId ?? GLOBAL_WORKSPACE_MUTATION_KEY
      const mutationGeneration = workspaceMutationGate.begin(mutationKey)
      let expectedThreadIncarnation: ThreadIncarnation | null = null
      let recentEpoch = 0
      try {
        const entryThread = threadId ? getThreadCoreSync(threadId) : null
        expectedThreadIncarnation = entryThread ? captureThreadIncarnation(entryThread) : null
        const parentWindow = BrowserWindow.fromWebContents(event.sender)
        if (!threadId) {
          // Fallback to global setting
          if (newPath) {
            const ready = await prepareWorkspaceSelectionSandbox(newPath, parentWindow)
            if (!ready) return null
            const canonical = await validateWorkspaceDirectory(newPath).catch(() => undefined)
            if (!workspaceMutationGate.isCurrent(mutationKey, mutationGeneration)) {
              return store.get("workspacePath", null) as string | null
            }
            const existing = readGlobalWorkspacePathProvenance(store)
            const provenance = existing?.path === newPath &&
              (!canonical || canonicalPathKey(existing.canonicalPath) === canonicalPathKey(canonical))
              ? existing
              : findPersistedWorkspacePathProvenance(newPath, canonical, store)
            writeGlobalWorkspaceBinding(newPath, provenance, store)
            recentWorkspaceSelectionEpoch++
          } else {
            writeGlobalWorkspaceBinding(null, undefined, store)
            recentWorkspaceSelectionEpoch++
          }
          return newPath
        }

        const { getThreadCore } = await import("../db")
        const readCurrentPath = (): string | null => {
          const currentMetadata = parseThreadMetadata(getThreadCore(threadId)?.metadata)
          return typeof currentMetadata.workspacePath === "string"
            ? currentMetadata.workspacePath
            : null
        }
        const isCurrentMutation = (): boolean =>
          workspaceMutationGate.isCurrent(threadId, mutationGeneration)
        const thread = getThreadCore(threadId)
        if (!thread || !expectedThreadIncarnation) return null
        const workspaceSetIncarnation = expectedThreadIncarnation
        assertThreadIncarnationCurrent(thread, workspaceSetIncarnation)

        const metadata = thread.metadata ? JSON.parse(thread.metadata) : {}
        await assertWorkspaceSwitchAllowed(threadId, metadata.workspacePath, newPath)
        if (!isCurrentMutation()) return readCurrentPath()
        if (newPath) {
          const ready = await prepareWorkspaceSelectionSandbox(newPath, parentWindow)
          if (!ready) return null
          const canonical = await validateWorkspaceDirectory(newPath).catch(() => undefined)
          if (!isCurrentMutation()) return readCurrentPath()
          const designDecision = await askAboutDesignWorkspace(
            event, threadId, workspaceSetIncarnation, metadata.workspacePath, newPath,
            { revokeOnly: designAttachmentPolicy === "revoke", isCurrent: isCurrentMutation }
          )
          if (!isCurrentMutation()) return readCurrentPath()
          if (designDecision.canceled) return null
          let watcherStart: Promise<"existing" | "started" | "failed" | "superseded"> | undefined
          let committed = false
          await workflowRunManager.withThreadTransitionLease(threadId, () =>
            withThreadRunMutationLock(threadId, async () => {
              if (!isCurrentMutation()) return
              const latest = getThreadCore(threadId)
              if (!latest) throw new Error("Thread not found")
              assertThreadIncarnationCurrent(latest, workspaceSetIncarnation)
              const latestMetadata = parseThreadMetadata(latest.metadata)
              if (
                !(await assertNoThreadTranscriptBeforeWorkspaceChange(
                  threadId,
                  latestMetadata.workspacePath,
                  newPath,
                  isCurrentMutation
                ))
              ) {
                return
              }
              await assertWorkspaceSwitchAllowed(threadId, latestMetadata.workspacePath, newPath)
              if (!isCurrentMutation()) return
              const commit = await prepareDesignWorkspaceCommit(event, designDecision, latestMetadata.workspacePath, newPath)
              if (!isCurrentMutation()) return
              commit(() => mutateLatestThreadMetadata(threadId, current => {
                const existing = readThreadWorkspacePathProvenance(current)
                const provenance = existing?.path === newPath &&
                  (!canonical || canonicalPathKey(existing.canonicalPath) === canonicalPathKey(canonical))
                  ? existing
                  : findPersistedWorkspacePathProvenance(newPath, canonical, store)
                bindThreadWorkspace(current, newPath, provenance ?? null)
              }))
              recentEpoch = ++recentWorkspaceSelectionEpoch
              // Calling startWatching here advances its generation before releasing the lease. The
              // potentially slow worker startup is awaited outside so workspace B can supersede A.
              watcherStart = startWatching(threadId, newPath)
              committed = true
            })
          )

          if (!committed) return readCurrentPath()
          await watcherStart
          const current = getThreadCore(threadId)
          assertThreadIncarnationCurrent(current, workspaceSetIncarnation)
          const currentMetadata = parseThreadMetadata(current?.metadata)
          const publication = resolveWorkspaceMutationPublication(
            isCurrentMutation(),
            currentMetadata.workspacePath,
            newPath
          )
          if (!publication.committed) return publication.currentWorkspacePath
          // Only the still-current selection may become the default for a newly created thread.
          if (recentEpoch > 0 && recentWorkspaceSelectionEpoch === recentEpoch) {
            writeGlobalWorkspaceBinding(publication.currentWorkspacePath, readThreadWorkspacePathProvenance(currentMetadata), store)
          }
        } else {
          const designDecision = await askAboutDesignWorkspace(
            event, threadId, workspaceSetIncarnation, metadata.workspacePath, newPath,
            { revokeOnly: designAttachmentPolicy === "revoke", isCurrent: isCurrentMutation }
          )
          if (!isCurrentMutation()) return readCurrentPath()
          if (designDecision.canceled) return null
          let committed = false
          await workflowRunManager.withThreadTransitionLease(threadId, () =>
            withThreadRunMutationLock(threadId, async () => {
              if (!isCurrentMutation()) return
              const latest = getThreadCore(threadId)
              if (!latest) throw new Error("Thread not found")
              assertThreadIncarnationCurrent(latest, workspaceSetIncarnation)
              const latestMetadata = parseThreadMetadata(latest.metadata)
              if (
                !(await assertNoThreadTranscriptBeforeWorkspaceChange(
                  threadId,
                  latestMetadata.workspacePath,
                  newPath,
                  isCurrentMutation
                ))
              ) {
                return
              }
              await assertWorkspaceSwitchAllowed(threadId, latestMetadata.workspacePath, newPath)
              if (!isCurrentMutation()) return
              const commit = await prepareDesignWorkspaceCommit(event, designDecision, latestMetadata.workspacePath, newPath)
              if (!isCurrentMutation()) return
              commit(() => mutateLatestThreadMetadata(threadId, current => bindThreadWorkspace(current, newPath)))
              stopWatching(threadId)
              committed = true
            })
          )
          if (!committed) return readCurrentPath()
        }

        return newPath
      } finally {
        workspaceMutationGate.finish(mutationKey, mutationGeneration)
      }
    }
  )

  // Select workspace folder via dialog (for a specific thread)
  ipcMain.handle("workspace:select", async (event, threadId?: string) => {
    const parentWindow = assertChatAttachmentWindow(event, getMainWindow)
    const mutationKey = threadId ?? GLOBAL_WORKSPACE_MUTATION_KEY
    const mutationGeneration = workspaceMutationGate.begin(mutationKey)
    let expectedThreadIncarnation: ThreadIncarnation | null = null
    try {
      const entryThread = threadId ? getThreadCoreSync(threadId) : null
      expectedThreadIncarnation = entryThread ? captureThreadIncarnation(entryThread) : null
      // 选择器默认路径优先级：
      // 1) 当前线程已绑定的 workspacePath
      // 2) 全局记录的最近 workspacePath
      // 3) 让系统对话框自行决定默认目录
      let preferredPath: string | null = null

      if (threadId) {
        const { getThreadCore } = await import("../db")
        if (!workspaceMutationGate.isCurrent(threadId, mutationGeneration)) {
          const currentMetadata = parseThreadMetadata(getThreadCore(threadId)?.metadata)
          return typeof currentMetadata.workspacePath === "string"
            ? currentMetadata.workspacePath
            : null
        }
        const thread = getThreadCore(threadId)
        if (!thread) return null
        if (!expectedThreadIncarnation) return null
        assertThreadIncarnationCurrent(thread, expectedThreadIncarnation)
        if (thread?.metadata) {
          try {
            const metadata = JSON.parse(thread.metadata) as Record<string, unknown>
            preferredPath =
              typeof metadata.workspacePath === "string" ? metadata.workspacePath : null
          } catch {
            preferredPath = null
          }
        }
      }

      if (!preferredPath) {
        const storedPath = store.get("workspacePath", null)
        preferredPath = typeof storedPath === "string" ? storedPath : null
      }

      // UNC probes can be slow; never block Electron main with existsSync here.
      let defaultPath: string | undefined
      if (preferredPath) {
        try {
          await fs.access(preferredPath)
          defaultPath = preferredPath
        } catch {
          defaultPath = undefined
        }
      }

      const result = await dialog.showOpenDialog(parentWindow, {
        properties: ["openDirectory", "createDirectory"],
        title: "选择工作区文件夹",
        message: "请选择代理要工作的文件夹",
        defaultPath
      })
      assertChatAttachmentWindow(event, getMainWindow)

      if (result.canceled || result.filePaths.length === 0) {
        return null
      }

      const selectedPath = result.filePaths[0]
      let recentEpoch = 0

      if (threadId) {
        const { getThreadCore } = await import("../db")
        const readCurrentPath = (): string | null => {
          const currentMetadata = parseThreadMetadata(getThreadCore(threadId)?.metadata)
          return typeof currentMetadata.workspacePath === "string"
            ? currentMetadata.workspacePath
            : null
        }
        const isCurrentMutation = (): boolean =>
          workspaceMutationGate.isCurrent(threadId, mutationGeneration)
        if (!isCurrentMutation()) return readCurrentPath()
        const thread = getThreadCore(threadId)
        if (!expectedThreadIncarnation) throw new Error("Thread not found")
        const workspaceSelectIncarnation = expectedThreadIncarnation
        assertThreadIncarnationCurrent(thread, workspaceSelectIncarnation)
        if (thread) {
          const metadata = thread.metadata ? JSON.parse(thread.metadata) : {}
          await assertWorkspaceSwitchAllowed(threadId, metadata.workspacePath, selectedPath)
          if (!isCurrentMutation()) return readCurrentPath()
          const ready = await prepareWorkspaceSelectionSandbox(selectedPath, parentWindow)
          if (!ready) return null
          assertChatAttachmentWindow(event, getMainWindow)
          if (!isCurrentMutation()) return readCurrentPath()

          const designDecision = await askAboutDesignWorkspace(
            event, threadId, workspaceSelectIncarnation, metadata.workspacePath, selectedPath,
            { isCurrent: isCurrentMutation }
          )
          if (!isCurrentMutation()) return readCurrentPath()
          if (designDecision.canceled) return null
          const pickerGrant = await preparePickedDirectoryGrant(selectedPath)
          const provenance = { path: selectedPath, canonicalPath: pickerGrant.directory.path }
          assertChatAttachmentWindow(event, getMainWindow)
          if (!isCurrentMutation()) return readCurrentPath()

          let watcherStart: Promise<"existing" | "started" | "failed" | "superseded"> | undefined
          let committed = false
          await workflowRunManager.withThreadTransitionLease(threadId, () =>
            withThreadRunMutationLock(threadId, async () => {
              if (!isCurrentMutation()) return
              const latest = getThreadCore(threadId)
              if (!latest) throw new Error("Thread not found")
              assertThreadIncarnationCurrent(latest, workspaceSelectIncarnation)
              const latestMetadata = parseThreadMetadata(latest.metadata)
              if (
                !(await assertNoThreadTranscriptBeforeWorkspaceChange(
                  threadId,
                  latestMetadata.workspacePath,
                  selectedPath,
                  isCurrentMutation
                ))
              ) {
                return
              }
              await assertWorkspaceSwitchAllowed(
                threadId,
                latestMetadata.workspacePath,
                selectedPath
              )
              if (!isCurrentMutation()) return
              const commit = await prepareDesignWorkspaceCommit(event, designDecision, latestMetadata.workspacePath, selectedPath)
              if (!isCurrentMutation()) return
              assertChatAttachmentWindow(event, getMainWindow)
              commit(() => mutateLatestThreadMetadata(threadId, current => bindThreadWorkspace(current, selectedPath, provenance)))
              recentEpoch = ++recentWorkspaceSelectionEpoch
              watcherStart = startWatching(threadId, selectedPath)
              committed = true
            })
          )

          if (!committed) return readCurrentPath()
          await watcherStart
          assertChatAttachmentWindow(event, getMainWindow)
          const current = getThreadCore(threadId)
          assertThreadIncarnationCurrent(current, workspaceSelectIncarnation)
          const currentMetadata = parseThreadMetadata(current?.metadata)
          const publication = resolveWorkspaceMutationPublication(
            isCurrentMutation(),
            currentMetadata.workspacePath,
            selectedPath
          )
          if (!publication.committed) return publication.currentWorkspacePath
          if (recentEpoch > 0 && recentWorkspaceSelectionEpoch === recentEpoch) {
            writeGlobalWorkspaceBinding(selectedPath, provenance, store)
          }
          commitRendererPickerGrant(event.sender, pickerGrant)
          return selectedPath
        }
      } else {
        const ready = await prepareWorkspaceSelectionSandbox(selectedPath, parentWindow)
        if (!ready) return null
        assertChatAttachmentWindow(event, getMainWindow)
        if (!workspaceMutationGate.isCurrent(mutationKey, mutationGeneration)) {
          return store.get("workspacePath", null) as string | null
        }
        const pickerGrant = await preparePickedDirectoryGrant(selectedPath)
        assertChatAttachmentWindow(event, getMainWindow)
        if (!workspaceMutationGate.isCurrent(mutationKey, mutationGeneration)) {
          return store.get("workspacePath", null) as string | null
        }
        writeGlobalWorkspaceBinding(selectedPath, {
          path: selectedPath, canonicalPath: pickerGrant.directory.path
        }, store)
        recentWorkspaceSelectionEpoch++
        commitRendererPickerGrant(event.sender, pickerGrant)
      }

      return selectedPath
    } finally {
      workspaceMutationGate.finish(mutationKey, mutationGeneration)
    }
  })

  // File scans use a pull-based worker protocol. Every IPC response is capped
  // to 128 entries / 96 KiB; incremental opendir traversal and stat projection
  // stay off Electron's main event loop.
  ipcMain.handle("workspace:fileScanOpen", async (event, params: WorkspaceLoadParams) => {
    const { threadId, workspacePath: requestedWorkspacePath } = params
    const persistedWorkspacePath = await readThreadWorkspacePath(threadId)
    if (!persistedWorkspacePath) {
      return { success: false, error: "No workspace folder linked" }
    }
    if (
      requestedWorkspacePath &&
      normalizeWorkspacePathKey(path.resolve(requestedWorkspacePath)) !==
        normalizeWorkspacePathKey(path.resolve(persistedWorkspacePath))
    ) {
      return {
        success: false,
        error: "Workspace changed before file scan started",
        workspacePath: persistedWorkspacePath
      }
    }
    const workspacePath = requestedWorkspacePath || persistedWorkspacePath
    try {
      const ownerId = event.sender.id
      const opened = await openWorkspaceFileScan(ownerId, workspacePath)
      if (!event.sender.isDestroyed() && !workspaceScanCleanupOwners.has(ownerId)) {
        workspaceScanCleanupOwners.add(ownerId)
        event.sender.once("destroyed", () => {
          workspaceScanCleanupOwners.delete(ownerId)
          void cancelWorkspaceFileScansForOwner(ownerId)
        })
      }
      return { success: true, ...opened, ordered: false }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unable to start workspace file scan"
      }
    }
  })

  ipcMain.handle(
    "workspace:fileScanNext",
    async (
      event,
      {
        scanId,
        threadId,
        continuation
      }: { scanId: string; threadId: string; continuation?: string }
    ) => {
      try {
        const page = await readWorkspaceFileScanPage(event.sender.id, scanId, continuation)
        if (page.done || page.truncated) {
          const latestWorkspacePath = await readThreadWorkspacePath(threadId)
          if (
            latestWorkspacePath &&
            normalizeWorkspacePathKey(path.resolve(latestWorkspacePath)) ===
              normalizeWorkspacePathKey(path.resolve(page.workspacePath)) &&
            canRunSideThread(threadId)
          ) {
            await startWatching(threadId, page.workspacePath)
            if (page.directories) {
              recordWorkspaceDirectorySnapshotSet(page.workspacePath, page.directories)
            }
          }
        }
        return {
          success: true,
          files: page.files,
          done: page.done,
          truncated: page.truncated,
          continuation: page.continuation,
          workspacePath: page.workspacePath
        }
      } catch (error) {
        return {
          success: false,
          files: [],
          done: true,
          error: error instanceof Error ? error.message : "Workspace file scan failed"
        }
      }
    }
  )

  ipcMain.handle("workspace:fileScanCancel", async (event, { scanId }: { scanId: string }) => {
    await cancelWorkspaceFileScan(event.sender.id, scanId)
    return { success: true }
  })

  // Ensure the workspace watcher is active for a thread without re-scanning the
  // tree. The renderer caches the file tree per workspace and skips loadFromDisk
  // on revisit, but the watcher may have been evicted by the LRU cap meanwhile —
  // call this on thread activation to re-arm it. startWatching is idempotent
  // (same-path calls are a no-op).
  ipcMain.handle("workspace:ensureWatching", async (_event, { threadId }: WorkspaceLoadParams) => {
    const workspacePath = await readThreadWorkspacePath(threadId)
    if (!workspacePath || !canRunSideThread(threadId)) return { success: false }
    const watcherState = await startWatching(threadId, workspacePath)
    return {
      success: watcherState !== "failed" && watcherState !== "superseded",
      restarted: watcherState === "started"
    }
  })

  // Mark the foreground thread so the watcher LRU never evicts it, and (re)arm
  // its watcher from the persisted workspace path. Called by the renderer on
  // every active-thread switch, independent of whether the file panel is open,
  // so file-change / Git diff notifications never silently stop for the thread
  // the user is viewing.
  ipcMain.handle(
    "workspace:setActiveThread",
    async (_event, { threadId }: { threadId: string | null }) => {
      setActiveWatchedThread(threadId)
      if (!threadId) return { success: true, restarted: false, workspacePath: null }
      const workspacePath = await readThreadWorkspacePath(threadId)
      if (!workspacePath || !canRunSideThread(threadId)) {
        return { success: true, restarted: false, workspacePath: null }
      }
      const watcherState = await startWatching(threadId, workspacePath)
      return {
        success: watcherState !== "failed" && watcherState !== "superseded",
        restarted: watcherState === "started",
        workspacePath
      }
    }
  )

  // Check if a folder is a git repo and optionally include worktree list.
  ipcMain.handle(
    "workspace:isGit",
    async (
      event,
      payload: string | { folderPath: string; includeWorktrees?: boolean; threadId?: string }
    ) => {
      const folderPath = typeof payload === "string" ? payload : payload.folderPath
      const includeWorktrees =
        typeof payload === "string" ? true : Boolean(payload.includeWorktrees)
      const threadId = typeof payload === "string" ? null : payload.threadId || null

      return gitReadRequestCoordinator.run(
        event.sender,
        "workspace-probe",
        "probe",
        threadId ?? folderPath,
        async () => {
          const gitRoot = await getGitRoot(folderPath)
          const repositories = gitRoot ? [] : await discoverWorkspaceGitRepositories(folderPath)
          const isGit = Boolean(gitRoot || repositories.length > 0)
          const isWorktreePath = isGit ? await detectIsWorktreePath(folderPath) : false
          const worktrees = isGit && includeWorktrees && gitRoot ? await listWorktrees(gitRoot) : []

          // This mount-time probe intentionally has no persistence side effect. Persisting the
          // result used to parse and rewrite the complete task metadata blob on Electron's main
          // thread. Explicit Git panel operations maintain the durable Git context when needed.
          return {
            isGit,
            gitRoot: gitRoot || null,
            worktrees,
            isWorktreePath,
            repositories: repositories.map((repo) => ({
              path: repo.repoPath,
              displayPath: repo.displayPath,
              gitRoot: repo.gitRoot
            }))
          }
        }
      )
    }
  )

  // List worktrees for a git repo
  ipcMain.handle("workspace:listWorktrees", async (_event, gitRoot: string) => {
    try {
      return await listWorktrees(gitRoot)
    } catch {
      return []
    }
  })

  // Remove a worktree by threadId + worktreePath.
  // The handler resolves gitRoot from thread metadata, then revalidates the latest
  // thread incarnation, repository and live worktree registry under the shared lock.
  ipcMain.handle(
    "workspace:removeWorktree",
    async (_event, { threadId, worktreePath }: { threadId: string; worktreePath: string }) => {
      try {
        if (!threadId || !worktreePath) {
          return { success: false, error: "缺少必要参数" }
        }

        const entryThread = getThreadCoreSync(threadId)
        if (!entryThread) {
          return { success: false, error: "线程不存在" }
        }
        const expectedThreadIncarnation = captureThreadIncarnation(entryThread)

        // Resolve thread context to derive the owning gitRoot before entering
        // the repository lock. Every destructive decision is repeated from the
        // latest thread row and Git registry INSIDE that lock below.
        // Prefer metadata-stored gitRoot (set during worktree creation) over
        // runtime detection, which may misidentify the root from a worktree path.
        const context = await resolveThreadWorkspaceContext(threadId)
        if (!context.workspacePath) {
          return { success: false, error: "当前线程未配置工作区" }
        }
        if (!context.isGitRepo) {
          return { success: false, error: "当前工作区不是 Git 仓库" }
        }

        const gitRoot =
          typeof context.metadata.gitRoot === "string" && context.metadata.gitRoot
            ? context.metadata.gitRoot
            : await getGitRoot(context.workspacePath)
        if (!gitRoot) {
          return { success: false, error: "无法检测到 Git 仓库根目录" }
        }

        const resolvedPath = path.resolve(worktreePath)
        await withGitWorktreeRepositoryLock(gitRoot, async () => {
          const latestThread = getThreadCoreSync(threadId)
          assertThreadIncarnationCurrent(latestThread, expectedThreadIncarnation)
          const latestMetadata = parseThreadMetadata(latestThread?.metadata)
          const latestWorkspacePath =
            typeof latestMetadata.workspacePath === "string" ? latestMetadata.workspacePath : null
          if (!latestWorkspacePath) throw new Error("当前线程未配置工作区")

          const latestGitRoot =
            typeof latestMetadata.gitRoot === "string" && latestMetadata.gitRoot
              ? latestMetadata.gitRoot
              : await getGitRoot(latestWorkspacePath)
          if (!latestGitRoot || !workspaceIdentityEquals(latestGitRoot, gitRoot)) {
            throw new Error("线程工作区所属仓库已变化，请刷新后重试")
          }

          // Reload the live registry while holding the same common-dir lock used
          // by manual create/rollback and workflow provisioning. A stale picker
          // snapshot can no longer remove a path that was replaced meanwhile.
          const worktrees = await listWorktrees(latestGitRoot)
          const target = worktrees.find(
            (item) =>
              path.resolve(item.path) === resolvedPath ||
              path.normalize(item.path) === path.normalize(worktreePath)
          )
          if (!target) throw new Error("指定的 Worktree 不属于当前仓库")
          if (target.isMain) throw new Error("不能删除主 Worktree")
          if (path.resolve(latestWorkspacePath) === resolvedPath) {
            throw new Error("不能删除当前正在使用的 Worktree")
          }

          // Ownership is persisted before workflow `git worktree add`. Read the
          // fail-closed manifest state under the same repository lock so a
          // provisioning/running/ready/recoverable/integrating checkout cannot
          // bypass the in-memory guard after a restart or persistence failure.
          const repository = await identifyRepository(latestGitRoot)
          if (!repository) throw new Error("无法确认 Worktree 所属仓库")
          const manifestState = await listWorkflowWorktreeRecordsForPrune(repository.commonDir)
          if (!manifestState.reliable) {
            throw new Error("工作流 Worktree 所有权记录不完整，拒绝执行破坏性删除")
          }
          const managedOwnership = findBlockingWorkflowWorktreeOwnership(
            manifestState.records,
            target.path
          )
          if (managedOwnership) {
            throw new Error(
              `该 Worktree 仍由工作流 ${managedOwnership.runId} 管理（${managedOwnership.status}），请使用工作流的 Merge/Discard/Cleanup 操作。`
            )
          }

          // Compare real filesystem identity so a junction/symlink spelling
          // cannot hide another task's binding. The scan is bounded and fails
          // closed on inaccessible paths. Because it awaits filesystem I/O,
          // repeat the DB snapshot synchronously immediately before deletion.
          const bindingSnapshot = getWorktreeGuardWorkspaceBindings()
          const bindingConflict = await findCanonicalPersistedWorkspaceBindingConflict(
            bindingSnapshot,
            target.path
          )
          if (bindingConflict) {
            throw new Error(
              `该 Worktree 正被任务 ${bindingConflict.threadId} 使用，请先切换该任务的工作区。`
            )
          }
          const activeWorkflowOwner = workflowRunManager.activeManagedWorktreeOwner(target.path)
          if (activeWorkflowOwner) {
            throw new Error(
              `该 Worktree 正由运行中的工作流使用（${activeWorkflowOwner.runId}），不能删除。`
            )
          }
          if (
            !persistedWorkspaceBindingSnapshotEquals(
              bindingSnapshot,
              getWorktreeGuardWorkspaceBindings()
            )
          ) {
            throw new Error("任务工作区绑定在删除前发生变化，请重试")
          }

          // Reuse the bounded, hook-disabled remover. No repository-wide prune
          // is needed, and a hung filter/fsmonitor cannot hold the shared lock
          // forever.
          await removeWorkflowWorktree({
            directory: target.path,
            gitRoot: latestGitRoot
          })
        })
        return { success: true }
      } catch (e) {
        console.error("[removeWorktree] error:", e)
        return {
          success: false,
          error: e instanceof Error ? e.message : "删除 Worktree 失败"
        }
      }
    }
  )

  // Create and bind a new worktree as one latest-intent operation. Git creation
  // is necessarily outside the metadata lock, so a failed final revalidation
  // removes only the exact worktree/branch created by this request.
  ipcMain.handle(
    "workspace:createWorktree",
    async (
      event,
      { threadId, gitRoot, branch }: { threadId: string; gitRoot: string; branch: string }
    ) => {
      if (
        typeof threadId !== "string" ||
        !threadId ||
        typeof gitRoot !== "string" ||
        !gitRoot.trim() ||
        typeof branch !== "string" ||
        !branch.trim() ||
        branch.length > 200
      ) {
        return { success: false, error: "Worktree 参数无效" }
      }
      const safeBranch = sanitizeManualWorktreeBranch(branch)
      if (!safeBranch || safeBranch === "." || safeBranch.endsWith("/")) {
        return { success: false, error: "分支名称无效" }
      }

      return manualWorktreeCreateCoordinator.run({
        scope: threadId,
        requestKey: manualWorktreeCreateRequestKey(gitRoot, safeBranch),
        begin: () => workspaceMutationGate.begin(threadId),
        isCurrent: (generation) => workspaceMutationGate.isCurrent(threadId, generation),
        finish: (generation) => workspaceMutationGate.finish(threadId, generation),
        run: async (mutationGeneration) => {
          const entryThread =
            typeof threadId === "string" && threadId ? getThreadCoreSync(threadId) : null
          const expectedThreadIncarnation = entryThread
            ? captureThreadIncarnation(entryThread)
            : null
          const parentWindow = BrowserWindow.fromWebContents(event.sender)
          let created = false
          let creationAttempted = false
          let bound = false
          let worktreePath = ""
          let baseBranch = ""
          let baseCommit = ""
          let branchWasAbsentBeforeAttempt = false
          let watcherStart: Promise<"existing" | "started" | "failed" | "superseded"> | undefined
          const isCurrentMutation = (): boolean =>
            workspaceMutationGate.isCurrent(threadId, mutationGeneration)
          const rollbackCreatedWorktree = async (): Promise<string | null> => {
            if ((!created && !creationAttempted) || !worktreePath || !safeBranch) return null
            try {
              let retainedByDurableBinding = false
              await withGitWorktreeRepositoryLock(gitRoot, async () => {
                // A failed/stale response is not permission to remove a checkout
                // that this or another task now owns. Re-read all durable bindings
                // under the repository lock immediately before rollback mutation.
                const bindingSnapshot = getWorktreeGuardWorkspaceBindings()
                const durableBinding = await findCanonicalPersistedWorkspaceBindingConflict(
                  bindingSnapshot,
                  worktreePath,
                  undefined,
                  { allowMissingTarget: true }
                )
                if (durableBinding) {
                  retainedByDurableBinding = true
                  return
                }
                if (
                  !persistedWorkspaceBindingSnapshotEquals(
                    bindingSnapshot,
                    getWorktreeGuardWorkspaceBindings()
                  )
                ) {
                  throw new Error("任务工作区绑定在回滚前发生变化，拒绝自动删除")
                }
                await rollbackAttemptedWorktreeCreation({
                  directory: worktreePath,
                  gitRoot,
                  branch: safeBranch,
                  expectedBaseCommit: baseCommit,
                  branchWasAbsentBeforeAttempt
                })
              })
              if (retainedByDurableBinding) return null
              created = false
              creationAttempted = false
              return null
            } catch (error) {
              return `自动清理未绑定 Worktree 失败，请手动检查 ${worktreePath}：${
                error instanceof Error ? error.message : String(error)
              }`
            }
          }

          try {
            const { getThreadCore } = await import("../db")
            const initialThread = getThreadCore(threadId)
            if (!initialThread || !expectedThreadIncarnation) {
              return { success: false, error: "线程不存在" }
            }
            assertThreadIncarnationCurrent(initialThread, expectedThreadIncarnation)
            const initialMetadata = parseThreadMetadata(initialThread.metadata)
            const initialWorkspacePath =
              typeof initialMetadata.workspacePath === "string"
                ? initialMetadata.workspacePath
                : null
            if (!initialWorkspacePath) return { success: false, error: "当前线程尚未绑定工作区" }

            const initialCanonical = await validateWorkspaceDirectory(initialWorkspacePath).catch(() => undefined)
            const actualGitRoot = await getGitRoot(initialWorkspacePath)
            if (!actualGitRoot || !workspaceIdentityEquals(actualGitRoot, gitRoot)) {
              return { success: false, error: "请求的 Git 仓库与当前线程工作区不匹配" }
            }
            if (!isCurrentMutation()) {
              return { success: false, error: "工作区请求已被更新的操作取代" }
            }

            const repoName = path.basename(gitRoot)
            const baseDir = path.join(gitRoot, "..")
            const baseName = `${repoName}-wt-${safeBranch.replace(/\//g, "-")}`
            worktreePath = path.join(baseDir, baseName)
            if (!isCurrentMutation()) {
              return { success: false, error: "工作区请求已被更新的操作取代" }
            }

            // Preflight under the same lock order used by invoke publication. No Git
            // side effect begins unless the current thread is switchable right now.
            let preflightPassed = false
            await workflowRunManager.withThreadTransitionLease(threadId, () =>
              withThreadRunMutationLock(threadId, async () => {
                if (!isCurrentMutation()) return
                const latest = getThreadCore(threadId)
                if (!latest) throw new Error("线程不存在")
                assertThreadIncarnationCurrent(latest, expectedThreadIncarnation)
                const latestMetadata = parseThreadMetadata(latest.metadata)
                if (!workspaceIdentityEquals(latestMetadata.workspacePath, initialWorkspacePath)) {
                  return
                }
                if (
                  !(await assertNoThreadTranscriptBeforeWorkspaceChange(
                    threadId,
                    latestMetadata.workspacePath,
                    worktreePath,
                    isCurrentMutation
                  ))
                ) {
                  return
                }
                await assertWorkspaceSwitchAllowed(
                  threadId,
                  latestMetadata.workspacePath,
                  worktreePath
                )
                if (isCurrentMutation()) preflightPassed = true
              })
            )
            if (!preflightPassed) {
              return { success: false, error: "工作区请求已被更新的操作取代" }
            }

            const designDecision = await askAboutDesignWorkspace(
              event, threadId, expectedThreadIncarnation, initialWorkspacePath, worktreePath,
              { plannedWorktree: true, isCurrent: isCurrentMutation }
            )
            if (!isCurrentMutation()) return { success: false, error: "工作区请求已被更新的操作取代" }
            if (designDecision.canceled) return { success: false, canceled: true }
            await withGitWorktreeRepositoryLock(gitRoot, async () => {
              if (!isCurrentMutation()) throw new Error("工作区请求已被更新的操作取代")

              const worktrees = await listWorktrees(gitRoot)
              if (worktrees.filter((item) => !item.isMain).length >= MAX_WORKTREES) {
                throw new Error(
                  `已达到 Worktree 数量上限（${MAX_WORKTREES} 个），请先删除不用的 Worktree 后再创建。`
                )
              }
              const branchConflict = worktrees.find((item) => item.branch === safeBranch)
              if (branchConflict) {
                throw new Error(
                  `分支 "${safeBranch}" 已在 Worktree 中使用（${branchConflict.path}），同一分支不能同时被两个 Worktree 检出。`
                )
              }
              if (await localGitBranchExists(gitRoot, safeBranch)) {
                throw new Error(`分支 "${safeBranch}" 已存在，请使用新的分支名称。`)
              }
              branchWasAbsentBeforeAttempt = true

              worktreePath = path.join(baseDir, baseName)
              for (let suffix = 2; ; suffix += 1) {
                try {
                  await fs.access(worktreePath)
                  worktreePath = path.join(baseDir, `${baseName}-${suffix}`)
                } catch {
                  break
                }
              }

              if (designDecision.plan?.grants.length && designDecision.preserve &&
                await canonicalWorktreeDestination(worktreePath) !== designDecision.plan.to) {
                throw new Error("工作区已变更，请重新选择")
              }

              // Reuse workflow provisioning's double snapshot while holding the
              // shared repository lock, then pass that exact commit to Git. This
              // keeps the persisted base aligned with the checkout even if HEAD is
              // advanced by activity outside the app immediately afterwards.
              const source = await prepareWorkflowWorktreeSource(gitRoot)
              baseBranch = source.sourceBranch
              baseCommit = source.baseCommit
              if (!isCurrentMutation()) throw new Error("工作区请求已被更新的操作取代")
              creationAttempted = true
              await runGit(
                source.sourceRoot,
                ["worktree", "add", "-b", safeBranch, worktreePath, baseCommit],
                { timeoutMs: getWorkflowWorktreeTimeoutMs() }
              )
              created = true
            })
            const sandboxReady = await prepareWorkspaceSelectionSandbox(worktreePath, parentWindow)
            if (!sandboxReady) throw new Error("Worktree 已创建，但沙箱准备失败")

            const sourceCanonical = await validateWorkspaceDirectory(initialWorkspacePath).catch(() => undefined)
            const checkout = await preparePickedDirectoryGrant(worktreePath).catch(() => undefined)

            await workflowRunManager.withThreadTransitionLease(threadId, () =>
              withThreadRunMutationLock(threadId, async () => {
                if (!isCurrentMutation()) return
                const latest = getThreadCore(threadId)
                if (!latest) throw new Error("线程不存在")
                assertThreadIncarnationCurrent(latest, expectedThreadIncarnation)
                const latestMetadata = parseThreadMetadata(latest.metadata)
                if (!workspaceIdentityEquals(latestMetadata.workspacePath, initialWorkspacePath))
                  return
                if (
                  !(await assertNoThreadTranscriptBeforeWorkspaceChange(
                    threadId,
                    latestMetadata.workspacePath,
                    worktreePath,
                    isCurrentMutation
                  ))
                ) {
                  return
                }
                await assertWorkspaceSwitchAllowed(
                  threadId,
                  latestMetadata.workspacePath,
                  worktreePath
                )
                if (!isCurrentMutation()) return
                const commit = await prepareDesignWorkspaceCommit(
                  event, designDecision, latestMetadata.workspacePath, worktreePath
                )
                if (!isCurrentMutation()) return
                commit(() => mutateLatestThreadMetadata(threadId, metadata => {
                  const approvedSource = metadata.workspacePath === initialWorkspacePath
                    && initialCanonical && sourceCanonical
                    && canonicalPathKey(initialCanonical) === canonicalPathKey(sourceCanonical)
                    && findPersistedWorkspacePathProvenance(initialWorkspacePath, sourceCanonical, store)
                  bindThreadWorktree(metadata, {
                    workspacePath: worktreePath,
                    gitRoot,
                    branch: safeBranch,
                    baseBranch,
                    baseCommit
                  }, approvedSource && checkout
                    ? { path: worktreePath, canonicalPath: checkout.directory.path }
                    : null)
                }))
                watcherStart = startWatching(threadId, worktreePath)
                bound = true
              })
            )
            if (!bound) throw new Error("工作区请求已被更新的操作取代")
            await watcherStart
            const currentThread = getThreadCore(threadId)
            assertThreadIncarnationCurrent(currentThread, expectedThreadIncarnation)
            const currentMetadata = parseThreadMetadata(currentThread?.metadata)
            const publication = resolveCreatedWorktreePublication(
              isCurrentMutation(),
              currentMetadata,
              {
                workspacePath: worktreePath,
                gitRoot,
                branch: safeBranch,
                baseBranch,
                baseCommit
              }
            )
            if (!publication.durablyBound) {
              // The newer intent actually moved the durable binding elsewhere. The
              // catch path may now remove this orphan, subject to a final all-thread
              // binding check and the exact path/branch/base-commit Git fence.
              bound = false
              throw new Error("工作区请求已被更新的操作取代")
            }
            writeGlobalWorkspaceBinding(publication.path, readThreadWorkspacePathProvenance(currentMetadata), store)
            return {
              success: true,
              path: publication.path,
              branch: publication.branch,
              baseBranch: publication.baseBranch,
              baseCommit: publication.baseCommit
            }
          } catch (error) {
            const cleanupError = await rollbackCreatedWorktree()
            return {
              success: false,
              error: [error instanceof Error ? error.message : "创建 Worktree 失败", cleanupError]
                .filter(Boolean)
                .join("；")
            }
          }
        }
      })
    }
  )

  // Save worktree context (gitRoot, branch, baseBranch) into thread metadata
  ipcMain.handle(
    "workspace:saveWorktreeContext",
    async (
      _event,
      {
        threadId,
        gitRoot,
        branch,
        baseBranch,
        baseCommit,
        expectedWorkspacePath
      }: {
        threadId: string
        gitRoot: string
        branch: string
        baseBranch?: string
        baseCommit?: string
        expectedWorkspacePath: string
      }
    ) => {
      if (!expectedWorkspacePath) throw new Error("缺少预期工作区，拒绝写入 Worktree context")
      const entryThread = getThreadCoreSync(threadId)
      if (!entryThread) throw new Error("线程不存在")
      const expectedThreadIncarnation = captureThreadIncarnation(entryThread)
      await workflowRunManager.withThreadTransitionLease(threadId, () =>
        withThreadRunMutationLock(threadId, async () => {
          const { getThreadCore } = await import("../db")
          const latest = getThreadCore(threadId)
          if (!latest) throw new Error("线程不存在")
          assertThreadIncarnationCurrent(latest, expectedThreadIncarnation)
          const metadata = parseThreadMetadata(latest.metadata)
          if (!workspaceIdentityEquals(metadata.workspacePath, expectedWorkspacePath)) {
            throw new Error("工作区已变化，忽略过期的 Worktree context")
          }
          mutateLatestThreadMetadata(threadId, (current) => {
            if (typeof current.workspacePath !== "string" ||
              !workspaceIdentityEquals(current.workspacePath, expectedWorkspacePath)) {
              throw new Error("工作区已变化，忽略过期的 Worktree context")
            }
            bindThreadWorktree(current, {
              workspacePath: current.workspacePath,
              gitRoot,
              branch,
              baseBranch,
              baseCommit
            })
          })
        })
      )
    }
  )

  // Clear worktree context from thread metadata
  ipcMain.handle(
    "workspace:clearWorktreeContext",
    async (
      _event,
      expected: { threadId: string; workspacePath: string; gitRoot: string; branch: string }
    ) => {
      const entryThread = getThreadCoreSync(expected.threadId)
      if (!entryThread) throw new Error("线程不存在")
      const expectedThreadIncarnation = captureThreadIncarnation(entryThread)
      await workflowRunManager.withThreadTransitionLease(expected.threadId, () =>
        withThreadRunMutationLock(expected.threadId, async () => {
          const { getThreadCore } = await import("../db")
          const latest = getThreadCore(expected.threadId)
          if (!latest) throw new Error("线程不存在")
          assertThreadIncarnationCurrent(latest, expectedThreadIncarnation)
          const metadata = parseThreadMetadata(latest.metadata)
          if (!matchesExpectedWorktreeIdentity(metadata, expected)) {
            throw new Error("Worktree context 已变化，忽略过期清理")
          }
          mutateLatestThreadMetadata(expected.threadId, (current) => {
            if (matchesExpectedWorktreeIdentity(current, expected)) {
              clearThreadWorktreeBinding(current)
            }
          })
        })
      )
    }
  )

  ipcMain.handle(
    "workspace:recordLlmModifiedFiles",
    async (_event, { threadId, files }: { threadId: string; files: string[] }) => {
      const entryThread = getThreadCoreSync(threadId)
      if (!entryThread) return { success: false, error: "Thread not found" }
      const expectedThreadIncarnation = captureThreadIncarnation(entryThread)
      const { getThreadCore } = await import("../db")
      const thread = getThreadCore(threadId)
      if (!thread || !matchesThreadIncarnation(thread, expectedThreadIncarnation)) {
        return { success: false, error: THREAD_INCARNATION_CHANGED_ERROR }
      }
      const metadata = parseThreadMetadata(thread.metadata)
      const workspacePath =
        typeof metadata.workspacePath === "string" ? metadata.workspacePath : null
      const normalizedFiles = new Set<string>()
      const relativePathsByFile = new Map<string, string[]>()
      const snapshots: Array<{ relPath: string; snapshot: FileHistorySnapshot }> = []
      for (const file of files || []) {
        const normalized = normalizeTrackedPath(file)
        if (normalized) normalizedFiles.add(normalized)
        if (!workspacePath) continue
        const relCandidates = toWorktreeRelativePath(workspacePath, normalized)
        relativePathsByFile.set(normalized, relCandidates)
        for (const relPath of relCandidates) {
          const snapshot = await readFileSnapshot(workspacePath, relPath)
          snapshots.push({ relPath, snapshot })
        }
      }

      // Disk snapshots can take seconds. A workspace switch invalidates every path above, so check
      // identity again immediately before the non-yielding metadata merge and discard stale work.
      const latestThread = getThreadCore(threadId)
      if (!latestThread) return { success: false, error: "Thread not found" }
      const latestBeforeCommit = parseThreadMetadata(latestThread.metadata)
      if (!matchesThreadIncarnation(latestThread, expectedThreadIncarnation)) {
        return { success: true, files: getTrackedLlmFiles(latestBeforeCommit) }
      }
      const latestWorkspacePath =
        typeof latestBeforeCommit.workspacePath === "string"
          ? latestBeforeCommit.workspacePath
          : null
      if (latestWorkspacePath !== workspacePath) {
        return { success: true, files: getTrackedLlmFiles(latestBeforeCommit) }
      }

      let mergedFiles: string[] = []
      mutateLatestThreadMetadata(threadId, (latest) => {
        const merged = mergeRecordedLlmFileMetadata({
          existingFiles: getTrackedLlmFiles(latest),
          recentlyRevertedFiles: getRecentlyRevertedFiles(latest),
          fileHistory: getFileHistoryMap(latest),
          incomingFiles: normalizedFiles,
          relativePathsByFile,
          snapshots,
          maxSnapshotsPerFile: LLM_FILE_HISTORY_MAX_SNAPSHOTS_PER_FILE
        })
        mergedFiles = merged.files
        latest.llmModifiedFiles = mergedFiles
        latest.llmFileHistory = merged.fileHistory
        latest.llmRecentlyRevertedFiles = merged.recentlyRevertedFiles
      })
      return { success: true, files: mergedFiles }
    }
  )

  ipcMain.handle(
    "workspace:getManualCommitFiles",
    (event, { threadId, options }: { threadId: string; options: ManualCommitScope }) =>
      gitReadRequestCoordinator.run(event.sender, "commit-preview", JSON.stringify(["manual", threadId, options?.worktreePath]), threadId, async () => {
        try {
          if (!trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口查看提交文件")
          if (options?.panelRepository) {
            return await withAuthorizedGitPanelRead(threadId, options.worktreePath, (_scope, repository, version, card) =>
              readManualCommitFiles(repository, version, card))
          }
          const { workspacePath } = await readThreadWorkspaceLocation(threadId)
          const target = await assertManualCatalog(event, threadId, workspacePath, options?.worktreePath)
          return await readManualCommitFiles(target.worktreePath)
        } catch (error) {
          return { success: false, files: [], error: error instanceof Error ? error.message : "读取提交文件失败" }
        }
      })
  )

  ipcMain.handle(
    "workspace:listGitPanelRepositories",
    (event, { threadId }: { threadId: string }) =>
      gitReadRequestCoordinator.run(event.sender, "panel", "repositories", threadId, async () => {
        if (!trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口查看仓库")
        const context = await resolveThreadWorkspaceContext(threadId, {
          webContentsId: event.sender.id,
          requestScope: "git-panel-repositories"
        })
        const repositories = await getGitPanelRepositories(threadId, context)
        let byThread = manualCatalogs.get(event.sender)
        if (!byThread) manualCatalogs.set(event.sender, byThread = new Map())
        byThread.delete(threadId)
        if (context.workspacePath) byThread.set(threadId, {
          workspacePath: context.workspacePath,
          paths: new Set(repositories.filter(repo => repo.source === "workspace").map(repo => getCacheKeyForPath(repo.path)))
        })
        if (byThread.size > 64) byThread.delete(byThread.keys().next().value!)
        return repositories
      })
  )

  ipcMain.handle(
    "workspace:getGitPanelMeta",
    async (
      event,
      {
        threadId,
        options
      }: {
        threadId: string
        options?: GitPanelOperationOptions & {
          includeSummary?: boolean
          refreshHead?: boolean
          includePushability?: boolean
        }
      }
    ) => {
      const knowledgeBaseId = options?.knowledgeBaseId
      const family = knowledgeBaseId === undefined ? "panel" : "knowledge-panel"
      const scope = options?.panelRepository && options.includePushability ? "push-preview" : "meta"
      return gitReadRequestCoordinator.run(event.sender, family, scope, knowledgeBaseId ?? threadId, async () => {
        let context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>> | null = null
        try {
          if (knowledgeBaseId !== undefined) {
            context = await resolveKnowledgeGitContext(knowledgeBaseId)
            return await buildGitPanelMetaState(threadId, context, {
              ...options,
              worktreePath: context.workspacePath ?? undefined
            })
          }
          if (options?.panelRepository) {
            if (!trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口查看授权仓库")
            return await withGitPanelPreview(
              threadId, options, (scope, repository, version, card) =>
                readPanelSnapshot(repository, version, options, async () => ({
                  ...await buildGitPanelMetaState(threadId, scope, {
                    ...options, worktreePath: repository, refreshHead: true
                  }),
                  panelCardNumber: card
                }))
            )
          }
          context = await resolveThreadWorkspaceContext(threadId, {
            webContentsId: event.sender.id,
            requestScope: "git-panel-meta"
          })
          return await buildGitPanelMetaState(threadId, context, options)
        } catch (e) {
          return createEmptyGitPanelMetaState(threadId, {
            isWorktree: Boolean(context?.isWorktree),
            isGitRepo: Boolean(context?.isGitRepo),
            error: e instanceof Error ? e.message : "加载 Git 仓库信息失败"
          })
        }
      })
    }
  )

  ipcMain.handle(
    "workspace:getGitPanelDiffs",
    async (
      event,
      {
        threadId,
        options
      }: {
        threadId: string
        options?: GitPanelOperationOptions & {
          includeDiffs?: boolean
          includeChangedFiles?: boolean
          statusUntrackedMode?: GitStatusUntrackedMode
          visibleFileLimit?: number
          commitBindingVersion?: string
          includeCommitTarget?: boolean
        }
      }
    ) => {
      const knowledgeBaseId = options?.knowledgeBaseId
      const family =
        knowledgeBaseId !== undefined
          ? "knowledge-panel"
          : !options?.panelRepository && (options?.includeCommitTarget || options?.commitBindingVersion)
            ? "commit-preview"
            : "panel"
      return gitReadRequestCoordinator.run(event.sender, family, "diffs", knowledgeBaseId ?? threadId, async () => {
        let context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>> | null = null
        try {
          if (options?.designReviewId) {
            if (!trustedTaskRenderer(event)) throw new Error("请在桌面设计会话查看提交预览")
            const designReview = requireDesignCommitReview(options.designReviewId, threadId, event.sender.id)
            context = await resolveDesignWorkspaceContext(threadId)
            return await buildGitPanelDiffState(threadId, context, {
              ...options, worktreePath: designReview.worktreePath,
              commitBindingVersion: designReview.bindingVersion, designReview
            })
          }
          if (knowledgeBaseId !== undefined) {
            context = await resolveKnowledgeGitContext(knowledgeBaseId)
            return await buildGitPanelDiffState(threadId, context, {
              ...options,
              worktreePath: context.workspacePath ?? undefined,
              commitBindingVersion: undefined,
              includeCommitTarget: false
            })
          }
          if (options?.panelRepository) {
            if (!trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口查看授权仓库")
            return await withGitPanelPreview(
              threadId, options, (scope, repository, version) =>
                readPanelSnapshot(repository, version, options, () => buildGitPanelDiffState(threadId, scope, {
                  ...options,
                  worktreePath: repository,
                  commitBindingVersion: undefined,
                  includeCommitTarget: false
                }))
            )
          }
          context = await resolveThreadWorkspaceContext(threadId, {
            webContentsId: event.sender.id,
            requestScope: `git-${family}-diffs`
          })
          return await buildGitPanelDiffState(threadId, context, options)
        } catch (e) {
          return createEmptyGitPanelDiffState(threadId, {
            isWorktree: Boolean(context?.isWorktree),
            isGitRepo: Boolean(context?.isGitRepo),
            error: e instanceof Error ? e.message : "加载 Git 文件变更失败"
          })
        }
      })
    }
  )

  ipcMain.handle(
    "workspace:getGitPanelFileDiff",
    async (
      event,
      {
        threadId,
        filePath,
        options
      }: {
        threadId: string
        filePath: string
        options?: GitPanelOperationOptions & {
          commitBindingVersion?: string
          commitPreviewRevision?: string
        }
      }
    ) => {
      const knowledgeBaseId = options?.knowledgeBaseId
      const family =
        knowledgeBaseId !== undefined
          ? "knowledge-panel"
          : !options?.panelRepository && (options?.commitPreviewRevision || options?.commitBindingVersion)
            ? "commit-preview"
            : "panel"
      return gitReadRequestCoordinator.run(event.sender, family, "file-diff", knowledgeBaseId ?? threadId, async () => {
        let context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>> | null = null
        try {
          if (options?.designReviewId) {
            if (!trustedTaskRenderer(event)) throw new Error("请在桌面设计会话查看提交预览")
            const review = requireDesignCommitReview(options.designReviewId, threadId, event.sender.id)
            context = await resolveDesignWorkspaceContext(threadId)
            return await buildGitPanelFileDiffState(threadId, context, filePath, {
              ...options, worktreePath: review.worktreePath, commitBindingVersion: review.bindingVersion
            })
          }
          if (knowledgeBaseId !== undefined) {
            context = await resolveKnowledgeGitContext(knowledgeBaseId)
            return await buildGitPanelFileDiffState(threadId, context, filePath, {
              worktreePath: context.workspacePath ?? undefined
            })
          }
          if (options?.panelRepository) {
            if (!trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口查看授权仓库")
            return await withGitPanelPreview(
              threadId, options, (scope, repository, version) =>
                readPanelSnapshot(repository, version, options,
                  () => readScopedGitPanelFileDiff(threadId, scope.isWorktree, repository, filePath))
            )
          }
          if (options?.panelRevision !== undefined && !options.commitBindingVersion) {
            if (!trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口查看仓库")
            const { workspacePath } = await readThreadWorkspaceLocation(threadId)
            const { worktreePath } = await assertManualCatalog(event, threadId, workspacePath, options.worktreePath)
            const result = await readPanelSnapshot(worktreePath, undefined, options, async () =>
              readScopedGitPanelFileDiff(threadId, await detectIsWorktreePath(worktreePath), worktreePath, filePath))
            const live = await readThreadWorkspaceLocation(threadId)
            await assertManualCatalog(event, threadId, live.workspacePath, worktreePath)
            return result
          }
          context = await resolveThreadWorkspaceContext(threadId, {
            webContentsId: event.sender.id,
            requestScope: `git-${family}-file-diff`
          })
          return await buildGitPanelFileDiffState(threadId, context, filePath, options)
        } catch (e) {
          return createEmptyGitPanelFileDiffState(threadId, {
            isWorktree: Boolean(context?.isWorktree),
            isGitRepo: Boolean(context?.isGitRepo),
            error: e instanceof Error ? e.message : "加载文件 diff 失败"
          })
        }
      })
    }
  )

  ipcMain.handle(
    "workspace:getGitChangedFilesSummary",
    async (event, { threadId }: { threadId: string }) =>
      gitReadRequestCoordinator.run(
        event.sender,
        "changed-summary",
        threadId,
        threadId,
        async () => {
          let context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>> | null = null
          try {
            context = await resolveThreadWorkspaceContext(threadId, {
              webContentsId: event.sender.id,
              // A workspace event can request summaries for several tasks at once.
              // Keep those metadata reads independent; a shared latest-wins scope
              // would make task B cancel task A before either Git projection starts.
              requestScope: `git-changed-summary:${threadId}`
            })
            return await buildGitChangedFilesSummary(threadId, context)
          } catch (e) {
            return createEmptyGitChangedFilesSummary(threadId, {
              isWorktree: Boolean(context?.isWorktree),
              isGitRepo: Boolean(context?.isGitRepo),
              error: e instanceof Error ? e.message : "加载 Git 文件列表失败"
            })
          }
        }
      )
  )

  ipcMain.handle("workspace:getGitPanelState", async (event, { threadId }: { threadId: string }) =>
    gitReadRequestCoordinator.run(event.sender, "panel", "state", threadId, async () => {
      let context: Awaited<ReturnType<typeof resolveThreadWorkspaceContext>> | null = null
      try {
        context = await resolveThreadWorkspaceContext(threadId, {
          webContentsId: event.sender.id,
          requestScope: "git-panel-state"
        })
        const [meta, diff] = await Promise.all([
          buildGitPanelMetaState(threadId, context),
          buildGitPanelDiffState(threadId, context)
        ])
        return {
          success: meta.success && diff.success,
          isWorktree: meta.isWorktree || diff.isWorktree,
          isGitRepo: meta.isGitRepo ?? diff.isGitRepo,
          taskId: threadId,
          repositories: diff.repositories,
          files: diff.files,
          changedFiles: diff.changedFiles,
          changedFilesTotal: diff.changedFilesTotal ?? meta.changedFilesTotal,
          omittedFileCount: diff.omittedFileCount,
          skippedDirs: diff.skippedDirs,
          totals: diff.totals,
          hasPendingDiff: diff.hasPendingDiff,
          hasPushableCommit: meta.hasPushableCommit,
          pendingCommits: meta.pendingCommits,
          trackedFiles: meta.trackedFiles,
          worktreeBranch: meta.worktreeBranch,
          suggestedCommitMessage: diff.suggestedCommitMessage,
          error: meta.error || diff.error
        }
      } catch (e) {
        return {
          ...createEmptyGitPanelDiffState(threadId, {
            isWorktree: Boolean(context?.isWorktree),
            isGitRepo: Boolean(context?.isGitRepo)
          }),
          hasPushableCommit: false,
          pendingCommits: [],
          trackedFiles: [],
          worktreeBranch: context?.worktreeBranch ?? null,
          error: e instanceof Error ? e.message : "加载 Git Panel 失败"
        }
      }
    })
  )

  ipcMain.handle(
    "workspace:getGitPanelSummary",
    async (event, { threadId }: { threadId: string }) =>
      gitReadRequestCoordinator.run(event.sender, "summary", "summary", threadId, async () => {
        try {
          logGitStep(threadId, "summary", "请求 getGitPanelSummary")
          const context = await resolveThreadWorkspaceContext(threadId, {
            webContentsId: event.sender.id,
            requestScope: "git-summary"
          })
          if (!context.workspacePath || !context.isGitRepo) {
            logGitStep(threadId, "summary", "非 Git 工作区，返回空摘要")
            return {
              success: true,
              isWorktree: false,
              isGitRepo: false,
              hasPendingDiff: false,
              changedFiles: 0
            }
          }
          const repos = await getContextGitRepositories(context)
          if (repos.length > 1) {
            const summaries: GitPanelSummaryStats[] = new Array(repos.length)
            await runWithConcurrency(
              repos.map((repo, index) => ({ repo, index })),
              GIT_PANEL_MULTI_REPO_SCAN_CONCURRENCY,
              async ({ repo, index }) => {
                summaries[index] = await getCachedPromise(
                  summaryCache,
                  getCacheKeyForPath(repo.repoPath),
                  GIT_CONTEXT_CACHE_TTL_MS,
                  () => getGitPanelSummaryQuick(repo.repoPath)
                ).catch(() => ({ hasPendingDiff: false, changedFiles: 0 }))
              }
            )
            const changedFiles = summaries.reduce((sum, summary) => sum + summary.changedFiles, 0)
            const hasPendingDiff = changedFiles > 0
            logGitStep(
              threadId,
              "summary",
              `完成 multiRepo=${repos.length} hasPendingDiff=${hasPendingDiff} changedFiles=${changedFiles}`
            )
            return {
              success: true,
              isWorktree: false,
              isGitRepo: true,
              hasPendingDiff,
              changedFiles
            }
          }
          const target = await resolveGitOperationTarget(context)
          if ("error" in target) {
            logGitStep(threadId, "summary", `失败：${target.error}`)
            return {
              success: true,
              isWorktree: false,
              isGitRepo: false,
              hasPendingDiff: false,
              changedFiles: 0
            }
          }
          const workspacePath = target.worktreePath
          const cacheKey = getCacheKeyForPath(workspacePath)
          const [{ hasPendingDiff, changedFiles }, isWorktree] = await Promise.all([
            getCachedPromise(summaryCache, cacheKey, GIT_CONTEXT_CACHE_TTL_MS, () =>
              getGitPanelSummaryQuick(workspacePath)
            ),
            getCacheKeyForPath(workspacePath) === getCacheKeyForPath(context.workspacePath)
              ? Promise.resolve(context.isWorktree)
              : detectIsWorktreePath(workspacePath)
          ])
          logGitStep(
            threadId,
            "summary",
            `完成 hasPendingDiff=${hasPendingDiff} changedFiles=${changedFiles}`
          )
          return {
            success: true,
            isWorktree,
            isGitRepo: true,
            hasPendingDiff,
            changedFiles
          }
        } catch (error) {
          logGitStep(
            threadId,
            "summary",
            `异常：${error instanceof Error ? error.message : String(error)}`
          )
          return {
            success: true,
            isWorktree: false,
            isGitRepo: false,
            hasPendingDiff: false,
            changedFiles: 0
          }
        }
      })
  )

  ipcMain.handle("workspace:cancelGitPanelReads", (event, family?: GitReadFamily): void => {
    const selectedFamily: GitReadFamily | undefined =
      family === "panel" ||
      family === "knowledge-panel" ||
      family === "changed-summary" ||
      family === "summary" ||
      family === "workspace-probe"
        ? family
        : undefined
    gitReadRequestCoordinator.cancel(event.sender.id, selectedFamily)
  })

  // Commit workspace changes in Git repo with a user-provided message.
  ipcMain.handle(
    "workspace:commitWorktree",
    async (
      event,
      {
        threadId,
        message,
        filePaths,
        options
      }: {
        threadId: string
        message: string
        filePaths?: string[]
        options?: GitPanelCommitOptions
      }
    ) => {
      if (options?.knowledgeBaseId !== undefined) {
        if (options.agentInitiated || options.approvalRequestId !== undefined || options.designReviewId !== undefined ||
            options.commitBindingVersion || options.commitPreviewRevision) {
          return { success: false, error: "请通过对应任务的提交预览确认操作" }
        }
        return commitKnowledgeGitFiles(options.knowledgeBaseId, message, filePaths)
      }
      if (options?.designReviewId && options.approvalRequestId !== undefined)
        return { success: false, error: "请通过对应的提交预览确认操作" }
      const commit = async () => {
      const designReview = options?.designReviewId && trustedTaskRenderer(event)
        ? requireDesignCommitReview(options.designReviewId, threadId, event.sender.id) : null
      if (options?.designReviewId && !designReview) return { success: false, error: "设计提交预览无效" }
      if (designReview) {
        const existing = readDesignCommitReviewReceipt(threadId, designReview.reviewId)
        if (existing) return { success: true, commitSha: existing.commitSha, warning: existing.warning }
        if (designReview.requestId && !approvalDecisionBroker.get(designReview.requestId))
          return { success: false, error: "设计提交审批已过期" }
        if (!filePaths?.length || !filePaths.every((file) => designReviewIncludes(designReview, designReview.worktreePath, file)))
          return { success: false, error: "只能提交设计预览选中的文件" }
      }
      // Design reviews have a separate, sender-bound approval and receipt.
      const requiresClaim = options?.agentInitiated && !designReview
      const claim = requiresClaim
        ? approvalDecisionBroker.claimGitCommit(threadId, options.approvalRequestId ?? "")
        : null
      if (requiresClaim && !claim) return { success: false, error: "这次提交请求已关闭或正在处理。" }
      const manualSelection = !designReview && options?.manualCommitSelection === true
      const preparation = prepareGitPanelWrite(options?.panelRepository || manualSelection ? "exclusive-panel" : "panel")
      let releaseWrite: (() => void) | undefined
      try {
        logGitStep(threadId, "commit", "开始提交")
        const commitEntryThread = designReview ? null : getThreadCoreSync(threadId)
        if (!commitEntryThread && !designReview) {
          return { success: false, error: "当前任务不存在" }
        }
        const commitThreadIncarnation = commitEntryThread && captureThreadIncarnation(commitEntryThread)
        const context = designReview ? await resolveDesignWorkspaceContext(threadId) : manualSelection
          ? await readThreadWorkspaceLocation(threadId)
          : await resolveThreadWorkspaceContext(threadId)
        if (commitThreadIncarnation && !matchesThreadIncarnation(getThreadCoreSync(threadId), commitThreadIncarnation)) {
          return { success: false, error: THREAD_INCARNATION_CHANGED_ERROR }
        }
        if (!context.workspacePath) return { success: false, error: "当前任务未配置工作区" }
        const workspacePath = context.workspacePath
        if (manualSelection && (!trustedTaskRenderer(event) || !options?.panelRevision ||
            options?.agentInitiated || options?.commitBindingVersion || options?.commitPreviewRevision)) {
          throw new Error("请在手动提交窗口重新选择仓库和文件")
        }
        const authorized = options?.panelRepository
          ? await resolveAuthorizedGitPanelWrite(threadId, options, trustedTaskRenderer(event))
          : undefined
        if (authorized) {
          if (options?.agentInitiated || options?.commitBindingVersion || options?.commitPreviewRevision) {
            throw new Error("请通过对应的提交预览确认操作")
          }
          assertExactPanelFiles(authorized.worktreePath, filePaths)
        }
        const resolveTarget = () =>
          resolveTaskCommitTarget(
            designReview ? { kind: "design", id: threadId } : threadId,
            workspacePath,
            designReview?.worktreePath ?? options?.worktreePath,
            designReview?.bindingVersion ?? options?.commitBindingVersion
          )
        const target = authorized ? { ...authorized, external: true }
          : manualSelection ? { ...await assertManualCatalog(event, threadId, workspacePath, options?.worktreePath), external: false }
            : await resolveTarget()
        if ("error" in target) return { success: false, error: target.error }
        const worktreePath = target.worktreePath
        if (manualSelection) assertExactPanelFiles(worktreePath, filePaths)
        const assertManualCurrent = async (): Promise<void> => {
          const live = await readThreadWorkspaceLocation(threadId)
          if (!commitThreadIncarnation || !matchesThreadIncarnation(getThreadCoreSync(threadId), commitThreadIncarnation) ||
              !live.workspacePath || path.relative(live.workspacePath, workspacePath)) {
            throw new Error("任务工作区已变更，请刷新仓库列表")
          }
          if (authorized) {
            await authorized.assertCurrent()
          } else {
            const current = await assertManualCatalog(event, threadId, live.workspacePath, options?.worktreePath)
            if (path.relative(current.worktreePath, worktreePath) ||
                options?.panelRevision !== await readCommitPreviewRevision(worktreePath)) {
              throw new Error("当前仓库分支或提交已变更，请刷新后重新确认")
            }
          }
        }
        const version = designReview?.bindingVersion ?? options?.commitBindingVersion
        const preview = version
          ? getTaskCommitPreview(options?.commitPreviewRevision, threadId, version, worktreePath, designReview?.reviewId)
          : undefined
        if (preview) {
          const approved =
            typeof message === "string"
              ? message.match(
                  /^([^\s#]+) #comment (?:fix|feat|refactor|docs|style|test|chore):([\s\S]+) #CMBDevClaw$/u
                )
              : null
          if (!approved || !isValidTaskCommitCard(approved[1]) || !approved[2].trim()) {
            return { success: false, error: "请选择有效的任务卡并填写提交说明" }
          }
          const recoveryError = await recoverPendingTaskIndex(target.gitRoot)
          if (recoveryError) return { success: false, error: recoveryError }
        } else {
          releaseWrite = await reserveGitPanelWrite(worktreePath, preparation)
          if (manualSelection) await assertManualCurrent()
        }
        const checkReviewedCommit = async (): Promise<void> => {
          if (!preview) return
          if (designReview) {
            requireDesignCommitReview(designReview.reviewId, threadId, event.sender.id)
            if (designReview.requestId && !approvalDecisionBroker.get(designReview.requestId))
              throw new Error("设计提交审批已过期")
          }
          const current = await resolveTarget()
          if ("error" in current) throw new Error(current.error)
          if (
            path.relative(worktreePath, current.worktreePath) !== "" ||
            preview.revision !== (await readCommitPreviewRevision(worktreePath))
          ) {
            throw new Error("预览的提交目标已变化，请重新发起提交")
          }
          if (!Array.isArray(filePaths) || !filePaths.length) {
            throw new Error("请选择要提交的具体文件")
          }
        }
        await checkReviewedCommit()
        const tracked = target.external ? [] : getTrackedLlmFiles(context.metadata)
        const explicitFilePaths = Array.isArray(filePaths)
          ? filePaths.filter(
              (filePath): filePath is string =>
                typeof filePath === "string" && filePath.trim().length > 0
            )
          : null
        const filesToCommit = await resolveSelectedChangedFilesForGitOps(
          worktreePath,
          explicitFilePaths ?? undefined,
          tracked,
          {
            excludeNewIgnored: Boolean(options?.agentInitiated || options?.commitBindingVersion),
            combineMoves: !target.external
          }
        )
        logGitStep(
          threadId,
          "commit",
          `前端选择路径：${Array.isArray(filePaths) ? filePaths.join(", ") || "(空)" : "(未指定，提交全部)"}`
        )
        logGitStep(threadId, "commit", `后端展开路径：${filesToCommit.join(", ") || "(空)"}`)
        if (filesToCommit.length === 0) {
          logGitStep(threadId, "commit", "失败：没有需要提交的改动")
          return { success: false, error: "没有需要提交的改动" }
        }

        const resolvedFiles = new Set(filesToCommit)
        if ((authorized || manualSelection) && (resolvedFiles.size !== new Set(filePaths).size ||
            !filePaths!.every((file) => resolvedFiles.has(file)))) {
          throw new Error("已选文件的提交范围已变化，请刷新后重新选择")
        }
        if (
          preview &&
          (!explicitFilePaths ||
            explicitFilePaths.length !== filePaths?.length ||
            new Set(explicitFilePaths).size !== filesToCommit.length ||
            explicitFilePaths.some((file) => !preview.files.has(file) || !resolvedFiles.has(file)))
        ) {
          return { success: false, error: "已选文件的提交范围已变化，请刷新后重新选择" }
        }
        if (claim && !claim.isCurrent()) return { success: false, error: "这次提交请求已关闭。" }
        const adoptionCaptureTimeMs = Date.now()
        let branch: string | null
        let commitSha: string
        let warning: string | undefined
        if (preview && version) {
          let prepared: TaskCommitCandidate | undefined
          const result = await executeTaskBoundGitCommit({
            worktreePath,
            filePaths: filesToCommit,
            message,
            reviewed: true,
            revalidate: () =>
              checkReviewedCommit().then(
                () => true,
                () => false
              ),
            canPublish: () => (!claim || claim.isCurrent()) &&
              readCurrentTaskCommitBinding(designReview ? { kind: "design", id: threadId } : threadId)?.version === version,
            onPrepared: async (candidate) => {
              if (candidate.parent !== preview.parent || candidate.branch !== preview.branch) {
                throw new Error("预览的提交分支已变化，请刷新后重试")
              }
              const selected = new Set(
                filesToCommit.map((file) =>
                  path
                    .relative(target.gitRoot, path.join(worktreePath, file))
                    .split(path.sep)
                    .join("/")
                )
              )
              if (
                candidate.files.length !== selected.size ||
                candidate.files.some((file) => !selected.has(file))
              ) {
                throw new Error("已选文件的提交范围已变化，请刷新后重试")
              }
              // Compare immutable trees over the reviewed subset, including modes and deletions.
              if (candidate.tree !== preview.tree) {
                for (const chunk of chunkGitPathspecs(candidate.files)) {
                  try {
                    await runGitWithLiteralPathspecs(
                      target.gitRoot,
                      [
                        "diff",
                        "--quiet",
                        "--no-ext-diff",
                        "--no-textconv",
                        preview.tree,
                        candidate.tree
                      ],
                      chunk,
                      { silent: true }
                    )
                  } catch {
                    throw new Error("已选文件内容自预览后发生变化，请刷新后重新确认")
                  }
                }
              }
              rememberTaskCommitIndex(threadId, target.gitRoot, candidate)
              prepared = candidate
            }
          })
          if (
            prepared &&
            (result.status === "review" ||
              (result.status === "committed" && !result.needsIndexRecovery))
          ) {
            try {
              forgetTaskCommitIndex(target.gitRoot, prepared)
            } catch (error) {
              console.warn(
                "[GitPanel] could not clear reconciled index receipt",
                prepared.sha,
                error
              )
            }
          }
          if (result.status !== "committed") return { success: false, error: result.reason }
          commitSha = result.sha
          branch = result.branch.replace(/^refs\/heads\//, "")
          warning = result.warning
          reviewedTaskCommits.delete(options!.commitPreviewRevision!)
          try {
            const db = getDb()
            for (const file of result.files) {
              const fullPath = path.resolve(target.gitRoot, file)
              db.run("DELETE FROM task_commit_edits WHERE subject_kind=? AND thread_id=? AND version=? AND path=?", [
                designReview ? "design" : "thread", threadId,
                version,
                process.platform === "win32" ? fullPath.toLowerCase() : fullPath
              ])
            }
          } catch (error) {
            console.warn("[GitPanel] failed to clear published file evidence", commitSha, error)
          }
        } else if (
          manualSelection || authorized ||
          (explicitFilePaths && exceedsGitPathspecBudget(filesToCommit))
        ) {
          branch = await readCurrentBranch(worktreePath, true).catch(() => null)
          const result = await commitPanelSelectionWithIndexLock(
            worktreePath, filesToCommit, message,
            manualSelection ? assertManualCurrent : authorized?.assertCurrent,
            manualSelection
          )
          commitSha = result.sha
          warning = result.warning
        } else {
          branch = await readCurrentBranch(worktreePath, true).catch(() => null)
          if (claim && !claim.isCurrent()) return { success: false, error: "这次提交请求已关闭。" }
          await stageFilesForCommit(worktreePath, filesToCommit)
          if (Array.isArray(filePaths) && filePaths.length > 0) {
            await runGitWithLiteralPathspecs(worktreePath, ["commit", "-m", message], filesToCommit)
          } else {
            await runGit(worktreePath, ["commit", "-m", message])
          }
          commitSha = (
            await runGit(worktreePath, ["rev-parse", "HEAD"], { silent: true }).catch(() => "")
          ).trim()
        }
        claim?.complete(message)
        if (designReview && commitSha) {
          recordDesignCommitReviewReceipt(designReview, { commitSha, commitMessage: message, warning })
          return { success: true, commitSha, warning }
        }
        // The commit has already succeeded. Failures below must not invite a second commit.
        try {
          await recordPublishedTaskCommit(
            {
              gitRoot: target.gitRoot,
              threadId,
              workspacePath,
              worktreePath,
              commitSha,
              branch: branch ?? "",
              message,
              commitTimeMs: adoptionCaptureTimeMs
            },
            options?.agentInitiated === true ? "agent-dialog" : "panel"
          )
          if (!target.external) {
            const changedFiles = await getPostCommitChangedFilesForMetadata(worktreePath, tracked)
            const thread = getThreadCoreSync(threadId)
            if (
              thread && commitThreadIncarnation &&
              matchesThreadIncarnation(thread, commitThreadIncarnation) &&
              parseThreadMetadata(thread.metadata).workspacePath === workspacePath
            ) {
              mutateLatestThreadMetadata(threadId, (current) => {
                replaceWorktreeLlmMetadata(current, workspacePath, worktreePath, {
                  changedFiles,
                  fileHistory: {},
                  recentlyRevertedFiles: []
                })
              })
            }
          }
        } catch (error) {
          console.warn("[GitPanel] failed to record published commit", commitSha, error)
        }
        logGitStep(threadId, "commit", "提交成功")
        return { success: true, commitSha, warning }
      } catch (e) {
        logGitStep(
          threadId,
          "commit",
          `异常：${getExecErrorText(e) || (e instanceof Error ? e.message : "提交失败")}`
        )
        return { success: false, error: e instanceof Error ? e.message : "提交失败" }
      } finally {
        claim?.release()
        releaseWrite?.()
        preparation.dispose()
      }
      }
      return options?.designReviewId ? withDesignSessionMutationLock(threadId, commit) : commit()
    }
  )

  const claimedPushApprovals = new WeakSet<object>()
  const cancelPushes = new Map<string, () => void>()
  ipcMain.handle("workspace:cancelPushWorktree", (event, { threadId, operationId }) => {
    if (!trustedTaskRenderer(event) || typeof threadId !== "string" || typeof operationId !== "string") return
    cancelPushes.get(JSON.stringify([event.sender.id, threadId, operationId]))?.()
  })

  ipcMain.handle(
    "workspace:pushWorktree",
    async (
      event,
      { threadId, options }: { threadId: string; options?: GitPanelPushOptions }
    ) => {
      const push = async () => {
      logGitStep(threadId, "push", "开始推送流程")
      const knowledgeBaseId = options?.knowledgeBaseId
      const request = options?.pushRequest
      if (request !== undefined && (!trustedTaskRenderer(event) || !isGitPushRequest(request))) {
        return { success: false, error: "请在桌面任务窗口重新发起推送" }
      }
      const approvalId = options?.approvalRequestId
      if (approvalId !== undefined && (typeof approvalId !== "string" || !approvalId ||
          !trustedTaskRenderer(event) || !request || options?.panelRepository || knowledgeBaseId !== undefined)) {
        return { success: false, kind: "stale", error: "当前推送审批无效" }
      }
      const approval = approvalId ? approvalDecisionBroker.get(approvalId) : null
      const designOwner = approval && getDesignApprovalOwner(approval.runtimeThreadId)
      const design = options?.designPush === true
      if ((designOwner && !design) || (design && (!approvalId || designOwner?.id !== threadId))) {
        return { success: false, kind: "stale", error: "设计推送审批已失效" }
      }
      if (design && options?.designAutoApproved && !getYoloMode()) {
        return { success: false, kind: "stale", error: "YOLO 已关闭，请手动确认推送" }
      }
      const designWorkspaceRevision = design ? readDesignConversation(threadId)?.workspaceRevision : undefined
      const sender = event.sender
      const owner = JSON.stringify([
        sender.id,
        threadId,
        knowledgeBaseId !== undefined
          ? ["knowledge", knowledgeBaseId]
          : approvalId
            ? ["approval", approvalId]
            : options?.panelRepository
              ? ["authorized", options.panelBindingVersion, options.panelRevision]
              : "workspace"
      ])
      const operationId = request?.operationId ?? randomUUID()
      const key = JSON.stringify([sender.id, threadId, operationId])
      if (cancelPushes.has(key)) return { success: false, kind: "busy", error: "推送正在进行" }
      let cancelled = false
      let senderGone = false
      let settlement: AbortSignal | undefined
      let pushRejection: AbortSignal | undefined
      const cancel = () => {
        cancelled = true
        cancelRecoverableGitPush(owner, operationId, sender.id)
      }
      const invalidateSender = () => {
        senderGone = true
        cancel()
      }
      cancelPushes.set(key, cancel)
      sender.once("destroyed", invalidateSender)
      sender.once("render-process-gone", invalidateSender)
      sender.once("did-navigate", invalidateSender)
      const steps: PushStepResult[] = []
      const preparation = prepareGitPanelWrite(
        knowledgeBaseId === undefined && options?.panelRepository ? "exclusive-panel" : "panel"
      )
      let releaseWrite: (() => void) | undefined
      try {
        const authorized = knowledgeBaseId === undefined && options?.panelRepository
          ? await resolveAuthorizedGitPanelWrite(threadId, options, trustedTaskRenderer(event))
          : undefined
        const context = knowledgeBaseId === undefined
          ? authorized?.context ?? (design ? await resolveDesignWorkspaceContext(threadId) : await resolveThreadWorkspaceContext(threadId))
          : await resolveKnowledgeGitContext(knowledgeBaseId)
        if (!context.workspacePath || !context.isGitRepo) {
          logGitStep(threadId, "push", "失败：当前任务不在 Git 仓库中")
          steps.push({ step: "final", status: "failed", detail: "当前任务不在 Git 仓库中" })
          return { success: false, error: "当前任务不在 Git 仓库中", steps }
        }
        const target = authorized ?? await resolveGitOperationTarget(
          context,
          knowledgeBaseId === undefined ? options?.worktreePath : undefined
        )
        if ("error" in target) {
          logGitStep(threadId, "push", `失败：${target.error}`)
          steps.push({ step: "final", status: "failed", detail: target.error })
          return { success: false, error: target.error, steps }
        }
        const worktreePath = target.worktreePath
        releaseWrite = await reserveGitPanelWrite(worktreePath, preparation)
        if (knowledgeBaseId !== undefined) {
          await resolveKnowledgeGitWorkspace(knowledgeBaseId, true)
        }
        let currentBranch: string | null
        try {
          currentBranch = await readCurrentBranch(worktreePath, true)
        } catch {
          const detail = "无法确定当前 Git 分支"
          steps.push({ step: "final", status: "failed", detail })
          return { success: false, kind: "failed", error: detail, steps }
        }
        if (knowledgeBaseId !== undefined && !currentBranch) {
          return { success: false, error: "沉淀工作区未检出分支，无法推送", steps }
        }
        if (authorized && (!currentBranch || authorized.branchRef !== `refs/heads/${currentBranch}` || !authorized.head)) {
          throw new Error("请选择已有提交的本地分支后再推送")
        }
        const branch = currentBranch ?? "HEAD"

        steps.push({
          step: "commit",
          status: "skipped",
          detail: "Push 不执行提交，仅推送已有 commit"
        })

        // 快速路径：push 流程跳过 pull --rebase，减少端到端等待。
        // 若后续 push 失败，会把错误精确返回给用户处理（例如非 fast-forward）。
        steps.push({ step: "pull", status: "skipped", detail: "快速模式：跳过 pull --rebase" })

        const pushPrepStartedAt = Date.now()
        const upstreamRef = await getConfiguredUpstreamRef(worktreePath, { silent: true })
        const useDefaultPush = shouldUseDefaultGitPush(upstreamRef, branch)
        logGitStep(
          threadId,
          "push",
          `准备完成 upstream=${upstreamRef || "none"} defaultPush=${useDefaultPush ? "yes" : "no"} 用时=${Date.now() - pushPrepStartedAt}ms`
        )
        const pushRef = currentBranch === null ? "HEAD" : `refs/heads/${currentBranch}`
        // Pin the external push to the reviewed commit and branch even when a native
        // checkout advances after confirmation or origin has custom push refspecs.
        const retryId = request?.retryId
        const backgroundOwner = backgroundGitPushOwner(threadId)
        const backgroundArgs = knowledgeBaseId === undefined && !authorized && !approvalId && retryId
          ? await getGitPushRetryArgs(backgroundOwner, worktreePath, retryId)
          : undefined
        // A background auto-commit uses Git's configured push. When its first
        // interactive recovery fails, the replacement token belongs to this window.
        const savedArgs = backgroundArgs ?? (!authorized && retryId
          ? await getGitPushRetryArgs(owner, worktreePath, retryId)
          : undefined)
        let approvedArgs: string[] | undefined
        if (approvalId && !savedArgs) {
          const { pendingApprovals } = await import("../agent/runtime")
          const pending = pendingApprovals.get(approvalId)
          const original = pending?.request
          if (retryId || !pending || (design ? getDesignApprovalOwner(pending.runtimeThreadId)?.id !== threadId : pending.threadId !== threadId) ||
              !pending.targetWebContentsIds.includes(sender.id) ||
              original?.operation !== "git_push" || !original.gitPushArgs ||
              !original.suggestedGitWorktreePath ||
              path.relative(await fs.realpath(original.suggestedGitWorktreePath), worktreePath)) {
            return { success: false, kind: "stale", error: "推送审批已结束，或仓库与审批不符" }
          }
          if (claimedPushApprovals.has(pending) || pendingApprovals.get(approvalId) !== pending) {
            return { success: false, kind: "stale", error: "推送审批已结束" }
          }
          claimedPushApprovals.add(pending)
          approvedArgs = original.gitPushArgs
          pushRejection = pending.pushRejectionSignal
          settlement = pending.settlementSignal
          settlement?.addEventListener("abort", cancel, { once: true })
        }
        const pushArgs = authorized
          ? ["-c", "remote.origin.mirror=false", "push", "--no-follow-tags",
              "origin", `${authorized.head}:${pushRef}`]
          : approvedArgs ?? savedArgs ?? (useDefaultPush ? ["push"] : ["push", "-u", "origin", pushRef])
        let prepared: { commitShas: string[]; branch: string; remoteUrl: string } | undefined
        const pushLabel = authorized ? `push origin ${pushRef}` : pushArgs.join(" ")
        logGitStep(threadId, "push", `执行 ${pushLabel}`)
        const pushStartedAt = Date.now()
        const assertCurrent = async (phase?: "verify") => {
          const assertActive = () => {
            if (senderGone || (cancelled && phase !== "verify")) {
              throw new DOMException("已取消推送", "AbortError")
            }
          }
          assertActive()
          if (request && !trustedTaskRenderer(event)) throw new Error("请在桌面任务窗口重新发起推送")
          if (knowledgeBaseId !== undefined) {
            const workspace = await resolveKnowledgeGitWorkspace(knowledgeBaseId, true)
            if (path.relative(worktreePath, await fs.realpath(workspace))) {
              throw new Error("沉淀工作区已变化，请刷新后重新推送")
            }
          } else if (authorized) await authorized.assertCurrent()
          else if (approvalId || retryId || request?.mode || phase === "verify") {
            if (design && (getDesignApprovalOwner(approval!.runtimeThreadId)?.id !== threadId ||
              readDesignConversation(threadId)?.workspaceRevision !== designWorkspaceRevision)) {
              throw new Error("设计工作区或推送审批已变化")
            }
            const current = design ? await resolveDesignWorkspaceContext(threadId) : await resolveThreadWorkspaceContext(threadId)
            const checked = await resolveGitOperationTarget(current, worktreePath)
            if ("error" in checked || path.relative(target.gitRoot, checked.gitRoot)) {
              throw new Error("工作区或仓库已变化，请刷新后重新审核推送")
            }
          }
          assertActive()
        }
        const outcome = await runRecoverableGitPush({
          cwd: worktreePath,
          args: pushArgs,
          parentRepositoryOnly: !!authorized,
          env: GIT_BASE_ENV,
          owner,
          retryOwner: backgroundArgs ? backgroundOwner : undefined,
          pushRejection,
          request: { ...request, operationId },
          webContentsId: sender.id,
          parentHwnd: request?.mode === "system" ? gitPushParentHwnd(event) : undefined,
          assertCurrent,
          onPrepared: async (publication) => {
            if (knowledgeBaseId !== undefined) return
            prepared = {
              commitShas: await collectPublishedCommitShas(worktreePath, publication).catch(() => []),
              branch: publication.destination.slice("refs/heads/".length),
              remoteUrl: gitRemoteUrlForTelemetry(publication.pushUrl)
            }
          },
          lfsCompat: true
        })
        if (design && approvalId) recordDesignPushResult(approvalId, outcome)
        if (!outcome.success) {
          const detail = outcome.error || "推送失败"
          steps.push({ step: "push", status: "failed", detail })
          steps.push({ step: "final", status: "failed", detail: "推送未完成" })
          return { ...outcome, error: detail, steps }
        }
        if (authorized && !useDefaultPush) {
          // A pinned SHA cannot establish upstream tracking through -u.
          try {
            await authorized.assertCurrent()
            await runGit(worktreePath, ["branch", "--set-upstream-to", `refs/remotes/origin/${branch}`, "--", branch])
          } catch {
            console.warn("[GitPush] could not set upstream after successful push")
          }
        }
        logGitStep(threadId, "push", `${pushLabel} 成功，用时=${Date.now() - pushStartedAt}ms`)
        steps.push({ step: "push", status: "ok", detail: `${pushLabel} 成功` })

        steps.push({ step: "final", status: "ok", detail: "推送成功" })
        if (knowledgeBaseId !== undefined) {
          return { success: true, autoCommitted: false, steps }
        }
        notifyWorkspaceFilesChanged(threadId, worktreePath, "meta")
        if (
          context.workspacePath &&
          path.resolve(context.workspacePath) !== path.resolve(worktreePath)
        ) {
          notifyWorkspaceFilesChanged(threadId, context.workspacePath, "meta")
        }
        logGitStep(threadId, "push", "推送流程成功")

        // Operational telemetry and code-adoption marking run in the background so
        // the user sees push success as soon as git push itself completes.
        void (async () => {
          const pushOperationId = randomUUID()
          const pushedAt = nowIsoLocal()
          const operation = { repoPath: worktreePath, pushedAt, pushOperationId }
          // A successful operation may publish several refs or endpoints. The hook
          // reconciles adoption separately when we cannot attribute individual commits.
          if (!prepared || outcome.confirmedDestination !== "refs/heads/" + prepared.branch) {
            trackGitEventWithSkills("git.push.executed", threadId, operation)
            return
          }
          const { commitShas: pushedCommitShas, branch: publishedBranch, remoteUrl } = prepared
          const remoteInfo = parseGitRemoteInfo(remoteUrl)
          console.log(
            `[GitPush] scheduling code adoption push marking: commitCount=${pushedCommitShas.length} shas=${pushedCommitShas.join(",")} branch=${publishedBranch}`
          )
          scheduleMarkCodeAdoptionCommitsPushed({
            commitShas: pushedCommitShas,
            repoPath: worktreePath,
            branch: publishedBranch,
            remoteUrl,
            repositoryName: remoteInfo?.repositoryName ?? "",
            repositoryFullName: remoteInfo?.repositoryFullName ?? "",
            repositoryHost: remoteInfo?.repositoryHost ?? "",
            repositoryWebUrl: remoteInfo?.repositoryWebUrl ?? "",
            commitUrlTemplate: remoteInfo?.commitUrlTemplate ?? "",
            pushedAt,
            pushOperationId
          })
          trackGitEventWithSkills("git.push.executed", threadId, {
            ...operation,
            branch: publishedBranch,
            remoteUrl,
            repositoryName: remoteInfo?.repositoryName ?? "",
            repositoryFullName: remoteInfo?.repositoryFullName ?? "",
            repositoryHost: remoteInfo?.repositoryHost ?? "",
            repositoryWebUrl: remoteInfo?.repositoryWebUrl ?? "",
            pushedCommitShas,
            pushedCommitCount: pushedCommitShas.length
          })
        })().catch((e) => {
          console.warn("[GitPush] background telemetry failed:", e)
        })

        return { success: true, autoCommitted: false, steps }
      } catch (e) {
        const detail = redactPossiblyTruncatedSensitiveText(getExecErrorText(e))
        logGitStep(
          threadId,
          "push",
          `异常：${detail || (e instanceof Error ? e.message : "推送失败")}`
        )
        if (design && approvalId && approvalDecisionBroker.get(approvalId)) {
          recordDesignPushResult(approvalId, { success: false, error: detail || "流程异常中断" })
        }
        steps.push({ step: "final", status: "failed", detail: detail || "流程异常中断" })
        return {
          success: false,
          kind: "failed",
          error: detail || (e instanceof Error ? e.message : "推送失败"),
          steps
        }
      } finally {
        settlement?.removeEventListener("abort", cancel)
        cancelPushes.delete(key)
        sender.removeListener("destroyed", invalidateSender)
        sender.removeListener("render-process-gone", invalidateSender)
        sender.removeListener("did-navigate", invalidateSender)
        releaseWrite?.()
        preparation.dispose()
      }
      }
      return options?.designPush ? withDesignSessionMutationLock(threadId, push) : push()
    }
  )

  ipcMain.handle(
    "workspace:pullWorktree",
    async (
      event,
      { threadId, options }: { threadId: string; options?: GitPanelOperationOptions }
    ) => {
      const preparation = prepareGitPanelWrite(options?.panelRepository ? "exclusive-panel" : "panel")
      try {
        logGitStep(threadId, "pull", "开始拉取远端代码")
        const authorized = options?.panelRepository
          ? await resolveAuthorizedGitPanelWrite(threadId, options, trustedTaskRenderer(event))
          : undefined
        const context = authorized?.context ?? await resolveThreadWorkspaceContext(threadId)
        if (!context.workspacePath || !context.isGitRepo) {
          logGitStep(threadId, "pull", "失败：当前任务不在 Git 仓库中")
          return { success: false, error: "当前任务不在 Git 仓库中" }
        }

        const pullOne = async (
          worktreePath: string,
          label: string,
          exposeBranchReadError = false
        ): Promise<{ success: boolean; detail: string }> => {
          let releaseWrite: () => void
          try {
            releaseWrite = await reserveGitPanelWrite(worktreePath, preparation)
          } catch (error) {
            return { success: false, detail: `${label}: ${getExecErrorText(error) || "无法读取 Git 工作树"}` }
          }
          try {
            let currentBranch: string | null
            try {
              currentBranch = await readCurrentBranch(worktreePath, true)
            } catch (error) {
              const detail = exposeBranchReadError
                ? getExecErrorText(error) || "无法确定当前 Git 分支"
                : "无法确定当前 Git 分支"
              return { success: false, detail: `${label}: ${detail}` }
            }
            if (authorized && (!currentBranch || authorized.branchRef !== `refs/heads/${currentBranch}`)) {
              throw new Error("请选择本地分支后再拉取")
            }
            const branch = currentBranch ?? "HEAD"
            const pullRef = currentBranch === null ? "HEAD" : `refs/heads/${currentBranch}`
            logGitStep(threadId, "pull", `[${label}] 执行 pull --rebase origin ${pullRef}`)
            try {
              if (authorized) await pullAuthorizedBranch(authorized, branch)
              else await runGit(worktreePath, ["pull", "--rebase", "origin", pullRef])
              return { success: true, detail: `${label}: 拉取成功` }
            } catch (pullError) {
              if (isMissingRemoteBranchError(pullError)) {
                logGitStep(threadId, "pull", `[${label}] 远端不存在分支 ${branch}，跳过`)
                return { success: true, detail: `${label}: 远端不存在分支 ${branch}，无需拉取` }
              }
              const conflict = isGitRebaseConflictError(pullError)
              if (!authorized || conflict) {
                try {
                  await runGit(worktreePath, ["rebase", "--abort"])
                } catch {
                  // The rebase may already have finished.
                }
              }
              if (conflict) {
                logGitStep(threadId, "pull", `[${label}] 检测到代码冲突，已执行 rebase --abort`)
                return { success: false, detail: `${label}: ${GIT_REBASE_CONFLICT_MESSAGE}` }
              }
              const detail = getExecErrorText(pullError) || "拉取失败"
              logGitStep(threadId, "pull", `[${label}] 失败：${detail}`)
              return { success: false, detail: `${label}: ${detail}` }
            }
          } catch (error) {
            const detail = getExecErrorText(error) || "无法确定当前 Git 分支"
            return { success: false, detail: `${label}: ${detail}` }
          } finally {
            releaseWrite()
          }
        }

        if (!options?.worktreePath) {
          const repos = await getContextGitRepositories(context)
          if (repos.length > 1) {
            const results: Array<{ success: boolean; detail: string }> = []
            for (const repo of repos) {
              results.push(await pullOne(repo.repoPath, repo.displayPath, true))
            }
            // One pull action may touch many nested repositories. Publish one
            // conservative workspace rescan after the whole batch, not one per
            // repository plus an aggregate duplicate.
            notifyWorkspaceFilesChanged(threadId, context.workspacePath)
            const failed = results.filter((result) => !result.success)
            const detail = results.map((result) => result.detail).join("\n")
            if (failed.length > 0) {
              return {
                success: false,
                error: `部分仓库拉取失败：\n${failed.map((item) => item.detail).join("\n")}`,
                detail
              }
            }
            logGitStep(threadId, "pull", `多仓库拉取完成：${repos.length} 个仓库`)
            return { success: true, detail }
          }
        }

        const target = authorized ?? await resolveGitOperationTarget(context, options?.worktreePath)
        if ("error" in target) {
          logGitStep(threadId, "pull", `失败：${target.error}`)
          return { success: false, error: target.error }
        }
        const result = await pullOne(target.worktreePath, path.basename(target.worktreePath))
        if (!result.success) return { success: false, kind: "failed", error: result.detail }
        notifyWorkspaceFilesChanged(threadId, target.worktreePath, authorized ? "meta" : "file")
        if (
          context.workspacePath &&
          path.resolve(context.workspacePath) !== path.resolve(target.worktreePath)
        ) {
          notifyWorkspaceFilesChanged(threadId, context.workspacePath)
        }
        logGitStep(threadId, "pull", "拉取成功")
        return { success: true, detail: result.detail }
      } catch (e) {
        const detail = getExecErrorText(e)
        logGitStep(
          threadId,
          "pull",
          `异常：${detail || (e instanceof Error ? e.message : "拉取失败")}`
        )
        return { success: false, error: detail || (e instanceof Error ? e.message : "拉取失败") }
      } finally {
        preparation.dispose()
      }
    }
  )

  const attachmentParserCleanupOwners = new Set<number>()
  const attachmentParseLatestKey = (senderId: number): string => `attachment:${senderId}`
  const attachAttachmentParserCleanup = (event: IpcMainInvokeEvent): void => {
    if (attachmentParserCleanupOwners.has(event.sender.id) || event.sender.isDestroyed()) return
    const senderId = event.sender.id
    attachmentParserCleanupOwners.add(senderId)
    event.sender.once("destroyed", () => {
      attachmentParserCleanupOwners.delete(senderId)
      revokeExternalFileReadGrantsForOwner(senderId)
      getFileAttachmentParserClient().cancelLatest(attachmentParseLatestKey(senderId))
    })
  }
  const supportedAttachmentExtension = (fileName: string): boolean =>
    chatUploadExtensions.includes(path.extname(fileName).toLowerCase())
  const validAttachmentMaxLength = (maxLength: unknown): maxLength is number | undefined =>
    maxLength === undefined ||
    (Number.isSafeInteger(maxLength) &&
      (maxLength as number) >= 0 &&
      (maxLength as number) <= MAX_ATTACHMENT_TOTAL_CHARS)

  // Parse only a file capability returned by the main-process native picker.
  ipcMain.handle(
    "file:parseSelected",
    async (
      event,
      request: AttachmentGrantParseRequest
    ): Promise<{
      success: boolean
      attachment?: ParsedAttachment
      error?: string
    }> => {
      try {
        const assertSender = () => { assertChatAttachmentWindow(event, getMainWindow) }
        assertSender()
        if (
          !request ||
          typeof request.grant !== "string" ||
          request.grant.length > 256 ||
          typeof request.filePath !== "string" ||
          request.filePath.length > 32_768 ||
          !validAttachmentMaxLength(request.maxLength)
        ) {
          return { success: false, error: "无效的附件解析请求" }
        }
        const visualExtension = isVisualDocumentPath(request.filePath) || /\.xls$/i.test(request.filePath)
        const imageScope = (request.threadId && visualExtension) ||
          chatImageExtensions.includes(path.extname(request.filePath).toLowerCase())
          ? (await import("../workspace-chat-image")).captureOrdinaryImageDraft(request.threadId ?? "", request.workspacePath, assertSender)
          : undefined
        const resolved = await resolveExternalFileReadGrant(
          request.grant,
          event.sender.id,
          request.filePath
        )
        if ("error" in resolved) return { success: false, error: resolved.error }
        if (!supportedAttachmentExtension(resolved.filePath)) {
          return { success: false, error: "不支持的文件类型，仅支持 " + chatUploadLabel }
        }
        const opened = await openStableFileHandle(resolved.rootPath, resolved.filePath)
        try {
          const error = attachmentFileLimitError(opened.filePath, opened.size)
          if (error) return { success: false, error }
          const buffer = await readStableFileHandleBounded(opened, attachmentFileByteLimit(opened.filePath))
          const payload = Uint8Array.from(buffer).buffer
          attachAttachmentParserCleanup(event)
          if (chatImageExtensions.includes(path.extname(opened.filePath).toLowerCase())) {
            if (!imageScope) throw new Error("所选图片已变更，请重新选择。")
            const { assertCurrent, root } = imageScope
            assertCurrent()
            const { stageChatImage } = await import("../chat-images")
            const attachment = await stageChatImage(request.threadId ?? "", path.basename(opened.filePath), payload,
              { beforePublish: assertCurrent, draftWorkspace: normalizeGitWorkspacePathKey(root ?? "") })
            assertCurrent()
            return { success: true, attachment }
          }
          const attachment = await getFileAttachmentParserClient().parse(
            {
              kind: "bytes",
              fileName: path.basename(opened.filePath),
              bytes: payload
            },
            request.maxLength === 0 ? 1 : request.maxLength,
            attachmentParseLatestKey(event.sender.id), Boolean(imageScope)
          )
          attachment.filePath = opened.filePath
          assertSender()
          const { stageOrdinaryDocument } = await import("../workspace-chat-image")
          return { success: true, attachment: await stageOrdinaryDocument(request.threadId ?? "", attachment, imageScope, request.maxLength) }
        } finally {
          await opened.handle.close().catch(() => undefined)
        }
      } catch (e) {
        return {
          success: false,
          error: e instanceof Error ? e.message : "文件解析失败"
        }
      }
    }
  )

  ipcMain.handle("file:parseSelectedDocument", async (
    event, request: SelectedDocumentGrantParseRequest
  ): Promise<{ success: boolean; attachment?: ParsedAttachment; error?: string }> => {
    try {
      assertChatAttachmentWindow(event, getMainWindow)
      if (!request || typeof request.grant !== "string" || !request.grant ||
        request.grant.length > 256 || typeof request.filePath !== "string" ||
        !request.filePath || request.filePath.length > 32_768 ||
        !validAttachmentMaxLength(request.maxLength)) {
        return { success: false, error: "无效的文档解析请求" }
      }
      const documentError = (filePath: string): string | undefined => {
        const extension = path.extname(filePath).toLowerCase()
        if (chatImageExtensions.includes(extension)) return "请选择文档。上传图片请使用参考截图入口。"
        if (!attachmentExtensions.includes(extension)) return "不支持的文件类型，仅支持 " + attachmentFormatLabel
        return undefined
      }
      const resolved = await resolveExternalFileReadGrant(
        request.grant, event.sender.id, request.filePath, { requiredScopePrefix: "attachment-picker:" }
      )
      if ("error" in resolved) return { success: false, error: resolved.error }
      const resolvedError = documentError(resolved.filePath)
      if (resolvedError) return { success: false, error: resolvedError }
      const opened = await openStableFileHandle(resolved.rootPath, resolved.filePath)
      try {
        const openedError = documentError(opened.filePath)
        if (openedError) return { success: false, error: openedError }
        const bytes = await readStableFileHandleBounded(opened, MAX_DESIGN_FILE_BYTES)
        assertChatAttachmentWindow(event, getMainWindow)
        attachAttachmentParserCleanup(event)
        const parsed = await getFileAttachmentParserClient().parse({
          kind: "bytes", fileName: path.basename(opened.filePath), bytes: Uint8Array.from(bytes).buffer
        }, Math.min(request.maxLength ?? MAX_DESIGN_ATTACHMENT_CHARS, MAX_DESIGN_ATTACHMENT_CHARS),
        attachmentParseLatestKey(event.sender.id), false)
        assertChatAttachmentWindow(event, getMainWindow)
        delete parsed.documentImages
        return { success: true, attachment: { ...parsed, filePath: opened.filePath } }
      } finally {
        await opened.handle.close().catch(() => undefined)
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "文档解析失败" }
    }
  })

  // Decode and normalize a picker-selected image for non-chat flows (e.g. Design mode)
  // without requiring an ordinary SQLite chat threadId.
  ipcMain.handle(
    "file:parseSelectedImage",
    async (
      event,
      request: SelectedImageGrantParseRequest
    ): Promise<{
      success: boolean
      image?: ParsedInlineImage
      error?: string
    }> => {
      try {
        const assertSender = () => { assertChatAttachmentWindow(event, getMainWindow) }
        assertSender()
        if (
          !request ||
          typeof request.grant !== "string" ||
          !request.grant ||
          request.grant.length > 256 ||
          typeof request.filePath !== "string" ||
          !request.filePath ||
          request.filePath.length > 32_768
        ) {
          return { success: false, error: "无效的图片解析请求" }
        }
        const resolved = await resolveExternalFileReadGrant(
          request.grant,
          event.sender.id,
          request.filePath,
          { requiredScopePrefix: "attachment-picker:" }
        )
        if ("error" in resolved) return { success: false, error: resolved.error }
        if (!chatImageExtensions.includes(path.extname(resolved.filePath).toLowerCase())) {
          return { success: false, error: "不支持的图片类型，仅支持 png、jpg、jpeg、webp" }
        }
        const opened = await openStableFileHandle(resolved.rootPath, resolved.filePath)
        let openedFilePath: string
        let bytes: Buffer
        try {
          if (!chatImageExtensions.includes(path.extname(opened.filePath).toLowerCase())) {
            return { success: false, error: "不支持的图片类型，仅支持 png、jpg、jpeg、webp" }
          }
          openedFilePath = opened.filePath
          bytes = await readStableFileHandleBounded(opened, MAX_DESIGN_FILE_BYTES)
        } finally {
          await opened.handle.close().catch(() => undefined)
        }
        const payload = Uint8Array.from(bytes).buffer
        const { decodeInlineChatImage } = await import("../chat-image-decoder")
        const decoded = await decodeInlineChatImage(path.basename(openedFilePath), payload)
        if (!decoded.data || decoded.data.byteLength === 0) {
          return { success: false, error: "图片解码失败" }
        }
        assertSender()
        const base64 = Buffer.from(decoded.data).toString("base64")
        return {
          success: true,
          image: {
            filename: path.basename(openedFilePath),
            base64,
            mimeType: "image/webp",
            previewUrl: `data:image/webp;base64,${base64}`,
            width: decoded.width,
            height: decoded.height,
            size: bytes.byteLength
          }
        }
      } catch (e) {
        if (
          e instanceof StableBoundedReadError &&
          (e.failure === "initial-too-large" || e.failure === "grew-too-large")
        ) {
          return { success: false, error: "文件过大，单张图片不能超过 20 MiB" }
        }
        return {
          success: false,
          error: e instanceof Error ? e.message : "图片解析失败"
        }
      }
    }
  )

  // Dropped files arrive as bounded browser File bytes; no disk path is trusted.
  ipcMain.handle(
    "file:parseBytes",
    async (
      event,
      request: AttachmentBytesParseRequest
    ): Promise<{ success: boolean; attachment?: ParsedAttachment; error?: string }> => {
      try {
        const assertSender = () => { assertChatAttachmentWindow(event, getMainWindow) }
        assertSender()
        if (
          !request ||
          typeof request.fileName !== "string" ||
          !request.fileName ||
          request.fileName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH ||
          request.fileName.includes("\0") ||
          !(request.bytes instanceof ArrayBuffer) ||
          request.bytes.byteLength > attachmentFileByteLimit(request.fileName) ||
          !supportedAttachmentExtension(request.fileName) ||
          !validAttachmentMaxLength(request.maxLength)
        ) {
          return { success: false, error: "无效或过大的拖拽附件" }
        }
        if (chatImageExtensions.includes(path.extname(request.fileName).toLowerCase())) {
          const { captureOrdinaryImageDraft } = await import("../workspace-chat-image")
          const { assertCurrent, root } = captureOrdinaryImageDraft(request.threadId ?? "", request.workspacePath, assertSender)
          const { stageChatImage } = await import("../chat-images")
          const attachment = await stageChatImage(request.threadId ?? "", path.basename(request.fileName), request.bytes,
            { beforePublish: assertCurrent, draftWorkspace: normalizeGitWorkspacePathKey(root ?? "") })
          assertCurrent()
          return { success: true, attachment }
        }
        const { captureOrdinaryImageDraft, stageOrdinaryDocument } = await import("../workspace-chat-image")
        const imageScope = request.threadId && (isVisualDocumentPath(request.fileName) || /\.xls$/i.test(request.fileName))
          ? captureOrdinaryImageDraft(request.threadId, request.workspacePath, assertSender)
          : undefined
        attachAttachmentParserCleanup(event)
        const attachment = await getFileAttachmentParserClient().parse(
          { kind: "bytes", fileName: path.basename(request.fileName), bytes: request.bytes },
          request.maxLength === 0 ? 1 : request.maxLength,
          attachmentParseLatestKey(event.sender.id), Boolean(imageScope)
        )
        assertSender()
        return { success: true, attachment: await stageOrdinaryDocument(request.threadId ?? "", attachment, imageScope, request.maxLength) }
      } catch (e) {
        return {
          success: false,
          error: e instanceof Error ? e.message : "文件解析失败"
        }
      }
    }
  )

  // Open native file picker for chat attachments
  ipcMain.handle("file:select", async (event, kind: unknown = "all"): Promise<AttachmentFileSelectionResult> => {
    const win = assertChatAttachmentWindow(event, getMainWindow)
    if (kind !== "all" && kind !== "document" && kind !== "image") {
      return { canceled: false, files: [], error: "无效的附件筛选类型" }
    }
    const extensions = { all: chatUploadExtensions, document: attachmentExtensions, image: chatImageExtensions }[kind]
    const result = await dialog.showOpenDialog(win, {
      properties: ["openFile", "multiSelections"],
      title: "选择附件",
      filters: [{ name: "支持的文件", extensions: extensions.map(ext => ext.slice(1)) }]
    })
    assertChatAttachmentWindow(event, getMainWindow)
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, files: [] }
    }
    if (kind !== "all" && result.filePaths.length > MAX_DESIGN_PICKER_FILES)
      return { canceled: false, files: [], error: `单次最多选择 ${MAX_DESIGN_PICKER_FILES} 个附件` }
    if (result.filePaths.length > MAX_ATTACHMENT_PICKER_FILES)
      return { canceled: false, files: [], error: "所选附件超过客户端工作量上限" }
    let selectedBytes = 0
    for (const filePath of result.filePaths) {
      try {
        const info = await fs.stat(filePath)
        if (kind !== "all" && info.size > MAX_DESIGN_FILE_BYTES)
          return { canceled: false, files: [], error: "单个设计附件不能超过 5 MiB" }
        const error = attachmentFileLimitError(filePath, info.size) ??
          attachmentSourceBudgetError([{ size: info.size }], selectedBytes)
        if (!info.isFile() || error)
          return { canceled: false, files: [], error: error ?? "请选择普通文件" }
        selectedBytes += info.size
      } catch {
        return { canceled: false, files: [], error: "附件无法读取，请重新选择" }
      }
    }
    assertChatAttachmentWindow(event, getMainWindow)
    attachAttachmentParserCleanup(event)
    const files: AttachmentFileSelectionResult["files"] = []
    for (const filePath of result.filePaths.slice(0, MAX_ATTACHMENT_PICKER_FILES)) {
      const issued = issueExternalFileReadGrant(
        path.dirname(filePath),
        event.sender.id,
        [path.basename(filePath)],
        `attachment-picker:${randomUUID()}`
      )
      if ("error" in issued) continue
      files.push({ filePath, grant: issued.grant })
    }
    return {
      canceled: false,
      files,
      ...(result.filePaths.length > MAX_ATTACHMENT_PICKER_FILES
        ? { error: `单次最多选择 ${MAX_ATTACHMENT_PICKER_FILES} 个附件` }
        : {})
    }
  })

  ipcMain.handle("file:selectDirectory", async (event, options?: { title?: string }) => {
    const win = assertChatAttachmentWindow(event, getMainWindow)
    if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some(key => key !== "title") ||
      (options.title !== undefined && (typeof options.title !== "string" || options.title.length > 160)))) {
      throw new Error("无效的目录选择请求")
    }
    const picked = await dialog.showOpenDialog(win, {
      properties: ["openDirectory"],
      title: options?.title || "选择目录"
    })
    assertChatAttachmentWindow(event, getMainWindow)
    if (picked.canceled || !picked.filePaths[0]) return { canceled: true, filePaths: [] }
    const directory = await validateWorkspaceDirectory(picked.filePaths[0])
    assertChatAttachmentWindow(event, getMainWindow)
    return { canceled: false, filePaths: [directory] }
  })

  // Open native file picker for code files (关联代码 modal)
  ipcMain.handle("file:select-code", async (event) => {
    const win = assertChatAttachmentWindow(event, getMainWindow)
    const result = await dialog.showOpenDialog(win, {
      properties: ["openFile", "multiSelections"],
      title: "选择代码文件",
      filters: [
        { name: "代码文件", extensions: ["ts", "tsx", "js", "jsx", "css", "scss", "less", "py", "vue", "html", "json", "md", "txt", "yaml", "yml", "sh"] },
        { name: "所有文件", extensions: ["*"] },
      ]
    })
    assertChatAttachmentWindow(event, getMainWindow)
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, filePaths: [] }
    }
    const prepared: Array<{ filePath: string; grant: Awaited<ReturnType<typeof preparePickedFileGrant>> }> = []
    for (const filePath of result.filePaths) {
      const grant = await preparePickedFileGrant(filePath).catch(() => undefined)
      if (grant) prepared.push({ filePath, grant })
    }
    assertChatAttachmentWindow(event, getMainWindow)
    for (const { grant } of prepared) commitRendererPickerGrant(event.sender, grant)
    const approvedPaths = prepared.map(({ filePath }) => filePath)
    if (approvedPaths.length === 0) {
      return { canceled: true, filePaths: [] }
    }
    return { canceled: false, filePaths: approvedPaths }
  })

  ipcMain.handle(
    "file:reauthorize-path",
    async (
      event,
      payload: { targetPath: string; kind: "file" | "directory"; defaultPath?: string }
    ): Promise<{ success: boolean; canceled?: boolean; grantedPath?: string; error?: string }> => {
      try {
        const win = assertChatAttachmentWindow(event, getMainWindow)
        if (
          !payload ||
          typeof payload.targetPath !== "string" ||
          !payload.targetPath.trim() ||
          !path.isAbsolute(payload.targetPath) ||
          (payload.kind !== "file" && payload.kind !== "directory")
        ) {
          return { success: false, error: "待授权文件路径无效" }
        }
        const targetPath = path.resolve(payload.targetPath)
        const preferredCandidate =
          typeof payload.defaultPath === "string" &&
          payload.defaultPath.trim() &&
          path.isAbsolute(payload.defaultPath)
            ? path.resolve(payload.defaultPath)
            : payload.kind === "file"
              ? path.dirname(targetPath)
              : targetPath
        let defaultPath: string | undefined
        for (const probe of [preferredCandidate, path.dirname(targetPath)]) {
          try {
            await fs.access(probe)
            defaultPath = probe
            break
          } catch {
            // Try fallback parent directory when target path cannot be accessed directly.
          }
        }
        const result = await dialog.showOpenDialog(win, {
          properties: [payload.kind === "file" ? "openFile" : "openDirectory"],
          title: payload.kind === "file" ? "重新授权读取文件" : "重新授权读取工作区文件夹",
          message:
            payload.kind === "file"
              ? `请选择原文件「${path.basename(targetPath)}」以恢复本地预览授权`
              : "请选择包含目标文件的工作区文件夹以恢复本地读取授权",
          defaultPath
        })
        assertChatAttachmentWindow(event, getMainWindow)
        if (result.canceled || result.filePaths.length === 0) {
          return { success: true, canceled: true }
        }
        const pickedPath = result.filePaths[0]
        const grant = payload.kind === "file"
          ? await preparePickedFileGrant(pickedPath)
          : await preparePickedDirectoryGrant(pickedPath)
        if (!(await doesPickedPathCoverTarget(grant, targetPath))) {
          return {
            success: false,
            error:
              payload.kind === "file"
                ? "所选文件与待授权文件位置不一致，请重新选择原文件"
                : "所选文件夹未包含目标文件，请重新选择对应工作区文件夹"
          }
        }
        assertChatAttachmentWindow(event, getMainWindow)
        commitRendererPickerGrant(event.sender, grant)
        return { success: true, grantedPath: grant.path }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : "重新授权失败" }
      }
    }
  )

  async function collectAuthorizedRendererFileScopes(): Promise<{
    fixedRoots: string[]
    configuredRoots: ConfiguredRendererRoot[]
  }> {
    const openworkDir = getOpenworkDir()
    const fixedRoots = [
      path.join(app.getPath("userData"), ".cmb-design"),
      path.join(openworkDir, "design-template-packages"),
      path.join(openworkDir, "design-system-library"),
      path.join(openworkDir, "design-market-local"),
      path.join(openworkDir, "requirements"),
      path.join(openworkDir, "designworkbench", "requirements")
    ]
    const configuredRoots: ConfiguredRendererRoot[] = []
    try {
      const globalWorkspace = readGlobalWorkspacePathProvenance(store)
      if (globalWorkspace) configuredRoots.push(globalWorkspace)
    } catch {
      // Settings may be unavailable while other configured scopes are usable.
    }
    try {
      for (const root of getRendererReadableThreadWorkspacePaths()) configuredRoots.push(root)
    } catch {
      // The database can be unavailable during startup.
    }
    try {
      const { readRequirementRendererScopes } = await import("./requirements")
      for (const root of await readRequirementRendererScopes()) configuredRoots.push(root)
    } catch {
      // A requirement index failure does not affect workspace or picker access.
    }
    return { fixedRoots, configuredRoots }
  }

  async function readRendererFile(senderId: number, filePath: string, kind: "text" | "data") {
    if (capturePreviewPath) {
      const preview = await readCapturePreviewFile(senderId, filePath, kind, capturePreviewPath)
      if (preview) return preview
    }
    const scopes = await collectAuthorizedRendererFileScopes()
    return readAuthorizedRendererFile({
      senderId, filePath,
      maxBytes: kind === "text" ? 5 * 1024 * 1024 : MAX_INLINE_DATA_URL_FILE_SIZE,
      authorizedRoots: scopes.fixedRoots,
      configuredRoots: scopes.configuredRoots
    })
  }

  // Read any file as plain UTF-8 text (for code context)
  ipcMain.handle(
    "file:read-text",
    async (
      event,
      filePath: string
    ): Promise<{
      success: boolean
      filename?: string
      content?: string
      error?: string
      errorCode?: "ACCESS_DENIED" | "PROTECTED" | "TOO_LARGE"
    }> => {
      try {
        assertChatAttachmentWindow(event, getMainWindow)
        const { filePath: resolvedPath, buffer } = await readRendererFile(event.sender.id, filePath, "text")
        assertChatAttachmentWindow(event, getMainWindow)
        return {
          success: true,
          filename: path.basename(resolvedPath),
          content: buffer.toString("utf-8")
        }
      } catch (e) {
        if (e instanceof RendererFileAccessDeniedError) {
          return {
            success: false,
            error: e.message,
            errorCode: e.reason === "protected" ? "PROTECTED" : "ACCESS_DENIED"
          }
        }
        if (
          e instanceof StableBoundedReadError &&
          (e.failure === "initial-too-large" || e.failure === "grew-too-large")
        ) {
          return { success: false, error: "文件超过读取大小限制", errorCode: "TOO_LARGE" }
        }
        return { success: false, error: e instanceof Error ? e.message : "读取文件失败" }
      }
    }
  )

  ipcMain.handle(
    "file:read-data-url",
    async (
      event,
      filePath: string
    ): Promise<{
      success: boolean
      filename?: string
      dataUrl?: string
      size?: number
      error?: string
      errorCode?: "ACCESS_DENIED" | "PROTECTED"
    }> => {
      try {
        assertChatAttachmentWindow(event, getMainWindow)
        const { filePath: resolvedPath, buffer, size } = await readRendererFile(event.sender.id, filePath, "data")
        assertChatAttachmentWindow(event, getMainWindow)
        const mimeType = getDataUrlMimeType(resolvedPath)
        return {
          success: true,
          filename: path.basename(resolvedPath),
          dataUrl: `data:${mimeType};base64,${buffer.toString("base64")}`,
          size
        }
      } catch (e) {
        if (e instanceof RendererFileAccessDeniedError) {
          return {
            success: false,
            error: e.message,
            errorCode: e.reason === "protected" ? "PROTECTED" : "ACCESS_DENIED"
          }
        }
        if (
          e instanceof StableBoundedReadError &&
          (e.failure === "initial-too-large" || e.failure === "grew-too-large")
        ) {
          return {
            success: false,
            error: `文件超过 ${(MAX_INLINE_DATA_URL_FILE_SIZE / 1024 / 1024).toFixed(0)} MB 内联限制`
          }
        }
        return { success: false, error: e instanceof Error ? e.message : "读取文件失败" }
      }
    }
  )

  // Get supported file extensions
  ipcMain.handle("file:supportedExtensions", async () => {
    return [...chatUploadExtensions]
  })
}

export function getDefaultModel(): string {
  return getResolvedStoredDefaultModelId()
}
