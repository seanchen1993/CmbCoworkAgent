import { registerRequirementSidebar } from "./requirement-sidebar"
import type {
  BindRequirementDesignPrototypeRequest, CreateRequirementDesignSourceRequest, DesignPendingGeneration,
  DesignPageSelector, DesignRequirementSourceErrorCode, RequirementDesignSourceStatusResult,
  DesignTurnReceipt, RefreshRequirementDesignSourceRequest, RequirementDesignSource, RequirementDesignSourcePageStatus,
  RequirementPrdManifestDesignExtension, RequirementPrdManifestFunctionDesignExtension,
  SyncBoundRequirementDesignPrototypeRequest
} from "../../shared/requirement-design-source"
import {
  assertDesignPageAvailable, designReviewRoot, fingerprintPrd, formatDesignGenerationPrompt,
  normalizeDesignPrdFile, readDesignPrdFiles, readOptionalFile, replaceFile, requireDesignId, restorePrdBackup,
  savePrdBackup, trustedPageRecord, validateDesignSelections, writePreparedDesignGeneration,
  type DocumentFingerprint, type PrdBackup, type PreparedDesignPage, type RequirementDesignReader
} from "../services/design/requirement-generation"
import { RequirementDesignSourceError, requirementDesignPageKey, validateDesignPageSelector } from "../services/design/requirement-source"
import { designSourceDigest, readDesignSourceBundle } from "../services/design/requirement-baseline"
import { assertDesignPackagePath } from "../services/design/design-package"
import { RequirementDiffLimit } from "../services/design/requirement-diff"
import { BrowserWindow, type IpcMain, dialog, shell } from "electron"
import * as fs from "fs/promises"
import path from "path"
import { createHash, randomUUID } from "crypto"
import { REQUIREMENT_DEFAULT_SKILL_NAMES } from "../../shared/requirement-skills"
import { trackEvent } from "../services/event-reporter"
import { PRODUCT_EVENTS } from "../../shared/product-mode-operations"
import type mammoth from "mammoth"
import { getOpenworkDir } from "../storage"
import { assertChatAttachmentWindow } from "./chat-attachment-window"
import {
  commitRendererPickerGrant,
  findPickedRequirementDirectory,
  preparePickedDirectoryGrant,
  preparePickedFileGrant,
  type ConfiguredRendererRoot
} from "../services/renderer-file-read-auth"
import { canonicalPathKey, readPathProvenance, type PathProvenance } from "../services/workspace-metadata"
import { canonicalRequirementDesignDirectory, designWorkspaceIsInside } from "../services/design/session-workspace"
import type { DesignRequirementWorkspace } from "../../shared/managed-design-session"
import {
  isSupportedRequirementBackgroundFileName,
  MAX_REQUIREMENT_BACKGROUND_FILE_BYTES,
  MAX_REQUIREMENT_BACKGROUND_FILES,
  MAX_REQUIREMENT_BACKGROUND_URLS
} from "../../shared/file-attachment"

type RequirementSourceType = "file" | "text" | "link"
type NeedDesignChoice = "" | "0" | "1"

function reportRequirementEvent(
  eventName: string,
  item: RequirementIndexItem,
  properties: Record<string, unknown> = {}
): void {
  trackEvent(eventName, "product", {
    schemaVersion: 1,
    requirementId: item.reqId,
    requirementOrigin: "local",
    ...(item.creationEntry ? { creationEntry: item.creationEntry } : {}),
    systemId: item.systemId,
    ...properties
  })
}

function reportRequirementManifestChanges(
  before: RequirementIndexItem,
  after: RequirementIndexItem
): void {
  const previous = normalizePrdManifest(before.prdManifest)
  const current = normalizePrdManifest(after.prdManifest)
  const ready = (status: string): boolean => status === "generated" || status === "published"
  if (!ready(previous.prd.status) && ready(current.prd.status)) {
    reportRequirementEvent(PRODUCT_EVENTS.prd, after, { requirementName: current.prd.name })
  }
  if (!previous.prd.prDetailUrl?.trim() && current.prd.prDetailUrl?.trim()) {
    reportRequirementEvent(PRODUCT_EVENTS.published, after)
  }
  const prototypes = (manifest: IndexedPrdManifest): Map<string, "full-prd" | "function"> => {
    const result = new Map<string, "full-prd" | "function">()
    const add = (htmlId: string, htmlFile: string, scope: "full-prd" | "function"): void => {
      if (!htmlFile.trim()) return
      const identity =
        htmlId.trim() || createHash("sha256").update(htmlFile.trim()).digest("hex").slice(0, 16)
      result.set(`${after.reqId}:${identity}`, scope)
    }
    add(manifest.prd.htmlId, manifest.prd.htmlFile, "full-prd")
    for (const item of manifest.functions) add(item.htmlId, item.htmlFile, "function")
    return result
  }
  const oldPrototypes = prototypes(previous)
  const newPrototypes = prototypes(current)
  for (const [prototypeId, prototypeScope] of newPrototypes) {
    if (!oldPrototypes.has(prototypeId)) {
      reportRequirementEvent(PRODUCT_EVENTS.prototypeBound, after, { prototypeId, prototypeScope })
    }
  }
  for (const [prototypeId, prototypeScope] of oldPrototypes) {
    if (!newPrototypes.has(prototypeId)) {
      reportRequirementEvent(PRODUCT_EVENTS.prototypeUnbound, after, { prototypeId, prototypeScope })
    }
  }
}

export type RequirementSource = {
  type: RequirementSourceType
  fileName: string
  attachmentNames?: string[]
  backgroundUrls?: string[]
  url?: string | null
  initialDescription?: string
  skillInstructions?: string
  design?: RequirementDesignSource
}

export type RequirementIndexItem = {
  reqId: string
  creationEntry?: "draft" | "local"
  domainIndexManaged?: boolean
  allowedSkillNames?: string[]
  threadIds: string[]
  developmentThreadIds: string[]
  systemId: string
  title: string
  requirementPath?: string
  requirementPathProvenance?: PathProvenance
  source: RequirementSource
  createdAt: string
  updatedAt: string
  prdManifest?: IndexedPrdManifest
  needDesign?: NeedDesignChoice
  designWork?: RequirementDesignWork
  supersededDesignGenerations?: Array<Pick<DesignPendingGeneration, "generationId" | "threadId"> & { state: "superseded" }>
  acceptedDesignPrd?: { generationId: string; backup: PrdBackup }
}

export type IndexedPrdManifest = RequirementPrdManifestDesignExtension & {
  prd: {
    name: string
    status: "" | "init" | "draft" | "generated" | "published"
    description: string
    file: string
    prDetailUrl?: string
    needDesign: NeedDesignChoice
    htmlFile: string
    htmlId: string
  }
  functions: Array<RequirementPrdManifestFunctionDesignExtension & {
    id?: string
    fr: string
    name: string
    description: string
    file: string
    keywords: string[]
    htmlFile: string
    htmlId: string
    needDesign: NeedDesignChoice
  }>
}

export type RequirementRuntimeItem = Omit<RequirementIndexItem, "designWork" | "supersededDesignGenerations" | "acceptedDesignPrd"> & {
  epicRequirementCode?: string
  epicRequirementTitle?: string
  requirementPath: string
  workspaceMissing: boolean
  coreFilesMissing: boolean
  coreFilesMissingReason: string | null
  prdManifest: IndexedPrdManifest
}

type RequirementSourcePayload = {
  filename: string
  sourcePath?: string
  content?: string
}

type RequirementPrdPayload = {
  filename: string
  content: string
}

type SaveRequirementFilesPayload = {
  workspacePath: string
  requirementId: string
  source?: RequirementSourcePayload
  prd?: RequirementPrdPayload
}

type RequirementDomainSelection = { domain: { id: string; type: "DIGITAL_PRODUCT" | "IT_GROUP" | "TROOP"; name: string }; epicRequirementCode?: string; epicRequirementTitle?: string }

type CreateRequirementPayload = {
  creationEntry?: "draft" | "local"
  domainSelection?: RequirementDomainSelection
  systemId: string
  title: string
  workDir: string
  allowedSkillNames?: string[]
  source: {
    type: RequirementSourceType
    fileName: string
    sourcePath?: string
    url?: string
    content?: string
    bytes?: ArrayBuffer
    initialDescription?: string
    skillInstructions?: string
    attachments?: Array<{ fileName: string; bytes: ArrayBuffer }>
    backgroundUrls?: string[]
    design?: CreateRequirementDesignSourceRequest
  }
}

type SavePrdPayload = {
  reqId: string
  version: string
  modules: Array<{
    moduleId: string
    name: string
    content: string
    description?: string
    keywords?: string[]
  }>
}

type GeneratedRequirementModule = {
  moduleId: string
  name: string
  filePath: string
  description: string
  keywords: string[]
}

type MammothMarkdownConverter = typeof mammoth & {
  convertToMarkdown: (
    input: { path: string },
    options?: { convertImage?: () => Promise<never[]> }
  ) => Promise<{
    value: string
    messages: Array<{ type: string; message: string }>
  }>
}

const MAX_TEXT_BYTES = 5 * 1024 * 1024
const MAX_PRD_ASSET_BYTES = 10 * 1024 * 1024
const MAX_PRD_IMAGE_PREVIEW_BYTES = 5 * 1024 * 1024
const MAX_PRD_HTML_PREVIEW_BYTES = 2 * 1024 * 1024
const PRD_IMAGE_MIME_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp"
}
const PRD_HTML_EXTENSIONS = new Set([".html", ".htm"])
const UNSAFE_FILENAME_CHARACTER = /[<>:"/\\|?*]/
const REQUIREMENTS_DIRNAME = "requirements"
const REQUIREMENTS_INDEX_FILENAME = "index.json"
const PRD_DIRNAME = "prd"
const PRD_MANIFEST_FILENAME = "prd-manifest.json"
const SOURCE_PREVIEW_FILENAME = "source-preview.md"
const BACKGROUND_LINKS_FILENAME = "background-links.md"
const REQUIREMENT_SETTINGS_FILENAME = "settings.json"
const IMPORTED_HTML_DIRNAME = "imported-html"

async function listFilesRecursively(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name)
      return entry.isDirectory() ? listFilesRecursively(entryPath) : [entryPath]
    })
  )
  return files.flat()
}

async function pruneUnreferencedPrdAssets(prdRoot: string): Promise<void> {
  const assetsDir = path.join(prdRoot, "assets")
  try {
    if (!(await fs.stat(assetsDir)).isDirectory()) return
  } catch {
    return
  }

  const allPrdFiles = await listFilesRecursively(prdRoot)
  const markdownFiles = allPrdFiles.filter(
    (filePath) =>
      path.extname(filePath).toLowerCase() === ".md" &&
      !filePath.startsWith(`${assetsDir}${path.sep}`)
  )
  const markdownDocuments = await Promise.all(
    markdownFiles.map(async (filePath) => ({
      filePath,
      content: await fs.readFile(filePath, "utf-8")
    }))
  )
  const assetFiles = allPrdFiles.filter((filePath) =>
    filePath.startsWith(`${assetsDir}${path.sep}`)
  )

  const documents = markdownDocuments.map(({ filePath, content }) => ({
    directory: path.dirname(filePath), content: content.replace(/\\/g, "/").toLocaleLowerCase("en-US")
  }))
  const referenced = (asset: string) => documents.some(({ directory, content }) => {
    const relative = path.relative(directory, asset).split(path.sep).join("/").toLocaleLowerCase("en-US")
    return content.includes(relative) || content.includes(encodeURI(relative).toLocaleLowerCase("en-US"))
  })
  const prototypeBundles = new Map<string, string[]>()
  const individual: string[] = []
  for (const asset of assetFiles) {
    const [folder, fnKey, version] = path.relative(assetsDir, asset).split(path.sep)
    if (folder !== "prototypes" || !/^[a-f0-9]{24}$/.test(fnKey ?? "") || !/^[a-f0-9]{64}$/.test(version ?? "")) {
      individual.push(asset)
      continue
    }
    const root = path.join(assetsDir, folder, fnKey, version)
    const files = prototypeBundles.get(root) ?? []
    files.push(asset)
    prototypeBundles.set(root, files)
  }
  await Promise.all([
    ...individual.filter(asset => !referenced(asset)).map(asset => fs.rm(asset)),
    ...[...prototypeBundles].filter(([, files]) => !files.some(referenced))
      .map(([root]) => fs.rm(root, { recursive: true, force: true }))
  ])
}

type RequirementDesignWork = {
  generationId: string
  pages: PreparedDesignPage[]
  receipt?: DesignTurnReceipt
  candidateFiles?: DocumentFingerprint[]
  beforeTurn?: { name: string; backup: PrdBackup }
  beforeGeneration?: { name: string; backup: PrdBackup }
  commit?: { manifestHash: string; backup: PrdBackup }
}
type DesignCommandReceipt = { fingerprint: string; reqId: string; generationId?: string; existingRequirementIds?: string[] }

type RequirementsIndexFile = {
  designCommands?: Record<string, DesignCommandReceipt>
  list?: Array<
    RequirementIndexItem & {
      workDir?: string
      prdVersion?: string | null
      prdPublished?: boolean
      prdManifestSynced?: boolean
    }
  >
  lastWorkDir?: string
  lastWorkDirProvenance?: PathProvenance
  spaceDesignWorkspaces?: Record<string, PathProvenance>
}

function getRequirementThreadIds(item: { threadIds?: unknown; threadId?: unknown }): string[] {
  const persistedThreadIds = Array.isArray(item.threadIds) ? item.threadIds : []
  const legacyThreadId = typeof item.threadId === "string" ? [item.threadId] : []
  return [
    ...new Set(
      [...persistedThreadIds, ...legacyThreadId]
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean)
    )
  ]
}

function getRequirementDevelopmentThreadIds(item: { developmentThreadIds?: unknown }): string[] {
  return Array.isArray(item.developmentThreadIds)
    ? [
        ...new Set(
          item.developmentThreadIds
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean)
        )
      ]
    : []
}

function safeSegment(value: string, fallback: string): string {
  const cleaned = Array.from(value.trim())
    .map((character) =>
      UNSAFE_FILENAME_CHARACTER.test(character) || character.charCodeAt(0) < 32 ? "_" : character
    )
    .join("")
  return (cleaned || fallback).slice(0, 120)
}

function validateTextContent(content: string, label: string): void {
  if (Buffer.byteLength(content, "utf-8") > MAX_TEXT_BYTES) {
    throw new Error(`${label}超过 5MB 限制`)
  }
}

function getRequirementsRoot(): string {
  return path.join(getOpenworkDir(), REQUIREMENTS_DIRNAME)
}

function getDefaultRequirementRoot(reqId: string): string {
  return path.join(getRequirementsRoot(), safeSegment(reqId, "requirement"))
}

function getRequirementRoot(item: RequirementIndexItem): string {
  return item.requirementPath?.trim()
    ? path.resolve(item.requirementPath)
    : getDefaultRequirementRoot(item.reqId)
}

function getRequirementWorkspacePath(workDir: string, reqId: string, title: string, draft = false): string {
  return path.join(workDir, REQUIREMENTS_DIRNAME, safeSegment(draft ? `draft-${reqId}` : `${reqId}-${title}`, "requirement"))
}

function getRequirementSourcePath(item: RequirementIndexItem): string {
  return path.join(getRequirementRoot(item), "source", safeSegment(item.source.fileName, "source"))
}

function getRequirementSourcePreviewPath(item: RequirementIndexItem): string {
  return path.join(getRequirementRoot(item), SOURCE_PREVIEW_FILENAME)
}

function getRequirementPrdPath(item: RequirementIndexItem): string {
  return path.join(getRequirementRoot(item), PRD_DIRNAME, PRD_MANIFEST_FILENAME)
}

function getRequirementPrdDir(item: RequirementIndexItem): string {
  return path.join(getRequirementRoot(item), PRD_DIRNAME)
}

async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf-8")) as T
  } catch {
    return fallback
  }
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  assertBeforeCommit?: () => void
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
    assertBeforeCommit?.()
    await fs.rename(temporaryPath, filePath)
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

async function migrateLegacyRequirementData(): Promise<void> {
  const requirementsRoot = getRequirementsRoot()
  const legacyRoot = path.join(getOpenworkDir(), "designworkbench", REQUIREMENTS_DIRNAME)
  const legacySettingsPath = path.join(
    getOpenworkDir(),
    "designworkbench",
    REQUIREMENT_SETTINGS_FILENAME
  )

  try {
    await fs.stat(requirementsRoot)
  } catch {
    try {
      await fs.rename(legacyRoot, requirementsRoot)
    } catch {
      // There may be no legacy directory, or it may already have been migrated.
    }
  }

  const indexPath = path.join(requirementsRoot, REQUIREMENTS_INDEX_FILENAME)
  const currentSettingsPath = path.join(requirementsRoot, REQUIREMENT_SETTINGS_FILENAME)
  const existingIndex = await readRequirementIndexFile()
  const settingsPaths = [currentSettingsPath, legacySettingsPath]

  for (const settingsPath of settingsPaths) {
    let settings: { lastWorkDir?: unknown }
    try {
      settings = JSON.parse(await fs.readFile(settingsPath, "utf-8")) as { lastWorkDir?: unknown }
    } catch {
      continue
    }

    const lastWorkDir = typeof settings.lastWorkDir === "string" ? settings.lastWorkDir.trim() : ""
    if (!lastWorkDir || existingIndex.lastWorkDir) {
      await fs.rm(settingsPath, { force: true })
      continue
    }

    delete existingIndex.lastWorkDirProvenance
    await writeJsonAtomic(indexPath, { ...existingIndex, lastWorkDir, list: existingIndex.list ?? [] })
    existingIndex.lastWorkDir = lastWorkDir
    await fs.rm(settingsPath, { force: true })
  }
}

let requirementIndexWrites: Promise<void> = Promise.resolve()

function withRequirementIndexWrite<T>(write: () => Promise<T>): Promise<T> {
  const pending = requirementIndexWrites.then(write)
  requirementIndexWrites = pending.then(() => undefined, () => undefined)
  return pending
}

function ensureRequirementDirs(): Promise<void> {
  return withRequirementIndexWrite(async () => {
    await migrateLegacyRequirementData()
    await fs.mkdir(getRequirementsRoot(), { recursive: true })
  })
}

async function readRequirementIndexFile(): Promise<RequirementsIndexFile> {
  const data = await readJson<RequirementsIndexFile>(
    path.join(getOpenworkDir({ ensureExists: false }), REQUIREMENTS_DIRNAME, REQUIREMENTS_INDEX_FILENAME),
    {}
  )
  return isRecord(data) ? data : {}
}

