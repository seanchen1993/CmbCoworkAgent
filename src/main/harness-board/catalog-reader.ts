import { getMarketContentStoredLimit, readContentFileSync } from "../services/market-content"
import { existsSync, statSync } from "node:fs"
import { indexBotProjectDirectories } from "./bot-project-directory"
import type { BotProjectChoice } from "../../shared/bots/feature"
import { pageBotProjects, type BotProjectPageQuery } from "../../shared/bots/project-page"
import { join } from "node:path"
import { sidebarFeatureKey } from "../../shared/harness-board-types"
import { parseHookTimestamp } from "../../shared/hook-time"
import { serialize } from "node:v8"
import type { PluginMetadata } from "../types"
import type {
  HarnessAdapterRegistryItem,
  HarnessBoardCatalogPageInput,
  HarnessBoardCatalogPageResult,
  HarnessBoardCompatibility,
  HarnessDeployUnitMapping,
  HarnessProjectCreatorMetadata,
  HarnessProjectListItem,
  HarnessProjectMetadata,
  HarnessProjectOrder
} from "../../shared/harness-board-types"
import {
  HARNESS_CATALOG_DEFAULT_PAGE_SIZE,
  HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES,
  HARNESS_LEAN_TOKEN_MAX_RESPONSE_BYTES,
  HARNESS_CATALOG_MAX_PAGE_SIZE,
  HARNESS_CATALOG_MAX_RESPONSE_BYTES,
  HARNESS_PROJECT_CONTEXT_MAX_PROJECTS,
  type HarnessProjectContextItem,
  type HarnessProjectContextResult,
  type HarnessDialogTipsResult,
  type HarnessLeanTokenResult
} from "./catalog-protocol"
import {
  assertHarnessProjectFieldBudgets,
  HARNESS_CONFIG_V2_STORE_MAX_BYTES,
  HARNESS_FEATURE_BINDING_MAX_ENTRIES,
  HARNESS_PROJECT_DESCRIPTION_MAX_CHARS,
  HARNESS_PROJECT_PATH_MAX_CHARS,
  HARNESS_PROJECT_STORE_MAX_BYTES,
  HARNESS_PROJECT_STORE_MAX_PROJECTS,
  HARNESS_PROJECT_TEXT_MAX_CHARS
} from "./store-limits"
import {
  HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES,
  requireCompleteHarnessDeployUnitContext
} from "./context-integrity"
import { resolveHarnessProjectDirectory } from "./project-workspace"

const BOARD_CONFIG_REL_PATH = join("board_core", "board_config.json")
const APP_BOARD_API_VERSION = 1
const MAX_PROJECT_TEXT = 2_048
const MAX_REGISTRY_TEXT = 4_096
export { HARNESS_PROJECT_STORE_MAX_BYTES, HARNESS_PROJECT_STORE_MAX_PROJECTS }
const MAX_PLUGIN_STORE_BYTES = 32 * 1024 * 1024
const MAX_PLUGIN_ROWS = 4_096
export const HARNESS_BOARD_CONFIG_MAX_BYTES = 1024 * 1024
export const HARNESS_CONFIG_CACHE_MAX_ENTRIES = 128
export const HARNESS_CONFIG_CACHE_MAX_BYTES = 8 * 1024 * 1024
const MAX_LEAN_TOKEN_STORE_BYTES = 64 * 1024
const MAX_LEAN_TOKEN_CHARS = 8 * 1024
const PROJECT_CONTEXT_COMMAND_KEYS = [
  "project_status",
  "feature_status",
  "archive_artifacts",
  "skip_node",
  "session_context_inject",
  "system_prompt_inject",
  "plugin_dir_hook"
] as const

interface FileCache<T> {
  signature: string
  value: T
}

let projectCache: FileCache<unknown[]> | null = null
interface ProjectIndex {
  rows: unknown[]; byId: Map<string, unknown>; position: Map<unknown, number>; active: number; archived: number
}
let projectIndexCache: ProjectIndex | null = null
let pluginCache: FileCache<PluginMetadata[]> | null = null
let pluginIndexCache: {
  rows: PluginMetadata[]
  byId: Map<string, PluginMetadata>
  byName: Map<string, PluginMetadata>
} | null = null
interface ConfigCacheEntry extends FileCache<BoardConfigSnapshot> {
  bytes: number
}

const configCache = new Map<string, ConfigCacheEntry>()
let configCacheBytes = 0
let featureBindingCache: FileCache<unknown[]> | null = null
let leanTokenCache: FileCache<string> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function text(value: unknown, max = MAX_PROJECT_TEXT): string {
  return typeof value === "string" ? value.slice(0, max) : ""
}

function boundedConfigText(value: unknown, max: number, label: string): string {
  if (typeof value !== "string") return ""
  if (value.length > max) throw new Error(`${label} exceeded ${max} characters`)
  return value
}

function boundedStoredText(value: unknown, max: number, label: string): string {
  if (typeof value !== "string") return ""
  if (value.length > max) throw new Error(`${label} exceeded ${max} characters`)
  return value
}

function fileSignature(path: string): string {
  if (!existsSync(path)) return "missing"
  const stats = statSync(path)
  return `${path}:${stats.dev}:${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`
}

function assertFileWithin(path: string, maxBytes: number, label: string): void {
  if (!existsSync(path)) return
  const size = statSync(path).size
  if (
    size > getMarketContentStoredLimit(path, maxBytes) ||
    (size > maxBytes && readContentFileSync(path).byteLength > maxBytes)
  )
    throw new Error(`${label} exceeded ${maxBytes} bytes`)
}

function readJsonArray(path: string, maxBytes: number, label: string): unknown[] {
  if (!existsSync(path)) return []
  assertFileWithin(path, maxBytes, label)
  try {
    const parsed = JSON.parse(readContentFileSync(path, "utf8")) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function readProjects(path: string): unknown[] {
  const signature = fileSignature(path)
  if (projectCache?.signature === signature) return projectCache.value
  assertFileWithin(path, HARNESS_PROJECT_STORE_MAX_BYTES, "Harness project store")
  let rows: unknown[] = []
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readContentFileSync(path, "utf8")) as unknown
      rows = isRecord(parsed) && Array.isArray(parsed.projects) ? parsed.projects : []
    } catch {
      rows = []
    }
  }
  if (rows.length > HARNESS_PROJECT_STORE_MAX_PROJECTS) {
    throw new Error(
      `Harness project store exceeded ${HARNESS_PROJECT_STORE_MAX_PROJECTS} projects`
    )
  }
  projectCache = { signature, value: rows }
  projectIndexCache = null
  return rows
}

