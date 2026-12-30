import { createHash, randomUUID, type Hash } from "node:crypto"
import { createWriteStream, type BigIntStats } from "node:fs"
import { mkdir, lstat, realpath, rename, rm, rmdir, writeFile, link } from "node:fs/promises"
import { basename, dirname, join, relative, sep } from "node:path"
import { Transform, Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { withFileOperation } from "../agent/file-operation-lock"
import { AsyncKeyedLock } from "../ipc/async-keyed-lock"
import { openStableFileHandle, type StableFileHandle } from "../services/stable-file-handle"
import { attachmentFileLimitError } from "../../shared/file-attachment"
import { normalizeGitWorkspacePathKey } from "../../shared/workspace-path"

type VerifySource = (file: StableFileHandle) => Promise<void>

export const MAX_BOT_IMPORT_FILE_BYTES = 100 * 1024 * 1024

/**
 * Persist renderer-provided drag data without ever accepting a renderer path.
 * Check again against the final destination name before writing to disk.
 */
export async function copyBotFileBytes(destination: string, bytes: ArrayBuffer, signal?: AbortSignal): Promise<void> {
  if (!(bytes instanceof ArrayBuffer)) throw new Error("拖入文件无效")
  const error = attachmentFileLimitError(basename(destination), bytes.byteLength)
  if (error) throw new Error(error)
  const temporary = join(dirname(destination), `.${randomUUID()}.part`)
  try {
    await writeFile(temporary, new Uint8Array(bytes), { flag: "wx", mode: 0o600, signal })
    signal?.throwIfAborted()
    await rename(temporary, destination)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

/** Stream an authorized, stable inode. No whole-file buffer; partial outputs are never published. */
export function copyBotFile(
  root: string,
  source: string,
  destination: string,
  signal?: AbortSignal,
  maxBytes = MAX_BOT_IMPORT_FILE_BYTES,
  verifySource?: VerifySource
): Promise<void> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_BOT_IMPORT_FILE_BYTES)
    throw new Error("文件导入大小限制无效")
  return copyStableBotFile(root, source, destination, signal, maxBytes, undefined, verifySource)
}

/** Formal delivery copies and user-selected exports share supported sizes; other imports stay capped. */
export function exportBotFile(
  root: string,
  source: string,
  destination: string,
  signal?: AbortSignal,
  receipt?: { digest: string; size: number; beforeCommit(): void }
): Promise<void> {
  return copyStableBotFile(root, source, destination, signal, receipt?.size ?? Number.MAX_SAFE_INTEGER, receipt)
}

async function copyStableBotFile(
  root: string,
  source: string,
  destination: string,
  signal: AbortSignal | undefined,
  byteLimit: number,
  receipt?: { digest: string; size: number; beforeCommit(): void },
  verifySource?: VerifySource
): Promise<void> {
  const temporary = join(dirname(destination), `.${randomUUID()}.part`)
  try {
    const digest = receipt ? createHash("sha256") : undefined
    const size = await streamBotFileCopy(root, source, temporary, signal, byteLimit, digest, verifySource)
    if (receipt && (size !== receipt.size || digest?.digest("hex") !== receipt.digest))
      throw new Error("原交付附件的字节已变化。")
    signal?.throwIfAborted()
    receipt?.beforeCommit()
    await rename(temporary, destination)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function streamBotFileCopy(
  root: string,
  source: string,
  temporary: string,
  signal: AbortSignal | undefined,
  byteLimit: number,
  digest?: Hash,
  verifySource?: VerifySource
): Promise<number> {
  signal?.throwIfAborted()
  const file = await openStableFileHandle(root, source)
  try {
    if (verifySource) await verifySource(file)
    if (file.size > byteLimit) throw new Error(`单个文件不能超过 ${byteLimit / 1024 / 1024} MiB`)
    let bytes = 0
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length
        digest?.update(chunk)
        callback(bytes > byteLimit ? new Error(`文件超过 ${byteLimit / 1024 / 1024} MiB`) : null, chunk)
      }
    })
    await pipeline(
      // Bound a continuously appended file to its initial size plus one byte;
      // the identity check below rejects growth instead of following it forever.
      file.handle.createReadStream({ autoClose: false, end: file.size }),
      limit,
      createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      { signal }
    )
    await file.assertPathIdentity()
    const after = await file.handle.stat({ bigint: true })
    if (
      after.size !== file.identity.size ||
      after.mtimeNs !== file.identity.modifiedNs ||
      after.ctimeNs !== file.identity.changedNs
    )
      throw new Error("文件在复制过程中发生变化，请重试")
    signal?.throwIfAborted()
    return bytes
  } finally {
    await file.handle.close()
  }
}

