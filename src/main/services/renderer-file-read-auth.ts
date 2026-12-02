import { randomUUID } from "node:crypto"
import { constants, lstatSync, realpathSync, statSync } from "node:fs"
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  stat,
  type FileHandle
} from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { WebContents } from "electron"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { findProtectedMarketRoot } from "./market-content"
import { isProtectedPath } from "./external-file-read-tokens"
import {
  openStableFileHandle,
  readStableFileHandleBounded,
  type OpenStableFileHandleOptions,
  type StableFileHandle
} from "./stable-file-handle"

const MAX_PICKED_FILES_PER_SENDER = 500
const MAX_DURABLE_APPROVED_FILES = 500
const MAX_DURABLE_APPROVED_DIRECTORIES = 200
const MAX_PATH_CHARS = 32_768
const MAX_GRANT_STORE_BYTES = 2 * 1024 * 1024
const MAX_RETIRED_GRANT_STORE_IDENTITIES = 64
const MAX_IN_MEMORY_RETIRED_IDENTITIES = 256
const RENDERER_FILE_GRANTS_V2_FILENAME = "renderer-file-grants.v2.json"
const LEGACY_RENDERER_FILE_GRANTS_FILENAME = "renderer-file-grants.json"

type RendererSenderLike = Pick<WebContents, "id"> & {
  once?: (event: "destroyed", listener: () => void) => unknown
  on?: (
    event: "did-start-navigation",
    listener: (event: unknown, url: string, isInPlace: boolean, isMainFrame: boolean) => void
  ) => unknown
}

interface FileIdentity {
  dev: bigint
  ino: bigint
}

interface StoreFileIdentity extends FileIdentity {
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}

export interface DurableStoreRetiredIdentity {
  device: string
  inode: string
}

export interface DurableDirectoryGrant {
  path: string
  device: string
  inode: string
  subpath?: string
}

export interface DurableFileGrant {
  path: string
  parentPath: string
  parentDevice: string
  parentInode: string
  fileName: string
}

export type DurableGrantRecordResult =
  | { ok: true; path: string }
  | { ok: false; error: string }

interface DurableRendererFileGrantsPayloadV2 {
  version: 2
  files: DurableFileGrant[]
  directories: DurableDirectoryGrant[]
  retiredStoreIdentities?: DurableStoreRetiredIdentity[]
  unscrubbedRetiredStoreIdentities?: DurableStoreRetiredIdentity[]
}

export class RendererFileAccessDeniedError extends Error {
  constructor(
    message: string,
    readonly reason: "access-denied" | "protected"
  ) {
    super(message)
    this.name = "RendererFileAccessDeniedError"
  }
}

const pickedFilesBySender = new Map<number, Map<string, DurableFileGrant>>()
const trackedSenderLifecycles = new Set<number>()
const retiredGrantStoreIdentities = new Map<string, FileIdentity>()
const unscrubbedRetiredStoreIdentities = new Map<string, FileIdentity>()
let durableGrantWriteQueue: Promise<void> = Promise.resolve()

function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function normalizeFileName(fileName: string): string {
  return process.platform === "win32" ? fileName.toLowerCase() : fileName
}

function isValidPathSyntax(candidate: unknown): candidate is string {
  return (
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= MAX_PATH_CHARS &&
    path.isAbsolute(candidate)
  )
}

function isSafeSubpathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= 255 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("\0") &&
    !segment.includes("/") &&
    !segment.includes("\\")
  )
}

function isSafeFileNameSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= 255 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("\0") &&
    !segment.includes("/") &&
    (process.platform !== "win32" || !segment.includes("\\"))
  )
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isBigIntString(value: unknown): value is string {
  if (!isNonEmptyString(value) || !/^\d+$/.test(value)) return false
  try {
    BigInt(value)
    return true
  } catch {
    return false
  }
}

function parseGrantIdentity(device: string, inode: string): FileIdentity | null {
  try {
    return { dev: BigInt(device), ino: BigInt(inode) }
  } catch {
    return null
  }
}

function isPathInside(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function sameIdentity(a: FileIdentity | null, b: FileIdentity | null): boolean {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino)
}

function getDefaultRendererFileGrantsPath(): string {
  return path.join(getCmbCoworkAgentDataRoot(), RENDERER_FILE_GRANTS_V2_FILENAME)
}

function getLegacyRendererFileGrantsPath(): string {
  return path.join(getCmbCoworkAgentDataRoot(), LEGACY_RENDERER_FILE_GRANTS_FILENAME)
}

function resolveGrantStorePath(override?: string): string {
  return override ? path.resolve(override) : getDefaultRendererFileGrantsPath()
}

function getProtectedGrantStorePaths(grantStorePath: string): string[] {
  return [
    grantStorePath,
    getDefaultRendererFileGrantsPath(),
    getLegacyRendererFileGrantsPath()
  ]
}

function getPathVariantsSync(targetPath: string): string[] {
  const resolved = path.resolve(targetPath)
  try {
    const real = realpathSync(resolved)
    return normalizePathKey(real) === normalizePathKey(resolved) ? [resolved] : [resolved, real]
  } catch {
    return [resolved]
  }
}

function getStatIdentitySync(targetPath: string): FileIdentity | null {
  try {
    const s = statSync(targetPath, { bigint: true })
    return { dev: s.dev, ino: s.ino }
  } catch {
    return null
  }
}

async function getStatIdentity(targetPath: string): Promise<FileIdentity | null> {
  try {
    const s = await stat(targetPath, { bigint: true })
    return { dev: s.dev, ino: s.ino }
  } catch {
    return null
  }
}