function indexProjects(rows: unknown[]): ProjectIndex {
  if (projectIndexCache?.rows === rows) return projectIndexCache
  const byId = new Map<string, unknown>()
  const position = new Map<unknown, number>()
  let active = 0, archived = 0
  for (const row of rows) {
    if (!isRecord(row)) continue
    if (projectLifecycle(row) === "archived") archived++
    else active++
    if (typeof row.projectId !== "string" || byId.has(row.projectId)) continue
    byId.set(row.projectId, row)
    position.set(row, position.size)
  }
  return projectIndexCache = { rows, byId, position, active, archived }
}

function readPlugins(path: string): PluginMetadata[] {
  const signature = fileSignature(path)
  if (pluginCache?.signature === signature) return pluginCache.value
  const rows = readJsonArray(path, MAX_PLUGIN_STORE_BYTES, "Harness plugin store")
  if (rows.length > MAX_PLUGIN_ROWS) {
    throw new Error(`Harness plugin store exceeded ${MAX_PLUGIN_ROWS} plugins`)
  }
  const plugins = rows
    .filter(
      (row): row is PluginMetadata =>
        isRecord(row) &&
        typeof row.id === "string" &&
        typeof row.name === "string" &&
        typeof row.path === "string"
    )
    .map((plugin) => {
      boundedStoredText(plugin.id, 512, "Harness plugin id")
      boundedStoredText(plugin.name, 1_024, "Harness plugin name")
      boundedStoredText(plugin.path, 8_192, "Harness plugin path")
      return plugin
    })
  pluginCache = { signature, value: plugins }
  pluginIndexCache = null
  return plugins
}

function indexPlugins(plugins: PluginMetadata[]): {
  byId: ReadonlyMap<string, PluginMetadata>
  byName: ReadonlyMap<string, PluginMetadata>
} {
  if (pluginIndexCache?.rows === plugins) return pluginIndexCache
  const byId = new Map<string, PluginMetadata>()
  const byName = new Map<string, PluginMetadata>()
  for (const plugin of plugins) {
    if (!byId.has(plugin.id)) byId.set(plugin.id, plugin)
    if (!byName.has(plugin.name)) byName.set(plugin.name, plugin)
  }
  pluginIndexCache = { rows: plugins, byId, byName }
  return pluginIndexCache
}

function projectPluginMetadata(plugin: PluginMetadata): PluginMetadata {
  return {
    id: text(plugin.id, 512),
    name: text(plugin.name, 1_024),
    version: text(plugin.version, 512),
    description: text(plugin.description, MAX_REGISTRY_TEXT),
    ...(text(plugin.useScenario, 1_024) ? { useScenario: text(plugin.useScenario, 1_024) } : {}),
    author: text(plugin.author, 1_024),
    path: text(plugin.path, 8_192),
    enabled: plugin.enabled === true,
    skillCount: Number.isFinite(plugin.skillCount) ? Math.max(0, plugin.skillCount) : 0,
    mcpServerCount: Number.isFinite(plugin.mcpServerCount) ? Math.max(0, plugin.mcpServerCount) : 0,
    ...(Number.isFinite(plugin.hookCount) ? { hookCount: Math.max(0, plugin.hookCount!) } : {}),
    ...(text(plugin.hookPath, 2_048) ? { hookPath: text(plugin.hookPath, 2_048) } : {}),
    ...(plugin.origin === "market" || plugin.origin === "local" ? { origin: plugin.origin } : {}),
    ...(plugin.sourceAccess === "owner" || plugin.sourceAccess === "whitelist"
      ? { sourceAccess: plugin.sourceAccess } : {}),
    ...(isRecord(plugin.marketplace) && text(plugin.marketplace.name, 512)
      ? {
          marketplace: {
            name: text(plugin.marketplace.name, 512),
            ...(text(plugin.marketplace.id, 512) ? { id: text(plugin.marketplace.id, 512) } : {}),
            ...(text(plugin.marketplace.developerName, 256)
              ? { developerName: text(plugin.marketplace.developerName, 256) }
              : {}),
            ...(text(plugin.marketplace.developerSapId, 128)
              ? { developerSapId: text(plugin.marketplace.developerSapId, 128) }
              : {})
          }
        }
      : {}),
    createdAt: text(plugin.createdAt, 128),
    updatedAt: text(plugin.updatedAt, 128)
  }
}

