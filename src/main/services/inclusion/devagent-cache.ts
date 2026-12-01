import { createHash, randomUUID } from "node:crypto"
import type { BigIntStats } from "node:fs"
import { lstat, mkdir, open, opendir, rename, unlink, writeFile } from "node:fs/promises"
import { join, normalize } from "node:path"
import type { CacheMarker } from "./protocol"

const MAX_CACHE_BYTES = 2 * 1024 * 1024
const DAY_MS = 24 * 60 * 60 * 1000
const CLEANUP_POLICY = {
  maxFiles: 4096,
  maxBytes: 64 * 1024 * 1024,
  graceMs: DAY_MS,
  ttlMs: 7 * DAY_MS
}
type Cache = Partial<CacheMarker> & Record<string, unknown>
const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT"

/** The directory is shared with DevAgent. Only remove old, unchanged regular cache files. */
export async function cleanDevAgentCache(
  directory: string,
  isActive: (file: string) => boolean,
  policy = CLEANUP_POLICY
): Promise<number> {
  const dir = await opendir(directory).catch((error) => {
    if (!absent(error)) throw error
  })
  if (!dir) return 0
  const now = Date.now()
  let files = 0
  let bytes = 0
  let removed = 0
  const candidates: { file: string; stat: BigIntStats }[] = []
  async function remove(file: string, stat: BigIntStats): Promise<void> {
    if (isActive(file)) return
    const current = await cacheStat(file)
    if (
      !current ||
      current.ino !== stat.ino ||
      current.dev !== stat.dev ||
      current.mtimeNs !== stat.mtimeNs ||
      current.size !== stat.size ||
      isActive(file)
    )
      return
    try {
      await unlink(file)
      removed++
      files--
      bytes -= Number(stat.size)
    } catch (error) {
      // Another writer may have consumed or locked the shared cache.
      if (
        !["ENOENT", "EPERM", "EBUSY", "EACCES"].includes(
          (error as NodeJS.ErrnoException).code ?? ""
        )
      )
        throw error
    }
  }
  for await (const entry of dir) {
    if (!entry.isFile() || !/^[a-f0-9]{32}\.json$/.test(entry.name)) continue
    const file = join(directory, entry.name)
    const stat = await cacheStat(file)
    if (!stat) continue
    files++
    bytes += Number(stat.size)
    const age = now - Number(stat.mtimeMs)
    if (age >= policy.ttlMs) await remove(file, stat)
    else if (age >= policy.graceMs && candidates.length < 2 * policy.maxFiles) {
      candidates.push({ file, stat })
    }
  }
  if (files > policy.maxFiles || bytes > policy.maxBytes) {
    candidates.sort((a, b) => Number(a.stat.mtimeMs - b.stat.mtimeMs))
    for (const { file, stat } of candidates) {
      if (files <= policy.maxFiles && bytes <= policy.maxBytes) break
      await remove(file, stat)
    }
  }
  return removed
}

async function cacheStat(file: string) {
  try {
    const stat = await lstat(file, { bigint: true })
    if (stat.isFile()) return stat
  } catch (error) {
    if (!absent(error)) throw error
  }
  return
}

export function cachePath(directory: string, target: string): string {
  return join(directory, createHash("md5").update(normalize(target)).digest("hex") + ".json")
}

async function revision(file: string): Promise<string> {
  try {
    const s = await lstat(file, { bigint: true })
    if (!s.isFile() || s.size > MAX_CACHE_BYTES) throw new Error("unsupported cache file")
    return [s.dev, s.ino, s.mtimeNs, s.size].join("/")
  } catch (e) {
    if (absent(e)) return ""
    throw e
  }
}

async function readCache(file: string): Promise<Cache> {
  const handle = await open(file, "r")
  try {
    const { size } = await handle.stat()
    if (size > MAX_CACHE_BYTES) throw new Error("cache size limit")
    const data = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(data, offset, size - offset, offset)
      if (!bytesRead) throw new Error("cache changed during read")
      offset += bytesRead
    }
    const value = JSON.parse(data.toString("utf8"))
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value.change !== undefined && !Array.isArray(value.change)) ||
      (value.delete !== undefined && !Array.isArray(value.delete))
    )
      throw new Error("invalid cache")
    return value
  } finally {
    await handle.close()
  }
}

// DevClaw serializes edits per file in its worker. DevAgent is a separate process:
// merge again if it consumed or prepended entries while our temporary file was written.
async function update(
  file: string,
  transform: (current: Cache, exists: boolean) => Cache | null | undefined
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = await revision(file)
    let current: Cache = {}
    if (version) {
      try {
        current = await readCache(file)
      } catch (e) {
        if (absent(e)) continue
        throw e
      }
    }
    const next = transform(current, !!version)
    if (next === undefined) return
    if (next === null) {
      if ((await revision(file)) !== version) continue
      try {
        await unlink(file)
      } catch (e) {
        if (!absent(e)) throw e
      }
      return
    }
    const json = JSON.stringify(next)
    if (Buffer.byteLength(json) > MAX_CACHE_BYTES) throw new Error("cache size limit")
    const tmp = file + "." + randomUUID() + ".tmp"
    let installed = false
    try {
      await writeFile(tmp, json, { mode: 0o600, flag: "wx" })
      if ((await revision(file)) !== version) continue
      await rename(tmp, file)
      installed = true
      return
    } finally {
      if (!installed) await unlink(tmp).catch(() => undefined)
    }
  }
  throw new Error("cache busy")
}

/** Return a rollback which removes only this edit, even if the plugin has prepended other edits. */
export async function markDevAgentEdit(directory: string, target: string, marker: CacheMarker) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = cachePath(directory, target)
  let prior: Cache = {}
  let existed = false
  await update(file, (current, exists) => {
    prior = current
    existed = exists
    return {
      ...current,
      change: [...marker.change, ...(current.change ?? [])],
      delete: [...marker.delete, ...(current.delete ?? [])]
    }
  })
  return async () =>
    update(file, (current) => {
      const next = { ...current }
      let removed = false
      for (const key of ["change", "delete"] as const) {
        const ours = marker[key]
        const list = current[key] ?? []
        if (!ours.length) continue
        const suffix = [...ours, ...(prior[key] ?? [])]
        const index = list.length - suffix.length
        if (index < 0 || JSON.stringify(list.slice(index)) !== JSON.stringify(suffix)) continue
        Object.assign(next, { [key]: [...list.slice(0, index), ...(prior[key] ?? [])] })
        removed = true
      }
      if (!removed) return undefined
      if (
        !existed &&
        !next.change?.length &&
        !next.delete?.length &&
        Object.keys(next).every((k) => k === "change" || k === "delete")
      )
        return null
      return next
    })
}