type BotDeliverySnapshotBatch = {
  workspace: string
  targets: ReadonlySet<string>
  remember: (path: string, identity: BigIntStats) => void
}

const deliverySnapshotLocks = new AsyncKeyedLock()

// A case-only spelling change may still address the very same hard link.
function snapshotKey(target: string): string {
  const key = normalizeGitWorkspacePathKey(target)
  return process.platform === "darwin" ? key.normalize("NFD").toLowerCase() : key
}

function stagedTarget(workspace: string, staging: string, source: string): string {
  const [directory, digest, name, ...tail] = relative(staging, source).split(sep)
  if (directory !== ".bot-deliveries" || !/^[a-f0-9]{64}$/.test(digest) || !name || tail.length)
    throw new Error("待保留的附件版本无效")
  return join(workspace, directory, digest, name)
}

/** Reserve only the versions this receipt may publish, in one order even for overlapping batches. */
export async function withBotDeliverySnapshotBatch<T>(
  workspace: string,
  run: (batch: BotDeliverySnapshotBatch) => Promise<T>,
  { staging, sources, signal }: { staging: string; sources: string[]; signal: AbortSignal }
): Promise<T> {
  signal.throwIfAborted()
  const root = await realpath(workspace)
  const targets = new Set(sources.map((source) => snapshotKey(stagedTarget(root, staging, source))))
  const keys = [...targets].sort()
  async function publish(index: number): Promise<T> {
    signal.throwIfAborted()
    if (index < keys.length)
      return deliverySnapshotLocks.withKey(keys[index], () => publish(index + 1), signal)
    const created: Array<{ path: string; identity: BigIntStats }> = []
    try {
      return await run({
        workspace: root,
        targets,
        remember: (path, identity) => created.push({ path, identity })
      })
    } catch (error) {
      for (const { path, identity } of created.reverse()) {
        const remove = () => removeUncommittedSnapshotEntry(path, identity)
        // Another filename with the same digest may be linking into this directory.
        const rollback = identity.isDirectory()
          ? deliverySnapshotLocks.withKey(snapshotKey(path), remove)
          : remove()
        await rollback.catch((cleanupError: NodeJS.ErrnoException) => {
          if (cleanupError.code !== "ENOENT" && cleanupError.code !== "ENOTEMPTY")
            console.warn("[Bots] Could not roll back attachment snapshot", cleanupError.code)
        })
      }
      throw error
    }
  }
  return publish(0)
}

export async function removeUncommittedSnapshotEntry(path: string, identity: BigIntStats): Promise<void> {
  if (await realpath(dirname(path)) !== dirname(path)) return
  const current = await lstat(path, { bigint: true })
  if (current.dev !== identity.dev || current.ino !== identity.ino ||
      (await realpath(path)) !== path) return
  if (identity.isDirectory() && current.isDirectory()) await rmdir(path)
  else if (identity.isFile() && current.isFile()) await rm(path, { force: true })
}

async function ensureBotDeliveryDirectory(path: string, batch?: BotDeliverySnapshotBatch): Promise<void> {
  const created = await mkdir(path, { recursive: true, mode: 0o700 })
  const identity = await lstat(path, { bigint: true })
  if (!identity.isDirectory() || (await realpath(path)) !== path)
    throw new Error("附件目录不能是符号链接")
  if (created) batch?.remember(path, identity)
}

