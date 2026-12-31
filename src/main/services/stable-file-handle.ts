import { constants } from "node:fs"
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises"
import path from "node:path"

export interface PinnedDirectoryConstraint {
  path: string
  device: bigint
  inode: bigint
  subpath?: string
}

export interface OpenStableFileHandleOptions {
  serialPathResolution?: boolean
  pinnedDirectory?: PinnedDirectoryConstraint
  rejectLeafSymlink?: boolean
}

export interface StableFileHandle {
  handle: FileHandle
  rootPath: string
  filePath: string
  size: number
  modified_at: string
  identity: {
    device: bigint
    inode: bigint
    size: bigint
    modifiedNs: bigint
    changedNs: bigint
  }
  rootIdentity: {
    device: bigint
    inode: bigint
  }
  /** Revalidate that the original path still names this opened inode. */
  assertPathIdentity: () => Promise<void>
  close: () => Promise<void>
}

export interface StableWritableFileHandle extends StableFileHandle {
  /**
   * Revalidate that the authorized path still names this exact, single-link
   * inode. Call immediately before committing a mutation through `handle`.
   */
  assertPathIdentity: () => Promise<void>
}

export type StableBoundedReadFailure = "initial-too-large" | "grew-too-large" | "changed"

/** Structured failure from a bounded capability read so callers can preserve
 * their own domain-specific error/warning text without duplicating the I/O. */
export class StableBoundedReadError extends Error {
  readonly failure: StableBoundedReadFailure
  readonly observedSize: number

  constructor(
    failure: StableBoundedReadFailure,
    observedSize: number
  ) {
    super(
      failure === "initial-too-large"
        ? `File is too large (${observedSize} bytes)`
        : failure === "grew-too-large"
          ? `File grew beyond the read limit (${observedSize} bytes observed)`
          : "File changed while it was being read"
    )
    this.failure = failure
    this.observedSize = observedSize
    this.name = "StableBoundedReadError"
  }
}

function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function normalizePathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function normalizeFileName(fileName: string): string {
  return process.platform === "win32" ? fileName.toLowerCase() : fileName
}

