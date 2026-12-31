/**
 * Adoption Tracker
 *
 * Captures "code generation" events from agent write/edit tools, measures
 * "adoption" outcomes at git commit time (plus a terminal `skipped_large`
 * verdict for oversize baselines), and reports both as telemetry events via
 * the existing `event-reporter` pipeline. A former 10-minute retention timer
 * was removed — its I/O fanout outweighed its signal value.
 *
 * ── Design guarantees ────────────────────────────────────
 *   1. Side-effect only for generation capture. Commit measurement returns an
 *      explicit durable-success result so hook callers can defer processed
 *      markers without changing the already-completed git commit outcome.
 *   2. Performance. Line-level hashing uses a lightweight FNV-1a 32-bit
 *      function; no new deps; no per-line crypto hashing.
 *   3. Local first. `code_gen`, `code_adopt`, and `code_test_gen` envelopes use
 *      a SQLite transactional outbox; retries reuse the exact top-level eventId.
 *   4. Only code files are tracked (whitelist + build-output blacklist).
 *
 * ── Storage layout ───────────────────────────────────────
 *   ~/.cmbcoworkagent/adoption/
 *     current.jsonl                ← append-only, rotated on size/age
 *     YYYY-MM-DDTHH-MM-SS.jsonl    ← sealed shards
 *   ~/.cmbcoworkagent/adoption-index.sqlite
 *     ├─ gen_events                ← lookup index for commit-time L3
 *     ├─ event_outbox              ← immutable durable telemetry envelopes
 *     └─ commit_jobs               ← restart-safe commit measurement queue
 *
 *   Retention: 14 days / 100 MB hard cap.
 */

import { BOT_TRACE_FIELDS, type BotTraceAttribution } from "../../shared/bots/telemetry"
import { ADOPTION_GIT_TIMEOUT_MS, backgroundGitExecutable } from "./background-git"
import { appendFile, lstat, readdir, readFile, stat, unlink, rename } from "fs/promises"
import { existsSync, mkdirSync } from "fs"
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep
} from "path"
import { createHash, randomUUID } from "crypto"
import { execFile } from "child_process"
import { promisify } from "util"
import { gzipSync, gunzipSync } from "zlib"
import {
  computeLineEntries,
  computeLineHashes,
  decodeCodeBuffer,
  fnv1a32,
  lineEntriesToTexts,
  normalizeLine,
  subtractLineEntryMultiset,
  type LineEntry
} from "./adoption-lines"
import { diffShellEdit } from "./shell-edit-diff-client"
import { getOpenworkDir } from "../storage"
import {
  TRACE_OBSERVABILITY_SCHEMA_VERSION,
  type TraceObservabilityContext
} from "../agent/trace/types"
import { ensureVersionedSkillIdentifier } from "../utils/skill-identifiers"
import { normalizeSkillSourceRefs } from "../utils/skill-source"
import { extractShellFileOps, type CommandShellSyntax, type ShellFileOp } from "../agent/exec-policy"
import type {
  LocalAdoptionLine,
  LocalGeneratedLineDetail,
  LocalGeneratedLineStatus,
  LocalGenAdoptionLines
} from "../../shared/adoption-trace-types"
import {
  buildEvent,
  getEventReporter,
  type CoworkEvent,
  type EventReportResult,
  type IEventReporter
} from "./event-reporter"
import {
  adjustCounts,
  linePositions,
  matchAddedLines,
  sourcePosition,
  setPositions,
  type OwnershipLine
} from "./adoption-line-transfer"
import { AdoptionWorktrees } from "./adoption-worktree"
import { getGitRootForPath } from "./git-repository-discovery"
import {
  loadHarnessDeployUnitSnapshot,
  parseStoredDeployUnitIds,
  resolveCodeDeployUnit,
  type HarnessDeployUnitSnapshot
} from "./harness-deploy-unit-attribution"
import {
  attributeChangeKind,
  normalizeChangeKind,
  normalizeNewRatio
} from "./change-kind-classifier"
import { getTestCodeMatchRule, type TestCodeMatchRule } from "./adoption-file-policy"
import {
  countAddedNonBlankLines,
  emptyCommitFileDiff,
  formatLineRanges,
  placeAgentLines,
  readCommitFileDiffs,
  type CommitFileDiff,
  type CommittedLineIndex
} from "./commit-file-agent-lines"
import {
  getTransferCandidates,
  hasMeasuredCommitFile,
  findTransferFiles,
  hasTransferSources,
  getOutboxEvent,
  getAdoptionPush,
  type OwnershipChanges,
  type TransferCandidate,
  cleanupAdoptionDeliveryRecords,
  closeAdoptionIndex,
  pendingGenerationRepoPaths,
  deferRepoGeneration,
  listDueGenerationRepoChecks,
  settleGenerationRepoCheck,
  GENERATION_REPO_BATCH_SIZE,
  commitAdoptionMeasurements,
  deleteAdoptLineDetailsOlderThan,
  deleteThreadActiveSkillsOlderThan,
  enqueueCommitJob,
  enqueueEventOutbox,
  enqueueEventOutboxBatch,
  findPendingGensForFile,
  hasPendingGenForFile,
  getAdoptLineDetails,
  flushAdoptionIndex,
  getCommitJob,
  getGenerationForRemoval,
  getGenRowByEventId,
  initializeAdoptionIndex,
  insertGenEventWithOutbox,
  listDueCommitJobs,
  listDueOutboxIds,
  listPendingGenPaths,
  markCommitJobProcessing,
  markCommitJobRetry,
  markOutboxDeferred,
  markOutboxDelivered,
  markOutboxFailed,
  markOutboxSending,
  resetInterruptedCommitJobs,
  resetInterruptedOutboxEvents,
  trimAdoptLineDetails,
  trimGeneratedSourceTextToByteCap,
  updateGenFilePath,
  deleteOlderThan,
  deleteMeasuredOlderThan,
  trimToRowCap,
  vacuumAdoptionIndex,
  type AdoptLineDetailsInput,
  type AdoptionFileEventWrite,
  type AdoptionMeasurementWrite,
  type CommitJobStatus,
  type CommitJobRow,
  type EventOutboxInput,
  type EventOutboxRow,
  type GenIndexRow
} from "./adoption-index"

const execFileAsync = promisify(execFile)

// ─────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────

// Longest window during which a pending gen row is still eligible to be matched
// against a future git commit. Older rows are dropped by retention. (Previously
// also doubled as the L2 timer window — L2 has been removed, this is now purely
// "how long do we keep a baseline around for commit-time attribution".)
// Bumped 7 → 14 days to catch slower-to-commit work; worst-case footprint is
// still bounded by DISK_HARD_CAP_BYTES + INDEX_MAX_ROWS, not by the window.
const GEN_ATTRIBUTION_WINDOW_MS = 14 * 24 * 60 * 60 * 1000
// Slack added to a commit's creation time when using it as an upper bound on
// eligible gen rows. Covers git's 1-second committer-time granularity (a gen
// written in the same wall-clock second as the commit must not be floored out)
// plus minor clock jitter, while staying far below the multi-second gap to any
// *subsequent* (post-commit) generation we want to exclude.
const COMMIT_ATTRIBUTION_TOLERANCE_MS = 2 * 1000
const SWEEP_INTERVAL_MS = 5 * 60 * 1000 // shard rotation / retention / VACUUM cadence
const SHARD_SIZE_LIMIT_BYTES = 10 * 1024 * 1024 // 10 MB per shard
const SHARD_MAX_AGE_MS = 30 * 60 * 1000 // rotate every 30 min
const DISK_HARD_CAP_BYTES = 100 * 1024 * 1024 // 100 MB
const MAX_LINES_FOR_MEASURE = 20000 // skip giant files (applied symmetrically at gen + measure)
// Only untraced metadata is evictable. Trace-owned attribution is execution
// state and is released when its Trace finishes, even under cache pressure.
const MAX_CONTEXT_ENTRIES = 256 // bound contexts without a live Trace owner
const STAGED_BLOB_MAX_BYTES = 8 * 1024 * 1024 // cap git show output per staged file
const LOCAL_SOURCE_TEXT_MAX_BYTES = 2 * 1024 * 1024 // per-gen local-only source payload cap
const LOCAL_PENDING_SOURCE_MAX_BYTES = 50 * 1024 * 1024
const LOCAL_ADOPT_DETAILS_MAX_BYTES = 50 * 1024 * 1024
const LOCAL_ADOPT_DETAILS_MAX_ROWS = 10000
const OUTBOX_POLL_INTERVAL_MS = 15 * 1000
const OUTBOX_BATCH_SIZE = 25
// Normal code generation can be much more frequent than commit/test events.
// Give the existing 500ms sql.js save debounce time to coalesce rapid edits
// before draining; the drain itself still verifies the snapshot is durable.
const CODE_GEN_OUTBOX_DRAIN_DELAY_MS = 750
const OUTBOX_MAX_ATTEMPTS = 10
const OUTBOX_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000
const OUTBOX_SENDING_STALE_MS = 2 * 60 * 1000
const OUTBOX_REPORT_DEADLINE_MS = 12 * 1000
const COMMIT_JOB_POLL_INTERVAL_MS = 30 * 1000
const COMMIT_JOB_BATCH_SIZE = 5
const DELIVERY_RECORD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const COMMIT_JOB_RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000] as const
// Ten upload attempts finish within one day. The event remains locally for the
// 14-day audit/cleanup window, but stale telemetry is not uploaded after day one.
const OUTBOX_RETRY_DELAYS_MS = [
  5_000,
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
  6 * 60 * 60_000,
  12 * 60 * 60_000
] as const

// sqlite index safeguards — keep the on-disk file bounded even under abuse
// Already-measured rows are kept for the full attribution window (14 days) so the
// local line-level 溯源 reader can still recover stored per-line hashes for any
// commit inside that window. (Kept aligned with GEN_ATTRIBUTION_WINDOW_MS;
// INDEX_MAX_ROWS still caps total growth.)
const INDEX_MEASURED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
// Row cap doubled (5000 → 10000) alongside the 7 → 14 day window so heavy users
// get a window that is genuinely 14 days rather than being silently truncated by
// the cap. 10000 rows is still a tiny sql.js file loaded fully into memory.
const INDEX_MAX_ROWS = 10000 // hard row cap (oldest measured dropped first)
// Sticky skill sets are keyed by thread and only matter for code a thread may
// still generate, so they outlive the gen rows by a wide margin — a thread
// resumed after a holiday must not silently lose its attribution.
const THREAD_ACTIVE_SKILLS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const INDEX_VACUUM_EVERY_N_SWEEPS = 12 // VACUUM cadence (12 × 5min = 1h)

const CODE_EXTENSIONS = new Set<string>([
  // Frontend
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "vue",
  "svelte",
  "html",
  "css",
  "scss",
  "sass",
  "less",
  // Backend
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "scala",
  "rb",
  "php",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "swift",
  "m",
  "mm",
  // Scripts & data
  "sh",
  "bash",
  "zsh",
  "sql",
  "lua",
  "r",
  "dart",
  // Markup / templates
  "proto",
  "graphql",
  "tf",
  // Config
  // NOTE: yaml/yml and .properties are intentionally NOT tracked — they are
  // config/serialization formats whose churn is mostly mechanical and would
  // distort code-adoption stats. xml stays (legitimate config code).
  "xml"
])

const EXCLUDED_PATH_SEGMENTS = [
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  "__pycache__",
  "target",
  ".venv",
  "venv",
  ".git",
  "coverage"
]

const EXCLUDED_FILENAME_PATTERNS = [
  /package-lock\.json$/i,
  /pnpm-lock\.yaml$/i,
  /yarn\.lock$/i,
  /\.min\.(js|css)$/i,
  /\.map$/i
]

// Internal Dynamic Workflow source is an orchestration artifact, not product
// code. The app explicitly keeps this tree gitignored, so counting edits to a
// persisted workflow script would permanently inflate uncommitted code.
const INTERNAL_WORKFLOW_SCRIPT_PATTERN = /(?:^|\/)\.cmbdevclaw\/workflows\/.+\.workflow\.js$/i

// ─────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────

export interface AdoptionContext extends Partial<TraceObservabilityContext> {
  botTrace?: BotTraceAttribution
  traceId?: string
  modelId?: string
  modelName?: string
  /**
   * Full list of skills the turn used. Cloud-side attribution counts each
   * entry — there is no "primary" skill concept on the client (the former
   * `primarySkill` field has been removed because it was merely `usedSkills[0]`).
   */
  usedSkills?: string[]
  /** Source refs for plugin-owned usedSkills, format: "plugin:<pluginId>/<skillIdentifier>". */
  skillSource?: string[]
  /**
   * Harness Board attribution (project-mode conversations only). Carried onto
   * the emitted code_gen/code_adopt events so the dashboard can slice adoption
   * rates by project / plugin directly, without a traceId → project join.
   */
  harnessProjectId?: string
  harnessFeatureSlug?: string
  /**
   * Harness Board workflow stage name (group-label, e.g. "Dev-代码实现") current at
   * gen time, so emitted code_gen/code_adopt events can be sliced by stage.
   * Forward-only; no raw node id.
   */
  harnessNodeName?: string
  /** Stage status at gen time (group-label's node status, e.g. 进行中/已完成). Forward-only. */
  harnessNodeStatus?: string
  harnessAdapterName?: string
  harnessAdapterVersion?: string
  /** Local-only per-turn promise; resolved before a generation is persisted. */
  harnessDeployUnitSnapshot?: Promise<HarnessDeployUnitSnapshot | null>
  harnessDeployUnitIds?: string[]
  harnessDeployUnitId?: string
}

export interface RecordGenInput {
  threadId: string
  /** `execute` marks a Bash First edit observed around an agent shell command. */
  tool: "write_file" | "edit_file" | "execute"
  /** Absolute or workspace-relative path (tracker resolves it). */
  filePath: string
  /**
   * The content that was written (write_file), one copy of the new_string
   * (edit_file), or the new-only lines of a shell edit (execute). For replaceAll
   * edits, `occurrences` expands this baseline into a repeated line-hash
   * multiset without materialising a repeated string.
   */
  generatedContent: string
  /** Optional: when provided, stepIndex is included in the gen event. */
  stepIndex?: number
  /** Optional: workspace root — used to turn absolute path into relative. */
  workspacePath?: string
  /**
   * Optional: non-blank old-only lines removed or replaced by this tool call.
   * When provided, the tracker uses this directly. write_file passes 0 here
   * because it can only create new files.
   */
  deletedLineCount?: number
  /**
   * Optional: the local `old_string` fragment being replaced by edit_file.
   * Together with `generatedContent` and `occurrences`, the tracker derives
   * matching new-only and old-only line multisets without reading the full file
   * or retaining editor buffers.
   */
  oldString?: string
  /** Optional: replacement count returned by the edit tool. Defaults to 1. */
  occurrences?: number
  /**
   * Point-in-time workflow stage captured immediately before the file mutation.
   * Presence (including explicit nulls) overrides the turn-start context so a
   * queued recordGen microtask cannot inherit a stale stage.
   */
  harnessStage?: {
    nodeName: string | null
    nodeStatus: string | null
  }
}

interface JsonlGenEntry {
  t: "gen"
  eventId: string
  threadId: string
  traceId?: string
  filePath: string
  lineCount: number
  deletedLineCount: number
  fingerprint: string
  createdAt: number
  // NOTE: lineHashes deliberately NOT stored here — sqlite index owns the BLOB.
  // Keeping JSONL lean (~200B/record) lets the 100MB cap hold far more history.
}

export interface AdoptionLineBaseline {
  generatedLineHashes: Uint32Array
  supersededLineHashes: Uint32Array
  generatedLineTexts: string[]
  rawGeneratedLineCount: number
}

export interface AdoptionLineMeasureResult {
  generatedLineCount: number
  effectiveGeneratedLineCount: number
  adoptedLineCount: number
}

// ─────────────────────────────────────────────────────────
// Module state
// ─────────────────────────────────────────────────────────

let initialized = false
let sweepTimer: NodeJS.Timeout | null = null
let outboxTimer: NodeJS.Timeout | null = null
let codeGenOutboxDrainTimer: NodeJS.Timeout | null = null
let commitJobTimer: NodeJS.Timeout | null = null
let sweepCount = 0
let currentShardPath: string | null = null
let currentShardSize = 0
let currentShardStartMs = 0

/**
 * Serialises JSONL appends so concurrent callers never race on `currentShardSize`.
 * The chain always resolves (errors are swallowed) so one failure does not block
 * subsequent writes.
 */
let appendChain: Promise<unknown> = Promise.resolve()

/** Accepted recordGen calls that have not finished their asynchronous git/JSONL/index work. */
const inFlightRecordGenTasks = new Set<Promise<void>>()
let shellFileOpTail: Promise<void> | undefined
const pendingShellMoves = new Map<Promise<void>, () => ShellFileOp[]>()
const pendingGenerationPaths = new Map<Promise<void>, { absPath: string; createdAt: number }>()
const generationTailByPath = new Map<string, Promise<void>>()
let pendingShellBytes = 0
let pendingShellCount = 0

/** In-flight measurement dedup keyed by absolute file path. */
const inFlightFileMeasurements = new Set<string>()

let outboxDrainPromise: Promise<void> | null = null
let outboxLifecycleGeneration = 0
let outboxLifecycleController = new AbortController()
let commitJobDrainPromise: Promise<void> | null = null
const inFlightCommitJobs = new Map<string, Promise<boolean>>()

/** Untraced metadata is a bounded cache; running Trace state must not be evicted. */
const threadContexts = new Map<string, AdoptionContext>()
/** Released by TraceCollector.finish(), guarded by traceId for continuations. */
const traceOwnedContexts = new Map<string, AdoptionContext>()

type GenIndexObservabilityColumns = Pick<
  GenIndexRow,
  | "observability_schema_version"
  | "trace_kind"
  | "execution_mode"
  | "root_trace_id"
  | "root_thread_id"
  | "parent_trace_id"
  | "parent_thread_id"
  | "parent_span_id"
  | "link_type"
  | "subagent_kind"
  | "subagent_run_id"
  | "subagent_thread_id"
  | "handoff_action"
  | "handoff_source_agent"
  | "handoff_target_agent"
  | "coordinator_worker_id"
  | "coordinator_worker_turn"
  | "coordinator_worker_role"
  | "coordinator_worker_workload"
  | "workflow_run_id"
  | "workflow_agent_index"
  | "workflow_phase"
  | "workflow_agent_label"
  | "bot_trace_json"
>

type AdoptionObservabilityEventProperties = Partial<BotTraceAttribution> & {
  observabilitySchemaVersion?: number
  traceKind?: string
  executionMode?: string
  rootTraceId?: string | null
  rootThreadId?: string | null
  parentTraceId?: string | null
  parentThreadId?: string | null
  parentSpanId?: string | null
  linkType?: string | null
  subagentKind?: string | null
  subagentRunId?: string | null
  subagentThreadId?: string | null
  handoffAction?: string | null
  handoffSourceAgent?: string | null
  handoffTargetAgent?: string | null
  coordinatorWorkerId?: string | null
  coordinatorWorkerTurn?: number | null
  coordinatorWorkerRole?: string | null
  coordinatorWorkerWorkload?: string | null
  workflowRunId?: string | null
  workflowAgentIndex?: number | null
  workflowPhase?: string | null
  workflowAgentLabel?: string | null
}

// ─────────────────────────────────────────────────────────
// Paths
// ─────────────────────────────────────────────────────────

function getAdoptionDir(): string {
  const dir = join(getOpenworkDir(), "adoption")
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function getCurrentShardPath(): string {
  return join(getAdoptionDir(), "current.jsonl")
}

function generateSealedShardName(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").replace(/Z$/, "")
  return join(getAdoptionDir(), `${ts}.jsonl`)
}

// ─────────────────────────────────────────────────────────
// File-type filtering
// ─────────────────────────────────────────────────────────

export function isCodeFile(filePath: string): boolean {
  if (!filePath) return false
  const ext = extname(filePath).slice(1).toLowerCase()
  if (!CODE_EXTENSIONS.has(ext)) return false

  const normalized = filePath.replace(/\\/g, "/").toLowerCase()
  if (INTERNAL_WORKFLOW_SCRIPT_PATTERN.test(normalized)) return false
  // Segment-level match so root-relative paths like "node_modules/foo/x.ts" are
  // also excluded (the earlier substring check only caught paths with a leading "/").
  const segments = normalized.split("/").filter(Boolean)
  for (const seg of EXCLUDED_PATH_SEGMENTS) {
    if (segments.includes(seg)) return false
  }
  for (const re of EXCLUDED_FILENAME_PATTERNS) {
    if (re.test(normalized)) return false
  }
  return true
}

// ─────────────────────────────────────────────────────────
const adoptionWorktrees = new AdoptionWorktrees()

// ─────────────────────────────────────────────────────────
// Line hashing (FNV-1a 32-bit) + normalisation
// ─────────────────────────────────────────────────────────

/** `computeLineHashes` plus the physical line number of every hashed line. */
function computeCommittedLineIndex(content: string): CommittedLineIndex {
  const lines = content.split(/\r?\n/)
  const lineNumbers: number[] = []
  const hashes: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const norm = normalizeLine(lines[i])
    if (norm.length === 0) continue
    lineNumbers.push(i + 1)
    hashes.push(fnv1a32(norm))
  }
  return {
    lineNumbers: Uint32Array.from(lineNumbers),
    hashes: Uint32Array.from(hashes),
    totalLines: lines.length
  }
}

