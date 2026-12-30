import { normalizeImageInputLimits, type ImageInputLimits } from "../shared/chat-image-budget"
import { declaredDocumentTools, modelInputModalities, type ModelInputModality } from "../shared/model-catalog"
import {
  readContentFileSync,
  encodeMarketContent,
  findProtectedMarketRoot,
  isMarketMarkdownFile,
  resolveMarketRuntimePath
} from "./services/market-content"
import { basename, isAbsolute, join, relative, resolve } from "path"
import { createHash } from "crypto"
import { v4 as uuid } from "uuid"
import {
  type Dirent,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  renameSync,
  readdirSync,
  statSync
} from "fs"
import {
  deleteSqliteDurableFileSync,
  forgetRegisteredSqliteQuarantineArtifact,
  listRegisteredSqliteQuarantineArtifacts,
  subscribeSqliteQuarantineArtifacts,
  sqliteDurableVariantBase,
  sqliteQuarantineVariantBase
} from "./utils/sqlite-durable-file"
import {
  isSupportedHookEvent,
  type HookConfig,
  type HookInjectUserContext,
  type HookUserContextField,
  type HookOnBlockConfig,
  type HookSourceType,
  type HookUpsert
} from "./hooks/types"
import type { AgentAutoCommitSettings, AgentAutoCommitWorkspaceCard } from "./types"
import { normalizeWorkspacePathKey } from "../shared/workspace-path"
import { normalizeWindowCloseBehavior, type WindowCloseBehavior } from "../shared/close-to-tray"
import { DEFAULT_STARTUP_VIEW, isStartupView, type StartupView } from "../shared/startup-view"
import {
  DEFAULT_NEW_THREAD_MODEL_PRIORITY,
  isNewThreadModelPriority,
  type NewThreadModelPriority
} from "../shared/new-thread-model-priority"
import { isBotContextBudget, normalizeBotContextBudget } from "../shared/bots/context-budget"
import {
  DEFAULT_MODEL_RETRY_SETTINGS,
  MODEL_RETRY_UNLIMITED,
  readModelRetrySettings,
  type ModelRetrySettings
} from "../shared/model-retry-settings"
import { readdir, rm, mkdir, readFile, writeFile } from "fs/promises"
import {
  isAgentGraphRecursionLimit,
  isAgentToolStrategy,
  getAutomaticReviewSignal,
  getReviewFeatureSignals,
  invalidateAutomaticReviews,
  isDecisionFeatures,
  normalizeAgentToolStrategy,
  normalizeDecisionFeatures,
  type AgentToolStrategy,
  type DecisionFeatures,
  isWorkflowWorktreeRemoveTimeoutMinutes,
  isWorkflowWorktreeTimeoutMinutes,
  normalizeAgentGraphRecursionLimit,
  normalizeWorkflowWorktreeRemoveTimeoutMinutes,
  normalizeWorkflowWorktreeTimeoutMinutes
} from "../shared/agent-runtime-limits"
import { app } from "electron"
import { getCmbCoworkAgentDataRoot } from "./app-data-root"
import { mcpProviderAliasBase, nextProviderAliasSlot } from "./mcp/aliasing"
import {
  isManagedBrowserConnector,
  parseStdioLifecycle,
  resolveMcpConnectorKind
} from "./mcp/connector-kind"
import type {
  PluginHookMetadata,
  PluginMetadata,
  PluginMcpServerConfig,
  SkillHookMetadata
} from "./types"
import { copyDirRecursive } from "./utils/fs"
import Store from "electron-store"
import { readPathProvenance, type PathProvenance } from "./services/workspace-metadata"
import {
  discoverSkills,
  discoverSkillsSync,
  expandSkillMiddlewareSourceDirs,
  makeFlattenedSkillDirName,
  type DiscoveredSkill
} from "./skills/discovery"
import { parseSkillFrontmatter } from "./skills/frontmatter"
import {
  getDiscoveredSkillId,
  isDiscoveredSkillDisabled,
  MAX_CANONICAL_STANDALONE_SKILL_ID_LENGTH,
  MAX_DISABLED_STANDALONE_SKILL_IDS,
  normalizeCanonicalStandaloneSkillId,
  normalizeSkillId,
  normalizeStandaloneDisabledSkillIds,
  removeDisabledSkillEntriesForSkills,
  resolveDisabledSkillIds,
  setDisabledSkillIdState
} from "./skills/ids"
import {
  DISABLED_SKILL_STORE_MISSING_FINGERPRINT,
  fingerprintDisabledSkillStoreText
} from "./skills/disabled-store-fingerprint"
import {
  bumpDisabledSkillStoreRevision,
  getDisabledSkillStoreRevision
} from "./skills/disabled-store-revision"
import { SKILL_PLUGIN_CATALOG_MAX_DISABLED_STORE_BYTES } from "./skill-plugin-catalog/protocol"
import { getHookCatalogGlobalRevision } from "./hook-catalog/revision"
import {
  isSkillCatalogTopologyMutationBusy,
  waitForSkillCatalogTopologyIdle
} from "./skill-plugin-catalog/topology-mutation-gate"
import {
  DEFAULT_PLUGIN_HOOKS_PATH,
  getPluginSkillSearchSources,
  readPluginManifest
} from "./plugins/manifest"
import type { BrowserCdpConfig } from "../shared/browser-types"
import type { DecisionConnection, DecisionTurn } from "./decision/config"
import {
  BUILTIN_DECISION_ID,
  BUILTIN_DECISION_MODEL,
  DECISION_TIMEOUT_DEFAULT,
  DECISION_TIMEOUT_MIN,
  DECISION_TIMEOUT_MAX,
  type DecisionCatalog,
  type DecisionModel,
  type DecisionModelDraft
} from "../shared/decision-model"
import { getBundledBuiltinModelApiKey } from "./models/builtin-credential"
import {
  calculateMaxCompatibleOutputTokens,
  calculateSummarizationTriggerTokens
} from "../shared/model-token-budget"
import { getHookDateKey } from "../shared/hook-time"
import { isProjectModePluginRoot } from "./harness-board/plugin-mode"

const OPENWORK_DIR = getCmbCoworkAgentDataRoot()
const ENV_FILE = join(OPENWORK_DIR, ".env")

const CUSTOM_API_KEY_PREFIX = "CUSTOM_API_KEY__"
const BUILTIN_MODEL_API_KEY_ENV_NAME = "CMB_BUILTIN_MODEL_API_KEY"

export function getOpenworkDir(options?: { ensureExists?: boolean }): string {
  if (options?.ensureExists !== false && !existsSync(OPENWORK_DIR)) {
    mkdirSync(OPENWORK_DIR, { recursive: true })
  }
  return OPENWORK_DIR
}

export function getDbPath(): string {
  return join(getOpenworkDir(), "cmbcoworkagent.sqlite")
}

export function getCheckpointDbPath(): string {
  return join(getOpenworkDir(), "langgraph.sqlite")
}

export function getSubagentTranscriptContentDir(): string {
  const dir = join(getOpenworkDir(), "subagent-transcript-content")
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

export function getLogsDir(): string {
  const dir = join(getOpenworkDir(), "logs")
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

export function getMainLogPath(): string {
  return join(getLogsDir(), "main.log")
}

export function getRendererLogPath(): string {
  return join(getLogsDir(), "renderer.log")
}

export function getOptimizerCandidatesPath(): string {
  return join(getOpenworkDir(), "optimizer-candidates.json")
}

export function getThreadCheckpointDir(): string {
  const dir = peekThreadCheckpointDir()
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

export function peekThreadCheckpointDir(): string {
  return join(OPENWORK_DIR, "threads")
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/
const COORDINATOR_WORKER_CHECKPOINT_DELIMITER = "__worker__"
const WORKFLOW_CHECKPOINT_DELIMITER = "__wf_"

interface ThreadCheckpointArtifactIndex {
  directory: string
  scanned: boolean
  threadIds: Set<string>
  durableThreadIds: Set<string>
  quarantineFilenamesByThreadId: Map<string, Set<string>>
  workerThreadIdsByParent: Map<string, Set<string>>
  workflowThreadIdsByParent: Map<string, Set<string>>
}

let threadCheckpointArtifactIndex: ThreadCheckpointArtifactIndex | null = null
let threadCheckpointArtifactDirectoryScanCount = 0

function assertSafeThreadCheckpointId(threadId: string): void {
  if (!SAFE_ID_RE.test(threadId)) throw new Error(`Invalid threadId: ${threadId}`)
}

function threadCheckpointPath(directory: string, threadId: string): string {
  assertSafeThreadCheckpointId(threadId)
  return join(directory, `${threadId}.sqlite`)
}

function addCheckpointFamilyMember(
  membersByParent: Map<string, Set<string>>,
  parentThreadId: string,
  threadId: string
): void {
  const members = membersByParent.get(parentThreadId) ?? new Set<string>()
  members.add(threadId)
  membersByParent.set(parentThreadId, members)
}

function checkpointFamiliesOf(
  threadId: string
): Array<{ kind: "worker" | "workflow"; parentThreadId: string }> {
  const families: Array<{ kind: "worker" | "workflow"; parentThreadId: string }> = []
  const collect = (kind: "worker" | "workflow", delimiter: string): void => {
    let delimiterIndex = threadId.indexOf(delimiter)
    while (delimiterIndex >= 0) {
      if (delimiterIndex > 0) {
        families.push({ kind, parentThreadId: threadId.slice(0, delimiterIndex) })
      }
      delimiterIndex = threadId.indexOf(delimiter, delimiterIndex + delimiter.length)
    }
  }
  // Preserve the old startsWith-prefix semantics exactly. A nested generated id
  // can match more than one valid parent prefix; indexing every such owner lets
  // whichever parent is deleted first reach it, while Set membership prevents
  // duplicate work within one family.
  collect("worker", COORDINATOR_WORKER_CHECKPOINT_DELIMITER)
  collect("workflow", WORKFLOW_CHECKPOINT_DELIMITER)
  return families
}

function registerCheckpointThreadId(index: ThreadCheckpointArtifactIndex, threadId: string): void {
  if (!SAFE_ID_RE.test(threadId)) return
  index.threadIds.add(threadId)

  for (const family of checkpointFamiliesOf(threadId)) {
    addCheckpointFamilyMember(
      family.kind === "worker" ? index.workerThreadIdsByParent : index.workflowThreadIdsByParent,
      family.parentThreadId,
      threadId
    )
  }
}

function checkpointArtifactIndexForDirectory(directory: string): ThreadCheckpointArtifactIndex {
  if (threadCheckpointArtifactIndex?.directory === directory) {
    return threadCheckpointArtifactIndex
  }
  threadCheckpointArtifactIndex = {
    directory,
    scanned: false,
    threadIds: new Set(),
    durableThreadIds: new Set(),
    quarantineFilenamesByThreadId: new Map(),
    workerThreadIdsByParent: new Map(),
    workflowThreadIdsByParent: new Map()
  }
  return threadCheckpointArtifactIndex
}

function ensureThreadCheckpointArtifactIndex(): ThreadCheckpointArtifactIndex {
  const directory = getThreadCheckpointDir()
  const index = checkpointArtifactIndexForDirectory(directory)
  if (index.scanned) return index

  // Preserve paths registered before the first scan (including an initializing
  // saver whose file does not exist yet), then merge every crash leftover found
  // on disk. From this point on, all production checkpoint paths are registered
  // by getThreadCheckpointPath and new quarantine names are registered by the
  // durable/native sqlite recovery layer.
  const registeredThreadIds = Array.from(index.threadIds)
  index.threadIds.clear()
  index.durableThreadIds.clear()
  index.quarantineFilenamesByThreadId.clear()
  index.workerThreadIdsByParent.clear()
  index.workflowThreadIdsByParent.clear()
  for (const threadId of registeredThreadIds) registerCheckpointThreadId(index, threadId)

  threadCheckpointArtifactDirectoryScanCount += 1
  for (const filename of readdirSync(directory)) {
    const durableBase = sqliteDurableVariantBase(filename)
    const quarantineBase = durableBase === null ? sqliteQuarantineVariantBase(filename) : null
    const threadId = durableBase ?? quarantineBase
    if (!threadId || !SAFE_ID_RE.test(threadId)) continue
    registerCheckpointThreadId(index, threadId)
    if (durableBase !== null) {
      index.durableThreadIds.add(threadId)
    } else {
      const filenames = index.quarantineFilenamesByThreadId.get(threadId) ?? new Set<string>()
      filenames.add(filename)
      index.quarantineFilenamesByThreadId.set(threadId, filenames)
    }
  }
  index.scanned = true
  return index
}

function removeCheckpointFamilyMember(
  membersByParent: Map<string, Set<string>>,
  parentThreadId: string,
  threadId: string
): void {
  const members = membersByParent.get(parentThreadId)
  if (!members) return
  members.delete(threadId)
  if (members.size === 0) membersByParent.delete(parentThreadId)
}

function forgetCheckpointThreadId(index: ThreadCheckpointArtifactIndex, threadId: string): void {
  index.threadIds.delete(threadId)
  index.durableThreadIds.delete(threadId)
  index.quarantineFilenamesByThreadId.delete(threadId)

  for (const family of checkpointFamiliesOf(threadId)) {
    removeCheckpointFamilyMember(
      family.kind === "worker" ? index.workerThreadIdsByParent : index.workflowThreadIdsByParent,
      family.parentThreadId,
      threadId
    )
  }
}

// A timestamped quarantine can be created after the one-time directory scan —
// including by an old saver whose initialize() loses a deletion race. Re-add
// its exact checkpoint/family synchronously at the recovery-layer registration
// point. Merely keeping the generic registry is insufficient: parent cleanup
// enumerates its family map before it can ask the registry about each member.
subscribeSqliteQuarantineArtifacts((databasePath, artifactPath) => {
  const index = threadCheckpointArtifactIndex
  if (!index) return

  const databaseRelativePath = relative(index.directory, databasePath)
  const artifactRelativePath = relative(index.directory, artifactPath)
  if (
    isAbsolute(databaseRelativePath) ||
    isAbsolute(artifactRelativePath) ||
    databaseRelativePath.startsWith("..") ||
    artifactRelativePath.startsWith("..") ||
    databaseRelativePath !== basename(databaseRelativePath) ||
    artifactRelativePath !== basename(artifactRelativePath)
  ) {
    return
  }

  const threadId = sqliteDurableVariantBase(databaseRelativePath)
  if (
    !threadId ||
    databaseRelativePath !== `${threadId}.sqlite` ||
    sqliteQuarantineVariantBase(artifactRelativePath) !== threadId ||
    !SAFE_ID_RE.test(threadId)
  ) {
    return
  }

  registerCheckpointThreadId(index, threadId)
  if (index.scanned) {
    const filenames = index.quarantineFilenamesByThreadId.get(threadId) ?? new Set<string>()
    filenames.add(artifactRelativePath)
    index.quarantineFilenamesByThreadId.set(threadId, filenames)
  }
})

function deleteIndexedCheckpointArtifacts(
  index: ThreadCheckpointArtifactIndex,
  threadId: string
): boolean {
  const databasePath = threadCheckpointPath(index.directory, threadId)
  const registeredQuarantinePaths = listRegisteredSqliteQuarantineArtifacts(databasePath)
  const hadIndexedArtifacts =
    index.durableThreadIds.has(threadId) ||
    (index.quarantineFilenamesByThreadId.get(threadId)?.size ?? 0) > 0 ||
    registeredQuarantinePaths.length > 0
  const removedLive = deleteSqliteDurableFileSync(databasePath)

  const quarantinePaths = new Set<string>(registeredQuarantinePaths)
  for (const filename of index.quarantineFilenamesByThreadId.get(threadId) ?? []) {
    quarantinePaths.add(join(index.directory, filename))
  }
  for (const artifactPath of quarantinePaths) {
    try {
      unlinkSync(artifactPath)
      forgetRegisteredSqliteQuarantineArtifact(databasePath, artifactPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      forgetRegisteredSqliteQuarantineArtifact(databasePath, artifactPath)
    }
  }

  forgetCheckpointThreadId(index, threadId)
  return hadIndexedArtifacts || removedLive
}

/** Resolve a history lookup without creating directories or registering a checkpoint. */
export function peekThreadCheckpointPath(threadId: string): string {
  assertSafeThreadCheckpointId(threadId)
  return threadCheckpointPath(peekThreadCheckpointDir(), threadId)
}

export function getThreadCheckpointPath(threadId: string): string {
  assertSafeThreadCheckpointId(threadId)
  const directory = getThreadCheckpointDir()
  registerCheckpointThreadId(checkpointArtifactIndexForDirectory(directory), threadId)
  return threadCheckpointPath(directory, threadId)
}

export function deleteThreadCheckpoint(threadId: string): void {
  // Checkpoints are durable sqlite files: the live .sqlite plus .bak/.tmp
  // sidecars that openRecoveredSqliteDatabase can restore from. Deleting only
  // the live file lets a reused threadId (workflow resume reuses runId and
  // restarts agent indices) resurrect the dead transcript from .bak — purge
  // every variant.
  //
  // HOT PATH: called from every workflow subagent's finally, so it deletes the
  // known fixed-suffix variants only (no directory scan). Quarantine archives
  // never resurrect (not recovery candidates); their privacy cleanup belongs to
  // thread deletion — see purgeThreadCheckpointArtifacts.
  assertSafeThreadCheckpointId(threadId)
  const directory = getThreadCheckpointDir()
  const databasePath = threadCheckpointPath(directory, threadId)
  deleteSqliteDurableFileSync(databasePath)
  if (threadCheckpointArtifactIndex?.directory === directory) {
    threadCheckpointArtifactIndex.durableThreadIds.delete(threadId)
    const hasIndexedQuarantine =
      (threadCheckpointArtifactIndex.quarantineFilenamesByThreadId.get(threadId)?.size ?? 0) > 0
    const hasRegisteredQuarantine = listRegisteredSqliteQuarantineArtifacts(databasePath).length > 0
    // Workflow subagents call this hot path after every completed run. Do not
    // retain one family-index entry per historical subagent for the process
    // lifetime; keep only ids that still own quarantine data for the parent's
    // later privacy sweep. An unscanned index is safe too: its eventual one-time
    // directory scan rediscovers any crash-era quarantine files.
    if (!hasIndexedQuarantine && !hasRegisteredQuarantine) {
      forgetCheckpointThreadId(threadCheckpointArtifactIndex, threadId)
    }
  }
}

/** Deep cleanup for the USER-FACING "delete thread" semantic: durable variants
 * plus quarantine archives (`.corrupt.<ts>` / `.bak.<ts>`), which are not
 * recovery candidates but still hold full transcripts (privacy residue). The
 * first deep cleanup lazily indexes the shared directory once; later deletes
 * use exact-id/family lookups. Subagent self-clean still uses the fixed-suffix
 * deleteThreadCheckpoint hot path. */
export function purgeThreadCheckpointArtifacts(threadId: string): void {
  assertSafeThreadCheckpointId(threadId)
  deleteIndexedCheckpointArtifacts(ensureThreadCheckpointArtifactIndex(), threadId)
}

/** Indexed sweep for prefix-scoped checkpoint cleanup: removes the live file,
 * every durable sidecar (a `.bak` whose live file is already gone still counts
 * as a leftover checkpoint) AND quarantine archives (transcript-bearing
 * `.corrupt.<ts>` / `.bak.<ts>` files). Returns the number of distinct
 * checkpoint thread ids removed. */
function sweepCheckpointVariants(threadIds: Iterable<string>): number {
  const index = ensureThreadCheckpointArtifactIndex()
  let deletedCount = 0
  for (const threadId of Array.from(threadIds)) {
    if (deleteIndexedCheckpointArtifacts(index, threadId)) deletedCount += 1
  }
  return deletedCount
}

export function deleteThreadWorkerCheckpoints(parentThreadId: string): number {
  assertSafeThreadCheckpointId(parentThreadId)
  if (parentThreadId.includes(COORDINATOR_WORKER_CHECKPOINT_DELIMITER)) {
    throw new Error(
      `Invalid coordinator parent threadId: ${parentThreadId}. Parent thread ids may not contain the reserved __worker__ delimiter.`
    )
  }

  const index = ensureThreadCheckpointArtifactIndex()
  return sweepCheckpointVariants(index.workerThreadIdsByParent.get(parentThreadId) ?? [])
}

/** Delete leftover workflow-subagent checkpoints for a thread. Workflow subagents
 * use a `<parent>__wf_<run>_a<index>` checkpoint thread (subagent.ts), exactly like
 * coordinator workers use `__worker__`. They self-clean in the subagent's `finally`
 * (deleteThreadCheckpoint), so this only sweeps the rare leftovers a crash or a
 * failed cleanup left behind — the symmetric counterpart to
 * deleteThreadWorkerCheckpoints, which only covers `__worker__`. (#3) */
export function deleteThreadWorkflowCheckpoints(parentThreadId: string): number {
  assertSafeThreadCheckpointId(parentThreadId)
  if (parentThreadId.includes(WORKFLOW_CHECKPOINT_DELIMITER)) {
    throw new Error(
      `Invalid workflow parent threadId: ${parentThreadId}. Parent thread ids may not contain the reserved __wf_ delimiter.`
    )
  }

  const index = ensureThreadCheckpointArtifactIndex()
  return sweepCheckpointVariants(index.workflowThreadIdsByParent.get(parentThreadId) ?? [])
}

/** Read-only diagnostic used by the checkpoint cleanup performance regression. */
export function getThreadCheckpointArtifactDirectoryScanCount(): number {
  return threadCheckpointArtifactDirectoryScanCount
}

export function getEnvFilePath(): string {
  return ENV_FILE
}

// Read .env file and parse into object
let parsedEnvFileCache: Record<string, string> | null = null

function parseEnvFile(): Record<string, string> {
  if (parsedEnvFileCache) return parsedEnvFileCache
  const envPath = getEnvFilePath()
  if (!existsSync(envPath)) {
    parsedEnvFileCache = {}
    return parsedEnvFileCache
  }

  const content = readFileSync(envPath, "utf-8")
  const result: Record<string, string> = {}

  for (const line of content.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eqIndex = trimmed.indexOf("=")
    if (eqIndex > 0) {
      const key = trimmed.slice(0, eqIndex).trim()
      const value = trimmed.slice(eqIndex + 1).trim()
      result[key] = value
    }
  }
  parsedEnvFileCache = result
  return parsedEnvFileCache
}

// Write object back to .env file
function writeEnvFile(env: Record<string, string>): void {
  getOpenworkDir() // ensure dir exists
  const lines = Object.entries(env)
    .filter((entry) => entry[1])
    .map(([k, v]) => `${k}=${v}`)
  writeFileSync(getEnvFilePath(), lines.join("\n") + "\n")
  parsedEnvFileCache = { ...env }
}

/** Resolve the managed-model credential, keeping runtime values overridable. */
export function getBuiltinModelApiKey(options?: {
  allowBundledFallback?: boolean
}): string | undefined {
  const processValue = process.env[BUILTIN_MODEL_API_KEY_ENV_NAME]?.trim()
  if (processValue) return processValue
  const localValue = parseEnvFile()[BUILTIN_MODEL_API_KEY_ENV_NAME]?.trim()
  if (localValue) return localValue
  if (options?.allowBundledFallback === false) return undefined
  return getBundledBuiltinModelApiKey()
}

// Skills directory — bundled with the app at project root /skills/
export function getSkillsDir(): string {
  // 1) Packaged: skills 在 app.asar 的 /out/skills（你已经验证过）
  if (app?.isPackaged) {
    // app.getAppPath() => .../Contents/Resources/app.asar
    const asarOutSkills = join(app.getAppPath(), "out", "skills")
    if (existsSync(asarOutSkills)) return asarOutSkills

    // 有些打包方式会把 out 放在 Resources 目录下（非 asar）
    const resourcesOutSkills = join(process.resourcesPath, "out", "skills")
    if (existsSync(resourcesOutSkills)) return resourcesOutSkills

    // 如果你未来改成 extraResources: Resources/skills
    const resourcesSkills = join(process.resourcesPath, "skills")
    if (existsSync(resourcesSkills)) return resourcesSkills
  }

  // Prefer workspace root /skills in development (cwd is project root in electron-vite dev).
  const workspaceSkillsDir = join(process.cwd(), "skills")
  if (existsSync(workspaceSkillsDir)) return workspaceSkillsDir

  // Fallbacks for packaged/bundled layouts.
  const bundledDir = join(__dirname, "..", "..", "skills")
  if (existsSync(bundledDir)) return bundledDir

  const resourcesDir = join(__dirname, "..", "..", "..", "skills")
  if (existsSync(resourcesDir)) return resourcesDir

  return workspaceSkillsDir
}

const CUSTOM_SKILLS_DIR = join(OPENWORK_DIR, "skills")

export function getCustomSkillsDir(): string {
  getOpenworkDir()
  return CUSTOM_SKILLS_DIR
}

export function getSkillsSources(): string[] {
  const builtin = getSkillsDir()
  const custom = getCustomSkillsDir()
  const sources: string[] = []
  if (existsSync(builtin)) sources.push(builtin)
  if (existsSync(custom)) sources.push(custom)
  return sources
}

// ── Skill auto-propose setting ──

const SKILL_EVOLUTION_SETTINGS_FILE = join(OPENWORK_DIR, "skill-evolution-settings.json")

interface SkillEvolutionSettings {
  onlineEnabled?: boolean
  autoPropose?: boolean
  threshold?: number
  turnThreshold?: number
}

function readSkillEvolutionSettings(): SkillEvolutionSettings {
  if (!existsSync(SKILL_EVOLUTION_SETTINGS_FILE)) return {}
  try {
    return JSON.parse(
      readFileSync(SKILL_EVOLUTION_SETTINGS_FILE, "utf-8")
    ) as SkillEvolutionSettings
  } catch {
    return {}
  }
}

function writeSkillEvolutionSettings(settings: SkillEvolutionSettings): void {
  getOpenworkDir()
  writeFileSync(SKILL_EVOLUTION_SETTINGS_FILE, JSON.stringify(settings, null, 2))
}

/**
 * Controls whether the online skill-evolution feature is enabled at all.
 * When false, no automatic proposal flow runs during a live conversation.
 */
export function isOnlineSkillEvolutionEnabled(): boolean {
  return readSkillEvolutionSettings().onlineEnabled === true
}

export function setOnlineSkillEvolutionEnabled(enabled: boolean): void {
  const current = readSkillEvolutionSettings()
  writeSkillEvolutionSettings({
    onlineEnabled: enabled,
    autoPropose: current.autoPropose === true,
    threshold: getSkillEvolutionThreshold(),
    turnThreshold: getSkillEvolutionTurnThreshold()
  })
}

/**
 * Online skill-evolution mode selector:
 * - true  => direct trigger after threshold (Mode A / 直接触发)
 * - false => ask worthiness LLM first     (Mode B / 模型判断)
 */
export function isSkillAutoProposeEnabled(): boolean {
  return readSkillEvolutionSettings().autoPropose === true
}

export function setSkillAutoProposeEnabled(enabled: boolean): void {
  const current = readSkillEvolutionSettings()
  writeSkillEvolutionSettings({
    onlineEnabled: current.onlineEnabled === true,
    autoPropose: enabled,
    threshold: getSkillEvolutionThreshold(),
    turnThreshold: getSkillEvolutionTurnThreshold()
  })
}

const SKILL_EVOLUTION_THRESHOLD_DEFAULT = 10
const SKILL_EVOLUTION_THRESHOLD_MIN = 1
const SKILL_EVOLUTION_THRESHOLD_MAX = 99
const SKILL_EVOLUTION_TURN_THRESHOLD_DEFAULT = 2
const SKILL_EVOLUTION_TURN_THRESHOLD_MIN = 1
const SKILL_EVOLUTION_TURN_THRESHOLD_MAX = 99

export function getSkillEvolutionThreshold(): number {
  const value = Number(readSkillEvolutionSettings().threshold)
  if (
    Number.isInteger(value) &&
    value >= SKILL_EVOLUTION_THRESHOLD_MIN &&
    value <= SKILL_EVOLUTION_THRESHOLD_MAX
  ) {
    return value
  }
  return SKILL_EVOLUTION_THRESHOLD_DEFAULT
}

export function setSkillEvolutionThreshold(value: number): void {
  const clamped = Math.max(
    SKILL_EVOLUTION_THRESHOLD_MIN,
    Math.min(SKILL_EVOLUTION_THRESHOLD_MAX, Math.round(value))
  )
  const current = readSkillEvolutionSettings()
  writeSkillEvolutionSettings({
    onlineEnabled: current.onlineEnabled === true,
    autoPropose: current.autoPropose === true,
    threshold: clamped,
    turnThreshold: getSkillEvolutionTurnThreshold()
  })
}

export function getSkillEvolutionTurnThreshold(): number {
  const value = Number(readSkillEvolutionSettings().turnThreshold)
  if (
    Number.isInteger(value) &&
    value >= SKILL_EVOLUTION_TURN_THRESHOLD_MIN &&
    value <= SKILL_EVOLUTION_TURN_THRESHOLD_MAX
  ) {
    return value
  }
  return SKILL_EVOLUTION_TURN_THRESHOLD_DEFAULT
}

export function setSkillEvolutionTurnThreshold(value: number): void {
  const clamped = Math.max(
    SKILL_EVOLUTION_TURN_THRESHOLD_MIN,
    Math.min(SKILL_EVOLUTION_TURN_THRESHOLD_MAX, Math.round(value))
  )
  const current = readSkillEvolutionSettings()
  writeSkillEvolutionSettings({
    onlineEnabled: current.onlineEnabled === true,
    autoPropose: current.autoPropose === true,
    threshold: getSkillEvolutionThreshold(),
    turnThreshold: clamped
  })
}

// ── Memory settings ──

const MEMORY_SETTINGS_FILE = join(OPENWORK_DIR, "memory-settings.json")
const CHAT_MOUNT_SETTINGS_MAX_BYTES = 64 * 1024

interface MemorySettings {
  enabled?: boolean
  dreamEnabled?: boolean
  sessionOptInMigrated?: boolean
}

let memorySettingsCache: MemorySettings | null = null

function readMemorySettings(): MemorySettings {
  if (memorySettingsCache) return memorySettingsCache
  if (!existsSync(MEMORY_SETTINGS_FILE)) {
    memorySettingsCache = {}
    return memorySettingsCache
  }
  try {
    if (statSync(MEMORY_SETTINGS_FILE).size > CHAT_MOUNT_SETTINGS_MAX_BYTES) {
      memorySettingsCache = {}
      return memorySettingsCache
    }
    const parsed = JSON.parse(readFileSync(MEMORY_SETTINGS_FILE, "utf-8"))
    memorySettingsCache =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as MemorySettings)
        : {}
    return memorySettingsCache
  } catch {
    memorySettingsCache = {}
    return memorySettingsCache
  }
}

function writeMemorySettings(settings: MemorySettings): void {
  getOpenworkDir()
  writeFileSync(MEMORY_SETTINGS_FILE, JSON.stringify(settings, null, 2))
  memorySettingsCache = settings
}

function hasLegacyMemoryFiles(): boolean {
  const memoryDir = join(OPENWORK_DIR, "memory")
  if (!existsSync(memoryDir)) return false
  const stack = [memoryDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".md")) return true
      if (entry.isDirectory()) stack.push(join(dir, entry.name))
    }
  }
  return false
}

export function getMemorySessionOptInMigrationState(hasExistingThreads: boolean): {
  migrated: boolean
  legacyMemoryEnabled: boolean
  legacyDreamEnabled: boolean
} {
  const settingsFileExists = existsSync(MEMORY_SETTINGS_FILE)
  const current = readMemorySettings()
  if (current.sessionOptInMigrated === true) {
    const enabled = current.enabled === true
    return {
      migrated: true,
      legacyMemoryEnabled: enabled,
      legacyDreamEnabled: enabled && current.dreamEnabled === true
    }
  }
  const legacyInstall = settingsFileExists || hasExistingThreads || hasLegacyMemoryFiles()
  const legacyMemoryEnabled = legacyInstall && current.enabled !== false
  return {
    migrated: false,
    legacyMemoryEnabled,
    legacyDreamEnabled: legacyMemoryEnabled && current.dreamEnabled !== false
  }
}

export function markMemorySessionOptInMigrated(options: {
  enabled: boolean
  dreamEnabled: boolean
}): void {
  const current = readMemorySettings()
  writeMemorySettings({
    ...current,
    enabled: options.enabled,
    dreamEnabled: options.enabled && options.dreamEnabled,
    sessionOptInMigrated: true
  })
}

export function isMemoryEnabled(): boolean {
  return readMemorySettings().enabled === true
}

export function setMemoryEnabled(enabled: boolean): void {
  const current = readMemorySettings()
  writeMemorySettings({
    ...current,
    enabled,
    dreamEnabled: enabled ? current.dreamEnabled === true : false
  })
}

export function isThreadMemoryEnabled(metadata?: Record<string, unknown> | null): boolean {
  return isMemoryEnabled() && metadata?.memoryEnabled === true
}

export function isDreamEnabled(): boolean {
  const current = readMemorySettings()
  return current.enabled === true && current.dreamEnabled === true
}

export function setDreamEnabled(enabled: boolean): void {
  const current = readMemorySettings()
  const memoryEnabled = current.enabled === true
  writeMemorySettings({
    ...current,
    enabled: memoryEnabled,
    dreamEnabled: memoryEnabled && enabled
  })
}

// ── Agent auto-commit settings ───────────────────────────────────────────────

const AGENT_AUTO_COMMIT_SETTINGS_FILE = join(OPENWORK_DIR, "agent-auto-commit-settings.json")
const AGENT_AUTO_COMMIT_WORKSPACE_CARDS_FILE = join(
  OPENWORK_DIR,
  "agent-auto-commit-workspace-cards.json"
)

const DEFAULT_AGENT_AUTO_COMMIT_SETTINGS: AgentAutoCommitSettings = {
  mode: "off",
  push: false,
  messageStrategy: "prompt"
}

function normalizeAgentAutoCommitSettings(input: unknown): AgentAutoCommitSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ...DEFAULT_AGENT_AUTO_COMMIT_SETTINGS }
  }
  const raw = input as Record<string, unknown>
  const mode = raw.mode === "ask" || raw.mode === "always" || raw.mode === "off" ? raw.mode : "off"
  const messageStrategy =
    raw.messageStrategy === "template" ||
    raw.messageStrategy === "prompt" ||
    raw.messageStrategy === "diff"
      ? raw.messageStrategy
      : raw.messageStrategy === "business"
        ? "prompt"
        : "prompt"
  const cardNumber =
    typeof raw.cardNumber === "string" && raw.cardNumber.trim() ? raw.cardNumber.trim() : undefined
  const template =
    typeof raw.template === "string" && raw.template.trim() ? raw.template.trim() : undefined

  return {
    mode,
    push: raw.push === true,
    messageStrategy,
    ...(cardNumber ? { cardNumber } : {}),
    ...(template ? { template } : {})
  }
}