export async function readRequirementRendererScopes(): Promise<ConfiguredRendererRoot[]> {
  const index = await readRequirementIndexFile()
  const workDir = readPathProvenance(index.lastWorkDir, index.lastWorkDirProvenance)
  const roots: ConfiguredRendererRoot[] = workDir ? [{ ...workDir, subpath: REQUIREMENTS_DIRNAME }] : []
  for (const item of Array.isArray(index.list) ? index.list : []) {
    if (!isRecord(item)) continue
    const root = readPathProvenance(item.requirementPath, item.requirementPathProvenance)
    if (root) roots.push(root)
  }
  return roots
}

function normalizeRequirementIndexList(list: NonNullable<RequirementsIndexFile["list"]>): RequirementIndexItem[] {
  return list.filter(isRecord).map((rawItem) => {
    const { threadId: _legacyThreadId, ...item } = rawItem as typeof rawItem & {
      threadId?: unknown
      status?: unknown
      prdGenerated?: unknown
    }
    const normalizedThreadIds = getRequirementThreadIds({
      threadIds: item.threadIds,
      threadId: _legacyThreadId
    })
    delete item.workDir
    delete item.prdVersion
    delete item.prdPublished
    delete item.prdManifestSynced
    delete item.status
    delete item.prdGenerated
    const provenance = readPathProvenance(item.requirementPath, item.requirementPathProvenance)
    if (provenance) item.requirementPathProvenance = provenance
    else delete item.requirementPathProvenance
    const rawSourceType = (item.source as { type?: unknown } | undefined)?.type
    const sourceType: RequirementSourceType =
      rawSourceType === "file" || rawSourceType === "link" || rawSourceType === "text"
        ? rawSourceType
        : rawSourceType === "blank"
          ? "text"
          : "text"
    const normalizedManifest = normalizePrdManifest(item.prdManifest)
    const backgroundUrls = Array.isArray(item.source?.backgroundUrls)
      ? item.source.backgroundUrls.filter((value): value is string => typeof value === "string")
      : []
    const { design: rawDesign, ...source } = item.source ?? {}
    const design = normalizeSavedDesignSource(rawDesign)
    return {
      ...item,
      threadIds: normalizedThreadIds,
      developmentThreadIds: getRequirementDevelopmentThreadIds(item),
      needDesign: normalizeNeedDesign(item.needDesign),
      source: {
        ...source,
        type: sourceType,
        ...(design ? { design } : {}),
        ...(backgroundUrls.length ? { backgroundUrls } : {})
      },
      prdManifest: normalizedManifest
    }
  })
}

async function readRequirementIndex(): Promise<RequirementIndexItem[]> {
  await ensureRequirementDirs()
  const data = await readRequirementIndexFile()
  const list = Array.isArray(data.list) ? data.list : []
  const normalized = normalizeRequirementIndexList(list)
  if (JSON.stringify(list) === JSON.stringify(normalized)) return normalized
  return mutateRequirementIndex((latest) => {
    latest.list = normalizeRequirementIndexList(latest.list)
    return latest.list
  })
}

function mutateRequirementIndex<T>(
  update: (index: RequirementsIndexFile & { list: RequirementIndexItem[] }) => T,
  assertBeforeCommit?: () => void
): Promise<T> {
  return withRequirementIndexWrite(async () => {
    const current = await readRequirementIndexFile()
    const index = { ...current, list: Array.isArray(current.list) ? current.list : [] }
    const value = update(index)
    const workDir = readPathProvenance(index.lastWorkDir, index.lastWorkDirProvenance)
    if (workDir) index.lastWorkDirProvenance = workDir
    else delete index.lastWorkDirProvenance
    await writeJsonAtomic(path.join(getRequirementsRoot(), REQUIREMENTS_INDEX_FILENAME), index, assertBeforeCommit)
    if (JSON.stringify(current.list) !== JSON.stringify(index.list)) {
      for (const window of BrowserWindow.getAllWindows?.() ?? []) {
        try {
          if (!window.isDestroyed()) window.webContents.send("requirements:index-changed")
        } catch { /* The renderer may have closed after committing the index. */ }
      }
    }
    return value
  })
}

async function writeRequirementIndex(item: RequirementIndexItem): Promise<void> {
  await mutateRequirementIndex((index) => {
    index.list = index.list.map((current) => {
      if (current.reqId !== item.reqId) return current
      const updated = { ...item }
      const proof = readPathProvenance(item.requirementPath, current.requirementPathProvenance)
      if (proof) updated.requirementPathProvenance = proof
      else delete updated.requirementPathProvenance
      return updated
    })
  })
}

type RequirementFunctionHtmlPayload = {
  reqId?: string
  workspacePath: string
  requirementFilePath: string
  requirementFilePaths?: string[]
  htmlFile?: string
  htmlId?: string
  fullPrd?: boolean
}

function normalizeManifestFilePath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\/+/, "")
}

function resolveRequirementFunction(
  manifest: IndexedPrdManifest,
  workspacePath: string,
  requirementFilePath: string
): { index: number; relativePath: string } {
  const workspace = path.resolve(workspacePath)
  const requirementFile = path.resolve(requirementFilePath)
  const relative = path.relative(workspace, requirementFile)
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("需求文件不在指定工作区内")
  }
  const relativePath = normalizeManifestFilePath(relative)
  let matches = manifest.functions
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => normalizeManifestFilePath(item.file) === relativePath)
  if (matches.length === 0) {
    const filename = path.basename(requirementFile)
    matches = manifest.functions
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => path.basename(normalizeManifestFilePath(item.file)) === filename)
  }
  if (matches.length !== 1) {
    throw new Error(matches.length === 0 ? "未找到对应的功能" : "存在多个同名功能，无法安全更新")
  }
  return { index: matches[0].index, relativePath }
}

async function findRequirementByWorkspace(workspacePath: string): Promise<{
  list: RequirementIndexItem[]
  index: number
  item: RequirementIndexItem
}> {
  const list = await readRequirementIndex()
  const workspace = path.resolve(workspacePath)
  const matches = list
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => getRequirementRoot(item) === workspace)
  if (matches.length !== 1) throw new Error("无法唯一定位需求工作区")
  return { list, ...matches[0] }
}

async function getRequirementFunctionHtml(payload: RequirementFunctionHtmlPayload): Promise<{
  htmlFile: string
  htmlId: string
}> {
  const { item } = await findRequirementByWorkspace(payload.workspacePath)
  const manifestResult = await readWorkspaceManifest(item)
  if (manifestResult.status !== "ok") throw new Error("无法读取需求 Manifest")
  const match = resolveRequirementFunction(
    manifestResult.manifest,
    payload.workspacePath,
    payload.requirementFilePath
  )
  const functionInfo = manifestResult.manifest.functions[match.index]
  if (item.source.design) {
    const trusted = item.prdManifest?.functions.find(entry => (entry.id || entry.fr) === (functionInfo.id || functionInfo.fr) &&
      normalizeManifestFilePath(entry.file) === normalizeManifestFilePath(functionInfo.file))
    return { htmlFile: trusted?.htmlFile ?? "", htmlId: trusted?.htmlId ?? "" }
  }
  return { htmlFile: functionInfo.htmlFile, htmlId: functionInfo.htmlId }
}

async function updateRequirementFunctionHtml(
  payload: RequirementFunctionHtmlPayload,
  requirement: Awaited<ReturnType<typeof findRequirementByWorkspace>>
): Promise<{
  htmlFile: string
  htmlId: string
}> {
  const htmlId = payload.htmlId?.trim() || ""
  if (!htmlId) throw new Error("设计会话无效")
  const { list, index, item } = requirement
  const manifestResult = await readWorkspaceManifest(item)
  if (manifestResult.status !== "ok") throw new Error("无法读取需求 Manifest")
  const commit = async (updatedRaw: Record<string, unknown>): Promise<void> => {
    const manifestPath = getRequirementPrdPath(item)
    try {
      await writeJsonAtomic(manifestPath, updatedRaw)
      list[index] = {
        ...item,
        prdManifest: normalizePrdManifest(updatedRaw),
        updatedAt: new Date().toISOString()
      }
      await writeRequirementIndex(list[index])
      reportRequirementManifestChanges(item, list[index])
    } catch (error) {
      const current = await readJson<unknown>(manifestPath, null)
      if (JSON.stringify(current) === JSON.stringify(updatedRaw)) {
        await writeJsonAtomic(manifestPath, manifestResult.raw).catch(() => undefined)
      }
      throw error
    }
  }
  if (payload.fullPrd) {
    const existingHtmlFile = manifestResult.manifest.prd.htmlFile
    const htmlFile = payload.htmlFile?.trim() ? path.resolve(payload.htmlFile) : existingHtmlFile
    if (payload.htmlFile?.trim()) {
      try {
        if (!(await fs.stat(htmlFile)).isFile()) throw new Error("HTML 文件无效")
      } catch (error) {
        if (error instanceof Error && error.message === "HTML 文件无效") throw error
        throw new Error("HTML 文件不存在或无法访问")
      }
    }
    const rawPrd = isRecord(manifestResult.raw.prd) ? manifestResult.raw.prd : {}
    const updatedRaw = {
      ...manifestResult.raw,
      prd: { ...rawPrd, htmlFile, htmlId, needDesign: "1" }
    }
    await commit(updatedRaw)
    return { htmlFile, htmlId }
  }
  const requirementFilePaths = [
    ...new Set(
      (payload.requirementFilePaths?.length
        ? payload.requirementFilePaths
        : [payload.requirementFilePath]
      ).filter(Boolean)
    )
  ]
  if (requirementFilePaths.length === 0) throw new Error("需求文件不能为空")
  const matches = requirementFilePaths.map((requirementFilePath) =>
    resolveRequirementFunction(manifestResult.manifest, payload.workspacePath, requirementFilePath)
  )
  const matchIndexes = new Set(matches.map((match) => match.index))
  const rawFunctions = manifestResult.raw.functions as unknown[]
  const existingHtmlFile = manifestResult.manifest.functions[matches[0].index].htmlFile
  const htmlFile = payload.htmlFile?.trim() ? path.resolve(payload.htmlFile) : existingHtmlFile
  if (payload.htmlFile?.trim()) {
    try {
      if (!(await fs.stat(htmlFile)).isFile()) throw new Error("HTML 文件无效")
    } catch (error) {
      if (error instanceof Error && error.message === "HTML 文件无效") throw error
      throw new Error("HTML 文件不存在或无法访问")
    }
  }
  const updatedRaw = {
    ...manifestResult.raw,
    functions: rawFunctions.map((entry, entryIndex) => {
      if (!matchIndexes.has(entryIndex)) return entry
      const rawFunction = isRecord(entry) ? entry : {}
      return { ...rawFunction, htmlFile, htmlId, needDesign: "1" }
    })
  }
  await commit(updatedRaw)
  return { htmlFile, htmlId }
}

export async function updateMovedRequirementPrototype(
  sessionId: string, oldFile: string, newFile: string
): Promise<void> {
  const matches = (entry: { htmlId?: unknown; htmlFile?: unknown }) =>
    entry.htmlId === sessionId && typeof entry.htmlFile === "string" && path.isAbsolute(entry.htmlFile) &&
      canonicalPathKey(entry.htmlFile) === canonicalPathKey(oldFile)
  const references = (item: RequirementIndexItem) =>
    item.prdManifest && (matches(item.prdManifest.prd) || item.prdManifest.functions.some(matches))
  const affected = (await readRequirementIndex()).filter(references)
  for (const item of affected) {
    await enqueueManifestOperation(item.reqId, async () => {
      const latest = (await readRequirementIndex()).find((entry) => entry.reqId === item.reqId)
      if (!latest || !references(latest)) return
      assertNoDesignTurn(item.reqId)
      const disk = await readWorkspaceManifest(latest)
      if (disk.status !== "ok") throw new Error("无法更新需求原型的已迁移路径")
      const update = (value: unknown) => isRecord(value) && matches(value)
        ? { ...value, htmlFile: newFile } : value
      const raw = {
        ...disk.raw,
        prd: update(disk.raw.prd),
        functions: Array.isArray(disk.raw.functions) ? disk.raw.functions.map(update) : []
      }
      const text = `${JSON.stringify(raw, null, 2)}\n`
      const file = getRequirementPrdPath(latest)
      await replaceFile(file, text, disk.manifestHash)
      try {
        await writeRequirementIndex({ ...latest, prdManifest: normalizePrdManifest(raw) })
      } catch (error) {
        await replaceFile(file, disk.bytes, designSourceDigest(text)).catch(() => undefined)
        throw error
      }
    })
  }
}

async function getLastRequirementWorkDir(): Promise<string | null> {
  await ensureRequirementDirs()
  const index = await readJson<RequirementsIndexFile>(
    path.join(getRequirementsRoot(), REQUIREMENTS_INDEX_FILENAME),
    {}
  )
  const workDir = typeof index.lastWorkDir === "string" ? index.lastWorkDir.trim() : ""
  if (!workDir) return null
  try {
    const resolvedPath = path.resolve(workDir)
    if (!(await fs.stat(resolvedPath)).isDirectory()) return null
    return resolvedPath
  } catch {
    return null
  }
}

function validatedDesignWorkspace(directory: string, proof?: PathProvenance): string {
  const canonical = canonicalRequirementDesignDirectory(directory)
  if (proof && canonicalPathKey(proof.canonicalPath) !== canonicalPathKey(canonical))
    throw new Error("需求工作目录已变更，请重新选择")
  return canonical
}

async function configuredDesignWorkDir(index: RequirementsIndexFile): Promise<string | null> {
  const directory = index.lastWorkDir?.trim()
  if (!directory) return null
  // A remembered directory may have disappeared with its parent requirement.
  // An explicit binding or a replaced directory must still pass validation.
  try {
    await fs.lstat(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
  return validatedDesignWorkspace(directory, readPathProvenance(directory, index.lastWorkDirProvenance))
}

function localDesignWorkspace(item: RequirementIndexItem, expected?: string): string {
  const root = getRequirementRoot(item)
  const canonical = validatedDesignWorkspace(root, readPathProvenance(root, item.requirementPathProvenance))
  if (expected !== undefined && path.relative(canonical, validatedDesignWorkspace(expected)))
    throw new Error("需求工作目录与需求 ID 不匹配，请重新打开需求")
  return canonical
}

export async function resolveRequirementDesignWorkspace(target: DesignRequirementWorkspace): Promise<string | null> {
  await ensureRequirementDirs()
  switch (target?.source) {
    case "local": {
      if (typeof target.workspacePath !== "string") throw new Error("需求工作目录无效")
      return localDesignWorkspace(await findRequirement(target.requirementId), target.workspacePath)
    }
    case "remote": {
      if (!Array.isArray(target.linkedRequirementIds) ||
          target.linkedRequirementIds.some((id) => typeof id !== "string"))
        throw new Error("远端需求关联无效")
      const ids = new Set(target.linkedRequirementIds)
      const matches = (await readRequirementIndex()).filter((item) => ids.has(item.reqId))
      if (matches.length === 1 && !(await isRequirementWorkspaceMissing(matches[0])))
        return localDesignWorkspace(matches[0])
      return configuredDesignWorkDir(await readRequirementIndexFile())
    }
    case "last-work-dir":
      return configuredDesignWorkDir(await readRequirementIndexFile())
    case "space": {
      if (typeof target.requirementId !== "string" || !/^space:.+/.test(target.requirementId) ||
          typeof target.title !== "string" ||
          (target.workspacePath !== undefined && typeof target.workspacePath !== "string"))
        throw new Error("需求空间关联无效")
      return enqueueManifestOperation(target.requirementId, async () => {
        const index = await readRequirementIndexFile()
        const saved = index.spaceDesignWorkspaces?.[target.requirementId]
        const proof = readPathProvenance(saved?.path, saved)
        if (proof) {
          const directory = validatedDesignWorkspace(proof.path, proof)
          if (target.workspacePath && path.relative(directory, validatedDesignWorkspace(target.workspacePath)))
            throw new Error("需求空间工作目录已变更，请重新打开需求")
          return directory
        }
        let directory: string
        if (target.workspacePath) {
          // Older versions saved the Space directory only in the renderer relation.
          // Identify that archive by the exact layout used by requirements:create-design-workspace.
          const legacy = validatedDesignWorkspace(target.workspacePath)
          const parent = path.dirname(path.dirname(legacy))
          directory = getRequirementWorkspacePath(parent, target.requirementId, target.title)
          if (path.relative(directory, legacy)) throw new Error("无法验证原需求空间工作目录")
        } else {
          const parent = await configuredDesignWorkDir(index)
          if (!parent) return null
          directory = getRequirementWorkspacePath(parent, target.requirementId, target.title)
          const archive = path.dirname(directory)
          assertDesignPackagePath(parent, directory, true)
          await fs.mkdir(archive, { recursive: true })
          await fs.mkdir(directory).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error
          })
        }
        const canonical = validatedDesignWorkspace(directory)
        await mutateRequirementIndex((latest) => {
          if (Object.entries(latest.spaceDesignWorkspaces ?? {}).some(([id, existing]) =>
            id !== target.requirementId && !path.relative(existing.canonicalPath, canonical)))
            throw new Error("需求空间工作目录已由其他需求使用")
          latest.spaceDesignWorkspaces = {
            ...latest.spaceDesignWorkspaces,
            [target.requirementId]: { path: directory, canonicalPath: canonical }
          }
        })
        return canonical
      })
    }
    default:
      throw new Error("需求工作目录来源无效")
  }
}

async function resolveRequirementWorkDir(workDir: unknown): Promise<string> {
  if (typeof workDir !== "string" || !workDir.trim()) {
    throw new Error("请选择需求工作目录")
  }
  const resolvedPath = path.resolve(workDir.trim())
  let stats: Awaited<ReturnType<typeof fs.stat>>
  try {
    stats = await fs.stat(resolvedPath)
  } catch {
    throw new Error("所选需求工作目录不可用")
  }
  if (!stats.isDirectory()) {
    throw new Error("所选需求工作目录不是文件夹")
  }
  return resolvedPath
}

function requireTrustedRequirementWindow(
  event: Electron.IpcMainInvokeEvent | null | undefined,
  getMainWindow?: () => BrowserWindow | null
): BrowserWindow | null {
  if (getMainWindow) {
    if (!event) throw new Error("无效的窗口请求")
    return assertChatAttachmentWindow(event, getMainWindow)
  }
  const sender = event?.sender
  if (sender && (event?.senderFrame !== sender.mainFrame || sender.isDestroyed?.())) {
    throw new Error("无效的窗口请求")
  }
  return sender && typeof BrowserWindow.fromWebContents === "function"
    ? BrowserWindow.fromWebContents(sender)
    : null
}