async function collectAncestorIdentities(targetPath: string): Promise<FileIdentity[]> {
  const results: FileIdentity[] = []
  let current = path.resolve(targetPath)
  for (;;) {
    const id = await getStatIdentity(current)
    if (id) results.push(id)
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return results
}

function rememberRetiredStoreIdentity(identity: FileIdentity): void {
  const key = `${identity.dev.toString()}:${identity.ino.toString()}`
  retiredGrantStoreIdentities.delete(key)
  retiredGrantStoreIdentities.set(key, identity)
  while (retiredGrantStoreIdentities.size > MAX_IN_MEMORY_RETIRED_IDENTITIES) {
    const oldest = retiredGrantStoreIdentities.keys().next().value
    if (oldest === undefined) break
    retiredGrantStoreIdentities.delete(oldest)
  }
}

function rememberUnscrubbedRetiredStoreIdentity(identity: FileIdentity): void {
  const key = `${identity.dev.toString()}:${identity.ino.toString()}`
  unscrubbedRetiredStoreIdentities.set(key, identity)
}

function isRetiredStoreIdentity(candidateIdentity: FileIdentity | null | undefined): boolean {
  if (!candidateIdentity) return false
  const key = `${candidateIdentity.dev.toString()}:${candidateIdentity.ino.toString()}`
  return retiredGrantStoreIdentities.has(key) || unscrubbedRetiredStoreIdentities.has(key)
}

function isGrantStoreTargetSync(
  candidatePath: string,
  grantStorePath: string,
  candidateIdentity?: FileIdentity
): boolean {
  const storeTargets = getProtectedGrantStorePaths(grantStorePath)
  const candidateKeys = new Set(getPathVariantsSync(candidatePath).map(normalizePathKey))
  const resolvedCandidateIdentity = candidateIdentity ?? getStatIdentitySync(candidatePath)
  if (isRetiredStoreIdentity(resolvedCandidateIdentity)) {
    return true
  }
  for (const target of storeTargets) {
    for (const variant of getPathVariantsSync(target)) {
      if (candidateKeys.has(normalizePathKey(variant))) {
        return true
      }
    }
    if (resolvedCandidateIdentity) {
      const targetId = getStatIdentitySync(target)
      if (sameIdentity(resolvedCandidateIdentity, targetId)) {
        return true
      }
    }
  }
  return false
}

async function hydrateRetiredIdentitiesFromStorePath(targetPath: string): Promise<void> {
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0)
  const nonBlocking = process.platform === "win32" ? 0 : (constants.O_NONBLOCK ?? 0)
  let handle: FileHandle | null = null
  try {
    handle = await open(targetPath, constants.O_RDONLY | noFollow | nonBlocking)
    const st = await handle.stat({ bigint: true })
    if (!st.isFile() || st.size > BigInt(MAX_GRANT_STORE_BYTES)) return
    const size = Number(st.size)
    const buf = Buffer.allocUnsafe(size + 1)
    let total = 0
    while (total < buf.byteLength) {
      const { bytesRead } = await handle.read(buf, total, buf.byteLength - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    const endStat = await handle.stat({ bigint: true })
    if (!endStat.isFile() || BigInt(total) !== st.size || endStat.ino !== st.ino || endStat.dev !== st.dev) {
      return
    }
    const parsed = JSON.parse(buf.subarray(0, total).toString("utf-8")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
    const record = parsed as Record<string, unknown>
    if (Array.isArray(record.retiredStoreIdentities)) {
      for (const entry of record.retiredStoreIdentities) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        if (!isBigIntString(rec.device) || !isBigIntString(rec.inode)) continue
        const id = parseGrantIdentity(rec.device, rec.inode)
        if (id) rememberRetiredStoreIdentity(id)
      }
    }
    if (Array.isArray(record.unscrubbedRetiredStoreIdentities)) {
      for (const entry of record.unscrubbedRetiredStoreIdentities) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        if (!isBigIntString(rec.device) || !isBigIntString(rec.inode)) continue
        const id = parseGrantIdentity(rec.device, rec.inode)
        if (id) rememberUnscrubbedRetiredStoreIdentity(id)
      }
    }
  } catch {
    // Ignore missing/unreadable stores during best-effort retired-inode hydration.
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function isGrantStoreTarget(
  candidatePath: string,
  grantStorePath: string,
  candidateIdentity?: FileIdentity
): Promise<boolean> {
  if (isGrantStoreTargetSync(candidatePath, grantStorePath, candidateIdentity)) {
    return true
  }
  const resolvedIdentity = candidateIdentity ?? (await getStatIdentity(candidatePath))
  if (!resolvedIdentity) return false
  for (const target of getProtectedGrantStorePaths(grantStorePath)) {
    const targetId = await getStatIdentity(target)
    if (sameIdentity(resolvedIdentity, targetId)) {
      return true
    }
    if (targetId) {
      await hydrateRetiredIdentitiesFromStorePath(target)
      if (isRetiredStoreIdentity(resolvedIdentity)) {
        return true
      }
    }
  }
  return false
}

async function isProtectedDirectory(
  candidatePath: string,
  grantStorePath: string
): Promise<boolean> {
  if (!isValidPathSyntax(candidatePath)) return true
  const resolved = path.resolve(candidatePath)
  if (resolved === path.parse(resolved).root) return true
  if (
    isProtectedPath(resolved) ||
    findProtectedMarketRoot(resolved) ||
    (await isGrantStoreTarget(resolved, grantStorePath))
  ) {
    return true
  }

  const dataRoot = path.resolve(getCmbCoworkAgentDataRoot())
  if (isPathInside(resolved, dataRoot) || isPathInside(dataRoot, resolved)) {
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
  if (dataRootId && candidateAncestors.some((ancestor) => sameIdentity(dataRootId, ancestor))) {
    return true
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

  return false
}

function isValidDirectoryGrantShape(value: unknown): value is DurableDirectoryGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (
    !isValidPathSyntax(record.path) ||
    !isBigIntString(record.device) ||
    !isBigIntString(record.inode)
  ) {
    return false
  }
  if (
    record.subpath !== undefined &&
    (typeof record.subpath !== "string" || !isSafeSubpathSegment(record.subpath))
  ) {
    return false
  }
  return true
}

function isValidFileGrantShape(value: unknown): value is DurableFileGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    isValidPathSyntax(record.path) &&
    isValidPathSyntax(record.parentPath) &&
    isBigIntString(record.parentDevice) &&
    isBigIntString(record.parentInode) &&
    isNonEmptyString(record.fileName) &&
    isSafeFileNameSegment(record.fileName)
  )
}

function isValidRetiredStoreIdentityShape(value: unknown): value is DurableStoreRetiredIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return isBigIntString(record.device) && isBigIntString(record.inode)
}

function normalizeRetiredStoreIdentities(
  identities: readonly DurableStoreRetiredIdentity[] | undefined
): DurableStoreRetiredIdentity[] | undefined {
  if (!identities || identities.length === 0) return undefined
  const deduped = new Map<string, DurableStoreRetiredIdentity>()
  for (const item of identities) {
    const key = `${item.device}:${item.inode}`
    deduped.delete(key)
    deduped.set(key, { device: item.device, inode: item.inode })
  }
  const list = [...deduped.values()]
  return list.length > MAX_RETIRED_GRANT_STORE_IDENTITIES
    ? list.slice(-MAX_RETIRED_GRANT_STORE_IDENTITIES)
    : list
}

function normalizeUnscrubbedRetiredStoreIdentities(
  identities: readonly DurableStoreRetiredIdentity[] | undefined
): DurableStoreRetiredIdentity[] | undefined {
  if (!identities || identities.length === 0) return undefined
  const deduped = new Map<string, DurableStoreRetiredIdentity>()
  for (const item of identities) {
    const key = `${item.device}:${item.inode}`
    deduped.delete(key)
    deduped.set(key, { device: item.device, inode: item.inode })
  }
  return deduped.size > 0 ? [...deduped.values()] : undefined
}

function normalizeDirectoryGrants(
  grants: readonly DurableDirectoryGrant[]
): DurableDirectoryGrant[] {
  const deduped = new Map<string, DurableDirectoryGrant>()
  for (const grant of grants) {
    const resolved = path.resolve(grant.path)
    if (
      resolved === path.parse(resolved).root ||
      isProtectedPath(resolved) ||
      findProtectedMarketRoot(resolved)
    ) {
      continue
    }
    const key = `${normalizePathKey(resolved)}\0${grant.subpath ? normalizeFileName(grant.subpath) : ""}`
    deduped.delete(key)
    deduped.set(key, {
      path: resolved,
      device: grant.device,
      inode: grant.inode,
      ...(grant.subpath ? { subpath: grant.subpath } : {})
    })
  }
  const list = [...deduped.values()]
  return list.length > MAX_DURABLE_APPROVED_DIRECTORIES
    ? list.slice(-MAX_DURABLE_APPROVED_DIRECTORIES)
    : list
}

function normalizeFileGrants(
  grants: readonly DurableFileGrant[],
  grantStorePath: string
): DurableFileGrant[] {
  const deduped = new Map<string, DurableFileGrant>()
  for (const grant of grants) {
    const resolvedParent = path.resolve(grant.parentPath)
    const resolvedFile = path.resolve(grant.path)
    if (
      isProtectedPath(resolvedFile) ||
      findProtectedMarketRoot(resolvedFile) ||
      isGrantStoreTargetSync(resolvedFile, grantStorePath)
    ) {
      continue
    }
    const key = fileGrantSlotKey(resolvedParent, grant.fileName)
    deduped.delete(key)
    deduped.set(key, {
      path: resolvedFile,
      parentPath: resolvedParent,
      parentDevice: grant.parentDevice,
      parentInode: grant.parentInode,
      fileName: grant.fileName
    })
  }
  const list = [...deduped.values()]
  return list.length > MAX_DURABLE_APPROVED_FILES
    ? list.slice(-MAX_DURABLE_APPROVED_FILES)
    : list
}

function fileGrantSlotKey(parentPath: string, fileName: string): string {
  return `${normalizePathKey(parentPath)}\0${normalizeFileName(fileName)}`
}

type InspectGrantStoreResult =
  | { kind: "missing" }
  | { kind: "ok"; payload: DurableRendererFileGrantsPayloadV2; storeIdentity: StoreFileIdentity }
  | { kind: "invalid"; error: string }

function sameStoreFileIdentity(a: StoreFileIdentity, b: StoreFileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

async function inspectGrantStoreFile(storePath: string): Promise<InspectGrantStoreResult> {
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0)
  const nonBlocking = process.platform === "win32" ? 0 : (constants.O_NONBLOCK ?? 0)

  let handle: FileHandle | null = null
  try {
    try {
      handle = await open(storePath, constants.O_RDONLY | noFollow | nonBlocking)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === "ENOENT") {
        return { kind: "missing" }
      }
      if (code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR") {
        return { kind: "invalid", error: "渲染进程文件授权存储路径不是普通文件，已拒绝覆写" }
      }
      return { kind: "invalid", error: "无法访问渲染进程文件授权记录，已拒绝覆写" }
    }

    const initialStat = await handle.stat({ bigint: true })
    if (!initialStat.isFile()) {
      return { kind: "invalid", error: "渲染进程文件授权存储路径不是普通文件，已拒绝覆写" }
    }
    if (initialStat.size > BigInt(MAX_GRANT_STORE_BYTES)) {
      return { kind: "invalid", error: "渲染进程文件授权记录体积超出限制，已拒绝覆写" }
    }

    const expectedSize = Number(initialStat.size)
    const buffer = Buffer.allocUnsafe(expectedSize + 1)
    let total = 0
    while (total < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, total, buffer.byteLength - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }

    const finalStat = await handle.stat({ bigint: true })
    const postLs = await lstat(storePath, { bigint: true }).catch(() => null)
    const initialIdentity: StoreFileIdentity = {
      dev: initialStat.dev,
      ino: initialStat.ino,
      size: initialStat.size,
      mtimeNs: initialStat.mtimeNs,
      ctimeNs: initialStat.ctimeNs
    }
    const finalIdentity: StoreFileIdentity = {
      dev: finalStat.dev,
      ino: finalStat.ino,
      size: finalStat.size,
      mtimeNs: finalStat.mtimeNs,
      ctimeNs: finalStat.ctimeNs
    }
    if (
      !finalStat.isFile() ||
      BigInt(total) !== initialStat.size ||
      !sameStoreFileIdentity(initialIdentity, finalIdentity) ||
      !postLs ||
      postLs.isSymbolicLink() ||
      !postLs.isFile() ||
      postLs.dev !== initialStat.dev ||
      postLs.ino !== initialStat.ino
    ) {
      return { kind: "invalid", error: "渲染进程文件授权记录在读取过程中发生变化，已拒绝覆写" }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(buffer.subarray(0, total).toString("utf-8")) as unknown
    } catch {
      return { kind: "invalid", error: "渲染进程文件授权记录已损坏或不可读，已拒绝覆写" }
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "invalid", error: "渲染进程文件授权记录格式无效，已拒绝覆写" }
    }
    const record = parsed as Record<string, unknown>
    if (
      record.version !== 2 ||
      !Array.isArray(record.files) ||
      !Array.isArray(record.directories) ||
      !record.files.every(isValidFileGrantShape) ||
      !record.directories.every(isValidDirectoryGrantShape) ||
      (record.retiredStoreIdentities !== undefined &&
        (!Array.isArray(record.retiredStoreIdentities) ||
          !record.retiredStoreIdentities.every(isValidRetiredStoreIdentityShape))) ||
      (record.unscrubbedRetiredStoreIdentities !== undefined &&
        (!Array.isArray(record.unscrubbedRetiredStoreIdentities) ||
          !record.unscrubbedRetiredStoreIdentities.every(isValidRetiredStoreIdentityShape)))
    ) {
      return { kind: "invalid", error: "渲染进程文件授权记录结构或版本不受支持，已拒绝覆写" }
    }

    const retiredStoreIdentities = normalizeRetiredStoreIdentities(record.retiredStoreIdentities)
    if (retiredStoreIdentities) {
      for (const entry of retiredStoreIdentities) {
        const parsedId = parseGrantIdentity(entry.device, entry.inode)
        if (parsedId) rememberRetiredStoreIdentity(parsedId)
      }
    }
    const unscrubbedRetiredStoreIdentities = normalizeUnscrubbedRetiredStoreIdentities(
      record.unscrubbedRetiredStoreIdentities
    )
    if (unscrubbedRetiredStoreIdentities) {
      for (const entry of unscrubbedRetiredStoreIdentities) {
        const parsedId = parseGrantIdentity(entry.device, entry.inode)
        if (parsedId) rememberUnscrubbedRetiredStoreIdentity(parsedId)
      }
    }

    return {
      kind: "ok",
      payload: {
        version: 2,
        files: normalizeFileGrants(record.files, storePath),
        directories: normalizeDirectoryGrants(record.directories),
        ...(retiredStoreIdentities ? { retiredStoreIdentities } : {}),
        ...(unscrubbedRetiredStoreIdentities ? { unscrubbedRetiredStoreIdentities } : {})
      },
      storeIdentity: initialIdentity
    }
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function writeExclusiveFile(targetPath: string, content: Buffer): Promise<void> {
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0)
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow
  const handle = await open(targetPath, flags, 0o600)
  try {
    let written = 0
    while (written < content.byteLength) {
      const { bytesWritten } = await handle.write(content, written, content.byteLength - written, written)
      if (bytesWritten === 0) {
        throw new Error("写入文件授权记录不完整")
      }
      written += bytesWritten
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function writeExclusiveTempFile(
  targetPath: string,
  content: Buffer
): Promise<{ handle: FileHandle; identity: StoreFileIdentity }> {
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0)
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow
  const handle = await open(targetPath, flags, 0o600)
  try {
    let written = 0
    while (written < content.byteLength) {
      const { bytesWritten } = await handle.write(
        content,
        written,
        content.byteLength - written,
        written
      )
      if (bytesWritten === 0) {
        throw new Error("写入文件授权记录不完整")
      }
      written += bytesWritten
    }
    const st = await handle.stat({ bigint: true })
    const ls = await lstat(targetPath, { bigint: true })
    if (
      !st.isFile() ||
      ls.isSymbolicLink() ||
      !ls.isFile() ||
      ls.dev !== st.dev ||
      ls.ino !== st.ino
    ) {
      throw new Error("渲染进程文件授权临时文件身份校验失败，已拒绝提交")
    }
    return {
      handle,
      identity: {
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs
      }
    }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

async function verifyUnchangedTempFile(
  temporaryPath: string,
  tempHandle: FileHandle,
  expected: StoreFileIdentity
): Promise<void> {
  const currentStat = await tempHandle.stat({ bigint: true })
  const currentIdentity: StoreFileIdentity = {
    dev: currentStat.dev,
    ino: currentStat.ino,
    size: currentStat.size,
    mtimeNs: currentStat.mtimeNs,
    ctimeNs: currentStat.ctimeNs
  }
  const ls = await lstat(temporaryPath, { bigint: true }).catch(() => null)
  if (
    !currentStat.isFile() ||
    !sameStoreFileIdentity(currentIdentity, expected) ||
    !ls ||
    ls.isSymbolicLink() ||
    !ls.isFile() ||
    !sameStoreFileIdentity(
      {
        dev: ls.dev,
        ino: ls.ino,
        size: ls.size,
        mtimeNs: ls.mtimeNs,
        ctimeNs: ls.ctimeNs
      },
      expected
    )
  ) {
    throw new Error("渲染进程文件授权临时文件被外部修改，已拒绝提交")
  }
}

async function openExistingStoreForUpdate(storePath: string): Promise<FileHandle> {
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0)
  const nonBlocking = process.platform === "win32" ? 0 : (constants.O_NONBLOCK ?? 0)
  try {
    return await open(storePath, constants.O_RDWR | noFollow | nonBlocking)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === "EACCES" || code === "EROFS" || code === "EPERM") {
      throw new Error("渲染进程文件授权记录不可写，已拒绝更新")
    }
    throw error
  }
}

async function persistUnscrubbedRetiredIdentityBestEffort(
  storePath: string,
  identity: FileIdentity
): Promise<void> {
  const temporaryPath = `${storePath}.${randomUUID()}.tmp`
  let oldHandle: FileHandle | null = null
  let temp: { handle: FileHandle; identity: StoreFileIdentity } | null = null
  try {
    const inspected = await inspectGrantStoreFile(storePath)
    if (inspected.kind !== "ok") return
    const devStr = identity.dev.toString()
    const inoStr = identity.ino.toString()
    if (
      inspected.payload.unscrubbedRetiredStoreIdentities?.some(
        (item) => item.device === devStr && item.inode === inoStr
      )
    ) {
      return
    }
    const nextUnscrubbed = normalizeUnscrubbedRetiredStoreIdentities([
      ...(inspected.payload.unscrubbedRetiredStoreIdentities ?? []),
      { device: devStr, inode: inoStr }
    ])
    const updatedPayload: DurableRendererFileGrantsPayloadV2 = {
      ...inspected.payload,
      ...(nextUnscrubbed ? { unscrubbedRetiredStoreIdentities: nextUnscrubbed } : {})
    }
    const content = Buffer.from(`${JSON.stringify(updatedPayload, null, 2)}\n`, "utf-8")
    oldHandle = await openExistingStoreForUpdate(storePath)
    const oldStat = await oldHandle.stat({ bigint: true })
    if (
      !oldStat.isFile() ||
      !sameStoreFileIdentity(
        {
          dev: oldStat.dev,
          ino: oldStat.ino,
          size: oldStat.size,
          mtimeNs: oldStat.mtimeNs,
          ctimeNs: oldStat.ctimeNs
        },
        inspected.storeIdentity
      )
    ) {
      return
    }
    temp = await writeExclusiveTempFile(temporaryPath, content)
    await verifyUnchangedTempFile(temporaryPath, temp.handle, temp.identity)
    if (process.platform === "win32") {
      await temp.handle.close().catch(() => undefined)
      temp = null
    }
    await rename(temporaryPath, storePath)
    const postStat = await oldHandle.stat({ bigint: true }).catch(() => null)
    if (postStat && postStat.nlink > 0n) {
      await oldHandle.truncate(0).catch(() => undefined)
    }
  } catch {
    // Keep non-evicting in-memory protection active even if follow-up disk persist fails.
  } finally {
    await temp?.handle.close().catch(() => undefined)
    await oldHandle?.close().catch(() => undefined)
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

async function writeDurableGrantsPayloadAtomic(
  storePath: string,
  payload: DurableRendererFileGrantsPayloadV2,
  expectedExisting: StoreFileIdentity | null,
  assertBeforeCommit?: () => void
): Promise<void> {
  await mkdir(path.dirname(storePath), { recursive: true })
  const temporaryPath = `${storePath}.${randomUUID()}.tmp`

  if (expectedExisting === null) {
    const content = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf-8")
    let temp: { handle: FileHandle; identity: StoreFileIdentity } | null = null
    try {
      temp = await writeExclusiveTempFile(temporaryPath, content)
      await verifyUnchangedTempFile(temporaryPath, temp.handle, temp.identity)
      if (process.platform === "win32") {
        await temp.handle.close().catch(() => undefined)
        temp = null
      }
      assertBeforeCommit?.()
      try {
        await link(temporaryPath, storePath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === "EEXIST") {
          throw new Error("渲染进程文件授权记录已存在或被外部创建，已拒绝覆写")
        }
        if (code === "EXDEV" || code === "EPERM" || code === "ENOSYS") {
          if (temp) {
            await temp.handle.close().catch(() => undefined)
            temp = null
          }
          assertBeforeCommit?.()
          try {
            await writeExclusiveFile(storePath, content)
          } catch (exclusiveError) {
            if ((exclusiveError as NodeJS.ErrnoException)?.code === "EEXIST") {
              throw new Error("渲染进程文件授权记录已存在或被外部创建，已拒绝覆写")
            }
            throw exclusiveError
          }
          return
        }
        throw error
      }
    } finally {
      await temp?.handle.close().catch(() => undefined)
      await rm(temporaryPath, { force: true }).catch(() => undefined)
    }
    return
  }

  const nextRetired = normalizeRetiredStoreIdentities([
    ...(payload.retiredStoreIdentities ?? []),
    { device: expectedExisting.dev.toString(), inode: expectedExisting.ino.toString() }
  ])
  const nextUnscrubbed = normalizeUnscrubbedRetiredStoreIdentities(
    payload.unscrubbedRetiredStoreIdentities
  )
  const payloadWithRetired: DurableRendererFileGrantsPayloadV2 = {
    ...payload,
    ...(nextRetired ? { retiredStoreIdentities: nextRetired } : {}),
    ...(nextUnscrubbed ? { unscrubbedRetiredStoreIdentities: nextUnscrubbed } : {})
  }
  const content = Buffer.from(`${JSON.stringify(payloadWithRetired, null, 2)}\n`, "utf-8")

  let oldHandle: FileHandle | null = null
  let temp: { handle: FileHandle; identity: StoreFileIdentity } | null = null
  try {
    oldHandle = await openExistingStoreForUpdate(storePath)
    const verifyUnchangedTarget = async (): Promise<void> => {
      const currentStat = await oldHandle!.stat({ bigint: true })
      const currentIdentity: StoreFileIdentity = {
        dev: currentStat.dev,
        ino: currentStat.ino,
        size: currentStat.size,
        mtimeNs: currentStat.mtimeNs,
        ctimeNs: currentStat.ctimeNs
      }
      const ls = await lstat(storePath, { bigint: true }).catch(() => null)
      if (
        !currentStat.isFile() ||
        !sameStoreFileIdentity(currentIdentity, expectedExisting) ||
        !ls ||
        ls.isSymbolicLink() ||
        !ls.isFile() ||
        ls.dev !== expectedExisting.dev ||
        ls.ino !== expectedExisting.ino
      ) {
        throw new Error("渲染进程文件授权记录已被外部修改，已拒绝覆写")
      }
    }

    await verifyUnchangedTarget()
    temp = await writeExclusiveTempFile(temporaryPath, content)
    await verifyUnchangedTarget()
    await verifyUnchangedTempFile(temporaryPath, temp.handle, temp.identity)
    if (process.platform === "win32") {
      await temp.handle.close().catch(() => undefined)
      temp = null
    }
    assertBeforeCommit?.()
    rememberRetiredStoreIdentity({ dev: expectedExisting.dev, ino: expectedExisting.ino })
    await rename(temporaryPath, storePath)

    const postRenameOldStat = await oldHandle.stat({ bigint: true }).catch(() => null)
    let needsPersistentUnscrubbedMarker = false
    if (!postRenameOldStat) {
      needsPersistentUnscrubbedMarker = true
    } else if (postRenameOldStat.nlink > 0n) {
      try {
        await oldHandle.truncate(0)
        const afterTruncate = await oldHandle.stat({ bigint: true })
        if (afterTruncate.size !== 0n) {
          needsPersistentUnscrubbedMarker = true
        }
      } catch {
        needsPersistentUnscrubbedMarker = true
      }
    }
    await oldHandle.close().catch(() => undefined)
    oldHandle = null
    if (needsPersistentUnscrubbedMarker) {
      const retiredId: FileIdentity = { dev: expectedExisting.dev, ino: expectedExisting.ino }
      rememberUnscrubbedRetiredStoreIdentity(retiredId)
      await persistUnscrubbedRetiredIdentityBestEffort(storePath, retiredId)
    }
  } finally {
    await temp?.handle.close().catch(() => undefined)
    await oldHandle?.close().catch(() => undefined)
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

function enqueueDurableGrantTask<T>(task: () => Promise<T>): Promise<T> {
  const next = durableGrantWriteQueue.then(task, task)
  durableGrantWriteQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

export async function recordDurableRendererApprovedFile(
  filePath: string,
  options?: { grantStorePath?: string; assertBeforeCommit?: () => void }
): Promise<DurableGrantRecordResult> {
  const storePath = resolveGrantStorePath(options?.grantStorePath)
  if (!isValidPathSyntax(filePath)) {
    return { ok: false, error: "所选文件路径无效" }
  }
  const resolved = path.resolve(filePath)

  let ls: Awaited<ReturnType<typeof lstat>>
  try {
    ls = await lstat(resolved)
  } catch {
    return { ok: false, error: "所选文件不存在或无法访问" }
  }
  if (ls.isSymbolicLink() || !ls.isFile()) {
    return { ok: false, error: "出于安全限制，不支持直接授权软链接文件" }
  }

  let realParent: string
  let realFile: string
  let fileStat: Awaited<ReturnType<typeof stat>>
  let parentStat: Awaited<ReturnType<typeof stat>>
  try {
    realParent = await realpath(path.dirname(resolved))
    realFile = await realpath(resolved)
    fileStat = await stat(realFile, { bigint: true })
    parentStat = await stat(realParent, { bigint: true })
  } catch {
    return { ok: false, error: "无法解析所选文件的真实路径" }
  }

  if (!fileStat.isFile() || !parentStat.isDirectory()) {
    return { ok: false, error: "所选目标不是有效文件" }
  }
  if (
    !isPathInside(realParent, realFile) ||
    normalizePathKey(path.dirname(realFile)) !== normalizePathKey(realParent) ||
    normalizeFileName(path.basename(realFile)) !== normalizeFileName(path.basename(resolved))
  ) {
    return { ok: false, error: "所选文件路径无法在原目录中固定" }
  }
  if (
    !isSafeFileNameSegment(path.basename(resolved)) ||
    !isSafeFileNameSegment(path.basename(realFile))
  ) {
    return { ok: false, error: "所选文件名无效" }
  }
  if (
    isProtectedPath(realFile) ||
    findProtectedMarketRoot(realFile) ||
    (await isGrantStoreTarget(realFile, storePath, { dev: fileStat.dev, ino: fileStat.ino }))
  ) {
    return { ok: false, error: "出于安全限制，该受保护文件不可授权读取" }
  }

  const grant: DurableFileGrant = {
    path: realFile,
    parentPath: realParent,
    parentDevice: parentStat.dev.toString(),
    parentInode: parentStat.ino.toString(),
    fileName: path.basename(realFile)
  }

  return enqueueDurableGrantTask(async () => {
    try {
      options?.assertBeforeCommit?.()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "窗口上下文已失效" }
    }
    const current = await inspectGrantStoreFile(storePath)
    if (current.kind === "invalid") {
      return { ok: false, error: current.error }
    }
    const existing =
      current.kind === "ok" ? current.payload : { version: 2 as const, files: [], directories: [] }
    const nextPayload: DurableRendererFileGrantsPayloadV2 = {
      version: 2,
      files: normalizeFileGrants([...existing.files, grant], storePath),
      directories: existing.directories,
      ...(existing.retiredStoreIdentities
        ? { retiredStoreIdentities: existing.retiredStoreIdentities }
        : {}),
      ...(existing.unscrubbedRetiredStoreIdentities
        ? { unscrubbedRetiredStoreIdentities: existing.unscrubbedRetiredStoreIdentities }
        : {})
    }
    try {
      await writeDurableGrantsPayloadAtomic(
        storePath,
        nextPayload,
        current.kind === "ok" ? current.storeIdentity : null,
        options?.assertBeforeCommit
      )
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "写入文件授权记录失败" }
    }
    return { ok: true, path: realFile }
  })
}

export async function recordDurableRendererApprovedDirectory(
  dirPath: string,
  options?: { grantStorePath?: string; subpath?: string; assertBeforeCommit?: () => void }
): Promise<DurableGrantRecordResult> {
  const storePath = resolveGrantStorePath(options?.grantStorePath)
  if (!isValidPathSyntax(dirPath)) {
    return { ok: false, error: "所选目录路径无效" }
  }
  const subpath = options?.subpath
  if (subpath !== undefined && !isSafeSubpathSegment(subpath)) {
    return { ok: false, error: "派生目录名称无效" }
  }

  const resolved = path.resolve(dirPath)
  let rootLs: Awaited<ReturnType<typeof lstat>>
  try {
    rootLs = await lstat(resolved, { bigint: true })
  } catch {
    return { ok: false, error: "所选目录不存在或无法访问" }
  }
  if (rootLs.isSymbolicLink() || !rootLs.isDirectory()) {
    return { ok: false, error: "出于安全限制，不支持直接授权软链接目录" }
  }

  let realDir: string
  let dirStat: Awaited<ReturnType<typeof stat>>
  try {
    realDir = await realpath(resolved)
    dirStat = await stat(realDir, { bigint: true })
  } catch {
    return { ok: false, error: "所选目录不存在或无法访问" }
  }
  if (!dirStat.isDirectory() || dirStat.dev !== rootLs.dev || dirStat.ino !== rootLs.ino) {
    return { ok: false, error: "所选路径不是有效文件夹" }
  }
  if (await isProtectedDirectory(realDir, storePath)) {
    return { ok: false, error: "出于安全限制，该受保护目录不可授权读取" }
  }

  if (subpath !== undefined) {
    const derived = path.join(realDir, subpath)
    try {
      const derivedLs = await lstat(derived)
      if (derivedLs.isSymbolicLink() || !derivedLs.isDirectory()) {
        return { ok: false, error: `所选目录下的 ${subpath} 不是合法文件夹` }
      }
      const realDerived = await realpath(derived)
      if (
        !isPathInside(realDir, realDerived) ||
        normalizePathKey(path.dirname(realDerived)) !== normalizePathKey(realDir)
      ) {
        return { ok: false, error: `所选目录下的 ${subpath} 越出了所选目录范围` }
      }
      if (await isProtectedDirectory(realDerived, storePath)) {
        return { ok: false, error: `所选目录下的 ${subpath} 属于受保护目录` }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return { ok: false, error: `无法校验所选目录下的 ${subpath} 子目录` }
      }
    }
  }

  const grant: DurableDirectoryGrant = {
    path: realDir,
    device: dirStat.dev.toString(),
    inode: dirStat.ino.toString(),
    ...(subpath !== undefined ? { subpath } : {})
  }

  return enqueueDurableGrantTask(async () => {
    try {
      options?.assertBeforeCommit?.()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "窗口上下文已失效" }
    }
    const current = await inspectGrantStoreFile(storePath)
    if (current.kind === "invalid") {
      return { ok: false, error: current.error }
    }
    const existing =
      current.kind === "ok" ? current.payload : { version: 2 as const, files: [], directories: [] }
    const nextPayload: DurableRendererFileGrantsPayloadV2 = {
      version: 2,
      files: existing.files,
      directories: normalizeDirectoryGrants([...existing.directories, grant]),
      ...(existing.retiredStoreIdentities
        ? { retiredStoreIdentities: existing.retiredStoreIdentities }
        : {}),
      ...(existing.unscrubbedRetiredStoreIdentities
        ? { unscrubbedRetiredStoreIdentities: existing.unscrubbedRetiredStoreIdentities }
        : {})
    }
    try {
      await writeDurableGrantsPayloadAtomic(
        storePath,
        nextPayload,
        current.kind === "ok" ? current.storeIdentity : null,
        options?.assertBeforeCommit
      )
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "写入目录授权记录失败" }
    }
    return { ok: true, path: subpath ? path.join(realDir, subpath) : realDir }
  })
}

export async function getDurableRendererFileGrants(options?: {
  grantStorePath?: string
}): Promise<{ directories: DurableDirectoryGrant[]; files: DurableFileGrant[] }> {
  const storePath = resolveGrantStorePath(options?.grantStorePath)
  await durableGrantWriteQueue
  const current = await inspectGrantStoreFile(storePath)
  if (current.kind === "missing") {
    return { directories: [], files: [] }
  }
  if (current.kind === "invalid") {
    console.warn(`[RendererFileAuth] Ignoring invalid grant store at ${storePath}: ${current.error}`)
    return { directories: [], files: [] }
  }
  return {
    directories: current.payload.directories,
    files: current.payload.files
  }
}

export async function doesPickedPathCoverTarget(
  pickedPath: string,
  targetPath: string,
  kind: "file" | "directory"
): Promise<boolean> {
  if (!isValidPathSyntax(pickedPath) || !isValidPathSyntax(targetPath)) {
    return false
  }
  const resolvedPicked = path.resolve(pickedPath)
  const resolvedTarget = path.resolve(targetPath)

  try {
    const pickedLs = await lstat(resolvedPicked)
    if (pickedLs.isSymbolicLink()) return false
    if (kind === "file") {
      if (!pickedLs.isFile()) return false
      const targetLs = await lstat(resolvedTarget)
      if (targetLs.isSymbolicLink() || !targetLs.isFile()) return false
      const [pickedParent, targetParent] = await Promise.all([
        realpath(path.dirname(resolvedPicked)),
        realpath(path.dirname(resolvedTarget))
      ])
      return (
        normalizePathKey(pickedParent) === normalizePathKey(targetParent) &&
        normalizeFileName(path.basename(resolvedPicked)) === normalizeFileName(path.basename(resolvedTarget))
      )
    }

    if (!pickedLs.isDirectory()) return false
    const realPicked = await realpath(resolvedPicked)
    let realTarget: string
    try {
      realTarget = await realpath(resolvedTarget)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return false
      const parentReal = await realpath(path.dirname(resolvedTarget))
      realTarget = path.join(parentReal, path.basename(resolvedTarget))
    }
    return isPathInside(realPicked, realTarget)
  } catch {
    return false
  }
}

function ensureSenderLifecycleCleanup(sender: RendererSenderLike): void {
  if (!Number.isSafeInteger(sender.id) || trackedSenderLifecycles.has(sender.id)) return
  trackedSenderLifecycles.add(sender.id)
  const senderId = sender.id
  sender.once?.("destroyed", () => {
    trackedSenderLifecycles.delete(senderId)
    pickedFilesBySender.delete(senderId)
  })
  sender.on?.("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      pickedFilesBySender.delete(senderId)
    }
  })
}

export function revokeRendererPickedFiles(senderId: number): void {
  pickedFilesBySender.delete(senderId)
}

export function authorizeRendererPickedFile(sender: RendererSenderLike, filePath: string): boolean {
  if (!Number.isSafeInteger(sender.id) || !isValidPathSyntax(filePath)) return false
  const resolved = path.resolve(filePath)
  try {
    const ls = lstatSync(resolved)
    if (ls.isSymbolicLink() || !ls.isFile()) return false
    const realParent = realpathSync(path.dirname(resolved))
    const realFile = realpathSync(resolved)
    const fileStat = statSync(realFile, { bigint: true })
    const parentStat = statSync(realParent, { bigint: true })
    if (!fileStat.isFile() || !parentStat.isDirectory()) return false
    if (
      !isSafeFileNameSegment(path.basename(resolved)) ||
      !isSafeFileNameSegment(path.basename(realFile)) ||
      !isPathInside(realParent, realFile) ||
      normalizePathKey(path.dirname(realFile)) !== normalizePathKey(realParent) ||
      normalizeFileName(path.basename(realFile)) !== normalizeFileName(path.basename(resolved))
    ) {
      return false
    }
    const defaultStorePath = getDefaultRendererFileGrantsPath()
    if (
      isProtectedPath(realFile) ||
      findProtectedMarketRoot(realFile) ||
      isGrantStoreTargetSync(realFile, defaultStorePath, { dev: fileStat.dev, ino: fileStat.ino })
    ) {
      return false
    }

    ensureSenderLifecycleCleanup(sender)
    let entries = pickedFilesBySender.get(sender.id)
    if (!entries) {
      entries = new Map()
      pickedFilesBySender.set(sender.id, entries)
    }
    const key = fileGrantSlotKey(realParent, path.basename(realFile))
    entries.delete(key)
    entries.set(key, {
      path: realFile,
      parentPath: realParent,
      parentDevice: parentStat.dev.toString(),
      parentInode: parentStat.ino.toString(),
      fileName: path.basename(realFile)
    })
    while (entries.size > MAX_PICKED_FILES_PER_SENDER) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
    return true
  } catch {
    return false
  }
}

async function assertPinnedParentIdentity(grant: DurableFileGrant): Promise<boolean> {
  const expectedParent = parseGrantIdentity(grant.parentDevice, grant.parentInode)
  if (!expectedParent) return false
  try {
    const realParent = await realpath(grant.parentPath)
    if (normalizePathKey(realParent) !== normalizePathKey(grant.parentPath)) return false
    const actualParent = await getStatIdentity(grant.parentPath)
    return sameIdentity(actualParent, expectedParent)
  } catch {
    return false
  }
}

async function resolveMatchingFileGrant(params: {
  senderId: number
  resolvedCandidate: string
  durableFileGrants: readonly DurableFileGrant[]
}): Promise<DurableFileGrant | null> {
  try {
    const ls = await lstat(params.resolvedCandidate)
    if (ls.isSymbolicLink() || !ls.isFile()) return null
  } catch {
    return null
  }

  let realCandidateParent: string
  try {
    realCandidateParent = await realpath(path.dirname(params.resolvedCandidate))
  } catch {
    return null
  }
  const candidateName = path.basename(params.resolvedCandidate)
  const slotKey = fileGrantSlotKey(realCandidateParent, candidateName)

  const sessionMatch = pickedFilesBySender.get(params.senderId)?.get(slotKey)
  if (sessionMatch && (await assertPinnedParentIdentity(sessionMatch))) {
    return sessionMatch
  }

  for (const grant of params.durableFileGrants) {
    if (
      normalizePathKey(grant.parentPath) === normalizePathKey(realCandidateParent) &&
      normalizeFileName(grant.fileName) === normalizeFileName(candidateName) &&
      (await assertPinnedParentIdentity(grant))
    ) {
      return grant
    }
  }
  return null
}

async function resolveEffectiveDirectoryGrantRoot(
  grant: DurableDirectoryGrant,
  storePath: string
): Promise<string | null> {
  const expected = parseGrantIdentity(grant.device, grant.inode)
  if (!expected) return null
  try {
    const realGrantPath = await realpath(grant.path)
    if (normalizePathKey(realGrantPath) !== normalizePathKey(grant.path)) return null
    const actual = await getStatIdentity(grant.path)
    if (!sameIdentity(actual, expected)) return null
    if (await isProtectedDirectory(grant.path, storePath)) return null

    if (grant.subpath === undefined) {
      return grant.path
    }
    if (!isSafeSubpathSegment(grant.subpath)) return null

    const derived = path.join(grant.path, grant.subpath)
    const derivedLs = await lstat(derived)
    if (derivedLs.isSymbolicLink() || !derivedLs.isDirectory()) return null
    const realDerived = await realpath(derived)
    if (
      !isPathInside(grant.path, realDerived) ||
      normalizePathKey(path.dirname(realDerived)) !== normalizePathKey(grant.path)
    ) {
      return null
    }
    if (await isProtectedDirectory(realDerived, storePath)) return null
    return realDerived
  } catch {
    return null
  }
}

async function resolveCandidatePathForDirectoryMatching(
  resolvedCandidate: string
): Promise<string | null> {
  try {
    return await realpath(resolvedCandidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return null
    }
    try {
      const parentReal = await realpath(path.dirname(resolvedCandidate))
      return path.join(parentReal, path.basename(resolvedCandidate))
    } catch {
      return null
    }
  }
}

async function resolveFixedRoot(
  resolvedCandidate: string,
  realCandidate: string | null,
  authorizedRoots: readonly string[]
): Promise<string | null> {
  let bestRoot: string | null = null
  for (const root of authorizedRoots) {
    if (!isValidPathSyntax(root)) continue
    const resolvedRoot = path.resolve(root)
    if (resolvedRoot === path.parse(resolvedRoot).root) continue

    let matched = false
    try {
      const realRoot = await realpath(resolvedRoot)
      matched = realCandidate
        ? isPathInside(realRoot, realCandidate)
        : isPathInside(resolvedRoot, resolvedCandidate)
    } catch {
      matched = false
    }
    if (!matched) continue
    if (!bestRoot || resolvedRoot.length > bestRoot.length) {
      bestRoot = resolvedRoot
    }
  }
  return bestRoot
}

async function openStableFileOrMapAccessDenied(
  trustedRootPath: string,
  candidatePath: string,
  options?: OpenStableFileHandleOptions
): Promise<StableFileHandle> {
  try {
    return await openStableFileHandle(trustedRootPath, candidatePath, options)
  } catch (error) {
    if (error instanceof RendererFileAccessDeniedError) {
      throw error
    }
    if (error instanceof Error && error.message.startsWith("Access denied:")) {
      throw new RendererFileAccessDeniedError(error.message, "access-denied")
    }
    throw error
  }
}

async function assertOpenedFileNotProtected(
  opened: StableFileHandle,
  storePath: string
): Promise<void> {
  if (
    isProtectedPath(opened.filePath) ||
    findProtectedMarketRoot(opened.filePath) ||
    (await isGrantStoreTarget(opened.filePath, storePath, {
      dev: opened.identity.device,
      ino: opened.identity.inode
    }))
  ) {
    throw new RendererFileAccessDeniedError("Access denied: file is protected", "protected")
  }
}

export async function readAuthorizedRendererFile(params: {
  senderId: number
  filePath: string
  maxBytes: number
  authorizedRoots: readonly string[]
  durableDirectoryGrants?: readonly DurableDirectoryGrant[]
  durableFileGrants?: readonly DurableFileGrant[]
  grantStorePath?: string
}): Promise<{ filePath: string; buffer: Buffer; size: number }> {
  if (!Number.isSafeInteger(params.senderId)) {
    throw new Error("无效的渲染进程上下文")
  }
  if (!isValidPathSyntax(params.filePath)) {
    throw new Error("文件路径无效")
  }

  const storePath = resolveGrantStorePath(params.grantStorePath)
  const resolvedCandidate = path.resolve(params.filePath)
  if (
    isProtectedPath(resolvedCandidate) ||
    findProtectedMarketRoot(resolvedCandidate) ||
    (await isGrantStoreTarget(resolvedCandidate, storePath))
  ) {
    throw new RendererFileAccessDeniedError("Access denied: file is protected", "protected")
  }

  const matchedFileGrant = await resolveMatchingFileGrant({
    senderId: params.senderId,
    resolvedCandidate,
    durableFileGrants: params.durableFileGrants ?? []
  })
  if (matchedFileGrant) {
    const pinnedParent = parseGrantIdentity(
      matchedFileGrant.parentDevice,
      matchedFileGrant.parentInode
    )
    if (!pinnedParent) {
      throw new RendererFileAccessDeniedError(
        "Access denied: authorized parent directory identity is invalid",
        "access-denied"
      )
    }
    const slotPath = path.join(matchedFileGrant.parentPath, matchedFileGrant.fileName)
    let preSlotLs: Awaited<ReturnType<typeof lstat>>
    try {
      preSlotLs = await lstat(slotPath)
    } catch {
      throw new RendererFileAccessDeniedError(
        "Access denied: file is not within an authorized workspace or picker grant",
        "access-denied"
      )
    }
    if (preSlotLs.isSymbolicLink() || !preSlotLs.isFile()) {
      throw new RendererFileAccessDeniedError(
        "Access denied: file is not within an authorized workspace or picker grant",
        "access-denied"
      )
    }

    const opened = await openStableFileOrMapAccessDenied(matchedFileGrant.parentPath, slotPath, {
      pinnedDirectory: {
        path: matchedFileGrant.parentPath,
        device: pinnedParent.dev,
        inode: pinnedParent.ino
      },
      rejectLeafSymlink: true
    })
    try {
      await assertOpenedFileNotProtected(opened, storePath)
      const buffer = await readStableFileHandleBounded(opened, params.maxBytes)

      if (
        opened.rootIdentity.device !== pinnedParent.dev ||
        opened.rootIdentity.inode !== pinnedParent.ino ||
        !(await assertPinnedParentIdentity(matchedFileGrant))
      ) {
        throw new RendererFileAccessDeniedError(
          "Access denied: authorized parent directory changed during read",
          "access-denied"
        )
      }
      const postSlotLs = await lstat(slotPath, { bigint: true })
      if (
        postSlotLs.isSymbolicLink() ||
        !postSlotLs.isFile() ||
        postSlotLs.dev !== opened.identity.device ||
        postSlotLs.ino !== opened.identity.inode ||
        normalizePathKey(path.dirname(opened.filePath)) !==
          normalizePathKey(matchedFileGrant.parentPath) ||
        normalizeFileName(path.basename(opened.filePath)) !==
          normalizeFileName(matchedFileGrant.fileName)
      ) {
        throw new RendererFileAccessDeniedError(
          "Access denied: authorized file slot changed during read",
          "access-denied"
        )
      }
      await opened.assertPathIdentity()
      return { filePath: opened.filePath, buffer, size: opened.size }
    } finally {
      await opened.close()
    }
  }

  const realCandidate = await resolveCandidatePathForDirectoryMatching(resolvedCandidate)
  if (
    realCandidate &&
    (isProtectedPath(realCandidate) ||
      findProtectedMarketRoot(realCandidate) ||
      (await isGrantStoreTarget(realCandidate, storePath)))
  ) {
    throw new RendererFileAccessDeniedError("Access denied: file is protected", "protected")
  }

  let bestDirMatch: { grant: DurableDirectoryGrant; effectiveRoot: string } | null = null
  if (realCandidate && (params.durableDirectoryGrants?.length ?? 0) > 0) {
    for (const grant of params.durableDirectoryGrants ?? []) {
      const effectiveRoot = await resolveEffectiveDirectoryGrantRoot(grant, storePath)
      if (!effectiveRoot || !isPathInside(effectiveRoot, realCandidate)) continue
      if (!bestDirMatch || effectiveRoot.length > bestDirMatch.effectiveRoot.length) {
        bestDirMatch = { grant, effectiveRoot }
      }
    }
  }

  if (bestDirMatch) {
    const { grant: matchedGrant, effectiveRoot } = bestDirMatch
    const pinnedDirId = parseGrantIdentity(matchedGrant.device, matchedGrant.inode)
    if (!pinnedDirId) {
      throw new RendererFileAccessDeniedError(
        "Access denied: authorized directory identity is invalid",
        "access-denied"
      )
    }
    const opened = await openStableFileOrMapAccessDenied(effectiveRoot, resolvedCandidate, {
      pinnedDirectory: {
        path: matchedGrant.path,
        device: pinnedDirId.dev,
        inode: pinnedDirId.ino,
        ...(matchedGrant.subpath !== undefined ? { subpath: matchedGrant.subpath } : {})
      }
    })
    try {
      await assertOpenedFileNotProtected(opened, storePath)
      const buffer = await readStableFileHandleBounded(opened, params.maxBytes)

      const postEffectiveRoot = await resolveEffectiveDirectoryGrantRoot(matchedGrant, storePath)
      const postRootId = postEffectiveRoot ? await getStatIdentity(postEffectiveRoot) : null
      if (
        !postEffectiveRoot ||
        !postRootId ||
        postRootId.dev !== opened.rootIdentity.device ||
        postRootId.ino !== opened.rootIdentity.inode ||
        normalizePathKey(postEffectiveRoot) !== normalizePathKey(opened.rootPath) ||
        !isPathInside(matchedGrant.path, opened.filePath) ||
        !isPathInside(postEffectiveRoot, opened.filePath)
      ) {
        throw new RendererFileAccessDeniedError(
          "Access denied: authorized directory identity changed during read",
          "access-denied"
        )
      }
      await opened.assertPathIdentity()
      return { filePath: opened.filePath, buffer, size: opened.size }
    } finally {
      await opened.close()
    }
  }

  const fixedRoot = await resolveFixedRoot(resolvedCandidate, realCandidate, params.authorizedRoots)
  if (!fixedRoot) {
    throw new RendererFileAccessDeniedError(
      "Access denied: file is not within an authorized workspace or picker grant",
      "access-denied"
    )
  }

  const opened = await openStableFileOrMapAccessDenied(fixedRoot, resolvedCandidate)
  try {
    await assertOpenedFileNotProtected(opened, storePath)
    const buffer = await readStableFileHandleBounded(opened, params.maxBytes)
    await opened.assertPathIdentity()
    return { filePath: opened.filePath, buffer, size: opened.size }
  } finally {
    await opened.close()
  }
}