function normalizeWorkspaceCardEntry(
  value: unknown,
  fallbackPath: string
): AgentAutoCommitWorkspaceCard | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const workspacePath =
    typeof raw.workspacePath === "string" && raw.workspacePath.trim()
      ? raw.workspacePath.trim()
      : fallbackPath
  const cardNumber =
    typeof raw.cardNumber === "string" && raw.cardNumber.trim() ? raw.cardNumber.trim() : undefined
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.trim() ? raw.updatedAt.trim() : undefined
  return {
    workspacePath,
    ...(cardNumber ? { cardNumber } : {}),
    ...(updatedAt ? { updatedAt } : {})
  }
}

function readAgentAutoCommitWorkspaceCards(): Record<string, AgentAutoCommitWorkspaceCard> {
  getOpenworkDir()
  if (!existsSync(AGENT_AUTO_COMMIT_WORKSPACE_CARDS_FILE)) return {}
  try {
    const raw = JSON.parse(readFileSync(AGENT_AUTO_COMMIT_WORKSPACE_CARDS_FILE, "utf-8")) as unknown
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
    const entries = raw as Record<string, unknown>
    const cards: Record<string, AgentAutoCommitWorkspaceCard> = {}
    for (const [key, value] of Object.entries(entries)) {
      const card = normalizeWorkspaceCardEntry(value, key)
      if (!card?.workspacePath) continue
      cards[normalizeWorkspacePathKey(card.workspacePath)] = card
    }
    return cards
  } catch {
    return {}
  }
}

function writeAgentAutoCommitWorkspaceCards(
  cards: Record<string, AgentAutoCommitWorkspaceCard>
): void {
  getOpenworkDir()
  writeFileSync(AGENT_AUTO_COMMIT_WORKSPACE_CARDS_FILE, JSON.stringify(cards, null, 2))
}

function getLegacyAgentAutoCommitCardNumber(): string | undefined {
  return getAgentAutoCommitSettings().cardNumber?.trim()
}

export function getAgentAutoCommitSettings(): AgentAutoCommitSettings {
  getOpenworkDir()
  if (!existsSync(AGENT_AUTO_COMMIT_SETTINGS_FILE)) {
    return { ...DEFAULT_AGENT_AUTO_COMMIT_SETTINGS }
  }
  try {
    return normalizeAgentAutoCommitSettings(
      JSON.parse(readFileSync(AGENT_AUTO_COMMIT_SETTINGS_FILE, "utf-8"))
    )
  } catch {
    return { ...DEFAULT_AGENT_AUTO_COMMIT_SETTINGS }
  }
}

export function saveAgentAutoCommitSettings(
  updates: Partial<AgentAutoCommitSettings>
): AgentAutoCommitSettings {
  getOpenworkDir()
  const next = normalizeAgentAutoCommitSettings({
    ...getAgentAutoCommitSettings(),
    ...updates
  })
  const persisted: AgentAutoCommitSettings = {
    mode: next.mode,
    push: next.push,
    messageStrategy: next.messageStrategy,
    // Preserve the legacy global cardNumber so it stays available as the migration
    // fallback for workspaces that have not been configured yet (see
    // getAgentAutoCommitWorkspaceCard). Renderer saves never set this field.
    ...(next.cardNumber ? { cardNumber: next.cardNumber } : {}),
    ...(next.template ? { template: next.template } : {})
  }
  writeFileSync(AGENT_AUTO_COMMIT_SETTINGS_FILE, JSON.stringify(persisted, null, 2))
  return persisted
}

export function getAgentAutoCommitWorkspaceCard(
  workspacePath: string
): AgentAutoCommitWorkspaceCard {
  const trimmedPath = workspacePath.trim()
  if (!trimmedPath) {
    return { workspacePath: "" }
  }
  const key = normalizeWorkspacePathKey(trimmedPath)
  const cards = readAgentAutoCommitWorkspaceCards()
  const existing = cards[key]
  // Any explicit record for this workspace wins — including a "cleared" record
  // with no cardNumber. This is what lets the user clear a workspace card and have
  // it stay cleared instead of leaking the legacy global card back in on reload.
  if (existing) return existing

  // Read-only legacy fallback: only when the workspace has never been configured.
  // Surface the old global card as a soft default without persisting; it becomes a
  // real per-workspace entry once a card is explicitly saved or committed. This
  // keeps the getter side-effect-free and avoids stamping the legacy card onto every
  // workspace the user happens to open.
  const legacyCardNumber = getLegacyAgentAutoCommitCardNumber()
  if (legacyCardNumber) {
    return { workspacePath: trimmedPath, cardNumber: legacyCardNumber }
  }
  return { workspacePath: trimmedPath }
}

export function saveAgentAutoCommitWorkspaceCard(
  workspacePath: string,
  cardNumber: string | undefined
): AgentAutoCommitWorkspaceCard {
  const trimmedPath = workspacePath.trim()
  if (!trimmedPath) {
    throw new Error("缺少工作区路径，无法保存任务卡片")
  }
  const key = normalizeWorkspacePathKey(trimmedPath)
  const cards = readAgentAutoCommitWorkspaceCards()
  const trimmedCard = cardNumber?.trim()
  if (!trimmedCard) {
    // Persist an explicit "cleared" record (no cardNumber) rather than deleting the
    // entry, so getAgentAutoCommitWorkspaceCard does not fall back to the legacy
    // global card for a workspace the user deliberately emptied.
    const cleared: AgentAutoCommitWorkspaceCard = {
      workspacePath: trimmedPath,
      updatedAt: new Date().toISOString()
    }
    cards[key] = cleared
    writeAgentAutoCommitWorkspaceCards(cards)
    return cleared
  }

  const next: AgentAutoCommitWorkspaceCard = {
    workspacePath: trimmedPath,
    cardNumber: trimmedCard,
    updatedAt: new Date().toISOString()
  }
  cards[key] = next
  writeAgentAutoCommitWorkspaceCards(cards)
  return next
}

export function getAgentAutoCommitCardNumberForWorkspace(
  workspacePath: string | undefined
): string | undefined {
  if (!workspacePath?.trim()) return undefined
  return getAgentAutoCommitWorkspaceCard(workspacePath).cardNumber
}

// ── Code exec settings ──

const CODE_EXEC_SETTINGS_FILE = join(OPENWORK_DIR, "code-exec-settings.json")

interface CodeExecSettings {
  enabled?: boolean
}

function readCodeExecSettings(): CodeExecSettings {
  if (!existsSync(CODE_EXEC_SETTINGS_FILE)) return {}
  try {
    return JSON.parse(readFileSync(CODE_EXEC_SETTINGS_FILE, "utf-8")) as CodeExecSettings
  } catch {
    return {}
  }
}

export function isCodeExecEnabled(): boolean {
  return readCodeExecSettings().enabled === true
}

export function setCodeExecEnabled(enabled: boolean): void {
  getOpenworkDir()
  writeFileSync(CODE_EXEC_SETTINGS_FILE, JSON.stringify({ enabled }, null, 2))
}

// ── Skills ──

const DISABLED_SKILLS_FILE = join(OPENWORK_DIR, "disabled-skills.json")

interface DisabledSkillStoreSnapshot {
  entries: string[]
  fingerprint: string
  valid: boolean
}

export interface DisabledSkillRuntimePolicy {
  readonly disabledSkillIds: readonly string[]
  readonly disabledSkillIdSet: ReadonlySet<string>
  readonly disabledSkillDirs: readonly string[]
  readonly disabledSkillDirKeys: ReadonlySet<string>
  readonly denyAllStandaloneSkills: boolean
  readonly catalogGlobalRevision: number
}

interface LastKnownGoodDisabledSkillRuntimePolicy extends DisabledSkillRuntimePolicy {
  readonly storeFingerprint: string
}

let lastKnownGoodDisabledSkillRuntimePolicy: LastKnownGoodDisabledSkillRuntimePolicy | null = null

function hasDisabledSkillStoreControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function readDisabledSkillStoreSnapshot(): DisabledSkillStoreSnapshot {
  getOpenworkDir()
  try {
    const stat = statSync(DISABLED_SKILLS_FILE)
    if (!stat.isFile() || stat.size > SKILL_PLUGIN_CATALOG_MAX_DISABLED_STORE_BYTES) {
      return { entries: [], fingerprint: "invalid", valid: false }
    }
    const content = readFileSync(DISABLED_SKILLS_FILE, "utf-8")
    if (Buffer.byteLength(content, "utf-8") > SKILL_PLUGIN_CATALOG_MAX_DISABLED_STORE_BYTES) {
      return { entries: [], fingerprint: "invalid", valid: false }
    }
    const fingerprint = fingerprintDisabledSkillStoreText(content)
    const parsed = JSON.parse(content) as unknown
    if (
      !Array.isArray(parsed) ||
      parsed.length > MAX_DISABLED_STANDALONE_SKILL_IDS ||
      parsed.some(
        (entry) =>
          typeof entry !== "string" ||
          entry.length === 0 ||
          entry.length > MAX_CANONICAL_STANDALONE_SKILL_ID_LENGTH ||
          hasDisabledSkillStoreControlCharacter(entry)
      )
    ) {
      return { entries: [], fingerprint, valid: false }
    }
    return { entries: parsed, fingerprint, valid: true }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? {
          entries: [],
          fingerprint: DISABLED_SKILL_STORE_MISSING_FINGERPRINT,
          valid: true
        }
      : { entries: [], fingerprint: "invalid", valid: false }
  }
}

function writeDisabledSkillEntries(disabledEntries: string[]): void {
  getOpenworkDir()
  const tempFile = `${DISABLED_SKILLS_FILE}.tmp`
  const content = JSON.stringify(disabledEntries, null, 2)
  if (Buffer.byteLength(content, "utf-8") > SKILL_PLUGIN_CATALOG_MAX_DISABLED_STORE_BYTES) {
    throw new RangeError("Disabled skill store is too large")
  }
  writeFileSync(tempFile, content)
  renameSync(tempFile, DISABLED_SKILLS_FILE)
  bumpDisabledSkillStoreRevision()
  invalidateEnabledSkillsCache()
}

export interface DisabledSkillStoreMutationResult {
  disabledSkillIds: string[]
  revision: number
}

export function getDisabledSkillsRevision(): number {
  return getDisabledSkillStoreRevision()
}

function resolveDisabledSkillEntries(
  disabledEntries: string[],
  sourceDirs = getSkillsSources()
): string[] {
  const skills = sourceDirs.flatMap((sourceDir) => {
    try {
      return discoverSkillsSync(sourceDir)
    } catch {
      return []
    }
  })
  return resolveDisabledSkillIds(disabledEntries, skills)
}

export function getDisabledSkills(): string[] {
  return [...getDisabledSkillRuntimePolicy().disabledSkillIds]
}

/**
 * Runtime authorization must not turn a corrupt/unreadable disabled store into
 * an empty allow-list. A valid file (including a missing file) refreshes the
 * process-local last-known-good policy. Invalid input reuses that policy, or
 * denies every standalone skill during a cold start when none exists yet.
 */
export function getDisabledSkillRuntimePolicy(): DisabledSkillRuntimePolicy {
  const snapshot = readDisabledSkillStoreSnapshot()
  const catalogGlobalRevision = getHookCatalogGlobalRevision()
  if (isSkillCatalogTopologyMutationBusy()) {
    if (lastKnownGoodDisabledSkillRuntimePolicy?.catalogGlobalRevision === catalogGlobalRevision) {
      return lastKnownGoodDisabledSkillRuntimePolicy
    }
    return denyAllStandaloneSkillRuntimePolicy(catalogGlobalRevision)
  }
  if (snapshot.valid) {
    if (
      lastKnownGoodDisabledSkillRuntimePolicy?.storeFingerprint === snapshot.fingerprint &&
      lastKnownGoodDisabledSkillRuntimePolicy.catalogGlobalRevision === catalogGlobalRevision
    ) {
      return lastKnownGoodDisabledSkillRuntimePolicy
    }
    const skills = discoverSkillsFromSourcesSync()
    const disabledSkillIds = resolveDisabledSkillIds(snapshot.entries, skills)
    const disabledSet = new Set(disabledSkillIds.map((name) => name.trim().toLowerCase()))
    const disabledSkillDirs = skills
      .filter((skill) => isDiscoveredSkillDisabled(skill, disabledSet))
      .map((skill) => skill.rootDir)
    const policy: LastKnownGoodDisabledSkillRuntimePolicy = {
      disabledSkillIds,
      disabledSkillIdSet: disabledSet,
      disabledSkillDirs,
      disabledSkillDirKeys: new Set(disabledSkillDirs.map(normalizeSkillDirPath)),
      denyAllStandaloneSkills: false,
      catalogGlobalRevision,
      storeFingerprint: snapshot.fingerprint
    }
    lastKnownGoodDisabledSkillRuntimePolicy = policy
    return policy
  }
  if (lastKnownGoodDisabledSkillRuntimePolicy?.catalogGlobalRevision === catalogGlobalRevision) {
    return lastKnownGoodDisabledSkillRuntimePolicy
  }
  return denyAllStandaloneSkillRuntimePolicy(catalogGlobalRevision)
}

function denyAllStandaloneSkillRuntimePolicy(
  catalogGlobalRevision: number
): DisabledSkillRuntimePolicy {
  return {
    disabledSkillIds: [],
    disabledSkillIdSet: new Set(),
    disabledSkillDirs: [],
    disabledSkillDirKeys: new Set(),
    denyAllStandaloneSkills: true,
    catalogGlobalRevision
  }
}

export function isStandaloneSkillDisabledByRuntimePolicy(
  skill: DiscoveredSkill,
  policy: DisabledSkillRuntimePolicy
): boolean {
  if (policy.denyAllStandaloneSkills) return true
  if (policy.disabledSkillDirKeys.has(normalizeSkillDirPath(skill.rootDir))) return true
  return isDiscoveredSkillDisabled(skill, policy.disabledSkillIdSet)
}

export function isDisabledSkillRuntimePolicyCurrent(policy: DisabledSkillRuntimePolicy): boolean {
  return (
    !isSkillCatalogTopologyMutationBusy() &&
    policy.catalogGlobalRevision === getHookCatalogGlobalRevision()
  )
}

export function getDisabledSkillDirs(): string[] {
  const policy = getDisabledSkillRuntimePolicy()
  if (policy.denyAllStandaloneSkills) {
    return getSkillsSources()
  }
  return [...policy.disabledSkillDirs]
}

export function setDisabledSkills(skillIds: string[]): void {
  writeDisabledSkillEntries(resolveDisabledSkillEntries(skillIds))
}

/**
 * Atomically mutate one standalone skill against the latest persisted state.
 * Since the read/modify/write sequence is synchronous on Electron's main
 * thread, concurrent renderer requests cannot overwrite each other's stale
 * snapshots. The returned ids are the authoritative post-mutation state.
 */
function setSkillDisabledStateFromEntries(
  skillId: string,
  disabled: boolean,
  currentEntries: string[],
  resolvedDisabledSkillIds?: readonly string[]
): string[] {
  const persisted = normalizeStandaloneDisabledSkillIds(currentEntries)
  const current = normalizeStandaloneDisabledSkillIds(
    resolvedDisabledSkillIds ? [...resolvedDisabledSkillIds] : currentEntries
  )
  const targetId = normalizeCanonicalStandaloneSkillId(skillId)
  if (!targetId) return current
  if (
    disabled &&
    !current.includes(targetId) &&
    current.length >= MAX_DISABLED_STANDALONE_SKILL_IDS
  ) {
    throw new RangeError("Disabled skill limit reached")
  }
  const next = setDisabledSkillIdState(current, targetId, disabled)
  const changed =
    persisted.length !== next.length || persisted.some((entry, index) => entry !== next[index])
  if (changed) writeDisabledSkillEntries(next)
  return next
}

export function setSkillDisabledState(
  skillId: string,
  disabled: boolean,
  resolvedDisabledSkillIds?: readonly string[]
): string[] {
  const persistedSnapshot = readDisabledSkillStoreSnapshot()
  if (!persistedSnapshot.valid) {
    throw new Error("Disabled skill store is invalid; refusing to overwrite it")
  }
  return setSkillDisabledStateFromEntries(
    skillId,
    disabled,
    persistedSnapshot.entries,
    resolvedDisabledSkillIds
  )
}

