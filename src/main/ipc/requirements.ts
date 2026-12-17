import { BrowserWindow, type IpcMain, dialog, shell } from "electron"
import * as fs from "fs/promises"
import path from "path"
import { createHash, randomUUID } from "crypto"
import { REQUIREMENT_DEFAULT_SKILL_NAMES } from "../../shared/requirement-skills"
import { trackEvent } from "../services/event-reporter"
import { PRODUCT_EVENTS } from "../../shared/product-mode-operations"
import mammoth from "mammoth"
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
}

export type RequirementIndexItem = {
  reqId: string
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
}

export type IndexedPrdManifest = {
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
  functions: Array<{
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

export type RequirementRuntimeItem = RequirementIndexItem & {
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

type RequirementDomainSelection = { domain: { id: string; type: "DIGITAL_PRODUCT" | "IT_GROUP" | "TROOP"; name: string }; epicRequirementCode?: string }

type CreateRequirementPayload = {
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

  await Promise.all(
    assetFiles.map(async (assetPath) => {
      const referenced = markdownDocuments.some(({ filePath, content }) => {
        const relativePath = path
          .relative(path.dirname(filePath), assetPath)
          .split(path.sep)
          .join("/")
        const normalizedContent = content.replace(/\\/g, "/").toLocaleLowerCase("en-US")
        const normalizedRelativePath = relativePath.toLocaleLowerCase("en-US")
        return (
          normalizedContent.includes(normalizedRelativePath) ||
          normalizedContent.includes(encodeURI(normalizedRelativePath).toLocaleLowerCase("en-US"))
        )
      })
      if (!referenced) await fs.rm(assetPath)
    })
  )
}

type RequirementsIndexFile = {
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

function getRequirementWorkspacePath(workDir: string, reqId: string, title: string): string {
  return path.join(workDir, REQUIREMENTS_DIRNAME, safeSegment(`${reqId}-${title}`, "requirement"))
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
    return {
      ...item,
      threadIds: normalizedThreadIds,
      developmentThreadIds: getRequirementDevelopmentThreadIds(item),
      needDesign: normalizeNeedDesign(item.needDesign),
      source: {
        ...item.source,
        type: sourceType,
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

function normalizePrdManifest(value: unknown): IndexedPrdManifest {
  const source = isRecord(value) ? value : {}
  const prd = isRecord(source.prd) ? source.prd : {}
  const normalized = createEmptyPrdManifest()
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
      normalized.functions.push({
        ...(id ? { id } : {}),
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
  | { status: "ok"; raw: Record<string, unknown>; manifest: IndexedPrdManifest }
  | { status: "missing" }
  | { status: "invalid"; error: string }

async function readWorkspaceManifest(
  item: RequirementIndexItem
): Promise<WorkspaceManifestReadResult> {
  const manifestPath = getRequirementPrdPath(item)
  let content: string
  try {
    content = await fs.readFile(manifestPath, "utf-8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" }
    return {
      status: "invalid",
      error: error instanceof Error ? error.message : "读取 Manifest 失败"
    }
  }
  try {
    const raw: unknown = JSON.parse(content)
    if (!isRecord(raw) || !isRecord(raw.prd) || !Array.isArray(raw.functions)) {
      return { status: "invalid", error: "Manifest 的 prd 或 functions 字段格式不正确" }
    }
    return { status: "ok", raw, manifest: normalizePrdManifest(raw) }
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
  return {
    ...item,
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
  try {
    await fs.writeFile(indexPath, JSON.stringify({
      domain: type === "IT_GROUP" ? { id, type } : { id, type, name },
      ...(epicRequirementCode ? { epicRequirementCode } : {})
    }, null, 2) + "\n", { encoding: "utf-8", flag: item.domainIndexManaged ? "w" : "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("需求目录已有 index.json，无法覆盖现有文件")
    }
    throw error
  }
  item.domainIndexManaged = true
}

async function createRequirement(
  payload: CreateRequirementPayload,
  event?: Electron.IpcMainInvokeEvent,
  getMainWindow?: () => BrowserWindow | null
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
  const requirementPath = getRequirementWorkspacePath(workDir, reqId, title)
  const item: RequirementIndexItem = {
    reqId,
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
  }, () => {
    if (needsLiveGrant) {
      requireTrustedRequirementWindow(event, getMainWindow)
      if (!hasLivePickerGrant?.()) throw new Error("需求工作目录授权已失效")
    }
  })
  reportRequirementEvent(PRODUCT_EVENTS.created, item, { requirementName: item.title })
  return toRuntimeRequirement(item)
}

async function attachRequirementThread(
  reqId: string,
  threadId: string,
  development = false
): Promise<RequirementRuntimeItem> {
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === reqId)
  if (index < 0) throw new Error(`需求不存在：${reqId}`)
  const normalizedThreadId = threadId.trim()
  const currentThreadIds = getRequirementThreadIds(list[index])
  const currentDevelopmentThreadIds = getRequirementDevelopmentThreadIds(list[index])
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
  await writeRequirementIndex(next)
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
  return toRuntimeRequirement(next)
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
  const currentThreadIds = getRequirementThreadIds(list[index])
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

async function renameRequirement(reqId: string, title: string): Promise<RequirementRuntimeItem> {
  const normalizedReqId = reqId?.trim()
  const normalizedTitle = title?.trim()
  if (!normalizedReqId || !normalizedTitle) throw new Error("需求编号和名称不能为空")
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const next = { ...list[index], title: normalizedTitle, updatedAt: new Date().toISOString() }
  list[index] = next
  await writeRequirementIndex(next)
  return toRuntimeRequirement(next)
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
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const workspaceManifest = await readWorkspaceManifest(list[index])
  let indexedManifest = normalizePrdManifest(list[index].prdManifest)
  let manifestStatus: "updated" | "missing" | "invalid" =
    workspaceManifest.status === "ok" ? "updated" : workspaceManifest.status
  let manifestError: string | undefined
  if (workspaceManifest.status === "ok") {
    const mergedRaw = mergeManifestState(workspaceManifest.raw, state)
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
}> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")
  const list = await readRequirementIndex()
  const index = list.findIndex((item) => item.reqId === normalizedReqId)
  if (index < 0) throw new Error(`需求不存在：${normalizedReqId}`)
  const item = list[index]
  const workspaceManifest = await readWorkspaceManifest(item)
  if (workspaceManifest.status !== "ok") throw new Error("无法读取需求文件，请刷新后重试")
  const rawPrd = isRecord(workspaceManifest.raw.prd) ? workspaceManifest.raw.prd : {}
  const rawFunctions = workspaceManifest.raw.functions as unknown[]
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
    return selected ? { ...rawFunction, htmlFile: "", htmlId: "", needDesign: "" } : rawFunction
  })
  if (targetKeys && foundTargetKeys.size !== targetKeys.size)
    throw new Error("未找到需要重置的功能")
  const updatedRaw = {
    ...workspaceManifest.raw,
    prd: targets ? rawPrd : { ...rawPrd, needDesign: "", htmlFile: "", htmlId: "" },
    functions
  }
  const manifest = normalizePrdManifest(updatedRaw)
  await writeJsonAtomic(getRequirementPrdPath(item), updatedRaw)
  const next: RequirementIndexItem = {
    ...item,
    updatedAt: new Date().toISOString(),
    needDesign: targets ? item.needDesign : "",
    prdManifest: manifest
  }
  list[index] = next
  await writeRequirementIndex(next)
  reportRequirementManifestChanges(item, next)
  return { requirement: await toRuntimeRequirement(next), manifest }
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

async function listRequirements(): Promise<RequirementRuntimeItem[]> {
  return Promise.all((await readRequirementIndex()).map(toRuntimeRequirement))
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
  { threadId: string; requestId: string }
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
    latestManifestRequestByRequirement.set(normalizedReqId, {
      threadId: normalizedThreadId,
      requestId: payload.requestId.trim()
    })
  })
}

async function syncRequirementManifest(
  payload: SyncRequirementManifestPayload
): Promise<RequirementRuntimeItem> {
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

    // Loading a conversation is a read-only operation for the workspace manifest.
    // Normalize the file contents for the UI/index mirror, but never merge stale index
    // values back into the file or write the file from this query path.
    const manifest = normalizePrdManifest(payload.manifest)
    const next = {
      ...list[index],
      needDesign: manifest.prd.needDesign,
      prdManifest: manifest
    }
    if (JSON.stringify(next) !== JSON.stringify(list[index])) {
      const previous = list[index]
      list[index] = next
      await writeRequirementIndex(next)
      reportRequirementManifestChanges(previous, next)
    }
    return toRuntimeRequirement(next)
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

async function deleteRequirement(reqId: string): Promise<void> {
  const normalizedReqId = reqId?.trim()
  if (!normalizedReqId) throw new Error("需求编号不能为空")

  const list = await readRequirementIndex()
  const item = list.find((entry) => entry.reqId === normalizedReqId)
  if (!item) throw new Error(`需求不存在：${normalizedReqId}`)

  // Keep the mapping until its files are gone so a failed deletion can be retried safely.
  await fs.rm(getRequirementDeletionRoot(item), { recursive: true, force: true, maxRetries: 2 })
  await mutateRequirementIndex((index) => {
    index.list = index.list.filter((entry) => entry.reqId !== normalizedReqId)
  })
  reportRequirementEvent(PRODUCT_EVENTS.deleted, item)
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

export function registerRequirementHandlers(
  ipcMain: IpcMain,
  getMainWindow?: () => BrowserWindow | null
): void {
  ipcMain.handle("requirements:list", async () => listRequirements())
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
    async (_event, payload: { requirementId: string; title: string }) => {
      try {
        const workDir = await getLastRequirementWorkDir()
        if (!workDir) return { success: true, workspacePath: null }
        const workspacePath = getRequirementWorkspacePath(
          workDir,
          payload.requirementId,
          payload.title
        )
        await fs.mkdir(workspacePath, { recursive: true })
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
      return { success: true, requirement: await createRequirement(payload, event, getMainWindow) }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "创建需求失败" }
    }
  })
  ipcMain.handle("requirements:delete", async (_event, reqId: string) => {
    try {
      await deleteRequirement(reqId)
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
      _event,
      { reqId, threadId, development }: { reqId: string; threadId: string; development?: boolean }
    ) => {
      try {
        return {
          success: true,
          requirement: await attachRequirementThread(reqId, threadId, development === true)
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "保存需求会话失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:detach-thread",
    async (_event, { reqId, threadId }: { reqId: string; threadId: string }) => {
      try {
        return { success: true, requirement: await detachRequirementThread(reqId, threadId) }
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
      return { success: true, ...(await resetRequirementDevelopment(reqId)) }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "重置需求开发失败"
      }
    }
  })
  ipcMain.handle(
    "requirements:rename",
    async (_event, { reqId, title }: { reqId: string; title: string }) => {
      try {
        return { success: true, requirement: await renameRequirement(reqId, title) }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : "重命名需求失败" }
      }
    }
  )
  ipcMain.handle(
    "requirements:update-system",
    async (_event, { reqId, systemId, domainSelection }: { reqId: string; systemId: string; domainSelection?: RequirementDomainSelection }) => {
      try {
        return { success: true, requirement: await updateRequirementSystem(reqId, systemId, domainSelection) }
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
      return { success: true, requirement: await saveRequirementPrd(payload) }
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
  ipcMain.handle(
    "requirements:sync-prototype-to-prd",
    async (
      _event,
      payload: {
        reqId: string
        prdFilePath: string
        prototypeFilePath: string
        workspacePath: string
      }
    ) => {
      try {
        const reqId = payload?.reqId?.trim()
        const prdFilePath = payload?.prdFilePath?.trim().replace(/\\/g, "/")
        const prototypeFilePath = payload?.prototypeFilePath?.trim()
        const workspacePath = payload?.workspacePath?.trim()
        if (!reqId || !prdFilePath || !prototypeFilePath || !workspacePath) {
          return { success: false, error: "同步原型所需的路径信息不完整" }
        }

        const item = (await readRequirementIndex()).find((entry) => entry.reqId === reqId)
        if (!item) return { success: false, error: `需求不存在：${reqId}` }

        const workspaceRoot = await fs.realpath(workspacePath)
        const sourceCandidate = path.isAbsolute(prototypeFilePath)
          ? prototypeFilePath
          : path.resolve(workspaceRoot, prototypeFilePath)
        const sourcePath = await fs.realpath(sourceCandidate)
        if (sourcePath !== workspaceRoot && !sourcePath.startsWith(`${workspaceRoot}${path.sep}`)) {
          return { success: false, error: "原型 HTML 路径超出当前工作区" }
        }
        if (!PRD_HTML_EXTENSIONS.has(path.extname(sourcePath).toLowerCase())) {
          return { success: false, error: "原型文件不是 HTML" }
        }
        const sourceStats = await fs.stat(sourcePath)
        if (!sourceStats.isFile()) return { success: false, error: "原型 HTML 文件不存在" }
        if (sourceStats.size > MAX_PRD_ASSET_BYTES) {
          return { success: false, error: "原型 HTML 超过 10MB 限制" }
        }

        const prdRoot = await fs.realpath(getRequirementPrdDir(item))
        const relativePrdPath = prdFilePath.replace(/^\/+/, "").replace(/^prd\//i, "")
        const mdPath = await fs.realpath(path.resolve(prdRoot, relativePrdPath))
        if (mdPath !== prdRoot && !mdPath.startsWith(`${prdRoot}${path.sep}`)) {
          return { success: false, error: "MD 文件路径超出当前需求的 PRD 目录" }
        }

        const mdBaseName = path.basename(mdPath, path.extname(mdPath))
        const targetFileName = `${safeSegment(mdBaseName, "prd")}-prototype.html`
        const assetsDir = path.join(prdRoot, "assets")
        await fs.mkdir(assetsDir, { recursive: true })
        await fs.copyFile(sourcePath, path.join(assetsDir, targetFileName))

        const relativeAssetPath = path
          .relative(path.dirname(mdPath), path.join(assetsDir, targetFileName))
          .split(path.sep)
          .join("/")
        const markerStart = "<!-- requirement-prototype-html:start -->"
        const markerEnd = "<!-- requirement-prototype-html:end -->"
        const block = `${markerStart}\n[原型 HTML](${relativeAssetPath})\n${markerEnd}`
        const markdown = await fs.readFile(mdPath, "utf-8")
        const markerPattern =
          /<!-- requirement-prototype-html:start -->[\s\S]*?<!-- requirement-prototype-html:end -->/u
        const nextMarkdown = markerPattern.test(markdown)
          ? markdown.replace(markerPattern, block)
          : `${markdown.trimEnd()}\n\n${block}\n`
        if (nextMarkdown !== markdown) await fs.writeFile(mdPath, nextMarkdown, "utf-8")

        return { success: true, relativePath: relativeAssetPath }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "同步原型到 MD 失败"
        }
      }
    }
  )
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
    async (_event, payload: RequirementFunctionHtmlPayload) => {
      try {
        const reqId = payload.reqId?.trim()
        if (!reqId) throw new Error("需求 ID 无效")
        const updated = await enqueueManifestOperation(reqId, async () => {
          const requirement = await findRequirementByWorkspace(payload.workspacePath)
          if (requirement.item.reqId !== reqId) throw new Error("需求工作区与需求 ID 不匹配")
          return updateRequirementFunctionHtml(payload, requirement)
        })
        return { success: true, ...updated }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "更新原型绑定失败"
        }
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
        return {
          success: false,
          error: error instanceof Error ? error.message : "开始同步 PRD manifest 失败"
        }
      }
    }
  )
  ipcMain.handle(
    "requirements:sync-manifest",
    async (_event, payload: SyncRequirementManifestPayload) => {
      try {
        const requirement = await syncRequirementManifest(payload)
        return {
          success: true,
          requirement,
          manifest: normalizePrdManifest(payload.manifest)
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "同步 PRD manifest 失败"
        }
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
