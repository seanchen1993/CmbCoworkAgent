import { createHash } from "node:crypto"
import { lstatSync, readFileSync, unlinkSync } from "node:fs"
import { SQLITE_RECOVERY_SUFFIXES } from "./sqlite-recovery-family"

export const CLEAN_MAIN_RECEIPT = "clean-main-v1.json"

/** Only a checkpointed live file which wins the normal candidate election can be certified.
 * SQLite readers can leave an empty live WAL and its transient shared-memory index. Neither
 * contains committed pages. No nonempty WAL, rollback journal or alternate sidecar is eligible. */
export function cleanMainSignature(path: string, transaction: string): string | undefined {
  const hash = createHash("sha256").update(JSON.stringify([path, transaction]))
  let liveTime = 0n
  for (const suffix of [...SQLITE_RECOVERY_SUFFIXES, ".recovery.tmp"]) {
    const name = path + suffix
    for (const extra of ["-journal", "-wal", "-shm"]) {
      const sidecar = lstatSync(name + extra, { throwIfNoEntry: false })
      if (!sidecar) continue
      if (suffix || extra === "-journal" || !sidecar.isFile() || sidecar.nlink !== 1) return
      if (extra === "-wal" && sidecar.size !== 0) return
    }
    const st = lstatSync(name, { throwIfNoEntry: false, bigint: true })
    if (!st) {
      if (!suffix) return
      continue
    }
    if (!st.isFile() || !st.ino || st.nlink !== 1n || suffix === ".recovery.tmp") return
    if (!suffix) liveTime = st.mtimeNs
    if ((suffix === ".tmp" || suffix === ".flush.tmp") && st.mtimeNs >= liveTime) return
    hash.update(
      JSON.stringify(
        [suffix, st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size].map(String)
      )
    )
  }
  return hash.digest("hex")
}

/** Consume before admitting writes. An interrupted session cannot leave a reusable clean exit. */
export function takeCleanMainReceipt(file: string): string | undefined {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 66) return
    const raw = readFileSync(file, "utf8")
    unlinkSync(file)
    if (/^"[a-f0-9]{64}"$/.test(raw)) return raw.slice(1, -1)
  } catch {
    // Missing, damaged or read-only optional cache always takes the full verification path.
  }
  return undefined
}