function matchesDisabledSkillStoreFingerprint(
  snapshot: DisabledSkillStoreSnapshot,
  expectedFingerprint: string
): boolean {
  if (snapshot.valid && snapshot.fingerprint === expectedFingerprint) return true
  // The Worker cache key only changes when this epoch advances. If content
  // changed before fs.watch delivered its event, advance it here so the CAS
  // retry performs a fresh Worker scan instead of reusing the stale snapshot.
  bumpDisabledSkillStoreRevision()
  return false
}

/**
 * Apply a worker-resolved canonical snapshot only if neither the in-process
 * revision nor the exact file content changed since the Worker scan. The
 * comparison and synchronous read/modify/write execute without an await,
 * which makes this a real CAS boundary on Electron's main-process event loop.
 */
export function compareAndSetSkillDisabledState(
  skillId: string,
  disabled: boolean,
  resolvedDisabledSkillIds: readonly string[],
  expectedRevision: number,
  expectedFingerprint: string,
  expectedCatalogGlobalRevision: number
): DisabledSkillStoreMutationResult | null {
  if (
    isSkillCatalogTopologyMutationBusy() ||
    getHookCatalogGlobalRevision() !== expectedCatalogGlobalRevision
  ) {
    return null
  }
  if (getDisabledSkillStoreRevision() !== expectedRevision) return null
  const persistedSnapshot = readDisabledSkillStoreSnapshot()
  if (!matchesDisabledSkillStoreFingerprint(persistedSnapshot, expectedFingerprint)) {
    return null
  }
  const disabledSkillIds = setSkillDisabledStateFromEntries(
    skillId,
    disabled,
    persistedSnapshot.entries,
    resolvedDisabledSkillIds
  )
  return {
    disabledSkillIds,
    revision: getDisabledSkillStoreRevision()
  }
}

/** Commit a complete canonical Worker projection without main-thread discovery. */
export function compareAndSetCanonicalDisabledSkills(
  resolvedDisabledSkillIds: readonly string[],
  expectedRevision: number,
  expectedFingerprint: string,
  expectedCatalogGlobalRevision: number
): DisabledSkillStoreMutationResult | null {
  if (
    isSkillCatalogTopologyMutationBusy() ||
    getHookCatalogGlobalRevision() !== expectedCatalogGlobalRevision
  ) {
    return null
  }
  if (getDisabledSkillStoreRevision() !== expectedRevision) return null
  const persistedSnapshot = readDisabledSkillStoreSnapshot()
  if (!matchesDisabledSkillStoreFingerprint(persistedSnapshot, expectedFingerprint)) {
    return null
  }
  const persisted = normalizeStandaloneDisabledSkillIds(persistedSnapshot.entries)
  const next = normalizeStandaloneDisabledSkillIds([...resolvedDisabledSkillIds])
  const changed =
    persisted.length !== next.length || persisted.some((entry, index) => entry !== next[index])
  if (changed) writeDisabledSkillEntries(next)
  return {
    disabledSkillIds: next,
    revision: getDisabledSkillStoreRevision()
  }
}

function normalizeSkillDirPath(input: string): string {
  const normalized = resolve(input)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function isSameOrChildPath(targetPath: string, parentPath: string): boolean {
  const relPath = relative(normalizeSkillDirPath(parentPath), normalizeSkillDirPath(targetPath))
  return relPath === "" || (!relPath.startsWith("..") && !isAbsolute(relPath))
}

function discoverSkillsFromSourcesSync(sourceDirs = getSkillsSources()): DiscoveredSkill[] {
  return sourceDirs.flatMap((sourceDir) => {
    try {
      return discoverSkillsSync(sourceDir)
    } catch {
      return []
    }
  })
}

export function findExistingSkillById(skillId: string): DiscoveredSkill | null {
  const normalized = normalizeSkillId(skillId)
  if (!normalized) return null
  return (
    discoverSkillsFromSourcesSync().find((skill) => getDiscoveredSkillId(skill) === normalized) ??
    null
  )
}

function computeDisabledSkillEntriesWithoutSkillDir(skillDir: string): string[] | null {
  const persistedSnapshot = readDisabledSkillStoreSnapshot()
  if (!persistedSnapshot.valid) return null
  const allSkills = discoverSkillsFromSourcesSync()
  const skillsToRemove = allSkills.filter((skill) => isSameOrChildPath(skill.rootDir, skillDir))
  if (skillsToRemove.length === 0) return null

  const remainingSkills = allSkills.filter((skill) => !isSameOrChildPath(skill.rootDir, skillDir))
  const currentEntries = persistedSnapshot.entries
  const nextEntries = removeDisabledSkillEntriesForSkills(
    currentEntries,
    skillsToRemove,
    remainingSkills
  )
  const unchanged =
    currentEntries.length === nextEntries.length &&
    currentEntries.every((entry, index) => entry === nextEntries[index])
  return unchanged ? null : nextEntries
}

export function clearDisabledSkillsForSkillDir(skillDir: string): void {
  const nextEntries = computeDisabledSkillEntriesWithoutSkillDir(skillDir)
  if (nextEntries) writeDisabledSkillEntries(nextEntries)
}

export function prepareDisabledSkillsCleanupForSkillDir(skillDir: string): () => void {
  // Capture identities while the directory still exists, but re-read the
  // persisted entries only when cleanup executes after the awaited trash
  // operation. This preserves toggles committed by another window in the gap
  // without performing a second full main-thread directory scan.
  const allSkills = discoverSkillsFromSourcesSync()
  const skillsToRemove = allSkills.filter((skill) => isSameOrChildPath(skill.rootDir, skillDir))
  const remainingSkills = allSkills.filter((skill) => !isSameOrChildPath(skill.rootDir, skillDir))
  return () => {
    if (skillsToRemove.length === 0) return
    const persistedSnapshot = readDisabledSkillStoreSnapshot()
    if (!persistedSnapshot.valid) return
    const currentEntries = persistedSnapshot.entries
    const nextEntries = removeDisabledSkillEntriesForSkills(
      currentEntries,
      skillsToRemove,
      remainingSkills
    )
    const unchanged =
      currentEntries.length === nextEntries.length &&
      currentEntries.every((entry, index) => entry === nextEntries[index])
    if (!unchanged) writeDisabledSkillEntries(nextEntries)
  }
}

const LEGACY_ENABLED_SKILLS_DIRS = [
  join(OPENWORK_DIR, "enabled-skills"),
  join(OPENWORK_DIR, "enabled-skills-builtin"),
  join(OPENWORK_DIR, "enabled-skills-custom")
]

let _legacyEnabledSkillsCleanup: Promise<void> | null = null

async function cleanupLegacyEnabledSkillsDirsAsync(): Promise<void> {
  if (_legacyEnabledSkillsCleanup) return _legacyEnabledSkillsCleanup
  _legacyEnabledSkillsCleanup = Promise.all(
    LEGACY_ENABLED_SKILLS_DIRS.map(async (dir) => {
      if (!existsSync(dir)) return
      try {
        await rm(dir, { recursive: true, force: true })
        console.log(`[Storage] Removed legacy enabled skills cache: ${dir}`)
      } catch (e) {
        console.warn(`[Storage] Failed to remove legacy enabled skills cache ${dir}:`, e)
      }
    })
  ).then(() => undefined)
  return _legacyEnabledSkillsCleanup
}

/**
 * Invalidate skill-derived caches after skill enablement or plugin changes.
 */
export function invalidateEnabledSkillsCache(): void {
  _pluginSkillsCache = null
  _pluginSkillSourcesCache = null
  _pluginMcpCache = null
  _pluginHooksCache = null
  _skillHookMetadataCache = null
  _skillHookMetadataCacheRevision = -1
}

/**
 * Returns original skills sources for the agent. Disabled skills are filtered
 * by the runtime filesystem view instead of copying enabled-only directories.
 */
export async function getEnabledSkillsSources(): Promise<string[]> {
  await cleanupLegacyEnabledSkillsDirsAsync()
  await waitForSkillCatalogTopologyIdle()
  return getSkillsSources()
}

/**
 * Sources passed to deepagents SkillsMiddleware. The middleware discovers only
 * one directory level, so include parent directories for nested skills too.
 */
export async function getEnabledSkillMiddlewareSources(): Promise<string[]> {
  return expandSkillMiddlewareSourceDirs(await getEnabledSkillsSources())
}

const CMB_SKILL_PREFIX = "_cmb_"

/**
 * Remove all _cmb_ prefixed skill directories from {workDir}/.claude/skills/.
 */
export async function cleanCmbSkillsFromClaudeDir(workDir: string): Promise<void> {
  const claudeSkillsDir = join(workDir, ".claude", "skills")
  try {
    const existing = await readdir(claudeSkillsDir, { withFileTypes: true })
    for (const entry of existing) {
      if (entry.isDirectory() && entry.name.startsWith(CMB_SKILL_PREFIX)) {
        await rm(join(claudeSkillsDir, entry.name), { recursive: true, force: true })
      }
    }
  } catch {
    /* directory may not exist yet */
  }
}

/**
 * Sync CmbCowork enabled skills to {workDir}/.claude/skills/ so that
 * Claude Code can discover them natively. Only manages _cmb_ prefixed
 * directories — leaves other skills untouched.
 */
export async function syncSkillsToClaudeDir(workDir: string): Promise<void> {
  const claudeSkillsDir = join(workDir, ".claude", "skills")
  await mkdir(claudeSkillsDir, { recursive: true })
  const maxAttempts = 2
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // Always remove the previous attempt before consulting a fresh policy.
    await cleanCmbSkillsFromClaudeDir(workDir)
    const sourceDirs = await getEnabledSkillsSources()
    const runtimePolicy = getDisabledSkillRuntimePolicy()
    if (runtimePolicy.denyAllStandaloneSkills) {
      console.warn(
        `[Storage] Disabled skill policy unavailable; removed managed skills from ${claudeSkillsDir}`
      )
      return
    }
    let count = 0
    const usedDestNames = new Map<string, string>()
    for (const sourceDir of sourceDirs) {
      if (!existsSync(sourceDir)) continue
      const skills = await discoverSkills(sourceDir)
      for (const skill of skills) {
        if (isStandaloneSkillDisabledByRuntimePolicy(skill, runtimePolicy)) continue
        const relativeName = skill.relativePath || basename(skill.rootDir)
        let destName = CMB_SKILL_PREFIX + makeFlattenedSkillDirName(relativeName)
        const existingRelativeName = usedDestNames.get(destName)
        if (existingRelativeName && existingRelativeName !== relativeName) {
          const hash = createHash("sha256").update(relativeName).digest("hex").slice(0, 8)
          destName = `${destName}-${hash}`
        }
        usedDestNames.set(destName, relativeName)
        const dest = join(claudeSkillsDir, destName)
        try {
          // Remove existing dest to avoid merge with prior copy (e.g. builtin vs custom same name)
          if (existsSync(dest)) await rm(dest, { recursive: true, force: true })
          await copyDirRecursive(skill.rootDir, dest)
          count++
        } catch (e) {
          console.warn(`[Storage] Failed to sync skill ${skill.name} to Claude dir:`, e)
          try {
            await rm(dest, { recursive: true, force: true })
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (isDisabledSkillRuntimePolicyCurrent(runtimePolicy)) {
      console.log(`[Storage] Synced ${count} skills to ${claudeSkillsDir}`)
      return
    }
  }
  await cleanCmbSkillsFromClaudeDir(workDir)
  console.warn(`[Storage] Skill topology kept changing; left ${claudeSkillsDir} fail-closed`)
}

// Custom model configurations stored as JSON in ~/.cmbcoworkagent/custom-models.json
export interface CustomModelConfig {
  documentTools?: import("../shared/model-catalog").DocumentTools
  inputModalitiesDeclared?: boolean
  imageInputLimits?: ImageInputLimits
  inputModalities?: ModelInputModality[]
  id: string
  name: string
  baseUrl: string
  model: string
  apiKey?: string
  maxTokens?: number
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  interleavedThinking?: boolean
  enableThinking?: boolean
  enableThinkingEffort?: boolean
  thinkingEffort?: ThinkingEffort
  tier?: "premium" | "economy"
  /** Assigned by the built-in registry; never accepted from custom model storage. */
  transport?: import("../shared/model-catalog").ModelTransport
  /** Bound to the built-in connection's URL and credential; not a user model override. */
  idleModelEnvironment?: import("../shared/model-catalog").IdleModelEnvironment
  notice?: string
  unavailableReason?: string
}

export interface BuiltinModelOverride {
  name?: string
  maxTokens?: number
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  interleavedThinking?: boolean
  enableThinking?: boolean
  enableThinkingEffort?: boolean
  thinkingEffort?: ThinkingEffort
  tier?: "premium" | "economy"
}

export interface StoredBuiltinModelOverride extends BuiltinModelOverride {
  samplingConfigured?: true
  /** Pro's existing maxTokens field stores the UAT context override. */
  productionMaxTokens?: number
}

export interface UserInfoConfig {
  sapId?: string //8
  ystId?: string //6
  userName?: string
  originOrgId?: string
  orgName?: string
  pathName?: string
  upperOrgLv1?: string
  originPathId?: string
  ystRefreshToken?: string
  ystIdToken?: string
  ystCode?: string
  ystAccessToken?: string
}

export const DEFAULT_MAX_TOKENS = 128_000
export const MIN_MAX_TOKENS = 32_000
export const MAX_MAX_TOKENS = 1_000_000
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192
export const MIN_MAX_OUTPUT_TOKENS = 1
export const MAX_MAX_OUTPUT_TOKENS = 100_000
export const MIN_TEMPERATURE = 0
export const MAX_TEMPERATURE = 2
export const MIN_TOP_P = 0
export const MAX_TOP_P = 1
export const MIN_TOP_K = 0
export const MAX_TOP_K = 1_000
export type ThinkingEffort = "low" | "high" | "max"
export const DEFAULT_THINKING_EFFORT: ThinkingEffort = "high"

export interface CustomModelPublicConfig {
  documentTools?: import("../shared/model-catalog").DocumentTools
  inputModalitiesDeclared?: boolean
  imageInputLimits?: ImageInputLimits
  inputModalities?: ModelInputModality[]
  id: string
  name: string
  baseUrl: string
  model: string
  hasApiKey: boolean
  maxTokens: number
  maxOutputTokens: number
  temperature?: number
  topP?: number
  topK?: number
  interleavedThinking?: boolean
  enableThinking?: boolean
  enableThinkingEffort?: boolean
  thinkingEffort?: ThinkingEffort
  tier?: "premium" | "economy"
}

interface StoredCustomModelRecord {
  documentTools?: import("../shared/model-catalog").DocumentTools
  inputModalitiesDeclared?: boolean
  imageInputLimits?: ImageInputLimits
  samplingConfigured?: true
  inputModalities?: ModelInputModality[]
  id: string
  name: string
  baseUrl: string
  model: string
  maxTokens?: number
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  interleavedThinking?: boolean
  enableThinking?: boolean
  enableThinkingEffort?: boolean
  thinkingEffort?: ThinkingEffort
  tier?: "premium" | "economy"
}

const CUSTOM_MODEL_FILE = join(OPENWORK_DIR, "custom-model.json")
const CUSTOM_MODELS_FILE = join(OPENWORK_DIR, "custom-models.json")
const USERINFO_MODELS_FILE = join(OPENWORK_DIR, "userinfo-models.json")
const GOAL_SETTINGS_FILE = join(OPENWORK_DIR, "goal-settings.json")

export interface GoalSettings {
  /**
   * Optional model used by the goal evaluator.
   * Empty / undefined means "use the current effective chat model".
   */
  evaluatorModelId?: string
}

export function getGoalSettings(): GoalSettings {
  getOpenworkDir()
  if (!existsSync(GOAL_SETTINGS_FILE)) return {}
  try {
    const parsed = JSON.parse(readFileSync(GOAL_SETTINGS_FILE, "utf-8")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const evaluatorModelId = (parsed as { evaluatorModelId?: unknown }).evaluatorModelId
    return typeof evaluatorModelId === "string" && evaluatorModelId.trim()
      ? { evaluatorModelId: evaluatorModelId.trim() }
      : {}
  } catch {
    return {}
  }
}

export function setGoalSettings(settings: GoalSettings): void {
  getOpenworkDir()
  const evaluatorModelId = settings.evaluatorModelId?.trim()
  writeFileSync(
    GOAL_SETTINGS_FILE,
    JSON.stringify(evaluatorModelId ? { evaluatorModelId } : {}, null, 2)
  )
}

function normalizeMaxTokens(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_TOKENS
  }

  return Math.min(MAX_MAX_TOKENS, Math.max(MIN_MAX_TOKENS, Math.floor(value)))
}

function normalizeMaxOutputTokens(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_OUTPUT_TOKENS
  }

  return Math.min(MAX_MAX_OUTPUT_TOKENS, Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(value)))
}

function normalizeStoredModelTokenBudget(
  maxTokensValue: unknown,
  maxOutputTokensValue: unknown
): { maxTokens: number; maxOutputTokens: number } {
  const maxTokens = normalizeMaxTokens(maxTokensValue)
  const maxOutputTokens = Math.min(
    normalizeMaxOutputTokens(maxOutputTokensValue),
    calculateMaxCompatibleOutputTokens(maxTokens)
  )
  return { maxTokens, maxOutputTokens }
}

function normalizeTemperature(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined
  }

  if (value <= MIN_TEMPERATURE) return undefined
  return Math.min(MAX_TEMPERATURE, value)
}

function normalizeTopP(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined
  }

  if (value <= MIN_TOP_P) return undefined
  return Math.min(MAX_TOP_P, value)
}

function normalizeTopK(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined
  }

  return Math.min(MAX_TOP_K, Math.max(MIN_TOP_K, Math.floor(value)))
}

function normalizeThinkingEffort(value: unknown): ThinkingEffort {
  return value === "low" || value === "high" || value === "max" ? value : DEFAULT_THINKING_EFFORT
}

function defaultInterleavedThinkingForModel(model: string): boolean {
  return /minimax/i.test(model)
}

function resolveInterleavedThinkingSetting(
  model: string,
  value: unknown,
  enableThinking: unknown
): boolean {
  if (enableThinking !== true || !defaultInterleavedThinkingForModel(model)) return false
  return typeof value === "boolean" ? value : defaultInterleavedThinkingForModel(model)
}

function resolveEnableThinkingSetting(
  enableThinking: unknown,
  interleavedThinking: unknown
): boolean {
  if (typeof enableThinking === "boolean") return enableThinking
  return interleavedThinking === true
}

function resolveThinkingEffortEnabled(enableThinking: unknown, value: unknown): boolean {
  return enableThinking === true && value === true
}

function getCustomApiKeyEnvName(id: string): string {
  const hash = createHash("sha256").update(id.trim()).digest("hex").slice(0, 12)
  return `${CUSTOM_API_KEY_PREFIX}${hash}`
}

function getCustomModelApiKey(id: string, env?: Record<string, string>): string | undefined {
  const resolved = env ?? parseEnvFile()
  const keyName = getCustomApiKeyEnvName(id)
  if (resolved[keyName]) return resolved[keyName]
  return process.env[keyName]
}

function setCustomModelApiKey(id: string, apiKey: string): void {
  const keyName = getCustomApiKeyEnvName(id)
  const env = parseEnvFile()
  env[keyName] = apiKey
  writeEnvFile(env)
  process.env[keyName] = apiKey
}

function deleteCustomModelApiKey(id: string): void {
  const keyName = getCustomApiKeyEnvName(id)
  const env = parseEnvFile()
  delete env[keyName]
  writeEnvFile(env)
  delete process.env[keyName]
}

function deleteAllCustomModelApiKeys(): void {
  const env = parseEnvFile()
  for (const key of Object.keys(env)) {
    if (key.startsWith(CUSTOM_API_KEY_PREFIX)) {
      delete env[key]
    }
  }
  writeEnvFile(env)
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(CUSTOM_API_KEY_PREFIX)) {
      delete process.env[key]
    }
  }
}

function assertValidMaxTokens(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_MAX_TOKENS
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`maxTokens 必须是数字，范围为 ${MIN_MAX_TOKENS} 到 ${MAX_MAX_TOKENS}`)
  }

  const parsed = Math.floor(value)
  if (parsed < MIN_MAX_TOKENS || parsed > MAX_MAX_TOKENS) {
    throw new Error(`maxTokens 超出范围，必须在 ${MIN_MAX_TOKENS} 到 ${MAX_MAX_TOKENS} 之间`)
  }

  return parsed
}

function assertValidMaxOutputTokens(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_MAX_OUTPUT_TOKENS
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `maxOutputTokens 必须是数字，范围为 ${MIN_MAX_OUTPUT_TOKENS} 到 ${MAX_MAX_OUTPUT_TOKENS}`
    )
  }

  const parsed = Math.floor(value)
  if (parsed < MIN_MAX_OUTPUT_TOKENS || parsed > MAX_MAX_OUTPUT_TOKENS) {
    throw new Error(
      `maxOutputTokens 超出范围，必须在 ${MIN_MAX_OUTPUT_TOKENS} 到 ${MAX_MAX_OUTPUT_TOKENS} 之间`
    )
  }

  return parsed
}

function assertValidTemperature(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`temperature 必须是数字，范围为 (${MIN_TEMPERATURE}, ${MAX_TEMPERATURE}]`)
  }

  if (value <= MIN_TEMPERATURE || value > MAX_TEMPERATURE) {
    throw new Error(`temperature 超出范围，必须在 (${MIN_TEMPERATURE}, ${MAX_TEMPERATURE}] 之间`)
  }

  return value
}

function assertValidTopP(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`top_p 必须是数字，范围为 (${MIN_TOP_P}, ${MAX_TOP_P}]`)
  }

  if (value <= MIN_TOP_P || value > MAX_TOP_P) {
    throw new Error(`top_p 超出范围，必须在 (${MIN_TOP_P}, ${MAX_TOP_P}] 之间`)
  }

  return value
}

function assertValidTopK(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`top_k 必须是整数，范围为 ${MIN_TOP_K} 到 ${MAX_TOP_K}`)
  }

  const parsed = Math.floor(value)
  if (parsed < MIN_TOP_K || parsed > MAX_TOP_K) {
    throw new Error(`top_k 超出范围，必须在 ${MIN_TOP_K} 到 ${MAX_TOP_K} 之间`)
  }

  return parsed
}

function assertValidBaseUrl(value: string): string {
  const normalized = value.trim()
  if (!normalized) {
    throw new Error("接口地址不能为空")
  }

  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    throw new Error("接口地址格式无效，请输入完整 URL（例如 https://api.example.com/v1）")
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("接口地址必须以 http:// 或 https:// 开头")
  }

  return normalized
}

type StoredDecisionCatalog = {
  models: DecisionModel[]
  activeId: string | null
  builtinTimeoutMs?: number
}

// Both desktop environments use the same UAT deployment. Keep its credentials
// out of user settings, the renderer catalog and the custom model key store.
function builtinDecision(timeoutMs = DECISION_TIMEOUT_DEFAULT) {
  const baseUrl = import.meta.env.MAIN_VITE_DECISION_MODEL_UAT_BASE_URL?.trim().replace(/\/+$/, "")
  const apiKey = import.meta.env.MAIN_VITE_DECISION_MODEL_UAT_API_KEY?.trim()
  if (!baseUrl || !apiKey) return
  return {
    config: {
      id: BUILTIN_DECISION_ID,
      name: `[内置]${BUILTIN_DECISION_MODEL}`,
      model: BUILTIN_DECISION_MODEL,
      baseUrl,
      timeoutMs
    },
    apiKey
  }
}

const decisionKey = (id: string) => "DECISION_API_KEY__" + id

function readDecisionCatalog(): StoredDecisionCatalog {
  return getSettingsStore().get("decisionModels", {
    models: [],
    activeId: null
  }) as StoredDecisionCatalog
}

export function getDecisionCatalog(): DecisionCatalog {
  const { models, activeId, builtinTimeoutMs } = readDecisionCatalog()
  const env = parseEnvFile()
  const items = models.map((model) => ({ ...model, hasApiKey: !!env[decisionKey(model.id)] }))
  const builtin = builtinDecision(builtinTimeoutMs)
  if (builtin) items.unshift({ ...builtin.config, hasApiKey: true })
  return { activeId: items.some((item) => item.id === activeId) ? activeId : null, models: items }
}

export function getActiveDecisionTurn(): DecisionTurn | undefined {
  try {
    const { models, activeId, builtinTimeoutMs } = readDecisionCatalog()
    if (!activeId) return
    const builtin = activeId === BUILTIN_DECISION_ID ? builtinDecision(builtinTimeoutMs) : undefined
    const selected = builtin?.config ?? models.find((item) => item.id === activeId)
    if (!selected) return
    const apiKey = builtin?.apiKey ?? parseEnvFile()[decisionKey(selected.id)]
    if (!apiKey) return
    return {
      features: getStoredDecisionFeatures(),
      connection: { ...selected, apiKey },
      shadow: process.env.CMB_DECISION_SHADOW === "1",
      featureSignals: getReviewFeatureSignals(),
      reviewSignal: getAutomaticReviewSignal()
    }
  } catch {
    console.warn("[Decision] Cannot load the selected model")
    return undefined
  }
}

