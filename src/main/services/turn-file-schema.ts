import type { BigIntStats } from "node:fs"
import path from "node:path"

export const MAX_IMAGE_BYTES = 128 * 1024
export const CREATION_TOOL_PATCH_KEY = "creation"
export const MAX_TURN_FILES = 128
export const MAX_TURN_EVENTS = 512
export const TRUSTED_TOOL_FILE_PREVIEW_MAX_PATH_LENGTH = 32_768
export const TRUSTED_TOOL_FILE_PREVIEW_MAX_SOURCES = 5_000
export const TURN_FILE_PATCH_TIMEOUT_MS = 75
export const TURN_FILE_REQUEST_TIMEOUT_MS = 2000

export const TURN_FILES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS turn_file_changes (
    id INTEGER PRIMARY KEY, thread TEXT NOT NULL, turn TEXT NOT NULL, root TEXT NOT NULL,
    path TEXT NOT NULL, note TEXT NOT NULL,
    shell INTEGER NOT NULL, added INTEGER, removed INTEGER, bytes INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'active', guard TEXT, original BLOB, result BLOB, predecessor TEXT,
    recovery_path TEXT, text_encodings TEXT, edit_patches TEXT,
    UNIQUE(thread,turn,path)
  );
  CREATE INDEX IF NOT EXISTS turn_file_summary
    ON turn_file_changes(thread,turn,path,added,removed,state);
  CREATE INDEX IF NOT EXISTS turn_file_snapshot_retention
    ON turn_file_changes(id) WHERE result IS NOT NULL AND state IN ('active','reverted');
  DROP INDEX IF EXISTS turn_file_image_retention;
  DROP INDEX IF EXISTS turn_file_active_path;
  CREATE TABLE IF NOT EXISTS turn_file_capture_events (
    thread TEXT NOT NULL, turn TEXT NOT NULL, event TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','recorded')),
    edit_counts TEXT,
    PRIMARY KEY(thread,turn,event)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS turn_file_pending_captures
    ON turn_file_capture_events(thread,turn) WHERE state='pending';
  CREATE TABLE IF NOT EXISTS turn_file_guidance (
    thread TEXT NOT NULL, turn TEXT NOT NULL, last_guide TEXT NOT NULL,
    PRIMARY KEY(thread,turn), UNIQUE(thread,last_guide)
  ) WITHOUT ROWID;`

export const threadIncarnationSql = `COALESCE(
  CASE WHEN json_valid(metadata) THEN
    CASE WHEN json_type(metadata,'$.cmb_thread_incarnation') = 'text'
    THEN NULLIF(json_extract(metadata,'$.cmb_thread_incarnation'),'') END
  END, CAST(created_at AS TEXT))`

export function safeRelativePath(relative: string): boolean {
  return (
    !!relative &&
    !path.isAbsolute(relative) &&
    !relative.includes("\0") &&
    !relative
      .split(process.platform === "win32" ? /[\\/]/ : path.sep)
      .some((part) => !part || part === ".." || part === "." || part.toLowerCase() === ".git") &&
    (process.platform !== "win32" || !relative.includes(":"))
  )
}

/** User project workspaces can live under the same app-data root as private state. */
export function isPrivateTurnFile(absolute: string, appData: string): boolean {
  const relative = path.relative(appData, absolute)
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    relative.split(path.sep)[0] !== "project-workspaces"
  )
}

export interface FileGuard {
  identity: [root: string, device: string, inode: string, mode: number | null]
  parent: [device: string, inode: string]
  file: FileIdentity | null
  fileBirthNs?: string
  gitDir?: string
  head?: [branch: string, commit: string]
}

// New snapshots bind to the resolved workspace path. Keep stricter checks for older records.
export function parseRecordedLocation(serialized: string): { physicalRoot: string; legacy?: FileGuard } {
  const stored = JSON.parse(serialized) as FileGuard | { physicalRoot: string }
  return "identity" in stored
    ? { physicalRoot: stored.identity[0], legacy: stored }
    : { physicalRoot: stored.physicalRoot }
}

export type FileIdentity = [device: string, inode: string, changedNs: string, modifiedNs: string]

export function evidenceIdentity(stat: BigIntStats): FileIdentity {
  return [String(stat.dev), String(stat.ino), String(stat.ctimeNs), String(stat.mtimeNs)]
}

export interface TurnFileWrite {
  /** A path without a usable baseline only needs an incomplete history record. */
  canSnapshot?: boolean
  /** Sample the written path under the file lock and queue the history save. */
  complete(
    before: Buffer | null | undefined,
    after: Buffer | null | undefined,
    encoding?: string
  ): Promise<void>
  cancel(): void | Promise<void>
}

export interface TurnFileCaptureOptions {
  marketChecked?: true
  edit?: true
}

export interface TurnFileObserver {
  /** The file tool can supply its market authorization for the hook-adjusted path. */
  begin(
    file: string,
    snapshotAvailable?: boolean,
    signal?: AbortSignal,
    options?: TurnFileCaptureOptions
  ): Promise<TurnFileWrite | undefined>
}
