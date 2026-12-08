import { canReadPluginSource } from "../../shared/market-source-access"
import { resolveMarketSourceAccess } from "../services/market-source-access"
import {
  readContentFile,
  assertOriginalContent,
  assertOriginalUpload,
  assertOriginalDirectory,
  protectMarketDirectory,
  upgradeMarkedMarketDirectories,
  MARKET_CONTENT_DENIED
} from "../services/market-content"
import { createHash } from "node:crypto"
import type { PluginRequirement } from "../bots/template-package"
import AdmZip from "adm-zip"
import { IpcMain, dialog } from "electron"
import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"
import { existsSync, mkdirSync, rmSync } from "fs"
import { v4 as uuid } from "uuid"
import {
  getPluginsDir,
  getPlugins,
  getPluginHooks,
  getEnabledPluginHookMetadata,
  upsertPlugin,
  deletePlugin as deletePluginStorage,
  setPluginEnabled,
  setPluginOriginsBatch,
  setPluginHookEnabled,
  invalidateEnabledSkillsCache,
  parseMcpJsonFile
} from "../storage"
import { copyDirRecursive, createAsyncMutex } from "../utils/fs"
import type {
  PluginHookMetadata,
  PluginDetail,
  PluginManifest,
  PluginMetadata,
  PluginMcpServerDetail,
  PluginMcpServerConfig
} from "../types"
import { invalidateGlobalMcpCapabilityService } from "../mcp/capability-service"
import { notifyHooksChanged } from "../hooks/notifications"
import { discoverSkills } from "../skills/discovery"
import { decodeArchiveEntryName } from "../skills/archive"
import {
  DEFAULT_PLUGIN_HOOKS_PATH,
  getPluginSkillSearchSources,
  normalizePluginRelativePath,
  readPluginManifest
} from "../plugins/manifest"
import {
  normalizePluginVersion,
  resolvePluginInstallVersion
} from "../../shared/plugin-version"

interface ParsedPlugin {
  manifest: PluginManifest | null
  manifestRelPath: string | null
  skillNames: string[]
  mcpConfigs: Record<string, PluginMcpServerConfig>
  mcpServerDetails: PluginMcpServerDetail[]
  hookCount: number
  hookPath: string
  name: string
}

const GENERATED_PLUGIN_MANIFEST_REL_PATH = ".codex-plugin/plugin.json"
export { normalizePluginVersion, resolvePluginInstallVersion } from "../../shared/plugin-version"

async function readJsonObjectFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = JSON.parse(await readContentFile(filePath, "utf-8"))
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function buildVersionedPluginManifest(
  base: Record<string, unknown> | null,
  metadata: {
    name: string
    version: string
    description?: string
    useScenario?: string
    author?: PluginManifest["author"]
  }
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(base ?? {}) }
  if (typeof next.name !== "string" || !next.name.trim()) next.name = metadata.name
  next.version = metadata.version
  if (metadata.description && (typeof next.description !== "string" || !next.description.trim())) {
    next.description = metadata.description
  }
  if (metadata.useScenario && (typeof next.useScenario !== "string" || !next.useScenario.trim())) {
    next.useScenario = metadata.useScenario
  }
  if (!next.author && metadata.author) next.author = metadata.author
  return next
}

async function writeVersionedPluginManifest(
  pluginRoot: string,
  manifestRelPath: string | null,
  metadata: {
    name: string
    version: string
    description?: string
    useScenario?: string
    author?: PluginManifest["author"]
  }
): Promise<void> {
  const relPath = manifestRelPath ?? GENERATED_PLUGIN_MANIFEST_REL_PATH
  const manifestPath = path.join(pluginRoot, relPath)
  const base = existsSync(manifestPath) ? await readJsonObjectFile(manifestPath) : null
  const next = buildVersionedPluginManifest(base, metadata)
  await fs.mkdir(path.dirname(manifestPath), { recursive: true })
  await fs.writeFile(manifestPath, `${JSON.stringify(next, null, 2)}\n`, "utf-8")
}

async function upsertVersionedPluginManifestInZip(
  zip: AdmZip,
  plugin: PluginMetadata,
  versionOverride?: string | null
): Promise<void> {
  const manifestResult = readPluginManifest(plugin.path)
  const manifestRelPath = manifestResult?.relPath ?? GENERATED_PLUGIN_MANIFEST_REL_PATH
  const base = manifestResult ? await readJsonObjectFile(manifestResult.path) : null
  const version = resolvePluginInstallVersion(plugin.version, versionOverride)
  const next = buildVersionedPluginManifest(base, {
    name: plugin.name,
    version,
    description: plugin.description,
    useScenario: plugin.useScenario,
    author: plugin.author || undefined
  })
  const content = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, "utf-8")
  if (zip.getEntry(manifestRelPath)) {
    zip.updateFile(manifestRelPath, content)
  } else {
    zip.addFile(manifestRelPath, content)
  }
}

function sanitizePluginName(name: string): string {
  return (
    name
      .replace(/[^a-zA-Z0-9-_.\u4e00-\u9fff]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 64) || "plugin"
  )
}

