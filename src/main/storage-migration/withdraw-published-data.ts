import { rename } from "node:fs/promises"
import { dirname } from "node:path"
import { directoryIdentity, exists } from "./filesystem"

interface PublishedStorage {
  target: string
  id: string
  parentId: string
  payloadId?: string
  publishedHash?: string
}

/** A writer can still hold a published file open. Preserve the whole tree across withdrawal. */
export async function withdrawPublishedStorage(
  j: PublishedStorage,
  stagedPayload?: string
): Promise<{ path: string; verified: boolean } | undefined> {
  if (!j.payloadId) return
  const detached = j.target + ".withdrawn-" + j.id
  const assertParent = async () => {
    if ((await directoryIdentity(dirname(j.target))) !== j.parentId) {
      throw new Error("撤回期间目标卷发生变化")
    }
  }
  if (stagedPayload) {
    await assertParent()
  } else if (await directoryIdentity(dirname(j.target)).catch(() => undefined) !== j.parentId) {
    // The original volume may be offline while a different disk occupies its drive letter.
    return { path: j.target, verified: false }
  }
  const visible = await exists(j.target).catch(() => true)
  // A replacement file, junction or inaccessible directory belongs to its current owner.
  const published =
    visible && (await directoryIdentity(j.target).catch(() => undefined)) === j.payloadId
  const replacement = visible && !published ? { path: j.target, verified: false } : undefined
  if (published) {
    if (await exists(detached)) return { path: j.target, verified: true }
    try {
      await rename(j.target, detached)
    } catch (error) {
      // A user may still have a document open in the visible tree. In that case
      // withdrawing the route does not require ownership of the locked copy.
      await assertParent()
      if ((await directoryIdentity(j.target)) === j.payloadId) return { path: j.target, verified: true }
      throw error
    }
  } else if (
    stagedPayload && j.publishedHash &&
    (await exists(stagedPayload)) &&
    (await directoryIdentity(stagedPayload)) === j.payloadId
  ) {
    // Earlier versions returned the visible target to this name while cancelling. A
    // restart cannot distinguish that copy from one which never left private staging.
    if (await exists(detached)) throw new Error("撤回副本位置冲突，已保留文件")
    await rename(stagedPayload, detached)
  }
  const unknown = replacement ?? (j.publishedHash ? { path: j.target, verified: false } : undefined)
  if (!(await exists(detached))) return unknown
  if ((await directoryIdentity(detached).catch(() => undefined)) === j.payloadId) {
    return { path: detached, verified: true }
  }
  return unknown
}