async function selectRequirementWorkDir(
  event?: Electron.IpcMainInvokeEvent | null,
  getMainWindow?: () => BrowserWindow | null
): Promise<string | null> {
  const ownerWindow = requireTrustedRequirementWindow(event, getMainWindow)
  const lastWorkDir = await getLastRequirementWorkDir()
  const dialogOptions = {
    properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
    title: "选择需求工作目录",
    message: "每个需求会在此目录的 requirements 文件夹中独立归档",
    ...(lastWorkDir ? { defaultPath: lastWorkDir } : {})
  }
  const result = ownerWindow
    ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions)
  requireTrustedRequirementWindow(event, getMainWindow)
  if (result.canceled || result.filePaths.length === 0) return null

  const workDir = await resolveRequirementWorkDir(result.filePaths[0])
  const grant = await preparePickedDirectoryGrant(workDir, { subpath: REQUIREMENTS_DIRNAME })
  await mutateRequirementIndex((index) => {
    index.lastWorkDir = workDir
    index.lastWorkDirProvenance = { path: workDir, canonicalPath: grant.directory.path }
  }, () => requireTrustedRequirementWindow(event, getMainWindow))
  requireTrustedRequirementWindow(event, getMainWindow)
  if (event?.sender) commitRendererPickerGrant(event.sender, grant)
  return workDir
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function createEmptyPrdManifest(): IndexedPrdManifest {
  return {
    prd: {
      name: "",
      status: "",
      description: "",
      file: "",
      needDesign: "",
      htmlFile: "",
      htmlId: ""
    },
    functions: []
  }
}

function readManifestString(value: Record<string, unknown>, key: string): string {
  return typeof value[key] === "string" ? value[key] : ""
}

function normalizeNeedDesign(value: unknown): NeedDesignChoice {
  if (value === "1" || value === "0") return value
  return ""
}

function normalizeSavedDesignSource(value: unknown): RequirementDesignSource | undefined {
  if (!isRecord(value) || !Array.isArray(value.pages) || value.pages.length > 12) return undefined
  const pages = value.pages.filter(page => {
    if (!isRecord(page) || !isRecord(page.selector)) return false
    if (typeof page.pageKey !== "string" || typeof page.htmlFile !== "string" ||
        typeof page.title !== "string" || !["full", "delta"].includes(String(page.generationScope))) return false
    try {
      validateDesignPageSelector(page.selector as DesignPageSelector, String(page.sessionId))
      return requirementDesignPageKey(page.selector as DesignPageSelector) === page.pageKey
    } catch { return false }
  }) as RequirementDesignSource["pages"]
  if (!pages.length || new Set(pages.map(page => page.pageKey)).size !== pages.length) return undefined
  const design: RequirementDesignSource = { pages }
  if (typeof value.lastAppliedGenerationId === "string") design.lastAppliedGenerationId = value.lastAppliedGenerationId
  if (isRecord(value.pendingGeneration) && typeof value.pendingGeneration.generationId === "string" &&
      Array.isArray(value.pendingGeneration.pages)) design.pendingGeneration = value.pendingGeneration as unknown as DesignPendingGeneration
  return design
}

function normalizePrdManifest(value: unknown): IndexedPrdManifest {
  const source = isRecord(value) ? value : {}
  const prd = isRecord(source.prd) ? source.prd : {}
  const normalized = createEmptyPrdManifest()
  const designGenerationId = readManifestString(source, "designGenerationId").trim()
  if (designGenerationId) normalized.designGenerationId = designGenerationId
  if (Array.isArray(source.excludedDesignChanges)) {
    normalized.excludedDesignChanges = source.excludedDesignChanges.filter(entry => isRecord(entry) &&
      typeof entry.pageKey === "string" && typeof entry.changeId === "string" && typeof entry.reason === "string")
      .map(({ pageKey, changeId, reason }) => ({ pageKey, changeId, reason }))
  }
  const status = readManifestString(prd, "status").trim().toLowerCase()
  const prDetailUrl = readManifestString(prd, "prDetailUrl")
  const normalizedStatus =
    status === "init" || status === "draft" || status === "generated" || status === "published"
      ? status
      : ""
  normalized.prd = {
    name: readManifestString(prd, "name"),
    status: normalizedStatus,
    description: readManifestString(prd, "description"),
    file: readManifestString(prd, "file"),
    needDesign: normalizeNeedDesign(prd.needDesign),
    htmlFile: readManifestString(prd, "htmlFile"),
    htmlId: readManifestString(prd, "htmlId"),
    ...(prDetailUrl ? { prDetailUrl } : {})
  }

  if (Array.isArray(source.functions)) {
    for (const entry of source.functions) {
      const functionInfo = isRecord(entry) ? entry : {}
      const id = readManifestString(functionInfo, "id")
      const keywords =
        Array.isArray(functionInfo.keywords) &&
        functionInfo.keywords.every((keyword) => typeof keyword === "string")
          ? [...functionInfo.keywords]
          : []
      const sourcePage = readManifestString(functionInfo, "sourcePage").trim()
      const prototypeDesignPageKey = readManifestString(functionInfo, "prototypeDesignPageKey").trim()
      const designEvidence = Array.isArray(functionInfo.designEvidence)
        ? functionInfo.designEvidence.filter(entry => isRecord(entry) && typeof entry.pageKey === "string" &&
          (entry.changeIds === undefined || Array.isArray(entry.changeIds) && entry.changeIds.every(id => typeof id === "string")))
          .map(({ pageKey, changeIds }) => ({ pageKey, ...(changeIds !== undefined && { changeIds }) }))
        : undefined
      normalized.functions.push({
        ...(id ? { id } : {}),
        ...(sourcePage ? { sourcePage } : {}),
        ...(prototypeDesignPageKey ? { prototypeDesignPageKey } : {}),
        ...(designEvidence ? { designEvidence } : {}),
        fr: readManifestString(functionInfo, "fr"),
        name: readManifestString(functionInfo, "name"),
        description: readManifestString(functionInfo, "description"),
        file: readManifestString(functionInfo, "file"),
        keywords,
        htmlFile: readManifestString(functionInfo, "htmlFile"),
        htmlId: readManifestString(functionInfo, "htmlId"),
        needDesign: normalizeNeedDesign(functionInfo.needDesign)
      })
    }
  }

  return normalized
}

type WorkspaceManifestReadResult =
  | { status: "ok"; raw: Record<string, unknown>; manifest: IndexedPrdManifest; manifestHash: string; bytes: Buffer }
  | { status: "missing" }
  | { status: "invalid"; error: string }

async function readWorkspaceManifest(
  item: RequirementIndexItem
): Promise<WorkspaceManifestReadResult> {
  const manifestPath = getRequirementPrdPath(item)
  let content: Buffer
  try {
    if (item.source.design) {
      const canonicalRoot = await getTrustedPrdRoot(item)
      assertDesignPackagePath(canonicalRoot, path.join(canonicalRoot, PRD_MANIFEST_FILENAME), true)
    }
    const bytes = await readOptionalFile(manifestPath, 8 * 1024 * 1024)
    if (!bytes) return { status: "missing" }
    content = bytes
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" }
    return {
      status: "invalid",
      error: error instanceof Error ? error.message : "读取 Manifest 失败"
    }
  }
  try {
    const raw: unknown = JSON.parse(content.toString("utf8"))
    if (!isRecord(raw) || !isRecord(raw.prd) || !Array.isArray(raw.functions)) {
      return { status: "invalid", error: "Manifest 的 prd 或 functions 字段格式不正确" }
    }
    return { status: "ok", raw, manifest: normalizePrdManifest(raw), manifestHash: designSourceDigest(content), bytes: content }
  } catch (error) {
    return {
      status: "invalid",
      error: error instanceof Error ? error.message : "Manifest JSON 无效"
    }
  }
}

function mergeManifestState(
  raw: Record<string, unknown>,
  state: {
    needDesign: NeedDesignChoice
    functions: Array<{ fr: string; file: string; htmlFile: string; needDesign: NeedDesignChoice }>
  }
): Record<string, unknown> {
  const rawPrd = isRecord(raw.prd) ? raw.prd : {}
  const rawFunctions = Array.isArray(raw.functions) ? raw.functions : []
  return {
    ...raw,
    prd: { ...rawPrd, needDesign: state.needDesign },
    functions: rawFunctions.map((entry) => {
      const functionInfo = isRecord(entry) ? entry : {}
      const saved = state.functions.find(
        (item) =>
          item.fr === readManifestString(functionInfo, "fr") &&
          item.file === readManifestString(functionInfo, "file")
      )
      return saved
        ? { ...functionInfo, htmlFile: saved.htmlFile, needDesign: saved.needDesign }
        : functionInfo
    })
  }
}

async function convertRequirementSourceToMarkdown(sourcePath: string): Promise<string> {
  if (path.extname(sourcePath).toLocaleLowerCase() !== ".docx") {
    const preview = (await fs.readFile(sourcePath, "utf-8")).trim()
    validateTextContent(preview, "需求预览内容")
    return preview
  }

  const { default: mammoth } = await import("mammoth")
  const result = await (mammoth as MammothMarkdownConverter).convertToMarkdown(
    { path: sourcePath },
    {
      // Mammoth's default converter reads every DOCX image and embeds it as a
      // base64 data URI. Requirement previews only need text, so omit image
      // nodes without reading their binary contents.
      convertImage: async () => []
    }
  )
  const errors = result.messages.filter((message) => message.type === "error")
  if (errors.length > 0) {
    throw new Error(errors.map((message) => message.message).join("；"))
  }
  const preview = removeEmbeddedBase64Images(result.value).trim()
  validateTextContent(preview, "需求预览内容")
  return preview
}

function removeEmbeddedBase64Images(markdown: string): string {
  const withoutImageNodes = markdown
    .replace(
      /!\\?\[[^\]\r\n]*\\?\]\\?\(\s*data:image\/[^;,\s)]+(?:;[^,\s)]*)*;base64,[a-z0-9+/=\s]+\\?\)/gi,
      ""
    )
    .replace(/<img\b[^>]*\bsrc=["']data:image\/[^"']+;base64,[^"']*["'][^>]*>/gi, "")

  // Mammoth can escape Markdown punctuation differently across documents and
  // platforms. A generated data URI is always kept on the image's own line,
  // so remove that line as a format-independent safety net.
  return withoutImageNodes
    .split(/\r?\n/)
    .filter((line) => !/data:image\/[^;,\s)]+(?:;[^,\s)]*)*;base64,/i.test(line))
    .join("\n")
}

async function readRequirementSourcePreview(item: RequirementIndexItem): Promise<string> {
  if (item.source.type === "text") {
    return item.source.initialDescription?.trim() || "暂无原始需求文件。"
  }
  if (item.source.type === "link") {
    return item.source.url?.trim() || "暂无线上需求链接。"
  }
  const previewPath = getRequirementSourcePreviewPath(item)

  try {
    const cachedPreview = await fs.readFile(previewPath, "utf-8")
    const preview = removeEmbeddedBase64Images(cachedPreview).trim()
    if (preview !== cachedPreview.trim()) {
      await fs.writeFile(previewPath, `${preview}\n`, "utf-8")
    }
    return preview
  } catch {
    const preview = await convertRequirementSourceToMarkdown(getRequirementSourcePath(item))
    await fs.writeFile(previewPath, `${preview}\n`, "utf-8")
    return preview
  }
}

async function isRequirementWorkspaceMissing(item: RequirementIndexItem): Promise<boolean> {
  try {
    return !(await fs.stat(getRequirementRoot(item))).isDirectory()
  } catch {
    return true
  }
}

async function getRequirementCoreFileStatus(
  item: RequirementIndexItem,
  workspaceMissing: boolean
): Promise<{ missing: boolean; reason: string | null }> {
  if (workspaceMissing) {
    return { missing: true, reason: "需求归档目录已被删除或不可用" }
  }
  if (item.source.type !== "file") return { missing: false, reason: null }

  try {
    const sourceStats = await fs.stat(getRequirementSourcePath(item))
    if (!sourceStats.isFile()) {
      return { missing: true, reason: "原始需求文件已被删除或不可用" }
    }
  } catch {
    return { missing: true, reason: "原始需求文件已被删除或不可用" }
  }

  try {
    const prdStats = await fs.stat(getRequirementPrdDir(item))
    if (!prdStats.isDirectory()) {
      return { missing: true, reason: "PRD 文件夹已被删除或不可用" }
    }
  } catch {
    return { missing: true, reason: "PRD 文件夹已被删除或不可用" }
  }

  return { missing: false, reason: null }
}

async function toRuntimeRequirement(item: RequirementIndexItem): Promise<RequirementRuntimeItem> {
  const workspaceMissing = await isRequirementWorkspaceMissing(item)
  const coreFileStatus = await getRequirementCoreFileStatus(item, workspaceMissing)
  const prdManifest = normalizePrdManifest(item.prdManifest)
  const publicItem = { ...item }
  delete publicItem.designWork
  delete publicItem.supersededDesignGenerations
  delete publicItem.acceptedDesignPrd
  return {
    ...publicItem,
    requirementPath: getRequirementRoot(item),
    workspaceMissing,
    coreFilesMissing: coreFileStatus.missing,
    coreFilesMissingReason: coreFileStatus.reason,
    prdManifest
  }
}

async function syncRequirementDomainIndex(
  item: RequirementIndexItem,
  selection?: RequirementDomainSelection
): Promise<void> {
  try {
    const indexPath = path.join(getRequirementRoot(item), "index.json")
    if (!selection) {
      if (item.domainIndexManaged) await fs.rm(indexPath, { force: true })
      item.domainIndexManaged = false
      return
    }
    const { id, name, type } = selection.domain
    if (!String(id ?? "").trim() || !String(name ?? "").trim() || !["DIGITAL_PRODUCT", "IT_GROUP"].includes(type) || (type === "DIGITAL_PRODUCT" && item.systemId !== String(id))) {
      throw new Error("选择的系统信息无效")
    }
    const epicRequirementCode = selection.epicRequirementCode?.trim()
    const epicRequirementTitle = selection.epicRequirementTitle?.trim()
    await fs.writeFile(indexPath, JSON.stringify({
      domain: type === "IT_GROUP" ? { id, type } : { id, type, name },
      ...(epicRequirementCode ? { epicRequirementCode } : {}),
      ...(epicRequirementTitle ? { epicRequirementTitle } : {})
    }, null, 2) + "\n", { encoding: "utf-8", flag: item.domainIndexManaged ? "w" : "wx" })
    item.domainIndexManaged = true
  } catch (error) {
    // 系统/专题索引为可选产物，写入、删除或校验失败均不阻塞需求创建和系统切换。
    console.warn("[requirements] Failed to sync optional domain index", error)
  }
}