function hasReplacedFragment<T extends Pick<RecordGenInput, "tool" | "oldString">>(
  input: T
): input is T & { oldString: string } {
  return input.tool !== "write_file" && typeof input.oldString === "string"
}

function getGenerationOccurrenceCount(input: Pick<RecordGenInput, "tool" | "occurrences">): number {
  if (input.tool !== "edit_file") return 1
  if (typeof input.occurrences !== "number" || !Number.isFinite(input.occurrences)) return 1
  const occurrences = Math.floor(input.occurrences)
  // edit_file reports 0 for the empty-file insertion special case; the new
  // string still appears once in the generated baseline.
  return occurrences > 0 ? occurrences : 1
}

export interface NetLineChangeCounts {
  generatedLineCount: number
  deletedLineCount: number
}

/**
 * Count new-only and old-only non-blank lines as multisets, without expanding
 * replaceAll occurrences into a potentially huge baseline. An old-only line is
 * a deletion or replacement, so equal-size rewrites remain visible instead of
 * looking like pure additions.
 */
export function countNetLineChanges(
  input: Pick<RecordGenInput, "tool" | "generatedContent" | "oldString" | "occurrences">
): NetLineChangeCounts {
  const generatedCounts = buildLineHashCounts(computeLineHashes(input.generatedContent))
  const generationOccurrences = getGenerationOccurrenceCount(input)

  if (!hasReplacedFragment(input)) {
    let generatedLineCount = 0
    for (const count of generatedCounts.values()) {
      generatedLineCount += count * generationOccurrences
    }
    return { generatedLineCount, deletedLineCount: 0 }
  }

  const oldCounts = buildLineHashCounts(computeLineHashes(input.oldString))
  const deletionOccurrences = getDeletionOccurrenceCount(input)
  let generatedLineCount = 0
  let deletedLineCount = 0
  for (const [hash, count] of generatedCounts) {
    const generated = count * generationOccurrences
    const old = (oldCounts.get(hash) ?? 0) * deletionOccurrences
    generatedLineCount += Math.max(0, generated - old)
    deletedLineCount += Math.max(0, old - generated)
  }
  for (const [hash, count] of oldCounts) {
    if (generatedCounts.has(hash)) continue
    deletedLineCount += count * deletionOccurrences
  }
  return { generatedLineCount, deletedLineCount }
}

/** Backward-compatible projection used by existing oversize-count callers/tests. */
export function countNetGeneratedLines(
  input: Pick<RecordGenInput, "tool" | "generatedContent" | "oldString" | "occurrences">
): number {
  return countNetLineChanges(input).generatedLineCount
}

function repeatLineEntries(entries: LineEntry[], occurrences: number): LineEntry[] {
  if (occurrences <= 1) return entries
  const repeated: LineEntry[] = []
  for (let i = 0; i < occurrences; i++) repeated.push(...entries)
  return repeated
}

function lineEntriesToHashes(entries: LineEntry[]): Uint32Array {
  return new Uint32Array(entries.map((entry) => entry.hash))
}

export function buildAdoptionLineBaseline(
  input: Pick<RecordGenInput, "tool" | "generatedContent" | "oldString" | "occurrences">
): AdoptionLineBaseline {
  const generationOccurrences = getGenerationOccurrenceCount(input)
  const rawGeneratedLineEntries = repeatLineEntries(
    computeLineEntries(input.generatedContent),
    generationOccurrences
  )
  if (!hasReplacedFragment(input)) {
    return {
      generatedLineHashes: lineEntriesToHashes(rawGeneratedLineEntries),
      supersededLineHashes: new Uint32Array(0),
      generatedLineTexts: lineEntriesToTexts(rawGeneratedLineEntries),
      rawGeneratedLineCount: rawGeneratedLineEntries.length
    }
  }

  const oldLineEntries = repeatLineEntries(
    computeLineEntries(input.oldString),
    getDeletionOccurrenceCount(input)
  )
  const generatedLineEntries = subtractLineEntryMultiset(rawGeneratedLineEntries, oldLineEntries)
  const supersededLineEntries = subtractLineEntryMultiset(oldLineEntries, rawGeneratedLineEntries)
  return {
    generatedLineHashes: lineEntriesToHashes(generatedLineEntries),
    supersededLineHashes: lineEntriesToHashes(supersededLineEntries),
    generatedLineTexts: lineEntriesToTexts(generatedLineEntries),
    rawGeneratedLineCount: rawGeneratedLineEntries.length
  }
}

function packLineHashes(hashes: Uint32Array): Uint8Array {
  return new Uint8Array(hashes.buffer, hashes.byteOffset, hashes.byteLength)
}

function unpackLineHashes(bytes: Uint8Array): Uint32Array {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return new Uint32Array(copy.buffer)
}

function shouldStoreLocalSourceText(): boolean {
  return process.env.CMB_ADOPTION_STORE_CODE !== "false"
}

function packLocalJson(value: unknown): Uint8Array | null {
  if (!shouldStoreLocalSourceText()) return null
  try {
    const json = JSON.stringify(value)
    if (Buffer.byteLength(json, "utf-8") > LOCAL_SOURCE_TEXT_MAX_BYTES) return null
    return gzipSync(Buffer.from(json, "utf-8"))
  } catch {
    return null
  }
}

function unpackLocalJson<T>(bytes: Uint8Array | null | undefined): T | null {
  if (!bytes) return null
  try {
    const json = gunzipSync(Buffer.from(bytes), {
      maxOutputLength: LOCAL_SOURCE_TEXT_MAX_BYTES
    }).toString("utf-8")
    return JSON.parse(json) as T
  } catch {
    return null
  }
}

function packLocalLineTexts(lines: string[]): Uint8Array | null {
  if (lines.length === 0) return null
  return packLocalJson(lines)
}

function unpackLocalLineTexts(bytes: Uint8Array | null | undefined): string[] | null {
  const value = unpackLocalJson<unknown>(bytes)
  if (!Array.isArray(value)) return null
  const lines = value.filter((line): line is string => typeof line === "string")
  return lines.length === value.length ? lines : null
}

function contentFingerprint(content: string): string {
  // Cheap whole-content 32-bit fingerprint (not cryptographic — just a quick diff hint).
  return fnv1a32(content).toString(16).padStart(8, "0")
}

function generationFingerprint(content: string, occurrences: number): string {
  if (occurrences <= 1) return contentFingerprint(content)
  // Avoid materialising repeated content; include the repeat count so replaceAll
  // baselines don't share a fingerprint with a single replacement.
  return contentFingerprint(`${occurrences}\0${content}`)
}

function getDeletionOccurrenceCount(input: Pick<RecordGenInput, "occurrences">): number {
  if (typeof input.occurrences !== "number" || !Number.isFinite(input.occurrences)) return 1
  return Math.max(0, Math.floor(input.occurrences))
}

function resolveDeletedLineCount(input: RecordGenInput, detectedLineCount: number): number {
  if (typeof input.deletedLineCount === "number" && Number.isFinite(input.deletedLineCount)) {
    return Math.max(0, Math.floor(input.deletedLineCount))
  }
  return Math.max(0, Math.floor(detectedLineCount))
}

function normalizeUsedSkills(skills: unknown): string[] {
  if (!Array.isArray(skills)) return []

  const normalized = new Set<string>()
  for (const skill of skills) {
    if (typeof skill !== "string") continue
    const identifier = ensureVersionedSkillIdentifier(skill)
    if (identifier) normalized.add(identifier)
  }
  return Array.from(normalized)
}

function parseStoredSkills(value: string | null): string[] {
  if (!value) return []
  try {
    return normalizeUsedSkills(JSON.parse(value) as unknown)
  } catch {
    return []
  }
}

function parseStoredSkillSource(value: string | null, usedSkills: string[]): string[] {
  if (!value) return []
  try {
    return normalizeSkillSourceRefs(JSON.parse(value) as unknown, usedSkills)
  } catch {
    return []
  }
}

function toOutboxEvent(event: CoworkEvent, createdAt = Date.now()): EventOutboxInput {
  return {
    eventId: event.eventId,
    eventName: event.eventName,
    payloadJson: JSON.stringify(event),
    createdAt
  }
}

function retryDelayMs(
  attemptsBeforeCurrentAttempt: number,
  retryAfterMs?: number,
  delays: readonly number[] = COMMIT_JOB_RETRY_DELAYS_MS
): number {
  const fallback = delays[Math.min(attemptsBeforeCurrentAttempt, delays.length - 1)]
  const safeRetryAfterMs =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
      ? Math.min(OUTBOX_RETRY_WINDOW_MS, Math.max(0, Math.ceil(retryAfterMs)))
      : 0
  return Math.max(fallback, safeRetryAfterMs)
}

function nextOutboxAttemptAt(row: EventOutboxRow, delayMs: number, now = Date.now()): number {
  const retryDeadline = row.created_at + OUTBOX_RETRY_WINDOW_MS
  const safeDelayMs = Number.isFinite(delayMs)
    ? Math.min(OUTBOX_RETRY_WINDOW_MS, Math.max(0, Math.ceil(delayMs)))
    : 0
  return Math.min(retryDeadline, now + safeDelayMs)
}

// ─────────────────────────────────────────────────────────
// Context (set by TraceCollector during agent lifecycle)
// ─────────────────────────────────────────────────────────

function hasObservabilityContext(ctx: AdoptionContext): boolean {
  return Boolean(
    ctx.traceId ||
    ctx.observabilitySchemaVersion ||
    ctx.traceKind ||
    ctx.executionMode ||
    ctx.rootTraceId ||
    ctx.parentTraceId ||
    ctx.subagentKind ||
    ctx.workflowRunId ||
    ctx.coordinatorWorkerId
  )
}

// Only the existing trace identifiers may cross the telemetry boundary. Never derive
// them from the current thread at commit time: it may have changed ownership.
function botAttribution(value: unknown): Partial<BotTraceAttribution> {
  if (!value || typeof value !== "object") return {}
  const source = value as Record<string, unknown>
  if (typeof source.botId !== "string" || !source.botId) return {}
  return Object.fromEntries(BOT_TRACE_FIELDS.flatMap(key =>
    typeof source[key] === "string" && source[key] ? [[key, source[key]]] : []
  ))
}

function storedBotAttribution(row: GenIndexRow): Partial<BotTraceAttribution> {
  if (!row.bot_trace_json) return {}
  try { return botAttribution(JSON.parse(row.bot_trace_json)) }
  catch { return {} }
}

function buildObservabilityEventProperties(
  ctx: AdoptionContext,
  threadId: string | null | undefined
): AdoptionObservabilityEventProperties {
  // Even without a trace context (evicted entry, write outside a traced run),
  // a known threadId must still yield rootThreadId: dashboard aggregations key
  // on properties.rootThreadId and ES terms aggs silently drop docs missing it.
  if (!hasObservabilityContext(ctx) && !threadId && !ctx.botTrace) return {}
  return {
    ...botAttribution(ctx.botTrace),
    observabilitySchemaVersion:
      ctx.observabilitySchemaVersion ?? TRACE_OBSERVABILITY_SCHEMA_VERSION,
    traceKind: ctx.traceKind ?? "root",
    executionMode: ctx.executionMode ?? "normal",
    rootTraceId: ctx.rootTraceId ?? ctx.traceId ?? null,
    rootThreadId: ctx.rootThreadId ?? threadId ?? null,
    parentTraceId: ctx.parentTraceId ?? null,
    parentThreadId: ctx.parentThreadId ?? null,
    parentSpanId: ctx.parentSpanId ?? null,
    linkType: ctx.linkType ?? null,
    subagentKind: ctx.subagentKind ?? null,
    subagentRunId: ctx.subagentRunId ?? null,
    subagentThreadId: ctx.subagentThreadId ?? null,
    handoffAction: ctx.handoffAction ?? null,
    handoffSourceAgent: ctx.handoffSourceAgent ?? null,
    handoffTargetAgent: ctx.handoffTargetAgent ?? null,
    coordinatorWorkerId: ctx.coordinatorWorkerId ?? null,
    coordinatorWorkerTurn: ctx.coordinatorWorkerTurn ?? null,
    coordinatorWorkerRole: ctx.coordinatorWorkerRole ?? null,
    coordinatorWorkerWorkload: ctx.coordinatorWorkerWorkload ?? null,
    workflowRunId: ctx.workflowRunId ?? null,
    workflowAgentIndex: ctx.workflowAgentIndex ?? null,
    workflowPhase: ctx.workflowPhase ?? null,
    workflowAgentLabel: ctx.workflowAgentLabel ?? null
  }
}

function buildGenIndexObservabilityColumns(
  ctx: AdoptionContext,
  threadId: string | null | undefined
): GenIndexObservabilityColumns {
  const props = buildObservabilityEventProperties(ctx, threadId)
  return {
    bot_trace_json: ctx.botTrace ? JSON.stringify(botAttribution(ctx.botTrace)) : null,
    observability_schema_version: props.observabilitySchemaVersion ?? null,
    trace_kind: props.traceKind ?? null,
    execution_mode: props.executionMode ?? null,
    root_trace_id: props.rootTraceId ?? null,
    root_thread_id: props.rootThreadId ?? null,
    parent_trace_id: props.parentTraceId ?? null,
    parent_thread_id: props.parentThreadId ?? null,
    parent_span_id: props.parentSpanId ?? null,
    link_type: props.linkType ?? null,
    subagent_kind: props.subagentKind ?? null,
    subagent_run_id: props.subagentRunId ?? null,
    subagent_thread_id: props.subagentThreadId ?? null,
    handoff_action: props.handoffAction ?? null,
    handoff_source_agent: props.handoffSourceAgent ?? null,
    handoff_target_agent: props.handoffTargetAgent ?? null,
    coordinator_worker_id: props.coordinatorWorkerId ?? null,
    coordinator_worker_turn: props.coordinatorWorkerTurn ?? null,
    coordinator_worker_role: props.coordinatorWorkerRole ?? null,
    coordinator_worker_workload: props.coordinatorWorkerWorkload ?? null,
    workflow_run_id: props.workflowRunId ?? null,
    workflow_agent_index: props.workflowAgentIndex ?? null,
    workflow_phase: props.workflowPhase ?? null,
    workflow_agent_label: props.workflowAgentLabel ?? null
  }
}

function hasPendingObservabilityContext(pending: GenIndexRow): boolean {
  return Boolean(
    pending.trace_id ||
    pending.observability_schema_version ||
    pending.trace_kind ||
    pending.execution_mode ||
    pending.root_trace_id ||
    pending.parent_trace_id ||
    pending.subagent_kind ||
    pending.workflow_run_id ||
    pending.coordinator_worker_id
  )
}

function buildPendingObservabilityEventProperties(
  pending: GenIndexRow
): AdoptionObservabilityEventProperties {
  // Same rootThreadId guarantee as buildObservabilityEventProperties: adopt
  // events from gens recorded without a trace context must stay aggregable.
  if (!hasPendingObservabilityContext(pending) && !pending.thread_id && !pending.bot_trace_json) return {}
  return {
    ...storedBotAttribution(pending),
    observabilitySchemaVersion:
      pending.observability_schema_version ?? TRACE_OBSERVABILITY_SCHEMA_VERSION,
    traceKind: pending.trace_kind ?? "root",
    executionMode: pending.execution_mode ?? "normal",
    rootTraceId: pending.root_trace_id ?? pending.trace_id ?? null,
    rootThreadId: pending.root_thread_id ?? pending.thread_id ?? null,
    parentTraceId: pending.parent_trace_id ?? null,
    parentThreadId: pending.parent_thread_id ?? null,
    parentSpanId: pending.parent_span_id ?? null,
    linkType: pending.link_type ?? null,
    subagentKind: pending.subagent_kind ?? null,
    subagentRunId: pending.subagent_run_id ?? null,
    subagentThreadId: pending.subagent_thread_id ?? null,
    handoffAction: pending.handoff_action ?? null,
    handoffSourceAgent: pending.handoff_source_agent ?? null,
    handoffTargetAgent: pending.handoff_target_agent ?? null,
    coordinatorWorkerId: pending.coordinator_worker_id ?? null,
    coordinatorWorkerTurn: pending.coordinator_worker_turn ?? null,
    coordinatorWorkerRole: pending.coordinator_worker_role ?? null,
    coordinatorWorkerWorkload: pending.coordinator_worker_workload ?? null,
    workflowRunId: pending.workflow_run_id ?? null,
    workflowAgentIndex: pending.workflow_agent_index ?? null,
    workflowPhase: pending.workflow_phase ?? null,
    workflowAgentLabel: pending.workflow_agent_label ?? null
  }
}

export function setAdoptionContext(threadId: string, ctx: AdoptionContext): void {
  if (!threadId) return
  // Skill inheritance is captured once at task startup. Evicting a live
  // context silently loses that snapshot until the child reads its own Skill,
  // giving otherwise identical Workflow children different attribution.
  // Keep live execution state for its owner's lifetime, not a FIFO cache's.
  // Merge so a later Skill update doesn't wipe the model or Trace linkage.
  const merged = { ...getContext(threadId), ...ctx }
  if (merged.traceId) {
    traceOwnedContexts.set(threadId, merged)
    threadContexts.delete(threadId)
    return
  }
  traceOwnedContexts.delete(threadId)
  // Evict oldest if size cap would be exceeded (Map preserves insertion order).
  if (!threadContexts.has(threadId) && threadContexts.size >= MAX_CONTEXT_ENTRIES) {
    const oldest = threadContexts.keys().next().value
    if (oldest !== undefined) threadContexts.delete(oldest)
  }
  threadContexts.set(threadId, merged)
}

/** Apply a late asynchronous enrichment only while the originating trace still owns the thread. */
export function patchAdoptionContextForTrace(
  threadId: string,
  expectedTraceId: string,
  ctx: AdoptionContext
): boolean {
  const prior = getContext(threadId)
  if (prior.traceId !== expectedTraceId) return false
  setAdoptionContext(threadId, ctx)
  return true
}

/** When finishing the owning trace, snapshot the same Skill attribution used by code_gen. */
export function clearAdoptionContext(
  threadId: string,
  expectedTraceId?: string
): boolean | undefined {
  const context = getContext(threadId)
  if (expectedTraceId && context.traceId !== expectedTraceId) return
  threadContexts.delete(threadId)
  traceOwnedContexts.delete(threadId)
  return expectedTraceId && context.usedSkills !== undefined
    ? normalizeUsedSkills(context.usedSkills).length > 0
    : undefined
}

function getContext(threadId: string): AdoptionContext {
  return traceOwnedContexts.get(threadId) ?? threadContexts.get(threadId) ?? {}
}

function snapshotContext(threadId: string): AdoptionContext {
  const ctx = getContext(threadId)
  return {
    ...ctx,
    ...(ctx.botTrace ? { botTrace: { ...ctx.botTrace } } : {}),
    ...(ctx.usedSkills ? { usedSkills: [...ctx.usedSkills] } : {}),
    ...(ctx.skillSource ? { skillSource: [...ctx.skillSource] } : {})
  }
}

function trackGeneration(
  task: Promise<void>,
  input: Pick<RecordGenInput, "filePath" | "workspacePath">,
  createdAt: number
): void {
  const absPath = input.workspacePath
    ? resolvePath(input.workspacePath, input.filePath)
    : resolvePath(input.filePath)
  inFlightRecordGenTasks.add(task)
  pendingGenerationPaths.set(task, { absPath, createdAt })
  generationTailByPath.set(absPath, task)
  void task.then(() => {
    inFlightRecordGenTasks.delete(task)
    pendingGenerationPaths.delete(task)
    if (generationTailByPath.get(absPath) === task) generationTailByPath.delete(absPath)
  })
}