function projectNextAction(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const slashSkill = boundedConfigText(value.slashSkill, 2_048, "Harness slashSkill")
  const userMessage = boundedConfigText(value.userMessage, 4_096, "Harness userMessage")
  const dialogTips = boundedConfigText(value.dialogTips, 4_096, "Harness dialogTips")
  const preferredPlugin = isRecord(value.preferredPlugin)
    ? {
        ...(text(value.preferredPlugin.id, 512) ? { id: text(value.preferredPlugin.id, 512) } : {}),
        ...(text(value.preferredPlugin.name, 1_024)
          ? { name: text(value.preferredPlugin.name, 1_024) }
          : {})
      }
    : null
  const result = {
    ...(slashSkill ? { slashSkill } : {}),
    ...(userMessage ? { userMessage } : {}),
    ...(dialogTips ? { dialogTips } : {}),
    ...(preferredPlugin && Object.keys(preferredPlugin).length > 0 ? { preferredPlugin } : {})
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function projectBoardConfigForDetails(
  config: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!config) return null
  const inspectCommands = isRecord(config.inspectCommands) ? config.inspectCommands : null
  const platform =
    inspectCommands && isRecord(inspectCommands[process.platform])
      ? inspectCommands[process.platform]
      : null
  const projectedPlatform: Record<string, string> = {}
  if (platform) {
    for (const key of PROJECT_CONTEXT_COMMAND_KEYS) {
      const maxChars = key === "system_prompt_inject" ? 60_000 : 8_192
      const command = boundedConfigText(
        platform[key],
        maxChars,
        `Harness board config ${key}`
      ).trim()
      if (command) projectedPlatform[key] = command
    }
  }
  const knowledgeConfig = isRecord(config.knowledge_config) ? config.knowledge_config : null
  const nextAction = projectNextAction(knowledgeConfig?.nextAction)
  const artifactConfig = isRecord(config.artifact_sync) ? config.artifact_sync : null
  const artifactNextAction = projectNextAction(artifactConfig?.nextAction)
  const apiVersion =
    typeof config.apiVersion === "number" || typeof config.apiVersion === "string"
      ? config.apiVersion
      : undefined
  return {
    ...(apiVersion !== undefined ? { apiVersion } : {}),
    inspectCommands: { [process.platform]: projectedPlatform },
    supported_deploy_units: projectSupportedDeployUnits(config.supported_deploy_units),
    ...(knowledgeConfig
      ? {
          knowledge_config: {
            sync_type: text(knowledgeConfig.sync_type, 256),
            ...(nextAction ? { nextAction } : {})
          }
        }
      : {}),
    ...(artifactConfig
      ? {
          artifact_sync: {
            sync_type: text(artifactConfig.sync_type, 256),
            ...(artifactNextAction ? { nextAction: artifactNextAction } : {})
          }
        }
      : {})
  }
}

function projectSupportedDeployUnits(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  if (value.length > HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES) {
    throw new Error(
      `Harness board config supported_deploy_units exceeded ` +
        `${HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES} entries`
    )
  }
  return value.map((item) => text(item, 2_048).trim()).filter(Boolean)
}

interface BoardConfigSnapshot {
  value: Record<string, unknown> | null
  error: string | null
  exists: boolean
}

function setConfigCache(path: string, signature: string, value: BoardConfigSnapshot): void {
  const previous = configCache.get(path)
  if (previous) configCacheBytes -= previous.bytes
  const bytes = Math.max(
    64,
    Buffer.byteLength(path, "utf8") + Buffer.byteLength(JSON.stringify(value), "utf8")
  )
  configCache.delete(path)
  configCache.set(path, { signature, value, bytes })
  configCacheBytes += bytes
  while (
    configCache.size > HARNESS_CONFIG_CACHE_MAX_ENTRIES ||
    configCacheBytes > HARNESS_CONFIG_CACHE_MAX_BYTES
  ) {
    const oldestPath = configCache.keys().next().value as string | undefined
    if (!oldestPath) break
    const oldest = configCache.get(oldestPath)
    configCache.delete(oldestPath)
    configCacheBytes -= oldest?.bytes ?? 0
  }
}

function readBoardConfig(pluginPath: string): BoardConfigSnapshot {
  const path = join(pluginPath, BOARD_CONFIG_REL_PATH)
  const signature = fileSignature(path)
  const cached = configCache.get(path)
  if (cached?.signature === signature) {
    configCache.delete(path)
    configCache.set(path, cached)
    return cached.value
  }
  if (signature === "missing") {
    const snapshot = { value: null, error: null, exists: false }
    setConfigCache(path, signature, snapshot)
    return snapshot
  }
  try {
    assertFileWithin(path, HARNESS_BOARD_CONFIG_MAX_BYTES, "Harness board config")
  } catch (error) {
    const snapshot = {
      value: null,
      error: error instanceof Error ? error.message : String(error),
      exists: true
    }
    setConfigCache(path, signature, snapshot)
    return snapshot
  }
  try {
    const parsed = JSON.parse(readContentFileSync(path, "utf8")) as unknown
    const value = isRecord(parsed) ? parsed : null
    const snapshot = { value, error: null, exists: true }
    setConfigCache(path, signature, snapshot)
    return snapshot
  } catch (error) {
    const snapshot = {
      value: null,
      error: error instanceof Error ? error.message.slice(0, 512) : "invalid json",
      exists: true
    }
    setConfigCache(path, signature, snapshot)
    return snapshot
  }
}

function compatibility(
  plugin: PluginMetadata | null,
  storedName: string
): HarnessBoardCompatibility {
  if (!plugin) {
    return {
      status: "missing-plugin",
      compatible: false,
      appApiVersion: APP_BOARD_API_VERSION,
      label: "插件未安装",
      message: `项目使用的插件未安装：${storedName || "插件"}`
    }
  }
  const config = readBoardConfig(plugin.path)
  if (!config.exists) {
    return {
      status: "missing-board-config",
      compatible: false,
      appApiVersion: APP_BOARD_API_VERSION,
      label: "插件与看板不兼容"
    }
  }
  if (config.error) {
    return {
      status: "invalid-board-config",
      compatible: false,
      appApiVersion: APP_BOARD_API_VERSION,
      label: "配置错误",
      message: config.error
    }
  }
  const apiVersion = Number(config.value?.apiVersion)
  if (!Number.isInteger(apiVersion) || apiVersion <= 0) {
    return {
      status: "invalid-api-version",
      compatible: false,
      appApiVersion: APP_BOARD_API_VERSION,
      label: "插件与客户端版本不兼容"
    }
  }
  if (apiVersion < APP_BOARD_API_VERSION) {
    return {
      status: "plugin-too-old",
      compatible: false,
      appApiVersion: APP_BOARD_API_VERSION,
      pluginApiVersion: apiVersion,
      label: "插件版本过低"
    }
  }
  if (apiVersion > APP_BOARD_API_VERSION) {
    return {
      status: "app-too-old",
      compatible: false,
      appApiVersion: APP_BOARD_API_VERSION,
      pluginApiVersion: apiVersion,
      label: "客户端版本过低"
    }
  }
  return {
    status: "compatible",
    compatible: true,
    appApiVersion: APP_BOARD_API_VERSION,
    pluginApiVersion: apiVersion,
    label: "兼容"
  }
}

function supportsSessionContext(plugin: PluginMetadata | null): boolean {
  if (!plugin) return false
  const config = readBoardConfig(plugin.path)
  if (config.error || !config.value) return false
  const commands = config.value.inspectCommands
  if (!isRecord(commands)) return false
  const platform = commands[process.platform]
  return isRecord(platform) && Boolean(text(platform.session_context_inject).trim())
}

function supportsKnowledgeBaseContext(plugin: PluginMetadata | null): boolean {
  if (!plugin) return false
  const config = readBoardConfig(plugin.path)
  if (config.error || !config.value || !isRecord(config.value.inspectCommands)) return false
  const platform = config.value.inspectCommands[process.platform]
  return isRecord(platform) && text(platform.session_context_inject).includes("${knowledgePath}")
}

function creator(value: unknown): HarnessProjectCreatorMetadata | undefined {
  if (!isRecord(value)) return undefined
  const result: HarnessProjectCreatorMetadata = {
    sapId: boundedStoredText(value.sapId, HARNESS_PROJECT_TEXT_MAX_CHARS, "Harness creator sapId"),
    ystId: boundedStoredText(value.ystId, HARNESS_PROJECT_TEXT_MAX_CHARS, "Harness creator ystId"),
    userName: boundedStoredText(
      value.userName,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness creator userName"
    ),
    orgName: boundedStoredText(
      value.orgName,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness creator orgName"
    ),
    pathName: boundedStoredText(
      value.pathName,
      HARNESS_PROJECT_PATH_MAX_CHARS,
      "Harness creator pathName"
    ),
    upperOrgLv0: boundedStoredText(
      value.upperOrgLv0,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness creator upperOrgLv0"
    ),
    upperOrgLv1: boundedStoredText(
      value.upperOrgLv1,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness creator upperOrgLv1"
    )
  }
  return Object.values(result).some(Boolean) ? result : undefined
}

function toProjectMetadata(value: unknown): HarnessProjectMetadata | null {
  if (!isRecord(value) || typeof value.projectId !== "string" || typeof value.name !== "string") {
    return null
  }
  assertHarnessProjectFieldBudgets(value)
  const stored = isRecord(value["harness-adapter"]) ? value["harness-adapter"] : null
  if (!stored || stored.type !== "plugin") return null
  const adapterId = boundedStoredText(
    stored.id,
    HARNESS_PROJECT_TEXT_MAX_CHARS,
    "Harness project adapter id"
  ).trim()
  const adapterName = boundedStoredText(
    stored.name,
    HARNESS_PROJECT_TEXT_MAX_CHARS,
    "Harness project adapter name"
  ).trim()
  if (!adapterId || !adapterName) return null
  const oldWorkspace = isRecord(value.workspace) ? value.workspace : {}
  const lifecycle = isRecord(value.lifecycle) ? value.lifecycle : {}
  const projectCode = boundedStoredText(
    value.projectCode,
    HARNESS_PROJECT_TEXT_MAX_CHARS,
    "Harness project code"
  )
  const systemConstraintFirstLoadedAt = boundedStoredText(
    value.systemConstraintFirstLoadedAt,
    128,
    "Harness project system constraint timestamp"
  )
  const managedRunFirstStartedAt = boundedStoredText(
    value.managedRunFirstStartedAt,
    128,
    "Harness project managed run timestamp"
  )
  const updatedAt = boundedStoredText(
    lifecycle.updateAt,
    128,
    "Harness project update timestamp"
  )
  const projectCreator = creator(value.creator)
  return {
    projectId: boundedStoredText(
      value.projectId,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness project id"
    ),
    name: boundedStoredText(
      value.name,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness project name"
    ),
    description: boundedStoredText(
      value.description,
      HARNESS_PROJECT_DESCRIPTION_MAX_CHARS,
      "Harness project description"
    ),
    projectCode,
    projectFromLean: value.projectFromLean === true,
    ...(typeof value.isTestProject === "boolean" ? { isTestProject: value.isTestProject } : {}),
    projectDir:
      boundedStoredText(
        value.projectDir,
        HARNESS_PROJECT_TEXT_MAX_CHARS,
        "Harness project directory"
      ) || projectCode,
    systemId: boundedStoredText(
      value.systemId,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness project system id"
    ),
    systemName: boundedStoredText(
      value.systemName,
      HARNESS_PROJECT_TEXT_MAX_CHARS,
      "Harness project system name"
    ),
    workspacePath:
      boundedStoredText(
        value.workspacePath,
        HARNESS_PROJECT_PATH_MAX_CHARS,
        "Harness project workspace path"
      ) ||
      boundedStoredText(
        oldWorkspace.path,
        HARNESS_PROJECT_PATH_MAX_CHARS,
        "Harness legacy project workspace path"
      ),
    knowledgeBaseIds: Array.isArray(value.knowledgeBaseIds)
      ? value.knowledgeBaseIds
          .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
          .map((id) => id.trim())
      : [],
    ...(systemConstraintFirstLoadedAt ? { systemConstraintFirstLoadedAt } : {}),
    ...(managedRunFirstStartedAt ? { managedRunFirstStartedAt } : {}),
    "harness-adapter": {
      id: adapterId,
      name: adapterName,
      version: boundedStoredText(
        stored.version,
        HARNESS_PROJECT_TEXT_MAX_CHARS,
        "Harness project adapter version"
      ),
      type: "plugin"
    },
    ...(projectCreator ? { creator: projectCreator } : {}),
    lifecycle: {
      status: lifecycle.status === "archived" ? "archived" : "active",
      createAt:
        boundedStoredText(lifecycle.createAt, 128, "Harness project create timestamp") ||
        new Date().toISOString(),
      ...(updatedAt ? { updateAt: updatedAt } : {})
    }
  }
}

function projectDirectoryExists(project: HarnessProjectMetadata): boolean {
  try {
    const projectPath = resolveHarnessProjectDirectory(
      project.workspacePath, project.projectDir.trim() || project.projectCode.trim()
    )
    return projectPath !== null && existsSync(projectPath)
  } catch {
    return false
  }
}

function readLeanToken(path: string): string {
  const signature = fileSignature(path)
  if (leanTokenCache?.signature === signature) return leanTokenCache.value
  let leanToken = ""
  if (signature !== "missing") {
    assertFileWithin(path, MAX_LEAN_TOKEN_STORE_BYTES, "Harness Lean token store")
    try {
      const parsed = JSON.parse(readContentFileSync(path, "utf8")) as unknown
      leanToken = isRecord(parsed) ? text(parsed.leanToken, MAX_LEAN_TOKEN_CHARS).trim() : ""
    } catch {
      leanToken = ""
    }
  }
  leanTokenCache = { signature, value: leanToken }
  return leanToken
}

export function readHarnessLeanToken(
  leanTokenStorePath: string,
  maxResponseBytes = HARNESS_LEAN_TOKEN_MAX_RESPONSE_BYTES,
  cancelFlag?: Int32Array
): HarnessLeanTokenResult {
  const startedAt = performance.now()
  const cancelledBeforeRead = isCancelled(cancelFlag)
  const leanToken = cancelledBeforeRead ? "" : readLeanToken(leanTokenStorePath)
  const cancelled = cancelledBeforeRead || isCancelled(cancelFlag)
  const result: HarnessLeanTokenResult = {
    leanToken: cancelled ? "" : leanToken,
    stats: {
      durationMs: Math.max(0, performance.now() - startedAt),
      responseBytes: 0,
      cancelled
    }
  }
  result.stats.responseBytes = serialize(result).byteLength
  const budget = Math.min(maxResponseBytes, HARNESS_LEAN_TOKEN_MAX_RESPONSE_BYTES)
  if (result.stats.responseBytes > budget) {
    throw new Error(`Harness Lean token result exceeded ${budget} bytes`)
  }
  return result
}

function readFeatureBindingRows(path: string): unknown[] {
  const signature = fileSignature(path)
  if (signature === "missing") {
    throw new Error(`项目模式配置缺失，请检查文件并重启：${path}`)
  }
  if (featureBindingCache?.signature === signature) return featureBindingCache.value
  assertFileWithin(path, HARNESS_CONFIG_V2_STORE_MAX_BYTES, "Harness feature binding store")
  const parsed = JSON.parse(readContentFileSync(path, "utf8")) as unknown
  if (!isRecord(parsed) || parsed.version !== 2 || !Array.isArray(parsed.bindings)) {
    throw new Error("Harness feature binding store has an invalid bindings field")
  }
  if (parsed.bindings.length > HARNESS_FEATURE_BINDING_MAX_ENTRIES) {
    throw new Error(
      `Harness feature binding store exceeded ${HARNESS_FEATURE_BINDING_MAX_ENTRIES} bindings`
    )
  }
  const rows = parsed.bindings
  featureBindingCache = { signature, value: rows }
  return rows
}

export function readSidebarFeatureCreationTimes(path: string): Record<string, number> {
  const times: Record<string, number> = {}
  // The normal binding parser fills absent timestamps with the current time.
  for (const row of readFeatureBindingRows(path)) {
    if (!isRecord(row)) continue
    const projectId = text(row.projectId, 512).trim()
    const slug = text(row.featureId, 2_048).trim()
    const createdAt = parseHookTimestamp(text(row.createdAt, 128))
    if (!projectId || !slug || !createdAt) continue
    times[sidebarFeatureKey(projectId, slug)] ??= createdAt.getTime()
  }
  return times
}

function normalizeDeployUnitMapping(value: unknown): HarnessDeployUnitMapping | null {
  if (!isRecord(value)) return null
  const deployUnitIdMapping = text(value.deployUnitIdMapping, 512).trim()
  const deployUnitId = text(value.deployUnitId, 2_048).trim()
  const localRepoPath = text(value.localRepoPath, 8_192).trim()
  const description = text(value.description, 4_096).trim()
  if (!deployUnitIdMapping || !deployUnitId || !localRepoPath) return null
  return {
    deployUnitIdMapping,
    deployUnitId,
    localRepoPath,
    ...(description ? { description } : {})
  }
}

function normalizeDeployUnitMappingRows(
  value: unknown,
  maxMappings = HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES
): HarnessDeployUnitMapping[] {
  if (!Array.isArray(value)) return []
  const seenIds = new Set<string>()
  const seenMappings = new Set<string>()
  const result: HarnessDeployUnitMapping[] = []
  for (const row of value) {
    if (
      result.length >= Math.min(maxMappings, HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES)
    ) {
      break
    }
    const mapping = normalizeDeployUnitMapping(row)
    if (
      !mapping ||
      seenIds.has(mapping.deployUnitId) ||
      seenMappings.has(mapping.deployUnitIdMapping)
    ) {
      continue
    }
    seenIds.add(mapping.deployUnitId)
    seenMappings.add(mapping.deployUnitIdMapping)
    result.push(mapping)
  }
  return result
}

interface FeatureDeployUnitProjection {
  featureSlug: string
  featureBindingStorePath: string
}

function selectedFeatureProjection(
  projectId: string,
  projection: FeatureDeployUnitProjection
): {
  selectedDeployUnits: HarnessDeployUnitMapping[]
  sessionContextInjectionSource: "cmbdevclaw" | "plugin"
} {
  const featureSlug = text(projection.featureSlug, 2_048).trim()
  if (!featureSlug) {
    return { selectedDeployUnits: [], sessionContextInjectionSource: "cmbdevclaw" }
  }
  let snapshots: HarnessDeployUnitMapping[] = []
  let sessionContextInjectionSource: "cmbdevclaw" | "plugin" = "cmbdevclaw"
  for (const row of readFeatureBindingRows(projection.featureBindingStorePath)) {
    if (!isRecord(row)) continue
    if (
      text(row.projectId, 512).trim() !== projectId ||
      text(row.featureId, 2_048).trim() !== featureSlug
    ) {
      continue
    }
    sessionContextInjectionSource =
      row.sessionContextInjectionSource === "plugin" ? "plugin" : "cmbdevclaw"
    const selectedDeployUnitEntries = Array.isArray(row.selectedDeployUnitMappings)
      ? row.selectedDeployUnitMappings.length
      : 0
    requireCompleteHarnessDeployUnitContext(
      selectedDeployUnitEntries,
      sessionContextInjectionSource
    )
    snapshots = normalizeDeployUnitMappingRows(
      row.selectedDeployUnitMappings,
      sessionContextInjectionSource === "plugin"
        ? HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES
        : selectedDeployUnitEntries
    )
    break
  }
  return { selectedDeployUnits: snapshots, sessionContextInjectionSource }
}

export function readHarnessDialogTips(
  projectStorePath: string,
  pluginStorePath: string,
  leanTokenStorePath: string,
  projectId: string,
  slug: string,
  maxResponseBytes = HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES,
  cancelFlag?: Int32Array
): HarnessDialogTipsResult {
  const startedAt = performance.now()
  const normalizedProjectId = text(projectId, 512).trim()
  const feature = text(slug, 2_048).trim()
  if (!normalizedProjectId || !feature) {
    return {
      tips: null,
      stats: { durationMs: 0, responseBytes: 0, cancelled: false }
    }
  }

  const rows = readProjects(projectStorePath)
  if (isCancelled(cancelFlag)) {
    return {
      tips: null,
      stats: {
        durationMs: Math.max(0, performance.now() - startedAt),
        responseBytes: 0,
        cancelled: true
      }
    }
  }
  const project = toProjectMetadata(indexProjects(rows).byId.get(normalizedProjectId))
  if (!project) throw new Error("Project not found")

  const adapter = project["harness-adapter"]
  const { byId: pluginById, byName: pluginByName } = indexPlugins(readPlugins(pluginStorePath))
  const plugin = pluginById.get(adapter.id) ?? pluginByName.get(adapter.name) ?? null
  if (!plugin || isCancelled(cancelFlag)) {
    return {
      tips: null,
      stats: {
        durationMs: Math.max(0, performance.now() - startedAt),
        responseBytes: 0,
        cancelled: isCancelled(cancelFlag)
      }
    }
  }

  const boardConfig = readBoardConfig(plugin.path)
  const inspectCommands = isRecord(boardConfig.value?.inspectCommands)
    ? boardConfig.value.inspectCommands
    : null
  const platformValue = inspectCommands?.[process.platform]
  const platform = isRecord(platformValue) ? platformValue : null
  const template = platform
    ? boundedConfigText(platform.dialog_tips, 4_096, "Harness dialogTips").trim()
    : ""

  let tips: string | null = null
  if (template && !isCancelled(cancelFlag)) {
    const projectDir = project.projectDir.trim() || project.projectCode.trim()
    const replacements: Record<string, string> = {
      pluginWorkspace: project.workspacePath,
      project: projectDir,
      projectDir,
      projectCode: project.projectCode,
      leanToken: readLeanToken(leanTokenStorePath),
      feature,
      selectedDeployUnits: "",
      sessionWorkspacePath: "",
      pluginPath: plugin.path,
      mode: "run",
      workflowTemplate: "",
      workflowNodes: "",
      nodeId: ""
    }
    tips =
      template
        .replace(
          /\$\{(pluginWorkspace|project|projectDir|projectCode|leanToken|feature|selectedDeployUnits|sessionWorkspacePath|pluginPath|mode|workflowTemplate|workflowNodes|nodeId)\}/g,
          (_placeholder, key: string) => replacements[key] ?? ""
        )
        .trim() || null
  }

  const cancelled = isCancelled(cancelFlag)
  const result: HarnessDialogTipsResult = {
    tips: cancelled ? null : tips,
    stats: {
      durationMs: Math.max(0, performance.now() - startedAt),
      responseBytes: 0,
      cancelled
    }
  }
  result.stats.responseBytes = serialize(result).byteLength
  const budget = Math.min(maxResponseBytes, HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES)
  if (result.stats.responseBytes > budget) {
    throw new Error(`Harness dialog tips result exceeded ${budget} bytes`)
  }
  return result
}

export function readHarnessProjectContexts(
  projectStorePath: string,
  pluginStorePath: string,
  projectIds: string[],
  maxResponseBytes = HARNESS_CATALOG_MAX_RESPONSE_BYTES,
  cancelFlag?: Int32Array,
  featureProjection?: FeatureDeployUnitProjection,
  leanTokenStorePath = ""
): HarnessProjectContextResult {
  const startedAt = performance.now()
  const ids = [...new Set(projectIds.map((id) => text(id, 512).trim()).filter(Boolean))]
  if (ids.length > HARNESS_PROJECT_CONTEXT_MAX_PROJECTS) {
    throw new Error(
      `Harness project context request exceeds ${HARNESS_PROJECT_CONTEXT_MAX_PROJECTS} projects`
    )
  }
  if (featureProjection && ids.length !== 1) {
    throw new Error("Harness feature deploy-unit projection requires exactly one project")
  }

  const rows = readProjects(projectStorePath)
  const { byId } = indexProjects(rows)
  const { byId: pluginById, byName: pluginByName } = indexPlugins(readPlugins(pluginStorePath))
  const projects: Record<string, HarnessProjectContextItem | null> = {}
  const leanToken = readLeanToken(leanTokenStorePath)

  for (const id of ids) {
    if (isCancelled(cancelFlag)) break
    const project = toProjectMetadata(byId.get(id))
    if (!project) {
      projects[id] = null
      continue
    }
    const adapter = project["harness-adapter"]
    const rawPlugin = pluginById.get(adapter.id) ?? pluginByName.get(adapter.name) ?? null
    const boardConfig = rawPlugin ? readBoardConfig(rawPlugin.path) : null
    const plugin = rawPlugin && boardConfig?.exists ? projectPluginMetadata(rawPlugin) : null
    const feature = featureProjection
      ? selectedFeatureProjection(project.projectId, featureProjection)
      : null
    projects[id] = {
      project,
      plugin,
      configSnapshot:
        plugin && boardConfig
          ? {
              value: projectBoardConfigForDetails(boardConfig.value),
              error: boardConfig.error
            }
          : null,
      projectDirectoryExists:
        project.lifecycle.status === "archived" || projectDirectoryExists(project),
      leanToken,
      ...(feature
        ? {
            selectedDeployUnits: feature.selectedDeployUnits,
            sessionContextInjectionSource: feature.sessionContextInjectionSource
          }
        : {})
    }
  }

  const cancelled = isCancelled(cancelFlag)
  const result: HarnessProjectContextResult = {
    projects,
    stats: {
      durationMs: Math.max(0, performance.now() - startedAt),
      responseBytes: 0,
      projectRows: Object.values(projects).filter(Boolean).length,
      cancelled
    }
  }
  result.stats.responseBytes = serialize(result).byteLength
  if (result.stats.responseBytes > Math.min(maxResponseBytes, HARNESS_CATALOG_MAX_RESPONSE_BYTES)) {
    throw new Error(`Harness project context result exceeded ${maxResponseBytes} bytes`)
  }
  return result
}

function projectLifecycle(row: Record<string, unknown>): "active" | "archived" {
  return isRecord(row.lifecycle) && row.lifecycle.status === "archived" ? "archived" : "active"
}

function projectMatches(
  row: unknown,
  query: string,
  projectId: string,
  projectIds: ReadonlySet<string>
): boolean {
  if (!isRecord(row) || typeof row.projectId !== "string" || typeof row.name !== "string") {
    return false
  }
  if (projectId && row.projectId !== projectId) return false
  if (projectIds.size > 0 && !projectIds.has(row.projectId)) return false
  if (!query) return true
  const adapter = isRecord(row["harness-adapter"]) ? row["harness-adapter"] : {}
  const fields = [
    row.name,
    row.description,
    row.projectCode,
    row.projectDir,
    row.systemId,
    row.systemName,
    adapter.id,
    adapter.name
  ]
  return fields.some((value) => text(value).toLocaleLowerCase().includes(query))
}

function toProjectListItem(
  value: unknown,
  pluginById: ReadonlyMap<string, PluginMetadata>,
  pluginByName: ReadonlyMap<string, PluginMetadata>
): HarnessProjectListItem | null {
  const project = toProjectMetadata(value)
  if (!project) return null
  const stored = project["harness-adapter"]
  const adapterId = stored.id.trim()
  const adapterName = stored.name.trim()
  const plugin = pluginById.get(adapterId) ?? pluginByName.get(adapterName) ?? null
  const boardCompatibility = compatibility(plugin, adapterName)
  return {
    projectId: project.projectId,
    name: project.name,
    description: project.description,
    projectCode: project.projectCode,
    projectFromLean: project.projectFromLean,
    ...(typeof project.isTestProject === "boolean" ? { isTestProject: project.isTestProject } : {}),
    projectDir: project.projectDir,
    systemId: project.systemId,
    systemName: project.systemName,
    workspacePath: project.workspacePath,
    knowledgeBaseIds: project.knowledgeBaseIds ?? [],
    ...(project.systemConstraintFirstLoadedAt
      ? { systemConstraintFirstLoadedAt: project.systemConstraintFirstLoadedAt }
      : {}),
    ...(project.managedRunFirstStartedAt
      ? { managedRunFirstStartedAt: project.managedRunFirstStartedAt }
      : {}),
    harnessAdapter: {
      id: plugin?.id ?? adapterId,
      name: plugin?.name ?? adapterName,
      type: "plugin"
    },
    ...(project.creator ? { creator: project.creator } : {}),
    boardCompatibility,
    supportsDeployUnits: boardCompatibility.compatible,
    supportsSessionContextInjection:
      boardCompatibility.compatible && supportsSessionContext(plugin),
    supportsKnowledgeBaseContext:
      boardCompatibility.compatible && supportsKnowledgeBaseContext(plugin),
    lifecycle: project.lifecycle
  }
}

function toRegistryItem(plugin: PluginMetadata): HarnessAdapterRegistryItem {
  const boardCompatibility = compatibility(plugin, plugin.name)
  const config = readBoardConfig(plugin.path)
  const commands = isRecord(config.value?.inspectCommands)
    ? config.value?.inspectCommands[process.platform]
    : null
  return {
    id: text(plugin.id, 512),
    name: text(plugin.name, 1_024),
    version: text(plugin.version, 256),
    type: "plugin",
    description: text(plugin.description, MAX_REGISTRY_TEXT),
    ...(text(plugin.useScenario, 512) ? { useScenario: text(plugin.useScenario, 512) } : {}),
    supportsKnowledgeBaseContext:
      isRecord(commands) && text(commands.session_context_inject).includes("${knowledgePath}"),
    boardCompatibility
  }
}

function boundedLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) return HARNESS_CATALOG_DEFAULT_PAGE_SIZE
  return Math.min(HARNESS_CATALOG_MAX_PAGE_SIZE, Math.max(1, Math.trunc(value!)))
}