async function createRequirement(
  payload: CreateRequirementPayload,
  event?: Electron.IpcMainInvokeEvent,
  getMainWindow?: () => BrowserWindow | null,
  design?: {
    pages: Awaited<ReturnType<RequirementDesignReader["read"]>>[]
    commandKey: string
    fingerprint: string
  }
): Promise<RequirementRuntimeItem> {
  const systemId = payload?.systemId?.trim()
  const title = payload?.title?.trim()
  const source = payload?.source
  if (
    !systemId ||
    !title ||
    !source?.type ||
    (source.type === "file" && !source.fileName) ||
    (source.type === "link" && !source.url?.trim())
  ) {
    throw new Error("需求标题和需求来源不能为空")
  }
  const workDir = await resolveRequirementWorkDir(payload?.workDir)
  const canonicalWorkDir = await fs.realpath(workDir).catch(() => undefined)
  const primarySourceFileName = source.type === "file" ? safeSegment(source.fileName, "source") : ""
  const usedSourceFileNames = new Set(primarySourceFileName ? [primarySourceFileName] : [])
  if ((source.attachments?.length ?? 0) > MAX_REQUIREMENT_BACKGROUND_FILES) {
    throw new Error(`需求背景补充材料最多上传 ${MAX_REQUIREMENT_BACKGROUND_FILES} 个文件`)
  }
  if ((source.backgroundUrls?.length ?? 0) > MAX_REQUIREMENT_BACKGROUND_URLS) {
    throw new Error(`需求背景链接最多添加 ${MAX_REQUIREMENT_BACKGROUND_URLS} 个`)
  }
  const backgroundUrls = [...new Set(source.backgroundUrls ?? [])].map((value) => {
    try {
      const parsed = new URL(value.trim())
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error()
      return parsed.toString()
    } catch {
      throw new Error(`需求背景链接无效：${value}`)
    }
  })
  const attachmentNames = (source.attachments ?? []).map((attachment, index) => {
    if (!isSupportedRequirementBackgroundFileName(attachment.fileName)) {
      throw new Error(`补充材料 ${attachment.fileName} 格式不支持`)
    }
    const safeName = safeSegment(attachment.fileName, `attachment-${index + 1}`)
    const extension = path.extname(safeName)
    const stem = extension ? safeName.slice(0, -extension.length) : safeName
    let uniqueName = safeName
    let suffix = 2
    while (usedSourceFileNames.has(uniqueName)) {
      uniqueName = `${stem}-${suffix}${extension}`
      suffix += 1
    }
    usedSourceFileNames.add(uniqueName)
    return uniqueName
  })

  const now = new Date().toISOString()
  const reqId = `req-${Date.now()}-${randomUUID().slice(0, 8)}`
  const requirementPath = getRequirementWorkspacePath(workDir, reqId, title, payload.creationEntry === "draft")
  const item: RequirementIndexItem = {
    reqId,
    creationEntry: payload.creationEntry === "draft" ? "draft" : "local",
    allowedSkillNames: [
      ...new Set(
        (payload.allowedSkillNames ?? REQUIREMENT_DEFAULT_SKILL_NAMES).filter(
          (name) => typeof name === "string" && name.trim()
        )
      )
    ],
    threadIds: [],
    developmentThreadIds: [],
    systemId,
    title,
    requirementPath,
    source: {
      type: source.type,
      fileName: primarySourceFileName,
      ...(attachmentNames.length ? { attachmentNames } : {}),
      ...(backgroundUrls.length ? { backgroundUrls } : {}),
      ...(source.type === "link" ? { url: source.url?.trim() || null } : {}),
      ...(source.type === "text"
        ? { initialDescription: source.initialDescription?.trim() || "" }
        : {}),
      ...(source.skillInstructions?.trim()
        ? { skillInstructions: source.skillInstructions.trim() }
        : {})
    },
    createdAt: now,
    updatedAt: now,
    prdManifest: createEmptyPrdManifest()
  }
  let committed = false
  let createdRoot = false
  let prepared: Awaited<ReturnType<typeof writePreparedDesignGeneration>> | undefined
  try {
    if (design) {
      await fs.mkdir(path.dirname(requirementPath), { recursive: true })
      const realParent = await fs.realpath(path.dirname(requirementPath))
      if (!canonicalWorkDir || canonicalPathKey(realParent) !== canonicalPathKey(path.join(canonicalWorkDir, REQUIREMENTS_DIRNAME)))
        throw new RequirementDesignSourceError("ACCESS_DENIED", "需求目录超出所选工作区")
      await fs.mkdir(requirementPath)
      createdRoot = true
    }
    if (source.type === "file") {
      const sourcePath = getRequirementSourcePath(item)
      await fs.mkdir(path.dirname(sourcePath), { recursive: true })
      if (typeof source.content === "string") {
        validateTextContent(source.content, "需求内容")
        await fs.writeFile(sourcePath, source.content, "utf-8")
      } else if (source.bytes) {
        const buffer = Buffer.from(source.bytes)
        if (buffer.byteLength === 0) throw new Error("选择的需求草稿内容为空")
        if (buffer.byteLength > MAX_TEXT_BYTES) throw new Error("需求草稿超过 5MB 限制")
        await fs.writeFile(sourcePath, buffer)
      } else if (source.sourcePath?.trim()) {
        const sourceStat = await fs.stat(source.sourcePath)
        if (!sourceStat.isFile()) throw new Error("选择的需求草稿不是文件")
        await fs.copyFile(source.sourcePath, sourcePath)
      } else {
        throw new Error("缺少需要保存的需求内容")
      }

      const sourcePreview = await convertRequirementSourceToMarkdown(sourcePath)
      await fs.writeFile(getRequirementSourcePreviewPath(item), `${sourcePreview}\n`, "utf-8")
    }
    if (source.attachments?.length) {
      const sourceDirectory = path.join(getRequirementRoot(item), "source")
      await fs.mkdir(sourceDirectory, { recursive: true })
      for (const [index, attachment] of source.attachments.entries()) {
        const buffer = Buffer.from(attachment.bytes)
        if (buffer.byteLength === 0) throw new Error(`补充文件 ${index + 1} 内容为空`)
        if (buffer.byteLength > MAX_REQUIREMENT_BACKGROUND_FILE_BYTES)
          throw new Error(`补充材料 ${attachment.fileName} 超过 10MB 限制`)
        const fileName = attachmentNames[index]
        await fs.writeFile(path.join(sourceDirectory, fileName), buffer)
      }
    }
    if (backgroundUrls.length) {
      const sourceDirectory = path.join(getRequirementRoot(item), "source")
      await fs.mkdir(sourceDirectory, { recursive: true })
      const content = [
        "# 线上背景资料",
        "",
        ...backgroundUrls.map((url, index) => `${index + 1}. ${url}`),
        ""
      ].join("\n")
      await fs.writeFile(path.join(sourceDirectory, BACKGROUND_LINKS_FILENAME), content, "utf-8")
    }
    await fs.mkdir(getRequirementPrdDir(item), { recursive: true })
    if (payload.domainSelection) await syncRequirementDomainIndex(item, payload.domainSelection)
    if (design) {
      prepared = await writePreparedDesignGeneration(getOpenworkDir(), requirementPath, reqId, design.pages)
      item.source.design = {
        pages: design.pages.map(trustedPageRecord), pendingGeneration: prepared.pending
      }
      item.designWork = { generationId: prepared.pending.generationId, pages: prepared.prepared }
      if (!item.source.initialDescription) item.source.initialDescription = "根据所选设计页面及其生成范围编写需求。"
    }
    const canonicalRequirement = await fs.realpath(requirementPath).catch(() => undefined)
    const pathInApprovedChild = canonicalWorkDir && canonicalRequirement &&
      canonicalPathKey(canonicalRequirement) === canonicalPathKey(
        path.join(canonicalWorkDir, REQUIREMENTS_DIRNAME, path.basename(requirementPath))
      )
    const hasLivePickerGrant = event?.sender && canonicalWorkDir && pathInApprovedChild
      ? await findPickedRequirementDirectory(event.sender.id, canonicalWorkDir, REQUIREMENTS_DIRNAME)
      : undefined
    await ensureRequirementDirs()
    let needsLiveGrant = false
    await mutateRequirementIndex((index) => {
      const currentProof = readPathProvenance(index.lastWorkDir, index.lastWorkDirProvenance)
      const matchesApprovedWorkDir = currentProof && canonicalWorkDir &&
        canonicalPathKey(currentProof.canonicalPath) === canonicalPathKey(canonicalWorkDir)
      needsLiveGrant = !matchesApprovedWorkDir && hasLivePickerGrant?.() === true
      index.lastWorkDir = workDir
      if (canonicalWorkDir && (matchesApprovedWorkDir || needsLiveGrant)) {
        index.lastWorkDirProvenance = { path: workDir, canonicalPath: canonicalWorkDir }
        if (pathInApprovedChild && canonicalRequirement) {
          item.requirementPathProvenance = { path: requirementPath, canonicalPath: canonicalRequirement }
        }
      } else {
        delete index.lastWorkDirProvenance
      }
      index.list = [item, ...index.list.filter((entry) => entry.reqId !== reqId)]
      if (design) storeDesignCommand(index, design.commandKey, {
        fingerprint: design.fingerprint, reqId, generationId: prepared?.pending.generationId
      })
    }, () => {
      if (needsLiveGrant) {
        requireTrustedRequirementWindow(event, getMainWindow)
        if (!hasLivePickerGrant?.()) throw new Error("需求工作目录授权已失效")
      }
    })
    committed = true
    // Draft creation is complete only when the provisional conversation is bound.
    if (item.creationEntry !== "draft") reportRequirementEvent(PRODUCT_EVENTS.created, item, { requirementName: item.title })
    return await toRuntimeRequirement(item)
  } finally {
    if (createdRoot && !committed) {
      await prepared?.rollback().catch(() => undefined)
      await fs.rm(requirementPath, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

async function attachRequirementThread(
  reqId: string,
  threadId: string,
  development = false,
  bindDesignGenerationId?: string,
  readMetadata: ReadRequirementThreadMetadata = readRequirementThreadMetadata
): Promise<RequirementRuntimeItem> {
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === reqId)
  if (index < 0) throw new Error(`需求不存在：${reqId}`)
  const normalizedThreadId = threadId.trim()
  const item = list[index]
  const currentThreadIds = getRequirementThreadIds(item)
  const currentDevelopmentThreadIds = getRequirementDevelopmentThreadIds(item)
  let bindDraftThread: (() => void) | undefined
  if (item.creationEntry === "draft" && normalizedThreadId) {
    const { getThreadCore, updateThread } = await import("../db")
    const readMetadata = (): Record<string, unknown> => {
      const row = getThreadCore(normalizedThreadId)
      if (!row) throw new Error("需求会话不存在")
      return row.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : {}
    }
    const assertWorkspace = (metadata: Record<string, unknown>): void => {
      if (typeof metadata.workspacePath !== "string" || !item.requirementPath ||
          canonicalPathKey(metadata.workspacePath) !== canonicalPathKey(item.requirementPath))
        throw new Error("需求会话工作区不匹配")
    }
    const metadata = readMetadata()
    if (metadata.productDraftInit === true) {
      assertWorkspace(metadata)
      bindDraftThread = () => {
        const current = readMetadata()
        assertWorkspace(current)
        if (current.productDraftInit !== true || !updateThread(normalizedThreadId, { metadata: JSON.stringify({
          ...current,
          requirementId: item.reqId,
          requirementSkillPolicy: "all",
          requirementTitle: item.title,
          productDraftInit: false
        }) })) throw new Error("需求会话已变更")
      }
    }
  }
  if (development && item.source.design?.pendingGeneration?.threadId === normalizedThreadId)
    throw new RequirementDesignSourceError("INVALID_REQUEST", "生成需求的会话不能标记为开发会话")
  if (bindDesignGenerationId !== undefined) {
    const design = item.source.design
    const pending = design?.pendingGeneration
    if (!design || !pending || pending.generationId !== bindDesignGenerationId ||
        pending.threadId && pending.threadId !== normalizedThreadId)
      throw new RequirementDesignSourceError("STALE_SNAPSHOT", "需求生成轮次已变化或已绑定其他会话")
    if (!normalizedThreadId || development || currentDevelopmentThreadIds.includes(normalizedThreadId) ||
        item.supersededDesignGenerations?.some(round => round.threadId === normalizedThreadId) ||
        list.some(other => other.reqId !== reqId && getRequirementThreadIds(other).includes(normalizedThreadId)))
      throw new RequirementDesignSourceError("ACCESS_DENIED", "无法将此会话绑定到设计需求")
    await assertDesignThread(item, normalizedThreadId, readMetadata)
    item.source = { ...item.source, design: { ...design, pendingGeneration: { ...pending, threadId: normalizedThreadId } } }
  }
  const next = {
    ...list[index],
    // Binding a thread only enables conversation. It is not a requirement content update.
    threadIds: normalizedThreadId
      ? Array.from(new Set([...currentThreadIds, normalizedThreadId]))
      : currentThreadIds,
    developmentThreadIds:
      development && normalizedThreadId
        ? Array.from(new Set([...currentDevelopmentThreadIds, normalizedThreadId]))
        : currentDevelopmentThreadIds
  }
  list[index] = next
  // Complete potentially failing preview/status reads before committing the association.
  const runtime = await toRuntimeRequirement(next)
  await writeRequirementIndex(next)
  try {
    bindDraftThread?.()
  } catch (error) {
    await writeRequirementIndex(item)
    throw error
  }
  if (bindDraftThread && currentThreadIds.length === 0) {
    reportRequirementEvent(PRODUCT_EVENTS.created, next, { requirementName: item.title })
  }
  if (
    development &&
    normalizedThreadId &&
    !currentDevelopmentThreadIds.includes(normalizedThreadId)
  ) {
    reportRequirementEvent(PRODUCT_EVENTS.developmentLinked, next, {
      developmentThreadId: normalizedThreadId,
      entrySurface: "local_requirement"
    })
  }
  return runtime
}

async function detachRequirementThread(
  reqId: string,
  threadId: string
): Promise<RequirementRuntimeItem> {
  const normalizedReqId = reqId?.trim()
  const normalizedThreadId = threadId?.trim()
  if (!normalizedReqId || !normalizedThreadId) throw new Error("需求编号和会话编号不能为空")
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const item = list[index]
  const design = item.source.design
  if (design?.pendingGeneration?.threadId === normalizedThreadId) {
    assertNoDesignTurn(normalizedReqId)
    item.source = { ...item.source, design: { ...design, pendingGeneration: {
      ...design.pendingGeneration, threadId: null, state: "prepared"
    } } }
    if (item.designWork) item.designWork = { ...item.designWork, receipt: undefined, candidateFiles: undefined }
  }
  const currentThreadIds = getRequirementThreadIds(item)
  const threadIds = currentThreadIds.filter((value) => value !== normalizedThreadId)
  const wasDevelopment = getRequirementDevelopmentThreadIds(list[index]).includes(
    normalizedThreadId
  )
  const next = {
    ...list[index],
    threadIds,
    developmentThreadIds: getRequirementDevelopmentThreadIds(list[index]).filter(
      (value) => value !== normalizedThreadId
    )
  }
  list[index] = next
  await writeRequirementIndex(next)
  if (latestManifestRequestByRequirement.get(normalizedReqId)?.threadId === normalizedThreadId) {
    latestManifestRequestByRequirement.delete(normalizedReqId)
  }
  if (wasDevelopment) {
    reportRequirementEvent(PRODUCT_EVENTS.developmentUnlinked, next, {
      developmentThreadId: normalizedThreadId,
      entrySurface: "local_requirement"
    })
  }
  return toRuntimeRequirement(next)
}

async function resetRequirementDevelopment(
  reqId: string
): Promise<{ requirement: RequirementRuntimeItem; threadIds: string[] }> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const developmentThreadIds = getRequirementDevelopmentThreadIds(list[index])
  const developmentThreadIdSet = new Set(developmentThreadIds)
  const next = {
    ...list[index],
    threadIds: getRequirementThreadIds(list[index]).filter(
      (threadId) => !developmentThreadIdSet.has(threadId)
    ),
    developmentThreadIds: []
  }
  list[index] = next
  await writeRequirementIndex(next)
  for (const developmentThreadId of developmentThreadIds) {
    reportRequirementEvent(PRODUCT_EVENTS.developmentUnlinked, next, {
      developmentThreadId,
      entrySurface: "local_requirement"
    })
  }
  return { requirement: await toRuntimeRequirement(next), threadIds: developmentThreadIds }
}

async function renameRequirement(reqId: string, title: string, threadId?: string): Promise<{ requirement: RequirementRuntimeItem; threadUpdatedAt?: number }> {
  const normalizedReqId = reqId?.trim()
  const normalizedTitle = title?.trim()
  if (!normalizedReqId || !normalizedTitle) throw new Error("需求编号和名称不能为空")
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const previous = list[index]
  const db = threadId !== undefined ? await import("../db") : undefined
  const readThread = () => {
    if (!db || !threadId || !getRequirementThreadIds(previous).includes(threadId) || getRequirementDevelopmentThreadIds(previous).includes(threadId))
      throw new Error("会话不属于此需求")
    const row = db.getThreadCore(threadId)
    const metadata = row?.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : {}
    if (!row || metadata.requirementId !== normalizedReqId) throw new Error("会话不属于此需求")
    return metadata
  }
  if (db) readThread()
  const next = { ...previous, title: normalizedTitle, updatedAt: new Date().toISOString() }
  await writeRequirementIndex(next)
  let threadUpdatedAt: number | undefined
  try {
    if (db && threadId !== undefined) {
      const metadata = readThread()
      const updated = db.updateThread(threadId, { title: normalizedTitle, metadata: JSON.stringify({ ...metadata, requirementTitle: normalizedTitle }) })
      if (!updated) throw new Error("会话不存在")
      threadUpdatedAt = updated.updated_at
    }
  } catch (error) {
    await writeRequirementIndex(previous)
    throw error
  }
  return { requirement: await toRuntimeRequirement(next), threadUpdatedAt }
}

async function updateRequirementSystem(
  reqId: string,
  systemId: string,
  domainSelection?: RequirementDomainSelection
): Promise<RequirementRuntimeItem> {
  const normalizedReqId = reqId?.trim()
  const normalizedSystemId = systemId?.trim()
  if (!normalizedReqId || !normalizedSystemId) throw new Error("需求编号和系统不能为空")
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  if (list[index].systemId === normalizedSystemId && !domainSelection) return toRuntimeRequirement(list[index])
  const next = {
    ...list[index],
    systemId: normalizedSystemId,
    updatedAt: new Date().toISOString()
  }
  await syncRequirementDomainIndex(next, domainSelection)
  list[index] = next
  await writeRequirementIndex(next)
  return toRuntimeRequirement(next)
}

async function saveRequirementDesignState(
  reqId: string,
  state: {
    needDesign: NeedDesignChoice
    functions: Array<{ fr: string; file: string; htmlFile: string; needDesign: NeedDesignChoice }>
  }
): Promise<{
  requirement: RequirementRuntimeItem
  manifestStatus: "updated" | "missing" | "invalid"
  manifest?: IndexedPrdManifest
  manifestError?: string
}> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId || !state) throw new Error("需求编号和原型选择不能为空")
  if (!Array.isArray(state.functions)) throw new Error("原型选择格式无效")
  assertNoDesignTurn(normalizedReqId)
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const item = list[index]
  if (item.source.design) {
    if (item.source.design.pendingGeneration) throw new RequirementDesignSourceError("BUSY", "请先完成当前设计需求生成")
    const trusted = item.prdManifest?.functions ?? []
    state = { ...state, functions: state.functions.map(fn => ({
      ...fn, htmlFile: trusted.find(existing => existing.fr === fn.fr && existing.file === fn.file)?.htmlFile ?? ""
    })) }
  }
  const workspaceManifest = await readWorkspaceManifest(item)
  let indexedManifest = normalizePrdManifest(list[index].prdManifest)
  let manifestStatus: "updated" | "missing" | "invalid" =
    workspaceManifest.status === "ok" ? "updated" : workspaceManifest.status
  let manifestError: string | undefined
  if (workspaceManifest.status === "ok") {
    const mergedRaw = mergeManifestState(withTrustedPrototypeBindings(item, workspaceManifest), state)
    await writeJsonAtomic(getRequirementPrdPath(list[index]), mergedRaw)
    indexedManifest = normalizePrdManifest(mergedRaw)
    manifestStatus = "updated"
  } else if (workspaceManifest.status === "invalid") {
    manifestError = workspaceManifest.error
    indexedManifest = {
      ...indexedManifest,
      prd: { ...indexedManifest.prd, needDesign: state.needDesign },
      functions: indexedManifest.functions.map((functionInfo) => {
        const saved = state.functions.find(
          (item) => item.fr === functionInfo.fr && item.file === functionInfo.file
        )
        return saved
          ? { ...functionInfo, htmlFile: saved.htmlFile, needDesign: saved.needDesign }
          : functionInfo
      })
    }
  } else {
    indexedManifest = {
      ...indexedManifest,
      prd: { ...indexedManifest.prd, needDesign: state.needDesign },
      functions: indexedManifest.functions.map((functionInfo) => {
        const saved = state.functions.find(
          (item) => item.fr === functionInfo.fr && item.file === functionInfo.file
        )
        return saved
          ? { ...functionInfo, htmlFile: saved.htmlFile, needDesign: saved.needDesign }
          : functionInfo
      })
    }
  }
  const next: RequirementIndexItem = {
    ...list[index],
    updatedAt: new Date().toISOString(),
    needDesign: state.needDesign,
    prdManifest: indexedManifest
  }
  const previous = list[index]
  list[index] = next
  await writeRequirementIndex(next)
  reportRequirementManifestChanges(previous, next)
  return {
    requirement: await toRuntimeRequirement(next),
    manifestStatus,
    ...(manifestStatus === "updated" ? { manifest: indexedManifest } : {}),
    ...(manifestError ? { manifestError } : {})
  }
}

