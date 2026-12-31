import type { DesignImportBaselineRef } from "../../../shared/requirement-design-source.ts"
import { readRequirementBaseline } from "./requirement-baseline.ts"
import { parse } from "parse5"
import { defaultDesignTitle, defaultImportTitle } from "../../../shared/design-title.ts"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import {
  packageBatchLimits,
  packagePageTitles,
  type DesignPackageBatchInfo,
  type DesignArtifactPackageRef
} from "../../../shared/design-package.ts"
import { openStableFileHandle, readStableFileHandleBounded } from "../stable-file-handle.ts"
import { rankTemplateEntryPages } from "./template-packages.ts"
import {
  DEFAULT_PACKAGE_SIZE_LIMITS,
  MAX_PACKAGE_HTML_BYTES,
  extractZipStreaming,
  normalizePackageRelativePath
} from "./streaming-zip.ts"
import { auditPackageDependencies, copySingleHtmlWithDependencies } from "./package-dependencies.ts"
export const DESIGN_ARTIFACTS_DIR = ".cmb-design"
const STAGING_TTL_MS = 10 * 60_000
const STALE_STAGING_MS = 60 * 60_000

export function makeSafeDesignPackageId(value: string): string {
  const safe = String(value || "tab")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/^_+|_+$/g, "")
  return (safe || "tab").slice(0, 120)
}

function insideDirectory(rootDir: string, targetPath: string): boolean {
  const rootNorm = path.resolve(rootDir).toLowerCase()
  const targetNorm = path.resolve(targetPath).toLowerCase()
  return targetNorm === rootNorm || targetNorm.startsWith(rootNorm + path.sep)
}

function sameDirectory(left: string, right: string): boolean {
  if (path.relative(fs.realpathSync.native(left), fs.realpathSync.native(right)) === "") return true
  const a = fs.statSync(left, { bigint: true })
  const b = fs.statSync(right, { bigint: true })
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

function assertRealDirInsideWorkspace(workspaceRoot: string, dirPath: string): void {
  const realWorkspace = fs.realpathSync(workspaceRoot)
  if (fs.existsSync(dirPath)) {
    const stat = fs.lstatSync(dirPath)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`设计目录不可为符号链接或文件：${dirPath}`)
    }
    const realDir = fs.realpathSync(dirPath)
    const rel = path.relative(realWorkspace, realDir)
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`设计目录越界：${dirPath}`)
    }
  }
}

export function isValidPackageVersion(version: string | undefined | null): version is string {
  return typeof version === "string" && /^pkg_[a-zA-Z0-9_-]{4,80}$/.test(version)
}

export interface DesignArtifactLayout {
  workspaceRoot: string
  artifactsRoot: string
  artifactDir: string
  metadataPath: string
  versionsDir: string
  draftDir: string
  packageRoot: string
  entryRelativePath: string
  entryFilePath: string
  isPackage: boolean
  packageRef: DesignArtifactPackageRef | null
}

function readPackageRefFromMetadataFile(metadataPath: string): DesignArtifactPackageRef | null {
  try {
    if (!fs.lstatSync(metadataPath).isFile()) return null
    const parsed = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as {
      artifactPackage?: DesignArtifactPackageRef | null
    }
    const pkg = parsed?.artifactPackage
    if (pkg && isValidPackageVersion(pkg.version) && typeof pkg.entryPath === "string") {
      return {
        version: pkg.version,
        entryPath: normalizePackageRelativePath(pkg.entryPath),
        assetCount: Number.isFinite(pkg.assetCount) ? Math.max(0, Number(pkg.assetCount)) : 0,
        sourceKind: pkg.sourceKind ?? "zip"
      }
    }
  } catch {
    // Ignore unreadable metadata.
  }
  return null
}