function previousGeneration(
  input: Pick<RecordGenInput, "filePath" | "workspacePath">
): Promise<void> | undefined {
  return generationTailByPath.get(
    input.workspacePath
      ? resolvePath(input.workspacePath, input.filePath)
      : resolvePath(input.filePath)
  )
}

// ─────────────────────────────────────────────────────────
// Shard rotation / retention
// ─────────────────────────────────────────────────────────

async function maybeRotateShard(): Promise<void> {
  const shardPath = getCurrentShardPath()
  if (!existsSync(shardPath)) return

  const shouldRotateBySize = currentShardSize >= SHARD_SIZE_LIMIT_BYTES
  const shouldRotateByAge = Date.now() - currentShardStartMs >= SHARD_MAX_AGE_MS

  if (!shouldRotateBySize && !shouldRotateByAge) return

  try {
    const sealed = generateSealedShardName()
    await rename(shardPath, sealed)
    currentShardPath = null
    currentShardSize = 0
    currentShardStartMs = 0
  } catch (e) {
    console.warn("[AdoptionTracker] rotate failed:", e)
  }
}

async function enforceRetention(): Promise<void> {
  const dir = getAdoptionDir()
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return
  }

  const cutoff = Date.now() - GEN_ATTRIBUTION_WINDOW_MS
  interface ShardStat {
    name: string
    mtimeMs: number
    size: number
  }
  const shards: ShardStat[] = []

  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue
    if (name === "current.jsonl") continue
    try {
      const st = await stat(join(dir, name))
      shards.push({ name, mtimeMs: st.mtimeMs, size: st.size })
    } catch {
      // ignore
    }
  }

  // Age-based deletion
  for (const s of shards) {
    if (s.mtimeMs < cutoff) {
      try {
        await unlink(join(dir, s.name))
      } catch {
        // ignore
      }
    }
  }

  // Size-based deletion (keep newest until under cap)
  const remaining = shards.filter((s) => s.mtimeMs >= cutoff)
  let total = remaining.reduce((acc, s) => acc + s.size, 0)
  if (total > DISK_HARD_CAP_BYTES) {
    remaining.sort((a, b) => a.mtimeMs - b.mtimeMs) // oldest first
    for (const s of remaining) {
      if (total <= DISK_HARD_CAP_BYTES) break
      try {
        await unlink(join(dir, s.name))
        total -= s.size
      } catch {
        // ignore
      }
    }
  }

  // ── Index-side retention guards ─────────────────────────
  // 1. Drop any row older than the 14-day window (safety net; normally empty).
  try {
    deleteOlderThan(cutoff)
  } catch {
    // ignore
  }
  // 2. Drop measured rows more aggressively — once measured they have no
  //    further use for pending lookups.
  try {
    deleteMeasuredOlderThan(Date.now() - INDEX_MEASURED_RETENTION_MS)
  } catch {
    // ignore
  }
  // 3. Drop local-only generated source details on the same 14-day trace window.
  try {
    deleteAdoptLineDetailsOlderThan(Date.now() - INDEX_MEASURED_RETENTION_MS)
  } catch {
    // ignore
  }
  // 4. Keep the two local-only source payload pools within a shared 100 MB budget.
  try {
    trimGeneratedSourceTextToByteCap(LOCAL_PENDING_SOURCE_MAX_BYTES)
    trimAdoptLineDetails(LOCAL_ADOPT_DETAILS_MAX_ROWS, LOCAL_ADOPT_DETAILS_MAX_BYTES)
  } catch {
    // ignore
  }
  // 5. Drop sticky skill sets for threads nobody has touched in a long while.
  //    Kept on its own, much longer window than the gen rows: this set has to
  //    survive a thread being resumed after a holiday, and a row is only a few
  //    hundred bytes.
  try {
    deleteThreadActiveSkillsOlderThan(Date.now() - THREAD_ACTIVE_SKILLS_RETENTION_MS)
  } catch {
    // ignore
  }
  // 6. Belt-and-suspenders row cap — protects against a single-day generation
  //    spree blowing up the sqlite file.
  try {
    trimToRowCap(INDEX_MAX_ROWS)
  } catch {
    // ignore
  }
}

// ─────────────────────────────────────────────────────────
// JSONL writer
// ─────────────────────────────────────────────────────────

function appendJsonl(entry: unknown): Promise<{ shardFile: string; offset: number }> {
  // Serialise every append through appendChain so two concurrent callers cannot
  // both read `currentShardSize` before either has bumped it — the offsets we
  // hand back to the sqlite index would otherwise alias.
  const task = appendChain.then(() => doAppendJsonl(entry))
  appendChain = task.catch(() => undefined)
  return task
}

async function doAppendJsonl(entry: unknown): Promise<{ shardFile: string; offset: number }> {
  const shardPath = getCurrentShardPath()
  if (currentShardPath !== shardPath) {
    currentShardPath = shardPath
    currentShardSize = existsSync(shardPath) ? (await stat(shardPath)).size : 0
    if (currentShardSize === 0) currentShardStartMs = Date.now()
  }
  const line = JSON.stringify(entry) + "\n"
  const offset = currentShardSize
  await appendFile(shardPath, line, "utf-8")
  currentShardSize += Buffer.byteLength(line, "utf-8")
  // Size / age rotation is checked on next sweep — avoid fs stat on hot path.
  return { shardFile: shardPath, offset }
}

// ─────────────────────────────────────────────────────────
// Public API — side-effect only
// ─────────────────────────────────────────────────────────

/**
 * Called by LocalSandbox after a successful write_file / edit_file.
 * Never throws; never blocks the caller (returns synchronously).
 */
export function recordGen(input: RecordGenInput): void {
  if (!initialized) {
    console.warn("[AdoptionTracker] recordGen skipped — tracker not initialized")
    return
  }
  console.log(
    `[AdoptionTracker] recordGen: tool=${input.tool} file=${input.filePath} threadId=${input.threadId}`
  )
  const context = snapshotContext(input.threadId)
  const createdAt = Date.now()
  const previous = previousGeneration(input)
  const task = new Promise<void>((resolveTask) => {
    queueMicrotask(() => {
      void (previous ?? Promise.resolve())
        .then(() => doRecordGen(input, context, createdAt))
        .catch((e) => {
          console.warn("[AdoptionTracker] recordGen unexpected error:", e)
        })
        .finally(resolveTask)
    })
  })
  trackGeneration(task, input, createdAt)
}

export interface RecordShellEditInput {
  threadId: string
  /** Absolute path of the changed code file. */
  filePath: string
  /** Raw bytes are decoded like committed blobs, so non-UTF-8 files hash alike. */
  beforeContent: Buffer | string
  afterContent: Buffer | string
  workspacePath?: string
  harnessStage?: RecordGenInput["harnessStage"]
  harnessStagePromise?: Promise<RecordGenInput["harnessStage"]>
}

/**
 * Called by LocalSandbox when an agent shell command changed a code file
 * (Bash First). Only the changed lines are recorded, so a small edit to a
 * large file stays below MAX_LINES_FOR_MEASURE. Decoding and diffing large
 * files runs in a worker thread. Never rejects.
 */
export function recordShellEdit(input: RecordShellEditInput): Promise<void> {
  if (!initialized) return Promise.resolve()
  const bytes = Buffer.byteLength(input.beforeContent) + Buffer.byteLength(input.afterContent)
  if (pendingShellCount >= 64 || pendingShellBytes + bytes > 32 * 1024 * 1024) {
    console.warn("[AdoptionTracker] shell edit skipped: pending byte/task budget exceeded", {
      filePath: input.filePath,
      bytes
    })
    return Promise.resolve()
  }
  const context = snapshotContext(input.threadId)
  const createdAt = Date.now()
  const lifecycle = outboxLifecycleGeneration
  const previous = previousGeneration(input)
  pendingShellCount++
  pendingShellBytes += bytes
  const task = (async () => {
    // Register ownership/time before the tool returns; defer CPU work until
    // the next event-loop turn. A later trace/commit must not steal attribution.
    await previous
    await new Promise<void>((resolve) => setImmediate(resolve))
    let stageTimer: NodeJS.Timeout | undefined
    try {
      const stage = input.harnessStagePromise
        ? Promise.race([
            input.harnessStagePromise,
            new Promise<undefined>((resolve) => {
              stageTimer = setTimeout(() => resolve(undefined), 2000)
            })
          ])
        : Promise.resolve(input.harnessStage)
      const [fragments, harnessStage] = await Promise.all([
        diffShellEdit(input.beforeContent, input.afterContent),
        stage
      ])
      if (!fragments || !initialized || lifecycle !== outboxLifecycleGeneration) return
      await doRecordGen(
        {
          threadId: input.threadId,
          tool: "execute",
          filePath: input.filePath,
          ...fragments,
          workspacePath: input.workspacePath,
          ...(harnessStage ? { harnessStage } : {})
        },
        context,
        createdAt
      )
    } finally {
      if (stageTimer) clearTimeout(stageTimer)
    }
  })()
    .catch((e) => {
      console.warn("[AdoptionTracker] shell edit not recorded:", input.filePath, e)
    })
    .finally(() => {
      pendingShellCount--
      pendingShellBytes -= bytes
    })
  trackGeneration(task, input, createdAt)
  return task
}

async function waitForPendingGenerationWrites(): Promise<void> {
  while (inFlightRecordGenTasks.size > 0 || shellFileOpTail) {
    await Promise.all([...inFlightRecordGenTasks, shellFileOpTail])
  }
}

export const waitForAdoptionRecordGenIdleForTest = waitForPendingGenerationWrites

/** Join the existing bounded Electron quit cleanup without delaying individual writes. */
export async function shutdownAdoptionTrackerAfterWrites(): Promise<void> {
  await waitForPendingGenerationWrites()
  shutdownAdoptionTracker()
}

function buildCodeGenerationProperties(args: {
  eventId: string
  input: RecordGenInput
  absPath: string
  relPath: string
  lineCount: number
  deletedLineCount: number
  createdAt: number
  ctx: AdoptionContext
  usedSkills: string[]
  skillSource: string[]
  testMatchRule?: TestCodeMatchRule
}): Record<string, unknown> {
  const {
    eventId,
    input,
    absPath,
    relPath,
    lineCount,
    deletedLineCount,
    createdAt,
    ctx,
    usedSkills,
    skillSource,
    testMatchRule
  } = args
  // Bucketing for the 研发效能 panel: 新增 (绿地) vs 存量迭代 (棕地). Derived here
  // from counts this function already has, and mirrored onto the commit-time
  // `code_adopt` event so ES can slice adoption rates without a two-step join.
  const { newRatio, changeKind } = attributeChangeKind(lineCount, deletedLineCount)
  return {
    schemaVersion: 1,
    eventId,
    threadId: input.threadId,
    traceId: ctx.traceId,
    stepIndex: input.stepIndex,
    tool: input.tool,
    language: extname(absPath).slice(1).toLowerCase() || null,
    lineCount,
    deletedLineCount,
    // Explicitly mapped as `double` in ES. Do not reuse the legacy `newRatio`
    // field: its first 0/1 value can make dynamic mapping lock it to `long`.
    netNewRatio: newRatio,
    changeKind,
    usedSkills,
    ...(skillSource.length > 0 ? { skillSource } : {}),
    modelId: ctx.modelId ?? null,
    modelName: ctx.modelName ?? null,
    harnessProjectId: ctx.harnessProjectId ?? null,
    harnessFeatureSlug: ctx.harnessFeatureSlug ?? null,
    harnessNodeName: ctx.harnessNodeName ?? null,
    harnessNodeStatus: ctx.harnessNodeStatus ?? null,
    harnessAdapterName: ctx.harnessAdapterName ?? null,
    harnessAdapterVersion: ctx.harnessAdapterVersion ?? null,
    ...(ctx.harnessDeployUnitIds ? { harnessDeployUnitIds: ctx.harnessDeployUnitIds } : {}),
    ...(ctx.harnessDeployUnitId ? { harnessDeployUnitId: ctx.harnessDeployUnitId } : {}),
    ...buildObservabilityEventProperties(ctx, input.threadId),
    ...(testMatchRule ? { testMatchRule } : {}),
    // note: filePath / content / fingerprint intentionally withheld
    createdAt: new Date(createdAt).toISOString(),
    relativeHint: relPath.split("/").slice(-1)[0]
  }
}

function enqueueTestCodeGeneration(
  properties: Record<string, unknown>,
  createdAt: number,
  pendingRepoPath?: string
): boolean {
  const event = buildEvent("code_test_gen", "code_adoption", properties)
  const envelope = toOutboxEvent(event, createdAt)
  if (pendingRepoPath) return deferRepoGeneration(pendingRepoPath, [envelope])
  if (!enqueueEventOutbox(envelope)) {
    console.warn(
      `[AdoptionTracker] failed to persist code_test_gen event for genEventId=${String(properties.eventId ?? "unknown")}`
    )
    return false
  }
  scheduleOutboxDrain()
  return true
}

async function doRecordGen(
  input: RecordGenInput,
  turnContext = snapshotContext(input.threadId),
  recordedAt = Date.now()
): Promise<void> {
  try {
    if (!isCodeFile(input.filePath)) {
      console.log(`[AdoptionTracker] recordGen skip — not a code file: ${input.filePath}`)
      return
    }

    // Snapshot attribution context *before* any await. Between the await on
    // appendJsonl below and our subsequent use of ctx, TraceCollector.finish()
    // can run and clearAdoptionContext(threadId) — which would zero out the
    // skill/model/trace fields on both the cloud event and the sqlite row,
    // and in turn strip skill attribution from the downstream code_adopt.
    const ctx: AdoptionContext = input.harnessStage
      ? {
          ...turnContext,
          harnessNodeName: input.harnessStage.nodeName ?? undefined,
          harnessNodeStatus: input.harnessStage.nodeStatus ?? undefined
        }
      : { ...turnContext }

    const absPath = input.workspacePath
      ? resolvePath(input.workspacePath, input.filePath)
      : resolvePath(input.filePath)

    if (ctx.harnessProjectId && ctx.harnessFeatureSlug) {
      const snapshot = await (ctx.harnessDeployUnitSnapshot ??
        loadHarnessDeployUnitSnapshot(ctx.harnessProjectId, ctx.harnessFeatureSlug))
      ctx.harnessDeployUnitIds = snapshot?.ids
      ctx.harnessDeployUnitId = resolveCodeDeployUnit(snapshot, absPath)
    }

    const membership = await adoptionWorktrees.check(absPath)
    const pendingRepoPath = membership === "unknown" ? absPath : undefined
    if (membership === "outside") {
      console.log(`[AdoptionTracker] recordGen skip — not in a git work tree: ${input.filePath}`)
      return
    }

    const relPath = input.workspacePath
      ? relative(input.workspacePath, absPath).replace(/\\/g, "/")
      : absPath.replace(/\\/g, "/")
    const testMatchRule = getTestCodeMatchRule(relPath)

    // ── Cheap upper-bound line count check (skip hashing for giant baselines) ──
    // Counts every physical line incl. blanks — non-blank count can only be ≤ this.
    // If this already exceeds the cap, we short-circuit: emit L1 + terminal
    // `skipped_large` adopt event and skip hashing / JSONL / sqlite entirely.
    const generationOccurrences = getGenerationOccurrenceCount(input)
    const rawLineCount = input.generatedContent.split(/\r?\n/).length * generationOccurrences
    const rawOldLineCount =
      typeof input.oldString === "string"
        ? input.oldString.split(/\r?\n/).length * getDeletionOccurrenceCount(input)
        : 0
    const eventId = `g_${randomUUID()}`
    const createdAt = recordedAt

    if (Math.max(rawLineCount, rawOldLineCount) > MAX_LINES_FOR_MEASURE) {
      const lineChanges = countNetLineChanges(input)
      emitSkippedLargeAtGen({
        eventId,
        input,
        absPath,
        relPath,
        lineCount: lineChanges.generatedLineCount,
        deletedLineCount: resolveDeletedLineCount(input, lineChanges.deletedLineCount),
        createdAt,
        ctx,
        testMatchRule,
        pendingRepoPath
      })
      return
    }

    const baseline = buildAdoptionLineBaseline(input)

    // Keep the measured baseline guard explicit too, so the persisted row never
    // exceeds the commit-time comparison cap.
    if (
      Math.max(baseline.generatedLineHashes.length, baseline.supersededLineHashes.length) >
      MAX_LINES_FOR_MEASURE
    ) {
      emitSkippedLargeAtGen({
        eventId,
        input,
        absPath,
        relPath,
        lineCount: baseline.generatedLineHashes.length,
        deletedLineCount: resolveDeletedLineCount(input, baseline.supersededLineHashes.length),
        createdAt,
        ctx,
        testMatchRule,
        pendingRepoPath
      })
      return
    }

    const hashes = baseline.generatedLineHashes
    const oldLineHashes = baseline.supersededLineHashes
    if (hashes.length === 0 && oldLineHashes.length === 0) {
      console.log(`[AdoptionTracker] recordGen skip — empty after normalization: ${input.filePath}`)
      return
    }
    // `hashes` is the net-new baseline. For edit_file this removes unchanged
    // oldString context from generatedContent, while `oldLineHashes` keeps only
    // the old-only lines that should supersede earlier agent generations.
    const reportedLineCount = hashes.length

    // ── JSONL record ────────────────────────────────────
    // The old-only baseline counts both outright deletions and replaced lines.
    // Reusing it here keeps classification consistent with adoption supersession
    // and avoids another scan of the edit fragment.
    const deletedLineCount = resolveDeletedLineCount(input, oldLineHashes.length)
    // 新增/存量 bucket for the 研发效能 panel. Computed once here so the sqlite row
    // and the cloud `code_gen` event can never disagree.
    const changeAttribution = attributeChangeKind(reportedLineCount, deletedLineCount)
    const usedSkills = normalizeUsedSkills(ctx.usedSkills)
    const skillSource = normalizeSkillSourceRefs(ctx.skillSource, usedSkills)
    const generationProperties = buildCodeGenerationProperties({
      eventId,
      input,
      absPath,
      relPath,
      lineCount: reportedLineCount,
      deletedLineCount,
      createdAt,
      ctx,
      usedSkills,
      skillSource,
      ...(testMatchRule ? { testMatchRule } : {})
    })

    // Test code is intentionally a separate analytics stream. It never enters
    // gen_events, so commit measurement cannot turn it into a standard
    // code_adopt or add it to the existing adoption-rate numerator/denominator.
    if (testMatchRule) {
      const persisted = enqueueTestCodeGeneration(generationProperties, createdAt, pendingRepoPath)
      console.log(
        `[AdoptionTracker] recordTestGen ${persisted ? (pendingRepoPath ? "awaiting work tree" : "OK") : "FAILED"}: eventId=${eventId} file=${relPath} lineCount=${reportedLineCount} deletedLineCount=${deletedLineCount} matchRule=${testMatchRule} threadId=${input.threadId} traceId=${ctx.traceId ?? "none"}`
      )
      return
    }

    const fingerprint = generationFingerprint(input.generatedContent, generationOccurrences)
    const jsonlEntry: JsonlGenEntry = {
      t: "gen",
      eventId,
      threadId: input.threadId,
      traceId: ctx.traceId,
      filePath: absPath,
      lineCount: reportedLineCount,
      deletedLineCount,
      fingerprint,
      createdAt
    }
    const { shardFile, offset } = await appendJsonl(jsonlEntry)

    // ── Index row ───────────────────────────────────────
    // Persist attribution columns so the commit-time `code_adopt` event can
    // carry them too (ES can then slice adoption rates by skill / model / trace
    // directly, without a two-step join against code_gen). Using the snapshot
    // taken before the await — see the top of this function.
    const observabilityColumns = buildGenIndexObservabilityColumns(ctx, input.threadId)
    const generationEvent = buildEvent("code_gen", "code_adoption", generationProperties)
    const indexed = insertGenEventWithOutbox(
      {
        event_id: eventId,
        file_path: absPath,
        content_fingerprint: fingerprint,
        shard_file: shardFile,
        shard_offset: offset,
        line_hashes: packLineHashes(hashes),
        old_line_hashes: oldLineHashes.length > 0 ? packLineHashes(oldLineHashes) : null,
        generated_lines_blob: packLocalLineTexts(baseline.generatedLineTexts),
        created_at: createdAt,
        measured: 0,
        tool: input.tool,
        used_skills: usedSkills.length > 0 ? JSON.stringify(usedSkills) : null,
        skill_source: skillSource.length > 0 ? JSON.stringify(skillSource) : null,
        thread_id: input.threadId || null,
        trace_id: ctx.traceId ?? null,
        model_id: ctx.modelId ?? null,
        model_name: ctx.modelName ?? null,
        harness_project_id: ctx.harnessProjectId ?? null,
        harness_feature_slug: ctx.harnessFeatureSlug ?? null,
        harness_node_name: ctx.harnessNodeName ?? null,
        harness_node_status: ctx.harnessNodeStatus ?? null,
        harness_adapter_name: ctx.harnessAdapterName ?? null,
        harness_adapter_version: ctx.harnessAdapterVersion ?? null,
        harness_deploy_unit_id: ctx.harnessDeployUnitId ?? null,
        harness_deploy_unit_ids: ctx.harnessDeployUnitIds
          ? JSON.stringify(ctx.harnessDeployUnitIds)
          : null,
        // Persisted so the commit-time `code_adopt` event can carry the bucket
        // without re-deriving it from a diff that has since moved on.
        new_ratio: changeAttribution.newRatio,
        change_kind: changeAttribution.changeKind,
        ...observabilityColumns
      },
      toOutboxEvent(generationEvent, createdAt),
      pendingRepoPath
    )
    if (!indexed) {
      console.warn(
        `[AdoptionTracker] code_gen suppressed — generation baseline was not indexed: eventId=${eventId} file=${relPath}`
      )
      return
    }
    trimGeneratedSourceTextToByteCap(LOCAL_PENDING_SOURCE_MAX_BYTES)

    // Let rapid write/edit calls share the existing debounced sql.js export.
    // The outbox drain performs a final durability check before network I/O.
    scheduleBatchedCodeGenOutboxDrain()
    console.log(
      `[AdoptionTracker] recordGen ${pendingRepoPath ? "awaiting work tree" : "OK"}: eventId=${eventId} file=${relPath} lineCount=${reportedLineCount} rawHashes=${baseline.rawGeneratedLineCount} supersededHashes=${oldLineHashes.length} deletedLineCount=${deletedLineCount} threadId=${input.threadId} traceId=${ctx.traceId ?? "none"}`
    )
  } catch (e) {
    console.warn("[AdoptionTracker] doRecordGen failed:", e)
  }
}