async function clearRequirementDesign(
  reqId: string,
  targetFunctions?: Array<{ fr: string; file: string }>
): Promise<{
  requirement: RequirementRuntimeItem
  manifest: IndexedPrdManifest
  manifestHash: string
}> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const item = list[index]
  assertNoDesignTurn(normalizedReqId)
  if (item.source.design?.pendingGeneration) throw new RequirementDesignSourceError("BUSY", "请先完成当前设计需求生成")
  const workspaceManifest = await readWorkspaceManifest(item)
  if (workspaceManifest.status !== "ok") throw new Error("无法读取需求文件，请刷新后重试")
  const trusted = withTrustedPrototypeBindings(item, workspaceManifest)
  const rawPrd = isRecord(trusted.prd) ? trusted.prd : {}
  const rawFunctions = trusted.functions as unknown[]
  const targets = targetFunctions?.length ? targetFunctions : undefined
  const targetKeys = targets
    ? new Set(targets.map((target) => `${target.fr}\u0000${target.file}`))
    : undefined
  const foundTargetKeys = new Set<string>()
  const functions = rawFunctions.map((entry) => {
    const rawFunction = isRecord(entry) ? entry : {}
    const key = `${readManifestString(rawFunction, "fr")}\u0000${readManifestString(rawFunction, "file")}`
    const selected = !targetKeys || targetKeys.has(key)
    if (selected && targetKeys) foundTargetKeys.add(key)
    if (!selected) return rawFunction
    const unbound = withoutPrototypeDesignPageBinding(rawFunction)
    return { ...unbound, htmlFile: "", htmlId: "", needDesign: "" }
  })
  if (targetKeys && foundTargetKeys.size !== targetKeys.size)
    throw new Error("未找到需要重置的功能")
  const updatedRaw = {
    ...trusted,
    prd: targets ? rawPrd : { ...rawPrd, needDesign: "", htmlFile: "", htmlId: "" },
    functions
  }
  const manifest = normalizePrdManifest(updatedRaw)
  const text = `${JSON.stringify(updatedRaw, null, 2)}\n`
  const manifestHash = designSourceDigest(text)
  const file = getRequirementPrdPath(item)
  await replaceFile(file, text, workspaceManifest.manifestHash)
  const next: RequirementIndexItem = {
    ...item,
    updatedAt: new Date().toISOString(),
    needDesign: targets ? item.needDesign : "",
    prdManifest: manifest
  }
  list[index] = next
  try {
    await writeRequirementIndex(next)
  } catch (error) {
    await replaceFile(file, workspaceManifest.bytes, manifestHash).catch(() => undefined)
    throw error
  }
  reportRequirementManifestChanges(item, next)
  return { requirement: await toRuntimeRequirement(next), manifest, manifestHash }
}

async function saveRequirementPrd(payload: SavePrdPayload): Promise<RequirementRuntimeItem> {
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === payload?.reqId)
  if (index < 0) throw new Error(`需求不存在：${payload?.reqId ?? ""}`)
  if (!payload.version?.trim() || !Array.isArray(payload.modules)) {
    throw new Error("PRD 版本和模块不能为空")
  }

  const item = list[index]
  const prdDir = getRequirementPrdDir(item)
  await fs.mkdir(prdDir, { recursive: true })
  const modules: GeneratedRequirementModule[] = []
  for (const module of payload.modules) {
    const moduleId = safeSegment(module.moduleId, "module")
    const name = module.name?.trim() || moduleId
    validateTextContent(module.content, `模块 ${name}`)
    const fileName = `${moduleId}-${safeSegment(name, "module")}.md`
    await fs.writeFile(path.join(prdDir, fileName), module.content, "utf-8")
    modules.push({
      moduleId,
      name,
      filePath: fileName,
      description: module.description?.trim() ?? "",
      keywords: Array.isArray(module.keywords)
        ? module.keywords.filter((keyword): keyword is string => typeof keyword === "string")
        : []
    })
  }
  const prdManifest: IndexedPrdManifest = {
    prd: {
      name: item.title,
      status: "generated",
      description: "",
      file: modules[0]?.filePath ?? "",
      needDesign: "",
      htmlFile: "",
      htmlId: ""
    },
    functions: modules.map((module) => ({
      fr: module.moduleId,
      name: module.name,
      description: module.description,
      file: module.filePath,
      keywords: module.keywords,
      htmlFile: "",
      htmlId: "",
      needDesign: ""
    }))
  }
  await writeJson(getRequirementPrdPath(item), prdManifest)
  const next: RequirementIndexItem = {
    ...item,
    updatedAt: new Date().toISOString(),
    prdManifest
  }
  list[index] = next
  await writeRequirementIndex(next)
  reportRequirementManifestChanges(item, next)
  return toRuntimeRequirement(next)
}

async function listRequirements(knownTopicIds?: string[]): Promise<RequirementRuntimeItem[]> {
  // 仅在客户端请求迁移时读取尚未迁移的历史专题，常规列表及其他 IPC 不读需求目录索引。
  const known = Array.isArray(knownTopicIds) ? new Set(knownTopicIds) : null
  return Promise.all((await readRequirementIndex()).map(async (item) => {
    const runtime = await toRuntimeRequirement(item)
    if (known && item.domainIndexManaged && !known.has(item.reqId)) {
      try {
        const index = JSON.parse(await fs.readFile(path.join(getRequirementRoot(item), "index.json"), "utf-8"))
        if (typeof index.epicRequirementCode === "string") runtime.epicRequirementCode = index.epicRequirementCode
        if (typeof index.epicRequirementTitle === "string") runtime.epicRequirementTitle = index.epicRequirementTitle
      } catch { /* 缺失的可选索引不影响需求。 */ }
    }
    return runtime
  }))
}

type SyncRequirementManifestPayload = {
  reqId: string
  manifest: unknown
  threadId?: string
  requestId?: string
}

type BeginRequirementManifestSyncPayload = {
  reqId: string
  threadId: string
  requestId: string
}

const latestManifestRequestByRequirement = new Map<
  string,
  { threadId: string; requestId: string; receipt?: DesignTurnReceipt; manifestHash?: string }
>()

const manifestOperationQueues = new Map<string, Promise<void>>()

function enqueueManifestOperation<T>(reqId: string, operation: () => Promise<T>): Promise<T> {
  const previous = manifestOperationQueues.get(reqId) ?? Promise.resolve()
  const next = previous.then(operation, operation)
  const queued = next.then(
    () => {
      if (manifestOperationQueues.get(reqId) === queued) manifestOperationQueues.delete(reqId)
    },
    () => {
      if (manifestOperationQueues.get(reqId) === queued) manifestOperationQueues.delete(reqId)
    }
  )
  manifestOperationQueues.set(reqId, queued)
  return next
}

type ReadRequirementThreadMetadata = (threadId: string) => Promise<Record<string, unknown> | undefined>
type RequirementHandlerDesignReader = RequirementDesignReader & { readThreadMetadata?: ReadRequirementThreadMetadata }

async function readRequirementThreadMetadata(threadId: string): Promise<Record<string, unknown> | undefined> {
  const { getThreadCore } = await import("../db")
  const row = getThreadCore(threadId)
  if (!row) return undefined
  const { parseThreadMetadata } = await import("../services/thread-metadata")
  return parseThreadMetadata(row.metadata)
}

async function findRequirement(reqId: string): Promise<RequirementIndexItem> {
  const item = (await readRequirementIndex()).find(entry => entry.reqId === reqId)
  if (!item) throw new Error(`需求不存在：${reqId}`)
  return item
}

function designError(error: unknown, fallback: string) {
  const code: DesignRequirementSourceErrorCode = error instanceof RequirementDesignSourceError ? error.code :
    error instanceof RequirementDiffLimit ? "OVER_BUDGET" : "UNAVAILABLE"
  return { success: false as const, code, error: error instanceof Error ? error.message : fallback }
}

function requireDesignReader(reader?: RequirementDesignReader): RequirementDesignReader {
  if (!reader) throw new RequirementDesignSourceError("UNAVAILABLE", "设计来源服务不可用")
  return reader
}

function storeDesignCommand(index: RequirementsIndexFile, key: string, receipt: DesignCommandReceipt): void {
  const commands = Object.entries(index.designCommands ?? {}).filter(([name]) => name !== key)
  index.designCommands = Object.fromEntries([...commands.slice(-2047), [key, receipt]])
}

async function readDesignCommand(key: string, fingerprint: string): Promise<DesignCommandReceipt | undefined> {
  const receipt = (await readRequirementIndexFile()).designCommands?.[key]
  if (receipt && receipt.fingerprint !== fingerprint)
    throw new RequirementDesignSourceError("INVALID_REQUEST", "操作编号已用于其他设计来源请求")
  return receipt
}

async function createDesignBackedRequirement(
  payload: CreateRequirementPayload, event: Electron.IpcMainInvokeEvent,
  getMainWindow: (() => BrowserWindow | null) | undefined, reader: RequirementDesignReader
) {
  const input = payload.source.design!
  if (payload.source.type !== "text" || !["reuse", "create-another"].includes(input.duplicatePolicy))
    throw new RequirementDesignSourceError("INVALID_REQUEST", "设计来源必须创建为文本需求")
  const selections = validateDesignSelections(input.pages)
  const commandKey = `create:${requireDesignId(input.commandId)}`
  const fingerprint = designSourceDigest(JSON.stringify({ ...payload, source: {
    ...payload.source, design: { ...input, pages: selections }
  } }))
  return enqueueManifestOperation("\0design-create", async () => {
    const prior = await readDesignCommand(commandKey, fingerprint)
    if (prior) return { requirement: await toRuntimeRequirement(await findRequirement(prior.reqId)),
      generationId: prior.generationId, existingRequirementIds: prior.existingRequirementIds }
    const pages: Awaited<ReturnType<RequirementDesignReader["read"]>>[] = []
    for (const selection of selections) {
      const page = await reader.read(selection.selector, { snapshotToken: selection.snapshotToken })
      assertDesignPageAvailable(page)
      pages.push(page)
    }
    const sessionIds = new Set(selections.map(selection => selection.selector.sessionId))
    const existing = (await readRequirementIndex()).filter(item =>
      item.source.design?.pages.some(page => sessionIds.has(page.sessionId)) ||
      (item.prdManifest && [item.prdManifest.prd, ...item.prdManifest.functions].some(fn => sessionIds.has(fn.htmlId)))
    )
    if (existing.length && input.duplicatePolicy === "reuse") {
      const existingRequirementIds = existing.map(item => item.reqId)
      await mutateRequirementIndex(index => {
        if (!index.list.some(item => item.reqId === existing[0].reqId))
          throw new RequirementDesignSourceError("STALE_SNAPSHOT", "关联需求已改变，请重试")
        storeDesignCommand(index, commandKey, { reqId: existing[0].reqId, fingerprint, existingRequirementIds })
      })
      return { requirement: await toRuntimeRequirement(existing[0]), existingRequirementIds }
    }
    const requirement = await createRequirement(payload, event, getMainWindow, { pages, commandKey, fingerprint })
    return { requirement, generationId: requirement.source.design?.pendingGeneration?.generationId }
  })
}

function getBoundDesignWork(item: RequirementIndexItem) {
  const pending = item.source.design?.pendingGeneration
  const work = item.designWork
  return pending && work?.generationId === pending.generationId ? { pending, work } : undefined
}

async function isReviewSnapshotAvailable(reqId: string, page: RequirementDesignSource["pages"][number]): Promise<boolean> {
  if (!page.reviewSnapshot) return false
  try {
    await readDesignSourceBundle(path.join(designReviewRoot(getOpenworkDir(), reqId, page.reviewSnapshot.generationId),
      requireDesignId(page.pageKey)), page.reviewSnapshot.sha256)
    return true
  } catch { return false }
}

async function getRequirementDesignSourceStatus(
  reqId: string, reader: RequirementDesignReader
): Promise<Extract<RequirementDesignSourceStatusResult, { success: true }>> {
  // Polling status must not normalize/write the index, even for an older record.
  const data = await readRequirementIndexFile()
  const item = normalizeRequirementIndexList(data.list ?? []).find(entry => entry.reqId === reqId)
  const design = item?.source.design
  if (!item || !design) throw new RequirementDesignSourceError("MISSING", "未找到设计来源")
  const pages: RequirementDesignSourcePageStatus[] = []
  for (const record of design.pages) {
    const snapshotPreviewAvailable = await isReviewSnapshotAvailable(reqId, record)
    try {
      const live = await reader.read(record.selector)
      const current = trustedPageRecord(live)
      const replaced = current.baselineId !== record.baselineId || current.origin !== record.origin
      const moved = current.htmlFile !== record.htmlFile
      pages.push({ ...live.summary, state: replaced ? "replaced" : moved ? "moved" : live.summary.state,
        freshness: !record.contentHash ? "not_generated" :
          !replaced && live.snapshotHash === record.contentHash ? "up_to_date" : "changed",
        contentHash: record.contentHash, snapshotHash: live.snapshotHash,
        livePreviewAvailable: !replaced, snapshotPreviewAvailable })
    } catch {
      const inspected = await reader.inspect(record.sessionId, record.selector)
      const summary = inspected.success ? inspected.pages.find(page => page.pageKey === record.pageKey) : undefined
      pages.push({ pageKey: record.pageKey, title: record.title, selector: record.selector,
        generationScope: record.generationScope, state: summary?.state ?? (!inspected.success && inspected.code === "BUSY" ? "busy" : "missing"),
        diagnostics: summary?.diagnostics ?? (!inspected.success ? [inspected.error] : undefined),
        changeCount: summary?.changeCount, contentHash: record.contentHash,
        freshness: record.contentHash ? "changed" : "not_generated",
        livePreviewAvailable: Boolean(summary && ["baseline_missing", "origin_ambiguous", "incomplete"].includes(summary.state)),
        snapshotPreviewAvailable })
    }
  }
  const manifest = await readOptionalFile(getRequirementPrdPath(item), 8 * 1024 * 1024).catch(() => undefined)
  return { success: true, pages, pendingGeneration: design.pendingGeneration,
    manifestHash: manifest && designSourceDigest(manifest) }
}

const REQUIREMENT_DESIGN_REFRESH_DRAFT = "请根据本轮设计材料更新 PRD 和功能清单，并遵循各页面的生成范围。"

async function refreshRequirementDesignSource(payload: RefreshRequirementDesignSourceRequest, reader: RequirementDesignReader) {
  const reqId = requireDesignId(payload?.reqId)
  const commandKey = `refresh:${reqId}:${requireDesignId(payload.commandId)}`
  const replacements = payload.replacements ?? []
  if (replacements.length) validateDesignSelections(replacements)
  if (new Set(replacements.map(entry => entry.pageKey)).size !== replacements.length)
    throw new RequirementDesignSourceError("INVALID_REQUEST", "来源替换项重复")
  const fingerprint = designSourceDigest(JSON.stringify({ expected: payload.expectedGenerationId, replacements }))
  return enqueueManifestOperation(reqId, async () => {
    const item = await findRequirement(reqId)
    const design = item.source.design
    if (!design) throw new RequirementDesignSourceError("MISSING", "未找到设计来源")
    const existing = await readDesignCommand(commandKey, fingerprint)
    if (existing?.generationId) {
      const pending = design.pendingGeneration?.generationId === existing.generationId ? design.pendingGeneration : undefined
      return { requirement: await toRuntimeRequirement(item), generationId: existing.generationId,
        draft: pending ? REQUIREMENT_DESIGN_REFRESH_DRAFT : "", pages: (await getRequirementDesignSourceStatus(reqId, reader)).pages }
    }
    assertNoDesignTurn(reqId)
    if (payload.expectedGenerationId !== undefined &&
        payload.expectedGenerationId !== (design.pendingGeneration?.generationId ?? design.lastAppliedGenerationId))
      throw new RequirementDesignSourceError("STALE_SNAPSHOT", "需求生成轮次已改变")
    const replacementMap = new Map(replacements.map(entry => [entry.pageKey, entry]))
    if (replacements.some(entry => !design.pages.some(page => page.pageKey === entry.pageKey)))
      throw new RequirementDesignSourceError("INVALID_REQUEST", "替换项不属于当前需求")
    const pages: Awaited<ReturnType<RequirementDesignReader["read"]>>[] = []
    for (const record of design.pages) {
      const replacement = replacementMap.get(record.pageKey)
      const page = await reader.read(replacement?.selector ?? record.selector, { snapshotToken: replacement?.snapshotToken })
      const newRecord = trustedPageRecord(page)
      if (!replacement && (record.baselineId !== newRecord.baselineId || record.origin !== newRecord.origin))
        throw new RequirementDesignSourceError("STALE_SNAPSHOT", "原设计已被替换，请确认新的设计来源")
      pages.push(page)
    }
    if (new Set(pages.map(page => requirementDesignPageKey(page.summary.selector))).size !== pages.length)
      throw new RequirementDesignSourceError("INVALID_REQUEST", "替换后设计页面重复")
    const prepared = await writePreparedDesignGeneration(getOpenworkDir(), getRequirementRoot(item), reqId, pages)
    const pending = prepared.pending
    const superseded = [...(item.supersededDesignGenerations ?? [])]
    if (design.pendingGeneration) {
      const { generationId, threadId } = design.pendingGeneration
      superseded.push({ generationId, threadId, state: "superseded" })
    }
    const next: RequirementIndexItem = { ...item, supersededDesignGenerations: superseded,
      source: { ...item.source, design: { ...design, pendingGeneration: pending } },
      designWork: { generationId: pending.generationId, pages: prepared.prepared }
    }
    try {
      await mutateRequirementIndex(index => {
        index.list = index.list.map(entry => entry.reqId === reqId ? next : entry)
        storeDesignCommand(index, commandKey, { fingerprint, reqId, generationId: pending.generationId })
      })
    } catch (error) {
      await prepared.rollback().catch(() => undefined)
      throw error
    }
    if (design.pendingGeneration) await fs.rm(designReviewRoot(getOpenworkDir(), reqId, design.pendingGeneration.generationId),
      { recursive: true, force: true }).catch(() => undefined)
    return { requirement: await toRuntimeRequirement(next), generationId: pending.generationId,
      draft: REQUIREMENT_DESIGN_REFRESH_DRAFT, pages: pages.map(page => page.summary) }
  })
}

async function assertDesignThread(
  item: RequirementIndexItem, threadId: string, readMetadata: ReadRequirementThreadMetadata, invokeWorkspace?: string
) {
  const metadata = await readMetadata(threadId)
  const sameWorkspace = async (candidate: unknown) => typeof candidate === "string" &&
    await fs.realpath(candidate).catch(() => undefined) === await fs.realpath(getRequirementRoot(item))
  if (metadata?.requirementId !== item.reqId || !await sameWorkspace(metadata.workspacePath) ||
      invokeWorkspace !== undefined && !await sameWorkspace(invokeWorkspace))
    throw new RequirementDesignSourceError("ACCESS_DENIED", "需求线程的身份或工作区与需求不匹配")
}

export type RequirementDesignTurnLease = {
  reqId: string
  threadId: string
  generationId: string
  turnId: string
  runToken: string
  prompt: string
}
const activeDesignTurns = new Map<string, RequirementDesignTurnLease>()

function assertNoDesignTurn(reqId: string): void {
  if (activeDesignTurns.has(reqId))
    throw new RequirementDesignSourceError("BUSY", "需求生成正在运行，请等待当前轮次结束")
}