function isSafeChildSegment(segment: string): boolean {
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

function isSafeRelativeSegment(segment: string): boolean {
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

async function openDirectoryHandleNoFollow(directoryPath: string): Promise<FileHandle | null> {
  if (process.platform === "win32") return null
  const noFollow = constants.O_NOFOLLOW ?? 0
  const directoryFlag = constants.O_DIRECTORY ?? 0
  try {
    return await open(directoryPath, constants.O_RDONLY | directoryFlag | noFollow)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new Error("Access denied: pinned directory is a symlink or not a directory")
    }
    throw error
  }
}

/**
 * Open a file once and keep that exact OS handle for all subsequent reads.
 *
 * The realpath and file-identity checks on both sides of `open` prevent a path
 * from being swapped to a symlink/junction between capability validation and
 * I/O. Once this returns, callers must read from `handle`, never from
 * `filePath`, and must close the handle when the capability is released.
 */
export async function openStableFileHandle(
  trustedRootPath: string,
  candidatePath: string,
  options?: OpenStableFileHandleOptions
): Promise<StableFileHandle> {
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0)
  // Opening a FIFO for read can itself block before fstat gets a chance to
  // reject it. O_NONBLOCK makes the capability acquisition fail/return promptly;
  // it is harmless for the regular files this helper ultimately accepts.
  const nonBlocking = process.platform === "win32" ? 0 : (constants.O_NONBLOCK ?? 0)

  const absoluteRoot = path.resolve(trustedRootPath)
  const absoluteCandidate = path.resolve(candidatePath)
  const pinned = options?.pinnedDirectory

  let anchorHandle: FileHandle | null = null
  let subpathHandle: FileHandle | null = null
  let handle: FileHandle | null = null

  const closeAllHandles = async (): Promise<void> => {
    await Promise.all([
      handle ? handle.close().catch(() => undefined) : Promise.resolve(),
      subpathHandle ? subpathHandle.close().catch(() => undefined) : Promise.resolve(),
      anchorHandle ? anchorHandle.close().catch(() => undefined) : Promise.resolve()
    ])
  }

  try {
    let realRoot: string
    let rootIdentity: { device: bigint; inode: bigint }
    let effectiveDirHandle: FileHandle | null = null
    let effectivePinnedPath = ""
    let effectiveDerivedPath = ""

    if (pinned) {
      effectivePinnedPath = path.resolve(pinned.path)
      if (pinned.subpath !== undefined && !isSafeChildSegment(pinned.subpath)) {
        throw new Error("Access denied: invalid pinned directory subpath")
      }
      anchorHandle = await openDirectoryHandleNoFollow(effectivePinnedPath)
      const verifyPinnedHierarchy = async (): Promise<{
        rootPath: string
        identity: { device: bigint; inode: bigint }
      }> => {
        const anchorLs = await lstat(effectivePinnedPath, { bigint: true })
        if (anchorLs.isSymbolicLink() || !anchorLs.isDirectory()) {
          throw new Error("Access denied: pinned directory is not a regular directory")
        }
        const anchorStat = anchorHandle
          ? await anchorHandle.stat({ bigint: true })
          : anchorLs
        if (
          !anchorStat.isDirectory() ||
          anchorLs.dev !== anchorStat.dev ||
          anchorLs.ino !== anchorStat.ino ||
          anchorStat.dev !== pinned.device ||
          anchorStat.ino !== pinned.inode
        ) {
          throw new Error("Access denied: authorized directory identity changed")
        }
        const realPinned = await realpath(effectivePinnedPath)
        if (normalizePathKey(realPinned) !== normalizePathKey(effectivePinnedPath)) {
          throw new Error("Access denied: authorized directory path changed")
        }

        if (pinned.subpath === undefined) {
          return {
            rootPath: effectivePinnedPath,
            identity: { device: anchorStat.dev, inode: anchorStat.ino }
          }
        }

        const derivedPath = path.join(effectivePinnedPath, pinned.subpath)
        const derivedLs = await lstat(derivedPath, { bigint: true })
        if (derivedLs.isSymbolicLink() || !derivedLs.isDirectory()) {
          throw new Error("Access denied: derived directory is not a regular directory")
        }
        const subStat = subpathHandle ? await subpathHandle.stat({ bigint: true }) : derivedLs
        if (
          !subStat.isDirectory() ||
          derivedLs.dev !== subStat.dev ||
          derivedLs.ino !== subStat.ino
        ) {
          throw new Error("Access denied: derived directory identity changed")
        }
        const realDerived = await realpath(derivedPath)
        if (
          !isPathInside(effectivePinnedPath, realDerived) ||
          normalizePathKey(path.dirname(realDerived)) !== normalizePathKey(effectivePinnedPath) ||
          normalizeFileName(path.basename(realDerived)) !== normalizeFileName(pinned.subpath)
        ) {
          throw new Error("Access denied: derived directory escaped authorized root")
        }
        return {
          rootPath: realDerived,
          identity: { device: subStat.dev, inode: subStat.ino }
        }
      }

      if (pinned.subpath !== undefined) {
        effectiveDerivedPath = path.join(effectivePinnedPath, pinned.subpath)
        const subOpenTarget =
          process.platform === "linux" && anchorHandle
            ? `/proc/self/fd/${anchorHandle.fd}/${pinned.subpath}`
            : effectiveDerivedPath
        subpathHandle = await openDirectoryHandleNoFollow(subOpenTarget)
      }

      const verifiedRoot = await verifyPinnedHierarchy()
      realRoot = verifiedRoot.rootPath
      rootIdentity = verifiedRoot.identity
      effectiveDirHandle = subpathHandle ?? anchorHandle

      const resolvedRootArg = await realpath(absoluteRoot)
      if (normalizePathKey(resolvedRootArg) !== normalizePathKey(realRoot)) {
        throw new Error("Access denied: root path does not match pinned directory")
      }
      const initialRealCandidate = await realpath(absoluteCandidate)
      if (!isPathInside(realRoot, initialRealCandidate)) {
        throw new Error("Access denied: file is outside the trusted root")
      }
      if (options?.rejectLeafSymlink) {
        const leafLs = await lstat(absoluteCandidate, { bigint: true })
        if (
          leafLs.isSymbolicLink() ||
          !leafLs.isFile() ||
          normalizePathKey(path.dirname(initialRealCandidate)) !== normalizePathKey(realRoot) ||
          normalizeFileName(path.basename(initialRealCandidate)) !==
            normalizeFileName(path.basename(absoluteCandidate))
        ) {
          throw new Error("Access denied: file must stay directly inside its pinned directory")
        }
      }

      // Re-verify the pinned directory hierarchy right before issuing open.
      const preOpenVerified = await verifyPinnedHierarchy()
      if (
        preOpenVerified.identity.device !== rootIdentity.device ||
        preOpenVerified.identity.inode !== rootIdentity.inode
      ) {
        throw new Error("Access denied: authorized directory identity changed before open")
      }

      const relFromPinnedRoot = path.relative(realRoot, initialRealCandidate)
      const segments = relFromPinnedRoot.split(path.sep)
      if (
        relFromPinnedRoot.length === 0 ||
        path.isAbsolute(relFromPinnedRoot) ||
        segments.length === 0 ||
        !segments.every(isSafeRelativeSegment)
      ) {
        throw new Error("Access denied: file is outside the trusted root")
      }

      const verifyIntermediateDirectories = async (): Promise<void> => {
        let currentDir = realRoot
        for (const segment of segments.slice(0, -1)) {
          currentDir = path.join(currentDir, segment)
          const segmentLs = await lstat(currentDir, { bigint: true })
          if (segmentLs.isSymbolicLink() || !segmentLs.isDirectory()) {
            throw new Error(
              "Access denied: intermediate directory is a symlink or not a directory"
            )
          }
        }
      }

      if (process.platform === "linux" && effectiveDirHandle !== null) {
        const intermediateHandles: FileHandle[] = []
        let currentDirHandle: FileHandle = effectiveDirHandle
        try {
          for (const segment of segments.slice(0, -1)) {
            const nextHandle = await openDirectoryHandleNoFollow(
              `/proc/self/fd/${currentDirHandle.fd}/${segment}`
            )
            if (!nextHandle) {
              throw new Error("Access denied: unable to traverse pinned directory")
            }
            intermediateHandles.push(nextHandle)
            currentDirHandle = nextHandle
          }
          const leafSegment = segments[segments.length - 1]
          handle = await open(
            `/proc/self/fd/${currentDirHandle.fd}/${leafSegment}`,
            constants.O_RDONLY | noFollow | nonBlocking
          )
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ELOOP") {
            throw new Error("Access denied: target file is a symlink")
          }
          throw error
        } finally {
          await Promise.all(
            intermediateHandles.map((dirHandle) => dirHandle.close().catch(() => undefined))
          )
        }
      } else {
        await verifyIntermediateDirectories()
        try {
          handle = await open(
            initialRealCandidate,
            constants.O_RDONLY | noFollow | nonBlocking
          )
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ELOOP") {
            throw new Error("Access denied: target file is a symlink")
          }
          throw error
        }
      }
      const openedHandle = handle

      const assertPathIdentity = async (): Promise<void> => {
        const handleStat = await openedHandle.stat({ bigint: true })
        if (!handleStat.isFile()) throw new Error("Cannot preview a directory")

        const postPinned = await verifyPinnedHierarchy()
        if (
          postPinned.identity.device !== rootIdentity.device ||
          postPinned.identity.inode !== rootIdentity.inode
        ) {
          throw new Error("Access denied: authorized directory identity changed")
        }

        await verifyIntermediateDirectories()

        if (options?.rejectLeafSymlink) {
          const leafLs = await lstat(absoluteCandidate, { bigint: true })
          if (
            leafLs.isSymbolicLink() ||
            !leafLs.isFile() ||
            leafLs.dev !== handleStat.dev ||
            leafLs.ino !== handleStat.ino
          ) {
            throw new Error("File changed while the preview capability was active")
          }
        }

        const currentRealCandidate = await realpath(initialRealCandidate)
        if (!isPathInside(realRoot, currentRealCandidate)) {
          throw new Error("Access denied: file moved outside the trusted root")
        }
        const currentPathStat = await stat(currentRealCandidate, { bigint: true })
        if (
          !currentPathStat.isFile() ||
          currentPathStat.dev !== handleStat.dev ||
          currentPathStat.ino !== handleStat.ino
        ) {
          throw new Error("File changed while the preview capability was active")
        }
      }

      const handleStat = await openedHandle.stat({ bigint: true })
      if (!handleStat.isFile()) throw new Error("Cannot preview a directory")
      await assertPathIdentity()

      const size = Number(handleStat.size)
      const modifiedMs = Number(handleStat.mtimeMs)
      if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(modifiedMs)) {
        throw new Error("File metadata exceeds the supported preview range")
      }
      return {
        handle: openedHandle,
        rootPath: realRoot,
        filePath: initialRealCandidate,
        size,
        modified_at: new Date(modifiedMs).toISOString(),
        identity: {
          device: handleStat.dev,
          inode: handleStat.ino,
          size: handleStat.size,
          modifiedNs: handleStat.mtimeNs,
          changedNs: handleStat.ctimeNs
        },
        rootIdentity,
        assertPathIdentity,
        close: closeAllHandles
      }
    }

    const [resolvedRoot, initialRealCandidate] = options?.serialPathResolution
      ? [await realpath(absoluteRoot), await realpath(absoluteCandidate)]
      : await Promise.all([realpath(absoluteRoot), realpath(absoluteCandidate)])
    realRoot = resolvedRoot
    if (!isPathInside(realRoot, initialRealCandidate)) {
      throw new Error("Access denied: file is outside the trusted root")
    }
    const initialRootStat = await stat(realRoot, { bigint: true })
    if (!initialRootStat.isDirectory()) {
      throw new Error("Access denied: trusted root is not a directory")
    }
    rootIdentity = { device: initialRootStat.dev, inode: initialRootStat.ino }

    handle = await open(initialRealCandidate, constants.O_RDONLY | noFollow | nonBlocking)
    const openedHandle = handle
    const assertPathIdentity = async (): Promise<void> => {
      const handleStat = await openedHandle.stat({ bigint: true })
      if (!handleStat.isFile()) throw new Error("Cannot preview a directory")
      const currentRealCandidate = await realpath(initialRealCandidate)
      if (!isPathInside(realRoot, currentRealCandidate)) {
        throw new Error("Access denied: file moved outside the trusted root")
      }
      const currentPathStat = await stat(currentRealCandidate, { bigint: true })
      if (
        !currentPathStat.isFile() ||
        currentPathStat.dev !== handleStat.dev ||
        currentPathStat.ino !== handleStat.ino
      ) {
        throw new Error("File changed while the preview capability was active")
      }
    }

    const handleStat = await openedHandle.stat({ bigint: true })
    if (!handleStat.isFile()) throw new Error("Cannot preview a directory")
    await assertPathIdentity()

    const size = Number(handleStat.size)
    const modifiedMs = Number(handleStat.mtimeMs)
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(modifiedMs)) {
      throw new Error("File metadata exceeds the supported preview range")
    }
    return {
      handle: openedHandle,
      rootPath: realRoot,
      filePath: initialRealCandidate,
      size,
      modified_at: new Date(modifiedMs).toISOString(),
      identity: {
        device: handleStat.dev,
        inode: handleStat.ino,
        size: handleStat.size,
        modifiedNs: handleStat.mtimeNs,
        changedNs: handleStat.ctimeNs
      },
      rootIdentity,
      assertPathIdentity,
      close: closeAllHandles
    }
  } catch (error) {
    await closeAllHandles()
    throw error
  }
}

