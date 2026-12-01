import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { WebContents } from "electron"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { findProtectedMarketRoot } from "./market-content"
import { isProtectedPath } from "./external-file-read-tokens"
import { openStableFileHandle, readStableFileHandleBounded } from "./stable-file-handle"

const MAX_PICKED_FILES_PER_SENDER = 500
const MAX_DURABLE_APPROVED_FILES = 500
const MAX_DURABLE_APPROVED_DIRECTORIES = 200
const MAX_PATH_CHARS = 32_768
const RENDERER_FILE_GRANTS_FILENAME = "renderer-file-grants.json"

type RendererSenderLike = Pick<WebContents, "id"> & {
  once?: (event: "destroyed", listener: () => void) => unknown
  on?: (
    event: "did-start-navigation",
    listener: (event: unknown, url: string, isInPlace: boolean, isMainFrame: boolean) => void
  ) => unknown
}

interface DurableRendererFileGrantsPayload {
  version: 1
  files: string[]
  directories: string[]
}

const pickedFilesBySender = new Map<number, Map<string, string>>()
const trackedSenderLifecycles = new Set<number>()
let durableGrantWriteQueue: Promise<void> = Promise.resolve()

function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function getPathVariants(targetPath: string): string[] {
  const resolved = path.resolve(targetPath)
  try {
    const real = realpathSync(resolved)
    return normalizePathKey(real) === normalizePathKey(resolved) ? [resolved] : [resolved, real]
  } catch {
    return [resolved]
  }
}

function isPathInside(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function getDefaultRendererFileGrantsPath(): string {
  return path.join(getCmbCoworkAgentDataRoot(), RENDERER_FILE_GRANTS_FILENAME)
}

function resolveGrantStorePath(override?: string): string {
  return override ? path.resolve(override) : getDefaultRendererFileGrantsPath()
}

function isGrantStoreTarget(candidatePath: string, grantStorePath: string): boolean {
  const candidateKeys = new Set(getPathVariants(candidatePath).map(normalizePathKey))
  for (const target of [
    ...getPathVariants(grantStorePath),
    ...getPathVariants(getDefaultRendererFileGrantsPath())
  ]) {
    if (candidateKeys.has(normalizePathKey(target))) {
      return true
    }
  }
  return false
}

function isSafeDurableFilePath(candidatePath: string, grantStorePath: string): boolean {
  if (
    typeof candidatePath !== "string" ||
    !candidatePath ||
    candidatePath.length > MAX_PATH_CHARS ||
    !path.isAbsolute(candidatePath)
  ) {
    return false
  }
  const resolved = path.resolve(candidatePath)
  if (
    isProtectedPath(resolved) ||
    findProtectedMarketRoot(resolved) ||
    isGrantStoreTarget(resolved, grantStorePath)
  ) {
    return false
  }
  return true
}

function isSafeDurableDirectoryPath(candidatePath: string, grantStorePath: string): boolean {
  if (
    typeof candidatePath !== "string" ||
    !candidatePath ||
    candidatePath.length > MAX_PATH_CHARS ||
    !path.isAbsolute(candidatePath)
  ) {
    return false
  }
  const resolved = path.resolve(candidatePath)
  if (resolved === path.parse(resolved).root) {
    return false
  }

  for (const resolvedVariant of getPathVariants(resolved)) {
    const resolvedKey = normalizePathKey(resolvedVariant)
    for (const homeVariant of getPathVariants(homedir())) {
      if (resolvedKey === normalizePathKey(homeVariant)) {
        return false
      }
    }
    for (const dataRootVariant of getPathVariants(getCmbCoworkAgentDataRoot())) {
      if (
        isPathInside(resolvedVariant, dataRootVariant) ||
        isPathInside(dataRootVariant, resolvedVariant)
      ) {
        return false
      }
    }
  }

  if (
    isProtectedPath(resolved) ||
    findProtectedMarketRoot(resolved) ||
    isGrantStoreTarget(resolved, grantStorePath)
  ) {
    return false
  }
  return true
}

function normalizeDurableEntries(
  values: unknown,
  validator: (candidate: string) => boolean,
  maxEntries: number
): string[] {
  if (!Array.isArray(values)) return []
  const deduped = new Map<string, string>()
  for (const value of values) {
    if (typeof value !== "string" || !validator(value)) continue
    const resolved = path.resolve(value)
    const key = normalizePathKey(resolved)
    deduped.delete(key)
    deduped.set(key, resolved)
  }
  const list = [...deduped.values()]
  return list.length > maxEntries ? list.slice(-maxEntries) : list
}

async function readDurableGrantsPayload(
  storePath: string
): Promise<DurableRendererFileGrantsPayload> {
  try {
    const raw = await readFile(storePath, "utf-8")
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { version: 1, files: [], directories: [] }
    }
    const record = parsed as Record<string, unknown>
    return {
      version: 1,
      files: normalizeDurableEntries(
        record.files,
        (candidate) => isSafeDurableFilePath(candidate, storePath),
        MAX_DURABLE_APPROVED_FILES
      ),
      directories: normalizeDurableEntries(
        record.directories,
        (candidate) => isSafeDurableDirectoryPath(candidate, storePath),
        MAX_DURABLE_APPROVED_DIRECTORIES
      )
    }
  } catch {
    return { version: 1, files: [], directories: [] }
  }
}