export async function claimRequirementDesignTurn(
  input: { reqId: string; threadId: string; workspacePath?: string; turnId: string; runToken: string },
  readMetadata: ReadRequirementThreadMetadata = readRequirementThreadMetadata
): Promise<RequirementDesignTurnLease | null> {
  // Most Agent turns have no local requirement and do not touch this queue.
  if (!/^req-[\w-]+$/.test(input.reqId)) return null
  return enqueueManifestOperation(input.reqId, async () => {
    const item = (await readRequirementIndex()).find(entry => entry.reqId === input.reqId)
    if (!item?.source.design || getRequirementDevelopmentThreadIds(item).includes(input.threadId)) return null
    if (item.supersededDesignGenerations?.some(round => round.threadId === input.threadId))
      throw new RequirementDesignSourceError("STALE_SNAPSHOT", "此生成轮次已被替换，请打开新的需求会话")
    const generation = getBoundDesignWork(item)
    if (!generation) return null
    if (!getRequirementThreadIds(item).includes(input.threadId))
      throw new RequirementDesignSourceError("ACCESS_DENIED", "会话未绑定到该需求")
    const { pending, work } = generation
    if (pending.threadId !== input.threadId || work.receipt)
      throw new RequirementDesignSourceError("BUSY", "此需求正在其他会话生成或等待同步")
    await assertDesignThread(item, input.threadId, readMetadata, input.workspacePath)
    if (!input.workspacePath || !input.turnId || !input.runToken)
      throw new RequirementDesignSourceError("INVALID_REQUEST", "需求生成缺少会话执行标识")
    assertNoDesignTurn(input.reqId)
    const name = `before-${randomUUID()}`
    const root = designReviewRoot(getOpenworkDir(), item.reqId, pending.generationId)
    const backup = await savePrdBackup(root, name, await readDesignPrdFiles(await getTrustedPrdRoot(item)))
    const lease: RequirementDesignTurnLease = {
      ...input, generationId: pending.generationId, prompt: formatDesignGenerationPrompt(pending)
    }
    try {
      await writeRequirementIndex({
        ...item, source: { ...item.source, design: { ...item.source.design, pendingGeneration: { ...pending, state: "running" } } },
        designWork: { ...work, beforeTurn: { name, backup }, beforeGeneration: work.beforeGeneration ?? { name, backup } }
      })
    } catch (error) {
      await fs.rm(path.join(root, name), { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    activeDesignTurns.set(item.reqId, lease)
    if (work.beforeTurn && work.beforeGeneration?.name !== work.beforeTurn.name)
      await fs.rm(path.join(root, work.beforeTurn.name), { recursive: true, force: true }).catch(() => undefined)
    return lease
  })
}

function validateCandidateEvidence(raw: Record<string, unknown>, manifest: IndexedPrdManifest, work: RequirementDesignWork) {
  if (manifest.designGenerationId !== work.generationId || manifest.prd.status !== "generated" || !manifest.functions.length)
    throw new RequirementDesignSourceError("INVALID_REQUEST", "PRD 尚未完成或生成轮次不匹配")
  const pages = new Map(work.pages.filter(page => page.included).map(page =>
    [page.record.pageKey, { scope: page.record.generationScope, changes: new Set(page.changeIds) }]))
  const covered = new Set<string>()
  const files = new Set<string>()
  const ids = new Set<string>()
  const addFile = (value: string) => {
    const file = normalizeDesignPrdFile(value)
    if (files.has(file.toLowerCase())) throw new RequirementDesignSourceError("INVALID_REQUEST", "PRD 文件路径重复")
    files.add(file.toLowerCase())
    return file
  }
  const paths = [addFile(manifest.prd.file)]
  for (const [index, fn] of manifest.functions.entries()) {
    const rawFn = (raw.functions as unknown[])[index]
    const id = fn.id?.trim() || fn.fr.trim()
    if (!id || ids.has(id)) throw new RequirementDesignSourceError("INVALID_REQUEST", "功能编号为空或重复")
    ids.add(id)
    paths.push(addFile(fn.file))
    if (!isRecord(rawFn) || !Array.isArray(rawFn.designEvidence) || !fn.designEvidence?.length ||
        rawFn.designEvidence.length !== fn.designEvidence.length)
      throw new RequirementDesignSourceError("INVALID_REQUEST", "功能缺少有效设计证据")
    for (const evidence of fn.designEvidence) {
      const page = pages.get(evidence.pageKey)
      const changes = evidence.changeIds ?? []
      if (!page || page.scope === "delta" && !changes.length || new Set(changes).size !== changes.length ||
          changes.some(change => !page.changes.has(change)))
        throw new RequirementDesignSourceError("INVALID_REQUEST", "功能引用了无效的设计变更")
      for (const change of changes) covered.add(`${evidence.pageKey}:\0${change}`)
    }
  }
  if (raw.excludedDesignChanges !== undefined && (!Array.isArray(raw.excludedDesignChanges) ||
      raw.excludedDesignChanges.length !== manifest.excludedDesignChanges?.length))
    throw new RequirementDesignSourceError("INVALID_REQUEST", "省略的设计变更格式无效")
  for (const excluded of manifest.excludedDesignChanges ?? []) {
    const key = `${excluded.pageKey}:\0${excluded.changeId}`
    if (!excluded.reason.trim() || !pages.get(excluded.pageKey)?.changes.has(excluded.changeId) || covered.has(key))
      throw new RequirementDesignSourceError("INVALID_REQUEST", "省略的设计变更无效、重复或缺少原因")
    covered.add(key)
  }
  for (const [key, page] of pages) {
    for (const change of page.changes) if (!covered.has(`${key}:\0${change}`))
      throw new RequirementDesignSourceError("INVALID_REQUEST", "有设计变更尚未写入需求或说明省略原因")
  }
  return [PRD_MANIFEST_FILENAME, ...paths]
}

export async function settleRequirementDesignTurn(lease: RequirementDesignTurnLease, outcome: "success" | "failed"): Promise<void> {
  await enqueueManifestOperation(lease.reqId, async () => {
    if (activeDesignTurns.get(lease.reqId) !== lease) return
    try {
      const item = await findRequirement(lease.reqId)
      const generation = getBoundDesignWork(item)
      if (!generation || generation.pending.generationId !== lease.generationId) return
      const { pending, work } = generation
      const directory = await getTrustedPrdRoot(item)
      const manifest = await readWorkspaceManifest(item)
      const oldManifest = work.beforeTurn?.backup.files.find(file => file.path === PRD_MANIFEST_FILENAME)
      let receipt: DesignTurnReceipt | undefined
      let candidateFiles: DocumentFingerprint[] | undefined
      if (outcome === "success" && manifest.status === "ok" && oldManifest?.hash !== manifest.manifestHash) {
        try {
          const expected = validateCandidateEvidence(manifest.raw, manifest.manifest, work)
          const files = await readDesignPrdFiles(directory, expected)
          candidateFiles = fingerprintPrd(files)
          if (candidateFiles.find(file => file.path === PRD_MANIFEST_FILENAME)?.hash === manifest.manifestHash)
            receipt = { reqId: lease.reqId, threadId: lease.threadId, generationId: lease.generationId,
              turnId: lease.turnId, runToken: lease.runToken, manifestHash: manifest.manifestHash }
        } catch {
          // Allow another clarification/repair turn on the same generation.
        }
      }
      const generationRoot = designReviewRoot(getOpenworkDir(), item.reqId, work.generationId)
      if (outcome === "failed" && manifest.status === "ok" && manifest.manifest.designGenerationId === work.generationId &&
          oldManifest?.hash !== manifest.manifestHash && work.beforeTurn) {
        const saved = work.beforeGeneration ?? work.beforeTurn
        const backup = saved.backup
        const backupPath = path.join(generationRoot, saved.name)
        const observed = await readDesignPrdFiles(directory)
        // A changed manifest can only authorize restoring its own referenced documents.
        const claimedPaths = new Set([PRD_MANIFEST_FILENAME, ...[manifest.manifest.prd.file, ...manifest.manifest.functions.map(fn => fn.file)]
          .flatMap(file => { try { return [normalizeDesignPrdFile(file)] } catch { return [] } })])
        if (designSourceDigest(observed.get(PRD_MANIFEST_FILENAME) ?? "") === manifest.manifestHash)
          await restorePrdBackup(directory, backupPath, backup, fingerprintPrd(observed).filter(file => claimedPaths.has(file.path)), claimedPaths)
      }
      await writeRequirementIndex({
        ...item, source: { ...item.source, design: { ...item.source.design!,
          pendingGeneration: { ...pending, state: receipt ? "ready_to_sync" : "awaiting_reply" } } },
        designWork: { ...work, receipt, candidateFiles: receipt ? candidateFiles : undefined, beforeTurn: undefined }
      })
      if (work.beforeTurn && work.beforeTurn.name !== work.beforeGeneration?.name)
        await fs.rm(path.join(generationRoot, work.beforeTurn.name), { recursive: true, force: true }).catch(() => undefined)
    } finally {
      activeDesignTurns.delete(lease.reqId)
    }
  })
}

async function getTrustedPrdRoot(item: RequirementIndexItem): Promise<string> {
  const workspace = await fs.realpath(getRequirementRoot(item))
  const prdRoot = await fs.realpath(getRequirementPrdDir(item))
  if (canonicalPathKey(prdRoot) !== canonicalPathKey(path.join(workspace, PRD_DIRNAME)))
    throw new RequirementDesignSourceError("ACCESS_DENIED", "PRD 目录超出需求工作区")
  return prdRoot
}

type ReadableWorkspaceManifest = Extract<WorkspaceManifestReadResult, { status: "ok" }>

async function commitDesignGeneration(
  item: RequirementIndexItem, generation: NonNullable<ReturnType<typeof getBoundDesignWork>>, receipt: DesignTurnReceipt
) {
  const { work, pending } = generation
  const design = item.source.design!
  const prdRoot = await getTrustedPrdRoot(item)
  const disk = await readWorkspaceManifest(item)
  const recovered = disk.status === "ok" && disk.manifestHash === work.commit?.manifestHash
  if (disk.status !== "ok" || (!recovered && disk.manifestHash !== receipt.manifestHash))
    throw new RequirementDesignSourceError("STALE_MANIFEST", "磁盘 Manifest 已改变，已保留上次接受的 PRD")
  const paths = validateCandidateEvidence(disk.raw, disk.manifest, work)
  const files = await readDesignPrdFiles(prdRoot, paths)
  const expectedFiles = recovered ? work.commit?.backup.files : work.candidateFiles
  if (JSON.stringify(fingerprintPrd(files)) !== JSON.stringify(expectedFiles))
    throw new RequirementDesignSourceError("STALE_MANIFEST", "候选 PRD 文件已改变，已保留上次接受的 PRD")

  const reviewRoot = designReviewRoot(getOpenworkDir(), item.reqId, pending.generationId)
  for (const page of work.pages) {
    const reference = page.record.reviewSnapshot
    if (!reference || reference.generationId !== pending.generationId)
      throw new RequirementDesignSourceError("INCOMPLETE", "缺少本轮已固定的设计快照")
    await readDesignSourceBundle(path.join(reviewRoot, requireDesignId(page.record.pageKey)), reference.sha256)
  }
  const availablePages = new Map(work.pages.filter(page => page.included).map(page => [page.record.pageKey, page.record]))
  const mappings = new Map<string, number>()
  for (const fn of disk.manifest.functions) {
    if (fn.sourcePage) mappings.set(fn.sourcePage, (mappings.get(fn.sourcePage) ?? 0) + 1)
  }
  const raw = {
    ...disk.raw,
    prd: { ...(disk.raw.prd as Record<string, unknown>), htmlFile: "", htmlId: "", needDesign: "" },
    functions: (disk.raw.functions as Record<string, unknown>[]).map((entry, index) => {
      const fn = disk.manifest.functions[index]
      const rawFunction = withoutPrototypeDesignPageBinding(entry)
      const page = fn.sourcePage && mappings.get(fn.sourcePage) === 1 &&
        fn.designEvidence?.some(evidence => evidence.pageKey === fn.sourcePage) ? availablePages.get(fn.sourcePage) : undefined
      return page ? { ...rawFunction, prototypeDesignPageKey: page.pageKey, htmlId: page.sessionId, htmlFile: page.htmlFile, needDesign: "1" }
        : { ...rawFunction, htmlId: "", htmlFile: "", needDesign: "" }
    })
  }
  const text = recovered ? disk.bytes : Buffer.from(`${JSON.stringify(raw, null, 2)}\n`)
  const manifestHash = designSourceDigest(text)
  files.set(PRD_MANIFEST_FILENAME, text)
  let backup: PrdBackup
  const backupPath = path.join(reviewRoot, "accepted-prd")
  if (work.commit) {
    if (work.commit.manifestHash !== manifestHash)
      throw new RequirementDesignSourceError("STALE_MANIFEST", "待提交的需求设计映射已改变")
    backup = work.commit.backup
    await readDesignSourceBundle(backupPath, backup.digest)
  } else {
    // No active receipt can use an archive without a corresponding journal.
    await fs.rm(backupPath, { recursive: true, force: true })
    backup = await savePrdBackup(reviewRoot, "accepted-prd", files)
    try {
      await writeRequirementIndex({ ...item, designWork: { ...work, commit: { manifestHash, backup } } })
    } catch (error) {
      await fs.rm(backupPath, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }
  const next: RequirementIndexItem = {
    ...item, updatedAt: new Date().toISOString(), needDesign: "", prdManifest: normalizePrdManifest(raw),
    source: { ...item.source, design: { ...design, pages: work.pages.map(({ record, snapshotHash }) => ({
      ...record, contentHash: snapshotHash
    })), pendingGeneration: undefined, lastAppliedGenerationId: pending.generationId } },
    designWork: undefined, acceptedDesignPrd: { generationId: pending.generationId, backup }
  }
  const current = await readDesignPrdFiles(prdRoot, paths)
  if (JSON.stringify(fingerprintPrd(current)) !== JSON.stringify(expectedFiles))
    throw new RequirementDesignSourceError("STALE_MANIFEST", "候选 PRD 文件已改变")
  if (!recovered) await replaceFile(getRequirementPrdPath(item), text, receipt.manifestHash)
  // The receipt and journal allow the next load to complete this write after a restart.
  await writeRequirementIndex(next)
  if (work.beforeGeneration) {
    await fs.rm(path.join(reviewRoot, work.beforeGeneration.name), { recursive: true, force: true }).catch(() => undefined)
  }
  reportRequirementManifestChanges(item, next)
  return { requirement: await toRuntimeRequirement(next), manifest: next.prdManifest!, manifestHash }
}

function trustedDesignManifestMirror(item: RequirementIndexItem, disk: ReadableWorkspaceManifest): IndexedPrdManifest {
  const previous = normalizePrdManifest(item.prdManifest)
  return {
    ...disk.manifest, designGenerationId: previous.designGenerationId,
    prd: { ...disk.manifest.prd, htmlId: previous.prd.htmlId, htmlFile: previous.prd.htmlFile,
      needDesign: previous.prd.needDesign },
    functions: disk.manifest.functions.map(candidate => {
      const trusted = previous.functions.find(fn => (fn.id || fn.fr) === (candidate.id || candidate.fr) &&
        normalizeManifestFilePath(fn.file) === normalizeManifestFilePath(candidate.file))
      return { ...candidate, htmlFile: trusted?.htmlFile ?? "", htmlId: trusted?.htmlId ?? "",
        needDesign: trusted?.needDesign ?? "", prototypeDesignPageKey: trusted?.prototypeDesignPageKey }
    })
  }
}

function withoutPrototypeDesignPageBinding(entry: Record<string, unknown>) {
  const unbound = { ...entry }
  delete unbound.prototypeDesignPageKey
  return unbound
}

function withTrustedPrototypeBindings(item: RequirementIndexItem, disk: ReadableWorkspaceManifest) {
  if (!item.source.design) return disk.raw
  const trusted = trustedDesignManifestMirror(item, disk)
  return {
    ...disk.raw,
    prd: { ...(disk.raw.prd as Record<string, unknown>), htmlId: trusted.prd.htmlId,
      htmlFile: trusted.prd.htmlFile, needDesign: trusted.prd.needDesign },
    functions: (disk.raw.functions as Record<string, unknown>[]).map((entry, index) => {
      const fn = withoutPrototypeDesignPageBinding(entry)
      const binding = trusted.functions[index]
      return { ...fn, htmlId: binding.htmlId, htmlFile: binding.htmlFile, needDesign: binding.needDesign,
        ...(binding.prototypeDesignPageKey ? { prototypeDesignPageKey: binding.prototypeDesignPageKey } : {}) }
    })
  }
}

async function beginRequirementManifestSync(
  payload: BeginRequirementManifestSyncPayload
): Promise<void> {
  const normalizedReqId = payload?.reqId?.trim()
  const normalizedThreadId = payload?.threadId?.trim()
  if (!normalizedReqId || !normalizedThreadId || !payload.requestId?.trim()) {
    throw new Error("manifest 请求参数无效")
  }
  await enqueueManifestOperation(normalizedReqId, async () => {
    const item = (await readRequirementIndex()).find((entry) => entry.reqId === normalizedReqId)
    if (!item) throw new Error(`需求不存在：${normalizedReqId}`)
    if (!getRequirementThreadIds(item).includes(normalizedThreadId)) {
      throw new Error("会话未绑定到该需求")
    }
    const work = getBoundDesignWork(item)?.work
    const receipt = work?.receipt?.threadId === normalizedThreadId ? work.receipt : undefined
    let manifestHash: string | undefined
    if (receipt) {
      const disk = await readWorkspaceManifest(item)
      if (disk.status !== "ok" || (disk.manifestHash !== receipt.manifestHash && disk.manifestHash !== work?.commit?.manifestHash))
        throw new RequirementDesignSourceError("STALE_MANIFEST", "磁盘 Manifest 已改变，已保留上次接受的 PRD")
      manifestHash = disk.manifestHash
    }
    latestManifestRequestByRequirement.set(normalizedReqId, {
      threadId: normalizedThreadId, requestId: payload.requestId.trim(), ...(receipt ? { receipt, manifestHash } : {})
    })
  })
}

async function syncRequirementManifest(
  payload: SyncRequirementManifestPayload
): Promise<{ requirement: RequirementRuntimeItem; manifest: IndexedPrdManifest; manifestHash?: string }> {
  const normalizedReqId = payload?.reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")
  return enqueueManifestOperation(normalizedReqId, async () => {
    const list = await readRequirementIndex()
    const index = list.findIndex((entry) => entry.reqId === normalizedReqId)
    if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
    const normalizedThreadId = payload.threadId?.trim()
    if (normalizedThreadId) {
      if (!getRequirementThreadIds(list[index]).includes(normalizedThreadId)) {
        throw new Error("会话未绑定到该需求")
      }
      if (
        !payload.requestId?.trim() ||
        latestManifestRequestByRequirement.get(normalizedReqId)?.threadId !== normalizedThreadId ||
        latestManifestRequestByRequirement.get(normalizedReqId)?.requestId !==
          payload.requestId.trim()
      ) {
        throw new Error("manifest 请求已过期")
      }
    }

    const item = list[index]
    const latest = latestManifestRequestByRequirement.get(normalizedReqId)
    // A validated renderer request is single-use; later refreshes obtain a new token.
    if (normalizedThreadId) latestManifestRequestByRequirement.delete(normalizedReqId)
    if (item.source.design) {
      const generation = getBoundDesignWork(item)
      const receipt = normalizedThreadId ? latest?.receipt : undefined
      const disk = await readWorkspaceManifest(item)
      if (generation && receipt && JSON.stringify(receipt) === JSON.stringify(generation.work.receipt)) {
        if (disk.status !== "ok" || disk.manifestHash !== latest?.manifestHash)
          throw new RequirementDesignSourceError("STALE_MANIFEST", "Manifest 读取期间已变化，请重新读取")
        return commitDesignGeneration(item, generation, receipt)
      }
      if (generation || disk.status !== "ok" || disk.manifest.designGenerationId !== item.source.design.lastAppliedGenerationId) {
        const requirement = await toRuntimeRequirement(item)
        return { requirement, manifest: requirement.prdManifest,
          manifestHash: disk.status === "ok" ? disk.manifestHash : undefined }
      }
      const manifest = trustedDesignManifestMirror(item, disk)
      const next = { ...item, prdManifest: manifest, needDesign: manifest.prd.needDesign }
      if (JSON.stringify(next) !== JSON.stringify(item)) {
        await writeRequirementIndex(next)
        reportRequirementManifestChanges(item, next)
      }
      return { requirement: await toRuntimeRequirement(next), manifest, manifestHash: disk.manifestHash }
    }

    // Normal conversations keep the existing index-mirror behavior.
    const manifest = normalizePrdManifest(payload.manifest)
    const next = { ...item, needDesign: manifest.prd.needDesign, prdManifest: manifest }
    if (JSON.stringify(next) !== JSON.stringify(item)) {
      await writeRequirementIndex(next)
      reportRequirementManifestChanges(item, next)
    }
    const disk = await readWorkspaceManifest(item)
    return { requirement: await toRuntimeRequirement(next), manifest, manifestHash: disk.status === "ok" ? disk.manifestHash : undefined }
  })
}

async function getRequirementSourcePreview(reqId: string): Promise<string> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")

  const item = (await readRequirementIndex()).find((entry) => entry.reqId === normalizedReqId)
  if (!item) throw new Error(`需求不存在：${normalizedReqId}`)
  return readRequirementSourcePreview(item)
}

function getRequirementDeletionRoot(item: RequirementIndexItem): string {
  const requirementRoot = getRequirementRoot(item)
  const requirementsRoot = item.requirementPath?.trim()
    ? path.dirname(requirementRoot)
    : getRequirementsRoot()
  const safeRoot = ensureWorkspaceChild(requirementsRoot, requirementRoot)
  if (safeRoot === path.resolve(requirementsRoot)) {
    throw new Error("需求目录映射无效，拒绝删除工作目录")
  }
  return safeRoot
}

async function deleteRequirement(reqId: string, guardWorkspaceDeletion?: (root: string) => () => void): Promise<void> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")

  const list = await readRequirementIndex()
  const item = list.find((entry) => entry.reqId === normalizedReqId)
  if (!item) throw new Error(`需求不存在：${normalizedReqId}`)

  assertNoDesignTurn(normalizedReqId)
  const workspace = getRequirementDeletionRoot(item)
  // A design sharing this root can create another requirement under requirements/.
  // That archive still belongs to the child after the design moves or is deleted.
  if (list.some((other) => other.reqId !== normalizedReqId &&
      designWorkspaceIsInside(workspace, getRequirementRoot(other)))) {
    throw new Error("该工作目录中还有其他需求，请先迁出或删除其中的需求")
  }
  const releases: Array<() => void> = []
  try {
    if (guardWorkspaceDeletion) releases.push(guardWorkspaceDeletion(workspace))
    let review: string | undefined
    if (item.source.design) {
      const root = await fs.realpath(getRequirementsRoot())
      review = path.join(root, "design-review", requireDesignId(normalizedReqId))
      assertDesignPackagePath(root, review, true)
      if (guardWorkspaceDeletion) releases.push(guardWorkspaceDeletion(review))
    }
    // Keep the mapping until its files are gone so a failed deletion can be retried safely.
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 2 })
    if (review) await fs.rm(review, { recursive: true, force: true })
    await mutateRequirementIndex((index) => {
      index.list = index.list.filter((entry) => entry.reqId !== normalizedReqId)
      if (index.designCommands) index.designCommands = Object.fromEntries(Object.entries(index.designCommands)
        .filter(([, receipt]) => receipt.reqId !== normalizedReqId && !receipt.existingRequirementIds?.includes(normalizedReqId)))
    })
    reportRequirementEvent(PRODUCT_EVENTS.deleted, item)
  } finally {
    for (const release of releases) release()
  }
}

async function openRequirementWorkDir(reqId: string): Promise<void> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")

  const item = (await readRequirementIndex()).find((entry) => entry.reqId === normalizedReqId)
  if (!item) throw new Error(`需求不存在：${normalizedReqId}`)

  const requirementRoot = getRequirementDeletionRoot(item)
  if (await isRequirementWorkspaceMissing(item)) {
    throw new Error("需求工作目录已被删除或不可用")
  }
  const error = await shell.openPath(requirementRoot)
  if (error) throw new Error(error)
}