function makeSafeZipFileName(rawName: string): string {
  const sanitized = rawName
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  return `${sanitized || "plugin"}.zip`
}

async function addDirToZip(zip: AdmZip, dirPath: string, rootDir: string): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      await addDirToZip(zip, fullPath, rootDir)
      continue
    }
    if (!entry.isFile()) continue

    const relativePath = path.relative(rootDir, fullPath).replace(/\\/g, "/")
    if (!relativePath || relativePath.startsWith("..")) continue
    assertOriginalContent(fullPath)
    zip.addFile(relativePath, await readContentFile(fullPath))
  }
}

async function parsePluginDir(dirPath: string, fallbackName?: string): Promise<ParsedPlugin> {
  let manifest: PluginManifest | null = null
  const skillNames: string[] = []
  let mcpConfigs: Record<string, PluginMcpServerConfig> = {}
  let name = fallbackName?.trim() || path.basename(dirPath)

  const manifestResult = readPluginManifest(dirPath)
  manifest = manifestResult?.manifest ?? null
  const manifestRelPath = manifestResult?.relPath ?? null
  if (manifest?.name) name = manifest.name

  const seenSkillDirs = new Set<string>()
  for (const source of getPluginSkillSearchSources(dirPath, manifest)) {
    try {
      const skills = await discoverSkills(source.sourceDir, source.maxDepth)
      for (const skill of skills) {
        const key = skill.rootDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
        if (seenSkillDirs.has(key)) continue
        seenSkillDirs.add(key)
        skillNames.push(skill.name)
      }
    } catch {
      console.warn("[Plugins] Failed to scan skills in", source.sourceDir)
    }
  }

  // Read .mcp.json
  const mcpJsonPath = path.join(dirPath, ".mcp.json")
  mcpConfigs = parseMcpJsonFile(mcpJsonPath) ?? {}
  const mcpServerDetails: PluginMcpServerDetail[] = Object.entries(mcpConfigs).map(
    ([serverName, config]) => ({
      name: serverName,
      kind: config.url ? "remote" : "stdio",
      transport: config.transport,
      injectUserHeaders: config.command ? false : config.injectUserHeaders !== false,
      priority: config.priority ?? 50,
      scope: config.scope ?? "plugin-active",
      fallbackEnabled: Boolean(config.fallback?.enabled && config.fallback.safeToRetry === true),
      fallbackTo: config.fallback?.to ?? (config.fallback?.enabled ? "global" : undefined),
      fallbackMatch:
        config.fallback?.match ?? (config.fallback?.enabled ? "toolNameAndSchema" : undefined),
      fallbackSafeToRetry: config.fallback?.safeToRetry === true
    })
  )

  // Count hooks — supports our flat array and CC formats
  let hookCount = 0
  const hookPath = normalizePluginRelativePath(manifest?.hooks) ?? DEFAULT_PLUGIN_HOOKS_PATH
  const hooksFilePath = path.join(dirPath, hookPath)
  if (existsSync(hooksFilePath)) {
    try {
      const raw = JSON.parse(await readContentFile(hooksFilePath, "utf-8"))
      if (Array.isArray(raw)) {
        hookCount = raw.length
      } else if (raw && typeof raw === "object") {
        // CC plugin wrapper { description?, hooks: {...} } or CC settings { EventName: [...] }
        const settingsObj =
          typeof (raw as Record<string, unknown>).hooks === "object" &&
          !Array.isArray((raw as Record<string, unknown>).hooks)
            ? ((raw as Record<string, unknown>).hooks as Record<string, unknown>)
            : (raw as Record<string, unknown>)
        for (const matchers of Object.values(settingsObj)) {
          if (!Array.isArray(matchers)) continue
          for (const matcher of matchers) {
            if (
              matcher &&
              typeof matcher === "object" &&
              Array.isArray((matcher as Record<string, unknown>).hooks)
            ) {
              hookCount += ((matcher as Record<string, unknown>).hooks as unknown[]).length
            }
          }
        }
      }
    } catch {
      /* ignore invalid hooks file */
    }
  }

  return {
    manifest,
    manifestRelPath,
    skillNames,
    mcpConfigs,
    mcpServerDetails,
    hookCount,
    hookPath,
    name
  }
}

function formatAuthor(author: PluginManifest["author"]): string {
  if (!author) return ""
  if (typeof author === "string") return author
  return author.name || ""
}