async function writeDurableGrantsPayloadAtomic(
  storePath: string,
  payload: DurableRendererFileGrantsPayload
): Promise<void> {
  await mkdir(path.dirname(storePath), { recursive: true })
  const temporaryPath = `${storePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8")
    await rename(temporaryPath, storePath)
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

function enqueueDurableGrantWrite(task: () => Promise<void>): Promise<void> {
  const next = durableGrantWriteQueue.then(task, task)
  durableGrantWriteQueue = next.catch(() => undefined)
  return next
}

export async function recordDurableRendererApprovedFile(
  filePath: string,
  options?: { grantStorePath?: string }
): Promise<boolean> {
  const storePath = resolveGrantStorePath(options?.grantStorePath)
  if (!isSafeDurableFilePath(filePath, storePath)) return false

  const resolved = path.resolve(filePath)
  let real: string
  try {
    real = await realpath(resolved)
  } catch {
    return false
  }
  if (!isSafeDurableFilePath(real, storePath)) return false

  await enqueueDurableGrantWrite(async () => {
    const payload = await readDurableGrantsPayload(storePath)
    const files = normalizeDurableEntries(
      [...payload.files, resolved],
      (candidate) => isSafeDurableFilePath(candidate, storePath),
      MAX_DURABLE_APPROVED_FILES
    )
    await writeDurableGrantsPayloadAtomic(storePath, {
      version: 1,
      files,
      directories: payload.directories
    })
  })
  return true
}

export async function recordDurableRendererApprovedDirectory(
  dirPath: string,
  options?: { grantStorePath?: string }
): Promise<boolean> {
  const storePath = resolveGrantStorePath(options?.grantStorePath)
  if (!isSafeDurableDirectoryPath(dirPath, storePath)) return false

  const resolved = path.resolve(dirPath)
  try {
    const real = await realpath(resolved)
    if (!isSafeDurableDirectoryPath(real, storePath)) return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return false
    }
    try {
      const parentReal = await realpath(path.dirname(resolved))
      const syntheticChild = path.join(parentReal, path.basename(resolved))
      if (!isSafeDurableDirectoryPath(syntheticChild, storePath)) {
        return false
      }
    } catch {
      return false
    }
  }

  await enqueueDurableGrantWrite(async () => {
    const payload = await readDurableGrantsPayload(storePath)
    const directories = normalizeDurableEntries(
      [...payload.directories, resolved],
      (candidate) => isSafeDurableDirectoryPath(candidate, storePath),
      MAX_DURABLE_APPROVED_DIRECTORIES
    )
    await writeDurableGrantsPayloadAtomic(storePath, {
      version: 1,
      files: payload.files,
      directories
    })
  })
  return true
}

export async function getDurableRendererFileGrants(options?: {
  grantStorePath?: string
}): Promise<{ roots: string[]; files: string[] }> {
  const storePath = resolveGrantStorePath(options?.grantStorePath)
  await durableGrantWriteQueue
  const payload = await readDurableGrantsPayload(storePath)
  return {
    roots: payload.directories,
    files: payload.files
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

export function authorizeRendererPickedFile(sender: RendererSenderLike, filePath: string): void {
  if (!Number.isSafeInteger(sender.id) || typeof filePath !== "string" || !filePath) return
  if (filePath.length > MAX_PATH_CHARS || !path.isAbsolute(filePath)) return
  const resolved = path.resolve(filePath)
  if (
    isProtectedPath(resolved) ||
    findProtectedMarketRoot(resolved) ||
    isGrantStoreTarget(resolved, getDefaultRendererFileGrantsPath())
  ) {
    return
  }

  ensureSenderLifecycleCleanup(sender)
  let entries = pickedFilesBySender.get(sender.id)
  if (!entries) {
    entries = new Map()
    pickedFilesBySender.set(sender.id, entries)
  }
  const key = normalizePathKey(resolved)
  entries.delete(key)
  entries.set(key, resolved)
  while (entries.size > MAX_PICKED_FILES_PER_SENDER) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
}

function resolveTrustedRootForCandidate(params: {
  senderId: number
  resolvedCandidate: string
  authorizedRoots: readonly string[]
  authorizedFiles?: readonly string[]
}): string | null {
  const candidateKey = normalizePathKey(params.resolvedCandidate)
  const picked = pickedFilesBySender.get(params.senderId)?.get(candidateKey)
  if (picked) {
    return path.dirname(picked)
  }

  for (const file of params.authorizedFiles ?? []) {
    if (typeof file !== "string" || !file || !path.isAbsolute(file)) continue
    if (normalizePathKey(file) === candidateKey) {
      return path.dirname(path.resolve(file))
    }
  }

  let bestRoot: string | null = null
  for (const root of params.authorizedRoots) {
    if (typeof root !== "string" || !root || !path.isAbsolute(root)) continue
    const resolvedRoot = path.resolve(root)
    if (resolvedRoot === path.parse(resolvedRoot).root) continue
    if (!isPathInside(resolvedRoot, params.resolvedCandidate)) continue
    if (!bestRoot || resolvedRoot.length > bestRoot.length) {
      bestRoot = resolvedRoot
    }
  }
  return bestRoot
}

export async function readAuthorizedRendererFile(params: {
  senderId: number
  filePath: string
  maxBytes: number
  authorizedRoots: readonly string[]
  authorizedFiles?: readonly string[]
  grantStorePath?: string
}): Promise<{ filePath: string; buffer: Buffer; size: number }> {
  if (!Number.isSafeInteger(params.senderId)) {
    throw new Error("无效的渲染进程上下文")
  }
  if (
    typeof params.filePath !== "string" ||
    !params.filePath ||
    params.filePath.length > MAX_PATH_CHARS ||
    !path.isAbsolute(params.filePath)
  ) {
    throw new Error("文件路径无效")
  }

  const storePath = resolveGrantStorePath(params.grantStorePath)
  const resolvedCandidate = path.resolve(params.filePath)
  if (
    isProtectedPath(resolvedCandidate) ||
    findProtectedMarketRoot(resolvedCandidate) ||
    isGrantStoreTarget(resolvedCandidate, storePath)
  ) {
    throw new Error("Access denied: file is protected")
  }

  const trustedRoot = resolveTrustedRootForCandidate({
    senderId: params.senderId,
    resolvedCandidate,
    authorizedRoots: params.authorizedRoots,
    authorizedFiles: params.authorizedFiles
  })
  if (!trustedRoot) {
    throw new Error("Access denied: file is not within an authorized workspace or picker grant")
  }

  const opened = await openStableFileHandle(trustedRoot, resolvedCandidate)
  try {
    if (
      isProtectedPath(opened.filePath) ||
      findProtectedMarketRoot(opened.filePath) ||
      isGrantStoreTarget(opened.filePath, storePath)
    ) {
      throw new Error("Access denied: file is protected")
    }
    const buffer = await readStableFileHandleBounded(opened, params.maxBytes)
    return { filePath: opened.filePath, buffer, size: opened.size }
  } finally {
    await opened.handle.close().catch(() => undefined)
  }
}