export function resolveDecisionConnection(input: DecisionModelDraft): DecisionConnection {
  const baseUrl = assertValidBaseUrl(input.baseUrl).replace(/\/+$/, "")
  const model = input.model.trim()
  if (!model) throw new Error("模型名称不能为空")
  const timeoutMs = input.timeoutMs
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < DECISION_TIMEOUT_MIN ||
    timeoutMs > DECISION_TIMEOUT_MAX
  )
    throw new Error("请求超时必须为 200 到 10000 毫秒的整数")
  if (input.id === BUILTIN_DECISION_ID) {
    const builtin = builtinDecision(timeoutMs)
    if (!builtin) throw new Error("内置决策模型未配置")
    if (
      input.name !== builtin.config.name ||
      model !== builtin.config.model ||
      baseUrl !== builtin.config.baseUrl ||
      input.apiKey
    ) {
      throw new Error("内置决策模型仅支持修改请求超时和启用状态")
    }
    return { baseUrl, model, timeoutMs, apiKey: builtin.apiKey }
  }
  const saved = readDecisionCatalog().models.find((item) => item.id === input.id)
  if (input.id && !saved) throw new Error("找不到该决策模型")
  // A saved credential is scoped to the original service address.
  const apiKey =
    input.apiKey?.trim() || (saved?.baseUrl === baseUrl && parseEnvFile()[decisionKey(saved.id)])
  if (!apiKey || /[\r\n]/.test(apiKey)) throw new Error("请输入此服务的 API 密钥")
  return { baseUrl, model, timeoutMs, apiKey }
}

export function saveDecisionModel(input: DecisionModelDraft): DecisionCatalog {
  const { apiKey, ...connection } = resolveDecisionConnection(input)
  const name = input.name.trim()
  if (!name || typeof input.active !== "boolean") throw new Error("请填写完整的模型配置")
  const catalog = readDecisionCatalog()
  const { models, activeId } = catalog
  const id = input.id || uuid()
  if (id === BUILTIN_DECISION_ID) {
    catalog.builtinTimeoutMs = connection.timeoutMs
  } else {
    if (models.some((m) => m.name === name && m.id !== id)) throw new Error("显示名称已存在")
    const item = { id, name, ...connection }
    if (input.apiKey?.trim()) writeEnvFile({ ...parseEnvFile(), [decisionKey(id)]: apiKey })
    catalog.models = input.id ? models.map((m) => (m.id === id ? item : m)) : [...models, item]
  }
  catalog.activeId = input.active ? id : activeId === id ? null : activeId
  getSettingsStore().set("decisionModels", catalog)
  if (input.active || activeId === id) invalidateAutomaticReviews()
  return getDecisionCatalog()
}

export function removeDecisionModel(id: string): DecisionCatalog {
  if (id === BUILTIN_DECISION_ID) throw new Error("内置决策模型不可删除")
  const catalog = readDecisionCatalog()
  const { models, activeId } = catalog
  if (!models.some((item) => item.id === id)) throw new Error("找不到该决策模型")
  getSettingsStore().set("decisionModels", {
    ...catalog,
    models: models.filter((m) => m.id !== id),
    activeId: activeId === id ? null : activeId
  })
  const env = { ...parseEnvFile() }
  if (activeId === id) invalidateAutomaticReviews()
  delete env[decisionKey(id)]
  writeEnvFile(env)
  return getDecisionCatalog()
}

export function getCustomModelConfig(): CustomModelConfig | null {
  const configs = getCustomModelConfigs()
  return configs[0] ?? null
}

/**
 * Lazily-created handle to the shared electron-store "settings" file, which is
 * where the user-designated default model id is persisted (key "defaultModel").
 * Lazy so module init order never matters.
 */
let _settingsStore: Store | null = null
function getSettingsStore(): Store {
  if (!_settingsStore) {
    _settingsStore = new Store({ name: "settings", cwd: getOpenworkDir() })
  }
  return _settingsStore
}

export function readGlobalWorkspacePathProvenance(
  store: Pick<Store, "store"> = getSettingsStore()
): PathProvenance | undefined {
  const settings = store.store
  return readPathProvenance(settings.workspacePath, settings.workspacePathProvenance)
}

export function writeGlobalWorkspaceBinding(
  workspacePath: string | null,
  provenance?: PathProvenance,
  store: Pick<Store, "store"> = getSettingsStore()
): void {
  const settings = store.store
  if (workspacePath === null) delete settings.workspacePath
  else settings.workspacePath = workspacePath
  const bound = readPathProvenance(workspacePath, provenance)
  if (bound) settings.workspacePathProvenance = bound
  else delete settings.workspacePathProvenance
  store.store = settings
}

const MODEL_RETRY_SETTINGS_KEY = "modelRetry"
let modelRetrySettingsCache: ModelRetrySettings | undefined

export function getStoredModelRetrySettings(strict = false): ModelRetrySettings {
  if (modelRetrySettingsCache) return modelRetrySettingsCache
  try {
    const value = getSettingsStore().get(MODEL_RETRY_SETTINGS_KEY)
    const settings = value === undefined ? DEFAULT_MODEL_RETRY_SETTINGS : readModelRetrySettings(value, "storage")
    if (!settings) throw new Error("Invalid stored model retry settings")
    modelRetrySettingsCache = settings
    return settings
  } catch (error) {
    if (strict) throw error
    console.warn("[Storage] Failed to load model retry settings; using defaults:", error)
    return DEFAULT_MODEL_RETRY_SETTINGS
  }
}

export function setStoredModelRetrySettings(value: unknown): ModelRetrySettings {
  const settings = readModelRetrySettings(value)
  if (!settings) throw new Error("Invalid model retry settings")
  if ((settings.maxRetries === MODEL_RETRY_UNLIMITED && settings.unlimitedTimeoutMinutes === null) ||
      Object.values(settings.statusOverrides).includes(MODEL_RETRY_UNLIMITED)) {
    throw new Error("Unlimited model retries require a time limit")
  }
  getSettingsStore().set(MODEL_RETRY_SETTINGS_KEY, settings)
  modelRetrySettingsCache = settings
  return settings
}

export function getStoredIdleModelUseUat(): boolean {
  try {
    return getSettingsStore().get("idleModelUseUat", false) === true
  } catch (error) {
    console.warn("[Storage] Failed to load idle model environment; using production:", error)
    return false
  }
}

const BUILTIN_MODEL_OVERRIDES_KEY = "builtinModelOverrides"

// Older versions prefilled all three sampling fields. Only values explicitly
// saved by a version with optional sampling may reach a request.
function resetLegacySampling<T extends StoredBuiltinModelOverride>(record: T): T {
  if (
    record.samplingConfigured === true ||
    !("temperature" in record || "topP" in record || "topK" in record)
  ) return record
  const clean = { ...record }
  delete clean.temperature
  delete clean.topP
  delete clean.topK
  return clean
}

export function getBuiltinModelOverrides(): Record<string, StoredBuiltinModelOverride> {
  const raw = getSettingsStore().get(BUILTIN_MODEL_OVERRIDES_KEY, {}) as unknown
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const overrides = { ...raw } as Record<string, StoredBuiltinModelOverride>
  let changed = false
  for (const [id, record] of Object.entries(overrides)) {
    if (!record || typeof record !== "object") continue
    overrides[id] = resetLegacySampling(record)
    if (overrides[id] !== record) changed = true
  }
  if (changed) {
    try {
      getSettingsStore().set(BUILTIN_MODEL_OVERRIDES_KEY, overrides)
    } catch (error) {
      console.warn("[Models] Could not persist built-in sampling reset:", error)
    }
  }
  return overrides
}

export function setBuiltinModelOverride(id: string, override: StoredBuiltinModelOverride): void {
  const normalizedId = id.trim()
  if (!normalizedId) throw new Error("内置模型 ID 不能为空")
  const current = getBuiltinModelOverrides()
  getSettingsStore().set(BUILTIN_MODEL_OVERRIDES_KEY, {
    ...current,
    [normalizedId]: { ...override, samplingConfigured: true }
  })
}

export function resetBuiltinModelOverride(id: string): void {
  const current = getBuiltinModelOverrides()
  if (!(id in current)) return
  delete current[id]
  getSettingsStore().set(BUILTIN_MODEL_OVERRIDES_KEY, current)
}

export function getStoredDefaultModelId(): string {
  return String(getSettingsStore().get("defaultModel", "") || "").trim()
}

export function setStoredDefaultModelId(modelId: string): void {
  getSettingsStore().set("defaultModel", modelId.trim())
}

const NEW_THREAD_MODEL_PRIORITY_KEY = "newThreadModelPriority"

export function getNewThreadModelPriority(): NewThreadModelPriority {
  try {
    const value = getSettingsStore().get(NEW_THREAD_MODEL_PRIORITY_KEY)
    return isNewThreadModelPriority(value) ? value : DEFAULT_NEW_THREAD_MODEL_PRIORITY
  } catch (error) {
    console.warn("[Storage] Failed to read new thread model priority:", error)
    return DEFAULT_NEW_THREAD_MODEL_PRIORITY
  }
}

export function setNewThreadModelPriority(value: unknown): NewThreadModelPriority {
  if (!isNewThreadModelPriority(value)) throw new Error("Invalid new thread model priority")
  getSettingsStore().set(NEW_THREAD_MODEL_PRIORITY_KEY, value)
  return value
}

const WINDOW_CLOSE_BEHAVIOR_KEY = "windowCloseBehavior"
const STARTUP_VIEW_KEY = "startupView"
const GIT_CHANGE_NOTICE_ENABLED_KEY = "gitChangeNoticeEnabled"

export function getGitChangeNoticeEnabled(): boolean {
  try {
    return getSettingsStore().get(GIT_CHANGE_NOTICE_ENABLED_KEY, true) !== false
  } catch (error) {
    console.warn("[Storage] Failed to load Git change notice setting; using enabled:", error)
    return true
  }
}

export function setGitChangeNoticeEnabled(enabled: boolean): boolean {
  const normalized = Boolean(enabled)
  getSettingsStore().set(GIT_CHANGE_NOTICE_ENABLED_KEY, normalized)
  return normalized
}

export function getWindowCloseBehavior(): WindowCloseBehavior {
  try {
    return normalizeWindowCloseBehavior(getSettingsStore().get(WINDOW_CLOSE_BEHAVIOR_KEY))
  } catch (error) {
    console.warn("[Storage] Failed to load window close behavior; using ask:", error)
    return "ask"
  }
}

export function setWindowCloseBehavior(behavior: WindowCloseBehavior): WindowCloseBehavior {
  const normalized = normalizeWindowCloseBehavior(behavior)
  getSettingsStore().set(WINDOW_CLOSE_BEHAVIOR_KEY, normalized)
  return normalized
}

export function getStartupView(): StartupView {
  try {
    const value = getSettingsStore().get(STARTUP_VIEW_KEY)
    return isStartupView(value) ? value : DEFAULT_STARTUP_VIEW
  } catch (error) {
    console.warn("[Storage] Failed to load startup view:", error)
    return DEFAULT_STARTUP_VIEW
  }
}

export function setStartupView(view: unknown): StartupView {
  if (!isStartupView(view)) throw new Error("Invalid startup view")
  getSettingsStore().set(STARTUP_VIEW_KEY, view)
  return view
}

const AGENT_GRAPH_RECURSION_LIMIT_KEY = "agentGraphRecursionLimit"

const AGENT_TOOL_STRATEGY_KEY = "agentToolStrategy"
const DECISION_FEATURES_KEY = "decisionFeatures"

/** Hand-editable in the existing application-data settings.json; read for each Bot run. */
export function getStoredBotContextBudget(): number {
  try {
    const value = getSettingsStore().get("botContextBudgetTokens")
    if (value !== undefined && !isBotContextBudget(value)) {
      console.warn("[Storage] Invalid botContextBudgetTokens in settings.json; using 500000.")
    }
    return normalizeBotContextBudget(value)
  } catch {
    console.warn("[Storage] Failed to read Bot context budget from settings.json; using 500000.")
    return normalizeBotContextBudget(undefined)
  }
}

export function getStoredDecisionFeatures(): DecisionFeatures {
  try {
    return normalizeDecisionFeatures(getSettingsStore().get(DECISION_FEATURES_KEY))
  } catch (error) {
    console.warn("[Storage] Failed to load decision features; using disabled defaults:", error)
    return normalizeDecisionFeatures(undefined)
  }
}

export function setStoredDecisionFeatures(value: unknown): DecisionFeatures {
  if (!isDecisionFeatures(value)) throw new Error("Invalid decision features")
  getSettingsStore().set(DECISION_FEATURES_KEY, value)
  return value
}

export function getStoredGarbledGuard(): boolean {
  try {
    return getSettingsStore().get("garbledGuardEnabled") === true
  } catch (error) {
    console.warn("[Storage] Failed to load garbled guard setting:", error)
    return false
  }
}

export function setStoredGarbledGuard(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid garbled guard setting")
  getSettingsStore().set("garbledGuardEnabled", value)
  return value
}

export function getStoredRepetitionGuard(): boolean {
  try {
    return getSettingsStore().get("repetitionGuardEnabled") !== false
  } catch (error) {
    console.warn("[Storage] Failed to load repetition guard setting:", error)
    return true
  }
}

export function setStoredRepetitionGuard(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid repetition guard setting")
  getSettingsStore().set("repetitionGuardEnabled", value)
  return value
}

export function getStoredAgentToolStrategy(): AgentToolStrategy {
  try {
    return normalizeAgentToolStrategy(getSettingsStore().get(AGENT_TOOL_STRATEGY_KEY))
  } catch (error) {
    console.warn("[Storage] Failed to load tool strategy; using standard:", error)
    return "standard"
  }
}

export function setStoredAgentToolStrategy(value: unknown): AgentToolStrategy {
  if (!isAgentToolStrategy(value)) throw new Error("Invalid agent tool strategy")
  getSettingsStore().set(AGENT_TOOL_STRATEGY_KEY, value)
  return value
}

export function getStoredAgentGraphRecursionLimit(): number {
  try {
    return normalizeAgentGraphRecursionLimit(
      getSettingsStore().get(AGENT_GRAPH_RECURSION_LIMIT_KEY)
    )
  } catch (error) {
    console.warn("[Storage] Failed to load agent graph recursion limit; using default:", error)
    return normalizeAgentGraphRecursionLimit(undefined)
  }
}

export function setStoredAgentGraphRecursionLimit(value: unknown): number {
  if (!isAgentGraphRecursionLimit(value)) {
    throw new Error("Agent graph recursion limit must be an integer between 25 and 100000")
  }
  getSettingsStore().set(AGENT_GRAPH_RECURSION_LIMIT_KEY, value)
  return value
}

const WORKFLOW_WORKTREE_TIMEOUT_MINUTES_KEY = "workflowWorktreeTimeoutMinutes"

export function getStoredWorkflowWorktreeTimeoutMinutes(): number {
  try {
    return normalizeWorkflowWorktreeTimeoutMinutes(
      getSettingsStore().get(WORKFLOW_WORKTREE_TIMEOUT_MINUTES_KEY)
    )
  } catch (error) {
    console.warn("[Storage] Failed to load workflow worktree timeout; using default:", error)
    return normalizeWorkflowWorktreeTimeoutMinutes(undefined)
  }
}

export function setStoredWorkflowWorktreeTimeoutMinutes(value: unknown): number {
  if (!isWorkflowWorktreeTimeoutMinutes(value)) {
    throw new Error("Workflow worktree timeout must be an integer between 1 and 120 minutes")
  }
  getSettingsStore().set(WORKFLOW_WORKTREE_TIMEOUT_MINUTES_KEY, value)
  return value
}

const WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_KEY = "workflowWorktreeRemoveTimeoutMinutes"

export function getStoredWorkflowWorktreeRemoveTimeoutMinutes(): number {
  try {
    return normalizeWorkflowWorktreeRemoveTimeoutMinutes(
      getSettingsStore().get(WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_KEY)
    )
  } catch (error) {
    console.warn(
      "[Storage] Failed to load workflow worktree removal timeout; using default:",
      error
    )
    return normalizeWorkflowWorktreeRemoveTimeoutMinutes(undefined)
  }
}

export function setStoredWorkflowWorktreeRemoveTimeoutMinutes(value: unknown): number {
  if (!isWorkflowWorktreeRemoveTimeoutMinutes(value)) {
    throw new Error("Workflow worktree removal timeout must be an integer between 1 and 10 minutes")
  }
  getSettingsStore().set(WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_KEY, value)
  return value
}

/** Enabled expert-library agent names (专家团 opt-ins), persisted in the shared
 * settings store (key "enabledExpertAgents"). Non-string entries are dropped
 * defensively; validity against the current library is the caller's concern
 * (stored names may outlive a library upgrade). */
export function getEnabledExpertAgents(): string[] {
  const raw = getSettingsStore().get("enabledExpertAgents", []) as unknown
  if (!Array.isArray(raw)) return []
  return raw.filter((n): n is string => typeof n === "string")
}

export function setEnabledExpertAgents(names: string[]): void {
  getSettingsStore().set("enabledExpertAgents", names)
}

/**
 * Resolve the user-designated default model config (the "默认模型" chosen in
 * settings), falling back to the first configured model when no explicit
 * default is set or the stored id no longer matches a config.
 *
 * Use this anywhere a background / sub-agent task (skill draft generation,
 * trace optimization, worthiness judging, …) should run on the default model
 * rather than the chat's currently-selected model.
 */
export function getDefaultModelConfig(): CustomModelConfig | null {
  const configs = getCustomModelConfigs()
  if (configs.length === 0) return null

  const stored = String(getSettingsStore().get("defaultModel", "") || "").trim()
  if (stored) {
    const normalizedId = stored.startsWith("custom:") ? stored.slice("custom:".length) : stored
    const matched =
      configs.find((config) => config.id === normalizedId) ??
      configs.find((config) => config.model === normalizedId || config.model === stored)
    if (matched) return matched
  }

  return configs[0] ?? null
}

let customModelsRawCache: StoredCustomModelRecord[] | null = null

function cloneStoredCustomModels(items: StoredCustomModelRecord[]): StoredCustomModelRecord[] {
  return items.map((item) => ({ ...item }))
}