function isCancelled(cancelFlag?: Int32Array): boolean {
  return Boolean(cancelFlag && Atomics.load(cancelFlag, 0) !== 0)
}

// Registration data is cached by store revision. Recheck plugin availability and
// board compatibility on each request, even when the project file is unchanged.
interface BotProjectIndex {
  source: unknown[]
  ids: ReadonlyMap<string, unknown>
  get(id: string): HarnessProjectMetadata | null
  directory?: ReturnType<typeof indexBotProjectDirectories>
}
let botIndex: BotProjectIndex | undefined
function botProjectIndex(path: string): BotProjectIndex {
  const source = readProjects(path)
  if (botIndex?.source === source) return botIndex
  const { byId: ids } = indexProjects(source)
  const normalized = new Map<string, HarnessProjectMetadata | null>()
  botIndex = { source, ids, get(id) {
    if (!ids.has(id)) return null
    if (!normalized.has(id)) normalized.set(id, toProjectMetadata(ids.get(id)))
    return normalized.get(id) ?? null
  } }
  return botIndex
}

/** The task board also displays archived projects and projects with an unavailable adapter. */
export function readBotBoardProjects(path: string, ids?: readonly string[]) {
  const index = botProjectIndex(path)
  const projects: import("../../shared/bots/work").BotBoardProject[] = []
  for (const id of ids ? new Set(ids) : index.ids.keys()) {
    const project = index.get(id)
    if (project) projects.push({ projectId: id, name: project.name, projectCode: project.projectCode,
      archived: project.lifecycle.status === "archived" })
  }
  return projects
}