/**
 * Emit the L1 `code_gen` + a terminal `code_adopt(skipped_large)` pair for a
 * generation whose baseline exceeded `MAX_LINES_FOR_MEASURE`. Skips JSONL and
 * sqlite index so we do not blow up local storage with giant BLOBs. Oversize
 * test code emits only its durable `code_test_gen` metadata event.
 */
function emitSkippedLargeAtGen(args: {
  eventId: string
  input: RecordGenInput
  absPath: string
  relPath: string
  lineCount: number
  deletedLineCount: number
  createdAt: number
  /** Attribution snapshot taken before any await — see doRecordGen. */
  ctx: AdoptionContext
  testMatchRule: TestCodeMatchRule | null
  pendingRepoPath?: string
}): void {
  const { pendingRepoPath } = args
  const {
    eventId,
    input,
    absPath,
    relPath,
    lineCount,
    deletedLineCount,
    createdAt,
    ctx,
    testMatchRule
  } = args
  const changeAttribution = attributeChangeKind(lineCount, deletedLineCount)
  const usedSkills = normalizeUsedSkills(ctx.usedSkills)
  const observabilityProps = buildObservabilityEventProperties(ctx, input.threadId)
  const skillSource = normalizeSkillSourceRefs(ctx.skillSource, usedSkills)
  const generationProperties = buildCodeGenerationProperties({
    eventId,
    input,
    absPath,
    relPath,
    lineCount,
    deletedLineCount,
    createdAt,
    ctx,
    usedSkills,
    skillSource,
    ...(testMatchRule ? { testMatchRule } : {})
  })

  if (testMatchRule) {
    const persisted = enqueueTestCodeGeneration(generationProperties, createdAt, pendingRepoPath)
    console.log(
      `[AdoptionTracker] recordTestGen ${persisted ? (pendingRepoPath ? "awaiting work tree" : "OK") : "FAILED"}: eventId=${eventId} file=${relPath} lineCount=${lineCount} deletedLineCount=${deletedLineCount} matchRule=${testMatchRule} oversize=true threadId=${input.threadId} traceId=${ctx.traceId ?? "none"}`
    )
    return
  }

  const generationEvent = buildEvent("code_gen", "code_adoption", generationProperties)

  // Terminal L2/L3 equivalent — no persisted per-line baseline, so persist
  // skipped_large immediately. The complete envelope (including its top-level
  // eventId) is immutable in the outbox and reused for every retry.
  const adoptEvent = buildEvent("code_adopt", "code_adoption", {
    schemaVersion: 1,
    eventId: `a_${randomUUID()}`,
    genEventId: eventId,
    threadId: input.threadId,
    traceId: ctx.traceId ?? null,
    verdict: "skipped_large",
    generatedLineCount: lineCount,
    effectiveGeneratedLineCount: lineCount,
    adoptedLineCount: null,
    measureSource: "gen_oversize",
    measureLatencyMs: 0,
    generatedAt: new Date(createdAt).toISOString(),
    measuredAt: new Date(createdAt).toISOString(),
    commitSha: null,
    // Mirror the attribution fields attached by the normal commit path, so
    // ES can aggregate adoption rates (including the skipped_large bucket)
    // uniformly — otherwise these rows look like they have no skill.
    usedSkills,
    ...(skillSource.length > 0 ? { skillSource } : {}),
    modelId: ctx.modelId ?? null,
    modelName: ctx.modelName ?? null,
    harnessProjectId: ctx.harnessProjectId ?? null,
    harnessFeatureSlug: ctx.harnessFeatureSlug ?? null,
    harnessNodeName: ctx.harnessNodeName ?? null,
    harnessNodeStatus: ctx.harnessNodeStatus ?? null,
    harnessAdapterName: ctx.harnessAdapterName ?? null,
    harnessAdapterVersion: ctx.harnessAdapterVersion ?? null,
    ...(ctx.harnessDeployUnitIds ? { harnessDeployUnitIds: ctx.harnessDeployUnitIds } : {}),
    ...(ctx.harnessDeployUnitId ? { harnessDeployUnitId: ctx.harnessDeployUnitId } : {}),
    netNewRatio: changeAttribution.newRatio,
    changeKind: changeAttribution.changeKind,
    ...observabilityProps
  })
  const events = [toOutboxEvent(generationEvent, createdAt), toOutboxEvent(adoptEvent, createdAt)]
  if (
    pendingRepoPath
      ? deferRepoGeneration(pendingRepoPath, events)
      : enqueueEventOutboxBatch(events, false)
  ) {
    scheduleBatchedCodeGenOutboxDrain()
  } else {
    console.warn(
      `[AdoptionTracker] failed to persist oversize code_gen/code_adopt pair for genEventId=${eventId}`
    )
  }
}

interface MeasureOpts {
  /** Callers may supply the already-read content to avoid a readFile round trip. */
  currentContent?: string | Buffer
  commitSha?: string
  /**
   * Commit creation time (epoch ms). Used as an inclusive upper bound (plus a
   * small tolerance) on eligible gen rows so generations made *after* this
   * commit are never attributed to it. Critical for out-of-order re-measures
   * (commit reconciler / hook sync) that run long after the commit, when newer
   * uncommitted gens for the same file may exist. Omit to disable the bound.
   */
  commitTimeMs?: number
  /**
   * When true, short-circuit to `verdict: deleted` without reading the worktree
   * or comparing hashes. Used by the commit path for files staged as deletions.
   */
  stagedDeleted?: boolean
  /** Git root the commit belongs to; `code_commit_file.filePath` is relative to it. */
  repoRoot?: string
  /**
   * This file's slice of the commit diff, used only to place agent lines. Null
   * or absent when git could not provide it; counts never depend on it.
   */
  fileDiff?: CommitFileDiff | null
}

/** One file's terminal adoption writes, plus its `code_commit_file` rollup when it has one. */
interface FileMeasurement {
  writes: AdoptionMeasurementWrite[]
  fileEvent?: AdoptionFileEventWrite
}

/** Sums over the `code_adopt` events one file emits for one commit. */
interface CommitFileRollup {
  generatedLineCount: number
  effectiveGeneratedLineCount: number
  adoptedLineCount: number
  genEventIds: string[]
  bot?: Partial<BotTraceAttribution>
}

function mergeFileAttribution(target: Partial<BotTraceAttribution>, source: Partial<BotTraceAttribution>) {
  const sameBot = target.botId && target.botId === source.botId
  for (const key of BOT_TRACE_FIELDS) {
    if (!sameBot || target[key] !== source[key]) delete target[key]
  }
}

function addToCommitFileRollup(
  rollup: CommitFileRollup,
  pending: GenIndexRow,
  counts: { generated: number; effective: number; adopted: number | null }
): void {
  // Mirrors the dashboard's per-commit sums, which skip adopt events without
  // an adoptedLineCount (skipped_large), so the two always agree.
  if (counts.adopted === null) return
  rollup.generatedLineCount += counts.generated
  rollup.effectiveGeneratedLineCount += counts.effective
  rollup.adoptedLineCount += counts.adopted
  // A file can contain changes from different tasks or even different Bots.
  // Only retain fields shared by all sources, keeping per-generation credit intact.
  if (!rollup.genEventIds.length) rollup.bot = storedBotAttribution(pending)
  else if (rollup.bot) mergeFileAttribution(rollup.bot, storedBotAttribution(pending))
  rollup.genEventIds.push(pending.event_id)
}

/** Hash → how many copies of that line the measurement consumed as adopted. */
function consumedHashCounts(
  before: Map<number, number>,
  after: Map<number, number>
): Map<number, number> {
  const consumed = new Map<number, number>()
  for (const [hash, count] of before) {
    const used = count - (after.get(hash) ?? 0)
    if (used > 0) consumed.set(hash, used)
  }
  return consumed
}

/**
 * Build the `code_commit_file` event: one file of one commit, its agent line
 * count (the same sums as its `code_adopt` events) and where those lines sit
 * in the committed file. Placement never changes a count.
 */
function buildCommitFileEvent(args: {
  commitSha: string
  absPath: string
  relPath: string
  rollup: CommitFileRollup
  committedLines: CommittedLineIndex | null
  adoptedCounts: Map<number, number>
  fileDiff: CommitFileDiff | null
  measuredAt: number
}): CoworkEvent {
  const { commitSha, absPath, relPath, rollup, committedLines, adoptedCounts, measuredAt } = args
  // A binary-looking diff carries no line numbers; treat it like a missing diff.
  const fileDiff = args.fileDiff && !args.fileDiff.binary ? args.fileDiff : null
  const placement = committedLines
    ? placeAgentLines(committedLines, adoptedCounts, fileDiff ? fileDiff.addedRanges : null)
    : { lineNumbers: [], outsideDiff: fileDiff ? 0 : null }
  const { ranges, truncated } = formatLineRanges(placement.lineNumbers)
  const addedNonBlankLineCount = !fileDiff
    ? null
    : committedLines
      ? countAddedNonBlankLines(committedLines, fileDiff.addedRanges)
      : 0
  return buildEvent("code_commit_file", "code_adoption", {
    ...rollup.bot,
    schemaVersion: 1,
    commitSha,
    filePath: relPath,
    language: extname(absPath).slice(1).toLowerCase() || null,
    fileDeleted: committedLines === null,
    agentLineCount: rollup.adoptedLineCount,
    agentLineRanges: ranges,
    agentLineRangesTruncated: truncated,
    lineMapping: fileDiff ? "diff" : "file_order",
    agentLineCountOutsideDiff: placement.outsideDiff,
    generatedLineCount: rollup.generatedLineCount,
    effectiveGeneratedLineCount: rollup.effectiveGeneratedLineCount,
    addedLineCount: fileDiff?.addedLineCount ?? null,
    addedNonBlankLineCount,
    deletedLineCount: fileDiff?.deletedLineCount ?? null,
    genEventIds: rollup.genEventIds,
    measuredAt: new Date(measuredAt).toISOString()
  })
}

/** Repository-relative path with `/` separators, or null when `absPath` is outside `repoRoot`. */
function toRepoRelativePath(repoRoot: string, absPath: string): string | null {
  const rel = relative(resolvePath(repoRoot), absPath)
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return rel.replace(/\\/g, "/")
}

/**
 * Inclusive upper bound on eligible gen `created_at`, derived from a commit's
 * creation time plus tolerance. Returns undefined when no commit time is known
 * (preserving the legacy "no upper bound" behaviour).
 */
function resolveMaxGenCreatedAt(commitTimeMs?: number): number | undefined {
  if (typeof commitTimeMs !== "number" || !Number.isFinite(commitTimeMs)) return undefined
  return commitTimeMs + COMMIT_ATTRIBUTION_TOLERANCE_MS
}

/** Why a pending generation was voided (effective/adopted = 0). Carried on the
 *  `superseded` code_adopt purely so the 溯源 view can explain the 0. */
export type SupersedeReason =
  | "same_path_rewrite" // a newer write_file recreated the file at the same path
  | "agent_rm" // the agent deleted the file (rm / git rm) before it was committed

/**
 * Build a terminal `superseded` code_adopt that voids an older generation:
 * effective/adopted = 0, so the discarded draft stops inflating the
 * adoption-rate denominator, while still emitting an adopt event so the gen is
 * not later miscounted as "generated but never committed" by the
 * uncommitted-analysis anti-join.
 *
 * Two triggers share this primitive (`reason` distinguishes them for display):
 *   - `same_path_rewrite`: a newer write_file recreated the file from scratch
 *     (write_file only succeeds on a non-existent path), so none of the older
 *     draft's lines survived. Inferred at commit time. `measureSource =
 *     git_commit`, carries the commit's sha.
 *   - `agent_rm`: the agent deleted the file before it was ever committed.
 *     Driven in real time by shell-op monitoring. `measureSource =
 *     agent_file_op`, no commit (commitSha = null).
 */
async function buildSupersededAdoptionWrite(
  pending: GenIndexRow,
  generatedLineCount: number,
  commitSha: string | null,
  reason: SupersedeReason,
  measureSource: "git_commit" | "agent_file_op" = "git_commit",
  localTraceRelPath: string | null = null
): Promise<AdoptionMeasurementWrite> {
  const adoptEventId = `a_${randomUUID()}`
  const measuredAt = Date.now()
  await appendJsonl({
    t: "adopt",
    eventId: adoptEventId,
    genEventId: pending.event_id,
    verdict: "superseded",
    reason,
    generatedLineCount,
    effectiveGeneratedLineCount: 0,
    adoptedLineCount: 0,
    measureSource,
    measuredAt,
    commitSha
  })

  const usedSkills = parseStoredSkills(pending.used_skills)
  const skillSource = parseStoredSkillSource(pending.skill_source, usedSkills)
  const observabilityProps = buildPendingObservabilityEventProperties(pending)

  const event = buildEvent("code_adopt", "code_adoption", {
    schemaVersion: 1,
    eventId: adoptEventId,
    genEventId: pending.event_id,
    threadId: pending.thread_id ?? null,
    traceId: pending.trace_id ?? null,
    verdict: "superseded",
    reason,
    generatedLineCount,
    effectiveGeneratedLineCount: 0,
    adoptedLineCount: 0,
    measureSource,
    measureLatencyMs: measuredAt - pending.created_at,
    generatedAt: new Date(pending.created_at).toISOString(),
    measuredAt: new Date(measuredAt).toISOString(),
    commitSha,
    usedSkills,
    ...(skillSource.length > 0 ? { skillSource } : {}),
    modelId: pending.model_id ?? null,
    modelName: pending.model_name ?? null,
    harnessProjectId: pending.harness_project_id ?? null,
    harnessFeatureSlug: pending.harness_feature_slug ?? null,
    harnessNodeName: pending.harness_node_name ?? null,
    harnessNodeStatus: pending.harness_node_status ?? null,
    harnessAdapterName: pending.harness_adapter_name ?? null,
    harnessAdapterVersion: pending.harness_adapter_version ?? null,
    harnessDeployUnitIds: parseStoredDeployUnitIds(pending.harness_deploy_unit_ids),
    harnessDeployUnitId: pending.harness_deploy_unit_id ?? undefined,
    ...observabilityProps
  })

  console.log(
    `[AdoptionTracker] measure verdict=superseded reason=${reason} genEventId=${pending.event_id} generatedLines=${generatedLineCount} commitSha=${commitSha ?? "none"}`
  )
  // Agent cleanup has no commit to attach line details to.
  const details = commitSha
    ? buildLocalAdoptLineDetailsRow({
        commitSha,
        pending,
        details: buildLocalGeneratedLineDetails(
          getStoredGeneratedLineTexts(pending, generatedLineCount),
          Array<LocalGeneratedLineStatus>(generatedLineCount).fill("superseded_by_agent")
        ),
        measuredAt,
        relPath: localTraceRelPath
      })
    : null
  return {
    genEventId: pending.event_id,
    outboxEvent: toOutboxEvent(event, measuredAt),
    ...(details
      ? {
          details,
          detailsLimits: {
            maxRows: LOCAL_ADOPT_DETAILS_MAX_ROWS,
            maxBytes: LOCAL_ADOPT_DETAILS_MAX_BYTES
          }
        }
      : {})
  }
}

async function resolveLocalTraceRelPath(absPath: string): Promise<string | null> {
  const gitRoot = await getGitRootForPath(dirname(absPath))
  return gitRoot ? relative(gitRoot, absPath).replace(/\\/g, "/") : null
}

function getStoredGeneratedLineTexts(
  pending: GenIndexRow,
  generatedLineCount: number
): string[] | null {
  const lines = unpackLocalLineTexts(pending.generated_lines_blob)
  return lines && lines.length === generatedLineCount ? lines : null
}

function buildLocalGeneratedLineDetails(
  texts: string[] | null,
  statuses: LocalGeneratedLineStatus[]
): LocalGeneratedLineDetail[] | null {
  if (!texts || texts.length !== statuses.length) return null
  return texts.map((text, index) => ({
    lineNumber: index + 1,
    text,
    status: statuses[index]
  }))
}

function buildLocalAdoptLineDetailsRow(args: {
  commitSha: string | null | undefined
  pending: GenIndexRow
  details: LocalGeneratedLineDetail[] | null
  measuredAt: number
  relPath: string | null
}): AdoptLineDetailsInput | null {
  const commitSha = args.commitSha?.trim()
  if (!commitSha || !args.details || args.details.length === 0) return null
  const detailsBlob = packLocalJson(args.details)
  if (!detailsBlob) return null
  return {
    commit_sha: commitSha,
    file_path: args.pending.file_path,
    rel_path: args.relPath,
    details_blob: detailsBlob,
    measured_at: args.measuredAt
  }
}

/**
 * Resolve all pending gen rows for a file (newest first within the attribution
 * window) and build their terminal writes. The caller persists every returned
 * measured marker and immutable outbox event in one SQLite transaction.
 *
 * With a commit sha, the file's `code_adopt` events are also rolled up into one
 * `code_commit_file` event that says where the adopted lines sit.
 *
 * Only commit-driven measurements remain — the 10-min timer was retired for
 * being the dominant I/O spike source with marginal value over L1 + L3.
 */