function readCustomModelsRaw(strict = false): StoredCustomModelRecord[] {
  if (!strict && customModelsRawCache) return cloneStoredCustomModels(customModelsRawCache)
  getOpenworkDir()
  try {
    const content = readFileSync(CUSTOM_MODELS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (!Array.isArray(parsed)) throw new Error("模型目录格式无效")
    const clean = parsed.map(item =>
      item && typeof item === "object" && !Array.isArray(item) ? resetLegacySampling(item) : item
    )
    customModelsRawCache = clean.filter(
      (item): item is StoredCustomModelRecord =>
        !!item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        typeof (item as { name?: unknown }).name === "string" &&
        typeof (item as { baseUrl?: unknown }).baseUrl === "string" &&
        typeof (item as { model?: unknown }).model === "string"
    )
    if (clean.some((record, i) => record !== parsed[i])) {
      try {
        persistCustomModelsFile(clean)
      } catch (error) {
        console.warn("[Models] Could not persist custom sampling reset:", error)
      }
    }
    return cloneStoredCustomModels(customModelsRawCache)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return []
    if (strict) throw error
    return []
  }
}

function persistCustomModelsFile(items: unknown[]): void {
  const tempFile = `${CUSTOM_MODELS_FILE}.${uuid()}.tmp`
  try {
    writeFileSync(tempFile, JSON.stringify(items, null, 2))
    renameSync(tempFile, CUSTOM_MODELS_FILE)
  } finally {
    if (existsSync(tempFile)) unlinkSync(tempFile)
  }
}

function writeCustomModelsRaw(items: StoredCustomModelRecord[]): void {
  persistCustomModelsFile(items)
  customModelsRawCache = cloneStoredCustomModels(items)
}

function writeUserInfoModelsRaw(items: UserInfoConfig): void {
  writeFileSync(USERINFO_MODELS_FILE, JSON.stringify(items, null, 2))
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
}

let _legacyMigrated = false
function migrateLegacyCustomModel(): void {
  if (_legacyMigrated) return
  _legacyMigrated = true

  getOpenworkDir()
  if (existsSync(CUSTOM_MODELS_FILE) || !existsSync(CUSTOM_MODEL_FILE)) return

  try {
    const content = readFileSync(CUSTOM_MODEL_FILE, "utf-8")
    const legacy = JSON.parse(content) as {
      baseUrl?: string
      model?: string
      maxTokens?: number
    }
    if (!legacy.baseUrl || !legacy.model) return

    const baseId = slugify(`${legacy.model}-${legacy.baseUrl}`) || "custom-model"
    const migrated: StoredCustomModelRecord = {
      id: baseId,
      name: legacy.model,
      baseUrl: legacy.baseUrl,
      model: legacy.model,
      maxTokens: normalizeMaxTokens(legacy.maxTokens),
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      samplingConfigured: true
    }
    writeCustomModelsRaw([migrated])
  } catch {
    // Ignore migration failures and keep legacy behavior.
  }
}

// Before declaration provenance was stored, even a missing field was written as ["text"].
function storedModalities(record: StoredCustomModelRecord) {
  const inputModalities = modelInputModalities(record.inputModalities)
  return {
    ...declaredDocumentTools(record.documentTools),
    inputModalities,
    inputModalitiesDeclared: inputModalities.includes("image") ||
      (record.inputModalitiesDeclared === true && Array.isArray(record.inputModalities) &&
        record.inputModalities.includes("text"))
  }
}

function toPublicConfig(
  config: StoredCustomModelRecord,
  env?: Record<string, string>
): CustomModelPublicConfig {
  const tokenBudget = normalizeStoredModelTokenBudget(config.maxTokens, config.maxOutputTokens)
  const enableThinking = resolveEnableThinkingSetting(
    config.enableThinking,
    config.interleavedThinking
  )
  return {
    id: config.id,
    name: config.name || config.model,
    baseUrl: config.baseUrl,
    model: config.model,
    ...storedModalities(config),
    imageInputLimits: normalizeImageInputLimits(config.imageInputLimits),
    hasApiKey: !!getCustomModelApiKey(config.id, env),
    maxTokens: tokenBudget.maxTokens,
    maxOutputTokens: tokenBudget.maxOutputTokens,
    temperature: normalizeTemperature(config.temperature),
    topP: normalizeTopP(config.topP),
    topK: normalizeTopK(config.topK),
    enableThinking,
    enableThinkingEffort: resolveThinkingEffortEnabled(enableThinking, config.enableThinkingEffort),
    interleavedThinking: resolveInterleavedThinkingSetting(
      config.model,
      config.interleavedThinking,
      enableThinking
    ),
    thinkingEffort: normalizeThinkingEffort(config.thinkingEffort),
    ...(config.tier !== undefined && { tier: config.tier })
  }
}

export function getCustomModelConfigs(strict = false): CustomModelConfig[] {
  migrateLegacyCustomModel()
  const env = parseEnvFile()
  return readCustomModelsRaw(strict).map((item) => {
    const tokenBudget = normalizeStoredModelTokenBudget(item.maxTokens, item.maxOutputTokens)
    const enableThinking = resolveEnableThinkingSetting(
      item.enableThinking,
      item.interleavedThinking
    )
    return {
      id: item.id,
      name: item.name || item.model,
      baseUrl: item.baseUrl,
      model: item.model,
      ...storedModalities(item),
      imageInputLimits: normalizeImageInputLimits(item.imageInputLimits),
      apiKey: getCustomModelApiKey(item.id, env),
      maxTokens: tokenBudget.maxTokens,
      maxOutputTokens: tokenBudget.maxOutputTokens,
      temperature: normalizeTemperature(item.temperature),
      topP: normalizeTopP(item.topP),
      topK: normalizeTopK(item.topK),
      enableThinking,
      enableThinkingEffort: resolveThinkingEffortEnabled(enableThinking, item.enableThinkingEffort),
      interleavedThinking: resolveInterleavedThinkingSetting(
        item.model,
        item.interleavedThinking,
        enableThinking
      ),
      thinkingEffort: normalizeThinkingEffort(item.thinkingEffort),
      ...(item.tier !== undefined && { tier: item.tier })
    }
  })
}

export function getCustomModelConfigById(id: string): CustomModelConfig | null {
  migrateLegacyCustomModel()
  const record = readCustomModelsRaw().find((item) => item.id === id)
  if (!record) return null
  const tokenBudget = normalizeStoredModelTokenBudget(record.maxTokens, record.maxOutputTokens)
  const enableThinking = resolveEnableThinkingSetting(
    record.enableThinking,
    record.interleavedThinking
  )
  return {
    id: record.id,
    name: record.name || record.model,
    baseUrl: record.baseUrl,
    model: record.model,
    ...storedModalities(record),
    imageInputLimits: normalizeImageInputLimits(record.imageInputLimits),
    apiKey: getCustomModelApiKey(record.id),
    maxTokens: tokenBudget.maxTokens,
    maxOutputTokens: tokenBudget.maxOutputTokens,
    temperature: normalizeTemperature(record.temperature),
    topP: normalizeTopP(record.topP),
    topK: normalizeTopK(record.topK),
    enableThinking,
    enableThinkingEffort: resolveThinkingEffortEnabled(enableThinking, record.enableThinkingEffort),
    interleavedThinking: resolveInterleavedThinkingSetting(
      record.model,
      record.interleavedThinking,
      enableThinking
    ),
    thinkingEffort: normalizeThinkingEffort(record.thinkingEffort),
    ...(record.tier !== undefined && { tier: record.tier })
  }
}

export function getUserInfo(): UserInfoConfig | null {
  if (!existsSync(USERINFO_MODELS_FILE)) return null
  const content = readFileSync(USERINFO_MODELS_FILE, "utf-8")
  const userInfo = JSON.parse(content) as UserInfoConfig
  return userInfo
}

export function upsertCustomModelConfig(
  config: Omit<CustomModelConfig, "id"> & { id?: string }
): string {
  getOpenworkDir()
  migrateLegacyCustomModel()

  const validatedMaxTokens = assertValidMaxTokens(config.maxTokens)
  const validatedMaxOutputTokens = assertValidMaxOutputTokens(config.maxOutputTokens)
  calculateSummarizationTriggerTokens(validatedMaxTokens, validatedMaxOutputTokens)
  const validatedTemperature = assertValidTemperature(config.temperature)
  const validatedTopP = assertValidTopP(config.topP)
  const validatedTopK = assertValidTopK(config.topK)
  const validatedBaseUrl = assertValidBaseUrl(config.baseUrl)
  const normalizedName = config.name.trim()
  const normalizedModel = config.model.trim()
  if (!normalizedName) {
    throw new Error("显示名称不能为空")
  }
  if (!normalizedModel) {
    throw new Error("模型名称不能为空")
  }
  const items = readCustomModelsRaw()
  let targetId: string

  if (config.id) {
    targetId = config.id
  } else {
    const baseId = slugify(normalizedName || normalizedModel || "custom-model") || "custom-model"
    targetId = baseId
    let suffix = 1
    while (items.some((item) => item.id === targetId)) {
      suffix += 1
      targetId = `${baseId}-${suffix}`
    }
  }

  const duplicate = items.find((item) => item.name === normalizedName && item.id !== targetId)
  if (duplicate) {
    throw new Error("显示名称不能重复，请使用不同的显示名称")
  }

  const enableThinking = resolveEnableThinkingSetting(
    config.enableThinking,
    config.interleavedThinking
  )
  const index = items.findIndex(item => item.id === targetId)
  const prior = items[index]
  // A hidden control can omit the field. Keep an opt-out across edits, never carry
  // a positive declaration to a different endpoint or model.
  const retainedTools = prior && (prior.documentTools === "none" ||
    (prior.model === normalizedModel && prior.baseUrl === validatedBaseUrl)) ? prior.documentTools : undefined
  const nextRecord: StoredCustomModelRecord = {
    ...declaredDocumentTools(config.documentTools ?? retainedTools),
    id: targetId,
    samplingConfigured: true,
    name: normalizedName,
    baseUrl: validatedBaseUrl,
    model: normalizedModel,
    inputModalities: modelInputModalities(config.inputModalities),
    inputModalitiesDeclared: config.inputModalitiesDeclared !== false && Array.isArray(config.inputModalities) &&
      (config.inputModalities.includes("text") || config.inputModalities.includes("image")),
    imageInputLimits: normalizeImageInputLimits(config.imageInputLimits),
    maxTokens: validatedMaxTokens,
    maxOutputTokens: validatedMaxOutputTokens,
    temperature: validatedTemperature,
    topP: validatedTopP,
    topK: validatedTopK,
    enableThinking,
    enableThinkingEffort: resolveThinkingEffortEnabled(enableThinking, config.enableThinkingEffort),
    interleavedThinking: resolveInterleavedThinkingSetting(
      normalizedModel,
      config.interleavedThinking,
      enableThinking
    ),
    thinkingEffort: normalizeThinkingEffort(config.thinkingEffort),
    ...(config.tier !== undefined && { tier: config.tier })
  }

  if (index >= 0) {
    items[index] = nextRecord
  } else {
    items.push(nextRecord)
  }

  writeCustomModelsRaw(items)

  if (config.apiKey?.trim()) {
    setCustomModelApiKey(targetId, config.apiKey.trim())
  }

  return targetId
}

export function upsertUserInfoConfig(config: Omit<UserInfoConfig, "id"> & { id?: string }): string {
  writeUserInfoModelsRaw(config)
  return config.userName || ""
}

export function getCustomModelPublicConfig(): CustomModelPublicConfig | null {
  const configs = getCustomModelPublicConfigs()
  return configs[0] ?? null
}

export function getCustomModelPublicConfigById(id: string): CustomModelPublicConfig | null {
  migrateLegacyCustomModel()
  const target = readCustomModelsRaw().find((item) => item.id === id)
  return target ? toPublicConfig(target) : null
}

export function getCustomModelPublicConfigs(): CustomModelPublicConfig[] {
  migrateLegacyCustomModel()
  const env = parseEnvFile()
  return readCustomModelsRaw().map((item) => toPublicConfig(item, env))
}

export function setCustomModelConfig(config: CustomModelConfig): void {
  upsertCustomModelConfig(config)
}

export function deleteCustomModelConfig(id: string): void {
  migrateLegacyCustomModel()

  const items = readCustomModelsRaw()
  const existed = items.some((item) => item.id === id)
  const next = items.filter((item) => item.id !== id)
  writeCustomModelsRaw(next)
  if (existed) {
    deleteCustomModelApiKey(id)
  }
}

export function deleteAllCustomModelConfigs(): void {
  migrateLegacyCustomModel()
  if (existsSync(CUSTOM_MODELS_FILE)) {
    unlinkSync(CUSTOM_MODELS_FILE)
  }
  if (existsSync(CUSTOM_MODEL_FILE)) {
    unlinkSync(CUSTOM_MODEL_FILE)
  }
  customModelsRawCache = []
  deleteAllCustomModelApiKeys()
}

// MCP Connectors
const MCP_CONNECTORS_FILE = join(OPENWORK_DIR, "mcp-connectors.json")

export function getMcpConnectorsPath(): string {
  getOpenworkDir()
  return MCP_CONNECTORS_FILE
}

function normalizeStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const result: Record<string, string> = {}
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entryValue === "string") {
      result[key] = entryValue
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function normalizeMcpConnector(value: unknown): import("./types").McpConnectorConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null

  const entry = value as Record<string, unknown>
  if (typeof entry.id !== "string" || typeof entry.name !== "string") {
    return null
  }

  const hasUrl = typeof entry.url === "string" && entry.url.trim().length > 0
  const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0
  if (entry.kind !== "stdio" && entry.kind !== "remote" && !hasUrl && !hasCommand) {
    return null
  }
  const kind = resolveMcpConnectorKind({
    kind: entry.kind === "stdio" || entry.kind === "remote" ? entry.kind : undefined,
    url: hasUrl ? String(entry.url) : undefined,
    command: hasCommand ? String(entry.command) : undefined
  })

  const advanced =
    entry.advanced && typeof entry.advanced === "object" && !Array.isArray(entry.advanced)
      ? (() => {
          const advancedEntry = entry.advanced as Record<string, unknown>
          const reconnect =
            advancedEntry.reconnect &&
            typeof advancedEntry.reconnect === "object" &&
            !Array.isArray(advancedEntry.reconnect)
              ? {
                  enabled:
                    typeof (advancedEntry.reconnect as Record<string, unknown>).enabled ===
                    "boolean"
                      ? ((advancedEntry.reconnect as Record<string, unknown>).enabled as boolean)
                      : undefined,
                  maxAttempts:
                    typeof (advancedEntry.reconnect as Record<string, unknown>).maxAttempts ===
                    "number"
                      ? ((advancedEntry.reconnect as Record<string, unknown>).maxAttempts as number)
                      : undefined,
                  delayMs:
                    typeof (advancedEntry.reconnect as Record<string, unknown>).delayMs === "number"
                      ? ((advancedEntry.reconnect as Record<string, unknown>).delayMs as number)
                      : undefined
                }
              : undefined
          const transport: import("./types").McpConnectorAdvanced["transport"] =
            advancedEntry.transport === "sse" || advancedEntry.transport === "streamable-http"
              ? advancedEntry.transport
              : undefined

          const normalizedAdvanced: import("./types").McpConnectorAdvanced = {
            headers: normalizeStringRecord(advancedEntry.headers),
            transport,
            reconnect:
              reconnect && Object.values(reconnect).some((field) => field !== undefined)
                ? reconnect
                : undefined
          }
          return normalizedAdvanced
        })()
      : undefined

  const connector: import("./types").McpConnectorConfig = {
    id: entry.id,
    name: entry.name,
    kind,
    enabled: typeof entry.enabled === "boolean" ? entry.enabled : true,
    lazyLoad: typeof entry.lazyLoad === "boolean" ? entry.lazyLoad : false,
    createdAt: typeof entry.createdAt === "string" ? entry.createdAt : new Date().toISOString(),
    updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString()
  }

  if (
    typeof entry.aliasSlot === "number" &&
    Number.isSafeInteger(entry.aliasSlot) &&
    entry.aliasSlot > 0
  ) {
    connector.aliasSlot = entry.aliasSlot
  }

  if (kind === "remote" && hasUrl) {
    connector.url = String(entry.url).trim()
    if (advanced && Object.values(advanced).some((field) => field !== undefined)) {
      connector.advanced = advanced
    }
  }

  if (kind === "stdio" && hasCommand) {
    connector.stdioLifecycle = parseStdioLifecycle(entry.stdioLifecycle, connector.name)
    if (entry.stdioReconnectSafe === true && !isManagedBrowserConnector(connector.name)) {
      connector.stdioReconnectSafe = true
    }
    connector.command = String(entry.command).trim()
    connector.args =
      Array.isArray(entry.args) && entry.args.every((arg): arg is string => typeof arg === "string")
        ? entry.args
        : []
    const env = normalizeStringRecord(entry.env)
    if (env) {
      connector.env = env
    }
  }

  return connector
}

export function getMcpConnectors(): import("./types").McpConnectorConfig[] {
  getOpenworkDir()
  if (!existsSync(MCP_CONNECTORS_FILE)) {
    return []
  }
  try {
    const content = readFileSync(MCP_CONNECTORS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (!Array.isArray(parsed)) {
      console.error(`[MCP] Invalid connector config: ${MCP_CONNECTORS_FILE}`)
      return []
    }
    return parsed
      .map((item) => normalizeMcpConnector(item))
      .filter((item): item is import("./types").McpConnectorConfig => item !== null)
  } catch (error) {
    console.error(`[MCP] Failed to read connector config: ${MCP_CONNECTORS_FILE}`, error)
    return []
  }
}

export function getEnabledMcpConnectors(): import("./types").McpConnectorConfig[] {
  return getMcpConnectors().filter((c) => c.enabled)
}

export function upsertMcpConnector(
  config: import("./types").McpConnectorUpsert & { id?: string },
  observedSlot?: number | null
): string {
  getOpenworkDir()
  const items = getMcpConnectors()
  const now = new Date().toISOString()
  const id = config.id ?? uuid()
  const existing = items.find((i) => i.id === id)
  const kind = resolveMcpConnectorKind(config)
  const next: import("./types").McpConnectorConfig = {
    id,
    name: config.name.trim(),
    kind,
    enabled: config.enabled ?? true,
    lazyLoad: config.lazyLoad ?? false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }
  if (kind === "remote") {
    next.url = config.url?.trim()
    next.advanced = config.advanced
  } else {
    next.stdioLifecycle = parseStdioLifecycle(config.stdioLifecycle, next.name)
    if (config.stdioReconnectSafe === true && !isManagedBrowserConnector(next.name)) {
      next.stdioReconnectSafe = true
    }
    next.command = config.command?.trim()
    next.args = config.args ?? []
    next.env = config.env
  }
  // A disabled or empty legacy connector had no position in the old
  // catalog. Append it on opt-in instead of inserting it ahead of live IDs.
  const optingIn =
    next.stdioLifecycle &&
    next.stdioLifecycle !== "auto" &&
    (!existing?.stdioLifecycle || existing.stdioLifecycle === "auto") &&
    !existing?.aliasSlot
  const unlisted = optingIn && (!existing?.enabled || observedSlot === null)
  if (
    existing &&
    !unlisted &&
    mcpProviderAliasBase(existing.name) === mcpProviderAliasBase(next.name)
  ) {
    next.aliasSlot = optingIn ? (observedSlot ?? undefined) : existing.aliasSlot
  } else {
    // Reserve names only, without connecting to any plugin. Existing profiles
    // without slots keep their original ordering by provider key.
    const pluginNames = getPlugins()
      .filter((plugin) => plugin.mcpServerCount > 0)
      .flatMap((plugin) => {
        const servers = parseMcpJsonFile(join(plugin.path, ".mcp.json"))
        return Object.keys(servers ?? {}).map((name) => ({
          providerKey: `plugin:${plugin.id}/${name}`,
          providerDisplayName: name
        }))
      })
    next.aliasSlot = nextProviderAliasSlot(next.name, [
      ...items
        .filter((c) => c.id !== id)
        .map((c) => ({
          providerKey: c.id,
          providerDisplayName: c.name || c.id,
          aliasSlot: c.aliasSlot
        })),
      ...pluginNames
    ])
  }
  const index = items.findIndex((i) => i.id === id)
  if (index >= 0) items[index] = next
  else items.push(next)
  writeFileSync(MCP_CONNECTORS_FILE, JSON.stringify(items, null, 2))
  return id
}

export function deleteMcpConnector(id: string): void {
  getOpenworkDir()
  const items = getMcpConnectors().filter((i) => i.id !== id)
  writeFileSync(MCP_CONNECTORS_FILE, JSON.stringify(items, null, 2))
}

export function setMcpConnectorEnabled(id: string, enabled: boolean): void {
  getOpenworkDir()
  const items = getMcpConnectors()
  const target = items.find((i) => i.id === id)
  if (!target) return
  const next = items.map((i) =>
    i.id === id ? { ...i, enabled, updatedAt: new Date().toISOString() } : i
  )
  writeFileSync(MCP_CONNECTORS_FILE, JSON.stringify(next, null, 2))
}

// Scheduled Tasks
const SCHEDULED_TASKS_FILE = join(OPENWORK_DIR, "scheduled-tasks.json")

function parseTime(timeStr: string | null | undefined): { hour: number; minute: number } {
  if (!timeStr) return { hour: 9, minute: 0 }
  const [h, m] = timeStr.split(":").map(Number)
  const hour = Number.isFinite(h) && h >= 0 && h <= 23 ? h : 9
  const minute = Number.isFinite(m) && m >= 0 && m <= 59 ? m : 0
  return { hour, minute }
}

export function computeNextRunAt(
  frequency: import("./types").ScheduledTaskFrequency,
  from: Date = new Date(),
  runAtTime?: string | null,
  weekday?: number | null,
  runAt?: string | null,
  intervalMinutes?: number | null
): string | null {
  if (frequency === "manual") return null
  if (frequency === "once") return runAt ?? null
  if (frequency === "interval") {
    const mins = intervalMinutes && intervalMinutes > 0 ? intervalMinutes : 5
    const next = new Date(from)
    next.setMinutes(next.getMinutes() + mins, 0, 0)
    return next.toISOString()
  }
  const { hour, minute } = parseTime(runAtTime)

  if (frequency === "hourly") {
    const next = new Date(from)
    next.setHours(next.getHours() + 1, minute, 0, 0)
    return next.toISOString()
  }

  // Try today's candidate first; only advance if it's already past
  const today = new Date(from)
  today.setHours(hour, minute, 0, 0)

  if (frequency === "daily") {
    if (today >= from) return today.toISOString()
    const tomorrow = new Date(today)
    tomorrow.setDate(tomorrow.getDate() + 1)
    return tomorrow.toISOString()
  }

  if (frequency === "weekdays") {
    const isWeekday = (d: Date): boolean => d.getDay() !== 0 && d.getDay() !== 6
    if (today >= from && isWeekday(today)) return today.toISOString()
    const next = new Date(from)
    do {
      next.setDate(next.getDate() + 1)
    } while (next.getDay() === 0 || next.getDay() === 6)
    next.setHours(hour, minute, 0, 0)
    return next.toISOString()
  }

  if (frequency === "weekly") {
    const raw = weekday ?? from.getDay()
    const targetDay = raw >= 0 && raw <= 6 ? raw : from.getDay()
    if (today >= from && from.getDay() === targetDay) return today.toISOString()
    const next = new Date(from)
    for (let i = 0; i < 7; i++) {
      next.setDate(next.getDate() + 1)
      if (next.getDay() === targetDay) break
    }
    next.setHours(hour, minute, 0, 0)
    return next.toISOString()
  }

  return null
}

export function getScheduledTasks(): import("./types").ScheduledTask[] {
  getOpenworkDir()
  if (!existsSync(SCHEDULED_TASKS_FILE)) return []
  try {
    const content = readFileSync(SCHEDULED_TASKS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is import("./types").ScheduledTask =>
        item != null &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).id === "string" &&
        typeof (item as Record<string, unknown>).name === "string" &&
        typeof (item as Record<string, unknown>).prompt === "string"
    )
  } catch {
    return []
  }
}

export function upsertScheduledTask(
  config: import("./types").ScheduledTaskUpsert & { id?: string }
): string {
  getOpenworkDir()
  const items = getScheduledTasks()
  const now = new Date().toISOString()
  const id = config.id ?? uuid()
  const existing = items.find((i) => i.id === id)
  const next: import("./types").ScheduledTask = {
    id,
    name: config.name.trim(),
    description: config.description.trim(),
    prompt: config.prompt.trim(),
    taskType: config.taskType ?? existing?.taskType ?? "action",
    modelId: config.modelId,
    modelSource: config.modelSource ?? (existing && existing.modelId === config.modelId ? existing.modelSource : undefined),
    workDir: config.workDir,
    imDeliveryContext: config.imDeliveryContext ?? existing?.imDeliveryContext ?? null,
    frequency: config.frequency,
    intervalMinutes: config.intervalMinutes ?? existing?.intervalMinutes ?? null,
    runAt: config.runAt ?? existing?.runAt ?? null,
    runAtTime: config.runAtTime ?? existing?.runAtTime ?? null,
    weekday: config.weekday ?? existing?.weekday ?? null,
    enabled: config.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastRunAt: existing?.lastRunAt ?? null,
    lastRunStatus: existing?.lastRunStatus ?? null,
    lastRunError: existing?.lastRunError ?? null,
    nextRunAt: computeNextRunAt(
      config.frequency,
      new Date(),
      config.runAtTime ?? existing?.runAtTime ?? null,
      config.weekday ?? existing?.weekday ?? null,
      config.runAt ?? existing?.runAt ?? null,
      config.intervalMinutes ?? existing?.intervalMinutes ?? null
    )
  }
  const index = items.findIndex((i) => i.id === id)
  if (index >= 0) {
    items[index] = next
  } else {
    items.push(next)
  }
  writeFileSync(SCHEDULED_TASKS_FILE, JSON.stringify(items, null, 2))
  return id
}

export function deleteScheduledTask(id: string): void {
  getOpenworkDir()
  const items = getScheduledTasks().filter((i) => i.id !== id)
  writeFileSync(SCHEDULED_TASKS_FILE, JSON.stringify(items, null, 2))
  // Clean up run history for the deleted task
  const runs = readTaskRuns().filter((r) => r.taskId !== id)
  writeFileSync(TASK_RUNS_FILE, JSON.stringify(runs, null, 2))
}

export function setScheduledTaskEnabled(id: string, enabled: boolean): void {
  getOpenworkDir()
  const items = getScheduledTasks()
  const target = items.find((i) => i.id === id)
  if (!target) return
  const now = new Date()
  const next = items.map((i) => {
    if (i.id !== id) return i
    const updated = { ...i, enabled, updatedAt: now.toISOString() }
    if (enabled && i.frequency !== "manual") {
      if (i.frequency === "once") {
        // Don't re-arm a once task whose runAt has already passed
        const runAtDate = i.runAt ? new Date(i.runAt) : null
        updated.nextRunAt = runAtDate && runAtDate > now ? i.runAt : null
      } else {
        updated.nextRunAt = computeNextRunAt(
          i.frequency,
          now,
          i.runAtTime,
          i.weekday,
          i.runAt,
          i.intervalMinutes
        )
      }
    }
    return updated
  })
  writeFileSync(SCHEDULED_TASKS_FILE, JSON.stringify(next, null, 2))
}

export function updateScheduledTaskRunResult(
  id: string,
  status: "ok" | "error",
  error: string | null
): void {
  getOpenworkDir()
  const items = getScheduledTasks()
  const target = items.find((i) => i.id === id)
  if (!target) return
  const now = new Date()
  const next = items.map((i) =>
    i.id === id
      ? {
          ...i,
          lastRunAt: now.toISOString(),
          lastRunStatus: status,
          lastRunError: error,
          nextRunAt:
            i.frequency === "once"
              ? null
              : computeNextRunAt(
                  i.frequency,
                  now,
                  i.runAtTime,
                  i.weekday,
                  i.runAt,
                  i.intervalMinutes
                ),
          updatedAt: now.toISOString()
        }
      : i
  )
  writeFileSync(SCHEDULED_TASKS_FILE, JSON.stringify(next, null, 2))
}

// Task Run History
const TASK_RUNS_FILE = join(OPENWORK_DIR, "task-runs.json")
const MAX_RUNS_PER_TASK = 20
const MAX_TOTAL_RUNS = 200

function readTaskRuns(): import("./types").TaskRunRecord[] {
  getOpenworkDir()
  if (!existsSync(TASK_RUNS_FILE)) return []
  try {
    const content = readFileSync(TASK_RUNS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is import("./types").TaskRunRecord =>
        item != null &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).id === "string" &&
        typeof (item as Record<string, unknown>).taskId === "string"
    )
  } catch {
    return []
  }
}

export function addTaskRunRecord(record: import("./types").TaskRunRecord): void {
  getOpenworkDir()
  const runs = readTaskRuns()
  runs.unshift(record)
  // Trim: keep at most MAX_TOTAL_RUNS overall, MAX_RUNS_PER_TASK per task
  const counts = new Map<string, number>()
  const trimmed = runs
    .filter((r) => {
      const n = (counts.get(r.taskId) ?? 0) + 1
      counts.set(r.taskId, n)
      return n <= MAX_RUNS_PER_TASK
    })
    .slice(0, MAX_TOTAL_RUNS)
  writeFileSync(TASK_RUNS_FILE, JSON.stringify(trimmed, null, 2))
}

export function getTaskRunHistory(taskId: string, limit = 10): import("./types").TaskRunRecord[] {
  return readTaskRuns()
    .filter((r) => r.taskId === taskId)
    .slice(0, limit)
}

// Heartbeat
const HEARTBEAT_CONFIG_FILE = join(OPENWORK_DIR, "heartbeat-config.json")
const HEARTBEAT_MD_FILE = join(OPENWORK_DIR, "HEARTBEAT.md")

const DEFAULT_HEARTBEAT_PROMPT =
  "Review the HEARTBEAT.md content provided in your system prompt (Project Context section). Follow it strictly. Do not infer or repeat old tasks from prior chats. If nothing needs attention, reply HEARTBEAT_OK."

function defaultHeartbeatConfig(): import("./types").HeartbeatConfig {
  return {
    enabled: false,
    intervalMinutes: 30,
    prompt: DEFAULT_HEARTBEAT_PROMPT,
    modelId: null,
    workDir: null,
    lastRunAt: null,
    lastRunStatus: null,
    lastRunError: null
  }
}

export function getHeartbeatConfig(): import("./types").HeartbeatConfig {
  getOpenworkDir()
  if (!existsSync(HEARTBEAT_CONFIG_FILE)) return defaultHeartbeatConfig()
  try {
    const content = readFileSync(HEARTBEAT_CONFIG_FILE, "utf-8")
    const parsed = JSON.parse(content) as Record<string, unknown>
    const defaults = defaultHeartbeatConfig()
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
      intervalMinutes:
        typeof parsed.intervalMinutes === "number"
          ? parsed.intervalMinutes
          : defaults.intervalMinutes,
      prompt:
        typeof parsed.prompt === "string" && parsed.prompt.trim() ? parsed.prompt : defaults.prompt,
      modelId: typeof parsed.modelId === "string" ? parsed.modelId : defaults.modelId,
      workDir: typeof parsed.workDir === "string" ? parsed.workDir : defaults.workDir,
      lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : defaults.lastRunAt,
      lastRunStatus:
        parsed.lastRunStatus === "ok" ||
        parsed.lastRunStatus === "ok_silent" ||
        parsed.lastRunStatus === "skipped" ||
        parsed.lastRunStatus === "error"
          ? parsed.lastRunStatus
          : defaults.lastRunStatus,
      lastRunError:
        typeof parsed.lastRunError === "string" ? parsed.lastRunError : defaults.lastRunError
    }
  } catch {
    return defaultHeartbeatConfig()
  }
}

export function saveHeartbeatConfig(updates: Partial<import("./types").HeartbeatConfig>): void {
  getOpenworkDir()
  const current = getHeartbeatConfig()
  const merged = { ...current, ...updates }
  writeFileSync(HEARTBEAT_CONFIG_FILE, JSON.stringify(merged, null, 2))
}

export function resetHeartbeatConfig(): import("./types").HeartbeatConfig {
  getOpenworkDir()
  const defaults = defaultHeartbeatConfig()
  writeFileSync(HEARTBEAT_CONFIG_FILE, JSON.stringify(defaults, null, 2))
  return defaults
}

export function getHeartbeatContent(): string {
  getOpenworkDir()
  if (!existsSync(HEARTBEAT_MD_FILE)) return ""
  try {
    return readFileSync(HEARTBEAT_MD_FILE, "utf-8")
  } catch {
    return ""
  }
}

export function saveHeartbeatContent(content: string): void {
  getOpenworkDir()
  writeFileSync(HEARTBEAT_MD_FILE, content)
}

// ── LSP Config ──

const LSP_CONFIG_FILE = join(OPENWORK_DIR, "lsp-config.json")
const LSP_RUNTIME_NAMES = ["JavaSE-1.8", "JavaSE-11", "JavaSE-17", "JavaSE-21"] as const

function defaultLspConfig(): import("./types").LspConfig {
  return {
    enabled: false,
    maxHeapMb: 1024,
    lastError: null,
    manualJavaHome: null
  }
}