export async function findBotProjectDirectory(path: string, directory: string) {
  const index = botProjectIndex(path)
  index.directory ??= indexBotProjectDirectories([...index.ids.keys()].map(id => index.get(id)).filter(p => p !== null))
  const resolved = await index.directory(directory)
  if (readProjects(path) !== index.source)
    throw Object.assign(new Error("项目目录已变更，请重试。"), { code: "CONFLICT" })
  return resolved
}

// Match the catalog's last installed adapter by id, then by name. Index metadata
// once; exact-id lookups must not probe every installed plugin on disk.
let botPlugins: { source: PluginMetadata[]; ids: Map<string, PluginMetadata[]>; names: Map<string, PluginMetadata[]> } | undefined
function botAdapterIndex(path: string) {
  const source = readPlugins(path)
  if (botPlugins?.source === source) return botPlugins
  const ids = new Map<string, PluginMetadata[]>(), names = new Map<string, PluginMetadata[]>()
  for (let i = source.length - 1; i >= 0; i--) {
    const plugin = source[i]
    for (const [groups, value] of [[ids, plugin.id], [names, plugin.name]] as const) {
      const entries = groups.get(value)
      if (entries) entries.push(plugin)
      else groups.set(value, [plugin])
    }
  }
  return botPlugins = { source, ids, names }
}

