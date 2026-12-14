import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { designSessionSourceSchema } from "../../../../shared/design-capability"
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

/** Immutable scene pins survive process restarts. Only current grants keep cache leases. */
export class DesignSnapshotStore {
  private readonly entries = new Map<string, CacheEntry>()
  private tail: Promise<unknown> = Promise.resolve()
  private initialized = false
  private readonly sweepTimer: ReturnType<typeof setInterval>

  constructor(private readonly root: string) {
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
    captureLive = false
  ) {
    const { workspace, source, scope } = request
    const key = canvasHash(
      canonicalCodegenJson({ workspace, source, kind: scope.kind, ids: [...scope.nodeIds].sort() })
    )
    const authorizedIds = new Set(scope.nodeIds)
    const expectedSource = canonicalCodegenJson(source)
    const matchesRequest = ({ nodeIds, ...candidate }: Source) =>
      canonicalCodegenJson(candidate) === expectedSource &&
      nodeIds.length > 0 &&
      nodeIds.every((id) => authorizedIds.has(id))
    return this.serialize(async (): Promise<DesignPinLease> => {
      signal.throwIfAborted()
      await this.initialize()
      await this.prune()
      signal.throwIfAborted()
      const directory = join(this.root, key)
      const existing = this.entries.get(key)
      if (existing && !matchesRequest(existing.manifest.source)) {
        throw new CodegenError(
          "UNAVAILABLE",
          "Cached design snapshot does not match the requested scope",
          true
        )
      }
      if (existing && !captureLive) return this.lease(key, existing)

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
          expiresAt: Date.now() + DESIGN_GRANT_TTL
        })
        const metadata = JSON.stringify(manifest)
        const totalBytes = bytes + Buffer.byteLength(metadata)
        await this.prune(totalBytes, 1)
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

  private async prune(incomingBytes = 0, incomingCount = 0) {
    let bytes = incomingBytes
    for (const { totalBytes } of this.entries.values()) bytes += totalBytes
    const oldest = [...this.entries].sort(
      (a, b) => a[1].manifest.expiresAt - b[1].manifest.expiresAt
    )
    for (const [key, entry] of oldest) {
      if (entry.leases) continue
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