/**
 * Read an already-authorized regular file without trusting its pathname again
 * for content. Memory is bounded to `initial size + 1` (and therefore never
 * exceeds `maxBytes + 1`); the extra byte detects growth after open. A final fstat and pathname/inode
 * check reject truncation, in-place metadata changes, or path replacement that
 * occurred while the read was in flight.
 *
 * Ownership remains with the caller: this helper never closes `opened.handle`.
 */
export async function readStableFileHandleBounded(
  opened: StableFileHandle,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("maxBytes must be a non-negative safe integer")
  }
  if (opened.size > maxBytes) {
    throw new StableBoundedReadError("initial-too-large", opened.size)
  }

  // One byte beyond the authorized initial size is enough to detect any growth;
  // the final fstat tells us whether that growth crossed maxBytes. Do not reserve
  // the caller's entire cap for a tiny file (some consumers allow 128 MiB).
  signal?.throwIfAborted()
  const buffer = Buffer.allocUnsafe(opened.size + 1)
  let total = 0
  while (total < buffer.byteLength) {
    signal?.throwIfAborted()
    const { bytesRead } = await opened.handle.read(
      buffer,
      total,
      buffer.byteLength - total,
      total
    )
    if (bytesRead === 0) break
    total += bytesRead
  }
  const finalStat = await opened.handle.stat({ bigint: true })
  if (finalStat.size > BigInt(maxBytes) || total > maxBytes) {
    const observedSize =
      finalStat.size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(finalStat.size) : total
    throw new StableBoundedReadError("grew-too-large", observedSize)
  }
  if (
    !finalStat.isFile() ||
    finalStat.dev !== opened.identity.device ||
    finalStat.ino !== opened.identity.inode ||
    finalStat.size !== opened.identity.size ||
    finalStat.mtimeNs !== opened.identity.modifiedNs ||
    finalStat.ctimeNs !== opened.identity.changedNs ||
    BigInt(total) !== opened.identity.size
  ) {
    throw new StableBoundedReadError("changed", total)
  }
  try {
    await opened.assertPathIdentity()
  } catch {
    throw new StableBoundedReadError("changed", total)
  }
  return buffer.subarray(0, total)
}