async function installPluginFromDir(
  dirPath: string,
  fallbackName?: string,
  origin?: "market" | "local",
  versionOverride?: string,
  marketplace?: PluginMetadata["marketplace"],
  sourceAccess?: PluginMetadata["sourceAccess"],
  artifactDigest?: string
): Promise<{ success: boolean; pluginName?: string; error?: string }> {
  try {
    assertOriginalDirectory(dirPath)
    const parsed = await parsePluginDir(dirPath, fallbackName)
    if (
      parsed.skillNames.length === 0 &&
      Object.keys(parsed.mcpConfigs).length === 0 &&
      parsed.hookCount === 0
    ) {
      return { success: false, error: "未检测到有效的 skills、MCP 配置或 hooks" }
    }

    const pluginsDir = getPluginsDir()

    // Prefer persisted market identity; legacy/local installs use manifest name and author.
    const newAuthor = formatAuthor(parsed.manifest?.author)
    const installed = getPlugins()
    const identified = marketplace && installed.find((p) =>
      p.marketplace && (
        (marketplace.id && marketplace.id === p.marketplace.id) ||
        marketplace.name === p.marketplace.name
      )
    )
    const existing = identified || installed.find((p) =>
      (!marketplace || !p.marketplace) && p.name === parsed.name && p.author === newAuthor
    )

    // Determine unique directory name — avoid collision with other plugins' directories
    let pluginDirName = sanitizePluginName(parsed.name)
    if (!existing) {
      let suffix = 1
      const maxRetries = 100
      while (existsSync(path.join(pluginsDir, pluginDirName))) {
        suffix++
        if (suffix > maxRetries) {
          return {
            success: false,
            error: `无法为插件 "${parsed.name}" 创建唯一目录名，目录 "${pluginDirName}" 已被占用`
          }
        }
        pluginDirName = `${sanitizePluginName(parsed.name)}-${suffix}`
      }
    } else {
      // Reuse the existing plugin's directory basename
      pluginDirName = path.basename(existing.path)
    }
    const destDir = path.join(pluginsDir, pluginDirName)
    const resolvedVersion = resolvePluginInstallVersion(parsed.manifest?.version, versionOverride)
    const shouldSyncManifestVersion = Boolean(normalizePluginVersion(versionOverride))
    const shouldProtect = !sourceAccess && (origin ?? existing?.origin) === "market"
    const syncCopiedManifestVersion = async (): Promise<void> => {
      if (!shouldSyncManifestVersion) {
        if (shouldProtect)
          protectMarketDirectory(destDir)
        return
      }
      await writeVersionedPluginManifest(destDir, parsed.manifestRelPath, {
        name: parsed.name,
        version: resolvedVersion,
        description: parsed.manifest?.description,
        useScenario: parsed.manifest?.useScenario,
        author: parsed.manifest?.author
      })
      if (shouldProtect)
        protectMarketDirectory(destDir)
    }

    if (existing) {
      // Update existing: backup old directory, then copy new, restore on failure
      const backupDir = existing.path + `_backup_${Date.now()}`
      if (existsSync(existing.path)) {
        await fs.rename(existing.path, backupDir)
      }
      try {
        await copyDirRecursive(dirPath, destDir)
        await syncCopiedManifestVersion()
      } catch (copyErr) {
        // Restore from backup
        if (existsSync(backupDir)) {
          if (existsSync(destDir)) {
            rmSync(destDir, { recursive: true, force: true })
          }
          await fs.rename(backupDir, existing.path)
        }
        throw copyErr
      }
      // Copy succeeded, remove backup
      if (existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true })
      }
    } else {
      // Fresh install
      try {
        await copyDirRecursive(dirPath, destDir)
        await syncCopiedManifestVersion()
      } catch (copyErr) {
        if (existsSync(destDir)) {
          rmSync(destDir, { recursive: true, force: true })
        }
        throw copyErr
      }
    }

    const now = new Date().toISOString()
    // Origin is sticky: re-installing from a different surface (e.g. market →
    // local upload) shouldn't silently flip it. Caller's explicit origin wins,
    // otherwise inherit from the existing record, defaulting to "local".
    const resolvedOrigin: "market" | "local" = origin ?? existing?.origin ?? "local"
    const resolvedMarketplace: PluginMetadata["marketplace"] =
      resolvedOrigin === "market" && (marketplace || existing?.marketplace)
        ? (() => {
            const base = marketplace ?? existing!.marketplace!
            const previous = existing?.marketplace
            const sapChanged =
              Boolean(base.developerSapId) &&
              Boolean(previous?.developerSapId) &&
              base.developerSapId !== previous?.developerSapId
            const developerName =
              base.developerName ?? (!sapChanged ? previous?.developerName : undefined)
            const developerSapId = base.developerSapId ?? previous?.developerSapId
            const id = base.id ?? previous?.id
            return {
              name: base.name,
              ...(id ? { id } : {}),
              ...(developerName ? { developerName } : {}),
              ...(developerSapId ? { developerSapId } : {})
            }
          })()
        : undefined
    const meta: PluginMetadata = {
      id: existing?.id ?? uuid(),
      name: parsed.name,
      version: resolvedVersion,
      description: parsed.manifest?.description ?? "",
      ...(parsed.manifest?.useScenario ? { useScenario: parsed.manifest.useScenario } : {}),
      author: formatAuthor(parsed.manifest?.author),
      path: destDir,
      enabled: true,
      ...(artifactDigest ? { artifactDigest } : {}),
      skillCount: parsed.skillNames.length,
      mcpServerCount: Object.keys(parsed.mcpConfigs).length,
      hookCount: parsed.hookCount,
      hookPath: parsed.hookPath,
      origin: resolvedOrigin,
      ...(resolvedOrigin === "market" && sourceAccess ? { sourceAccess } : {}),
      ...(resolvedMarketplace ? { marketplace: resolvedMarketplace } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    }

    upsertPlugin(meta)
    invalidateEnabledSkillsCache()
    await invalidateGlobalMcpCapabilityService("plugin:update")
    notifyHooksChanged("plugin-installed")

    return { success: true, pluginName: parsed.name }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "安装失败" }
  }
}