export function readBotProjectPage(projectPath: string, pluginPath: string, input: BotProjectPageQuery) {
  const projects = botProjectIndex(projectPath)
  const plugins = botAdapterIndex(pluginPath)
  const eligible = new Map<string, boolean>(), installed = new Map<string, boolean>()
  const hasBoard = (plugin: PluginMetadata) => {
    if (!installed.has(plugin.path)) installed.set(plugin.path, existsSync(join(plugin.path, BOARD_CONFIG_REL_PATH)))
    return installed.get(plugin.path)
  }
  const rows: BotProjectChoice[] = []
  const candidates = input.ids && !input.initialIds ? new Set(input.ids) : projects.ids.keys()
  for (const id of candidates) {
    const project = projects.get(id)
    if (!project || project.lifecycle.status !== "active") continue
    const adapter = project["harness-adapter"]
    const plugin = plugins.ids.get(adapter.id)?.find(hasBoard) ?? plugins.names.get(adapter.name)?.find(hasBoard)
    if (!plugin) continue
    if (!eligible.has(plugin.path)) eligible.set(plugin.path, compatibility(plugin, adapter.name).compatible)
    if (eligible.get(plugin.path)) rows.push({ id, name: project.name.trim() || id, projectCode: project.projectCode })
  }
  const needle = input.query?.trim().toLocaleLowerCase()
  const page = pageBotProjects(rows, input, needle && !input.initialIds ? id => {
    const project = projects.get(id)!
    return [project.projectDir, project.description, project.systemId, project.systemName]
      .some(field => field?.toLocaleLowerCase().includes(needle))
  } : undefined)
  if (serialize(page).byteLength > HARNESS_CATALOG_MAX_RESPONSE_BYTES)
    throw new Error("项目列表超过单页大小限制")
  return page
}