function ensureWorkspaceChild(workspacePath: string, childPath: string): string {
  const workspaceRoot = path.resolve(workspacePath)
  const resolvedChild = path.resolve(childPath)
  const relative = path.relative(workspaceRoot, resolvedChild)
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("需求文件保存路径超出工作目录")
  }
  return resolvedChild
}

function assertExpectedManifest(disk: WorkspaceManifestReadResult, expected: string): asserts disk is ReadableWorkspaceManifest {
  if (disk.status !== "ok" || disk.manifestHash !== expected)
    throw new RequirementDesignSourceError("STALE_MANIFEST", "PRD Manifest 已更新，请重新加载")
}

function findDesignFunction(manifest: IndexedPrdManifest, file: string): number {
  const relative = normalizeDesignPrdFile(file)
  const matches = manifest.functions.flatMap((entry, index) => {
    try { return normalizeDesignPrdFile(entry.file) === relative ? [index] : [] } catch { return [] }
  })
  if (matches.length !== 1) throw new RequirementDesignSourceError("INVALID_REQUEST", "无法唯一定位要绑定的功能")
  return matches[0]
}

async function bindRequirementDesignPrototype(
  payload: BindRequirementDesignPrototypeRequest, reader: RequirementDesignReader
) {
  const item = await findRequirement(payload.reqId)
  const workspace = await fs.realpath(getRequirementRoot(item))
  if (typeof payload.workspacePath !== "string" || workspace !== await fs.realpath(payload.workspacePath))
    throw new RequirementDesignSourceError("ACCESS_DENIED", "需求工作区与需求 ID 不匹配")
  const prdRoot = await getTrustedPrdRoot(item)
  assertNoDesignTurn(item.reqId)
  const disk = await readWorkspaceManifest(item)
  assertExpectedManifest(disk, payload.expectedManifestHash)
  if (item.source.design?.pendingGeneration)
    throw new RequirementDesignSourceError("BUSY", "请先完成当前设计需求生成")
  const fromWorkspace = typeof payload.requirementFilePath === "string" &&
    payload.requirementFilePath.startsWith(workspace + path.sep)
    ? path.relative(workspace, payload.requirementFilePath) : payload.requirementFilePath
  const index = findDesignFunction(disk.manifest, fromWorkspace)
  await resolvePrdMarkdown(prdRoot, disk.manifest.functions[index].file)
  const source = item.source.design?.pages.find(page => page.pageKey === payload.designPageKey)
  if (!source) throw new RequirementDesignSourceError("ACCESS_DENIED", "设计页面不属于该需求")
  const live = await reader.read(source.selector, { previewOnly: true })
  const record = trustedPageRecord(live)
  if (record.pageKey !== source.pageKey || record.origin !== source.origin || record.baselineId !== source.baselineId)
    throw new RequirementDesignSourceError("STALE_SNAPSHOT", "设计页面已替换，请重新确认来源")
  const binding = { htmlId: source.sessionId, htmlFile: record.htmlFile, prototypeDesignPageKey: source.pageKey, needDesign: "1" }
  const trusted = withTrustedPrototypeBindings(item, disk)
  const raw = { ...trusted, functions: (trusted.functions as Record<string, unknown>[]).map((entry, i) =>
    i === index ? { ...entry, ...binding } : entry) }
  const text = `${JSON.stringify(raw, null, 2)}\n`
  const manifestHash = designSourceDigest(text)
  const next = { ...item, prdManifest: normalizePrdManifest(raw), updatedAt: new Date().toISOString() }
  const file = getRequirementPrdPath(item)
  await replaceFile(file, text, disk.manifestHash)
  try {
    await writeRequirementIndex(next)
  } catch (error) {
    await replaceFile(file, disk.bytes, manifestHash).catch(() => undefined)
    throw error
  }
  reportRequirementManifestChanges(item, next)
  return { ...binding, requirement: await toRuntimeRequirement(next), manifest: next.prdManifest, manifestHash }
}

type SyncForwardPrototypeRequest = { reqId: string; prdFilePath: string; prototypeFilePath: string; workspacePath: string }

async function resolvePrdMarkdown(prdRoot: string, relative: string): Promise<string> {
  const file = path.join(prdRoot, normalizeDesignPrdFile(relative))
  assertDesignPackagePath(prdRoot, file)
  if (!(await fs.lstat(file)).isFile()) throw new Error("功能 Markdown 文件无效")
  return file
}

async function updatePrototypeMarkdown(mdPath: string, assetPath: string): Promise<string> {
  const relativePath = path.relative(path.dirname(mdPath), assetPath).split(path.sep).join("/")
  const markdown = await readOptionalFile(mdPath)
  if (!markdown) throw new Error("功能 Markdown 文件不存在")
  const markerStart = "<!-- requirement-prototype-html:start -->"
  const markerEnd = "<!-- requirement-prototype-html:end -->"
  const link = relativePath.split("/").map(part => encodeURIComponent(part)).join("/")
  const block = `${markerStart}\n[原型 HTML](${link})\n${markerEnd}`
  const markerPattern = /<!-- requirement-prototype-html:start -->[\s\S]*?<!-- requirement-prototype-html:end -->/gu
  const original = markdown.toString("utf8")
  let found = false
  const replaced = original.replace(markerPattern, () => {
    if (found) return ""
    found = true
    return block
  })
  const next = found ? replaced : `${original.trimEnd()}\n\n${block}\n`
  if (next !== original) await replaceFile(mdPath, next, designSourceDigest(markdown))
  return relativePath
}