export function resolveDesignArtifactLayout(input: {
  sessionId: string
  workspacePath?: string | null
  artifactPath?: string | null
  artifactPackage?: DesignArtifactPackageRef | null
  fallbackRootDir: string
}): DesignArtifactLayout {
  const workspace =
    typeof input.workspacePath === "string" && input.workspacePath.trim()
      ? input.workspacePath.trim()
      : input.fallbackRootDir
  const workspaceRoot = path.resolve(workspace)
  if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    throw new Error(`Design workspace is not available: ${workspaceRoot}`)
  }

  const artifactsRoot = path.resolve(workspaceRoot, DESIGN_ARTIFACTS_DIR)
  const safeDirName = makeSafeDesignPackageId(
    input.sessionId.endsWith("_design-main") ? input.sessionId : `${input.sessionId}_design-main`
  )
  const artifactDir = path.resolve(artifactsRoot, safeDirName)
  if (!insideDirectory(artifactsRoot, artifactDir)) {
    throw new Error(`Design artifact path escaped workspace: ${artifactDir}`)
  }
  assertRealDirInsideWorkspace(workspaceRoot, artifactsRoot)
  assertRealDirInsideWorkspace(workspaceRoot, artifactDir)

  const v2MetaPath = path.join(artifactDir, "artifact.json")
  const explicitPkg = input.artifactPackage
  const pkg =
    explicitPkg && isValidPackageVersion(explicitPkg.version)
      ? {
          ...explicitPkg,
          entryPath: normalizePackageRelativePath(explicitPkg.entryPath)
        }
      : readPackageRefFromMetadataFile(v2MetaPath)

  if (pkg) {
    const versionDir = path.resolve(artifactDir, "packages", pkg.version)
    const packageRoot = path.resolve(versionDir, "files")
    const entryFilePath = path.resolve(packageRoot, pkg.entryPath)
    if (!insideDirectory(packageRoot, entryFilePath)) {
      throw new Error(`设计入口路径越界：${pkg.entryPath}`)
    }
    return {
      workspaceRoot,
      artifactsRoot,
      artifactDir,
      metadataPath: v2MetaPath,
      versionsDir: path.join(artifactDir, "versions"),
      draftDir: path.join(artifactDir, "drafts"),
      packageRoot,
      entryRelativePath: pkg.entryPath,
      entryFilePath,
      isPackage: true,
      packageRef: pkg
    }
  }

  // Legacy v1 flat layout
  const defaultEntry = path.resolve(artifactDir, "index.html")
  let entryFilePath = defaultEntry
  if (typeof input.artifactPath === "string" && input.artifactPath.trim()) {
    const candidate = path.resolve(input.artifactPath.trim())
    if (insideDirectory(artifactsRoot, candidate)) {
      entryFilePath = candidate
    }
  }
  const flatRoot = path.dirname(entryFilePath)
  return {
    workspaceRoot,
    artifactsRoot,
    artifactDir,
    metadataPath: path.join(flatRoot, "artifact.json"),
    versionsDir: path.join(flatRoot, "versions"),
    draftDir: flatRoot,
    packageRoot: flatRoot,
    entryRelativePath: path.basename(entryFilePath),
    entryFilePath,
    isPackage: false,
    packageRef: null
  }
}

export function listPackageFilesRelative(filesRoot: string, maxItems = 5000): string[] {
  if (!fs.existsSync(filesRoot) || !fs.statSync(filesRoot).isDirectory()) return []
  const result: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name.startsWith(".draft-") ||
        entry.name.startsWith(".source-") ||
        entry.name.startsWith(".direct-") ||
        entry.name.startsWith(".patch-") ||
        entry.name.includes(".projection-")
      ) {
        continue
      }
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        result.push(path.relative(filesRoot, full).replace(/\\/g, "/"))
        if (result.length >= maxItems) return
      }
    }
  }
  walk(filesRoot)
  result.sort()
  return result
}

export function countPackageAssets(filesRoot: string, entryRelativePath: string): number {
  const files = listPackageFilesRelative(filesRoot)
  const normalizedEntry = normalizePackageRelativePath(entryRelativePath)
  return files.filter((item) => item !== normalizedEntry).length
}

function isTransientOrHostCleanupError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : ""
  return ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code)
}

export async function removeDirectoryWithRetry(dirPath: string): Promise<void> {
  await fsp.rm(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
}

async function moveDirectorySafe(sourceDir: string, targetDir: string): Promise<void> {
  fs.mkdirSync(path.dirname(targetDir), { recursive: true })
  try {
    await fsp.rename(sourceDir, targetDir)
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : ""
    if (code !== "EXDEV" && !isTransientOrHostCleanupError(error)) throw error
    await fsp.cp(sourceDir, targetDir, { recursive: true, force: false, errorOnExist: true })
    await removeDirectoryWithRetry(sourceDir).catch(() => undefined)
  }
}

export async function prepareDesignPackageFiles(
  sourcePath: string,
  filesDir: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  const isZip = /\.zip$/i.test(sourcePath)
  if (!isZip && !/\.html?$/i.test(sourcePath)) throw new Error("请选择 .html、.htm 或 .zip 文件")
  const prepared = isZip
    ? {
        ...(await extractZipStreaming(sourcePath, filesDir, undefined, signal)),
        missingAssets: [],
        outOfScopeAssets: []
      }
    : copySingleHtmlWithDependencies(sourcePath, filesDir)
  signal?.throwIfAborted()
  const pages = rankTemplateEntryPages(prepared.files)
  if (!pages.length) throw new Error("压缩包或文件中未找到 HTML 入口页面")
  return {
    ...prepared,
    sourceKind: isZip ? ("zip" as const) : ("html" as const),
    pages,
    defaultEntryPath: isZip ? pages[0] : path.basename(sourcePath)
  }
}

export function assertDesignPackagePath(root: string, target: string, allowMissing = false): void {
  const relative = path.relative(root, target)
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep))
    throw new Error("设计文件路径超出工作目录")
  let current = root
  for (const part of ["", ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part)
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error("设计文件路径不可包含符号链接")
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
  }
}