// Order lightweight rows before paging. Only the requested page needs plugin and workspace checks.
function orderBoardRows(rows: Record<string, unknown>[], order: HarnessProjectOrder) {
  const activity = new Map(order.mode === "created" ? [] : order.activity)
  const positions = new Map(order.mode === "manual" ? order.ids.map((id, i) => [id, i]) : [])
  const archived: Record<string, unknown>[] = []
  const active: {
    row: Record<string, unknown>
    id: string
    system: string
    created: number
    time: number
    position: number
  }[] = []
  for (const row of rows) {
    if (projectLifecycle(row) === "archived") {
      archived.push(row)
      continue
    }
    const id = text(row.projectId)
    const created = isRecord(row.lifecycle)
      ? (parseHookTimestamp(text(row.lifecycle.createAt))?.getTime() ?? 0)
      : 0
    active.push({
      row,
      id,
      system: text(row.systemId),
      created,
      time: activity.get(id) || created,
      position: positions.get(id) ?? -1
    })
  }

  // The first occurrence of each system determines its rank, even in manual mode.
  active.sort((a, b) => b.time - a.time)
  const systems = new Map<string, typeof active>()
  for (const item of active) {
    const group = systems.get(item.system)
    if (group) group.push(item)
    else systems.set(item.system, [item])
  }
  if (order.mode === "manual") {
    for (const group of systems.values()) {
      group.sort((a, b) => a.position - b.position || b.created - a.created)
    }
  }
  const sorted = Array.from(systems.values()).flat()
  return {
    rows: [...sorted.map((item) => item.row), ...archived],
    ids: sorted.map((item) => item.id)
  }
}

