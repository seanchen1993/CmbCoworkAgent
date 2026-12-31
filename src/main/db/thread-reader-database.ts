import { statSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

interface FileIdentity {
  dev: bigint
  ino: bigint
}

function readIdentity(path: string): FileIdentity | undefined {
  try {
    const file = statSync(path, { bigint: true })
    if (file.isFile() && file.ino !== 0n) return { dev: file.dev, ino: file.ino }
  } catch {
    // An unavailable identity still permits an ordinary, non-retained read.
  }
  return undefined
}

function matches(left: FileIdentity | undefined, right: FileIdentity | undefined): boolean {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino)
}

export function openThreadMessageHydrationDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path, {
    readOnly: true,
    enableForeignKeyConstraints: false,
    timeout: 1_000
  })
  try {
    db.exec("PRAGMA query_only = ON")
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Owned by one synchronous reader inside its Worker. */
export class ThreadReaderDatabase {
  private connection?: { db: DatabaseSync; path: string; identity?: FileIdentity; idle: boolean }

  get(path: string): DatabaseSync {
    const current = this.connection
    if (current?.path === path && (!current.idle || matches(current.identity, readIdentity(path)))) {
      current.idle = false
      return current.db
    }
    this.close()
    // A path can be redirected while SQLite opens it. Retry a detected replacement
    // once. Filesystems without a usable file ID retain the old close-on-idle policy.
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = readIdentity(path)
      const db = openThreadMessageHydrationDatabase(path)
      const after = readIdentity(path)
      if (before && !matches(before, after)) {
        db.close()
        continue
      }
      this.connection = { db, path, identity: matches(before, after) ? after : undefined, idle: false }
      return db
    }
    throw new Error("Thread database changed while opening")
  }

  shrink(): void {
    const current = this.connection
    if (!current || current.idle) return
    if (current.identity && !current.db.isTransaction) {
      try {
        current.db.exec("PRAGMA shrink_memory")
        current.idle = true
        return
      } catch {
        // An unhealthy connection may still own pages or locks. Discard it.
      }
    }
    this.close()
  }

  close(): void {
    const current = this.connection
    this.connection = undefined
    current?.db.close()
  }
}
