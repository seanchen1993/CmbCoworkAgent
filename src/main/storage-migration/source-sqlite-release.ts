import { createHash } from "node:crypto"
import { link, lstat, mkdir, readdir, rename, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import { SQLITE_FAMILY_SUFFIXES, sqliteDurableVariantBase } from "../utils/sqlite-durable-file"
import { directoryIdentity, hashStableFile, type FileEntry } from "./filesystem"
import { WindowsStorageInspection } from "./windows-stream-inspection"

export function sqliteFamilyName(name: string): string | null {
  const entry = basename(name).replace(/-journal$/, "")
  const stem = sqliteDurableVariantBase(entry)
  return stem && join(dirname(name), stem + ".sqlite")
}

export function sqliteFamilyReleasePaths(root: string, transaction: string, family: string) {
  const key = createHash("sha256").update(family).digest("hex").slice(0, 24)
  const pending = join(root, dirname(family), ".cmb-sqlite-release-" + transaction + "-" + key)
  return { pending, ready: pending + ".ready" }
}

interface CleanupResult {
  removed: number
  kept: number
  retryable: number
}

async function directoryMembers(directory: string): Promise<string[] | undefined> {
  try {
    await directoryIdentity(directory)
    return await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/** This returns bytes to their original names without overwriting a late writer's replacement. */
async function returnStaged(
  directory: string,
  source: string,
  expected: Map<string, FileEntry>,
  inspection: WindowsStorageInspection
): Promise<void> {
  const heldNames = (await directoryMembers(directory)) ?? []
  for (const name of heldNames) {
    if (!expected.has(name)) return
    const original = await lstat(join(source, name), { bigint: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      return undefined
    })
    const held = await lstat(join(directory, name), { bigint: true })
    if (!held.isFile() || [held.dev, held.ino].join(":") !== expected.get(name)?.id) return
    if (original) {
      if (original.dev !== held.dev || original.ino !== held.ino) return
    }
  }
  for (const name of heldNames) {
    const held = join(directory, name)
    const original = join(source, name)
    const before = await lstat(held, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink()) continue
    try {
      await link(held, original)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    const after = await lstat(original, { bigint: true })
    if (after.dev === before.dev && after.ino === before.ino) await unlink(held)
  }
  try {
    if (!(await inspection.mustPreserve(directory))) await rmdir(directory)
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw error
  }
}

/** Move the whole family aside before unlinking its first member. On Windows an open SQLite
 * writer prevents renaming its database. A stale writer that finished since the manifest
 * was recorded is detected by its main, WAL, journal, or a newly published recovery file.
 * The atomic pending → ready directory rename records the all-members-verified boundary. */
export async function releaseSourceSqliteFamily(
  root: string,
  transaction: string,
  family: string,
  files: FileEntry[],
  targetProven: boolean,
  inspection: WindowsStorageInspection,
  exactCopy?: {
    publishedRemoval?: boolean
    assertSource(): Promise<void>
    assertPublished(): Promise<void>
    unlinkVerified(path: string, file: FileEntry): Promise<void>
  }
): Promise<CleanupResult> {
  const source = join(root, dirname(family))
  const base = basename(family)
  const expected = new Map(files.map((file) => [basename(file.name), file]))
  const allowed = new Set(expected.keys())
  const { pending, ready } = sqliteFamilyReleasePaths(root, transaction, family)
  const result: CleanupResult = { removed: 0, kept: 0, retryable: 0 }

  // Probe the finite recovery family: a directory scan per shard would be quadratic
  // in the number of threads. Timestamped quarantine archives are independent files.
  const visible = async () => {
    const names = await Promise.all(
      SQLITE_FAMILY_SUFFIXES.map(async (suffix) => {
        const name = base + suffix
        try {
          await lstat(join(source, name))
          return name
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
          throw error
        }
      })
    )
    return names.filter((name): name is string => name !== undefined)
  }
  await exactCopy?.assertSource()
  const initial = await visible()
  let staged = await directoryMembers(pending)
  let committed = await directoryMembers(ready)
  if (!initial.length && !staged && !committed) return result
  if (exactCopy?.publishedRemoval) await exactCopy.assertPublished()
  if (staged && committed) throw new Error("发现冲突的数据库清理凭据，已保全两个副本")
  const preserve = async (): Promise<CleanupResult> => {
    await exactCopy?.assertSource()
    if (staged) await returnStaged(pending, source, expected, inspection)
    // After the all-member commit, an interrupted purge may leave only sidecars.
    // Keep such a subset in its own directory, away from any newly created DB.
    if (committed?.length === expected.size &&
        (await directoryMembers(ready))?.length === expected.size && !(await visible()).length)
      await returnStaged(ready, source, expected, inspection)
    result.kept = [...new Set([...initial, ...(staged ?? []), ...(committed ?? [])])].filter(
      (name) => allowed.has(name)
    ).length
    if (exactCopy && !result.kept) result.retryable = 1
    return result
  }

  const verify = async (directory: string, name: string): Promise<FileEntry | undefined> => {
    const file = expected.get(name)
    if (!file || (!exactCopy && file.readOnly)) return undefined
    if (await inspection.mustPreserve(join(directory, name))) return undefined
    const data = await hashStableFile(
      root, relative(root, join(directory, name)), undefined, Boolean(exactCopy)
    )
    // Returning a previously staged inode changes ctime. Its contents, last write
    // and persistent file identity are still exactly the migration snapshot.
    // A partially published file may still be writable until ReadOnly is
    // restored. A newly set ReadOnly bit on a previously writable file is external.
    const attributesMatch = exactCopy?.publishedRemoval
      ? !data.readOnly || file.readOnly
      : data.readOnly === file.readOnly
    return attributesMatch &&
      data.id === file.id &&
      data.hash === file.hash &&
      (exactCopy?.publishedRemoval || data.modified === file.modified)
      ? data
      : undefined
  }

  if (
    !targetProven ||
    initial.some((name) => !expected.has(name)) ||
    (!exactCopy && files.some((file) => file.name.endsWith("-journal")))
  )
    return preserve()
  try {
    const verified = new Map<string, FileEntry>()
    const withSourceWritersExcluded = <T>(
      paths: { path: string; id: string }[], action: () => Promise<T>
    ) =>
      exactCopy?.publishedRemoval ? action() : inspection.withReleaseFiles(paths, action)
    if (!committed) {
      const held = new Set(staged)
      const originals = new Set(initial)
      if ([...held].some((name) => !expected.has(name) || originals.has(name))) return preserve()
      const paths: { path: string; id: string }[] = []
      for (const [name, file] of expected) {
        const directory = held.has(name) ? pending : source
        if ((!held.has(name) && !originals.has(name)) || !(await verify(directory, name)))
          return preserve()
        paths.push({ path: join(directory, name), id: file.id })
      }
      await withSourceWritersExcluded(paths, async () => {
        if (!staged) {
          await mkdir(pending, { mode: 0o700 })
          await directoryIdentity(pending)
          staged = []
        }
        // Claim database handles first. Moving a sidecar while its database is still open
        // could split an uncheckpointed commit from the only process capable of reading it.
        const order = [...originals].sort(
          (a, b) => Number(/-(?:wal|shm|journal)$/.test(a)) - Number(/-(?:wal|shm|journal)$/.test(b))
        )
        for (const name of order) {
          await exactCopy?.assertSource()
          await directoryIdentity(pending)
          await rename(join(source, name), join(pending, name))
        }
      })
      const members = await directoryMembers(pending)
      if (members?.length !== expected.size || (await visible()).length) return preserve()
      for (const name of members) {
        const file = await verify(pending, name)
        if (!file) return preserve()
        verified.set(name, file)
      }
      if ((await visible()).length) return preserve()
      await exactCopy?.assertSource()
      await exactCopy?.assertPublished()
      await rename(pending, ready)
      committed = members
      staged = undefined
    }
    // A crash may leave only a subset in a committed directory. Never infer this from
    // missing source members alone. The ready name is the persisted commit decision.
    if (
      (await visible()).length ||
      committed.some((name) => !expected.has(name)) ||
      (await inspection.mustPreserve(ready))
    )
      return preserve()
    // Windows cannot rename a parent while a child is held open. Reacquire the
    // complete ready family before unlinking its first member, also on crash recovery.
    for (const name of committed) {
      const file = verified.get(name) ?? await verify(ready, name)
      if (!file || (await inspection.mustPreserve(join(ready, name)))) return preserve()
      verified.set(name, file)
    }
    const paths = [...verified].map(([name, file]) => ({ path: join(ready, name), id: file.id }))
    const released = await withSourceWritersExcluded(paths, async () => {
      const isUnchanged = async (name: string, file: FileEntry) => {
        const current = await lstat(join(ready, name), { bigint: true })
        return (
          file.id === [current.dev, current.ino].join(":") && file.changed === String(current.ctimeNs)
        )
      }
      for (const [name, file] of verified) if (!(await isUnchanged(name, file))) return false
      if ((await visible()).length) return false
      for (const [name, file] of verified) {
        if (!(await isUnchanged(name, file))) throw new Error("暂存数据库已改变，已保留剩余文件")
        if (exactCopy) {
          await directoryIdentity(ready)
          await exactCopy.unlinkVerified(join(ready, name), file)
        } else {
          inspection.assertActive()
          await unlink(join(ready, name))
        }
        result.removed++
      }
      return true
    })
    if (!released) return preserve()
    if (!(await inspection.mustPreserve(ready))) await rmdir(ready)
  } catch {
    await exactCopy?.assertSource()
    if (exactCopy && !result.removed) {
      await preserve()
    } else if (staged) {
      await returnStaged(pending, source, expected, inspection)
    }
    result.kept = files.length - result.removed
    result.retryable = result.kept
  }
  return result
}