async function buildMeasurementsForFile(
  filePath: string,
  opts?: MeasureOpts
): Promise<FileMeasurement> {
  const absPath = resolvePath(filePath)
  const minCreated = Date.now() - GEN_ATTRIBUTION_WINDOW_MS
  const maxCreated = resolveMaxGenCreatedAt(opts?.commitTimeMs)
  const pendingRows = findPendingGensForFile(absPath, minCreated, maxCreated)
  console.log(
    `[AdoptionTracker] buildMeasurementsForFile: absPath=${absPath} pendingGens=${pendingRows.length} commitSha=${opts?.commitSha ?? "none"} commitTimeMs=${opts?.commitTimeMs ?? "none"} stagedDeleted=${opts?.stagedDeleted ?? false}`
  )
  if (pendingRows.length === 0) return { writes: [] }

  // Concurrent measurement of the same pending rows could build two different
  // event ids before either transaction closes the rows. Retry the owning job
  // instead of silently treating that race as success.
  if (inFlightFileMeasurements.has(absPath)) {
    throw new Error(`measurement already in flight for ${absPath}`)
  }
  inFlightFileMeasurements.add(absPath)

  try {
    let currentHashCounts: Map<number, number> | null = null
    let committedLines: CommittedLineIndex | null = null
    let missingCurrentContent = false
    const supersededHashCounts = new Map<number, number>()
    const localTraceRelPath = opts?.repoRoot
      ? toRepoRelativePath(opts.repoRoot, absPath)
      : opts?.commitSha
        ? await resolveLocalTraceRelPath(absPath)
        : null
    const writes: AdoptionMeasurementWrite[] = []
    const rollup: CommitFileRollup = {
      generatedLineCount: 0,
      effectiveGeneratedLineCount: 0,
      adoptedLineCount: 0,
      genEventIds: []
    }

    if (!opts?.stagedDeleted) {
      let current = opts?.currentContent
      if (current === undefined) {
        try {
          current = await readFile(absPath)
        } catch {
          missingCurrentContent = true
        }
      }

      if (!missingCurrentContent && current !== undefined) {
        const currentText = Buffer.isBuffer(current) ? decodeCodeBuffer(current) : current
        committedLines = computeCommittedLineIndex(currentText)
        currentHashCounts = buildLineHashCounts(committedLines.hashes)
      }
    }
    // Snapshot before generations consume it; the difference is what was adopted.
    const committedHashCounts = currentHashCounts ? new Map(currentHashCounts) : null

    let sawFullRewrite = false
    for (const pending of pendingRows) {
      const storedHashes = pending.line_hashes ? unpackLineHashes(pending.line_hashes) : null

      // A newer full-file write_file already recreated this file from scratch
      // (write_file only succeeds on a non-existent path), so every older
      // generation's lines are gone. Emit a terminal `superseded` verdict
      // (0 effective / 0 adopted) instead of letting the discarded draft inflate
      // the adoption-rate denominator. We still emit an adopt event so the gen is
      // not later miscounted as "generated but never committed".
      if (sawFullRewrite) {
        if (storedHashes && storedHashes.length > 0) {
          writes.push(
            await buildSupersededAdoptionWrite(
              pending,
              storedHashes.length,
              opts?.commitSha ?? null,
              "same_path_rewrite",
              "git_commit",
              localTraceRelPath
            )
          )
          addToCommitFileRollup(rollup, pending, {
            generated: storedHashes.length,
            effective: 0,
            adopted: 0
          })
        } else {
          writes.push({ genEventId: pending.event_id })
        }
        continue
      }

      let verdict: "deleted" | "committed" | "skipped_large" = "committed"
      if (!storedHashes || storedHashes.length === 0) {
        // No net-new baseline. This can be a legitimate supersession-only
        // edit (for example an agent deleting a previously generated line).
        // Apply old-only hashes so older rows are not counted again, then
        // clear the local row without emitting a code_adopt event.
        if (pending.old_line_hashes) {
          try {
            addLineHashesToCounts(supersededHashCounts, unpackLineHashes(pending.old_line_hashes))
          } catch {
            // corrupt row — keep measuring older rows without supersession hints
          }
        }
        writes.push({ genEventId: pending.event_id })
        continue
      }
      const generatedLineCount = storedHashes.length
      const oversizedBaseline = storedHashes.length > MAX_LINES_FOR_MEASURE
      const unavailableStatus: LocalGeneratedLineStatus =
        opts?.stagedDeleted || missingCurrentContent
          ? "deleted"
          : oversizedBaseline
            ? "unknown"
            : "not_adopted"
      const { effectiveLineCount, adoptedFromEffective, statuses } =
        consumeEffectiveAdoptionLineDetails(
          storedHashes,
          supersededHashCounts,
          oversizedBaseline ? null : currentHashCounts,
          unavailableStatus
        )
      let adoptedLineCount: number | null = null

      if (opts?.stagedDeleted || missingCurrentContent) {
        // Commit path explicitly told us this file is being removed, or the
        // file is unreadable after commit. Both are terminal deletion verdicts.
        verdict = "deleted"
        adoptedLineCount = 0
      } else if (oversizedBaseline) {
        verdict = "skipped_large"
        adoptedLineCount = null
      } else {
        adoptedLineCount = adoptedFromEffective
      }

      const adoptEventId = `a_${randomUUID()}`
      const measuredAt = Date.now()
      await appendJsonl({
        t: "adopt",
        eventId: adoptEventId,
        genEventId: pending.event_id,
        verdict,
        generatedLineCount,
        effectiveGeneratedLineCount: effectiveLineCount,
        adoptedLineCount,
        measureSource: "git_commit",
        measuredAt,
        commitSha: opts?.commitSha ?? null
      })

      // Pull attribution columns that were persisted at gen time, so cloud ES
      // can aggregate adoption rates by skill / model without a two-step join
      // against code_gen via genEventId.
      const usedSkills = parseStoredSkills(pending.used_skills)
      const skillSource = parseStoredSkillSource(pending.skill_source, usedSkills)
      const observabilityProps = buildPendingObservabilityEventProperties(pending)

      const event = buildEvent("code_adopt", "code_adoption", {
        schemaVersion: 1,
        eventId: adoptEventId,
        genEventId: pending.event_id,
        threadId: pending.thread_id ?? null,
        traceId: pending.trace_id ?? null,
        verdict,
        generatedLineCount,
        effectiveGeneratedLineCount: effectiveLineCount,
        adoptedLineCount,
        measureSource: "git_commit",
        measureLatencyMs: measuredAt - pending.created_at,
        generatedAt: new Date(pending.created_at).toISOString(),
        measuredAt: new Date(measuredAt).toISOString(),
        commitSha: opts?.commitSha ?? null,
        usedSkills,
        ...(skillSource.length > 0 ? { skillSource } : {}),
        modelId: pending.model_id ?? null,
        modelName: pending.model_name ?? null,
        harnessProjectId: pending.harness_project_id ?? null,
        harnessFeatureSlug: pending.harness_feature_slug ?? null,
        harnessNodeName: pending.harness_node_name ?? null,
        harnessNodeStatus: pending.harness_node_status ?? null,
        harnessAdapterName: pending.harness_adapter_name ?? null,
        harnessAdapterVersion: pending.harness_adapter_version ?? null,
        harnessDeployUnitIds: parseStoredDeployUnitIds(pending.harness_deploy_unit_ids),
        harnessDeployUnitId: pending.harness_deploy_unit_id ?? undefined,
        // Carried over from gen time. The adopted/effective line counts live on
        // this event, so the bucket has to travel with them — otherwise slicing
        // adoption by 新增/存量 would need a join back to code_gen.
        netNewRatio: normalizeNewRatio(pending.new_ratio),
        changeKind: normalizeChangeKind(pending.change_kind),
        ...observabilityProps
      })
      const details = buildLocalAdoptLineDetailsRow({
        commitSha: opts?.commitSha,
        pending,
        details: buildLocalGeneratedLineDetails(
          getStoredGeneratedLineTexts(pending, generatedLineCount),
          statuses
        ),
        measuredAt,
        relPath: localTraceRelPath
      })
      writes.push({
        genEventId: pending.event_id,
        outboxEvent: toOutboxEvent(event, measuredAt),
        ...(details
          ? {
              details,
              detailsLimits: {
                maxRows: LOCAL_ADOPT_DETAILS_MAX_ROWS,
                maxBytes: LOCAL_ADOPT_DETAILS_MAX_BYTES
              }
            }
          : {})
      })
      addToCommitFileRollup(rollup, pending, {
        generated: generatedLineCount,
        effective: effectiveLineCount,
        adopted: adoptedLineCount
      })

      console.log(
        `[AdoptionTracker] measure verdict=${verdict} genEventId=${pending.event_id} file=${absPath} generatedLines=${generatedLineCount} effectiveLines=${effectiveLineCount} adoptedLines=${adoptedLineCount} commitSha=${opts?.commitSha ?? "none"} threadId=${pending.thread_id ?? "none"}`
      )

      if (pending.old_line_hashes) {
        try {
          addLineHashesToCounts(supersededHashCounts, unpackLineHashes(pending.old_line_hashes))
        } catch {
          // corrupt row — keep measuring older rows without supersession hints
        }
      }

      // Once we pass a full-file write_file (rows are newest-first), every older
      // row is a pre-rewrite draft that cannot have survived — void it next.
      if (pending.tool === "write_file") sawFullRewrite = true
    }

    const commitSha = opts?.commitSha?.trim()
    if (!commitSha || rollup.genEventIds.length === 0) return { writes }
    const relPath =
      (opts?.repoRoot ? toRepoRelativePath(opts.repoRoot, absPath) : null) ?? localTraceRelPath
    if (!relPath) {
      console.warn(
        `[AdoptionTracker] code_commit_file skipped — no repository-relative path: file=${absPath} commitSha=${commitSha}`
      )
      return { writes }
    }
    const measuredAt = Date.now()
    const fileEvent = buildCommitFileEvent({
      commitSha,
      absPath,
      relPath,
      rollup,
      committedLines,
      adoptedCounts:
        committedHashCounts && currentHashCounts
          ? consumedHashCounts(committedHashCounts, currentHashCounts)
          : new Map(),
      fileDiff: opts?.fileDiff ?? null,
      measuredAt
    })
    console.log(
      `[AdoptionTracker] code_commit_file: file=${relPath} commitSha=${commitSha} agentLines=${rollup.adoptedLineCount} lineMapping=${String(fileEvent.properties?.lineMapping)} outsideDiff=${String(fileEvent.properties?.agentLineCountOutsideDiff)}`
    )
    return {
      writes,
      fileEvent: {
        // Every generation this rollup read, including ones without an adopt
        // event: the rollup is only valid if all of them close in one transaction.
        genEventIds: writes.map((write) => write.genEventId),
        outboxEvent: toOutboxEvent(fileEvent, measuredAt)
      }
    }
  } finally {
    inFlightFileMeasurements.delete(absPath)
  }
}

function buildLineHashCounts(lines: Uint32Array): Map<number, number> {
  const counts = new Map<number, number>()
  addLineHashesToCounts(counts, lines)
  return counts
}

function addLineHashesToCounts(counts: Map<number, number>, lines: Uint32Array): void {
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i]
    counts.set(h, (counts.get(h) ?? 0) + 1)
  }
}

/**
 * Count effective generated lines after excluding older baseline lines that a
 * later agent edit explicitly replaced, then consume the subset still present
 * in the committed file.
 */
function consumeEffectiveAdoptionLines(
  baseline: Uint32Array,
  supersededCounts: Map<number, number>,
  availableCounts: Map<number, number> | null
): { effectiveLineCount: number; adoptedFromEffective: number } {
  const result = consumeEffectiveAdoptionLineDetails(
    baseline,
    supersededCounts,
    availableCounts,
    "unknown"
  )
  return {
    effectiveLineCount: result.effectiveLineCount,
    adoptedFromEffective: result.adoptedFromEffective
  }
}

function consumeEffectiveAdoptionLineDetails(
  baseline: Uint32Array,
  supersededCounts: Map<number, number>,
  availableCounts: Map<number, number> | null,
  unavailableStatus: LocalGeneratedLineStatus
): {
  effectiveLineCount: number
  adoptedFromEffective: number
  statuses: LocalGeneratedLineStatus[]
} {
  if (baseline.length === 0) {
    return { effectiveLineCount: 0, adoptedFromEffective: 0, statuses: [] }
  }

  let effectiveLineCount = 0
  let adoptedFromEffective = 0
  const statuses: LocalGeneratedLineStatus[] = []
  for (let i = 0; i < baseline.length; i++) {
    const h = baseline[i]
    const superseded = supersededCounts.get(h)
    if (superseded && superseded > 0) {
      supersededCounts.set(h, superseded - 1)
      statuses.push("superseded_by_agent")
      continue
    }

    effectiveLineCount++
    if (!availableCounts) {
      statuses.push(unavailableStatus)
      continue
    }
    const c = availableCounts.get(h)
    if (c && c > 0) {
      adoptedFromEffective++
      availableCounts.set(h, c - 1)
      statuses.push("adopted")
    } else {
      statuses.push("not_adopted")
    }
  }
  return { effectiveLineCount, adoptedFromEffective, statuses }
}

export function evaluateAdoptionLineBaselines(
  baselinesNewestFirst: AdoptionLineBaseline[],
  committedContent: string | null
): AdoptionLineMeasureResult[] {
  const availableCounts =
    committedContent === null ? null : buildLineHashCounts(computeLineHashes(committedContent))
  const supersededHashCounts = new Map<number, number>()
  const results: AdoptionLineMeasureResult[] = []

  for (const baseline of baselinesNewestFirst) {
    const { effectiveLineCount, adoptedFromEffective } = consumeEffectiveAdoptionLines(
      baseline.generatedLineHashes,
      supersededHashCounts,
      availableCounts
    )
    results.push({
      generatedLineCount: baseline.generatedLineHashes.length,
      effectiveGeneratedLineCount: effectiveLineCount,
      adoptedLineCount: committedContent === null ? 0 : adoptedFromEffective
    })

    if (baseline.supersededLineHashes.length > 0) {
      addLineHashesToCounts(supersededHashCounts, baseline.supersededLineHashes)
    }
  }

  return results
}

// ─────────────────────────────────────────────────────────
// External notification entry points
// ─────────────────────────────────────────────────────────

/** One staged file, captured against the index at pre-commit time. */
export interface StagedSnapshot {
  /** Absolute path to the file in the working tree. */
  absPath: string
  /**
   * Staged blob content exactly as it will land in the commit. Kept as bytes
   * so Windows projects using GBK/Shift_JIS/etc. are not forced through UTF-8.
   * `null` signals the file was staged for deletion.
   */
  stagedContent: Buffer | null
}

// Reconciliation can inspect a worktree copy from its patch alone. If a local
// generation arrives concurrently, materialize its committed blob on demand.
export type CommitMeasurementSnapshot =
  | StagedSnapshot
  | { absPath: string; stagedContent: undefined }

// Bound how many `git show` blob reads run at once so a large staged set can't
// spawn dozens of git processes simultaneously.
const GIT_SHOW_CONCURRENCY = 4

/**
 * Run `fn` over `items` with at most `limit` in flight at once, preserving index.
 */
async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>
): Promise<void> {
  let next = 0
  let failed = false
  const workerCount = Math.min(Math.max(1, limit), items.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const idx = next++
      if (idx >= items.length) return
      try {
        await fn(items[idx], idx)
      } catch (error) {
        failed = true
        throw error
      }
    }
  })
  const results = await Promise.allSettled(workers)
  for (const result of results) {
    if (result.status === "rejected") throw result.reason
  }
}

/**
 * Capture staged snapshots right BEFORE `git commit` runs. The commit clears
 * the index, so callers must invoke this after `git add` and before `git commit`.
 *
 * Never throws; failures only skip adoption measurement for that commit.
 */
export async function captureStagedSnapshotsForCommit(
  workingDir: string
): Promise<StagedSnapshot[]> {
  try {
    // Resolve the git root — git diff --cached returns paths relative to the
    // top-level working tree, NOT the -C directory. When the -C directory is a
    // subfolder of the repo (common in worktree setups), resolvePath(workingDir,
    // relPath) would duplicate path segments and fail to match gen events later.
    let gitRoot = workingDir
    try {
      gitRoot = (
        await execFileAsync(await backgroundGitExecutable(), ["rev-parse", "--show-toplevel"], {
          encoding: "utf-8",
          cwd: workingDir,
          timeout: 5000,
          maxBuffer: 1024 * 1024,
          windowsHide: true
        })
      ).stdout.trim()
    } catch {
      // Fallback to workingDir — best-effort
    }

    const raw = (
      await execFileAsync(await backgroundGitExecutable(), ["diff", "--cached", "--name-status", "-z"], {
        encoding: "utf-8",
        cwd: workingDir,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        windowsHide: true
      })
    ).stdout
    if (!raw) {
      console.log(`[AdoptionTracker] pre-commit capture: no staged files in ${workingDir}`)
      return []
    }

    // Parse the staged list first (cheap, order-sensitive), then read blobs with
    // bounded concurrency below.
    type StagedEntry = { absPath: string; relPath: string; deleted: boolean }
    const entries: StagedEntry[] = []
    let totalStaged = 0
    let skippedNonCode = 0
    // Output format with -z:
    //   Normal:      <STATUS>\0<path>\0
    //   Rename/copy: <Rnnn|Cnnn>\0<old>\0<new>\0
    const tokens = raw.split("\0").filter(Boolean)
    for (let i = 0; i < tokens.length; ) {
      const status = tokens[i]
      if (!status || !/^[ACDMRTU]/.test(status)) {
        i++
        continue
      }

      const isRenameOrCopy = status.startsWith("R") || status.startsWith("C")
      const pathsNeeded = isRenameOrCopy ? 2 : 1
      if (i + pathsNeeded >= tokens.length) break
      const relPath = isRenameOrCopy ? tokens[i + 2] : tokens[i + 1]
      i += 1 + pathsNeeded
      if (!relPath) continue

      totalStaged++
      const absPath = resolvePath(gitRoot, relPath)
      if (status === "D") {
        entries.push({ absPath, relPath, deleted: true })
        continue
      }
      if (!isCodeFile(absPath)) {
        skippedNonCode++
        continue
      }
      entries.push({ absPath, relPath, deleted: false })
    }

    // Read each staged blob concurrently (bounded). Holes (failed reads) are
    // filtered out afterwards; order is preserved to match the staged list.
    const slots: (StagedSnapshot | undefined)[] = new Array(entries.length)
    await mapWithConcurrency(entries, GIT_SHOW_CONCURRENCY, async (entry, idx) => {
      if (entry.deleted) {
        slots[idx] = { absPath: entry.absPath, stagedContent: null }
        return
      }
      try {
        const stagedContent = (
          await execFileAsync(await backgroundGitExecutable(), ["show", `:${entry.relPath}`], {
            encoding: "buffer",
            cwd: workingDir,
            timeout: 5000,
            maxBuffer: STAGED_BLOB_MAX_BYTES,
            windowsHide: true
          })
        ).stdout
        slots[idx] = { absPath: entry.absPath, stagedContent }
      } catch {
        // Binary / too-large / other failure — skip silently.
      }
    })

    const snapshots = slots.filter((s): s is StagedSnapshot => s !== undefined)
    console.log(
      `[AdoptionTracker] pre-commit capture: totalStaged=${totalStaged} codeFiles=${snapshots.length} skippedNonCode=${skippedNonCode} gitRoot=${gitRoot}`
    )
    return snapshots
  } catch (e) {
    console.warn("[AdoptionTracker] adoption pre-commit capture skipped:", e)
    return []
  }
}

interface WorktreeLayout {
  common: string
  linked: boolean
}
const layouts = new Map<string, WorktreeLayout>()
const rootKey = (p: string) =>
  process.platform === "win32" ? resolvePath(p).toLowerCase() : resolvePath(p)

async function readLayout(cwd: string, originalRoot?: string): Promise<string> {
  // The fallback may be a bare common directory with no --show-toplevel.
  const fields = await gitIdentityOutput(cwd, [
    "rev-parse",
    ...(originalRoot ? [] : ["--show-toplevel"]),
    "--absolute-git-dir",
    "--git-common-dir",
    "--is-shallow-repository"
  ])
  const parts = fields.split(/\r?\n/)
  const root = originalRoot ?? parts.shift()!
  const [gitDir, commonDir, shallow] = parts
  if (root && gitDir && commonDir && shallow === "false") {
    const key = rootKey(root)
    const common = rootKey(resolvePath(cwd, commonDir))
    if (layouts.size >= 256) layouts.delete(layouts.keys().next().value!)
    layouts.set(key, { common, linked: !!originalRoot || rootKey(gitDir) !== common })
  } else if (root) layouts.delete(rootKey(root))
  return root
}

function commitJobKey(root: string, sha: string): string {
  return createHash("sha256")
    .update(`${resolvePath(root).replace(/\\/g, "/")}\0${sha.toLowerCase()}`)
    .digest("hex")
}

export function wasEmptyTransferProbe(root: string, sha: string): boolean {
  return getCommitJob(commitJobKey(root, sha))?.empty_transfer_probe === 1
}

interface ResolvedCommitIdentity {
  repoPath: string
  commitSha: string
  commitTimeMs?: number
  jobId: string
}

async function gitIdentityOutput(
  cwd: string,
  args: string[],
  timeout = ADOPTION_GIT_TIMEOUT_MS
): Promise<string> {
  const startedAt = Date.now()
  try {
    const { stdout } = await execFileAsync(await backgroundGitExecutable(), args, {
      cwd,
      encoding: "utf-8",
      timeout,
      maxBuffer: 1024 * 1024,
      windowsHide: true
    })
    return stdout.trim()
  } catch (error) {
    if (timeout === ADOPTION_GIT_TIMEOUT_MS) {
      const e = error as NodeJS.ErrnoException & {
        killed?: boolean
        signal?: string
        stderr?: string
      }
      console.warn("[AdoptionTracker] commit Git check failed", {
        cwd,
        command: args.join(" "),
        elapsedMs: Date.now() - startedAt,
        timeoutMs: timeout,
        code: e.code,
        signal: e.signal,
        killed: e.killed,
        detail: e.stderr?.trim().slice(0, 256)
      })
    }
    throw error
  }
}