/**
 * Acquire a stable read/write capability for an existing file below a trusted
 * root. Unlike the read-only preview helper, writable capabilities reject file
 * symlinks and hard links: mutating either could modify a second path outside
 * the trusted root. Callers must perform every read and write through the
 * returned handle, and revalidate immediately before writing.
 */
export async function openStableWritableFileHandle(
  trustedRootPath: string,
  candidatePath: string,
  mode: "write" | "append" = "write",
  options?: { serialPathResolution?: boolean }
): Promise<StableWritableFileHandle> {
  const absoluteRoot = path.resolve(trustedRootPath)
  const absoluteCandidate = path.resolve(candidatePath)
  const [realRoot, initialRealCandidate] = options?.serialPathResolution
    ? [await realpath(absoluteRoot), await realpath(absoluteCandidate)]
    : await Promise.all([realpath(absoluteRoot), realpath(absoluteCandidate)])
  if (!isPathInside(realRoot, initialRealCandidate)) {
    throw new Error("Access denied: file is outside the trusted root")
  }

  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0)
  const nonBlocking = process.platform === "win32" ? 0 : (constants.O_NONBLOCK ?? 0)
  const handle = await open(
    absoluteCandidate,
    constants.O_RDWR | noFollow | nonBlocking | (mode === "append" ? constants.O_APPEND : 0)
  )

  const assertPathIdentity = async (): Promise<void> => {
    const handleStat = await handle.stat({ bigint: true })
    if (!handleStat.isFile()) throw new Error("Writable capability is not a regular file")
    if (handleStat.nlink !== 1n) {
      throw new Error("Writable capability must not have hard links")
    }

    const [pathEntry, currentRealCandidate] = options?.serialPathResolution
      ? [await lstat(absoluteCandidate, { bigint: true }), await realpath(absoluteCandidate)]
      : await Promise.all([lstat(absoluteCandidate, { bigint: true }), realpath(absoluteCandidate)])
    if (!pathEntry.isFile() || pathEntry.isSymbolicLink()) {
      throw new Error("Writable capability path is not a regular file")
    }
    if (!isPathInside(realRoot, currentRealCandidate)) {
      throw new Error("Access denied: file moved outside the trusted root")
    }
    const currentPathStat = await stat(currentRealCandidate, { bigint: true })
    if (
      !currentPathStat.isFile() ||
      currentPathStat.dev !== handleStat.dev ||
      currentPathStat.ino !== handleStat.ino ||
      pathEntry.dev !== handleStat.dev ||
      pathEntry.ino !== handleStat.ino
    ) {
      throw new Error("File changed while the writable capability was active")
    }
  }

  try {
    const initialRootStat = await stat(realRoot, { bigint: true })
    if (!initialRootStat.isDirectory()) {
      throw new Error("Access denied: trusted root is not a directory")
    }
    await assertPathIdentity()
    const handleStat = await handle.stat({ bigint: true })
    const size = Number(handleStat.size)
    const modifiedMs = Number(handleStat.mtimeMs)
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(modifiedMs)) {
      throw new Error("File metadata exceeds the supported writable range")
    }
    return {
      handle,
      rootPath: realRoot,
      filePath: initialRealCandidate,
      size,
      modified_at: new Date(modifiedMs).toISOString(),
      identity: {
        device: handleStat.dev,
        inode: handleStat.ino,
        size: handleStat.size,
        modifiedNs: handleStat.mtimeNs,
        changedNs: handleStat.ctimeNs
      },
      rootIdentity: {
        device: initialRootStat.dev,
        inode: initialRootStat.ino
      },
      assertPathIdentity,
      close: async () => {
        await handle.close().catch(() => undefined)
      }
    }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}