async function linkBotDeliverySnapshot(
  workspace: string,
  source: string,
  attachmentPath: string,
  digest: string,
  signal: AbortSignal,
  batch?: BotDeliverySnapshotBatch
): Promise<string> {
  signal.throwIfAborted()
  const identity = batch && await lstat(source, { bigint: true })
  if (identity && !identity.isFile()) throw new Error("待保留的附件版本无效")
  try {
    // Publish complete bytes without replacing a version already in use.
    // Only directory creation and link race with removal of an empty digest folder.
    // Copying, hashing and committing receipts never hold this directory lock.
    const directory = dirname(attachmentPath)
    await deliverySnapshotLocks.withKey(
      snapshotKey(directory),
      async () => {
        await ensureBotDeliveryDirectory(directory, batch)
        signal.throwIfAborted()
        await link(source, attachmentPath)
        if (identity) batch?.remember(attachmentPath, identity)
      },
      signal
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const existing = await lstat(attachmentPath)
    if (!existing.isFile() || existing.isSymbolicLink() ||
        (await hashBotFile(workspace, attachmentPath, signal)) !== digest)
      throw new Error("已保存的附件发生变化，请重新交付")
  }
  signal.throwIfAborted()
  // On a case-insensitive filesystem the existing version can have another spelling.
  return realpath(attachmentPath)
}

/** Promote a snapshot made in this attachment operation's private staging directory. */
export async function publishStagedBotDeliveryFile(
  batch: BotDeliverySnapshotBatch,
  staging: string,
  source: string,
  signal: AbortSignal
): Promise<string> {
  const target = stagedTarget(batch.workspace, staging, source)
  if (!batch.targets.has(snapshotKey(target))) throw new Error("附件不属于本次提交")
  // The store root is shared infrastructure. Roll back only newly owned versions and empty digest folders.
  await ensureBotDeliveryDirectory(join(batch.workspace, ".bot-deliveries"))
  return linkBotDeliverySnapshot(
    batch.workspace,
    source,
    target,
    basename(dirname(target)),
    signal,
    batch
  )
}

/** Publish only this batch's separately editable workspace copy. */
export async function publishStagedBotImport(workspace: string, staging: string, source: string) {
  const [directory, id, name, ...tail] = relative(staging, source).split(sep)
  if (directory !== "shared" || !/^[a-f0-9-]{36}$/.test(id) || !name || tail.length)
    throw new Error("待导入的附件路径无效")
  const root = await realpath(workspace)
  const requestedShared = join(root, directory)
  await mkdir(requestedShared, { recursive: true })
  const shared = await realpath(requestedShared)
  if ((await lstat(requestedShared)).isSymbolicLink() || dirname(shared) !== root)
    throw new Error("资料目录不能是符号链接")
  const destination = join(shared, id)
  const path = join(destination, name)
  const original = await lstat(source)
  if (!original.isFile() || original.isSymbolicLink()) throw new Error("待导入的附件已变更")
  await mkdir(destination)
  try {
    await rename(source, path)
  } catch (error) {
    await rmdir(destination).catch(() => undefined)
    throw error
  }
  return async () => {
    if (await realpath(destination) !== destination) return
    const published = await lstat(path)
    if (original.dev !== published.dev || original.ino !== published.ino ||
        original.size !== published.size || original.mtimeMs !== published.mtimeMs) return
    await rm(path, { force: true })
    await rmdir(destination)
  }
}

/** A public attachment keeps its sent bytes; the editable workspace file stays separate. */
export async function snapshotBotDeliveryFile(
  workspace: string,
  source: string,
  signal: AbortSignal,
  sourceWorkspace = workspace,
  byteLimit = Number.MAX_SAFE_INTEGER,
  expected?: { digest: string; size: number },
  verifySource?: VerifySource
): Promise<{ attachmentPath: string; size: number }> {
  signal.throwIfAborted()
  const root = await realpath(workspace)
  const directory = join(root, ".bot-deliveries")
  if (expected) {
    await ensureBotDeliveryDirectory(directory)
    if (!/^[a-f0-9]{64}$/.test(expected.digest) || expected.size > byteLimit)
      throw new Error("原附件版本无效或超出大小限制")
    const retained = join(directory, expected.digest, basename(source))
    // A concurrent batch can still roll this version back until its receipt commits.
    const cached = await deliverySnapshotLocks.withKey(
      snapshotKey(retained),
      async () => {
        const existing = await lstat(retained).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
          return undefined
        })
        if (!existing) return
        await ensureBotDeliveryDirectory(dirname(retained))
        if (
          !existing.isFile() ||
          existing.size !== expected.size ||
          (await hashBotFile(root, retained, signal)) !== expected.digest
        )
          throw new Error("已保存的附件发生变化，请重新交付")
        signal.throwIfAborted()
        return { attachmentPath: await realpath(retained), size: expected.size }
      },
      signal
    )
    if (cached) return cached
  }
  const temporary = join(directory, `.${randomUUID()}.part`)
  let cleanup = false
  try {
    const digest = createHash("sha256")
    // A group member's tool queue is private. Coordinate with all actual writers
    // through the canonical backend lock, then release it before publication.
    const size = await withFileOperation(
      sourceWorkspace,
      source,
      "read",
      async () => {
        await ensureBotDeliveryDirectory(directory)
        cleanup = true
        return streamBotFileCopy(sourceWorkspace, source, temporary, signal, byteLimit, digest, verifySource)
      },
      signal
    )
    const hash = digest.digest("hex")
    if (expected && (hash !== expected.digest || size !== expected.size))
      throw new Error("所选附件的保存版本不可用或已变化，请重新选择附件")
    const target = join(directory, hash, basename(source))
    return await deliverySnapshotLocks.withKey(
      snapshotKey(target),
      async () => {
        await ensureBotDeliveryDirectory(directory)
        const attachmentPath = await linkBotDeliverySnapshot(root, temporary, target, hash, signal)
        // Removing a hard link changes ctime. Finish before the next reader verifies it.
        await rm(temporary, { force: true }).catch(() => {})
        cleanup = false
        return { attachmentPath, size }
      },
      signal
    )
  } finally {
    if (cleanup) await rm(temporary, { force: true }).catch(() => {})
  }
}