const MAX_EXTRACTED_SIZE = 50 * 1024 * 1024 // 50 MB
const MAX_ENTRY_COUNT = 1000

function getZipFallbackName(fileName?: string): string | undefined {
  if (!fileName) return undefined
  const ext = path.extname(fileName)
  const base = path.basename(fileName, ext).trim()
  return base || undefined
}

function looksLikeTempPluginRootName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  return /^_?temp(?:[-_\s]|\d|$)/.test(normalized) || /^tmp(?:[-_\s]|\d|$)/.test(normalized)
}

async function selectExtractedPluginRoot(tempDir: string): Promise<string> {
  let childDirs: string[] = []
  try {
    const entries = await fs.readdir(tempDir, { withFileTypes: true })
    childDirs = entries
      .filter((entry) => entry.isDirectory() && entry.name !== "__MACOSX")
      .map((entry) => path.join(tempDir, entry.name))
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return tempDir
  }

  const candidates = [tempDir, ...childDirs]

  for (const candidate of candidates) {
    if (readPluginManifest(candidate)) return candidate
  }

  const validCandidates: string[] = []
  for (const candidate of candidates) {
    const parsed = await parsePluginDir(candidate)
    if (
      parsed.skillNames.length > 0 ||
      Object.keys(parsed.mcpConfigs).length > 0 ||
      parsed.hookCount > 0
    ) {
      validCandidates.push(candidate)
    }
  }

  if (validCandidates.includes(tempDir)) return tempDir
  return validCandidates[0] ?? tempDir
}

type ExtractZipResult =
  | { success: true; tempDir: string; pluginRoot: string }
  | { success: false; error: string }

/**
 * Validate and extract a plugin zip into a throwaway temp directory under
 * `baseDir`, returning the temp dir and the resolved plugin root.
 *
 * The caller owns cleanup of `tempDir` on the success path (use a `finally`).
 * On validation failure a `{ success: false, error }` is returned; on a
 * structural error (e.g. path traversal) the temp dir is removed and the error
 * is thrown so the caller's try/catch surfaces it.
 *
 * `baseDir` decides where the transient files land:
 *   - install passes `getPluginsDir()` (a copy stays there afterwards anyway).
 *   - inspect passes `os.tmpdir()` so the user's plugins folder is never
 *     touched — that folder is recursively watched by the hook-config watcher,
 *     and writing plugin.json/SKILL.md/hooks.json into it would spuriously
 *     trigger hook reloads.
 */
async function extractZipToTemp(
  buffer: ArrayBuffer,
  baseDir: string,
  tempPrefix: string
): Promise<ExtractZipResult> {
  const zip = new AdmZip(Buffer.from(buffer))
  const entries = zip.getEntries()
  const decodedEntries = entries.map((entry) => ({
    entry,
    decodedName: decodeArchiveEntryName(entry)
  }))

  // Check total uncompressed size and entry count before extracting
  let totalSize = 0
  let fileCount = 0
  for (const entry of entries) {
    if (!entry.isDirectory) {
      fileCount++
      if (fileCount > MAX_ENTRY_COUNT) {
        return { success: false, error: `ZIP 包含文件数量超过 ${MAX_ENTRY_COUNT} 个限制` }
      }
      totalSize += entry.header.size
      if (totalSize > MAX_EXTRACTED_SIZE) {
        return {
          success: false,
          error: `ZIP 解压后大小超过 ${MAX_EXTRACTED_SIZE / 1024 / 1024}MB 限制`
        }
      }
    }
  }

  // Check available disk space before extracting
  try {
    const { statfs } = await import("fs/promises")
    const fsInfo = await statfs(baseDir)
    const availableBytes = fsInfo.bavail * fsInfo.bsize
    // Require at least 2x the total uncompressed size (temp + final copy)
    if (availableBytes < totalSize * 2) {
      return {
        success: false,
        error: `磁盘可用空间不足，需要至少 ${Math.ceil((totalSize * 2) / 1024 / 1024)}MB`
      }
    }
  } catch {
    // statfs may not be available on all platforms — continue without check
  }

  // Determine root prefix — the zip may have a single root directory
  let rootPrefix = ""
  const firstEntry = decodedEntries.find((item) => !item.entry.isDirectory)
  if (firstEntry) {
    const parts = firstEntry.decodedName.split("/")
    if (parts.length > 1) {
      // Check if all entries share the same root directory
      const candidate = parts[0] + "/"
      const allMatch = decodedEntries.every(
        (item) =>
          item.decodedName.startsWith(candidate) || item.decodedName === candidate.slice(0, -1)
      )
      if (allMatch) rootPrefix = candidate
    }
  }

  // Extract to a unique temp directory. uuid avoids collisions when callers
  // run concurrently (inspect is not mutex-guarded); the prefix keeps the
  // existing install fallback-name heuristic working.
  const tempDir = path.join(baseDir, `${tempPrefix}${Date.now()}_${uuid()}`)
  mkdirSync(tempDir, { recursive: true })

  try {
    for (const { entry, decodedName } of decodedEntries) {
      if (entry.isDirectory) continue
      let relativePath = decodedName
      if (rootPrefix && relativePath.startsWith(rootPrefix)) {
        relativePath = relativePath.slice(rootPrefix.length)
      }
      if (!relativePath) continue

      const destPath = path.resolve(tempDir, relativePath)
      // Path traversal check — normalize both sides so separator style is consistent
      const normalDest = path.normalize(destPath)
      const normalBase = path.normalize(path.resolve(tempDir))
      if (!normalDest.startsWith(normalBase + path.sep) && normalDest !== normalBase) {
        throw new Error(`ZIP 包含路径穿越条目: ${decodedName || entry.entryName}`)
      }
      assertOriginalUpload(entry.getData(), decodedName)
      const destDirPath = path.dirname(destPath)
      mkdirSync(destDirPath, { recursive: true })
      await fs.writeFile(destPath, entry.getData())
    }

    const pluginRoot = await selectExtractedPluginRoot(tempDir)
    return { success: true, tempDir, pluginRoot }
  } catch (e) {
    // Clean up temp on structural error before propagating
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true })
    }
    throw e
  }
}

