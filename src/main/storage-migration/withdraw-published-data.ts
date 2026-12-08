import { createHash } from "node:crypto"
import { lstat, open, rename, rmdir, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { keepAtSource } from "../storage-management/migration-scope"
import { directoryIdentity, exists, scanStorageTree, type TreeManifest } from "./filesystem"
import { WindowsStorageInspection } from "./windows-stream-inspection"

export function publishedCleanupSignature(tree: TreeManifest, ids: Map<string, string>): string {
  const hash = createHash("sha256")
  for (const name of tree.directories) {
    hash.update(JSON.stringify([name, ids.get(name), tree.directoryTimes[name]]))
  }
  for (const file of tree.files) {
    hash.update(JSON.stringify([file.name, file.id, file.hash, file.modified, !!file.readOnly]))
  }
  return hash.digest("hex")
}

interface PublishedStorage {
  target: string
  id: string
  parentId: string
  payloadId?: string
  publishedHash?: string
  publishedCleanupHash?: string
}

/** An already visible target may contain the only copy of a later edit. Detach it before
 * verification. Its distinct name survives a crash and never enters private-payload cleanup. */
export async function withdrawPublishedStorage(
  j: PublishedStorage,
  stagedPayload: string,
  verifySource: (signal: AbortSignal, inspection: WindowsStorageInspection) => Promise<() => void>
): Promise<string | undefined> {
  if (!j.payloadId) return
  const detached = j.target + ".withdrawn-" + j.id
  const assertParent = async () => {
    if ((await directoryIdentity(dirname(j.target))) !== j.parentId) {
      throw new Error("撤回期间目标卷发生变化")
    }
  }
  await assertParent()
  const visible = await exists(j.target).catch(() => true)
  // A replacement file, junction or inaccessible directory belongs to its current owner.
  const published =
    visible && (await directoryIdentity(j.target).catch(() => undefined)) === j.payloadId
  const replacement = visible && !published ? j.target : undefined
  if (published) {
    if (await exists(detached)) return j.target
    try {
      await rename(j.target, detached)
    } catch (error) {
      // A user may still have a document open in the visible tree. In that case
      // withdrawing the route does not require ownership of the locked copy.
      await assertParent()
      if ((await directoryIdentity(j.target)) === j.payloadId) return j.target
      throw error
    }
  } else if (
    j.publishedHash &&
    (await exists(stagedPayload)) &&
    (await directoryIdentity(stagedPayload)) === j.payloadId
  ) {
    // Earlier versions returned the visible target to this name while cancelling. A
    // restart cannot distinguish that copy from one which never left private staging.
    if (await exists(detached)) throw new Error("撤回副本位置冲突，已保留文件")
    await rename(stagedPayload, detached)
  }
  if (!(await exists(detached))) return replacement
  const assertDetached = async () => {
    await assertParent()
    if ((await directoryIdentity(detached)) !== j.payloadId) throw new Error("目标副本已变化")
  }
  await assertDetached()
  if (!j.publishedCleanupHash) return detached
  const inspection = new WindowsStorageInspection()
  const watcher = new AbortController()
  try {
    await inspection.assertTree(detached)
    const directoryIds = new Map<string, string>()
    const tree = await scanStorageTree(
      detached,
      undefined,
      (name) => {
        // These entries were never copied. Even a normally excluded name is a user addition.
        if (keepAtSource(detached, join(detached, name))) throw new Error("目标含新增文件")
        return true
      },
      undefined,
      directoryIds
    )
    if (publishedCleanupSignature(tree, directoryIds) !== j.publishedCleanupHash) return detached
    const assertSourceUnchanged = await verifySource(watcher.signal, inspection)
    for (const file of tree.files) {
      await assertDetached()
      const path = join(detached, file.name)
      const parent = dirname(file.name)
      if (
        (await directoryIdentity(dirname(path))) !== directoryIds.get(parent === "." ? "" : parent)
      )
        return detached
      const handle = await open(path, "r")
      try {
        const stat = await handle.stat({ bigint: true })
        const current = await lstat(path, { bigint: true })
        if (
          stat.nlink !== 1n ||
          [stat.dev, stat.ino].join(":") !== file.id ||
          String(stat.ctimeNs) !== file.changed ||
          current.ino !== stat.ino ||
          current.dev !== stat.dev ||
          (await inspection.mustPreserve(path))
        )
          return detached
        if (file.readOnly) await handle.chmod(0o600)
        try {
          assertSourceUnchanged()
          await unlink(path)
        } catch (error) {
          if (file.readOnly) await handle.chmod(0o444)
          throw error
        }
      } finally {
        await handle.close()
      }
    }
    for (const name of [...tree.directories].reverse().concat("")) {
      await assertDetached()
      const path = join(detached, name)
      if ((await directoryIdentity(path)) !== directoryIds.get(name)) return detached
      if (await inspection.mustPreserve(path)) return detached
      assertSourceUnchanged()
      await rmdir(path)
    }
  } catch {
    await assertDetached()
    return detached
  } finally {
    watcher.abort()
    inspection.close()
  }
  return replacement
}