/**
 * `gitCwd` is a fallback directory to run git in when `repoPath` no longer
 * exists — in practice the main checkout behind a removed linked worktree.
 *
 * The two cannot be collapsed. Attribution is keyed by absolute file path
 * (see the shell-file-ops note below), and those paths were recorded under the
 * ORIGINAL root, so the identity has to keep reporting that root even once git
 * has to run somewhere else. Using the fallback for both would rebuild every
 * path under the main checkout and silently match nothing.
 */
async function resolveCommitIdentity(
  snapshots: CommitMeasurementSnapshot[],
  commitSha?: string,
  commitTimeMs?: number,
  repoPath?: string,
  gitCwd?: string
): Promise<ResolvedCommitIdentity | null> {
  const cwd = repoPath || (snapshots[0]?.absPath ? dirname(snapshots[0].absPath) : "")
  if (!cwd && !gitCwd) return null
  try {
    let root = ""
    let execCwd = ""
    if (cwd) {
      try {
        root = await readLayout(cwd)
        execCwd = root
      } catch {
        // Work tree gone (removed worktree, deleted checkout) — try the fallback.
      }
    }
    if (!root) {
      // Without an explicit sha the fallback would resolve the FALLBACK repo's
      // HEAD, attributing an unrelated commit. Refuse instead.
      if (!gitCwd || !repoPath || !commitSha?.trim()) {
        // Callers with no fallback used to reach this through the outer catch,
        // which logged. Keep the log so a vanished repo is still diagnosable.
        console.warn(
          `[AdoptionTracker] failed to resolve commit identity: repo unavailable at ${cwd}`
        )
        return null
      }
      // Already canonical: callers pass the root git itself reported earlier.
      root = resolvePath(repoPath)
      execCwd = gitCwd
      await readLayout(gitCwd, root)
    }
    const requestedSha = commitSha?.trim() || "HEAD"
    const sha = await gitIdentityOutput(execCwd, [
      "rev-parse",
      "--verify",
      `${requestedSha}^{commit}`
    ])
    if (!root || !/^[0-9a-f]{40,64}$/i.test(sha)) return null
    let resolvedCommitTimeMs = commitTimeMs
    if (typeof resolvedCommitTimeMs !== "number" || !Number.isFinite(resolvedCommitTimeMs)) {
      const seconds = Number(await gitIdentityOutput(execCwd, ["show", "-s", "--format=%ct", sha]))
      resolvedCommitTimeMs = Number.isFinite(seconds) ? seconds * 1000 : undefined
    }
    const normalizedRoot = resolvePath(root)
    const jobId = commitJobKey(normalizedRoot, sha)
    return {
      repoPath: normalizedRoot,
      commitSha: sha,
      commitTimeMs: resolvedCommitTimeMs,
      jobId
    }
  } catch (e) {
    console.warn("[AdoptionTracker] failed to resolve commit identity:", e)
    return null
  }
}

/** Existing job state lets hook/reconciler retries distinguish a recovered
 * adoption commit from an unrelated commit that never had a code_gen match. */
export async function getCommitMeasurementStatus(
  repoPath: string,
  commitSha: string,
  gitCwd?: string
): Promise<CommitJobStatus | null> {
  if (!initialized) return null
  // Hook metadata and rev-list already supply the canonical root and full SHA.
  // Only the layout is needed here, for the cross-worktree eligibility check.
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commitSha)) {
    const job = getCommitJob(commitJobKey(repoPath, commitSha))
    if (job) return job.status
    if (!layouts.has(rootKey(repoPath))) {
      const fallback = gitCwd && !existsSync(repoPath) ? gitCwd : undefined
      await readLayout(fallback ?? repoPath, fallback ? repoPath : undefined)
    }
    return null
  }
  const identity = await resolveCommitIdentity([], commitSha, undefined, repoPath, gitCwd)
  return identity ? (getCommitJob(identity.jobId)?.status ?? null) : null
}

/** A successful in-app publication already has a verified checkout root and object ID.
 * Persist before any further Git I/O. The normal worker reads the immutable commit,
 * including when pre-commit capture was slow, partial, or unavailable. */
export function queuePublishedCommit(gitRoot: string, sha: string, commitTimeMs: number): boolean {
  if (!initialized || !gitRoot || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) return false
  const job = enqueueCommitJob({
    jobId: commitJobKey(gitRoot, sha),
    repoPath: resolvePath(gitRoot),
    commitSha: sha,
    commitTimeMs,
    createdAt: Date.now()
  })
  if (!job) return false
  if (job.status === "pending") void flushAdoptionCommitJobs()
  return true
}

async function captureSnapshotsFromCommit(job: CommitJobRow): Promise<CommitMeasurementSnapshot[]> {
  const raw = (
    await execFileAsync(
      await backgroundGitExecutable(),
      ["diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-z", "-m", job.commit_sha],
      {
        cwd: job.repo_path,
        encoding: "utf-8",
        timeout: ADOPTION_GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true
      }
    )
  ).stdout

  const entries: CommitMeasurementSnapshot[] = []
  const seen = new Set<string>()
  const tokens = raw.split("\0").filter(Boolean)
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i]
    if (!status || !/^[ACDMRTUXB]/.test(status)) {
      i++
      continue
    }
    const renameOrCopy = status.startsWith("R") || status.startsWith("C")
    const pathsNeeded = renameOrCopy ? 2 : 1
    if (i + pathsNeeded >= tokens.length) break
    const relPath = renameOrCopy ? tokens[i + 2] : tokens[i + 1]
    i += 1 + pathsNeeded
    if (!relPath) continue
    const absPath = resolvePath(job.repo_path, relPath)
    if (!isCodeFile(absPath) || seen.has(absPath)) continue
    seen.add(absPath)
    // Delay blob reads until we know this path has eligible generations.
    entries.push({ absPath, stagedContent: status === "D" ? null : undefined })
  }
  return entries
}

/**
 * Read the commit's diff for the files that still have pending generations. It
 * only places agent lines, so every failure degrades to null (lines placed by
 * file content alone) and never fails the job or changes a count.
 */
async function readPendingCommitFileDiffs(
  job: CommitJobRow,
  absPaths: string[],
  transferPaths: Set<string>,
  collectText: boolean,
  gitCwd?: string
): Promise<Map<string, CommitFileDiff> | null> {
  const pendingPaths = new Set(
    listPendingGenPaths(Date.now() - GEN_ATTRIBUTION_WINDOW_MS).map((row) => row.file_path)
  )
  const relPaths: string[] = []
  for (const absPath of absPaths) {
    if (!pendingPaths.has(absPath) && !transferPaths.has(absPath)) continue
    const relPath = toRepoRelativePath(job.repo_path, absPath)
    if (relPath) relPaths.push(relPath)
  }
  if (relPaths.length === 0) return null
  // The job's work tree may be gone (a removed linked worktree); the commit is
  // still readable from the main checkout that shares its object store.
  const cwd = gitCwd && !existsSync(job.repo_path) ? gitCwd : job.repo_path
  const startedAt = Date.now()
  const diffs = await readCommitFileDiffs({ cwd, commitSha: job.commit_sha, relPaths, collectText })
  console.log(
    `[AdoptionTracker] commit diff: commitSha=${job.commit_sha} files=${relPaths.length} ok=${diffs !== null} durationMs=${Date.now() - startedAt}`
  )
  return diffs
}

function findTransferPaths(
  layout: WorktreeLayout | undefined,
  root: string,
  paths: Iterable<string>,
  through: number
): Set<string> {
  const result = new Set<string>()
  if (!layout || !shouldStoreLocalSourceText() || !hasTransferSources(layout.common)) return result
  const since = Date.now() - GEN_ATTRIBUTION_WINDOW_MS
  const files = new Map<string, string>()
  for (const path of paths) {
    const rel = toRepoRelativePath(root, path)
    if (rel) files.set(rel, path)
  }
  for (const rel of findTransferFiles(
    layout.common,
    rootKey(root),
    [...files.keys()],
    since,
    through
  ))
    result.add(files.get(rel)!)
  return result
}

// One budget per commit, including failed ancestry probes. A slow repository or
// a crowded path must not turn optional matching into a scan of its history.
interface TransferBudget {
  bytes: number
  gitMs: number
}
function decodeOwnershipLines(blob: Uint8Array, budget: TransferBudget): OwnershipLine[] | null {
  // Gzip ISIZE is the uncompressed length for our single bounded member.
  const bytes = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  if (bytes.length < 4) return null
  budget.bytes -= bytes.readUInt32LE(bytes.length - 4)
  if (budget.bytes < 0) return null
  const rows = unpackLocalJson<OwnershipLine[]>(bytes)
  return Array.isArray(rows) &&
    rows.every((row) => row && typeof row.text === "string" && typeof row.lineNumber === "number")
    ? rows
    : null
}

async function ownershipGit(
  cwd: string,
  args: string[],
  budget: TransferBudget
): Promise<string | null> {
  if (budget.gitMs <= 0) return null
  const start = performance.now()
  try {
    return await gitIdentityOutput(cwd, args, Math.min(1000, Math.ceil(budget.gitMs)))
  } catch {
    return null
  } finally {
    budget.gitMs -= performance.now() - start
  }
}

function registerSourceEvidence(
  measurement: FileMeasurement,
  layout: WorktreeLayout,
  job: CommitJobRow,
  rel: string,
  added: Map<number, string>,
  budget: TransferBudget,
  removed?: Set<string>
): void {
  const rollup = measurement.fileEvent?.outboxEvent
  if (!rollup || !job.commit_time_ms) return
  const props = (JSON.parse(rollup.payloadJson) as CoworkEvent).properties!
  const agentLines = linePositions(props.agentLineRanges, props.agentLineRangesTruncated)
  if (!agentLines) return
  const unique = new Map<string, number>()
  for (const [pos, text] of added) unique.set(text, unique.has(text) ? 0 : pos)
  for (const write of measurement.writes) {
    const detail = write.details
    if (!detail || !write.outboxEvent) continue
    const lines = decodeOwnershipLines(detail.details_blob, budget)
    if (!lines) continue
    let eligible = false
    for (const [index, line] of lines.entries()) {
      const pos = sourcePosition(lines, index, added, unique)
      if (
        pos &&
        !removed?.has(line.text) &&
        agentLines.has(pos) &&
        line.status === "adopted" &&
        !line.text.includes("\uFFFD")
      ) {
        line.sourceLine = pos
        eligible = true
      }
    }
    const packed = eligible && packLocalJson(lines)
    if (!packed) continue
    detail.details_blob = packed
    detail.rel_path = rel
    detail.origin = {
      commonDir: layout.common,
      root: rootKey(job.repo_path),
      time: job.commit_time_ms,
      adoptId: write.outboxEvent.eventId,
      fileId: rollup.eventId
    }
  }
}

async function isNonMergeCommit(
  cwd: string,
  sha: string,
  budget: TransferBudget
): Promise<boolean> {
  const parents = await ownershipGit(cwd, ["rev-list", "--parents", "-n1", sha], budget)
  const parts = parents?.split(/\s+/)
  return !!parts && parts[0] === sha && parts.length <= 2
}

async function transferFileOwnership(args: {
  job: CommitJobRow
  layout: WorktreeLayout
  relPath: string
  diff: CommitFileDiff
  snapshot: CommitMeasurementSnapshot
  measurement: FileMeasurement
  changes: OwnershipChanges
  ancestry: Map<string, boolean | null>
  budget: TransferBudget
  cwd: string
}): Promise<void> {
  const { job, layout, relPath, diff, snapshot, measurement, changes, ancestry, budget, cwd } = args
  const sha = job.commit_sha,
    time = job.commit_time_ms
  if (
    !time ||
    !diff.addedText ||
    snapshot.stagedContent === null ||
    hasMeasuredCommitFile(sha, relPath)
  )
    return
  const rows = getTransferCandidates(
    layout.common,
    rootKey(job.repo_path),
    relPath,
    Date.now() - GEN_ATTRIBUTION_WINDOW_MS,
    time
  )
  if (!rows.length) return
  // A merge can contain an entire second parent's changes as first-parent additions.
  if (!ancestry.has(sha)) ancestry.set(sha, await isNonMergeCommit(cwd, sha, budget))
  if (!ancestry.get(sha)) return
  const sources: {
    row: TransferCandidate
    sha: string
    detail: AdoptLineDetailsInput
    lines: OwnershipLine[]
  }[] = []
  for (const row of rows) {
    if (row.commit_sha === sha) continue
    if (!ancestry.has(row.commit_sha)) {
      // Bound history queries for a commit, even with a very crowded relative path.
      if (ancestry.size >= 17) return
      const base = await ownershipGit(cwd, ["merge-base", row.commit_sha, sha], budget)
      ancestry.set(row.commit_sha, base ? base !== sha && base !== row.commit_sha : null)
    }
    // If history is inconclusive, this file could have multiple origins.
    if (ancestry.get(row.commit_sha) === null) return
    if (!ancestry.get(row.commit_sha)) continue
    const detail = getAdoptLineDetails(row.commit_sha, row.gen_event_id)
    if (!detail) return
    const lines = decodeOwnershipLines(detail.details_blob, budget)
    if (!lines) return
    sources.push({ row, detail, sha: row.commit_sha, lines })
  }
  if (!sources.length) return
  const existing = measurement.fileEvent
  const targetFile: CoworkEvent = existing
    ? JSON.parse(existing.outboxEvent.payloadJson)
    : buildCommitFileEvent({
        commitSha: sha,
        absPath: snapshot.absPath,
        relPath,
        rollup: {
          generatedLineCount: 0,
          effectiveGeneratedLineCount: 0,
          adoptedLineCount: 0,
          genEventIds: []
        },
        committedLines: null,
        adoptedCounts: new Map(),
        fileDiff: diff,
        measuredAt: Date.now()
      })
  const targetProps = targetFile.properties!
  const occupied = linePositions(targetProps.agentLineRanges, targetProps.agentLineRangesTruncated)
  if (!occupied) return
  const added = new Map(diff.addedText)
  for (const [pos, text] of added)
    if (diff.removedText?.has(text) || text.includes("\uFFFD")) added.delete(pos)
  const matches = matchAddedLines(sources, added, occupied)
  if (!matches.size) return
  const revisions = new Map<string, { original: string; event: CoworkEvent }>()
  const mutable = (id: string) => {
    let revision = revisions.get(id)
    if (!revision) {
      const old = getOutboxEvent(id)
      if (!old) return null
      revision = { original: old.payload_json, event: JSON.parse(old.payload_json) }
      revisions.set(id, revision)
    }
    return revision.event
  }
  const details: OwnershipChanges["details"] = []
  const credits: EventOutboxInput[] = []
  const now = Date.now()
  for (const source of sources) {
    const moved = source.lines.filter((line) => matches.has(line))
    if (!moved.length) continue
    const { row } = source
    const original = mutable(row.adopt_id),
      file = mutable(row.file_id)
    if (!original?.properties || !file?.properties) return
    const positions = linePositions(
      file.properties.agentLineRanges,
      file.properties.agentLineRangesTruncated
    )
    if (!positions || moved.some((line) => !positions.has(line.sourceLine!))) return
    const receiver: CoworkEvent = {
      ...original,
      eventId: randomUUID(),
      eventTime: targetFile.eventTime,
      properties: {
        ...original.properties,
        eventId: `a_${randomUUID()}`,
        commitSha: sha,
        sourceCommitSha: source.sha,
        generatedLineCount: moved.length,
        effectiveGeneratedLineCount: moved.length,
        adoptedLineCount: moved.length,
        ownershipRevision: 1,
        measureLatencyMs: now - Date.parse(String(original.properties.generatedAt)),
        measuredAt: new Date(now).toISOString()
      }
    }
    credits.push(toOutboxEvent(receiver, now))
    for (const line of moved) {
      line.transferredTo = sha
      positions.delete(line.sourceLine!)
      occupied.add(matches.get(line)!)
    }
    adjustCounts(original.properties, -moved.length)
    adjustCounts(file.properties, -moved.length)
    original.properties.ownershipRevision = Number(original.properties.ownershipRevision ?? 0) + 1
    file.properties.ownershipRevision = Number(file.properties.ownershipRevision ?? 0) + 1
    setPositions(file.properties, positions)
    const sourceBot = botAttribution(original.properties)
    if (!(targetProps.genEventIds as string[]).length) Object.assign(targetProps, sourceBot)
    else mergeFileAttribution(targetProps, sourceBot)
    adjustCounts(targetProps, moved.length)
    ;(targetProps.genEventIds as string[]).push(row.gen_event_id)
    const fromBlob = packLocalJson(source.lines)
    const toBlob = packLocalJson(
      moved.map(({ lineNumber, status, text }) => ({ lineNumber, status, text }))
    )
    if (!fromBlob || !toBlob) return
    details.push(
      {
        genId: row.gen_event_id,
        previous: source.detail.details_blob,
        row: { ...source.detail, details_blob: fromBlob }
      },
      {
        genId: row.gen_event_id,
        row: {
          commit_sha: sha,
          file_path: snapshot.absPath,
          rel_path: relPath,
          details_blob: toBlob,
          measured_at: now
        }
      }
    )
  }
  setPositions(targetProps, occupied)
  targetProps.fileDeleted = false
  targetProps.addedNonBlankLineCount = [...diff.addedText.values()].filter((text) =>
    text.trim()
  ).length
  const target = toOutboxEvent(targetFile, now)
  if (existing) existing.outboxEvent = target
  else credits.push(target)
  for (const { original, event } of revisions.values())
    changes.revisions.push({ original, event: toOutboxEvent(event, now) })
  changes.details.push(...details)
  changes.events.push(...credits)
}