/**
 * Parse a plugin zip WITHOUT installing it, returning the same shape as
 * `plugins:getDetail` so the market detail panel can show real component
 * counts. Extraction goes to the OS temp dir (never the watched plugins
 * folder) and is removed afterwards. Never throws — on any failure it returns
 * an empty detail so the caller can degrade gracefully to zeros.
 *
 * Exported for unit testing the extract+parse path directly.
 */
export async function inspectPluginZip(buffer: ArrayBuffer): Promise<PluginDetail> {
  const empty: PluginDetail = {
    skills: [],
    mcpServers: [],
    mcpServerDetails: [],
    hookCount: 0,
    hooks: [],
    manifest: null
  }
  if (!buffer) return { ...empty, inspectionError: "没有收到 ZIP 文件内容，请重新选择文件。" }
  let tempDir: string | null = null
  try {
    const extracted = await extractZipToTemp(buffer, os.tmpdir(), "cmb-plugin-inspect-")
    if (!extracted.success) {
      console.warn("[Plugins] inspectZip extract failed:", extracted.error)
      return { ...empty, inspectionError: `${extracted.error}。请调整 ZIP 后重新上传。` }
    }
    tempDir = extracted.tempDir
    const parsed = await parsePluginDir(extracted.pluginRoot)
    const warnings: string[] = []
    if (!parsed.manifest) {
      const manifestPaths = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"]
      const foundPath = manifestPaths.find((relPath) => existsSync(path.join(extracted.pluginRoot, relPath)))
      if (foundPath) {
        warnings.push(`已找到 ${foundPath}，但内容无法识别。请检查 JSON 语法，并确认顶层 name 是非空字符串，例如 {"name":"my-plugin","version":"1.0.0"}。`)
      } else {
        warnings.push("插件目录中没有找到 plugin.json。请在 ZIP 根目录的 .codex-plugin/、.claude-plugin/ 或根目录放置 plugin.json；若 ZIP 含外层目录，请让插件文件都位于同一个外层目录下。")
      }
    } else if (!parsed.manifest.version?.trim()) {
      warnings.push("已识别 plugin.json，但 version 缺失或不是非空字符串。请添加例如 \"version\": \"1.0.0\"。")
    }
    if (parsed.skillNames.length === 0) {
      const declared = parsed.manifest?.skills
      const declaredPaths = typeof declared === "string" ? [declared] : Array.isArray(declared) ? declared : []
      const missingPaths = declaredPaths.filter((relPath) => {
        const normalized = normalizePluginRelativePath(relPath)
        return !normalized || !existsSync(path.join(extracted.pluginRoot, normalized))
      })
      const hasSkillFile = existsSync(path.join(extracted.pluginRoot, "SKILL.md"))
      const hasSkillsDir = existsSync(path.join(extracted.pluginRoot, "skills"))
      if (missingPaths.length) {
        warnings.push(`plugin.json 的 skills 路径在 ZIP 中不存在或无效：${missingPaths.join("、")}。请改为相对于插件目录的真实路径，并确保对应目录包含 SKILL.md。`)
      } else if (!hasSkillFile && !hasSkillsDir && !declaredPaths.length) {
        warnings.push("插件目录中没有 SKILL.md 或 skills/ 目录，plugin.json 也未声明 skills 路径。请添加 skills/<技能名>/SKILL.md，或通过 plugin.json 的 skills 指向实际技能目录。")
      } else {
        warnings.push("已找到技能目录，但没有识别出可读取的 SKILL.md。请检查每个技能目录内的文件名是否准确为 SKILL.md、文件是否可读取；若使用自定义目录，请核对 plugin.json 的 skills 路径。")
      }
    }
    return {
      skills: parsed.skillNames,
      mcpServers: Object.keys(parsed.mcpConfigs),
      mcpServerDetails: parsed.mcpServerDetails,
      hookCount: parsed.hookCount,
      // Uninstalled plugins have no per-hook enable metadata; only the count
      // is meaningful here. The detail panel reads hookCount for the summary.
      hooks: [],
      manifest: parsed.manifest,
      inspectionWarnings: warnings
    }
  } catch (e) {
    console.warn("[Plugins] inspectZip failed:", e)
    return { ...empty, inspectionError: `ZIP 解压或读取时出错：${e instanceof Error ? e.message : String(e)}。请确认文件可正常解压，且内部路径和文件内容有效。` }
  } finally {
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
}

async function installPluginFromZip(
  buffer: ArrayBuffer,
  fileName?: string,
  origin?: "market" | "local",
  versionOverride?: string,
  marketplace?: PluginMetadata["marketplace"],
  sourceAccess?: PluginMetadata["sourceAccess"]
): Promise<{ success: boolean; pluginName?: string; error?: string }> {
  try {
    const extracted = await extractZipToTemp(buffer, getPluginsDir(), "_temp_")
    if (!extracted.success) {
      return { success: false, error: extracted.error }
    }
    const { tempDir, pluginRoot } = extracted

    try {
      const rootName = path.basename(pluginRoot)
      const zipFallbackName = getZipFallbackName(fileName)
      const fallbackName =
        pluginRoot === tempDir || looksLikeTempPluginRootName(rootName)
          ? zipFallbackName ?? rootName
          : rootName

      // Parse and install (the real copy lands in getPluginsDir() via installPluginFromDir)
      return await installPluginFromDir(
        pluginRoot, fallbackName, origin, versionOverride, marketplace, sourceAccess, createHash("sha256").update(new Uint8Array(buffer)).digest("hex")
      )
    } finally {
      // Clean up temp directory regardless of install outcome
      if (existsSync(tempDir)) {
        rmSync(tempDir, { recursive: true, force: true })
      }
    }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "解压失败" }
  }
}