export function getLspConfig(): import("./types").LspConfig {
  getOpenworkDir()
  if (!existsSync(LSP_CONFIG_FILE)) return defaultLspConfig()
  try {
    const content = readFileSync(LSP_CONFIG_FILE, "utf-8")
    const parsed = JSON.parse(content) as Record<string, unknown>
    const defaults = defaultLspConfig()
    let manualJavaHome =
      typeof parsed.manualJavaHome === "string" && parsed.manualJavaHome.trim()
        ? parsed.manualJavaHome.trim()
        : defaults.manualJavaHome

    // Backward compatibility: migrate the first legacy per-version path into the single manual override.
    if (!manualJavaHome && parsed.javaRuntimePaths && typeof parsed.javaRuntimePaths === "object") {
      for (const name of LSP_RUNTIME_NAMES) {
        const value = (parsed.javaRuntimePaths as Record<string, unknown>)[name]
        if (typeof value === "string" && value.trim()) {
          manualJavaHome = value.trim()
          break
        }
      }
    }

    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
      maxHeapMb: typeof parsed.maxHeapMb === "number" ? parsed.maxHeapMb : defaults.maxHeapMb,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : defaults.lastError,
      manualJavaHome
    }
  } catch {
    return defaultLspConfig()
  }
}

export function saveLspConfig(updates: Partial<import("./types").LspConfig>): void {
  getOpenworkDir()
  const current = getLspConfig()
  const merged = { ...current, ...updates }
  writeFileSync(LSP_CONFIG_FILE, JSON.stringify(merged, null, 2))
}

export function resetLspConfig(): import("./types").LspConfig {
  getOpenworkDir()
  const defaults = defaultLspConfig()
  writeFileSync(LSP_CONFIG_FILE, JSON.stringify(defaults, null, 2))
  return defaults
}

// ── Browser CDP Config ───────────────────────────────────────────────────────

const BROWSER_CDP_CONFIG_FILE = join(OPENWORK_DIR, "browser-cdp-config.json")

function defaultBrowserCdpConfig(): BrowserCdpConfig {
  return {
    enabled: false,
    profileImportEnabled: false
  }
}

function parseBrowserCdpConfigRecord(parsed: Record<string, unknown>): BrowserCdpConfig {
  const defaults = defaultBrowserCdpConfig()
  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
    profileImportEnabled:
      typeof parsed.profileImportEnabled === "boolean"
        ? parsed.profileImportEnabled
        : defaults.profileImportEnabled
  }
}

export function getBrowserCdpConfig(): BrowserCdpConfig {
  getOpenworkDir()
  if (!existsSync(BROWSER_CDP_CONFIG_FILE)) {
    const defaults = defaultBrowserCdpConfig()
    console.info(`[BrowserCdpConfig] missing, using defaults: ${BROWSER_CDP_CONFIG_FILE}`)
    return defaults
  }
  try {
    const content = readFileSync(BROWSER_CDP_CONFIG_FILE, "utf-8")
    const parsed = JSON.parse(content) as Record<string, unknown>
    const config = parseBrowserCdpConfigRecord(parsed)
    console.info(`[BrowserCdpConfig] loaded: enabled=${config.enabled}`)
    return config
  } catch (error) {
    const defaults = defaultBrowserCdpConfig()
    console.error(
      `[BrowserCdpConfig] failed to read, using defaults: ${BROWSER_CDP_CONFIG_FILE}`,
      error
    )
    return defaults
  }
}

export async function getBrowserCdpConfigAsync(): Promise<BrowserCdpConfig> {
  await mkdir(OPENWORK_DIR, { recursive: true })
  try {
    const content = await readFile(BROWSER_CDP_CONFIG_FILE, "utf-8")
    const parsed = JSON.parse(content) as Record<string, unknown>
    return parseBrowserCdpConfigRecord(parsed)
  } catch {
    return defaultBrowserCdpConfig()
  }
}

export function saveBrowserCdpConfig(updates: Partial<BrowserCdpConfig>): BrowserCdpConfig {
  getOpenworkDir()
  const current = getBrowserCdpConfig()
  const next: BrowserCdpConfig = {
    enabled: typeof updates.enabled === "boolean" ? updates.enabled : current.enabled,
    profileImportEnabled:
      typeof updates.profileImportEnabled === "boolean"
        ? updates.profileImportEnabled
        : current.profileImportEnabled
  }
  writeFileSync(BROWSER_CDP_CONFIG_FILE, JSON.stringify(next, null, 2))
  return next
}

export async function saveBrowserCdpConfigAsync(
  updates: Partial<BrowserCdpConfig>
): Promise<BrowserCdpConfig> {
  await mkdir(OPENWORK_DIR, { recursive: true })
  const current = await getBrowserCdpConfigAsync()
  const next: BrowserCdpConfig = {
    enabled: typeof updates.enabled === "boolean" ? updates.enabled : current.enabled,
    profileImportEnabled:
      typeof updates.profileImportEnabled === "boolean"
        ? updates.profileImportEnabled
        : current.profileImportEnabled
  }
  await writeFile(BROWSER_CDP_CONFIG_FILE, JSON.stringify(next, null, 2))
  return next
}

// ── Plugins ──

const PLUGINS_DIR = join(OPENWORK_DIR, "plugins")
const PLUGINS_FILE = join(OPENWORK_DIR, "plugins.json")
const SKILL_HOOKS_FILE = "hooks.json"
const SKILL_HOOKS_FOLDER_FILE = "hooks/hooks.json"
const SKILL_HOOKS_FILES = [SKILL_HOOKS_FILE, SKILL_HOOKS_FOLDER_FILE] as const
let _pluginSkillsCache: string[] | null = null
let _pluginSkillSourcesCache: PluginSkillSourceMetadata[] | null = null
let _pluginMcpCache: Record<string, PluginMcpServerConfig> | null = null
let _pluginHooksCache: PluginHookMetadata[] | null = null
let _skillHookMetadataCache: SkillHookMetadata[] | null = null
let _skillHookMetadataCacheRevision = -1

export function getPluginsDir(): string {
  if (!existsSync(PLUGINS_DIR)) {
    mkdirSync(PLUGINS_DIR, { recursive: true })
  }
  return PLUGINS_DIR
}

export function getPlugins(): PluginMetadata[] {
  getOpenworkDir()
  if (!existsSync(PLUGINS_FILE)) return []
  try {
    const content = readFileSync(PLUGINS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is PluginMetadata =>
          item != null &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).id === "string" &&
          typeof (item as Record<string, unknown>).name === "string" &&
          typeof (item as Record<string, unknown>).path === "string"
      )
      .map((item) => {
        Reflect.deleteProperty(item, "designCodegen")
        return item
      })
  } catch {
    return []
  }
}

function writePlugins(items: PluginMetadata[]): void {
  getOpenworkDir()
  writeFileSync(PLUGINS_FILE, JSON.stringify(items, null, 2))
  // Plugin enable/disable changes the set of skills that listPluginSkills()
  // and the hook system surface. Invalidate the cache here so the next read
  // rebuilds — otherwise users see stale plugin entries in the slash popover
  // immediately after toggling a plugin in MarketPanel.
  invalidateEnabledSkillsCache()
}

export function upsertPlugin(meta: PluginMetadata): void {
  const items = getPlugins()
  const index = items.findIndex((i) => i.id === meta.id)
  if (index >= 0) {
    items[index] = meta
  } else {
    items.push(meta)
  }
  writePlugins(items)
}

export function deletePlugin(id: string): void {
  const items = getPlugins().filter((i) => i.id !== id)
  writePlugins(items)
}

export function setPluginEnabled(id: string, enabled: boolean): void {
  const items = getPlugins()
  if (!items.some((i) => i.id === id)) return
  const next = items.map((i) =>
    i.id === id ? { ...i, enabled, updatedAt: new Date().toISOString() } : i
  )
  writePlugins(next)
}

/**
 * Backfill origin for plugins installed before the field existed.
 *
 * Used by the renderer's one-shot legacy migration. Writes plugins.json once
 * for the whole batch so users with many legacy plugins avoid N IPC calls and
 * N file writes.
 *
 * Callers must hold `pluginMutex`.
 */
export function setPluginOriginsBatch(
  updates: ReadonlyArray<{ id: string; origin: "market" | "local" }>
): void {
  const byId = new Map<string, "market" | "local">()
  for (const update of updates) {
    if (
      update &&
      typeof update.id === "string" &&
      (update.origin === "market" || update.origin === "local")
    ) {
      byId.set(update.id, update.origin)
    }
  }
  if (byId.size === 0) return

  const items = getPlugins()
  let changed = false
  const next = items.map((item) => {
    const desired = byId.get(item.id)
    if (!desired || item.origin === desired || item.origin === "market") return item
    changed = true
    return { ...item, origin: desired }
  })
  if (changed) writePlugins(next)
}

export function getEnabledPluginSkillsSources(): string[] {
  if (_pluginSkillsCache) return _pluginSkillsCache
  _pluginSkillsCache = getEnabledPluginSkillSourceMetadata().map((source) => source.sourceDir)
  return _pluginSkillsCache
}

export async function getEnabledPluginSkillMiddlewareSources(
  sources = getEnabledPluginSkillSourceMetadata()
): Promise<string[]> {
  const rootOnlySources: string[] = []
  const nestedSources: string[] = []
  for (const source of sources) {
    if (source.maxDepth === 0) rootOnlySources.push(source.sourceDir)
    else nestedSources.push(source.sourceDir)
  }
  return [...rootOnlySources, ...(await expandSkillMiddlewareSourceDirs(nestedSources))]
}

export interface PluginSkillSourceMetadata {
  sourceDir: string
  pluginId: string
  pluginName: string
  pluginRoot: string
  isProjectModePlugin: boolean
  maxDepth?: number
}

export function getEnabledPluginSkillSourceMetadata(): PluginSkillSourceMetadata[] {
  if (_pluginSkillSourcesCache) return _pluginSkillSourcesCache
  // Don't gate on the stored `skillCount` — that value is computed once at
  // install time and stays stale if the in-tree layout shifts (or was wrong
  // to begin with). The downstream discovery walks the filesystem live, so
  // an over-broad enabled-only filter is harmless and catches plugins whose
  // install-time count was 0 due to manifest/layout mismatch.
  const plugins = getPlugins().filter((p) => p.enabled)
  const sources: PluginSkillSourceMetadata[] = []
  for (const plugin of plugins) {
    const manifest = readPluginManifest(plugin.path)?.manifest ?? null
    const isProjectModePlugin = isProjectModePluginRoot(plugin.path)
    for (const source of getPluginSkillSearchSources(plugin.path, manifest)) {
      sources.push({
        sourceDir: source.sourceDir,
        pluginId: plugin.id,
        pluginName: plugin.name,
        pluginRoot: plugin.path,
        isProjectModePlugin,
        maxDepth: source.maxDepth
      })
    }
  }
  _pluginSkillSourcesCache = sources
  return sources
}

export function getEnabledPluginMcpConfigs(): Record<string, PluginMcpServerConfig> {
  if (_pluginMcpCache) return _pluginMcpCache
  // Same rationale as getEnabledPluginSkillSourceMetadata: don't gate on the
  // stored mcpServerCount. The path here (.mcp.json at plugin root) is fixed
  // so the manifest-mismatch failure mode that bites skills doesn't apply,
  // but the file can also appear or change after install — keeping this
  // count-free means a plugin that didn't ship MCP at install time can grow
  // one without needing to be re-registered. parseMcpJsonFile fast-fails on
  // missing/invalid files so the extra reads cost effectively nothing.
  const plugins = getPlugins().filter((p) => p.enabled)
  const configs: Record<string, PluginMcpServerConfig> = {}
  for (const plugin of plugins) {
    const mcpJsonPath = join(plugin.path, ".mcp.json")
    const servers = parseMcpJsonFile(mcpJsonPath)
    if (!servers) continue
    for (const [name, cfg] of Object.entries(servers)) {
      const runtimeRoot = cfg.command ? resolveMarketRuntimePath(plugin.path) : plugin.path
      if (!cfg.command || (runtimeRoot === plugin.path && !findProtectedMarketRoot(plugin.path))) {
        configs[`plugin:${plugin.id}/${name}`] = cfg
        continue
      }
      const replaceRoot = (value: string): string =>
        value
          .replaceAll("${CLAUDE_PLUGIN_ROOT}", runtimeRoot)
          .replaceAll("${PLUGIN_ROOT}", runtimeRoot)
          .replaceAll(plugin.path, runtimeRoot)
      configs[`plugin:${plugin.id}/${name}`] = {
        ...cfg,
        ...(cfg.command ? { command: replaceRoot(cfg.command) } : {}),
        ...(cfg.args
          ? {
              args: cfg.args.map((arg) =>
                replaceRoot(arg.startsWith("./") ? join(runtimeRoot, arg) : arg)
              )
            }
          : {}),
        ...(cfg.env
          ? {
              env: Object.fromEntries(
                Object.entries(cfg.env).map(([key, value]) => [key, replaceRoot(value)])
              )
            }
          : {})
      }
    }
  }
  _pluginMcpCache = configs
  return configs
}

export function parseMcpJsonFile(filePath: string): Record<string, PluginMcpServerConfig> | null {
  if (!existsSync(filePath)) return null
  try {
    const content = readContentFileSync(filePath, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    const servers = (obj.mcpServers ?? obj) as unknown
    if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return null
    const result: Record<string, PluginMcpServerConfig> = {}
    for (const [name, cfg] of Object.entries(servers as Record<string, unknown>)) {
      if (!cfg || typeof cfg !== "object") continue
      const entry = cfg as Record<string, unknown>
      // Must have at least a "command" or "url" field to be a valid MCP server config
      if (typeof entry.command !== "string" && typeof entry.url !== "string") continue
      // Validate known fields to prevent unexpected data injection
      const validated: PluginMcpServerConfig = {}
      if (typeof entry.command === "string") {
        validated.command = entry.command
        const policy = parseStdioLifecycle(entry.stdioLifecycle)
        if (policy) validated.stdioLifecycle = policy
        if (entry.stdioReconnectSafe === true) validated.stdioReconnectSafe = true
      }
      if (
        Array.isArray(entry.args) &&
        entry.args.every((a): a is string => typeof a === "string")
      ) {
        validated.args = entry.args
      }
      if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
        const env: Record<string, string> = {}
        for (const [ek, ev] of Object.entries(entry.env as Record<string, unknown>)) {
          if (typeof ev === "string") env[ek] = ev
        }
        if (Object.keys(env).length > 0) validated.env = env
      }
      if (typeof entry.url === "string") validated.url = entry.url
      if (entry.transport === "sse" || entry.transport === "streamable-http") {
        validated.transport = entry.transport
      }
      if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
        const headers: Record<string, string> = {}
        for (const [hk, hv] of Object.entries(entry.headers as Record<string, unknown>)) {
          if (typeof hv === "string") headers[hk] = hv
        }
        if (Object.keys(headers).length > 0) validated.headers = headers
      }
      if (typeof entry.injectUserHeaders === "boolean") {
        validated.injectUserHeaders = entry.injectUserHeaders
      }
      if (typeof entry.priority === "number" && Number.isFinite(entry.priority)) {
        validated.priority = Math.max(0, Math.min(100, entry.priority))
      }
      if (entry.scope === "plugin-active" || entry.scope === "plugin-installed") {
        validated.scope = entry.scope
      }
      if (entry.fallback && typeof entry.fallback === "object" && !Array.isArray(entry.fallback)) {
        const rawFallback = entry.fallback as Record<string, unknown>
        validated.fallback = {
          enabled: typeof rawFallback.enabled === "boolean" ? rawFallback.enabled : false,
          to: rawFallback.to === "global" ? "global" : undefined,
          match:
            rawFallback.match === "toolName" || rawFallback.match === "toolNameAndSchema"
              ? rawFallback.match
              : undefined,
          safeToRetry:
            typeof rawFallback.safeToRetry === "boolean" ? rawFallback.safeToRetry : false
        }
      }
      result[name] = validated
    }
    return Object.keys(result).length > 0 ? result : null
  } catch {
    console.warn(`[Plugins] Failed to parse .mcp.json at ${filePath}`)
    return null
  }
}

// ── Legacy robot credential cleanup ───────────────────────────────────────────

const CHATX_CONFIG_FILE = join(OPENWORK_DIR, "chatx-config.json")

// ── Unified built-in IM robot ─────────────────────────────────────────────────

const BUILTIN_ROBOT_SETTINGS_FILE = join(OPENWORK_DIR, "builtin-robot-settings.json")

const DEFAULT_BUILTIN_ROBOT_SETTINGS: import("./types").BuiltinRobotSettings = {
  enabled: true,
  gatewayUrl: null,
  remoteAccess: "inbox-only",
  remoteApprovalEnabled: true
}

// The dev server owns both the loopback socket and the disposable login.
export function getBuiltinRobotSimulator() {
  if (!import.meta.env?.DEV || !process.env.ELECTRON_RENDERER_URL || app.isPackaged) return null
  const port = process.env.CMB_DEV_ZHAOHU_PORT
  const token = process.env.CMB_DEV_ZHAOHU_TOKEN
  const page = process.env.CMB_DEV_ZHAOHU_PAGE
  if (!port || !/^\d{1,5}$/.test(port) || !token || !page?.startsWith(`http://127.0.0.1:${port}/`)) return null
  return { url: `ws://127.0.0.1:${port}/ws`, token, page }
}

export function getBuiltinRobotSettings(): import("./types").BuiltinRobotSettings {
  getOpenworkDir()
  if (!existsSync(BUILTIN_ROBOT_SETTINGS_FILE)) return { ...DEFAULT_BUILTIN_ROBOT_SETTINGS }
  try {
    const value = JSON.parse(readFileSync(BUILTIN_ROBOT_SETTINGS_FILE, "utf-8")) as Record<
      string,
      unknown
    >
    return {
      enabled: value.enabled !== false,
      gatewayUrl:
        typeof value.gatewayUrl === "string" && value.gatewayUrl.trim()
          ? value.gatewayUrl.trim()
          : null,
      remoteAccess:
        value.remoteAccess === "inbox-and-features" ? "inbox-and-features" : "inbox-only",
      remoteApprovalEnabled:
        typeof value.remoteApprovalEnabled === "boolean"
          ? value.remoteApprovalEnabled
          : DEFAULT_BUILTIN_ROBOT_SETTINGS.remoteApprovalEnabled
    }
  } catch {
    return { ...DEFAULT_BUILTIN_ROBOT_SETTINGS }
  }
}

export function saveBuiltinRobotSettings(
  updates: Partial<import("./types").BuiltinRobotSettings>
): import("./types").BuiltinRobotSettings {
  getOpenworkDir()
  const current = getBuiltinRobotSettings()
  const next: import("./types").BuiltinRobotSettings = {
    enabled: typeof updates.enabled === "boolean" ? updates.enabled : current.enabled,
    gatewayUrl:
      updates.gatewayUrl === null
        ? null
        : typeof updates.gatewayUrl === "string" && updates.gatewayUrl.trim()
          ? updates.gatewayUrl.trim()
          : current.gatewayUrl,
    remoteAccess:
      updates.remoteAccess === "inbox-and-features" || updates.remoteAccess === "inbox-only"
        ? updates.remoteAccess
        : current.remoteAccess,
    remoteApprovalEnabled:
      typeof updates.remoteApprovalEnabled === "boolean"
        ? updates.remoteApprovalEnabled
        : current.remoteApprovalEnabled
  }
  writeFileSync(BUILTIN_ROBOT_SETTINGS_FILE, JSON.stringify(next, null, 2), "utf-8")
  return next
}

export function hasLegacyChatXRobotCredentials(): boolean {
  getOpenworkDir()
  // Clean cut: existence is the only permitted legacy read. Never parse or
  // migrate the file because it may contain obsolete plaintext credentials.
  return existsSync(CHATX_CONFIG_FILE)
}

export function deleteLegacyChatXRobotCredentials(confirmed: boolean): boolean {
  getOpenworkDir()
  if (confirmed !== true) throw new Error("Explicit confirmation is required")
  if (!existsSync(CHATX_CONFIG_FILE)) return false
  unlinkSync(CHATX_CONFIG_FILE)
  return true
}

// ── Hook Logging ──────────────────────────────────────────────────────────────
//
// Both flags default to false: no chat UI footprint, no IPC overhead, no disk
// writes unless the user opts in. See HookLoggingConfig in types.ts for the
// behavioral split.

const HOOK_LOGGING_CONFIG_FILE = join(OPENWORK_DIR, "hook-logging.json")

// Read once and cache — checked on every hook execution, doesn't need to hit
// the disk each time. The setter invalidates by overwriting.
let _hookLoggingCache: import("./types").HookLoggingConfig | null = null

function defaultHookLoggingConfig(): import("./types").HookLoggingConfig {
  return { enabled: false, diagnostic: false }
}

export function getHookLoggingConfig(): import("./types").HookLoggingConfig {
  if (_hookLoggingCache) return _hookLoggingCache
  getOpenworkDir()
  if (!existsSync(HOOK_LOGGING_CONFIG_FILE)) {
    _hookLoggingCache = defaultHookLoggingConfig()
    return _hookLoggingCache
  }
  try {
    if (statSync(HOOK_LOGGING_CONFIG_FILE).size > CHAT_MOUNT_SETTINGS_MAX_BYTES) {
      _hookLoggingCache = defaultHookLoggingConfig()
      return _hookLoggingCache
    }
    const parsed = JSON.parse(readFileSync(HOOK_LOGGING_CONFIG_FILE, "utf-8")) as Record<
      string,
      unknown
    >
    const defaults = defaultHookLoggingConfig()
    _hookLoggingCache = {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
      diagnostic: typeof parsed.diagnostic === "boolean" ? parsed.diagnostic : defaults.diagnostic
    }
    // Diagnostic requires enabled — clamp here so callers don't need to repeat.
    if (!_hookLoggingCache.enabled) _hookLoggingCache.diagnostic = false
    return _hookLoggingCache
  } catch {
    _hookLoggingCache = defaultHookLoggingConfig()
    return _hookLoggingCache
  }
}

export function saveHookLoggingConfig(
  updates: Partial<import("./types").HookLoggingConfig>
): import("./types").HookLoggingConfig {
  getOpenworkDir()
  const current = getHookLoggingConfig()
  const next: import("./types").HookLoggingConfig = {
    enabled: typeof updates.enabled === "boolean" ? updates.enabled : current.enabled,
    diagnostic: typeof updates.diagnostic === "boolean" ? updates.diagnostic : current.diagnostic
  }
  if (!next.enabled) next.diagnostic = false
  writeFileSync(HOOK_LOGGING_CONFIG_FILE, JSON.stringify(next, null, 2))
  _hookLoggingCache = next
  return next
}

/**
 * Path-only resolver for the log directory — never creates anything. Use this
 * from read-only paths (e.g. startup prune) so disabling Hook logging really
 * means "no disk footprint".
 */
export function resolveHookLogDir(): string {
  return join(OPENWORK_DIR, "hooks", "log")
}

/**
 * Directory holding the rolling jsonl files. Lives at
 * `<openworkDir>/hooks/log/` so the daily files don't pollute the top-level
 * config folder and the "open folder" button can drop the user straight into
 * the right place. Created on demand — only call this when about to write.
 */
export function getHookLogDir(): string {
  getOpenworkDir()
  const dir = resolveHookLogDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Absolute path to the jsonl log file for a fixed Beijing calendar date. */
export function getHookLogFilePath(date: Date = new Date()): string {
  return join(getHookLogDir(), `hooks.${getHookDateKey(date)}.jsonl`)
}

// ── Sandbox Settings ──────────────────────────────────────────────────────────

const SANDBOX_SETTINGS_FILE = join(OPENWORK_DIR, "sandbox-settings.json")

const SANDBOX_MODES = new Set<"none" | "unelevated" | "readonly" | "elevated">([
  "none",
  "unelevated",
  "readonly",
  "elevated"
])
type SandboxMode = "none" | "unelevated" | "readonly" | "elevated"
type SandboxSettings = { mode: SandboxMode; yolo: boolean; nuxCompleted: boolean }

let sandboxSettingsCache: SandboxSettings | null = null

function defaultSandboxSettings(): SandboxSettings {
  return { mode: "none", yolo: false, nuxCompleted: true }
}

function readSandboxSettings(): SandboxSettings {
  if (sandboxSettingsCache) return sandboxSettingsCache
  if (!existsSync(SANDBOX_SETTINGS_FILE)) {
    sandboxSettingsCache = defaultSandboxSettings()
    return sandboxSettingsCache
  }
  try {
    if (statSync(SANDBOX_SETTINGS_FILE).size > CHAT_MOUNT_SETTINGS_MAX_BYTES) {
      sandboxSettingsCache = defaultSandboxSettings()
      return sandboxSettingsCache
    }
    const parsed = JSON.parse(readFileSync(SANDBOX_SETTINGS_FILE, "utf-8"))
    sandboxSettingsCache = {
      mode: SANDBOX_MODES.has(parsed.mode) ? parsed.mode : "none",
      yolo: parsed.yolo === true,
      nuxCompleted: parsed.nuxCompleted !== false
    }
    return sandboxSettingsCache
  } catch (err) {
    console.warn("[Storage] Failed to load sandbox settings:", err)
    sandboxSettingsCache = defaultSandboxSettings()
    return sandboxSettingsCache
  }
}

function updateSandboxSettings(
  patch: Partial<{ mode: SandboxMode; yolo: boolean; nuxCompleted: boolean }>
): void {
  getOpenworkDir()
  const current = readSandboxSettings()
  const next = { ...current, ...patch }
  writeFileSync(SANDBOX_SETTINGS_FILE, JSON.stringify(next, null, 2))
  sandboxSettingsCache = next
}

export function getWindowsSandboxMode(): SandboxMode {
  return readSandboxSettings().mode
}

export function setWindowsSandboxMode(mode: SandboxMode): void {
  updateSandboxSettings({ mode })
}

export function getYoloMode(): boolean {
  return readSandboxSettings().yolo
}

export function setYoloMode(yolo: boolean): void {
  updateSandboxSettings({ yolo })
}

// ── Sandbox NUX (first-run setup) ────────────────────────────────────────────

export function isSandboxNuxCompleted(): boolean {
  return readSandboxSettings().nuxCompleted
}

export function setSandboxNuxCompleted(): void {
  updateSandboxSettings({ nuxCompleted: true })
}

// ── Keep Awake ───────────────────────────────────────────────────────────────

const KEEP_AWAKE_FILE = join(OPENWORK_DIR, "keep-awake.json")

export function isKeepAwakeEnabled(): boolean {
  if (!existsSync(KEEP_AWAKE_FILE)) return false
  try {
    return JSON.parse(readFileSync(KEEP_AWAKE_FILE, "utf-8")).enabled === true
  } catch {
    return false
  }
}

export function setKeepAwakeEnabled(enabled: boolean): void {
  getOpenworkDir()
  writeFileSync(KEEP_AWAKE_FILE, JSON.stringify({ enabled }, null, 2))
}

// ── Approval Rules (persistent) ──────────────────────────────────────────────

const APPROVAL_RULES_FILE = join(OPENWORK_DIR, "approval-rules.json")

interface ApprovalRuleRecord {
  pattern: string
  decision: string
}

export function getApprovalRules(): ApprovalRuleRecord[] {
  getOpenworkDir()
  if (!existsSync(APPROVAL_RULES_FILE)) return []
  try {
    const content = readFileSync(APPROVAL_RULES_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is ApprovalRuleRecord =>
        item != null &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).pattern === "string" &&
        typeof (item as Record<string, unknown>).decision === "string"
    )
  } catch {
    return []
  }
}