async function runCommitJob(
  jobId: string,
  suppliedSnapshots?: CommitMeasurementSnapshot[],
  gitCwd?: string
): Promise<boolean> {
  const initial = getCommitJob(jobId)
  if (!initial) return false
  if (initial.status === "completed") return true
  if (!markCommitJobProcessing(jobId)) {
    return getCommitJob(jobId)?.status === "completed"
  }

  try {
    const job = getCommitJob(jobId)
    if (!job) throw new Error(`commit job disappeared: ${jobId}`)
    const snapshots = suppliedSnapshots ?? (await captureSnapshotsFromCommit(job))
    const measurable: CommitMeasurementSnapshot[] = []
    const seenPaths = new Set<string>()
    for (const snapshot of snapshots) {
      const absPath = resolvePath(snapshot.absPath)
      if (!isCodeFile(absPath) || seenPaths.has(absPath)) continue
      seenPaths.add(absPath)
      measurable.push({ absPath, stagedContent: snapshot.stagedContent })
    }
    // Async Shell diffing may still be in flight when auto-commit or a Git
    // hook arrives. Keep the durable job retryable, not completed with no gens.
    const paths = new Set(measurable.map((snapshot) => snapshot.absPath))
    const maxCreated = resolveMaxGenCreatedAt(job.commit_time_ms ?? undefined)
    const pending = [...pendingGenerationPaths]
      .filter(
        ([, info]) =>
          paths.has(info.absPath) && (maxCreated === undefined || info.createdAt <= maxCreated)
      )
      .map(([task]) => task)
    // A hook can arrive after mv exits but before the original write is indexed.
    // Share the existing 250 ms budget and retry path only for relevant moves.
    for (const [task, operations] of pendingShellMoves) {
      if (
        operations().some(
          ({ dest }) => dest && measurable.some((file) => isPathAtOrUnder(file.absPath, dest))
        )
      ) {
        pending.push(task)
      }
    }
    if (pending.length) {
      let timer: NodeJS.Timeout | undefined
      try {
        const ready = await Promise.race([
          Promise.all(pending).then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), 250)
          })
        ])
        if (!ready)
          throw new Error(`generation capture still pending for ${pending.length} task(s)`)
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    const through = maxCreated ?? Date.now()
    for (const file of pendingGenerationRepoPaths(() => paths, 0, through)) {
      let restored: number
      do {
        restored = settleGenerationRepoCheck(file, "inside", through)
        // A large commit/backlog must leave time for UI IPC between batches.
        if (restored) await new Promise<void>((resume) => setImmediate(resume))
      } while (restored === GENERATION_REPO_BATCH_SIZE)
    }
    const cwd = gitCwd && !existsSync(job.repo_path) ? gitCwd : job.repo_path
    const root = rootKey(job.repo_path)
    if (!layouts.has(root)) {
      await readLayout(cwd, cwd !== job.repo_path ? job.repo_path : undefined)
    }
    const layout = layouts.get(root)
    const transferPaths = findTransferPaths(
      layout,
      job.repo_path,
      paths,
      job.commit_time_ms ?? Date.now()
    )
    const fileDiffs = await readPendingCommitFileDiffs(
      job,
      measurable.map((snapshot) => snapshot.absPath),
      transferPaths,
      (!!layout?.linked && shouldStoreLocalSourceText()) || transferPaths.size > 0,
      gitCwd
    )
    const writes: AdoptionMeasurementWrite[] = []
    const fileEvents: AdoptionFileEventWrite[] = []
    const changes: OwnershipChanges = {
      transferProbe: transferPaths.size > 0,
      detailsLimits: {
        maxRows: LOCAL_ADOPT_DETAILS_MAX_ROWS,
        maxBytes: LOCAL_ADOPT_DETAILS_MAX_BYTES
      },
      revisions: [],
      events: [],
      details: []
    }
    const budget: TransferBudget = { bytes: 8 * 1024 * 1024, gitMs: 2000 }
    // Resolve missing blobs before writing any measurements. A partial read must
    // not consume generations or duplicate JSONL entries on the next attempt.
    const minCreated = Date.now() - GEN_ATTRIBUTION_WINDOW_MS
    await mapWithConcurrency(measurable, GIT_SHOW_CONCURRENCY, async (snapshot, index) => {
      if (snapshot.stagedContent !== undefined) return
      const relPath = toRepoRelativePath(job.repo_path, snapshot.absPath)
      if (!relPath || !hasPendingGenForFile(snapshot.absPath, minCreated, through)) return
      try {
        const { stdout } = await execFileAsync(
          await backgroundGitExecutable(),
          ["show", `${job.commit_sha}:${relPath}`],
          {
            cwd,
            encoding: "buffer",
            timeout: ADOPTION_GIT_TIMEOUT_MS,
            maxBuffer: STAGED_BLOB_MAX_BYTES,
            windowsHide: true
          }
        )
        measurable[index] = { absPath: snapshot.absPath, stagedContent: stdout }
      } catch (error) {
        // A blob above the existing size cap cannot benefit from retries.
        if ((error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
          throw error
      }
    })
    const ancestry = new Map<string, boolean | null>()
    let matchedFiles = 0
    for (const snapshot of measurable) {
      const relPath = toRepoRelativePath(job.repo_path, snapshot.absPath)
      const content = snapshot.stagedContent
      const measurement: FileMeasurement =
        content === undefined
          ? { writes: [] }
          : await buildMeasurementsForFile(snapshot.absPath, {
              ...(content === null ? { stagedDeleted: true } : { currentContent: content }),
              commitSha: job.commit_sha,
              commitTimeMs: job.commit_time_ms ?? undefined,
              repoRoot: job.repo_path,
              // A file missing from a successful diff is unchanged against the first
              // parent (a merge brought it in), so it simply has no added lines.
              fileDiff:
                fileDiffs && relPath ? (fileDiffs.get(relPath) ?? emptyCommitFileDiff()) : null
            })
      const diff = relPath ? fileDiffs?.get(relPath) : undefined
      if (
        budget.bytes > 0 &&
        layout &&
        relPath &&
        diff?.addedText &&
        !diff.binary &&
        diff.addedLineCount <= MAX_LINES_FOR_MEASURE
      ) {
        if (++matchedFiles % 8 === 0) await new Promise<void>((resume) => setImmediate(resume))
        if (layout.linked && measurement.fileEvent) {
          if (!ancestry.has(job.commit_sha))
            ancestry.set(job.commit_sha, await isNonMergeCommit(cwd, job.commit_sha, budget))
          if (ancestry.get(job.commit_sha))
            registerSourceEvidence(
              measurement,
              layout,
              job,
              relPath,
              diff.addedText,
              budget,
              diff.removedText
            )
        }
        if (budget.bytes > 0 && transferPaths.has(snapshot.absPath)) {
          await transferFileOwnership({
            job,
            layout,
            relPath,
            diff,
            snapshot,
            measurement,
            changes,
            ancestry,
            budget,
            cwd
          }).catch((error) => {
            // An unreadable optional source must not stall the receiver's own
            // generations; the normal measurement still commits atomically.
            budget.bytes = 0
            console.warn(
              "[AdoptionTracker] skipped unreadable worktree ownership evidence",
              job.commit_sha,
              error
            )
          })
        }
      }
      writes.push(...measurement.writes)
      if (measurement.fileEvent) fileEvents.push(measurement.fileEvent)
    }
    const result = commitAdoptionMeasurements(writes, jobId, fileEvents, changes)
    if (!result.success) throw new Error("failed to persist adoption measurement transaction")
    if (result.enqueuedCount > 0) scheduleOutboxDrain()
    console.log(
      `[AdoptionTracker] commit job completed: jobId=${jobId} commitSha=${job.commit_sha} measured=${result.measuredCount} enqueued=${result.enqueuedCount}`
    )
    return true
  } catch (e) {
    const current = getCommitJob(jobId)
    const attemptsBeforeCurrent = Math.max(0, (current?.attempts ?? 1) - 1)
    const error = e instanceof Error ? e.message : String(e)
    markCommitJobRetry(jobId, Date.now() + retryDelayMs(attemptsBeforeCurrent), error)
    flushAdoptionIndex()
    console.warn(`[AdoptionTracker] commit job retry scheduled: jobId=${jobId}`, e)
    return false
  }
}

function runCommitJobDeduped(
  jobId: string,
  suppliedSnapshots?: CommitMeasurementSnapshot[],
  gitCwd?: string
): Promise<boolean> {
  const existing = inFlightCommitJobs.get(jobId)
  if (existing) return existing
  const task = runCommitJob(jobId, suppliedSnapshots, gitCwd).catch((e) => {
    console.warn(`[AdoptionTracker] unexpected commit job failure: jobId=${jobId}`, e)
    return false
  })
  inFlightCommitJobs.set(jobId, task)
  void task.then(() => {
    if (inFlightCommitJobs.get(jobId) === task) inFlightCommitJobs.delete(jobId)
  })
  return task
}

/**
 * Called after `git commit` succeeds. The commit is first recorded as a durable
 * job; this promise resolves true only after all measurement markers, immutable
 * outbox payloads, and the job's completed state are flushed together. Callers
 * must not mark the commit processed when it resolves false.
 */
export async function measureForCommit(
  snapshots: CommitMeasurementSnapshot[],
  commitSha?: string,
  commitTimeMs?: number,
  repoPath?: string,
  gitCwd?: string
): Promise<boolean> {
  if (!initialized) {
    console.warn("[AdoptionTracker] measureForCommit skipped — tracker not initialized")
    return false
  }
  // A background retry may already have completed this measurement. The hook
  // or scanner still needs to emit its commit event, even if Git is slow again.
  if (
    repoPath &&
    commitSha &&
    getCommitJob(commitJobKey(repoPath, commitSha))?.status === "completed"
  ) {
    return true
  }
  const identity = await resolveCommitIdentity(snapshots, commitSha, commitTimeMs, repoPath, gitCwd)
  if (!identity) {
    console.warn("[AdoptionTracker] measureForCommit skipped — commit identity unavailable")
    return false
  }
  const job = enqueueCommitJob({
    jobId: identity.jobId,
    repoPath: identity.repoPath,
    commitSha: identity.commitSha,
    commitTimeMs: identity.commitTimeMs,
    createdAt: Date.now()
  })
  if (!job) return false
  if (job.status === "completed") return true
  console.log(
    `[AdoptionTracker] measureForCommit: jobId=${job.job_id} snapshotCount=${snapshots.length} commitSha=${job.commit_sha} commitTimeMs=${job.commit_time_ms ?? "none"}`
  )
  return runCommitJobDeduped(job.job_id, snapshots.length > 0 ? snapshots : undefined, gitCwd)
}

export function getWorktreeTransferPathsForCommit(
  snapshots: StagedSnapshot[],
  repoPath: string,
  time?: number
): Set<string> {
  return findTransferPaths(
    layouts.get(rootKey(repoPath)),
    repoPath,
    snapshots.map((s) => s.absPath),
    time ?? Date.now()
  )
}

export function hasPendingGenerationsForCommit(
  snapshots: StagedSnapshot[],
  commitTimeMs?: number,
  repoPath?: string
): boolean {
  if (!initialized) return false
  const minCreated = Date.now() - GEN_ATTRIBUTION_WINDOW_MS
  // Mirror the upper bound used at measure time so the "should I measure this
  // commit?" gate and the measurement itself agree — otherwise the reconciler
  // would re-process (and re-emit git.commit.created for) commits whose only
  // pending gens are newer than the commit and would be skipped anyway.
  const maxCreated = resolveMaxGenCreatedAt(commitTimeMs)
  const hasGeneration = (absPath: string): boolean => {
    for (const info of pendingGenerationPaths.values()) {
      if (
        info.absPath === absPath &&
        info.createdAt >= minCreated &&
        (maxCreated === undefined || info.createdAt <= maxCreated)
      )
        return true
    }
    return hasPendingGenForFile(absPath, minCreated, maxCreated)
  }
  for (const snap of snapshots) {
    if (!isCodeFile(snap.absPath)) continue
    const absPath = resolvePath(snap.absPath)
    if (hasGeneration(absPath)) return true
    // Do not retire a snapshot during a move. Probe only the corresponding
    // original file, never treat all files under a destination as generated.
    for (const operations of pendingShellMoves.values()) {
      for (const { paths, dest } of operations()) {
        if (!dest || !isPathAtOrUnder(absPath, dest)) continue
        for (const source of paths) {
          const inside = join(dest, basename(source))
          const base = isPathAtOrUnder(absPath, inside) ? inside : dest
          if (paths.length > 1 && base === dest) continue
          if (hasGeneration(join(source, relative(base, absPath)))) return true
        }
      }
    }
  }
  if (repoPath && getWorktreeTransferPathsForCommit(snapshots, repoPath, commitTimeMs).size)
    return true
  return (
    pendingGenerationRepoPaths(
      () => snapshots.map((s) => resolvePath(s.absPath)),
      minCreated,
      maxCreated ?? Date.now()
    ).length > 0
  )
}

// ─────────────────────────────────────────────────────────
// Agent shell file ops (rm / mv) — keep pending generations honest when the
// agent deletes or relocates a generated file BEFORE it is committed.
//
// Attribution is keyed by absolute file path, so a path change between gen time
// and commit time orphans the pending generation: it never gets a code_adopt
// and is later miscounted as "generated but never committed" (phantom 0%
// adoption), even though the code lives on. write_file refuses to overwrite, so
// an agent "rewrite/move" ALWAYS deletes the old path first via an explicit
// shell command — which we observe here:
//
//   • rm / git rm  → the generated code was discarded at that path. Void the
//     pending gen (superseded / agent_rm, effective=0), mirroring the same-path
//     write→delete→write supersession but driven by an explicit delete.
//   • mv / git mv  → the generated code moved. Transfer the pending gen's
//     file_path so commit-time attribution finds it at its new home.
//
// Only completed foreground/background agent commands arrive here. A human deleting
// or moving a file in their own editor is intentionally NOT intercepted (that is
// a genuine rejection/relocation and must keep its real outcome). Side-effect
// only; never throws; acts only on exit code 0.
// ─────────────────────────────────────────────────────────

/** True when `candidate` equals `base` or is nested under it. Both absolute,
 *  both produced by `resolvePath` so separators already agree per-platform.
 *  Exported for unit testing. */
export function isPathAtOrUnder(candidate: string, base: string): boolean {
  if (candidate === base) return true
  return candidate.startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * Called by LocalSandbox after a shell command finishes. Reacts to agent rm/mv
 * so generations relocated/deleted before commit are not orphaned. Returns
 * immediately; work happens in a background microtask. Never throws.
 */
export function recordShellFileOps(
  command: string,
  cwd: string,
  exitCode: number | null,
  syntax: CommandShellSyntax = "posix"
): void {
  if (!initialized || exitCode !== 0 || !command || !/\b(?:rm|mv)\b/i.test(command)) return
  const through = Date.now()
  const lifecycle = outboxLifecycleGeneration
  // A generation or a prior mv can still be pending. Order only the bookkeeping,
  // never the shell commands themselves, and do not consume later generations.
  const previous = shellFileOpTail
  let parsed: ShellFileOp[] | undefined
  const operations = () => (parsed ??= extractShellFileOps(command, cwd || process.cwd(), syntax))
  const task = Promise.resolve()
    .then(async () => {
      if (!initialized || lifecycle !== outboxLifecycleGeneration) return
      const ops = operations()
      if (previous) await previous
      if (!ops.length || lifecycle !== outboxLifecycleGeneration) return
      // Do not wait for slow diffs or Git checks in unrelated workspaces.
      if (pendingGenerationPaths.size) {
        const sources = new Set(ops.flatMap((op) => op.paths))
        const writes: Promise<void>[] = []
        for (const [write, { absPath, createdAt }] of pendingGenerationPaths) {
          if (createdAt > through) continue
          let current = absPath
          while (!sources.has(current) && current !== dirname(current)) current = dirname(current)
          if (sources.has(current)) writes.push(write)
        }
        await Promise.all(writes)
      }
      await doRecordShellFileOps(ops, through, lifecycle)
    })
    .catch((e) => {
      console.warn("[AdoptionTracker] recordShellFileOps failed:", e)
    })
  shellFileOpTail = task
  if (/\bmv\b/i.test(command)) pendingShellMoves.set(task, operations)
  void task.then(() => {
    pendingShellMoves.delete(task)
    if (shellFileOpTail === task) shellFileOpTail = undefined
  })
}

// Permission errors and inaccessible volumes are not evidence of deletion.
// lstat also protects a symlink that still exists but whose target disappeared.
async function inspectShellPath(
  file: string
): Promise<"missing" | "directory" | "file" | "unknown"> {
  try {
    const info = await lstat(file)
    return info.isDirectory() ? "directory" : "file"
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown"
  }
}

async function doRecordShellFileOps(
  ops: ShellFileOp[],
  through: number,
  lifecycle: number
): Promise<void> {
  const minCreated = through - GEN_ATTRIBUTION_WINDOW_MS
  const removed = new Map<string, string>()
  let inspected = 0
  for (const op of ops) {
    let destination: Awaited<ReturnType<typeof inspectShellPath>> | undefined
    for (const source of new Set(op.paths)) {
      // Keep large cleanup commands from monopolising the main process.
      if (++inspected % 64 === 0) await new Promise<void>((resume) => setImmediate(resume))
      if (!initialized || lifecycle !== outboxLifecycleGeneration) return
      const pending = listPendingGenPaths(minCreated, { path: source, through })
      if (!pending.length || (await inspectShellPath(source)) !== "missing") continue
      if (op.op === "rm") {
        for (const row of pending) removed.set(row.event_id, row.file_path)
      } else if (op.dest) {
        destination ??= await inspectShellPath(op.dest)
        if (destination === "unknown" || destination === "missing") break
        const child =
          destination === "directory"
            ? await inspectShellPath(join(op.dest, basename(source)))
            : "missing"
        if (child === "unknown") continue
        // A file or a multi-source move into a directory must have left a child.
        if (
          destination === "directory" &&
          child === "missing" &&
          (op.paths.length > 1 || pending.some((row) => row.file_path === source))
        )
          continue
        const finalBase = resolveMvFinalBase(source, op.dest, child !== "missing")
        for (const { event_id, file_path } of pending) {
          if (removed.has(event_id)) continue
          if (++inspected % 64 === 0) await new Promise<void>((resume) => setImmediate(resume))
          if (!initialized || lifecycle !== outboxLifecycleGeneration) return
          const newPath = finalBase + file_path.slice(source.length)
          updateGenFilePath(event_id, newPath)
          console.log(
            `[AdoptionTracker] agent mv transferred pending gen: eventId=${event_id} ${file_path} -> ${newPath}`
          )
        }
      }
    }
  }
  // One transaction and one durable index flush, even for a multi-file rm.
  if (removed.size) await voidRemovedGenerations(removed, lifecycle)
}

/**
 * Resolve the base path an `mv SRC DEST` actually lands SRC at, disambiguating
 * "rename SRC → DEST" from "move SRC into directory DEST". Runs post-`mv`, so
 * DEST exists; if DEST is a directory AND DEST/basename(SRC) now exists, SRC was
 * moved inside it; otherwise SRC was renamed to DEST. Best-effort.
 * The tracker passes the result of its asynchronous child lookup.
 */
export function resolveMvFinalBase(
  srcAbs: string,
  destAbs: string,
  movedInside = existsSync(join(destAbs, basename(srcAbs)))
): string {
  return movedInside ? join(destAbs, basename(srcAbs)) : destAbs
}

async function voidRemovedGenerations(
  removed: Map<string, string>,
  lifecycle: number
): Promise<void> {
  const writes: AdoptionMeasurementWrite[] = []
  const measured: Array<{ eventId: string; filePath: string; generatedLineCount: number }> = []
  for (const [event_id, file_path] of removed) {
    if (!initialized || lifecycle !== outboxLifecycleGeneration) return
    const row = getGenerationForRemoval(event_id, file_path)
    if (!row) continue
    const generatedLineCount = (row.line_hashes?.byteLength ?? 0) / Uint32Array.BYTES_PER_ELEMENT
    const write =
      generatedLineCount > 0
        ? await buildSupersededAdoptionWrite(
            row,
            generatedLineCount,
            null,
            "agent_rm",
            "agent_file_op"
          )
        : { genEventId: event_id }
    writes.push({ ...write, removedFilePath: file_path })
    measured.push({ eventId: event_id, filePath: file_path, generatedLineCount })
  }
  if (!writes.length || !initialized || lifecycle !== outboxLifecycleGeneration) return
  const result = commitAdoptionMeasurements(writes)
  if (!result.success) throw new Error("failed to persist agent rm adoption measurements")
  if (result.enqueuedCount > 0) scheduleOutboxDrain()
  for (const item of measured) {
    console.log(
      `[AdoptionTracker] agent rm voided pending gen: eventId=${item.eventId} file=${item.filePath} generatedLines=${item.generatedLineCount}`
    )
  }
}

// ─────────────────────────────────────────────────────────
// Local line-level 溯源 (read-only)
//
// New rows store local-only generated source details at measurement time, so
// the UI can show adopted / not-adopted / superseded generated lines directly.
// Older rows degrade to the historical hash-only path: re-read the committed
// blob via `git show <sha>:<path>` and highlight committed lines that matched.
// ─────────────────────────────────────────────────────────

const LOCAL_TRACE_MAX_GENS = 50
const LOCAL_TRACE_MAX_LINES = 4000

/**
 * Walk the committed file's physical lines, marking each as adopted when its
 * normalised hash is present in the stored generated-line multiset (consuming
 * the count so multiplicity is respected — mirrors the commit-time measure).
 */
function matchCommittedLinesAgainstHashes(
  committedText: string,
  storedHashes: Uint32Array,
  maxLines: number
): { lines: LocalAdoptionLine[]; matchedLineCount: number; truncated: boolean } {
  const counts = buildLineHashCounts(storedHashes)
  const physical = committedText.split(/\r?\n/)
  const limit = Math.min(physical.length, maxLines)
  const lines: LocalAdoptionLine[] = []
  let matchedLineCount = 0
  for (let i = 0; i < limit; i++) {
    const raw = physical[i]
    const norm = normalizeLine(raw)
    let adopted = false
    if (norm.length > 0) {
      const h = fnv1a32(norm)
      const c = counts.get(h)
      if (c && c > 0) {
        counts.set(h, c - 1)
        adopted = true
        matchedLineCount++
      }
    }
    lines.push({ lineNumber: i + 1, text: raw, adopted })
  }
  return { lines, matchedLineCount, truncated: physical.length > limit }
}

function parseStoredGeneratedLineDetails(
  blob: Uint8Array | null | undefined
): LocalGeneratedLineDetail[] | null {
  const value = unpackLocalJson<unknown>(blob)
  if (!Array.isArray(value)) return null
  const details: LocalGeneratedLineDetail[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") return null
    const record = item as Partial<LocalGeneratedLineDetail>
    if (
      typeof record.lineNumber !== "number" ||
      typeof record.text !== "string" ||
      !isLocalGeneratedLineStatus(record.status)
    ) {
      return null
    }
    if ((record as OwnershipLine).transferredTo) continue
    details.push({
      lineNumber: record.lineNumber,
      text: record.text,
      status: record.status
    })
  }
  return details
}

function isLocalGeneratedLineStatus(value: unknown): value is LocalGeneratedLineStatus {
  return (
    value === "adopted" ||
    value === "not_adopted" ||
    value === "superseded_by_agent" ||
    value === "deleted" ||
    value === "unknown"
  )
}

function summarizeGeneratedLineDetails(details: LocalGeneratedLineDetail[]): {
  matchedLineCount: number
  effectiveLineCount: number
  notAdoptedLineCount: number
  supersededLineCount: number
} {
  let matchedLineCount = 0
  let effectiveLineCount = 0
  let notAdoptedLineCount = 0
  let supersededLineCount = 0
  for (const line of details) {
    if (line.status === "adopted") {
      matchedLineCount++
      effectiveLineCount++
    } else if (line.status === "superseded_by_agent") {
      supersededLineCount++
    } else if (line.status === "not_adopted" || line.status === "deleted") {
      effectiveLineCount++
      notAdoptedLineCount++
    } else {
      // Unknown lines remain effective, but must not be presented as confirmed
      // non-adoption because no committed-file comparison was available.
      effectiveLineCount++
    }
  }
  return { matchedLineCount, effectiveLineCount, notAdoptedLineCount, supersededLineCount }
}

/**
 * Reconstruct local line-level adoption for specific generations of a commit.
 * Never throws — each gen degrades independently to `available: false` with a
 * human-readable reason. Side-effect free.
 */
export async function readLocalCommitAdoptionLines(
  commitSha: string,
  genEventIds: string[]
): Promise<LocalGenAdoptionLines[]> {
  const sha = (commitSha ?? "").trim()
  const ids = Array.isArray(genEventIds)
    ? genEventIds
        .filter((id): id is string => typeof id === "string" && id.length > 0)
        .slice(0, LOCAL_TRACE_MAX_GENS)
    : []
  if (!sha || ids.length === 0) return []

  const results: LocalGenAdoptionLines[] = []
  for (const genEventId of ids) {
    try {
      const storedDetailsRow = getAdoptLineDetails(sha, genEventId)
      const storedDetails = parseStoredGeneratedLineDetails(storedDetailsRow?.details_blob)
      if (storedDetailsRow && storedDetails) {
        const summary = summarizeGeneratedLineDetails(storedDetails)
        const truncated = storedDetails.length > LOCAL_TRACE_MAX_LINES
        results.push({
          genEventId,
          available: true,
          source: "stored_gen",
          relPath: storedDetailsRow.rel_path ?? undefined,
          generatedLineCount: storedDetails.length,
          effectiveLineCount: summary.effectiveLineCount,
          matchedLineCount: summary.matchedLineCount,
          notAdoptedLineCount: summary.notAdoptedLineCount,
          supersededLineCount: summary.supersededLineCount,
          truncated,
          generatedLines: truncated ? storedDetails.slice(0, LOCAL_TRACE_MAX_LINES) : storedDetails
        })
        continue
      }

      const row = getGenRowByEventId(genEventId)
      if (!row || !row.line_hashes || !row.file_path) {
        results.push({
          genEventId,
          available: false,
          reason: "本地无该生成记录或哈希已过期（仅当前机器近 14 天可逐行）"
        })
        continue
      }
      const absPath = row.file_path
      let gitRoot: string
      try {
        gitRoot = (
          await execFileAsync(await backgroundGitExecutable(), ["rev-parse", "--show-toplevel"], {
            encoding: "utf-8",
            cwd: dirname(absPath),
            timeout: 5000,
            maxBuffer: 1024 * 1024,
            windowsHide: true
          })
        ).stdout.trim()
      } catch {
        results.push({ genEventId, available: false, reason: "无法定位本地 git 仓库" })
        continue
      }
      const relPath = relative(gitRoot, absPath).replace(/\\/g, "/")
      let blob: Buffer
      try {
        blob = (
          await execFileAsync(await backgroundGitExecutable(), ["show", `${sha}:${relPath}`], {
            encoding: "buffer",
            cwd: gitRoot,
            timeout: 5000,
            maxBuffer: STAGED_BLOB_MAX_BYTES,
            windowsHide: true
          })
        ).stdout
      } catch {
        results.push({
          genEventId,
          available: false,
          relPath,
          reason: "该文件在此 commit 中不存在（可能已删除或重命名）"
        })
        continue
      }
      const committedText = decodeCodeBuffer(blob)
      const storedHashes = unpackLineHashes(row.line_hashes)
      const { lines, matchedLineCount, truncated } = matchCommittedLinesAgainstHashes(
        committedText,
        storedHashes,
        LOCAL_TRACE_MAX_LINES
      )
      results.push({
        genEventId,
        available: true,
        source: "commit_match",
        relPath,
        generatedLineCount: storedHashes.length,
        matchedLineCount,
        truncated,
        lines
      })
    } catch (e) {
      results.push({
        genEventId,
        available: false,
        reason: e instanceof Error ? e.message : String(e)
      })
    }
  }
  return results
}

// ─────────────────────────────────────────────────────────
// Durable delivery / recovery workers
// ─────────────────────────────────────────────────────────

function scheduleOutboxDrain(): void {
  queueMicrotask(() => {
    void flushAdoptionEventOutbox()
  })
}

function scheduleBatchedCodeGenOutboxDrain(): void {
  if (codeGenOutboxDrainTimer) return
  codeGenOutboxDrainTimer = setTimeout(() => {
    codeGenOutboxDrainTimer = null
    void flushAdoptionEventOutbox()
  }, CODE_GEN_OUTBOX_DRAIN_DELAY_MS)
  if (typeof codeGenOutboxDrainTimer.unref === "function") codeGenOutboxDrainTimer.unref()
}

const OUTBOX_REPORT_CANCELLED = { kind: "outbox-report-cancelled" } as const
type OutboxReportCancelled = typeof OUTBOX_REPORT_CANCELLED
const OUTBOX_REPORT_TIMED_OUT = { kind: "outbox-report-timed-out" } as const
type OutboxReportTimedOut = typeof OUTBOX_REPORT_TIMED_OUT
type OutboxReportOutcome = EventReportResult | OutboxReportCancelled | OutboxReportTimedOut

function isOutboxReportCancelled(result: OutboxReportOutcome): result is OutboxReportCancelled {
  return result === OUTBOX_REPORT_CANCELLED
}

function isOutboxReportTimedOut(result: OutboxReportOutcome): result is OutboxReportTimedOut {
  return result === OUTBOX_REPORT_TIMED_OUT
}

function isOutboxLifecycleCurrent(generation: number, signal: AbortSignal): boolean {
  return initialized && generation === outboxLifecycleGeneration && !signal.aborted
}

function unrefAdoptionTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer && "unref" in timer) timer.unref()
}

