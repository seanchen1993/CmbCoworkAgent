import { createHash, randomUUID } from "node:crypto"
import type { BigIntStats } from "node:fs"
import { lstat, rmdir, unlink } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { StorageCleanupPreview, StorageCleanupResult } from "../../shared/storage-management"
import { directoryNames, diskFreeBytes, isPlainDirectory, samePath } from "./filesystem"
import { withGitArchiveLock } from "./git-archive-lock"

const RETENTION_DAYS = 30
const PREVIEW_LIFETIME_MS = 10 * 60_000
const BATCH_LIMIT = 100
const MAX_PREVIEWS = 4
const MAX_BLOBS_PER_SNAPSHOT = 4096
const SNAPSHOT_NAME = /^\d+-\d+-[0-9a-f]{8}$/
const BUCKET_NAME = /^[0-9a-f]{40}$/
const ARCHIVES = ["processed", "skipped"] as const

interface Member {
  file: string
  identity: string
  bytes: number
}

interface Candidate {
  path: string
  directory: string
  blobsDirectory: string | null
  files: Member[]
  bytes: number
  newest: number
}

interface Authorization {
  path: string
  digest: string
  bytes: number
}

interface Preview {
  root: string
  rootIdentity: string
  expiresAt: number
  candidates: Authorization[]
}

const previews = new Map<string, Preview>()

function identity(info: BigIntStats): string {
  // birthtime protects against an inode recycled between preview and confirmation.
  if (!info.ino) throw new Error("文件系统没有提供可验证的文件身份")
  return [info.dev, info.ino, info.birthtimeNs].join(":")
}

function fileStamp(info: BigIntStats): string {
  return [identity(info), info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(":")
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

async function directoryIdentity(path: string): Promise<string> {
  if (!(await isPlainDirectory(path))) throw new Error("目录或上级路径已改变")
  return identity(await lstat(path, { bigint: true }))
}

async function inspectCandidate(path: string, cutoff: number): Promise<Candidate | null> {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || !(await isPlainDirectory(path))) {
    throw new Error("归档不是普通目录")
  }
  if (Number(info.mtimeMs) > cutoff) return null
  let newest = Number(info.mtimeMs)
  let bytes = 0
  let hasMetadata = false
  let blobsDirectory: string | null = null
  const files: Member[] = []
  async function add(file: string): Promise<void> {
    const entry = await lstat(file, { bigint: true })
    if (process.platform === "win32" && !(entry.mode & 0o200n))
      throw new Error("归档含只读保护文件")
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n) {
      throw new Error("归档内包含非独占普通文件")
    }
    const size = Number(entry.size)
    newest = Math.max(newest, Number(entry.mtimeMs))
    bytes += size
    files.push({ file, identity: fileStamp(entry), bytes: size })
  }
  for await (const name of directoryNames(path)) {
    const entry = join(path, name)
    if (name === "meta.json") {
      await add(entry)
      hasMetadata = true
    } else if (name === "files") {
      blobsDirectory = await directoryIdentity(entry)
      newest = Math.max(newest, Number((await lstat(entry, { bigint: true })).mtimeMs))
      for await (const blob of directoryNames(entry)) {
        if (!/^\d{4,}\.blob$/.test(blob) || files.length >= MAX_BLOBS_PER_SNAPSHOT) {
          throw new Error("归档载荷超出已知格式或单次校验上限")
        }
        await add(join(entry, blob))
      }
    } else {
      throw new Error("归档内包含其他文件")
    }
  }
  if (!hasMetadata) throw new Error("归档缺少快照元数据")
  if (newest > cutoff) return null
  // Keep metadata last so a partial deletion retains a recognizable snapshot.
  files.sort(
    (a, b) =>
      Number(a.file === join(path, "meta.json")) - Number(b.file === join(path, "meta.json")) ||
      a.file.localeCompare(b.file)
  )
  return { path, directory: identity(info), blobsDirectory, files, bytes, newest }
}

function digest(candidate: Candidate): string {
  // Each outstanding preview retains one digest per snapshot, irrespective of its blob count.
  const hash = createHash("sha256")
  hash.update(JSON.stringify([candidate.directory, candidate.blobsDirectory, candidate.newest]))
  for (const member of candidate.files) hash.update(JSON.stringify(member))
  return hash.digest("hex")
}