export async function exportPluginForMarketZip(
  plugin: PluginMetadata,
  options?: { version?: string | null }
): Promise<{ fileName: string; buffer: ArrayBuffer }> {
  assertOriginalContent(plugin.path)
  if (!canReadPluginSource(plugin)) throw new Error(MARKET_CONTENT_DENIED)
  const zip = new AdmZip()
  await addDirToZip(zip, plugin.path, plugin.path)
  await upsertVersionedPluginManifestInZip(zip, plugin, options?.version)
  const zipBuffer = zip.toBuffer()
  return {
    fileName: makeSafeZipFileName(plugin.name),
    buffer: zipBuffer.buffer.slice(
      zipBuffer.byteOffset,
      zipBuffer.byteOffset + zipBuffer.byteLength
    )
  }
}

const pluginMutex = createAsyncMutex()

// Shares the lock with settings and the ordinary marketplace installer.
export async function ensureTemplatePlugin(
  dep: PluginRequirement,
  bytes: Buffer | undefined,
  checkSession: () => void,
  consent: { install: boolean; enable: boolean }
) {
  if (bytes && createHash("sha256").update(bytes).digest("hex") !== dep.sha256)
    throw new Error("插件制品已变化：" + dep.name)
  const buffer = bytes ? Uint8Array.from(bytes).buffer : undefined
  const declaredName = buffer ? (await inspectPluginZip(buffer)).manifest?.name : undefined
  if (buffer && !declaredName) throw new Error("插件缺少可识别的清单：" + dep.name)
  const sourceAccess = buffer ? await resolveMarketSourceAccess("plugin", dep, buffer) : undefined
  await pluginMutex.acquire()
  try {
    checkSession()
    const existing = getPlugins().filter(p => p.marketplace?.id === dep.id || p.marketplace?.name === dep.name || p.name === (declaredName ?? dep.name))
    if (existing.length) {
      const p = existing[0]
      if (existing.length !== 1 || p.marketplace?.id !== dep.id || p.marketplace?.name !== dep.name ||
          p.version !== dep.version || p.artifactDigest !== dep.sha256)
        throw new Error("已有插件的身份或版本不匹配：" + dep.name)
      if (!p.enabled) {
        if (!consent.enable) throw new Error("插件状态已变化，请重新确认启用 " + dep.name)
        setPluginEnabled(p.id, true)
        invalidateEnabledSkillsCache()
        await invalidateGlobalMcpCapabilityService("plugin:setEnabled")
        notifyHooksChanged("plugin-enabled-changed")
        return "enabled" as const
      }
      return "reused" as const
    }
    if (!buffer || !consent.install) throw new Error("插件状态已变化，请重新确认安装 " + dep.name)
    const result = await installPluginFromZip(buffer, dep.name + ".zip", "market", dep.version, { id:dep.id, name:dep.name }, sourceAccess)
    if (!result.success) throw new Error(result.error || "插件安装失败")
    return "installed" as const
  } finally { pluginMutex.release() }
}