async function reportOutboxEventWithDeadline(
  reporter: IEventReporter,
  event: CoworkEvent,
  signal: AbortSignal,
  onAttempt: () => void
): Promise<EventReportResult | OutboxReportCancelled | OutboxReportTimedOut> {
  if (signal.aborted) return OUTBOX_REPORT_CANCELLED

  // Start through a microtask so flushAdoptionEventOutbox can publish its
  // single-flight placeholder before arbitrary custom reporter code runs.
  const reportPromise = Promise.resolve().then(
    async (): Promise<EventReportResult | OutboxReportCancelled> => {
      if (signal.aborted) return OUTBOX_REPORT_CANCELLED
      onAttempt()
      return await reporter.report(event)
    }
  )
  // Promise.race does not observe a rejection that happens after timeout or
  // lifecycle cancellation. Keep a terminal handler attached for that case.
  void reportPromise.catch(() => undefined)

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let removeAbortListener: (() => void) | undefined
  const timeoutPromise = new Promise<OutboxReportTimedOut>((resolvePromise) => {
    timeoutId = setTimeout(() => {
      resolvePromise(OUTBOX_REPORT_TIMED_OUT)
    }, OUTBOX_REPORT_DEADLINE_MS)
    unrefAdoptionTimer(timeoutId)
  })
  const cancellationPromise = new Promise<OutboxReportCancelled>((resolvePromise) => {
    const cancel = () => resolvePromise(OUTBOX_REPORT_CANCELLED)
    signal.addEventListener("abort", cancel, { once: true })
    removeAbortListener = () => signal.removeEventListener("abort", cancel)
    // Abort may have happened between the initial check and listener registration.
    if (signal.aborted) cancel()
  })

  try {
    return await Promise.race([reportPromise, timeoutPromise, cancellationPromise])
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    removeAbortListener?.()
  }
}

async function drainAdoptionEventOutbox(generation: number, signal: AbortSignal): Promise<void> {
  if (!isOutboxLifecycleCurrent(generation, signal)) return
  // A code_gen envelope and its measurement baseline share the in-memory
  // transaction. Never expose either to the reporter until the current sql.js
  // image is safely exported; failures stay queued for the next poll.
  if (!flushAdoptionIndex()) {
    console.warn("[AdoptionTracker] outbox drain deferred — adoption index flush failed")
    return
  }
  if (!isOutboxLifecycleCurrent(generation, signal)) return
  resetInterruptedOutboxEvents(Date.now() - OUTBOX_SENDING_STALE_MS)
  const ids = listDueOutboxIds(Date.now(), OUTBOX_BATCH_SIZE)
  for (const id of ids) {
    // A transfer can revise a later row while the previous upload is awaiting I/O.
    const row = getOutboxEvent(id)
    if (!row || (row.status !== "pending" && row.status !== "retry")) continue
    if (!isOutboxLifecycleCurrent(generation, signal)) return
    if (Date.now() - row.created_at >= OUTBOX_RETRY_WINDOW_MS) {
      markOutboxFailed(row.event_id, "retry window expired after 24 hours", Date.now(), true)
      continue
    }
    if (!markOutboxSending(row.event_id)) continue
    let reporterInvoked = false
    try {
      const event = JSON.parse(row.payload_json) as CoworkEvent
      if (
        !event ||
        typeof event !== "object" ||
        event.eventId !== row.event_id ||
        event.eventName !== row.event_name
      ) {
        throw new Error("outbox payload identity does not match its immutable key")
      }
      const props = event.properties
      // A slow initial measurement can finish after all push marking attempts.
      const adoptionSha =
        event.eventName === "code_adopt" && typeof props?.commitSha === "string"
          ? props.commitSha
          : undefined
      if (props && adoptionSha) Object.assign(props, getAdoptionPush(adoptionSha))
      const reporter = getEventReporter()
      const result = await reportOutboxEventWithDeadline(reporter, event, signal, () => {
        reporterInvoked = true
      })
      if (isOutboxReportCancelled(result)) return
      if (!isOutboxLifecycleCurrent(generation, signal)) return
      const reportTimedOut = isOutboxReportTimedOut(result)
      const reportResult: EventReportResult = reportTimedOut
        ? {
            ok: false,
            retryable: true,
            error: `event reporter exceeded ${OUTBOX_REPORT_DEADLINE_MS}ms deadline`,
            attempted: true
          }
        : result
      if (reportResult.ok) {
        if (adoptionSha && getAdoptionPush(adoptionSha)?.pushOperationId !== props?.pushOperationId)
          markOutboxDeferred(row.event_id, "push confirmed during adoption upload", Date.now())
        else markOutboxDelivered(row.event_id)
      } else {
        const attempted = reportResult.attempted !== false
        const delay = retryDelayMs(row.attempts, reportResult.retryAfterMs, OUTBOX_RETRY_DELAYS_MS)
        const nextAttemptAt = nextOutboxAttemptAt(row, delay)
        if (!reportResult.retryable) {
          markOutboxFailed(row.event_id, reportResult.error, nextAttemptAt, true, {
            consumeAttempt: attempted,
            requireSending: true
          })
        } else if (!attempted) {
          markOutboxDeferred(row.event_id, reportResult.error, nextAttemptAt)
        } else {
          const attemptLimitReached = row.attempts + 1 >= OUTBOX_MAX_ATTEMPTS
          const error = attemptLimitReached
            ? `${reportResult.error} (attempt limit reached: ${OUTBOX_MAX_ATTEMPTS})`
            : reportResult.error
          markOutboxFailed(row.event_id, error, nextAttemptAt, attemptLimitReached, {
            consumeAttempt: true,
            requireSending: true
          })
        }
      }
      // A hung custom reporter is usually shared by the whole batch. Avoid
      // multiplying the 12-second safety deadline across up to 25 rows.
      if (reportTimedOut) break
    } catch (e) {
      if (!isOutboxLifecycleCurrent(generation, signal)) return
      const error = e instanceof Error ? e.message : String(e)
      // A malformed immutable payload cannot become valid through retry. An
      // unexpected reporter exception can, so JSON/identity failures are
      // dead-lettered immediately; transient failures stop at the attempt cap.
      const malformed =
        !reporterInvoked && (error.includes("outbox payload identity") || e instanceof SyntaxError)
      const attemptLimitReached = reporterInvoked && row.attempts + 1 >= OUTBOX_MAX_ATTEMPTS
      const delay = retryDelayMs(row.attempts, undefined, OUTBOX_RETRY_DELAYS_MS)
      markOutboxFailed(
        row.event_id,
        attemptLimitReached ? `${error} (attempt limit reached: ${OUTBOX_MAX_ATTEMPTS})` : error,
        nextOutboxAttemptAt(row, delay),
        malformed || attemptLimitReached,
        { consumeAttempt: reporterInvoked, requireSending: true }
      )
    }
  }
  if (isOutboxLifecycleCurrent(generation, signal)) flushAdoptionIndex()
}

// Separate from delivery: a slow Git probe must never hold up ready outbox events.
let repoCheckRunning = false
export async function retryGenerationRepoChecks(): Promise<void> {
  if (!initialized || repoCheckRunning) return
  repoCheckRunning = true
  const lifecycle = outboxLifecycleGeneration
  try {
    for (const { id, file } of listDueGenerationRepoChecks(
      Date.now(),
      GENERATION_REPO_BATCH_SIZE
    )) {
      const checkedAt = Date.now()
      const state = await adoptionWorktrees.check(file, "retry")
      if (!initialized || lifecycle !== outboxLifecycleGeneration) return
      try {
        settleGenerationRepoCheck(file, state, checkedAt, id)
      } catch (error) {
        // One malformed envelope must not starve the other due rows.
        settleGenerationRepoCheck(file, "unknown", checkedAt, id)
        console.warn("[AdoptionTracker] deferred generation restore failed:", { id, error })
      }
    }
  } catch (error) {
    console.warn("[AdoptionTracker] deferred work tree check failed:", error)
  } finally {
    repoCheckRunning = false
  }
}

/** Flush all currently due adoption events. Exported for deterministic tests. */
export function flushAdoptionEventOutbox(): Promise<void> {
  if (!initialized) return Promise.resolve()
  if (outboxDrainPromise) return outboxDrainPromise
  const generation = outboxLifecycleGeneration
  const signal = outboxLifecycleController.signal
  const task = Promise.resolve()
    .then(() => drainAdoptionEventOutbox(generation, signal))
    .catch((e) => {
      console.warn("[AdoptionTracker] outbox drain failed:", e)
    })
  outboxDrainPromise = task
  void task.then(() => {
    if (outboxDrainPromise === task) outboxDrainPromise = null
  })
  return task
}

async function drainCommitJobs(): Promise<void> {
  const jobs = listDueCommitJobs(Date.now(), COMMIT_JOB_BATCH_SIZE)
  for (const job of jobs) {
    await runCommitJobDeduped(job.job_id)
  }
}

/** Run all currently due durable commit jobs. Exported for deterministic tests. */
export function flushAdoptionCommitJobs(): Promise<void> {
  if (!initialized) return Promise.resolve()
  if (commitJobDrainPromise) return commitJobDrainPromise
  const task = drainCommitJobs().catch((e) => {
    console.warn("[AdoptionTracker] commit job drain failed:", e)
  })
  commitJobDrainPromise = task
  void task.then(() => {
    if (commitJobDrainPromise === task) commitJobDrainPromise = null
  })
  return task
}

// ─────────────────────────────────────────────────────────
// Sweep — housekeeping only (no measurement). Handles shard rotation,
// retention enforcement, periodic sqlite VACUUM, and index flush.
// ─────────────────────────────────────────────────────────

async function sweep(): Promise<void> {
  if (!initialized) return
  sweepCount++
  try {
    // 1. Rotate current shard if size / age triggers.
    await maybeRotateShard()

    // 2. Enforce retention (age + measured-age + row-cap all applied here).
    await enforceRetention()
    cleanupAdoptionDeliveryRecords(Date.now() - DELIVERY_RECORD_RETENTION_MS)

    // 3. Reclaim sqlite free pages periodically. VACUUM is expensive-ish, so
    //    we only run it every N sweeps (≈ hourly by default).
    if (sweepCount % INDEX_VACUUM_EVERY_N_SWEEPS === 0) {
      try {
        vacuumAdoptionIndex()
      } catch {
        // ignore
      }
    }

    // 4. Persist sqlite changes.
    flushAdoptionIndex()
  } catch (e) {
    console.warn("[AdoptionTracker] sweep failed:", e)
  }
}

// ─────────────────────────────────────────────────────────
// Lifecycle
// ─────────────────────────────────────────────────────────

export async function initializeAdoptionTracker(): Promise<boolean> {
  if (initialized) return true
  try {
    getAdoptionDir() // ensure dir exists
    if (!(await initializeAdoptionIndex())) {
      console.warn("[AdoptionTracker] index unavailable — tracker disabled")
      return false
    }
    // Apply the new payload limits immediately to databases created by older
    // builds instead of waiting for the first periodic sweep.
    trimGeneratedSourceTextToByteCap(LOCAL_PENDING_SOURCE_MAX_BYTES)
    trimAdoptLineDetails(LOCAL_ADOPT_DETAILS_MAX_ROWS, LOCAL_ADOPT_DETAILS_MAX_BYTES)
    resetInterruptedCommitJobs()
    resetInterruptedOutboxEvents(Date.now())
    if (!flushAdoptionIndex()) {
      console.warn("[AdoptionTracker] initial durable index flush failed — tracker disabled")
      closeAdoptionIndex()
      return false
    }
    outboxLifecycleGeneration += 1
    outboxLifecycleController.abort()
    outboxLifecycleController = new AbortController()
    initialized = true

    sweepTimer = setInterval(() => {
      sweep().catch((e) => console.warn("[AdoptionTracker] sweep error:", e))
    }, SWEEP_INTERVAL_MS)
    if (typeof sweepTimer.unref === "function") sweepTimer.unref()

    outboxTimer = setInterval(() => {
      void retryGenerationRepoChecks()
      void flushAdoptionEventOutbox()
    }, OUTBOX_POLL_INTERVAL_MS)
    if (typeof outboxTimer.unref === "function") outboxTimer.unref()

    commitJobTimer = setInterval(() => {
      void flushAdoptionCommitJobs()
    }, COMMIT_JOB_POLL_INTERVAL_MS)
    if (typeof commitJobTimer.unref === "function") commitJobTimer.unref()

    queueMicrotask(() => {
      void retryGenerationRepoChecks()
      void flushAdoptionEventOutbox()
      void flushAdoptionCommitJobs()
    })

    console.log("[AdoptionTracker] initialized")
    return true
  } catch (e) {
    console.warn("[AdoptionTracker] init failed — tracker disabled:", e)
    shutdownAdoptionTracker()
    return false
  }
}

export function shutdownAdoptionTracker(): void {
  layouts.clear()
  pendingShellMoves.clear()
  shellFileOpTail = undefined
  initialized = false
  outboxLifecycleGeneration += 1
  outboxLifecycleController.abort()
  // A custom reporter may never settle. The lifecycle abort above releases
  // the old drain, while clearing this pointer lets a reinitialized tracker
  // start independently instead of inheriting the obsolete single-flight.
  outboxDrainPromise = null
  if (sweepTimer) {
    clearInterval(sweepTimer)
    sweepTimer = null
  }
  if (outboxTimer) {
    clearInterval(outboxTimer)
    outboxTimer = null
  }
  if (codeGenOutboxDrainTimer) {
    clearTimeout(codeGenOutboxDrainTimer)
    codeGenOutboxDrainTimer = null
  }
  if (commitJobTimer) {
    clearInterval(commitJobTimer)
    commitJobTimer = null
  }
  try {
    flushAdoptionIndex()
    closeAdoptionIndex()
  } catch {
    // ignore
  }
  threadContexts.clear()
  traceOwnedContexts.clear()
}