export async function previewGitArchiveCleanup(dataRoot: string): Promise<StorageCleanupPreview> {
  const root = resolve(dataRoot)
  const rootIdentity = await directoryIdentity(root)
  const events = join(root, "git-hooks", "events")
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000
  const candidates: Authorization[] = []
  let skippedEntries = 0
  try {
    await directoryIdentity(events)
    scan: for await (const repo of directoryNames(events)) {
      if (!BUCKET_NAME.test(repo)) continue
      for (const state of ARCHIVES) {
        const archive = join(events, repo, state)
        try {
          await directoryIdentity(archive)
          for await (const name of directoryNames(archive)) {
            if (!SNAPSHOT_NAME.test(name)) {
              skippedEntries++
              continue
            }
            try {
              const candidate = await inspectCandidate(join(archive, name), cutoff)
              if (candidate) {
                candidates.push({
                  path: candidate.path,
                  digest: digest(candidate),
                  bytes: candidate.bytes
                })
              }
            } catch {
              skippedEntries++
            }
            if (candidates.length === BATCH_LIMIT) break scan
          }
        } catch (error) {
          if (!missing(error)) skippedEntries++
        }
      }
    }
  } catch (error) {
    if (!missing(error)) skippedEntries++
  }
  for (const [token, value] of previews) {
    if (value.expiresAt <= Date.now()) previews.delete(token)
  }
  if (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value!)
  const token = randomUUID()
  const expiresAt = Date.now() + PREVIEW_LIFETIME_MS
  previews.set(token, { root, rootIdentity, expiresAt, candidates })
  return {
    token,
    expiresAt,
    retentionDays: RETENTION_DAYS,
    eligibleCount: candidates.length,
    eligibleBytes: candidates.reduce((total, candidate) => total + candidate.bytes, 0),
    skippedEntries
  }
}

export async function applyGitArchiveCleanup(
  dataRoot: string,
  token: string
): Promise<StorageCleanupResult> {
  const preview = previews.get(token)
  if (!preview || preview.expiresAt <= Date.now() || !samePath(preview.root, dataRoot)) {
    throw new Error("归档清理预览已失效，请重新预览")
  }
  previews.delete(token)
  const root = preview.root
  if ((await directoryIdentity(root)) !== preview.rootIdentity) {
    throw new Error("数据目录已经更换，请重新预览")
  }
  const result: StorageCleanupResult = {
    removedCount: 0,
    removedBytes: 0,
    skippedCount: 0,
    failedCount: 0,
    freeBytesBefore: await diskFreeBytes(root),
    freeBytesAfter: null
  }
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000
  for (const expected of preview.candidates) {
    await withGitArchiveLock(dirname(expected.path), async () => {
      let current: Candidate | null
      try {
        current = await inspectCandidate(expected.path, cutoff)
        if (
          !current ||
          digest(current) !== expected.digest ||
          (await directoryIdentity(root)) !== preview.rootIdentity
        ) {
          result.skippedCount++
          return
        }
      } catch {
        result.skippedCount++
        return
      }
      try {
        for (const member of current.files) {
          const parent = dirname(member.file)
          const wanted = samePath(parent, current.path) ? current.directory : current.blobsDirectory
          if (
            (await directoryIdentity(parent)) !== wanted ||
            fileStamp(await lstat(member.file, { bigint: true })) !== member.identity
          ) {
            result.skippedCount++
            return
          }
          await unlink(member.file)
          result.removedBytes += member.bytes
        }
        if (current.blobsDirectory) {
          const directory = join(current.path, "files")
          if ((await directoryIdentity(directory)) !== current.blobsDirectory) {
            result.skippedCount++
            return
          }
          await rmdir(directory)
        }
        if ((await directoryIdentity(current.path)) !== current.directory) {
          result.skippedCount++
          return
        }
        await rmdir(current.path)
        result.removedCount++
      } catch {
        result.failedCount++
      }
    })
  }
  result.freeBytesAfter = await diskFreeBytes(root)
  return result
}
