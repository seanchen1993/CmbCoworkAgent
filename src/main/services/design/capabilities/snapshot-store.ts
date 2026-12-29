import { constants } from "node:fs"
import { randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { designSessionSourceSchema } from "../../../../shared/design-capability"
import { CANVAS_SCENE_BYTES as MAX_REVISION_BYTES } from "../../../../shared/design-canvas-scene"
import { CodegenError, type CodegenScope, type Source } from "../../../../shared/design-codegen"
import { canonicalCodegenJson } from "../../../../shared/design-codegen-config"
import { canvasHash, writeCanvasFile, type PinnedCodegenSnapshot } from "../canvas/document-store"
import { DESIGN_GRANT_TTL } from "./grant-store"

const MAX_CACHE_BYTES = 1024 * 1024 * 1024
const MAX_CACHE_ENTRIES = 32
const cacheKey = /^[a-f0-9]{64}$/
const stagingName = /^\.staging-[a-f0-9-]{36}$/
const manifestSchema = z.strictObject({
  source: designSessionSourceSchema,
  bytes: z.number().int().nonnegative().max(MAX_CACHE_BYTES),
  expiresAt: z.number().int().nonnegative(),
  images: z.record(
    z.string(),
    z.strictObject({
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      ext: z.enum(["png", "jpg", "gif", "webp", "bin"]),
      bytes: z.number().int().nonnegative()
    })
  )
})

type PinManifest = z.infer<typeof manifestSchema>
type CacheEntry = { manifest: PinManifest; totalBytes: number; leases: number }
type CapturePin = (directory: string, signal: AbortSignal) => Promise<PinnedCodegenSnapshot>

export interface DesignPinLease {
  pin: PinnedCodegenSnapshot
  release(): void
}

export interface DesignPinRequest {
  workspace: string
  source: Omit<Source, "nodeIds">
  scope: CodegenScope
}

export function designPinKey({ workspace, source, scope }: DesignPinRequest): string {
  const { sessionId, revision, pageId, snapshotSha256 } = source
  return canvasHash(canonicalCodegenJson({
    workspace, source: { sessionId, revision, pageId, snapshotSha256 },
    kind: scope.kind, ids: [...scope.nodeIds].sort()
  }))
}

/** Immutable scene pins survive process restarts. Active push grants protect pins without a lease. */
export class DesignSnapshotStore {
  private readonly entries = new Map<string, CacheEntry>()
  private tail: Promise<unknown> = Promise.resolve()
  private initialized = false
  private readonly sweepTimer: ReturnType<typeof setInterval>

  constructor(
    private readonly root: string,
    private readonly protectedKeys: () => ReadonlySet<string> = () => new Set()
  ) {
    const sweep = () => {
      void this.serialize(async () => {
        await this.initialize()
        await this.prune()
      }).catch(() => undefined)
    }
    sweep()
    this.sweepTimer = setInterval(sweep, 60_000)
    this.sweepTimer.unref()
  }

  acquire(
    request: DesignPinRequest,
    capture: CapturePin,
    signal: AbortSignal,
    options: { captureLive?: boolean; expiresAt?: number; expectedRoots?: readonly string[] } = {}
  ) {
    const { source, scope } = request
    const { captureLive = false, expiresAt, expectedRoots } = options
    const key = designPinKey(request)
    const authorizedIds = new Set(scope.nodeIds)
    const expectedSource = canonicalCodegenJson(source)
    const matchesRequest = ({ nodeIds, ...candidate }: Source) =>
      canonicalCodegenJson(candidate) === expectedSource &&
      nodeIds.length > 0 &&
      nodeIds.every((id) => authorizedIds.has(id)) &&
      (!expectedRoots || canonicalCodegenJson(nodeIds) === canonicalCodegenJson(expectedRoots))
    return this.serialize(async (): Promise<DesignPinLease> => {
      signal.throwIfAborted()
      await this.initialize()
      await this.prune(expectedRoots ? key : undefined)
      signal.throwIfAborted()
      const directory = join(this.root, key)
      let existing = this.entries.get(key)
      if (existing && expectedRoots && !await this.verifyRevision(directory, source.snapshotSha256, signal)) {
        if (existing.leases) throw new CodegenError("UNAVAILABLE", "Cached design snapshot is unreadable", true)
        await rm(directory, { recursive: true, force: true })
        this.entries.delete(key)
        existing = undefined
      }
      if (existing && !matchesRequest(existing.manifest.source)) {
        throw new CodegenError(
          "UNAVAILABLE",
          "Cached design snapshot does not match the requested scope",
          true
        )
      }
      if (existing && !captureLive) {
        await this.extendRetention(directory, existing, expiresAt)
        return this.lease(key, existing)
      }

      const staging = join(this.root, ".staging-" + randomUUID())
      await mkdir(staging, { mode: 0o700 })
      try {
        const pinDirectory = join(staging, "pin")
        const pin = await capture(pinDirectory, signal)
        signal.throwIfAborted()
        if (pin.directory !== pinDirectory || !matchesRequest(pin.source)) {
          throw new CodegenError("UNAVAILABLE", "Canvas scope changed during capture", true)
        }
        if (existing) {
          if (
            canonicalCodegenJson(existing.manifest.source.nodeIds) !==
            canonicalCodegenJson(pin.source.nodeIds)
          ) {
            throw new CodegenError("UNAVAILABLE", "Canvas scope changed during capture", true)
          }
          await this.extendRetention(directory, existing, expiresAt)
          return this.lease(key, existing)
        }
        let bytes = 0
        for (const name of await readdir(pinDirectory)) {
          const info = await lstat(join(pinDirectory, name))
          if (!info.isFile()) throw new Error("Invalid design pin cache file")
          bytes += info.size
        }
        const manifest = manifestSchema.parse({
          source: pin.source,
          images: pin.images,
          bytes,
          expiresAt: Math.max(expiresAt ?? 0, Date.now() + DESIGN_GRANT_TTL)
        })
        const metadata = JSON.stringify(manifest)
        const totalBytes = bytes + Buffer.byteLength(metadata)
        await this.prune(undefined, totalBytes, 1)
        await writeCanvasFile(join(staging, "manifest.json"), metadata)
        signal.throwIfAborted()
        await rename(staging, directory)
        const entry = { manifest, totalBytes, leases: 0 }
        this.entries.set(key, entry)
        return this.lease(key, entry)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
    })
  }

  async close() {
    clearInterval(this.sweepTimer)
    await this.tail
  }

  private serialize<T>(task: () => Promise<T>) {
    const work = this.tail.then(task)
    this.tail = work.catch(() => undefined)
    return work
  }

  private async initialize() {
    if (this.initialized) return
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const directory = join(this.root, entry.name)
      if (stagingName.test(entry.name)) {
        await rm(directory, { recursive: true, force: true })
      } else if (cacheKey.test(entry.name)) {
        try {
          const file = join(directory, "manifest.json")
          const info = await lstat(file)
          if (!info.isFile() || info.size > 32 * 1024 * 1024)
            throw new Error("Invalid design pin cache")
          const manifest = manifestSchema.parse(JSON.parse(await readFile(file, "utf8")))
          this.entries.set(entry.name, {
            manifest,
            totalBytes: manifest.bytes + info.size,
            leases: 0
          })
        } catch {
          await rm(directory, { recursive: true, force: true })
        }
      }
    }
    this.initialized = true
  }

  private async verifyRevision(directory: string, sha256: string, signal: AbortSignal) {
    const pinDirectory = join(directory, "pin")
    try {
      if (!(await lstat(directory)).isDirectory() || !(await lstat(pinDirectory)).isDirectory()) return false
      const file = await open(join(pinDirectory, "revision.json"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > MAX_REVISION_BYTES) return false
        const bytes = Buffer.alloc(info.size)
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
        return bytesRead === bytes.length && canvasHash(bytes) === sha256
      } finally {
        await file.close()
      }
    } catch {
      signal.throwIfAborted()
      return false
    }
  }

  private async extendRetention(directory: string, entry: CacheEntry, expiresAt?: number) {
    if (expiresAt === undefined || expiresAt <= entry.manifest.expiresAt) return
    const manifest = { ...entry.manifest, expiresAt }
    const previousSize = Buffer.byteLength(JSON.stringify(entry.manifest))
    const contents = JSON.stringify(manifest)
    await writeCanvasFile(join(directory, "manifest.json"), contents)
    entry.manifest = manifest
    entry.totalBytes += Buffer.byteLength(contents) - previousSize
  }

  private async prune(requestedKey?: string, incomingBytes = 0, incomingCount = 0) {
    const protectedKeys = this.protectedKeys()
    let bytes = incomingBytes
    for (const { totalBytes } of this.entries.values()) bytes += totalBytes
    const oldest = [...this.entries].sort(
      (a, b) => a[1].manifest.expiresAt - b[1].manifest.expiresAt
    )
    for (const [key, entry] of oldest) {
      if (entry.leases || key === requestedKey || protectedKeys.has(key)) continue
      if (
        entry.manifest.expiresAt > Date.now() &&
        bytes <= MAX_CACHE_BYTES &&
        this.entries.size + incomingCount <= MAX_CACHE_ENTRIES
      )
        continue
      await rm(join(this.root, key), { recursive: true, force: true })
      this.entries.delete(key)
      bytes -= entry.totalBytes
    }
    if (bytes > MAX_CACHE_BYTES || this.entries.size + incomingCount > MAX_CACHE_ENTRIES) {
      throw new CodegenError("LIMIT_EXCEEDED", "Design snapshot cache is full")
    }
  }

  private lease(key: string, entry: CacheEntry): DesignPinLease {
    entry.leases++
    let released = false
    return {
      pin: {
        directory: join(this.root, key, "pin"),
        source: structuredClone(entry.manifest.source),
        images: structuredClone(entry.manifest.images)
      },
      release: () => {
        if (released) return
        released = true
        entry.leases--
      }
    }
  }
}
