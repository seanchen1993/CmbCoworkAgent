import { lstat, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { WebContents } from "electron"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { findProtectedMarketRoot } from "./market-content"
import { isProtectedPath } from "./external-file-read-tokens"
import {
  openStableFileHandle,
  readStableFileHandleBounded,
  type PinnedDirectoryConstraint
} from "./stable-file-handle"
import {
  canonicalPathKey,
  isAbsoluteProvenancePath,
  type PathProvenance
} from "./workspace-metadata"

const MAX_PICKED_FILES_PER_SENDER = 500
const MAX_PICKED_DIRECTORIES_PER_SENDER = 200

type Sender = Pick<WebContents, "id" | "on" | "once">
type PickerGrant =
  | { kind: "file"; path: string; directory: PinnedDirectoryConstraint }
  | { kind: "directory"; path: string; directory: PinnedDirectoryConstraint }

export type ConfiguredRendererRoot = PathProvenance & { subpath?: string }

type FileIdentity = { dev: bigint; ino: bigint }

export class RendererFileAccessDeniedError extends Error {
  constructor(
    message: string,
    readonly reason: "access-denied" | "protected"
  ) {
    super(message)
    this.name = "RendererFileAccessDeniedError"
  }
}

const grantsBySender = new Map<
  number,
  {
    files: Map<string, PickerGrant>
    directories: Map<string, PickerGrant>
  }
>()
const trackedSenders = new WeakSet<Sender>()

function normalizePathKey(filePath: string): string {
  return canonicalPathKey(path.resolve(filePath))
}

function normalizeFileName(fileName: string): string {
  return process.platform === "win32" ? fileName.toLowerCase() : fileName
}

function isValidPathSyntax(value: unknown): value is string {
  return isAbsoluteProvenancePath(value)
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(normalizePathKey(root), normalizePathKey(candidate))
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function sameIdentity(a: FileIdentity | null, b: FileIdentity | null): boolean {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino)
}

async function getStatIdentity(targetPath: string): Promise<FileIdentity | null> {
  return stat(targetPath, { bigint: true }).catch(() => null)
}

async function collectAncestorIdentities(targetPath: string): Promise<FileIdentity[]> {
  const identities: FileIdentity[] = []
  for (let current = path.resolve(targetPath); ; current = path.dirname(current)) {
    const identity = await getStatIdentity(current)
    if (identity) identities.push(identity)
    if (path.dirname(current) === current) return identities
  }
}

async function isProtectedDirectory(
  candidatePath: string,
  requestedPath = candidatePath
): Promise<boolean> {
  if (!isValidPathSyntax(candidatePath)) return true
  const resolved = path.resolve(candidatePath)
  if (resolved === path.parse(resolved).root) return true
  if (isProtectedPath(resolved) || findProtectedMarketRoot(resolved)) {
    return true
  }

  const dataRoot = path.resolve(getCmbCoworkAgentDataRoot())
  if (isPathInside(resolved, dataRoot)) {
    return true
  }

  const [homeId, dataRootId, dataRootAncestors, candidateId, candidateAncestors] =
    await Promise.all([
      getStatIdentity(homedir()),
      getStatIdentity(dataRoot),
      collectAncestorIdentities(dataRoot),
      getStatIdentity(resolved),
      collectAncestorIdentities(resolved)
    ])

  if (candidateId && homeId && sameIdentity(candidateId, homeId)) {
    return true
  }
  if (candidateId && dataRootId && sameIdentity(candidateId, dataRootId)) {
    return true
  }
  if (candidateId && dataRootAncestors.some((ancestor) => sameIdentity(candidateId, ancestor))) {
    return true
  }
  if (
    isPathInside(dataRoot, resolved) ||
    (dataRootId && candidateAncestors.some((ancestor) => sameIdentity(dataRootId, ancestor)))
  ) {
    return !(await permitsKnowledgePath(dataRoot, requestedPath, resolved))
  }
  // If dataRoot does not exist yet on disk, still block aliases of dataRoot itself
  // (e.g. /System/Volumes/Data/Users/<user>/.cmbcoworkagent) by checking its parent's inode.
  if (!dataRootId) {
    const [dataRootParentId, candidateParentId] = await Promise.all([
      getStatIdentity(path.dirname(dataRoot)),
      getStatIdentity(path.dirname(resolved))
    ])
    if (
      dataRootParentId &&
      candidateParentId &&
      sameIdentity(dataRootParentId, candidateParentId) &&
      normalizeFileName(path.basename(resolved)) === normalizeFileName(path.basename(dataRoot))
    ) {
      return true
    }
  }

  // An external directory reached through an app-data symlink is still protected.
  return (
    normalizePathKey(requestedPath) !== normalizePathKey(resolved) &&
    (await isInsideDataRoot(requestedPath)) &&
    !(await permitsKnowledgePath(dataRoot, requestedPath, resolved))
  )
}

function isSensitiveFile(filePath: string): boolean {
  return isProtectedPath(filePath) || Boolean(findProtectedMarketRoot(filePath))
}

async function isInsideDataRoot(filePath: string): Promise<boolean> {
  const dataRoot = getCmbCoworkAgentDataRoot()
  if (isPathInside(dataRoot, filePath)) return true
  const identity = await getStatIdentity(dataRoot)
  if (!identity) return false
  return (await collectAncestorIdentities(path.dirname(filePath))).some((ancestor) =>
    sameIdentity(identity, ancestor)
  )
}

function isKnowledgeDescendant(dataRoot: string, candidate: string): boolean {
  const knowledgeRoot = path.join(dataRoot, "knowledge")
  return (
    normalizePathKey(candidate) !== normalizePathKey(knowledgeRoot) &&
    isPathInside(knowledgeRoot, candidate)
  )
}

async function permitsKnowledgePath(
  dataRoot: string,
  requestedPath: string,
  canonicalPath: string
): Promise<boolean> {
  const realDataRoot = await realpath(dataRoot).catch(() => null)
  if (!realDataRoot || !isKnowledgeDescendant(realDataRoot, canonicalPath)) return false
  // Both the configured and physical spellings can appear on macOS.
  return [dataRoot, realDataRoot].every(
    (root) => !isPathInside(root, requestedPath) || isKnowledgeDescendant(root, requestedPath)
  )
}

async function isProtectedDataRootPath(
  requestedPath: string,
  canonicalPath: string
): Promise<boolean> {
  if (
    !(await isInsideDataRoot(requestedPath)) &&
    (normalizePathKey(requestedPath) === normalizePathKey(canonicalPath) ||
      !(await isInsideDataRoot(canonicalPath)))
  )
    return false
  return !(await permitsKnowledgePath(getCmbCoworkAgentDataRoot(), requestedPath, canonicalPath))
}

async function pinDirectory(
  directoryPath: string,
  canonicalPath: string
): Promise<PinnedDirectoryConstraint> {
  const [entry, canonicalEntry] = await Promise.all([
    lstat(directoryPath, { bigint: true }),
    lstat(canonicalPath, { bigint: true })
  ])
  if (
    !entry.isDirectory() ||
    !canonicalEntry.isDirectory() ||
    !sameIdentity(entry, canonicalEntry)
  ) {
    throw new Error("Access denied: directory is a symlink or its identity changed")
  }
  return { path: canonicalPath, device: canonicalEntry.dev, inode: canonicalEntry.ino }
}

async function resolveDerivedDirectory(
  directory: PinnedDirectoryConstraint,
  allowMissing = false
): Promise<string> {
  if (!directory.subpath) return directory.path
  const derivedPath = path.join(directory.path, directory.subpath)
  const entry = await lstat(derivedPath).catch((error: NodeJS.ErrnoException) => {
    if (allowMissing && error.code === "ENOENT") return null
    throw error
  })
  if (!entry) return derivedPath
  if (
    !entry.isDirectory() ||
    normalizePathKey(await realpath(derivedPath)) !== normalizePathKey(derivedPath)
  ) {
    throw new Error(`所选目录下的 ${directory.subpath} 不是合法文件夹`)
  }
  if (await isProtectedDirectory(derivedPath))
    throw new Error("出于安全限制，该受保护目录不可授权读取")
  return derivedPath
}

export async function preparePickedDirectoryGrant(
  directoryPath: string,
  options?: { subpath?: string }
): Promise<PickerGrant & { kind: "directory" }> {
  const subpath = options?.subpath
  if (!isValidPathSyntax(directoryPath)) throw new Error("所选目录路径无效")
  if (
    subpath !== undefined &&
    (!subpath ||
      subpath.length > 255 ||
      subpath === "." ||
      subpath === ".." ||
      subpath.includes("/") ||
      subpath.includes("\\") ||
      subpath.includes("\0"))
  ) {
    throw new Error("派生目录名称无效")
  }
  const canonicalPath = await realpath(directoryPath)
  if (
    isProtectedPath(directoryPath) ||
    findProtectedMarketRoot(directoryPath) ||
    (await isProtectedDirectory(canonicalPath, directoryPath))
  ) {
    throw new Error("出于安全限制，该受保护目录不可授权读取")
  }
  const directory = { ...(await pinDirectory(directoryPath, canonicalPath)), subpath }
  return { kind: "directory", path: await resolveDerivedDirectory(directory, true), directory }
}

export async function preparePickedFileGrant(
  filePath: string
): Promise<PickerGrant & { kind: "file" }> {
  if (!isValidPathSyntax(filePath)) throw new Error("所选文件路径无效")
  if (isSensitiveFile(filePath) || (await isInsideDataRoot(path.resolve(filePath)))) {
    throw new Error("出于安全限制，该受保护文件不可授权读取")
  }
  const [entry, canonicalPath, parentPath] = await Promise.all([
    lstat(filePath, { bigint: true }),
    realpath(filePath),
    realpath(path.dirname(filePath))
  ])
  if (!entry.isFile()) throw new Error("出于安全限制，不支持直接授权软链接文件")
  if (
    normalizePathKey(path.dirname(canonicalPath)) !== normalizePathKey(parentPath) ||
    normalizeFileName(path.basename(canonicalPath)) !== normalizeFileName(path.basename(filePath))
  ) {
    throw new Error("所选文件路径无法在原目录中固定")
  }
  if (isSensitiveFile(canonicalPath) || (await isInsideDataRoot(canonicalPath))) {
    throw new Error("出于安全限制，该受保护文件不可授权读取")
  }
  const directory = await pinDirectory(parentPath, parentPath)
  return { kind: "file", path: canonicalPath, directory }
}

export function revokeRendererPickerGrants(senderId: number): void {
  grantsBySender.delete(senderId)
}

export function commitRendererPickerGrant(sender: Sender, grant: PickerGrant): void {
  if (!trackedSenders.has(sender)) {
    trackedSenders.add(sender)
    const revoke = () => revokeRendererPickerGrants(sender.id)
    sender.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) revoke()
    })
    sender.on("did-navigate", revoke)
    sender.on("render-process-gone", revoke)
    sender.once("destroyed", revoke)
  }
  let grants = grantsBySender.get(sender.id)
  if (!grants) {
    grants = { files: new Map(), directories: new Map() }
    grantsBySender.set(sender.id, grants)
  }
  const entries = grant.kind === "file" ? grants.files : grants.directories
  const key = normalizePathKey(grant.path)
  entries.delete(key)
  entries.set(key, grant)
  if (
    entries.size >
    (grant.kind === "file" ? MAX_PICKED_FILES_PER_SENDER : MAX_PICKED_DIRECTORIES_PER_SENDER)
  ) {
    const oldest = entries.keys().next()
    if (!oldest.done) entries.delete(oldest.value)
  }
}