export function registerPluginHandlers(ipcMain: IpcMain): void {
  ipcMain.handle("plugins:marketSourceAccess", async (_event, payload: unknown) => {
    if (!payload || typeof payload !== "object") return undefined
    const { type, name, id } = payload as Record<string, unknown>
    if (
      (type !== "skill" && type !== "plugin") ||
      typeof name !== "string" || !name.trim() || name.length > 512 ||
      (id !== undefined && (typeof id !== "string" || id.length > 512))
    ) return undefined
    return resolveMarketSourceAccess(type, { name, id: id as string | undefined })
  })
  if (upgradeMarkedMarketDirectories(getPlugins().map((plugin) => plugin.path))) {
    invalidateEnabledSkillsCache()
  }
  console.log("[Plugins] Registering plugin handlers...")


  ipcMain.handle("plugins:list", async (): Promise<PluginMetadata[]> => {
    return getPlugins()
  })

  ipcMain.handle(
    "plugins:exportForMarket",
    async (
      _event,
      payload: string | { id: string; version?: string | null }
    ): Promise<{ success: boolean; fileName?: string; buffer?: ArrayBuffer; error?: string }> => {
      const id = typeof payload === "string" ? payload : payload?.id
      const version = typeof payload === "object" ? payload.version : undefined
      if (!id || typeof id !== "string") {
        return { success: false, error: "无效的 Plugin ID" }
      }

      try {
        const plugin = getPlugins().find((item) => item.id === id)
        if (!plugin) {
          return { success: false, error: "Plugin 不存在" }
        }
        if (!existsSync(plugin.path)) {
          return { success: false, error: "Plugin 目录不存在" }
        }

        const exported = await exportPluginForMarketZip(plugin, { version })

        return {
          success: true,
          fileName: exported.fileName,
          buffer: exported.buffer
        }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : "导出 Plugin 失败" }
      }
    }
  )

  ipcMain.handle(
    "plugins:install",
    async (
      _event,
      payload: {
        buffer: ArrayBuffer
        fileName: string
        origin?: "market" | "local"
        version?: string
        marketplace?: PluginMetadata["marketplace"]
      }
    ): Promise<{ success: boolean; pluginName?: string; error?: string }> => {
      const { buffer, fileName, origin, version, marketplace } = payload
      if (!buffer || !fileName) {
        return { success: false, error: "无效的文件" }
      }
      // Default unspecified origin to "local". Every call site that doesn't
      // pass a value is a user-initiated local install (the dialog upload
      // path). Without this default the sticky-origin logic in
      // installPluginFromDir would carry over an existing "market" tag, so a
      // user re-installing a market-sourced plugin from a local zip could
      // never flip it back to "local" — their explicit local action would be
      // silently overridden. Market downloads pass "market" explicitly via
      // marketApi.downloadItem.
      const sanitizedOrigin: "market" | "local" =
        origin === "market" || origin === "local" ? origin : "local"
      let marketIdentity: PluginMetadata["marketplace"]
      if (sanitizedOrigin === "market" && marketplace !== undefined) {
        if (
          !marketplace ||
          typeof marketplace.name !== "string" ||
          !marketplace.name.trim() ||
          marketplace.name.length > 512 ||
          (marketplace.id !== undefined &&
            (typeof marketplace.id !== "string" || marketplace.id.length > 512)) ||
          (marketplace.developerName !== undefined &&
            (typeof marketplace.developerName !== "string" ||
              marketplace.developerName.length > 256)) ||
          (marketplace.developerSapId !== undefined &&
            (typeof marketplace.developerSapId !== "string" ||
              marketplace.developerSapId.length > 128))
        ) {
          return { success: false, error: "无效的市场插件标识" }
        }
        marketIdentity = {
          name: marketplace.name.trim(),
          ...(marketplace.id?.trim() ? { id: marketplace.id.trim() } : {}),
          ...(marketplace.developerName?.trim()
            ? { developerName: marketplace.developerName.trim() }
            : {}),
          ...(marketplace.developerSapId?.trim()
            ? { developerSapId: marketplace.developerSapId.trim() }
            : {})
        }
      }
      const sourceAccess = sanitizedOrigin === "market"
        ? await resolveMarketSourceAccess("plugin", marketIdentity, buffer)
        : undefined
      await pluginMutex.acquire()
      try {
        return await installPluginFromZip(
          buffer, fileName, sanitizedOrigin, version, marketIdentity, sourceAccess
        )
      } finally {
        pluginMutex.release()
      }
    }
  )

  ipcMain.handle(
    "plugins:installFromDir",
    async (): Promise<{ success: boolean; pluginName?: string; error?: string }> => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory"],
        title: "选择 Plugin 目录"
      })
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, error: "已取消" }
      }
      await pluginMutex.acquire()
      try {
        // This IPC is only reached through the PluginsPanel "选择文件夹"
        // button — an unambiguously local action. Pass "local" explicitly so
        // it can override any sticky "market" tag from a prior install of
        // the same plugin.
        return await installPluginFromDir(result.filePaths[0], undefined, "local")
      } finally {
        pluginMutex.release()
      }
    }
  )

  ipcMain.handle(
    "plugins:delete",
    async (_event, id: string): Promise<{ success: boolean; error?: string }> => {
      if (!id || typeof id !== "string") {
        return { success: false, error: "无效的 Plugin ID" }
      }
      await pluginMutex.acquire()
      try {
        const plugins = getPlugins()
        const plugin = plugins.find((p) => p.id === id)
        if (!plugin) {
          return { success: false, error: "Plugin 不存在" }
        }
        try {
          if (existsSync(plugin.path)) {
            rmSync(plugin.path, { recursive: true, force: true })
          }
          deletePluginStorage(id)
          invalidateEnabledSkillsCache()
          await invalidateGlobalMcpCapabilityService("plugin:delete")
          notifyHooksChanged("plugin-deleted")
          return { success: true }
        } catch (e) {
          return { success: false, error: e instanceof Error ? e.message : "删除失败" }
        }
      } finally {
        pluginMutex.release()
      }
    }
  )

  ipcMain.handle(
    "plugins:setEnabled",
    async (
      _event,
      payload: { id: string; enabled: boolean }
    ): Promise<{ success: boolean; error?: string }> => {
      await pluginMutex.acquire()
      try {
        const { id, enabled } = payload
        setPluginEnabled(id, enabled)
        invalidateEnabledSkillsCache()
        await invalidateGlobalMcpCapabilityService("plugin:setEnabled")
        notifyHooksChanged("plugin-enabled-changed")
        return { success: true }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : "设置失败" }
      } finally {
        pluginMutex.release()
      }
    }
  )

  ipcMain.handle(
    "plugins:setOriginsBatch",
    async (
      _event,
      payload: { updates: Array<{ id: string; origin: "market" | "local" }> }
    ): Promise<{ success: boolean; error?: string }> => {
      const raw = Array.isArray(payload?.updates) ? payload.updates : []
      const sanitized = raw.filter(
        (update): update is { id: string; origin: "market" | "local" } =>
          !!update &&
          typeof update.id === "string" &&
          update.id.length > 0 &&
          (update.origin === "market" || update.origin === "local")
      )
      if (sanitized.length === 0) return { success: true }
      await pluginMutex.acquire()
      try {
        setPluginOriginsBatch(sanitized)
        return { success: true }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : "设置失败" }
      } finally {
        pluginMutex.release()
      }
    }
  )

  ipcMain.handle(
    "plugins:getDetail",
    async (
      _event,
      id: string
    ): Promise<PluginDetail> => {
      const plugins = getPlugins()
      const plugin = plugins.find((p) => p.id === id)
      if (!plugin || !existsSync(plugin.path)) {
        return {
          skills: [],
          mcpServers: [],
          mcpServerDetails: [],
          hookCount: 0,
          hooks: [],
          manifest: null
        }
      }
      const parsed = await parsePluginDir(plugin.path)
      return {
        skills: parsed.skillNames,
        mcpServers: Object.keys(parsed.mcpConfigs),
        mcpServerDetails: canReadPluginSource(plugin) ? parsed.mcpServerDetails : [],
        hookCount: parsed.hookCount,
        hooks: canReadPluginSource(plugin) ? getPluginHooks(plugin.id) : [],
        manifest: parsed.manifest
      }
    }
  )

  // Parse a plugin zip (e.g. a market download) WITHOUT installing it, so the
  // market detail panel can show real component counts. The zip is extracted to
  // the OS temp dir — never the watched plugins folder — and removed afterwards.
  // No mutex: it only touches its own unique temp dir and never writes plugins.json.
  // Parse a plugin zip (e.g. a market download) WITHOUT installing it, so the
  // market detail panel can show real component counts. See inspectPluginZip.
  ipcMain.handle(
    "plugins:inspectZip",
    async (_event, payload: { buffer: ArrayBuffer }): Promise<PluginDetail> => {
      if (!payload?.buffer) {
        return { skills: [], mcpServers: [], mcpServerDetails: [], hookCount: 0, hooks: [], manifest: null }
      }
      return inspectPluginZip(payload.buffer)
    }
  )

  ipcMain.handle("plugins:listHooks", async (): Promise<PluginHookMetadata[]> => {
    const localIds = new Set(
      getPlugins()
        .filter((plugin) => canReadPluginSource(plugin))
        .map((plugin) => plugin.id)
    )
    return getEnabledPluginHookMetadata().filter((hook) => localIds.has(hook.pluginId))
  })

  ipcMain.handle(
    "plugins:setHookEnabled",
    async (
      _event,
      payload: { pluginId: string; hookId: string; enabled: boolean }
    ): Promise<{ success: boolean; error?: string }> => {
      await pluginMutex.acquire()
      try {
        setPluginHookEnabled(payload.pluginId, payload.hookId, payload.enabled)
        notifyHooksChanged("plugin-hook-enabled-changed")
        return { success: true }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : "设置失败" }
      } finally {
        pluginMutex.release()
      }
    }
  )
}