export function readHarnessCatalogPage(
  projectStorePath: string,
  pluginStorePath: string,
  input: HarnessBoardCatalogPageInput,
  maxResponseBytes = HARNESS_CATALOG_MAX_RESPONSE_BYTES,
  cancelFlag?: Int32Array
): HarnessBoardCatalogPageResult {
  const startedAt = performance.now()
  const rawProjects = readProjects(projectStorePath)
  const plugins = readPlugins(pluginStorePath).filter((plugin) =>
    existsSync(join(plugin.path, BOARD_CONFIG_REL_PATH))
  )
  const pluginById = new Map(plugins.map((plugin) => [plugin.id, plugin]))
  const pluginByName = new Map(plugins.map((plugin) => [plugin.name, plugin]))
  const query = text(input.query).trim().toLocaleLowerCase()
  const projectId = text(input.projectId, 512).trim()
  const projectIds = new Set(
    (input.projectIds ?? [])
      .slice(0, 64)
      .map((value) => text(value, 512).trim())
      .filter(Boolean)
  )
  const projectLimit = boundedLimit(input.projectLimit)
  const registryLimit = boundedLimit(input.registryLimit)
  const projectOffset = Math.max(0, Math.trunc(input.projectCursor ?? 0))
  const registryOffset = Math.max(0, Math.trunc(input.registryCursor ?? 0))
  const index = indexProjects(rawProjects)
  const exact = projectId ? [projectId] : [...projectIds]
  const candidates = exact.length ? exact.map(id => index.byId.get(id)).filter(row => row !== undefined)
    .sort((a, b) => index.position.get(a)! - index.position.get(b)!) : rawProjects
  const activeProjects = index.active, archivedProjects = index.archived
  let matchedProjects = 0
  let matchedArchivedProjects = 0
  const matches: Record<string, unknown>[] = []

  for (let index = 0; index < candidates.length; index += 1) {
    if ((index & 127) === 0 && isCancelled(cancelFlag)) break
    const row = candidates[index]
    if (!isRecord(row)) continue
    const archived = projectLifecycle(row) === "archived"
    if (projectMatches(row, query, projectId, projectIds)) {
      matchedProjects += 1
      if (archived) matchedArchivedProjects += 1
      if (input.projectOrder) matches.push(row)
    }
  }

  const projects: HarnessProjectListItem[] = []
  const ordered = input.projectOrder ? orderBoardRows(matches, input.projectOrder) : null
  const pageRows = ordered?.rows ?? candidates
  const nextIds = !query && !projectId && projectIds.size === 0 ? ordered?.ids : undefined
  const idBytes = nextIds ? Buffer.byteLength(JSON.stringify(nextIds), "utf8") : 0
  const orderedActiveIds = idBytes <= maxResponseBytes / 3 ? nextIds : undefined
  const pageBudget = maxResponseBytes - (orderedActiveIds ? idBytes + 128 : 0)
  let nextProjectOffset = projectOffset
  if (input.includeProjects !== false && !isCancelled(cancelFlag)) {
    let seen = 0
    for (let index = 0; index < pageRows.length && projects.length < projectLimit; index += 1) {
      if ((index & 31) === 0 && isCancelled(cancelFlag)) break
      const row = pageRows[index]
      if (!ordered && !projectMatches(row, query, projectId, projectIds)) continue
      if (seen < projectOffset) {
        seen += 1
        continue
      }
      const projected = toProjectListItem(row, pluginById, pluginByName)
      if (!projected) {
        seen += 1
        nextProjectOffset = seen
        continue
      }
      const candidate = { projects: [...projects, projected], registry: [] }
      if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > pageBudget / 2) break
      projects.push(projected)
      seen += 1
      nextProjectOffset = seen
    }
  }

  const boardPlugins = plugins.filter((plugin) => {
    if (!query || input.includeProjects !== false) return true
    return [plugin.id, plugin.name, plugin.description, plugin.useScenario].some((value) =>
      text(value).toLocaleLowerCase().includes(query)
    )
  })
  const registry: HarnessAdapterRegistryItem[] = []
  if (input.includeRegistry !== false && !isCancelled(cancelFlag)) {
    for (
      let index = registryOffset;
      index < boardPlugins.length && registry.length < registryLimit;
      index += 1
    ) {
      if ((index & 15) === 0 && isCancelled(cancelFlag)) break
      const projected = toRegistryItem(boardPlugins[index])
      const candidate = { projects, registry: [...registry, projected] }
      if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > pageBudget) break
      registry.push(projected)
    }
  }

  const cancelled = isCancelled(cancelFlag)
  const result: HarnessBoardCatalogPageResult = {
    ...(orderedActiveIds ? { orderedActiveIds } : {}),
    projects,
    registry,
    projectNextCursor:
      input.includeProjects !== false && !cancelled && nextProjectOffset < matchedProjects
        ? nextProjectOffset
        : null,
    registryNextCursor:
      input.includeRegistry !== false &&
      !cancelled &&
      registryOffset + registry.length < boardPlugins.length
        ? registryOffset + registry.length
        : null,
    summary: {
      totalProjects: activeProjects + archivedProjects,
      matchedProjects,
      matchedArchivedProjects,
      activeProjects,
      archivedProjects,
      totalRegistry: boardPlugins.length
    },
    stats: {
      durationMs: Math.max(0, performance.now() - startedAt),
      responseBytes: 0,
      projectRows: projects.length,
      registryRows: registry.length,
      cancelled
    }
  }
  result.stats.responseBytes = Buffer.byteLength(JSON.stringify(result), "utf8")
  return result
}

export function resetHarnessCatalogReaderCacheForTests(): void {
  projectCache = null
  botIndex = undefined
  botPlugins = undefined
  projectIndexCache = null
  pluginCache = null
  pluginIndexCache = null
  configCache.clear()
  configCacheBytes = 0
  featureBindingCache = null
  leanTokenCache = null
}

export function getHarnessCatalogReaderCacheDiagnosticsForTests(): {
  configEntries: number
  configBytes: number
} {
  return { configEntries: configCache.size, configBytes: configCacheBytes }
}
