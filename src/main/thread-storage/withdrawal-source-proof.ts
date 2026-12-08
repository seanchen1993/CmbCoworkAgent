import { lstat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { SQLITE_RECOVERY_SUFFIXES } from "../db/sqlite-recovery-family"
import {
  directoryIdentity,
  exists,
  hashStableFile,
  type FileEntry
} from "../storage-migration/filesystem"
import { SQLITE_FAMILY_SUFFIXES } from "../utils/sqlite-durable-file"

type RecoveryMember = Pick<FileEntry, "name" | "modified" | "size">

function recoveryOrder(family: string, files: RecoveryMember[]) {
  const members = new Map(files.map((file) => [file.name, file]))
  const candidates: { name: string; modified: number }[] = []
  for (const suffix of SQLITE_RECOVERY_SUFFIXES) {
    const name = family + suffix
    const main = members.get(name)
    if (!main?.size) continue
    // Native recovery ranks a candidate by the latest write to its DB, WAL or SHM.
    const modified = Math.max(
      main.modified,
      members.get(name + "-wal")?.modified ?? -Infinity,
      members.get(name + "-shm")?.modified ?? -Infinity
    )
    candidates.push({ name, modified })
  }
  return candidates.sort((a, b) => b.modified - a.modified).map((entry) => entry.name)
}

export function sameCheckpointRecoveryOrder(
  family: string,
  files: RecoveryMember[],
  copies: RecoveryMember[]
) {
  return (
    JSON.stringify(recoveryOrder(family, files)) === JSON.stringify(recoveryOrder(family, copies))
  )
}

export async function matchesCheckpointFamily(
  root: string,
  family: string,
  files: FileEntry[],
  copies: FileEntry[]
): Promise<boolean> {
  if (!sameCheckpointRecoveryOrder(family, files, copies)) return false
  const expected = new Set(files.map((file) => file.name))
  const unexpected = SQLITE_FAMILY_SUFFIXES.map((suffix) => family + suffix).filter(
    (name) => !expected.has(name)
  )
  return !(await Promise.all(unexpected.map((name) => exists(join(root, name))))).some(Boolean)
}

// A published destination may be the last intact copy. Even a deferred cleanup
// must establish what is on the source volume now, then recheck before unlink.
export async function proveWithdrawalSource(
  root: string,
  destination: string,
  files: FileEntry[],
  assertRoot: () => Promise<unknown>,
  family?: string
) {
  const error = new Error(
    "无法核验原位置的完整副本，已保留目标文件。请归档目标副本或恢复源文件后重试：" + destination
  )
  const parent = join(root, dirname(files[0].name))
  // Recovery selects among database candidates using their last modification times.
  const candidates = family ? files.filter((file) => !/-(?:wal|shm|journal)$/.test(file.name)) : []
  const copies: FileEntry[] = []
  let parentId: string
  const check = async () => {
    try {
      await assertRoot()
      if ((await directoryIdentity(parent)) !== parentId) throw error
      if (family && !(await matchesCheckpointFamily(root, family, files, copies))) throw error
      for (const copy of copies) {
        const st = await lstat(join(root, copy.name), { bigint: true })
        if (
          !st.isFile() ||
          st.nlink !== 1n ||
          [st.dev, st.ino].join(":") !== copy.id ||
          String(st.ctimeNs) !== copy.changed ||
          Number(st.size) !== copy.size ||
          Number(st.mtimeNs) / 1e9 !== copy.modified
        )
          throw error
      }
    } catch {
      throw error
    }
  }
  try {
    await assertRoot()
    parentId = await directoryIdentity(parent)
    for (const file of files) {
      const copy = await hashStableFile(root, file.name, undefined, true)
      if (copy.hash !== file.hash || copy.readOnly !== file.readOnly) throw error
      if (candidates.length > 1 && candidates.includes(file) && copy.modified !== file.modified)
        throw error
      copies.push(copy)
    }
  } catch {
    throw error
  }
  return check
}