export async function copyDesignPackageFiles(
  root: string,
  files: Iterable<string>,
  directory: string,
  signal: AbortSignal,
  byteBudget = DEFAULT_PACKAGE_SIZE_LIMITS.maxTotalBytes
): Promise<string[]> {
  const limits = DEFAULT_PACKAGE_SIZE_LIMITS
  const copied: string[] = []
  let totalBytes = 0
  for (const relative of files) {
    signal.throwIfAborted()
    const name = normalizePackageRelativePath(relative)
    const source = path.join(root, name)
    assertDesignPackagePath(root, source)
    if (copied.length >= limits.maxFiles) throw new Error("设计页面资源超出数量限制")
    const opened = await openStableFileHandle(root, source, { rejectLeafSymlink: true })
    try {
      const limit = Math.min(
        byteBudget - totalBytes,
        limits.maxTotalBytes - totalBytes,
        /\.html?$/i.test(name) ? limits.maxHtmlBytes : limits.maxFileBytes
      )
      if (opened.size > limit) throw new Error("设计页面资源超出大小限制")
      const bytes = await readStableFileHandleBounded(opened, limit)
      signal.throwIfAborted()
      const destination = path.join(directory, name)
      assertDesignPackagePath(directory, destination, true)
      await fsp.mkdir(path.dirname(destination), { recursive: true })
      assertDesignPackagePath(directory, destination, true)
      await fsp.writeFile(destination, bytes, { flag: "wx", signal, mode: 0o600 })
      copied.push(name)
      totalBytes += bytes.length
    } finally {
      await opened.close()
    }
  }
  return copied
}

async function previewPageTitles(root: string, pages: string[], signal?: AbortSignal) {
  const titles: Record<string, string> = {}
  for (const page of pages.slice(0, 50)) {
    signal?.throwIfAborted()
    const file = await openStableFileHandle(root, path.join(root, page), {
      rejectLeafSymlink: true
    })
    try {
      const bytes = Buffer.alloc(Math.min(file.size, 8192))
      const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, 0)
      await file.assertPathIdentity()
      const doc = parse(bytes.toString("utf8", 0, bytesRead), { sourceCodeLocationInfo: true })
      const html = doc.childNodes.find((node) => node.nodeName === "html")
      const head =
        html && "childNodes" in html && html.childNodes.find((node) => node.nodeName === "head")
      const title =
        head && "childNodes" in head && head.childNodes.find((node) => node.nodeName === "title")
      if (!title || !("tagName" in title) || !title.sourceCodeLocation?.endTag) continue
      const text = title.childNodes.map((node) => ("value" in node ? node.value : "")).join("")
      const normalized = defaultDesignTitle(text.replace(/\s+/g, " "), "")
      if (normalized && !normalized.includes("\uFFFD")) titles[page] = normalized
    } finally {
      await file.close()
    }
  }
  return titles
}

export interface BatchStage {
  stageId: string
  workspaceRoot: string
  pages: string[]
  pageTitles: Record<string, string>
  defaultEntryPath: string
  info: DesignPackageBatchInfo
  signal: AbortSignal
  claim: () => void
  copy: (
    entryPath: string,
    directory: string,
    signal: AbortSignal
  ) => Promise<Awaited<ReturnType<typeof prepareDesignPackageFiles>> & { title: string }>
}

interface StagedPackageImport {
  batchInfo?: DesignPackageBatchInfo
  batch?: AbortController
  batchOnly?: boolean
  singleCanvas?: boolean
  onDiscard?: () => void
  stageId: string
  ownerId: number
  sourceKind: "html" | "zip"
  label: string
  detail: string
  stageDir: string
  filesDir: string
  workspaceRoot: string
  pages: string[]
  pageTitles: Record<string, string>
  defaultEntryPath: string
  files: string[]
  totalBytes: number
  missingAssets: string[]
  outOfScopeAssets: string[]
  warnings: string[]
  timer: ReturnType<typeof setTimeout>
  copying?: Promise<unknown>
}

export interface StagedCommitResult {
  packageRef: DesignArtifactPackageRef
  packageRoot: string
  entryFilePath: string
  html: string
  missingAssets: string[]
  outOfScopeAssets: string[]
  warnings: string[]
  rollback: () => Promise<void>
}

export interface DesignPackageServiceOptions {
  isPackageInUse?: (packageRoot: string) => boolean
  isExportInUse?: (dirPath: string) => boolean
}

export class DesignPackageService {
  private readonly staged = new Map<string, StagedPackageImport>()
  private readonly retiredVersionDirs = new Map<string, string>() // filesDir -> versionDir
  private readonly sessionFileOperations = new Map<string, "import" | "migration">()
  private readonly options: DesignPackageServiceOptions

  constructor(options: DesignPackageServiceOptions = {}) {
    this.options = options
  }

  assertSessionAvailable(id: string): void {
    const operation = this.sessionFileOperations.get(id)
    if (operation === "migration") throw new Error("该设计正在迁移工作区，请稍候")
    if (operation === "import") throw new Error("该设计正在导入，请稍候")
  }

  isMigrating(id: string): boolean {
    return this.sessionFileOperations.get(id) === "migration"
  }