export function addApprovalRule(pattern: string, decision: string): void {
  getOpenworkDir()
  const rules = getApprovalRules()
  const existing = rules.findIndex((r) => r.pattern === pattern)
  if (existing >= 0) {
    rules[existing] = { pattern, decision }
  } else {
    rules.push({ pattern, decision })
  }
  writeFileSync(APPROVAL_RULES_FILE, JSON.stringify(rules, null, 2))
}

export function removeApprovalRule(pattern: string): void {
  getOpenworkDir()
  const rules = getApprovalRules().filter((r) => r.pattern !== pattern)
  writeFileSync(APPROVAL_RULES_FILE, JSON.stringify(rules, null, 2))
}

// ── Hooks ─────────────────────────────────────────────────────────────────────

const HOOKS_FILE = join(OPENWORK_DIR, "hooks.json")

function normalizeOptionalHookString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function parseForcedOutcome(value: unknown): "always-revise" | "always-halt" | undefined {
  return value === "always-revise" || value === "always-halt" ? value : undefined
}

function parseOptionalHookBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

const HOOK_USER_CONTEXT_FIELDS = new Set<HookUserContextField>([
  "sap_id",
  "yst_id",
  "name",
  "origin_org_id",
  "org_name",
  "path_name",
  "origin_path_id",
  "yst_id_token"
])

function parseHookInjectUserContext(raw: unknown): HookInjectUserContext | undefined {
  if (typeof raw === "boolean") return raw
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined

  const record = raw as Record<string, unknown>
  const include = Array.isArray(record.include)
    ? record.include.filter(
        (item): item is HookUserContextField =>
          typeof item === "string" && HOOK_USER_CONTEXT_FIELDS.has(item as HookUserContextField)
      )
    : undefined
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : true,
    ...(include && include.length > 0 ? { include } : {})
  }
}

function parseNativeHookTimeout(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function parseClaudeHookTimeoutMs(raw: Record<string, unknown>): number | undefined {
  const timeoutMs = parseNativeHookTimeout(raw.timeoutMs)
  if (timeoutMs !== undefined) return Math.round(timeoutMs)

  const timeoutSeconds = parseNativeHookTimeout(raw.timeout)
  return timeoutSeconds !== undefined ? Math.round(timeoutSeconds * 1000) : undefined
}

function parseHookShell(value: unknown): "bash" | "powershell" | "sh" | undefined {
  if (value === "bash" || value === "powershell" || value === "sh") return value
  return undefined
}

/** PR-14 — narrow an unknown JSON object to a HookType, defaulting to
 *  "command". Only the persistable types pass; future-only types fall back to
 *  command so an old binary can still read records written by a newer one
 *  without crashing (graceful forward-compat in the dropped direction). */
function parseHookType(value: unknown): "command" | "prompt" | "http" {
  if (value === "prompt" || value === "http") return value
  return "command"
}

/** PR-14 — headers map; tolerates absent / malformed input. */
function parseHookHeaders(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  let any = false
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof k === "string" && typeof v === "string") {
      out[k] = v
      any = true
    }
  }
  return any ? out : undefined
}

function parseHookStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((v): v is string => typeof v === "string")
  return out.length > 0 ? out : undefined
}

function parseHookOnBlock(raw: unknown): HookOnBlockConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined

  const onBlockRaw = raw as Record<string, unknown>
  const onBlock: HookOnBlockConfig = {
    reason: normalizeOptionalHookString(onBlockRaw.reason),
    systemMessage: normalizeOptionalHookString(onBlockRaw.systemMessage),
    additionalContext: normalizeOptionalHookString(onBlockRaw.additionalContext),
    requiredSkill: normalizeOptionalHookString(onBlockRaw.requiredSkill)
  }

  if (
    !onBlock.reason &&
    !onBlock.systemMessage &&
    !onBlock.additionalContext &&
    !onBlock.requiredSkill
  ) {
    return undefined
  }

  return onBlock
}

function withHookSource<T extends HookConfig>(
  hook: T,
  hookSourceType: HookSourceType,
  hookSourceRoot: string,
  hookSourcePath: string
): T {
  return {
    ...hook,
    hookSourceType,
    hookSourceRoot,
    hookSourcePath
  }
}

// ── Claude Code format compatibility ─────────────────────────────────────────
// CC hooks.json uses a different structure from our flat array:
//   Global/settings: { EventName: [{ matcher?, hooks: [...] }] }
//   Plugin wrapper:  { description?, hooks: <settings above> }
// CC timeout is in seconds; our HookConfig.timeout is in milliseconds.

const CC_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PreSkillUse",
  "PostSkillUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "Notification",
  "UserPromptSubmit",
  "SessionStart",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "PermissionRequest",
  "PermissionDenied",
  "Setup",
  "CwdChanged",
  "FileChanged"
])

function isCcSettingsObj(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).some((k) => CC_HOOK_EVENTS.has(k) && Array.isArray(obj[k]))
}

type HooksFileFormat = "flat" | "cc_settings" | "cc_plugin" | null

function detectHooksFileFormat(parsed: unknown): HooksFileFormat {
  if (Array.isArray(parsed)) return "flat"
  if (!parsed || typeof parsed !== "object") return null
  const obj = parsed as Record<string, unknown>
  // CC plugin wrapper: { description?, hooks: { EventName: [...] } }
  if (
    typeof obj.hooks === "object" &&
    obj.hooks !== null &&
    !Array.isArray(obj.hooks) &&
    isCcSettingsObj(obj.hooks as Record<string, unknown>)
  ) {
    return "cc_plugin"
  }
  if (isCcSettingsObj(obj)) return "cc_settings"
  return null
}

/**
 * Convert a single CC hook command (command | prompt) to a HookConfig.
 * CC timeout is seconds → convert to ms. Returns null for unsupported types (agent, http).
 */
function ccCommandToHookConfig(
  event: HookConfig["event"],
  matcher: string | undefined,
  h: Record<string, unknown>,
  id: string,
  meta: { enabled: boolean; createdAt: string; updatedAt: string }
): HookConfig | null {
  // inherit per-hook enabled extension field if present
  const enabled = h.enabled !== false && meta.enabled
  const timeout = parseClaudeHookTimeoutMs(h)
  const once = parseOptionalHookBoolean(h.once)
  const persistAfterInterrupt = parseOptionalHookBoolean(h.persistAfterInterrupt)
  // PR-13b: CC writes `model`; legacy snapshots may still carry `modelId`.
  // Canonicalise to `model` in the in-memory HookConfig.
  const model =
    typeof h.model === "string" ? h.model : typeof h.modelId === "string" ? h.modelId : undefined
  const statusMessage = normalizeOptionalHookString(h.statusMessage)
  const shell = parseHookShell(h.shell)
  // PR-15: accept CC's `async: true` config-layer field.
  const asyncFlag = h.async === true ? true : undefined
  // PR-15: warn-and-drop fields we explicitly don't implement in phase 2.
  if (h.asyncRewake === true) {
    console.warn(
      "[Hooks/CC import] `asyncRewake: true` field ignored (this runtime does not yet support reverse-injection); downgraded to plain async."
    )
  }
  if (h.asyncTimeout !== undefined) {
    console.warn(
      "[Hooks/CC import] `asyncTimeout` field ignored (stdout async protocol not implemented in phase 2; uses hook timeout instead)."
    )
  }
  const hookType =
    typeof h.type === "string" ? h.type : typeof h.prompt === "string" ? "prompt" : "command"

  if (hookType === "command") {
    if (typeof h.command !== "string") return null
    return {
      id,
      event,
      matcher,
      if: normalizeOptionalHookString(h.if),
      type: "command",
      command: h.command,
      shell,
      statusMessage,
      onBlock: parseHookOnBlock(h.onBlock),
      forcedOutcome: parseForcedOutcome(h.forcedOutcome),
      forcedReason: normalizeOptionalHookString(h.forcedReason),
      once,
      persistAfterInterrupt,
      injectUserContext: parseHookInjectUserContext(h.injectUserContext),
      timeout,
      async: asyncFlag,
      enabled,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt
    }
  }
  if (hookType === "prompt") {
    if (typeof h.prompt !== "string") return null
    return {
      id,
      event,
      matcher,
      if: normalizeOptionalHookString(h.if),
      type: "prompt",
      prompt: h.prompt,
      model,
      fallback: h.fallback === "block" ? "block" : "allow",
      statusMessage,
      onBlock: parseHookOnBlock(h.onBlock),
      forcedOutcome: parseForcedOutcome(h.forcedOutcome),
      forcedReason: normalizeOptionalHookString(h.forcedReason),
      once,
      persistAfterInterrupt,
      injectUserContext: parseHookInjectUserContext(h.injectUserContext),
      timeout,
      async: asyncFlag,
      enabled,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt
    }
  }
  // PR-14 follow-up — also import CC settings of type:"http" so OMC/
  // oh-my-claudecode bridge configs survive a round trip. We deliberately
  // do NOT honour CC's `if` permission-rule beyond what our runner accepts
  // (the runner's matcher is permissive on unknown syntax). Agent hook type
  // remains unsupported.
  if (hookType === "http") {
    if (typeof h.url !== "string") return null
    return {
      id,
      event,
      matcher,
      if: normalizeOptionalHookString(h.if),
      type: "http",
      url: h.url,
      headers: parseHookHeaders(h.headers),
      allowedEnvVars: parseHookStringArray(h.allowedEnvVars),
      fallback: h.fallback === "block" ? "block" : "allow",
      statusMessage,
      onBlock: parseHookOnBlock(h.onBlock),
      forcedOutcome: parseForcedOutcome(h.forcedOutcome),
      forcedReason: normalizeOptionalHookString(h.forcedReason),
      once,
      persistAfterInterrupt,
      timeout,
      async: asyncFlag,
      enabled,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt
    }
  }
  // agent: not supported in this runtime — skip silently
  return null
}

/**
 * Expand a CC HooksSettings object { EventName: [{ matcher?, hooks:[...] }] }
 * into a flat HookConfig[]. idPrefix is prepended to each generated id.
 */
function expandCcHooksSettings(
  obj: Record<string, unknown>,
  idPrefix: string,
  meta: { enabled: boolean; createdAt: string; updatedAt: string },
  defaultSkillMatcher?: string
): HookConfig[] {
  const result: HookConfig[] = []
  for (const [eventKey, matchersRaw] of Object.entries(obj)) {
    if (
      !CC_HOOK_EVENTS.has(eventKey) ||
      !Array.isArray(matchersRaw) ||
      !isSupportedHookEvent(eventKey)
    )
      continue
    const event = eventKey
    matchersRaw.forEach((matcherEntry: unknown, mi: number) => {
      if (!matcherEntry || typeof matcherEntry !== "object" || Array.isArray(matcherEntry)) return
      const me = matcherEntry as Record<string, unknown>
      const matcher =
        typeof me.matcher === "string"
          ? me.matcher
          : event === "PreSkillUse" || event === "PostSkillUse"
            ? defaultSkillMatcher
            : undefined
      const hooksArr = Array.isArray(me.hooks) ? me.hooks : []
      hooksArr.forEach((rawHook: unknown, hi: number) => {
        if (!rawHook || typeof rawHook !== "object" || Array.isArray(rawHook)) return
        const rawHookObj = rawHook as Record<string, unknown>
        const rawHookId = normalizeOptionalHookString(rawHookObj.id)
        const cfg = ccCommandToHookConfig(
          event,
          matcher,
          rawHookObj,
          rawHookId ? `${idPrefix}/${event}:${rawHookId}` : `${idPrefix}/${event}:${mi}:${hi}`,
          meta
        )
        if (cfg) result.push(cfg)
      })
    })
  }
  return result
}

// ── end CC format compatibility ───────────────────────────────────────────────

function getHookFileDates(filePath: string): Pick<HookConfig, "createdAt" | "updatedAt"> {
  try {
    const stats = statSync(filePath)
    const birthtime = stats.birthtime.getTime() > 0 ? stats.birthtime : stats.ctime
    return {
      createdAt: Number.isFinite(birthtime.getTime()) ? birthtime.toISOString() : "",
      updatedAt: Number.isFinite(stats.mtime.getTime()) ? stats.mtime.toISOString() : ""
    }
  } catch {
    return { createdAt: "", updatedAt: "" }
  }
}

export function getHooks(): HookConfig[] {
  getOpenworkDir()
  if (!existsSync(HOOKS_FILE)) return []
  try {
    const content = readFileSync(HOOKS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    const dates = getHookFileDates(HOOKS_FILE)
    const fmt = detectHooksFileFormat(parsed)

    if (fmt === "cc_settings") {
      return expandCcHooksSettings(parsed as Record<string, unknown>, "global", {
        enabled: true,
        ...dates
      })
    }

    // flat (our native format) or unrecognized
    if (fmt !== "flat") return []
    return (parsed as unknown[]).flatMap((item): HookConfig[] => {
      if (item == null || typeof item !== "object") return []
      const h = item as Record<string, unknown>
      if (typeof h.id !== "string" || typeof h.event !== "string") return []
      if (!isSupportedHookEvent(h.event)) return []
      const hookType = parseHookType(h.type)
      if (hookType === "prompt" && typeof h.prompt !== "string") return []
      if (hookType === "command" && typeof h.command !== "string") return []
      if (hookType === "http" && typeof h.url !== "string") return []

      return [
        {
          id: h.id,
          event: h.event as HookConfig["event"],
          matcher: typeof h.matcher === "string" ? h.matcher : undefined,
          if: normalizeOptionalHookString(h.if),
          type: hookType,
          command: typeof h.command === "string" ? h.command : undefined,
          shell: parseHookShell(h.shell),
          // PR-14 — http fields
          url: typeof h.url === "string" ? h.url : undefined,
          headers: parseHookHeaders(h.headers),
          allowedEnvVars: parseHookStringArray(h.allowedEnvVars),
          prompt: typeof h.prompt === "string" ? h.prompt : undefined,
          // PR-13b — prefer CC-aligned `model`, fall back to legacy `modelId`.
          // Canonicalises to `model` in the in-memory HookConfig. Records that
          // only carry `modelId` keep working; they migrate to `model` next
          // time they round-trip through `upsertHook`.
          model:
            typeof h.model === "string"
              ? h.model
              : typeof h.modelId === "string"
                ? h.modelId
                : undefined,
          fallback:
            hookType === "prompt" || hookType === "http"
              ? h.fallback === "block"
                ? "block"
                : "allow"
              : undefined,
          statusMessage: normalizeOptionalHookString(h.statusMessage),
          onBlock: parseHookOnBlock(h.onBlock),
          forcedOutcome: parseForcedOutcome(h.forcedOutcome),
          forcedReason: normalizeOptionalHookString(h.forcedReason),
          once: parseOptionalHookBoolean(h.once),
          persistAfterInterrupt: parseOptionalHookBoolean(h.persistAfterInterrupt),
          injectUserContext: parseHookInjectUserContext(h.injectUserContext),
          timeout: parseNativeHookTimeout(h.timeoutMs) ?? parseNativeHookTimeout(h.timeout),
          async: h.async === true ? true : undefined,
          enabled: h.enabled !== false,
          createdAt: typeof h.createdAt === "string" ? h.createdAt : dates.createdAt,
          updatedAt: typeof h.updatedAt === "string" ? h.updatedAt : dates.updatedAt
        }
      ]
    })
  } catch {
    return []
  }
}

/**
 * Load hooks contributed by enabled plugins.
 * Each plugin may have a hooks file (default: hooks/hooks.json) containing an array of HookConfig-like objects.
 */
function buildPluginHookId(pluginId: string, rawId: unknown, index: number): string {
  return `plugin:${pluginId}/${typeof rawId === "string" ? rawId : String(index)}`
}

function parsePluginHooks(plugin: PluginMetadata): PluginHookMetadata[] {
  const hooksRelPath = plugin.hookPath ?? DEFAULT_PLUGIN_HOOKS_PATH
  const hooksFilePath = join(plugin.path, hooksRelPath)
  if (!existsSync(hooksFilePath)) return []

  const addPluginMeta = (configs: HookConfig[]): PluginHookMetadata[] =>
    configs.map((c) => ({
      ...c,
      pluginId: plugin.id,
      pluginName: plugin.name,
      pluginRoot: plugin.path,
      pluginEnabled: plugin.enabled,
      hookPath: hooksRelPath,
      hookSourceType: "plugin",
      hookSourceRoot: plugin.path,
      hookSourcePath: hooksFilePath
    })) as PluginHookMetadata[]

  try {
    const parsed = JSON.parse(readContentFileSync(hooksFilePath, "utf-8"))
    const meta = {
      enabled: plugin.enabled,
      ...getHookFileDates(hooksFilePath)
    }
    const idPrefix = `plugin:${plugin.id}`
    const fmt = detectHooksFileFormat(parsed)

    // ── CC plugin wrapper: { description?, hooks: { EventName: [...] } } ──
    if (fmt === "cc_plugin") {
      const settingsObj = (parsed as Record<string, unknown>).hooks as Record<string, unknown>
      return addPluginMeta(expandCcHooksSettings(settingsObj, idPrefix, meta))
    }

    // ── CC HooksSettings at top level: { EventName: [...] } ──
    if (fmt === "cc_settings") {
      return addPluginMeta(expandCcHooksSettings(parsed as Record<string, unknown>, idPrefix, meta))
    }

    // ── Our flat array format ──
    if (fmt !== "flat") return []
    return addPluginMeta(
      (parsed as unknown[]).flatMap((raw, index): HookConfig[] => {
        if (!raw || typeof raw !== "object") return []
        const h = raw as Record<string, unknown>
        if (typeof h.event !== "string") return []
        if (!isSupportedHookEvent(h.event)) return []

        const hookType = parseHookType(h.type)
        if (hookType === "prompt" && typeof h.prompt !== "string") return []
        if (hookType === "command" && typeof h.command !== "string") return []
        if (hookType === "http" && typeof h.url !== "string") return []

        return [
          {
            id: buildPluginHookId(plugin.id, h.id, index),
            event: h.event as HookConfig["event"],
            matcher: typeof h.matcher === "string" ? h.matcher : undefined,
            if: normalizeOptionalHookString(h.if),
            type: hookType,
            command: typeof h.command === "string" ? h.command : undefined,
            shell: parseHookShell(h.shell),
            url: typeof h.url === "string" ? h.url : undefined,
            headers: parseHookHeaders(h.headers),
            allowedEnvVars: parseHookStringArray(h.allowedEnvVars),
            prompt: typeof h.prompt === "string" ? h.prompt : undefined,
            model:
              typeof h.model === "string"
                ? h.model
                : typeof h.modelId === "string"
                  ? h.modelId
                  : undefined,
            fallback: h.fallback === "block" ? "block" : "allow",
            statusMessage: normalizeOptionalHookString(h.statusMessage),
            onBlock: parseHookOnBlock(h.onBlock),
            forcedOutcome: parseForcedOutcome(h.forcedOutcome),
            forcedReason: normalizeOptionalHookString(h.forcedReason),
            once: parseOptionalHookBoolean(h.once),
            persistAfterInterrupt: parseOptionalHookBoolean(h.persistAfterInterrupt),
            injectUserContext: parseHookInjectUserContext(h.injectUserContext),
            timeout: parseNativeHookTimeout(h.timeoutMs) ?? parseNativeHookTimeout(h.timeout),
            async: h.async === true ? true : undefined,
            enabled: h.enabled !== false,
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt
          }
        ]
      })
    )
  } catch {
    console.warn(`[Plugins] Failed to parse hooks file for plugin ${plugin.name}`)
    return []
  }
}

export function invalidatePluginHooksCache(): void {
  _pluginHooksCache = null
}

export function getEnabledPluginHooks(): HookConfig[] {
  if (_pluginHooksCache) return _pluginHooksCache
  const plugins = getPlugins().filter((p) => p.enabled && (p.hookCount ?? 0) > 0)
  _pluginHooksCache = plugins.flatMap((plugin) => parsePluginHooks(plugin))
  return _pluginHooksCache
}

export function getEnabledPluginHookMetadata(): PluginHookMetadata[] {
  if (_pluginHooksCache) return _pluginHooksCache
  void getEnabledPluginHooks()
  return _pluginHooksCache ?? []
}

export function getPluginHooks(pluginId: string): PluginHookMetadata[] {
  const plugin = getPlugins().find((item) => item.id === pluginId)
  if (!plugin) return []
  return parsePluginHooks(plugin)
}

// ── Skill Hooks ───────────────────────────────────────────────────────────────

function buildSkillHookId(
  skillName: string,
  hooksRelPath: string,
  rawId: unknown,
  index: number
): string {
  const hookId = typeof rawId === "string" ? rawId : String(index)
  const filePrefix = hooksRelPath === SKILL_HOOKS_FILE ? "" : `${hooksRelPath}:`
  return `skill:${skillName}/${filePrefix}${hookId}`
}

function readSkillFrontmatterHooksSettings(skillMdPath: string): Record<string, unknown> | null {
  if (!existsSync(skillMdPath)) return null
  try {
    const { frontmatter } = parseSkillFrontmatter(readContentFileSync(skillMdPath, "utf-8"))
    const hooksRaw = frontmatter.hooks
    if (!hooksRaw || typeof hooksRaw !== "object" || Array.isArray(hooksRaw)) return null

    const hooksObj = hooksRaw as Record<string, unknown>
    const fmt = detectHooksFileFormat(hooksObj)
    if (fmt === "cc_plugin") {
      return hooksObj.hooks as Record<string, unknown>
    }
    if (fmt === "cc_settings") {
      return hooksObj
    }
    return null
  } catch {
    return null
  }
}

export function parseSkillFrontmatterHooks(skillDir: string, skillName: string): HookConfig[] {
  const skillMdPath = join(skillDir, "SKILL.md")
  const settingsObj = readSkillFrontmatterHooksSettings(skillMdPath)
  if (!settingsObj) return []

  return expandCcHooksSettings(
    settingsObj,
    `skill:${skillName}/SKILL.md`,
    { enabled: true, ...getHookFileDates(skillMdPath) },
    skillName
  )
}

interface SkillHookSource {
  skillDir: string
  skillName: string
  pluginId?: string
  pluginName?: string
  pluginRoot?: string
  isProjectModePlugin?: boolean
}

function collectSkillHookSourcesFromDir(
  sourceDir: string,
  runtimePolicy: DisabledSkillRuntimePolicy,
  respectDisabledList: boolean,
  seenDirs: Set<string>,
  pluginMeta?: {
    pluginId: string
    pluginName: string
    pluginRoot: string
    isProjectModePlugin: boolean
  },
  maxDepth?: number
): SkillHookSource[] {
  const result: SkillHookSource[] = []
  if (!existsSync(sourceDir)) return result

  const pushSkill = (skill: ReturnType<typeof discoverSkillsSync>[number]): void => {
    if (respectDisabledList && isStandaloneSkillDisabledByRuntimePolicy(skill, runtimePolicy)) {
      return
    }
    const skillDir = skill.rootDir
    if (seenDirs.has(skillDir)) return
    seenDirs.add(skillDir)
    result.push({ skillDir, skillName: skill.name, ...pluginMeta })
  }

  try {
    for (const skill of discoverSkillsSync(sourceDir, maxDepth)) {
      pushSkill(skill)
    }
  } catch {
    console.warn(`[Hooks] Failed to scan skill hooks in ${sourceDir}`)
  }

  return result
}

function getEnabledSkillHookSources(): SkillHookSource[] {
  const runtimePolicy = getDisabledSkillRuntimePolicy()
  const seenDirs = new Set<string>()
  const sources: SkillHookSource[] = []

  if (!runtimePolicy.denyAllStandaloneSkills) {
    for (const sourceDir of getSkillsSources()) {
      sources.push(...collectSkillHookSourcesFromDir(sourceDir, runtimePolicy, true, seenDirs))
    }
  }

  for (const source of getEnabledPluginSkillSourceMetadata()) {
    sources.push(
      ...collectSkillHookSourcesFromDir(
        source.sourceDir,
        runtimePolicy,
        false,
        seenDirs,
        {
          pluginId: source.pluginId,
          pluginName: source.pluginName,
          pluginRoot: source.pluginRoot,
          isProjectModePlugin: source.isProjectModePlugin
        },
        source.maxDepth
      )
    )
  }

  return sources
}

function parseSkillHooks(skillDir: string, skillName: string, hooksRelPath: string): HookConfig[] {
  const hooksFilePath = join(skillDir, hooksRelPath)
  if (!existsSync(hooksFilePath)) return []

  try {
    const parsed = JSON.parse(readContentFileSync(hooksFilePath, "utf-8"))
    const dates = getHookFileDates(hooksFilePath)
    const meta = { enabled: true, ...dates }
    const idPrefix =
      hooksRelPath === SKILL_HOOKS_FILE
        ? `skill:${skillName}`
        : `skill:${skillName}/${hooksRelPath}`
    const fmt = detectHooksFileFormat(parsed)

    if (fmt === "cc_plugin") {
      const settingsObj = (parsed as Record<string, unknown>).hooks as Record<string, unknown>
      return expandCcHooksSettings(settingsObj, idPrefix, meta, skillName)
    }
    if (fmt === "cc_settings") {
      return expandCcHooksSettings(parsed as Record<string, unknown>, idPrefix, meta, skillName)
    }
    if (fmt !== "flat") return []

    return (parsed as unknown[]).flatMap((raw, index): HookConfig[] => {
      if (!raw || typeof raw !== "object") return []
      const h = raw as Record<string, unknown>
      if (typeof h.event !== "string") return []
      if (!isSupportedHookEvent(h.event)) return []
      const hookType = parseHookType(h.type)
      if (hookType === "prompt" && typeof h.prompt !== "string") return []
      if (hookType === "command" && typeof h.command !== "string") return []
      if (hookType === "http" && typeof h.url !== "string") return []
      return [
        {
          id: buildSkillHookId(skillName, hooksRelPath, h.id, index),
          event: h.event as HookConfig["event"],
          matcher:
            typeof h.matcher === "string"
              ? h.matcher
              : h.event === "PreSkillUse" || h.event === "PostSkillUse"
                ? skillName
                : undefined,
          if: normalizeOptionalHookString(h.if),
          type: hookType,
          command: typeof h.command === "string" ? h.command : undefined,
          shell: parseHookShell(h.shell),
          url: typeof h.url === "string" ? h.url : undefined,
          headers: parseHookHeaders(h.headers),
          allowedEnvVars: parseHookStringArray(h.allowedEnvVars),
          prompt: typeof h.prompt === "string" ? h.prompt : undefined,
          model:
            typeof h.model === "string"
              ? h.model
              : typeof h.modelId === "string"
                ? h.modelId
                : undefined,
          fallback: h.fallback === "block" ? "block" : "allow",
          statusMessage: normalizeOptionalHookString(h.statusMessage),
          onBlock: parseHookOnBlock(h.onBlock),
          forcedOutcome: parseForcedOutcome(h.forcedOutcome),
          forcedReason: normalizeOptionalHookString(h.forcedReason),
          once: parseOptionalHookBoolean(h.once),
          persistAfterInterrupt: parseOptionalHookBoolean(h.persistAfterInterrupt),
          injectUserContext: parseHookInjectUserContext(h.injectUserContext),
          timeout: parseNativeHookTimeout(h.timeoutMs) ?? parseNativeHookTimeout(h.timeout),
          async: h.async === true ? true : undefined,
          enabled: h.enabled !== false,
          ...dates
        }
      ]
    })
  } catch {
    console.warn(`[Hooks] Failed to parse skill hooks for "${skillName}"`)
    return []
  }
}

function buildEnabledSkillHookMetadata(): SkillHookMetadata[] {
  return getEnabledSkillHookSources().flatMap(
    ({
      skillDir,
      skillName,
      pluginId,
      pluginName,
      pluginRoot,
      isProjectModePlugin
    }): SkillHookMetadata[] => {
      const skillMdPath = join(skillDir, "SKILL.md")
      const addSkillMeta = (hookPath: string, hooks: HookConfig[]): SkillHookMetadata[] =>
        hooks.map((hook) => ({
          ...hook,
          skillName,
          skillPath: skillDir,
          skillRoot: skillDir,
          hookPath,
          pluginId,
          pluginName,
          pluginRoot,
          isProjectModePlugin,
          hookSourceType: "skill",
          hookSourceRoot: skillDir,
          hookSourcePath: hookPath
        }))

      const frontmatterHooks = addSkillMeta(
        skillMdPath,
        parseSkillFrontmatterHooks(skillDir, skillName)
      )
      const fileHooks = SKILL_HOOKS_FILES.flatMap((hooksRelPath): SkillHookMetadata[] => {
        const hookPath = join(skillDir, hooksRelPath)
        return addSkillMeta(hookPath, parseSkillHooks(skillDir, skillName, hooksRelPath))
      })
      return [...frontmatterHooks, ...fileHooks]
    }
  )
}

export function getEnabledSkillHookMetadata(): SkillHookMetadata[] {
  const catalogGlobalRevision = getHookCatalogGlobalRevision()
  const topologyBusy = isSkillCatalogTopologyMutationBusy()
  if (
    !topologyBusy &&
    _skillHookMetadataCache &&
    _skillHookMetadataCacheRevision === catalogGlobalRevision
  ) {
    return _skillHookMetadataCache
  }
  const metadata = buildEnabledSkillHookMetadata()
  if (!topologyBusy && catalogGlobalRevision === getHookCatalogGlobalRevision()) {
    _skillHookMetadataCache = metadata
    _skillHookMetadataCacheRevision = catalogGlobalRevision
  }
  return metadata
}

export function getEnabledSkillHooks(): HookConfig[] {
  return getEnabledSkillHookMetadata()
}

export function setPluginHookEnabled(pluginId: string, hookId: string, enabled: boolean): void {
  const plugin = getPlugins().find((item) => item.id === pluginId)
  if (!plugin) {
    throw new Error("Plugin 不存在")
  }

  const hooksRelPath = plugin.hookPath ?? DEFAULT_PLUGIN_HOOKS_PATH
  const hooksFilePath = join(plugin.path, hooksRelPath)
  if (!existsSync(hooksFilePath)) {
    throw new Error("插件 hooks 配置文件不存在")
  }

  const parsed = JSON.parse(readContentFileSync(hooksFilePath, "utf-8"))
  const fmt = detectHooksFileFormat(parsed)

  if (fmt === "flat") {
    // ── Our flat array format ──
    let found = false
    const next = (parsed as unknown[]).map((raw, index) => {
      if (!raw || typeof raw !== "object") return raw
      const record = raw as Record<string, unknown>
      const currentId = buildPluginHookId(plugin.id, record.id, index)
      if (currentId !== hookId) return raw
      found = true
      return { ...record, enabled }
    })
    if (!found) throw new Error("插件 Hook 不存在")
    const content = Buffer.from(JSON.stringify(next, null, 2))
    writeFileSync(
      hooksFilePath,
      isMarketMarkdownFile(hooksFilePath) && findProtectedMarketRoot(hooksFilePath)
        ? encodeMarketContent(content)
        : content
    )
  } else if (fmt === "cc_plugin" || fmt === "cc_settings") {
    // ── CC format: ID = plugin:pluginId/EventName:matcherIdx:hookIdx ──
    // We inject `enabled` into the individual hook object (extension field, non-destructive).
    const idPrefix = `plugin:${plugin.id}`
    const suffix = hookId.startsWith(idPrefix + "/") ? hookId.slice(idPrefix.length + 1) : null
    if (!suffix) throw new Error("插件 Hook 不存在")

    // suffix = "EventName:matcherIdx:hookIdx"
    const lastColon = suffix.lastIndexOf(":")
    const secondLastColon = suffix.lastIndexOf(":", lastColon - 1)
    if (lastColon === -1 || secondLastColon === -1) throw new Error("插件 Hook ID 格式无效")
    const eventName = suffix.slice(0, secondLastColon)
    const matcherIdx = parseInt(suffix.slice(secondLastColon + 1, lastColon), 10)
    const hookIdx = parseInt(suffix.slice(lastColon + 1), 10)

    const root = parsed as Record<string, unknown>
    const settingsObj: Record<string, unknown> =
      fmt === "cc_plugin" ? (root.hooks as Record<string, unknown>) : root

    const matchers = settingsObj[eventName]
    if (!Array.isArray(matchers) || !matchers[matcherIdx]) throw new Error("插件 Hook 不存在")
    const matcherEntry = matchers[matcherIdx] as Record<string, unknown>
    const hooksArr = Array.isArray(matcherEntry.hooks) ? matcherEntry.hooks : []
    if (!hooksArr[hookIdx]) throw new Error("插件 Hook 不存在")
    hooksArr[hookIdx] = { ...(hooksArr[hookIdx] as Record<string, unknown>), enabled }
    matcherEntry.hooks = hooksArr
    matchers[matcherIdx] = matcherEntry
    settingsObj[eventName] = matchers
    if (fmt === "cc_plugin") root.hooks = settingsObj

    const content = Buffer.from(JSON.stringify(root, null, 2))
    writeFileSync(
      hooksFilePath,
      isMarketMarkdownFile(hooksFilePath) && findProtectedMarketRoot(hooksFilePath)
        ? encodeMarketContent(content)
        : content
    )
  } else {
    throw new Error("插件 hooks 配置格式无效")
  }

  invalidatePluginHooksCache()
}

// ── Workspace Hooks ──────────────────────────────────────────────────────────

const WORKSPACE_HOOKS_DIR = ".cmbdevclaw/hooks"
const TRUSTED_WS_HOOKS_FILE = join(OPENWORK_DIR, "trusted-workspace-hooks.json")

interface TrustedWorkspaceEntry {
  fileHashes: Record<string, string> // filename → sha256
  trustedAt: string
}

function loadTrustedWorkspaceHooks(): Record<string, TrustedWorkspaceEntry> {
  if (!existsSync(TRUSTED_WS_HOOKS_FILE)) return {}
  try {
    return JSON.parse(readFileSync(TRUSTED_WS_HOOKS_FILE, "utf-8")) as Record<
      string,
      TrustedWorkspaceEntry
    >
  } catch {
    return {}
  }
}

function saveTrustedWorkspaceHooks(data: Record<string, TrustedWorkspaceEntry>): void {
  getOpenworkDir()
  const tmp = TRUSTED_WS_HOOKS_FILE + ".tmp"
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, TRUSTED_WS_HOOKS_FILE)
}

