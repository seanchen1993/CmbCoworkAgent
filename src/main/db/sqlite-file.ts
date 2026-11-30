import { resolve, toNamespacedPath } from "node:path"
import { DatabaseSync, type DatabaseSyncOptions } from "node:sqlite"
import { pathToFileURL } from "node:url"

/** Keep application paths canonical. Only the native Windows SQLite open needs the long-path VFS. */
export function openSqliteFile(
  path: string,
  options: DatabaseSyncOptions = {},
  query?: "immutable=1" | "mode=rw"
): DatabaseSync {
  if (process.platform === "win32" && path && path !== ":memory:") {
    const absolute = resolve(path)
    // SQLite may append a rollback journal even to an otherwise short database name.
    if ((absolute + "-journal").length >= 260) {
      const file = encodeURIComponent(toNamespacedPath(absolute))
      return new DatabaseSync(
        "file:" + file + "?vfs=win32-longpath" + (query ? "&" + query : ""),
        options
      )
    }
  }
  return new DatabaseSync(query ? pathToFileURL(path).href + "?" + query : path, options)
}
