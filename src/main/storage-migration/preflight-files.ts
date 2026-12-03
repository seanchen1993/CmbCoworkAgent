import { isGlobalHooksFile } from "./global-hook-commands"
import { lstat, realpath } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { SQLITE_RECOVERY_SUFFIXES } from "../db/sqlite-recovery-family"
import { preflightConfigurationNames } from "./configuration"
import type { WindowsStorageInspection } from "./windows-stream-inspection"

type RecordKind = "threads" | "schedules" | "harness" | "config"
export function isDatabaseKind(kind: RecordKind): kind is "threads" | "schedules" {
  return kind === "threads" || kind === "schedules"
}
export interface PreflightFile {
  name: string
  kind: RecordKind
  stamp: string
}

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT"

// undefined means absent, null means present but unsafe or inconclusive. Immutable SQLite
// ignores WAL and rollback journals, so never consume its rows when a sidecar has data.
export async function preflightStamp(
  source: string,
  name: string,
  sqlite: boolean
): Promise<string | null | undefined> {
  const path = join(source, name)
  async function matchesName() {
    const actual = relative(source, await realpath(path))
    return actual === name || (isGlobalHooksFile(name) && isGlobalHooksFile(actual))
  }
  try {
    const stat = await lstat(path, { bigint: true })
    // Fixed lookups on NTFS also find differently cased names. Only classify the exact
    // on-disk components the final manifest would send to this record's converter.
    if (
      !stat.isFile() ||
      !stat.ino ||
      stat.nlink !== 1n ||
      !(await matchesName())
    )
      return null
    const parent = await lstat(dirname(path), { bigint: true })
    if (!parent.isDirectory() || !parent.ino) return null
    if (sqlite) {
      if (!stat.size) return null
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        try {
          const side = await lstat(path + suffix)
          if (!side.isFile() || side.nlink !== 1 || side.size) return null
        } catch (error) {
          if (!missing(error)) return null
        }
      }
    }
    return [
      parent.dev,
      parent.ino,
      stat.dev,
      stat.ino,
      stat.size,
      stat.birthtimeNs,
      stat.ctimeNs,
      stat.mtimeNs
    ].join(":")
  } catch (error) {
    return missing(error) ? undefined : null
  }
}

// Only named business records are inspected here. In particular the early check must not
// enumerate or hash attachments, threads' individual checkpoints, or project workspaces.
export async function collectPreflightFiles(
  source: string,
  inspection: Pick<WindowsStorageInspection, "mustPreserve">,
  signal?: AbortSignal
): Promise<{ files: PreflightFile[]; deferred: string[] }> {
  const files: PreflightFile[] = []
  const deferred: string[] = []
  async function directory(path: string): Promise<"ready" | "absent" | "deferred"> {
    try {
      const st = await lstat(path)
      if (
        st.isDirectory() &&
        relative(source, path) === relative(source, await realpath(path)) &&
        !(await inspection.mustPreserve(path, signal))
      )
        return "ready"
      return "deferred"
    } catch (error) {
      signal?.throwIfAborted()
      return missing(error) ? "absent" : "deferred"
    }
  }
  async function add(name: string, kind: RecordKind) {
    signal?.throwIfAborted()
    const path = join(source, name)
    const stamp = await preflightStamp(source, name, isDatabaseKind(kind))
    if (stamp === undefined) return
    if (stamp) {
      try {
        if (!(await inspection.mustPreserve(path, signal))) {
          files.push({ name, kind, stamp })
          return
        }
      } catch {
        signal?.throwIfAborted()
      }
    }
    deferred.push(name)
  }
  if ((await directory(source)) !== "ready")
    return { files, deferred: ["会话库、Bot 库、项目登记和应用配置"] }
  for (const suffix of SQLITE_RECOVERY_SUFFIXES)
    await add("cmbcoworkagent.sqlite" + suffix, "threads")
  await add("harness-board-projects.json", "harness")
  for (const name of preflightConfigurationNames) await add(name, "config")
  const bots = await directory(join(source, "bots"))
  if (bots === "ready") {
    for (const suffix of SQLITE_RECOVERY_SUFFIXES)
      await add(join("bots", "control.sqlite" + suffix), "schedules")
  } else if (bots === "deferred") deferred.push("bots")
  return { files, deferred }
}