  lockSession(id: string, operation: "import" | "migration"): () => void {
    this.assertSessionAvailable(id)
    this.sessionFileOperations.set(id, operation)
    return () => {
      this.sessionFileOperations.delete(id)
    }
  }

  private ensureArtifactsRoot(workspacePath: string): {
    workspaceRoot: string
    artifactsRoot: string
  } {
    const workspaceRoot = path.resolve(workspacePath)
    if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
      throw new Error(`工作目录不可用：${workspaceRoot}`)
    }
    const canonicalWorkspace = fs.realpathSync(workspaceRoot)
    const artifactsRoot = path.join(workspaceRoot, DESIGN_ARTIFACTS_DIR)
    fs.mkdirSync(artifactsRoot, { recursive: true })
    if (fs.lstatSync(artifactsRoot).isSymbolicLink()) {
      throw new Error("设计产物目录不可为符号链接")
    }
    if (fs.realpathSync(artifactsRoot) !== path.join(canonicalWorkspace, DESIGN_ARTIFACTS_DIR)) {
      throw new Error("设计产物目录越界")
    }
    return { workspaceRoot, artifactsRoot }
  }

  sweepStaleStagingDirs(workspacePath: string): void {
    try {
      const { artifactsRoot } = this.ensureArtifactsRoot(workspacePath)
      const now = Date.now()
      for (const entry of fs.readdirSync(artifactsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        if (
          [...this.staged.values()].some(
            (stage) => stage.stageDir === path.join(artifactsRoot, entry.name)
          )
        )
          continue
        if (!entry.name.startsWith(".import-staging-") && !entry.name.startsWith(".migrate-"))
          continue
        const full = path.join(artifactsRoot, entry.name)
        const stat = fs.statSync(full)
        if (now - stat.mtimeMs > STALE_STAGING_MS) {
          void removeDirectoryWithRetry(full).catch(() => undefined)
        }
      }
    } catch {
      // Best-effort cleanup only.
    }
  }

  async stageImport(
    ownerId: number,
    sourcePath: string,
    workspacePath: string,
    signal?: AbortSignal,
    onDiscard?: () => void
  ): Promise<{
    batchInfo?: DesignPackageBatchInfo
    stageId: string
    sourceKind: "html" | "zip"
    label: string
    detail: string
    pages: string[]
    defaultEntryPath: string
    fileCount: number
    totalBytes: number
    missingAssets: string[]
    outOfScopeAssets: string[]
    warnings: string[]
  }> {
    this.sweepStaleStagingDirs(workspacePath)
    const resolvedSource = path.resolve(sourcePath)
    const stat = fs.lstatSync(resolvedSource)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error("请选择实际的 HTML 或 ZIP 文件")
    }
    const isZip = /\.zip$/i.test(resolvedSource)
    const isHtml = /\.html?$/i.test(resolvedSource)
    if (!isZip && !isHtml) {
      throw new Error("请选择 .html、.htm 或 .zip 文件")
    }

    const { workspaceRoot, artifactsRoot } = this.ensureArtifactsRoot(workspacePath)
    const stageId = `stg_${randomUUID().replace(/-/g, "")}`
    const stageDir = path.join(artifactsRoot, `.import-staging-${stageId}`)
    const filesDir = path.join(stageDir, "files")
    fs.mkdirSync(filesDir, { recursive: true })

    try {
      const { files, totalBytes, missingAssets, outOfScopeAssets, pages, defaultEntryPath } =
        await prepareDesignPackageFiles(resolvedSource, filesDir, signal)
      signal?.throwIfAborted()
      const audit = auditPackageDependencies(filesDir, defaultEntryPath, files)
      const mergedMissing = Array.from(new Set([...missingAssets, ...audit.missingAssets]))
      const mergedOutOfScope = Array.from(new Set([...outOfScopeAssets, ...audit.outOfScopeAssets]))
      const warnings = Array.from(
        new Set([
          ...audit.warnings,
          ...(isHtml && mergedOutOfScope.length
            ? ["单选 HTML 无法读取上级目录或根路径资源，请使用 ZIP 导入。"]
            : [])
        ])
      )
      const label = path.basename(resolvedSource) || "HTML 页面"

      const previewTitles =
        isZip && pages.length > 1 ? await previewPageTitles(filesDir, pages, signal) : {}
      const normalizedTitles = packagePageTitles(pages, previewTitles)
      const batchInfo =
        isZip && pages.length > 1
          ? {
              totalBytes,
              fileCount: files.length,
              ...packageBatchLimits(totalBytes, files.length),
              // Keep the preview bounded, while retaining the complete normalized map
              // internally for the selected pages committed by the batch coordinator.
              pageTitles: Object.fromEntries(
                pages.slice(0, 50).map((page) => [page, normalizedTitles[page]])
              )
            }
          : undefined
      signal?.throwIfAborted()
      const timer = setTimeout(() => {
        void this.cancelStage(ownerId, stageId)
      }, STAGING_TTL_MS)
      timer.unref()

      this.staged.set(stageId, {
        stageId,
        batchInfo,
        onDiscard,
        ownerId,
        sourceKind: isZip ? "zip" : "html",
        label,
        detail: resolvedSource,
        stageDir,
        filesDir,
        workspaceRoot,
        pages,
        pageTitles: normalizedTitles,
        defaultEntryPath,
        files,
        totalBytes,
        missingAssets: mergedMissing,
        outOfScopeAssets: mergedOutOfScope,
        warnings,
        timer
      })

      return {
        ...(batchInfo && { batchInfo }),
        stageId,
        sourceKind: isZip ? "zip" : "html",
        label,
        detail: resolvedSource,
        pages,
        defaultEntryPath,
        fileCount: files.length,
        totalBytes,
        missingAssets: mergedMissing,
        outOfScopeAssets: mergedOutOfScope,
        warnings
      }
    } catch (error) {
      await removeDirectoryWithRetry(stageDir).catch(() => undefined)
      throw error
    }
  }

  async cancelStage(ownerId: number, stageId: string): Promise<boolean> {
    const item = this.staged.get(stageId)
    if (!item || item.ownerId !== ownerId) return false
    clearTimeout(item.timer)
    item.batch?.abort()
    this.staged.delete(stageId)
    await item.copying?.catch(() => undefined)
    await removeDirectoryWithRetry(item.stageDir).catch(() => undefined)
    item.onDiscard?.()
    return true
  }

  async withBatchStage<T>(
    ownerId: number,
    stageId: string,
    work: (lease: BatchStage) => Promise<T>
  ): Promise<T> {
    const stage = this.staged.get(stageId)
    if (!stage || stage.ownerId !== ownerId)
      throw new Error("导入任务已过期或不存在，请重新选择文件")
    if (!stage.batchInfo || stage.sourceKind !== "zip") throw new Error("请选择多页面 ZIP 文件")
    if (stage.copying || stage.singleCanvas) throw new Error("导入文件已被其他操作占用")
    clearTimeout(stage.timer)
    const abort = (stage.batch = new AbortController())
    const lease: BatchStage = {
      stageId,
      workspaceRoot: stage.workspaceRoot,
      pages: stage.pages,
      pageTitles: stage.pageTitles,
      defaultEntryPath: stage.defaultEntryPath,
      info: stage.batchInfo,
      signal: abort.signal,
      claim: () => {
        stage.batchOnly = true
      },
      copy: async (entryPath, directory, signal) => {
        if (stage.batch !== abort || !stage.pages.includes(entryPath))
          throw new Error("无效的离线页面入口")
        const combined = AbortSignal.any([signal, abort.signal])
        combined.throwIfAborted()
        const root = fs.realpathSync(stage.workspaceRoot)
        const filesDir = path.join(root, path.relative(stage.workspaceRoot, stage.filesDir))
        assertDesignPackagePath(root, filesDir)
        const files = await copyDesignPackageFiles(
          filesDir,
          stage.files,
          directory,
          combined,
          stage.totalBytes
        )
        combined.throwIfAborted()
        return {
          files,
          pages: stage.pages,
          totalBytes: stage.totalBytes,
          sourceKind: "zip",
          title: stage.label,
          defaultEntryPath: stage.defaultEntryPath,
          missingAssets: [],
          outOfScopeAssets: []
        }
      }
    }
    // Publish the exclusive promise before allowing any async filesystem work.
    const pending: Promise<T> = (stage.copying = Promise.resolve().then(() => work(lease))) as Promise<T>
    try {
      return await pending
    } finally {
      stage.copying = undefined
      stage.batch = undefined
      if (this.staged.get(stageId) === stage)
        stage.timer = setTimeout(
          () => void this.cancelStage(ownerId, stageId),
          STAGING_TTL_MS
        ).unref()
    }
  }

  async installStagedEntry(
    stage: BatchStage,
    input: {
      entryPath: string
      sessionId: string
      workspacePath: string
    }
  ): Promise<StagedCommitResult> {
    stage.signal.throwIfAborted()
    const { entryPath, sessionId, workspacePath } = input
    if (!stage.pages.includes(entryPath) || !/^ds_[\w-]+$/.test(sessionId))
      throw new Error("无效的导入入口或设计 ID")
    const { artifactsRoot } = this.ensureArtifactsRoot(workspacePath)
    const artifact = path.join(artifactsRoot, makeSafeDesignPackageId(sessionId + "_design-main"))
    await fsp.mkdir(artifact, { mode: 0o700 })
    const version = "pkg_" + randomUUID().replaceAll("-", "").slice(0, 16)
    const packageRoot = path.join(artifact, "packages", version, "files")
    const rollback = async () => {
      assertDesignPackagePath(artifactsRoot, artifact, true)
      await removeDirectoryWithRetry(artifact)
    }
    try {
      await fsp.mkdir(packageRoot, { recursive: true, mode: 0o700 })
      assertDesignPackagePath(artifactsRoot, packageRoot)
      const { files } = await stage.copy(entryPath, packageRoot, stage.signal)
      const entryFilePath = path.join(packageRoot, entryPath)
      const handle = await openStableFileHandle(packageRoot, entryFilePath, {
        rejectLeafSymlink: true
      })
      let html: string
      try {
        html = (await readStableFileHandleBounded(handle, MAX_PACKAGE_HTML_BYTES)).toString("utf8")
      } finally {
        await handle.close()
      }
      stage.signal.throwIfAborted()
      if (!html.trim()) throw new Error("入口 HTML 内容为空")
      const audit = auditPackageDependencies(packageRoot, entryPath, files)
      return {
        packageRef: { version, entryPath, sourceKind: "zip", assetCount: files.length - 1 },
        packageRoot,
        entryFilePath,
        html,
        ...audit,
        rollback
      }
    } catch (error) {
      await rollback()
      throw error
    }
  }

  async copyStagedEntry(
    ownerId: number,
    stageId: string,
    entry: string,
    workspace: string,
    directory: string,
    signal: AbortSignal,
    batchSignal?: AbortSignal
  ): Promise<Awaited<ReturnType<typeof prepareDesignPackageFiles>> & { title: string }> {
    const stage = this.requireStage(ownerId, stageId, workspace, batchSignal)
    if (!stage.pages.includes(entry)) throw new Error("无效的离线页面入口")
    const root = path.join(
      fs.realpathSync(stage.workspaceRoot),
      path.relative(stage.workspaceRoot, stage.filesDir)
    )
    assertDesignPackagePath(fs.realpathSync(stage.workspaceRoot), root)
    const copying = copyDesignPackageFiles(root, stage.files, directory, signal)
    stage.copying = copying
    try {
      const files = await copying
      if (this.staged.get(stageId) !== stage) throw new Error("导入任务已取消")
      stage.singleCanvas = true
      return { ...stage, files, title: stage.label }
    } finally {
      stage.copying = undefined
    }
  }

  stagedImportTitle(ownerId: number, stageId: string, workspace: string) {
    return defaultImportTitle(this.requireStage(ownerId, stageId, workspace).label, "HTML 页面")
  }

  private requireStage(
    ownerId: number,
    stageId: string,
    workspace: string,
    batchSignal?: AbortSignal
  ): StagedPackageImport {
    const stage = this.staged.get(stageId)
    if (!stage || stage.ownerId !== ownerId)
      throw new Error("导入任务已过期或不存在，请重新选择文件")
    if (!sameDirectory(stage.workspaceRoot, workspace)) throw new Error("导入任务工作目录已切换")
    const batchLease = batchSignal !== undefined && stage.batch?.signal === batchSignal
    if (stage.batchOnly && !batchLease) throw new Error("该文件已用于批量导入，请重新选择文件")
    if (stage.copying && !batchLease) throw new Error("正在读取导入文件，请稍后重试")
    return stage
  }

  async cancelOwner(ownerId: number): Promise<void> {
    const ids = [...this.staged.values()]
      .filter((item) => item.ownerId === ownerId)
      .map((item) => item.stageId)
    await Promise.all(ids.map((id) => this.cancelStage(ownerId, id)))
  }

  async commitStage(
    ownerId: number,
    input: {
      stageId: string
      entryPath: string
      sessionId: string
      workspacePath: string
    }
  ): Promise<StagedCommitResult> {
    const stage = this.requireStage(ownerId, input.stageId, input.workspacePath)
    const normalizedEntry = normalizePackageRelativePath(input.entryPath)
    if (!stage.pages.includes(normalizedEntry)) {
      throw new Error(`选择的入口页面不存在于当前包中：${input.entryPath}`)
    }

    const entryInStage = path.join(stage.filesDir, normalizedEntry)
    const canonicalWorkspace = fs.realpathSync(stage.workspaceRoot)
    for (const file of stage.files) {
      assertDesignPackagePath(
        canonicalWorkspace,
        path.join(canonicalWorkspace, path.relative(stage.workspaceRoot, stage.filesDir), file)
      )
    }
    const entryStat = fs.lstatSync(entryInStage)
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      throw new Error("入口 HTML 文件无效")
    }
    if (entryStat.size > MAX_PACKAGE_HTML_BYTES) {
      throw new Error("入口 HTML 超过 5 MB 限制")
    }
    const html = fs.readFileSync(entryInStage, "utf8")
    if (!html.trim()) {
      throw new Error("入口 HTML 内容为空")
    }

    const { artifactsRoot } = this.ensureArtifactsRoot(input.workspacePath)
    const safeSessionDir = makeSafeDesignPackageId(`${input.sessionId}_design-main`)
    const artifactDir = path.join(artifactsRoot, safeSessionDir)
    const version = `pkg_${randomUUID().replace(/-/g, "").slice(0, 16)}`
    const versionDir = path.join(artifactDir, "packages", version)
    const installedFilesDir = path.join(versionDir, "files")
    const entryFilePath = path.join(installedFilesDir, normalizedEntry)
    assertDesignPackagePath(
      fs.realpathSync(artifactsRoot),
      path.join(fs.realpathSync(artifactsRoot), path.relative(artifactsRoot, versionDir)),
      true
    )
    const audit = auditPackageDependencies(stage.filesDir, normalizedEntry, stage.files)

    clearTimeout(stage.timer)
    this.staged.delete(stage.stageId)
    try {
      await moveDirectorySafe(stage.stageDir, versionDir)
    } catch (error) {
      await removeDirectoryWithRetry(stage.stageDir).catch(() => undefined)
      throw error
    }

    const missingAssets = Array.from(
      new Set([
        ...(normalizedEntry === stage.defaultEntryPath ? stage.missingAssets : []),
        ...audit.missingAssets
      ])
    )
    const outOfScopeAssets = Array.from(
      new Set([
        ...(normalizedEntry === stage.defaultEntryPath ? stage.outOfScopeAssets : []),
        ...audit.outOfScopeAssets
      ])
    )
    const warnings = Array.from(
      new Set([
        ...audit.warnings,
        ...(stage.sourceKind === "html" && outOfScopeAssets.length
          ? ["单选 HTML 无法读取上级目录或根路径资源，请使用 ZIP 导入。"]
          : [])
      ])
    )

    const assetCount = stage.files.filter((file) => file !== normalizedEntry).length
    return {
      packageRef: {
        version,
        entryPath: normalizedEntry,
        assetCount,
        sourceKind: stage.sourceKind
      },
      packageRoot: installedFilesDir,
      entryFilePath,
      html,
      missingAssets,
      outOfScopeAssets,
      warnings,
      rollback: async () => {
        await removeDirectoryWithRetry(versionDir).catch(() => undefined)
      }
    }
  }

  retirePackageRoot(filesRoot: string): void {
    const resolvedFiles = path.resolve(filesRoot)
    const versionDir = path.dirname(resolvedFiles)
    if (!isValidPackageVersion(path.basename(versionDir))) return
    this.retiredVersionDirs.set(resolvedFiles, versionDir)
    this.tryCleanupRetired(resolvedFiles)
  }

  async tryCleanupRetired(filesRoot?: string): Promise<void> {
    const targets = filesRoot
      ? [[path.resolve(filesRoot), this.retiredVersionDirs.get(path.resolve(filesRoot))] as const]
      : [...this.retiredVersionDirs.entries()]
    const cleanups: Array<Promise<void>> = []
    for (const [resolvedFiles, versionDir] of targets) {
      if (!versionDir) continue
      if (this.options.isPackageInUse?.(resolvedFiles)) continue
      this.retiredVersionDirs.delete(resolvedFiles)
      cleanups.push(removeDirectoryWithRetry(versionDir).catch(() => undefined))
    }
    if (cleanups.length > 0) {
      await Promise.all(cleanups)
    }
  }

  async migrateSessionArtifacts(input: {
    sessionId: string
    oldWorkspacePath: string
    newWorkspacePath: string
    artifactPackage?: DesignArtifactPackageRef | null
    artifactPath?: string | null
    requirementBaseline?: DesignImportBaselineRef
    requireVacantDestination?: boolean
  }): Promise<{
    newArtifactPath: string | null
    commitCleanup: (retainSource?: boolean) => Promise<void>
    rollback: () => Promise<void>
  }> {
    const unlock = this.lockSession(input.sessionId, "migration")
    const cleanups: Array<() => Promise<void>> = []
    const oldCleanups: Array<() => Promise<void>> = []
    const rollbacks: Array<() => Promise<void>> = []
    let finished = false
    const finish = async (actions: Array<() => Promise<void>>) => {
      if (finished) return
      finished = true
      try {
        for (const action of actions) await action().catch(() => undefined)
      } finally {
        unlock()
      }
    }
    try {
      // A junction, symlink or different casing can name the same physical workspace.
      if (
        fs.existsSync(input.oldWorkspacePath) &&
        sameDirectory(input.oldWorkspacePath, input.newWorkspacePath)
      ) {
        let newArtifactPath = input.artifactPath ?? null
        if (input.artifactPackage) {
          newArtifactPath = resolveDesignArtifactLayout({
            sessionId: input.sessionId,
            workspacePath: input.newWorkspacePath,
            artifactPackage: input.artifactPackage,
            fallbackRootDir: input.newWorkspacePath
          }).entryFilePath
        } else if (input.artifactPath) {
          // Legacy entries may use a third spelling of the workspace path.
          let ancestor = path.dirname(path.resolve(input.artifactPath))
          while (ancestor !== path.dirname(ancestor)) {
            if (fs.existsSync(ancestor) && sameDirectory(ancestor, input.oldWorkspacePath)) {
              newArtifactPath = path.resolve(
                input.newWorkspacePath,
                path.relative(ancestor, input.artifactPath)
              )
              break
            }
            ancestor = path.dirname(ancestor)
          }
        }
        return { newArtifactPath, commitCleanup: () => finish([]), rollback: () => finish([]) }
      }
      const oldRoot = path.resolve(input.oldWorkspacePath, DESIGN_ARTIFACTS_DIR)
      const newMeta = this.ensureArtifactsRoot(input.newWorkspacePath)
      const safeMain = makeSafeDesignPackageId(`${input.sessionId}_design-main`)
      const safeCtx = makeSafeDesignPackageId(input.sessionId)
      const oldMainDir = path.join(oldRoot, safeMain)
      const newMainDir = path.join(newMeta.artifactsRoot, safeMain)
      const oldCtxDir = path.join(oldRoot, safeCtx)
      const newCtxDir = path.join(newMeta.artifactsRoot, safeCtx)
      const assertVacant = (directory: string) => {
        if (input.requireVacantDestination && fs.lstatSync(directory, { throwIfNoEntry: false }))
          throw new Error("目标需求工作目录已存在该设计的产物")
      }
      const copyOptions = {
        recursive: true,
        filter: input.requireVacantDestination
          ? async (source: string) => {
              const stat = await fsp.lstat(source)
              if (stat.isDirectory() || stat.isFile()) return true
              throw new Error("设计产物包含不支持的链接或文件")
            }
          : undefined
      }
      assertVacant(newMainDir)
      assertVacant(newCtxDir)
      if (fs.existsSync(oldMainDir)) assertDesignPackagePath(input.oldWorkspacePath, oldMainDir)

      let newArtifactPath = input.artifactPath ?? null

      if (fs.existsSync(oldMainDir) && fs.statSync(oldMainDir).isDirectory()) {
        if (this.options.isExportInUse?.(oldMainDir)) {
          throw new Error("当前包正在导出，无法切换工作区")
        }
        const tempMainDir = path.join(
          newMeta.artifactsRoot,
          `.migrate-${safeMain}-${randomUUID().slice(0, 8)}`
        )
        rollbacks.push(() => removeDirectoryWithRetry(tempMainDir))
        await fsp.cp(oldMainDir, tempMainDir, copyOptions)
        if (input.requirementBaseline)
          await readRequirementBaseline(tempMainDir, input.requirementBaseline)

        assertVacant(newMainDir)
        if (fs.existsSync(newMainDir)) {
          const backupDir = path.join(
            newMeta.artifactsRoot,
            `.migrate-backup-${safeMain}-${randomUUID().slice(0, 8)}`
          )
          await moveDirectorySafe(newMainDir, backupDir)
          cleanups.push(() => removeDirectoryWithRetry(backupDir))
          rollbacks.push(async () => {
            if (!fs.existsSync(newMainDir) && fs.existsSync(backupDir)) {
              await moveDirectorySafe(backupDir, newMainDir)
            }
          })
        }

        await moveDirectorySafe(tempMainDir, newMainDir)
        rollbacks.push(() => removeDirectoryWithRetry(newMainDir))
        oldCleanups.push(() => removeDirectoryWithRetry(oldMainDir))

        if (input.artifactPackage && isValidPackageVersion(input.artifactPackage.version)) {
          const entry = path.join(
            newMainDir,
            "packages",
            input.artifactPackage.version,
            "files",
            normalizePackageRelativePath(input.artifactPackage.entryPath)
          )
          if (!fs.existsSync(entry)) {
            throw new Error("迁移工作区后未找到入口 HTML 文件")
          }
          newArtifactPath = entry
        } else if (input.artifactPath) {
          const rel = path.relative(oldMainDir, path.resolve(input.artifactPath))
          if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
            newArtifactPath = path.join(newMainDir, rel)
          }
        }

        if (newArtifactPath) {
          const metaPath = path.join(newMainDir, "artifact.json")
          if (fs.existsSync(metaPath) && fs.statSync(metaPath).isFile()) {
            try {
              const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>
              if (meta && typeof meta === "object" && !Array.isArray(meta)) {
                meta.htmlPath = newArtifactPath
                fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8")
              }
            } catch {
              // Best-effort metadata update.
            }
          }
        }
      }

      if (input.requirementBaseline && !fs.existsSync(oldMainDir))
        throw new Error("无法找到需迁移的设计基线")
      if (fs.existsSync(oldCtxDir) && fs.statSync(oldCtxDir).isDirectory()) {
        assertDesignPackagePath(input.oldWorkspacePath, oldCtxDir)
        const tempCtx = path.join(
          newMeta.artifactsRoot,
          `.migrate-${safeCtx}-${randomUUID().slice(0, 8)}`
        )
        rollbacks.push(() => removeDirectoryWithRetry(tempCtx))
        await fsp.cp(oldCtxDir, tempCtx, copyOptions)
        assertVacant(newCtxDir)
        if (!fs.existsSync(newCtxDir)) {
          await moveDirectorySafe(tempCtx, newCtxDir)
          rollbacks.push(() => removeDirectoryWithRetry(newCtxDir))
          oldCleanups.push(() => removeDirectoryWithRetry(oldCtxDir))
        } else {
          await removeDirectoryWithRetry(tempCtx)
        }
      }

      return {
        newArtifactPath,
        commitCleanup: (retainSource) =>
          finish(retainSource ? cleanups : [...cleanups, ...oldCleanups]),
        rollback: () => finish(rollbacks.reverse())
      }
    } catch (error) {
      await finish(rollbacks.reverse())
      throw error
    }
  }
}