/** Stable, streaming content comparison for a new public receipt, never all internal returns. */
export async function hashBotFile(
  root: string,
  source: string,
  signal: AbortSignal
): Promise<string> {
  signal.throwIfAborted()
  const file = await openStableFileHandle(root, source)
  try {
    const digest = createHash("sha256")
    await pipeline(
      file.handle.createReadStream({ autoClose: false, end: file.size }),
      new Writable({
        write(chunk, _encoding, callback) {
          digest.update(chunk)
          callback()
        }
      }),
      { signal }
    )
    await file.assertPathIdentity()
    const after = await file.handle.stat({ bigint: true })
    if (
      after.size !== file.identity.size ||
      after.mtimeNs !== file.identity.modifiedNs ||
      after.ctimeNs !== file.identity.changedNs
    )
      throw new Error("文件在读取过程中发生变化，请重试")
    signal.throwIfAborted()
    return digest.digest("hex")
  } finally {
    await file.handle.close()
  }
}

export function botImportFilename(sourceName: string): string {
  const safeName = Array.from(basename(sourceName), character =>
    character.charCodeAt(0) < 32 ? "_" : character).join("")
  const name =
    safeName.replace(/[<>:"/\\|?*]/g, "_")
      .replace(/[. ]+$/, "")
      .slice(-150) || "file"
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? `_${name}` : name
}

export async function botImportDestination(
  workspace: string,
  sourceName: string,
  receiptKey?: string
): Promise<{ path: string; id: string }> {
  const directory = join(await realpath(workspace), "shared")
  await mkdir(directory, { recursive: true })
  if ((await lstat(directory)).isSymbolicLink()) throw new Error("资料目录不能是符号链接")
  // A per-import directory keeps duplicate uploads distinct while preserving the
  // actual basename used by native browser uploads on Mac and Windows.
  const name = botImportFilename(sourceName)
  // Verified peer versions keep their identity through tool rebuilds/resumes.
  // Ordinary user uploads remain separate, even when their names/bytes match.
  const importId = receiptKey
    ? `peer-${createHash("sha256").update(receiptKey).digest("hex")}`
    : randomUUID()
  const targetDirectory = join(directory, importId)
  await mkdir(targetDirectory, { recursive: Boolean(receiptKey) })
  if ((await lstat(targetDirectory)).isSymbolicLink())
    throw new Error("资料目录不能是符号链接")
  const id = `shared/${importId}/${name}`
  return { path: join(targetDirectory, name), id }
}