async function matchesPinnedDirectory(directory: PinnedDirectoryConstraint): Promise<boolean> {
  const entry = await lstat(directory.path, { bigint: true })
  return (
    entry.isDirectory() &&
    entry.dev === directory.device &&
    entry.ino === directory.inode &&
    normalizePathKey(await realpath(directory.path)) === normalizePathKey(directory.path)
  )
}

export async function findPickedRequirementDirectory(
  senderId: number,
  canonicalWorkDir: string,
  subpath: string
): Promise<(() => boolean) | undefined> {
  const key = normalizePathKey(path.join(canonicalWorkDir, subpath))
  const grant = grantsBySender.get(senderId)?.directories.get(key)
  if (!grant || grant.directory.subpath !== subpath) return undefined
  try {
    if (!(await matchesPinnedDirectory(grant.directory))) return undefined
    await resolveDerivedDirectory(grant.directory)
    const isCurrent = () => grantsBySender.get(senderId)?.directories.get(key) === grant
    return isCurrent() ? isCurrent : undefined
  } catch {
    return undefined
  }
}

async function resolveCandidate(filePath: string): Promise<string | null> {
  try {
    return await realpath(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null
    const parent = await realpath(path.dirname(filePath)).catch(() => null)
    return parent && path.join(parent, path.basename(filePath))
  }
}

export async function doesPickedPathCoverTarget(
  grant: PickerGrant,
  targetPath: string
): Promise<boolean> {
  if (!isValidPathSyntax(targetPath) || isSensitiveFile(targetPath)) return false
  const candidate = await resolveCandidate(path.resolve(targetPath))
  if (
    !candidate ||
    isSensitiveFile(candidate) ||
    (await isProtectedDataRootPath(targetPath, candidate))
  )
    return false
  if (grant.kind === "file") {
    const entry = await lstat(targetPath).catch(() => null)
    return Boolean(entry?.isFile() && normalizePathKey(grant.path) === normalizePathKey(candidate))
  }
  return isPathInside(grant.path, candidate)
}

export function getWindowsUncShare(filePath: string): string | null {
  const normalized = filePath.replace(/\//g, "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\")
  const match = /^\\\\([^\\]+)\\([^\\]+)(?:\\|$)/.exec(normalized)
  return match && match[1] !== "." && match[1] !== "?"
    ? `${match[1]}/${match[2]}`.toLowerCase()
    : null
}

async function matchConfiguredDirectory(
  root: ConfiguredRendererRoot,
  realCandidate: string,
  shares: ReadonlySet<string | null>
): Promise<{ path: string; directory: PinnedDirectoryConstraint } | null> {
  const scopePath = root.subpath ? path.join(root.canonicalPath, root.subpath) : root.canonicalPath
  if (!isPathInside(scopePath, realCandidate)) return null
  if (process.platform === "win32") {
    for (const rootPath of [root.path, root.canonicalPath]) {
      const share = getWindowsUncShare(rootPath)
      if (share && !shares.has(share)) return null
    }
  }
  try {
    if (
      normalizePathKey(await realpath(root.path)) !== normalizePathKey(root.canonicalPath) ||
      (await isProtectedDirectory(root.canonicalPath, root.path))
    )
      return null
    const directory = {
      ...(await pinDirectory(root.path, root.canonicalPath)),
      subpath: root.subpath
    }
    return { path: await resolveDerivedDirectory(directory), directory }
  } catch {
    return null
  }
}

async function matchAppManagedDirectory(
  root: string,
  realCandidate: string
): Promise<{ path: string; directory: PinnedDirectoryConstraint } | null> {
  if (!isValidPathSyntax(root) || root === path.parse(root).root) return null
  try {
    const dataRoot = getCmbCoworkAgentDataRoot()
    const base =
      isPathInside(dataRoot, root) && normalizePathKey(dataRoot) !== normalizePathKey(root)
        ? dataRoot
        : path.dirname(root)
    const canonicalRoot = path.join(await realpath(base), path.relative(base, root))
    if (!isPathInside(canonicalRoot, realCandidate)) return null
    return { path: canonicalRoot, directory: await pinDirectory(root, canonicalRoot) }
  } catch {
    return null
  }
}

export async function readAuthorizedRendererFile(params: {
  senderId: number
  filePath: string
  maxBytes: number
  authorizedRoots: readonly string[]
  configuredRoots?: readonly ConfiguredRendererRoot[]
  /** Require the exact, single-link file directly under an app-managed root. */
  exactManagedFile?: boolean
}): Promise<{ filePath: string; buffer: Buffer; size: number }> {
  if (!Number.isSafeInteger(params.senderId)) throw new Error("无效的渲染进程上下文")
  if (!isValidPathSyntax(params.filePath)) throw new Error("文件路径无效")

  const resolved = path.resolve(params.filePath)
  const protectedError = () =>
    new RendererFileAccessDeniedError("Access denied: file is protected", "protected")
  const accessDenied = () =>
    new RendererFileAccessDeniedError(
      "Access denied: file is not within an authorized workspace or picker grant",
      "access-denied"
    )
  if (isSensitiveFile(resolved)) throw protectedError()
  const candidate = await resolveCandidate(resolved)
  if (!candidate) throw accessDenied()
  if (isSensitiveFile(candidate)) throw protectedError()

  let matched: { path: string; directory: PinnedDirectoryConstraint } | null = null
  for (const root of params.authorizedRoots) {
    const appRoot = await matchAppManagedDirectory(root, candidate)
    if (appRoot && (!matched || appRoot.path.length > matched.path.length)) matched = appRoot
  }
  const appManaged = Boolean(matched)
  if (params.exactManagedFile && (!appManaged || candidate !== resolved)) throw accessDenied()
  let sessionGrant: PickerGrant | undefined
  if (!matched) {
    if (await isProtectedDataRootPath(resolved, candidate)) throw protectedError()
    const grants = grantsBySender.get(params.senderId)
    const pickedFile = grants?.files.get(normalizePathKey(candidate))
    if (
      pickedFile &&
      (await lstat(resolved).catch(() => null))?.isFile() &&
      (await matchesPinnedDirectory(pickedFile.directory).catch(() => false))
    ) {
      sessionGrant = pickedFile
      matched = { path: pickedFile.directory.path, directory: pickedFile.directory }
    }
    if (!matched) {
      const shares = new Set([getWindowsUncShare(resolved), getWindowsUncShare(candidate)])
      for (const root of params.configuredRoots ?? []) {
        const configured = await matchConfiguredDirectory(root, candidate, shares)
        if (configured && (!matched || configured.path.length > matched.path.length))
          matched = configured
      }
      for (const grant of grants?.directories.values() ?? []) {
        if (
          !isPathInside(grant.path, candidate) ||
          (matched && matched.path.length >= grant.path.length)
        )
          continue
        try {
          if (
            !(await matchesPinnedDirectory(grant.directory)) ||
            (await isProtectedDirectory(grant.directory.path))
          )
            continue
          const effectiveRoot = await resolveDerivedDirectory(grant.directory)
          if (isPathInside(effectiveRoot, candidate)) {
            matched = { path: effectiveRoot, directory: grant.directory }
            sessionGrant = grant
          }
        } catch {
          // A stale grant gives no access.
        }
      }
    }
  }
  if (!matched) throw accessDenied()

  const opened = await openStableFileHandle(matched.path, resolved, {
    pinnedDirectory: matched.directory,
    rejectLeafSymlink: params.exactManagedFile || sessionGrant?.kind === "file"
  }).catch((error: unknown) => {
    if (error instanceof Error && error.message.startsWith("Access denied:")) {
      throw new RendererFileAccessDeniedError(error.message, "access-denied")
    }
    throw error
  })
  try {
    if (params.exactManagedFile &&
        (opened.filePath !== resolved || (await opened.handle.stat()).nlink !== 1)) throw accessDenied()
    if (
      isSensitiveFile(opened.filePath) ||
      (!appManaged && (await isProtectedDataRootPath(resolved, opened.filePath)))
    ) {
      throw protectedError()
    }
    if (
      sessionGrant?.kind === "file" &&
      normalizePathKey(opened.filePath) !== normalizePathKey(sessionGrant.path)
    ) {
      throw accessDenied()
    }
    const buffer = await readStableFileHandleBounded(opened, params.maxBytes)
    if (sessionGrant) {
      const grants = grantsBySender.get(params.senderId)
      const entries = sessionGrant.kind === "file" ? grants?.files : grants?.directories
      if (entries?.get(normalizePathKey(sessionGrant.path)) !== sessionGrant) throw accessDenied()
    }
    return { filePath: opened.filePath, buffer, size: opened.size }
  } finally {
    await opened.close()
  }
}