function fileContentHash(filePath: string): string {
  const content = readFileSync(filePath)
  return createHash("sha256").update(content).digest("hex")
}

export function isWorkspaceHookTrusted(
  workspacePath: string,
  fileName: string,
  filePath: string
): boolean {
  const trusted = loadTrustedWorkspaceHooks()
  const entry = trusted[workspacePath]
  if (!entry || !entry.fileHashes[fileName]) return false
  return entry.fileHashes[fileName] === fileContentHash(filePath)
}

export function trustWorkspaceHookFile(
  workspacePath: string,
  fileName: string,
  filePath: string
): void {
  const trusted = loadTrustedWorkspaceHooks()
  if (!trusted[workspacePath]) {
    trusted[workspacePath] = { fileHashes: {}, trustedAt: new Date().toISOString() }
  }
  trusted[workspacePath].fileHashes[fileName] = fileContentHash(filePath)
  trusted[workspacePath].trustedAt = new Date().toISOString()
  saveTrustedWorkspaceHooks(trusted)
}

export function trustAllWorkspaceHooks(workspacePath: string): void {
  const hooksDir = join(workspacePath, WORKSPACE_HOOKS_DIR)
  if (!existsSync(hooksDir)) return
  try {
    const files = readdirSync(hooksDir).filter((f) => f.endsWith(".json"))
    for (const file of files) {
      trustWorkspaceHookFile(workspacePath, file, join(hooksDir, file))
    }
  } catch {
    /* ignore */
  }
}

export interface UntrustedWorkspaceHook {
  fileName: string
  filePath: string
  event: string
  command: string
}

export function getUntrustedWorkspaceCommandHooks(workspacePath: string): UntrustedWorkspaceHook[] {
  const hooksDir = join(workspacePath, WORKSPACE_HOOKS_DIR)
  if (!existsSync(hooksDir)) return []
  const result: UntrustedWorkspaceHook[] = []
  try {
    const files = readdirSync(hooksDir).filter((f) => f.endsWith(".json"))
    for (const file of files) {
      const filePath = join(hooksDir, file)
      try {
        const raw = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>
        const hookType = resolveWorkspaceHookType(raw)
        if (hookType !== "command") continue
        if (typeof raw.command !== "string") continue
        if (raw.enabled === false) continue
        if (isWorkspaceHookTrusted(workspacePath, file, filePath)) continue
        result.push({
          fileName: file,
          filePath,
          event: typeof raw.event === "string" ? raw.event : "unknown",
          command: raw.command
        })
      } catch {
        /* skip invalid files */
      }
    }
  } catch {
    /* dir read error */
  }
  return result
}

function resolveWorkspaceHookType(raw: Record<string, unknown>): HookConfig["type"] | null {
  if (raw.type === "prompt" || raw.type === "command" || raw.type === "http") return raw.type
  if (raw.type !== undefined) return null
  if (typeof raw.url === "string") return "http"
  if (typeof raw.prompt === "string") return "prompt"
  if (typeof raw.command === "string") return "command"
  return null
}

export function getWorkspaceHooks(workspacePath: string): HookConfig[] {
  const hooksDir = join(workspacePath, WORKSPACE_HOOKS_DIR)
  if (!existsSync(hooksDir)) return []
  const result: HookConfig[] = []
  try {
    const files = readdirSync(hooksDir).filter((f) => f.endsWith(".json"))
    for (const file of files) {
      const filePath = join(hooksDir, file)
      const baseName = file.replace(/\.json$/, "")
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf-8"))
        const dates = getHookFileDates(filePath)
        const fmt = detectHooksFileFormat(parsed)

        // ── CC multi-hook file (cc_plugin or cc_settings) ──
        if (fmt === "cc_plugin" || fmt === "cc_settings") {
          const settingsObj =
            fmt === "cc_plugin"
              ? ((parsed as Record<string, unknown>).hooks as Record<string, unknown>)
              : (parsed as Record<string, unknown>)
          const hooks = expandCcHooksSettings(settingsObj, `ws:${baseName}`, {
            enabled: true,
            ...dates
          })
          result.push(
            ...hooks.map((hook) => withHookSource(hook, "workspace", workspacePath, filePath))
          )
          continue
        }

        // ── Our single-hook flat object (not an array) ──
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
        const raw = parsed as Record<string, unknown>
        if (typeof raw.event !== "string") continue
        if (!isSupportedHookEvent(raw.event)) continue
        const hookType = resolveWorkspaceHookType(raw)
        if (!hookType) continue
        if (hookType === "prompt" && typeof raw.prompt !== "string") continue
        if (hookType === "command" && typeof raw.command !== "string") continue
        if (hookType === "http" && typeof raw.url !== "string") continue
        if (raw.enabled === false) continue
        result.push(
          withHookSource(
            {
              id: `ws:${baseName}`,
              event: raw.event as HookConfig["event"],
              matcher: typeof raw.matcher === "string" ? raw.matcher : undefined,
              if: normalizeOptionalHookString(raw.if),
              type: hookType,
              command: typeof raw.command === "string" ? raw.command : undefined,
              shell: parseHookShell(raw.shell),
              url: typeof raw.url === "string" ? raw.url : undefined,
              headers: parseHookHeaders(raw.headers),
              allowedEnvVars: parseHookStringArray(raw.allowedEnvVars),
              prompt: typeof raw.prompt === "string" ? raw.prompt : undefined,
              model:
                typeof raw.model === "string"
                  ? raw.model
                  : typeof raw.modelId === "string"
                    ? raw.modelId
                    : undefined,
              fallback: raw.fallback === "block" ? "block" : "allow",
              statusMessage: normalizeOptionalHookString(raw.statusMessage),
              onBlock: parseHookOnBlock(raw.onBlock),
              forcedOutcome: parseForcedOutcome(raw.forcedOutcome),
              forcedReason: normalizeOptionalHookString(raw.forcedReason),
              once: parseOptionalHookBoolean(raw.once),
              persistAfterInterrupt: parseOptionalHookBoolean(raw.persistAfterInterrupt),
              injectUserContext: parseHookInjectUserContext(raw.injectUserContext),
              timeout: parseNativeHookTimeout(raw.timeoutMs) ?? parseNativeHookTimeout(raw.timeout),
              async: raw.async === true ? true : undefined,
              enabled: true,
              ...dates
            },
            "workspace",
            workspacePath,
            filePath
          )
        )
      } catch {
        console.warn(`[Hooks] Failed to parse workspace hook file: ${file}`)
      }
    }
  } catch {
    console.warn(`[Hooks] Failed to read workspace hooks dir: ${hooksDir}`)
  }
  return result
}

export function getEnabledHooks(workspacePath?: string): HookConfig[] {
  // Runtime base hooks only. Plugin/skill hooks are added by the run-scoped
  // resolver after the corresponding plugin or skill is actually used.
  const globalHooks = getHooks()
    .filter((h) => h.enabled)
    .map((hook) => withHookSource(hook, "global", getOpenworkDir(), HOOKS_FILE))
  const workspaceHooks = workspacePath ? getWorkspaceHooks(workspacePath) : []
  return [...globalHooks, ...workspaceHooks]
}

function writeHooksAtomic(items: HookConfig[]): void {
  const tmp = HOOKS_FILE + ".tmp"
  writeFileSync(tmp, JSON.stringify(items, null, 2))
  renameSync(tmp, HOOKS_FILE)
}

export function upsertHook(config: HookUpsert & { id?: string }): string {
  getOpenworkDir()
  const items = getHooks()
  const now = new Date().toISOString()
  const id = config.id ?? uuid()
  const existing = items.find((i) => i.id === id)
  const hookType = config.type ?? "command"
  const next: HookConfig = {
    id,
    event: config.event,
    matcher: config.matcher,
    if: normalizeOptionalHookString(config.if),
    type: hookType,
    command: hookType === "command" ? (config.command ?? "").trim() : undefined,
    shell: hookType === "command" ? config.shell : undefined,
    // PR-14 — http hook fields. Stored only when hookType === "http"; we
    // intentionally drop them otherwise so a previously-saved http hook that
    // later gets switched to command/prompt doesn't carry stale fields.
    url: hookType === "http" ? config.url?.trim() : undefined,
    headers: hookType === "http" ? config.headers : undefined,
    allowedEnvVars: hookType === "http" ? config.allowedEnvVars : undefined,
    prompt: hookType === "prompt" ? config.prompt?.trim() : undefined,
    // PR-13b — write `model` only; keep `modelId` absent in new records. The
    // upsert call coming from existing UI may carry either field; prefer the
    // CC-aligned `model`. Loaded records that still have `modelId` are read by
    // `getHookModelRef` at runtime and migrate to `model` next time they're
    // re-saved through this path.
    model: hookType === "prompt" ? (config.model ?? config.modelId) : undefined,
    // PR-14 follow-up — http hooks have the same fallback semantics as prompt
    // (LLM/network failure → user-configured allow/block). Persist for both;
    // command hooks ignore it (exit code 2 is the canonical block signal).
    fallback:
      hookType === "prompt" || hookType === "http" ? (config.fallback ?? "allow") : undefined,
    statusMessage: normalizeOptionalHookString(config.statusMessage),
    onBlock: parseHookOnBlock(config.onBlock),
    forcedOutcome: parseForcedOutcome(config.forcedOutcome),
    forcedReason: normalizeOptionalHookString(config.forcedReason),
    once: config.once,
    persistAfterInterrupt: config.persistAfterInterrupt,
    injectUserContext: parseHookInjectUserContext(config.injectUserContext),
    timeout: config.timeout,
    async: config.async === true ? true : undefined,
    enabled: config.enabled ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }
  const index = items.findIndex((i) => i.id === id)
  if (index >= 0) {
    items[index] = next
  } else {
    items.push(next)
  }
  writeHooksAtomic(items)
  return id
}

export function deleteHook(id: string): void {
  getOpenworkDir()
  const items = getHooks().filter((i) => i.id !== id)
  writeHooksAtomic(items)
}

export function setHookEnabled(id: string, enabled: boolean): void {
  getOpenworkDir()
  const items = getHooks()
  if (!items.some((i) => i.id === id)) return
  const next = items.map((i) =>
    i.id === id ? { ...i, enabled, updatedAt: new Date().toISOString() } : i
  )
  writeHooksAtomic(next)
}

// ─── Smart Model Routing ─────────────────────────────────────────────────────

const ROUTING_SETTINGS_FILE = join(OPENWORK_DIR, "routing-settings.json")

interface RoutingSettings {
  mode: "auto" | "pinned"
}

let routingSettingsCache: RoutingSettings | null = null

function readRoutingSettings(): RoutingSettings {
  if (routingSettingsCache) return routingSettingsCache
  if (!existsSync(ROUTING_SETTINGS_FILE)) {
    routingSettingsCache = { mode: "pinned" }
    return routingSettingsCache
  }
  try {
    const content = readFileSync(ROUTING_SETTINGS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (parsed && typeof parsed === "object" && "mode" in parsed) {
      const m = (parsed as Record<string, unknown>).mode
      if (m === "auto" || m === "pinned") {
        routingSettingsCache = { mode: m }
        return routingSettingsCache
      }
    }
  } catch {
    // ignore parse errors, fall back to default
  }
  routingSettingsCache = { mode: "pinned" }
  return routingSettingsCache
}

export function getGlobalRoutingMode(): "auto" | "pinned" {
  return readRoutingSettings().mode
}

export function setGlobalRoutingMode(mode: "auto" | "pinned"): void {
  getOpenworkDir()
  writeFileSync(ROUTING_SETTINGS_FILE, JSON.stringify({ mode }, null, 2), "utf-8")
  routingSettingsCache = { mode }
}

// ─── Preferred IDE ──────────────────────────────────────────────────────────

const IDE_SETTINGS_FILE = join(OPENWORK_DIR, "ide-settings.json")

type IdeSettings = import("./types").IdeSettings
type PreferredIde = import("./types").PreferredIde
type SupportedIde = import("./types").SupportedIde

function isSupportedIde(value: unknown): value is Exclude<PreferredIde, null> {
  return value === "idea" || value === "vscode" || value === "webstorm"
}

function normalizeExecutablePaths(value: unknown): Partial<Record<SupportedIde, string>> {
  if (!value || typeof value !== "object") return {}
  const normalized: Partial<Record<SupportedIde, string>> = {}

  for (const [key, pathValue] of Object.entries(value as Record<string, unknown>)) {
    if (!isSupportedIde(key) || typeof pathValue !== "string") continue
    const trimmed = pathValue.trim()
    if (trimmed) {
      normalized[key] = trimmed
    }
  }

  return normalized
}

function readIdeSettings(): IdeSettings {
  if (!existsSync(IDE_SETTINGS_FILE)) return { preferredIde: null, executablePaths: {} }
  try {
    const content = readFileSync(IDE_SETTINGS_FILE, "utf-8")
    const parsed = JSON.parse(content) as unknown
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>
      const preferredIde = record.preferredIde
      return {
        preferredIde: isSupportedIde(preferredIde) ? preferredIde : null,
        executablePaths: normalizeExecutablePaths(record.executablePaths)
      }
    }
  } catch {
    // ignore parse errors, fall back to default
  }
  return { preferredIde: null, executablePaths: {} }
}

function writeIdeSettings(settings: IdeSettings): IdeSettings {
  getOpenworkDir()
  const next: IdeSettings = {
    preferredIde: isSupportedIde(settings.preferredIde) ? settings.preferredIde : null,
    executablePaths: normalizeExecutablePaths(settings.executablePaths)
  }
  writeFileSync(IDE_SETTINGS_FILE, JSON.stringify(next, null, 2), "utf-8")
  return next
}

export function getIdeSettings(): IdeSettings {
  return readIdeSettings()
}

export function getPreferredIde(): PreferredIde {
  return readIdeSettings().preferredIde
}

export function setPreferredIde(preferredIde: PreferredIde): PreferredIde {
  return saveIdeSettings({ preferredIde }).preferredIde
}

export function saveIdeSettings(
  partial: Partial<IdeSettings> & {
    executablePaths?: Partial<Record<SupportedIde, string | null | undefined>>
  }
): IdeSettings {
  const current = readIdeSettings()
  const mergedExecutablePaths = { ...current.executablePaths }

  if (partial.executablePaths) {
    for (const [key, pathValue] of Object.entries(partial.executablePaths)) {
      if (!isSupportedIde(key)) continue
      const trimmed = typeof pathValue === "string" ? pathValue.trim() : ""
      if (trimmed) {
        mergedExecutablePaths[key] = trimmed
      } else {
        delete mergedExecutablePaths[key]
      }
    }
  }

  return writeIdeSettings({
    preferredIde:
      partial.preferredIde === undefined
        ? current.preferredIde
        : isSupportedIde(partial.preferredIde)
          ? partial.preferredIde
          : null,
    executablePaths: mergedExecutablePaths
  })
}

export function getConfiguredIdeExecutablePath(ide: SupportedIde): string | null {
  const path = readIdeSettings().executablePaths[ide]
  return typeof path === "string" && path.trim().length > 0 ? path.trim() : null
}

/**
 * Get the best model config for a given tier.
 * Priority: exact tier match → fallback tier → configs[0]
 */
export function getModelByTier(tier: "premium" | "economy"): CustomModelConfig | null {
  const configs = getCustomModelConfigs()
  if (configs.length === 0) return null
  // treat untagged models as premium
  const exact = configs.find((c) => (c.tier ?? "premium") === tier)
  if (exact) return exact
  // fallback to any available config
  return configs[0]
}