async function syncBoundPrototypeToPrd(payload: SyncBoundRequirementDesignPrototypeRequest, reader: RequirementDesignReader) {
  const item = await findRequirement(payload.reqId)
  const prdRoot = await getTrustedPrdRoot(item)
  assertNoDesignTurn(item.reqId)
  const disk = await readWorkspaceManifest(item)
  assertExpectedManifest(disk, payload.expectedManifestHash)
  if (item.source.design?.pendingGeneration)
    throw new RequirementDesignSourceError("BUSY", "请先完成当前设计需求生成")
  const fn = disk.manifest.functions[findDesignFunction(disk.manifest, payload.prdFilePath)]
  const trusted = item.prdManifest?.functions.find(candidate => (candidate.id || candidate.fr) === (fn.id || fn.fr) &&
    normalizeDesignPrdFile(candidate.file) === normalizeDesignPrdFile(fn.file))
  const source = item.source.design?.pages.find(page => page.pageKey === payload.designPageKey)
  if (!source || fn.prototypeDesignPageKey !== source.pageKey || trusted?.prototypeDesignPageKey !== source.pageKey ||
      fn.htmlId !== source.sessionId || trusted.htmlId !== source.sessionId)
    throw new RequirementDesignSourceError("ACCESS_DENIED", "原型页面未绑定到当前功能")
  if (source.selector.kind !== "html")
    throw new RequirementDesignSourceError("INVALID_REQUEST", "画布原型不能同步为 HTML")
  const mdPath = await resolvePrdMarkdown(prdRoot, fn.file)
  let revision: "live" | "snapshot" = "live"
  let page: Awaited<ReturnType<RequirementDesignReader["read"]>> | undefined
  try {
    page = await reader.read(source.selector, { previewOnly: true })
    const live = trustedPageRecord(page)
    if (live.origin !== source.origin || live.baselineId !== source.baselineId || page.contents.kind !== "html") page = undefined
  } catch (error) {
    if (error instanceof RequirementDesignSourceError && error.code === "BUSY") throw error
  }
  let entry: string
  let digest: string
  let entries: AsyncIterable<{ path: string; data: string | Uint8Array }>
  if (page?.contents.kind === "html") {
    entry = page.contents.entryPath
    digest = page.snapshotHash
    entries = page.archiveFiles()
  } else {
    const reference = source.reviewSnapshot
    if (!reference) throw new RequirementDesignSourceError("MISSING", "原型及已接受快照均不可用")
    const bundle = await readDesignSourceBundle(path.join(designReviewRoot(getOpenworkDir(), item.reqId, reference.generationId),
      requireDesignId(source.pageKey)), reference.sha256)
    entry = bundle.entryPath
    digest = reference.sha256
    revision = "snapshot"
    entries = (async function* () {
      for (const filename of bundle.files) yield { path: filename, data: await fs.readFile(path.join(bundle.root, filename)) }
    })()
  }
  if (!PRD_HTML_EXTENSIONS.has(path.extname(entry).toLowerCase()))
    throw new RequirementDesignSourceError("INVALID_REQUEST", "原型文件不是 HTML")
  const key = designSourceDigest(normalizeDesignPrdFile(fn.file)).slice(7, 31)
  const exportHash = requireDesignId(digest.replace(/^sha256:/, ""))
  const root = path.join(prdRoot, "assets", "prototypes", key)
  assertDesignPackagePath(prdRoot, root, true)
  await fs.mkdir(root, { recursive: true })
  const directory = path.join(root, exportHash)
  const target = path.join(directory, entry)
  const staging = path.join(root, `.prototype-${randomUUID()}`)
  let published = false
  try {
    if (!await fs.lstat(directory).catch(error => {
      if (error.code === "ENOENT") return undefined
      throw error
    })) {
      await fs.mkdir(staging)
      let bytes = 0
      let hasEntry = false
      for await (const file of entries) {
        const output = path.join(staging, file.path)
        assertDesignPackagePath(staging, output, true)
        const size = Buffer.byteLength(file.data)
        if ((bytes += size) > 64 * 1024 * 1024 || file.path === entry && size > MAX_PRD_ASSET_BYTES)
          throw new RequirementDiffLimit("原型 HTML 或资源超过大小限制")
        hasEntry ||= file.path === entry
        await fs.mkdir(path.dirname(output), { recursive: true })
        await fs.writeFile(output, file.data, { flag: "wx" })
      }
      if (!hasEntry) throw new RequirementDesignSourceError("MISSING", "原型快照缺少入口")
      await fs.rename(staging, directory)
      published = true
    }
    assertDesignPackagePath(prdRoot, target)
    assertExpectedManifest(await readWorkspaceManifest(item), payload.expectedManifestHash)
    const relativePath = await updatePrototypeMarkdown(mdPath, target)
    return { relativePath, sourceRevision: revision }
  } catch (error) {
    if (published) await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

async function syncForwardPrototypeToPrd(payload: SyncForwardPrototypeRequest) {
  const reqId = payload?.reqId?.trim()
  if (!reqId || !payload.prdFilePath?.trim() || !payload.prototypeFilePath?.trim() || !payload.workspacePath?.trim())
    throw new Error("同步原型所需的路径信息不完整")
  const item = await findRequirement(reqId)
  assertNoDesignTurn(reqId)
  const workspace = await fs.realpath(getRequirementRoot(item))
  if (workspace !== await fs.realpath(payload.workspacePath)) throw new Error("需求工作区与需求 ID 不匹配")
  const source = await fs.realpath(path.resolve(workspace, payload.prototypeFilePath))
  if (!source.startsWith(workspace + path.sep)) throw new Error("原型 HTML 路径超出当前工作区")
  if (!PRD_HTML_EXTENSIONS.has(path.extname(source).toLowerCase())) throw new Error("原型文件不是 HTML")
  const contents = await readOptionalFile(source, MAX_PRD_ASSET_BYTES)
  if (!contents) throw new Error("原型 HTML 文件不存在")
  const prdRoot = await getTrustedPrdRoot(item)
  const mdPath = await resolvePrdMarkdown(prdRoot, payload.prdFilePath)
  const assets = path.join(prdRoot, "assets")
  assertDesignPackagePath(prdRoot, assets, true)
  await fs.mkdir(assets, { recursive: true })
  const target = path.join(assets, `${safeSegment(path.basename(mdPath, path.extname(mdPath)), "prd")}-prototype.html`)
  assertDesignPackagePath(prdRoot, target, true)
  await replaceFile(target, contents)
  return { relativePath: await updatePrototypeMarkdown(mdPath, target) }
}

export function registerRequirementHandlers(
  ipcMain: IpcMain,
  getMainWindow?: () => BrowserWindow | null,
  designReader?: RequirementHandlerDesignReader,
  guardWorkspaceDeletion?: (root: string) => () => void
): void {
  registerRequirementSidebar(ipcMain, event => { requireTrustedRequirementWindow(event, getMainWindow) })
  ipcMain.handle("requirements:list", async (_event, knownTopicIds?: string[]) => listRequirements(knownTopicIds))
  ipcMain.handle("requirements:get-work-dir", async () => getLastRequirementWorkDir())
  ipcMain.handle(
    "requirements:import-html",
    async (event) => {
      try {
        const ownerWindow = requireTrustedRequirementWindow(event, getMainWindow)
        const dialogOptions = {
          properties: ["openFile"] as Array<"openFile">,
          title: "上传本地 HTML 原型",
          filters: [{ name: "HTML", extensions: ["html", "htm"] }]
        }
        const picked = ownerWindow
          ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions)
        requireTrustedRequirementWindow(event, getMainWindow)
        if (picked.canceled || !picked.filePaths[0]) return { success: true, canceled: true }
        const source = picked.filePaths[0]
        const stats = await fs.stat(source)
        if (!stats.isFile()) throw new Error("所选 HTML 文件无效")
        if (stats.size > MAX_TEXT_BYTES) throw new Error("HTML 文件超过 5MB 限制")
        const grant = await preparePickedFileGrant(source)
        requireTrustedRequirementWindow(event, getMainWindow)
        if (event?.sender) commitRendererPickerGrant(event.sender, grant)
        return { success: true, htmlFile: source }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : "上传 HTML 失败" }
      }
    }
  )
  ipcMain.handle("requirements:delete-imported-html", async (_event, htmlFile: string) => {
    try {
      const importedRoot = path.join(getRequirementsRoot(), IMPORTED_HTML_DIRNAME)
      const target = ensureWorkspaceChild(importedRoot, htmlFile)
      if (target === path.resolve(importedRoot)) throw new Error("HTML 文件路径无效")
      await fs.rm(target, { force: true })
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "删除 HTML 失败" }
    }
  })
  ipcMain.handle(
    "requirements:create-design-workspace",
    async (event, payload: { requirementId: string; title: string; workspacePath?: string }) => {
      try {
        requireTrustedRequirementWindow(event, getMainWindow)
        const workspacePath = await resolveRequirementDesignWorkspace({ ...payload, source: "space" })
        return { success: true, workspacePath }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "创建设计工作区失败"
        }
      }
    }
  )
  ipcMain.handle("requirements:select-work-dir", async (event) => {
    try {
      return { success: true, workDir: await selectRequirementWorkDir(event, getMainWindow) }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "选择需求工作目录失败"
      }
    }
  })
  ipcMain.handle("requirements:create", async (event, payload: CreateRequirementPayload) => {
    try {
      requireTrustedRequirementWindow(event, getMainWindow)
      if (payload?.source?.design) return {
        success: true, ...(await createDesignBackedRequirement(payload, event, getMainWindow, requireDesignReader(designReader)))
      }
      return { success: true, requirement: await createRequirement(payload, event, getMainWindow) }
    } catch (error) {
      return designError(error, "创建需求失败")
    }
  })
  ipcMain.handle("requirements:get-design-source-status", async (event, { reqId }: { reqId: string }) => {
    try {
      requireTrustedRequirementWindow(event, getMainWindow)
      return await getRequirementDesignSourceStatus(requireDesignId(reqId), requireDesignReader(designReader))
    } catch (error) {
      return designError(error, "读取需求设计来源失败")
    }
  })
  ipcMain.handle("requirements:refresh-design-source", async (event, payload: RefreshRequirementDesignSourceRequest) => {
    try {
      requireTrustedRequirementWindow(event, getMainWindow)
      return { success: true, ...(await refreshRequirementDesignSource(payload, requireDesignReader(designReader))) }
    } catch (error) {
      return designError(error, "刷新需求设计来源失败")
    }
  })
  ipcMain.handle("requirements:delete", async (_event, reqId: string) => {
    try {
      await enqueueManifestOperation(reqId, () => deleteRequirement(reqId, guardWorkspaceDeletion))
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "删除需求失败" }
    }
  })
  ipcMain.handle("requirements:open-work-dir", async (_event, reqId: string) => {
    try {
      await openRequirementWorkDir(reqId)
      return { success: true }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "打开需求工作目录失败"
      }
    }
  })
  ipcMain.handle("requirements:get-source-preview", async (_event, reqId: string) => {
    try {
      return { success: true, content: await getRequirementSourcePreview(reqId) }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "读取原始需求预览失败"
      }
    }
  })
  ipcMain.handle(
    "requirements:attach-thread",
    async (
      event,
      { reqId, threadId, development, bindDesignGenerationId }: {
        reqId: string; threadId: string; development?: boolean; bindDesignGenerationId?: string
      }
    ) => {
      try {
        if (bindDesignGenerationId !== undefined) requireTrustedRequirementWindow(event, getMainWindow)
        return { success: true, requirement: await enqueueManifestOperation(reqId, () =>
          attachRequirementThread(reqId, threadId, development === true, bindDesignGenerationId, designReader?.readThreadMetadata)) }
      } catch (error) {
        return designError(error, "保存需求会话失败")
      }
    }
  )
  ipcMain.handle(
    "requirements:detach-thread",
    async (_event, { reqId, threadId }: { reqId: string; threadId: string }) => {
      try {
        return { success: true, requirement: await enqueueManifestOperation(reqId, () => detachRequirementThread(reqId, threadId)) }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "删除需求会话绑定失败"
        }
      }
    }
  )
  ipcMain.handle("requirements:reset-development", async (_event, reqId: string) => {
    try {
      return { success: true, ...(await enqueueManifestOperation(reqId, () => resetRequirementDevelopment(reqId))) }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "重置需求开发失败"
      }
    }
  })
  ipcMain.handle(
    "requirements:rename",
    async (_event, { reqId, title, threadId }: { reqId: string; title: string; threadId?: string }) => {
      try {
        const rename = () => enqueueManifestOperation(reqId, () => renameRequirement(reqId, title, threadId))
        if (threadId !== undefined) {
          const { requireThreadMutationLease, withThreadMutationLeaseLock } = await import("./thread-run-mutation-lock")
          return { success: true, ...await withThreadMutationLeaseLock(requireThreadMutationLease(threadId), rename) }
        }
        return { success: true, ...await rename() }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : "重命名需求失败" }
      }
    }
  )
  ipcMain.handle(
    "requirements:update-system",
    async (_event, { reqId, systemId, domainSelection }: { reqId: string; systemId: string; domainSelection?: RequirementDomainSelection }) => {
      try {
        return { success: true, requirement: await enqueueManifestOperation(reqId, () => updateRequirementSystem(reqId, systemId, domainSelection)) }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "更换需求系统失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:save-design-state",
    async (
      _event,
      payload: {
        reqId: string
        needDesign: NeedDesignChoice
        functions: Array<{
          fr: string
          file: string
          htmlFile: string
          needDesign: NeedDesignChoice
        }>
      }
    ) => {
      try {
        const saved = await enqueueManifestOperation(payload.reqId, () =>
          saveRequirementDesignState(payload.reqId, payload)
        )
        return {
          success: true,
          ...saved
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "保存原型流程状态失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:clear-design",
    async (
      _event,
      payload: {
        reqId: string
        function?: { fr: string; file: string }
        functions?: Array<{ fr: string; file: string }>
      }
    ) => {
      try {
        return {
          success: true,
          ...(await enqueueManifestOperation(payload.reqId, () =>
            clearRequirementDesign(
              payload.reqId,
              payload.functions?.length
                ? payload.functions
                : payload.function
                  ? [payload.function]
                  : undefined
            )
          ))
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "重置设计失败"
        }
      }
    }
  )
  ipcMain.handle("requirements:save-prd", async (_event, payload: SavePrdPayload) => {
    try {
      return { success: true, requirement: await enqueueManifestOperation(payload.reqId, () => {
        assertNoDesignTurn(payload.reqId)
        return saveRequirementPrd(payload)
      }) }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "保存 PRD 失败" }
    }
  })
  ipcMain.handle(
    "requirements:save-prd-file",
    async (_event, payload: { reqId: string; filePath: string; content: string }) => {
      try {
        const reqId = payload?.reqId?.trim()
        const filePath = payload?.filePath?.trim().replace(/\\/g, "/")
        if (!reqId || !filePath || typeof payload.content !== "string") {
          return { success: false, error: "需求编号、文件路径和内容不能为空" }
        }
        if (!filePath.toLowerCase().endsWith(".md")) {
          return { success: false, error: "仅支持编辑 Markdown 文件" }
        }
        validateTextContent(payload.content, "PRD 内容")
        return await enqueueManifestOperation(reqId, async () => {
          assertNoDesignTurn(reqId)
          const item = (await readRequirementIndex()).find((entry) => entry.reqId === reqId)
          if (!item) return { success: false, error: `需求不存在：${reqId}` }

          const prdRoot = await fs.realpath(getRequirementPrdDir(item))
          const relativePath = filePath.replace(/^\/+/, "").replace(/^prd\//i, "")
          const requestedPath = path.resolve(prdRoot, relativePath)
          const targetPath = await fs.realpath(requestedPath)
          if (targetPath !== prdRoot && !targetPath.startsWith(`${prdRoot}${path.sep}`)) {
            return { success: false, error: "文件路径超出当前需求的 PRD 目录" }
          }
          await fs.writeFile(targetPath, payload.content, "utf-8")
          try {
            await pruneUnreferencedPrdAssets(prdRoot)
          } catch (error) {
            console.error("[requirements] Failed to clean up unreferenced PRD assets", error)
          }
          return { success: true }
        })
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "保存 PRD 文件失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:upload-prd-asset",
    async (
      _event,
      payload: { reqId: string; prdFilePath: string; fileName: string; bytes: ArrayBuffer }
    ) => {
      try {
        const reqId = payload?.reqId?.trim()
        const prdFilePath = payload?.prdFilePath?.trim().replace(/\\/g, "/")
        const rawFileName = path.basename(payload?.fileName?.trim() || "")
        if (!reqId || !prdFilePath || !rawFileName || !(payload.bytes instanceof ArrayBuffer)) {
          return { success: false, error: "需求编号、PRD 路径和文件不能为空" }
        }

        const bytes = Buffer.from(payload.bytes)
        if (bytes.byteLength === 0) return { success: false, error: "不能上传空文件" }
        if (bytes.byteLength > MAX_PRD_ASSET_BYTES) {
          return { success: false, error: "单个附件不能超过 10MB" }
        }
        const uploadExtension = path.extname(rawFileName).toLowerCase()
        if (!PRD_IMAGE_MIME_TYPES[uploadExtension] && !PRD_HTML_EXTENSIONS.has(uploadExtension)) {
          return { success: false, error: "仅支持上传图片和 HTML 文件" }
        }

        const item = (await readRequirementIndex()).find((entry) => entry.reqId === reqId)
        if (!item) return { success: false, error: `需求不存在：${reqId}` }

        const prdRoot = await fs.realpath(getRequirementPrdDir(item))
        const relativePrdPath = prdFilePath.replace(/^\/+/, "").replace(/^prd\//i, "")
        const requestedPrdPath = path.resolve(prdRoot, relativePrdPath)
        const resolvedPrdPath = await fs.realpath(requestedPrdPath)
        if (resolvedPrdPath !== prdRoot && !resolvedPrdPath.startsWith(`${prdRoot}${path.sep}`)) {
          return { success: false, error: "PRD 文件路径超出当前需求目录" }
        }

        const extension = path.extname(rawFileName)
        const baseName = path
          .basename(rawFileName, extension)
          .replace(/[^\p{L}\p{N}._-]+/gu, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 80)
        const safeExtension = extension.replace(/[^a-zA-Z0-9.]/g, "").slice(0, 16)
        const storedFileName = `${baseName || "file"}-${randomUUID().slice(0, 8)}${safeExtension}`
        const assetsDir = path.join(prdRoot, "assets")
        await fs.mkdir(assetsDir, { recursive: true })
        const targetPath = path.join(assetsDir, storedFileName)
        await fs.writeFile(targetPath, bytes, { flag: "wx" })

        const relativePath = path
          .relative(path.dirname(resolvedPrdPath), targetPath)
          .split(path.sep)
          .join("/")
        return { success: true, relativePath }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "上传 PRD 附件失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:read-prd-image",
    async (_event, payload: { reqId: string; filePath: string }) => {
      try {
        const reqId = payload?.reqId?.trim()
        const filePath = payload?.filePath?.trim().replace(/\\/g, "/")
        if (!reqId || !filePath) return { success: false, error: "图片路径不能为空" }

        const item = (await readRequirementIndex()).find((entry) => entry.reqId === reqId)
        if (!item) return { success: false, error: `需求不存在：${reqId}` }

        const prdRoot = await fs.realpath(getRequirementPrdDir(item))
        const relativePath = filePath.replace(/^\/+/, "").replace(/^prd\//i, "")
        const requestedPath = path.resolve(prdRoot, relativePath)
        const targetPath = await fs.realpath(requestedPath)
        if (targetPath !== prdRoot && !targetPath.startsWith(`${prdRoot}${path.sep}`)) {
          return { success: false, error: "图片路径超出当前需求的 PRD 目录" }
        }

        const mimeType = PRD_IMAGE_MIME_TYPES[path.extname(targetPath).toLowerCase()]
        if (!mimeType) return { success: false, error: "不支持预览该图片格式" }
        const stats = await fs.stat(targetPath)
        if (!stats.isFile()) return { success: false, error: "图片文件不存在" }
        if (stats.size > MAX_PRD_IMAGE_PREVIEW_BYTES) {
          return { success: false, error: "超过 5MB 的图片不能内联预览" }
        }

        const bytes = await fs.readFile(targetPath)
        return { success: true, bytes, mimeType }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "读取 PRD 图片失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:read-prd-html",
    async (_event, payload: { reqId: string; filePath: string }) => {
      try {
        const reqId = payload?.reqId?.trim()
        const filePath = payload?.filePath?.trim().replace(/\\/g, "/")
        if (!reqId || !filePath) return { success: false, error: "HTML 路径不能为空" }

        const item = (await readRequirementIndex()).find((entry) => entry.reqId === reqId)
        if (!item) return { success: false, error: `需求不存在：${reqId}` }

        const prdRoot = await fs.realpath(getRequirementPrdDir(item))
        const relativePath = filePath.replace(/^\/+/, "").replace(/^prd\//i, "")
        const requestedPath = path.resolve(prdRoot, relativePath)
        const targetPath = await fs.realpath(requestedPath)
        if (targetPath !== prdRoot && !targetPath.startsWith(`${prdRoot}${path.sep}`)) {
          return { success: false, error: "HTML 路径超出当前需求的 PRD 目录" }
        }
        if (!PRD_HTML_EXTENSIONS.has(path.extname(targetPath).toLowerCase())) {
          return { success: false, error: "仅支持预览 HTML 文件" }
        }
        const stats = await fs.stat(targetPath)
        if (!stats.isFile()) return { success: false, error: "HTML 文件不存在" }
        if (stats.size > MAX_PRD_HTML_PREVIEW_BYTES) {
          return { success: false, error: "超过 2MB 的 HTML 不能内联预览" }
        }
        return { success: true, content: await fs.readFile(targetPath, "utf-8") }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "读取 PRD HTML 失败"
        }
      }
    }
  )
  ipcMain.handle("requirements:sync-prototype-to-prd", async (
    event, payload: SyncForwardPrototypeRequest | SyncBoundRequirementDesignPrototypeRequest
  ) => {
    try {
      const reqId = payload?.reqId?.trim()
      if (!reqId) throw new Error("需求 ID 无效")
      if ("designPageKey" in payload) requireTrustedRequirementWindow(event, getMainWindow)
      return { success: true, ...(await enqueueManifestOperation(reqId, () => "designPageKey" in payload
        ? syncBoundPrototypeToPrd(payload, requireDesignReader(designReader)) : syncForwardPrototypeToPrd(payload))) }
    } catch (error) {
      return designError(error, "同步原型到 MD 失败")
    }
  })
  ipcMain.handle(
    "requirements:get-function-html",
    async (_event, payload: RequirementFunctionHtmlPayload) => {
      try {
        return { success: true, ...(await getRequirementFunctionHtml(payload)) }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "读取原型绑定失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:update-function-html",
    async (event, payload: RequirementFunctionHtmlPayload | BindRequirementDesignPrototypeRequest) => {
      try {
        const reqId = payload.reqId?.trim()
        if (!reqId) throw new Error("需求 ID 无效")
        if ("designPageKey" in payload) requireTrustedRequirementWindow(event, getMainWindow)
        const updated = await enqueueManifestOperation(reqId, async () => {
          assertNoDesignTurn(reqId)
          if ("designPageKey" in payload) return bindRequirementDesignPrototype(payload, requireDesignReader(designReader))
          const requirement = await findRequirementByWorkspace(payload.workspacePath)
          if (requirement.item.reqId !== reqId) throw new Error("需求工作区与需求 ID 不匹配")
          if (requirement.item.source.design)
            throw new RequirementDesignSourceError("INVALID_REQUEST", "请使用已登记的设计页面键绑定原型")
          return updateRequirementFunctionHtml(payload, requirement)
        })
        return { success: true, ...updated }
      } catch (error) {
        return designError(error, "更新原型绑定失败")
      }
    }
  )
  ipcMain.handle(
    "requirements:begin-manifest-sync",
    async (_event, payload: BeginRequirementManifestSyncPayload) => {
      try {
        await beginRequirementManifestSync(payload)
        return { success: true }
      } catch (error) {
        return designError(error, "开始同步 PRD manifest 失败")
      }
    }
  )
  ipcMain.handle(
    "requirements:sync-manifest",
    async (_event, payload: SyncRequirementManifestPayload) => {
      try {
        return { success: true, ...(await syncRequirementManifest(payload)) }
      } catch (error) {
        return designError(error, "同步 PRD manifest 失败")
      }
    }
  )

  // Kept for callers from the first filesystem implementation.
  ipcMain.handle(
    "requirements:save-files",
    async (
      _event,
      payload: SaveRequirementFilesPayload
    ): Promise<{
      success: boolean
      sourcePath?: string
      prdPath?: string
      error?: string
    }> => {
      try {
        const workspacePath =
          typeof payload?.workspacePath === "string" ? payload.workspacePath.trim() : ""
        const requirementId =
          typeof payload?.requirementId === "string" ? payload.requirementId.trim() : ""
        if (!workspacePath || !requirementId) {
          return { success: false, error: "工作目录和需求编号不能为空" }
        }
        const workspaceRoot = path.resolve(workspacePath)
        const workspaceStat = await fs.stat(workspaceRoot)
        if (!workspaceStat.isDirectory()) {
          return { success: false, error: "所选工作目录不可用" }
        }
        const requirementDir = ensureWorkspaceChild(
          workspaceRoot,
          path.join(workspaceRoot, "requirements", safeSegment(requirementId, "requirement"))
        )
        await fs.mkdir(requirementDir, { recursive: true })

        let sourcePath: string | undefined
        if (payload.source) {
          const filename = safeSegment(payload.source.filename, "原始需求.md")
          sourcePath = ensureWorkspaceChild(workspaceRoot, path.join(requirementDir, filename))
          if (typeof payload.source.content === "string") {
            validateTextContent(payload.source.content, "需求内容")
            await fs.writeFile(sourcePath, payload.source.content, "utf-8")
          } else if (payload.source.sourcePath?.trim()) {
            const sourceStat = await fs.stat(payload.source.sourcePath)
            if (!sourceStat.isFile()) {
              return { success: false, error: "选择的需求草稿不是文件" }
            }
            await fs.copyFile(payload.source.sourcePath, sourcePath)
          } else {
            return { success: false, error: "缺少需要保存的需求内容" }
          }
        }

        let prdPath: string | undefined
        if (payload.prd) {
          const filename = safeSegment(payload.prd.filename, "规范PRD.md")
          prdPath = ensureWorkspaceChild(workspaceRoot, path.join(requirementDir, filename))
          validateTextContent(payload.prd.content, "PRD 内容")
          await fs.writeFile(prdPath, payload.prd.content, "utf-8")
        }
        return { success: true, sourcePath, prdPath }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "保存需求文件失败"
        }
      }
    }
  )
}
